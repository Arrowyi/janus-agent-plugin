import { readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { AGENT_ROLES, normalizeModelKey } from "@janus-agent/agent-runtime"

import {
  GROK_BUILD_ADAPTER_FAMILY_MAP,
  GROK_BUILD_MODEL_CATALOG,
  GROK_BUILD_MODEL_DEFAULTS,
  GROK_BUILD_REVIEW_COUPLED_ROLE_PAIRS,
  checkGrokBuildModelDefaults,
  createGrokBuildModelIdentityResolver,
  GROK_BUILD_MODEL_IDENTITY_RESOLVER,
  probeGrokModels,
} from "./model-catalog.ts"

/** The shipped `assets/model-prompts` block keys, read from the repo itself. */
const SHIPPED_PROMPT_KEYS = new Set(
  readdirSync(join(import.meta.dir, "..", "..", "..", "assets", "model-prompts"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -3)),
)

describe("GROK_BUILD_MODEL_CATALOG", () => {
  it("carries only ids verified by design AF5 or an official docs.grok.com model page (none from memory)", () => {
    expect(new Set(GROK_BUILD_MODEL_CATALOG.map((e) => e.id))).toEqual(
      new Set([
        "claude-haiku-5-5",
        "claude-sonnet-5-5",
        "claude-sonnet-5-6",
        "claude-opus-5-6",
        "gemini-3.8-flash",
        "gemini-4-argon",
        "gemini-4-neon",
        "glm-5.3",
        "glm-5.3-flash",
        "grok-4.7",
        "gpt-6.2-sol",
        "composer-2.5",
      ]),
    )
    for (const entry of GROK_BUILD_MODEL_CATALOG) {
      expect(entry.evidence).toBe("verified-observed")
      expect(entry.promptKey).toBe(normalizeModelKey(entry.id))
    }
  })

  it("honestly flags prompt-block shipping against the real assets directory", () => {
    for (const entry of GROK_BUILD_MODEL_CATALOG) {
      expect(SHIPPED_PROMPT_KEYS.has(entry.promptKey)).toBe(entry.promptBlockShipped)
    }
  })

  it("publishes no DeepSeek or Kimi ids (no Grok Model IDs exist per design AF5)", () => {
    for (const entry of GROK_BUILD_MODEL_CATALOG) {
      expect(normalizeModelKey(entry.id).startsWith("deepseek")).toBe(false)
      expect(normalizeModelKey(entry.id).startsWith("kimi")).toBe(false)
    }
  })

  it("maps Kimi as a vendor family and leaves DeepSeek unmapped", () => {
    expect(GROK_BUILD_ADAPTER_FAMILY_MAP.kimi).toBe("kimi")
    expect(Object.keys(GROK_BUILD_ADAPTER_FAMILY_MAP)).not.toContain("deepseek")
  })
})

describe("GROK_BUILD_MODEL_DEFAULTS", () => {
  it("covers exactly the 19 roles", () => {
    expect(Object.keys(GROK_BUILD_MODEL_DEFAULTS).sort()).toEqual([...AGENT_ROLES].sort())
  })

  it("every default is a verified catalog id whose prompt block ships", () => {
    const shippedVerified = new Set(
      GROK_BUILD_MODEL_CATALOG.filter((e) => e.evidence === "verified-observed" && e.promptBlockShipped).map((e) => e.promptKey),
    )
    for (const [role, modelId] of Object.entries(GROK_BUILD_MODEL_DEFAULTS)) {
      expect(shippedVerified.has(normalizeModelKey(modelId))).toBe(true)
      // and the block really is on disk
      expect(SHIPPED_PROMPT_KEYS.has(normalizeModelKey(modelId))).toBe(true)
      expect(Object.hasOwn(GROK_BUILD_MODEL_DEFAULTS, role)).toBe(true)
    }
  })

  it("passes the export-time cross-family check with zero errors", () => {
    expect(checkGrokBuildModelDefaults()).toEqual([])
  })

  it("keeps every review-coupled pair in a different family", () => {
    for (const [executor, reviewer] of GROK_BUILD_REVIEW_COUPLED_ROLE_PAIRS) {
      const executorFamily = GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve(GROK_BUILD_MODEL_DEFAULTS[executor]).family
      const reviewerFamily = GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve(GROK_BUILD_MODEL_DEFAULTS[reviewer]).family
      expect(executorFamily).toBeDefined()
      expect(reviewerFamily).toBeDefined()
      expect(executorFamily).not.toEqual(reviewerFamily)
    }
  })

  it("resolves the expected families for the eight default ids", () => {
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("glm-5.3-flash").family).toBe("glm")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("glm-5.3").family).toBe("glm")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("gemini-3.8-flash").family).toBe("gemini")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("gemini-4-argon").family).toBe("gemini")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("gemini-4-neon").family).toBe("gemini")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("grok-4.7").family).toBe("grok")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("claude-haiku-5-5").family).toBe("claude")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("claude-sonnet-5-6").family).toBe("claude")
  })
})

describe("GROK_BUILD_MODEL_IDENTITY_RESOLVER", () => {
  it("treats auto/auto-smart/inherit as unpinned", () => {
    for (const raw of ["auto", "auto-smart", "inherit", "AUTO", " auto "]) {
      expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve(raw).isPinned).toBe(false)
    }
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("glm-5.3").isPinned).toBe(true)
  })

  it("leaves the family undefined on ids outside the strict native family map", () => {
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("some-unknown-model").family).toBeUndefined()
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("deepseek-v4.1-flash").family).toBeUndefined()
    // ...while mapped ids keep their vendor family
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("claude-opus-5-6").family).toBe("claude")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("claude-sonnet-5-5").family).toBe("claude")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("kimi-k3").family).toBe("kimi")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("kimi-k3.1-pro").family).toBe("kimi")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("gpt-6.2-sol").family).toBe("gpt")
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("composer-2.5").family).toBe("composer")
  })

  it("resolves prompt keys through normalizeModelKey onto shipped blocks", () => {
    for (const modelId of Object.values(GROK_BUILD_MODEL_DEFAULTS)) {
      const identity = GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve(modelId)
      expect(SHIPPED_PROMPT_KEYS.has(identity.promptKey)).toBe(true)
    }
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("claude-haiku-5-5").promptKey).toBe("claudehaiku55")
  })

  it("layers user aliases on promptKey without reclassifying the family", () => {
    const resolver = createGrokBuildModelIdentityResolver({ "glm-5.3-flash": "claude-sonnet-5-5" })
    const identity = resolver.resolve("glm-5.3-flash")
    expect(identity.promptKey).toBe("claudesonnet55")
    expect(identity.family).toBe("glm")
    // empty/absent aliases reuse the shipped constant
    expect(createGrokBuildModelIdentityResolver(undefined)).toBe(GROK_BUILD_MODEL_IDENTITY_RESOLVER)
  })
})

describe("probeGrokModels", () => {
  it("answers with model-like ids from the live CLI or the built-in catalog", () => {
    const probe = probeGrokModels()
    expect(probe.source === "live" || probe.source === "catalog").toBe(true)
    expect(probe.ids.length).toBeGreaterThan(0)
    for (const id of probe.ids) {
      expect(id.length).toBeGreaterThan(1)
      expect(id).toMatch(/^[a-z0-9][a-z0-9.:-]*$/i)
    }
    const verified = new Set(GROK_BUILD_MODEL_CATALOG.map((e) => e.id))
    if (probe.source === "catalog") {
      expect(new Set(probe.ids)).toEqual(verified)
    }
  })
})
