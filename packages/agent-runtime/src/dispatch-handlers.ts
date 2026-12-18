import {
  DISPATCH_MARKER,
  DISPATCH_PROTOCOLS,
  parseContinueArgs,
  parseDispatchRole,
  parseOutcomeEnvelope,
  parseWaitArgs,
  PermissionReplyArgsSchema,
  type DispatchProtocol,
  type DispatchRole,
  type DispatchStage,
  type DispatchTier,
  type HostPermissionPort,
  type HostSessionPort,
  type KeyedMutex,
  type PermissionReplyDecision,
} from "./dispatch-contract.ts"
import { errorText } from "./dispatch-errors.ts"
import {
  evaluateContextWatermark,
  enforceContinueReviewGuard,
  enforceDispatchReviewGuard,
  enforcePermissionReplyGuard,
  readCallerContextTokens,
} from "./dispatch-guard.ts"
import type { DispatchJournal } from "./dispatch-journal-ops.ts"
import { normalizeWorkspacePath } from "./dispatch-journal-binding.ts"
import {
  CONTEXT_WATERMARK_DEFAULTS,
  loadPluginConfig,
  normalizeConfigMode,
  resolveContextWatermarkConfig,
  resolveRoleModel,
  resolveRoleModelChain,
  type ConfigMode,
  type ConfigTier,
  type ContextWatermarkConfig,
  type JanusPluginConfig,
} from "./plugin-config.ts"
import { annotateAuthorReviewerReturn } from "./dispatch-review-report.ts"
import {
  applyReviewAdvisories,
  type ReviewAdvisory,
  type ReviewAdvisoryTracker,
} from "./review-advisory.ts"
import { PROTOCOL_ROLES, loadProtocolCard, prependProtocolCard } from "./dispatch-protocol.ts"
import type { DispatchLifecycle } from "./dispatch-lifecycle.ts"
import type { PermissionAskLedger } from "./pending-ask-registry.ts"
import { splitModel } from "./dispatch-helpers.ts"
import { isAuthorReviewerRole, isAuthorWriterRole, isCodeEngineerRole } from "./role-specs.ts"

/**
 * Host-neutral handlers behind the five dispatch tools. The V1 tool shell
 * (the V1 adapter tool shell) keeps only its `ToolContext` surface and
 * delegates here; the handlers consume the session /
 * permission ports, the JSONL journal, and the ask-registry interface.
 */

export interface HandlerCaller {
  readonly sessionID: string
  readonly directory: string
  /** Calling agent's registered name; omitted keeps the direct unit-test path. */
  readonly agent?: string
  readonly abort?: AbortSignal
}

export interface CancelHandler {
  cancel(input: { readonly jobID: string; readonly parentID: string; readonly directory: string; readonly signal?: AbortSignal }): Promise<string>
}

/** The port/registry surface every handler shares. */
export interface HandlerCoreDeps {
  readonly sessionPort: HostSessionPort
  readonly permissionPort: HostPermissionPort
  readonly askRegistry: PermissionAskLedger
  readonly clock: { now(): number }
}

export interface DispatchHandlerDeps extends HandlerCoreDeps {
  readonly journal: DispatchJournal
  readonly lifecycle: DispatchLifecycle
  readonly cancel: CancelHandler
  readonly mutex: KeyedMutex
  /** The host client that owns the per-client config file. Strictly required. */
  readonly clientId: string
  /** Config override (tests); defaults to loading the env config. */
  readonly config?: JanusPluginConfig
  readonly env?: NodeJS.ProcessEnv
  /**
   * Adapter-supplied model-id validator for a per-call `model` override: a
   * returned string is the reason the model is unusable and fails the dispatch
   * closed; `undefined` accepts it.
   */
  readonly validateModelOverride?: (modelId: string) => Promise<string | undefined>
  /**
   * Delivered-advisory ledger. Absent means advisories pass through on every
   * dispatch and nothing is ever marked seen (a tracker-less construction).
   */
  readonly reviewAdvisoryTracker?: ReviewAdvisoryTracker
}

