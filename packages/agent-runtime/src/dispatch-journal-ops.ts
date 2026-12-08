import { normalize } from "node:path"

import {
  DISPATCH_MARKER,
  type Clock,
  type DispatchProtocol,
  type DispatchRole,
  type DispatchStage,
  type DispatchTier,
  type HostSessionPort,
  type JournalRecord,
  type JournalStorePort,
  type JobSpec,
  type PortResult,
} from "./dispatch-contract.ts"
import type { LoadJobInput, LoadedJournal } from "./dispatch-journal.ts"
import { splitModel } from "./dispatch-helpers.ts"
import { isAuthorWriterRole, isCodeEngineerRole } from "./role-specs.ts"

/**
 * Store-backed journal operations for the dispatch engine. The off-session
 * XDG JSONL `JournalStore` is the single persisted journal source of truth:
 * these helpers read and validate journal records directly from it and never
 * scrape a host session transcript.
 */

/** The reviewed-job role group a review-seat guard looks up: both seats match. */
export type ReviewedJobGroup = "code-engineer" | "author-writer"

const REVIEWED_JOB_LABEL: Record<ReviewedJobGroup, string> = {
  "code-engineer": "code-engineer task",
  "author-writer": "author-writer unit",
}

function belongsToGroup(role: DispatchRole, group: ReviewedJobGroup): boolean {
  return group === "code-engineer" ? isCodeEngineerRole(role) : isAuthorWriterRole(role)
}

export type JobModelGuardResult =
  | {
      readonly ok: true
      readonly model: string | null
      readonly role: DispatchRole
      readonly tier: DispatchTier | undefined
    }
  | {
      readonly ok: false
      readonly reason: "not-found" | "read-error" | "not-reviewed-root" | "invalid-job"
      readonly message: string
    }

function jobSpecs(records: ReadonlyArray<JournalRecord>): JobSpec[] {
  return records.filter((record): record is JobSpec => record.kind === "job-spec")
}

/**
 * Cross-session read-only lookup for the review-seat guard: the pinned model,
 * role, and tier of a reviewed job root — a code-engineer task for the R&D
 * review seats, an author-writer unit for the documentation reviewer. Both
 * seats of the group are accepted. Ownership is deliberately NOT checked: a
 * later controller session must still verify a job dispatched by an earlier
 * controller. A continuation job root (its spec carries `continued_from`) is
 * rejected with a pointer to the original root; an attempt session id has no
 * spec to read and is rejected as not-found.
 */
export async function loadJobModelForGuard(
  store: JournalStorePort,
  input: { readonly jobID: string; readonly directory: string; readonly expectedGroup: ReviewedJobGroup },
): Promise<JobModelGuardResult> {
  const directory = normalize(input.directory)
  const label = REVIEWED_JOB_LABEL[input.expectedGroup]
  const read = await store.read({ jobID: input.jobID, directory })
  if (!read.ok) {
    return { ok: false, reason: "read-error", message: `job records read failed for ${input.jobID} in ${directory}` }
  }

  const specs = jobSpecs(read.value)
  if (specs.length === 0) {
    return {
      ok: false,
      reason: "not-found",
      message: `no job spec found for ${input.jobID}; pass the ${label}'s root job_id (the job_id from janus_dispatch), not an approval session id`,
    }
  }
  if (specs.length > 1) {
    return { ok: false, reason: "invalid-job", message: `multiple job specs found in job ${input.jobID}` }
  }
  const spec = specs[0]
  if (spec === undefined) {
    return { ok: false, reason: "not-found", message: `no job spec found for ${input.jobID}` }
  }

  if (normalize(spec.directory) !== directory) {
    return {
      ok: false,
      reason: "not-found",
      message: `job ${input.jobID} records a different workspace; reviews_job_ids must reference ${input.expectedGroup} jobs in the current workspace`,
    }
  }
  if (spec.continued_from !== undefined) {
    return {
      ok: false,
      reason: "not-reviewed-root",
      message: `job ${input.jobID} is a continuation job root; pass the original ${label}'s root job_id (${spec.continued_from})`,
    }
  }
  if (!belongsToGroup(spec.role, input.expectedGroup)) {
    return {
      ok: false,
      reason: "not-reviewed-root",
      message: `job ${input.jobID} records dispatch role ${spec.role}; reviews_job_ids must reference ${label} jobs`,
    }
  }
  return { ok: true, model: spec.model_chain[0] ?? null, role: spec.role, tier: spec.tier }
}

/**
 * The journal surface the dispatch engine consumes: the neutral store port
 * plus the validated `loadJob` read the orchestrator needs. The concrete XDG
 * JSONL `JournalStore` implements it; tests inject an in-memory fake.
 */
export interface DispatchJournal extends JournalStorePort {
  loadJob(input: LoadJobInput): Promise<PortResult<LoadedJournal>>
}

