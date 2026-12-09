import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  JanusPluginConfigSchema,
  LEAF_DISPATCH_DENY,
  resolveAgentRoleMap,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

import {
  createContextHook,
  injectModelPrompt,
  pruneRoleTools,
  type ContextHookEvent,
} from "./context-hook.ts"

const ALL_DISPATCH_TOOLS = Object.keys(LEAF_DISPATCH_DENY)

function memoryToolNames(): string[] {
  return ["janus-memory_recall", "janus_memory_search"]
}

function config(overrides: Record<string, unknown> = {}): JanusPluginConfig {
  return JanusPluginConfigSchema.parse(overrides)
}

function event(overrides: Partial<ContextHookEvent> = {}): ContextHookEvent {
  return {
    model: { providerID: "provider-x", id: "no-such-model-zzz" },
    agent: "janus",
    system: [],
    tools: {},
    ...overrides,
  }
}

function fullToolMap(): Record<string, unknown> {
  const tools: Record<string, unknown> = { read: {}, task: {}, grep: {} }
  for (const name of ALL_DISPATCH_TOOLS) tools[name] = {}
  for (const name of memoryToolNames()) tools[name] = {}
  return tools
}

describe("injectModelPrompt", () => {
  it("appends the block resolved for the serving provider/model at the end", async () => {
    const pluginConfig = config({ model_prompts: { somemodel: "BLOCK-A" } })
    const existing = { type: "text" as const, text: "base prompt" }
    const target = event({
      model: { providerID: "provider-x", id: "some-model" },
      system: [existing],
    })

    await injectModelPrompt(pluginConfig, target)

    expect(target.system).toEqual([existing, { type: "text", text: "BLOCK-A" }])
  })

  it("is a no-op for an unknown model", async () => {
    const pluginConfig = config()
    const existing = { type: "text" as const, text: "base prompt" }
    const target = event({ model: { providerID: "provider-x", id: "no-such-model-zzz" }, system: [existing] })

    await injectModelPrompt(pluginConfig, target)

    expect(target.system).toEqual([existing])
  })
})

describe("pruneRoleTools", () => {
  it("removes every dispatch tool and both memory-tool forms for a memory-denied leaf", () => {
    const tools = fullToolMap()
    pruneRoleTools("code-engineer-junior", tools)

    for (const name of ALL_DISPATCH_TOOLS) expect(tools).not.toHaveProperty(name)
    for (const name of memoryToolNames()) expect(tools).not.toHaveProperty(name)
    expect(tools).toHaveProperty("read")
    expect(tools).toHaveProperty("task")
    expect(tools).toHaveProperty("grep")
  })

  it("keeps memory tools for a dispatch-denied leaf whose memory capability is inherited", () => {
    const tools = fullToolMap()
    pruneRoleTools("simple", tools)

    for (const name of ALL_DISPATCH_TOOLS) expect(tools).not.toHaveProperty(name)
    for (const name of memoryToolNames()) expect(tools).toHaveProperty(name)
  })

  it("is a passthrough for a non-leaf role", () => {
    const tools = fullToolMap()
    const before = { ...tools }
    pruneRoleTools("janus", tools)
    expect(tools).toEqual(before)
  })

  it("is a passthrough for an unknown role", () => {
    const tools = fullToolMap()
    const before = { ...tools }
    pruneRoleTools(undefined, tools)
    expect(tools).toEqual(before)
  })
})

describe("createContextHook", () => {
  it("injects the model block and prunes a leaf in one pass", async () => {
    const pluginConfig = config({ model_prompts: { somemodel: "LEAF-BLOCK" } })
    const hook = createContextHook({ pluginConfig, clientId: "opencode" })
    const target = event({
      model: { providerID: "provider-x", id: "some-model" },
      agent: "code-engineer-junior",
      tools: fullToolMap(),
    })

    await hook(target)

    expect(target.system).toEqual([{ type: "text", text: "LEAF-BLOCK" }])
    for (const name of ALL_DISPATCH_TOOLS) expect(target.tools).not.toHaveProperty(name)
    expect(target.tools).toHaveProperty("read")
  })

  it("passes a non-leaf agent through with every tool", async () => {
    const hook = createContextHook({ pluginConfig: config(), clientId: "opencode" })
    const tools = fullToolMap()
    const target = event({ agent: "janus", tools })

    await hook(target)

    expect(target.tools).toEqual(tools)
  })

  it("resolves a configured agent name to its role", async () => {
    const pluginConfig = config({ code_engineer_junior_agent: "custom-code-engineer" })
    const hook = createContextHook({ pluginConfig, clientId: "opencode" })
    const target = event({ agent: "custom-code-engineer", tools: fullToolMap() })

    await hook(target)

    for (const name of ALL_DISPATCH_TOOLS) expect(target.tools).not.toHaveProperty(name)
  })

  it("maps a configured writer delegate to author-writer and prunes it", async () => {
    const pluginConfig = config({ author_writer_junior_enabled: false, author_writer_senior_enabled: false, writer_delegate_agent: "host-writer" })

    // The delegate is served at dispatch time but is not a registration entry,
    // so the role map must add it explicitly.
    const roleMap = resolveAgentRoleMap(pluginConfig)
    expect(roleMap.get("host-writer")).toBe("author-writer-senior")
    expect(roleMap.get("author-writer-senior")).toBe("author-writer-senior")
    expect(resolveAgentRoleMap(config()).has("host-writer")).toBe(false)

    const hook = createContextHook({ pluginConfig, clientId: "opencode" })
    const target = event({ agent: "host-writer", tools: fullToolMap() })

    await hook(target)

    for (const name of ALL_DISPATCH_TOOLS) expect(target.tools).not.toHaveProperty(name)
    for (const name of memoryToolNames()) expect(target.tools).not.toHaveProperty(name)
    expect(target.tools).toHaveProperty("read")
  })

  it("leaves an unknown agent's tools untouched", async () => {
    const hook = createContextHook({ pluginConfig: config(), clientId: "opencode" })
    const tools = fullToolMap()
    const target = event({ agent: "host-builtin-agent", tools })

    await hook(target)

    expect(target.tools).toEqual(tools)
  })

  it("re-reads the config per request when env is set (hot reload)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "janus-context-hook-"))
    const configPath = join(dir, "config.jsonc")
    const env: NodeJS.ProcessEnv = { JANUS_CONFIG: configPath }
    try {
      writeFileSync(configPath, JSON.stringify({ model_prompts: { somemodel: "FIRST" } }))
      const hook = createContextHook({ pluginConfig: config(), env, clientId: "opencode" })

      const first = event({ model: { providerID: "p", id: "some-model" } })
      await hook(first)
      expect(first.system).toEqual([{ type: "text", text: "FIRST" }])

      writeFileSync(configPath, JSON.stringify({ model_prompts: { somemodel: "SECOND" } }))
      const second = event({ model: { providerID: "p", id: "some-model" } })
      await hook(second)
      expect(second.system).toEqual([{ type: "text", text: "SECOND" }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
