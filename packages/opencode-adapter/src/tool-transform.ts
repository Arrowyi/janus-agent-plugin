/**
 * OpenCode V2 tool surface: the `ctx.tool.transform` registration of the seven
 * plugin tools.
 *
 * The host-neutral engine lives in `@janus-agent/agent-runtime`; this adapter
 * keeps only the V2 tool shells (explicit JSON Schema `input`, a per-tool
 * `options.permission` action, a `{ content }` result) and the per-call
 * workspace-directory resolution the V2 `ToolContext` omits.
 *
 * Dispatch handlers are wired through the M2.2 port adapters (`sessionPort`,
 * `permissionPort`), the off-session `JournalStore`, and the shared
 * `PermissionAskRegistry`. `janus_config` delegates every action to the runtime
 * config service; `janus_provider_keys` keeps the provider-key action router
 * over `provider-keys.ts` / `provider-keys-view.ts`.
 */
import {
  CONFIG_ACTIONS,
  createReviewAdvisoryTracker,
  DISPATCH_PROTOCOLS,
  DISPATCH_STAGES,
  PERMISSION_REPLY_DECISIONS,
  PERMISSION_REPLY_TOOL_NAME,
  MODEL_DEFAULTS,
  runCancelHandler,
  runConfigAction,
  runContinueHandler,
  runDispatchHandler,
  runPermissionReplyHandler,
  runWaitHandler,
  type ConfigAction,
  type ContinueHandlerArgs,
  type DispatchHandlerDeps,
  type DispatchJournal,
  type DispatchLifecycle,
  type DispatchProtocol,
  type DispatchStage,
  type DispatchTier,
  type HostPermissionPort,
  type HostSessionPort,
  type KeyedMutex,
  type PermissionAskLedger,
  type PermissionReplyDecision,
  type ReviewAdvisoryTracker,
  type Clock,
} from "@janus-agent/agent-runtime"

import { loadOpencodeModelIdentityResolver } from "./model-aliases.ts"
import {
  applyKeysPlan,
  loadKeysState,
  planAdopt,
  planRemove,
  planRename,
  planUse,
  restartNotice,
  type KeysPlan,
  type KeysState,
} from "./provider-keys.ts"
import {
  CHAT_STYLE,
  noticeOptions,
  renderAddHelp,
  renderList,
  renderPlan,
  renderSearch,
  renderShow,
  resolveKeysCliCommand,
} from "./provider-keys-view.ts"
import type { V2SessionDomain } from "./session-adapter.ts"

/** Canonical names of the config and provider-key tools. */
export const CONFIG_TOOL_NAME = "janus_config"
export const PROVIDER_KEYS_TOOL_NAME = "janus_provider_keys"

/** This adapter serves the OpenCode client; its per-client config is `<id>.jsonc`. */
export const OPENCODE_CLIENT_ID = "opencode"

/** The five dispatch/permission tool names. */
export const DISPATCH_TOOL_NAMES = {
  dispatch: "janus_dispatch",
  wait: "janus_dispatch_wait",
  cancel: "janus_dispatch_cancel",
  continue: "janus_dispatch_continue",
} as const

/** Every tool name the plugin registers. */
export const JANUS_TOOL_NAMES = [
  DISPATCH_TOOL_NAMES.dispatch,
  DISPATCH_TOOL_NAMES.wait,
  DISPATCH_TOOL_NAMES.cancel,
  DISPATCH_TOOL_NAMES.continue,
  PERMISSION_REPLY_TOOL_NAME,
  CONFIG_TOOL_NAME,
  PROVIDER_KEYS_TOOL_NAME,
] as const

/** A V2 tool argument record after the host has decoded the JSON Schema. */
type ToolArgs = Record<string, unknown>

/** The V2 `ToolContext` slice the adapter reads; the host supplies no `directory`. */
export interface ToolCallContext {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly signal: AbortSignal
  readonly progress: (update: Record<string, unknown>) => Promise<void>
}

/** The V2 tool result shape this adapter writes. */
export interface ToolResult {
  readonly content: string
}

/** One tool definition registered on the V2 editor. */
export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly input: Record<string, unknown>
  readonly options: { readonly permission: string }
  execute(input: ToolArgs, context: ToolCallContext): Promise<ToolResult>
}

