/**
 * Bounded evidence sweeps for the Grok Build adapter.
 *
 * `subagentStop` (and, later, `bin/janus-grok sync`) calls the sweep, which is
 * rate-limited to once per hour by a stamp file so a burst of subagent stops
 * never scans the state tree repeatedly:
 *
 * - `grok-active/`: delete correlation files older than 24 hours (a crashed
 *   Janus launch must stop looking "live" eventually);
 * - `journal-grok/`: delete a journal older than 30 days only when nothing
 *   references it — a continuation `JobSpec` (`continued_from` / `session_id`)
 *   or a live correlation naming it as its resumed root. A pinned hold does not
 *   block the deletion; it keeps the inode readable under the hold
 *   (`hook-hold.ts`), so the canonical name is always safe to unlink.
 *   The sweep is rooted at `journal-grok/` and can never reach OpenCode's
 *   `journal/` directory.
 *
 * SAFETY (fail-safe only, never data loss):
 * - the >30d pass deletes only when the reference scan is COMPLETE; one
 *   unreadable or unparseable journal/correlation aborts it (the bounded 24h
 *   active sweep still runs), and hold reclamation is skipped as well because an
 *   unreadable reference could be the only thing keeping a root's last copy;
 * - every candidate is re-scanned for references immediately before deletion;
 * - a resume writer pins the root's inode with `link(2)` BEFORE its correlation
 *   exists (`hook-hold.ts`), so a canonical name deleted after the scan (or by
 *   a stalled sweep that decided earlier) leaves the evidence readable under
 *   the hold: a reference created after the initial scan can never be lost;
 * - completion releases its holds only after proving the canonical body, and
 *   keeps one refreshed backup hold, so the same stalled decision that unlinks
 *   the canonical after the launch completed still cannot destroy the root;
 * - a hold of a still-referenced root is never reclaimed by the hold-age bound,
 *   whether or not the canonical name exists at that moment (a sweep that
 *   already decided to unlink the canonical may land later, so presence is not
 *   a durable fact); the journal retention contract governs it, and a later
 *   resume promotes it back under its own name;
 * - the reference scan deliberately OVER-approximates: any continuation-shaped
 *   spec in any journal body counts as a reference, even one that identity
 *   (`hook-identity.ts`) would refuse to read, because retaining is the only
 *   safe direction for a scan error;
 * - a pre-unlink mtime re-stat covers the resume path's mtime touch, and
 *   abandoned publish temps (`*.jsonl.tmp.*` older than 1h) and holds abandoned
 *   by a crashed launch (older than 24h, reclaimed through a self-owned
 *   quarantine rename) are cleaned separately.
 */
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import type { JobSpec } from "@janus-agent/agent-runtime"

import { reclaimAbandonedHolds } from "./hook-hold.ts"
import { JOURNAL_TEMP_SUFFIX } from "./hook-journal.ts"
import {
  GROK_ACTIVE_MAX_AGE_MS,
  GROK_JOURNAL_RETENTION_MS,
  GROK_SWEEP_INTERVAL_MS,
  resolveGrokActiveRoot,
  resolveGrokJournalRoot,
  resolveGrokSweepStampPath,
  sha256Hex,
} from "./hook-paths.ts"

/** Abandoned publish temps older than this are removed by the sweep. */
export const GROK_TEMP_RETENTION_MS = 3_600_000

export interface GrokSweepInput {
  readonly env: NodeJS.ProcessEnv
  readonly now: number
  /** Run even when the hourly gate says it is not due. */
  readonly force?: boolean
  /**
   * Observability/test seam invoked for each journal deletion candidate after
   * the initial reference scan and before the per-candidate checks. It cannot
   * change the decision directly; it exists so a test can interleave a real
   * reference writer into the scan-to-unlink window deterministically.
   */
  readonly onBeforeJournalDelete?: (candidate: {
    readonly projectID: string
    readonly jobID: string
    readonly path: string
  }) => Promise<void>
  /**
   * Observability/test seam invoked after the pre-unlink mtime check and
   * immediately before the unlink. A sweep that stalled after its own decision
   * is observable here: the candidate is already accepted, so a registration and
   * completion interleaved through this seam must survive the late unlink on the
   * retained backup hold (`hook-hold.ts`).
   */
  readonly onBeforeJournalUnlink?: (candidate: {
    readonly projectID: string
    readonly jobID: string
    readonly path: string
  }) => Promise<void>
}

export interface GrokSweepResult {
  readonly skipped: boolean
  readonly activeDeleted: ReadonlyArray<string>
  readonly journalDeleted: ReadonlyArray<string>
  /** True when incomplete reference evidence aborted the >30d deletion pass. */
  readonly journalDeletionSkipped: boolean
}

const JOURNAL_SUFFIX = ".jsonl"

interface DirectoryListing {
  readonly entries: ReadonlyArray<import("node:fs").Dirent>
  readonly complete: boolean
}

