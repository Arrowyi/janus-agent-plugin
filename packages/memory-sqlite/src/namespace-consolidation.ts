// Lossless, idempotent consolidation of the legacy per-project `oc-*` memory
// namespaces into the single global `"default"` namespace.
//
// Contract (design C1 / QS1): before ANY mutation a `VACUUM INTO` snapshot is
// taken and verified (`PRAGMA integrity_check` plus its count_items /
// count_prefs / max_updated_at counters). The snapshot's own counters are the
// baseline: the live counters are re-read inside BEGIN IMMEDIATE and must match,
// so a writer that committed after the snapshot is detected instead of being
// mistaken for a corrupt snapshot. Lock contention during `VACUUM INTO`
// (SQLITE_BUSY/SQLITE_LOCKED) and an interleaved write each consume one of the
// three snapshot attempts; after the third unsuccessful attempt the
// consolidation aborts fail-closed — a mutation never happens without a
// verified, still-current snapshot.
//
// Rows are moved, never dropped: a session whose (namespace, host_session_id)
// would collide has its host_session_id re-keyed to `<id>#<old_namespace>`, a
// preference that loses the newest-wins resolution is renamed
// `<key>__merged_<old_namespace>`, and every moved or renamed row is logged in
// the `namespace_origin` audit table. The FTS index is rebuilt because its
// namespace column is not maintained by the experience_items UPDATE trigger.
//
// Snapshot lifetime: Migration 2's `.backup-*` snapshot is retained forever.
// Late re-consolidations write `.reconcile-*` snapshots, keep the newest three
// and cool down for 60 seconds so a flapping stale writer cannot force a
// snapshot on every store open.

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { runInTransaction, type SqliteDatabase } from "./driver.ts"
import { REINDEX_FTS_SQL } from "./schema.ts"

/** The single global user-memory namespace every client writes to. */
export const DEFAULT_MEMORY_NAMESPACE = "default"

/** Prefix of the retired per-project namespaces; the range bound is `oc.`. */
export const LEGACY_NAMESPACE_PREFIX = "oc-"

const LEGACY_NAMESPACE_UPPER_BOUND = "oc."
const SNAPSHOT_ATTEMPTS = 3
const RECONCILE_RETENTION = 3
const RECONCILE_COOLDOWN_MS = 60_000

const NAMESPACE_ORIGIN_DDL = `
CREATE TABLE IF NOT EXISTS namespace_origin (
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  old_namespace TEXT NOT NULL,
  migrated_at TEXT NOT NULL,
  PRIMARY KEY (target_kind, target_id)
);
`

// The two tables that carry a (namespace, ...) unique index, so the hot
// "is there anything left to consolidate?" probe is an index range scan on
// every store open. Every legacy writer commits a session and/or a preference,
// so either table finding a row is sufficient to trigger a full consolidation.
const RANGE_CHECK_TABLES = ["session_experiences", "user_preferences"] as const

// Namespace-carrying tables moved by a plain range UPDATE. Sessions and
// preferences own unique constraints and are handled separately.
const BULK_TABLES = ["experience_items", "claims", "evidence", "decisions", "outcomes"] as const

type Row = Record<string, unknown>

export type ConsolidationMode = "migration" | "reconcile" | "import" | "cli"

export type ConsolidationCounters = {
  readonly countItems: number
  readonly countPrefs: number
  readonly maxUpdatedAt: string | null
}

export type ConsolidationCounts = {
  readonly sessions: number
  readonly items: number
  readonly claims: number
  readonly evidence: number
  readonly decisions: number
  readonly outcomes: number
  readonly preferences: number
}

export type ConsolidationOutcome = {
  readonly consolidated: boolean
  readonly reason: "consolidated" | "no-legacy-namespaces" | "cooldown"
  readonly snapshotPath: string | null
  readonly attempts: number
  readonly counts: ConsolidationCounts
}

