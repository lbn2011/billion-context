import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionStore } from "../src/persist.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema, STORAGE_SCHEMA_VERSION } from "../src/storage/schema.ts";
import { egressBlockView, type EgressBlockOp, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import type { InsertOp } from "../src/storage/egress-state.ts";

const PF_TABLES = ["pf_rows", "pf_log", "pf_ckpt", "pf_render", "pf_render_log", "pf_render_ckpt"];

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "bili-v6-storage-"));
    const file = join(dir, "index.db");
    const store = UnifiedStore.open(file);
    const db = openSqliteDatabase(file, "node:sqlite").db;
    const extraCloses: (() => void)[] = [];
    t.after(() => { for (const close of extraCloses) close(); db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
    return { dir, file, store, db, extraCloses };
}

function row(pos: number, ledgerId = `host-id-${pos}`) {
    return { pos, ledgerId, sessRaw: "raw-host-session/海", coreId: `core-${pos}`, coreJson: JSON.stringify({ id: `core-${pos}`, text: `payload-${pos}` }) };
}

function block(full: string): EgressBlockSnapshot {
    return { tier: 1, startMsgid: "host-message", startSeq: 1, endMsgid: "host-message", endSeq: 1, supersedesBlockId: null, active: true, reaped: false, one: null, full };
}

function seedAccepted(store: UnifiedStore, sid: string, text = "original") {
    store.egressAppendTurn(sid, [{ type: "I", rid: 1, msgid: "host-message", after: null, tokens: 1, typeTag: "user", bytes: JSON.stringify({ id: "host-message", role: "user", text }) }], 0, 1);
    store.egressBlockAppendOps(sid, [{ type: "I", blockId: "b1", snapshot: block(text) }], JSON.stringify({ nextBlockId: 2 }), 1);
}

test("v6 storage: facades preserve raw identity, checkpoints and post-checkpoint sequence across reopen", (t) => {
    const h = fixture(t);
    const shadow = UnifiedShadow.maybeOpen(h.dir, { BILI_STORAGE_UNIFIED: "shadow" }, () => null);
    assert.ok(shadow);
    h.extraCloses.push(() => shadow.close());
    const facade = new SessionStore({ dir: join(h.dir, "sessions"), enabled: true, shadow });
    assert.equal(facade.pfAvailable(), true);
    assert.equal(facade.pfRenderAvailable(), true);
    assert.deepEqual(facade.pfMeta("missing"), { ckpt: null, log: [] });
    assert.equal(facade.pfHydrateWindow("missing", 0, 0).size, 0);
    assert.equal(facade.pfCommitTurn("world", { rows: [row(0)], logEntries: [{ kind: "geom", payloadJson: '{"t":1,"maxPos":0}', bornPosHi: 0 }] }), 1);
    assert.equal(facade.pfProbePairs("raw-host-session/海", ["host-id-0"])?.get("host-id-0")?.sid, "world");
    assert.equal(facade.pfProbePairs("other-host", ["host-id-0"])?.size, 0);
    facade.pfCompact("world", { nextLsSeq: 1, metaJson: '{"t":1,"maxPos":0}' });
    assert.equal(facade.pfMeta("world")?.log.length, 0);
    assert.equal(facade.pfMeta("world")?.ckpt?.ckptLsSeq, 1);
    assert.equal(facade.pfRenderCommit("world", { rows: [{ pos: 0, rowJson: "old" }, { pos: 1, rowJson: "tail" }], logEntries: [{ kind: "cast", payloadJson: "{}" }], checkpointMetaJson: "{}" }), 1);
    const reopened = UnifiedStore.open(h.file);
    try {
        assert.equal(reopened.pfCommitTurn("world", { rows: [row(1)], logEntries: [{ kind: "geom", payloadJson: '{"t":2,"maxPos":1}', bornPosHi: 1 }] }), 2);
        assert.equal(reopened.pfMeta("world").log[0]?.lsSeq, 2);
        assert.deepEqual(reopened.pfLedgerIds("world"), [{ pos: 0, ledgerId: "host-id-0", coreId: "core-0" }, { pos: 1, ledgerId: "host-id-1", coreId: "core-1" }]);
        assert.equal(reopened.pfRenderCommit("world", { replaceAll: true, rows: [{ pos: 0, rowJson: "replacement" }], logEntries: [{ kind: "apply", payloadJson: "{}" }] }), 2);
        assert.deepEqual(facade.pfRenderRows("world"), [{ pos: 0, rowJson: "replacement" }]);
        assert.equal(facade.pfRenderMeta("world")?.log[0]?.lsSeq, 2);
        assert.equal(facade.pfRenderCkptIntact("world"), true);
        h.db.prepare("UPDATE pf_render_ckpt SET meta_json=? WHERE sid=?").run('{"tampered":true}', "world");
        assert.equal(facade.pfRenderCkptIntact("world"), false);
    } finally { reopened.close(); }
});

test("v6 storage: transaction failures roll back identity and render planes independently", (t) => {
    const { store } = fixture(t);
    store.pfCommitTurn("w", { rows: [row(0)], logEntries: [{ kind: "geom", payloadJson: "{}", bornPosHi: 0 }] });
    assert.throws(() => store.pfCommitTurn("w", { rows: [row(1), row(0)], logEntries: [{ kind: "bad", payloadJson: "{}", bornPosHi: 1 }] }));
    assert.deepEqual(store.pfLedgerIds("w"), [{ pos: 0, ledgerId: "host-id-0", coreId: "core-0" }]);
    assert.equal(store.pfMeta("w").log.length, 1);
    store.pfRenderCommit("w", { rows: [{ pos: 0, rowJson: "kept" }], logEntries: [] });
    assert.throws(() => store.pfRenderCommit("w", { replaceAll: true, rows: [{ pos: 0, rowJson: "changed" }], logEntries: [{ kind: "bad", payloadJson: "{}" }], ts: NaN }));
    assert.deepEqual(store.pfRenderRows("w"), [{ pos: 0, rowJson: "kept" }]);
});

test("v6 storage: current-version missing tables converge without thawing legacy projections", (t) => {
    const { db } = fixture(t);
    for (const name of PF_TABLES) db.exec(`DROP TABLE ${name}`);
    for (const name of ["messages", "blocks", "content", "ccr_entries"]) db.exec(`DROP TABLE ${name}`);
    const before = db.prepare("PRAGMA user_version").get();
    migrateSchema(db, { legacyTables: false });
    assert.deepEqual(db.prepare("PRAGMA user_version").get(), before);
    for (const name of PF_TABLES) assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
    for (const name of ["messages", "blocks", "content", "ccr_entries"]) assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name), undefined);
    db.exec("DROP TABLE pf_render_log");
    migrateSchema(db, { legacyTables: false });
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='pf_render_log'").get());
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, STORAGE_SCHEMA_VERSION);
});

