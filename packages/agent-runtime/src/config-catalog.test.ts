import { describe, expect, test } from "bun:test"
import { z } from "zod"

import {
  CONFIG_FIELDS,
  CONFIG_GROUPS,
  fieldDefault,
  resolveField,
  splitKey,
} from "./config-catalog.ts"
import { CONFIG_MODES, CONFIG_ROLES, CONFIG_TIERS, JanusPluginConfigSchema } from "./plugin-config.ts"

function unwrapObject(schema: z.ZodTypeAny): z.ZodObject<z.ZodRawShape> | undefined {
  let current: z.ZodTypeAny = schema
  while (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
    current = current instanceof z.ZodOptional ? current.unwrap() : current.removeDefault()
  }
  return current instanceof z.ZodObject ? current : undefined
}

describe("config catalog", () => {
  const shape = JanusPluginConfigSchema.shape

  test("every top-level schema key has a catalog entry", () => {
    for (const key of Object.keys(shape)) {
      expect(resolveField(key)?.field.key).toBe(key)
    }
  })

  test("every catalog entry is rooted in a schema key", () => {
    const topLevel = new Set(Object.keys(shape))
    for (const field of CONFIG_FIELDS) {
      expect(topLevel.has(splitKey(field.key)[0] ?? "")).toBe(true)
    }
  })

  test("every nested object child resolves", () => {
    for (const [key, schema] of Object.entries(shape)) {
      const object = unwrapObject(schema as z.ZodTypeAny)
      if (object === undefined) continue
      for (const [childKey, childSchema] of Object.entries(object.shape)) {
        const grandchild = unwrapObject(childSchema as z.ZodTypeAny)
        if (grandchild === undefined) {
          expect(resolveField(`${key}.${childKey}`)).toBeDefined()
          continue
        }
        for (const leaf of Object.keys(grandchild.shape)) {
          expect(resolveField(`${key}.${childKey}.${leaf}`)).toBeDefined()
        }
      }
    }
  })

  test("routing placeholders cover every mode, tier, and role", () => {
    for (const role of CONFIG_ROLES) {
      for (const mode of CONFIG_MODES) expect(resolveField(`mode_models.${mode}.${role}`)).toBeDefined()
      for (const tier of CONFIG_TIERS) expect(resolveField(`tier_models.${tier}.${role}`)).toBeDefined()
    }
    expect(resolveField("mode_models.unknown.code-engineer")).toBeUndefined()
    expect(resolveField("tier_models.deep.builder")).toBeUndefined()
  })

  test("every field belongs to a known group", () => {
    const groups = new Set(CONFIG_GROUPS.map((group) => group.id))
    for (const field of CONFIG_FIELDS) expect(groups.has(field.group)).toBe(true)
  })

  test("hyphenated role prefixes resolve to the underscore key", () => {
    expect(resolveField("tech-lead_model")?.path).toEqual(["tech_lead_model"])
    expect(resolveField("solution-reviewer_model")?.path).toEqual(["solution_reviewer_model"])
  })

  test("defaults come from the shipped constants", () => {
    const codeEngineer = resolveField("code_engineer_junior_model")
    expect(codeEngineer && fieldDefault(codeEngineer)).toBe("opencode-go/glm-5.3-flash")
    const cap = resolveField("tier_role_caps.deep.consultant_analyst")
    expect(cap && fieldDefault(cap)).toBe(3)
    // A tier-routed path has no shipped default; only the role scalar does.
    const fastCodeEngineer = resolveField("tier_models.fast.code-engineer-junior")
    expect(fastCodeEngineer && fieldDefault(fastCodeEngineer)).toBeUndefined()
    const deepCodeEngineer = resolveField("tier_models.deep.code-engineer-senior")
    expect(deepCodeEngineer && fieldDefault(deepCodeEngineer)).toBeUndefined()
  })

  test("context watermark fields expose the shipped block defaults", () => {
    // given // when // then
    expect(resolveField("context_watermark")?.field.group).toBe("team")
    expect(resolveField("context_watermark.enabled")?.field.group).toBe("team")
    expect(resolveField("context_watermark.warn_tokens")?.field.group).toBe("team")
    expect(resolveField("context_watermark.hard_ceiling_tokens")?.field.group).toBe("team")

    const block = resolveField("context_watermark")
    expect(block && fieldDefault(block)).toEqual({ enabled: true, warn_tokens: 250_000, hard_ceiling_tokens: 350_000 })
    const enabled = resolveField("context_watermark.enabled")
    expect(enabled && fieldDefault(enabled)).toBe(true)
    const warn = resolveField("context_watermark.warn_tokens")
    expect(warn && fieldDefault(warn)).toBe(250_000)
    const hard = resolveField("context_watermark.hard_ceiling_tokens")
    expect(hard && fieldDefault(hard)).toBe(350_000)

    for (const key of ["enabled", "warn_tokens", "hard_ceiling_tokens"]) {
      const field = resolveField(`context_watermark.${key}`)?.field
      expect(field?.seedParent).toEqual({
        key: "context_watermark",
        value: { enabled: true, warn_tokens: 250_000, hard_ceiling_tokens: 350_000 },
      })
    }
  })

  test("model_aliases is catalogued in the models group with a placeholder child", () => {
    const record = resolveField("model_aliases")
    expect(record?.field.group).toBe("models")
    expect(record?.field.type).toBe("record")
    const child = resolveField("model_aliases.llama370b")
    expect(child?.field.group).toBe("models")
    expect(child?.field.type).toBe("string")
    expect(child?.field.hotReload).toBe(true)
  })

  test("agent-name catalog defaults are the schema-resolved defaults", () => {
    const resolved = JanusPluginConfigSchema.parse({}) as Record<string, unknown>
    const roles = [...CONFIG_ROLES]
    expect(roles).toHaveLength(19)
    for (const role of roles) {
      const key = `${role.replaceAll("-", "_")}_agent`
      const field = resolveField(key)
      expect(field && fieldDefault(field)).toBe(resolved[key])
    }
    // The coding-lane rename is the concrete regression: the catalog must show
    // whatever the schema resolves, so a future rename cannot silently diverge.
    const codeEngineer = resolveField("code_engineer_junior_agent")
    expect(codeEngineer && fieldDefault(codeEngineer)).toBe(resolved["code_engineer_junior_agent"])
  })
})
