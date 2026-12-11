/**
 * The Grok Build (Cursor desktop) hook runner — the thin, honest guard heart.
 *
 * One bundle (`dist/grok-hook-runner.js`) serves every configured hook event;
 * the event is read from the payload's `hook_event_name` (or an explicit
 * `--event` argv flag) and the flow is:
 *
 * - `subagentStart` (`janus-*` glob, `failClosed: true`): non-fatal state dirs,
 *   pinned-model enforcement, resume drift and continuity rejection (the
 *   resume target is a root job of the same role; a review seat keeps its
 *   protocol and stage), the review-seat guard over `journal-grok/` (the
 *   continuation guard on a review-seat resume, plus the dispatch guard for a
 *   `design_premortem` resume), and a `kind: "janus"` correlation file. The
 *   pre-guard write-back never carries the admission stamp; `admitted: true` is
 *   written only after every deny and throw point above has passed. Every deny
 *   or throw marks an existing unadmitted record `denied: true` with its bounded
 *   `denied_reason` (an early deny never adds `subagent_id`; a retried launch
 *   clears both), and the later hooks of that tool-dead session quote the
 *   reason (hardening C6). An admission with a `conversation_id` removes the
 *   denied records of the same role sharing it (hardening C6). A launch
 *   recorded `caller_deferred` (a cold-start nested `Task`) proves its launcher
 *   here: `parent_agent_name` must be a canonical Janus role and the launcher's
 *   admitted correlation is found by `conversation_id` (or, while none is
 *   bound, as the single unbound record of that role, which is then bound);
 *   the direct-probe allow-list and caller DAG run on the resolved caller.
 *   `--foreign-only` (the unmatched entry) deterministically skips `janus-*`
 *   and records `kind: "foreign"`.
 * - `preToolUse(Task)`: canonical role, caller identity, the direct-probe
 *   allow-list, the caller DAG, the parent's admission stamp, the anchored
 *   line-1 dispatch header (fresh and resume), the advisory
 *   `janus-agent-tech-lead` transcript watermark, and the launch correlation
 *   file. The host omits `parent_tool_call_id` on a nested `Task`, so a launch
 *   whose `parent_agent_id` differs from its `conversation_id` is nested and
 *   its parent is the one correlation bound to that `conversation_id` (denied
 *   records are skipped while a non-denied one exists, hardening C6); more
 *   than one match fails closed, and no match defers the caller check to
 *   `subagentStart`. The general entry's `--skip-task` leaves `Task` to the
 *   `Task` entry; a replayed launch never downgrades a stamped or denied
 *   record, and a replayed resume whose continuation is journalled writes
 *   nothing. Past those replay short-circuits and before the resume hold or
 *   the correlation is written, the launch is pre-validated (hardening C6):
 *   the resume continuity contract and the review-seat guard (continuation on
 *   a resume, dispatch on a fresh launch, author model not required) — the
 *   host enforces only this hook's deny.
 * - inside-subagent `preToolUse`: the correlation's `conversation_id` is bound
 *   best-effort first. `kind: "foreign"` passes untouched;
 *   `kind: "janus"` without the admission stamp denies every tool call (the
 *   host ignores a `subagentStart` deny, so the stamp is the sole admission
 *   evidence); a stamped seat runs `evaluateRoleCapability` through the runtime
 *   `grok-tool-map.json`, with the Grok privileged-path ctx and a fail-closed
 *   deny on the tool-map error state. A missing correlation denies only while
 *   a live Janus correlation exists (accepted limit, see design C6(4)).
 * - `postToolUse(Task)` + `subagentStop`: double-redundant idempotent
 *   `journal-grok/` persistence keyed by the native `agentId` (read from an
 *   object or JSON-string `tool_output`; a resume's `subagentStop` falls back
 *   to the correlation's `resume_agent_id`), the resume
 *   mtime refresh + continuation spec, a proven-or-refused hold release (a
 *   refused release reaches the caller and keeps every hold), an
 *   `additional_context` receipt with the core-hash skew advisory, correlation
 *   cleanup, and the hourly sweep. Only an admitted session is recorded: an
 *   unstamped or absent correlation never persists a completion, and a Janus
 *   record is deleted only after a successful persist (the 24h active sweep
 *   reclaims the rest) — except an unstamped, never-denied replay orphan whose
 *   same-role completion is already journalled, which postToolUse purges.
 *
 * The whole body is wrapped in one `try/catch` (design C6(1)): an internal
 * exception denies Janus-correlated / uncorrelated-subagent / unparseable
 * payloads with BOTH `user_message` and `agent_message`, allows an already
 * resolved `kind: "foreign"` launch or a clean non-Janus main-chat call, and
 * writes a best-effort error log capped at 256 KB.
 */
import { createHash } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

import {
  computeProjectId,
  enforceContinueReviewGuard,
  enforceDispatchReviewGuard,
  ensureStateDirs,
  isCodeEngineerRole,
  isMissingFileError,
  normalizeDispatchRole,
  normalizeModelKey,
  resolveContextWatermarkConfig,
  type DispatchRole,
  type JournalStore,
  type ModelIdentityResolver,
  type ReviewAdvisory,
} from "@janus-agent/agent-runtime"

import { loadGrokBuildConfig, type GrokBuildConfig } from "./config.ts"
import { createGrokBuildModelIdentityResolver } from "./model-catalog.ts"
import {
  formatModelPinAdvisory,
  formatModelPinAdvisoryLine,
  matchConfiguredModel,
  parseFrontmatterModel,
  resolveGrokRoleModel,
  type ModelPinMatch,
} from "./model-pin.ts"
import { readGrokToolMap, type GrokToolMapState } from "./tool-map.ts"
import {
  countLiveJanusCorrelations,
  findCorrelationBySubagentId,
  findCorrelationsByConversationId,
  listCorrelations,
  readCorrelation,
  removeCorrelation,
  writeCorrelation,
  type CorrelationRecord,
} from "./hook-correlation.ts"
import { parseDispatchHeader, isReviewSeat, type ParsedDispatchHeader } from "./hook-header.ts"
import { pinRootJournal, releaseResumeHold } from "./hook-hold.ts"
import { grokHookCapabilityCtx, guardGrokToolCall, toRuntimePluginConfig } from "./hook-capability.ts"
import { buildWatermarkAdvisory, readTranscriptTokens } from "./hook-watermark.ts"
import { appendBoundedErrorLog, formatHookErrorEntry } from "./hook-errors.ts"
import {
  buildGrokJobSpec,
  createGrokJournalStore,
  persistJobSpec,
  readJobSpec,
  touchJobRoot,
  type PersistResult,
} from "./hook-journal.ts"
import {
  GROK_AGENT_PREFIX,
  sha256Hex,
  resolveGrokActiveRoot,
  resolveGrokCursorDir,
  resolveGrokErrorLogPath,
} from "./hook-paths.ts"
import { runGrokSweep, type GrokSweepInput, type GrokSweepResult } from "./hook-sweep.ts"

export type GrokHookEvent = "subagentStart" | "preToolUse" | "postToolUse" | "subagentStop"

const HOOK_EVENTS: readonly GrokHookEvent[] = ["subagentStart", "preToolUse", "postToolUse", "subagentStop"]

/** The JSON the host reads from stdout. Denials always carry both messages. */
export interface GrokHookOutput {
  readonly permission: "allow" | "deny"
  readonly user_message?: string
  readonly agent_message?: string
  readonly additional_context?: string
}

/** Injectable seams so every guard stage is exception-injectable in tests. */
export interface GrokHookRunnerOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly readToolMap?: (env: NodeJS.ProcessEnv) => Promise<GrokToolMapState>
  readonly journal?: JournalStore
  readonly runSweep?: (input: GrokSweepInput) => Promise<GrokSweepResult>
  readonly readTranscript?: (path: string | null | undefined) => Promise<number | undefined>
  readonly coreHash?: () => Promise<string | undefined>
  readonly logError?: (entry: string) => void
}

type Payload = Record<string, unknown>

interface EventContext {
  payload: Payload | undefined
  event: GrokHookEvent | undefined
  kind: "janus" | "foreign" | undefined
  insideSubagent: boolean
  subagentEvent: boolean
}

interface ResolvedDeps {
  readonly env: NodeJS.ProcessEnv
  readonly now: number
  readonly readToolMap: (env: NodeJS.ProcessEnv) => Promise<GrokToolMapState>
  readonly journal: JournalStore
  readonly runSweep: (input: GrokSweepInput) => Promise<GrokSweepResult>
  readonly readTranscript: (path: string | null | undefined) => Promise<number | undefined>
  readonly coreHash: () => Promise<string | undefined>
  readonly logError: (entry: string) => void
}

