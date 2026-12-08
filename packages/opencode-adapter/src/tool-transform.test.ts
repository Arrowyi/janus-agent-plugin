import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  JanusPluginConfigSchema,
  LEAF_DISPATCH_DENY,
  PermissionAskRegistry,
  type DispatchJournal,
  type DispatchLifecycle,
  type HostPermissionPort,
  type HostSessionPort,
} from "@janus-agent/agent-runtime"

import type { V2SessionDomain } from "./session-adapter.ts"
import {
  CONFIG_TOOL_NAME,
  DISPATCH_TOOL_NAMES,
  JANUS_TOOL_NAMES,
  PROVIDER_KEYS_TOOL_NAME,
  applyToolDefinitions,
  createJanusToolDefinitions,
  runKeysAction,
  type JanusToolDeps,
  type ToolDefinition,
  type ToolEditorPort,
} from "./tool-transform.ts"

const DIRECTORY = "/tmp/janus-tool-workspace"
const CALLER = "ses_caller"

interface Harness {
  readonly deps: JanusToolDeps
  readonly directoryReads: string[]
  readonly launched: Array<{ directory: string; role: string }>
  readonly cancelled: string[]
  readonly sessionPort: HostSessionPort
}

function harness(overrides: Partial<JanusToolDeps> = {}): Harness {
  const directoryReads: string[] = []
  const launched: Array<{ directory: string; role: string }> = []
  const cancelled: string[] = []
  const sessions = {
    async get(input: { sessionID: string }) {
      directoryReads.push(input.sessionID)
      return { id: input.sessionID, time: { created: 0, updated: 0 }, location: { directory: DIRECTORY } }
    },
  } as unknown as V2SessionDomain
  const lifecycle: DispatchLifecycle = {
    async launch(input) {
      launched.push({ directory: input.directory, role: input.role })
      return "dispatched"
    },
    async wait() {
      return "waited"
    },
    async continue() {
      return "continued"
    },
  }
  const sessionPort: HostSessionPort = {
    createSession: async () => ({ ok: false, error: "unused" }),
    getSession: async () => ({ ok: true, status: "not-found" }),
    listChildSessions: async () => ({ ok: true, value: [] }),
    readSessionTailEntryId: async () => ({ ok: true, value: undefined }),
    submitTurn: async () => ({ ok: true, value: undefined }),
    readTurn: async () => ({ ok: false, error: "unused" }),
    readCallerContextTokens: async () => ({ ok: true, value: undefined }),
    readLastHumanUserMessageId: async () => ({ ok: true, value: undefined }),
    interruptSession: async () => ({ ok: true, value: false }),
    readSessionStatus: async () => ({ ok: true, value: "idle" }),
  }
  const permissionPort: HostPermissionPort = {
    list: async () => ({ ok: false, error: "unavailable" }),
    reply: async () => ({ ok: true, value: true }),
  }
  const deps: JanusToolDeps = {
    sessions,
    sessionPort,
    permissionPort,
    journal: {} as DispatchJournal,
    askRegistry: new PermissionAskRegistry(),
    clock: { now: () => 0, sleep: async () => {} },
    lifecycle,
    cancel: {
      async cancel(input) {
        cancelled.push(input.directory)
        return "cancelling"
      },
    },
    mutex: { withLock: async (_key, fn) => fn() },
    env: { JANUS_CONFIG: "/tmp/does-not-exist.jsonc" },
    config: JanusPluginConfigSchema.parse({}),
    keysCliCommand: () => "janus-keys",
    ...overrides,
  }
  return { deps, directoryReads, launched, cancelled, sessionPort }
}

function definitionOf(deps: JanusToolDeps, name: string): ToolDefinition {
  const definition = createJanusToolDefinitions(deps).find((entry) => entry.name === name)
  if (definition === undefined) throw new Error(`missing tool ${name}`)
  return definition
}

const CONTEXT = {
  sessionID: CALLER,
  agent: "janus",
  messageID: "msg_1",
  id: "call_1",
  signal: new AbortController().signal,
  progress: async () => {},
}

