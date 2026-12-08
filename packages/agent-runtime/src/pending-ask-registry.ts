import { realpathSync } from "node:fs"
import path from "node:path"

import {
  DISPATCH_MARKER,
  DISPATCH_ROLES,
  normalizeDispatchRole,
  type Clock,
  type CoordinatorTurnEnded,
  type CoordinatorTurnLedger,
  type DispatchRole,
  type HostPendingPermission,
  type HostPermissionPort,
  type HostSessionPort,
  type PendingAsk,
  type PendingAskInput,
  type PendingAskJobHop,
  type PendingAsksProbeResult,
} from "./dispatch-contract.ts"
import type { DispatchJournal } from "./dispatch-journal-ops.ts"

/**
 * Permission-ask registry, D3 sanitization, lineage walk, and the production
 * pending-asks probe — the host-neutral core of the escalation channel.
 *
 * The host emits permission events when a dispatched sub-session hits an
 * approval gate. A sub-session cannot answer its own ask, so the plugin records
 * asks in a process-wide registry, escalates the still-pending ones to the
 * top-level caller on the next dispatch envelope, and answers them through
 * `janus_permission_reply`. The V1 event hook and the V1 permission transport
 * stay in the adapter shell (deleted at M2.2); this module owns everything the
 * engine and the probe consume.
 */

/** How long a pull outage may be bridged from registry history before fail-closed. */
export const REGISTRY_OUTAGE_GRACE_MS = 60_000
/** Maximum upward parent hops a lineage walk may take before it fails closed. */
export const MAX_LINEAGE_DEPTH = 10
/** Maximum length of one sanitized permission pattern. */
export const MAX_PATTERN_LENGTH = 512
/** Maximum number of sanitized permission patterns kept per ask. */
export const MAX_PATTERNS_COUNT = 16
/** Ask-history LRU capacity. */
export const MAX_ASK_HISTORY = 256

const CONTROL_CHARS = /[\x00-\x1F\x7F]/g
const MAX_PERMISSION_LENGTH = 64

// ---------------------------------------------------------------------------
// Interfaces consumed by the engine
// ---------------------------------------------------------------------------

/** Where and when an ask was last surfaced to a top-level caller. */
export interface PendingAskSurfaced {
  readonly callerSessionID: string
  readonly surfacedAtUserMessageID: string | undefined
  readonly surfacedAt: number
}

/** One recorded ask; the same object is referenced from active + history. */
export interface PermissionAskEntry {
  readonly requestID: string
  sessionID: string
  directory: string
  permission: string
  patterns: string[]
  readonly firstSeenAt: number
  lastSeenAt: number
  surfaced?: PendingAskSurfaced
  replied?: boolean
}

/** The context one pending-asks probe observation is bound to. */
export interface PendingAskProbeContext {
  readonly jobID: string
  readonly childSessionID: string
  readonly parentID: string | undefined
  readonly role: DispatchRole
}

/** One per-observation pending-asks probe. */
export type PendingAsksProbe = (context: PendingAskProbeContext) => Promise<PendingAsksProbeResult>

/**
 * The ask-registry surface the engine consumes: the read/version/wake feed,
 * the cancel-epoch ledger, the dispatched-session and plugin-injected-message
 * id sets, the surfacing watermark, pull reconciliation, and the
 * coordinator-turn-ended peek/consume ledger.
 */
