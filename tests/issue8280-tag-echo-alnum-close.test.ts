import assert from "node:assert/strict";
import { test } from "node:test";
import { containsEchoResidue, stripAcpTags } from "../src/loop/tag-echo-filter.ts";

// #8280: `m01079</a0>` reached the assistant text in 0.1.218. The letters-only
// close-name classes could not match a digits suffix (`</a0`), so the half-tag
// survived every strip pass and only the residue audit noticed it. The classes
// now accept digits, and a bare ref glued to a TERMINATED alphanumeric close is
// dropped unconditionally — genuine prose never writes a naked ref against
// `</word>` (the kernel always wraps refs in tags).

test("#8280: a ref glued to an alphanumeric close tag is stripped", () => {
    assert.equal(stripAcpTags("m01079</a0>\n\n（想了想）正文"), "（想了想）正文");
    assert.equal(stripAcpTags("m01079</a0> tail prose"), "tail prose");
    // Terminated close with a letters-only name keeps its old behavior.
    assert.equal(stripAcpTags("m01079</ap> body"), "body");
});

test("#8280: a truncated close (no >) is stripped too", () => {
    assert.equal(stripAcpTags("m00012</a0"), "");
    // A digit-only close name is not part of the drift census and stays.
    assert.equal(stripAcpTags("m00012</0>"), "m00012</0>");
});

test("#8280: word-adjacent runs and ordinary prose are left alone", () => {
    assert.equal(stripAcpTags("xm01079</a0>"), "xm01079</a0>");
    assert.equal(stripAcpTags("see m00123–m00145 for the range"), "see m00123–m00145 for the range");
    assert.equal(stripAcpTags("<div>plain html</div> and m00123"), "<div>plain html</div> and m00123");
});

test("#8280: the residue audit sees the alphanumeric close", () => {
    assert.equal(containsEchoResidue("m01079</a0>"), true);
    assert.equal(containsEchoResidue("no residue here"), false);
});
