import { normalizeModelKey } from "./prompt-assembly.ts"
import {
  resolveRoleModel,
  type ContextWatermarkConfig,
  type JanusPluginConfig,
} from "./plugin-config.ts"
import {
  getRoleSeniority,
  isAuthorReviewerRole,
  isCodeEngineerRole,
  isCodeReviewerRole,
} from "./role-specs.ts"
import type { ModelIdentityResolver } from "./model-identity.ts"
import {
  AUTHOR_REVIEWER_STAGES,
  DISPATCH_MARKER,
  SOLUTION_REVIEWER_STAGES,
  type AuthorReviewerStage,
  type DispatchProtocol,
  type DispatchRole,
  type DispatchStage,
  type HostPermissionPort,
  type HostPendingPermission,
  type HostSessionPort,
  type PermissionReplyArgs,
} from "./dispatch-contract.ts"
import type { ReviewAdvisory } from "./review-advisory.ts"
import { loadJobModelForGuard, type DispatchJournal } from "./dispatch-journal-ops.ts"
import { ROLE_MODEL_FIELDS } from "./dispatch-helpers.ts"
import {
  MAX_LINEAGE_DEPTH,
  REGISTRY_OUTAGE_GRACE_MS,
  walkParentLineage,
  type PermissionAskLedger,
} from "./pending-ask-registry.ts"

/**
 * Runtime author-≠-reviewer guard for the dispatch boundary. A review seat
 * sharing a model — or a model family — with the author it reviews is a
 * reminder, not a rejection: the guard admits the dispatch and returns a
 * non-blocking `ReviewAdvisory` naming the pair, which the caller relays to the
 * user as a confirmation the human owns. Every structural check stays a hard
 * failure. `janus_dispatch` resolves the reviewer model with the call's own
 * mode/tier options and reads each reviewed code-engineer job's pinned model
 * through a cross-session read-only journal query. `janus_dispatch_continue`
 * compares against the target session's durable pinned model, because a
 * continuation never switches models.
 *
 * Trust boundary: `stage` is caller-declared and persisted in the job spec
 * for audit. A caller lying about stage — or about the completeness of
 * `reviews_job_ids` — sits on the same trust boundary as lying about ids at
 * all; the Stage-2 report contract and the plan ledger audit backstop it.
 * The runtime guarantee is exactly: a declared `stage: "final"` implies full
 * validation against the tech-lead and every listed code-engineer job.
 *
 * The documentation reviewer follows the same shape: every `author-reviewer`
 * dispatch declares one of its four stages and lists the `author-writer`
 * jobs it reviews; each listed job must be an author-writer root, a writer job
 * sharing the reviewer's model or family is admitted with an advisory, and a
 * junior review seat must not review a senior writer job except at the
 * `reader` cold-read stage.
 */

const MODEL_FAMILY_PREFIXES: ReadonlyArray<readonly [prefix: string, family: string]> = [
  ["glm", "glm"],
  ["gemini", "gemini"],
  ["kimi", "kimi"],
  ["claude", "anthropic"],
  ["gpt", "openai"],
  ["o1", "openai"],
  ["o3", "openai"],
  ["o4", "openai"],
  ["deepseek", "deepseek"],
  ["grok", "xai"],
  ["qwen", "qwen"],
  ["minimax", "minimax"],
  ["mimo", "mimo"],
  ["hy", "hunyuan"],
  ["step", "stepfun"],
]

/**
 * Map a provider-prefixed model id to its family key. The id is normalized
 * first (provider prefix stripped, alphanumerics only), then matched
 * against the family prefix table. A model that matches no prefix is its
 * own family: its normalized key is returned unchanged, so two different
 * unknown models never collapse into a shared "unknown" family and an
 * exact-model match can never hide behind family aggregation.
 */
export function resolveModelFamily(modelKey: string): string {
  const normalized = normalizeModelKey(modelKey)
  for (const [prefix, family] of MODEL_FAMILY_PREFIXES) {
    if (normalized.startsWith(prefix)) return family
  }
  return normalized
}

/**
 * True when two model ids are the same model or share a vendor family.
 *
 * With an adapter-supplied `ModelIdentityResolver`, exact-model identity is the
 * **normalized raw id** (`normalizeModelKey`, which ignores aliases) and family
 * comes from the resolver's vendor map. The alias-controlled `promptKey` is
 * deliberately NOT used as a same-model predicate: `model_aliases` may borrow
 * another model's prompt block (`model-identity.ts`), so two models with the
 * same `promptKey` can still be different models in different families.
 * Without a resolver the legacy `normalizeModelKey` + `resolveModelFamily`
 * path is retained, so OpenCode's behavior is unchanged.
 */
function sameModelOrFamily(a: string, b: string, resolver?: ModelIdentityResolver): boolean {
  if (resolver !== undefined) {
    if (normalizeModelKey(a) === normalizeModelKey(b)) return true
    const left = resolver(a)
    const right = resolver(b)
    return left.family !== undefined && right.family !== undefined && left.family === right.family
  }
  return normalizeModelKey(a) === normalizeModelKey(b) || resolveModelFamily(a) === resolveModelFamily(b)
}

export type ReviewGuardOutcome =
  | { readonly ok: true; readonly advisories?: ReadonlyArray<ReviewAdvisory> }
  | { readonly ok: false; readonly message: string }

