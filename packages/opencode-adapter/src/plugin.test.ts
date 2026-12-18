import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { DEFAULT_MEMORY_NAMESPACE, computeProjectId, resolveJournalStateDir } from "@janus-agent/agent-runtime"

import janusAgentPlugin, { janusAgentPlugin as namedPlugin, runSetup, type JanusSetupContext } from "./plugin.ts"
import type { AgentEditorPort, AgentTransformTarget } from "./agent-transform.ts"
import type { ContextHookEvent } from "./context-hook.ts"
import { MEMORY_MCP_SERVER_NAME, type MemoryMcpServerConfig } from "./mcp-transform.ts"
import type { V2Event, V2EventDomain, V2PermissionDomain } from "./permission-adapter.ts"
import type { V2SessionDomain, V2SessionInfo } from "./session-adapter.ts"
import {
  JANUS_TOOL_NAMES,
  type ToolDefinition,
  type ToolEditorPort,
} from "./tool-transform.ts"

const DEFAULT_SESSION: V2SessionInfo = {
  id: "ses_default",
  time: { created: 0, updated: 0 },
  location: { directory: "/tmp" },
}

function notFound(): never {
  throw { _tag: "SessionNotFoundError" }
}

function makeDomains(overrides: { readonly session?: Partial<V2SessionDomain> } = {}) {
  let resolveSubscribed: () => void = () => {}
  const subscribed = new Promise<void>((resolve) => {
    resolveSubscribed = resolve
  })
  const subscribeCalls: unknown[] = []
  const session: V2SessionDomain = {
    list: async () => ({ data: [] }),
    create: async () => DEFAULT_SESSION,
    get: async () => notFound(),
    prompt: async () => ({}),
    context: async () => [],
    interrupt: async () => ({ interrupted: true }),
    ...overrides.session,
  }
  const permission: V2PermissionDomain = {
    list: async () => [],
    reply: async () => {},
  }
  const event: V2EventDomain = {
    subscribe(options) {
      subscribeCalls.push(options)
      resolveSubscribed()
      const signal = options?.signal
      return {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<V2Event>> {
              return new Promise((resolve) => {
                if (signal?.aborted) {
                  resolve({ done: true, value: undefined })
                  return
                }
                signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true })
              })
            },
          }
        },
      }
    },
  }
  return { session, permission, event, subscribeCalls, subscribed }
}

interface FakeContext {
  readonly ctx: JanusSetupContext
  readonly editor: {
    readonly agents: Map<string, AgentTransformTarget>
    readonly updates: string[]
    get(id: string): AgentTransformTarget | undefined
    update(id: string, update: (agent: AgentTransformTarget) => void): void
  }
  readonly mcpEditor: {
    readonly servers: Map<string, MemoryMcpServerConfig>
  }
  readonly toolEditor: {
    readonly tools: Map<string, ToolDefinition>
    readonly added: string[]
    readonly updated: string[]
  }
  readonly subscribeCalls: unknown[]
  readonly subscribed: Promise<void>
  apply(): void
  applyMcp(): void
  applyTools(): void
  applyContext(event: ContextHookEvent): Promise<void>
  disposed: number
  hookDisposed: number
}

function makeContext(
  directory: string,
  projectId: string,
  overrides: { readonly session?: Partial<V2SessionDomain> } = {},
): FakeContext {
  const agents = new Map<string, AgentTransformTarget>()
  const updates: string[] = []
  const domains = makeDomains(overrides)
  const editor = {
    agents,
    updates,
    get: (id: string) => agents.get(id),
    update: (id: string, update: (agent: AgentTransformTarget) => void) => {
      updates.push(id)
      const agent = agents.get(id) ?? {}
      update(agent)
      agents.set(id, agent)
    },
    remove: (id: string) => {
      agents.delete(id)
    },
  } satisfies AgentEditorPort & { readonly agents: Map<string, AgentTransformTarget>; readonly updates: string[] }

  const mcpServers = new Map<string, MemoryMcpServerConfig>()
  const mcpEditor = {
    set(name: string, config: MemoryMcpServerConfig) {
      mcpServers.set(name, config)
    },
  }

  const tools = new Map<string, ToolDefinition>()
  const addedTools: string[] = []
  const updatedTools: string[] = []
  const toolEditor: ToolEditorPort & { readonly tools: Map<string, ToolDefinition>; readonly added: string[]; readonly updated: string[] } = {
    tools,
    added: addedTools,
    updated: updatedTools,
    get: (id: string) => tools.get(id),
    add: (definition: ToolDefinition) => {
      addedTools.push(definition.name)
      tools.set(definition.name, definition)
    },
    update: (id: string, update: (tool: Record<string, unknown>) => void) => {
      updatedTools.push(id)
      const tool = tools.get(id) ?? ({} as ToolDefinition)
      update(tool as unknown as Record<string, unknown>)
      tools.set(id, tool)
    },
  }

  let agentCallback: ((input: AgentEditorPort) => void) | undefined
  let mcpCallback: ((input: typeof mcpEditor) => void) | undefined
  let toolCallback: ((input: ToolEditorPort) => void) | undefined
  let contextHook: ((input: ContextHookEvent) => Promise<void> | void) | undefined
  const state = { disposed: 0, hookDisposed: 0 }

  const sessionWithHook = {
    ...domains.session,
    hook: async (name: "context", callback: (input: ContextHookEvent) => Promise<void> | void) => {
      if (name === "context") contextHook = callback
      return {
        dispose: () => {
          state.hookDisposed += 1
        },
      }
    },
  }

  const ctx: JanusSetupContext = {
    location: { directory, project: { id: projectId } },
    agent: {
      transform: async (cb) => {
        agentCallback = cb
        return {
          dispose: () => {
            state.disposed += 1
          },
        }
      },
    },
    mcp: {
      transform: async (cb) => {
        mcpCallback = cb
        return { dispose: () => {} }
      },
    },
    tool: {
      transform: async (cb) => {
        toolCallback = cb
        return { dispose: () => {} }
      },
    },
    session: sessionWithHook,
    permission: domains.permission,
    event: domains.event,
  }
  return {
    ctx,
    editor,
    mcpEditor: { servers: mcpServers },
    toolEditor,
    subscribeCalls: domains.subscribeCalls,
    subscribed: domains.subscribed,
    apply: () => {
      if (agentCallback === undefined) throw new Error("agent transform callback not registered")
      agentCallback(editor)
    },
    applyMcp: () => {
      if (mcpCallback === undefined) throw new Error("mcp transform callback not registered")
      mcpCallback(mcpEditor)
    },
    applyTools: () => {
      if (toolCallback === undefined) throw new Error("tool transform callback not registered")
      toolCallback(toolEditor)
    },
    applyContext: async (event: ContextHookEvent) => {
      if (contextHook === undefined) throw new Error("context hook not registered")
      await contextHook(event)
    },
    get disposed() {
      return state.disposed
    },
    get hookDisposed() {
      return state.hookDisposed
    },
  }
}

