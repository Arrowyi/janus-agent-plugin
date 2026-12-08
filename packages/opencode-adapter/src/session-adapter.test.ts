import { describe, expect, it } from "bun:test"

import {
  CALLER_TOKEN_CACHE_TTL_MS,
  PLUGIN_TURN_METADATA_KEY,
  createSessionAdapter,
  type RetryScheduleSignal,
  type V2AssistantEntry,
  type V2AssistantPart,
  type V2CompactionEntry,
  type V2ControlEntry,
  type V2IdleEntry,
  type V2SessionDomain,
  type V2SessionEntry,
  type V2SessionInfo,
  type V2TokenUsage,
  type V2UserEntry,
} from "./session-adapter.ts"

interface Call {
  readonly method: string
  readonly input?: unknown
}

function makeDomain() {
  const sessions = new Map<string, V2SessionInfo>()
  const entries = new Map<string, V2SessionEntry[]>()
  const calls: Call[] = []
  const domain: V2SessionDomain = {
    async list(input) {
      calls.push({ method: "list", input })
      return { data: [...sessions.values()] }
    },
    async create(input) {
      calls.push({ method: "create", input })
      const info: V2SessionInfo = {
        id: "ses_created",
        ...(input.parentID !== undefined ? { parentID: input.parentID } : {}),
        title: input.title,
        time: { created: 100, updated: 100 },
        location: { directory: input.location.directory },
      }
      sessions.set(info.id, info)
      return info
    },
    async get(input) {
      calls.push({ method: "get", input })
      const info = sessions.get(input.sessionID)
      if (info === undefined) throw { _tag: "SessionNotFoundError" }
      return info
    },
    async prompt(input) {
      calls.push({ method: "prompt", input })
      const list = entries.get(input.sessionID) ?? []
      list.push({ type: "user", id: input.id, time: { created: 200 }, text: input.text, metadata: input.metadata })
      entries.set(input.sessionID, list)
      return {}
    },
    async context(input) {
      calls.push({ method: "context", input })
      return [...(entries.get(input.sessionID) ?? [])]
    },
    async interrupt(input) {
      calls.push({ method: "interrupt", input })
      return { interrupted: true }
    },
  }
  return { domain, sessions, entries, calls }
}

function sessionInfo(
  id: string,
  time: { created: number; updated: number; busy?: number; idle?: number },
  directory = "/work",
  extra: Record<string, unknown> = {},
): V2SessionInfo {
  return { id, time, location: { directory }, ...extra }
}

function userEntry(id: string, text: string, metadata?: Record<string, unknown>): V2UserEntry {
  return { type: "user", id, time: { created: 0 }, text, ...(metadata !== undefined ? { metadata } : {}) }
}

function assistantEntry(
  id: string,
  createdAt: number,
  options: {
    readonly completed?: number
    readonly text?: string
    readonly finish?: string
    readonly error?: unknown
    readonly tokens?: V2TokenUsage
    readonly tool?: { readonly name: string; readonly status: string; readonly created: number; readonly ran?: number; readonly completed?: number }
  } = {},
): V2AssistantEntry {
  const content: V2AssistantPart[] = []
  if (options.text !== undefined) content.push({ type: "text", text: options.text })
  if (options.tool !== undefined) {
    content.push({
      type: "tool",
      id: `${id}-tool`,
      name: options.tool.name,
      state: { status: options.tool.status },
      time: {
        created: options.tool.created,
        ...(options.tool.ran !== undefined ? { ran: options.tool.ran } : {}),
        ...(options.tool.completed !== undefined ? { completed: options.tool.completed } : {}),
      },
    })
  }
  return {
    type: "assistant",
    id,
    time: { created: createdAt, ...(options.completed !== undefined ? { completed: options.completed } : {}) },
    content,
    ...(options.finish !== undefined ? { finish: options.finish } : {}),
    ...(options.error !== undefined ? { error: options.error } : {}),
    ...(options.tokens !== undefined ? { tokens: options.tokens } : {}),
  }
}

function compactionEntry(id: string, createdAt: number): V2CompactionEntry {
  return { type: "compaction", id, time: { created: createdAt }, status: "completed" }
}

