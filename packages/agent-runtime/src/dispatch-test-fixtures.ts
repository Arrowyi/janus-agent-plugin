import {
  DISPATCH_MARKER,
  type Clock,
  type DispatchRole,
  type HostPendingPermission,
  type HostPermissionPort,
  type HostSessionInfo,
  type HostSessionPort,
  type HostTurnAssistantMessage,
  type HostTurnSnapshot,
  type JournalRecord,
  type JobSpec,
  type PendingAsk,
  type PendingAsksProbeResult,
  type PortResult,
} from "./dispatch-contract.ts"
import { parseJournalRecord } from "./dispatch-contract.ts"
import { loadJobFromRecords, type LoadedJournal } from "./dispatch-journal.ts"
import type { DispatchJournal } from "./dispatch-journal-ops.ts"
import { createJob as createJobInJournal, createAttemptSession as createAttemptSessionInJournal } from "./dispatch-journal-ops.ts"
import {
  PermissionAskRegistry,
  type PendingAskProbeContext,
  type PendingAsksProbe,
  type PermissionAskEntry,
} from "./pending-ask-registry.ts"

/**
 * Host-neutral test fixtures for the dispatch engine tests. They model the host
 * at the port boundary (sessions, transcript messages, status,
 * submit/interrupt/readTurn) and an in-memory JSONL-shaped journal store.
 *
 * The call log mirrors the host session surface (`create`, `get`, `children`,
 * `messages`, `status`, `promptAsync`, `abort`) so assertions name the host
 * operation they exercise.
 */

export const FAKE_PARENT_ID = "ses_parent"
export const FAKE_JOB_ID = "ses_job"
export const FAKE_SESSION_ID = "ses_child"
export const FAKE_MESSAGE_ID = "msg_attempt_1"
export const FAKE_DIRECTORY = "/tmp/project"

/**
 * Host-neutral transcript shorthand used only by the runtime test fakes. It
 * carries the transcript flags (`injected`) and activity timestamps the port
 * snapshot exposes; the adapter owns the host-message conversion.
 */
export type FixtureTextPart = {
  readonly type: "text"
  readonly text: string
  readonly injected?: boolean
  /** Part-level activity timestamp (port-neutral; Flaw 4). */
  readonly activityAt?: number
}
export type FixtureToolPart = {
  readonly type: "tool"
  readonly id?: string
  readonly tool: string
  readonly state: {
    readonly status: "pending" | "running" | "completed" | "error"
    readonly input?: unknown
    readonly raw?: unknown
    readonly time?: { readonly start?: number; readonly end?: number }
    readonly [key: string]: unknown
  }
}
export type FixturePart = FixtureTextPart | FixtureToolPart
export type FixtureAssistantMessage = {
  readonly id: string
  readonly sessionID: string
  readonly role: "assistant"
  readonly time?: { readonly created: number; readonly completed?: number }
  readonly error?: unknown
  readonly parentID: string
  readonly modelID?: string
  readonly providerID?: string
  readonly tokens?: HostTurnAssistantMessage["tokens"]
  readonly finish?: string
  /** Message-level activity timestamp (port-neutral; Flaw 4). */
  readonly activityAt?: number
}
export type FixtureMessage = {
  readonly info: FixtureAssistantMessage | { readonly role: string; readonly id: string; readonly sessionID: string }
  readonly parts: ReadonlyArray<FixturePart>
}
export type FixtureSession = HostSessionInfo
export type FixtureSessionStatus = { readonly type: string }
export type FixtureResult<T> = { readonly data?: T; readonly error?: unknown }
export type FixturePendingPermission = HostPendingPermission

export interface FakePermissionCall {
  readonly method: "list" | "listForSession" | "reply"
  readonly input: unknown
}

export interface FakePermissionSurface {
  readonly calls: ReadonlyArray<FakePermissionCall>
  seedAsks(asks: ReadonlyArray<FixturePendingPermission>): void
  setListResult(result: FixtureResult<ReadonlyArray<FixturePendingPermission>>): void
  setListForSessionResult(result: FixtureResult<ReadonlyArray<FixturePendingPermission>>): void
  setReplyResult(result: FixtureResult<boolean>): void
  list(input: { readonly directory?: string }): Promise<FixtureResult<ReadonlyArray<FixturePendingPermission>>>
  listForSession(input: { readonly sessionID: string; readonly directory?: string }): Promise<FixtureResult<ReadonlyArray<FixturePendingPermission>>>
  reply(input: {
    readonly sessionID: string
    readonly requestID: string
    readonly reply: string
    readonly message?: string
    readonly directory?: string
  }): Promise<FixtureResult<boolean>>
}

