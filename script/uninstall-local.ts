#!/usr/bin/env bun
/**
 * Safe uninstaller for a Janus install prefix, and the owner of the install
 * state contract the installer shares (install root resolution, the managed
 * tree, tree hashing, the external client-sync state).
 *
 * Safe by construction:
 *  - nothing is removed while an OpenCode config still references the install
 *    root, unless `--force`;
 *  - only Janus-owned files go: fingerprinted OpenCode commands/skills, the
 *    Janus-fingerprinted Grok Build surface (via the exporter's own uninstall),
 *    the managed entries of the install root, and the client-sync state file;
 *    foreign files, foreign MCP servers/hooks and all user data are preserved;
 *  - `--purge-data` needs an interactive terminal, the typed phrase
 *    `PURGE JANUS DATA`, and a backup that is re-read and verified before
 *    anything is deleted.
 *
 * Import hygiene: this module is bundled to `dist/janus-uninstall.js`, so it
 * imports only main-free modules. It must never import `install-local.ts`
 * (whose `import.meta.main` block would run on bundle load); the installer
 * imports the shared contract from here instead.
 *
 * Run via `bun run uninstall:local` or the installed `bin/janus-uninstall`.
 */

import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { createInterface } from "node:readline/promises"
import { fileURLToPath } from "node:url"

import { stripJsonc } from "@janus-agent/agent-runtime"

import { uninstallGrok, type GrokUninstallResult } from "../packages/grok-build-adapter/src/exporter.ts"
import { resolveGrokConfigDir, resolveGrokCursorDir } from "../packages/grok-build-adapter/src/hook-paths.ts"
import { resolveStoragePaths } from "../packages/memory-sqlite/src/paths.ts"
import { resolveOpencodeConfigDir } from "../packages/opencode-adapter/src/skill-installer.ts"

/* ------------------------------------------------------------------------- *
 * Shared install-state contract (also imported by `install-local.ts`)
 * ------------------------------------------------------------------------- */

/** The staged install manifest's package name: one half of "this is a Janus install root". */
export const INSTALL_PACKAGE_NAME = "@janus-agent/opencode-adapter"

/** The install root's build record; excluded from the content hash. */
export const BUILD_META_FILE = "build-meta.json"

/**
 * The only entries of an install root that Janus owns. Hashing, swapping,
 * pruning and uninstalling never look outside this set, so a foreign file
 * sitting next to them is never read, replaced or removed.
 */
export const INSTALL_MANAGED_ENTRIES = ["assets", "bin", "dist", "package.json"] as const

/** The clients the installer can sync and the uninstaller can clean. */
export const CLIENT_IDS = ["opencode", "grok-build"] as const
export type ClientId = (typeof CLIENT_IDS)[number]

/** `$JANUS_INSTALL_DIR` > `$XDG_DATA_HOME/janus-agent-plugin` > `~/.local/share/janus-agent-plugin`. */
export function resolveInstallRoot(env: NodeJS.ProcessEnv): string {
  if (env.JANUS_INSTALL_DIR && env.JANUS_INSTALL_DIR.length > 0) {
    return env.JANUS_INSTALL_DIR
  }
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : homedir()
  const dataHome =
    env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share")
  return join(dataHome, "janus-agent-plugin")
}

/** The parsed JSON object at `path`; undefined when missing, unreadable, malformed or not an object. */
export function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

const SHA256_CONTENT_HASH = /^sha256:[0-9a-f]{64}$/

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value))
}

/**
 * Which Janus build record `record` is, or undefined when it is not one:
 *  - `v2`: `{ schemaVersion: 2, version, gitSha, contentHash: "sha256:<hex>", builtAt, source }`;
 *  - `v1`: the legacy shape `{ version, gitSha, builtAt, source }` with no `schemaVersion`.
 * Anything else — `{}`, a missing or mistyped field, a malformed hash — is not
 * a Janus record, so it can never authorize writing into or deleting from a directory.
 */
