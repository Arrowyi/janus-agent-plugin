import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { join, relative } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { AGENT_ROLES, computeProjectId, normalizeModelKey, type AgentRoleKey } from "@janus-agent/agent-runtime"

import {
  GROK_ENTRY_SKILL_ROLES,
  GROK_EXPORTED_AGENT_ROLES,
  GROK_GENERATED_FINGERPRINT,
  GROK_MEMORY_MCP_SERVER_NAME,
  GrokExportError,
  checkExportedRoleModels,
  exportGrok,
  grokAgentName,
  grokEntrySkillName,
  inspectGrokInstall,
  isNativeReadonlyRole,
  mergeGrokHooks,
  resolveGrokExportContext,
  resolveGrokRoleModels,
  resolveInstallRoot,
  uninstallGrok,
  type GrokExportContext,
} from "./exporter.ts"
import { GrokBuildConfigSchema } from "./config.ts"
import { createHookTestEnv, type HookTestEnv } from "./hook-test-support.ts"
import { GROK_BUILD_MODEL_DEFAULTS, GROK_BUILD_MODEL_IDENTITY_RESOLVER } from "./model-catalog.ts"
import { GrokToolMapFileSchema, readGrokToolMap, resolveGrokToolMapPath } from "./tool-map.ts"

const BUN = "/opt/test/bin/bun"
const REPO_ASSETS = join(import.meta.dir, "..", "..", "..", "assets")

interface Fixture {
  readonly h: HookTestEnv
  readonly installRoot: string
  readonly ctx: GrokExportContext
}

let fixtures: HookTestEnv[] = []

function makeFixture(config?: unknown, overrides: Partial<GrokExportContext> = {}): Fixture {
  const h = createHookTestEnv(config)
  fixtures.push(h)
  const installRoot = join(h.root, "install")
  mkdirSync(join(installRoot, "dist"), { recursive: true })
  writeFileSync(join(installRoot, "dist", "grok-hook-runner.js"), "// runner\n", "utf8")
  writeFileSync(join(installRoot, "dist", "memory-mcp-server.js"), "// memory\n", "utf8")
  const ctx: GrokExportContext = {
    env: h.env,
    cursorDir: h.cursorDir,
    installRoot,
    bunPath: BUN,
    directory: h.workspace,
    ...overrides,
  }
  return { h, installRoot, ctx }
}

afterEach(() => {
  for (const h of fixtures) h.cleanup()
  fixtures = []
})

/** Every file under `dir` as `relativePath -> content`. */
function readTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string): void => {
    let names: string[]
    try {
      names = readdirSync(current)
    } catch {
      return
    }
    for (const name of names.sort()) {
      const path = join(current, name)
      if (statSync(path).isDirectory()) walk(path)
      else out[relative(dir, path)] = readFileSync(path, "utf8")
    }
  }
  walk(dir)
  return out
}

const FOREIGN_MCP = {
  mcpServers: {
    alpha: { command: "npx", args: ["-y", "alpha-mcp"] },
    beta: { url: "https://beta.example/mcp" },
    gamma: { command: "/usr/bin/gamma", env: { TOKEN: "x" } },
    delta: { command: "delta" },
    epsilon: { command: "epsilon", args: [] },
    zeta: { url: "https://zeta.example/sse", headers: { a: "b" } },
  },
  extraTopLevel: true,
}

const FOREIGN_HOOKS = {
  version: 1,
  hooks: {
    beforeShellExecution: [{ command: "./audit.sh" }],
    preToolUse: [{ command: "./foreign-guard.sh", matcher: "Write", failClosed: true, timeout: 3 }],
  },
}

