import { describe, expect, it } from "bun:test"

import {
  createModelIdentityResolver,
  normalizeModelKey,
  type ModelIdentityResolverOptions,
} from "./model-identity.ts"

describe("normalizeModelKey", () => {
  it("strips the provider prefix, lowercases, and keeps only alphanumerics", () => {
    expect(normalizeModelKey("opencode-go/deepseek-v4.1-flash")).toBe("deepseekv41flash")
    expect(normalizeModelKey("deepseek/deepseek-v4-pro")).toBe("deepseekv4pro")
    expect(normalizeModelKey("opencode/claude-sonnet-5-5")).toBe("claudesonnet55")
    expect(normalizeModelKey("DeepSeek-V4-Pro")).toBe("deepseekv4pro")
  })

  it("strips square-bracketed groups before the provider split", () => {
    expect(normalizeModelKey("claude-sonnet-5-5[effort=high]")).toBe("claudesonnet55")
    // A bracketed group that itself contains a slash must not confuse the
    // provider split: the bracket is removed first.
    expect(normalizeModelKey("vendor/claude[tag/with/slash]-sonnet")).toBe("claudesonnet")
    expect(normalizeModelKey("vendor/model[a][b]")).toBe("model")
  })

  it("strips only the allowlisted routing suffixes, case-insensitively", () => {
    for (const suffix of [
      "free",
      "beta",
      "exacto",
      "nitro",
      "floor",
      "online",
      "thinking",
      "extended",
      "FREE",
      "Thinking",
    ]) {
      expect(normalizeModelKey(`openrouter/meta/llama-3-70b:${suffix}`)).toBe("llama370b")
    }
  })

  it("preserves size tags such as :8b and :70b", () => {
    expect(normalizeModelKey("ollama/llama3:8b")).toBe("llama38b")
    expect(normalizeModelKey("ollama/llama3:70b")).toBe("llama370b")
    expect(normalizeModelKey("llama3:8b:free")).toBe("llama38b")
  })

  it("strips stacked allowlisted suffixes", () => {
    expect(normalizeModelKey("provider/model:thinking:free")).toBe("model")
  })

  it("returns an empty key for an empty id", () => {
    expect(normalizeModelKey("")).toBe("")
  })
})

function resolver(options: ModelIdentityResolverOptions = {}) {
  return createModelIdentityResolver(options)
}

describe("createModelIdentityResolver", () => {
  it("resolves promptKey model_aliases > adapter aliases > normalizeModelKey", () => {
    const identity = resolver({
      userAliases: { "vendor/model-x": "glm53" },
      adapterPromptAliases: { "vendor/model-y": "gemini4argon" },
    })

    const aliased = identity.resolve("vendor/model-x")
    expect(aliased.promptKey).toBe("glm53")
    expect(aliased.promptMatchSource).toBe("user_alias")

    const adapterOnly = identity.resolve("vendor/model-y")
    expect(adapterOnly.promptKey).toBe("gemini4argon")
    expect(adapterOnly.promptMatchSource).toBe("adapter_alias")

    const normalized = identity.resolve("vendor/model-z")
    expect(normalized.promptKey).toBe("modelz")
    expect(normalized.promptMatchSource).toBe("normalized")
  })

  it("looks aliases up by raw id or normalized key and normalizes alias values", () => {
    const byRaw = resolver({ userAliases: { "opencode-go/glm-5.3": "opencode/claude-sonnet-5-5" } })
    expect(byRaw.resolve("opencode-go/glm-5.3").promptKey).toBe("claudesonnet55")

    const byNormalized = resolver({ userAliases: { glm53: "gemini4argon" } })
    expect(byNormalized.resolve("opencode-go/glm-5.3").promptKey).toBe("gemini4argon")
  })

  it("takes family from the adapter vendor map only; aliases cannot reclassify it", () => {
    const identity = resolver({
      adapterFamilyMap: { claude: "anthropic", glm: "glm" },
      // A llama model borrowing the GLM prompt block must stay a llama family.
      userAliases: { llama370b: "glm53" },
    })

    const llama = identity.resolve("ollama/llama-3-70b")
    expect(llama.promptKey).toBe("glm53")
    expect(llama.family).toBe("llama370b")
    expect(llama.family).not.toBe("glm")

    expect(identity.resolve("opencode-go/glm-5.3").family).toBe("glm")
    expect(identity.resolve("opencode/claude-sonnet-5-5").family).toBe("anthropic")
  })

  it("leaves the family undefined under strictFamily when the vendor map has no match", () => {
    const identity = resolver({ adapterFamilyMap: { glm: "glm" }, strictFamily: true })
    expect(identity.resolve("opencode-go/glm-5.3").family).toBe("glm")
    expect(identity.resolve("opencode/unknown-model").family).toBeUndefined()
  })

  it("marks auto/inherit-style variants unpinned and concrete models pinned", () => {
    const identity = resolver()
    for (const variant of ["auto", "auto-smart", "inherit", "AUTO", ""]) {
      expect(identity.resolve(variant).isPinned).toBe(false)
    }
    expect(identity.resolve("opencode-go/glm-5.3").isPinned).toBe(true)
  })

  it("honors a custom isUnpinnedModel predicate over the built-in set", () => {
    const identity = resolver({ isUnpinnedModel: (raw) => raw === "fixture" })
    expect(identity.resolve("fixture").isPinned).toBe(false)
    // The built-in auto/inherit detection is replaced by the predicate.
    expect(identity.resolve("auto").isPinned).toBe(true)
  })

  it("keeps the raw model id untouched", () => {
    const raw = "opencode-go/deepseek-v4.1-flash"
    expect(resolver().resolve(raw).raw).toBe(raw)
  })

  it("is callable directly and via .resolve with identical results", () => {
    const identity = resolver({ adapterFamilyMap: { glm: "glm" } })
    expect(identity("opencode-go/glm-5.3")).toEqual(identity.resolve("opencode-go/glm-5.3"))
  })

  it("ignores Object.prototype names in an ordinary alias record", () => {
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const identity = resolver({ userAliases: {}, adapterPromptAliases: {} }).resolve(id)
      expect(identity.promptMatchSource).toBe("normalized")
      expect(typeof identity.promptKey).toBe("string")
    }
    expect(resolver({ userAliases: {} }).resolve("constructor").promptKey).toBe("constructor")
    expect(resolver({ userAliases: {} }).resolve("__proto__").promptKey).toBe("proto")
  })

  it("honors an own alias keyed by a prototype-colliding name", () => {
    const aliases: Record<string, string> = Object.create(null) as Record<string, string>
    aliases["constructor"] = "glm53"
    aliases["__proto__"] = "gemini4argon"
    const identity = resolver({ userAliases: aliases })
    expect(identity.resolve("constructor").promptKey).toBe("glm53")
    expect(identity.resolve("__proto__").promptKey).toBe("gemini4argon")
  })
})
