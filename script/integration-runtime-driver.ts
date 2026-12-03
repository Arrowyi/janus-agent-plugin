import { z } from "zod"
import type { RuntimeHost } from "./integration-runtime-host.ts"
import type { HostMessage } from "./integration-dispatch-primitives.ts"
import type { V2SessionDomain, V2SessionInfo } from "../packages/opencode-adapter/src/session-adapter.ts"
import type {
  V2Event,
  V2EventDomain,
  V2PermissionDomain,
} from "../packages/opencode-adapter/src/permission-adapter.ts"

export const EnvelopeSchema = z
  .object({
    v: z.literal(1),
    status: z.enum(["pending", "unknown", "cancelling", "cancelled"]),
    job_id: z.string(),
    session_id: z.string(),
    role: z.string(),
    waited_ms: z.number(),
  })
  .passthrough()

function textContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const parts = content.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return []
    const record = entry as Record<string, unknown>
    return record["type"] === "text" && typeof record["text"] === "string" ? [record["text"]] : []
  })
  return parts.length > 0 ? parts.join("") : undefined
}

export type TurnToolResult =
  | { readonly status: "pending" }
  | { readonly status: "completed"; readonly output: string }
  | { readonly status: "error"; readonly detail: unknown }
  | { readonly status: "turn-closed" }

/**
 * Scan exactly one turn for a tool result: the turn is the slice from the
 * request (`type: "user"`, matching `requestID`) through the next user entry
 * (exclusive). A missing request is `pending` — never a match against an
 * earlier turn. A closed turn (the next user entry arrived) without a result is
 * `turn-closed`, so a later turn's same-name tool can never satisfy this one.
 *
 * Messages must be chronological (`host.context`), not the reverse-ordered
 * `/message` endpoint.
 */
export function findTurnToolResult(
  messages: readonly HostMessage[],
  requestID: string,
  tool: string,
): TurnToolResult {
  const requestIndex = messages.findIndex(
    (message) => message.id === requestID && message.type === "user",
  )
  if (requestIndex < 0) return { status: "pending" }

  let nextUserIndex = -1
  for (let index = requestIndex + 1; index < messages.length; index += 1) {
    if (messages[index]?.type === "user") {
      nextUserIndex = index
      break
    }
  }
  const end = nextUserIndex < 0 ? messages.length : nextUserIndex

  for (let index = requestIndex + 1; index < end; index += 1) {
    const message = messages[index]
    if (message === undefined || message.type !== "assistant") continue
    for (const entry of message.content ?? []) {
      if (typeof entry !== "object" || entry === null) continue
      const record = entry as Record<string, unknown>
      if (record["type"] !== "tool" || record["name"] !== tool) continue
      const state = record["state"] as Record<string, unknown> | undefined
      const status = state?.["status"]
      if (status === "completed") {
        const output =
          textContent(state?.["content"]) ??
          (typeof state?.["output"] === "string" ? state["output"] : undefined)
        if (output !== undefined) return { status: "completed", output }
        return { status: "pending" }
      }
      if (status === "error") return { status: "error", detail: state }
      const error = record["error"]
      if (error !== undefined) return { status: "error", detail: error }
    }
  }

  return nextUserIndex < 0 ? { status: "pending" } : { status: "turn-closed" }
}

/**
 * Prompt the parent session with a deterministic `FIXTURE_COMMAND` and wait for
 * the matching V2 assistant `tool` content entry in that exact turn to
 * complete. The returned function resolves the tool output text.
 */
export async function invokeTool(
  host: RuntimeHost,
  parent: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
) {
  const messageID = `msg_fixture_${crypto.randomUUID().replaceAll("-", "")}`
  await host.prompt(parent, {
    id: messageID,
    text: `FIXTURE_COMMAND:${JSON.stringify({ tool, args })}`,
  })
  return async (): Promise<string> => {
    const deadline = Date.now() + 390000
    while (Date.now() < deadline) {
      // `context` is chronological; the reverse-ordered `/message` endpoint
      // would make turn slicing meaningless.
      const messages = await host.context(parent)
      const result = findTurnToolResult(messages, messageID, tool)
      if (result.status === "completed") return result.output
      if (result.status === "error") {
        throw new Error(`scripted tool failed: ${JSON.stringify(result.detail)}`)
      }
      if (result.status === "turn-closed") {
        throw new Error(`scripted ${tool} turn closed without a result`)
      }
      await Bun.sleep(200)
    }
    throw new Error(`scripted ${tool} did not finish within 390s`)
  }
}

export function redactMessages(messages: readonly HostMessage[]) {
  return messages.map((message) => ({
    message_id: message.id,
    type: message.type,
    created: message.time?.created,
    text: message.text,
    description: message.description,
    content: Array.isArray(message.content)
      ? message.content.map((entry) => {
          if (typeof entry !== "object" || entry === null) return { type: typeof entry }
          const record = entry as Record<string, unknown>
          const state = record["state"] as Record<string, unknown> | undefined
          return {
            type: record["type"],
            name: record["name"],
            status: state?.["status"],
          }
        })
      : undefined,
  }))
}

