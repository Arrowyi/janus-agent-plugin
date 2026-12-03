/**
 * Deterministic OpenAI-compatible fixture provider for the V2 host proof.
 *
 * The V2 host drives `@ai-sdk/openai-compatible` against this server. The
 * provider never reaches a real model: replies are scripted per model id, and
 * the request text can carry deterministic directives:
 *   - `FIXTURE_COMMAND:{tool,args}` → a tool call
 *   - `USAGECMD:{promptTokens,mode,done}` → token usage on the stream
 * The compaction summary prompt is answered in the host's `SUMMARY_TEMPLATE`
 * shape so a later compaction gate never hits `compaction:failed`.
 */

import { z } from "zod"

const MessageSchema = z
  .object({ role: z.string(), content: z.unknown().optional() })
  .passthrough()
const RequestSchema = z
  .object({ model: z.string(), messages: z.array(MessageSchema) })
  .passthrough()
const CommandSchema = z.object({ tool: z.string(), args: z.record(z.unknown()) })

export type UsageMode = "inline" | "trailing" | "choice"

export interface UsageDirective {
  readonly promptTokens?: number
  readonly mode?: UsageMode
  readonly done?: boolean
}

export type ScriptedReply =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool"; readonly name: string; readonly args: Readonly<Record<string, unknown>> }
  | { readonly kind: "held"; readonly gate: string; readonly text: string }
  | { readonly kind: "error"; readonly status: number }

/** One captured chat-completion request, as sent by the host. */
export interface CapturedRequest {
  readonly model: string
  readonly messages: ReadonlyArray<z.infer<typeof MessageSchema>>
  /** `messages` flattened to role/content text, newest request last. */
  readonly systemText: string
  readonly userText: string
}

interface ResolvedReply {
  readonly reply: ScriptedReply
  readonly usagePromptTokens?: number
  readonly usageMode: UsageMode
  readonly usageDone: boolean
}

/** The host requires at least one template heading verbatim in the summary. */
const SUMMARY_REPLY = `## Objective
- fixture summary for compaction

## Requirements
- (none)

## Decisions
- (none)

## Work State
### Completed
- fixture turns completed

### Active
- (none)

### Blocked
- (none)

## Next Move
1. (none)

## Relevant Files
- (none)

## Important Context
- (none)`

function textOf(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content)
}

function parseUsage(text: string): UsageDirective {
  const match = text.match(/USAGECMD:(\{.*?\})/s)
  if (match?.[1] === undefined) return {}
  try {
    const parsed = JSON.parse(match[1]) as {
      promptTokens?: unknown
      mode?: unknown
      done?: unknown
    }
    const mode =
      parsed.mode === "inline" || parsed.mode === "trailing" || parsed.mode === "choice"
        ? parsed.mode
        : undefined
    return {
      promptTokens: typeof parsed.promptTokens === "number" ? parsed.promptTokens : undefined,
      mode,
      done: typeof parsed.done === "boolean" ? parsed.done : undefined,
    }
  } catch {
    return {}
  }
}

function isSummaryPrompt(text: string): boolean {
  return /summarize the conversation above|Update the existing checkpoint in the conversation above/.test(
    text,
  )
}

