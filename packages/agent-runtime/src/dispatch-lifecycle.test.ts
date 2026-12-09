import { describe, expect, it } from "bun:test"

import {
  DISPATCH_MARKER,
  PRODUCTION_WAIT_BUDGET_MS,
  parseOutcomeEnvelope,
  type Clock,
  type DispatchEnvelope,
  type DispatchRole,
  type KeyedMutex,
} from "./dispatch-contract.ts"
import {
  appendRecord,
  createAttemptSession,
  createFakeClock,
  createFakePendingAsksProbe,
  createFakeSdk,
  createJob,
  FAKE_DIRECTORY,
  FAKE_PARENT_ID,
  loadJob,
  PermissionAskRegistry,
  seedLivePermissionAsk,
  validRoleSpecs,
  type FakeHost,
  type FixtureAssistantMessage,
  type FixtureMessage,
  type FixtureTextPart,
} from "./dispatch-test-fixtures.ts"
import { createDispatchLifecycle } from "./dispatch-lifecycle.ts"
import { resolveRoleTarget } from "./dispatch-handlers.ts"
import { JanusPluginConfigSchema, resolveRoleModel, resolveRoleModelChain } from "./plugin-config.ts"
import { createDispatchCancel, createSystemClock } from "./dispatch-cancel.ts"
import { createKeyedMutex } from "./dispatch-mutex.ts"

function textPart(text: string): FixtureTextPart {
  return { type: "text", text }
}

function completedAssistantMessage(
  requestMessageID: string,
  text: string,
  overrides: Partial<FixtureAssistantMessage> = {},
): FixtureMessage {
  return {
    info: {
      id: "msg-reply",
      sessionID: "ignored",
      role: "assistant",
      parentID: requestMessageID,
      time: { created: 0, completed: 0 },
      modelID: "m",
      providerID: "p",
      finish: "stop",
      ...overrides,
    } as FixtureAssistantMessage,
    parts: [textPart(text)],
  }
}

function lastPromptAsyncCall(fake: FakeHost): { input: { path: { id: string }; body: { messageID?: string; agent?: string; model?: { providerID: string; modelID: string }; parts: FixtureTextPart[] } } } {
  const calls = fake.calls.filter((c) => (c as { method: string }).method === "promptAsync")
  const last = calls[calls.length - 1] as { input: { path: { id: string }; body: { messageID?: string; agent?: string; model?: { providerID: string; modelID: string }; parts: FixtureTextPart[] } } }
  return last
}

function promptAsyncCount(fake: FakeHost): number {
  return fake.calls.filter((c) => (c as { method: string }).method === "promptAsync").length
}

function abortCount(fake: FakeHost): number {
  return fake.calls.filter((c) => (c as { method: string }).method === "abort").length
}

function createAutoCompletingFake(responseText: string, clock: Clock = createFakeClock()): FakeHost {
  const fake = createFakeSdk()
  const base = fake.session.promptAsync.bind(fake.session)
  fake.session.promptAsync = async (input) => {
    const result = await base(input)
    const requestMessageID = input.body.messageID!
    const sessionID = input.path.id
    fake.seedMessages(sessionID, [
      completedAssistantMessage(requestMessageID, responseText, {
        sessionID,
        id: `msg-reply-${sessionID}`,
        time: { created: clock.now(), completed: clock.now() },
      }),
    ])
    return result
  }
  return fake
}

function createPendingFake(): FakeHost {
  const fake = createFakeSdk()
  fake.setPromptAsyncResult({ data: undefined })
  return fake
}

function parseEnvelope(json: string) {
  const parsed = parseOutcomeEnvelope(json)
  if (!parsed.ok) throw new Error(`expected envelope: ${parsed.error.message}`)
  return parsed.value as DispatchEnvelope
}

async function advanceClockAfterTick(clock: Clock & { advance(ms: number): void }, ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  clock.advance(ms)
}

describe("launch success", () => {
  it("round2-3 preserves created root identity when spec persistence fails", async () => {
    // Given root creation succeeds but the host rejects the spec write.
    const fake = createFakeSdk()
    fake.journal.failNextAppend("spec rejected")
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })
    // When launching the job.
    const output = await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    // Then the actual partial root remains discoverable without generation.
    expect(output).toContain("job_id=ses_fake_1")
    expect(promptAsyncCount(fake)).toBe(0)
  })
  it("generates attempt 0 in the job root session without creating an attempt child", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("root result", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result).toBe("root result")
    const creates = fake.calls.filter((c) => (c as { method: string }).method === "create")
    expect(creates).toHaveLength(1)
    const rootCreate = creates[0] as { input: { body: { title: string; parentID: string } } }
    expect(rootCreate.input.body.title).toBe("[consultation-dispatch:v1] consultant-analyst")
    expect(rootCreate.input.body.parentID).toBe(FAKE_PARENT_ID)
    const asyncCall = lastPromptAsyncCall(fake)
    expect(asyncCall.input.path.id).toBe("ses_fake_1")
    expect(asyncCall.input.body.agent).toBe("consultation-analyst")
  })
  for (const age of [0, 20000]) {
    it(`uses durable reservation age ${age} when waiting without messages`, async () => {
      // Given a reserved attempt whose host has no assistant progress.
      const clock = createFakeClock()
      const fake = createPendingFake()
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
      const launched = parseEnvelope(await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
      fake.seedMessages(launched.session_id, [])
      clock.advance(age)
      // When a snapshot recovers the attempt after elapsed durable time.
      const result = parseEnvelope(await lifecycle.wait({ jobID: launched.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
      // Then fresh work retains grace and old missing work is unknown.
      expect(result.status).toBe(age === 0 ? "pending" : "unknown")
    })
  }
  it("journals a host-exact request id and submits it once", async () => {
    // Given: the journal is the durable source, so only the turn submission is
    // a host-visible message write.
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("done", clock)
    const hostMessageIDs: Array<string | undefined> = []
    const promptAsync = fake.session.promptAsync.bind(fake.session)
    fake.session.promptAsync = async (input) => {
      hostMessageIDs.push(input.body.messageID)
      return promptAsync(input)
    }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    // When: a launch journals the job, reservation and receipt, then submits the request.
    const result = await lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    // Then: one host-exact request id is submitted and the journal records it
    // on both the reservation and the receipt.
    expect(result).toBe("done")
    expect(hostMessageIDs).toHaveLength(1)
    const requestID = hostMessageIDs[0]
    expect(requestID).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    const records = [...fake.journal.records.values()].flat()
    const reservation = records.find((record) => record.kind === "attempt-reservation")
    const receipt = records.find((record) => record.kind === "attempt-receipt")
    expect(reservation?.kind === "attempt-reservation" ? reservation.message_id : undefined).toBe(requestID)
    expect(receipt?.kind === "attempt-receipt" ? receipt.message_id : undefined).toBe(requestID)
  })

  for (const { label, role, record } of validRoleSpecs) {
    it(`${label}: returns plain text, uses promptAsync once, zero aborts`, async () => {
      const clock = createFakeClock()
      const fake = createAutoCompletingFake(`${label} result`, clock)
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

      const result = await lifecycle.launch({
        role,
        prompt: "do the work",
        agentName: record.agent_name,
        modelChain: record.model_chain,
        parentID: FAKE_PARENT_ID,
        directory: FAKE_DIRECTORY,
        waitMs: 1_000,
      })

      expect(result).toBe(`${label} result`)
      expect(promptAsyncCount(fake)).toBe(1)
      expect(abortCount(fake)).toBe(0)

      const call = lastPromptAsyncCall(fake)
      expect(call.input.body.agent).toBe(record.agent_name)
      expect(call.input.body.parts).toEqual([{ type: "text", text: "do the work" }])
      if (record.model_chain[0] === null) {
        expect(call.input.body.model).toBeUndefined()
      } else {
        const [providerID, modelID] = record.model_chain[0]!.split("/")
        expect(call.input.body.model).toEqual({ providerID: providerID!, modelID: modelID! })
      }
    })
  }
})

describe("session-creation model binding (M1: tier/mode chains reach the created session)", () => {
  const config = JanusPluginConfigSchema.parse({})

  interface BoundCreate {
    readonly input: { readonly body: { readonly agent?: string; readonly model?: { readonly providerID: string; readonly modelID: string } } }
  }

  function rootCreate(fake: FakeHost): BoundCreate {
    const create = fake.calls.find((call) => (call as { method: string }).method === "create")
    if (create === undefined) throw new Error("missing create call")
    return create as BoundCreate
  }

  async function launchAndBind(
    role: DispatchRole,
    agentName: string,
    modelChain: ReadonlyArray<string | null>,
    bindModels?: boolean,
  ): Promise<FakeHost> {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("bound", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    expect(await lifecycle.launch({
      role, prompt: "work", agentName, modelChain,
      ...(bindModels === true ? { bindModels: true } : {}),
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })).toBe("bound")
    return fake
  }

  it("binds a seat's single default model for a tier dispatch (no shipped tier layer)", async () => {
    for (const { role, tier, expected } of [
      { role: "code-engineer-junior" as const, tier: "fast" as const, expected: { providerID: "opencode-go", modelID: "glm-5.3-flash" } },
      { role: "code-engineer-senior" as const, tier: "standard" as const, expected: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" } },
      { role: "code-reviewer-senior" as const, tier: "fast" as const, expected: { providerID: "opencode-go", modelID: "kimi-k3.1-pro" } },
    ]) {
      // A dispatch `tier` is only a model-routing override: with no
      // `tier_models` entry the seat's single default model is bound, and it
      // equals the plain scalar — there is no shipped tier-default layer.
      const { agentName, model } = resolveRoleTarget(config, role, { tier })
      expect(model).toBe(`${expected.providerID}/${expected.modelID}`)
      expect(model).toBe(resolveRoleModel(config, role))
      const fake = await launchAndBind(role, agentName, resolveRoleModelChain(config, role, { tier }).map((m) => m ?? null), true)
      const create = rootCreate(fake)
      expect(create.input.body.agent).toBe(agentName)
      expect(create.input.body.model).toEqual(expected)
    }
  })

  it("routes a configured tier_models override ahead of the seat default", async () => {
    const tiered = JanusPluginConfigSchema.parse({ tier_models: { fast: { "code-engineer-junior": "custom/fast-override" } } })
    const { agentName, model } = resolveRoleTarget(tiered, "code-engineer-junior", { tier: "fast" })
    expect(model).toBe("custom/fast-override")
    expect(model).not.toBe(resolveRoleModel(tiered, "code-engineer-junior"))
    const fake = await launchAndBind("code-engineer-junior", agentName, resolveRoleModelChain(tiered, "code-engineer-junior", { tier: "fast" }).map((m) => m ?? null), true)
    const create = rootCreate(fake)
    expect(create.input.body.model).toEqual({ providerID: "custom", modelID: "fast-override" })
  })

  it("leaves the create model unset for a tierless, modeless dispatch (host agent model stands)", async () => {
    const role = "consultant-critic"
    const { agentName, model } = resolveRoleTarget(config, role)
    expect(model).toBe(resolveRoleModel(config, role))
    const fake = await launchAndBind(role, agentName, [model!])
    const create = rootCreate(fake)
    expect(create.input.body.agent).toBe(agentName)
    expect(create.input.body.model).toBeUndefined()
  })

  it("binds the mode model for a mode dispatch under mode_models", async () => {
    const routed = JanusPluginConfigSchema.parse({ mode_models: { research: { "consultant-analyst": "mode/analyst" } } })
    const { agentName, model } = resolveRoleTarget(routed, "consultant-analyst", { mode: "research" })
    expect(model).toBe("mode/analyst")
    const fake = await launchAndBind("consultant-analyst", agentName, [model!], true)
    const create = rootCreate(fake)
    expect(create.input.body.model).toEqual({ providerID: "mode", modelID: "analyst" })
  })

  it("binds the delegate agent and omits the model for the author-writer delegate empty chain", async () => {
    const delegated = JanusPluginConfigSchema.parse({ writer_delegate_agent: "host-writer" })
    const { agentName, model } = resolveRoleTarget(delegated, "author-writer-senior")
    expect(agentName).toBe("host-writer")
    expect(model).toBeUndefined()
    // The delegate's chain is [null] (dispatch-handlers writer_delegate path),
    // so the create model stays unset and the host agent's own model stands.
    const fake = await launchAndBind("author-writer-senior", agentName, [model ?? null])
    const create = rootCreate(fake)
    expect(create.input.body.agent).toBe("host-writer")
    expect(create.input.body.model).toBeUndefined()
  })

  it("creates the root without binding and without a create error for a separator-less chain head", async () => {
    // Pre-binding error surface, restored: an unbound job never splits at
    // create time, so the root session exists with the model unset and only
    // the turn submission degrades (the submit-side split throw is swallowed
    // into the unknown envelope), exactly as before the binding change.
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("bound", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "consultant-analyst", prompt: "work", agentName: "consultant-analyst",
      modelChain: ["no-slash-model"],
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })
    const envelope = parseEnvelope(result)
    expect(envelope.status).toBe("unknown")
    const create = rootCreate(fake)
    expect(create.input.body.agent).toBe("consultant-analyst")
    expect(create.input.body.model).toBeUndefined()
  })

  it("leaves the retry attempt child unbound when the job carries no bind decision", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    let attempt = 0
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      attempt++
      if (attempt === 1) {
        fake.seedMessages(input.path.id, [completedAssistantMessage(input.body.messageID!, "", {
          sessionID: input.path.id, id: `msg-fail-${input.path.id}`,
          time: { created: clock.now(), completed: clock.now() },
          error: { name: "APIError", data: { isRetryable: true, status: 429, message: "rate limited" } },
        })])
      } else {
        fake.seedMessages(input.path.id, [completedAssistantMessage(input.body.messageID!, "fallback done", {
          sessionID: input.path.id, id: `msg-ok-${input.path.id}`,
          time: { created: clock.now(), completed: clock.now() },
        })])
      }
      return result
    }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "author-writer-senior", prompt: "write", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"],
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })
    expect(result).toBe("fallback done")
    const creates = fake.calls.filter((c) => (c as { method: string }).method === "create") as Array<{ input: { body: { title: string; agent?: string; model?: { providerID: string; modelID: string } } } }>
    expect(creates).toHaveLength(2)
    expect(creates[1]!.input.body.title).toBe("[consultation-dispatch:v1] attempt author-writer-senior")
    expect(creates[1]!.input.body.agent).toBe("consultation-writer")
    expect(creates[1]!.input.body.model).toBeUndefined()
  })
})

