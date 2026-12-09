import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

import {
  CONTEXT_WATERMARK_DEFAULTS,
  COST_GUARD_USD_DEFAULT,
  JanusPluginConfigSchema,
  MODEL_DEFAULTS,
  TEAM_CAPS_DEFAULTS,
  TIER_ROLE_CAPS_DEFAULTS,
  findLegacyConfigKeyErrors,
  loadPluginConfig,
  normalizeWriterDocsRoots,
  parsePluginConfig,
  resolveClientConfigPath,
  resolveContextWatermarkConfig,
  resolveCostGuardUsd,
  resolveRoleModel,
  resolveRoleModelChain,
  resolveTeamCaps,
  resolveTierRoleCaps,
  stripJsonc,
  type JanusPluginConfig,
} from "./plugin-config.ts"

// Typed as the schema *input*: parse is the boundary, so partial tier matrices
// without `writer` are expressible and defaulted by parse.
function config(overrides: z.input<typeof JanusPluginConfigSchema> = {}): JanusPluginConfig {
  return JanusPluginConfigSchema.parse(overrides)
}

describe("unknown config keys are rejected", () => {
  it("rejects an unknown top-level key", () => {
    expect(() => JanusPluginConfigSchema.parse({ ask_lite_enabled: false })).toThrow()
  })

  it("rejects unknown role and mode keys inside mode_models and tier_models", () => {
    expect(() => JanusPluginConfigSchema.parse({ mode_models: { roadmap: { analyst: "x" } } })).toThrow()
    expect(() => JanusPluginConfigSchema.parse({ tier_models: { deep: { lite: "x" } } })).toThrow()
  })

  it("rejects an unknown tier_role_caps key", () => {
    expect(() =>
      JanusPluginConfigSchema.parse({ tier_role_caps: { fast: { explorer: 5 }, standard: {}, deep: {} } }),
    ).toThrow()
  })

  it("accepts a $schema key", () => {
    const cfg = config({ $schema: "https://example.com/schema.json" })
    expect(cfg.$schema).toBe("https://example.com/schema.json")
  })
})

describe("resolveTeamCaps", () => {
  it("returns defaults when team_caps is unset", () => {
    // given // when // then
    expect(resolveTeamCaps(config())).toEqual(TEAM_CAPS_DEFAULTS)
  })

  it("overrides individual caps", () => {
    // given
    const cfg = config({ team_caps: { round_cap: 2, explorer_cap: 8, critic_search_cap: 6 } })

    // when // then
    expect(resolveTeamCaps(cfg)).toEqual({ round_cap: 2, explorer_cap: 8, critic_search_cap: 6 })
  })
})

describe("resolveTierRoleCaps", () => {
  it("returns defaults when tier_role_caps is unset", () => {
    // given // when // then
    expect(resolveTierRoleCaps(config())).toEqual(TIER_ROLE_CAPS_DEFAULTS)
  })

  it("overrides individual tiers", () => {
    // given
    const cfg = config({
      tier_role_caps: {
        fast: { common_explorer: 5, consultant_analyst: 0, consultant_critic: 0, consultant_auditor: 0 },
        standard: { common_explorer: 5, consultant_analyst: 2, consultant_critic: 1, consultant_auditor: 1 },
        deep: { common_explorer: 5, consultant_analyst: 3, consultant_critic: 2, consultant_auditor: 2 },
      },
    })

    // when // then
    expect(resolveTierRoleCaps(cfg).standard).toEqual({ common_explorer: 5, consultant_analyst: 2, consultant_critic: 1, code_reviewer: 0, consultant_auditor: 1 })
  })
})

describe("resolveCostGuardUsd", () => {
  it("returns the default when unset and the override when set", () => {
    // given // when // then
    expect(resolveCostGuardUsd(config())).toBe(COST_GUARD_USD_DEFAULT)
    expect(resolveCostGuardUsd(config({ cost_guard_provider_usd: 7 }))).toBe(7)
  })
})

