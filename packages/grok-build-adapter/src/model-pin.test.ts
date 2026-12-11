import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { GrokBuildConfigSchema } from "./config.ts"
import { GROK_BUILD_MODEL_DEFAULTS } from "./model-catalog.ts"
import {
  formatModelPinAdvisory,
  formatModelPinAdvisoryLine,
  matchConfiguredModel,
  type ModelPinMatch,
  parseFrontmatterModel,
  resolveGrokRoleModel,
  resolveGrokRoleModels,
} from "./model-pin.ts"

const ok: ModelPinMatch = { matched: true }
const bad = (reason: Extract<ModelPinMatch, { matched: false }>["reason"]): ModelPinMatch => ({ matched: false, reason })

describe("matchConfiguredModel", () => {
  it("accepts the documented matching pairs", () => {
    expect(matchConfiguredModel("grok-4.7[effort=high,fast=false]", "grok-4.7-high")).toEqual(ok)
    expect(matchConfiguredModel("claude-sonnet-5-5", "claude-sonnet-5-5-medium")).toEqual(ok)
    expect(matchConfiguredModel("claude-opus-5-5", "claude-opus-5-5-medium")).toEqual(ok)
  })

  it("reports the documented mismatches", () => {
    expect(matchConfiguredModel("grok-4.7[effort=high,fast=false]", "grok-4.7-high-fast")).toEqual(bad("fast_mismatch"))
    expect(matchConfiguredModel("grok-4.7[effort=high,fast=false]", "grok-4.7-medium")).toEqual(bad("effort_mismatch"))
    expect(matchConfiguredModel("grok-4.7[effort=high]", "grok-4.7")).toEqual(bad("effort_mismatch"))
    expect(matchConfiguredModel("grok-4.7[effort=high,fast=false]", "gemini-4-neon-high")).toEqual(bad("base_mismatch"))
    expect(matchConfiguredModel("gemini-4-neon", "gemini-4-hydrogen-high")).toEqual(bad("base_mismatch"))
    expect(matchConfiguredModel("x[fast=true]", "x")).toEqual(bad("fast_mismatch"))
  })

  it("reads bracket constraints symmetrically on the actual side", () => {
    expect(matchConfiguredModel("grok-4.7-high", "grok-4.7[effort=high,fast=false]")).toEqual(ok)
    expect(matchConfiguredModel("grok-4.7[effort=high]", "grok-4.7[effort=low]")).toEqual(bad("effort_mismatch"))
    expect(matchConfiguredModel("x", "x[fast=true]")).toEqual(bad("fast_mismatch"))
    expect(matchConfiguredModel("x[fast=true]", "x[fast=true]")).toEqual(ok)
  })

  it("reads constraints from every bracket group, case-insensitively and trimmed", () => {
    expect(matchConfiguredModel("m[ Effort = HIGH ][fast=false]", "m-high")).toEqual(ok)
    expect(matchConfiguredModel("m[effort=high][fast=true]", "m-high")).toEqual(bad("fast_mismatch"))
  })

  it("ignores non-constraint tags such as [1m]", () => {
    expect(matchConfiguredModel("claude-sonnet-5-5[1m]", "claude-sonnet-5-5")).toEqual(ok)
    expect(matchConfiguredModel("claude-sonnet-5-5[1m,effort=high]", "claude-sonnet-5-5-high")).toEqual(ok)
  })

  it("reads reasoning_effort and reasoning as effort keys on both sides", () => {
    for (const key of ["reasoning_effort", "reasoning"]) {
      for (const actual of ["m-high", "m[effort=high]", "m[reasoning=high]", "m[reasoning_effort=high]"]) {
        expect(matchConfiguredModel(`m[${key}=high]`, actual)).toEqual(ok)
      }
      expect(matchConfiguredModel("m[effort=high]", `m[${key}=high]`)).toEqual(ok)
      expect(matchConfiguredModel("m-high", `m[${key}=high]`)).toEqual(ok)
    }
  })

  it("reads effort keys case-insensitively and trimmed", () => {
    expect(matchConfiguredModel("m[ Reasoning_Effort = HIGH ]", "m-high")).toEqual(ok)
    expect(matchConfiguredModel("m[REASONING=Max]", "m-max")).toEqual(ok)
    expect(matchConfiguredModel("m[REASONING=Max]", "m[ Reasoning_Effort = MAX ]")).toEqual(ok)
  })

  it("combines effort keys with fast and non-constraint tags", () => {
    expect(matchConfiguredModel("grok-4.7[reasoning_effort=high,fast=false]", "grok-4.7-high")).toEqual(ok)
    expect(matchConfiguredModel("grok-4.7[reasoning_effort=high,fast=true]", "grok-4.7-high-fast")).toEqual(ok)
    expect(matchConfiguredModel("kimi-k3[reasoning=max,context=256k]", "kimi-k3-max")).toEqual(ok)
    expect(matchConfiguredModel("claude-sonnet-5-5[reasoning_effort=medium]", "claude-sonnet-5-5-medium")).toEqual(ok)
  })

  it("reports mismatches for reasoning_effort and reasoning", () => {
    expect(matchConfiguredModel("m[reasoning_effort=high]", "m[reasoning=low]")).toEqual(bad("effort_mismatch"))
    expect(matchConfiguredModel("m[reasoning=high]", "m")).toEqual(bad("effort_mismatch"))
    expect(matchConfiguredModel("m[reasoning_effort=high]", "m")).toEqual(bad("effort_mismatch"))
    expect(matchConfiguredModel("m[reasoning_effort=high,fast=false]", "m-high-fast")).toEqual(bad("fast_mismatch"))
    expect(matchConfiguredModel("m[reasoning=high]", "other[reasoning=high]")).toEqual(bad("base_mismatch"))
  })

  it("ignores an invalid effort value under any key", () => {
    expect(matchConfiguredModel("m[reasoning=ultra]", "m")).toEqual(ok)
    expect(matchConfiguredModel("m[reasoning=ultra]", "m-low")).toEqual(ok)
    expect(matchConfiguredModel("m[reasoning_effort=ultra]", "m-high")).toEqual(ok)
  })

  it("strips slug qualifiers in order: -fast, effort, -thinking", () => {
    expect(matchConfiguredModel("m[effort=xhigh,fast=true]", "m-thinking-xhigh-fast")).toEqual(ok)
    expect(matchConfiguredModel("m", "m-thinking")).toEqual(ok)
    expect(matchConfiguredModel("m", "m-max")).toEqual(ok)
    expect(matchConfiguredModel("m[effort=max]", "m-max")).toEqual(ok)
    // Effort is only read once -fast is gone and before -thinking, so "-high-thinking" leaves "-high" in the base.
    expect(matchConfiguredModel("m", "m-high-thinking")).toEqual(bad("base_mismatch"))
  })

  it("keeps model-tier tokens in the base", () => {
    for (const tier of ["flash", "mini", "pro", "argon", "neon", "hydrogen", "sol", "terra", "luna", "haiku", "sonnet", "opus"]) {
      expect(matchConfiguredModel(`fam-1-${tier}`, `fam-1-${tier}-high`)).toEqual(ok)
      expect(matchConfiguredModel("fam-1", `fam-1-${tier}`)).toEqual(bad("base_mismatch"))
    }
  })

  it("lets the slug -fast win over the bracket value", () => {
    expect(matchConfiguredModel("m[fast=true]", "m-fast[fast=false]")).toEqual(ok)
    expect(matchConfiguredModel("m[fast=false]", "m-fast[fast=false]")).toEqual(bad("fast_mismatch"))
  })

  it("rejects an empty base on either side", () => {
    expect(matchConfiguredModel("[effort=high]", "m-high")).toEqual(bad("base_mismatch"))
    expect(matchConfiguredModel("m", "-high")).toEqual(bad("base_mismatch"))
    expect(matchConfiguredModel("", "")).toEqual(bad("base_mismatch"))
  })

  it("ignores provider prefixes and routing suffixes", () => {
    expect(matchConfiguredModel("xai/grok-4.7[effort=high]", "other/grok-4.7-high")).toEqual(ok)
    expect(matchConfiguredModel("grok-4.7:free", "grok-4.7-medium:nitro")).toEqual(ok)
    expect(matchConfiguredModel("grok-4.7[effort=high]", "gw/grok-4.7-high:thinking")).toEqual(ok)
  })

  it("never consults model_aliases (identity is the raw base)", () => {
    // Two different bases never match, even if a user aliased one to the other.
    expect(matchConfiguredModel("alias-model", "target-model")).toEqual(bad("base_mismatch"))
  })
})

