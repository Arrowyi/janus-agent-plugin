import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { computeProjectId, type JournalStore } from "@janus-agent/agent-runtime"

import { appendBoundedErrorLog } from "./hook-errors.ts"
import {
  correlationPath,
  readCorrelation,
  writeCorrelation,
  type CorrelationRecord,
} from "./hook-correlation.ts"
import {
  buildGrokJobSpec,
  createGrokJournalStore,
  grokJournalFilePath,
  persistJobSpec,
  readJobSpec,
} from "./hook-journal.ts"
import { HOLD_MAX_AGE_MS } from "./hook-hold.ts"
import { GROK_ERROR_LOG_CAP_BYTES, GROK_JOURNAL_RETENTION_MS, resolveGrokErrorLogPath, sha256Hex } from "./hook-paths.ts"
import {
  runGrokHookEntry,
  runGrokHookEvent,
  type GrokHookOutput,
  type GrokHookRunnerOptions,
} from "./hook-runner.ts"
import { jobSpecsOf, runGrokSweep } from "./hook-sweep.ts"
import {
  agentStart,
  agentStop,
  createHookTestEnv,
  insideTool,
  loadReplaySteps,
  taskPost,
  taskPre,
  type HookTestEnv,
} from "./hook-test-support.ts"

const NOW = Date.now()

interface Harness {
  readonly test: HookTestEnv
  readonly store: JournalStore
  readonly options: (overrides?: Partial<GrokHookRunnerOptions>) => GrokHookRunnerOptions
  readonly handle: (payload: unknown, argv?: readonly string[]) => Promise<GrokHookOutput>
  readonly journalFile: (jobID: string) => string
  readonly correlation: (toolUseID: string) => ReturnType<typeof readCorrelation>
}

function harness(config?: unknown): Harness {
  const test = createHookTestEnv(config)
  const store = createGrokJournalStore(test.env)
  return {
    test,
    store,
    options: (overrides = {}) => ({ env: test.env, now: () => NOW, journal: store, ...overrides }),
    handle: (payload, argv = []) => runGrokHookEvent(payload, argv, { env: test.env, now: () => NOW, journal: store }),
    journalFile: (jobID) => grokJournalFilePath(test.env, test.workspace, jobID).file,
    correlation: (toolUseID) => readCorrelation(test.activeRoot, test.projectID, toolUseID),
  }
}

function expectDenyBoth(output: GrokHookOutput): void {
  expect(output.permission).toBe("deny")
  expect(typeof output.user_message).toBe("string")
  expect(typeof output.agent_message).toBe("string")
  expect((output.user_message ?? "").length).toBeGreaterThan(0)
  expect((output.agent_message ?? "").length).toBeGreaterThan(0)
}

async function runTechLeadChain(h: Harness, toolUseID = "tu-tech"): Promise<void> {
  expect((await h.handle(taskPre({ toolUseID, subagentType: "janus-tech-lead", workspace: h.test.workspace }))).permission).toBe("allow")
  expect(
    (await h.handle(agentStart({ toolCallID: toolUseID, subagentType: "janus-tech-lead", workspace: h.test.workspace })))
      .permission,
  ).toBe("allow")
}

const noSweep = async () => ({
  skipped: true,
  activeDeleted: [],
  journalDeleted: [],
  journalDeletionSkipped: false,
})

/** Seed one authoritative code-engineer-junior root journal. */
async function seedEngineerRoot(h: Harness, jobID: string): Promise<void> {
  expect(
    (
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID,
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID,
          role: "code-engineer-junior",
          agentName: "janus-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: jobID,
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })
    ).status,
  ).toBe("written")
}

