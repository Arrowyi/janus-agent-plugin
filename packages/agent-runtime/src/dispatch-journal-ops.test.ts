import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Clock, DispatchRole, JournalRecord, JournalStorePort } from "./dispatch-contract.ts"
import { DISPATCH_MARKER } from "./dispatch-contract.ts"
import { JournalStore } from "./dispatch-journal.ts"
import { createAttemptSession, createJob, loadJobModelForGuard } from "./dispatch-journal-ops.ts"
import { createFakeClock, createFakeSdk, FAKE_DIRECTORY, type FakeHost } from "./dispatch-test-fixtures.ts"

const DIRECTORY = "/tmp/reviewed-project"

function jobSpec(overrides: Partial<Extract<JournalRecord, { kind: "job-spec" }>> = {}): Extract<JournalRecord, { kind: "job-spec" }> {
  return {
    v: 1,
    kind: "job-spec",
    role: "code-engineer-senior",
    agent_name: "code-engineer-senior",
    model_chain: ["opencode-go/glm-5.3"],
    prompt: "do the work",
    parent_id: "ses_parent",
    directory: DIRECTORY,
    created_at: 1_000_000,
    ...overrides,
  }
}

describe("loadJobModelForGuard (store-backed)", () => {
  let stateHome: string
  let store: JournalStore

  beforeEach(async () => {
    stateHome = await mkdtemp(join(tmpdir(), "janus-guard-store-"))
    store = new JournalStore({ env: { XDG_STATE_HOME: stateHome } })
  })

  afterEach(async () => {
    await rm(stateHome, { recursive: true, force: true })
  })

  async function seed(jobID: string, ...records: JournalRecord[]): Promise<void> {
    for (const record of records) {
      const result = await store.append({ jobID, directory: DIRECTORY, record })
      if (!result.ok) throw new Error(result.error)
    }
  }

  it("returns the pinned model and tier of a reviewed code-engineer root", async () => {
    await seed("ses_job", jobSpec({ tier: "standard" }))
    expect(await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "code-engineer" })).toEqual({
      ok: true,
      model: "opencode-go/glm-5.3",
      role: "code-engineer-senior",
      tier: "standard",
    })
  })

  it("accepts either seat of a reviewed group", async () => {
    await seed("ses_job", jobSpec({ role: "code-engineer-junior", tier: "fast" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "code-engineer" })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.role).toBe("code-engineer-junior")
  })

  it("rejects a reviewed root of the wrong role", async () => {
    await seed("ses_job", jobSpec({ role: "author-writer-senior" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("not-reviewed-root")
  })

  it("rejects a continuation job root and points at the original root", async () => {
    await seed("ses_job", jobSpec({ role: "author-writer-senior", continued_from: "ses_original" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "author-writer" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe("not-reviewed-root")
      expect(result.message).toContain("ses_original")
    }
  })

  it("reports not-found when no spec is recorded", async () => {
    const result = await loadJobModelForGuard(store, { jobID: "ses_missing", directory: DIRECTORY, expectedGroup: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("not-found")
  })

  it("reports invalid-job on multiple specs", async () => {
    await seed("ses_job", jobSpec(), jobSpec({ created_at: 1_000_001 }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("invalid-job")
  })

  it("reports not-found when the spec records a different workspace", async () => {
    await seed("ses_job", jobSpec({ directory: "/tmp/other" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("not-found")
  })

  it("maps a store read failure to read-error", async () => {
    const failing: JournalStorePort = {
      append: async () => ({ ok: true, value: undefined }),
      read: async () => ({ ok: false, error: "boom" }),
      deleteByJobId: async () => {},
    }
    const result = await loadJobModelForGuard(failing, { jobID: "ses_job", directory: DIRECTORY, expectedGroup: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("read-error")
  })
})

describe("job-root and attempt session model binding", () => {
  interface CreateCallBody {
    readonly body: { readonly parentID?: string; readonly title?: string; readonly agent?: string; readonly model?: { readonly providerID: string; readonly modelID: string } }
  }

  function createCalls(host: FakeHost): ReadonlyArray<{ readonly input: CreateCallBody }> {
    return host.calls.filter((call) => (call as { method: string }).method === "create") as ReadonlyArray<{ readonly input: CreateCallBody }>
  }

  function launchInput(overrides: { readonly role: DispatchRole; readonly agentName: string; readonly modelChain: ReadonlyArray<string | null>; readonly bindModels?: boolean }): {
    readonly parentID: string
    readonly directory: string
    readonly role: DispatchRole
    readonly agentName: string
    readonly modelChain: ReadonlyArray<string | null>
    readonly prompt: string
    readonly clock: Clock
    readonly bindModels?: boolean
  } {
    return {
      parentID: "ses_parent",
      directory: FAKE_DIRECTORY,
      role: overrides.role,
      agentName: overrides.agentName,
      modelChain: overrides.modelChain,
      prompt: "do the work",
      clock: createFakeClock(0),
      ...(overrides.bindModels === true ? { bindModels: true } : {}),
    }
  }

  it("binds the resolved chain head and the configured agent on the job root session", async () => {
    const host = createFakeSdk()
    const created = await createJob(host.journal, host, launchInput({ role: "code-engineer-senior", agentName: "code-engineer-senior", modelChain: ["opencode-go/glm-5.3-flash"], bindModels: true }))
    if (!created.ok) throw created.error
    expect(created.value.jobID).toBe("ses_fake_1")
    const root = createCalls(host)[0]
    if (root === undefined) throw new Error("missing create call")
    expect(root.input.body.agent).toBe("code-engineer-senior")
    expect(root.input.body.title).toBe(`${DISPATCH_MARKER}code-engineer-senior`)
    expect(root.input.body.model).toEqual({ providerID: "opencode-go", modelID: "glm-5.3-flash" })
    const spec = (host.journal.records.get(created.value.jobID) ?? []).find((record) => record.kind === "job-spec")
    expect(spec?.kind === "job-spec" ? spec.bind_models : undefined).toBe(true)
  })

  it("omits the root model when the chain head is null", async () => {
    const host = createFakeSdk()
    const created = await createJob(host.journal, host, launchInput({ role: "author-writer-senior", agentName: "host-writer", modelChain: [null] }))
    if (!created.ok) throw created.error
    const root = createCalls(host)[0]
    if (root === undefined) throw new Error("missing create call")
    expect(root.input.body.agent).toBe("host-writer")
    expect(root.input.body.model).toBeUndefined()
  })

  it("creates the root unbound when no bind decision is supplied", async () => {
    const host = createFakeSdk()
    const created = await createJob(host.journal, host, launchInput({ role: "code-engineer-senior", agentName: "code-engineer-senior", modelChain: ["opencode-go/glm-5.3-flash"] }))
    if (!created.ok) throw created.error
    const root = createCalls(host)[0]
    if (root === undefined) throw new Error("missing create call")
    expect(root.input.body.agent).toBe("code-engineer-senior")
    expect(root.input.body.model).toBeUndefined()
    const spec = (host.journal.records.get(created.value.jobID) ?? []).find((record) => record.kind === "job-spec")
    expect(spec?.kind === "job-spec" ? spec.bind_models : undefined).toBeUndefined()
  })

  it("skips the split for an unbound root, so a separator-less chain head no longer fails create", async () => {
    const host = createFakeSdk()
    const created = await createJob(host.journal, host, launchInput({ role: "code-engineer-senior", agentName: "code-engineer-senior", modelChain: ["no-slash-model"] }))
    expect(created.ok).toBe(true)
    const root = createCalls(host)[0]
    if (root === undefined) throw new Error("missing create call")
    expect(root.input.body.model).toBeUndefined()
  })

  it("returns an error outcome and creates no session when a bound chain head has no provider separator", async () => {
    const host = createFakeSdk()
    const created = await createJob(host.journal, host, launchInput({ role: "code-engineer-senior", agentName: "code-engineer-senior", modelChain: ["no-slash-model"], bindModels: true }))
    expect(created.ok).toBe(false)
    if (!created.ok) {
      expect(created.error.message).toContain("no-slash-model")
      expect(created.error.message).toContain('expected "provider/model"')
      expect(created.error.jobID).toBeUndefined()
    }
    expect(createCalls(host)).toHaveLength(0)
  })

  it("binds the configured agent and the attempt model on the retry child", async () => {
    const host = createFakeSdk()
    const attempt = await createAttemptSession(host, {
      jobID: "ses_job", directory: FAKE_DIRECTORY, role: "author-writer-senior", agentName: "custom-writer", model: "opencode-go/glm-5.3-retry",
    })
    if (!attempt.ok) throw attempt.error
    expect(attempt.value.sessionID).toBe("ses_fake_1")
    const child = createCalls(host)[0]
    if (child === undefined) throw new Error("missing create call")
    expect(child.input.body.parentID).toBe("ses_job")
    expect(child.input.body.title).toBe(`${DISPATCH_MARKER}attempt author-writer-senior`)
    expect(child.input.body.agent).toBe("custom-writer")
    expect(child.input.body.model).toEqual({ providerID: "opencode-go", modelID: "glm-5.3-retry" })
  })

  it("omits the attempt model when it is null while agentName outranks the role", async () => {
    const host = createFakeSdk()
    const attempt = await createAttemptSession(host, {
      jobID: "ses_job", directory: FAKE_DIRECTORY, role: "author-writer-senior", agentName: "custom-writer", model: null,
    })
    if (!attempt.ok) throw attempt.error
    const child = createCalls(host)[0]
    if (child === undefined) throw new Error("missing create call")
    expect(child.input.body.agent).toBe("custom-writer")
    expect(child.input.body.title).toBe(`${DISPATCH_MARKER}attempt author-writer-senior`)
    expect(child.input.body.model).toBeUndefined()
  })

  it("returns an error outcome and creates no session when the attempt model has no provider separator", async () => {
    const host = createFakeSdk()
    const attempt = await createAttemptSession(host, {
      jobID: "ses_job", directory: FAKE_DIRECTORY, role: "code-engineer-senior", agentName: "code-engineer-senior", model: "broken-model",
    })
    expect(attempt.ok).toBe(false)
    if (!attempt.ok) {
      expect(attempt.error.message).toContain("broken-model")
      expect(attempt.error.message).toContain('expected "provider/model"')
    }
    expect(createCalls(host)).toHaveLength(0)
  })
})
