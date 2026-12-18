import { readFile } from "node:fs/promises"

import { resolveAsset } from "./asset-paths.ts"
import {
  DISPATCH_PROTOCOLS,
  type DispatchProtocol,
  type DispatchRole,
  type DispatchStage,
} from "./dispatch-contract.ts"
import { normalizeModelKey } from "./model-identity.ts"
import type { JanusPluginConfig } from "./plugin-config.ts"
import { resolveModelPrompt } from "./prompt-assembly.ts"
import { isCodeReviewerRole, type AgentRoleKey } from "./role-specs.ts"

export { DISPATCH_PROTOCOLS }
export type { DispatchProtocol }

const PROTOCOL_ASSETS: Readonly<Record<DispatchProtocol, string>> = {
  counter_evidence: "protocols/counter_evidence.md",
  hypothesis_matrix: "protocols/hypothesis_matrix.md",
  plan_robustness: "protocols/plan_robustness.md",
  design_premortem: "protocols/design_premortem.md",
  code_plan_review: "protocols/code_plan_review.md",
}

/** Protocol -> the review roles that carry the matching output contract. */
export const PROTOCOL_ROLES: Readonly<Record<DispatchProtocol, readonly DispatchRole[]>> = {
  counter_evidence: ["consultant-critic"],
  hypothesis_matrix: ["consultant-critic"],
  plan_robustness: ["consultant-critic"],
  design_premortem: ["solution-reviewer"],
  code_plan_review: ["solution-reviewer", "code-reviewer-junior", "code-reviewer-senior"],
}

/** Every legal `(role, protocol, stage)` dispatch tuple validated fail-closed at startup/export. */
export const LEGAL_PROTOCOL_TUPLES: ReadonlyArray<{
  readonly role: DispatchRole
  readonly protocol: DispatchProtocol
  readonly stage: DispatchStage | undefined
}> = [
  { role: "consultant-critic", protocol: "counter_evidence", stage: undefined },
  { role: "consultant-critic", protocol: "hypothesis_matrix", stage: undefined },
  { role: "consultant-critic", protocol: "plan_robustness", stage: undefined },
  { role: "solution-reviewer", protocol: "design_premortem", stage: undefined },
  { role: "solution-reviewer", protocol: "code_plan_review", stage: "plan" },
  { role: "solution-reviewer", protocol: "code_plan_review", stage: "final" },
  { role: "code-reviewer-junior", protocol: "code_plan_review", stage: undefined },
  { role: "code-reviewer-senior", protocol: "code_plan_review", stage: undefined },
]

/** Roles whose protocol cards are statically baked once into native-host prompts. */
export const BAKED_PROTOCOL_ROLES: readonly AgentRoleKey[] = [
  "code-reviewer-junior",
  "code-reviewer-senior",
  "solution-reviewer",
  "consultant-critic",
]

export class ProtocolCardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProtocolCardError"
  }
}

export interface LoadProtocolCardOptions {
  readonly role?: DispatchRole
  readonly stage?: DispatchStage
}

const CODE_PLAN_REVIEW_SECTIONS = ["common", "plan", "milestone", "final"] as const
type CodePlanReviewSection = (typeof CODE_PLAN_REVIEW_SECTIONS)[number]
const SECTION_MARKER_LINE = /^<!--\s*section:([a-z0-9_-]+)\s*-->$/

type ProtocolAssetReader = (asset: string) => Promise<string>

const defaultAssetReader: ProtocolAssetReader = (asset) => readFile(resolveAsset(asset), "utf8")

/**
 * Parse `assets/protocols/code_plan_review.md` into its four required sections
 * (`common`, `plan`, `milestone`, `final`). Fails closed with `ProtocolCardError`
 * on missing, empty, duplicate, or unknown section markers, or stray preamble text.
 */
export function parseCodePlanReviewSections(
  raw: string,
  asset: string = PROTOCOL_ASSETS.code_plan_review,
): Record<CodePlanReviewSection, string> {
  const lines = raw.split(/\r?\n/)
  const buckets = new Map<string, string[]>()
  let current: string | undefined

  for (const line of lines) {
    const match = SECTION_MARKER_LINE.exec(line.trim())
    if (match !== null) {
      const name = match[1]!
      if (!(CODE_PLAN_REVIEW_SECTIONS as readonly string[]).includes(name)) {
        throw new ProtocolCardError(`protocol card code_plan_review has unknown section marker "${name}" in ${asset}`)
      }
      if (buckets.has(name)) {
        throw new ProtocolCardError(`protocol card code_plan_review has duplicate section marker "${name}" in ${asset}`)
      }
      current = name
      buckets.set(name, [])
      continue
    }
    if (current === undefined) {
      if (line.trim().length > 0) {
        throw new ProtocolCardError(`protocol card code_plan_review has content before first section marker in ${asset}`)
      }
      continue
    }
    buckets.get(current)!.push(line)
  }

  const sections = {} as Record<CodePlanReviewSection, string>
  for (const name of CODE_PLAN_REVIEW_SECTIONS) {
    const body = buckets.get(name)?.join("\n").trim() ?? ""
    if (body.length === 0) {
      throw new ProtocolCardError(`protocol card code_plan_review is missing or empty section "${name}" in ${asset}`)
    }
    sections[name] = body
  }
  return sections
}

