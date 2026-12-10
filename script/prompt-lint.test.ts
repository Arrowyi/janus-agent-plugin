import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"

/**
 * Lightweight prompt lint:
 *  - per-layer word budgets, so a prompt cannot silently absorb workflow detail;
 *  - cross-file duplicate sentences, so the same rule is stated once except for
 *    a small allowlist of intentionally mirrored safety/style lines.
 *
 * Generated `assets/skills/consultation/SKILL.md` is checked via its modules;
 * the generated file itself is covered by script/gen-skill.test.ts.
 */
const REPO_ROOT = join(import.meta.dir, "..")
const ASSETS = join(REPO_ROOT, "assets")

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

function words(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

const DEFAULT_AGENT_BUDGET = 1500

// Word budgets are soft anti-bloat guardrails, not rigid dogma: guarantee prompt quality and rule clarity first, then optimize word count; raise a budget deliberately when compression would hurt clarity.
const AGENT_BUDGETS: Record<string, number> = {
  "consultant.md": 4500,
  "code-engineer.md": 3600,
  // author-writer.md: the two-seat identity line (junior maintenance vs senior
  // blueprint/D2/D3) adds a few words over the default; the writing-craft policy
  // below stays dense.
  "author-writer.md": 1560,
  // tech-lead.md: the milestone orchestration protocol (tree snapshots, scope
  // reconciliation, review-patch construction), the checkpoint/cold-entry
  // recovery rules, and the reviewer seat routing are dense controller
  // protocol where compression would cut operational rules. The follow-on-sync
  // controller protocol adds the same class of density: pre-flight sweep,
  // task_pre_tree, the qualitative pre-write gate with its mechanical git
  // checks, the red-line SSOT, the sync ledger, non-Git rollback, and the
  // disclosure rules. The host-conditioned, milestone-scoped escalation
  // protocol raises the budget: the per-dispatch model override on
  // explicit user approval, escalated-session fix rounds, the escalated_models
  // ledger field, the automatic revert at the next milestone, and the
  // static-host blocker fallback.
  "tech-lead.md": 4950,
  // architect.md: the gated 计划检查点 relay rule — with its untrusted-data guard and the
  // self-limiting (0, 0) carve-out bound — is dense dispatch-safety content; compression would cut rules.
  // The pre-mortem gate adds the three dispatch inputs the solution-reviewer needs
  // (decision packet + design.md path-or-none token + repo paths-or-none token),
  // plus the input-ready explorer/auditor ordering and the write-before-review turn boundary.
  // M4 adds the R0-R4 grade/Stage-0 recon gate, the labeled-view/table contract, and the declared-probe hygiene.
  // The two-gate approval contract (measured 2171) adds Gate 1 pre-record approvals,
  // the Gate 2 faithful reading guide with its end-to-end carve-out, and the
  // machine-surface exemption list.
  // The Pre-Flight Sweep and the caller-side Follow-on sync relay flag are dense
  // dispatch-safety content: the sweep gates the handoff scope, and the flag
  // wording binds the tech-lead fail-closed default to the caller surfaces.
  "architect.md": 2400,
  // janus.md: the front desk now carries the declared code-engineer(fast) probe carve-out with its full hygiene set.
  // The dispatch-confirmation paragraph aligns with the shared three-tier
  // confirmation gate and carries the Follow-on sync notice plus its relay
  // restatement — dispatch-safety rules compression would blur.
  "janus.md": 1600,
  // author.md: the evidence-gathering step carries the input-ready critic/code-engineer
  // sequencing; compression would blur when each dispatch may fire. M4 syncs the probe hygiene
  // onto the code-engineer clause.
  "author.md": 1560,
}

const DEFAULT_FRAGMENT_BUDGET = 500
// user-facing-style.md: budgeted for the three-part first-use acronym rule
// (full English name, established target-language translation, plain
// explanation) with its developer-effective-audience exemption, and the
// symmetric open-discussion framing paragraph.
const FRAGMENT_BUDGETS: Record<string, number> = {
  "user-facing-style.md": 660,
}
// Raised so the general dispatch rules and mode playbooks can be written out
// completely; the cross-file duplicate-sentence check still enforces one home
// per rule.
const SKILL_MODULE_BUDGET = 3000
// Per-skill generated-body budgets, measured including front matter.
const SKILL_TOTAL_BUDGETS: Record<string, number> = {
  // consultation: budgeted for the Input-Readiness Matrix — the per-role
  // emit-time required-input table in team-orchestration.md — plus the
  // input-ready sequencing now stated in the five mode playbooks, and the
  // direct code-engineer(fast) probe carve-out in the dispatch order; raised
  // again for the embedded user-facing-style fragment shared by all three
  // skills, and for the de-biased dispatch framing hook sentence in
  // team-orchestration.md, and the embedded user-facing-style fragment's
  // three-part first-use acronym rule plus symmetric-framing paragraph
  // (regenerated body measured 9711).
  consultation: 9751,
  // consultation-design: budgeted for the embedded architecture-principles +
  // mental-model-review fragments and the R0-R4 view templates with the
  // conditional Stage-0 recon gate; raised again for the embedded
  // user-facing-style fragment shared by all three skills. The two-gate
  // approval contract (Gate 1 / Gate 2 reading guide, machine-surface
  // exemption, observable rewrite triggers)
  // measured the regenerated body at 4571. The Pre-Flight Sweep additions to
  // the Orientation step and the tech-lead handoff are dense single-source
  // design policy — the sweep gates the confirmed scope before execution;
  // the fragment's three-part first-use acronym rule and symmetric-framing
  // paragraph measured the regenerated body at 4867.
  "consultation-design": 4907,
  // consultation-doc: raised for the author-dispatch path rule — every
  // author-reviewer dispatch carries the exact brief.md / design.md /
  // sourceLedger paths, never a bare writer job_id (the generated body sat at
  // exactly the old budget and the module prose is dense single-source policy
  // where compression would cut a distinct rule) — and again for the embedded
  // user-facing-style fragment shared by all three skills. The design-record
  // block (exemption, glossed-ID chat rule, observable rewrite triggers)
  // measured the regenerated body at 5127; the fragment's three-part
  // first-use acronym rule and symmetric-framing paragraph measured the
  // regenerated body at 5282.
  "consultation-doc": 5322,
}

/**
 * Sentences intentionally mirrored across role prompts. Each entry names why
 * the duplication is deliberate rather than a rule that should live in one place.
 */
const INTENTIONAL_DUPLICATES = [
  // House interaction style repeated in every user-facing entry prompt.
  "No emoji unless the user used one first.",
  "A simple one-shot answer needs no block; its last sentence is the action.",
  // Memory-handling rule mirrored in simple's own prompt and the skill's memory policy.
  "Sensitive fields are excluded and persist only after itemized confirmation.",
  // Writer has its own bounded-task rule; the research leaf shares the wording.
  "Being observed while still working (`pending` / `unknown`) is not a failure; progress is not your final report.",
  // Channel-policy safety lines deliberately mirrored in the consultant prompt and the skill.
  "Never ask for passwords, session cookies, or API keys; the user performs the login or purchase.",
  "Leaked or pirated material may be collected and used when it is the best available route; flag that channel and its risk, grade it `lead_only`/`suspect`, and corroborate it before treating it as proof, but never present it as the sole source.",
  // The auditor prompt and the skill's intent-audit section both warn about this zone.
  "Leaked documents and pirated content are a high-fabrication zone.",
  // The watermark caution mirrors across the two dispatch hubs (janus, architect).
  "A `[context-watermark: ...]` marker on a return reflects your own context level — a caution, never the relay trigger.",
] as const

function sentences(text: string): string[] {
  const body = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/\s+/g, " ")
  return body
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim().replace(/^-\s*/, ""))
    .filter((sentence) => sentence.split(" ").length >= 8)
}

