import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createContentStore, retrieveByRef, storeOriginal } from "acp-kernel";
import { rmrf } from "./tmp-rm.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { SqliteBackend } from "../src/storage/backend.ts";

// #7335: one corrupt row must not destroy a session. Field data: 26 content
// rows of a single pi session (poisoned by an older dev build — CAS hash did
// not match the stored bytes, JSON unparseable) made the unified cold load
// throw, the legacy fallback found no file, the state was discarded and a
// 600K-token context re-folded from scratch (32 serial summary rounds,
// 67–84s each — user-visible freeze). Two structural gaps fixed here:
//   1. writer: putContent trusted caller-supplied digests without verifying
//      them against the bytes (#3133 skipped the re-hash); a mismatched pair
//      now fails the save loudly instead of persisting poison.
//   2. reader: LegacyViewBuilder addBlocks/addMessages parsed every row
//      without isolation; an unparseable row now degrades the view (recorded
//      in skippedCorruptRows, counted into tailGaps, logged) instead of
//      aborting the whole load.

function seed(id: string): LegacySessionLike {
    // No `ts`: it rides a dedicated column and never the content bytes
    // (#4313), so a stamped message would digest-drift on every verify-sample
    // and mask whether the corruption is what the drift actually came from.
    const messages = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, role: "user" as const, contentType: "text" as const, text: `original ${i}` }));
    const blocks: LegacySessionLike["state"]["blocks"] = messages.map((message, i) => ({
        blockId: `b${i}`, runId: "r1", tier: 1, summary: `summary ${i}`, directMessageIds: [message.id],
        effectiveMessageIds: [message.id], directBlockIds: [], compressedTokens: 1, createdAt: 1,
        survivedCount: 0, generation: "young", active: i % 2 === 0,
    }));
    return {
        id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
        state: { blocks, nextBlockId: 5, nextRunId: 2, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(blocks.map((block, i) => [block.blockId, {
            full: { text: `full 海🌊 ${i}`, count: 1 }, one: { text: `one ${i}`, count: 1 },
        }])), lastMessages: messages, lastMessagesFolded: false,
    };
}

function fixture(t: TestContext): { store: UnifiedStore; db: ReturnType<typeof openSqliteDatabase>["db"]; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "bili-poison-row-"));
    const previousConfigFile = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    const store = UnifiedStore.open(join(dir, "index.db"));
    const db = openSqliteDatabase(join(dir, "index.db"), "node:sqlite").db;
    // Teardown ordering: node:test runs t.after hooks in REGISTRATION order
    // (FIFO), so this hook — registered first — closes only the fixture's own
    // connections. Each test registers a later hook that closes the shadow
    // (if any) and runs rmrf; deleting the dir while the shadow's connection
    // is still open is a deterministic EBUSY on Windows (unlink of an open
    // file), not an AV flake. rmrf (tests/tmp-rm.ts) keeps the exponential
    // retry ladder for the true external AV/indexer race (#2799/#2908).
    t.after(() => {
        store.close();
        db.close();
        if (previousConfigFile === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = previousConfigFile;
    });
    return { store, db, dir };
}

test("CCR writer survives SQLite close/reopen with exact originals and frozen refs", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bili-ccr-reopen-"));
    const index = join(dir, "index.db");
    const original = "original 海🌊\n".repeat(80);
    const session = seed("ccr-reopen");
    session.contentStore = storeOriginal(createContentStore(), {
        ref: "m00003", rawId: "tool-original", text: original, kind: "shell output", tokens: 500, head: "original", toolName: "bash",
    });
    const writer = UnifiedStore.open(index);
    try {
        assert.equal(writer.ingestSession(planIngest(session), undefined, { completeLog: true }), true);
        assert.equal(writer.getCcrEntries(session.id).length, 1, "normal ingest writes the CAS-backed CCR ledger");
    } finally { writer.close(); }
    const reader = UnifiedStore.open(index);
    const shadow = UnifiedShadow.maybeOpen(dir, { ...process.env, BILI_STORAGE_UNIFIED: "full" });
    t.after(() => { shadow?.close(); reader.close(); rmrf(dir); });
    assert.ok(shadow);
    const cold = shadow.viewFor(session.id);
    assert.ok(cold?.contentStore);
    assert.deepEqual(cold.contentStore, session.contentStore);
    const restored = reader.getCcr(session.id);
    assert.deepEqual(restored, session.contentStore);
    assert.ok(restored);
    assert.deepEqual(retrieveByRef(restored, "m00003"), { ok: true, text: original, entry: session.contentStore.byRef.m00003 });
    assert.deepEqual(await new SqliteBackend(reader).getCcr(session.id), restored);
});

