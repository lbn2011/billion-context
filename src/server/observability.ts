import { log as loggerLog } from "../logger.js";
import { maskUrlsInText } from "../log-mask.js";
import { bodyDumpEnabled as knobBodyDumpEnabled } from "../knobs.js";

// Body dumps (dumps/req-*.json, raw/*-REQ.txt, raw/*-RES.txt, raw/*-INCOMING.txt,
// req-*-REREQUEST.json) write the full plaintext request body and are off by
// default. They are decoupled from --debug (verbose logging) and enabled only
// with ACP_DUMP_BODY=1 / diagnostics.dumpBody so `bili <client>` users don't
// leak conversation bodies to disk by default (#276).
export function bodyDumpEnabled(): boolean {
    return knobBodyDumpEnabled();
}

// Raw dumps are best-effort: a failure (disk full, locked dir, EPERM) must not
// break the request, but a silently-stopped dump hides real problems (#362).
// Rate-limited so a stuck dir doesn't spam the log.
let dumpFailCount = 0;
let lastDumpFailLog = 0;
export function logDumpFailure(where: string, err: unknown): void {
    dumpFailCount++;
    const now = Date.now();
    if (dumpFailCount === 1 || now - lastDumpFailLog >= 60_000) {
        lastDumpFailLog = now;
        const msg = err instanceof Error ? err.message : String(err);
        loggerLog("warn", `[dump] ${where} failed (total ${dumpFailCount}x): ${msg}`);
    }
}

// Non-protocol paths (client telemetry like /api/v1/event/report, ...) are
// forwarded unchanged — expected, not an error. Logging every hit spammed the
// log (~20k lines in one user's capture, #362). Per-path: first 3 at warn, one
// "suppressed" notice, then silent.
//
// #5763: the counter is a WINDOWED view, not a since-start ledger. An entry whose
// last hit is older than UNRECOGNIZED_PATH_TTL_MS drops out of BOTH the log-
// suppression state and the /__bili/stats + acp_status panel — a one-off probe
// from days ago must not stay resident on the panel looking like an active fault.
// firstSeen/lastSeen are surfaced so the reader can tell "just happened" from "stale".
export const UNRECOGNIZED_PATH_TTL_MS = 24 * 60 * 60 * 1000;
type UnrecognizedPathEntry = { count: number; firstSeen: number; lastSeen: number };
const unrecognizedPathCounts = new Map<string, UnrecognizedPathEntry>();

function pruneExpiredPaths(now: number): void {
    for (const [key, entry] of unrecognizedPathCounts) {
        if (now - entry.lastSeen > UNRECOGNIZED_PATH_TTL_MS) unrecognizedPathCounts.delete(key);
    }
}

export function logUnrecognizedPath(log: (level: string, msg: string) => void, url: string): void {
    // Strip the query before masking: a varying query (?ts=…) would otherwise
    // split one endpoint into unbounded keys and defeat the rate limit.
    const key = maskUrlsInText(url.split("?")[0]);
    const now = Date.now();
    pruneExpiredPaths(now);
    const existing = unrecognizedPathCounts.get(key);
    const entry: UnrecognizedPathEntry = existing
        ? { count: existing.count + 1, firstSeen: existing.firstSeen, lastSeen: now }
        : { count: 1, firstSeen: now, lastSeen: now };
    unrecognizedPathCounts.set(key, entry);
    if (entry.count <= 3) {
        log("warn", `unrecognized path ${key} — not a known protocol (/chat/completions, /llm_raw_chat, /v1/messages, /responses, /responses/compact); forwarding unchanged`);
    } else if (entry.count === 4) {
        log("info", `unrecognized path ${key}: forwarding unchanged; further occurrences suppressed`);
    }
}

// #5211: origin-form path refused LOCALLY instead of spliced onto the
// configured upstream — a mistargeted local/private API payload must never
// leave the machine. Same per-path rate limit as logUnrecognizedPath so a
// stuck caller cannot spam the log; surfaced at /__bili/stats like its sibling.
const refusedForeignPathCounts = new Map<string, number>();
export function logRefusedForeignPath(log: (level: string, msg: string) => void, url: string): void {
    const key = maskUrlsInText(url.split("?")[0]);
    const n = (refusedForeignPathCounts.get(key) ?? 0) + 1;
    refusedForeignPathCounts.set(key, n);
    if (n <= 3) {
        log("warn", `refused foreign path ${key} locally (404) — not a model API path and no providers declaration covers it; forwarding would splice the caller's payload onto the configured upstream (#5211); further occurrences suppressed`);
    } else if (n === 4) {
        log("info", `refused foreign path ${key}: further occurrences suppressed`);
    }
}