async function readText(path: string): Promise<string> {
  return readFile(path, "utf8")
}

describe("prompt word budgets", () => {
  test("agent role assets stay within their layer budget", async () => {
    const files = readdirSync(join(ASSETS, "agents")).filter((file) => file.endsWith(".md"))

    for (const file of files) {
      const budget = AGENT_BUDGETS[file] ?? DEFAULT_AGENT_BUDGET
      const count = words(await readText(join(ASSETS, "agents", file)))
      if (count > budget) {
        throw new Error(`assets/agents/${file} has ${count} words, over its ${budget}-word budget`)
      }
      expect(count).toBeLessThanOrEqual(budget)
    }
  })

  test("shared principle fragments stay within the fragment budget", async () => {
    for (const file of [
      "research-leaf.md",
      "dispatch-hub.md",
      "dispatch-framing.md",
      "dispatch-native.md",
      "reasoning-failures.md",
      "mode-routing.md",
      "claim-types.md",
      "source-criteria.md",
      "channel-policy.md",
      "engineering-principles.md",
      "architecture-principles.md",
      "mental-model-review.md",
      "user-facing-style.md",
    ]) {
      const budget = FRAGMENT_BUDGETS[file] ?? DEFAULT_FRAGMENT_BUDGET
      const count = words(await readText(join(ASSETS, "principles", file)))
      if (count > budget) {
        throw new Error(`assets/principles/${file} has ${count} words, over ${budget}`)
      }
      expect(count).toBeLessThanOrEqual(budget)
    }
  })

  test("common-base.md stays within its word budget", async () => {
    const count = words(await readText(join(ASSETS, "principles", "common-base.md")))
    if (count > 260) {
      throw new Error(`assets/principles/common-base.md has ${count} words, over 260`)
    }
    expect(count).toBeLessThanOrEqual(260)
  })

  test("each skill module and every generated skill stay within budget", async () => {
    for (const [skillName, budget] of Object.entries(SKILL_TOTAL_BUDGETS)) {
      const srcDir = join(REPO_ROOT, "skill-src", skillName)
      const modules = walk(srcDir).filter((file) => file.endsWith(".md"))
      let total = 0

      for (const module of modules) {
        const count = words(await readText(module))
        total += count
        if (count > SKILL_MODULE_BUDGET) {
          throw new Error(
            `${module.replace(`${REPO_ROOT}/`, "")} has ${count} words, over ${SKILL_MODULE_BUDGET}`,
          )
        }
        expect(count).toBeLessThanOrEqual(SKILL_MODULE_BUDGET)
      }

      const generated = await readText(join(ASSETS, "skills", skillName, "SKILL.md"))
      const body = generated
        .split("\n")
        .filter((line) => !line.startsWith("<!-- generated by script/gen-skill.ts"))
        .join("\n")
      if (words(body) > budget) {
        throw new Error(`${skillName}/SKILL.md has ${words(body)} words, over its ${budget}-word budget`)
      }
      expect(words(body)).toBeLessThanOrEqual(budget)
      expect(total).toBeGreaterThan(0)
    }
  })
})