export function classifyBuildRecord(record: Record<string, unknown> | undefined): "v1" | "v2" | undefined {
  if (record === undefined) return undefined
  const common =
    isNonEmptyString(record.version) &&
    isNonEmptyString(record.gitSha) &&
    isTimestamp(record.builtAt) &&
    isNonEmptyString(record.source)
  if (!common) return undefined
  if (!Object.hasOwn(record, "schemaVersion")) return "v1"
  return record.schemaVersion === 2 && typeof record.contentHash === "string" && SHA256_CONTENT_HASH.test(record.contentHash)
    ? "v2"
    : undefined
}

/**
 * True when `root` carries a recognizable Janus install marker: the staged
 * manifest name, or a valid v1/v2 build record. Both installers refuse to write
 * into, or delete from, a non-empty directory without one.
 */
export function isJanusInstallRoot(root: string): boolean {
  if (readJsonObject(join(root, "package.json"))?.name === INSTALL_PACKAGE_NAME) return true
  return classifyBuildRecord(readJsonObject(join(root, BUILD_META_FILE))) !== undefined
}

/** One regular file (or symlink) of a hashed tree. */
export interface TreeEntry {
  /** Forward-slash path relative to the tree root. */
  readonly rel: string
  readonly abs: string
  /** Hex sha256 of the file bytes (of the link target text for a symlink). */
  readonly hash: string
  /** Any execute bit set; the hash covers it, the exact mode is normalized on write. */
  readonly exec: boolean
}

function hashBytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function walkInto(abs: string, rel: string, skipDsStore: boolean, out: TreeEntry[]): void {
  const info = lstatSync(abs)
  if (info.isSymbolicLink()) {
    out.push({ rel, abs, hash: hashBytes(`symlink:${readlinkSync(abs)}`), exec: false })
    return
  }
  if (info.isDirectory()) {
    for (const name of readdirSync(abs).sort()) {
      if (skipDsStore && name === ".DS_Store") continue
      walkInto(join(abs, name), rel === "" ? name : `${rel}/${name}`, skipDsStore, out)
    }
    return
  }
  if (info.isFile()) {
    out.push({ rel, abs, hash: hashBytes(readFileSync(abs)), exec: (info.mode & 0o111) !== 0 })
  }
}

/**
 * Every file under `root`, sorted by relative path. With `entries` only those
 * top-level entries are walked (missing ones are skipped); without, the whole
 * root is. `.DS_Store` is skipped unless `skipDsStore` is false.
 */
