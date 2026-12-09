// #2228: model-decided nudge timing — end-to-end through the real pipeline
// (OpenAI wire). When compress.nudgeModelDecided is on, an armed tier-1 nudge
// first sends a short side call over the cached prefix asking the model whether
// compressing NOW helps; a strict-JSON yes injects a directive with a
// program-finalized span, anything else injects nothing this round. Observable
// here: the upstream receives one extra tiny-budget request carrying the
// decision question, and the main forwarded payload either gains a
// [bili-compress-directive] trailing developer message (yes) or stays bare (no /
// garbage / feature off keeps the legacy advisory byte-for-byte).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig, defaultCountTokens } from "acp-kernel";
import { estimateWireOverhead, startServer } from "../src/server.ts";
import { openaiToCore, responsesToCore, type OpenAIMessage, type ResponseInputMessage } from "acp-kernel/wire";
import { estimateCoreMessages } from "../src/preflight.ts";
import { DECIDE_FALLBACK_THRESHOLD } from "../src/nudge-decide.ts";
import { listSessions } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

type Wire = "openai" | "responses";
type Msg = {
    role: "system" | "developer" | "user" | "assistant";
    content?: string | null | Array<{ type: string; text?: string; [key: string]: unknown }>;
};
function textOf(m: Msg | undefined): string {
    if (typeof m?.content === "string") return m.content;
    if (Array.isArray(m?.content)) return m.content.map((p) => p.text ?? "").join("");
    return "";
}

function okJson(wire: Wire, text: string, promptTokens: number): string {
    if (wire === "responses") {
        return JSON.stringify({
            id: "resp-1", object: "response", status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
            usage: { input_tokens: promptTokens, output_tokens: 3, total_tokens: promptTokens + 3 },
        });
    }
    return JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 3, total_tokens: promptTokens + 3 },
    });
}

// Same 29-message history as plugin-nudge-injection.test.ts: 50k/64k = 78%
// arms the OVER-LIMIT tier-1 nudge deterministically (not EMERGENCY, so it
// routes through the model-decided path when enabled).
function turn2Messages(): Record<string, unknown>[] {
    const longText = "y".repeat(20_000);
    const filler: { role: "user" | "assistant"; content: string }[] = [];
    for (let i = 1; i <= 12; i++) {
        filler.push({ role: "user", content: `q${i} ` + "f".repeat(997) });
        filler.push({ role: "assistant", content: `a${i} ` + "e".repeat(997) });
    }
    return [
        { role: "user", content: "hello" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "continue" },
        { role: "assistant", content: longText },
        ...filler,
        { role: "user", content: "now summarize" },
    ];
}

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

interface ScenarioOptions {
    wire?: Wire;
    fallback?: boolean;
    decisionError?: "role" | "placement" | "other" | "otherAfterSystem";
    repeatDecision?: boolean;
    configuredSystem?: boolean;
    extraCompress?: Record<string, unknown>;
    extraBody?: Record<string, unknown>;
    sideDelayMs?: number;
}

