/**
 * Host-neutral model identity.
 *
 * Two facts about a model id must never be conflated:
 *
 * - `promptKey` selects the model-adaptation prompt block
 *   (`assets/model-prompts/<key>.md`). A user may borrow another model's block
 *   through `model_aliases`, and an adapter may ship its own prompt aliases.
 * - `family` drives cross-family review guards. It is derived from the model id
 *   through the adapter's vendor map only; an alias can never reclassify it.
 *
 * The resolver keeps that split explicit so a borrowed prompt block cannot
 * corrupt the review guards (`model_aliases` affects `promptKey` only).
 */

/** Provider-routing suffixes that carry no model-identity signal. */
const ROUTING_SUFFIXES = [
  "free",
  "beta",
  "exacto",
  "nitro",
  "floor",
  "online",
  "thinking",
  "extended",
] as const

/** Any `[...]` group (for example `[effort=high]`) is stripped before the provider split. */
const BRACKETED_GROUP = /\[[^\]]*\]/g

/** One allowlisted routing suffix anchored at the end, case-insensitive. */
const ROUTING_SUFFIX = new RegExp(`:(${ROUTING_SUFFIXES.join("|")})$`, "i")

/** Variants that name no concrete model; a dispatch must never pin one. */
const DEFAULT_UNPINNED_MODELS: ReadonlySet<string> = new Set(["auto", "auto-smart", "inherit"])

/**
 * Normalize a model id into a provider-agnostic prompt key.
 *
 * Order is normative: strip every square-bracketed group FIRST, then slice off
 * the provider prefix (everything up to and including the last `/`), then strip
 * ONLY the allowlisted routing suffixes (`:free`, `:beta`, `:exacto`,
 * `:nitro`, `:floor`, `:online`, `:thinking`, `:extended`, case-insensitive;
 * size tags such as `:8b` / `:70b` are preserved), then lowercase and keep only
 * ASCII letters and digits.
 */
export function normalizeModelKey(raw: string): string {
  let key = raw.replace(BRACKETED_GROUP, "")
  key = key.slice(key.lastIndexOf("/") + 1)
  for (;;) {
    const stripped = key.replace(ROUTING_SUFFIX, "")
    if (stripped === key) break
    key = stripped
  }
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** Where a resolved prompt key came from. */
export type PromptMatchSource = "user_alias" | "adapter_alias" | "normalized"

/** The fully resolved identity of one raw model id. */
export interface ModelIdentity {
  /** The raw model id exactly as supplied. */
  readonly raw: string
  /** The model-adaptation prompt block key. */
  readonly promptKey: string
  /**
   * The vendor family from the adapter map, or `undefined` when strict and
   * unmapped — no family claim, which the review guards never treat as a block.
   */
  readonly family: string | undefined
  /** False for auto/inherit-style variants that name no concrete model. */
  readonly isPinned: boolean
  /** Which layer produced `promptKey`. */
  readonly promptMatchSource: PromptMatchSource
}

export interface ModelIdentityResolverOptions {
  /** `model_aliases` from the user config: model key → prompt block key. */
  readonly userAliases?: Readonly<Record<string, string>>
  /** Adapter-shipped prompt aliases: model key → prompt block key. */
  readonly adapterPromptAliases?: Readonly<Record<string, string>>
  /** Adapter vendor map: normalized model-key prefix → family. */
  readonly adapterFamilyMap?: Readonly<Record<string, string>>
  /** Override the auto/inherit detection; receives the raw model id. */
  readonly isUnpinnedModel?: (rawModelId: string) => boolean
  /** Leave an unmapped id without a family (`undefined`) instead of using the normalized id as its own family. */
  readonly strictFamily?: boolean
}

export interface ModelIdentityResolver {
  /** Callable form: `resolver(modelId)` returns the identity. */
  (rawModelId: string): ModelIdentity
  /** Method form: `resolver.resolve(modelId)` returns the same identity. */
  resolve(rawModelId: string): ModelIdentity
}

interface FamilyEntry {
  readonly prefix: string
  readonly family: string
}

function compileFamilyMap(
  adapterFamilyMap: Readonly<Record<string, string>> | undefined,
): readonly FamilyEntry[] {
  if (adapterFamilyMap === undefined) return []
  return Object.entries(adapterFamilyMap).map(([prefix, family]) => ({
    prefix: normalizeModelKey(prefix),
    family,
  }))
}

/**
 * Look an alias up by the exact raw id first, then by its normalized key, so
 * both `"opencode-go/llama-3:70b"` and `"llama370b"` forms work. Only own
 * properties count: a plain `{}` must never resolve `constructor`/`__proto__`
 * through `Object.prototype`. A hit is normalized so an alias value may itself
 * be a full provider/model id.
 */
function lookupAlias(
  aliases: Readonly<Record<string, string>> | undefined,
  raw: string,
  normalized: string,
): string | undefined {
  if (aliases === undefined) return undefined
  const value = Object.hasOwn(aliases, raw)
    ? aliases[raw]
    : Object.hasOwn(aliases, normalized)
      ? aliases[normalized]
      : undefined
  if (value === undefined) return undefined
  return normalizeModelKey(value)
}

function resolveFamily(
  entries: readonly FamilyEntry[],
  normalized: string,
  strictFamily: boolean,
): string | undefined {
  for (const entry of entries) {
    if (normalized.startsWith(entry.prefix)) return entry.family
  }
  return strictFamily ? undefined : normalized
}

function isPinned(
  raw: string,
  isUnpinnedModel: ((rawModelId: string) => boolean) | undefined,
): boolean {
  if (isUnpinnedModel !== undefined) return !isUnpinnedModel(raw)
  const lowered = raw.trim().toLowerCase()
  return lowered.length > 0 && !DEFAULT_UNPINNED_MODELS.has(lowered)
}

/**
 * Build a resolver from the user's `model_aliases`, the adapter's prompt
 * aliases and vendor map. `promptKey` resolves `model_aliases` >
 * adapter prompt aliases > `normalizeModelKey`; `family` reads the vendor map
 * only.
 */
export function createModelIdentityResolver(
  options: ModelIdentityResolverOptions = {},
): ModelIdentityResolver {
  const familyEntries = compileFamilyMap(options.adapterFamilyMap)
  const strictFamily = options.strictFamily === true

  const resolve = (rawModelId: string): ModelIdentity => {
    const raw = rawModelId
    const normalized = normalizeModelKey(raw)

    const userAlias = lookupAlias(options.userAliases, raw, normalized)
    if (userAlias !== undefined) {
      return {
        raw,
        promptKey: userAlias,
        family: resolveFamily(familyEntries, normalized, strictFamily),
        isPinned: isPinned(raw, options.isUnpinnedModel),
        promptMatchSource: "user_alias",
      }
    }

    const adapterAlias = lookupAlias(options.adapterPromptAliases, raw, normalized)
    if (adapterAlias !== undefined) {
      return {
        raw,
        promptKey: adapterAlias,
        family: resolveFamily(familyEntries, normalized, strictFamily),
        isPinned: isPinned(raw, options.isUnpinnedModel),
        promptMatchSource: "adapter_alias",
      }
    }

    return {
      raw,
      promptKey: normalized,
      family: resolveFamily(familyEntries, normalized, strictFamily),
      isPinned: isPinned(raw, options.isUnpinnedModel),
      promptMatchSource: "normalized",
    }
  }

  return Object.assign(resolve, { resolve })
}