export function collectTree(
  root: string,
  options: { readonly entries?: readonly string[]; readonly skipDsStore?: boolean } = {},
): TreeEntry[] {
  const skipDsStore = options.skipDsStore ?? true
  const out: TreeEntry[] = []
  if (!existsSync(root)) return out
  const names = options.entries ?? readdirSync(root).sort()
  for (const name of names) {
    if (skipDsStore && name === ".DS_Store") continue
    const abs = join(root, name)
    if (!existsSync(abs) && !isDanglingLink(abs)) continue
    walkInto(abs, name, skipDsStore, out)
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

function isDanglingLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Atomic write: a unique temp next to the target, then `rename(2)`. */
export function writeFileAtomic(path: string, content: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content)
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/** One synced client in the external state file. */
export interface InstalledClientRecord {
  readonly installRoot: string
  readonly contentHash: string
  readonly syncedAt: string
}

/** `$XDG_STATE_HOME/janus-agent/installed-clients.json`: which clients the installer synced, and from which root. */
export interface InstalledClientsState {
  readonly schemaVersion: 1
  readonly clients: Partial<Record<ClientId, InstalledClientRecord>>
}

export function installedClientsPath(env: NodeJS.ProcessEnv): string {
  return join(resolveStoragePaths(env).stateDir, "installed-clients.json")
}

function isClientId(value: string): value is ClientId {
  return (CLIENT_IDS as readonly string[]).includes(value)
}

/** A missing, unreadable or malformed state file reads as "nothing recorded". */
export function readInstalledClients(env: NodeJS.ProcessEnv): InstalledClientsState {
  const raw = readJsonObject(installedClientsPath(env))
  const clients: Partial<Record<ClientId, InstalledClientRecord>> = {}
  const recorded = raw?.clients
  if (raw?.schemaVersion === 1 && typeof recorded === "object" && recorded !== null) {
    for (const [id, value] of Object.entries(recorded)) {
      if (!isClientId(id) || typeof value !== "object" || value === null) continue
      const record = value as Record<string, unknown>
      if (
        typeof record.installRoot === "string" &&
        typeof record.contentHash === "string" &&
        typeof record.syncedAt === "string"
      ) {
        clients[id] = {
          installRoot: record.installRoot,
          contentHash: record.contentHash,
          syncedAt: record.syncedAt,
        }
      }
    }
  }
  return { schemaVersion: 1, clients }
}

export function writeInstalledClients(env: NodeJS.ProcessEnv, state: InstalledClientsState): void {
  writeFileAtomic(installedClientsPath(env), `${JSON.stringify(state, null, 2)}\n`)
}

/* ------------------------------------------------------------------------- *
 * Reference check: does an OpenCode config still load this install root?
 * ------------------------------------------------------------------------- */

function opencodeConfigCandidates(env: NodeJS.ProcessEnv): string[] {
  const dir = resolveOpencodeConfigDir(env)
  const paths = [join(dir, "opencode.json"), join(dir, "opencode.jsonc")]
  if (env.OPENCODE_CONFIG && env.OPENCODE_CONFIG.length > 0) paths.push(env.OPENCODE_CONFIG)
  return paths
}

function pointsInside(value: string, installRoot: string, home: string): boolean {
  let candidate = value.trim()
  if (candidate.startsWith("file://")) candidate = candidate.slice("file://".length)
  if (candidate.startsWith("~/")) candidate = join(home, candidate.slice(2))
  if (!isAbsolute(candidate)) return false
  const normalized = resolve(candidate)
  return normalized === installRoot || normalized.startsWith(`${installRoot}${sep}`)
}

function anyStringPointsInside(value: unknown, installRoot: string, home: string): boolean {
  if (typeof value === "string") return pointsInside(value, installRoot, home)
  if (Array.isArray(value)) return value.some((item) => anyStringPointsInside(item, installRoot, home))
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((item) => anyStringPointsInside(item, installRoot, home))
  }
  return false
}

/**
 * The OpenCode config files that still reference `installRoot` (as a plugin
 * directory, an entry file inside it, or a `file://`/`~` spelling of either).
 * A config that cannot be parsed is matched textually, so a broken file is
 * never mistaken for "not referenced".
 */
export function findInstallRootReferences(env: NodeJS.ProcessEnv, installRoot: string): string[] {
  const root = resolve(installRoot)
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : homedir()
  const referenced: string[] = []
  for (const path of opencodeConfigCandidates(env)) {
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(stripJsonc(text))
    } catch {
      if (text.includes(root)) referenced.push(path)
      continue
    }
    if (anyStringPointsInside(parsed, root, home)) referenced.push(path)
  }
  return referenced
}

/* ------------------------------------------------------------------------- *
 * Janus-owned OpenCode surface (fingerprinted; foreign files are never touched)
 * ------------------------------------------------------------------------- */

const USER_MODIFIED_MARKER = "<!-- user-modified -->"
const GENERATED_SKILL_MARKER_PREFIX = "<!-- generated by script/gen-skill.ts from skill-src/"
const OPENCODE_SKILL_NAMES = ["consultation", "consultation-design", "consultation-doc"] as const

const OPENCODE_COMMAND_FINGERPRINTS: Readonly<Record<string, (content: string) => boolean>> = {
  "janus-memory": (content) =>
    content.startsWith("---\ndescription: Browse and manage your saved consultations") &&
    content.includes("janus-memory MCP tools"),
  "janus-models": (content) => /^---\ndescription: [^\n]*\n---\n\n# Janus Models\n/.test(content),
  "janus-config": (content) => /^---\ndescription: [^\n]*\n---\n\n# Janus Config\n/.test(content),
}

function readTextOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

export interface OpencodeCleanup {
  readonly removed: string[]
  readonly kept: string[]
}

/** Remove the Janus commands and generated skills from the OpenCode config dir. */
export function removeOpencodeSurface(env: NodeJS.ProcessEnv): OpencodeCleanup {
  const configDir = resolveOpencodeConfigDir(env)
  const removed: string[] = []
  const kept: string[] = []

  const removeIfOwned = (path: string, isOwned: (content: string) => boolean): void => {
    const content = readTextOrUndefined(path)
    if (content === undefined) return
    if (content.startsWith(USER_MODIFIED_MARKER) || !isOwned(content)) {
      kept.push(path)
      return
    }
    rmSync(path, { force: true })
    removed.push(path)
  }

  for (const [name, isOwned] of Object.entries(OPENCODE_COMMAND_FINGERPRINTS)) {
    removeIfOwned(join(configDir, "commands", `${name}.md`), isOwned)
  }
  for (const skill of OPENCODE_SKILL_NAMES) {
    const skillDir = join(configDir, "skills", skill)
    removeIfOwned(join(skillDir, "SKILL.md"), (content) => content.includes(GENERATED_SKILL_MARKER_PREFIX))
    try {
      rmdirSync(skillDir)
    } catch {
      // Not empty or already gone: nothing to do.
    }
  }
  return { removed, kept }
}

/* ------------------------------------------------------------------------- *
 * Purge: verified backup before any data is deleted
 * ------------------------------------------------------------------------- */

export const PURGE_CONFIRMATION_PHRASE = "PURGE JANUS DATA"

export interface PurgeTarget {
  readonly label: string
  readonly path: string
}

/** The Janus user-data directories `--purge-data` would delete. */
export function resolvePurgeTargets(env: NodeJS.ProcessEnv): PurgeTarget[] {
  const storage = resolveStoragePaths(env)
  const targets: PurgeTarget[] = [
    { label: "data", path: storage.dataDir },
    { label: "state", path: storage.stateDir },
    { label: "cache", path: storage.cacheDir },
  ]
  const configDir = resolveGrokConfigDir(env)
  if (configDir !== undefined) targets.push({ label: "config", path: configDir })
  return targets
}

function isInside(child: string, parent: string): boolean {
  const path = relative(resolve(parent), resolve(child))
  return path === "" || (!path.startsWith("..") && !isAbsolute(path))
}

function sameTree(a: readonly TreeEntry[], b: readonly TreeEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index]
      return other !== undefined && entry.rel === other.rel && entry.hash === other.hash
    })
  )
}

/**
 * Copy every existing target under `backupRoot/<label>` and re-read both sides:
 * the backup counts only when every file's bytes match. Returns a failure
 * reason, or `undefined` when the backup is verified.
 */
export function backupAndVerify(targets: readonly PurgeTarget[], backupRoot: string): string | undefined {
  const live = targets.filter((target) => existsSync(target.path))
  const overlapping = live.find((target) => isInside(backupRoot, target.path) || isInside(target.path, backupRoot))
  if (overlapping !== undefined) {
    return `backup root ${backupRoot} overlaps ${overlapping.path}; choose a location outside the data directories`
  }
  if (existsSync(backupRoot)) return `backup root ${backupRoot} already exists`
  try {
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
    for (const target of live) {
      cpSync(target.path, join(backupRoot, target.label), { recursive: true, verbatimSymlinks: true })
    }
    for (const target of live) {
      const source = collectTree(target.path, { skipDsStore: false })
      const copy = collectTree(join(backupRoot, target.label), { skipDsStore: false })
      if (!sameTree(source, copy)) {
        return `backup of ${target.path} does not match the source (it changed while being copied?)`
      }
    }
  } catch (error) {
    return `backup failed: ${error instanceof Error ? error.message : String(error)}`
  }
  return undefined
}

/* ------------------------------------------------------------------------- *
 * The uninstall run
 * ------------------------------------------------------------------------- */