export interface RoleTarget {
  agentName: string
  model?: string
}

export interface RoleTargetOptions {
  readonly mode?: ConfigMode
  readonly tier?: ConfigTier
}

export function resolveRoleTarget(
  config: JanusPluginConfig,
  role: DispatchRole,
  options: RoleTargetOptions = {},
): RoleTarget {
  switch (role) {
    case "common-explorer":
      return { agentName: config.common_explorer_agent, model: resolveRoleModel(config, "common-explorer", options) }
    case "consultant-analyst":
      return { agentName: config.consultant_analyst_agent, model: resolveRoleModel(config, "consultant-analyst", options) }
    case "consultant-critic":
      return { agentName: config.consultant_critic_agent, model: resolveRoleModel(config, "consultant-critic", options) }
    case "code-reviewer-junior":
      return { agentName: config.code_reviewer_junior_agent, model: resolveRoleModel(config, "code-reviewer-junior", options) }
    case "code-reviewer-senior":
      return { agentName: config.code_reviewer_senior_agent, model: resolveRoleModel(config, "code-reviewer-senior", options) }
    case "consultant-auditor":
      return { agentName: config.consultant_auditor_agent, model: resolveRoleModel(config, "consultant-auditor", options) }
    case "author-writer-junior":
    case "author-writer-senior":
      // A configured delegate keeps host-defined model selection; mode/tier
      // overrides apply only to the bundled writer seats.
      if (config.writer_delegate_agent !== undefined) {
        return { agentName: config.writer_delegate_agent, model: config.writer_delegate_model }
      }
      return role === "author-writer-junior"
        ? { agentName: config.author_writer_junior_agent, model: resolveRoleModel(config, "author-writer-junior", options) }
        : { agentName: config.author_writer_senior_agent, model: resolveRoleModel(config, "author-writer-senior", options) }
    case "author-reviewer-junior":
      return { agentName: config.author_reviewer_junior_agent, model: resolveRoleModel(config, "author-reviewer-junior", options) }
    case "author-reviewer-senior":
      return { agentName: config.author_reviewer_senior_agent, model: resolveRoleModel(config, "author-reviewer-senior", options) }
    case "code-engineer-junior":
      return { agentName: config.code_engineer_junior_agent, model: resolveRoleModel(config, "code-engineer-junior", options) }
    case "code-engineer-senior":
      return { agentName: config.code_engineer_senior_agent, model: resolveRoleModel(config, "code-engineer-senior", options) }
    case "tech-lead":
      return { agentName: config.tech_lead_agent, model: resolveRoleModel(config, "tech-lead", options) }
    case "solution-reviewer":
      return { agentName: config.solution_reviewer_agent, model: resolveRoleModel(config, "solution-reviewer", options) }
    case "simple":
      return { agentName: config.simple_agent, model: resolveRoleModel(config, "simple", options) }
    case "consultant":
      return { agentName: config.consultant_agent, model: resolveRoleModel(config, "consultant", options) }
    case "author":
      return { agentName: config.author_agent, model: resolveRoleModel(config, "author", options) }
  }
}

/**
 * The only coding seat a non-tech-lead caller may dispatch directly: a
 * zero-persistent-change probe. Senior coding work and every future coding
 * seat fail closed.
 */
const DIRECT_PROBE_ALLOWED_ROLES: ReadonlySet<DispatchRole> = new Set(["code-engineer-junior"])

/**
 * Rejection text for a dispatched sub-session trying to dispatch a primary
 * coordinator role; undefined for every other role (no extra session read).
 */
function dagGuardRejection(role: DispatchRole): string | undefined {
  switch (role) {
    case "consultant":
      return "Error: dispatched session cannot dispatch consultant; return the consultation request to the primary caller"
    case "tech-lead":
      return "Error: dispatched session cannot dispatch tech-lead; return the coding task to the primary caller"
    case "author":
      return "Error: dispatched session cannot dispatch author; return the documentation request to the primary caller"
    default:
      return undefined
  }
}