/** List a directory; a missing directory is complete-and-empty, any other error is incomplete. */
async function readdirChecked(dir: string): Promise<DirectoryListing> {
  try {
    return { entries: await readdir(dir, { withFileTypes: true }), complete: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], complete: true }
    return { entries: [], complete: false }
  }
}

interface ReferenceScan {
  readonly ids: ReadonlySet<string>
  readonly complete: boolean
}

/** True when the hourly sweep gate is open (stamp older than one hour). */
export async function sweepIsDue(stampPath: string, now: number): Promise<boolean> {
  try {
    const info = await stat(stampPath)
    return !(info.mtimeMs >= now - GROK_SWEEP_INTERVAL_MS)
  } catch {
    return true
  }
}

/**
 * Job ids referenced by a continuation job spec anywhere in the journal tree.
 * A nonempty unterminated tail is a torn write that may still name a root, so
 * it marks the scan INCOMPLETE (fail-safe: an unreadable reference could keep
 * any aged root alive) instead of being treated as reference-free. A corrupt
 * COMPLETE line also marks the scan incomplete.
 */
async function collectReferencedJobIds(journalRoot: string): Promise<ReferenceScan> {
  const referenced = new Set<string>()
  let complete = true
  const projects = await readdirChecked(journalRoot)
  complete &&= projects.complete
  for (const projectDir of projects.entries) {
    if (!projectDir.isDirectory()) continue
    const dir = join(journalRoot, projectDir.name)
    const listing = await readdirChecked(dir)
    complete &&= listing.complete
    for (const entry of listing.entries) {
      if (!entry.isFile() || !entry.name.endsWith(JOURNAL_SUFFIX)) continue
      let raw: string
      try {
        raw = await readFile(join(dir, entry.name), "utf8")
      } catch {
        complete = false
        continue
      }
      const end = raw.lastIndexOf("\n")
      if (end < 0) {
        // No complete record line at all: a nonempty body is a torn fragment
        // that could carry a reference, so the scan cannot be trusted.
        if (raw.trim().length > 0) complete = false
        continue
      }
      for (const line of raw.slice(0, end).split("\n")) {
        if (line.length === 0) continue
        let record: unknown
        try {
          record = JSON.parse(line)
        } catch {
          complete = false
          continue
        }
        if (typeof record !== "object" || record === null) {
          complete = false
          continue
        }
        const candidate = record as Record<string, unknown>
        if (candidate.kind !== "job-spec") continue
        if (typeof candidate.continued_from === "string") referenced.add(candidate.continued_from)
        if (typeof candidate.session_id === "string") referenced.add(candidate.session_id)
      }
      // A nonempty tail after the last newline is a torn trailing fragment that
      // may reference a root: it makes the scan incomplete rather than invisible.
      if (raw.slice(end + 1).trim().length > 0) complete = false
    }
  }
  return { ids: referenced, complete }
}

/** Resume roots named by live correlations (any project); corrupt → incomplete. */
async function collectCorrelationResumeRoots(activeRoot: string): Promise<ReferenceScan> {
  const referenced = new Set<string>()
  let complete = true
  const projects = await readdirChecked(activeRoot)
  complete &&= projects.complete
  for (const projectDir of projects.entries) {
    if (!projectDir.isDirectory()) continue
    const dir = join(activeRoot, projectDir.name)
    const listing = await readdirChecked(dir)
    complete &&= listing.complete
    for (const entry of listing.entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue
      try {
        const parsed = JSON.parse(await readFile(join(dir, entry.name), "utf8")) as Record<string, unknown>
        if (typeof parsed.resume_agent_id === "string") referenced.add(parsed.resume_agent_id)
      } catch {
        complete = false
      }
    }
  }
  return { ids: referenced, complete }
}

interface ReferenceSnapshot {
  readonly ids: ReadonlySet<string>
  readonly complete: boolean
}

async function scanReferences(journalRoot: string, activeRoot: string): Promise<ReferenceSnapshot> {
  const journals = await collectReferencedJobIds(journalRoot)
  const correlations = await collectCorrelationResumeRoots(activeRoot)
  return {
    ids: new Set<string>([...journals.ids, ...correlations.ids]),
    complete: journals.complete && correlations.complete,
  }
}

/**
 * Remove abandoned publish temps in the journal tree (they are not journals,
 * never referenced, and can only be written by a crashed publisher).
 */
async function sweepAbandonedTemps(journalRoot: string, now: number): Promise<void> {
  const projects = await readdirChecked(journalRoot)
  for (const projectDir of projects.entries) {
    if (!projectDir.isDirectory()) continue
    const dir = join(journalRoot, projectDir.name)
    for (const entry of (await readdirChecked(dir)).entries) {
      if (!entry.isFile() || !entry.name.includes(JOURNAL_TEMP_SUFFIX)) continue
      const path = join(dir, entry.name)
      try {
        const info = await stat(path)
        if (info.mtimeMs < now - GROK_TEMP_RETENTION_MS) await unlink(path)
      } catch {
        // Leave it for the next sweep.
      }
    }
  }
}