/** What one run removes: a single client's surface, or everything (`all`, the default). */
export type UninstallScope = ClientId | "all"

export interface UninstallOptions {
  readonly force: boolean
  readonly purgeData: boolean
  /** Defaults to `all`. A single-client scope never removes the shared install root. */
  readonly client?: UninstallScope
}

export interface UninstallDeps {
  readonly env: NodeJS.ProcessEnv
  /** Absolute install root to remove. */
  readonly installRoot: string
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  /** True only when both stdin and stdout are terminals. */
  readonly interactive: boolean
  readonly prompt: (question: string) => Promise<string>
  readonly now: () => Date
  /** Backup destination for `--purge-data`; defaults to `~/janus-agent-backup-<timestamp>`. */
  readonly backupRoot?: string
  /** Seam for the Grok Build cleanup; defaults to the exporter's fingerprint-only uninstall. */
  readonly removeGrokSurface?: () => Promise<GrokUninstallResult | undefined>
}

async function defaultRemoveGrokSurface(env: NodeJS.ProcessEnv): Promise<GrokUninstallResult | undefined> {
  const cursorDir = resolveGrokCursorDir(env)
  if (cursorDir === undefined || !existsSync(cursorDir)) return undefined
  return uninstallGrok({ env, cursorDir })
}

function defaultBackupRoot(env: NodeJS.ProcessEnv, now: Date): string {
  const home = env.HOME && env.HOME.length > 0 ? env.HOME : homedir()
  return join(home, `janus-agent-backup-${now.toISOString().replace(/[:.]/g, "-")}`)
}

/** Remove the managed entries of the install root; the root itself goes only when nothing else is in it. */
function removeInstallRoot(installRoot: string): { removed: string[]; leftover: string[] } {
  const removed: string[] = []
  for (const name of [...INSTALL_MANAGED_ENTRIES, BUILD_META_FILE]) {
    const path = join(installRoot, name)
    if (!existsSync(path) && !isDanglingLink(path)) continue
    rmSync(path, { recursive: true, force: true })
    removed.push(path)
  }
  let leftover: string[] = []
  try {
    leftover = readdirSync(installRoot)
    if (leftover.length === 0) rmdirSync(installRoot)
  } catch {
    // Unreadable: report nothing left over, keep the directory.
  }
  return { removed, leftover }
}

type SurfaceResult = "removed" | "left-in-place" | "failed"

/**
 * Remove one client's Janus surface. A client the sync state records as synced
 * from a different install root is left alone: removing it would break that
 * other install. `failureConsequence` ends the error line when the cleanup throws.
 */
async function removeClientSurface(
  client: ClientId,
  deps: UninstallDeps,
  state: InstalledClientsState,
  failureConsequence: string,
): Promise<SurfaceResult> {
  const { env, installRoot, out, err } = deps
  const record = state.clients[client]
  if (record !== undefined && resolve(record.installRoot) !== resolve(installRoot)) {
    out(`${client === "opencode" ? "OpenCode commands/skills were" : "Grok Build surface was"} synced from ${record.installRoot}; left in place`)
    return "left-in-place"
  }
  if (client === "opencode") {
    const opencode = removeOpencodeSurface(env)
    for (const path of opencode.removed) out(`removed: ${path}`)
    for (const path of opencode.kept) out(`kept (not Janus-owned or user-modified): ${path}`)
    return "removed"
  }
  try {
    const grok = await (deps.removeGrokSurface ?? (() => defaultRemoveGrokSurface(env)))()
    if (grok !== undefined) {
      for (const outcome of grok.removed) out(`removed: ${outcome.path}${outcome.note === undefined ? "" : ` (${outcome.note})`}`)
      for (const outcome of grok.kept) out(`kept (foreign): ${outcome.path}`)
    }
    return "removed"
  } catch (error) {
    err(`janus-uninstall: Grok Build cleanup failed, ${failureConsequence}: ${error instanceof Error ? error.message : String(error)}`)
    return "failed"
  }
}