/**
 * Classify a caller's context level against the configured watermark. A
 * disabled watermark is "ok" for every role and token count. Otherwise a
 * code-engineer dispatch at or beyond the hard ceiling is "block" (the
 * fail-fast rejection), any other dispatch at or beyond the warn threshold is
 * "warn" (the return marker), and everything below is "ok".
 */
export function evaluateContextWatermark(
  tokens: number | undefined,
  role: DispatchRole,
  cfg: ContextWatermarkConfig,
): "ok" | "warn" | "block" {
  if (!cfg.enabled) return "ok"
  if (tokens === undefined) return "ok"
  if (isCodeEngineerRole(role) && tokens >= cfg.hard_ceiling_tokens) return "block"
  if (tokens >= cfg.warn_tokens) return "warn"
  return "ok"
}

/**
 * Read the caller session's current context size in tokens through the host
 * session port. The port owns the transcript scan and the accounting rule; a
 * failure or missing usage is undefined and never blocks a dispatch.
 */
export async function readCallerContextTokens(
  sessionPort: Pick<HostSessionPort, "readCallerContextTokens">,
  sessionID: string,
  directory: string,
): Promise<number | undefined> {
  try {
    const result = await sessionPort.readCallerContextTokens({ sessionID, directory })
    return result.ok ? result.value : undefined
  } catch {
    return undefined
  }
}

function pass(): ReviewGuardOutcome {
  return { ok: true }
}

function fail(message: string): ReviewGuardOutcome {
  return { ok: false, message }
}

/**
 * Admit a guarded dispatch, carrying the collected reminders. Duplicate keys
 * collapse into one advisory (the same reviewer/author pair is one reminder)
 * while distinct pairs all survive; an empty collection is a plain pass so a
 * non-overlapping dispatch returns exactly `{ ok: true }`.
 */
function admit(advisories: ReadonlyArray<ReviewAdvisory>): ReviewGuardOutcome {
  const seen = new Set<string>()
  const unique: ReviewAdvisory[] = []
  for (const advisory of advisories) {
    if (seen.has(advisory.key)) continue
    seen.add(advisory.key)
    unique.push(advisory)
  }
  return unique.length === 0 ? { ok: true } : { ok: true, advisories: unique }
}

/**
 * Validate the reviewer model through an adapter resolver: a dispatch must never
 * trust an unpinned (`auto`/`inherit`-style) id. An unmapped vendor family is
 * no family claim and never fails this check. Absent resolver or model passes
 * through so the downstream pinned/exists checks stay authoritative.
 */
function validateReviewerModelIdentity(
  model: string | undefined,
  resolver: ModelIdentityResolver | undefined,
): ReviewGuardOutcome | undefined {
  if (resolver === undefined || model === undefined || model.length === 0) return undefined
  const identity = resolver(model)
  if (!identity.isPinned) {
    return fail(
      `reviewer model ${model} is not pinned (auto/inherit-style); pin a concrete model and retry`,
    )
  }
  return undefined
}

/**
 * The reference model the reviewer is compared against for the overlap
 * reminder. An adapter-supplied `referenceAuthorModel` wins over the
 * config-resolved default so a native host with no OpenCode `MODEL_DEFAULTS`
 * compares against the real author model.
 */
function resolveReferenceModel(
  options: DispatchReviewGuardOptions,
  fallbackRole: "tech-lead" | "architect",
  config: JanusPluginConfig,
): string {
  return options.referenceAuthorModel ?? resolveRoleModel(config, fallbackRole)
}

/**
 * The dedupe key of one overlap reminder: reviewer role, normalized reviewer
 * model, author role, and the author component — the normalized author model
 * when it is known, `job:<jobID>` when the reviewed job pins no model. A known
 * pair therefore dedupes across dispatch rounds, while each unpinned job stays
 * a distinct reminder.
 */
function reviewAdvisoryKey(
  reviewerRole: string,
  reviewerModel: string,
  authorRole: string,
  authorComponent: string,
): string {
  return `${reviewerRole}|${normalizeModelKey(reviewerModel)}|${authorRole}|${authorComponent}`
}

/**
 * The reminder for a reviewer that shares a model or a vendor family with the
 * author it reviews. The message is always non-blank prose and carries the
 * config keys that would remove the overlap, so the caller can relay it to the
 * user as a reminder plus a concrete way out.
 */
function modelOverlapAdvisory(input: {
  readonly seat: string
  readonly reviewerModel: string
  readonly authorRole: string
  readonly authorModel: string
  readonly jobID?: string
  readonly guidance: string
}): ReviewAdvisory {
  const author =
    input.jobID === undefined
      ? `the ${input.authorRole} model ${input.authorModel}`
      : `${input.authorRole} job ${input.jobID} model ${input.authorModel}`
  return {
    key: reviewAdvisoryKey(input.seat, input.reviewerModel, input.authorRole, normalizeModelKey(input.authorModel)),
    message: `review-model reminder: ${input.seat} runs ${input.reviewerModel}, which is the same model or model family as ${author}. The overlap is admitted as a non-blocking reminder, not a failure — confirming it is a human choice; relay this reminder to the user. ${input.guidance}`,
  }
}

/**
 * The reminder for a reviewed job that pins no model, so no overlap could be
 * verified against the reviewer either way.
 */
