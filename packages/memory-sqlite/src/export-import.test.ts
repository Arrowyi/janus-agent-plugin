import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openMemoryStore, type OpenedMemoryStore } from "./index.ts"
import { exportMemory, importMemory } from "./export-import.ts"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return dir
}

async function openStore(dir: string): Promise<OpenedMemoryStore> {
  return openMemoryStore({ dataDir: dir, stateDir: dir, cacheDir: dir, embedding: null })
}

async function seed(store: OpenedMemoryStore, namespace: string, summary: string): Promise<void> {
  const input = {
    namespace,
    hostSessionId: "host-import",
    title: `Session ${namespace}`,
    now: "2026-08-16T00:00:00.000Z",
    items: [{ topicKey: "topic", title: "Imported item", oneLineSummary: summary }],
  }
  const preview = await store.prepare(input)
  await store.commit({ ...input, previewToken: preview.previewToken })
}

describe("importMemory", () => {
  test("re-consolidates a legacy oc-* export into the default namespace", async () => {
    // given — an old export whose rows live in a retired project namespace
    const sourceDir = await tempDir("janus-import-src-")
    const source = await openStore(sourceDir)
    await seed(source, "oc-5fb3dc5eae0f", "Saffron risotto")
    const exported = exportMemory(source.db)
    await source.close()

    // when
    const targetDir = await tempDir("janus-import-dst-")
    const target = await openStore(targetDir)
    importMemory(target.db, exported)

    // then — no legacy rows remain and the content is recallable under "default"
    const legacy = target.db.prepare("SELECT count(*) AS c FROM session_experiences WHERE namespace >= 'oc-' AND namespace < 'oc.'").get() as { c: number }
    expect(legacy.c).toBe(0)
    const sessions = target.db.prepare("SELECT DISTINCT namespace FROM session_experiences").all() as { namespace: string }[]
    expect(sessions.map((row) => row.namespace)).toEqual(["default"])
    const recalled = await target.recall({ namespace: "default", text: "saffron", tier: "standard" })
    expect(recalled.candidates.map((candidate) => candidate.title)).toContain("Imported item")

    // provenance is audited and the verified snapshot is retained
    const origins = target.db.prepare("SELECT count(*) AS c FROM namespace_origin").get() as { c: number }
    expect(origins.c).toBeGreaterThan(0)
    expect((await readdir(targetDir)).filter((name) => name.includes(".reconcile-"))).toHaveLength(1)
    await target.close()
  })

  test("leaves an export that is already on the default namespace untouched", async () => {
    // given
    const sourceDir = await tempDir("janus-import-src-")
    const source = await openStore(sourceDir)
    await seed(source, "default", "Saffron risotto")
    const exported = exportMemory(source.db)
    await source.close()

    // when
    const targetDir = await tempDir("janus-import-dst-")
    const target = await openStore(targetDir)
    importMemory(target.db, exported)

    // then — no snapshot, no audit rows, imported once
    expect((await readdir(targetDir)).filter((name) => name.includes(".reconcile-"))).toHaveLength(0)
    const origins = target.db.prepare("SELECT count(*) AS c FROM namespace_origin").get() as { c: number }
    expect(origins.c).toBe(0)
    const items = target.db.prepare("SELECT count(*) AS c FROM experience_items WHERE namespace = 'default'").get() as { c: number }
    expect(items.c).toBe(1)
    await target.close()
  })
})