/** Find the durable dispatch root/attempt sessions under a parent session. */
export async function findJob(host: RuntimeHost, parent: string) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const roots = await host.children(parent)
    const root = roots.find((candidate) => candidate.title?.startsWith("[consultation-dispatch:v1] "))
    if (root !== undefined) {
      const attempts = await host.children(root.id)
      return { root, attempts }
    }
    await Bun.sleep(100)
  }
  throw new Error("no durable dispatch attempt appeared")
}

// ---------------------------------------------------------------------------
// Live V2 domain adapters over the harness HTTP surface
// ---------------------------------------------------------------------------

function enc(value: string): string {
  return encodeURIComponent(value)
}

/**
 * A `V2SessionDomain` over the live host's `/api/session` surface, so adapter
 * behavior (`readTurn`, `readSessionStatus`, `readCallerContextTokens`) can be
 * exercised against the real host rather than a fake.
 */
export function createLiveSessionDomain(host: RuntimeHost): V2SessionDomain {
  return {
    async list() {
      const data = (await host.apiData("/session")) as V2SessionInfo[]
      return { data }
    },
    async create(input) {
      return (await host.apiData("/session", input)) as V2SessionInfo
    },
    async get(input) {
      try {
        return (await host.apiData(`/session/${enc(input.sessionID)}`)) as V2SessionInfo
      } catch (error) {
        // Preserve the typed-404 identity the adapter's missing-session check
        // relies on (`_tag: "SessionNotFoundError"`); the HTTP layer wraps it
        // in a plain Error whose body carries the tag.
        const status = (error as { status?: number }).status
        if (status === 404) {
          const body = (error as { body?: string }).body
          let tag = "SessionNotFoundError"
          try {
            const parsed = body === undefined ? undefined : (JSON.parse(body) as { _tag?: string })
            if (parsed?._tag !== undefined) tag = parsed._tag
          } catch {
            // keep the default tag
          }
          throw { _tag: tag }
        }
        throw error
      }
    },
    async prompt(input) {
      return host.api(`/session/${enc(input.sessionID)}/prompt`, input)
    },
    async context(input) {
      return (await host.apiData(`/session/${enc(input.sessionID)}/context`)) as never
    },
    async interrupt(input) {
      return (await host.apiData(`/session/${enc(input.sessionID)}/interrupt`, {})) as {
        readonly interrupted: boolean
      }
    },
  }
}

/** A `V2PermissionDomain` over the live host's per-session permission surface. */
export function createLivePermissionDomain(host: RuntimeHost): V2PermissionDomain {
  return {
    async list(input) {
      return (await host.apiData(`/session/${enc(input.sessionID)}/permission`)) as never
    },
    async reply(input) {
      await host.api(
        `/session/${enc(input.sessionID)}/permission/${enc(input.requestID)}/reply`,
        { decision: input.decision, ...(input.message !== undefined ? { message: input.message } : {}) },
      )
    },
  }
}

export interface ControllableEventDomain {
  readonly domain: V2EventDomain
  /** Abort the current SSE connection; the loop backs off and resubscribes. */
  forceDisconnect(): void
  /** Number of `subscribe()` calls (each reconnect increments it). */
  readonly connections: () => number
}

/**
 * A `V2EventDomain` backed by the live host's `/api/event` SSE stream, with a
 * hand lever to sever the connection so the loop's resubscribe path runs.
 */
export function createControllableEventDomain(host: RuntimeHost): ControllableEventDomain {
  let connectionCount = 0
  let active: AbortController | undefined

  const domain: V2EventDomain = {
    subscribe(options) {
      connectionCount += 1
      const controller = new AbortController()
      active = controller
      const forward = (): void => controller.abort()
      options?.signal?.addEventListener("abort", forward, { once: true })
      return (async function* (): AsyncIterable<V2Event> {
        try {
          const response = await fetch(`${host.url}/api/event`, {
            headers: { Authorization: host.auth, Accept: "text/event-stream" },
            signal: controller.signal,
          })
          if (!response.ok || response.body === null) {
            throw new Error(`event stream HTTP ${response.status}`)
          }
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ""
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let boundary = buffer.indexOf("\n\n")
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + 2)
              const payload = frame
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice("data:".length).trim())
                .join("\n")
              if (payload.length > 0) {
                try {
                  yield JSON.parse(payload) as V2Event
                } catch {
                  // ignore non-JSON keepalives
                }
              }
              boundary = buffer.indexOf("\n\n")
            }
          }
        } finally {
          if (active === controller) active = undefined
          controller.abort()
          options?.signal?.removeEventListener("abort", forward)
        }
      })()
    },
  }

  return {
    domain,
    forceDisconnect() {
      active?.abort()
    },
    connections: () => connectionCount,
  }
}

/**
 * Extract the dispatch envelope JSON from a `janus_dispatch` tool output. The
 * host prefixes a Code Mode repair note; the envelope is the trailing JSON
 * object beginning at `{"v":1`.
 */
export function parseDispatchEnvelope(output: string): Record<string, unknown> | undefined {
  const start = output.indexOf('{"v":1')
  if (start < 0) return undefined
  const candidate = output.slice(start)
  try {
    return JSON.parse(candidate) as Record<string, unknown>
  } catch {
    // Trim a trailing repair/marker line if the JSON is not at the very end.
    const end = candidate.lastIndexOf("}")
    if (end < 0) return undefined
    try {
      return JSON.parse(candidate.slice(0, end + 1)) as Record<string, unknown>
    } catch {
      return undefined
    }
  }
}
