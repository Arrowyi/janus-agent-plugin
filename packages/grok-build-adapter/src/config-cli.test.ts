import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { runConfigAction } from "@janus-agent/agent-runtime"

import {
  buildConfigOptions,
  buildGrokConfigOptions,
  grokHiddenCatalog,
  runConfigCli,
  type ConfigCliDeps,
} from "./config-cli.ts"
import { GROK_BUILD_CLIENT_ID, GrokBuildConfigSchema } from "./config.ts"
import { exportGrok, type GrokExportContext } from "./exporter.ts"
import { createHookTestEnv, type HookTestEnv } from "./hook-test-support.ts"
import { GROK_BUILD_MODEL_DEFAULTS } from "./model-catalog.ts"

const BUN = "/opt/test/bin/bun"

let fixtures: HookTestEnv[] = []
afterEach(() => {
  for (const h of fixtures) h.cleanup()
  fixtures = []
})

type RunAction = typeof runConfigAction

interface Harness {
  readonly h: HookTestEnv
  readonly context: GrokExportContext
  readonly out: string[]
  readonly err: string[]
  readonly captured: { args: unknown; options: unknown }[]
  run(argv: string[], overrides?: Partial<ConfigCliDeps>): Promise<number>
  text(): string
}

function makeHarness(config?: unknown): Harness {
  const h = createHookTestEnv(config)
  fixtures.push(h)
  const installRoot = join(h.root, "install")
  mkdirSync(join(installRoot, "dist"), { recursive: true })
  writeFileSync(join(installRoot, "dist", "grok-hook-runner.js"), "//\n", "utf8")
  writeFileSync(join(installRoot, "dist", "memory-mcp-server.js"), "//\n", "utf8")
  const context: GrokExportContext = {
    env: h.env,
    cursorDir: h.cursorDir,
    installRoot,
    bunPath: BUN,
    directory: h.workspace,
  }
  const out: string[] = []
  const err: string[] = []
  const captured: { args: unknown; options: unknown }[] = []
  return {
    h,
    context,
    out,
    err,
    captured,
    run: (argv, overrides = {}) =>
      runConfigCli(argv, {
        env: h.env,
        out: (text) => out.push(text),
        err: (text) => err.push(text),
        context,
        ...overrides,
      }),
    text: () => [...out, ...err].join("\n"),
  }
}

function readText(path: string): string {
  return readFileSync(path, "utf8")
}

