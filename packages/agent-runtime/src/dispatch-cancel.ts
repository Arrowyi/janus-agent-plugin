import {
  serializeOutcome,
  type CancelIntent,
  type Clock,
  type DispatchOutcome,
  type DispatchRole,
  type HostPermissionPort,
  type HostSessionPort,
  type KeyedMutex,
} from "./dispatch-contract.ts"
import { makeEnvelope, observationToOutcome } from "./dispatch-helpers.ts"
import { observeDispatch, STARTUP_GRACE_MS, type ObservationOutcome } from "./dispatch-observer.ts"
import type { LoadedJournal } from "./dispatch-journal.ts"
import type { DispatchJournal } from "./dispatch-journal-ops.ts"
import {
  walkParentLineage,
  type PendingAsksProbe,
  type PermissionAskLedger,
} from "./pending-ask-registry.ts"

export interface CancelInput {
  readonly jobID: string
  readonly parentID: string
  readonly directory: string
  readonly signal?: AbortSignal
}

export interface CreateDispatchCancelInput {
  readonly sessionPort: HostSessionPort
  readonly journal: DispatchJournal
  readonly clock?: Clock
  readonly mutex: KeyedMutex
  /** Shared ask registry; absent in tests and no-dependency constructions. */
  readonly askRegistry?: PermissionAskLedger
  /** Per-observation pending-ask probe for the cancellation snapshot. */
  readonly pendingAsksProbe?: PendingAsksProbe
  /** Host permission surface used by the cancel-time ask cleanup (T2). */
  readonly permissionPort?: HostPermissionPort
}

export interface ActiveAttempt {
  readonly index: number
  readonly model: string | null
  readonly sessionID: string
  readonly requestMessageID: string
}

export function findActiveAttempt(
  loaded: Pick<LoadedJournal, "reservations" | "receipts">,
): ActiveAttempt | undefined {
  const reservationByIndex = new Map(loaded.reservations.map((r) => [r.attempt_index, r]))
  const receiptsByIndex = new Map<number, typeof loaded.receipts>()
  for (const receipt of loaded.receipts) {
    const list = receiptsByIndex.get(receipt.attempt_index) ?? []
    list.push(receipt)
    receiptsByIndex.set(receipt.attempt_index, list)
  }
  let activeIndex = -1
  let activeReceipt: (typeof loaded.receipts)[number] | undefined
  for (const [index, list] of receiptsByIndex) {
    const first = list[0]
    if (list.some((r) => r.session_id !== first?.session_id || r.message_id !== first?.message_id)) return undefined
    if (index > activeIndex) {
      activeIndex = index
      activeReceipt = first
    }
  }
  if (activeReceipt === undefined) return undefined
  if (loaded.reservations.some((reservation) => reservation.attempt_index > activeIndex && !receiptsByIndex.has(reservation.attempt_index))) return undefined
  const reservation = reservationByIndex.get(activeReceipt.attempt_index)
  if (reservation === undefined) return undefined
  return { index: activeReceipt.attempt_index, model: reservation.model, sessionID: activeReceipt.session_id, requestMessageID: activeReceipt.message_id }
}

export function createSystemClock(): Clock {
  return {
    now: () => Date.now(),
    sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(new DOMException("aborted", "AbortError")); return }
      const onAbort = () => {
        clearTimeout(timer)
        reject(new DOMException("aborted", "AbortError"))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      }, ms)
      signal?.addEventListener("abort", onAbort, { once: true })
    }),
  }
}

export interface CancelReconciliation {
  readonly sessionPort: HostSessionPort
  readonly journal: DispatchJournal
  readonly clock: Clock
  readonly loaded: LoadedJournal
  readonly active: ActiveAttempt
  /** Caller's startup grace; the snapshot decays it by the attempt's durable age. */
  readonly startupGraceMs?: number
  /** Shared ask registry (cancel epoch + ask eviction). */
  readonly askRegistry?: PermissionAskLedger
  /** Pending-ask probe wired into the cancellation snapshot. */
  readonly pendingAsksProbe?: PendingAsksProbe
  /** Host permission surface used to reject live asks at cancel time. */
  readonly permissionPort?: HostPermissionPort
}

/**
 * Builds the `readSessionStatus` probe shared by `observeAttempt` and
 * `snapshot`. A transport failure throws so the observer records a probe
 * failure rather than a false idle; an absent status stays undefined.
 */
