import { describe, expect, it } from "bun:test"
import { getEventListeners } from "node:events"
import { errorText } from "./dispatch-errors.ts"
import {
  PRODUCTION_WAIT_BUDGET_MS,
  type Clock,
  type HostTurnSnapshot,
} from "./dispatch-contract.ts"
import {
  buildHostTurnSnapshot,
  createFakeClock,
  createFakeSdk,
  type FakeHost,
  type FixtureAssistantMessage,
  type FixtureMessage,
  type FixturePart,
  type FixtureTextPart,
  type FixtureToolPart,
} from "./dispatch-test-fixtures.ts"
import { observeDispatch, POLL_INTERVAL_MS, SNAPSHOT_READ_TRANSPORT_MS, STALLED_SUSPECT_MS, type ObservationSessionPort } from "./dispatch-observer.ts"
import { extractMatchingActivity } from "./dispatch-classifier.ts"
import type { ObservationOutcome } from "./dispatch-observer.ts"

// The observer consumes host-neutral turn snapshots. These fixtures build the
// snapshot directly; the V1 message/part transport mapping lives in the adapter
// bridge and is covered by its own contract tests.

const CHILD_SESSION_ID = "ses_child"
const REQUEST_MESSAGE_ID = "msg-request-1"
const FAKE_JOB_ID = "ses_job"
const FAKE_DIRECTORY = "/tmp/project"

function makeText(text: string, opts?: { readonly injected?: boolean }): FixtureTextPart {
  return { type: "text", text, ...opts }
}

function makeAssistant(
  id: string,
  overrides: Partial<FixtureAssistantMessage> = {},
): FixtureAssistantMessage {
  return {
    id,
    sessionID: CHILD_SESSION_ID,
    role: "assistant",
    parentID: REQUEST_MESSAGE_ID,
    time: { created: 1000 },
    ...overrides,
  }
}

function makeMessage(info: FixtureAssistantMessage | { readonly role: string; readonly id: string; readonly sessionID: string }, parts: ReadonlyArray<FixturePart> | null): FixtureMessage {
  return { info, parts: parts ?? [] }
}

function makeUserMessage(id: string, sessionID: string): FixtureMessage {
  return { info: { role: "user", id, sessionID }, parts: [makeText("user")] }
}

function baseRequest(
  sdk: FakeHost,
  clock: Clock,
  overrides: Partial<{
    readonly waitBudgetMs: number
    readonly signal: AbortSignal
    readonly sessionStatus: () => Promise<{ readonly status: string } | undefined>
    readonly startupGraceMs: number
    readonly idleConfirmMs: number
    readonly stalledSuspectMs: number
  }> = {},
) {
  return {
    sessionPort: sdk,
    jobID: FAKE_JOB_ID,
    childSessionID: CHILD_SESSION_ID,
    requestMessageID: REQUEST_MESSAGE_ID,
    directory: FAKE_DIRECTORY,
    waitBudgetMs: 50,
    clock,
    startupGraceMs: 10,
    ...overrides,
  }
}

async function advanceClockTo(
  clock: Clock & { advance(ms: number): void },
  budgetMs: number,
): Promise<void> {
  // Advance one millisecond at a time, yielding each step so the observer has
  // a chance to register its next poll sleeper before we jump past it. The
  // neutral fake readTurn awaits the transcript surface, so two microtask
  // yields per step are required to flush the observer chain.
  const target = clock.now() + budgetMs
  while (clock.now() < target) {
    await Promise.resolve()
    await Promise.resolve()
    clock.advance(1)
  }
}

async function runObservation(
  sdk: FakeHost,
  clock: Clock & { advance(ms: number): void },
  overrides: Parameters<typeof baseRequest>[2] = {},
): Promise<ObservationOutcome> {
  const req = baseRequest(sdk, clock, overrides)
  const promise = observeDispatch(req)
  await advanceClockTo(clock, req.waitBudgetMs)
  return await promise
}

function createCustomPort(readTurn: ObservationSessionPort["readTurn"]): ObservationSessionPort {
  return { readTurn, listChildSessions: async () => ({ ok: true, value: [] }) }
}

function createRealisticClock(startMs = 0): Clock & { advance(ms: number): void } {
  let now = startMs
  const sleepers = new Set<{ deadline: number; resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> | null }>()
  return {
    now: () => now,
    sleep: (ms, signal) => {
      if (signal?.aborted) {
        return Promise.reject(new DOMException("aborted", "AbortError"))
      }
      if (ms <= 0) {
        return Promise.resolve()
      }
      return new Promise<void>((resolve, reject) => {
        const entry: { deadline: number; resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> | null } = {
          deadline: now + ms,
          resolve,
          reject,
          timer: null,
        }
        sleepers.add(entry)
        entry.timer = setTimeout(() => {
          sleepers.delete(entry)
          now += ms
          resolve()
        }, ms)
        if (signal) {
          signal.addEventListener("abort", () => {
            if (entry.timer !== null) clearTimeout(entry.timer)
            sleepers.delete(entry)
            reject(new DOMException("aborted", "AbortError"))
          }, { once: true })
        }
      })
    },
    advance: (ms) => {
      now += ms
      for (const entry of [...sleepers]) {
        if (entry.deadline <= now && entry.timer !== null) {
          clearTimeout(entry.timer)
          sleepers.delete(entry)
          entry.resolve()
        }
      }
    },
  }
}

