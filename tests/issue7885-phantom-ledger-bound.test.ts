import { test } from "node:test";
import assert from "node:assert/strict";
import { noteKnownAttachmentIds, phantomLedgerSizeForTest, resetPhantomLedgersForTest, scanModelOutputForPhantomAttachments } from "../src/phantom-attachment.ts";

// #7885: scanModelOutputForPhantomAttachments inserted every unseen identifier
// into the per-session `known` set with no bound, so a long session whose
// model output kept minting ids grew the ledger without limit (32MB at 400k
// ids). The request side already caps at 8192; the response side now shares
// that bound.

const CAP = 8192;

test("#7885 response-side ledger stops growing at the per-session cap", () => {
    resetPhantomLedgersForTest();
    const ids: string[] = [];
    for (let i = 0; i < 20000; i++) ids.push(`file-api-${i.toString(36).padStart(8, "0")}`);
    scanModelOutputForPhantomAttachments("s7885", ids.join(" "));
    assert.equal(phantomLedgerSizeForTest("s7885"), CAP);
});

test("#7885 repeated scans stay bounded and idempotent", () => {
    resetPhantomLedgersForTest();
    const text = Array.from({ length: 500 }, (_, i) => `file-api-rep-${i}`).join(" ");
    scanModelOutputForPhantomAttachments("s7885b", text);
    const first = phantomLedgerSizeForTest("s7885b");
    scanModelOutputForPhantomAttachments("s7885b", text);
    assert.equal(phantomLedgerSizeForTest("s7885b"), first);
    assert.ok(first <= CAP);
});

test("#7885 request side and response side share one bound", () => {
    resetPhantomLedgersForTest();
    const ids: string[] = [];
    for (let i = 0; i < 20000; i++) ids.push(`file-api-mix-${i.toString(36).padStart(8, "0")}`);
    noteKnownAttachmentIds("s7885c", ids.slice(0, 10000).join(" "));
    scanModelOutputForPhantomAttachments("s7885c", ids.join(" "));
    assert.ok(phantomLedgerSizeForTest("s7885c") <= CAP);
});
