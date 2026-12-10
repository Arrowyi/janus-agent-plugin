/**
 * The Grok Build exporter: renders the Janus surface into the native
 * `~/.cursor/` tree and removes only what it owns.
 *
 * Exported surface (design C6, one-way layout):
 *
 * - `agents/janus-agent-<role>.md` — the 17 dispatch roles, each pinned to its
 *   resolved native model and assembled through the host-neutral engine with
 *   the native dispatch profile (`dispatch-native.md`: the anchored line-1
 *   `[janus-dispatch: ...]` header grammar and the root-`agentId` resume rule);
 *   the per-model adaptation block is baked inline because Grok Build has no
 *   per-turn prompt hook. `janus` and `architect` are not dispatchable and get
 *   no agent file.
 * - `skills/janus-skill-<role>/SKILL.md` — the entry seats as user-invoked
 *   skills, so the Agents Window can hold one as a Custom Mode for a whole
 *   session.
 * - `commands/janus-{config,models}.md` — the operations commands.
 * - `skills/{consultation,consultation-design,consultation-doc}/SKILL.md`.
 * - `$XDG_CONFIG_HOME/janus-agent/grok-tool-map.json` — seeded/updated without
 *   overwriting `userModified: true` entries (plan guardrail 0.2); a present but
 *   corrupt file is never rewritten and is reported.
 * - merge-only `mcp.json` (`janus-memory`) and `hooks.json` (the per-event
 *   policy of design C6, regenerated on every sync).
 *
 * OWNERSHIP: Janus never clobbers foreign state. A generated file is written
 * only when absent or when it already carries the generated-file fingerprint;
 * `mcp.json` / `hooks.json` are parsed and merged, never replaced, and an
 * unparseable one aborts the export untouched. Ownership of a JSON entry is
 * proven from the exporter's provenance record (`grok-export-provenance.json`):
 * a hook entry or `janus-memory` server is mutated or removed only while its
 * canonical hash is recorded as the exact bytes this exporter wrote. Shape — an
 * absolute path ending in `dist/grok-hook-runner.js`, or an absolute path ending
 * in `dist/memory-mcp-server.js` — is only a gate: a same-shape entry
 * the record does not prove is foreign, is kept verbatim, and is reported, never
 * overwritten or deleted. The uninstaller removes only fingerprinted files and
 * provably-owned entries, and deletes `mcp.json` / `hooks.json` only when the
 * exporter itself created the file, nothing foreign remains, and the file still
 * holds exactly the bytes the creation record under the Janus state dir was
 * bound to (a content hash, so a stale record can never authorize deleting a
 * file created later by someone else); a pre-existing file always survives.
 * Uninstall invalidates that record — including every entry record — before it
 * removes anything and aborts if it cannot.
 *
 * Every entry point takes explicit roots (`cursorDir`, `installRoot`, the env
 * record that resolves the XDG state/config dirs); nothing here resolves the
 * real home directory on its own, so tests simulate the whole tree under a
 * temp directory.
 */
import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  AGENT_ROLES,
  DEFAULT_MEMORY_NAMESPACE,
  JanusPluginConfigSchema,
  ROLE_CAPABILITY_INTENTS,
  ROLE_DESCRIPTIONS,
  composeRolePrompt,
  computeProjectId,
  deriveAccessProfile,
  ensureStateDirs,
  isMissingFileError,
  normalizeDispatchRole,
  resolveAsset,
  resolveRoleModel,
  roleFieldPrefix,
  type AgentRoleKey,
  type JanusPluginConfig,
  type ModelIdentityResolver,
} from "@janus-agent/agent-runtime"

import { loadGrokBuildConfig, type GrokBuildConfig } from "./config.ts"
import {
  GROK_AGENT_PREFIX,
  resolveGrokActiveRoot,
  resolveGrokConfigDir,
  resolveGrokCursorDir,
  resolveGrokJournalRoot,
  resolveGrokStateRoot,
} from "./hook-paths.ts"
import {
  GROK_BUILD_MODEL_DEFAULTS,
  GROK_BUILD_REVIEW_COUPLED_ROLE_PAIRS,
  checkGrokBuildModelDefaults,
  createGrokBuildModelIdentityResolver,
} from "./model-catalog.ts"
import {
  GROK_BUILTIN_TOOL_MAP,
  mergeGrokToolMapForSync,
  readGrokToolMap,
  resolveGrokToolMapPath,
} from "./tool-map.ts"

/** Prefix every exported agent, command and entry-skill name starts with. */
export const GROK_EXPORT_PREFIX = "janus-"

/** Prefix of an exported entry-skill name (`janus-skill-<role>`). */
export const GROK_ENTRY_SKILL_PREFIX = "janus-skill-"

/** The host label named in the assembled prompts' runtime-bindings header. */
export const GROK_HOST_LABEL = "grok-build-adapter"

/** The MCP server name the adapter owns inside `mcp.json`. */
export const GROK_MEMORY_MCP_SERVER_NAME = "janus-memory"

/**
 * Fingerprint of an exported agent/command file. It is what lets the exporter
 * tell a Janus-generated file from a user's own `janus-*.md` and lets the
 * uninstaller delete nothing else.
 */
export const GROK_GENERATED_FINGERPRINT = "<!-- janus-agent: generated for grok-build; do not edit -->"

/**
 * Fingerprint of a skill generated by this repo's `script/gen-skill.ts` (the
 * emitted marker prefix). Skill directories are not `janus-` prefixed, so this
 * marker — never the directory name — decides ownership.
 */
const SKILL_GENERATED_MARKER_PREFIX = "<!-- generated by script/gen-skill.ts from skill-src/"

/** The three consultation skills exported under `skills/`. */
export const GROK_EXPORTED_SKILLS = ["consultation", "consultation-design", "consultation-doc"] as const

/** The hook runner bundle's file name; the hook-command fingerprint. */
export const GROK_HOOK_RUNNER_FILE = "grok-hook-runner.js"

/** The memory MCP server bundle's file name inside `<installRoot>/dist`. */
const MEMORY_SERVER_FILE = "memory-mcp-server.js"

/** The provenance record of files this exporter created, inside the Janus state dir. */
const PROVENANCE_FILE = "grok-export-provenance.json"

/**
 * Primary seats exported as entry skills: the user selects one in the main chat
 * (a one-message `/` invocation or a Custom Mode held for the whole session).
 */
export const GROK_ENTRY_SKILL_ROLES = ["janus", "simple", "consultant", "architect", "author"] as const

/**
 * The roles exported as subagents: exactly the dispatch roles. `janus` and
 * `architect` are entry-only — the hook denies launching them, so an agent
 * file would only add a `/` entry that always fails.
 */
export const GROK_EXPORTED_AGENT_ROLES: readonly AgentRoleKey[] = AGENT_ROLES.filter(
  (role) => normalizeDispatchRole(role) !== undefined,
)

/** Custom Mode badge style per entry skill (icon and color names from the host's set). */
const ENTRY_SKILL_BADGES: Readonly<Record<(typeof GROK_ENTRY_SKILL_ROLES)[number], { readonly icon: string; readonly color: string }>> = {
  janus: { icon: "rocket", color: "brand" },
  simple: { icon: "terminal", color: "cyan" },
  consultant: { icon: "beaker", color: "green" },
  architect: { icon: "git-branch", color: "purple" },
  author: { icon: "book-open", color: "orange" },
}

/** The operations commands whose body is a thin CLI driver. */
const CONFIG_COMMAND_NAME = "janus-config"
const MODELS_COMMAND_NAME = "janus-models"

/** The hook events the adapter registers. */
export const GROK_HOOK_EVENTS = ["subagentStart", "preToolUse", "postToolUse", "subagentStop"] as const

/** A non-recoverable export problem; nothing is written when it is raised pre-write. */
export class GrokExportError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    super(problems.join("\n"))
    this.name = "GrokExportError"
    this.problems = problems
  }
}

/** Explicit roots for every exporter call. */
export interface GrokExportContext {
  /** Resolves the XDG state/config/data dirs; never read from `process.env` here. */
  readonly env: NodeJS.ProcessEnv
  /** The native Grok Build state dir (`~/.cursor` in production). */
  readonly cursorDir: string
  /** The installed core: `dist/grok-hook-runner.js`, `dist/memory-mcp-server.js`. */
  readonly installRoot: string
  /** The ABSOLUTE bun executable used for hook and MCP commands. */
  readonly bunPath: string
  /** The workspace the project-scoped state dirs are created for. */
  readonly directory: string
  /** Override of the shipped defaults (tests and the export-time check). */
  readonly defaultModels?: Readonly<Record<AgentRoleKey, string>>
}

/** What happened to one path. */
export type GrokFileStatus = "created" | "updated" | "unchanged" | "removed" | "skipped-foreign"

export interface GrokFileOutcome {
  readonly path: string
  readonly status: GrokFileStatus
  /** Why a file was skipped or what was preserved. */
  readonly note?: string
}

export type GrokToolMapOutcome =
  | {
      readonly status: "seeded" | "updated" | "unchanged"
      readonly path: string
      /** The `userModified: true` entries carried over verbatim. */
      readonly preserved: readonly string[]
    }
  | { readonly status: "corrupt"; readonly path: string | undefined; readonly reason: string }

