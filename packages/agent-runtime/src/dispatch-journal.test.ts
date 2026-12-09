import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  JournalStore,
  writeRecordToHandle,
  type JournalFileHandle,
} from "./dispatch-journal.ts"
import type {
  HostSessionPort,
  JournalRecord,
} from "./dispatch-contract.ts"
import { computeProjectId, resolveJournalStateDir } from "./role-specs.ts"

const PROJECT_DIRECTORY = "/tmp/janus-journal-project"
const PARENT_ID = "ses_parent"
const JOB_ID = "ses_job"

function jobSpec(overrides: Partial<Extract<JournalRecord, { kind: "job-spec" }>> = {}): Extract<JournalRecord, { kind: "job-spec" }> {
  return {
    v: 1,
    kind: "job-spec",
    role: "code-engineer-junior",
    agent_name: "code-engineer-junior",
    model_chain: ["opencode/glm-5.3"],
    prompt: "do the work",
    parent_id: PARENT_ID,
    directory: PROJECT_DIRECTORY,
    created_at: 1_000_000,
    ...overrides,
  }
}

function cancelIntent(overrides: Partial<Extract<JournalRecord, { kind: "cancel-intent" }>> = {}): Extract<JournalRecord, { kind: "cancel-intent" }> {
  return { v: 1, kind: "cancel-intent", job_id: JOB_ID, intent_at: 1_000_001, ...overrides }
}

function journalFile(env: NodeJS.ProcessEnv, directory: string, jobID: string): string {
  return join(resolveJournalStateDir(env), computeProjectId(directory), `${jobID}.jsonl`)
}

function fakeHostSessionPort(getSession: HostSessionPort["getSession"]): HostSessionPort {
  return { getSession } as unknown as HostSessionPort
}

interface FakeHandleState {
  content: Buffer
  ops: string[]
  syncCount: number
  truncateCalls: number[]
  maxChunk: number
}

function fakeHandle(initial: string, maxChunk: number): { handle: JournalFileHandle; state: FakeHandleState } {
  const state: FakeHandleState = {
    content: Buffer.from(initial, "utf8"),
    ops: [],
    syncCount: 0,
    truncateCalls: [],
    maxChunk,
  }
  const handle: JournalFileHandle = {
    async stat() {
      state.ops.push("stat")
      return { size: state.content.length }
    },
    async read(buffer, offset, length, position) {
      state.ops.push("read")
      const available = Math.max(0, Math.min(length, state.content.length - position))
      state.content.copy(buffer, offset, position, position + available)
      return { bytesRead: available }
    },
    async truncate(len) {
      state.ops.push(`truncate:${len}`)
      state.truncateCalls.push(len)
      state.content = state.content.subarray(0, len)
    },
    async write(buffer, offset, length, _position) {
      state.ops.push("write")
      const take = Math.min(length, state.maxChunk)
      state.content = Buffer.concat([state.content, buffer.subarray(offset, offset + take)])
      return { bytesWritten: take }
    },
    async sync() {
      state.ops.push("sync")
      state.syncCount++
    },
    async close() {
      state.ops.push("close")
    },
  }
  return { handle, state }
}

