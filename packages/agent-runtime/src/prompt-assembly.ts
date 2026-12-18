import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { resolveAsset } from "./asset-paths.ts"
import { loadBakedProtocolCardsForRole } from "./dispatch-protocol.ts"
import { normalizeModelKey } from "./model-identity.ts"

// The prompt key normalizer is owned by `model-identity.ts`; re-exported here
// so existing prompt-assembly importers keep one stable entry point.
export { normalizeModelKey }
import {
  normalizeWriterDocsRoots,
  resolveContextWatermarkConfig,
  resolveCostGuardUsd,
  resolveRoleModel,
  resolveTeamCaps,
  resolveTierRoleCaps,
  type ConfigMode,
  type ConfigTier,
  type JanusPluginConfig,
} from "./plugin-config.ts"
import {
  computeProjectId,
  resolveAuthorStateDir,
  resolveDesignStateDir,
  resolveLedgerStateDir,
  resolveSimpleWorkspaceDir,
  type AgentRoleKey,
} from "./role-specs.ts"

/**
 * Host-neutral owner of the multi-layer prompt composition engine.
 *
 * The engine builds a role's system prompt in the fixed layer order
 * `role asset -> principle fragments -> common-base -> optional common-write ->
 * runtime bindings`, then appends a model-adaptation block only when the host
 * delivers prompts by baking them inline (design.md D5). It carries no host
 * coupling: the only host-shaped token is the default `hostLabel` used to label
 * the injected runtime-bindings header, and a host may name itself differently.
 */

const RUNTIME_BINDINGS_PLACEHOLDER = /<!--\s*RUNTIME-BINDINGS[\s\S]*?-->/

export const COMMON_BASE_ASSET = "principles/common-base.md"

export const COMMON_WRITE_ASSET = "principles/common-write.md"

export const COMMON_WRITE_LEAF_ASSET = "principles/common-write-leaf.md"

export const CODE_ENGINEER_JUNIOR_SCOPE_ASSET = "principles/code-engineer-junior-scope.md"

export const CODE_ENGINEER_SENIOR_SCOPE_ASSET = "principles/code-engineer-senior-scope.md"

export const RESEARCH_LEAF_ASSET = "principles/research-leaf.md"

export const DISPATCH_HUB_ASSET = "principles/dispatch-hub.md"

export const DISPATCH_FRAMING_ASSET = "principles/dispatch-framing.md"

export const DISPATCH_NATIVE_ASSET = "principles/dispatch-native.md"

export const MODE_ROUTING_ASSET = "principles/mode-routing.md"

export const REASONING_FAILURES_ASSET = "principles/reasoning-failures.md"

export const CLAIM_TYPES_ASSET = "principles/claim-types.md"

export const SOURCE_CRITERIA_ASSET = "principles/source-criteria.md"

export const CHANNEL_POLICY_ASSET = "principles/channel-policy.md"

export const ENGINEERING_PRINCIPLES_ASSET = "principles/engineering-principles.md"

export const ARCHITECTURE_PRINCIPLES_ASSET = "principles/architecture-principles.md"

export const MENTAL_MODEL_REVIEW_ASSET = "principles/mental-model-review.md"

export const USER_FACING_STYLE_ASSET = "principles/user-facing-style.md"

/** The registry key that names the host in the runtime-bindings header. */
const DEFAULT_HOST_LABEL = "opencode-adapter"

/**
 * How a host frames dispatch in its hub-role prompts. `"hub"` injects the
 * `janus_dispatch` lifecycle fragment (OpenCode); `"native"` swaps it for the
 * native header/resume fragment a host whose subagent launch is a line-1
 * `[janus-dispatch: ...]` header uses. The de-biased dispatch framing fragment
 * is shared by both.
 */
export type DispatchFramingStyle = "hub" | "native"

/** A host's prompt-capability profile: the fragment selection it needs. */
export interface HostCapabilityProfile {
  readonly dispatchFraming: DispatchFramingStyle
}

/** The default OpenCode profile: the `janus_dispatch` hub fragment set. */
export const OPENCODE_CAPABILITY_PROFILE: HostCapabilityProfile = { dispatchFraming: "hub" }

/**
 * Select a role's fragments for a host capability profile. The hub profile
 * returns the reviewed subscriptions unchanged; the native profile swaps the
 * OpenCode hub fragment for the native dispatch fragment and keeps every other
 * layer (including the shared de-biased framing).
 */
export function selectRoleFragments(
  fragments: readonly string[],
  profile: HostCapabilityProfile = OPENCODE_CAPABILITY_PROFILE,
): readonly string[] {
  if (profile.dispatchFraming === "hub") return fragments
  return fragments.map((fragment) => (fragment === DISPATCH_HUB_ASSET ? DISPATCH_NATIVE_ASSET : fragment))
}

/**
 * Design binding lines: the fixed design state dir and the project id whose
 * directory holds this project's design records.
 */
export interface DesignBinding {
  designStateDir: string
  projectId: string
}

/**
 * Author binding lines: where the author brief lives and which write mode the
 * bundled writer runs in.
 */
export interface AuthorBinding {
  authorStateDir: string
  projectId: string
}

/**
 * Candidate-ledger binding lines: the fixed ledger state dir and the project
 * id whose directory holds this project's open-pool candidate ledgers.
 */
export interface LedgerBinding {
  ledgerStateDir: string
  projectId: string
}

/**
 * Resolve the model-adaptation block for a model, keyed by the model itself
 * and decoupled from both the agent and the provider: the user's global
 * `model_prompts` map wins (keyed by the normalized model key; an explicit ""
 * disables that model's block), else the shipped
 * `assets/model-prompts/<key>.md` block if a file for the model exists, else
 * empty.
 */
export async function resolveModelPrompt(
  pluginConfig: JanusPluginConfig,
  resolvedModel: string,
): Promise<string> {
  const key = normalizeModelKey(resolvedModel)
  const override = pluginConfig.model_prompts?.[key]
  if (override !== undefined) return override
  try {
    return await readFile(resolveAsset(`model-prompts/${key}.md`), "utf8")
  } catch {
    return ""
  }
}

/**
 * Load the shared baseline block injected into every plugin-owned agent
 * prompt. Reads `assets/principles/common-base.md`; a missing asset is a
 * deployment error and propagates.
 */
export async function loadCommonBase(): Promise<string> {
  return readFile(resolveAsset(COMMON_BASE_ASSET), "utf8")
}

/**
 * Load the shared write-discipline block (persistent file-change
 * confirmation). Reads `assets/principles/common-write.md`; read-only roles
 * omit it and write-capable dispatched leaves load `common-write-leaf.md`.
 */
export async function loadCommonWrite(): Promise<string> {
  return readFile(resolveAsset(COMMON_WRITE_ASSET), "utf8")
}

/**
 * Load the concise leaf write-discipline block for dispatched write-capable
 * leaves (`code-engineer-*`, `author-writer-*`). Reads
 * `assets/principles/common-write-leaf.md`.
 */
export async function loadCommonWriteLeaf(): Promise<string> {
  return readFile(resolveAsset(COMMON_WRITE_LEAF_ASSET), "utf8")
}