export interface FakeJournalStore extends DispatchJournal {
  readonly records: Map<string, JournalRecord[]>
  /** Fail the next append (optionally filtered by record). */
  failNextAppend(error: string, when?: (record: JournalRecord) => boolean): void
  /** Fail the next read/loadJob. */
  failNextRead(error: string): void
}

export interface FakeHost extends HostSessionPort {
  readonly calls: ReadonlyArray<{ readonly method: string; readonly input: unknown }>
  readonly journal: FakeJournalStore
  /** Optional permission surface (the production probe uses it). */
  readonly permission?: FakePermissionSurface
  /** Host permission port over the fake surface (engine cancel-time cleanup). */
  readonly permissionPort: HostPermissionPort
  /** Message ids the plugin injected; excluded from the human-message read. */
  pluginInjectedMessageIDs: Set<string>
  readonly session: FakeHostSessionControl
  seedMessages(sessionID: string, msgs: ReadonlyArray<FixtureMessage>): void
  seedSession(session: FixtureSession): void
  setPromptAsyncResult(result: { readonly data?: void | undefined; readonly error?: unknown }): void
  setPromptAsyncError(error: unknown): void
  setPromptAsyncRejection(error: unknown): void
  setStatusResult(result: { readonly data?: Readonly<Record<string, FixtureSessionStatus>>; readonly error?: unknown }): void
  setGetResult(result: { readonly data?: FixtureSession; readonly error?: unknown }): void
  setChildrenResult(result: { readonly data?: ReadonlyArray<FixtureSession>; readonly error?: unknown }): void
  /** Fail the next `readTurn` with the given error. */
  setTurnFailure(error: unknown): void
  /** Delay every `readTurn` by the given milliseconds. */
  setTurnLatency(ms: number): void
}

