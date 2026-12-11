import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"

import { CONTEXT_WATERMARK_DEFAULTS, JanusPluginConfigSchema, MODEL_DEFAULTS, resolveRoleModelChain, type ModelRole } from "./plugin-config.ts"
import { LEAF_DISPATCH_DENY } from "./role-specs.ts"
import { createModelIdentityResolver, normalizeModelKey } from "./model-identity.ts"
import { resolveAsset } from "./asset-paths.ts"
import { resolveModelFamily, readCallerContextTokens, enforceDispatchReviewGuard, enforceContinueReviewGuard, enforcePermissionReplyGuard, evaluateContextWatermark, type PermissionReplyGuardInput, type ReviewGuardOutcome } from "./dispatch-guard.ts"
import type { ReviewAdvisory } from "./review-advisory.ts"
import { FAKE_DIRECTORY, FAKE_PARENT_ID, createFakeClock, createFakeSdk, createJob, PermissionAskRegistry, type FakeHost, type FixtureAssistantMessage, type FixtureMessage, type FixturePart, type FixtureSession } from "./dispatch-test-fixtures.ts"
import { DISPATCH_MARKER, type DispatchTier } from "./dispatch-contract.ts"

describe("resolveModelFamily", () => {
  it("maps normalized model keys to their vendor families", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["opencode-go/glm-5.3", "glm"],
      ["glm/glm-5.3-flash", "glm"],
      ["opencode-go/gemini-4-argon", "gemini"],
      ["google/gemini-3.8-flash", "gemini"],
      ["opencode-go/kimi-k3.1-pro", "kimi"],
      ["moonshot/kimi-k2", "kimi"],
      ["opencode/claude-sonnet-5-5", "anthropic"],
      ["opencode-go/claude-haiku-5-5", "anthropic"],
      ["anthropic/claude-opus-5-5", "anthropic"],
      ["openai/gpt-6", "openai"],
      ["openai/o1", "openai"],
      ["openai/o3-mini", "openai"],
      ["openai/o4", "openai"],
      ["deepseek/deepseek-v4-pro", "deepseek"],
      ["opencode-go/grok-4.7", "xai"],
      ["opencode-go/qwen3.8-max", "qwen"],
      ["minimax/minimax-m2", "minimax"],
      ["mimo/mimo-7", "mimo"],
      ["vendor/hy-3", "hunyuan"],
      ["stepfun/step-3", "stepfun"],
    ]
    for (const [model, family] of cases) {
      expect(resolveModelFamily(model)).toBe(family)
    }
  })

  it("returns the normalized key itself for unmatched models so two different unknowns never merge", () => {
    expect(resolveModelFamily("meta/llama-3.3-70b")).toBe("llama3370b")
    expect(resolveModelFamily("mistral/mistral-large")).toBe("mistrallarge")
    expect(resolveModelFamily("meta/llama-3.3-70b")).not.toBe(resolveModelFamily("mistral/mistral-large"))
    // Near-neighbor prefixes stay distinct families rather than collapsing.
    expect(resolveModelFamily("minimax/minimax-m2")).toBe("minimax")
    expect(resolveModelFamily("mimo/mimo-7")).toBe("mimo")
    expect(resolveModelFamily("openai/gpt-6")).toBe("openai")
    expect(resolveModelFamily("opencode-go/grok-4.7")).toBe("xai")
  })
})

describe("single-model chain invariant", () => {
  it("locks the invariant the review guards depend on: every role resolves a one-model chain", () => {
    // The guards compare only model_chain[0] of the reviewed jobs. If
    // resolveRoleModelChain ever grows a second entry, the guards must be
    // extended to validate every chain entry before that ships.
    const config = JanusPluginConfigSchema.parse({})
    const roles = Object.keys(MODEL_DEFAULTS) as ModelRole[]
    expect(roles.length).toBeGreaterThan(0)
    for (const role of roles) {
      expect(resolveRoleModelChain(config, role)).toHaveLength(1)
      expect(resolveRoleModelChain(config, role, { tier: "fast" })).toHaveLength(1)
      expect(resolveRoleModelChain(config, role, { tier: "deep" })).toHaveLength(1)
    }
    // An explicit per-tier override still resolves a single-model chain.
    const routed = JanusPluginConfigSchema.parse({ tier_models: { fast: { "code-engineer-junior": "opencode-go/glm-5.3-flash" } } })
    expect(resolveRoleModelChain(routed, "code-engineer-junior", { tier: "fast" })).toHaveLength(1)
  })
})

describe("shipped default identity coverage", () => {
  /** The vendor family every shipped default must resolve to. */
  const SHIPPED_FAMILY: Readonly<Record<string, string>> = {
    "opencode-go/glm-5.3-flash": "glm",
    "opencode-go/glm-5.3": "glm",
    "opencode-go/deepseek-v4.1-flash": "deepseek",
    "opencode-go/gemini-4-argon": "gemini",
    "opencode/claude-sonnet-5-5": "anthropic",
    "opencode-go/claude-haiku-5-5": "anthropic",
    "opencode-go/grok-4.7": "xai",
    "opencode-go/kimi-k3.1-pro": "kimi",
  }
  const SHIPPED_MODELS = [...new Set(Object.values(MODEL_DEFAULTS))]

  it("resolves every shipped MODEL_DEFAULTS id to a shipped prompt block and its vendor family", () => {
    for (const [role, model] of Object.entries(MODEL_DEFAULTS)) {
      const key = normalizeModelKey(model)
      if (!existsSync(resolveAsset(`model-prompts/${key}.md`))) {
        throw new Error(`${role}: ${model} normalizes to "${key}", which has no shipped model-prompts block`)
      }
      expect(resolveModelFamily(model)).toBe(SHIPPED_FAMILY[model] ?? "<family-entry-missing>")
    }
  })

  it("keeps the prompt key provider-independent for every shipped default", () => {
    for (const model of SHIPPED_MODELS) {
      const bare = model.slice(model.indexOf("/") + 1)
      expect(normalizeModelKey(model)).toBe(normalizeModelKey(`any-gateway/${bare}`))
    }
  })

  it("keeps model_aliases decoupled from the vendor family for every shipped default", () => {
    // Borrowing the GLM prompt block moves promptKey only; family follows the
    // vendor table on the raw id and never reclassifies.
    const resolver = createModelIdentityResolver({
      userAliases: { llama370b: "glm53" },
      adapterFamilyMap: {
        glm: "glm",
        gemini: "gemini",
        kimi: "kimi",
        claude: "anthropic",
        deepseek: "deepseek",
        grok: "xai",
      },
    })
    const llama = resolver.resolve("ollama/llama-3-70b")
    expect(llama.promptKey).toBe("glm53")
    expect(llama.family).toBe(resolveModelFamily("ollama/llama-3-70b"))
    expect(llama.family).not.toBe(resolveModelFamily("opencode-go/glm-5.3"))
    for (const model of SHIPPED_MODELS) {
      const identity = resolver.resolve(model)
      expect(identity.promptKey).toBe(normalizeModelKey(model))
      expect(identity.family).toBe(resolveModelFamily(model))
    }
  })
})

const CALLER_SESSION = "ses_caller"
const CALLER_DIRECTORY = "/tmp/project"

function assistantWithTokens(tokens: unknown, overrides: Partial<FixtureAssistantMessage> = {}): FixtureMessage {
  return {
    info: {
      id: "msg-assistant",
      sessionID: CALLER_SESSION,
      role: "assistant",
      time: { created: 1, completed: 2 },
      parentID: "msg-user",
      modelID: "m",
      providerID: "p",
      finish: "stop",
      ...overrides,
      ...(tokens === undefined ? {} : { tokens }),
    } as FixtureAssistantMessage,
    parts: [],
  }
}

function userMessage(): FixtureMessage {
  return {
    info: { role: "user", id: "msg-user", sessionID: CALLER_SESSION },
    parts: [{ type: "text", text: "dispatch please" }],
  }
}