/**
 * Decorate a dispatch/wait/continue completion return with the caller context
 * watermark: plain text gets one marker line; envelope forms get a
 * `context_watermark` field. A disabled watermark never decorates.
 */
export function applyContextWatermark(
  text: string,
  callerTokens: number | undefined,
  cfg: ContextWatermarkConfig = CONTEXT_WATERMARK_DEFAULTS,
): string {
  if (!cfg.enabled || callerTokens === undefined || callerTokens < cfg.warn_tokens) return text
  // Only a schema-valid dispatch envelope is decorated or suppression-checked;
  // arbitrary JSON carrying a `status` key (e.g. a specialist report) is plain
  // text and gets the marker line instead.
  const parsed = parseOutcomeEnvelope(text)
  if (parsed.ok) {
    if (parsed.value.status === "cancelled") return text
    const envelope = JSON.parse(text) as Record<string, unknown>
    envelope.context_watermark = callerTokens
    return JSON.stringify(envelope)
  }
  // A JSON payload that is not a dispatch envelope (e.g. a specialist report)
  // stays byte-for-byte untouched; only plain text takes the marker line.
  try {
    JSON.parse(text)
    return text
  } catch {
    return `${text}\n[context-watermark: ${callerTokens} tokens >= ${cfg.warn_tokens}; checkpoint at milestone boundary]`
  }
}

export interface SurfacedTurnWatermarkInput {
  readonly text: string
  readonly callerSessionID: string
  readonly directory: string
  readonly now: number
}

/**
 * Record the same-turn surfacing watermark for any `pending_asks` carried in a
 * tool return. The watermark is the caller's newest real human user message at
 * surfacing time; the reply guard rejects an answer that arrives before a newer
 * human message. Write-once per requestID and entirely best-effort.
 */
export async function recordSurfacedTurnWatermark(
  sessionPort: Pick<HostSessionPort, "readLastHumanUserMessageId">,
  askRegistry: PermissionAskLedger,
  input: SurfacedTurnWatermarkInput,
): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(input.text)
  } catch {
    return
  }
  if (typeof parsed !== "object" || parsed === null) return
  const pending = (parsed as Record<string, unknown>).pending_asks
  if (!Array.isArray(pending) || pending.length === 0) return
  const requestIDs: string[] = []
  for (const ask of pending) {
    if (typeof ask !== "object" || ask === null) continue
    const requestID = (ask as Record<string, unknown>).requestID
    if (typeof requestID === "string" && requestID.length > 0) requestIDs.push(requestID)
  }
  if (requestIDs.length === 0) return
  let watermark: string | undefined
  try {
    const result = await sessionPort.readLastHumanUserMessageId({
      sessionID: input.callerSessionID,
      directory: input.directory,
    })
    if (result.ok) watermark = result.value
  } catch {
    watermark = undefined
  }
  for (const requestID of requestIDs) {
    askRegistry.markSurfaced(requestID, {
      callerSessionID: input.callerSessionID,
      surfacedAtUserMessageID: watermark,
      surfacedAt: input.now,
    })
  }
}

async function loadConfig(deps: DispatchHandlerDeps): Promise<JanusPluginConfig> {
  return deps.config ?? loadPluginConfig(deps.env ?? process.env, { clientId: deps.clientId })
}

/**
 * Resolve the watermark config without ever failing the handler: a config that
 * cannot be read or parsed falls back to the shipped defaults so an in-flight
 * wait is never broken by a bad config file.
 */
async function loadWatermarkConfigFailOpen(deps: DispatchHandlerDeps): Promise<ContextWatermarkConfig> {
  try {
    return resolveContextWatermarkConfig(await loadConfig(deps))
  } catch {
    return CONTEXT_WATERMARK_DEFAULTS
  }
}