function unpinnedReviewedJobAdvisory(input: {
  readonly seat: string
  readonly reviewerModel: string
  readonly authorRole: string
  readonly jobID: string
  readonly guidance: string
}): ReviewAdvisory {
  return {
    key: reviewAdvisoryKey(input.seat, input.reviewerModel, input.authorRole, `job:${input.jobID}`),
    message: `review-model reminder: ${input.authorRole} job ${input.jobID} pins no model (model_chain[0] is null), so it could not be verified against ${input.seat} model ${input.reviewerModel}. The review is admitted as a non-blocking reminder, not a failure — confirming it is a human choice; relay this reminder to the user. ${input.guidance}`,
  }
}

/**
 * Role-seniority floor: a junior review seat must not review a senior
 * author job. The floor is role-identity based — there is no tier to fake —
 * so a tier-less or `deep` job can never bypass it.
 */
function reviewerUndercutsAuthorSeat(reviewerRole: DispatchRole, authorRole: DispatchRole): boolean {
  return getRoleSeniority(reviewerRole) === "junior" && getRoleSeniority(authorRole) === "senior"
}

function seniorityFloorMessage(
  reviewerRole: DispatchRole,
  authorRole: DispatchRole,
  jobID: string,
  guidance: string,
): string {
  return `${reviewerRole} seniority floor: a junior review seat cannot review ${authorRole} job ${jobID} — a junior reviewer must not undercut a senior work seat; ${guidance}`
}

export interface DispatchReviewGuardInput {
  readonly role: DispatchRole
  readonly protocol: DispatchProtocol | undefined
  readonly stage: DispatchStage | undefined
  readonly reviewsJobIDs: ReadonlyArray<string> | undefined
  /** The model this dispatch actually runs (this call's mode/tier options applied). */
  readonly reviewerModel: string | undefined
  readonly config: JanusPluginConfig
  readonly directory: string
}

/**
 * Adapter-injected hardening options for the review-seat guards. A host whose
 * model set is not described by OpenCode's `MODEL_DEFAULTS` (a native host such
 * as Grok Build) supplies these so the guard never falls back to an
 * OpenCode-only default and never trusts an unpinned model id:
 *
 * - `modelIdentityResolver` validates the reviewer model is pinned and supplies
 *   the vendor family for the same-family check; an unmapped family never
 *   blocks.
 * - `referenceAuthorModel` names the actual author/tech-lead model the reviewer
 *   is compared against for the overlap reminder instead of the config-resolved
 *   default.
 * - `requireExplicitAuthorModel` fails closed when `referenceAuthorModel` is
 *   omitted, so a native host must state the reference model rather than let the
 *   config fallback decide.
 *
 * Every field is optional: OpenCode passes no options and keeps its current
 * behavior unchanged.
 */
export interface DispatchReviewGuardOptions {
  readonly modelIdentityResolver?: ModelIdentityResolver
  readonly referenceAuthorModel?: string
  readonly requireExplicitAuthorModel?: boolean
}

/**
 * Enforce the review-seat guard for a `janus_dispatch` call, before any
 * session is created or prompted. Non-reviewer roles pass without SDK
 * access; a `stage` declared outside the solution-reviewer +
 * code_plan_review combination is rejected as an argument-integrity error.
 */
export async function enforceDispatchReviewGuard(
  journal: DispatchJournal,
  input: DispatchReviewGuardInput,
  options: DispatchReviewGuardOptions = {},
): Promise<ReviewGuardOutcome> {
  const guarded =
    isCodeReviewerRole(input.role) ||
    input.role === "solution-reviewer" ||
    isAuthorReviewerRole(input.role) ||
    input.stage !== undefined
  if (!guarded) return pass()
  if (
    options.requireExplicitAuthorModel === true &&
    (options.referenceAuthorModel === undefined || options.referenceAuthorModel.length === 0)
  ) {
    return fail(
      "referenceAuthorModel is required (requireExplicitAuthorModel) but was omitted; the review guard needs the author's actual model to verify the reviewer",
    )
  }
  const identityProblem = validateReviewerModelIdentity(input.reviewerModel, options.modelIdentityResolver)
  if (identityProblem !== undefined) return identityProblem
  if (isAuthorReviewerRole(input.role)) return enforceAuthorReviewer(journal, input, options)
  if (input.stage !== undefined && !(input.role === "solution-reviewer" && input.protocol === "code_plan_review")) {
    return fail(
      "stage is only valid for solution-reviewer with protocol code_plan_review or for author-reviewer; remove stage or change the role/protocol",
    )
  }
  if (input.stage !== undefined && !(SOLUTION_REVIEWER_STAGES as readonly string[]).includes(input.stage)) {
    return fail(`solution-reviewer stage must be one of: ${SOLUTION_REVIEWER_STAGES.join(", ")}`)
  }
  if (isCodeReviewerRole(input.role)) {
    return enforceAgainstCodeEngineerJobs(journal, input, {
      seat: input.role,
      reviewerModelKey: ROLE_MODEL_FIELDS[input.role],
      idsRequiredMessage: `${input.role} requires reviews_job_ids: pass the root job_id of each code-engineer task it reviews (the janus_dispatch job_id of the code-engineer work)`,
      modelIdentityResolver: options.modelIdentityResolver,
    })
  }
  if (input.protocol === "code_plan_review") {
    return enforceSolutionReviewerCodePlan(journal, input, options)
  }
  if (input.protocol === "design_premortem") {
    return enforceAgainstReferenceModel(
      input.reviewerModel,
      resolveReferenceModel(options, "architect", input.config),
      "architect",
      "architect_model or consultant_model",
      options.modelIdentityResolver,
    )
  }
  // A solution-reviewer without a protocol: the guard does not fire; later
  // milestones constrain the seat's usage through registration and prompts.
  return pass()
}

