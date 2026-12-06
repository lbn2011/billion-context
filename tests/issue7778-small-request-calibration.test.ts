import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_STORAGE_UNIFIED = "legacy";

import { createInitialState } from "acp-kernel";
import { noteCalibrationPair, noteLocalTextEstimate, settleOverflowCalibration, settleUsageReport, withCacheCapture } from "../src/cache-ledger.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { resetSessionCompression, type Session } from "../src/session.ts";
import { currentCalibrationFactor } from "../src/util.ts";
import { rmrf } from "./tmp-rm.ts";

const ORIGIN = "http://a";
const MODEL = "gpt-x";
let seq = 0;
function makeSession(): Session {
    return {
        id: `i7778-${++seq}`, meta: {}, metadata: { lastModel: MODEL },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        state: createInitialState(), blockContents: new Map(), pendingRetrievals: [],
        createdAt: Date.now(), lastSeen: Date.now(), inFlight: 0, persisted: false,
    };
}

type Pair = { estimate: number; imageTokens: number; origin: string; model: string };
async function settle(s: Session, estimate: number, billed: number, pair?: Partial<Pair>, overflow = false): Promise<void> {
    noteLocalTextEstimate(s, (pair?.estimate ?? estimate) + (pair?.imageTokens ?? 0), pair?.origin ?? ORIGIN);
    await withCacheCapture(s, async () => {
        noteCalibrationPair(s, { estimate, imageTokens: 0, origin: ORIGIN, model: MODEL, ...pair });
        if (overflow) settleOverflowCalibration(s, billed, pair?.origin ?? ORIGIN);
        else settleUsageReport(s, { total: billed, reportedCached: null, upstream: pair?.origin ?? ORIGIN });
    });
}
async function trainMain(s: Session): Promise<void> {
    await settle(s, 100000, 210000);
    await settle(s, 100000, 210000);
    assert.equal(currentCalibrationFactor(s.stats, MODEL), 2.1);
}

test("#7778: tiny same-route utility reports cannot evict the main-request calibration", async () => {
    const s = makeSession();
    await trainMain(s);
    // The incident's three ~2.5K utility requests otherwise replace the whole
    // three-slot ring with ~4.2, publishing the clamped factor 4 instead of 2.1.
    for (const billed of [10663, 10677, 10695]) await settle(s, 2540, billed);
    await settle(s, 2540, 10695, undefined, true);
    // The legacy shared-slot path must not bypass the same quality gate.
    s.stats.lastLocalTextEstimate = 2540;
    s.stats.lastLocalTextEstimateOrigin = ORIGIN;
    settleUsageReport(s, { total: 10695, reportedCached: null, upstream: ORIGIN });
    assert.equal(currentCalibrationFactor(s.stats, MODEL), 2.1);
    assert.deepEqual(s.stats.calibrationRing?.values, [2.1, 2.1]);
    assert.equal(s.stats.calibrationRing?.peakEstimate, 100000);
});

test("#7778: the quarter boundary and growing main requests still train", async () => {
    const s = makeSession();
    await trainMain(s);
    await settle(s, 24999, 104996);
    assert.deepEqual(s.stats.calibrationRing?.values, [2.1, 2.1]);
    await settle(s, 25000, 50000);
    assert.deepEqual(s.stats.calibrationRing?.values, [2.1, 2.1, 2]);
    await settle(s, 400000, 840000);
    assert.equal(s.stats.calibrationRing?.peakEstimate, 400000);
    assert.deepEqual(s.stats.calibrationRing?.values, [2.1, 2, 2.1]);
    await settle(s, 25000, 105000);
    assert.deepEqual(s.stats.calibrationRing?.values, [2.1, 2, 2.1]);
});