function messagesCall(fake: FakeHost): { input: { path: { id: string }; query: { directory?: string; limit?: number } } } {
  const call = fake.calls.find((c) => (c as { method: string }).method === "messages")
  if (call === undefined) throw new Error("expected a messages call")
  return call as { input: { path: { id: string }; query: { directory?: string; limit?: number } } }
}

describe("evaluateContextWatermark", () => {
  const defaults = CONTEXT_WATERMARK_DEFAULTS

  it("is ok below the warn threshold, at an undefined token count, or when disabled", () => {
    expect(evaluateContextWatermark(undefined, "code-engineer-junior", defaults)).toBe("ok")
    expect(evaluateContextWatermark(249_999, "code-engineer-junior", defaults)).toBe("ok")
    expect(evaluateContextWatermark(0, "tech-lead", defaults)).toBe("ok")
    expect(evaluateContextWatermark(400_000, "code-engineer-junior", { ...defaults, enabled: false })).toBe("ok")
    expect(evaluateContextWatermark(undefined, "code-engineer-junior", { ...defaults, enabled: false })).toBe("ok")
  })

  it("warns at the boundary for a non-blocked role and blocks only the code-engineer at the hard ceiling", () => {
    expect(evaluateContextWatermark(250_000, "code-engineer-junior", defaults)).toBe("warn")
    expect(evaluateContextWatermark(349_999, "code-engineer-junior", defaults)).toBe("warn")
    expect(evaluateContextWatermark(250_000, "tech-lead", defaults)).toBe("warn")
    expect(evaluateContextWatermark(350_000, "tech-lead", defaults)).toBe("warn")
    expect(evaluateContextWatermark(400_000, "tech-lead", defaults)).toBe("warn")
    expect(evaluateContextWatermark(350_000, "code-engineer-junior", defaults)).toBe("block")
    expect(evaluateContextWatermark(400_000, "code-engineer-junior", defaults)).toBe("block")
  })

  it("honors custom thresholds", () => {
    const custom = { enabled: true, warn_tokens: 100, hard_ceiling_tokens: 200 }
    expect(evaluateContextWatermark(99, "code-engineer-junior", custom)).toBe("ok")
    expect(evaluateContextWatermark(100, "code-engineer-junior", custom)).toBe("warn")
    expect(evaluateContextWatermark(199, "code-engineer-junior", custom)).toBe("warn")
    expect(evaluateContextWatermark(200, "code-engineer-junior", custom)).toBe("block")
    expect(evaluateContextWatermark(250, "tech-lead", custom)).toBe("warn")
  })
})

describe("readCallerContextTokens", () => {
  it("returns the newest completed non-zero assistant usage, scanning backward", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      assistantWithTokens({ input: 100 }),
      userMessage(),
      assistantWithTokens({ input: 200 }),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBe(200)
  })

  it("skips uncompleted messages and falls back to the previous completed one", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      assistantWithTokens({ input: 100 }),
      assistantWithTokens({ input: 999 }, { time: { created: 1 } }),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBe(100)
  })

  it("sums input, output, reasoning and cache when total is missing", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      assistantWithTokens({ input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } }),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBe(137)
  })

  it("uses the neutral five-field accounting (a legacy total field is not part of HostTokenUsage)", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      assistantWithTokens({ input: 1_000, output: 5, total: 42 }),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBe(1005)
  })

  it("treats a message with no usage fields as tokenless and keeps searching", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      assistantWithTokens({ input: 50 }),
      assistantWithTokens(undefined),
      userMessage(),
      assistantWithTokens({}),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBe(50)
  })

  it("treats a zero-usage message as tokenless and keeps searching", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      assistantWithTokens({ input: 100 }),
      assistantWithTokens({ input: 0 }),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBe(100)
  })

  it("returns undefined when no completed assistant message carries usage", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [
      userMessage(),
      assistantWithTokens(undefined),
      assistantWithTokens({ input: 5 }, { time: { created: 1 } }),
    ])

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBeUndefined()
  })

  it("delegates to the port with the caller session and directory", async () => {
    const fake = createFakeSdk()
    fake.seedMessages(CALLER_SESSION, [assistantWithTokens({ input: 100 })])

    await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    const call = messagesCall(fake)
    expect(call.input.path.id).toBe(CALLER_SESSION)
    expect(call.input.query.directory).toBe(CALLER_DIRECTORY)
  })

  it("returns undefined silently when the messages read errors", async () => {
    const fake = createFakeSdk()
    fake.session.messages = async () => ({ error: { name: "APIError", data: { statusCode: 500 } } })

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBeUndefined()
  })

  it("returns undefined silently when the messages data is missing", async () => {
    const fake = createFakeSdk()
    fake.session.messages = async () => ({ data: undefined })

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBeUndefined()
  })

  it("returns undefined silently when the SDK call throws", async () => {
    const fake = createFakeSdk()
    fake.session.messages = async () => {
      throw new Error("transport exploded")
    }

    const tokens = await readCallerContextTokens(fake, CALLER_SESSION, CALLER_DIRECTORY)

    expect(tokens).toBeUndefined()
  })
})