async function runScenario(sessionId: string, modelDecided: boolean, verdict: string | null, options: ScenarioOptions = {}) {
    return withFixtureResources(async (own, request) => {
        const { wire = "openai", fallback, decisionError, configuredSystem, repeatDecision,
            extraCompress, extraBody, sideDelayMs = 0 } = options;
        const mains: Msg[][] = [];
        const sides: { maxTokens: number; messages: Msg[]; reasoningEffort: string | undefined }[] = [];
        const delayedReplies = new Set<ReturnType<typeof setTimeout>>();
        const upstream = own(http.createServer((req, res) => {
            // #5030 A1: the decision fetch may be aborted mid-delay; writing the
            // late answer to a dead socket must not crash the test process.
            req.on("error", () => {});
            res.on("error", () => {});
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
                const messages = (wire === "openai" ? body.messages : body.input) as Msg[];
                const maxTokens = wire === "openai" ? body.max_tokens : body.max_output_tokens;
                // Only the separate decision request has the tiny output budget.
                if (typeof maxTokens === "number" && maxTokens <= 1024) {
                    sides.push({ maxTokens, messages, reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined });
                    const hasDeveloper = messages.some((m) => m.role === "developer");
                    const misplaced = messages.some((m, i) => i > 0 && m.role === "system");
                    let error: string | undefined;
                    if (decisionError === "other" || (decisionError === "otherAfterSystem" && !hasDeveloper)) {
                        error = "temperature is not one of [0, 1]";
                    } else if (decisionError && hasDeveloper) {
                        error = "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']";
                    } else if (decisionError === "placement" && misplaced) {
                        error = "Only one system message is allowed, and it must be at the beginning.";
                    }
                    if (error) {
                        res.writeHead(400, { "content-type": "application/json" });
                        res.end(JSON.stringify({ error: { message: error } }));
                        return;
                    }
                    const reply = () => {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(okJson(wire, verdict ?? "Let me think about whether we should compress...", 50_000));
                    };
                    if (sideDelayMs > 0) {
                        const timer = setTimeout(() => {
                            delayedReplies.delete(timer);
                            reply();
                        }, sideDelayMs);
                        delayedReplies.add(timer);
                    } else reply();
                    return;
                }
                mains.push(messages);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(okJson(wire, "ok", 50_000));
            });
        }));
        upstream.once("close", () => {
            for (const timer of delayedReplies) clearTimeout(timer);
            delayedReplies.clear();
        });
        const upstreamListening = once(upstream, "listening");
        upstream.listen(0, "127.0.0.1");
        await upstreamListening;
        const upstreamPort = (upstream.address() as { port: number }).port;

        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        const proxy = own(await startServer({
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1",
            routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "deepseek-v4-flash": { context: 64_000 } } } },
            modelContextLimit: 200_000,
            kernelConfig: defaultConfig(200_000),
            compress: {
                injectTool: true,
                injectNudge: true,
                ...(modelDecided ? { nudgeModelDecided: true } : {}),
                ...extraCompress,
            },
            promptCache: { routing: "auto" },
            sessionHeader: "x-acp-session",
            log: false,
            debug: false,
            passthrough: false,
            chainContentDetection: false,
            autoUpdate: false,
            mitm: { enabled: false, domains: [] },
            compat: { roles: configuredSystem ? { developer: "system" } : {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
        } as ProxyOptions));
        await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const path = wire === "openai" ? "chat/completions" : "responses";
        const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/${path}`;
        const post = (history: Msg[], bodyOverrides?: Record<string, unknown>) => {
            const messages = decisionError === "placement" ? [{ role: "system", content: "You are a local catalogue assistant." }, ...history] : history;
            return request(url, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": sessionId },
                body: JSON.stringify({ model: "deepseek-v4-flash", ...(wire === "openai"
                    ? { max_tokens: 64_000, messages }
                    : { max_output_tokens: 64_000, input: messages }), ...bodyOverrides }),
            });
        };
        const r1 = await post([{ role: "user", content: "hello" }]);
        assert.equal(r1.status, 200);
        await r1.text();
        if (fallback) {
            const session = listSessions().find((s) => s.id === sessionId);
            assert.ok(session);
            session.metadata.nudgeDecideFails = DECIDE_FALLBACK_THRESHOLD;
        }
        const r2 = await post(turn2Messages(), extraBody);
        assert.equal(r2.status, 200);
        await r2.text();

        if (repeatDecision) {
            const r3 = await post([...turn2Messages(), { role: "assistant", content: "ok" }, { role: "user", content: "now summarize again" }]);
            assert.equal(r3.status, 200);
            await r3.text();
        }
        assert.equal(mains.length, repeatDecision ? 3 : 2, "each business turn reached the upstream once");
        const main = mains[1]!;
        return { main, mains, sides,
            mainLen: main.length,
            mainLastText: textOf(main.at(-1)),
            sideCalls: sides.length,
            sideMaxTokens: sides.map((side) => side.maxTokens),
            sideLastText: sides.map((side) => textOf(side.messages.at(-1))),
            sideReasoningEfforts: sides.map((side) => side.reasoningEffort),
        };
    });
}

function assertInstructionTail(messages: Msg[], role: "developer" | "system" = "developer"): void {
    assert.equal(messages.at(-1)?.role, role, "the proxy owns the trailing instruction");
    const lastUser = messages.filter((m) => m.role === "user").at(-1);
    assert.equal(textOf(lastUser).split("\n").at(-1), "now summarize", "the latest user message preserves the client's question verbatim");
}

for (const wire of ["openai", "responses"] as const) {
    test(`#7011 ${wire}: decision question and accepted directive follow the genuine user turn`, async () => {
        const out = await runScenario(`decide-yes-${wire}`, true, '{"compress":true}', { wire });
        assert.equal(out.sides.length, 1);
        assert.equal(out.sides[0]!.maxTokens, 1024);
        assert.match(textOf(out.sides[0]!.messages.at(-1)), /\[bili-compress-decision\]/);
        assertInstructionTail(out.sides[0]!.messages);
        assertInstructionTail(out.main);
        if (wire === "openai") assert.equal(out.main.length, 31, "29 client messages + system + directive");
        assert.ok(textOf(out.main.at(-1)).includes("[bili-compress-directive]"));
        assert.ok(textOf(out.main.at(-1)).includes("Compress NOW"));
        assert.match(textOf(out.main.at(-1)), /Target span: m\d{4,}\u2013m\d{4,}/);
    });

    test(`#7011 ${wire}: a decision gateway rejecting developer still delivers the model's directive`, async () => {
        const out = await runScenario(`enum-${wire}`, true, '{"compress":true}', { wire, decisionError: "role", repeatDecision: true });
        assert.deepEqual(out.sides.map((s) => s.messages.at(-1)?.role), ["developer", "system", "system"]);
        assertInstructionTail(out.sides[1]!.messages, "system");
        assertInstructionTail(out.main, "system");
        assert.equal(out.mains[2]!.at(-1)?.role, "system");
        assert.match(textOf(out.mains[2]!.at(-1)), /\[bili-compress-directive\]/);
        assert.match(textOf(out.main.at(-1)), /\[bili-compress-directive\]/);
    });

    test(`#7011 ${wire}: a head-only system gateway keeps the directive and reuses its accepted role next turn`, async () => {
        const out = await runScenario(`placement-${wire}`, true, '{"compress":true}', { wire, decisionError: "placement", repeatDecision: true });
        assert.deepEqual(out.sides.map((s) => s.messages.at(-1)?.role), ["developer", "system", "user", "user"]);
        for (const [i, question] of ["now summarize", "now summarize again"].entries()) {
            const side = out.sides[2 + i]!.messages;
            const main = out.mains[1 + i]!;
            for (const messages of [side, main]) {
                assert.equal(messages[0]?.role, "system", "the client's leading system keeps its role");
                assert.match(textOf(messages[0]), /local catalogue assistant/);
                assert.equal(messages.at(-2)?.role, "user");
                assert.equal(textOf(messages.at(-2)).split("\n").at(-1), question);
                assert.equal(messages.at(-1)?.role, "user", "this gateway accepts neither instruction role at the tail");
            }
            assert.match(textOf(side.at(-1)), /\[bili-compress-decision\]/);
            assert.match(textOf(main.at(-1)), /\[bili-compress-directive\]/);
        }
    });

    test(`#7011 ${wire}: an unrelated failure on the system retry never falls through to user`, async () => {
        const out = await runScenario(`second-400-${wire}`, true, '{"compress":true}', { wire, decisionError: "otherAfterSystem" });
        assert.deepEqual(out.sides.map((s) => s.messages.at(-1)?.role), ["developer", "system"]);
        assert.equal(textOf(out.main.at(-1)).split("\n").at(-1), "now summarize");
    });

    test(`#7011 ${wire}: the decision honors configured roles on the first attempt`, async () => {
        const out = await runScenario(`configured-${wire}`, true, '{"compress":true}', { wire, decisionError: "role", configuredSystem: true });
        assert.equal(out.sides.length, 1);
        assertInstructionTail(out.sides[0]!.messages, "system");
        assertInstructionTail(out.main, "system");
        assert.match(textOf(out.main.at(-1)), /\[bili-compress-directive\]/);
    });

    test(`#7011 ${wire}: an unrelated HTTP rejection still vetoes this round`, async () => {
        const out = await runScenario(`other-400-${wire}`, true, '{"compress":true}', { wire, decisionError: "other" });
        assert.equal(out.sides.length, 1);
        assert.equal(out.main.at(-1)?.role, "user");
        assert.match(textOf(out.main.at(-1)), /now summarize/);
    });

    for (const fallback of [false, true]) {
        const kind = fallback ? "ladder fallback" : "ordinary advisory";
        test(`#7011 ${wire}: ${kind} follows the genuine user turn`, async () => {
            const out = await runScenario(`decide-${wire}-${fallback}`, fallback, null, { wire, fallback });
            assert.equal(out.sides.length, 0);
            assertInstructionTail(out.main);
            if (wire === "openai") assert.equal(out.main.length, 31);
            const nudge = textOf(out.main.at(-1));
            assert.match(nudge, /compress/i);
            // A trailing developer instruction stays in the core-message lane;
            // only the leading system/developer prefix contributes to overhead.
            const project = (messages: Msg[]) => wire === "openai"
                ? openaiToCore({ messages: messages.map((message): OpenAIMessage => ({ role: message.role, content: message.content })) }).msgs
                : responsesToCore({ input: messages.map((message): ResponseInputMessage => ({ type: "message", role: message.role, content: message.content ?? "" })) }).msgs;
            const full = project(out.main);
            const bare = project(out.main.slice(0, -1));
            assert.equal(full.length, bare.length + 1);
            assert.equal(full.at(-1)?.text, nudge);
            const extra = estimateCoreMessages(full) - estimateCoreMessages(bare);
            assert.ok(extra >= defaultCountTokens(nudge), `nudge added ${extra} tokens to core messages`);
            const key = wire === "openai" ? "messages" : "input";
            assert.equal(estimateWireOverhead(wire, { [key]: out.main }),
                estimateWireOverhead(wire, { [key]: out.main.slice(0, -1) }));
            assert.doesNotMatch(nudge, /\[bili-compress-(?:directive|decision)\]/);
        });
    }
}

