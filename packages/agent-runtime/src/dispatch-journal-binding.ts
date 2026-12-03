import path from "node:path"

import {
  DISPATCH_MARKER,
  type AttemptReceipt,
  type AttemptReservation,
  type CancelIntent,
  type HostSessionInfo,
  type JobSpec,
  type JournalRecord,
} from "./dispatch-contract.ts"

/**
 * Host-neutral port of the dispatch journal binding. The journal store records
 * are bound to the owning job root and validated against the host session
 * snapshot (the job root and its attempt children). Ownership is enforced by
 * the caller-supplied `expectedParentID`, so only the owning caller session
 * binds its own job.
 */
export interface JournalBindingSnapshot {
  readonly root: HostSessionInfo
  readonly records: ReadonlyArray<JournalRecord>
  readonly children: ReadonlyArray<HostSessionInfo>
}

export interface BindJobInput {
  readonly jobID: string
  readonly directory: string
  readonly expectedParentID: string
}

export interface BoundJob {
  readonly jobID: string
  readonly spec: JobSpec
  readonly reservations: AttemptReservation[]
  readonly receipts: AttemptReceipt[]
  readonly cancelIntents: CancelIntent[]
  readonly children: HostSessionInfo[]
  readonly records: JournalRecord[]
}

export type JournalBindingErrorReason = "job-unavailable" | "invalid-job"

export class JournalBindingError extends Error {
  readonly _tag = "JournalBindingError" as const
  constructor(
    readonly reason: JournalBindingErrorReason,
    message: string,
  ) {
    super(message)
  }
}

export type JournalBindingResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: JournalBindingError }

/**
 * Canonical workspace spelling for binding comparisons: normalize redundant
 * separators and `.` segments, then drop a trailing separator (Node's
 * `path.normalize` preserves it). `/tmp/project`, `/tmp//project`, and
 * `/tmp/project/` all compare equal.
 */
export function normalizeWorkspacePath(directory: string): string {
  const normalized = path.normalize(directory)
  return normalized.length > 1 ? normalized.replace(/[\\/]+$/, "") : normalized
}

function matchesDispatchTitle(title: string, role: string): boolean {
  return title === `${DISPATCH_MARKER}${role}`
}

export interface JournalRecordSemantics {
  readonly reservations: AttemptReservation[]
  readonly receipts: AttemptReceipt[]
  readonly cancelIntents: CancelIntent[]
}

/**
 * Record-only journal validation (no host root/child snapshot needed): every
 * record belongs to the job, reservations occupy valid model-chain slots
 * without conflicting duplicates, receipts correlate to a reservation and
 * name a permitted session, and duplicate receipts agree. `bindJob` adds the
 * host-root/title/child checks on top; the store's port-less read uses this
 * subset (production always supplies the session port and gets the full
 * binding).
 */
export function validateJournalRecordSemantics(
  spec: JobSpec,
  records: ReadonlyArray<JournalRecord>,
  input: BindJobInput,
  permittedReceiptSessionIDs: ReadonlySet<string>,
): JournalBindingResult<JournalRecordSemantics> {
  const fail = (message: string): JournalBindingResult<never> => ({
    ok: false,
    error: new JournalBindingError("invalid-job", message),
  })
  const reservations = records.filter((record): record is AttemptReservation => record.kind === "attempt-reservation")
  const receipts = records.filter((record): record is AttemptReceipt => record.kind === "attempt-receipt")
  const cancelIntents = records.filter((record): record is CancelIntent => record.kind === "cancel-intent")
  if ([...reservations, ...receipts, ...cancelIntents].some((record) => record.job_id !== input.jobID)) {
    return fail("journal binding mismatch")
  }

  const reservationByAttempt = new Map<number, AttemptReservation>()
  for (const reservation of reservations) {
    if (
      reservation.attempt_index < 0 ||
      reservation.attempt_index >= spec.model_chain.length ||
      reservation.model !== (spec.model_chain[reservation.attempt_index] ?? null)
    ) {
      return fail("invalid journal semantics")
    }
    const previous = reservationByAttempt.get(reservation.attempt_index)
    if (previous !== undefined && (previous.model !== reservation.model || previous.message_id !== reservation.message_id)) {
      return fail("invalid journal semantics")
    }
    reservationByAttempt.set(reservation.attempt_index, reservation)
  }

  const receiptByAttempt = new Map<number, AttemptReceipt>()
  for (const receipt of receipts) {
    const previous = receiptByAttempt.get(receipt.attempt_index)
    if (previous !== undefined && (previous.session_id !== receipt.session_id || previous.message_id !== receipt.message_id)) {
      return fail("invalid journal semantics")
    }
    receiptByAttempt.set(receipt.attempt_index, receipt)
    if (!permittedReceiptSessionIDs.has(receipt.session_id)) {
      return fail("receipt references unknown session")
    }
    const reservation = reservationByAttempt.get(receipt.attempt_index)
    if (reservation === undefined || reservation.message_id !== receipt.message_id) {
      return fail("receipt references unknown reservation")
    }
  }

  return { ok: true, value: { reservations, receipts, cancelIntents } }
}

export function bindJob(snapshot: JournalBindingSnapshot, input: BindJobInput): JournalBindingResult<BoundJob> {
  const { records, root } = snapshot
  const directory = normalizeWorkspacePath(input.directory)
  const fail = (reason: JournalBindingErrorReason, message: string): JournalBindingResult<never> => ({
    ok: false,
    error: new JournalBindingError(reason, message),
  })

  // The host root must itself belong to the caller and the requested
  // workspace; a matching journal spec alone never establishes ownership.
  if (root.parentID !== input.expectedParentID) return fail("job-unavailable", "job root ownership mismatch")
  if (normalizeWorkspacePath(root.directory) !== directory) return fail("job-unavailable", "job root workspace mismatch")

  const specs = records.filter((record): record is JobSpec => record.kind === "job-spec")
  if (specs.length !== 1) return fail("invalid-job", specs.length === 0 ? "no job spec found" : "multiple job specs found")
  const spec = specs[0]
  if (spec === undefined) return fail("invalid-job", "no job spec found")
  if (
    spec.parent_id !== input.expectedParentID ||
    normalizeWorkspacePath(spec.directory) !== directory ||
    !matchesDispatchTitle(root.title, spec.role)
  ) {
    return fail("job-unavailable", "job binding mismatch")
  }

  const children = [...snapshot.children]
  if (children.some((child) => child.parentID !== input.jobID || normalizeWorkspacePath(child.directory) !== directory)) {
    return fail("invalid-job", "child binding mismatch")
  }
  // A receipt may reference the job root, a child attempt session, or — for a
  // continuation job — the reused target session named by spec.session_id.
  const permittedSessionIDs = new Set<string>([input.jobID, ...children.map((child) => child.id)])
  if (spec.session_id !== undefined) permittedSessionIDs.add(spec.session_id)
  const semantics = validateJournalRecordSemantics(spec, records, input, permittedSessionIDs)
  if (!semantics.ok) return semantics
  return {
    ok: true,
    value: {
      jobID: input.jobID,
      spec,
      reservations: semantics.value.reservations,
      receipts: semantics.value.receipts,
      cancelIntents: semantics.value.cancelIntents,
      children,
      records: [...records],
    },
  }
}
