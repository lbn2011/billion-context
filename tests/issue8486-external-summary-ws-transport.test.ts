import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test, type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { createSummaryHttpCandidate } from "../src/external-summary-http.ts";
import { configuredSummaryPlan } from "../src/external-summary-runtime.ts";
import { withFetchTransport, type FetchTransport } from "../src/fetch-transport.ts";
import { fetchWithTimeout, _liveUpstreamTimersForTest } from "../src/fetch-util.ts";
import { ResponsesWsUpstream } from "../src/responses-ws.ts";

const summary = "Retained synthetic decisions and unfinished objectives.";
const work = { content: "Synthetic prior evidence", reference: "Synthetic current task", instructions: "Keep decisions" };
const guardError = "Unsupported request in Responses WebSocket transport";
const credential = "issue8486-synthetic-key";
const model = "issue8486-summary-model";

interface HttpRow {
    method: string | undefined;
    path: string | undefined;
    headers: http.IncomingHttpHeaders;
    body: Record<string, unknown>;
}

async function fixture(t: TestContext) {
    const previousProxy = process.env.BILI_UPSTREAM_PROXY;
    delete process.env.BILI_UPSTREAM_PROXY;
    const rows: HttpRow[] = [];
    const wsRows: Record<string, unknown>[] = [];
    const errors: unknown[] = [];
    const managedUrls: string[] = [];
    const server = http.createServer((req, res) => {
        void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            rows.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
            res.setHeader("connection", "close");
            res.setHeader("content-type", "application/json");
            if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
                res.writeHead(404).end(JSON.stringify({ error: "unexpected fixture endpoint" }));
                return;
            }
            res.end(JSON.stringify({ choices: [{ message: { content: summary }, finish_reason: "stop" }] }));
        })().catch((error: unknown) => {
            errors.push(error);
            res.writeHead(500).end();
        });
    });
    const wss = new WebSocketServer({ server });
    wss.on("error", (error) => errors.push(error));
    wss.on("connection", (peer) => {
        peer.on("error", (error) => errors.push(error));
        peer.on("message", (raw) => {
            try {
                wsRows.push(JSON.parse(raw.toString()) as Record<string, unknown>);
                const response = {
                    id: "resp_issue8486", object: "response", status: "completed",
                    output: [{ type: "message", id: "msg_issue8486", role: "assistant", status: "completed", content: [{ type: "output_text", text: "main round completed", annotations: [] }] }],
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                };
                peer.send(JSON.stringify({ type: "response.created", response: { id: response.id, status: "in_progress", output: [] } }));
                peer.send(JSON.stringify({ type: "response.completed", response }));
            } catch (error) {
                errors.push(error);
                peer.terminate();
            }
        });
    });
    const upstream = new ResponsesWsUpstream();
    const transport: FetchTransport = async (url, options) => {
        managedUrls.push(url);
        return upstream.fetch(url, options);
    };
    t.after(async () => {
        try {
            upstream.close();
            for (const peer of wss.clients) peer.terminate();
            await new Promise<void>((resolve, reject) => wss.close((error) => error ? reject(error) : resolve()));
        } finally {
            try {
                if (server.listening) await new Promise<void>((resolve, reject) => {
                    server.close((error) => error ? reject(error) : resolve());
                    server.closeAllConnections();
                });
            } finally {
                if (previousProxy === undefined) delete process.env.BILI_UPSTREAM_PROXY;
                else process.env.BILI_UPSTREAM_PROXY = previousProxy;
            }
        }
        assert.deepEqual(errors, [], "fixture handler errors must not be hidden by HTTP 500");
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const url = `${origin}/v1/chat/completions`;
    const candidate = createSummaryHttpCandidate({ protocol: "openai", url, model, headers: { authorization: `Bearer ${credential}` }, stream: false }, 4096);
    return { origin, url, candidate, rows, wsRows, managedUrls, transport };
}

function assertSummaryRequest(rows: HttpRow[]): void {
    assert.equal(rows.length, 1, "exactly one summary HTTP request must reach the endpoint");
    assert.equal(rows[0].method, "POST");
    assert.equal(rows[0].path, "/v1/chat/completions");
    assert.equal(rows[0].headers.authorization, `Bearer ${credential}`);
    assert.equal(rows[0].headers["x-bili-access-token"], undefined);
    assert.equal(rows[0].body.model, model);
    assert.equal(rows[0].body.stream, false);
    assert.ok(JSON.stringify(rows[0].body).includes(work.content));
    assert.ok(JSON.stringify(rows[0].body).includes(work.reference));
}

afterEach(() => assert.equal(_liveUpstreamTimersForTest(), 0, "all fetch watchdogs must be released"));

test("issue8486 C1: real HTTP summary candidate succeeds without an ALS transport", { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    assert.equal(await f.candidate.summarize(work, AbortSignal.timeout(4000)), summary);
    assertSummaryRequest(f.rows);
    assert.deepEqual(f.managedUrls, []);
    assert.equal(f.wsRows.length, 0);
});

test("issue8486 C2: ordinary fetch inherits the real WS guard inside ALS", { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    await assert.rejects(() => withFetchTransport(f.transport, async () => {
        const sent = await fetchWithTimeout(f.url, { method: "POST", body: "{}" }, 4000);
        try { await sent.response.text(); } finally { sent.clearTimer(); }
    }), { message: guardError });
    assert.deepEqual(f.managedUrls, [f.url]);
    assert.equal(f.rows.length, 0);
    assert.equal(f.wsRows.length, 0);
});

test("issue8486 C3: normal main Responses request still uses WS inside ALS", { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const url = `${f.origin}/v1/responses`;
    await withFetchTransport(f.transport, async () => {
        const sent = await fetchWithTimeout(url, {
            method: "POST",
            body: JSON.stringify({ model: "issue8486-main-model", stream: false, input: [{ role: "user", content: "Synthetic main request" }] }),
        }, 4000);
        try {
            assert.equal(sent.response.status, 200);
            const body = await sent.response.json() as Record<string, unknown>;
            assert.equal(body.status, "completed");
            assert.ok(JSON.stringify(body.output).includes("main round completed"));
        } finally { sent.clearTimer(); }
    });
    assert.deepEqual(f.managedUrls, [url]);
    assert.equal(f.wsRows.length, 1);
    assert.equal(f.wsRows[0].type, "response.create");
    assert.equal(f.wsRows[0].model, "issue8486-main-model");
    assert.equal(f.rows.length, 0, "main request must not silently switch to HTTP");
});

test("issue8486 C4: already aborted summary never reaches either transport", { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => withFetchTransport(f.transport, () => f.candidate.summarize(work, controller.signal)), { name: "AbortError" });
    assert.deepEqual(f.managedUrls, []);
    assert.equal(f.rows.length, 0);
    assert.equal(f.wsRows.length, 0);
});