describe("XDG JSONL journal store", () => {
  let tmp: string
  let env: NodeJS.ProcessEnv
  let store: JournalStore

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "janus-journal-"))
    env = { XDG_STATE_HOME: tmp, HOME: tmp }
    store = new JournalStore({ env })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it("appends under the XDG state dir with 0o700 dir and 0o600 file modes and reads back", async () => {
    const spec = jobSpec()
    const result = await store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record: spec })
    expect(result.ok).toBe(true)

    const file = journalFile(env, PROJECT_DIRECTORY, JOB_ID)
    expect(file.startsWith(join(tmp, "janus-agent", "journal"))).toBe(true)
    const dirStat = await stat(join(file, ".."))
    const fileStat = await stat(file)
    expect(dirStat.mode & 0o777).toBe(0o700)
    expect(fileStat.mode & 0o777).toBe(0o600)

    const read = await store.read({ jobID: JOB_ID, directory: PROJECT_DIRECTORY })
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.value).toEqual([spec])
  })

  it("returns an empty array when the journal does not exist", async () => {
    const read = await store.read({ jobID: "ses_missing", directory: PROJECT_DIRECTORY })
    expect(read).toEqual({ ok: true, value: [] })
  })

  it("retired host-write successor: the store is the sole journal writer (no host session interaction)", async () => {
    // The retired V1 journal wrote records through a host no-reply prompt.
    // The store writes the JSONL file directly: one record per line, no host
    // session, no assistant message, no read-back round trip.
    const spec = jobSpec()
    const appended = await store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record: spec })
    expect(appended.ok).toBe(true)
    const raw = await readFile(journalFile(env, PROJECT_DIRECTORY, JOB_ID), "utf8")
    expect(raw).toBe(`${JSON.stringify(spec)}\n`)
    const read = await store.read({ jobID: JOB_ID, directory: PROJECT_DIRECTORY })
    expect(read.ok && read.value).toEqual([spec])
  })

  it("ignores an unterminated trailing fragment and never mutates the file on read", async () => {
    const file = journalFile(env, PROJECT_DIRECTORY, JOB_ID)
    await mkdir(join(file, ".."), { recursive: true })
    const raw = `${JSON.stringify(jobSpec())}\n{"kind":"job-spec","torn`
    await writeFile(file, raw, "utf8")

    const read = await store.read({ jobID: JOB_ID, directory: PROJECT_DIRECTORY })
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.value).toHaveLength(1)

    const after = await readFile(file, "utf8")
    expect(after).toBe(raw)
  })

  it("repairs a torn tail under the lock before appending", async () => {
    const file = journalFile(env, PROJECT_DIRECTORY, JOB_ID)
    await mkdir(join(file, ".."), { recursive: true })
    await writeFile(file, `${JSON.stringify(jobSpec())}\nTORN-FRAGMENT`, "utf8")

    const intent = cancelIntent()
    const result = await store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record: intent })
    expect(result.ok).toBe(true)

    const after = await readFile(file, "utf8")
    expect(after.endsWith("\n")).toBe(true)
    expect(after).not.toContain("TORN-FRAGMENT")
    const read = await store.read({ jobID: JOB_ID, directory: PROJECT_DIRECTORY })
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.value).toHaveLength(2)
      expect(read.value[1]).toEqual(intent)
    }
  })

  it("serializes concurrent appends into complete newline-terminated records", async () => {
    const records = Array.from({ length: 25 }, (_, i) => cancelIntent({ intent_at: 2_000_000 + i }))
    const results = await Promise.all(
      records.map((record) => store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record })),
    )
    expect(results.every((r) => r.ok)).toBe(true)

    const raw = await readFile(journalFile(env, PROJECT_DIRECTORY, JOB_ID), "utf8")
    expect(raw.endsWith("\n")).toBe(true)
    const lines = raw.slice(0, raw.lastIndexOf("\n")).split("\n")
    expect(lines).toHaveLength(25)
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow()
  })

  it("loadJob enforces expectedParentID and directory ownership", async () => {
    await store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record: jobSpec() })

    const mismatchParent = await store.loadJob({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, expectedParentID: "ses_other" })
    expect(mismatchParent.ok).toBe(false)

    const mismatchDirectory = await store.loadJob({ jobID: JOB_ID, directory: "/tmp/other-workspace", expectedParentID: PARENT_ID })
    expect(mismatchDirectory.ok).toBe(false)

    const loaded = await store.loadJob({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, expectedParentID: PARENT_ID })
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.value.spec.parent_id).toBe(PARENT_ID)
      expect(loaded.value.jobID).toBe(JOB_ID)
    }
  })

  it("loadJob rejects a journal with no job spec", async () => {
    await store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record: cancelIntent() })
    const loaded = await store.loadJob({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, expectedParentID: PARENT_ID })
    expect(loaded.ok).toBe(false)
  })

  it("deleteByJobId removes only the matching journal across project subdirs", async () => {
    await store.append({ jobID: "ses_a", directory: "/tmp/project-a", record: jobSpec({ directory: "/tmp/project-a" }) })
    await store.append({ jobID: "ses_b", directory: "/tmp/project-b", record: jobSpec({ directory: "/tmp/project-b" }) })

    await store.deleteByJobId("ses_a")
    expect((await store.read({ jobID: "ses_a", directory: "/tmp/project-a" })).ok).toBe(true)
    const gone = await store.read({ jobID: "ses_a", directory: "/tmp/project-a" })
    expect(gone.ok && gone.value).toEqual([])
    const kept = await store.read({ jobID: "ses_b", directory: "/tmp/project-b" })
    expect(kept.ok && kept.value).toHaveLength(1)
  })
})

describe("append write loop (partial-write simulation)", () => {
  it("writes all bytes in order and syncs after the final write", async () => {
    const record = cancelIntent()
    const { handle, state } = fakeHandle("", 3)
    await writeRecordToHandle(handle, record)

    expect(state.content.toString("utf8")).toBe(`${JSON.stringify(record)}\n`)
    expect(state.syncCount).toBe(1)
    expect(state.ops[state.ops.length - 1]).toBe("sync")
    expect(state.ops).not.toContain("truncate")
  })

  it("repairs a torn tail via truncate before writing when the last byte is not a newline", async () => {
    const record = cancelIntent({ intent_at: 9_000 })
    const { handle, state } = fakeHandle("TORN", 64)
    await writeRecordToHandle(handle, record)

    expect(state.truncateCalls).toEqual([0])
    expect(state.content.toString("utf8")).toBe(`${JSON.stringify(record)}\n`)
    const truncateIndex = state.ops.findIndex((op) => op.startsWith("truncate"))
    expect(truncateIndex).toBeGreaterThanOrEqual(0)
    expect(truncateIndex).toBeLessThan(state.ops.indexOf("write"))
    expect(state.ops.indexOf("sync")).toBeGreaterThan(state.ops.lastIndexOf("write"))
  })
})