function isRecord(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(payload: Payload | undefined, key: string): string | undefined {
  if (payload === undefined) return undefined
  const value = payload[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function object(payload: Payload | undefined, key: string): Payload | undefined {
  if (payload === undefined) return undefined
  const value = payload[key]
  return isRecord(value) ? value : undefined
}

function allow(additionalContext?: string): GrokHookOutput {
  return additionalContext === undefined
    ? { permission: "allow" }
    : { permission: "allow", additional_context: additionalContext }
}

function deny(reason: string, guidance?: string): GrokHookOutput {
  const userMessage = `Error: Task blocked by janus hook: ${reason}`
  const agentMessage = `[janus hook] ${reason}${guidance === undefined ? "" : ` — ${guidance}`}`
  return { permission: "deny", user_message: userMessage, agent_message: agentMessage }
}

/** hardening C6: the cap on a persisted `denied_reason`, in characters. */
export const DENIED_REASON_MAX_CHARS = 512

/**
 * hardening C6: the concise reason a `subagentStart` deny persists — a deny
 * output's `agent_message` (else its `user_message`), or a thrown error's
 * message — capped at `DENIED_REASON_MAX_CHARS`.
 */
export function extractDenyReason(source: unknown): string {
  const message =
    isRecord(source) && !(source instanceof Error)
      ? text(source, "agent_message") ?? text(source, "user_message")
      : undefined
  const reason = message ?? `internal hook error: ${source instanceof Error ? source.message : String(source)}`
  return reason.length <= DENIED_REASON_MAX_CHARS ? reason : `${reason.slice(0, DENIED_REASON_MAX_CHARS - 1)}…`
}

/** hardening C6: the persisted `subagentStart` deny reason, quoted into a later hook's message. */
function deniedReasonClause(correlation: CorrelationRecord): string {
  return correlation.denied_reason === undefined ? "" : ` (subagentStart denied it: ${correlation.denied_reason})`
}

/** The default core hash: `sha256` of the executing hook bundle file. */
async function defaultCoreHash(): Promise<string | undefined> {
  try {
    const body = await readFile(fileURLToPath(import.meta.url))
    return createHash("sha256").update(body).digest("hex")
  } catch {
    return undefined
  }
}

function resolveDeps(options: GrokHookRunnerOptions): ResolvedDeps {
  const env = options.env ?? process.env
  return {
    env,
    now: options.now === undefined ? Date.now() : options.now(),
    readToolMap: options.readToolMap ?? readGrokToolMap,
    journal: options.journal ?? createGrokJournalStore(env),
    runSweep: options.runSweep ?? runGrokSweep,
    readTranscript: options.readTranscript ?? readTranscriptTokens,
    coreHash: options.coreHash ?? defaultCoreHash,
    logError:
      options.logError ??
      ((entry) => {
        try {
          appendBoundedErrorLog(resolveGrokErrorLogPath(env), entry)
        } catch {
          // Best-effort only.
        }
      }),
  }
}

function workspaceDirectory(payload: Payload): string {
  const roots = payload.workspace_roots
  if (Array.isArray(roots)) {
    for (const root of roots) {
      if (typeof root === "string" && root.length > 0) return root
    }
  }
  return process.cwd()
}

/**
 * The dispatch role a `janus-agent-<role>` subagent type names. Any other
 * `janus-*` type (an entry-only seat, or a stale pre-rename `janus-<role>`
 * file) is still a Janus launch and is denied fail-closed.
 */
function canonicalRole(subagentType: string): DispatchRole | undefined {
  if (!subagentType.startsWith(GROK_AGENT_PREFIX)) return undefined
  return normalizeDispatchRole(subagentType.slice(GROK_AGENT_PREFIX.length))
}

function isJanusType(subagentType: string | undefined): boolean {
  return subagentType !== undefined && subagentType.startsWith("janus-")
}

function argvValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index < 0) return undefined
  return argv[index + 1]
}

function inferEvent(payload: Payload, argv: readonly string[]): GrokHookEvent | undefined {
  const raw = argvValue(argv, "--event") ?? text(payload, "hook_event_name")
  return HOOK_EVENTS.find((event) => event === raw)
}

function extractAgentId(payload: Payload): string | undefined {
  for (const key of ["tool_output", "updated_mcp_tool_output", "tool_response"]) {
    const raw = payload[key]
    let candidate: Payload | undefined = object(payload, key)
    if (candidate === undefined && typeof raw === "string") {
      // Live Cursor sends the Task result as a JSON-encoded string.
      try {
        const parsed: unknown = JSON.parse(raw)
        if (isRecord(parsed)) candidate = parsed
      } catch {
        continue
      }
    }
    const agentId = text(candidate, "agentId")
    if (agentId !== undefined) return agentId
  }
  return undefined
}

/** Every model id the payload reports (authoritative first, distinct values). */
function reportedModels(payload: Payload): { readonly authoritative?: string; readonly all: string[] } {
  const model = text(payload, "model")
  const subagentModel = text(payload, "subagent_model")
  const authoritative = model ?? subagentModel
  const all = [...new Set([model, subagentModel].filter((value): value is string => value !== undefined))]
  return { ...(authoritative !== undefined ? { authoritative } : {}), all }
}

function modelProblems(models: readonly string[], resolver: ModelIdentityResolver): string | undefined {
  for (const model of models) {
    const identity = resolver(model)
    if (!identity.isPinned) {
      return `model "${model}" is not pinned (auto/auto-smart/inherit name no concrete model); pin a concrete Grok Build model`
    }
  }
  return undefined
}

/**
 * Load the Grok config. A config failure is a fail-closed condition for every
 * Janus path: the adapter cannot decide capability, watermark or review
 * legality without it.
 */
async function loadConfig(deps: ResolvedDeps): Promise<GrokBuildConfig> {
  return loadGrokBuildConfig(deps.env)
}

async function ensureGrokDirs(deps: ResolvedDeps, config: GrokBuildConfig, directory: string): Promise<void> {
  try {
    ensureStateDirs(toRuntimePluginConfig(config), deps.env, directory)
  } catch {
    // Non-fatal: the permission pattern still ships.
  }
  try {
    await mkdir(join(resolveGrokActiveRoot(deps.env), computeProjectId(directory)), { recursive: true, mode: 0o700 })
  } catch {
    // Non-fatal.
  }
}

async function recordCorrelation(input: {
  readonly activeRoot: string
  readonly projectID: string
  readonly record: CorrelationRecord
}): Promise<void> {
  await writeCorrelation(input.activeRoot, input.projectID, input.record)
}

/**
 * hardening C6: a resumed hub's stale `denied: true` attempt shares its
 * conversation_id with the admitted retry and must not make the parent
 * ambiguous. Non-denied matches win when any exist (the skipped denied records
 * are logged best-effort); with none, the denied matches stay so a lone denied
 * session is still blocked.
 */
function preferNonDenied(
  matches: CorrelationRecord[],
  deps: ResolvedDeps,
  event: GrokHookEvent | undefined,
  conversationID: string,
): CorrelationRecord[] {
  const nonDenied = matches.filter((r) => r.denied !== true)
  if (nonDenied.length === 0 || nonDenied.length === matches.length) return matches
  const skipped = matches.filter((r) => r.denied === true).map((r) => JSON.stringify(r.tool_use_id))
  try {
    deps.logError(
      formatHookErrorEntry({
        now: deps.now,
        event,
        context: "hardening C6 parent resolution",
        error: `skipped ${skipped.length} denied correlation(s) sharing conversation_id ${JSON.stringify(conversationID)}: ${skipped.join(", ")}`,
      }),
    )
  } catch {
    // Best-effort only.
  }
  return nonDenied
}

/**
 * hardening C6: once a launch is admitted, a denied attempt of the same role
 * sharing its conversation_id (a resumed hub's failed try) is stale residue.
 * Best-effort: a failure is logged and never fails the admission.
 */
async function removeDeniedSiblings(input: {
  readonly deps: ResolvedDeps
  readonly activeRoot: string
  readonly projectID: string
  readonly toolUseID: string
  readonly conversationID: string
  readonly role: DispatchRole
}): Promise<void> {
  const { deps, activeRoot, projectID, toolUseID, conversationID, role } = input
  try {
    for (const r of await listCorrelations(activeRoot, projectID)) {
      if (r.tool_use_id !== toolUseID && r.conversation_id === conversationID && r.role === role && r.denied === true) {
        await removeCorrelation(activeRoot, projectID, r.tool_use_id)
      }
    }
  } catch (error) {
    try {
      deps.logError(formatHookErrorEntry({ now: deps.now, event: "subagentStart", error }))
    } catch {
      // Best-effort only.
    }
  }
}

function describeContract(contract: { readonly protocol?: string; readonly stage?: string } | undefined): string {
  return `protocol ${contract?.protocol ?? "(none)"}, stage ${contract?.stage ?? "(none)"}`
}

/**
 * hardening C6: the resume continuity contract both launch hooks enforce. The
 * resume target is a root job (never a continuation) of the same role, and a
 * review seat keeps the root's protocol and stage.
 */
function resumeContinuityProblem(
  spec: RecordedSpec,
  resumeAgentID: string,
  role: DispatchRole,
  header: ParsedDispatchHeader | undefined,
): { readonly reason: string; readonly guidance: string } | undefined {
  if (spec.continued_from !== undefined) {
    return {
      reason: `resume target ${resumeAgentID} is a continuation of root ${spec.continued_from}, not a root agentId`,
      guidance: `resume with the root agentId ${spec.continued_from}, or relaunch the role fresh`,
    }
  }
  if (spec.role !== role) {
    return {
      reason: `cross-role resume refused: agentId ${resumeAgentID} was launched as ${spec.role}, not ${role}`,
      guidance: `resume it as ${GROK_AGENT_PREFIX}${spec.role}, or relaunch ${role} fresh`,
    }
  }
  if (isReviewSeat(role) && (spec.protocol !== header?.protocol || spec.stage !== header?.stage)) {
    return {
      reason: `review contract mutation on resume refused: agentId ${resumeAgentID} was launched with ${describeContract(spec)} but the resume declares ${describeContract(header)}`,
      guidance: "resume with the root's original protocol and stage, or relaunch the review fresh",
    }
  }
  return undefined
}

/** hardening C6: the continuation review guard input, built from the root's durable spec. */
function continueGuardInput(
  spec: RecordedSpec,
  role: DispatchRole,
  header: ParsedDispatchHeader | undefined,
  config: GrokBuildConfig,
  directory: string,
): Parameters<typeof enforceContinueReviewGuard>[1] {
  return {
    targetRole: role,
    targetProtocol: spec.protocol,
    ...(spec.stage !== undefined ? { targetStage: spec.stage } : {}),
    targetModel: spec.model_chain[0] ?? null,
    reviewsJobIDs: header?.reviewsJobIDs,
    config: toRuntimePluginConfig(config),
    directory,
  }
}

/* ------------------------------------------------------------------------- *
 * subagentStart
 * ------------------------------------------------------------------------- */

type DeferredCallerVerdict =
  | { readonly ok: true; readonly caller: string; readonly callerModel: string | undefined }
  | { readonly ok: false; readonly output: GrokHookOutput }

/**
 * Prove the launcher of a cold-start nested launch. `parent_agent_name` must
 * name a canonical Janus role; the launcher's own correlation is then found by
 * `conversation_id` (exactly one, admitted, same role; denied records are
 * skipped while a non-denied one exists) or, while none is bound
 * yet, by the single-role unbound admitted scan. Every ambiguous, missing or
 * unadmitted state denies.
 */
async function verifyDeferredCaller(input: {
  readonly payload: Payload
  readonly deps: ResolvedDeps
  readonly activeRoot: string
  readonly projectID: string
  readonly toolUseID: string
  readonly role: DispatchRole
}): Promise<DeferredCallerVerdict> {
  const { payload, deps, activeRoot, projectID, toolUseID, role } = input
  const refuse = (reason: string, guidance: string): DeferredCallerVerdict => ({
    ok: false,
    output: deny(reason, guidance),
  })
  const parentAgentName = text(payload, "parent_agent_name")
  const parentConvID = text(payload, "conversation_id") ?? text(payload, "parent_agent_id")
  const callerRole =
    parentAgentName !== undefined && isJanusType(parentAgentName) ? canonicalRole(parentAgentName) : undefined
  if (callerRole === undefined) {
    return refuse(
      `the launcher ${parentAgentName ?? "(unnamed)"} is not a canonical Janus role; only a dispatched Janus session may launch ${role} from a subagent`,
      "return the request to the primary caller",
    )
  }

  const all = (await listCorrelations(activeRoot, projectID)).filter((r) => r.tool_use_id !== toolUseID)
  const exactMatches =
    parentConvID === undefined
      ? []
      : preferNonDenied(all.filter((r) => r.conversation_id === parentConvID), deps, "subagentStart", parentConvID)
  let caller: string
  let callerModel: string | undefined
  if (exactMatches.length > 1) {
    return refuse(
      `ambiguous parent correlation: ${exactMatches.length} records share conversation_id`,
      "restart the dispatch chain so exactly one launch correlation owns this conversation",
    )
  }
  if (exactMatches.length === 1) {
    const match = exactMatches[0]!
    if (match.kind !== "janus" || match.admitted !== true || match.role !== callerRole) {
      return refuse(
        `the launcher correlation for ${callerRole} is not an admitted ${callerRole} session; it cannot launch ${role}`,
        "restart the parent dispatch so the subagentStart guard stamps its admission",
      )
    }
    caller = callerRole
    callerModel = match.model ?? match.caller_model
  } else {
    const unbound = all.filter(
      (r) => r.kind === "janus" && r.role === callerRole && r.conversation_id === undefined && r.denied !== true,
    )
    if (unbound.length === 0) {
      return refuse(
        `no live ${callerRole} launch correlation matches the launcher of ${role}`,
        "return the request to the primary caller",
      )
    }
    if (unbound.some((r) => r.admitted !== true)) {
      return refuse(
        `a ${callerRole} launch correlation is not admitted; an unadmitted Janus session cannot launch ${role}`,
        "restart the parent dispatch so the subagentStart guard stamps its admission",
      )
    }
    const only = unbound.length === 1 ? unbound[0] : undefined
    if (only !== undefined && parentConvID !== undefined) {
      // Best-effort back-bind: later launches from this session take the warm path.
      try {
        await recordCorrelation({ activeRoot, projectID, record: { ...only, conversation_id: parentConvID } })
      } catch (error) {
        try {
          deps.logError(formatHookErrorEntry({ now: deps.now, event: "subagentStart", error }))
        } catch {
          // Best-effort only.
        }
      }
    }
    const picked = [...unbound].sort(
      (a, b) => b.created_at - a.created_at || (a.tool_use_id < b.tool_use_id ? -1 : a.tool_use_id > b.tool_use_id ? 1 : 0),
    )[0]!
    caller = callerRole
    callerModel = picked.model ?? picked.caller_model
  }

  if (isCodeEngineerRole(role) && role !== "code-engineer-junior" && caller !== "tech-lead") {
    return refuse(
      `direct ${role} dispatch from ${caller} is restricted to the code-engineer-junior probe seat`,
      "dispatch code-engineer-junior for a zero-persistent-change probe, or hand persistent coding tasks to tech-lead",
    )
  }
  if (role === "consultant" || role === "tech-lead" || role === "author") {
    return refuse(`dispatched session cannot dispatch ${role}`, "return the request to the primary caller")
  }
  return { ok: true, caller, callerModel }
}

async function handleSubagentStart(
  ctx: EventContext,
  argv: readonly string[],
  deps: ResolvedDeps,
): Promise<GrokHookOutput> {
  const payload = ctx.payload
  if (payload === undefined) throw new Error("subagentStart payload missing")
  const subagentType = text(payload, "subagent_type")
  if (subagentType === undefined) throw new Error("subagentStart payload has no subagent_type")

  const directory = workspaceDirectory(payload)
  const projectID = computeProjectId(directory)
  const activeRoot = resolveGrokActiveRoot(deps.env)
  const foreignOnly = argv.includes("--foreign-only")

  if (!subagentType.startsWith("janus-")) {
    ctx.kind = "foreign"
    if (foreignOnly) {
      const toolUseID = text(payload, "tool_call_id") ?? text(payload, "subagent_id")
      if (toolUseID !== undefined) {
        await recordCorrelation({
          activeRoot,
          projectID,
          record: {
            v: 1,
            kind: "foreign",
            tool_use_id: toolUseID,
            subagent_type: subagentType,
            project_id: projectID,
            workspace: directory,
            created_at: deps.now,
            caller: ctx.insideSubagent ? "subagent" : "depth-0-user",
            ...(text(payload, "model") !== undefined ? { caller_model: text(payload, "model") } : {}),
            ...(text(payload, "subagent_id") !== undefined ? { subagent_id: text(payload, "subagent_id") } : {}),
          },
        })
      }
    }
    return allow()
  }
  if (foreignOnly) return allow() // Deterministic skip: never a file race with entry 1.

  ctx.kind = "janus"
  const role = canonicalRole(subagentType)
  if (role === undefined) {
    return deny(
      `${subagentType} is not a dispatchable Janus role`,
      `only ${GROK_AGENT_PREFIX}<dispatch role> subagents may launch here; janus and architect are not dispatchable — run janus-grok sync if an older janus-<role> agent file remains`,
    )
  }
  const toolUseID = text(payload, "tool_call_id") ?? text(payload, "subagent_id")
  if (toolUseID === undefined) return deny("subagentStart payload carries no tool_call_id")

  const config = await loadConfig(deps)
  await ensureGrokDirs(deps, config, directory)
  const resolver = createGrokBuildModelIdentityResolver(config.model_aliases)

  const existing = await readCorrelation(activeRoot, projectID, toolUseID)
  const models = reportedModels(payload)
  // An early deny (before the pre-guard write) marks only a record that already
  // exists: it never adds a `subagent_id` or an admission stamp.
  const denyEarly = async (output: GrokHookOutput): Promise<GrokHookOutput> => {
    if (existing !== undefined) {
      await recordCorrelation({
        activeRoot,
        projectID,
        record: { ...existing, denied: true, denied_reason: extractDenyReason(output) },
      })
    }
    return output
  }
  if (models.all.length === 0) {
    return denyEarly(deny("subagentStart payload reports no model; the pin cannot be verified"))
  }
  const problem = modelProblems(models.all, resolver)
  if (problem !== undefined) return denyEarly(deny(problem, "pin a verified Grok Build model and retry"))

  const resumeAgentId = existing?.resume_agent_id
  const conversationID = existing?.conversation_id ?? resumeAgentId
  // The literal enumerates its fields and omits `denied` and `denied_reason`,
  // so a retried launch clears a previous deny mark and its reason.
  let record: CorrelationRecord = {
    v: 1,
    kind: "janus",
    tool_use_id: toolUseID,
    subagent_type: subagentType,
    project_id: projectID,
    workspace: directory,
    created_at: existing?.created_at ?? deps.now,
    role,
    ...(text(payload, "subagent_id") !== undefined ? { subagent_id: text(payload, "subagent_id") } : {}),
    ...(existing?.caller !== undefined ? { caller: existing.caller } : { caller: ctx.insideSubagent ? "subagent" : "depth-0-user" }),
    ...(existing?.caller_model !== undefined ? { caller_model: existing.caller_model } : {}),
    ...(models.authoritative !== undefined ? { model: models.authoritative } : {}),
    ...(existing?.resume_agent_id !== undefined ? { resume_agent_id: existing.resume_agent_id } : {}),
    ...(existing?.dispatch !== undefined ? { dispatch: existing.dispatch } : {}),
    ...(existing?.prompt !== undefined ? { prompt: existing.prompt } : {}),
    ...(existing?.transcript_path !== undefined ? { transcript_path: existing.transcript_path } : {}),
    ...(existing?.core_hash !== undefined ? { core_hash: existing.core_hash } : {}),
    ...(conversationID !== undefined ? { conversation_id: conversationID } : {}),
    ...(existing?.caller_deferred === true ? { caller_deferred: true as const } : {}),
  }
  // Every deny after the pre-guard write marks the record `denied` (never
  // `admitted`), so it cannot poison a later cold-start parent scan.
  const denyMarked = async (output: GrokHookOutput): Promise<GrokHookOutput> => {
    await recordCorrelation({
      activeRoot,
      projectID,
      record: { ...record, denied: true, denied_reason: extractDenyReason(output) },
    })
    return output
  }

  // Configured-model pin (fresh launches only; a resume inherits the root's
  // model, checked below). The unstamped record is written FIRST so a session
  // the host keeps running after a denied launch is tool-dead.
  let modelPinAdvisory: string | undefined
  if (resumeAgentId === undefined) {
    await recordCorrelation({ activeRoot, projectID, record })
    const expectedModel = resolveGrokRoleModel(config, role)
    let mismatch: Extract<ModelPinMatch, { matched: false }> | undefined
    for (const served of models.all) {
      const result = matchConfiguredModel(expectedModel, served)
      if (!result.matched) {
        mismatch = result
        break
      }
    }
    if (mismatch !== undefined) {
      const cursorDir = resolveGrokCursorDir(deps.env)
      let exported: string | undefined
      let fileExists = false
      if (cursorDir !== undefined) {
        const agentFile = join(cursorDir, "agents", `${GROK_AGENT_PREFIX}${role}.md`)
        try {
          const body = await readFile(agentFile, "utf8")
          fileExists = true
          exported = parseFrontmatterModel(body)
        } catch (error) {
          if (!isMissingFileError(error)) throw error
        }
      }
      if (fileExists && exported !== expectedModel) {
        return denyMarked(
          deny(
            `${role} agent file exports model ${exported === undefined ? "(none)" : `"${exported}"`} but the configured model is "${expectedModel}"; the session served ${models.all.join(", ")}`,
            "run janus-grok sync to re-export the agent files, then relaunch",
          ),
        )
      }
      modelPinAdvisory = formatModelPinAdvisory({
        role,
        expected: expectedModel,
        actual: models.all,
        reason: mismatch.reason,
        ...(existing === undefined ? { note: "preToolUse(Task) was unrecorded for this launch" } : {}),
      })
    }
  }

  const header = existing?.dispatch

  // Resume model drift: the root agentId's original JobSpec is the baseline.
  let resumeSpec: RecordedSpec | undefined
  if (resumeAgentId !== undefined) {
    const original = await readJobSpec(deps.journal, { jobID: resumeAgentId, directory })
    if (original.error !== undefined) {
      return denyMarked(deny(`cannot read the original job ${resumeAgentId} of this resume: ${original.error}`))
    }
    if (original.spec === undefined) {
      return denyMarked(
        deny(
          `cannot verify resume model continuity: no journal-grok JobSpec for agentId ${resumeAgentId}`,
          "relaunch the role fresh instead of resuming an unrecorded session",
        ),
      )
    }
    const originalModel = original.spec.model_chain[0]
    const currentModel = models.authoritative
    if (originalModel === null || originalModel === undefined || currentModel === undefined) {
      return denyMarked(deny(`cannot verify resume model continuity for agentId ${resumeAgentId} (a model is unpinned)`))
    }
    if (normalizeModelKey(originalModel) !== normalizeModelKey(currentModel)) {
      return denyMarked(
        deny(
          `resume model drift: agentId ${resumeAgentId} was launched on "${originalModel}" but resumes on "${currentModel}"`,
          "resume with the original model, or relaunch the role fresh",
        ),
      )
    }
    // hardening C6: the resume continuity contract is re-checked here in case
    // preToolUse(Task) was skipped or the journal changed between the hooks.
    const continuity = resumeContinuityProblem(original.spec, resumeAgentId, role, header)
    if (continuity !== undefined) return denyMarked(deny(continuity.reason, continuity.guidance))
    resumeSpec = original.spec
  }

  // The pre-guard write-back never carries the admission stamp: the record must
  // exist for the guard reads below, but the session is not admitted yet. A
  // fresh launch already wrote it before the model-pin check.
  if (resumeAgentId !== undefined) await recordCorrelation({ activeRoot, projectID, record })

  if (isReviewSeat(role) && header === undefined) {
    return denyMarked(
      deny(
        `${role} launch has no recorded dispatch header; the review contract cannot be verified`,
        "the launch correlation must be written by preToolUse(Task) before subagentStart",
      ),
    )
  }

  // Deferred caller verification: a cold-start nested launch recorded no
  // resolved caller, so the launcher's identity is proven here from the
  // `subagentStart` payload and the live correlations.
  let callerReference = existing?.caller_model
  if (existing?.caller_deferred === true) {
    const verified = await verifyDeferredCaller({ payload, deps, activeRoot, projectID, toolUseID, role })
    if (!verified.ok) return denyMarked(verified.output)
    const { caller_deferred: _resolved, ...rest } = record
    record = {
      ...rest,
      caller: verified.caller,
      ...(verified.callerModel !== undefined ? { caller_model: verified.callerModel } : {}),
    }
    callerReference = verified.callerModel
  }
  const guardOptions = {
    modelIdentityResolver: resolver,
    // The host's preToolUse(Task) often omits `model`. A recorded caller model
    // still wins. With none, the guard compares solution-reviewer against the
    // Grok-resolved tech-lead or architect pin; code-reviewer and
    // author-reviewer compare the reviewed job and do not need a caller model.
    ...(callerReference !== undefined ? { referenceAuthorModel: callerReference } : {}),
    requireExplicitAuthorModel: callerReference !== undefined,
  }
  const freshGuard = () =>
    enforceDispatchReviewGuard(
      deps.journal,
      {
        role,
        protocol: header?.protocol,
        stage: header?.stage,
        reviewsJobIDs: header?.reviewsJobIDs,
        reviewerModel: models.authoritative,
        config: toRuntimePluginConfig(config),
        directory,
      },
      guardOptions,
    )
  const advisories: ReviewAdvisory[] = []
  // hardening C6: a review-seat resume is judged by the continuation guard
  // against the root's durable contract; a design_premortem resume also runs
  // the dispatch guard so its architect-overlap advisory survives.
  const guards =
    resumeSpec !== undefined && isReviewSeat(role)
      ? [
          () => enforceContinueReviewGuard(deps.journal, continueGuardInput(resumeSpec, role, header, config, directory), guardOptions),
          ...(role === "solution-reviewer" && resumeSpec.protocol === "design_premortem" ? [freshGuard] : []),
        ]
      : [freshGuard]
  for (const run of guards) {
    const guard = await run()
    if (!guard.ok) {
      return denyMarked(deny(guard.message, "adjust the reviewer/author model or the dispatch header and retry"))
    }
    advisories.push(...(guard.advisories ?? []))
  }
  // Admission: every deny and throw point above has passed, so the session may
  // use tools. This second write is the sole admission evidence — a session the
  // host still runs after a denied launch stays unstamped and tool-dead. Same
  // -family review pairs ride along as advisory messages, stored once here.
  await recordCorrelation({
    activeRoot,
    projectID,
    record: {
      ...record,
      admitted: true,
      ...(advisories.length > 0 ? { review_advisories: advisories.map((a) => a.message) } : {}),
      ...(modelPinAdvisory !== undefined ? { model_pin_advisory: modelPinAdvisory } : {}),
    },
  })
  if (record.conversation_id !== undefined) {
    await removeDeniedSiblings({ deps, activeRoot, projectID, toolUseID, conversationID: record.conversation_id, role })
  }
  return allow()
}

/* ------------------------------------------------------------------------- *
 * preToolUse
 * ------------------------------------------------------------------------- */

async function handlePreToolUse(
  ctx: EventContext,
  argv: readonly string[],
  deps: ResolvedDeps,
): Promise<GrokHookOutput> {
  const payload = ctx.payload
  if (payload === undefined) throw new Error("preToolUse payload missing")
  const toolName = text(payload, "tool_name")
  if (toolName === undefined) throw new Error("preToolUse payload has no tool_name")

  if (toolName === "Task") {
    // The general entry (`--skip-task`) also fires for `Task`; only the `Task`
    // entry owns the launch, so two concurrent writers never race on one file.
    if (argv.includes("--skip-task")) return allow()
    return handleTaskLaunch(ctx, deps)
  }
  if (ctx.insideSubagent) return handleInsideSubagentTool(ctx, deps, toolName)
  return allow()
}

/**
 * Validate an explicit `Task.model`. Omitted (absent, undefined or null) passes;
 * anything else must be a clean string, absent on a resume, and — on a fresh
 * launch — a pinned model that satisfies the role's configured pin.
 */
function checkTaskModel(
  toolInput: Payload,
  isResume: boolean,
  role: DispatchRole,
  config: GrokBuildConfig,
): GrokHookOutput | undefined {
  if (!Object.hasOwn(toolInput, "model")) return undefined
  const raw = toolInput.model
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string" || raw.trim().length === 0 || raw !== raw.trim()) {
    return deny(
      `Task.model must be a non-blank string without surrounding whitespace (got ${JSON.stringify(raw)})`,
      "omit Task.model so the agent file's pinned model applies",
    )
  }
  if (isResume) {
    return deny(
      "do not pass Task.model on a resume launch; resume inherits the root session's original model",
      "remove Task.model from the resume call",
    )
  }
  const expectedModel = resolveGrokRoleModel(config, role)
  const resolver = createGrokBuildModelIdentityResolver(config.model_aliases)
  if (!resolver(raw).isPinned) {
    return deny(
      `Task.model "${raw}" is not pinned (auto/auto-smart/inherit name no concrete model); the ${role} seat is configured for "${expectedModel}"`,
      "omit Task.model or pass the configured model",
    )
  }
  if (!matchConfiguredModel(expectedModel, raw).matched) {
    return deny(
      `Task.model "${raw}" does not match the configured model "${expectedModel}" for ${role}`,
      "omit Task.model or pass the configured model",
    )
  }
  return undefined
}