export interface FakeHostSessionControl {
  create(input: { readonly body: { readonly parentID?: string; readonly title?: string; readonly agent?: string; readonly model?: { readonly providerID: string; readonly modelID: string } }; readonly query: { readonly directory?: string } }): Promise<FixtureResult<FixtureSession>>
  promptAsync(input: { readonly path: { readonly id: string }; readonly query?: { readonly directory?: string }; readonly body: { readonly agent?: string; readonly messageID?: string; readonly model?: { readonly providerID: string; readonly modelID: string }; readonly parts: ReadonlyArray<FixtureTextPart> } }): Promise<FixtureResult<void | undefined>>
  abort(input: { readonly path: { readonly id: string }; readonly query?: { readonly directory?: string } }): Promise<FixtureResult<boolean>>
  get(input: { readonly path: { readonly id: string }; readonly query?: { readonly directory?: string } }): Promise<FixtureResult<FixtureSession>>
  children(input: { readonly path: { readonly id: string }; readonly query?: { readonly directory?: string } }): Promise<FixtureResult<ReadonlyArray<FixtureSession>>>
  messages(input: { readonly path: { readonly id: string }; readonly query?: { readonly directory?: string; readonly limit?: number } }): Promise<FixtureResult<ReadonlyArray<FixtureMessage>>>
  status(input: { readonly query?: { readonly directory?: string } }): Promise<FixtureResult<Readonly<Record<string, FixtureSessionStatus>>>>
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function isAssistant(info: FixtureMessage["info"]): info is FixtureAssistantMessage {
  return info.role === "assistant" && "parentID" in info
}

function toToolCalls(parts: ReadonlyArray<FixturePart>): HostTurnAssistantMessage["toolCalls"] {
  const calls: HostTurnAssistantMessage["toolCalls"][number][] = []
  for (const part of parts) {
    if (part.type !== "tool") continue
    const startedAt = finiteNonNegative(part.state.time?.start)
    const completedAt = finiteNonNegative(part.state.time?.end)
    const status = part.state.status === "pending" ? "streaming" : part.state.status
    calls.push({
      name: part.tool,
      status,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
    })
  }
  return calls
}

function usableText(parts: ReadonlyArray<FixturePart>): string {
  return parts
    .filter((part): part is FixtureTextPart => part.type === "text" && part.injected !== true)
    .map((part) => part.text)
    .join("\n")
    .trim()
}

function partActivity(parts: ReadonlyArray<FixturePart>): number | undefined {
  let max: number | undefined
  for (const part of parts) {
    for (const value of [part.type === "text" ? part.activityAt : undefined, part.type === "tool" ? part.state.time?.start : undefined, part.type === "tool" ? part.state.time?.end : undefined]) {
      const ts = finiteNonNegative(value)
      if (ts !== undefined && (max === undefined || ts > max)) max = ts
    }
  }
  return max
}

function toHostAssistant(info: FixtureAssistantMessage, parts: ReadonlyArray<FixturePart>): HostTurnAssistantMessage {
  const activityAt = finiteNonNegative(info.activityAt)
  const partAt = partActivity(parts)
  const newestActivity = activityAt === undefined ? partAt : partAt === undefined ? activityAt : Math.max(activityAt, partAt)
  return {
    id: info.id,
    createdAt: info.time?.created ?? 0,
    ...(info.time?.completed !== undefined ? { completedAt: info.time.completed } : {}),
    text: usableText(parts),
    ...(info.finish !== undefined ? { finish: info.finish } : {}),
    ...(info.error !== undefined ? { error: info.error } : {}),
    ...(info.tokens !== undefined ? { tokens: info.tokens } : {}),
    ...(newestActivity !== undefined ? { activityAt: newestActivity } : {}),
    toolCalls: toToolCalls(parts),
  }
}

export function buildHostTurnSnapshot(messages: ReadonlyArray<FixtureMessage>, sessionID: string, requestMessageID: string, reservedAt = 0): HostTurnSnapshot {
  const requestFound = messages.some((message) => message.info.id === requestMessageID)
  const primary = messages.filter(
    (message) => isAssistant(message.info) && message.info.sessionID === sessionID && message.info.parentID === requestMessageID,
  )
  // Post-compaction fallback: only with a real anchor.
  const matching = primary.length === 0 && !requestFound && reservedAt > 0
    ? messages.filter(
        (message) =>
          isAssistant(message.info) &&
          message.info.sessionID === sessionID &&
          (finiteNonNegative(message.info.time?.created) ?? 0) >= reservedAt,
      )
    : primary
  const sorted = [...matching].sort((a, b) => {
    if (!isAssistant(a.info) || !isAssistant(b.info)) return 0
    const createdA = finiteNonNegative(a.info.time?.created) ?? 0
    const createdB = finiteNonNegative(b.info.time?.created) ?? 0
    return createdA !== createdB ? createdA - createdB : a.info.id.localeCompare(b.info.id)
  })
  const tail = messages[messages.length - 1]
  return {
    requestFound,
    assistantMessages: sorted.flatMap((message) => (isAssistant(message.info) ? [toHostAssistant(message.info, message.parts)] : [])),
    ...(tail !== undefined ? { tailMessageID: tail.info.id } : {}),
  }
}

function toHostSession(session: FixtureSession): HostSessionInfo {
  return {
    id: session.id,
    ...(session.parentID !== undefined ? { parentID: session.parentID } : {}),
    directory: session.directory,
    title: session.title,
    time: { created: session.time.created, updated: session.time.updated },
  }
}

function hasNumericStatus(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown }
  return typeof record.status === "number" || typeof record.statusCode === "number" || typeof record.code === "number"
}

// ---------------------------------------------------------------------------
// In-memory journal
// ---------------------------------------------------------------------------

export function createFakeJournalStore(): FakeJournalStore {
  const records = new Map<string, JournalRecord[]>()
  let appendFailure: { error: string; when?: (record: JournalRecord) => boolean } | undefined
  let readFailure: string | undefined

  const store: FakeJournalStore = {
    records,
    failNextAppend(error, when) {
      appendFailure = { error, ...(when !== undefined ? { when } : {}) }
    },
    failNextRead(error) {
      readFailure = error
    },
    async append(input) {
      if (appendFailure !== undefined && (appendFailure.when === undefined || appendFailure.when(input.record))) {
        const { error } = appendFailure
        appendFailure = undefined
        return { ok: false, error }
      }
      const list = records.get(input.jobID) ?? []
      list.push(input.record)
      records.set(input.jobID, list)
      return { ok: true, value: undefined }
    },
    async read(input) {
      if (readFailure !== undefined) {
        const error = readFailure
        readFailure = undefined
        return { ok: false, error: `journal read failed for ${input.jobID}: ${error}` }
      }
      return { ok: true, value: [...(records.get(input.jobID) ?? [])] }
    },
    async deleteByJobId(jobID) {
      records.delete(jobID)
    },
    async loadJob(input): Promise<PortResult<LoadedJournal>> {
      const read = await store.read({ jobID: input.jobID, directory: input.directory })
      if (!read.ok) return { ok: false, error: read.error }
      return loadJobFromRecords(read.value, input)
    },
  }
  return store
}

