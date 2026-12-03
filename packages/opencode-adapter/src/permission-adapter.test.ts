import { describe, expect, it } from "bun:test"

import {
  PermissionAskRegistry,
  type HostAskEventSink,
  type HostPendingPermission,
  type PermissionAskLedger,
} from "@janus-agent/agent-runtime"

import {
  GLOBAL_PERMISSION_LIST_UNAVAILABLE,
  MAX_RETRY_SCHEDULE_ENTRIES,
  PERMISSION_EVENT_BACKOFF_BASE_MS,
  PERMISSION_EVENT_BACKOFF_CAP_MS,
  RETRY_SCHEDULE_TTL_MS,
  RetrySchedule,
  createAskEventSink,
  createPermissionAdapter,
  normalizePermissionRequests,
  startPermissionEventLoop,
  type V2Event,
  type V2EventDomain,
  type V2PermissionDomain,
  type V2PermissionRequest,
} from "./permission-adapter.ts"

function request(overrides: Partial<V2PermissionRequest> = {}): V2PermissionRequest {
  return { id: "req_1", sessionID: "ses", action: "bash", resources: ["ls", "pwd"], ...overrides }
}

function permissionDomain(requests: V2PermissionRequest[]): V2PermissionDomain & { readonly calls: unknown[] } {
  const calls: unknown[] = []
  return {
    calls,
    async list(input) {
      calls.push({ method: "list", input })
      return requests
    },
    async reply(input) {
      calls.push({ method: "reply", input })
    },
  }
}

describe("permission adapter", () => {
  it("normalizes listForSession over ctx.permission.list({ sessionID })", async () => {
    const domain = permissionDomain([request({ metadata: { tool: "bash" } })])
    const adapter = createPermissionAdapter(domain)
    const result = await adapter.listForSession?.({ sessionID: "ses", directory: "/ws" })
    expect(result).toEqual({
      ok: true,
      value: [
        {
          id: "req_1",
          sessionID: "ses",
          permission: "bash",
          patterns: ["ls", "pwd"],
          metadata: { tool: "bash" },
        },
      ],
    })
    expect(domain.calls).toEqual([{ method: "list", input: { sessionID: "ses" } }])
  })

  it("fails the global list closed because V2 has no directory-scoped list", async () => {
    const adapter = createPermissionAdapter(permissionDomain([]))
    expect(await adapter.list({ directory: "/ws" })).toEqual({ ok: false, error: GLOBAL_PERMISSION_LIST_UNAVAILABLE })
  })

  it("maps list failures to ok:false", async () => {
    const adapter = createPermissionAdapter({
      async list() {
        throw new Error("list down")
      },
      async reply() {},
    })
    expect(await adapter.listForSession?.({ sessionID: "ses" })).toEqual({ ok: false, error: "list down" })
  })

  it("replies with the decision and message, returning true", async () => {
    const domain = permissionDomain([])
    const adapter = createPermissionAdapter(domain)
    expect(
      await adapter.reply({ sessionID: "ses", requestID: "req_1", reply: "always", message: "allow it", directory: "/ws" }),
    ).toEqual({ ok: true, value: true })
    expect(domain.calls).toEqual([
      { method: "reply", input: { sessionID: "ses", requestID: "req_1", decision: "always", message: "allow it" } },
    ])
  })

  it("omits the message field when the reply has none", async () => {
    const domain = permissionDomain([])
    const adapter = createPermissionAdapter(domain)
    await adapter.reply({ sessionID: "ses", requestID: "req_1", reply: "once" })
    expect(domain.calls).toEqual([
      { method: "reply", input: { sessionID: "ses", requestID: "req_1", decision: "once" } },
    ])
  })

  it("maps reply failures to ok:false", async () => {
    const adapter = createPermissionAdapter({
      async list() {
        return []
      },
      async reply() {
        throw new Error("reply down")
      },
    })
    expect(await adapter.reply({ sessionID: "ses", requestID: "req_1", reply: "reject" })).toEqual({
      ok: false,
      error: "reply down",
    })
  })

  it("normalizes permission requests in one place", () => {
    expect(normalizePermissionRequests([request({ metadata: { a: 1 } })])).toEqual([
      { id: "req_1", sessionID: "ses", permission: "bash", patterns: ["ls", "pwd"], metadata: { a: 1 } },
    ])
  })
})

