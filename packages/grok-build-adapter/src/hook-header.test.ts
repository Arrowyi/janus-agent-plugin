import { describe, expect, it } from "bun:test"

import { parseDispatchHeader } from "./hook-header.ts"

describe("parseDispatchHeader — anchored line-1 grammar", () => {
  it("allows an absent header for a non-review seat", () => {
    const result = parseDispatchHeader("Implement the settled spec.", "code-engineer-junior")
    expect(result).toEqual({ ok: true, header: {} })
  })

  it("requires a header for a code-reviewer and parses the reviewed ids", () => {
    const missing = parseDispatchHeader("Review the diff.", "code-reviewer-senior")
    expect(missing.ok).toBe(false)

    const result = parseDispatchHeader(
      "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1,ce-2]\nReview the diff.",
      "code-reviewer-senior",
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.header.protocol).toBe("code_plan_review")
      expect(result.header.reviewsJobIDs).toEqual(["ce-1", "ce-2"])
      expect(result.header.stage).toBeUndefined()
    }
  })

  it("rejects a stage on a code-reviewer header", () => {
    const result = parseDispatchHeader(
      "[janus-dispatch: protocol=code_plan_review stage=final reviews_job_ids=ce-1]\nReview.",
      "code-reviewer-junior",
    )
    expect(result.ok).toBe(false)
  })

  it("accepts the three legal solution-reviewer forms", () => {
    for (const line of [
      "[janus-dispatch: protocol=code_plan_review stage=plan]",
      "[janus-dispatch: protocol=code_plan_review stage=final reviews_job_ids=ce-1]",
      "[janus-dispatch: protocol=design_premortem]",
    ]) {
      expect(parseDispatchHeader(`${line}\nReview.`, "solution-reviewer").ok).toBe(true)
    }
  })

  it("rejects illegal solution-reviewer combinations", () => {
    for (const line of [
      "[janus-dispatch: protocol=code_plan_review]",
      "[janus-dispatch: protocol=code_plan_review stage=plan reviews_job_ids=ce-1]",
      "[janus-dispatch: protocol=code_plan_review stage=final]",
      "[janus-dispatch: protocol=design_premortem stage=plan]",
      "[janus-dispatch: stage=plan]",
    ]) {
      expect(parseDispatchHeader(`${line}\nReview.`, "solution-reviewer").ok).toBe(false)
    }
  })

  it("accepts an author-reviewer stage header and rejects a protocol", () => {
    expect(
      parseDispatchHeader("[janus-dispatch: stage=reader reviews_job_ids=aw-1]\nRead.", "author-reviewer-junior").ok,
    ).toBe(true)
    expect(
      parseDispatchHeader(
        "[janus-dispatch: protocol=code_plan_review stage=reader reviews_job_ids=aw-1]\nRead.",
        "author-reviewer-senior",
      ).ok,
    ).toBe(false)
  })

  it("fails closed on duplicates, unknown keys, malformed tokens and unknown values", () => {
    const cases = [
      "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1]\n[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1]\nReview.",
      "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1 unexpected=1]\nReview.",
      "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1\nReview.",
      "[janus-dispatch: protocol=nope reviews_job_ids=ce-1]\nReview.",
      "[janus-dispatch: protocol=code_plan_review stage=nowhere reviews_job_ids=ce-1]\nReview.",
      "[janus-dispatch: protocol=code_plan_review reviews_job_ids=]\nReview.",
    ]
    for (const prompt of cases) {
      expect(parseDispatchHeader(prompt, "code-reviewer-senior").ok).toBe(false)
    }
  })

  it("enforces PROTOCOL_ROLES compatibility on every role", () => {
    expect(
      parseDispatchHeader("[janus-dispatch: protocol=code_plan_review]\nImplement.", "code-engineer-junior").ok,
    ).toBe(false)
    expect(
      parseDispatchHeader("[janus-dispatch: protocol=design_premortem]\nImplement.", "code-engineer-junior").ok,
    ).toBe(false)
    expect(
      parseDispatchHeader("[janus-dispatch: protocol=counter_evidence]\nChallenge.", "consultant-critic").ok,
    ).toBe(true)
    expect(
      parseDispatchHeader("[janus-dispatch: protocol=counter_evidence]\nChallenge.", "consultant-analyst").ok,
    ).toBe(false)
  })

  it("accepts a protocol header for a non-review leaf (the dispatch guard validates legality)", () => {
    const result = parseDispatchHeader(
      "[janus-dispatch: protocol=counter_evidence]\nChallenge the claim.",
      "consultant-critic",
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.header.protocol).toBe("counter_evidence")
  })
})
