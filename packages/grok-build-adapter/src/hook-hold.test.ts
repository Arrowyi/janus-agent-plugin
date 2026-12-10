import { chmodSync, existsSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  HOLD_INFIX,
  HOLD_MAX_AGE_MS,
  RECLAIM_INFIX,
  holdFileName,
  holdPrefixForOwner,
  holdsDirectory,
  pinRootJournal,
  projectJournalDir,
  readHeldJobRecords,
  reclaimAbandonedHolds,
  releaseResumeHold,
} from "./hook-hold.ts"
import {
  buildGrokJobSpec,
  createGrokJournalStore,
  grokJournalFilePath,
  persistJobSpec,
  readJobSpec,
} from "./hook-journal.ts"
import { sha256Hex } from "./hook-paths.ts"
import { createHookTestEnv } from "./hook-test-support.ts"

const NOW = Date.now()

async function seedRoot(env: NodeJS.ProcessEnv, workspace: string, jobID: string): Promise<string> {
  const store = createGrokJournalStore(env)
  const result = await persistJobSpec(store, {
    env,
    jobID,
    directory: workspace,
    spec: buildGrokJobSpec({
      jobID,
      role: "tech-lead",
      agentName: "janus-agent-tech-lead",
      model: "glm-5.3",
      prompt: "",
      parentID: jobID,
      directory: workspace,
      createdAt: 1,
    }),
  })
  expect(result.status).toBe("written")
  return grokJournalFilePath(env, workspace, jobID).file
}

