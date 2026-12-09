/**
 * Pinned-evidence holds — the linearizable resume/sweep exclusion on
 * `journal-grok/`.
 *
 * WHY: a resume correlation is written at `preToolUse(Task)`, but the root
 * journal's mtime is only refreshed later, so a sweep that scanned references
 * before the correlation appeared could delete a root a live resume is about to
 * reference. Flag protocols cannot close that window: every decision over a
 * shared name (stat → read → compare → unlink, marker-exists, flag-exists) is
 * stale by the time its mutation lands, and using REMOVAL of a shared file to
 * signal state turns the removal itself into the race. Timing only shrinks the
 * window; it never fixes the ordering.
 *
 * THE PRIMITIVE: `link(2)`.
 *
 * - A resume writer PINS the root before writing its correlation:
 *   `link(<agentId>.jsonl, holds/<sha256(agentId)>.hold-<sha256(toolUseId)>-<ms>-<nonce>.jsonl)`.
 *   `link` is atomic: success proves the canonical file existed at that instant
 *   and adds a second directory entry to the SAME inode, so any later unlink of
 *   the canonical name leaves the evidence readable under the hold. `ENOENT`
 *   means the root is already gone, which is an honest fail-closed denial.
 *   There is no flag to check, nothing to wait for and nothing to withdraw.
 * - The sweep may then unlink the aged CANONICAL name freely. The pinned inode
 *   survives under the hold and every reader falls back to it (see
 *   `GrokJournalStore` in `hook-journal.ts`).
 *
 * UNLINK DISCIPLINE (the whole safety argument):
 * - every unlink targets either a SELF-OWNED name — completion removes holds
 *   whose name embeds its own `sha256(toolUseId)`, so a suspension anywhere can
 *   never hit another launch's artifact — or a name no live actor shares:
 *   - the canonical `<agentId>.jsonl`, whose inode is pinned by a hold (or whose
 *     reference evidence is complete and names nothing, the sweep's gate);
 *   - a `<name>.reclaim-<nonce>` quarantine created by rename(2) for this
 *     reclaimer, which no other actor can address.
 * - there is no token compare-then-unlink, no cross-actor flag, no timed
 *   takeover, and no backoff-then-withdraw sequence.
 *
 * LIFECYCLE — three invariants bind the whole registration → completion →
 * resume → reclamation timeline, not one instant of it:
 * - IDENTITY (`hook-identity.ts`): a body is evidence for its root only when it
 *   carries exactly one authoritative JobSpec naming that root
 *   ({@link canonicalRootProblem}). A schema-valid foreign spec, a continuation
 *   spec, several specs or a torn tail are not evidence. The proof is applied to
 *   a hold body BEFORE it is promoted, read, linked into the canonical name or
 *   kept as the backup, and to the canonical body before any hold is released —
 *   so an unproven body is never copied into the canonical name and never
 *   masks a valid copy.
 * - PROMOTION: when a sweep removed the canonical name, a later resume with a
 *   NEW `toolUseId` hard-links a still-valid held copy under its own name
 *   ({@link pinRootJournal}) — the backup is a promotable source, not a dead-end
 *   read fallback.
 * - RELEASE: completion proves/restores the canonical, then keeps one refreshed
 *   self-owned backup hold through any sweep that already decided to unlink (a
 *   stalled sweep stats before registration and unlinks after completion). A
 *   restore that cannot be proven releases NOTHING and reports the failure.
 * - RECLAMATION: a hold of a root that a continuation or live correlation still
 *   references is NEVER reclaimed by the hold-age bound, whether or not the
 *   canonical name exists at decision time — a sweep that already decided to
 *   unlink the canonical can land at any later moment, so canonical presence is
 *   not a durable fact. The root's last copy follows the journal retention
 *   contract (referenced → kept). Holds of unreferenced roots, e.g. abandoned by
 *   a crashed launch, are reclaimed after {@link HOLD_MAX_AGE_MS} by renaming
 *   them to a self-owned `.reclaim-<nonce>` quarantine and then unlinking.
 */