export interface GrokExportResult {
  readonly models: Readonly<Record<AgentRoleKey, string>>
  readonly agents: readonly GrokFileOutcome[]
  readonly commands: readonly GrokFileOutcome[]
  readonly skills: readonly GrokFileOutcome[]
  readonly toolMap: GrokToolMapOutcome
  readonly mcp: GrokFileOutcome
  readonly hooks: GrokFileOutcome
  /** Non-fatal conditions the operator must see (corrupt tool-map, skipped files). */
  readonly warnings: readonly string[]
}

/* ------------------------------------------------------------------------- *
 * Models + export-time cross-family check
 * ------------------------------------------------------------------------- */

function modelKeyOf(role: AgentRoleKey): string {
  return `${roleFieldPrefix(role)}_model`
}

function explicitModels(config: GrokBuildConfig): Record<string, string> {
  const out: Record<string, string> = {}
  for (const role of AGENT_ROLES) {
    const value = (config as Record<string, unknown>)[modelKeyOf(role)]
    if (typeof value === "string" && value.length > 0) out[modelKeyOf(role)] = value
  }
  return out
}

/** The host-neutral config fields shared with the Grok schema. */
function sharedConfigFields(config: GrokBuildConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of [
    "model_prompts",
    "model_aliases",
    "writer_docs_roots",
    "simple_workspace_dir",
    "subagent_steps",
    "team_caps",
    "tier_role_caps",
    "context_watermark",
    "cost_guard_provider_usd",
    "memory_enabled",
    "embedding",
  ] as const) {
    const value = config[key]
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * Resolve the one model per role (1 role = 1 model): the user's own
 * `<role>_model`, with the architect/author consultant inheritance the
 * host-neutral resolver owns, else the shipped Grok default.
 */
export function resolveGrokRoleModels(
  config: GrokBuildConfig,
  defaultModels: Readonly<Record<AgentRoleKey, string>> = GROK_BUILD_MODEL_DEFAULTS,
): Record<AgentRoleKey, string> {
  const base = JanusPluginConfigSchema.parse({ ...sharedConfigFields(config), ...explicitModels(config) })
  const models = {} as Record<AgentRoleKey, string>
  for (const role of AGENT_ROLES) {
    models[role] = resolveRoleModel(base, role, { defaultModels })
  }
  return models
}

/** The split result of the export-time model check. */
export interface ExportedRoleModelCheck {
  /** Fails the export: unpinned `auto`/`auto-smart`/`inherit` role models. */
  readonly errors: readonly string[]
  /** Advisory only: a same-family review-coupled pair is admitted with a note. */
  readonly advisories: readonly string[]
}

/**
 * The export-time guardrail over the RESOLVED models (shipped defaults plus the
 * user's overrides): every role model must be a pinned concrete id, and no
 * review-coupled seat pair should resolve both sides to the same known vendor
 * family (a side with no mapped family never notes). Unpinned models are
 * errors; a same-family pair is an advisory (same-family review is admitted).
 */
export function checkExportedRoleModels(
  models: Readonly<Record<AgentRoleKey, string>>,
  resolver: ModelIdentityResolver,
): ExportedRoleModelCheck {
  const errors: string[] = []
  for (const role of AGENT_ROLES) {
    const identity = resolver.resolve(models[role])
    if (!identity.isPinned) {
      errors.push(`${role}: model "${models[role]}" is not pinned (auto/auto-smart/inherit name no concrete model)`)
    }
  }
  const advisories: string[] = []
  for (const [executor, reviewer] of GROK_BUILD_REVIEW_COUPLED_ROLE_PAIRS) {
    const executorModel = models[executor]
    const reviewerModel = models[reviewer]
    const executorFamily = resolver.resolve(executorModel).family
    const reviewerFamily = resolver.resolve(reviewerModel).family
    if (executorFamily !== undefined && executorFamily === reviewerFamily) {
      advisories.push(
        `review-coupled pair ${executor}=${executorModel} / ${reviewer}=${reviewerModel} shares family "${executorFamily}" — same-family review is admitted with this advisory; prefer different vendor families`,
      )
    }
  }
  return { errors, advisories }
}

/* ------------------------------------------------------------------------- *
 * Small filesystem helpers
 * ------------------------------------------------------------------------- */

async function readTextIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (isMissingFileError(error)) return undefined
    throw error
  }
}

/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, "utf8")
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Write unconditionally-owned content (the caller already proved ownership). */
async function writeIfChanged(path: string, content: string): Promise<GrokFileStatus> {
  const existing = await readTextIfPresent(path)
  if (existing === content) return "unchanged"
  await atomicWrite(path, content)
  return existing === undefined ? "created" : "updated"
}

/**
 * Write a generated file only when it is absent, identical, or already carries
 * the ownership fingerprint — a foreign file at the same path is never touched.
 */
async function writeOwnedFile(
  path: string,
  content: string,
  isOwned: (existing: string) => boolean,
  foreignNote: string,
): Promise<GrokFileOutcome> {
  const existing = await readTextIfPresent(path)
  if (existing === content) return { path, status: "unchanged" }
  if (existing !== undefined && !isOwned(existing)) {
    return { path, status: "skipped-foreign", note: foreignNote }
  }
  await atomicWrite(path, content)
  return { path, status: existing === undefined ? "created" : "updated" }
}

const isGeneratedAgentFile = (text: string): boolean => text.includes(GROK_GENERATED_FINGERPRINT)
const isGeneratedSkill = (text: string): boolean => text.includes(SKILL_GENERATED_MARKER_PREFIX)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Remove one fingerprinted file; foreign files at the path are kept. */
async function removeOwnedFile(path: string, isOwned: (text: string) => boolean): Promise<GrokFileOutcome | undefined> {
  const existing = await readTextIfPresent(path)
  if (existing === undefined) return undefined
  if (!isOwned(existing)) return { path, status: "skipped-foreign", note: "no Janus fingerprint; kept" }
  await rm(path, { force: true })
  return { path, status: "removed" }
}

/** Remove an empty directory; a non-empty or missing one is left alone. */
async function removeIfEmpty(dir: string): Promise<void> {
  try {
    await rmdir(dir)
  } catch {
    // Not empty / already gone: nothing to do.
  }
}

/* ------------------------------------------------------------------------- *
 * Creation provenance (which files the exporter itself created)
 * ------------------------------------------------------------------------- */

function provenancePath(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return join(resolveGrokStateRoot(env), PROVENANCE_FILE)
  } catch {
    return undefined
  }
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/**
 * Entry-level ownership of one merge target: the canonical hashes of the entries
 * the exporter itself wrote there. `hookEntries` is keyed by event and
 * `serverEntries` by MCP server name, so a same-shape entry the exporter never
 * wrote (a foreign one, or a leftover from a lost record) is never proven ours.
 */
interface MergeTargetProvenance {
  readonly hookEntries: ReadonlyMap<string, ReadonlySet<string>>
  readonly serverEntries: ReadonlyMap<string, string>
}

/**
 * The creation record: absolute path -> sha256 of the content the exporter last
 * wrote there (a file the exporter itself created), plus the entry-level records
 * for the merge targets it owns entries inside. The file hash binds the record to
 * the file it describes — it authorizes deleting a file only while that file
 * still holds exactly those bytes — and the entry hashes authorize mutating or
 * removing a `hooks.json` / `mcp.json` entry only while that entry is still the
 * bytes the exporter wrote. A missing, unreadable or corrupt record reads as
 * empty: nothing is then provably ours, so nothing is deleted or overwritten.
 */
interface ExportProvenance {
  readonly created: ReadonlyMap<string, string>
  readonly entries: ReadonlyMap<string, MergeTargetProvenance>
}

const EMPTY_PROVENANCE: ExportProvenance = { created: new Map(), entries: new Map() }

function emptyMergeTarget(): MergeTargetProvenance {
  return { hookEntries: new Map(), serverEntries: new Map() }
}

async function readProvenance(env: NodeJS.ProcessEnv): Promise<ExportProvenance> {
  const path = provenancePath(env)
  if (path === undefined) return EMPTY_PROVENANCE
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
    if (!isRecord(parsed)) return EMPTY_PROVENANCE
    const created = new Map<string, string>()
    if (isRecord(parsed.created)) {
      for (const [file, hash] of Object.entries(parsed.created)) {
        if (typeof hash === "string") created.set(file, hash)
      }
    }
    const entries = new Map<string, MergeTargetProvenance>()
    if (isRecord(parsed.entries)) {
      for (const [file, raw] of Object.entries(parsed.entries)) {
        if (!isRecord(raw)) continue
        const hookEntries = new Map<string, Set<string>>()
        if (isRecord(raw.hooks)) {
          for (const [event, hashes] of Object.entries(raw.hooks)) {
            if (!Array.isArray(hashes)) continue
            const set = new Set(hashes.filter((hash): hash is string => typeof hash === "string"))
            if (set.size > 0) hookEntries.set(event, set)
          }
        }
        const serverEntries = new Map<string, string>()
        if (isRecord(raw.mcp)) {
          for (const [name, hash] of Object.entries(raw.mcp)) {
            if (typeof hash === "string") serverEntries.set(name, hash)
          }
        }
        if (hookEntries.size > 0 || serverEntries.size > 0) entries.set(file, { hookEntries, serverEntries })
      }
    }
    return { created, entries }
  } catch {
    // Absent / unreadable / corrupt: conservative empty record.
    return EMPTY_PROVENANCE
  }
}

