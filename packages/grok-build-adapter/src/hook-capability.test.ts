import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { afterAll, describe, expect, it } from "bun:test"

import { evaluateRoleCapability } from "@janus-agent/agent-runtime"

import { GrokBuildConfigSchema } from "./config.ts"
import {
  grokHookCapabilityCtx,
  grokHostReadOnlyExceptions,
  grokPrivilegedPaths,
  guardGrokToolCall,
  toRuntimePluginConfig,
} from "./hook-capability.ts"
import { createHookTestEnv } from "./hook-test-support.ts"
import { evaluateGrokToolCapability } from "./tool-map.ts"

describe("Grok privileged-path capability context", () => {
  const test = createHookTestEnv()
  afterAll(() => test.cleanup())
  const config = GrokBuildConfigSchema.parse({})
  const ctxFor = (role: Parameters<typeof grokPrivilegedPaths>[1]) =>
    grokHookCapabilityCtx(test.env, { config, directory: test.workspace, role })

  const privilegePaths = {
    journalGrok: join(test.stateRoot, "journal-grok", test.projectID, "agent.jsonl"),
    grokActive: join(test.stateRoot, "grok-active", test.projectID, "abc.json"),
    config: join(test.configDir, "grok-build.jsonc"),
    cursor: join(test.cursorDir, "agents", "janus-agent-tech-lead.md"),
  }

  it("derives the four families, dropping ~/.cursor for primary seats", () => {
    expect(grokPrivilegedPaths(test.env, "tech-lead")).toHaveLength(4)
    expect(grokPrivilegedPaths(test.env, "janus")).toHaveLength(3)
    expect(grokPrivilegedPaths(test.env, "author")).toHaveLength(3)
  })

  it("denies every adapter-side family for a non-primary seat", () => {
    const ctx = ctxFor("tech-lead")
    for (const path of Object.values(privilegePaths)) {
      const read = evaluateRoleCapability("tech-lead", { tool: "read", pattern: path }, ctx)
      expect(read.effect).toBe("deny")
      const write = evaluateRoleCapability("tech-lead", { tool: "edit", pattern: path }, ctx)
      expect(write.effect).toBe("deny")
    }
    const shell = evaluateRoleCapability(
      "tech-lead",
      { tool: "shell", pattern: `cat ${privilegePaths.journalGrok}` },
      ctx,
    )
    expect(shell.effect).toBe("deny")
  })

  it("denies the config/journal families for a primary seat but keeps ~/.cursor", () => {
    const ctx = ctxFor("janus")
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: privilegePaths.journalGrok }, ctx).effect).toBe("deny")
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: privilegePaths.grokActive }, ctx).effect).toBe("deny")
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: privilegePaths.config }, ctx).effect).toBe("deny")
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: privilegePaths.cursor }, ctx).effect).toBe("allow")
    expect(
      evaluateRoleCapability("janus", { tool: "read", pattern: join(test.workspace, "src", "index.ts") }, ctx).effect,
    ).toBe("allow")
  })

  it("keeps a coding leaf's ordinary workspace surfaces and denies its evidence trees", () => {
    const ctx = ctxFor("code-engineer-junior")
    expect(
      evaluateRoleCapability("code-engineer-junior", { tool: "read", pattern: join(test.workspace, "src", "a.ts") }, ctx)
        .effect,
    ).toBe("allow")
    expect(
      evaluateRoleCapability("code-engineer-junior", { tool: "shell", pattern: "git status", directory: test.workspace }, ctx)
        .effect,
    ).toBe("allow")
    expect(
      evaluateRoleCapability("code-engineer-junior", { tool: "read", pattern: privilegePaths.journalGrok }, ctx).effect,
    ).toBe("deny")
    expect(
      evaluateRoleCapability(
        "code-engineer-junior",
        { tool: "shell", pattern: `cat ${privilegePaths.journalGrok}` },
        ctx,
      ).effect,
    ).toBe("deny")
    expect(
      evaluateRoleCapability("code-engineer-junior", { tool: "read", pattern: privilegePaths.cursor }, ctx).effect,
    ).toBe("deny")
    expect(
      evaluateRoleCapability("code-engineer-junior", { tool: "edit", pattern: privilegePaths.grokActive }, ctx).effect,
    ).toBe("deny")
  })

  it("threads writer roots into the runtime config (no OpenCode-only keys)", () => {
    const runtime = toRuntimePluginConfig(GrokBuildConfigSchema.parse({ writer_docs_roots: ["docs"] }))
    expect(runtime.writer_docs_roots).toEqual(["docs"])
    mkdirSync(join(test.workspace, "docs"), { recursive: true })
  })

  it("threads Grok-resolved role pins instead of OpenCode model defaults", () => {
    const shipped = toRuntimePluginConfig(GrokBuildConfigSchema.parse({}))
    expect(shipped.tech_lead_model).toBe("glm-5.3")
    expect(shipped.architect_model).toBe("gemini-4-argon")
    const pinned = toRuntimePluginConfig(
      GrokBuildConfigSchema.parse({ tech_lead_model: "claude-opus-5-5", consultant_model: "kimi-k3" }),
    )
    expect(pinned.tech_lead_model).toBe("claude-opus-5-5")
    expect(pinned.architect_model).toBe("kimi-k3")
  })

  it("runs the tool-map guard and reports the strict error state fail-closed", () => {
    const ctx = ctxFor("code-engineer-junior")
    const ok = guardGrokToolCall({
      mapState: { status: "absent", path: undefined },
      role: "code-engineer-junior",
      toolName: "Read",
      toolInput: { file_path: privilegePaths.journalGrok },
      ctx,
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.evaluation.effect).toBe("deny")

    const broken = guardGrokToolCall({
      mapState: { status: "error", path: "/tmp/grok-tool-map.json", reason: "invalid JSON" },
      role: "code-engineer-junior",
      toolName: "Read",
      toolInput: { file_path: join(test.workspace, "src", "a.ts") },
      ctx,
    })
    expect(broken.ok).toBe(false)

    const map = { Read: { action: "read", patternField: "file_path" } }
    expect(
      evaluateGrokToolCapability(map, "code-engineer-junior", "Read", { file_path: privilegePaths.config }, ctx).effect,
    ).toBe("deny")
  })
})

