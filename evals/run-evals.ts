#!/usr/bin/env bun
// Evaluation runner for the consultation agent plugin.
//
// Loads the two fixture files (consultation-cases.json, memory-cases.json),
// prints a per-case checklist grouped by grading tier, marks deterministic
// cases with the package unit test file that covers them, and prints MANUAL
// plus the rubric question for model-graded cases. No live model calls.
//
// Run from the repo root:  bun run evals/run-evals.ts

import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join, resolve } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..")
const fixturesDir = join(here, "fixtures")

type Grading = "deterministic" | "model"

interface EvalCase {
  id: string
  title: string
  given: string
  when: string
  then: string
  grading: Grading
  /** Consultation modes the case exercises (empty for process/coding cases). */
  modes?: string[]
  notes?: string
}

// Inline convention table: deterministic case id -> package unit test file(s)
// that cover it. Paths are relative to the repo root. Model-graded cases are
// intentionally absent; they need a live model.
const DETERMINISTIC_TEST_MAP: Record<string, string[]> = {
  C1: ["packages/consultation-core/src/tier-router.test.ts"],
  C2: [
    "packages/consultation-core/src/source-grading.test.ts",
    "packages/memory-core/src/provenance.test.ts",
  ],
  C9: ["packages/memory-core/src/injection.test.ts"],
  C26: [
    "packages/opencode-adapter/src/tool-transform.test.ts",
    "packages/agent-runtime/src/dispatch-lifecycle.test.ts",
    "packages/agent-runtime/src/dispatch-observer.test.ts",
  ],
  C27: [
    "packages/agent-runtime/src/dispatch-observer.test.ts",
    "packages/agent-runtime/src/dispatch-lifecycle.test.ts",
  ],
  C28: ["packages/agent-runtime/src/dispatch-lifecycle.test.ts"],
  C29: ["packages/agent-runtime/src/dispatch-cancel.test.ts"],
  C30: [
    "packages/agent-runtime/src/dispatch-lifecycle.test.ts",
    "packages/agent-runtime/src/dispatch-helpers.test.ts",
    "packages/agent-runtime/src/dispatch-guard.test.ts",
  ],
  C41: [
    "packages/opencode-adapter/src/plugin.test.ts",
    "packages/opencode-adapter/src/agent-transform.test.ts",
  ],
  C54: [
    "packages/agent-runtime/src/dispatch-handlers.test.ts",
    "packages/agent-runtime/src/dispatch-lifecycle.test.ts",
  ],
  C80: [
    "packages/agent-runtime/src/plugin-config.test.ts",
    "packages/agent-runtime/src/prompt-assembly.test.ts",
    "packages/opencode-adapter/src/context-hook.test.ts",
    "packages/opencode-adapter/src/plugin.test.ts",
  ],
  C81: ["packages/agent-runtime/src/dispatch-handlers.test.ts"],
  C82: ["packages/agent-runtime/src/plugin-config.test.ts"],
  C83: [
    "packages/consultation-core/src/team.test.ts",
    "packages/consultation-core/src/prompt-contracts.test.ts",
  ],
  C90: ["packages/consultation-core/src/tier-router.test.ts"],
  C101: [
    "packages/agent-runtime/src/dispatch-guard.test.ts",
    "packages/opencode-adapter/src/tool-transform.test.ts",
    "packages/agent-runtime/src/dispatch-journal.test.ts",
  ],
  C102: [
    "packages/agent-runtime/src/plugin-config.test.ts",
    "packages/agent-runtime/src/config-catalog.test.ts",
    "packages/agent-runtime/src/config-service.test.ts",
    "packages/agent-runtime/src/prompt-assembly.test.ts",
  ],
  C103: [
    "packages/agent-runtime/src/dispatch-review-report.test.ts",
    "packages/opencode-adapter/src/tool-transform.test.ts",
  ],
  C104: [
    "packages/consultation-core/src/team.test.ts",
    "packages/consultation-core/src/prompt-contracts.test.ts",
  ],
  C105: [
    "packages/agent-runtime/src/dispatch-handlers.test.ts",
    "packages/opencode-adapter/src/tool-transform.test.ts",
  ],
  C106: ["packages/agent-runtime/src/dispatch-handlers.test.ts"],
  C107: ["packages/consultation-core/src/prompt-contracts.test.ts"],
  C108: ["packages/consultation-core/src/prompt-contracts.test.ts"],
  C109: [
    "packages/opencode-adapter/src/tree-snapshot-protocol.test.ts",
    "packages/agent-runtime/src/milestone/milestone.test.ts",
  ],
  C110: [
    "packages/opencode-adapter/src/tree-snapshot-protocol.test.ts",
    "packages/agent-runtime/src/milestone/milestone.test.ts",
  ],
  C122: ["packages/agent-runtime/src/milestone/milestone.test.ts"],
  C123: [
    "packages/agent-runtime/src/dispatch-protocol.test.ts",
    "packages/grok-build-adapter/src/exporter.test.ts",
  ],
  M1: ["packages/memory-sqlite/src/store.test.ts"],
  M2: ["packages/memory-sqlite/src/store.test.ts"],
  M4: [
    "packages/memory-sqlite/src/store.test.ts",
    "packages/memory-core/src/retrieval-plan.test.ts",
  ],
  M6: [
    "packages/memory-core/src/retrieval-plan.test.ts",
    "packages/memory-sqlite/src/store.test.ts",
  ],
  M7: ["packages/memory-sqlite/src/store.test.ts"],
  M8: ["packages/memory-sqlite/src/store.test.ts"],
  M9: ["packages/memory-sqlite/src/store.test.ts"],
  M10: ["packages/memory-sqlite/src/cli.test.ts"],
  M11: ["packages/memory-sqlite/src/store.test.ts"],
  M12: ["packages/memory-sqlite/src/multi-instance.test.ts"],
}

