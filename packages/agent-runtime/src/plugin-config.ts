import { access, readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"

import { stripJsonc } from "./jsonc.ts"

export { stripJsonc }

/**
 * Zod schema for the janus-agent plugin config.
 *
 * Loaded from `$JANUS_CONFIG` or `$XDG_CONFIG_HOME/janus-agent/<clientId>.jsonc`
 * or `~/.config/janus-agent/<clientId>.jsonc`, where `clientId` names the host
 * client. Each client keeps an independent file.
 */
const roleCapsSchema = z
  .object({
  common_explorer: z.number().int().min(0).default(0),
  consultant_analyst: z.number().int().min(0).default(0),
  consultant_critic: z.number().int().min(0).default(0),
  code_reviewer: z.number().int().min(0).default(0),
  consultant_auditor: z.number().int().min(0).default(0),
  })
  .strict()

export const CONFIG_ROLES = [
  "janus",
  "simple",
  "consultant",
  "architect",
  "tech-lead",
  "code-engineer-junior",
  "code-engineer-senior",
  "solution-reviewer",
  "author",
  "common-explorer",
  "consultant-auditor",
  "consultant-analyst",
  "consultant-critic",
  "code-reviewer-junior",
  "code-reviewer-senior",
  "author-writer-junior",
  "author-writer-senior",
  "author-reviewer-junior",
  "author-reviewer-senior",
] as const

export const CONFIG_MODES = ["select", "verify", "roadmap", "research", "guide", "design", "doc"] as const
export const CONFIG_TIERS = ["fast", "standard", "deep"] as const

/** Normalize a public mode input to its canonical name. */
export function normalizeConfigMode(value: string): ConfigMode | undefined {
  const normalized = value.trim().toLowerCase()
  return (CONFIG_MODES as readonly string[]).includes(normalized)
    ? (normalized as ConfigMode)
    : undefined
}

const roleModelMapShape = Object.fromEntries(
  CONFIG_ROLES.map((role) => [role, z.string().optional()]),
) as Record<(typeof CONFIG_ROLES)[number], z.ZodOptional<z.ZodString>>

const RoleModelMapSchema = z.object(roleModelMapShape).strict()

const ModeModelsSchema = z
  .object(Object.fromEntries(CONFIG_MODES.map((mode) => [mode, RoleModelMapSchema.optional()])))
  .strict()

/** Optionally routes any role per dispatch tier; unconfigured tiers fall back to the role scalar / single-model default. */
const TierModelsSchema = z
  .object(Object.fromEntries(CONFIG_TIERS.map((tier) => [tier, RoleModelMapSchema.optional()])))
  .strict()

const ContextWatermarkSchema = z
  .object({
    enabled: z.boolean().default(true),
    warn_tokens: z.number().int().positive().default(250_000),
    hard_ceiling_tokens: z.number().int().positive().default(350_000),
  })
  .strict()
  .superRefine((watermark, ctx) => {
    if (watermark.warn_tokens >= watermark.hard_ceiling_tokens) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["warn_tokens"],
        message: "warn_tokens must be less than hard_ceiling_tokens",
      })
    }
  })

