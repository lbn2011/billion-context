import { defaultCountTokens, type CoreMessage, type NudgeDecision } from "acp-kernel";
import { googleSystemText, openaiToCore, responsesToCore, type BiliMessage, type GoogleRequestBody, type OpenAIRequestBody, type ResponsesRequestBody } from "acp-kernel/wire";
import { estimateCoreMessages } from "../preflight.js";
import { SELF_HEAL_SUPPRESS_CAP_MS, reductionKeyOf } from "../session-self-heal.js";
import type { Session } from "../session.js";
import { applyEstimateCalibration, currentCalibrationFactor } from "../util.js";
import { log as loggerLog } from "../logger.js";

type PriceProfileLike = { w?: number; r?: number; q?: number; inputPerMtok?: number; outputPerMtok?: number; cacheReadPerMtok?: number; cacheWritePerMtok?: number };
const warnedAbsoluteProfileNoInput = { hit: false };
export function absoluteProfileFromConfig(pp: PriceProfileLike | undefined): { profile: { w: number; r: number; q: number }; input: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined {
    if (pp === undefined) return undefined;
    const nonNegative = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
    const input = nonNegative(pp.inputPerMtok);
    const output = nonNegative(pp.outputPerMtok);
    const cacheRead = nonNegative(pp.cacheReadPerMtok);
    const cacheWrite = nonNegative(pp.cacheWritePerMtok);
    // Absolute consumers use all three rates as money: missing is not zero,
    // and ratio defaults must not silently become invented absolute prices.
    if (input === undefined || output === undefined || cacheRead === undefined
        || (pp.cacheWritePerMtok !== undefined && cacheWrite === undefined)) {
        if (!warnedAbsoluteProfileNoInput.hit && [pp.inputPerMtok, pp.outputPerMtok, pp.cacheReadPerMtok, pp.cacheWritePerMtok].some((value) => value !== undefined)) {
            warnedAbsoluteProfileNoInput.hit = true;
            loggerLog("warn", "[acp-price] incomplete or invalid absolute $/Mtok profile — falling back to ratio mode (w/r/q); supply finite non-negative inputPerMtok, outputPerMtok and cacheReadPerMtok, and a valid cacheWritePerMtok if set");
        }
        return undefined;
    }
    const w = cacheWrite ?? input;
    return {
        profile: { w, r: cacheRead, q: output },
        input,
        output,
        cacheRead,
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    };
}


// #6752: the output-budget field plumbing moved here from side-request.ts —
// it is generic wire plumbing (used by the clamp, the restore path, and the
// watermark fastpath), not side-lane logic, and the prepare modules must stay
// decoupled from the side-lane engine (#1440 P2 cut 2). side-request.ts
// re-exports these, so its existing importers are untouched.
export type OutputBudgetField = "max_tokens" | "max_completion_tokens" | "max_output_tokens" | "generationConfig.maxOutputTokens";

/** The declared output budget, proto-agnostically. Gemini nests it under
 *  `generationConfig` (the dotted field name above), the OpenAI/Anthropic
 *  families keep it flat, so every reader goes through these two accessors. */
export function outputBudgetField(parsed: unknown): OutputBudgetField | null {
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as Record<string, unknown>;
    for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
        if (typeof p[field] === "number" && (p[field] as number) > 0) return field;
    }
    const gen = p.generationConfig;
    if (gen && typeof gen === "object") {
        const v = (gen as Record<string, unknown>).maxOutputTokens;
        if (typeof v === "number" && v > 0) return "generationConfig.maxOutputTokens";
    }
    return null;
}

export function readOutputBudget(parsed: Record<string, unknown>, field: OutputBudgetField): number | undefined {
    if (field !== "generationConfig.maxOutputTokens") {
        const v = parsed[field];
        return typeof v === "number" ? v : undefined;
    }
    const gen = parsed.generationConfig;
    if (!gen || typeof gen !== "object") return undefined;
    const v = (gen as Record<string, unknown>).maxOutputTokens;
    return typeof v === "number" ? v : undefined;
}

export function writeOutputBudget(parsed: Record<string, unknown>, field: OutputBudgetField, value: number): void {
    // #2011: output-budget fields are integer-typed on every wire protocol. Coerce at this
    // sole writer so NO caller can emit a fractional token count — the clamp path already
    // floors, but this also guards the restore path and any future caller at the type boundary.
    const tokens = Number.isInteger(value) ? value : Math.floor(value);
    if (field !== "generationConfig.maxOutputTokens") {
        parsed[field] = tokens;
        return;
    }
    const gen = parsed.generationConfig;
    parsed.generationConfig = { ...(gen && typeof gen === "object" ? (gen as Record<string, unknown>) : {}), maxOutputTokens: tokens };
}