import { randomUUID } from "node:crypto"
import { link, mkdir, readdir, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"

import {
  computeProjectId,
  parseJournalRecord,
  type JournalRecord,
  type JobSpec,
  type PortResult,
} from "@janus-agent/agent-runtime"

import { canonicalRootProblem } from "./hook-identity.ts"
import { resolveGrokJournalRoot, sha256Hex } from "./hook-paths.ts"

/** A hold registered longer ago than this belongs to a crashed launch. */
export const HOLD_MAX_AGE_MS = 24 * 3_600_000

/** Infix of a live hold file: `<sha256(rootId)>.hold-<sha256(toolUseId)>-…`. */
export const HOLD_INFIX = ".hold-"

/** Infix of the self-owned quarantine name a reclaim pass renames a hold to. */
export const RECLAIM_INFIX = ".reclaim-"

/** The per-project holds directory (a sibling of the canonical journals). */
export const HOLDS_DIR_NAME = "holds"

/** The canonical journal file name suffix (mirrors `hook-journal.ts`). */
const JOURNAL_SUFFIX = ".jsonl"

/** The `journal-grok/<projectId>` directory for one workspace. */
export function projectJournalDir(env: NodeJS.ProcessEnv, directory: string): string {
  return join(resolveGrokJournalRoot(env), computeProjectId(directory))
}

/** The holds directory of one project's journal tree. */
export function holdsDirectory(projectDir: string): string {
  return join(projectDir, HOLDS_DIR_NAME)
}

/** Every hold file of `rootID` starts with this (root-keyed, hash-safe). */
export function holdPrefixForRoot(rootID: string): string {
  return `${sha256Hex(rootID)}${HOLD_INFIX}`
}

/** This launch's own holds start with this (embeds our toolUseId hash). */
export function holdPrefixForOwner(rootID: string, toolUseID: string): string {
  return `${holdPrefixForRoot(rootID)}${sha256Hex(toolUseID)}-`
}

/** The full hold file name for one registration (unique per attempt). */
export function holdFileName(input: {
  readonly rootID: string
  readonly toolUseID: string
  readonly now: number
  readonly nonce: string
}): string {
  return `${holdPrefixForOwner(input.rootID, input.toolUseID)}${input.now}-${input.nonce}${JOURNAL_SUFFIX}`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isErrorCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code
}

/**
 * The state of a canonical `<rootID>.jsonl` body. `absent` and `empty` are
 * honest non-evidence; `corrupt` is a nonempty body that carries no complete
 * record line (or a torn trailing fragment) and must never be read as "no
 * records" — that is how an unterminated torn body would otherwise be masked by
 * the hold fallback. `valid` means every complete line parsed and at least one
 * `JobSpec` record is present.
 */
export type CanonicalJournalState =
  | { readonly kind: "absent" }
  | { readonly kind: "empty" }
  | { readonly kind: "valid"; readonly records: ReadonlyArray<JournalRecord> }
  | { readonly kind: "corrupt"; readonly reason: string }

/**
 * Classify one journal body. The single owner of "is this body readable?" for
 * both the canonical file and the pinned hold copies.
 */
export function parseCanonicalJournalBody(raw: string): CanonicalJournalState {
  if (raw.trim().length === 0) return { kind: "empty" }
  const end = raw.lastIndexOf("\n")
  if (end < 0) {
    return { kind: "corrupt", reason: "the body is a nonempty unterminated fragment (no complete record line)" }
  }
  const records: JournalRecord[] = []
  for (const line of raw.slice(0, end).split("\n")) {
    if (line.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return { kind: "corrupt", reason: "a complete line is not valid JSON" }
    }
    const result = parseJournalRecord(parsed)
    if (!result.ok) return { kind: "corrupt", reason: `a complete line is not a journal record: ${result.error.message}` }
    records.push(result.value)
  }
  if (raw.slice(end + 1).trim().length > 0) {
    return { kind: "corrupt", reason: "the body ends in an unterminated trailing fragment" }
  }
  if (!records.some((record) => record.kind === "job-spec")) {
    return { kind: "corrupt", reason: "the body carries no JobSpec record" }
  }
  return { kind: "valid", records }
}

/** Classify a canonical journal file (an unreadable file is `corrupt`, never `absent`). */
export async function readCanonicalJournalState(path: string): Promise<CanonicalJournalState> {
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return { kind: "absent" }
    return { kind: "corrupt", reason: `cannot read the canonical journal: ${errorText(error)}` }
  }
  return parseCanonicalJournalBody(raw)
}