describe("janus-config — grok-build catalog surface", () => {
  it("hides every group and field that has no meaning on Grok", () => {
    const { hiddenFields, hiddenGroups } = grokHiddenCatalog()
    // `install` keeps its `$schema` field, so only the all-hidden groups drop out.
    expect([...hiddenGroups].sort()).toEqual(["roles", "routing"])
    expect(hiddenFields).toContain("install_commands")
    for (const key of ["janus_enabled", "tech_lead_agent", "mode_models", "writer_delegate_agent"]) {
      expect(hiddenFields).toContain(key)
    }
    for (const key of ["tech_lead_model", "code_reviewer_junior_model", "model_aliases", "writer_docs_roots", "memory_enabled"]) {
      expect(hiddenFields).not.toContain(key)
    }
  })

  it("renders the grok-build.jsonc catalog without the OpenCode-only groups", async () => {
    const harness = makeHarness()
    expect(await harness.run(["--client", "grok-build", "catalog"])).toBe(0)
    const text = harness.text()
    expect(text).toContain("grok-build.jsonc")
    expect(text).toContain("角色模型")
    expect(text).not.toContain("角色开关与名称")
    expect(text).not.toContain("高级模型路由")
    expect(text).not.toContain("install_commands")
  })

  it("feeds the picker the live/catalog model ids and the Grok defaults", async () => {
    const harness = makeHarness()
    expect(
      await harness.run(["--client", "grok-build", "pick", "tech_lead_model"], {
        probeModels: () => ({ source: "live", ids: ["glm-5.3", "glm-5.3-flash", "claude-haiku-5-5"] }),
      }),
    ).toBe(0)
    const text = harness.text()
    expect(text).toContain("模型选择: tech_lead_model")
    expect(text).toContain("当前: glm-5.3")
    expect(text).toContain("claude-haiku-5-5")
  })

  it("passes the strict Grok options: schema, defaults, resolver and a native-model validator", async () => {
    const harness = makeHarness({ model_aliases: { gemini38flash: "claudehaiku55" } })
    const options = await buildGrokConfigOptions(harness.h.env)
    expect(options.clientId).toBe(GROK_BUILD_CLIENT_ID)
    expect(options.schema).toBe(GrokBuildConfigSchema)
    expect(options.defaultModels).toBe(GROK_BUILD_MODEL_DEFAULTS)
    // The user's alias reaches the resolver (prompt key only; family stays gemini).
    expect(options.modelIdentityResolver?.resolve("gemini-3.8-flash")).toMatchObject({
      promptKey: "claudehaiku55",
      family: "gemini",
    })
    expect(options.modelValidator?.("opencode-go/glm-5.3")).toContain("bare native model ids")
    expect(options.modelValidator?.("auto-smart")).toContain("no concrete model")
    expect(options.modelValidator?.("glm-5.3")).toBeUndefined()
  })

  it("tells the picker user a bare native id is accepted (no mandatory provider/model shape)", async () => {
    const harness = makeHarness()
    expect(await harness.run(["--client", "grok-build", "pick", "tech_lead_model"], { probeModels: () => ({ source: "catalog", ids: ["glm-5.3"] }) })).toBe(0)
    expect(harness.text()).toContain("或直接给出模型 id")
    expect(harness.text()).not.toContain("provider/model")

    harness.out.length = 0
    expect(await harness.run(["--client", "grok-build", "describe", "tech_lead_model"])).toBe(0)
    expect(harness.text()).toContain("类型: 模型 id（由宿主校验）")
    expect(harness.text()).not.toContain("provider/model")
  })
})