/** The subset of the V2 `ToolEditor` this adapter touches. */
export interface ToolEditorPort {
  get(id: string): unknown
  add(tool: ToolDefinition): void
  update(id: string, update: (tool: Record<string, unknown>) => void): void
}

/** Everything the tool shells delegate to. */
export interface JanusToolDeps {
  /** V2 session domain used only to resolve the per-call workspace directory. */
  readonly sessions: V2SessionDomain
  readonly sessionPort: HostSessionPort
  readonly permissionPort: HostPermissionPort
  readonly journal: DispatchJournal
  readonly askRegistry: PermissionAskLedger
  readonly clock: Clock
  readonly lifecycle: DispatchLifecycle
  readonly cancel: { cancel(input: { readonly jobID: string; readonly parentID: string; readonly directory: string; readonly signal?: AbortSignal }): Promise<string> }
  readonly mutex: KeyedMutex
  /** Config/service environment (hermetic in tests). */
  readonly env: NodeJS.ProcessEnv
  /** The host client that owns the per-client config file. */
  readonly clientId: string
  /** Optional pre-loaded config; handlers otherwise load `env` per call. */
  readonly config?: DispatchHandlerDeps["config"]
  /** Provider-key CLI/startup context. */
  readonly keysStartedAtMs?: number
  readonly keysCliCommand?: () => string
}

function result(content: string): ToolResult {
  return { content }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === "string")
}

/**
 * Resolve the workspace directory for one call from the V2 session domain; the
 * V2 `ToolContext` carries no `directory`. A failed read yields `undefined` and
 * the caller returns a retryable error instead of guessing a directory.
 */
async function resolveDirectory(
  sessions: V2SessionDomain,
  sessionID: string,
): Promise<string | undefined> {
  try {
    const info = await sessions.get({ sessionID })
    return info.location.directory
  } catch {
    return undefined
  }
}

/**
 * The model validator wired into the `janus_config` handler: a model value the
 * host cannot serve is refused at plan time. Providers come from the
 * models.dev cache plus OpenCode's auth and custom providers, so the shipped
 * defaults always pass. Without the cache there is no trustworthy serving
 * inventory, so only the provider check fails open; the `provider/model` shape
 * is enforced either way.
 */
export async function createOpencodeModelValidator(
  env: NodeJS.ProcessEnv,
): Promise<(modelId: string) => string | undefined> {
  const state = await loadKeysState(env)
  // The host-neutral editor leaves model-id validity to the validator, and OpenCode
  // model ids are always `provider/model`: reject anything else, catalog or not.
  // The persisted string is the validated string, so outer whitespace decoded
  // from a quoted value is rejected, never trimmed away before the check.
  const shapeError = (modelId: string): string | undefined =>
    /^[^\s/]+\/\S+$/.test(modelId)
      ? undefined
      : `${modelId}: OpenCode 的模型格式应为 provider/model，例如 opencode-go/glm-5.3`
  if (Object.keys(state.catalog).length === 0) return shapeError
  const known = new Set<string>(
    [
      ...Object.keys(state.catalog),
      ...Object.keys(state.auth),
      ...Object.values(MODEL_DEFAULTS).map((id) => id.split("/")[0] ?? ""),
    ].filter((id) => id.length > 0),
  )
  return (modelId) => {
    const malformed = shapeError(modelId)
    if (malformed !== undefined) return malformed
    const provider = modelId.split("/")[0] ?? ""
    if (known.has(provider)) return undefined
    return `OpenCode 未配置 provider "${provider}"（已知: ${[...known].sort().join("、")}）；先在 OpenCode 配置该 provider，再选它的模型`
  }
}

function handlerDeps(deps: JanusToolDeps, reviewAdvisoryTracker: ReviewAdvisoryTracker): DispatchHandlerDeps {
  return {
    sessionPort: deps.sessionPort,
    permissionPort: deps.permissionPort,
    askRegistry: deps.askRegistry,
    clock: deps.clock,
    journal: deps.journal,
    lifecycle: deps.lifecycle,
    cancel: deps.cancel,
    mutex: deps.mutex,
    clientId: deps.clientId,
    env: deps.env,
    ...(deps.config !== undefined ? { config: deps.config } : {}),
    // Per-call validator: every dispatch re-derives the serving inventory, so
    // a provider added or authed later is usable on the next call and every
    // rejection is fresh (no memoization, no cached failure).
    validateModelOverride: async (modelId) => (await createOpencodeModelValidator(deps.env))(modelId),
    reviewAdvisoryTracker,
  }
}

