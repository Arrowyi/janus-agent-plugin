import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  createOpencodeModelValidator,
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
    clientId: "opencode",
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

  it("documents the user-approved single-dispatch model override", () => {
    const dispatch = definitionOf(harness().deps, DISPATCH_TOOL_NAMES.dispatch)
    expect(dispatch.description).toContain('the USER explicitly requested or approved')
    expect(dispatch.description).toContain("temporary single-dispatch override of the configured role model")
    expect(dispatch.description).toContain("Omit it on later dispatches to revert to the configured default")
    expect(dispatch.description).toContain("never silently self-escalate")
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
      "model",
    ])
    expect((schemas.get(DISPATCH_TOOL_NAMES.dispatch)?.properties as Record<string, unknown>).model).toEqual({
      type: "string",
    })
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
      "mode",
      "query",
      "page",
      "models",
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

  it("janus_dispatch shares one advisory tracker across dispatches (first detection delivers once)", async () => {
    // The tracker is created inside createJanusToolDefinitions, so no tracker
    // rides through deps: the dedupe must come from the shared wiring.
    const writerJobID = "ses_writer_job"
    const reply = JSON.stringify({ stage: "final", verdict: "revise", resolved: false })
    const journal = {
      append: async () => ({ ok: true, value: undefined }),
      read: async (input: { readonly jobID: string }) =>
        input.jobID === writerJobID
          ? {
              ok: true,
              value: [
                {
                  v: 1,
                  kind: "job-spec",
                  role: "author-writer-senior",
                  agent_name: "author-writer-senior",
                  // Shares the author-reviewer-senior default model's family,
                  // so the review guard detects the overlap and emits the advisory.
                  model_chain: ["opencode-go/kimi-k3.1-pro"],
                  prompt: "write",
                  parent_id: CALLER,
                  directory: DIRECTORY,
                  created_at: 1_000_000,
                },
              ],
            }
          : { ok: true, value: [] },
      deleteByJobId: async () => {},
    } as unknown as DispatchJournal
    const launchInputs: Array<Parameters<DispatchLifecycle["launch"]>[0]> = []
    const h = harness({
      journal,
      lifecycle: {
        async launch(input) {
          launchInputs.push(input)
          return reply
        },
        async wait() {
          return "waited"
        },
        async continue() {
          return "continued"
        },
      },
    })

    const definitions = createJanusToolDefinitions(h.deps)
    const dispatch = definitions.find((entry) => entry.name === DISPATCH_TOOL_NAMES.dispatch)
    if (dispatch === undefined) throw new Error("missing janus_dispatch tool")
    const reviewerArgs = {
      role: "author-reviewer-senior",
      prompt: "review",
      stage: "final",
      reviews_job_ids: [writerJobID],
    }
    const first = await dispatch.execute(reviewerArgs, CONTEXT)
    const second = await dispatch.execute(reviewerArgs, CONTEXT)

    // Both launches happened through the same tool definition.
    expect(launchInputs).toHaveLength(2)
    expect(launchInputs[0]?.role).toBe("author-reviewer-senior")
    expect(launchInputs[1]?.role).toBe("author-reviewer-senior")
    // First detection appends the advisory line to the bare-JSON reply; the
    // identical redetection delivers nothing.
    expect(first.content.startsWith(`${reply}\n[review-model-advisory: `)).toBe(true)
    expect(first.content).toContain("review-model reminder: author-reviewer-senior runs opencode-go/kimi-k3.1-pro")
    expect(second.content).toBe(reply)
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

  it("janus_dispatch forwards a non-string model verbatim and the handler fails closed", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch).execute(
      { role: "common-explorer", prompt: "search", model: 42 },
      CONTEXT,
    )
    // The handler's own type check fired: a shell-level coercion to "42" would
    // have produced the provider/model shape error instead.
    expect(output.content).toContain("Error: model must be a string in provider/model form")
    expect(h.launched).toEqual([])
  })

  it("janus_dispatch forwards a valid model string into the handler args", async () => {
    const launchInputs: Array<Parameters<DispatchLifecycle["launch"]>[0]> = []
    const h = harness({
      env,
      lifecycle: {
        async launch(input) {
          launchInputs.push(input)
          return "dispatched"
        },
        async wait() {
          return "waited"
        },
        async continue() {
          return "continued"
        },
      },
    })
    const output = await definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch).execute(
      { role: "common-explorer", prompt: "search", model: "opencode-go/glm-5.3" },
      CONTEXT,
    )
    expect(output).toEqual({ content: "dispatched" })
    // The override outranks mode/tier routing and always binds the create model.
    expect(launchInputs[0]?.modelChain).toEqual(["opencode-go/glm-5.3"])
    expect(launchInputs[0]?.bindModels).toBe(true)
  })

  it("the wired model validator seam runs per call with no memoized rejection", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-tool-model-seam-"))
    try {
      const cache = join(root, "cache")
      mkdirSync(join(cache, "opencode"), { recursive: true })
      writeFileSync(join(root, "c.jsonc"), "{}", "utf8")
      writeFileSync(join(cache, "opencode", "models.json"), JSON.stringify({ "opencode-go": { name: "Go" } }), "utf8")
      const h = harness({
        env: {
          JANUS_CONFIG: join(root, "c.jsonc"),
          HOME: join(root, "home"),
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: cache,
          XDG_CONFIG_HOME: join(root, "config"),
        },
      })
      const dispatch = definitionOf(h.deps, DISPATCH_TOOL_NAMES.dispatch)
      const rejected = await dispatch.execute(
        { role: "common-explorer", prompt: "search", model: "unknown/gpt-x" },
        CONTEXT,
      )
      expect(rejected.content).toContain('invalid model "unknown/gpt-x"')
      expect(rejected.content).toContain(`未配置 provider "unknown"`)
      expect(h.launched).toEqual([])

      // The provider becomes serveable between two calls on the SAME deps: the
      // per-call validator re-derives the serving inventory, so the earlier
      // rejection is not memoized.
      writeFileSync(
        join(cache, "opencode", "models.json"),
        JSON.stringify({ "opencode-go": { name: "Go" }, unknown: { name: "Unknown" } }),
        "utf8",
      )
      const accepted = await dispatch.execute(
        { role: "common-explorer", prompt: "search", model: "unknown/gpt-x" },
        CONTEXT,
      )
      expect(accepted).toEqual({ content: "dispatched" })
      expect(h.launched).toEqual([{ directory: DIRECTORY, role: "common-explorer" }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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

  it("janus_config annotates model fields through the wired OpenCode identity resolver", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
      { action: "describe", key: "code_engineer_junior_model" },
      CONTEXT,
    )
    expect(output.content).toContain("提示块键: glm53flash")
    expect(output.content).toContain("厂商家族: glm")
  })

  it("janus_config renders the 3-tier picker through the wired resolver", async () => {
    const h = harness({ env })
    const output = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
      { action: "pick", key: "code_engineer_junior_model" },
      CONTEXT,
    )
    expect(output.content).toContain("模型选择: code_engineer_junior_model（角色 code-engineer-junior）")
    expect(output.content).toContain("1. opencode-go/glm-5.3-flash")
    expect(output.content).toContain("块:glm53flash")
  })

  it("janus_config refuses a model the host cannot serve through the wired validator", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-tool-validator-"))
    try {
      const cache = join(root, "cache")
      mkdirSync(join(cache, "opencode"), { recursive: true })
      writeFileSync(join(cache, "opencode", "models.json"), JSON.stringify({ "opencode-go": { name: "Go" } }), "utf8")
      const h = harness({ env: { JANUS_CONFIG: join(root, "c.jsonc"), XDG_CACHE_HOME: cache } })
      const output = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
        { action: "set", key: "code_engineer_junior_model", value: "unknown/gpt-x" },
        CONTEXT,
      )
      expect(output.content).toContain(`未配置 provider "unknown"`)
      const ok = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
        { action: "set", key: "code_engineer_junior_model", value: "opencode-go/deepseek-v4.1-flash" },
        CONTEXT,
      )
      expect(ok.content).toContain("尚未写入")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("the OpenCode validator rejects a slashless model id with and without a provider catalog", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-tool-validator-shape-"))
    try {
      const emptyEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "empty"),
        XDG_DATA_HOME: join(root, "empty", "data"),
        XDG_CACHE_HOME: join(root, "empty", "cache"),
        XDG_CONFIG_HOME: join(root, "empty", "config"),
      }
      const emptyValidator = await createOpencodeModelValidator(emptyEnv)
      // Catalog-less: provider checks are skipped, but the host still needs provider/model.
      expect(emptyValidator("glm-5.3")).toContain("provider/model")
      expect(emptyValidator("opencode-go/")).toContain("provider/model")
      expect(emptyValidator("/glm-5.3")).toContain("provider/model")
      expect(emptyValidator("opencode-go/glm-5.3")).toBeUndefined()

      const cache = join(root, "withcatalog", "cache")
      mkdirSync(join(cache, "opencode"), { recursive: true })
      writeFileSync(join(cache, "opencode", "models.json"), JSON.stringify({ "opencode-go": { name: "Go" } }), "utf8")
      const catalogValidator = await createOpencodeModelValidator({
        HOME: join(root, "withcatalog"),
        XDG_DATA_HOME: join(root, "withcatalog", "data"),
        XDG_CACHE_HOME: cache,
        XDG_CONFIG_HOME: join(root, "withcatalog", "config"),
      })
      expect(catalogValidator("glm-5.3")).toContain("provider/model")
      expect(catalogValidator("/glm-5.3")).toContain("provider/model")
      // Unchanged with a catalog: unknown provider rejected, known provider accepted.
      expect(catalogValidator("unknown/gpt-x")).toContain(`未配置 provider "unknown"`)
      expect(catalogValidator("opencode-go/glm-5.3")).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("janus_config refuses a slashless model on a catalog-less machine", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-tool-validator-bare-"))
    try {
      const h = harness({
        env: {
          JANUS_CONFIG: join(root, "c.jsonc"),
          HOME: root,
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_CONFIG_HOME: join(root, "config"),
        },
      })
      const bare = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
        { action: "set", key: "code_engineer_junior_model", value: "glm-5.3" },
        CONTEXT,
      )
      expect(bare.content).toContain("provider/model")
      expect(bare.content).not.toContain("尚未写入")
      const ok = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
        { action: "set", key: "code_engineer_junior_model", value: "opencode-go/glm-5.3" },
        CONTEXT,
      )
      expect(ok.content).toContain("尚未写入")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects outer whitespace in the decoded model string, catalog or not, and never persists it", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-tool-validator-ws-"))
    try {
      const emptyValidator = await createOpencodeModelValidator({
        HOME: join(root, "empty"),
        XDG_DATA_HOME: join(root, "empty", "data"),
        XDG_CACHE_HOME: join(root, "empty", "cache"),
        XDG_CONFIG_HOME: join(root, "empty", "config"),
      })
      const cache = join(root, "withcatalog", "cache")
      mkdirSync(join(cache, "opencode"), { recursive: true })
      writeFileSync(join(cache, "opencode", "models.json"), JSON.stringify({ "opencode-go": { name: "Go" } }), "utf8")
      const catalogValidator = await createOpencodeModelValidator({
        HOME: join(root, "withcatalog"),
        XDG_DATA_HOME: join(root, "withcatalog", "data"),
        XDG_CACHE_HOME: cache,
        XDG_CONFIG_HOME: join(root, "withcatalog", "config"),
      })
      for (const validator of [emptyValidator, catalogValidator]) {
        for (const padded of [" opencode-go/glm-5.3 ", " opencode-go/glm-5.3", "opencode-go/glm-5.3 ", "\topencode-go/glm-5.3"]) {
          expect(validator(padded)).toContain("provider/model")
        }
        expect(validator("opencode-go/glm-5.3")).toBeUndefined()
      }

      const configPath = join(root, "c.jsonc")
      const h = harness({
        env: {
          JANUS_CONFIG: configPath,
          HOME: root,
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_CONFIG_HOME: join(root, "config"),
        },
      })
      for (const apply of [false, true]) {
        const padded = await definitionOf(h.deps, CONFIG_TOOL_NAME).execute(
          { action: "set", key: "code_engineer_junior_model", value: '" opencode-go/glm-5.3 "', apply },
          CONTEXT,
        )
        expect(padded.content).toContain("provider/model")
        expect(padded.content).not.toContain("尚未写入")
      }
      expect(() => readFileSync(configPath, "utf8")).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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
