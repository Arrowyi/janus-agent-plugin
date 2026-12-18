import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { installConfigCommand, installMemoryCommands, installModelsCommand } from "../packages/opencode-adapter/src/command-installer.ts"
import { installConsultationSkills } from "../packages/opencode-adapter/src/skill-installer.ts"
import { GROK_GENERATED_FINGERPRINT } from "../packages/grok-build-adapter/src/exporter.ts"
import {
  PURGE_CONFIRMATION_PHRASE,
  backupAndVerify,
  collectTree,
  findInstallRootReferences,
  installedClientsPath,
  isJanusInstallRoot,
  parseUninstallArgs,
  readInstalledClients,
  resolveInstallRoot,
  resolvePurgeTargets,
  resolveUninstallRoot,
  runUninstall,
  writeInstalledClients,
  type UninstallDeps,
  type UninstallOptions,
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
    if (dir === undefined) continue
    // A test may leave an unreadable file behind on purpose.
    try {
      for (const entry of collectTree(dir, { skipDsStore: false })) chmodSync(entry.abs, 0o644)
    } catch {
      // Best effort: the removal below reports a real problem.
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

interface Sandbox {
  readonly home: string
  readonly env: NodeJS.ProcessEnv
  readonly installRoot: string
  readonly opencodeDir: string
  readonly cursorDir: string
  readonly dataDir: string
  readonly stateDir: string
  readonly configDir: string
  readonly cacheDir: string
}

function makeSandbox(): Sandbox {
  const home = makeTempDir("janus-uninstall-")
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
  }
  return {
    home,
    env,
    installRoot: join(home, "data", "janus-agent-plugin"),
    opencodeDir: join(home, "config", "opencode"),
    cursorDir: join(home, ".cursor"),
    dataDir: join(home, "data", "janus-agent"),
    stateDir: join(home, "state", "janus-agent"),
    configDir: join(home, "config", "janus-agent"),
    cacheDir: join(home, "cache", "janus-agent"),
  }
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** A minimal Janus install root (v2 record), optionally with a foreign file next to the managed entries. */
function seedInstallRoot(root: string, foreign = false): void {
  writeFile(join(root, "package.json"), JSON.stringify({ name: "@janus-agent/opencode-adapter" }))
  writeFile(join(root, "build-meta.json"), JSON.stringify(VALID_V2_META))
  writeFile(join(root, "dist", "index.js"), "entry\n")
  writeFile(join(root, "dist", "janus-milestone.js"), "milestone\n")
  writeFile(join(root, "assets", "agents", "janus.md"), "prompt\n")
  writeFile(join(root, "bin", "janus-keys"), "#!/bin/sh\n")
  writeFile(join(root, "bin", "janus-milestone"), "#!/bin/sh\n")
  chmodSync(join(root, "bin", "janus-milestone"), 0o755)
  if (foreign) writeFile(join(root, "notes.txt"), "mine\n")
}

interface Harness {
  readonly deps: UninstallDeps
  readonly out: string[]
  readonly err: string[]
}

function harness(
  sandbox: Sandbox,
  overrides: Partial<UninstallDeps> & { readonly answer?: string } = {},
): Harness {
  const out: string[] = []
  const err: string[] = []
  const { answer, ...rest } = overrides
  return {
    out,
    err,
    deps: {
      env: sandbox.env,
      installRoot: sandbox.installRoot,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      interactive: true,
      prompt: async () => answer ?? "",
      now: () => new Date("2026-12-09T03:04:05.000Z"),
      backupRoot: join(sandbox.home, "backup"),
      ...rest,
    },
  }
}

const PLAIN: UninstallOptions = { force: false, purgeData: false }

const VALID_V2_META = {
  schemaVersion: 2,
  version: "1.0.0",
  gitSha: "abc1234",
  contentHash: `sha256:${"0".repeat(64)}`,
  builtAt: "2026-12-09T00:00:00.000Z",
  source: "/repo",
}

/** The legacy v1 record the previous installer shipped. */
const SHIPPED_V1_META = {
  version: "0.2.0",
  gitSha: "3810aa1",
  builtAt: "2026-10-01T00:00:00.000Z",
  source: "/old",
}

describe("parseUninstallArgs", () => {
  test("accepts --force and --purge-data (default scope all), rejects anything else", () => {
    expect(parseUninstallArgs([])).toEqual({ force: false, purgeData: false, client: "all" })
    expect(parseUninstallArgs(["--force", "--purge-data"])).toEqual({ force: true, purgeData: true, client: "all" })
    expect(parseUninstallArgs(["--help"])).toBe("help")
    expect(parseUninstallArgs(["--yes"])).toEqual({ error: "unknown argument: --yes" })
  })

  test("--client takes opencode|grok-build|all in both spellings and rejects bad input", () => {
    expect(parseUninstallArgs(["--client", "opencode"])).toEqual({ force: false, purgeData: false, client: "opencode" })
    expect(parseUninstallArgs(["--client=grok-build"])).toEqual({ force: false, purgeData: false, client: "grok-build" })
    expect(parseUninstallArgs(["--client", "all", "--force"])).toEqual({ force: true, purgeData: false, client: "all" })
    expect(parseUninstallArgs(["--client", "none"])).toEqual({ error: expect.stringContaining('invalid --client value "none"') })
    expect(parseUninstallArgs(["--client", "auto"])).toEqual({ error: expect.stringContaining('invalid --client value "auto"') })
    expect(parseUninstallArgs(["--client"])).toEqual({ error: "--client needs a value" })
  })

  test("--purge-data with a single-client scope is a usage error (data is global, not per-client)", () => {
    for (const client of ["opencode", "grok-build"]) {
      expect(parseUninstallArgs(["--client", client, "--purge-data"])).toEqual({
        error: expect.stringContaining("--purge-data"),
      })
    }
    expect(parseUninstallArgs(["--client", "all", "--purge-data"])).toEqual({ force: false, purgeData: true, client: "all" })
  })
})

describe("shared install contract", () => {
  test("resolveInstallRoot honors JANUS_INSTALL_DIR, XDG_DATA_HOME, then HOME", () => {
    expect(resolveInstallRoot({ JANUS_INSTALL_DIR: "/x/y" })).toBe("/x/y")
    expect(resolveInstallRoot({ XDG_DATA_HOME: "/d" })).toBe("/d/janus-agent-plugin")
    expect(resolveInstallRoot({ HOME: "/h" })).toBe("/h/.local/share/janus-agent-plugin")
  })

  test("collectTree skips .DS_Store, records the execute bit and hashes a symlink by its target", () => {
    const dir = makeTempDir("janus-tree-")
    writeFile(join(dir, "a.txt"), "a")
    writeFile(join(dir, "sub", ".DS_Store"), "noise")
    writeFile(join(dir, "sub", "run.sh"), "#!/bin/sh\n")
    chmodSync(join(dir, "sub", "run.sh"), 0o755)
    symlinkSync("a.txt", join(dir, "link"))

    const entries = collectTree(dir)

    expect(entries.map((entry) => `${entry.rel}:${entry.exec}`)).toEqual(["a.txt:false", "link:false", "sub/run.sh:true"])
    expect(collectTree(dir, { skipDsStore: false }).map((entry) => entry.rel)).toContain("sub/.DS_Store")
    expect(collectTree(dir, { entries: ["sub", "missing"] }).map((entry) => entry.rel)).toEqual(["sub/run.sh"])
  })

  test("the installed-clients state round-trips and a malformed file reads as empty", () => {
    const sandbox = makeSandbox()
    expect(readInstalledClients(sandbox.env)).toEqual({ schemaVersion: 1, clients: {} })
    const state = {
      schemaVersion: 1 as const,
      clients: { opencode: { installRoot: "/r", contentHash: "sha256:1", syncedAt: "2026-12-09T00:00:00.000Z" } },
    }

    writeInstalledClients(sandbox.env, state)
    expect(readInstalledClients(sandbox.env)).toEqual(state)
    expect(installedClientsPath(sandbox.env)).toBe(join(sandbox.stateDir, "installed-clients.json"))

    writeFile(installedClientsPath(sandbox.env), "{ not json")
    expect(readInstalledClients(sandbox.env)).toEqual({ schemaVersion: 1, clients: {} })
  })

  test("isJanusInstallRoot needs the manifest name or a recognizable v1/v2 build record", () => {
    const sandbox = makeSandbox()
    const root = join(sandbox.home, "r")
    mkdirSync(root)
    expect(isJanusInstallRoot(root)).toBe(false)
    writeFile(join(root, "package.json"), JSON.stringify({ name: "someone-else" }))
    expect(isJanusInstallRoot(root)).toBe(false)
    writeFile(join(root, "build-meta.json"), JSON.stringify(SHIPPED_V1_META))
    expect(isJanusInstallRoot(root)).toBe(true)
    writeFile(join(root, "build-meta.json"), JSON.stringify(VALID_V2_META))
    expect(isJanusInstallRoot(root)).toBe(true)

    rmSync(join(root, "build-meta.json"))
    writeFile(join(root, "package.json"), JSON.stringify({ name: "@janus-agent/opencode-adapter" }))
    expect(isJanusInstallRoot(root)).toBe(true)
  })

  test("a bare {} or any schema-invalid build record is NOT a Janus marker", () => {
    const sandbox = makeSandbox()
    const root = join(sandbox.home, "r")
    mkdirSync(root)
    const invalid: unknown[] = [
      {},
      [],
      "text",
      { version: "0.2.0" },
      { ...SHIPPED_V1_META, builtAt: undefined },
      { ...SHIPPED_V1_META, source: 7 },
      { ...SHIPPED_V1_META, gitSha: "" },
      { ...VALID_V2_META, contentHash: undefined },
      { ...VALID_V2_META, contentHash: "sha256:abc" },
      { ...VALID_V2_META, contentHash: `md5:${"a".repeat(64)}` },
      { ...VALID_V2_META, schemaVersion: 3 },
      { ...VALID_V2_META, version: 1 },
      { ...VALID_V2_META, builtAt: "not a date" },
    ]
    for (const record of invalid) {
      writeFile(join(root, "build-meta.json"), JSON.stringify(record))
      expect(isJanusInstallRoot(root)).toBe(false)
    }
  })

  test("resolveUninstallRoot prefers the install a dist/ bundle lives in, else the environment's root", () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    const bundleUrl = pathToFileURL(join(sandbox.installRoot, "dist", "janus-uninstall.js")).href
    expect(resolveUninstallRoot({ JANUS_INSTALL_DIR: "/elsewhere" }, bundleUrl)).toBe(sandbox.installRoot)

    const repoLikeUrl = pathToFileURL(join(sandbox.home, "repo", "dist", "janus-uninstall.js")).href
    expect(resolveUninstallRoot({ JANUS_INSTALL_DIR: sandbox.installRoot }, repoLikeUrl)).toBe(sandbox.installRoot)
  })
})

describe("findInstallRootReferences", () => {
  function configWith(sandbox: Sandbox, name: string, text: string): string {
    const path = join(sandbox.opencodeDir, name)
    writeFile(path, text)
    return path
  }

  test("detects the plugin directory, an entry inside it, file:// and ~ spellings, and tuple entries", () => {
    const sandbox = makeSandbox()
    const root = sandbox.installRoot
    const spellings = [
      `{ "plugins": [${JSON.stringify(root)}] }`,
      `// comment\n{ "plugin": [${JSON.stringify(`file://${root}/dist/index.js`)},], }`,
      `{ "plugins": [[${JSON.stringify(root)}, { "x": 1 }]] }`,
      `{ "plugins": ["~/data/janus-agent-plugin"] }`,
    ]
    for (const text of spellings) {
      rmSync(sandbox.opencodeDir, { recursive: true, force: true })
      const path = configWith(sandbox, "opencode.jsonc", text)
      expect(findInstallRootReferences(sandbox.env, root)).toEqual([path])
    }
  })

  test("ignores unrelated plugins and a similarly named sibling; absent configs are fine", () => {
    const sandbox = makeSandbox()
    expect(findInstallRootReferences(sandbox.env, sandbox.installRoot)).toEqual([])
    configWith(
      sandbox,
      "opencode.json",
      JSON.stringify({ plugins: ["other-plugin", `${sandbox.installRoot}-old`, "/somewhere/else"] }),
    )
    expect(findInstallRootReferences(sandbox.env, sandbox.installRoot)).toEqual([])
  })

  test("an unparseable config is matched textually and OPENCODE_CONFIG is checked too", () => {
    const sandbox = makeSandbox()
    const broken = configWith(sandbox, "opencode.json", `{ "plugins": [ ${JSON.stringify(sandbox.installRoot)} `)
    const extra = join(sandbox.home, "extra.json")
    writeFile(extra, JSON.stringify({ plugins: [sandbox.installRoot] }))

    expect(findInstallRootReferences({ ...sandbox.env, OPENCODE_CONFIG: extra }, sandbox.installRoot)).toEqual([broken, extra])
  })
})

describe("runUninstall — reference check", () => {
  test("refuses while an OpenCode config still references the install root, touching nothing", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    writeFile(join(sandbox.opencodeDir, "opencode.jsonc"), JSON.stringify({ plugins: [sandbox.installRoot] }))
    const { deps, err } = harness(sandbox)

    const code = await runUninstall(PLAIN, deps)

    expect(code).toBe(1)
    expect(err.join("\n")).toContain("still referenced")
    expect(existsSync(join(sandbox.installRoot, "dist", "index.js"))).toBe(true)
  })

  test("--force proceeds with a warning", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    writeFile(join(sandbox.opencodeDir, "opencode.jsonc"), JSON.stringify({ plugins: [sandbox.installRoot] }))
    const { deps, err } = harness(sandbox)

    const code = await runUninstall({ force: true, purgeData: false }, deps)

    expect(code).toBe(0)
    expect(err.join("\n")).toContain("WARNING: --force given")
    expect(existsSync(sandbox.installRoot)).toBe(false)
  })
})