describe("liveness-based retention sweep", () => {
  let tmp: string
  let env: NodeJS.ProcessEnv
  let store: JournalStore

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "janus-retention-"))
    env = { XDG_STATE_HOME: tmp, HOME: tmp }
    store = new JournalStore({ env })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  async function seed(jobID: string, directory: string, ageDays: number): Promise<string> {
    await store.append({ jobID, directory, record: jobSpec({ directory }) })
    const file = journalFile(env, directory, jobID)
    const when = new Date(Date.now() - ageDays * 86_400_000)
    await utimes(file, when, when)
    return file
  }

  async function exists(file: string): Promise<boolean> {
    try {
      await stat(file)
      return true
    } catch {
      return false
    }
  }

  it("deletes only old journals whose session is confirmed not-found", async () => {
    const oldGone = await seed("ses_old_gone", "/tmp/project-a", 31)
    const oldFound = await seed("ses_old_found", "/tmp/project-a", 31)
    const oldError = await seed("ses_old_error", "/tmp/project-b", 31)
    const freshGone = await seed("ses_fresh_gone", "/tmp/project-b", 0)

    const notFound = fakeHostSessionPort(async () => ({ ok: true, status: "not-found" }))
    const foundSession = { id: "ses_old_found", directory: "/tmp/project-a", title: "t", time: { created: 1, updated: 2 } }
    const hostPort: HostSessionPort = fakeHostSessionPort(async ({ sessionID }) => {
      if (sessionID === "ses_old_error") return { ok: false, error: "transport" }
      if (sessionID === "ses_old_found") return { ok: true, status: "found", session: foundSession }
      return notFound.getSession({ sessionID })
    })

    const result = await store.sweepRetention({ hostSessionPort: hostPort })
    expect(result.deleted).toEqual(["ses_old_gone"])
    expect(await exists(oldGone)).toBe(false)
    expect(await exists(oldFound)).toBe(true)
    expect(await exists(oldError)).toBe(true)
    expect(await exists(freshGone)).toBe(true)
  })

  it("returns no deletions when the journal root does not exist", async () => {
    const hostPort = fakeHostSessionPort(async () => ({ ok: true, status: "not-found" }))
    const result = await store.sweepRetention({ hostSessionPort: hostPort })
    expect(result.deleted).toEqual([])
  })
})

describe("JournalStore baseDir host scoping", () => {
  let tmp: string
  let env: NodeJS.ProcessEnv
  let baseDir: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "janus-journal-basedir-"))
    env = { XDG_STATE_HOME: join(tmp, "state"), HOME: tmp }
    baseDir = join(tmp, "journal-grok")
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  function baseFile(directory: string, jobID: string): string {
    return join(baseDir, computeProjectId(directory), `${jobID}.jsonl`)
  }

  async function exists(file: string): Promise<boolean> {
    try {
      await stat(file)
      return true
    } catch {
      return false
    }
  }

  it("routes append/read/load/delete through baseDir instead of the env journal", async () => {
    const store = new JournalStore({ env, baseDir })
    const spec = jobSpec()
    expect((await store.append({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, record: spec })).ok).toBe(true)
    expect(await exists(baseFile(PROJECT_DIRECTORY, JOB_ID))).toBe(true)
    expect(await exists(journalFile(env, PROJECT_DIRECTORY, JOB_ID))).toBe(false)

    const read = await store.read({ jobID: JOB_ID, directory: PROJECT_DIRECTORY })
    expect(read.ok && read.value).toEqual([spec])

    const loaded = await store.loadJob({ jobID: JOB_ID, directory: PROJECT_DIRECTORY, expectedParentID: PARENT_ID })
    expect(loaded.ok).toBe(true)

    await store.deleteByJobId(JOB_ID)
    expect(await exists(baseFile(PROJECT_DIRECTORY, JOB_ID))).toBe(false)
  })

  it("sweeps only the baseDir journal and leaves the default env journal untouched", async () => {
    const hostPort = fakeHostSessionPort(async () => ({ ok: true, status: "not-found" }))
    const when = new Date(Date.now() - 31 * 86_400_000)

    // Seed an old journal in the DEFAULT env root...
    const defaultStore = new JournalStore({ env })
    await defaultStore.append({ jobID: "ses_default", directory: PROJECT_DIRECTORY, record: jobSpec({ directory: PROJECT_DIRECTORY }) })
    const defaultFile = journalFile(env, PROJECT_DIRECTORY, "ses_default")
    await utimes(defaultFile, when, when)

    // ...and an old journal in the baseDir root.
    const baseStore = new JournalStore({ env, baseDir })
    await baseStore.append({ jobID: "ses_base", directory: PROJECT_DIRECTORY, record: jobSpec({ directory: PROJECT_DIRECTORY }) })
    const baseOld = baseFile(PROJECT_DIRECTORY, "ses_base")
    await utimes(baseOld, when, when)

    const result = await baseStore.sweepRetention({ hostSessionPort: hostPort })

    expect(result.deleted).toEqual(["ses_base"])
    expect(await exists(baseOld)).toBe(false)
    expect(await exists(defaultFile)).toBe(true)
  })
})