/**
 * A `preToolUse(Task)` issued from inside a subagent carries a `parent_agent_id`
 * that differs from the caller's own `conversation_id`; depth-0 calls carry
 * neither. Used where `parent_tool_call_id` is absent (the host omits it on a
 * nested `Task`).
 */
function isNestedTaskPayload(payload: Payload): boolean {
  const parentAgentID = text(payload, "parent_agent_id")
  return parentAgentID !== undefined && parentAgentID !== text(payload, "conversation_id")
}

async function handleTaskLaunch(ctx: EventContext, deps: ResolvedDeps): Promise<GrokHookOutput> {
  const payload = ctx.payload
  if (payload === undefined) throw new Error("Task payload missing")
  const toolInput = object(payload, "tool_input") ?? {}
  const subagentType = text(toolInput, "subagent_type")
  if (subagentType === undefined) return deny("Task payload carries no tool_input.subagent_type")

  const directory = workspaceDirectory(payload)
  const projectID = computeProjectId(directory)
  const activeRoot = resolveGrokActiveRoot(deps.env)
  const toolUseID = text(payload, "tool_use_id")
  if (toolUseID === undefined) return deny("Task payload carries no tool_use_id")

  const foreignChild = !subagentType.startsWith("janus-")
  // A foreign child resolves its kind before the parent is read: an internal
  // failure on this path must still end allow (the exception face).
  if (foreignChild) ctx.kind = "foreign"

  // Host `preToolUse(Task)` inside a subagent omits `parent_tool_call_id`, so a
  // nested launch is also recognised by a `parent_agent_id` that differs from
  // the caller's own `conversation_id`. Any internal throw on it fails closed.
  const isNestedTask = ctx.insideSubagent || isNestedTaskPayload(payload)
  if (isNestedTask) ctx.insideSubagent = true

  // Parent resolution: (1) the launch correlation named by `parent_tool_call_id`;
  // (2) a nested launch without it resolves the caller by its own
  // `conversation_id` (bound by an earlier inside-subagent tool call). More than
  // one match left after the denied partition is ambiguous and never guessed.
  const parentToolCallID = text(payload, "parent_tool_call_id")
  const callerConversationID = text(payload, "conversation_id")
  let parent: CorrelationRecord | undefined
  let ambiguousParents: CorrelationRecord[] = []
  if (parentToolCallID !== undefined) {
    parent = await readCorrelation(activeRoot, projectID, parentToolCallID)
  } else if (isNestedTask && callerConversationID !== undefined) {
    const matches = preferNonDenied(
      await findCorrelationsByConversationId(activeRoot, projectID, callerConversationID),
      deps,
      ctx.event,
      callerConversationID,
    )
    if (matches.length === 1) parent = matches[0]
    else if (matches.length > 1) ambiguousParents = matches
  }

  // Admission gate: an unadmitted Janus parent is tool-dead, so it must not
  // route work through ANY child — janus or foreign.
  if (parent !== undefined && parent.kind === "janus" && parent.admitted !== true) {
    return deny(
      `the parent ${parent.subagent_type} session is not admitted; an unadmitted Janus session cannot launch ${subagentType}`,
      "restart the parent dispatch so the subagentStart guard stamps its admission",
    )
  }
  if (foreignChild && ambiguousParents.some((match) => match.kind === "janus" && match.admitted !== true)) {
    return deny(
      `ambiguous parent correlation: ${ambiguousParents.length} records share conversation_id and one is an unadmitted Janus session; it cannot launch ${subagentType}`,
      "restart the parent dispatch so the subagentStart guard stamps its admission",
    )
  }

  if (foreignChild) {
    await recordCorrelation({
      activeRoot,
      projectID,
      record: {
        v: 1,
        kind: "foreign",
        tool_use_id: toolUseID,
        subagent_type: subagentType,
        project_id: projectID,
        workspace: directory,
        created_at: deps.now,
        caller: ctx.insideSubagent ? "subagent" : "depth-0-user",
        ...(text(payload, "model") !== undefined ? { caller_model: text(payload, "model") } : {}),
      },
    })
    return allow()
  }

  ctx.kind = "janus"
  const role = canonicalRole(subagentType)
  if (role === undefined) {
    return deny(
      `${subagentType} is not a dispatchable Janus role`,
      `only ${GROK_AGENT_PREFIX}<dispatch role> subagents may be launched; janus and architect are not dispatchable — run janus-grok sync if an older janus-<role> agent file remains`,
    )
  }

  // Caller identity: an inside-subagent launch reads the parent correlation;
  // a main-chat launch is the depth-0 user. A nested launch with no parent
  // record yet (cold start) defers the identity check to subagentStart.
  let caller = "depth-0-user"
  let callerModel = text(payload, "model")
  let callerDeferred = false
  if (isNestedTask) {
    if (ambiguousParents.length > 0) {
      return deny(
        `ambiguous parent correlation: ${ambiguousParents.length} records share conversation_id`,
        "restart the dispatch chain so exactly one launch correlation owns this conversation",
      )
    }
    if (parent === undefined && parentToolCallID !== undefined) {
      return deny(
        "uncorrelated subagent dispatch: the parent Task correlation file is missing",
        "the parent launch must be recorded by preToolUse(Task); return the task to the primary caller",
      )
    }
    if (parent === undefined) {
      caller = "subagent"
      callerModel = undefined
      callerDeferred = true
    } else {
      if (parent.kind !== "janus") {
        return deny("a foreign Cursor subagent cannot dispatch a janus-* role")
      }
      caller = parent.role ?? "unknown"
      callerModel = parent.model ?? parent.caller_model
    }
  }

  // Direct-probe allow-list: only the tech-lead may dispatch senior coding work.
  // A deferred caller is verified (and this guard re-run) in subagentStart.
  if (!callerDeferred && isCodeEngineerRole(role) && role !== "code-engineer-junior" && caller !== "tech-lead") {
    return deny(
      `direct ${role} dispatch from ${caller} is restricted to the code-engineer-junior probe seat`,
      "dispatch code-engineer-junior for a zero-persistent-change probe, or hand persistent coding tasks to tech-lead",
    )
  }
  // Caller DAG: a dispatched sub-session cannot dispatch a primary coordinator.
  if (caller !== "depth-0-user" && (role === "consultant" || role === "tech-lead" || role === "author")) {
    return deny(
      `dispatched session cannot dispatch ${role}`,
      "return the request to the primary caller",
    )
  }

  const header = parseDispatchHeader(text(toolInput, "prompt"), role)
  if (!header.ok) return deny(header.reason, "fix the anchored line-1 [janus-dispatch: ...] header and retry")

  const config = await loadConfig(deps)

  // Task.model: inspected before any write (journal pin, hold, correlation).
  const resumeAgentID = text(toolInput, "resume")
  const modelDenial = checkTaskModel(toolInput, resumeAgentID !== undefined, role, config)
  if (modelDenial !== undefined) return modelDenial

  let advisory: string | undefined
  if (role === "tech-lead") {
    const tokens = await deps.readTranscript(payload.transcript_path as string | null | undefined)
    advisory = buildWatermarkAdvisory(tokens, resolveContextWatermarkConfig(toRuntimePluginConfig(config)))
  }

  // The host may replay `preToolUse(Task)` with the same `tool_use_id` late in
  // the launch. A stamped or denied record is never downgraded to unstamped.
  const existing = await readCorrelation(activeRoot, projectID, toolUseID)
  if (existing?.kind === "janus" && (existing.admitted === true || existing.denied === true)) {
    return allow(advisory)
  }
  // A replayed resume whose continuation is already journalled must neither
  // re-pin a hold nor leave an orphan correlation behind.
  if (resumeAgentID !== undefined) {
    const recorded = await readRecordedSpec(deps, sha256Hex(toolUseID), directory)
    if (recorded !== undefined && recordsCompletionOf(recorded, role, resumeAgentID)) return allow(advisory)
  }

  // hardening C6: the host enforces only this hook's deny, so a bad resume or
  // review-seat launch is refused here — after the replay short-circuits and
  // before any hold is pinned or correlation written.
  const refused = await preValidateLaunch({
    deps,
    config,
    directory,
    role,
    header: header.header,
    resumeAgentID,
    taskModel: text(toolInput, "model"),
    callerModel,
  })
  if (refused !== undefined) return refused

  // A resume PINS the root journal's inode (atomic `link(2)`) BEFORE the
  // correlation exists: the sweep may then unlink the aged canonical name
  // freely and the evidence survives under the hold. `ENOENT` means the root is
  // already gone, which is an honest fail-closed denial — nothing is withdrawn
  // and nothing is waited for.
  if (resumeAgentID !== undefined) {
    const pinned = await pinRootJournal({
      env: deps.env,
      directory,
      rootID: resumeAgentID,
      toolUseID,
      now: deps.now,
    })
    if (!pinned.ok) {
      return deny(
        `resume reference refused: ${pinned.reason}`,
        "the root journal is missing; relaunch the role fresh",
      )
    }
    await touchJobRoot(deps.env, { directory, jobID: resumeAgentID, now: deps.now })
  }

  let coreHash: string | undefined
  try {
    coreHash = await deps.coreHash()
  } catch {
    coreHash = undefined
  }

  await recordCorrelation({
    activeRoot,
    projectID,
    record: {
      v: 1,
      kind: "janus",
      tool_use_id: toolUseID,
      subagent_type: subagentType,
      project_id: projectID,
      workspace: directory,
      created_at: deps.now,
      role,
      caller,
      ...(callerModel !== undefined ? { caller_model: callerModel } : {}),
      ...(callerDeferred ? { caller_deferred: true as const } : {}),
      ...(resumeAgentID !== undefined ? { conversation_id: resumeAgentID, resume_agent_id: resumeAgentID } : {}),
      ...(header.header !== undefined ? { dispatch: header.header } : {}),
      ...(text(toolInput, "prompt") !== undefined ? { prompt: text(toolInput, "prompt") } : {}),
      ...(typeof payload.transcript_path === "string" || payload.transcript_path === null
        ? { transcript_path: payload.transcript_path }
        : {}),
      ...(coreHash !== undefined ? { core_hash: coreHash } : {}),
    },
  })

  return allow(advisory)
}