// ---------------------------------------------------------------------------
// Fake host
// ---------------------------------------------------------------------------

export function createFakeSdk(options: {
  readonly seedPermission?: boolean
  readonly sessions?: ReadonlyArray<FixtureSession>
  readonly messages?: Readonly<Record<string, ReadonlyArray<FixtureMessage>>>
} = {}): FakeHost {
  const sessions = new Map<string, FixtureSession>()
  const messages = new Map<string, FixtureMessage[]>()
  const calls: Array<{ method: string; input: unknown }> = []
  let sessionCounter = 0

  let promptAsyncResult: { readonly data?: void | undefined; readonly error?: unknown } = { data: undefined }
  let promptAsyncReject: { readonly shouldThrow: boolean; readonly error: unknown } = { shouldThrow: false, error: undefined }
  let statusResult: { readonly data?: Readonly<Record<string, FixtureSessionStatus>>; readonly error?: unknown } = { data: {} }
  let getResult: { readonly data?: FixtureSession; readonly error?: unknown } | undefined
  let childrenResult: { readonly data?: ReadonlyArray<FixtureSession>; readonly error?: unknown } | undefined
  let turnFailure: unknown | undefined
  let turnLatencyMs = 0

  const journal = createFakeJournalStore()
  const permissionCalls: FakePermissionCall[] = []
  let permissionAsks: ReadonlyArray<FixturePendingPermission> = []
  let permissionListResult: FixtureResult<ReadonlyArray<FixturePendingPermission>> | undefined
  let permissionListForSessionResult: FixtureResult<ReadonlyArray<FixturePendingPermission>> | undefined
  let permissionReplyResult: FixtureResult<boolean> = { data: true }

  function record(method: string, input: unknown): void {
    calls.push({ method, input })
  }

  for (const session of options.sessions ?? []) sessions.set(session.id, session)
  for (const [sessionID, seeded] of Object.entries(options.messages ?? {})) messages.set(sessionID, [...seeded])

  async function rawMessages(sessionID: string): Promise<ReadonlyArray<FixtureMessage>> {
    return [...(messages.get(sessionID) ?? [])]
  }

  const session: FakeHostSessionControl = {
    async create(input) {
      record("create", input)
      const id = `ses_fake_${++sessionCounter}`
      const created: FixtureSession = {
        id,
        parentID: input.body.parentID,
        directory: input.query.directory ?? FAKE_DIRECTORY,
        title: input.body.title ?? "unnamed",
        time: { created: Date.now(), updated: Date.now() },
      }
      sessions.set(id, created)
      messages.set(id, [])
      return { data: created }
    },
    async promptAsync(input) {
      record("promptAsync", input)
      if (promptAsyncReject.shouldThrow) throw promptAsyncReject.error
      return promptAsyncResult
    },
    async abort(input) {
      record("abort", input)
      return { data: true }
    },
    async get(input) {
      record("get", input)
      if (getResult !== undefined) return getResult
      return { data: sessions.get(input.path.id) }
    },
    async children(input) {
      record("children", input)
      if (childrenResult !== undefined) return childrenResult
      return { data: [...sessions.values()].filter((entry) => entry.parentID === input.path.id) }
    },
    async messages(input) {
      record("messages", input)
      return { data: await rawMessages(input.path.id) }
    },
    async status(input) {
      record("status", input)
      return statusResult
    },
  }

  async function readMessagesViaSurface(sessionID: string, directory?: string): Promise<ReadonlyArray<FixtureMessage>> {
    const result = await session.messages({ path: { id: sessionID }, ...(directory !== undefined ? { query: { directory } } : {}) })
    return result.data ?? []
  }

  const host: FakeHost = {
    get calls() {
      return calls
    },
    journal,
    session,
    pluginInjectedMessageIDs: new Set<string>(),
    get permissionPort() {
      return {
        async list(): Promise<PortResult<ReadonlyArray<HostPendingPermission>>> {
          if (options.seedPermission !== true) return { ok: false, error: "permission surface unavailable" }
          permissionCalls.push({ method: "list", input: {} })
          if (permissionListResult?.error !== undefined) return { ok: false, error: "list failed" }
          return { ok: true, value: permissionListResult?.data ?? permissionAsks }
        },
        async listForSession(input: { readonly sessionID: string; readonly directory?: string }): Promise<PortResult<ReadonlyArray<HostPendingPermission>>> {
          if (options.seedPermission !== true) return { ok: false, error: "permission surface unavailable" }
          permissionCalls.push({ method: "listForSession", input })
          if (permissionListForSessionResult?.error !== undefined) return { ok: false, error: "list failed" }
          return { ok: true, value: permissionListForSessionResult?.data ?? permissionAsks }
        },
        async reply(input: {
          readonly sessionID: string
          readonly requestID: string
          readonly reply: string
          readonly message?: string
          readonly directory?: string
        }): Promise<PortResult<boolean>> {
          if (options.seedPermission !== true) return { ok: false, error: "permission surface unavailable" }
          permissionCalls.push({ method: "reply", input })
          if (permissionReplyResult.error !== undefined) return { ok: false, error: "reply failed" }
          return { ok: true, value: permissionReplyResult.data === true }
        },
      }
    },
    ...(options.seedPermission === true
      ? {
          permission: {
            get calls() {
              return permissionCalls
            },
            seedAsks(asks) {
              permissionAsks = asks
            },
            setListResult(result) {
              permissionListResult = result
            },
            setListForSessionResult(result) {
              permissionListForSessionResult = result
            },
            setReplyResult(result) {
              permissionReplyResult = result
            },
            async list() {
              permissionCalls.push({ method: "list", input: {} })
              if (permissionListResult !== undefined) return permissionListResult
              return { data: permissionAsks }
            },
            async listForSession(input) {
              permissionCalls.push({ method: "listForSession", input })
              if (permissionListForSessionResult !== undefined) return permissionListForSessionResult
              return { data: permissionAsks }
            },
            async reply(input) {
              permissionCalls.push({ method: "reply", input })
              return permissionReplyResult
            },
          } satisfies FakePermissionSurface,
        }
      : {}),
    seedMessages(sessionID, msgs) {
      const list = messages.get(sessionID) ?? []
      list.push(...msgs)
      messages.set(sessionID, list)
    },
    seedSession(next) {
      sessions.set(next.id, next)
    },
    setPromptAsyncResult(result) {
      promptAsyncResult = result
      promptAsyncReject = { shouldThrow: false, error: undefined }
    },
    setPromptAsyncError(error) {
      promptAsyncResult = { error }
      promptAsyncReject = { shouldThrow: false, error: undefined }
    },
    setPromptAsyncRejection(error) {
      promptAsyncReject = { shouldThrow: true, error }
    },
    setStatusResult(result) {
      statusResult = result
    },
    setGetResult(result) {
      getResult = result
    },
    setChildrenResult(result) {
      childrenResult = result
    },
    setTurnFailure(error) {
      turnFailure = error
    },
    setTurnLatency(ms) {
      turnLatencyMs = ms
    },

    async createSession(input) {
      const result = await session.create({
        body: {
          ...(input.parentID !== undefined ? { parentID: input.parentID } : {}),
          ...(input.model !== null ? { model: input.model } : {}),
          agent: input.agentName,
          title: input.title,
        },
        query: { directory: input.directory },
      })
      if (result.error !== undefined) return { ok: false, error: String((result.error as { message?: string }).message ?? result.error) }
      if (result.data === undefined) return { ok: false, error: "session create returned no data" }
      return { ok: true, value: toHostSession(result.data) }
    },
    async getSession(input) {
      const result = await session.get({ path: { id: input.sessionID }, ...(input.directory !== undefined ? { query: { directory: input.directory } } : {}) })
      if (result.error !== undefined) return { ok: false, error: "read failed" }
      if (result.data === undefined) return { ok: true, status: "not-found" }
      return { ok: true, status: "found", session: toHostSession(result.data) }
    },
    async listChildSessions(input) {
      const result = await session.children({ path: { id: input.parentID }, query: { directory: input.directory } })
      if (result.error !== undefined) return { ok: false, error: "children failed" }
      return { ok: true, value: (result.data ?? []).map(toHostSession) }
    },
    async readSessionTailEntryId(input) {
      const list = await readMessagesViaSurface(input.sessionID, input.directory)
      return { ok: true, value: list[list.length - 1]?.info.id }
    },
    async submitTurn(input) {
      if (typeof session.promptAsync !== "function") {
        return { ok: false, error: "promptAsync capability unavailable on installed SDK" }
      }
      let result: FixtureResult<void | undefined>
      try {
        result = await session.promptAsync({
          path: { id: input.sessionID },
          query: { directory: input.directory },
          body: {
            agent: input.agentName,
            messageID: input.requestMessageID,
            ...(input.model !== null ? { model: input.model } : {}),
            parts: [{ type: "text", text: input.prompt }],
          },
        })
      } catch (error) {
        throw error
      }
      if (result.error !== undefined) {
        if (hasNumericStatus(result.error)) throw result.error
        return { ok: false, error: "acknowledgement lost" }
      }
      return { ok: true, value: undefined }
    },
    async readTurn(input) {
      record("readTurn", input)
      if (turnLatencyMs > 0) await new Promise((resolve) => setTimeout(resolve, turnLatencyMs))
      if (turnFailure !== undefined) {
        const error = turnFailure
        turnFailure = undefined
        throw error
      }
      const list = await readMessagesViaSurface(input.sessionID, input.directory)
      return { ok: true, value: buildHostTurnSnapshot(list, input.sessionID, input.requestMessageID, input.reservedAt) }
    },
    async readSessionStatus(input) {
      let result: FixtureResult<Readonly<Record<string, FixtureSessionStatus>>>
      try {
        result = await session.status({ query: { directory: input.directory } })
      } catch (error) {
        return { ok: false, error: String(error) }
      }
      if (result.error !== undefined) return { ok: false, error: "status failed" }
      const map = result.data
      if (map === undefined || map === null || typeof map !== "object") return { ok: true, value: undefined }
      const status = map[input.sessionID]
      if (status === undefined) return { ok: true, value: "idle" }
      const type = status.type.toLowerCase()
      return { ok: true, value: type === "idle" || type === "busy" || type === "retry" ? type : undefined }
    },
    async readCallerContextTokens(input) {
      const list = await readMessagesViaSurface(input.sessionID, input.directory)
      for (let i = list.length - 1; i >= 0; i--) {
        const info = list[i]?.info
        if (info === undefined || !isAssistant(info) || info.time?.completed === undefined) continue
        const t = info.tokens
        if (t === undefined) continue
        const parts = [t.input, t.output, t.reasoning, t.cache?.read, t.cache?.write]
        if (parts.every((part) => part === undefined)) continue
        const value = parts.reduce((sum: number, part) => sum + (part ?? 0), 0)
        if (value > 0) return { ok: true, value }
      }
      return { ok: true, value: undefined }
    },
    async readLastHumanUserMessageId(input) {
      let result: FixtureResult<ReadonlyArray<FixtureMessage>>
      try {
        result = await session.messages({ path: { id: input.sessionID }, query: { directory: input.directory } })
      } catch (error) {
        return { ok: false, error: String(error) }
      }
      if (result.error !== undefined) return { ok: false, error: "read failed" }
      if (result.data === undefined) return { ok: true, value: undefined }
      for (let i = result.data.length - 1; i >= 0; i--) {
        const message = result.data[i]
        if (message === undefined || message.info.role !== "user") continue
        if (host.pluginInjectedMessageIDs.has(message.info.id)) continue
        const hasText = message.parts.some((part) => part.type === "text" && part.text.trim().length > 0 && part.injected !== true)
        if (hasText) return { ok: true, value: message.info.id }
      }
      return { ok: true, value: undefined }
    },
    async interruptSession(input) {
      const result = await session.abort({ path: { id: input.sessionID }, query: { directory: input.directory } })
      if (result.error !== undefined) return { ok: false, error: "abort failed" }
      return { ok: true, value: result.data === true }
    },
  }
  return host
}

