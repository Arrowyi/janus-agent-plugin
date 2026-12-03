import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

import {
  COST_GUARD_USD_DEFAULT,
  JanusPluginConfigSchema,
  TEAM_CAPS_DEFAULTS,
  TIER_ROLE_CAPS_DEFAULTS,
  loadPluginConfig,
  normalizeWriterDocsRoots,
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
    expect(resolveRoleModel(config(), "author-writer")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModel(config(), "author-reviewer")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("collapses every role to a single-model chain", () => {
    // given // when // then
    expect(resolveRoleModelChain(config(), "author-writer")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(resolveRoleModelChain(config(), "consultant-critic")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(resolveRoleModelChain(config(), "common-explorer")).toEqual(["opencode-go/deepseek-v4.1-flash"])
    expect(resolveRoleModelChain(config(), "author-reviewer")).toEqual(["opencode-go/kimi-k3.1-pro"])
  })
})

describe("author-reviewer role configuration", () => {
  it("defaults the packaged author-reviewer role", () => {
    // given // when
    const cfg = config()

    // then
    expect(cfg.author_reviewer_agent).toBe("author-reviewer")
    expect(cfg.author_reviewer_enabled).toBe(true)
    expect(cfg.author_reviewer_model).toBeUndefined()
    expect(resolveRoleModel(cfg, "author-reviewer")).toBe("opencode-go/kimi-k3.1-pro")
    expect(resolveRoleModelChain(cfg, "author-reviewer")).toEqual(["opencode-go/kimi-k3.1-pro"])
  })

  it("overrides the reviewer model when author_reviewer_model is set", () => {
    // given
    const cfg = config({ author_reviewer_model: "opencode-go/glm-5.3" })

    // when // then
    expect(resolveRoleModel(cfg, "author-reviewer")).toBe("opencode-go/glm-5.3")
  })

  it("accepts a custom reviewer agent name and disabling the role", () => {
    // given
    const cfg = config({ author_reviewer_agent: "doc-reviewer", author_reviewer_enabled: false })

    // when // then
    expect(cfg.author_reviewer_agent).toBe("doc-reviewer")
    expect(cfg.author_reviewer_enabled).toBe(false)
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
  it("defaults the packaged author-writer role", () => {
    // given // when
    const cfg = config()

    // then
    expect(cfg.author_writer_agent).toBe("author-writer")
    expect(cfg.author_writer_enabled).toBe(true)
    expect(resolveRoleModel(cfg, "author-writer")).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModelChain(cfg, "author-writer")).toEqual(["opencode/claude-sonnet-5-5"])
    expect(cfg.writer_delegate_agent).toBeUndefined()
    expect(cfg.writer_delegate_model).toBeUndefined()
  })

  it("overrides the writer model when author_writer_model is set", () => {
    // given
    const cfg = config({ author_writer_model: "anthropic/claude-opus-4-6" })

    // when // then
    expect(resolveRoleModel(cfg, "author-writer")).toBe("anthropic/claude-opus-4-6")
    expect(resolveRoleModelChain(cfg, "author-writer")).toEqual(["anthropic/claude-opus-4-6"])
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
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath })).rejects.toThrow(
        `janus-agent config: invalid writer_docs_roots root "/abs/docs"`,
      )
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath })).rejects.toThrow(configPath)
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
      const cfg = await loadPluginConfig({ JANUS_CONFIG: configPath })

      // then
      expect(cfg.writer_docs_roots).toEqual([])
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })
})

