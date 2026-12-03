import type {
  DispatchSessionStatus,
  GetSessionResult,
  HostSessionInfo,
  HostSessionPort,
  HostTokenUsage,
  HostTurnAssistantMessage,
  HostTurnSnapshot,
  PortResult,
} from "@janus-agent/agent-runtime"

/**
 * OpenCode V2 `HostSessionPort` implementation.
 *
 * The dispatch engine owns turn correlation and the journal; this adapter maps
 * the V2 plugin session domain (`ctx.session`) onto the host-neutral port. It
 * never writes into the transcript itself: the only transcript mutation is
 * `submitTurn`'s `ctx.session.prompt`, which stamps the request message with the
 * plugin-turn metadata marker so `readLastHumanUserMessageId` can skip it.
 *
 * `@opencode/*` is not imported: the small V2 domain slices below are typed
 * structurally, which keeps the package testable with in-memory fakes and keeps
 * zero host runtime code in the bundle.
 */

/**
 * Maximum age of a cached caller-context token count. `SessionInfo.time.updated`
 * is the primary invalidation key; the TTL bounds staleness even if the host
 * fails to advance `time.updated` when a turn completes.
 */
export const CALLER_TOKEN_CACHE_TTL_MS = 5_000

/**
 * Namespaced prompt-metadata key marking a user message the plugin submitted.
 * Prompt metadata is stored transcript context, never sent to the model and
 * never journal content; it only lets the last-human-message read skip plugin
 * turns.
 */
export const PLUGIN_TURN_METADATA_KEY = "janus-agent/dispatch-turn"

/** The file-independent session summary the session domain returns. */
export interface V2SessionInfo {
  readonly id: string
  readonly parentID?: string
  readonly title?: string
  readonly time: {
    readonly created: number
    readonly updated: number
    readonly busy?: number
    readonly idle?: number
  }
  readonly location: { readonly directory: string }
}

/** V2 token usage (all fields present on the host shape). */
export interface V2TokenUsage {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
}

export interface V2AssistantTextPart {
  readonly type: "text"
  readonly text: string
}

export interface V2AssistantReasoningPart {
  readonly type: "reasoning"
  readonly text: string
  readonly time?: { readonly created: number; readonly completed?: number }
}

export interface V2AssistantToolPart {
  readonly type: "tool"
  readonly id: string
  readonly name: string
  readonly state: { readonly status: string }
  readonly time: { readonly created: number; readonly ran?: number; readonly completed?: number }
}

export type V2AssistantPart = V2AssistantTextPart | V2AssistantReasoningPart | V2AssistantToolPart