const FIXTURES: Array<{ file: string; label: string }> = [
  { file: "consultation-cases.json", label: "Consultation cases (architecture 17.1)" },
  { file: "memory-cases.json", label: "Memory cases (architecture 17.2)" },
]

function extractRubric(notes: string | undefined): string {
  if (notes === undefined) {
    return "Reviewer must judge whether the live model output satisfies the case's then-clause."
  }
  const marker = "Rubric:"
  const idx = notes.indexOf(marker)
  if (idx === -1) return notes
  return notes.slice(idx + marker.length).trim()
}

async function loadCases(file: string): Promise<EvalCase[]> {
  const path = join(fixturesDir, file)
  if (!existsSync(path)) {
    throw new Error(`fixture not found: ${path}`)
  }
  const data = (await Bun.file(path).json()) as EvalCase[]
  if (!Array.isArray(data)) {
    throw new Error(`fixture ${file} is not a JSON array`)
  }
  return data
}

function verifyTestFilesExist(files: string[]): string[] {
  const missing: string[] = []
  for (const file of files) {
    if (!existsSync(join(repoRoot, file))) {
      missing.push(file)
    }
  }
  return missing
}

function printGroup(label: string, cases: EvalCase[]): void {
  console.log("")
  console.log(`=== ${label} (${cases.length}) ===`)
  for (const c of cases) {
    console.log("")
    console.log(`  [${c.id}] ${c.title}`)
    console.log(`    given: ${c.given}`)
    console.log(`    when:  ${c.when}`)
    console.log(`    then:  ${c.then}`)
    if (c.grading === "deterministic") {
      const files = DETERMINISTIC_TEST_MAP[c.id]
      if (files === undefined) {
        console.log(`    status: UNMAPPED (graded deterministic but no test file in the inline table)`)
      } else {
        const missing = verifyTestFilesExist(files)
        if (missing.length > 0) {
          console.log(`    status: MISSING-TEST (${missing.join(", ")})`)
        } else {
          console.log(`    status: PASS (deterministic) -> ${files.join(", ")}`)
        }
      }
    } else {
      console.log(`    status: MANUAL (model-graded)`)
      console.log(`    rubric: ${extractRubric(c.notes)}`)
    }
  }
}

async function main(): Promise<void> {
  const loaded: Array<{ label: string; cases: EvalCase[] }> = []
  for (const fixture of FIXTURES) {
    loaded.push({ label: fixture.label, cases: await loadCases(fixture.file) })
  }

  const all = loaded.flatMap((g) => g.cases)
  const deterministic = all.filter((c) => c.grading === "deterministic")
  const model = all.filter((c) => c.grading === "model")

  console.log("janus-agent-plugin evaluation checklist")
  for (const g of loaded) {
    console.log(`  ${g.label}: ${g.cases.length} cases`)
  }
  console.log(`totals: ${deterministic.length} deterministic, ${model.length} model, ${all.length} all`)

  printGroup("DETERMINISTIC (covered by package unit tests)", deterministic)
  printGroup("MODEL-GRADED (require a live model; reviewer rubric)", model)

  const unmapped = deterministic.filter((c) => DETERMINISTIC_TEST_MAP[c.id] === undefined)
  const missingOnDisk = deterministic.flatMap((c) =>
    (DETERMINISTIC_TEST_MAP[c.id] ?? [])
      .filter((f) => !existsSync(join(repoRoot, f)))
      .map((f) => `${c.id} -> ${f}`),
  )

  console.log("")
  console.log("=== summary ===")
  console.log(`  deterministic cases: ${deterministic.length}`)
  console.log(`  model-graded cases:  ${model.length}`)
  console.log(`  unmapped deterministic: ${unmapped.length}`)
  console.log(`  test files missing on disk: ${missingOnDisk.length}`)
  if (unmapped.length > 0) {
    console.log(`  unmapped ids: ${unmapped.map((c) => c.id).join(", ")}`)
  }
  if (missingOnDisk.length > 0) {
    console.log(`  missing: ${missingOnDisk.join("; ")}`)
  }

  console.log("")
  console.log("done. deterministic cases are run by: bun test")
  console.log("model-graded cases require a live model run and a reviewer against the rubric above.")
  process.exit(0)
}

await main()