/**
 * Append one shared principle block to an assembled prompt body. An empty
 * block returns the body unchanged. Used for the common-base and
 * common-write layers in assembly order.
 */
export function injectCommonPrinciples(body: string, block: string): string {
  if (block.trim().length === 0) return body
  return `${body}\n\n${block.trim()}`
}

/**
 * Load a shared principle fragment (a file under `assets/principles/`).
 * A missing or empty fragment is a deployment error and propagates.
 */
async function loadPrincipleFragment(asset: string): Promise<string> {
  const text = (await readFile(resolveAsset(asset), "utf8")).trim()
  if (text.length === 0) throw new Error(`prompt fragment ${asset} is empty`)
  return text
}

/**
 * Inject the runtime bindings block into the role prompt body.
 *
 * If the body contains a `<!-- RUNTIME-BINDINGS ... -->` placeholder
 * comment, it is replaced by the block. Otherwise the block is appended
 * at the end of the body.
 */
export function injectRuntimeBindings(body: string, runtimeBlock: string): string {
  if (RUNTIME_BINDINGS_PLACEHOLDER.test(body)) {
    return body.replace(RUNTIME_BINDINGS_PLACEHOLDER, runtimeBlock)
  }
  return body + "\n\n" + runtimeBlock
}

export interface PromptAssembly {
  assetFile: string
  fragments?: readonly string[]
  /** Shared baseline block; defaults to true. */
  includeCommonBase?: boolean
  /** Persistent file-change gate; defaults to true (`common-write.md`), `"leaf"` loads `common-write-leaf.md`, false omits it for read-only roles. */
  includeCommonWrite?: boolean | "leaf"
  /** Optional statically baked protocol cards (native-host export). */
  bakedProtocolBlock?: string
  runtimeBlock?: string
}

/**
 * Assemble one role prompt in the fixed layer order:
 * role asset -> principle fragments -> common-base -> common-write ->
 * optional baked protocol cards -> runtime bindings. The model-adaptation
 * block is not part of this base assembly; `composeRolePrompt` decides whether
 * and when to bake it inline at the very end.
 *
 * Read-only roles omit only the common-write layer, which they can never act
 * on.
 */
export async function assemblePrompt(options: PromptAssembly): Promise<string> {
  let prompt = await readFile(resolveAsset(options.assetFile), "utf8")
  for (const fragment of options.fragments ?? []) {
    prompt = `${prompt}\n\n${await loadPrincipleFragment(fragment)}`
  }
  if (options.includeCommonBase !== false) {
    prompt = injectCommonPrinciples(prompt, await loadCommonBase())
  }
  if (options.includeCommonWrite === "leaf") {
    prompt = injectCommonPrinciples(prompt, await loadCommonWriteLeaf())
  } else if (options.includeCommonWrite !== false) {
    prompt = injectCommonPrinciples(prompt, await loadCommonWrite())
  }
  if (options.bakedProtocolBlock !== undefined && options.bakedProtocolBlock.trim().length > 0) {
    prompt = `${prompt}\n\n${options.bakedProtocolBlock.trim()}`
  }
  return options.runtimeBlock === undefined
    ? prompt
    : injectRuntimeBindings(prompt, options.runtimeBlock)
}

/** Resolve an installed CLI shim path when `installRoot` is known, else fall back to `bin/<binName>`. */
export function resolveCliBinPath(installRoot: string | undefined, binName: string): string {
  return installRoot !== undefined && installRoot.length > 0
    ? join(installRoot, "bin", binName)
    : `bin/${binName}`
}

/**
 * Shared job-tool discipline line for every dispatching role's runtime
 * bindings. The consultant appends its author-mode writer-session rule.
 */
const DISPATCH_JOB_TOOLS_LINE =
  "- Job tools: `janus_dispatch` (role, prompt; optional `return_handle: true` returns a completed envelope with `job_id`, `session_id`, and the success `text`) uses a soft wait; pending/unknown is not failure. Continue the same job with `janus_dispatch_wait` (job_id, wait_ms?; integer 0..1800000, default 1800000; 0 snapshots). A `pending` envelope may carry `pending_asks` — a descendant session is blocked on a host permission ask; surface it to the user and reply with `janus_permission_reply` (sessionID, requestID, reply `once`/`always`/`reject`, message?) after the user's next message, defaulting to `once` or `reject` (`always` grants only within the current process in V1). Only `janus_dispatch_cancel` (job_id) requests cancellation; cancelling is not confirmed cancellation. `janus_dispatch_continue` (session_id, prompt, role?) sends a new prompt to an existing idle dispatch session from the same caller and workspace; never re-dispatch a pending job and never continue a pending job — wait on it first."

const AUTHOR_WRITER_SESSION_LINE =
  " In doc mode, store the first author-writer dispatch envelope's `session_id` as `writer_session_id` in the brief and use `janus_dispatch_continue` for that document's maintenance edits (one writer session per document, no cross-document reuse); on a lost, foreign, or busy writer session, wait or make a fresh dispatch with the brief and update the stored id."

/** The two single-model seats every split role family carries. */
export type RoleSeat = "junior" | "senior"

const SEAT_LABEL: Readonly<Record<RoleSeat, string>> = {
  junior: "junior",
  senior: "senior",
}

/**
 * The context-watermark policy line shared by the three dispatch controllers
 * (tech-lead, janus, architect): the active thresholds, or the explicit
 * DISABLED state so a controller knows automatic watermark checkpoints are off.
 */
function contextWatermarkLine(pluginConfig: JanusPluginConfig): string {
  const watermark = resolveContextWatermarkConfig(pluginConfig)
  if (!watermark.enabled) {
    return "- Context watermark: DISABLED by configuration — automatic watermark checkpoints are inactive"
  }
  return `- Context watermark: warn at ${watermark.warn_tokens} tokens (a \`[context-watermark: ...]\` return marker); code-engineer hard ceiling at ${watermark.hard_ceiling_tokens} tokens`
}

/**
 * Build the runtime bindings block injected into the simple agent prompt.
 * Reports the memory MCP server, simple's model, the escalation targets, the
 * pre-approved workspace, the memory namespace, and the leaf rule.
 */
export function buildSimpleRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  workspaceDir: string,
  namespace: string,
  hostLabel: string = DEFAULT_HOST_LABEL,
): string {
  const memoryLine = pluginConfig.memory_enabled
    ? "- Memory MCP server name: `janus-memory` (tools: memory_recall, memory_expand, memory_prepare, memory_commit, memory_manage)"
    : "- Memory: DISABLED by configuration (saving and recall are unavailable)"

  const modelLine = `- Simple model: \`${resolveRoleModel(pluginConfig, "simple")}\``

  const consultantLine = `- Consultant: \`${pluginConfig.consultant_agent}\` (\`${resolveRoleModel(pluginConfig, "consultant")}\`) — escalate multi-source evidence, decisions, and documents`
  const architectLine = `- Architect: \`${pluginConfig.architect_agent}\` (\`${resolveRoleModel(pluginConfig, "architect")}\`) — escalate architecture and one-sentence-requirement design work`
  const codeEngineerLine = `- Tech-lead: \`${pluginConfig.tech_lead_agent}\` (\`${resolveRoleModel(pluginConfig, "tech-lead")}\`) — escalate coding and repository work`
  const authorLine = `- Author: \`${pluginConfig.author_agent}\` (\`${resolveRoleModel(pluginConfig, "author")}\`) — escalate durable-document requests`
  const janusLine = `- Janus: \`${pluginConfig.janus_agent}\` (\`${resolveRoleModel(pluginConfig, "janus")}\`) — escalate general questions that need more context`

  const workspaceLine = `- Your writable workspace: \`${workspaceDir}\` — the only location where creating files is pre-approved; every other write asks first`

  const namespaceLine = `- Memory namespace: \`${namespace}\``

  return `## Runtime Bindings (injected by ${hostLabel})\n${memoryLine}\n${modelLine}\n${consultantLine}\n${architectLine}\n${codeEngineerLine}\n${authorLine}\n${janusLine}\n- You are a leaf: do not dispatch another agent; escalate instead.\n${workspaceLine}\n${namespaceLine}`
}