/** Drop the given clients from the sync state; the file goes when no record is left. */
function dropClientRecords(env: NodeJS.ProcessEnv, clients: readonly ClientId[], err: (line: string) => void): void {
  try {
    const remaining = { ...readInstalledClients(env).clients }
    for (const client of clients) delete remaining[client]
    if (Object.keys(remaining).length === 0) rmSync(installedClientsPath(env), { force: true })
    else writeInstalledClients(env, { schemaVersion: 1, clients: remaining })
  } catch (error) {
    err(`WARNING: could not update ${installedClientsPath(env)}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** `--client opencode|grok-build`: that client's surface and sync record only; the shared install root stays. */
async function runClientScopeUninstall(client: ClientId, options: UninstallOptions, deps: UninstallDeps): Promise<number> {
  const { env, installRoot, out, err } = deps
  if (options.purgeData) {
    err(`janus-uninstall: --purge-data deletes global data and cannot be combined with --client ${client}; use --client all (or omit --client); nothing was changed`)
    return 2
  }
  const result = await removeClientSurface(client, deps, readInstalledClients(env), "its sync record was kept")
  if (result === "failed") return 1
  if (result === "removed") dropClientRecords(env, [client], err)
  out(`install root kept: ${installRoot} (the other client and the shared core still use it; --client all removes it)`)
  return 0
}

/** Run one uninstall; returns the process exit code. */
export async function runUninstall(options: UninstallOptions, deps: UninstallDeps): Promise<number> {
  const scope = options.client ?? "all"
  if (scope !== "all") return runClientScopeUninstall(scope, options, deps)

  const { env, installRoot, out, err } = deps
  const hasRoot = existsSync(installRoot)

  if (hasRoot && readdirSync(installRoot).length > 0 && !isJanusInstallRoot(installRoot)) {
    err(`janus-uninstall: ${installRoot} is not a Janus install root (no ${BUILD_META_FILE} and no ${INSTALL_PACKAGE_NAME} package.json); refusing to touch it`)
    return 1
  }

  const references = findInstallRootReferences(env, installRoot)
  if (references.length > 0 && !options.force) {
    err(`janus-uninstall: refusing — ${installRoot} is still referenced by:`)
    for (const path of references) err(`  ${path}`)
    err("Remove that plugin entry first, then re-run (or pass --force to remove it anyway).")
    return 1
  }
  if (references.length > 0) {
    err(`WARNING: --force given; ${installRoot} is still referenced by ${references.join(", ")}`)
  }

  const purgeTargets = options.purgeData ? resolvePurgeTargets(env).filter((target) => existsSync(target.path)) : []
  let backupRoot: string | undefined
  if (options.purgeData) {
    if (!deps.interactive) {
      err("janus-uninstall: --purge-data requires an interactive terminal; nothing was changed")
      return 2
    }
    out("--purge-data will DELETE these Janus data directories (memory, design/author records, journals, config):")
    for (const target of purgeTargets) out(`  ${target.path}`)
    out("Close OpenCode and Grok Build first so the memory database is not being written.")
    const answer = await deps.prompt(`Type ${PURGE_CONFIRMATION_PHRASE} to continue: `)
    if (answer.trim() !== PURGE_CONFIRMATION_PHRASE) {
      err("janus-uninstall: confirmation did not match; nothing was changed")
      return 1
    }
    backupRoot = deps.backupRoot ?? defaultBackupRoot(env, deps.now())
    const failure = backupAndVerify(purgeTargets, backupRoot)
    if (failure !== undefined) {
      err(`janus-uninstall: ${failure}; nothing was deleted`)
      return 1
    }
    out(`backup verified: ${backupRoot}`)
  }

  // Client surfaces first: a hook or command left pointing at a removed root is worse than a leftover root.
  const state = readInstalledClients(env)
  const cleaned: ClientId[] = []
  for (const client of CLIENT_IDS) {
    const result = await removeClientSurface(client, deps, state, "the install root was NOT removed")
    if (result === "failed") return 1
    if (result === "removed") cleaned.push(client)
  }

  if (hasRoot) {
    const result = removeInstallRoot(installRoot)
    out(`removed ${result.removed.length} managed entr${result.removed.length === 1 ? "y" : "ies"} from ${installRoot}`)
    if (result.leftover.length > 0) out(`kept (foreign files in the install root): ${result.leftover.join(", ")}`)
  } else {
    out(`install root ${installRoot} does not exist; nothing to remove there`)
  }

  dropClientRecords(env, cleaned, err)

  if (options.purgeData) {
    for (const target of purgeTargets) rmSync(target.path, { recursive: true, force: true })
    out(`purged ${purgeTargets.length} data director${purgeTargets.length === 1 ? "y" : "ies"}; the verified backup is at ${backupRoot ?? "(none)"}`)
  } else {
    out("kept your data (not touched): memory, design/author records, journals, config, provider keys")
    out("  (run with --purge-data to delete it after a verified backup)")
  }
  return 0
}

/* ------------------------------------------------------------------------- *
 * Entry
 * ------------------------------------------------------------------------- */

const USAGE = `Usage: janus-uninstall [--client opencode|grok-build|all] [--purge-data] [--force]
  --client       what to remove (default: all)
                   opencode    only the OpenCode commands/skills; the install root and the Grok Build surface stay
                   grok-build  only the Grok Build surface; the install root and the OpenCode surface stay
                   all         both client surfaces, then the install root and the sync state
  --purge-data   with --client all only: also delete Janus data after a typed confirmation and a verified backup (interactive only)
  --force        remove the install root even though an OpenCode config still references it (--client all)
`

const UNINSTALL_SCOPES: readonly UninstallScope[] = [...CLIENT_IDS, "all"]

export function parseUninstallArgs(
  argv: readonly string[],
): Required<UninstallOptions> | { readonly error: string } | "help" {
  let force = false
  let purgeData = false
  let client: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg === "--help" || arg === "-h") return "help"
    if (arg === "--force") force = true
    else if (arg === "--purge-data") purgeData = true
    else if (arg === "--client") {
      client = argv[index + 1]
      if (client === undefined) return { error: "--client needs a value" }
      index += 1
    } else if (arg.startsWith("--client=")) client = arg.slice("--client=".length)
    else return { error: `unknown argument: ${arg}` }
    if (client !== undefined && !(UNINSTALL_SCOPES as readonly string[]).includes(client)) {
      return { error: `invalid --client value "${client}" (expected ${UNINSTALL_SCOPES.join("|")})` }
    }
  }
  const scope = (client ?? "all") as UninstallScope
  if (purgeData && scope !== "all") {
    return { error: `--purge-data deletes global data and cannot be combined with --client ${scope}; use --client all (or omit --client)` }
  }
  return { force, purgeData, client: scope }
}

/**
 * The install root to uninstall: the root a running `dist/janus-uninstall.js`
 * lives in (when that is a Janus install), otherwise the environment's.
 */
export function resolveUninstallRoot(env: NodeJS.ProcessEnv, moduleUrl: string): string {
  const directory = dirname(fileURLToPath(moduleUrl))
  if (basename(directory) === "dist" && isJanusInstallRoot(dirname(directory))) return dirname(directory)
  return resolve(resolveInstallRoot(env))
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseUninstallArgs(argv)
  if (parsed === "help") {
    process.stdout.write(USAGE)
    return 0
  }
  if ("error" in parsed) {
    process.stderr.write(`janus-uninstall: ${parsed.error}\n${USAGE}`)
    return 2
  }
  const rl = parsed.purgeData ? createInterface({ input: process.stdin, output: process.stdout }) : undefined
  try {
    return await runUninstall(parsed, {
      env: process.env,
      installRoot: resolveUninstallRoot(process.env, import.meta.url),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
      prompt: async (question) => (rl === undefined ? "" : rl.question(question)),
      now: () => new Date(),
    })
  } finally {
    rl?.close()
  }
}

if (import.meta.main) {
  process.exitCode = await main(typeof Bun === "undefined" ? process.argv.slice(2) : Bun.argv.slice(2))
}