export interface V2UserEntry {
  readonly type: "user"
  readonly id: string
  readonly time: { readonly created: number }
  readonly text: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface V2AssistantEntry {
  readonly type: "assistant"
  readonly id: string
  readonly time: { readonly created: number; readonly completed?: number }
  readonly content: ReadonlyArray<V2AssistantPart>
  readonly finish?: string
  readonly error?: unknown
  readonly tokens?: V2TokenUsage
}

export interface V2CompactionEntry {
  readonly type: "compaction"
  readonly id: string
  readonly time: { readonly created: number }
  readonly status?: string
}

export interface V2IdleEntry {
  readonly type: "idle"
  readonly id: string
  readonly time: { readonly created: number }
  readonly outcome: "succeeded" | "failed" | "interrupted"
  readonly error?: unknown
}

/** Control entries the turn reader skips when mapping a turn slice. */
export interface V2ControlEntry {
  readonly type:
    | "agent-selected"
    | "model-selected"
    | "location-switched"
    | "synthetic"
    | "system"
    | "skill"
    | "shell"
  readonly id: string
  readonly time: { readonly created: number }
}

export type V2SessionEntry =
  | V2UserEntry
  | V2AssistantEntry
  | V2CompactionEntry
  | V2IdleEntry
  | V2ControlEntry

/** The V2 session domain slice the port consumes. */
export interface V2SessionDomain {
  list(input?: unknown): Promise<{ readonly data: ReadonlyArray<V2SessionInfo> }>
  create(input: {
    readonly parentID?: string
    readonly title: string
    readonly agent: string
    readonly model?: { readonly id: string; readonly providerID: string }
    readonly location: { readonly directory: string }
  }): Promise<V2SessionInfo>
  get(input: { readonly sessionID: string }): Promise<V2SessionInfo>
  prompt(input: {
    readonly sessionID: string
    readonly id: string
    readonly text: string
    readonly metadata: Readonly<Record<string, unknown>>
  }): Promise<unknown>
  context(input: { readonly sessionID: string }): Promise<ReadonlyArray<V2SessionEntry>>
  interrupt(input: { readonly sessionID: string }): Promise<{ readonly interrupted: boolean }>
}

/**
 * The seam the session adapter reads to learn whether a retry is scheduled for
 * a session. Implemented by the permission-adapter's event loop cache so the
 * session adapter consumes the signal without coupling to loop internals.
 */
export interface RetryScheduleSignal {
  isRetrying(sessionID: string, now: number): boolean
}

export interface SessionAdapterOptions {
  /** Wall clock override; defaults to `Date.now`. */
  readonly now?: () => number
  /** Optional retry-event signal feeding the status ladder. */
  readonly retrySchedule?: RetryScheduleSignal
}

interface CallerTokenCacheEntry {
  readonly sessionUpdated: number
  readonly at: number
  readonly value: number | undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  if (typeof error === "string" && error.length > 0) return error
  if (typeof error === "object" && error !== null) {
    const tag = (error as { readonly _tag?: unknown })._tag
    if (typeof tag === "string" && tag.length > 0) return tag
    const message = (error as { readonly message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return message
  }
  return "host session error"
}

/**
 * Structural missing-session check: the V2 client throws a declared
 * `SessionNotFoundError` object for a 404. Re-implemented locally so no host
 * runtime code is imported.
 */
function isSessionNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly _tag?: unknown })._tag === "SessionNotFoundError"
  )
}

function hasNumericStatus(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as { readonly status?: unknown; readonly statusCode?: unknown; readonly code?: unknown }
  return (
    typeof record.status === "number" ||
    typeof record.statusCode === "number" ||
    typeof record.code === "number"
  )
}

function toHostSessionInfo(info: V2SessionInfo): HostSessionInfo {
  return {
    id: info.id,
    ...(info.parentID !== undefined ? { parentID: info.parentID } : {}),
    directory: info.location.directory,
    title: info.title ?? "",
    time: {
      created: info.time.created,
      updated: info.time.updated,
      ...(info.time.busy !== undefined ? { busy: info.time.busy } : {}),
      ...(info.time.idle !== undefined ? { idle: info.time.idle } : {}),
    },
  }
}

function toHostTokenUsage(tokens: V2TokenUsage | undefined): HostTokenUsage | undefined {
  if (tokens === undefined) return undefined
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cache: { read: tokens.cache.read, write: tokens.cache.write },
  }
}

function isTextPart(part: V2AssistantPart): part is V2AssistantTextPart {
  return part.type === "text"
}

function isToolPart(part: V2AssistantPart): part is V2AssistantToolPart {
  return part.type === "tool"
}

type ToolCallStatus = HostTurnAssistantMessage["toolCalls"][number]["status"]

function mapToolStatus(status: string): ToolCallStatus {
  switch (status) {
    case "running":
    case "completed":
    case "error":
      return status
    default:
      return "streaming"
  }
}

function finite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** Newest part-level timestamp the assistant content exposes. */
function newestActivityAt(content: ReadonlyArray<V2AssistantPart>): number | undefined {
  let newest: number | undefined
  for (const part of content) {
    const candidates =
      part.type === "tool"
        ? [part.time.created, part.time.ran, part.time.completed]
        : part.type === "reasoning"
          ? [part.time?.created, part.time?.completed]
          : []
    for (const candidate of candidates) {
      const ts = finite(candidate)
      if (ts !== undefined && (newest === undefined || ts > newest)) newest = ts
    }
  }
  return newest
}

