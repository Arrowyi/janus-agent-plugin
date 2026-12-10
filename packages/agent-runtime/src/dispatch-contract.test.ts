import { describe, expect, it } from "bun:test"

import {
  DEFAULT_WAIT_MS,
  DISPATCH_ROLES,
  DISPATCH_TIERS,
  DispatchEnvelopeSchema,
  PendingAskSchema,
  PERMISSION_REPLY_DECISIONS,
  PermissionReplyArgsSchema,
  PRODUCTION_WAIT_BUDGET_MS,
  AttemptReceiptSchema,
  AttemptReservationSchema,
  messageIdSchema,
  makeAttemptRequestID,
  makeMessageID,
  parseContinueArgs,
  parseDispatchRole,
  parseJournalRecord,
  parseOutcomeEnvelope,
  parseWaitArgs,
  serializeOutcome,
  type DispatchCancelledEnvelope,
  type DispatchCompletedEnvelope,
  type DispatchEnvelope,
  type GetSessionResult,
  type HostSessionInfo,
  type HostTurnSnapshot,
} from "./dispatch-contract.ts"
import { CONFIG_TIERS } from "./plugin-config.ts"

const FAKE_PARENT_ID = "ses_parent"
const FAKE_JOB_ID = "ses_job"
const FAKE_SESSION_ID = "ses_child"
const FAKE_MESSAGE_ID = "msg_0123456789ab"
const FAKE_DIRECTORY = "/tmp/project"

function assertOk<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(`expected ok, got error: ${result.error.message}`)
  return result.value
}

function assertError(result: { ok: true; value: unknown } | { ok: false; error: { message: string } }): { message: string } {
  if (result.ok) throw new Error(`expected error, got value: ${JSON.stringify(result.value)}`)
  return result.error
}

function makeJobSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    kind: "job-spec",
    role: "consultant-analyst",
    agent_name: "consultant-analyst",
    model_chain: ["opencode-go/qwen3.8-max"],
    prompt: "analyze this",
    parent_id: FAKE_PARENT_ID,
    directory: FAKE_DIRECTORY,
    created_at: 1_000_000,
    ...overrides,
  }
}

function makeAttemptReservation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    kind: "attempt-reservation",
    job_id: FAKE_JOB_ID,
    attempt_index: 0,
    model: "opencode/claude-sonnet-5-5",
    message_id: FAKE_MESSAGE_ID,
    reserved_at: 1_000_000,
    ...overrides,
  }
}

function makeAttemptReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    kind: "attempt-receipt",
    job_id: FAKE_JOB_ID,
    attempt_index: 0,
    session_id: FAKE_SESSION_ID,
    message_id: FAKE_MESSAGE_ID,
    received_at: 1_000_000,
    ...overrides,
  }
}

function makeCancelIntent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, kind: "cancel-intent", job_id: FAKE_JOB_ID, intent_at: 1_000_000, ...overrides }
}

function makeEnvelope(
  status: "pending" | "unknown" | "cancelling",
  overrides: Record<string, unknown> = {},
): DispatchEnvelope {
  return {
    v: 1,
    status,
    job_id: FAKE_JOB_ID,
    role: "consultant-analyst",
    attempt: { index: 0, model: "opencode/claude-sonnet-5-5" },
    session_id: FAKE_SESSION_ID,
    waited_ms: 0,
    reason: "waiting for specialist",
    next: "janus_dispatch_wait",
    ...overrides,
  } as DispatchEnvelope
}

function makeCancelledEnvelope(overrides: Record<string, unknown> = {}): DispatchCancelledEnvelope {
  return {
    v: 1,
    status: "cancelled",
    job_id: FAKE_JOB_ID,
    role: "consultant-analyst",
    attempt: { index: 0, model: "opencode/claude-sonnet-5-5" },
    session_id: FAKE_SESSION_ID,
    waited_ms: 0,
    reason: "cancelled by user",
    next: "janus_dispatch_wait",
    ...overrides,
  } as DispatchCancelledEnvelope
}

function makeCompletedEnvelope(overrides: Record<string, unknown> = {}): DispatchCompletedEnvelope {
  return {
    v: 1,
    status: "completed",
    job_id: FAKE_JOB_ID,
    role: "consultant-analyst",
    attempt: { index: 0, model: "opencode/claude-sonnet-5-5" },
    session_id: FAKE_SESSION_ID,
    waited_ms: 0,
    text: "the final report",
    ...overrides,
  } as DispatchCompletedEnvelope
}