function createCountingClock(startMs = 0): Clock & { advance(ms: number): void; readonly pendingSleepCount: number } {
  let now = startMs
  const sleepers = new Set<{ deadline: number; resolve: () => void; reject: (err: Error) => void }>()
  return {
    now: () => now,
    sleep: (ms, signal) => {
      if (signal?.aborted) {
        return Promise.reject(new DOMException("aborted", "AbortError"))
      }
      return new Promise<void>((resolve, reject) => {
        const entry = { deadline: now + ms, resolve, reject }
        sleepers.add(entry)
        if (signal) {
          signal.addEventListener("abort", () => {
            sleepers.delete(entry)
            reject(new DOMException("aborted", "AbortError"))
          }, { once: true })
        }
      })
    },
    advance: (ms) => {
      now += ms
      for (const entry of [...sleepers]) {
        if (entry.deadline <= now) {
          sleepers.delete(entry)
          entry.resolve()
        }
      }
    },
    get pendingSleepCount() {
      return sleepers.size
    },
  }
}

describe("observeDispatch", () => {
  for (const budget of [0, 20]) {
    it(`rollback-6 cancels local messages waiting without signalling SDK budget ${budget}`, async () => {
      // Given an in-flight SDK read controlled independently of local waiting.
      const sdk = createFakeSdk()
      const controller = new AbortController()
      const entered = Promise.withResolvers<void>()
      const released = Promise.withResolvers<HostTurnSnapshot>()
      let transportSignal: AbortSignal | undefined
      sdk.readTurn = async (input) => {
        const candidate = "signal" in input ? (input as { signal?: unknown }).signal : undefined
        if (candidate instanceof AbortSignal) {
          transportSignal = candidate
          candidate.addEventListener("abort", () => released.reject(new DOMException("aborted", "AbortError")), { once: true })
        }
        entered.resolve()
        return { ok: true, value: await released.promise }
      }
      // When the caller aborts an active SDK read.
      const result = observeDispatch(baseRequest(sdk, createFakeClock(), { waitBudgetMs: budget, signal: controller.signal }))
      await entered.promise
      controller.abort()
      try {
        // Then cancellation stays local and never reaches SDK transport.
        expect(transportSignal).toBeUndefined()
        expect(await result).toMatchObject({ kind: "pending", diagnostics: { aborted: true } })
      } finally { released.resolve({ requestFound: false, assistantMessages: [] }) }
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    })
  }
  for (const error of [{ name: "APIError", message: "SECRET_TOKEN_abc123", statusCode: 429 }, { name: "APIError", data: { message: "SECRET_TOKEN_nested", statusCode: 429 } }, new Error("SECRET_TOKEN_xyz"), "SECRET_TOKEN_qrs", { name: "SECRET_TOKEN_name", message: "SECRET_TOKEN_message" }]) {
    for (const route of ["helper", "read", "assistant"] as const) {
      it(`round2-5 redacts ${typeof error} on ${route} path ${errorText(error)}`, async () => {
        // Given credentials embedded inside normally forwarded fields.
        const sdk = createFakeSdk()
        if (route === "read") sdk.setTurnFailure(error)
        if (route === "assistant") sdk.seedMessages(CHILD_SESSION_ID, [makeMessage(makeAssistant("msg-error", { time: { created: 0, completed: 1 }, error }), [])])
        // When converting the error at the public diagnostic boundary.
        const result = route === "helper" ? errorText(error) : await observeDispatch(baseRequest(sdk, createFakeClock(), { waitBudgetMs: 0 }))
        const text = typeof result === "string" ? result : result.kind === "failed" ? result.error : result.kind === "unknown" ? result.reason : ""
        // Then only recognized tags and numeric status can survive.
        expect(text).not.toContain("SECRET_TOKEN")
        if (typeof error === "object" && "name" in error && error.name === "APIError") {
          expect(text).toContain("APIError")
          expect(text).toContain("429")
        } else expect(text).toBe("unrecognized provider error")
      })
    }
  }
  it("fix-3 removes caller relay listeners when successful reads settle normally", async () => {
    // Given a final result and the same caller signal reused across observations.
    const sdk = createFakeSdk()
    const clock = createFakeClock()
    const controller = new AbortController()
    sdk.seedMessages(CHILD_SESSION_ID, [makeMessage(makeAssistant("msg-final", { finish: "stop", time: { created: 0, completed: 1 } }), [makeText("done")])])
    // When several successful bounded reads settle without caller abort.
    for (let i = 0; i < 3; i++) await observeDispatch(baseRequest(sdk, clock, { signal: controller.signal }))
    // Then no read relays remain registered on the caller signal.
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  it("fix-4 distinguishes a rejected status probe from successful missing status", async () => {
    // Given identical empty sessions within startup grace.
    const sdk = createFakeSdk()
    const clock = createFakeClock()
    const missing = await observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: 0, sessionStatus: async () => undefined }))
    // When the status query rejects instead of returning no data.
    const failed = await observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: 0, sessionStatus: async () => { throw new Error("status transport failed") } }))
    // Then the nonterminal outcome is unchanged but diagnostics distinguish failure.
    expect(failed.kind).toBe("pending")
    expect(failed).not.toEqual(missing)
  })

  for (const route of ["read", "assistant", "helper"] as const) {
    it(`fix-6 redacts arbitrary structured payload fields on the ${route} error path`, async () => {
      // Given a verbose SDK payload with allowlisted diagnostics and private metadata.
      const error = { name: "APIError", message: "provider unavailable", statusCode: 503, headers: "PRIVATE_HEADERS", body: "PRIVATE_BODY", url: "PRIVATE_URL", prompt: "PRIVATE_PROMPT", source: "PRIVATE_SOURCE", metadata: "PRIVATE_META", request: "PRIVATE_REQUEST", response: "PRIVATE_RESPONSE", token: "PRIVATE_TOKEN" }
      const sdk = createFakeSdk()
      if (route === "read") sdk.setTurnFailure(error)
      if (route === "assistant") sdk.seedMessages(CHILD_SESSION_ID, [makeMessage(makeAssistant("msg-error", { time: { created: 0, completed: 1 }, error }), [])])
      // When converting the error into diagnostic text.
      const result = route === "helper" ? errorText(error) : await observeDispatch(baseRequest(sdk, createFakeClock(), { waitBudgetMs: 0 }))
      const text = typeof result === "string" ? result : result.kind === "failed" ? result.error : result.kind === "unknown" ? result.reason : ""
      // Then only allowlisted fields reach the caller.
      expect(text).toContain("APIError")
      expect(text).toContain("503")
      expect(text).not.toContain("PRIVATE_")
    })
  }

  for (const error of ["429 rate limited", { message: "429 rate limited" }]) {
    it(`fix-8 retries compatible ${typeof error} errors when structured retryability is absent`, async () => {
      // Given a completed error with explicit compatible text but no structured flag.
      const sdk = createFakeSdk()
      sdk.seedMessages(CHILD_SESSION_ID, [makeMessage(makeAssistant("msg-error", { time: { created: 0, completed: 1 }, error }), [])])
      // When classifying the error.
      const result = await observeDispatch(baseRequest(sdk, createFakeClock(), { waitBudgetMs: 0 }))
      // Then compatibility retryability is reachable.
      expect(result).toMatchObject({ kind: "failed", retryable: true })
    })
  }

  it("fix-8 preserves explicit false retryability despite compatible error text", async () => {
    // Given an authoritative host flag contradicting the text compatibility fallback.
    const sdk = createFakeSdk()
    sdk.seedMessages(CHILD_SESSION_ID, [makeMessage(makeAssistant("msg-error", { time: { created: 0, completed: 1 }, error: { name: "APIError", data: { message: "429 rate limited", isRetryable: false } } }), [])])
    // When classifying.
    const result = await observeDispatch(baseRequest(sdk, createFakeClock(), { waitBudgetMs: 0 }))
    // Then explicit false remains authoritative.
    expect(result).toMatchObject({ kind: "failed", retryable: false })
  })

  for (const status of ["running", "pending"] as const) {
    it(`fix-9 does not complete a stop message when a real tool part is ${status}`, async () => {
      // Given a tool call from the neutral snapshot; finish/completed impose no type restriction.
      const tool: FixtureToolPart = { id: "prt-tool", type: "tool", tool: "read", state: status === "running" ? { status, time: { start: 0 } } : { status } }
      const sdk = createFakeSdk()
      const info = makeAssistant("msg-final", { finish: "stop", time: { created: 0, completed: 1 } })
      const messages = [{ info, parts: [makeText("report"), tool] }]
      sdk.readTurn = async (input) => ({ ok: true, value: buildHostTurnSnapshot(messages, input.sessionID, input.requestMessageID) })
      // When observing the final step.
      const result = await observeDispatch(baseRequest(sdk, createFakeClock(), { waitBudgetMs: 0 }))
      // Then unfinished tool work blocks report credit.
      expect(result.kind).toBe("pending")
    })
  }
  it("returns completed with the newest final stop text, ignoring tool steps and unrelated messages", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeUserMessage("msg-other-user", CHILD_SESSION_ID),
      makeMessage(makeAssistant("msg-tool", { time: { created: 1000, completed: 1500 }, finish: "tool-calls" }), [
        makeText("intermediate tool result"),
      ]),
      makeMessage(makeAssistant("msg-active", { time: { created: 2000 } }), [makeText("thinking...")]),
      makeMessage(
        makeAssistant("msg-final", { time: { created: 3000, completed: 3500 }, finish: "stop" }),
        [makeText("final report")],
      ),
      // Unrelated session/parentID
      makeMessage(
        makeAssistant("msg-wrong-parent", { parentID: "msg-other", time: { created: 4000, completed: 4500 }, finish: "stop" }),
        [makeText("wrong")],
      ),
      makeMessage(
        { ...makeAssistant("msg-wrong-session", { time: { created: 5000, completed: 5500 }, finish: "stop" }), sessionID: "ses_other" },
        [makeText("wrong session")],
      ),
      // Injected journal text in the matching step must not poison text
      makeMessage(makeAssistant("msg-final", { time: { created: 3000, completed: 3500 }, finish: "stop" }), [
        makeText("final report"),
        makeText("journal", { injected: true }),
      ]),
    ])

    const result = await runObservation(sdk, clock)

    expect(result).toEqual({ kind: "completed", text: "final report" })
    expect(sdk.calls.filter((c) => c.method === "readTurn").length).toBe(1)
    expect(sdk.calls.some((c) => c.method === "abort")).toBe(false)
    for (const call of sdk.calls) {
      if (typeof call.input === "object" && call.input !== null && "directory" in call.input) {
        expect((call.input as { directory?: string }).directory).toBe(FAKE_DIRECTORY)
      }
    }
  })

  it("yields pending when the newest matching step is an active tool-calls step", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-tool", { time: { created: 1000, completed: 1500 }, finish: "tool-calls" }), [
        makeText("intermediate"),
      ]),
      makeMessage(makeAssistant("msg-active", { time: { created: 2000 } }), [makeText("still working")]),
    ])

    const result = await runObservation(sdk, clock)

    expect(result.kind).toBe("pending")
    expect(sdk.calls.filter((c) => c.method === "readTurn").length).toBeGreaterThanOrEqual(2)
  })

  it("yields pending when a completed tool-calls step is followed by a newer active step at expiry", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-tool", { time: { created: 1000, completed: 1500 }, finish: "tool-calls" }), [
        makeText("intermediate text"),
      ]),
      makeMessage(makeAssistant("msg-active", { time: { created: 2000 } }), [makeText("still active")]),
    ])

    const result = await runObservation(sdk, clock, { waitBudgetMs: 10 })

    expect(result.kind).toBe("pending")
  })

  it("does not credit intermediate text with a completed time as success", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-intermediate", { time: { created: 1000, completed: 1500 }, finish: "tool-calls" }), [
        makeText("looks final but is not"),
      ]),
    ])

    const result = await runObservation(sdk, clock, { waitBudgetMs: 10 })

    expect(result.kind).not.toBe("completed")
  })

  it("returns unknown for a final length finish", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-length", { time: { created: 1000, completed: 1500 }, finish: "length" }), [
        makeText("partial"),
      ]),
    ])

    const result = await runObservation(sdk, clock)

    expect(result.kind).toBe("unknown")
  })

  it("returns unknown when finish is absent on a completed message", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-no-finish", { time: { created: 1000, completed: 1500 } }), [makeText("text")]),
    ])

    const result = await runObservation(sdk, clock)

    expect(result.kind).toBe("unknown")
  })

  it("classifies MessageAbortedError with completed time as cancelled even with partial text", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(
        makeAssistant("msg-abort", {
          time: { created: 1000, completed: 1500 },
          finish: "stop",
          error: { name: "MessageAbortedError", data: { message: "aborted" } },
        }),
        [makeText("partial text")],
      ),
    ])

    const result = await runObservation(sdk, clock)

    expect(result).toEqual({ kind: "cancelled" })
  })

  it("classifies ApiError as failed and exposes retryability", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(
        makeAssistant("msg-error", {
          time: { created: 1000, completed: 1500 },
          error: { name: "APIError", data: { message: "payment required", statusCode: 402, isRetryable: true } },
        }),
        [makeText("partial")],
      ),
    ])

    const result = await runObservation(sdk, clock)

    expect(result.kind).toBe("failed")
    if (result.kind === "failed") {
      expect(result.retryable).toBe(true)
    }
  })

  it("returns pending for busy/retry session status without final evidence", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const result = await runObservation(
      sdk,
      clock,
      {
        waitBudgetMs: 20,
        sessionStatus: async () => ({ status: "busy" }),
      },
    )

    expect(result.kind).toBe("pending")
    if (result.kind === "pending") {
      expect(result.diagnostics?.status).toBe("busy")
    }
  })

  it("returns pending within startup grace when no assistant message exists", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const result = await runObservation(sdk, clock, { waitBudgetMs: 9 })

    expect(result.kind).toBe("pending")
  })

  it("returns unknown after startup grace with no liveness signal", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const result = await runObservation(sdk, clock, { waitBudgetMs: 11 })

    expect(result.kind).toBe("unknown")
  })

  it("returns unknown when the session status is idle after startup grace", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const result = await runObservation(
      sdk,
      clock,
      {
        waitBudgetMs: 11,
        sessionStatus: async () => ({ status: "idle" }),
      },
    )

    expect(result.kind).toBe("unknown")
  })

  it("returns unknown when get returns nothing (missing session) and grace expired", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const result = await runObservation(sdk, clock, { waitBudgetMs: 11 })

    expect(result.kind).toBe("unknown")
    expect(result.kind === "failed" || (result.kind === "unknown" && result.reason.length > 0)).toBe(true)
  })

  it("returns unknown with reason on messages transport rejection and ends cleanly", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.setTurnFailure(new Error("network down"))

    const result = await runObservation(sdk, clock)

    expect(result.kind).toBe("unknown")
    if (result.kind === "unknown") {
      expect(result.reason).toBe("unrecognized provider error")
    }
    expect(sdk.calls.filter((c) => c.method === "readTurn").length).toBe(1)
  })

  it("reads immediately, polls at 2000ms, and does a final read at expiry", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const promise = observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: POLL_INTERVAL_MS + 10 }))
    await advanceClockTo(clock, POLL_INTERVAL_MS + 10)
    await promise

    const messagesCalls = sdk.calls.filter((c) => c.method === "readTurn")
    expect(messagesCalls.length).toBe(3) // t=0, t=POLL_INTERVAL, t=expiry
  })

  it("short-circuits before window expiry on completed result and makes no extra polls", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-final", { time: { created: 1000, completed: 1500 }, finish: "stop" }), [
        makeText("done"),
      ]),
    ])

    const result = await runObservation(sdk, clock, { waitBudgetMs: 100 })

    expect(result).toEqual({ kind: "completed", text: "done" })
    expect(sdk.calls.filter((c) => c.method === "readTurn").length).toBe(1)
  })

  it("disposes timers so advancing clock after expiry resolves no pending sleepers", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const promise = observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: 10 }))
    await Promise.resolve()
    clock.advance(10)
    await promise

    let woke = false
    const sleeper = clock.sleep(1_000)
    sleeper.then(() => {
      woke = true
    })
    clock.advance(1_000)
    await sleeper
    expect(woke).toBe(true) // sanity: clock still works

    // After the observer returned, there should be no leftover sleeper that
    // fires on a subsequent advance. We verify by ensuring no stray calls.
    const before = sdk.calls.length
    clock.advance(10_000)
    expect(sdk.calls.length).toBe(before)
  })

  it("returns pending with aborted diagnostic when req.signal aborts mid-observation", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    const controller = new AbortController()

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const promise = observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: 100, signal: controller.signal }))
    await Promise.resolve()
    clock.advance(POLL_INTERVAL_MS / 2)
    controller.abort()
    await Promise.resolve()
    clock.advance(POLL_INTERVAL_MS)

    const result = await promise

    expect(result).toEqual({ kind: "pending", diagnostics: { aborted: true } })
    expect(sdk.calls.some((c) => c.method === "abort")).toBe(false)
  })

  it("aborts immediately under the production 1800000 ms wait budget", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    const controller = new AbortController()

    sdk.seedMessages(CHILD_SESSION_ID, [])

    const promise = observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: PRODUCTION_WAIT_BUDGET_MS, signal: controller.signal }))
    await Promise.resolve()
    clock.advance(POLL_INTERVAL_MS / 2)
    controller.abort()
    await Promise.resolve()
    clock.advance(POLL_INTERVAL_MS)

    const result = await promise

    expect(result).toEqual({ kind: "pending", diagnostics: { aborted: true } })
    expect(sdk.calls.some((c) => c.method === "abort")).toBe(false)
  })

  it("classifies hostile message shapes without crashing", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-null-parts", { time: { created: 1000, completed: 1500 }, finish: "stop" }), null),
      makeMessage({ id: "msg-missing-time", sessionID: CHILD_SESSION_ID, role: "assistant", parentID: REQUEST_MESSAGE_ID }, [makeText("x")]),
      makeMessage(makeAssistant("msg-unknown-finish", { time: { created: 2000, completed: 2500 }, finish: "weird" }), [makeText("x")]),
      makeMessage(
        makeAssistant("msg-plain-error", {
          time: { created: 3000, completed: 3500 },
          error: "plain string error",
        }),
        [makeText("x")],
      ),
    ])

    const result = await runObservation(sdk, clock)

    // Newest is the plain-error message; plain string errors classify as failed.
    expect(result.kind).toBe("failed")
  })

  it("D1: cancels the in-flight timeout sleeper when the read wins", async () => {
    const sdk = createFakeSdk()
    const clock = createCountingClock(0)

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-final", { time: { created: 1000, completed: 2000 }, finish: "stop" }), [makeText("done")]),
    ])

    const outcome = await observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: 50 }))

    expect(outcome).toEqual({ kind: "completed", text: "done" })
    expect(clock.pendingSleepCount).toBe(0)
  })

  it("D1: does not leak an unhandled rejection when the SDK read rejects after the timeout wins", async () => {
    let rejectMessages: (err: Error) => void = () => {}
    const sdk = createCustomPort(() => new Promise<never>((_, reject) => {
      rejectMessages = reject
    }))
    const clock = createRealisticClock(0)

    const promise = observeDispatch({
      ...baseRequest(sdk as unknown as FakeHost, clock, { waitBudgetMs: 50, startupGraceMs: 10 }),
    })
    clock.advance(50)
    const outcome = await promise

    expect(outcome.kind).toBe("unknown")

    rejectMessages(new Error("late transport failure"))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it("D1: does not leak an unhandled rejection when the read wins and the signal aborts the sleep", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    const controller = new AbortController()

    sdk.seedMessages(CHILD_SESSION_ID, [
      makeMessage(makeAssistant("msg-active", { time: { created: 1000 } }), [makeText("working")]),
    ])

    const promise = observeDispatch(baseRequest(sdk, clock, { waitBudgetMs: 100, signal: controller.signal }))
    await Promise.resolve()
    controller.abort()

    const outcome = await promise
    expect(outcome).toEqual({ kind: "pending", diagnostics: { aborted: true } })
  })

  it("D2: returns pending when the final read times out after observing durable progress", async () => {
    let calls = 0
    const sdk = createCustomPort(async (input) => {
      calls++
      if (calls === 1) {
        return {
          ok: true,
          value: buildHostTurnSnapshot([makeMessage(makeAssistant("msg-active", { time: { created: 1000 } }), [makeText("still working")])], input.sessionID, input.requestMessageID),
        }
      }
      return new Promise<never>(() => {})
    })
    const clock = createRealisticClock(0)

    const outcome = await observeDispatch({
      ...baseRequest(sdk as unknown as FakeHost, clock, { waitBudgetMs: 50, startupGraceMs: 10 }),
    })

    expect(outcome.kind).toBe("pending")
  })

  it("D2: waitBudgetMs=0 performs one snapshot read and classifies its result", async () => {
    const sdk = createCustomPort(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      return {
        ok: true,
        value: buildHostTurnSnapshot([makeMessage(makeAssistant("msg-final", { time: { created: 1000, completed: 2000 }, finish: "stop" }), [makeText("snapshot result")])], input.sessionID, input.requestMessageID),
      }
    })
    const clock = createRealisticClock(0)

    const outcome = await observeDispatch({
      ...baseRequest(sdk as unknown as FakeHost, clock, { waitBudgetMs: 0, startupGraceMs: 10 }),
    })

    expect(outcome).toEqual({ kind: "completed", text: "snapshot result" })
  })

  it("D2: returns pending when the final read times out after a tool-calls step", async () => {
    let calls = 0
    const sdk = createCustomPort(async (input) => {
      calls++
      if (calls === 1) {
        return {
          ok: true,
          value: buildHostTurnSnapshot([makeMessage(makeAssistant("msg-tool", { time: { created: 1000, completed: 1500 }, finish: "tool-calls" }), [makeText("tool output")])], input.sessionID, input.requestMessageID),
        }
      }
      return new Promise<never>(() => {})
    })
    const clock = createRealisticClock(0)

    const outcome = await observeDispatch({
      ...baseRequest(sdk as unknown as FakeHost, clock, { waitBudgetMs: 50, startupGraceMs: 10 }),
    })

    expect(outcome.kind).toBe("pending")
  })

  it("round3-H reports a non-abort clock failure as unknown, never aborted", async () => {
    const sdk = createFakeSdk()
    let sleepCalls = 0
    const clock: Clock = {
      now: () => 0,
      sleep: () => {
        sleepCalls++
        if (sleepCalls >= 2) return Promise.reject(new Error("clock hardware failure"))
        return new Promise(() => {})
      },
    }
    sdk.seedMessages(CHILD_SESSION_ID, [])
    const outcome = await observeDispatch({ ...baseRequest(sdk, clock, { waitBudgetMs: 20, startupGraceMs: 10 }) })
    expect(outcome.kind).toBe("unknown")
    if (outcome.kind === "unknown") expect(outcome.reason).toContain("clock failed")
  })
})