test("v6 storage: partial planes are unavailable and missing facade stays empty", (t) => {
    const { store, db, dir } = fixture(t);
    db.exec("DROP TABLE pf_ckpt; DROP TABLE pf_render_ckpt");
    assert.equal(store.pfAvailable(), false);
    assert.equal(store.pfRenderAvailable(), false);
    const missing = new SessionStore({ dir: join(dir, "absent"), enabled: false });
    assert.equal(missing.pfAvailable(), false);
    assert.equal(missing.pfRenderAvailable(), false);
    assert.equal(missing.pfMeta("w"), null);
    assert.equal(missing.pfRenderMeta("w"), null);
    assert.equal(missing.pfCommitTurn("w", { rows: [], logEntries: [] }), null);
    assert.equal(missing.pfRenderCommit("w", { rows: [], logEntries: [] }), null);
    assert.deepEqual(missing.pfRenderRows("w"), []);
});

test("v6 storage: registered six-table deletion leaves other worlds intact", (t) => {
    const { store, db } = fixture(t);
    for (const sid of ["owned", "unrelated"]) {
        store.pfCommitTurn(sid, { rows: [row(0, sid)], logEntries: [{ kind: "geom", payloadJson: "{}", bornPosHi: 0 }] });
        store.pfCompact(sid, { nextLsSeq: 1, metaJson: "{}" });
        store.pfCommitTurn(sid, { rows: [], logEntries: [{ kind: "geom", payloadJson: "{}", bornPosHi: 0 }] });
        store.pfRenderCommit(sid, { rows: [{ pos: 0, rowJson: sid }], logEntries: [{ kind: "cast", payloadJson: "{}" }], checkpointMetaJson: "{}" });
        store.pfRenderCommit(sid, { rows: [], logEntries: [{ kind: "apply", payloadJson: "{}" }] });
    }
    store.setSessionExt("session", "pf:v6-sids", ["owned"]);
    store.deleteSession("session");
    for (const name of PF_TABLES) {
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name} WHERE sid='owned'`).get() as { n: number }).n, 0);
        assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name} WHERE sid='unrelated'`).get() as { n: number }).n, 1);
    }
});