function sampleAsk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestID: "req-1",
    sessionID: FAKE_SESSION_ID,
    permission: "bash",
    patterns: ["ls"],
    age_ms: 0,
    job_chain: [{ job_id: FAKE_JOB_ID, role: "code-engineer-junior", session_id: FAKE_SESSION_ID }],
    ...overrides,
  }
}

describe("dispatch role constants", () => {
  it("exports the canonical roles, budget and default wait", () => {
    expect(DISPATCH_ROLES).toEqual([
      "consultant", "tech-lead", "author", "simple",
      "common-explorer", "consultant-analyst", "consultant-critic", "consultant-auditor", "solution-reviewer",
      "code-engineer-junior", "code-engineer-senior", "code-reviewer-junior", "code-reviewer-senior",
      "author-writer-junior", "author-writer-senior", "author-reviewer-junior", "author-reviewer-senior",
    ])
    expect(PRODUCTION_WAIT_BUDGET_MS).toBe(1_800_000)
    expect(DEFAULT_WAIT_MS).toBe(PRODUCTION_WAIT_BUDGET_MS)
  })

  it("keeps DISPATCH_TIERS in lockstep with the config tier enum", () => {
    expect([...DISPATCH_TIERS]).toEqual([...CONFIG_TIERS])
  })
})

describe("dispatch role parsing", () => {
  it("accepts every canonical role name", () => {
    for (const role of DISPATCH_ROLES) {
      expect(parseDispatchRole(role)).toEqual({ ok: true, value: role })
    }
  })

  it("rejects names that are not dispatch roles", () => {
    for (const role of ["explorer", "writer", "build", "janus", "architect", "nope"]) {
      expect(parseDispatchRole(role).ok).toBe(false)
    }
  })
})

describe("journal record parsing", () => {
  it("parses a job spec and retains agent name and model chain", () => {
    const parsed = assertOk(parseJournalRecord(makeJobSpec()))
    expect(parsed.kind).toBe("job-spec")
    if (parsed.kind !== "job-spec") return
    expect(parsed.role).toBe("consultant-analyst")
    expect(parsed.agent_name).toBe("consultant-analyst")
    expect(parsed.model_chain).toEqual(["opencode-go/qwen3.8-max"])
    expect(parsed.parent_id).toBe(FAKE_PARENT_ID)
    expect(parsed.directory).toBe(FAKE_DIRECTORY)
    expect(parsed.prompt).toBe("analyze this")
    expect(parsed.created_at).toBe(1_000_000)
    expect(parsed.v).toBe(1)
  })

  it("represents an undefined delegate model as explicit null", () => {
    const parsed = assertOk(parseJournalRecord(makeJobSpec({ role: "author-writer-senior", model_chain: [null] })))
    expect(parsed.kind).toBe("job-spec")
    if (parsed.kind === "job-spec") expect(parsed.model_chain).toEqual([null])
  })

  it("parses attempt reservation, receipt and cancel intent", () => {
    const reservation = assertOk(parseJournalRecord(makeAttemptReservation()))
    expect(reservation.kind).toBe("attempt-reservation")
    if (reservation.kind === "attempt-reservation") {
      expect(reservation.job_id).toBe(FAKE_JOB_ID)
      expect(reservation.attempt_index).toBe(0)
      expect(reservation.message_id).toBe(FAKE_MESSAGE_ID)
      expect(reservation.reserved_at).toBe(1_000_000)
    }

    const receipt = assertOk(parseJournalRecord(makeAttemptReceipt()))
    expect(receipt.kind).toBe("attempt-receipt")
    if (receipt.kind === "attempt-receipt") {
      expect(receipt.session_id).toBe(FAKE_SESSION_ID)
      expect(receipt.message_id).toBe(FAKE_MESSAGE_ID)
    }

    const cancel = assertOk(parseJournalRecord(makeCancelIntent({ reason: "user request" })))
    expect(cancel.kind).toBe("cancel-intent")
    if (cancel.kind === "cancel-intent") expect(cancel.reason).toBe("user request")

    const cancelNoReason = assertOk(parseJournalRecord(makeCancelIntent()))
    expect(cancelNoReason.kind).toBe("cancel-intent")
    if (cancelNoReason.kind === "cancel-intent") expect(cancelNoReason.reason).toBeUndefined()
  })

  it("rejects corrupt records with typed errors", () => {
    const base = makeJobSpec()
    expect(assertError(parseJournalRecord({ ...base, v: 2 })).message).toContain("version")
    expect(assertError(parseJournalRecord({ ...base, kind: "job-spec-v2" })).message).toContain("kind")
    expect(assertError(parseJournalRecord({ ...base, parent_id: undefined })).message.length).toBeGreaterThan(0)
    expect(assertError(parseJournalRecord({ ...base, directory: "" })).message.length).toBeGreaterThan(0)
    expect(assertError(parseJournalRecord({ ...base, role: "oracle" })).message.length).toBeGreaterThan(0)
    expect(assertError(parseJournalRecord({ ...base, model_chain: "not-an-array" })).message.length).toBeGreaterThan(0)

    const receipt = makeAttemptReceipt()
    expect(assertError(parseJournalRecord({ ...receipt, session_id: undefined })).message).toContain("session_id")
    expect(assertError(parseJournalRecord({ ...receipt, message_id: undefined })).message).toContain("message_id")
    expect(assertError(parseJournalRecord({ ...makeAttemptReservation(), message_id: "not-msg-prefixed" })).message).toContain("message_id")
  })
})