/**
 * The tech-lead's runtime bindings: its own model, the two reviewer seats it
 * dispatches (per-milestone patches and the plan/final gates) and the two coder
 * seats, the dynamic escalation path back to the architect, the design record
 * it plans beside, and the job-tool discipline. No memory namespace and no
 * ledger (coding sessions keep state in plan.md, not consultation memory).
 */
export function buildTechLeadRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  design: DesignBinding,
  hostLabel: string = DEFAULT_HOST_LABEL,
  installRoot?: string,
): string {
  const modelLine = `- Tech-lead model: \`${resolveRoleModel(pluginConfig, "tech-lead")}\``

  const reviewerLines = [
    pluginConfig.code_reviewer_junior_enabled
      ? `- Junior milestone reviewer: \`${pluginConfig.code_reviewer_junior_agent}\` (\`${resolveRoleModel(pluginConfig, "code-reviewer-junior")}\`) — \`protocol: "code_plan_review"\` with \`reviews_job_ids\` for junior milestones' patches`
      : "- Junior milestone reviewer: code-reviewer-junior DISABLED by configuration",
    pluginConfig.code_reviewer_senior_enabled
      ? `- Senior milestone reviewer: \`${pluginConfig.code_reviewer_senior_agent}\` (\`${resolveRoleModel(pluginConfig, "code-reviewer-senior")}\`) — \`protocol: "code_plan_review"\` with \`reviews_job_ids\` for senior milestones' patches and any >120 KB patch`
      : "- Senior milestone reviewer: code-reviewer-senior DISABLED by configuration",
  ]

  const coderLines = [
    pluginConfig.code_engineer_junior_enabled
      ? `- Junior code engineer: \`${pluginConfig.code_engineer_junior_agent}\` (\`${resolveRoleModel(pluginConfig, "code-engineer-junior")}\`) — L1/L2 milestones, mechanical coding, and unit tests`
      : "- Junior code engineer: code-engineer-junior DISABLED by configuration",
    pluginConfig.code_engineer_senior_enabled
      ? `- Senior code engineer: \`${pluginConfig.code_engineer_senior_agent}\` (\`${resolveRoleModel(pluginConfig, "code-engineer-senior")}\`) — L3 core logic and its red-green tests`
      : "- Senior code engineer: code-engineer-senior DISABLED by configuration",
  ]
  const solutionLine = pluginConfig.solution_reviewer_enabled
    ? `- Solution reviewer: \`${pluginConfig.solution_reviewer_agent}\` (\`${resolveRoleModel(pluginConfig, "solution-reviewer")}\`) — \`protocol: "design_premortem"\` for the architect's one-way decisions and \`protocol: "code_plan_review"\` for both \`stage: "plan"\` (before implementation) and \`stage: "final"\` (the integrated diff)`
    : "- Solution reviewer: solution-reviewer DISABLED by configuration"

  const architectLine = `- Escalation path: a one-way deviation from the accepted design.md goes back to the \`architect\` primary entry (user-facing handoff; architect is not dispatchable).`

  const designLine = `- Design record: \`${design.designStateDir}/${design.projectId}\` — read \`design.md\` 100% read-only (\`architect\` is its sole writer) and write \`plan.md\` beside it; the landed \`plan.md\` (all milestones verified, review resolved, final report delivered) deletes without confirmation`
  const milestoneCliLine = `- Milestone controller CLI: \`${resolveCliBinPath(installRoot, "janus-milestone")}\``

  const lines = [
    modelLine,
    ...reviewerLines,
    ...coderLines,
    solutionLine,
    architectLine,
    designLine,
    milestoneCliLine,
    contextWatermarkLine(pluginConfig),
    DISPATCH_JOB_TOOLS_LINE,
  ]
  return `## Runtime Bindings (injected by ${hostLabel})\n${lines.join("\n")}`
}

/**
 * Build the runtime bindings block injected into the janus agent prompt.
 *
 * Janus is the daily-driver primary and does not attach to memory, so its
 * block reports only what it needs to orchestrate: its own model, the
 * dispatchable entries (simple, consultant, tech-lead, the fast-tier
 * code-engineer probe seat) plus the two primary entries the user must
 * switch to (architect, author), the optional
 * read-only design state dir reference for the unattended tech-lead
 * checkpoint relay, and the dispatch job-tool discipline. No memory
 * namespace, no workspace.
 */
export function buildJanusRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  design?: DesignBinding,
  hostLabel: string = DEFAULT_HOST_LABEL,
  installRoot?: string,
): string {
  const modelLine = `- Janus model: \`${resolveRoleModel(pluginConfig, "janus")}\``

  const simpleLine = pluginConfig.simple_enabled
    ? `- \`simple\` (agent \`${pluginConfig.simple_agent}\`, \`${resolveRoleModel(pluginConfig, "simple")}\`) — low-risk facts, concepts, simple how-to; dispatch via \`janus_dispatch\` (role="simple")`
    : "- Economical entry: simple DISABLED by configuration"
  const consultantLine = `- \`consultant\` (agent \`${pluginConfig.consultant_agent}\`, \`${resolveRoleModel(pluginConfig, "consultant")}\`) — evidence-graded research, decisions, guides; dispatch via \`janus_dispatch\` (role="consultant")`
  const codeEngineerLine = pluginConfig.tech_lead_enabled
    ? `- \`tech-lead\` (agent \`${pluginConfig.tech_lead_agent}\`, \`${resolveRoleModel(pluginConfig, "tech-lead")}\`) — bugs, features, refactors, tests, repo work; dispatch via \`janus_dispatch\` (role="tech-lead")`
    : "- Coding entry: tech-lead DISABLED by configuration"
  const codeProbeLine = pluginConfig.code_engineer_junior_enabled
    ? `- \`code-engineer-junior\` (agent \`${pluginConfig.code_engineer_junior_agent}\`, \`${resolveRoleModel(pluginConfig, "code-engineer-junior")}\`) — zero-persistent-change probes and executable spot-checks; dispatch via \`janus_dispatch\` (role="code-engineer-junior")`
    : "- Probe seat: code-engineer-junior DISABLED by configuration"
  const architectLine = pluginConfig.architect_enabled
    ? `- \`architect\` (agent \`${pluginConfig.architect_agent}\`, \`${resolveRoleModel(pluginConfig, "architect")}\`) — architecture and system design from a one-sentence requirement; a primary entry the user selects (not dispatchable)`
    : "- Architecture entry: architect DISABLED by configuration"
  const authorLine = pluginConfig.author_enabled
    ? `- \`author\` (agent \`${pluginConfig.author_agent}\`, \`${resolveRoleModel(pluginConfig, "author")}\`) — tutorials, courses, architecture write-ups, durable documents; dispatch via \`janus_dispatch\` (role="author") or let the user switch to the entry directly`
    : "- Documentation entry: author DISABLED by configuration"

  const dispatchLine = DISPATCH_JOB_TOOLS_LINE
  const milestoneCliLine = `- Milestone controller CLI: \`${resolveCliBinPath(installRoot, "janus-milestone")}\``

  const lines = [
    `## Runtime Bindings (injected by ${hostLabel})`,
    modelLine,
    simpleLine,
    consultantLine,
    codeEngineerLine,
    codeProbeLine,
    architectLine,
    authorLine,
    ...(design === undefined
      ? []
      : [
          `- Design state dir: \`${design.designStateDir}/${design.projectId}\` — read-only reference for checking \`plan.md\` on a \`tech-lead\` checkpoint relay; never edit \`design.md\` or \`plan.md\``,
        ]),
    milestoneCliLine,
    contextWatermarkLine(pluginConfig),
    dispatchLine,
  ]
  return lines.join("\n")
}

