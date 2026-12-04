import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  PLUGIN_ENTRY,
  REQUIRED_INSTALLED_FILES,
  installPackageManifest,
  keysShimContent,
  pluginsConfigHint,
  resolveInstallRoot,
  verifyInstalledManifest,
} from "./install-local.ts"

describe("resolveInstallRoot", () => {
  test("uses JANUS_INSTALL_DIR when present", () => {
    const env: NodeJS.ProcessEnv = {
      JANUS_INSTALL_DIR: "/tmp/stage/janus-agent-plugin",
    }

    const root = resolveInstallRoot(env)

    expect(root).toBe("/tmp/stage/janus-agent-plugin")
  })

  test("falls back to XDG_DATA_HOME when JANUS_INSTALL_DIR is absent", () => {
    const env: NodeJS.ProcessEnv = {
      XDG_DATA_HOME: "/tmp/xdg-data",
    }

    const root = resolveInstallRoot(env)

    expect(root).toBe("/tmp/xdg-data/janus-agent-plugin")
  })

  test("falls back to HOME/.local/share when no XDG override is set", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/home/dev",
    }

    const root = resolveInstallRoot(env)

    expect(root).toBe("/home/dev/.local/share/janus-agent-plugin")
  })
})

describe("installPackageManifest", () => {
  test("stages main and the V2 directory exports entry alongside the identity fields", () => {
    const manifest = installPackageManifest("1.2.3")

    expect(manifest.name).toBe("@janus-agent/opencode-adapter")
    expect(manifest.version).toBe("1.2.3")
    expect(manifest.type).toBe("module")
    expect(manifest.main).toBe("dist/index.js")
    expect(manifest.exports["."]).toBe(PLUGIN_ENTRY)
    expect(manifest.private).toBe(true)
  })
})

describe("pluginsConfigHint", () => {
  test("formats the absolute install directory as the plugins entry", () => {
    expect(pluginsConfigHint("/opt/janus-agent-plugin")).toBe(
      '  "plugins": ["/opt/janus-agent-plugin"]',
    )
  })
})

describe("verifyInstalledManifest", () => {
  function makeInstallRoot(): string {
    const base = join(tmpdir(), "opencode")
    mkdirSync(base, { recursive: true })
    return mkdtempSync(join(base, "janus-install-test-"))
  }

  test("reports a staged package.json that lacks the exports entry", () => {
    const root = makeInstallRoot()
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ main: "dist/index.js" }))
      const problems = verifyInstalledManifest(root)
      expect(problems).toContain(`package.json exports["."] must be "${PLUGIN_ENTRY}"`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("accepts a staged manifest that carries both main and exports", () => {
    const root = makeInstallRoot()
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify(installPackageManifest("1.0.0")))
      const manifestProblems = verifyInstalledManifest(root).filter((problem) =>
        problem.startsWith("package.json"),
      )
      expect(manifestProblems).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("REQUIRED_INSTALLED_FILES", () => {
  test("requires the staged package.json manifest", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("package.json")
  })

  test("requires the packaged writer agent asset", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/author-writer.md")
  })

  test("requires the packaged reviewer agent asset and the user-facing-style fragment", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/author-reviewer.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/user-facing-style.md")
  })

  test("requires both shared common principle assets", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/common-base.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/common-write.md")
  })

  test("requires the reasoning-failure fragment", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/reasoning-failures.md")
  })

  test("requires the shared prompt fragments", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/research-leaf.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/dispatch-hub.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/mode-routing.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/claim-types.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/source-criteria.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/channel-policy.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/engineering-principles.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/architecture-principles.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/mental-model-review.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/user-facing-style.md")
  })

  test("requires the janus-models and janus-config command assets", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/commands/janus-models.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/commands/janus-config.md")
  })

  test("requires the bundled janus-keys CLI and its shim", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("dist/janus-keys.js")
    expect(REQUIRED_INSTALLED_FILES).toContain("bin/janus-keys")
    expect(keysShimContent("/opt/janus")).toBe('#!/bin/sh\nexec bun "/opt/janus/dist/janus-keys.js" "$@"\n')
  })

  test("requires the bundled entry points, role assets, protocols, and three skills", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("dist/index.js")
    expect(REQUIRED_INSTALLED_FILES).toContain("dist/memory-mcp-server.js")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/consultant.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/code-reviewer.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/consultant-auditor.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/consultant-critic.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/protocols/counter_evidence.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/protocols/code_plan_review.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/skills/consultation/SKILL.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/skills/consultation-design/SKILL.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/skills/consultation-doc/SKILL.md")
  })

  test("requires the code-engineer, simple, tech-lead, and solution-reviewer agents and the shipped model-prompt library", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/code-engineer.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/simple.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/tech-lead.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/agents/solution-reviewer.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/claudehaiku55.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/claudesonnet55.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini38flash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini4argon.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini4neon.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/deepseekflash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/deepseekv41flash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/glm53flash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/glm53.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/grok47.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/kimik31pro.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/qwen38max.md")
  })
})