describe("janus-config — opencode client uses the agent-runtime defaults only", () => {
  it("passes just the client id: no schema, defaults or identity resolver override", async () => {
    const harness = makeHarness()
    expect(await buildConfigOptions("opencode", harness.h.env)).toEqual({ clientId: "opencode" })

    const capture: RunAction = async (args, _env, options) => {
      harness.captured.push({ args, options })
      return "ok"
    }
    expect(await harness.run(["--client", "opencode", "get"], { runAction: capture })).toBe(0)
    expect(harness.captured).toHaveLength(1)
    expect(harness.captured[0]?.options).toEqual({ clientId: "opencode" })
  })

  it("keeps the package boundary: no OpenCode adapter import, deps are agent-runtime + zod only", () => {
    const source = readText(join(import.meta.dir, "config-cli.ts"))
    expect(source).not.toMatch(/from ["'][^"']*opencode-adapter/)
    expect(source).not.toContain("OPENCODE_MODEL_IDENTITY_RESOLVER")
    const pkg = JSON.parse(readText(join(import.meta.dir, "..", "package.json"))) as { dependencies: Record<string, string> }
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@janus-agent/agent-runtime", "zod"])
  })

  it("drives the real runner against opencode.jsonc and never touches ~/.cursor", async () => {
    const harness = makeHarness()
    expect(await harness.run(["--client", "opencode", "catalog"])).toBe(0)
    expect(harness.text()).toContain("opencode.jsonc")

    harness.out.length = 0
    const target = "opencode-go/glm-5.3"
    expect(await harness.run(["--client", "opencode", "set", "consultant_model", target])).toBe(0)
    expect(harness.text()).toContain("预览")
    expect(() => statSync(join(harness.h.configDir, "opencode.jsonc"))).toThrow()

    harness.out.length = 0
    expect(await harness.run(["--client", "opencode", "set", "consultant_model", target, "--apply"])).toBe(0)
    expect(readText(join(harness.h.configDir, "opencode.jsonc"))).toContain(target)
    expect(() => statSync(harness.h.cursorDir)).toThrow()
  })
})

describe("janus-config — grok-build apply auto-runs the export sync (design C3/F3)", () => {
  it("re-exports the agents after a real apply and reports the sync", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)
    const janusAgent = join(harness.h.cursorDir, "agents", "janus-agent-code-engineer-junior.md")
    expect(readText(janusAgent)).toContain("## Driving GLM-5.3-Flash")

    // Preview: nothing is written, nothing is re-exported.
    expect(await harness.run(["--client", "grok-build", "set", "model_aliases.glm53flash", "claudehaiku55"])).toBe(0)
    expect(readText(janusAgent)).toContain("## Driving GLM-5.3-Flash")
    expect(() => statSync(join(harness.h.configDir, "grok-build.jsonc"))).toThrow()

    harness.out.length = 0
    expect(
      await harness.run(["--client", "grok-build", "set", "model_aliases.glm53flash", "claudehaiku55", "--apply"]),
    ).toBe(0)
    expect(readText(join(harness.h.configDir, "grok-build.jsonc"))).toContain("claudehaiku55")
    expect(harness.text()).toContain("已自动同步 Grok Build 导出")
    expect(harness.text()).toContain("agents:   16 unchanged, 1 updated")
    const after = readText(janusAgent)
    expect(after).toContain("model: glm-5.3-flash\n")
    expect(after).toContain("## Driving Claude Haiku 5.5")
    expect(after).not.toContain("## Driving GLM-5.3-Flash")
  })

  it("sets <role>_model to a bare native id end to end: validator-accepted, applied, and synced", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)
    const agent = join(harness.h.cursorDir, "agents", "janus-agent-code-engineer-junior.md")
    expect(readText(agent)).toContain("model: glm-5.3-flash\n")

    // Preview: accepted by the host validator, shows the diff, writes nothing.
    expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", "glm-5.3"])).toBe(0)
    expect(harness.text()).toContain("code_engineer_junior_model")
    expect(harness.text()).not.toContain("provider/model")
    expect(() => statSync(join(harness.h.configDir, "grok-build.jsonc"))).toThrow()
    expect(readText(agent)).toContain("model: glm-5.3-flash\n")

    harness.out.length = 0
    expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", "glm-5.3", "--apply"])).toBe(0)
    expect(readText(join(harness.h.configDir, "grok-build.jsonc"))).toContain('"code_engineer_junior_model": "glm-5.3"')
    expect(harness.text()).toContain("已自动同步 Grok Build 导出")
    // The stale pin is gone: the exported agent carries the new model.
    expect(readText(agent)).toContain("model: glm-5.3\n")
    expect(readText(agent)).toContain("## Driving GLM-5.3")
    expect(readText(join(harness.h.cursorDir, "agents", "janus-agent-code-engineer-senior.md"))).toContain("model: glm-5.3\n")
  })

  it("the host validator still refuses slashed and unpinned ids before anything is written", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)
    for (const bad of ["opencode-go/glm-5.3", "auto-smart"]) {
      harness.out.length = 0
      // A validation-rejected --apply writes nothing and must fail the process.
      expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", bad, "--apply"])).toBe(1)
      expect(harness.text()).toContain("未通过校验")
    }
    expect(() => statSync(join(harness.h.configDir, "grok-build.jsonc"))).toThrow()
  })

  it("a validation-rejected preview also exits non-zero, while a clean preview and a no-op stay 0", async () => {
    const harness = makeHarness({})
    expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", "opencode-go/glm-5.3"])).toBe(1)
    expect(harness.text()).toContain("未通过校验")
    expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", "glm-5.3"])).toBe(0)
    // The shipped default value: nothing to change.
    expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", "glm-5.3-flash"])).toBe(0)
    expect(harness.text()).toContain("无改动")
  })

  it("rejects outer whitespace decoded from a quoted model value before anything is persisted", async () => {
    const harness = makeHarness()
    const options = await buildGrokConfigOptions(harness.h.env)
    expect(options.modelValidator?.(" glm-5.3 ")).toContain("whitespace")
    expect(options.modelValidator?.("glm-5.3 ")).toContain("whitespace")
    expect(options.modelValidator?.("glm-5.3")).toBeUndefined()

    for (const quoted of ['" glm-5.3 "', '"glm-5.3 "']) {
      harness.out.length = 0
      expect(await harness.run(["--client", "grok-build", "set", "code_engineer_junior_model", quoted, "--apply"])).toBe(1)
      expect(harness.text()).toContain("未通过校验")
    }
    expect(() => statSync(join(harness.h.configDir, "grok-build.jsonc"))).toThrow()
  })

  it("an invalid config makes `validate` exit non-zero; a valid one exits 0 (both clients)", async () => {
    const harness = makeHarness({ definitely_not_a_field: true })
    expect(await harness.run(["--client", "grok-build", "validate"])).toBe(1)
    expect(harness.text()).toContain("校验失败")

    const valid = makeHarness({ tech_lead_model: "glm-5.3" })
    expect(await valid.run(["--client", "grok-build", "validate"])).toBe(0)
    expect(valid.text()).toContain("配置有效")

    const opencode = makeHarness()
    writeFileSync(join(opencode.h.configDir, "opencode.jsonc"), JSON.stringify({ tech_lead_model: 5 }), "utf8")
    expect(await opencode.run(["--client", "opencode", "validate"])).toBe(1)
    expect(opencode.text()).toContain("校验失败")
  })

  it("a bare-id apply that sets a same-family pair writes, then the sync re-exports with an advisory warning", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)
    const reviewer = join(harness.h.cursorDir, "agents", "janus-agent-code-reviewer-junior.md")
    expect(readText(reviewer)).toContain("model: claude-haiku-5-5")
    expect(
      await harness.run(["--client", "grok-build", "set", "code_reviewer_junior_model", "glm-5.3-flash", "--apply"]),
    ).toBe(0)
    expect(readText(join(harness.h.configDir, "grok-build.jsonc"))).toContain("glm-5.3-flash")
    expect(harness.text()).toContain("warning:")
    expect(harness.text()).toContain('shares family "glm"')
    expect(readText(reviewer)).toContain("model: glm-5.3-flash")
  })

  it("a model change never leaves stale exported pins", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)
    const pin = (role: string): string =>
      /^model: (.+)$/m.exec(readText(join(harness.h.cursorDir, "agents", `janus-agent-${role}.md`)))?.[1] ?? ""
    expect(pin("tech-lead")).toBe("glm-5.3")

    // The runner writes the model change (the seam stands in for the editor so
    // this test stays about the sync wiring, not the editor's model format).
    const writeModel: RunAction = async () => {
      writeFileSync(
        join(harness.h.configDir, "grok-build.jsonc"),
        JSON.stringify({ tech_lead_model: "gemini-4-neon" }),
        "utf8",
      )
      return "已写入: tech_lead_model"
    }
    expect(await harness.run(["--client", "grok-build", "set", "tech_lead_model", "gemini-4-neon", "--apply"], { runAction: writeModel })).toBe(0)
    expect(pin("tech-lead")).toBe("gemini-4-neon")
    expect(pin("code-engineer-senior")).toBe("glm-5.3")
    // Hub prompts that list the tech-lead's model were re-assembled too.
    expect(harness.text()).toMatch(/agents: +\d+ updated, \d+ unchanged/)
    expect(readText(join(harness.h.cursorDir, "skills", "janus-skill-janus", "SKILL.md"))).toContain("`gemini-4-neon`")
  })

  it("export-time check: an unpinned model change exits 1, warns about stale pins, and leaves agents as they were", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)
    const before = readdirSync(join(harness.h.cursorDir, "agents")).map((name) => readText(join(harness.h.cursorDir, "agents", name)))

    const writeBad: RunAction = async () => {
      writeFileSync(
        join(harness.h.configDir, "grok-build.jsonc"),
        JSON.stringify({ code_reviewer_junior_model: "auto-smart" }),
        "utf8",
      )
      return "已写入: code_reviewer_junior_model"
    }
    expect(
      await harness.run(["--client", "grok-build", "set", "code_reviewer_junior_model", "auto-smart", "--apply"], { runAction: writeBad }),
    ).toBe(1)
    const err = harness.err.join("\n")
    expect(err).toContain("the exported pins may be stale")
    expect(err).toContain("is not pinned")
    expect(err).toContain("janus-grok sync")
    const after = readdirSync(join(harness.h.cursorDir, "agents")).map((name) => readText(join(harness.h.cursorDir, "agents", name)))
    expect(after).toEqual(before)
  })

  it("export-time check: a same-family model change via the seam syncs with an advisory warning", async () => {
    const harness = makeHarness()
    await exportGrok(harness.context)

    const writeSameFamily: RunAction = async () => {
      writeFileSync(
        join(harness.h.configDir, "grok-build.jsonc"),
        JSON.stringify({ code_reviewer_junior_model: "glm-5.3-flash" }),
        "utf8",
      )
      return "已写入: code_reviewer_junior_model"
    }
    expect(
      await harness.run(["--client", "grok-build", "set", "code_reviewer_junior_model", "glm-5.3-flash", "--apply"], {
        runAction: writeSameFamily,
      }),
    ).toBe(0)
    expect(harness.text()).toContain("warning:")
    expect(harness.text()).toContain('shares family "glm"')
    expect(readText(join(harness.h.cursorDir, "agents", "janus-agent-code-reviewer-junior.md"))).toContain("model: glm-5.3-flash")
  })

  it("does not sync on a preview, a no-op apply, or a failed write", async () => {
    const harness = makeHarness()
    const never: RunAction = async () => "已写入: nothing changed on disk"
    expect(await harness.run(["--client", "grok-build", "set", "memory_enabled", "true", "--apply"], { runAction: never })).toBe(0)
    expect(() => statSync(harness.h.cursorDir)).toThrow()

    const failing: RunAction = async (_args, _env, _options, report) => {
      report?.({ ok: false })
      return "Error: set 需要 key 和 value"
    }
    expect(await harness.run(["--client", "grok-build", "set", "--apply"], { runAction: failing })).toBe(1)
    expect(() => statSync(harness.h.cursorDir)).toThrow()
  })

  it("reads never trigger a sync, even with --apply on a read action", async () => {
    const harness = makeHarness()
    expect(await harness.run(["--client", "grok-build", "validate", "--apply"])).toBe(0)
    expect(() => statSync(harness.h.cursorDir)).toThrow()
  })
})