describe("store-backed journal binding (Flaw 1)", () => {
  async function seedJob(makeRecords: (jobID: string) => ReadonlyArray<Record<string, unknown>>, modelChain: ReadonlyArray<string | null> = ["p/m"]) {
    const fake = createFakeSdk()
    const clock = createFakeClock(0)
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, role: "consultant-analyst",
      agentName: "consultant-analyst", modelChain, prompt: "fixture", clock,
    })
    if (!created.ok) throw created.error
    const jobID = created.value.jobID
    for (const record of makeRecords(jobID)) {
      const appended = await appendRecord(fake, { jobID, directory: FAKE_DIRECTORY, record: record as never })
      if (!appended.ok) throw appended.error
    }
    return { fake, clock, jobID }
  }

  async function waitOutcome(f: Awaited<ReturnType<typeof seedJob>>) {
    const lifecycle = createDispatchLifecycle({ sessionPort: f.fake, journal: f.fake.journal, clock: f.clock })
    return lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
  }

  // Every named guard is reached: records carry the GENERATED job id, so the
  // preliminary foreign-job-id check passes and only the target guard fires.
  it("rejects an out-of-range reservation in isolation", async () => {
    const f = await seedJob((jobID) => [
      { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 2, model: null, message_id: "msg_x", reserved_at: 0 },
    ])
    expect(await waitOutcome(f)).toBe("Error: consultation dispatch unavailable")
  })

  it("rejects a foreign-model reservation in isolation", async () => {
    const f = await seedJob((jobID) => [
      { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "p/other", message_id: "msg_x", reserved_at: 0 },
    ])
    expect(await waitOutcome(f)).toBe("Error: consultation dispatch unavailable")
  })

  it("rejects conflicting reservations in isolation", async () => {
    const f = await seedJob((jobID) => [
      { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "p/m", message_id: "msg_a", reserved_at: 0 },
      { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "p/m", message_id: "msg_b", reserved_at: 0 },
    ])
    expect(await waitOutcome(f)).toBe("Error: consultation dispatch unavailable")
  })

  it("rejects an orphan receipt in isolation", async () => {
    // The receipt names the (permitted) job root so only the
    // receipt→reservation correlation guard can reject it.
    const f = await seedJob((jobID) => [
      { v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: 0, session_id: jobID, message_id: "msg_x", received_at: 0 },
    ])
    expect(await waitOutcome(f)).toBe("Error: consultation dispatch unavailable")
  })

  it("rejects a receipt naming a foreign session in isolation (lifecycle + cancel)", async () => {
    const f = await seedJob((jobID) => [
      { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "p/m", message_id: "msg_x", reserved_at: 0 },
      { v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: 0, session_id: "ses_foreign", message_id: "msg_x", received_at: 0 },
    ])
    expect(await waitOutcome(f)).toBe("Error: consultation dispatch unavailable")
    const cancel = createDispatchCancel({ sessionPort: f.fake, journal: f.fake.journal, clock: f.clock, mutex: createKeyedMutex() })
    expect(await cancel.cancel({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY })).toBe("Error: consultation dispatch unavailable")
  })

  it("rejects a record whose job_id belongs to another job", async () => {
    const f = await seedJob(() => [
      { v: 1, kind: "attempt-reservation", job_id: "ses_foreign", attempt_index: 0, model: "p/m", message_id: "msg_x", reserved_at: 0 },
    ])
    expect(await waitOutcome(f)).toBe("Error: consultation dispatch unavailable")
  })
})

describe("reservation anchor", () => {
  it("uses the reservation timestamp for the initial observation, not a later submit timestamp (Flaw 3)", async () => {
    const clock = createFakeClock(1000)
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      // Simulate a compaction/assistant landing after submission but before
      // the later clock read the old code used as the observation anchor.
      clock.advance(500)
      fake.seedMessages(input.path.id, [{
        info: {
          id: "msg-compacted",
          sessionID: input.path.id,
          role: "assistant",
          parentID: "msg-compacted-request",
          time: { created: 1200, completed: 1300 },
          finish: "stop",
        },
        parts: [{ type: "text", text: "compacted result" }],
      }])
      return result
    }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "consultant-analyst", prompt: "analyze", agentName: "consultant-analyst",
      modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, startupGraceMs: 0,
    })
    expect(result).toBe("compacted result")
  })
})

describe("soft wait expiry and recovery", () => {
  for (const { label, role, record } of validRoleSpecs) {
    it(`${label}: pending envelope on expiry, later wait retrieves report without new launch`, async () => {
      const clock = createFakeClock()
      const fake = createPendingFake()
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

      const launchPromise = lifecycle.launch({
        role,
        prompt: "do the work",
        agentName: record.agent_name,
        modelChain: record.model_chain,
        parentID: FAKE_PARENT_ID,
        directory: FAKE_DIRECTORY,
        waitMs: 50,
        startupGraceMs: 10,
      })
      await advanceClockAfterTick(clock, 50)
      const launchResult = await launchPromise

      const envelope = parseEnvelope(launchResult)
      expect(envelope.status).toMatch(/pending|unknown/)
      expect(envelope.job_id).toMatch(/^ses_fake_/)
      expect(envelope.role).toBe(role)
      expect(envelope.attempt.index).toBe(0)
      expect(envelope.session_id).toMatch(/^ses_fake_/)
      expect(envelope.next).toBe("janus_dispatch_wait")
      expect(promptAsyncCount(fake)).toBe(1)
      expect(abortCount(fake)).toBe(0)

      const call = lastPromptAsyncCall(fake)
      const requestMessageID = call.input.body.messageID!
      fake.seedMessages(envelope.session_id, [
        completedAssistantMessage(requestMessageID, `${label} recovered`, {
          sessionID: envelope.session_id,
          id: `msg-recovered-${envelope.session_id}`,
          time: { created: clock.now(), completed: clock.now() },
        }),
      ])

      const waitResult = await lifecycle.wait({
        jobID: envelope.job_id,
        parentID: FAKE_PARENT_ID,
        directory: FAKE_DIRECTORY,
        waitMs: 100,
      })

      expect(waitResult).toBe(`${label} recovered`)
      expect(promptAsyncCount(fake)).toBe(1)
      expect(abortCount(fake)).toBe(0)
    })
  }
})

