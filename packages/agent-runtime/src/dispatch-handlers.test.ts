import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CONTEXT_WATERMARK_DEFAULTS, JanusPluginConfigSchema } from "./plugin-config.ts"
import { createKeyedMutex } from "./dispatch-mutex.ts"
import {
  runCancelHandler,
  runContinueHandler,
  applyContextWatermark,
  recordSurfacedTurnWatermark,
  resolveRoleTarget,
  runDispatchHandler,
  runPermissionReplyHandler,
  runWaitHandler,
  type CancelHandler,
  type DispatchHandlerDeps,
} from "./dispatch-handlers.ts"
import type { DispatchLifecycle } from "./dispatch-lifecycle.ts"
import { createDispatchLifecycle } from "./dispatch-lifecycle.ts"
import {
  createFakeClock,
  createFakeSdk,
  createJob,
  FAKE_DIRECTORY,
  FAKE_PARENT_ID,
  PermissionAskRegistry,
  seedLivePermissionAsk,
  type FakeHost,
  type FixtureAssistantMessage,
  type FixtureMessage,
} from "./dispatch-test-fixtures.ts"
import { DISPATCH_MARKER, type KeyedMutex } from "./dispatch-contract.ts"

const CALLER = "ses_caller"
const config = JanusPluginConfigSchema.parse({})

function configWith(overrides: Record<string, unknown>): typeof config {
  return JanusPluginConfigSchema.parse(overrides)
}

function lifecycleOf(overrides: Partial<DispatchLifecycle> = {}): DispatchLifecycle {
  return {
    launch: async () => "launched",
    wait: async () => "waited",
    continue: async () => "continued",
    ...overrides,
  }
}

function cancelOf(result = "cancelling"): CancelHandler {
  return { cancel: async () => result }
}

function deps(host: FakeHost, overrides: Partial<DispatchHandlerDeps> = {}): DispatchHandlerDeps {
  return {
    sessionPort: host,
    permissionPort: host.permissionPort,
    journal: host.journal,
    askRegistry: new PermissionAskRegistry(),
    lifecycle: lifecycleOf(),
    cancel: cancelOf(),
    clock: createFakeClock(0),
    mutex: createKeyedMutex(),
    clientId: "test-client",
    config,
    ...overrides,
  }
}

const caller = { sessionID: CALLER, directory: FAKE_DIRECTORY }

function completedWithTokens(tokens: number): { readonly info: FixtureAssistantMessage; readonly parts: ReadonlyArray<{ readonly type: "text"; readonly text: string }> } {
  return {
    info: {
      id: "msg-ctx",
      sessionID: CALLER,
      role: "assistant",
      parentID: "msg-user",
      time: { created: 1, completed: 2 },
      modelID: "m",
      providerID: "p",
      tokens: { input: tokens },
    },
    parts: [{ type: "text", text: "work" }],
  }
}