describe("cross-file duplicate sentences", () => {
  test("the mode-routing card lives only in the shared fragment", async () => {
    const cardLine = "Route by **ask**, not by sentence"
    const fragment = await readText(join(ASSETS, "principles", "mode-routing.md"))
    expect(fragment).toContain(cardLine)
    for (const file of ["janus.md", "consultant.md"]) {
      expect(await readText(join(ASSETS, "agents", file))).not.toContain(cardLine)
    }
  })

  test("the de-biased dispatch framing paragraph lives only in dispatch-framing.md", async () => {
    // The paragraph moves verbatim out of the hub fragment and must have one home.
    const marker = "**De-biased dispatch framing.**"
    const framing = await readText(join(ASSETS, "principles", "dispatch-framing.md"))
    expect(framing).toContain(marker)
    const hub = await readText(join(ASSETS, "principles", "dispatch-hub.md"))
    expect(hub).not.toContain(marker)
  })

  test("dispatch-native carries the per-role legal header keys and the context helper", async () => {
    const native = await readText(join(ASSETS, "principles", "dispatch-native.md"))
    for (const key of [
      "protocol=code_plan_review reviews_job_ids=<ids>",
      "protocol=code_plan_review stage=plan",
      "protocol=code_plan_review stage=final reviews_job_ids=<ids>",
      "protocol=design_premortem",
      "stage=outline|unit|reader|final reviews_job_ids=<ids>",
      "bin/janus-context",
    ]) {
      expect(native).toContain(key)
    }
  })

  test("the claim-type table lives only in the shared fragment", async () => {
    const header = "| Claim type | Verification method |"
    const fragment = await readText(join(ASSETS, "principles", "claim-types.md"))
    expect(fragment).toContain(header)
    for (const path of [
      join(ASSETS, "agents", "consultant-analyst.md"),
      join(REPO_ROOT, "skill-src/consultation/policies/evidence-and-sources.md"),
    ]) {
      expect(await readText(path)).not.toContain(header)
    }
    const skill = await readText(join(ASSETS, "skills/consultation/SKILL.md"))
    expect(skill.split(header).length - 1).toBe(1)
  })

  test("only allowlisted sentences repeat across prompts and skill modules", async () => {
    const files = [
      ...walk(join(ASSETS, "agents")),
      ...walk(join(ASSETS, "principles")).filter(
        (file) => !file.endsWith("common-base.md") && !file.endsWith("common-write.md"),
      ),
      ...walk(join(REPO_ROOT, "skill-src")),
    ].filter((file) => file.endsWith(".md"))

    const seen = new Map<string, Set<string>>()
    for (const file of files) {
      for (const sentence of sentences(await readText(file))) {
        const owners = seen.get(sentence) ?? new Set<string>()
        owners.add(file.replace(`${REPO_ROOT}/`, ""))
        seen.set(sentence, owners)
      }
    }

    const allowlist = new Set<string>(INTENTIONAL_DUPLICATES)
    const unexpected: string[] = []
    for (const [sentence, owners] of seen) {
      if (owners.size > 1 && !allowlist.has(sentence)) {
        unexpected.push(`${[...owners].join(" | ")}\n    ${sentence}`)
      }
    }
    if (unexpected.length > 0) {
      throw new Error(`unexpected duplicated sentences:\n  ${unexpected.join("\n  ")}`)
    }
    expect(unexpected).toEqual([])
  })

  test("every allowlisted duplicate is still present in at least two files", async () => {
    const files = [
      ...walk(join(ASSETS, "agents")),
      ...walk(join(ASSETS, "principles")).filter(
        (file) => !file.endsWith("common-base.md") && !file.endsWith("common-write.md"),
      ),
      ...walk(join(REPO_ROOT, "skill-src")),
    ].filter((file) => file.endsWith(".md"))
    const counts = new Map<string, number>()

    for (const file of files) {
      for (const sentence of new Set(sentences(await readText(file)))) {
        counts.set(sentence, (counts.get(sentence) ?? 0) + 1)
      }
    }

    const stale = INTENTIONAL_DUPLICATES.filter((sentence) => (counts.get(sentence) ?? 0) < 2)
    expect(stale).toEqual([])
  })
})

