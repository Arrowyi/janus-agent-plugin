import type {
  HostAskEventSink,
  HostPendingPermission,
  HostPermissionPort,
  PendingAskInput,
  PermissionAskLedger,
  PermissionReplyDecision,
  PortResult,
} from "@janus-agent/agent-runtime"

import type { RetryScheduleSignal } from "./session-adapter.ts"

/**
 * OpenCode V2 `HostPermissionPort` implementation and the background event
 * loop that feeds the ask registry from `ctx.event.subscribe`.
 *
 * The V2 plugin context exposes permission listing only per session
 * (`ctx.permission.list({ sessionID })`); there is no directory-scoped global
 * list. `list` therefore fails closed and the engine falls back to
 * `listForSession`, and pull reconciliation is session-scoped over the sessions
 * the loop has seen an active ask for.
 *
 * `@opencode/*` is not imported: the domain slices below are typed structurally
 * so the package stays testable with in-memory fakes and no host runtime code
 * enters the bundle.
 */

/** The session-scoped permission surface the port consumes. */
export interface V2PermissionRequest {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly message?: string
}

export interface V2PermissionDomain {
  list(input: { readonly sessionID: string }): Promise<ReadonlyArray<V2PermissionRequest>>
  reply(input: {
    readonly sessionID: string
    readonly requestID: string
    readonly decision: PermissionReplyDecision
    readonly message?: string
  }): Promise<void>
}

/** The V2 event surface slice the loop consumes. */
export interface V2Event {
  readonly type: string
  readonly data?: unknown
  readonly location?: { readonly directory?: string }
  readonly created?: number
}

export interface V2EventDomain {
  subscribe(options?: { readonly signal?: AbortSignal }): AsyncIterable<V2Event>
}

/** Message returned by `list`: the V2 plugin context has no global list. */
export const GLOBAL_PERMISSION_LIST_UNAVAILABLE =
  "global permission list unavailable: the V2 plugin context exposes only session-scoped permission lists"

