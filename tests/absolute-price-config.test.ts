import assert from "node:assert/strict";
import test from "node:test";
import { absoluteProfileFromConfig } from "../src/server/budget.ts";

test("absolute price config preserves zero cache-read and output prices", () => {
    assert.deepEqual(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: 0, outputPerMtok: 0 }), {
        profile: { w: 1, r: 0, q: 0 }, input: 1, cacheRead: 0, output: 0,
    });
});

test("absolute price config preserves an entirely free explicit profile", () => {
    assert.deepEqual(absoluteProfileFromConfig({ inputPerMtok: 0, cacheReadPerMtok: 0, outputPerMtok: 0 }), {
        profile: { w: 0, r: 0, q: 0 }, input: 0, cacheRead: 0, output: 0,
    });
});

test("absolute price config preserves an explicit zero cache-write price", () => {
    assert.deepEqual(absoluteProfileFromConfig({ inputPerMtok: 2, cacheReadPerMtok: 0.2, outputPerMtok: 8, cacheWritePerMtok: 0 }), {
        profile: { w: 0, r: 0.2, q: 8 }, input: 2, cacheRead: 0.2, output: 8, cacheWrite: 0,
    });
});

test("absolute price config retains complete positive prices and explicit write provenance", () => {
    assert.deepEqual(absoluteProfileFromConfig({ inputPerMtok: 3, cacheReadPerMtok: 0.3, outputPerMtok: 15, cacheWritePerMtok: 4 }), {
        profile: { w: 4, r: 0.3, q: 15 }, input: 3, cacheRead: 0.3, output: 15, cacheWrite: 4,
    });
});

test("absolute price config does not invent missing output or cache-read prices", () => {
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: 0 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, outputPerMtok: 0 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1 }), undefined);
});

test("absolute price config requires a known input basis", () => {
    assert.equal(absoluteProfileFromConfig({ cacheReadPerMtok: 0, outputPerMtok: 0 }), undefined);
});

test("absolute price config rejects negative component prices", () => {
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: -1, cacheReadPerMtok: 0, outputPerMtok: 0 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: -1, outputPerMtok: 0 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: 0, outputPerMtok: -1 }), undefined);
});

test("absolute price config rejects non-finite component prices", () => {
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: Infinity, cacheReadPerMtok: 0, outputPerMtok: 0 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: NaN, outputPerMtok: 0 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: 0, outputPerMtok: Infinity }), undefined);
});

test("absolute price config does not substitute input for an invalid explicit write price", () => {
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: 0, outputPerMtok: 0, cacheWritePerMtok: -1 }), undefined);
    assert.equal(absoluteProfileFromConfig({ inputPerMtok: 1, cacheReadPerMtok: 0, outputPerMtok: 0, cacheWritePerMtok: NaN }), undefined);
});

test("absolute price config leaves absent and ratio-only configuration in ratio mode", () => {
    assert.equal(absoluteProfileFromConfig(undefined), undefined);
    assert.equal(absoluteProfileFromConfig({ w: 1, r: 0.1, q: 4 }), undefined);
});