describe("concurrent waits", () => {
  it("serialize on one job and reuse the same attempt", async () => {
    const clock = createFakeClock()
    const fake = createPendingFake()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const launchPromise = lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
      startupGraceMs: 10,
    })
    await advanceClockAfterTick(clock, 50)
    const launchResult = await launchPromise
    const envelope = parseEnvelope(launchResult)

    const call = lastPromptAsyncCall(fake)
    const requestMessageID = call.input.body.messageID!
    fake.seedMessages(envelope.session_id, [
      completedAssistantMessage(requestMessageID, "shared result", {
        sessionID: envelope.session_id,
        id: `msg-shared-${envelope.session_id}`,
        time: { created: clock.now(), completed: clock.now() },
      }),
    ])

    const [first, second] = await Promise.all([
      lifecycle.wait({ jobID: envelope.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 100 }),
      lifecycle.wait({ jobID: envelope.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 100 }),
    ])

    expect(first).toBe("shared result")
    expect(second).toBe("shared result")
    expect(promptAsyncCount(fake)).toBe(1)
  })
})

describe("lost promptAsync acknowledgement", () => {
  for (const status of ["retry", "busy"] as const) {
    it(`round2-4 surfaces live ${status} when no matching message exists`, async () => {
      // Given a live status without durable assistant evidence.
      const fake = createFakeSdk()
      fake.setStatusResult({ data: { ses_fake_1: { type: status } } })
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })
      // When taking a public snapshot.
      const result = parseEnvelope(await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
      // Then status is diagnostic, not terminal evidence.
      expect(result.status).toBe("pending")
      expect(result.reason).toContain(status)
    })
  }
  it("fix-5 retains unknown job identity when promptAsync rejects null", async () => {
    // Given a valid job whose acknowledgement rejects with a primitive null.
    const fake = createFakeSdk()
    fake.setPromptAsyncRejection(null)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })
    // When launching.
    const result = await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    // Then the secondary narrowing error cannot erase the recovery handle.
    expect(parseEnvelope(result)).toMatchObject({ status: "unknown", job_id: "ses_fake_1" })
  })

  it("fix-7 labels absent promptAsync capability as failure with job identity", async () => {
    // Given a host with the capability actually removed at runtime.
    const fake = createFakeSdk()
    Reflect.deleteProperty(fake.session, "promptAsync")
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })
    // When launching after durable reservation and receipt creation.
    const result = await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    // Then the missing capability is explicitly labeled (not "acknowledgement lost") and retains job identity.
    expect(result).toContain("capability unavailable")
    expect(result).toContain("job_id=ses_fake_1")
  })

  it("fix-4 preserves failed status-probe diagnostics in the public pending result", async () => {
    // Given no durable assistant evidence and a rejected status query.
    const fake = createFakeSdk()
    fake.session.status = async () => { throw new DOMException("transport aborted", "AbortError") }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })
    // When taking a snapshot inside startup grace.
    const result = parseEnvelope(await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    // Then failure diagnostics survive observation adaptation without changing outcome.
    expect(result.status).toBe("pending")
    expect(result.reason).toContain("status probe failed")
  })
  it("returns unknown and never resends", async () => {
    const fake = createFakeSdk()
    fake.setPromptAsyncRejection(new Error("network response lost"))
    const clock = createFakeClock()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
    })

    const envelope = parseEnvelope(result)
    expect(envelope.status).toBe("unknown")
    expect(envelope.job_id).toMatch(/^ses_fake_/)
    expect(promptAsyncCount(fake)).toBe(1)

    const waitResult = await lifecycle.wait({
      jobID: envelope.job_id,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 0,
      startupGraceMs: 0,
    })
    const waitEnvelope = parseEnvelope(waitResult)
    expect(waitEnvelope.status).toBe("unknown")
    expect(promptAsyncCount(fake)).toBe(1)
  })
})

describe("launch interrupted after reservation", () => {
  it("fix-2 fails closed when a newer reservation has no receipt after retryable failure", async () => {
    // Given attempt zero was submitted and failed retryably, then fallback reserved only.
    const fake = createFakeSdk()
    const clock = createFakeClock()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const launched = parseEnvelope(await lifecycle.launch({ role: "author-writer-senior", prompt: "fixture", agentName: "author-writer-senior", modelChain: ["p/primary", "p/backup"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    const requestID = lastPromptAsyncCall(fake).input.body.messageID
    if (requestID === undefined) throw new Error("missing request ID")
    fake.seedMessages(launched.session_id, [completedAssistantMessage(requestID, "", { sessionID: launched.session_id, error: { name: "APIError", data: { isRetryable: true, message: "429 rate limited" } } })])
    const reserved = await appendRecord(fake, { jobID: launched.job_id, directory: FAKE_DIRECTORY, record: { v: 1, kind: "attempt-reservation", job_id: launched.job_id, attempt_index: 1, model: "p/backup", message_id: "msg-interrupted-backup", reserved_at: clock.now() } })
    if (!reserved.ok) throw reserved.error
    const before = promptAsyncCount(fake)
    // When the same job is waited again.
    const result = parseEnvelope(await lifecycle.wait({ jobID: launched.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    // Then no second fallback reservation or generating request is permitted.
    expect(promptAsyncCount(fake)).toBe(before)
    expect(result.status).toBe("unknown")
  })
  it("wait returns unknown and does not launch a new attempt", async () => {
    const fake = createFakeSdk()
    const clock = createFakeClock()
    const create = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role: "consultant-analyst",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      prompt: "analyze",
      clock,
    })
    if (!create.ok) throw create.error
    const jobID = create.value.jobID
    const requestMessageID = "msg-reserved-1"
    const append = await appendRecord(fake, {
      jobID,
      directory: FAKE_DIRECTORY,
      record: {
        v: 1,
        kind: "attempt-reservation",
        job_id: jobID,
        attempt_index: 0,
        model: "opencode-go/qwen3.8-max",
        message_id: requestMessageID,
        reserved_at: clock.now(),
      },
      messageID: requestMessageID,
    })
    expect(append.ok).toBe(true)

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.wait({
      jobID,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 10,
    })

    const envelope = parseEnvelope(result)
    expect(envelope.status).toBe("unknown")
    expect(promptAsyncCount(fake)).toBe(0)
  })
})

describe("unsupported promptAsync endpoint", () => {
  it("returns a capability-style failure that includes job identity", async () => {
    const fake = createFakeSdk()
    fake.setPromptAsyncError({ status: 404, message: "endpoint not found" })
    const clock = createFakeClock()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "common-explorer",
      prompt: "explore",
      agentName: "consultation-explorer",
      modelChain: ["opencode-go/deepseek-v4.1-flash"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
    })

    expect(result.startsWith("Error:")).toBe(true)
    expect(result).toContain("common-explorer dispatch failed")
    expect(result).not.toContain("endpoint not found")
    expect(result).toMatch(/job_id=ses_fake_\d+/)
    expect(promptAsyncCount(fake)).toBe(1)
    expect(abortCount(fake)).toBe(0)
  })
})

describe("synchronous provider-shaped launch failure", () => {
  it("appends the model-config remediation hint when promptAsync fails with a provider error", async () => {
    // Given a synchronous provider-shaped submission failure, e.g. an
    // agent-missing case surfacing UnknownError at promptAsync time.
    const fake = createFakeSdk()
    fake.setPromptAsyncError({ name: "UnknownError", statusCode: 404 })
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })

    const result = await lifecycle.launch({
      role: "code-engineer-junior",
      prompt: "code",
      agentName: "code-engineer-junior",
      modelChain: ["opencode-go/glm-5.3"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
    })

    // Then the failure carries the §3.1 remediation hint with the role's
    // config field and path, alongside the job identity.
    expect(result.startsWith("Error:")).toBe(true)
    expect(result).toContain("code-engineer-junior dispatch failed")
    expect(result).toContain("promptAsync failed: UnknownError: 404")
    expect(result).toContain('set "code_engineer_junior_model"')
    expect(result).toContain("~/.config/janus-agent/<clientId>.jsonc")
    expect(result).toMatch(/job_id=ses_fake_\d+/)
    expect(promptAsyncCount(fake)).toBe(1)
    expect(abortCount(fake)).toBe(0)
  })

  it("keeps journal-persistence launch failures hint-free", async () => {
    // Given the attempt-reservation journal write is rejected by the host
    // after the job spec persisted.
    const fake = createFakeSdk()
    fake.journal.failNextAppend("journal write rejected", (record) => record.kind === "attempt-reservation")
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })

    const result = await lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
    })

    // Then the LaunchError surfaces with job identity but no remediation hint.
    expect(result.startsWith("Error:")).toBe(true)
    expect(result).toContain("consultant-analyst dispatch failed")
    expect(result).toContain("failed to persist attempt reservation")
    expect(result).toMatch(/job_id=ses_fake_\d+/)
    expect(result).not.toContain("Hint:")
    expect(result).not.toContain('set "consultant_analyst_model"')
    expect(promptAsyncCount(fake)).toBe(0)
  })
})

describe("context abort during observation", () => {
  for (const budget of [0, 20]) {
    it(`rollback-6 cancels local status waiting without signalling SDK budget ${budget}`, async () => {
      // Given an empty child and an in-flight status transport.
      const fake = createFakeSdk()
      const controller = new AbortController()
      const entered = Promise.withResolvers<void>()
      const released = Promise.withResolvers<Awaited<ReturnType<typeof fake.session.status>>>()
      let transportSignal: AbortSignal | undefined
      fake.session.status = async (input) => {
        const candidate = "signal" in input ? input.signal : undefined
        if (candidate instanceof AbortSignal) {
          transportSignal = candidate
          candidate.addEventListener("abort", () => released.reject(new DOMException("aborted", "AbortError")), { once: true })
        }
        entered.resolve()
        return released.promise
      }
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: createFakeClock() })
      // When aborting during the status query rather than poll sleep.
      const output = lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: budget, signal: controller.signal })
      await entered.promise
      controller.abort()
      try {
        // Then local cancellation retains identity without signalling transport.
        expect(transportSignal).toBeUndefined()
        expect(parseEnvelope(await output)).toMatchObject({ status: "pending", job_id: "ses_fake_1", reason: "observation aborted" })
      } finally { released.resolve({ data: {} }) }
      expect(abortCount(fake)).toBe(0)
    })
  }
  it("returns a pending envelope and never calls session.abort", async () => {
    const clock = createFakeClock()
    const fake = createPendingFake()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const controller = new AbortController()

    const launchPromise = lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 0)
    const result = await launchPromise

    const envelope = parseEnvelope(result)
    expect(envelope.status).toBe("pending")
    expect(abortCount(fake)).toBe(0)
  })
})

