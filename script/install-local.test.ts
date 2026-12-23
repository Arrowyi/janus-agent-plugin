import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  INSTALLED_SHIMS,
  InstallError,
  PLUGIN_ENTRY,
  REQUIRED_INSTALLED_FILES,
  contentHashOf,
  detectClients,
  effectiveClientSelection,
  installCore,
  installPackageManifest,
  keysShimContent,
  parseInstallArgs,
  pluginsConfigHint,
  removeStaleStageDirs,
  resolveClients,
  resolveInstallRoot,
  shimContent,
  syncClients,
  syncGrokBuild,
  syncOpencodeCommands,
  verifyInstalledManifest,
  type ClientSyncDeps,
  type SyncOutcome,
} from "./install-local.ts"
import {
  collectTree,
  installedClientsPath,
  readInstalledClients,
  type ClientId,
} from "./uninstall-local.ts"

const cleanups: string[] = []

function makeTempDir(prefix: string): string {
  const base = join(tmpdir(), "opencode")
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, prefix))
  cleanups.push(dir)
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

/** A source tree carrying every dist/assets file the install requires (bin/ and package.json are generated). */
function seedSource(root: string, marker = "v1"): { distDir: string; assetsDir: string } {
  const distDir = join(root, "dist")
  const assetsDir = join(root, "assets")
  for (const rel of REQUIRED_INSTALLED_FILES) {
    const target = rel.startsWith("dist/")
      ? join(distDir, rel.slice("dist/".length))
      : rel.startsWith("assets/")
        ? join(assetsDir, rel.slice("assets/".length))
        : undefined
    if (target === undefined) continue
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${rel} ${marker}\n`)
  }
  return { distDir, assetsDir }
}

function coreInput(workspace: string, installRoot: string, overrides: Partial<Parameters<typeof installCore>[0]> = {}) {
  return {
    ...seedSource(join(workspace, "source")),
    installRoot,
    version: "1.0.0",
    gitSha: "abc1234",
    source: "/repo",
    now: () => new Date("2026-12-09T00:00:00.000Z"),
    ...overrides,
  }
}

function fileStamps(root: string): Record<string, string> {
  const stamps: Record<string, string> = {}
  for (const entry of collectTree(root, { skipDsStore: false })) {
    const info = statSync(entry.abs)
    stamps[entry.rel] = `${info.ino}:${info.mtimeMs}:${info.size}`
  }
  return stamps
}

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

  test("requires shared common principle assets including the leaf write gate", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/common-base.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/common-write.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/common-write-leaf.md")
  })

  test("requires the reasoning-failure fragment", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/reasoning-failures.md")
  })

  test("requires the shared prompt fragments", () => {
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/code-engineer-junior-scope.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/code-engineer-senior-scope.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/research-leaf.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/dispatch-hub.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/dispatch-framing.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/principles/dispatch-native.md")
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
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/claudeopus55.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/claudesonnet56.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/claudeopus56.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini38flash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini4argon.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini4neon.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/gemini4hydrogen.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/deepseekflash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/deepseekv41flash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/glm53flash.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/glm53.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/grok47.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/kimik31pro.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/kimik3.md")
    expect(REQUIRED_INSTALLED_FILES).toContain("assets/model-prompts/qwen38max.md")
  })
})

describe("REQUIRED_INSTALLED_FILES (CLI/hook bundles and shims)", () => {
  test("requires the six CLI/hook bundles and the five additional shims", () => {
    for (const bundle of [
      "janus-config.js",
      "janus-context.js",
      "janus-grok.js",
      "grok-hook-runner.js",
      "janus-uninstall.js",
      "janus-milestone.js",
    ]) {
      expect(REQUIRED_INSTALLED_FILES).toContain(`dist/${bundle}`)
    }
    for (const shim of ["janus-config", "janus-context", "janus-grok", "janus-uninstall", "janus-milestone"]) {
      expect(REQUIRED_INSTALLED_FILES).toContain(`bin/${shim}`)
    }
  })

  test("every shim execs its own bundle by the final install root", () => {
    expect(INSTALLED_SHIMS).toHaveLength(6)
    expect(INSTALLED_SHIMS.map((shim) => shim.name).sort()).toEqual(
      ["janus-config", "janus-context", "janus-grok", "janus-keys", "janus-milestone", "janus-uninstall"],
    )
    expect(shimContent("/opt/janus", "janus-uninstall.js")).toBe(
      '#!/bin/sh\nexec bun "/opt/janus/dist/janus-uninstall.js" "$@"\n',
    )
    expect(shimContent("/opt/janus", "janus-milestone.js")).toBe(
      '#!/bin/sh\nexec bun "/opt/janus/dist/janus-milestone.js" "$@"\n',
    )
    expect(keysShimContent("/opt/janus")).toBe(shimContent("/opt/janus", "janus-keys.js"))
    for (const shim of INSTALLED_SHIMS) {
      expect(REQUIRED_INSTALLED_FILES).toContain(`bin/${shim.name}`)
      expect(REQUIRED_INSTALLED_FILES).toContain(`dist/${shim.bundle}`)
    }
  })
})

describe("installCore", () => {
  test("a fresh install stages shims with the final root, a v2 build record, and removes the stage dir", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "prefix", "janus-agent-plugin")

    const result = installCore(coreInput(workspace, installRoot, { pid: 4242 }))

    expect(result.status).toBe("swapped")
    expect(result.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(verifyInstalledManifest(installRoot)).toEqual([])
    expect(readFileSync(join(installRoot, "bin", "janus-grok"), "utf8")).toBe(
      `#!/bin/sh\nexec bun "${join(installRoot, "dist", "janus-grok.js")}" "$@"\n`,
    )
    expect(readFileSync(join(installRoot, "bin", "janus-milestone"), "utf8")).toBe(
      `#!/bin/sh\nexec bun "${join(installRoot, "dist", "janus-milestone.js")}" "$@"\n`,
    )
    expect(statSync(join(installRoot, "bin", "janus-uninstall")).mode & 0o111).not.toBe(0)
    expect(statSync(join(installRoot, "bin", "janus-milestone")).mode & 0o111).not.toBe(0)
    const meta = JSON.parse(readFileSync(join(installRoot, "build-meta.json"), "utf8")) as Record<string, unknown>
    expect(meta).toEqual({
      schemaVersion: 2,
      version: "1.0.0",
      gitSha: "abc1234",
      contentHash: result.contentHash,
      builtAt: "2026-12-09T00:00:00.000Z",
      source: "/repo",
    })
    expect(existsSync(`${installRoot}.stage-4242`)).toBe(false)
    expect(readdirSync(dirname(installRoot))).toEqual(["janus-agent-plugin"])
  })

  test("the content hash ignores the stage directory name, build-meta.json and .DS_Store", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    writeFileSync(join(input.distDir, ".DS_Store"), "noise")

    const first = installCore({ ...input, pid: 1001 })
    const staleMeta = readFileSync(join(installRoot, "build-meta.json"), "utf8")
    const second = installCore({ ...input, pid: 2002, gitSha: "other", now: () => new Date("2027-01-01T00:00:00.000Z") })

    expect(second.contentHash).toBe(first.contentHash)
    expect(existsSync(join(installRoot, "dist", ".DS_Store"))).toBe(false)
    expect(second.status).toBe("reused")
    expect(readFileSync(join(installRoot, "build-meta.json"), "utf8")).toBe(staleMeta)
  })

  test("an unchanged core makes 0 writes to installRoot", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    const before = fileStamps(installRoot)
    const rootStamp = statSync(installRoot).mtimeMs

    const again = installCore({ ...input, now: () => new Date("2030-01-01T00:00:00.000Z") })

    expect(again.status).toBe("reused")
    expect(again.written).toEqual([])
    expect(again.pruned).toEqual([])
    expect(fileStamps(installRoot)).toEqual(before)
    expect(statSync(installRoot).mtimeMs).toBe(rootStamp)
  })

  test("a legacy v1 build record with a stale gitSha is live-hashed: unchanged tree means 0 writes, meta untouched", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    const legacy = `${JSON.stringify({ version: "0.2.0", gitSha: "3810aa1", builtAt: "2026-10-01T00:00:00.000Z", source: "/old" }, null, 2)}\n`
    writeFileSync(join(installRoot, "build-meta.json"), legacy)
    const before = fileStamps(installRoot)

    const result = installCore(input)

    expect(result.status).toBe("reused")
    expect(result.written).toEqual([])
    expect(readFileSync(join(installRoot, "build-meta.json"), "utf8")).toBe(legacy)
    expect(fileStamps(installRoot)).toEqual(before)
  })

  test("a legacy v1 record over a changed tree swaps and upgrades the record to v2", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    writeFileSync(join(installRoot, "build-meta.json"), JSON.stringify({ version: "0.2.0", gitSha: "3810aa1" }))
    writeFileSync(join(installRoot, "assets", "agents", "janus.md"), "hand-edited\n")

    const result = installCore(input)

    expect(result.status).toBe("swapped")
    expect(result.written).toEqual(["assets/agents/janus.md", "build-meta.json"])
    expect(readFileSync(join(installRoot, "assets", "agents", "janus.md"), "utf8")).toBe("assets/agents/janus.md v1\n")
    const meta = JSON.parse(readFileSync(join(installRoot, "build-meta.json"), "utf8")) as { schemaVersion?: number }
    expect(meta.schemaVersion).toBe(2)
  })

  test("a changed core swaps only changed files, in dependency order, and never removes installRoot", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    const rootInode = statSync(installRoot).ino
    const untouched = statSync(join(installRoot, "dist", "memory-mcp-server.js"))

    writeFileSync(join(input.distDir, "index.js"), "new entry\n")
    writeFileSync(join(input.distDir, "janus-keys.js"), "new keys\n")
    writeFileSync(join(input.assetsDir, "agents", "janus.md"), "new prompt\n")
    writeFileSync(join(input.assetsDir, "principles", "common-base.md"), "new base\n")

    const result = installCore({ ...input, version: "9.9.9" })

    expect(result.status).toBe("swapped")
    expect(result.written).toEqual([
      "assets/agents/janus.md",
      "assets/principles/common-base.md",
      "dist/janus-keys.js",
      "dist/index.js",
      "package.json",
      "build-meta.json",
    ])
    expect(statSync(installRoot).ino).toBe(rootInode)
    const after = statSync(join(installRoot, "dist", "memory-mcp-server.js"))
    expect([after.ino, after.mtimeMs]).toEqual([untouched.ino, untouched.mtimeMs])
    expect(readFileSync(join(installRoot, "dist", "index.js"), "utf8")).toBe("new entry\n")
    expect(JSON.parse(readFileSync(join(installRoot, "package.json"), "utf8")).version).toBe("9.9.9")
    expect(readdirSync(installRoot).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("a moved install root rewrites the shims (they embed the final root)", () => {
    const workspace = makeTempDir("janus-core-")
    const first = join(workspace, "a", "janus-agent-plugin")
    const second = join(workspace, "b", "janus-agent-plugin")
    const input = coreInput(workspace, first)

    const a = installCore(input)
    const b = installCore({ ...input, installRoot: second })

    expect(b.contentHash).not.toBe(a.contentHash)
    expect(readFileSync(join(second, "bin", "janus-keys"), "utf8")).toContain(join(second, "dist", "janus-keys.js"))
  })

  test("obsolete managed files are pruned (with emptied directories); foreign root files are kept", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    mkdirSync(join(installRoot, "assets", "retired"), { recursive: true })
    writeFileSync(join(installRoot, "assets", "retired", "old.md"), "obsolete\n")
    writeFileSync(join(installRoot, "dist", "retired-bundle.js"), "obsolete\n")
    writeFileSync(join(installRoot, "notes.txt"), "mine\n")

    const result = installCore(input)

    expect(result.status).toBe("swapped")
    expect(result.pruned).toEqual(["assets/retired/old.md", "dist/retired-bundle.js"])
    expect(existsSync(join(installRoot, "assets", "retired"))).toBe(false)
    expect(existsSync(join(installRoot, "dist", "retired-bundle.js"))).toBe(false)
    expect(readFileSync(join(installRoot, "notes.txt"), "utf8")).toBe("mine\n")
    expect(statSync(installRoot).isDirectory()).toBe(true)
  })

  test("an incomplete source fails before installRoot is touched", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    const before = fileStamps(installRoot)
    rmSync(join(input.distDir, "janus-grok.js"))
    writeFileSync(join(input.distDir, "index.js"), "would be a change\n")

    expect(() => installCore(input)).toThrow(/missing: dist\/janus-grok\.js/)

    expect(fileStamps(installRoot)).toEqual(before)
    expect(readdirSync(workspace).filter((name) => name.includes(".stage-"))).toEqual([])
  })

  test("refuses to write into a non-empty directory that is not a Janus install", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "someone-elses-dir")
    mkdirSync(installRoot, { recursive: true })
    writeFileSync(join(installRoot, "precious.txt"), "keep\n")

    expect(() => installCore(coreInput(workspace, installRoot))).toThrow(InstallError)

    expect(readdirSync(installRoot)).toEqual(["precious.txt"])
  })

  test("a foreign non-empty directory with a {} or schema-invalid build-meta.json is refused like any other foreign directory", () => {
    for (const record of [{}, { version: "1.0.0" }, { schemaVersion: 2, version: "1", gitSha: "x", contentHash: "sha256:no", builtAt: "2026-12-09T00:00:00.000Z", source: "/r" }]) {
      const workspace = makeTempDir("janus-core-")
      const installRoot = join(workspace, "foreign")
      mkdirSync(join(installRoot, "dist"), { recursive: true })
      writeFileSync(join(installRoot, "build-meta.json"), JSON.stringify(record))
      writeFileSync(join(installRoot, "dist", "mine.js"), "not janus\n")
      const before = fileStamps(installRoot)

      expect(() => installCore(coreInput(workspace, installRoot))).toThrow(InstallError)

      expect(fileStamps(installRoot)).toEqual(before)
    }
  })

  test("a matching tree writes NOTHING even when build-meta.json is missing", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    rmSync(join(installRoot, "build-meta.json"))
    const before = fileStamps(installRoot)

    const result = installCore(input)

    expect(result.status).toBe("reused")
    expect(result.written).toEqual([])
    expect(existsSync(join(installRoot, "build-meta.json"))).toBe(false)
    expect(fileStamps(installRoot)).toEqual(before)
    expect(result.metaNote).toContain("missing")
  })

  test("a matching tree writes NOTHING when build-meta.json is malformed", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    writeFileSync(join(installRoot, "build-meta.json"), "{ not json")
    const before = fileStamps(installRoot)

    const result = installCore(input)

    expect(result.status).toBe("reused")
    expect(result.written).toEqual([])
    expect(readFileSync(join(installRoot, "build-meta.json"), "utf8")).toBe("{ not json")
    expect(fileStamps(installRoot)).toEqual(before)
    expect(result.metaNote).toContain("unreadable")
  })

  test("a matching tree with a legacy v1 record stays untouched and is reported as legacy", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)
    const legacy = `${JSON.stringify({ version: "0.2.0", gitSha: "3810aa1", builtAt: "2026-10-01T00:00:00.000Z", source: "/old" })}\n`
    writeFileSync(join(installRoot, "build-meta.json"), legacy)
    const before = fileStamps(installRoot)

    const result = installCore(input)

    expect(result.written).toEqual([])
    expect(readFileSync(join(installRoot, "build-meta.json"), "utf8")).toBe(legacy)
    expect(fileStamps(installRoot)).toEqual(before)
    expect(result.metaNote).toContain("legacy")
  })

  test("a matching tree with a current v2 record carries no meta note", () => {
    const workspace = makeTempDir("janus-core-")
    const installRoot = join(workspace, "janus-agent-plugin")
    const input = coreInput(workspace, installRoot)
    installCore(input)

    expect(installCore(input).metaNote).toBeUndefined()
  })

  test("hashing is deterministic and covers the execute bit", () => {
    const workspace = makeTempDir("janus-core-")
    const dir = join(workspace, "tree")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "a"), "same")
    const plain = contentHashOf(collectTree(dir))
    expect(contentHashOf(collectTree(dir))).toBe(plain)
    chmodSync(join(dir, "a"), 0o755)
    expect(contentHashOf(collectTree(dir))).not.toBe(plain)
  })
})

