import { readFile } from "node:fs/promises"

import { resolveAsset } from "./asset-paths.ts"
import { DISPATCH_PROTOCOLS, type DispatchProtocol, type DispatchRole } from "./dispatch-contract.ts"
import type { JanusPluginConfig } from "./plugin-config.ts"
import { normalizeModelKey, resolveModelPrompt } from "./prompt-assembly.ts"

export { DISPATCH_PROTOCOLS }
export type { DispatchProtocol }

const PROTOCOL_ASSETS: Readonly<Record<DispatchProtocol, string>> = {
  counter_evidence: "protocols/counter_evidence.md",
  hypothesis_matrix: "protocols/hypothesis_matrix.md",
  plan_robustness: "protocols/plan_robustness.md",
  design_premortem: "protocols/design_premortem.md",
  code_plan_review: "protocols/code_plan_review.md",
}

/**
 * Protocol → the review roles that carry the matching output contract.
 * solution-reviewer's assets and registration land in a later milestone;
 * until then these table entries exist only at the contract layer (real
 * dispatch capability is guaranteed by the registration milestone).
 */
export const PROTOCOL_ROLES: Readonly<Record<DispatchProtocol, readonly DispatchRole[]>> = {
  counter_evidence: ["consultant-critic"],
  hypothesis_matrix: ["consultant-critic"],
  plan_robustness: ["consultant-critic"],
  design_premortem: ["solution-reviewer"],
  code_plan_review: ["solution-reviewer", "code-reviewer-junior", "code-reviewer-senior"],
}

export class ProtocolCardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProtocolCardError"
  }
}

/**
 * Load a methodology card from the shipped protocol assets. A missing or empty
 * card is a deployment error: the dispatch boundary must not silently send a
 * protocol-shaped request without its instructions.
 */
export async function loadProtocolCard(protocol: DispatchProtocol): Promise<string> {
  const asset = PROTOCOL_ASSETS[protocol]
  let text: string
  try {
    text = (await readFile(resolveAsset(asset), "utf8")).trim()
  } catch {
    throw new ProtocolCardError(`protocol card ${protocol} is missing at ${asset}`)
  }
  if (text.length === 0) throw new ProtocolCardError(`protocol card ${protocol} is empty at ${asset}`)
  return text
}

/** The card is the first bytes of the turn-1 task message. */
export function prependProtocolCard(prompt: string, card: string): string {
  return card.length === 0 ? prompt : `${card}\n\n${prompt}`
}

export interface ComposeDispatchTurnPromptInput {
  /** The caller-provided turn-1 task text. */
  readonly prompt: string
  /** Optional methodology card to prepend, loaded from the shipped assets. */
  readonly protocol?: DispatchProtocol
  /** Config used to resolve the target model's `model_prompt` block when baking. */
  readonly pluginConfig?: JanusPluginConfig
  /** The model the dispatched turn will run on; required when baking. */
  readonly targetModelId?: string
  /**
   * Hookless-host fallback (design.md D5): prepend the resolved target model's
   * `model_prompt` block to the turn prompt. Hook-capable hosts keep the
   * dynamic-hook system-prompt injection and leave this `false`.
   */
  readonly bakeModelPromptIntoTurn?: boolean
}

/**
 * Compose the Turn-1 dispatch prompt: the optional methodology card around the
 * caller's prompt, and — for hookless hosts that cannot inject a system block
 * per turn — the target model's resolved `model_prompt` block.
 *
 * Composition order is explicit: `model block -> protocol card -> prompt`, so
 * the model-adaptation block is the outermost layer and the protocol card stays
 * immediately above the caller's task text. With `bakeModelPromptIntoTurn`
 * false (the default) the result is exactly the protocol-card composition.
 *
 * Baking is a deployment contract, not a silent no-op: requesting it without a
 * usable `targetModelId` (or without `pluginConfig`) fails loud. A target model
 * with no shipped/overridden block contributes nothing, which is legitimate.
 */
export async function composeDispatchTurnPrompt(
  input: ComposeDispatchTurnPromptInput,
): Promise<string> {
  const card = input.protocol === undefined ? "" : await loadProtocolCard(input.protocol)
  const withProtocol = prependProtocolCard(input.prompt, card)
  if (input.bakeModelPromptIntoTurn !== true) return withProtocol

  if (input.targetModelId === undefined || normalizeModelKey(input.targetModelId).length === 0) {
    throw new TypeError(
      "composeDispatchTurnPrompt: bakeModelPromptIntoTurn requires a non-empty targetModelId",
    )
  }
  if (input.pluginConfig === undefined) {
    throw new TypeError(
      "composeDispatchTurnPrompt: bakeModelPromptIntoTurn requires pluginConfig to resolve the model prompt",
    )
  }

  const modelBlock = (await resolveModelPrompt(input.pluginConfig, input.targetModelId)).trim()
  return modelBlock.length === 0 ? withProtocol : `${modelBlock}\n\n${withProtocol}`
}