describe("writer fallback", () => {
  it("advances the chain exactly once on a confirmed 402/429 retryable failure", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    let attempt = 0
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      attempt++
      const requestMessageID = input.body.messageID!
      const sessionID = input.path.id
      if (attempt === 1) {
        fake.seedMessages(sessionID, [
          {
            info: {
              id: `msg-fail-${sessionID}`,
              sessionID,
              role: "assistant",
              parentID: requestMessageID,
              time: { created: clock.now(), completed: clock.now() },
              modelID: "m",
              providerID: "p",
            } as FixtureAssistantMessage,
            parts: [],
          },
          {
            info: {
              id: `msg-fail-err-${sessionID}`,
              sessionID,
              role: "assistant",
              parentID: requestMessageID,
              time: { created: clock.now() + 1, completed: clock.now() + 1 },
              modelID: "m",
              providerID: "p",
              error: { name: "APIError", data: { isRetryable: true, status: 402, message: "quota exhausted" } },
            } as FixtureAssistantMessage,
            parts: [],
          },
        ])
      } else {
        fake.seedMessages(sessionID, [
          completedAssistantMessage(requestMessageID, "fallback succeeded", {
            sessionID,
            id: `msg-success-${sessionID}`,
            time: { created: clock.now(), completed: clock.now() },
          }),
        ])
      }
      return result
    }

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "author-writer-senior",
      prompt: "write",
      agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result).toBe("fallback succeeded")
    expect(promptAsyncCount(fake)).toBe(2)
    const asyncs = fake.calls.filter((c) => (c as { method: string }).method === "promptAsync")
    expect((asyncs[0] as { input: { body: { model?: { modelID: string } } } }).input.body.model?.modelID).toBe("claude-sonnet-5-5")
    expect((asyncs[1] as { input: { body: { model?: { modelID: string } } } }).input.body.model?.modelID).toBe("glm-5.3")
    expect(abortCount(fake)).toBe(0)
  })

  it("keeps attempt 0 in the root and creates an attempt child only for the fallback", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    let attempt = 0
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      attempt++
      const requestMessageID = input.body.messageID!
      const sessionID = input.path.id
      if (attempt === 1) {
        fake.seedMessages(sessionID, [
          completedAssistantMessage(requestMessageID, "", {
            sessionID,
            id: `msg-fail-${sessionID}`,
            time: { created: clock.now(), completed: clock.now() },
            error: { name: "APIError", data: { isRetryable: true, status: 429, message: "rate limited" } },
          }),
        ])
      } else {
        fake.seedMessages(sessionID, [
          completedAssistantMessage(requestMessageID, "fallback succeeded", {
            sessionID,
            id: `msg-success-${sessionID}`,
            time: { created: clock.now(), completed: clock.now() },
          }),
        ])
      }
      return result
    }

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "author-writer-senior",
      prompt: "write",
      agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"],
      bindModels: true,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result).toBe("fallback succeeded")
    const asyncs = fake.calls.filter((c) => (c as { method: string }).method === "promptAsync") as Array<{ input: { path: { id: string } } }>
    expect(asyncs).toHaveLength(2)
    expect(asyncs[0]!.input.path.id).toBe("ses_fake_1")
    expect(asyncs[1]!.input.path.id).toBe("ses_fake_2")
    const creates = fake.calls.filter((c) => (c as { method: string }).method === "create") as Array<{ input: { body: { title: string; agent?: string; model?: { providerID: string; modelID: string } } } }>
    expect(creates).toHaveLength(2)
    expect(creates[1]!.input.body.title).toBe("[consultation-dispatch:v1] attempt author-writer-senior")
    // The bind decision covers the retry child too: the configured agent and
    // the chain's next model are bound on the attempt session.
    expect(creates[1]!.input.body.agent).toBe("consultation-writer")
    expect(creates[1]!.input.body.model).toEqual({ providerID: "opencode-go", modelID: "glm-5.3" })
    expect(abortCount(fake)).toBe(0)
  })

  it("does not advance on pending or unknown", async () => {
    const clock = createFakeClock()
    const fake = createPendingFake()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const launchPromise = lifecycle.launch({
      role: "author-writer-senior",
      prompt: "write",
      agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
      startupGraceMs: 10,
    })
    await advanceClockAfterTick(clock, 50)
    const result = await launchPromise

    const envelope = parseEnvelope(result)
    expect(envelope.status).toMatch(/pending|unknown/)
    expect(promptAsyncCount(fake)).toBe(1)
  })

  it("exhausts the chain and reports every model tried", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      const requestMessageID = input.body.messageID!
      const sessionID = input.path.id
      fake.seedMessages(sessionID, [
        {
          info: {
            id: `msg-err-${sessionID}`,
            sessionID,
            role: "assistant",
            parentID: requestMessageID,
            time: { created: clock.now(), completed: clock.now() },
            modelID: "m",
            providerID: "p",
            error: { name: "APIError", data: { isRetryable: true, status: 429, message: "rate limited" } },
          } as FixtureAssistantMessage,
          parts: [],
        },
      ])
      return result
    }

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "author-writer-senior",
      prompt: "write",
      agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result.startsWith("Error:")).toBe(true)
    expect(result).toContain("opencode/claude-sonnet-5-5")
    expect(result).toContain("opencode-go/glm-5.3")
    expect(result).toContain("degrade")
    expect(promptAsyncCount(fake)).toBe(2)
  })
})

describe("non-writer role failure", () => {
  it("does not fall back", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      const requestMessageID = input.body.messageID!
      const sessionID = input.path.id
      fake.seedMessages(sessionID, [
        {
          info: {
            id: `msg-err-${sessionID}`,
            sessionID,
            role: "assistant",
            parentID: requestMessageID,
            time: { created: clock.now(), completed: clock.now() },
            modelID: "m",
            providerID: "p",
            error: { name: "APIError", data: { isRetryable: true, status: 429, message: "rate limited" } },
          } as FixtureAssistantMessage,
          parts: [],
        },
      ])
      return result
    }

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result.startsWith("Error:")).toBe(true)
    expect(result).toContain("consultant-analyst dispatch failed")
    expect(promptAsyncCount(fake)).toBe(1)
  })
})

describe("recovery through a fresh coordinator", () => {
  for (const lookup of ["missing", "wrong-parent", "wrong-workspace"] as const) {
    it(`round2-7 uses uniform unavailable output when ${lookup}`, async () => {
      // Given a real owned job and an invalid recovery context.
      const fake = createFakeSdk()
      const clock = createFakeClock()
      const mutex = createKeyedMutex()
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock, mutex })
      const launched = parseEnvelope(await lifecycle.launch({ role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
      const request = { jobID: lookup === "missing" ? "ses_missing" : launched.job_id, parentID: lookup === "wrong-parent" ? "ses_foreign" : FAKE_PARENT_ID, directory: lookup === "wrong-workspace" ? "/foreign" : FAKE_DIRECTORY }
      // When both recovery surfaces receive the same invalid lookup.
      const waited = await lifecycle.wait({ ...request, waitMs: 0 })
      const cancelled = await createDispatchCancel({ sessionPort: fake, journal: fake.journal, clock, mutex }).cancel(request)
      // Then neither reveals identity or ownership details.
      expect(waited).toBe(cancelled)
      expect(waited).toBe("Error: consultation dispatch unavailable")
    })
  }
  it("recovers a completed result without a new promptAsync", async () => {
    const clock = createFakeClock()
    const fake = createPendingFake()
    const first = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const launchPromise = first.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 50,
      startupGraceMs: 10,
    })
    await advanceClockAfterTick(clock, 50)
    const launchResult = await launchPromise
    const envelope = parseEnvelope(launchResult)

    const call = lastPromptAsyncCall(fake)
    const requestMessageID = call.input.body.messageID!
    fake.seedMessages(envelope.session_id, [
      completedAssistantMessage(requestMessageID, "recovered by fresh coordinator", {
        sessionID: envelope.session_id,
        id: `msg-fresh-${envelope.session_id}`,
        time: { created: clock.now(), completed: clock.now() },
      }),
    ])

    const second = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const waitResult = await second.wait({
      jobID: envelope.job_id,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 100,
    })

    expect(waitResult).toBe("recovered by fresh coordinator")
    expect(promptAsyncCount(fake)).toBe(1)
  })

  it("reports an interrupted running job as unknown", async () => {
    const fake = createFakeSdk()
    const clock = createFakeClock()
    const create = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role: "consultant-analyst",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      prompt: "analyze",
      clock,
    })
    if (!create.ok) throw create.error
    const jobID = create.value.jobID
    const child = await fake.session.create({ body: { parentID: jobID, title: "child" }, query: { directory: FAKE_DIRECTORY } })
    const sessionID = child.data!.id
    const requestMessageID = "msg-reserved-1"
    await appendRecord(fake, {
      jobID,
      directory: FAKE_DIRECTORY,
      record: {
        v: 1,
        kind: "attempt-reservation",
        job_id: jobID,
        attempt_index: 0,
        model: "opencode-go/qwen3.8-max",
        message_id: requestMessageID,
        reserved_at: clock.now(),
      },
      messageID: requestMessageID,
    })
    await appendRecord(fake, {
      jobID,
      directory: FAKE_DIRECTORY,
      record: {
        v: 1,
        kind: "attempt-receipt",
        job_id: jobID,
        attempt_index: 0,
        session_id: sessionID,
        message_id: requestMessageID,
        received_at: clock.now(),
      },
    })

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.wait({
      jobID,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 0,
      startupGraceMs: 0,
    })
    const envelope = parseEnvelope(result)
    expect(envelope.status).toBe("unknown")
    expect(promptAsyncCount(fake)).toBe(0)
  })
})