// #1290/#5211: instance-level views — surfaced at /__bili/stats
// (unrecognizedPaths / refusedForeignPaths) and in the /acp status report so
// "this path never got compressed" (or "was never forwarded at all") is
// visible in a status face, not just 3 transient stderr warns.
type UnrecognizedPathStats = { total: number; paths: Record<string, number> };
export function getUnrecognizedPathStats(): UnrecognizedPathStats {
    const now = Date.now();
    pruneExpiredPaths(now);
    const paths: Record<string, number> = {};
    const firstSeen: Record<string, string> = {};
    const lastSeen: Record<string, string> = {};
    let total = 0;
    for (const [path, entry] of unrecognizedPathCounts) {
        paths[path] = entry.count;
        firstSeen[path] = new Date(entry.firstSeen).toISOString();
        lastSeen[path] = new Date(entry.lastSeen).toISOString();
        total += entry.count;
    }
    return { total, paths, firstSeen, lastSeen };
}

export function _resetUnrecognizedPathStatsForTest(): void {
    unrecognizedPathCounts.clear();
}
export function getRefusedForeignPathStats(): UnrecognizedPathStats {
    const paths: Record<string, number> = {};
    let total = 0;
    for (const [path, n] of refusedForeignPathCounts) {
        paths[path] = n;
        total += n;
    }
    return { total, paths };
}

// Model-enumeration endpoints clients probe at startup (omp's openai-models-list
// discovery). Expected passthroughs, not unknown protocols — #393: exempt from
// the warn-level "unrecognized path" log.
export function isModelDiscoveryPath(path: string): boolean {
    return path.replace(/\/+$/, "").endsWith("/models");
}

// #6641: client-side bypass — a host plugin (dsh lane) detected a model request
// whose URL is not a recognized model endpoint and sent it DIRECT (uncompressed),
// so the proxy never saw it. The host reports each distinct endpoint once per
// process (bounded like unroutedEndpoints in dsh-native.ts) so acp_status can
// surface "lane bypassed, compression inactive" instead of the misleading
// "0 messages / nothing compressible".
const unroutedModelEndpointCounts = new Map<string, number>();
export function logUnroutedModelEndpoint(url: string): void {
    const key = maskUrlsInText(url.split("?")[0]);
    const n = (unroutedModelEndpointCounts.get(key) ?? 0) + 1;
    unroutedModelEndpointCounts.set(key, n);
}

type UnroutedModelEndpointStats = { total: number; endpoints: Record<string, number> };
export function getUnroutedModelEndpointStats(): UnroutedModelEndpointStats {
    const endpoints: Record<string, number> = {};
    let total = 0;
    for (const [ep, n] of unroutedModelEndpointCounts) {
        endpoints[ep] = n;
        total += n;
    }
    return { total, endpoints };
}

// #3129: Antigravity fires seven non-model /v1internal:* control-plane POSTs
// (loadCodeAssist, fetchUserInfo, retrieveUserQuotaSummary, listExperiments,
// fetchAdminControls, fetchAvailableModels, writeTrajectoryAcls) at startup and
// during a session. Expected passthroughs — exempt from the "unrecognized path"
// warn/stats like isModelDiscoveryPath. The three model endpoints are matched by
// googlePathKind and never reach this path, so they are excluded by the lookahead.
export function isV1InternalControlPlanePath(path: string): boolean {
    // The proxy sees these as `/bili/<origin>/v1internal:<ep>` — match the
    // endpoint by suffix so the routing prefix doesn't defeat the exemption.
    const p = path.split("?", 2)[0];
    return /\/v1internal:(?!streamGenerateContent$|generateContent$|countTokens$)/.test(p);
}

// Claude Code Remote Control long-polls /v1/environments/<env>/work/poll (about
// once a second per registered session, each on a fresh MITM tunnel). It is a
// known, expected passthrough — never compressed — so exempt it from the
// "unrecognized path" warn/stats like isModelDiscoveryPath /
// isV1InternalControlPlanePath (#7727). Match the endpoint by suffix (not
// start-anchored) so a routing prefix (`/bili/<origin>/…`) does not defeat the
// exemption, mirroring isV1InternalControlPlanePath. PR #7723's isQuietPollPath
// covers the per-request log-suppression side of the same path; this predicate
// is the gate-exemption side and is self-contained so it does not depend on
// #7723 landing.
export function isRcWorkPollPath(path: string): boolean {
    const p = path.split("?", 2)[0];
    return /\/v1\/environments\/[^/?]+\/work\/poll\/?$/.test(p);
}