async function enforceSolutionReviewerCodePlan(
  journal: DispatchJournal,
  input: DispatchReviewGuardInput,
  options: DispatchReviewGuardOptions,
): Promise<ReviewGuardOutcome> {
  if (input.stage === undefined) {
    return fail(
      'solution-reviewer with protocol code_plan_review requires stage: "plan" (review the approved plan.md; reviews_job_ids must be omitted) or "final" (review the integrated final diff; reviews_job_ids is required)',
    )
  }
  if (input.stage === "plan") {
    if (input.reviewsJobIDs !== undefined) {
      return fail(
        'solution-reviewer stage "plan" must not carry reviews_job_ids: plan review validates the reviewer against the tech-lead model only; drop reviews_job_ids, or dispatch stage "final" for the integrated-diff review',
      )
    }
    return enforceAgainstReferenceModel(
      input.reviewerModel,
      resolveReferenceModel(options, "tech-lead", input.config),
      "tech-lead",
      "tech_lead_model",
      options.modelIdentityResolver,
    )
  }
  const advisories: ReviewAdvisory[] = []
  const techLeadOutcome = enforceAgainstReferenceModel(
    input.reviewerModel,
    resolveReferenceModel(options, "tech-lead", input.config),
    "tech-lead",
    "tech_lead_model",
    options.modelIdentityResolver,
  )
  if (!techLeadOutcome.ok) return techLeadOutcome
  if (techLeadOutcome.advisories !== undefined) advisories.push(...techLeadOutcome.advisories)
  const jobsOutcome = await enforceAgainstCodeEngineerJobs(journal, input, {
    seat: "solution-reviewer",
    reviewerModelKey: "solution_reviewer_model",
    idsRequiredMessage:
      'solution-reviewer stage "final" requires reviews_job_ids: pass the root job_id of each code-engineer task behind the integrated diff',
    modelIdentityResolver: options.modelIdentityResolver,
  })
  if (!jobsOutcome.ok) return jobsOutcome
  if (jobsOutcome.advisories !== undefined) advisories.push(...jobsOutcome.advisories)
  return admit(advisories)
}

function enforceAgainstReferenceModel(
  reviewerModel: string | undefined,
  authorModel: string,
  authorLabel: string,
  authorModelKeys: string,
  resolver?: ModelIdentityResolver,
): ReviewGuardOutcome {
  if (reviewerModel === undefined || reviewerModel.length === 0) {
    return fail(
      `solution-reviewer model is not pinned, so the reviewer cannot be verified against the ${authorLabel}; pin it via solution_reviewer_model or tier_models and retry`,
    )
  }
  if (!sameModelOrFamily(reviewerModel, authorModel, resolver)) return pass()
  return admit([
    modelOverlapAdvisory({
      seat: "solution-reviewer",
      reviewerModel,
      authorRole: authorLabel,
      authorModel,
      guidance: `To remove the reminder, change the reviewer model (solution_reviewer_model or tier_models) or the ${authorLabel} model (${authorModelKeys} or tier_models) and re-dispatch.`,
    }),
  ])
}

interface CodeEngineerJobsCheck {
  readonly seat: DispatchRole
  readonly reviewerModelKey: string
  readonly idsRequiredMessage: string
  readonly modelIdentityResolver?: ModelIdentityResolver
}

async function enforceAgainstCodeEngineerJobs(
  journal: DispatchJournal,
  input: DispatchReviewGuardInput,
  check: CodeEngineerJobsCheck,
): Promise<ReviewGuardOutcome> {
  const ids = input.reviewsJobIDs
  if (ids === undefined || ids.length === 0) return fail(check.idsRequiredMessage)
  if (input.reviewerModel === undefined || input.reviewerModel.length === 0) {
    return fail(
      `${check.seat} model is not pinned, so the reviewer cannot be verified against the reviewed code-engineer jobs; pin it via ${check.reviewerModelKey} or tier_models and retry`,
    )
  }
  // Invariant: resolveRoleModelChain returns a single model for every role,
  // so only model_chain[0] of a reviewed job is compared. A future
  // multi-model chain must extend this guard (compare every chain entry)
  // before it ships.
  const advisories: ReviewAdvisory[] = []
  for (const jobID of ids) {
    const loaded = await loadJobModelForGuard(journal, { jobID, directory: input.directory, expectedGroup: "code-engineer" })
    if (!loaded.ok) return fail(`reviews_job_ids entry ${jobID} rejected: ${loaded.message}`)
    if (reviewerUndercutsAuthorSeat(check.seat, loaded.role)) {
      return fail(
        seniorityFloorMessage(
          check.seat,
          loaded.role,
          jobID,
          "re-dispatch the review with code-reviewer-senior and retry",
        ),
      )
    }
    if (loaded.model === null || loaded.model.length === 0) {
      advisories.push(
        unpinnedReviewedJobAdvisory({
          seat: check.seat,
          reviewerModel: input.reviewerModel,
          authorRole: loaded.role,
          jobID,
          guidance: `To remove the reminder, pin the code-engineer model via ${ROLE_MODEL_FIELDS[loaded.role]} or tier_models and re-dispatch.`,
        }),
      )
      continue
    }
    if (sameModelOrFamily(input.reviewerModel, loaded.model, check.modelIdentityResolver)) {
      advisories.push(
        modelOverlapAdvisory({
          seat: check.seat,
          reviewerModel: input.reviewerModel,
          authorRole: loaded.role,
          authorModel: loaded.model,
          jobID,
          guidance: `To remove the reminder, change the reviewer model (${check.reviewerModelKey} or tier_models) or the code-engineer model (${ROLE_MODEL_FIELDS[loaded.role]} or tier_models) and re-dispatch.`,
        }),
      )
    }
  }
  return admit(advisories)
}