export type ConsolidationOptions = {
  /** File path of the open database; derived from `PRAGMA database_list` when omitted. */
  readonly dbPath?: string
  /** `migration` retains its snapshot forever; the others participate in the reconcile cooldown/retention. */
  readonly mode?: ConsolidationMode
  readonly now?: () => Date
  /**
   * Fault-injection seam for tests: runs before each `VACUUM INTO` so a test
   * can inject lock contention. Production never supplies it.
   */
  readonly beforeSnapshot?: (attempt: number) => void
  /**
   * Fault-injection seam for tests: runs after each verified snapshot and
   * before the write transaction, so a test can interleave a competing write.
   * Production never supplies it.
   */
  readonly afterSnapshot?: (attempt: number) => void
}

export class ConsolidationError extends Error {
  override readonly name = "ConsolidationError"

  constructor(
    readonly code: "SNAPSHOT_UNVERIFIED" | "CONCURRENT_WRITER",
    message: string,
  ) {
    super(`${code}: ${message}`)
  }
}

const EMPTY_COUNTS: ConsolidationCounts = {
  sessions: 0,
  items: 0,
  claims: 0,
  evidence: 0,
  decisions: 0,
  outcomes: 0,
  preferences: 0,
}

/**
 * Index-friendly range probe: does any row still live in a retired `oc-*`
 * namespace? `namespace >= 'oc-' AND namespace < 'oc.'` matches exactly the
 * `oc-` prefixed namespaces (the comparison is decided at the third byte).
 */
export function hasLegacyOcNamespaces(db: SqliteDatabase): boolean {
  for (const table of RANGE_CHECK_TABLES) {
    const row = db
      .prepare(`SELECT 1 AS present FROM ${table} WHERE namespace >= ? AND namespace < ? LIMIT 1`)
      .get(LEGACY_NAMESPACE_PREFIX, LEGACY_NAMESPACE_UPPER_BOUND)
    if (row !== null) return true
  }
  return false
}

/**
 * Create the `namespace_origin` audit table when it does not exist yet. Safe to
 * call from any consolidation entry point (and inside the write transaction).
 */
export function ensureNamespaceOrigin(db: SqliteDatabase): void {
  db.exec(NAMESPACE_ORIGIN_DDL)
}

/**
 * Consolidate every retired `oc-*` namespace into `"default"` behind a verified
 * snapshot. Returns `no-legacy-namespaces` without touching the database when
 * there is nothing to do, and `cooldown` when a late re-consolidation runs
 * inside the 60s window opened by the previous `.reconcile-*` snapshot.
 */
