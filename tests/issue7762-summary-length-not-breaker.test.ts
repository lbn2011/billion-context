import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";

_setStoreForTest(new SessionStore({ enabled: false }));

// #7762: summary-length validation failures ("Summary too long (N chars, max
// M)") are the one class the caller repairs with a parameter (summaryMaxChars)
// or by splitting the range — the receipt itself says so. Counting them toward
// the 3-strike COMPRESS LOOP breaker made a single receipt carry two
// contradictory instructions: "Or pass summaryMaxChars to increase the limit"
// and "STOP calling compress now". Three over-long attempts then left the
// session armed with no working recovery path. A length failure must still hit
// the spec-level repeat guard, but never arm or advance the session breaker.

const OVERLONG = "s".repeat(21000); // default compress.maxSummaryLength is 20000

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

function makeSession(): Session {
    return {
        id: `issue7762-${randomUUID()}`,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 15000, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

function makeCtx(messages: CoreMessage[], config?: Config): RewriteCtx & { session: Session; config: Config } {
    const session = makeSession();
    const res = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 });
    session.state.messageRefs = res.map;
    return { core: createCore(), config: config ?? defaultConfig(200000), messages, session, log: () => {} };
}

function compressArgs(startId: string, endId: string, summary: string) {
    return JSON.parse(JSON.stringify({ content: [{ startId, endId, summary }] }));
}

// Eight 3000-char messages: any 4-message span clears minCompressRange (5000)
// while leaving the protected tail untouched.
function fixture(): CoreMessage[] {
    return Array.from({ length: 8 }, (_, i) => textMsg(`raw_${i + 1}`, i % 2 === 0 ? "assistant" : "user", String.fromCharCode(97 + i).repeat(3000)));
}

test("#7762: three over-long summaries never arm the compress loop breaker", () => {
    const ctx = makeCtx(fixture());
    const outs: string[] = [];
    // Different ranges keep the spec-level repeat guard from firing; the
    // session-level streak is what this issue is about.
    for (const [s, e] of [["m00001", "m00004"], ["m00002", "m00005"], ["m00003", "m00006"]]) {
        const out = applyRanges(parseCompressInput(compressArgs(s, e, OVERLONG)), ctx);
        outs.push(out.text);
    }
    for (const text of outs) {
        assert.match(text, /Summary too long/);
        assert.doesNotMatch(text, /COMPRESS CIRCUIT BREAKER/);
        assert.doesNotMatch(text, /STOP calling compress now/);
        // The actionable fix stays in the receipt.
        assert.match(text, /summaryMaxChars/);
    }
    assert.equal(ctx.session.metadata["compressFailStreak"], undefined, "length failures must not create a breaker streak");
});

test("#7762: a length failure while armed by another cause keeps its fix path", () => {
    const ctx = makeCtx(fixture());
    // Arm the breaker with genuine semantic failures ("too small").
    for (let i = 0; i < 3; i++) {
        // A single 3000-char message is under minCompressRange (5000).
        const out = applyRanges(parseCompressInput(compressArgs(`m0000${i + 1}`, `m0000${i + 1}`)), ctx);
        assert.match(out.text, /too small/);
    }
    const armed = ctx.session.metadata["compressFailStreak"] as { n: number } | undefined;
    assert.ok(armed && armed.n >= 3, "the semantic failures armed the breaker");
    const out = applyRanges(parseCompressInput(compressArgs("m00001", "m00004", OVERLONG)), ctx);
    assert.match(out.text, /Summary too long/);
    assert.match(out.text, /summaryMaxChars/);
    assert.doesNotMatch(out.text, /STOP calling compress now/);
});
