import { describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  MODEL_DEFAULTS,
  normalizeModelKey,
  resolveAsset,
  resolveModelFamily,
} from "@janus-agent/agent-runtime"

import {
  createOpencodeModelIdentityResolver,
  loadOpencodeModelIdentityResolver,
  OPENCODE_MODEL_IDENTITY_RESOLVER,
  OPENCODE_PROMPT_ALIASES,
} from "./model-aliases.ts"

/** The OpenCode vendor family every shipped default must resolve to. */
const SHIPPED_FAMILY: Readonly<Record<string, string>> = {
  "opencode-go/glm-5.3-flash": "glm",
  "opencode-go/glm-5.3": "glm",
  "opencode-go/deepseek-v4.1-flash": "deepseek",
  "opencode-go/gemini-4-argon": "gemini",
  "opencode/claude-sonnet-5-5": "anthropic",
  "opencode-go/claude-haiku-5-5": "anthropic",
  "opencode-go/grok-4.7": "xai",
  "opencode-go/kimi-k3.1-pro": "kimi",
}

const SHIPPED_MODELS = [...new Set(Object.values(MODEL_DEFAULTS))]

describe("OPENCODE_MODEL_IDENTITY_RESOLVER", () => {
  it("resolves every shipped default to its shipped prompt block and its OpenCode vendor family", () => {
    for (const model of SHIPPED_MODELS) {
      const identity = OPENCODE_MODEL_IDENTITY_RESOLVER.resolve(model)
      expect(identity.promptKey).toBe(normalizeModelKey(model))
      expect(identity.promptMatchSource).toBe("normalized")
      expect(identity.isPinned).toBe(true)
      expect(identity.family).toBe(SHIPPED_FAMILY[model])
      // The canonical prompt key names a shipped `assets/model-prompts` block.
      expect(existsSync(resolveAsset(`model-prompts/${identity.promptKey}.md`))).toBe(true)
      // The key is provider-independent: any gateway prefix yields the same block.
      const bare = model.slice(model.indexOf("/") + 1)
      expect(normalizeModelKey(`any-gateway/${bare}`)).toBe(identity.promptKey)
    }
  })

  it("keeps exact family parity with the dispatch guard's vendor table", () => {
    for (const model of SHIPPED_MODELS) {
      expect(OPENCODE_MODEL_IDENTITY_RESOLVER.resolve(model).family).toBe(resolveModelFamily(model))
    }
  })

  it("keeps model_aliases decoupled from the vendor family for every shipped default", () => {
    // A llama model borrows the GLM prompt block through model_aliases: the
    // promptKey follows the borrow, the family never reclassifies.
    const resolver = createOpencodeModelIdentityResolver({ llama370b: "glm53" })
    const identity = resolver.resolve("ollama/llama-3-70b")
    expect(identity.promptKey).toBe("glm53")
    expect(identity.promptMatchSource).toBe("user_alias")
    expect(identity.family).toBe(resolveModelFamily("ollama/llama-3-70b"))
    expect(identity.family).not.toBe(OPENCODE_MODEL_IDENTITY_RESOLVER.resolve("opencode-go/glm-5.3").family)
    for (const model of SHIPPED_MODELS) {
      expect(resolver.resolve(model).family).toBe(OPENCODE_MODEL_IDENTITY_RESOLVER.resolve(model).family)
    }
  })

  it("reuses the shipped resolver when no user aliases are supplied", () => {
    expect(createOpencodeModelIdentityResolver(undefined)).toBe(OPENCODE_MODEL_IDENTITY_RESOLVER)
    expect(createOpencodeModelIdentityResolver({})).toBe(OPENCODE_MODEL_IDENTITY_RESOLVER)
  })

  it("resolves bracketed variants through the shipped layers only", () => {
    expect(OPENCODE_PROMPT_ALIASES).toEqual({})
    const identity = OPENCODE_MODEL_IDENTITY_RESOLVER.resolve("opencode/claude-sonnet-5-5[effort=high]")
    expect(identity.promptKey).toBe("claudesonnet55")
    expect(identity.family).toBe("anthropic")
  })
})

describe("loadOpencodeModelIdentityResolver", () => {
  it("layers the user's model_aliases from the per-client config", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-model-aliases-"))
    try {
      const configDir = join(root, "janus-agent")
      mkdirSync(configDir, { recursive: true })
      writeFileSync(
        join(configDir, "opencode.jsonc"),
        '{ "model_aliases": { "brandnewmodel": "glm53" } }',
        "utf8",
      )
      const resolver = await loadOpencodeModelIdentityResolver({ XDG_CONFIG_HOME: root }, "opencode")
      const identity = resolver.resolve("acme/brand-new-model")
      expect(identity.promptKey).toBe("glm53")
      expect(identity.promptMatchSource).toBe("user_alias")
      expect(identity.family).toBe(resolveModelFamily("acme/brand-new-model"))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("falls back to the shipped resolver when the config is missing, legacy-blocked, or has no aliases", async () => {
    const root = mkdtempSync(join(tmpdir(), "janus-model-aliases-open-"))
    try {
      expect(await loadOpencodeModelIdentityResolver({ XDG_CONFIG_HOME: root }, "opencode")).toBe(
        OPENCODE_MODEL_IDENTITY_RESOLVER,
      )
      const configDir = join(root, "janus-agent")
      mkdirSync(configDir, { recursive: true })
      // Legacy fail-closed: no per-client file, only the legacy one.
      writeFileSync(join(configDir, "config.jsonc"), '{ "memory_enabled": false }', "utf8")
      expect(await loadOpencodeModelIdentityResolver({ XDG_CONFIG_HOME: root }, "opencode")).toBe(
        OPENCODE_MODEL_IDENTITY_RESOLVER,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
