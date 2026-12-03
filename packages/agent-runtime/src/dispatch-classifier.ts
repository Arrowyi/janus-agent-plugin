import type { HostTurnAssistantMessage, HostTurnSnapshot } from "./dispatch-contract.ts"
import { errorText, isRetryableModelError } from "./dispatch-errors.ts"
import type { ObservationDiagnostics, ObservationOutcome } from "./dispatch-observer.ts"

/**
 * Host-neutral turn classification over the `HostTurnSnapshot` a
 * `HostSessionPort.readTurn` returns. The port performs the request matching,
 * transcript-part filtering and tool-call extraction; this module only decides
 * the outcome and the in-flight activity evidence the observer needs. It
 * contains no host message/part vocabulary.
 */

export type ClassifyResult =
  | { readonly kind: "terminal"; readonly outcome: ObservationOutcome }
  | {
      readonly kind: "continue"
      readonly state: "pending" | "unknown"
      readonly diagnostics?: ObservationDiagnostics
      readonly reason?: string
      /** Activity evidence for a matching in-flight assistant message. */
      readonly activity?: MatchingActivity
    }

/**
 * Activity extracted from the assistant messages matching one dispatched
 * request. The observer uses it for host-stop detection (last quiet time) and
 * stuck-tool soft-yield (running tool + its start).
 */
export interface MatchingActivity {
  /** Newest matching assistant message, or undefined when none matched. */
  readonly newest?: HostTurnAssistantMessage
  /** True when {@link newest} is the tail message of the read turn. */
  readonly isTailMessage: boolean
  /** Newest finite non-negative message/tool timestamp. */
  readonly lastActivityAt?: number
  /** Trimmed non-empty name of the currently running/pending tool, if any. */
  readonly runningTool?: string
  /** Finite non-negative start time of {@link runningTool}, if any. */
  readonly runningToolStartedAt?: number
}

type ToolCall = HostTurnAssistantMessage["toolCalls"][number]

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function sortAssistants(messages: ReadonlyArray<HostTurnAssistantMessage>): HostTurnAssistantMessage[] {
  return [...messages].sort((a, b) => {
    const ta = finiteNonNegative(a.createdAt) ?? 0
    const tb = finiteNonNegative(b.createdAt) ?? 0
    return ta !== tb ? ta - tb : a.id.localeCompare(b.id)
  })
}

function isInFlight(call: ToolCall): boolean {
  return call.status === "running" || call.status === "streaming"
}

function selectRunningTool(toolCalls: ReadonlyArray<ToolCall>): { runningTool?: string; runningToolStartedAt?: number } {
  const candidates = toolCalls.filter(isInFlight)
  if (candidates.length === 0) return {}
  // Prefer the longest-running running tool (smallest finite start); fall back
  // to the first in-flight tool when none carries a start.
  const runningWithStart = candidates.filter((call) => call.status === "running" && finiteNonNegative(call.startedAt) !== undefined)
  let chosen: ToolCall | undefined = runningWithStart.reduce<ToolCall | undefined>(
    (min, call) => (min === undefined || finiteNonNegative(call.startedAt)! < finiteNonNegative(min.startedAt)! ? call : min),
    undefined,
  )
  chosen ??= candidates[0]
  if (chosen === undefined) return {}
  const tool = typeof chosen.name === "string" ? chosen.name.trim() : ""
  return {
    runningTool: tool.length > 0 ? tool : undefined,
    runningToolStartedAt: finiteNonNegative(chosen.startedAt),
  }
}

/**
 * Extracts activity evidence from the matched assistant messages. The newest
 * message drives host-stop detection; a running tool is read from the newest
 * message's tool calls for stuck-tool soft-yield.
 */
export function extractMatchingActivity(snapshot: HostTurnSnapshot): MatchingActivity {
  const matching = sortAssistants(snapshot.assistantMessages)
  const newest = matching.at(-1)
  let lastActivityAt: number | undefined
  for (const message of matching) {
    for (const value of [message.createdAt, message.completedAt, message.activityAt]) {
      const ts = finiteNonNegative(value)
      if (ts !== undefined && (lastActivityAt === undefined || ts > lastActivityAt)) lastActivityAt = ts
    }
    for (const call of message.toolCalls) {
      for (const value of [call.startedAt, call.completedAt]) {
        const ts = finiteNonNegative(value)
        if (ts !== undefined && (lastActivityAt === undefined || ts > lastActivityAt)) lastActivityAt = ts
      }
    }
  }
  const running = newest === undefined ? {} : selectRunningTool(newest.toolCalls)
  return {
    newest,
    isTailMessage: newest !== undefined && snapshot.tailMessageID === newest.id,
    lastActivityAt,
    runningTool: running.runningTool,
    runningToolStartedAt: running.runningToolStartedAt,
  }
}

function classifyMatchingStep(newest: HostTurnAssistantMessage): ClassifyResult {
  if (newest.completedAt === undefined) return { kind: "continue", state: "pending", diagnostics: { status: "active" } }
  if (newest.error !== undefined) {
    const error = newest.error
    const name = typeof error === "object" && error !== null && "name" in error ? error.name : undefined
    if (name === "MessageAbortedError") return { kind: "terminal", outcome: { kind: "cancelled" } }
    const data = typeof error === "object" && error !== null && "data" in error ? error.data : undefined
    const flag = typeof data === "object" && data !== null && "isRetryable" in data ? data.isRetryable : undefined
    const retryable = flag === undefined ? isRetryableModelError(error) : name === "APIError" && flag === true
    return { kind: "terminal", outcome: { kind: "failed", error: errorText(error), retryable } }
  }
  if (newest.finish === "tool-calls") return { kind: "continue", state: "pending", diagnostics: { status: "tool-calls" } }
  if (newest.finish === "stop") {
    if (newest.toolCalls.some(isInFlight)) return { kind: "continue", state: "pending", diagnostics: { status: "tool-calls" } }
    const text = newest.text.trim()
    return text.length === 0
      ? { kind: "terminal", outcome: { kind: "unknown", reason: "completed stop produced no usable text" } }
      : { kind: "terminal", outcome: { kind: "completed", text } }
  }
  if (newest.finish === "length") {
    return { kind: "terminal", outcome: { kind: "unknown", reason: "finish length indicates partial output" } }
  }
  return { kind: "terminal", outcome: { kind: "unknown", reason: `completed message has unsupported finish marker ${String(newest.finish)}` } }
}

export type TurnReadResult =
  | { readonly kind: "snapshot"; readonly snapshot: HostTurnSnapshot }
  | { readonly kind: "error"; readonly reason: string }

export function classifyReadResult(readResult: TurnReadResult): ClassifyResult {
  if (readResult.kind === "error") return { kind: "terminal", outcome: { kind: "unknown", reason: readResult.reason } }
  const newest = sortAssistants(readResult.snapshot.assistantMessages).at(-1)
  if (newest === undefined) return { kind: "continue", state: "pending" }
  const classified = classifyMatchingStep(newest)
  if (classified.kind !== "continue") return classified
  return { ...classified, activity: extractMatchingActivity(readResult.snapshot) }
}