function toHostAssistantMessage(entry: V2AssistantEntry): HostTurnAssistantMessage {
  const text = entry.content
    .filter(isTextPart)
    .map((part) => part.text)
    .join("\n")
  const toolCalls: HostTurnAssistantMessage["toolCalls"][number][] = entry.content.filter(isToolPart).map((part) => {
    const startedAt = finite(part.time.ran) ?? finite(part.time.created)
    const completedAt = finite(part.time.completed)
    return {
      name: part.name,
      status: mapToolStatus(part.state.status),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
    }
  })
  const activityAt = newestActivityAt(entry.content)
  return {
    id: entry.id,
    createdAt: entry.time.created,
    ...(entry.time.completed !== undefined ? { completedAt: entry.time.completed } : {}),
    text,
    ...(entry.finish !== undefined ? { finish: entry.finish } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.tokens !== undefined ? { tokens: toHostTokenUsage(entry.tokens) } : {}),
    ...(activityAt !== undefined ? { activityAt } : {}),
    toolCalls,
  }
}

/**
 * The transcript slice after `startIndex` up to the next `user` entry. Control
 * entries stay in the slice; callers skip them while mapping.
 */
function turnSlice(entries: ReadonlyArray<V2SessionEntry>, startIndex: number): V2SessionEntry[] {
  const slice: V2SessionEntry[] = []
  for (let i = startIndex + 1; i < entries.length; i++) {
    const entry = entries[i]
    if (entry === undefined) continue
    if (entry.type === "user") break
    slice.push(entry)
  }
  return slice
}

function assistantMessages(slice: ReadonlyArray<V2SessionEntry>): HostTurnAssistantMessage[] {
  return slice.flatMap((entry) => (entry.type === "assistant" ? [toHostAssistantMessage(entry)] : []))
}

/**
 * The last idle in the slice, optionally only when the entries before it
 * satisfy `qualifies`. The guard keeps a control-only post-compaction idle from
 * being reported as a real completion.
 */
function terminalIdle(
  slice: ReadonlyArray<V2SessionEntry>,
  qualifies: (preceding: ReadonlyArray<V2SessionEntry>) => boolean = () => true,
): HostTurnSnapshot["terminalIdle"] {
  for (let i = slice.length - 1; i >= 0; i--) {
    const entry = slice[i]
    if (entry?.type !== "idle") continue
    if (!qualifies(slice.slice(0, i))) return undefined
    return { outcome: entry.outcome, ...(entry.error !== undefined ? { error: entry.error } : {}) }
  }
  return undefined
}

/** True when at least one assistant entry precedes the idle within the slice. */
function hasPrecedingAssistant(preceding: ReadonlyArray<V2SessionEntry>): boolean {
  return preceding.some((candidate) => candidate.type === "assistant")
}

/**
 * The terminal idle of the most recent turn for the status ladder: the slice
 * after the last `user` entry (or the whole transcript when no user remains),
 * counting an idle only when an assistant precedes it. Never reports a false
 * idle for a control-only compaction slice.
 */
function currentTurnTerminalIdle(entries: ReadonlyArray<V2SessionEntry>): HostTurnSnapshot["terminalIdle"] {
  let lastUser = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === "user") {
      lastUser = i
      break
    }
  }
  const slice = lastUser >= 0 ? turnSlice(entries, lastUser) : [...entries]
  return terminalIdle(slice, hasPrecedingAssistant)
}

function tokenSum(tokens: HostTokenUsage | undefined): number | undefined {
  if (tokens === undefined) return undefined
  const fields = [tokens.input, tokens.output, tokens.reasoning, tokens.cache?.read, tokens.cache?.write]
  if (fields.every((field) => field === undefined)) return undefined
  return fields.reduce((sum: number, field) => sum + (field ?? 0), 0)
}

function activeSinceIdle(time: V2SessionInfo["time"]): boolean {
  if (time.idle === undefined) return true
  return time.busy !== undefined && time.busy > time.idle
}

function hasPluginTurnMarker(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return metadata !== undefined && metadata[PLUGIN_TURN_METADATA_KEY] === true
}

/**
 * Build a `HostSessionPort` over the V2 session domain. The adapter performs no
 * transcript writes except `submitTurn`'s `prompt`; every read maps the current
 * `ctx.session.context` transcript.
 */