/**
 * hardening C6: `preToolUse(Task)` pre-validation. A resume must name a
 * journalled root job that passes the continuity contract; a review seat must
 * pass the continuation guard (resume) or the dispatch guard (fresh). The
 * author model is never required here: a cold-start nested launch or a
 * model-less depth-0 launch has none yet, and `subagentStart` re-runs the guard
 * once the caller is proven.
 */
async function preValidateLaunch(input: {
  readonly deps: ResolvedDeps
  readonly config: GrokBuildConfig
  readonly directory: string
  readonly role: DispatchRole
  readonly header: ParsedDispatchHeader | undefined
  readonly resumeAgentID: string | undefined
  readonly taskModel: string | undefined
  readonly callerModel: string | undefined
}): Promise<GrokHookOutput | undefined> {
  const { deps, config, directory, role, header, resumeAgentID, callerModel } = input
  let rootSpec: RecordedSpec | undefined
  if (resumeAgentID !== undefined) {
    const original = await readJobSpec(deps.journal, { jobID: resumeAgentID, directory })
    if (original.error !== undefined) {
      return deny(
        `resume reference refused: cannot read the original job ${resumeAgentID}: ${original.error}`,
        "resume with the root agentId, or relaunch the role fresh",
      )
    }
    if (original.spec === undefined) {
      return deny(
        `resume reference refused: no journal-grok JobSpec for agentId ${resumeAgentID}`,
        "resume with the root agentId of a recorded session, or relaunch the role fresh",
      )
    }
    const continuity = resumeContinuityProblem(original.spec, resumeAgentID, role, header)
    if (continuity !== undefined) return deny(continuity.reason, continuity.guidance)
    rootSpec = original.spec
  }
  if (!isReviewSeat(role)) return undefined

  const options = {
    modelIdentityResolver: createGrokBuildModelIdentityResolver(config.model_aliases),
    ...(callerModel !== undefined ? { referenceAuthorModel: callerModel } : {}),
    requireExplicitAuthorModel: false,
  }
  const guard =
    rootSpec !== undefined
      ? await enforceContinueReviewGuard(deps.journal, continueGuardInput(rootSpec, role, header, config, directory), options)
      : await enforceDispatchReviewGuard(
          deps.journal,
          {
            role,
            protocol: header?.protocol,
            stage: header?.stage,
            reviewsJobIDs: header?.reviewsJobIDs,
            reviewerModel: input.taskModel ?? resolveGrokRoleModel(config, role),
            config: toRuntimePluginConfig(config),
            directory,
          },
          options,
        )
  if (!guard.ok) {
    return deny(guard.message, "fix reviews_job_ids (root job ids only) or the dispatch header and retry")
  }
  return undefined
}