export interface PermissionAskLedger extends CoordinatorTurnLedger {
  /** Sessions the plugin created as dispatch job roots or attempt children. */
  readonly dispatchedSessionIDs: Set<string>
  /** Message ids the plugin injected (journal/ask plumbing). */
  readonly pluginInjectedMessageIDs: Set<string>
  getActive(directory: string): ReadonlyArray<PermissionAskEntry>
  getHistory(requestID: string): PermissionAskEntry | undefined
  getVersion(directory: string): number
  waitForAskWake(directory: string, seenVersion: number, signal?: AbortSignal): Promise<void>
  markCancelEpoch(sessionOrJobID: string, now: number): void
  evictActive(directory: string, requestID: string): void
  clearSessionCancelled(sessionID: string): void
  recordCoordinatorTurnEnded(jobID: string, value: CoordinatorTurnEnded): void
  /** Record the same-turn surfacing watermark once per ask. */
  markSurfaced(requestID: string, surfaced: PendingAskSurfaced): void
  /** Cancel epoch recorded for a session/job id, if any. */
  getCancelledAt?(nodeID: string): number | undefined
  /**
   * Reconcile the active set with one authoritative host pull: drop entries
   * first seen before the pull began that the host no longer reports, and
   * upsert the pulled asks. With `options.sessionID` the delete loop is scoped
   * to that session, so a session-scoped pull never evicts other sessions'
   * asks in the same directory; the add/refresh path stays directory-wide.
   */
  reconcileWithPull(
    directory: string,
    pulledAsks: ReadonlyArray<HostPendingPermission>,
    pullStartedAt: number,
    now: number,
    options?: { readonly sessionID?: string },
  ): void
}

// ---------------------------------------------------------------------------
// Directory keying + sanitization
// ---------------------------------------------------------------------------

function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHARS, "")
}

function canonicalKey(directory: string): string {
  return canonicalizeDirectory(directory)
}

/**
 * Canonicalize a workspace directory for registry keying: resolve to an
 * absolute path and prefer the filesystem realpath, falling back to a
 * normalized absolute path when the path cannot be resolved.
 */