async function withCaller(
  deps: JanusToolDeps,
  context: ToolCallContext,
  toolName: string,
  run: (caller: { sessionID: string; directory: string; agent: string; abort?: AbortSignal }) => Promise<string>,
): Promise<ToolResult> {
  const directory = await resolveDirectory(deps.sessions, context.sessionID)
  if (directory === undefined) {
    return result(
      `Error: failed to resolve workspace directory for session ${context.sessionID}; retry ${toolName}`,
    )
  }
  return result(await run({ sessionID: context.sessionID, directory, agent: context.agent, abort: context.signal }))
}

/**
 * Build the seven tool definitions. The dispatch/permission handlers come from
 * the host-neutral runtime; only the V2 context-to-handler mapping lives here.
 */
export function createJanusToolDefinitions(deps: JanusToolDeps): ToolDefinition[] {
  // One process-scoped tracker passed to every handler: first-detection
  // advisory dedupe is shared across all dispatches from this process.
  const reviewAdvisoryTracker = createReviewAdvisoryTracker()
  const dispatchDeps = handlerDeps(deps, reviewAdvisoryTracker)

  const dispatch: ToolDefinition = {
    name: DISPATCH_TOOL_NAMES.dispatch,
    description:
      "Dispatch ONLY to a dispatchable role (consultant, tech-lead, author, simple, common-explorer, consultant-analyst, consultant-critic, consultant-auditor, solution-reviewer, code-engineer-junior, code-engineer-senior, code-reviewer-junior, code-reviewer-senior, author-writer-junior, author-writer-senior, author-reviewer-junior, author-reviewer-senior). Returns its result or a recoverable job id if still working after a soft wait; call janus_dispatch_wait with that job id to continue waiting. Optional mode, tier, and protocol select the model and prepend a methodology card to the first turn. Optional model is a \"provider/model\" id the USER explicitly requested or approved — a temporary single-dispatch override of the configured role model. Omit it on later dispatches to revert to the configured default, and never silently self-escalate. Pass return_handle: true to receive a completed JSON envelope (job_id, session_id, attempt, text) instead of plain text on success, whose session_id can be reused with janus_dispatch_continue; pending and failed results are unchanged. A non-tech-lead caller may dispatch only code-engineer-junior, for zero-persistent-change probes; hand persistent coding tasks to tech-lead.",
    input: {
      type: "object",
      properties: {
        role: { type: "string" },
        prompt: { type: "string" },
        return_handle: { type: "boolean" },
        mode: { type: "string" },
        tier: { type: "string", enum: ["fast", "standard", "deep"] },
        protocol: { type: "string", enum: [...DISPATCH_PROTOCOLS] },
        reviews_job_ids: { type: "array", items: { type: "string" } },
        stage: { type: "string", enum: [...DISPATCH_STAGES] },
        model: { type: "string" },
      },
      required: ["role", "prompt"],
    },
    options: { permission: DISPATCH_TOOL_NAMES.dispatch },
    execute(input, context) {
      return withCaller(deps, context, DISPATCH_TOOL_NAMES.dispatch, (caller) => {
        const reviews = asStringArray(input.reviews_job_ids)
        return runDispatchHandler(dispatchDeps, caller, {
          role: asString(input.role) ?? "",
          prompt: asString(input.prompt) ?? "",
          ...(asBoolean(input.return_handle) !== undefined ? { return_handle: asBoolean(input.return_handle) } : {}),
          ...(asString(input.mode) !== undefined ? { mode: asString(input.mode) } : {}),
          ...(asString(input.tier) !== undefined ? { tier: asString(input.tier) as DispatchTier } : {}),
          ...(asString(input.protocol) !== undefined ? { protocol: asString(input.protocol) as DispatchProtocol } : {}),
          ...(reviews !== undefined ? { reviews_job_ids: reviews } : {}),
          ...(asString(input.stage) !== undefined ? { stage: asString(input.stage) as DispatchStage } : {}),
          // Forward the RAW value: a non-string model must reach the handler
          // verbatim and fail closed there; the shell never coerces.
          ...(Object.hasOwn(input, "model") && input.model !== undefined ? { model: input.model } : {}),
        })
      })
    },
  }

  const wait: ToolDefinition = {
    name: DISPATCH_TOOL_NAMES.wait,
    description:
      "Retrieve a consultation job's result or detect completion, waiting up to wait_ms (default 1800000, max 1800000; 0 takes one snapshot). Soft expiry preserves the job and returns a recoverable job id, not a specialist failure.",
    input: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        wait_ms: { type: "number" },
      },
      required: ["job_id"],
    },
    options: { permission: DISPATCH_TOOL_NAMES.wait },
    execute(input, context) {
      return withCaller(deps, context, DISPATCH_TOOL_NAMES.wait, (caller) =>
        runWaitHandler(dispatchDeps, caller, {
          job_id: asString(input.job_id) ?? "",
          ...(asNumber(input.wait_ms) !== undefined ? { wait_ms: asNumber(input.wait_ms) } : {}),
        }),
      )
    },
  }

  const cancel: ToolDefinition = {
    name: DISPATCH_TOOL_NAMES.cancel,
    description:
      "Request cancellation of a pending consultation job. May return a cancelling status if cancellation is not yet confirmed; use janus_dispatch_wait to reconcile. Already completed results are preserved.",
    input: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
    options: { permission: DISPATCH_TOOL_NAMES.cancel },
    execute(input, context) {
      return withCaller(deps, context, DISPATCH_TOOL_NAMES.cancel, (caller) =>
        runCancelHandler(dispatchDeps, caller, { job_id: asString(input.job_id) ?? "" }),
      )
    },
  }

  const continueTool: ToolDefinition = {
    name: DISPATCH_TOOL_NAMES.continue,
    description:
      "Continue an existing dispatch session with a new prompt. session_id comes from a janus_dispatch return_handle completed envelope or a pending envelope. Reuse is limited to the same caller and workspace, an idle dispatch session (not busy/retrying); returns the specialist's response text, or a recoverable pending envelope whose job_id works with janus_dispatch_wait. Never continue a pending job (wait for it first) and never pass a continuation job_id as session_id — use the original session_id.",
    input: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        prompt: { type: "string" },
        role: { type: "string" },
        reviews_job_ids: { type: "array", items: { type: "string" } },
      },
      required: ["session_id", "prompt"],
      // `ContinueArgsSchema` is `.strict()`: the handler rejects unknown fields,
      // so the declared schema must match the enforced boundary.
      additionalProperties: false,
    },
    options: { permission: DISPATCH_TOOL_NAMES.continue },
    execute(input, context) {
      return withCaller(deps, context, DISPATCH_TOOL_NAMES.continue, (caller) =>
        // Pass the raw input through: `runContinueHandler` runs the strict
        // `ContinueArgsSchema` itself. Re-shaping here would silently drop the
        // unknown fields that parser must reject.
        runContinueHandler(dispatchDeps, caller, input as unknown as ContinueHandlerArgs),
      )
    },
  }

  const permissionReply: ToolDefinition = {
    name: PERMISSION_REPLY_TOOL_NAME,
    description:
      "Answer a pending permission ask surfaced to you in a dispatch envelope's pending_asks. Supply the ask's sessionID and requestID plus reply (once, always, or reject) and an optional message. Only the top-level user-facing caller may call this; dispatched sub-sessions must surface pending_asks instead.",
    input: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        requestID: { type: "string" },
        reply: { type: "string", enum: [...PERMISSION_REPLY_DECISIONS] },
        message: { type: "string" },
      },
      required: ["sessionID", "requestID", "reply"],
    },
    options: { permission: PERMISSION_REPLY_TOOL_NAME },
    execute(input, context) {
      return withCaller(deps, context, PERMISSION_REPLY_TOOL_NAME, (caller) =>
        runPermissionReplyHandler(
          {
            sessionPort: deps.sessionPort,
            permissionPort: deps.permissionPort,
            askRegistry: deps.askRegistry,
            clock: deps.clock,
          },
          caller,
          {
            sessionID: asString(input.sessionID) ?? "",
            requestID: asString(input.requestID) ?? "",
            reply: asString(input.reply) as PermissionReplyDecision,
            ...(asString(input.message) !== undefined ? { message: asString(input.message) } : {}),
          },
        ),
      )
    },
  }

  const config: ToolDefinition = {
    name: CONFIG_TOOL_NAME,
    description:
      `Read and edit the janus-agent plugin config (${OPENCODE_CLIENT_ID}.jsonc) for /janus-config. Actions: catalog (no key = overview + groups; key = group number/id → field table), describe (key → type, default, current value, choices, prompt-key/family identity for model fields), get (no key = all customized entries; key = effective value), pick (key = a model field → 3-tier progressive model picker: tier 1 ships up to 8 role-tailored recommendations annotated current/default, prompt-block match, and same/cross-family vs the current value; mode "providers" + models = candidate ids from \`opencode models\` → provider groups; mode "search" + query = filtered list, 10/page via page), validate, and set/unset/reset. set/unset/reset return a preview diff and write nothing unless apply is true; only pass apply: true after the user explicitly confirms that exact preview. A picked model whose prompt block is missing gets a model_aliases borrow offer (prompt key only, never the vendor family). Keys are dotted paths, e.g. code_engineer_junior_model, team_caps.round_cap, mode_models.design.code-reviewer-senior.`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...CONFIG_ACTIONS] },
        key: { type: "string" },
        value: { type: "string" },
        apply: { type: "boolean" },
        mode: { type: "string", enum: ["recommend", "providers", "search"] },
        query: { type: "string" },
        page: { type: "number" },
        models: { type: "array", items: { type: "string" } },
      },
      required: ["action"],
    },
    options: { permission: CONFIG_TOOL_NAME },
    async execute(input) {
      const args = {
        action: asString(input.action) as ConfigAction,
        ...(asString(input.key) !== undefined ? { key: asString(input.key) } : {}),
        ...(asString(input.value) !== undefined ? { value: asString(input.value) } : {}),
        ...(asBoolean(input.apply) !== undefined ? { apply: asBoolean(input.apply) } : {}),
        ...(asString(input.mode) !== undefined
          ? { mode: asString(input.mode) as "recommend" | "providers" | "search" }
          : {}),
        ...(asString(input.query) !== undefined ? { query: asString(input.query) } : {}),
        ...(asNumber(input.page) !== undefined ? { page: asNumber(input.page) } : {}),
        ...(asStringArray(input.models) !== undefined ? { models: asStringArray(input.models) } : {}),
      }
      const [resolver, modelValidator] = await Promise.all([
        loadOpencodeModelIdentityResolver(deps.env, deps.clientId),
        createOpencodeModelValidator(deps.env),
      ])
      return result(
        await runConfigAction(args, deps.env, {
          clientId: deps.clientId,
          modelIdentityResolver: resolver,
          modelValidator,
        }),
      )
    },
  }

  const providerKeys: ToolDefinition = {
    name: PROVIDER_KEYS_TOOL_NAME,
    description:
      "Manage named OpenCode provider API keys for /janus-config group 10. Actions: list (configured providers, active key name, candidate count, restart status), search (query → configurable providers), show (provider → its named keys, masked), use (provider + name: make that key active; adopt_as names an unnamed current key first), remove (provider + name; logout true/false required for the active key; omit name with logout true to delete an unnamed active key), rename (provider + name + new_name), adopt (provider or \"*\" + optional name, default \"default\": name OpenCode's current unnamed key), add_help (provider + name → exact terminal command; keys are never accepted here). Writes return a preview unless apply is true; only pass apply: true after the user confirms that exact preview. Output never contains a full key.",
    input: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "search", "show", "use", "remove", "rename", "adopt", "add_help"],
        },
        provider: { type: "string" },
        name: { type: "string" },
        new_name: { type: "string" },
        query: { type: "string" },
        adopt_as: { type: "string" },
        logout: { type: "boolean" },
        apply: { type: "boolean" },
      },
      required: ["action"],
    },
    options: { permission: PROVIDER_KEYS_TOOL_NAME },
    async execute(input) {
      return result(
        await runKeysAction(
          {
            action: asString(input.action) as KeysAction,
            ...(asString(input.provider) !== undefined ? { provider: asString(input.provider) } : {}),
            ...(asString(input.name) !== undefined ? { name: asString(input.name) } : {}),
            ...(asString(input.new_name) !== undefined ? { new_name: asString(input.new_name) } : {}),
            ...(asString(input.query) !== undefined ? { query: asString(input.query) } : {}),
            ...(asString(input.adopt_as) !== undefined ? { adopt_as: asString(input.adopt_as) } : {}),
            ...(asBoolean(input.logout) !== undefined ? { logout: asBoolean(input.logout) } : {}),
            ...(asBoolean(input.apply) !== undefined ? { apply: asBoolean(input.apply) } : {}),
          },
          { env: deps.env, startedAtMs: deps.keysStartedAtMs, cliCommand: deps.keysCliCommand },
        ),
      )
    },
  }

  return [dispatch, wait, cancel, continueTool, permissionReply, config, providerKeys]
}