/** Base delay for event-stream resubscribe backoff; doubles up to the cap. */
export const PERMISSION_EVENT_BACKOFF_BASE_MS = 1_000
/** Maximum event-stream resubscribe delay. */
export const PERMISSION_EVENT_BACKOFF_CAP_MS = 30_000
/** How long a recorded retry signal stays current. */
export const RETRY_SCHEDULE_TTL_MS = 5 * 60_000
/** Bound on the retry-signal map. */
export const MAX_RETRY_SCHEDULE_ENTRIES = 512

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  if (typeof error === "string" && error.length > 0) return error
  if (typeof error === "object" && error !== null) {
    const tag = (error as { readonly _tag?: unknown })._tag
    if (typeof tag === "string" && tag.length > 0) return tag
    const message = (error as { readonly message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return message
  }
  return "host permission error"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string")
}

/** Normalize V2 permission records to the host-neutral pending-ask shape. */
export function normalizePermissionRequests(
  raw: ReadonlyArray<V2PermissionRequest>,
): HostPendingPermission[] {
  return raw.map((request) => ({
    id: request.id,
    sessionID: request.sessionID,
    permission: request.action,
    patterns: [...request.resources],
    ...(request.metadata !== undefined ? { metadata: request.metadata } : {}),
  }))
}

/**
 * Build the `HostPermissionPort` over the V2 session-scoped permission domain.
 * `listForSession` and `reply` are exact; `list` reports the unavailable global
 * surface so the engine's probe falls back to `listForSession`.
 */
export function createPermissionAdapter(permission: V2PermissionDomain): HostPermissionPort {
  return {
    async list(): Promise<PortResult<ReadonlyArray<HostPendingPermission>>> {
      return { ok: false, error: GLOBAL_PERMISSION_LIST_UNAVAILABLE }
    },

    async listForSession(input): Promise<PortResult<ReadonlyArray<HostPendingPermission>>> {
      try {
        const raw = await permission.list({ sessionID: input.sessionID })
        return { ok: true, value: normalizePermissionRequests(raw) }
      } catch (error: unknown) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    async reply(input): Promise<PortResult<boolean>> {
      try {
        await permission.reply({
          sessionID: input.sessionID,
          requestID: input.requestID,
          decision: input.reply,
          ...(input.message !== undefined ? { message: input.message } : {}),
        })
        return { ok: true, value: true }
      } catch (error: unknown) {
        return { ok: false, error: errorMessage(error) }
      }
    },
  }
}

/**
 * Compose the ask registry and the journal into the adapter-to-core event sink.
 * A session deletion clears the registry's session state and its journal; the
 * registry is cleared first so a journal failure cannot leave stale asks.
 */
export function createAskEventSink(
  askRegistry: PermissionAskLedger & { onAsked(input: PendingAskInput, now: number): unknown; onReplied(requestID: string, now: number): void; removeSession(sessionID: string): void },
  journal: { deleteByJobId(jobID: string): Promise<void> },
): HostAskEventSink {
  return {
    onAsked(input, now) {
      askRegistry.onAsked(input, now)
    },
    onReplied(requestID, now) {
      askRegistry.onReplied(requestID, now)
    },
    async onSessionDeleted(sessionID) {
      askRegistry.removeSession(sessionID)
      await journal.deleteByJobId(sessionID)
    },
  }
}

/**
 * Bounded cache of per-session retry signals fed by `session.retry.scheduled`
 * events. A signal is dropped when the session goes idle or is deleted, and
 * expires after {@link RETRY_SCHEDULE_TTL_MS}; the map never grows past
 * {@link MAX_RETRY_SCHEDULE_ENTRIES}.
 */
export class RetrySchedule implements RetryScheduleSignal {
  private readonly scheduledAt = new Map<string, number>()

  record(sessionID: string, at: number): void {
    this.scheduledAt.delete(sessionID)
    this.scheduledAt.set(sessionID, at)
    this.prune(at)
    while (this.scheduledAt.size > MAX_RETRY_SCHEDULE_ENTRIES) {
      const oldest = this.scheduledAt.keys().next()
      if (oldest.done === true) break
      this.scheduledAt.delete(oldest.value)
    }
  }

  clear(sessionID: string): void {
    this.scheduledAt.delete(sessionID)
  }

  isRetrying(sessionID: string, now: number): boolean {
    const at = this.scheduledAt.get(sessionID)
    if (at === undefined) return false
    if (now - at > RETRY_SCHEDULE_TTL_MS) {
      this.scheduledAt.delete(sessionID)
      return false
    }
    return true
  }

  private prune(now: number): void {
    for (const [sessionID, at] of [...this.scheduledAt]) {
      if (now - at > RETRY_SCHEDULE_TTL_MS) this.scheduledAt.delete(sessionID)
    }
  }
}

export interface PermissionEventLoopDeps {
  readonly event: V2EventDomain
  readonly permission: V2PermissionDomain
  readonly sink: HostAskEventSink
  /** Registry consulted for pull reconciliation (session-scoped on V2). */
  readonly askRegistry: PermissionAskLedger
  readonly retrySchedule: RetrySchedule
  /** Directory used when an event carries no workspace location. */
  readonly fallbackDirectory: string
  /** Wall clock override; defaults to `Date.now`. */
  readonly now?: () => number
  /** Abortable sleep seam; defaults to a timer that resolves on abort. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface PermissionEventLoop {
  /** Signal disposal: aborts the subscription and any pending backoff sleep. */
  stop(): void
  /** Resolves once the loop has exited. */
  readonly done: Promise<void>
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

/**
 * Run the V2 event subscription loop until disposed.
 *
 * - Every event is handled under its own try/catch; a handler failure is
 *   swallowed so the loop keeps consuming.
 * - A thrown or ended stream backs off (doubling to the cap) and resubscribes.
 * - Every (re)connect reconciles the registry with a session-scoped pull for the
 *   sessions the loop has seen an active ask for. A failed pull leaves the
 *   registry as the source within the outage grace and never throws out.
 */
export function startPermissionEventLoop(deps: PermissionEventLoopDeps): PermissionEventLoop {
  const controller = new AbortController()
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  const trackedSessions = new Map<string, string>()
  let stopped = false

  async function reconcile(): Promise<void> {
    for (const [sessionID, directory] of [...trackedSessions]) {
      if (stopped) return
      const pullStartedAt = now()
      try {
        const pulled = await deps.permission.list({ sessionID })
        // The pull has no abort path: a late result after `stop()` is dropped so
        // a detached reconcile never mutates the registry once disposed.
        if (stopped) return
        deps.askRegistry.reconcileWithPull(
          directory,
          normalizePermissionRequests(pulled),
          pullStartedAt,
          now(),
          { sessionID },
        )
        // Track only sessions whose asks are still active after the pull.
        if (!deps.askRegistry.getActive(directory).some((entry) => entry.sessionID === sessionID)) {
          trackedSessions.delete(sessionID)
        }
      } catch {
        // Keep the registry as the source across the outage grace.
      }
    }
  }

  async function handleEvent(event: V2Event): Promise<void> {
    switch (event.type) {
      case "permission.asked": {
        if (!isRecord(event.data)) return
        const requestID = stringField(event.data.id)
        const sessionID = stringField(event.data.sessionID)
        if (requestID === undefined || sessionID === undefined) return
        const directory = event.location?.directory ?? deps.fallbackDirectory
        trackedSessions.set(sessionID, directory)
        deps.sink.onAsked(
          {
            requestID,
            sessionID,
            directory,
            permission: stringField(event.data.action) ?? "unknown",
            patterns: stringArray(event.data.resources),
          },
          now(),
        )
        return
      }
      case "permission.replied": {
        if (!isRecord(event.data)) return
        const requestID = stringField(event.data.requestID)
        if (requestID === undefined) return
        deps.sink.onReplied(requestID, now())
        const sessionID = stringField(event.data.sessionID)
        if (sessionID !== undefined) {
          const directory = trackedSessions.get(sessionID)
          const stillActive =
            directory !== undefined &&
            deps.askRegistry.getActive(directory).some((entry) => entry.sessionID === sessionID)
          if (!stillActive) trackedSessions.delete(sessionID)
        }
        return
      }
      case "session.deleted": {
        if (!isRecord(event.data)) return
        const sessionID = stringField(event.data.sessionID)
        if (sessionID === undefined) return
        trackedSessions.delete(sessionID)
        deps.retrySchedule.clear(sessionID)
        await deps.sink.onSessionDeleted(sessionID)
        return
      }
      case "session.retry.scheduled": {
        if (!isRecord(event.data)) return
        const sessionID = stringField(event.data.sessionID)
        if (sessionID === undefined) return
        const at = typeof event.data.at === "number" ? event.data.at : event.created ?? now()
        deps.retrySchedule.record(sessionID, at)
        return
      }
      case "session.idle": {
        if (!isRecord(event.data)) return
        const sessionID = stringField(event.data.sessionID)
        if (sessionID !== undefined) deps.retrySchedule.clear(sessionID)
        return
      }
      default:
        return
    }
  }

  // `done` settles on `stop()` without awaiting an in-flight reconcile: the
  // pull cannot be aborted, so a stalled `permission.list` must not hang
  // disposal. The detached run is fully guarded (it never rejects) and applies
  // nothing after `stop()`.
  // At most one reconcile runs at a time; a request made while one is in flight
  // coalesces into a single follow-up run, so a stalled pull cannot stack
  // reconcile runs across reconnect cycles and every (re)connect still pulls.
  let reconcileRun: Promise<void> | undefined
  let reconcileQueued = false

  function requestReconcile(): void {
    if (reconcileRun !== undefined) {
      reconcileQueued = true
      return
    }
    reconcileRun = (async () => {
      try {
        do {
          reconcileQueued = false
          await reconcile()
        } while (reconcileQueued && !stopped)
      } catch {
        // Reconcile is best-effort; the registry stays the source.
      } finally {
        reconcileRun = undefined
      }
    })()
  }

  async function run(): Promise<void> {
    let attempt = 0
    while (!stopped) {
      let sawEvent = false
      try {
        // The V2 event stream is a lazy iterable: it opens only on the first
        // `next()`. Issue that call before launching the pull so the stream is
        // consuming while the pull is in flight, and never await the pull ahead
        // of consumption (an ask raised in that window would be in neither the
        // pull snapshot nor the stream). An ask pushed during the pull is added
        // with `firstSeenAt = now >= pullStartedAt`, so the scoped delete loop
        // (which removes only `firstSeenAt < pullStartedAt`) never drops it.
        const iterator = deps.event.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
        let pending = iterator.next()
        requestReconcile()
        for (;;) {
          const next = await pending
          if (next.done === true) break
          sawEvent = true
          try {
            await handleEvent(next.value)
          } catch {
            // Per-event failure: keep the loop alive.
          }
          if (stopped) break
          pending = iterator.next()
        }
      } catch {
        // Stream failure: fall through to backoff and resubscribe.
      }
      if (stopped) break
      if (sawEvent) attempt = 0
      const delay = Math.min(
        PERMISSION_EVENT_BACKOFF_CAP_MS,
        PERMISSION_EVENT_BACKOFF_BASE_MS * 2 ** attempt,
      )
      attempt += 1
      await sleep(delay, controller.signal)
    }
  }

  const done = run()
  return {
    stop() {
      stopped = true
      controller.abort()
    },
    done,
  }
}
