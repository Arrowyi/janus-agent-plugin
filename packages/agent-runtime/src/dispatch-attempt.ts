import {
  makeAttemptRequestID,
  type Clock,
  type DispatchRole,
  type HostSessionPort,
  type JobSpec,
  type PortResult,
} from "./dispatch-contract.ts"
import { createAttemptSession, type DispatchJournal } from "./dispatch-journal-ops.ts"
import { errorText } from "./dispatch-errors.ts"
import { splitModel } from "./dispatch-helpers.ts"
import { COORDINATOR_ROLES, observeDispatch, type ObservationOutcome } from "./dispatch-observer.ts"
import { createSessionStatusProbe, type ActiveAttempt } from "./dispatch-cancel.ts"
import type { PendingAsksProbe, PermissionAskLedger } from "./pending-ask-registry.ts"

export class LaunchError extends Error {
  constructor(message: string, readonly jobID?: string) {
    super(message)
  }
}

export interface AttemptContext {
  readonly sessionPort: HostSessionPort
  readonly journal: DispatchJournal
  readonly clock: Clock
  /** Shared ask registry; absent in tests and any no-dependency construction. */
  readonly askRegistry?: PermissionAskLedger
  /** Per-observation pending-ask probe bound lazily to the observed job. */
  readonly pendingAsksProbe?: PendingAsksProbe
}

export interface AttemptObservation {
  readonly jobID: string
  readonly directory: string
  readonly active: ActiveAttempt
  readonly waitBudgetMs: number
  readonly signal?: AbortSignal
  readonly startupGraceMs?: number
  /** Reservation time anchoring the port's post-compaction turn read. */
  readonly reservedAt?: number
  /** Transcript entry id the attempt launched against, if any. */
  readonly baselineEntryID?: string
  /** The caller-facing dispatch target (the observed session's parent). */
  readonly parentID?: string
  /** The dispatched role, used to gate the coordinator terminal guard. */
  readonly role?: DispatchRole
}

export interface AttemptSubmission {
  readonly jobID: string
  readonly spec: JobSpec
  readonly index: number
  readonly waitBudgetMs: number
  readonly signal?: AbortSignal
  readonly startupGraceMs?: number
}

function hasStatus(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown }
  return (
    (typeof record.status === "number") ||
    (typeof record.statusCode === "number") ||
    (typeof record.code === "number")
  )
}

export async function observeAttempt(context: AttemptContext, request: AttemptObservation): Promise<ObservationOutcome> {
  const { sessionPort, clock, askRegistry, pendingAsksProbe } = context
  const askRequest =
    pendingAsksProbe === undefined || request.role === undefined
      ? {}
      : {
          parentID: request.parentID,
          checkSubtreeAsksOnCompletion: COORDINATOR_ROLES.has(request.role),
          pendingAsks: () => {
            // Skip the real probe while nothing is recorded for this
            // directory, so an ask-free poll keeps the exact pre-escalation
            // call trace.
            if (askRegistry !== undefined && askRegistry.getActive(request.directory).length === 0) {
              return Promise.resolve(undefined)
            }
            return pendingAsksProbe({
              jobID: request.jobID,
              childSessionID: request.active.sessionID,
              parentID: request.parentID,
              role: request.role!,
            })
          },
          ...(askRegistry !== undefined
            ? {
                getAskVersion: () => askRegistry.getVersion(request.directory),
                waitForAskWake: (seenVersion: number, signal?: AbortSignal) =>
                  askRegistry.waitForAskWake(request.directory, seenVersion, signal),
              }
            : {}),
        }
  const observation = await observeDispatch({
    sessionPort, clock, jobID: request.jobID, directory: request.directory,
    childSessionID: request.active.sessionID, requestMessageID: request.active.requestMessageID,
    waitBudgetMs: request.waitBudgetMs, signal: request.signal, startupGraceMs: request.startupGraceMs,
    ...(request.reservedAt !== undefined ? { reservedAt: request.reservedAt } : {}),
    ...(request.baselineEntryID !== undefined ? { baselineEntryID: request.baselineEntryID } : {}),
    sessionStatus: createSessionStatusProbe(sessionPort, request.directory, request.active.sessionID),
    ...askRequest,
  })
  // The terminal guard only exposes the marker; the registry that later
  // consumes it lives here, at the real observation call site.
  if (observation.kind === "pending" && observation.diagnostics?.coordinator_turn_ended !== undefined) {
    askRegistry?.recordCoordinatorTurnEnded(request.jobID, observation.diagnostics.coordinator_turn_ended)
  }
  return observation
}

