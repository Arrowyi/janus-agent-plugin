#!/usr/bin/env bun
/**
 * Install a packaged (bundled) build into a stable prefix.
 *
 * Builds `dist/`, stages `dist/` + `assets/` + the manifest + the `bin/` shims
 * into the sibling `<installRoot>.stage-<pid>`, and verifies the staged tree.
 * The installed bundle is self-contained: it needs neither the repo source nor
 * node_modules at runtime.
 *
 *  - The final `installRoot` is embedded in the shims BEFORE the staged tree is
 *    hashed, so the `contentHash` describes exactly what the install will hold.
 *  - The managed tree of the live `installRoot` is hashed on disk (the stored
 *    `build-meta.json` is never trusted, so a legacy v1 meta with a stale
 *    `gitSha` is handled the same way). A match writes nothing to `installRoot`
 *    (no OpenCode hot reload); a mismatch swaps changed files one by one with
 *    `tmp + rename(2)` in dependency order — `assets/**`, then `bin/*` and the
 *    auxiliary bundles, then `dist/index.js` (the plugin entry), then
 *    `package.json`, then `build-meta.json` — and finally prunes obsolete
 *    files. `installRoot` itself is never removed.
 *  - `--client auto|opencode|grok-build|all|none` then syncs the selected
 *    clients and records them in
 *    `$XDG_STATE_HOME/janus-agent/installed-clients.json`.
 *
 * Run from the repo root:  bun run install:local [--client auto|opencode|grok-build|all|none]
 */

import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { legacyConfigError, loadPluginConfig } from "@janus-agent/agent-runtime"

import { resolveGrokCursorDir } from "../packages/grok-build-adapter/src/hook-paths.ts"
import {
  installConfigCommand,
  installMemoryCommands,
  installModelsCommand,
  pruneRetiredCommands,
} from "../packages/opencode-adapter/src/command-installer.ts"
import { resolveOpencodeConfigDir } from "../packages/opencode-adapter/src/skill-installer.ts"
import {
  BUILD_META_FILE,
  CLIENT_IDS,
  INSTALL_MANAGED_ENTRIES,
  INSTALL_PACKAGE_NAME,
  classifyBuildRecord,
  collectTree,
  isJanusInstallRoot,
  readInstalledClients,
  readJsonObject,
  resolveInstallRoot,
  writeFileAtomic,
  writeInstalledClients,
  type ClientId,
  type TreeEntry,
} from "./uninstall-local.ts"

export { resolveInstallRoot }

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..")
const DIST_DIR = join(repoRoot, "dist")
const ASSETS_DIR = join(repoRoot, "assets")

