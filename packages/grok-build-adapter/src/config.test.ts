import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  GROK_BUILD_CLIENT_ID,
  GrokBuildConfigSchema,
  grokCapabilityContext,
  loadGrokBuildConfig,
} from "./config.ts"
import { AGENT_ROLES, JanusPluginConfigSchema, evaluateRoleCapability } from "@janus-agent/agent-runtime"

const ROLE_MODEL_KEYS = [
  "janus_model",
  "simple_model",
  "consultant_model",
  "architect_model",
  "tech_lead_model",
  "code_engineer_junior_model",
  "code_engineer_senior_model",
  "solution_reviewer_model",
  "author_model",
  "common_explorer_model",
  "consultant_analyst_model",
  "consultant_critic_model",
  "consultant_auditor_model",
  "code_reviewer_junior_model",
  "code_reviewer_senior_model",
  "author_writer_junior_model",
  "author_writer_senior_model",
  "author_reviewer_junior_model",
  "author_reviewer_senior_model",
] as const

const INERT_OPENCODE_KEYS: Readonly<Record<string, unknown>> = {
  mode_models: { build: { janus: "opencode-go/glm-5.3-flash" } },
  tier_models: { deep: { janus: "opencode-go/glm-5.3" } },
  writer_delegate_agent: "author-writer",
  writer_delegate_model: "opencode/claude-sonnet-5-5",
  install_commands: true,
  janus_agent: "janus",
  simple_agent: "simple",
  consultant_agent: "consultant",
  architect_agent: "architect",
  tech_lead_agent: "tech-lead",
  code_engineer_junior_agent: "code-engineer-junior",
  code_engineer_senior_agent: "code-engineer-senior",
  solution_reviewer_agent: "solution-reviewer",
  author_agent: "author",
  common_explorer_agent: "common-explorer",
  consultant_analyst_agent: "consultant-analyst",
  consultant_critic_agent: "consultant-critic",
  consultant_auditor_agent: "consultant-auditor",
  code_reviewer_junior_agent: "code-reviewer-junior",
  code_reviewer_senior_agent: "code-reviewer-senior",
  author_writer_junior_agent: "author-writer-junior",
  author_writer_senior_agent: "author-writer-senior",
  author_reviewer_junior_agent: "author-reviewer-junior",
  author_reviewer_senior_agent: "author-reviewer-senior",
}

describe("GrokBuildConfigSchema", () => {
  it("covers all 19 roles with a `*_model` field and nothing else", () => {
    expect(ROLE_MODEL_KEYS).toHaveLength(AGENT_ROLES.length)
    for (const key of ROLE_MODEL_KEYS) {
      expect(Object.hasOwn(GrokBuildConfigSchema.shape, key)).toBe(true)
    }
  })

  it("rejects every inert OpenCode-only key", () => {
    for (const [key, value] of Object.entries(INERT_OPENCODE_KEYS)) {
      const result = GrokBuildConfigSchema.safeParse({ [key]: value })
      expect(result.success).toBe(false)
      expect(result.success === false ? result.error.issues[0]?.message : "").toContain("Unrecognized key")
    }
  })

  it("rejects provider-slashed OpenCode-style models on every role field", () => {
    for (const key of ROLE_MODEL_KEYS) {
      const result = GrokBuildConfigSchema.safeParse({ [key]: "opencode-go/glm-5.3" })
      expect(result.success).toBe(false)
      const message = result.success === false ? result.error.issues[0]?.message : ""
      expect(message).toContain("provider-slashed")
    }
  })

  it("accepts a valid native config with the shipped defaults", () => {
    const result = GrokBuildConfigSchema.safeParse({
      tech_lead_model: "glm-5.3",
      model_aliases: { "glm-5.3-flash": "glm53flash" },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.writer_docs_roots).toEqual(["userdoc"])
      expect(result.data.subagent_steps).toBe(200)
      expect(result.data.memory_enabled).toBe(true)
    }
  })
})