describe("review-seat seniority floor", () => {
  const guardConfig = JanusPluginConfigSchema.parse({})
  const reviewerModel = "opencode-go/kimi-k3.1-pro"

  async function seedCodeEngineerJob(fake: FakeHost, seat: "junior" | "senior", tier?: DispatchTier): Promise<string> {
    const role = seat === "junior" ? "code-engineer-junior" : "code-engineer-senior"
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role,
      agentName: role,
      modelChain: [seat === "junior" ? "opencode-go/glm-5.3-flash" : "opencode-go/deepseek-v4.1-flash"],
      prompt: "work",
      clock: createFakeClock(),
      ...(tier !== undefined ? { tier } : {}),
    })
    if (!created.ok) throw created.error
    return created.value.jobID
  }

  async function dispatchGuard(
    fake: FakeHost,
    overrides: Partial<Parameters<typeof enforceDispatchReviewGuard>[1]>,
  ) {
    return enforceDispatchReviewGuard(fake.journal, {
      role: "code-reviewer-senior",
      protocol: undefined,
      stage: undefined,
      reviewsJobIDs: undefined,
      reviewerModel,
      config: guardConfig,
      directory: FAKE_DIRECTORY,
      ...overrides,
    })
  }

  async function continueGuard(
    fake: FakeHost,
    overrides: Partial<Parameters<typeof enforceContinueReviewGuard>[1]>,
  ) {
    return enforceContinueReviewGuard(fake.journal, {
      targetRole: "code-reviewer-senior",
      targetProtocol: undefined,
      targetModel: reviewerModel,
      reviewsJobIDs: undefined,
      config: guardConfig,
      directory: FAKE_DIRECTORY,
      ...overrides,
    })
  }

  it("rejects a junior reviewer against a senior code-engineer job regardless of tier", async () => {
    for (const tier of ["standard", "deep", undefined] as const) {
      const fake = createFakeSdk()
      const jobID = await seedCodeEngineerJob(fake, "senior", tier)
      const outcome = await dispatchGuard(fake, {
        role: "code-reviewer-junior",
        reviewerModel: "opencode-go/claude-haiku-5-5",
        reviewsJobIDs: [jobID],
      })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.message).toContain("seniority floor")
        expect(outcome.message).toContain(jobID)
        expect(outcome.message).toContain("code-reviewer-senior")
      }
    }
  })

  it("passes a junior reviewer against a junior code-engineer job", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "junior", "fast")
    expect(
      await dispatchGuard(fake, { role: "code-reviewer-junior", reviewerModel: "opencode-go/claude-haiku-5-5", reviewsJobIDs: [jobID] }),
    ).toEqual({ ok: true })
  })

  it("passes a senior reviewer against a senior code-engineer job", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior", "standard")
    expect(await dispatchGuard(fake, { reviewsJobIDs: [jobID] })).toEqual({ ok: true })
  })

  it("rejects mixed ids when any listed job is a senior seat, regardless of order", async () => {
    for (const order of ["junior-first", "senior-first"] as const) {
      const fake = createFakeSdk()
      const juniorJob = await seedCodeEngineerJob(fake, "junior")
      const seniorJob = await seedCodeEngineerJob(fake, "senior")
      const ids = order === "junior-first" ? [juniorJob, seniorJob] : [seniorJob, juniorJob]

      const outcome = await dispatchGuard(fake, {
        role: "code-reviewer-junior",
        reviewerModel: "opencode-go/claude-haiku-5-5",
        reviewsJobIDs: ids,
      })

      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.message).toContain("seniority floor")
    }
  })

  it("keeps solution-reviewer single-seat senior: no floor, cross-family only", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior", "standard")
    const differentFamily = await dispatchGuard(fake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "final",
      reviewsJobIDs: [jobID],
      reviewerModel: "opencode/claude-sonnet-5-5",
    })
    expect(differentFamily).toEqual({ ok: true })

    const sameFamily = await dispatchGuard(fake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "final",
      reviewsJobIDs: [jobID],
      reviewerModel: "opencode-go/deepseek-v4.1-flash",
    })
    expect(sameFamily.ok).toBe(true)
    if (sameFamily.ok) {
      expect(sameFamily.advisories?.map((advisory) => advisory.key)).toEqual([
        "solution-reviewer|deepseekv41flash|code-engineer-senior|deepseekv41flash",
      ])
      expect(sameFamily.advisories?.[0]?.message).toContain(jobID)
    }
  })

  it("leaves stage plan and design_premortem solution-reviewer dispatches ungated by the floor", async () => {
    const planFake = createFakeSdk()
    const plan = await dispatchGuard(planFake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "plan",
      reviewerModel: "opencode/claude-sonnet-5-5",
    })
    expect(plan).toEqual({ ok: true })

    const premortemFake = createFakeSdk()
    const premortem = await dispatchGuard(premortemFake, {
      role: "solution-reviewer",
      protocol: "design_premortem",
      reviewerModel: "opencode/claude-sonnet-5-5",
    })
    expect(premortem).toEqual({ ok: true })
  })

  it("rejects a junior continuation against a senior code-engineer job and points at a fresh dispatch", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior", "standard")

    const outcome = await continueGuard(fake, {
      targetRole: "code-reviewer-junior",
      targetModel: "opencode-go/claude-haiku-5-5",
      reviewsJobIDs: [jobID],
    })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.message).toContain("seniority floor")
      expect(outcome.message).toContain("start a fresh review dispatch")
    }
  })

  it("passes a senior continuation against a senior code-engineer job", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior", "standard")
    expect(await continueGuard(fake, { reviewsJobIDs: [jobID] })).toEqual({ ok: true })
  })
})

