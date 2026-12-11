/**
 * The Grok Build model-pin SSOT: which model each role is configured to run,
 * how an exported agent file's `model:` pin is read back, and how a configured
 * pin is compared with the model a session actually served.
 *
 * This module is deliberately light: it imports only the host-neutral
 * resolver/schema helpers, the config types and the shipped model constants.
 * It never imports the exporter, prompt assembly, or any network/CLI probe, so
 * the hook runner can load it on the hot path.
 */
import {
  AGENT_ROLES,
  JanusPluginConfigSchema,
  normalizeModelKey,
  resolveRoleModel,
  roleFieldPrefix,
  type AgentRoleKey,
} from "@janus-agent/agent-runtime"

import type { GrokBuildConfig } from "./config.ts"
import { GROK_BUILD_MODEL_DEFAULTS } from "./model-catalog.ts"

/* ------------------------------------------------------------------------- *
 * Configured pins
 * ------------------------------------------------------------------------- */

function modelKeyOf(role: AgentRoleKey): string {
  return `${roleFieldPrefix(role)}_model`
}

/** The user's explicit non-empty `<role>_model` scalars; unset roles stay absent. */
function explicitModels(config: GrokBuildConfig): Record<string, string> {
  const out: Record<string, string> = {}
  for (const role of AGENT_ROLES) {
    const value = (config as Record<string, unknown>)[modelKeyOf(role)]
    if (typeof value === "string" && value.length > 0) out[modelKeyOf(role)] = value
  }
  return out
}

/** The host-neutral config fields shared with the Grok schema. */
export function sharedConfigFields(config: GrokBuildConfig): Record<string, unknown> {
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

/** The resolved model of a single role (see {@link resolveGrokRoleModels}). */
export function resolveGrokRoleModel(
  config: GrokBuildConfig,
  role: AgentRoleKey,
  defaultModels: Readonly<Record<AgentRoleKey, string>> = GROK_BUILD_MODEL_DEFAULTS,
): string {
  return resolveGrokRoleModels(config, defaultModels)[role]
}

/* ------------------------------------------------------------------------- *
 * Exported agent frontmatter
 * ------------------------------------------------------------------------- */

/**
 * The `model:` value of a markdown file's frontmatter (a block delimited by
 * `---` lines, LF or CRLF), trimmed, with one matching surrounding pair of
 * single or double quotes removed. Undefined without frontmatter or a model line.
 */
export function parseFrontmatterModel(text: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  if (frontmatter === undefined) return undefined
  const raw = /^model:[ \t]*(.+?)[ \t]*\r?$/m.exec(frontmatter)?.[1]?.trim()
  if (raw === undefined || raw.length === 0) return undefined
  if (raw.length >= 2) {
    const first = raw[0]
    if ((first === "'" || first === '"') && raw[raw.length - 1] === first) return raw.slice(1, -1)
  }
  return raw
}

/* ------------------------------------------------------------------------- *
 * Configured-vs-served comparison
 * ------------------------------------------------------------------------- */

/** The outcome of comparing a configured pin with a served model id. */
export type ModelPinMatch =
  | { readonly matched: true }
  | { readonly matched: false; readonly reason: "base_mismatch" | "effort_mismatch" | "fast_mismatch" }

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const
type Effort = (typeof EFFORTS)[number]

/** The bracket keys that declare an effort. */
const BRACKET_EFFORT_KEYS: readonly string[] = ["effort", "reasoning_effort", "reasoning"]

const BRACKET_GROUP = /\[([^\]]*)\]/g

// Mirrors the allowlisted routing suffixes `normalizeModelKey` strips; they must
// go before the trailing slug qualifiers are read.
const ROUTING_SUFFIX = /:(free|beta|exacto|nitro|floor|online|thinking|extended)$/i
const SLUG_FAST = /-fast$/i
const SLUG_EFFORT = new RegExp(`-(${EFFORTS.join("|")})$`, "i")
const SLUG_THINKING = /-thinking$/i

interface ParsedModel {
  readonly baseKey: string
  readonly effort: Effort | undefined
  readonly fast: boolean | undefined
}

