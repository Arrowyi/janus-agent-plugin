import { describe, expect, it } from "bun:test"

import { parseOutcomeEnvelope } from "./dispatch-contract.ts"
import { hasAuthorReviewerReport } from "./dispatch-review-report.ts"
import { applyReviewAdvisories, createReviewAdvisoryTracker, type ReviewAdvisory } from "./review-advisory.ts"

const ADVISORY_A: ReviewAdvisory = { key: "model-mismatch", message: "redo the review under the requested model" }
const ADVISORY_B: ReviewAdvisory = { key: "missing-source", message: "cite the source ledger entries you skipped" }

function makePendingEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    status: "pending",
    job_id: "ses_job",
    role: "code-reviewer-senior",
    attempt: { index: 0, model: "opencode/claude-sonnet-5-5" },
    session_id: "ses_child",
    waited_ms: 0,
    reason: "waiting for specialist",
    next: "janus_dispatch_wait",
    ...overrides,
  }
}

function makeCompletedEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    status: "completed",
    job_id: "ses_job",
    role: "code-reviewer-senior",
    attempt: { index: 0, model: "opencode/claude-sonnet-5-5" },
    session_id: "ses_child",
    waited_ms: 0,
    text: "the review passed",
    ...overrides,
  }
}

describe("review advisory tracker", () => {
  it("peek does not consume: a re-peek returns the same unseen list", () => {
    const tracker = createReviewAdvisoryTracker()
    const first = tracker.peekUnseen("ses_caller", [ADVISORY_A, ADVISORY_B])
    expect(first).toEqual([ADVISORY_A, ADVISORY_B])
    expect(tracker.peekUnseen("ses_caller", [ADVISORY_A, ADVISORY_B])).toEqual([ADVISORY_A, ADVISORY_B])
  })

  it("markSeen consumes: post-mark peek returns empty for that caller", () => {
    const tracker = createReviewAdvisoryTracker()
    tracker.markSeen("ses_caller", [ADVISORY_A])
    expect(tracker.peekUnseen("ses_caller", [ADVISORY_A, ADVISORY_B])).toEqual([ADVISORY_B])
    tracker.markSeen("ses_caller", [ADVISORY_B])
    expect(tracker.peekUnseen("ses_caller", [ADVISORY_A, ADVISORY_B])).toEqual([])
  })

  it("isolates distinct caller session ids", () => {
    const tracker = createReviewAdvisoryTracker()
    tracker.markSeen("ses_caller_a", [ADVISORY_A])
    expect(tracker.peekUnseen("ses_caller_a", [ADVISORY_A])).toEqual([])
    expect(tracker.peekUnseen("ses_caller_b", [ADVISORY_A])).toEqual([ADVISORY_A])
  })

  it("handles empty and duplicate-key inputs safely", () => {
    const tracker = createReviewAdvisoryTracker()
    expect(tracker.peekUnseen("ses_caller", [])).toEqual([])
    expect(tracker.markSeen("ses_caller", [])).toBeUndefined()
    const duplicate: ReviewAdvisory[] = [ADVISORY_A, ADVISORY_A]
    expect(tracker.peekUnseen("ses_caller", duplicate)).toEqual([ADVISORY_A])
    tracker.markSeen("ses_caller", duplicate)
    expect(tracker.peekUnseen("ses_caller", duplicate)).toEqual([])
  })
})