function serializeProvenance(provenance: ExportProvenance): string {
  const entries: Record<string, unknown> = {}
  for (const [file, record] of [...provenance.entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const encoded: Record<string, unknown> = {}
    if (record.hookEntries.size > 0) {
      encoded.hooks = Object.fromEntries(
        [...record.hookEntries]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([event, hashes]) => [event, [...hashes].sort()]),
      )
    }
    if (record.serverEntries.size > 0) {
      encoded.mcp = Object.fromEntries(
        [...record.serverEntries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      )
    }
    if (Object.keys(encoded).length > 0) entries[file] = encoded
  }
  return serializeJson({
    version: 2,
    created: Object.fromEntries([...provenance.created].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    entries,
  })
}

/** Persist the record (removing the file when empty); false when it could not be written. */
async function writeProvenance(env: NodeJS.ProcessEnv, provenance: ExportProvenance): Promise<boolean> {
  const path = provenancePath(env)
  if (path === undefined) return false
  try {
    if (provenance.created.size === 0 && provenance.entries.size === 0) await rm(path, { force: true })
    else await atomicWrite(path, serializeProvenance(provenance))
    return true
  } catch {
    return false
  }
}

function sameProvenance(a: ExportProvenance, b: ExportProvenance): boolean {
  return serializeProvenance(a) === serializeProvenance(b)
}

/* ------------------------------------------------------------------------- *
 * Agent + command rendering
 * ------------------------------------------------------------------------- */

/** True when a role may be launched with `readonly: true` (no write or shell surface at all). */
export function isNativeReadonlyRole(role: AgentRoleKey): boolean {
  const intent = ROLE_CAPABILITY_INTENTS[role]
  if (deriveAccessProfile(intent) !== "read-only") return false
  if (intent.shell.effect !== "deny") return false
  return !(intent.external.grants ?? []).some((grant) => grant.edit === "allow")
}

/** The native subagent name (and agent file stem) of a role: `janus-agent-<role>`. */
export function grokAgentName(role: AgentRoleKey): string {
  return `${GROK_AGENT_PREFIX}${role}`
}

/** The entry-skill name (and skill directory) of an entry role: `janus-skill-<role>`. */
export function grokEntrySkillName(role: AgentRoleKey): string {
  return `${GROK_ENTRY_SKILL_PREFIX}${role}`
}

/**
 * The host-neutral runtime config used purely for prompt assembly: the user's
 * shared fields, every role pinned to its resolved model, and every
 * `<role>_agent` naming what the user or a hub actually reaches on this host —
 * the `janus-agent-<role>` subagent type for a dispatch role, the
 * `janus-skill-<role>` entry skill for the entry-only `janus` / `architect`.
 */
function buildRuntimeConfig(config: GrokBuildConfig, models: Readonly<Record<AgentRoleKey, string>>): JanusPluginConfig {
  const fields: Record<string, unknown> = { ...sharedConfigFields(config) }
  for (const role of AGENT_ROLES) {
    fields[modelKeyOf(role)] = models[role]
    fields[`${roleFieldPrefix(role)}_agent`] =
      normalizeDispatchRole(role) !== undefined ? grokAgentName(role) : grokEntrySkillName(role)
  }
  return JanusPluginConfigSchema.parse(fields)
}

function frontmatterValue(text: string): string {
  return JSON.stringify(text.replace(/\s+/g, " ").trim())
}

function renderAgentFile(role: AgentRoleKey, model: string, prompt: string): string {
  const lines = [
    "---",
    `name: ${grokAgentName(role)}`,
    `description: ${frontmatterValue(ROLE_DESCRIPTIONS[role])}`,
    `model: ${model}`,
  ]
  if (isNativeReadonlyRole(role)) lines.push("readonly: true")
  lines.push("---", GROK_GENERATED_FINGERPRINT, "", prompt.trim(), "")
  return lines.join("\n")
}

function renderEntrySkillFile(role: (typeof GROK_ENTRY_SKILL_ROLES)[number], prompt: string): string {
  const badge = ENTRY_SKILL_BADGES[role]
  return [
    "---",
    `name: ${grokEntrySkillName(role)}`,
    `description: ${frontmatterValue(ROLE_DESCRIPTIONS[role])}`,
    "disable-model-invocation: true",
    `icon: ${badge.icon}`,
    `color: ${badge.color}`,
    "---",
    GROK_GENERATED_FINGERPRINT,
    "",
    prompt.trim(),
    "",
  ].join("\n")
}

function renderCommandFile(body: string): string {
  return `${GROK_GENERATED_FINGERPRINT}\n${body.trim()}\n`
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

function cliInvocation(ctx: GrokExportContext, bundle: string): string {
  return `${shellQuote(ctx.bunPath)} ${shellQuote(join(ctx.installRoot, "dist", bundle))}`
}

function configCommandBody(ctx: GrokExportContext): string {
  const cli = cliInvocation(ctx, "janus-config.js")
  return `# Janus config (Grok Build)

Manage the Janus per-client config \`grok-build.jsonc\` through the config CLI. This is an operations task: run the commands below with the shell tool, do not dispatch other agents, and do not write memory.

CLI: \`${cli} --client grok-build <action> [key] [value] [--apply]\`

Actions: \`catalog [group]\` (list groups/fields), \`describe <key>\`, \`get [key]\`, \`pick <role-model-key>\` (progressive model picker; \`--mode recommend|providers|search\`, \`--query <text>\`, \`--page <n>\`), \`set <key> <value>\`, \`unset <key>\`, \`reset\`, \`validate\`.

Rules:
- Writes are two-phase: run the write WITHOUT \`--apply\` first, show the user the preview, and re-run with \`--apply\` only after the user confirms that exact preview.
- Models are bare native Grok Build ids (for example \`glm-5.3\`); a provider-slashed id is rejected.
- After a successful \`--apply\` the CLI re-exports the \`janus-*\` agent pins itself (the same as \`janus-grok sync\`), so a model change never leaves stale pins. Report its export summary and any cross-family WARNING it prints (an unpinned model still errors and refuses the export).

User arguments are whatever the user typed after the command.`
}

function modelsCommandBody(ctx: GrokExportContext): string {
  const grok = cliInvocation(ctx, "janus-grok.js")
  const config = cliInvocation(ctx, "janus-config.js")
  return `# Janus models (Grok Build)

Inventory and switch the Janus suite's models. This is an operations task: do not dispatch other agents and do not write memory.

1. Inventory: run \`${grok} models\` (the live \`grok models\` list when the CLI is installed, the verified catalog otherwise) and show the user the per-role model table it prints.
2. Switch: use the picker \`${config} --client grok-build pick <role>_model\`, then \`set <role>_model <id>\` as a preview, and apply with \`--apply\` only after the user confirms. Seats whose reviews are coupled should stay on different vendor families; the export step warns on a same-family pair (an unpinned model still fails the export).
3. Health: \`${grok} validate\` reports install drift, tool-map corruption and hook liveness.`
}

/**
 * The generated file bodies of one export, keyed by file (agents, commands) or
 * directory (skills, entry skills) name. `skills` are the gen-skill outputs
 * (owned by their marker); `entrySkills` carry the export fingerprint.
 */
interface ExportFiles {
  readonly agents: ReadonlyMap<string, string>
  readonly commands: ReadonlyMap<string, string>
  readonly skills: ReadonlyMap<string, string>
  readonly entrySkills: ReadonlyMap<string, string>
}

/**
 * Render every generated agent, command and skill body for the current config.
 * The single source for both the export (which writes these) and the install
 * inspection (which compares the installed tree against them), so the two can
 * never disagree about what an export produces.
 */
async function renderExportFiles(
  ctx: GrokExportContext,
  config: GrokBuildConfig,
  models: Readonly<Record<AgentRoleKey, string>>,
  resolver: ModelIdentityResolver,
): Promise<ExportFiles> {
  const runtimeConfig = buildRuntimeConfig(config, models)

  const agents = new Map<string, string>()
  for (const role of GROK_EXPORTED_AGENT_ROLES) {
    const model = models[role]
    const promptKey = resolver.resolve(model).promptKey
    const prompt = await composeRolePrompt({
      role,
      pluginConfig: runtimeConfig,
      namespace: DEFAULT_MEMORY_NAMESPACE,
      directory: ctx.directory,
      env: ctx.env,
      hostLabel: GROK_HOST_LABEL,
      capabilityProfile: { dispatchFraming: "native" },
      modelPromptDelivery: "inline-baked",
      // The prompt key (model_aliases > normalized id) selects the baked block.
      servingModelOverride: promptKey.length > 0 ? promptKey : model,
    })
    agents.set(`${grokAgentName(role)}.md`, renderAgentFile(role, model, prompt))
  }

  const entrySkills = new Map<string, string>()
  for (const role of GROK_ENTRY_SKILL_ROLES) {
    // Entry skills run in the main chat, whose model the user picked: the
    // per-model block stays inert here (default delivery).
    const prompt = await composeRolePrompt({
      role,
      pluginConfig: runtimeConfig,
      namespace: DEFAULT_MEMORY_NAMESPACE,
      directory: ctx.directory,
      env: ctx.env,
      hostLabel: GROK_HOST_LABEL,
      capabilityProfile: { dispatchFraming: "native" },
    })
    entrySkills.set(grokEntrySkillName(role), renderEntrySkillFile(role, prompt))
  }

  const commands = new Map<string, string>()
  commands.set(`${CONFIG_COMMAND_NAME}.md`, renderCommandFile(configCommandBody(ctx)))
  commands.set(`${MODELS_COMMAND_NAME}.md`, renderCommandFile(modelsCommandBody(ctx)))

  const skills = new Map<string, string>()
  for (const skill of GROK_EXPORTED_SKILLS) {
    skills.set(skill, await readFile(resolveAsset(`skills/${skill}/SKILL.md`), "utf8"))
  }
  return { agents, commands, skills, entrySkills }
}

/* ------------------------------------------------------------------------- *
 * mcp.json / hooks.json merge
 * ------------------------------------------------------------------------- */

type JsonObject = Record<string, unknown>

/** Parse a foreign JSON file; an unparseable or non-object file aborts, never overwritten. */
async function readJsonObject(path: string): Promise<{ readonly value: JsonObject | undefined; readonly text: string | undefined }> {
  const text = await readTextIfPresent(path)
  if (text === undefined) return { value: undefined, text: undefined }
  if (text.trim().length === 0) return { value: {}, text }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new GrokExportError([
      `${path} is not valid JSON (${error instanceof Error ? error.message : String(error)}); refusing to overwrite foreign state — fix or remove it`,
    ])
  }
  if (!isRecord(parsed)) {
    throw new GrokExportError([`${path} does not contain a JSON object; refusing to overwrite foreign state`])
  }
  return { value: parsed, text }
}

function serializeJson(value: JsonObject): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

interface HookEntry {
  readonly command: string
  readonly matcher?: string
  readonly failClosed?: boolean
  readonly timeout: number
}

/** One shell word exactly as `shellQuote` emits it: bare, or single-quoted with `'\''` escapes. */
const SHELL_WORD = String.raw`(?:[\w@%+=:,./-]+|'(?:[^']|'\\'')*')`
const HOOK_COMMAND_SHAPE = new RegExp(`^(${SHELL_WORD}) (${SHELL_WORD}) --event (\\w+)( --foreign-only)?$`)
const HOOK_ENTRY_KEYS: ReadonlySet<string> = new Set(["command", "matcher", "failClosed", "timeout"])

function unquoteShellWord(word: string): string {
  return word.startsWith("'") ? word.slice(1, -1).replace(/'\\''/g, "'") : word
}

/**
 * The SHAPE gate for a Janus hook entry under `event`: the generated key set and
 * a command of the form
 * `<abs bun> <abs dir>/dist/grok-hook-runner.js --event <event>[ --foreign-only]`.
 * Shape alone is not ownership: an entry is only the exporter's own when the
 * provenance record also holds its hash (see {@link hookEntryOwnedBy}). A command
 * that merely mentions the runner file name, names another event, or carries
 * extra arguments is foreign.
 */
function isJanusHookEntry(entry: unknown, event: string): boolean {
  if (!isRecord(entry) || typeof entry.command !== "string") return false
  if (!Object.keys(entry).every((key) => HOOK_ENTRY_KEYS.has(key))) return false
  const match = HOOK_COMMAND_SHAPE.exec(entry.command)
  if (match === null) return false
  const [, bun = "", runner = "", commandEvent, foreignOnly] = match
  if (commandEvent !== event || (foreignOnly !== undefined && event !== "subagentStart")) return false
  const runnerPath = unquoteShellWord(runner)
  return (
    isAbsolute(unquoteShellWord(bun)) &&
    isAbsolute(runnerPath) &&
    basename(runnerPath) === GROK_HOOK_RUNNER_FILE &&
    basename(dirname(runnerPath)) === "dist"
  )
}

const MEMORY_ENTRY_KEYS: ReadonlySet<string> = new Set(["command", "args", "env"])

/**
 * The SHAPE gate for a `janus-memory` entry: an absolute command, one absolute
 * `<dir>/dist/memory-mcp-server.js` argument, and a `JANUS_*`-only env that names
 * a namespace. Shape alone is not ownership: a same-shape entry is only the
 * exporter's own when the provenance record holds its hash.
 */
function isJanusMemoryEntry(entry: unknown): boolean {
  if (!isRecord(entry) || !Object.keys(entry).every((key) => MEMORY_ENTRY_KEYS.has(key))) return false
  const { command, args, env } = entry
  if (typeof command !== "string" || !isAbsolute(command)) return false
  if (!Array.isArray(args) || args.length !== 1 || typeof args[0] !== "string") return false
  const server = args[0]
  if (!isAbsolute(server) || basename(server) !== MEMORY_SERVER_FILE || basename(dirname(server)) !== "dist") return false
  if (!isRecord(env) || !Object.hasOwn(env, "JANUS_NAMESPACE")) return false
  return Object.entries(env).every(([key, value]) => key.startsWith("JANUS_") && typeof value === "string")
}

/** Order-insensitive structural JSON text for comparing parsed entries. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function canonicalEntryHash(entry: unknown): string {
  return sha256Of(canonicalJson(entry))
}

/** A hook entry is ours only when its shape matches AND the recorded hash matches. */
function hookEntryOwnedBy(record: MergeTargetProvenance | undefined, entry: unknown, event: string): boolean {
  if (!isJanusHookEntry(entry, event)) return false
  return record?.hookEntries.get(event)?.has(canonicalEntryHash(entry)) === true
}

/** The `janus-memory` entry is ours only when its shape AND recorded hash match. */
function memoryEntryOwnedBy(record: MergeTargetProvenance | undefined, entry: unknown): boolean {
  if (!isJanusMemoryEntry(entry)) return false
  return record?.serverEntries.get(GROK_MEMORY_MCP_SERVER_NAME) === canonicalEntryHash(entry)
}

/**
 * The per-event hook policy of design C6 (Two-Way, regenerated on every sync;
 * `timeout` in seconds):
 *
 * - `subagentStart`: `janus-*` glob entry (`failClosed: true`, 15s) plus an
 *   unmatched `--foreign-only` entry (`failClosed: false`, 5s) that skips
 *   `janus-*` deterministically and records foreign launches;
 * - `preToolUse`: `Task` (15s) plus the general inside-subagent guard (10s),
 *   both `failClosed: false`;
 * - `postToolUse`: `Task` (15s);
 * - `subagentStop`: `janus-*` glob (15s).
 */
export function buildGrokHookEntries(ctx: Pick<GrokExportContext, "bunPath" | "installRoot">): Record<string, HookEntry[]> {
  const runner = `${shellQuote(ctx.bunPath)} ${shellQuote(join(ctx.installRoot, "dist", GROK_HOOK_RUNNER_FILE))}`
  const command = (event: string, extra = ""): string => `${runner} --event ${event}${extra}`
  return {
    subagentStart: [
      { command: command("subagentStart"), matcher: "janus-*", failClosed: true, timeout: 15 },
      { command: command("subagentStart", " --foreign-only"), failClosed: false, timeout: 5 },
    ],
    preToolUse: [
      { command: command("preToolUse"), matcher: "Task", failClosed: false, timeout: 15 },
      { command: command("preToolUse"), failClosed: false, timeout: 10 },
    ],
    postToolUse: [{ command: command("postToolUse"), matcher: "Task", timeout: 15 }],
    subagentStop: [{ command: command("subagentStop"), matcher: "janus-*", timeout: 15 }],
  }
}

/** Ownership proof for one hook entry under one event. */
type HookOwnership = (entry: unknown, event: string) => boolean

interface HookMergeResult {
  readonly merged: JsonObject
  /** Same-shape entries the provenance record does not prove are ours (kept verbatim). */
  readonly preservedForeign: ReadonlyArray<{ readonly event: string; readonly entry: unknown }>
  /** The generated entries actually present in `merged` (their hashes become the record). */
  readonly written: Record<string, HookEntry[]>
  /** True when at least one proven-owned entry was dropped from the input. */
  readonly removedOwned: boolean
}

/**
 * Merge the Janus hook entries into a parsed `hooks.json`. Only an entry proven
 * ours by `isOwned` is replaced; every other entry is kept verbatim, and a
 * same-shape entry that is NOT proven ours is additionally reported so the
 * caller can warn. A generated entry identical to a preserved foreign one is not
 * appended twice, so the output never double-fires.
 */
function mergeGrokHooksWithOwnership(
  existing: JsonObject | undefined,
  ours: Record<string, HookEntry[]>,
  hooksPath: string,
  isOwned: HookOwnership,
): HookMergeResult {
  const root: JsonObject = existing ?? {}
  if (root.hooks !== undefined && !isRecord(root.hooks)) {
    throw new GrokExportError([`${hooksPath} has a non-object "hooks" value; refusing to overwrite foreign state`])
  }
  const hooks: JsonObject = isRecord(root.hooks) ? { ...root.hooks } : {}
  const events = new Set([...Object.keys(hooks), ...Object.keys(ours)])
  const preservedForeign: { event: string; entry: unknown }[] = []
  const written: Record<string, HookEntry[]> = {}
  let removedOwned = false
  for (const event of events) {
    const current = hooks[event]
    if (current !== undefined && !Array.isArray(current)) {
      throw new GrokExportError([`${hooksPath} hooks.${event} is not an array; refusing to overwrite foreign state`])
    }
    const entries: unknown[] = current === undefined ? [] : (current as unknown[])
    const foreign: unknown[] = []
    for (const entry of entries) {
      if (isOwned(entry, event)) {
        removedOwned = true
        continue
      }
      foreign.push(entry)
      if (isJanusHookEntry(entry, event)) preservedForeign.push({ event, entry })
    }
    const foreignCanonical = new Set(foreign.map(canonicalJson))
    const additions = (ours[event] ?? []).filter((entry) => !foreignCanonical.has(canonicalJson(entry)))
    if (additions.length > 0) written[event] = additions
    const merged = [...foreign, ...additions]
    if (merged.length > 0) hooks[event] = merged
    else delete hooks[event]
  }
  return { merged: { ...root, version: root.version ?? 1, hooks }, preservedForeign, written, removedOwned }
}

/** Merge helper for callers that treat every shape-valid entry as Janus's own. */
export function mergeGrokHooks(
  existing: JsonObject | undefined,
  ours: Record<string, HookEntry[]>,
  hooksPath: string,
): JsonObject {
  return mergeGrokHooksWithOwnership(existing, ours, hooksPath, isJanusHookEntry).merged
}

/**
 * Remove the proven-owned hook entries. `empty` is true when nothing foreign
 * remains (no hook events and no other top-level keys beyond `version`).
 */
function pruneGrokHooks(
  root: JsonObject,
  hooksPath: string,
  isOwned: HookOwnership,
): { readonly result: HookMergeResult; readonly empty: boolean } {
  const result = mergeGrokHooksWithOwnership(root, {}, hooksPath, isOwned)
  const hooks = isRecord(result.merged.hooks) ? result.merged.hooks : {}
  const otherKeys = Object.keys(result.merged).filter((key) => key !== "version" && key !== "hooks")
  return { result, empty: Object.keys(hooks).length === 0 && otherKeys.length === 0 }
}

function buildMemoryServerEntry(ctx: GrokExportContext, config: GrokBuildConfig): JsonObject {
  const env: Record<string, string> = { JANUS_NAMESPACE: DEFAULT_MEMORY_NAMESPACE }
  if (config.embedding !== undefined) {
    env.JANUS_EMBEDDING_BASE_URL = config.embedding.base_url
    env.JANUS_EMBEDDING_API_KEY_ENV = config.embedding.api_key_env
    env.JANUS_EMBEDDING_MODEL = config.embedding.model
    env.JANUS_EMBEDDING_DIMENSIONS = String(config.embedding.dimensions)
  }
  return { command: ctx.bunPath, args: [join(ctx.installRoot, "dist", MEMORY_SERVER_FILE)], env }
}

function mcpServersOf(root: JsonObject, mcpPath: string): JsonObject {
  if (root.mcpServers !== undefined && !isRecord(root.mcpServers)) {
    throw new GrokExportError([`${mcpPath} has a non-object "mcpServers" value; refusing to overwrite foreign state`])
  }
  return isRecord(root.mcpServers) ? { ...root.mcpServers } : {}
}

/* ------------------------------------------------------------------------- *
 * tool map
 * ------------------------------------------------------------------------- */

async function syncToolMap(env: NodeJS.ProcessEnv): Promise<GrokToolMapOutcome> {
  const path = resolveGrokToolMapPath(env)
  if (path === undefined) {
    throw new GrokExportError(["cannot resolve the grok-tool-map.json path (set XDG_CONFIG_HOME or HOME)"])
  }
  const state = await readGrokToolMap(env)
  if (state.status === "error") {
    // A present-but-corrupt override is guard-critical: never rewritten, never defaulted.
    return { status: "corrupt", path, reason: state.reason }
  }
  const existing = state.status === "loaded" ? state.map : undefined
  const merged = mergeGrokToolMapForSync(GROK_BUILTIN_TOOL_MAP, existing)
  const preserved = Object.entries(merged)
    .filter(([, entry]) => entry.userModified === true)
    .map(([key]) => key)
  const written = await writeIfChanged(path, serializeJson(merged))
  return {
    status: written === "created" ? "seeded" : written === "updated" ? "updated" : "unchanged",
    path,
    preserved,
  }
}

/* ------------------------------------------------------------------------- *
 * export (install / sync)
 * ------------------------------------------------------------------------- */

function assertExportRoots(ctx: GrokExportContext): void {
  const problems: string[] = []
  if (!isAbsolute(ctx.cursorDir)) problems.push(`cursorDir must be absolute: ${ctx.cursorDir}`)
  if (!isAbsolute(ctx.installRoot)) problems.push(`installRoot must be absolute: ${ctx.installRoot}`)
  if (!isAbsolute(ctx.bunPath)) problems.push(`the bun executable path must be absolute: ${ctx.bunPath}`)
  if (problems.length > 0) throw new GrokExportError(problems)
}

/** Delete fingerprinted `<prefix>*.md` files in one directory that are not in `keep`. */
async function pruneRetiredFiles(
  dir: string,
  matches: (name: string) => boolean,
  keep: ReadonlySet<string>,
): Promise<GrokFileOutcome[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const outcomes: GrokFileOutcome[] = []
  for (const name of names) {
    if (!matches(name) || keep.has(name)) continue
    const outcome = await removeOwnedFile(join(dir, name), isGeneratedAgentFile)
    if (outcome?.status === "removed") outcomes.push({ ...outcome, note: "retired export" })
  }
  return outcomes
}

/**
 * Delete fingerprinted `skills/janus-*` entry-skill directories not in `keep`
 * (`keep` empty: every one). A directory is removed only once its fingerprinted
 * `SKILL.md` is gone and nothing else remains in it.
 */
async function removeEntrySkillDirs(skillsDir: string, keep: ReadonlySet<string>): Promise<GrokFileOutcome[]> {
  let names: string[]
  try {
    names = await readdir(skillsDir)
  } catch {
    return []
  }
  const outcomes: GrokFileOutcome[] = []
  for (const name of names) {
    if (!name.startsWith(GROK_EXPORT_PREFIX) || keep.has(name)) continue
    const outcome = await removeOwnedFile(join(skillsDir, name, "SKILL.md"), isGeneratedAgentFile)
    if (outcome === undefined) continue
    outcomes.push(outcome)
    if (outcome.status === "removed") await removeIfEmpty(join(skillsDir, name))
  }
  return outcomes
}

/**
 * Export the Janus surface into `ctx.cursorDir` (the body of `install` and
 * `sync`; both are the same idempotent operation). Everything that can fail
 * validation — the config, the cross-family check, unparseable foreign JSON —
 * fails BEFORE the first write.
 */
export async function exportGrok(ctx: GrokExportContext): Promise<GrokExportResult> {
  assertExportRoots(ctx)

  const config = await loadGrokBuildConfig(ctx.env)
  const defaultModels = ctx.defaultModels ?? GROK_BUILD_MODEL_DEFAULTS
  const models = resolveGrokRoleModels(config, defaultModels)
  const resolver = createGrokBuildModelIdentityResolver(config.model_aliases)

  const { errors, advisories } = checkExportedRoleModels(models, resolver)
  const problems = [
    ...(defaultModels === GROK_BUILD_MODEL_DEFAULTS ? checkGrokBuildModelDefaults() : []),
    ...errors,
  ]

  const runnerPath = join(ctx.installRoot, "dist", GROK_HOOK_RUNNER_FILE)
  if (!existsSync(runnerPath)) {
    problems.push(
      `hook runner bundle not found at ${runnerPath}; a fail-closed subagentStart hook pointing at a missing command would block every janus-* launch — run the build/install first`,
    )
  }
  if (problems.length > 0) throw new GrokExportError(problems)

  // A same-family review-coupled pair is admitted: it surfaces
  // as a warning, never a refusal.
  const warnings: string[] = [...advisories]

  // Merge targets are parsed before the first write so an unparseable foreign
  // file aborts the whole export untouched.
  const mcpPath = join(ctx.cursorDir, "mcp.json")
  const hooksPath = join(ctx.cursorDir, "hooks.json")
  const mcpExisting = await readJsonObject(mcpPath)
  const hooksExisting = await readJsonObject(hooksPath)
  const provenance = await readProvenance(ctx.env)
  const hooksRecord = provenance.entries.get(hooksPath)
  const isOwnedHook: HookOwnership = (entry, event) => hookEntryOwnedBy(hooksRecord, entry, event)
  const hooksMerge = mergeGrokHooksWithOwnership(hooksExisting.value, buildGrokHookEntries(ctx), hooksPath, isOwnedHook)
  const mergedHooks = hooksMerge.merged
  for (const preserved of hooksMerge.preservedForeign) {
    warnings.push(
      `${hooksPath}: preserved a "${preserved.event}" hook entry that matches the Janus runner shape but is not recorded as exporter-owned; it was not modified`,
    )
  }
  const mcpRoot: JsonObject = mcpExisting.value ?? {}
  const servers = mcpServersOf(mcpRoot, mcpPath)

  // State dirs (non-fatal by design) + the grok-specific evidence roots.
  ensureStateDirs(buildRuntimeConfig(config, models), ctx.env, ctx.directory)
  try {
    const projectId = computeProjectId(ctx.directory)
    await mkdir(join(resolveGrokActiveRoot(ctx.env), projectId), { recursive: true, mode: 0o700 })
    await mkdir(join(resolveGrokJournalRoot(ctx.env), projectId), { recursive: true, mode: 0o700 })
  } catch {
    // Non-fatal: the hook runner re-creates them on subagentStart.
  }

  const files = await renderExportFiles(ctx, config, models, resolver)

  // Agents.
  const agentsDir = join(ctx.cursorDir, "agents")
  const agents: GrokFileOutcome[] = []
  for (const [name, content] of files.agents) {
    agents.push(
      await writeOwnedFile(
        join(agentsDir, name),
        content,
        isGeneratedAgentFile,
        "an existing file without the Janus fingerprint owns this name; kept",
      ),
    )
  }
  agents.push(
    ...(await pruneRetiredFiles(
      agentsDir,
      (name) => name.startsWith(GROK_EXPORT_PREFIX) && name.endsWith(".md"),
      new Set(files.agents.keys()),
    )),
  )

  // Commands.
  const commandsDir = join(ctx.cursorDir, "commands")
  const commands: GrokFileOutcome[] = []
  for (const [name, content] of files.commands) {
    commands.push(
      await writeOwnedFile(
        join(commandsDir, name),
        content,
        isGeneratedAgentFile,
        "an existing command without the Janus fingerprint owns this name; kept",
      ),
    )
  }
  commands.push(
    ...(await pruneRetiredFiles(
      commandsDir,
      (name) => name.startsWith("janus") && name.endsWith(".md"),
      new Set(files.commands.keys()),
    )),
  )

  // Skills: the consultation skills, then the entry skills.
  const skillsDir = join(ctx.cursorDir, "skills")
  const skills: GrokFileOutcome[] = []
  for (const [skill, content] of files.skills) {
    skills.push(
      await writeOwnedFile(
        join(skillsDir, skill, "SKILL.md"),
        content,
        isGeneratedSkill,
        "an existing skill without the generated-skill marker owns this name; kept",
      ),
    )
  }
  for (const [skill, content] of files.entrySkills) {
    skills.push(
      await writeOwnedFile(
        join(skillsDir, skill, "SKILL.md"),
        content,
        isGeneratedAgentFile,
        "an existing skill without the Janus fingerprint owns this name; kept",
      ),
    )
  }
  for (const outcome of await removeEntrySkillDirs(skillsDir, new Set(files.entrySkills.keys()))) {
    if (outcome.status === "removed") skills.push({ ...outcome, note: "retired export" })
  }

  // Tool map (guardrail 0.2).
  const toolMap = await syncToolMap(ctx.env)
  if (toolMap.status === "corrupt") {
    warnings.push(
      `grok-tool-map.json is corrupt (${toolMap.reason}); it was NOT rewritten. Every Janus-correlated subagent tool call is denied fail-closed until the file is fixed or removed.`,
    )
  }

  // mcp.json: merge-only. A `janus-memory` entry is replaced or removed only
  // when the provenance record proves it is Janus's own; a same-shape but
  // unrecorded (foreign) one is kept and reported.
  const memoryServerPath = join(ctx.installRoot, "dist", MEMORY_SERVER_FILE)
  const memoryPresent = Object.hasOwn(servers, GROK_MEMORY_MCP_SERVER_NAME)
  const memoryOwned = memoryPresent && memoryEntryOwnedBy(provenance.entries.get(mcpPath), servers[GROK_MEMORY_MCP_SERVER_NAME])
  let mcpChanged = false
  let memoryEntryHash: string | undefined
  let mcp: GrokFileOutcome
  if (config.memory_enabled === false) {
    if (memoryOwned) {
      delete servers[GROK_MEMORY_MCP_SERVER_NAME]
      mcpChanged = true
    }
    if (memoryPresent && !memoryOwned) {
      warnings.push(
        `${mcpPath}: the "${GROK_MEMORY_MCP_SERVER_NAME}" entry is not Janus-owned; it was kept despite memory_enabled being false`,
      )
    }
    mcp = {
      path: mcpPath,
      status: "unchanged",
      note:
        memoryPresent && !memoryOwned
          ? "memory_enabled is false; the janus-memory entry is not Janus-owned and was kept"
          : "memory_enabled is false; janus-memory not exported",
    }
  } else if (!existsSync(memoryServerPath)) {
    warnings.push(`memory MCP bundle not found at ${memoryServerPath}; janus-memory was not exported`)
    // An existing entry proven ours stays ours (it is still the bytes we wrote).
    if (memoryOwned) memoryEntryHash = canonicalEntryHash(servers[GROK_MEMORY_MCP_SERVER_NAME])
    mcp = { path: mcpPath, status: "unchanged", note: "memory server bundle missing" }
  } else if (memoryPresent && !memoryOwned) {
    warnings.push(
      `${mcpPath}: an existing "${GROK_MEMORY_MCP_SERVER_NAME}" server entry is not Janus-owned; it was kept and the Janus memory server was NOT exported (rename or remove that entry to let Janus manage it)`,
    )
    mcp = { path: mcpPath, status: "skipped-foreign", note: `foreign ${GROK_MEMORY_MCP_SERVER_NAME} entry kept` }
  } else {
    const entry = buildMemoryServerEntry(ctx, config)
    if (!memoryPresent || canonicalJson(servers[GROK_MEMORY_MCP_SERVER_NAME]) !== canonicalJson(entry)) {
      servers[GROK_MEMORY_MCP_SERVER_NAME] = entry
      mcpChanged = true
    }
    memoryEntryHash = canonicalEntryHash(servers[GROK_MEMORY_MCP_SERVER_NAME])
    mcp = { path: mcpPath, status: "unchanged" }
  }
  let mcpWritten: string | undefined
  if (mcpChanged) {
    mcpWritten = serializeJson({ ...mcpRoot, mcpServers: servers })
    await atomicWrite(mcpPath, mcpWritten)
    mcp = { ...mcp, status: mcpExisting.text === undefined ? "created" : "updated" }
  }

  // hooks.json: merge-only, regenerated.
  const nextHooks = serializeJson(mergedHooks)
  let hooks: GrokFileOutcome = { path: hooksPath, status: "unchanged" }
  let hooksWritten: string | undefined
  if (nextHooks !== hooksExisting.text) {
    hooksWritten = nextHooks
    await atomicWrite(hooksPath, hooksWritten)
    hooks = { path: hooksPath, status: hooksExisting.text === undefined ? "created" : "updated" }
  }

  // Reconcile the provenance record with what is on disk now. A file this export
  // created is recorded with its content hash; a file that already existed stays
  // ours only while it still holds exactly the bytes recorded for it. Entry-level
  // ownership is rebound to the entries this export actually wrote, so a later
  // same-shape foreign entry is never mistaken for ours.
  const reconciledCreated = new Map(provenance.created)
  for (const [path, before, written] of [
    [mcpPath, mcpExisting.text, mcpWritten],
    [hooksPath, hooksExisting.text, hooksWritten],
  ] as const) {
    if (before === undefined) {
      if (written === undefined) reconciledCreated.delete(path)
      else reconciledCreated.set(path, sha256Of(written))
    } else if (provenance.created.get(path) === sha256Of(before)) {
      if (written !== undefined) reconciledCreated.set(path, sha256Of(written))
    } else {
      reconciledCreated.delete(path)
    }
  }

  const reconciledEntries = new Map(provenance.entries)
  if (memoryEntryHash === undefined) {
    reconciledEntries.delete(mcpPath)
  } else {
    reconciledEntries.set(mcpPath, {
      hookEntries: new Map(),
      serverEntries: new Map([[GROK_MEMORY_MCP_SERVER_NAME, memoryEntryHash]]),
    })
  }
  const hookEntryRecords = new Map<string, Set<string>>()
  for (const [event, entries] of Object.entries(hooksMerge.written)) {
    hookEntryRecords.set(event, new Set(entries.map(canonicalEntryHash)))
  }
  if (hookEntryRecords.size === 0) reconciledEntries.delete(hooksPath)
  else reconciledEntries.set(hooksPath, { hookEntries: hookEntryRecords, serverEntries: new Map() })

  const reconciled: ExportProvenance = { created: reconciledCreated, entries: reconciledEntries }
  if (!sameProvenance(provenance, reconciled) && !(await writeProvenance(ctx.env, reconciled))) {
    warnings.push("could not record export provenance; uninstall will keep an emptied mcp.json / hooks.json instead of deleting it")
  }

  for (const outcome of [...agents, ...commands, ...skills]) {
    if (outcome.status === "skipped-foreign") warnings.push(`${outcome.path}: ${outcome.note ?? "skipped"}`)
  }

  return { models, agents, commands, skills, toolMap, mcp, hooks, warnings }
}

/* ------------------------------------------------------------------------- *
 * uninstall
 * ------------------------------------------------------------------------- */

export interface GrokUninstallResult {
  readonly removed: readonly GrokFileOutcome[]
  /** Foreign files at Janus-looking paths that were deliberately kept. */
  readonly kept: readonly GrokFileOutcome[]
  /** Janus-owned data the uninstaller never deletes (config, tool map, state). */
  readonly leftInPlace: readonly string[]
}

/**
 * Janus-only uninstall: removes fingerprinted `janus-*` agents, `janus*`
 * commands and `janus-*` entry skills, the generated skill files, the
 * `janus-memory` server entry, and the hook entries whose command targets this
 * adapter's runner. Foreign files, foreign MCP servers and foreign hooks are
 * never touched; `grok-build.jsonc`,
 * `grok-tool-map.json` and the state trees are user data and stay.
 */
export async function uninstallGrok(
  ctx: Pick<GrokExportContext, "env" | "cursorDir">,
): Promise<GrokUninstallResult> {
  if (!isAbsolute(ctx.cursorDir)) throw new GrokExportError([`cursorDir must be absolute: ${ctx.cursorDir}`])
  const removed: GrokFileOutcome[] = []
  const kept: GrokFileOutcome[] = []
  const record = (outcome: GrokFileOutcome | undefined): void => {
    if (outcome === undefined) return
    if (outcome.status === "removed") removed.push(outcome)
    else kept.push(outcome)
  }

  // Parse the merge targets first: an unparseable foreign file aborts untouched.
  const mcpPath = join(ctx.cursorDir, "mcp.json")
  const hooksPath = join(ctx.cursorDir, "hooks.json")
  const mcp = await readJsonObject(mcpPath)
  const hooks = await readJsonObject(hooksPath)
  const provenance = await readProvenance(ctx.env)
  const isOwnedHook: HookOwnership = (entry, event) =>
    hookEntryOwnedBy(provenance.entries.get(hooksPath), entry, event)
  const prunedHooks = hooks.value === undefined ? undefined : pruneGrokHooks(hooks.value, hooksPath, isOwnedHook)
  const servers = mcp.value === undefined ? undefined : mcpServersOf(mcp.value, mcpPath)

  // What this uninstall will do to the two merge targets is decided, and the
  // provenance record is invalidated, BEFORE anything is removed: a file may be
  // deleted only while it still holds exactly the bytes the record was bound to,
  // and if the record cannot be updated the uninstall fails closed (nothing is
  // removed) instead of leaving a record that a later cycle could trust.
  const mcpOwnsEntry =
    servers !== undefined &&
    Object.hasOwn(servers, GROK_MEMORY_MCP_SERVER_NAME) &&
    memoryEntryOwnedBy(provenance.entries.get(mcpPath), servers[GROK_MEMORY_MCP_SERVER_NAME])
  const hooksHaveJanus = prunedHooks?.result.removedOwned === true
  const isCreatedBySelf = (path: string, text: string | undefined): boolean =>
    text !== undefined && provenance.created.get(path) === sha256Of(text)
  const mayDeleteMcp = isCreatedBySelf(mcpPath, mcp.text)
  const mayDeleteHooks = isCreatedBySelf(hooksPath, hooks.text)
  const remainingCreated = new Map(provenance.created)
  for (const [path, text, touched] of [
    [mcpPath, mcp.text, mcpOwnsEntry],
    [hooksPath, hooks.text, hooksHaveJanus],
  ] as const) {
    if (text === undefined || touched) remainingCreated.delete(path)
  }
  // The uninstall leaves no Janus-owned entry behind, so neither merge target's
  // entry record may survive it.
  const remainingEntries = new Map(provenance.entries)
  remainingEntries.delete(mcpPath)
  remainingEntries.delete(hooksPath)
  const remaining: ExportProvenance = { created: remainingCreated, entries: remainingEntries }
  if (!sameProvenance(provenance, remaining) && !(await writeProvenance(ctx.env, remaining))) {
    throw new GrokExportError([
      `cannot update the export provenance record under ${provenancePath(ctx.env) ?? "$XDG_STATE_HOME/janus-agent"}; uninstall aborted before removing anything — fix the permissions and retry`,
    ])
  }

  for (const [dirName, matches] of [
    ["agents", (name: string) => name.startsWith(GROK_EXPORT_PREFIX) && name.endsWith(".md")],
    ["commands", (name: string) => name.startsWith("janus") && name.endsWith(".md")],
  ] as const) {
    const dir = join(ctx.cursorDir, dirName)
    let names: string[] = []
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (matches(name)) record(await removeOwnedFile(join(dir, name), isGeneratedAgentFile))
    }
  }

  for (const skill of GROK_EXPORTED_SKILLS) {
    const skillDir = join(ctx.cursorDir, "skills", skill)
    record(await removeOwnedFile(join(skillDir, "SKILL.md"), isGeneratedSkill))
    await removeIfEmpty(skillDir)
  }
  for (const outcome of await removeEntrySkillDirs(join(ctx.cursorDir, "skills"), new Set())) record(outcome)

  if (servers !== undefined && mcp.value !== undefined && Object.hasOwn(servers, GROK_MEMORY_MCP_SERVER_NAME)) {
    if (mcpOwnsEntry) {
      delete servers[GROK_MEMORY_MCP_SERVER_NAME]
      const rest: JsonObject = { ...mcp.value }
      delete rest.mcpServers
      const nothingForeign = Object.keys(servers).length === 0 && Object.keys(rest).length === 0
      if (nothingForeign && mayDeleteMcp) {
        await rm(mcpPath, { force: true })
      } else {
        await atomicWrite(
          mcpPath,
          serializeJson(Object.keys(servers).length > 0 ? { ...mcp.value, mcpServers: servers } : rest),
        )
      }
      removed.push({ path: mcpPath, status: "removed", note: `${GROK_MEMORY_MCP_SERVER_NAME} server entry` })
    } else {
      kept.push({
        path: mcpPath,
        status: "skipped-foreign",
        note: `${GROK_MEMORY_MCP_SERVER_NAME} entry is not Janus-owned; kept`,
      })
    }
  }

  if (hooks.value !== undefined && prunedHooks !== undefined && hooksHaveJanus) {
    if (prunedHooks.empty && mayDeleteHooks) await rm(hooksPath, { force: true })
    else await atomicWrite(hooksPath, serializeJson(prunedHooks.result.merged))
    removed.push({ path: hooksPath, status: "removed", note: "Janus hook entries" })
  }
  for (const preserved of prunedHooks?.result.preservedForeign ?? []) {
    kept.push({
      path: hooksPath,
      status: "skipped-foreign",
      note: `"${preserved.event}" hook entry is not Janus-owned; kept`,
    })
  }

  for (const dirName of ["agents", "commands", "skills"]) await removeIfEmpty(join(ctx.cursorDir, dirName))

  const configDir = resolveGrokConfigDir(ctx.env)
  const leftInPlace = [
    ...(configDir === undefined ? [] : [join(configDir, "grok-build.jsonc"), join(configDir, "grok-tool-map.json")]),
    "$XDG_STATE_HOME/janus-agent/{journal-grok,grok-active}",
  ]
  return { removed, kept, leftInPlace }
}

/* ------------------------------------------------------------------------- *
 * install inspection (validate)
 * ------------------------------------------------------------------------- */

export interface GrokInstallInspection {
  readonly missingAgents: readonly string[]
  /** Exported agents whose `model:` pin differs from the model the config resolves to. */
  readonly stalePins: readonly { readonly agent: string; readonly exported: string | undefined; readonly expected: string }[]
  /** Installed agents whose body differs from what the config exports (and whose pin is current). */
  readonly driftedAgents: readonly string[]
  readonly missingCommands: readonly string[]
  readonly driftedCommands: readonly string[]
  readonly missingSkills: readonly string[]
  readonly driftedSkills: readonly string[]
  readonly hooks: "ok" | "missing" | "drifted"
  /**
   * The `janus-memory` server entry against the config: `ok`; `missing`;
   * `drifted` (Janus-shaped but not what the config exports: command, args or
   * env); `foreign` (an entry under that name that is not Janus's, so export
   * refuses to overwrite it); `stale` (memory is disabled but a Janus entry
   * remains); `not-expected` (memory is disabled and nothing of Janus's remains).
   */
  readonly mcp: "ok" | "missing" | "drifted" | "foreign" | "stale" | "not-expected"
  readonly problems: readonly string[]
}

function exportedModelOf(text: string): string | undefined {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1]
  if (frontmatter === undefined) return undefined
  return /^model:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim()
}

/**
 * Exported prompts embed the project-scoped state paths of the workspace that
 * ran the export (`<state dir>/<slug>-<8 hex>`). Comparing from another
 * workspace must not read that as drift, so the project id is masked on both sides.
 */
const PROJECT_ID_SEGMENT = /(?<=[/`])[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}(?=[`/\s)'"]|$)/g

function sameExportedContent(installed: string, expected: string): boolean {
  return installed.replace(PROJECT_ID_SEGMENT, "<project-id>") === expected.replace(PROJECT_ID_SEGMENT, "<project-id>")
}

interface FileComparison {
  readonly missing: string[]
  readonly drifted: string[]
}

/**
 * Compare installed generated files against their expected bodies, in the
 * expected order. `skipBody` lets a caller claim a file whose body difference is
 * already reported as a more specific finding.
 */
async function compareGeneratedFiles(
  expected: ReadonlyMap<string, string>,
  pathOf: (name: string) => string,
  isOwned: (text: string) => boolean,
  skipBody: (name: string, installed: string) => boolean = () => false,
): Promise<FileComparison> {
  const missing: string[] = []
  const drifted: string[] = []
  for (const [name, content] of expected) {
    const installed = await readTextIfPresent(pathOf(name))
    if (installed === undefined || !isOwned(installed)) missing.push(name)
    else if (!skipBody(name, installed) && !sameExportedContent(installed, content)) drifted.push(name)
  }
  return { missing, drifted }
}

/**
 * Compare the installed tree against what an export of the current config
 * would produce, without writing anything: missing files, pin drift, body
 * drift of every agent / command / skill (re-derived through the same renderer
 * the export uses), hook policy drift, and the memory server's execution
 * contract (command, args, namespace env) or its stale/foreign presence.
 */
export async function inspectGrokInstall(ctx: GrokExportContext): Promise<GrokInstallInspection> {
  const config = await loadGrokBuildConfig(ctx.env)
  const models = resolveGrokRoleModels(config, ctx.defaultModels ?? GROK_BUILD_MODEL_DEFAULTS)
  const resolver = createGrokBuildModelIdentityResolver(config.model_aliases)
  const expected = await renderExportFiles(ctx, config, models, resolver)
  const problems: string[] = []

  const stalePins: { agent: string; exported: string | undefined; expected: string }[] = []
  const modelOfAgent = new Map(AGENT_ROLES.map((role) => [`${grokAgentName(role)}.md`, models[role]]))
  const agents = await compareGeneratedFiles(
    expected.agents,
    (name) => join(ctx.cursorDir, "agents", name),
    isGeneratedAgentFile,
    // A stale pin is reported as such; its body differing is the same finding.
    (name, installed) => {
      const exported = exportedModelOf(installed)
      const wanted = modelOfAgent.get(name) ?? ""
      if (exported === wanted) return false
      stalePins.push({ agent: name, exported, expected: wanted })
      return true
    },
  )
  const commands = await compareGeneratedFiles(
    expected.commands,
    (name) => join(ctx.cursorDir, "commands", name),
    isGeneratedAgentFile,
  )
  const consultationSkills = await compareGeneratedFiles(
    expected.skills,
    (name) => join(ctx.cursorDir, "skills", name, "SKILL.md"),
    isGeneratedSkill,
  )
  const entrySkills = await compareGeneratedFiles(
    expected.entrySkills,
    (name) => join(ctx.cursorDir, "skills", name, "SKILL.md"),
    isGeneratedAgentFile,
  )
  const skills: FileComparison = {
    missing: [...consultationSkills.missing, ...entrySkills.missing],
    drifted: [...consultationSkills.drifted, ...entrySkills.drifted],
  }

  let hooks: GrokInstallInspection["hooks"] = "missing"
  const hooksFile = await readJsonObject(join(ctx.cursorDir, "hooks.json")).catch(() => undefined)
  if (hooksFile?.value !== undefined && isRecord(hooksFile.value.hooks)) {
    const wanted = buildGrokHookEntries(ctx)
    let present = 0
    let exact = 0
    for (const [event, entries] of Object.entries(wanted)) {
      const current = hooksFile.value.hooks[event]
      const janus = Array.isArray(current) ? current.filter((entry) => isJanusHookEntry(entry, event)) : []
      if (janus.length > 0) present += 1
      if (canonicalJson(janus) === canonicalJson(entries)) exact += 1
    }
    hooks = present === 0 ? "missing" : exact === Object.keys(wanted).length ? "ok" : "drifted"
  }

  const mcpFile = await readJsonObject(join(ctx.cursorDir, "mcp.json")).catch(() => undefined)
  const servers = mcpFile?.value !== undefined && isRecord(mcpFile.value.mcpServers) ? mcpFile.value.mcpServers : {}
  const memoryPresent = Object.hasOwn(servers, GROK_MEMORY_MCP_SERVER_NAME)
  const memoryEntry = servers[GROK_MEMORY_MCP_SERVER_NAME]
  let mcp: GrokInstallInspection["mcp"]
  if (config.memory_enabled === false) {
    mcp = memoryPresent && isJanusMemoryEntry(memoryEntry) ? "stale" : "not-expected"
  } else if (!memoryPresent) {
    mcp = "missing"
  } else if (!isJanusMemoryEntry(memoryEntry)) {
    mcp = "foreign"
  } else {
    mcp = canonicalJson(memoryEntry) === canonicalJson(buildMemoryServerEntry(ctx, config)) ? "ok" : "drifted"
  }

  const list = (label: string, names: readonly string[], verb: string): void => {
    if (names.length > 0) problems.push(`${names.length} ${label} ${verb}: ${names.join(", ")}`)
  }
  list("exported agent(s)", agents.missing, "missing")
  for (const pin of stalePins) {
    problems.push(`${pin.agent} pins "${pin.exported ?? "(none)"}" but the config resolves "${pin.expected}"`)
  }
  list("exported agent(s)", agents.drifted, "differ from what the config exports")
  list("exported command(s)", commands.missing, "missing")
  list("exported command(s)", commands.drifted, "differ from what the config exports")
  list("exported skill(s)", skills.missing, "missing")
  list("exported skill(s)", skills.drifted, "differ from what the config exports")
  if (hooks !== "ok") problems.push(`hooks.json Janus entries are ${hooks}`)
  if (mcp === "missing") problems.push("mcp.json has no janus-memory server entry")
  if (mcp === "drifted") {
    problems.push("mcp.json janus-memory entry differs from what the config exports (command, args or env)")
  }
  if (mcp === "foreign") {
    problems.push("mcp.json janus-memory entry is not Janus-owned; export refuses to overwrite it, so Janus memory is not wired")
  }
  if (mcp === "stale") problems.push("mcp.json still has a janus-memory entry although memory_enabled is false")

  return {
    missingAgents: agents.missing,
    stalePins,
    driftedAgents: agents.drifted,
    missingCommands: commands.missing,
    driftedCommands: commands.drifted,
    missingSkills: skills.missing,
    driftedSkills: skills.drifted,
    hooks,
    mcp,
    problems,
  }
}

/** The bun executable for hook/MCP commands: this process when it is bun, else the one on PATH. */
export function resolveBunExecutable(): string | undefined {
  if (basename(process.execPath).startsWith("bun")) return process.execPath
  const found = typeof Bun === "undefined" ? undefined : Bun.which("bun")
  return found !== null && found !== undefined && isAbsolute(found) ? found : undefined
}

/**
 * The installed-core root a CLI bundle belongs to: the parent of the `dist/`
 * directory holding the running bundle, or — when run from source — the
 * nearest ancestor that carries the shipped `assets/` tree.
 */
export function resolveInstallRoot(moduleUrl: string): string {
  const directory = dirname(fileURLToPath(moduleUrl))
  if (basename(directory) === "dist") return dirname(directory)
  let current = directory
  for (let level = 0; level < 8; level += 1) {
    if (existsSync(join(current, "assets", "agents"))) return current
    current = dirname(current)
  }
  throw new GrokExportError([`cannot locate the install root from ${moduleUrl}`])
}

/**
 * Production roots for a CLI process: `$HOME/.cursor`, the install root the
 * running bundle belongs to, the bun executable, and the workspace. This is
 * the only place real roots are derived; everything downstream takes them
 * explicitly. Throws a `GrokExportError` naming what could not be resolved.
 */
export function resolveGrokExportContext(
  env: NodeJS.ProcessEnv,
  moduleUrl: string,
  directory: string,
): GrokExportContext {
  const cursorDir = resolveGrokCursorDir(env)
  const bunPath = resolveBunExecutable()
  const problems: string[] = []
  if (cursorDir === undefined) problems.push("cannot resolve ~/.cursor: HOME is not set")
  if (bunPath === undefined) problems.push("cannot resolve an absolute bun executable path")
  if (problems.length > 0 || cursorDir === undefined || bunPath === undefined) throw new GrokExportError(problems)
  return { env, cursorDir, installRoot: resolveInstallRoot(moduleUrl), bunPath, directory }
}

function countByStatus(outcomes: readonly GrokFileOutcome[]): string {
  const counts = new Map<string, number>()
  for (const outcome of outcomes) counts.set(outcome.status, (counts.get(outcome.status) ?? 0) + 1)
  return [...counts.entries()].map(([status, count]) => `${count} ${status}`).join(", ") || "none"
}

/** Render an export result as operator-facing lines. */
export function renderExportResult(result: GrokExportResult): string[] {
  const lines = [
    `agents:   ${countByStatus(result.agents)}`,
    `commands: ${countByStatus(result.commands)}`,
    `skills:   ${countByStatus(result.skills)}`,
    `mcp.json: ${result.mcp.status}${result.mcp.note === undefined ? "" : ` (${result.mcp.note})`}`,
    `hooks.json: ${result.hooks.status}`,
  ]
  if (result.toolMap.status === "corrupt") {
    lines.push(`grok-tool-map.json: CORRUPT — left untouched (${result.toolMap.reason})`)
  } else {
    const kept =
      result.toolMap.preserved.length === 0 ? "" : `; preserved userModified: ${result.toolMap.preserved.join(", ")}`
    lines.push(`grok-tool-map.json: ${result.toolMap.status}${kept}`)
  }
  for (const warning of result.warnings) lines.push(`warning: ${warning}`)
  return lines
}