describe("author-reviewer guard", () => {
  const guardConfig = JanusPluginConfigSchema.parse({})
  const reviewerModel = "opencode-go/kimi-k3.1-pro"

  async function seedJob(
    fake: FakeHost,
    role: "author-writer-junior" | "author-writer-senior" | "code-engineer-junior" | "code-engineer-senior",
    model: string,
    tier?: DispatchTier,
  ): Promise<string> {
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role,
      agentName: role,
      modelChain: [model],
      prompt: "work",
      clock: createFakeClock(),
      ...(tier !== undefined ? { tier } : {}),
    })
    if (!created.ok) throw created.error
    return created.value.jobID
  }

  function writerJob(fake: FakeHost, seat: "junior" | "senior" = "senior", tier?: DispatchTier): Promise<string> {
    return seat === "junior"
      ? seedJob(fake, "author-writer-junior", "opencode-go/claude-haiku-5-5", tier)
      : seedJob(fake, "author-writer-senior", "opencode/claude-sonnet-5-5", tier)
  }

  function dispatchGuard(fake: FakeHost, overrides: Partial<Parameters<typeof enforceDispatchReviewGuard>[1]>) {
    return enforceDispatchReviewGuard(fake.journal, {
      role: "author-reviewer-senior",
      protocol: undefined,
      stage: "final",
      reviewsJobIDs: undefined,
      reviewerModel,
      config: guardConfig,
      directory: FAKE_DIRECTORY,
      ...overrides,
    })
  }

  function continueGuard(fake: FakeHost, overrides: Partial<Parameters<typeof enforceContinueReviewGuard>[1]>) {
    return enforceContinueReviewGuard(fake.journal, {
      targetRole: "author-reviewer-senior",
      targetProtocol: undefined,
      targetModel: reviewerModel,
      targetStage: "final",
      reviewsJobIDs: undefined,
      config: guardConfig,
      directory: FAKE_DIRECTORY,
      ...overrides,
    })
  }

  it("requires one of the four documentation stages", async () => {
    const fake = createFakeSdk()
    const jobID = await writerJob(fake)
    for (const stage of [undefined, "plan"] as const) {
      const outcome = await dispatchGuard(fake, { stage, reviewsJobIDs: [jobID] })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.message).toContain("author-reviewer requires stage")
    }
    for (const stage of ["outline", "unit", "reader", "final"] as const) {
      expect(await dispatchGuard(fake, { stage, reviewsJobIDs: [jobID] })).toEqual({ ok: true })
    }
  })

  it("requires reviews_job_ids that name author-writer root jobs", async () => {
    const fake = createFakeSdk()
    const missing = await dispatchGuard(fake, {})
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.message).toContain("author-reviewer requires reviews_job_ids")

    const codeEngineerJob = await seedJob(fake, "code-engineer-senior", "opencode-go/deepseek-v4.1-flash")
    const wrongRole = await dispatchGuard(fake, { reviewsJobIDs: [codeEngineerJob] })
    expect(wrongRole.ok).toBe(false)
    if (!wrongRole.ok) expect(wrongRole.message).toContain("author-writer unit jobs")
  })

  it("admits a reviewer in the same model family as the writer and keeps the seat config keys in the reminder", async () => {
    const fake = createFakeSdk()
    const jobID = await writerJob(fake)
    const outcome = await dispatchGuard(fake, { reviewsJobIDs: [jobID], reviewerModel: "opencode-go/claude-haiku-5-5" })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.advisories?.map((advisory) => advisory.key)).toEqual([
        "author-reviewer-senior|claudehaiku55|author-writer-senior|claudesonnet55",
      ])
      const message = outcome.advisories?.[0]?.message ?? ""
      expect(message).toContain("same model or model family")
      expect(message).toContain("author_reviewer_junior_model / author_reviewer_senior_model or tier_models")
      expect(message).toContain("author_writer_junior_model / author_writer_senior_model or tier_models")
    }
  })

  it("rejects a junior reviewer against a senior writer job except at the reader stage", async () => {
    const fake = createFakeSdk()
    const jobID = await writerJob(fake, "senior", "standard")
    for (const stage of ["outline", "unit", "final"] as const) {
      const outcome = await dispatchGuard(fake, {
        stage,
        role: "author-reviewer-junior",
        reviewerModel: "opencode-go/deepseek-v4.1-flash",
        reviewsJobIDs: [jobID],
      })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.message).toContain("seniority floor")
    }
    expect(
      await dispatchGuard(fake, {
        stage: "reader",
        role: "author-reviewer-junior",
        reviewerModel: "opencode-go/deepseek-v4.1-flash",
        reviewsJobIDs: [jobID],
      }),
    ).toEqual({ ok: true })

    const juniorWriter = await writerJob(fake, "junior", "fast")
    expect(
      await dispatchGuard(fake, {
        stage: "unit",
        role: "author-reviewer-junior",
        reviewerModel: "opencode-go/deepseek-v4.1-flash",
        reviewsJobIDs: [juniorWriter],
      }),
    ).toEqual({ ok: true })
  })

  it("rejects a protocol on an author-reviewer dispatch", async () => {
    const fake = createFakeSdk()
    const jobID = await writerJob(fake)
    const outcome = await dispatchGuard(fake, { protocol: "counter_evidence", reviewsJobIDs: [jobID] })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("takes no protocol")
  })

  it("rejects a documentation stage on a solution-reviewer dispatch", async () => {
    const fake = createFakeSdk()
    const outcome = await dispatchGuard(fake, { role: "solution-reviewer", protocol: "code_plan_review", stage: "unit" })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("solution-reviewer stage must be one of: plan, final")
  })

  it("re-checks a continuation against the listed writer jobs with the pinned stage and seat", async () => {
    const fake = createFakeSdk()
    const jobID = await writerJob(fake, "senior", "standard")
    const missing = await continueGuard(fake, {})
    expect(missing.ok).toBe(false)
    expect(await continueGuard(fake, { reviewsJobIDs: [jobID] })).toEqual({ ok: true })
    const undercut = await continueGuard(fake, {
      targetRole: "author-reviewer-junior",
      targetModel: "opencode-go/deepseek-v4.1-flash",
      reviewsJobIDs: [jobID],
    })
    expect(undercut.ok).toBe(false)
    if (!undercut.ok) expect(undercut.message).toContain("cannot change the session's seat")
    expect(
      await continueGuard(fake, {
        targetRole: "author-reviewer-junior",
        targetModel: "opencode-go/deepseek-v4.1-flash",
        reviewsJobIDs: [jobID],
        targetStage: "reader",
      }),
    ).toEqual({ ok: true })
    const noStage = await continueGuard(fake, { reviewsJobIDs: [jobID], targetStage: undefined })
    expect(noStage.ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// janus_permission_reply guard (Gates 1–4)
// ---------------------------------------------------------------------------

const TARGET_SESSION = "ses_target"

function makeSession(id: string, parentID: string | undefined, title: string, directory = CALLER_DIRECTORY): FixtureSession {
  return { id, ...(parentID !== undefined ? { parentID } : {}), directory, title, time: { created: 0, updated: 0 } }
}

function humanMessage(id: string, sessionID = CALLER_SESSION, text = "please allow"): FixtureMessage {
  return { info: { role: "user", id, sessionID }, parts: [{ type: "text", text }] }
}

interface GuardOpts {
  readonly caller?: string
  readonly target?: string
  readonly requestID?: string
  readonly now?: number
  readonly reply?: "once" | "always" | "reject"
}

function guardInput(fake: FakeHost, registry: PermissionAskRegistry, opts: GuardOpts = {}): PermissionReplyGuardInput {
  fake.pluginInjectedMessageIDs = registry.pluginInjectedMessageIDs
  return {
    sessionID: opts.caller ?? CALLER_SESSION,
    directory: FAKE_DIRECTORY,
    args: { sessionID: opts.target ?? TARGET_SESSION, requestID: opts.requestID ?? "req-1", reply: opts.reply ?? "once" },
    askRegistry: registry,
    permissionPort: fake.permissionPort,
    now: opts.now ?? 0,
  }
}

function replyCalls(fake: FakeHost): number {
  return (fake.permission?.calls ?? []).filter((call) => call.method === "reply").length
}

function totalPermissionCalls(fake: FakeHost): number {
  // The fake shares one call array across session and permission surfaces;
  // count only the permission surface methods.
  return (fake.permission?.calls ?? []).filter(
    (call) => call.method === "list" || call.method === "listForSession" || call.method === "reply",
  ).length
}

function happyFake(callerMessages: ReadonlyArray<FixtureMessage> = []): FakeHost {
  return createFakeSdk({
    seedPermission: true,
    sessions: [makeSession(CALLER_SESSION, undefined, "human"), makeSession(TARGET_SESSION, CALLER_SESSION, "job")],
    messages: { [CALLER_SESSION]: [...callerMessages] },
  })
}

function seedSurfaced(
  fake: FakeHost,
  registry: PermissionAskRegistry,
  watermark: string | undefined,
  now = 0,
  surfacedTo = CALLER_SESSION,
): void {
  const ask = { id: "req-1", sessionID: TARGET_SESSION, permission: "bash", patterns: ["ls"] }
  fake.permission!.seedAsks([ask])
  registry.onAsked(
    { requestID: "req-1", sessionID: TARGET_SESSION, directory: FAKE_DIRECTORY, permission: "bash", patterns: ["ls"] },
    now,
  )
  registry.markSurfaced("req-1", { callerSessionID: surfacedTo, surfacedAtUserMessageID: watermark, surfacedAt: now })
}

describe("janus_permission_reply three-way resolution", () => {
  it("rejects a valid descendant args whose requestID belongs to a foreign session", async () => {
    const fake = createFakeSdk({
      seedPermission: true,
      sessions: [makeSession(CALLER_SESSION, undefined, "human"), makeSession(TARGET_SESSION, CALLER_SESSION, "job")],
    })
    fake.permission!.seedAsks([{ id: "req-1", sessionID: "ses_foreign", permission: "bash", patterns: ["ls"] }])
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.message).toBe("Error: permission request req-1 belongs to session ses_foreign, not ses_target")
    }
  })

  it("keeps another session's older ask when the reply-guard pull is session-scoped", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    fake.permission!.setListResult({ error: "down" })
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, undefined, 1000)
    registry.onAsked(
      { requestID: "req-b", sessionID: "ses_other", directory: FAKE_DIRECTORY, permission: "bash", patterns: ["x"] },
      1500,
    )

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry, { now: 2000 }))

    expect(outcome).toEqual({ ok: true, action: "reply" })
    expect(registry.getActive(FAKE_DIRECTORY).map((entry) => entry.requestID)).toContain("req-b")
  })

  it("returns already-resolved with zero reply calls only on a successful pull", async () => {
    const fake = happyFake()
    fake.permission!.seedAsks([])
    const registry = new PermissionAskRegistry()
    registry.onAsked(
      { requestID: "req-1", sessionID: TARGET_SESSION, directory: FAKE_DIRECTORY, permission: "bash", patterns: ["ls"] },
      1000,
    )

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry, { now: 2000 }))

    expect(outcome).toEqual({
      ok: true,
      action: "already-resolved",
      message: "Permission request req-1 on session ses_target was already resolved (no longer pending).",
    })
    expect(replyCalls(fake)).toBe(0)
  })

  it("fails closed on a dual pull outage and never claims already-resolved, pinning the grace boundary on both sides", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    fake.permission!.setListResult({ error: "down" })
    fake.permission!.setListForSessionResult({ error: "down" })
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, undefined, 1000)

    // now - lastSeenAt === 60_000 → proceed on the registry record (all later gates pass)
    const within = await enforcePermissionReplyGuard(fake, guardInput(fake, registry, { now: 61_000 }))
    expect(within).toEqual({ ok: true, action: "reply" })

    // now - lastSeenAt === 60_001 → fail closed, never "already resolved"
    const beyond = await enforcePermissionReplyGuard(fake, guardInput(fake, registry, { now: 61_001 }))
    expect(beyond.ok).toBe(false)
    if (!beyond.ok) {
      expect(beyond.message).toContain("could not verify permission request")
      expect(beyond.message).not.toContain("already resolved")
    }
    expect(replyCalls(fake)).toBe(0)
  })

  it("fails closed on an outage when the registry record was already replied", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    fake.permission!.setListResult({ error: "down" })
    fake.permission!.setListForSessionResult({ error: "down" })
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, undefined, 1000)
    registry.onReplied("req-1", 1050)

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry, { now: 61_000 }))

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("could not verify permission request")
  })
})