/**
 * Build the runtime bindings block that the adapter injects into the
 * consultant agent prompt.
 *
 * The consultant is the consultation-team entry only: it reports the memory
 * MCP server (or DISABLED), its own model, its four team specialists, the
 * simple leaf, the fast-tier code-engineer probe seat for zero-persistent-change
 * runs, the dispatch job-tool discipline, the research caps, and the
 * memory namespace. It has no author, writer, or design binding; its
 * business-state directory is the project-scoped candidate-ledger dir
 * (reported by the optional `ledger` binding).
 */
export function buildConsultantRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  namespace: string,
  ledger?: LedgerBinding,
  hostLabel: string = DEFAULT_HOST_LABEL,
): string {
  const memoryLine = pluginConfig.memory_enabled
    ? "- Memory MCP server name: `janus-memory` (tools: memory_recall, memory_expand, memory_prepare, memory_commit, memory_manage)"
    : "- Memory: DISABLED by configuration (saving and recall are unavailable)"

  const consultantModelLine = `- Consultant model: \`${resolveRoleModel(pluginConfig, "consultant")}\``

  const roleParts = [
    pluginConfig.common_explorer_enabled
      ? `common-explorer \`${pluginConfig.common_explorer_agent}\` (${resolveRoleModel(pluginConfig, "common-explorer")})`
      : "common-explorer DISABLED by configuration",
    pluginConfig.consultant_analyst_enabled
      ? `consultant-analyst \`${pluginConfig.consultant_analyst_agent}\` (${resolveRoleModel(pluginConfig, "consultant-analyst")})`
      : "consultant-analyst DISABLED by configuration",
    pluginConfig.consultant_critic_enabled
      ? `consultant-critic \`${pluginConfig.consultant_critic_agent}\` (${resolveRoleModel(pluginConfig, "consultant-critic")})`
      : "consultant-critic DISABLED by configuration",
    pluginConfig.consultant_auditor_enabled
      ? `consultant-auditor \`${pluginConfig.consultant_auditor_agent}\` (${resolveRoleModel(pluginConfig, "consultant-auditor")})`
      : "consultant-auditor DISABLED by configuration",
  ]
  const teamLine = `- Team subagents: ${roleParts.join(", ")}`

  const simpleLine = pluginConfig.simple_enabled
    ? `- Economical leaf: \`${pluginConfig.simple_agent}\` (\`${resolveRoleModel(pluginConfig, "simple")}\`) for bounded quick-answer tasks`
    : "- Economical leaf: simple DISABLED by configuration"

  const codeProbeLine = pluginConfig.code_engineer_junior_enabled
    ? `- Executable probe: code-engineer-junior \`${pluginConfig.code_engineer_junior_agent}\` (\`${resolveRoleModel(pluginConfig, "code-engineer-junior")}\`) for one-off runs that leave no persistent file change`
    : "- Executable probe: code-engineer-junior DISABLED by configuration"

  const caps = resolveTeamCaps(pluginConfig)
  const tiers = resolveTierRoleCaps(pluginConfig)
  const costGuard = resolveCostGuardUsd(pluginConfig)

  const capsLine = `- Team maximums (not targets): round_cap=${caps.round_cap}, explorer<=${caps.explorer_cap}, critic_searches<=${caps.critic_search_cap} per round`
  const tierMatrixLine = `- Tier role maximums (not a required roster): fast(e${tiers.fast.common_explorer},a${tiers.fast.consultant_analyst},c${tiers.fast.consultant_critic},au${tiers.fast.consultant_auditor}) standard(e${tiers.standard.common_explorer},a${tiers.standard.consultant_analyst},c${tiers.standard.consultant_critic},au${tiers.standard.consultant_auditor}) deep(e${tiers.deep.common_explorer},a${tiers.deep.consultant_analyst},c${tiers.deep.consultant_critic},au${tiers.deep.consultant_auditor})`
  const costLine = `- Cost guard: ~$${costGuard} per provider (advisory, converge when approaching)`

  const namespaceLine = `- Memory namespace: \`${namespace}\``
  const dispatchLine = DISPATCH_JOB_TOOLS_LINE

  const lines = [
    `## Runtime Bindings (injected by ${hostLabel})`,
    memoryLine,
    consultantModelLine,
    teamLine,
    simpleLine,
    codeProbeLine,
    ...(ledger === undefined
      ? []
      : [
          `- Candidate ledger dir: \`${ledger.ledgerStateDir}/${ledger.projectId}\` — in direct mode this binding pre-confirms writes to \`${ledger.ledgerStateDir}/${ledger.projectId}/<consultation_id>.md\` (create or same-consultation_id overwrite only, never delete); the specific rule beats the general confirmation gate`,
        ]),
    dispatchLine,
    capsLine,
    tierMatrixLine,
    costLine,
    namespaceLine,
  ]
  return lines.join("\n")
}

/**
 * Build the runtime bindings block injected into a code-engineer seat prompt:
 * the seat identity, its single model, and the leaf rule.
 */
export function buildCodeEngineerRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  seat: RoleSeat,
  hostLabel: string = DEFAULT_HOST_LABEL,
  designStateDir: string = resolveDesignStateDir(),
): string {
  const role = seat === "junior" ? "code-engineer-junior" : "code-engineer-senior"
  const scope =
    seat === "junior"
      ? "L1/L2 spec-complete modules, CRUD/schema/glue code, unit tests from a scenario checklist, batch mechanical coding, and one-off probes"
      : "L3 high-risk core logic — concurrency, idempotency, replay, transaction boundaries, auth, money, data deletion or migration, encryption — and its red-green failing-test proofs"
  const lines = [
    `- Seat: \`${role}\` (${SEAT_LABEL[seat]} Code Engineer) — ${scope}`,
    `- Model: \`${resolveRoleModel(pluginConfig, role)}\` — this seat runs one model; a dispatch \`tier\` only routes an override`,
    `- Design state dir (read-only \`design.md\` / \`plan.md\`): \`${designStateDir}\` — read only the \`design.md\` or \`plan.md\` path the dispatch names; never edit files here and never glob the directory`,
    "- You are a leaf: do not dispatch another agent; report up instead.",
  ]
  return `## Runtime Bindings (injected by ${hostLabel})\n${lines.join("\n")}`
}