describe("createJanusToolDefinitions", () => {
  it("registers exactly the seven canonical tools with their own permission action", () => {
    const definitions = createJanusToolDefinitions(harness().deps)
    expect(definitions.map((definition) => definition.name)).toEqual([...JANUS_TOOL_NAMES])
    for (const definition of definitions) {
      expect(definition.options.permission).toBe(definition.name)
      expect(LEAF_DISPATCH_DENY).toHaveProperty(definition.name, "deny")
    }
  })

  it("carries an explicit object JSON Schema input per tool", () => {
    const definitions = createJanusToolDefinitions(harness().deps)
    const schemas = new Map(
      definitions.map((definition) => [definition.name, definition.input]),
    )

    expect(schemas.get(DISPATCH_TOOL_NAMES.dispatch)).toMatchObject({
      type: "object",
      required: ["role", "prompt"],
    })
    expect(Object.keys((schemas.get(DISPATCH_TOOL_NAMES.dispatch)?.properties as object) ?? {})).toEqual([
      "role",
      "prompt",
      "return_handle",
      "mode",
      "tier",
      "protocol",
      "reviews_job_ids",
      "stage",
    ])
    expect(Object.keys((schemas.get(DISPATCH_TOOL_NAMES.wait)?.properties as object) ?? {})).toEqual([
      "job_id",
      "wait_ms",
    ])
    expect(Object.keys((schemas.get(DISPATCH_TOOL_NAMES.cancel)?.properties as object) ?? {})).toEqual(["job_id"])
    expect(Object.keys((schemas.get(DISPATCH_TOOL_NAMES.continue)?.properties as object) ?? {})).toEqual([
      "session_id",
      "prompt",
      "role",
      "reviews_job_ids",
    ])
    // The continue handler's parser is strict, so its schema closes the boundary.
    expect(schemas.get(DISPATCH_TOOL_NAMES.continue)?.additionalProperties).toBe(false)
    expect(Object.keys((schemas.get("janus_permission_reply")?.properties as object) ?? {})).toEqual([
      "sessionID",
      "requestID",
      "reply",
      "message",
    ])
    expect(Object.keys((schemas.get(CONFIG_TOOL_NAME)?.properties as object) ?? {})).toEqual([
      "action",
      "key",
      "value",
      "apply",
    ])
    // The provider-key tool must never accept a key value as an argument.
    const keysProperties = (schemas.get(PROVIDER_KEYS_TOOL_NAME)?.properties as Record<string, unknown>) ?? {}
    expect(Object.keys(keysProperties)).toEqual([
      "action",
      "provider",
      "name",
      "new_name",
      "query",
      "adopt_as",
      "logout",
      "apply",
    ])
    expect(keysProperties).not.toHaveProperty("key")
    expect(keysProperties).not.toHaveProperty("value")
  })
})

describe("applyToolDefinitions", () => {
  it("adds missing tools and updates existing ones without duplicating", () => {
    const definitions = createJanusToolDefinitions(harness().deps)
    const tools = new Map<string, ToolDefinition>()
    const added: string[] = []
    const updated: string[] = []
    const editor: ToolEditorPort = {
      get: (id) => tools.get(id),
      add: (definition) => {
        added.push(definition.name)
        tools.set(definition.name, definition)
      },
      update: (id, mutate) => {
        updated.push(id)
        mutate(tools.get(id) as unknown as Record<string, unknown>)
      },
    }

    applyToolDefinitions(editor, definitions)
    expect(added).toEqual([...JANUS_TOOL_NAMES])
    expect(updated).toEqual([])

    applyToolDefinitions(editor, definitions)
    expect(added).toEqual([...JANUS_TOOL_NAMES])
    expect(updated).toEqual([...JANUS_TOOL_NAMES])
    expect(tools.size).toBe(JANUS_TOOL_NAMES.length)
  })
})