describe("cancel intent blocks fallback", () => {
  for (const race of ["cancel", "reservation", "second-fallback"] as const) {
    it(`round2-2 rereads durable state when ${race} races fallback`, async () => {
      // Given a submitted writer primary that has failed retryably.
      const fake = createFakeSdk()
      const clock = createFakeClock()
      const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
      const launched = parseEnvelope(await lifecycle.launch({ role: "author-writer-senior", prompt: "fixture", agentName: "author-writer-senior", modelChain: ["p/primary", "p/backup", "p/third"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
      const requestID = lastPromptAsyncCall(fake).input.body.messageID
      if (requestID === undefined) throw new Error("missing request ID")
      fake.seedMessages(launched.session_id, [completedAssistantMessage(requestID, "", { sessionID: launched.session_id, error: { name: "APIError", data: { isRetryable: true, statusCode: 429 } } })])
      const messages = fake.session.messages.bind(fake.session)
      let injected = false
      const promptAsync = fake.session.promptAsync.bind(fake.session)
      fake.session.promptAsync = async (input) => {
        const result = await promptAsync(input)
        if (race === "second-fallback") {
          if (input.body.messageID === undefined) throw new Error("missing request ID")
          fake.seedMessages(input.path.id, [completedAssistantMessage(input.body.messageID, "", { sessionID: input.path.id, error: { name: "APIError", data: { isRetryable: true, statusCode: 429 } } })])
        }
        return result
      }
      fake.session.messages = async (input) => {
        const response = await messages(input)
        const qualifies = race === "second-fallback" ? input.path.id !== launched.job_id : input.path.id === launched.job_id
        if (!injected && qualifies) {
          injected = true
          const record = race === "reservation"
            ? { v: 1, kind: "attempt-reservation", job_id: launched.job_id, attempt_index: 1, model: "p/backup", message_id: "msg-racing", reserved_at: 0 } as const
            : { v: 1, kind: "cancel-intent", job_id: launched.job_id, intent_at: 0 } as const
          const written = await appendRecord(fake, { jobID: launched.job_id, directory: FAKE_DIRECTORY, record })
          if (!written.ok) throw written.error
        }
        return response
      }
      // When observation races a durable write after the initial journal snapshot.
      const output = parseEnvelope(await lifecycle.wait({ jobID: launched.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
      // Then no next model is submitted using stale state.
      expect(promptAsyncCount(fake)).toBe(race === "second-fallback" ? 2 : 1)
      expect(output.status).toBe(race === "reservation" ? "unknown" : "cancelling")
    })
  }
  it("observes but does not launch fallback attempts when a cancel intent exists", async () => {
    const fake = createFakeSdk()
    const clock = createFakeClock()
    const create = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role: "author-writer-senior",
      agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"],
      prompt: "write",
      clock,
    })
    if (!create.ok) throw create.error
    const jobID = create.value.jobID
    const child = await fake.session.create({ body: { parentID: jobID, title: "child" }, query: { directory: FAKE_DIRECTORY } })
    const sessionID = child.data!.id
    const requestMessageID = "msg-reserved-1"
    await appendRecord(fake, {
      jobID,
      directory: FAKE_DIRECTORY,
      record: {
        v: 1,
        kind: "attempt-reservation",
        job_id: jobID,
        attempt_index: 0,
        model: "opencode/claude-sonnet-5-5",
        message_id: requestMessageID,
        reserved_at: clock.now(),
      },
      messageID: requestMessageID,
    })
    await appendRecord(fake, {
      jobID,
      directory: FAKE_DIRECTORY,
      record: {
        v: 1,
        kind: "attempt-receipt",
        job_id: jobID,
        attempt_index: 0,
        session_id: sessionID,
        message_id: requestMessageID,
        received_at: clock.now(),
      },
    })
    await appendRecord(fake, {
      jobID,
      directory: FAKE_DIRECTORY,
      record: { v: 1, kind: "cancel-intent", job_id: jobID, intent_at: clock.now() },
    })

    fake.seedMessages(sessionID, [
      {
        info: {
          id: `msg-err-${sessionID}`,
          sessionID,
          role: "assistant",
          parentID: requestMessageID,
          time: { created: clock.now(), completed: clock.now() },
          modelID: "m",
          providerID: "p",
          error: { name: "APIError", data: { isRetryable: true, status: 402, message: "quota" } },
        } as FixtureAssistantMessage,
        parts: [],
      },
    ])

    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.wait({
      jobID,
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      waitMs: 100,
    })

    expect(result.startsWith("Error:")).toBe(true)
    expect(promptAsyncCount(fake)).toBe(0)
  })
})

describe("production default budget", () => {
  it("uses 1800000 ms when waitMs is omitted", async () => {
    const requestedDurations: number[] = []
    const baseClock = createFakeClock()
    const recordingClock = {
      now: () => baseClock.now(),
      sleep: (ms: number, signal?: AbortSignal) => {
        requestedDurations.push(ms)
        return baseClock.sleep(ms, signal)
      },
    }
    const fake = createAutoCompletingFake("done", recordingClock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock: recordingClock })

    await lifecycle.launch({
      role: "consultant-analyst",
      prompt: "analyze",
      agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"],
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
    })

    expect(PRODUCTION_WAIT_BUDGET_MS).toBe(1_800_000)
    expect(requestedDurations).toContain(1_800_000)
  })
})

describe("wait abort path", () => {
  it("returns a schema-valid envelope or honest Error text, never hardcoded analyst or empty session_id", async () => {
    const fake = createFakeSdk()
    const clock = createFakeClock()
    const heldMutex: KeyedMutex = {
      withLock: async (_key, _fn, signal) => {
        if (signal?.aborted) {
          throw new DOMException("aborted", "AbortError")
        }
        return new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
        })
      },
    }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock, mutex: heldMutex })
    const controller = new AbortController()
    const waitPromise = lifecycle.wait({
      jobID: "ses_job",
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 0)
    const result = await waitPromise

    expect(result).not.toContain('"role":"consultant-analyst"')
    expect(result).not.toContain('"session_id":""')
    const parsed = parseOutcomeEnvelope(result)
    if (parsed.ok) {
      expect(parsed.value.role).not.toBe("consultant-analyst")
      expect(parsed.value.session_id.length).toBeGreaterThan(0)
    } else {
      expect(result.startsWith("Error:")).toBe(true)
    }
  })
})

describe("createSystemClock", () => {
  it("rejects immediately when the signal is already aborted", async () => {
    const clock = createSystemClock()
    const controller = new AbortController()
    controller.abort()
    await expect(clock.sleep(10, controller.signal)).rejects.toThrow("aborted")
  })
})

describe("journal read outage", () => {
  it("maps a transient journal read outage to a recoverable unknown envelope, not a generic failure", async () => {
    const fake = createFakeSdk()
    const clock = createFakeClock()
    const create = await createJob(fake, { parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, role: "consultant-analyst", agentName: "consultation-analyst", modelChain: ["p/m"], prompt: "analyze", clock })
    if (!create.ok) throw create.error
    const jobID = create.value.jobID
    fake.journal.failNextRead("APIError: 503")
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    const parsed = parseOutcomeEnvelope(result)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value.status).toBe("unknown")
      expect(parsed.value.job_id).toBe(jobID)
      if (parsed.value.status === "unknown" || parsed.value.status === "pending" || parsed.value.status === "cancelling") {
        expect(parsed.value.reason).toContain("read failed")
      }
    }
  })

})