describe("context watermark configuration", () => {
  it("preserves the shipped thresholds when the block is omitted", () => {
    // given // when // then
    expect(resolveContextWatermarkConfig(config())).toEqual(CONTEXT_WATERMARK_DEFAULTS)
    expect(resolveContextWatermarkConfig(config())).toEqual({
      enabled: true,
      warn_tokens: 250_000,
      hard_ceiling_tokens: 350_000,
    })
  })

  it("fills a partial block from the shipped defaults", () => {
    // given
    const cfg = config({ context_watermark: { warn_tokens: 300_000 } })

    // when // then
    expect(resolveContextWatermarkConfig(cfg)).toEqual({
      enabled: true,
      warn_tokens: 300_000,
      hard_ceiling_tokens: 350_000,
    })
  })

  it("honors a disabled watermark and custom thresholds", () => {
    // given
    const disabled = config({ context_watermark: { enabled: false } })
    const custom = config({ context_watermark: { enabled: true, warn_tokens: 100_000, hard_ceiling_tokens: 200_000 } })

    // when // then
    expect(resolveContextWatermarkConfig(disabled).enabled).toBe(false)
    expect(resolveContextWatermarkConfig(custom)).toEqual({
      enabled: true,
      warn_tokens: 100_000,
      hard_ceiling_tokens: 200_000,
    })
  })

  it("rejects warn_tokens at or above hard_ceiling_tokens at schema parse", () => {
    // given // when // then
    expect(() => config({ context_watermark: { warn_tokens: 350_000, hard_ceiling_tokens: 350_000 } })).toThrow()
    expect(() => config({ context_watermark: { warn_tokens: 400_000, hard_ceiling_tokens: 350_000 } })).toThrow()
  })

  it("names the config file when the warn/hard-ceiling invariant fails at load", async () => {
    // given
    const tmpConfigDir = mkdtempSync(join(tmpdir(), "cfg-watermark-"))
    const configPath = join(tmpConfigDir, "config.jsonc")
    writeFileSync(configPath, '{\n  "context_watermark": { "warn_tokens": 400000, "hard_ceiling_tokens": 350000 }\n}')

    try {
      // when // then
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(configPath)
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(
        "warn_tokens must be less than hard_ceiling_tokens",
      )
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })
})

describe("JanusPluginConfigSchema", () => {
  it("rejects negative role caps and non-positive caps", () => {
    // given // when // then
    expect(() => config({ tier_role_caps: { fast: { common_explorer: -1, consultant_analyst: 0, consultant_critic: 0, consultant_auditor: 0 }, standard: { common_explorer: 5, consultant_analyst: 1, consultant_critic: 1, consultant_auditor: 1 }, deep: { common_explorer: 5, consultant_analyst: 3, consultant_critic: 2, consultant_auditor: 2 } } })).toThrow()
    expect(() => config({ team_caps: { round_cap: 0, explorer_cap: 5, critic_search_cap: 5 } })).toThrow()
  })
})

describe("model defaults sync (decision 20)", () => {
  it("resolves the synced defaults per role", () => {
    // given // when // then
    expect(resolveRoleModel(config(), "consultant")).toBe("opencode-go/gemini-4-argon")
    expect(resolveRoleModel(config(), "consultant-critic")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModel(config(), "consultant-auditor")).toBe("opencode-go/grok-4.7")
    expect(resolveRoleModel(config(), "author-writer-junior")).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(config(), "author-writer-senior")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModel(config(), "author-reviewer-junior")).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(config(), "author-reviewer-senior")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("collapses every role to a single-model chain", () => {
    // given // when // then
    expect(resolveRoleModelChain(config(), "author-writer-senior")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(resolveRoleModelChain(config(), "consultant-critic")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(resolveRoleModelChain(config(), "common-explorer")).toEqual(["opencode-go/deepseek-v4.1-flash"])
    expect(resolveRoleModelChain(config(), "author-reviewer-senior")).toEqual(["opencode-go/kimi-k3.1-pro"])
  })

  it("resolves all 19 roles to one default model each", () => {
    const cfg = config()
    const roles = Object.keys(MODEL_DEFAULTS) as Array<keyof typeof MODEL_DEFAULTS>
    expect(roles).toHaveLength(19)
    for (const role of roles) {
      expect(resolveRoleModelChain(cfg, role)).toEqual([MODEL_DEFAULTS[role]])
    }
  })
})

describe("author-reviewer role configuration", () => {
  it("defaults both packaged author-reviewer seats", () => {
    // given // when
    const cfg = config()

    // then
    expect(cfg.author_reviewer_junior_agent).toBe("author-reviewer-junior")
    expect(cfg.author_reviewer_senior_agent).toBe("author-reviewer-senior")
    expect(cfg.author_reviewer_junior_enabled).toBe(true)
    expect(cfg.author_reviewer_senior_enabled).toBe(true)
    expect(resolveRoleModel(cfg, "author-reviewer-junior")).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(cfg, "author-reviewer-senior")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("overrides a seat model when its scalar is set", () => {
    // given
    const cfg = config({ author_reviewer_junior_model: "opencode-go/glm-5.3-flash", author_reviewer_senior_model: "opencode-go/glm-5.3" })

    // when // then
    expect(resolveRoleModel(cfg, "author-reviewer-junior")).toBe("opencode-go/glm-5.3-flash")
    expect(resolveRoleModel(cfg, "author-reviewer-senior")).toBe("opencode-go/glm-5.3")
  })

  it("accepts a custom reviewer agent name and disabling a seat", () => {
    // given
    const cfg = config({ author_reviewer_senior_agent: "doc-reviewer", author_reviewer_senior_enabled: false })

    // when // then
    expect(cfg.author_reviewer_senior_agent).toBe("doc-reviewer")
    expect(cfg.author_reviewer_senior_enabled).toBe(false)
  })

  it("keeps tier_role_caps free of an author-reviewer key so existing configs parse unchanged", () => {
    // given // when // then — the reviewer gate is mandatory per profile,
    // not a capped roster seat, so no caps key exists to default to 0.
    expect(resolveTierRoleCaps(config()).standard).not.toHaveProperty("author_reviewer")
    expect(() =>
      config({
        tier_role_caps: {
          fast: {},
          standard: { author_reviewer: 1 } as never,
          deep: {},
        },
      }),
    ).toThrow()
  })
})

describe("author-writer role configuration", () => {
  it("defaults both packaged author-writer seats", () => {
    // given // when
    const cfg = config()

    // then
    expect(cfg.author_writer_junior_agent).toBe("author-writer-junior")
    expect(cfg.author_writer_senior_agent).toBe("author-writer-senior")
    expect(resolveRoleModel(cfg, "author-writer-junior")).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(cfg, "author-writer-senior")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModelChain(cfg, "author-writer-senior")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(cfg.writer_delegate_agent).toBeUndefined()
    expect(cfg.writer_delegate_model).toBeUndefined()
  })

  it("overrides a seat model when its scalar is set", () => {
    // given
    const cfg = config({ author_writer_senior_model: "anthropic/claude-opus-4-6" })

    // when // then
    expect(resolveRoleModel(cfg, "author-writer-senior")).toBe("anthropic/claude-opus-4-6")
    expect(resolveRoleModelChain(cfg, "author-writer-senior")).toEqual(["anthropic/claude-opus-4-6"])
    expect(resolveRoleModel(cfg, "author-writer-junior")).toBe("opencode-go/claude-haiku-5-5")
  })

  it("keeps non-writer roles on a single-model chain", () => {
    // given // when // then
    expect(resolveRoleModelChain(config(), "consultant-critic")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(resolveRoleModelChain(config(), "common-explorer")).toEqual(["opencode-go/deepseek-v4.1-flash"])
  })

  it("accepts writer delegate fields", () => {
    // given
    const cfg = config({ writer_delegate_agent: "host-writer", writer_delegate_model: "p/m" })

    // when // then
    expect(cfg.writer_delegate_agent).toBe("host-writer")
    expect(cfg.writer_delegate_model).toBe("p/m")
  })

  it("defaults writer_docs_roots to [\"userdoc\"] and accepts custom roots and an empty array", () => {
    // given // when
    const defaults = config()
    const custom = config({ writer_docs_roots: ["docs/guides", "userdoc"] })
    const empty = config({ writer_docs_roots: [] })

    // then
    expect(defaults.writer_docs_roots).toEqual(["userdoc"])
    expect(custom.writer_docs_roots).toEqual(["docs/guides", "userdoc"])
    expect(empty.writer_docs_roots).toEqual([])
  })

  it("rejects an empty root string at the schema level; whitespace-only is the normalizer's job", () => {
    // given // when // then
    expect(() => config({ writer_docs_roots: [""] })).toThrow()
    // min(1) counts characters, so "  " passes the schema and is rejected
    // by normalizeWriterDocsRoots (trim -> empty) at config load instead.
    expect(() => normalizeWriterDocsRoots(["userdoc", "  "])).toThrow('invalid writer_docs_roots root "  "')
  })
})

describe("normalizeWriterDocsRoots", () => {
  it("normalizes leading ./ and trailing / and keeps nested relative paths", () => {
    // given // when // then
    expect(normalizeWriterDocsRoots(["./userdoc/"])).toEqual(["userdoc"])
    expect(normalizeWriterDocsRoots(["  ./docs/guides///  "])).toEqual(["docs/guides"])
    expect(normalizeWriterDocsRoots(["docs/guides"])).toEqual(["docs/guides"])
    expect(normalizeWriterDocsRoots([])).toEqual([])
  })

  it("rejects absolute POSIX and Windows-style paths", () => {
    // given // when // then
    expect(() => normalizeWriterDocsRoots(["/abs/root"])).toThrow('invalid writer_docs_roots root "/abs/root"')
    expect(() => normalizeWriterDocsRoots(["C:\\Users\\doc"])).toThrow('invalid writer_docs_roots root "C:\\Users\\doc"')
    expect(() => normalizeWriterDocsRoots(["C:/Users/doc"])).toThrow('invalid writer_docs_roots root "C:/Users/doc"')
  })

  it("rejects ~ shortcuts and any .. segment", () => {
    // given // when // then
    expect(() => normalizeWriterDocsRoots(["~"])).toThrow('invalid writer_docs_roots root "~"')
    expect(() => normalizeWriterDocsRoots(["~/docs"])).toThrow('invalid writer_docs_roots root "~/docs"')
    expect(() => normalizeWriterDocsRoots([".."])).toThrow('invalid writer_docs_roots root ".."')
    expect(() => normalizeWriterDocsRoots(["docs/../userdoc"])).toThrow('invalid writer_docs_roots root "docs/../userdoc"')
  })

  it("rejects roots that normalize to . or empty (the whole project)", () => {
    // given // when // then
    expect(() => normalizeWriterDocsRoots(["."])).toThrow('invalid writer_docs_roots root "."')
    expect(() => normalizeWriterDocsRoots(["./"])).toThrow('invalid writer_docs_roots root "./"')
    expect(() => normalizeWriterDocsRoots([""])).toThrow('invalid writer_docs_roots root ""')
  })

  it("names the invalid root when one of several roots is bad", () => {
    // given // when // then
    expect(() => normalizeWriterDocsRoots(["userdoc", "/etc"])).toThrow('invalid writer_docs_roots root "/etc"')
  })
})

describe("loadPluginConfig validates writer_docs_roots", () => {
  it("rejects an invalid root with an Error that names the config file", async () => {
    // given
    const tmpConfigDir = mkdtempSync(join(tmpdir(), "writer-roots-invalid-"))
    const configPath = join(tmpConfigDir, "config.jsonc")
    writeFileSync(configPath, '{\n  "writer_docs_roots": ["/abs/docs"]\n}')

    try {
      // when // then
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(
        `janus-agent config: invalid writer_docs_roots root "/abs/docs"`,
      )
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(configPath)
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })

  it("accepts an empty writer_docs_roots array (read-only fallback)", async () => {
    // given
    const tmpConfigDir = mkdtempSync(join(tmpdir(), "writer-roots-empty-"))
    const configPath = join(tmpConfigDir, "config.jsonc")
    writeFileSync(configPath, '{\n  "writer_docs_roots": []\n}')

    try {
      // when
      const cfg = await loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })

      // then
      expect(cfg.writer_docs_roots).toEqual([])
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })
})

describe("simple, code-engineer, and code-reviewer role configuration", () => {
  it("defaults the simple and code-engineer seats and resolves their models", () => {
    // given
    const cfg = config()

    // when // then
    expect(cfg.simple_agent).toBe("simple")
    expect(cfg.simple_enabled).toBe(true)
    expect(cfg.simple_model).toBeUndefined()
    expect(cfg.simple_workspace_dir).toBeUndefined()
    expect(resolveRoleModel(cfg, "simple")).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModelChain(cfg, "simple")).toEqual(["opencode-go/deepseek-v4.1-flash"])
    expect(cfg.code_engineer_junior_agent).toBe("code-engineer-junior")
    expect(cfg.code_engineer_senior_agent).toBe("code-engineer-senior")
    expect(resolveRoleModel(cfg, "code-engineer-junior")).toBe("opencode-go/glm-5.3-flash")
    expect(resolveRoleModel(cfg, "code-engineer-senior")).toBe("opencode-go/deepseek-v4.1-flash")
  })

  it("overrides the simple and code-engineer seat models", () => {
    // given
    const cfg = config({ simple_model: "test/simple-model", code_engineer_junior_model: "test/junior" })

    // when // then
    expect(resolveRoleModel(cfg, "simple")).toBe("test/simple-model")
    expect(resolveRoleModel(cfg, "code-engineer-junior")).toBe("test/junior")
    expect(resolveRoleModel(cfg, "code-engineer-senior")).toBe("opencode-go/deepseek-v4.1-flash")
  })

  it("accepts a relocated simple workspace dir", () => {
    // given
    const cfg = config({ simple_workspace_dir: "/abs/simple-workspace" })

    // when // then
    expect(cfg.simple_workspace_dir).toBe("/abs/simple-workspace")
  })

  it("rejects an empty simple_workspace_dir instead of widening edit permission to all absolute paths", () => {
    // given // when // then
    expect(() => config({ simple_workspace_dir: "" })).toThrow()
  })

})

describe("code-reviewer role configuration", () => {
  it("defaults both code-reviewer seats", () => {
    // given
    const cfg = config()

    // when // then
    expect(cfg.code_reviewer_junior_agent).toBe("code-reviewer-junior")
    expect(cfg.code_reviewer_senior_agent).toBe("code-reviewer-senior")
    expect(resolveRoleModel(cfg, "code-reviewer-junior")).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(cfg, "code-reviewer-senior")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("overrides a code-reviewer seat from config", () => {
    // given
    const cfg = config({ code_reviewer_senior_agent: "my-reviewer", code_reviewer_senior_model: "test/reviewer" })

    // when // then
    expect(cfg.code_reviewer_senior_agent).toBe("my-reviewer")
    expect(resolveRoleModel(cfg, "code-reviewer-senior")).toBe("test/reviewer")
  })
})

describe("janus role configuration", () => {
  it("defaults the janus role and resolves its model to glm-5.3-flash", () => {
    // given
    const cfg = config()

    // when // then
    expect(cfg.janus_agent).toBe("janus")
    expect(cfg.janus_enabled).toBe(true)
    expect(cfg.janus_model).toBeUndefined()
    expect(resolveRoleModel(cfg, "janus")).toBe("opencode-go/glm-5.3-flash")
    expect(resolveRoleModelChain(cfg, "janus")).toEqual(["opencode-go/glm-5.3-flash"])
  })

  it("overrides the janus model when janus_model is set", () => {
    // given
    const cfg = config({ janus_model: "test/janus-model" })

    // when // then
    expect(resolveRoleModel(cfg, "janus")).toBe("test/janus-model")
  })

  it("defaults the janus role when its keys are unset", () => {
    // given
    const cfg = config({ consultant_model: "opencode-go/glm-5.3" })

    // when // then
    expect(cfg.janus_agent).toBe("janus")
    expect(cfg.janus_enabled).toBe(true)
  })
})

describe("model-prompt config surface (v2)", () => {
  it("parses the global model-keyed prompt map", () => {
    // given
    const cfg = config({ model_prompts: { "opencode-go/glm-5.3": "x" } })

    // when // then
    expect(cfg.model_prompts?.["opencode-go/glm-5.3"]).toBe("x")
  })

  it("accepts an explicit empty string as a disable marker", () => {
    // given
    const cfg = config({ model_prompts: { "opencode-go/deepseek-v4.1-flash": "" } })

    // when // then
    expect(cfg.model_prompts?.["opencode-go/deepseek-v4.1-flash"]).toBe("")
  })

})

describe("stripJsonc", () => {
  it("strips line and block comments so JSON.parse succeeds", () => {
    // given
    const input = '{\n  // line note\n  "a": 1,\n  /* block\n     note */\n  "b": [1, 2]\n}'

    // when
    const parsed = JSON.parse(stripJsonc(input))

    // then
    expect(parsed).toEqual({ a: 1, b: [1, 2] })
  })

  it("strips trailing commas in objects and arrays", () => {
    // given
    const input = '{"a": [1, 2,], "b": {"c": 3,},}'

    // when
    const parsed = JSON.parse(stripJsonc(input))

    // then
    expect(parsed).toEqual({ a: [1, 2], b: { c: 3 } })
  })

  it("catches a trailing comma separated from the closing brace by a comment", () => {
    // given
    const input = '{\n  "a": 1, // why\n}'

    // when
    const parsed = JSON.parse(stripJsonc(input))

    // then
    expect(parsed).toEqual({ a: 1 })
  })

  it("preserves comment-like and comma-like sequences inside strings", () => {
    // given — raw text: {"u": "http://a//b", "c": "/* not a comment */",
    // "q": "she said \" // hi", "p": "C:\\", "t": "[1,]"}
    const input = '{"u": "http://a//b", "c": "/* not a comment */", "q": "she said \\" // hi", "p": "C:\\\\", "t": "[1,]"}'

    // when // then
    expect(stripJsonc(input)).toBe(input)
    expect(JSON.parse(input)).toEqual({ u: "http://a//b", c: "/* not a comment */", q: 'she said " // hi', p: "C:\\", t: "[1,]" })
  })
})

describe("resolveRoleModel precedence", () => {
  it("applies mode > tier > scalar > default", () => {
    const cfg = config({
      consultant_analyst_model: "scalar/model",
      tier_models: { deep: { "consultant-analyst": "tier/model" } },
      mode_models: { research: { "consultant-analyst": "mode/model" } },
    })
    expect(resolveRoleModel(cfg, "consultant-analyst")).toBe("scalar/model")
    expect(resolveRoleModel(cfg, "consultant-analyst", { tier: "deep" })).toBe("tier/model")
    expect(resolveRoleModel(cfg, "consultant-analyst", { mode: "research", tier: "deep" })).toBe("mode/model")
    expect(resolveRoleModel(cfg, "author-writer-senior")).toBe("opencode/claude-sonnet-5-5")
  })

  it("resolves each split seat to its own single default", () => {
    const cfg = config()
    expect(resolveRoleModel(cfg, "code-engineer-junior")).toBe("opencode-go/glm-5.3-flash")
    expect(resolveRoleModel(cfg, "code-engineer-senior")).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(cfg, "code-reviewer-junior")).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(cfg, "code-reviewer-senior")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("lets tier_models and an explicit scalar override a seat default", () => {
    const cfg = config({
      tier_models: { deep: { "code-engineer-senior": "tier/senior" } },
      code_engineer_junior_model: "scalar/junior",
    })
    expect(resolveRoleModel(cfg, "code-engineer-senior", { tier: "deep" })).toBe("tier/senior")
    expect(resolveRoleModel(cfg, "code-engineer-senior", { tier: "fast" })).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(cfg, "code-engineer-junior", { tier: "deep" })).toBe("scalar/junior")
  })

  it("uses host-supplied defaultModels below a user scalar", () => {
    const cfg = config({ code_engineer_junior_model: "scalar/junior" })
    expect(
      resolveRoleModel(cfg, "code-engineer-senior", { defaultModels: { "code-engineer-senior": "host/senior" } }),
    ).toBe("host/senior")
    expect(
      resolveRoleModel(cfg, "code-engineer-junior", { defaultModels: { "code-engineer-junior": "host/junior" } }),
    ).toBe("scalar/junior")
  })
})

describe("architect and author team entries", () => {
  it("defaults the architect and author entries", () => {
    const cfg = config()
    expect(cfg.architect_agent).toBe("architect")
    expect(cfg.architect_enabled).toBe(true)
    expect(resolveRoleModel(cfg, "architect")).toBe("opencode-go/gemini-4-argon")
    expect(cfg.author_agent).toBe("author")
    expect(cfg.author_enabled).toBe(true)
    expect(resolveRoleModel(cfg, "author")).toBe("opencode-go/gemini-4-argon")
  })

  it("inherits an explicitly configured consultant model before falling back to defaults", () => {
    const cfg = config({ consultant_model: "custom/consultant" })
    expect(resolveRoleModel(cfg, "architect")).toBe("custom/consultant")
    expect(resolveRoleModel(cfg, "author")).toBe("custom/consultant")
  })

  it("lets explicit architect and author models win over the consultant fallback", () => {
    const cfg = config({
      consultant_model: "custom/consultant",
      architect_model: "custom/architect",
      author_model: "custom/author",
    })
    expect(resolveRoleModel(cfg, "architect")).toBe("custom/architect")
    expect(resolveRoleModel(cfg, "author")).toBe("custom/author")
  })
})

describe("tech-lead and solution-reviewer role configuration", () => {
  it("defaults the packaged tech-lead and solution-reviewer roles", () => {
    // given // when
    const cfg = config()

    // then
    expect(cfg.tech_lead_agent).toBe("tech-lead")
    expect(cfg.tech_lead_enabled).toBe(true)
    expect(cfg.tech_lead_model).toBeUndefined()
    expect(resolveRoleModel(cfg, "tech-lead")).toBe("opencode-go/glm-5.3")
    expect(resolveRoleModelChain(cfg, "tech-lead")).toEqual(["opencode-go/glm-5.3"])
    expect(cfg.solution_reviewer_agent).toBe("solution-reviewer")
    expect(cfg.solution_reviewer_enabled).toBe(true)
    expect(cfg.solution_reviewer_model).toBeUndefined()
    expect(resolveRoleModel(cfg, "solution-reviewer")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModelChain(cfg, "solution-reviewer")).toEqual(["opencode/claude-sonnet-5-5"])
  })

  it("overrides the new roles' agent, enabled, and model scalars", () => {
    // given
    const cfg = config({
      tech_lead_agent: "lead",
      tech_lead_enabled: false,
      tech_lead_model: "acme/lead",
      solution_reviewer_agent: "solrev",
      solution_reviewer_enabled: false,
      solution_reviewer_model: "acme/solrev",
    })

    // when // then
    expect(cfg.tech_lead_agent).toBe("lead")
    expect(cfg.tech_lead_enabled).toBe(false)
    expect(resolveRoleModel(cfg, "tech-lead")).toBe("acme/lead")
    expect(cfg.solution_reviewer_agent).toBe("solrev")
    expect(cfg.solution_reviewer_enabled).toBe(false)
    expect(resolveRoleModel(cfg, "solution-reviewer")).toBe("acme/solrev")
  })

  it("does not inherit the consultant model for the new R&D roles", () => {
    // given
    const cfg = config({ consultant_model: "custom/consultant" })

    // when // then
    expect(resolveRoleModel(cfg, "tech-lead")).toBe("opencode-go/glm-5.3")
    expect(resolveRoleModel(cfg, "solution-reviewer")).toBe("opencode/claude-sonnet-5-5")
  })

  it("accepts mode_models and tier_models keys for the new roles", () => {
    // given
    const cfg = config({
      mode_models: { research: { "tech-lead": "mode/lead" } },
      tier_models: { deep: { "solution-reviewer": "tier/solrev" } },
    })

    // when // then
    expect(resolveRoleModel(cfg, "tech-lead", { mode: "research" })).toBe("mode/lead")
    expect(resolveRoleModel(cfg, "solution-reviewer", { tier: "deep" })).toBe("tier/solrev")
  })
})

describe("single-model documentation seats", () => {
  it("resolves each documentation seat to one default model", () => {
    // given
    const cfg = config()

    // when // then
    expect(resolveRoleModel(cfg, "author-writer-junior")).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(cfg, "author-writer-senior")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModel(cfg, "author-reviewer-junior")).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(cfg, "author-reviewer-senior")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("lets an explicit seat scalar override its default without touching the sibling", () => {
    // given
    const cfg = config({ author_writer_junior_model: "acme/writer" })

    // when // then
    expect(resolveRoleModel(cfg, "author-writer-junior")).toBe("acme/writer")
    expect(resolveRoleModel(cfg, "author-writer-senior")).toBe("opencode/claude-sonnet-5-5")
  })

  it("configures the seats independently through tier_models", () => {
    // given
    const cfg = config({
      tier_models: { fast: { "author-reviewer-junior": "acme/cheap" }, standard: { "author-reviewer-senior": "acme/careful" } },
    })

    // when // then
    expect(resolveRoleModel(cfg, "author-reviewer-junior", { tier: "fast" })).toBe("acme/cheap")
    expect(resolveRoleModel(cfg, "author-reviewer-senior", { tier: "standard" })).toBe("acme/careful")
  })

  it("accepts a deep tier entry for a documentation seat (a routing override, not a tier constraint)", () => {
    // given // when
    const cfg = config({ tier_models: { deep: { "author-writer-senior": "a/b" } } })

    // then
    expect(resolveRoleModel(cfg, "author-writer-senior", { tier: "deep" })).toBe("a/b")
  })
})

describe("fail-closed legacy role-key migration (QS1)", () => {
  const LEGACY_KEY_SUFFIXES = ["agent", "model", "enabled"] as const
  const LEGACY_PREFIXES = ["code_engineer", "code_reviewer", "author_writer", "author_reviewer"] as const

  it("findLegacyConfigKeyErrors names the -junior/-senior replacements for every removed key", () => {
    for (const prefix of LEGACY_PREFIXES) {
      for (const suffix of LEGACY_KEY_SUFFIXES) {
        const legacyKey = `${prefix}_${suffix}`
        const errors = findLegacyConfigKeyErrors({ [legacyKey]: suffix === "enabled" ? false : "x" })
        expect(errors).toHaveLength(1)
        expect(errors[0]).toContain(`"${legacyKey}"`)
        expect(errors[0]).toContain(`"${prefix}_junior_${suffix}"`)
        expect(errors[0]).toContain(`"${prefix}_senior_${suffix}"`)
      }
    }
  })

  it("flags a legacy role name inside mode_models and tier_models", () => {
    const errors = findLegacyConfigKeyErrors({
      mode_models: { design: { "code-reviewer": "a/b" } },
      tier_models: { standard: { "author-writer": "a/b" } },
    })
    expect(errors.join("\n")).toContain("code-reviewer-senior")
    expect(errors.join("\n")).toContain("author-writer-senior")
  })

  it("rejects every removed key at schema parse with the targeted replacement", () => {
    for (const prefix of LEGACY_PREFIXES) {
      const result = JanusPluginConfigSchema.safeParse({ [`${prefix}_model`]: "a/b" })
      expect(result.success).toBe(false)
    }
    // The shared parse helper is the load/edit path and reports the same errors.
    const parsed = parsePluginConfig({ code_engineer_model: "a/b" })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.errors.join("\n")).toContain("code_engineer_junior_model")
      expect(parsed.errors.join("\n")).toContain("code_engineer_senior_model")
    }
  })

  it("rejects a removed legacy key at load with the replacement naming the config file", async () => {
    // given
    const tmpConfigDir = mkdtempSync(join(tmpdir(), "cfg-legacy-"))
    const configPath = join(tmpConfigDir, "config.jsonc")
    writeFileSync(configPath, '{\n  "author_reviewer_model": "a/b"\n}')

    try {
      // when // then
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(configPath)
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow("author_reviewer_senior_model")
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })
})

describe("resolveClientConfigPath", () => {
  it("derives an independent <clientId>.jsonc per client", () => {
    expect(resolveClientConfigPath({ XDG_CONFIG_HOME: "/xdg" }, "alpha")).toBe("/xdg/janus-agent/alpha.jsonc")
    expect(resolveClientConfigPath({ HOME: "/home/u" }, "beta")).toBe("/home/u/.config/janus-agent/beta.jsonc")
    expect(
      resolveClientConfigPath({ JANUS_CONFIG: "/custom/x.jsonc", XDG_CONFIG_HOME: "/xdg" }, "alpha"),
    ).toBe("/custom/x.jsonc")
    expect(resolveClientConfigPath({}, "alpha")).toBeUndefined()
  })
})

describe("legacy config fail-closed", () => {
  function legacyLayout(): { root: string; configHome: string; clientPath: string; legacyPath: string } {
    const root = mkdtempSync(join(tmpdir(), "cfg-legacy-layout-"))
    const configHome = join(root, "xdg")
    const dir = join(configHome, "janus-agent")
    mkdirSync(dir, { recursive: true })
    return {
      root,
      configHome,
      clientPath: join(dir, "test-client.jsonc"),
      legacyPath: join(dir, "config.jsonc"),
    }
  }

  it("fails closed naming both files, templating the clientId", async () => {
    const layout = legacyLayout()
    writeFileSync(layout.legacyPath, '{"memory_enabled": false}')
    try {
      const env = { XDG_CONFIG_HOME: layout.configHome }
      await expect(loadPluginConfig(env, { clientId: "test-client" })).rejects.toThrow(layout.legacyPath)
      await expect(loadPluginConfig(env, { clientId: "test-client" })).rejects.toThrow(layout.clientPath)
      await expect(loadPluginConfig(env, { clientId: "test-client" })).rejects.toThrow('"test-client"')
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it("loads the client file when both the legacy and the per-client file exist", async () => {
    const layout = legacyLayout()
    writeFileSync(layout.legacyPath, '{"memory_enabled": false}')
    writeFileSync(layout.clientPath, '{"memory_enabled": true}')
    try {
      const cfg = await loadPluginConfig({ XDG_CONFIG_HOME: layout.configHome }, { clientId: "test-client" })
      expect(cfg.memory_enabled).toBe(true)
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it("tolerates neither file being present (schema defaults)", async () => {
    const layout = legacyLayout()
    try {
      const cfg = await loadPluginConfig({ XDG_CONFIG_HOME: layout.configHome }, { clientId: "test-client" })
      expect(cfg.janus_enabled).toBe(true)
      expect(cfg.memory_enabled).toBe(true)
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it("lets $JANUS_CONFIG override the legacy layout entirely", async () => {
    const layout = legacyLayout()
    writeFileSync(layout.legacyPath, '{"memory_enabled": false}')
    const override = join(layout.root, "override.jsonc")
    writeFileSync(override, '{"subagent_steps": 7}')
    try {
      const cfg = await loadPluginConfig(
        { JANUS_CONFIG: override, XDG_CONFIG_HOME: layout.configHome },
        { clientId: "test-client" },
      )
      expect(cfg.subagent_steps).toBe(7)
      expect(cfg.memory_enabled).toBe(true)
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })
})

describe("model_aliases", () => {
  it("round-trips through config load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-model-aliases-"))
    const configPath = join(dir, "config.jsonc")
    writeFileSync(configPath, '{\n  "model_aliases": { "llama370b": "glm53" }\n}')
    try {
      const cfg = await loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })
      expect(cfg.model_aliases).toEqual({ llama370b: "glm53" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("config read failures are fail-closed", () => {
  it("throws on a present-but-unreadable config instead of defaulting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-read-failure-"))
    // A directory at the config path makes readFile fail with EISDIR: present,
    // but not a readable config file.
    const configPath = join(dir, "config.jsonc")
    mkdirSync(configPath)
    try {
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(
        configPath,
      )
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath }, { clientId: "test-client" })).rejects.toThrow(
        "cannot read",
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