export const JanusPluginConfigSchema = z
  .object({
  $schema: z.string().optional(),
  janus_agent: z.string().default("janus"),
  janus_model: z.string().optional(),
  janus_enabled: z.boolean().default(true),
  // Simple quick-answer entry.
  simple_agent: z.string().default("simple"),
  simple_model: z.string().optional(),
  simple_enabled: z.boolean().default(true),
  simple_workspace_dir: z.string().min(1).optional(),
  consultant_agent: z.string().default("consultant"),
  consultant_model: z.string().optional(),
  // Architect: the design-team entry that writes design.md.
  architect_agent: z.string().default("architect"),
  architect_model: z.string().optional(),
  architect_enabled: z.boolean().default(true),
  // R&D team: the tech-lead is the thin controller that plans milestones and
  // dispatches the code-engineer seats.
  tech_lead_agent: z.string().default("tech-lead"),
  tech_lead_model: z.string().optional(),
  tech_lead_enabled: z.boolean().default(true),
  code_engineer_junior_agent: z.string().default("code-engineer-junior"),
  code_engineer_junior_model: z.string().optional(),
  code_engineer_junior_enabled: z.boolean().default(true),
  code_engineer_senior_agent: z.string().default("code-engineer-senior"),
  code_engineer_senior_model: z.string().optional(),
  code_engineer_senior_enabled: z.boolean().default(true),
  // The solution-reviewer is the independent read-only gate for the design
  // pre-mortem and the plan / final-diff review.
  solution_reviewer_agent: z.string().default("solution-reviewer"),
  solution_reviewer_model: z.string().optional(),
  solution_reviewer_enabled: z.boolean().default(true),
  // Author: the documentation-team entry that writes the author brief.
  author_agent: z.string().default("author"),
  author_model: z.string().optional(),
  author_enabled: z.boolean().default(true),
  // Shared research floor plus the consultation team's specialists.
  common_explorer_agent: z.string().default("common-explorer"),
  common_explorer_model: z.string().optional(),
  common_explorer_enabled: z.boolean().default(true),
  consultant_analyst_agent: z.string().default("consultant-analyst"),
  consultant_analyst_model: z.string().optional(),
  consultant_analyst_enabled: z.boolean().default(true),
  consultant_critic_agent: z.string().default("consultant-critic"),
  consultant_critic_model: z.string().optional(),
  consultant_critic_enabled: z.boolean().default(true),
  consultant_auditor_agent: z.string().default("consultant-auditor"),
  consultant_auditor_model: z.string().optional(),
  consultant_auditor_enabled: z.boolean().default(true),
  // code-reviewer seats: design pre-mortems and code/plan review.
  code_reviewer_junior_agent: z.string().default("code-reviewer-junior"),
  code_reviewer_junior_model: z.string().optional(),
  code_reviewer_junior_enabled: z.boolean().default(true),
  code_reviewer_senior_agent: z.string().default("code-reviewer-senior"),
  code_reviewer_senior_model: z.string().optional(),
  code_reviewer_senior_enabled: z.boolean().default(true),
  // author's scoped-write executor seats.
  author_writer_junior_agent: z.string().default("author-writer-junior"),
  author_writer_junior_model: z.string().optional(),
  author_writer_junior_enabled: z.boolean().default(true),
  author_writer_senior_agent: z.string().default("author-writer-senior"),
  author_writer_senior_model: z.string().optional(),
  author_writer_senior_enabled: z.boolean().default(true),
  // author's independent read-only document reviewer seats; separate from the
  // R&D code-reviewer so document review never depends on a design.md
  // baseline. A reviewer sharing the writer's model family is admitted with
  // a relayed non-blocking advisory.
  author_reviewer_junior_agent: z.string().default("author-reviewer-junior"),
  author_reviewer_junior_model: z.string().optional(),
  author_reviewer_junior_enabled: z.boolean().default(true),
  author_reviewer_senior_agent: z.string().default("author-reviewer-senior"),
  author_reviewer_senior_model: z.string().optional(),
  author_reviewer_senior_enabled: z.boolean().default(true),
  // Project-relative directories the bundled writer may write approved
  // document files into. `[]` disables writer file writes (read-only
  // fallback: the writer returns prose and the author publishes).
  writer_docs_roots: z.array(z.string().min(1)).default(["userdoc"]),
  writer_delegate_agent: z.string().optional(),
  writer_delegate_model: z.string().optional(),
  // Optional per-mode and per-tier model overrides. Precedence at dispatch:
  // mode_models[mode][role] > tier_models[tier][role] > <role>_model >
  // MODEL_DEFAULTS[role].
  mode_models: ModeModelsSchema.optional(),
  tier_models: TierModelsSchema.optional(),
  // Global model-adaptation prompt map, keyed by the provider-agnostic
  // normalized model key (see normalizeModelKey: provider prefix stripped,
  // lowercased, alphanumerics only). An explicit "" disables that model's
  // block; the plugin otherwise falls back to its shipped
  // assets/model-prompts library.
  model_prompts: z.record(z.string()).optional(),
  // Per-client prompt-block aliases: normalized model key -> prompt key. This
  // affects which `assets/model-prompts` block drives a model, never its vendor
  // family (the review guards keep reading the adapter vendor map).
  model_aliases: z.record(z.string()).optional(),
  // Step budget for the two dispatched executor/writer leaves — code-engineer and
  // author-writer. A runaway backstop: a session that exhausts it stops and
  // reports up instead of spinning forever; tune via /janus-config.
  subagent_steps: z.number().int().positive().default(200),
  team_caps: z
    .object({
      round_cap: z.number().int().positive(),
      explorer_cap: z.number().int().positive(),
      critic_search_cap: z.number().int().positive(),
    })
    .optional(),
  tier_role_caps: z
    .object({
      fast: roleCapsSchema,
      standard: roleCapsSchema,
      deep: roleCapsSchema,
    })
    .optional(),
  // Caller-context watermark: a soft warn threshold that decorates dispatch
  // returns with a checkpoint marker, and a code-engineer hard ceiling that
  // rejects further coding dispatch. Omitting the block preserves the shipped
  // 250k / 350k thresholds.
  context_watermark: ContextWatermarkSchema.optional(),
  cost_guard_provider_usd: z.number().positive().optional(),
  install_skill: z.boolean().default(true),
  install_commands: z.boolean().default(true),
  memory_enabled: z.boolean().default(true),
  embedding: z
    .object({
      base_url: z.string(),
      api_key_env: z.string(),
      model: z.string(),
      dimensions: z.number(),
    })
    .optional(),
  })
  .strict()

