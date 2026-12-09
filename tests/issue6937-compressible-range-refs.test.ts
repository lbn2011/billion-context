import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../kernel/src/config.js";
import { SUMMARY_HEADER } from "../kernel/src/prune.js";
import {
    buildCompressibleRanges,
    computeProtectedRefs,
    mergeRangesToThreshold,
    screenRecommendedUnits,
} from "../kernel/src/recommend.js";
import { BLOCKED_REF, indexToRef } from "../kernel/src/refs.js";
import { createInitialState } from "../kernel/src/state.js";
import { defaultCountTokens } from "../kernel/src/tokenize.js";
import type { CompressionBlock, CoreMessage } from "../kernel/src/types.js";

// #6937: pin the shared lister, not the model's recollection of old nudges.
// Keep every stage nonempty so an accidentally empty lister cannot pass.
const TEXT = "historical detail worth retaining precisely. ".repeat(160);

function fixture() {
    const state = createInitialState();
    const messages: CoreMessage[] = [];
    function bind(message: CoreMessage, index: number): void {
        const ref = indexToRef(index);
        state.messageRefs.byRaw[message.id] = ref;
        state.messageRefs.byRef[ref] = message.id;
    }
    for (let i = 1; i <= 40; i++) {
        const message: CoreMessage = { id: `n${i}`, role: i % 9 === 0 ? "user" : "assistant", contentType: "text", text: TEXT };
        messages.push(message);
        bind(message, i);
    }
    function cover(ids: string[]): void {
        const block: CompressionBlock = {
            blockId: "b1", runId: "r1", tier: 1, summary: "folded history",
            directMessageIds: ids, effectiveMessageIds: ids, directBlockIds: [],
            compressedTokens: 100, createdAt: 1, survivedCount: 0, generation: "young", active: true,
        };
        state.blocks.push(block);
    }
    function check(forbidden: string[] = []): void {
        const config = defaultConfig(100000, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
        const protectedRefs = computeProtectedRefs(messages, state, config, defaultCountTokens);
        const raw = buildCompressibleRanges(messages, state, config, protectedRefs, defaultCountTokens, messages).compressible;
        const merged = mergeRangesToThreshold(raw, 100);
        const screened = screenRecommendedUnits(merged, messages, state, config, protectedRefs);
        const present = new Set(messages.map((message) => message.id));
        for (const [stage, ranges] of Object.entries({ raw, merged, screened })) {
            assert.ok(ranges.length > 0, `${stage}: fixture must exercise the lister`);
            for (const range of ranges) {
                for (const ref of [range.startRef, range.endRef]) {
                    assert.match(ref, /^m\d{5,}$/);
                    const id = state.messageRefs.byRef[ref];
                    assert.ok(id, `${stage}: ${ref} must resolve in byRef`);
                    assert.ok(present.has(id), `${stage}: ${ref} must name a resent message`);
                    assert.equal(state.messageRefs.byRaw[id], ref, `${stage}: ref bindings must agree`);
                    assert.ok(!forbidden.includes(ref), `${stage}: ${ref} is not an eligible endpoint`);
                }
            }
        }
    }
    return { state, messages, bind, cover, check };
}

for (const covered of [false, true]) {
    test(`#6937: ${covered ? "covered holes" : "dense history"} keep allocated, resolvable range endpoints`, () => {
        const f = fixture();
        if (covered) f.cover(Array.from({ length: 10 }, (_, index) => `n${20 + index}`));
        f.check();
    });
}

test("#6937: BLOCKED control-plane rows cannot become range endpoints", () => {
    const f = fixture();
    for (let i = f.messages.length - 1; i >= 0; i--) {
        const call: CoreMessage = { id: `call-${i}`, role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: `c${i}`, text: "{}" };
        const result: CoreMessage = { id: `result-${i}`, role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: `c${i}`, text: "done" };
        f.messages.splice(i + 1, 0, call, result);
        f.state.messageRefs.byRaw[call.id] = BLOCKED_REF;
        f.state.messageRefs.byRaw[result.id] = BLOCKED_REF;
    }
    f.check([BLOCKED_REF]);
});

test("#6937: dead and non-resent mappings cannot become range endpoints", () => {
    const f = fixture();
    f.messages.splice(4, 1);
    const dead = indexToRef(5);
    f.state.deadRefs = [dead];
    const ghost: CoreMessage = { id: "ghost", role: "assistant", contentType: "text", text: TEXT };
    f.bind(ghost, 99);
    f.check([dead, indexToRef(99)]);
});

test("#6937: a mid-array summary's fresh high ref is not a range endpoint", () => {
    const f = fixture();
    const summary: CoreMessage = { id: "summary", role: "assistant", contentType: "text", text: `${SUMMARY_HEADER} — b1\nfolded history` };
    f.messages.splice(5, 0, summary);
    f.bind(summary, 50);
    f.cover(["n1", "n2"]);
    f.check([indexToRef(50)]);
});
