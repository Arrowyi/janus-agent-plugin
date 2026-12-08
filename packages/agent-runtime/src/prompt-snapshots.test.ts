import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdirSync, rmSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import { composeRolePrompt } from "./prompt-assembly.ts"
import type { AgentRoleKey } from "./role-specs.ts"
import type { JanusPluginConfig } from "./plugin-config.ts"

/**
 * Golden-file snapshots of every fully assembled role prompt.
 *
 * Composition depends on the role asset, principle fragments, common
 * principles, runtime bindings, and the project directory; each of those is
 * pinned here so a prompt change produces a readable Markdown diff instead of
 * an opaque inline snapshot. The prompts are composed through the D5
 * `composeRolePrompt` engine in its default `"dynamic-hook"` mode, so every
 * golden must stay byte-for-byte identical with the model-adaptation marker
 * inert. Refresh intentionally with:
 *
 *   UPDATE_PROMPTS=1 bun test packages/agent-runtime/src/prompt-snapshots.test.ts
 *
 * then review every changed line against the design record before committing.
 */
const SNAPSHOT_DIR = new URL("./prompt-snapshots/", import.meta.url)
const SNAPSHOT_DIR_PATH = fileURLToPath(SNAPSHOT_DIR)

// Fixed paths keep the injected author/design/simple bindings byte-stable across
// machines. They are scratch locations under /tmp, never repo state.
const SNAPSHOT_HOME = "/tmp/janus-snapshot/home"
const SNAPSHOT_DATA_HOME = "/tmp/janus-snapshot/data"
const SNAPSHOT_LITE_WORKSPACE = `${SNAPSHOT_DATA_HOME}/janus-agent/lite`
const SNAPSHOT_PROJECT_DIR = "/tmp/janus-snapshot/project"
const SNAPSHOT_NAMESPACE = "oc-snapshot"

const SNAPSHOT_ENV: NodeJS.ProcessEnv = {
  HOME: SNAPSHOT_HOME,
  XDG_DATA_HOME: SNAPSHOT_DATA_HOME,
}

/** Golden file name and the role key it snapshots. */
const ROLE_TARGETS: readonly { golden: string; role: AgentRoleKey }[] = [
  { golden: "janus", role: "janus" },
  { golden: "simple", role: "simple" },
  { golden: "consultant", role: "consultant" },
  { golden: "architect", role: "architect" },
  { golden: "tech-lead", role: "tech-lead" },
  { golden: "code-engineer-junior", role: "code-engineer-junior" },
  { golden: "code-engineer-senior", role: "code-engineer-senior" },
  { golden: "author", role: "author" },
  { golden: "common-explorer", role: "common-explorer" },
  { golden: "consultant-analyst", role: "consultant-analyst" },
  { golden: "consultant-critic", role: "consultant-critic" },
  { golden: "consultant-auditor", role: "consultant-auditor" },
  { golden: "code-reviewer-junior", role: "code-reviewer-junior" },
  { golden: "code-reviewer-senior", role: "code-reviewer-senior" },
  { golden: "solution-reviewer", role: "solution-reviewer" },
  { golden: "author-writer-junior", role: "author-writer-junior" },
  { golden: "author-writer-senior", role: "author-writer-senior" },
  { golden: "author-reviewer-junior", role: "author-reviewer-junior" },
  { golden: "author-reviewer-senior", role: "author-reviewer-senior" },
]