export function consolidateLegacyNamespaces(
  db: SqliteDatabase,
  options: ConsolidationOptions = {},
): ConsolidationOutcome {
  const mode = options.mode ?? "reconcile"
  const now = options.now ?? (() => new Date())
  const dbPath = options.dbPath ?? mainDatabasePath(db)

  if (!hasLegacyOcNamespaces(db)) return noLegacyOutcome(null, 0)

  if (mode === "reconcile") {
    const newest = newestReconcileSnapshot(dbPath)
    if (newest !== null && now().getTime() - newest.at < RECONCILE_COOLDOWN_MS) {
      return { consolidated: false, reason: "cooldown", snapshotPath: newest.path, attempts: 0, counts: EMPTY_COUNTS }
    }
  }

  const snapshotPath = snapshotPathFor(dbPath, mode, now())

  for (let attempt = 1; attempt <= SNAPSHOT_ATTEMPTS; attempt++) {
    let snapshotCounters: ConsolidationCounters
    try {
      options.beforeSnapshot?.(attempt)
      // The snapshot itself is the counter baseline: it is a consistent read
      // of the database at VACUUM time, so a write that lands after this point
      // shows up as a counter difference at the re-check below. Sampling the
      // live counters BEFORE the snapshot (the previous shape) made a
      // legitimate concurrent write look like a corrupt snapshot.
      snapshotCounters = writeVerifiedSnapshot(db, snapshotPath)
    } catch (error) {
      // A live writer can hold the database long enough for `VACUUM INTO` to
      // return SQLITE_BUSY/SQLITE_LOCKED; that consumes an attempt instead of
      // aborting a store open a later attempt can satisfy.
      if (!isLockContentionError(error)) throw error
      if (attempt < SNAPSHOT_ATTEMPTS) continue
      throw new ConsolidationError(
        "CONCURRENT_WRITER",
        `snapshot acquisition stayed locked through ${SNAPSHOT_ATTEMPTS} attempts: ${describeError(error)}`,
      )
    }
    options.afterSnapshot?.(attempt)

    let raced = false
    let outcome: ConsolidationOutcome | null = null
    runInTransaction(db, () => {
      if (!sameCounters(readCounters(db, "main"), snapshotCounters)) {
        raced = true
        return
      }
      if (!hasLegacyOcNamespaces(db)) {
        outcome = noLegacyOutcome(snapshotPath, attempt)
        return
      }
      const counts = applyConsolidation(db, now().toISOString())
      outcome = { consolidated: true, reason: "consolidated", snapshotPath, attempts: attempt, counts }
    })

    if (raced) continue
    if (outcome === null) throw new ConsolidationError("SNAPSHOT_UNVERIFIED", "consolidation produced no outcome")
    if (mode !== "migration") pruneReconcileSnapshots(dbPath)
    return outcome
  }

  throw new ConsolidationError(
    "CONCURRENT_WRITER",
    `aborted after ${SNAPSHOT_ATTEMPTS} snapshots: a concurrent writer kept interleaving with the consolidation`,
  )
}

/**
 * Late re-consolidation entry point used by `openMemoryStore` when
 * `consolidateLegacyOnOpen` is set: an old bundle or a stale client may still
 * write `oc-*` rows after Migration 2 ran, so every open re-checks the
 * index-backed range and re-consolidates behind a verified `.reconcile-*`
 * snapshot (subject to the 60s cooldown).
 */
export function consolidateLegacyOnOpen(
  db: SqliteDatabase,
  options: Omit<ConsolidationOptions, "mode"> = {},
): ConsolidationOutcome {
  return consolidateLegacyNamespaces(db, { ...options, mode: "reconcile" })
}

/** The file path of the open connection's main database ("" for in-memory). */
export function mainDatabasePath(db: SqliteDatabase): string {
  const rows = db.prepare("SELECT name, file FROM pragma_database_list").all() as Row[]
  const main = rows.find((row) => row.name === "main")
  return main === undefined ? "" : String(main.file)
}

function applyConsolidation(db: SqliteDatabase, migratedAt: string): ConsolidationCounts {
  ensureNamespaceOrigin(db)
  const sessions = moveSessionExperiences(db, migratedAt)
  const bulk = moveBulkTables(db, migratedAt)
  const preferences = resolvePreferences(db, migratedAt)
  db.exec(REINDEX_FTS_SQL)
  return { sessions, ...bulk, preferences }
}