async function handleInsideSubagentTool(
  ctx: EventContext,
  deps: ResolvedDeps,
  toolName: string,
): Promise<GrokHookOutput> {
  const payload = ctx.payload
  if (payload === undefined) throw new Error("preToolUse payload missing")
  const directory = workspaceDirectory(payload)
  const projectID = computeProjectId(directory)
  const activeRoot = resolveGrokActiveRoot(deps.env)
  const parentToolCallID = text(payload, "parent_tool_call_id")
  if (parentToolCallID === undefined) return deny("inside-subagent tool call carries no parent_tool_call_id")

  const correlation = await readCorrelation(activeRoot, projectID, parentToolCallID)
  if (correlation === undefined) {
    // Fail closed only while a live Janus subagent exists in this workspace.
    const live = await countLiveJanusCorrelations(activeRoot, projectID, deps.now)
    if (live > 0) {
      return deny(
        `launch correlation missing while ${live} live Janus subagent(s) exist in this workspace`,
        "the hook correlation file is the role identity source; restart the subagent so preToolUse(Task) records it",
      )
    }
    return allow()
  }
  ctx.kind = correlation.kind === "foreign" ? "foreign" : "janus"
  // Best-effort `conversation_id` binding: it lets a later nested `Task` (which
  // carries no `parent_tool_call_id`) find this launch. It must never fail a
  // tool call nor mask an admission denial below.
  const callerConversationID = text(payload, "conversation_id")
  if (callerConversationID !== undefined && correlation.conversation_id !== callerConversationID) {
    try {
      await recordCorrelation({
        activeRoot,
        projectID,
        record: { ...correlation, conversation_id: callerConversationID },
      })
    } catch (error) {
      try {
        deps.logError(formatHookErrorEntry({ now: deps.now, event: ctx.event, error }))
      } catch {
        // Best-effort only.
      }
    }
  }
  if (correlation.kind === "foreign") return allow()
  const role = correlation.role
  if (role === undefined) return deny("the Janus launch correlation carries no canonical role")
  // The host ignores a subagentStart deny, so the stamp is the sole admission
  // evidence: an unstamped Janus correlation denies every tool call. The check
  // runs after role/correlation resolution and before config/tool-map loading so
  // neither failure can mask or reorder the admission denial.
  if (correlation.admitted !== true) {
    return deny(
      `admission failed: the ${role} launch correlation carries no admission stamp${deniedReasonClause(correlation)}; the host ignored the subagentStart decision, so every tool call is denied`,
      "restart the dispatch so the subagentStart guard stamps admission, or return the task to the primary caller",
    )
  }

  const config = await loadConfig(deps)
  let mapState: GrokToolMapState
  try {
    mapState = await deps.readToolMap(deps.env)
  } catch (error) {
    return deny(
      `grok-tool-map read failed: ${error instanceof Error ? error.message : String(error)}`,
      "fix or remove grok-tool-map.json; the runner never silently falls back to defaults",
    )
  }
  const result = guardGrokToolCall({
    mapState,
    role,
    toolName,
    toolInput: object(payload, "tool_input"),
    mcpServerName: text(payload, "mcp_server_name"),
    ctx: grokHookCapabilityCtx(deps.env, {
      config,
      directory: correlation.workspace.length > 0 ? correlation.workspace : directory,
      role,
      transcriptPath: text(payload, "transcript_path") ?? correlation.transcript_path ?? undefined,
    }),
  })
  if (!result.ok) {
    return deny(
      `grok-tool-map is in the error state (${result.reason})`,
      "fix or remove grok-tool-map.json; default rules are NOT silently restored",
    )
  }
  if (result.evaluation.effect !== "allow") {
    return deny(
      `${role} ${toolName}: ${result.evaluation.effect} — ${result.evaluation.reason}`,
      "this host hook has no interactive approval channel; change the invocation or the role",
    )
  }
  return allow()
}