function toolPart(tool: string, state: FixtureToolPart["state"], id = "prt-tool"): FixtureToolPart {
  return { type: "tool", id, tool, state }
}

async function advanceUntilSettled(
  clock: Clock & { advance(ms: number): void },
  observed: Promise<unknown>,
  stepMs = 10_000,
  capMs = 2_000_000,
): Promise<void> {
  let settled = false
  void observed.then(() => { settled = true }, () => { settled = true })
  let advanced = 0
  while (!settled && advanced < capMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    clock.advance(stepMs)
    advanced += stepMs
  }
}

function inFlightToolMessage(parts: ReadonlyArray<FixturePart>, created = 0): FixtureMessage {
  return makeMessage(makeAssistant("msg-active", { time: { created } }), parts)
}

describe("D1 host-stop terminal convergence (O3)", () => {
  it("keeps pending at 9999ms quiet and cancels at the 10000ms IDLE_CONFIRM boundary", async () => {
    for (const [age, expected] of [[9_999, "pending"], [10_000, "cancelled"]] as const) {
      const sdk = createFakeSdk()
      const clock = createFakeClock(age)
      sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([makeText("working")])])
      const result = await observeDispatch(baseRequest(sdk, clock, {
        waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => ({ status: "idle" }),
      }))
      expect(result.kind).toBe(expected)
    }
  })

  it("cancels with the superseded reason when the request message is superseded by a newer message and the child session went idle", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(20_000)
    const stale = inFlightToolMessage([makeText("working")])
    let calls = 0
    sdk.readTurn = async (input) => {
      calls++
      return { ok: true, value: buildHostTurnSnapshot(calls === 1 ? [stale] : [stale, makeUserMessage("msg-newer", CHILD_SESSION_ID)], input.sessionID, input.requestMessageID) }
    }
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => ({ status: "idle" }),
    }))
    expect(result).toEqual({
      kind: "cancelled",
      hostStopped: true,
      reason: "child session became idle after request message was superseded before completion",
    })
  })

  it("returns the racing terminal from the post-idle read2 instead of cancelling", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(20_000)
    const stale = inFlightToolMessage([makeText("working")])
    const done = makeMessage(makeAssistant("msg-done", { time: { created: 10_500, completed: 10_500 }, finish: "stop" }), [makeText("done")])
    let calls = 0
    sdk.readTurn = async (input) => {
      calls++
      return { ok: true, value: buildHostTurnSnapshot(calls === 1 ? [stale] : [stale, done], input.sessionID, input.requestMessageID) }
    }
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => ({ status: "idle" }),
    }))
    expect(result).toEqual({ kind: "completed", text: "done" })
  })

  it("stays pending when read2 is not a messages result", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(20_000)
    const stale = inFlightToolMessage([makeText("working")])
    let calls = 0
    sdk.readTurn = async (input) => {
      calls++
      return calls === 1
        ? { ok: true, value: buildHostTurnSnapshot([stale], input.sessionID, input.requestMessageID) }
        : { ok: false, error: "read2 transport failure" }
    }
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => ({ status: "idle" }),
    }))
    expect(result.kind).toBe("pending")
  })

  it("stays pending when read2 shows newer activity (TOCTOU branch)", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(20_000)
    const stale = inFlightToolMessage([makeText("working")])
    const newer = makeMessage(makeAssistant("msg-active", { time: { created: 19_000 } }), [makeText("still working")])
    let calls = 0
    sdk.readTurn = async (input) => {
      calls++
      return { ok: true, value: buildHostTurnSnapshot(calls === 1 ? [stale] : [stale, newer], input.sessionID, input.requestMessageID) }
    }
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => ({ status: "idle" }),
    }))
    expect(result.kind).toBe("pending")
  })

  it("stays pending, never cancelled, when the status probe fails", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(20_000)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([makeText("working")])])
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => { throw new Error("status transport failed") },
    }))
    expect(result.kind).toBe("pending")
  })
})