describe("janus agent V2 plugin entry", () => {
  it("exports a structural { id, setup } default and named plugin", () => {
    expect(janusAgentPlugin.id).toBe("janus-agent")
    expect(typeof janusAgentPlugin.setup).toBe("function")
    expect(namedPlugin).toBe(janusAgentPlugin)
  })
})

describe("runSetup", () => {
  let sandbox: string
  let env: NodeJS.ProcessEnv
  let configPath: string

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "janus-plugin-v2-"))
    configPath = join(sandbox, "config.jsonc")
    env = {
      HOME: join(sandbox, "home"),
      XDG_CONFIG_HOME: join(sandbox, "config"),
      XDG_DATA_HOME: join(sandbox, "data"),
      XDG_STATE_HOME: join(sandbox, "state"),
      JANUS_CONFIG: configPath,
    }
    writeFileSync(configPath, "{}")
  })

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it("loads config, registers the agent transform, and applies the full family", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.apply()

    expect(f.editor.agents.size).toBe(19)
    expect(f.editor.get("consultant")?.mode).toBe("primary")
    expect(f.editor.get("code-engineer-junior")?.mode).toBe("subagent")
    expect(f.editor.get("janus")?.mode).toBe("all")
    expect(f.editor.get("code-engineer-junior")?.permissions?.length).toBeGreaterThan(0)
    expect(typeof cleanup).toBe("function")
    await cleanup?.()
    expect(f.disposed).toBe(1)
  })

  it("builds the global memory namespace into the runtime bindings", async () => {
    const directory = join(sandbox, "proj")
    const f = makeContext(directory, "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.apply()
    expect(f.editor.get("consultant")?.system).toContain(DEFAULT_MEMORY_NAMESPACE)
    await cleanup?.()
  })

  it("honors a JANUS_NAMESPACE override in the runtime bindings", async () => {
    const directory = join(sandbox, "proj")
    const f = makeContext(directory, "proj-id")
    const cleanup = await runSetup(f.ctx, { ...env, JANUS_NAMESPACE: "namespace-override" })
    f.apply()
    expect(f.editor.get("consultant")?.system).toContain("namespace-override")
    await cleanup?.()
  })

  it("registers the janus-memory MCP server with disabled:false", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.applyMcp()

    const server = f.mcpEditor.servers.get(MEMORY_MCP_SERVER_NAME)
    expect(server).toBeDefined()
    expect(server?.type).toBe("local")
    expect(server?.disabled).toBe(false)
    expect(server?.command.length).toBe(2)
    expect(server?.environment.JANUS_NAMESPACE).toBe(DEFAULT_MEMORY_NAMESPACE)
    await cleanup?.()
  })

  it("skips the MCP server when memory is disabled", async () => {
    writeFileSync(configPath, JSON.stringify({ memory_enabled: false }))
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.applyMcp()
    expect(f.mcpEditor.servers.size).toBe(0)
    await cleanup?.()
  })

  it("registers all seven plugin tools", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.applyTools()

    expect(f.toolEditor.added).toEqual([...JANUS_TOOL_NAMES])
    for (const name of JANUS_TOOL_NAMES) {
      expect(f.toolEditor.tools.get(name)?.options.permission).toBe(name)
    }
    await cleanup?.()
  })

  it("registers the context hook and disposes it on cleanup", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    const event: ContextHookEvent = {
      model: { providerID: "provider", id: "unknown-model" },
      agent: "janus",
      system: [],
      tools: { read: {} },
    }
    await f.applyContext(event)
    await cleanup?.()
    expect(f.hookDisposed).toBe(1)
  })

  it("honours config booleans and the delegated writer", async () => {
    writeFileSync(configPath, JSON.stringify({ simple_enabled: false, writer_delegate_agent: "host-writer" }))
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.apply()
    expect(f.editor.get("simple")).toBeUndefined()
    expect(f.editor.get("author-writer-senior")).toBeUndefined()
    expect(f.editor.get("code-engineer-junior")).toBeDefined()
    await cleanup?.()
  })

  it("rejects invalid config", async () => {
    writeFileSync(configPath, JSON.stringify({ subagent_steps: 0 }))
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    await expect(runSetup(f.ctx, env)).rejects.toThrow()
  })

  it("is idempotent across repeated setup/reload passes", async () => {
    const directory = join(sandbox, "proj")
    const first = makeContext(directory, "proj-id")
    const firstCleanup = await runSetup(first.ctx, env)
    first.apply()
    const skillFile = join(sandbox, "config", "opencode", "skills", "consultation", "SKILL.md")
    const commandFile = join(sandbox, "config", "opencode", "commands", "janus-memory.md")
    expect(existsSync(skillFile)).toBe(true)
    expect(existsSync(commandFile)).toBe(true)
    const agentCount = first.editor.agents.size

    // Simulate reload: a fresh setup against the same env must not duplicate
    // installs or regrow the agent set.
    const second = makeContext(directory, "proj-id")
    const secondCleanup = await runSetup(second.ctx, env)
    second.apply()
    second.applyMcp()
    second.applyTools()
    expect(second.editor.agents.size).toBe(agentCount)
    expect(second.mcpEditor.servers.size).toBe(1)
    expect(second.toolEditor.tools.size).toBe(JANUS_TOOL_NAMES.length)
    expect(existsSync(skillFile)).toBe(true)
    await firstCleanup?.()
    await secondCleanup?.()
  })

  it("skips installs when the config disables them", async () => {
    writeFileSync(configPath, JSON.stringify({ install_skill: false, install_commands: false }))
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    expect(existsSync(join(sandbox, "config", "opencode", "skills"))).toBe(false)
    expect(existsSync(join(sandbox, "config", "opencode", "commands"))).toBe(false)
    await cleanup?.()
  })

  it("starts the permission event loop and stops it on cleanup", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    await f.subscribed
    expect(f.subscribeCalls.length).toBeGreaterThanOrEqual(1)
    await cleanup?.()
  })

  it("runs the startup retention sweep through the session adapter", async () => {
    const directory = join(sandbox, "proj")
    const jobID = "ses_aged_job"
    const journalFile = join(resolveJournalStateDir(env), computeProjectId(directory), `${jobID}.jsonl`)
    mkdirSync(dirname(journalFile), { recursive: true })
    writeFileSync(journalFile, "")
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(journalFile, old, old)

    const getCalls: string[] = []
    const f = makeContext(directory, "proj-id", {
      session: {
        get: async (input) => {
          getCalls.push(input.sessionID)
          return notFound()
        },
      },
    })
    const cleanup = await runSetup(f.ctx, env)
    await cleanup?.()

    expect(getCalls).toContain(jobID)
    expect(existsSync(journalFile)).toBe(false)
  })

  it("fails closed at setup when a legacy config exists without the per-client file", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const legacyDir = join(env.XDG_CONFIG_HOME as string, "janus-agent")
    mkdirSync(legacyDir, { recursive: true })
    const legacyPath = join(legacyDir, "config.jsonc")
    const clientPath = join(legacyDir, "opencode.jsonc")
    writeFileSync(legacyPath, "{}")
    const { JANUS_CONFIG: _omit, ...envWithoutOverride } = env

    await expect(runSetup(f.ctx, envWithoutOverride)).rejects.toThrow(legacyPath)
    await expect(runSetup(f.ctx, envWithoutOverride)).rejects.toThrow(clientPath)
  })

  it("validates protocol assets and binds the milestone CLI without baking native protocol cards", async () => {
    const f = makeContext(join(sandbox, "proj"), "proj-id")
    const cleanup = await runSetup(f.ctx, env)
    f.apply()

    expect(f.editor.get("tech-lead")?.system).toContain("Milestone controller CLI: `bin/janus-milestone`")
    expect(f.editor.get("janus")?.system).toContain("Milestone controller CLI: `bin/janus-milestone`")
    expect(f.editor.get("architect")?.system).toContain("Milestone controller CLI: `bin/janus-milestone`")
    // OpenCode V2 prepends protocol slices dynamically on turn 1, never statically baked.
    expect(f.editor.get("solution-reviewer")?.system).not.toContain("## Protocol: code_plan_review")
    expect(f.editor.get("code-reviewer-senior")?.system).not.toContain("## Protocol: code_plan_review")
    await cleanup?.()
  })
})