/* ------------------------------------------------------------------------- *
 * postToolUse / subagentStop
 * ------------------------------------------------------------------------- */

interface PersistCompletionInput {
  readonly deps: ResolvedDeps
  readonly directory: string
  readonly projectID: string
  readonly agentID: string
  readonly role: DispatchRole
  readonly agentName: string
  readonly model: string | undefined
  readonly prompt: string
  readonly header: ParsedDispatchHeader | undefined
  readonly resumeAgentID: string | undefined
  readonly toolUseID: string | undefined
}

interface PersistCompletionResult {
  readonly result: PersistResult | undefined
  readonly receipt: string | undefined
  /** A hold-release failure that must reach the completion advisory. */
  readonly warning?: string
}

async function persistCompletion(input: PersistCompletionInput): Promise<PersistCompletionResult> {
  const { deps } = input
  if (input.resumeAgentID !== undefined) {
    // The resumed root is the one this launch pinned and references, whatever
    // agent id the host reports: a mismatch is refused when the continuation is
    // published (its parent, continued_from and session_id must agree).
    await touchJobRoot(deps.env, { directory: input.directory, jobID: input.resumeAgentID, now: deps.now })
    if (input.toolUseID === undefined) {
      return { result: undefined, receipt: `[janus-journal] resume of ${input.agentID} touched; no tool_use_id to key the continuation` }
    }
    const continuationID = sha256Hex(input.toolUseID)
    const spec = buildGrokJobSpec({
      jobID: continuationID,
      role: input.role,
      agentName: input.agentName,
      model: input.model,
      prompt: input.prompt,
      parentID: input.agentID,
      directory: input.directory,
      createdAt: deps.now,
      ...(input.header?.protocol !== undefined ? { protocol: input.header.protocol } : {}),
      ...(input.header?.stage !== undefined ? { stage: input.header.stage } : {}),
      continuationOf: input.resumeAgentID,
    })
    const result = await persistJobSpec(deps.journal, {
      env: deps.env,
      jobID: continuationID,
      directory: input.directory,
      spec,
    })
    let warning: string | undefined
    if (result.status !== "error" && input.toolUseID !== undefined) {
      // The continuation spec now references the root durably. Release exactly
      // this launch's holds; the release proves or restores the canonical body
      // and keeps one durable backup hold. A failure keeps every hold and
      // reaches the caller: the only good copy is never discarded.
      const released = await releaseResumeHold({
        env: deps.env,
        directory: input.directory,
        rootID: input.resumeAgentID,
        toolUseID: input.toolUseID,
        now: deps.now,
      })
      if (!released.ok) {
        warning =
          `[janus-journal] WARNING: held evidence for ${input.resumeAgentID} was not released ` +
          `(${released.reason}); no hold was released — inspect journal-grok/${input.projectID}/holds ` +
          "before retrying the resume"
      }
    }
    return {
      result,
      receipt: `[janus-journal] resume recorded: continuation of root ${input.resumeAgentID} (use root ${input.resumeAgentID} in reviews_job_ids; ledger entry ${continuationID} in journal-grok/${input.projectID})`,
      ...(warning !== undefined ? { warning } : {}),
    }
  }

  const spec = buildGrokJobSpec({
    jobID: input.agentID,
    role: input.role,
    agentName: input.agentName,
    model: input.model,
    prompt: input.prompt,
    parentID: input.agentID,
    directory: input.directory,
    createdAt: deps.now,
    ...(input.header?.protocol !== undefined ? { protocol: input.header.protocol } : {}),
    ...(input.header?.stage !== undefined ? { stage: input.header.stage } : {}),
  })
  const result = await persistJobSpec(deps.journal, {
    env: deps.env,
    jobID: input.agentID,
    directory: input.directory,
    spec,
  })
  return { result, receipt: `[janus-journal] recorded ${input.role} job ${input.agentID} in journal-grok/${input.projectID}` }
}

async function coreHashSkewAdvisory(
  correlation: CorrelationRecord | undefined,
  deps: ResolvedDeps,
): Promise<string | undefined> {
  const launchHash = correlation?.core_hash
  if (launchHash === undefined) return undefined
  let current: string | undefined
  try {
    current = await deps.coreHash()
  } catch {
    return undefined
  }
  if (current === undefined || current === launchHash) return undefined
  return (
    `[janus-core-hash] the hook bundle changed mid-run (launch ${launchHash.slice(0, 12)} vs now ` +
    `${current.slice(0, 12)}); restart the session so the hooks and exported assets match`
  )
}

function persistAdvisory(result: PersistResult | undefined): string | undefined {
  if (result === undefined) return undefined
  if (result.status === "error") return `[janus-journal] WARNING: journal persistence failed (${result.error})`
  return undefined
}

/** The read-only `[model-pin-advisory: ...]` line recorded at the admission stamp. */
function modelPinLine(correlation: CorrelationRecord | undefined): string | undefined {
  const message = correlation?.model_pin_advisory
  return message === undefined ? undefined : `[model-pin-advisory: ${message}]`
}

/**
 * Stop-first order: the correlation is already deleted, so the advisory is
 * recomputed from the journalled fresh-launch spec. Config problems here are
 * swallowed — a completed receipt must never become an internal hook error.
 */