describe("D2 stuck-tool soft-yield (O2)", () => {
  it("soft-yields a stuck running tool at the 300000ms threshold with health fields", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([
      toolPart("grep", { status: "running", input: {}, time: { start: 0 } }),
    ])])
    const observed = observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 1_800_000, startupGraceMs: 0, stalledSuspectMs: STALLED_SUSPECT_MS,
      sessionStatus: async () => ({ status: "busy" }),
    }))
    await advanceUntilSettled(clock, observed)
    const result = await observed
    expect(clock.now()).toBeLessThan(1_800_000)
    expect(result.kind).toBe("pending")
    if (result.kind !== "pending") throw new Error("expected pending")
    expect(result.diagnostics?.stalled_suspect).toBe(true)
    expect(result.diagnostics?.running_tool).toBe("grep")
    expect(result.diagnostics?.running_tool_ms).toBeGreaterThanOrEqual(STALLED_SUSPECT_MS)
    expect(result.diagnostics?.last_activity_ms).toBeGreaterThanOrEqual(STALLED_SUSPECT_MS)
    expect(result.diagnostics?.session_status).toBe("busy")
  })

  it("keeps the full wait budget on a pure reasoning turn with no running tool", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([makeText("thinking...")])])
    const observed = observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 1_800_000, startupGraceMs: 0,
      sessionStatus: async () => ({ status: "busy" }),
    }))
    await advanceUntilSettled(clock, observed)
    const result = await observed
    expect(clock.now()).toBeGreaterThanOrEqual(1_800_000)
    expect(result.kind).toBe("pending")
  })

  it("does not early-yield when recent activity keeps the quiet window short", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    const recentText = makeText("recent")
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([
      toolPart("grep", { status: "running", input: {}, time: { start: 0 } }),
      recentText,
    ], 290_000)])
    const observed = observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 400_000, startupGraceMs: 0,
      sessionStatus: async () => ({ status: "busy" }),
    }))
    await advanceUntilSettled(clock, observed)
    await observed
    expect(clock.now()).toBeGreaterThanOrEqual(400_000)
  })

  it("does not early-yield on a pending tool with no finite start", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(0)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([
      toolPart("grep", { status: "pending", input: {}, raw: "" }),
    ])])
    const observed = observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 400_000, startupGraceMs: 0,
      sessionStatus: async () => ({ status: "busy" }),
    }))
    await advanceUntilSettled(clock, observed)
    await observed
    expect(clock.now()).toBeGreaterThanOrEqual(400_000)
  })

  it("does not early-yield when the observation window is shorter than the threshold", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(1_000_000)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([
      toolPart("grep", { status: "running", input: {}, time: { start: 0 } }),
    ])])
    const observed = observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 200_000, startupGraceMs: 0,
      sessionStatus: async () => ({ status: "busy" }),
    }))
    await advanceUntilSettled(clock, observed)
    await observed
    expect(clock.now()).toBeGreaterThanOrEqual(1_200_000)
  })

  it("never early-yields on a waitBudgetMs=0 snapshot", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(300_000)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([
      toolPart("grep", { status: "running", input: {}, time: { start: 0 } }),
    ])])
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0,
      sessionStatus: async () => ({ status: "busy" }),
    }))
    expect(clock.now()).toBe(300_000)
    expect(result.kind).toBe("pending")
    if (result.kind === "pending") expect(result.diagnostics?.stalled_suspect).toBe(true)
  })
})