function isAuthorReviewerStage(stage: DispatchStage | undefined): stage is AuthorReviewerStage {
  return stage !== undefined && (AUTHOR_REVIEWER_STAGES as readonly string[]).includes(stage)
}

interface AuthorWriterJobsCheck {
  readonly reviewerRole: DispatchRole
  readonly reviewerModel: string | undefined
  readonly stage: AuthorReviewerStage
  readonly reviewsJobIDs: ReadonlyArray<string> | undefined
  readonly directory: string
  /** Remediation for a seniority-floor failure or the model-overlap reminder, phrased for dispatch vs continuation. */
  readonly tierGuidance: string
  readonly conflictGuidance: string
  readonly modelIdentityResolver?: ModelIdentityResolver
}

/**
 * Verify an author-reviewer against every listed author-writer job: each id
 * is an author-writer root, a reviewer sharing the writer's model or model
 * family is admitted with a non-blocking advisory, and outside the `reader`
 * cold-read stage a junior reviewer does not undercut a senior writer job.
 */
async function enforceAgainstAuthorWriterJobs(
  journal: DispatchJournal,
  check: AuthorWriterJobsCheck,
): Promise<ReviewGuardOutcome> {
  const ids = check.reviewsJobIDs
  if (ids === undefined || ids.length === 0) {
    return fail(
      "author-reviewer requires reviews_job_ids: pass the root job_id of each author-writer unit it reviews (the janus_dispatch job_id of the blueprint or drafting work)",
    )
  }
  if (check.reviewerModel === undefined || check.reviewerModel.length === 0) {
    return fail(
      "author-reviewer model is not pinned, so the reviewer cannot be verified against the reviewed author-writer jobs; pin it via author_reviewer_junior_model / author_reviewer_senior_model or tier_models and retry",
    )
  }
  const advisories: ReviewAdvisory[] = []
  for (const jobID of ids) {
    const loaded = await loadJobModelForGuard(journal, { jobID, directory: check.directory, expectedGroup: "author-writer" })
    if (!loaded.ok) return fail(`reviews_job_ids entry ${jobID} rejected: ${loaded.message}`)
    if (check.stage !== "reader" && reviewerUndercutsAuthorSeat(check.reviewerRole, loaded.role)) {
      return fail(seniorityFloorMessage(check.reviewerRole, loaded.role, jobID, check.tierGuidance))
    }
    if (loaded.model === null || loaded.model.length === 0) {
      advisories.push(
        unpinnedReviewedJobAdvisory({
          seat: check.reviewerRole,
          reviewerModel: check.reviewerModel,
          authorRole: loaded.role,
          jobID,
          guidance: `To remove the reminder, pin the writer model via ${ROLE_MODEL_FIELDS[loaded.role]}, writer_delegate_model, or tier_models and re-dispatch.`,
        }),
      )
      continue
    }
    if (sameModelOrFamily(check.reviewerModel, loaded.model, check.modelIdentityResolver)) {
      advisories.push(
        modelOverlapAdvisory({
          seat: check.reviewerRole,
          reviewerModel: check.reviewerModel,
          authorRole: loaded.role,
          authorModel: loaded.model,
          jobID,
          guidance: check.conflictGuidance,
        }),
      )
    }
  }
  return admit(advisories)
}

async function enforceAuthorReviewer(
  journal: DispatchJournal,
  input: DispatchReviewGuardInput,
  options: DispatchReviewGuardOptions,
): Promise<ReviewGuardOutcome> {
  if (!isAuthorReviewerStage(input.stage)) {
    return fail(
      `author-reviewer requires stage: one of ${AUTHOR_REVIEWER_STAGES.map((stage) => `"${stage}"`).join(", ")} (outline = blueprint pre-review, unit = drafted unit or batch, reader = cold read, final = whole document)`,
    )
  }
  if (input.protocol !== undefined) {
    return fail("author-reviewer takes no protocol; remove protocol and declare the review stage instead")
  }
  return enforceAgainstAuthorWriterJobs(journal, {
    reviewerRole: input.role,
    reviewerModel: input.reviewerModel,
    stage: input.stage,
    reviewsJobIDs: input.reviewsJobIDs,
    directory: input.directory,
    tierGuidance: "re-dispatch the review with author-reviewer-senior and retry",
    conflictGuidance:
      "To remove the reminder, change the reviewer model (author_reviewer_junior_model / author_reviewer_senior_model or tier_models) or the writer model (author_writer_junior_model / author_writer_senior_model or tier_models) and re-dispatch.",
    modelIdentityResolver: options.modelIdentityResolver,
  })
}