// ---------------------------------------------------------------------------
// Journal helpers for the fake host
// ---------------------------------------------------------------------------

export interface TestAppendInput {
  readonly jobID: string
  readonly directory: string
  readonly record: JournalRecord
  readonly messageID?: string
}

export async function appendRecord(host: FakeHost, input: TestAppendInput): Promise<{ ok: true; value: { messageID: string } } | { ok: false; error: { message: string } }> {
  const result = await host.journal.append({ jobID: input.jobID, directory: input.directory, record: input.record })
  if (!result.ok) return { ok: false, error: { message: result.error } }
  return { ok: true, value: { messageID: input.messageID ?? ("message_id" in input.record ? input.record.message_id : "msg_test") } }
}

export async function createJob(
  host: FakeHost,
  input: {
    readonly parentID: string
    readonly directory: string
    readonly role: DispatchRole
    readonly agentName: string
    readonly modelChain: ReadonlyArray<string | null>
    readonly prompt: string
    readonly clock: Clock
    readonly protocol?: JobSpec["protocol"]
    readonly stage?: JobSpec["stage"]
    readonly tier?: JobSpec["tier"]
    readonly bindModels?: boolean
    readonly sessionID?: string
    readonly continuedFrom?: string
  },
): Promise<{ ok: true; value: { jobID: string } } | { ok: false; error: { message: string; jobID?: string } }> {
  return createJobInJournal(host.journal, host, input)
}