function enabledRoles(config: JanusPluginConfig): Record<DispatchRole, boolean> {
  const writerDelegateEnabled = config.writer_delegate_agent !== undefined
  return {
    "common-explorer": config.common_explorer_enabled,
    "consultant-analyst": config.consultant_analyst_enabled,
    "consultant-critic": config.consultant_critic_enabled,
    "code-reviewer-junior": config.code_reviewer_junior_enabled,
    "code-reviewer-senior": config.code_reviewer_senior_enabled,
    "consultant-auditor": config.consultant_auditor_enabled,
    "author-writer-junior": config.author_writer_junior_enabled || writerDelegateEnabled,
    "author-writer-senior": config.author_writer_senior_enabled || writerDelegateEnabled,
    "author-reviewer-junior": config.author_reviewer_junior_enabled,
    "author-reviewer-senior": config.author_reviewer_senior_enabled,
    simple: config.simple_enabled,
    "code-engineer-junior": config.code_engineer_junior_enabled,
    "code-engineer-senior": config.code_engineer_senior_enabled,
    "tech-lead": config.tech_lead_enabled,
    "solution-reviewer": config.solution_reviewer_enabled,
    consultant: true,
    author: config.author_enabled,
  }
}

export interface DispatchHandlerArgs {
  readonly role: string
  readonly prompt: string
  readonly return_handle?: boolean
  readonly mode?: string
  readonly tier?: DispatchTier
  readonly protocol?: DispatchProtocol
  readonly reviews_job_ids?: ReadonlyArray<string>
  readonly stage?: DispatchStage
  /**
   * Per-call model override in `provider/model` form. Outranks mode/tier
   * routing, the role scalar, and the shipped default, and always binds the
   * create model. Validated before any session or journal record exists.
   */
  readonly model?: unknown
}

const MODEL_OVERRIDE_PATTERN = /^[^\s/]+\/\S+$/

type ModelOverrideResult =
  | { readonly ok: true; readonly model: string }
  | { readonly ok: false; readonly message: string }

/**
 * Validate a per-call `model` override. Every failure is final before the
 * review guard runs, before any session is created, and before any journal
 * record is written. The raw value is never trimmed: surrounding whitespace is
 * a caller error, not a value to repair silently.
 */
async function resolveModelOverride(
  deps: DispatchHandlerDeps,
  config: JanusPluginConfig,
  role: DispatchRole,
  model: unknown,
): Promise<ModelOverrideResult> {
  if (typeof model !== "string") {
    return { ok: false, message: "model must be a string in provider/model form (e.g. opencode/claude-sonnet-5-5)" }
  }
  if (!MODEL_OVERRIDE_PATTERN.test(model)) {
    return { ok: false, message: `invalid model "${model}"; expected provider/model with no surrounding whitespace` }
  }
  if (isAuthorWriterRole(role) && config.writer_delegate_agent !== undefined) {
    return {
      ok: false,
      message: `model override is not supported for ${role} while writer_delegate_agent is set: a configured delegate keeps host model selection; unset writer_delegate_agent or dispatch without model`,
    }
  }
  const problem = await deps.validateModelOverride?.(model)
  if (typeof problem === "string") {
    return { ok: false, message: `invalid model "${model}": ${problem}` }
  }
  return { ok: true, model }
}

/**
 * Peek-then-commit delivery of the unseen advisories on a dispatch return. The
 * pairs are committed only when the return actually carried them, so an
 * `Error:` return or a cancelled envelope leaves the key for the next
 * detection. A tracker-less dependency passes every advisory through and never
 * marks anything seen.
 */
function deliverReviewAdvisories(
  tracker: ReviewAdvisoryTracker | undefined,
  callerSessionID: string,
  text: string,
  advisories: ReadonlyArray<ReviewAdvisory>,
): string {
  if (advisories.length === 0) return text
  const delivered = applyReviewAdvisories(text, advisories)
  if (delivered.delivered && tracker !== undefined) tracker.markSeen(callerSessionID, advisories)
  return delivered.text
}