// #453 hard backstop: cap the forwarded output budget so input+output can never
// exceed the window on request-rebuilding upstreams (vLLM rejects an oversized
// total instead of clamping). Wired into ALL FOUR prepare lanes — openai,
// responses, google, and anthropic (#5880 added the anthropic site: wrapper
// providers on that wire bill completion against the SAME stated window as
// input — DeepSeek's 400 quotes "N in the messages, M in the completion"
// against one wall — which is exactly the shape this clamp exists for; for
// canonical Anthropic, whose input limit is enforced independently of
// max_tokens, the requested budget already rides under the window and the
// clamp is a no-op). The proxy owns both sides of the sum, so capping output
// to (window - input - margin) makes the overflow impossible even when the
// agent ignores the compress nudge.
const OUTPUT_CLAMP_MARGIN_PCT = 0.05;
const OUTPUT_CLAMP_MIN_MARGIN = 2048;
// #5278: safety inflation applied to the planning estimate BEFORE sizing both
// the subtraction and the margin below. The margin exists to absorb the
// ESTIMATOR's error, but it is computed from the very estimate whose error it
// must absorb — self-referential. The heuristic estimator (defaultCountTokens:
// CJK 1 token/char, rest chars/4) systematically understates CJK-heavy payloads
// by ~5%, the same order as OUTPUT_CLAMP_MARGIN_PCT, so on those sessions
// margin < actual error and the clamped total lands at exactly window+1 ->
// upstream ContextWindowExceededError 502 (three field incidents on bili
// 0.1.206/0.1.209, billed/estimated ratios 1.050011/1.050016/1.050020).
// Inflating by S makes any true input up to S*estimate provably fit (both the
// cap path and the #3071 floor path bound their output against the inflated
// basis); with S=1.12 the compound reservation S*(1+MARGIN_PCT) additionally
// covers underestimates up to u <= ~17.6%, ~3.5x the observed 5%. Deliberately
// a module constant, not config surface: it hardens an invariant, it is not a
// tuning knob. Behavior change vs pre-#5278: emitted caps tighten by up to
// ~12% of the input estimate (field-validated 120–18891 tokens across a 1088-
// sample sweep); previously-unclamped oversized requests may now clamp.
const OUTPUT_CLAMP_ESTIMATE_SAFETY = 1.12;
const OUTPUT_CLAMP_FLOOR = 1024;
// #3071/#2490: capability floor for the clamped budget — see clampOutputBudget.
const OUTPUT_CLAMP_MIN_OUTPUT = 4096;
// #453 mitigation: host-side escalation line. The kernel already force-injects
// every turn once usage >= nudge.maxContextLimitPct (its pressure branch has no
// cadence gate), so the only cadence-silent zone is BELOW that line. Force the
// nudge each turn once usage reaches this — kept under the default 0.75
// over-limit line so it fills the pre-limit silent climb seen in #453/#14. Pure
// host-side: renderNudgeText does not depend on shouldInject.
export const EMERGENCY_NUDGE_ESCALATION_PCT = 0.7;
const DEFAULT_MAX_CONTEXT_LIMIT_PCT = 0.75;

/** Resolve the effective host-side emergency escalation line (#453). Under the
 *  default over-limit line (0.75), the escalation line sits 5 percentage points
 *  below it (0.70) to cover the pre-limit silent zone. When an operator raises
 *  maxContextLimitPct above the default (e.g. 0.78 or 0.85), shift the
 *  escalation line proportionally (maxContextLimitPct - 0.05) so it never fires
 *  at hardcoded 0.70 inside the operator's intended quiet band. */
export function resolveEmergencyEscalationPct(maxContextLimitPct?: number): number {
    if (typeof maxContextLimitPct === "number" && Number.isFinite(maxContextLimitPct) && maxContextLimitPct > DEFAULT_MAX_CONTEXT_LIMIT_PCT) {
        return Math.max(EMERGENCY_NUDGE_ESCALATION_PCT, maxContextLimitPct - (DEFAULT_MAX_CONTEXT_LIMIT_PCT - EMERGENCY_NUDGE_ESCALATION_PCT));
    }
    return EMERGENCY_NUDGE_ESCALATION_PCT;
}

// #5230: resolve the host-side escalation line off a resolved kernel config.
// The value rides the ResolvedKernelConfig rail (host-only, never sent to the
// kernel). An explicit positive compress.nudgeEscalationPct wins; an absent or
// non-positive value falls back to the #7605 auto-track
// (resolveEmergencyEscalationPct), which keeps the 0.70 default and tracks
// maxContextLimitPct - 0.05 once an operator raises the over-limit line — so
// behavior is byte-identical to pre-#5230 unless a level sets the field.
export function resolveNudgeEscalationPct(config: unknown): number {
    const c = config as { nudgeEscalationPct?: unknown; nudge?: { maxContextLimitPct?: number } } | null | undefined;
    const v = c?.nudgeEscalationPct;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
    return resolveEmergencyEscalationPct(c?.nudge?.maxContextLimitPct);
}

/** #2391: a budget view only; never forward this projection. OpenAI tool search
 * defers individual function schemas, while namespace descriptions stay visible.
 * https://developers.openai.com/api/docs/guides/tools-tool-search */
export function modelVisibleTools(tools: unknown): unknown {
    if (!Array.isArray(tools) || !tools.some((t) => t?.type === "tool_search")) return tools ?? [];
    const project = (tool: unknown): unknown => {
        if (!tool || typeof tool !== "object") return tool;
        const item = tool as Record<string, unknown>;
        if (item.type === "namespace" && Array.isArray(item.tools)) {
            return { ...item, tools: item.tools.map(project) };
        }
        if (item.type === "function" && typeof item.name === "string"
            && item.parameters && typeof item.parameters === "object"
            && !Array.isArray(item.parameters) && item.defer_loading === true) {
            return { type: item.type, name: item.name, defer_loading: true };
        }
        return tool;
    };
    return tools.map(project);
}

/** Loaded definitions count in full even if they still carry defer_loading. */
export function countLoadedToolTokens(body: Record<string, unknown>): number {
    if (!Array.isArray(body.input)) return 0;
    let tokens = 0;
    for (const item of body.input) {
        if (["additional_tools", "tool_search_call", "tool_search_output", "mcp_list_tools"].includes(item?.type)) {
            tokens += defaultCountTokens(JSON.stringify(item));
        }
    }
    return tokens;
}

/** chars/4 measure of the per-request overhead that lives OUTSIDE the kernel's
 *  fold space: the outbound system prompt (client text plus bili-injected parts)
 *  and the tool schemas. The kernel's contextBreakdown classifies messages only,
 *  so this is what the status panel's SysPrompt row must add back (#532). Same
 *  counting method as estimateInputTokens below. */
export function countSystemAndToolsTokens(systemText: string | undefined, tools: unknown): number {
    return defaultCountTokens(systemText ?? "") + defaultCountTokens(JSON.stringify(modelVisibleTools(tools)));
}