function seedForeign(cursorDir: string): void {
  mkdirSync(join(cursorDir, "skills", "docanchor"), { recursive: true })
  mkdirSync(join(cursorDir, "skills", "topicdock"), { recursive: true })
  mkdirSync(join(cursorDir, "commands"), { recursive: true })
  mkdirSync(join(cursorDir, "agents"), { recursive: true })
  writeFileSync(join(cursorDir, "skills", "docanchor", "SKILL.md"), "docanchor skill\n", "utf8")
  writeFileSync(join(cursorDir, "skills", "topicdock", "SKILL.md"), "topicdock skill\n", "utf8")
  writeFileSync(join(cursorDir, "commands", "my-command.md"), "my command\n", "utf8")
  writeFileSync(join(cursorDir, "agents", "my-agent.md"), "my agent\n", "utf8")
  writeFileSync(join(cursorDir, "mcp.json"), `${JSON.stringify(FOREIGN_MCP, null, 2)}\n`, "utf8")
  writeFileSync(join(cursorDir, "hooks.json"), `${JSON.stringify(FOREIGN_HOOKS, null, 2)}\n`, "utf8")
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

/** The same canonical hash the exporter records for a hook entry (sorted-key JSON, sha256). */
function canonicalEntryHash(value: unknown): string {
  const canonical = (input: unknown): string => {
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`
    if (typeof input === "object" && input !== null) {
      return `{${Object.keys(input as object)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical((input as Record<string, unknown>)[key])}`)
        .join(",")}}`
    }
    return JSON.stringify(input) ?? "null"
  }
  return createHash("sha256").update(canonical(value), "utf8").digest("hex")
}

describe("exportGrok — exported surface", () => {
  it("exports 17 pinned janus-agent-* agents (the dispatch roles) assembled with the native dispatch profile", async () => {
    const { ctx, h } = makeFixture()
    const result = await exportGrok(ctx)

    expect(GROK_EXPORTED_AGENT_ROLES).toHaveLength(17)
    expect(GROK_EXPORTED_AGENT_ROLES).not.toContain("janus")
    expect(GROK_EXPORTED_AGENT_ROLES).not.toContain("architect")
    expect(result.agents.filter((o) => o.status === "created")).toHaveLength(17)
    const files = readdirSync(join(h.cursorDir, "agents")).sort()
    expect(files).toEqual(GROK_EXPORTED_AGENT_ROLES.map((role) => `${grokAgentName(role)}.md`).sort())

    for (const role of GROK_EXPORTED_AGENT_ROLES) {
      const text = readFileSync(join(h.cursorDir, "agents", `janus-agent-${role}.md`), "utf8")
      expect(text.startsWith("---\n")).toBe(true)
      expect(text).toContain(`name: janus-agent-${role}\n`)
      expect(text).toContain(`model: ${GROK_BUILD_MODEL_DEFAULTS[role]}\n`)
      expect(text).toContain(GROK_GENERATED_FINGERPRINT)
      // The model-adaptation block is baked inline (no per-turn hook on Grok).
      expect(text).toContain("## Driving ")
    }

    const techLead = readFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "utf8")
    expect(techLead).toContain("## Runtime Bindings (injected by grok-build-adapter)")
    // dispatch-native.md grammar: per-role legal anchored line-1 headers.
    expect(techLead).toContain("[janus-dispatch: protocol=code_plan_review reviews_job_ids=<ids>]")
    expect(techLead).toContain("[janus-dispatch: protocol=code_plan_review stage=plan]")
    expect(techLead).toContain("[janus-dispatch: stage=outline|unit|reader|final reviews_job_ids=<ids>]")
    // Hub prompts address the native subagent types, not OpenCode agent names.
    expect(techLead).toContain("`janus-agent-code-engineer-junior`")
    expect(techLead).toContain("`glm-5.3-flash`")
    expect(techLead).not.toContain("opencode-go/")
  })

  it("keeps model syntax out of the exported janus-agent-tech-lead.md body (frontmatter pin only)", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const text = readFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "utf8")
    const body = text.replace(/^---\n[\s\S]*?\n---\n/, "")
    // The static frontmatter `model: <id>` pin is legitimate (asserted above); the
    // body itself carries no model pin line and no per-dispatch model override syntax.
    expect(body).not.toMatch(/^model:/m)
    expect(body).not.toMatch(/janus_dispatch(?:_continue)?\s*\([^)]*\bmodel\b/)
  })

  it("bakes the Task.model slug guidance and the pin-advisory relay into the exported hub prompt", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const text = readFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "utf8")
    expect(text).toContain("On every fresh `janus-agent-*` Task launch")
    expect(text).toContain("`<available_subagent_models>`")
    expect(text).toContain("Pass that slug as `Task.model`")
    expect(text).toContain("Always omit `Task.model` on `resume`")
    expect(text).toContain("no ad-hoc per-dispatch model override or escalation")
    expect(text).toContain("`[model-pin-advisory: ...]`")
    expect(text).toContain("relay that notice in the user-facing report you deliver next")
  })

  it("sets readonly only for seats with no write or shell surface", () => {
    expect(isNativeReadonlyRole("solution-reviewer")).toBe(true)
    expect(isNativeReadonlyRole("code-reviewer-senior")).toBe(true)
    expect(isNativeReadonlyRole("common-explorer")).toBe(true)
    // tech-lead writes plan.md under the design dir and runs the controller shell.
    expect(isNativeReadonlyRole("tech-lead")).toBe(false)
    expect(isNativeReadonlyRole("code-engineer-junior")).toBe(false)
    expect(isNativeReadonlyRole("author-writer-senior")).toBe(false)
    expect(isNativeReadonlyRole("architect")).toBe(false)

    // The full 19-role matrix: the 9 read-only leaves are true, everything
    // else (6 primaries, both author-writer seats, both code-engineer seats)
    // is false. The system-tmpdir grant landed only on the primaries, so it
    // must not flip any read-only leaf (the leaves' design/author grants are
    // read-only, `edit: "deny"`).
    const READONLY_LEAVES = [
      "common-explorer",
      "consultant-analyst",
      "consultant-critic",
      "consultant-auditor",
      "solution-reviewer",
      "code-reviewer-junior",
      "code-reviewer-senior",
      "author-reviewer-junior",
      "author-reviewer-senior",
    ] as const
    const WRITABLE_ROLES = [
      "janus",
      "simple",
      "consultant",
      "architect",
      "tech-lead",
      "author",
      "author-writer-junior",
      "author-writer-senior",
      "code-engineer-junior",
      "code-engineer-senior",
    ] as const
    for (const role of READONLY_LEAVES) expect(isNativeReadonlyRole(role)).toBe(true)
    for (const role of WRITABLE_ROLES) expect(isNativeReadonlyRole(role)).toBe(false)
  })

  it("renders readonly: true in frontmatter exactly for the readonly seats", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    for (const role of GROK_EXPORTED_AGENT_ROLES) {
      const text = readFileSync(join(h.cursorDir, "agents", `janus-agent-${role}.md`), "utf8")
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ""
      expect(frontmatter.includes("readonly: true")).toBe(isNativeReadonlyRole(role))
    }
  })

  it("exports the entry seats as user-invoked janus-skill-* skills with a Custom Mode badge", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)

    const skillDirs = readdirSync(join(h.cursorDir, "skills")).filter((name) => name.startsWith("janus-")).sort()
    expect(skillDirs).toEqual(GROK_ENTRY_SKILL_ROLES.map((role) => grokEntrySkillName(role)).sort())
    expect(skillDirs).toEqual([
      "janus-skill-architect",
      "janus-skill-author",
      "janus-skill-consultant",
      "janus-skill-janus",
      "janus-skill-simple",
    ])
    for (const role of GROK_ENTRY_SKILL_ROLES) {
      const text = readFileSync(join(h.cursorDir, "skills", `janus-skill-${role}`, "SKILL.md"), "utf8")
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ""
      expect(frontmatter).toContain(`name: janus-skill-${role}\n`)
      expect(frontmatter).toMatch(/^description: ".+"$/m)
      expect(frontmatter).toContain("disable-model-invocation: true")
      expect(frontmatter).toMatch(/^icon: [a-z-]+$/m)
      expect(frontmatter).toMatch(/^color: [a-z]+$/m)
      expect(frontmatter).not.toMatch(/^model:/m)
      expect(text).toContain(GROK_GENERATED_FINGERPRINT)
      // The main chat's model is the user's pick: no baked adaptation block.
      expect(text).not.toContain("## Driving ")
    }

    const architect = readFileSync(join(h.cursorDir, "skills", "janus-skill-architect", "SKILL.md"), "utf8")
    // Hub prompts address the native subagent types of the dispatch roles.
    expect(architect).toContain("`janus-agent-tech-lead`")
    expect(architect).not.toContain("`janus-tech-lead`")
    // The handoff bindings carry the resolved seat models.
    expect(architect).toMatch(/Implementation handoff: `tech-lead` \(`janus-agent-tech-lead`, `[^`]+`\)/)
    expect(architect).toMatch(/Documentation handoff: `author` \(`janus-agent-author`, `[^`]+`\)/)
    const simple = readFileSync(join(h.cursorDir, "skills", "janus-skill-simple", "SKILL.md"), "utf8")
    // An entry-only seat is named by its entry skill.
    expect(simple).toContain("`janus-skill-architect`")
    expect(simple).not.toContain("`janus-agent-architect`")
  })

  it("exports the config/models operations commands and the three consultation skills", async () => {
    const { ctx, h, installRoot } = makeFixture()
    const result = await exportGrok(ctx)

    const commands = readdirSync(join(h.cursorDir, "commands")).sort()
    expect(commands).toEqual(["janus-config.md", "janus-models.md"])
    const config = readFileSync(join(h.cursorDir, "commands", "janus-config.md"), "utf8")
    expect(config).toContain(GROK_GENERATED_FINGERPRINT)
    expect(config).toContain(`${BUN} ${installRoot}/dist/janus-config.js --client grok-build`)
    const models = readFileSync(join(h.cursorDir, "commands", "janus-models.md"), "utf8")
    expect(models).toContain(`${installRoot}/dist/janus-grok.js models`)

    for (const skill of ["consultation", "consultation-design", "consultation-doc"]) {
      expect(readFileSync(join(h.cursorDir, "skills", skill, "SKILL.md"), "utf8")).toBe(
        readFileSync(join(REPO_ASSETS, "skills", skill, "SKILL.md"), "utf8"),
      )
    }
    expect(result.skills.every((o) => o.status === "created")).toBe(true)
    expect(result.skills).toHaveLength(3 + GROK_ENTRY_SKILL_ROLES.length)
  })

  it("retires a pre-rename export: old janus-<role> agents and entry commands go, foreign files stay", async () => {
    const { ctx, h } = makeFixture()
    const legacy = (body: string): string => `${GROK_GENERATED_FINGERPRINT}\n${body}\n`
    mkdirSync(join(h.cursorDir, "agents"), { recursive: true })
    mkdirSync(join(h.cursorDir, "commands"), { recursive: true })
    mkdirSync(join(h.cursorDir, "skills", "janus-mine"), { recursive: true })
    for (const role of AGENT_ROLES) {
      writeFileSync(join(h.cursorDir, "agents", `janus-${role}.md`), `---\nname: janus-${role}\n---\n${legacy("old")}`, "utf8")
    }
    for (const name of ["janus.md", "janus-architect.md", "janus-consultant.md", "janus-simple.md", "janus-author.md"]) {
      writeFileSync(join(h.cursorDir, "commands", name), legacy("old entry"), "utf8")
    }
    writeFileSync(join(h.cursorDir, "agents", "janus-notes.md"), "a user's own agent\n", "utf8")
    writeFileSync(join(h.cursorDir, "skills", "janus-mine", "SKILL.md"), "a user's own skill\n", "utf8")

    const result = await exportGrok(ctx)

    expect(readdirSync(join(h.cursorDir, "agents")).sort()).toEqual(
      [...GROK_EXPORTED_AGENT_ROLES.map((role) => `${grokAgentName(role)}.md`), "janus-notes.md"].sort(),
    )
    expect(readdirSync(join(h.cursorDir, "commands")).sort()).toEqual(["janus-config.md", "janus-models.md"])
    expect(result.agents.filter((o) => o.note === "retired export")).toHaveLength(AGENT_ROLES.length)
    expect(result.commands.filter((o) => o.note === "retired export")).toHaveLength(5)
    expect(readFileSync(join(h.cursorDir, "agents", "janus-notes.md"), "utf8")).toBe("a user's own agent\n")
    expect(readFileSync(join(h.cursorDir, "skills", "janus-mine", "SKILL.md"), "utf8")).toBe("a user's own skill\n")
  })

  it("retires a fingerprinted entry skill that is no longer exported", async () => {
    const { ctx, h } = makeFixture()
    mkdirSync(join(h.cursorDir, "skills", "janus-skill-retired"), { recursive: true })
    writeFileSync(
      join(h.cursorDir, "skills", "janus-skill-retired", "SKILL.md"),
      `---\nname: janus-skill-retired\n---\n${GROK_GENERATED_FINGERPRINT}\nold\n`,
      "utf8",
    )
    const result = await exportGrok(ctx)
    expect(() => statSync(join(h.cursorDir, "skills", "janus-skill-retired"))).toThrow()
    expect(result.skills.find((o) => o.path.includes("janus-skill-retired"))?.note).toBe("retired export")
  })

  it("seeds grok-tool-map.json with schema-valid built-in entries marked not userModified", async () => {
    const { ctx, h } = makeFixture()
    const result = await exportGrok(ctx)
    const path = resolveGrokToolMapPath(h.env)
    expect(path).toBe(join(h.configDir, "grok-tool-map.json"))
    expect(result.toolMap).toEqual({ status: "seeded", path: path as string, preserved: [] })
    const parsed = GrokToolMapFileSchema.parse(readJson(path as string))
    expect(parsed.Shell).toEqual({ action: "shell", patternField: "command", userModified: false })
    expect(parsed.Read?.userModified).toBe(false)
    expect((await readGrokToolMap(h.env)).status).toBe("loaded")
  })

  it("creates the project-scoped state dirs and the grok evidence roots on install/sync", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const projectId = computeProjectId(h.workspace)
    for (const path of [
      join(h.env.XDG_DATA_HOME as string, "janus-agent", "design"),
      join(h.env.XDG_DATA_HOME as string, "janus-agent", "author"),
      join(h.env.XDG_DATA_HOME as string, "janus-agent", "ledger", projectId),
      join(h.activeRoot, projectId),
      join(h.journalRoot, projectId),
    ]) {
      expect(statSync(path).isDirectory()).toBe(true)
    }
  })

  it("honors model_aliases for the baked prompt block without reclassifying the family", async () => {
    const { ctx, h } = makeFixture({ model_aliases: { gemini38flash: "claudehaiku55" } })
    await exportGrok(ctx)
    const simple = readFileSync(join(h.cursorDir, "agents", "janus-agent-simple.md"), "utf8")
    expect(simple).toContain("model: gemini-3.8-flash\n")
    expect(simple).toContain("## Driving Claude Haiku 5.5")
    expect(simple).not.toContain("## Driving Gemini 3.8-Flash")
    // Family is untouched by the alias: the pin still resolves to gemini.
    expect(GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve("gemini-3.8-flash").family).toBe("gemini")
  })

  it("pins config overrides, including the consultant inheritance of architect/author", async () => {
    const { ctx, h } = makeFixture({ consultant_model: "claude-sonnet-5-5", tech_lead_model: "glm-5.3-flash" })
    const result = await exportGrok(ctx)
    expect(result.models.consultant).toBe("claude-sonnet-5-5")
    expect(result.models.architect).toBe("claude-sonnet-5-5")
    expect(result.models.author).toBe("claude-sonnet-5-5")
    expect(readFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "utf8")).toContain("model: glm-5.3-flash\n")
    expect(resolveGrokRoleModels(GrokBuildConfigSchema.parse({})).architect).toBe(GROK_BUILD_MODEL_DEFAULTS.architect)
  })
})