async function recomputedModelPinLine(
  deps: ResolvedDeps,
  spec: { readonly role: string; readonly model_chain: ReadonlyArray<string | null>; readonly continued_from?: unknown },
  resumeAgentID: string | undefined,
): Promise<string | undefined> {
  if (resumeAgentID !== undefined || spec.continued_from !== undefined) return undefined
  const recordedModel = spec.model_chain[0]
  if (typeof recordedModel !== "string" || recordedModel.length === 0) return undefined
  try {
    const role = normalizeDispatchRole(spec.role)
    if (role === undefined) return undefined
    const expected = resolveGrokRoleModel(await loadConfig(deps), role)
    const match = matchConfiguredModel(expected, recordedModel)
    if (match.matched) return undefined
    return formatModelPinAdvisoryLine({ role, expected, actual: [recordedModel], reason: match.reason })
  } catch {
    return undefined
  }
}

type RecordedSpec = NonNullable<Awaited<ReturnType<typeof readJobSpec>>["spec"]>

/** The journalled spec for `jobID`; a read error counts as not recorded. */
async function readRecordedSpec(deps: ResolvedDeps, jobID: string, directory: string): Promise<RecordedSpec | undefined> {
  try {
    const read = await readJobSpec(deps.journal, { jobID, directory })
    return read.error === undefined ? read.spec : undefined
  } catch {
    return undefined
  }
}

/**
 * The journal key of a Task completion: a resume's continuation lives under
 * `sha256(tool_use_id)` (never the root `agentId`, which would make a
 * never-admitted resume look recorded), and a fresh launch under its `agentId`.
 */
function completionJobID(
  resumeAgentID: string | undefined,
  toolUseID: string | undefined,
  agentID: string | undefined,
): string | undefined {
  if (resumeAgentID === undefined) return agentID
  return toolUseID === undefined ? undefined : sha256Hex(toolUseID)
}

/**
 * A journalled spec proves this launch's completion only for the same role and,
 * on a resume, only as a continuation of the same root: a foreign continuation
 * under the same key never stands in for it.
 */
function recordsCompletionOf(spec: RecordedSpec, role: string, resumeAgentID: string | undefined): boolean {
  return spec.role === role && (resumeAgentID === undefined || spec.continued_from === resumeAgentID)
}

async function alreadyRecordedReceipt(
  deps: ResolvedDeps,
  input: { readonly jobID: string; readonly projectID: string; readonly spec: RecordedSpec; readonly resumeAgentID: string | undefined },
): Promise<string> {
  const recorded = `[janus-journal] already recorded ${input.spec.role} job ${input.jobID} in journal-grok/${input.projectID}`
  const pinLine = await recomputedModelPinLine(deps, input.spec, input.resumeAgentID)
  return pinLine === undefined ? recorded : `${recorded} ${pinLine}`
}

/**
 * The postToolUse receipt for a completion whose launch record is gone. The
 * journal is the only evidence left, and the key comes from `tool_input` alone.
 */
async function absentCompletionAdvisory(
  deps: ResolvedDeps,
  input: {
    readonly directory: string
    readonly projectID: string
    readonly payload: Payload
    readonly toolInput: Payload
    readonly toolUseID: string | undefined
  },
): Promise<string> {
  const resumeAgentID = text(input.toolInput, "resume")
  const jobID = completionJobID(resumeAgentID, input.toolUseID, extractAgentId(input.payload))
  const spec = jobID === undefined ? undefined : await readRecordedSpec(deps, jobID, input.directory)
  if (jobID !== undefined && spec !== undefined) {
    return alreadyRecordedReceipt(deps, { jobID, projectID: input.projectID, spec, resumeAgentID })
  }
  return (
    "[janus-admission] no recorded job matches this completion and no launch correlation exists — " +
    "DISCARD the unadmitted result; a tool-dead session's reply is not evidence"
  )
}

/**
 * The postToolUse receipt for an unstamped, never-denied correlation. A late
 * `preToolUse(Task)` replay recreates an unstamped record after `subagentStop`
 * already persisted and deleted the admitted one; only an admitted session can
 * reach `journal-grok/`, so a same-role spec under the completion key proves
 * the completion was recorded and the orphan record is purged.
 */
async function replayedCompletionReceipt(
  deps: ResolvedDeps,
  input: {
    readonly activeRoot: string
    readonly directory: string
    readonly projectID: string
    readonly payload: Payload
    readonly toolInput: Payload
    readonly toolUseID: string
    readonly correlation: CorrelationRecord
  },
): Promise<string | undefined> {
  const { correlation } = input
  if (correlation.denied === true || correlation.role === undefined) return undefined
  const resumeAgentID = correlation.resume_agent_id ?? text(input.toolInput, "resume")
  const jobID = completionJobID(resumeAgentID, input.toolUseID, extractAgentId(input.payload))
  const spec = jobID === undefined ? undefined : await readRecordedSpec(deps, jobID, input.directory)
  if (jobID === undefined || spec === undefined || !recordsCompletionOf(spec, correlation.role, resumeAgentID)) {
    return undefined
  }
  await removeCorrelation(input.activeRoot, input.projectID, input.toolUseID)
  return alreadyRecordedReceipt(deps, { jobID, projectID: input.projectID, spec, resumeAgentID })
}

async function handlePostToolUse(ctx: EventContext, deps: ResolvedDeps): Promise<GrokHookOutput> {
  const payload = ctx.payload
  if (payload === undefined) throw new Error("postToolUse payload missing")
  const toolName = text(payload, "tool_name")
  if (toolName !== "Task") return allow()

  const directory = workspaceDirectory(payload)
  const projectID = computeProjectId(directory)
  const activeRoot = resolveGrokActiveRoot(deps.env)
  const toolUseID = text(payload, "tool_use_id")
  const toolInput = object(payload, "tool_input") ?? {}
  const correlation = toolUseID === undefined ? undefined : await readCorrelation(activeRoot, projectID, toolUseID)

  if (correlation?.kind === "foreign") {
    ctx.kind = "foreign"
    return allow()
  }

  const subagentType = correlation?.subagent_type ?? text(toolInput, "subagent_type")
  if (!isJanusType(subagentType) && correlation?.kind !== "janus") return allow()
  ctx.kind = "janus"

  if (correlation === undefined) {
    return allow(await absentCompletionAdvisory(deps, { directory, projectID, payload, toolInput, toolUseID }))
  }
  if (correlation.admitted !== true) {
    const replayed =
      toolUseID === undefined
        ? undefined
        : await replayedCompletionReceipt(deps, { activeRoot, directory, projectID, payload, toolInput, toolUseID, correlation })
    if (replayed !== undefined) return allow(replayed)
    // A tool-dead session can still return plain text: never record its
    // completion, and tell the caller to discard it.
    return allow(
      `[janus-admission] the launch correlation is not admitted${deniedReasonClause(correlation)}; the completion was not recorded — ` +
        "DISCARD the unadmitted result",
    )
  }

  const agentID = extractAgentId(payload)
  const role = correlation.role ?? (subagentType === undefined ? undefined : canonicalRole(subagentType))
  if (agentID === undefined || role === undefined) {
    return allow() // postToolUse cannot block; a missing id is not a guard condition.
  }

  const resumeAgentID = correlation.resume_agent_id ?? text(toolInput, "resume")
  const completion = await persistCompletion({
    deps,
    directory,
    projectID,
    agentID,
    role,
    agentName: subagentType ?? role,
    model: correlation.model ?? text(payload, "model"),
    prompt: correlation.prompt ?? text(toolInput, "prompt") ?? "",
    header: correlation.dispatch,
    resumeAgentID,
    toolUseID,
  })
  const skew = await coreHashSkewAdvisory(correlation, deps)
  // Read-only relay of the admission-time review advisories: never written back.
  const reviewModelAdvisory =
    correlation.review_advisories !== undefined && correlation.review_advisories.length > 0
      ? `[review-model-advisory: ${correlation.review_advisories.join("; ")}]`
      : undefined
  const parts = [
    completion.receipt,
    persistAdvisory(completion.result),
    completion.warning,
    skew,
    reviewModelAdvisory,
    modelPinLine(correlation),
  ].filter((part): part is string => part !== undefined && part.length > 0)
  return allow(parts.length === 0 ? undefined : parts.join(" "))
}

async function handleSubagentStop(ctx: EventContext, deps: ResolvedDeps): Promise<GrokHookOutput> {
  const payload = ctx.payload
  if (payload === undefined) throw new Error("subagentStop payload missing")
  ctx.subagentEvent = true
  const directory = workspaceDirectory(payload)
  const projectID = computeProjectId(directory)
  const activeRoot = resolveGrokActiveRoot(deps.env)

  const subagentID = text(payload, "subagent_id")
  const toolUseID = text(payload, "tool_use_id")
  let correlation = subagentID === undefined ? undefined : await findCorrelationBySubagentId(activeRoot, projectID, subagentID)
  if (correlation === undefined && toolUseID !== undefined) {
    correlation = await readCorrelation(activeRoot, projectID, toolUseID)
  }

  const subagentType = correlation?.subagent_type ?? text(payload, "subagent_type")
  const foreign = subagentType !== undefined && !subagentType.startsWith("janus-")

  let advisory: string | undefined
  let persistAttempted = false
  let persistFailed = false
  if (foreign) {
    ctx.kind = "foreign"
  } else {
    ctx.kind = "janus"
    if (correlation === undefined) {
      // No admitted launch evidence: never persist a completion for it. This is
      // the pin-denied shape — an early pin deny leaves the record without a
      // subagent_id, and this payload carries no tool_use_id to find it by.
      advisory =
        "[janus-admission] no launch correlation matches this session; the completion was not recorded in journal-grok/"
    } else if (correlation.admitted !== true) {
      advisory = `[janus-admission] the launch correlation is not admitted${deniedReasonClause(correlation)}; the completion was not recorded in journal-grok/`
    } else {
      const role = correlation.role
      // `resume` launches omit child_conversation_id; the correlation's resume id is the same agent.
      const agentID = text(payload, "child_conversation_id") ?? correlation.resume_agent_id
      if (role !== undefined && agentID !== undefined) {
        persistAttempted = true
        const completion = await persistCompletion({
          deps,
          directory,
          projectID,
          agentID,
          role,
          agentName: subagentType ?? role,
          model: correlation.model ?? text(payload, "model"),
          prompt: correlation.prompt ?? "",
          header: correlation.dispatch,
          resumeAgentID: correlation.resume_agent_id,
          toolUseID: correlation.tool_use_id ?? toolUseID,
        })
        persistFailed = completion.result?.status === "error"
        // Mirror the postToolUse surface: this stop-path write is the backup for a
        // dropped postToolUse, so its receipt and any persistence warning (plus a
        // mid-run core-hash skew and the admission-time review advisories, relayed
        // read-only from the correlation) must reach the caller rather than disappear.
        const skew = await coreHashSkewAdvisory(correlation, deps)
        const reviewModelAdvisory =
          correlation.review_advisories !== undefined && correlation.review_advisories.length > 0
            ? `[review-model-advisory: ${correlation.review_advisories.join("; ")}]`
            : undefined
        const parts = [
          completion.receipt,
          persistAdvisory(completion.result),
          completion.warning,
          skew,
          reviewModelAdvisory,
          modelPinLine(correlation),
        ].filter((part): part is string => part !== undefined && part.length > 0)
        advisory = parts.length === 0 ? undefined : parts.join(" ")
      } else {
        // No persist was attempted: keep the admitted record so postToolUse can
        // rescue the completion from the Task payload.
        advisory =
          "[janus-journal] WARNING: completion not recorded (" +
          (role === undefined ? "the correlation carries no canonical role" : "the payload carries no child_conversation_id and the correlation carries no resume_agent_id") +
          "); the admitted launch correlation is kept so postToolUse can record it"
      }
    }
  }

  // Deletion: foreign records keep their cleanup semantics; a Janus record is
  // removed only after its admission stamp and a successful persist. An
  // unstamped record is never deleted here (a kind-blind skip would orphan every
  // foreign record); the 24h active sweep reclaims unstamped and kept records.
  const janusDeletable =
    correlation?.kind === "janus" && correlation.admitted === true && persistAttempted && !persistFailed
  for (const record of await listCorrelations(activeRoot, projectID)) {
    if (subagentID === undefined || record.subagent_id !== subagentID) continue
    if (record.kind === "foreign" || janusDeletable) {
      await removeCorrelation(activeRoot, projectID, record.tool_use_id)
    }
  }
  if (correlation !== undefined && (correlation.kind === "foreign" || janusDeletable)) {
    await removeCorrelation(activeRoot, projectID, correlation.tool_use_id)
  }

  try {
    await deps.runSweep({ env: deps.env, now: deps.now })
  } catch {
    // The sweep is bounded housekeeping; a failure never changes the decision.
  }
  return allow(advisory)
}