/**
 * This launch's live hold names. Only `ENOENT` means an honest empty listing;
 * any other readdir failure (EACCES/EIO/ENOTDIR) must not read as "no holds",
 * because that would let a completion release nothing and suppress its warning.
 */
type HoldListing =
  | { readonly ok: true; readonly names: readonly string[] }
  | { readonly ok: false; readonly reason: string }

async function ownHoldNames(holdsDir: string, ownerPrefix: string): Promise<HoldListing> {
  let names: string[]
  try {
    names = await readdir(holdsDir)
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return { ok: true, names: [] }
    return { ok: false, reason: `cannot list the holds directory ${holdsDir}: ${errorText(error)}` }
  }
  // A quarantined (`.reclaim-`) name is already abandoned: never treat it as
  // live evidence and never address it from a completion path.
  return {
    ok: true,
    names: names.filter((name) => name.startsWith(ownerPrefix) && !name.includes(RECLAIM_INFIX)).sort(),
  }
}

/** Every live hold of one root, newest registration last. */
async function rootHoldNames(holdsDir: string, rootID: string): Promise<string[]> {
  try {
    return (await readdir(holdsDir))
      .filter((name) => name.startsWith(holdPrefixForRoot(rootID)) && !name.includes(RECLAIM_INFIX))
      .sort()
  } catch {
    return []
  }
}

/** One held body that satisfies canonical identity (I) for its root. */
interface ValidHold {
  readonly name: string
  readonly path: string
  readonly records: ReadonlyArray<JournalRecord>
}

/**
 * Read `names` (hold file names of one root, ascending) and keep the bodies that
 * are the root's authoritative journal, NEWEST FIRST. Every consumer of a held
 * body — promotion, the read fallback, the completion restore and the backup
 * choice — selects through this one proof, so a torn, empty-of-evidence, foreign
 * or continuation body is never used and never hides an older valid copy.
 * `invalid` carries the newest refusal reason; an empty or unreadable hold is
 * non-evidence and is skipped without one.
 */
async function readValidHolds(
  holdsDir: string,
  names: readonly string[],
  rootID: string,
): Promise<{ readonly copies: ValidHold[]; readonly invalid?: string }> {
  const copies: ValidHold[] = []
  let invalid: string | undefined
  for (const name of [...names].reverse()) {
    const path = join(holdsDir, name)
    let raw: string
    try {
      raw = await readFile(path, "utf8")
    } catch {
      continue
    }
    const state = parseCanonicalJournalBody(raw)
    if (state.kind !== "valid") {
      // An empty hold is honest non-evidence; a corrupt one is reported.
      if (state.kind === "corrupt") invalid ??= state.reason
      continue
    }
    const problem = canonicalRootProblem(state.records, rootID)
    if (problem !== undefined) {
      invalid ??= problem
      continue
    }
    copies.push({ name, path, records: state.records })
  }
  return invalid === undefined ? { copies } : { copies, invalid }
}

/**
 * Invariant (II) — BACKUP PROMOTABILITY: when the canonical name is already
 * gone, a previous launch's durable backup is the root. Promote it by hard-linking
 * it under THIS launch's own name (`link` is atomic and both names address the
 * same inode), never by mutating or renaming a cross-owner artifact. Only a
 * held body that satisfies canonical identity (I) for `rootID` is promotable.
 */
async function promoteSurvivingHold(input: {
  readonly holdsDir: string
  readonly rootID: string
  readonly ownPath: string
}): Promise<PinRootResult> {
  const names = await rootHoldNames(input.holdsDir, input.rootID)
  if (names.length === 0) {
    return { ok: false, reason: `root journal ${input.rootID} is missing (swept or never persisted)` }
  }
  const { copies, invalid } = await readValidHolds(input.holdsDir, names, input.rootID)
  for (const copy of copies) {
    try {
      await link(copy.path, input.ownPath)
      return { ok: true, path: input.ownPath }
    } catch (error) {
      if (isErrorCode(error, "EEXIST")) return { ok: true, path: input.ownPath }
      if (isErrorCode(error, "ENOENT")) continue // Reclaimed between the read and the link.
      return { ok: false, reason: `cannot promote the held copy of ${input.rootID}: ${errorText(error)}` }
    }
  }
  return {
    ok: false,
    reason: `root journal ${input.rootID} has no valid held copy (${invalid ?? "no readable hold body"})`,
  }
}