describe("legacy journal read normalization (QS2)", () => {
  it("maps a legacy job-spec role + fast tier to the junior seat", () => {
    for (const [legacy, junior] of [
      ["code-engineer", "code-engineer-junior"],
      ["code-reviewer", "code-reviewer-junior"],
      ["author-writer", "author-writer-junior"],
      ["author-reviewer", "author-reviewer-junior"],
    ] as const) {
      const parsed = assertOk(parseJournalRecord(makeJobSpec({ role: legacy, tier: "fast" })))
      expect(parsed.kind).toBe("job-spec")
      if (parsed.kind === "job-spec") expect(parsed.role).toBe(junior)
    }
  })

  it("maps a legacy job-spec role with standard/deep/absent tier to the senior seat", () => {
    for (const [legacy, senior] of [
      ["code-engineer", "code-engineer-senior"],
      ["code-reviewer", "code-reviewer-senior"],
      ["author-writer", "author-writer-senior"],
      ["author-reviewer", "author-reviewer-senior"],
    ] as const) {
      for (const tier of ["standard", "deep", undefined] as const) {
        const parsed = assertOk(parseJournalRecord(makeJobSpec({ role: legacy, ...(tier === undefined ? {} : { tier }) })))
        expect(parsed.kind).toBe("job-spec")
        if (parsed.kind === "job-spec") expect(parsed.role).toBe(senior)
      }
    }
  })

  it("does not normalize non-job-spec records or canonical roles", () => {
    // Non-job-spec records are never normalized: a stray `role` on a
    // reservation is not stripped, so strict parsing rejects it.
    assertError(parseJournalRecord(makeAttemptReservation({ role: "code-engineer" })))
    const canonical = assertOk(parseJournalRecord(makeJobSpec({ role: "code-engineer-junior", tier: "standard" })))
    if (canonical.kind === "job-spec") expect(canonical.role).toBe("code-engineer-junior")
  })

  it("never resolves a prototype-key role through Object.prototype", () => {
    // `Object.hasOwn` is the guard: a crafted `"constructor"`/`"__proto__"`
    // role must not read a prototype value and be rewritten into a seat.
    for (const role of ["constructor", "__proto__", "toString", "hasOwnProperty"] as const) {
      assertError(parseJournalRecord(makeJobSpec({ role })))
    }
  })
})

