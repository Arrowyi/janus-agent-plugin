import { randomInt } from "node:crypto"
import { z } from "zod"

/**
 * Host-neutral dispatch vocabulary owned by `agent-runtime` from the port
 * migration onward: role/protocol/tier constants, the persisted journal
 * record schemas, the outcome-envelope parser, and the host port contracts.
 *
 * This module must stay free of host coupling; the package isolation test
 * enforces the fitness function. Only standard-library primitives and `zod`
 * are imported.
 */

export const DISPATCH_ROLES = [
  "consultant",
  "tech-lead",
  "author",
  "simple",
  "common-explorer",
  "consultant-analyst",
  "consultant-critic",
  "consultant-auditor",
  "solution-reviewer",
  "code-engineer-junior",
  "code-engineer-senior",
  "code-reviewer-junior",
  "code-reviewer-senior",
  "author-writer-junior",
  "author-writer-senior",
  "author-reviewer-junior",
  "author-reviewer-senior",
] as const
export type DispatchRole = (typeof DISPATCH_ROLES)[number]

export const DISPATCH_PROTOCOLS = [
  "counter_evidence",
  "hypothesis_matrix",
  "plan_robustness",
  "design_premortem",
  "code_plan_review",
] as const

export type DispatchProtocol = (typeof DISPATCH_PROTOCOLS)[number]

/**
 * The review stage a review dispatch declares. A `solution-reviewer` +
 * `code_plan_review` dispatch uses "plan" (the approved plan only) or "final"
 * (the integrated final diff). An `author-reviewer` dispatch uses "outline"
 * (the blueprint before the user outline gate), "unit" (one drafted unit or
 * batch), "reader" (a cold read for reader comprehension), or "final" (the
 * whole finished document).
 */
export const SOLUTION_REVIEWER_STAGES = ["plan", "final"] as const
export const AUTHOR_REVIEWER_STAGES = ["outline", "unit", "reader", "final"] as const
export const DISPATCH_STAGES = ["plan", "outline", "unit", "reader", "final"] as const
export type DispatchStage = (typeof DISPATCH_STAGES)[number]
export type AuthorReviewerStage = (typeof AUTHOR_REVIEWER_STAGES)[number]

/**
 * Execution tiers a dispatch can request. Kept as an optional model-routing
 * record on a job spec (a `tier_models` / `mode_models` override); the model
 * itself is chosen by the dispatched role, so a tier never selects a seat.
 * The values mirror the runtime config tiers.
 */
export const DISPATCH_TIERS = ["fast", "standard", "deep"] as const
export type DispatchTier = (typeof DISPATCH_TIERS)[number]

export const PRODUCTION_WAIT_BUDGET_MS = 1_800_000
export const DEFAULT_WAIT_MS = PRODUCTION_WAIT_BUDGET_MS

/**
 * Session-title prefix that marks a session as a plugin-created dispatch job
 * root (or attempt child). The single owner of the marker literal; the
 * journal, cancel, lifecycle, and tool modules all compare against it.
 */
export const DISPATCH_MARKER = "[consultation-dispatch:v1] "

export function normalizeDispatchRole(value: string): DispatchRole | undefined {
  return (DISPATCH_ROLES as readonly string[]).includes(value) ? (value as DispatchRole) : undefined
}

const roleSchema = z.string().transform((value, ctx): DispatchRole => {
  const normalized = normalizeDispatchRole(value)
  if (normalized === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `expected one of: ${DISPATCH_ROLES.join(", ")}`,
    })
    return z.NEVER
  }
  return normalized
})

/** Public role argument schema: canonical dispatch names only. */
export const DispatchRoleSchema = roleSchema

/**
 * Persisted message/request identifier. Host-exact ascending ids match
 * `msg_<12 hex><14 base62>`; the schema accepts any `msg_`-prefixed id on the
 * `[0-9A-Za-z_-]` alphabet so replayed or externally supplied ids still parse.
 */