function spySink() {
  const asked: unknown[] = []
  const replied: unknown[] = []
  const deleted: string[] = []
  const sink: HostAskEventSink = {
    onAsked(input, now) {
      asked.push({ input, now })
    },
    onReplied(requestID, now) {
      replied.push({ requestID, now })
    },
    async onSessionDeleted(sessionID) {
      deleted.push(sessionID)
    },
  }
  return { sink, asked, replied, deleted }
}

function emptyRegistry(): { registry: PermissionAskLedger; reconciles: unknown[] } {
  const reconciles: unknown[] = []
  const registry = {
    reconcileWithPull(
      directory: string,
      pulled: ReadonlyArray<HostPendingPermission>,
      pullStartedAt: number,
      now: number,
      scope?: { readonly sessionID?: string },
    ) {
      reconciles.push({ directory, pulled, pullStartedAt, now, scope })
    },
    getActive() {
      return []
    },
  } as unknown as PermissionAskLedger
  return { registry, reconciles }
}

/** An event stream that yields the given events then ends. */
function fixedEvents(events: V2Event[]): V2EventDomain {
  return {
    subscribe() {
      return {
        [Symbol.asyncIterator]() {
          let index = 0
          return {
            async next(): Promise<IteratorResult<V2Event>> {
              const event = events[index]
              index += 1
              return event === undefined ? { done: true, value: undefined } : { done: false, value: event }
            },
          }
        },
      }
    },
  }
}

/** Sleep seam that stops the loop after the first backoff delay. */
function stopAfterFirstSleep(getLoop: () => { stop(): void }, delays: number[]) {
  return async (ms: number): Promise<void> => {
    delays.push(ms)
    getLoop().stop()
  }
}

describe("permission event loop normalization", () => {
  const askedEvent: V2Event = {
    type: "permission.asked",
    created: 1,
    location: { directory: "/ext" },
    data: { id: "req_1", sessionID: "ses", action: "bash", resources: ["ls", "pwd"] },
  }
  const repliedEvent: V2Event = {
    type: "permission.replied",
    created: 2,
    data: { sessionID: "ses", requestID: "req_1", reply: "once" },
  }
  const deletedEvent: V2Event = { type: "session.deleted", created: 3, data: { sessionID: "ses" } }

  it("maps permission.asked/replied and session.deleted verbatim", async () => {
    const { sink, asked, replied, deleted } = spySink()
    const { registry } = emptyRegistry()
    const delays: number[] = []
    let loop!: { stop(): void; done: Promise<void> }
    loop = startPermissionEventLoop({
      event: fixedEvents([askedEvent, repliedEvent, deletedEvent]),
      permission: permissionDomain([]),
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/fallback",
      now: () => 42,
      sleep: stopAfterFirstSleep(() => loop, delays),
    })
    await loop.done
    expect(asked).toEqual([
      {
        input: { requestID: "req_1", sessionID: "ses", directory: "/ext", permission: "bash", patterns: ["ls", "pwd"] },
        now: 42,
      },
    ])
    expect(replied).toEqual([{ requestID: "req_1", now: 42 }])
    expect(deleted).toEqual(["ses"])
  })

  it("falls back to the workspace directory when the event carries no location", async () => {
    const { sink, asked } = spySink()
    const { registry } = emptyRegistry()
    const delays: number[] = []
    let loop!: { stop(): void; done: Promise<void> }
    loop = startPermissionEventLoop({
      event: fixedEvents([{ type: "permission.asked", data: { id: "r", sessionID: "s", action: "read", resources: ["x"] } }]),
      permission: permissionDomain([]),
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/fallback",
      sleep: stopAfterFirstSleep(() => loop, delays),
    })
    await loop.done
    expect((asked[0] as { input: { directory: string } }).input.directory).toBe("/fallback")
  })

  it("keeps consuming after a throwing per-event handler", async () => {
    const replied: unknown[] = []
    const sink: HostAskEventSink = {
      onAsked() {
        throw new Error("handler boom")
      },
      onReplied(requestID, now) {
        replied.push({ requestID, now })
      },
      async onSessionDeleted() {},
    }
    const { registry } = emptyRegistry()
    const delays: number[] = []
    let loop!: { stop(): void; done: Promise<void> }
    loop = startPermissionEventLoop({
      event: fixedEvents([askedEvent, repliedEvent]),
      permission: permissionDomain([]),
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/f",
      now: () => 7,
      sleep: stopAfterFirstSleep(() => loop, delays),
    })
    await loop.done
    expect(replied).toEqual([{ requestID: "req_1", now: 7 }])
  })

  it("feeds session.retry.scheduled and clears it on session.idle", async () => {
    const { sink } = spySink()
    const { registry } = emptyRegistry()
    const retrySchedule = new RetrySchedule()
    const delays: number[] = []
    let loop!: { stop(): void; done: Promise<void> }
    loop = startPermissionEventLoop({
      event: fixedEvents([
        { type: "session.retry.scheduled", created: 5, data: { sessionID: "ses", at: 5 } },
        { type: "session.idle", created: 6, data: { sessionID: "ses" } },
      ]),
      permission: permissionDomain([]),
      sink,
      askRegistry: registry,
      retrySchedule,
      fallbackDirectory: "/f",
      sleep: stopAfterFirstSleep(() => loop, delays),
    })
    await loop.done
    expect(retrySchedule.isRetrying("ses", 5)).toBe(false)
  })
})

