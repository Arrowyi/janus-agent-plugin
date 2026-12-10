import { mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"

import { dirname } from "node:path"

import { describe, expect, it } from "bun:test"

import type { JobSpec, JournalRecord, PortResult } from "@janus-agent/agent-runtime"

import { pinRootJournal, readHeldJobRecords } from "./hook-hold.ts"
import {
  buildGrokJobSpec,
  createGrokJournalStore,
  discardPreparedJobSpec,
  grokJournalFilePath,
  persistJobSpec,
  prepareJobSpecPublish,
  publishPreparedJobSpec,
  readJobSpec,
  touchJobRoot,
} from "./hook-journal.ts"
import { sha256Hex } from "./hook-paths.ts"
import { createHookTestEnv } from "./hook-test-support.ts"

/** A continuation journal lives under a `sha256(tool_use_id)` name. */
const CONTINUATION_CONCURRENT = sha256Hex("tu-continuation-concurrent")

function readJobSpecLines(file: string): string[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
}

describe("journal-grok persistence", () => {
  it("writes one authoritative JobSpec keyed by the native agentId and is idempotent", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const spec = buildGrokJobSpec({
        jobID: "agent-uuid-1",
        role: "code-engineer-junior",
        agentName: "janus-agent-code-engineer-junior",
        model: "glm-5.3-flash",
        prompt: "Implement the helpers.",
        parentID: "agent-uuid-1",
        directory: test.workspace,
        createdAt: 1,
      })
      expect(await persistJobSpec(store, { env: test.env, jobID: "agent-uuid-1", directory: test.workspace, spec })).toEqual({
        status: "written",
      })
      expect(await persistJobSpec(store, { env: test.env, jobID: "agent-uuid-1", directory: test.workspace, spec })).toEqual({
        status: "exists",
      })

      const read = await readJobSpec(store, { jobID: "agent-uuid-1", directory: test.workspace })
      expect(read.spec?.role).toBe("code-engineer-junior")
      expect(read.spec?.model_chain).toEqual(["glm-5.3-flash"])
    } finally {
      test.cleanup()
    }
  })

  it("marks a resume continuation with continued_from and session_id", () => {
    const spec = buildGrokJobSpec({
      jobID: "continuation-id",
      role: "code-engineer-junior",
      agentName: "janus-agent-code-engineer-junior",
      model: "glm-5.3-flash",
      prompt: "Apply the review fixes.",
      parentID: "agent-uuid-1",
      directory: "/tmp/workspace",
      createdAt: 2,
      protocol: "code_plan_review",
      stage: "plan",
      continuationOf: "agent-uuid-1",
    })
    expect(spec.continued_from).toBe("agent-uuid-1")
    expect(spec.session_id).toBe("agent-uuid-1")
    expect(spec.protocol).toBe("code_plan_review")
    expect(spec.stage).toBe("plan")
  })

  it("serializes concurrent fresh completions into exactly one JobSpec", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const spec = buildGrokJobSpec({
        jobID: "agent-concurrent",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "",
        parentID: "agent-concurrent",
        directory: test.workspace,
        createdAt: 1,
      })
      const results = await Promise.all([
        persistJobSpec(store, { env: test.env, jobID: "agent-concurrent", directory: test.workspace, spec }),
        persistJobSpec(store, { env: test.env, jobID: "agent-concurrent", directory: test.workspace, spec }),
      ])
      expect(results.filter((result) => result.status === "written")).toHaveLength(1)
      expect(results.filter((result) => result.status === "error")).toHaveLength(0)
      const file = grokJournalFilePath(test.env, test.workspace, "agent-concurrent").file
      expect(readJobSpecLines(file)).toHaveLength(1)
    } finally {
      test.cleanup()
    }
  })

  it("serializes concurrent resume completions across separate stores (cross-process analogue)", async () => {
    const test = createHookTestEnv()
    try {
      const firstStore = createGrokJournalStore(test.env)
      const secondStore = createGrokJournalStore(test.env)
      const continuation = buildGrokJobSpec({
        jobID: CONTINUATION_CONCURRENT,
        role: "code-engineer-junior",
        agentName: "janus-agent-code-engineer-junior",
        model: "glm-5.3-flash",
        prompt: "",
        parentID: "agent-root",
        directory: test.workspace,
        createdAt: 1,
        continuationOf: "agent-root",
      })
      const results = await Promise.all([
        persistJobSpec(firstStore, {
          env: test.env,
          jobID: CONTINUATION_CONCURRENT,
          directory: test.workspace,
          spec: continuation,
        }),
        persistJobSpec(secondStore, {
          env: test.env,
          jobID: CONTINUATION_CONCURRENT,
          directory: test.workspace,
          spec: continuation,
        }),
      ])
      expect(results.filter((result) => result.status === "written")).toHaveLength(1)
      const file = grokJournalFilePath(test.env, test.workspace, CONTINUATION_CONCURRENT).file
      expect(readJobSpecLines(file)).toHaveLength(1)
    } finally {
      test.cleanup()
    }
  })

  it("recovers a completion whose writer crashed before publishing", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const spec = buildGrokJobSpec({
        jobID: "agent-orphan",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "",
        parentID: "agent-orphan",
        directory: test.workspace,
        createdAt: 1,
      })
      // Simulate a crash immediately after the temp is prepared, before any
      // publication: only a temp exists, never a journal.
      const orphan = await prepareJobSpecPublish({
        env: test.env,
        jobID: "agent-orphan",
        directory: test.workspace,
        spec,
      })
      const redundant = await persistJobSpec(store, {
        env: test.env,
        jobID: "agent-orphan",
        directory: test.workspace,
        spec,
      })
      expect(redundant).toEqual({ status: "written" })
      const file = grokJournalFilePath(test.env, test.workspace, "agent-orphan").file
      expect(readJobSpecLines(file)).toHaveLength(1)
      // The orphan temp is not a journal and does not affect the read.
      expect((await readJobSpec(store, { jobID: "agent-orphan", directory: test.workspace })).spec?.role).toBe("tech-lead")
      await discardPreparedJobSpec(orphan)
    } finally {
      test.cleanup()
    }
  })

  it("cannot publish a stalled writer's late temp after a competitor won", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const spec = buildGrokJobSpec({
        jobID: "agent-stalled",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "",
        parentID: "agent-stalled",
        directory: test.workspace,
        createdAt: 1,
      })
      // The stalled writer prepared its temp arbitrarily long ago...
      const stalled = await prepareJobSpecPublish({
        env: test.env,
        jobID: "agent-stalled",
        directory: test.workspace,
        spec,
      })
      // ...then a redundant completion publishes first.
      expect(
        (await persistJobSpec(store, { env: test.env, jobID: "agent-stalled", directory: test.workspace, spec })).status,
      ).toBe("written")
      // The late publication is atomically refused; no concurrent append lands.
      expect(await publishPreparedJobSpec(test.env, stalled)).toBe("occupied")
      const file = grokJournalFilePath(test.env, test.workspace, "agent-stalled").file
      expect(readJobSpecLines(file)).toHaveLength(1)
      await discardPreparedJobSpec(stalled)
    } finally {
      test.cleanup()
    }
  })

  it("lets exactly one of two competing publishers win", async () => {
    const test = createHookTestEnv()
    try {
      const spec = buildGrokJobSpec({
        jobID: "agent-race",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "",
        parentID: "agent-race",
        directory: test.workspace,
        createdAt: 1,
      })
      const first = await prepareJobSpecPublish({ env: test.env, jobID: "agent-race", directory: test.workspace, spec })
      const second = await prepareJobSpecPublish({ env: test.env, jobID: "agent-race", directory: test.workspace, spec })
      const outcomes = await Promise.all([
        publishPreparedJobSpec(test.env, first),
        publishPreparedJobSpec(test.env, second),
      ])
      expect(outcomes.sort()).toEqual(["occupied", "published"])
      const file = grokJournalFilePath(test.env, test.workspace, "agent-race").file
      expect(readJobSpecLines(file)).toHaveLength(1)
      await discardPreparedJobSpec(first)
      await discardPreparedJobSpec(second)
    } finally {
      test.cleanup()
    }
  })

  it("never deletes a foreign artifact during its own cleanup", async () => {
    const test = createHookTestEnv()
    try {
      const spec = buildGrokJobSpec({
        jobID: "agent-cleanup",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "",
        parentID: "agent-cleanup",
        directory: test.workspace,
        createdAt: 1,
      })
      const winner = await prepareJobSpecPublish({ env: test.env, jobID: "agent-cleanup", directory: test.workspace, spec })
      const loser = await prepareJobSpecPublish({ env: test.env, jobID: "agent-cleanup", directory: test.workspace, spec })
      expect(await publishPreparedJobSpec(test.env, winner)).toBe("published")
      // The losing writer's cleanup removes only its own temp.
      await discardPreparedJobSpec(loser)
      const file = grokJournalFilePath(test.env, test.workspace, "agent-cleanup").file
      expect(readJobSpecLines(file)).toHaveLength(1)
      expect(() => statSync(loser.tempPath)).toThrow()
      expect(statSync(winner.tempPath).isFile()).toBe(true)
      await discardPreparedJobSpec(winner)
    } finally {
      test.cleanup()
    }
  })

  it("reads a pinned root through its hold when the canonical name is gone", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      await persistJobSpec(store, {
        env: test.env,
        jobID: "agent-held",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-held",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "agent-held",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-held",
        toolUseID: "tu-held",
        now: Date.now(),
      })
      expect(pinned.ok).toBe(true)
      unlinkSync(grokJournalFilePath(test.env, test.workspace, "agent-held").file)
      const read = await readJobSpec(store, { jobID: "agent-held", directory: test.workspace })
      expect(read.error).toBeUndefined()
      expect(read.spec?.role).toBe("tech-lead")
    } finally {
      test.cleanup()
    }
  })

  it("distinguishes absent/empty canonical bodies from a nonempty unterminated torn body", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const spec = buildGrokJobSpec({
        jobID: "agent-torn-tail",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "",
        parentID: "agent-torn-tail",
        directory: test.workspace,
        createdAt: 1,
      })
      expect(await persistJobSpec(store, { env: test.env, jobID: "agent-torn-tail", directory: test.workspace, spec })).toEqual({
        status: "written",
      })
      const file = grokJournalFilePath(test.env, test.workspace, "agent-torn-tail").file

      // 1) A nonempty body with NO complete record line is torn, not empty: the
      // base reader's `ok: []` must never be read as "no records".
      unlinkSync(file)
      writeFileSync(file, "{ not json", "utf8")
      const torn = await readJobSpec(store, { jobID: "agent-torn-tail", directory: test.workspace })
      expect(torn.error).toBeDefined()
      expect(torn.error ?? "").toContain("unterminated")
      expect(torn.spec).toBeUndefined()
      expect(
        (await persistJobSpec(store, { env: test.env, jobID: "agent-torn-tail", directory: test.workspace, spec })).status,
      ).toBe("error")

      // 2) A pinned good copy must not mask the torn canonical: the torn body is
      // an explicit error, never the zero-records fallback.
      unlinkSync(file)
      expect(await persistJobSpec(store, { env: test.env, jobID: "agent-torn-tail", directory: test.workspace, spec })).toEqual({
        status: "written",
      })
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-torn-tail",
        toolUseID: "tu-torn-tail",
        now: Date.now(),
      })
      expect(pinned.ok).toBe(true)
      unlinkSync(file)
      writeFileSync(file, "{ not json", "utf8")
      const masked = await readJobSpec(store, { jobID: "agent-torn-tail", directory: test.workspace })
      expect(masked.error).toBeDefined()
      expect(masked.spec).toBeUndefined()
      // The held copy is intact and still available to an explicit holder read.
      expect((await readHeldJobRecords(test.env, test.workspace, "agent-torn-tail"))?.ok).toBe(true)

      // 3) An EMPTY canonical is absence-like: the hold fallback still applies.
      unlinkSync(file)
      writeFileSync(file, "", "utf8")
      const empty = await readJobSpec(store, { jobID: "agent-torn-tail", directory: test.workspace })
      expect(empty.error).toBeUndefined()
      expect(empty.spec?.role).toBe("tech-lead")
    } finally {
      test.cleanup()
    }
  })

  it("touches the root journal mtime on resume without rewriting it", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const spec = buildGrokJobSpec({
        jobID: "agent-uuid-2",
        role: "tech-lead",
        agentName: "janus-agent-tech-lead",
        model: "glm-5.3",
        prompt: "Plan.",
        parentID: "agent-uuid-2",
        directory: test.workspace,
        createdAt: 1,
      })
      await persistJobSpec(store, { env: test.env, jobID: "agent-uuid-2", directory: test.workspace, spec })
      const { file } = grokJournalFilePath(test.env, test.workspace, "agent-uuid-2")
      const before = statSync(file).mtimeMs
      await touchJobRoot(test.env, { directory: test.workspace, jobID: "agent-uuid-2", now: before + 60_000 })
      expect(statSync(file).mtimeMs).toBeGreaterThan(before)
      const read = await readJobSpec(store, { jobID: "agent-uuid-2", directory: test.workspace })
      expect(read.spec?.role).toBe("tech-lead")
    } finally {
      test.cleanup()
    }
  })
})

