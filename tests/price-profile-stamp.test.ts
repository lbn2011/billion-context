import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";
// Isolate state (prefix-affinity hydration etc.) from the real machine state.
process.env.XDG_STATE_HOME = `${import.meta.dirname ?? "."}/.pp-stamp-state-${process.pid}`;

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, listSessions } from "../src/session.ts";

// #1279 review (#1417): the priceProfile STAMP pipeline (config →
// resolveCompress → session.metadata.cachePriceProfile, latest-wins with
// unset→clear, src/server.ts runPrepare) had zero test coverage — tests
// wrote metadata.cachePriceProfile by hand. This drives the real server: a
// request routed through a provider-level compress.priceProfile must stamp
// the session, and a later request through a lane without one must clear it.

// Each scenario owns its listeners, accepted sockets, and fetched bodies.
// Teardown starts for every resource even when another cleanup rejects.
async function withFixtureResources<T>(run: (
    own: <S extends http.Server>(server: S) => S,
    request: typeof fetch,
) => Promise<T>): Promise<T> {
    const servers = new Map<http.Server, Set<import("node:net").Socket>>();
    const responses = new Set<Response>();
    const own = <S extends http.Server>(server: S): S => {
        const sockets = new Set<import("node:net").Socket>();
        servers.set(server, sockets);
        server.on("connection", (socket) => {
            sockets.add(socket);
            socket.once("close", () => sockets.delete(socket));
        });
        return server;
    };
    const request: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        responses.add(response);
        return response;
    };
    let failed = false;
    let primaryFailure: unknown;
    try {
        return await run(own, request);
    } catch (error) {
        failed = true;
        primaryFailure = error;
        throw error;
    } finally {
        const tasks: Promise<void>[] = [];
        for (const response of responses) {
            if (response.body && !response.bodyUsed) tasks.push(response.body.cancel());
        }
        for (const [server, sockets] of servers) {
            tasks.push(new Promise<void>((resolve, reject) => {
                if (!server.listening) {
                    for (const socket of sockets) socket.destroy();
                    resolve();
                    return;
                }
                server.close((error) => error ? reject(error) : resolve());
                server.closeIdleConnections?.();
                for (const socket of sockets) socket.destroy();
            }));
        }
        const settled = await Promise.allSettled(tasks);
        const errors = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (errors.length) {
            throw new AggregateError(failed ? [primaryFailure, ...errors] : errors, "fixture cleanup failed");
        }
    }
}

async function anthropicUpstream(own: <S extends http.Server>(server: S) => S): Promise<{ port: number }> {
    const upstream = own(http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 10 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
    }));
    const listening = once(upstream, "listening");
    upstream.listen(0, "127.0.0.1");
    await listening;
    const port = (upstream.address() as { port: number }).port;
    return { port };
}