describe("janus_permission_reply watermark gate", () => {
  it("permits the reply only after a newer real human message", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, "msg-h1")

    const blocked = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.message).toContain("no new human message")

    fake.seedMessages(CALLER_SESSION, [humanMessage("msg-h2")])
    expect(await enforcePermissionReplyGuard(fake, guardInput(fake, registry))).toEqual({
      ok: true,
      action: "reply",
    })
  })

  it("does not advance past injected, compaction, subtask, or plugin-injected messages", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, "msg-h1")
    registry.pluginInjectedMessageIDs.add("msg-injected")
    fake.seedMessages(CALLER_SESSION, [
      { info: { role: "user", id: "msg-injected", sessionID: CALLER_SESSION }, parts: [{ type: "text", text: "x" }] },
      { info: { role: "user", id: "msg-synth", sessionID: CALLER_SESSION }, parts: [{ type: "text", text: "x", injected: true }] },
      { info: { role: "user", id: "msg-comp", sessionID: CALLER_SESSION }, parts: [{ type: "compaction" } as unknown as FixturePart] },
      { info: { role: "user", id: "msg-sub", sessionID: CALLER_SESSION }, parts: [{ type: "subtask" } as unknown as FixturePart] },
    ])

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("no new human message")
  })

  it("advances on a human message with an injected @file part plus real text", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, "msg-h1")
    fake.seedMessages(CALLER_SESSION, [
      {
        info: { role: "user", id: "msg-h2", sessionID: CALLER_SESSION },
        parts: [{ type: "text", text: "@file src/x.ts", injected: true }, { type: "text", text: "allow it" }],
      },
    ])

    expect(await enforcePermissionReplyGuard(fake, guardInput(fake, registry))).toEqual({
      ok: true,
      action: "reply",
    })
  })

  it("fails closed when the request was never surfaced to this caller", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    const ask = { id: "req-1", sessionID: TARGET_SESSION, permission: "bash", patterns: ["ls"] }
    fake.permission!.seedAsks([ask])
    registry.onAsked(
      { requestID: "req-1", sessionID: TARGET_SESSION, directory: FAKE_DIRECTORY, permission: "bash", patterns: ["ls"] },
      0,
    )

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("was not surfaced to this caller")
  })

  it("fails closed when the request was surfaced to a different caller", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, "msg-h1", 0, "ses_other_caller")

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("was not surfaced to this caller")
  })

  it("fails closed when the caller conversation cannot be read", async () => {
    const fake = happyFake([humanMessage("msg-h1")])
    const registry = new PermissionAskRegistry()
    seedSurfaced(fake, registry, undefined)
    fake.session.messages = async () => ({ error: "boom" })

    const outcome = await enforcePermissionReplyGuard(fake, {
      sessionID: CALLER_SESSION,
      directory: FAKE_DIRECTORY,
      args: { sessionID: TARGET_SESSION, requestID: "req-1", reply: "once" },
      askRegistry: registry,
      permissionPort: fake.permissionPort,
      now: 0,
    })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("failed to read the caller conversation")
  })
})

describe("janus_permission_reply Gate 3 lineage", () => {
  it("fails closed past MAX_LINEAGE_DEPTH", async () => {
    const sessions = [makeSession(CALLER_SESSION, undefined, "human")]
    let parent = CALLER_SESSION
    for (let i = 1; i <= 10; i++) {
      const id = `ses_hop${i}`
      sessions.push(makeSession(id, parent, "hop"))
      parent = id
    }
    sessions.push(makeSession(TARGET_SESSION, parent, "target"))
    const fake = createFakeSdk({ seedPermission: true, sessions })
    fake.permission!.seedAsks([{ id: "req-1", sessionID: TARGET_SESSION, permission: "bash", patterns: ["ls"] }])
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("lineage exceeds 10 hops")
  })

  it("rejects a cross-workspace ancestor", async () => {
    const fake = createFakeSdk({
      seedPermission: true,
      sessions: [
        makeSession(CALLER_SESSION, undefined, "human"),
        makeSession("ses_foreign", undefined, "foreign", "/tmp/other-workspace"),
        makeSession(TARGET_SESSION, "ses_foreign", "job"),
      ],
    })
    fake.permission!.seedAsks([{ id: "req-1", sessionID: TARGET_SESSION, permission: "bash", patterns: ["ls"] }])
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("outside the caller workspace")
  })

  it("fails closed when a lineage hop cannot be read", async () => {
    const fake = createFakeSdk({
      seedPermission: true,
      sessions: [makeSession(CALLER_SESSION, undefined, "human"), makeSession(TARGET_SESSION, "ses_bad", "job")],
    })
    fake.permission!.seedAsks([{ id: "req-1", sessionID: TARGET_SESSION, permission: "bash", patterns: ["ls"] }])
    const baseGetSession = fake.getSession.bind(fake)
    fake.getSession = async (input) => {
      if (input.sessionID === "ses_bad") throw new Error("transport")
      return baseGetSession(input)
    }
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, {
      sessionID: CALLER_SESSION,
      directory: FAKE_DIRECTORY,
      args: { sessionID: TARGET_SESSION, requestID: "req-1", reply: "once" },
      askRegistry: registry,
      permissionPort: fake.permissionPort,
      now: 0,
    })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("could not read the session lineage")
  })
})

describe("janus_permission_reply QS2 zero reply calls", () => {
  const dispatchedMessage =
    "Error: dispatched sub-session cannot call janus_permission_reply; surface pending_asks to the top-level user-facing caller"

  it("rejects a caller in the seeded dispatched set before any permission call", async () => {
    const fake = createFakeSdk({
      seedPermission: true,
      sessions: [makeSession(CALLER_SESSION, undefined, "human"), makeSession(TARGET_SESSION, CALLER_SESSION, "job")],
    })
    const registry = new PermissionAskRegistry()
    registry.dispatchedSessionIDs.add(CALLER_SESSION)

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome).toEqual({ ok: false, message: dispatchedMessage })
    expect(totalPermissionCalls(fake)).toBe(0)
  })

  it("rejects a DISPATCH_MARKER caller title before any permission call", async () => {
    const marker = makeSession(CALLER_SESSION, undefined, `${DISPATCH_MARKER}code-engineer`)
    const fake = createFakeSdk({ seedPermission: true, sessions: [marker, makeSession(TARGET_SESSION, CALLER_SESSION, "job")] })
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome).toEqual({ ok: false, message: dispatchedMessage })
    expect(totalPermissionCalls(fake)).toBe(0)
  })

  it("rejects a caller with a defined parentID before any permission call", async () => {
    const fake = createFakeSdk({
      seedPermission: true,
      sessions: [
        makeSession("ses_grand", undefined, "human"),
        makeSession(CALLER_SESSION, "ses_grand", "sub"),
        makeSession(TARGET_SESSION, CALLER_SESSION, "job"),
      ],
    })
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome).toEqual({ ok: false, message: dispatchedMessage })
    expect(totalPermissionCalls(fake)).toBe(0)
  })

  it("rejects a lineage mismatch with zero reply calls", async () => {
    const fake = createFakeSdk({
      seedPermission: true,
      sessions: [
        makeSession(CALLER_SESSION, undefined, "human"),
        makeSession("ses_other_parent", undefined, "other"),
        makeSession(TARGET_SESSION, "ses_other_parent", "job"),
      ],
    })
    fake.permission!.seedAsks([{ id: "req-1", sessionID: TARGET_SESSION, permission: "bash", patterns: ["ls"] }])
    const registry = new PermissionAskRegistry()

    const outcome = await enforcePermissionReplyGuard(fake, guardInput(fake, registry))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("is not a descendant of the caller session")
    expect(replyCalls(fake)).toBe(0)
  })

  it("pins the seventh leaf-deny key that keeps a dispatched leaf from ever reaching the guard", () => {
    expect(LEAF_DISPATCH_DENY.janus_permission_reply).toBe("deny")
  })
})

