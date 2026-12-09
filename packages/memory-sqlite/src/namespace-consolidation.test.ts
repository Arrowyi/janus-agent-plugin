import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSqliteDriver, type SqliteDatabase } from "./driver.ts"
import { openMemoryStore, type OpenedMemoryStore } from "./index.ts"
import { consolidateLegacyNamespaces, hasLegacyOcNamespaces } from "./namespace-consolidation.ts"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "janus-consolidation-"))
  directories.push(dir)
  return dir
}

async function openStore(dir: string, overrides: { consolidateLegacyOnOpen?: boolean; now?: () => string } = {}): Promise<OpenedMemoryStore> {
  return openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null, ...overrides })
}

type Fixture = {
  readonly sessionId: string
  readonly namespace: string
  readonly hostSessionId: string
  readonly updatedAt: string
  readonly summaryWord: string
}

function seedSession(db: SqliteDatabase, fixture: Fixture): { itemId: string; claimId: string; decisionId: string } {
  const { sessionId, namespace, hostSessionId, updatedAt, summaryWord } = fixture
  const itemId = `item-${sessionId}`
  const claimId = `claim-${sessionId}`
  const decisionId = `decision-${sessionId}`
  db.prepare("INSERT INTO session_experiences (id, namespace, host_session_id, title, status, preview_token, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)").run(sessionId, namespace, hostSessionId, `Session ${sessionId}`, `token-${sessionId}`, updatedAt, updatedAt)
  db.prepare("INSERT INTO experience_items (id, session_experience_id, namespace, topic_key, title, one_line_summary, applicability, status, sensitive_fields, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '{}', 'active', '[]', ?, ?)").run(itemId, sessionId, namespace, `topic-${sessionId}`, `Item ${sessionId}`, `Recall ${summaryWord}`, updatedAt, updatedAt)
  db.prepare("INSERT INTO claims (id, item_id, namespace, claim_type, text, applicability, status, confidence, created_at) VALUES (?, ?, ?, 'verifiable_fact', ?, '{}', 'active', 'medium', ?)").run(claimId, itemId, namespace, `Claim for ${summaryWord}`, updatedAt)
  db.prepare("INSERT INTO evidence (id, item_id, namespace, source_json, excerpt, fingerprint, grade, independence_chain_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 'high', ?, ?)").run(`evidence-${sessionId}`, itemId, namespace, JSON.stringify({ title: "Source" }), "excerpt", `fp-${sessionId}`, `chain-${sessionId}`, updatedAt)
  db.prepare("INSERT INTO decisions (id, item_id, namespace, conclusion, assumptions, preferences_used, confidence, stability, change_conditions, pending_outcome, status, created_at) VALUES (?, ?, ?, ?, '[]', '[]', 'medium', 'stable', '[]', 0, 'active', ?)").run(decisionId, itemId, namespace, `Conclusion for ${summaryWord}`, updatedAt)
  db.prepare("INSERT INTO outcomes (id, item_id, namespace, decision_id, outcome_type, note, confirmed_at, created_at) VALUES (?, ?, ?, ?, 'satisfied', 'ok', ?, ?)").run(`outcome-${sessionId}`, itemId, namespace, decisionId, updatedAt, updatedAt)
  return { itemId, claimId, decisionId }
}

function seedPreference(db: SqliteDatabase, id: string, namespace: string, key: string, value: string, updatedAt: string, status = "active"): void {
  db.prepare("INSERT INTO user_preferences (id, namespace, key, value, sensitive, status, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)").run(id, namespace, key, value, status, updatedAt, updatedAt)
}

function legacyCounts(db: SqliteDatabase): Record<string, number> {
  const tables = ["session_experiences", "experience_items", "claims", "evidence", "decisions", "outcomes", "user_preferences"]
  return Object.fromEntries(
    tables.map((table) => [
      table,
      Number((db.prepare(`SELECT count(*) AS c FROM ${table} WHERE namespace >= 'oc-' AND namespace < 'oc.'`).get() as { c: number }).c),
    ]),
  )
}

async function reconcileSnapshots(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.includes(".reconcile-"))
}

