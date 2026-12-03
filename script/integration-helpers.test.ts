import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "bun:test"
import {
  authorWriterAssetPathForEntry,
  buildNpmIsolationEnv,
  computeInstallMetadata,
  isV2HostVersion,
  parseHostVersion,
  readInstallManifest,
  resolvePluginEntry,
  resolveV2Host,
  toFileUrl,
} from "./integration-helpers.ts"

const scratch = mkdtempSync(join(tmpdir(), "opencode", "integration-helpers-"))
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function writeFakeHost(name: string, versionOutput: string): string {
  const path = join(scratch, name)
  writeFileSync(path, `#!/bin/sh\necho "opencode v${versionOutput}"\n`)
  chmodSync(path, 0o755)
  return path
}

function writeInstalledPlugin(name: string, manifest: unknown): string {
  const dir = join(scratch, name)
  mkdirSync(join(dir, "dist"), { recursive: true })
  mkdirSync(join(dir, "assets", "agents"), { recursive: true })
  writeFileSync(join(dir, "dist", "index.js"), "export default {}\n")
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest))
  return dir
}

describe("authorWriterAssetPathForEntry", () => {
  test("resolves the author-writer asset for an installed bundle entry", () => {
    expect(authorWriterAssetPathForEntry("/tmp/stage/janus-agent-plugin/dist/index.js")).toBe(
      "/tmp/stage/janus-agent-plugin/assets/agents/author-writer.md",
    )
  })

  test("resolves the author-writer asset from a file:// URL", () => {
    expect(
      authorWriterAssetPathForEntry("file:///tmp/stage/janus-agent-plugin/dist/index.js"),
    ).toBe("/tmp/stage/janus-agent-plugin/assets/agents/author-writer.md")
  })

  test("returns undefined for a source-mode entry", () => {
    expect(
      authorWriterAssetPathForEntry("/repo/packages/opencode-adapter/src/index.ts"),
    ).toBeUndefined()
  })

  test("decodes a file:// URL with encoded spaces", () => {
    expect(authorWriterAssetPathForEntry("file:///tmp/my%20dir/janus-agent-plugin/dist/index.js")).toBe(
      "/tmp/my dir/janus-agent-plugin/assets/agents/author-writer.md",
    )
  })
})

describe("toFileUrl", () => {
  test("leaves an existing file:// URL unchanged", () => {
    expect(toFileUrl("file:///tmp/stage/dist/index.js")).toBe("file:///tmp/stage/dist/index.js")
  })

  test("encodes spaces in a bare path using pathToFileURL", () => {
    expect(toFileUrl("/tmp/my dir/dist/index.js")).toBe("file:///tmp/my%20dir/dist/index.js")
  })
})

describe("computeInstallMetadata", () => {
  test("returns the install directory and its manifest entry path", () => {
    expect(computeInstallMetadata("/tmp/janus-agent-plugin")).toEqual({
      installDir: "/tmp/janus-agent-plugin",
      entry: "/tmp/janus-agent-plugin/dist/index.js",
    })
  })
})

describe("readInstallManifest", () => {
  test("reads name, main, and exports[\".\"] and resolves the entry", () => {
    const dir = writeInstalledPlugin("valid-plugin", {
      name: "@janus-agent/opencode-adapter",
      version: "0.2.0",
      type: "module",
      main: "dist/index.js",
      exports: { ".": "./dist/index.js" },
      private: true,
    })

    expect(readInstallManifest(dir)).toEqual({
      name: "@janus-agent/opencode-adapter",
      version: "0.2.0",
      main: "dist/index.js",
      exportsDot: "./dist/index.js",
      entry: join(dir, "dist", "index.js"),
    })
  })

  test("hard-fails when exports[\".\"] is missing", () => {
    const dir = writeInstalledPlugin("no-exports-plugin", {
      name: "@janus-agent/opencode-adapter",
      version: "0.2.0",
      main: "dist/index.js",
    })

    expect(() => readInstallManifest(dir)).toThrow(/exports\["."\]/)
  })

  test("hard-fails when the manifest is missing", () => {
    expect(() => readInstallManifest(join(scratch, "absent"))).toThrow(/install:local/)
  })
})