describe("resolveRoleTarget", () => {
  it("maps every role to its agent and default model", () => {
    const expected = {
      "common-explorer": { agentName: "common-explorer", model: "opencode-go/deepseek-v4.1-flash" },
      "consultant-analyst": { agentName: "consultant-analyst", model: "opencode-go/kimi-k3.1-pro" },
      "consultant-critic": { agentName: "consultant-critic", model: "opencode/claude-sonnet-5-5" },
      "code-reviewer-junior": { agentName: "code-reviewer-junior", model: "opencode-go/claude-haiku-5-5" },
      "code-reviewer-senior": { agentName: "code-reviewer-senior", model: "opencode-go/kimi-k3.1-pro" },
      "consultant-auditor": { agentName: "consultant-auditor", model: "opencode-go/grok-4.7" },
      "author-writer-junior": { agentName: "author-writer-junior", model: "opencode-go/claude-haiku-5-5" },
      "author-writer-senior": { agentName: "author-writer-senior", model: "opencode/claude-sonnet-5-5" },
      "author-reviewer-junior": { agentName: "author-reviewer-junior", model: "opencode-go/deepseek-v4.1-flash" },
      "author-reviewer-senior": { agentName: "author-reviewer-senior", model: "opencode-go/kimi-k3.1-pro" },
      "code-engineer-junior": { agentName: "code-engineer-junior", model: "opencode-go/glm-5.3-flash" },
      "code-engineer-senior": { agentName: "code-engineer-senior", model: "opencode-go/deepseek-v4.1-flash" },
      simple: { agentName: "simple", model: "opencode-go/deepseek-v4.1-flash" },
      "tech-lead": { agentName: "tech-lead", model: "opencode-go/glm-5.3" },
      "solution-reviewer": { agentName: "solution-reviewer", model: "opencode/claude-sonnet-5-5" },
      consultant: { agentName: "consultant", model: "opencode-go/gemini-4-argon" },
      author: { agentName: "author", model: "opencode-go/gemini-4-argon" },
    } as const
    expect(Object.keys(expected)).toHaveLength(17)
    for (const [role, target] of Object.entries(expected)) {
      expect(resolveRoleTarget(config, role as keyof typeof expected)).toEqual(target)
    }
  })

  it("applies scalar overrides, aliases, delegate routing, and mode/tier precedence", () => {
    expect(resolveRoleTarget(configWith({ consultant_analyst_model: "test/analyst" }), "consultant-analyst")).toEqual({
      agentName: "consultant-analyst",
      model: "test/analyst",
    })
    expect(resolveRoleTarget(configWith({ simple_agent: "my-simple", simple_model: "test/simple" }), "simple")).toEqual({
      agentName: "my-simple",
      model: "test/simple",
    })
    expect(resolveRoleTarget(configWith({ writer_delegate_agent: "host-writer" }), "author-writer-senior")).toEqual({
      agentName: "host-writer",
      model: undefined,
    })
    expect(
      resolveRoleTarget(configWith({ writer_delegate_agent: "host-writer" }), "author-writer-junior"),
    ).toEqual({ agentName: "host-writer", model: undefined })
    expect(
      resolveRoleTarget(configWith({ writer_delegate_agent: "host-writer", writer_delegate_model: "p/m" }), "author-writer-senior"),
    ).toEqual({ agentName: "host-writer", model: "p/m" })
    expect(
      resolveRoleTarget(configWith({ author_writer_senior_agent: "custom-writer", author_writer_senior_model: "provider/writer-model" }), "author-writer-senior"),
    ).toEqual({ agentName: "custom-writer", model: "provider/writer-model" })

    const routed = configWith({
      consultant_analyst_model: "scalar/model",
      tier_models: { deep: { "consultant-analyst": "tier/model" } },
      mode_models: { research: { "consultant-analyst": "mode/model" } },
    })
    expect(resolveRoleTarget(routed, "consultant-analyst", { tier: "deep" })).toEqual({
      agentName: "consultant-analyst",
      model: "tier/model",
    })
    expect(resolveRoleTarget(routed, "consultant-analyst", { mode: "research", tier: "deep" })).toEqual({
      agentName: "consultant-analyst",
      model: "mode/model",
    })
  })
})

describe("runDispatchHandler", () => {
  it("rejects a disabled role before any launch", async () => {
    const host = createFakeSdk()
    let launched = false
    const result = await runDispatchHandler(
      deps(host, {
        config: JanusPluginConfigSchema.parse({ simple_enabled: false }),
        lifecycle: lifecycleOf({ launch: async () => { launched = true; return "x" } }),
      }),
      caller,
      { role: "simple", prompt: "hi" },
    )
    expect(result).toBe("Error: simple is disabled by configuration")
    expect(launched).toBe(false)
  })

  it("accepts a deep tier for a documentation seat and records it as a routing override", async () => {
    const host = createFakeSdk()
    const result = await runDispatchHandler(deps(host), caller, { role: "author-reviewer-senior", prompt: "review", tier: "deep", stage: "final", reviews_job_ids: [] })
    // It reaches the review guard (not the removed two-tier rejection).
    expect(result).toContain("author-reviewer requires reviews_job_ids")
  })

  it("rejects the DAG guard from a dispatched sub-session", async () => {
    const host = createFakeSdk({ sessions: [{ id: CALLER, directory: FAKE_DIRECTORY, title: `${DISPATCH_MARKER}code-engineer-junior`, time: { created: 0, updated: 0 } }] })
    const result = await runDispatchHandler(deps(host), caller, { role: "consultant", prompt: "coordinate" })
    expect(result).toContain("dispatched session cannot dispatch consultant")
  })

  it("fails the code-engineer hard ceiling before launch", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(400_000)])
    const result = await runDispatchHandler(deps(host), caller, { role: "code-engineer-junior", prompt: "code" })
    expect(result).toContain("hard ceiling")
  })

  it("delegates a successful launch and appends the watermark marker", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(260_000)])
    const result = await runDispatchHandler(deps(host), caller, { role: "simple", prompt: "hi" })
    expect(result).toStartWith("launched")
    expect(result).toContain("context-watermark: 260000")
  })

  it("decorates a plain-text return with the configured warn threshold, not the default", async () => {
    // given // when // then
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(205_000)])
    const result = await runDispatchHandler(
      deps(host, {
        config: configWith({
          context_watermark: { enabled: true, warn_tokens: 200_000, hard_ceiling_tokens: 350_000 },
        }),
      }),
      caller,
      { role: "simple", prompt: "hi" },
    )
    expect(result).toBe("launched\n[context-watermark: 205000 tokens >= 200000; checkpoint at milestone boundary]")
  })

  it("surfaces a review-guard failure before any launch", async () => {
    const host = createFakeSdk()
    const result = await runDispatchHandler(deps(host), caller, { role: "code-reviewer-senior", prompt: "review" })
    expect(result).toContain("code-reviewer-senior requires reviews_job_ids")
  })
})

