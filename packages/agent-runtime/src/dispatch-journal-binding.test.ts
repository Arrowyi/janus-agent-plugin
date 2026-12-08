import { describe, expect, it } from "bun:test"

import { bindJob, type JournalBindingSnapshot } from "./dispatch-journal-binding.ts"
import {
  DISPATCH_MARKER,
  type AttemptReceipt,
  type AttemptReservation,
  type CancelIntent,
  type HostSessionInfo,
  type JobSpec,
} from "./dispatch-contract.ts"

const PARENT_ID = "ses_parent"
const JOB_ID = "ses_job"
const DIRECTORY = "/tmp/project"

function session(id: string, overrides: Partial<HostSessionInfo> = {}): HostSessionInfo {
  return {
    id,
    parentID: PARENT_ID,
    directory: DIRECTORY,
    title: `${DISPATCH_MARKER}code-engineer-junior`,
    time: { created: 1, updated: 2 },
    ...overrides,
  }
}

function jobSpec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    v: 1,
    kind: "job-spec",
    role: "code-engineer-junior",
    agent_name: "code-engineer-junior",
    model_chain: ["opencode/glm-5.3"],
    prompt: "do the work",
    parent_id: PARENT_ID,
    directory: DIRECTORY,
    created_at: 1_000_000,
    ...overrides,
  }
}

function reservation(overrides: Partial<AttemptReservation> = {}): AttemptReservation {
  return {
    v: 1,
    kind: "attempt-reservation",
    job_id: JOB_ID,
    attempt_index: 0,
    model: "opencode/glm-5.3",
    message_id: "msg_0123456789ab",
    reserved_at: 1_000_000,
    ...overrides,
  }
}

function receipt(overrides: Partial<AttemptReceipt> = {}): AttemptReceipt {
  return {
    v: 1,
    kind: "attempt-receipt",
    job_id: JOB_ID,
    attempt_index: 0,
    session_id: JOB_ID,
    message_id: "msg_0123456789ab",
    received_at: 1_000_000,
    ...overrides,
  }
}

function cancel(overrides: Partial<CancelIntent> = {}): CancelIntent {
  return { v: 1, kind: "cancel-intent", job_id: JOB_ID, intent_at: 1_000_000, ...overrides }
}

function snapshot(overrides: Partial<JournalBindingSnapshot> = {}): JournalBindingSnapshot {
  return { root: session(JOB_ID), records: [jobSpec()], children: [], ...overrides }
}

const input = { jobID: JOB_ID, directory: DIRECTORY, expectedParentID: PARENT_ID }

describe("journal binding", () => {
  it("binds a normal job root with its spec", () => {
    const result = bindJob(snapshot(), input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.jobID).toBe(JOB_ID)
    expect(result.value.spec.role).toBe("code-engineer-junior")
    expect(result.value.children).toEqual([])
  })

  it("binds a receipt that references an attempt child session", () => {
    const child = session("ses_child", { parentID: JOB_ID, title: `${DISPATCH_MARKER}attempt code-engineer` })
    const result = bindJob(
      snapshot({ records: [jobSpec(), reservation(), receipt({ session_id: child.id })], children: [child] }),
      input,
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.receipts[0]?.session_id).toBe("ses_child")
  })

  it("binds a continuation target named by spec.session_id, never another continuation root", () => {
    const continuationSpec = jobSpec({ continued_from: "ses_origin", session_id: "ses_target" })
    const ok = bindJob(
      snapshot({ records: [continuationSpec, reservation(), receipt({ session_id: "ses_target" })] }),
      input,
    )
    expect(ok.ok).toBe(true)

    const foreign = bindJob(
      snapshot({ records: [continuationSpec, reservation(), receipt({ session_id: "ses_continuation_root" })] }),
      input,
    )
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) expect(foreign.error.reason).toBe("invalid-job")
  })

  it("rejects a receipt that references an unknown session", () => {
    const result = bindJob(snapshot({ records: [jobSpec(), reservation(), receipt({ session_id: "ses_foreign" })] }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("invalid-job")
  })

  it("rejects a parent ownership mismatch", () => {
    const result = bindJob(snapshot(), { ...input, expectedParentID: "ses_other" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("job-unavailable")
  })

  it("rejects a root title that does not match the recorded role", () => {
    const result = bindJob(snapshot({ root: session(JOB_ID, { title: `${DISPATCH_MARKER}author` }) }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("job-unavailable")
  })

  it("rejects a workspace directory mismatch", () => {
    const result = bindJob(snapshot(), { ...input, directory: "/tmp/other" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("job-unavailable")
  })

  it("rejects a host root owned by a different parent even when the spec and input agree", () => {
    // spec.parent_id and input.expectedParentID still match; only the host
    // root disagrees, so this isolates the root-ownership check.
    const result = bindJob(snapshot({ root: session(JOB_ID, { parentID: "ses_other" }) }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("job-unavailable")
  })

  it("rejects a host root in a different workspace even when the spec and input agree", () => {
    // spec.directory and input.directory still match; only the host root
    // disagrees, so this isolates the root-workspace check.
    const result = bindJob(snapshot({ root: session(JOB_ID, { directory: "/tmp/other" }) }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("job-unavailable")
  })

  it("rejects a journal with zero or multiple specs", () => {
    expect(bindJob(snapshot({ records: [] }), input).ok).toBe(false)
    expect(bindJob(snapshot({ records: [jobSpec(), jobSpec()] }), input).ok).toBe(false)
  })

  it("rejects records whose job_id belongs to another job", () => {
    const result = bindJob(snapshot({ records: [jobSpec(), cancel({ job_id: "ses_other" })] }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("invalid-job")
  })

  it("rejects a reservation whose model does not match the model chain slot", () => {
    const result = bindJob(snapshot({ records: [jobSpec(), reservation({ model: "opencode/other" })] }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("invalid-job")
  })

  it("rejects a receipt with no matching reservation", () => {
    const result = bindJob(snapshot({ records: [jobSpec(), receipt()] }), input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.reason).toBe("invalid-job")
  })

  it("rejects a child whose parent or directory does not bind to the job", () => {
    const wrongParent = session("ses_child", { parentID: "ses_elsewhere", directory: DIRECTORY })
    expect(bindJob(snapshot({ children: [wrongParent] }), input).ok).toBe(false)
    const wrongDirectory = session("ses_child", { parentID: JOB_ID, directory: "/tmp/other" })
    expect(bindJob(snapshot({ children: [wrongDirectory] }), input).ok).toBe(false)
  })
})