export async function createAttemptSession(
  host: FakeHost,
  input: {
    readonly jobID: string
    readonly directory: string
    readonly role: DispatchRole
    /** Defaults to the role, mirroring a spec whose agent equals its role. */
    readonly agentName?: string
    /** Raw chain entry for the attempt; defaults to null (host-registered model). */
    readonly model?: string | null
  },
): Promise<{ ok: true; value: { sessionID: string } } | { ok: false; error: { message: string } }> {
  return createAttemptSessionInJournal(host, {
    jobID: input.jobID,
    directory: input.directory,
    role: input.role,
    agentName: input.agentName ?? input.role,
    model: input.model ?? null,
  })
}

export async function loadJob(
  host: FakeHost,
  input: { readonly jobID: string; readonly directory: string; readonly expectedParentID: string },
): Promise<PortResult<LoadedJournal>> {
  return host.journal.loadJob({ ...input, sessionPort: host })
}

// ---------------------------------------------------------------------------
// Permission ledger + probe fakes
// ---------------------------------------------------------------------------

/**
 * Simple probe over the fake ledger: every active ask in the ledger's
 * directories that belongs to the observed job's session subtree is surfaced.
 * The adapter owns the production lineage/pull/sanitization probe; these tests
 * assert the engine's handling of an already-sanitized probe result.
 */