async function readRawProtocolAsset(
  protocol: DispatchProtocol,
  readAsset: ProtocolAssetReader,
): Promise<string> {
  const asset = PROTOCOL_ASSETS[protocol]
  let text: string
  try {
    text = (await readAsset(asset)).trim()
  } catch {
    throw new ProtocolCardError(`protocol card ${protocol} is missing at ${asset}`)
  }
  if (text.length === 0) throw new ProtocolCardError(`protocol card ${protocol} is empty at ${asset}`)
  return text
}

async function loadProtocolCardFrom(
  protocol: DispatchProtocol,
  options: LoadProtocolCardOptions | undefined,
  readAsset: ProtocolAssetReader,
): Promise<string> {
  const raw = await readRawProtocolAsset(protocol, readAsset)
  if (protocol !== "code_plan_review") return raw

  const sections = parseCodePlanReviewSections(raw, PROTOCOL_ASSETS.code_plan_review)
  if (options?.stage === "plan") return `${sections.common}\n\n${sections.plan}`
  if (options?.stage === "final") return `${sections.common}\n\n${sections.final}`
  if (options?.stage === undefined && options?.role !== undefined && isCodeReviewerRole(options.role)) {
    return `${sections.common}\n\n${sections.milestone}`
  }
  return [sections.common, sections.plan, sections.milestone, sections.final].join("\n\n")
}

/**
 * Load a methodology card from the shipped protocol assets. A missing or empty
 * card (or missing/empty `code_plan_review` section slice) is a deployment
 * error: the dispatch boundary must not silently send a protocol-shaped request
 * without its instructions.
 *
 * For `code_plan_review`, optional `{ role, stage }` selects the active slice:
 * - `stage: "plan"` -> `common + plan`
 * - `stage: "final"` -> `common + final`
 * - `stage: undefined` with `code-reviewer-*` -> `common + milestone`
 * - omitted options -> full card with section markers stripped cleanly.
 */
export async function loadProtocolCard(
  protocol: DispatchProtocol,
  options?: LoadProtocolCardOptions,
): Promise<string> {
  return loadProtocolCardFrom(protocol, options, defaultAssetReader)
}

async function loadBakedProtocolCardsForRoleFrom(
  role: AgentRoleKey,
  readAsset: ProtocolAssetReader,
): Promise<string> {
  if (role === "code-reviewer-junior" || role === "code-reviewer-senior") {
    return loadProtocolCardFrom("code_plan_review", { role }, readAsset)
  }
  if (role === "solution-reviewer") {
    const premortem = await loadProtocolCardFrom("design_premortem", undefined, readAsset)
    const raw = await readRawProtocolAsset("code_plan_review", readAsset)
    const sections = parseCodePlanReviewSections(raw, PROTOCOL_ASSETS.code_plan_review)
    const codePlanReview = [sections.common, sections.plan, sections.final].join("\n\n")
    return `${premortem}\n\n${codePlanReview}`
  }
  if (role === "consultant-critic") {
    const cards = await Promise.all([
      loadProtocolCardFrom("counter_evidence", undefined, readAsset),
      loadProtocolCardFrom("hypothesis_matrix", undefined, readAsset),
      loadProtocolCardFrom("plan_robustness", undefined, readAsset),
    ])
    return cards.join("\n\n")
  }
  return ""
}

/**
 * Load the statically baked protocol card block for a role on a native host
 * (each applicable card baked ONCE, with zero duplicate `common` sections):
 * - `code-reviewer-junior` / `code-reviewer-senior`: `code_plan_review` (`common + milestone`)
 * - `solution-reviewer`: `design_premortem` + `code_plan_review` (`common + plan + final`)
 * - `consultant-critic`: `counter_evidence` + `hypothesis_matrix` + `plan_robustness`
 * - all other roles: `""`
 */
export async function loadBakedProtocolCardsForRole(role: AgentRoleKey): Promise<string> {
  return loadBakedProtocolCardsForRoleFrom(role, defaultAssetReader)
}

/**
 * Validate every legal `(role, protocol, stage)` dispatch tuple and every
 * native-baked protocol role fail-closed at startup/export. Throws
 * `ProtocolCardError` if any card or slice is missing, malformed, or empty.
 */
export async function validateProtocolAssets(
  readAsset: ProtocolAssetReader = defaultAssetReader,
): Promise<void> {
  for (const tuple of LEGAL_PROTOCOL_TUPLES) {
    const card = await loadProtocolCardFrom(
      tuple.protocol,
      { role: tuple.role, ...(tuple.stage === undefined ? {} : { stage: tuple.stage }) },
      readAsset,
    )
    if (card.trim().length === 0) {
      throw new ProtocolCardError(
        `protocol card ${tuple.protocol} resolved empty for (${tuple.role}, ${tuple.stage ?? "none"})`,
      )
    }
  }
  for (const role of BAKED_PROTOCOL_ROLES) {
    const baked = await loadBakedProtocolCardsForRoleFrom(role, readAsset)
    if (baked.trim().length === 0) {
      throw new ProtocolCardError(`baked protocol cards resolved empty for role ${role}`)
    }
  }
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
  /** Optional target role used to slice role-implied protocol cards. */
  readonly role?: DispatchRole
  /** Optional stage used to slice staged protocol cards. */
  readonly stage?: DispatchStage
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
  const card =
    input.protocol === undefined
      ? ""
      : await loadProtocolCard(input.protocol, {
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.stage === undefined ? {} : { stage: input.stage }),
        })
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