const directProbeRejection = (agent: string, role: string): string =>
  `Error: direct ${role} dispatch from ${agent} is restricted to the code-engineer-junior probe seat; dispatch code-engineer-junior for a zero-persistent-change probe, or hand persistent coding tasks to tech-lead`

describe("runDispatchHandler: direct-probe allow-list guard", () => {
  it("rejects a non-tech-lead caller dispatching code-engineer-senior at any tier", async () => {
    for (const agent of ["janus", "architect", "consultant", "author"] as const) {
      for (const tier of [undefined, "fast", "standard", "deep"] as const) {
        const host = createFakeSdk()
        let launched = 0
        const result = await runDispatchHandler(
          deps(host, { lifecycle: lifecycleOf({ launch: async () => { launched += 1; return "launched" } }) }),
          { sessionID: CALLER, directory: FAKE_DIRECTORY, agent },
          tier === undefined
            ? { role: "code-engineer-senior", prompt: "code" }
            : { role: "code-engineer-senior", prompt: "code", tier },
        )
        expect(result).toBe(directProbeRejection(agent, "code-engineer-senior"))
        expect(launched).toBe(0)
      }
    }
  })

  it("passes a non-tech-lead caller's code-engineer-junior probe without a tier", async () => {
    for (const agent of ["janus", "architect", "consultant", "author"] as const) {
      const host = createFakeSdk()
      let launched = 0
      const result = await runDispatchHandler(
        deps(host, { lifecycle: lifecycleOf({ launch: async () => { launched += 1; return "launched" } }) }),
        { sessionID: CALLER, directory: FAKE_DIRECTORY, agent },
        { role: "code-engineer-junior", prompt: "code" },
      )
      expect(result).toBe("launched")
      expect(launched).toBe(1)
    }
  })

  it("passes a tech-lead caller through for both coding seats", async () => {
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      const host = createFakeSdk()
      let launched = 0
      const result = await runDispatchHandler(
        deps(host, { lifecycle: lifecycleOf({ launch: async () => { launched += 1; return "launched" } }) }),
        { sessionID: CALLER, directory: FAKE_DIRECTORY, agent: config.tech_lead_agent },
        { role, prompt: "code", tier: "standard" },
      )
      expect(result).toBe("launched")
      expect(launched).toBe(1)
    }
  })

  it("passes through when the caller agent is omitted (direct unit-test compatibility)", async () => {
    for (const tier of [undefined, "standard"] as const) {
      const host = createFakeSdk()
      let launched = 0
      const result = await runDispatchHandler(
        deps(host, { lifecycle: lifecycleOf({ launch: async () => { launched += 1; return "launched" } }) }),
        caller,
        tier === undefined ? { role: "code-engineer-junior", prompt: "code" } : { role: "code-engineer-junior", prompt: "code", tier },
      )
      expect(result).toBe("launched")
      expect(launched).toBe(1)
    }
  })
})