export function startRuntimeProvider() {
  const queues = new Map<string, ScriptedReply[]>()
  const gates = new Map<string, () => void>()
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  const waiters = new Map<string, (() => void)[]>()
  const streams = new Set<() => void>()
  const captured: CapturedRequest[] = []

  function textOrJson(content: unknown): string {
    return typeof content === "string" ? content : JSON.stringify(content)
  }

  function capture(model: string, messages: ReadonlyArray<z.infer<typeof MessageSchema>>): void {
    const systemText = messages
      .filter((message) => message.role === "system")
      .map((message) => textOrJson(message.content))
      .join("\n")
    const lastUser = [...messages].reverse().find((message) => message.role === "user")
    captured.push({
      model,
      messages: [...messages],
      systemText,
      userText: lastUser === undefined ? "" : textOrJson(lastUser.content),
    })
  }

  function resolveReply(model: string, messages: readonly z.infer<typeof MessageSchema>[]): ResolvedReply {
    let usage: UsageDirective = {}
    const last = messages.at(-1)
    if (last !== undefined && last.role === "user") {
      const text = textOf(last.content)
      const usageDirective = parseUsage(text)
      usage = usageDirective
      if (isSummaryPrompt(text)) {
        return {
          reply: { kind: "text", text: SUMMARY_REPLY },
          usagePromptTokens: usageDirective.promptTokens,
          usageMode: usageDirective.mode ?? "inline",
          usageDone: usageDirective.done ?? true,
        }
      }
      const commandMatch = text.match(/FIXTURE_COMMAND:(\{.*\})/s)
      if (commandMatch?.[1] !== undefined) {
        try {
          const command = CommandSchema.parse(JSON.parse(commandMatch[1]))
          return {
            reply: { kind: "tool", name: command.tool, args: command.args },
            usagePromptTokens: usageDirective.promptTokens,
            usageMode: usageDirective.mode ?? "inline",
            usageDone: usageDirective.done ?? true,
          }
        } catch {
          // fall through to the scripted queue / default
        }
      }
    }
    const scripted = queues.get(model)?.shift() ?? { kind: "text", text: "fixture acknowledged" }
    return {
      reply: scripted,
      usagePromptTokens: usage.promptTokens,
      usageMode: usage.mode ?? "inline",
      usageDone: usage.done ?? true,
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path.startsWith("/control/release/")) {
        const gate = decodeURIComponent(path.slice("/control/release/".length))
        gates.get(gate)?.()
        return Response.json({ released: true })
      }
      if (path !== "/v1/chat/completions") return new Response("not found", { status: 404 })

      const input = RequestSchema.parse(await request.json())
      capture(input.model, input.messages)
      counts.set(input.model, (counts.get(input.model) ?? 0) + 1)
      seen.add(input.model)
      for (const notify of waiters.get(input.model) ?? []) notify()
      waiters.delete(input.model)

      const resolved = resolveReply(input.model, input.messages)
      const scripted = resolved.reply
      if (scripted.kind === "error") {
        queues.get(input.model)?.unshift(scripted)
        return Response.json(
          { error: { message: "controlled provider failure", type: "rate_limit_error", code: "rate_limit" } },
          { status: scripted.status, headers: { "retry-after": "0" } },
        )
      }
      const reply = scripted

      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false
          const emitRaw = (chunk: unknown) => {
            if (!closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
          }
          const emit = (delta: unknown, finish: string | null = null, extra: Record<string, unknown> = {}) => {
            emitRaw({
              id: "chatcmpl-fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: input.model,
              choices: [{ index: 0, delta, finish_reason: finish }],
              ...extra,
            })
          }
          const close = () => {
            if (closed) return
            closed = true
            streams.delete(close)
            controller.close()
          }
          const usage =
            resolved.usagePromptTokens === undefined
              ? undefined
              : {
                  prompt_tokens: resolved.usagePromptTokens,
                  completion_tokens: 10,
                  total_tokens: resolved.usagePromptTokens + 10,
                }
          const finishText = (text: string) => {
            emit({ content: text })
            if (usage !== undefined && resolved.usageMode === "choice") {
              emitRaw({
                id: "chatcmpl-fixture",
                object: "chat.completion.chunk",
                created: 1,
                model: input.model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop", usage }],
              })
            } else if (usage !== undefined && resolved.usageMode === "trailing") {
              emit({}, "stop")
              emitRaw({
                id: "chatcmpl-fixture",
                object: "chat.completion.chunk",
                created: 1,
                model: input.model,
                choices: [],
                usage,
              })
            } else {
              emit({}, "stop", usage === undefined ? {} : { usage })
            }
            if (resolved.usageDone) controller.enqueue(encoder.encode("data: [DONE]\n\n"))
            close()
          }

          streams.add(close)
          request.signal.addEventListener("abort", close, { once: true })
          emit({ role: "assistant" })
          switch (reply.kind) {
            case "tool":
              emit({
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${crypto.randomUUID().replaceAll("-", "")}`,
                    type: "function",
                    function: { name: reply.name, arguments: JSON.stringify(reply.args) },
                  },
                ],
              })
              emit({}, "tool_calls", usage === undefined ? {} : { usage })
              if (resolved.usageDone) controller.enqueue(encoder.encode("data: [DONE]\n\n"))
              close()
              break
            case "text":
              finishText(reply.text)
              break
            case "held": {
              const { gate, text } = reply
              emit({ content: "fixture progress; not final. " })
              gates.set(gate, () => {
                gates.delete(gate)
                finishText(text)
              })
              break
            }
            default:
              reply satisfies never
          }
        },
      })
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      })
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    counts,
    arm(model: string, replies: readonly ScriptedReply[]) {
      queues.set(model, [...replies])
    },
    /** Captured requests, optionally filtered to one model id. */
    requests(model?: string): CapturedRequest[] {
      return model === undefined ? [...captured] : captured.filter((entry) => entry.model === model)
    },
    /** True once at least one request for `model` has been received. */
    hasRequested(model: string): boolean {
      return seen.has(model)
    },
    async requested(model: string) {
      if (seen.has(model)) return
      await new Promise<void>((resolve) => {
        waiters.set(model, [...(waiters.get(model) ?? []), resolve])
      })
    },
    async release(gate: string) {
      await fetch(`http://127.0.0.1:${server.port}/control/release/${encodeURIComponent(gate)}`)
    },
    stop() {
      for (const close of streams) close()
      server.stop(true)
    },
  }
}