function askEvent(id: string, sessionID: string): V2Event {
  return {
    type: "permission.asked",
    location: { directory: "/ws" },
    data: { id, sessionID, action: "bash", resources: ["ls"] },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const limit = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > limit) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function deadline(label: string, ms: number): Promise<string> {
  return new Promise((resolve) => setTimeout(() => resolve(label), ms))
}

/**
 * A lazy-start V2 event bus mirroring the host stream: `subscribe()` and
 * `[Symbol.asyncIterator]()` only set up state; the stream starts (and begins
 * receiving events) on the FIRST `next()` of each subscription. An event emitted
 * to a subscription that has not started is lost, as with the host SSE stream.
 */
function createLazyEventBus(log: string[] = []) {
  interface Waiter {
    resolve(result: IteratorResult<V2Event>): void
    reject(error: unknown): void
  }
  interface Subscription {
    readonly index: number
    started: boolean
    failure?: Error
    waiter?: Waiter
    readonly queue: V2Event[]
  }
  const subscriptions: Subscription[] = []
  const startedGates = new Map<number, { promise: Promise<void>; open(): void }>()

  function gate(index: number) {
    let entry = startedGates.get(index)
    if (entry === undefined) {
      let open: () => void = () => {}
      const promise = new Promise<void>((resolve) => {
        open = resolve
      })
      entry = { promise, open }
      startedGates.set(index, entry)
    }
    return entry
  }

  const domain: V2EventDomain = {
    subscribe(options) {
      const subscription: Subscription = { index: subscriptions.length, started: false, queue: [] }
      subscriptions.push(subscription)
      const signal = options?.signal
      return {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<V2Event>> {
              if (!subscription.started) {
                subscription.started = true
                log.push(`start:${subscription.index}`)
                gate(subscription.index).open()
              }
              if (subscription.failure !== undefined) throw subscription.failure
              const queued = subscription.queue.shift()
              if (queued !== undefined) return { done: false, value: queued }
              if (signal?.aborted === true) return { done: true, value: undefined }
              return new Promise<IteratorResult<V2Event>>((resolve, reject) => {
                subscription.waiter = { resolve, reject }
                signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true })
              })
            },
          }
        },
      }
    },
  }

  return {
    domain,
    /** Resolves once subscription `index` has issued its first `next()`. */
    started(index: number): Promise<void> {
      return gate(index).promise
    },
    /** Deliver to every started subscription; unstarted ones lose the event. */
    emit(event: V2Event): void {
      for (const subscription of subscriptions) {
        if (!subscription.started || subscription.failure !== undefined) continue
        const waiter = subscription.waiter
        if (waiter !== undefined) {
          subscription.waiter = undefined
          waiter.resolve({ done: false, value: event })
        } else {
          subscription.queue.push(event)
        }
      }
    },
    /** Drop subscription `index`: its pending or next `next()` rejects. */
    fail(index: number): void {
      const subscription = subscriptions[index]
      if (subscription === undefined) throw new Error(`no subscription ${index}`)
      subscription.failure = new Error("stream dropped")
      const waiter = subscription.waiter
      subscription.waiter = undefined
      waiter?.reject(subscription.failure)
    },
  }
}