/**
 * Build the runtime bindings block injected into a code-reviewer seat prompt:
 * the seat identity, its single model, the design state dir read reference,
 * and the leaf rule.
 */
export function buildCodeReviewerRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  seat: RoleSeat,
  designStateDir: string = resolveDesignStateDir(),
  hostLabel: string = DEFAULT_HOST_LABEL,
): string {
  const role = seat === "junior" ? "code-reviewer-junior" : "code-reviewer-senior"
  const lines = [
    `- Seat: \`${role}\` (${SEAT_LABEL[seat]} Code Reviewer)`,
    `- Model: \`${resolveRoleModel(pluginConfig, role)}\` — this seat runs one model`,
    `- Design state dir (read-only reference): \`${designStateDir}\` — design records live here; read only the design.md path the dispatch names, never glob the directory`,
    "- You are a leaf: no edits, no bash, no dispatch, no memory tools",
  ]
  return `## Runtime Bindings (injected by ${hostLabel})\n${lines.join("\n")}`
}

/**
 * Build the runtime bindings block injected into an author-writer seat prompt:
 * the seat identity, its single model, write mode (`scoped` with roots,
 * `read-only` without), the writable roots, the author state dir to read
 * briefs from, the targeted search budget, and the leaf rule (no bash, no
 * dispatch, no memory).
 */
export function buildAuthorWriterRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  seat: RoleSeat,
  authorStateDir: string,
  hostLabel: string = DEFAULT_HOST_LABEL,
): string {
  const role = seat === "junior" ? "author-writer-junior" : "author-writer-senior"
  const roots = normalizeWriterDocsRoots(pluginConfig.writer_docs_roots)

  const modelLine = `- Seat: \`${role}\` (${SEAT_LABEL[seat]} Author-Writer) — model \`${resolveRoleModel(pluginConfig, role)}\`; this seat runs one model`

  const modeLine =
    roots.length > 0
      ? "- Write mode: `scoped` — write only exact approved document files under the writable roots (when a task packet sets `writeMode: \"read-only\"` for an approved path outside the roots, make no file writes and return the prose or patch for the author to publish)"
      : "- Write mode: `read-only` — no file writes; return the full prose or a patch; the author publishes it"

  const rootsLine =
    roots.length > 0
      ? `- Writable roots (\`writer_docs_roots\`): ${roots.map((root) => `\`${root}\``).join(", ")} — only approved document files under these roots; never source, config, or AGENTS files`
      : "- Writable roots (`writer_docs_roots`): none — the roots array is empty, so the writer is read-only and the author publishes"

  const authorLine = `- Author state dir: \`${authorStateDir}\` — read the brief at the supplied path; never write the brief, the manifest, or memory`

  const searchLine =
    "- Search budget: about 10 targeted web lookups per section — log every lookup in the source ledger; broad or contested research goes back to the author as a researchRequest"

  const leafLine =
    "- You are a leaf: no bash, no dispatch, no memory tools; never dispatch common-explorer"

  return `## Runtime Bindings (injected by ${hostLabel})\n${modelLine}\n${modeLine}\n${rootsLine}\n${authorLine}\n${searchLine}\n${leafLine}`
}

/**
 * Build the runtime bindings block injected into an author-reviewer seat prompt:
 * the seat identity, its single model, the read-only state-dir references that
 * pre-position the input paths a dispatch must supply, and the leaf rule.
 */
export function buildAuthorReviewerRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  seat: RoleSeat,
  authorStateDir: string = resolveAuthorStateDir(),
  designStateDir: string = resolveDesignStateDir(),
  hostLabel: string = DEFAULT_HOST_LABEL,
): string {
  const role = seat === "junior" ? "author-reviewer-junior" : "author-reviewer-senior"
  const modelLine = `- Seat: \`${role}\` (${SEAT_LABEL[seat]} Author-Reviewer) — model \`${resolveRoleModel(pluginConfig, role)}\`; this seat runs one model`
  const authorLine = `- Author state dir (read-only reference): \`${authorStateDir}\` — document briefs live here; read only the exact brief path the dispatch supplies, never glob the directory`
  const designLine = `- Design state dir (read-only reference): \`${designStateDir}\` — design records live here; read only the design.md path the dispatch names, never glob the directory`
  const leafLine = "- You are a leaf: no edits, no bash, no dispatch, no memory tools"
  return `## Runtime Bindings (injected by ${hostLabel})\n${modelLine}\n${authorLine}\n${designLine}\n${leafLine}`
}

/**
 * Build the runtime bindings block injected into the architect prompt: the
 * memory MCP server, its own model, the shared research floor and reviewers it
 * may dispatch, the code-engineer implementation handoff for an accepted
 * design.md, the fast-tier code-engineer probe seat for zero-persistent-change
 * verification, the design-record directory it alone writes, the tier caps,
 * the dispatch job-tool discipline, and the memory namespace.
 */
