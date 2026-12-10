import { existsSync, mkdirSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  buildGrokJobSpec,
  createGrokJournalStore,
  grokJournalFilePath,
  persistJobSpec,
  readJobSpec,
} from "./hook-journal.ts"
import {
  GROK_JOURNAL_RETENTION_MS,
  GROK_ACTIVE_MAX_AGE_MS,
  resolveGrokActiveRoot,
  resolveGrokJournalRoot,
  resolveGrokSweepStampPath,
  sha256Hex,
} from "./hook-paths.ts"
import { HOLD_MAX_AGE_MS, pinRootJournal, releaseResumeHold } from "./hook-hold.ts"
import { correlationPath, readCorrelation, writeCorrelation } from "./hook-correlation.ts"
import { runGrokHookEvent } from "./hook-runner.ts"
import { runGrokSweep, sweepIsDue } from "./hook-sweep.ts"
import { agentStop, createHookTestEnv } from "./hook-test-support.ts"

const NOW = Date.now()

/** Continuation journals live under `sha256(tool_use_id)` names (the continuation namespace). */
const CONTINUATION = sha256Hex("tu-continuation")
const CONTINUATION_X = sha256Hex("tu-continuation-x")

describe("bounded sweeps", () => {
  it("deletes stale correlations and unreferenced aged journals, and gates to hourly", async () => {
    const test = createHookTestEnv()
    try {
      const activeRoot = resolveGrokActiveRoot(test.env)
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(activeRoot, test.projectID)
      mkdirSync(projectDir, { recursive: true })

      const staleCorrelation = join(projectDir, "stale.json")
      writeFileSync(staleCorrelation, "{}\n", "utf8")
      const old = new Date(NOW - GROK_ACTIVE_MAX_AGE_MS - 60_000)
      utimesSync(staleCorrelation, old, old)
      const liveCorrelation = join(projectDir, "live.json")
      writeFileSync(liveCorrelation, "{}\n", "utf8")

      const store = createGrokJournalStore(test.env)
      const write = async (jobID: string, continuationOf?: string): Promise<string> => {
        await persistJobSpec(store, {
          env: test.env,
          jobID,
          directory: test.workspace,
          spec: buildGrokJobSpec({
            jobID,
            role: "tech-lead",
            agentName: "janus-agent-tech-lead",
            model: "glm-5.3",
            prompt: "",
            parentID: continuationOf ?? jobID,
            directory: test.workspace,
            createdAt: 1,
            ...(continuationOf !== undefined ? { continuationOf } : {}),
          }),
        })
        return join(journalRoot, test.projectID, `${jobID}.jsonl`)
      }
      const agedRoot = await write("aged-root")
      const referencedRoot = await write("referenced-root")
      await write(CONTINUATION, "referenced-root")
      const recent = await write("recent")
      const journalOld = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(agedRoot, journalOld, journalOld)
      utimesSync(referencedRoot, journalOld, journalOld)
      utimesSync(recent, new Date(NOW - 1000), new Date(NOW - 1000))

      expect(await sweepIsDue(resolveGrokSweepStampPath(test.env), NOW)).toBe(true)
      const first = await runGrokSweep({ env: test.env, now: NOW })
      expect(first.skipped).toBe(false)
      expect(first.journalDeletionSkipped).toBe(false)
      expect(first.activeDeleted).toEqual([join(test.projectID, "stale.json")])
      expect(first.journalDeleted).toEqual([join(test.projectID, "aged-root.jsonl")])

      // Referenced root is kept, the live correlation is kept.
      expect(readdirSync(join(journalRoot, test.projectID)).sort()).toEqual(
        [`${CONTINUATION}.jsonl`, "recent.jsonl", "referenced-root.jsonl"].sort(),
      )
      expect(readdirSync(projectDir)).toEqual(["live.json"])

      expect(await sweepIsDue(resolveGrokSweepStampPath(test.env), NOW + 60_000)).toBe(false)
      expect((await runGrokSweep({ env: test.env, now: NOW + 60_000 })).skipped).toBe(true)
      expect((await runGrokSweep({ env: test.env, now: NOW + 60_000, force: true })).skipped).toBe(false)
    } finally {
      test.cleanup()
    }
  })

  it("fails safe: unreadable or corrupt reference evidence aborts the >30d deletion pass", async () => {
    const test = createHookTestEnv()
    try {
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(journalRoot, test.projectID)
      const store = createGrokJournalStore(test.env)
      const write = async (jobID: string): Promise<string> => {
        await persistJobSpec(store, {
          env: test.env,
          jobID,
          directory: test.workspace,
          spec: buildGrokJobSpec({
            jobID,
            role: "tech-lead",
            agentName: "janus-agent-tech-lead",
            model: "glm-5.3",
            prompt: "",
            parentID: jobID,
            directory: test.workspace,
            createdAt: 1,
          }),
        })
        return join(projectDir, `${jobID}.jsonl`)
      }
      const agedRoot = await write("aged-root")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(agedRoot, old, old)

      // A corrupt continuation could reference any root: deletion must abort.
      const corrupt = join(projectDir, "corrupt-continuation.jsonl")
      writeFileSync(corrupt, "{ not json\n", "utf8")

      // The bounded 24h active sweep still runs.
      const activeDir = join(resolveGrokActiveRoot(test.env), test.projectID)
      mkdirSync(activeDir, { recursive: true })
      const staleCorrelation = join(activeDir, "stale.json")
      writeFileSync(staleCorrelation, "{}\n", "utf8")
      const activeOld = new Date(NOW - GROK_ACTIVE_MAX_AGE_MS - 60_000)
      utimesSync(staleCorrelation, activeOld, activeOld)

      const blocked = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(blocked.journalDeletionSkipped).toBe(true)
      expect(blocked.journalDeleted).toEqual([])
      expect(blocked.activeDeleted).toEqual([join(test.projectID, "stale.json")])
      expect(readdirSync(projectDir)).toContain("aged-root.jsonl")

      // With complete evidence the aged unreferenced root is deleted.
      const { unlinkSync } = await import("node:fs")
      unlinkSync(corrupt)
      const complete = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(complete.journalDeletionSkipped).toBe(false)
      expect(complete.journalDeleted).toEqual([join(test.projectID, "aged-root.jsonl")])
    } finally {
      test.cleanup()
    }
  })

  it("aborts the deletion of a root referenced only by an unterminated continuation record", async () => {
    const test = createHookTestEnv()
    try {
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(journalRoot, test.projectID)
      const store = createGrokJournalStore(test.env)
      await persistJobSpec(store, {
        env: test.env,
        jobID: "aged-root",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "aged-root",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "aged-root",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      const aged = join(projectDir, "aged-root.jsonl")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      // A torn continuation (no terminating newline) still names the aged root.
      writeFileSync(
        join(projectDir, `${sha256Hex("tu-torn")}.jsonl`),
        JSON.stringify({ kind: "job-spec", continued_from: "aged-root" }),
        "utf8",
      )

      const result = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(result.journalDeletionSkipped).toBe(true)
      expect(result.journalDeleted).toEqual([])
      expect(existsSync(aged)).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("aborts when a valid complete record is followed by an unterminated reference-bearing fragment", async () => {
    const test = createHookTestEnv()
    try {
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(journalRoot, test.projectID)
      const store = createGrokJournalStore(test.env)
      await persistJobSpec(store, {
        env: test.env,
        jobID: "aged-root",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "aged-root",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "aged-root",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      const aged = join(projectDir, "aged-root.jsonl")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      // One complete, reference-free record, then a torn fragment naming the root.
      writeFileSync(
        join(projectDir, `${sha256Hex("tu-tail")}.jsonl`),
        `${JSON.stringify({ kind: "task-event" })}\n${JSON.stringify({ kind: "job-spec", continued_from: "aged-root" })}`,
        "utf8",
      )

      const result = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(result.journalDeletionSkipped).toBe(true)
      expect(result.journalDeleted).toEqual([])
      expect(existsSync(aged)).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("keeps an aged root when a live resume reference appears after the initial scan", async () => {
    const test = createHookTestEnv()
    try {
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(journalRoot, test.projectID)
      const store = createGrokJournalStore(test.env)
      await persistJobSpec(store, {
        env: test.env,
        jobID: "aged-root",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "aged-root",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "aged-root",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      const aged = join(projectDir, "aged-root.jsonl")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      let interleaved = false
      const result = await runGrokSweep({
        env: test.env,
        now: NOW,
        force: true,
        onBeforeJournalDelete: async (candidate) => {
          if (candidate.jobID !== "aged-root" || interleaved) return
          interleaved = true
          // The real writer's path: pin the root inode and record its
          // correlation AFTER the initial scan.
          const reference = await pinRootJournal({
            env: test.env,
            directory: test.workspace,
            rootID: "aged-root",
            toolUseID: "tu-late-resume",
            now: NOW,
          })
          expect(reference.ok).toBe(true)
          await writeCorrelation(test.activeRoot, test.projectID, {
            v: 1,
            kind: "janus",
            tool_use_id: "tu-late-resume",
            subagent_type: "janus-agent-code-engineer-junior",
            project_id: test.projectID,
            workspace: test.workspace,
            created_at: NOW,
            role: "code-engineer-junior",
            resume_agent_id: "aged-root",
            model: "glm-5.3-flash",
          })
        },
      })
      expect(interleaved).toBe(true)
      expect(result.journalDeleted).toEqual([])
      expect(readdirSync(projectDir)).toContain("aged-root.jsonl")
    } finally {
      test.cleanup()
    }
  })

  it("keeps a touched root and a referenced root, and keeps pinned evidence readable after the canonical unlink", async () => {
    const test = createHookTestEnv()
    try {
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(journalRoot, test.projectID)
      const store = createGrokJournalStore(test.env)
      const write = async (jobID: string, continuationOf?: string): Promise<string> => {
        await persistJobSpec(store, {
          env: test.env,
          jobID,
          directory: test.workspace,
          spec: buildGrokJobSpec({
            jobID,
            role: "tech-lead",
            agentName: "janus-agent-tech-lead",
            model: "glm-5.3",
            prompt: "",
            parentID: continuationOf ?? jobID,
            directory: test.workspace,
            createdAt: 1,
            ...(continuationOf !== undefined ? { continuationOf } : {}),
          }),
        })
        return join(projectDir, `${jobID}.jsonl`)
      }
      const referenced = await write("referenced")
      await write(CONTINUATION, "referenced")
      const touched = await write("touched")
      const pinnedRoot = await write("pinned-root")
      const deletable = await write("deletable")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      for (const file of [referenced, touched, pinnedRoot, deletable]) utimesSync(file, old, old)
      // The resume path refreshes the root mtime BEFORE it records its
      // continuation, so a touched root is no longer a deletion candidate.
      utimesSync(touched, new Date(NOW), new Date(NOW))
      // A resume pins the root inode; the canonical name may still be unlinked,
      // but the evidence must survive under the hold.
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "pinned-root",
        toolUseID: "tu-pinned",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)

      const result = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(result.journalDeletionSkipped).toBe(false)
      expect([...result.journalDeleted].sort()).toEqual(
        [join(test.projectID, "deletable.jsonl"), join(test.projectID, "pinned-root.jsonl")].sort(),
      )
      expect(readdirSync(projectDir).filter((name) => name.endsWith(".jsonl")).sort()).toEqual(
        [`${CONTINUATION}.jsonl`, "referenced.jsonl", "touched.jsonl"].sort(),
      )
      // The canonical name is gone, the pinned evidence is not.
      const held = await readJobSpec(store, { jobID: "pinned-root", directory: test.workspace })
      expect(held.spec?.role).toBe("tech-lead")
      expect(held.spec?.model_chain).toEqual(["glm-5.3"])
    } finally {
      test.cleanup()
    }
  })

  it("lets a replacement sweep finish and a late unlink of a registered root stay harmless", async () => {
    const test = createHookTestEnv()
    try {
      const journalRoot = resolveGrokJournalRoot(test.env)
      const projectDir = join(journalRoot, test.projectID)
      const store = createGrokJournalStore(test.env)
      await persistJobSpec(store, {
        env: test.env,
        jobID: "aged-root",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "aged-root",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "aged-root",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      const aged = join(projectDir, "aged-root.jsonl")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      // A replacement sweep finishes without deleting: incomplete reference
      // evidence aborts the >30d pass (the bounded fail-safe gate).
      writeFileSync(join(projectDir, "corrupt.jsonl"), "{ not json\n", "utf8")
      const replacement = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(replacement.journalDeletionSkipped).toBe(true)
      expect(existsSync(aged)).toBe(true)
      const { unlinkSync } = await import("node:fs")
      unlinkSync(join(projectDir, "corrupt.jsonl"))

      // Registration now pins the inode.
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "aged-root",
        toolUseID: "tu-replacement",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      if (!pinned.ok) return

      // The original (stalled) sweep passed its checks earlier and now unlinks
      // the canonical name: harmless, the hold keeps the evidence.
      unlinkSync(aged)
      expect(existsSync(pinned.path)).toBe(true)
      const read = await readJobSpec(store, { jobID: "aged-root", directory: test.workspace })
      expect(read.spec?.role).toBe("tech-lead")
      expect(read.spec?.model_chain).toEqual(["glm-5.3"])
    } finally {
      test.cleanup()
    }
  })

  it("never ages away a backup that is the sole surviving copy of a referenced root", async () => {
    const test = createHookTestEnv()
    try {
      const store = createGrokJournalStore(test.env)
      const projectDir = join(resolveGrokJournalRoot(test.env), test.projectID)
      await persistJobSpec(store, {
        env: test.env,
        jobID: "agent-root",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-root",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "agent-root",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      // A continuation still references the root: that is the retention contract
      // the backup must obey, not the 24h hold-age bound.
      await persistJobSpec(store, {
        env: test.env,
        jobID: CONTINUATION_X,
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: CONTINUATION_X,
          role: "code-engineer-junior",
          agentName: "janus-agent-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "agent-root",
          directory: test.workspace,
          createdAt: 2,
          continuationOf: "agent-root",
        }),
      })

      // One resume pins and completes; a stalled sweep then unlinks the canonical,
      // so the durable backup is the root's only surviving copy.
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-root",
        toolUseID: "tu-one",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      const released = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-root",
        toolUseID: "tu-one",
        now: NOW,
      })
      expect(released.ok).toBe(true)
      unlinkSync(grokJournalFilePath(test.env, test.workspace, "agent-root").file)
      const holdsDir = join(projectDir, "holds")
      const backups = readdirSync(holdsDir)
      expect(backups).toHaveLength(1)

      // Past the hold-age window the referenced root's last copy survives.
      const later = NOW + HOLD_MAX_AGE_MS + 60_000
      const swept = await runGrokSweep({ env: test.env, now: later, force: true })
      expect(swept.journalDeletionSkipped).toBe(false)
      expect(readdirSync(holdsDir)).toEqual(backups)
      const stillReadable = await readJobSpec(store, { jobID: "agent-root", directory: test.workspace })
      expect(stillReadable.error).toBeUndefined()
      expect(stillReadable.spec?.role).toBe("tech-lead")

      // Once the reference itself is gone (its own retention contract), the aged
      // backup is no longer the last copy of a referenced root and is reclaimed.
      unlinkSync(join(projectDir, `${CONTINUATION_X}.jsonl`))
      await runGrokSweep({ env: test.env, now: later + 60_000, force: true })
      expect(existsSync(join(holdsDir, backups[0] as string))).toBe(false)
    } finally {
      test.cleanup()
    }
  })

  it("keeps an unstamped Janus correlation at stop and reclaims it only through the 24h active sweep", async () => {
    const test = createHookTestEnv()
    try {
      // The launch record exists but was never admitted (e.g. the subagentStart
      // guard denied after the preToolUse write-back).
      await writeCorrelation(test.activeRoot, test.projectID, {
        v: 1,
        kind: "janus",
        tool_use_id: "tu-unstamped",
        subagent_type: "janus-agent-code-engineer-junior",
        subagent_id: "sa-unstamped",
        project_id: test.projectID,
        workspace: test.workspace,
        created_at: NOW,
        role: "code-engineer-junior",
        model: "glm-5.3-flash",
      })
      const stop = await runGrokHookEvent(
        agentStop({
          subagentType: "janus-agent-code-engineer-junior",
          subagentID: "sa-unstamped",
          childConversationID: "agent-unstamped",
          workspace: test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        { env: test.env, now: () => NOW, journal: createGrokJournalStore(test.env) },
      )
      expect(stop.permission).toBe("allow")
      // No spec was recorded and the unstamped record survives the stop.
      expect(existsSync(join(resolveGrokJournalRoot(test.env), test.projectID, "agent-unstamped.jsonl"))).toBe(false)
      expect(await readCorrelation(test.activeRoot, test.projectID, "tu-unstamped")).toBeDefined()

      // The 24h active sweep reclaims it: an unadmitted record never counts as
      // live again, so it cannot keep a crashed session looking present.
      const path = correlationPath(test.activeRoot, test.projectID, "tu-unstamped")
      const old = new Date(NOW - GROK_ACTIVE_MAX_AGE_MS - 60_000)
      utimesSync(path, old, old)
      const result = await runGrokSweep({ env: test.env, now: NOW, force: true })
      expect(result.activeDeleted).toContain(join(test.projectID, `${sha256Hex("tu-unstamped")}.json`))
      expect(await readCorrelation(test.activeRoot, test.projectID, "tu-unstamped")).toBeUndefined()
    } finally {
      test.cleanup()
    }
  })
})