describe("resolvePluginEntry", () => {
  test("resolves an override install directory through its manifest", () => {
    const dir = writeInstalledPlugin("override-plugin", {
      name: "@janus-agent/opencode-adapter",
      version: "0.2.0",
      main: "dist/index.js",
      exports: { ".": "./dist/index.js" },
    })

    const result = resolvePluginEntry({ JANUS_PLUGIN_ENTRY: dir })

    expect(result.kind).toBe("override")
    expect(result.installDir).toBe(dir)
    expect(result.entry).toBe(join(dir, "dist", "index.js"))
  })

  test("defaults to the standard $XDG_DATA_HOME/janus-agent-plugin directory", () => {
    const dataHome = join(scratch, "xdg")
    const installDir = writeInstalledPlugin(join("xdg", "janus-agent-plugin"), {
      name: "@janus-agent/opencode-adapter",
      version: "0.2.0",
      main: "dist/index.js",
      exports: { ".": "./dist/index.js" },
    })

    const result = resolvePluginEntry({ XDG_DATA_HOME: dataHome })

    expect(result.kind).toBe("installed")
    expect(result.installDir).toBe(installDir)
    expect(result.entry).toBe(join(installDir, "dist", "index.js"))
  })
})

describe("host version parsing", () => {
  test("parses the opencode --version banner", () => {
    expect(parseHostVersion("opencode v2.4.3")).toBe("2.4.3")
    expect(parseHostVersion("opencode 1.18.32\n")).toBe("1.18.32")
  })

  test("accepts V2 at or above the pinned version and rejects V1", () => {
    expect(isV2HostVersion("2.4.3")).toBe(true)
    expect(isV2HostVersion("2.5.0")).toBe(true)
    expect(isV2HostVersion("2.4.2")).toBe(false)
    expect(isV2HostVersion("1.18.32")).toBe(false)
    expect(isV2HostVersion("3.0.0")).toBe(false)
  })
})

describe("buildNpmIsolationEnv", () => {
  test("points every writable npm/home/XDG knob beneath the temp prefix and leaks no developer-home path", () => {
    const prefix = mkdtempSync(join(tmpdir(), "opencode", "npm-isolation-"))
    try {
      const parent = {
        HOME: "/home/dev",
        XDG_CONFIG_HOME: "/home/dev/.config",
        XDG_DATA_HOME: "/home/dev/.local/share",
        XDG_STATE_HOME: "/home/dev/.local/state",
        XDG_CACHE_HOME: "/home/dev/.cache",
        npm_config_cache: "/home/dev/.npm",
        npm_config_userconfig: "/home/dev/.npmrc",
        PATH: "/usr/bin:/opt/homebrew/bin",
        LANG: "en_US.UTF-8",
      }

      const { env } = buildNpmIsolationEnv(prefix, parent)

      for (const key of [
        "HOME",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "npm_config_cache",
        "npm_config_logs_dir",
        "npm_config_userconfig",
        "npm_config_globalconfig",
        "npm_config_prefix",
      ] as const) {
        const value = env[key]
        expect(typeof value).toBe("string")
        expect(value?.startsWith(prefix)).toBe(true)
      }
      expect(env.PATH).toBe("/usr/bin:/opt/homebrew/bin")
      expect(env.LANG).toBe("en_US.UTF-8")
      // No developer-home path survives anywhere in the spawned env.
      expect(JSON.stringify(env)).not.toContain("/home/dev")
      // The isolated config files exist and are empty (no inherited ~/.npmrc).
      expect(existsSync(join(prefix, ".npmrc"))).toBe(true)
      expect(existsSync(join(prefix, ".npm-globalrc"))).toBe(true)
    } finally {
      rmSync(prefix, { recursive: true, force: true })
    }
  })
})

describe("resolveV2Host", () => {
  test("accepts a V2 override and reports the env tier", async () => {
    const host = writeFakeHost("fake-v2", "2.4.3")

    const resolved = await resolveV2Host({ JANUS_V2_HOST: host })

    expect(resolved.tier).toBe("env")
    expect(resolved.binary).toBe(host)
    expect(resolved.version).toBe("2.4.3")
  })

  test("rejects the global V1 host explicitly, naming the version", async () => {
    const host = writeFakeHost("fake-v1", "1.18.32")

    await expect(resolveV2Host({ JANUS_V2_HOST: host })).rejects.toThrow(/v1\.18\.32/)
    await expect(resolveV2Host({ JANUS_V2_HOST: host })).rejects.toThrow(/not a V2 host/)
  })

  test("hard-fails when the override path is missing", async () => {
    const missing = join(scratch, "does-not-exist")

    await expect(resolveV2Host({ JANUS_V2_HOST: missing })).rejects.toThrow(/missing host binary/)
  })
})
