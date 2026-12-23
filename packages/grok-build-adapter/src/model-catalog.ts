/**
 * The Grok Build native model catalog and the 19 shipped role defaults.
 *
 * HONEST EVIDENCE TAGS: a catalog entry is `verified-observed` only when its id
 * is on the design record's AF5 list (official `docs.grok.com/build` catalog)
 * or on its official docs.grok.com model page. `claude-opus-5-6` and
 * `claude-sonnet-5-6` were verified 2026-12-23 at
 * `docs.grok.com/build/agents-window/models/claude-{opus,sonnet}-5-6` and
 * `docs.grok.com/llms.txt`. No `inferred` entries are shipped today, and an id
 * without that evidence is never added from memory. DeepSeek and Kimi have NO
 * published Grok Model IDs (AF5), so neither ships a catalog entry or a role
 * default. Kimi is still a known vendor family in the family map; a configured
 * `deepseek-*` (or any other unmapped) id resolves to `family: undefined`
 * under the strict resolver, which is no family claim and never blocks a
 * review guard.
 *
 * The 19 role defaults use ONLY verified ids that already have a shipped
 * `assets/model-prompts/<key>.md` block (the prompt key is
 * `normalizeModelKey(id)`, e.g. `claude-haiku-5-5` → `claudehaiku55`), with
 * strict cross-family separation across the review-coupled seats — enforced
 * by `checkGrokBuildModelDefaults()` at export time and by the tests.
 */
import {
  AGENT_ROLES,
  createModelIdentityResolver,
  normalizeModelKey,
  type AgentRoleKey,
  type ModelIdentityResolver,
} from "@janus-agent/agent-runtime"

/** How confidently a catalog id is known to exist in the Grok Build catalog. */
export type GrokModelEvidence = "verified-observed" | "inferred"

export interface GrokBuildModelCatalogEntry {
  /** The bare native Grok Build model id. */
  readonly id: string
  /** The model vendor, used to group the catalog. */
  readonly vendor: string
  /**
   * `verified-observed` = on the design-AF5 list or on its official
   * docs.grok.com model page; `inferred` = plausible but unconfirmed.
   */
  readonly evidence: GrokModelEvidence
  /** The normalized `assets/model-prompts` block key (`normalizeModelKey(id)`). */
  readonly promptKey: string
  /** Whether the repo ships an `assets/model-prompts/<promptKey>.md` block. */
  readonly promptBlockShipped: boolean
}

const entry = (
  id: string,
  vendor: string,
  evidence: GrokModelEvidence,
  promptBlockShipped: boolean,
): GrokBuildModelCatalogEntry => ({ id, vendor, evidence, promptKey: normalizeModelKey(id), promptBlockShipped })

/**
 * The vendor-grouped Grok Build catalog. Every entry carries its evidence tag;
 * ids are NOT hand-copied from memory — each verified id is on the design AF5
 * list or on its official docs.grok.com model page.
 *
 * `gpt-6.2-sol` and `composer-2.5` are verified catalog ids but have NO shipped
 * `assets/model-prompts` block, so they may never back a shipped role default.
 */
export const GROK_BUILD_MODEL_CATALOG: readonly GrokBuildModelCatalogEntry[] = [
  // Anthropic
  entry("claude-haiku-5-5", "anthropic", "verified-observed", true),
  entry("claude-sonnet-5-5", "anthropic", "verified-observed", true),
  entry("claude-sonnet-5-6", "anthropic", "verified-observed", true),
  entry("claude-opus-5-6", "anthropic", "verified-observed", true),
  // Google
  entry("gemini-3.8-flash", "google", "verified-observed", true),
  entry("gemini-4-argon", "google", "verified-observed", true),
  entry("gemini-4-neon", "google", "verified-observed", true),
  // Zhipu
  entry("glm-5.3", "zhipu", "verified-observed", true),
  entry("glm-5.3-flash", "zhipu", "verified-observed", true),
  // xAI
  entry("grok-4.7", "xai", "verified-observed", true),
  // OpenAI
  entry("gpt-6.2-sol", "openai", "verified-observed", false),
  // Cursor
  entry("composer-2.5", "cursor", "verified-observed", false),
]