describe("runDispatchHandler: create-model binding decision (compare-and-skip)", () => {
  interface CreateCallBody {
    readonly input: { readonly body: { readonly agent?: string; readonly model?: { readonly providerID: string; readonly modelID: string } } }
  }

  function firstCreate(host: FakeHost): CreateCallBody {
    const create = host.calls.find((call) => (call as { method: string }).method === "create")
    if (create === undefined) throw new Error("missing create call")
    return create as CreateCallBody
  }

  function completedReply(sessionID: string, requestMessageID: string): FixtureMessage {
    return {
      info: {
        id: `msg-reply-${sessionID}`,
        sessionID,
        role: "assistant",
        parentID: requestMessageID,
        time: { created: 0, completed: 0 },
        modelID: "m",
        providerID: "p",
        finish: "stop",
      } as FixtureAssistantMessage,
      parts: [{ type: "text", text: "binding probe done" }],
    }
  }

  /** Real lifecycle against the fake host; every submitted turn completes at once. */
  function autoCompletingLifecycle(host: FakeHost): DispatchLifecycle {
    const base = host.session.promptAsync.bind(host.session)
    host.session.promptAsync = async (input) => {
      const result = await base(input)
      host.seedMessages(input.path.id, [completedReply(input.path.id, input.body.messageID!)])
      return result
    }
    return createDispatchLifecycle({ sessionPort: host, journal: host.journal, clock: createFakeClock(0) })
  }

  it("leaves the create model unset for a tierless, modeless dispatch (host agent model wins)", async () => {
    const host = createFakeSdk()
    const result = await runDispatchHandler(
      deps(host, { lifecycle: autoCompletingLifecycle(host) }),
      caller,
      { role: "consultant-critic", prompt: "review" },
    )
    expect(result).toBe("binding probe done")
    const create = firstCreate(host)
    expect(create.input.body.agent).toBe(config.consultant_critic_agent)
    expect(create.input.body.model).toBeUndefined()
  })

  it("create-binds a tier_models override for a code-engineer dispatch", async () => {
    const host = createFakeSdk()
    const routed = configWith({ tier_models: { standard: { "code-engineer-junior": "opencode-go/deepseek-v4.1-flash" } } })
    const result = await runDispatchHandler(
      deps(host, { config: routed, lifecycle: autoCompletingLifecycle(host) }),
      caller,
      { role: "code-engineer-junior", prompt: "code", tier: "standard" },
    )
    expect(result).toBe("binding probe done")
    const create = firstCreate(host)
    expect(create.input.body.model).toEqual({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash" })
  })

  it("skips the binding when an explicit tier resolves to the plain scalar", async () => {
    const host = createFakeSdk()
    const scalarMatch = configWith({ code_engineer_junior_model: "scalar/code-engineer" })
    const result = await runDispatchHandler(
      deps(host, { config: scalarMatch, lifecycle: autoCompletingLifecycle(host) }),
      caller,
      { role: "code-engineer-junior", prompt: "code", tier: "fast" },
    )
    expect(result).toBe("binding probe done")
    const create = firstCreate(host)
    expect(create.input.body.model).toBeUndefined()
  })

  it("continuations reuse the persisted bind decision of the original job", async () => {
    const boundHost = createFakeSdk()
    const bound = await createJob(boundHost, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["tier/simple"], prompt: "work", clock: createFakeClock(0),
      bindModels: true,
    })
    if (!bound.ok) throw bound.error
    let boundContinue: Parameters<DispatchLifecycle["continue"]>[0] | undefined
    const boundResult = await runContinueHandler(
      deps(boundHost, { lifecycle: lifecycleOf({ continue: async (input) => { boundContinue = input; return "continued" } }) }),
      caller,
      { session_id: bound.value.jobID, prompt: "more" },
    )
    expect(boundResult).toBe("continued")
    expect(boundContinue?.bindModels).toBe(true)

    const plainHost = createFakeSdk()
    const plain = await createJob(plainHost, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!plain.ok) throw plain.error
    let plainContinue: Parameters<DispatchLifecycle["continue"]>[0] | undefined
    const plainResult = await runContinueHandler(
      deps(plainHost, { lifecycle: lifecycleOf({ continue: async (input) => { plainContinue = input; return "continued" } }) }),
      caller,
      { session_id: plain.value.jobID, prompt: "more" },
    )
    expect(plainResult).toBe("continued")
    expect(plainContinue?.bindModels).toBe(false)
  })
})

describe("runDispatchHandler: caller-aware code-engineer hard ceiling", () => {
  it("keeps the plan.md recovery text for a tech-lead caller and an omitted agent", async () => {
    for (const agent of [undefined, config.tech_lead_agent]) {
      const host = createFakeSdk()
      host.seedMessages(CALLER, [completedWithTokens(CONTEXT_WATERMARK_DEFAULTS.hard_ceiling_tokens)])
      const result = await runDispatchHandler(
        deps(host),
        { sessionID: CALLER, directory: FAKE_DIRECTORY, ...(agent !== undefined ? { agent } : {}) },
        { role: "code-engineer-junior", prompt: "code", tier: "standard" },
      )
      expect(result).toContain(
        `Error: controller context exceeded ${CONTEXT_WATERMARK_DEFAULTS.hard_ceiling_tokens} tokens hard ceiling; checkpoint to plan.md before continuing. Recovery: update the plan.md ledger and checkpoint state, resume from a fresh tech-lead session with the plan.md path, or reduce context and retry.`,
      )
    }
  })

  it("returns the caller-aware ceiling text for a non-tech-lead caller", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(CONTEXT_WATERMARK_DEFAULTS.hard_ceiling_tokens)])
    const result = await runDispatchHandler(
      deps(host),
      { sessionID: CALLER, directory: FAKE_DIRECTORY, agent: "janus" },
      { role: "code-engineer-junior", prompt: "code", tier: "fast" },
    )
    expect(result).toContain(
      `Error: caller context exceeded ${CONTEXT_WATERMARK_DEFAULTS.hard_ceiling_tokens} tokens hard ceiling for code-engineer dispatch; start a fresh session or reduce context and retry.`,
    )
    expect(result).not.toContain("checkpoint to plan.md")
  })

  it("blocks at the configured hard ceiling and prints the configured value", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(310_000)])
    const result = await runDispatchHandler(
      deps(host, { config: configWith({ context_watermark: { warn_tokens: 260_000, hard_ceiling_tokens: 300_000 } }) }),
      caller,
      { role: "code-engineer-junior", prompt: "code", tier: "standard" },
    )
    expect(result).toContain("exceeded 300000 tokens hard ceiling")
  })

  it("never blocks and emits no marker when the watermark is disabled", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(400_000)])
    const config = configWith({ context_watermark: { enabled: false } })
    const blocked = await runDispatchHandler(
      deps(host, { config }),
      caller,
      { role: "code-engineer-junior", prompt: "code", tier: "standard" },
    )
    expect(blocked).toBe("launched")
    const plain = await runDispatchHandler(deps(host, { config }), caller, { role: "simple", prompt: "hi" })
    expect(plain).toBe("launched")
  })
})