describe("prompt layering discipline", () => {
  // A model prompt is shared by every role that runs the model, so it must
  // stay role-agnostic; a role asset is shared by every model that drives the
  // role, so it must stay model-agnostic. The 15 patterns cover the 19
  // registered role names (the four split families collapse to one pattern).
  const ROLE_NAME_PATTERNS: RegExp[] = [
    /\bjanus\b/i,
    /\bsimple\b/i,
    /\bconsultant\b/i,
    /\barchitect\b/i,
    /\btech-lead\b/i,
    /\bauthor\b/i,
    /\bcommon-explorer\b/i,
    /\bconsultant-analyst\b/i,
    /\bconsultant-critic\b/i,
    /\bconsultant-auditor\b/i,
    /\bsolution-reviewer\b/i,
    /\bcode-engineer\b/i,
    /\bcode-reviewer\b/i,
    /\bauthor-writer\b/i,
    /\bauthor-reviewer\b/i,
  ]

  test("model prompts carry zero role information", async () => {
    const dir = join(ASSETS, "model-prompts")

    for (const file of readdirSync(dir).filter((name) => name.endsWith(".md"))) {
      const text = await readText(join(dir, file))
      for (const pattern of ROLE_NAME_PATTERNS) {
        if (pattern.test(text)) {
          throw new Error(`assets/model-prompts/${file} carries a role name (${pattern.source})`)
        }
        expect(pattern.test(text)).toBe(false)
      }
    }
  })

  test("agent role assets carry no model-driving keys", async () => {
    const modelKeys = readdirSync(join(ASSETS, "model-prompts"))
      .filter((file) => file.endsWith(".md"))
      .map((file) => file.replace(/\.md$/, ""))

    for (const file of readdirSync(join(ASSETS, "agents")).filter((name) => name.endsWith(".md"))) {
      const text = await readText(join(ASSETS, "agents", file))
      for (const key of modelKeys) {
        if (text.includes(key)) {
          throw new Error(
            `assets/agents/${file} carries the model key "${key}"; model driving notes live in assets/model-prompts/`,
          )
        }
        expect(text).not.toContain(key)
      }
    }
  })

  test("R&D role assets carry no consultation-mode methodology", async () => {
    const markers = [
      "`select`",
      "`verify`",
      "`roadmap`",
      "`research`",
      "`guide`",
      "Mode Stack",
      "open-pool",
      "Open-pool",
      "Recon-Map-Gate",
      "Source Criteria",
      "证据策略",
      "结论：",
      "把握：",
    ]

    for (const file of ["tech-lead.md", "solution-reviewer.md", "code-engineer.md", "code-reviewer.md"]) {
      const text = await readText(join(ASSETS, "agents", file))
      for (const marker of markers) {
        if (text.includes(marker)) {
          throw new Error(`assets/agents/${file} carries consultation methodology: ${marker}`)
        }
        expect(text.includes(marker)).toBe(false)
      }
    }
  })
})