describe("exportGrok — merge-only foreign state", () => {
  it("never clobbers foreign MCP servers, skills, commands, agents or hooks", async () => {
    const { ctx, h } = makeFixture()
    seedForeign(h.cursorDir)
    const result = await exportGrok(ctx)

    const mcp = readJson(join(h.cursorDir, "mcp.json"))
    const servers = mcp.mcpServers as Record<string, unknown>
    for (const [name, entry] of Object.entries(FOREIGN_MCP.mcpServers)) expect(servers[name]).toEqual(entry)
    expect(Object.keys(servers)).toHaveLength(7)
    expect(mcp.extraTopLevel).toBe(true)
    expect(servers[GROK_MEMORY_MCP_SERVER_NAME]).toEqual({
      command: BUN,
      args: [join(ctx.installRoot, "dist", "memory-mcp-server.js")],
      env: { JANUS_NAMESPACE: "default" },
    })

    expect(readFileSync(join(h.cursorDir, "skills", "docanchor", "SKILL.md"), "utf8")).toBe("docanchor skill\n")
    expect(readFileSync(join(h.cursorDir, "skills", "topicdock", "SKILL.md"), "utf8")).toBe("topicdock skill\n")
    expect(readFileSync(join(h.cursorDir, "commands", "my-command.md"), "utf8")).toBe("my command\n")
    expect(readFileSync(join(h.cursorDir, "agents", "my-agent.md"), "utf8")).toBe("my agent\n")

    const hooks = readJson(join(h.cursorDir, "hooks.json")) as { version: number; hooks: Record<string, unknown[]> }
    expect(hooks.hooks.beforeShellExecution).toEqual(FOREIGN_HOOKS.hooks.beforeShellExecution)
    expect(hooks.hooks.preToolUse?.[0]).toEqual(FOREIGN_HOOKS.hooks.preToolUse[0])
    expect(hooks.hooks.preToolUse).toHaveLength(3)
    expect(hooks.version).toBe(1)
    expect(result.warnings).toEqual([])
  })

  it("keeps a foreign file that sits at an exported name, and reports it", async () => {
    const { ctx, h } = makeFixture()
    mkdirSync(join(h.cursorDir, "agents"), { recursive: true })
    mkdirSync(join(h.cursorDir, "commands"), { recursive: true })
    mkdirSync(join(h.cursorDir, "skills", "consultation"), { recursive: true })
    writeFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "user agent\n", "utf8")
    writeFileSync(join(h.cursorDir, "agents", "janus-mine.md"), "user agent 2\n", "utf8")
    writeFileSync(join(h.cursorDir, "commands", "janus-config.md"), "user command\n", "utf8")
    writeFileSync(join(h.cursorDir, "skills", "consultation", "SKILL.md"), "user skill\n", "utf8")

    const result = await exportGrok(ctx)

    expect(readFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "utf8")).toBe("user agent\n")
    expect(readFileSync(join(h.cursorDir, "agents", "janus-mine.md"), "utf8")).toBe("user agent 2\n")
    expect(readFileSync(join(h.cursorDir, "commands", "janus-config.md"), "utf8")).toBe("user command\n")
    expect(readFileSync(join(h.cursorDir, "skills", "consultation", "SKILL.md"), "utf8")).toBe("user skill\n")
    expect(result.agents.find((o) => o.path.endsWith("janus-agent-tech-lead.md"))?.status).toBe("skipped-foreign")
    expect(result.skills.find((o) => o.path.includes("/consultation/"))?.status).toBe("skipped-foreign")
    expect(result.warnings.length).toBeGreaterThanOrEqual(3)
  })

  it("aborts before the first write when foreign mcp.json or hooks.json is unparseable", async () => {
    for (const file of ["mcp.json", "hooks.json"]) {
      const { ctx, h } = makeFixture()
      mkdirSync(h.cursorDir, { recursive: true })
      writeFileSync(join(h.cursorDir, file), "{ not json", "utf8")
      let error: unknown
      try {
        await exportGrok(ctx)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeInstanceOf(GrokExportError)
      expect((error as GrokExportError).problems[0]).toContain("refusing to overwrite foreign state")
      // Nothing was written beside the foreign file.
      expect(Object.keys(readTree(h.cursorDir))).toEqual([file])
      expect(readFileSync(join(h.cursorDir, file), "utf8")).toBe("{ not json")
    }
  })

  it("refuses a non-object mcpServers / hooks value untouched", async () => {
    const { ctx, h } = makeFixture()
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(join(h.cursorDir, "mcp.json"), JSON.stringify({ mcpServers: [] }), "utf8")
    await expect(exportGrok(ctx)).rejects.toBeInstanceOf(GrokExportError)
    writeFileSync(join(h.cursorDir, "mcp.json"), "{}", "utf8")
    writeFileSync(join(h.cursorDir, "hooks.json"), JSON.stringify({ hooks: { preToolUse: "x" } }), "utf8")
    await expect(exportGrok(ctx)).rejects.toBeInstanceOf(GrokExportError)
    expect(Object.keys(readTree(h.cursorDir)).sort()).toEqual(["hooks.json", "mcp.json"])
  })
})

describe("exportGrok — hooks.json policy (design C6)", () => {
  it("regenerates the per-event matcher / failClosed / timeout configuration", async () => {
    const { ctx, h, installRoot } = makeFixture()
    await exportGrok(ctx)
    const hooks = readJson(join(h.cursorDir, "hooks.json")) as { version: number; hooks: Record<string, unknown[]> }
    const runner = `${BUN} ${installRoot}/dist/grok-hook-runner.js`

    expect(hooks.version).toBe(1)
    expect(hooks.hooks.subagentStart).toEqual([
      { command: `${runner} --event subagentStart`, matcher: "janus-*", failClosed: true, timeout: 15 },
      { command: `${runner} --event subagentStart --foreign-only`, failClosed: false, timeout: 5 },
    ])
    expect(hooks.hooks.preToolUse).toEqual([
      { command: `${runner} --event preToolUse`, matcher: "Task", failClosed: false, timeout: 15 },
      { command: `${runner} --event preToolUse --skip-task`, failClosed: false, timeout: 10 },
    ])
    expect(hooks.hooks.postToolUse).toEqual([
      { command: `${runner} --event postToolUse`, matcher: "Task", timeout: 15 },
    ])
    expect(hooks.hooks.subagentStop).toEqual([
      { command: `${runner} --event subagentStop`, matcher: "janus-*", timeout: 15 },
    ])
  })

  it("owns --skip-task only on preToolUse and --foreign-only only on subagentStart", () => {
    const runner = "/opt/test/bin/bun /opt/test/dist/grok-hook-runner.js"
    const generalPre = { command: `${runner} --event preToolUse --skip-task`, failClosed: false, timeout: 10 }
    const misplaced = {
      preToolUse: [{ command: `${runner} --event preToolUse --foreign-only`, timeout: 10 }],
      postToolUse: [{ command: `${runner} --event postToolUse --skip-task`, matcher: "Task", timeout: 15 }],
      subagentStart: [{ command: `${runner} --event subagentStart --skip-task`, timeout: 5 }],
      subagentStop: [{ command: `${runner} --event subagentStop --skip-task`, matcher: "janus-*", timeout: 15 }],
    }
    const existing = {
      version: 1,
      hooks: { ...misplaced, preToolUse: [generalPre, ...misplaced.preToolUse] },
    }
    const merged = mergeGrokHooks(existing, {}, "/tmp/hooks.json") as { hooks: Record<string, unknown[]> }
    // The shape-valid --skip-task preToolUse entry is Janus-shaped and dropped;
    // every misplaced flag fails the shape gate and is kept verbatim.
    expect(merged.hooks).toEqual(misplaced)
  })

  it("never leaves a fail-closed entry on anything but the janus-scoped subagentStart", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const hooks = (readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, { failClosed?: boolean; matcher?: string }[]> }).hooks
    const failClosed = Object.entries(hooks).flatMap(([event, entries]) =>
      entries.filter((entry) => entry.failClosed === true).map((entry) => `${event}:${entry.matcher}`),
    )
    expect(failClosed).toEqual(["subagentStart:janus-*"])
  })

  it("quotes a runner path that contains spaces", async () => {
    const h = createHookTestEnv()
    fixtures.push(h)
    const installRoot = join(h.root, "my install")
    mkdirSync(join(installRoot, "dist"), { recursive: true })
    writeFileSync(join(installRoot, "dist", "grok-hook-runner.js"), "//\n", "utf8")
    await exportGrok({ env: h.env, cursorDir: h.cursorDir, installRoot, bunPath: BUN, directory: h.workspace })
    const hooks = readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, { command: string }[]> }
    expect(hooks.hooks.postToolUse?.[0]?.command).toContain(`'${installRoot}/dist/grok-hook-runner.js'`)
  })

  it("fails before any write when the runner bundle is missing (a fail-closed hook would block every launch)", async () => {
    const { ctx, h, installRoot } = makeFixture()
    writeFileSync(join(installRoot, "dist", "grok-hook-runner.js"), "", "utf8")
    const { rmSync } = await import("node:fs")
    rmSync(join(installRoot, "dist", "grok-hook-runner.js"))
    await expect(exportGrok(ctx)).rejects.toThrow("hook runner bundle not found")
    expect(Object.keys(readTree(h.cursorDir))).toEqual([])
  })
})