export type JanusPluginConfig = z.infer<typeof JanusPluginConfigSchema>

// Shipped defaults, tuned for an OpenCode Go Plus subscription plus the small
// Zen pay-per-use spend the review/audit seats need.
//
// Pool economics: `deepseek-v4.1-flash`, `glm-5.3`, `glm-5.3-flash`,
// `gemini-4-argon`, `kimi-k3.1-pro`, and `grok-4.7` all route through
// `opencode-go`, so a Go Plus allowance absorbs their usage at a separate
// per-model monthly cap; `claude-sonnet-5-6` is Zen pay-per-use and stays on
// the low-frequency judgment seats. Concentrating the high-volume roles on the
// large `deepseek-v4.1-flash` / `glm-5.3-flash` caps keeps the small
// `gemini-4-argon` and `kimi-k3.1-pro` caps free for the seats that need them.
//
// Judgment/audit stays cross-family so a challenger never shares a family with
// the role it audits: consultant and architect/author are Google
// `gemini-4-argon` (AA index 53, lowest AA-Omniscience hallucination rate,
// 1M context, TB4.0 57.6% Vals); consultant-analyst is Moonshot
// `kimi-k3.1-pro` (AA-LCR 86.3%, GDPval-AA 1846, TB4.0 63.6% Vals);
// consultant-critic, author-writer-senior, and solution-reviewer are
// Anthropic `claude-sonnet-5-6` (Vals Index 68.28 at high, TB4.1 62.63% Vals /
// 67.9% vendor, clean prose); code-reviewer-senior — the per-milestone patch
// reviewer — is Moonshot `kimi-k3.1-pro` on the Go Plus pool;
// consultant-auditor is xAI `grok-4.7` (AA-Briefcase
// 1657, AA-Omniscience hallucination 29% — the fourth family). The
// documentation team closes a three-family loop: Google editor-in-chief
// (`author`), Anthropic senior writer (`author-writer-senior`), Moonshot
// senior reviewer (`author-reviewer-senior`, `kimi-k3.1-pro` long-context
// close reading); the junior writer stays in the Anthropic family on Go Plus
// `claude-haiku-5-5`, so a micro-fix reads in the same voice as the surrounding
// prose, and the junior reviewer runs the cheap 1M-context
// `deepseek-v4.1-flash` — still a different family from the writer at both seats.
//
// Coding: `tech-lead` and the senior seat share `glm-5.3` (TB4.0 38.9% Vals).
// `code-engineer-junior` runs `glm-5.3-flash` (TB4.0 37.4% Vals at $1.22 per
// run), the strongest small junior/mid lane, with `code-reviewer-junior` on
// `opencode-go/claude-haiku-5-5`, both in the Go Plus pool; `code-engineer-senior`
// runs `deepseek-v4.1-flash` and `code-reviewer-senior` runs `kimi-k3.1-pro`.
// `solution-reviewer` is the one gate seat on Zen pay-per-use
// `claude-sonnet-5-6`, called only for the design pre-mortem
// and the plan / final-diff review gates. Entry/retrieval: `janus` is
// `glm-5.3-flash` (latency and tool-call stability at a flat $0.15/$0.50) and
// `simple`/`common-explorer` are `deepseek-v4.1-flash` (1M context, largest Go
// Plus cap). Every role resolves to one model (1 role = 1 model). An
// explicitly configured `consultant_model` still feeds architect and author
// (see resolveUserScalarRoleModel), and a user `<role>_model` always wins.
export const MODEL_DEFAULTS = {
  janus: "opencode-go/glm-5.3-flash",
  simple: "opencode-go/deepseek-v4.1-flash",
  consultant: "opencode-go/gemini-4-argon",
  architect: "opencode-go/gemini-4-argon",
  "tech-lead": "opencode-go/glm-5.3",
  "code-engineer-junior": "opencode-go/glm-5.3-flash",
  "code-engineer-senior": "opencode-go/deepseek-v4.1-flash",
  "solution-reviewer": "opencode/claude-sonnet-5-6",
  author: "opencode-go/gemini-4-argon",
  "common-explorer": "opencode-go/deepseek-v4.1-flash",
  "consultant-auditor": "opencode-go/grok-4.7",
  "consultant-analyst": "opencode-go/kimi-k3.1-pro",
  "consultant-critic": "opencode/claude-sonnet-5-6",
  "code-reviewer-junior": "opencode-go/claude-haiku-5-5",
  "code-reviewer-senior": "opencode-go/kimi-k3.1-pro",
  "author-writer-junior": "opencode-go/claude-haiku-5-5",
  "author-writer-senior": "opencode/claude-sonnet-5-6",
  "author-reviewer-junior": "opencode-go/deepseek-v4.1-flash",
  "author-reviewer-senior": "opencode-go/kimi-k3.1-pro",
} as const

