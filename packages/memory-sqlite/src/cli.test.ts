import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openMemoryStore } from "./index.ts"
import { runCli } from "./cli.ts"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "consultation-cli-"))
  directories.push(dir)
  return dir
}

function envFor(dir: string): NodeJS.ProcessEnv {
  return { JANUS_DATA_DIR: dir, JANUS_STATE_DIR: dir, JANUS_CACHE_DIR: dir }
}

async function seed(dir: string): Promise<void> {
  const store = await openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
  const preview = await store.prepare({
    namespace: "cli",
    hostSessionId: "host",
    title: "CLI Session",
    now: "2026-08-16T00:00:00.000Z",
    items: [
      {
        topicKey: "tea",
        title: "Tea",
        oneLineSummary: "Tea is calming",
        applicability: {},
        claims: [{ claimType: "verifiable_fact", text: "Tea has caffeine." }],
        decision: { conclusion: "choose tea", confidence: "medium", stability: "conditional" },
      },
    ],
  })
  await store.commit({
    namespace: "cli",
    hostSessionId: "host",
    title: "CLI Session",
    now: "2026-08-16T00:00:00.000Z",
    items: [
      {
        topicKey: "tea",
        title: "Tea",
        oneLineSummary: "Tea is calming",
        applicability: {},
        claims: [{ claimType: "verifiable_fact", text: "Tea has caffeine." }],
        decision: { conclusion: "choose tea", confidence: "medium", stability: "conditional" },
      },
    ],
    previewToken: preview.previewToken,
  })
  await store.close()
}

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    const code = await fn()
    return { code, out: chunks.join("") }
  } finally {
    process.stdout.write = original
  }
}

async function itemIdFor(dir: string, topicKey: string): Promise<string> {
  const store = await openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
  const row = store.db.prepare("SELECT id FROM experience_items WHERE topic_key = ?").get(topicKey) as { id: string } | null
  await store.close()
  if (row === null) throw new Error(`no item ${topicKey}`)
  return row.id
}

describe("janus-memory CLI", () => {
  test("check runs integrity_check and exits 0", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    // when
    const code = await runCli(["check"], envFor(dir))
    // then
    expect(code).toBe(0)
  })

  test("reindex rebuilds FTS from canonical tables and recall still works", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    // when
    const code = await runCli(["reindex"], envFor(dir))
    const store = await openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
    const recalled = await store.recall({ namespace: "cli", text: "tea", tier: "standard" })
    await store.close()
    // then
    expect(code).toBe(0)
    expect(recalled.candidates).toHaveLength(1)
  })

  test("export writes MemoryExport JSON and import round-trips idempotently", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    const outFile = join(dir, "export.json")
    // when
    const exportCode = await runCli(["export", "--out", outFile], envFor(dir))
    const exported = JSON.parse(await readFile(outFile, "utf8")) as { formatVersion: number; items: unknown[] }
    const importCode = await runCli(["import", "--in", outFile], envFor(dir))
    // then
    expect(exportCode).toBe(0)
    expect(exported.formatVersion).toBe(1)
    expect(exported.items).toHaveLength(1)
    expect(importCode).toBe(0)
  })

  test("migrate creates a backup file before applying", async () => {
    // given
    const dir = await tempDir()
    // when
    const code = await runCli(["migrate"], envFor(dir))
    const backups = (await import("node:fs/promises")).readdir(dir)
    const names = (await backups).filter((n) => n.includes(".backup-"))
    // then
    expect(code).toBe(0)
    expect(names.length).toBeGreaterThanOrEqual(1)
  })

  test("consolidate-namespaces folds late oc-* writes into default behind a snapshot", async () => {
    // given — a migrated store plus a stale old-bundle write
    const dir = await tempDir()
    await seed(dir)
    const store = await openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
    const now = "2026-08-16T00:00:00.000Z"
    store.db
      .prepare(
        "INSERT INTO session_experiences (id, namespace, host_session_id, title, status, preview_token, created_at, updated_at) VALUES ('s-late', 'oc-5fb3dc5eae0f', 'host-late', 'Late', 'active', 'token', ?, ?)",
      )
      .run(now, now)
    store.db
      .prepare(
        "INSERT INTO experience_items (id, session_experience_id, namespace, topic_key, title, one_line_summary, applicability, status, sensitive_fields, created_at, updated_at) VALUES ('i-late', 's-late', 'oc-5fb3dc5eae0f', 'late', 'Late item', 'Saffron risotto', '{}', 'active', '[]', ?, ?)",
      )
      .run(now, now)
    await store.close()

    // when
    const { code, out } = await captureStdout(() => runCli(["consolidate-namespaces"], envFor(dir)))
    const outcome = JSON.parse(out) as { consolidated: boolean; reason: string; counts: { sessions: number } }
    const check = await openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
    const remaining = check.db.prepare("SELECT count(*) AS c FROM session_experiences WHERE namespace >= 'oc-' AND namespace < 'oc.'").get() as { c: number }
    const snapshots = (await readdir(dir)).filter((name) => name.includes(".reconcile-"))
    await check.close()

    // then
    expect(code).toBe(0)
    expect(outcome.consolidated).toBe(true)
    expect(outcome.counts.sessions).toBe(1)
    expect(remaining.c).toBe(0)
    expect(snapshots).toHaveLength(1)

    // when — a second run has nothing left to do
    const second = await captureStdout(() => runCli(["consolidate-namespaces"], envFor(dir)))
    // then
    expect((JSON.parse(second.out) as { reason: string }).reason).toBe("no-legacy-namespaces")
  })
})

describe("janus-memory CLI — browse", () => {
  test("list shows consultations with question and conclusion", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    // when
    const { code, out } = await captureStdout(() => runCli(["list"], envFor(dir)))
    // then
    expect(code).toBe(0)
    expect(out).toContain("Tea")
    expect(out).toContain("choose tea")
  })

  test("show prints the full consultation record", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    const id = await itemIdFor(dir, "tea")
    // when
    const { code, out } = await captureStdout(() => runCli(["show", id], envFor(dir)))
    // then
    expect(code).toBe(0)
    expect(out).toContain("问题: Tea")
    expect(out).toContain("结论: choose tea")
    expect(out).toContain("Tea has caffeine.")
  })

  test("search finds a consultation by keyword", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    // when
    const { code, out } = await captureStdout(() => runCli(["search", "tea"], envFor(dir)))
    // then
    expect(code).toBe(0)
    expect(out).toContain("Tea")
  })

  test("search with no match reports it", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    // when
    const { code, out } = await captureStdout(() => runCli(["search", "zzz-nomatch"], envFor(dir)))
    // then
    expect(code).toBe(0)
    expect(out).toContain("no consultations matching")
  })

  test("delete retires a consultation and list no longer shows it", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    const id = await itemIdFor(dir, "tea")
    // when
    const delCode = await runCli(["delete", id], envFor(dir))
    const { out } = await captureStdout(() => runCli(["list"], envFor(dir)))
    // then
    expect(delCode).toBe(0)
    expect(out).not.toContain("Tea —")
    expect(out).toContain("no consultations found")
  })

  test("forget erases a consultation from the store", async () => {
    // given
    const dir = await tempDir()
    await seed(dir)
    const id = await itemIdFor(dir, "tea")
    // when
    const code = await runCli(["forget", id], envFor(dir))
    const store = await openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
    const row = store.db.prepare("SELECT id FROM experience_items WHERE id = ?").get(id)
    await store.close()
    // then
    expect(code).toBe(0)
    expect(row).toBeNull()
  })
})
