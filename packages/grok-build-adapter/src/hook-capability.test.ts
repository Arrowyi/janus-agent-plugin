import { mkdirSync } from "node:fs"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "bun:test"

import { evaluateRoleCapability } from "@janus-agent/agent-runtime"

import { GrokBuildConfigSchema } from "./config.ts"
import {
  grokHookCapabilityCtx,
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
