import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { modelVariants } from "../src/registry.ts";

// #7860: "-xhigh" was missing from VARIANT_SUFFIXES, so a model selected at the
// extra-high reasoning tier (e.g. gemini-4-hydrogen-xhigh) never stripped down
// to its base model. Registry lookup then missed and the window fell back to
// the anonymous 200K default, firing preflight far below the real 1M window.
test("#7860 -xhigh strips to the base model like the other reasoning tiers", () => {
    assert.deepEqual(modelVariants("gemini-4-hydrogen-xhigh"), [
        "gemini-4-hydrogen-xhigh",
        "gemini-4-hydrogen",
    ]);
    // The other tiers keep working (longest-first ordering must not regress).
    assert.deepEqual(modelVariants("gemini-4-hydrogen-high"), [
        "gemini-4-hydrogen-high",
        "gemini-4-hydrogen",
    ]);
    assert.deepEqual(modelVariants("gemini-4-hydrogen-xhigh-thinking"), [
        "gemini-4-hydrogen-xhigh-thinking",
        "gemini-4-hydrogen-xhigh",
        "gemini-4-hydrogen",
    ]);
});
