import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export interface Assertion {
  readonly name: string
  readonly pass: boolean
  readonly detail: string
}

const here = dirname(fileURLToPath(import.meta.url))
export const repoRoot = resolve(here, "..")

/** The pinned V2 host package and the minimum V2 version this harness accepts. */
export const V2_HOST_PACKAGE = "@opencode/cli"
export const V2_HOST_VERSION = "2.4.3"
export const V2_HOST_BIN = "node_modules/.bin/opencode"
export const HOST_ENV_OVERRIDE = "JANUS_V2_HOST"

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function pickFreePort(): number {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  })
  const port = server.port
  server.stop(true)
  if (port === undefined) {
    throw new Error("failed to pick a free port: server.port is undefined")
  }
  return port
}

/** Legacy PATH probe retained for the V1 script until its V2 gate port lands. */
export async function isOpencodeOnPath(): Promise<boolean> {
  try {
    const proc = Bun.spawn(["opencode", "--version"], {
      stdout: "ignore",
      stderr: "ignore",
    })
    const code = await proc.exited
    return code === 0
  } catch (error) {
    if (error instanceof Error) return false
    throw error
  }
}

export async function gitStatusPorcelain(): Promise<string> {
  const proc = Bun.spawn(["git", "status", "--porcelain"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return text.trim()
}

export function toFileUrl(entry: string): string {
  return entry.startsWith("file://") ? entry : pathToFileURL(entry).href
}

function filePathFromEntry(entry: string): string {
  return entry.startsWith("file://") ? fileURLToPath(entry) : entry
}

export function authorWriterAssetPathForEntry(entry: string): string | undefined {
  const fsPath = filePathFromEntry(entry)
  if (!fsPath.endsWith("dist/index.js")) return undefined
  return join(dirname(dirname(fsPath)), "assets", "agents", "author-writer.md")
}

// ---------------------------------------------------------------------------
// V2 plugin install-directory resolution
// ---------------------------------------------------------------------------

/**
 * The V2 host loads a local plugin from a directory whose `package.json`
 * carries `exports["."]`; `main` is checked but `exports["."]` is the entry the
 * directory loader resolves.
 */
export interface InstallManifest {
  readonly name: string
  readonly version: string
  readonly main: string
  readonly exportsDot: string
  readonly entry: string
}

export function resolveInstallDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.JANUS_INSTALL_DIR !== undefined && env.JANUS_INSTALL_DIR.length > 0) {
    return resolve(env.JANUS_INSTALL_DIR)
  }
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir()
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share")
  return join(dataHome, "janus-agent-plugin")
}

export function readInstallManifest(installDir: string): InstallManifest {
  const packagePath = join(installDir, "package.json")
  if (!existsSync(packagePath)) {
    throw new Error(
      `installed plugin manifest not found: ${packagePath} (run \`bun run install:local\` first)`,
    )
  }
  const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as {
    name?: unknown
    version?: unknown
    main?: unknown
    exports?: unknown
  }
  const name = typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : undefined
  const exportsDot =
    typeof parsed.exports === "object" && parsed.exports !== null
      ? (parsed.exports as Record<string, unknown>)["."]
      : undefined
  if (name === undefined) {
    throw new Error(`installed plugin manifest ${packagePath} is missing a package name`)
  }
  if (parsed.main !== "dist/index.js") {
    throw new Error(
      `installed plugin manifest ${packagePath} must carry main "dist/index.js" (found ${String(parsed.main)})`,
    )
  }
  if (typeof exportsDot !== "string" || exportsDot.length === 0) {
    throw new Error(
      `installed plugin manifest ${packagePath} must carry exports["."] (the V2 directory-loader entry)`,
    )
  }
  const entry = resolve(installDir, exportsDot)
  if (!existsSync(entry)) {
    throw new Error(`installed plugin entry ${entry} (exports["."]) does not exist`)
  }
  return {
    name,
    version: typeof parsed.version === "string" ? parsed.version : "0.0.0",
    main: "dist/index.js",
    exportsDot,
    entry,
  }
}

function installDirFromEntry(entry: string): string {
  const fsPath = filePathFromEntry(entry)
  if (fsPath.endsWith(join("dist", "index.js"))) return dirname(dirname(fsPath))
  try {
    if (statSync(fsPath).isDirectory()) return fsPath
  } catch {
    // fall through: treat a missing override as a direct entry path
  }
  return dirname(fsPath)
}