test("accepted proof: empty/nonempty heads and same-sequence payload changes use fresh materialization", (t) => {
    const { store, db } = fixture(t);
    assert.deepEqual(store.egressAcceptedCacheSnapshot("empty"), { message: { opSeq: 0, generation: null, ridHighWater: 0, view: [] }, block: { opSeq: 0, generation: null, flowOpSeq: 0, view: [], kstate: null } });
    seedAccepted(store, "accepted");
    const first = store.egressAcceptedCacheSnapshot("accepted");
    assert.ok(first);
    assert.equal(first.message.opSeq, 1);
    assert.equal(first.block.flowOpSeq, 1);
    assert.equal(first.block.view[0]?.[1].full, "original");
    assert.deepEqual(first.message.view, store.egressStateView("accepted"));
    assert.deepEqual(first.block.view, [...egressBlockView(db, "accepted", { fresh: true })]);
    egressBlockView(db, "accepted");
    const replacement = JSON.stringify(block("after-reset"));
    db.prepare("UPDATE eg_block_state SET payload=? WHERE session_id=?").run(replacement, "accepted");
    db.prepare("UPDATE eg_block_flow SET payload=? WHERE session_id=?").run(replacement, "accepted");
    const rewrittenMessage = JSON.stringify({ id: "host-message", role: "user", text: "after-reset" });
    db.prepare("UPDATE eg_state SET bytes=? WHERE session_id=?").run(rewrittenMessage, "accepted");
    db.prepare("UPDATE eg_flow SET bytes=? WHERE session_id=?").run(rewrittenMessage, "accepted");
    const second = store.egressAcceptedCacheSnapshot("accepted");
    assert.ok(second);
    assert.equal(second.block.opSeq, first.block.opSeq);
    assert.equal(second.block.view[0]?.[1].full, "after-reset");
    assert.notDeepEqual(second, first);
    assert.equal(egressBlockView(db, "accepted").get("b1")?.full, "original", "proof-only fresh reads must not publish into the ordinary reader cache");
});

test("accepted proof: null block sidecar suffix misses without recovering or scanning sidecars", (t) => {
    const { store, db } = fixture(t);
    seedAccepted(store, "null-head");
    for (let i = 0; i < 32; i++) store.egressBlockAppendOps("null-head", [{ type: "U", blockId: "b1", snapshot: block(`tail-${i}`) }], null, i + 2);
    const before = db.prepare("SELECT COUNT(*) AS n FROM eg_block_flow WHERE session_id=?").get("null-head");
    assert.equal(store.egressAcceptedCacheSnapshot("null-head"), null);
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM eg_block_flow WHERE session_id=?").get("null-head"), before);
    const queryPlan = db.prepare("EXPLAIN QUERY PLAN SELECT op_seq, gen, flow_op_seq, kstate_json FROM eg_block_flow WHERE session_id=? ORDER BY op_seq DESC LIMIT 1").all("null-head") as { detail: string }[];
    t.diagnostic(`accepted proof query plan: ${JSON.stringify(queryPlan)}`);
    assert.ok(
        queryPlan.some((entry) => /SEARCH eg_block_flow USING (?:PRIMARY KEY|(?:COVERING )?INDEX sqlite_autoindex_eg_block_flow_1).*session_id=\?/.test(entry.detail)),
        `expected indexed eg_block_flow session lookup, got ${JSON.stringify(queryPlan)}`,
    );
    assert.ok(queryPlan.every((entry) => !/SCAN|TEMP B-TREE/.test(entry.detail)));
    assert.equal(store.egressStateView("null-head")[0]?.msgid, "host-message");
});

test("accepted proof: corrupt message/block twins propagate instead of serving stale cache", (t) => {
    const { store, db } = fixture(t);
    seedAccepted(store, "bad-message");
    db.prepare("UPDATE eg_state SET rid=999 WHERE session_id=?").run("bad-message");
    assert.throws(() => store.egressAcceptedCacheSnapshot("bad-message"), /no I twin/);
    seedAccepted(store, "bad-block");
    db.prepare("DELETE FROM eg_block_flow WHERE session_id=?").run("bad-block");
    assert.throws(() => store.egressAcceptedCacheSnapshot("bad-block"), /no I twin/);
});

test("v6 storage: fresh core-only stores keep pf caches without legacy thaw", (t) => {
    const { dir } = fixture(t);
    const file = join(dir, "core-only.db");
    const core = UnifiedStore.open(file, "node:sqlite", { legacyTables: false, egressTables: true });
    const db = openSqliteDatabase(file, "node:sqlite").db;
    try {
        for (const name of PF_TABLES) assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
        for (const name of ["messages", "blocks", "content", "ccr_entries"]) assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name), undefined);
        assert.equal(core.pfAvailable(), true);
        assert.equal(core.pfRenderAvailable(), true);
    } finally { db.close(); core.close(); }
});