describe("pinned-evidence holds", () => {
  it("registers link-or-ENOENT and never inspects or removes a cross-actor flag", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-root")
      const projectDir = projectJournalDir(test.env, test.workspace)
      // A legacy flag-shaped name and an unrelated file must be observationally
      // irrelevant: registration cannot check, wait on, or withdraw them.
      const legacyFlag = join(projectDir, `${sha256Hex("agent-root")}.sweep`)
      writeFileSync(legacyFlag, "legacy-owner\n", "utf8")
      const unrelated = join(projectDir, "unrelated.jsonl")
      writeFileSync(unrelated, "", "utf8")
      const before = readdirSync(projectDir).sort()

      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-root",
        toolUseID: "tu-mine",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      // Registration adds only the holds directory: nothing is removed, no new
      // top-level coordination name is written and the legacy flag is untouched.
      expect(readdirSync(projectDir).sort()).toEqual([...before, "holds"].sort())
      expect(readFileSync(legacyFlag, "utf8")).toBe("legacy-owner\n")
      expect(readdirSync(holdsDirectory(projectDir))).toHaveLength(1)

      // A duplicate event for the same launch is idempotent and still removes
      // nothing (its own hold name embeds its own toolUseId hash).
      expect(
        (
          await pinRootJournal({
            env: test.env,
            directory: test.workspace,
            rootID: "agent-root",
            toolUseID: "tu-mine",
            now: NOW,
          })
        ).ok,
      ).toBe(true)
      expect(readFileSync(legacyFlag, "utf8")).toBe("legacy-owner\n")

      // A missing root is a bounded, honest ENOENT denial even while a legacy
      // flag-shaped name sits beside it (no backoff, no retry-until-clear).
      const missing = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-swept",
        toolUseID: "tu-swept",
        now: NOW,
      })
      expect(missing.ok).toBe(false)
      if (!missing.ok) expect(missing.reason).toContain("missing")
      expect(readdirSync(projectDir).sort()).toEqual([...before, "holds"].sort())
    } finally {
      test.cleanup()
    }
  })

  it("removes only self-owned hold names, never a foreign hold or quarantine", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-root")
      await seedRoot(test.env, test.workspace, "agent-other")
      const projectDir = projectJournalDir(test.env, test.workspace)
      const holds = holdsDirectory(projectDir)

      const own = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-root",
        toolUseID: "tu-mine",
        now: NOW,
      })
      // A competing launch of the same root and another root's hold.
      const foreign = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-root",
        toolUseID: "tu-foreign",
        now: NOW,
      })
      const otherRoot = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-other",
        toolUseID: "tu-mine",
        now: NOW,
      })
      expect(own.ok && foreign.ok && otherRoot.ok).toBe(true)
      if (!own.ok || !foreign.ok || !otherRoot.ok) return

      // A young quarantine left by a foreign reclaimer is not ours to remove.
      const foreignQuarantine = join(
        holds,
        `${holdFileName({ rootID: "agent-root", toolUseID: "tu-ghost", now: NOW, nonce: "ghost" })}${RECLAIM_INFIX}ghost`,
      )
      writeFileSync(foreignQuarantine, "quarantined\n", "utf8")
      // Names that encode no hold registration are foreign, whatever their age.
      const foreignArtifact = join(holds, "foreign-artifact.jsonl")
      writeFileSync(foreignArtifact, "not-a-hold\n", "utf8")
      const foreignReclaimName = join(holds, `mystery${RECLAIM_INFIX}abc`)
      writeFileSync(foreignReclaimName, "not-ours\n", "utf8")

      await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-root",
        toolUseID: "tu-mine",
      })
      expect(existsSync(own.path)).toBe(false)
      expect(existsSync(foreign.path)).toBe(true)
      expect(existsSync(otherRoot.path)).toBe(true)
      expect(existsSync(foreignQuarantine)).toBe(true)
      // The canonical name was present, so the release never re-linked anything.
      expect(existsSync(grokJournalFilePath(test.env, test.workspace, "agent-root").file)).toBe(true)

      // A reclaim pass at the registration time leaves every young hold alone.
      expect(await reclaimAbandonedHolds({ projectDir, now: NOW, referencedRootHashes: new Set() })).toEqual([])
      expect(existsSync(foreign.path)).toBe(true)
      expect(existsSync(otherRoot.path)).toBe(true)
      expect(existsSync(foreignQuarantine)).toBe(true)

      // Even long after the 24h window, a name that encodes no hold
      // registration is a foreign artifact and is never removed.
      await reclaimAbandonedHolds({ projectDir, now: NOW + HOLD_MAX_AGE_MS * 2, referencedRootHashes: new Set() })
      expect(readFileSync(foreignArtifact, "utf8")).toBe("not-a-hold\n")
      expect(readFileSync(foreignReclaimName, "utf8")).toBe("not-ours\n")
    } finally {
      test.cleanup()
    }
  })

  it("reclaims an abandoned hold after 24h, removes exactly its own on completion, and preserves the torn-canonical advisory", async () => {
    const test = createHookTestEnv()
    try {
      // 1. An abandoned (crashed) hold is reclaimed through a quarantine rename.
      // Its own name records the registration time, so an old registration is
      // reclaimed without mutating a shared inode mtime.
      await seedRoot(test.env, test.workspace, "agent-crash")
      const crashed = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-crash",
        toolUseID: "tu-crash",
        now: NOW - HOLD_MAX_AGE_MS - 60_000,
      })
      expect(crashed.ok).toBe(true)
      if (!crashed.ok) return
      const reclaimed = await reclaimAbandonedHolds({
        projectDir: projectJournalDir(test.env, test.workspace),
        now: NOW,
        referencedRootHashes: new Set(),
      })
      expect(reclaimed).toHaveLength(1)
      expect(existsSync(crashed.path)).toBe(false)
      expect(readdirSync(holdsDirectory(projectJournalDir(test.env, test.workspace)))).toEqual([])
      expect(existsSync(grokJournalFilePath(test.env, test.workspace, "agent-crash").file)).toBe(true)

      // 2. Completion stops protecting through exactly its own hold (refreshed
      // as the durable backup), never a sibling launch's.
      await seedRoot(test.env, test.workspace, "agent-shared")
      const mine = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-shared",
        toolUseID: "tu-a",
        now: NOW,
      })
      const sibling = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-shared",
        toolUseID: "tu-b",
        now: NOW,
      })
      expect(mine.ok && sibling.ok).toBe(true)
      if (!mine.ok || !sibling.ok) return
      await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-shared",
        toolUseID: "tu-a",
      })
      expect(existsSync(mine.path)).toBe(false)
      expect(existsSync(sibling.path)).toBe(true)
      expect(
        readdirSync(holdsDirectory(projectJournalDir(test.env, test.workspace))).filter((name) =>
          name.startsWith(holdPrefixForOwner("agent-shared", "tu-b")),
        ),
      ).toHaveLength(1)

      // 3. A canonical file that exists with a torn body keeps its advisory
      // error state: the hold fallback never masks it.
      await seedRoot(test.env, test.workspace, "agent-torn")
      const tornPin = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-torn",
        toolUseID: "tu-torn",
        now: NOW,
      })
      expect(tornPin.ok).toBe(true)
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-torn").file
      const { unlinkSync } = await import("node:fs")
      unlinkSync(canonical)
      writeFileSync(canonical, "{ not json\n", "utf8")
      const store = createGrokJournalStore(test.env)
      const tornRead = await readJobSpec(store, { jobID: "agent-torn", directory: test.workspace })
      expect(tornRead.error).toBeDefined()
      expect(tornRead.spec).toBeUndefined()
      const appended = await persistJobSpec(store, {
        env: test.env,
        jobID: "agent-torn",
        directory: test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-torn",
          role: "tech-lead",
          agentName: "janus-agent-tech-lead",
          model: "glm-5.3",
          prompt: "",
          parentID: "agent-torn",
          directory: test.workspace,
          createdAt: 1,
        }),
      })
      expect(appended.status).toBe("error")

      // 4. With the canonical name gone, every read falls back to the hold.
      unlinkSync(canonical)
      const heldRead = await readJobSpec(store, { jobID: "agent-torn", directory: test.workspace })
      expect(heldRead.spec?.role).toBe("tech-lead")
      const heldRecords = await readHeldJobRecords(test.env, test.workspace, "agent-torn")
      expect(heldRecords?.ok).toBe(true)
      expect(readdirSync(holdsDirectory(projectJournalDir(test.env, test.workspace))).some((name) =>
        name.includes(HOLD_INFIX),
      )).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("refuses to release when the holds directory cannot be listed (only ENOENT is empty)", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-unreadable")
      const projectDir = projectJournalDir(test.env, test.workspace)
      const holds = holdsDirectory(projectDir)
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-unreadable",
        toolUseID: "tu-unreadable",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)

      // An EACCES on the holds directory must not read as "no own holds".
      chmodSync(holds, 0o000)
      let released: Awaited<ReturnType<typeof releaseResumeHold>>
      try {
        released = await releaseResumeHold({
          env: test.env,
          directory: test.workspace,
          rootID: "agent-unreadable",
          toolUseID: "tu-unreadable",
        })
      } finally {
        chmodSync(holds, 0o700)
      }
      expect(released.ok).toBe(false)
      if (!released.ok) expect(released.reason).toContain("EACCES")
      // The existing hold is untouched: nothing was released on a failed listing.
      const remaining = readdirSync(holds)
      expect(remaining).toHaveLength(1)

      // ENOENT stays the one honest empty listing: no holds means nothing to release.
      unlinkSync(join(holds, remaining[0] as string))
      rmdirSync(holds)
      const missing = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-unreadable",
        toolUseID: "tu-unreadable",
      })
      expect(missing.ok).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("releases nothing until the canonical body is proven, and keeps a durable backup", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-fail")
      const projectDir = projectJournalDir(test.env, test.workspace)
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-fail").file
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-fail",
        toolUseID: "tu-fail",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      if (!pinned.ok) return

      // 1) A non-EEXIST restore failure (EACCES/EIO/...) releases nothing: the
      // held copy is the only good copy and must survive the failure.
      unlinkSync(canonical)
      const ioFailure = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-fail",
        toolUseID: "tu-fail",
        linkFile: async () => {
          throw Object.assign(new Error("I/O error"), { code: "EIO" })
        },
      })
      expect(ioFailure.ok).toBe(false)
      if (!ioFailure.ok) expect(ioFailure.reason).toContain("I/O error")
      expect(existsSync(pinned.path)).toBe(true)
      expect(existsSync(canonical)).toBe(false)
      expect((await readHeldJobRecords(test.env, test.workspace, "agent-fail"))?.ok).toBe(true)

      // 2) EEXIST with a torn canonical: release is refused, the torn bytes are
      // never overwritten and the held copy is never discarded.
      writeFileSync(canonical, "{ not json", "utf8")
      const torn = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-fail",
        toolUseID: "tu-fail",
      })
      expect(torn.ok).toBe(false)
      if (!torn.ok) expect(torn.reason).toContain("unterminated")
      expect(existsSync(pinned.path)).toBe(true)
      expect(readFileSync(canonical, "utf8")).toBe("{ not json")

      // 3) A successful restore retains exactly one refreshed backup hold.
      unlinkSync(canonical)
      const restored = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-fail",
        toolUseID: "tu-fail",
        now: NOW,
      })
      expect(restored.ok).toBe(true)
      const read = await readJobSpec(createGrokJournalStore(test.env), { jobID: "agent-fail", directory: test.workspace })
      expect(read.spec?.role).toBe("tech-lead")
      const holds = readdirSync(holdsDirectory(projectDir))
      expect(holds).toHaveLength(1)
      expect(holds[0] as string).toContain(`${sha256Hex("agent-fail")}.hold-${sha256Hex("tu-fail")}-${NOW}-`)
      expect(existsSync(pinned.path)).toBe(false) // Renamed to the backup name.
    } finally {
      test.cleanup()
    }
  })

  it("keeps every hold when the filesystem denies the restore link", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-denied")
      const projectDir = projectJournalDir(test.env, test.workspace)
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-denied").file
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-denied",
        toolUseID: "tu-denied",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      if (!pinned.ok) return
      unlinkSync(canonical)

      // A real EACCES from `link(2)`: the journal directory is read-only for the
      // restore. The only good copy stays held and the failure is reportable.
      chmodSync(projectDir, 0o500)
      let denied: Awaited<ReturnType<typeof releaseResumeHold>>
      try {
        denied = await releaseResumeHold({
          env: test.env,
          directory: test.workspace,
          rootID: "agent-denied",
          toolUseID: "tu-denied",
        })
      } finally {
        chmodSync(projectDir, 0o700)
      }
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.reason).toContain("EACCES")
      expect(existsSync(pinned.path)).toBe(true)
      expect(existsSync(canonical)).toBe(false)
      expect((await readHeldJobRecords(test.env, test.workspace, "agent-denied"))?.ok).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("refuses a canonical whose schema-valid body belongs to another root or carries many specs", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-a")
      await seedRoot(test.env, test.workspace, "agent-b")
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      const ownBody = readFileSync(canonical, "utf8")
      const foreignBody = readFileSync(grokJournalFilePath(test.env, test.workspace, "agent-b").file, "utf8")
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      if (!pinned.ok) return

      // 1) A complete, schema-valid JobSpec of another root occupies the name:
      // it is NOT the root's authoritative spec, so release is refused and the
      // held copy is kept; reads never expose the foreign root.
      unlinkSync(canonical)
      writeFileSync(canonical, foreignBody, "utf8")
      const foreign = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
      })
      expect(foreign.ok).toBe(false)
      if (!foreign.ok) expect(foreign.reason).toContain("agent-b")
      expect(existsSync(pinned.path)).toBe(true)
      const store = createGrokJournalStore(test.env)
      const foreignRead = await readJobSpec(store, { jobID: "agent-a", directory: test.workspace })
      expect(foreignRead.error).toBeDefined()
      expect(foreignRead.spec).toBeUndefined()
      expect(
        (
          await persistJobSpec(store, {
            env: test.env,
            jobID: "agent-a",
            directory: test.workspace,
            spec: buildGrokJobSpec({
              jobID: "agent-a",
              role: "tech-lead",
              agentName: "janus-agent-tech-lead",
              model: "glm-5.3",
              prompt: "",
              parentID: "agent-a",
              directory: test.workspace,
              createdAt: 2,
            }),
          })
        ).status,
      ).toBe("error")

      // 2) Two authoritative specs in one body are refused as well.
      unlinkSync(canonical)
      writeFileSync(canonical, `${ownBody}${foreignBody}`, "utf8")
      const multi = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
      })
      expect(multi.ok).toBe(false)
      if (!multi.ok) expect(multi.reason).toContain("JobSpec")
      expect(existsSync(pinned.path)).toBe(true)
      expect((await readJobSpec(store, { jobID: "agent-a", directory: test.workspace })).error).toBeDefined()
    } finally {
      test.cleanup()
    }
  })

  it("promotes a later resume only from a held copy that is authoritative for the root", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-a")
      await seedRoot(test.env, test.workspace, "agent-b")
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      writeFileSync(canonical, readFileSync(grokJournalFilePath(test.env, test.workspace, "agent-b").file, "utf8"), "utf8")
      // This launch pins the foreign inode (the name is all `link` proves).
      const foreignPin = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-foreign-pin",
        now: NOW,
      })
      expect(foreignPin.ok).toBe(true)
      unlinkSync(canonical)

      // A later resume finds only that foreign held body: promotion is refused.
      const promotion = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-next",
        now: NOW,
      })
      expect(promotion.ok).toBe(false)
      if (!promotion.ok) expect(promotion.reason).toContain("no valid held copy")
    } finally {
      test.cleanup()
    }
  })
})

