import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises"
import { exists } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSqliteDriver } from "./driver.ts"
import { runMigrations } from "./migrations.ts"
import { SCHEMA_DDL } from "./schema.ts"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "consultation-migration-"))
  directories.push(dir)
  return dir
}

describe("runMigrations", () => {
  test("creates a .backup-<timestamp> copy before applying migrations", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    db.exec("CREATE TABLE preexisting (x INTEGER)")
    db.exec("INSERT INTO preexisting VALUES (1)")
    db.close()
    const beforeContent = await readFile(dbPath)
    // when — reopen and run migrations
    const db2 = new Driver(dbPath)
    const now = "2026-08-16T12-00-00-000Z"
    const backupPath = `${dbPath}.backup-${now}`
    runMigrations(db2, { dbPath, backupPath, now: () => now })
    db2.close()
    // then — backup exists and matches the pre-migration content
    expect(await exists(backupPath)).toBe(true)
    const backupContent = await readFile(backupPath)
    expect(backupContent.equals(beforeContent)).toBe(true)
  })

  test("records every applied version in schema_migrations", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    // when
    runMigrations(db, { dbPath, backupPath: `${dbPath}.backup-init`, now: () => "2026-08-16T00-00-00-000Z" })
    // then
    const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]
    expect(rows.map((row) => row.version)).toEqual([1, 2])
    db.close()
  })

  test("a failing migration leaves the connection's database unchanged and keeps no partial state", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const backupPath = `${dbPath}.backup-fail`
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    db.exec("CREATE TABLE preexisting (x INTEGER)")
    db.exec("INSERT INTO preexisting VALUES (1)")
    const failing = [{ version: 1, sql: "CREATE TABLE half_applied (x INTEGER); INSERT INTO missing_table VALUES (1);" }]
    // when
    const attempt = (): void => runMigrations(db, { dbPath, backupPath, migrations: failing })
    // then — the same connection sees neither the partial DDL nor a recorded version
    expect(attempt).toThrow()
    const partial = db.prepare("SELECT name FROM sqlite_master WHERE name = 'half_applied'").get()
    expect(partial).toBeNull()
    const preserved = db.prepare("SELECT x FROM preexisting").get() as { x: number } | null
    expect(preserved?.x).toBe(1)
    expect(await exists(backupPath)).toBe(false)
    db.close()
  })

  test("is idempotent: running twice does not re-apply or error", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    runMigrations(db, { dbPath, backupPath: `${dbPath}.backup-1`, now: () => "2026-08-16T00-00-00-000Z" })
    // when
    runMigrations(db, { dbPath, backupPath: `${dbPath}.backup-2`, now: () => "2026-08-16T00-00-01-000Z" })
    const count = db.prepare("SELECT count(*) AS c FROM schema_migrations").get() as { c: number }
    // then
    expect(count.c).toBe(2)
    db.close()
  })
})

describe("procedural migrations", () => {
  test("run outside the declarative transaction and record their own version", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    const order: string[] = []
    const migrations = [
      { version: 1, sql: `${SCHEMA_DDL}\nCREATE TABLE step (x INTEGER);` },
      {
        version: 2,
        run: (conn: { prepare(sql: string): { run(...params: unknown[]): unknown } }): void => {
          order.push("run")
          conn.prepare("INSERT INTO step VALUES (?)").run(7)
        },
      },
    ]
    // when
    runMigrations(db, { dbPath, backupPath: `${dbPath}.backup-proc`, migrations })
    // then
    const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]
    const step = db.prepare("SELECT x FROM step").get() as { x: number }
    expect(rows.map((row) => row.version)).toEqual([1, 2])
    expect(step.x).toBe(7)
    expect(order).toEqual(["run"])
    db.close()
  })

  test("leave the version unrecorded when they throw, so the next open retries", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    const failing = [
      { version: 1, sql: `${SCHEMA_DDL}\nCREATE TABLE step (x INTEGER);` },
      { version: 2, run: (): void => { throw new Error("boom") } },
    ]
    // when
    expect(() => runMigrations(db, { dbPath, backupPath: `${dbPath}.backup-proc`, migrations: failing })).toThrow("boom")
    // then
    const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]
    expect(rows.map((row) => row.version)).toEqual([1])
    db.close()
  })

  test("reject a migration that declares both sql and run", async () => {
    // given
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const db = new Driver(dbPath)
    // when
    const attempt = (): void => {
      runMigrations(db, {
        dbPath,
        backupPath: `${dbPath}.backup-bad`,
        migrations: [{ version: 1, sql: "SELECT 1", run: () => {} }],
      })
    }
    // then
    expect(attempt).toThrow("exactly one of sql/run")
    db.close()
  })
})

describe("migration 2 — legacy namespace consolidation", () => {
  test("consolidates oc-* rows on upgrade and keeps the pre-consolidation snapshot forever", async () => {
    // given: a database at schema version 1 with legacy per-project rows
    const dir = await tempDir()
    const dbPath = join(dir, "memory.sqlite3")
    const Driver = await loadSqliteDriver()
    const seeded = new Driver(dbPath)
    runMigrations(seeded, {
      dbPath,
      backupPath: `${dbPath}.backup-v1`,
      now: () => "2026-08-16T00-00-00-000Z",
      migrations: [{ version: 1, sql: SCHEMA_DDL }],
    })
    insertLegacyRows(seeded, "oc-legacy000001")
    seeded.close()

    // when
    const upgraded = new Driver(dbPath)
    runMigrations(upgraded, { dbPath, backupPath: `${dbPath}.backup-v2`, now: () => "2026-08-16T00-00-05-000Z" })

    // then — every legacy row moved into "default"
    const namespaces = upgraded.prepare("SELECT DISTINCT namespace FROM session_experiences").all() as { namespace: string }[]
    expect(namespaces.map((row) => row.namespace)).toEqual(["default"])
    const legacyLeft = upgraded.prepare("SELECT count(*) AS c FROM experience_items WHERE namespace LIKE 'oc-%'").get() as { c: number }
    expect(legacyLeft.c).toBe(0)

    // and the retained .backup snapshot holds the pre-consolidation content
    const snapshots = (await readdir(dir)).filter((name) => name.includes(".backup-") && !name.endsWith(".backup-v1") && !name.endsWith(".backup-v2"))
    expect(snapshots).toHaveLength(1)
    const snapshot = new Driver(join(dir, snapshots[0] ?? ""))
    const snapshotNamespaces = snapshot.prepare("SELECT DISTINCT namespace FROM session_experiences").all() as { namespace: string }[]
    expect(snapshotNamespaces.map((row) => row.namespace)).toEqual(["oc-legacy000001"])
    expect(snapshot.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
    snapshot.close()
    upgraded.close()
  })
})

function insertLegacyRows(db: { prepare(sql: string): { run(...params: unknown[]): unknown } }, namespace: string): void {
  const now = "2026-08-16T00:00:00.000Z"
  db.prepare("INSERT INTO session_experiences (id, namespace, host_session_id, title, status, preview_token, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)").run("s-legacy", namespace, "host-legacy", "Legacy", "token", now, now)
  db.prepare("INSERT INTO experience_items (id, session_experience_id, namespace, topic_key, title, one_line_summary, applicability, status, sensitive_fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '{}', 'active', '[]', ?, ?)").run("i-legacy", "s-legacy", namespace, "topic", "Legacy item", "Legacy summary", now, now)
  db.prepare("INSERT INTO user_preferences (id, namespace, key, value, sensitive, status, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 'active', ?, ?)").run("p-legacy", namespace, "tone", "direct", now, now)
}