describe("continuation lifecycle", () => {
  it("runContinue prompts the reused target session and records session_id/continued_from in a new continuation root", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("chapter one prose", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const first = await lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter one", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })
    expect(first).toBe("chapter one prose")

    const result = await lifecycle.continue({
      role: "author-writer-senior", prompt: "apply the review fix to chapter one", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 1_000,
    })

    expect(result).toBe("chapter one prose")
    // One new session was created: the continuation job root. The prompt went
    // to the reused target session, not to a fresh attempt session.
    const creates = fake.calls.filter((c) => (c as { method: string }).method === "create") as Array<{ input: { body: { title: string; parentID: string; agent?: string; model?: { providerID: string; modelID: string } } } }>
    expect(creates).toHaveLength(2)
    expect(creates[1]!.input.body.title).toBe("[consultation-dispatch:v1] author-writer-senior")
    expect(creates[1]!.input.body.parentID).toBe(FAKE_PARENT_ID)
    // The original launch made no bind decision (tierless, modeless), so the
    // continuation root keeps the model unset exactly like the original root:
    // the reused target session — prompted below, never re-created — keeps
    // serving under its own binding, and the root's unset model never claims
    // to serve it.
    expect(creates[1]!.input.body.agent).toBe("consultation-writer")
    expect(creates[1]!.input.body.model).toBeUndefined()
    const asyncs = fake.calls.filter((c) => (c as { method: string }).method === "promptAsync") as Array<{ input: { path: { id: string }; body: { agent?: string; parts: FixtureTextPart[] } } }>
    expect(asyncs).toHaveLength(2)
    expect(asyncs[0]!.input.path.id).toBe("ses_fake_1")
    expect(asyncs[1]!.input.path.id).toBe("ses_fake_1")
    expect(asyncs[1]!.input.body.parts).toEqual([{ type: "text", text: "apply the review fix to chapter one" }])
    // The continuation journal records the reuse.
    const loaded = await loadJob(fake, { jobID: "ses_fake_2", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.spec.session_id).toBe("ses_fake_1")
    expect(loaded.value.spec.continued_from).toBe("ses_fake_1")
    expect(loaded.value.receipts[0]!.session_id).toBe("ses_fake_1")
  })

  it("binds the continuation root when the job carries the persisted bind decision", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("chapter two prose", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    await lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter two", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], bindModels: true,
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })

    const result = await lifecycle.continue({
      role: "author-writer-senior", prompt: "apply the review fix to chapter two", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], bindModels: true,
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 1_000,
    })

    expect(result).toBe("chapter two prose")
    // The bind decision is a job-wide fact: the continuation root binds the
    // persisted chain head, while the reused target session serves the turn.
    const creates = fake.calls.filter((c) => (c as { method: string }).method === "create") as Array<{ input: { body: { title: string; agent?: string; model?: { providerID: string; modelID: string } } } }>
    expect(creates).toHaveLength(2)
    expect(creates[1]!.input.body.agent).toBe("consultation-writer")
    expect(creates[1]!.input.body.model).toEqual({ providerID: "opencode", modelID: "claude-sonnet-5-5" })
    const records = fake.journal.records.get("ses_fake_2") ?? []
    const spec = records.find((record) => record.kind === "job-spec")
    expect(spec?.kind === "job-spec" ? spec.bind_models : undefined).toBe(true)
  })

  it("records the pre-submit target tail as baseline_entry_id and forwards it to readTurn", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("chapter one prose", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    await lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter one", agentName: "author-writer-senior",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    const result = await lifecycle.continue({
      role: "author-writer-senior", prompt: "apply the review fix", agentName: "author-writer-senior",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 1_000,
    })

    expect(result).toBe("chapter one prose")
    const baseline = "msg-reply-ses_fake_1"
    const records = fake.journal.records.get("ses_fake_2") ?? []
    const reservation = records.find((record) => record.kind === "attempt-reservation")
    expect(reservation?.kind === "attempt-reservation" ? reservation.baseline_entry_id : undefined).toBe(baseline)
    // The observer forwards the reservation's baseline into the target read so a
    // post-compaction turn cannot return the earlier turn's answer.
    const readTurns = fake.calls.filter(
      (call): call is { method: "readTurn"; input: { baselineEntryID?: string } } =>
        (call as { method: string }).method === "readTurn",
    )
    expect(readTurns.at(-1)?.input.baselineEntryID).toBe(baseline)
  })

  it("a pending continuation returns the continuation job_id with the target session_id, and wait recovers it", async () => {
    const clock = createFakeClock()
    const fake = createPendingFake()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const launchPromise = lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter one", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 50, startupGraceMs: 10,
    })
    await advanceClockAfterTick(clock, 50)
    const launched = parseEnvelope(await launchPromise)

    const continuePromise = lifecycle.continue({
      role: "author-writer-senior", prompt: "apply the review fix", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: launched.session_id, continuedFrom: launched.job_id, waitMs: 50, startupGraceMs: 10,
    })
    const before = promptAsyncCount(fake)
    await advanceClockAfterTick(clock, 50)
    const continued = parseEnvelope(await continuePromise)

    expect(continued.status).toMatch(/pending|unknown/)
    expect(continued.job_id).not.toBe(launched.job_id)
    expect(continued.session_id).toBe(launched.session_id)
    expect(promptAsyncCount(fake)).toBe(before + 1)

    const requestMessageID = fake.calls
      .filter((c): c is { method: "promptAsync"; input: { path: { id: string }; body: { messageID?: string } } } => (c as { method: string }).method === "promptAsync")
      .at(-1)!.input.body.messageID
    if (requestMessageID === undefined) throw new Error("missing request ID")
    fake.seedMessages(launched.session_id, [
      completedAssistantMessage(requestMessageID, "fixed prose", {
        sessionID: launched.session_id, id: `msg-continue-${launched.session_id}`,
        time: { created: clock.now(), completed: clock.now() },
      }),
    ])
    const waited = await lifecycle.wait({ jobID: continued.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 100 })
    expect(waited).toBe("fixed prose")
    // Wait on the continuation job used the target session, no new promptAsync.
    expect(promptAsyncCount(fake)).toBe(before + 1)
  })

  it("cancel on a continuation job aborts the reused target session", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const mutex = createKeyedMutex()
    const base = fake.session.promptAsync.bind(fake.session)
    let promptAsyncCalls = 0
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      promptAsyncCalls++
      const requestMessageID = input.body.messageID!
      const sessionID = input.path.id
      if (promptAsyncCalls === 1) {
        // The original launch completes; the continuation prompt stays pending.
        fake.seedMessages(sessionID, [completedAssistantMessage(requestMessageID, "chapter prose", { sessionID, id: `msg-draft-${sessionID}` })])
      }
      return result
    }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock, mutex })
    const cancelHandler = createDispatchCancel({ sessionPort: fake, journal: fake.journal, clock, mutex })
    await lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter one", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })

    // Continue with a pending follow-up prompt on the same target session.
    const continuePromise = lifecycle.continue({
      role: "author-writer-senior", prompt: "apply the review fix", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 0,
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const continued = parseEnvelope(await continuePromise)

    const result = parseEnvelope(await cancelHandler.cancel({ jobID: continued.job_id, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY }))

    expect(result.status).toBe("cancelling")
    // The abort targeted the reused target session, not the continuation root.
    const aborts = fake.calls.filter((c) => (c as { method: string }).method === "abort") as Array<{ input: { path: { id: string } } }>
    expect(aborts.map((a) => a.input.path.id)).toEqual(["ses_fake_1"])
  })

  it("a retryable failure inside a continuation creates a fresh attempt child under the continuation root", async () => {
    const clock = createFakeClock()
    const fake = createFakeSdk()
    const base = fake.session.promptAsync.bind(fake.session)
    let attempt = 0
    fake.session.promptAsync = async (input) => {
      const result = await base(input)
      attempt++
      const requestMessageID = input.body.messageID!
      const sessionID = input.path.id
      if (attempt === 2) {
        // The continuation's reused target fails retryably on the primary model.
        fake.seedMessages(sessionID, [
          completedAssistantMessage(requestMessageID, "", {
            sessionID, id: `msg-fail-${sessionID}`,
            error: { name: "APIError", data: { isRetryable: true, status: 429, message: "rate limited" } },
          }),
        ])
      } else {
        fake.seedMessages(sessionID, [
          completedAssistantMessage(requestMessageID, "usable prose", { sessionID, id: `msg-success-${sessionID}` }),
        ])
      }
      return result
    }
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    // Original writer launch: root ses_fake_1, prompt in ses_fake_1.
    const first = await lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter one", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 1_000,
    })
    expect(first).toBe("usable prose")

    const result = await lifecycle.continue({
      role: "author-writer-senior", prompt: "apply the review fix", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5", "opencode-go/glm-5.3"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 1_000,
    })

    expect(result).toBe("usable prose")
    const asyncs = fake.calls.filter((c) => (c as { method: string }).method === "promptAsync") as Array<{ input: { path: { id: string }; body: { model?: { modelID: string } } } }>
    expect(asyncs).toHaveLength(3)
    // Continuation attempt 0 reused the target session; attempt 1 (retry) ran
    // in a fresh attempt child under the continuation root ses_fake_2.
    expect(asyncs[1]!.input.path.id).toBe("ses_fake_1")
    expect(asyncs[1]!.input.body.model?.modelID).toBe("claude-sonnet-5-5")
    expect(asyncs[2]!.input.path.id).toBe("ses_fake_3")
    expect(asyncs[2]!.input.body.model?.modelID).toBe("glm-5.3")
    const creates = fake.calls.filter((c) => (c as { method: string }).method === "create") as Array<{ input: { body: { title: string; parentID: string } } }>
    expect(creates).toHaveLength(3)
    expect(creates[1]!.input.body.title).toBe("[consultation-dispatch:v1] author-writer-senior")
    expect(creates[2]!.input.body.title).toBe("[consultation-dispatch:v1] attempt author-writer-senior")
    expect(creates[2]!.input.body.parentID).toBe("ses_fake_2")
    expect(abortCount(fake)).toBe(0)
  })
})

describe("return_handle launch results", () => {
  it("returns a completed envelope with the successful session and text when returnHandle is true", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("the writer result", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "author-writer-senior", prompt: "draft chapter one", agentName: "consultation-writer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, returnHandle: true,
    })

    const parsed = parseOutcomeEnvelope(result)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw parsed.error
    expect(parsed.value.status).toBe("completed")
    if (parsed.value.status !== "completed") throw new Error("expected completed envelope")
    expect(parsed.value.job_id).toBe("ses_fake_1")
    expect(parsed.value.role).toBe("author-writer-senior")
    expect(parsed.value.attempt).toEqual({ index: 0, model: "opencode/claude-sonnet-5-5" })
    expect(parsed.value.session_id).toBe("ses_fake_1")
    expect(parsed.value.text).toBe("the writer result")
    expect(parsed.value.waited_ms).toBeGreaterThanOrEqual(0)
  })

  it("returns plain text on success when returnHandle is not set", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("plain result", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "consultant-analyst", prompt: "analyze", agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result).toBe("plain result")
    expect(parseOutcomeEnvelope(result).ok).toBe(false)
  })

  it("keeps the success text when the handle cannot be read back", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("usable report", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const first = await lifecycle.launch({
      role: "consultant-analyst", prompt: "analyze", agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })
    expect(first).toBe("usable report")

    fake.journal.failNextRead("APIError: 503")
    const result = await lifecycle.launch({
      role: "consultant-analyst", prompt: "analyze again", agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, returnHandle: true,
    })

    expect(result).toContain("usable report")
    expect(result).toContain("handle unavailable")
    expect(result.startsWith("usable report")).toBe(true)
  })

  it("leaves pending and failed results untouched when returnHandle is true", async () => {
    const clock = createFakeClock()
    const fake = createPendingFake()
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const launchPromise = lifecycle.launch({
      role: "consultant-analyst", prompt: "analyze", agentName: "consultation-analyst",
      modelChain: ["opencode-go/qwen3.8-max"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 50, startupGraceMs: 10, returnHandle: true,
    })
    await advanceClockAfterTick(clock, 50)
    const result = await launchPromise
    const envelope = parseEnvelope(result)
    expect(envelope.status).toMatch(/pending|unknown/)
    expect(envelope.job_id).toMatch(/^ses_fake_/)
    expect("text" in envelope).toBe(false)
  })
})