export type ModelRole = keyof typeof MODEL_DEFAULTS
export type ConfigMode = (typeof CONFIG_MODES)[number]
export type ConfigTier = (typeof CONFIG_TIERS)[number]
export type RoleModelMap = Partial<Record<ModelRole, string>>

export interface RoleModelOptions {
  readonly mode?: ConfigMode
  readonly tier?: ConfigTier
  /** Shipped defaults to fall back to; the host adapter may supply its own catalogue. */
  readonly defaultModels?: Partial<Record<ModelRole, string>>
}

/**
 * The user's explicitly configured scalar model for a role, or undefined when
 * the user configured nothing. Architect and author also inherit an explicitly
 * configured consultant model.
 */
function resolveUserScalarRoleModel(
  config: JanusPluginConfig,
  role: ModelRole,
): string | undefined {
  switch (role) {
    case "janus":
      return config.janus_model
    case "simple":
      return config.simple_model
    case "consultant":
      return config.consultant_model
    case "architect":
      return config.architect_model ?? config.consultant_model
    case "code-engineer-junior":
      return config.code_engineer_junior_model
    case "code-engineer-senior":
      return config.code_engineer_senior_model
    case "tech-lead":
      return config.tech_lead_model
    case "solution-reviewer":
      return config.solution_reviewer_model
    case "author":
      return config.author_model ?? config.consultant_model
    case "common-explorer":
      return config.common_explorer_model
    case "consultant-auditor":
      return config.consultant_auditor_model
    case "consultant-analyst":
      return config.consultant_analyst_model
    case "consultant-critic":
      return config.consultant_critic_model
    case "code-reviewer-junior":
      return config.code_reviewer_junior_model
    case "code-reviewer-senior":
      return config.code_reviewer_senior_model
    case "author-writer-junior":
      return config.author_writer_junior_model
    case "author-writer-senior":
      return config.author_writer_senior_model
    case "author-reviewer-junior":
      return config.author_reviewer_junior_model
    case "author-reviewer-senior":
      return config.author_reviewer_senior_model
  }
}