describe("runUninstall — install root", () => {
  test("removes only the managed entries; a foreign file keeps the root in place", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot, true)
    const { deps, out } = harness(sandbox)

    const code = await runUninstall(PLAIN, deps)

    expect(code).toBe(0)
    expect(existsSync(join(sandbox.installRoot, "bin", "janus-milestone"))).toBe(false)
    expect(existsSync(join(sandbox.installRoot, "dist", "janus-milestone.js"))).toBe(false)
    expect(readdirSync(sandbox.installRoot)).toEqual(["notes.txt"])
    expect(out.join("\n")).toContain("kept (foreign files in the install root): notes.txt")
  })

  test("removes the root itself when nothing foreign is in it, and the sync state with it", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    writeInstalledClients(sandbox.env, { schemaVersion: 1, clients: {} })
    const { deps } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)

    expect(existsSync(sandbox.installRoot)).toBe(false)
    expect(existsSync(installedClientsPath(sandbox.env))).toBe(false)
  })

  test("refuses a non-empty directory that is not a Janus install root", async () => {
    const sandbox = makeSandbox()
    writeFile(join(sandbox.installRoot, "dist", "mine.js"), "not janus\n")
    const { deps, err } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(1)

    expect(err.join("\n")).toContain("is not a Janus install root")
    expect(existsSync(join(sandbox.installRoot, "dist", "mine.js"))).toBe(true)
  })

  test("a foreign directory whose build-meta.json is {} or schema-invalid is refused and nothing is deleted", async () => {
    for (const record of [{}, { version: "1" }, { ...VALID_V2_META, contentHash: "sha256:short" }]) {
      const sandbox = makeSandbox()
      writeFile(join(sandbox.installRoot, "build-meta.json"), JSON.stringify(record))
      writeFile(join(sandbox.installRoot, "dist", "mine.js"), "not janus\n")
      writeFile(join(sandbox.installRoot, "assets", "mine.md"), "not janus\n")
      writeFile(join(sandbox.installRoot, "package.json"), JSON.stringify({ name: "someone-else" }))
      const { deps, err } = harness(sandbox)

      expect(await runUninstall(PLAIN, deps)).toBe(1)

      expect(err.join("\n")).toContain("is not a Janus install root")
      expect(readdirSync(sandbox.installRoot).sort()).toEqual(["assets", "build-meta.json", "dist", "package.json"])
      expect(readFileSync(join(sandbox.installRoot, "dist", "mine.js"), "utf8")).toBe("not janus\n")
      expect(readFileSync(join(sandbox.installRoot, "package.json"), "utf8")).toBe('{"name":"someone-else"}')
    }
  })

  test("a missing install root is not an error", async () => {
    const sandbox = makeSandbox()
    const { deps, out } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)

    expect(out.join("\n")).toContain("does not exist; nothing to remove there")
  })
})