export const messageIdSchema = z.string().regex(/^msg_[0-9A-Za-z_-]+$/, { message: "expected msg_-prefixed message id" })
const sessionIdSchema = z.string().min(1, { message: "expected non-empty session id" })

export class DispatchParseError extends Error {
  readonly _tag = "DispatchParseError" as const
  readonly issues: ReadonlyArray<{ readonly path: string; readonly message: string }>

  constructor(message: string, issues?: ReadonlyArray<{ readonly path: string; readonly message: string }>) {
    super(message)
    this.issues = issues ?? []
  }
}

export type DispatchResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DispatchParseError }

function fromZodError(message: string, zodError: z.ZodError): DispatchParseError {
  const issues = zodError.issues.map((i) => ({
    path: i.path.length === 1 && i.path[0] === "v" ? "version" : i.path.join("."),
    message: i.message,
  }))
  return new DispatchParseError(
    `${message}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    issues,
  )
}

function journalRecord<K extends string, S extends z.ZodRawShape>(kind: K, shape: S) {
  return z.object({ v: z.literal(1), kind: z.literal(kind), ...shape }).strict()
}

export const JobSpecSchema = journalRecord("job-spec", {
  role: roleSchema,
  agent_name: z.string().min(1),
  model_chain: z.array(z.string().nullable()),
  prompt: z.string(),
  parent_id: sessionIdSchema,
  directory: z.string().min(1),
  created_at: z.number().int(),
  protocol: z.enum(DISPATCH_PROTOCOLS).optional(),
  // Caller-declared review stage, persisted for the record (see the review
  // guard for the trust boundary and runtime enforcement).
  stage: z.enum(DISPATCH_STAGES).optional(),
  // Execution tier the dispatch requested, persisted as the optional
  // model-routing record. The dispatched role (not the tier) selects the seat.
  tier: z.enum(DISPATCH_TIERS).optional(),
  // Create-time model binding decision (compare-and-skip): true when the
  // dispatch's mode/tier routing resolved a model different from the role's
  // plain scalar, so every session the job creates (root and retry children)
  // pins the resolved chain model; absent when the chain equals the scalar
  // (or is null), leaving the host agent's own model — plugin-registered or
  // user-overridden at the host level — to stand.
  bind_models: z.boolean().optional(),
  // Continuation fields. `session_id` is the existing dispatch session a
  // continuation job reuses as its attempt-0 target; it is not a child of the
  // continuation job root. `continued_from` is the original job root that
  // owned the target session. Both are absent on a normal launch.
  session_id: sessionIdSchema.optional(),
  continued_from: sessionIdSchema.optional(),
})

export type JobSpec = z.infer<typeof JobSpecSchema>

export const AttemptReservationSchema = journalRecord("attempt-reservation", {
  job_id: sessionIdSchema,
  attempt_index: z.number().int().nonnegative(),
  model: z.string().nullable(),
  message_id: messageIdSchema,
  reserved_at: z.number().int(),
  // Tail transcript entry the attempt was launched against: absent on a fresh
  // session, the last entry id on an idle-gated continued session. Post-
  // compaction turn correlation compares it against the compaction boundary.
  baseline_entry_id: z.string().min(1).optional(),
})

export type AttemptReservation = z.infer<typeof AttemptReservationSchema>

export const AttemptReceiptSchema = journalRecord("attempt-receipt", {
  job_id: sessionIdSchema,
  attempt_index: z.number().int().nonnegative(),
  session_id: sessionIdSchema,
  message_id: messageIdSchema,
  received_at: z.number().int(),
})

export type AttemptReceipt = z.infer<typeof AttemptReceiptSchema>

export const CancelIntentSchema = journalRecord("cancel-intent", {
  job_id: sessionIdSchema,
  intent_at: z.number().int(),
  reason: z.string().optional(),
})

export type CancelIntent = z.infer<typeof CancelIntentSchema>

export const JournalRecordSchema = z.discriminatedUnion("kind", [
  JobSpecSchema,
  AttemptReservationSchema,
  AttemptReceiptSchema,
  CancelIntentSchema,
])

export type JournalRecord = z.infer<typeof JournalRecordSchema>

/**
 * Legacy unsplit role name → the two single-model seat roles.
 */
const LEGACY_JOURNAL_ROLE_SEATS: Readonly<Record<string, readonly [DispatchRole, DispatchRole]>> = {
  "code-engineer": ["code-engineer-junior", "code-engineer-senior"],
  "code-reviewer": ["code-reviewer-junior", "code-reviewer-senior"],
  "author-writer": ["author-writer-junior", "author-writer-senior"],
  "author-reviewer": ["author-reviewer-junior", "author-reviewer-senior"],
}

/**
 * Record-level read normalization for a pre-upgrade `job-spec`. A legacy role
 * name plus its sibling `tier` maps to the matching seat: `fast` → `-junior`,
 * and `standard` / `deep` / absent → `-senior`. Non-job-spec records and
 * canonical roles pass through untouched, so new dispatches still parse
 * strictly against the 17 canonical roles.
 */
export function normalizeLegacyJournalRecord(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  if (record.kind !== "job-spec") return input
  const role = record.role
  if (typeof role !== "string") return input
  // Own-property lookup only: `role` is untrusted persisted data, so a crafted
  // `"constructor"`/`"__proto__"` must never resolve a prototype value.
  if (!Object.hasOwn(LEGACY_JOURNAL_ROLE_SEATS, role)) return input
  const seats = LEGACY_JOURNAL_ROLE_SEATS[role]
  if (seats === undefined) return input
  const seat = record.tier === "fast" ? seats[0] : seats[1]
  return { ...record, role: seat }
}

export function parseJournalRecord(input: unknown): DispatchResult<JournalRecord> {
  const result = JournalRecordSchema.safeParse(normalizeLegacyJournalRecord(input))
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: fromZodError("invalid journal record", result.error) }
}

export const PERMISSION_REPLY_TOOL_NAME = "janus_permission_reply" as const
export const PERMISSION_REPLY_DECISIONS = ["once", "always", "reject"] as const
export type PermissionReplyDecision = (typeof PERMISSION_REPLY_DECISIONS)[number]

// Non-strict so future optional tool arguments remain backward-compatible.
export const PermissionReplyArgsSchema = z.object({
  sessionID: sessionIdSchema,
  requestID: z.string().min(1, { message: "expected non-empty requestID" }),
  reply: z.enum(PERMISSION_REPLY_DECISIONS),
  message: z.string().optional(),
})
export type PermissionReplyArgs = z.infer<typeof PermissionReplyArgsSchema>

/**
 * One hop of the job nesting chain attached to a surfaced pending ask: the
 * job root, its role, and the attempt session the ask was observed in.
 */
export const PendingAskJobHopSchema = z
  .object({ job_id: sessionIdSchema, role: roleSchema, session_id: sessionIdSchema })
  .strict()
export type PendingAskJobHop = z.infer<typeof PendingAskJobHopSchema>

/**
 * One pending permission ask surfaced to a top-level caller in a dispatch
 * envelope. Sanitized by the permission-ask registry (the single owner of the
 * sanitization policy) before it reaches this schema.
 */
export const PendingAskSchema = z
  .object({
    requestID: z.string().min(1),
    sessionID: sessionIdSchema,
    permission: z.string().min(1),
    patterns: z.array(z.string().min(1)).nonempty(),
    age_ms: z.number().int().nonnegative(),
    job_chain: z.array(PendingAskJobHopSchema).nonempty(),
  })
  .strict()
export type PendingAsk = z.infer<typeof PendingAskSchema>

/**
 * One pending-ask probe observation surfaced to the observer. `asks` always
 * carries the sanitized relevant asks, even when the caller is a dispatched
 * sub-session or the asks were already surfaced this turn — those are
 * caller-side decisions (hold / re-yield) the observer makes from the exposed
 * status fields, never a reason to drop an ask silently.
 * `isDispatchedSubsessionCaller` is `"unknown"` when the caller read fails,
 * letting the consumer delay rather than guess.
 */
export interface PendingAsksProbeResult {
  readonly asks: ReadonlyArray<PendingAsk>
  readonly isDispatchedSubsessionCaller: boolean | "unknown"
  readonly allAlreadySurfacedInCurrentTurn: boolean
}

/**
 * Marker recorded when a coordinator role completes its turn while a
 * descendant sub-session still holds a pending permission ask. Kept
 * host-neutral so the dispatch helpers can consume it without importing the
 * adapter's ask registry.
 */
export interface CoordinatorTurnEnded {
  readonly coordinatorSessionID: string
  readonly descendantJobIDs: ReadonlyArray<string>
}

/**
 * The narrow ask-registry surface the dispatch helpers need: the
 * peek-then-consume coordinator-turn-ended ledger. The full ask registry
 * implements this structurally; the engine never depends on the registry's
 * host-facing transport.
 */
export interface CoordinatorTurnLedger {
  peekCoordinatorTurnEnded(jobID: string): CoordinatorTurnEnded | undefined
  consumeCoordinatorTurnEnded(jobID: string): CoordinatorTurnEnded | undefined
}

const attemptSchema = z.object({
  index: z.number().int().nonnegative(),
  model: z.string().nullable(),
})

const envelopeBaseSchema = z
  .object({
    v: z.literal(1),
    job_id: sessionIdSchema,
    role: roleSchema,
    attempt: attemptSchema,
    session_id: sessionIdSchema,
    waited_ms: z.number().int().nonnegative(),
    reason: z.string(),
    next: z.enum(["janus_dispatch_wait", "janus_dispatch_cancel"]),
  })
  .strict()

/**
 * Caller context watermark carried inside an envelope return: the token count
 * of the calling session when it crossed the soft threshold. Envelope forms
 * must never append free text (it would break `parseOutcomeEnvelope`
 * consumers), so the watermark rides as this optional field instead.
 */
const contextWatermarkSchema = z.number().int().nonnegative()

/**
 * Child-session host status surfaced on non-terminal envelopes. Only these
 * three host states are advertised; any other host string is dropped by the
 * observer before it reaches the envelope.
 */
export const DispatchSessionStatusSchema = z.enum(["idle", "busy", "retry"])
export type DispatchSessionStatus = z.infer<typeof DispatchSessionStatusSchema>

export const DispatchEnvelopeSchema = envelopeBaseSchema.extend({
  status: z.enum(["pending", "unknown", "cancelling"], { message: "unsupported envelope status" }),
  context_watermark: contextWatermarkSchema.optional(),
  // Health diagnostics carried on non-terminal envelopes. The observer
  // validates each value before attaching; the strict schema is the second
  // guard, so a malformed value never parses.
  last_activity_ms: z.number().int().nonnegative().optional(),
  running_tool: z.string().min(1).optional(),
  running_tool_ms: z.number().int().nonnegative().optional(),
  session_status: DispatchSessionStatusSchema.optional(),
  stalled_suspect: z.literal(true).optional(),
  // Pending permission asks escalated from a dispatched sub-session to the
  // top-level caller. Surfaced only on non-terminal envelopes.
  pending_asks: z.array(PendingAskSchema).nonempty().optional(),
  // Review-model advisories the caller attaches to a reviewer return. The
  // strict schema rejects an empty array (no advisories means no field).
  review_advisories: z.array(z.string().min(1)).nonempty().optional(),
})

export type DispatchEnvelope = z.infer<typeof DispatchEnvelopeSchema>

export const DispatchCancelledEnvelopeSchema = envelopeBaseSchema.extend({
  status: z.literal("cancelled"),
})

export type DispatchCancelledEnvelope = z.infer<typeof DispatchCancelledEnvelopeSchema>

/**
 * Completed-envelope handle for a dispatch with `return_handle: true`. Carries
 * the base identity fields plus the success `text`; no `next` action is needed
 * because the job is terminal.
 */
export const DispatchCompletedEnvelopeSchema = z
  .object({
    v: z.literal(1),
    status: z.literal("completed"),
    job_id: sessionIdSchema,
    role: roleSchema,
    attempt: attemptSchema,
    session_id: sessionIdSchema,
    waited_ms: z.number().int().nonnegative(),
    text: z.string(),
    context_watermark: contextWatermarkSchema.optional(),
    // Set on an author-reviewer completion whose text carries no parseable
    // structured review report.
    report_check: z.literal("unresolved").optional(),
    // Review-model advisories the caller attaches to a reviewer return. The
    // strict schema rejects an empty array (no advisories means no field).
    review_advisories: z.array(z.string().min(1)).nonempty().optional(),
  })
  .strict()

export type DispatchCompletedEnvelope = z.infer<typeof DispatchCompletedEnvelopeSchema>

export type DispatchOutcome =
  | { readonly kind: "success"; readonly text: string }
  | { readonly kind: "nonterminal"; readonly envelope: DispatchEnvelope }
  | { readonly kind: "cancelled"; readonly envelope: DispatchCancelledEnvelope }
  | { readonly kind: "failure"; readonly reason: string }

const AnyEnvelopeSchema = z.discriminatedUnion("status", [
  DispatchEnvelopeSchema,
  DispatchCancelledEnvelopeSchema,
  DispatchCompletedEnvelopeSchema,
])

export function parseOutcomeEnvelope(
  json: string,
): DispatchResult<DispatchEnvelope | DispatchCancelledEnvelope | DispatchCompletedEnvelope> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (e) {
    return { ok: false, error: new DispatchParseError(`outcome is not valid JSON: ${e instanceof Error ? e.message : String(e)}`) }
  }
  const result = AnyEnvelopeSchema.safeParse(parsed)
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: fromZodError("invalid outcome envelope", result.error) }
}

export function serializeOutcome(outcome: DispatchOutcome): string {
  switch (outcome.kind) {
    case "success":
      return outcome.text
    case "nonterminal":
    case "cancelled":
      return JSON.stringify(outcome.envelope)
    case "failure":
      return `Error: ${outcome.reason}`
  }
}

export const WaitArgsSchema = z.object({
  job_id: sessionIdSchema,
  wait_ms: z.number().int().min(0).max(PRODUCTION_WAIT_BUDGET_MS).default(DEFAULT_WAIT_MS),
})

export type WaitArgs = z.infer<typeof WaitArgsSchema>

export function parseWaitArgs(input: unknown): DispatchResult<WaitArgs> {
  const result = WaitArgsSchema.safeParse(input)
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: fromZodError("invalid wait args", result.error) }
}

/**
 * Args for `janus_dispatch_continue`. `role` is optional: it is inferred from
 * the target session's owning job spec and validated when supplied.
 */
export const ContinueArgsSchema = z
  .object({
    session_id: sessionIdSchema,
    prompt: z.string(),
    role: roleSchema.optional(),
    // Accepted but not yet validated/used; the mandatory guard ships later.
    reviews_job_ids: z.array(z.string()).optional(),
  })
  .strict()

export type ContinueArgs = z.infer<typeof ContinueArgsSchema>

export function parseDispatchRole(input: unknown): DispatchResult<DispatchRole> {
  const result = roleSchema.safeParse(input)
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: fromZodError("invalid dispatch role", result.error) }
}

export function parseContinueArgs(input: unknown): DispatchResult<ContinueArgs> {
  const result = ContinueArgsSchema.safeParse(input)
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: fromZodError("invalid continue args", result.error) }
}

// ---------------------------------------------------------------------------
// Host-neutral port contracts
// ---------------------------------------------------------------------------

export type PortResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

export type GetSessionResult =
  | { readonly ok: true; readonly status: "found"; readonly session: HostSessionInfo }
  | { readonly ok: true; readonly status: "not-found" }
  | { readonly ok: false; readonly error: string }

export interface HostSessionInfo {
  readonly id: string
  readonly parentID?: string
  readonly directory: string
  readonly title: string
  readonly time: { readonly created: number; readonly updated: number; readonly busy?: number; readonly idle?: number }
}

/**
 * Token usage of an assistant message. Every field stays optional: the context
 * watermark read must skip a message whose usage is absent or malformed, never
 * fail. The five accounted fields are input, output, reasoning, and cache
 * read/write.
 */
export interface HostTokenUsage {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cache?: { readonly read?: number; readonly write?: number }
}

export interface HostTurnAssistantMessage {
  readonly id: string
  readonly createdAt: number
  readonly completedAt?: number
  readonly text: string
  readonly finish?: string
  readonly error?: unknown
  readonly tokens?: HostTokenUsage
  /**
   * Newest part-level activity timestamp observed for this assistant message
   * (text/tool part `time.end`/`time.created` style evidence the host exposes).
   * Optional so a port that only exposes message timestamps keeps the previous
   * behavior; the observer folds it into `lastActivityAt`.
   */
  readonly activityAt?: number
  readonly toolCalls: ReadonlyArray<{
    readonly name: string
    readonly status: "streaming" | "running" | "completed" | "error"
    readonly startedAt?: number
    /**
     * Completion timestamp of the tool call, when the host exposes it. The
     * observer folds it into `lastActivityAt` so a recently-completed tool
     * does not look stale.
     */
    readonly completedAt?: number
  }>
}

export interface HostTurnSnapshot {
  readonly requestFound: boolean
  readonly assistantMessages: ReadonlyArray<HostTurnAssistantMessage>
  readonly terminalIdle?: { readonly outcome: "succeeded" | "failed" | "interrupted"; readonly error?: unknown }
  /**
   * Id of the last transcript message read for this turn's session (any role),
   * used by the observer's idle-confirmation path to distinguish a superseded
   * in-flight request from the tail request. Optional so a port that does not
   * expose a tail message id keeps the previous behavior.
   */
  readonly tailMessageID?: string
}

export interface JournalStorePort {
  append(input: { readonly jobID: string; readonly directory: string; readonly record: JournalRecord }): Promise<PortResult<void>>
  read(input: { readonly jobID: string; readonly directory: string }): Promise<PortResult<ReadonlyArray<JournalRecord>>>
  deleteByJobId(jobID: string): Promise<void>
}

export interface HostSessionPort {
  createSession(input: {
    readonly parentID?: string
    readonly title: string
    readonly directory: string
    readonly agentName: string
    readonly model: { readonly providerID: string; readonly modelID: string } | null
  }): Promise<PortResult<HostSessionInfo>>
  getSession(input: { readonly sessionID: string; readonly directory?: string }): Promise<GetSessionResult>
  listChildSessions(input: { readonly parentID: string; readonly directory: string }): Promise<PortResult<ReadonlyArray<HostSessionInfo>>>
  readSessionTailEntryId(input: { readonly sessionID: string; readonly directory: string }): Promise<PortResult<string | undefined>>
  submitTurn(input: {
    readonly sessionID: string
    readonly directory: string
    readonly requestMessageID: string
    readonly prompt: string
    readonly agentName: string
    readonly model: { readonly providerID: string; readonly modelID: string } | null
  }): Promise<PortResult<void>>
  readTurn(input: {
    readonly sessionID: string
    readonly directory: string
    readonly requestMessageID: string
    readonly baselineEntryID?: string
    readonly reservedAt: number
  }): Promise<PortResult<HostTurnSnapshot>>
  readCallerContextTokens(input: { readonly sessionID: string; readonly directory: string }): Promise<PortResult<number | undefined>>
  readLastHumanUserMessageId(input: { readonly sessionID: string; readonly directory: string }): Promise<PortResult<string | undefined>>
  interruptSession(input: { readonly sessionID: string; readonly directory: string }): Promise<PortResult<boolean>>
  readSessionStatus(input: { readonly sessionID: string; readonly directory: string }): Promise<PortResult<DispatchSessionStatus | undefined>>
}

/**
 * One pending permission ask as returned by a host permission surface. Field
 * names stay aligned with the plugin's own vocabulary; the host adapter
 * normalizes the host's payload fields into this shape.
 */
export interface HostPendingPermission {
  readonly id: string
  readonly sessionID: string
  readonly permission: string
  readonly patterns: ReadonlyArray<string>
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly createdAt?: number
}

export interface HostPermissionPort {
  list(input: { readonly directory?: string }): Promise<PortResult<ReadonlyArray<HostPendingPermission>>>
  listForSession?(input: { readonly sessionID: string; readonly directory?: string }): Promise<PortResult<ReadonlyArray<HostPendingPermission>>>
  reply(input: {
    readonly sessionID: string
    readonly requestID: string
    readonly reply: PermissionReplyDecision
    readonly message?: string
    readonly directory?: string
  }): Promise<PortResult<boolean>>
}

/**
 * The normalized permission-ask event payload: a request id, the session it
 * was observed in, the workspace directory, the permission family, and the
 * concrete patterns the host asked about.
 */
export interface PendingAskInput {
  readonly requestID: string
  readonly sessionID: string
  readonly directory: string
  readonly permission: string
  readonly patterns: ReadonlyArray<string>
}

/**
 * Adapter-to-core event sink: the host event subscriber normalizes each raw
 * event's payload fields (an ask's payload id becomes `requestID`, its payload
 * session becomes `sessionID`, its action becomes `permission`, its resources
 * become `patterns`; a reply carries `requestID`; a session deletion carries
 * `sessionID`) before invoking this sink on the ask registry and the journal
 * store.
 */
export interface HostAskEventSink {
  onAsked(input: PendingAskInput, now: number): void
  onReplied(requestID: string, now: number): void
  onSessionDeleted(sessionID: string): Promise<void>
}

export interface KeyedMutex {
  withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>
}

/** Host-neutral wall clock + interruptible sleep used by the observer. */
export interface Clock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

// ---------------------------------------------------------------------------
// Host-exact ascending `msg_` identifiers
// ---------------------------------------------------------------------------

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const ID_TIME_HEX_LENGTH = 12
const ID_RANDOM_LENGTH = 14
const SUB_MS_MODULUS = 0x1000
const TIME_MASK = 0xffffffffffffn

let subMsCounter = 0

/**
 * Generate a host-exact ascending message id: `msg_` + 12 lowercase hex chars
 * encoding the low 48 bits of `nowMs * 0x1000 + subMsCounter` + 14 base62
 * random chars. Within one millisecond the encoded prefix is monotonically
 * non-decreasing because the sub-millisecond counter increments per call.
 */
export function makeMessageID(): string {
  subMsCounter = (subMsCounter + 1) % SUB_MS_MODULUS
  const timeBits = (BigInt(Date.now()) * BigInt(SUB_MS_MODULUS) + BigInt(subMsCounter)) & TIME_MASK
  const time = timeBits.toString(16).padStart(ID_TIME_HEX_LENGTH, "0")
  let random = ""
  for (let i = 0; i < ID_RANDOM_LENGTH; i++) {
    random += BASE62.charAt(randomInt(0, BASE62.length))
  }
  return `msg_${time}${random}`
}

/** Attempt request ids share the host-exact `msg_` shape. */
export function makeAttemptRequestID(): string {
  return makeMessageID()
}