export interface ContinueReviewGuardInput {
  readonly targetRole: DispatchRole
  readonly targetProtocol: DispatchProtocol | undefined
  /** The target session's durable pinned model (its job spec's model_chain[0]). */
  readonly targetModel: string | null
  /** The target session's durable declared review stage. */
  readonly targetStage?: DispatchStage
  readonly reviewsJobIDs: ReadonlyArray<string> | undefined
  readonly config: JanusPluginConfig
  readonly directory: string
}

/**
 * Enforce the review-seat guard for a `janus_dispatch_continue` call, before
 * the target session is prompted. A code-reviewer session, an
 * author-reviewer session, or a solution-reviewer session carrying the
 * code_plan_review contract, is compared against the author again — a
 * same-model or same-family pair is admitted with an advisory while every
 * structural check still fails closed. A solution-reviewer session whose
 * code_plan_review contract is at stage "plan" is refused outright: a Stage-1
 * re-review is a fresh dispatch.
 */
export async function enforceContinueReviewGuard(
  journal: DispatchJournal,
  input: ContinueReviewGuardInput,
  options: DispatchReviewGuardOptions = {},
): Promise<ReviewGuardOutcome> {
  const guarded =
    isAuthorReviewerRole(input.targetRole) ||
    isCodeReviewerRole(input.targetRole) ||
    (input.targetRole === "solution-reviewer" && input.targetProtocol === "code_plan_review")
  if (!guarded) return pass()
  if (
    options.requireExplicitAuthorModel === true &&
    (options.referenceAuthorModel === undefined || options.referenceAuthorModel.length === 0)
  ) {
    return fail(
      "referenceAuthorModel is required (requireExplicitAuthorModel) but was omitted; the review guard needs the author's actual model to verify the reviewer",
    )
  }
  const identityProblem = validateReviewerModelIdentity(input.targetModel ?? undefined, options.modelIdentityResolver)
  if (identityProblem !== undefined) return identityProblem
  if (isAuthorReviewerRole(input.targetRole)) {
    if (!isAuthorReviewerStage(input.targetStage)) {
      return fail("author-reviewer target session records no review stage; start a fresh author-reviewer dispatch with a stage")
    }
    if (input.targetModel === null || input.targetModel.length === 0) {
      return fail(
        "author-reviewer target session pins no model, so the reviewer cannot be verified against the reviewed author-writer jobs; start a fresh review dispatch",
      )
    }
    return enforceAgainstAuthorWriterJobs(journal, {
      reviewerRole: input.targetRole,
      reviewerModel: input.targetModel,
      stage: input.targetStage,
      reviewsJobIDs: input.reviewsJobIDs,
      directory: input.directory,
      tierGuidance: "a continuation cannot change the session's seat; start a fresh review dispatch with author-reviewer-senior",
      conflictGuidance:
        "To remove the reminder, pass the author-writer job_id(s) this session actually reviews, or change tier_models or the author-reviewer model and start a fresh review dispatch.",
      modelIdentityResolver: options.modelIdentityResolver,
    })
  }
  const codeReviewer = isCodeReviewerRole(input.targetRole)
  const planContractReviewer = input.targetRole === "solution-reviewer" && input.targetProtocol === "code_plan_review"
  if (!codeReviewer && !planContractReviewer) return pass()
  // hardening C6: a Stage-1 plan review is always re-reviewed by a fresh dispatch.
  if (planContractReviewer && input.targetStage === "plan") {
    return fail('solution-reviewer stage "plan" reviews cannot be continued; start a fresh solution-reviewer dispatch with stage "plan"')
  }
  const seat: DispatchRole = codeReviewer ? input.targetRole : "solution-reviewer"
  const reviewerModelKey = ROLE_MODEL_FIELDS[seat]
  const ids = input.reviewsJobIDs
  if (ids === undefined || ids.length === 0) {
    return fail(`${seat} continuation requires reviews_job_ids: pass the root job_id of each code-engineer task the session reviews`)
  }
  if (input.targetModel === null || input.targetModel.length === 0) {
    return fail(
      `${seat} target session pins no model, so the reviewer cannot be verified against the reviewed code-engineer jobs; start a fresh review dispatch`,
    )
  }
  const advisories: ReviewAdvisory[] = []
  if (planContractReviewer) {
    const techLeadModel = resolveReferenceModel(options, "tech-lead", input.config)
    if (sameModelOrFamily(input.targetModel, techLeadModel, options.modelIdentityResolver)) {
      advisories.push(
        modelOverlapAdvisory({
          seat,
          reviewerModel: input.targetModel,
          authorRole: "tech-lead",
          authorModel: techLeadModel,
          guidance: `To remove the reminder, change tier_models, ${reviewerModelKey}, or tech_lead_model and start a fresh review dispatch.`,
        }),
      )
    }
  }
  // Same single-model chain invariant as the dispatch guard: only
  // model_chain[0] of a reviewed job is compared; a future multi-model
  // chain must extend this guard before it ships.
  for (const jobID of ids) {
    const loaded = await loadJobModelForGuard(journal, { jobID, directory: input.directory, expectedGroup: "code-engineer" })
    if (!loaded.ok) return fail(`reviews_job_ids entry ${jobID} rejected: ${loaded.message}`)
    if (reviewerUndercutsAuthorSeat(seat, loaded.role)) {
      return fail(
        seniorityFloorMessage(
          seat,
          loaded.role,
          jobID,
          "a continuation cannot change the session's seat; start a fresh review dispatch with code-reviewer-senior",
        ),
      )
    }
    if (loaded.model === null || loaded.model.length === 0) {
      advisories.push(
        unpinnedReviewedJobAdvisory({
          seat,
          reviewerModel: input.targetModel,
          authorRole: loaded.role,
          jobID,
          guidance: `To remove the reminder, pin the code-engineer model via ${ROLE_MODEL_FIELDS[loaded.role]} or tier_models and start a fresh review dispatch.`,
        }),
      )
      continue
    }
    if (sameModelOrFamily(input.targetModel, loaded.model, options.modelIdentityResolver)) {
      advisories.push(
        modelOverlapAdvisory({
          seat,
          reviewerModel: input.targetModel,
          authorRole: loaded.role,
          authorModel: loaded.model,
          jobID,
          guidance: `To remove the reminder, pass the code-engineer job_id(s) this session actually reviews, or change tier_models or ${reviewerModelKey} and start a fresh review dispatch.`,
        }),
      )
    }
  }
  return admit(advisories)
}