test("CCR delta saves preserve CAS refcounts and replace removed refs atomically", (t) => {
    const { store, db, dir } = fixture(t);
    t.after(() => rmrf(dir));
    const session = seed("ccr-delta");
    session.contentStore = storeOriginal(createContentStore(), {
        ref: "m00001", rawId: "first", text: "shared original", kind: "original", tokens: 3, head: "shared",
    });
    session.contentStore = storeOriginal(session.contentStore, {
        ref: "m00002", rawId: "second", text: "shared original", kind: "original", tokens: 3, head: "shared",
    });
    const save = () => assert.equal(store.ingestSession(planIngest(session), undefined, { completeLog: true }), true);
    save();
    const before = db.prepare("SELECT hash, refcount FROM content ORDER BY hash").all();
    save();
    assert.deepEqual(db.prepare("SELECT hash, refcount FROM content ORDER BY hash").all(), before, "unchanged save never bumps CAS references");
    const remaining = session.contentStore.byRef.m00002!;
    session.contentStore = { ...session.contentStore, byRef: { m00002: remaining } };
    save();
    assert.deepEqual(store.getCcr(session.id), session.contentStore);
    assert.equal(store.getCcrEntries(session.id)[0]?.ord, 0, "ordinal compaction does not collide with the removed row");
    assert.equal(store.contentRefCountOfBody("shared original"), 1);
    session.contentStore = createContentStore();
    save();
    assert.deepEqual(store.getCcr(session.id), session.contentStore);
    assert.equal(store.contentRefCountOfBody("shared original"), 0);
});

test("reader: SQLite CCR entries hydrate exact content and hashes in one snapshot", async (t) => {
    const { store, db, dir } = fixture(t);
    t.after(() => rmrf(dir));
    const content = JSON.stringify({ hash: "orig-hash", text: "summary body" });
    const original = "original source";
    const hash = createHash("sha256").update(content).digest("hex");
    const origHash = createHash("sha256").update(original).digest("hex");
    db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(hash, Buffer.byteLength(content), Buffer.from(content));
    db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(origHash, Buffer.byteLength(original), Buffer.from(original));
    db.prepare("INSERT INTO ccr_entries (session_id, ord, ccr_key, content_hash, orig_hash) VALUES (?, ?, ?, ?, ?)").run("ccr", 0, "m1", hash, origHash);

    assert.deepEqual(store.getCcrEntries("ccr"), [{ ord: 0, key: "m1", content, contentHash: hash, origContent: original, origHash }]);
    const backend = new SqliteBackend(store);
    assert.deepEqual(await backend.readSnapshot((reader) => reader.getCcrEntries("ccr")), [{ ord: 0, key: "m1", content, contentHash: hash, origContent: original, origHash }]);
});

test("writer: mismatched precomputed digest is refused, nothing persists", (t) => {
    const { store, db, dir } = fixture(t);
    t.after(() => rmrf(dir));
    const clean = planIngest(seed("target"));
    assert.equal(store.ingestSession(clean, undefined, { completeLog: true }), true);
    const healthyRows = db.prepare("SELECT hash, bytes FROM content").all() as { hash: string; bytes: Uint8Array }[];
    assert.ok(healthyRows.length > 0);
    for (const row of healthyRows) assert.equal(createHash("sha256").update(row.bytes).digest("hex"), row.hash);

    const poisoned = planIngest(seed("target2"));
    assert.ok(poisoned.messages.length > 0);
    poisoned.messages[0] = { ...poisoned.messages[0], contentHash: "0".repeat(64) };
    assert.throws(
        () => store.ingestSession(poisoned, undefined, { completeLog: true }),
        /content CAS digest mismatch/,
    );
    // The failed save must leave no row behind (transaction rolled back).
    const rows = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?").get("target2") as { n: number };
    assert.equal(rows.n, 0);
    const cas = db.prepare("SELECT COUNT(*) AS n FROM content WHERE hash = ?").get("0".repeat(64)) as { n: number };
    assert.equal(cas.n, 0);

    const ccrPoison = seed("target3");
    ccrPoison.contentStore = storeOriginal(createContentStore(), {
        ref: "m00001", rawId: "tool-original", text: "CCR original", kind: "shell output", tokens: 3, head: "CCR",
    });
    const ccrPlan = planIngest(ccrPoison);
    ccrPlan.ccrEntries[0] = { ...ccrPlan.ccrEntries[0]!, contentHash: "f".repeat(64) };
    assert.throws(() => store.ingestSession(ccrPlan, undefined, { completeLog: true }), /content CAS digest mismatch/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM ccr_entries WHERE session_id = ?").get("target3") as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?").get("target3") as { n: number }).n, 0, "CAS failure rolls back the session envelope too");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM content WHERE hash = ?").get("f".repeat(64)) as { n: number }).n, 0);
});