function moveSessionExperiences(db: SqliteDatabase, migratedAt: string): number {
  const rows = db
    .prepare(
      "SELECT id, namespace, host_session_id FROM session_experiences WHERE namespace >= ? AND namespace < ? ORDER BY updated_at DESC, id DESC",
    )
    .all(LEGACY_NAMESPACE_PREFIX, LEGACY_NAMESPACE_UPPER_BOUND) as Row[]
  // `host_session_id` is the project-scoped half of UNIQUE(namespace,
  // host_session_id), so moving a row into "default" collides when the same
  // conversation was already consolidated from another project. The migrated
  // duplicate is re-keyed to `<id>#<old_namespace>`: the constraint holds by
  // construction (session ids are unique) and the old namespace stays readable
  // in namespace_origin.
  const occupied = new Set(
    (db.prepare("SELECT host_session_id FROM session_experiences WHERE namespace = ?").all(DEFAULT_MEMORY_NAMESPACE) as Row[]).map(
      (row) => String(row.host_session_id),
    ),
  )

  for (const row of rows) {
    const id = String(row.id)
    const namespace = String(row.namespace)
    const hostSessionId = String(row.host_session_id)
    if (occupied.has(hostSessionId)) {
      const rekeyed = `${id}#${namespace}`
      db.prepare("UPDATE session_experiences SET host_session_id = ? WHERE id = ?").run(rekeyed, id)
      occupied.add(rekeyed)
    } else {
      occupied.add(hostSessionId)
    }
    recordOrigin(db, "session_experiences", id, namespace, migratedAt)
  }

  db.prepare("UPDATE session_experiences SET namespace = ? WHERE namespace >= ? AND namespace < ?").run(
    DEFAULT_MEMORY_NAMESPACE,
    LEGACY_NAMESPACE_PREFIX,
    LEGACY_NAMESPACE_UPPER_BOUND,
  )
  return rows.length
}

function moveBulkTables(db: SqliteDatabase, migratedAt: string): Omit<ConsolidationCounts, "sessions" | "preferences"> {
  const moved: Record<(typeof BULK_TABLES)[number], number> = {
    experience_items: 0,
    claims: 0,
    evidence: 0,
    decisions: 0,
    outcomes: 0,
  }
  for (const table of BULK_TABLES) {
    // Count explicitly: the driver's `changes` includes trigger side effects
    // (the FTS maintenance triggers), so it is not the number of moved rows.
    const counted = db
      .prepare(`SELECT count(*) AS c FROM ${table} WHERE namespace >= ? AND namespace < ?`)
      .get(LEGACY_NAMESPACE_PREFIX, LEGACY_NAMESPACE_UPPER_BOUND) as { c: number }
    db.prepare(
      `INSERT OR REPLACE INTO namespace_origin (target_kind, target_id, old_namespace, migrated_at)
       SELECT ?, id, namespace, ? FROM ${table} WHERE namespace >= ? AND namespace < ?`,
    ).run(table, migratedAt, LEGACY_NAMESPACE_PREFIX, LEGACY_NAMESPACE_UPPER_BOUND)
    db.prepare(`UPDATE ${table} SET namespace = ? WHERE namespace >= ? AND namespace < ?`).run(
      DEFAULT_MEMORY_NAMESPACE,
      LEGACY_NAMESPACE_PREFIX,
      LEGACY_NAMESPACE_UPPER_BOUND,
    )
    moved[table] = Number(counted.c)
  }
  return {
    items: moved.experience_items,
    claims: moved.claims,
    evidence: moved.evidence,
    decisions: moved.decisions,
    outcomes: moved.outcomes,
  }
}

type PreferenceRow = {
  readonly id: string
  readonly namespace: string
  readonly key: string
  readonly status: string
  readonly updatedAt: string
}