/** Conservative outbound-input estimate: the larger of the upstream-reported
 *  previous-turn input (real tokenizer count, already includes system+tools) and
 *  a fresh count of the rebuilt conversation text + system + tool definitions
 *  (needed on turn 1 / right after a shrink, when lastInputTokens lags).
 *  #1492: the reported baseline floors only when it is usage-grade — an
 *  estimate-grade baseline (raw-view poison from a transform-failure fallback
 *  arm) would mask the payload's own est through the max() and silently skip
 *  the #453 clamp (fail-open) while the poison persists.
 *  #2122: the LOCAL side is scaled by the per-route estimator calibration k̂
 *  (#1933 F1) before the max() — hosts/upstreams whose provider rendering runs
 *  below bili's local view (e.g. DSH web mode with --no-reasoning-preserve:
 *  raw chars/4 est ~137K vs provider-billed ~81K) used to win the max() raw
 *  and starve the output clamp (32768 -> 3357 with ample actual headroom).
 *  The usage-grade baseline is already provider-measured and is NEVER scaled. */
export function estimateInputTokens(processedMessages: CoreMessage[], systemText: string | undefined, tools: unknown, lastInputTokens: number, lastInputTokensSource?: string, kFactor?: number, kOrigin?: string, origin?: string, loadedToolTokens = 0, imageTokens = 0, inputEstBaseTokens = 0): number {
    // #5664: inputEstBaseTokens — additive frozen-prefix basis for the
    // render-snapshot lane, where processedMessages holds only the bounded
    // tail; priced inside the calibration like every other local-est term.
    // #2558: price the image reserve onto the LOCAL-EST arm only.
    // #2558: price the image reserve onto the LOCAL-EST arm only. A usage-grade
    // baseline is the provider-reported input total, which already bills those
    // same images (#488) — adding the reserve to it double-counts every image and
    // starves the output clamp as they accumulate. This matches the preflight
    // trigger and outbound metering, both of which compute max(baseline, est +
    // reserve). Applied after calibration so the text k̂ never deflates the
    // separately-learned image cost (#1843 L1). #2391's deferred-tool tokens ride
    // INSIDE the calibrated arm instead — they are JSON payload text.
    const est = applyEstimateCalibration(inputEstBaseTokens + estimateCoreMessages(processedMessages) + countSystemAndToolsTokens(systemText, tools) + loadedToolTokens, kFactor, kOrigin, origin) + imageTokens;
    const baseline = lastInputTokens > 0 && lastInputTokensSource === "usage" ? lastInputTokens : 0;
    return Math.max(baseline, est);
}

// #1320: Claude Code round-trips extended-thinking blocks as SIGNATURE-ONLY
// entries ({type:"thinking", signature} with no visible text). The provider
// restores and bills the underlying thinking tokens server-side, so its
// usage.input_tokens is correct — but locally the blocks convert to empty-text
// reasoning messages and every per-message meter (nudge compressible mass,
// block compressedTokens receipts, context breakdown) understates billed
// context by the entire thinking share: savings receipts report "~17k saved"
// when ~41k left the billing, and the growth nudge stays idle because the
// compressible mass never crosses the 50K threshold.
//
// Fix at the decision point, not a payload mask: attribute the unexplained
// residual between the provider-measured input total and the local estimate of
// everything else we can see (visible message text + system/tools overhead +
// images) to the signature-only reasoning messages, weighted by signature
// length, via the kernel's host-projected CoreMessage.thinkingTokens seam —
// countMessageTokens counts it at every metering site, so nudge mass,
// receipts, tags, and gauges all pick it up without further changes. Metering-
// only by construction: the wire bytes are untouched (coreToAnthropic already
// round-trips the signature faithfully), and no attribution happens unless a
// real usage report AND at least one signed thinking block exist, so sessions
// without hidden thinking are byte-for-byte unaffected.
export interface ThinkingMassInput {
    /** Provider-measured previous-turn input total (session.stats.lastInputTokens). */
    providerInputTokens: number;
    /** True only for "usage"-provenance totals. Local estimates already exclude
     *  thinking by construction; projecting onto them would double-count. */
    measured: boolean;
    systemText: string | undefined;
    tools: unknown;
    imageTokens: number;
    /** Previous turn's outbound system+tools overhead as measured at prepare
     *  time (session.metadata.systemPromptTokens) — preferred over recounting
     *  the inbound body because it captures the proxy-injected ACP content that
     *  was actually billed last turn. Ignored when not a positive finite number. */
    storedOverhead?: number;
    /** Active per-route estimator scale k̂ (currentCalibrationFactor) + provenance
     *  so the visible text+overhead baseline is compared against providerInputTokens
     *  in billed units and the residual is stored back in local-estimate units,
     *  preventing double multiplication when preflight/output-clamp apply k̂. */
    calibrationFactor?: number;
    calibrationOrigin?: string;
    currentOrigin?: string;
}

/** Project the hidden thinking mass onto signature-only reasoning messages.
 *  Returns the total tokens projected (0 = nothing to do). Deterministic for a
 *  given (messages, inputs) pair; the shares sum exactly to the gap (floors go
 *  to earlier targets, remainder to the last one). */
