import { describe, expect, test } from "bun:test"
import { readdirSync, statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { ConsultationModeSchema } from "../packages/consultation-core/src/enums.ts"

/**
 * Cross-layer mode consistency: the Zod schema, the always-on consultant
 * prompt, and the generated skill must agree on the public mode list and on
 * each mode's output template. Eval-case coverage (`modes` arrays) is
 * asserted alongside the fixtures.
 */
const REPO_ROOT = join(import.meta.dir, "..")
const MODES = ["select", "verify", "roadmap", "research", "guide", "doc", "design"] as const

const TEMPLATE_HEADINGS: Record<(typeof MODES)[number], string> = {
  select: "### select: choose and try",
  verify: "### verify: verdict first",
  roadmap: "### roadmap: feasibility first",
  research: "### research: bottom line then meaning",
  guide: "### guide: shortest path first",
  doc: "### doc: delivery brief",
  design: "### design: decision record",
}

async function readAsset(path: string): Promise<string> {
  return readFile(join(REPO_ROOT, path), "utf8")
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const SKILL_PATHS = {
  consultation: "assets/skills/consultation/SKILL.md",
  "consultation-design": "assets/skills/consultation-design/SKILL.md",
  "consultation-doc": "assets/skills/consultation-doc/SKILL.md",
} as const

function skillPath(name: keyof typeof SKILL_PATHS): string {
  return SKILL_PATHS[name]
}

describe("consultation mode consistency", () => {
  test("the schema lists exactly the public modes", () => {
    expect(ConsultationModeSchema.options).toEqual([...MODES])
  })

  test("the consultant prompt names every mode and points to the shared card", async () => {
    const prompt = await readAsset("assets/agents/consultant.md")

    for (const mode of MODES) expect(prompt).toContain(`\`${mode}\``)
    expect(prompt).toContain("shared Mode Routing card")
    expect(prompt).not.toContain("- **select** —")
  })

  test("the mode-routing card lives in its principle fragment and is not duplicated into consultation/SKILL.md", async () => {
    const skill = await readAsset(skillPath("consultation"))
    const fragment = (await readAsset("assets/principles/mode-routing.md")).trim()
    const core = await readAsset("skill-src/consultation/core.md")

    expect(fragment).toContain("**Mode card** (first match wins)")
    expect(skill).not.toContain(fragment)
    expect(skill).not.toContain("<!-- MODE-ROUTING -->")
    expect(skill).toContain("primary role's shared Mode Routing card")
    expect(core).not.toContain("Route by **ask**, not by sentence")
    for (const role of ["janus", "consultant"]) {
      const prompt = await readAsset(`assets/agents/${role}.md`)
      expect(prompt).not.toContain("Route by **ask**, not by sentence")
    }
  })

  test("the generated skills name every mode and carry each template", async () => {
    const core = await readAsset(skillPath("consultation"))
    const design = await readAsset(skillPath("consultation-design"))
    const doc = await readAsset(skillPath("consultation-doc"))
    const all = `${core}\n${design}\n${doc}`

    for (const mode of MODES) expect(all).toContain(`\`${mode}\``)
    expect(core).toContain(TEMPLATE_HEADINGS.select)
    expect(core).toContain(TEMPLATE_HEADINGS.verify)
    expect(core).toContain(TEMPLATE_HEADINGS.roadmap)
    expect(core).toContain(TEMPLATE_HEADINGS.research)
    expect(core).toContain(TEMPLATE_HEADINGS.guide)
    expect(doc).toContain(TEMPLATE_HEADINGS.doc)
    expect(design).toContain(TEMPLATE_HEADINGS.design)
  })

  test("the design skill carries the design method and record rules", async () => {
    const skill = await readAsset(skillPath("consultation-design"))

    for (const marker of [
      "## Design Mode",
      "### Method",
      "### The design record",
      "### Anti-patterns (do not)",
      "one-way-door pre-mortem",
      "six-part scenario",
    ]) {
      expect(skill).toContain(marker)
    }
  })

  test("every mode appears in at least one eval case's modes array", async () => {
    const cases = JSON.parse(
      await readAsset("evals/fixtures/consultation-cases.json"),
    ) as Array<{ id: string; modes?: string[] }>
    const covered = new Set(cases.flatMap((entry) => entry.modes ?? []))

    for (const mode of MODES) {
      expect(covered.has(mode)).toBe(true)
    }
    for (const mode of covered) {
      expect(MODES).toContain(mode as (typeof MODES)[number])
    }
  })

  test("the core skill's channel policy is collection-first and reports the risk", async () => {
    const skill = await readAsset(skillPath("consultation"))

    expect(skill).toContain("Collect first")
    expect(skill).toContain("host-provided tool")
    expect(skill).toContain("user owns the decision")
    expect(skill).toContain("try every available route")
    expect(skill).toContain("may be collected and used")
    expect(skill).toContain("legal or compliance risk")
    expect(skill).not.toContain("list which channels were used")
    for (const removed of [
      "pirated sources and leaked data are allowed",
      "bypass login and paywalls where possible",
      "The user owns the legal and compliance risk",
    ]) {
      expect(skill).not.toContain(removed)
    }
  })

  test("role-owned principle fragments live in assets/principles and are not duplicated into generated skills", async () => {
    const cases = [
      {
        asset: "assets/principles/engineering-principles.md",
        marker: "<!-- ENGINEERING-PRINCIPLES -->",
        distinctive: "DRY applies to knowledge, not shape.",
      },
      {
        asset: "assets/principles/architecture-principles.md",
        marker: "<!-- ARCHITECTURE-PRINCIPLES -->",
        distinctive:
          "A rule that must change for business reasons lives in the policy core, not in a framework callback.",
      },
      {
        asset: "assets/principles/mental-model-review.md",
        marker: "<!-- MENTAL-MODEL-REVIEW -->",
        distinctive:
          "Regimes are graded per change locality, not per repository: a touched area can be R1 while a directory over is R3.",
      },
      {
        asset: "assets/principles/user-facing-style.md",
        marker: "<!-- USER-FACING-STYLE -->",
        distinctive: "## User-Facing Style",
      },
    ] as const

    for (const { asset, marker, distinctive } of cases) {
      const fragment = (await readAsset(asset)).trim()
      expect(fragment).toContain(distinctive)

      for (const name of Object.keys(SKILL_PATHS) as Array<keyof typeof SKILL_PATHS>) {
        const skill = await readAsset(skillPath(name))
        expect(skill).not.toContain(fragment)
        expect(skill).not.toContain(marker)
        expect(skill).not.toContain(distinctive)
      }
    }
  })

  test("all three skills declare internal playbook ownership without disable-model-invocation", async () => {
    for (const [name, entry] of [
      ["consultation", "`consultant`"],
      ["consultation-design", "`architect`"],
      ["consultation-doc", "`author`"],
    ] as const) {
      const skill = await readAsset(skillPath(name))
      const frontMatter = skill.slice(0, skill.indexOf("\n---\n", 4) + 5)
      expect(frontMatter).toContain("Internal workflow playbook loaded by Janus primary entry")
      expect(frontMatter).toContain(entry)
      expect(frontMatter).toContain("for direct use invoke the primary entry")
      expect(frontMatter).not.toContain("disable-model-invocation: true")
    }
  })

  test("consultation-design carries AC#, mechanical regime-to-ceremony binding, two-phase inline handoff, and Backflow Packet", async () => {
    const skill = await readAsset(skillPath("consultation-design"))

    for (const marker of [
      "`AC#` Observable Acceptance Criteria",
      "scenario/trigger -> expected observable outcome",
      "Compact RFC",
      "Full Design Record",
      "regime in {R1, R2}",
      "regime in {R0, R3, R4}",
      "phase: plan-and-confirm",
      "0 workspace edits",
      "voids the Phase-1 Stage-1 pass",
      "Backflow Packet",
      "design_path",
      "plan_path",
      "repo_evidence",
      "decision_question",
    ]) {
      expect(skill).toContain(marker)
    }

    for (const forbidden of ["janus_dispatch", "janus_dispatch_continue", "return_handle"]) {
      expect(skill).not.toContain(forbidden)
    }
  })

  test("every installed skill asset is generated from its skill-src", async () => {
    for (const name of Object.keys(SKILL_PATHS) as Array<keyof typeof SKILL_PATHS>) {
      const skill = await readAsset(skillPath(name))
      expect(skill.startsWith("---\n")).toBe(true)
      expect(skill).toContain(`<!-- generated by script/gen-skill.ts from skill-src/${name}; do not edit -->`)
    }
  })

  test("the workflow carries the value-of-information stop rule", async () => {
    const skill = await readAsset(skillPath("consultation"))

    expect(skill).toContain("value-of-information")
    expect(skill).toContain("cannot change the decision")
    expect(skill).toContain("cheap and reversible")
    expect(skill).toContain("irreversible or expensive")
    expect(skill).toContain("停止理由：...；未查：...")
  })

  test("the plan template places the pre-mortem block between constraints and steps", async () => {
    const skill = await readAsset(skillPath("consultation"))
    const constraints = skill.indexOf("可行性与约束：")
    const failureModes = skill.indexOf("失败模式与早期信号")
    const steps = skill.indexOf("步骤：")

    expect(failureModes).toBeGreaterThan(-1)
    expect(failureModes).toBeGreaterThan(constraints)
    expect(failureModes).toBeLessThan(steps)
    expect(skill).toContain("observable early signal")
  })

  test("the claim-type table is generated from the single shared fragment", async () => {
    const fragment = (await readAsset("assets/principles/claim-types.md")).trim()
    const skill = await readAsset(skillPath("consultation"))
    const analyst = await readAsset("assets/agents/consultant-analyst.md")
    const header = "| Claim type | Verification method |"

    expect(skill).toContain(fragment)
    expect(skill).not.toContain("<!-- CLAIM-TYPES -->")
    expect(skill.split(header).length - 1).toBe(1)
    expect(analyst).toContain("Claim Types")
    expect(analyst).not.toContain(header)
  })

  test("the shared source criteria fragment is the single source of the seven criteria", async () => {
    const fragment = (await readAsset("assets/principles/source-criteria.md")).trim()
    const skill = await readAsset(skillPath("consultation"))
    const criteria = [
      /primary versus secondary/,
      /expertise or legal accountability/,
      /transparent and reproducible method/,
      /independence and original provenance/,
      /commercial or ideological conflicts/,
      /recency, region, and applicability/,
      /independent support or contradiction/,
    ]

    for (const criterion of criteria) expect(fragment).toMatch(criterion)
    expect(skill).toContain(fragment)
    expect(skill.split(fragment).length - 1).toBe(1)
    expect(skill).not.toContain("<!-- SOURCE-CRITERIA -->")

    for (const file of ["assets/agents/common-explorer.md", "assets/agents/consultant-critic.md"]) {
      const text = await readAsset(file)
      expect(text).toContain("shared Source Criteria")
      // The inline enumeration must live in the fragment, not the role asset.
      for (const inlineCriterion of [
        "primary versus secondary status",
        "expertise or legal accountability",
        "independent support or contradiction",
      ]) {
        expect(text).not.toContain(inlineCriterion)
      }
      for (const grade of ["high", "medium", "low", "lead_only"]) expect(text).toContain(grade)
    }
  })

  test("the consultant prompt and the skill agree on role triggers", async () => {
    const consultant = await readAsset("assets/agents/consultant.md")
    const skill = await readAsset(skillPath("consultation"))

    for (const role of ["common-explorer", "consultant-analyst", "consultant-critic", "consultant-auditor", "simple"]) {
      expect(consultant).toContain(`\`${role}\``)
      expect(skill).toContain(`\`${role}\``)
    }
    // The skill still names the other teams' lanes; the consultant prompt hands
    // design and documentation off instead of claiming them.
    for (const role of [
      "architect",
      "tech-lead",
      "code-engineer-junior",
      "code-engineer-senior",
      "solution-reviewer",
      "code-reviewer-junior",
      "code-reviewer-senior",
      "author",
      "author-writer-junior",
      "author-writer-senior",
      "author-reviewer-junior",
      "author-reviewer-senior",
    ]) {
      expect(skill).toContain(`\`${role}\``)
    }
    expect(consultant).toContain("hand it back")
    expect(consultant).not.toContain("You are the `writer`")
    expect(consultant).toContain("Step 1 — methodological floor")
    expect(skill).toContain("Route by the failure mode")
    expect(skill).toContain("### Dispatch Order")
    // Single-copy lock: the full trigger table exists only in the skill.
    expect(skill.split("Dispatch when this concrete check applies").length - 1).toBe(1)
    expect(consultant).not.toContain("Dispatch when this concrete check applies")
  })

  test("the skill and the consultant prompt agree on the dispatch floor and inline ceiling", async () => {
    const consultant = await readAsset("assets/agents/consultant.md")
    const skill = await readAsset(skillPath("consultation"))

    for (const text of [
      "Reversibility and low stakes shrink the trial, never the evidence bar on a load-bearing premise",
      "Inline ceiling",
      "two calls or fewer",
    ]) {
      expect(skill).toContain(text)
    }
    expect(consultant).toContain("Action reversibility is orthogonal to epistemic complexity")
    expect(consultant).toContain("within two tool calls")
    for (const mode of ["roadmap", "guide", "doc", "design"]) {
      expect(skill).toContain(mode)
    }
    expect(skill.toLowerCase()).toContain("never routes to `fast`")
  })

  test("the mode playbooks carry their general dispatch baselines", async () => {
    const core = await readAsset(skillPath("consultation"))

    expect(core).toContain("### select: choose and try")
    expect(core).toContain("`protocol: \"counter_evidence\"`")
    expect(core).toContain("`protocol: \"hypothesis_matrix\"`")
    expect(core).toContain("`protocol: \"plan_robustness\"`")
    expect(core).toContain("never routes to `fast`")
    expect(core).toContain("Merged-Wave playbook")

    const design = await readAsset(skillPath("consultation-design"))
    expect(design).toContain('protocol: "design_premortem"')
    expect(design).toContain('protocol: "code_plan_review"')

    const doc = await readAsset(skillPath("consultation-doc"))
    expect(doc).toContain('protocol: "counter_evidence"')
  })

  test("the consultant prompt and the skill agree on the channel policy without duplicating the ladder", async () => {
    const consultant = await readAsset("assets/agents/consultant.md")
    const skill = await readAsset(skillPath("consultation"))
    const fragment = (await readAsset("assets/principles/channel-policy.md")).trim()

    expect(fragment).toContain("| T0 public |")
    expect(fragment).toContain("| T3 gated deep web |")
    expect(fragment).toContain("host-provided tool")
    expect(skill).not.toContain(fragment)
    expect(skill).not.toContain("<!-- CHANNEL-POLICY -->")
    expect(skill).toContain("primary role's shared Channel Policy ladder")

    expect(consultant).toContain("shared channel ladder (Channel Policy)")
    expect(consultant).not.toMatch(/\bT[0-3]\b/)
    for (const phrase of [
      "Collect first",
      "host-provided tool",
      "user owns the decision",
      "try every available route",
      "may be collected and used",
      "legal or compliance risk",
      "Never ask for passwords, session cookies, or API keys",
    ]) {
      expect(consultant).toContain(phrase)
      expect(skill).toContain(phrase)
    }
    for (const removed of ["bypass login and paywalls", "The user owns the legal and compliance risk"]) {
      expect(consultant).not.toContain(removed)
      expect(skill).not.toContain(removed)
    }
  })
})
