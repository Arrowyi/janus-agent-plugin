/**
 * OpenCode V2 session `context` hook: the dynamic-request stage of the
 * model-adaptation prompt (design D5) and the leaf tool pruning (design D3).
 *
 * The hook receives the actual serving model, the mutable system-prompt parts,
 * and the mutable tool map for one request. It appends the per-model adaptation
 * block resolved for `${providerID}/${modelID}` (independent of agent name) and
 * removes the tools a leaf role may never call.
 *
 * Both decisions derive from `@janus-agent/agent-runtime` single-owner data:
 * the agent→role map from the runtime registration table, the leaf/memory
 * capability from `ROLE_CAPABILITY_INTENTS`, and the dispatch tool names from
 * `LEAF_DISPATCH_DENY`.
 */
import {
  LEAF_DISPATCH_DENY,
  ROLE_CAPABILITY_INTENTS,
  loadPluginConfig,
  resolveAgentRoleMap,
  resolveModelPrompt,
  type AgentRoleKey,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

/** One V2 system-prompt part. */
export interface SystemPart {
  readonly type: "text"
  readonly text: string
}

/**
 * The `context` hook event slice this adapter reads. `system` and `tools` are
 * mutable by contract; `model` is the actually serving model.
 */
export interface ContextHookEvent {
  readonly model: { readonly providerID: string; readonly id: string }
  readonly agent: string
  readonly system: SystemPart[]
  readonly tools: Record<string, unknown>
}

export interface ContextHookDeps {
  /**
   * Setup-time config: the source of the agent-name→role map and the injected
   * config when no `env` is given (unit tests).
   */
  readonly pluginConfig: JanusPluginConfig
  /** The host client that owns the per-client config file. */
  readonly clientId: string
  /**
   * When set, the model-prompt block is resolved against a config re-read on
   * each request, so a hot-reloaded `model_prompts` edit applies on the next
   * turn (V1 dynamic-hook behavior).
   */
  readonly env?: NodeJS.ProcessEnv
  /** Agent-name→role map; defaults to the registration table's map. */
  readonly agentRoles?: ReadonlyMap<string, AgentRoleKey>
}

/** Matches both MCP tool-name forms (`janus-memory_*` and `janus_memory_*`). */
const MEMORY_TOOL_PATTERN = /^janus[-_]memory_/

/**
 * Append the serving model's adaptation block to the system prompt. An unknown
 * model resolves an empty block and leaves `system` untouched.
 */
export async function injectModelPrompt(
  pluginConfig: JanusPluginConfig,
  event: ContextHookEvent,
): Promise<void> {
  const servingModelId = `${event.model.providerID}/${event.model.id}`
  const block = await resolveModelPrompt(pluginConfig, servingModelId)
  if (block.length > 0) event.system.push({ type: "text", text: block })
}

/**
 * Prune the tools a role may never call. The dispatch tool denial is applied to
 * every role whose capability intent denies dispatch; the memory-tool forms are
 * removed only when that role's memory capability is denied, so a dispatch-denied
 * leaf that retains memory access (e.g. `simple`) keeps it.
 */
export function pruneRoleTools(
  role: AgentRoleKey | undefined,
  tools: Record<string, unknown>,
): void {
  if (role === undefined) return
  const intent = ROLE_CAPABILITY_INTENTS[role]
  if (intent.dispatch === "deny") {
    for (const name of Object.keys(LEAF_DISPATCH_DENY)) delete tools[name]
  }
  if (intent.memory === "deny") {
    for (const name of Object.keys(tools)) {
      if (MEMORY_TOOL_PATTERN.test(name)) delete tools[name]
    }
  }
}

/**
 * Build the `context` hook callback. Composition is stable per request; the
 * model block is static per model, so the prefix stays byte-stable across a
 * job's tool steps. With `env` set the config is re-read per request, honoring
 * the hot-reloaded `model_prompts` map.
 */
export function createContextHook(
  deps: ContextHookDeps,
): (event: ContextHookEvent) => Promise<void> {
  const agentRoles = deps.agentRoles ?? resolveAgentRoleMap(deps.pluginConfig)
  return async (event) => {
    const pluginConfig = deps.env === undefined ? deps.pluginConfig : await loadPluginConfig(deps.env, { clientId: deps.clientId })
    await injectModelPrompt(pluginConfig, event)
    pruneRoleTools(agentRoles.get(event.agent), event.tools)
  }
}