/**
 * Resolve the model for a role with the configured precedence:
 * mode_models[mode][role] > tier_models[tier][role] > <role>_model >
 * MODEL_DEFAULTS[role].
 *
 * Every role resolves to a single default model (1 role = 1 model); `tier`
 * remains a model-routing override, never a shipped default layer.
 */
export function resolveRoleModel(
  config: JanusPluginConfig,
  role: ModelRole,
  options: RoleModelOptions = {},
): string {
  if (options.mode !== undefined) {
    const modeModel = config.mode_models?.[options.mode]?.[role]
    if (modeModel !== undefined) return modeModel
  }
  if (options.tier !== undefined) {
    const tierModel = config.tier_models?.[options.tier]?.[role]
    if (tierModel !== undefined) return tierModel
  }
  const userScalar = resolveUserScalarRoleModel(config, role)
  if (userScalar !== undefined) return userScalar
  return options.defaultModels?.[role] ?? MODEL_DEFAULTS[role]
}

export function resolveRoleModelChain(
  config: JanusPluginConfig,
  role: ModelRole,
  options: RoleModelOptions = {},
): string[] {
  return [resolveRoleModel(config, role, options)]
}

export interface TeamCapsConfig {
  round_cap: number
  explorer_cap: number
  critic_search_cap: number
}

export interface RoleCapsConfig {
  common_explorer: number
  consultant_analyst: number
  consultant_critic: number
  code_reviewer: number
  consultant_auditor: number
}

export interface TierRoleCapsConfig {
  fast: RoleCapsConfig
  standard: RoleCapsConfig
  deep: RoleCapsConfig
}

export interface ContextWatermarkConfig {
  enabled: boolean
  warn_tokens: number
  hard_ceiling_tokens: number
}

export const CONTEXT_WATERMARK_DEFAULTS: ContextWatermarkConfig = {
  enabled: true,
  warn_tokens: 250_000,
  hard_ceiling_tokens: 350_000,
}

export const TEAM_CAPS_DEFAULTS: TeamCapsConfig = {
  round_cap: 3,
  explorer_cap: 5,
  critic_search_cap: 5,
}

export const TIER_ROLE_CAPS_DEFAULTS: TierRoleCapsConfig = {
  fast: { common_explorer: 5, consultant_analyst: 0, consultant_critic: 0, code_reviewer: 0, consultant_auditor: 0 },
  standard: { common_explorer: 5, consultant_analyst: 1, consultant_critic: 1, code_reviewer: 1, consultant_auditor: 1 },
  deep: { common_explorer: 5, consultant_analyst: 3, consultant_critic: 2, code_reviewer: 2, consultant_auditor: 2 },
}

export const COST_GUARD_USD_DEFAULT = 10

export function resolveTeamCaps(config: JanusPluginConfig): TeamCapsConfig {
  const caps = config.team_caps
  return {
    round_cap: caps?.round_cap ?? TEAM_CAPS_DEFAULTS.round_cap,
    explorer_cap: caps?.explorer_cap ?? TEAM_CAPS_DEFAULTS.explorer_cap,
    critic_search_cap: caps?.critic_search_cap ?? TEAM_CAPS_DEFAULTS.critic_search_cap,
  }
}