function idleEntry(id: string, createdAt: number, outcome: "succeeded" | "failed" | "interrupted" = "succeeded"): V2IdleEntry {
  return { type: "idle", id, time: { created: createdAt }, outcome }
}

function controlEntry(type: V2ControlEntry["type"], id: string): V2ControlEntry {
  return { type, id, time: { created: 0 } }
}

const TOKENS: V2TokenUsage = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } }

describe("createSession", () => {
  it("omits the model field when the port model is null and binds agent + directory", async () => {
    const fake = makeDomain()
    let captured: unknown
    fake.domain.create = async (input) => {
      captured = input
      return sessionInfo("ses_created", { created: 1, updated: 1 }, input.location.directory)
    }
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.createSession({
      parentID: "ses_parent",
      title: "dispatch",
      directory: "/work",
      agentName: "code-engineer-junior",
      model: null,
    })
    expect(result.ok).toBe(true)
    expect(captured).toEqual({
      parentID: "ses_parent",
      title: "dispatch",
      agent: "code-engineer-junior",
      location: { directory: "/work" },
    })
    expect((captured as Record<string, unknown>).model).toBeUndefined()
    if (result.ok) {
      expect(result.value).toEqual({
        id: "ses_created",
        directory: "/work",
        title: "",
        time: { created: 1, updated: 1 },
      })
    }
  })

  it("maps the port model to { id, providerID } and the created session summary", async () => {
    const fake = makeDomain()
    let captured: { readonly model?: { readonly id: string; readonly providerID: string } } | undefined
    fake.domain.create = async (input) => {
      captured = input
      return {
        id: "ses_created",
        parentID: "ses_parent",
        title: undefined,
        time: { created: 5, updated: 7, busy: 6 },
        location: { directory: "/work" },
      }
    }
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.createSession({
      title: "dispatch",
      directory: "/work",
      agentName: "code-engineer-junior",
      model: { providerID: "openai", modelID: "gpt-x" },
    })
    expect(captured?.model).toEqual({ id: "gpt-x", providerID: "openai" })
    expect(result).toEqual({
      ok: true,
      value: {
        id: "ses_created",
        parentID: "ses_parent",
        directory: "/work",
        title: "",
        time: { created: 5, updated: 7, busy: 6 },
      },
    })
  })

  it("maps a create failure to ok:false", async () => {
    const fake = makeDomain()
    fake.domain.create = async () => {
      throw new Error("create boom")
    }
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.createSession({ title: "t", directory: "/w", agentName: "code-engineer-junior", model: null })
    expect(result).toEqual({ ok: false, error: "create boom" })
  })
})

describe("getSession", () => {
  it("returns found for a mapped session", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses_a", sessionInfo("ses_a", { created: 1, updated: 2, idle: 2 }, "/ws"))
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.getSession({ sessionID: "ses_a" })).toEqual({
      ok: true,
      status: "found",
      session: { id: "ses_a", directory: "/ws", title: "", time: { created: 1, updated: 2, idle: 2 } },
    })
  })

  it("maps a typed SessionNotFoundError to not-found", async () => {
    const fake = makeDomain()
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.getSession({ sessionID: "ses_missing" })).toEqual({ ok: true, status: "not-found" })
  })

  it("maps any other error to ok:false", async () => {
    const fake = makeDomain()
    fake.domain.get = async () => {
      throw new Error("transport down")
    }
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.getSession({ sessionID: "ses_a" })).toEqual({ ok: false, error: "transport down" })
  })
})

describe("listChildSessions", () => {
  it("filters by parent and orders oldest-first deterministically", async () => {
    const fake = makeDomain()
    fake.sessions.set("p", sessionInfo("p", { created: 0, updated: 0 }))
    fake.sessions.set("b", sessionInfo("b", { created: 20, updated: 20 }, "/ws", { parentID: "p" }))
    fake.sessions.set("a", sessionInfo("a", { created: 10, updated: 10 }, "/ws", { parentID: "p" }))
    fake.sessions.set("other", sessionInfo("other", { created: 5, updated: 5 }, "/ws", { parentID: "q" }))
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.listChildSessions({ parentID: "p", directory: "/ws" })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.map((child) => child.id)).toEqual(["a", "b"])
  })

  it("maps a list failure to ok:false", async () => {
    const fake = makeDomain()
    fake.domain.list = async () => {
      throw new Error("list boom")
    }
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.listChildSessions({ parentID: "p", directory: "/ws" })).toEqual({ ok: false, error: "list boom" })
  })
})