function parseModel(raw: string): ParsedModel {
  let bracketEffort: Effort | undefined
  let bracketFast: boolean | undefined
  for (const group of raw.matchAll(BRACKET_GROUP)) {
    for (const part of (group[1] ?? "").split(",")) {
      const eq = part.indexOf("=")
      if (eq < 0) continue
      const key = part.slice(0, eq).trim().toLowerCase()
      const value = part.slice(eq + 1).trim().toLowerCase()
      if (BRACKET_EFFORT_KEYS.includes(key) && (EFFORTS as readonly string[]).includes(value)) bracketEffort = value as Effort
      else if (key === "fast" && (value === "true" || value === "false")) bracketFast = value === "true"
    }
  }

  let slug = raw.replace(BRACKET_GROUP, "").trim()
  slug = slug.slice(slug.lastIndexOf("/") + 1)
  for (;;) {
    const stripped = slug.replace(ROUTING_SUFFIX, "")
    if (stripped === slug) break
    slug = stripped
  }

  let slugFast = false
  if (SLUG_FAST.test(slug)) {
    slugFast = true
    slug = slug.replace(SLUG_FAST, "")
  }
  let slugEffort: Effort | undefined
  const effortMatch = SLUG_EFFORT.exec(slug)
  if (effortMatch !== null) {
    slugEffort = (effortMatch[1] as string).toLowerCase() as Effort
    slug = slug.replace(SLUG_EFFORT, "")
  }
  slug = slug.replace(SLUG_THINKING, "")

  return {
    baseKey: normalizeModelKey(slug),
    effort: slugEffort ?? bracketEffort,
    fast: slugFast ? true : bracketFast,
  }
}

/**
 * Whether a serving model satisfies a configured pin. The base model must be
 * equal after stripping provider prefix, routing suffixes, bracket constraints
 * and trailing `-fast` / effort / `-thinking` slug qualifiers (model-tier
 * tokens such as `-flash` or `-neon` stay part of the base). A declared
 * effort, written as a slug qualifier or a bracket key `effort`,
 * `reasoning_effort`, or `reasoning`, must be served exactly; `fast` is compared with an absent value
 * meaning false on both sides. `model_aliases` are never consulted.
 */
export function matchConfiguredModel(expected: string, actual: string): ModelPinMatch {
  const want = parseModel(expected)
  const got = parseModel(actual)
  if (want.baseKey.length === 0 || got.baseKey.length === 0 || want.baseKey !== got.baseKey) {
    return { matched: false, reason: "base_mismatch" }
  }
  if (want.effort !== undefined && got.effort !== want.effort) {
    return { matched: false, reason: "effort_mismatch" }
  }
  if ((got.fast ?? false) !== (want.fast ?? false)) {
    return { matched: false, reason: "fast_mismatch" }
  }
  return { matched: true }
}

/* ------------------------------------------------------------------------- *
 * Advisory text
 * ------------------------------------------------------------------------- */

/** Input of {@link formatModelPinAdvisory}. */
export interface ModelPinAdvisoryInput {
  /** The role (or exported agent name) whose pin was checked. */
  readonly role: string
  /** The configured model the role is pinned to. */
  readonly expected: string
  /** The model id(s) the session actually served; empty when none was observed. */
  readonly actual: readonly string[]
  /** Why the comparison failed. */
  readonly reason: Extract<ModelPinMatch, { matched: false }>["reason"]
  /** Optional extra context, for example that a preToolUse(Task) record was missing. */
  readonly note?: string
}

/** The inner message of a `[model-pin-advisory: <msg>]` line (no brackets). */
export function formatModelPinAdvisory(input: ModelPinAdvisoryInput): string {
  const served = input.actual.length > 0 ? input.actual.join(", ") : "(none observed)"
  const base = `${input.role} is configured for ${input.expected} but served ${served} (${input.reason})`
  return input.note !== undefined && input.note.length > 0 ? `${base}; ${input.note}` : base
}

/** The full `[model-pin-advisory: ...]` line. */
export function formatModelPinAdvisoryLine(input: ModelPinAdvisoryInput): string {
  return `[model-pin-advisory: ${formatModelPinAdvisory(input)}]`
}