function optsFor(upstreamPort: number, withPriceProfile: boolean, priceProfile: Record<string, unknown> = { q: 1.5 }): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upstreamPort}`]: {
                ...(withPriceProfile ? { compress: { priceProfile } } : {}),
                models: { "claude-test": { context: 100_000 } },
            },
        },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        streamErrorShape: "protocol",
        passthroughSource: null,
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        mitm: { enabled: false, domains: [] },
    };
}

for (const scenario of [
    {
        name: "explicit zero rates retain absolute provenance",
        configured: { inputPerMtok: 1, cacheReadPerMtok: 0, outputPerMtok: 0 },
        expectedProfile: { w: 1, r: 0, q: 0 },
        expectedAbsolute: true,
        expectedSource: { kind: "config", absolute: true, inputPerMtok: 1, outputPerMtok: 0, cacheReadPerMtok: 0 },
    },
    {
        name: "all-zero rates remain explicitly free",
        configured: { inputPerMtok: 0, cacheReadPerMtok: 0, outputPerMtok: 0 },
        expectedProfile: { w: 0, r: 0, q: 0 },
        expectedAbsolute: true,
        expectedSource: { kind: "config", absolute: true, inputPerMtok: 0, outputPerMtok: 0, cacheReadPerMtok: 0 },
    },
    {
        name: "incomplete absolute rates retain honest ratio mode",
        configured: { inputPerMtok: 1, outputPerMtok: 15, q: 2 },
        expectedProfile: { q: 2 },
        expectedAbsolute: false,
        expectedSource: { kind: "config" },
    },
]) {
    test(`priceProfile stamp: ${scenario.name}`, async () => withFixtureResources(async (own, request) => {
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        _resetPluginStateForTest();
        _resetSessionsForTest();
        const upstream = await anthropicUpstream(own);
        const proxy = own(await startServer(optsFor(upstream.port, true, scenario.configured)));
        await once(proxy, "listening");
        const address = proxy.address();
        assert.ok(address && typeof address !== "string");
        const response = await request(`http://127.0.0.1:${address.port}/bili/http://127.0.0.1:${upstream.port}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "absolute-zero-price" },
            body: JSON.stringify({ model: "claude-test", max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(response.status, 200);
        await response.text();
        const session = listSessions().find((value) => value.metadata.cachePriceProfile !== undefined);
        assert.ok(session, "the actual prepare path stamped a session");
        assert.deepEqual(session.metadata.cachePriceProfile, scenario.expectedProfile);
        assert.equal(session.metadata.cachePriceProfileAbs, scenario.expectedAbsolute);
        assert.deepEqual(session.metadata.cachePriceSource, scenario.expectedSource);
    }));
}