test("#2228: model says no → nothing injected this round", async () => {
    const out = await runScenario("decide-no", true, '{"compress": false}');
    assert.equal(out.sides.length, 1);
    assert.equal(out.main.length, 30, "no directive, no legacy advisory — the veto stands");
    assert.ok(!textOf(out.main.at(-1)).includes("[bili-compress-directive]"));
});

test("#2228: unparseable answer → treated as failure, nothing injected", async () => {
    const out = await runScenario("decide-garbage", true, null);
    assert.equal(out.sides.length, 1);
    assert.equal(out.main.length, 30, "never force-compress on garbage data");
});

// #5030 A2: nudgeDecisionReasoning "off" stamps reasoning_effort:"none" on the
// decision side call even when the host's main request carries a thinking knob.
test("#5030: nudgeDecisionReasoning \"off\" disables reasoning on the side call only", async () => {
    const out = await runScenario("decide-reasoning-off", true, '{"compress": false}', { extraCompress: { nudgeDecisionReasoning: "off" }, extraBody: { reasoning_effort: "high" } });
    assert.equal(out.sideCalls, 1);
    assert.deepEqual(out.sideReasoningEfforts, ["none"], "side call carries the protocol-native disable");
});

// #5030 A2: default (unset) keeps the #3004 strip behavior — host knob deleted,
// nothing stamped.
test("#5030: unset nudgeDecisionReasoning keeps the #3004 strip", async () => {
    const out = await runScenario("decide-reasoning-default", true, '{"compress": false}', { extraBody: { reasoning_effort: "high" } });
    assert.equal(out.sideCalls, 1);
    assert.deepEqual(out.sideReasoningEfforts, [undefined], "host knob stripped, nothing stamped");
});