function resolvePreferences(db: SqliteDatabase, migratedAt: string): number {
  const rows = db
    .prepare(
      "SELECT id, namespace, key, status, updated_at FROM user_preferences WHERE namespace = ? OR (namespace >= ? AND namespace < ?)",
    )
    .all(DEFAULT_MEMORY_NAMESPACE, LEGACY_NAMESPACE_PREFIX, LEGACY_NAMESPACE_UPPER_BOUND) as Row[]
  const preferences: PreferenceRow[] = rows.map((row) => ({
    id: String(row.id),
    namespace: String(row.namespace),
    key: String(row.key),
    status: String(row.status),
    updatedAt: String(row.updated_at),
  }))

  const groups = new Map<string, PreferenceRow[]>()
  for (const preference of preferences) {
    const group = groups.get(preference.key)
    if (group === undefined) groups.set(preference.key, [preference])
    else group.push(preference)
  }

  // Keys that already belong to a group with no legacy row survive untouched;
  // a renamed duplicate must never overwrite one of them.
  const reserved = new Set<string>()
  for (const [key, group] of groups) {
    if (!group.some((row) => isLegacyNamespace(row.namespace))) reserved.add(key)
  }

  let moved = 0
  for (const [key, group] of groups) {
    const legacyRows = group.filter((row) => isLegacyNamespace(row.namespace))
    if (legacyRows.length === 0) continue
    const ranked = [...group].sort(comparePreference)
    const winner = ranked[0]
    if (winner === undefined) continue
    reserved.add(winner.key)
    for (const loser of ranked.slice(1)) {
      const renamed = uniquePreferenceKey(key, loser.namespace, reserved)
      reserved.add(renamed)
      db.prepare("UPDATE user_preferences SET key = ? WHERE id = ?").run(renamed, loser.id)
      // A legacy loser is recorded with the legacy rows below; only a
      // pre-existing default row that lost the resolution is logged here.
      if (!isLegacyNamespace(loser.namespace)) recordOrigin(db, "user_preferences", loser.id, loser.namespace, migratedAt)
    }
    for (const legacyRow of legacyRows) recordOrigin(db, "user_preferences", legacyRow.id, legacyRow.namespace, migratedAt)
    moved += legacyRows.length
  }

  db.prepare("UPDATE user_preferences SET namespace = ? WHERE namespace >= ? AND namespace < ?").run(
    DEFAULT_MEMORY_NAMESPACE,
    LEGACY_NAMESPACE_PREFIX,
    LEGACY_NAMESPACE_UPPER_BOUND,
  )
  return moved
}

/**
 * Newest `updated_at` wins; an active row outranks a retired one; the id is the
 * final tie-break so a re-run resolves identically.
 */
function comparePreference(a: PreferenceRow, b: PreferenceRow): number {
  const byUpdatedAt = compareStrings(b.updatedAt, a.updatedAt)
  if (byUpdatedAt !== 0) return byUpdatedAt
  const byStatus = (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1)
  if (byStatus !== 0) return byStatus
  return compareStrings(b.id, a.id)
}

function uniquePreferenceKey(key: string, oldNamespace: string, reserved: ReadonlySet<string>): string {
  const base = `${key}__merged_${oldNamespace}`
  if (!reserved.has(base)) return base
  let suffix = 2
  while (reserved.has(`${base}__${suffix}`)) suffix++
  return `${base}__${suffix}`
}

function recordOrigin(db: SqliteDatabase, targetKind: string, targetId: string, oldNamespace: string, migratedAt: string): void {
  db.prepare(
    "INSERT OR REPLACE INTO namespace_origin (target_kind, target_id, old_namespace, migrated_at) VALUES (?, ?, ?, ?)",
  ).run(targetKind, targetId, oldNamespace, migratedAt)
}

function isLegacyNamespace(namespace: string): boolean {
  return namespace >= LEGACY_NAMESPACE_PREFIX && namespace < LEGACY_NAMESPACE_UPPER_BOUND
}