describe("exportGrok — idempotence and tool-map preservation (guardrail 0.2)", () => {
  it("is byte-idempotent: a second sync changes nothing", async () => {
    const { ctx, h } = makeFixture()
    seedForeign(h.cursorDir)
    await exportGrok(ctx)
    const cursorBefore = readTree(h.cursorDir)
    const configBefore = readTree(h.configDir)

    const second = await exportGrok(ctx)

    expect(readTree(h.cursorDir)).toEqual(cursorBefore)
    expect(readTree(h.configDir)).toEqual(configBefore)
    for (const outcome of [...second.agents, ...second.commands, ...second.skills, second.mcp, second.hooks]) {
      expect(outcome.status).toBe("unchanged")
    }
    expect(second.toolMap.status).toBe("unchanged")
  })

  it("re-generates Janus hook entries in place instead of accumulating duplicates", async () => {
    const { ctx, h } = makeFixture()
    seedForeign(h.cursorDir)
    await exportGrok(ctx)
    await exportGrok({ ...ctx, bunPath: "/opt/other/bin/bun" })
    const hooks = readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, { command: string }[]> }
    expect(hooks.hooks.subagentStart).toHaveLength(2)
    expect(hooks.hooks.preToolUse).toHaveLength(3)
    expect(hooks.hooks.subagentStart?.every((entry) => entry.command.startsWith("/opt/other/bin/bun "))).toBe(true)
  })

  it("preserves userModified tool-map entries and regenerates the rest on sync", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const path = resolveGrokToolMapPath(h.env) as string
    const current = readJson(path) as Record<string, Record<string, unknown>>
    // The user corrected the inferred Shell key, added a tool, and hand-edited
    // (without the marker) a built-in plus a stale non-built-in entry.
    current.Shell = { action: "shell", patternField: "cmd", userModified: true }
    current.CustomTool = { action: "edit", patternField: "target", userModified: true }
    current.Read = { action: "read", patternField: "path_that_is_wrong" }
    current.StaleTool = { action: "edit" }
    writeFileSync(path, JSON.stringify(current, null, 2), "utf8")

    const result = await exportGrok(ctx)

    expect(result.toolMap).toEqual({ status: "updated", path, preserved: ["Shell", "CustomTool"] })
    const next = GrokToolMapFileSchema.parse(readJson(path))
    expect(next.Shell).toEqual({ action: "shell", patternField: "cmd", userModified: true })
    expect(next.CustomTool).toEqual({ action: "edit", patternField: "target", userModified: true })
    // Not userModified: regenerated from the built-ins / dropped.
    expect(next.Read).toEqual({ action: "read", patternField: "file_path", userModified: false })
    expect(next.StaleTool).toBeUndefined()

    // And a further sync is a no-op that keeps them.
    const again = await exportGrok(ctx)
    expect(again.toolMap.status).toBe("unchanged")
    expect(GrokToolMapFileSchema.parse(readJson(path)).Shell?.patternField).toBe("cmd")
  })

  it("never rewrites a corrupt grok-tool-map.json and reports the fail-closed consequence", async () => {
    const { ctx, h } = makeFixture()
    const path = resolveGrokToolMapPath(h.env) as string
    mkdirSync(h.configDir, { recursive: true })
    writeFileSync(path, JSON.stringify({ Shell: { action: "shell", bogusKey: 1 } }), "utf8")
    const before = readFileSync(path, "utf8")

    const result = await exportGrok(ctx)

    expect(result.toolMap.status).toBe("corrupt")
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(result.warnings.some((w) => w.includes("fail-closed") && w.includes("NOT rewritten"))).toBe(true)
    // The rest of the export still completed.
    expect(readdirSync(join(h.cursorDir, "agents"))).toHaveLength(17)
  })
})

describe("exportGrok — mcp memory entry", () => {
  it("passes the embedding settings through and keeps the namespace on default", async () => {
    const { ctx, h } = makeFixture({
      embedding: { base_url: "http://localhost:1/v1", api_key_env: "MY_KEY", model: "emb", dimensions: 64 },
    })
    await exportGrok(ctx)
    const servers = (readJson(join(h.cursorDir, "mcp.json")).mcpServers ?? {}) as Record<string, { env: Record<string, string> }>
    expect(servers[GROK_MEMORY_MCP_SERVER_NAME]?.env).toEqual({
      JANUS_NAMESPACE: "default",
      JANUS_EMBEDDING_BASE_URL: "http://localhost:1/v1",
      JANUS_EMBEDDING_API_KEY_ENV: "MY_KEY",
      JANUS_EMBEDDING_MODEL: "emb",
      JANUS_EMBEDDING_DIMENSIONS: "64",
    })
  })

  it("removes only its own janus-memory entry when memory_enabled is false", async () => {
    const { ctx, h } = makeFixture()
    seedForeign(h.cursorDir)
    await exportGrok(ctx)
    expect(Object.keys((readJson(join(h.cursorDir, "mcp.json")).mcpServers ?? {}) as object)).toHaveLength(7)

    writeFileSync(join(h.configDir, "grok-build.jsonc"), JSON.stringify({ memory_enabled: false }), "utf8")
    await exportGrok(ctx)
    const servers = (readJson(join(h.cursorDir, "mcp.json")).mcpServers ?? {}) as Record<string, unknown>
    expect(Object.keys(servers).sort()).toEqual(Object.keys(FOREIGN_MCP.mcpServers).sort())
  })

  it("skips janus-memory with a warning when the memory bundle is not installed", async () => {
    const { ctx, h, installRoot } = makeFixture()
    const { rmSync } = await import("node:fs")
    rmSync(join(installRoot, "dist", "memory-mcp-server.js"))
    const result = await exportGrok(ctx)
    expect(result.warnings.some((w) => w.includes("memory MCP bundle not found"))).toBe(true)
    expect(Object.keys(readTree(h.cursorDir))).not.toContain("mcp.json")
  })
})