test("accepted proof: combined live-row cap uses indexed metadata before decoding", (t) => {
    const { store, db } = fixture(t);
    const messages = Array.from({ length: 2048 }, (_, i): InsertOp => ({ type: "I", rid: i + 1, msgid: i === 0 ? "host-message" : `host-${i}`, after: i === 0 ? null : i, tokens: 1, typeTag: "user", bytes: "{}" }));
    store.egressAppendTurn("row-cap", messages, 0, 1);
    const blocks = Array.from({ length: 2048 }, (_, i): EgressBlockOp => ({ type: "I", blockId: `b${i}`, snapshot: block("small") }));
    store.egressBlockAppendOps("row-cap", blocks, "{}", 1);
    const atLimit = store.egressAcceptedCacheSnapshot("row-cap");
    assert.ok(atLimit);
    assert.equal(atLimit.message.view.length + atLimit.block.view.length, 4096);
    store.egressBlockAppendOps("row-cap", [{ type: "I", blockId: "one-too-many", snapshot: block("small") }], "{}", 2);
    db.prepare("UPDATE eg_block_state SET payload='{' WHERE session_id=? AND block_id=?").run("row-cap", "one-too-many");
    assert.equal(store.egressAcceptedCacheSnapshot("row-cap"), null, "over-row metadata must miss before parsing any block payload");
    assert.throws(() => egressBlockView(db, "row-cap", { fresh: true }));
    for (const query of [
        "SELECT LENGTH(CAST(bytes AS BLOB)) + LENGTH(CAST(msgid AS BLOB)) + LENGTH(CAST(type AS BLOB)) + COALESCE(LENGTH(CAST(role AS BLOB)),0) + COALESCE(LENGTH(CAST(sys_in AS BLOB)),0) AS n FROM eg_state WHERE session_id=? LIMIT ?",
        "SELECT LENGTH(CAST(payload AS BLOB)) + LENGTH(CAST(block_id AS BLOB)) AS n FROM eg_block_state WHERE session_id=? LIMIT ?",
        "SELECT op_seq, gen, flow_op_seq, kstate_json IS NULL AS kstate_null, COALESCE(LENGTH(CAST(kstate_json AS BLOB)),0) AS kstate_bytes FROM eg_block_flow WHERE session_id=? ORDER BY op_seq DESC LIMIT 1",
    ]) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(query.includes("LIMIT ?") ? ["row-cap", 4097] : ["row-cap"])) as { detail: string }[];
        assert.ok(plan.some(({ detail }) => /SEARCH.*session_id/.test(detail)));
        assert.ok(plan.every(({ detail }) => !/SCAN|TEMP B-TREE/.test(detail)));
    }
});

test("accepted proof: aggregate raw UTF-8 byte cap includes block payload and head kstate", (t) => {
    const { store, db } = fixture(t);
    const maximum = 8 * 1024 * 1024;
    const sidecar = JSON.stringify({ note: "海" });
    const emptyBytes = JSON.stringify({ id: "host-message", role: "user", text: "海" });
    const serializedBlock = JSON.stringify(block("original"));
    const overhead = Buffer.byteLength(emptyBytes) + Buffer.byteLength("host-messageuser") + Buffer.byteLength(serializedBlock) + Buffer.byteLength("b1") + Buffer.byteLength(sidecar);
    const bytes = JSON.stringify({ id: "host-message", role: "user", text: "海" + "a".repeat(maximum - overhead) });
    store.egressAppendTurn("byte-cap", [{ type: "I", rid: 1, msgid: "host-message", after: null, tokens: 1, typeTag: "user", bytes }], 0, 1);
    store.egressBlockAppendOps("byte-cap", [{ type: "I", blockId: "b1", snapshot: block("original") }], sidecar, 1);
    assert.ok(store.egressAcceptedCacheSnapshot("byte-cap"), "exactly 8 MiB of raw UTF-8 source is eligible");
    db.prepare("UPDATE eg_block_flow SET kstate_json=? WHERE session_id=?").run(JSON.stringify({ note: "海a" }), "byte-cap");
    assert.equal(store.egressAcceptedCacheSnapshot("byte-cap"), null, "one additional kstate byte pushes the combined budget over its limit");
});

test("accepted proof: oversized single block or sidecar misses before JSON parsing", (t) => {
    const { store, db } = fixture(t);
    const oversized = "{" + "海".repeat(Math.ceil((8 * 1024 * 1024) / 3));
    seedAccepted(store, "large-block");
    db.prepare("UPDATE eg_block_state SET payload=? WHERE session_id=?").run(oversized, "large-block");
    assert.equal(store.egressAcceptedCacheSnapshot("large-block"), null);
    assert.throws(() => egressBlockView(db, "large-block", { fresh: true }));
    seedAccepted(store, "large-sidecar");
    db.prepare("UPDATE eg_block_flow SET kstate_json=? WHERE session_id=?").run(oversized, "large-sidecar");
    assert.equal(store.egressAcceptedCacheSnapshot("large-sidecar"), null);
    assert.equal((db.prepare("SELECT LENGTH(CAST(kstate_json AS BLOB)) AS n FROM eg_block_flow WHERE session_id=? ORDER BY op_seq DESC LIMIT 1").get("large-sidecar") as { n: number }).n, Buffer.byteLength(oversized));
});