export function createSessionAdapter(
  sessions: V2SessionDomain,
  options: SessionAdapterOptions = {},
): HostSessionPort {
  const now = options.now ?? Date.now
  const retrySchedule = options.retrySchedule
  const callerTokenCache = new Map<string, CallerTokenCacheEntry>()

  async function readEntries(sessionID: string): Promise<{ readonly ok: true; readonly value: ReadonlyArray<V2SessionEntry> } | { readonly ok: false; readonly error: string }> {
    try {
      return { ok: true, value: await sessions.context({ sessionID }) }
    } catch (error: unknown) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  return {
    async createSession(input): Promise<PortResult<HostSessionInfo>> {
      try {
        const info = await sessions.create({
          ...(input.parentID !== undefined ? { parentID: input.parentID } : {}),
          title: input.title,
          agent: input.agentName,
          ...(input.model !== null
            ? { model: { id: input.model.modelID, providerID: input.model.providerID } }
            : {}),
          location: { directory: input.directory },
        })
        return { ok: true, value: toHostSessionInfo(info) }
      } catch (error: unknown) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    async getSession(input): Promise<GetSessionResult> {
      try {
        const info = await sessions.get({ sessionID: input.sessionID })
        return { ok: true, status: "found", session: toHostSessionInfo(info) }
      } catch (error: unknown) {
        if (isSessionNotFoundError(error)) return { ok: true, status: "not-found" }
        return { ok: false, error: errorMessage(error) }
      }
    },

    async listChildSessions(input): Promise<PortResult<ReadonlyArray<HostSessionInfo>>> {
      try {
        const response = await sessions.list()
        const children = response.data
          .filter((info) => info.parentID === input.parentID)
          // Deterministic oldest-first order; id breaks a same-millisecond tie.
          .sort(
            (a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id),
          )
          .map(toHostSessionInfo)
        return { ok: true, value: children }
      } catch (error: unknown) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    async readSessionTailEntryId(input): Promise<PortResult<string | undefined>> {
      const read = await readEntries(input.sessionID)
      if (!read.ok) return { ok: false, error: read.error }
      const last = read.value[read.value.length - 1]
      return { ok: true, value: last?.id }
    },

    async submitTurn(input): Promise<PortResult<void>> {
      // V2 binds the agent and model at session creation (`createSession`); the
      // prompt body has no agent/model fields, so the port's `agentName` and
      // `model` inputs are intentionally unused on submission.
      try {
        await sessions.prompt({
          sessionID: input.sessionID,
          id: input.requestMessageID,
          text: input.prompt,
          metadata: { [PLUGIN_TURN_METADATA_KEY]: true },
        })
        return { ok: true, value: undefined }
      } catch (error: unknown) {
        // A status-bearing submission error is a real host/model rejection the
        // engine classifies as a launch failure; a bare rejection is a lost
        // acknowledgement the engine treats as unknown.
        if (hasNumericStatus(error)) throw error
        return { ok: false, error: errorMessage(error) }
      }
    },

    async readTurn(input): Promise<PortResult<HostTurnSnapshot>> {
      const read = await readEntries(input.sessionID)
      if (!read.ok) return { ok: false, error: read.error }
      const entries = read.value
      const tail = entries[entries.length - 1]
      const tailMessageID = tail?.id

      const requestIndex = entries.findIndex(
        (entry) => entry.type === "user" && entry.id === input.requestMessageID,
      )
      if (requestIndex >= 0) {
        const slice = turnSlice(entries, requestIndex)
        const idle = terminalIdle(slice)
        const snapshot: HostTurnSnapshot = {
          requestFound: true,
          assistantMessages: assistantMessages(slice),
          ...(idle !== undefined ? { terminalIdle: idle } : {}),
          ...(tailMessageID !== undefined ? { tailMessageID } : {}),
        }
        return { ok: true, value: snapshot }
      }

      // Post-compaction path: the request entry may be compacted away.
      let lastCompaction = -1
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]?.type === "compaction") {
          lastCompaction = i
          break
        }
      }
      const pending: HostTurnSnapshot = {
        requestFound: false,
        assistantMessages: [],
        ...(tailMessageID !== undefined ? { tailMessageID } : {}),
      }
      if (lastCompaction < 0) return { ok: true, value: pending }

      // (a) the compaction must be after the baseline entry when that entry is
      // still present in the transcript.
      if (input.baselineEntryID !== undefined) {
        const baselineIndex = entries.findIndex((entry) => entry.id === input.baselineEntryID)
        if (baselineIndex >= 0 && !(lastCompaction > baselineIndex)) return { ok: true, value: pending }
      }

      const compaction = entries[lastCompaction]
      if (compaction === undefined || compaction.type !== "compaction") return { ok: true, value: pending }
      // (b) the compaction must be created at or after the reservation.
      if (!(compaction.time.created >= input.reservedAt)) return { ok: true, value: pending }

      const slice = turnSlice(entries, lastCompaction)
      // (c) at least one qualifying assistant must follow the compaction.
      const qualifying = slice.some(
        (entry) => entry.type === "assistant" && entry.time.created >= input.reservedAt,
      )
      if (!qualifying) return { ok: true, value: pending }

      const idle = terminalIdle(slice, (preceding) =>
        preceding.some(
          (entry) => entry.type === "assistant" && entry.time.created >= input.reservedAt,
        ),
      )
      const snapshot: HostTurnSnapshot = {
        requestFound: true,
        assistantMessages: assistantMessages(slice),
        ...(idle !== undefined ? { terminalIdle: idle } : {}),
        ...(tailMessageID !== undefined ? { tailMessageID } : {}),
      }
      return { ok: true, value: snapshot }
    },

    async readCallerContextTokens(input): Promise<PortResult<number | undefined>> {
      let sessionUpdated: number | undefined
      try {
        const info = await sessions.get({ sessionID: input.sessionID })
        sessionUpdated = info.time.updated
      } catch {
        // The session read only supplies the cache key; an unreadable session
        // must not hide a readable transcript.
        sessionUpdated = undefined
      }
      const at = now()
      if (sessionUpdated !== undefined) {
        const cached = callerTokenCache.get(input.sessionID)
        if (
          cached !== undefined &&
          cached.sessionUpdated === sessionUpdated &&
          at - cached.at < CALLER_TOKEN_CACHE_TTL_MS
        ) {
          return { ok: true, value: cached.value }
        }
      }
      const read = await readEntries(input.sessionID)
      if (!read.ok) return { ok: false, error: read.error }
      let value: number | undefined
      for (let i = read.value.length - 1; i >= 0; i--) {
        const entry = read.value[i]
        if (entry?.type !== "assistant") continue
        if (entry.time.completed === undefined || entry.tokens === undefined) continue
        value = tokenSum(toHostTokenUsage(entry.tokens))
        break
      }
      if (sessionUpdated !== undefined) {
        callerTokenCache.set(input.sessionID, { sessionUpdated, at, value })
      }
      return { ok: true, value }
    },

    async readLastHumanUserMessageId(input): Promise<PortResult<string | undefined>> {
      const read = await readEntries(input.sessionID)
      if (!read.ok) return { ok: false, error: read.error }
      for (let i = read.value.length - 1; i >= 0; i--) {
        const entry = read.value[i]
        if (entry?.type !== "user") continue
        if (hasPluginTurnMarker(entry.metadata)) continue
        if (entry.text.trim().length === 0) continue
        return { ok: true, value: entry.id }
      }
      return { ok: true, value: undefined }
    },

    async interruptSession(input): Promise<PortResult<boolean>> {
      try {
        const result = await sessions.interrupt({ sessionID: input.sessionID })
        return { ok: true, value: result.interrupted }
      } catch (error: unknown) {
        return { ok: false, error: errorMessage(error) }
      }
    },

    async readSessionStatus(input): Promise<PortResult<DispatchSessionStatus | undefined>> {
      let info: V2SessionInfo
      try {
        info = await sessions.get({ sessionID: input.sessionID })
      } catch (error: unknown) {
        if (isSessionNotFoundError(error)) return { ok: true, value: undefined }
        return { ok: false, error: errorMessage(error) }
      }
      const read = await readEntries(input.sessionID)
      if (!read.ok) return { ok: false, error: read.error }

      // (1) a real terminal idle in the current turn slice outranks the timestamps.
      if (currentTurnTerminalIdle(read.value) !== undefined) return { ok: true, value: "idle" }
      const active = activeSinceIdle(info.time)
      // (2) a scheduled retry that is still current.
      if (active && retrySchedule?.isRetrying(input.sessionID, now()) === true) {
        return { ok: true, value: "retry" }
      }
      // (3) a busy stamp newer than the idle stamp.
      if (info.time.busy !== undefined && active) return { ok: true, value: "busy" }
      // (4) otherwise idle.
      return { ok: true, value: "idle" }
    },
  }
}
