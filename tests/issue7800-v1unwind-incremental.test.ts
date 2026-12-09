import assert from "node:assert/strict";
import { test } from "node:test";
import { v1UnwrapStream } from "../src/v1internal.ts";

// #7800: v1UnwrapStream used to re-normalize the whole accumulated buffer on
// every chunk, so a CRLF-emitting upstream cost O(chunks × stream). Framing is
// now incremental:
// only the new chunk (plus a held CR) is normalized, and incomplete lines are
// joined once when the line ends. These tests pin the observable behavior AND
// a generous wall-clock bound that the quadratic scan cannot meet.

const enc = new TextEncoder();

const envelope = (text: string) => ({ response: { candidates: [{ content: { role: "model", parts: [{ text }] } }] }, traceId: "t", metadata: {} });

function payloads(body: string): unknown[] {
    return body.split("\n\n").filter((f) => f.trim().length > 0).map((frame) => {
        const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => (l.charAt(5) === " " ? l.slice(6) : l.slice(5))).join("\n");
        return JSON.parse(data);
    });
}

function streamOf(text: string, chunkBytes: number): ReadableStream<Uint8Array> {
    const bytes = enc.encode(text);
    return new ReadableStream<Uint8Array>({
        start(c) {
            for (let i = 0; i < bytes.length; i += chunkBytes) c.enqueue(bytes.subarray(i, Math.min(i + chunkBytes, bytes.length)));
            c.close();
        },
    });
}

async function unwrap(text: string, chunkBytes: number): Promise<string> {
    return await new Response(v1UnwrapStream(streamOf(text, chunkBytes))).text();
}

test("#7800: many CRLF frames in many chunks stay linear", { timeout: 60_000 }, async () => {
    const count = 20_000;
    const body = Array.from({ length: count }, (_, i) => `data: ${JSON.stringify(envelope(`f${i}`))}\r\n\r\n`).join("");
    const started = Date.now();
    const out = await unwrap(body, 256);
    const elapsed = Date.now() - started;
    const got = payloads(out);
    assert.equal(got.length, count);
    assert.deepEqual((got[0] as { candidates: unknown[] }).candidates, envelope("f0").response.candidates);
    assert.deepEqual((got[count - 1] as { candidates: unknown[] }).candidates, envelope(`f${count - 1}`).response.candidates);
    // Pre-fix every chunk re-scanned the whole accumulated buffer (quadratic in
    // stream length); post-fix it is a single linear pass. The bound is
    // deliberately loose for slow CI.
    assert.ok(elapsed < 10_000, `incremental framing took ${elapsed}ms — a per-chunk full-buffer rescan is back`);
});

for (const [name, eol] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]] as const) {
    test(`#7800: ${name} framing is identical for one chunk and one byte at a time`, async () => {
        const body = `data: ${JSON.stringify(envelope("a"))}${eol}${eol}` +
            `event: ping${eol}: keepalive${eol}${eol}` +
            `data: ${JSON.stringify(envelope("b"))}${eol}${eol}`;
        const whole = await unwrap(body, body.length);
        const trickle = await unwrap(body, 1);
        assert.equal(trickle, whole);
        const got = payloads(whole);
        assert.equal(got.length, 2);
        assert.deepEqual((got[1] as { candidates: unknown[] }).candidates, envelope("b").response.candidates);
    });
}

test("#7800: a final unterminated frame is emitted once, without an extra separator", async () => {
    const body = `data: ${JSON.stringify(envelope("a"))}\r\n\r\n` + `data: ${JSON.stringify(envelope("b"))}`;
    const out = await unwrap(body, 7);
    assert.equal(out.split("\n\n").length, 2, "exactly two frames, no trailing blank line");
    const got = payloads(out);
    assert.equal(got.length, 2);
    assert.deepEqual((got[1] as { candidates: unknown[] }).candidates, envelope("b").response.candidates);
});

test("#7800: a JSON body split across chunks is parsed once at EOF", async () => {
    const body = "\n  " + JSON.stringify(envelope("json")) + "\n";
    const whole = await unwrap(body, body.length);
    const trickle = await unwrap(body, 3);
    assert.equal(trickle, whole);
    assert.deepEqual(JSON.parse(whole), envelope("json").response);
});
