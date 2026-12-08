import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runConfigAction } from "./config-service.ts"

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
})
