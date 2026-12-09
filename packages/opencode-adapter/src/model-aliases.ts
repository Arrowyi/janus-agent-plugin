/**
 * OpenCode's model identity surface.
 *
 * Two facts about a model id stay decoupled (see `model-identity.ts` in the
 * runtime): the `promptKey` selects the `assets/model-prompts/<key>.md` block
 * and may be borrowed through the user's `model_aliases`; the vendor `family`
 * drives cross-family review guards and comes from the vendor prefix table
 * only — an alias can never reclassify it.
 *
 * This module binds the host-neutral resolver contract to OpenCode: prompt
 * aliases (`model_aliases` > adapter prompt aliases > `normalizeModelKey`)
 * plus the vendor family semantics the dispatch guards already use
 * (`resolveModelFamily`).
 */
import {
  createModelIdentityResolver,
  readConfigState,
  resolveModelFamily,
  type ModelIdentityResolver,
} from "@janus-agent/agent-runtime"

/**
 * Adapter-shipped prompt aliases: model key → prompt block key.
 *
 * Empty today: `normalizeModelKey` already maps every shipped model id onto
 * its `assets/model-prompts` block, and inventing aliases for model variants
 * that normalize elsewhere would misclassify them. Add an entry only when a
 * real OpenCode model id normalizes to a key that has no shipped block.
 */
export const OPENCODE_PROMPT_ALIASES: Readonly<Record<string, string>> = {}

function buildOpencodeResolver(
  userAliases: Readonly<Record<string, string>> | undefined,
): ModelIdentityResolver {
  const inner = createModelIdentityResolver({
    ...(userAliases !== undefined ? { userAliases } : {}),
    adapterPromptAliases: OPENCODE_PROMPT_ALIASES,
  })
  // Family comes from the OpenCode vendor table on the raw id; the alias
  // layers above affect `promptKey` only.
  const resolve = (rawModelId: string): ReturnType<ModelIdentityResolver> => ({
    ...inner(rawModelId),
    family: resolveModelFamily(rawModelId),
  })
  return Object.assign(resolve, { resolve })
}

/**
 * The shipped OpenCode resolver: no user aliases, prompt key = adapter prompt
 * aliases > `normalizeModelKey`, family = the OpenCode vendor table.
 */
export const OPENCODE_MODEL_IDENTITY_RESOLVER: ModelIdentityResolver =
  buildOpencodeResolver(undefined)

/**
 * Layer the user's `model_aliases` on top of the shipped resolver. An empty
 * or absent map reuses the shipped constant.
 */
export function createOpencodeModelIdentityResolver(
  userAliases: Readonly<Record<string, string>> | undefined,
): ModelIdentityResolver {
  if (userAliases === undefined || Object.keys(userAliases).length === 0) {
    return OPENCODE_MODEL_IDENTITY_RESOLVER
  }
  return buildOpencodeResolver(userAliases)
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return undefined
    out[key] = entry
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Build the resolver for one `janus_config` call: the user's `model_aliases`
 * are read from the per-client config so a borrow already in the file shows
 * up in prompt-key annotations. An unreadable, legacy-blocked, or missing
 * config falls back to the shipped resolver.
 */
export async function loadOpencodeModelIdentityResolver(
  env: NodeJS.ProcessEnv,
  clientId: string,
): Promise<ModelIdentityResolver> {
  try {
    const state = await readConfigState(env, { clientId })
    const aliases = stringRecord(state.raw?.model_aliases)
    if (aliases !== undefined) return createOpencodeModelIdentityResolver(aliases)
  } catch {
    // Unreadable config: the shipped resolver still applies.
  }
  return OPENCODE_MODEL_IDENTITY_RESOLVER
}