describe("job spec stage persistence", () => {
  it("persists the caller-declared stage beside the protocol on the launch job spec", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("review done", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "solution-reviewer", prompt: "review the final diff", agentName: "solution-reviewer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, protocol: "code_plan_review", stage: "final",
    })

    expect(result).toBe("review done")
    const loaded = await loadJob(fake, { jobID: "ses_fake_1", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.spec.protocol).toBe("code_plan_review")
    expect(loaded.value.spec.stage).toBe("final")
  })

  it("omits stage when the launch does not declare one", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("review done", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "solution-reviewer", prompt: "review", agentName: "solution-reviewer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result).toBe("review done")
    const loaded = await loadJob(fake, { jobID: "ses_fake_1", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.spec.protocol).toBeUndefined()
    expect(loaded.value.spec.stage).toBeUndefined()
  })

  it("does not copy stage onto a continuation job spec", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("plan reviewed", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const first = await lifecycle.launch({
      role: "solution-reviewer", prompt: "review the plan", agentName: "solution-reviewer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, protocol: "code_plan_review", stage: "plan",
    })
    expect(first).toBe("plan reviewed")

    await lifecycle.continue({
      role: "solution-reviewer", prompt: "scoped re-review", agentName: "solution-reviewer",
      modelChain: ["opencode/claude-sonnet-5-5"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 1_000,
    })

    // The continuation root's spec records the reuse only: the stage stays on
    // the original job's spec, the durable audit trail a continuation reads back.
    const loaded = await loadJob(fake, { jobID: "ses_fake_2", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.spec.session_id).toBe("ses_fake_1")
    expect(loaded.value.spec.protocol).toBeUndefined()
    expect(loaded.value.spec.stage).toBeUndefined()
  })
})

describe("job spec tier persistence", () => {
  it("persists the caller-declared tier on the launch job spec", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("milestone done", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "code-engineer-junior", prompt: "implement the milestone", agentName: "code-engineer-junior",
      modelChain: ["opencode-go/deepseek-v4.1-flash"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, tier: "standard",
    })

    expect(result).toBe("milestone done")
    const loaded = await loadJob(fake, { jobID: "ses_fake_1", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.spec.tier).toBe("standard")
    // The persisted spec and the in-memory mirror share one field construction
    // in runJob, so the durable record is the single source the guards read.
    expect(loaded.value.spec.role).toBe("code-engineer-junior")
  })

  it("omits tier when the launch does not declare one", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("milestone done", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const result = await lifecycle.launch({
      role: "code-engineer-junior", prompt: "implement the milestone", agentName: "code-engineer-junior",
      modelChain: ["opencode-go/glm-5.3"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000,
    })

    expect(result).toBe("milestone done")
    const loaded = await loadJob(fake, { jobID: "ses_fake_1", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect("tier" in loaded.value.spec).toBe(false)
  })

  it("does not copy tier onto a continuation job spec", async () => {
    const clock = createFakeClock()
    const fake = createAutoCompletingFake("review done", clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const first = await lifecycle.launch({
      role: "code-reviewer-senior", prompt: "review the milestone", agentName: "code-reviewer-senior",
      modelChain: ["opencode-go/kimi-k3.1-pro"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      waitMs: 1_000, tier: "standard",
    })
    expect(first).toBe("review done")

    await lifecycle.continue({
      role: "code-reviewer-senior", prompt: "re-check the diff", agentName: "code-reviewer-senior",
      modelChain: ["opencode-go/kimi-k3.1-pro"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: "ses_fake_1", continuedFrom: "ses_fake_1", waitMs: 1_000,
    })

    // The continuation root records the reuse only; the tier stays on the
    // original job's spec, which the continue guard reads back.
    const loaded = await loadJob(fake, { jobID: "ses_fake_2", directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.spec.session_id).toBe("ses_fake_1")
    expect("tier" in loaded.value.spec).toBe(false)
  })
})

function inFlightMessage(sessionID: string, requestMessageID: string, created: number): FixtureMessage {
  return {
    info: {
      id: "msg-active",
      sessionID,
      role: "assistant",
      parentID: requestMessageID,
      time: { created },
      modelID: "m",
      providerID: "p",
    },
    parts: [textPart("working")],
  }
}

async function jobWithInFlightAttempt(fake: FakeHost, clock: Clock) {
  const created = await createJob(fake, {
    parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, role: "consultant-analyst",
    agentName: "consultation-analyst", modelChain: ["opencode-go/qwen3.8-max"], prompt: "analyze", clock,
  })
  if (!created.ok) throw created.error
  const jobID = created.value.jobID
  const child = await fake.session.create({ body: { parentID: jobID, title: "child" }, query: { directory: FAKE_DIRECTORY } })
  const sessionID = child.data!.id
  const requestMessageID = "msg-reserved-1"
  const reservation = await appendRecord(fake, {
    jobID, directory: FAKE_DIRECTORY, messageID: requestMessageID,
    record: { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "opencode-go/qwen3.8-max", message_id: requestMessageID, reserved_at: clock.now() },
  })
  if (!reservation.ok) throw reservation.error
  const receipt = await appendRecord(fake, {
    jobID, directory: FAKE_DIRECTORY,
    record: { v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: 0, session_id: sessionID, message_id: requestMessageID, received_at: clock.now() },
  })
  if (!receipt.ok) throw receipt.error
  return { jobID, sessionID, requestMessageID }
}

function envelopeStatus(json: string): string {
  const parsed = parseOutcomeEnvelope(json)
  if (!parsed.ok) throw parsed.error
  return parsed.value.status
}

function denyHostStoppedWrites(fake: FakeHost): void {
  fake.journal.failNextAppend("journal write rejected", (record) => record.kind === "cancel-intent" && record.reason === "host-stopped")
}

describe("O3 host-stop convergence through launch and wait", () => {
  it("resolveAttemptChain fails closed to unknown when the host-stopped intent cannot be persisted", async () => {
    const clock = createFakeClock(20_000)
    const fake = createFakeSdk()
    const baseAsync = fake.session.promptAsync.bind(fake.session)
    fake.session.promptAsync = async (input) => {
      const result = await baseAsync(input)
      fake.seedMessages(input.path.id, [inFlightMessage(input.path.id, input.body.messageID!, 0)])
      return result
    }
    denyHostStoppedWrites(fake)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = parseEnvelope(await lifecycle.launch({
      role: "consultant-analyst", prompt: "fixture", agentName: "consultant-analyst", modelChain: ["p/m"],
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0, startupGraceMs: 0,
    }))
    expect(result.status).toBe("unknown")
    expect(result.reason).toContain("could not be persisted")
    expect(abortCount(fake)).toBe(0)
  })

  it("runWait fails closed to unknown when the host-stopped intent cannot be persisted", async () => {
    const clock = createFakeClock(0)
    const fake = createFakeSdk()
    const { jobID, sessionID, requestMessageID } = await jobWithInFlightAttempt(fake, clock)
    fake.seedMessages(sessionID, [inFlightMessage(sessionID, requestMessageID, 0)])
    clock.advance(20_000)
    denyHostStoppedWrites(fake)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = parseEnvelope(await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    expect(result.status).toBe("unknown")
    expect(result.reason).toContain("could not be persisted")
  })

  it("appends host-stopped beside a user intent and cancels a resumed busy child without aborts", async () => {
    const clock = createFakeClock(0)
    const fake = createFakeSdk()
    const { jobID, sessionID, requestMessageID } = await jobWithInFlightAttempt(fake, clock)
    fake.seedMessages(sessionID, [inFlightMessage(sessionID, requestMessageID, 0)])
    const intent = await appendRecord(fake, {
      jobID, directory: FAKE_DIRECTORY,
      record: { v: 1, kind: "cancel-intent", job_id: jobID, intent_at: clock.now() },
    })
    if (!intent.ok) throw intent.error
    clock.advance(20_000)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    const first = await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(envelopeStatus(first)).toBe("cancelled")
    expect(abortCount(fake)).toBe(0)
    const afterFirst = await loadJob(fake, { jobID, directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!afterFirst.ok) throw afterFirst.error
    expect(afterFirst.value.cancelIntents).toHaveLength(2)
    expect(afterFirst.value.cancelIntents.filter((i) => i.reason === "host-stopped")).toHaveLength(1)

    fake.setStatusResult({ data: { [sessionID]: { type: "busy" } } })
    const second = await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(envelopeStatus(second)).toBe("cancelled")
    expect(abortCount(fake)).toBe(0)
    const afterSecond = await loadJob(fake, { jobID, directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!afterSecond.ok) throw afterSecond.error
    expect(afterSecond.value.cancelIntents.filter((i) => i.reason === "host-stopped")).toHaveLength(1)
  })

  it("honors a non-default runWait startupGraceMs across abortAndReconcile snapshots", async () => {
    // Given: a user cancel-intent, an attempt 20s old and quiet for 20s, and an idle host.
    const clock = createFakeClock(0)
    const fake = createFakeSdk()
    const { jobID, sessionID, requestMessageID } = await jobWithInFlightAttempt(fake, clock)
    fake.seedMessages(sessionID, [inFlightMessage(sessionID, requestMessageID, 0)])
    const intent = await appendRecord(fake, {
      jobID, directory: FAKE_DIRECTORY,
      record: { v: 1, kind: "cancel-intent", job_id: jobID, intent_at: clock.now() },
    })
    if (!intent.ok) throw intent.error
    clock.advance(20_000)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })

    // When: the caller's 60s grace still covers the attempt in both snapshots.
    const result = await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0, startupGraceMs: 60_000 })

    // Then: the intended abort/reconcile path runs with no premature O3 cancel.
    expect(envelopeStatus(result)).toBe("cancelling")
    expect(abortCount(fake)).toBe(1)
    const loaded = await loadJob(fake, { jobID, directory: FAKE_DIRECTORY, expectedParentID: FAKE_PARENT_ID })
    if (!loaded.ok) throw loaded.error
    expect(loaded.value.cancelIntents).toHaveLength(1)
    expect(loaded.value.cancelIntents.some((i) => i.reason === "host-stopped")).toBe(false)
  })

  it("lets a racing completed outcome beat a persisted host-stopped intent", async () => {
    const clock = createFakeClock(0)
    const fake = createFakeSdk()
    const { jobID, sessionID, requestMessageID } = await jobWithInFlightAttempt(fake, clock)
    const intent = await appendRecord(fake, {
      jobID, directory: FAKE_DIRECTORY,
      record: { v: 1, kind: "cancel-intent", job_id: jobID, intent_at: clock.now(), reason: "host-stopped" },
    })
    if (!intent.ok) throw intent.error
    fake.seedMessages(sessionID, [completedAssistantMessage(requestMessageID, "racing result", { sessionID, id: "msg-racing", time: { created: 0, completed: 0 } })])
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    expect(await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })).toBe("racing result")
    expect(abortCount(fake)).toBe(0)
  })

  it("lets a racing failed outcome beat a persisted host-stopped intent", async () => {
    const clock = createFakeClock(0)
    const fake = createFakeSdk()
    const { jobID, sessionID, requestMessageID } = await jobWithInFlightAttempt(fake, clock)
    const intent = await appendRecord(fake, {
      jobID, directory: FAKE_DIRECTORY,
      record: { v: 1, kind: "cancel-intent", job_id: jobID, intent_at: clock.now(), reason: "host-stopped" },
    })
    if (!intent.ok) throw intent.error
    fake.seedMessages(sessionID, [completedAssistantMessage(requestMessageID, "", {
      sessionID, id: "msg-failed", error: { name: "APIError", data: { isRetryable: false, statusCode: 500 } },
    })])
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock })
    const result = await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(result.startsWith("Error:")).toBe(true)
    expect(abortCount(fake)).toBe(0)
  })
})

// --- P5 M2 Subtree-Ask Terminal Guard (T1) recovery ---

async function coordinatorAskFixture(
  role: "consultant" | "tech-lead" | "author",
  options: { readonly withDescendant?: boolean } = {},
) {
  const fake = createFakeSdk({ seedPermission: true })
  const clock = createFakeClock(0)
  const registry = new PermissionAskRegistry()
  const probe = createFakePendingAsksProbe(fake, registry, clock)
  const mutex = createKeyedMutex()
  const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock, mutex, askRegistry: registry, pendingAsksProbe: probe })
  fake.seedSession({ id: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, title: "human", time: { created: 0, updated: 0 } })
  const created = await createJob(fake, {
    parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, role, agentName: role,
    modelChain: ["opencode-go/glm-5.3"], prompt: "coordinate", clock,
  })
  if (!created.ok) throw created.error
  const jobID = created.value.jobID
  const requestMessageID = "msg-coordinator-request"
  const reservation = await appendRecord(fake, {
    jobID, directory: FAKE_DIRECTORY, messageID: requestMessageID,
    record: { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "opencode-go/glm-5.3", message_id: requestMessageID, reserved_at: clock.now() },
  })
  if (!reservation.ok) throw reservation.error
  const receipt = await appendRecord(fake, {
    jobID, directory: FAKE_DIRECTORY,
    record: { v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: 0, session_id: jobID, message_id: requestMessageID, received_at: clock.now() },
  })
  if (!receipt.ok) throw receipt.error
  // The coordinator finishes its turn prematurely while a descendant ask is pending.
  fake.seedMessages(jobID, [completedAssistantMessage(requestMessageID, "coordinator report", { sessionID: jobID, id: "msg-coordinator-done" })])
  let l2JobID: string | undefined
  let askSessionID = jobID
  if (options.withDescendant !== false) {
    l2JobID = "ses_l2_job"
    fake.seedSession({ id: l2JobID, parentID: jobID, directory: FAKE_DIRECTORY, title: `${DISPATCH_MARKER}code-engineer-junior`, time: { created: 0, updated: 0 } })
    askSessionID = l2JobID
  }
  seedLivePermissionAsk(fake, registry, { id: "req-l2", sessionID: askSessionID, permission: "bash", patterns: ["rm -rf build"] }, clock.now())
  return { fake, clock, registry, probe, lifecycle, jobID, requestMessageID, l2JobID, askSessionID }
}

describe("P5 M2 Subtree-Ask Terminal Guard (T1)", () => {
  it("recovers a premature coordinator completion in the four graded steps with a once-only marker", async () => {
    const f = await coordinatorAskFixture("consultant")
    // (a) observeDispatch intercepts the premature completion.
    const intercepted = parseEnvelope(await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    expect(intercepted.status).toBe("pending")
    expect(intercepted.pending_asks?.[0]?.requestID).toBe("req-l2")
    expect(intercepted.reason).toContain("(1) janus_permission_reply")
    expect(intercepted.reason).toContain(`(2) janus_dispatch_wait(${f.jobID})`)
    expect(intercepted.reason).toContain(`(3) janus_dispatch_continue(${f.jobID})`)
    expect(intercepted.reason).toContain(f.l2JobID!)
    // (b) the top-level caller answers the L2 ask.
    f.registry.onReplied("req-l2", f.clock.now())
    f.fake.permission!.seedAsks([])
    // (c) the coordinator wait completes with the terminal-guard marker.
    const completed = await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(completed).toContain("coordinator report")
    expect(completed).toContain("[coordinator-turn-ended-early:")
    expect(completed).toContain(`coordinatorSessionID=${f.jobID}`)
    expect(completed).toContain(`descendantJobIDs=[${f.l2JobID}]`)
    // The marker is consumed exactly once: a second completed wait has none.
    const repeat = await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(repeat).toBe("coordinator report")
    // (d) the continuation collects the descendant result.
    const basePromptAsync = f.fake.session.promptAsync.bind(f.fake.session)
    f.fake.session.promptAsync = async (input) => {
      const result = await basePromptAsync(input)
      f.fake.seedMessages(input.path.id, [completedAssistantMessage(input.body.messageID!, "collected code-engineer result", { sessionID: input.path.id, id: "msg-continued", time: { created: 2, completed: 2 } })])
      return result
    }
    const continued = await f.lifecycle.continue({
      role: "consultant", prompt: "collect the code-engineer result", agentName: "consultant",
      modelChain: ["opencode-go/glm-5.3"], parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY,
      sessionID: f.jobID, continuedFrom: f.jobID, waitMs: 0,
    })
    expect(continued).toContain("collected code-engineer result")
    expect(continued).not.toContain("[coordinator-turn-ended-early:")
  })

  it("regression — a retry attempt's directive waits on the job root and continues the attempt session", async () => {
    const fake = createFakeSdk({ seedPermission: true })
    const clock = createFakeClock(0)
    const registry = new PermissionAskRegistry()
    const probe = createFakePendingAsksProbe(fake, registry, clock)
    const lifecycle = createDispatchLifecycle({ sessionPort: fake, journal: fake.journal, clock, mutex: createKeyedMutex(), askRegistry: registry, pendingAsksProbe: probe })
    fake.seedSession({ id: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, title: "human", time: { created: 0, updated: 0 } })
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, role: "tech-lead", agentName: "tech-lead",
      modelChain: ["opencode-go/glm-5.3", "opencode-go/glm-5.3-retry"], prompt: "coordinate", clock,
    })
    if (!created.ok) throw created.error
    const jobID = created.value.jobID
    const attempt = await createAttemptSession(fake, { jobID, directory: FAKE_DIRECTORY, role: "tech-lead" })
    if (!attempt.ok) throw attempt.error
    const attemptSessionID = attempt.value.sessionID
    const requestMessageID = "msg-retry-request"
    const reservation = await appendRecord(fake, {
      jobID, directory: FAKE_DIRECTORY, messageID: requestMessageID,
      record: { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 1, model: "opencode-go/glm-5.3-retry", message_id: requestMessageID, reserved_at: clock.now() },
    })
    if (!reservation.ok) throw reservation.error
    const receipt = await appendRecord(fake, {
      jobID, directory: FAKE_DIRECTORY,
      record: { v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: 1, session_id: attemptSessionID, message_id: requestMessageID, received_at: clock.now() },
    })
    if (!receipt.ok) throw receipt.error
    fake.seedMessages(attemptSessionID, [completedAssistantMessage(requestMessageID, "retry coordinator report", { sessionID: attemptSessionID, id: "msg-retry-done" })])
    const l2JobID = "ses_l2_job"
    fake.seedSession({ id: l2JobID, parentID: attemptSessionID, directory: FAKE_DIRECTORY, title: `${DISPATCH_MARKER}code-engineer-junior`, time: { created: 0, updated: 0 } })
    seedLivePermissionAsk(fake, registry, { id: "req-l2", sessionID: l2JobID, permission: "bash", patterns: ["rm -rf build"] }, clock.now())

    const intercepted = parseEnvelope(await lifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    expect(intercepted.status).toBe("pending")
    expect(jobID).not.toBe(attemptSessionID)
    expect(intercepted.reason).toContain(`(2) janus_dispatch_wait(${jobID})`)
    expect(intercepted.reason).toContain(`(3) janus_dispatch_continue(${attemptSessionID})`)
    expect(intercepted.reason).not.toContain(`(2) janus_dispatch_wait(${attemptSessionID})`)
    expect(intercepted.reason).not.toContain(`(3) janus_dispatch_continue(${jobID})`)
  })

  it("keeps the marker across an aborted wait and consumes it only on the completed return", async () => {
    const f = await coordinatorAskFixture("tech-lead")
    const intercepted = parseEnvelope(await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    expect(intercepted.status).toBe("pending")
    f.registry.onReplied("req-l2", f.clock.now())
    f.fake.permission!.seedAsks([])
    const controller = new AbortController()
    controller.abort()
    const aborted = await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0, signal: controller.signal })
    expect(aborted).not.toContain("[coordinator-turn-ended-early:")
    const completed = await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(completed).toContain("[coordinator-turn-ended-early:")
    expect(completed).toContain(`descendantJobIDs=[${f.l2JobID}]`)
  })

  it("records an empty descendant list and omits the step-3 id list", async () => {
    const f = await coordinatorAskFixture("author", { withDescendant: false })
    const intercepted = parseEnvelope(await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 }))
    expect(intercepted.status).toBe("pending")
    expect(intercepted.reason).toContain("collect the descendant child session's result")
    expect(intercepted.reason).not.toContain("job ids:")
    f.registry.onReplied("req-l2", f.clock.now())
    f.fake.permission!.seedAsks([])
    const completed = await f.lifecycle.wait({ jobID: f.jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })
    expect(completed).toContain("[coordinator-turn-ended-early:")
    expect(completed).toContain("descendantJobIDs=[]")
  })

  it("only coordinator roles run the terminal guard; leaves complete normally with a pending subtree ask", async () => {
    // Reuse the same registry wiring but observe a code-engineer (leaf) completion.
    const leafFake = createFakeSdk({ seedPermission: true })
    const leafClock = createFakeClock(0)
    const leafRegistry = new PermissionAskRegistry()
    const leafProbe = createFakePendingAsksProbe(leafFake, leafRegistry, leafClock)
    const leafLifecycle = createDispatchLifecycle({ sessionPort: leafFake, journal: leafFake.journal, clock: leafClock, askRegistry: leafRegistry, pendingAsksProbe: leafProbe })
    leafFake.seedSession({ id: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, title: "human", time: { created: 0, updated: 0 } })
    const created = await createJob(leafFake, { parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, role: "code-engineer-junior", agentName: "code-engineer-junior", modelChain: ["opencode-go/glm-5.3"], prompt: "code", clock: leafClock })
    if (!created.ok) throw created.error
    const jobID = created.value.jobID
    const requestMessageID = "msg-leaf-request"
    await appendRecord(leafFake, { jobID, directory: FAKE_DIRECTORY, messageID: requestMessageID, record: { v: 1, kind: "attempt-reservation", job_id: jobID, attempt_index: 0, model: "opencode-go/glm-5.3", message_id: requestMessageID, reserved_at: 0 } })
    await appendRecord(leafFake, { jobID, directory: FAKE_DIRECTORY, record: { v: 1, kind: "attempt-receipt", job_id: jobID, attempt_index: 0, session_id: jobID, message_id: requestMessageID, received_at: 0 } })
    leafFake.seedMessages(jobID, [completedAssistantMessage(requestMessageID, "leaf report", { sessionID: jobID, id: "msg-leaf-done" })])
    seedLivePermissionAsk(leafFake, leafRegistry, { id: "req-child", sessionID: jobID, permission: "bash", patterns: ["rm -rf build"] }, 0)
    expect(await leafLifecycle.wait({ jobID, parentID: FAKE_PARENT_ID, directory: FAKE_DIRECTORY, waitMs: 0 })).toBe("leaf report")
  })
})