export function projectThinkingMass(msgs: BiliMessage[], input: ThinkingMassInput): number {
    if (!input.measured || !(input.providerInputTokens > 0)) return 0;
    const targets: Array<{ msg: BiliMessage; sig: number }> = [];
    for (const m of msgs) {
        if (m.contentType !== "reasoning") continue;
        if (typeof m.thinkingSignature !== "string" || m.thinkingSignature.length === 0) continue;
        // Visible thinking text is already counted in the local estimate; only
        // signature-only blocks hide mass the estimator cannot see.
        if (typeof m.text === "string" && m.text.trim().length > 0) continue;
        targets.push({ msg: m, sig: m.thinkingSignature.length });
    }
    if (targets.length === 0) return 0;
    const overhead = typeof input.storedOverhead === "number" && Number.isFinite(input.storedOverhead) && input.storedOverhead > 0
        ? input.storedOverhead
        : countSystemAndToolsTokens(input.systemText, input.tools);
    const effK = applyEstimateCalibration(1, input.calibrationFactor, input.calibrationOrigin, input.currentOrigin);
    const localBase = estimateCoreMessages(msgs) + overhead;
    const billedGap = Math.max(0, input.providerInputTokens - localBase * effK - Math.max(0, input.imageTokens));
    if (billedGap <= 0) return 0;
    const gap = Math.round(billedGap / effK);
    if (gap <= 0) return 0;
    const totalSig = targets.reduce((s, t) => s + t.sig, 0);
    let assigned = 0;
    for (let i = 0; i < targets.length; i++) {
        const t = targets[i]!;
        const share = i === targets.length - 1 ? gap - assigned : Math.floor((gap * t.sig) / totalSig);
        t.msg.thinkingTokens = share;
        assigned += share;
    }
    return gap;
}

/** Billable text of ONE Responses system/developer message item: plain string
 *  content, or the .text fields of its input_text/output_text parts joined by
 *  newlines (codex sends its system prompt as such items; #1638 keeps
 *  mid-history developer notifications in input[] in exactly these shapes). */
function responsesSysDevItemText(item: Record<string, unknown>): string {
    const c = item.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
        return c
            .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
            .join("\n");
    }
    return "";
}

/** Parse a wire body for overhead extraction; null when unparseable (callers
 *  treat that as zero overhead — the legacy catch rule). */
function parsedWireBody(body: string | Buffer | Record<string, unknown>): Record<string, unknown> | null {
    if (typeof body === "object" && !Buffer.isBuffer(body)) return body;
    try {
        return JSON.parse(typeof body === "string" ? body : body.toString("utf8")) as Record<string, unknown>;
    } catch {
        return null;
    }
}

/** #5000: the exact text pieces a wire payload carries OUTSIDE the message
 * array — system/instructions text and tool definitions (including the
 * proxy-injected ACP tools, and responses' loaded-tool items). Single source
 * of truth for BOTH calibers of this mass: estimateWireOverhead (tokens —
 * trigger/clamp channel, #470) and estimateWireOverheadBytes (bytes — doom-
 * gate floor, #5000). They extract here and differ only in how they count, so
 * the two calibers can never drift apart. */
export function wireOverheadTexts(
    protocol: "anthropic" | "openai" | "responses" | "google",
    parsed: Record<string, unknown>,
): { sysText: string; toolsJson: string; loadedItemJsons: string[] } {
    const sysRaw = protocol === "responses"
        ? parsed.instructions
        : protocol === "google"
          ? googleSystemText(parsed as GoogleRequestBody)
          : parsed.system;
    let sysText = "";
    if (typeof sysRaw === "string") {
        sysText = sysRaw;
    } else if (Array.isArray(sysRaw)) {
        sysText = sysRaw
            .map((part) => (typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : ""))
            .join("\n");
    }
    // openai chat: the kernel hoists leading system/developer messages out of
    // the array into the rebuilt body's system field — but raw clients that
    // never went through a rebuild keep them in messages; count both shapes.
    // #6291: project instead of walking — only the LEADING contiguous prefix
    // leaves the core view; mid-history system messages are core messages
    // already billed by estimateCoreMessages, so the old all-messages walk
    // double-billed them. Projection failure → legacy walk (fail-closed).
    if (protocol === "openai" && Array.isArray(parsed.messages)) {
        let hoisted = "";
        try {
            hoisted = openaiToCore(parsed as OpenAIRequestBody).systemText;
        } catch {
            hoisted = (parsed.messages as Array<Record<string, unknown>>)
                .filter((m) => m && (m.role === "system" || m.role === "developer"))
                .map((m) => (typeof m.content === "string" ? m.content : ""))
                .join("\n");
        }
        if (hoisted) sysText = sysText ? `${sysText}\n${hoisted}` : hoisted;
    }
    // responses: codex sends its whole system prompt as role=developer items
    // inside input[] (top-level instructions stays empty). The kernel hoists
    // those out of the counted message view (projection.systemParts) and the
    // rebuild moves them back into input[] as a developer message while
    // stripping instructions — so the whole system prompt is invisible to
    // estimateCoreMessages AND to the instructions-only read above (#829).
    // #6291: count exactly that hoisted set via the shared codec — mid-
    // history sys/dev items are core messages (#4166), not overhead.
    if (protocol === "responses") {
        sysText = responsesOverheadSystemText(parsed);
    }
    const toolsJson = JSON.stringify(protocol === "responses" ? modelVisibleTools(parsed.tools) : parsed.tools ?? []);
    const loadedItemJsons: string[] = [];
    if (protocol === "responses" && Array.isArray(parsed.input)) {
        for (const item of parsed.input as Array<Record<string, unknown>>) {
            if (["additional_tools", "tool_search_call", "tool_search_output", "mcp_list_tools"].includes(item?.type as string)) {
                loadedItemJsons.push(JSON.stringify(item));
            }
        }
    }
    return { sysText, toolsJson, loadedItemJsons };
}

/** #470: tokens the wire payload carries OUTSIDE the message array —
 * system/instructions text and tool definitions (including the proxy-injected
 * ACP tools). estimateCoreMessages only counts messages, so without this term
 * the preflight trigger fires ~10-20K late on agent clients with big tool
 * manifests: text alone "fits" while the real billed input already overflows
 * the window. Same term estimateInputTokens applies to the output clamp (#467). */