export function createSessionStatusProbe(
  sessionPort: Pick<HostSessionPort, "readSessionStatus">,
  directory: string,
  sessionID: string,
): () => Promise<{ readonly status: string } | undefined> {
  return async () => {
    const result = await sessionPort.readSessionStatus({ sessionID, directory })
    if (!result.ok) throw new Error(result.error)
    if (result.value === undefined) return undefined
    return { status: result.value }
  }
}

export interface ReconcileObservationInput {
  readonly journal: DispatchJournal
  readonly clock: Clock
  readonly jobID: string
  readonly directory: string
  readonly role: DispatchRole
  readonly attempt: { readonly index: number; readonly model: string | null; readonly sessionID: string }
  readonly cancelIntents: ReadonlyArray<CancelIntent>
  readonly waitedMs: number
  /** Consumes the coordinator-turn-ended marker on a completed construction. */
  readonly askRegistry?: PermissionAskLedger
}

/**
 * The single ObservationOutcome -> DispatchOutcome conversion point. A host
 * stop detected by the observer is made monotonic by persisting one
 * `cancel-intent` with `reason: "host-stopped"` before the cancelled envelope
 * is returned; a failed journal write fails closed to a non-terminal `unknown`
 * so an unpersisted terminal verdict can never be handed to the caller.
 */
export async function reconcileObservationOutcome(
  observation: ObservationOutcome,
  input: ReconcileObservationInput,
): Promise<DispatchOutcome> {
  if (observation.kind === "cancelled" && observation.hostStopped === true) {
    const persisted = input.cancelIntents.some((intent) => intent.reason === "host-stopped")
    if (!persisted) {
      const written = await input.journal.append({
        jobID: input.jobID,
        directory: input.directory,
        record: { v: 1, kind: "cancel-intent", job_id: input.jobID, intent_at: input.clock.now(), reason: "host-stopped" },
      })
      if (!written.ok) {
        return makeEnvelope(
          "unknown",
          input.jobID,
          input.role,
          input.attempt,
          input.attempt.sessionID,
          input.waitedMs,
          "host stop detected but cancel intent could not be persisted; retry wait",
        )
      }
    }
  }
  return observationToOutcome(observation, input.jobID, input.role, input.attempt, input.waitedMs, input.askRegistry)
}

function hostStoppedCancelled(
  jobID: string,
  role: DispatchRole,
  attempt: { readonly index: number; readonly model: string | null; readonly sessionID: string },
  waitedMs: number,
): DispatchOutcome {
  return observationToOutcome(
    { kind: "cancelled", reason: "child session stopped by host before response completed" },
    jobID,
    role,
    attempt,
    waitedMs,
  )
}

function diagnosticsFor(before: ObservationOutcome, after?: ObservationOutcome) {
  if (after !== undefined && (after.kind === "pending" || after.kind === "unknown")) return after.diagnostics
  if (before.kind === "pending" || before.kind === "unknown") return before.diagnostics
  return undefined
}

function snapshot(input: CancelReconciliation): Promise<ObservationOutcome> {
  const reservation = input.loaded.reservations.find((record) => record.attempt_index === input.active.index)
  const elapsedMs = reservation === undefined ? 0 : Math.max(0, input.clock.now() - reservation.reserved_at)
  const effectiveGraceMs = Math.max(0, (input.startupGraceMs ?? STARTUP_GRACE_MS) - elapsedMs)
  const directory = input.loaded.spec.directory
  const { askRegistry, pendingAsksProbe } = input
  const askFields = pendingAsksProbe === undefined
    ? {}
    : {
        parentID: input.loaded.spec.parent_id,
        pendingAsks: () => {
          if (askRegistry !== undefined && askRegistry.getActive(directory).length === 0) {
            return Promise.resolve(undefined)
          }
          return pendingAsksProbe({
            jobID: input.loaded.jobID,
            childSessionID: input.active.sessionID,
            parentID: input.loaded.spec.parent_id,
            role: input.loaded.spec.role,
          })
        },
        ...(askRegistry !== undefined
          ? {
              getAskVersion: () => askRegistry.getVersion(directory),
              waitForAskWake: (seenVersion: number, signal?: AbortSignal) =>
                askRegistry.waitForAskWake(directory, seenVersion, signal),
            }
          : {}),
      }
  return observeDispatch({
    sessionPort: input.sessionPort, clock: input.clock, jobID: input.loaded.jobID,
    childSessionID: input.active.sessionID, requestMessageID: input.active.requestMessageID,
    directory, waitBudgetMs: 0, startupGraceMs: effectiveGraceMs,
    sessionStatus: createSessionStatusProbe(input.sessionPort, directory, input.active.sessionID),
    ...(reservation !== undefined ? { reservedAt: reservation.reserved_at } : {}),
    ...(reservation?.baseline_entry_id !== undefined ? { baselineEntryID: reservation.baseline_entry_id } : {}),
    // The cancellation snapshot wants terminal evidence; the coordinator
    // terminal guard (which would override a completed coordinator) stays off.
    ...askFields,
  })
}