export function buildArchitectRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  namespace: string,
  design: DesignBinding,
  hostLabel: string = DEFAULT_HOST_LABEL,
  installRoot?: string,
): string {
  const memoryLine = pluginConfig.memory_enabled
    ? "- Memory MCP server name: `janus-memory` (tools: memory_recall, memory_expand, memory_prepare, memory_commit, memory_manage)"
    : "- Memory: DISABLED by configuration (saving and recall are unavailable)"

  const modelLine = `- Architect model: \`${resolveRoleModel(pluginConfig, "architect")}\``

  const roleParts = [
    pluginConfig.common_explorer_enabled
      ? `common-explorer \`${pluginConfig.common_explorer_agent}\` (${resolveRoleModel(pluginConfig, "common-explorer")})`
      : "common-explorer DISABLED by configuration",
    pluginConfig.solution_reviewer_enabled
      ? `solution-reviewer \`${pluginConfig.solution_reviewer_agent}\` (${resolveRoleModel(pluginConfig, "solution-reviewer")}) with \`protocol: "design_premortem"\``
      : "solution-reviewer DISABLED by configuration",
    pluginConfig.consultant_analyst_enabled
      ? `consultant-analyst \`${pluginConfig.consultant_analyst_agent}\` (${resolveRoleModel(pluginConfig, "consultant-analyst")})`
      : "consultant-analyst DISABLED by configuration",
    pluginConfig.consultant_auditor_enabled
      ? `consultant-auditor \`${pluginConfig.consultant_auditor_agent}\` (${resolveRoleModel(pluginConfig, "consultant-auditor")})`
      : "consultant-auditor DISABLED by configuration",
  ]
  const teamLine = `- Design team: ${roleParts.join(", ")}`

  const codeEngineerLine = pluginConfig.tech_lead_enabled
    ? `- Implementation handoff: \`tech-lead\` (\`${pluginConfig.tech_lead_agent}\`, \`${resolveRoleModel(pluginConfig, "tech-lead")}\`) — dispatch an accepted design.md into a clean sub-session (\`return_handle: true\`) and continue that same session when a decision returns`
    : "- Implementation handoff: tech-lead DISABLED by configuration"

  const authorLine = pluginConfig.author_enabled
    ? `- Documentation handoff: \`author\` (\`${pluginConfig.author_agent}\`, \`${resolveRoleModel(pluginConfig, "author")}\`) — dispatch substantial documentation (\`janus_dispatch\` with \`role: "author"\`, \`return_handle: true\`) and continue that session; the user may also switch to the entry directly`
    : "- Documentation handoff: author DISABLED by configuration"

  const codeProbeLine = pluginConfig.code_engineer_junior_enabled
    ? `- Design probe seat: code-engineer-junior \`${pluginConfig.code_engineer_junior_agent}\` (\`${resolveRoleModel(pluginConfig, "code-engineer-junior")}\`) — confirm a design claim by dispatching a probe session that leaves no persistent change`
    : "- Design probe seat: code-engineer-junior DISABLED by configuration"

  const simpleLine = pluginConfig.simple_enabled
    ? `- Economical leaf: \`${pluginConfig.simple_agent}\` (\`${resolveRoleModel(pluginConfig, "simple")}\`) for bounded quick-answer tasks`
    : "- Economical leaf: simple DISABLED by configuration"

  const designLine = `- Design state dir: \`${design.designStateDir}\`; project id: \`${design.projectId}\` — designs live at \`${design.designStateDir}/${design.projectId}/<designId>/design.md\`; you are the sole author of the record; the tech-lead reads it read-only and writes only \`plan.md\` beside it`
  const milestoneCliLine = `- Milestone controller CLI: \`${resolveCliBinPath(installRoot, "janus-milestone")}\``

  const caps = resolveTeamCaps(pluginConfig)
  const tiers = resolveTierRoleCaps(pluginConfig)
  const capsLine = `- Team maximums (not targets): round_cap=${caps.round_cap}, explorer<=${caps.explorer_cap}, critic_searches<=${caps.critic_search_cap} per round`
  const tierMatrixLine = `- Tier role maximums (not a required roster): fast(e${tiers.fast.common_explorer},a${tiers.fast.consultant_analyst},ac${tiers.fast.code_reviewer},au${tiers.fast.consultant_auditor}) standard(e${tiers.standard.common_explorer},a${tiers.standard.consultant_analyst},ac${tiers.standard.code_reviewer},au${tiers.standard.consultant_auditor}) deep(e${tiers.deep.common_explorer},a${tiers.deep.consultant_analyst},ac${tiers.deep.code_reviewer},au${tiers.deep.consultant_auditor})`

  const lines = [
    `## Runtime Bindings (injected by ${hostLabel})`,
    memoryLine,
    modelLine,
    teamLine,
    codeEngineerLine,
    authorLine,
    codeProbeLine,
    simpleLine,
    designLine,
    milestoneCliLine,
    capsLine,
    tierMatrixLine,
    contextWatermarkLine(pluginConfig),
    DISPATCH_JOB_TOOLS_LINE,
    `- Memory namespace: \`${namespace}\``,
  ]
  return lines.join("\n")
}

/**
 * Build the runtime bindings block injected into the author prompt: its own
 * model, the documentation team it may dispatch, the writer write mode and
 * brief location, the read-only design-record reference, the job-tool
 * discipline, and the memory namespace.
 */
export function buildAuthorRuntimeBindings(
  pluginConfig: JanusPluginConfig,
  namespace: string,
  author: AuthorBinding,
  design: DesignBinding,
  hostLabel: string = DEFAULT_HOST_LABEL,
): string {
  const memoryLine = pluginConfig.memory_enabled
    ? "- Memory MCP server name: `janus-memory` (tools: memory_recall, memory_expand, memory_prepare, memory_commit, memory_manage)"
    : "- Memory: DISABLED by configuration (saving and recall are unavailable)"

  const modelLine = `- Author model: \`${resolveRoleModel(pluginConfig, "author")}\``

  const writerLine =
    pluginConfig.writer_delegate_agent !== undefined
      ? `- Prose executor: delegated to \`${pluginConfig.writer_delegate_agent}\` (both writer seats route here)`
      : `- Prose executors: ${[
          pluginConfig.author_writer_junior_enabled
            ? `author-writer-junior \`${pluginConfig.author_writer_junior_agent}\` (\`${resolveRoleModel(pluginConfig, "author-writer-junior")}\`, D0/D1 maintenance)`
            : "author-writer-junior DISABLED by configuration",
          pluginConfig.author_writer_senior_enabled
            ? `author-writer-senior \`${pluginConfig.author_writer_senior_agent}\` (\`${resolveRoleModel(pluginConfig, "author-writer-senior")}\`, D2/D3)`
            : "author-writer-senior DISABLED by configuration",
        ].join(" and ")} — the sole authors of reader-facing prose`

  const roleParts = [
    pluginConfig.common_explorer_enabled
      ? `common-explorer \`${pluginConfig.common_explorer_agent}\` (${resolveRoleModel(pluginConfig, "common-explorer")})`
      : "common-explorer DISABLED by configuration",
    pluginConfig.code_engineer_junior_enabled
      ? `code-engineer-junior \`${pluginConfig.code_engineer_junior_agent}\` (${resolveRoleModel(pluginConfig, "code-engineer-junior")}) for executable verification`
      : "code-engineer-junior DISABLED by configuration",
    pluginConfig.consultant_critic_enabled
      ? `consultant-critic \`${pluginConfig.consultant_critic_agent}\` (${resolveRoleModel(pluginConfig, "consultant-critic")}) with \`protocol: "counter_evidence"\``
      : "consultant-critic DISABLED by configuration",
    pluginConfig.author_reviewer_junior_enabled
      ? `author-reviewer-junior \`${pluginConfig.author_reviewer_junior_agent}\` (${resolveRoleModel(pluginConfig, "author-reviewer-junior")}) for the \`reader\` cold-read stage`
      : "author-reviewer-junior DISABLED by configuration",
    pluginConfig.author_reviewer_senior_enabled
      ? `author-reviewer-senior \`${pluginConfig.author_reviewer_senior_agent}\` (${resolveRoleModel(pluginConfig, "author-reviewer-senior")}) for independent staged document review`
      : "author-reviewer-senior DISABLED by configuration",
  ]
  const teamLine = `- Documentation team: ${roleParts.join(", ")}`

  const writerRoots = normalizeWriterDocsRoots(pluginConfig.writer_docs_roots)
  const writerModeLine =
    writerRoots.length > 0
      ? `- Writer write mode: \`scoped\` — author-writer is the sole author of reader-facing prose and the sole writer of approved document files under ${writerRoots.map((root) => `\`${root}\``).join(", ")} (\`writer_docs_roots\`); you do not edit those roots in scoped mode`
      : "- Writer write mode: `read-only` (`writer_docs_roots` is empty) — author-writer returns prose or patches; you apply and publish the returned text as the disclosed publisher"

  const authorLine = `- Author state dir: \`${author.authorStateDir}\`; project id: \`${author.projectId}\` — create and update the author brief at \`${author.authorStateDir}/${author.projectId}/<docId>/brief.md\`; author-writer reads it and never writes it`

  const designLine = `- Design state dir: \`${design.designStateDir}\`; project id: \`${design.projectId}\` — read-only reference for architecture documents; the architect owns writes`

  const lines = [
    `## Runtime Bindings (injected by ${hostLabel})`,
    memoryLine,
    modelLine,
    writerLine,
    teamLine,
    writerModeLine,
    authorLine,
    designLine,
    DISPATCH_JOB_TOOLS_LINE + AUTHOR_WRITER_SESSION_LINE,
    `- Memory namespace: \`${namespace}\``,
  ]
  return lines.join("\n")
}