export type PluginEntry =
  | {
      readonly kind: "override"
      readonly installDir: string
      readonly entry: string
      readonly prefix?: string
    }
  | {
      readonly kind: "installed"
      readonly installDir: string
      readonly entry: string
      readonly name: string
      readonly version: string
      readonly prefix?: string
    }

/**
 * Resolve the installed plugin directory and its `exports["."]` entry.
 *
 * `JANUS_PLUGIN_ENTRY` (a directory or `dist/index.js` path/URL) overrides the
 * standard `$XDG_DATA_HOME/janus-agent-plugin` install staged by
 * `bun run install:local`. A missing or malformed manifest is a hard failure.
 */
export function resolvePluginEntry(env: NodeJS.ProcessEnv = process.env): PluginEntry {
  const override = env.JANUS_PLUGIN_ENTRY
  if (override !== undefined && override.length > 0) {
    const installDir = installDirFromEntry(override)
    if (existsSync(join(installDir, "package.json"))) {
      const manifest = readInstallManifest(installDir)
      return { kind: "override", installDir, entry: manifest.entry }
    }
    return { kind: "override", installDir, entry: filePathFromEntry(override) }
  }
  const installDir = resolveInstallDir(env)
  const manifest = readInstallManifest(installDir)
  return {
    kind: "installed",
    installDir,
    entry: manifest.entry,
    name: manifest.name,
    version: manifest.version,
  }
}

export function computeInstallMetadata(installDir: string): { installDir: string; entry: string } {
  return { installDir, entry: join(installDir, "dist", "index.js") }
}

// ---------------------------------------------------------------------------
// V2 host binary resolution (hard-fail on a missing or non-V2 host)
// ---------------------------------------------------------------------------

export type HostTier = "env" | "devDependency" | "temp-prefix"

export interface ResolvedHost {
  readonly binary: string
  readonly version: string
  readonly tier: HostTier
  /** Present only for the temp-prefix install tier (for cleanup/inspection). */
  readonly prefix?: string
}

export function parseHostVersion(output: string): string | undefined {
  const match = output.match(/(\d+)\.(\d+)\.(\d+)/)
  if (match === null) return undefined
  return `${match[1]}.${match[2]}.${match[3]}`
}

/** V2 requires major 2 at or above the pinned `2.4.3` API surface. */
export function isV2HostVersion(version: string): boolean {
  const parts = version.split(".")
  if (parts.length !== 3) return false
  const [major, minor, patch] = parts.map((part) => Number(part))
  if (major !== 2 || minor === undefined || patch === undefined) return false
  return minor > 4 || (minor === 4 && patch >= 3)
}

export interface HostProbe {
  readonly code: number | null
  readonly output: string
}