test("#7778: short sessions and a new route or model get their own scale", async () => {
    const short = makeSession();
    // An ineligible large image request must not raise the text scale.
    await settle(short, 1000000, 2100000, { imageTokens: 17000 });
    await settle(short, 2540, 5080);
    await settle(short, 2540, 5080);
    assert.equal(currentCalibrationFactor(short.stats, MODEL), 2);
    assert.equal(short.stats.calibrationRing?.peakEstimate, 2540);
    for (const pair of [{ origin: "http://b", model: MODEL }, { origin: ORIGIN, model: "gpt-y" }]) {
        const s = makeSession();
        await trainMain(s);
        await settle(s, 2540, 5080, pair);
        await settle(s, 2540, 5080, pair);
        assert.equal(currentCalibrationFactor(s.stats, pair.model), 2);
        assert.equal(s.stats.calibrationRing?.peakEstimate, 2540);
        assert.equal(s.stats.calibrationRing?.origin, pair.origin);
        assert.equal(s.stats.calibrationRing?.model, pair.model);
    }
});

test("#7778: image, mismatched-origin and implausible pairs cannot raise the scale", async () => {
    const s = makeSession();
    await settle(s, 2540, 5080);
    await settle(s, 2540, 5080);
    await settle(s, 1000000, 2100000, { imageTokens: 17000 });
    await settle(s, 1000000, 10000000);
    await withCacheCapture(s, async () => {
        noteCalibrationPair(s, { estimate: 1000000, imageTokens: 0, origin: "http://b", model: MODEL });
        settleUsageReport(s, { total: 2100000, reportedCached: null, upstream: ORIGIN });
    });
    assert.equal(s.stats.calibrationRing?.peakEstimate, 2540);
    assert.deepEqual(s.stats.calibrationRing?.values, [2, 2]);
    s.stats.lastLocalTextEstimate = 1000000;
    s.stats.lastLocalTextEstimateOrigin = ORIGIN;
    settleUsageReport(s, { total: 2100000, reportedCached: null, upstream: ORIGIN });
    assert.equal(s.stats.calibrationRing?.peakEstimate, 2540, "a legacy shared estimate cannot raise the text-only wire scale");
});

test("#7778: scale survives reload, upgrades legacy rings, validates optional data and resets with the ring", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-7778-"));
    const store = new SessionStore({ dir, debounceMs: 5, enabled: true });
    try {
        const s = makeSession();
        await trainMain(s);
        await store.writeNow(s);
        await store.flushAll([]);
        const back = new SessionStore({ dir, debounceMs: 5, enabled: true }).loadSync(s.id);
        assert.ok(back);
        assert.equal(back.stats.calibrationRing?.peakEstimate, 100000);
        for (const billed of [10663, 10677, 10695]) await settle(back, 2540, billed);
        assert.equal(currentCalibrationFactor(back.stats, MODEL), 2.1);

        const ring = back.stats.calibrationRing;
        assert.ok(ring);
        delete ring.peakEstimate;
        await store.writeNow(back);
        const legacy = new SessionStore({ dir, debounceMs: 5, enabled: true }).loadSync(s.id);
        assert.ok(legacy);
        assert.equal(legacy.stats.calibrationRing?.peakEstimate, undefined);
        await settle(legacy, 100000, 210000);
        assert.equal(legacy.stats.calibrationRing?.peakEstimate, 100000);
        await settle(legacy, 2540, 10695);
        assert.equal(currentCalibrationFactor(legacy.stats, MODEL), 2.1);

        const legacyRing = legacy.stats.calibrationRing;
        assert.ok(legacyRing);
        for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
            legacyRing.peakEstimate = invalid;
            await store.writeNow(legacy);
            const restored = new SessionStore({ dir, debounceMs: 5, enabled: true }).loadSync(s.id);
            assert.ok(restored);
            assert.equal(restored.stats.calibrationRing?.peakEstimate, undefined);
            assert.deepEqual(restored.stats.calibrationRing?.values, legacyRing.values);
        }
        _setStoreForTest(new SessionStore({ dir, debounceMs: 5, enabled: false }));
        resetSessionCompression(back);
        assert.equal(Object.hasOwn(back.stats, "calibrationRing"), false);
        await settle(back, 2540, 5080);
        await settle(back, 2540, 5080);
        assert.equal(currentCalibrationFactor(back.stats, MODEL), 2);
        assert.equal(back.stats.calibrationRing?.peakEstimate, 2540);
    } finally {
        await store.flushAll([]);
        rmrf(dir);
    }
});
