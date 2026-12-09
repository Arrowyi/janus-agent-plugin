// Schema migrations. Several processes may open the same database at once, so
// pending migrations are checked again inside a BEGIN IMMEDIATE transaction:
// the first process applies them, the others wait on busy_timeout and then find
// nothing left to do. Declarative migrations run in one transaction (SQLite DDL
// is transactional) and a byte copy of the db file is taken before applying and
// removed again when the migration fails.
//
// A `run` migration is procedural and owns its own transaction boundary, which
// the namespace consolidation needs: it must VACUUM INTO a snapshot (impossible
// inside a transaction), verify it, then re-check its counters inside
// BEGIN IMMEDIATE. It records its own version, and it is re-runnable by design,
// so a crash between the work and the version row costs nothing on the next
// open. Migration 2's `.backup-*` snapshot is retained permanently.

import { copyFileSync, existsSync, unlinkSync } from "node:fs"
import { runInTransaction, type SqliteDatabase } from "./driver.ts"
import { SCHEMA_DDL } from "./schema.ts"
import { consolidateLegacyNamespaces, ensureNamespaceOrigin, hasLegacyOcNamespaces } from "./namespace-consolidation.ts"

export type Migration = {
  readonly version: number
  readonly sql?: string
  readonly run?: (db: SqliteDatabase) => void
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: SCHEMA_DDL },
  { version: 2, run: consolidateLegacyNamespacesMigration },
]

function consolidateLegacyNamespacesMigration(db: SqliteDatabase): void {
  ensureNamespaceOrigin(db)
  if (hasLegacyOcNamespaces(db)) consolidateLegacyNamespaces(db, { mode: "migration" })
}

export type MigrationOptions = {
  readonly dbPath: string
  readonly backupPath: string
  readonly now?: () => string
  readonly migrations?: readonly Migration[]
}

export function runMigrations(db: SqliteDatabase, options: MigrationOptions): void {
  const now = options.now ?? (() => new Date().toISOString())
  const migrations = options.migrations ?? MIGRATIONS
  assertMigrationShapes(migrations)
  db.exec("PRAGMA foreign_keys=ON")
  if (pendingMigrations(db, migrations).length === 0) return

  const dbPath = options.dbPath
  const isMemory = dbPath === ":memory:" || dbPath.length === 0
  if (!isMemory) db.exec("PRAGMA wal_checkpoint(TRUNCATE)")

  const declarative = pendingMigrations(db, migrations).filter((migration) => migration.sql !== undefined)
  if (declarative.length > 0) {
    applyDeclarativeMigrations(db, declarative, options, now, isMemory)
  }

  for (const migration of pendingMigrations(db, migrations)) {
    if (migration.run === undefined) continue
    migration.run(db)
    db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, now())
  }
}

function applyDeclarativeMigrations(
  db: SqliteDatabase,
  declarative: readonly Migration[],
  options: MigrationOptions,
  now: () => string,
  isMemory: boolean,
): void {
  const dbPath = options.dbPath
  let backupTaken = false
  try {
    runInTransaction(db, () => {
      const pending = pendingMigrations(db, declarative)
      if (pending.length === 0) return
      if (!isMemory && existsSync(dbPath)) {
        copyFileSync(dbPath, options.backupPath)
        backupTaken = true
      }
      for (const migration of pending) {
        if (migration.sql === undefined) continue
        db.exec(migration.sql)
        db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, now())
      }
    })
  } catch (error) {
    if (backupTaken && existsSync(options.backupPath)) unlinkSync(options.backupPath)
    throw error
  }
}

function assertMigrationShapes(migrations: readonly Migration[]): void {
  for (const migration of migrations) {
    if ((migration.sql === undefined) === (migration.run === undefined)) {
      throw new Error(`migration ${migration.version} must define exactly one of sql/run`)
    }
  }
}

function pendingMigrations(db: SqliteDatabase, migrations: readonly Migration[]): readonly Migration[] {
  const applied = appliedVersions(db)
  return migrations.filter((migration) => !applied.has(migration.version))
}

function appliedVersions(db: SqliteDatabase): Set<number> {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()
  if (table === null) return new Set()
  const rows = db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]
  return new Set(rows.map((row) => row.version))
}