describe("readSessionTailEntryId", () => {
  it("returns the last transcript entry id", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [userEntry("msg_1", "hi"), assistantEntry("msg_2", 1)])
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.readSessionTailEntryId({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "msg_2" })
  })

  it("returns undefined for an empty transcript", async () => {
    const fake = makeDomain()
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.readSessionTailEntryId({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: undefined })
  })

  it("maps a context failure to ok:false", async () => {
    const fake = makeDomain()
    fake.domain.context = async () => {
      throw new Error("context boom")
    }
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.readSessionTailEntryId({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: false, error: "context boom" })
  })
})

describe("submitTurn", () => {
  it("passes the msg_ id, text, and plugin-turn marker verbatim", async () => {
    const fake = makeDomain()
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.submitTurn({
      sessionID: "ses",
      directory: "/ws",
      requestMessageID: "msg_abc123",
      prompt: "do the thing",
      agentName: "code-engineer-junior",
      model: null,
    })
    expect(result).toEqual({ ok: true, value: undefined })
    expect(fake.calls.filter((call) => call.method === "prompt")[0]?.input).toEqual({
      sessionID: "ses",
      id: "msg_abc123",
      text: "do the thing",
      metadata: { [PLUGIN_TURN_METADATA_KEY]: true },
    })
  })

  it("rethrows a status-bearing rejection so the engine can classify a real rejection", async () => {
    const fake = makeDomain()
    fake.domain.prompt = async () => {
      throw { status: 400, message: "bad model" }
    }
    const adapter = createSessionAdapter(fake.domain)
    await expect(
      adapter.submitTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_1", prompt: "p", agentName: "code-engineer-junior", model: null }),
    ).rejects.toEqual({ status: 400, message: "bad model" })
  })

  it("maps a bare rejection to ok:false", async () => {
    const fake = makeDomain()
    fake.domain.prompt = async () => {
      throw new Error("lost ack")
    }
    const adapter = createSessionAdapter(fake.domain)
    expect(
      await adapter.submitTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_1", prompt: "p", agentName: "code-engineer-junior", model: null }),
    ).toEqual({ ok: false, error: "lost ack" })
  })
})