export async function probeHostVersion(binary: string): Promise<HostProbe> {
  try {
    const proc = Bun.spawn([binary, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, output: `${stdout}\n${stderr}`.trim() }
  } catch (error) {
    return { code: null, output: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Assert a binary is a compatible V2 host. Missing/unparseable/V1 hosts throw;
 * the failure names the binary and the version that was rejected.
 */
export async function assertV2Host(binary: string): Promise<string> {
  const probe = await probeHostVersion(binary)
  const version = parseHostVersion(probe.output)
  if (probe.code !== 0) {
    throw new Error(
      `host binary rejected: ${binary} failed \`--version\` (exit ${probe.code}): ${probe.output}`,
    )
  }
  if (version === undefined) {
    throw new Error(
      `host binary rejected: ${binary} did not report a parseable version: ${probe.output}`,
    )
  }
  if (!isV2HostVersion(version)) {
    throw new Error(
      `host binary rejected: ${binary} is v${version}, not a V2 host (need ${V2_HOST_PACKAGE} >= ${V2_HOST_VERSION}); ` +
        `the global V1 opencode (1.18.32) is never used`,
    )
  }
  return version
}

export function tempHostPrefix(): string {
  return join(tmpdir(), "opencode", `janus-v2-host-${V2_HOST_VERSION}`)
}

export interface NpmIsolation {
  readonly env: NodeJS.ProcessEnv
  readonly root: {
    readonly home: string
    readonly cache: string
    readonly tmp: string
    readonly userconfig: string
    readonly globalconfig: string
    readonly globalPrefix: string
  }
}

/**
 * Build a fully isolated environment for the one external command the harness
 * runs (`npm install`). Every writable npm/home/XDG location — cache, logs,
 * user and global config, temp, prefix — is redirected beneath `prefix`, so a
 * fresh install never reads `~/.npmrc` or writes developer-home state.
 */
export function buildNpmIsolationEnv(
  prefix: string,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NpmIsolation {
  const home = join(prefix, ".npm-home")
  const cache = join(prefix, ".npm-cache")
  const tmp = join(prefix, ".tmp")
  const userconfig = join(prefix, ".npmrc")
  const globalconfig = join(prefix, ".npm-globalrc")
  const globalPrefix = join(prefix, ".npm-global")
  for (const dir of [
    home,
    cache,
    join(cache, "_logs"),
    tmp,
    globalPrefix,
    join(home, ".config"),
    join(home, ".local", "share"),
    join(home, ".local", "state"),
    join(home, ".cache"),
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(userconfig, "")
  writeFileSync(globalconfig, "")

  const env: NodeJS.ProcessEnv = {
    PATH: parentEnv.PATH ?? "",
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    npm_config_cache: cache,
    npm_config_logs_dir: join(cache, "_logs"),
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_prefix: globalPrefix,
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_loglevel: "error",
    NO_UPDATE_NOTIFIER: "1",
  }
  for (const key of ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL"]) {
    const value = parentEnv[key]
    if (value !== undefined) env[key] = value
  }

  return {
    env,
    root: { home, cache, tmp, userconfig, globalconfig, globalPrefix },
  }
}

/**
 * Install (or reuse) the pinned V2 host in a temp prefix under
 * `${TMPDIR:-/tmp}/opencode/**`. Never touches PATH or the global V1 install,
 * and the npm spawn is fully hermetic (see `buildNpmIsolationEnv`).
 */
export async function installV2HostToTempPrefix(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ binary: string; prefix: string }> {
  const prefix = tempHostPrefix()
  const binary = join(prefix, V2_HOST_BIN)
  if (existsSync(binary)) {
    const probe = await probeHostVersion(binary)
    const version = parseHostVersion(probe.output)
    if (probe.code === 0 && version !== undefined && isV2HostVersion(version)) {
      return { binary, prefix }
    }
  }
  rmSync(prefix, { recursive: true, force: true })
  mkdirSync(prefix, { recursive: true })
  const isolation = buildNpmIsolationEnv(prefix, parentEnv)
  const proc = Bun.spawn(
    [
      "npm",
      "install",
      "--prefix",
      prefix,
      "--no-save",
      "--no-package-lock",
      `${V2_HOST_PACKAGE}@${V2_HOST_VERSION}`,
    ],
    { env: isolation.env, stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) {
    throw new Error(
      `failed to install ${V2_HOST_PACKAGE}@${V2_HOST_VERSION} into ${prefix} (exit ${code}): ${stderr || stdout}`,
    )
  }
  if (!existsSync(binary)) {
    throw new Error(`installed ${V2_HOST_PACKAGE}@${V2_HOST_VERSION} but ${binary} is missing`)
  }
  return { binary, prefix }
}

/**
 * Resolve the OpenCode V2 host in the fixed order:
 *   1. `JANUS_V2_HOST` explicit override
 *   2. pinned devDependency bin (`node_modules/.bin/opencode`)
 *   3. temp-prefix install of `@opencode/cli@2.4.3`
 * Every tier asserts the binary is a compatible V2 host before returning.
 */
export async function resolveV2Host(env: NodeJS.ProcessEnv = process.env): Promise<ResolvedHost> {
  const override = env[HOST_ENV_OVERRIDE]
  if (override !== undefined && override.length > 0) {
    const binary = resolve(override)
    if (!existsSync(binary)) {
      throw new Error(`${HOST_ENV_OVERRIDE} points at a missing host binary: ${binary}`)
    }
    return { binary, version: await assertV2Host(binary), tier: "env" }
  }

  const devDependency = join(repoRoot, V2_HOST_BIN)
  if (existsSync(devDependency)) {
    return {
      binary: devDependency,
      version: await assertV2Host(devDependency),
      tier: "devDependency",
    }
  }

  const temp = await installV2HostToTempPrefix(env)
  return { binary: temp.binary, version: await assertV2Host(temp.binary), tier: "temp-prefix", prefix: temp.prefix }
}

export async function waitForHealth(url: string, auth: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(5000),
      })
      if (resp.ok) return true
    } catch (error) {
      if (!(error instanceof Error)) throw error
    }
    await sleep(200)
  }
  return false
}

export function hasNestedKey(obj: unknown, ...keys: string[]): boolean {
  let cur: unknown = obj
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null) return false
    if (!(key in cur)) return false
    cur = (cur as Record<string, unknown>)[key]
  }
  return true
}