describe("removeStaleStageDirs", () => {
  test("removes only dead-pid stage siblings of this install root", () => {
    const workspace = makeTempDir("janus-stale-")
    const installRoot = join(workspace, "janus-agent-plugin")
    for (const name of [
      "janus-agent-plugin.stage-111",
      "janus-agent-plugin.stage-222",
      "janus-agent-plugin.stage-notapid",
      "janus-agent-plugin-other.stage-333",
    ]) {
      mkdirSync(join(workspace, name))
    }

    const removed = removeStaleStageDirs(installRoot, (pid) => pid === 222)

    expect(removed).toEqual(["janus-agent-plugin.stage-111"])
    expect(readdirSync(workspace).sort()).toEqual([
      "janus-agent-plugin-other.stage-333",
      "janus-agent-plugin.stage-222",
      "janus-agent-plugin.stage-notapid",
    ])
  })
})

describe("client selection", () => {
  test("parses --client in both spellings and rejects bad input", () => {
    expect(parseInstallArgs([])).toEqual({})
    expect(parseInstallArgs(["--client", "grok-build"])).toEqual({ client: "grok-build" })
    expect(parseInstallArgs(["--client=all"])).toEqual({ client: "all" })
    expect(parseInstallArgs(["--client", "cursor"])).toEqual({ error: expect.stringContaining('invalid --client value "cursor"') })
    expect(parseInstallArgs(["--client"])).toEqual({ error: "--client needs a value" })
    expect(parseInstallArgs(["--frobnicate"])).toEqual({ error: "unknown argument: --frobnicate" })
    expect(parseInstallArgs(["--help"])).toBe("help")
  })

  test("JANUS_INSTALL_DIR forces none unless --client is explicit", () => {
    expect(effectiveClientSelection({}, {})).toBe("auto")
    expect(effectiveClientSelection({}, { JANUS_INSTALL_DIR: "/tmp/x" })).toBe("none")
    expect(effectiveClientSelection({ client: "opencode" }, { JANUS_INSTALL_DIR: "/tmp/x" })).toBe("opencode")
    expect(effectiveClientSelection({ client: "auto" }, { JANUS_INSTALL_DIR: "/tmp/x" })).toBe("auto")
  })

  test("auto detects present clients; all/none/explicit ignore detection", () => {
    const home = makeTempDir("janus-clients-")
    const env: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: join(home, "config") }
    expect(detectClients(env)).toEqual([])
    mkdirSync(join(home, ".cursor"))
    expect(detectClients(env)).toEqual(["grok-build"])
    mkdirSync(join(home, "config", "opencode"), { recursive: true })

    expect(resolveClients("auto", env)).toEqual(["opencode", "grok-build"])
    expect(resolveClients("none", env)).toEqual([])
    expect(resolveClients("all", {})).toEqual(["opencode", "grok-build"])
    expect(resolveClients("opencode", {})).toEqual(["opencode"])
    expect(resolveClients("grok-build", {})).toEqual(["grok-build"])
  })
})