function rootSpec(workspace: string, jobID: string, model = "glm-5.3-flash"): JobSpec {
  return buildGrokJobSpec({
    jobID,
    role: "code-engineer-junior",
    agentName: "janus-agent-code-engineer-junior",
    model,
    prompt: "",
    parentID: jobID,
    directory: workspace,
    createdAt: 1,
  })
}

/** A continuation spec as the runner builds it: parent, continued_from and session_id name the resumed root. */
function continuationSpec(workspace: string, rootID: string, overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    ...buildGrokJobSpec({
      jobID: sha256Hex(`tu-${rootID}`),
      role: "code-engineer-junior",
      agentName: "janus-agent-code-engineer-junior",
      model: "glm-5.3-flash",
      prompt: "",
      parentID: rootID,
      directory: workspace,
      createdAt: 2,
      continuationOf: rootID,
    }),
    ...overrides,
  }
}

/** Write a body verbatim (a foreign or hand-edited journal), bypassing the publish protocol. */
function writeRawJournal(file: string, ...specs: JobSpec[]): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, specs.map((spec) => `${JSON.stringify(spec)}\n`).join(""), "utf8")
}

describe("journal identity and persistence binding", () => {
  it("refuses a continuation JobSpec of another root stored under a root canonical name", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const rootA = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      writeRawJournal(rootA, continuationSpec(test.workspace, "agent-b"))

      const read = await readJobSpec(store, { jobID: "agent-a", directory: test.workspace })
      expect(read.spec).toBeUndefined()
      expect(read.error ?? "").toContain("agent-a")

      // The same body is refused on the persistence path: it is not the root's
      // evidence, so the root's publish must not report "exists".
      const persisted = await persistJobSpec(store, {
        env: test.env,
        jobID: "agent-a",
        directory: test.workspace,
        spec: rootSpec(test.workspace, "agent-a"),
      })
      expect(persisted.status).toBe("error")
    } finally {
      test.cleanup()
    }
  })

  it("refuses a foreign continuation that wins the publish race (EEXIST) under a root canonical name", async () => {
    const test = createHookTestEnv()
    try {
      const real = createGrokJournalStore(test.env)
      const rootA = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      let reads = 0
      // The first (pre-publish) read observes an empty journal; a foreign writer
      // then occupies the name, so the publish gets EEXIST and the re-read decides.
      const racing = Object.create(real, {
        read: {
          value: async (input: { readonly jobID: string; readonly directory: string }): Promise<PortResult<ReadonlyArray<JournalRecord>>> => {
            reads += 1
            if (reads === 1) {
              writeRawJournal(rootA, continuationSpec(test.workspace, "agent-b"))
              return { ok: true, value: [] }
            }
            return real.read(input)
          },
        },
      }) as typeof real
      const persisted = await persistJobSpec(racing, {
        env: test.env,
        jobID: "agent-a",
        directory: test.workspace,
        spec: rootSpec(test.workspace, "agent-a"),
      })
      expect(reads).toBe(2)
      expect(persisted.status).toBe("error")
    } finally {
      test.cleanup()
    }
  })

  it("refuses a continuation spec whose parent_id, continued_from and session_id disagree", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const id = sha256Hex("tu-skewed")
      for (const overrides of [
        { parent_id: "agent-y" },
        { session_id: "agent-y" },
        { continued_from: "agent-y" },
      ] satisfies Partial<JobSpec>[]) {
        const spec = continuationSpec(test.workspace, "agent-x", overrides)
        // Never published...
        const persisted = await persistJobSpec(store, { env: test.env, jobID: id, directory: test.workspace, spec })
        expect(persisted.status).toBe("error")
        // ...and never trusted when found on disk either.
        writeRawJournal(grokJournalFilePath(test.env, test.workspace, id).file, spec)
        const read = await store.read({ jobID: id, directory: test.workspace })
        expect(read.ok).toBe(false)
        unlinkSync(grokJournalFilePath(test.env, test.workspace, id).file)
      }
    } finally {
      test.cleanup()
    }
  })

  it("refuses a continuation published outside the continuation namespace", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const persisted = await persistJobSpec(store, {
        env: test.env,
        jobID: "agent-a",
        directory: test.workspace,
        spec: continuationSpec(test.workspace, "agent-a"),
      })
      expect(persisted.status).toBe("error")
    } finally {
      test.cleanup()
    }
  })

  it("binds an existing continuation to the intended resume instead of reporting exists", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const id = sha256Hex("tu-shared")
      const toA = continuationSpec(test.workspace, "agent-a")
      const toB = continuationSpec(test.workspace, "agent-b")
      const first = await persistJobSpec(store, { env: test.env, jobID: id, directory: test.workspace, spec: toA })
      expect(first.status).toBe("written")
      // The same resume is idempotent...
      expect((await persistJobSpec(store, { env: test.env, jobID: id, directory: test.workspace, spec: toA })).status).toBe(
        "exists",
      )
      // ...but a foreign (internally consistent) continuation under the same
      // name must not suppress the intended continuation write.
      const other = await persistJobSpec(store, { env: test.env, jobID: id, directory: test.workspace, spec: toB })
      expect(other.status).toBe("error")
      expect(readJobSpecLines(grokJournalFilePath(test.env, test.workspace, id).file)).toHaveLength(1)
    } finally {
      test.cleanup()
    }
  })
})

