/**
 * OpenCode V2 plugin entry: a structural `{ id, setup(ctx) }` default export.
 *
 * `setup(ctx)` performs the one-time preload work (config load, namespace,
 * business-state dirs, skill/command installs, prompt assembly), registers the
 * synchronous `ctx.agent.transform`, wires the MCP/tool/context transforms, and
 * starts the dispatch host adapters: the off-session journal store, the session
 * adapter, and the permission adapter with its background event loop. The tool
 * transform binds the seven plugin tools to those adapters.
 *
 * `import type { Plugin }` is type-only, so no `@opencode/plugin` or `effect`
 * runtime code enters the bundle.
 */
import type { Plugin } from "@opencode/plugin"

import {
  JournalStore,
  PermissionAskRegistry,
  createDispatchCancel,
  createDispatchLifecycle,
  createKeyedMutex,
  createPendingAsksProbe,
  createSystemClock,
  ensureStateDirs,
  loadPluginConfig,
  resolveMemoryNamespace,
  validateProtocolAssets,
} from "@janus-agent/agent-runtime"

import {
  applyAgentDefinitions,
  buildAgentDefinitions,
  type AgentEditorPort,
} from "./agent-transform.ts"
import {
  installConfigCommand,
  installMemoryCommands,
  installModelsCommand,
  pruneRetiredCommands,
} from "./command-installer.ts"
import { createContextHook, type ContextHookEvent } from "./context-hook.ts"
import { applyMemoryMcp, buildMemoryMcpServer, type McpEditorPort } from "./mcp-transform.ts"
import {
  RetrySchedule,
  createAskEventSink,
  createPermissionAdapter,
  startPermissionEventLoop,
  type V2EventDomain,
  type V2PermissionDomain,
} from "./permission-adapter.ts"
import { createSessionAdapter, type V2SessionDomain } from "./session-adapter.ts"
import { installConsultationSkills } from "./skill-installer.ts"
import {
  OPENCODE_CLIENT_ID,
  applyToolDefinitions,
  createJanusToolDefinitions,
  type ToolEditorPort,
} from "./tool-transform.ts"

/** The registration handle a V2 transform/hook returns. */
export interface TransformRegistration {
  dispose?: () => Promise<void> | void
}

/**
 * The slice of the V2 `Context` this setup consumes. Typed structurally so
 * unit tests can drive `runSetup` with fakes and no full host context.
 */
export interface JanusSetupContext {
  readonly location: {
    readonly directory: string
    readonly project: { readonly id: string }
  }
  readonly agent: {
    transform(callback: (editor: AgentEditorPort) => void): Promise<TransformRegistration>
  }
  readonly mcp: {
    transform(callback: (editor: McpEditorPort) => void): Promise<TransformRegistration>
  }
  readonly tool: {
    transform(callback: (editor: ToolEditorPort) => void): Promise<TransformRegistration>
  }
  readonly session: V2SessionDomain & {
    hook(
      name: "context",
      callback: (input: ContextHookEvent) => Promise<void> | void,
    ): Promise<TransformRegistration>
  }
  readonly permission: V2PermissionDomain
  readonly event: V2EventDomain
}

/**
 * One-time preload + transform registration + dispatch adapter startup.
 * Exported so tests can drive it with a fake context; the plugin entry
 * delegates here with the real `ctx`.
 *
 * The installers and definitions are computed before the synchronous transform
 * callbacks are registered; reloads re-run each transform (a pure apply of the
 * precomputed definitions) without repeating the preload or restarting the
 * event loop. The returned cleanup stops the event loop and disposes every
 * registration.
 */
