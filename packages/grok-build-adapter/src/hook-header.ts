/**
 * The anchored line-1 `[janus-dispatch: ...]` contract for a native `Task`
 * launch (MS3 `assets/principles/dispatch-native.md`).
 *
 * The header is the sole source of a review dispatch's protocol, stage and
 * reviewed job ids. A missing header for a review seat, a wrong or duplicated
 * header, an unknown key, or a per-role illegal combination fails closed — the
 * native host has no other channel to declare them.
 *
 * Grammar: `[janus-dispatch: key=value key=value]` on line 1 only. Multiple
 * reviewed ids are comma-separated (`reviews_job_ids=a,b`).
 */
import {
  AUTHOR_REVIEWER_STAGES,
  DISPATCH_PROTOCOLS,
  DISPATCH_STAGES,
  PROTOCOL_ROLES,
  isAuthorReviewerRole,
  isCodeReviewerRole,
  type DispatchProtocol,
  type DispatchRole,
  type DispatchStage,
} from "@janus-agent/agent-runtime"

/** The dispatch contract a line-1 header declares. */
export interface ParsedDispatchHeader {
  readonly protocol?: DispatchProtocol
  readonly stage?: DispatchStage
  readonly reviewsJobIDs?: ReadonlyArray<string>
}

export type HeaderParseResult =
  | { readonly ok: true; readonly header: ParsedDispatchHeader }
  | { readonly ok: false; readonly reason: string }

/** The review seats whose header is mandatory (design C6 header grammar). */
export function isReviewSeat(role: DispatchRole): boolean {
  return isCodeReviewerRole(role) || role === "solution-reviewer" || isAuthorReviewerRole(role)
}

const HEADER_PREFIX = "[janus-dispatch:"

function firstLine(prompt: string): string {
  const index = prompt.indexOf("\n")
  return (index < 0 ? prompt : prompt.slice(0, index)).replace(/\r$/, "")
}

function protocolOf(value: string): DispatchProtocol | undefined {
  return (DISPATCH_PROTOCOLS as readonly string[]).includes(value) ? (value as DispatchProtocol) : undefined
}

function stageOf(value: string): DispatchStage | undefined {
  return (DISPATCH_STAGES as readonly string[]).includes(value) ? (value as DispatchStage) : undefined
}

interface RawHeader {
  protocol?: string
  stage?: string
  reviews?: string
}

/**
 * Parse a prompt's anchored dispatch header for one role.
 *
 * A non-review seat may omit the header entirely; when it carries one it is
 * still parsed and validated structurally (the dispatch guard then decides the
 * role/protocol legality). A review seat must carry exactly one legal header.
 */
export function parseDispatchHeader(prompt: string | undefined, role: DispatchRole): HeaderParseResult {
  const text = prompt ?? ""
  const lines = text.split("\n")
  const anchor = firstLine(text)

  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? "").trimStart().startsWith(HEADER_PREFIX)) {
      return { ok: false, reason: `duplicate dispatch header on line ${index + 1}; emit exactly one header on line 1` }
    }
  }

  const hasHeader = anchor.trimStart().startsWith(HEADER_PREFIX)
  if (!hasHeader) {
    if (isReviewSeat(role)) {
      return {
        ok: false,
        reason:
          `${role} requires an anchored line-1 dispatch header (see dispatch-native grammar: ` +
          `[janus-dispatch: protocol=... stage=... reviews_job_ids=...]); the header is the only channel for its review contract`,
      }
    }
    return { ok: true, header: {} }
  }

  const trimmed = anchor.trim()
  if (!trimmed.startsWith(HEADER_PREFIX) || !trimmed.endsWith("]")) {
    return { ok: false, reason: "malformed dispatch header: expected `[janus-dispatch: key=value ...]` on line 1" }
  }
  const inner = trimmed.slice(HEADER_PREFIX.length, -1).trim()

  const raw: RawHeader = {}
  if (inner.length > 0) {
    for (const token of inner.split(/\s+/)) {
      const equals = token.indexOf("=")
      if (equals <= 0 || equals === token.length - 1) {
        return { ok: false, reason: `malformed dispatch header token "${token}"; expected key=value` }
      }
      const key = token.slice(0, equals)
      const value = token.slice(equals + 1)
      if (key !== "protocol" && key !== "stage" && key !== "reviews_job_ids") {
        return { ok: false, reason: `unknown dispatch header key "${key}"` }
      }
      if (Object.hasOwn(raw, key)) {
        return { ok: false, reason: `duplicate dispatch header key "${key}"` }
      }
      if (key === "protocol") raw.protocol = value
      else if (key === "stage") raw.stage = value
      else raw.reviews = value
    }
  }

  const protocol = raw.protocol === undefined ? undefined : protocolOf(raw.protocol)
  if (raw.protocol !== undefined && protocol === undefined) {
    return { ok: false, reason: `dispatch header protocol "${raw.protocol}" is not one of: ${DISPATCH_PROTOCOLS.join(", ")}` }
  }
  const stage = raw.stage === undefined ? undefined : stageOf(raw.stage)
  if (raw.stage !== undefined && stage === undefined) {
    return { ok: false, reason: `dispatch header stage "${raw.stage}" is not one of: ${DISPATCH_STAGES.join(", ")}` }
  }
  const reviewsJobIDs =
    raw.reviews === undefined ? undefined : raw.reviews.split(",").map((id) => id.trim()).filter((id) => id.length > 0)
  if (raw.reviews !== undefined && (reviewsJobIDs === undefined || reviewsJobIDs.length === 0)) {
    return { ok: false, reason: "dispatch header reviews_job_ids is empty" }
  }

  const header: ParsedDispatchHeader = {
    ...(protocol !== undefined ? { protocol } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(reviewsJobIDs !== undefined ? { reviewsJobIDs } : {}),
  }

  const legality = validateRoleHeader(role, header)
  if (legality !== undefined) return { ok: false, reason: legality }
  const protocolCompatibility = validateProtocolRole(role, header)
  if (protocolCompatibility !== undefined) return { ok: false, reason: protocolCompatibility }
  return { ok: true, header }
}