export function canonicalizeDirectory(directory: string): string {
  const resolved = path.resolve(directory)
  try {
    return realpathSync(resolved)
  } catch {
    return path.normalize(resolved)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Upward lineage walk (host session port)
// ---------------------------------------------------------------------------

export interface LineageHop {
  readonly id: string
  readonly parentID?: string
  readonly directory: string
  readonly title: string
}

export type LineageWalkReason = "unreadable" | "depth-exceeded" | "directory-mismatch"

export type LineageWalkResult =
  | { readonly ok: true; readonly path: ReadonlyArray<LineageHop> }
  | { readonly ok: false; readonly reason: LineageWalkReason; readonly path: ReadonlyArray<LineageHop> }

export interface LineageWalkInput {
  readonly startSessionID: string
  readonly directory: string
  readonly maxDepth?: number
  /** Per-observation hop cache; never share across jobs. */
  readonly cache?: Map<string, LineageHop | null>
}

async function readHop(
  sessionPort: HostSessionPort,
  sessionID: string,
  directory: string | undefined,
  cache: Map<string, LineageHop | null> | undefined,
): Promise<LineageHop | null> {
  const cached = cache?.get(sessionID)
  if (cached !== undefined) return cached
  let hop: LineageHop | null = null
  try {
    // A bootstrap read has no directory yet and must not send the session id
    // as one; a scoped read passes the workspace the host can filter by.
    const result = await sessionPort.getSession(
      directory === undefined ? { sessionID } : { sessionID, directory },
    )
    if (result.ok && result.status === "found") {
      hop = {
        id: result.session.id,
        ...(result.session.parentID !== undefined ? { parentID: result.session.parentID } : {}),
        directory: result.session.directory,
        title: result.session.title,
      }
    }
  } catch {
    hop = null
  }
  cache?.set(sessionID, hop)
  return hop
}

/**
 * The single shared upward `parentID` walker over `HostSessionPort`. Starts at
 * `startSessionID`, reads every hop, and fails closed on an unreadable hop, a
 * cross-workspace hop, or more than `maxDepth` nodes. A partial path rides
 * alongside a failure so callers can degrade rather than throw.
 */
export async function walkParentLineage(
  sessionPort: HostSessionPort,
  input: LineageWalkInput,
): Promise<LineageWalkResult> {
  const expectedDirectory = canonicalizeDirectory(input.directory)
  const maxDepth = input.maxDepth ?? MAX_LINEAGE_DEPTH
  const path: LineageHop[] = []
  let currentID: string | undefined = input.startSessionID
  while (currentID !== undefined) {
    if (path.length >= maxDepth) return { ok: false, reason: "depth-exceeded", path }
    const hop = await readHop(sessionPort, currentID, input.directory, input.cache)
    if (hop === null) return { ok: false, reason: "unreadable", path }
    if (canonicalizeDirectory(hop.directory) !== expectedDirectory) {
      return { ok: false, reason: "directory-mismatch", path }
    }
    path.push(hop)
    currentID = hop.parentID
  }
  return { ok: true, path }
}

function roleFromJobRootTitle(title: string): DispatchRole | undefined {
  if (!title.startsWith(DISPATCH_MARKER)) return undefined
  return normalizeDispatchRole(title.slice(DISPATCH_MARKER.length))
}

function isAttemptTitleFor(title: string, role: DispatchRole): boolean {
  return title === `${DISPATCH_MARKER}attempt ${role}`
}

/**
 * Build the job nesting chain for one observed job: hop 0 is the observed job
 * itself; each outer dispatch job root found in the upward path contributes a
 * hop paired with its attempt child when that child sits directly below it.
 */
async function buildJobChain(
  sessionPort: HostSessionPort,
  context: { readonly jobID: string; readonly childSessionID: string; readonly role: DispatchRole; readonly directory: string },
  cache: Map<string, LineageHop | null>,
): Promise<PendingAskJobHop[]> {
  const chain: PendingAskJobHop[] = [{ job_id: context.jobID, role: context.role, session_id: context.childSessionID }]
  const walk = await walkParentLineage(sessionPort, { startSessionID: context.jobID, directory: context.directory, cache })
  const ancestry = walk.path
  for (let i = 1; i + 1 < ancestry.length; i++) {
    const child = ancestry[i]
    const parent = ancestry[i + 1]
    if (child === undefined || parent === undefined) break
    const role = roleFromJobRootTitle(parent.title)
    if (role !== undefined && isAttemptTitleFor(child.title, role)) {
      chain.push({ job_id: parent.id, role, session_id: child.id })
      i++
    }
  }
  return chain
}

/** Cancel intent times for one job, read from the off-session journal store. */
async function readCancelIntentTimes(
  journal: DispatchJournal,
  jobID: string,
  directory: string,
  cache: Map<string, number[]>,
): Promise<number[]> {
  const cached = cache.get(jobID)
  if (cached !== undefined) return cached
  const intents: number[] = []
  try {
    const result = await journal.read({ jobID, directory })
    if (result.ok) {
      for (const record of result.value) {
        if (record.kind === "cancel-intent" && record.job_id === jobID) intents.push(record.intent_at)
      }
    }
  } catch {
    // Fail open to "no persisted intent": never crash the probe on a read.
  }
  cache.set(jobID, intents)
  return intents
}

/**
 * True when `parentID` is itself a dispatched sub-session (so an ask must keep
 * escalating upward rather than surface to it). Returns "unknown" when the
 * session read fails; the caller treats unknown as not-yet-known and delays.
 */
export async function isDispatchedSubsessionCaller(
  sessionPort: HostSessionPort,
  askRegistry: PermissionAskLedger,
  parentID: string | undefined,
): Promise<boolean | "unknown"> {
  if (parentID === undefined) return false
  if (askRegistry.dispatchedSessionIDs.has(parentID)) return true
  try {
    const result = await sessionPort.getSession({ sessionID: parentID })
    if (!result.ok || result.status !== "found") return "unknown"
    return result.session.title.startsWith(DISPATCH_MARKER) || result.session.parentID !== undefined
  } catch {
    return "unknown"
  }
}

/**
 * True when every recorded ask already carries a surfacing watermark for this
 * caller and the caller's current last human message — nothing new to surface.
 */
export function allAlreadySurfacedInCurrentTurn(
  entries: ReadonlyArray<PermissionAskEntry>,
  lastHumanUserMessageID: string | undefined,
  callerSessionID: string,
): boolean {
  if (entries.length === 0) return false
  if (lastHumanUserMessageID === undefined) return false
  return entries.every(
    (entry) =>
      entry.surfaced !== undefined &&
      entry.surfaced.callerSessionID === callerSessionID &&
      entry.surfaced.surfacedAtUserMessageID === lastHumanUserMessageID,
  )
}

export interface SanitizePendingAskInput {
  readonly requestID: string
  readonly sessionID: string
  readonly permission: string
  readonly patterns: ReadonlyArray<string>
  readonly firstSeenAt: number
  readonly job_chain: ReadonlyArray<PendingAskJobHop>
}

function sanitizePatterns(patterns: ReadonlyArray<string>): string[] {
  const sanitized: string[] = []
  for (const pattern of patterns) {
    const cleaned = stripControlChars(pattern).slice(0, MAX_PATTERN_LENGTH)
    if (cleaned.length > 0) sanitized.push(cleaned)
    if (sanitized.length >= MAX_PATTERNS_COUNT) break
  }
  return sanitized.length > 0 ? sanitized : ["*"]
}

/**
 * The single owner of D3 sanitization for pending asks: strip ASCII control
 * characters, cap permission/pattern lengths and pattern count, default an
 * empty pattern list to `["*"]`, and floor the age to a non-negative integer.
 */
export function sanitizePendingAsk(input: SanitizePendingAskInput, now: number): PendingAsk {
  const requestID = stripControlChars(input.requestID)
  const sessionID = stripControlChars(input.sessionID)
  const permission = stripControlChars(input.permission).slice(0, MAX_PERMISSION_LENGTH) || "unknown"
  const patterns = sanitizePatterns(input.patterns)
  const age = Math.floor(now - input.firstSeenAt)
  const ageMs = Number.isFinite(age) && age > 0 ? age : 0
  const jobChain = input.job_chain.map((hop) => ({
    job_id: stripControlChars(hop.job_id),
    role: hop.role,
    session_id: stripControlChars(hop.session_id),
  }))
  const safePatterns = patterns as unknown as PendingAsk["patterns"]
  const safeChain = (
    jobChain.length > 0 ? jobChain : [{ job_id: "unknown", role: input.job_chain[0]?.role ?? "code-engineer-junior", session_id: "unknown" }]
  ) as unknown as PendingAsk["job_chain"]
  return {
    requestID: requestID.length > 0 ? requestID : "unknown",
    sessionID: sessionID.length > 0 ? sessionID : "unknown",
    permission,
    patterns: safePatterns,
    age_ms: ageMs,
    job_chain: safeChain,
  }
}

// ---------------------------------------------------------------------------
// Production pending-asks probe
// ---------------------------------------------------------------------------

async function askBelongsToJob(
  sessionPort: HostSessionPort,
  entry: PermissionAskEntry,
  context: PendingAskProbeContext,
  directory: string,
  hopCache: Map<string, LineageHop | null>,
): Promise<boolean> {
  if (entry.sessionID === context.childSessionID || entry.sessionID === context.jobID) return true
  const walk = await walkParentLineage(sessionPort, { startSessionID: entry.sessionID, directory, cache: hopCache })
  return walk.path.some((hop) => hop.id === context.jobID)
}

async function askIsCancelled(
  askRegistry: PermissionAskLedger,
  journal: DispatchJournal,
  entry: PermissionAskEntry,
  jobChain: ReadonlyArray<PendingAskJobHop>,
  directory: string,
  cancelIntentCache: Map<string, number[]>,
): Promise<boolean> {
  for (const hop of jobChain) {
    const cancelledAt = askRegistry.getCancelledAt?.(hop.job_id)
    if (cancelledAt !== undefined && entry.firstSeenAt <= cancelledAt) return true
    const intents = await readCancelIntentTimes(journal, hop.job_id, directory, cancelIntentCache)
    if (intents.some((intentAt) => intentAt >= entry.firstSeenAt)) return true
  }
  return false
}

async function readCallerLastHuman(
  sessionPort: HostSessionPort,
  sessionID: string,
  directory: string,
): Promise<string | undefined> {
  try {
    const result = await sessionPort.readLastHumanUserMessageId({ sessionID, directory })
    return result.ok ? result.value : undefined
  } catch {
    return undefined
  }
}

/**
 * Build the production pending-asks probe. Each call is one job observation
 * with its own hop and cancel-intent caches (never shared across jobs). The
 * host-neutral ports own the transcript filters; the journal store owns cancel
 * intents.
 */
export function createPendingAsksProbe(
  sessionPort: HostSessionPort,
  permissionPort: HostPermissionPort,
  journal: DispatchJournal,
  askRegistry: PermissionAskLedger,
  clock: Clock,
): PendingAsksProbe {
  return async (context: PendingAskProbeContext): Promise<PendingAsksProbeResult> => {
    const hopCache = new Map<string, LineageHop | null>()
    const cancelIntentCache = new Map<string, number[]>()
    // Bootstrap without a directory: the job id is a session id, never a
    // filesystem path. Every later walk uses the real directory the hop
    // carries back.
    const root = await readHop(sessionPort, context.jobID, undefined, hopCache)
    if (root === null) {
      return {
        asks: [],
        isDispatchedSubsessionCaller: await isDispatchedSubsessionCaller(sessionPort, askRegistry, context.parentID),
        allAlreadySurfacedInCurrentTurn: false,
      }
    }
    const directory = root.directory

    let pullSucceeded = false
    const pullStartedAt = clock.now()
    let pulled: ReadonlyArray<HostPendingPermission> | undefined
    // A fallback pull is session-scoped, so reconciliation must not evict other
    // sessions' asks in the same workspace; a successful global pull is
    // directory-wide.
    let pullScope: { readonly sessionID: string } | undefined
    const globalResult = await permissionPort.list({ directory })
    if (globalResult.ok) {
      pulled = globalResult.value
    } else if (permissionPort.listForSession !== undefined) {
      const sessionResult = await permissionPort.listForSession({ sessionID: context.childSessionID, directory })
      if (sessionResult.ok) {
        pulled = sessionResult.value
        pullScope = { sessionID: context.childSessionID }
      }
    }
    if (pulled !== undefined) {
      askRegistry.reconcileWithPull(directory, pulled, pullStartedAt, clock.now(), pullScope)
      pullSucceeded = true
    }

    const jobChain = await buildJobChain(sessionPort, { ...context, directory }, hopCache)
    const now = clock.now()
    const active = askRegistry.getActive(directory)
    // On a pull outage the registry is the only source; surface only entries
    // seen within the outage grace window.
    const visible = pullSucceeded
      ? active
      : active.filter((entry) => now - entry.lastSeenAt <= REGISTRY_OUTAGE_GRACE_MS)
    const relevant: PermissionAskEntry[] = []
    for (const entry of visible) {
      if (!(await askBelongsToJob(sessionPort, entry, context, directory, hopCache))) continue
      if (await askIsCancelled(askRegistry, journal, entry, jobChain, directory, cancelIntentCache)) continue
      relevant.push(entry)
    }

    const callerStatus = await isDispatchedSubsessionCaller(sessionPort, askRegistry, context.parentID)
    const lastHuman =
      relevant.length > 0 && context.parentID !== undefined
        ? await readCallerLastHuman(sessionPort, context.parentID, directory)
        : undefined
    const allSurfaced =
      context.parentID !== undefined && allAlreadySurfacedInCurrentTurn(relevant, lastHuman, context.parentID)

    const asks = relevant.map((entry) =>
      sanitizePendingAsk(
        {
          requestID: entry.requestID,
          sessionID: entry.sessionID,
          permission: entry.permission,
          patterns: entry.patterns,
          firstSeenAt: entry.firstSeenAt,
          job_chain: jobChain,
        },
        now,
      ),
    )

    return {
      asks,
      isDispatchedSubsessionCaller: callerStatus,
      allAlreadySurfacedInCurrentTurn: allSurfaced,
    }
  }
}

// ---------------------------------------------------------------------------
// Registry implementation
// ---------------------------------------------------------------------------

interface WakeListener {
  resolve(): void
}

/**
 * One process-wide ask registry. Active asks are keyed per canonical
 * directory; a bounded LRU history records every ask seen (including those
 * already evicted from active) so the reply guard can recognise an
 * already-resolved request.
 *
 * `onAsked`, `onReplied`, and `removeSession` are the ask-event ingress the V2
 * permission-adapter event loop feeds; `reconcileWithPull` reconciles the
 * active set against session-scoped host pulls.
 */
export class PermissionAskRegistry implements PermissionAskLedger {
  readonly dispatchedSessionIDs = new Set<string>()
  readonly pluginInjectedMessageIDs = new Set<string>()

  private readonly activeByDirectory = new Map<string, Map<string, PermissionAskEntry>>()
  private readonly askHistory = new Map<string, PermissionAskEntry>()
  private readonly versionByDirectory = new Map<string, number>()
  private readonly wakeListeners = new Map<string, Set<WakeListener>>()
  private readonly cancelEpochs = new Map<string, { at: number; seq: number }>()
  private readonly coordinatorTurnEndedByJob = new Map<string, CoordinatorTurnEnded>()
  private cancelSeq = 0

  onAsked(input: PendingAskInput, now: number): PermissionAskEntry {
    const key = canonicalKey(input.directory)
    const active = this.activeByDirectory.get(key) ?? new Map<string, PermissionAskEntry>()
    this.activeByDirectory.set(key, active)
    const existing = active.get(input.requestID)
    let entry: PermissionAskEntry
    if (existing !== undefined) {
      existing.permission = input.permission
      existing.patterns = [...input.patterns]
      existing.directory = input.directory
      existing.lastSeenAt = now
      entry = existing
    } else {
      entry = {
        requestID: input.requestID,
        sessionID: input.sessionID,
        directory: input.directory,
        permission: input.permission,
        patterns: [...input.patterns],
        firstSeenAt: now,
        lastSeenAt: now,
      }
      active.set(input.requestID, entry)
    }
    this.touchHistory(entry)
    this.bumpVersion(key)
    this.fireWake(key)
    return entry
  }

  getActive(directory: string): ReadonlyArray<PermissionAskEntry> {
    const active = this.activeByDirectory.get(canonicalKey(directory))
    return active === undefined ? [] : [...active.values()]
  }

  getHistory(requestID: string): PermissionAskEntry | undefined {
    const entry = this.askHistory.get(requestID)
    if (entry !== undefined) this.touchHistory(entry)
    return entry
  }

  getVersion(directory: string): number {
    return this.versionByDirectory.get(canonicalKey(directory)) ?? 0
  }

  waitForAskWake(directory: string, seenVersion: number, signal?: AbortSignal): Promise<void> {
    const key = canonicalKey(directory)
    if ((this.versionByDirectory.get(key) ?? 0) > seenVersion) return Promise.resolve()
    if (signal?.aborted === true) {
      return Promise.reject(new DOMException("aborted", "AbortError"))
    }
    return new Promise<void>((resolve, reject) => {
      const listeners = this.wakeListeners.get(key) ?? new Set<WakeListener>()
      this.wakeListeners.set(key, listeners)
      const listener: WakeListener = {
        resolve: () => {
          cleanup()
          resolve()
        },
      }
      const onAbort = (): void => {
        cleanup()
        reject(new DOMException("aborted", "AbortError"))
      }
      const cleanup = (): void => {
        listeners.delete(listener)
        signal?.removeEventListener("abort", onAbort)
      }
      listeners.add(listener)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  reconcileWithPull(
    directory: string,
    pulledAsks: ReadonlyArray<HostPendingPermission>,
    pullStartedAt: number,
    now: number,
    options?: { readonly sessionID?: string },
  ): void {
    const key = canonicalKey(directory)
    const active = this.activeByDirectory.get(key) ?? new Map<string, PermissionAskEntry>()
    this.activeByDirectory.set(key, active)
    const pulledByID = new Map(pulledAsks.map((ask) => [ask.id, ask]))
    const scope = options?.sessionID
    for (const [requestID, entry] of [...active]) {
      // A session-scoped pull only owns entries of that session. Without a
      // scope the pull is directory-wide (the genuinely global-list case).
      if (scope !== undefined && entry.sessionID !== scope) continue
      if (entry.firstSeenAt < pullStartedAt && !pulledByID.has(requestID)) {
        active.delete(requestID)
      }
    }
    for (const ask of pulledByID.values()) {
      const existing = active.get(ask.id)
      if (existing !== undefined) {
        existing.lastSeenAt = now
        this.touchHistory(existing)
        continue
      }
      const entry: PermissionAskEntry = {
        requestID: ask.id,
        sessionID: ask.sessionID,
        directory,
        permission: ask.permission,
        patterns: [...ask.patterns],
        firstSeenAt: now,
        lastSeenAt: now,
      }
      active.set(ask.id, entry)
      this.touchHistory(entry)
    }
  }

  evictActive(directory: string, requestID: string): void {
    this.activeByDirectory.get(canonicalKey(directory))?.delete(requestID)
  }

  markSurfaced(requestID: string, surfaced: PendingAskSurfaced): void {
    const entry = this.askHistory.get(requestID)
    if (entry === undefined) return
    if (entry.surfaced !== undefined) return
    entry.surfaced = surfaced
    this.touchHistory(entry)
  }

  onReplied(requestID: string, now: number): void {
    const entry = this.askHistory.get(requestID)
    if (entry === undefined) return
    entry.replied = true
    entry.lastSeenAt = now
    this.activeByDirectory.get(canonicalKey(entry.directory))?.delete(requestID)
    this.touchHistory(entry)
  }

  markCancelEpoch(sessionOrJobID: string, now: number): void {
    this.cancelSeq += 1
    this.cancelEpochs.set(sessionOrJobID, { at: now, seq: this.cancelSeq })
  }

  getCancelledAt(nodeID: string): number | undefined {
    return this.cancelEpochs.get(nodeID)?.at
  }

  clearSessionCancelled(sessionID: string): void {
    this.cancelEpochs.delete(sessionID)
  }

  recordCoordinatorTurnEnded(jobID: string, value: CoordinatorTurnEnded): void {
    this.coordinatorTurnEndedByJob.set(jobID, value)
  }

  peekCoordinatorTurnEnded(jobID: string): CoordinatorTurnEnded | undefined {
    return this.coordinatorTurnEndedByJob.get(jobID)
  }

  consumeCoordinatorTurnEnded(jobID: string): CoordinatorTurnEnded | undefined {
    const value = this.coordinatorTurnEndedByJob.get(jobID)
    this.coordinatorTurnEndedByJob.delete(jobID)
    return value
  }

  removeSession(sessionID: string): void {
    for (const [key, active] of this.activeByDirectory) {
      for (const [requestID, entry] of [...active]) {
        if (entry.sessionID === sessionID) active.delete(requestID)
      }
      if (active.size === 0) this.activeByDirectory.delete(key)
    }
    for (const [requestID, entry] of [...this.askHistory]) {
      if (entry.sessionID === sessionID) this.askHistory.delete(requestID)
    }
    this.dispatchedSessionIDs.delete(sessionID)
    this.cancelEpochs.delete(sessionID)
    for (const [jobID, value] of [...this.coordinatorTurnEndedByJob]) {
      if (
        jobID === sessionID ||
        value.coordinatorSessionID === sessionID ||
        value.descendantJobIDs.includes(sessionID)
      ) {
        this.coordinatorTurnEndedByJob.delete(jobID)
      }
    }
  }

  private touchHistory(entry: PermissionAskEntry): void {
    this.askHistory.delete(entry.requestID)
    this.askHistory.set(entry.requestID, entry)
    while (this.askHistory.size > MAX_ASK_HISTORY) {
      const oldest = this.askHistory.keys().next()
      if (oldest.done === true) break
      this.askHistory.delete(oldest.value)
    }
  }

  private bumpVersion(key: string): void {
    this.versionByDirectory.set(key, (this.versionByDirectory.get(key) ?? 0) + 1)
  }

  private fireWake(key: string): void {
    const listeners = this.wakeListeners.get(key)
    if (listeners === undefined) return
    this.wakeListeners.delete(key)
    for (const listener of listeners) listener.resolve()
  }
}