describe("janus-config — argument handling", () => {
  it("requires --client and a known action", async () => {
    const harness = makeHarness()
    expect(await harness.run(["catalog"])).toBe(2)
    expect(await harness.run(["--client", "grok-build"])).toBe(2)
    expect(await harness.run(["--client", "grok-build", "explode"])).toBe(2)
    expect(harness.err.join("\n")).toContain('unknown action "explode"')
  })

  it("rejects an unsupported client, a bad --mode/--page and unknown flags", async () => {
    const harness = makeHarness()
    expect(await harness.run(["--client", "vscode", "catalog"])).toBe(2)
    expect(harness.err.join("\n")).toContain('unsupported client "vscode"')
    expect(await harness.run(["--client", "grok-build", "pick", "tech_lead_model", "--mode", "weird"])).toBe(2)
    expect(await harness.run(["--client", "grok-build", "pick", "tech_lead_model", "--page", "0"])).toBe(2)
    expect(await harness.run(["--client", "grok-build", "catalog", "--wat"])).toBe(2)
  })

  it("--help exits 0; a runner Error result maps to exit 1", async () => {
    const harness = makeHarness()
    expect(await harness.run(["--help"])).toBe(0)
    expect(harness.text()).toContain("janus-config --client")
    harness.out.length = 0
    expect(await harness.run(["--client", "grok-build", "describe", "no_such_key"])).toBe(1)
    expect(harness.text()).toContain("Error:")
  })
})