// ---------------------------------------------------------------------------
// janus_permission_reply guard (Gates 1–4)
// ---------------------------------------------------------------------------

const DISPATCHED_CALLER_MESSAGE =
  "Error: dispatched sub-session cannot call janus_permission_reply; surface pending_asks to the top-level user-facing caller"

export type PermissionReplyGuardOutcome =
  | { readonly ok: true; readonly action: "reply" }
  | { readonly ok: true; readonly action: "already-resolved"; readonly message: string }
  | { readonly ok: false; readonly message: string }

export interface PermissionReplyGuardInput {
  /** The calling (top-level) session id. */
  readonly sessionID: string
  readonly directory: string
  readonly args: PermissionReplyArgs
  readonly askRegistry: PermissionAskLedger
  readonly permissionPort: HostPermissionPort
  readonly now: number
}

interface PullOutcome {
  readonly succeeded: boolean
  readonly asks: ReadonlyArray<HostPendingPermission>
  /** Set when the pull used the per-session fallback (a scoped pull). */
  readonly sessionID?: string
}

async function pullPendingAsks(
  permissionPort: HostPermissionPort,
  directory: string,
  sessionID: string,
): Promise<PullOutcome> {
  try {
    const global = await permissionPort.list({ directory })
    if (global.ok) return { succeeded: true, asks: global.value }
  } catch {
    // fall through to the per-session tier
  }
  if (permissionPort.listForSession !== undefined) {
    try {
      const scoped = await permissionPort.listForSession({ sessionID, directory })
      if (scoped.ok) return { succeeded: true, asks: scoped.value, sessionID }
    } catch {
      // both tiers unavailable
    }
  }
  return { succeeded: false, asks: [] }
}

type RequestResolution =
  | { readonly kind: "proceed" }
  | { readonly kind: "resolved"; readonly message: string }
  | { readonly kind: "fail"; readonly message: string }

/**
 * Gate 2: three-tier requestID→sessionID resolution. The host permission reply
 * route is keyed by requestID alone, so the request
 * must be pinned to a session before lineage is trusted.
 */
async function resolvePermissionRequest(
  input: PermissionReplyGuardInput,
  pullStartedAt: number,
): Promise<RequestResolution> {
  const requestID = input.args.requestID
  const expectedSessionID = input.args.sessionID
  const now = input.now
  const pull = await pullPendingAsks(input.permissionPort, input.directory, expectedSessionID)

  if (pull.succeeded) {
    input.askRegistry.reconcileWithPull(
      input.directory,
      pull.asks,
      pullStartedAt,
      now,
      pull.sessionID !== undefined ? { sessionID: pull.sessionID } : undefined,
    )
    const pulled = pull.asks.find((ask) => ask.id === requestID)
    const active = pulled ?? input.askRegistry
      .getActive(input.directory)
      .find((entry) => entry.requestID === requestID && entry.firstSeenAt >= pullStartedAt)
    if (active !== undefined) {
      if (active.sessionID !== expectedSessionID) {
        return {
          kind: "fail",
          message: `Error: permission request ${requestID} belongs to session ${active.sessionID}, not ${expectedSessionID}`,
        }
      }
      return { kind: "proceed" }
    }
    // Outcome B: authoritative-absent. Only a session-matching history entry
    // proves the request was already resolved; anything else is a hard fail.
    const history = input.askRegistry.getHistory(requestID)
    if (history !== undefined && history.sessionID === expectedSessionID) {
      input.askRegistry.evictActive(input.directory, requestID)
      return {
        kind: "resolved",
        message: `Permission request ${requestID} on session ${expectedSessionID} was already resolved (no longer pending).`,
      }
    }
    return {
      kind: "fail",
      message: `Error: permission request ${requestID} was not found in active pending requests`,
    }
  }

  // Outcome C: pull outage. Never claim "already resolved" here; only a
  // recently-seen, unanswered, session-matching history entry may proceed.
  const history = input.askRegistry.getHistory(requestID)
  if (
    history !== undefined &&
    history.sessionID === expectedSessionID &&
    history.replied !== true &&
    now - history.lastSeenAt <= REGISTRY_OUTAGE_GRACE_MS
  ) {
    return { kind: "proceed" }
  }
  return {
    kind: "fail",
    message: `Error: could not verify permission request ${requestID}: the host permission surface is unavailable and no recent pending record exists; retry janus_permission_reply when the permission service recovers`,
  }
}