// #5030 A2: "follow" forwards the host's knob verbatim to the side call.
test("#5030: nudgeDecisionReasoning \"follow\" forwards the host's effort", async () => {
    const out = await runScenario("decide-reasoning-follow", true, '{"compress": false}', { extraCompress: { nudgeDecisionReasoning: "follow" }, extraBody: { reasoning_effort: "low" } });
    assert.equal(out.sideCalls, 1);
    assert.deepEqual(out.sideReasoningEfforts, ["low"], "side call obeys the host-configured effort");
});

// #5030 A1: budget below the side call's latency → the decision fetch aborts,
// the round degrades to "inject nothing" (ladder records the hard failure;
// the legacy fallback only arms after 3 consecutive failures).
test("#5030: nudgeDecisionTimeoutMs under the side call's latency fails the decision", async () => {
    const out = await runScenario("decide-timeout-small", true, '{"compress": true}', { extraCompress: { nudgeDecisionTimeoutMs: 100 }, sideDelayMs: 1000 });
    assert.equal(out.sideCalls, 1, "the side call left the proxy before the abort");
    assert.equal(out.mainLen, 30, "aborted decision injects nothing this round");
    assert.ok(!out.mainLastText.includes("[bili-compress-directive]"));
});

// #5030 A1 control: the same slow side call survives a larger budget — the
// knob bounds the decision window, it does not disable the lane.
test("#5030: nudgeDecisionTimeoutMs over the side call's latency lets the decision through", async () => {
    const out = await runScenario("decide-timeout-large", true, '{"compress": true}', { extraCompress: { nudgeDecisionTimeoutMs: 5000 }, sideDelayMs: 1000 });
    assert.equal(out.sideCalls, 1);
    assert.equal(out.mainLen, 31, "a slow-but-timely decision still injects the directive");
    assert.ok(out.mainLastText.includes("[bili-compress-directive]"));
});