/**
 * How a host delivers the per-serving-model adaptation block (design.md D5).
 *
 * - `"dynamic-hook"` (default): the host injects the block per request from its
 *   own session hook, so the assembled prompt keeps the
 *   `<!-- MODEL-PROMPT ... -->` marker inert and no block is baked here.
 * - `"inline-baked"`: the host has no per-turn hook and receives the block baked
 *   into the system prompt, but only when the target model is explicitly pinned.
 */
export type ModelPromptDeliveryMode = "dynamic-hook" | "inline-baked"

export interface ComposeRolePromptInput {
  readonly role: AgentRoleKey
  readonly pluginConfig: JanusPluginConfig
  readonly namespace: string
  readonly directory: string
  readonly env?: NodeJS.ProcessEnv
  readonly hostLabel?: string // defaults to "opencode-adapter"
  /** Installed plugin prefix used to bind absolute CLI shim paths (`bin/janus-milestone`, `bin/janus-context`). */
  readonly installRoot?: string
  /**
   * Host prompt-capability profile driving fragment selection. Defaults to the
   * OpenCode hub profile; a native host supplies the native profile to swap the
   * dispatch-lifecycle fragment and statically bake role protocol cards once.
   */
  readonly capabilityProfile?: HostCapabilityProfile
  readonly modelPromptDelivery?: ModelPromptDeliveryMode // defaults to "dynamic-hook"
  readonly pinModelInStaticExport?: boolean // required when inline-baked without servingModelOverride
  readonly mode?: ConfigMode
  readonly tier?: ConfigTier
  readonly servingModelOverride?: string
}

type RuntimeBindingContext = {
  pluginConfig: JanusPluginConfig
  namespace: string
  directory: string
  env: NodeJS.ProcessEnv
  hostLabel: string
  installRoot?: string
}

export interface RolePromptSpec {
  assetFile: string
  fragments: readonly string[]
  includeCommonWrite?: boolean | "leaf"
  runtimeBlock?: (context: RuntimeBindingContext) => string
}

function designBinding(context: RuntimeBindingContext): DesignBinding {
  return {
    designStateDir: resolveDesignStateDir(context.env),
    projectId: computeProjectId(context.directory),
  }
}

function authorBinding(context: RuntimeBindingContext): AuthorBinding {
  return {
    authorStateDir: resolveAuthorStateDir(context.env),
    projectId: computeProjectId(context.directory),
  }
}

function ledgerBinding(context: RuntimeBindingContext): LedgerBinding {
  return {
    ledgerStateDir: resolveLedgerStateDir(context.env),
    projectId: computeProjectId(context.directory),
  }
}

/**
 * Per-role assembly spec: the asset, principle fragments, common-write gate,
 * and runtime-bindings builder that reproduce each role's reviewed prompt.
 * Exported read-only so tests can assert the exact per-role fragment
 * subscriptions behind the reviewed goldens.
 */