export function createFakePendingAsksProbe(
  host: FakeHost,
  registry: PermissionAskRegistry,
  _clock: Clock,
): PendingAsksProbe {
  return async (context: PendingAskProbeContext): Promise<PendingAsksProbeResult> => {
    const directories = new Set<string>()
    for (const entry of registry.getActive(FAKE_DIRECTORY)) directories.add(entry.directory)
    const asks: PendingAsk[] = []
    for (const entry of registry.getActive(FAKE_DIRECTORY)) {
      const jobChain = [{ job_id: context.jobID, role: context.role, session_id: context.childSessionID }]
      asks.push({
        requestID: entry.requestID,
        sessionID: entry.sessionID,
        permission: entry.permission,
        patterns: (entry.patterns.length > 0 ? entry.patterns : ["*"]) as unknown as PendingAsk["patterns"],
        age_ms: 0,
        job_chain: jobChain as unknown as PendingAsk["job_chain"],
      })
    }
    void directories
    return { asks, isDispatchedSubsessionCaller: false, allAlreadySurfacedInCurrentTurn: false }
  }
}

export function seedPermissionAsk(
  registry: PermissionAskRegistry,
  ask: { readonly requestID: string; readonly sessionID: string; readonly permission: string; readonly patterns: ReadonlyArray<string>; readonly directory?: string },
  now: number,
): void {
  registry.onAsked(
    {
      requestID: ask.requestID,
      sessionID: ask.sessionID,
      directory: ask.directory ?? FAKE_DIRECTORY,
      permission: ask.permission,
      patterns: ask.patterns,
    },
    now,
  )
}

export function seedLivePermissionAsk(
  host: FakeHost,
  registry: PermissionAskRegistry,
  ask: FixturePendingPermission,
  now: number,
): void {
  registry.onAsked(
    { requestID: ask.id, sessionID: ask.sessionID, directory: FAKE_DIRECTORY, permission: ask.permission, patterns: ask.patterns },
    now,
  )
  host.permission?.seedAsks([ask])
}

export function makeJobSpec(overrides: Partial<JobSpec> & { role?: DispatchRole } = {}): JobSpec {
  return {
    v: 1,
    kind: "job-spec",
    role: overrides.role ?? "consultant-analyst",
    agent_name: overrides.agent_name ?? "consultant-analyst",
    model_chain: overrides.model_chain ?? ["opencode-go/qwen3.8-max"],
    prompt: overrides.prompt ?? "analyze this",
    parent_id: overrides.parent_id ?? FAKE_PARENT_ID,
    directory: overrides.directory ?? FAKE_DIRECTORY,
    created_at: overrides.created_at ?? 1_000_000,
    ...(overrides.protocol !== undefined ? { protocol: overrides.protocol } : {}),
    ...(overrides.stage !== undefined ? { stage: overrides.stage } : {}),
    ...(overrides.tier !== undefined ? { tier: overrides.tier } : {}),
    ...(overrides.bind_models !== undefined ? { bind_models: overrides.bind_models } : {}),
    ...(overrides.session_id !== undefined ? { session_id: overrides.session_id } : {}),
    ...(overrides.continued_from !== undefined ? { continued_from: overrides.continued_from } : {}),
  }
}