/* ------------------------------------------------------------------------- *
 * Dispatch + top-level fail-closed catch
 * ------------------------------------------------------------------------- */

async function dispatch(ctx: EventContext, argv: readonly string[], deps: ResolvedDeps): Promise<GrokHookOutput> {
  switch (ctx.event) {
    case "subagentStart":
      return handleSubagentStart(ctx, argv, deps)
    case "preToolUse":
      return handlePreToolUse(ctx, argv, deps)
    case "postToolUse":
      return handlePostToolUse(ctx, deps)
    case "subagentStop":
      return handleSubagentStop(ctx, deps)
    default:
      return deny("unrecognized hook event")
  }
}

function exceptionOutcome(ctx: EventContext, error: unknown): GrokHookOutput {
  const detail = error instanceof Error ? error.message : String(error)
  if (ctx.kind === "foreign") return allow()
  const cleanMainChat =
    ctx.payload !== undefined &&
    ctx.event !== undefined &&
    ctx.kind !== "janus" &&
    !ctx.insideSubagent &&
    !ctx.subagentEvent
  if (cleanMainChat) return allow()
  return deny(
    `internal hook error: ${detail}`,
    "this is a fail-closed fallback; the hook error log under $XDG_STATE_HOME/janus-agent records the detail",
  )
}

/**
 * Classify the Janus identity from the parsed payload BEFORE any fallible
 * dependency (journal construction, state-root resolution, config load) runs.
 * A `Task` launch naming a `janus-*` role is a Janus dispatch even when the
 * environment is broken, so an exception during dependency resolution must
 * deny rather than masquerade as a clean non-Janus main-chat call.
 */
function preclassifyKind(payload: Payload, event: GrokHookEvent): "janus" | undefined {
  if (event === "subagentStart") {
    return isJanusType(text(payload, "subagent_type")) ? "janus" : undefined
  }
  if (event === "preToolUse" || event === "postToolUse") {
    if (text(payload, "tool_name") !== "Task") return undefined
    const input = object(payload, "tool_input")
    return isJanusType(text(input, "subagent_type")) ? "janus" : undefined
  }
  return undefined
}

/**
 * Run one hook event. Every internal failure is caught here (design C6(1)).
 */
export async function runGrokHookEvent(
  payload: unknown,
  argv: readonly string[] = [],
  options: GrokHookRunnerOptions = {},
): Promise<GrokHookOutput> {
  const ctx: EventContext = {
    payload: undefined,
    event: undefined,
    kind: undefined,
    insideSubagent: false,
    subagentEvent: false,
  }
  let deps: ResolvedDeps | undefined
  try {
    if (!isRecord(payload)) throw new Error("hook payload is not a JSON object")
    ctx.payload = payload
    ctx.event = inferEvent(payload, argv)
    if (ctx.event === undefined) {
      throw new Error(
        `unrecognized hook event "${text(payload, "hook_event_name") ?? "missing"}"; expected one of: ${HOOK_EVENTS.join(", ")}`,
      )
    }
    ctx.insideSubagent =
      text(payload, "parent_tool_call_id") !== undefined ||
      (ctx.event === "preToolUse" && text(payload, "tool_name") === "Task" && isNestedTaskPayload(payload))
    ctx.subagentEvent = ctx.event === "subagentStart" || ctx.event === "subagentStop"
    ctx.kind = preclassifyKind(payload, ctx.event)
    deps = resolveDeps(options)
    return await dispatch(ctx, argv, deps)
  } catch (error) {
    let resolved: ResolvedDeps | undefined
    try {
      resolved = deps ?? resolveDeps(options)
      const entry = formatHookErrorEntry({ now: resolved.now, event: ctx.event, error })
      resolved.logError(entry)
    } catch {
      // The error log is best-effort and must never mask the decision.
    }
    // A thrown Janus subagentStart is a deny: mark an unadmitted record so it
    // never poisons a later cold-start parent scan. Best-effort and log-only.
    if (ctx.event === "subagentStart" && ctx.kind === "janus" && ctx.payload !== undefined && !argv.includes("--foreign-only")) {
      try {
        const marking = resolved ?? resolveDeps(options)
        const toolUseID = text(ctx.payload, "tool_call_id") ?? text(ctx.payload, "subagent_id")
        if (toolUseID !== undefined) {
          const projectID = computeProjectId(workspaceDirectory(ctx.payload))
          const activeRoot = resolveGrokActiveRoot(marking.env)
          const existing = await readCorrelation(activeRoot, projectID, toolUseID)
          if (existing !== undefined && existing.admitted !== true && existing.denied !== true) {
            await recordCorrelation({
              activeRoot,
              projectID,
              record: { ...existing, denied: true, denied_reason: extractDenyReason(error) },
            })
          }
        }
      } catch (markError) {
        try {
          const marking = resolved ?? resolveDeps(options)
          marking.logError(formatHookErrorEntry({ now: marking.now, event: ctx.event, error: markError }))
        } catch {
          // Best-effort only.
        }
      }
    }
    return exceptionOutcome(ctx, error)
  }
}

/** The runner's main-entry input: argv, a bounded stdin read, and seams. */
export interface GrokHookEntryInput {
  readonly argv: readonly string[]
  readonly readStdin: () => Promise<string>
  readonly options?: GrokHookRunnerOptions
}

/** The bounded main-entry result (always exit 0: denial is expressed in JSON). */
export interface GrokHookEntryResult {
  readonly output: GrokHookOutput
  readonly exitCode: number
}

/**
 * The bundle entry point: read stdin once (bounded), parse, run.
 *
 * Empty stdin yields a bounded fail-closed result instead of a hang. The
 * `--foreign-only` argv flag is carried through to the subagentStart handler
 * and `--skip-task` to the preToolUse handler.
 */
export async function runGrokHookEntry(input: GrokHookEntryInput): Promise<GrokHookEntryResult> {
  let raw: string
  try {
    raw = await input.readStdin()
  } catch {
    raw = ""
  }
  if (raw.trim().length === 0) {
    return {
      output: deny("empty hook payload on stdin", "the host must pipe the hook event JSON to the runner"),
      exitCode: 0,
    }
  }
  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch (error) {
    return {
      output: deny(
        `unparseable hook payload: ${error instanceof Error ? error.message : String(error)}`,
        "the host must pipe the hook event JSON to the runner",
      ),
      exitCode: 0,
    }
  }
  const output = await runGrokHookEvent(payload, input.argv, input.options)
  return { output, exitCode: 0 }
}

/** A convenience runner object (tests and MS7 call sites). */
export function createGrokHookRunner(options: GrokHookRunnerOptions = {}) {
  return {
    handle: (payload: unknown, argv: readonly string[] = []): Promise<GrokHookOutput> =>
      runGrokHookEvent(payload, argv, options),
    handleStdin: (input: { readonly argv: readonly string[]; readonly readStdin: () => Promise<string> }) =>
      runGrokHookEntry({ ...input, options }),
  }
}

/** Read stdin up to `limit` bytes; a TTY (no pipe) returns immediately. */
export async function readStdinBounded(
  stream: NodeJS.ReadableStream & { readonly isTTY?: boolean },
  limit = 1024 * 1024,
): Promise<string> {
  if (stream.isTTY === true) return ""
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array)
    const remaining = limit - size
    if (remaining <= 0) break
    chunks.push(buffer.subarray(0, remaining))
    size += Math.min(buffer.length, remaining)
    if (size >= limit) break
  }
  return Buffer.concat(chunks).toString("utf8")
}

async function main(): Promise<void> {
  const argv = typeof Bun === "undefined" ? process.argv.slice(2) : Bun.argv.slice(2)
  const entry = await runGrokHookEntry({
    argv,
    readStdin: () => readStdinBounded(process.stdin),
  })
  process.stdout.write(`${JSON.stringify(entry.output)}\n`)
  process.exitCode = entry.exitCode
}

if (import.meta.main) void main()