/**
 * Produce a genuine driver SQLITE_BUSY: a second connection holds the write
 * lock and the store connection has no busy wait, so its BEGIN IMMEDIATE is
 * rejected by SQLite itself.
 */
async function captureBusyError(dir: string, store: OpenedMemoryStore): Promise<unknown> {
  const Driver = await loadSqliteDriver()
  const blocker = new Driver(join(dir, "memory.sqlite3"))
  let captured: unknown = null
  try {
    blocker.exec("PRAGMA busy_timeout=0")
    blocker.exec("BEGIN IMMEDIATE")
    store.db.exec("PRAGMA busy_timeout=0")
    try {
      store.db.exec("BEGIN IMMEDIATE")
      store.db.exec("ROLLBACK")
    } catch (error) {
      captured = error
    }
  } finally {
    blocker.exec("ROLLBACK")
    blocker.close()
    store.db.exec("PRAGMA busy_timeout=5000")
  }
  if (captured === null) throw new Error("expected the driver to report lock contention")
  return captured
}

describe("hasLegacyOcNamespaces", () => {
  test("matches exactly the oc- prefixed namespaces", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    // then
    expect(hasLegacyOcNamespaces(store.db)).toBe(false)
    seedSession(store.db, { sessionId: "s1", namespace: "oc-", hostSessionId: "h", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "tea" })
    expect(hasLegacyOcNamespaces(store.db)).toBe(true)
    // boundary neighbours are not legacy namespaces
    seedSession(store.db, { sessionId: "s2", namespace: "ocx", hostSessionId: "h2", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "tea" })
    seedSession(store.db, { sessionId: "s3", namespace: "oc.legacy", hostSessionId: "h3", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "tea" })
    await store.close()
  })
})