describe("export-time cross-family check", () => {
  it("admits a same-family pair from a bad default override with an advisory warning", async () => {
    const bad = { ...GROK_BUILD_MODEL_DEFAULTS, "code-reviewer-junior": GROK_BUILD_MODEL_DEFAULTS["code-engineer-junior"] }
    const { ctx, h } = makeFixture(undefined, { defaultModels: bad })
    const result = await exportGrok(ctx)
    expect(result.warnings.join("\n")).toContain(
      'code-engineer-junior=glm-5.3-flash / code-reviewer-junior=glm-5.3-flash shares family "glm"',
    )
    expect(Object.keys(readTree(h.cursorDir))).not.toEqual([])
  })

  it("admits a same-family pair from a user config override with an advisory warning", async () => {
    const { ctx, h } = makeFixture({ code_reviewer_senior_model: "glm-5.3" })
    const result = await exportGrok(ctx)
    expect(result.warnings.join("\n")).toContain('shares family "glm"')
    expect(Object.keys(readTree(h.cursorDir))).not.toEqual([])
  })

  it("still refuses an unpinned role model and writes nothing", async () => {
    const { ctx, h } = makeFixture({ simple_model: "auto-smart" })
    await expect(exportGrok(ctx)).rejects.toThrow('simple: model "auto-smart" is not pinned')
    expect(Object.keys(readTree(h.cursorDir))).toEqual([])
  })

  it("errors on an unpinned role model, advises on a same-family kimi pair, never on an unmapped family", () => {
    const resolver = GROK_BUILD_MODEL_IDENTITY_RESOLVER
    const unpinned = { ...GROK_BUILD_MODEL_DEFAULTS, simple: "auto-smart" } as Record<AgentRoleKey, string>
    const unpinnedCheck = checkExportedRoleModels(unpinned, resolver)
    expect(unpinnedCheck.errors.join("\n")).toContain("simple: model \"auto-smart\" is not pinned")
    expect(unpinnedCheck.advisories).toEqual([])
    // author-writer-senior runs claude-sonnet-5-6: a kimi reviewer is cross-family.
    const kimiReviewer = { ...GROK_BUILD_MODEL_DEFAULTS, "author-reviewer-senior": "kimi-k3" } as Record<AgentRoleKey, string>
    const kimiReviewerCheck = checkExportedRoleModels(kimiReviewer, resolver)
    expect(kimiReviewerCheck.errors).toEqual([])
    expect(kimiReviewerCheck.advisories).toEqual([])
    const kimiPair = {
      ...GROK_BUILD_MODEL_DEFAULTS,
      "author-writer-senior": "kimi-k3.1-pro",
      "author-reviewer-senior": "kimi-k3",
    } as Record<AgentRoleKey, string>
    const kimiPairCheck = checkExportedRoleModels(kimiPair, resolver)
    expect(kimiPairCheck.errors).toEqual([])
    expect(kimiPairCheck.advisories.join("\n")).toContain('shares family "kimi"')
    const unmapped = { ...GROK_BUILD_MODEL_DEFAULTS, "code-reviewer-senior": "deepseek-v4.1-flash" } as Record<AgentRoleKey, string>
    const unmappedCheck = checkExportedRoleModels(unmapped, resolver)
    expect(unmappedCheck.errors).toEqual([])
    expect(unmappedCheck.advisories).toEqual([])
    const shipped = checkExportedRoleModels(GROK_BUILD_MODEL_DEFAULTS, resolver)
    expect(shipped.errors).toEqual([])
    expect(shipped.advisories).toEqual([])
  })

  it("refuses relative roots (explicit absolute roots only)", async () => {
    const { ctx } = makeFixture()
    await expect(exportGrok({ ...ctx, cursorDir: "relative/.cursor" })).rejects.toBeInstanceOf(GrokExportError)
    await expect(exportGrok({ ...ctx, bunPath: "bun" })).rejects.toThrow("must be absolute")
  })

  it("every default model has a shipped prompt block that the export bakes", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    for (const role of GROK_EXPORTED_AGENT_ROLES) {
      const key = normalizeModelKey(GROK_BUILD_MODEL_DEFAULTS[role])
      const block = readFileSync(join(REPO_ASSETS, "model-prompts", `${key}.md`), "utf8").trim()
      expect(readFileSync(join(h.cursorDir, "agents", `janus-agent-${role}.md`), "utf8")).toContain(block)
    }
  })

  it("bakes protocol cards once per protocol role and binds absolute installRoot CLI paths", async () => {
    const { ctx, h, installRoot } = makeFixture()
    await exportGrok(ctx)

    // code-reviewer-junior / code-reviewer-senior: common + milestone once, before model block
    for (const seat of ["code-reviewer-junior", "code-reviewer-senior"] as const) {
      const text = readFileSync(join(h.cursorDir, "agents", `janus-agent-${seat}.md`), "utf8")
      expect(text.split("## Protocol: code_plan_review").length - 1).toBe(1)
      expect(text).toContain("### Single-Milestone Patch Review")
      expect(text).not.toContain("### Stage 1 — Plan Review")
      expect(text).not.toContain("### Stage 2 — Final Diff Review")
      expect(text).not.toContain("<!-- section:")
      expect(text.indexOf("## Protocol: code_plan_review")).toBeLessThan(text.indexOf("## Driving "))
    }

    // solution-reviewer: design_premortem + code_plan_review (common once + plan + final), no milestone
    const solution = readFileSync(join(h.cursorDir, "agents", "janus-agent-solution-reviewer.md"), "utf8")
    expect(solution.split("## Protocol: design_premortem").length - 1).toBe(1)
    expect(solution.split("## Protocol: code_plan_review").length - 1).toBe(1)
    expect(solution).toContain("### Stage 1 — Plan Review")
    expect(solution).toContain("### Stage 2 — Final Diff Review")
    expect(solution).not.toContain("### Single-Milestone Patch Review")
    expect(solution).not.toContain("<!-- section:")
    expect(solution.indexOf("## Protocol: code_plan_review")).toBeLessThan(solution.indexOf("## Driving "))

    // consultant-critic: all three consultation-challenge protocol cards once, before model block
    const critic = readFileSync(join(h.cursorDir, "agents", "janus-agent-consultant-critic.md"), "utf8")
    expect(critic.split("## Protocol: counter_evidence").length - 1).toBe(1)
    expect(critic.split("## Protocol: hypothesis_matrix").length - 1).toBe(1)
    expect(critic.split("## Protocol: plan_robustness").length - 1).toBe(1)
    expect(critic.indexOf("## Protocol: plan_robustness")).toBeLessThan(critic.indexOf("## Driving "))

    // Absolute <installRoot>/bin/janus-milestone in tech-lead, janus, architect
    const techLead = readFileSync(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"), "utf8")
    const janusSkill = readFileSync(join(h.cursorDir, "skills", "janus-skill-janus", "SKILL.md"), "utf8")
    const architectSkill = readFileSync(join(h.cursorDir, "skills", "janus-skill-architect", "SKILL.md"), "utf8")
    for (const surface of [techLead, janusSkill, architectSkill]) {
      expect(surface).toContain(`- Milestone controller CLI: \`${installRoot}/bin/janus-milestone\``)
    }

    // Absolute <installRoot>/bin/janus-context in all native dispatch hubs
    const consultantAgent = readFileSync(join(h.cursorDir, "agents", "janus-agent-consultant.md"), "utf8")
    const authorAgent = readFileSync(join(h.cursorDir, "agents", "janus-agent-author.md"), "utf8")
    const consultantSkill = readFileSync(join(h.cursorDir, "skills", "janus-skill-consultant", "SKILL.md"), "utf8")
    const authorSkill = readFileSync(join(h.cursorDir, "skills", "janus-skill-author", "SKILL.md"), "utf8")
    for (const surface of [techLead, consultantAgent, authorAgent, janusSkill, architectSkill, consultantSkill, authorSkill]) {
      expect(surface).toContain(`- Project context CLI (read-only): \`${installRoot}/bin/janus-context\``)
    }
  })
})

describe("uninstallGrok — Janus-only", () => {
  it("removes exactly what the export created and nothing foreign", async () => {
    const { ctx, h } = makeFixture()
    seedForeign(h.cursorDir)
    const before = readTree(h.cursorDir)
    await exportGrok(ctx)

    const result = await uninstallGrok(ctx)

    expect(result.removed.length).toBeGreaterThan(20)
    const after = readTree(h.cursorDir)
    // Foreign files are byte-identical; the foreign JSON keeps its data.
    expect(after["skills/docanchor/SKILL.md"]).toBe(before["skills/docanchor/SKILL.md"])
    expect(after["skills/topicdock/SKILL.md"]).toBe(before["skills/topicdock/SKILL.md"])
    expect(after["commands/my-command.md"]).toBe(before["commands/my-command.md"])
    expect(after["agents/my-agent.md"]).toBe(before["agents/my-agent.md"])
    expect(JSON.parse(after["mcp.json"] as string)).toEqual(FOREIGN_MCP)
    expect(JSON.parse(after["hooks.json"] as string)).toEqual(FOREIGN_HOOKS)
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort())
    // User data is left in place.
    expect(Object.keys(readTree(h.configDir))).toContain("grok-tool-map.json")
  })

  it("deletes the mcp.json / hooks.json skeletons it created itself", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    await uninstallGrok(ctx)
    expect(readTree(h.cursorDir)).toEqual({})
  })

  it("removes both preToolUse entries (Task and --skip-task) beside foreign ones with zero residue", async () => {
    const { ctx, h } = makeFixture()
    seedForeign(h.cursorDir)
    await exportGrok(ctx)
    const exported = (readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, { command: string }[]> }).hooks
    expect(exported.preToolUse?.filter((entry) => entry.command.includes("grok-hook-runner.js"))).toHaveLength(2)

    await uninstallGrok(ctx)
    const after = readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, unknown[]> }
    expect(after.hooks.preToolUse).toEqual(FOREIGN_HOOKS.hooks.preToolUse)
    expect(JSON.stringify(after)).not.toContain("grok-hook-runner.js")
  })

  it("keeps a foreign file at a Janus-looking path", async () => {
    const { ctx, h } = makeFixture()
    mkdirSync(join(h.cursorDir, "agents"), { recursive: true })
    mkdirSync(join(h.cursorDir, "skills", "consultation"), { recursive: true })
    writeFileSync(join(h.cursorDir, "agents", "janus-mine.md"), "mine\n", "utf8")
    writeFileSync(join(h.cursorDir, "skills", "consultation", "SKILL.md"), "mine\n", "utf8")
    const result = await uninstallGrok(ctx)
    expect(readFileSync(join(h.cursorDir, "agents", "janus-mine.md"), "utf8")).toBe("mine\n")
    expect(readFileSync(join(h.cursorDir, "skills", "consultation", "SKILL.md"), "utf8")).toBe("mine\n")
    expect(result.kept.map((o) => o.status)).toEqual(["skipped-foreign", "skipped-foreign"])
    expect(result.removed).toEqual([])
  })

  it("aborts untouched on an unparseable foreign hooks.json", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    writeFileSync(join(h.cursorDir, "hooks.json"), "{ nope", "utf8")
    const before = readTree(h.cursorDir)
    await expect(uninstallGrok(ctx)).rejects.toBeInstanceOf(GrokExportError)
    expect(readTree(h.cursorDir)).toEqual(before)
  })
})