/**
 * Protocol compatibility is a runtime contract, not a per-review-seat one: a
 * non-review leaf carrying `protocol=code_plan_review` must fail exactly as the
 * OpenCode dispatch boundary rejects it. `PROTOCOL_ROLES` is the runtime's
 * single source of truth (consumed, never mirrored by hand).
 */
function validateProtocolRole(role: DispatchRole, header: ParsedDispatchHeader): string | undefined {
  const protocol = header.protocol
  if (protocol === undefined) return undefined
  if (PROTOCOL_ROLES[protocol].includes(role)) return undefined
  return `protocol ${protocol} is not supported by role ${role}; use ${PROTOCOL_ROLES[protocol].join(" or ")}`
}

/** Per-role legal header combinations (design C6 / dispatch-native.md). */
function validateRoleHeader(role: DispatchRole, header: ParsedDispatchHeader): string | undefined {
  if (isCodeReviewerRole(role)) {
    if (header.protocol !== "code_plan_review") {
      return `${role} header must declare protocol=code_plan_review`
    }
    if (header.stage !== undefined) return `${role} header must not declare stage`
    if (header.reviewsJobIDs === undefined) {
      return `${role} header must declare the reviewed code-engineer job ids (reviews_job_ids=<ids>)`
    }
    return undefined
  }
  if (role === "solution-reviewer") {
    if (header.protocol === "design_premortem") {
      if (header.stage !== undefined || header.reviewsJobIDs !== undefined) {
        return "solution-reviewer design_premortem header must not declare stage or reviews_job_ids"
      }
      return undefined
    }
    if (header.protocol !== "code_plan_review") {
      return "solution-reviewer header must declare protocol=code_plan_review (stage=plan|final) or protocol=design_premortem"
    }
    if (header.stage === "plan") {
      if (header.reviewsJobIDs !== undefined) {
        return 'solution-reviewer stage "plan" header must not carry reviews_job_ids'
      }
      return undefined
    }
    if (header.stage === "final") {
      if (header.reviewsJobIDs === undefined) {
        return 'solution-reviewer stage "final" header must declare reviews_job_ids=<ids>'
      }
      return undefined
    }
    return "solution-reviewer code_plan_review header must declare stage=plan or stage=final"
  }
  if (isAuthorReviewerRole(role)) {
    if (header.protocol !== undefined) return `${role} header must not declare protocol`
    if (header.stage === undefined || !(AUTHOR_REVIEWER_STAGES as readonly string[]).includes(header.stage)) {
      return `${role} header must declare stage=${AUTHOR_REVIEWER_STAGES.join("|")}`
    }
    if (header.reviewsJobIDs === undefined) {
      return `${role} header must declare the reviewed author-writer job ids (reviews_job_ids=<ids>)`
    }
    return undefined
  }
  return undefined
}