describe("applyContextWatermark (Flaw 6)", () => {
  it("does not decorate arbitrary status-bearing JSON", () => {
    const report = JSON.stringify({ status: "pass", findings: [] })
    expect(applyContextWatermark(report, 260_000)).toBe(report)
  })

  it("does not treat a non-envelope status:cancelled JSON as a suppressed envelope", () => {
    const fake = JSON.stringify({ status: "cancelled", note: "not an envelope" })
    expect(applyContextWatermark(fake, 260_000)).toBe(fake)
  })

  it("still decorates a schema-valid dispatch envelope", () => {
    const envelope = JSON.stringify({
      v: 1, status: "pending", job_id: "ses_job", role: "code-engineer-junior",
      attempt: { index: 0, model: null }, session_id: "ses_job",
      waited_ms: 0, reason: "waiting", next: "janus_dispatch_wait",
    })
    const decorated = applyContextWatermark(envelope, 260_000)
    expect(JSON.parse(decorated)).toMatchObject({ context_watermark: 260_000 })
  })

  it("emits no marker when the watermark is disabled", () => {
    // given // when // then
    expect(applyContextWatermark("done", 400_000, { ...CONTEXT_WATERMARK_DEFAULTS, enabled: false })).toBe("done")
  })
})

describe("runWaitHandler", () => {
  it("parses the wait args and delegates to the lifecycle", async () => {
    const host = createFakeSdk()
    const result = await runWaitHandler(deps(host), caller, { job_id: "ses_job", wait_ms: 0 })
    expect(result).toBe("waited")
  })

  it("rejects invalid wait args", async () => {
    const host = createFakeSdk()
    expect(await runWaitHandler(deps(host), caller, { job_id: "", wait_ms: -1 })).toMatch(/^Error:/)
  })

  it("falls open to the default watermark when the config is unreadable", async () => {
    // given — a config file that cannot be parsed and no preloaded override
    const tmpConfigDir = mkdtempSync(join(tmpdir(), "wait-fail-open-"))
    const configPath = join(tmpConfigDir, "config.jsonc")
    writeFileSync(configPath, "{ not valid json")
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(260_000)])

    try {
      // when — the wait still runs, decorated by the shipped 250k threshold
      const result = await runWaitHandler(
        deps(host, { config: undefined, env: { JANUS_CONFIG: configPath } }),
        caller,
        { job_id: "ses_job", wait_ms: 0 },
      )

      // then
      expect(result).toContain("waited")
      expect(result).toContain("context-watermark: 260000 tokens >= 250000")
    } finally {
      rmSync(tmpConfigDir, { recursive: true, force: true })
    }
  })

  it("decorates the wait return with the configured warn threshold from deps.config", async () => {
    // given // when // then
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(205_000)])
    const result = await runWaitHandler(
      deps(host, {
        config: configWith({
          context_watermark: { enabled: true, warn_tokens: 200_000, hard_ceiling_tokens: 350_000 },
        }),
      }),
      caller,
      { job_id: "ses_job", wait_ms: 0 },
    )
    expect(result).toBe("waited\n[context-watermark: 205000 tokens >= 200000; checkpoint at milestone boundary]")
  })

  it("waits with no marker when the configured watermark is disabled (fail-open seam)", async () => {
    // given // when // then
    const host = createFakeSdk()
    host.seedMessages(CALLER, [completedWithTokens(205_000)])
    const result = await runWaitHandler(
      deps(host, { config: configWith({ context_watermark: { enabled: false } }) }),
      caller,
      { job_id: "ses_job", wait_ms: 0 },
    )
    expect(result).toBe("waited")
  })
})

