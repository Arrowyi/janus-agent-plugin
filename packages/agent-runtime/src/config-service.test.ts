import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runConfigAction as runConfigActionRaw, type ConfigActionArgs } from "./config-service.ts"

const CLIENT_ID = "test-client"

/** Every test file uses one explicit client id; the loader requires it. */
function runConfigAction(args: ConfigActionArgs, env: NodeJS.ProcessEnv) {
  return runConfigActionRaw(args, env, { clientId: CLIENT_ID })
}

let dir: string
let configPath: string
let env: NodeJS.ProcessEnv

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "janus-config-service-"))
  configPath = join(dir, "config.jsonc")
  env = { JANUS_CONFIG: configPath }
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("runConfigAction", () => {
  test("catalog overview lists the path and every group", async () => {
    const out = await runConfigAction({ action: "catalog" }, env)
    expect(out).toContain(configPath)
    expect(out).toContain("尚不存在")
    expect(out).toContain("1. 角色开关与名称")
    expect(out).toContain("9. 安装与其他")
    expect(out).toContain("10. Provider 密钥")
  })

  test("catalog by group number renders a field table with defaults", async () => {
    const out = await runConfigAction({ action: "catalog", key: "2" }, env)
    expect(out).toContain("| `code_engineer_junior_model` | \"opencode-go/glm-5.3-flash\"")
    expect(out).toContain("默认")
    expect(await runConfigAction({ action: "catalog", key: "nope" }, env)).toStartWith("Error:")
  })

  test("describe explains type, default, and placeholders", async () => {
    const out = await runConfigAction({ action: "describe", key: "mode_models.<mode>.<role>" }, env)
    expect(out).toContain("<mode> 可选: select, verify")
    const bool = await runConfigAction({ action: "describe", key: "memory_enabled" }, env)
    expect(bool).toContain("true（开）")
    expect(bool).toContain("重启 OpenCode")
  })

  test("set previews without writing, then writes with apply", async () => {
    const preview = await runConfigAction({ action: "set", key: "code_engineer_junior_model", value: "acme/x" }, env)
    expect(preview).toContain("尚未写入")
    expect(preview).toContain('code_engineer_junior_model: "opencode-go/glm-5.3-flash" -> "acme/x"')
    expect(existsSync(configPath)).toBe(false)

    const applied = await runConfigAction({ action: "set", key: "code_engineer_junior_model", value: "acme/x", apply: true }, env)
    expect(applied).toContain("已写入")
    expect(applied).toContain("回读校验: 通过")
    expect(applied).toContain(`rm "${configPath}"`)
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ code_engineer_junior_model: "acme/x" })

    const got = await runConfigAction({ action: "get", key: "code_engineer_junior_model" }, env)
    expect(got).toBe('code_engineer_junior_model = "acme/x"（用户设置）')
  })

  test("invalid values are refused even with apply", async () => {
    const out = await runConfigAction({ action: "set", key: "embedding.model", value: "m", apply: true }, env)
    expect(out).toContain("不能写入")
    expect(existsSync(configPath)).toBe(false)
  })

  test("unset and reset round-trip, with a backup rollback hint", async () => {
    await runConfigAction({ action: "set", key: "memory_enabled", value: "关", apply: true }, env)
    const unset = await runConfigAction({ action: "unset", key: "memory_enabled", apply: true }, env)
    expect(unset).toContain(`cp "${configPath}.bak" "${configPath}"`)
    expect(await runConfigAction({ action: "get" }, env)).toContain("没有自定义项")
    expect(await runConfigAction({ action: "reset" }, env)).toContain("无改动")
  })

  test("validate reports schema errors", async () => {
    await Bun.write(configPath, '{ "legacy": true }')
    expect(await runConfigAction({ action: "validate" }, env)).toContain("校验失败")
    expect(await runConfigAction({ action: "get" }, env)).toContain("legacy = true  ← 不在目录中")
  })

  test("model_prompts changes report hot reload", async () => {
    const out = await runConfigAction({ action: "set", key: "model_prompts.glm53", value: '""', apply: true }, env)
    expect(out).toContain("下一轮对话即生效")
  })

  test("validate reports removed legacy role keys with the seat replacements (QS1)", async () => {
    await Bun.write(configPath, '{ "author_reviewer_model": "a/b" }')
    const out = await runConfigAction({ action: "validate" }, env)
    expect(out).toContain("author_reviewer_junior_model")
    expect(out).toContain("author_reviewer_senior_model")
  })

  test("a deep tier model for a documentation seat is valid config (tier is a routing override)", async () => {
    await Bun.write(configPath, '{ "tier_models": { "deep": { "author-reviewer-senior": "a/b" } } }')
    expect(await runConfigAction({ action: "validate" }, env)).not.toContain("校验失败")
  })

  test("unknown keys keep the out-of-catalog refusal", async () => {
    expect(await runConfigAction({ action: "describe", key: "no_such_key" }, env)).toContain("未知配置项")
    expect(await runConfigAction({ action: "get", key: "no_such_key" }, env)).toContain("不在目录中的键")
    expect(await runConfigAction({ action: "set", key: "no_such_key", value: "x" }, env)).toContain("未知配置项")
  })

  test("model_aliases is a catalog record with a placeholder child (group models)", async () => {
    const out = await runConfigAction({ action: "describe", key: "model_aliases" }, env)
    expect(out).toContain("只改提示块键")
    const child = await runConfigAction({ action: "describe", key: "model_aliases.<model_key>" }, env)
    expect(child).toContain("<model_key>")
    expect(child).toContain("不改变厂商家族")
  })

  test("pick tier 1 renders role-tailored recommendations with badges", async () => {
    const out = await runConfigAction({ action: "pick", key: "code_engineer_junior_model" }, env)
    expect(out).toContain("模型选择: code_engineer_junior_model（角色 code-engineer-junior）")
    expect(out).toContain("1. opencode-go/glm-5.3-flash｜当前｜默认｜块:glm53flash")
    expect(out).toContain("claude-sonnet-5-5｜块:claudesonnet55｜跨家族")
    expect(out).toContain("p 按提供商分组")
    expect(await runConfigAction({ action: "pick", key: "memory_enabled" }, env)).toStartWith("Error:")
    expect(await runConfigAction({ action: "pick" }, env)).toStartWith("Error:")
  })

  test("pick groups candidates by provider and paginates search results 10 per page", async () => {
    const models = [
      ...Array.from({ length: 20 }, (_, i) => `acme/m${i + 1}`),
      ...Array.from({ length: 5 }, (_, i) => `zen/z${i + 1}`),
    ]
    const providers = await runConfigAction(
      { action: "pick", key: "code_engineer_junior_model", mode: "providers", models },
      env,
    )
    expect(providers).toContain("acme（20 个模型）")
    expect(providers).toContain("zen（5 个模型）")
    const page1 = await runConfigAction(
      { action: "pick", key: "code_engineer_junior_model", mode: "search", models, query: "acme", page: 1 },
      env,
    )
    expect(page1).toContain(`搜索 "acme"（20 个匹配）`)
    expect(page1).toContain("第 1/2 页")
    expect(page1).toContain("10. acme/m10")
    expect(page1).not.toContain("acme/m11")
    const page2 = await runConfigAction(
      { action: "pick", key: "code_engineer_junior_model", mode: "search", models, query: "acme", page: 2 },
      env,
    )
    expect(page2).toContain("11. acme/m11")
    expect(page2).toContain("第 2/2 页")
  })

  test("pick offers model_aliases only when the prompt block is missing", async () => {
    const miss = await runConfigAction(
      { action: "pick", key: "code_engineer_junior_model", mode: "search", models: ["acme/brand-new-model"], query: "brand" },
      env,
    )
    expect(miss).toContain("块:缺失")
    expect(miss).toContain("model_aliases.brandnewmodel")
    expect(miss).toContain("不改厂商家族")
    const hit = await runConfigAction(
      { action: "pick", key: "code_engineer_junior_model", mode: "search", models: ["opencode-go/glm-5.3-flash"], query: "glm" },
      env,
    )
    expect(hit).not.toContain("model_aliases.")
  })

  test("describe offers the alias borrow for a current model without a shipped block", async () => {
    await Bun.write(configPath, '{ "code_engineer_junior_model": "acme/brand-new-model" }')
    const out = await runConfigAction({ action: "describe", key: "code_engineer_junior_model" }, env)
    expect(out).toContain("提示块键: brandnewmodel")
    expect(out).toContain("model_aliases.brandnewmodel")
    const shipped = await runConfigAction({ action: "describe", key: "janus_model" }, env)
    expect(shipped).toContain("提示块键: glm53flash")
    expect(shipped).not.toContain("model_aliases.")
  })

  test("host hiddenGroups / hiddenFields prune the surface", async () => {
    const out = await runConfigActionRaw({ action: "catalog" }, env, {
      clientId: CLIENT_ID,
      hiddenGroups: ["writer", "simple"],
      hiddenFields: ["subagent_steps"],
    })
    expect(out).not.toContain("[writer]")
    expect(out).not.toContain("[simple]")
    const team = await runConfigActionRaw({ action: "catalog", key: "team" }, env, {
      clientId: CLIENT_ID,
      hiddenFields: ["subagent_steps"],
    })
    expect(team).not.toContain("subagent_steps")
    expect(team).toContain("context_watermark")
  })

  test("modelIdentityResolver annotates a model field with its prompt key and family", async () => {
    const { createModelIdentityResolver } = await import("./model-identity.ts")
    const out = await runConfigActionRaw({ action: "describe", key: "code_engineer_junior_model" }, env, {
      clientId: CLIENT_ID,
      modelIdentityResolver: createModelIdentityResolver({ adapterFamilyMap: { glm: "glm" } }),
    })
    expect(out).toContain("提示块键: glm53flash")
    expect(out).toContain("厂商家族: glm")
  })

  test("refuses set/apply under the legacy fail-closed state and creates no client file", async () => {
    const root = await mkdtemp(join(tmpdir(), "janus-config-legacy-write-"))
    const configHome = join(root, "xdg")
    const configDir = join(configHome, "janus-agent")
    const legacyPath = join(configDir, "config.jsonc")
    const clientPath = join(configDir, `${CLIENT_ID}.jsonc`)
    await Bun.write(legacyPath, '{ "memory_enabled": false }')
    const legacyEnv: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: configHome }
    try {
      const preview = await runConfigActionRaw(
        { action: "set", key: "subagent_steps", value: "7" },
        legacyEnv,
        { clientId: CLIENT_ID },
      )
      expect(preview).toContain("Error:")
      expect(preview).toContain(legacyPath)
      expect(preview).toContain(clientPath)

      const applied = await runConfigActionRaw(
        { action: "set", key: "subagent_steps", value: "7", apply: true },
        legacyEnv,
        { clientId: CLIENT_ID },
      )
      expect(applied).toContain("Error:")
      expect(applied).toContain(legacyPath)
      expect(applied).toContain(clientPath)
      expect(existsSync(clientPath)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