describe("consolidateLegacyNamespaces", () => {
  test("moves all 7 namespace-carrying tables into default without data loss and rebuilds FTS", async () => {
    // given — a default session that collides on host_session_id, two legacy
    // namespaces, a legacy-only preference collision, and untouched neighbours
    const dir = await tempDir()
    const store = await openStore(dir)
    const db = store.db
    seedSession(db, { sessionId: "s-default", namespace: "default", hostSessionId: "host-shared", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const legacyA = seedSession(db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-shared", updatedAt: "2026-08-16T01:00:00.000Z", summaryWord: "orchid" })
    const legacyB = seedSession(db, { sessionId: "s-b", namespace: "oc-bbbbbbbbbbbb", hostSessionId: "host-b", updatedAt: "2026-08-16T02:00:00.000Z", summaryWord: "sequoia" })
    seedSession(db, { sessionId: "s-foreign", namespace: "personal", hostSessionId: "host-f", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "foreign" })
    seedSession(db, { sessionId: "s-boundary-a", namespace: "ocx", hostSessionId: "host-x", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "foreign" })
    seedSession(db, { sessionId: "s-boundary-b", namespace: "oc.legacy", hostSessionId: "host-y", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "foreign" })
    seedPreference(db, "p-old", "oc-aaaaaaaaaaaa", "tone", "formal", "2026-08-15T00:00:00.000Z")
    seedPreference(db, "p-new", "oc-bbbbbbbbbbbb", "tone", "direct", "2026-08-16T00:00:00.000Z")
    seedPreference(db, "p-keep", "personal", "language", "zh", "2026-08-16T00:00:00.000Z")

    // when
    const outcome = consolidateLegacyNamespaces(db, { mode: "cli", now: () => new Date("2026-08-17T00:00:00.000Z") })

    // then — everything moved, nothing left behind
    expect(outcome.consolidated).toBe(true)
    expect(outcome.counts).toEqual({ sessions: 2, items: 2, claims: 2, evidence: 2, decisions: 2, outcomes: 2, preferences: 2 })
    expect(legacyCounts(db)).toEqual({
      session_experiences: 0,
      experience_items: 0,
      claims: 0,
      evidence: 0,
      decisions: 0,
      outcomes: 0,
      user_preferences: 0,
    })
    expect(hasLegacyOcNamespaces(db)).toBe(false)

    // colliding session re-keyed on host_session_id, ids and children untouched
    const sessions = db.prepare("SELECT id, namespace, host_session_id FROM session_experiences ORDER BY id").all() as { id: string; namespace: string; host_session_id: string }[]
    expect(sessions).toEqual([
      { id: "s-a", namespace: "default", host_session_id: "s-a#oc-aaaaaaaaaaaa" },
      { id: "s-b", namespace: "default", host_session_id: "host-b" },
      { id: "s-boundary-a", namespace: "ocx", host_session_id: "host-x" },
      { id: "s-boundary-b", namespace: "oc.legacy", host_session_id: "host-y" },
      { id: "s-default", namespace: "default", host_session_id: "host-shared" },
      { id: "s-foreign", namespace: "personal", host_session_id: "host-f" },
    ])
    const repointed = db.prepare("SELECT session_experience_id FROM experience_items WHERE id = ?").get(legacyA.itemId) as { session_experience_id: string }
    expect(repointed.session_experience_id).toBe("s-a")
    expect((db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length).toBe(0)

    // newest preference wins; the older duplicate is retired, not dropped
    const preferences = db.prepare("SELECT id, namespace, key, value FROM user_preferences ORDER BY id").all() as { id: string; namespace: string; key: string; value: string }[]
    expect(preferences).toEqual([
      { id: "p-keep", namespace: "personal", key: "language", value: "zh" },
      { id: "p-new", namespace: "default", key: "tone", value: "direct" },
      { id: "p-old", namespace: "default", key: "tone__merged_oc-aaaaaaaaaaaa", value: "formal" },
    ])

    // provenance audit rows for every moved row
    const origins = db.prepare("SELECT target_kind, count(*) AS c FROM namespace_origin GROUP BY target_kind ORDER BY target_kind").all() as { target_kind: string; c: number }[]
    expect(origins).toEqual([
      { target_kind: "claims", c: 2 },
      { target_kind: "decisions", c: 2 },
      { target_kind: "evidence", c: 2 },
      { target_kind: "experience_items", c: 2 },
      { target_kind: "outcomes", c: 2 },
      { target_kind: "session_experiences", c: 2 },
      { target_kind: "user_preferences", c: 2 },
    ])
    const rekeyedOrigin = db.prepare("SELECT old_namespace FROM namespace_origin WHERE target_kind = ? AND target_id = ?").get("session_experiences", "s-a") as { old_namespace: string }
    expect(rekeyedOrigin.old_namespace).toBe("oc-aaaaaaaaaaaa")

    // FTS carries the new namespace (the UPDATE trigger does not touch it)
    const fts = db.prepare("SELECT namespace FROM memory_fts WHERE item_id = ?").get(legacyA.itemId) as { namespace: string }
    expect(fts.namespace).toBe("default")
    const recalled = await store.recall({ namespace: "default", text: "orchid", tier: "standard" })
    expect(recalled.candidates.map((candidate) => candidate.title)).toContain("Item s-a")
    const recalledB = await store.recall({ namespace: "default", text: "sequoia", tier: "standard" })
    expect(recalledB.candidates.map((candidate) => candidate.title)).toContain("Item s-b")

    // non-oc-* namespaces untouched, including the range-boundary neighbours
    expect((db.prepare("SELECT count(*) AS c FROM experience_items WHERE namespace = 'personal'").get() as { c: number }).c).toBe(1)
    expect((db.prepare("SELECT count(*) AS c FROM user_preferences WHERE namespace = 'personal'").get() as { c: number }).c).toBe(1)
    for (const boundary of ["ocx", "oc.legacy"]) {
      expect((db.prepare("SELECT count(*) AS c FROM experience_items WHERE namespace = ?").get(boundary) as { c: number }).c).toBe(1)
      expect((db.prepare("SELECT count(*) AS c FROM claims WHERE namespace = ?").get(boundary) as { c: number }).c).toBe(1)
    }
    await store.close()
  })

  test("writes a verified snapshot that still holds the pre-consolidation rows", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })

    // when
    const outcome = consolidateLegacyNamespaces(store.db, { mode: "cli", now: () => new Date("2026-08-17T00:00:00.000Z") })

    // then
    expect(outcome.snapshotPath).not.toBeNull()
    const snapshots = await reconcileSnapshots(dir)
    expect(snapshots).toHaveLength(1)
    const Driver = await loadSqliteDriver()
    const snapshot = new Driver(outcome.snapshotPath ?? "")
    expect(snapshot.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
    const namespaced = snapshot.prepare("SELECT DISTINCT namespace FROM session_experiences").all() as { namespace: string }[]
    expect(namespaced.map((row) => row.namespace)).toEqual(["oc-aaaaaaaaaaaa"])
    const snapshotPrefs = snapshot.prepare("SELECT count(*) AS c FROM namespace_origin").get() as { c: number }
    expect(snapshotPrefs.c).toBe(0)
    snapshot.close()
    await store.close()
  })

  test("retries when a real second connection commits between the snapshot and the re-check", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-default", namespace: "default", hostSessionId: "host-shared", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const Driver = await loadSqliteDriver()
    const writer = new Driver(join(dir, "memory.sqlite3"))
    const attempts: number[] = []

    // when — a genuinely separate connection commits on every attempt except the last
    const outcome = consolidateLegacyNamespaces(store.db, {
      mode: "cli",
      now: () => new Date("2026-08-17T00:00:00.000Z"),
      afterSnapshot: (attempt) => {
        attempts.push(attempt)
        if (attempt === 1) {
          writer
            .prepare("INSERT INTO experience_items (id, session_experience_id, namespace, topic_key, title, one_line_summary, applicability, status, sensitive_fields, created_at, updated_at) VALUES ('late-item', 's-default', 'default', 'late', 'Late', 'Late write', '{}', 'active', '[]', '2026-08-17T00:00:00.000Z', '2026-08-17T00:00:00.000Z')")
            .run()
        }
      },
    })

    // then — the stale snapshot was rejected by the in-transaction counter check
    // and the retry consolidated; the concurrent write survived
    expect(attempts).toEqual([1, 2])
    expect(outcome.attempts).toBe(2)
    expect(outcome.consolidated).toBe(true)
    expect(hasLegacyOcNamespaces(store.db)).toBe(false)
    expect((store.db.prepare("SELECT count(*) AS c FROM experience_items WHERE namespace = 'default'").get() as { c: number }).c).toBe(3)
    expect((store.db.prepare("SELECT count(*) AS c FROM experience_items WHERE id = 'late-item'").get() as { c: number }).c).toBe(1)
    writer.close()
    await store.close()
  })

  test("absorbs a write that lands immediately before snapshot acquisition", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-default", namespace: "default", hostSessionId: "host-shared", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const Driver = await loadSqliteDriver()
    const writer = new Driver(join(dir, "memory.sqlite3"))
    const attempts: number[] = []

    // when — a real writer commits before the snapshot exists, so the snapshot
    // legitimately carries its row; that is not an unverified snapshot
    const outcome = consolidateLegacyNamespaces(store.db, {
      mode: "cli",
      now: () => new Date("2026-08-17T00:00:00.000Z"),
      beforeSnapshot: (attempt) => {
        attempts.push(attempt)
        if (attempt === 1) {
          writer
            .prepare("INSERT INTO experience_items (id, session_experience_id, namespace, topic_key, title, one_line_summary, applicability, status, sensitive_fields, created_at, updated_at) VALUES ('early-item', 's-default', 'default', 'early', 'Early', 'Early write', '{}', 'active', '[]', '2026-08-17T00:00:00.000Z', '2026-08-17T00:00:00.000Z')")
            .run()
        }
      },
    })

    // then — one attempt, no retry, nothing lost
    expect(attempts).toEqual([1])
    expect(outcome.attempts).toBe(1)
    expect(outcome.consolidated).toBe(true)
    expect(hasLegacyOcNamespaces(store.db)).toBe(false)
    expect((store.db.prepare("SELECT count(*) AS c FROM experience_items WHERE id = 'early-item'").get() as { c: number }).c).toBe(1)
    writer.close()
    await store.close()
  })

  test("aborts fail-closed after 3 snapshots when a real second connection keeps writing", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-default", namespace: "default", hostSessionId: "host-shared", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const Driver = await loadSqliteDriver()
    const writer = new Driver(join(dir, "memory.sqlite3"))
    const attempts: number[] = []

    // when
    const attempt = (): unknown =>
      consolidateLegacyNamespaces(store.db, {
        mode: "cli",
        now: () => new Date("2026-08-17T00:00:00.000Z"),
        afterSnapshot: (n) => {
          attempts.push(n)
          writer
            .prepare("INSERT INTO experience_items (id, session_experience_id, namespace, topic_key, title, one_line_summary, applicability, status, sensitive_fields, created_at, updated_at) VALUES (?, 's-default', 'default', ?, 'Late', 'Late write', '{}', 'active', '[]', '2026-08-17T00:00:00.000Z', '2026-08-17T00:00:00.000Z')")
            .run(`late-${n}`, `late-${n}`)
        },
      })

    // then — no mutation without a snapshot that still matches
    expect(attempt).toThrow("CONCURRENT_WRITER")
    expect(attempts).toEqual([1, 2, 3])
    expect(hasLegacyOcNamespaces(store.db)).toBe(true)
    expect((store.db.prepare("SELECT count(*) AS c FROM namespace_origin").get() as { c: number }).c).toBe(0)
    writer.close()
    await store.close()
  })

  test("retries a SQLITE_BUSY during snapshot acquisition and then consolidates", async () => {
    // given — a real driver SQLITE_BUSY, captured from a contended BEGIN IMMEDIATE
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const busyError = await captureBusyError(dir, store)
    const attempts: number[] = []

    // when — the first snapshot acquisition hits lock contention
    const outcome = consolidateLegacyNamespaces(store.db, {
      mode: "cli",
      now: () => new Date("2026-08-17T00:00:00.000Z"),
      beforeSnapshot: (attempt) => {
        attempts.push(attempt)
        if (attempt === 1) throw busyError
      },
    })

    // then
    expect(attempts).toEqual([1, 2])
    expect(outcome.attempts).toBe(2)
    expect(outcome.consolidated).toBe(true)
    expect(hasLegacyOcNamespaces(store.db)).toBe(false)
    await store.close()
  })

  test("aborts fail-closed when snapshot acquisition stays locked through 3 attempts", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const busyError = await captureBusyError(dir, store)
    const attempts: number[] = []

    // when
    const attempt = (): unknown =>
      consolidateLegacyNamespaces(store.db, {
        mode: "cli",
        now: () => new Date("2026-08-17T00:00:00.000Z"),
        beforeSnapshot: (n) => {
          attempts.push(n)
          throw busyError
        },
      })

    // then
    expect(attempt).toThrow("CONCURRENT_WRITER")
    expect(attempts).toEqual([1, 2, 3])
    expect(hasLegacyOcNamespaces(store.db)).toBe(true)
    expect((store.db.prepare("SELECT count(*) AS c FROM namespace_origin").get() as { c: number }).c).toBe(0)
    expect((await reconcileSnapshots(dir)).length).toBe(0)
    await store.close()
  })

  test("is idempotent: a second run reports nothing to consolidate", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    consolidateLegacyNamespaces(store.db, { mode: "cli" })

    // when
    const second = consolidateLegacyNamespaces(store.db, { mode: "cli" })

    // then
    expect(second.consolidated).toBe(false)
    expect(second.reason).toBe("no-legacy-namespaces")
    expect(second.snapshotPath).toBeNull()
    await store.close()
  })

  test("skips late consolidation during the 60s cooldown and retries after it", async () => {
    // given — one successful late consolidation opens the window
    const dir = await tempDir()
    const store = await openStore(dir)
    seedSession(store.db, { sessionId: "s-a", namespace: "oc-aaaaaaaaaaaa", hostSessionId: "host-a", updatedAt: "2026-08-16T00:00:00.000Z", summaryWord: "orchid" })
    const start = new Date("2026-08-17T00:00:00.000Z")
    const first = consolidateLegacyNamespaces(store.db, { mode: "reconcile", now: () => start })
    expect(first.consolidated).toBe(true)

    // a stale old bundle writes again
    seedSession(store.db, { sessionId: "s-b", namespace: "oc-bbbbbbbbbbbb", hostSessionId: "host-b", updatedAt: "2026-08-17T00:00:10.000Z", summaryWord: "sequoia" })

    // when — inside the cooldown
    const during = consolidateLegacyNamespaces(store.db, { mode: "reconcile", now: () => new Date(start.getTime() + 30_000) })
    // then
    expect(during.consolidated).toBe(false)
    expect(during.reason).toBe("cooldown")
    expect(hasLegacyOcNamespaces(store.db)).toBe(true)

    // when — past the cooldown
    const after = consolidateLegacyNamespaces(store.db, { mode: "reconcile", now: () => new Date(start.getTime() + 61_000) })
    // then
    expect(after.consolidated).toBe(true)
    expect(hasLegacyOcNamespaces(store.db)).toBe(false)
    await store.close()
  })

  test("keeps only the newest 3 .reconcile-* snapshots", async () => {
    // given
    const dir = await tempDir()
    const store = await openStore(dir)
    const start = new Date("2026-08-17T00:00:00.000Z")
    for (let round = 0; round < 5; round++) {
      seedSession(store.db, {
        sessionId: `s-${round}`,
        namespace: `oc-round000000${round}`,
        hostSessionId: `host-${round}`,
        updatedAt: "2026-08-16T00:00:00.000Z",
        summaryWord: "orchid",
      })
      // when
      consolidateLegacyNamespaces(store.db, { mode: "reconcile", now: () => new Date(start.getTime() + round * 61_000) })
    }

    // then
    const snapshots = await reconcileSnapshots(dir)
    expect(snapshots).toHaveLength(3)
    await store.close()
  })
})