describe("runUninstall — OpenCode surface", () => {
  async function seedOpencodeSurface(sandbox: Sandbox): Promise<void> {
    await installMemoryCommands(sandbox.env)
    await installModelsCommand(sandbox.env)
    await installConfigCommand(sandbox.env)
    await installConsultationSkills(sandbox.env)
  }

  test("removes fingerprinted Janus commands and generated skills, keeps foreign and user-modified files", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    await seedOpencodeSurface(sandbox)
    writeFile(join(sandbox.opencodeDir, "commands", "my-command.md"), "---\ndescription: mine\n---\n")
    writeFile(join(sandbox.opencodeDir, "commands", "janus-config.md"), "<!-- user-modified -->\ncustomized\n")
    writeFile(join(sandbox.opencodeDir, "skills", "my-skill", "SKILL.md"), "---\nname: my-skill\n---\n")
    writeFile(join(sandbox.opencodeDir, "skills", "consultation-doc", "NOTES.md"), "mine\n")
    const { deps, out } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)

    expect(readdirSync(join(sandbox.opencodeDir, "commands")).sort()).toEqual(["janus-config.md", "my-command.md"])
    expect(readFileSync(join(sandbox.opencodeDir, "commands", "janus-config.md"), "utf8")).toContain("customized")
    expect(existsSync(join(sandbox.opencodeDir, "skills", "consultation"))).toBe(false)
    expect(existsSync(join(sandbox.opencodeDir, "skills", "consultation-design"))).toBe(false)
    expect(existsSync(join(sandbox.opencodeDir, "skills", "consultation-doc", "SKILL.md"))).toBe(false)
    expect(existsSync(join(sandbox.opencodeDir, "skills", "consultation-doc", "NOTES.md"))).toBe(true)
    expect(existsSync(join(sandbox.opencodeDir, "skills", "my-skill", "SKILL.md"))).toBe(true)
    expect(out.join("\n")).toContain("kept (not Janus-owned or user-modified)")
  })

  test("a client synced from another install root is left in place", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    await seedOpencodeSurface(sandbox)
    writeInstalledClients(sandbox.env, {
      schemaVersion: 1,
      clients: { opencode: { installRoot: join(sandbox.home, "other-root"), contentHash: "sha256:1", syncedAt: "2026-12-09T00:00:00.000Z" } },
    })
    const { deps, out } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)

    expect(existsSync(join(sandbox.opencodeDir, "commands", "janus-models.md"))).toBe(true)
    expect(out.join("\n")).toContain("OpenCode commands/skills were synced from")
  })
})