export function estimateWireOverhead(protocol: "anthropic" | "openai" | "responses" | "google", body: string | Buffer | Record<string, unknown>): number {
    const parsed = parsedWireBody(body);
    if (parsed === null) return 0;
    const { sysText, toolsJson, loadedItemJsons } = wireOverheadTexts(protocol, parsed);
    return defaultCountTokens(sysText) + defaultCountTokens(toolsJson)
        + loadedItemJsons.reduce((sum, j) => sum + defaultCountTokens(j), 0);
}

// #5000: byte twin of estimateWireOverhead for the doomed-gate floor
// (#2490/#4079). The gates priced ONLY core message bytes while the trigger
// priced messages PLUS this overhead — a payload whose multi-MB tool manifest
// makes the billed total cross the window could still clear the floor on the
// residual caliber. Bytes rather than tokens×density: the floor's invariant
// (bytes ÷ densest observed density > window ⇒ no tokenizer fits it) holds
// only for content that IS billed — everything extracted here renders into the
// prompt on every provider (system text, tool schemas, loaded-tool items).
// Media stays excluded (separate learned channel), and the JSON envelope is
// deliberately NOT counted: transport syntax no tokenizer bills — counting it
// would false-positive dense-but-fitting payloads (#3617 both-ways).
export function estimateWireOverheadBytes(protocol: "anthropic" | "openai" | "responses" | "google", body: string | Buffer | Record<string, unknown>): number {
    const parsed = parsedWireBody(body);
    if (parsed === null) return 0;
    const { sysText, toolsJson, loadedItemJsons } = wireOverheadTexts(protocol, parsed);
    let bytes = Buffer.byteLength(sysText, "utf8") + Buffer.byteLength(toolsJson, "utf8");
    for (const j of loadedItemJsons) bytes += Buffer.byteLength(j, "utf8");
    return bytes;
}

/** #7621: the image-learning text side, in the SAME billing caliber as the usage
 *  total it is subtracted from. settleImageLearning (cache-ledger.ts) computes the
 *  observed image mass as billedTotal - textSide, so textSide must be the
 *  provider-billed text — not the raw chars/4 local estimate. On a route with
 *  active k̂ > 1 (CJK / code-heavy) the raw estimate underestimates the billed text
 *  by (k-1)×, and that gap is mis-attributed to the images, inflating the learned
 *  per-image cost (bounded only by the #4153 guards). Calibrate with the
 *  origin-scoped k̂ (degrades to raw when the factor is absent or the route differs)
 *  — the same mechanism as estimateInputTokens' local arm and the projectThinkingMass
 *  calibration (#7608). `origin` is normalized internally by applyEstimateCalibration. */
export function calibratedImageTextSide(
    session: Session,
    protocol: "anthropic" | "openai" | "responses" | "google",
    msgs: CoreMessage[],
    body: string | Buffer | Record<string, unknown>,
    origin: string | undefined,
): number {
    const kFactor = currentCalibrationFactor(session.stats, session.metadata?.lastModel);
    return applyEstimateCalibration(
        estimateCoreMessages(msgs) + estimateWireOverhead(protocol, body),
        kFactor,
        session.stats.calibratedEstimateOrigin,
        origin,
    );
}

/** Output-budget cap so input+output <= window. Returns the clamped budget, or
 *  undefined when no reduction is needed (requested already fits, or the cap
 *  drops below OUTPUT_CLAMP_FLOOR — i.e. input alone nearly fills the window,
 *  which is preflight/self-heal territory, not output starvation).
 *  #5596: the planning basis is the MEASURED input of this request only. The
 *  refused-dsh-replay ledger floor that #2490 used to feed it was dropped:
 *  those bytes are refused and never forwarded, so they are not a future
 *  input — planning against them pinned healthy lanes onto the 4096 capability
 *  floor for the session's life (the #5596 field incident). Future requests
 *  measure their own input; un-foldable overflow is owned by the per-request
 *  defenses (preflight / egress fuse, #4079/#4185).
 *  #3071: where a clamp DOES fire (cap >= OUTPUT_CLAMP_FLOOR), the 5% margin drags
 *  cap into the low thousands near the window (observed 1479/2623), starving the
 *  reply to an empty finish=length turn even though raw headroom still fits a normal
 *  reply. Floor the reduction target at min(OUTPUT_CLAMP_MIN_OUTPUT, window - input)
 *  — always <= window - input, so input+output can never exceed the window
 *  (fail-closed preserved). The sub-floor surrender above (cap < OUTPUT_CLAMP_FLOOR)
 *  stays byte-identical.
 *  #5596: `skipSafetyInflation` — set when the planning basis is NOT a token
 *  estimate of what will actually be sent but an over-counting high-water
 *  proxy of host-side scale (the dsh ledger floor: bytes/4, which reads ~18%
 *  above dsh's own tokenizer in the field). The #5278 safe pass inflates a
 *  systematically LOW local estimator; on an already-over-counting proxy it
 *  double-counts and, near the window, slams the clamp into the 4096
 *  capability-floor plateau (the #5596 field lane: 4096 where the raw formula
 *  gives ~28K). Absent → the #5278 two-pass behavior, byte-identical. */