describe("loosened message id schema", () => {
  it("accepts the host-exact msg_<12hex><14base62> shape", () => {
    expect(messageIdSchema.safeParse("msg_0123456789abABCDEFGHIJKLMN").success).toBe(true)
  })

  it("accepts other msg_ forms on the [0-9A-Za-z_-] alphabet", () => {
    for (const id of ["msg_abc", "msg_attempt-1", "msg_A_b-9", "msg_0"]) {
      expect(messageIdSchema.safeParse(id).success).toBe(true)
    }
  })

  it("rejects ids that are not msg_ prefixed", () => {
    for (const id of ["msg-attempt-1", "not-msg-prefixed", "msg", "msg_", "", "MSG_abc", "msg abc"]) {
      expect(messageIdSchema.safeParse(id).success).toBe(false)
    }
    expect(AttemptReceiptSchema.safeParse(makeAttemptReceipt({ message_id: "msg-attempt-1" })).success).toBe(false)
    expect(AttemptReservationSchema.safeParse(makeAttemptReservation({ message_id: "msg_ok" })).success).toBe(true)
  })
})

describe("attempt reservation baseline and reserved_at", () => {
  it("validates a reservation with baseline_entry_id and reserved_at", () => {
    const withBaseline = assertOk(parseJournalRecord(makeAttemptReservation({ baseline_entry_id: "msg_baseline", reserved_at: 1_700_000_000_000 })))
    expect(withBaseline.kind).toBe("attempt-reservation")
    if (withBaseline.kind === "attempt-reservation") {
      expect(withBaseline.baseline_entry_id).toBe("msg_baseline")
      expect(withBaseline.reserved_at).toBe(1_700_000_000_000)
    }
  })

  it("validates a reservation without baseline_entry_id (fresh session)", () => {
    const withoutBaseline = assertOk(parseJournalRecord(makeAttemptReservation()))
    expect(withoutBaseline.kind).toBe("attempt-reservation")
    if (withoutBaseline.kind === "attempt-reservation") expect(withoutBaseline.baseline_entry_id).toBeUndefined()
  })

  it("requires reserved_at as an integer ms epoch", () => {
    expect(parseJournalRecord(makeAttemptReservation({ reserved_at: undefined })).ok).toBe(false)
    expect(parseJournalRecord(makeAttemptReservation({ reserved_at: 1.5 })).ok).toBe(false)
    expect(parseJournalRecord(makeAttemptReservation({ baseline_entry_id: "" })).ok).toBe(false)
  })
})

describe("message id generator", () => {
  const FORMAT = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/

  it("makes host-exact ascending message ids", () => {
    for (let i = 0; i < 50; i++) {
      const id = makeMessageID()
      expect(id).toMatch(FORMAT)
      expect(id).toHaveLength(30)
    }
    expect(makeAttemptRequestID()).toMatch(FORMAT)
  })

  it("keeps the encoded 48-bit time prefix monotonic non-decreasing", () => {
    const prefixes: string[] = []
    for (let i = 0; i < 256; i++) prefixes.push(makeMessageID().slice(4, 16))
    for (let i = 1; i < prefixes.length; i++) {
      expect(prefixes[i]! >= prefixes[i - 1]!).toBe(true)
    }
  })

  it("encodes the current time in the high 36 bits of the 48-bit prefix", () => {
    const id = makeMessageID()
    const value = BigInt(`0x${id.slice(4, 16)}`)
    const decoded = Number(value >> 12n)
    const period = 2 ** 36
    const nowMod = Date.now() % period
    const rawDiff = Math.abs(decoded - nowMod)
    expect(Math.min(rawDiff, period - rawDiff)).toBeLessThan(5_000)
  })
})