function makeConfig(): JanusPluginConfig {
  return {
    install_skill: true,
    install_commands: true,
    memory_enabled: true,
    janus_agent: "janus",
    janus_enabled: true,
    simple_agent: "simple",
    simple_enabled: true,
    simple_workspace_dir: SNAPSHOT_LITE_WORKSPACE,
    consultant_agent: "consultant",
    architect_agent: "architect",
    architect_enabled: true,
    tech_lead_agent: "tech-lead",
    tech_lead_enabled: true,
    code_engineer_junior_agent: "code-engineer-junior",
    code_engineer_junior_enabled: true,
    code_engineer_senior_agent: "code-engineer-senior",
    code_engineer_senior_enabled: true,
    solution_reviewer_agent: "solution-reviewer",
    solution_reviewer_enabled: true,
    author_agent: "author",
    author_enabled: true,
    common_explorer_agent: "common-explorer",
    common_explorer_enabled: true,
    consultant_analyst_agent: "consultant-analyst",
    consultant_analyst_enabled: true,
    consultant_critic_agent: "consultant-critic",
    consultant_critic_enabled: true,
    consultant_auditor_agent: "consultant-auditor",
    consultant_auditor_enabled: true,
    code_reviewer_junior_agent: "code-reviewer-junior",
    code_reviewer_junior_enabled: true,
    code_reviewer_senior_agent: "code-reviewer-senior",
    code_reviewer_senior_enabled: true,
    author_writer_junior_agent: "author-writer-junior",
    author_writer_junior_enabled: true,
    author_writer_senior_agent: "author-writer-senior",
    author_writer_senior_enabled: true,
    author_reviewer_junior_agent: "author-reviewer-junior",
    author_reviewer_junior_enabled: true,
    author_reviewer_senior_agent: "author-reviewer-senior",
    author_reviewer_senior_enabled: true,
    writer_docs_roots: ["userdoc"],
    subagent_steps: 200,
  }
}

async function assembleAll(): Promise<Map<string, string>> {
  const pluginConfig = makeConfig()

  const prompts = new Map<string, string>()
  for (const target of ROLE_TARGETS) {
    const prompt = await composeRolePrompt({
      role: target.role,
      pluginConfig,
      namespace: SNAPSHOT_NAMESPACE,
      directory: SNAPSHOT_PROJECT_DIR,
      env: SNAPSHOT_ENV,
    })
    prompts.set(target.golden, prompt)
  }
  return prompts
}

function firstDifference(expected: string, actual: string): string {
  const expectedLines = expected.split("\n")
  const actualLines = actual.split("\n")
  const length = Math.max(expectedLines.length, actualLines.length)
  for (let index = 0; index < length; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return `first difference at line ${index + 1}\n  golden: ${JSON.stringify(expectedLines[index])}\n  actual: ${JSON.stringify(actualLines[index])}`
    }
  }
  return "no line-level difference (trailing newline mismatch)"
}

const update = process.env.UPDATE_PROMPTS === "1"
let assembled: Map<string, string>

describe("assembled role prompt snapshots", () => {
  beforeAll(async () => {
    mkdirSync(SNAPSHOT_DIR_PATH, { recursive: true })
    assembled = await assembleAll()
  })

  afterAll(() => {
    rmSync("/tmp/janus-snapshot", { recursive: true, force: true })
  })

  it("assembles every role deterministically", async () => {
    // given — composition reads the asset tree, the model library, and the config
    // when — a second composition runs in the same process
    const second = await assembleAll()

    // then — order and bytes are stable
    expect([...second.keys()]).toEqual([...assembled.keys()])
    for (const [golden, prompt] of assembled) {
      expect(second.get(golden)).toBe(prompt)
    }
  })

  for (const target of ROLE_TARGETS) {
    it(`matches the ${target.golden} golden prompt`, async () => {
      // given
      const prompt = assembled.get(target.golden)
      if (prompt === undefined) throw new Error(`no assembled prompt for ${target.golden}`)
      const goldenPath = fileURLToPath(new URL(`${target.golden}.md`, SNAPSHOT_DIR))

      // when
      if (update) {
        await writeFile(goldenPath, prompt, "utf8")
        return
      }
      let golden: string
      try {
        golden = await readFile(goldenPath, "utf8")
      } catch {
        throw new Error(
          `missing golden ${goldenPath}; generate it with UPDATE_PROMPTS=1 bun test packages/agent-runtime/src/prompt-snapshots.test.ts`,
        )
      }

      // then — the composed prompt must match the reviewed golden exactly
      if (prompt !== golden) {
        throw new Error(
          `${target.golden} prompt differs from ${goldenPath}: ${firstDifference(golden, prompt)}`,
        )
      }
      expect(prompt).toBe(golden)
    })
  }
})