export function clampOutputBudget(requested: number, inputEstimate: number, nativeWindow: number, knownOutputCeiling?: number, skipSafetyInflation?: boolean): number | undefined {
    const ceilingBound = typeof knownOutputCeiling === "number" && Number.isFinite(knownOutputCeiling) ? knownOutputCeiling : Number.POSITIVE_INFINITY;
    const clampFor = (est: number): number | undefined => {
        const margin = Math.max(OUTPUT_CLAMP_MIN_MARGIN, Math.ceil(est * OUTPUT_CLAMP_MARGIN_PCT));
        // #2011: max_tokens / max_completion_tokens / max_output_tokens are integer-typed on every
        // wire protocol. Since v0.1.181 est can carry a fraction: #1843 L1's learned
        // per-route image cost (learnedImageReserve in cache-ledger.ts — an EMA over
        // observed/nImages usage samples) takes precedence over the integer pixel/byte priors
        // (#488) when fresh matching evidence exists, which made this cap fractional and strict
        // upstreams rejected the whole turn with `max_tokens: Input should be a valid integer`.
        // Floor at the decision point so the emitted budget is always an integer (floor <= exact
        // headroom, so input+output <= window still holds).
        // #3833: the window headroom cap can sit ABOVE the model's declared output
        // ceiling (window - est - margin > ceiling). The ceiling is a hard upstream bound
        // (strict providers reject max_tokens above it with 400), so cap BOTH the headroom
        // and the #3071 floor to min(·, ceiling); absent a known ceiling (Infinity) every
        // term is byte-identical to before.
        const cap = Math.min(Math.floor(nativeWindow - est - margin), ceilingBound);
        if (cap < OUTPUT_CLAMP_FLOOR || cap >= requested) return undefined;
        // #3071: cap >= OUTPUT_CLAMP_FLOOR here. Never reduce below the capability
        // floor, bounded by raw headroom so input+output <= window still holds.
        const floorOut = Math.min(OUTPUT_CLAMP_MIN_OUTPUT, Math.floor(nativeWindow - est), ceilingBound);
        const clamped = Math.max(cap, floorOut);
        if (clamped >= requested) return undefined;
        return clamped;
    };
    // #5596: the planning basis is already an over-counting high-water proxy
    // (the dsh ledger floor) — the #5278 safe pass would double-count it.
    // See the function doc for the field numbers.
    if (skipSafetyInflation) return clampFor(inputEstimate);
    // #5278: judge on the safety-inflated estimate so a systematically low estimator
    // cannot eat the margin (see OUTPUT_CLAMP_ESTIMATE_SAFETY).
    const safe = clampFor(Math.ceil(inputEstimate * OUTPUT_CLAMP_ESTIMATE_SAFETY));
    if (safe !== undefined) return safe;
    // The inflated estimate dropped the cap below the capability floor (input alone
    // nearly fills the window — preflight/self-heal territory) while the raw formula
    // would still clamp (the #3071 pinned near-wall shapes). Re-run on the raw
    // estimate so we never surrender a clamp the raw formula applies — those regimes
    // stay byte-identical. Every other safe-path no-op implies the same no-op on the
    // raw path: a looser estimate only raises every term.
    return clampFor(inputEstimate);
}

/** #2490: translate the recorded dsh raw-ledger scale (stamped on the session
 *  by the guard in handle.ts) into a token floor for the clamp's planning
 *  basis. bytes/4 mirrors the default estimator's chars/4 caliber (the replay
 *  is JSON text riding the same wires). 0 when nothing was recorded — legacy
 *  behavior.
 *  Two stamp regimes (#5289): the REFUSAL path stamps a STICKY high-water over
 *  the envelope bytes — while compaction stays refused the raw ledger never
 *  shrinks (refused checkpoints never land), so the max bounds every future
 *  re-send, and decaying it would re-open the #2490 kill chain. The AUTHORED
 *  path (#3733) stamps the EXACT bytes of the folded snapshot just handed to
 *  dsh — that answer genuinely shrinks dsh's store to the snapshot, so the
 *  floor follows reality instead of ratcheting to the pre-answer peak (which
 *  starved small-window sessions permanently: 128K window − 93K stale floor
 *  ≈ 33K max output forever while the folded wire sat at ~49K). Lifetime ends
 *  with the session (metadata eviction). Known conservative residue: a
 *  checkpoint landing through a path invisible to bili (direct bypass; the
 *  #2028 opt-out was removed, #3666) leaves the old high until eviction —
 *  fail-closed over-tightening, accepted.
 *  Note (#3384): APPLICATION is gated by the clamp (see clampOutgoingOutput) —
 *  a stale high-water mark can no longer starve a healthy session outside the
 *  giant-request / enforced-target regimes. */
export function dshLedgerFloorTokens(metadata: Record<string, unknown> | undefined | null): number {
    const bytes = metadata?.["dshCompactionRefusedBytes"];
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return 0;
    return Math.ceil(bytes / 4);
}