export function resolveTierRoleCaps(config: JanusPluginConfig): TierRoleCapsConfig {
  const tiers = config.tier_role_caps
  return {
    fast: tiers?.fast ?? TIER_ROLE_CAPS_DEFAULTS.fast,
    standard: tiers?.standard ?? TIER_ROLE_CAPS_DEFAULTS.standard,
    deep: tiers?.deep ?? TIER_ROLE_CAPS_DEFAULTS.deep,
  }
}

/** Fill an omitted or partial `context_watermark` block with the shipped defaults. */
export function resolveContextWatermarkConfig(config: JanusPluginConfig): ContextWatermarkConfig {
  const watermark = config.context_watermark
  return {
    enabled: watermark?.enabled ?? CONTEXT_WATERMARK_DEFAULTS.enabled,
    warn_tokens: watermark?.warn_tokens ?? CONTEXT_WATERMARK_DEFAULTS.warn_tokens,
    hard_ceiling_tokens: watermark?.hard_ceiling_tokens ?? CONTEXT_WATERMARK_DEFAULTS.hard_ceiling_tokens,
  }
}

export function resolveCostGuardUsd(config: JanusPluginConfig): number {
  return config.cost_guard_provider_usd ?? COST_GUARD_USD_DEFAULT
}

/**
 * Normalize `writer_docs_roots` entries into clean project-relative paths.
 *
 * Per root: trim whitespace, strip leading `./`, strip trailing `/`. Reject
 * empty strings, absolute paths (POSIX or Windows-style), `~` shortcuts, any
 * `..` segment, and a root that normalizes to `.` or empty (the whole
 * project is never a writer root). Nested relative paths such as
 * `docs/guides` are allowed. Throws an Error naming the invalid root.
 */
export function normalizeWriterDocsRoots(roots: string[]): string[] {
  const normalized: string[] = []
  for (const root of roots) {
    let candidate = root.trim()
    if (candidate.length === 0) {
      throw new Error(`invalid writer_docs_roots root "${root}": an empty string is not a valid root`)
    }
    while (candidate.startsWith("./")) candidate = candidate.slice(2)
    candidate = candidate.replace(/\/+$/, "")
    if (candidate.startsWith("/") || candidate.startsWith("\\\\") || /^[a-zA-Z]:[\\/]/.test(candidate)) {
      throw new Error(
        `invalid writer_docs_roots root "${root}": absolute paths are not allowed; use a project-relative path`,
      )
    }
    if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
      throw new Error(
        `invalid writer_docs_roots root "${root}": "~" shortcuts are not allowed; use a project-relative path`,
      )
    }
    if (candidate === ".." || candidate.split(/[\\/]/).includes("..")) {
      throw new Error(
        `invalid writer_docs_roots root "${root}": ".." segments are not allowed; a root must stay inside the project`,
      )
    }
    if (candidate.length === 0 || candidate === ".") {
      throw new Error(
        `invalid writer_docs_roots root "${root}": the whole project is not a valid writer root`,
      )
    }
    normalized.push(candidate)
  }
  return normalized
}

/** The per-client config directory, derived only from the host's config env. */
function resolveClientConfigDir(env: NodeJS.ProcessEnv): string | undefined {
  const xdg = env.XDG_CONFIG_HOME
  if (xdg && xdg.length > 0) return join(xdg, "janus-agent")
  const home = env.HOME
  if (!home || home.length === 0) return undefined
  return join(home, ".config", "janus-agent")
}

/**
 * Resolve one client's config file path from environment variables.
 *
 * `clientId` is strictly required: every client owns an independent
 * `<clientId>.jsonc` file. Priority: `$JANUS_CONFIG` >
 * `$XDG_CONFIG_HOME/janus-agent/<clientId>.jsonc` >
 * `~/.config/janus-agent/<clientId>.jsonc`.
 *
 * Returns `undefined` when no path can be derived (no JANUS_CONFIG and no
 * HOME and no XDG_CONFIG_HOME).
 */