/**
 * Strict native vendor map: normalized model-key prefix → family. An id
 * outside this map has no family under `strictFamily`, so the review guards
 * make no same-family claim about it.
 */
export const GROK_BUILD_ADAPTER_FAMILY_MAP: Readonly<Record<string, string>> = {
  claude: "claude",
  gemini: "gemini",
  glm: "glm",
  grok: "grok",
  gpt: "gpt",
  composer: "composer",
  kimi: "kimi",
}

/**
 * The shipped Grok Build defaults (1 role = 1 model). Every id is a verified
 * catalog entry with a shipped prompt block; `checkGrokBuildModelDefaults()`
 * re-proves both invariants.
 */
export const GROK_BUILD_MODEL_DEFAULTS: Record<AgentRoleKey, string> = {
  janus: "glm-5.3-flash",
  "code-engineer-junior": "glm-5.3-flash",
  "tech-lead": "glm-5.3",
  "code-engineer-senior": "glm-5.3",
  simple: "gemini-3.8-flash",
  "common-explorer": "gemini-3.8-flash",
  "author-reviewer-junior": "gemini-3.8-flash",
  consultant: "gemini-4-argon",
  architect: "gemini-4-argon",
  author: "gemini-4-argon",
  "code-reviewer-senior": "gemini-4-neon",
  "author-reviewer-senior": "gemini-4-neon",
  "consultant-analyst": "grok-4.7",
  "consultant-auditor": "grok-4.7",
  "code-reviewer-junior": "claude-haiku-5-5",
  "author-writer-junior": "claude-haiku-5-5",
  "solution-reviewer": "claude-sonnet-5-6",
  "consultant-critic": "claude-sonnet-5-6",
  "author-writer-senior": "claude-sonnet-5-6",
}

/**
 * The seat pairs whose review relationship must not share a vendor family:
 * each executor seat against the reviewer that reads its output. A pair is
 * rejected only when both sides resolve to the same known family; a side with
 * no family (`undefined`) never blocks, and unpinned `auto` / `auto-smart` /
 * `inherit` ids are rejected by the separate per-role pin check.
 */
export const GROK_BUILD_REVIEW_COUPLED_ROLE_PAIRS: readonly (readonly [
  AgentRoleKey,
  AgentRoleKey,
])[] = [
  ["code-engineer-junior", "code-reviewer-junior"],
  ["code-engineer-senior", "code-reviewer-senior"],
  ["code-engineer-junior", "solution-reviewer"],
  ["code-engineer-senior", "solution-reviewer"],
  ["author-writer-junior", "author-reviewer-junior"],
  ["author-writer-senior", "author-reviewer-senior"],
]

/**
 * The shipped Grok Build identity resolver: strict native family map, prompt
 * key = `normalizeModelKey`. `auto` / `auto-smart` / `inherit` resolve to
 * `isPinned: false` (they name no concrete model); an id outside the family
 * map resolves to `family: undefined` (no family claim).
 */
export const GROK_BUILD_MODEL_IDENTITY_RESOLVER: ModelIdentityResolver =
  createModelIdentityResolver({
    adapterFamilyMap: GROK_BUILD_ADAPTER_FAMILY_MAP,
    strictFamily: true,
  })

/**
 * Layer the user's `model_aliases` on top of the shipped resolver. Aliases
 * affect `promptKey` only — the strict native family map still decides the
 * vendor family, so a borrowed prompt block can never reclassify a model.
 */