/** Gate 1: the caller must be the top-level user-facing session. */
async function gateTopLevelCaller(sessionPort: HostSessionPort, input: PermissionReplyGuardInput): Promise<string | undefined> {
  if (input.askRegistry.dispatchedSessionIDs.has(input.sessionID)) return DISPATCHED_CALLER_MESSAGE
  let session
  try {
    const result = await sessionPort.getSession({ sessionID: input.sessionID, directory: input.directory })
    if (!result.ok || result.status !== "found") {
      return "Error: failed to verify the caller session; retry janus_permission_reply"
    }
    session = result.session
  } catch {
    return "Error: failed to verify the caller session; retry janus_permission_reply"
  }
  if (session.title.startsWith(DISPATCH_MARKER) || session.parentID !== undefined) return DISPATCHED_CALLER_MESSAGE
  return undefined
}

/** Gate 3: the ask's session must descend from the caller within the workspace. */
async function gateLineage(sessionPort: HostSessionPort, input: PermissionReplyGuardInput): Promise<string | undefined> {
  const targetSessionID = input.args.sessionID
  if (targetSessionID === input.sessionID) {
    return `Error: permission request session ${targetSessionID} is the caller session; janus_permission_reply answers a dispatched sub-session's ask`
  }
  const walk = await walkParentLineage(sessionPort, {
    startSessionID: targetSessionID,
    directory: input.directory,
    maxDepth: MAX_LINEAGE_DEPTH,
  })
  if (!walk.ok) {
    if (walk.reason === "depth-exceeded") {
      return `Error: session ${targetSessionID} lineage exceeds ${MAX_LINEAGE_DEPTH} hops; janus_permission_reply answers a direct dispatched sub-session`
    }
    if (walk.reason === "directory-mismatch") {
      return `Error: session ${targetSessionID} is outside the caller workspace; janus_permission_reply is limited to the caller's workspace`
    }
    return `Error: could not read the session lineage for ${targetSessionID}; retry janus_permission_reply`
  }
  if (!walk.path.some((hop) => hop.id === input.sessionID)) {
    return `Error: session ${targetSessionID} is not a descendant of the caller session ${input.sessionID}; janus_permission_reply must answer a request from your own dispatched sub-session`
  }
  return undefined
}

/**
 * Gate 4: the same-turn human-user-message watermark. The ask must have been
 * surfaced to this caller, and the caller's newest real human message must be
 * newer than the watermark recorded at surfacing time.
 */
async function gateSurfacedWatermark(sessionPort: HostSessionPort, input: PermissionReplyGuardInput): Promise<string | undefined> {
  const requestID = input.args.requestID
  const history = input.askRegistry.getHistory(requestID)
  const surfaced = history?.surfaced
  if (surfaced === undefined || surfaced.callerSessionID !== input.sessionID) {
    return `Error: permission request ${requestID} was not surfaced to this caller; pending_asks must be surfaced to the top-level caller before it can be answered`
  }
  let lastHuman: string | undefined
  try {
    const result = await sessionPort.readLastHumanUserMessageId({ sessionID: input.sessionID, directory: input.directory })
    if (!result.ok) {
      return `Error: failed to read the caller conversation for ${requestID}; retry janus_permission_reply`
    }
    lastHuman = result.value
  } catch {
    return `Error: failed to read the caller conversation for ${requestID}; retry janus_permission_reply`
  }
  if (lastHuman === undefined || lastHuman === surfaced.surfacedAtUserMessageID) {
    return `Error: no new human message since permission request ${requestID} was surfaced; end your turn and ask the user to send a plain-text reply in the next turn, then call janus_permission_reply`
  }
  return undefined
}

/**
 * Enforce the four-gate runtime guard for `janus_permission_reply` before any
 * SDK reply call. Returns `action: "reply"` when the tool may answer, an
 * idempotent `already-resolved` message that needs no reply, or a fail-closed
 * error string.
 */
export async function enforcePermissionReplyGuard(
  sessionPort: HostSessionPort,
  input: PermissionReplyGuardInput,
): Promise<PermissionReplyGuardOutcome> {
  const callerError = await gateTopLevelCaller(sessionPort, input)
  if (callerError !== undefined) return { ok: false, message: callerError }

  const resolution = await resolvePermissionRequest(input, input.now)
  if (resolution.kind === "fail") return { ok: false, message: resolution.message }
  if (resolution.kind === "resolved") return { ok: true, action: "already-resolved", message: resolution.message }

  const lineageError = await gateLineage(sessionPort, input)
  if (lineageError !== undefined) return { ok: false, message: lineageError }

  const watermarkError = await gateSurfacedWatermark(sessionPort, input)
  if (watermarkError !== undefined) return { ok: false, message: watermarkError }

  return { ok: true, action: "reply" }
}