export type PinRootResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Pin the root journal inode under a per-launch hold. `link` succeeds exactly
 * when the canonical name existed at that instant; `ENOENT` is a fail-closed
 * denial (the root was swept or never persisted). A repeated registration for
 * the same launch is idempotent because its own hold name embeds its own
 * `toolUseId` hash.
 */
export async function pinRootJournal(input: {
  readonly env: NodeJS.ProcessEnv
  readonly directory: string
  readonly rootID: string
  readonly toolUseID: string
  readonly now: number
  /** Test seam: a fixed nonce (production uses a fresh UUID). */
  readonly nonce?: string
}): Promise<PinRootResult> {
  const projectDir = projectJournalDir(input.env, input.directory)
  const holdsDir = holdsDirectory(projectDir)
  const rootFile = join(projectDir, `${input.rootID}${JOURNAL_SUFFIX}`)
  const ownerPrefix = holdPrefixForOwner(input.rootID, input.toolUseID)
  try {
    await mkdir(holdsDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    return { ok: false, reason: `cannot create the hold directory: ${errorText(error)}` }
  }

  let nonce = input.nonce ?? randomUUID()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const path = join(holdsDir, holdFileName({ rootID: input.rootID, toolUseID: input.toolUseID, now: input.now, nonce }))
    try {
      await link(rootFile, path)
      return { ok: true, path }
    } catch (error) {
      if (isErrorCode(error, "EEXIST")) {
        nonce = randomUUID() // Unreachable in practice: the nonce is unique.
        continue
      }
      if (isErrorCode(error, "ENOENT")) {
        // A duplicate event for the same launch may already own a hold (the
        // canonical was unlinked after its first registration) — but only a
        // hold that is the root's authoritative body counts as the pin.
        const ownNames = await ownHoldNames(holdsDir, ownerPrefix)
        if (!ownNames.ok) return { ok: false, reason: ownNames.reason }
        const own = await readValidHolds(holdsDir, ownNames.names, input.rootID)
        if (own.copies[0] !== undefined) return { ok: true, path: own.copies[0].path }
        // No canonical name: promote a previous launch's durable backup of this
        // root under our own name (invariant (II)).
        return await promoteSurvivingHold({ holdsDir, rootID: input.rootID, ownPath: path })
      }
      return { ok: false, reason: `cannot pin root journal ${input.rootID}: ${errorText(error)}` }
    }
  }
  return { ok: false, reason: `cannot pin root journal ${input.rootID}: hold name collision` }
}