describe("runContinueHandler", () => {
  it("rejects a missing target session", async () => {
    const host = createFakeSdk()
    const result = await runContinueHandler(deps(host), caller, { session_id: "ses_missing", prompt: "go" })
    expect(result).toContain("was not found")
  })

  it("continues an owned job root through the lifecycle", async () => {
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    const result = await runContinueHandler(deps(host), caller, { session_id: created.value.jobID, prompt: "more" })
    expect(result).toBe("continued")
  })

  it("decorates the continue return with the configured warn threshold, not the default", async () => {
    // given // when // then
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    host.seedMessages(CALLER, [completedWithTokens(205_000)])
    const result = await runContinueHandler(
      deps(host, {
        config: configWith({
          context_watermark: { enabled: true, warn_tokens: 200_000, hard_ceiling_tokens: 350_000 },
        }),
      }),
      caller,
      { session_id: created.value.jobID, prompt: "more" },
    )
    expect(result).toBe("continued\n[context-watermark: 205000 tokens >= 200000; checkpoint at milestone boundary]")
  })

  it("continues with no marker when the configured watermark is disabled", async () => {
    // given // when // then
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    host.seedMessages(CALLER, [completedWithTokens(205_000)])
    const result = await runContinueHandler(
      deps(host, { config: configWith({ context_watermark: { enabled: false } }) }),
      caller,
      { session_id: created.value.jobID, prompt: "more" },
    )
    expect(result).toBe("continued")
  })

  it("locks the continuation to the durable spec's agent and model chain when the config has changed", async () => {
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "durable-simple", modelChain: ["durable/model"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error

    // The live config now resolves `simple` to a different agent and model.
    const changedConfig = configWith({ simple_agent: "config-simple", simple_model: "config/model" })
    expect(resolveRoleTarget(changedConfig, "simple")).toEqual({ agentName: "config-simple", model: "config/model" })

    let captured: Parameters<DispatchLifecycle["continue"]>[0] | undefined
    const lifecycle = lifecycleOf({
      continue: async (input) => {
        captured = input
        return "continued"
      },
    })
    const result = await runContinueHandler(
      deps(host, { config: changedConfig, lifecycle }),
      caller,
      { session_id: created.value.jobID, prompt: "more" },
    )

    expect(result).toBe("continued")
    expect(captured?.agentName).toBe("durable-simple")
    expect(captured?.modelChain).toEqual(["durable/model"])
    expect(captured?.agentName).not.toBe("config-simple")
    expect(captured?.modelChain).not.toEqual(["config/model"])
  })

  it("accepts a normalized-equivalent workspace spelling (trailing separator) (Flaw 7)", async () => {
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    // Re-seed the same root with a trailing-separator directory alias.
    host.seedSession({
      id: created.value.jobID,
      parentID: CALLER,
      directory: `${FAKE_DIRECTORY}/`,
      title: `${DISPATCH_MARKER}simple`,
      time: { created: 0, updated: 0 },
    })
    const result = await runContinueHandler(deps(host), caller, { session_id: created.value.jobID, prompt: "more" })
    expect(result).toBe("continued")
  })

  it("rejects a role mismatch against the durable spec", async () => {
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    const result = await runContinueHandler(deps(host), caller, {
      session_id: created.value.jobID, prompt: "more", role: "code-engineer-junior",
    })
    expect(result).toContain("does not match the target session's dispatch role")
  })

  it("serializes concurrent continues so the second re-probes status before prompting", async () => {
    const host = createFakeSdk()
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    const targetSessionID = created.value.jobID
    const lockKey = `continue:${targetSessionID}`

    // Recording wrapper around the real keyed mutex: `secondQueued` resolves
    // only when the second `continue:<target>` lock attempt arrives, proving
    // the second continue queues on the lock instead of proceeding.
    const inner = createKeyedMutex()
    const lockKeys: string[] = []
    const secondQueued = Promise.withResolvers<void>()
    const mutex: KeyedMutex = {
      withLock: (key, fn, signal) => {
        lockKeys.push(key)
        if (lockKeys.filter((candidate) => candidate === lockKey).length === 2) {
          secondQueued.resolve()
        }
        return inner.withLock(key, fn, signal)
      },
    }

    // The first in-lock status probe is idle; the queued second probe sees busy.
    let statusReads = 0
    host.readSessionStatus = async () => {
      statusReads += 1
      return { ok: true, value: statusReads === 1 ? "idle" : "busy" }
    }

    // The first continue holds the lock and is gated inside the lifecycle.
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let continueCalls = 0
    const lifecycle = lifecycleOf({
      continue: async () => {
        continueCalls += 1
        entered.resolve()
        await release.promise
        return "first continuation"
      },
    })
    const shared = deps(host, { lifecycle, mutex })

    const first = runContinueHandler(shared, caller, { session_id: targetSessionID, prompt: "one" })
    await entered.promise
    const second = runContinueHandler(shared, caller, { session_id: targetSessionID, prompt: "two" })
    await secondQueued.promise

    // Before release: the second has queued on the per-target lock, so it has
    // neither probed status nor entered the lifecycle. This is the assertion
    // that fails if the mutex is bypassed (no lock, immediate status probe).
    expect(lockKeys.filter((key) => key === lockKey)).toHaveLength(2)
    expect(statusReads).toBe(1)
    expect(continueCalls).toBe(1)

    release.resolve()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toBe("first continuation")
    expect(secondResult).toBe("Error: target session is busy; wait for the active job first (janus_dispatch_wait)")
    expect(statusReads).toBe(2)
    expect(continueCalls).toBe(1)
  })
})

describe("recordSurfacedTurnWatermark", () => {
  const TARGET = "ses_child"

  function humanMessage(id: string): { readonly info: { readonly role: "user"; readonly id: string; readonly sessionID: string }; readonly parts: ReadonlyArray<{ readonly type: "text"; readonly text: string }> } {
    return { info: { role: "user", id, sessionID: CALLER }, parts: [{ type: "text", text: "allow it" }] }
  }

  function registerAsk(registry: PermissionAskRegistry, now = 1000): void {
    registry.onAsked(
      { requestID: "req-1", sessionID: TARGET, directory: FAKE_DIRECTORY, permission: "bash", patterns: ["ls"] },
      now,
    )
  }

  it("writes the surfaced watermark once and never overwrites it", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    registerAsk(registry)
    const envelope = JSON.stringify({ pending_asks: [{ requestID: "req-1" }] })

    await recordSurfacedTurnWatermark(host, registry, {
      text: envelope,
      callerSessionID: CALLER,
      directory: FAKE_DIRECTORY,
      now: 1000,
    })
    expect(registry.getHistory("req-1")?.surfaced).toEqual({
      callerSessionID: CALLER,
      surfacedAtUserMessageID: "msg-h1",
      surfacedAt: 1000,
    })

    host.seedMessages(CALLER, [humanMessage("msg-h2")])
    await recordSurfacedTurnWatermark(host, registry, {
      text: envelope,
      callerSessionID: CALLER,
      directory: FAKE_DIRECTORY,
      now: 2000,
    })
    expect(registry.getHistory("req-1")?.surfaced).toEqual({
      callerSessionID: CALLER,
      surfacedAtUserMessageID: "msg-h1",
      surfacedAt: 1000,
    })
  })

  it("does not mark a watermark when the return carries no pending asks", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    registerAsk(registry)

    await recordSurfacedTurnWatermark(host, registry, {
      text: "plain specialist report",
      callerSessionID: CALLER,
      directory: FAKE_DIRECTORY,
      now: 1000,
    })
    await recordSurfacedTurnWatermark(host, registry, {
      text: JSON.stringify({ job_id: "ses_job", status: "pending" }),
      callerSessionID: CALLER,
      directory: FAKE_DIRECTORY,
      now: 1000,
    })

    expect(registry.getHistory("req-1")?.surfaced).toBeUndefined()
  })

  it("records the surfaced watermark on a dispatch return", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    registerAsk(registry, 0)
    const pending = JSON.stringify({
      v: 1, status: "pending", job_id: "ses_job", role: "simple",
      attempt: { index: 0, model: null }, session_id: "ses_job",
      waited_ms: 0, reason: "waiting", next: "janus_dispatch_wait",
      pending_asks: [{ requestID: "req-1" }],
    })

    const result = await runDispatchHandler(
      deps(host, { askRegistry: registry, lifecycle: lifecycleOf({ launch: async () => pending }) }),
      caller,
      { role: "simple", prompt: "hi" },
    )

    expect(result).toContain("pending_asks")
    expect(registry.getHistory("req-1")?.surfaced).toEqual({
      callerSessionID: CALLER,
      surfacedAtUserMessageID: "msg-h1",
      surfacedAt: 0,
    })
  })

  it("records the surfaced watermark on a continue return", async () => {
    const host = createFakeSdk()
    host.seedMessages(CALLER, [humanMessage("msg-h1")])
    const created = await createJob(host, {
      parentID: CALLER, directory: FAKE_DIRECTORY, role: "simple",
      agentName: "simple", modelChain: ["p/m"], prompt: "work", clock: createFakeClock(0),
    })
    if (!created.ok) throw created.error
    const registry = new PermissionAskRegistry()
    registerAsk(registry, 0)
    const pending = JSON.stringify({
      v: 1, status: "pending", job_id: created.value.jobID, role: "simple",
      attempt: { index: 0, model: null }, session_id: created.value.jobID,
      waited_ms: 0, reason: "waiting", next: "janus_dispatch_wait",
      pending_asks: [{ requestID: "req-1" }],
    })

    const result = await runContinueHandler(
      deps(host, { askRegistry: registry, lifecycle: lifecycleOf({ continue: async () => pending }) }),
      caller,
      { session_id: created.value.jobID, prompt: "more" },
    )

    expect(result).toContain("pending_asks")
    expect(registry.getHistory("req-1")?.surfaced).toEqual({
      callerSessionID: CALLER,
      surfacedAtUserMessageID: "msg-h1",
      surfacedAt: 0,
    })
  })
})

