// #5596: refused replay bytes are a diagnostic watermark, never an output
// planning input. The earlier raw-floor calibration proposal is retired by
// 3aa04c984b3295681c5abc153d368d4ee2f50eeb. Keep the incident shapes pinned
// against measured input, including the #5278 safe pass, #3071 capability
// floor, near-wall surrender, and refusal/authored watermark lifecycle.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, _resetSessionsForTest } from "../src/session.ts";
import { clampOutgoingOutput, dshLedgerFloorTokens } from "../src/server/budget.ts";
import { DSH_COMPACTION_INSTRUCTION_PREFIX } from "../src/server/dsh-compaction-guard.ts";
import { BILI_SNAPSHOT_TAG_PREFIX } from "../src/server/dsh-authored-compaction.ts";

// ---------------------------------------------------------------------------
// Unit: measured-input planning after the refused-floor retirement.

type CtxArgs = Parameters<typeof clampOutgoingOutput>[2];

const ctxOf = (over: Partial<CtxArgs>): CtxArgs => ({
    systemText: "",
    tools: undefined,
    processedMessages: [{ role: "user", text: "hello" } as never],
    lastInputTokens: 30_000,
    lastInputTokensSource: "usage",
    nativeWindow: 256_000,
    headroomWindow: 256_000, // real dsh deployments run headroom ~= declared window
    imageTokens: 0,
    ...over,
}) as CtxArgs;

const clampLog = (lines: string[]): ((level: string, msg: string) => void) =>
    (level, msg) => { if (level === "info" || level === "warn") lines.push(msg); };

test("A1 #5596: measured 184K input gets 39614 instead of the refused-floor plateau", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 128_384 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 184_000 }), "s-5596-a", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 39_614, "safe input 206080 plus margin 10304 leaves 39614");
    assert.match(lines[0] ?? "", /input~184000/);
});

test("A1 #5596: healthy measured 100K input keeps the full 128384", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 128_384 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 100_000 }), "s-5596-b", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 128_384, "refused bytes cannot reduce a healthy measured-input budget");
    assert.equal(lines.length, 0);
});

test("A1: measured-input planning keeps the #5278 safe pass byte-identical", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 384_000 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 700_000, nativeWindow: 1_000_000, headroomWindow: 1_000_000 }), "s-5596-c", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 176_798, "#5278 safe pass intact on measured-input planning");
});

test("A1 #5596: the healthy #3384 giant-request shape keeps 384000", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 384_000 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 89_699, nativeWindow: 1_000_000, headroomWindow: 1_000_000 }), "s-5596-d", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 384_000, "the retired 25% request gate cannot activate refused-byte planning");
    assert.equal(lines.length, 0);
});

test("A1: measured near-wall input still reaches the #3071 capability floor", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 128_384 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 216_690 }), "s-5596-e", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 4_096, "measured safe input 242693 leaves cap 1172, raised to 4096");
});

test("A1: the #5278 safe pass survives below the former giant-request gate", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 20_000 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 70_000, nativeWindow: 100_000, headroomWindow: 75_000 }), "s-5596-g", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 17_678, "safe input 78401 plus margin 3921 leaves 17678");
});

test("A1: measured input beyond the wall preserves the sub-floor surrender", () => {
    const lines: string[] = [];
    const rebuilt: Record<string, unknown> = { max_tokens: 128_384 };
    clampOutgoingOutput(rebuilt, "max_tokens", ctxOf({ lastInputTokens: 254_000 }), "s-5596-f", clampLog(lines));
    assert.equal(rebuilt.max_tokens, 128_384, "cap below OUTPUT_CLAMP_FLOOR leaves per-request defenses to handle overflow");
    assert.equal(lines.length, 0);
});