describe("readTurn primary path", () => {
  function seededDomain(entries: V2SessionEntry[]) {
    const fake = makeDomain()
    fake.entries.set("ses", entries)
    return fake
  }

  it("skips control entries, maps assistants/tools/tokens, and stops at the next user", async () => {
    const fake = seededDomain([
      userEntry("msg_req", "run"),
      controlEntry("agent-selected", "ctl_1"),
      assistantEntry("msg_a1", 100, {
        completed: 150,
        text: "Hello",
        finish: "stop",
        tokens: TOKENS,
        tool: { name: "bash", status: "completed", created: 110, ran: 120, completed: 130 },
      }),
      idleEntry("msg_idle", 160),
      userEntry("msg_next", "later"),
      assistantEntry("msg_a2", 200, { text: "next answer" }),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({
      sessionID: "ses",
      directory: "/ws",
      requestMessageID: "msg_req",
      reservedAt: 0,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.requestFound).toBe(true)
    expect(result.value.assistantMessages).toEqual([
      {
        id: "msg_a1",
        createdAt: 100,
        completedAt: 150,
        text: "Hello",
        finish: "stop",
        tokens: TOKENS,
        activityAt: 130,
        toolCalls: [{ name: "bash", status: "completed", startedAt: 120, completedAt: 130 }],
      },
    ])
    expect(result.value.terminalIdle).toEqual({ outcome: "succeeded" })
    expect(result.value.tailMessageID).toBe("msg_a2")
  })

  it("concatenates multiple text parts with newlines", async () => {
    const fake = seededDomain([
      userEntry("msg_req", "run"),
      {
        type: "assistant",
        id: "msg_a1",
        time: { created: 100, completed: 120 },
        content: [
          { type: "text", text: "Hello" },
          { type: "text", text: "world" },
        ],
      },
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_req", reservedAt: 0 })
    expect(result.ok && result.value.assistantMessages[0]?.text).toBe("Hello\nworld")
  })

  it("maps a terminal idle failure outcome", async () => {
    const fake = seededDomain([
      userEntry("msg_req", "run"),
      assistantEntry("msg_a1", 100, { completed: 120, text: "done" }),
      idleEntry("msg_idle", 130, "failed"),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_req", reservedAt: 0 })
    expect(result.ok && result.value.terminalIdle).toEqual({ outcome: "failed" })
  })
})

describe("readTurn post-compaction path", () => {
  it("(i) stays pending when compaction follows the reservation but no qualifying assistant exists", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [compactionEntry("cmp_1", 1_000), idleEntry("msg_idle", 1_001)])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_req", reservedAt: 900 })
    expect(result.ok && result.value).toEqual({
      requestFound: false,
      assistantMessages: [],
      tailMessageID: "msg_idle",
    })
  })

  it("(ii) completes when a qualifying assistant follows the compaction", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [
      compactionEntry("cmp_1", 1_000),
      assistantEntry("msg_a1", 1_100, { completed: 1_150, text: "done" }),
      idleEntry("msg_idle", 1_200),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_req", reservedAt: 900 })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.requestFound).toBe(true)
    expect(result.value.assistantMessages.map((message) => message.id)).toEqual(["msg_a1"])
    expect(result.value.terminalIdle).toEqual({ outcome: "succeeded" })
  })

  it("(iii) stays pending when the compaction predates the reservation", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [
      compactionEntry("cmp_1", 500),
      assistantEntry("msg_a1", 1_100, { completed: 1_150, text: "done" }),
      idleEntry("msg_idle", 1_200),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_req", reservedAt: 900 })
    expect(result.ok && result.value.requestFound).toBe(false)
    expect(result.ok && result.value.terminalIdle).toBeUndefined()
  })

  it("(iv) stays pending when the compaction is before a still-present baseline entry", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [
      compactionEntry("cmp_1", 1_000),
      assistantEntry("msg_baseline", 1_050, { completed: 1_060, text: "prior" }),
      assistantEntry("msg_a1", 1_100, { completed: 1_150, text: "done" }),
      idleEntry("msg_idle", 1_200),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({
      sessionID: "ses",
      directory: "/ws",
      requestMessageID: "msg_req",
      baselineEntryID: "msg_baseline",
      reservedAt: 900,
    })
    expect(result.ok && result.value.requestFound).toBe(false)
  })

  it("(v) never reports a false idle for a control-only compaction slice", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [
      compactionEntry("cmp_1", 1_000),
      controlEntry("agent-selected", "ctl_1"),
      idleEntry("msg_idle", 1_100),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_req", reservedAt: 900 })
    expect(result.ok && result.value.requestFound).toBe(false)
    expect(result.ok && result.value.terminalIdle).toBeUndefined()
  })

  it("(vi) returns only the new assistant after a mid-turn compaction, never the earlier turn's answer", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [
      userEntry("msg_prev", "earlier request"),
      assistantEntry("msg_prev_answer", 500, { completed: 550, text: "earlier answer" }),
      compactionEntry("cmp_1", 1_000),
      assistantEntry("msg_new", 1_100, { completed: 1_150, text: "new answer" }),
      idleEntry("msg_idle", 1_200),
    ])
    const adapter = createSessionAdapter(fake.domain)
    const result = await adapter.readTurn({
      sessionID: "ses",
      directory: "/ws",
      requestMessageID: "msg_continuation",
      baselineEntryID: "msg_prev_answer",
      reservedAt: 900,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.requestFound).toBe(true)
    expect(result.value.assistantMessages.map((message) => message.text)).toEqual(["new answer"])
    expect(result.value.terminalIdle).toEqual({ outcome: "succeeded" })
  })
})

describe("readSessionStatus", () => {
  const now = 100_000
  function retrying(active: boolean): RetryScheduleSignal {
    return { isRetrying: () => active }
  }

  it("(1) reports idle when the current turn carries a terminal idle", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 20, idle: 5 }))
    fake.entries.set("ses", [userEntry("msg_1", "hi"), assistantEntry("msg_a1", 1, { completed: 2 }), idleEntry("msg_i", 3)])
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "idle" })
  })

  it("(2) reports retry when the retry signal is active", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 20 }))
    const adapter = createSessionAdapter(fake.domain, { now: () => now, retrySchedule: retrying(true) })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "retry" })
  })

  it("ignores a retry signal whose idle stamp is newer", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 5, idle: 8 }))
    const adapter = createSessionAdapter(fake.domain, { now: () => now, retrySchedule: retrying(true) })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "idle" })
  })

  it("(3) reports busy when the busy stamp is newer than idle", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 20, idle: 5 }))
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "busy" })
  })

  it("(4) reports idle when no turn or busy evidence remains", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 5, idle: 8 }))
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "idle" })
  })

  it("propagates a transport error", async () => {
    const fake = makeDomain()
    fake.domain.get = async () => {
      throw new Error("status down")
    }
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: false, error: "status down" })
  })

  it("propagates a context read error after a successful session read", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10 }))
    fake.domain.context = async () => {
      throw new Error("context down")
    }
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: false, error: "context down" })
  })

  it("returns undefined for a typed not-found session", async () => {
    const fake = makeDomain()
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses_missing", directory: "/ws" })).toEqual({ ok: true, value: undefined })
  })

  it("does not treat a control-only compaction idle as terminal when busy evidence wins", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 20, idle: 5 }))
    fake.entries.set("ses", [compactionEntry("cmp", 1), controlEntry("agent-selected", "c"), idleEntry("msg_i", 2)])
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "busy" })
  })

  it("does not treat a control-only compaction idle as terminal when retry evidence wins", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 20 }))
    fake.entries.set("ses", [compactionEntry("cmp", 1), controlEntry("agent-selected", "c"), idleEntry("msg_i", 2)])
    const adapter = createSessionAdapter(fake.domain, { now: () => now, retrySchedule: retrying(true) })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "retry" })
  })

  it("falls through to step-4 idle for a control-only compaction idle with no competing evidence", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 5, idle: 8 }))
    fake.entries.set("ses", [compactionEntry("cmp", 1), controlEntry("agent-selected", "c"), idleEntry("msg_i", 2)])
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "idle" })
  })

  it("reports idle via step 1 for an assistant-then-idle current turn", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10, busy: 20, idle: 5 }))
    fake.entries.set("ses", [userEntry("msg_u", "hi"), assistantEntry("msg_a", 1, { completed: 2 }), idleEntry("msg_i", 3)])
    const adapter = createSessionAdapter(fake.domain, { now: () => now })
    expect(await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "idle" })
  })
})