describe("Grok ~/.cursor read-only spill exceptions", () => {
  const test = createHookTestEnv()
  afterAll(() => test.cleanup())
  const config = GrokBuildConfigSchema.parse({})
  const slug = "Users-me-repos-janus"
  const otherSlug = "Users-me-repos-other"
  const transcriptPath = join(test.cursorDir, "projects", slug, "agent-transcripts", "conv", "conv.jsonl")
  const projectDir = join(test.cursorDir, "projects", slug)
  const PRIMARIES = ["janus", "architect", "consultant", "author"] as const
  const NON_PRIMARIES = ["code-engineer-senior", "code-engineer-junior", "tech-lead", "common-explorer"] as const

  const call = (
    role: Parameters<typeof grokPrivilegedPaths>[1],
    toolName: string,
    filePath: string,
    transcript: string | null = transcriptPath,
  ) => {
    const result = guardGrokToolCall({
      mapState: { status: "absent", path: undefined },
      role,
      toolName,
      toolInput: { file_path: filePath },
      ctx: grokHookCapabilityCtx(test.env, {
        config,
        directory: test.workspace,
        role,
        transcriptPath: transcript ?? undefined,
      }),
    })
    if (!result.ok) throw new Error(result.reason)
    return result.evaluation.effect
  }

  it("gives primary seats zero exception rules", () => {
    for (const role of PRIMARIES) {
      expect(grokHostReadOnlyExceptions(test.env, role, { directory: test.workspace, transcriptPath })).toEqual([])
      const ctx = grokHookCapabilityCtx(test.env, { config, directory: test.workspace, role, transcriptPath })
      expect(ctx.hostReadOnlyExceptions).toBeUndefined()
    }
  })

  it("scopes a non-primary seat to the current project's agent-tools and terminals", () => {
    for (const role of NON_PRIMARIES) {
      expect(grokHostReadOnlyExceptions(test.env, role, { directory: test.workspace, transcriptPath })).toEqual([
        `${projectDir}/agent-tools/**`,
        `${projectDir}/terminals/**`,
      ])
    }
  })

  it("lets a non-primary seat read spilled output but never write it", () => {
    for (const role of NON_PRIMARIES) {
      expect(call(role, "Read", join(projectDir, "agent-tools", "out.txt"))).toBe("allow")
      expect(call(role, "Read", join(projectDir, "terminals", "1.txt"))).toBe("allow")
      for (const tool of ["Write", "Edit", "Delete"]) {
        expect(call(role, tool, join(projectDir, "agent-tools", "out.txt"))).toBe("deny")
      }
    }
  })

  it("keeps every other ~/.cursor path denied for a non-primary seat", () => {
    for (const role of NON_PRIMARIES) {
      expect(call(role, "Read", join(test.cursorDir, "projects", otherSlug, "agent-tools", "out.txt"))).toBe("deny")
      expect(call(role, "Read", join(projectDir, "agent-transcripts", "x.jsonl"))).toBe("deny")
      expect(call(role, "Read", join(test.cursorDir, "hooks.json"))).toBe("deny")
      expect(call(role, "Read", join(projectDir, "agent-tools-sibling", "out.txt"))).toBe("deny")
    }
  })

  it("derives the slug from a multi-root .code-workspace transcript", () => {
    const workspaceSlug = "Users-me-ws-team-code-workspace"
    const multiRoot = join(test.cursorDir, "projects", workspaceSlug, "agent-transcripts", "c", "c.jsonl")
    expect(call("code-engineer-senior", "Read", join(test.cursorDir, "projects", workspaceSlug, "agent-tools", "o.txt"), multiRoot)).toBe(
      "allow",
    )
    expect(call("code-engineer-senior", "Read", join(projectDir, "agent-tools", "o.txt"), multiRoot)).toBe("deny")
  })

  it("falls back to the workspace-derived slug without a usable transcript path", () => {
    const derived = test.workspace.replace(/^\/+/, "").replace(/[^A-Za-z0-9_-]/g, "-")
    const expected = [
      `${join(test.cursorDir, "projects", derived)}/agent-tools/**`,
      `${join(test.cursorDir, "projects", derived)}/terminals/**`,
    ]
    for (const transcript of [
      undefined,
      "/elsewhere/projects/x/agent-transcripts/a.jsonl",
      join(test.cursorDir, "projects", "*", "agent-transcripts", "a.jsonl"),
      join(test.cursorDir, "projects", slug),
    ]) {
      expect(
        grokHostReadOnlyExceptions(test.env, "code-engineer-senior", { directory: test.workspace, transcriptPath: transcript }),
      ).toEqual(expected)
    }
    expect(call("code-engineer-senior", "Read", join(test.cursorDir, "projects", derived, "agent-tools", "o.txt"), null)).toBe(
      "allow",
    )
  })

  it("drops a hole that would overlap a journal or config root", () => {
    const overlapping = { ...test.env, XDG_STATE_HOME: join(projectDir, "agent-tools", "state") }
    expect(
      grokHostReadOnlyExceptions(overlapping, "code-engineer-senior", { directory: test.workspace, transcriptPath }),
    ).toEqual([`${projectDir}/terminals/**`])
    const configInside = { ...test.env, XDG_CONFIG_HOME: join(projectDir, "terminals") }
    expect(
      grokHostReadOnlyExceptions(configInside, "code-engineer-senior", { directory: test.workspace, transcriptPath }),
    ).toEqual([`${projectDir}/agent-tools/**`])
  })

  it("drops every hole when a protected root cannot be resolved (fail-closed overlap)", () => {
    const loopDir = join(test.root, "loops")
    mkdirSync(loopDir, { recursive: true })
    symlinkSync("loop-b", join(loopDir, "loop-a"))
    symlinkSync("loop-a", join(loopDir, "loop-b"))
    for (const key of ["XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const) {
      const unresolvable = { ...test.env, [key]: join(loopDir, "loop-a", "home") }
      expect(
        grokHostReadOnlyExceptions(unresolvable, "code-engineer-senior", { directory: test.workspace, transcriptPath }),
      ).toEqual([])
    }
  })

  it("enforces external_directory through the guard: /etc/hosts denied, design.md readable", () => {
    const designDoc = join(test.root, "data", "janus-agent", "design", test.projectID, "d1", "design.md")
    for (const role of ["code-engineer-senior", "code-engineer-junior"] as const) {
      expect(call(role, "Read", "/etc/hosts")).toBe("deny")
      expect(call(role, "Read", designDoc)).toBe("allow")
      expect(call(role, "Write", designDoc)).toBe("deny")
      expect(call(role, "Read", join(test.workspace, "src", "a.ts"))).toBe("allow")
    }
  })
})

describe("Grok live-aligned tool map (Grep, WebSearch, MCP:, Shell.cwd)", () => {
  const test = createHookTestEnv()
  afterAll(() => test.cleanup())
  const config = GrokBuildConfigSchema.parse({})
  const mapState = { status: "absent", path: undefined } as const
  const guard = (
    role: Parameters<typeof grokPrivilegedPaths>[1],
    toolName: string,
    toolInput: Record<string, unknown>,
    mcpServerName?: string,
  ) => {
    const result = guardGrokToolCall({
      mapState,
      role,
      toolName,
      toolInput,
      mcpServerName,
      ctx: grokHookCapabilityCtx(test.env, { config, directory: test.workspace, role }),
    })
    if (!result.ok) throw new Error(result.reason)
    return result.evaluation
  }
  const journal = join(test.stateRoot, "journal-grok", test.projectID, "agent.jsonl")

  it("Grep: an absent path searches the workspace; a present path is evaluated", () => {
    for (const role of ["common-explorer", "code-engineer-junior"] as const) {
      expect(guard(role, "Grep", { pattern: "x" }).effect).toBe("allow")
      expect(guard(role, "Grep", { pattern: "x", file_path: undefined }).effect).toBe("allow")
      expect(guard(role, "Grep", { file_path: join(test.workspace, "src") }).effect).toBe("allow")
      expect(guard(role, "Grep", { file_path: "/etc/hosts" }).effect).toBe("deny")
      expect(guard(role, "Grep", { file_path: journal }).effect).toBe("deny")
      expect(guard(role, "Grep", { file_path: 42 }).effect).toBe("deny")
      expect(guard(role, "Grep", { file_path: "" }).effect).toBe("deny")
      expect(guard(role, "Grep", { file_path: null }).effect).toBe("deny")
    }
  })

  it("keeps an unmapped Glob fail-closed on read-only and scoped profiles", () => {
    expect(guard("common-explorer", "Glob", { glob_pattern: "*.ts" }).effect).toBe("deny")
    expect(guard("author-writer-junior", "Glob", { glob_pattern: "*.ts" }).effect).toBe("deny")
  })

  it("WebSearch needs no query field and resolves through the websearch action", () => {
    const ev = guard("common-explorer", "WebSearch", { search_term: "bun", explanation: "why" })
    expect(ev.effect).toBe("allow")
    expect(ev.reason).toContain("websearch")
  })

  it("qualifies MCP: names with mcp_server_name", () => {
    const input = { query: "x" }
    expect(guard("code-engineer-junior", "MCP:memory_recall", input, "janus-memory").effect).toBe("deny")
    expect(guard("tech-lead", "MCP:memory_recall", input, "janus-memory").effect).toBe("allow")
    expect(guard("tech-lead", "MCP:memory_recall", input, "user-janus-memory").effect).toBe("allow")
    expect(guard("common-explorer", "MCP:foo", input, "other-server").effect).toBe("deny")
    expect(guard("common-explorer", "MCP:memory_recall", input).effect).toBe("deny")
  })

  it("guards Shell.cwd before the command", () => {
    const role = "code-engineer-junior"
    const tmpCwd = join(tmpdir(), "opencode", "m3")
    expect(guard(role, "Shell", { command: "ls", cwd: join(test.cursorDir, "agents") }).effect).toBe("deny")
    expect(guard(role, "Shell", { command: "ls", cwd: join(test.stateRoot, "journal-grok", test.projectID) }).effect).toBe("deny")
    expect(guard(role, "Shell", { command: "ls", cwd: tmpCwd }).effect).toBe("allow")
    expect(guard(role, "Shell", { command: "ls", cwd: test.workspace }).effect).toBe("allow")
    expect(guard(role, "Shell", { command: "ls", cwd: 5 }).effect).toBe("deny")
    expect(guard(role, "Shell", { command: "ls", cwd: "" }).effect).toBe("deny")
    expect(guard(role, "Shell", { command: "ls" }).effect).toBe("allow")
  })
})

describe("Grok Shell guard: compound commands and the shared-tmpdir rm -rf exemption", () => {
  const test = createHookTestEnv()
  afterAll(() => test.cleanup())
  const config = GrokBuildConfigSchema.parse({})
  const tmp = mkdtempSync(join(tmpdir(), "grok-rm-"))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))
  const env = { ...test.env, TMPDIR: tmp }
  const shell = (role: Parameters<typeof grokPrivilegedPaths>[1], command: string) => {
    const result = guardGrokToolCall({
      mapState: { status: "absent", path: undefined },
      role,
      toolName: "Shell",
      toolInput: { command },
      ctx: grokHookCapabilityCtx(env, { config, directory: test.workspace, role }),
    })
    if (!result.ok) throw new Error(result.reason)
    return result.evaluation.effect
  }

  it("denies compound bypasses of the code-engineer VCS denies", () => {
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      for (const command of [
        "cd /r && git rm --cached x",
        "FOO=1 git push",
        "/usr/bin/git reset --hard",
        "git -C /r checkout .",
        'echo "$(git commit -m x)"',
        "rm -fr /",
        'echo "unterminated',
      ]) {
        expect([command, shell(role, command)]).toEqual([command, "deny"])
      }
      expect(shell(role, "git status && bun test")).toBe("allow")
      expect(shell(role, 'echo "git commit -m wip"')).toBe("allow")
    }
  })

  it("denies janus-milestone shell invocations for both code-engineer seats", () => {
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      for (const command of [
        "janus-milestone",
        "janus-milestone snapshot --workspace .",
        "/opt/bin/janus-milestone",
        "/opt/bin/janus-milestone reconcile --mode restore",
        "cd /r && /opt/bin/janus-milestone verify-clean",
      ]) {
        expect([command, shell(role, command)]).toEqual([command, "deny"])
      }
    }
  })

  it("lets a code-engineer clean its own shared-tmpdir scratch but never the root or an escape", () => {
    mkdirSync(join(tmp, "opencode", "m3"), { recursive: true })
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      expect(shell(role, 'rm -rf "${TMPDIR:-/tmp}/opencode/m3" && echo cleaned')).toBe("allow")
      expect(shell(role, `rm -rf -- ${tmp}/opencode/probe-1`)).toBe("allow")
      expect(shell(role, 'rm -rf "${TMPDIR:-/tmp}/opencode"')).toBe("deny")
      expect(shell(role, 'rm -rf "${TMPDIR:-/tmp}/opencode/.."')).toBe("deny")
      expect(shell(role, `rm -rf ${join(test.stateRoot, "journal-grok")}`)).toBe("deny")
    }
  })

  it("gives no exemption to a seat without the shared-tmpdir grant", () => {
    expect(shell("common-explorer", `rm -rf ${tmp}/opencode/probe-1`)).toBe("deny")
    expect(shell("author-writer-junior", `rm -rf ${tmp}/opencode/probe-1`)).toBe("deny")
  })
})

