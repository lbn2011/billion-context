import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAbsorb } from "../src/absorb.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { assignRefs, refForRaw } from "../src/refs.js";
import type { CompressionState, Config, CoreMessage } from "../src/types.js";

// #7826: compress.absorb.excludeTools is documented as "never absorbable,
// independent of protectedTools". isAbsorbCandidate enforced it on the prompt
// side, but applyAbsorb — the execution path — recorded the pair anyway, so
// hideAbsorbedMessages then hid a result the config promised to keep visible.

function pair(toolName: string): CoreMessage[] {
    return [
        {
            id: "c1",
            role: "assistant",
            contentType: "tool-call",
            toolName,
            toolCallId: "call1",
            text: "{}",
        },
        {
            id: "r1",
            role: "tool",
            contentType: "tool-result",
            toolName,
            toolCallId: "call1",
            text: "x".repeat(4800),
        },
    ];
}

function absorbConfig(overrides: Partial<Config["absorb"]> = {}): Config["absorb"] {
    return {
        enabled: true,
        toolName: "absorb",
        minToolTokens: 1000,
        contextThresholdPct: 0,
        excludeTools: [],
        mediaOnly: false,
        ...overrides,
    };
}

function stateWithRefs(messages: CoreMessage[]): CompressionState {
    const state = createInitialState();
    state.messageRefs = assignRefs(messages, {
        existing: state.messageRefs,
        nextIndex: 1,
    }).map;
    return state;
}

test("#7826 applyAbsorb refuses results of excludeTools patterns", () => {
    const messages = pair("mcp__secret__fetch");
    const state = stateWithRefs(messages);
    const config = defaultConfig(200000, {
        absorb: absorbConfig({ excludeTools: ["mcp__secret__*"] }),
    });
    const ref = refForRaw(state.messageRefs, "r1")!;
    const outcome = applyAbsorb({ ref, summary: "distilled", messages, state, config });
    assert.equal(outcome.ok, false);
    assert.match(outcome.resultText, /excluded from absorb/);
    assert.equal(outcome.state.absorbed?.length ?? 0, 0);
});

test("#7826 applyAbsorb still absorbs tools outside excludeTools", () => {
    const messages = pair("read");
    const state = stateWithRefs(messages);
    const config = defaultConfig(200000, {
        absorb: absorbConfig({ excludeTools: ["mcp__secret__*"] }),
    });
    const ref = refForRaw(state.messageRefs, "r1")!;
    const outcome = applyAbsorb({ ref, summary: "distilled", messages, state, config });
    assert.ok(outcome.ok, outcome.resultText);
    assert.equal(outcome.state.absorbed?.length, 1);
});