describe("readCallerContextTokens", () => {
  it("sums the five token fields of the newest completed assistant", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10 }))
    fake.entries.set("ses", [
      assistantEntry("msg_old", 1, { completed: 2, tokens: TOKENS }),
      assistantEntry("msg_new", 3, { completed: 4, tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } } }),
      assistantEntry("msg_inflight", 5, { tokens: TOKENS }),
    ])
    const adapter = createSessionAdapter(fake.domain, { now: () => 0 })
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: 150 })
  })

  it("serves a cache hit while time.updated is unchanged within the TTL", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10 }))
    fake.entries.set("ses", [assistantEntry("msg_a", 1, { completed: 2, tokens: TOKENS })])
    const adapter = createSessionAdapter(fake.domain, { now: () => 0 })
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: 15 })
    const contextReads = fake.calls.filter((call) => call.method === "context").length
    // Mutate the transcript without advancing time.updated: the cached value wins.
    fake.entries.set("ses", [assistantEntry("msg_b", 3, { completed: 4, tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })])
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: 15 })
    expect(fake.calls.filter((call) => call.method === "context").length).toBe(contextReads)
  })

  it("invalidates the cache when time.updated advances", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10 }))
    fake.entries.set("ses", [assistantEntry("msg_a", 1, { completed: 2, tokens: TOKENS })])
    const adapter = createSessionAdapter(fake.domain, { now: () => 0 })
    await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 11 }))
    fake.entries.set("ses", [assistantEntry("msg_b", 3, { completed: 4, tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })])
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: 100 })
  })

  it("re-reads after the TTL expires even when time.updated is unchanged", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10 }))
    fake.entries.set("ses", [assistantEntry("msg_a", 1, { completed: 2, tokens: TOKENS })])
    let clock = 0
    const adapter = createSessionAdapter(fake.domain, { now: () => clock })
    await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })
    clock = CALLER_TOKEN_CACHE_TTL_MS + 1
    fake.entries.set("ses", [assistantEntry("msg_b", 3, { completed: 4, tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })])
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: 100 })
  })

  it("never uses the cumulative SessionInfo.tokens", async () => {
    const fake = makeDomain()
    fake.sessions.set(
      "ses",
      sessionInfo("ses", { created: 0, updated: 10 }, "/ws", { tokens: { input: 9999, output: 9999, reasoning: 9999, cache: { read: 0, write: 0 } } }),
    )
    fake.entries.set("ses", [assistantEntry("msg_a", 1, { completed: 2, tokens: TOKENS })])
    const adapter = createSessionAdapter(fake.domain, { now: () => 0 })
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: 15 })
  })

  it("returns undefined when no completed assistant carries tokens", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 10 }))
    fake.entries.set("ses", [assistantEntry("msg_a", 1, { tokens: TOKENS })])
    const adapter = createSessionAdapter(fake.domain, { now: () => 0 })
    expect(await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: undefined })
  })
})