export async function runSetup(
  ctx: JanusSetupContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<(() => Promise<void>) | void> {
  const pluginConfig = await loadPluginConfig(env, { clientId: OPENCODE_CLIENT_ID })
  await validateProtocolAssets()
  const directory = ctx.location.directory
  const namespace = resolveMemoryNamespace(env)

  ensureStateDirs(pluginConfig, env, directory)

  if (pluginConfig.install_skill) {
    await installConsultationSkills(env)
  }
  if (pluginConfig.install_commands) {
    await installMemoryCommands(env)
    await installModelsCommand(env)
    await installConfigCommand(env)
    await pruneRetiredCommands(env)
  }

  const definitions = await buildAgentDefinitions({ pluginConfig, namespace, directory, env })
  const codingLaneAgentNames = new Set([
    pluginConfig.code_engineer_junior_agent,
    pluginConfig.code_engineer_senior_agent,
  ])
  const agentRegistration = await ctx.agent.transform((editor) =>
    applyAgentDefinitions(editor, definitions, codingLaneAgentNames),
  )

  // MCP: the janus-memory local server, resolved once for the whole setup.
  const memoryEntry = pluginConfig.memory_enabled
    ? buildMemoryMcpServer(pluginConfig, namespace)
    : undefined
  const mcpRegistration = await ctx.mcp.transform((editor) => {
    if (memoryEntry !== undefined) applyMemoryMcp(editor, memoryEntry)
  })

  // Dispatch host adapters. The journal store is rooted in the hermetic XDG
  // env; the event loop feeds permission asks into the registry and the journal.
  const journalStore = new JournalStore({ env })
  const askRegistry = new PermissionAskRegistry()
  const retrySchedule = new RetrySchedule()
  const clock = createSystemClock()
  const mutex = createKeyedMutex()
  const sessionAdapter = createSessionAdapter(ctx.session, { retrySchedule })
  // The permission port is the `HostPermissionPort` instance the dispatch
  // surface consumes; the event loop pulls through the raw permission domain
  // because pull reconciliation normalizes before reconciling.
  const permissionAdapter = createPermissionAdapter(ctx.permission)
  const pendingAsksProbe = createPendingAsksProbe(
    sessionAdapter,
    permissionAdapter,
    journalStore,
    askRegistry,
    clock,
  )
  const lifecycle = createDispatchLifecycle({
    sessionPort: sessionAdapter,
    journal: journalStore,
    clock,
    mutex,
    askRegistry,
    pendingAsksProbe,
    permissionPort: permissionAdapter,
  })
  const cancel = createDispatchCancel({
    sessionPort: sessionAdapter,
    journal: journalStore,
    clock,
    mutex,
    askRegistry,
    pendingAsksProbe,
    permissionPort: permissionAdapter,
  })

  const toolDefinitions = createJanusToolDefinitions({
    sessions: ctx.session,
    sessionPort: sessionAdapter,
    permissionPort: permissionAdapter,
    journal: journalStore,
    askRegistry,
    clock,
    lifecycle,
    cancel,
    mutex,
    env,
    clientId: OPENCODE_CLIENT_ID,
  })
  const toolRegistration = await ctx.tool.transform((editor) =>
    applyToolDefinitions(editor, toolDefinitions),
  )

  const contextHook = createContextHook({ pluginConfig, env, clientId: OPENCODE_CLIENT_ID })
  const contextRegistration = await ctx.session.hook("context", contextHook)

  const eventLoop = startPermissionEventLoop({
    event: ctx.event,
    permission: ctx.permission,
    sink: createAskEventSink(askRegistry, journalStore),
    askRegistry,
    retrySchedule,
    fallbackDirectory: directory,
  })
  // A sweep failure never breaks setup; awaiting it at cleanup keeps it from
  // surfacing as an unhandled rejection.
  const sweep = journalStore
    .sweepRetention({ hostSessionPort: sessionAdapter, now: Date.now() })
    .catch(() => undefined)

  return async () => {
    eventLoop.stop()
    await eventLoop.done
    await contextRegistration.dispose?.()
    await toolRegistration.dispose?.()
    await mcpRegistration.dispose?.()
    await agentRegistration.dispose?.()
    await sweep
  }
}

/** The OpenCode V2 plugin descriptor. */
export const janusAgentPlugin: Plugin.Plugin = {
  id: "janus-agent",
  setup: (ctx) => runSetup(ctx as unknown as JanusSetupContext, process.env),
}

export default janusAgentPlugin