// Only override genuine cadence silences — never the kernel's deliberate
// "nothing worth offering" suppressions. Two independent grounds, each pinned
// by its own issue:
//
// #2104 (submit-gate feasibility): decideNudge suppresses while
// compressibleRanges still carries the raw list (reason "max compressible <
// threshold" / "max pending < min benefit" — every range below
// minCompressRange). "List non-empty" used to read as "worth advertising", so
// past the escalation line the override injected a nudge whose range list
// compress would atomically reject — the nudge-vs-compress/acp_status
// contradiction of #2104, which fed a compress-loop (4 rejected/burned calls
// in 9 steps). Gate the override on the SAME submit gate compress applies —
// tokens >= minCompressRange (#847, the postCompressTail/handleAcpStatus
// filter, mirroring the kernel's own pendingByTier expression): the emergency
// line may only advertise ranges that are executable. minCompressRange 0
// (default) preserves the legacy any-non-empty-list semantics for direct
// callers.
//
// #3006 (net-benefit floor): this line sits INSIDE the kernel's non-pressure
// band (below its maxContextLimitPct over-limit line), where the kernel's
// refusal grounds are cadence/mass ("growth < floor", "max compressible <
// threshold") rather than benefit — so "shouldInject=false + an executable
// range exists" read as "worth forcing" even when the largest executable
// range was below the kernel's OWN minimum-benefit floor, the one it applies
// even in its pressure band (#198). Near-boundary sessions then folded in
// zero-yield loops: each sub-benefit fold rewrites the prefix from the fold
// anchor onward (observed ~65k tokens / ~60s of cache-miss reprocessing per
// fold), reclaims almost nothing, drops usage just under the line, and
// re-arms within a few turns. The override now requires the SAME pair the
// kernel's pressure branch compares — breakdown.maxPending vs
// breakdown.minPressureBenefit: the host may only advertise early what the
// kernel itself would accept under pressure. Hand-built decisions without
// those breakdown fields keep the pre-fix semantics (legacy fallback).
export function emergencyNudge(nudge: NudgeDecision | null | undefined, escalationPct: number = EMERGENCY_NUDGE_ESCALATION_PCT, minCompressRange: number = 0): boolean {
    if (!nudge || nudge.shouldInject) return false;
    if (nudge.contextUsage < escalationPct) return false;
    // Phantom-pressure guard mirror: the kernel already deferred the pressure
    // band because the meter was estimate-grade (no billing sample this
    // cycle) — this early-advertising arm must not re-arm against the same
    // bad reading. Hand-built decisions without the bit keep pre-fix semantics.
    if ((nudge.breakdown?.pressureDeferredNoSample ?? 0) === 1) return false;
    // #6762 mirror: the kernel held the pressure band because the latest tool
    // result FAILED — the model is about to act on a fresh failure, and a
    // nudge would make it compress and lose the error context. This arm must
    // not re-arm against the same round. Hand-built decisions without the bit
    // keep pre-fix semantics.
    if ((nudge.breakdown?.toolFailureHold ?? 0) === 1) return false;
    if (!nudge.compressibleRanges.some((r) => minCompressRange <= 0 || (r.chars ?? r.tokens * 4) >= minCompressRange)) return false;
    const b = nudge.breakdown;
    const minBenefit = b?.minPressureBenefit;
    return !(typeof minBenefit === "number" && Number.isFinite(minBenefit) && minBenefit > 0 && (b.maxPending ?? 0) < minBenefit);
}

export function emergencyNudgeForConfig(
    nudge: NudgeDecision | null | undefined,
    loopConfig: { compress: { minCompressRange: number }; nudge: { maxContextLimitPct?: number }; nudgeEscalationPct?: number },
): boolean {
    return emergencyNudge(
        nudge,
        resolveNudgeEscalationPct(loopConfig),
        loopConfig.compress.minCompressRange,
    );
}

/** #3461 problem 2: backoff for the EMERGENCY override. The pure check above
 * has no cadence of its own — once usage sits over the escalation line it
 * re-arms on EVERY request, so a headless client retrying a doomed request
 * injected the tier-1 nudge ~7×/second (field measurement, dsh/pi lanes). A
 * repeat injection carries no new information unless something changed that
 * could make compression newly viable or newly needed, so this wrapper adds a
 * per-session gate stamped on every ALLOWED injection. Re-arm grounds:
 *   - first injection under the current state (no gate yet / corrupt shape);
 *   - a reduction landed since (reductionKeyOf moved — same evidence self-heal
 *     D1 watches: committed fold → nextBlockId advanced, or plugin-lane
 *     compress tool stamped lastCompress): the payload shrank and still needs
 *     the prompt;
 *   - input grew by ≥ the flat growth step since (KDD #8 discipline; the step
 *     is loopConfig.nudge.growthFloor, flat 50K by default — NOT rescaled with
 *     the window): new content worth advising about;
 *   - wall-clock safety valve (SELF_HEAL_SUPPRESS_CAP_MS precedent, 10 min):
 *     one more injection so a permanently stuck session gets periodic reminders
 *     instead of silence forever.
 * Kernel-driven injections (nudge.shouldInject=true) never pass through here —
 * call sites OR them in BEFORE the emergency arm, so normal cadence is
 * untouched. State lives in session.metadata.emergencyNudgeGate (survives
 * restarts with the snapshot, visible on /__bili/sessions like selfHeal).
  * The escalation line is config-aware: an explicit compress.nudgeEscalationPct
  * (#5230) wins when set; otherwise resolveEmergencyEscalationPct (#7605) keeps
  * the default 0.70 and tracks maxContextLimitPct - 0.05 once an operator raises
  * the over-limit line above the 0.75 default. Call sites pass the resolved
  * loop config; resolution goes through resolveNudgeEscalationPct. */
 export function emergencyNudgeArmed(
    session: Session,
    nudge: NudgeDecision | null | undefined,
    minCompressRange: number,
    tokenCount: number,
    growthStep?: number,
    loopConfig?: { nudge?: { maxContextLimitPct?: number }; nudgeEscalationPct?: number },
): boolean {
    if (!emergencyNudge(nudge, resolveNudgeEscalationPct(loopConfig), minCompressRange)) return false;
    const now = Date.now();
    const key = reductionKeyOf(session);
    const raw = session.metadata["emergencyNudgeGate"];
    if (raw === null || typeof raw !== "object") {
        session.metadata["emergencyNudgeGate"] = { at: now, tokens: tokenCount, reductionKey: key };
        return true;
    }
    const g = raw as Record<string, unknown>;
    const prevAt = typeof g["at"] === "number" ? g["at"] : NaN;
    const prevTokens = typeof g["tokens"] === "number" ? g["tokens"] : NaN;
    const prevKey = typeof g["reductionKey"] === "string" ? g["reductionKey"] : undefined;
    const step = typeof growthStep === "number" && Number.isFinite(growthStep) && growthStep > 0 ? growthStep : 50_000;
    let arm = false;
    if (!Number.isFinite(prevAt) || !Number.isFinite(prevTokens) || prevKey === undefined) {
        arm = true; // corrupt/legacy shape → re-stamp
    } else if (prevKey !== key) {
        arm = true; // a reduction landed since the last injection
    } else if (tokenCount - prevTokens >= step) {
        arm = true; // a full flat-growth step of new content
    } else if (now - prevAt >= SELF_HEAL_SUPPRESS_CAP_MS) {
        arm = true; // wall-clock safety valve
    }
    if (arm) session.metadata["emergencyNudgeGate"] = { at: now, tokens: tokenCount, reductionKey: key };
    return arm;
}