/**
 * Run the bounded sweep behind the hourly gate. Every unlink is best-effort;
 * one unreadable entry never aborts the rest of the sweep. When the reference
 * evidence is incomplete, the journal-deletion pass is skipped entirely.
 */
export async function runGrokSweep(input: GrokSweepInput): Promise<GrokSweepResult> {
  const activeRoot = resolveGrokActiveRoot(input.env)
  const journalRoot = resolveGrokJournalRoot(input.env)
  const stampPath = resolveGrokSweepStampPath(input.env)

  if (input.force !== true && !(await sweepIsDue(stampPath, input.now))) {
    return { skipped: true, activeDeleted: [], journalDeleted: [], journalDeletionSkipped: false }
  }

  const activeDeleted: string[] = []
  const activeProjects = await readdirChecked(activeRoot)
  for (const projectDir of activeProjects.entries) {
    if (!projectDir.isDirectory()) continue
    const dir = join(activeRoot, projectDir.name)
    for (const entry of (await readdirChecked(dir)).entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue
      const path = join(dir, entry.name)
      try {
        const info = await stat(path)
        if (!(info.mtimeMs < input.now - GROK_ACTIVE_MAX_AGE_MS)) continue
        await unlink(path)
        activeDeleted.push(join(projectDir.name, entry.name))
      } catch {
        // Leave it for the next sweep.
      }
    }
  }

  await sweepAbandonedTemps(journalRoot, input.now)

  const initial = await scanReferences(journalRoot, activeRoot)
  if (!initial.complete) {
    // FAIL SAFE: an unreadable continuation could reference any aged root — and
    // could be the only reference keeping a hold alive, so nothing is reclaimed.
    await writeStamp(stampPath, input.now)
    return { skipped: false, activeDeleted, journalDeleted: [], journalDeletionSkipped: true }
  }

  // Holds abandoned by a crashed launch stop protecting after 24h — except a
  // hold of a root the reference scan still names (invariant (III): the root's
  // last copy follows the journal retention contract, not the hold-age bound,
  // and canonical presence now is no proof of a surviving copy later).
  const referencedRootHashes = new Set<string>([...initial.ids].map((rootID) => sha256Hex(rootID)))
  for (const projectDir of (await readdirChecked(journalRoot)).entries) {
    if (!projectDir.isDirectory()) continue
    await reclaimAbandonedHolds({
      projectDir: join(journalRoot, projectDir.name),
      now: input.now,
      referencedRootHashes,
    })
  }

  const cutoff = input.now - GROK_JOURNAL_RETENTION_MS
  const journalDeleted: string[] = []
  const projects = await readdirChecked(journalRoot)
  for (const projectDir of projects.entries) {
    if (!projectDir.isDirectory()) continue
    const dir = join(journalRoot, projectDir.name)
    for (const entry of (await readdirChecked(dir)).entries) {
      if (!entry.isFile() || !entry.name.endsWith(JOURNAL_SUFFIX)) continue
      const jobID = entry.name.slice(0, -JOURNAL_SUFFIX.length)
      if (initial.ids.has(jobID)) continue
      const path = join(dir, entry.name)

      if (input.onBeforeJournalDelete !== undefined) {
        await input.onBeforeJournalDelete({ projectID: projectDir.name, jobID, path })
      }

      // Re-scan immediately before deletion: a resume reference created after
      // the initial scan must protect this root.
      const fresh = await scanReferences(journalRoot, activeRoot)
      if (!fresh.complete || fresh.ids.has(jobID)) continue
      try {
        const info = await stat(path)
        if (!(info.mtimeMs < cutoff)) continue
        if (input.onBeforeJournalUnlink !== undefined) {
          await input.onBeforeJournalUnlink({ projectID: projectDir.name, jobID, path })
        }
        // Safe by construction: a live resume pinned this inode before writing
        // its correlation (the evidence survives under the hold), a complete
        // scan found no continuation referencing it, and a completion that
        // races this already-made decision keeps a durable backup hold.
        await unlink(path)
        journalDeleted.push(join(projectDir.name, entry.name))
      } catch {
        // Vanished or unreadable: leave it for the next sweep.
      }
    }
  }

  await writeStamp(stampPath, input.now)
  return { skipped: false, activeDeleted, journalDeleted, journalDeletionSkipped: false }
}

async function writeStamp(stampPath: string, now: number): Promise<void> {
  try {
    await mkdir(dirname(stampPath), { recursive: true, mode: 0o700 })
    await writeFile(stampPath, `${now}\n`, { encoding: "utf8", mode: 0o600 })
  } catch {
    // The stamp is an optimization; a failed write only costs an extra sweep.
  }
}

/** The single job spec record of a journal file body (test/debug helper). */
export function jobSpecsOf(raw: string): JobSpec[] {
  const specs: JobSpec[] = []
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue
    try {
      const record = JSON.parse(line) as JobSpec
      if (record.kind === "job-spec") specs.push(record)
    } catch {
      continue
    }
  }
  return specs
}