describe("permission event loop resilience", () => {
  function throwingDomain(onSubscribe: () => void): V2EventDomain {
    return {
      subscribe() {
        onSubscribe()
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<V2Event>> {
                throw new Error("stream dropped")
              },
            }
          },
        }
      },
    }
  }

  it("resubscribes with doubling backoff up to the cap", async () => {
    const { sink } = spySink()
    const { registry } = emptyRegistry()
    const delays: number[] = []
    let subscriptions = 0
    let loop!: { stop(): void; done: Promise<void> }
    loop = startPermissionEventLoop({
      event: throwingDomain(() => {
        subscriptions += 1
      }),
      permission: permissionDomain([]),
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/f",
      sleep: async (ms) => {
        delays.push(ms)
        if (delays.length >= 6) loop.stop()
      },
    })
    await loop.done
    expect(subscriptions).toBeGreaterThanOrEqual(6)
    expect(delays).toEqual([
      PERMISSION_EVENT_BACKOFF_BASE_MS,
      PERMISSION_EVENT_BACKOFF_BASE_MS * 2,
      PERMISSION_EVENT_BACKOFF_BASE_MS * 4,
      PERMISSION_EVENT_BACKOFF_BASE_MS * 8,
      PERMISSION_EVENT_BACKOFF_BASE_MS * 16,
      PERMISSION_EVENT_BACKOFF_CAP_MS,
    ])
  })

  it("reconciles the registry for active sessions on reconnect", async () => {
    const { sink, asked } = spySink()
    const { registry, reconciles } = emptyRegistry()
    const pulled = request({ id: "req_backfill", sessionID: "ses" })
    let letListResolve: () => void = () => {}
    const listed = new Promise<void>((resolve) => {
      letListResolve = resolve
    })
    const permission: V2PermissionDomain = {
      async list(input) {
        if (input.sessionID === "ses") letListResolve()
        return [pulled]
      },
      async reply() {},
    }
    const bus = createLazyEventBus()
    const loop = startPermissionEventLoop({
      event: bus.domain,
      permission,
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/ws",
      now: () => 10,
      sleep: async () => {},
    })
    await bus.started(0)
    bus.emit(askEvent("req_1", "ses"))
    await waitFor(() => asked.length > 0)
    bus.fail(0)
    await listed
    await waitFor(() => reconciles.length > 0)
    loop.stop()
    await loop.done
    expect(reconciles).toEqual([
      {
        directory: "/ws",
        pulled: [normalizePermissionRequests([pulled])[0]],
        pullStartedAt: 10,
        now: 10,
        scope: { sessionID: "ses" },
      },
    ])
  })

  it("starts the reconnect stream before the reconnect pull completes", async () => {
    const log: string[] = []
    const registry = new PermissionAskRegistry()
    const sink = createAskEventSink(registry, { async deleteByJobId() {} })
    const bus = createLazyEventBus(log)
    let pullCompleted: () => void = () => {}
    const pullDone = new Promise<void>((resolve) => {
      pullCompleted = resolve
    })
    const permission: V2PermissionDomain = {
      async list() {
        log.push("pull:begin")
        // The host answers the pull only once the stream has actually started
        // (first `next()`); a loop that awaits the pull before consuming the
        // stream never lets the second subscription start and deadlocks here.
        await bus.started(1)
        log.push("pull:end")
        pullCompleted()
        return [{ id: "req_a", sessionID: "ses_a", action: "bash", resources: ["ls"] }]
      },
      async reply() {},
    }
    const loop = startPermissionEventLoop({
      event: bus.domain,
      permission,
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/ws",
      now: () => 1000,
      sleep: async () => {},
    })
    await bus.started(0)
    bus.emit(askEvent("req_a", "ses_a"))
    await waitFor(() => registry.getHistory("req_a") !== undefined)
    bus.fail(0)
    expect(await Promise.race([pullDone.then(() => "completed"), deadline("deadlocked", 1500)])).toBe("completed")
    loop.stop()
    await loop.done
    expect(log.indexOf("start:1")).toBeGreaterThanOrEqual(0)
    expect(log.indexOf("start:1")).toBeLessThan(log.indexOf("pull:end"))
    expect(log.indexOf("start:1")).toBeLessThan(log.indexOf("pull:begin"))
  })

  it("scopes reconnect pulls per tracked session so neither session evicts the other", async () => {
    const registry = new PermissionAskRegistry()
    const sink = createAskEventSink(registry, { async deleteByJobId() {} })
    const listed: string[] = []
    const permission: V2PermissionDomain = {
      async list(input) {
        listed.push(input.sessionID)
        return [{ id: `req_${input.sessionID.slice(-1)}`, sessionID: input.sessionID, action: "bash", resources: ["ls"] }]
      },
      async reply() {},
    }
    const bus = createLazyEventBus()
    const loop = startPermissionEventLoop({
      event: bus.domain,
      permission,
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/ws",
      now: () => 1000,
      sleep: async () => {},
    })
    await bus.started(0)
    bus.emit(askEvent("req_a", "ses_a"))
    bus.emit(askEvent("req_b", "ses_b"))
    await waitFor(() => registry.getHistory("req_a") !== undefined && registry.getHistory("req_b") !== undefined)
    bus.fail(0)
    await waitFor(() => listed.length >= 2)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    loop.stop()
    await loop.done
    expect(listed.sort()).toEqual(["ses_a", "ses_b"])
    expect(registry.getActive("/ws").map((entry) => entry.requestID).sort()).toEqual(["req_a", "req_b"])
  })

  it("delivers an ask raised while the reconnect pull is in flight", async () => {
    const registry = new PermissionAskRegistry()
    const sink = createAskEventSink(registry, { async deleteByJobId() {} })
    const bus = createLazyEventBus()
    let clock = 100
    let releasePull: () => void = () => {}
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve
    })
    let markPullStarted: () => void = () => {}
    const pullStarted = new Promise<void>((resolve) => {
      markPullStarted = resolve
    })
    const permission: V2PermissionDomain = {
      async list(input) {
        if (input.sessionID === "ses_a") {
          markPullStarted()
          await pullGate
        }
        return []
      },
      async reply() {},
    }
    const loop = startPermissionEventLoop({
      event: bus.domain,
      permission,
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/ws",
      now: () => clock,
      sleep: async () => {},
    })
    await bus.started(0)
    bus.emit(askEvent("req_a", "ses_a"))
    await waitFor(() => registry.getHistory("req_a") !== undefined)
    clock = 200
    bus.fail(0)
    await pullStarted
    // The reconnect stream is consuming while the pull is in flight, so this
    // ask is delivered to the registry (firstSeenAt 300 >= pullStartedAt 200).
    clock = 300
    bus.emit(askEvent("req_new", "ses_a"))
    releasePull()
    await waitFor(() => registry.getHistory("req_new") !== undefined)
    await waitFor(() => !registry.getActive("/ws").some((entry) => entry.requestID === "req_a"))
    loop.stop()
    await loop.done
    const active = registry.getActive("/ws").map((entry) => entry.requestID)
    expect(active).toContain("req_new")
    // The pre-pull ask absent from the pull snapshot is the one evicted.
    expect(active).not.toContain("req_a")
  })

  it("does not stack reconcile runs across reconnects while a pull stalls", async () => {
    const registry = new PermissionAskRegistry()
    const sink = createAskEventSink(registry, { async deleteByJobId() {} })
    const bus = createLazyEventBus()
    let concurrent = 0
    let maxConcurrent = 0
    let pulls = 0
    let releasePulls: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releasePulls = resolve
    })
    const permission: V2PermissionDomain = {
      async list() {
        pulls += 1
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        await gate
        concurrent -= 1
        return [{ id: "req_a", sessionID: "ses_a", action: "bash", resources: ["ls"] }]
      },
      async reply() {},
    }
    const loop = startPermissionEventLoop({
      event: bus.domain,
      permission,
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/ws",
      now: () => 1000,
      sleep: async () => {},
    })
    await bus.started(0)
    bus.emit(askEvent("req_a", "ses_a"))
    await waitFor(() => registry.getHistory("req_a") !== undefined)
    bus.fail(0)
    await bus.started(1)
    await waitFor(() => pulls >= 1)
    bus.fail(1)
    await bus.started(2)
    bus.fail(2)
    await bus.started(3)
    expect(maxConcurrent).toBe(1)
    expect(pulls).toBe(1)
    releasePulls()
    // Coalesced follow-up: the reconnects that arrived mid-pull run one more pull.
    await waitFor(() => pulls >= 2)
    loop.stop()
    await loop.done
    expect(maxConcurrent).toBe(1)
    expect(pulls).toBe(2)
  })

  it("settles done on stop while a pull is unresolved and drops its late result", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const registry = new PermissionAskRegistry()
      const sink = createAskEventSink(registry, { async deleteByJobId() {} })
      const bus = createLazyEventBus()
      let clock = 100
      let markPullStarted: () => void = () => {}
      const pullStarted = new Promise<void>((resolve) => {
        markPullStarted = resolve
      })
      let finishPull: (value: V2PermissionRequest[]) => void = () => {}
      const pullGate = new Promise<V2PermissionRequest[]>((resolve) => {
        finishPull = resolve
      })
      const permission: V2PermissionDomain = {
        async list() {
          markPullStarted()
          return pullGate
        },
        async reply() {},
      }
      const loop = startPermissionEventLoop({
        event: bus.domain,
        permission,
        sink,
        askRegistry: registry,
        retrySchedule: new RetrySchedule(),
        fallbackDirectory: "/ws",
        now: () => clock,
        sleep: async () => {},
      })
      await bus.started(0)
      bus.emit(askEvent("req_a", "ses_a"))
      await waitFor(() => registry.getHistory("req_a") !== undefined)
      clock = 200
      bus.fail(0)
      await pullStarted
      // The pull never resolves: stop must still settle `done`.
      loop.stop()
      expect(await Promise.race([loop.done.then(() => "settled"), deadline("hung", 1500)])).toBe("settled")
      // The stalled pull resolving late (an empty snapshot would evict req_a)
      // must not apply reconcile results after stop.
      finishPull([])
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(registry.getActive("/ws").map((entry) => entry.requestID)).toEqual(["req_a"])
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("clears the registry and deletes the journal on session.deleted", async () => {
    const registry = new PermissionAskRegistry()
    registry.onAsked({ requestID: "req_1", sessionID: "ses", directory: "/ws", permission: "bash", patterns: ["ls"] }, 1)
    const deleted: string[] = []
    const sink = createAskEventSink(registry, {
      async deleteByJobId(jobID) {
        deleted.push(jobID)
      },
    })
    const delays: number[] = []
    let loop!: { stop(): void; done: Promise<void> }
    loop = startPermissionEventLoop({
      event: fixedEvents([{ type: "session.deleted", data: { sessionID: "ses" } }]),
      permission: permissionDomain([]),
      sink,
      askRegistry: registry,
      retrySchedule: new RetrySchedule(),
      fallbackDirectory: "/ws",
      sleep: stopAfterFirstSleep(() => loop, delays),
    })
    await loop.done
    expect(deleted).toEqual(["ses"])
    expect(registry.getActive("/ws")).toEqual([])
  })
})