describe("review-guard hardening options (native-host strict mode)", () => {
  const guardConfig = JanusPluginConfigSchema.parse({})
  const reviewerModel = "opencode-go/kimi-k3.1-pro"

  async function dispatchGuard(
    fake: FakeHost,
    overrides: Partial<Parameters<typeof enforceDispatchReviewGuard>[1]>,
    options: Parameters<typeof enforceDispatchReviewGuard>[2] = {},
  ) {
    return enforceDispatchReviewGuard(
      fake.journal,
      {
        role: "code-reviewer-senior",
        protocol: undefined,
        stage: undefined,
        reviewsJobIDs: undefined,
        reviewerModel,
        config: guardConfig,
        directory: FAKE_DIRECTORY,
        ...overrides,
      },
      options,
    )
  }

  async function seedCodeEngineerJob(fake: FakeHost, seat: "junior" | "senior"): Promise<string> {
    const role = seat === "junior" ? "code-engineer-junior" : "code-engineer-senior"
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role,
      agentName: role,
      modelChain: [seat === "junior" ? "opencode-go/glm-5.3-flash" : "opencode-go/deepseek-v4.1-flash"],
      prompt: "work",
      clock: createFakeClock(),
    })
    if (!created.ok) throw created.error
    return created.value.jobID
  }

  it("fails closed when requireExplicitAuthorModel is set without a referenceAuthorModel", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior")
    const outcome = await dispatchGuard(
      fake,
      { reviewsJobIDs: [jobID] },
      { requireExplicitAuthorModel: true },
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("referenceAuthorModel is required")
  })

  it("fails closed on an unpinned reviewer model via the resolver", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior")
    const resolver = createModelIdentityResolver()
    const outcome = await dispatchGuard(
      fake,
      { reviewsJobIDs: [jobID], reviewerModel: "auto-smart" },
      { modelIdentityResolver: resolver, referenceAuthorModel: "opencode-go/glm-5.3", requireExplicitAuthorModel: true },
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("not pinned")
  })

  it("never blocks on an unmapped family under strict identity resolution", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior")
    const resolver = createModelIdentityResolver({
      adapterFamilyMap: { claude: "anthropic", kimi: "moonshot" },
      strictFamily: true,
    })
    const outcome = await dispatchGuard(
      fake,
      { reviewsJobIDs: [jobID], reviewerModel: "unknown/vendorless-model" },
      { modelIdentityResolver: resolver, referenceAuthorModel: "opencode-go/glm-5.3", requireExplicitAuthorModel: true },
    )
    expect(outcome.ok).toBe(true)

    const unpinned = await dispatchGuard(
      fake,
      { reviewsJobIDs: [jobID], reviewerModel: "inherit" },
      { modelIdentityResolver: resolver, referenceAuthorModel: "opencode-go/glm-5.3", requireExplicitAuthorModel: true },
    )
    expect(unpinned.ok).toBe(false)
    if (!unpinned.ok) expect(unpinned.message).toContain("not pinned")
  })

  it("uses the supplied referenceAuthorModel instead of the config default", async () => {
    const fake = createFakeSdk()
    // Default tech-lead model is a GLM model; the reviewer is a Claude model, so
    // the config fallback would pass. Supplying a Claude reference must collide.
    const conflict = await dispatchGuard(
      fake,
      {
        role: "solution-reviewer",
        protocol: "code_plan_review",
        stage: "plan",
        reviewerModel: "opencode/claude-sonnet-5-5",
      },
      { referenceAuthorModel: "opencode-go/claude-haiku-5-5", requireExplicitAuthorModel: true },
    )
    expect(conflict.ok).toBe(true)
    if (conflict.ok) {
      expect(conflict.advisories?.map((advisory) => advisory.key)).toEqual([
        "solution-reviewer|claudesonnet55|tech-lead|claudehaiku55",
      ])
    }

    const pass = await dispatchGuard(
      fake,
      {
        role: "solution-reviewer",
        protocol: "code_plan_review",
        stage: "plan",
        reviewerModel: "opencode/claude-sonnet-5-5",
      },
      { referenceAuthorModel: "opencode-go/glm-5.3", requireExplicitAuthorModel: true },
    )
    expect(pass).toEqual({ ok: true })
  })

  it("keeps OpenCode behavior unchanged when no options are supplied", async () => {
    const fake = createFakeSdk()
    const jobID = await seedCodeEngineerJob(fake, "senior")
    expect(await dispatchGuard(fake, { reviewsJobIDs: [jobID] })).toEqual({ ok: true })
  })

  it("uses adapter-specific family identities for the reference comparison (custom-map collision)", async () => {
    // A resolver maps both ids to the same vendor family even though the built-in
    // OpenCode prefix table puts them in different families. The reference side
    // must go through the resolver too, or the collision is missed.
    const resolver = createModelIdentityResolver({
      adapterFamilyMap: { sonnet: "anthropic", claude: "anthropic" },
      strictFamily: true,
    })
    const fake = createFakeSdk()
    const legacyPass = await dispatchGuard(
      fake,
      { role: "solution-reviewer", protocol: "code_plan_review", stage: "plan", reviewerModel: "sonnet-x" },
      { referenceAuthorModel: "claude-y" },
    )
    expect(legacyPass).toEqual({ ok: true })

    const conflict = await dispatchGuard(
      fake,
      { role: "solution-reviewer", protocol: "code_plan_review", stage: "plan", reviewerModel: "sonnet-x" },
      { referenceAuthorModel: "claude-y", modelIdentityResolver: resolver, requireExplicitAuthorModel: true },
    )
    expect(conflict.ok).toBe(true)
    if (conflict.ok) {
      expect(conflict.advisories?.map((advisory) => advisory.key)).toEqual([
        "solution-reviewer|sonnetx|tech-lead|claudey",
      ])
    }
  })

  it("uses adapter-specific family identities for the reviewed-job comparison (custom-map collision)", async () => {
    const resolver = createModelIdentityResolver({
      adapterFamilyMap: { sonnet: "anthropic", claude: "anthropic" },
      strictFamily: true,
    })
    const fake = createFakeSdk()
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role: "code-engineer-senior",
      agentName: "code-engineer-senior",
      modelChain: ["claude-y"],
      prompt: "work",
      clock: createFakeClock(),
    })
    if (!created.ok) throw created.error
    const jobID = created.value.jobID

    const legacyPass = await dispatchGuard(fake, {
      role: "code-reviewer-senior",
      reviewerModel: "sonnet-x",
      reviewsJobIDs: [jobID],
    })
    expect(legacyPass).toEqual({ ok: true })

    const conflict = await dispatchGuard(
      fake,
      { role: "code-reviewer-senior", reviewerModel: "sonnet-x", reviewsJobIDs: [jobID] },
      { modelIdentityResolver: resolver },
    )
    expect(conflict.ok).toBe(true)
    if (conflict.ok) {
      expect(conflict.advisories?.map((advisory) => advisory.key)).toEqual([
        "code-reviewer-senior|sonnetx|code-engineer-senior|claudey",
      ])
    }
  })

  it("does not treat a borrowed prompt alias as the same model (different family passes)", async () => {
    // userAliases makes a llama model borrow the glm53 prompt block, so promptKey
    // collides — but the raw models and vendor families differ, so a cross-family
    // review must be allowed. promptKey must not be a same-model predicate.
    const resolver = createModelIdentityResolver({
      userAliases: { llama370b: "glm53" },
      adapterFamilyMap: { llama: "llama", glm: "glm" },
      strictFamily: true,
    })
    expect(resolver("ollama/llama-3-70b").promptKey).toBe(resolver("opencode-go/glm-5.3").promptKey)
    expect(resolver("ollama/llama-3-70b").family).not.toBe(resolver("opencode-go/glm-5.3").family)

    const fake = createFakeSdk()
    const outcome = await dispatchGuard(
      fake,
      { role: "solution-reviewer", protocol: "code_plan_review", stage: "plan", reviewerModel: "ollama/llama-3-70b" },
      { referenceAuthorModel: "opencode-go/glm-5.3", modelIdentityResolver: resolver, requireExplicitAuthorModel: true },
    )
    expect(outcome).toEqual({ ok: true })
  })
})