/**
 * Cancel-time ask cleanup (T2). After marking the cancel epoch, a fresh pull
 * enumerates the live asks created at or before the epoch in the cancelled
 * subtree and rejects each one, then evicts it from the registry. Best-effort:
 * a pull or reply failure never blocks cancellation.
 */
async function rejectSubtreeAsks(input: CancelReconciliation, epoch: number): Promise<void> {
  const { askRegistry, permissionPort, loaded, active, sessionPort } = input
  if (askRegistry === undefined || permissionPort === undefined) return
  const directory = loaded.spec.directory
  let pulled
  try {
    const result = await permissionPort.list({ directory })
    if (!result.ok) return
    pulled = result.value
  } catch {
    return
  }
  for (const ask of pulled) {
    const history = askRegistry.getHistory(ask.id)
    const sessionID = history?.sessionID ?? ask.sessionID
    const inSubtree =
      sessionID === active.sessionID ||
      sessionID === loaded.jobID ||
      (await walkParentLineage(sessionPort, { startSessionID: sessionID, directory })).path.some((hop) => hop.id === loaded.jobID)
    if (!inSubtree) continue
    const firstSeenAt = history?.firstSeenAt ?? ask.createdAt ?? 0
    if (firstSeenAt > epoch) continue
    try {
      await permissionPort.reply({
        sessionID,
        requestID: ask.id,
        reply: "reject",
        message: "dispatch job cancelled",
        directory,
      })
    } catch {
      // Best-effort rejection: eviction still drops the ask from escalation.
    }
    askRegistry.evictActive(directory, ask.id)
  }
}

// Caller holds the job mutex and has durably persisted cancel intent.
export async function abortAndReconcile(input: CancelReconciliation): Promise<DispatchOutcome> {
  const { sessionPort, loaded, active, clock } = input
  const start = clock.now()
  const reconcile = (observation: ObservationOutcome, waitedMs: number) =>
    reconcileObservationOutcome(observation, {
      journal: input.journal, clock, jobID: loaded.jobID, directory: loaded.spec.directory, role: loaded.spec.role,
      attempt: active, cancelIntents: loaded.cancelIntents, waitedMs, askRegistry: input.askRegistry,
    })
  // T2: an ask on the cancelled attempt (or its subtree) can never be answered
  // once the attempt is aborted, so mark the epoch and reject what is live now.
  const epoch = clock.now()
  input.askRegistry?.markCancelEpoch(loaded.jobID, epoch)
  input.askRegistry?.markCancelEpoch(active.sessionID, epoch)
  await rejectSubtreeAsks(input, epoch)
  const before = await snapshot(input)
  switch (before.kind) {
    case "completed":
    case "cancelled":
      return reconcile(before, clock.now() - start)
    case "failed":
    case "unknown":
      return makeEnvelope("cancelling", loaded.jobID, loaded.spec.role, active, active.sessionID, clock.now() - start, "cancel intent retained; no confirmed active execution", diagnosticsFor(before))
    case "pending":
      break
    default: {
      const exhaustive: never = before
      return exhaustive
    }
  }
  const response = await sessionPort.interruptSession({ sessionID: active.sessionID, directory: loaded.spec.directory })
    .catch((error: unknown) => ({ ok: false as const, error: String(error) }))
  const after = await snapshot(input)
  switch (after.kind) {
    case "completed":
    case "cancelled":
      return reconcile(after, clock.now() - start)
    case "failed":
    case "unknown":
    case "pending":
      return makeEnvelope("cancelling", loaded.jobID, loaded.spec.role, active, active.sessionID, clock.now() - start,
        response.ok ? "cancel requested; awaiting terminal evidence" : "cancel transport failed; intent retained for retry",
        diagnosticsFor(before, after))
    default: {
      const exhaustive: never = after
      return exhaustive
    }
  }
}