/**
 * Apply the precomputed tool definitions to a V2 tool editor. A missing tool is
 * added; an existing one is updated in place, so a reload re-binds each tool to
 * the fresh adapters created by the new `setup` without duplicating the entry.
 */
export function applyToolDefinitions(editor: ToolEditorPort, definitions: readonly ToolDefinition[]): void {
  for (const definition of definitions) {
    if (editor.get(definition.name) === undefined) {
      editor.add(definition)
    } else {
      editor.update(definition.name, (tool) => Object.assign(tool, definition))
    }
  }
}

// ---------------------------------------------------------------------------
// janus_provider_keys action router
// ---------------------------------------------------------------------------

const KEYS_ACTIONS = ["list", "search", "show", "use", "remove", "rename", "adopt", "add_help"] as const
type KeysAction = (typeof KEYS_ACTIONS)[number]

export interface KeysToolArgs {
  action: KeysAction
  provider?: string
  name?: string
  new_name?: string
  query?: string
  adopt_as?: string
  logout?: boolean
  apply?: boolean
}

export interface KeysToolDeps {
  readonly env?: NodeJS.ProcessEnv
  /** Start time of the running OpenCode process (epoch ms). */
  readonly startedAtMs?: number
  /** Resolves the `janus-keys` command shown to the user. */
  readonly cliCommand?: () => string
}