export interface JournalOpError {
  readonly message: string
  readonly jobID?: string
}

export interface CreateJobInput {
  readonly parentID: string
  readonly directory: string
  readonly role: DispatchRole
  readonly agentName: string
  readonly modelChain: ReadonlyArray<string | null>
  readonly prompt: string
  readonly clock: Clock
  readonly protocol?: DispatchProtocol
  readonly stage?: DispatchStage
  readonly tier?: DispatchTier
  /**
   * Create-time binding decision: when true the root session pins the
   * resolved chain head; absent leaves the host agent's own model standing
   * and skips the split (a separator-less head no longer fails create).
   */
  readonly bindModels?: boolean
  /** Existing dispatch session a continuation job reuses as attempt-0 target. */
  readonly sessionID?: string
  /** Original job root that owned the reused target session. */
  readonly continuedFrom?: string
}

export type CreateJobOutcome =
  | { readonly ok: true; readonly value: { readonly jobID: string } }
  | { readonly ok: false; readonly error: JournalOpError }

/**
 * Create the dispatch job root host session, then persist its `job-spec`.
 * The root pins the resolved chain head only when the caller routed it away
 * from the role's plain scalar (`bindModels`); otherwise the create model
 * stays unset so the host agent's own model stands. A failed spec write
 * returns the already-created root's id so the caller can still name the
 * partial job instead of losing it.
 */
export async function createJob(
  journal: DispatchJournal,
  sessionPort: HostSessionPort,
  input: CreateJobInput,
): Promise<CreateJobOutcome> {
  const directory = normalize(input.directory)
  const title = `${DISPATCH_MARKER}${input.role}`
  // Bind the chain head before any session exists: an unparseable model id
  // fails the job without leaving an orphan root session behind. An unbound
  // job skips the split entirely, so its error surface stays pre-binding.
  let model: { readonly providerID: string; readonly modelID: string } | null = null
  const chainHead = input.modelChain[0] ?? null
  if (input.bindModels === true && chainHead !== null) {
    try {
      model = splitModel(chainHead)
    } catch (error: unknown) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
    }
  }
  const created = await sessionPort.createSession({
    parentID: input.parentID,
    title,
    directory,
    agentName: input.agentName,
    model,
  })
  if (!created.ok) {
    return { ok: false, error: { message: `failed to create job root session: ${created.error}` } }
  }
  const jobID = created.value.id
  const spec: JobSpec = {
    v: 1,
    kind: "job-spec",
    role: input.role,
    agent_name: input.agentName,
    model_chain: [...input.modelChain],
    prompt: input.prompt,
    parent_id: input.parentID,
    directory,
    created_at: input.clock.now(),
    ...(input.protocol !== undefined ? { protocol: input.protocol } : {}),
    ...(input.stage !== undefined ? { stage: input.stage } : {}),
    ...(input.tier !== undefined ? { tier: input.tier } : {}),
    ...(input.bindModels === true ? { bind_models: true } : {}),
    ...(input.sessionID !== undefined ? { session_id: input.sessionID } : {}),
    ...(input.continuedFrom !== undefined ? { continued_from: input.continuedFrom } : {}),
  }
  const appended = await journal.append({ jobID, directory, record: spec })
  if (!appended.ok) {
    return { ok: false, error: { message: `failed to persist job spec: ${appended.error}`, jobID } }
  }
  return { ok: true, value: { jobID } }
}

export interface CreateAttemptSessionInput {
  readonly jobID: string
  readonly directory: string
  readonly role: DispatchRole
  /** Configured dispatch agent the retry session runs under. */
  readonly agentName: string
  /** Raw chain entry for this attempt; null keeps the agent's registered model. */
  readonly model: string | null
}

export type CreateAttemptSessionOutcome =
  | { readonly ok: true; readonly value: { readonly sessionID: string } }
  | { readonly ok: false; readonly error: JournalOpError }

/** Create the fresh child session a retry attempt runs in. */
export async function createAttemptSession(
  sessionPort: HostSessionPort,
  input: CreateAttemptSessionInput,
): Promise<CreateAttemptSessionOutcome> {
  const directory = normalize(input.directory)
  let model: { readonly providerID: string; readonly modelID: string } | null = null
  if (input.model !== null) {
    try {
      model = splitModel(input.model)
    } catch (error: unknown) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
    }
  }
  const created = await sessionPort.createSession({
    parentID: input.jobID,
    title: `${DISPATCH_MARKER}attempt ${input.role}`,
    directory,
    agentName: input.agentName,
    model,
  })
  if (!created.ok) {
    return { ok: false, error: { message: `failed to create attempt session: ${created.error}` } }
  }
  return { ok: true, value: { sessionID: created.value.id } }
}