test("A1: dshLedgerFloorTokens reads the diagnostic watermark and a cleared key", () => {
    assert.equal(dshLedgerFloorTokens({}), 0, "deleted key has no watermark");
    assert.equal(dshLedgerFloorTokens({ dshCompactionRefusedBytes: 866_760 }), 216_690, "recorded high-water remains observable");
});

// ---------------------------------------------------------------------------
// E2E: the field shape end-to-end (100K window, openai wire).
//
// Filler 330_000 chars creates a refusal watermark around 82.5K tokens.
// The next short request must retain its full budget despite that watermark.

const E2E_WINDOW = 100_000;
const GIANT = 25_000; // 25% of the window — the #3384 giant line (inclusive)

function chatSse(text: string, usage: { prompt_tokens: number; completion_tokens: number }): string {
    const chunk = (delta: Record<string, unknown>, finish: string | null, extra?: Record<string, unknown>): string =>
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    return chunk({ role: "assistant" }, null) + chunk({ content: text }, null) + chunk({}, "stop", { usage }) + "data: [DONE]\n\n";
}

// 24 messages × ~1.5k chars (~375 tokens each, ~9K total): the default
// protection zone leaves the oldest messages compressible, so the mock's
// m00001..m00008 range lands an active block (armBlock).
function conversation(): { role: string; content: string }[] {
    const out: { role: string; content: string }[] = [];
    for (let i = 0; i < 24; i++) {
        out.push({ role: i % 2 === 0 ? "user" : "assistant", content: `Message ${i} of the working session. ` + `WORK_${i}_content_`.repeat(88) });
    }
    return out;
}

type Call = { maxTokens: number | null };

type Harness = {
    calls: Call[];
    url: string;
    sessionOf: (label: string) => { meta: { label: string }; state: { blocks: { id: string; active: boolean }[] }; metadata: Record<string, unknown> } | undefined;
};

