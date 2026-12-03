import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { JournalRecord, JournalStorePort } from "./dispatch-contract.ts"
import { JournalStore } from "./dispatch-journal.ts"
import { loadJobModelForGuard } from "./dispatch-journal-ops.ts"

const DIRECTORY = "/tmp/reviewed-project"

function jobSpec(overrides: Partial<Extract<JournalRecord, { kind: "job-spec" }>> = {}): Extract<JournalRecord, { kind: "job-spec" }> {
  return {
    v: 1,
    kind: "job-spec",
    role: "code-engineer",
    agent_name: "code-engineer",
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
    expect(await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedRole: "code-engineer" })).toEqual({
      ok: true,
      model: "opencode-go/glm-5.3",
      tier: "standard",
    })
  })

  it("rejects a reviewed root of the wrong role", async () => {
    await seed("ses_job", jobSpec({ role: "author-writer" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedRole: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("not-reviewed-root")
  })

  it("rejects a continuation job root and points at the original root", async () => {
    await seed("ses_job", jobSpec({ role: "author-writer", continued_from: "ses_original" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedRole: "author-writer" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe("not-reviewed-root")
      expect(result.message).toContain("ses_original")
    }
  })

  it("reports not-found when no spec is recorded", async () => {
    const result = await loadJobModelForGuard(store, { jobID: "ses_missing", directory: DIRECTORY, expectedRole: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("not-found")
  })

  it("reports invalid-job on multiple specs", async () => {
    await seed("ses_job", jobSpec(), jobSpec({ created_at: 1_000_001 }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedRole: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("invalid-job")
  })

  it("reports not-found when the spec records a different workspace", async () => {
    await seed("ses_job", jobSpec({ directory: "/tmp/other" }))
    const result = await loadJobModelForGuard(store, { jobID: "ses_job", directory: DIRECTORY, expectedRole: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("not-found")
  })

  it("maps a store read failure to read-error", async () => {
    const failing: JournalStorePort = {
      append: async () => ({ ok: true, value: undefined }),
      read: async () => ({ ok: false, error: "boom" }),
      deleteByJobId: async () => {},
    }
    const result = await loadJobModelForGuard(failing, { jobID: "ses_job", directory: DIRECTORY, expectedRole: "code-engineer" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("read-error")
  })
})