describe("parseFrontmatterModel", () => {
  it("reads LF and CRLF frontmatter", () => {
    expect(parseFrontmatterModel("---\nname: a\nmodel: grok-4.7\n---\nbody")).toBe("grok-4.7")
    expect(parseFrontmatterModel("---\r\nname: a\r\nmodel: grok-4.7\r\n---\r\nbody")).toBe("grok-4.7")
  })

  it("unquotes a matching pair only", () => {
    expect(parseFrontmatterModel("---\nmodel: 'a[effort=high]'\n---\n")).toBe("a[effort=high]")
    expect(parseFrontmatterModel('---\nmodel: "a-b"\n---\n')).toBe("a-b")
    expect(parseFrontmatterModel("---\nmodel: \"a'\n---\n")).toBe("\"a'")
    expect(parseFrontmatterModel("---\nmodel: 'a\n---\n")).toBe("'a")
  })

  it("returns undefined without frontmatter or a model line", () => {
    expect(parseFrontmatterModel("no frontmatter\nmodel: x")).toBeUndefined()
    expect(parseFrontmatterModel("---\nname: a\n---\nmodel: x\n")).toBeUndefined()
    expect(parseFrontmatterModel("---\nmodel:\n---\n")).toBeUndefined()
  })
})

describe("resolveGrokRoleModel(s)", () => {
  it("falls back to the shipped defaults", () => {
    const config = GrokBuildConfigSchema.parse({})
    expect(resolveGrokRoleModels(config)).toEqual({ ...GROK_BUILD_MODEL_DEFAULTS })
    expect(resolveGrokRoleModel(config, "tech-lead")).toBe(GROK_BUILD_MODEL_DEFAULTS["tech-lead"])
  })

  it("applies an explicit override", () => {
    const config = GrokBuildConfigSchema.parse({ tech_lead_model: "glm-5.3-flash" })
    expect(resolveGrokRoleModel(config, "tech-lead")).toBe("glm-5.3-flash")
  })

  it("lets architect and author inherit consultant_model", () => {
    const config = GrokBuildConfigSchema.parse({ consultant_model: "claude-sonnet-5-5" })
    const models = resolveGrokRoleModels(config)
    expect(models.consultant).toBe("claude-sonnet-5-5")
    expect(models.architect).toBe("claude-sonnet-5-5")
    expect(models.author).toBe("claude-sonnet-5-5")
    const own = GrokBuildConfigSchema.parse({ consultant_model: "a", architect_model: "b" })
    expect(resolveGrokRoleModel(own, "architect")).toBe("b")
  })

  it("honors custom default models", () => {
    const config = GrokBuildConfigSchema.parse({})
    const defaults = { ...GROK_BUILD_MODEL_DEFAULTS, simple: "custom-simple" }
    expect(resolveGrokRoleModel(config, "simple", defaults)).toBe("custom-simple")
  })
})