function compareStrings(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function readCounters(db: SqliteDatabase, schema: "main" | "snapverify"): ConsolidationCounters {
  const prefix = schema === "main" ? "" : `${schema}.`
  const row = db
    .prepare(
      `SELECT
         (SELECT count(*) FROM ${prefix}experience_items) AS count_items,
         (SELECT count(*) FROM ${prefix}user_preferences) AS count_prefs,
         (SELECT max(u) FROM (
            SELECT updated_at AS u FROM ${prefix}experience_items
            UNION ALL SELECT updated_at AS u FROM ${prefix}user_preferences
          )) AS max_updated_at`,
    )
    .get() as Row | null
  return {
    countItems: row === null ? 0 : Number(row.count_items),
    countPrefs: row === null ? 0 : Number(row.count_prefs),
    maxUpdatedAt: row === null || row.max_updated_at === null ? null : String(row.max_updated_at),
  }
}

function sameCounters(left: ConsolidationCounters, right: ConsolidationCounters): boolean {
  return (
    left.countItems === right.countItems &&
    left.countPrefs === right.countPrefs &&
    left.maxUpdatedAt === right.maxUpdatedAt
  )
}

function writeVerifiedSnapshot(db: SqliteDatabase, snapshotPath: string): ConsolidationCounters {
  if (existsSync(snapshotPath)) unlinkSync(snapshotPath)
  mkdirSync(dirname(snapshotPath), { recursive: true })
  db.exec(`VACUUM INTO '${escapeSqlLiteral(snapshotPath)}'`)

  db.exec(`ATTACH DATABASE '${escapeSqlLiteral(snapshotPath)}' AS snapverify`)
  try {
    const integrity = db.prepare("PRAGMA snapverify.integrity_check").get() as Row | null
    const ok = integrity !== null && String(Object.values(integrity)[0]) === "ok"
    if (!ok) {
      // A corrupt snapshot is not a transient race: retrying cannot repair it.
      throw new ConsolidationError("SNAPSHOT_UNVERIFIED", `snapshot ${basename(snapshotPath)} failed integrity_check`)
    }
    return readCounters(db, "snapverify")
  } finally {
    db.exec("DETACH DATABASE snapverify")
  }
}

/**
 * SQLite reports snapshot lock contention as SQLITE_BUSY / SQLITE_LOCKED
 * ("database is locked" on both drivers). The narrow detector lives here
 * because `driver.ts` keeps its own private copy and is outside this change's
 * confirmed paths.
 */
function isLockContentionError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))) return true
  return typeof message === "string" && /database (is|table is) locked/i.test(message)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function noLegacyOutcome(snapshotPath: string | null, attempts: number): ConsolidationOutcome {
  return { consolidated: false, reason: "no-legacy-namespaces", snapshotPath, attempts, counts: EMPTY_COUNTS }
}

function snapshotPathFor(dbPath: string, mode: ConsolidationMode, now: Date): string {
  const directory = isFileDatabase(dbPath) ? dirname(dbPath) : tmpdir()
  const base = isFileDatabase(dbPath) ? basename(dbPath) : "janus-memory"
  const uniquifier = `${process.pid.toString(36)}${randomUUID().slice(0, 8)}`
  if (mode === "migration") {
    const stamp = now.toISOString().replace(/[:.]/g, "-")
    return join(directory, `${base}.backup-${stamp}-${uniquifier}`)
  }
  return join(directory, `${base}.reconcile-${String(now.getTime()).padStart(13, "0")}-${uniquifier}`)
}

function newestReconcileSnapshot(dbPath: string): { readonly path: string; readonly at: number } | null {
  if (!isFileDatabase(dbPath)) return null
  const directory = dirname(dbPath)
  const prefix = `${basename(dbPath)}.reconcile-`
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return null
  }
  let newest: { path: string; at: number } | null = null
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue
    const match = /^(\d{13})-/.exec(entry.slice(prefix.length))
    if (match === null) continue
    const at = Number.parseInt(match[1] ?? "", 10)
    if (!Number.isFinite(at)) continue
    if (newest === null || at > newest.at) newest = { path: join(directory, entry), at }
  }
  return newest
}

function pruneReconcileSnapshots(dbPath: string): void {
  if (!isFileDatabase(dbPath)) return
  const directory = dirname(dbPath)
  const prefix = `${basename(dbPath)}.reconcile-`
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return
  }
  const snapshots = entries.filter((entry) => entry.startsWith(prefix)).sort()
  for (const stale of snapshots.slice(0, Math.max(0, snapshots.length - RECONCILE_RETENTION))) {
    const path = join(directory, stale)
    try {
      if (statSync(path).isFile()) unlinkSync(path)
    } catch {
      // A concurrent open may have pruned the same snapshot first.
    }
  }
}

function isFileDatabase(dbPath: string): boolean {
  return dbPath.length > 0 && dbPath !== ":memory:"
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''")
}