async function withHarness(fn: (h: Harness) => Promise<void>, optsOverride: Partial<ProxyOptions> = {}): Promise<void> {
    const calls: Call[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: { messages?: unknown[]; max_tokens?: number };
            try {
                parsed = JSON.parse(raw);
            } catch {
                res.writeHead(400, { "content-type": "application/json" });
                res.end('{"error":{"message":"unparseable"}}');
                return;
            }
            const messages = (parsed.messages ?? []) as Array<{ content?: unknown }>;
            const chars = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
            calls.push({ maxTokens: typeof parsed.max_tokens === "number" ? parsed.max_tokens : null });
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (messages.length >= 20) {
                // armBlock turn: the model compresses the oldest pair → active block.
                const args = JSON.stringify({ content: [{ startId: "m00001", endId: "m00008", topic: "setup", summary: "SETUP-FOLDED-SUMMARY-LONG-ENOUGH-FOR-KERNEL-MIN-LENGTH-CHECK" }] });
                res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_p", type: "function", function: { name: "compress", arguments: args } }] } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "done compressing" } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
                res.end();
                return;
            }
            res.end(chatSse("forwarded answer", { prompt_tokens: Math.max(1, Math.round(chars / 40)), completion_tokens: 3 }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: E2E_WINDOW } } } },
        modelContextLimit: E2E_WINDOW,
        kernelConfig: defaultConfig(E2E_WINDOW, { preserveRecentMessages: 2, preserveRecentTokens: 2000 }),
        compress: { injectTool: true, injectNudge: true },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
        ...optsOverride,
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    const h: Harness = {
        calls,
        url: `http://127.0.0.1:${port}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        sessionOf: (label) => listSessions().find((x) => x.meta.label === label) as never,
    };
    try {
        await fn(h);
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
        delete process.env.BILI_DSH_AUTHORED_COMPACTION;
    }
}

async function turn(h: Harness, label: string, messages: unknown[], extra: Record<string, unknown> = {}): Promise<{ status: number; body: string }> {
    const r = await fetch(h.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": label },
        body: JSON.stringify({ model: "gpt-test", stream: true, messages, ...extra }),
    });
    return { status: r.status ?? 0, body: await r.text() };
}

async function postRaw(h: Harness, label: string, body: string): Promise<{ status: number; body: string }> {
    const r = await fetch(h.url, { method: "POST", headers: { "content-type": "application/json", "x-acp-session": label }, body });
    return { status: r.status ?? 0, body: await r.text() };
}

/** One normal turn that leaves an active block behind (authored gate). */
async function armBlock(h: Harness, label: string): Promise<void> {
    const r = await turn(h, label, conversation());
    assert.equal(r.status, 200, r.body);
    const s = h.sessionOf(label);
    assert.ok(s, "session exists");
    assert.ok(s!.state.blocks.some((b) => b.active), "setup created an active block");
}

function compactionEnvelope(filler: string): string {
    return JSON.stringify({
        model: "gpt-test",
        stream: true,
        messages: [
            { role: "user", content: filler },
            { role: "user", content: `${DSH_COMPACTION_INSTRUCTION_PREFIX} Condense the conversation above.` },
        ],
    });
}

test("e2e A1 #5596: a refused envelope records a watermark without shrinking the next giant turn", async () => {
    await withHarness(async (h) => {
        const envelope = compactionEnvelope("x".repeat(330_000));
        const r = await postRaw(h, "s-5596-r", envelope);
        assert.equal(r.status, 422, r.body);
        assert.equal(JSON.parse(r.body).error.code, "dsh_compaction_refused");
        const s = h.sessionOf("s-5596-r")!;
        const floor = dshLedgerFloorTokens(s.metadata);
        assert.equal(floor, Math.ceil(Buffer.byteLength(envelope) / 4), "refusal still records the high-water (the #2490 pin)");
        // Giant normal turn (25% of the window — the #3384 giant line):
        const g = await turn(h, "s-5596-r", [{ role: "user", content: "hello" }], { max_tokens: GIANT });
        assert.equal(g.status, 200, g.body);
        assert.ok(floor > E2E_WINDOW * 0.75 && floor < E2E_WINDOW, "watermark remains in the discriminating near-wall band");
        assert.equal(h.calls[h.calls.length - 1].maxTokens, GIANT, "measured short input retains the full requested budget");
        assert.equal(dshLedgerFloorTokens(s.metadata), floor, "normal planning preserves the diagnostic refusal watermark");
    });
});

test("e2e A2: an authored checkpoint landing clears the floor — the next giant turn goes out unclamped", async () => {
    await withHarness(async (h) => {
        await armBlock(h, "s-5596-a");
        process.env.BILI_DSH_AUTHORED_COMPACTION = "1";
        const envelope = compactionEnvelope("x".repeat(330_000));
        const r = await postRaw(h, "s-5596-a", envelope);
        assert.equal(r.status, 200, r.body);
        assert.ok(r.body.includes(BILI_SNAPSHOT_TAG_PREFIX), "authored checkpoint answered locally");
        const s = h.sessionOf("s-5596-a")!;
        assert.equal(s.metadata["dshAuthoredCompactions"], 1, "authored counter");
        assert.equal(s.metadata["dshCompactionRefusedBytes"], undefined, "#5596: the landed checkpoint resets dsh's raw ledger — the floor is cleared");
        assert.equal(dshLedgerFloorTokens(s.metadata), 0, "no floor for the next turn");
        // The next giant turn plans against the folded view alone:
        const g = await turn(h, "s-5596-a", [{ role: "user", content: "hello" }], { max_tokens: GIANT });
        assert.equal(g.status, 200, g.body);
        // Pre-A2 the stale 330KB envelope (floor ~82.5K) would have driven
        // this turn's clamp to ~13K; with the floor cleared the folded
        // estimate (~6-7K) leaves the full 25K budget intact.
        assert.equal(h.calls[h.calls.length - 1].maxTokens, GIANT, "no floor → no clamp, the requested budget goes out");
    });
});