describe("runUninstall — Grok Build surface", () => {
  test("removes fingerprinted agents and the janus-memory entry, keeping foreign agents and MCP servers", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    writeFile(join(sandbox.cursorDir, "agents", "janus-tech-lead.md"), `---\nname: janus-tech-lead\n${GROK_GENERATED_FINGERPRINT}\nprompt\n`)
    writeFile(join(sandbox.cursorDir, "agents", "my-agent.md"), "mine\n")
    const memoryEntry = {
      command: "/usr/local/bin/bun",
      args: [join(sandbox.installRoot, "dist", "memory-mcp-server.js")],
      env: { JANUS_NAMESPACE: "default" },
    }
    const mcpPath = join(sandbox.cursorDir, "mcp.json")
    writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          foreign: { command: "foreign-server" },
          "janus-memory": memoryEntry,
        },
      }),
    )
    // The janus-memory entry is exporter-written state: record its canonical
    // hash so the provenance-backed uninstaller proves it is Janus-owned.
    const canonicalEntry = JSON.stringify({
      args: memoryEntry.args,
      command: memoryEntry.command,
      env: memoryEntry.env,
    })
    writeFile(
      join(sandbox.stateDir, "grok-export-provenance.json"),
      JSON.stringify({
        version: 2,
        created: {},
        entries: {
          [mcpPath]: {
            mcp: { "janus-memory": new Bun.CryptoHasher("sha256").update(canonicalEntry).digest("hex") },
          },
        },
      }),
    )
    const { deps, out } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)

    expect(existsSync(join(sandbox.cursorDir, "agents", "janus-tech-lead.md"))).toBe(false)
    expect(readFileSync(join(sandbox.cursorDir, "agents", "my-agent.md"), "utf8")).toBe("mine\n")
    const mcp = JSON.parse(readFileSync(join(sandbox.cursorDir, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> }
    expect(Object.keys(mcp.mcpServers)).toEqual(["foreign"])
    expect(out.join("\n")).toContain("janus-memory server entry")
  })

  test("a Grok cleanup failure aborts before the install root is removed", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    const { deps, err } = harness(sandbox, {
      removeGrokSurface: async () => {
        throw new Error("mcp.json is not valid JSON")
      },
    })

    expect(await runUninstall(PLAIN, deps)).toBe(1)

    expect(err.join("\n")).toContain("the install root was NOT removed")
    expect(existsSync(join(sandbox.installRoot, "dist", "index.js"))).toBe(true)
  })

  test("no ~/.cursor means nothing to clean for Grok Build", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    const { deps } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)
    expect(existsSync(sandbox.cursorDir)).toBe(false)
  })
})

