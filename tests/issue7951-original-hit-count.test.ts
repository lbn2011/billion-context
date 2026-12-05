import assert from "node:assert/strict";
import test from "node:test";
import { createCore, createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";
import { executeSearchContextTarget } from "../src/decompress-shared.ts";
import { getSession, _resetSessionsForTest, type Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";

// #7951: the folded-original corpus is searched separately from the summaries.
// Its loop stopped as soon as `limit` hits were collected and the receipt then
// reported that displayed count as the total, so limit:1 made a second
// matching original invisible — the summary-side truncation disclosure added
// by #2787 cannot see this corpus. Count every match, display `limit`, and
// disclose the truncation.

const core = createCore({ countTokens: (text) => Math.ceil(text.length / 4) });
const config = defaultConfig(100000, {
    compress: { minCompressRange: 0, minSummaryLength: 1, maxSummaryLength: 5000 },
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
});

function twoFoldedBlocks(id: string): Session {
    const target = getSession(id, { protocol: "openai", upstreamOrigin: "http://upstream" });
    const messages: CoreMessage[] = Array.from({ length: 20 }, (_, i) => ({
        id: `message-${i}`,
        role: i % 2 ? "assistant" : "user",
        contentType: "text",
        text: `Conversation message ${i}: an ordinary remark about the work. `.repeat(6),
    }));
    const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount: 2000 });
    const folded = core.applyCompression({
        ranges: [
            { startRef: "m00001", endRef: "m00006", summary: "Early logistics and scheduling." },
            { startRef: "m00007", endRef: "m00012", summary: "Later status updates and follow-ups." },
        ],
        state: turn.state,
        messages: turn.messages,
        config,
    });
    assert.equal(folded.result.blocksCreated, 2);
    target.state = folded.state;
    const [b0, b1] = folded.state.blocks;
    target.blockContents.set(b0!.blockId, { one: { text: "Early logistics.", count: 6 }, full: { text: "the accession number is ALPHA-11", count: 6 } });
    target.blockContents.set(b1!.blockId, { one: { text: "Later updates.", count: 6 }, full: { text: "the accession number is BETA-22", count: 6 } });
    return target;
}

test.beforeEach(() => { _resetSessionsForTest(); _setStoreForTest(new SessionStore({ enabled: false })); });
test.afterEach(() => { _resetSessionsForTest(); _resetStoreForTest(); });

test("#7951: a capped original-text search reports the real total and discloses truncation", () => {
    const s = twoFoldedBlocks("orig-count");
    const capped = executeSearchContextTarget({ query: "accession", limit: 1 }, core, s.id, s.state).text;
    assert.match(capped, /but 2 folded original\(s\) match/, capped);
    assert.match(capped, /\[truncated: showing 1 of 2 folded original\(s\) — pass limit:2 to see the rest\]/, capped);
    assert.match(capped, /ALPHA-11|BETA-22/);

    const full = executeSearchContextTarget({ query: "accession", limit: 2 }, core, s.id, s.state).text;
    assert.match(full, /but 2 folded original\(s\) match/, full);
    assert.doesNotMatch(full, /\[truncated:/, full);
    assert.match(full, /ALPHA-11/);
    assert.match(full, /BETA-22/);
});

test("#7951: a limit above the match count never claims truncation", () => {
    const s = twoFoldedBlocks("orig-count-wide");
    const wide = executeSearchContextTarget({ query: "accession", limit: 5 }, core, s.id, s.state).text;
    assert.match(wide, /but 2 folded original\(s\) match/, wide);
    assert.doesNotMatch(wide, /\[truncated:/, wide);
});