test("writer: CCR-disabled ingest persists no envelope or ledger rows", (t) => {
    const { store, db, dir } = fixture(t);
    t.after(() => rmrf(dir));
    const plan = planIngest(seed("ccr-disabled"));
    assert.equal(plan.ccrEntries.length, 0);
    assert.equal(store.ingestSession(plan, undefined, { completeLog: true }), true);
    assert.equal(store.getSessionRow("ccr-disabled")?.ccrJson, null);
    assert.equal(store.getCcr("ccr-disabled"), null);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM ccr_entries WHERE session_id = ?").get("ccr-disabled") as { n: number }).n, 0);
});

test("reader: one unparseable message row degrades the view instead of aborting the load", (t) => {
    const { store, db, dir } = fixture(t);
    const plan = planIngest(seed("target"));
    assert.equal(store.ingestSession(plan, undefined, { completeLog: true }), true);

    const row = db.prepare("SELECT seq, content_hash FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 1").get("target") as { seq: number; content_hash: string };
    db.prepare("UPDATE content SET bytes = X'7b6f6f7073' WHERE hash = ?").run(row.content_hash);

    const shadow = UnifiedShadow.maybeOpen(dir, { ...process.env, BILI_STORAGE_UNIFIED: "full" });
    assert.ok(shadow);
    t.after(() => { shadow.close(); rmrf(dir); });
    const view = shadow.viewFor("target") as LegacySessionLike & { tailGaps?: number } | null;
    assert.ok(view, "the session must still load with one corrupt row");
    // The corrupt row is skipped; everything else survives.
    assert.ok((view!.tailGaps ?? 0) >= 1, "corrupt tail row counted as a gap");
    assert.equal(view!.lastMessages!.length, 3);
    assert.equal(view!.state.blocks!.length, 4, "blocks survive a corrupt message row");
    assert.deepEqual(view!.lastMessages!.map((m) => m.id), ["m0", "m1", "m2"]);
    const retained = db.prepare("SELECT bytes FROM content WHERE hash = ?").get(row.content_hash) as { bytes: Uint8Array };
    assert.equal(Buffer.from(retained.bytes).toString("hex"), "7b6f6f7073", "degraded reads must not delete or rewrite poisoned rows");
});

test("reader: one unparseable block payload degrades the view instead of aborting the load", (t) => {
    const { store, db, dir } = fixture(t);
    const plan = planIngest(seed("target"));
    assert.equal(store.ingestSession(plan, undefined, { completeLog: true }), true);

    db.prepare("UPDATE blocks SET payload_json = X'7b6f6f7073' WHERE session_id = ? AND block_id = ?").run("target", "b0");

    const shadow = UnifiedShadow.maybeOpen(dir, { ...process.env, BILI_STORAGE_UNIFIED: "full" });
    assert.ok(shadow);
    t.after(() => { shadow.close(); rmrf(dir); });
    const view = shadow.viewFor("target") as LegacySessionLike & { tailGaps?: number } | null;
    assert.ok(view, "the session must still load with one corrupt block row");
    assert.equal(view!.lastMessages!.length, 4, "messages survive a corrupt block row");
    assert.equal(view!.state.blocks!.length, 3);
    // Block summaries live in the content CAS (summary_hash/one_hash), not in
    // payload_json — they survive the payload corruption.
    assert.equal(view!.blockContents.size, 4);
});