export function resolveClientConfigPath(
  env: NodeJS.ProcessEnv,
  clientId: string,
): string | undefined {
  if (env.JANUS_CONFIG && env.JANUS_CONFIG.length > 0) {
    return env.JANUS_CONFIG
  }
  const dir = resolveClientConfigDir(env)
  return dir === undefined ? undefined : join(dir, `${clientId}.jsonc`)
}

/** True only for a genuinely absent path; any other filesystem failure must fail loudly. */
export function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  )
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (e) {
    if (isMissingFileError(e)) return false
    throw e
  }
}

/**
 * Detect the legacy single-file layout that predates per-client configs.
 *
 * When the legacy `<configDir>/config.jsonc` exists while the client's
 * `<configDir>/<clientId>.jsonc` is absent (and `$JANUS_CONFIG` is unset), the
 * client would silently fall back to schema defaults — resetting privacy and
 * safety settings such as `memory_enabled`, `writer_docs_roots`, and
 * `embedding`. Return an actionable error naming both files instead. Both file
 * names come from the arguments, so the message carries no host literal.
 *
 * `$JANUS_CONFIG`, when set, overrides the single file and disables this check.
 */
export async function legacyConfigError(
  env: NodeJS.ProcessEnv,
  clientId: string,
): Promise<string | undefined> {
  if (env.JANUS_CONFIG && env.JANUS_CONFIG.length > 0) return undefined
  const dir = resolveClientConfigDir(env)
  if (dir === undefined) return undefined
  const clientPath = join(dir, `${clientId}.jsonc`)
  const legacyPath = join(dir, "config.jsonc")
  if (await pathExists(clientPath)) return undefined
  if (!(await pathExists(legacyPath))) return undefined
  return (
    `janus-agent config: the legacy config file ${legacyPath} exists but the per-client config ` +
    `${clientPath} for client "${clientId}" does not. Rename or move ${legacyPath} to ${clientPath} ` +
    `(or delete it) so per-client settings are not silently reset.`
  )
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `  at ${issue.path.join(".")}: ${issue.message}`)
    .join("\n")
}

/** Removed unsplit role prefixes and the seat keys that replace them. */
const LEGACY_ROLE_KEY_SUFFIXES = ["agent", "model", "enabled"] as const
const LEGACY_ROLE_PREFIXES = [
  "code_engineer",
  "code_reviewer",
  "author_writer",
  "author_reviewer",
] as const