describe("outcome envelope parser (successor parity tests)", () => {
  it("round-trips nonterminal and cancelled envelopes", () => {
    const pending = makeEnvelope("pending", { waited_ms: 1_000 })
    const parsedPending = assertOk(parseOutcomeEnvelope(serializeOutcome({ kind: "nonterminal", envelope: pending })))
    expect(parsedPending.status).toBe("pending")
    if (parsedPending.status === "pending" || parsedPending.status === "unknown" || parsedPending.status === "cancelling") {
      expect(parsedPending.next).toBe("janus_dispatch_wait")
    }
    expect(parsedPending.job_id).toBe(FAKE_JOB_ID)
    expect(parsedPending.role).toBe("consultant-analyst")
    expect(parsedPending.attempt).toEqual({ index: 0, model: "opencode/claude-sonnet-5-5" })
    expect(parsedPending.session_id).toBe(FAKE_SESSION_ID)
    expect(parsedPending.waited_ms).toBe(1_000)

    const cancelled = makeCancelledEnvelope()
    const parsedCancelled = assertOk(parseOutcomeEnvelope(serializeOutcome({ kind: "cancelled", envelope: cancelled })))
    expect(parsedCancelled.status).toBe("cancelled")
    expect(parsedCancelled.job_id).toBe(FAKE_JOB_ID)
  })

  it("round-trips a completed envelope with text and no next/reason fields", () => {
    const completed = makeCompletedEnvelope({ text: "the writer result", session_id: "ses_target", waited_ms: 42 })
    const parsed = assertOk(parseOutcomeEnvelope(JSON.stringify(completed)))
    expect(parsed.status).toBe("completed")
    if (parsed.status !== "completed") throw new Error("expected completed envelope")
    expect(parsed.job_id).toBe(FAKE_JOB_ID)
    expect(parsed.role).toBe("consultant-analyst")
    expect(parsed.session_id).toBe("ses_target")
    expect(parsed.waited_ms).toBe(42)
    expect(parsed.text).toBe("the writer result")
    expect("next" in parsed).toBe(false)
    expect("reason" in parsed).toBe(false)
  })

  it("rejects a completed envelope missing text or carrying reason/next fields", () => {
    expect(assertError(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), text: undefined }))).message.length).toBeGreaterThan(0)
    expect(assertError(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), next: "janus_dispatch_wait" }))).message).toContain("next")
    expect(assertError(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), reason: "done" }))).message).toContain("reason")
  })

  it("does not treat plain success text as an envelope", () => {
    const text = serializeOutcome({ kind: "success", text: "the final report" })
    expect(text).toBe("the final report")
    const parsed = parseOutcomeEnvelope(text)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error.message).toContain("JSON")
  })

  it("rejects an envelope with an unsupported status", () => {
    expect(assertError(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope("pending"), status: "paused" }))).message).toContain("status")
  })

  it("accepts and rejects the context watermark field per form", () => {
    for (const status of ["pending", "unknown", "cancelling"] as const) {
      const parsed = assertOk(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope(status), context_watermark: 260_000 })))
      if (parsed.status === "cancelled") throw new Error("expected a nonterminal envelope")
      expect(parsed.context_watermark).toBe(260_000)
    }
    const completed = assertOk(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), context_watermark: 300_000 })))
    if (completed.status !== "completed") throw new Error("expected a completed envelope")
    expect(completed.context_watermark).toBe(300_000)
    for (const value of [-1, 1.5, "260000", null]) {
      expect(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope("pending"), context_watermark: value })).ok).toBe(false)
    }
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeCancelledEnvelope(), context_watermark: 260_000 })).ok).toBe(false)
  })

  it("round-trips the five health fields only on nonterminal envelopes", () => {
    const parsed = assertOk(parseOutcomeEnvelope(JSON.stringify({
      ...makeEnvelope("pending"),
      last_activity_ms: 5_000,
      running_tool: "grep",
      running_tool_ms: 4_000,
      session_status: "busy",
      stalled_suspect: true,
    })))
    if (parsed.status !== "pending") throw new Error("expected pending envelope")
    expect(parsed.last_activity_ms).toBe(5_000)
    expect(parsed.running_tool).toBe("grep")
    expect(parsed.running_tool_ms).toBe(4_000)
    expect(parsed.session_status).toBe("busy")
    expect(parsed.stalled_suspect).toBe(true)
    for (const bad of [
      { stalled_suspect: false }, { last_activity_ms: -1 }, { last_activity_ms: 1.5 },
      { running_tool_ms: -1 }, { running_tool: "" }, { session_status: "paused" },
    ]) {
      expect(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope("pending"), ...bad })).ok).toBe(false)
    }
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeCancelledEnvelope(), session_status: "busy" })).ok).toBe(false)
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), running_tool: "grep" })).ok).toBe(false)
  })

  it("round-trips pending asks only on the nonterminal form", () => {
    const ask = PendingAskSchema.parse(sampleAsk())
    const envelope: DispatchEnvelope = { ...makeEnvelope("pending"), pending_asks: [ask] }
    expect(DispatchEnvelopeSchema.safeParse(envelope).success).toBe(true)
    const parsed = assertOk(parseOutcomeEnvelope(serializeOutcome({ kind: "nonterminal", envelope })))
    expect(parsed.status).toBe("pending")
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope("pending"), pending_asks: [] })).ok).toBe(false)
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeCancelledEnvelope(), pending_asks: [sampleAsk()] })).ok).toBe(false)
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), pending_asks: [sampleAsk()] })).ok).toBe(false)
  })

  it("round-trips review advisories on the nonterminal and completed forms only", () => {
    const parsed = assertOk(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope("cancelling"), review_advisories: ["redo the review"] })))
    if (parsed.status !== "cancelling") throw new Error("expected a cancelling envelope")
    expect(parsed.review_advisories).toEqual(["redo the review"])
    const completed = assertOk(parseOutcomeEnvelope(JSON.stringify({ ...makeCompletedEnvelope(), review_advisories: ["redo the review"] })))
    if (completed.status !== "completed") throw new Error("expected a completed envelope")
    expect(completed.review_advisories).toEqual(["redo the review"])
    for (const bad of [
      { review_advisories: [] },
      { review_advisories: [""] },
      { review_advisories: "redo" },
    ]) {
      expect(parseOutcomeEnvelope(JSON.stringify({ ...makeEnvelope("pending"), ...bad })).ok).toBe(false)
    }
    expect(parseOutcomeEnvelope(JSON.stringify({ ...makeCancelledEnvelope(), review_advisories: ["redo the review"] })).ok).toBe(false)
  })
})