// ---------------------------------------------------------------------------
// Review-seat model overlap advisories
//
// A reviewer that runs the same model — or the same vendor family — as the
// author it reviews is admitted with a non-blocking ReviewAdvisory instead of a
// hard denial. Every structural, integrity, seniority-floor, and isPinned check
// stays a hard failure, and a hard failure always wins over collected
// advisories.
// ---------------------------------------------------------------------------

describe("review-seat model overlap advisories", () => {
  const guardConfig = JanusPluginConfigSchema.parse({})
  const reviewerModel = "opencode-go/kimi-k3.1-pro"

  async function seedJob(
    fake: FakeHost,
    role: "code-engineer-junior" | "code-engineer-senior" | "author-writer-junior" | "author-writer-senior",
    modelChain: ReadonlyArray<string | null>,
  ): Promise<string> {
    const created = await createJob(fake, {
      parentID: FAKE_PARENT_ID,
      directory: FAKE_DIRECTORY,
      role,
      agentName: role,
      modelChain,
      prompt: "work",
      clock: createFakeClock(),
    })
    if (!created.ok) throw created.error
    return created.value.jobID
  }

  function dispatchGuard(fake: FakeHost, overrides: Partial<Parameters<typeof enforceDispatchReviewGuard>[1]>) {
    return enforceDispatchReviewGuard(fake.journal, {
      role: "code-reviewer-senior",
      protocol: undefined,
      stage: undefined,
      reviewsJobIDs: undefined,
      reviewerModel,
      config: guardConfig,
      directory: FAKE_DIRECTORY,
      ...overrides,
    })
  }

  function continueGuard(fake: FakeHost, overrides: Partial<Parameters<typeof enforceContinueReviewGuard>[1]>) {
    return enforceContinueReviewGuard(fake.journal, {
      targetRole: "code-reviewer-senior",
      targetProtocol: undefined,
      targetModel: reviewerModel,
      reviewsJobIDs: undefined,
      config: guardConfig,
      directory: FAKE_DIRECTORY,
      ...overrides,
    })
  }

  function advisoriesOf(outcome: ReviewGuardOutcome): ReadonlyArray<ReviewAdvisory> {
    if (!outcome.ok) throw new Error(`expected the guard to admit, it failed with: ${outcome.message}`)
    return outcome.advisories ?? []
  }

  function keysOf(outcome: ReviewGuardOutcome): ReadonlyArray<string> {
    return advisoriesOf(outcome).map((advisory) => advisory.key)
  }

  function combinedMessage(outcome: ReviewGuardOutcome): string {
    return advisoriesOf(outcome)
      .map((advisory) => advisory.message)
      .join("\n")
  }

  it("admits a code-reviewer dispatch that runs the reviewed job's exact model and returns one keyed advisory", async () => {
    const fake = createFakeSdk()
    const jobID = await seedJob(fake, "code-engineer-senior", ["opencode-go/glm-5.3-flash"])

    const outcome = await dispatchGuard(fake, {
      reviewsJobIDs: [jobID],
      reviewerModel: "opencode-go/glm-5.3-flash",
    })

    expect(keysOf(outcome)).toEqual(["code-reviewer-senior|glm53flash|code-engineer-senior|glm53flash"])
    const message = combinedMessage(outcome)
    expect(message).toContain("code-reviewer-senior")
    expect(message).toContain("opencode-go/glm-5.3-flash")
    expect(message).toContain(jobID)
    expect(message).toContain("non-blocking reminder")
    expect(message).toContain("human choice")
    expect(message).toContain("relay this reminder to the user")
    expect(message).toContain("code_reviewer_senior_model or tier_models")
    expect(message).toContain("code_engineer_senior_model or tier_models")
    expect(message.trim().length).toBeGreaterThan(0)
  })

  it("admits a family-level overlap on a different model and keys the advisory on both models", async () => {
    const fake = createFakeSdk()
    const jobID = await seedJob(fake, "code-engineer-senior", ["opencode-go/glm-5.3-flash"])

    const outcome = await dispatchGuard(fake, {
      reviewsJobIDs: [jobID],
      reviewerModel: "opencode-go/glm-5.3",
    })

    expect(keysOf(outcome)).toEqual(["code-reviewer-senior|glm53|code-engineer-senior|glm53flash"])
    const message = combinedMessage(outcome)
    expect(message).toContain("same model or model family")
    expect(message).toContain(jobID)
  })

  it("collects advisories across every reviewed job and dedupes repeated keys", async () => {
    const fake = createFakeSdk()
    const firstGlmFlash = await seedJob(fake, "code-engineer-junior", ["opencode-go/glm-5.3-flash"])
    const secondGlmFlash = await seedJob(fake, "code-engineer-junior", ["vendor-prefix/glm-5.3-flash"])
    const glmBase = await seedJob(fake, "code-engineer-junior", ["opencode-go/glm-5.3"])

    const outcome = await dispatchGuard(fake, {
      role: "code-reviewer-junior",
      reviewerModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: [firstGlmFlash, secondGlmFlash, glmBase],
    })

    expect(keysOf(outcome)).toEqual([
      "code-reviewer-junior|glm53flash|code-engineer-junior|glm53flash",
      "code-reviewer-junior|glm53flash|code-engineer-junior|glm53",
    ])
    expect(combinedMessage(outcome)).toContain(glmBase)
  })

  it("lets a seniority-floor violation win over an advisory collected from an earlier job", async () => {
    const fake = createFakeSdk()
    const sameFamilyJunior = await seedJob(fake, "code-engineer-junior", ["opencode-go/glm-5.3-flash"])
    const seniorJob = await seedJob(fake, "code-engineer-senior", ["opencode-go/deepseek-v4.1-flash"])

    const outcome = await dispatchGuard(fake, {
      role: "code-reviewer-junior",
      reviewerModel: "opencode-go/glm-5.3",
      reviewsJobIDs: [sameFamilyJunior, seniorJob],
    })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.message).toContain("seniority floor")
      expect(outcome.message).toContain(seniorJob)
    }
    expect(Object.keys(outcome)).toEqual(["ok", "message"])
  })

  it("lets a load failure win over an advisory collected from an earlier job", async () => {
    const fake = createFakeSdk()
    const sameFamilyJob = await seedJob(fake, "code-engineer-senior", ["opencode-go/glm-5.3-flash"])

    const outcome = await dispatchGuard(fake, {
      reviewerModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: [sameFamilyJob, "ce-missing"],
    })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("ce-missing")
    expect(Object.keys(outcome)).toEqual(["ok", "message"])
  })

  it("admits a reviewed job that pins no model with a per-job advisory keyed on the job id", async () => {
    const fake = createFakeSdk()
    const firstUnpinned = await seedJob(fake, "code-engineer-senior", [null])
    const secondUnpinned = await seedJob(fake, "code-engineer-senior", [null])

    const outcome = await dispatchGuard(fake, {
      reviewsJobIDs: [firstUnpinned, secondUnpinned],
    })

    expect(keysOf(outcome)).toEqual([
      `code-reviewer-senior|kimik31pro|code-engineer-senior|job:${firstUnpinned}`,
      `code-reviewer-senior|kimik31pro|code-engineer-senior|job:${secondUnpinned}`,
    ])
    const message = combinedMessage(outcome)
    expect(message).toContain("pins no model")
    expect(message).toContain("model_chain[0] is null")
    expect(message).toContain(firstUnpinned)
    expect(message).toContain("code_engineer_senior_model or tier_models")
  })

  it("admits an author-reviewer in the writer's model family and keeps both seat config keys in the reminder", async () => {
    const fake = createFakeSdk()
    const writerJob = await seedJob(fake, "author-writer-senior", ["opencode/claude-sonnet-5-5"])

    const outcome = await dispatchGuard(fake, {
      role: "author-reviewer-senior",
      stage: "final",
      reviewerModel: "opencode-go/claude-haiku-5-5",
      reviewsJobIDs: [writerJob],
    })

    expect(keysOf(outcome)).toEqual(["author-reviewer-senior|claudehaiku55|author-writer-senior|claudesonnet55"])
    const message = combinedMessage(outcome)
    expect(message).toContain("author_reviewer_junior_model / author_reviewer_senior_model or tier_models")
    expect(message).toContain("author_writer_junior_model / author_writer_senior_model or tier_models")
  })

  it("admits an author-reviewer continuation against an unpinned writer job with a per-job advisory", async () => {
    const fake = createFakeSdk()
    const writerJob = await seedJob(fake, "author-writer-senior", [null])

    const outcome = await continueGuard(fake, {
      targetRole: "author-reviewer-senior",
      targetStage: "final",
      reviewsJobIDs: [writerJob],
    })

    expect(keysOf(outcome)).toEqual([`author-reviewer-senior|kimik31pro|author-writer-senior|job:${writerJob}`])
    expect(combinedMessage(outcome)).toContain("pins no model")
  })

  it("admits a code-reviewer continuation on the reviewed job's model family", async () => {
    const fake = createFakeSdk()
    const jobID = await seedJob(fake, "code-engineer-senior", ["opencode-go/glm-5.3"])

    const outcome = await continueGuard(fake, {
      targetModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: [jobID],
    })

    expect(keysOf(outcome)).toEqual(["code-reviewer-senior|glm53flash|code-engineer-senior|glm53"])
    expect(combinedMessage(outcome)).toContain("start a fresh review dispatch")
  })

  it("admits a plan-contract continuation against the tech-lead model and returns the reference advisory", async () => {
    const fake = createFakeSdk()
    const jobID = await seedJob(fake, "code-engineer-senior", ["opencode-go/deepseek-v4.1-flash"])

    const outcome = await continueGuard(fake, {
      targetRole: "solution-reviewer",
      targetProtocol: "code_plan_review",
      targetModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: [jobID],
    })

    expect(keysOf(outcome)).toEqual(["solution-reviewer|glm53flash|tech-lead|glm53"])
    expect(combinedMessage(outcome)).toContain("tech_lead_model")
  })

  it('refuses to continue a solution-reviewer code_plan_review session at stage "plan"', async () => {
    const fake = createFakeSdk()
    const jobID = await seedJob(fake, "code-engineer-senior", ["opencode-go/deepseek-v4.1-flash"])
    const message = 'solution-reviewer stage "plan" reviews cannot be continued; start a fresh solution-reviewer dispatch with stage "plan"'

    for (const reviewsJobIDs of [[jobID], undefined]) {
      const outcome = await continueGuard(fake, {
        targetRole: "solution-reviewer",
        targetProtocol: "code_plan_review",
        targetStage: "plan",
        targetModel: "opencode-go/glm-5.3-flash",
        reviewsJobIDs,
      })
      expect(outcome).toEqual({ ok: false, message })
    }
  })

  it("keeps admitting a plan-contract continuation at stage final and with no recorded stage", async () => {
    const fake = createFakeSdk()
    const jobID = await seedJob(fake, "code-engineer-senior", ["opencode-go/deepseek-v4.1-flash"])

    for (const targetStage of ["final", undefined] as const) {
      const outcome = await continueGuard(fake, {
        targetRole: "solution-reviewer",
        targetProtocol: "code_plan_review",
        targetStage,
        targetModel: "opencode-go/glm-5.3-flash",
        reviewsJobIDs: [jobID],
      })
      expect(keysOf(outcome)).toEqual(["solution-reviewer|glm53flash|tech-lead|glm53"])
    }
  })

  it("merges the tech-lead reference advisory with the per-job advisories at stage final and dedupes them", async () => {
    const fake = createFakeSdk()
    const firstJob = await seedJob(fake, "code-engineer-senior", ["opencode-go/glm-5.3-flash"])
    const secondJob = await seedJob(fake, "code-engineer-senior", ["opencode-go/glm-5.3-flash"])

    const outcome = await dispatchGuard(fake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "final",
      reviewerModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: [firstJob, secondJob],
    })

    expect(keysOf(outcome)).toEqual([
      "solution-reviewer|glm53flash|tech-lead|glm53",
      "solution-reviewer|glm53flash|code-engineer-senior|glm53flash",
    ])
    const message = combinedMessage(outcome)
    expect(message).toContain("tech_lead_model")
    expect(message).toContain(firstJob)
  })

  it("lets a stage-final hard failure win over the collected tech-lead advisory", async () => {
    const fake = createFakeSdk()

    const outcome = await dispatchGuard(fake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "final",
      reviewerModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: ["ce-missing"],
    })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toContain("ce-missing")
    expect(Object.keys(outcome)).toEqual(["ok", "message"])
  })

  it("admits a stage-plan reference overlap with one advisory and still rejects the structural failures", async () => {
    const fake = createFakeSdk()
    const sameAsTechLead = await dispatchGuard(fake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "plan",
      reviewerModel: "opencode-go/glm-5.3",
    })
    expect(keysOf(sameAsTechLead)).toEqual(["solution-reviewer|glm53|tech-lead|glm53"])

    const noReviewerModel = await dispatchGuard(fake, {
      role: "solution-reviewer",
      protocol: "code_plan_review",
      stage: "plan",
      reviewerModel: undefined,
    })
    expect(noReviewerModel.ok).toBe(false)
    if (!noReviewerModel.ok) expect(noReviewerModel.message).toContain("solution-reviewer model is not pinned")
    expect(Object.keys(noReviewerModel)).toEqual(["ok", "message"])

    const noIds = await dispatchGuard(fake, {
      reviewerModel: "opencode-go/glm-5.3-flash",
      reviewsJobIDs: undefined,
    })
    expect(noIds.ok).toBe(false)
    if (!noIds.ok) expect(noIds.message).toContain("requires reviews_job_ids")
  })

  it("keeps the reviewer's-own-model, group, and isPinned checks hard against an unpinned reviewed job", async () => {
    const fake = createFakeSdk()
    const unpinnedJob = await seedJob(fake, "code-engineer-senior", [null])
    const writerJob = await seedJob(fake, "author-writer-senior", ["opencode/claude-sonnet-5-5"])

    const noReviewerModel = await dispatchGuard(fake, {
      reviewerModel: "",
      reviewsJobIDs: [unpinnedJob],
    })
    expect(noReviewerModel.ok).toBe(false)
    if (!noReviewerModel.ok) expect(noReviewerModel.message).toContain("code-reviewer-senior model is not pinned")

    const wrongGroup = await dispatchGuard(fake, {
      role: "author-reviewer-senior",
      stage: "final",
      reviewsJobIDs: [writerJob, unpinnedJob],
    })
    expect(wrongGroup.ok).toBe(false)
    if (!wrongGroup.ok) expect(wrongGroup.message).toContain("author-writer unit jobs")

    const resolver = createModelIdentityResolver()
    const unpinnedReviewer = await enforceDispatchReviewGuard(
      fake.journal,
      {
        role: "code-reviewer-senior",
        protocol: undefined,
        stage: undefined,
        reviewsJobIDs: [unpinnedJob],
        reviewerModel: "inherit",
        config: guardConfig,
        directory: FAKE_DIRECTORY,
      },
      { modelIdentityResolver: resolver },
    )
    expect(unpinnedReviewer.ok).toBe(false)
    if (!unpinnedReviewer.ok) expect(unpinnedReviewer.message).toContain("not pinned")
  })
})