describe("simple, code-engineer, and code-reviewer role configuration", () => {
  it("defaults the simple and code-engineer roles and resolves their models", () => {
    // given
    const cfg = config()

    // when // then
    expect(cfg.simple_agent).toBe("simple")
    expect(cfg.simple_enabled).toBe(true)
    expect(cfg.simple_model).toBeUndefined()
    expect(cfg.simple_workspace_dir).toBeUndefined()
    expect(resolveRoleModel(cfg, "simple")).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModelChain(cfg, "simple")).toEqual(["opencode-go/deepseek-v4.1-flash"])
    expect(cfg.code_engineer_agent).toBe("code-engineer")
    expect(cfg.code_engineer_enabled).toBe(true)
    expect(resolveRoleModel(cfg, "code-engineer")).toBe("opencode-go/glm-5.3")
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "fast" })).toBe("opencode-go/glm-5.3-flash")
  })

  it("overrides the simple and code-engineer models", () => {
    // given
    const cfg = config({ simple_model: "test/simple-model", code_engineer_model: "test/code-engineer-model" })

    // when // then
    expect(resolveRoleModel(cfg, "simple")).toBe("test/simple-model")
    expect(resolveRoleModel(cfg, "code-engineer")).toBe("test/code-engineer-model")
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
  it("defaults the code-reviewer", () => {
    // given
    const cfg = config()

    // when // then
    expect(cfg.code_reviewer_agent).toBe("code-reviewer")
    expect(cfg.code_reviewer_enabled).toBe(true)
    expect(resolveRoleModel(cfg, "code-reviewer")).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("overrides the code-reviewer from config", () => {
    // given
    const cfg = config({ code_reviewer_agent: "my-reviewer", code_reviewer_model: "test/reviewer" })

    // when // then
    expect(cfg.code_reviewer_agent).toBe("my-reviewer")
    expect(resolveRoleModel(cfg, "code-reviewer")).toBe("test/reviewer")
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
    expect(resolveRoleModel(cfg, "author-writer")).toBe("opencode/claude-sonnet-5-5")
  })

  it("applies the shipped fast-tier junior code-engineer defaults when the user configures nothing", () => {
    const cfg = config()
    expect(resolveRoleModel(cfg, "code-engineer")).toBe("opencode-go/glm-5.3")
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "fast" })).toBe("opencode-go/glm-5.3-flash")
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "standard" })).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(cfg, "code-reviewer", { tier: "fast" })).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "deep" })).toBe("opencode-go/glm-5.3")
  })

  it("lets an explicit user model beat the shipped tier default", () => {
    const cfg = config({ code_engineer_model: "scalar/code-engineer" })
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "fast" })).toBe("scalar/code-engineer")
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "standard" })).toBe("scalar/code-engineer")
    expect(resolveRoleModel(cfg, "code-engineer", { tier: "deep" })).toBe("scalar/code-engineer")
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

describe("two-tier documentation seats", () => {
  it("ships fast-tier defaults and falls back to the scalar defaults at standard", () => {
    // given
    const cfg = config()

    // when // then
    expect(resolveRoleModel(cfg, "author-writer", { tier: "fast" })).toBe("opencode-go/claude-haiku-5-5")
    expect(resolveRoleModel(cfg, "author-reviewer", { tier: "fast" })).toBe("opencode-go/deepseek-v4.1-flash")
    expect(resolveRoleModel(cfg, "author-writer", { tier: "standard" })).toBe("opencode/claude-sonnet-5-5")
    expect(resolveRoleModel(cfg, "author-reviewer", { tier: "standard" })).toBe("opencode-go/kimi-k3.1-pro")
  })

  it("lets an explicit scalar model override the shipped fast default", () => {
    // given
    const cfg = config({ author_writer_model: "acme/writer" })

    // when // then
    expect(resolveRoleModel(cfg, "author-writer", { tier: "fast" })).toBe("acme/writer")
    expect(resolveRoleModel(cfg, "author-writer", { tier: "standard" })).toBe("acme/writer")
  })

  it("configures both tiers independently through tier_models", () => {
    // given
    const cfg = config({
      tier_models: { fast: { "author-reviewer": "acme/cheap" }, standard: { "author-reviewer": "acme/careful" } },
    })

    // when // then
    expect(resolveRoleModel(cfg, "author-reviewer", { tier: "fast" })).toBe("acme/cheap")
    expect(resolveRoleModel(cfg, "author-reviewer", { tier: "standard" })).toBe("acme/careful")
  })

  it("rejects a deep tier entry and names the standard key", () => {
    // given // when
    const result = JanusPluginConfigSchema.safeParse({ tier_models: { deep: { "author-writer": "a/b" } } })

    // then
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.message).toContain("tier_models.standard.author-writer")
    expect(JanusPluginConfigSchema.safeParse({ tier_models: { deep: { "code-engineer": "a/b" } } }).success).toBe(true)
  })

  it("names the config file when a deep documentation tier fails load", async () => {
    // given
    const tmpConfigDir = mkdtempSync(join(tmpdir(), "cfg-two-tier-"))
    const configPath = join(tmpConfigDir, "config.jsonc")
    writeFileSync(configPath, '{\n  "tier_models": { "deep": { "author-reviewer": "a/b" } }\n}')

    try {
      // when // then
      await expect(loadPluginConfig({ JANUS_CONFIG: configPath })).rejects.toThrow(configPath)
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })
})