test("issue8486 R1: real summary candidate must reach HTTP independently of WS ALS", { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    try {
        const text = await withFetchTransport(f.transport, () => f.candidate.summarize(work, AbortSignal.timeout(4000)));
        assert.equal(text, summary);
        assertSummaryRequest(f.rows);
        assert.deepEqual(f.managedUrls, [], "summary must not be offered to the main WS transport");
        assert.equal(f.wsRows.length, 0);
    } finally {
        t.diagnostic(`issue8486 R1 observations: summaryHttp=${f.rows.length} managed=${f.managedUrls.length} ws=${f.wsRows.length}`);
    }
});

test("issue8486 C5: configured summary plan must also dispatch independently of WS ALS", { timeout: 10000 }, async (t) => {
    const f = await fixture(t);
    const plan = configuredSummaryPlan({
        enabled: true,
        targets: [{ name: "issue8486", protocol: "openai", url: f.url, model, apiKey: credential, stream: false, contextWindow: 8192, outputTokens: 512 }],
        budget: { totalTimeoutMs: 5000, targetTimeoutMs: 4000, maxSummaryBytes: 2048 },
    }, "issue8486-synthetic-session");
    assert.ok(plan);
    const batch = await withFetchTransport(f.transport, () => plan.summarize([work]));
    t.diagnostic(`issue8486 C5 observations: summaryHttp=${f.rows.length} managed=${f.managedUrls.length} ws=${f.wsRows.length}`);
    assert.equal(batch.results[0]?.status, "success", JSON.stringify(batch));
    const result = batch.results[0];
    if (result?.status === "success") assert.equal(result.summary, summary);
    assertSummaryRequest(f.rows);
    assert.deepEqual(f.managedUrls, []);
    assert.equal(f.wsRows.length, 0);
});