export const REQUIRED_INSTALLED_FILES = [
  "package.json",
  "dist/index.js",
  "dist/memory-mcp-server.js",
  "dist/janus-keys.js",
  "dist/janus-config.js",
  "dist/janus-context.js",
  "dist/janus-grok.js",
  "dist/grok-hook-runner.js",
  "dist/janus-uninstall.js",
  "dist/janus-milestone.js",
  "bin/janus-keys",
  "bin/janus-config",
  "bin/janus-context",
  "bin/janus-grok",
  "bin/janus-uninstall",
  "bin/janus-milestone",
  "assets/agents/janus.md",
  "assets/agents/simple.md",
  "assets/agents/consultant.md",
  "assets/agents/architect.md",
  "assets/agents/tech-lead.md",
  "assets/agents/code-engineer.md",
  "assets/agents/author.md",
  "assets/agents/common-explorer.md",
  "assets/agents/consultant-analyst.md",
  "assets/agents/consultant-critic.md",
  "assets/agents/consultant-auditor.md",
  "assets/agents/code-reviewer.md",
  "assets/agents/solution-reviewer.md",
  "assets/agents/author-writer.md",
  "assets/agents/author-reviewer.md",
  "assets/model-prompts/claudehaiku55.md",
  "assets/model-prompts/claudesonnet55.md",
  "assets/model-prompts/claudeopus55.md",
  "assets/model-prompts/claudesonnet56.md",
  "assets/model-prompts/claudeopus56.md",
  "assets/model-prompts/gemini38flash.md",
  "assets/model-prompts/gemini4argon.md",
  "assets/model-prompts/gemini4neon.md",
  "assets/model-prompts/gemini4hydrogen.md",
  "assets/model-prompts/deepseekflash.md",
  "assets/model-prompts/deepseekv41flash.md",
  "assets/model-prompts/glm53flash.md",
  "assets/model-prompts/glm53.md",
  "assets/model-prompts/grok47.md",
  "assets/model-prompts/kimik31pro.md",
  "assets/model-prompts/kimik3.md",
  "assets/model-prompts/qwen38max.md",
  "assets/principles/common-base.md",
  "assets/principles/common-write.md",
  "assets/principles/common-write-leaf.md",
  "assets/principles/code-engineer-junior-scope.md",
  "assets/principles/code-engineer-senior-scope.md",
  "assets/principles/research-leaf.md",
  "assets/principles/dispatch-hub.md",
  "assets/principles/dispatch-framing.md",
  "assets/principles/dispatch-native.md",
  "assets/principles/reasoning-failures.md",
  "assets/principles/mode-routing.md",
  "assets/principles/claim-types.md",
  "assets/principles/source-criteria.md",
  "assets/principles/channel-policy.md",
  "assets/principles/engineering-principles.md",
  "assets/principles/architecture-principles.md",
  "assets/principles/mental-model-review.md",
  "assets/principles/user-facing-style.md",
  "assets/commands/janus-models.md",
  "assets/commands/janus-config.md",
  "assets/protocols/counter_evidence.md",
  "assets/protocols/hypothesis_matrix.md",
  "assets/protocols/plan_robustness.md",
  "assets/protocols/design_premortem.md",
  "assets/protocols/code_plan_review.md",
  "assets/skills/consultation/SKILL.md",
  "assets/skills/consultation-design/SKILL.md",
  "assets/skills/consultation-doc/SKILL.md",
]

export class InstallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InstallError"
  }
}

async function runBuild(): Promise<void> {
  const proc = Bun.spawn(["bun", "run", "script/build.ts"], {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
  })
  const code = await proc.exited
  if (code !== 0) {
    throw new Error(`build failed with exit code ${code}`)
  }
}

function readPackageVersion(): string {
  const parsed = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version?: string
  }
  return parsed.version ?? "0.0.0"
}

function gitSha(): string {
  const proc = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: repoRoot })
  if (proc.exitCode !== 0) return "unknown"
  return proc.stdout.toString().trim() || "unknown"
}

/**
 * The staged install-root manifest. V2 loads a local plugin only from a
 * directory whose `package.json` carries `exports["."]` resolving to the
 * plugin entry (`main` is ignored), so both fields ship together.
 */
export interface InstallPackageManifest {
  readonly name: string
  readonly version: string
  readonly type: "module"
  readonly main: string
  readonly exports: { readonly ".": string }
  readonly private: true
}

export const PLUGIN_ENTRY = "./dist/index.js"

export function installPackageManifest(version: string): InstallPackageManifest {
  return {
    name: INSTALL_PACKAGE_NAME,
    version,
    type: "module",
    main: "dist/index.js",
    exports: { ".": PLUGIN_ENTRY },
    private: true,
  }
}

/** The installed build record. */
export interface BuildMetaV2 {
  readonly schemaVersion: 2
  readonly version: string
  readonly gitSha: string
  readonly contentHash: string
  readonly builtAt: string
  readonly source: string
}

/** The launchers under `bin/`: each a shell shim over one bundled CLI. */
export const INSTALLED_SHIMS = [
  { name: "janus-keys", bundle: "janus-keys.js" },
  { name: "janus-config", bundle: "janus-config.js" },
  { name: "janus-context", bundle: "janus-context.js" },
  { name: "janus-grok", bundle: "janus-grok.js" },
  { name: "janus-uninstall", bundle: "janus-uninstall.js" },
  { name: "janus-milestone", bundle: "janus-milestone.js" },
] as const