describe("hold lifecycle against references and canonical identity", () => {
  it("never reclaims a hold of a still-referenced root, even while its canonical name exists", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-ref")
      const projectDir = projectJournalDir(test.env, test.workspace)
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-ref",
        toolUseID: "tu-ref",
        now: NOW - HOLD_MAX_AGE_MS - 60_000,
      })
      expect(pinned.ok).toBe(true)
      if (!pinned.ok) return

      // Canonical presence at decision time is not durable evidence: a sweep
      // that already decided to unlink the name can land after this reclaim.
      const kept = await reclaimAbandonedHolds({
        projectDir,
        now: NOW,
        referencedRootHashes: new Set([sha256Hex("agent-ref")]),
      })
      expect(kept).toEqual([])
      expect(existsSync(pinned.path)).toBe(true)

      // Once nothing references the root, the aged hold follows the age bound.
      const reclaimed = await reclaimAbandonedHolds({ projectDir, now: NOW, referencedRootHashes: new Set() })
      expect(reclaimed).toHaveLength(1)
      expect(existsSync(pinned.path)).toBe(false)
    } finally {
      test.cleanup()
    }
  })

  it("never links an unproven held body into the canonical name when restoring", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-a")
      await seedRoot(test.env, test.workspace, "agent-b")
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      const foreignBody = readFileSync(grokJournalFilePath(test.env, test.workspace, "agent-b").file, "utf8")
      unlinkSync(canonical)
      writeFileSync(canonical, foreignBody, "utf8")
      // The launch pinned the name, which only proves the name existed.
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
        now: NOW,
      })
      expect(pinned.ok).toBe(true)
      if (!pinned.ok) return
      unlinkSync(canonical)

      const released = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
      })
      expect(released.ok).toBe(false)
      // Refusal leaves the canonical name free for a legitimate publisher.
      expect(existsSync(canonical)).toBe(false)
      expect(existsSync(pinned.path)).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("restores and backs up from the newest VALID own hold when a newer own hold is foreign", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-a")
      await seedRoot(test.env, test.workspace, "agent-b")
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      const foreignBody = readFileSync(grokJournalFilePath(test.env, test.workspace, "agent-b").file, "utf8")
      const valid = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
        now: NOW,
      })
      expect(valid.ok).toBe(true)
      unlinkSync(canonical)
      writeFileSync(canonical, foreignBody, "utf8")
      const foreign = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
        now: NOW + 1,
      })
      expect(foreign.ok).toBe(true)
      unlinkSync(canonical)

      const released = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-a",
        now: NOW + 2,
      })
      expect(released.ok).toBe(true)
      const read = await readJobSpec(createGrokJournalStore(test.env), { jobID: "agent-a", directory: test.workspace })
      expect(read.error).toBeUndefined()
      expect(read.spec?.parent_id).toBe("agent-a")
      // The retained backup is the valid copy, and the foreign hold is gone.
      const held = readdirSync(holdsDirectory(projectJournalDir(test.env, test.workspace)))
      expect(held).toHaveLength(1)
      const heldRead = await readHeldJobRecords(test.env, test.workspace, "agent-a")
      expect(heldRead?.ok).toBe(true)
    } finally {
      test.cleanup()
    }
  })

  it("restores the canonical from another launch's proven backup when no own hold is proven", async () => {
    const test = createHookTestEnv()
    try {
      await seedRoot(test.env, test.workspace, "agent-a")
      await seedRoot(test.env, test.workspace, "agent-b")
      const canonical = grokJournalFilePath(test.env, test.workspace, "agent-a").file
      const foreignBody = readFileSync(grokJournalFilePath(test.env, test.workspace, "agent-b").file, "utf8")
      // Launch 1 completes and keeps its durable backup.
      await pinRootJournal({ env: test.env, directory: test.workspace, rootID: "agent-a", toolUseID: "tu-1", now: NOW })
      expect(
        (await releaseResumeHold({ env: test.env, directory: test.workspace, rootID: "agent-a", toolUseID: "tu-1", now: NOW })).ok,
      ).toBe(true)
      // The canonical name is later taken by a foreign body, which launch 2 pins
      // (the pin only proves the name existed) before the name is removed again.
      unlinkSync(canonical)
      writeFileSync(canonical, foreignBody, "utf8")
      const pinned = await pinRootJournal({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-2",
        now: NOW + 1,
      })
      expect(pinned.ok).toBe(true)
      unlinkSync(canonical)

      // Launch 2's own hold carries no evidence of the root, but launch 1's
      // backup is a proven source for the restore.
      const released = await releaseResumeHold({
        env: test.env,
        directory: test.workspace,
        rootID: "agent-a",
        toolUseID: "tu-2",
        now: NOW + 2,
      })
      expect(released.ok).toBe(true)
      const read = await readJobSpec(createGrokJournalStore(test.env), { jobID: "agent-a", directory: test.workspace })
      expect(read.error).toBeUndefined()
      expect(read.spec?.parent_id).toBe("agent-a")
      expect(readFileSync(canonical, "utf8").length).toBeGreaterThan(0)
      // The first launch's backup is untouched; launch 2 backed up the restored
      // canonical under its own name and dropped its unproven hold.
      const held = readdirSync(holdsDirectory(projectJournalDir(test.env, test.workspace)))
      expect(held.filter((name) => name.startsWith(holdPrefixForOwner("agent-a", "tu-1")))).toHaveLength(1)
      const own = held.filter((name) => name.startsWith(holdPrefixForOwner("agent-a", "tu-2")))
      expect(own).toHaveLength(1)
      expect(own[0] as string).toContain(`-${NOW + 2}-`)
    } finally {
      test.cleanup()
    }
  })
})