/** The old unsplit role names accepted inside `mode_models` / `tier_models`. */
const LEGACY_ROUTING_ROLES = new Map<string, readonly [string, string]>([
  ["code-engineer", ["code-engineer-junior", "code-engineer-senior"]],
  ["code-reviewer", ["code-reviewer-junior", "code-reviewer-senior"]],
  ["author-writer", ["author-writer-junior", "author-writer-senior"]],
  ["author-reviewer", ["author-reviewer-junior", "author-reviewer-senior"]],
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Fail-closed migration check for removed config keys. Every visit runs before
 * `.strict()` so a user carrying the old unsplit role keys gets a targeted
 * replacement-key error instead of a generic "unrecognized key" — across
 * `loadPluginConfig`, `validateConfigText`, and the `/janus-config` editor.
 */
export function findLegacyConfigKeyErrors(raw: unknown): string[] {
  if (!isRecord(raw)) return []
  const errors: string[] = []
  for (const prefix of LEGACY_ROLE_PREFIXES) {
    const replacements = [`${prefix}_junior`, `${prefix}_senior`]
    for (const suffix of LEGACY_ROLE_KEY_SUFFIXES) {
      const legacyKey = `${prefix}_${suffix}`
      if (raw[legacyKey] === undefined) continue
      const replacementKeys = replacements.map((replacement) => `${replacement}_${suffix}`)
      errors.push(
        `"${legacyKey}" is no longer supported; replace it with "${replacementKeys[0]}" and/or "${replacementKeys[1]}"`,
      )
    }
  }
  for (const mapKey of ["mode_models", "tier_models"] as const) {
    const map = raw[mapKey]
    if (!isRecord(map)) continue
    for (const [outerKey, outerValue] of Object.entries(map)) {
      if (!isRecord(outerValue)) continue
      for (const role of Object.keys(outerValue)) {
        const replacements = LEGACY_ROUTING_ROLES.get(role)
        if (replacements === undefined) continue
        errors.push(
          `"${mapKey}.${outerKey}.${role}" is no longer supported; use "${mapKey}.${outerKey}.${replacements[0]}" and/or "${mapKey}.${outerKey}.${replacements[1]}"`,
        )
      }
    }
  }
  return errors
}

export type PluginConfigParseResult =
  | { readonly ok: true; readonly config: JanusPluginConfig }
  | { readonly ok: false; readonly errors: readonly string[] }

/**
 * The single owner of the config validation path: run the legacy-key migration
 * check before the strict schema parse. Both `loadPluginConfig` and the config
 * editor's `validateConfigText` delegate here so every validation surface
 * agrees.
 */
export function parsePluginConfig(
  raw: unknown,
  schema: z.ZodTypeAny = JanusPluginConfigSchema,
): PluginConfigParseResult {
  const legacyErrors = findLegacyConfigKeyErrors(raw)
  if (legacyErrors.length > 0) return { ok: false, errors: legacyErrors }
  const result = schema.safeParse(raw)
  if (!result.success) return { ok: false, errors: [formatZodError(result.error)] }
  return { ok: true, config: result.data }
}

export interface LoadPluginConfigOptions {
  /** The host client that owns the `<clientId>.jsonc` file. Strictly required. */
  readonly clientId: string
  /** Optional host-specific schema; defaults to `JanusPluginConfigSchema`. */
  readonly schema?: z.ZodTypeAny
}

/**
 * Load and validate one client's janus-agent plugin config.
 *
 * `clientId` is required: a legacy `config.jsonc` without a matching
 * `<clientId>.jsonc` fails closed with a message naming both files (so a
 * privacy/safety setting cannot silently revert to defaults). Otherwise a
 * missing config file is tolerated and yields the schema defaults. An invalid
 * config (unparseable JSON, a removed legacy key, or failed zod validation)
 * throws an `Error` with a message that names the config file path.
 */
export async function loadPluginConfig(
  env: NodeJS.ProcessEnv,
  options: LoadPluginConfigOptions,
): Promise<JanusPluginConfig> {
  const legacyError = await legacyConfigError(env, options.clientId)
  if (legacyError !== undefined) throw new Error(legacyError)

  const schema = options.schema ?? JanusPluginConfigSchema
  const configPath = resolveClientConfigPath(env, options.clientId)

  if (!configPath) {
    return schema.parse({})
  }

  let rawText: string
  try {
    rawText = await readFile(configPath, "utf8")
  } catch (e) {
    if (isMissingFileError(e)) return schema.parse({})
    const detail = e instanceof Error ? e.message : String(e)
    throw new Error(`janus-agent config: cannot read ${configPath}: ${detail}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonc(rawText))
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    throw new Error(`janus-agent config: invalid JSON in ${configPath}: ${detail}`)
  }

  const result = parsePluginConfig(parsed, schema)
  if (!result.ok) {
    throw new Error(`janus-agent config: invalid configuration in ${configPath}:\n${result.errors.join("\n")}`)
  }

  // Root-level semantic validation beyond the schema shape, so an invalid
  // writer root fails config load with a message that names the file.
  try {
    normalizeWriterDocsRoots(result.config.writer_docs_roots)
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    throw new Error(`janus-agent config: ${detail} (in ${configPath})`)
  }

  return result.config
}
