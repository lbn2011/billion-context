import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { fetchWithTimeout } from "../src/fetch-util.js";
import { createCodexCatalogFetch } from "../src/server/codex-catalog-cache.js";

type FetchResult = Awaited<ReturnType<typeof fetchWithTimeout>>;
const URL = "https://chatgpt.com/backend-api/codex/models?client_version=synthetic";
const INIT = { method: "GET", headers: { authorization: "Bearer SYNTHETIC_6910" } };
const BODY = JSON.stringify({ models: [{ slug: "synthetic", context_window: 100000, model_messages: {} }] });
const result = (response = new Response(BODY)): FetchResult => ({ response, clearTimer() {}, stopIdleTimer() {} });
const options = { directory: null, deadlineMs: 25 };
const never = () => new Promise<FetchResult>(() => {});
const offline = async (): Promise<FetchResult> => { throw Object.assign(new Error("synthetic offline"), { code: "ENETUNREACH" }); };

test("#6910: a cold catalog operation that ignores abort still has a deadline", { timeout: 2000 }, async () => {
    const fetch = createCodexCatalogFetch(options);
    await assert.rejects(fetch(never, URL, INIT), { name: "TimeoutError" });
    await assert.rejects(fetch(offline, URL, INIT), /synthetic offline/);
});

test("#6910: a late response is discarded, never cached, and releases transport timers", { timeout: 2000 }, async () => {
    const fetch = createCodexCatalogFetch(options);
    let finish!: (value: FetchResult) => void;
    let cleared = 0, stopped = 0, cancelled = 0;
    const pending = new Promise<FetchResult>((resolve) => { finish = resolve; });
    await assert.rejects(fetch(() => pending, URL, INIT), { name: "TimeoutError" });
    finish({
        response: new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled++; } })),
        clearTimer() { cleared++; },
        stopIdleTimer() { stopped++; },
    });
    await setImmediate();
    assert.equal(cleared, 1);
    assert.equal(stopped, 1);
    assert.equal(cancelled, 1);
    await assert.rejects(fetch(offline, URL, INIT), /synthetic offline/);
});

test("#6910: a cold response body that never ends is bounded and cancelled", { timeout: 2000 }, async () => {
    const fetch = createCodexCatalogFetch(options);
    let cancelled!: () => void;
    const cancellation = new Promise<void>((resolve) => { cancelled = resolve; });
    const response = new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"models":[')); },
        cancel() { cancelled(); },
    }));
    await assert.rejects(fetch(async () => result(response), URL, INIT), { name: "TimeoutError" });
    await cancellation;
    await assert.rejects(fetch(offline, URL, INIT), /synthetic offline/);
});

for (const warm of [false, true]) {
    test(`#6910: caller cancellation stays an error with a ${warm ? "warm" : "cold"} cache`, { timeout: 2000 }, async () => {
        const fetch = createCodexCatalogFetch({ directory: null, deadlineMs: 1000 });
        if (warm) await fetch(async () => result(), URL, INIT);
        const caller = new AbortController();
        const pending = fetch(never, URL, INIT, caller.signal);
        const rejected = assert.rejects(pending, /synthetic caller abort/);
        caller.abort(new Error("synthetic caller abort"));
        await rejected;
    });
}

test("#6910: a warm catalog replays exact metadata when an uncooperative refresh stalls", { timeout: 2000 }, async () => {
    const fetch = createCodexCatalogFetch(options);
    await fetch(async () => result(), URL, INIT);
    const fallback = await fetch(never, URL, INIT);
    assert.equal(fallback.response.headers.get("x-bili-model-catalog"), "offline-cache");
    assert.equal(await fallback.response.text(), BODY);
});

test("#6910: healthy cold catalogs pass through and non-catalog requests keep caller cancellation", { timeout: 2000 }, async () => {
    const fetch = createCodexCatalogFetch(options);
    const healthy = await fetch(async () => result(), URL, INIT);
    assert.equal(healthy.response.headers.get("x-bili-model-catalog"), null);
    assert.equal(await healthy.response.text(), BODY);
    const caller = new AbortController();
    const returned = result(new Response("inference transport"));
    const passthrough = await fetch(async (signal) => {
        assert.equal(signal, caller.signal);
        return returned;
    }, URL.replace("/models?", "/responses?"), { ...INIT, method: "POST" }, caller.signal);
    assert.equal(passthrough, returned);
});