describe("syncClients", () => {
  function syncEnv(home: string): NodeJS.ProcessEnv {
    return {
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
      XDG_DATA_HOME: join(home, "data"),
    }
  }

  function deps(
    env: NodeJS.ProcessEnv,
    sync: Partial<Record<ClientId, () => Promise<SyncOutcome>>>,
    errors: string[],
  ): ClientSyncDeps {
    const synced = async (): Promise<SyncOutcome> => ({ status: "synced" })
    return {
      env,
      installRoot: "/opt/janus-agent-plugin",
      contentHash: "sha256:abc",
      err: (line) => errors.push(line),
      now: () => new Date("2026-12-09T01:02:03.000Z"),
      sync: { opencode: sync.opencode ?? synced, "grok-build": sync["grok-build"] ?? synced },
    }
  }

  test("a legacy config.jsonc without the client file skips that client loudly and records nothing", async () => {
    const home = makeTempDir("janus-sync-")
    const env = syncEnv(home)
    mkdirSync(join(home, "config", "janus-agent"), { recursive: true })
    writeFileSync(join(home, "config", "janus-agent", "config.jsonc"), '{ "consultant_model": "x" }\n')
    const errors: string[] = []
    let called = 0
    const count = async (): Promise<SyncOutcome> => {
      called += 1
      return { status: "synced" }
    }

    const reports = await syncClients(["opencode", "grok-build"], deps(env, { opencode: count, "grok-build": count }, errors))

    expect(called).toBe(0)
    expect(reports.map((report) => report.status)).toEqual(["skipped", "skipped"])
    const banner = errors.join("\n")
    expect(banner).toContain("WARNING: opencode command sync SKIPPED")
    expect(banner).toContain("WARNING: grok-build command sync SKIPPED")
    expect(banner).toContain(join(home, "config", "janus-agent", "config.jsonc"))
    expect(existsSync(installedClientsPath(env))).toBe(false)
  })

  test("the per-client file clears the legacy diagnostic for that client only", async () => {
    const home = makeTempDir("janus-sync-")
    const env = syncEnv(home)
    const configDir = join(home, "config", "janus-agent")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "config.jsonc"), "{}\n")
    writeFileSync(join(configDir, "opencode.jsonc"), "{}\n")
    const errors: string[] = []

    const reports = await syncClients(["opencode", "grok-build"], deps(env, {}, errors))

    expect(reports.map((report) => `${report.client}:${report.status}`)).toEqual(["opencode:synced", "grok-build:skipped"])
    expect(Object.keys(readInstalledClients(env).clients)).toEqual(["opencode"])
  })

  test("synced clients are recorded externally and merged with earlier records; skipped and failed are not recorded", async () => {
    const home = makeTempDir("janus-sync-")
    const env = syncEnv(home)
    const errors: string[] = []
    await syncClients(["grok-build"], deps(env, {}, errors))

    const reports = await syncClients(
      ["opencode", "grok-build"],
      deps(
        env,
        {
          opencode: async () => ({ status: "skipped", reason: "install_commands is false" }),
          "grok-build": async () => {
            throw new Error("boom")
          },
        },
        errors,
      ),
    )

    expect(reports).toEqual([
      { client: "opencode", status: "skipped", detail: "install_commands is false" },
      { client: "grok-build", status: "failed", detail: "boom" },
    ])
    expect(errors.join("\n")).toContain("ERROR: grok-build sync failed: boom")
    expect(readInstalledClients(env)).toEqual({
      schemaVersion: 1,
      clients: {
        "grok-build": {
          installRoot: "/opt/janus-agent-plugin",
          contentHash: "sha256:abc",
          syncedAt: "2026-12-09T01:02:03.000Z",
        },
      },
    })
    expect(installedClientsPath(env)).toBe(join(home, "state", "janus-agent", "installed-clients.json"))
  })

  test("syncOpencodeCommands honors JANUS_SKIP_COMMAND_SYNC and otherwise writes the commands into the config dir", async () => {
    const home = makeTempDir("janus-sync-")
    const env = syncEnv(home)

    expect(await syncOpencodeCommands({ ...env, JANUS_SKIP_COMMAND_SYNC: "1" })).toEqual({
      status: "skipped",
      reason: "JANUS_SKIP_COMMAND_SYNC=1",
    })
    expect(existsSync(join(home, "config", "opencode"))).toBe(false)

    expect(await syncOpencodeCommands(env)).toEqual({ status: "synced" })
    expect(readdirSync(join(home, "config", "opencode", "commands")).sort()).toEqual([
      "janus-config.md",
      "janus-memory.md",
      "janus-models.md",
    ])
  })

  test("syncGrokBuild runs the INSTALLED janus-grok bundle with `install` and fails on a non-zero exit", async () => {
    const workspace = makeTempDir("janus-grok-sync-")
    const installRoot = join(workspace, "janus-agent-plugin")
    mkdirSync(join(installRoot, "dist"), { recursive: true })
    writeFileSync(
      join(installRoot, "dist", "janus-grok.js"),
      'import { writeFileSync } from "node:fs"\nwriteFileSync(process.env.STUB_MARK, process.argv.slice(2).join(" "))\nprocess.exit(Number(process.env.STUB_EXIT ?? "0"))\n',
    )
    const mark = join(workspace, "mark.txt")

    expect(await syncGrokBuild(installRoot, { ...process.env, STUB_MARK: mark, STUB_EXIT: "0" })).toEqual({ status: "synced" })
    expect(readFileSync(mark, "utf8")).toBe("install")

    await expect(syncGrokBuild(installRoot, { ...process.env, STUB_MARK: mark, STUB_EXIT: "3" })).rejects.toThrow(
      "janus-grok install exited with code 3",
    )
  })
})