export function clampOutgoingOutput(
    rebuilt: Record<string, unknown>,
    field: OutputBudgetField,
    ctx: { systemText: string; tools: unknown; processedMessages: CoreMessage[]; lastInputTokens: number; lastInputTokensSource?: string; nativeWindow: number; imageTokens: number; /** #2096: the headroom-adjusted window nudge/preflight enforce
     *  (nativeWindow minus the output reservation). LOG HONESTY ONLY — the cap is
     *  deliberately computed against nativeWindow (the true upstream constraint
     *  input+out <= window), never against this one: when max_tokens > 25% of the
     *  window the overflow boundary lies BELOW the headroom target, so capping
      *  against it would no-op exactly when post-compression turns need the
      *  guarantee most (#453). */ headroomWindow?: number;
      /** #2122/#1933 F1: per-route estimator calibration — scales the local-est
        *  side of estimateInputTokens so the clamp judges the payload on the same
        *  provider-billed scale as preflight/nudge. Absent → legacy raw behavior. */ kFactor?: number; kOrigin?: string; origin?: string;
      /** #3833: the model's declared output ceiling (resolveKnownOutputCeiling, the
        *  same source chain as the #546 restore floor). Binds the clamp's cap so an
        *  outgoing max_tokens never exceeds it even when window headroom allows more
        *  — the hard upstream bound strict providers enforce with a 400. Absent →
        *  byte-identical legacy window-only cap. */ knownOutputCeiling?: number;
      /** #5664 render-snapshot lane: additive FROZEN-ROW basis for the local
       *  est side when ctx.processedMessages holds only the bounded tail
       *  (cumulative Σ estimateCoreMessages over the stored rows). Absent →
       *  byte-identical legacy behavior. */ inputEstBaseTokens?: number },
    sessionId: string,
    log: (level: string, msg: string) => void,
    /** #3148: optional visibility hook — invoked with the exact clamp event when
     *  a cap is applied (callers record it on session.stats for acp_status).
     *  Never affects the wire decision. */
    onClamped?: (info: { raw: number; capped: number; window: number; planningInput: number }) => void,
): void {
    const raw = readOutputBudget(rebuilt, field);
    if (typeof raw !== "number") return;
    // #488/#2558: images ride along in the rebuilt body but are invisible to the text
    // model — without them the cap is too generous and input+output can still overflow.
    // estimateInputTokens prices them onto the local-est arm only (a usage-grade baseline
    // already bills them), so the clamp judges the payload on the same max(baseline, est +
    // reserve) caliber as preflight/metering instead of double-counting every image.
    const loadedToolTokens = field === "max_output_tokens" ? countLoadedToolTokens(rebuilt) : 0;
    const inputEstimate = estimateInputTokens(ctx.processedMessages, ctx.systemText, ctx.tools, ctx.lastInputTokens, ctx.lastInputTokensSource, ctx.kFactor, ctx.kOrigin, ctx.origin, loadedToolTokens, ctx.imageTokens, typeof ctx.inputEstBaseTokens === "number" ? ctx.inputEstBaseTokens : 0);
    // #5596: plan against the MEASURED input of THIS request only. The refused
    // dsh compaction replay size (session.metadata.dshCompactionRefusedBytes,
    // dshLedgerFloorTokens) used to raise this basis (#2490, gated since
    // #3384) — but those bytes are refused and never forwarded, so they are
    // not a future input; the sticky high-water pinned healthy lanes onto the
    // 4096 capability floor for the session's life (the #5596 field incident).
    // Future requests measure their own input; un-foldable overflow is owned
    // by the per-request defenses (preflight / egress fuse, #4079/#4185).
    const capped = clampOutputBudget(raw, inputEstimate, ctx.nativeWindow, ctx.knownOutputCeiling);
    if (capped !== undefined) {
        writeOutputBudget(rebuilt, field, capped);
        // #2096: in the band (headroom target, native window) the clamp can only
        // guarantee native-window fit — preflight/compression is what can pull
        // the input back under the enforced target. Say so instead of advertising
        // rescue right before the turn dies.
        const overTarget = ctx.headroomWindow !== undefined && ctx.headroomWindow < ctx.nativeWindow && inputEstimate >= ctx.headroomWindow;
        log("info", `[${sessionId}] output budget clamped ${raw} -> ${capped} (input~${inputEstimate}, window=${ctx.nativeWindow}); prevents input+output overflow (#453)${overTarget ? `; input already exceeds the headroom-adjusted target ~${ctx.headroomWindow} that nudge/preflight enforce — only compression can recover it, this clamp guarantees native-window fit only (#2096)` : ""}`);
        onClamped?.({ raw, capped, window: ctx.nativeWindow, planningInput: inputEstimate });
    }
}


// integration/final: restored from the merged branch that owned it.
function responsesOverheadSystemText(parsed: Record<string, unknown>): string {
    try {
        return responsesToCore(parsed as ResponsesRequestBody).systemParts.join("\n");
    } catch {
        const parts: string[] = [];
        const instructions = parsed.instructions;
        if (typeof instructions === "string" && instructions.length > 0) parts.push(instructions);
        else if (Array.isArray(instructions)) {
            const joined = instructions
                .map((part) => (typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : ""))
                .join("\n");
            if (joined.length > 0) parts.push(joined);
        }
        if (Array.isArray(parsed.input)) {
            for (const raw of parsed.input as Array<unknown>) {
                if (!raw || typeof raw !== "object") continue;
                const item = raw as Record<string, unknown>;
                if (item.role !== "system" && item.role !== "developer") continue;
                const text = responsesSysDevItemText(item);
                if (text.length > 0) parts.push(text);
            }
        }
        return parts.join("\n");
    }
}