describe("job-spec schema pin (journal rollback compatibility)", () => {
  it("carries exactly the pinned key set", () => {
    const full = makeJobSpec({
      protocol: "counter_evidence",
      stage: "plan",
      tier: "standard",
      bind_models: true,
      session_id: FAKE_SESSION_ID,
      continued_from: FAKE_JOB_ID,
    })
    const parsed = assertOk(parseJournalRecord(full))
    expect(Object.keys(parsed).sort()).toEqual([
      "v", "kind", "role", "agent_name", "model_chain", "prompt", "parent_id", "directory",
      "created_at", "protocol", "stage", "tier", "bind_models", "session_id", "continued_from",
    ].sort())
    // The strict schema rejects any key outside the pinned set.
    expect(parseJournalRecord({ ...full, unknown_field: 1 }).ok).toBe(false)
  })

  it("parses a concrete model_chain plus bind_models: true identically under the v1 schema", () => {
    const withBinding = makeJobSpec({ role: "code-engineer-senior", bind_models: true })
    const plain = makeJobSpec({ role: "code-engineer-senior" })
    const parsedWithBinding = assertOk(parseJournalRecord(withBinding))
    const parsedPlain = assertOk(parseJournalRecord(plain))
    // The kind is asserted unconditionally so this pin can never pass
    // vacuously when a record parsed to another journal record kind.
    expect(parsedWithBinding.kind).toBe("job-spec")
    expect(parsedPlain.kind).toBe("job-spec")
    if (parsedWithBinding.kind !== "job-spec" || parsedPlain.kind !== "job-spec") {
      throw new Error("expected job-spec records")
    }
    expect(parsedWithBinding.bind_models).toBe(true)
    expect(parsedWithBinding.model_chain).toEqual(["opencode-go/qwen3.8-max"])
    expect(parsedWithBinding.role).toBe("code-engineer-senior")
    expect(parsedWithBinding.v).toBe(1)
    expect(parsedWithBinding.kind).toBe("job-spec")
    expect(parsedWithBinding.parent_id).toBe(parsedPlain.parent_id)
    expect(parsedWithBinding.directory).toBe(parsedPlain.directory)
    expect(parsedWithBinding.created_at).toBe(parsedPlain.created_at)
    expect(parsedPlain.bind_models).toBeUndefined()
  })
})

