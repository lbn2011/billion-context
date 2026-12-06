import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { assignRefs, createCore, createInitialState, defaultConfig, emptyRefMap, type CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { foldedImageFooter, imagePlaceholderNotesForSummary } from "../src/image-note.ts";

// #7953: messageImages keeps a URL-only attachment's URL in MEDIA REFS but
// never captured its bytes, so the fold's footer must not claim that
// `decompress({ imageRef })` restores pixels for it.

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function inlinePngMessage(id: string): CoreMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        rawOpenaiContentParts: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG}` } },
        ],
    } as unknown as CoreMessage;
}

function urlOnlyMessage(id: string): CoreMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        rawOpenaiContentParts: [
            { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
        ],
    } as unknown as CoreMessage;
}

test("#7953: a URL-only attachment is not promised as restorable", () => {
    const notes = [
        ...imagePlaceholderNotesForSummary(inlinePngMessage("message-1"), "m00001"),
        ...imagePlaceholderNotesForSummary(urlOnlyMessage("message-2"), "m00002"),
    ];
    assert.equal(notes.filter((n) => n.restorable).length, 1);
    const footer = foldedImageFooter(notes);
    assert.match(footer, /restores the stored pixels/);
    assert.match(footer, /URL-only attachment\(s\)/);
    assert.match(footer, /never stored/);
    assert.match(footer, /MEDIA REFS URL is the only handle/);
    // Both placeholders still reach the summary, each with its own ref.
    assert.match(footer, /m00001/);
    assert.match(footer, /m00002/);
});

test("#7953: an all-inline fold keeps the single restore sentence", () => {
    const footer = foldedImageFooter(imagePlaceholderNotesForSummary(inlinePngMessage("message-1"), "m00001"));
    assert.match(footer, /decompress\(\{ imageRef \}\) restores the stored pixels/);
    assert.doesNotMatch(footer, /never stored/);
});

test("#7953: an all-URL fold never mentions pixel restoration", () => {
    const footer = foldedImageFooter(imagePlaceholderNotesForSummary(urlOnlyMessage("message-2"), "m00002"));
    assert.doesNotMatch(footer, /restores/);
    assert.match(footer, /never stored/);
});

_setStoreForTest(new SessionStore({ enabled: false }));

function foldImages(images: CoreMessage[]): string {
    const fixtureId = randomUUID();
    const messages: CoreMessage[] = Array.from({ length: 8 }, (_, i) => ({
        ...images[i],
        id: `${fixtureId}-image-footer-${i + 1}`,
        role: i % 2 === 0 ? "assistant" : "user",
        contentType: "text",
        text: String.fromCharCode(97 + i).repeat(3000),
    }));
    const session: Session = {
        id: `issue7953-${randomUUID()}`, meta: {}, metadata: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 15000, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        state: createInitialState(), createdAt: Date.now(), lastSeen: Date.now(),
        blockContents: new Map(), inFlight: 0, persisted: false, pendingRetrievals: [],
    };
    session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const ctx: RewriteCtx = { core: createCore(), config: defaultConfig(200000), messages, session, log: () => {} };
    const result = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00004", summary: "The earlier messages discussed the attached images." }] }), ctx);
    assert.equal(result.outcome, "applied", result.text);
    const blocks = session.state.blocks.filter((b) => b.active);
    assert.ok(blocks.length > 0, "the stream committed folded blocks");
    return blocks.map((b) => b.summary).join("\n");
}

for (const kind of ["url", "inline", "mixed"] as const) {
    test(`#7953: stream fold footer describes ${kind} image restoration accurately`, () => {
        const images = kind === "url" ? [urlOnlyMessage("url")]
            : kind === "inline" ? [inlinePngMessage("inline")]
            : [{
                id: "mixed", role: "user", contentType: "text",
                rawOpenaiContentParts: [
                    { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG}` } },
                    { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
                ],
            } as unknown as CoreMessage];
        const summary = foldImages(images);
        assert.match(summary, /folded images:/);
        assert.match(summary, /m00001/);
        if (kind === "url") assert.doesNotMatch(summary, /restores/);
        else assert.match(summary, /restores the stored pixels/);
        if (kind === "inline") assert.doesNotMatch(summary, /never stored/);
        else assert.match(summary, /never stored.*MEDIA REFS URL is the only handle/);
        if (kind === "mixed") assert.match(summary, /\[image: png[^\]]*m00001\].*\[image · m00001\]/);
    });
}