describe("classifier activity extraction", () => {
  it("selects the smallest-start running tool part", () => {
    const activity = extractMatchingActivity(buildHostTurnSnapshot([
      makeMessage(makeAssistant("msg-active", { time: { created: 0 } }), [
        toolPart("slow", { status: "running", input: {}, time: { start: 100 } }, "prt-slow"),
        toolPart("long", { status: "running", input: {}, time: { start: 50 } }, "prt-long"),
      ]),
    ], CHILD_SESSION_ID, REQUEST_MESSAGE_ID))
    expect(activity.runningTool).toBe("long")
    expect(activity.runningToolStartedAt).toBe(50)
  })

  it("falls back to the first running/pending part when no running part has a finite start", () => {
    const activity = extractMatchingActivity(buildHostTurnSnapshot([
      makeMessage(makeAssistant("msg-active", { time: { created: 0 } }), [
        toolPart("pendingTool", { status: "pending", input: {}, raw: "" }, "prt-pending"),
        toolPart("inf", { status: "running", input: {}, time: { start: Number.POSITIVE_INFINITY } }, "prt-inf"),
      ]),
    ], CHILD_SESSION_ID, REQUEST_MESSAGE_ID))
    expect(activity.runningTool).toBe("pendingTool")
    expect(activity.runningToolStartedAt).toBeUndefined()
  })

  it("drops a blank tool name but keeps its start", () => {
    const activity = extractMatchingActivity(buildHostTurnSnapshot([
      makeMessage(makeAssistant("msg-active", { time: { created: 0 } }), [
        toolPart("   ", { status: "running", input: {}, time: { start: 0 } }),
      ]),
    ], CHILD_SESSION_ID, REQUEST_MESSAGE_ID))
    expect(activity.runningTool).toBeUndefined()
    expect(activity.runningToolStartedAt).toBe(0)
  })

  it("counts a recently-completed tool's end timestamp as activity (Flaw 4)", () => {
    const activity = extractMatchingActivity(buildHostTurnSnapshot([
      makeMessage(makeAssistant("msg-active", { time: { created: 0 } }), [
        toolPart("grep", { status: "completed", input: {}, time: { start: 0, end: 290_000 } }),
      ]),
    ], CHILD_SESSION_ID, REQUEST_MESSAGE_ID))
    expect(activity.lastActivityAt).toBe(290_000)
  })

  it("counts a recent part-level activity timestamp (Flaw 4)", () => {
    const activity = extractMatchingActivity(buildHostTurnSnapshot([
      makeMessage(makeAssistant("msg-active", { time: { created: 0 } }), [
        { type: "text", text: "done", activityAt: 295_000 },
      ]),
    ], CHILD_SESSION_ID, REQUEST_MESSAGE_ID))
    expect(activity.lastActivityAt).toBe(295_000)
  })

  it("drops non-finite message and part timestamps", () => {
    const activity = extractMatchingActivity(buildHostTurnSnapshot([
      makeMessage(makeAssistant("msg-active", { time: { created: Number.POSITIVE_INFINITY, completed: Number.NaN } }), [
        makeText("x"),
      ]),
    ], CHILD_SESSION_ID, REQUEST_MESSAGE_ID))
    expect(activity.lastActivityAt).toBeUndefined()
  })

  it("drops an unknown host session_status string from the envelope diagnostics", async () => {
    const sdk = createFakeSdk()
    const clock = createFakeClock(20_000)
    sdk.seedMessages(CHILD_SESSION_ID, [inFlightToolMessage([makeText("working")])])
    const result = await observeDispatch(baseRequest(sdk, clock, {
      waitBudgetMs: 0, startupGraceMs: 0, sessionStatus: async () => ({ status: "paused" }),
    }))
    expect(result.kind).toBe("pending")
    if (result.kind === "pending") expect(result.diagnostics?.session_status).toBeUndefined()
  })
})