describe("inspectGrokInstall", () => {
  it("is clean right after an export", async () => {
    const { ctx } = makeFixture()
    await exportGrok(ctx)
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.problems).toEqual([])
    expect(inspection.hooks).toBe("ok")
    expect(inspection.mcp).toBe("ok")
  })

  it("owns the --skip-task preToolUse entry, and flags a general entry without it as drift", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const hooksPath = join(h.cursorDir, "hooks.json")
    const hooks = readJson(hooksPath) as { hooks: Record<string, { command: string; matcher?: string }[]> }
    const general = hooks.hooks.preToolUse?.find((entry) => entry.matcher === undefined)
    expect(general?.command.endsWith(" --event preToolUse --skip-task")).toBe(true)

    if (general !== undefined) general.command = general.command.replace(/ --skip-task$/, "")
    writeFileSync(hooksPath, JSON.stringify(hooks), "utf8")
    expect((await inspectGrokInstall(ctx)).hooks).toBe("drifted")
  })

  it("flags a stale pin after a config change that was not synced", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    writeFileSync(join(h.configDir, "grok-build.jsonc"), JSON.stringify({ tech_lead_model: "gemini-4-argon" }), "utf8")
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.stalePins).toEqual([
      { agent: "janus-agent-tech-lead.md", exported: "glm-5.3", expected: "gemini-4-argon" },
    ])
    expect(inspection.problems.join("\n")).toContain('janus-agent-tech-lead.md pins "glm-5.3" but the config resolves "gemini-4-argon"')
  })

  it("flags missing files and hook drift, and reports an empty tree as not installed", async () => {
    const { ctx, h } = makeFixture()
    const empty = await inspectGrokInstall(ctx)
    expect(empty.missingAgents).toHaveLength(17)
    expect(empty.hooks).toBe("missing")

    await exportGrok(ctx)
    const { rmSync } = await import("node:fs")
    rmSync(join(h.cursorDir, "agents", "janus-agent-simple.md"))
    const drifted = JSON.parse(readFileSync(join(h.cursorDir, "hooks.json"), "utf8")) as { hooks: Record<string, { timeout: number }[]> }
    const first = drifted.hooks.postToolUse?.[0]
    if (first !== undefined) first.timeout = 99
    writeFileSync(join(h.cursorDir, "hooks.json"), JSON.stringify(drifted), "utf8")
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.missingAgents).toEqual(["janus-agent-simple.md"])
    expect(inspection.hooks).toBe("drifted")
  })
})

const FOREIGN_RUNNER_NAMED_HOOKS = {
  version: 1,
  hooks: {
    preToolUse: [
      { command: "/opt/user/grok-hook-runner.js" },
      { command: "node /opt/user/tools/grok-hook-runner.js --event preToolUse", matcher: "Write", timeout: 4 },
      { command: "bun /opt/user/dist/grok-hook-runner.js --event preToolUse --extra" },
    ],
    subagentStop: [{ command: "bash -c 'tail -n1 grok-hook-runner.js'" }],
    customEvent: [{ command: "bun /opt/user/dist/grok-hook-runner.js --event customEvent" }],
  },
}

const FOREIGN_MEMORY_ENTRY = { command: "npx", args: ["-y", "someones-memory-mcp"], env: { TOKEN: "x" } }

function seedForeignMemory(cursorDir: string): void {
  mkdirSync(cursorDir, { recursive: true })
  writeFileSync(
    join(cursorDir, "mcp.json"),
    `${JSON.stringify({ mcpServers: { alpha: FOREIGN_MCP.mcpServers.alpha, [GROK_MEMORY_MCP_SERVER_NAME]: FOREIGN_MEMORY_ENTRY } }, null, 2)}\n`,
    "utf8",
  )
}

/**
 * Foreign entries that EXACTLY match the accepted absolute command shape
 * (`<bun> <dir>/dist/grok-hook-runner.js --event <event>`). Only the exporter's
 * provenance record may prove such an entry is Janus's own; a same-shape but
 * unrecorded entry is someone else's.
 */
const EXACT_SHAPE_FOREIGN_HOOKS = {
  version: 1,
  hooks: {
    preToolUse: [
      {
        command: "/opt/user/bin/bun /opt/user/dist/grok-hook-runner.js --event preToolUse",
        matcher: "Task",
        failClosed: false,
        timeout: 15,
      },
    ],
    subagentStop: [
      {
        command: "/opt/user/bin/bun /opt/user/dist/grok-hook-runner.js --event subagentStop",
        matcher: "^janus-.*",
        timeout: 15,
      },
    ],
  },
}

const EXACT_SHAPE_FOREIGN_MEMORY = {
  command: "/opt/user/bin/bun",
  args: ["/opt/user/dist/memory-mcp-server.js"],
  env: { JANUS_NAMESPACE: "acme" },
}

function seedExactShapeForeign(cursorDir: string): void {
  mkdirSync(cursorDir, { recursive: true })
  writeFileSync(join(cursorDir, "hooks.json"), `${JSON.stringify(EXACT_SHAPE_FOREIGN_HOOKS, null, 2)}\n`, "utf8")
  writeFileSync(
    join(cursorDir, "mcp.json"),
    `${JSON.stringify({ mcpServers: { [GROK_MEMORY_MCP_SERVER_NAME]: EXACT_SHAPE_FOREIGN_MEMORY } }, null, 2)}\n`,
    "utf8",
  )
}