export const validRoleSpecs: Array<{ label: string; role: DispatchRole; record: JobSpec }> = [
  { label: "common-explorer", role: "common-explorer", record: makeJobSpec({ role: "common-explorer", agent_name: "common-explorer", model_chain: ["opencode-go/deepseek-v4.1-flash"] }) },
  { label: "consultant-analyst", role: "consultant-analyst", record: makeJobSpec({ role: "consultant-analyst", agent_name: "consultant-analyst", model_chain: ["opencode-go/qwen3.8-max"] }) },
  { label: "consultant-critic", role: "consultant-critic", record: makeJobSpec({ role: "consultant-critic", agent_name: "consultant-critic", model_chain: ["opencode/gemini-3.8-flash"] }) },
  { label: "code-reviewer-senior", role: "code-reviewer-senior", record: makeJobSpec({ role: "code-reviewer-senior", agent_name: "code-reviewer-senior", model_chain: ["opencode-go/kimi-k3.1-pro"] }) },
  { label: "code-reviewer-junior", role: "code-reviewer-junior", record: makeJobSpec({ role: "code-reviewer-junior", agent_name: "code-reviewer-junior", model_chain: ["opencode-go/claude-haiku-5-5"] }) },
  { label: "consultant-auditor", role: "consultant-auditor", record: makeJobSpec({ role: "consultant-auditor", agent_name: "consultant-auditor", model_chain: ["opencode/gemini-3.8-flash"] }) },
  { label: "writer-bundled", role: "author-writer-senior", record: makeJobSpec({ role: "author-writer-senior", agent_name: "author-writer-senior", model_chain: ["opencode/claude-sonnet-5-5"] }) },
  { label: "writer-delegate-model", role: "author-writer-senior", record: makeJobSpec({ role: "author-writer-senior", agent_name: "host-writer", model_chain: ["custom/model"] }) },
  { label: "writer-delegate-null", role: "author-writer-senior", record: makeJobSpec({ role: "author-writer-senior", agent_name: "host-writer", model_chain: [null] }) },
  { label: "writer-junior", role: "author-writer-junior", record: makeJobSpec({ role: "author-writer-junior", agent_name: "author-writer-junior", model_chain: ["opencode-go/claude-haiku-5-5"] }) },
  { label: "author-reviewer-senior", role: "author-reviewer-senior", record: makeJobSpec({ role: "author-reviewer-senior", agent_name: "author-reviewer-senior", model_chain: ["opencode-go/kimi-k3.1-pro"] }) },
  { label: "author-reviewer-junior", role: "author-reviewer-junior", record: makeJobSpec({ role: "author-reviewer-junior", agent_name: "author-reviewer-junior", model_chain: ["opencode-go/deepseek-v4.1-flash"] }) },
  { label: "simple", role: "simple", record: makeJobSpec({ role: "simple", agent_name: "simple", model_chain: ["opencode-go/deepseek-v4.1-flash"] }) },
  { label: "code-engineer-senior", role: "code-engineer-senior", record: makeJobSpec({ role: "code-engineer-senior", agent_name: "code-engineer-senior", model_chain: ["opencode-go/deepseek-v4.1-flash"] }) },
  { label: "code-engineer-junior", role: "code-engineer-junior", record: makeJobSpec({ role: "code-engineer-junior", agent_name: "code-engineer-junior", model_chain: ["opencode-go/glm-5.3-flash"] }) },
  { label: "consultant", role: "consultant", record: makeJobSpec({ role: "consultant", agent_name: "consultant", model_chain: ["opencode-go/glm-5.3"] }) },
  { label: "author", role: "author", record: makeJobSpec({ role: "author", agent_name: "author", model_chain: ["opencode-go/gemini-4-argon"] }) },
]

export { DISPATCH_MARKER, PermissionAskRegistry }
export { parseJournalRecord }
export type { HostPermissionPort }

/** Deterministic fake clock; `advance(ms)` resolves due sleepers. */
export function createFakeClock(startMs = 0): Clock & { advance(ms: number): void } {
  let now = startMs
  type Sleeper = { deadline: number; resolve: () => void; reject: (err: Error) => void }
  const sleepers = new Set<Sleeper>()
  return {
    now: () => now,
    sleep: (ms, signal) => {
      if (signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"))
      return new Promise<void>((resolve, reject) => {
        const entry: Sleeper = { deadline: now + ms, resolve, reject }
        sleepers.add(entry)
        if (signal) {
          const onAbort = (): void => {
            sleepers.delete(entry)
            reject(new DOMException("aborted", "AbortError"))
          }
          signal.addEventListener("abort", onAbort, { once: true })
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
  }
}