export function createGrokBuildModelIdentityResolver(
  userAliases: Readonly<Record<string, string>> | undefined,
): ModelIdentityResolver {
  if (userAliases === undefined || Object.keys(userAliases).length === 0) {
    return GROK_BUILD_MODEL_IDENTITY_RESOLVER
  }
  return createModelIdentityResolver({
    userAliases,
    adapterFamilyMap: GROK_BUILD_ADAPTER_FAMILY_MAP,
    strictFamily: true,
  })
}

/**
 * The export-time guardrail: every role has exactly one default, every default
 * is a verified catalog id with a shipped prompt block, and no review-coupled
 * pair shares a vendor family. Returns one human-readable error per violation;
 * an empty array means the defaults are exportable.
 */
export function checkGrokBuildModelDefaults(): readonly string[] {
  const errors: string[] = []
  const verifiedByPromptKey = new Map(
    GROK_BUILD_MODEL_CATALOG.filter((e) => e.evidence === "verified-observed").map((e) => [e.promptKey, e]),
  )

  for (const role of AGENT_ROLES) {
    if (!Object.hasOwn(GROK_BUILD_MODEL_DEFAULTS, role)) {
      errors.push(`role "${role}" has no GROK_BUILD_MODEL_DEFAULTS entry`)
    }
  }
  for (const [role, modelId] of Object.entries(GROK_BUILD_MODEL_DEFAULTS)) {
    const found = verifiedByPromptKey.get(normalizeModelKey(modelId))
    if (found === undefined) {
      errors.push(`${role}: default "${modelId}" is not a verified catalog id with a shipped prompt block`)
    } else if (!found.promptBlockShipped) {
      errors.push(`${role}: default "${modelId}" has no shipped assets/model-prompts block`)
    }
  }

  for (const [executor, reviewer] of GROK_BUILD_REVIEW_COUPLED_ROLE_PAIRS) {
    const executorModel = GROK_BUILD_MODEL_DEFAULTS[executor]
    const reviewerModel = GROK_BUILD_MODEL_DEFAULTS[reviewer]
    const executorFamily = GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve(executorModel).family
    const reviewerFamily = GROK_BUILD_MODEL_IDENTITY_RESOLVER.resolve(reviewerModel).family
    if (executorFamily !== undefined && executorFamily === reviewerFamily) {
      errors.push(
        `review-coupled pair ${executor}=${executorModel} / ${reviewer}=${reviewerModel} shares family "${executorFamily}"`,
      )
    }
  }

  return errors
}

/** Where a `grok models` probe answered from. */
export interface GrokModelsProbe {
  /** `live` = the installed `grok` CLI answered; `catalog` = built-in fallback. */
  readonly source: "live" | "catalog"
  readonly ids: readonly string[]
}

const MODEL_LIKE_ID = /^[a-z0-9][a-z0-9.:-]*$/i

/**
 * The built-in probe budget: a hung `grok` CLI must not block the caller.
 * `timeout` kills the process at the deadline; on Bun builds whose types do
 * not carry the option, drop this line and disclose the residual instead.
 */
const GROK_MODELS_PROBE_TIMEOUT_MS = 5_000

/**
 * Optional live probe: `grok models` prints plain-text ids when the CLI is
 * installed (design AF5). The plain-text shape is confirmed, but the exact
 * line format beyond bare ids is unverified — anything not matching a bare
 * model-like token is skipped. Any failure (CLI missing, non-zero exit,
 * timeout, no parsable ids) falls back to the built-in catalog. Never called
 * at module load; only on demand.
 */
export function probeGrokModels(): GrokModelsProbe {
  try {
    const proc = Bun.spawnSync(["grok", "models"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: GROK_MODELS_PROBE_TIMEOUT_MS,
    })
    if (proc.exitCode === 0) {
      const ids = (proc.stdout?.toString() ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 1 && MODEL_LIKE_ID.test(line))
      if (ids.length > 0) return { source: "live", ids }
    }
  } catch {
    // CLI missing or unusable: fall back below.
  }
  return { source: "catalog", ids: GROK_BUILD_MODEL_CATALOG.map((e) => e.id) }
}