describe("applyReviewAdvisories", () => {
  it("returns the output untouched when there is nothing to deliver", () => {
    const envelope = JSON.stringify(makePendingEnvelope())
    expect(applyReviewAdvisories(envelope, [])).toEqual({ text: envelope, delivered: false })
    expect(applyReviewAdvisories("plain reviewer text", [])).toEqual({ text: "plain reviewer text", delivered: false })
  })

  it("attaches sanitized review_advisories to every non-cancelled envelope status", () => {
    for (const status of ["pending", "unknown", "cancelling", "completed"] as const) {
      const output = JSON.stringify(
        status === "completed"
          ? makeCompletedEnvelope()
          : makePendingEnvelope({ status }),
      )
      const result = applyReviewAdvisories(output, [{ key: "k", message: "note {with} braces" }])
      expect(result.delivered).toBe(true)
      const parsed = parseOutcomeEnvelope(result.text)
      if (!parsed.ok) throw new Error(`expected the decorated envelope to parse: ${parsed.error.message}`)
      const envelope = parsed.value
      if (envelope.status === "cancelled") throw new Error("expected a non-cancelled envelope")
      expect(envelope.review_advisories).toEqual(["note (with) braces"])
    }
  })

  it("leaves a cancelled envelope untouched", () => {
    const output = JSON.stringify(makePendingEnvelope({ status: "cancelled" }))
    expect(applyReviewAdvisories(output, [ADVISORY_A])).toEqual({ text: output, delivered: false })
  })

  it("leaves Error: plain text untouched", () => {
    const output = "Error: job failed to launch"
    expect(applyReviewAdvisories(output, [ADVISORY_A])).toEqual({ text: output, delivered: false })
  })

  it("treats all-empty-message advisories as no advisories", () => {
    const envelope = JSON.stringify(makePendingEnvelope())
    expect(applyReviewAdvisories(envelope, [{ key: "k", message: "" }])).toEqual({ text: envelope, delivered: false })
    expect(applyReviewAdvisories("plain reviewer text", [{ key: "k", message: "" }])).toEqual({
      text: "plain reviewer text",
      delivered: false,
    })
  })

  it("drops only the empty message from a mixed envelope attach and keeps the envelope parseable", () => {
    const output = JSON.stringify(makePendingEnvelope())
    const result = applyReviewAdvisories(output, [
      { key: "empty", message: "" },
      { key: "real", message: "note {with} braces" },
    ])
    expect(result.delivered).toBe(true)
    const parsed = parseOutcomeEnvelope(result.text)
    if (!parsed.ok) throw new Error(`expected the decorated envelope to parse: ${parsed.error.message}`)
    if (parsed.value.status === "cancelled") throw new Error("expected a non-cancelled envelope")
    expect(parsed.value.review_advisories).toEqual(["note (with) braces"])
  })

  it("joins only non-empty messages in the plain-text branch", () => {
    const result = applyReviewAdvisories("review complete", [
      { key: "empty", message: "" },
      { key: "real", message: "redo the review" },
    ])
    expect(result.delivered).toBe(true)
    expect(result.text).toBe("review complete\n[review-model-advisory: redo the review]")
  })

  it("appends the advisory line to plain success text", () => {
    const result = applyReviewAdvisories("review complete", [ADVISORY_A, ADVISORY_B])
    expect(result.delivered).toBe(true)
    expect(result.text).toBe(
      "review complete\n[review-model-advisory: redo the review under the requested model; cite the source ledger entries you skipped]",
    )
  })

  it("appends the advisory line to a bare-JSON payload that is not a dispatch envelope", () => {
    const output = JSON.stringify({ findings: ["x"], ok: true })
    const result = applyReviewAdvisories(output, [ADVISORY_A])
    expect(result.delivered).toBe(true)
    expect(result.text).toBe(`${output}\n[review-model-advisory: ${ADVISORY_A.message}]`)
  })

  it("strips braces from advisory messages in every branch", () => {
    const braced = { key: "k", message: "p/m{x} and {nested}" }
    const expectBraceFree = (text: string) => {
      const markerIndex = text.indexOf("[review-model-advisory: ")
      if (markerIndex < 0) {
        const parsed = JSON.parse(text) as Record<string, unknown>
        expect(JSON.stringify(parsed.review_advisories)).not.toMatch(/[{}]/)
        return
      }
      expect(text.slice(markerIndex)).not.toMatch(/[{}]/)
    }
    for (const output of [
      JSON.stringify(makePendingEnvelope()),
      "plain text review",
      JSON.stringify({ findings: ["x"] }),
    ]) {
      expectBraceFree(applyReviewAdvisories(output, [braced]).text)
    }
  })

  it("keeps a bare-JSON author-reviewer reply parseable after decoration", () => {
    const reply = JSON.stringify({ stage: "unit", verdict: "revise", resolved: false })
    const result = applyReviewAdvisories(reply, [{ key: "model-mismatch", message: "redo under p/m{x}" }])
    expect(result.delivered).toBe(true)
    expect(hasAuthorReviewerReport(result.text)).toBe(true)
    const advisoryLine = result.text.slice(result.text.indexOf("[review-model-advisory: "))
    expect(advisoryLine).toBe("[review-model-advisory: redo under p/m(x)]")
    expect(advisoryLine).not.toMatch(/[{}]/)
  })
})