describe("permission reply args and pending-ask schemas", () => {
  it("strips extra keys and validates the reply decision", () => {
    const parsed = PermissionReplyArgsSchema.parse({ sessionID: "ses_parent", requestID: "req-1", reply: "once", message: "ok", extra: "x" })
    expect(parsed).toEqual({ sessionID: "ses_parent", requestID: "req-1", reply: "once", message: "ok" })
    for (const decision of PERMISSION_REPLY_DECISIONS) {
      expect(PermissionReplyArgsSchema.safeParse({ sessionID: "s", requestID: "r", reply: decision }).success).toBe(true)
    }
    for (const bad of [
      { sessionID: "s", requestID: "r", reply: "maybe" },
      { sessionID: "", requestID: "r", reply: "once" },
      { sessionID: "s", requestID: "", reply: "once" },
      {},
    ]) {
      expect(PermissionReplyArgsSchema.safeParse(bad).success).toBe(false)
    }
  })

  it("rejects unknown and malformed asks", () => {
    expect(PendingAskSchema.safeParse(sampleAsk()).success).toBe(true)
    expect(PendingAskSchema.safeParse(sampleAsk({ extra: 1 })).success).toBe(false)
    for (const bad of [
      sampleAsk({ requestID: "" }), sampleAsk({ patterns: [] }), sampleAsk({ age_ms: -1 }),
      sampleAsk({ age_ms: 1.5 }), sampleAsk({ job_chain: [] }),
      sampleAsk({ job_chain: [{ job_id: "j", role: "nope", session_id: "s" }] }),
    ]) {
      expect(PendingAskSchema.safeParse(bad).success).toBe(false)
    }
  })
})

describe("continue and wait args", () => {
  it("accepts valid continue args and rejects bad values", () => {
    expect(assertOk(parseContinueArgs({ session_id: FAKE_SESSION_ID, prompt: "apply the fix" })).role).toBeUndefined()
    expect(assertOk(parseContinueArgs({ session_id: FAKE_SESSION_ID, prompt: "apply the fix", role: "author-writer-senior" })).role).toBe("author-writer-senior")
    expect(assertError(parseContinueArgs({ session_id: "", prompt: "x" })).message).toContain("session_id")
    expect(assertError(parseContinueArgs({ session_id: FAKE_SESSION_ID, prompt: "x", role: "oracle" })).message).toContain("role")
    expect(assertError(parseContinueArgs({ session_id: FAKE_SESSION_ID })).message).toContain("prompt")
    expect(assertError(parseContinueArgs({ session_id: FAKE_SESSION_ID, prompt: "x", unexpected: true })).message.length).toBeGreaterThan(0)
    expect(assertError(parseContinueArgs({ session_id: FAKE_SESSION_ID, prompt: "x", stage: "plan" })).message).toContain("stage")
  })

  it("accepts valid wait budgets and rejects bad values", () => {
    expect(assertOk(parseWaitArgs({ job_id: FAKE_JOB_ID, wait_ms: 0 })).wait_ms).toBe(0)
    expect(assertOk(parseWaitArgs({ job_id: FAKE_JOB_ID, wait_ms: PRODUCTION_WAIT_BUDGET_MS })).wait_ms).toBe(PRODUCTION_WAIT_BUDGET_MS)
    expect(assertOk(parseWaitArgs({ job_id: FAKE_JOB_ID })).wait_ms).toBe(DEFAULT_WAIT_MS)
    expect(assertError(parseWaitArgs({ job_id: FAKE_JOB_ID, wait_ms: -1 })).message).toContain("wait_ms")
    expect(assertError(parseWaitArgs({ job_id: FAKE_JOB_ID, wait_ms: PRODUCTION_WAIT_BUDGET_MS + 1 })).message).toContain("wait_ms")
    expect(assertError(parseWaitArgs({ job_id: "" })).message).toContain("job_id")
  })
})

describe("port contract shapes", () => {
  it("constructs the host-neutral port payloads", () => {
    const session: HostSessionInfo = {
      id: FAKE_SESSION_ID,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      title: "title",
      time: { created: 1, updated: 2, busy: 3 },
    }
    expect(session.id).toBe(FAKE_SESSION_ID)

    const snapshot: HostTurnSnapshot = {
      requestFound: true,
      assistantMessages: [
        {
          id: "msg_a",
          createdAt: 1,
          completedAt: 2,
          text: "done",
          finish: "stop",
          tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
          toolCalls: [{ name: "grep", status: "completed", startedAt: 1 }],
        },
      ],
      terminalIdle: { outcome: "succeeded" },
    }
    expect(snapshot.assistantMessages[0]?.tokens?.cache?.read).toBe(4)

    const found: GetSessionResult = { ok: true, status: "found", session }
    const missing: GetSessionResult = { ok: true, status: "not-found" }
    expect(found.ok && found.status === "found").toBe(true)
    expect(missing.ok && missing.status === "not-found").toBe(true)
  })
})