describe("ownership proof — hooks and janus-memory (never a substring)", () => {
  it("sync preserves foreign hooks whose command merely contains grok-hook-runner.js", async () => {
    const { ctx, h } = makeFixture()
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(join(h.cursorDir, "hooks.json"), `${JSON.stringify(FOREIGN_RUNNER_NAMED_HOOKS, null, 2)}\n`, "utf8")

    await exportGrok(ctx)
    await exportGrok(ctx)

    const hooks = (readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, unknown[]> }).hooks
    for (const [event, entries] of Object.entries(FOREIGN_RUNNER_NAMED_HOOKS.hooks)) {
      for (const entry of entries) expect(hooks[event]).toContainEqual(entry)
    }
    // 3 foreign + the 2 generated preToolUse entries; no accumulation across syncs.
    expect(hooks.preToolUse).toHaveLength(5)
    expect(hooks.subagentStop).toHaveLength(2)
  })

  it("uninstall leaves foreign runner-named hooks untouched and removes only the generated ones", async () => {
    const { ctx, h } = makeFixture()
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(join(h.cursorDir, "hooks.json"), `${JSON.stringify(FOREIGN_RUNNER_NAMED_HOOKS, null, 2)}\n`, "utf8")
    await exportGrok(ctx)

    await uninstallGrok(ctx)

    expect(readJson(join(h.cursorDir, "hooks.json"))).toEqual(FOREIGN_RUNNER_NAMED_HOOKS)
  })

  it("still recognizes its own entries from a previous bun path and replaces them in place", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok({ ...ctx, bunPath: "/opt/old/bin/bun" })
    await exportGrok(ctx)
    const hooks = (readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, { command: string }[]> }).hooks
    expect(hooks.subagentStart).toHaveLength(2)
    expect(hooks.subagentStart?.every((entry) => entry.command.startsWith(`${BUN} `))).toBe(true)
  })

  it("still recognizes its own entries recorded under a previous matcher form and replaces them with the current one", async () => {
    const { ctx, h, installRoot } = makeFixture()
    const hooksPath = join(h.cursorDir, "hooks.json")
    const oldStart = {
      command: "/opt/old/bin/bun /opt/old/dist/grok-hook-runner.js --event subagentStart",
      matcher: "^janus-.*",
      failClosed: true,
      timeout: 15,
    }
    const oldStop = {
      command: "/opt/old/bin/bun /opt/old/dist/grok-hook-runner.js --event subagentStop",
      matcher: "^janus-.*",
      timeout: 15,
    }
    const handStart = {
      command: "/opt/hand/bin/bun /opt/hand/dist/grok-hook-runner.js --event subagentStart",
      matcher: "^janus-.*",
      failClosed: true,
      timeout: 30,
    }
    const handStop = {
      command: "/opt/hand/bin/bun /opt/hand/dist/grok-hook-runner.js --event subagentStop",
      matcher: "^janus-.*",
      timeout: 30,
    }
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(
      hooksPath,
      `${JSON.stringify({ version: 1, hooks: { subagentStart: [oldStart, handStart], subagentStop: [oldStop, handStop] } }, null, 2)}\n`,
      "utf8",
    )
    // The record proves only the old-form entries are the exporter's own; the
    // hand-edited same-shape pair stays foreign.
    mkdirSync(h.stateRoot, { recursive: true })
    writeFileSync(
      join(h.stateRoot, "grok-export-provenance.json"),
      JSON.stringify(
        {
          version: 2,
          created: {},
          entries: {
            [hooksPath]: {
              hooks: { subagentStart: [canonicalEntryHash(oldStart)], subagentStop: [canonicalEntryHash(oldStop)] },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    )

    const result = await exportGrok(ctx)

    expect(result.hooks.status).toBe("updated")
    const hooks = (readJson(hooksPath) as { hooks: Record<string, unknown[]> }).hooks
    const runner = `${BUN} ${installRoot}/dist/grok-hook-runner.js`
    // The recorded old-form entries are replaced; the current form appears exactly once.
    expect(hooks.subagentStart).toEqual([
      handStart,
      { command: `${runner} --event subagentStart`, matcher: "janus-*", failClosed: true, timeout: 15 },
      { command: `${runner} --event subagentStart --foreign-only`, failClosed: false, timeout: 5 },
    ])
    expect(hooks.subagentStop).toEqual([
      handStop,
      { command: `${runner} --event subagentStop`, matcher: "janus-*", timeout: 15 },
    ])
    // The unrecorded hand-edited entries are kept and warned, never adopted.
    expect(result.warnings.join("\n")).toContain('preserved a "subagentStart" hook entry')
    expect(result.warnings.join("\n")).toContain('preserved a "subagentStop" hook entry')

    // Ownership is rebound to what this export wrote: the record holds the new
    // hashes only.
    const record = readJson(join(h.stateRoot, "grok-export-provenance.json")) as {
      entries: Record<string, { hooks?: Record<string, string[]> }>
    }
    const entryRecord = record.entries[hooksPath]
    expect(entryRecord?.hooks?.subagentStart?.sort()).toEqual(
      [
        { command: `${runner} --event subagentStart`, matcher: "janus-*", failClosed: true, timeout: 15 },
        { command: `${runner} --event subagentStart --foreign-only`, failClosed: false, timeout: 5 },
      ]
        .map(canonicalEntryHash)
        .sort(),
    )
    expect(entryRecord?.hooks?.subagentStop).toEqual([
      canonicalEntryHash({ command: `${runner} --event subagentStop`, matcher: "janus-*", timeout: 15 }),
    ])
    expect(JSON.stringify(entryRecord?.hooks)).not.toContain(canonicalEntryHash(oldStart))
    expect(JSON.stringify(entryRecord?.hooks)).not.toContain(canonicalEntryHash(oldStop))

    // And the migrated state is stable: a further sync is a byte-identical no-op.
    const before = readFileSync(hooksPath, "utf8")
    const second = await exportGrok(ctx)
    expect(second.hooks.status).toBe("unchanged")
    expect(readFileSync(hooksPath, "utf8")).toBe(before)
  })

  it("export refuses to overwrite a foreign janus-memory server and warns", async () => {
    const { ctx, h } = makeFixture()
    seedForeignMemory(h.cursorDir)
    const result = await exportGrok(ctx)

    const servers = readJson(join(h.cursorDir, "mcp.json")).mcpServers as Record<string, unknown>
    expect(servers[GROK_MEMORY_MCP_SERVER_NAME]).toEqual(FOREIGN_MEMORY_ENTRY)
    expect(servers.alpha).toEqual(FOREIGN_MCP.mcpServers.alpha)
    expect(result.mcp.status).toBe("skipped-foreign")
    expect(result.warnings.join("\n")).toContain(GROK_MEMORY_MCP_SERVER_NAME)
  })

  it("memory_enabled=false and uninstall never delete a foreign janus-memory server", async () => {
    const { ctx, h } = makeFixture({ memory_enabled: false })
    seedForeignMemory(h.cursorDir)
    const before = readJson(join(h.cursorDir, "mcp.json"))

    await exportGrok(ctx)
    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual(before)

    const result = await uninstallGrok(ctx)
    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual(before)
    expect(result.kept.some((o) => o.path.endsWith("mcp.json") && o.status === "skipped-foreign")).toBe(true)
  })

  it("uninstall keeps a foreign janus-memory server that the memory-enabled export refused to overwrite", async () => {
    const { ctx, h } = makeFixture()
    seedForeignMemory(h.cursorDir)
    const before = readJson(join(h.cursorDir, "mcp.json"))
    await exportGrok(ctx)
    await uninstallGrok(ctx)
    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual(before)
  })
})

describe("entry ownership is provenance-backed (an unrecorded same-shape entry is foreign)", () => {
  it("sync preserves an exact-shape foreign hook and janus-memory entry instead of filtering or overwriting them", async () => {
    const { ctx, h } = makeFixture()
    seedExactShapeForeign(h.cursorDir)
    const beforeMcp = readJson(join(h.cursorDir, "mcp.json"))

    const result = await exportGrok(ctx)

    const hooks = (readJson(join(h.cursorDir, "hooks.json")) as { hooks: Record<string, unknown[]> }).hooks
    // The foreign entries survive verbatim and the generated entries are added beside them.
    expect(hooks.preToolUse).toContainEqual(EXACT_SHAPE_FOREIGN_HOOKS.hooks.preToolUse[0])
    expect(hooks.subagentStop).toContainEqual(EXACT_SHAPE_FOREIGN_HOOKS.hooks.subagentStop[0])
    expect(hooks.preToolUse).toHaveLength(3)
    expect(hooks.subagentStop).toHaveLength(2)
    // The foreign janus-memory entry is never overwritten.
    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual(beforeMcp)
    expect(result.mcp.status).toBe("skipped-foreign")
    // Both same-shape collisions are surfaced explicitly.
    expect(result.warnings.join("\n")).toContain("preToolUse")
    expect(result.warnings.join("\n")).toContain(GROK_MEMORY_MCP_SERVER_NAME)
  })

  it("memory_enabled=false preserves an exact-shape foreign janus-memory entry and warns", async () => {
    const { ctx, h } = makeFixture({ memory_enabled: false })
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(
      join(h.cursorDir, "mcp.json"),
      `${JSON.stringify({ mcpServers: { [GROK_MEMORY_MCP_SERVER_NAME]: EXACT_SHAPE_FOREIGN_MEMORY } }, null, 2)}\n`,
      "utf8",
    )
    const before = readJson(join(h.cursorDir, "mcp.json"))

    const result = await exportGrok(ctx)

    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual(before)
    expect(result.mcp.note ?? "").toContain("not Janus-owned")
    expect(result.warnings.join("\n")).toContain(GROK_MEMORY_MCP_SERVER_NAME)
  })

  it("uninstall preserves exact-shape foreign hook and janus-memory entries", async () => {
    const { ctx, h } = makeFixture()
    seedExactShapeForeign(h.cursorDir)
    const beforeHooks = readJson(join(h.cursorDir, "hooks.json"))
    const beforeMcp = readJson(join(h.cursorDir, "mcp.json"))

    const result = await uninstallGrok(ctx)

    expect(readJson(join(h.cursorDir, "hooks.json"))).toEqual(beforeHooks)
    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual(beforeMcp)
    expect(result.kept.some((outcome) => outcome.path.endsWith("mcp.json"))).toBe(true)
    expect(result.kept.some((outcome) => outcome.path.endsWith("hooks.json"))).toBe(true)
  })
})

describe("uninstallGrok — deletes only files the exporter created (provenance)", () => {
  it("keeps a pre-existing EMPTY mcp.json across install→uninstall (and still deletes the hooks.json it created)", async () => {
    for (const seed of ["", "{}\n"]) {
      const { ctx, h } = makeFixture()
      mkdirSync(h.cursorDir, { recursive: true })
      writeFileSync(join(h.cursorDir, "mcp.json"), seed, "utf8")

      await exportGrok(ctx)
      expect(Object.keys(readJson(join(h.cursorDir, "mcp.json")).mcpServers as object)).toEqual([GROK_MEMORY_MCP_SERVER_NAME])
      await uninstallGrok(ctx)

      expect(Object.keys(readTree(h.cursorDir))).toEqual(["mcp.json"])
      expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual({})
    }
  })

  it("keeps a pre-existing EMPTY hooks.json across install→uninstall (and still deletes the mcp.json it created)", async () => {
    for (const seed of ["", "{}\n"]) {
      const { ctx, h } = makeFixture()
      mkdirSync(h.cursorDir, { recursive: true })
      writeFileSync(join(h.cursorDir, "hooks.json"), seed, "utf8")

      await exportGrok(ctx)
      await uninstallGrok(ctx)

      expect(Object.keys(readTree(h.cursorDir))).toEqual(["hooks.json"])
      expect(Object.keys((readJson(join(h.cursorDir, "hooks.json")).hooks ?? {}) as object)).toEqual([])
    }
  })

  it("an unreadable provenance record is conservative: the empty skeletons survive", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const record = readdirSync(h.stateRoot).find((name) => name.includes("provenance"))
    expect(record).toBeDefined()
    writeFileSync(join(h.stateRoot, record as string), "{ not json", "utf8")
    await uninstallGrok(ctx)
    expect(Object.keys(readTree(h.cursorDir)).sort()).toEqual(["hooks.json", "mcp.json"])
  })

  it("a stale provenance record left by a failed cleanup never authorizes deleting files created later by someone else", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const record = join(h.stateRoot, "grok-export-provenance.json")
    const stale = readFileSync(record, "utf8")
    await uninstallGrok(ctx)
    expect(readTree(h.cursorDir)).toEqual({})
    // The uninstall's record cleanup failed: the old record is still on disk.
    writeFileSync(record, stale, "utf8")
    // The user recreates both files at the same paths, empty.
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(join(h.cursorDir, "mcp.json"), "{}\n", "utf8")
    writeFileSync(join(h.cursorDir, "hooks.json"), "{}\n", "utf8")

    await exportGrok(ctx)
    await uninstallGrok(ctx)

    expect(Object.keys(readTree(h.cursorDir)).sort()).toEqual(["hooks.json", "mcp.json"])
    expect(readJson(join(h.cursorDir, "mcp.json"))).toEqual({})
    expect(Object.keys((readJson(join(h.cursorDir, "hooks.json")).hooks ?? {}) as object)).toEqual([])
  })

  it("keeps trusting the record across syncs that rewrite the skeletons it created", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    await exportGrok({ ...ctx, bunPath: "/opt/other/bin/bun" })
    await uninstallGrok(ctx)
    expect(readTree(h.cursorDir)).toEqual({})
  })

  it("a skeleton the user edited since the export is no longer deleted", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const hooksPath = join(h.cursorDir, "hooks.json")
    writeFileSync(hooksPath, `${readFileSync(hooksPath, "utf8")}\n\n`, "utf8")
    await uninstallGrok(ctx)
    expect(Object.keys(readTree(h.cursorDir))).toEqual(["hooks.json"])
  })

  it("fails closed when the provenance record cannot be invalidated: nothing is removed and the failure is raised", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const before = readTree(h.cursorDir)
    chmodSync(h.stateRoot, 0o500)
    try {
      let writable = true
      try {
        writeFileSync(join(h.stateRoot, ".probe"), "x", "utf8")
        rmSync(join(h.stateRoot, ".probe"))
      } catch {
        writable = false
      }
      if (writable) return
      await expect(uninstallGrok(ctx)).rejects.toBeInstanceOf(GrokExportError)
      expect(readTree(h.cursorDir)).toEqual(before)
    } finally {
      chmodSync(h.stateRoot, 0o700)
    }
  })

  it("forgets the provenance on uninstall so a later foreign file at the path is not deleted", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    await uninstallGrok(ctx)
    expect(readTree(h.cursorDir)).toEqual({})
    mkdirSync(h.cursorDir, { recursive: true })
    writeFileSync(join(h.cursorDir, "hooks.json"), "{}\n", "utf8")
    await uninstallGrok(ctx)
    expect(Object.keys(readTree(h.cursorDir))).toEqual(["hooks.json"])
  })
})