describe("runUninstall — user data and --purge-data", () => {
  function seedData(sandbox: Sandbox): void {
    writeFile(join(sandbox.dataDir, "memory.sqlite3"), "memory-bytes")
    writeFile(join(sandbox.dataDir, "design", "p", "d", "design.md"), "design\n")
    writeFile(join(sandbox.stateDir, "journal", "p", "job.jsonl"), "{}\n")
    writeFile(join(sandbox.configDir, "opencode.jsonc"), "{}\n")
    writeFile(join(sandbox.cacheDir, "embeddings.bin"), "cache")
  }

  const dataExists = (sandbox: Sandbox): boolean =>
    [sandbox.dataDir, sandbox.stateDir, sandbox.configDir, sandbox.cacheDir].every((dir) => existsSync(dir))

  test("without --purge-data every data directory is preserved", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    seedData(sandbox)
    const { deps, out } = harness(sandbox)

    expect(await runUninstall(PLAIN, deps)).toBe(0)

    expect(dataExists(sandbox)).toBe(true)
    expect(out.join("\n")).toContain("kept your data")
  })

  test("--purge-data needs an interactive terminal: nothing changes otherwise", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    seedData(sandbox)
    const { deps, err } = harness(sandbox, { interactive: false })

    expect(await runUninstall({ force: false, purgeData: true }, deps)).toBe(2)

    expect(err.join("\n")).toContain("requires an interactive terminal")
    expect(dataExists(sandbox)).toBe(true)
    expect(existsSync(join(sandbox.installRoot, "dist", "index.js"))).toBe(true)
  })

  test("a wrong confirmation phrase changes nothing and makes no backup", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    seedData(sandbox)
    const { deps, err } = harness(sandbox, { answer: "purge janus data" })

    expect(await runUninstall({ force: false, purgeData: true }, deps)).toBe(1)

    expect(err.join("\n")).toContain("confirmation did not match")
    expect(dataExists(sandbox)).toBe(true)
    expect(existsSync(join(sandbox.home, "backup"))).toBe(false)
    expect(existsSync(join(sandbox.installRoot, "dist", "index.js"))).toBe(true)
  })

  test("the typed phrase triggers a verified backup, then deletion of the data directories", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    seedData(sandbox)
    const { deps, out } = harness(sandbox, { answer: PURGE_CONFIRMATION_PHRASE })

    expect(await runUninstall({ force: false, purgeData: true }, deps)).toBe(0)

    for (const dir of [sandbox.dataDir, sandbox.stateDir, sandbox.configDir, sandbox.cacheDir]) {
      expect(existsSync(dir)).toBe(false)
    }
    const backup = join(sandbox.home, "backup")
    expect(readFileSync(join(backup, "data", "memory.sqlite3"), "utf8")).toBe("memory-bytes")
    expect(readFileSync(join(backup, "data", "design", "p", "d", "design.md"), "utf8")).toBe("design\n")
    expect(readFileSync(join(backup, "config", "opencode.jsonc"), "utf8")).toBe("{}\n")
    expect(out.join("\n")).toContain(`backup verified: ${backup}`)
  })

  test("a backup that cannot be made aborts before anything is deleted or removed", async () => {
    const sandbox = makeSandbox()
    seedInstallRoot(sandbox.installRoot)
    seedData(sandbox)
    chmodSync(join(sandbox.dataDir, "memory.sqlite3"), 0o000)
    const { deps, err } = harness(sandbox, { answer: PURGE_CONFIRMATION_PHRASE })

    const code = await runUninstall({ force: false, purgeData: true }, deps)
    chmodSync(join(sandbox.dataDir, "memory.sqlite3"), 0o644)

    expect(code).toBe(1)
    expect(err.join("\n")).toContain("nothing was deleted")
    expect(dataExists(sandbox)).toBe(true)
    expect(existsSync(join(sandbox.installRoot, "dist", "index.js"))).toBe(true)
  })

  test("backupAndVerify rejects an existing or overlapping backup root and verifies a good copy", () => {
    const sandbox = makeSandbox()
    seedData(sandbox)
    const targets = resolvePurgeTargets(sandbox.env)

    expect(backupAndVerify(targets, join(sandbox.dataDir, "inside"))).toContain("overlaps")
    mkdirSync(join(sandbox.home, "taken"))
    expect(backupAndVerify(targets, join(sandbox.home, "taken"))).toContain("already exists")
    expect(backupAndVerify(targets, join(sandbox.home, "fresh"))).toBeUndefined()
    expect(statLikeEqual(join(sandbox.home, "fresh", "data"), sandbox.dataDir)).toBe(true)
  })
})