describe("openMemoryStore({ consolidateLegacyOnOpen })", () => {
  test("folds a stale old-bundle write back into default on the next open", async () => {
    // given — a store that already ran Migration 2
    const dir = await tempDir()
    const first = await openStore(dir)
    await first.close()

    // a stale writer (old bundle, oc-* namespace) commits directly
    const Driver = await loadSqliteDriver()
    const stale = new Driver(join(dir, "memory.sqlite3"))
    seedSession(stale, { sessionId: "s-stale", namespace: "oc-5fb3dc5eae0f", hostSessionId: "host-stale", updatedAt: "2026-08-17T00:00:00.000Z", summaryWord: "saffron" })
    stale.close()

    // when
    const reopened = await openStore(dir, { consolidateLegacyOnOpen: true, now: () => "2026-08-17T00:05:00.000Z" })

    // then
    expect(legacyCounts(reopened.db)).toEqual({
      session_experiences: 0,
      experience_items: 0,
      claims: 0,
      evidence: 0,
      decisions: 0,
      outcomes: 0,
      user_preferences: 0,
    })
    const recalled = await reopened.recall({ namespace: "default", text: "saffron", tier: "standard" })
    expect(recalled.candidates.map((candidate) => candidate.title)).toContain("Item s-stale")
    expect(await reconcileSnapshots(dir)).toHaveLength(1)
    await reopened.close()
  })

  test("takes no snapshot and touches nothing when there is no legacy namespace", async () => {
    // given
    const dir = await tempDir()
    const first = await openStore(dir)
    await first.close()

    // when
    const reopened = await openStore(dir, { consolidateLegacyOnOpen: true })

    // then
    expect(await reconcileSnapshots(dir)).toHaveLength(0)
    await reopened.close()
  })

  test("does not consolidate when the flag is absent", async () => {
    // given
    const dir = await tempDir()
    const first = await openStore(dir)
    await first.close()
    const Driver = await loadSqliteDriver()
    const stale = new Driver(join(dir, "memory.sqlite3"))
    seedSession(stale, { sessionId: "s-stale", namespace: "oc-5fb3dc5eae0f", hostSessionId: "host-stale", updatedAt: "2026-08-17T00:00:00.000Z", summaryWord: "saffron" })
    stale.close()

    // when
    const reopened = await openStore(dir)

    // then
    expect((reopened.db.prepare("SELECT count(*) AS c FROM session_experiences WHERE namespace = 'oc-5fb3dc5eae0f'").get() as { c: number }).c).toBe(1)
    expect(await reconcileSnapshots(dir)).toHaveLength(0)
    await reopened.close()
  })
})