export async function runDispatchHandler(
  deps: DispatchHandlerDeps,
  caller: HandlerCaller,
  args: DispatchHandlerArgs,
): Promise<string> {
  const roleResult = parseDispatchRole(args.role)
  if (!roleResult.ok) return `Error: ${roleResult.error.message}`
  const role = roleResult.value
  let mode: ConfigMode | undefined
  if (args.mode !== undefined) {
    mode = normalizeConfigMode(args.mode)
    if (mode === undefined) return `Error: invalid mode "${args.mode}"; expected select, verify, roadmap, research, guide, doc, or design`
  }
  const tier: ConfigTier | undefined = args.tier
  if (args.protocol !== undefined && !PROTOCOL_ROLES[args.protocol].includes(role)) {
    return `Error: protocol ${args.protocol} is not supported by role ${role}; use ${PROTOCOL_ROLES[args.protocol].join(" or ")}`
  }
  const protocolCard =
    args.protocol === undefined
      ? ""
      : await loadProtocolCard(args.protocol, { role, stage: args.stage })
  const prompt = prependProtocolCard(args.prompt, protocolCard)
  const config = await loadConfig(deps)
  const watermark = resolveContextWatermarkConfig(config)
  const enabled = enabledRoles(config)
  if (!enabled[role]) return `Error: ${role} is disabled by configuration`

  // Caller context watermark: an unreadable context only skips decoration.
  const callerTokens = await readCallerContextTokens(deps.sessionPort, caller.sessionID, caller.directory)

  // Direct-probe allow-list guard: a caller other than the configured
  // tech-lead agent may dispatch only `code-engineer-junior` — a
  // zero-persistent-change probe. Persistent coding work and every other
  // coding seat flow through the tech-lead's milestones. An omitted caller
  // agent keeps the direct unit-test compatibility path.
  if (
    isCodeEngineerRole(role) &&
    caller.agent !== undefined &&
    caller.agent !== config.tech_lead_agent &&
    !DIRECT_PROBE_ALLOWED_ROLES.has(role)
  ) {
    return applyContextWatermark(
      `Error: direct ${role} dispatch from ${caller.agent} is restricted to the code-engineer-junior probe seat; dispatch code-engineer-junior for a zero-persistent-change probe, or hand persistent coding tasks to tech-lead`,
      callerTokens,
      watermark,
    )
  }

  if (evaluateContextWatermark(callerTokens, role, watermark) === "block") {
    // The plan.md recovery text fits the tech-lead milestone loop (and the
    // agent-omitted unit path); every other caller has no plan.md ledger to
    // checkpoint into, so it gets the fresh-session recovery instead.
    const ceilingText =
      caller.agent === undefined || caller.agent === config.tech_lead_agent
        ? `Error: controller context exceeded ${watermark.hard_ceiling_tokens} tokens hard ceiling; checkpoint to plan.md before continuing. Recovery: update the plan.md ledger and checkpoint state, resume from a fresh tech-lead session with the plan.md path, or reduce context and retry.`
        : `Error: caller context exceeded ${watermark.hard_ceiling_tokens} tokens hard ceiling for code-engineer dispatch; start a fresh session or reduce context and retry.`
    return applyContextWatermark(ceilingText, callerTokens, watermark)
  }

  // Caller DAG guard: a dispatched sub-session cannot dispatch a primary
  // coordinator role, so the chain stays free of sub-session -> coordinator
  // recursion.
  const rejection = dagGuardRejection(role)
  if (rejection !== undefined) {
    const callerResult = await deps.sessionPort.getSession({ sessionID: caller.sessionID, directory: caller.directory })
    if (!callerResult.ok) {
      return applyContextWatermark(
        `Error: failed to read caller session: ${caller.sessionID} in ${caller.directory} (${callerResult.error}); retry janus_dispatch`,
        callerTokens,
        watermark,
      )
    }
    if (callerResult.status === "found" && callerResult.session.title.startsWith(DISPATCH_MARKER)) {
      return applyContextWatermark(rejection, callerTokens, watermark)
    }
  }

  // Per-call model override: validated fail-closed at this point — before the
  // review guard reads the journal, before any session exists, and before any
  // journal record is written.
  const override = args.model === undefined ? undefined : await resolveModelOverride(deps, config, role, args.model)
  if (override !== undefined && !override.ok) {
    return applyContextWatermark(`Error: ${override.message}`, callerTokens, watermark)
  }

  const { agentName, model } = resolveRoleTarget(config, role, { mode, tier })
  let modelChain: Array<string | null>
  let bindModels: boolean
  if (override !== undefined) {
    modelChain = [override.model]
    // An override always binds: leaving the create model unset would hand the
    // turn back to the host agent's own model.
    bindModels = true
  } else {
    modelChain =
      isAuthorWriterRole(role) && config.writer_delegate_agent !== undefined
        ? [model ?? null]
        : resolveRoleModelChain(config, role, { mode, tier }).map((m) => m ?? null)
    // Compare-and-skip: pin the resolved model at session creation only when
    // the mode/tier routing actually changed it against the role's plain scalar
    // (value comparison, so an explicit tier that resolves to the scalar also
    // skips). Otherwise the create model stays unset and the host agent's own
    // model — plugin-registered or user-overridden at the host level — stands.
    const chainHead = modelChain[0] ?? null
    bindModels = chainHead !== null && chainHead !== resolveRoleModel(config, role)
  }
  const effectiveModel = override !== undefined ? override.model : model

  const guard = await enforceDispatchReviewGuard(deps.journal, {
    role,
    protocol: args.protocol,
    stage: args.stage,
    reviewsJobIDs: args.reviews_job_ids,
    reviewerModel: effectiveModel,
    config,
    directory: caller.directory,
  })
  if (!guard.ok) return applyContextWatermark(`Error: ${guard.message}`, callerTokens, watermark)

  const advisories = guard.advisories ?? []
  const unseen = deps.reviewAdvisoryTracker !== undefined
    ? deps.reviewAdvisoryTracker.peekUnseen(caller.sessionID, advisories)
    : advisories

  const launched = await deps.lifecycle.launch({
    role,
    prompt,
    agentName,
    modelChain,
    bindModels,
    parentID: caller.sessionID,
    directory: caller.directory,
    signal: caller.abort,
    returnHandle: args.return_handle,
    protocol: args.protocol,
    stage: args.stage,
    ...(tier !== undefined ? { tier } : {}),
  })
  const dispatched = isAuthorReviewerRole(role) ? annotateAuthorReviewerReturn(launched) : launched
  const delivered = deliverReviewAdvisories(deps.reviewAdvisoryTracker, caller.sessionID, dispatched, unseen)
  await recordSurfacedTurnWatermark(deps.sessionPort, deps.askRegistry, {
    text: delivered,
    callerSessionID: caller.sessionID,
    directory: caller.directory,
    now: deps.clock.now(),
  })
  return applyContextWatermark(delivered, callerTokens, watermark)
}