describe("readLastHumanUserMessageId", () => {
  it("returns the newest non-marker, non-empty user message", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [
      userEntry("msg_1", "first"),
      userEntry("msg_2", "   "),
      userEntry("msg_3", "plugin", { [PLUGIN_TURN_METADATA_KEY]: true }),
      userEntry("msg_4", "second"),
    ])
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.readLastHumanUserMessageId({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: "msg_4" })
  })

  it("returns undefined when only marker/empty messages remain", async () => {
    const fake = makeDomain()
    fake.entries.set("ses", [userEntry("msg_1", "plugin", { [PLUGIN_TURN_METADATA_KEY]: true }), userEntry("msg_2", "")])
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.readLastHumanUserMessageId({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: undefined })
  })
})

describe("interruptSession", () => {
  it("returns the host interrupted flag", async () => {
    const fake = makeDomain()
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.interruptSession({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: true, value: true })
  })

  it("maps a throw to ok:false", async () => {
    const fake = makeDomain()
    fake.domain.interrupt = async () => {
      throw new Error("interrupt boom")
    }
    const adapter = createSessionAdapter(fake.domain)
    expect(await adapter.interruptSession({ sessionID: "ses", directory: "/ws" })).toEqual({ ok: false, error: "interrupt boom" })
  })
})

describe("transcript write surface", () => {
  it("writes only through ctx.session.prompt and never puts journal bytes in the transcript", async () => {
    const fake = makeDomain()
    fake.sessions.set("ses", sessionInfo("ses", { created: 0, updated: 0 }))
    fake.entries.set("ses", [userEntry("msg_human", "hi"), assistantEntry("msg_a", 1, { completed: 2, text: "ok", tokens: TOKENS })])
    const adapter = createSessionAdapter(fake.domain, { now: () => 0 })

    await adapter.getSession({ sessionID: "ses" })
    await adapter.listChildSessions({ parentID: "ses", directory: "/ws" })
    await adapter.readSessionTailEntryId({ sessionID: "ses", directory: "/ws" })
    await adapter.readTurn({ sessionID: "ses", directory: "/ws", requestMessageID: "msg_human", reservedAt: 0 })
    await adapter.readCallerContextTokens({ sessionID: "ses", directory: "/ws" })
    await adapter.readLastHumanUserMessageId({ sessionID: "ses", directory: "/ws" })
    await adapter.readSessionStatus({ sessionID: "ses", directory: "/ws" })

    const writes = fake.calls.filter((call) => call.method === "prompt" || call.method === "create" || call.method === "interrupt")
    expect(writes).toEqual([])

    await adapter.submitTurn({
      sessionID: "ses",
      directory: "/ws",
      requestMessageID: "msg_dispatch",
      prompt: "dispatch turn",
      agentName: "code-engineer-junior",
      model: null,
    })
    expect(fake.calls.filter((call) => call.method === "prompt").map((call) => call.input)).toEqual([
      {
        sessionID: "ses",
        id: "msg_dispatch",
        text: "dispatch turn",
        metadata: { [PLUGIN_TURN_METADATA_KEY]: true },
      },
    ])
    expect(JSON.stringify(fake.entries.get("ses"))).not.toContain("attempt-reservation")
  })
})
