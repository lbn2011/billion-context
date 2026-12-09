import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createCore, defaultConfig } from "acp-kernel";
import { loadOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { createSession } from "../src/session.ts";
import { handleAdminRoute } from "../src/server/admin.ts";
import { openBackend } from "../src/storage/backend.ts";
import { openSqliteDatabase, probeBuiltinSqlite } from "../src/storage/driver.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { BILI_TUNNEL_HEADER } from "../src/tunnel-guard.ts";

const sqlite = { skip: probeBuiltinSqlite() ? undefined : "online backup requires the node:sqlite builtin on this host" };
const sessionId = "backup-production-7561";
const payload = "durable message from the actual SessionStore";

function fixture(t: TestContext, mode = "full", enabled = true, backend = "sqlite", shadow?: UnifiedShadow) {
    const dir = mkdtempSync(join(tmpdir(), "bili-backup-production-"));
    const pins: Record<string, string | undefined> = {
        BILI_CONFIG_FILE: join(dir, "absent-config.json"),
        BILI_STORAGE_UNIFIED: mode,
        BILI_STORAGE_BACKEND: backend,
        BILI_STORAGE_JSON_WRITER: "off",
        BILI_ROLLOUT_EGRESS_PLANE: "0",
        BILI_PERSIST_ZSTD: "0",
        BILI_ENCRYPTION_KEY: undefined,
        BILI_MYSQL_DSN: undefined,
    };
    const previous = new Map(Object.keys(pins).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(pins)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    const sessions = join(dir, "sessions");
    const store = new SessionStore({ dir: sessions, enabled, debounceMs: 60_000, log: () => {}, ...(shadow ? { shadow } : {}) });
    _setStoreForTest(store);
    t.after(async () => {
        store.cancelAll();
        if (shadow) await shadow.closeAsync();
        _resetStoreForTest();
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(dir, { recursive: true, force: true });
    });
    return { dir, sessions, store };
}

async function seed(store: SessionStore): Promise<void> {
    await store.ready();
    assert.equal(store.replicasAvailable(), true);
    const session = createSession(sessionId, { protocol: "anthropic", upstreamOrigin: "http://backup.invalid" });
    session.lastMessages = [{ id: "backup-core-7561", role: "user", contentType: "text", text: payload }];
    session.lastMessagesFolded = false;
    await store.writeNow(session);
    assert.equal(store.loadSync(sessionId)?.lastMessages?.[0]?.text, payload);
}

function assertReadableSnapshot(file: string): void {
    assert.equal(existsSync(file), true);
    const { db } = openSqliteDatabase(file, "node:sqlite", { readOnly: true });
    try {
        const integrity = db.prepare("PRAGMA integrity_check").get();
        assert.ok(integrity && typeof integrity === "object" && "integrity_check" in integrity);
        assert.equal(integrity.integrity_check, "ok");
        const row = db.prepare("SELECT CAST(c.bytes AS TEXT) AS core_json FROM messages m JOIN content c ON c.hash=m.content_hash WHERE m.session_id=? AND m.msg_id=? AND m.retired_at IS NULL").get(sessionId, "backup-core-7561");
        assert.ok(row && typeof row === "object" && "core_json" in row);
        const core: unknown = JSON.parse(String(row.core_json));
        assert.ok(core && typeof core === "object" && "text" in core);
        assert.equal(core.text, payload);
    } finally {
        db.close();
    }
}

function assertSnapshot(file: string): void {
    assertReadableSnapshot(file);
    const reopened = new SessionStore({ dir: dirname(file), enabled: true, debounceMs: 60_000, log: () => {} });
    try {
        assert.equal(reopened.loadSync(sessionId)?.lastMessages?.[0]?.text, payload);
    } finally {
        reopened.cancelAll();
        reopened.closeQuietly();
    }
}

async function admin(t: TestContext, beforeResponse?: (status: number) => void): Promise<string> {
    const opts = loadOptions({ ACP_HOST: "127.0.0.1" });
    const ctx: Parameters<typeof handleAdminRoute>[2] = {
        opts,
        core: createCore(),
        config: defaultConfig(200_000),
        log: () => {},
        instanceId: "backup-production-test",
        instanceStartedAt: Date.now(),
        proxyWatchers: new Set<number>(),
        initialWatcherPid: null,
        bootReady: () => true,
    };
    const server = http.createServer((req, res) => {
        if (beforeResponse) res.once("finish", () => beforeResponse(res.statusCode));
        void handleAdminRoute(req, res, ctx).catch((error: unknown) => res.destroy(error instanceof Error ? error : new Error(String(error))));
    });
    server.listen(0, "127.0.0.1");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
}

function post(base: string, dst: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${base}/__bili/storage/backup`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ dst }),
        signal: AbortSignal.timeout(10_000),
    });
}

test("SessionStore backup remains pending while the event loop advances and restores persisted session content", sqlite, async (t) => {
    const h = fixture(t);
    await seed(h.store);
    const dst = join(h.dir, "restored", "index.db");
    const order: string[] = [];
    const pending = h.store.unifiedBackup(dst);
    setImmediate(() => order.push("loop"));
    const result = await pending.then((value) => { order.push("backup"); return value; });
    assert.deepEqual(order, ["loop", "backup"]);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.path, dst);
    assert.equal(result.bytes, readFileSync(dst).byteLength);
    assertSnapshot(dst);
    const later = createSession("source-still-writable", { protocol: "anthropic", upstreamOrigin: "http://backup.invalid" });
    later.lastMessages = [{ id: "after-backup", role: "user", contentType: "text", text: "after snapshot" }];
    await h.store.writeNow(later);
    assert.equal(h.store.loadSync(later.id)?.lastMessages?.[0]?.text, "after snapshot");
});

test("admin POST returns 200 only after a readable SessionStore snapshot exists", sqlite, async (t) => {
    const h = fixture(t);
    await seed(h.store);
    const dst = join(h.dir, "restored", "index.db");
    let completedSnapshot = false;
    let snapshotError: unknown;
    const base = await admin(t, (status) => {
        if (status === 200) {
            try { assertReadableSnapshot(dst); completedSnapshot = true; }
            catch (error: unknown) { snapshotError = error; }
        }
    });
    const response = await post(base, dst, { origin: "dsh-desktop://app" });
    assert.equal(response.status, 200);
    assert.ifError(snapshotError);
    assert.equal(completedSnapshot, true, "the real route finished after the snapshot became readable");
    const result: unknown = await response.json();
    assert.ok(result && typeof result === "object" && "ok" in result && "path" in result && "bytes" in result);
    assert.equal(result.ok, true);
    assert.equal(result.path, dst);
    assert.equal(result.bytes, readFileSync(dst).byteLength);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("admin POST preserves an existing destination and reports the awaited backup failure as 409", sqlite, async (t) => {
    const h = fixture(t);
    await seed(h.store);
    const dst = join(h.dir, "restored", "index.db");
    assert.equal((await h.store.unifiedBackup(dst)).ok, true);
    const before = readFileSync(dst);
    const base = await admin(t);
    const response = await post(base, dst);
    assert.equal(response.status, 409);
    const result: unknown = await response.json();
    assert.ok(result && typeof result === "object" && "ok" in result && "error" in result);
    assert.equal(result.ok, false);
    assert.match(String(result.error), /exists/i);
    assert.deepEqual(readFileSync(dst), before);
});

for (const [name, mode, enabled] of [["legacy", "legacy", true], ["disabled", "full", false]] as const) {
    test(`admin POST reports ${name} storage as 501 without creating a SQLite backup`, async (t) => {
        const h = fixture(t, mode, enabled);
        const dst = join(h.dir, "restored", "index.db");
        assert.deepEqual(await h.store.unifiedBackup(dst), { ok: false, error: "unavailable" });
        const response = await post(await admin(t), dst);
        assert.equal(response.status, 501);
        assert.equal(existsSync(dst), false);
        assert.equal(existsSync(join(h.sessions, "index.db")), false);
    });
}

test("available real backend without a facade-local path returns unavailable and admin 409 without fallback", sqlite, async (t) => {
    const backend = await openBackend("sqlite", ":memory:", "node:sqlite");
    const shadow = UnifiedShadow.fromBackend("full", backend);
    const h = fixture(t, "full", true, "sqlite", shadow);
    await h.store.ready();
    assert.equal(h.store.replicasAvailable(), true);
    assert.equal(shadow.dbFilePath, null);
    await backend.setKv("backup-production", "health", "ready");
    assert.equal(await backend.getKv("backup-production", "health"), "ready");
    const dst = join(h.dir, "restored", "index.db");
    assert.deepEqual(await h.store.unifiedBackup(dst), { ok: false, error: "unavailable" });
    const response = await post(await admin(t), dst);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { ok: false, error: "unavailable" });
    assert.equal(existsSync(dst), false);
    assert.equal(existsSync(join(h.sessions, "index.db")), false);
    assert.equal(await backend.getKv("backup-production", "health"), "ready");
});

test("MySQL selection without a DSN rejects readiness and creates no SQLite fallback", async (t) => {
    const h = fixture(t, "full", true, "mysql");
    await assert.rejects(h.store.ready(), /mysql selected but no DSN/);
    const dst = join(h.dir, "restored", "index.db");
    assert.deepEqual(await h.store.unifiedBackup(dst), { ok: false, error: "unavailable" });
    const response = await post(await admin(t), dst);
    assert.equal(response.status, 501);
    assert.equal(existsSync(dst), false);
    assert.equal(existsSync(join(h.sessions, "index.db")), false);
});

test("admin POST keeps desktop-origin admission, hostile-origin denial and tunnel denial", sqlite, async (t) => {
    const h = fixture(t);
    await seed(h.store);
    const base = await admin(t);
    for (const [name, headers, status] of [
        ["desktop", { origin: "dsh-app://app" }, 200],
        ["hostile-origin", { origin: "https://backup.invalid" }, 403],
        ["hostile-desktop", { origin: "dsh-desktop://evil" }, 403],
        ["tunnel", { [BILI_TUNNEL_HEADER]: "1" }, 403],
    ] as const) {
        const dst = join(h.dir, name, "index.db");
        const response = await post(base, dst, headers);
        assert.equal(response.status, status, name);
        await response.text();
        assert.equal(existsSync(dst), status === 200, name);
        assert.equal(response.headers.get("access-control-allow-origin"), null, name);
    }
});