describe("runUninstall — client scopes (--client)", () => {
  const syncedAt = "2026-12-09T00:00:00.000Z"

  /** Install root + both client surfaces + a sync record for both clients, all from this sandbox's root. */
  async function seedEverything(sandbox: Sandbox): Promise<void> {
    seedInstallRoot(sandbox.installRoot)
    await installMemoryCommands(sandbox.env)
    await installModelsCommand(sandbox.env)
    await installConfigCommand(sandbox.env)
    await installConsultationSkills(sandbox.env)
    writeFile(join(sandbox.cursorDir, "agents", "janus-tech-lead.md"), `---\nname: janus-tech-lead\n${GROK_GENERATED_FINGERPRINT}\nprompt\n`)
    writeFile(join(sandbox.cursorDir, "agents", "my-agent.md"), "mine\n")
    writeFile(
      join(sandbox.cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          foreign: { command: "foreign-server" },
          "janus-memory": {
            command: "/usr/local/bin/bun",
            args: [join(sandbox.installRoot, "dist", "memory-mcp-server.js")],
            env: { JANUS_NAMESPACE: "default" },
          },
        },
      }),
    )
    const record = { installRoot: sandbox.installRoot, contentHash: "sha256:1", syncedAt }
    writeInstalledClients(sandbox.env, { schemaVersion: 1, clients: { opencode: record, "grok-build": record } })
  }

  const opencodeSurfacePresent = (sandbox: Sandbox): boolean =>
    existsSync(join(sandbox.opencodeDir, "commands", "janus-models.md")) &&
    existsSync(join(sandbox.opencodeDir, "skills", "consultation", "SKILL.md"))
  const grokSurfacePresent = (sandbox: Sandbox): boolean =>
    existsSync(join(sandbox.cursorDir, "agents", "janus-tech-lead.md"))
  const rootIntact = (sandbox: Sandbox): boolean => existsSync(join(sandbox.installRoot, "dist", "index.js"))

  test("--client opencode removes only the OpenCode surface, keeps Grok and the install root, and drops its sync record", async () => {
    const sandbox = makeSandbox()
    await seedEverything(sandbox)
    // The reference check guards the install root, which a single-client scope never removes.
    writeFile(join(sandbox.opencodeDir, "opencode.jsonc"), JSON.stringify({ plugins: [sandbox.installRoot] }))
    const { deps, out } = harness(sandbox)

    expect(await runUninstall({ ...PLAIN, client: "opencode" }, deps)).toBe(0)

    expect(opencodeSurfacePresent(sandbox)).toBe(false)
    expect(existsSync(join(sandbox.opencodeDir, "commands", "janus-memory.md"))).toBe(false)
    expect(grokSurfacePresent(sandbox)).toBe(true)
    expect(readFileSync(join(sandbox.cursorDir, "mcp.json"), "utf8")).toContain("janus-memory")
    expect(rootIntact(sandbox)).toBe(true)
    expect(Object.keys(readInstalledClients(sandbox.env).clients)).toEqual(["grok-build"])
    expect(out.join("\n")).toContain("install root kept")
  })

  test("--client grok-build removes only the Grok surface, keeps OpenCode and the install root, and drops its sync record", async () => {
    const sandbox = makeSandbox()
    await seedEverything(sandbox)
    // The seeded janus-memory entry represents exporter-written state: record its
    // canonical hash so the provenance-backed scope removal proves ownership.
    const mcpPath = join(sandbox.cursorDir, "mcp.json")
    const seeded = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>
    }
    const memoryEntry = seeded.mcpServers["janus-memory"]
    if (memoryEntry === undefined) throw new Error("fixture is missing the janus-memory entry")
    const canonicalEntry = JSON.stringify({
      args: memoryEntry.args,
      command: memoryEntry.command,
      env: memoryEntry.env,
    })
    writeFile(
      join(sandbox.stateDir, "grok-export-provenance.json"),
      JSON.stringify({
        version: 2,
        created: {},
        entries: {
          [mcpPath]: {
            mcp: { "janus-memory": new Bun.CryptoHasher("sha256").update(canonicalEntry).digest("hex") },
          },
        },
      }),
    )
    writeFile(join(sandbox.opencodeDir, "opencode.jsonc"), JSON.stringify({ plugins: [sandbox.installRoot] }))
    const { deps } = harness(sandbox)

    expect(await runUninstall({ ...PLAIN, client: "grok-build" }, deps)).toBe(0)

    expect(grokSurfacePresent(sandbox)).toBe(false)
    expect(readFileSync(join(sandbox.cursorDir, "agents", "my-agent.md"), "utf8")).toBe("mine\n")
    expect(readFileSync(join(sandbox.cursorDir, "mcp.json"), "utf8")).not.toContain("janus-memory")
    expect(opencodeSurfacePresent(sandbox)).toBe(true)
    expect(rootIntact(sandbox)).toBe(true)
    expect(Object.keys(readInstalledClients(sandbox.env).clients)).toEqual(["opencode"])
  })

  test("the last dropped sync record removes installed-clients.json", async () => {
    const sandbox = makeSandbox()
    await seedEverything(sandbox)
    const { deps } = harness(sandbox)

    expect(await runUninstall({ ...PLAIN, client: "opencode" }, deps)).toBe(0)
    expect(existsSync(installedClientsPath(sandbox.env))).toBe(true)
    expect(await runUninstall({ ...PLAIN, client: "grok-build" }, deps)).toBe(0)

    expect(existsSync(installedClientsPath(sandbox.env))).toBe(false)
    expect(rootIntact(sandbox)).toBe(true)
  })

  test("a failing single-client Grok cleanup keeps that client's sync record", async () => {
    const sandbox = makeSandbox()
    await seedEverything(sandbox)
    const { deps, err } = harness(sandbox, {
      removeGrokSurface: async () => {
        throw new Error("hooks.json is not valid JSON")
      },
    })

    expect(await runUninstall({ ...PLAIN, client: "grok-build" }, deps)).toBe(1)

    expect(err.join("\n")).toContain("Grok Build cleanup failed")
    expect(Object.keys(readInstalledClients(sandbox.env).clients).sort()).toEqual(["grok-build", "opencode"])
    expect(grokSurfacePresent(sandbox)).toBe(true)
  })

  test("--client all is the explicit spelling of the default: both surfaces, the install root and the sync state go", async () => {
    const results: string[] = []
    for (const options of [{ ...PLAIN }, { ...PLAIN, client: "all" as const }]) {
      const sandbox = makeSandbox()
      await seedEverything(sandbox)
      const { deps } = harness(sandbox)

      const code = await runUninstall(options, deps)

      results.push(
        JSON.stringify([
          code,
          opencodeSurfacePresent(sandbox),
          grokSurfacePresent(sandbox),
          existsSync(sandbox.installRoot),
          existsSync(installedClientsPath(sandbox.env)),
          readFileSync(join(sandbox.cursorDir, "agents", "my-agent.md"), "utf8"),
        ]),
      )
    }
    expect(results[0]).toBe(JSON.stringify([0, false, false, false, false, "mine\n"]))
    expect(results[1]).toBe(results[0])
  })

  test("--client all keeps the opencode.json(c) reference check and --force", async () => {
    const sandbox = makeSandbox()
    await seedEverything(sandbox)
    writeFile(join(sandbox.opencodeDir, "opencode.jsonc"), JSON.stringify({ plugins: [sandbox.installRoot] }))
    const { deps } = harness(sandbox)

    expect(await runUninstall({ ...PLAIN, client: "all" }, deps)).toBe(1)
    expect(rootIntact(sandbox)).toBe(true)
    expect(opencodeSurfacePresent(sandbox)).toBe(true)

    expect(await runUninstall({ force: true, purgeData: false, client: "all" }, deps)).toBe(0)
    expect(existsSync(sandbox.installRoot)).toBe(false)
  })

  test("--purge-data with a single-client scope exits 2 and changes nothing", async () => {
    for (const client of ["opencode", "grok-build"] as const) {
      const sandbox = makeSandbox()
      await seedEverything(sandbox)
      writeFile(join(sandbox.dataDir, "memory.sqlite3"), "memory-bytes")
      const { deps, err } = harness(sandbox, { answer: PURGE_CONFIRMATION_PHRASE })

      expect(await runUninstall({ force: false, purgeData: true, client }, deps)).toBe(2)

      expect(err.join("\n")).toContain("--purge-data")
      expect(opencodeSurfacePresent(sandbox)).toBe(true)
      expect(grokSurfacePresent(sandbox)).toBe(true)
      expect(rootIntact(sandbox)).toBe(true)
      expect(existsSync(join(sandbox.dataDir, "memory.sqlite3"))).toBe(true)
      expect(existsSync(join(sandbox.home, "backup"))).toBe(false)
    }
  })
})

function statLikeEqual(a: string, b: string): boolean {
  const left = collectTree(a, { skipDsStore: false }).map((entry) => `${entry.rel}:${entry.hash}`)
  const right = collectTree(b, { skipDsStore: false }).map((entry) => `${entry.rel}:${entry.hash}`)
  return left.length > 0 && left.join("\n") === right.join("\n")
}