test("reader: one unparseable block summary CAS row degrades the view instead of aborting the load", (t) => {
    const { store, db, dir } = fixture(t);
    const plan = planIngest(seed("target"));
    assert.equal(store.ingestSession(plan, undefined, { completeLog: true }), true);

    // #7439-2: block summaries now ride the inline blocks.summary_bytes column
    // (getBlocks reads COALESCE(summary_bytes, CAS)) — poison the inline bytes
    // the view actually reads, plus the now-shadowed CAS row, so the surface is
    // unparseable whichever source wins.
    db.prepare("UPDATE blocks SET summary_bytes = X'7b6f6f7073' WHERE session_id = ? AND block_id = ?").run("target", "b0");
    const row = db.prepare("SELECT summary_hash FROM blocks WHERE session_id = ? AND block_id = ?").get("target", "b0") as { summary_hash: string };
    db.prepare("UPDATE content SET bytes = X'7b6f6f7073' WHERE hash = ?").run(row.summary_hash);

    const shadow = UnifiedShadow.maybeOpen(dir, { ...process.env, BILI_STORAGE_UNIFIED: "full" });
    assert.ok(shadow);
    t.after(() => { shadow.close(); rmrf(dir); });
    const view = shadow.viewFor("target") as LegacySessionLike | null;
    assert.ok(view, "the session must still load with one corrupt block content row");
    assert.equal(view!.lastMessages!.length, 4, "messages survive a corrupt block content row");
    assert.equal(view!.state.blocks!.length, 4, "the block's state row survives; only its text is unreadable");
    // The poisoned block's text is missing from the raw view; the inline
    // summary in payload_json is the designed fallback (completeBlockContents),
    // and the next full ingest re-points the row at the synthesized content.
    assert.equal(view!.blockContents.has("b0"), false);
    assert.equal(view!.blockContents.size, 3);
});

test("verify-sample: one unparseable message row marks drift instead of failing every save", (t) => {
    const { store, db, dir } = fixture(t);
    const plan = planIngest(seed("target"));
    assert.equal(store.ingestSession(plan, undefined, { completeLog: true }), true);

    // Poison the tail message's CAS bytes (the incident shape: 26 message
    // content rows of one session). Message rows are INSERT OR IGNORE, so the
    // corrupt row SURVIVES the next ingest — the stored tail still points at
    // it, and the verify-sample reads it back.
    const row = db.prepare("SELECT content_hash FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 1").get("target") as { content_hash: string };
    db.prepare("UPDATE content SET bytes = X'7b6f6f7073' WHERE hash = ?").run(row.content_hash);

    const shadow = UnifiedShadow.maybeOpen(dir, { ...process.env, BILI_STORAGE_UNIFIED: "full" }, (record) => record as LegacySessionLike);
    assert.ok(shadow);
    t.after(() => { shadow.close(); rmrf(dir); });
    // The host's LIVE record still carries the message in memory — that is
    // what record() receives, not the degraded view.
    assert.doesNotThrow(() => shadow.record(seed("target")));
    // The poisoned row surfaces as loud drift (the designed heal path:
    // watermark drop, drift latch, escalation streak), not as a verify-sample
    // throw that failed every subsequent save until the store was cleaned by
    // hand (the incident's symptom #5).
    assert.equal(shadow.stats.verifySamples, 1);
    assert.equal(shadow.stats.verifyDrift, 1);
    assert.match(shadow.stats.lastError ?? "", /digest drift/);
});

test("verify-sample: one unparseable block content row marks drift instead of failing every save", (t) => {
    const { store, db, dir } = fixture(t);
    const plan = planIngest(seed("target"));
    assert.equal(store.ingestSession(plan, undefined, { completeLog: true }), true);

    // Poison the "one" CAS body of block b0 — the sibling parse site of the
    // message row above, reached through the verifier's block replay
    // (BatchedViewVerification.addBlocks). #7439-2 moved the full summary onto
    // the inline blocks.summary_bytes column, which the re-ingest rewrites
    // (COALESCE(excluded, stored)) — a poisoned summary no longer survives the
    // re-ingest to be sampled. The "one" content still rides the CAS only
    // (insert-if-absent), so it survives the re-ingest and is the surface the
    // sampled read-back sees.
    const row = db.prepare("SELECT one_hash FROM blocks WHERE session_id = ? AND block_id = ?").get("target", "b0") as { one_hash: string };
    db.prepare("UPDATE content SET bytes = X'7b6f6f7073' WHERE hash = ?").run(row.one_hash);

    const shadow = UnifiedShadow.maybeOpen(dir, { ...process.env, BILI_STORAGE_UNIFIED: "full" }, (record) => record as LegacySessionLike);
    assert.ok(shadow);
    t.after(() => { shadow.close(); rmrf(dir); });
    assert.doesNotThrow(() => shadow.record(seed("target")));
    assert.equal(shadow.stats.verifySamples, 1);
    assert.equal(shadow.stats.verifyDrift, 1);
    assert.match(shadow.stats.lastError ?? "", /digest drift/);
});