/** The outcome of a completion's hold release. */
export type ReleaseResumeHoldResult =
  | { readonly ok: true; readonly retainedHold?: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Release this launch's holds after its continuation spec is durable.
 *
 * The release is gated on proof: the canonical name must hold the root's
 * authoritative journal — restored from the newest own hold that IS that journal
 * (else another launch's proven backup of the root) when a sweep removed the
 * name — BEFORE any hold is removed. A held body is
 * proven (invariant (I)) before it is linked into the canonical name, so a foreign
 * or torn hold is never copied there. A restore that fails for any reason other
 * than `EEXIST`, an `EEXIST` canonical that is torn/foreign, or the absence of any
 * proven own hold releases nothing and returns the failure so the completion
 * advisory can surface it: deleting the last good held copy is never an option.
 *
 * On success the newest proven own hold is renamed to a freshly stamped
 * self-owned name and kept as a DURABLE BACKUP through the post-completion window
 * (when no own hold is proven but the canonical is, the proven canonical inode is
 * linked under the backup name instead): a sweep that decided to unlink the root
 * before this launch registered can still unlink the restored canonical after
 * this release, and the backup keeps the inode readable. Every other own hold is
 * then unlinked; a foreign or sibling hold is never addressed.
 */
export async function releaseResumeHold(input: {
  readonly env: NodeJS.ProcessEnv
  readonly directory: string
  readonly rootID: string
  readonly toolUseID: string
  /** Registration time of the retained backup hold (production: now). */
  readonly now?: number
  /** Test seam: the `link(2)` that proves/restores the canonical name. */
  readonly linkFile?: (existingPath: string, newPath: string) => Promise<void>
  /** Test seam: a fixed nonce for the retained backup name. */
  readonly nonce?: string
}): Promise<ReleaseResumeHoldResult> {
  const projectDir = projectJournalDir(input.env, input.directory)
  const holdsDir = holdsDirectory(projectDir)
  const ownNames = await ownHoldNames(holdsDir, holdPrefixForOwner(input.rootID, input.toolUseID))
  if (!ownNames.ok) return { ok: false, reason: ownNames.reason }
  const names = ownNames.names
  if (names.length === 0) return { ok: true }

  const canonical = join(projectDir, `${input.rootID}${JOURNAL_SUFFIX}`)
  const linkFile = input.linkFile ?? link
  const own = await readValidHolds(holdsDir, names, input.rootID)
  const source = own.copies[0]

  // 1. Prove the canonical name carries the root's authoritative journal; when
  //    it is absent or empty, restore it from the newest PROVEN own hold, else
  //    from any other launch's proven backup of the same root (read-only use of
  //    a cross-owner name: `link` never mutates its source). `link` is atomic,
  //    so a successful restore proves the name now addresses the proven inode.
  let state = await readCanonicalJournalState(canonical)
  if (state.kind === "absent" || state.kind === "empty") {
    const restoreFrom =
      source ?? (await readValidHolds(holdsDir, await rootHoldNames(holdsDir, input.rootID), input.rootID)).copies[0]
    if (restoreFrom === undefined) {
      return {
        ok: false,
        reason:
          `${input.rootID}: the canonical journal is ${state.kind} and no hold carries the root's ` +
          `authoritative journal (${own.invalid ?? "no readable hold body"})`,
      }
    }
    try {
      await linkFile(restoreFrom.path, canonical)
    } catch (error) {
      if (!isErrorCode(error, "EEXIST")) {
        return {
          ok: false,
          reason: `cannot restore the canonical journal ${input.rootID}: ${errorText(error)}`,
        }
      }
      // A competitor (or a late publisher) created the name first; validate it.
    }
    state = await readCanonicalJournalState(canonical)
  }
  if (state.kind !== "valid") {
    const detail =
      state.kind === "corrupt" ? state.reason : `the canonical journal is ${state.kind} with no records`
    return { ok: false, reason: `${input.rootID}: ${detail}` }
  }
  // Invariant (I): shape alone is not proof — the body must be the root's own
  // single authoritative spec before any hold is released.
  const identity = canonicalRootProblem(state.records, input.rootID)
  if (identity !== undefined) return { ok: false, reason: `${input.rootID}: ${identity}` }

  // 2. Keep one refreshed self-owned hold as the durable backup: its name stamp
  //    starts the age clock at completion, so a stalled sweep's late unlink is
  //    covered for the full hold window.
  const backupPath = join(
    holdsDir,
    holdFileName({
      rootID: input.rootID,
      toolUseID: input.toolUseID,
      now: input.now ?? Date.now(),
      nonce: input.nonce ?? randomUUID(),
    }),
  )
  if (source === undefined) {
    try {
      await link(canonical, backupPath)
    } catch (error) {
      return { ok: false, reason: `cannot back up the proven canonical of ${input.rootID}: ${errorText(error)}` }
    }
  } else if (backupPath !== source.path) {
    try {
      await rename(source.path, backupPath)
    } catch (error) {
      return {
        ok: false,
        reason: `cannot refresh the backup hold of ${input.rootID}: ${errorText(error)}`,
      }
    }
  }
  for (const name of names) {
    if (source !== undefined && name === source.name) continue
    try {
      await unlink(join(holdsDir, name))
    } catch {
      // Already removed by a reclaim pass; the extra copy is harmless.
    }
  }
  return { ok: true, retainedHold: backupPath }
}

/**
 * The registration timestamp carried by a hold's own name. A name that does not
 * encode one is a foreign artifact and is never reclaimed.
 */
function holdRegisteredAt(name: string): number | undefined {
  const at = name.indexOf(HOLD_INFIX)
  if (at < 0) return undefined
  const rest = name.slice(at + HOLD_INFIX.length)
  if (!/^[0-9a-f]{64}-/.test(rest)) return undefined
  const registeredAt = Number.parseInt(rest.slice(65), 10)
  return Number.isFinite(registeredAt) && registeredAt > 0 ? registeredAt : undefined
}

/**
 * Reclaim abandoned holds: each live-named hold whose OWN name timestamp is
 * older than `maxAgeMs` is renamed to a unique `.reclaim-<nonce>` quarantine and
 * that self-owned name is unlinked. Leftover quarantine names past the same
 * window are unlinked (their reclaimer crashed). The age is read from the
 * name's registration timestamp, never from a shared inode mtime (a hold of an
 * old canonical file would otherwise look abandoned the instant it is created),
 * and any name that does not encode a timestamp is foreign and left untouched.
 *
 * Invariant (III) — RECLAMATION RESPECTS REFERENCES: `referencedRootHashes` is
 * the `sha256` of every root a continuation or live correlation still
 * references, from a COMPLETE reference scan. A live hold of such a root is never
 * reclaimed here, whether or not its canonical name exists at this moment: a
 * sweep that already decided to unlink the canonical can land after this
 * decision, so canonical presence cannot prove another copy survives. The root's
 * last copy follows the journal retention contract (referenced → kept); once the
 * reference itself ages out, its holds are reclaimed on a later pass. The
 * reference is a required argument so a caller can never reclaim blind.
 */
export async function reclaimAbandonedHolds(input: {
  readonly projectDir: string
  readonly now: number
  readonly maxAgeMs?: number
  /** `sha256` hashes of roots still referenced outside the holds directory. */
  readonly referencedRootHashes: ReadonlySet<string>
}): Promise<string[]> {
  const maxAge = input.maxAgeMs ?? HOLD_MAX_AGE_MS
  const holdsDir = holdsDirectory(input.projectDir)
  let names: string[]
  try {
    names = await readdir(holdsDir)
  } catch {
    return []
  }
  const cutoff = input.now - maxAge
  const reclaimed: string[] = []
  for (const name of names) {
    const registeredAt = holdRegisteredAt(name)
    if (registeredAt === undefined || !(registeredAt < cutoff)) continue
    const path = join(holdsDir, name)
    try {
      if (name.includes(RECLAIM_INFIX)) {
        // A crashed reclaimer's self-owned quarantine: readers already ignore it
        // and nobody can address it, so a reference no longer matters.
        await unlink(path)
      } else {
        if (input.referencedRootHashes.has(name.slice(0, 64))) continue
        const quarantine = `${path}${RECLAIM_INFIX}${randomUUID()}`
        await rename(path, quarantine)
        await unlink(quarantine)
      }
      reclaimed.push(name)
    } catch {
      // Vanished or unreadable: leave it for the next sweep.
    }
  }
  return reclaimed
}

/**
 * Read the newest hold of `jobID` that is the root's authoritative journal, as
 * journal records (undefined when the project holds no readable hold). A newer
 * torn, foreign or continuation hold never hides an older valid copy; when no
 * hold is valid the refusal is reported as an error exactly like the canonical
 * reader, never exposed.
 */
export async function readHeldJobRecords(
  env: NodeJS.ProcessEnv,
  directory: string,
  jobID: string,
): Promise<PortResult<ReadonlyArray<JournalRecord>> | undefined> {
  const holdsDir = holdsDirectory(projectJournalDir(env, directory))
  const names = await rootHoldNames(holdsDir, jobID)
  if (names.length === 0) return undefined
  const { copies, invalid } = await readValidHolds(holdsDir, names, jobID)
  const newest = copies[0]
  if (newest !== undefined) return { ok: true, value: newest.records }
  if (invalid === undefined) return undefined
  return { ok: false, error: `corrupt held journal in ${jobID}: ${invalid}` }
}