describe("Grok system-tmpdir grant: cross-platform temp roots and workspace protection", () => {
  const test = createHookTestEnv()
  afterAll(() => test.cleanup())
  const config = GrokBuildConfigSchema.parse({})
  const mapState = { status: "absent", path: undefined } as const
  const realTmp = realpathSync(tmpdir())
  // macOS: os.tmpdir() (/var/...) differs from its realpath (/private/var/...),
  // so the alias spelling of a realpath-spelled temp path exists for real.
  // Linux: the spellings coincide, so a real symlink fixture provides the alias.
  const spellingsCoincide = realTmp === tmpdir()
  const aliasWorkspace = spellingsCoincide
    ? (() => {
        const link = join(test.root, "workspace-alias")
        symlinkSync(test.workspace, link) // removed with test.root by cleanup
        return link
      })()
    : join(tmpdir(), relative(realTmp, test.workspace))
  // The code-engineer fencing probes use their own TMPDIR (existing describe style).
  const ceTmp = mkdtempSync(join(tmpdir(), "grok-m4-ce-"))
  afterAll(() => rmSync(ceTmp, { recursive: true, force: true }))

  const guard = (
    env: NodeJS.ProcessEnv,
    role: Parameters<typeof grokPrivilegedPaths>[1],
    toolName: string,
    toolInput: Record<string, unknown>,
  ) => {
    const result = guardGrokToolCall({
      mapState,
      role,
      toolName,
      toolInput,
      ctx: grokHookCapabilityCtx(env, { config, directory: test.workspace, role }),
    })
    if (!result.ok) throw new Error(result.reason)
    return result.evaluation.effect
  }
  const shell = (
    env: NodeJS.ProcessEnv,
    role: Parameters<typeof grokPrivilegedPaths>[1],
    command: string,
  ) => guard(env, role, "Shell", { command })

  /** A real temp file reachable through an alias spelling of its temp root. */
  const createAliasTempFile = (): { readonly aliasFile: string; readonly cleanup: () => void } => {
    if (!spellingsCoincide) {
      const dir = join(realTmp, "grok-m4-alias")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "p.json"), "{}\n", "utf8")
      return {
        aliasFile: join(tmpdir(), "grok-m4-alias", "p.json"),
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      }
    }
    const realDir = mkdtempSync(join(tmpdir(), "grok-m4-real-"))
    const aliasRoot = join(tmpdir(), "grok-m4-alias-link")
    symlinkSync(realDir, aliasRoot)
    writeFileSync(join(realDir, "p.json"), "{}\n", "utf8")
    return {
      aliasFile: join(aliasRoot, "p.json"),
      cleanup: () => {
        rmSync(aliasRoot, { force: true })
        rmSync(realDir, { recursive: true, force: true })
      },
    }
  }

  it("allows primary temp writes/reads through alias spellings, the /tmp fallback, and Windows drive roots", () => {
    const aliasProbe = createAliasTempFile()
    try {
      for (const role of ["tech-lead", "janus"] as const) {
        expect(guard(test.env, role, "Write", { file_path: aliasProbe.aliasFile })).toBe("allow")
        expect(guard(test.env, role, "Read", { file_path: aliasProbe.aliasFile })).toBe("allow")
      }
      expect(guard(test.env, "simple", "Read", { file_path: aliasProbe.aliasFile })).toBe("allow")
    } finally {
      aliasProbe.cleanup()
    }

    const fallback = "/tmp/other-plugin/p.json"
    for (const role of ["tech-lead", "janus"] as const) {
      expect(guard(test.env, role, "Write", { file_path: fallback })).toBe("allow")
      expect(guard(test.env, role, "Read", { file_path: fallback })).toBe("allow")
    }
    expect(guard(test.env, "simple", "Read", { file_path: fallback })).toBe("allow")

    const winEnv = { ...test.env, TMPDIR: "C:\\Temp", TEMP: "c:\\temp", TMP: "c:\\Temp" }
    for (const role of ["tech-lead", "janus"] as const) {
      expect(guard(winEnv, role, "Write", { file_path: "C:\\Temp\\other\\p.json" })).toBe("allow")
      expect(guard(winEnv, role, "Read", { file_path: "C:\\Temp\\other\\p.json" })).toBe("allow")
      expect(guard(winEnv, role, "Edit", { file_path: "C:\\Temp\\other\\p.json" })).toBe("allow")
      expect(guard(winEnv, role, "Write", { file_path: "c:\\temp\\opencode\\p.json" })).toBe("allow")
      expect(guard(winEnv, role, "Edit", { file_path: "c:\\temp\\opencode\\p.json" })).toBe("allow")
    }
  })

  it("keeps the tech-lead workspace denied through both spellings while workspace reads stay allowed", () => {
    const realSrc = join(test.workspace, "src", "a.ts")
    const aliasSrc = join(aliasWorkspace, "src", "a.ts")
    for (const file of [realSrc, aliasSrc]) {
      expect(guard(test.env, "tech-lead", "Write", { file_path: file })).toBe("deny")
      expect(guard(test.env, "tech-lead", "Edit", { file_path: file })).toBe("deny")
      expect(guard(test.env, "tech-lead", "Read", { file_path: file })).toBe("allow")
    }
  })

  it("fences code-engineer seats to the shared-tmpdir subtree", () => {
    const env = { ...test.env, TMPDIR: ceTmp }
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      expect(guard(env, role, "Write", { file_path: join(ceTmp, "other-plugin", "p.json") })).toBe("deny")
      expect(guard(env, role, "Edit", { file_path: join(ceTmp, "other-plugin", "p.json") })).toBe("deny")
      expect(guard(env, role, "Write", { file_path: join(ceTmp, "opencode", "scratch", "p.json") })).toBe("allow")
      expect(guard(env, role, "Edit", { file_path: join(ceTmp, "opencode", "scratch", "p.json") })).toBe("allow")
      expect(shell(env, role, `rm -rf ${ceTmp}/other-plugin`)).toBe("deny")
    }
  })

  it("denies edit/write on every temp path for the eleven non-coding subagents", () => {
    const NON_CODING_SUBAGENTS = [
      "author-writer-junior",
      "author-writer-senior",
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
    for (const role of NON_CODING_SUBAGENTS) {
      for (const file of [join(tmpdir(), "grok-m4-noncoding", "p.json"), "/tmp/grok-m4-noncoding/p.json"]) {
        expect(guard(test.env, role, "Write", { file_path: file })).toBe("deny")
        expect(guard(test.env, role, "Edit", { file_path: file })).toBe("deny")
      }
    }
  })
})