/** A shim execs its bundle by the FINAL install root, never the staging directory. */
export function shimContent(installRoot: string, bundle: string): string {
  return `#!/bin/sh\nexec bun "${join(installRoot, "dist", bundle)}" "$@"\n`
}

/** The `janus-keys` launcher: a shell shim over the bundled CLI. */
export function keysShimContent(installRoot: string): string {
  return shimContent(installRoot, "janus-keys.js")
}

/**
 * Verify the install is complete and V2-loadable: every required file exists,
 * and the `package.json` carries both `main` and the `exports["."]` the
 * directory loader resolves. Returns one problem per line; empty means sound.
 */
export function verifyInstalledManifest(
  installRoot: string,
  required: readonly string[] = REQUIRED_INSTALLED_FILES,
): string[] {
  const problems: string[] = []
  for (const rel of required) {
    if (!existsSync(join(installRoot, rel))) problems.push(`missing: ${rel}`)
  }

  const packagePath = join(installRoot, "package.json")
  if (existsSync(packagePath)) {
    try {
      const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as {
        main?: unknown
        exports?: Record<string, unknown>
      }
      if (manifest.main !== "dist/index.js") {
        problems.push(`package.json main must be "dist/index.js"`)
      }
      if (manifest.exports?.["."] !== PLUGIN_ENTRY) {
        problems.push(`package.json exports["."] must be "${PLUGIN_ENTRY}"`)
      }
    } catch (error) {
      problems.push(
        `package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return problems
}

/** The `"plugins"` config hint: V2 takes the install directory, not the entry file. */
export function pluginsConfigHint(installRoot: string): string {
  return `  "plugins": ${JSON.stringify([installRoot])}`
}

/* ------------------------------------------------------------------------- *
 * Core staging, hashing and atomic swap
 * ------------------------------------------------------------------------- */

/** Deterministic hash of a managed tree: path, execute bit and bytes of every file. */
export function contentHashOf(entries: readonly TreeEntry[]): string {
  const hash = createHash("sha256")
  for (const entry of entries) hash.update(`${entry.rel}\0${entry.exec ? "x" : "-"}\0${entry.hash}\n`)
  return `sha256:${hash.digest("hex")}`
}

/**
 * Swap order: assets first (the entry reads them), then the shims and
 * auxiliary bundles, then the plugin entry `dist/index.js`, then the manifest.
 */
function swapRank(rel: string): number {
  if (rel.startsWith("assets/")) return 0
  if (rel === "dist/index.js") return 2
  if (rel === "package.json") return 3
  return 1
}

function stageDirFor(installRoot: string, pid: number): string {
  return `${installRoot}.stage-${pid}`
}

function populateStage(
  stageDir: string,
  input: { readonly distDir: string; readonly assetsDir: string; readonly installRoot: string; readonly version: string },
): void {
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })
  const copyOptions = {
    recursive: true,
    dereference: true,
    filter: (source: string) => basename(source) !== ".DS_Store",
  }
  cpSync(input.distDir, join(stageDir, "dist"), copyOptions)
  cpSync(input.assetsDir, join(stageDir, "assets"), copyOptions)
  writeFileSync(
    join(stageDir, "package.json"),
    `${JSON.stringify(installPackageManifest(input.version), null, 2)}\n`,
  )
  for (const shim of INSTALLED_SHIMS) {
    const path = join(stageDir, "bin", shim.name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, shimContent(input.installRoot, shim.bundle))
    chmodSync(path, 0o755)
  }
  // The hash covers only the execute bit, so write modes the same everywhere.
  for (const entry of collectTree(stageDir)) chmodSync(entry.abs, entry.exec ? 0o755 : 0o644)
}

function clearObstructions(installRoot: string, rel: string): void {
  const parts = rel.split("/")
  let current = installRoot
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    try {
      if (!lstatSync(current).isDirectory()) rmSync(current, { force: true })
    } catch {
      return
    }
  }
  const destination = join(installRoot, rel)
  try {
    const info = lstatSync(destination)
    if (info.isDirectory() || info.isSymbolicLink()) rmSync(destination, { recursive: true, force: true })
  } catch {
    // Nothing at the destination.
  }
}

function copyFileAtomic(source: string, destination: string, exec: boolean): void {
  mkdirSync(dirname(destination), { recursive: true })
  const tmp = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    copyFileSync(source, tmp)
    chmodSync(tmp, exec ? 0o755 : 0o644)
    renameSync(tmp, destination)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

function pruneEmptyParents(installRoot: string, rel: string): void {
  let directory = dirname(join(installRoot, rel))
  while (directory !== installRoot && directory.startsWith(`${installRoot}/`)) {
    try {
      rmdirSync(directory)
    } catch {
      return
    }
    directory = dirname(directory)
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Remove `<installRoot>.stage-<pid>` siblings left by an interrupted run whose process is gone. */
export function removeStaleStageDirs(
  installRoot: string,
  isAlive: (pid: number) => boolean = pidAlive,
): string[] {
  const parent = dirname(installRoot)
  const prefix = `${basename(installRoot)}.stage-`
  const removed: string[] = []
  let names: string[] = []
  try {
    names = readdirSync(parent)
  } catch {
    return removed
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    const pid = Number(name.slice(prefix.length))
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || isAlive(pid)) continue
    rmSync(join(dirname(installRoot), name), { recursive: true, force: true })
    removed.push(name)
  }
  return removed
}

export interface InstallCoreInput {
  readonly distDir: string
  readonly assetsDir: string
  /** The FINAL absolute install root (embedded in the shims). */
  readonly installRoot: string
  readonly version: string
  readonly gitSha: string
  readonly source: string
  readonly now?: () => Date
  readonly pid?: number
  /** Files the staged and the installed tree must contain; defaults to `REQUIRED_INSTALLED_FILES`. */
  readonly required?: readonly string[]
}

export interface InstallCoreResult {
  readonly status: "reused" | "swapped"
  readonly contentHash: string
  /** Relative paths written into `installRoot`, in write order (empty when reused). */
  readonly written: readonly string[]
  /** Relative paths pruned from `installRoot`. */
  readonly pruned: readonly string[]
  /** Reused only: why `build-meta.json` does not describe the (matching) tree. Informational; nothing is written for it. */
  readonly metaNote?: string
}

/** Read-only: how the stored build record differs from the matching live tree, or undefined when it is current. */
function describeStaleMeta(metaPath: string, contentHash: string): string | undefined {
  if (!existsSync(metaPath)) return `${BUILD_META_FILE} is missing`
  const record = readJsonObject(metaPath)
  switch (classifyBuildRecord(record)) {
    case undefined:
      return `${BUILD_META_FILE} is unreadable or not a recognizable build record`
    case "v1":
      return `${BUILD_META_FILE} is a legacy v1 record (its gitSha is not trusted)`
    default:
      return record?.contentHash === contentHash ? undefined : `${BUILD_META_FILE} records a different contentHash`
  }
}

function fail(problems: readonly string[], what: string): never {
  throw new InstallError(`${what}:\n${problems.map((problem) => `  ${problem}`).join("\n")}`)
}

/**
 * Stage, hash and reconcile the core. Throws `InstallError` before touching
 * `installRoot` when the staged tree is incomplete or `installRoot` is a
 * non-empty directory that is not a Janus install.
 */
export function installCore(input: InstallCoreInput): InstallCoreResult {
  const { installRoot } = input
  const stageDir = stageDirFor(installRoot, input.pid ?? process.pid)
  try {
    populateStage(stageDir, input)
    const stageProblems = verifyInstalledManifest(stageDir, input.required)
    if (stageProblems.length > 0) fail(stageProblems, "staged artifact is incomplete")

    const staged = collectTree(stageDir, { entries: INSTALL_MANAGED_ENTRIES })
    const contentHash = contentHashOf(staged)

    if (existsSync(installRoot) && readdirSync(installRoot).length > 0 && !isJanusInstallRoot(installRoot)) {
      throw new InstallError(
        `${installRoot} is not empty and is not a Janus install root (no ${BUILD_META_FILE}, no ${INSTALL_PACKAGE_NAME} package.json); refusing to write into it`,
      )
    }

    const live = collectTree(installRoot, { entries: INSTALL_MANAGED_ENTRIES })
    const metaPath = join(installRoot, BUILD_META_FILE)
    const meta: BuildMetaV2 = {
      schemaVersion: 2,
      version: input.version,
      gitSha: input.gitSha,
      contentHash,
      builtAt: (input.now ?? (() => new Date()))().toISOString(),
      source: input.source,
    }
    if (contentHashOf(live) === contentHash) {
      // An unchanged core writes nothing to installRoot, whatever the record
      // says: the live tree is the truth, so a missing, malformed or legacy
      // record is only reported, never repaired.
      const metaNote = describeStaleMeta(metaPath, contentHash)
      return { status: "reused", contentHash, written: [], pruned: [], ...(metaNote === undefined ? {} : { metaNote }) }
    }

    mkdirSync(installRoot, { recursive: true })
    const liveByRel = new Map(live.map((entry) => [entry.rel, entry]))
    const changed = staged
      .filter((entry) => {
        const existing = liveByRel.get(entry.rel)
        return existing === undefined || existing.hash !== entry.hash || existing.exec !== entry.exec
      })
      .sort((a, b) => swapRank(a.rel) - swapRank(b.rel) || (a.rel < b.rel ? -1 : 1))

    const written: string[] = []
    for (const entry of changed) {
      clearObstructions(installRoot, entry.rel)
      copyFileAtomic(entry.abs, join(installRoot, entry.rel), entry.exec)
      written.push(entry.rel)
    }
    writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
    written.push(BUILD_META_FILE)

    const stagedRels = new Set(staged.map((entry) => entry.rel))
    const pruned: string[] = []
    for (const entry of live) {
      if (stagedRels.has(entry.rel)) continue
      rmSync(entry.abs, { force: true })
      pruneEmptyParents(installRoot, entry.rel)
      pruned.push(entry.rel)
    }

    const problems = verifyInstalledManifest(installRoot, input.required)
    if (problems.length > 0) fail(problems, "installed artifact is incomplete")
    return { status: "swapped", contentHash, written, pruned }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

/* ------------------------------------------------------------------------- *
 * Client selection and sync
 * ------------------------------------------------------------------------- */

export type ClientSelection = "auto" | "opencode" | "grok-build" | "all" | "none"

const CLIENT_SELECTIONS: readonly ClientSelection[] = ["auto", "opencode", "grok-build", "all", "none"]

export interface InstallArgs {
  /** The `--client` value, when given. */
  readonly client?: ClientSelection
}

const USAGE = `Usage: bun run install:local [--client auto|opencode|grok-build|all|none]
  --client   which clients to sync after the core install (default: auto; none when JANUS_INSTALL_DIR is set)
`

export function parseInstallArgs(argv: readonly string[]): InstallArgs | { readonly error: string } | "help" {
  let client: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg === "--help" || arg === "-h") return "help"
    if (arg === "--client") {
      client = argv[index + 1]
      index += 1
    } else if (arg.startsWith("--client=")) {
      client = arg.slice("--client=".length)
    } else {
      return { error: `unknown argument: ${arg}` }
    }
  }
  if (client === undefined) return argv.length === 0 ? {} : { error: "--client needs a value" }
  if (!(CLIENT_SELECTIONS as readonly string[]).includes(client)) {
    return { error: `invalid --client value "${client}" (expected ${CLIENT_SELECTIONS.join("|")})` }
  }
  return { client: client as ClientSelection }
}

/** An explicit `--client` wins; a forced `JANUS_INSTALL_DIR` implies `none`; otherwise `auto`. */
export function effectiveClientSelection(args: InstallArgs, env: NodeJS.ProcessEnv): ClientSelection {
  if (args.client !== undefined) return args.client
  return env.JANUS_INSTALL_DIR !== undefined && env.JANUS_INSTALL_DIR.length > 0 ? "none" : "auto"
}

/** The clients present on this machine: an OpenCode config dir, a `~/.cursor`. */
export function detectClients(env: NodeJS.ProcessEnv): ClientId[] {
  const detected: ClientId[] = []
  if (existsSync(resolveOpencodeConfigDir(env))) detected.push("opencode")
  const cursorDir = resolveGrokCursorDir(env)
  if (cursorDir !== undefined && existsSync(cursorDir)) detected.push("grok-build")
  return detected
}

export function resolveClients(selection: ClientSelection, env: NodeJS.ProcessEnv): ClientId[] {
  switch (selection) {
    case "none":
      return []
    case "all":
      return [...CLIENT_IDS]
    case "auto":
      return detectClients(env)
    default:
      return [selection]
  }
}

export type SyncOutcome = { readonly status: "synced" } | { readonly status: "skipped"; readonly reason: string }

export interface ClientSyncReport {
  readonly client: ClientId
  readonly status: "synced" | "skipped" | "failed"
  readonly detail?: string
}

export interface ClientSyncDeps {
  readonly env: NodeJS.ProcessEnv
  readonly installRoot: string
  readonly contentHash: string
  readonly err: (line: string) => void
  readonly now: () => Date
  readonly sync: Readonly<Record<ClientId, () => Promise<SyncOutcome>>>
}

function legacyBanner(client: ClientId, message: string): string[] {
  const rule = "=".repeat(72)
  return [rule, `WARNING: ${client} command sync SKIPPED — legacy Janus config detected`, message, rule]
}

/**
 * Sync each selected client. A legacy `config.jsonc` without the client's own
 * `<clientId>.jsonc` skips that client with a prominent diagnostic (its sync
 * would read the config); the core install does not depend on it. Synced
 * clients are recorded in the external state file.
 */
export async function syncClients(
  clients: readonly ClientId[],
  deps: ClientSyncDeps,
): Promise<ClientSyncReport[]> {
  const reports: ClientSyncReport[] = []
  for (const client of clients) {
    try {
      const legacy = await legacyConfigError(deps.env, client)
      if (legacy !== undefined) {
        for (const line of legacyBanner(client, legacy)) deps.err(line)
        reports.push({ client, status: "skipped", detail: "legacy config.jsonc present without a per-client config" })
        continue
      }
      const outcome = await deps.sync[client]()
      reports.push(
        outcome.status === "synced"
          ? { client, status: "synced" }
          : { client, status: "skipped", detail: outcome.reason },
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      deps.err(`ERROR: ${client} sync failed: ${detail}`)
      reports.push({ client, status: "failed", detail })
    }
  }

  const synced = reports.filter((report) => report.status === "synced")
  if (synced.length > 0) {
    try {
      const previous = readInstalledClients(deps.env)
      const clientsState = { ...previous.clients }
      for (const report of synced) {
        clientsState[report.client] = {
          installRoot: deps.installRoot,
          contentHash: deps.contentHash,
          syncedAt: deps.now().toISOString(),
        }
      }
      writeInstalledClients(deps.env, { schemaVersion: 1, clients: clientsState })
    } catch (error) {
      deps.err(`WARNING: could not record the synced clients: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return reports
}

/**
 * Write the slash-command files now so they exist before OpenCode's next
 * startup scans its commands directory; the plugin's config hook only writes
 * them during startup, which is too late for that same startup. Honors
 * `install_commands` and the `<!-- user-modified -->` marker;
 * `JANUS_SKIP_COMMAND_SYNC=1` skips it (throwaway installs such as the
 * integration run must not touch the real OpenCode config).
 */
export async function syncOpencodeCommands(env: NodeJS.ProcessEnv): Promise<SyncOutcome> {
  if (env.JANUS_SKIP_COMMAND_SYNC === "1") {
    return { status: "skipped", reason: "JANUS_SKIP_COMMAND_SYNC=1" }
  }
  let installCommands = true
  try {
    installCommands = (await loadPluginConfig(env, { clientId: "opencode" })).install_commands
  } catch (error) {
    return {
      status: "skipped",
      reason: `plugin config unreadable: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!installCommands) return { status: "skipped", reason: "install_commands is false" }
  await installMemoryCommands(env)
  await installModelsCommand(env)
  await installConfigCommand(env)
  await pruneRetiredCommands(env)
  return { status: "synced" }
}

/** Grok Build sync: run the INSTALLED `janus-grok install`, so the exported hooks and MCP entry bind to the final root. */
export async function syncGrokBuild(installRoot: string, env: NodeJS.ProcessEnv): Promise<SyncOutcome> {
  const bundle = join(installRoot, "dist", "janus-grok.js")
  const proc = Bun.spawn([process.execPath, bundle, "install"], {
    env: env as Record<string, string>,
    stdout: "inherit",
    stderr: "inherit",
  })
  const code = await proc.exited
  if (code !== 0) throw new Error(`janus-grok install exited with code ${code}`)
  return { status: "synced" }
}

async function main(): Promise<number> {
  const parsed = parseInstallArgs(Bun.argv.slice(2))
  if (parsed === "help") {
    process.stdout.write(USAGE)
    return 0
  }
  if ("error" in parsed) {
    process.stderr.write(`install:local: ${parsed.error}\n${USAGE}`)
    return 2
  }

  // V2 takes the install directory, so keep the printed hint absolute even when
  // JANUS_INSTALL_DIR is relative.
  const installRoot = resolve(resolveInstallRoot(process.env))
  console.log(`install root: ${installRoot}`)

  await runBuild()
  removeStaleStageDirs(installRoot)
  let core: InstallCoreResult
  try {
    core = installCore({
      distDir: DIST_DIR,
      assetsDir: ASSETS_DIR,
      installRoot,
      version: readPackageVersion(),
      gitSha: gitSha(),
      source: repoRoot,
    })
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  console.log(
    core.status === "reused"
      ? `core: unchanged (${core.contentHash}); 0 files written`
      : `core: swapped (${core.contentHash}); ${core.written.length} written, ${core.pruned.length} pruned`,
  )
  if (core.metaNote !== undefined) console.log(`note: ${core.metaNote}; left untouched (the next core change rewrites it)`)

  const selection = effectiveClientSelection(parsed, process.env)
  const clients = resolveClients(selection, process.env)
  console.log(`clients: ${selection}${clients.length > 0 ? ` → ${clients.join(", ")}` : ""}`)
  const reports = await syncClients(clients, {
    env: process.env,
    installRoot,
    contentHash: core.contentHash,
    err: (line) => console.error(line),
    now: () => new Date(),
    sync: {
      opencode: () => syncOpencodeCommands(process.env),
      "grok-build": () => syncGrokBuild(installRoot, process.env),
    },
  })
  for (const report of reports) {
    console.log(`  ${report.client}: ${report.status}${report.detail === undefined ? "" : ` (${report.detail})`}`)
  }

  const shim = join(installRoot, "bin", "janus-keys")
  const entry = `file://${join(installRoot, "dist/index.js")}`
  console.log(`installed ${REQUIRED_INSTALLED_FILES.length} required files`)
  console.log("")
  console.log("Provider key CLI (optional shortcut):")
  console.log(`  ${shim} help`)
  console.log(`  alias janus-keys='${shim}'   # add to ~/.zshrc to type just janus-keys`)
  console.log("")
  console.log("OpenCode: point your config at the installed plugin directory:")
  console.log(pluginsConfigHint(installRoot))
  console.log("")
  console.log("Grok Build: check the exported surface and hook liveness:")
  console.log(`  ${join(installRoot, "bin", "janus-grok")} validate   # add --expect-active right after a Janus dispatch`)
  console.log("")
  console.log("Verify the installed artifact:")
  console.log(`  JANUS_PLUGIN_ENTRY=${entry} bun run integration`)
  return reports.some((report) => report.status === "failed") ? 1 : 0
}

if (import.meta.main) {
  process.exitCode = await main()
}