describe("loadGrokBuildConfig", () => {
  const makeConfigHome = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "grok-config-"))
    mkdirSync(join(dir, "janus-agent"), { recursive: true })
    return dir
  }

  it("reads the client's own grok-build.jsonc with the Grok schema", async () => {
    const configHome = makeConfigHome()
    try {
      writeFileSync(
        join(configHome, "janus-agent", `${GROK_BUILD_CLIENT_ID}.jsonc`),
        '{\n  // Grok client config\n  "tech_lead_model": "glm-5.3",\n}',
      )
      const config = await loadGrokBuildConfig({ XDG_CONFIG_HOME: configHome })
      expect(config.tech_lead_model).toBe("glm-5.3")
      expect(config.writer_docs_roots).toEqual(["userdoc"])
    } finally {
      rmSync(configHome, { recursive: true, force: true })
    }
  })

  it("yields schema defaults when the client file is missing", async () => {
    const configHome = makeConfigHome()
    try {
      const config = await loadGrokBuildConfig({ XDG_CONFIG_HOME: configHome })
      expect(config.tech_lead_model).toBeUndefined()
      expect(config.writer_docs_roots).toEqual(["userdoc"])
    } finally {
      rmSync(configHome, { recursive: true, force: true })
    }
  })

  it("fails closed on inert OpenCode-only keys inherited via $JANUS_CONFIG", async () => {
    const configHome = makeConfigHome()
    const configPath = join(configHome, "opencode-export.jsonc")
    try {
      writeFileSync(configPath, '{\n  "mode_models": { "build": { "janus": "glm-5.3-flash" } },\n}')
      await expect(loadGrokBuildConfig({ JANUS_CONFIG: configPath, XDG_CONFIG_HOME: configHome })).rejects.toThrow(
        "Unrecognized key",
      )
    } finally {
      rmSync(configHome, { recursive: true, force: true })
    }
  })

  it("fails closed on provider-slashed models inherited via $JANUS_CONFIG", async () => {
    const configHome = makeConfigHome()
    const configPath = join(configHome, "opencode-export.jsonc")
    try {
      writeFileSync(configPath, '{\n  "code_engineer_senior_model": "opencode-go/glm-5.3",\n}')
      await expect(loadGrokBuildConfig({ JANUS_CONFIG: configPath, XDG_CONFIG_HOME: configHome })).rejects.toThrow(
        "provider-slashed",
      )
    } finally {
      rmSync(configHome, { recursive: true, force: true })
    }
  })

  it("fails closed naming the client file when a per-client model is provider-slashed", async () => {
    const configHome = makeConfigHome()
    try {
      writeFileSync(
        join(configHome, "janus-agent", `${GROK_BUILD_CLIENT_ID}.jsonc`),
        '{\n  "janus_model": "opencode-go/glm-5.3-flash",\n}',
      )
      await expect(
        loadGrokBuildConfig({ XDG_CONFIG_HOME: configHome }),
      ).rejects.toThrow(GROK_BUILD_CLIENT_ID)
    } finally {
      rmSync(configHome, { recursive: true, force: true })
    }
  })
})

describe("grokCapabilityContext", () => {
  it("threads the Grok config into the host-neutral evaluator", () => {
    const ctx = grokCapabilityContext(GrokBuildConfigSchema.parse({}), process.env, "/repo")
    expect(evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "userdoc/guide.md" }, ctx).effect).toBe("allow")
    expect(evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "src/a.ts" }, ctx).effect).toBe("deny")
  })

  it("threads a customized writer_docs_roots", () => {
    const config = GrokBuildConfigSchema.parse({ writer_docs_roots: ["docs/guides"] })
    const ctx = grokCapabilityContext(config, process.env, "/repo")
    expect(ctx.pluginConfig.writer_docs_roots).toEqual(["docs/guides"])
    expect(evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "docs/guides/note.md" }, ctx).effect).toBe(
      "allow",
    )
    expect(evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "userdoc/guide.md" }, ctx).effect).toBe(
      "deny",
    )
  })

  it("returns a context whose pluginConfig is a complete OpenCode-schema record", () => {
    const ctx = grokCapabilityContext(GrokBuildConfigSchema.parse({}), process.env, "/repo")
    expect(ctx.pluginConfig).toEqual(JanusPluginConfigSchema.parse({ writer_docs_roots: ["userdoc"] }))
  })

  it("does NOT thread governance keys into the evaluator context (MS6 must pass them deliberately)", () => {
    const config = GrokBuildConfigSchema.parse({
      subagent_steps: 77,
      team_caps: { round_cap: 1, explorer_cap: 1, critic_search_cap: 1 },
      tier_role_caps: {
        fast: { common_explorer: 1, consultant_analyst: 1, consultant_critic: 1, code_reviewer: 1, consultant_auditor: 1 },
        standard: { common_explorer: 2, consultant_analyst: 2, consultant_critic: 2, code_reviewer: 2, consultant_auditor: 2 },
        deep: { common_explorer: 3, consultant_analyst: 3, consultant_critic: 3, code_reviewer: 3, consultant_auditor: 3 },
      },
      context_watermark: { warn_tokens: 100_000, hard_ceiling_tokens: 150_000 },
      cost_guard_provider_usd: 9,
      memory_enabled: false,
      model_prompts: { "glm-5.3": "" },
      model_aliases: { "glm-5.3": "glm53" },
    })
    const ctx = grokCapabilityContext(config, process.env, "/repo")
    // Only the two evaluator-relevant keys cross the boundary; every governance
    // knob keeps its OpenCode-schema default (or stays absent).
    expect(ctx.pluginConfig).toEqual(JanusPluginConfigSchema.parse({ writer_docs_roots: ["userdoc"] }))
    expect(ctx.pluginConfig.subagent_steps).toBe(200)
    expect(ctx.pluginConfig.memory_enabled).toBe(true)
    expect(ctx.pluginConfig.context_watermark).toBeUndefined()
    expect(ctx.pluginConfig.team_caps).toBeUndefined()
    expect(ctx.pluginConfig.tier_role_caps).toBeUndefined()
    expect(ctx.pluginConfig.cost_guard_provider_usd).toBeUndefined()
    expect(ctx.pluginConfig.model_prompts).toBeUndefined()
    expect(ctx.pluginConfig.model_aliases).toBeUndefined()
  })
})
