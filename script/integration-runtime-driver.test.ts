import { expect, test } from "bun:test"
import type { HostMessage } from "./integration-dispatch-primitives.ts"
import type { RuntimeHost } from "./integration-runtime-host.ts"
import { findTurnToolResult, invokeTool, parseDispatchEnvelope } from "./integration-runtime-driver.ts"

function user(id: string): HostMessage {
  return { id, type: "user", text: id } as HostMessage
}

function assistantTool(id: string, name: string, text: string): HostMessage {
  return {
    id,
    type: "assistant",
    content: [
      { type: "tool", name, state: { status: "completed", content: [{ type: "text", text }] } },
    ],
  } as unknown as HostMessage
}

function assistantToolError(id: string, name: string): HostMessage {
  return {
    id,
    type: "assistant",
    content: [{ type: "tool", name, state: { status: "error", error: { message: "boom" } } }],
  } as unknown as HostMessage
}

test("a missing request is pending even when an earlier turn has a same-name result", () => {
  const earlierTurn = [user("msg_old"), assistantTool("msg_old_a", "read", "stale")]

  expect(findTurnToolResult(earlierTurn, "msg_new", "read")).toEqual({ status: "pending" })
})

test("a later turn's same-name result never satisfies an earlier turn's request", () => {
  const twoTurns = [
    user("msg_1"),
    assistantTool("msg_1_a", "read", "turn1"),
    user("msg_2"),
    assistantTool("msg_2_a", "read", "turn2"),
  ]

  expect(findTurnToolResult(twoTurns, "msg_1", "read")).toEqual({
    status: "completed",
    output: "turn1",
  })
  expect(findTurnToolResult(twoTurns, "msg_2", "read")).toEqual({
    status: "completed",
    output: "turn2",
  })
})

test("an earlier turn closed without a result does not borrow a later turn's same-name result", () => {
  const closedTurn = [user("msg_1"), user("msg_2"), assistantTool("msg_2_a", "read", "turn2")]

  expect(findTurnToolResult(closedTurn, "msg_1", "read")).toEqual({ status: "turn-closed" })
})

test("a tool error inside the turn is surfaced, not treated as pending", () => {
  const errored = [user("msg_1"), assistantToolError("msg_1_a", "read")]

  expect(findTurnToolResult(errored, "msg_1", "read").status).toBe("error")
})

test("delayed request visibility is not satisfied by an earlier-turn same-name tool", async () => {
  let requestID = ""
  let polls = 0
  const fakeHost = {
    async prompt(_parent: string, input: { readonly id?: string }) {
      requestID = input.id ?? ""
    },
    async context() {
      polls += 1
      const earlier = [user("msg_old"), assistantTool("msg_old_a", "read", "stale")]
      if (polls <= 2) return earlier
      return [...earlier, user(requestID), assistantTool("msg_new_a", "read", "wanted")]
    },
  } as unknown as RuntimeHost

  const waiter = await invokeTool(fakeHost, "ses_parent", "read", { path: "fixture.txt" })

  expect(await waiter()).toBe("wanted")
})

test("a new turn's waiter ignores an earlier same-name tool result", async () => {
  let requestID = ""
  const fakeHost = {
    async prompt(_parent: string, input: { readonly id?: string }) {
      requestID = input.id ?? ""
    },
    async context() {
      return [
        user("msg_old"),
        assistantTool("msg_old_a", "read", "stale"),
        user(requestID),
        assistantTool("msg_new_a", "read", "wanted"),
      ]
    },
  } as unknown as RuntimeHost

  const waiter = await invokeTool(fakeHost, "ses_parent", "read", {})

  expect(await waiter()).toBe("wanted")
})

test("parseDispatchEnvelope extracts the envelope after the Code Mode repair note", () => {
  const output =
    '<tool-repair>\njanus_dispatch is a Code Mode tool...\n</tool-repair>\n' +
    '{"v":1,"status":"completed","job_id":"ses_1","session_id":"ses_1","context_watermark":300010}'
  expect(parseDispatchEnvelope(output)).toMatchObject({
    status: "completed",
    job_id: "ses_1",
    context_watermark: 300010,
  })
})

test("parseDispatchEnvelope returns undefined when no envelope is present", () => {
  expect(parseDispatchEnvelope("plain text only")).toBeUndefined()
})