describe("inspectGrokInstall — substantive drift (mutation tests)", () => {
  function cut(path: string): void {
    const text = readFileSync(path, "utf8")
    writeFileSync(path, text.slice(0, Math.floor(text.length * 0.6)), "utf8")
  }

  function mutateMemory(cursorDir: string, mutate: (entry: Record<string, unknown>) => void): void {
    const path = join(cursorDir, "mcp.json")
    const mcp = readJson(path) as { mcpServers: Record<string, Record<string, unknown>> }
    mutate(mcp.mcpServers[GROK_MEMORY_MCP_SERVER_NAME] as Record<string, unknown>)
    writeFileSync(path, JSON.stringify(mcp), "utf8")
  }

  it("flags a truncated agent body that keeps its fingerprint and pin", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    cut(join(h.cursorDir, "agents", "janus-agent-tech-lead.md"))
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.stalePins).toEqual([])
    expect(inspection.driftedAgents).toEqual(["janus-agent-tech-lead.md"])
    expect(inspection.problems.join("\n")).toContain("janus-agent-tech-lead.md")
    expect(inspection.problems.join("\n")).toContain("differ from what the config exports: janus-agent-tech-lead.md")
  })

  it("reads a quoted or CRLF model pin as the same pin, not a stale one", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const path = join(h.cursorDir, "agents", "janus-agent-tech-lead.md")
    const text = readFileSync(path, "utf8")
    const model = /^model: (.+)$/m.exec(text)?.[1] as string
    writeFileSync(path, text.replace(/\n/g, "\r\n").replace(`model: ${model}`, `model: "${model}"`), "utf8")
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.stalePins).toEqual([])
  })

  it("flags a truncated command body", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    cut(join(h.cursorDir, "commands", "janus-config.md"))
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.driftedCommands).toEqual(["janus-config.md"])
    expect(inspection.problems.join("\n")).toContain("janus-config.md")
  })

  it("flags a truncated skill body", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    cut(join(h.cursorDir, "skills", "consultation-doc", "SKILL.md"))
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.driftedSkills).toEqual(["consultation-doc"])
    expect(inspection.problems.join("\n")).toContain("consultation-doc")
  })

  it("flags an incorrect janus-memory command, args and env as drift", async () => {
    const mutations: Array<[string, (entry: Record<string, unknown>) => void]> = [
      ["command", (entry) => { entry.command = "/usr/bin/other-bun" }],
      ["args", (entry) => { entry.args = ["/elsewhere/dist/memory-mcp-server.js"] }],
      ["namespace", (entry) => { entry.env = { JANUS_NAMESPACE: "acme" } }],
      ["embedding env", (entry) => { entry.env = { JANUS_NAMESPACE: "default", JANUS_EMBEDDING_MODEL: "stray" } }],
    ]
    for (const [label, mutate] of mutations) {
      const { ctx, h } = makeFixture()
      await exportGrok(ctx)
      mutateMemory(h.cursorDir, mutate)
      const inspection = await inspectGrokInstall(ctx)
      expect([label, inspection.mcp]).toEqual([label, "drifted"])
      expect(inspection.problems.join("\n")).toContain("janus-memory")
    }
  })

  it("reports a foreign janus-memory collision as foreign, not ok", async () => {
    const { ctx, h } = makeFixture()
    seedForeignMemory(h.cursorDir)
    await exportGrok(ctx)
    const inspection = await inspectGrokInstall(ctx)
    expect(inspection.mcp).toBe("foreign")
    expect(inspection.problems.join("\n")).toContain("not Janus-owned")
  })

  it("flags a stale janus-memory entry while memory_enabled is false (a foreign one is not a problem)", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    writeFileSync(join(h.configDir, "grok-build.jsonc"), JSON.stringify({ memory_enabled: false }), "utf8")
    const stale = await inspectGrokInstall(ctx)
    expect(stale.mcp).toBe("stale")
    expect(stale.problems.join("\n")).toContain("memory_enabled is false")

    await exportGrok(ctx)
    expect((await inspectGrokInstall(ctx)).mcp).toBe("not-expected")

    const foreign = makeFixture({ memory_enabled: false })
    seedForeignMemory(foreign.h.cursorDir)
    await exportGrok(foreign.ctx)
    const kept = await inspectGrokInstall(foreign.ctx)
    expect(kept.mcp).toBe("not-expected")
    expect(kept.problems.join("\n")).not.toContain("janus-memory")
  })

  it("does not mistake a different workspace for drift (project-scoped paths are normalized)", async () => {
    const { ctx, h } = makeFixture()
    await exportGrok(ctx)
    const other = join(h.root, "some-other-workspace")
    mkdirSync(other, { recursive: true })
    const inspection = await inspectGrokInstall({ ...ctx, directory: other })
    expect(inspection.problems).toEqual([])
  })
})

describe("explicit roots", () => {
  it("derives production roots from the env record, not os.homedir()", () => {
    const resolved = resolveGrokExportContext(
      { HOME: "/tmp/fake-home" },
      "file:///opt/janus/dist/janus-grok.js",
      "/work/space",
    )
    expect(resolved.cursorDir).toBe("/tmp/fake-home/.cursor")
    expect(resolved.installRoot).toBe("/opt/janus")
    expect(resolved.directory).toBe("/work/space")
    expect(() => resolveGrokExportContext({}, "file:///opt/janus/dist/x.js", "/w")).toThrow("HOME is not set")
  })

  it("locates the install root of a bundle (dist/) and of the source tree", () => {
    expect(resolveInstallRoot("file:///a/b/dist/janus-config.js")).toBe("/a/b")
    expect(resolveInstallRoot(new URL("./cli.ts", import.meta.url).href)).toBe(join(import.meta.dir, "..", "..", ".."))
  })

  it("no CLI or exporter module resolves the real home directory", () => {
    for (const file of ["exporter.ts", "cli.ts", "context-cli.ts", "config-cli.ts"]) {
      const source = readFileSync(join(import.meta.dir, file), "utf8")
      expect(source).not.toContain("homedir")
      expect(source).not.toContain("os.homedir")
    }
  })
})
