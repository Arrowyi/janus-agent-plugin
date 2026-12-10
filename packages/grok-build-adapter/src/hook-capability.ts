/**
 * The Grok-side capability context and tool-call guard.
 *
 * `evaluateRoleCapability` mirrors each role's `RoleCapabilityIntent` and, by
 * default, denies only the OpenCode journal directory. A native host owns
 * additional privileged state — this adapter's `journal-grok/` and
 * `grok-active/` evidence trees, its own config directory, and (for every
 * non-primary seat) the native `~/.cursor` state — so it passes those four
 * families through the MS3 `privilegedPaths` ctx extension. Without this
 * builder the live hook would deny only OpenCode's `journal/` and the design
 * M6 / OQ1(1) privileged-state check would fail.
 *
 * `grokHookCapabilityCtx` is deliberately NOT named `grokCapabilityContext`:
 * that MS5 export builds the plain config→writer-roots bridge, while this one
 * adds the host privileged paths for a specific role.
 */
import {
  AGENT_ROLES,
  JanusPluginConfigSchema,
  resolveRoleModel,
  roleFieldPrefix,
  type AgentRoleKey,
  type CapabilityEvalContext,
  type CapabilityEvaluation,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

import { grokCapabilityContext, type GrokBuildConfig } from "./config.ts"
import { GROK_BUILD_MODEL_DEFAULTS } from "./model-catalog.ts"
import {
  evaluateGrokToolCapability,
  resolveActiveToolMap,
  type GrokToolMapFileEntry,
  type GrokToolMapState,
} from "./tool-map.ts"
import { isPrimaryRole, resolveGrokActiveRoot, resolveGrokConfigDir, resolveGrokCursorDir, resolveGrokJournalRoot } from "./hook-paths.ts"

/**
 * The adapter-side privileged path families (globs), additive denies on the
 * three path actions plus a shell substring deny. `~/.cursor` is privileged
 * only for non-primary seats: the four primary hubs keep their native surface.
 */
export function grokPrivilegedPaths(env: NodeJS.ProcessEnv, role: AgentRoleKey): string[] {
  const paths = [
    `${resolveGrokJournalRoot(env)}/**`,
    `${resolveGrokActiveRoot(env)}/**`,
  ]
  const configDir = resolveGrokConfigDir(env)
  if (configDir !== undefined) paths.push(`${configDir}/**`)
  if (!isPrimaryRole(role)) {
    const cursorDir = resolveGrokCursorDir(env)
    if (cursorDir !== undefined) paths.push(`${cursorDir}/**`)
  }
  return paths
}

/** Build the capability-evaluation context for one Grok subagent tool call. */
export function grokHookCapabilityCtx(
  env: NodeJS.ProcessEnv,
  input: { readonly config: GrokBuildConfig; readonly directory: string; readonly role: AgentRoleKey },
): CapabilityEvalContext {
  return grokCapabilityContext(input.config, env, input.directory, grokPrivilegedPaths(env, input.role))
}

/** The user's explicit `<role>_model` scalars. Unset roles stay absent so resolution can apply the Grok default. */
function explicitRoleModels(config: GrokBuildConfig): Record<string, string> {
  const out: Record<string, string> = {}
  for (const role of AGENT_ROLES) {
    const key = `${roleFieldPrefix(role)}_model`
    const value = (config as Record<string, unknown>)[key]
    if (typeof value === "string" && value.length > 0) out[key] = value
  }
  return out
}

/**
 * The complete host-neutral config record the capability evaluator and the
 * review guard read. Shared block shapes are copied through. Every role model
 * is the Grok-resolved pin: the user's scalar, with architect/author consultant
 * inheritance, else `GROK_BUILD_MODEL_DEFAULTS`. A launch that recorded
 * `caller_model` still overrides that pin inside the review guard. OpenCode
 * `MODEL_DEFAULTS` are not consulted.
 */
export function toRuntimePluginConfig(config: GrokBuildConfig): JanusPluginConfig {
  const shared = {
    writer_docs_roots: config.writer_docs_roots,
    ...(config.simple_workspace_dir !== undefined
      ? { simple_workspace_dir: config.simple_workspace_dir }
      : {}),
    ...(config.context_watermark !== undefined ? { context_watermark: config.context_watermark } : {}),
    ...explicitRoleModels(config),
  }
  const base = JanusPluginConfigSchema.parse(shared)
  const pins: Record<string, string> = {}
  for (const role of AGENT_ROLES) {
    pins[`${roleFieldPrefix(role)}_model`] = resolveRoleModel(base, role, {
      defaultModels: GROK_BUILD_MODEL_DEFAULTS,
    })
  }
  return JanusPluginConfigSchema.parse({ ...shared, ...pins })
}

/** The outcome of guarding one inside-subagent tool call. */export type GrokToolGuardResult =
  | { readonly ok: true; readonly evaluation: CapabilityEvaluation; readonly map: Readonly<Record<string, GrokToolMapFileEntry>> }
  | { readonly ok: false; readonly reason: string }

/**
 * Resolve the runtime tool map and evaluate one tool call for a Janus
 * subagent. The tool-map error state (unreadable/invalid override file) is
 * fail-closed: guardrail 0.2 forbids a silent fallback to the built-in
 * defaults, because a corrupt override is exactly when a deny-bearing rule
 * could be lost.
 */
export function guardGrokToolCall(input: {
  readonly mapState: GrokToolMapState
  readonly role: AgentRoleKey
  readonly toolName: string
  readonly toolInput: Readonly<Record<string, unknown>> | undefined
  readonly ctx: CapabilityEvalContext
}): GrokToolGuardResult {
  let map: Readonly<Record<string, GrokToolMapFileEntry>>
  try {
    map = resolveActiveToolMap(input.mapState)
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  return {
    ok: true,
    map,
    evaluation: evaluateGrokToolCapability(map, input.role, input.toolName, input.toolInput, input.ctx),
  }
}