function need(value: string | undefined, label: string): string | undefined {
  return value === undefined || value.trim().length === 0 ? `Error: 需要 ${label}` : undefined
}

async function runKeysWrite(state: KeysState, plan: KeysPlan, apply: boolean): Promise<string> {
  const preview = renderPlan(plan)
  if (plan.errors.length > 0 || plan.noop) return preview
  if (!apply) return `${preview}\n\n这是预览，尚未写入。请用户确认后，用相同参数加 apply: true 再调用一次。`
  const applied = await applyKeysPlan(state, plan)
  const written = preview.replace("改动:", "已写入:")
  if (!plan.restartNeeded) return `${written.replace(/\n\n影响：.*$/s, "")}\n\n无需重启：OpenCode 当前使用的 key 没有变化。`
  return `${written.replace(/\n\n影响：.*$/s, "")}\n\n${restartNotice(plan, noticeOptions(CHAT_STYLE, applied.authBackup))}`
}

/**
 * The provider-key action router. It has no argument that accepts a key value;
 * adding a key is done in the terminal (`add_help` prints the exact command) so
 * a secret never enters the conversation.
 */
export async function runKeysAction(args: KeysToolArgs, deps: KeysToolDeps = {}): Promise<string> {
  const env = deps.env ?? process.env
  const sinceMs = deps.startedAtMs ?? Date.now() - process.uptime() * 1000
  const state = await loadKeysState(env)
  const provider = args.provider?.trim() ?? ""
  switch (args.action) {
    case "list":
      return renderList(state, CHAT_STYLE, sinceMs)
    case "search":
      return renderSearch(state, args.query ?? "")
    case "show":
      return need(args.provider, "provider") ?? renderShow(state, provider, CHAT_STYLE, sinceMs)
    case "use":
      return need(args.provider, "provider") ?? need(args.name, "name") ??
        runKeysWrite(state, planUse(state, provider, args.name ?? "", args.adopt_as), args.apply === true)
    case "remove":
      return need(args.provider, "provider") ??
        runKeysWrite(state, planRemove(state, provider, args.name?.trim() ?? "", args.logout), args.apply === true)
    case "rename":
      return need(args.provider, "provider") ?? need(args.name, "name") ?? need(args.new_name, "new_name") ??
        runKeysWrite(state, planRename(state, provider, args.name ?? "", args.new_name ?? ""), args.apply === true)
    case "adopt":
      return need(args.provider, 'provider（或 "*" 表示全部）') ??
        runKeysWrite(state, planAdopt(state, provider, args.name?.trim() || "default"), args.apply === true)
    case "add_help": {
      const cli = deps.cliCommand?.() ?? resolveKeysCliCommand(import.meta.url)
      return need(args.provider, "provider") ?? need(args.name, "name") ??
        renderAddHelp(state, cli, provider, args.name?.trim() ?? "")
    }
  }
}