export async function launchAttempt(context: AttemptContext, request: AttemptSubmission): Promise<{ readonly attempt: ActiveAttempt; readonly observation: ObservationOutcome }> {
  const { sessionPort, journal, clock } = context
  const { jobID, spec, index } = request
  const model = spec.model_chain[index] ?? null
  const requestMessageID = makeAttemptRequestID()
  // Attempt 0 runs in the job root (or the reused continuation target); a
  // retry runs in a fresh child. Read the target tail first so a continued
  // session records the transcript entry it launched against.
  const targetSessionID = spec.session_id ?? jobID
  let baselineEntryID: string | undefined
  if (index === 0) {
    const tail = await sessionPort.readSessionTailEntryId({ sessionID: targetSessionID, directory: spec.directory })
    if (tail.ok) baselineEntryID = tail.value
  }
  // One anchor timestamp for the durable reservation and the initial
  // observation: a later clock read would filter out an assistant/compaction
  // that landed between submission and observation.
  const reservedAt = clock.now()
  const reservation = await journal.append({ jobID, directory: spec.directory, record: {
    v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: index,
    model, message_id: requestMessageID, reserved_at: reservedAt,
    ...(baselineEntryID !== undefined ? { baseline_entry_id: baselineEntryID } : {}),
  } })
  if (!reservation.ok) throw new LaunchError(`failed to persist attempt reservation: ${reservation.error}`, jobID)
  let sessionID = targetSessionID
  if (index > 0) {
    // Retry attempts always run in a fresh attempt child session, even for a
    // continuation job whose attempt 0 reused the target session. The job's
    // bind decision is job-wide: a bound job pins this attempt's chain entry,
    // an unbound one leaves the host agent's own model standing.
    const child = await createAttemptSession(sessionPort, {
      jobID, directory: spec.directory, role: spec.role,
      agentName: spec.agent_name, model: spec.bind_models === true ? model : null,
    })
    if (!child.ok) throw new LaunchError(`failed to create attempt session: ${child.error.message}`, jobID)
    sessionID = child.value.sessionID
  }
  // A fresh launch (or continuation of a target session) is a new attempt, not
  // a cancelled one: clear any cancel epoch left on the reused target and mark
  // the attempt session as dispatched so an ask on it keeps escalating.
  context.askRegistry?.clearSessionCancelled(sessionID)
  context.askRegistry?.dispatchedSessionIDs.add(sessionID)
  const receipt = await journal.append({ jobID, directory: spec.directory, record: {
    v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: index,
    session_id: sessionID, message_id: requestMessageID, received_at: clock.now(),
  } })
  if (!receipt.ok) throw new LaunchError(`failed to persist attempt receipt: ${receipt.error}`, jobID)
  const attempt: ActiveAttempt = { index, model, sessionID, requestMessageID }
  let result: PortResult<void>
  try {
    result = await sessionPort.submitTurn({
      sessionID,
      directory: spec.directory,
      requestMessageID,
      prompt: spec.prompt,
      agentName: spec.agent_name,
      model: model === null ? null : splitModel(model),
    })
  } catch (error: unknown) {
    // A status-bearing submission error is a real host/model rejection (the
    // bridge rethrows those); a bare rejection is a lost acknowledgement.
    if (hasStatus(error)) throw new LaunchError(`promptAsync failed: ${errorText(error)}`, jobID)
    return { attempt, observation: { kind: "unknown", reason: "promptAsync acknowledgement lost" } }
  }
  if (!result.ok) {
    if (result.error.includes("capability unavailable")) throw new LaunchError(result.error, jobID)
    return { attempt, observation: { kind: "unknown", reason: "promptAsync acknowledgement lost" } }
  }
  return { attempt, observation: await observeAttempt(context, {
    jobID, directory: spec.directory, active: attempt, waitBudgetMs: request.waitBudgetMs,
    signal: request.signal, startupGraceMs: request.startupGraceMs,
    reservedAt, ...(baselineEntryID !== undefined ? { baselineEntryID } : {}),
    parentID: spec.parent_id, role: spec.role,
  }) }
}