describe("tool execute: workspace directory via ctx.session.get", () => {
  let sandbox: string
  let env: NodeJS.ProcessEnv

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "janus-tool-transform-"))
    env = {
      HOME: join(sandbox, "home"),
      XDG_DATA_HOME: join(sandbox, "data"),
      XDG_CONFIG_HOME: join(sandbox, "config"),
      JANUS_CONFIG: join(sandbox, "config.jsonc"),
    }
    writeFileSync(env.JANUS_CONFIG as string, "{}")
  })

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it("janus_dispatch resolves the directory and wraps the handler text in { content }", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch).execute(
      { role: "common-explorer", prompt: "search" },
      CONTEXT,
    )

    expect(output).toEqual({ content: "dispatched" })
    expect(h.directoryReads).toEqual([CALLER])
    expect(h.launched).toEqual([{ directory: DIRECTORY, role: "common-explorer" }])
  })

  it("janus_dispatch forwards the calling agent into the handler caller", async () => {
    const h = harness({ env })
    // janus cannot dispatch a persistent-code seat: the runtime guard rejects,
    // naming the forwarded agent; without the forwarding the dispatch would
    // launch instead.
    const denied = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch).execute(
      { role: "code-engineer-senior", prompt: "persistent work" },
      CONTEXT,
    )
    expect(denied.content).toContain('Error: direct code-engineer-senior dispatch from janus is restricted to the code-engineer-junior probe seat')
    expect(h.launched).toEqual([])

    // janus may dispatch the code-engineer-junior probe seat (zero persistent change).
    const probe = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch).execute(
      { role: "code-engineer-junior", prompt: "probe", tier: "fast" },
      CONTEXT,
    )
    expect(probe).toEqual({ content: "dispatched" })

    // the configured tech-lead agent passes at tier standard.
    const techLeadContext = { ...CONTEXT, agent: JanusPluginConfigSchema.parse({}).tech_lead_agent }
    const milestone = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch).execute(
      { role: "code-engineer-junior", prompt: "milestone", tier: "standard" },
      techLeadContext,
    )
    expect(milestone).toEqual({ content: "dispatched" })
    expect(h.launched).toEqual([
      { directory: DIRECTORY, role: "code-engineer-junior" },
      { directory: DIRECTORY, role: "code-engineer-junior" },
    ])
  })

  it("janus_dispatch_wait resolves the directory and wraps the handler text", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.wait).execute(
      { job_id: "ses_job", wait_ms: 0 },
      CONTEXT,
    )
    expect(output).toEqual({ content: "waited" })
    expect(h.directoryReads).toEqual([CALLER])
  })

  it("janus_dispatch_cancel passes the resolved directory to the cancel handler", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.cancel).execute(
      { job_id: "ses_job" },
      CONTEXT,
    )
    expect(output).toEqual({ content: "cancelling" })
    expect(h.cancelled).toEqual([DIRECTORY])
  })

  it("janus_dispatch_continue returns { content } when the target is absent", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.continue).execute(
      { session_id: "ses_target", prompt: "next" },
      CONTEXT,
    )
    expect(output.content).toMatch(/^Error: target session ses_target was not found/)
  })

  it("janus_dispatch_continue rejects unknown fields through the strict handler parser", async () => {
    const h = harness({ env })
    // Successor to the deleted V1-shell invalid-continue-args test: `stage` is
    // not a continue field, and the raw input must reach the strict parser.
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.continue).execute(
      { session_id: "ses_target", prompt: "next", stage: "final", parentID: "ses_attacker" },
      CONTEXT,
    )
    expect(output.content).toMatch(/^Error: invalid continue args/)
    expect(output.content).toContain("Unrecognized key")
  })

  it("janus_permission_reply returns { content } on an invalid reply decision", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, "janus_permission_reply").execute(
      { sessionID: "ses_child", requestID: "req_1", reply: "bogus" },
      CONTEXT,
    )
    expect(output.content).toMatch(/^Error: invalid permission reply args/)
  })

  it("returns a retryable error and skips the handler when the directory cannot be resolved", async () => {
    const h = harness({
      env,
      sessions: { get: async () => Promise.reject(new Error("gone")) } as unknown as V2SessionDomain,
    })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.cancel).execute(
      { job_id: "ses_job" },
      CONTEXT,
    )
    expect(output.content).toMatch(/^Error: failed to resolve workspace directory/)
    expect(h.cancelled).toEqual([])
  })

  it("janus_config delegates to the runtime config service", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
      { action: "get", key: "memory_enabled" },
      CONTEXT,
    )
    expect(output.content).toContain("memory_enabled = true（默认）")
  })

  it("janus_provider_keys delegates to the provider-key action router", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, PROVIDER_KEYS_TOOL_NAME).execute(
      { action: "add_help", provider: "deepseek", name: "home" },
      CONTEXT,
    )
    expect(output.content).toContain("janus-keys add deepseek home")
  })
})

describe("runKeysAction", () => {
  let root: string

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "janus-tool-keys-"))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("reports missing arguments without accepting a key value", async () => {
    const env = { HOME: join(root, "home"), XDG_DATA_HOME: join(root, "data") }
    expect(await runKeysAction({ action: "use", provider: "deepseek" }, { env })).toBe("Error: 需要 name")
    expect(await runKeysAction({ action: "show" }, { env })).toBe("Error: 需要 provider")
  })
})