describe("model-pin advisory", () => {
  it("names the role, configured and served models, and the reason", () => {
    const msg = formatModelPinAdvisory({
      role: "tech-lead",
      expected: "grok-4.7[effort=high]",
      actual: ["grok-4.7-medium"],
      reason: "effort_mismatch",
    })
    expect(msg).toContain("tech-lead")
    expect(msg).toContain("grok-4.7[effort=high]")
    expect(msg).toContain("grok-4.7-medium")
    expect(msg).toContain("effort_mismatch")
  })

  it("wraps the line and appends an optional note", () => {
    const line = formatModelPinAdvisoryLine({
      role: "simple",
      expected: "a",
      actual: [],
      reason: "base_mismatch",
      note: "preToolUse(Task) was unrecorded",
    })
    expect(line.startsWith("[model-pin-advisory: ")).toBe(true)
    expect(line.endsWith("]")).toBe(true)
    expect(line).toContain("(none observed)")
    expect(line).toContain("preToolUse(Task) was unrecorded")
  })
})

describe("model-pin.ts static imports", () => {
  it("stays free of the exporter, prompt assembly and probes", () => {
    const source = readFileSync(join(import.meta.dir, "model-pin.ts"), "utf8")
    const imports = source.split("\n").filter((line) => /^\s*(import|export)\b.*\bfrom\b|^\s*import\s+["']/.test(line) || /^\} from /.test(line))
    const joined = imports.join("\n")
    expect(joined).not.toMatch(/\.\/exporter/)
    expect(joined).not.toMatch(/prompt-assembly/)
    expect(source).not.toMatch(/probeGrokModels/)
    expect(source).not.toMatch(/from\s+["']\.\/exporter/)
  })
})
