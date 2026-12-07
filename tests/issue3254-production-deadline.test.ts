import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, listSessions } from "../src/session.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { readFcSamples } from "../src/loop/index.ts";

const event = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const beginning = event("message_start", {
    type: "message_start",
    message: { id: "deadline-message", type: "message", role: "assistant", model: "deadline-test", content: [], usage: { input_tokens: 10, output_tokens: 0 } },
});
const content = event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    + event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "healthy" } })
    + event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "-continued" } })
    + event("content_block_stop", { type: "content_block_stop", index: 0 });
const ending = event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })
    + event("message_stop", { type: "message_stop" });

type Scenario = {
    name: string;
    phase: "initial" | "gap" | "disabled" | "healthy" | "google";
};

for (const scenario of [
    { name: "initial deadline cancels a ping-only stream without retry", phase: "initial" },
    { name: "gap deadline cancels after content without retry", phase: "gap" },
    { name: "explicit zero permits delayed content", phase: "disabled" },
    { name: "builtin deadline records healthy samples under the actual route", phase: "healthy" },
    { name: "Google path model overrides the disabled route", phase: "google" },
] satisfies Scenario[]) {
    test(`#3254 production: ${scenario.name}`, async (t) => {
        const servers = new Map<http.Server, Set<import("node:net").Socket>>();
        const timers = new Set<ReturnType<typeof setTimeout>>();
        const responses = new Set<Response>();
        t.after(async () => {
            for (const timer of timers) clearTimeout(timer);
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
                    for (const socket of sockets) socket.destroy();
                }));
            }
            const settled = await Promise.allSettled(tasks);
            const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
            if (failures.length) throw new AggregateError(failures, "deadline fixture cleanup failed");
        });
        const own = (server: http.Server): http.Server => {
            const sockets = new Set<import("node:net").Socket>();
            servers.set(server, sockets);
            server.on("connection", (socket) => {
                sockets.add(socket);
                socket.once("close", () => sockets.delete(socket));
            });
            return server;
        };
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        _resetPluginStateForTest();
        _resetSessionsForTest();
        let sends = 0;
        const upstream = own(http.createServer((_request, response) => {
            sends += 1;
            response.writeHead(200, { "content-type": "text/event-stream" });
            if (scenario.phase === "google") {
                response.write(": keepalive\n\n");
                return;
            }
            response.write(beginning);
            if (scenario.phase === "initial") {
                response.write(event("ping", { type: "ping" }));
            } else if (scenario.phase === "gap") {
                response.write(content + event("ping", { type: "ping" }));
            } else if (scenario.phase === "disabled") {
                timers.add(setTimeout(() => response.end(content + ending), 250));
            } else {
                response.end(content + ending);
            }
        }));
        const upstreamReady = once(upstream, "listening");
        upstream.listen(0, "127.0.0.1");
        await upstreamReady;
        const upstreamAddress = upstream.address();
        assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
        const origin = `http://127.0.0.1:${upstreamAddress.port}`;
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: origin,
            routes: {
                [origin]: {
                    ...(scenario.phase === "healthy" ? {} : {
                        firstContentTimeoutMs: scenario.phase === "initial" ? 150 : 0,
                        contentGapTimeoutMs: scenario.phase === "gap" ? 150 : 0,
                    }),
                    models: { "deadline-test": {
                        context: 100_000,
                        ...(scenario.phase === "google" ? { firstContentTimeoutMs: 150 } : {}),
                    } },
                },
            },
            modelContextLimit: 100_000, kernelConfig: defaultConfig(100_000),
            compress: { injectTool: true, injectNudge: true }, promptCache: { routing: "auto" },
            sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false,
            autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
            streamErrorShape: "protocol", passthroughSource: null, advisoryCheck: false,
            releaseNotesCheck: false, compat: { roles: {} }, mitm: { enabled: false, domains: [] },
        };
        const proxy = own(await startServer(opts));
        await once(proxy, "listening");
        const proxyAddress = proxy.address();
        assert.ok(proxyAddress && typeof proxyAddress !== "string");
        const google = scenario.phase === "google";
        const path = google ? "/v1beta/models/deadline-test:streamGenerateContent?alt=sse" : "/v1/messages";
        const response = await fetch(`http://127.0.0.1:${proxyAddress.port}/bili/${origin}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": `deadline-${scenario.phase}` },
            body: JSON.stringify(google
                ? { contents: [{ role: "user", parts: [{ text: "hello" }] }], generationConfig: { maxOutputTokens: 1024 } }
                : { model: "deadline-test", stream: true, max_tokens: 1024, messages: [{ role: "user", content: "hello" }] }),
            signal: AbortSignal.timeout(2500),
        });
        responses.add(response);
        assert.equal(response.status, 200);
        const result = await response.text();
        assert.equal(sends, 1, "deadline never causes a blind internal retry");
        if (scenario.phase === "initial" || scenario.phase === "gap" || google) {
            assert.match(result, /model content deadline exceeded/);
            assert.match(result, /limit 150ms/);
            assert.match(result, /context is intact/);
        } else {
            assert.match(result, /healthy/);
            assert.doesNotMatch(result, /model content deadline exceeded/);
        }
        const samples = listSessions().flatMap((session) => {
            const sample = readFcSamples(session, origin);
            return sample ? [sample] : [];
        });
        if (scenario.phase === "healthy") {
            assert.equal(samples.length, 1, "the built-in deadline and route identity reach the loop");
            assert.equal(samples[0].init.length, 1);
            assert.equal(samples[0].gap.length, 1);
        } else {
            assert.equal(samples.length, 0, "disabled or failed attempts never create healthy samples");
        }
    });
}