export const ROLE_PROMPT_SPECS: Record<AgentRoleKey, RolePromptSpec> = {
  janus: {
    assetFile: "agents/janus.md",
    fragments: [DISPATCH_HUB_ASSET, DISPATCH_FRAMING_ASSET, MODE_ROUTING_ASSET, USER_FACING_STYLE_ASSET],
    runtimeBlock: (context) =>
      buildJanusRuntimeBindings(
        context.pluginConfig,
        designBinding(context),
        context.hostLabel,
        context.installRoot,
      ),
  },
  simple: {
    assetFile: "agents/simple.md",
    fragments: [USER_FACING_STYLE_ASSET],
    runtimeBlock: (context) =>
      buildSimpleRuntimeBindings(
        context.pluginConfig,
        resolveSimpleWorkspaceDir(context.pluginConfig, context.env),
        context.namespace,
        context.hostLabel,
      ),
  },
  consultant: {
    assetFile: "agents/consultant.md",
    fragments: [DISPATCH_HUB_ASSET, DISPATCH_FRAMING_ASSET, MODE_ROUTING_ASSET, CHANNEL_POLICY_ASSET, USER_FACING_STYLE_ASSET],
    runtimeBlock: (context) =>
      buildConsultantRuntimeBindings(
        context.pluginConfig,
        context.namespace,
        ledgerBinding(context),
        context.hostLabel,
      ),
  },
  architect: {
    assetFile: "agents/architect.md",
    fragments: [
      DISPATCH_HUB_ASSET,
      DISPATCH_FRAMING_ASSET,
      ARCHITECTURE_PRINCIPLES_ASSET,
      MENTAL_MODEL_REVIEW_ASSET,
      ENGINEERING_PRINCIPLES_ASSET,
      USER_FACING_STYLE_ASSET,
    ],
    runtimeBlock: (context) =>
      buildArchitectRuntimeBindings(
        context.pluginConfig,
        context.namespace,
        designBinding(context),
        context.hostLabel,
        context.installRoot,
      ),
  },
  "tech-lead": {
    assetFile: "agents/tech-lead.md",
    fragments: [
      DISPATCH_HUB_ASSET,
      DISPATCH_FRAMING_ASSET,
      ARCHITECTURE_PRINCIPLES_ASSET,
      MENTAL_MODEL_REVIEW_ASSET,
      ENGINEERING_PRINCIPLES_ASSET,
      USER_FACING_STYLE_ASSET,
    ],
    runtimeBlock: (context) =>
      buildTechLeadRuntimeBindings(
        context.pluginConfig,
        designBinding(context),
        context.hostLabel,
        context.installRoot,
      ),
  },
  "code-engineer-junior": {
    assetFile: "agents/code-engineer.md",
    fragments: [CODE_ENGINEER_JUNIOR_SCOPE_ASSET, ENGINEERING_PRINCIPLES_ASSET],
    includeCommonWrite: "leaf",
    runtimeBlock: (context) =>
      buildCodeEngineerRuntimeBindings(
        context.pluginConfig,
        "junior",
        context.hostLabel,
        resolveDesignStateDir(context.env),
      ),
  },
  "code-engineer-senior": {
    assetFile: "agents/code-engineer.md",
    fragments: [CODE_ENGINEER_SENIOR_SCOPE_ASSET, ENGINEERING_PRINCIPLES_ASSET],
    includeCommonWrite: "leaf",
    runtimeBlock: (context) =>
      buildCodeEngineerRuntimeBindings(
        context.pluginConfig,
        "senior",
        context.hostLabel,
        resolveDesignStateDir(context.env),
      ),
  },
  author: {
    assetFile: "agents/author.md",
    fragments: [DISPATCH_HUB_ASSET, DISPATCH_FRAMING_ASSET, CHANNEL_POLICY_ASSET, USER_FACING_STYLE_ASSET],
    runtimeBlock: (context) =>
      buildAuthorRuntimeBindings(
        context.pluginConfig,
        context.namespace,
        authorBinding(context),
        designBinding(context),
        context.hostLabel,
      ),
  },
  "author-writer-junior": {
    assetFile: "agents/author-writer.md",
    fragments: [USER_FACING_STYLE_ASSET],
    includeCommonWrite: "leaf",
    runtimeBlock: (context) =>
      buildAuthorWriterRuntimeBindings(
        context.pluginConfig,
        "junior",
        resolveAuthorStateDir(context.env),
        context.hostLabel,
      ),
  },
  "author-writer-senior": {
    assetFile: "agents/author-writer.md",
    fragments: [USER_FACING_STYLE_ASSET],
    includeCommonWrite: "leaf",
    runtimeBlock: (context) =>
      buildAuthorWriterRuntimeBindings(
        context.pluginConfig,
        "senior",
        resolveAuthorStateDir(context.env),
        context.hostLabel,
      ),
  },
  "author-reviewer-junior": {
    assetFile: "agents/author-reviewer.md",
    fragments: [RESEARCH_LEAF_ASSET, USER_FACING_STYLE_ASSET],
    includeCommonWrite: false,
    runtimeBlock: (context) =>
      buildAuthorReviewerRuntimeBindings(
        context.pluginConfig,
        "junior",
        resolveAuthorStateDir(context.env),
        resolveDesignStateDir(context.env),
        context.hostLabel,
      ),
  },
  "author-reviewer-senior": {
    assetFile: "agents/author-reviewer.md",
    fragments: [RESEARCH_LEAF_ASSET, USER_FACING_STYLE_ASSET],
    includeCommonWrite: false,
    runtimeBlock: (context) =>
      buildAuthorReviewerRuntimeBindings(
        context.pluginConfig,
        "senior",
        resolveAuthorStateDir(context.env),
        resolveDesignStateDir(context.env),
        context.hostLabel,
      ),
  },
  "common-explorer": {
    assetFile: "agents/common-explorer.md",
    fragments: [RESEARCH_LEAF_ASSET, SOURCE_CRITERIA_ASSET],
    includeCommonWrite: false,
  },
  "consultant-analyst": {
    assetFile: "agents/consultant-analyst.md",
    fragments: [RESEARCH_LEAF_ASSET, REASONING_FAILURES_ASSET, CLAIM_TYPES_ASSET],
    includeCommonWrite: false,
  },
  "consultant-critic": {
    assetFile: "agents/consultant-critic.md",
    fragments: [RESEARCH_LEAF_ASSET, REASONING_FAILURES_ASSET, SOURCE_CRITERIA_ASSET],
    includeCommonWrite: false,
  },
  "consultant-auditor": {
    assetFile: "agents/consultant-auditor.md",
    fragments: [RESEARCH_LEAF_ASSET],
    includeCommonWrite: false,
  },
  "solution-reviewer": {
    assetFile: "agents/solution-reviewer.md",
    fragments: [RESEARCH_LEAF_ASSET, ARCHITECTURE_PRINCIPLES_ASSET, ENGINEERING_PRINCIPLES_ASSET],
    includeCommonWrite: false,
  },
  "code-reviewer-junior": {
    assetFile: "agents/code-reviewer.md",
    fragments: [RESEARCH_LEAF_ASSET, ENGINEERING_PRINCIPLES_ASSET],
    includeCommonWrite: false,
    runtimeBlock: (context) =>
      buildCodeReviewerRuntimeBindings(
        context.pluginConfig,
        "junior",
        resolveDesignStateDir(context.env),
        context.hostLabel,
      ),
  },
  "code-reviewer-senior": {
    assetFile: "agents/code-reviewer.md",
    fragments: [RESEARCH_LEAF_ASSET, ENGINEERING_PRINCIPLES_ASSET],
    includeCommonWrite: false,
    runtimeBlock: (context) =>
      buildCodeReviewerRuntimeBindings(
        context.pluginConfig,
        "senior",
        resolveDesignStateDir(context.env),
        context.hostLabel,
      ),
  },
}

/**
 * Compose one role's system prompt through the D5 dual-mode engine.
 *
 * The 5-layer base probe (`role asset -> principle fragments -> common-base ->
 * optional common-write -> runtime bindings`) is always built. In
 * `"dynamic-hook"` mode (the default) the `<!-- MODEL-PROMPT ... -->` marker
 * stays inert and the prompt is returned unchanged. In `"inline-baked"` mode a
 * non-empty model-adaptation block is appended as `\n\n${block.trim()}` at the
 * end, matching the position where hook-capable hosts append it — but only when
 * the target model is explicitly pinned (`servingModelOverride !== undefined`
 * or `pinModelInStaticExport: true`); an unpinned static export omits baking
 * entirely so it cannot drift from a runtime model switch.
 */
export async function composeRolePrompt(input: ComposeRolePromptInput): Promise<string> {
  const env = input.env ?? process.env
  const hostLabel = input.hostLabel ?? DEFAULT_HOST_LABEL
  const spec = ROLE_PROMPT_SPECS[input.role]
  const profile = input.capabilityProfile ?? OPENCODE_CAPABILITY_PROFILE
  const fragments = selectRoleFragments(spec.fragments, profile)
  const bakedProtocolBlock =
    profile.dispatchFraming === "native" ? await loadBakedProtocolCardsForRole(input.role) : undefined

  let runtimeBlock =
    spec.runtimeBlock === undefined
      ? undefined
      : spec.runtimeBlock({
          pluginConfig: input.pluginConfig,
          namespace: input.namespace,
          directory: input.directory,
          env,
          hostLabel,
          ...(input.installRoot === undefined ? {} : { installRoot: input.installRoot }),
        })
  if (
    runtimeBlock !== undefined &&
    profile.dispatchFraming === "native" &&
    fragments.includes(DISPATCH_NATIVE_ASSET)
  ) {
    runtimeBlock = `${runtimeBlock}\n- Project context CLI (read-only): \`${resolveCliBinPath(input.installRoot, "janus-context")}\``
  }

  const prompt = await assemblePrompt({
    assetFile: spec.assetFile,
    fragments,
    ...(spec.includeCommonWrite === undefined ? {} : { includeCommonWrite: spec.includeCommonWrite }),
    ...(bakedProtocolBlock === undefined || bakedProtocolBlock.length === 0 ? {} : { bakedProtocolBlock }),
    ...(runtimeBlock === undefined ? {} : { runtimeBlock }),
  })

  if (input.modelPromptDelivery !== "inline-baked") return prompt

  const pinned = input.servingModelOverride !== undefined || input.pinModelInStaticExport === true
  if (!pinned) return prompt

  const targetModel =
    input.servingModelOverride ??
    resolveRoleModel(input.pluginConfig, input.role, { mode: input.mode, tier: input.tier })
  const modelBlock = await resolveModelPrompt(input.pluginConfig, targetModel)
  const trimmed = modelBlock.trim()
  if (trimmed.length === 0) return prompt
  return `${prompt}\n\n${trimmed}`
}