export interface WaitHandlerArgs {
  readonly job_id: string
  readonly wait_ms?: number
}

export async function runWaitHandler(
  deps: DispatchHandlerDeps,
  caller: HandlerCaller,
  args: WaitHandlerArgs,
): Promise<string> {
  const parsed = parseWaitArgs(args)
  if (!parsed.ok) return `Error: ${parsed.error.message}`
  const watermark = await loadWatermarkConfigFailOpen(deps)
  const callerTokens = await readCallerContextTokens(deps.sessionPort, caller.sessionID, caller.directory)
  const waited = await deps.lifecycle.wait({
    jobID: parsed.value.job_id,
    waitMs: parsed.value.wait_ms,
    parentID: caller.sessionID,
    directory: caller.directory,
    signal: caller.abort,
  })
  await recordSurfacedTurnWatermark(deps.sessionPort, deps.askRegistry, {
    text: waited,
    callerSessionID: caller.sessionID,
    directory: caller.directory,
    now: deps.clock.now(),
  })
  return applyContextWatermark(waited, callerTokens, watermark)
}

export interface ContinueHandlerArgs {
  readonly session_id: string
  readonly prompt: string
  readonly role?: string
  readonly reviews_job_ids?: ReadonlyArray<string>
}

export async function runContinueHandler(
  deps: DispatchHandlerDeps,
  caller: HandlerCaller,
  args: ContinueHandlerArgs,
): Promise<string> {
  const parsed = parseContinueArgs(args)
  if (!parsed.ok) return `Error: ${parsed.error.message}`
  const { session_id: targetSessionID, prompt } = parsed.value
  const config = await loadConfig(deps)
  const watermark = resolveContextWatermarkConfig(config)

  const targetResult = await deps.sessionPort.getSession({ sessionID: targetSessionID, directory: caller.directory })
  if (!targetResult.ok) {
    return `Error: failed to read target session: ${targetSessionID} in ${caller.directory} (${targetResult.error}); retry janus_dispatch_continue`
  }
  if (targetResult.status !== "found") {
    return `Error: target session ${targetSessionID} was not found in the current workspace`
  }
  const target = targetResult.session
  if (normalizeWorkspacePath(target.directory) !== normalizeWorkspacePath(caller.directory)) {
    return "Error: target session belongs to a different workspace; session reuse is limited to the same directory"
  }
  if (!target.title.startsWith(DISPATCH_MARKER)) {
    return "Error: target session is not a dispatch session"
  }

  let jobRootID: string
  if (target.parentID === caller.sessionID) {
    jobRootID = target.id
  } else if (target.parentID === undefined) {
    return "Error: target dispatch session is not owned by this caller; session reuse is limited to the same caller and workspace"
  } else {
    jobRootID = target.parentID
  }
  const loadedResult = await deps.journal.loadJob({
    jobID: jobRootID,
    directory: caller.directory,
    expectedParentID: caller.sessionID,
    sessionPort: deps.sessionPort,
  })
  if (!loadedResult.ok) {
    if (loadedResult.error.startsWith("journal read failed")) {
      return `Error: target dispatch journal is temporarily unreadable: ${jobRootID} in ${caller.directory} (${loadedResult.error}); retry janus_dispatch_continue`
    }
    return "Error: target dispatch session is not owned by this caller; session reuse is limited to the same caller and workspace"
  }
  const loaded = loadedResult.value
  if (loaded.spec.session_id !== undefined) {
    return `Error: ${targetSessionID} is a continuation job${target.parentID === caller.sessionID ? "" : " attempt"}; use the original dispatch session_id, not a continuation job_id`
  }
  const role = loaded.spec.role
  if (target.parentID !== caller.sessionID) {
    const children = await deps.sessionPort.listChildSessions({ parentID: jobRootID, directory: caller.directory })
    if (!children.ok) {
      return `Error: target dispatch journal is temporarily unreadable: ${jobRootID} in ${caller.directory} (${children.error}); retry janus_dispatch_continue`
    }
    if (!children.value.some((child) => child.id === targetSessionID)) {
      return "Error: target session is not an attempt of an owned dispatch job"
    }
    if (target.title !== `${DISPATCH_MARKER}attempt ${role}`) {
      return `Error: target session title does not match the dispatch role ${role}`
    }
  }
  if (parsed.value.role !== undefined && parsed.value.role !== role) {
    return `Error: role ${parsed.value.role} does not match the target session's dispatch role ${role}`
  }

  const enabled = enabledRoles(config)
  if (!enabled[role]) return `Error: ${role} is disabled by configuration`

  const guard = await enforceContinueReviewGuard(deps.journal, {
    targetRole: role,
    targetProtocol: loaded.spec.protocol,
    targetModel: loaded.spec.model_chain[0] ?? null,
    targetStage: loaded.spec.stage,
    reviewsJobIDs: parsed.value.reviews_job_ids,
    config,
    directory: caller.directory,
  })
  if (!guard.ok) return `Error: ${guard.message}`

  const advisories = guard.advisories ?? []
  const unseen = deps.reviewAdvisoryTracker !== undefined
    ? deps.reviewAdvisoryTracker.peekUnseen(caller.sessionID, advisories)
    : advisories

  const callerTokens = await readCallerContextTokens(deps.sessionPort, caller.sessionID, caller.directory)

  let outcome: string
  try {
    outcome = await deps.mutex.withLock(`continue:${targetSessionID}`, async () => {
      const statusResult = await deps.sessionPort.readSessionStatus({
        sessionID: targetSessionID,
        directory: caller.directory,
      })
      if (!statusResult.ok) {
        return `Error: failed to read target session status: ${targetSessionID} in ${caller.directory} (${statusResult.error}); retry janus_dispatch_continue`
      }
      const status = statusResult.value
      if (status !== undefined && status !== "idle") {
        return `Error: target session is ${status}; wait for the active job first (janus_dispatch_wait)`
      }
      const agentName = loaded.spec.agent_name
      const modelChain = [...loaded.spec.model_chain]
      return deps.lifecycle.continue({
        role,
        prompt,
        agentName,
        modelChain,
        // The bind decision is a durable job-wide fact: a continuation
        // reuses the persisted decision instead of re-resolving it.
        bindModels: loaded.spec.bind_models === true,
        parentID: caller.sessionID,
        directory: caller.directory,
        sessionID: targetSessionID,
        continuedFrom: jobRootID,
        signal: caller.abort,
      })
    }, caller.abort)
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return "Error: continue aborted before the target session was prompted; retry janus_dispatch_continue"
    }
    throw error
  }
  const continued = isAuthorReviewerRole(role) ? annotateAuthorReviewerReturn(outcome) : outcome
  const delivered = deliverReviewAdvisories(deps.reviewAdvisoryTracker, caller.sessionID, continued, unseen)
  await recordSurfacedTurnWatermark(deps.sessionPort, deps.askRegistry, {
    text: delivered,
    callerSessionID: caller.sessionID,
    directory: caller.directory,
    now: deps.clock.now(),
  })
  return applyContextWatermark(delivered, callerTokens, watermark)
}