describe("root-shaped specs under the continuation namespace", () => {
  /** A root-shaped spec (no continuation markers) whose parent_id names its own 64-hex file. */
  function shaKeyedRoot(workspace: string, id: string): JobSpec {
    return rootSpec(workspace, id)
  }

  it("refuses a root-shaped spec under a continuation name on store.read and readJobSpec", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const id = sha256Hex("tu-sha-root")
      writeRawJournal(grokJournalFilePath(test.env, test.workspace, id).file, shaKeyedRoot(test.workspace, id))

      const read = await store.read({ jobID: id, directory: test.workspace })
      expect(read.ok).toBe(false)
      const spec = await readJobSpec(store, { jobID: id, directory: test.workspace })
      expect(spec.spec).toBeUndefined()
      expect(spec.error ?? "").toContain("continuation name")
    } finally {
      test.cleanup()
    }
  })

  it("refuses to publish a root-shaped spec under a continuation name", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const id = sha256Hex("tu-sha-root")
      const persisted = await persistJobSpec(store, {
        env: test.env,
        jobID: id,
        directory: test.workspace,
        spec: shaKeyedRoot(test.workspace, id),
      })
      expect(persisted.status).toBe("error")
      expect(() => statSync(grokJournalFilePath(test.env, test.workspace, id).file)).toThrow()
    } finally {
      test.cleanup()
    }
  })

  it("refuses a root-shaped spec that wins the publish race (EEXIST re-read) under a continuation name", async () => {
    const test = createHookTestEnv()
    try {
      const real = createGrokJournalStore(test.env)
      const id = sha256Hex("tu-sha-race")
      const file = grokJournalFilePath(test.env, test.workspace, id).file
      let reads = 0
      // The intended continuation is valid; the pre-publish read sees an empty
      // journal, then a foreign root-shaped body takes the name before the publish.
      const racing = Object.create(real, {
        read: {
          value: async (input: { readonly jobID: string; readonly directory: string }): Promise<PortResult<ReadonlyArray<JournalRecord>>> => {
            reads += 1
            if (reads === 1) {
              writeRawJournal(file, shaKeyedRoot(test.workspace, id))
              return { ok: true, value: [] }
            }
            return real.read(input)
          },
        },
      }) as typeof real
      const persisted = await persistJobSpec(racing, {
        env: test.env,
        jobID: id,
        directory: test.workspace,
        spec: continuationSpec(test.workspace, "agent-a"),
      })
      expect(reads).toBe(2)
      expect(persisted.status).toBe("error")
      // The re-read itself refused the body on identity, not merely on binding.
      expect(persisted.status === "error" ? persisted.error : "").toContain("continuation name")
    } finally {
      test.cleanup()
    }
  })
})