test("priceProfile stamp: provider-level priceProfile stamps session.metadata; a later unstamped lane clears it (#1279)", async () => withFixtureResources(async (own, request) => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();
    _resetSessionsForTest();

    const upstream = await anthropicUpstream(own);
    const proxyWith = own(await startServer(optsFor(upstream.port, true)));
    await once(proxyWith, "listening");
    const proxyPortWith = (proxyWith.address() as { port: number }).port;

    const post = (port: number): Promise<Response> =>
        request(`http://127.0.0.1:${port}/bili/http://127.0.0.1:${upstream.port}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "pp-stamp-conv" },
            // max_tokens must stay above SIDE_REQUEST_MAX_TOKENS — small
            // max_tokens classifies the request as a #388 side request, which
            // skips prepare (and thus the stamp) by design.
            body: JSON.stringify({ model: "claude-test", max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }),
        });

    const r1 = await post(proxyPortWith);
    assert.equal(r1.status, 200, "first request served");
    await r1.text();

    const sessions0 = listSessions();
    const stamped = sessions0.find((s) => s.metadata.cachePriceProfile !== undefined);
    assert.ok(stamped, `no session carries the priceProfile stamp (sessions: ${listSessions().map((s) => s.id).join(",")})`);
    assert.deepEqual(
        (stamped.metadata as Record<string, unknown>).cachePriceProfile,
        { q: 1.5 },
        "runPrepare stamped the effective priceProfile on the session",
    );
    // #4899 follow-up: no registry row for claude-test → no input-price anchor
    // → the user ratio stays verbatim, flagged NON-absolute so dollar views
    // stay tokens-only instead of assuming $1/Mtok input.
    assert.equal(
        (stamped.metadata as Record<string, unknown>).cachePriceProfileAbs,
        false,
        "unanchored user ratio is stamped non-absolute",
    );
    // #2478: the provenance stamp rides along; this test's registry is empty,
    // so a config profile has no models.dev anchor to record.
    assert.deepEqual(
        (stamped.metadata as Record<string, unknown>).cachePriceSource,
        { kind: "config" },
        "runPrepare stamped the price provenance alongside the profile",
    );

    // Same conversation through a lane WITHOUT priceProfile: latest-wins must
    // CLEAR the stamp (server.ts deletes on empty), not leave the stale one.
    const proxyWithout = own(await startServer(optsFor(upstream.port, false)));
    await once(proxyWithout, "listening");
    const proxyPortWithout = (proxyWithout.address() as { port: number }).port;
    const r2 = await post(proxyPortWithout);
    assert.equal(r2.status, 200, "second request served");
    await r2.text();
    assert.equal(
        (stamped.metadata as Record<string, unknown>).cachePriceProfile,
        undefined,
        "unstamped lane clears the session priceProfile stamp",
    );
    assert.equal(
        (stamped.metadata as Record<string, unknown>).cachePriceProfileAbs,
        undefined,
        "the absolute-flag clears with the profile it qualifies",
    );
    assert.equal(
        (stamped.metadata as Record<string, unknown>).cachePriceSource,
        undefined,
        "unstamped lane clears the provenance stamp with the profile (#2478)",
    );

}));

test("priceProfile stamp: registry pricing is the default when no level configures one; user config wins wholesale (#1279 follow-up)", async () => withFixtureResources(async (own, request) => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({}, {
        "somehost/claude-reg": { input: 2, output: 8, cache_read: 0.2 },
    });
    _resetPluginStateForTest();
    _resetSessionsForTest();

    const upstream = await anthropicUpstream(own);
    const proxy = own(await startServer(optsFor(upstream.port, false)));
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;

    // The fake upstream is an unknown relay (127.0.0.1), so the lookup runs
    // its cross-host suffix scan and finds "somehost/claude-reg".
    const post = (model: string, sessionId: string): Promise<Response> =>
        request(`http://127.0.0.1:${port}/bili/http://127.0.0.1:${upstream.port}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": sessionId },
            body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }),
        });
        const beforeA = new Set(listSessions().map((s) => s.id));
        const ra = await post("claude-reg", "pp-registry-a");
        assert.equal(ra.status, 200, "listed-model request served");
        await ra.text();
        const sa = listSessions().find((s) => !beforeA.has(s.id));
        assert.ok(sa, "session created for the listed model");
        assert.deepEqual(
            sa.metadata.cachePriceProfile,
            { w: 2, r: 0.2, q: 8 },
            "unconfigured session stamped with the registry's absolute $/Mtok profile",
        );
        assert.equal(sa.metadata.cachePriceProfileAbs, true, "registry stamps are absolute $/Mtok");
        // #2478: provenance carries the resolved catalog key + raw $/Mtok, so
        // reports can name their price source and stay in real money (scale=1).
        assert.deepEqual(
            sa.metadata.cachePriceSource,
            { kind: "registry", modelKey: "somehost/claude-reg", inputPerMtok: 2, outputPerMtok: 8, cacheReadPerMtok: 0.2 },
            "registry stamp records the resolved models.dev row",
        );

        const beforeB = new Set(listSessions().map((s) => s.id));
        const rb = await post("claude-noreg", "pp-registry-b");
        assert.equal(rb.status, 200, "unlisted-model request served");
        await rb.text();
        const sb = listSessions().find((s) => !beforeB.has(s.id));
        assert.ok(sb, "session created for the unlisted model");
        assert.equal(
            sb.metadata.cachePriceProfile,
            undefined,
            "unresolvable model leaves no stamp (kernel relative defaults apply downstream)",
        );
        assert.equal(
            sb.metadata.cachePriceSource,
            undefined,
            "unresolvable model leaves no provenance either (#2478)",
        );

        // User config at any level wins wholesale — no field mixing with the registry row.
        // proxyCfg is closed in finally: an assertion throw mid-lane must not
        // leak the second server and hang the runner on drain.
        let proxyCfg: Awaited<ReturnType<typeof startServer>> | null = null;
            proxyCfg = own(await startServer(optsFor(upstream.port, true)));
            await once(proxyCfg, "listening");
            const cfgPort = (proxyCfg.address() as { port: number }).port;
            const beforeC = new Set(listSessions().map((s) => s.id));
            const rc = await request(`http://127.0.0.1:${cfgPort}/bili/http://127.0.0.1:${upstream.port}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "pp-registry-c" },
                body: JSON.stringify({ model: "claude-reg", max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }),
            });
            assert.equal(rc.status, 200, "user-config lane served");
            await rc.text();
            const sc = listSessions().find((s) => !beforeC.has(s.id));
            assert.ok(sc, "session created for the user-config lane");
            // #4899 follow-up: the user ratio {q:1.5} still wins WHOLESALE over
            // the registry listing and is stamped VERBATIM (dimensionless) —
            // the unit system rides in the companion flag instead of being
            // baked into the values, so every pre-existing token-report
            // consumer reads byte-identical metadata; the panel anchors the
            // ratio at read time against the session's billing price.
            assert.deepEqual(
                sc.metadata.cachePriceProfile,
                { q: 1.5 },
                "route-level priceProfile overrides the registry listing wholesale",
            );
            assert.equal(sc.metadata.cachePriceProfileAbs, false, "user-config profile is stamped as a ratio");
            // #2478: config-stamped sessions are RATIO profiles — provenance still
            // carries the models.dev row as the input-price anchor for real-money math.
            assert.deepEqual(
                sc.metadata.cachePriceSource,
                { kind: "config", modelKey: "somehost/claude-reg", inputPerMtok: 2, outputPerMtok: 8, cacheReadPerMtok: 0.2 },
                "user-config lane records the anchor row when the model resolves",
            );
}));

test("priceProfile stamp: absolute costPerMtok config wins over w/r/q and stamps real money (#2478)", async () => withFixtureResources(async (own, request) => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({}, {
        "somehost/claude-reg": { input: 2, output: 8, cache_read: 0.2 },
    });
    _resetPluginStateForTest();
    _resetSessionsForTest();

    const upstream = await anthropicUpstream(own);
    // Absolute mode fill-ins: w = cacheWrite ?? input = 3, r = cacheRead = 0.3,
    // q = output = 15 — the co-present w/r/q ratios are ignored wholesale.
    const proxyAbs = own(await startServer(optsFor(upstream.port, true, { w: 1, r: 0.1, q: 1.5, inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3 })));
    await once(proxyAbs, "listening");
    const absPort = (proxyAbs.address() as { port: number }).port;
        const post = (port: number, sessionId: string): Promise<Response> =>
            request(`http://127.0.0.1:${port}/bili/http://127.0.0.1:${upstream.port}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": sessionId },
                body: JSON.stringify({ model: "claude-reg", max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }),
            });
        const beforeA = new Set(listSessions().map((s) => s.id));
        const ra = await post(absPort, "pp-abs-a");
        assert.equal(ra.status, 200, "absolute-config lane served");
        await ra.text();
        const sa = listSessions().find((s) => !beforeA.has(s.id));
        assert.ok(sa, "session created for the absolute-config lane");
        assert.deepEqual(
            sa.metadata.cachePriceProfile,
            { w: 3, r: 0.3, q: 15 },
            "absolute unit prices win over the co-present w/r/q ratios",
        );
        assert.deepEqual(
            sa.metadata.cachePriceSource,
            { kind: "config", absolute: true, inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3 },
            "absolute stamp is self-anchoring — no models.dev row recorded",
        );

        // Absolute fields without a positive inputPerMtok cannot anchor the
        // profile — falls back to ratio mode (plus a once-per-process warn).
        _resetSessionsForTest();
        let proxyRatio: Awaited<ReturnType<typeof startServer>> | null = null;
            proxyRatio = own(await startServer(optsFor(upstream.port, true, { w: 1, r: 0.1, q: 1.5, outputPerMtok: 15 })));
            await once(proxyRatio, "listening");
            const ratioPort = (proxyRatio.address() as { port: number }).port;
            const beforeB = new Set(listSessions().map((s) => s.id));
            const rb = await post(ratioPort, "pp-abs-b");
            assert.equal(rb.status, 200, "abs-without-input lane served");
            await rb.text();
            const sb = listSessions().find((s) => !beforeB.has(s.id));
            assert.ok(sb, "session created for the fallback lane");
            assert.deepEqual(
                sb.metadata.cachePriceProfile,
                { w: 1, r: 0.1, q: 1.5 },
                "absolute fields without inputPerMtok fall back to the w/r/q ratios",
            );
            assert.deepEqual(
                sb.metadata.cachePriceSource,
                { kind: "config", modelKey: "somehost/claude-reg", inputPerMtok: 2, outputPerMtok: 8, cacheReadPerMtok: 0.2 },
                "fallback keeps the ratio-mode models.dev anchor row",
            );
}));