/** Run one full resume registration → start → completion cycle. */
async function completeResume(h: Harness, toolUseID: string, rootID: string): Promise<GrokHookOutput> {
  const options = h.options({ runSweep: noSweep })
  expect(
    (
      await runGrokHookEvent(
        taskPre({
          toolUseID,
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          resume: rootID,
        }),
        [],
        options,
      )
    ).permission,
  ).toBe("allow")
  expect(
    (
      await runGrokHookEvent(
        agentStart({
          toolCallID: toolUseID,
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        options,
      )
    ).permission,
  ).toBe("allow")
  return runGrokHookEvent(
    {
      ...agentStop({
        subagentType: "janus-code-engineer-junior",
        subagentID: `sa-${toolUseID}`,
        childConversationID: rootID,
        workspace: h.test.workspace,
        model: "glm-5.3-flash",
      }),
      tool_use_id: toolUseID,
    },
    [],
    options,
  )
}

describe("hook runner — main entry", () => {
  it("fails closed on empty stdin without hanging", async () => {
    const result = await runGrokHookEntry({ argv: [], readStdin: async () => "" })
    expect(result.exitCode).toBe(0)
    expectDenyBoth(result.output)
  })

  it("fails closed on an unparseable payload", async () => {
    const result = await runGrokHookEntry({ argv: [], readStdin: async () => "{ not json" })
    expect(result.exitCode).toBe(0)
    expectDenyBoth(result.output)
  })

  it("honors --foreign-only at the entry level and records kind foreign", async () => {
    const h = harness()
    try {
      const payload = agentStart({
        toolCallID: "tu-foreign-entry",
        subagentType: "general-purpose",
        workspace: h.test.workspace,
      })
      const result = await runGrokHookEntry({
        argv: ["--foreign-only"],
        readStdin: async () => JSON.stringify(payload),
        options: h.options(),
      })
      expect(result.output.permission).toBe("allow")
      const correlation = await h.correlation("tu-foreign-entry")
      expect(correlation?.kind).toBe("foreign")
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — subagentStart", () => {
  it("allows a pinned janus seat and records the canonical role", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      const correlation = await h.correlation("tu-tech")
      expect(correlation?.kind).toBe("janus")
      expect(correlation?.role).toBe("tech-lead")
      expect(correlation?.model).toBe("glm-5.3")
    } finally {
      h.test.cleanup()
    }
  })

  it("fails closed on auto-smart, auto, inherit and an unmapped strict model", async () => {
    const h = harness()
    try {
      for (const model of ["auto-smart", "auto", "inherit", "deepseek-v4.1-flash"]) {
        const output = await h.handle(
          agentStart({ toolCallID: `tu-${model}`, subagentType: "janus-tech-lead", workspace: h.test.workspace, model }),
        )
        expectDenyBoth(output)
      }
      // One unpinned member of the reported pair is enough to fail closed.
      expectDenyBoth(
        await h.handle(
          agentStart({
            toolCallID: "tu-mixed",
            subagentType: "janus-tech-lead",
            workspace: h.test.workspace,
            model: "glm-5.3",
            subagentModel: "auto-smart",
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("rejects resume model drift and an unverifiable resume", async () => {
    const h = harness()
    try {
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID: "agent-root",
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-root",
          role: "code-engineer-junior",
          agentName: "janus-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "agent-root",
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-resume",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-root",
            }),
          )
        ).permission,
      ).toBe("allow")

      expectDenyBoth(
        await h.handle(
          agentStart({
            toolCallID: "tu-resume",
            subagentType: "janus-code-engineer-junior",
            workspace: h.test.workspace,
            model: "glm-5.3",
          }),
        ),
      )
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-resume",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              model: "glm-5.3-flash",
            }),
          )
        ).permission,
      ).toBe("allow")

      // A resume whose root journal is gone is refused at launch (fail-closed
      // against the sweep): no correlation is written for a swept root.
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-resume-lost",
            subagentType: "janus-code-engineer-junior",
            workspace: h.test.workspace,
            resume: "agent-unknown",
          }),
        ),
      )

      // A root journal that exists without a JobSpec is launchable (the sweep
      // cannot have deleted it) but fails closed at subagentStart.
      const emptyRoot = h.journalFile("agent-empty")
      mkdirSync(join(emptyRoot, ".."), { recursive: true })
      writeFileSync(emptyRoot, "", "utf8")
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-resume-empty",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-empty",
            }),
          )
        ).permission,
      ).toBe("allow")
      expectDenyBoth(
        await h.handle(
          agentStart({
            toolCallID: "tu-resume-empty",
            subagentType: "janus-code-engineer-junior",
            workspace: h.test.workspace,
            model: "glm-5.3-flash",
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — preToolUse(Task) dispatch guards", () => {
  it("records foreign launches unconditionally", async () => {
    const h = harness()
    try {
      const output = await h.handle(
        taskPre({ toolUseID: "tu-foreign", subagentType: "general-purpose", workspace: h.test.workspace }),
      )
      expect(output.permission).toBe("allow")
      expect((await h.correlation("tu-foreign"))?.kind).toBe("foreign")
    } finally {
      h.test.cleanup()
    }
  })

  it("restricts senior coding dispatch to the tech-lead (direct-probe allow-list)", async () => {
    const h = harness()
    try {
      expectDenyBoth(
        await h.handle(
          taskPre({ toolUseID: "tu-senior-main", subagentType: "janus-code-engineer-senior", workspace: h.test.workspace }),
        ),
      )

      await runTechLeadChain(h)
      expect(
        (
          await h.handle(
            insideTool({
              parentToolCallID: "tu-tech",
              toolUseID: "tu-senior",
              toolName: "Task",
              workspace: h.test.workspace,
              toolInput: { subagent_type: "janus-code-engineer-senior", prompt: "Implement L3." },
            }),
          )
        ).permission,
      ).toBe("allow")
    } finally {
      h.test.cleanup()
    }
  })

  it("rejects a dispatched sub-session dispatching a primary coordinator (caller DAG)", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      expectDenyBoth(
        await h.handle(
          insideTool({
            parentToolCallID: "tu-tech",
            toolUseID: "tu-consultant",
            toolName: "Task",
            workspace: h.test.workspace,
            toolInput: { subagent_type: "janus-consultant", prompt: "Consult." },
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("rejects an uncorrelated subagent dispatch", async () => {
    const h = harness()
    try {
      expectDenyBoth(
        await h.handle(
          insideTool({
            parentToolCallID: "tu-unrecorded",
            toolUseID: "tu-orphan",
            toolName: "Task",
            workspace: h.test.workspace,
            toolInput: { subagent_type: "janus-code-engineer-junior", prompt: "Implement." },
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("enforces the anchored header for review seats (missing, malformed, duplicated)", async () => {
    const h = harness()
    try {
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-cr-missing",
            subagentType: "janus-code-reviewer-senior",
            workspace: h.test.workspace,
            prompt: "Review the diff.",
          }),
        ),
      )
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-cr-stage",
            subagentType: "janus-code-reviewer-senior",
            workspace: h.test.workspace,
            prompt: "[janus-dispatch: protocol=code_plan_review stage=final reviews_job_ids=ce-1]\nReview.",
          }),
        ),
      )
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-cr-dupe",
            subagentType: "janus-code-reviewer-senior",
            workspace: h.test.workspace,
            prompt:
              "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1]\n" +
              "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1]\nReview.",
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("enforces the review-seat guard against the reviewed journals", async () => {
    const h = harness()
    try {
      for (const [jobID, model] of [
        ["ce-glm", "glm-5.3-flash"],
        ["ce-claude", "claude-haiku-5-5"],
      ] as const) {
        await persistJobSpec(h.store, {
          env: h.test.env,
          jobID,
          directory: h.test.workspace,
          spec: buildGrokJobSpec({
            jobID,
            role: "code-engineer-senior",
            agentName: "janus-code-engineer-senior",
            model,
            prompt: "",
            parentID: jobID,
            directory: h.test.workspace,
            createdAt: 1,
          }),
        })
      }
      const reviewed = (jobID: string): string =>
        `[janus-dispatch: protocol=code_plan_review reviews_job_ids=${jobID}]\nReview the diff.`

      // Same family as the reviewed job: denied at subagentStart.
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-conflict",
              subagentType: "janus-code-reviewer-senior",
              workspace: h.test.workspace,
              prompt: reviewed("ce-glm"),
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      expectDenyBoth(
        await h.handle(
          agentStart({
            toolCallID: "tu-conflict",
            subagentType: "janus-code-reviewer-senior",
            workspace: h.test.workspace,
            model: "glm-5.3",
          }),
        ),
      )

      // A different family passes.
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-ok",
              subagentType: "janus-code-reviewer-senior",
              workspace: h.test.workspace,
              prompt: reviewed("ce-glm"),
              model: "claude-sonnet-5-5",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-ok",
              subagentType: "janus-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "claude-sonnet-5-5",
            }),
          )
        ).permission,
      ).toBe("allow")

      // requireExplicitAuthorModel: a missing caller model fails closed.
      const noReference = taskPre({
        toolUseID: "tu-no-ref",
        subagentType: "janus-code-reviewer-senior",
        workspace: h.test.workspace,
        prompt: reviewed("ce-glm"),
      })
      delete noReference.model
      expect((await h.handle(noReference)).permission).toBe("allow")
      const missingReference = await h.handle(
        agentStart({
          toolCallID: "tu-no-ref",
          subagentType: "janus-code-reviewer-senior",
          workspace: h.test.workspace,
          model: "claude-sonnet-5-5",
        }),
      )
      expectDenyBoth(missingReference)
      expect(missingReference.agent_message ?? "").toContain("referenceAuthorModel")
    } finally {
      h.test.cleanup()
    }
  })

  it("rejects a protocol the non-review role does not support", async () => {
    const h = harness()
    try {
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-proto",
            subagentType: "janus-code-engineer-junior",
            workspace: h.test.workspace,
            prompt: "[janus-dispatch: protocol=code_plan_review]\nImplement.",
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("requires the anchored header on a resume launch too", async () => {
    const h = harness()
    try {
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-resume-header",
            subagentType: "janus-code-reviewer-junior",
            workspace: h.test.workspace,
            prompt: "Review again.",
            resume: "ce-1",
          }),
        ),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("adds the advisory tech-lead watermark and fails open on a null transcript", async () => {
    const h = harness({ context_watermark: { warn_tokens: 10, hard_ceiling_tokens: 1000 } })
    try {
      const withTranscript = await h.handle(
        taskPre({
          toolUseID: "tu-wm",
          subagentType: "janus-tech-lead",
          workspace: h.test.workspace,
          transcriptPath: join(h.test.fixturesDir, "transcript-tech-lead.jsonl"),
        }),
      )
      expect(withTranscript.permission).toBe("allow")
      expect(withTranscript.additional_context ?? "").toContain("chars/2 estimate")

      const nullTranscript = await h.handle(
        taskPre({
          toolUseID: "tu-wm-null",
          subagentType: "janus-tech-lead",
          workspace: h.test.workspace,
          transcriptPath: null,
        }),
      )
      expect(nullTranscript.permission).toBe("allow")
      expect(nullTranscript.additional_context).toBeUndefined()
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — inside-subagent preToolUse", () => {
  it("passes a foreign launch untouched even on a privileged path", async () => {
    const h = harness()
    try {
      await h.handle(taskPre({ toolUseID: "tu-f", subagentType: "general-purpose", workspace: h.test.workspace }))
      const output = await h.handle(
        insideTool({
          parentToolCallID: "tu-f",
          toolUseID: "tu-f-read",
          toolName: "Read",
          workspace: h.test.workspace,
          toolInput: { file_path: join(h.test.stateRoot, "journal-grok", "x", "y.jsonl") },
        }),
      )
      expect(output.permission).toBe("allow")
    } finally {
      h.test.cleanup()
    }
  })

  it("guards a janus seat through the tool map and the Grok privileged paths", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      await h.handle(
        insideTool({
          parentToolCallID: "tu-tech",
          toolUseID: "tu-ce",
          toolName: "Task",
          workspace: h.test.workspace,
          toolInput: { subagent_type: "janus-code-engineer-junior", prompt: "Implement." },
        }),
      )
      await h.handle(
        agentStart({
          toolCallID: "tu-ce",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )

      const allow = await h.handle(
        insideTool({
          parentToolCallID: "tu-ce",
          toolUseID: "tu-ce-read",
          toolName: "Read",
          workspace: h.test.workspace,
          toolInput: { file_path: join(h.test.workspace, "src", "index.ts") },
          model: "glm-5.3-flash",
        }),
      )
      expect(allow.permission).toBe("allow")

      for (const path of [
        join(h.test.stateRoot, "journal-grok", "p", "j.jsonl"),
        join(h.test.configDir, "grok-build.jsonc"),
        join(h.test.cursorDir, "agents", "janus-tech-lead.md"),
      ]) {
        expectDenyBoth(
          await h.handle(
            insideTool({
              parentToolCallID: "tu-ce",
              toolUseID: `tu-ce-${sha256Hex(path)}`,
              toolName: "Read",
              workspace: h.test.workspace,
              toolInput: { file_path: path },
              model: "glm-5.3-flash",
            }),
          ),
        )
      }
    } finally {
      h.test.cleanup()
    }
  })

  it("denies an unmapped tool inside a read-only seat and a corrupt tool-map fail-closed", async () => {
    const h = harness()
    try {
      await writeCorrelation(h.test.activeRoot, h.test.projectID, {
        v: 1,
        kind: "janus",
        tool_use_id: "tu-cr",
        subagent_type: "janus-code-reviewer-junior",
        project_id: h.test.projectID,
        workspace: h.test.workspace,
        created_at: NOW,
        role: "code-reviewer-junior",
        model: "claude-haiku-5-5",
      } satisfies CorrelationRecord)

      expectDenyBoth(
        await h.handle(
          insideTool({
            parentToolCallID: "tu-cr",
            toolUseID: "tu-cr-tool",
            toolName: "SomeUnmappedTool",
            workspace: h.test.workspace,
            model: "claude-haiku-5-5",
          }),
        ),
      )

      mkdirSync(join(h.test.configDir), { recursive: true })
      writeFileSync(join(h.test.configDir, "grok-tool-map.json"), "{ not json", "utf8")
      const broken = await h.handle(
        insideTool({
          parentToolCallID: "tu-cr",
          toolUseID: "tu-cr-mapped",
          toolName: "Read",
          workspace: h.test.workspace,
          toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
          model: "claude-haiku-5-5",
        }),
      )
      expectDenyBoth(broken)
      expect(broken.agent_message ?? "").toContain("error state")
    } finally {
      h.test.cleanup()
    }
  })

  it("denies a missing correlation only while a live janus correlation exists (crashed-Janus + foreign coexistence)", async () => {
    const h = harness()
    try {
      // No live janus correlation: an uncorrelated inside-subagent call is allowed.
      expect(
        (
          await h.handle(
            insideTool({
              parentToolCallID: "tu-unknown",
              toolUseID: "tu-unknown-read",
              toolName: "Read",
              workspace: h.test.workspace,
              toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
            }),
          )
        ).permission,
      ).toBe("allow")

      // A live janus correlation makes the missing one fail closed.
      await writeCorrelation(h.test.activeRoot, h.test.projectID, {
        v: 1,
        kind: "janus",
        tool_use_id: "tu-live",
        subagent_type: "janus-tech-lead",
        project_id: h.test.projectID,
        workspace: h.test.workspace,
        created_at: NOW,
        role: "tech-lead",
        model: "glm-5.3",
      } satisfies CorrelationRecord)
      expectDenyBoth(
        await h.handle(
          insideTool({
            parentToolCallID: "tu-unknown",
            toolUseID: "tu-unknown-read-2",
            toolName: "Read",
            workspace: h.test.workspace,
            toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
          }),
        ),
      )

      // A crashed Janus entry older than 24h does not count as live.
      const live = correlationPath(h.test.activeRoot, h.test.projectID, "tu-live")
      const old = new Date(NOW - 25 * 3_600_000)
      const { utimesSync } = await import("node:fs")
      utimesSync(live, old, old)
      expect(
        (
          await h.handle(
            insideTool({
              parentToolCallID: "tu-unknown",
              toolUseID: "tu-unknown-read-3",
              toolName: "Read",
              workspace: h.test.workspace,
              toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
            }),
          )
        ).permission,
      ).toBe("allow")

      // A foreign subagent still launches while the stale Janus entry sits there.
      expect(
        (
          await h.handle(
            taskPre({ toolUseID: "tu-foreign-live", subagentType: "general-purpose", workspace: h.test.workspace }),
          )
        ).permission,
      ).toBe("allow")
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — double-redundant persistence", () => {
  async function startEngineer(h: Harness, toolUseID = "tu-eng"): Promise<void> {
    await runTechLeadChain(h)
    await h.handle(
      insideTool({
        parentToolCallID: "tu-tech",
        toolUseID,
        toolName: "Task",
        workspace: h.test.workspace,
        toolInput: { subagent_type: "janus-code-engineer-junior", prompt: "Implement." },
      }),
    )
    await h.handle(
      agentStart({
        toolCallID: toolUseID,
        subagentType: "janus-code-engineer-junior",
        workspace: h.test.workspace,
        model: "glm-5.3-flash",
      }),
    )
  }

  it("persists one authoritative JobSpec keyed by agentId and is idempotent", async () => {
    const h = harness()
    try {
      await startEngineer(h)
      const post = taskPost({
        toolUseID: "tu-eng",
        subagentType: "janus-code-engineer-junior",
        workspace: h.test.workspace,
        agentID: "agent-eng",
      })
      const first = await h.handle(post)
      expect(first.permission).toBe("allow")
      expect(first.additional_context ?? "").toContain("[janus-journal]")
      const second = await h.handle(post)
      expect(second.permission).toBe("allow")

      const raw = readFileSync(h.journalFile("agent-eng"), "utf8")
      const specs = jobSpecsOf(raw)
      expect(specs).toHaveLength(1)
      expect(specs[0]?.role).toBe("code-engineer-junior")
      expect(specs[0]?.model_chain).toEqual(["glm-5.3-flash"])
    } finally {
      h.test.cleanup()
    }
  })

  it("records a resume continuation under sha256(tool_use_id) and touches the root", async () => {
    const h = harness()
    try {
      await startEngineer(h)
      await h.handle(
        taskPost({
          toolUseID: "tu-eng",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          agentID: "agent-eng",
        }),
      )

      await h.handle(
        insideTool({
          parentToolCallID: "tu-tech",
          toolUseID: "tu-resume-x",
          toolName: "Task",
          workspace: h.test.workspace,
          toolInput: { subagent_type: "janus-code-engineer-junior", prompt: "Fix.", resume: "agent-eng" },
        }),
      )
      await h.handle(
        agentStart({
          toolCallID: "tu-resume-x",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )
      const stop = await h.handle(
        agentStop({
          subagentType: "janus-code-engineer-junior",
          subagentID: "sa-tu-resume-x",
          childConversationID: "agent-eng",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )
      expect(stop.permission).toBe("allow")

      const continuationID = sha256Hex("tu-resume-x")
      const continuation = jobSpecsOf(readFileSync(h.journalFile(continuationID), "utf8"))
      expect(continuation).toHaveLength(1)
      expect(continuation[0]?.continued_from).toBe("agent-eng")
      expect(continuation[0]?.session_id).toBe("agent-eng")

      // The postToolUse copy is a no-op after the subagentStop copy.
      await h.handle(
        taskPost({
          toolUseID: "tu-resume-x",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          agentID: "agent-eng",
          resume: "agent-eng",
        }),
      )
      expect(jobSpecsOf(readFileSync(h.journalFile(continuationID), "utf8"))).toHaveLength(1)
    } finally {
      h.test.cleanup()
    }
  })

  it("keeps a resume valid when a stalled sweep unlinks the canonical after registration", async () => {
    const h = harness()
    try {
      // The original root: a code-engineer-junior job on glm-5.3-flash.
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID: "agent-hold",
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-hold",
          role: "code-engineer-junior",
          agentName: "janus-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "agent-hold",
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })

      // 1) Registration at preToolUse(Task) pins the root inode before the
      // correlation exists.
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-resume-hold",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-hold",
            }),
          )
        ).permission,
      ).toBe("allow")

      // 2) A stalled sweep (it passed its checks before registration) unlinks
      // the canonical name: the hold keeps the evidence.
      unlinkSync(h.journalFile("agent-hold"))

      // 3) Resume-drift still reads the root through the hold: a drifted model
      // is denied naming the drift, the original model is allowed.
      const drift = await h.handle(
        agentStart({
          toolCallID: "tu-resume-hold",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3",
        }),
      )
      expectDenyBoth(drift)
      expect(drift.agent_message ?? "").toContain("resume model drift")
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-resume-hold",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              model: "glm-5.3-flash",
            }),
          )
        ).permission,
      ).toBe("allow")

      // 4) The review guard reads the reviewed root through the hold: a
      // same-family reviewer is rejected naming the job, a cross-family
      // reviewer passes.
      const reviewed = "[janus-dispatch: protocol=code_plan_review reviews_job_ids=agent-hold]\nReview."
      await h.handle(
        taskPre({
          toolUseID: "tu-cr-hold",
          subagentType: "janus-code-reviewer-senior",
          workspace: h.test.workspace,
          prompt: reviewed,
          model: "glm-5.3-flash",
        }),
      )
      const conflict = await h.handle(
        agentStart({
          toolCallID: "tu-cr-hold",
          subagentType: "janus-code-reviewer-senior",
          workspace: h.test.workspace,
          model: "glm-5.3",
        }),
      )
      expectDenyBoth(conflict)
      expect(conflict.agent_message ?? "").toContain("agent-hold")

      await h.handle(
        taskPre({
          toolUseID: "tu-cr-hold-ok",
          subagentType: "janus-code-reviewer-senior",
          workspace: h.test.workspace,
          prompt: reviewed,
          model: "glm-5.3-flash",
        }),
      )
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-cr-hold-ok",
              subagentType: "janus-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "claude-sonnet-5-5",
            }),
          )
        ).permission,
      ).toBe("allow")

      // 5) Completion finds the root spec through the hold, publishes the
      // continuation, restores the canonical name from the pin and keeps exactly
      // one durable backup hold through any sweep that decided to unlink earlier.
      const stop = await h.handle(
        agentStop({
          subagentType: "janus-code-engineer-junior",
          subagentID: "sa-tu-resume-hold",
          childConversationID: "agent-hold",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )
      expect(stop.permission).toBe("allow")
      const continuation = jobSpecsOf(readFileSync(h.journalFile(sha256Hex("tu-resume-hold")), "utf8"))
      expect(continuation).toHaveLength(1)
      expect(continuation[0]?.continued_from).toBe("agent-hold")
      expect(existsSync(h.journalFile("agent-hold"))).toBe(true)
      expect(jobSpecsOf(readFileSync(h.journalFile("agent-hold"), "utf8"))).toHaveLength(1)
      const heldAfterRelease = readdirSync(join(h.test.journalRoot, h.test.projectID, "holds")).filter((name) =>
        name.startsWith(`${sha256Hex("agent-hold")}.hold-${sha256Hex("tu-resume-hold")}-`),
      )
      expect(heldAfterRelease).toHaveLength(1)
    } finally {
      h.test.cleanup()
    }
  })

  it("propagates a refused hold release to the completion advisory and keeps the pinned copy", async () => {
    const h = harness()
    try {
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID: "agent-refuse",
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-refuse",
          role: "code-engineer-junior",
          agentName: "janus-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "agent-refuse",
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })
      // Registration pins the root and writes the launch correlation.
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-resume-refuse",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-refuse",
            }),
          )
        ).permission,
      ).toBe("allow")

      // A torn canonical occupies the name after the pin (foreign write).
      unlinkSync(h.journalFile("agent-refuse"))
      writeFileSync(h.journalFile("agent-refuse"), "{ not json", "utf8")

      const stop = await h.handle({
        ...agentStop({
          subagentType: "janus-code-engineer-junior",
          subagentID: "sa-tu-resume-refuse",
          childConversationID: "agent-refuse",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        tool_use_id: "tu-resume-refuse",
      })
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").toContain("[janus-journal]")
      expect(stop.additional_context ?? "").toContain("WARNING")
      expect(stop.additional_context ?? "").toContain("not released")

      // The continuation is durable, the torn bytes are untouched, the held copy
      // is retained rather than discarded.
      expect(jobSpecsOf(readFileSync(h.journalFile(sha256Hex("tu-resume-refuse")), "utf8"))).toHaveLength(1)
      expect(readFileSync(h.journalFile("agent-refuse"), "utf8")).toBe("{ not json")
      expect(readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))).toHaveLength(1)
    } finally {
      h.test.cleanup()
    }
  })

  it("surfaces a holds-directory listing failure (EACCES) as a refused release warning", async () => {
    const h = harness()
    const holdsDir = join(h.test.journalRoot, h.test.projectID, "holds")
    try {
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID: "agent-readdir",
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID: "agent-readdir",
          role: "code-engineer-junior",
          agentName: "janus-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "agent-readdir",
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })
      const options = h.options({ runSweep: noSweep })
      expect(
        (
          await runGrokHookEvent(
            taskPre({
              toolUseID: "tu-readdir",
              subagentType: "janus-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-readdir",
            }),
            [],
            options,
          )
        ).permission,
      ).toBe("allow")

      // The hold exists; the directory becomes unreadable right before completion.
      let stop: GrokHookOutput
      chmodSync(holdsDir, 0o000)
      try {
        stop = await runGrokHookEvent(
          {
            ...agentStop({
              subagentType: "janus-code-engineer-junior",
              subagentID: "sa-tu-readdir",
              childConversationID: "agent-readdir",
              workspace: h.test.workspace,
              model: "glm-5.3-flash",
            }),
            tool_use_id: "tu-readdir",
          },
          [],
          options,
        )
      } finally {
        chmodSync(holdsDir, 0o700)
      }
      expect(stop.permission).toBe("allow")
      // A failed listing is not "no holds": the completion advisory reports the
      // refused release instead of silently suppressing it.
      expect(stop.additional_context ?? "").toContain("[janus-journal]")
      expect(stop.additional_context ?? "").toContain("WARNING")
      expect(stop.additional_context ?? "").toContain("not released")
      expect(readdirSync(holdsDir)).toHaveLength(1)
    } finally {
      try {
        chmodSync(holdsDir, 0o700)
      } catch {
        // Not created / already gone.
      }
      h.test.cleanup()
    }
  })

  it("survives a sweep that decided before registration and unlinked after completion", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-window")
      const aged = h.journalFile("agent-window")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      let interleaved = false
      // The sweep's stale decision is taken (initial scan, fresh scan, old mtime)
      // and the seam suspends it immediately before its unlink: the whole
      // registration-to-completion cycle lands in that window.
      const result = await runGrokSweep({
        env: h.test.env,
        now: NOW,
        force: true,
        onBeforeJournalUnlink: async (candidate) => {
          if (candidate.jobID !== "agent-window" || interleaved) return
          interleaved = true
          const stop = await completeResume(h, "tu-window", "agent-window")
          expect(stop.permission).toBe("allow")
          expect(stop.additional_context ?? "").not.toContain("WARNING")
        },
      })
      expect(interleaved).toBe(true)

      // The stalled sweep's late unlink lands after the completion released its
      // holds: the canonical name is gone, the durable backup keeps the root.
      expect(result.journalDeleted).toContain(join(h.test.projectID, "agent-window.jsonl"))
      expect(existsSync(aged)).toBe(false)
      const read = await readJobSpec(h.store, { jobID: "agent-window", directory: h.test.workspace })
      expect(read.error).toBeUndefined()
      expect(read.spec?.role).toBe("code-engineer-junior")
      expect(jobSpecsOf(readFileSync(h.journalFile(sha256Hex("tu-window")), "utf8"))).toHaveLength(1)
      expect(readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))).toHaveLength(1)
    } finally {
      h.test.cleanup()
    }
  })

  it("lets a later resume with a new toolUseId promote the retained backup and restore the canonical", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-window")
      const aged = h.journalFile("agent-window")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      // The previous launch's completion keeps only its backup hold: the
      // canonical name is unlinked by the sweep that decided before it started.
      let interleaved = false
      await runGrokSweep({
        env: h.test.env,
        now: NOW,
        force: true,
        onBeforeJournalUnlink: async (candidate) => {
          if (candidate.jobID !== "agent-window" || interleaved) return
          interleaved = true
          const stop = await completeResume(h, "tu-window", "agent-window")
          expect(stop.permission).toBe("allow")
        },
      })
      expect(interleaved).toBe(true)
      expect(existsSync(aged)).toBe(false)
      expect(readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))).toHaveLength(1)

      // A NEW toolUseId resumes the same root: registration pins a fresh own hold
      // from the surviving backup instead of denying, and completion restores the
      // canonical name that later readers address directly.
      const stop = await completeResume(h, "tu-window-2", "agent-window")
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").not.toContain("WARNING")
      const direct = await readJobSpec(h.store, { jobID: "agent-window", directory: h.test.workspace })
      expect(direct.error).toBeUndefined()
      expect(direct.spec?.role).toBe("code-engineer-junior")
      expect(jobSpecsOf(readFileSync(h.journalFile("agent-window"), "utf8"))).toHaveLength(1)
      // The second completion recorded its own continuation and kept its own
      // durable backup; the first launch's backup is untouched.
      expect(jobSpecsOf(readFileSync(h.journalFile(sha256Hex("tu-window-2")), "utf8"))).toHaveLength(1)
      expect(readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))).toHaveLength(2)
    } finally {
      h.test.cleanup()
    }
  })

  it("keeps the backup of a referenced root when a later sweep sees the canonical present and the stalled sweep then unlinks it", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-late")
      const aged = h.journalFile("agent-late")
      const old = new Date(NOW - GROK_JOURNAL_RETENTION_MS - 60_000)
      utimesSync(aged, old, old)

      let interleaved = false
      // Sweep S decided to unlink the canonical and is suspended before the
      // unlink. The whole resume cycle completes (continuation reference durable,
      // canonical present, one backup hold), then a LATER sweep T runs after the
      // backup aged past the hold window: it sees the reference and the still
      // present canonical. S then resumes and removes the canonical name.
      const stalled = await runGrokSweep({
        env: h.test.env,
        now: NOW,
        force: true,
        onBeforeJournalUnlink: async (candidate) => {
          if (candidate.jobID !== "agent-late" || interleaved) return
          interleaved = true
          const stop = await completeResume(h, "tu-late", "agent-late")
          expect(stop.permission).toBe("allow")
          expect(stop.additional_context ?? "").not.toContain("WARNING")
          expect(existsSync(aged)).toBe(true)

          const later = await runGrokSweep({ env: h.test.env, now: NOW + HOLD_MAX_AGE_MS + 60_000, force: true })
          expect(later.journalDeletionSkipped).toBe(false)
          expect(later.journalDeleted).not.toContain(join(h.test.projectID, "agent-late.jsonl"))
        },
      })
      expect(interleaved).toBe(true)
      expect(stalled.journalDeleted).toContain(join(h.test.projectID, "agent-late.jsonl"))
      expect(existsSync(aged)).toBe(false)

      // The continuation still references the root, so one copy must survive.
      const read = await readJobSpec(h.store, { jobID: "agent-late", directory: h.test.workspace })
      expect(read.error).toBeUndefined()
      expect(read.spec?.role).toBe("code-engineer-junior")
      expect(readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))).toHaveLength(1)
    } finally {
      h.test.cleanup()
    }
  })

  it("denies a resume whose root canonical name holds a continuation spec of another root", async () => {
    const h = harness()
    try {
      // rootA.jsonl carries rootB's continuation spec on the SAME model the resume
      // reports: only identity — not the model drift check — can refuse it.
      const file = h.journalFile("agent-rooted")
      mkdirSync(join(h.test.journalRoot, h.test.projectID), { recursive: true })
      writeFileSync(
        file,
        `${JSON.stringify(
          buildGrokJobSpec({
            jobID: sha256Hex("tu-b"),
            role: "code-engineer-junior",
            agentName: "janus-code-engineer-junior",
            model: "glm-5.3-flash",
            prompt: "",
            parentID: "agent-other",
            directory: h.test.workspace,
            createdAt: 2,
            continuationOf: "agent-other",
          }),
        )}\n`,
        "utf8",
      )
      const options = h.options({ runSweep: noSweep })
      await runGrokHookEvent(
        taskPre({
          toolUseID: "tu-foreign-cont",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          resume: "agent-rooted",
        }),
        [],
        options,
      )
      const start = await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-foreign-cont",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        options,
      )
      expectDenyBoth(start)
      expect(start.agent_message ?? "").toContain("agent-rooted")
    } finally {
      h.test.cleanup()
    }
  })

  it("does not let a foreign continuation under sha256(toolUseId) suppress the intended continuation or release holds", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-bind")
      const continuationFile = h.journalFile(sha256Hex("tu-bind"))
      const foreign = `${JSON.stringify(
        buildGrokJobSpec({
          jobID: sha256Hex("tu-bind"),
          role: "code-engineer-junior",
          agentName: "janus-code-engineer-junior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "agent-other",
          directory: h.test.workspace,
          createdAt: 2,
          continuationOf: "agent-other",
        }),
      )}\n`
      writeFileSync(continuationFile, foreign, "utf8")

      const stop = await completeResume(h, "tu-bind", "agent-bind")
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").toContain("WARNING")
      expect(stop.additional_context ?? "").toContain("journal persistence failed")
      // The foreign body is untouched, no continuation of this root exists, and
      // the launch's hold is retained under its registration name (not released).
      expect(readFileSync(continuationFile, "utf8")).toBe(foreign)
      const holds = readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))
      expect(holds).toHaveLength(1)
      expect(holds[0] as string).toContain(`.hold-${sha256Hex("tu-bind")}-${NOW}-`)
    } finally {
      h.test.cleanup()
    }
  })

  it("refuses to record a continuation when the host reports a different agentId than the resumed root", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-resumed")
      const options = h.options({ runSweep: noSweep })
      await runGrokHookEvent(
        taskPre({
          toolUseID: "tu-mismatch",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          resume: "agent-resumed",
        }),
        [],
        options,
      )
      const start = await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-mismatch",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        options,
      )
      expect(start.permission).toBe("allow")
      const stop = await runGrokHookEvent(
        {
          ...agentStop({
            subagentType: "janus-code-engineer-junior",
            subagentID: "sa-tu-mismatch",
            childConversationID: "agent-reported-other",
            workspace: h.test.workspace,
            model: "glm-5.3-flash",
          }),
          tool_use_id: "tu-mismatch",
        },
        [],
        options,
      )
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").toContain("WARNING")
      expect(existsSync(h.journalFile(sha256Hex("tu-mismatch")))).toBe(false)
      // No hold was released: the launch's pin stays under its registration name.
      const holds = readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))
      expect(holds).toHaveLength(1)
      expect(holds[0] as string).toContain(`.hold-${sha256Hex("tu-mismatch")}-${NOW}-`)
    } finally {
      h.test.cleanup()
    }
  })

  it("advises on core-hash skew and cleans the correlation at subagentStop", async () => {    const h = harness()
    try {
      let hash = "a".repeat(64)
      const options = { env: h.test.env, now: () => NOW, journal: h.store, coreHash: async () => hash }
      await runGrokHookEvent(
        taskPre({ toolUseID: "tu-skew", subagentType: "janus-code-engineer-junior", workspace: h.test.workspace }),
        [],
        options,
      )
      await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-skew",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        options,
      )
      hash = "b".repeat(64)
      const post = await runGrokHookEvent(
        taskPost({
          toolUseID: "tu-skew",
          subagentType: "janus-code-engineer-junior",
          workspace: h.test.workspace,
          agentID: "agent-skew",
        }),
        [],
        options,
      )
      expect(post.additional_context ?? "").toContain("core-hash")

      const swept: unknown[] = []
      const stop = await runGrokHookEvent(
        agentStop({
          subagentType: "janus-code-engineer-junior",
          subagentID: "sa-tu-skew",
          childConversationID: "agent-skew",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        { ...options, runSweep: async (input) => { swept.push(input); return { skipped: false, activeDeleted: [], journalDeleted: [], journalDeletionSkipped: false } } },
      )
      expect(stop.permission).toBe("allow")
      expect(swept).toHaveLength(1)
      expect(await h.correlation("tu-skew")).toBeUndefined()
    } finally {
      h.test.cleanup()
    }
  })

  it("surfaces a stop-path persistence failure and its receipt", async () => {
    const h = harness()
    try {
      await writeCorrelation(h.test.activeRoot, h.test.projectID, {
        v: 1,
        kind: "janus",
        tool_use_id: "tu-stop-fail",
        subagent_type: "janus-code-engineer-junior",
        subagent_id: "sa-stop-fail",
        project_id: h.test.projectID,
        workspace: h.test.workspace,
        created_at: NOW,
        role: "code-engineer-junior",
        model: "glm-5.3-flash",
      } satisfies CorrelationRecord)
      const projectDir = join(h.test.journalRoot, h.test.projectID)
      mkdirSync(h.test.journalRoot, { recursive: true })
      writeFileSync(projectDir, "not a directory", "utf8")

      const output = await runGrokHookEvent(
        agentStop({
          subagentType: "janus-code-engineer-junior",
          subagentID: "sa-stop-fail",
          childConversationID: "agent-stop-fail",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
        [],
        { env: h.test.env, now: () => NOW, journal: h.store, coreHash: async () => undefined },
      )
      expect(output.permission).toBe("allow")
      expect(output.additional_context ?? "").toContain("[janus-journal]")
      expect(output.additional_context ?? "").toContain("WARNING")
      // The correlation is still cleaned even when persistence failed.
      expect(await h.correlation("tu-stop-fail")).toBeUndefined()
    } finally {
      h.test.cleanup()
    }
  })

  it("persists at subagentStop when postToolUse never ran (double redundancy)", async () => {
    const h = harness()
    try {
      await startEngineer(h, "tu-eng2")
      const stop = await h.handle(
        agentStop({
          subagentType: "janus-code-engineer-junior",
          subagentID: "sa-tu-eng2",
          childConversationID: "agent-redundant",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )
      expect(stop.permission).toBe("allow")
      const spec = await readJobSpec(h.store, { jobID: "agent-redundant", directory: h.test.workspace })
      expect(spec.spec?.role).toBe("code-engineer-junior")
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — exception injection (fail-closed matrix)", () => {
  it("denies a Janus stage when a guard journal read throws", async () => {
    const h = harness()
    try {
      await h.handle(
        taskPre({
          toolUseID: "tu-x",
          subagentType: "janus-code-reviewer-senior",
          workspace: h.test.workspace,
          prompt: "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-1]\nReview.",
          model: "claude-sonnet-5-5",
        }),
      )
      const broken = {
        read: async () => {
          throw new Error("journal exploded")
        },
      } as unknown as JournalStore
      const output = await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-x",
          subagentType: "janus-code-reviewer-senior",
          workspace: h.test.workspace,
          model: "claude-sonnet-5-5",
        }),
        [],
        { env: h.test.env, now: () => NOW, journal: broken },
      )
      expectDenyBoth(output)
      expect(output.agent_message ?? "").toContain("internal hook error")
    } finally {
      h.test.cleanup()
    }
  })

  it("denies an inside-subagent call when the config or tool map throws", async () => {
    const h = harness()
    try {
      await writeCorrelation(h.test.activeRoot, h.test.projectID, {
        v: 1,
        kind: "janus",
        tool_use_id: "tu-throw",
        subagent_type: "janus-code-engineer-junior",
        project_id: h.test.projectID,
        workspace: h.test.workspace,
        created_at: NOW,
        role: "code-engineer-junior",
        model: "glm-5.3-flash",
      } satisfies CorrelationRecord)
      const payload = insideTool({
        parentToolCallID: "tu-throw",
        toolUseID: "tu-throw-read",
        toolName: "Read",
        workspace: h.test.workspace,
        toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
      })
      expectDenyBoth(
        await runGrokHookEvent(payload, [], {
          env: h.test.env,
          now: () => NOW,
          journal: h.store,
          readToolMap: async () => {
            throw new Error("tool map exploded")
          },
        }),
      )
    } finally {
      h.test.cleanup()
    }
  })

  it("denies a janus-* main-chat Task when dependency resolution throws before the handler", async () => {
    const h = harness()
    try {
      // A resolvable-state-home failure happens before handleTaskLaunch: the
      // payload's janus identity must already classify it as a Janus call.
      const output = await runGrokHookEvent(
        taskPre({
          toolUseID: "tu-noenv",
          subagentType: "janus-tech-lead",
          workspace: h.test.workspace,
        }),
        [],
        { env: { XDG_CONFIG_HOME: h.test.configDir } },
      )
      expectDenyBoth(output)
      expect(output.agent_message ?? "").toContain("internal hook error")
    } finally {
      h.test.cleanup()
    }
  })

  it("denies an uncorrelated subagent when dependency resolution throws", async () => {
    const h = harness()
    try {
      // No resolvable state home: dependency resolution throws before the
      // inside-subagent correlation check, so the call fails closed.
      const output = await runGrokHookEvent(
        insideTool({
          parentToolCallID: "tu-missing",
          toolUseID: "tu-missing-read",
          toolName: "Read",
          workspace: h.test.workspace,
          toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
        }),
        [],
        { env: { XDG_CONFIG_HOME: h.test.configDir } },
      )
      expectDenyBoth(output)
    } finally {
      h.test.cleanup()
    }
  })

  it("allows when the launch already resolved as kind foreign", async () => {
    const h = harness()
    try {
      // Make grok-active unwritable (a plain file where the directory must be)
      // so the foreign correlation write throws after kind=foreign is recorded.
      mkdirSync(h.test.stateRoot, { recursive: true })
      writeFileSync(join(h.test.stateRoot, "grok-active"), "not a directory", "utf8")
      const output = await h.handle(
        taskPre({ toolUseID: "tu-foreign-throw", subagentType: "general-purpose", workspace: h.test.workspace }),
      )
      expect(output.permission).toBe("allow")
      const log = readFileSync(resolveGrokErrorLogPath(h.test.env), "utf8")
      expect(log).toContain("event=preToolUse")
      expect(log).toContain("grok-active")
    } finally {
      h.test.cleanup()
    }
  })

  it("allows a clean non-Janus main-chat call when resolving deps throws", async () => {
    const h = harness()
    try {
      const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: h.test.configDir }
      delete env.HOME
      const output = await runGrokHookEvent(
        { hook_event_name: "preToolUse", tool_name: "Read", tool_use_id: "tu-main", tool_input: {} },
        [],
        { env },
      )
      expect(output.permission).toBe("allow")
    } finally {
      h.test.cleanup()
    }
  })

  it("caps the best-effort error log at 256 KB", async () => {
    const h = harness()
    try {
      const path = resolveGrokErrorLogPath(h.test.env)
      for (let index = 0; index < 4000; index += 1) {
        appendBoundedErrorLog(path, `[${index}] ${"x".repeat(200)}`)
      }
      expect(readFileSync(path).byteLength).toBeLessThanOrEqual(GROK_ERROR_LOG_CAP_BYTES)
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — events.jsonl replay", () => {
  const replay = async (h: Harness, steps: ReturnType<typeof loadReplaySteps>): Promise<GrokHookOutput[]> => {
    const outcomes: GrokHookOutput[] = []
    for (const step of steps) {
      outcomes.push(await h.handle(step.payload, step.argv))
    }
    return outcomes
  }

  const assertReplayState = (h: Harness, outcomes: GrokHookOutput[]): void => {
    expect(outcomes.length).toBeGreaterThan(10)
    // Only the privileged-path Read inside the code-engineer seat denies.
    const denied = outcomes
      .map((output, index) => ({ output, index }))
      .filter((entry) => entry.output.permission === "deny")
    expect(denied.map((entry) => entry.index)).toEqual([5])
    expect(outcomes[0]?.additional_context ?? "").toContain("chars/2")

    // Journal-grok holds the two roots plus one resume continuation, all under
    // the workspace project id; the resume completion also keeps one durable
    // backup hold under the per-project holds directory.
    const projectDir = join(h.test.journalRoot, h.test.projectID)
    expect(readdirSync(projectDir).sort()).toEqual(
      ["agent-ce-replay.jsonl", "agent-tl-replay.jsonl", `${sha256Hex("tu-resume-6")}.jsonl`, "holds"].sort(),
    )
    expect(readdirSync(join(projectDir, "holds"))).toHaveLength(1)
    expect(jobSpecsOf(readFileSync(join(projectDir, "agent-ce-replay.jsonl"), "utf8"))).toHaveLength(1)
    expect(jobSpecsOf(readFileSync(join(projectDir, "agent-tl-replay.jsonl"), "utf8"))).toHaveLength(1)
    const continuation = jobSpecsOf(readFileSync(join(projectDir, `${sha256Hex("tu-resume-6")}.jsonl`), "utf8"))
    expect(continuation[0]?.continued_from).toBe("agent-ce-replay")

    // Every correlation was cleaned at its subagentStop.
    expect(existsSync(join(h.test.activeRoot, h.test.projectID))).toBe(true)
    expect(readdirSync(join(h.test.activeRoot, h.test.projectID))).toEqual([])
  }

  it("replays the Stage-0 completion shape (no workspace_roots) via an explicit CWD", async () => {
    const h = harness({ context_watermark: { warn_tokens: 10, hard_ceiling_tokens: 1000 } })
    const previousCwd = process.cwd()
    try {
      process.chdir(h.test.workspace)
      expect(computeProjectId(process.cwd())).toBe(h.test.projectID)
      // The completion events carry no workspace_roots: the runner must fall
      // back to process.cwd(), which is why the CWD is pinned here.
      const steps = loadReplaySteps(h.test.fixturesDir, {
        workspace: h.test.workspace,
        stateRoot: h.test.stateRoot,
        agentCE: "agent-ce-replay",
        agentTL: "agent-tl-replay",
      })
      const completion = steps.find((step) => step.payload.hook_event_name === "postToolUse")
      expect(completion?.payload.workspace_roots).toBeUndefined()

      const outcomes = await replay(h, steps)
      assertReplayState(h, outcomes)
    } finally {
      process.chdir(previousCwd)
      h.test.cleanup()
    }
  })

  it("replays the same events with explicit workspace_roots from a foreign CWD", async () => {
    const h = harness({ context_watermark: { warn_tokens: 10, hard_ceiling_tokens: 1000 } })
    const previousCwd = process.cwd()
    try {
      process.chdir(h.test.root)
      expect(computeProjectId(process.cwd())).not.toBe(h.test.projectID)
      const steps = loadReplaySteps(h.test.fixturesDir, {
        workspace: h.test.workspace,
        stateRoot: h.test.stateRoot,
        agentCE: "agent-ce-replay",
        agentTL: "agent-tl-replay",
      }).map((step) => ({
        ...step,
        payload: { ...step.payload, workspace_roots: [h.test.workspace] },
      }))

      const outcomes = await replay(h, steps)
      assertReplayState(h, outcomes)
    } finally {
      process.chdir(previousCwd)
      h.test.cleanup()
    }
  })
})
