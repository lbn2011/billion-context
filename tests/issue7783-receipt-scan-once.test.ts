import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";

process.env.BILI_CONFIG_FILE = "/nonexistent/bili-issue7783-config.json";
process.env.BILI_IMAGE_RESCALE = "1";

const { createSession } = await import("../src/session.js");
const {
    applyImageRescalePass,
    _receiptScanCountForTest,
    _resetReceiptScanCountForTest,
} = await import("../src/image-rescale.js");

// #7783: the original-image receipt scan used to run once PER IMAGE over the
// same tool-output text (line split + regex over a potentially 400 KB part).
// It must parse an output's receipts once, lazily, and forget them when the
// output's pass ends. These fixtures keep the images below the resize
// threshold, so only the scan cost — not any encoding — is under test.

// 1x1 PNG: decodes dims but is far below the rescale gate.
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function receiptFor(b64: string): string {
    return `Billion original image receipt v1 sha256=${createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex")}`;
}

function ctxFor(sessionId: string) {
    const session = createSession(sessionId);
    return { session, ctx: { session, sessionId, log: () => {}, maxDim: 1600, toolArmed: false } };
}

function toolResultMsg(id: string, content: unknown[]): BiliMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        text: "",
        rawAnthropicBlock: { type: "tool_result", tool_use_id: "call_1", content },
    };
}

function imagePart(b64: string): unknown {
    return { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } };
}

test.beforeEach(() => {
    _resetReceiptScanCountForTest();
});

test("#7783: one receipt scan per output, regardless of image count", async () => {
    const { ctx } = ctxFor("s-7783-many");
    const text = "ordinary tool output\n".repeat(20_000);
    const content = [{ type: "text", text }, imagePart(TINY_PNG), imagePart(TINY_PNG), imagePart(TINY_PNG)];
    const out = await applyImageRescalePass([toolResultMsg("msg_7783", content)], ctx);
    assert.equal(out.length, 1);
    assert.equal(_receiptScanCountForTest(), 1, "the output's text must be scanned once, not once per image");
});

test("#7783: text-only outputs are never scanned", async () => {
    const { ctx } = ctxFor("s-7783-text");
    const msg = toolResultMsg("msg_7783_text", [{ type: "text", text: "no images here\n".repeat(100) }]);
    await applyImageRescalePass([msg], ctx);
    assert.equal(_receiptScanCountForTest(), 0);
});

test("#7783: receipt matching still exempts exactly the received image", async () => {
    const { ctx } = ctxFor("s-7783-receipt");
    const content = [
        { type: "text", text: `tool output\n${receiptFor(TINY_PNG)}\n` },
        imagePart(TINY_PNG),
    ];
    const out = await applyImageRescalePass([toolResultMsg("msg_7783_receipt", content)], ctx);
    assert.equal(_receiptScanCountForTest(), 1);
    // The receipt-bearing image stays untouched (same object identity in the copy).
    const block = out[0]!.rawAnthropicBlock as { content: Array<{ type?: string; source?: { data?: string } }> };
    assert.equal(block.content[1]?.source?.data, TINY_PNG);
});

test("#7783: each output gets its own scan (no cross-output exemption)", async () => {
    const { ctx } = ctxFor("s-7783-two");
    const content = [{ type: "text", text: "x\n".repeat(1000) }, imagePart(TINY_PNG)];
    await applyImageRescalePass([
        toolResultMsg("msg_a", content),
        toolResultMsg("msg_b", content),
    ], ctx);
    assert.equal(_receiptScanCountForTest(), 2);
});