export function createDispatchCancel(input: CreateDispatchCancelInput): { readonly cancel: (request: CancelInput) => Promise<string> } {
  const clock = input.clock ?? createSystemClock()
  const unavailable = () => serializeOutcome({ kind: "failure", reason: "consultation dispatch unavailable" })
  async function cancel(request: CancelInput): Promise<string> {
    return input.mutex.withLock(request.jobID, async () => {
      const result = await input.journal.loadJob({ jobID: request.jobID, directory: request.directory, expectedParentID: request.parentID, sessionPort: input.sessionPort })
      if (!result.ok) return unavailable()
      const loaded = result.value
      const active = findActiveAttempt(loaded)
      const hostStopped = loaded.cancelIntents.some((intent) => intent.reason === "host-stopped")
      const askWiring = {
        ...(input.askRegistry !== undefined ? { askRegistry: input.askRegistry } : {}),
        ...(input.pendingAsksProbe !== undefined ? { pendingAsksProbe: input.pendingAsksProbe } : {}),
        ...(input.permissionPort !== undefined ? { permissionPort: input.permissionPort } : {}),
      }
      const reconcile = (observation: ObservationOutcome, waitedMs: number) =>
        reconcileObservationOutcome(observation, {
          journal: input.journal, clock, jobID: loaded.jobID, directory: loaded.spec.directory, role: loaded.spec.role,
          attempt: active ?? { index: loaded.reservations.at(-1)?.attempt_index ?? 0, model: loaded.reservations.at(-1)?.model ?? null, sessionID: loaded.jobID },
          cancelIntents: loaded.cancelIntents, waitedMs, ...(input.askRegistry !== undefined ? { askRegistry: input.askRegistry } : {}),
        })
      let evidence: ObservationOutcome | undefined
      if (active !== undefined) {
        evidence = await snapshot({ sessionPort: input.sessionPort, journal: input.journal, clock, loaded, active, ...askWiring })
        switch (evidence.kind) {
          case "completed":
          case "cancelled":
            return serializeOutcome(await reconcile(evidence, 0))
          case "failed":
          case "pending":
          case "unknown":
            break
          default: {
            const exhaustive: never = evidence
            return exhaustive
          }
        }
        // Host-stop short-circuit: reuse this pre-snapshot (no second read); a
        // racing terminal already returned above, so anything else is cancelled
        // with zero interrupt calls.
        if (hostStopped) {
          if (evidence.kind === "failed") return serializeOutcome(observationToOutcome(evidence, loaded.jobID, loaded.spec.role, active, 0))
          return serializeOutcome(hostStoppedCancelled(loaded.jobID, loaded.spec.role, active, 0))
        }
      } else if (hostStopped) {
        return serializeOutcome(hostStoppedCancelled(loaded.jobID, loaded.spec.role,
          { index: loaded.reservations.at(-1)?.attempt_index ?? 0, model: loaded.reservations.at(-1)?.model ?? null, sessionID: loaded.jobID }, 0))
      }
      if (loaded.cancelIntents.length === 0) {
        const written = await input.journal.append({ jobID: loaded.jobID, directory: loaded.spec.directory,
          record: { v: 1, kind: "cancel-intent", job_id: loaded.jobID, intent_at: clock.now() } })
        if (!written.ok) return serializeOutcome({ kind: "failure", reason: "cancel intent could not be persisted; job retained" })
      }
      if (active === undefined) {
        return serializeOutcome(makeEnvelope("cancelling", loaded.jobID, loaded.spec.role,
          { index: loaded.reservations.at(-1)?.attempt_index ?? 0, model: loaded.reservations.at(-1)?.model ?? null },
          loaded.jobID, 0, "cancel intent retained; awaiting attempt reconciliation"))
      }
      return serializeOutcome(await abortAndReconcile({ sessionPort: input.sessionPort, journal: input.journal, clock, loaded, active, ...askWiring }))
    }, request.signal).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") {
        return serializeOutcome({ kind: "failure", reason: "cancel observation interrupted; existing intent retained" })
      }
      return unavailable()
    })
  }
  return { cancel }
}