describe("RetrySchedule", () => {
  it("records, supersedes, and clears a retry signal", () => {
    const schedule = new RetrySchedule()
    schedule.record("ses", 100)
    expect(schedule.isRetrying("ses", 100)).toBe(true)
    schedule.record("ses", 200)
    expect(schedule.isRetrying("ses", 150)).toBe(true)
    schedule.clear("ses")
    expect(schedule.isRetrying("ses", 200)).toBe(false)
  })

  it("expires a signal after the TTL", () => {
    const schedule = new RetrySchedule()
    schedule.record("ses", 0)
    expect(schedule.isRetrying("ses", RETRY_SCHEDULE_TTL_MS)).toBe(true)
    expect(schedule.isRetrying("ses", RETRY_SCHEDULE_TTL_MS + 1)).toBe(false)
  })

  it("bounds the map", () => {
    const schedule = new RetrySchedule()
    for (let i = 0; i < MAX_RETRY_SCHEDULE_ENTRIES + 10; i++) schedule.record(`ses_${i}`, 0)
    // The oldest entries were evicted; the newest remain.
    expect(schedule.isRetrying("ses_0", 0)).toBe(false)
    expect(schedule.isRetrying(`ses_${MAX_RETRY_SCHEDULE_ENTRIES + 9}`, 0)).toBe(true)
  })
})