export interface CancelHandlerArgs {
  readonly job_id: string
}

export async function runCancelHandler(
  deps: DispatchHandlerDeps,
  caller: HandlerCaller,
  args: CancelHandlerArgs,
): Promise<string> {
  const outcome = await deps.cancel.cancel({
    jobID: args.job_id,
    parentID: caller.sessionID,
    directory: caller.directory,
    signal: caller.abort,
  })
  await recordSurfacedTurnWatermark(deps.sessionPort, deps.askRegistry, {
    text: outcome,
    callerSessionID: caller.sessionID,
    directory: caller.directory,
    now: deps.clock.now(),
  })
  return outcome
}

export interface PermissionReplyHandlerArgs {
  readonly sessionID: string
  readonly requestID: string
  readonly reply: PermissionReplyDecision
  readonly message?: string
}

export async function runPermissionReplyHandler(
  deps: HandlerCoreDeps,
  caller: HandlerCaller,
  args: PermissionReplyHandlerArgs,
): Promise<string> {
  const parsed = PermissionReplyArgsSchema.safeParse(args)
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
    return `Error: invalid permission reply args: ${detail}`
  }
  const outcome = await enforcePermissionReplyGuard(deps.sessionPort, {
    sessionID: caller.sessionID,
    directory: caller.directory,
    args: parsed.data,
    askRegistry: deps.askRegistry,
    permissionPort: deps.permissionPort,
    now: deps.clock.now(),
  })
  if (!outcome.ok) return outcome.message
  if (outcome.action === "already-resolved") return outcome.message
  const { requestID, sessionID, reply, message } = parsed.data
  let result
  try {
    result = await deps.permissionPort.reply({
      sessionID,
      requestID,
      reply,
      ...(message !== undefined ? { message } : {}),
      directory: caller.directory,
    })
  } catch (error: unknown) {
    return `Error: permission reply failed (${errorText(error)}); retry janus_permission_reply`
  }
  if (!result.ok) {
    if (result.error.includes("unavailable")) {
      return "Error: the host permission surface is unavailable; retry janus_permission_reply when the permission service recovers"
    }
    return `Error: permission reply failed (${result.error}); retry janus_permission_reply`
  }
  if (result.value === false) {
    return "Error: the host did not accept the permission reply; the request may already be resolved elsewhere"
  }
  return `Permission request ${requestID} on session ${sessionID} replied: ${reply}`
}

