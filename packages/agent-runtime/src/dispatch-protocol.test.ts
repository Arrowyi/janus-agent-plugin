import { describe, expect, it } from "bun:test"

import {
  BAKED_PROTOCOL_ROLES,
  DISPATCH_PROTOCOLS,
  LEGAL_PROTOCOL_TUPLES,
  PROTOCOL_ROLES,
  ProtocolCardError,
  loadBakedProtocolCardsForRole,
  loadProtocolCard,
  parseCodePlanReviewSections,
  prependProtocolCard,
  validateProtocolAssets,
} from "./dispatch-protocol.ts"
import { AGENT_ROLES } from "./role-specs.ts"

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

describe("dispatch protocol cards", () => {
  it("ships all five protocol assets as non-empty cards", async () => {
    expect([...DISPATCH_PROTOCOLS]).toEqual([
      "counter_evidence",
      "hypothesis_matrix",
      "plan_robustness",
      "design_premortem",
      "code_plan_review",
    ])
    for (const protocol of DISPATCH_PROTOCOLS) {
      const card = await loadProtocolCard(protocol)
      expect(card.length).toBeGreaterThan(0)
      expect(card).toContain(`Protocol: ${protocol}`)
      expect(card).not.toContain("<!-- section:")
    }
  })

  it("maps consultation-challenge protocols to consultant-critic and review gates to the solution-reviewer seats", () => {
    expect(PROTOCOL_ROLES.counter_evidence).toEqual(["consultant-critic"])
    expect(PROTOCOL_ROLES.hypothesis_matrix).toEqual(["consultant-critic"])
    expect(PROTOCOL_ROLES.plan_robustness).toEqual(["consultant-critic"])
    expect(PROTOCOL_ROLES.design_premortem).toEqual(["solution-reviewer"])
    expect(PROTOCOL_ROLES.code_plan_review).toEqual(["solution-reviewer", "code-reviewer-junior", "code-reviewer-senior"])
  })

  it("prepends the card as the first bytes of the turn-1 task message", async () => {
    const card = await loadProtocolCard("plan_robustness")
    const prompt = prependProtocolCard("review this roadmap", card)
    expect(prompt.startsWith("## Protocol: plan_robustness")).toBe(true)
    expect(prompt.endsWith("review this roadmap")).toBe(true)
    expect(prependProtocolCard("plain", "")).toBe("plain")
  })

  it("slices code_plan_review cleanly by stage and code-reviewer role", async () => {
    const plan = await loadProtocolCard("code_plan_review", { role: "solution-reviewer", stage: "plan" })
    const final = await loadProtocolCard("code_plan_review", { role: "solution-reviewer", stage: "final" })
    const junior = await loadProtocolCard("code_plan_review", { role: "code-reviewer-junior" })
    const senior = await loadProtocolCard("code_plan_review", { role: "code-reviewer-senior" })
    const full = await loadProtocolCard("code_plan_review")

    expect(plan).toContain("## Protocol: code_plan_review")
    expect(plan).toContain("### Stage 1 — Plan Review")
    expect(plan).not.toContain("### Single-Milestone Patch Review")
    expect(plan).not.toContain("### Stage 2 — Final Diff Review")
    expect(plan).not.toContain("<!-- section:")

    expect(final).toContain("## Protocol: code_plan_review")
    expect(final).toContain("### Stage 2 — Final Diff Review")
    expect(final).not.toContain("### Stage 1 — Plan Review")
    expect(final).not.toContain("### Single-Milestone Patch Review")
    expect(final).not.toContain("<!-- section:")

    expect(junior).toBe(senior)
    expect(junior).toContain("## Protocol: code_plan_review")
    expect(junior).toContain("### Single-Milestone Patch Review")
    expect(junior).not.toContain("### Stage 1 — Plan Review")
    expect(junior).not.toContain("### Stage 2 — Final Diff Review")
    expect(junior).not.toContain("<!-- section:")

    expect(full).toContain("### Stage 1 — Plan Review")
    expect(full).toContain("### Single-Milestone Patch Review")
    expect(full).toContain("### Stage 2 — Final Diff Review")
    expect(full).not.toContain("<!-- section:")
  })

  it("fails closed with ProtocolCardError on missing, empty, duplicate, or unknown code_plan_review sections", () => {
    expect(() =>
      parseCodePlanReviewSections("<!-- section:common -->\nok\n<!-- section:plan -->\nok\n<!-- section:milestone -->\nok"),
    ).toThrow(ProtocolCardError)

    expect(() =>
      parseCodePlanReviewSections(
        "<!-- section:common -->\nok\n<!-- section:plan -->\n   \n<!-- section:milestone -->\nok\n<!-- section:final -->\nok",
      ),
    ).toThrow(ProtocolCardError)

    expect(() =>
      parseCodePlanReviewSections(
        "<!-- section:common -->\nok\n<!-- section:common -->\nok\n<!-- section:plan -->\nok\n<!-- section:milestone -->\nok\n<!-- section:final -->\nok",
      ),
    ).toThrow(ProtocolCardError)

    expect(() =>
      parseCodePlanReviewSections(
        "<!-- section:common -->\nok\n<!-- section:extra -->\nok\n<!-- section:plan -->\nok\n<!-- section:milestone -->\nok\n<!-- section:final -->\nok",
      ),
    ).toThrow(ProtocolCardError)

    expect(() =>
      parseCodePlanReviewSections(
        "stray preamble\n<!-- section:common -->\nok\n<!-- section:plan -->\nok\n<!-- section:milestone -->\nok\n<!-- section:final -->\nok",
      ),
    ).toThrow(ProtocolCardError)
  })

  it("bakes native-host protocol cards once per protocol role with zero duplicate common sections", async () => {
    const junior = await loadBakedProtocolCardsForRole("code-reviewer-junior")
    const senior = await loadBakedProtocolCardsForRole("code-reviewer-senior")
    expect(junior).toBe(senior)
    expect(countOccurrences(junior, "## Protocol: code_plan_review")).toBe(1)
    expect(junior).toContain("### Single-Milestone Patch Review")
    expect(junior).not.toContain("### Stage 1 — Plan Review")
    expect(junior).not.toContain("### Stage 2 — Final Diff Review")
    expect(junior).not.toContain("<!-- section:")

    const solution = await loadBakedProtocolCardsForRole("solution-reviewer")
    expect(countOccurrences(solution, "## Protocol: design_premortem")).toBe(1)
    expect(countOccurrences(solution, "## Protocol: code_plan_review")).toBe(1)
    expect(solution).toContain("### Stage 1 — Plan Review")
    expect(solution).toContain("### Stage 2 — Final Diff Review")
    expect(solution).not.toContain("### Single-Milestone Patch Review")
    expect(solution).not.toContain("<!-- section:")

    const critic = await loadBakedProtocolCardsForRole("consultant-critic")
    expect(countOccurrences(critic, "## Protocol: counter_evidence")).toBe(1)
    expect(countOccurrences(critic, "## Protocol: hypothesis_matrix")).toBe(1)
    expect(countOccurrences(critic, "## Protocol: plan_robustness")).toBe(1)

    const bakedSet = new Set(BAKED_PROTOCOL_ROLES)
    for (const role of AGENT_ROLES) {
      if (bakedSet.has(role)) continue
      expect(await loadBakedProtocolCardsForRole(role)).toBe("")
    }
  })

  it("validateProtocolAssets checks every legal (role, protocol, stage) tuple and fails closed on corruption", async () => {
    expect(LEGAL_PROTOCOL_TUPLES).toHaveLength(8)
    expect(BAKED_PROTOCOL_ROLES).toHaveLength(4)
    await expect(validateProtocolAssets()).resolves.toBeUndefined()

    await expect(
      validateProtocolAssets(async (asset) => {
        if (asset.endsWith("plan_robustness.md")) throw new Error("ENOENT")
        return "<!-- section:common -->\nc\n<!-- section:plan -->\np\n<!-- section:milestone -->\nm\n<!-- section:final -->\nf"
      }),
    ).rejects.toBeInstanceOf(ProtocolCardError)

    await expect(
      validateProtocolAssets(async (asset) => {
        if (asset.endsWith("code_plan_review.md")) return "<!-- section:common -->\nc\n<!-- section:plan -->\np"
        return "## Protocol"
      }),
    ).rejects.toBeInstanceOf(ProtocolCardError)
  })
})