describe("runCancelHandler", () => {
  it("delegates to the cancel handler", async () => {
    const host = createFakeSdk()
    expect(await runCancelHandler(deps(host, { cancel: cancelOf("cancelled-envelope") }), caller, { job_id: "ses_job" })).toBe("cancelled-envelope")
  })
})

describe("runPermissionReplyHandler", () => {
  it("rejects a dispatched sub-session caller", async () => {
    const host = createFakeSdk({ seedPermission: true })
    const registry = new PermissionAskRegistry()
    registry.dispatchedSessionIDs.add(CALLER)
    const result = await runPermissionReplyHandler(
      { sessionPort: host, permissionPort: host.permissionPort, askRegistry: registry, clock: createFakeClock(0) },
      caller,
      { sessionID: "ses_child", requestID: "req-1", reply: "once" },
    )
    expect(result).toContain("dispatched sub-session cannot call janus_permission_reply")
  })

  it("replies through the permission port after the four gates", async () => {
    const host = createFakeSdk({
      seedPermission: true,
      sessions: [
        { id: CALLER, directory: FAKE_DIRECTORY, title: "human", time: { created: 0, updated: 0 } },
        { id: "ses_child", parentID: CALLER, directory: FAKE_DIRECTORY, title: "job", time: { created: 0, updated: 0 } },
      ],
    })
    const registry = new PermissionAskRegistry()
    const clock = createFakeClock(0)
    seedLivePermissionAsk(host, registry, { id: "req-1", sessionID: "ses_child", permission: "bash", patterns: ["ls"] }, 0)
    registry.markSurfaced("req-1", { callerSessionID: CALLER, surfacedAtUserMessageID: "msg-h1", surfacedAt: 0 })
    host.seedMessages(CALLER, [{ info: { role: "user", id: "msg-h2", sessionID: CALLER }, parts: [{ type: "text", text: "allow" }] }])
    const result = await runPermissionReplyHandler(
      { sessionPort: host, permissionPort: host.permissionPort, askRegistry: registry, clock },
      caller,
      { sessionID: "ses_child", requestID: "req-1", reply: "once" },
    )
    expect(result).toBe("Permission request req-1 on session ses_child replied: once")
  })

  it("rejects invalid reply args", async () => {
    const host = createFakeSdk()
    const result = await runPermissionReplyHandler(
      { sessionPort: host, permissionPort: host.permissionPort, askRegistry: new PermissionAskRegistry(), clock: createFakeClock(0) },
      caller,
      { sessionID: "ses_child", requestID: "", reply: "once" },
    )
    expect(result).toMatch(/^Error: invalid permission reply args/)
  })
})
