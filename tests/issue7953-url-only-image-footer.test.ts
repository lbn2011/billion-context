import assert from "node:assert/strict";
import test from "node:test";
import type { CoreMessage } from "acp-kernel";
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
            { type: "text", text: "look at this" },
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
            { type: "text", text: "and this one" },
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
