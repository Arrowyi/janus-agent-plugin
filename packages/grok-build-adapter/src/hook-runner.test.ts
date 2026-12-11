import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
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
  janusCorrelation,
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
  expect((await h.handle(taskPre({ toolUseID, subagentType: "janus-agent-tech-lead", workspace: h.test.workspace }))).permission).toBe("allow")
  expect(
    (await h.handle(agentStart({ toolCallID: toolUseID, subagentType: "janus-agent-tech-lead", workspace: h.test.workspace })))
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
          agentName: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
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
        subagentType: "janus-agent-code-engineer-junior",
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

  it("admits an unmapped strict model and a kimi model", async () => {
    const h = harness()
    try {
      for (const model of ["deepseek-v4.1-flash", "kimi-k3"]) {
        const toolUseID = `tu-${model}`
        expect(
          (await h.handle(taskPre({ toolUseID, subagentType: "janus-agent-tech-lead", workspace: h.test.workspace }))).permission,
        ).toBe("allow")
        const output = await h.handle(
          agentStart({ toolCallID: toolUseID, subagentType: "janus-agent-tech-lead", workspace: h.test.workspace, model }),
        )
        expect(output.permission).toBe("allow")
      }
    } finally {
      h.test.cleanup()
    }
  })

  it("fails closed on auto-smart, auto and inherit", async () => {
    const h = harness()
    try {
      for (const model of ["auto-smart", "auto", "inherit"]) {
        const output = await h.handle(
          agentStart({ toolCallID: `tu-${model}`, subagentType: "janus-agent-tech-lead", workspace: h.test.workspace, model }),
        )
        expectDenyBoth(output)
      }
      // One unpinned member of the reported pair is enough to fail closed.
      expectDenyBoth(
        await h.handle(
          agentStart({
            toolCallID: "tu-mixed",
            subagentType: "janus-agent-tech-lead",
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
          agentName: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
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
            subagentType: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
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
            subagentType: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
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
            subagentType: "janus-agent-code-engineer-junior",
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

  it("denies an entry-only seat and a pre-rename janus-<role> type at launch and at subagentStart", async () => {
    const h = harness()
    try {
      for (const subagentType of ["janus-agent-architect", "janus-agent-janus", "janus-tech-lead", "janus-skill-architect"]) {
        const launch = await h.handle(taskPre({ toolUseID: `tu-${subagentType}`, subagentType, workspace: h.test.workspace }))
        expectDenyBoth(launch)
        expect(launch.user_message).toContain("is not a dispatchable Janus role")
        expect(launch.agent_message).toContain("janus-agent-<dispatch role>")
        const start = await h.handle(agentStart({ toolCallID: `tu-${subagentType}`, subagentType, workspace: h.test.workspace }))
        expectDenyBoth(start)
      }
    } finally {
      h.test.cleanup()
    }
  })

  it("restricts senior coding dispatch to the tech-lead (direct-probe allow-list)", async () => {
    const h = harness()
    try {
      expectDenyBoth(
        await h.handle(
          taskPre({ toolUseID: "tu-senior-main", subagentType: "janus-agent-code-engineer-senior", workspace: h.test.workspace }),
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
              toolInput: { subagent_type: "janus-agent-code-engineer-senior", prompt: "Implement L3." },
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
            toolInput: { subagent_type: "janus-agent-consultant", prompt: "Consult." },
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
            toolInput: { subagent_type: "janus-agent-code-engineer-junior", prompt: "Implement." },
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
            subagentType: "janus-agent-code-reviewer-senior",
            workspace: h.test.workspace,
            prompt: "Review the diff.",
          }),
        ),
      )
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-cr-stage",
            subagentType: "janus-agent-code-reviewer-senior",
            workspace: h.test.workspace,
            prompt: "[janus-dispatch: protocol=code_plan_review stage=final reviews_job_ids=ce-1]\nReview.",
          }),
        ),
      )
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-cr-dupe",
            subagentType: "janus-agent-code-reviewer-senior",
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
            agentName: "janus-agent-code-engineer-senior",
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

      // Same family as the reviewed job: admitted at subagentStart, with the
      // overlap left to the review-advisory layer.
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-conflict",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              prompt: reviewed("ce-glm"),
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-conflict",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect((await h.correlation("tu-conflict"))?.admitted).toBe(true)

      // A different family passes.
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-ok",
              subagentType: "janus-agent-code-reviewer-senior",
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
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "claude-sonnet-5-5",
            }),
          )
        ).permission,
      ).toBe("allow")

      // A code-reviewer compares the reviewed job, so a missing caller model still admits.
      const noReference = taskPre({
        toolUseID: "tu-no-ref",
        subagentType: "janus-agent-code-reviewer-senior",
        workspace: h.test.workspace,
        prompt: reviewed("ce-glm"),
      })
      delete noReference.model
      expect((await h.handle(noReference)).permission).toBe("allow")
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-no-ref",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "claude-sonnet-5-5",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect((await h.correlation("tu-no-ref"))?.admitted).toBe(true)

      const noReferenceSame = taskPre({
        toolUseID: "tu-no-ref-same",
        subagentType: "janus-agent-code-reviewer-senior",
        workspace: h.test.workspace,
        prompt: reviewed("ce-glm"),
      })
      delete noReferenceSame.model
      expect((await h.handle(noReferenceSame)).permission).toBe("allow")
      const sameFamily = await h.handle(
        agentStart({
          toolCallID: "tu-no-ref-same",
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          model: "glm-5.3",
        }),
      )
      expect(sameFamily.permission).toBe("allow")
      expect((await h.correlation("tu-no-ref-same"))?.admitted).toBe(true)
      expect(sameFamily.agent_message ?? "").not.toContain("referenceAuthorModel")
    } finally {
      h.test.cleanup()
    }
  })

  it("uses the Grok role pin when a solution-reviewer launch has no caller model", async () => {
    const h = harness({ tech_lead_model: "claude-opus-5-5", architect_model: "gemini-4-neon" })
    try {
      const plan = "[janus-dispatch: protocol=code_plan_review stage=plan]\nReview the plan."
      const premortem = "[janus-dispatch: protocol=design_premortem]\nReview the design."
      const launch = async (toolUseID: string, prompt: string, model: string, callerModel?: string) => {
        const pre = taskPre({
          toolUseID,
          subagentType: "janus-agent-solution-reviewer",
          workspace: h.test.workspace,
          prompt,
          ...(callerModel !== undefined ? { model: callerModel } : {}),
        })
        if (callerModel === undefined) delete pre.model
        expect((await h.handle(pre)).permission).toBe("allow")
        return h.handle(
          agentStart({
            toolCallID: toolUseID,
            subagentType: "janus-agent-solution-reviewer",
            workspace: h.test.workspace,
            model,
          }),
        )
      }

      const crossFamily = await launch("tu-plan-cross", plan, "gemini-4-hydrogen")
      expect(crossFamily.permission).toBe("allow")
      expect((await h.correlation("tu-plan-cross"))?.admitted).toBe(true)

      const sameAsTechLead = await launch("tu-plan-same", plan, "claude-opus-5-5-medium")
      expect(sameAsTechLead.permission).toBe("allow")
      expect((await h.correlation("tu-plan-same"))?.admitted).toBe(true)
      expect(sameAsTechLead.agent_message ?? "").not.toContain("referenceAuthorModel")

      const callerWins = await launch("tu-plan-caller", plan, "gemini-4-hydrogen", "gemini-4-neon")
      expect(callerWins.permission).toBe("allow")
      expect((await h.correlation("tu-plan-caller"))?.admitted).toBe(true)

      const sameAsArchitect = await launch("tu-premortem-same", premortem, "gemini-4-hydrogen")
      expect(sameAsArchitect.permission).toBe("allow")
      expect((await h.correlation("tu-premortem-same"))?.admitted).toBe(true)

      expect((await launch("tu-premortem-cross", premortem, "claude-sonnet-5-5")).permission).toBe("allow")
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
            subagentType: "janus-agent-code-engineer-junior",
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
            subagentType: "janus-agent-code-reviewer-junior",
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
          subagentType: "janus-agent-tech-lead",
          workspace: h.test.workspace,
          transcriptPath: join(h.test.fixturesDir, "transcript-tech-lead.jsonl"),
        }),
      )
      expect(withTranscript.permission).toBe("allow")
      expect(withTranscript.additional_context ?? "").toContain("chars/2 estimate")

      const nullTranscript = await h.handle(
        taskPre({
          toolUseID: "tu-wm-null",
          subagentType: "janus-agent-tech-lead",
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
          toolInput: { subagent_type: "janus-agent-code-engineer-junior", prompt: "Implement." },
        }),
      )
      await h.handle(
        agentStart({
          toolCallID: "tu-ce",
          subagentType: "janus-agent-code-engineer-junior",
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
        join(h.test.cursorDir, "agents", "janus-agent-tech-lead.md"),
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
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-cr",
            subagentType: "janus-agent-code-reviewer-junior",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { role: "code-reviewer-junior", model: "claude-haiku-5-5" },
        ),
      )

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
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-live",
            subagentType: "janus-agent-tech-lead",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { role: "tech-lead", model: "glm-5.3" },
        ),
      )
      const missing = await h.handle(
        insideTool({
          parentToolCallID: "tu-unknown",
          toolUseID: "tu-unknown-read-2",
          toolName: "Read",
          workspace: h.test.workspace,
          toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
        }),
      )
      expectDenyBoth(missing)
      expect(missing.agent_message ?? "").toContain("live Janus subagent")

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
        toolInput: { subagent_type: "janus-agent-code-engineer-junior", prompt: "Implement." },
      }),
    )
    await h.handle(
      agentStart({
        toolCallID: toolUseID,
        subagentType: "janus-agent-code-engineer-junior",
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
        subagentType: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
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
          toolInput: { subagent_type: "janus-agent-code-engineer-junior", prompt: "Fix.", resume: "agent-eng" },
        }),
      )
      await h.handle(
        agentStart({
          toolCallID: "tu-resume-x",
          subagentType: "janus-agent-code-engineer-junior",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )
      const stop = await h.handle(
        agentStop({
          subagentType: "janus-agent-code-engineer-junior",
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

      // The postToolUse copy is a no-op after the subagentStop copy: the admitted
      // stop already persisted and deleted the correlation, so the absent record
      // is resolved from the journal under sha256(tool_use_id) and the receipt
      // must say "already recorded" rather than discard the admitted result.
      const post = await h.handle(
        taskPost({
          toolUseID: "tu-resume-x",
          subagentType: "janus-agent-code-engineer-junior",
          workspace: h.test.workspace,
          agentID: "agent-eng",
          resume: "agent-eng",
        }),
      )
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("already recorded")
      expect(post.additional_context ?? "").not.toContain("DISCARD")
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
          agentName: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              model: "glm-5.3-flash",
            }),
          )
        ).permission,
      ).toBe("allow")

      // 4) The review guard reads the reviewed root through the hold: the
      // canonical name is gone, so only the hold can supply the model, and the
      // guard admits the same-family reviewer rather than failing the read.
      const reviewed = "[janus-dispatch: protocol=code_plan_review reviews_job_ids=agent-hold]\nReview."
      await h.handle(
        taskPre({
          toolUseID: "tu-cr-hold",
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          prompt: reviewed,
          model: "glm-5.3-flash",
        }),
      )
      const conflict = await h.handle(
        agentStart({
          toolCallID: "tu-cr-hold",
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          model: "glm-5.3",
        }),
      )
      expect(conflict.permission).toBe("allow")
      expect((await h.correlation("tu-cr-hold"))?.admitted).toBe(true)
      expect((await h.correlation("tu-cr-hold"))?.review_advisories).toBeDefined()

      await h.handle(
        taskPre({
          toolUseID: "tu-cr-hold-ok",
          subagentType: "janus-agent-code-reviewer-senior",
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
              subagentType: "janus-agent-code-reviewer-senior",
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
          subagentType: "janus-agent-code-engineer-junior",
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
          agentName: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-refuse",
            }),
          )
        ).permission,
      ).toBe("allow")
      // subagentStart admits the session; only an admitted completion persists.
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-resume-refuse",
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              model: "glm-5.3-flash",
            }),
          )
        ).permission,
      ).toBe("allow")

      // A torn canonical occupies the name after the pin (foreign write).
      unlinkSync(h.journalFile("agent-refuse"))
      writeFileSync(h.journalFile("agent-refuse"), "{ not json", "utf8")

      const stop = await h.handle({
        ...agentStop({
          subagentType: "janus-agent-code-engineer-junior",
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
          agentName: "janus-agent-code-engineer-junior",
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
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              resume: "agent-readdir",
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
              toolCallID: "tu-readdir",
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              model: "glm-5.3-flash",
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
              subagentType: "janus-agent-code-engineer-junior",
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
            agentName: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
          workspace: h.test.workspace,
          resume: "agent-rooted",
        }),
        [],
        options,
      )
      const start = await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-foreign-cont",
          subagentType: "janus-agent-code-engineer-junior",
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
          agentName: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
          workspace: h.test.workspace,
          resume: "agent-resumed",
        }),
        [],
        options,
      )
      const start = await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-mismatch",
          subagentType: "janus-agent-code-engineer-junior",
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
            subagentType: "janus-agent-code-engineer-junior",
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
        taskPre({ toolUseID: "tu-skew", subagentType: "janus-agent-code-engineer-junior", workspace: h.test.workspace }),
        [],
        options,
      )
      await runGrokHookEvent(
        agentStart({
          toolCallID: "tu-skew",
          subagentType: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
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
          subagentType: "janus-agent-code-engineer-junior",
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

  it("surfaces a stop-path persistence failure and keeps the record for postToolUse", async () => {
    const h = harness()
    try {
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-stop-fail",
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { subagent_id: "sa-stop-fail", role: "code-engineer-junior", model: "glm-5.3-flash" },
        ),
      )
      const projectDir = join(h.test.journalRoot, h.test.projectID)
      mkdirSync(h.test.journalRoot, { recursive: true })
      writeFileSync(projectDir, "not a directory", "utf8")

      const output = await runGrokHookEvent(
        agentStop({
          subagentType: "janus-agent-code-engineer-junior",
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
      // A failed persist keeps the admitted record so postToolUse can rescue it.
      expect((await h.correlation("tu-stop-fail"))?.admitted).toBe(true)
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
          subagentType: "janus-agent-code-engineer-junior",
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

  it("drops a malformed review_advisories field on the read path: no crash, no emission", async () => {
    const h = harness()
    try {
      await startEngineer(h)
      const path = correlationPath(h.test.activeRoot, h.test.projectID, "tu-eng")
      const payload = taskPost({
        toolUseID: "tu-eng",
        subagentType: "janus-agent-code-engineer-junior",
        workspace: h.test.workspace,
        agentID: "agent-eng",
      })
      const expectNoEmission = async (label: string): Promise<void> => {
        const output = await h.handle(payload)
        expect(output.permission).toBe("allow")
        expect(output.additional_context ?? "", label).not.toContain("[review-model-advisory")
        expect(output.additional_context ?? "", label).toContain("[janus-journal]")
      }

      // Non-array value.
      const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
      raw.review_advisories = 'review-coupled pair ... shares family "glm"'
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8")
      await expectNoEmission("non-array")

      // A non-string entry drops the whole field.
      raw.review_advisories = ["a", 42]
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8")
      await expectNoEmission("non-string entry")

      // A blank-string entry drops the whole field.
      raw.review_advisories = ["a", ""]
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8")
      await expectNoEmission("blank entry")

      // A valid array is emitted.
      raw.review_advisories = ['review-model reminder: shares family "glm"']
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8")
      const valid = await h.handle(payload)
      expect(valid.additional_context ?? "").toContain('[review-model-advisory: review-model reminder: shares family "glm"]')
    } finally {
      h.test.cleanup()
    }
  })
})

describe("hook runner — admission stamp", () => {
  const readPayload = (h: Harness, parentToolCallID: string, toolUseID: string): Record<string, unknown> =>
    insideTool({
      parentToolCallID,
      toolUseID,
      toolName: "Read",
      workspace: h.test.workspace,
      toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
      model: "glm-5.3-flash",
    })

  const seedUnstamped = async (
    h: Harness,
    input: {
      readonly toolUseID: string
      readonly subagentType: string
      readonly role?: CorrelationRecord["role"]
      readonly subagentID?: string
      readonly model?: string
    },
  ): Promise<void> => {
    await writeCorrelation(
      h.test.activeRoot,
      h.test.projectID,
      janusCorrelation(
        {
          toolUseID: input.toolUseID,
          subagentType: input.subagentType,
          workspace: h.test.workspace,
          projectID: h.test.projectID,
        },
        {
          admitted: undefined,
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.subagentID !== undefined ? { subagent_id: input.subagentID } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
        },
      ),
    )
  }

  it("stamps admission only after the pin check passes; an unstamped session is tool-dead", async () => {
    const h = harness()
    try {
      expect(
        (await h.handle(taskPre({ toolUseID: "tu-pin", subagentType: "janus-agent-tech-lead", workspace: h.test.workspace })))
          .permission,
      ).toBe("allow")
      expectDenyBoth(
        await h.handle(
          agentStart({ toolCallID: "tu-pin", subagentType: "janus-agent-tech-lead", workspace: h.test.workspace, model: "auto" }),
        ),
      )
      const unstamped = await h.correlation("tu-pin")
      expect(unstamped?.kind).toBe("janus")
      expect(unstamped?.admitted).toBeUndefined()

      const dead = await h.handle(readPayload(h, "tu-pin", "tu-pin-read-dead"))
      expectDenyBoth(dead)
      expect(dead.agent_message ?? "").toContain("admission")

      expect(
        (
          await h.handle(
            agentStart({ toolCallID: "tu-pin", subagentType: "janus-agent-tech-lead", workspace: h.test.workspace }),
          )
        ).permission,
      ).toBe("allow")
      expect((await h.correlation("tu-pin"))?.admitted).toBe(true)
      expect((await h.handle(readPayload(h, "tu-pin", "tu-pin-read-live"))).permission).toBe("allow")
    } finally {
      h.test.cleanup()
    }
  })

  it("leaves a review seat unstamped when the recorded launch carries no dispatch header", async () => {
    for (const order of ["stop-first", "post-first"] as const) {
      const h = harness()
      try {
        await seedUnstamped(h, {
          toolUseID: "tu-hdr",
          subagentType: "janus-agent-code-reviewer-senior",
          role: "code-reviewer-senior",
        })
        const start = await h.handle(
          agentStart({
            toolCallID: "tu-hdr",
            subagentType: "janus-agent-code-reviewer-senior",
            workspace: h.test.workspace,
            model: "claude-sonnet-5-5",
          }),
        )
        expectDenyBoth(start)
        expect(start.agent_message ?? "").toContain("dispatch header")
        const record = await h.correlation("tu-hdr")
        expect(record?.admitted).toBeUndefined()
        // The pre-guard write-back added the subagent_id, so stop finds the
        // unstamped record rather than treating the session as recordless.
        expect(record?.subagent_id).toBe("sa-tu-hdr")
        expectDenyBoth(await h.handle(readPayload(h, "tu-hdr", "tu-hdr-read")))

        const stop = agentStop({
          subagentType: "janus-agent-code-reviewer-senior",
          subagentID: "sa-tu-hdr",
          childConversationID: "agent-hdr",
          workspace: h.test.workspace,
          model: "claude-sonnet-5-5",
        })
        const post = taskPost({
          toolUseID: "tu-hdr",
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          agentID: "agent-hdr",
        })
        if (order === "stop-first") {
          expect((await h.handle(stop)).permission).toBe("allow")
          expect((await h.handle(post)).permission).toBe("allow")
        } else {
          expect((await h.handle(post)).permission).toBe("allow")
          expect((await h.handle(stop)).permission).toBe("allow")
        }
        expect(existsSync(h.journalFile("agent-hdr"))).toBe(false)
        expect((await h.correlation("tu-hdr"))?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    }
  })

  it("admits a same-family review conflict with the advisory stamp and keeps the session tool-live", async () => {
    const h = harness()
    try {
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID: "ce-glm",
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID: "ce-glm",
          role: "code-engineer-senior",
          agentName: "janus-agent-code-engineer-senior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "ce-glm",
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-conflict-stamp",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              prompt: "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-glm]\nReview.",
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-conflict-stamp",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      const record = await h.correlation("tu-conflict-stamp")
      expect(record?.subagent_id).toBe("sa-tu-conflict-stamp")
      expect(record?.admitted).toBe(true)
      // The admission write carries the guard's advisories once.
      expect(record?.review_advisories).toBeDefined()
      expect(record?.review_advisories?.join(" ")).toContain("review-model reminder: code-reviewer-senior runs glm-5.3")
      expect((await h.handle(readPayload(h, "tu-conflict-stamp", "tu-conflict-read"))).permission).toBe("allow")

      // postToolUse(Task) relays the stored advisories read-only into additional_context.
      const post = await h.handle(
        taskPost({
          toolUseID: "tu-conflict-stamp",
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          agentID: "agent-conflict-stamp",
        }),
      )
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("[review-model-advisory:")
      expect(post.additional_context ?? "").toContain("review-model reminder")

      // The subagentStop backup relays them too, then the deletion semantics are
      // unchanged: an admitted, persisted record is removed (no orphan).
      const stop = await h.handle(
        agentStop({
          subagentType: "janus-agent-code-reviewer-senior",
          subagentID: "sa-tu-conflict-stamp",
          childConversationID: "agent-conflict-stamp",
          workspace: h.test.workspace,
          model: "glm-5.3",
        }),
      )
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").toContain("[review-model-advisory:")
      expect(await h.correlation("tu-conflict-stamp")).toBeUndefined()
    } finally {
      h.test.cleanup()
    }
  })

  it("runs the admission check after role resolution and before config/tool-map loading", async () => {
    const h = harness()
    try {
      // Role resolution comes first: an unstamped record with no canonical role
      // is denied as such, not as an admission failure.
      await seedUnstamped(h, { toolUseID: "tu-norole", subagentType: "janus-agent-code-engineer-junior" })
      const noRole = await h.handle(readPayload(h, "tu-norole", "tu-norole-read"))
      expectDenyBoth(noRole)
      expect(noRole.agent_message ?? "").toContain("no canonical role")

      // A stamped session reaches the injected tool-map failure.
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-stamped-map",
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { role: "code-engineer-junior", model: "glm-5.3-flash" },
        ),
      )
      const stampedMap = await runGrokHookEvent(
        readPayload(h, "tu-stamped-map", "tu-stamped-map-read"),
        [],
        h.options({
          readToolMap: async () => {
            throw new Error("tool map exploded")
          },
        }),
      )
      expect(stampedMap.agent_message ?? "").toContain("tool map exploded")

      // Admission precedes loadConfig and readToolMap: neither failure can mask
      // or reorder the admission denial.
      await seedUnstamped(h, {
        toolUseID: "tu-unstamped-map",
        subagentType: "janus-agent-code-engineer-junior",
        role: "code-engineer-junior",
      })
      const unstampedMap = await runGrokHookEvent(
        readPayload(h, "tu-unstamped-map", "tu-unstamped-map-read"),
        [],
        h.options({
          readToolMap: async () => {
            throw new Error("tool map exploded")
          },
        }),
      )
      expectDenyBoth(unstampedMap)
      expect(unstampedMap.agent_message ?? "").toContain("admission")
      expect(unstampedMap.agent_message ?? "").not.toContain("tool map exploded")

      writeFileSync(join(h.test.configDir, "grok-build.jsonc"), "{ not json", "utf8")
      const unstampedConfig = await h.handle(readPayload(h, "tu-unstamped-map", "tu-unstamped-config-read"))
      expectDenyBoth(unstampedConfig)
      expect(unstampedConfig.agent_message ?? "").toContain("admission")
      expect(unstampedConfig.agent_message ?? "").not.toContain("internal hook error")

      const stampedConfig = await h.handle(readPayload(h, "tu-stamped-map", "tu-stamped-config-read"))
      expectDenyBoth(stampedConfig)
      expect(stampedConfig.agent_message ?? "").toContain("internal hook error")
    } finally {
      h.test.cleanup()
    }
  })

  it("denies any child Task launch from an unadmitted Janus parent (janus and foreign)", async () => {
    const h = harness()
    try {
      // A preToolUse-only parent record is unstamped: subagentStart never passed.
      expect(
        (await h.handle(taskPre({ toolUseID: "tu-parent", subagentType: "janus-agent-tech-lead", workspace: h.test.workspace })))
          .permission,
      ).toBe("allow")
      for (const child of ["janus-agent-code-engineer-junior", "general-purpose"]) {
        const output = await h.handle(
          insideTool({
            parentToolCallID: "tu-parent",
            toolUseID: `tu-child-${child}`,
            toolName: "Task",
            workspace: h.test.workspace,
            toolInput: { subagent_type: child, prompt: "Do the bounded task." },
            model: "glm-5.3",
          }),
        )
        expectDenyBoth(output)
        expect(output.agent_message ?? "").toContain("not admitted")
        // No child correlation was written for the denied launch.
        expect(await h.correlation(`tu-child-${child}`)).toBeUndefined()
      }
    } finally {
      h.test.cleanup()
    }
  })

  it("still records and allows a foreign child of an admitted parent", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      const output = await h.handle(
        insideTool({
          parentToolCallID: "tu-tech",
          toolUseID: "tu-foreign-child",
          toolName: "Task",
          workspace: h.test.workspace,
          toolInput: { subagent_type: "general-purpose", prompt: "Research the docs." },
          model: "glm-5.3",
        }),
      )
      expect(output.permission).toBe("allow")
      expect((await h.correlation("tu-foreign-child"))?.kind).toBe("foreign")
    } finally {
      h.test.cleanup()
    }
  })

  it("allows a depth-0 foreign launch and a foreign child with no parent record alike", async () => {
    const h = harness()
    try {
      // No parent_tool_call_id at all: a depth-0 launch and a foreign child in
      // that same state share one allow path.
      expect(
        (
          await h.handle(
            taskPre({ toolUseID: "tu-foreign-depth0", subagentType: "general-purpose", workspace: h.test.workspace }),
          )
        ).permission,
      ).toBe("allow")
      expect((await h.correlation("tu-foreign-depth0"))?.kind).toBe("foreign")

      expect(
        (
          await h.handle(
            insideTool({
              parentToolCallID: "tu-no-parent",
              toolUseID: "tu-foreign-orphan",
              toolName: "Task",
              workspace: h.test.workspace,
              toolInput: { subagent_type: "general-purpose", prompt: "Research the docs." },
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect((await h.correlation("tu-foreign-orphan"))?.kind).toBe("foreign")
    } finally {
      h.test.cleanup()
    }
  })

  it("still allows a foreign child of an admitted parent when the correlation write throws", async () => {
    const h = harness()
    const projectDir = join(h.test.activeRoot, h.test.projectID)
    try {
      await runTechLeadChain(h)
      chmodSync(projectDir, 0o500)
      try {
        const output = await h.handle(
          insideTool({
            parentToolCallID: "tu-tech",
            toolUseID: "tu-foreign-write-throw",
            toolName: "Task",
            workspace: h.test.workspace,
            toolInput: { subagent_type: "general-purpose", prompt: "Research the docs." },
            model: "glm-5.3",
          }),
        )
        // ctx.kind stays "foreign" until the parent is confirmed Janus-unstamped,
        // so the exception face still ends allow.
        expect(output.permission).toBe("allow")
      } finally {
        chmodSync(projectDir, 0o700)
      }
      expect(await h.correlation("tu-foreign-write-throw")).toBeUndefined()
      const log = readFileSync(resolveGrokErrorLogPath(h.test.env), "utf8")
      expect(log).toContain("event=preToolUse")
    } finally {
      try {
        chmodSync(projectDir, 0o700)
      } catch {
        // Not created / already gone.
      }
      h.test.cleanup()
    }
  })
})

describe("hook runner — journal admission gates", () => {
  const engineerStop = (
    h: Harness,
    toolUseID: string,
    agentID: string,
    options: { readonly withToolUseID?: boolean } = {},
  ): Record<string, unknown> => {
    const payload = agentStop({
      subagentType: "janus-agent-code-engineer-junior",
      subagentID: `sa-${toolUseID}`,
      childConversationID: agentID,
      workspace: h.test.workspace,
      model: "glm-5.3-flash",
    })
    return options.withToolUseID === true ? { ...payload, tool_use_id: toolUseID } : payload
  }

  const engineerPost = (h: Harness, toolUseID: string, agentID: string, resume?: string): Record<string, unknown> =>
    taskPost({
      toolUseID,
      subagentType: "janus-agent-code-engineer-junior",
      workspace: h.test.workspace,
      agentID,
      ...(resume !== undefined ? { resume } : {}),
    })

  const launchAdmittedEngineer = async (h: Harness, toolUseID: string, resume?: string): Promise<void> => {
    expect(
      (
        await h.handle(
          taskPre({
            toolUseID,
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            ...(resume !== undefined ? { resume } : {}),
          }),
        )
      ).permission,
    ).toBe("allow")
    expect(
      (
        await h.handle(
          agentStart({
            toolCallID: toolUseID,
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            model: "glm-5.3-flash",
          }),
        )
      ).permission,
    ).toBe("allow")
  }

  const assertNoSpecs = (h: Harness, jobIDs: readonly string[]): void => {
    for (const jobID of jobIDs) expect(existsSync(h.journalFile(jobID))).toBe(false)
  }

  it("records an admitted fresh launch in both event orders and cleans the correlation", async () => {
    for (const order of ["stop-first", "post-first"] as const) {
      const h = harness()
      try {
        await launchAdmittedEngineer(h, "tu-order")
        let post: GrokHookOutput
        if (order === "stop-first") {
          expect((await h.handle(engineerStop(h, "tu-order", "agent-order"))).permission).toBe("allow")
          post = await h.handle(engineerPost(h, "tu-order", "agent-order"))
        } else {
          post = await h.handle(engineerPost(h, "tu-order", "agent-order"))
          expect((await h.handle(engineerStop(h, "tu-order", "agent-order"))).permission).toBe("allow")
        }
        const specs = jobSpecsOf(readFileSync(h.journalFile("agent-order"), "utf8"))
        expect(specs).toHaveLength(1)
        expect(specs[0]?.role).toBe("code-engineer-junior")
        expect(post.permission).toBe("allow")
        if (order === "stop-first") {
          // Legitimate absence after an admitted stop: already recorded, never
          // a discard advisory.
          expect(post.additional_context ?? "").toContain("already recorded")
          expect(post.additional_context ?? "").not.toContain("DISCARD")
        }
        expect(await h.correlation("tu-order")).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    }
  })

  it("rescues a stop-side persistence failure through postToolUse", async () => {
    const h = harness()
    const projectDir = join(h.test.journalRoot, h.test.projectID)
    try {
      await launchAdmittedEngineer(h, "tu-rescue")
      mkdirSync(h.test.journalRoot, { recursive: true })
      writeFileSync(projectDir, "not a directory", "utf8")
      const stop = await h.handle(engineerStop(h, "tu-rescue", "agent-rescue"))
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").toContain("WARNING")
      // The failed stop keeps the admitted record so postToolUse can rescue it.
      expect((await h.correlation("tu-rescue"))?.admitted).toBe(true)

      rmSync(projectDir, { recursive: true, force: true })
      const post = await h.handle(engineerPost(h, "tu-rescue", "agent-rescue"))
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("[janus-journal]")
      expect(jobSpecsOf(readFileSync(h.journalFile("agent-rescue"), "utf8"))).toHaveLength(1)
      // postToolUse never deletes; the admitted stop now persists and cleans up.
      expect((await h.correlation("tu-rescue"))?.admitted).toBe(true)
      expect((await h.handle(engineerStop(h, "tu-rescue", "agent-rescue"))).permission).toBe("allow")
      expect(await h.correlation("tu-rescue")).toBeUndefined()
    } finally {
      h.test.cleanup()
    }
  })

  it("skips an unstamped completion and keeps its record in both event orders", async () => {
    for (const order of ["stop-first", "post-first"] as const) {
      const h = harness()
      try {
        await persistJobSpec(h.store, {
          env: h.test.env,
          jobID: "ce-glm",
          directory: h.test.workspace,
          spec: buildGrokJobSpec({
            jobID: "ce-glm",
            role: "code-engineer-senior",
            agentName: "janus-agent-code-engineer-senior",
            model: "glm-5.3-flash",
            prompt: "",
            parentID: "ce-glm",
            directory: h.test.workspace,
            createdAt: 1,
          }),
        })
        // A junior review seat against a senior job is denied by the seniority
        // floor, so the launch never gets stamped.
        expect(
          (
            await h.handle(
              taskPre({
                toolUseID: "tu-guard",
                subagentType: "janus-agent-code-reviewer-junior",
                workspace: h.test.workspace,
                prompt: "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-glm]\nReview.",
                model: "claude-haiku-5-5",
              }),
            )
          ).permission,
        ).toBe("allow")
        expectDenyBoth(
          await h.handle(
            agentStart({
              toolCallID: "tu-guard",
              subagentType: "janus-agent-code-reviewer-junior",
              workspace: h.test.workspace,
              model: "claude-haiku-5-5",
            }),
          ),
        )
        const stop = agentStop({
          subagentType: "janus-agent-code-reviewer-junior",
          subagentID: "sa-tu-guard",
          childConversationID: "agent-guard",
          workspace: h.test.workspace,
          model: "claude-haiku-5-5",
        })
        const post = taskPost({
          toolUseID: "tu-guard",
          subagentType: "janus-agent-code-reviewer-junior",
          workspace: h.test.workspace,
          agentID: "agent-guard",
        })
        let stopOutcome: GrokHookOutput
        let postOutcome: GrokHookOutput
        if (order === "stop-first") {
          stopOutcome = await h.handle(stop)
          postOutcome = await h.handle(post)
        } else {
          postOutcome = await h.handle(post)
          stopOutcome = await h.handle(stop)
        }
        expect(stopOutcome.permission).toBe("allow")
        expect(stopOutcome.additional_context ?? "").toContain("not admitted")
        expect(postOutcome.permission).toBe("allow")
        expect(postOutcome.additional_context ?? "").toContain("not admitted")
        assertNoSpecs(h, ["agent-guard"])
        // The unstamped record survives both orders: only the 24h sweep reclaims it.
        expect((await h.correlation("tu-guard"))?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    }
  })

  it("skips a pin-denied completion in both event orders (record present without subagent_id)", async () => {
    for (const order of ["stop-first", "post-first"] as const) {
      const h = harness()
      try {
        expect(
          (
            await h.handle(
              taskPre({
                toolUseID: "tu-pin-deny",
                subagentType: "janus-agent-code-engineer-junior",
                workspace: h.test.workspace,
              }),
            )
          ).permission,
        ).toBe("allow")
        expectDenyBoth(
          await h.handle(
            agentStart({
              toolCallID: "tu-pin-deny",
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              model: "auto",
            }),
          ),
        )
        const record = await h.correlation("tu-pin-deny")
        expect(record?.admitted).toBeUndefined()
        expect(record?.subagent_id).toBeUndefined()

        const stop = engineerStop(h, "tu-pin-deny", "agent-pin-deny")
        const post = engineerPost(h, "tu-pin-deny", "agent-pin-deny")
        if (order === "stop-first") {
          expect((await h.handle(stop)).permission).toBe("allow")
          expect((await h.handle(post)).permission).toBe("allow")
        } else {
          expect((await h.handle(post)).permission).toBe("allow")
          expect((await h.handle(stop)).permission).toBe("allow")
        }
        assertNoSpecs(h, ["agent-pin-deny", sha256Hex("tu-pin-deny")])
        expect((await h.correlation("tu-pin-deny"))?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    }
  })

  it("treats a fully absent correlation as an unadmitted completion", async () => {
    const h = harness()
    try {
      const stop = await h.handle(engineerStop(h, "tu-absent", "agent-absent"))
      expect(stop.permission).toBe("allow")
      expect(stop.additional_context ?? "").toContain("no launch correlation")

      const post = await h.handle(engineerPost(h, "tu-absent", "agent-absent"))
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("DISCARD")
      expect(post.additional_context ?? "").not.toContain("already recorded")
      assertNoSpecs(h, ["agent-absent"])
    } finally {
      h.test.cleanup()
    }
  })

  it("does not claim an already-recorded job for a never-admitted resume reporting a recorded root", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-root")
      // The launch was refused at preToolUse (missing root), so no correlation
      // exists: the completion key must come from the resume's tool_use_id.
      expectDenyBoth(
        await h.handle(
          taskPre({
            toolUseID: "tu-never",
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            resume: "agent-missing",
          }),
        ),
      )
      expect(await h.correlation("tu-never")).toBeUndefined()

      const post = await h.handle(engineerPost(h, "tu-never", "agent-root", "agent-root"))
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("DISCARD")
      expect(post.additional_context ?? "").not.toContain("already recorded")
      assertNoSpecs(h, [sha256Hex("tu-never")])
    } finally {
      h.test.cleanup()
    }
  })

  it("treats a journal read error as not found and never claims already recorded", async () => {
    const h = harness()
    try {
      const broken = {
        read: async () => ({ ok: false, error: "journal exploded" }),
      } as unknown as JournalStore
      const post = await runGrokHookEvent(
        engineerPost(h, "tu-readerr", "agent-readerr"),
        [],
        h.options({ journal: broken }),
      )
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("DISCARD")
      expect(post.additional_context ?? "").not.toContain("already recorded")
    } finally {
      h.test.cleanup()
    }
  })

  it("keeps the record and warns when the stop persist was not attempted", async () => {
    const h = harness()
    try {
      // Missing child_conversation_id: nothing to key the completion by.
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-nochild",
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { subagent_id: "sa-tu-nochild", role: "code-engineer-junior", model: "glm-5.3-flash" },
        ),
      )
      const noChild = agentStop({
        subagentType: "janus-agent-code-engineer-junior",
        subagentID: "sa-tu-nochild",
        childConversationID: "agent-nochild",
        workspace: h.test.workspace,
        model: "glm-5.3-flash",
      })
      delete noChild.child_conversation_id
      const noChildOutcome = await h.handle(noChild)
      expect(noChildOutcome.permission).toBe("allow")
      expect(noChildOutcome.additional_context ?? "").toContain("WARNING")
      expect(noChildOutcome.additional_context ?? "").toContain("not recorded")
      expect((await h.correlation("tu-nochild"))?.admitted).toBe(true)

      // Missing role: the correlation cannot key a completion either.
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-norole-stop",
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { subagent_id: "sa-tu-norole-stop", model: "glm-5.3-flash" },
        ),
      )
      const noRole = await h.handle(
        agentStop({
          subagentType: "janus-agent-code-engineer-junior",
          subagentID: "sa-tu-norole-stop",
          childConversationID: "agent-norole",
          workspace: h.test.workspace,
          model: "glm-5.3-flash",
        }),
      )
      expect(noRole.permission).toBe("allow")
      expect(noRole.additional_context ?? "").toContain("WARNING")
      expect((await h.correlation("tu-norole-stop"))?.admitted).toBe(true)
      assertNoSpecs(h, ["agent-norole"])
    } finally {
      h.test.cleanup()
    }
  })

  it("reads the agentId from a JSON-string tool_output and persists the JobSpec", async () => {
    const h = harness()
    try {
      await launchAdmittedEngineer(h, "tu-str")
      const post = await h.handle(
        taskPost({
          toolUseID: "tu-str",
          subagentType: "janus-agent-code-engineer-junior",
          workspace: h.test.workspace,
          agentID: "agent-str",
          stringifyToolOutput: true,
        }),
      )
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("[janus-journal]")
      const specs = jobSpecsOf(readFileSync(h.journalFile("agent-str"), "utf8"))
      expect(specs).toHaveLength(1)
      expect(specs[0]?.role).toBe("code-engineer-junior")
    } finally {
      h.test.cleanup()
    }
  })

  it("relays the review-model advisory from a JSON-string tool_output", async () => {
    const h = harness()
    try {
      await persistJobSpec(h.store, {
        env: h.test.env,
        jobID: "ce-glm",
        directory: h.test.workspace,
        spec: buildGrokJobSpec({
          jobID: "ce-glm",
          role: "code-engineer-senior",
          agentName: "janus-agent-code-engineer-senior",
          model: "glm-5.3-flash",
          prompt: "",
          parentID: "ce-glm",
          directory: h.test.workspace,
          createdAt: 1,
        }),
      })
      expect(
        (
          await h.handle(
            taskPre({
              toolUseID: "tu-str-review",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              prompt: "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-glm]\nReview.",
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      expect(
        (
          await h.handle(
            agentStart({
              toolCallID: "tu-str-review",
              subagentType: "janus-agent-code-reviewer-senior",
              workspace: h.test.workspace,
              model: "glm-5.3",
            }),
          )
        ).permission,
      ).toBe("allow")
      const post = await h.handle(
        taskPost({
          toolUseID: "tu-str-review",
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          agentID: "agent-str-review",
          stringifyToolOutput: true,
        }),
      )
      expect(post.permission).toBe("allow")
      expect(post.additional_context ?? "").toContain("[review-model-advisory:")
      expect(jobSpecsOf(readFileSync(h.journalFile("agent-str-review"), "utf8"))).toHaveLength(1)
    } finally {
      h.test.cleanup()
    }
  })

  it("ignores a malformed JSON-string tool_output without throwing", async () => {
    const h = harness()
    try {
      await launchAdmittedEngineer(h, "tu-bad-json")
      const post = taskPost({
        toolUseID: "tu-bad-json",
        subagentType: "janus-agent-code-engineer-junior",
        workspace: h.test.workspace,
        agentID: "agent-bad-json",
      })
      const output = await h.handle({ ...post, tool_output: "{not json" })
      expect(output.permission).toBe("allow")
      assertNoSpecs(h, ["agent-bad-json"])
      expect((await h.correlation("tu-bad-json"))?.admitted).toBe(true)
    } finally {
      h.test.cleanup()
    }
  })

  it("completes a resume whose subagentStop omits child_conversation_id via the correlation resume id", async () => {
    const h = harness()
    try {
      await seedEngineerRoot(h, "agent-resume-nochild")
      await launchAdmittedEngineer(h, "tu-resume-nochild", "agent-resume-nochild")
      const holdsDir = join(h.test.journalRoot, h.test.projectID, "holds")
      const heldBefore = readdirSync(holdsDir)
      expect(heldBefore).toHaveLength(1)
      const stop = engineerStop(h, "tu-resume-nochild", "agent-resume-nochild")
      delete stop.child_conversation_id
      const outcome = await h.handle(stop)
      expect(outcome.permission).toBe("allow")
      expect(outcome.additional_context ?? "").not.toContain("WARNING")

      const continuation = jobSpecsOf(readFileSync(h.journalFile(sha256Hex("tu-resume-nochild")), "utf8"))
      expect(continuation).toHaveLength(1)
      expect(continuation[0]?.continued_from).toBe("agent-resume-nochild")
      expect(continuation[0]?.session_id).toBe("agent-resume-nochild")
      // Release swaps the pre-launch hold for the one durable backup (a new hold file).
      const heldAfter = readdirSync(holdsDir)
      expect(heldAfter).toHaveLength(1)
      expect(heldAfter).not.toEqual(heldBefore)
      expect(existsSync(h.journalFile("agent-resume-nochild"))).toBe(true)
      expect(await h.correlation("tu-resume-nochild")).toBeUndefined()
    } finally {
      h.test.cleanup()
    }
  })

  it("writes no continuation spec for a denied resume and keeps its hold for the 24h reclaim", async () => {
    for (const order of ["stop-first", "post-first"] as const) {
      const h = harness()
      try {
        await seedEngineerRoot(h, "agent-denied")
        expect(
          (
            await h.handle(
              taskPre({
                toolUseID: "tu-denied-resume",
                subagentType: "janus-agent-code-engineer-junior",
                workspace: h.test.workspace,
                resume: "agent-denied",
              }),
            )
          ).permission,
        ).toBe("allow")
        // Resume model drift denies at subagentStart: the session never admits.
        expectDenyBoth(
          await h.handle(
            agentStart({
              toolCallID: "tu-denied-resume",
              subagentType: "janus-agent-code-engineer-junior",
              workspace: h.test.workspace,
              model: "glm-5.3",
            }),
          ),
        )
        const stop = engineerStop(h, "tu-denied-resume", "agent-denied")
        const post = engineerPost(h, "tu-denied-resume", "agent-denied", "agent-denied")
        if (order === "stop-first") {
          expect((await h.handle(stop)).permission).toBe("allow")
          expect((await h.handle(post)).permission).toBe("allow")
        } else {
          expect((await h.handle(post)).permission).toBe("allow")
          expect((await h.handle(stop)).permission).toBe("allow")
        }
        assertNoSpecs(h, [sha256Hex("tu-denied-resume")])
        // The pre-launch hold stays; the existing 24h hold reclaim releases it.
        expect(readdirSync(join(h.test.journalRoot, h.test.projectID, "holds"))).toHaveLength(1)
      } finally {
        h.test.cleanup()
      }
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
          subagentType: "janus-agent-code-reviewer-senior",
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
          subagentType: "janus-agent-code-reviewer-senior",
          workspace: h.test.workspace,
          model: "claude-sonnet-5-5",
        }),
        [],
        { env: h.test.env, now: () => NOW, journal: broken },
      )
      expectDenyBoth(output)
      expect(output.agent_message ?? "").toContain("internal hook error")
      // The throw happened after the pre-guard write-back, so the record exists
      // but is unstamped: the session is tool-dead.
      expect((await h.correlation("tu-x"))?.admitted).toBeUndefined()
      const dead = await h.handle(
        insideTool({
          parentToolCallID: "tu-x",
          toolUseID: "tu-x-read",
          toolName: "Read",
          workspace: h.test.workspace,
          toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
          model: "claude-sonnet-5-5",
        }),
      )
      expectDenyBoth(dead)
      expect(dead.agent_message ?? "").toContain("admission")
    } finally {
      h.test.cleanup()
    }
  })

  it("denies an inside-subagent call when the config or tool map throws", async () => {
    const h = harness()
    try {
      await writeCorrelation(
        h.test.activeRoot,
        h.test.projectID,
        janusCorrelation(
          {
            toolUseID: "tu-throw",
            subagentType: "janus-agent-code-engineer-junior",
            workspace: h.test.workspace,
            projectID: h.test.projectID,
          },
          { role: "code-engineer-junior", model: "glm-5.3-flash" },
        ),
      )
      const payload = insideTool({
        parentToolCallID: "tu-throw",
        toolUseID: "tu-throw-read",
        toolName: "Read",
        workspace: h.test.workspace,
        toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
      })
      const output = await runGrokHookEvent(payload, [], {
        env: h.test.env,
        now: () => NOW,
        journal: h.store,
        readToolMap: async () => {
          throw new Error("tool map exploded")
        },
      })
      expectDenyBoth(output)
      // The stamped fixture reaches the injected tool-map failure.
      expect(output.agent_message ?? "").toContain("tool map exploded")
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
          subagentType: "janus-agent-tech-lead",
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

describe("hook runner — configured model pin guards", () => {
  const ENGINEER = "janus-agent-code-engineer-junior"

  function correlationFiles(h: Harness): string[] {
    const dir = join(h.test.activeRoot, h.test.projectID)
    return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : []
  }

  function holdFiles(h: Harness): string[] {
    if (!existsSync(h.test.journalRoot)) return []
    return (readdirSync(h.test.journalRoot, { recursive: true }) as string[]).filter((name) =>
      String(name).includes(".hold-"),
    )
  }

  function launchWithModel(h: Harness, toolUseID: string, model: unknown, extra: { resume?: string } = {}) {
    const payload = taskPre({ toolUseID, subagentType: ENGINEER, workspace: h.test.workspace, ...extra })
    ;(payload.tool_input as Record<string, unknown>).model = model
    return h.handle(payload)
  }

  function writeAgentFile(h: Harness, role: string, body: string): string {
    const dir = join(h.test.cursorDir, "agents")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `janus-agent-${role}.md`)
    writeFileSync(file, body, "utf8")
    return file
  }

  const pinnedFile = (model: string): string => `---\nname: x\nmodel: ${model}\n---\nbody\n`

  describe("preToolUse(Task) Task.model", () => {
    it("denies mismatching, unpinned, malformed and padded models before any write", async () => {
      const h = harness({ code_engineer_junior_model: "grok-4.7[effort=high,fast=false]" })
      try {
        const cases: Array<[string, unknown]> = [
          ["base mismatch", "glm-5.3"],
          ["effort mismatch", "grok-4.7-low"],
          ["fast mismatch", "grok-4.7-high-fast"],
          ["auto", "auto"],
          ["auto-smart", "auto-smart"],
          ["inherit", "inherit"],
          ["number", 42],
          ["object", {}],
          ["empty", ""],
          ["blank", "   "],
          ["padded", " grok-4.7-high "],
        ]
        for (const [label, model] of cases) {
          const output = await launchWithModel(h, `tu-model-${label}`, model)
          expectDenyBoth(output)
          expect(correlationFiles(h), label).toHaveLength(0)
          expect(holdFiles(h), label).toHaveLength(0)
        }
        const mismatch = await launchWithModel(h, "tu-model-names", "glm-5.3")
        expect(mismatch.agent_message ?? "").toContain("glm-5.3")
        expect(mismatch.agent_message ?? "").toContain("grok-4.7[effort=high,fast=false]")
      } finally {
        h.test.cleanup()
      }
    })

    it("denies any Task.model on a resume launch without pinning the root", async () => {
      const h = harness()
      try {
        await seedEngineerRoot(h, "agent-resume-root")
        for (const model of ["glm-5.3-flash", "glm-5.3"]) {
          const output = await launchWithModel(h, `tu-resume-${model}`, model, { resume: "agent-resume-root" })
          expectDenyBoth(output)
          expect(output.agent_message ?? "").toContain("resume")
          expect(correlationFiles(h)).toHaveLength(0)
          expect(holdFiles(h)).toHaveLength(0)
        }
      } finally {
        h.test.cleanup()
      }
    })

    it("allows slugs that satisfy the configured pin and omitted or null models", async () => {
      const grok = harness({ code_engineer_junior_model: "grok-4.7[effort=high,fast=false]" })
      const claude = harness({ code_engineer_junior_model: "claude-sonnet-5-5" })
      try {
        expect((await launchWithModel(grok, "tu-ok-grok", "grok-4.7-high")).permission).toBe("allow")
        expect((await launchWithModel(claude, "tu-ok-claude", "claude-sonnet-5-5-medium")).permission).toBe("allow")
        expect((await launchWithModel(grok, "tu-null", null)).permission).toBe("allow")
        expect((await launchWithModel(grok, "tu-undef", undefined)).permission).toBe("allow")
        const omitted = await grok.handle(taskPre({ toolUseID: "tu-omit", subagentType: ENGINEER, workspace: grok.test.workspace }))
        expect(omitted.permission).toBe("allow")
        expect(correlationFiles(grok)).toHaveLength(4)
      } finally {
        grok.test.cleanup()
        claude.test.cleanup()
      }
    })
  })

  describe("subagentStart configured-model check", () => {
    const stampedStart = (h: Harness, id: string, model: string, subagentModel?: string) =>
      h.handle(
        agentStart({
          toolCallID: id,
          subagentType: ENGINEER,
          workspace: h.test.workspace,
          model,
          ...(subagentModel !== undefined ? { subagentModel } : {}),
        }),
      )

    it("admits a matching model without an advisory and never reads the agent file", async () => {
      const h = harness()
      try {
        // A directory at the agent path would fail the read: a match must not touch it.
        mkdirSync(join(h.test.cursorDir, "agents", `${ENGINEER}.md`), { recursive: true })
        await h.handle(taskPre({ toolUseID: "tu-match", subagentType: ENGINEER, workspace: h.test.workspace }))
        expect((await stampedStart(h, "tu-match", "glm-5.3-flash")).permission).toBe("allow")
        const record = await h.correlation("tu-match")
        expect(record?.admitted).toBe(true)
        expect(record?.model_pin_advisory).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("admits a mismatch with a matching on-disk pin and delivers the advisory in both event orders", async () => {
      const h = harness()
      try {
        writeAgentFile(h, "code-engineer-junior", pinnedFile("glm-5.3-flash"))
        const options = h.options({ runSweep: noSweep })
        const run = (payload: unknown) => runGrokHookEvent(payload, [], options)

        // Post-first: postToolUse then subagentStop.
        await run(taskPre({ toolUseID: "tu-pf", subagentType: ENGINEER, workspace: h.test.workspace }))
        expect((await run(agentStart({ toolCallID: "tu-pf", subagentType: ENGINEER, workspace: h.test.workspace, model: "glm-5.3" }))).permission).toBe("allow")
        const stamped = await h.correlation("tu-pf")
        expect(stamped?.admitted).toBe(true)
        expect(stamped?.model_pin_advisory).toContain("glm-5.3-flash")
        const post = await run(taskPost({ toolUseID: "tu-pf", subagentType: ENGINEER, workspace: h.test.workspace, agentID: "agent-pf" }))
        const postContext = post.additional_context ?? ""
        expect(postContext).toContain("[model-pin-advisory:")
        expect(postContext.split("[model-pin-advisory:")).toHaveLength(2)
        const stop = await run(
          agentStop({ subagentType: ENGINEER, subagentID: "sa-tu-pf", childConversationID: "agent-pf", workspace: h.test.workspace, model: "glm-5.3" }),
        )
        expect(stop.additional_context ?? "").toContain("[model-pin-advisory:")

        // Stop-first: subagentStop (correlation deleted) then postToolUse.
        await run(taskPre({ toolUseID: "tu-sf", subagentType: ENGINEER, workspace: h.test.workspace }))
        await run(agentStart({ toolCallID: "tu-sf", subagentType: ENGINEER, workspace: h.test.workspace, model: "glm-5.3" }))
        const stopFirst = await run(
          agentStop({ subagentType: ENGINEER, subagentID: "sa-tu-sf", childConversationID: "agent-sf", workspace: h.test.workspace, model: "glm-5.3" }),
        )
        expect(stopFirst.additional_context ?? "").toContain("[model-pin-advisory:")
        expect(await h.correlation("tu-sf")).toBeUndefined()
        const late = await run(taskPost({ toolUseID: "tu-sf", subagentType: ENGINEER, workspace: h.test.workspace, agentID: "agent-sf" }))
        const lateContext = late.additional_context ?? ""
        expect(lateContext).toContain("already recorded")
        expect(lateContext).toContain("[model-pin-advisory:")
        expect(lateContext).toContain("glm-5.3-flash")
      } finally {
        h.test.cleanup()
      }
    })

    it("never lets a config failure break the stop-first receipt", async () => {
      const h = harness()
      try {
        writeAgentFile(h, "code-engineer-junior", pinnedFile("glm-5.3-flash"))
        const options = h.options({ runSweep: noSweep })
        const run = (payload: unknown) => runGrokHookEvent(payload, [], options)
        await run(taskPre({ toolUseID: "tu-cfg", subagentType: ENGINEER, workspace: h.test.workspace }))
        await run(agentStart({ toolCallID: "tu-cfg", subagentType: ENGINEER, workspace: h.test.workspace, model: "glm-5.3" }))
        await run(agentStop({ subagentType: ENGINEER, subagentID: "sa-tu-cfg", childConversationID: "agent-cfg", workspace: h.test.workspace, model: "glm-5.3" }))
        writeFileSync(join(h.test.configDir, "grok-build.jsonc"), "{ not valid", "utf8")
        const late = await run(taskPost({ toolUseID: "tu-cfg", subagentType: ENGINEER, workspace: h.test.workspace, agentID: "agent-cfg" }))
        expect(late.permission).toBe("allow")
        expect(late.additional_context ?? "").toContain("already recorded")
        expect(late.additional_context ?? "").not.toContain("[model-pin-advisory:")
      } finally {
        h.test.cleanup()
      }
    })

    it("still evaluates the review guard against the actual serving model", async () => {
      const h = harness()
      try {
        await seedEngineerRoot(h, "agent-rev")
        await h.handle(
          taskPre({
            toolUseID: "tu-rev",
            subagentType: "janus-agent-code-reviewer-senior",
            workspace: h.test.workspace,
            prompt: "[janus-dispatch: protocol=code_plan_review reviews_job_ids=agent-rev]\nReview.",
          }),
        )
        const output = await h.handle(
          agentStart({ toolCallID: "tu-rev", subagentType: "janus-agent-code-reviewer-senior", workspace: h.test.workspace, model: "glm-5.3" }),
        )
        expect(output.permission).toBe("allow")
        const record = await h.correlation("tu-rev")
        expect(record?.admitted).toBe(true)
        expect(record?.model_pin_advisory).toContain("gemini-4-neon")
        expect(record?.review_advisories?.join(" ")).toContain("glm")
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a mismatch whose on-disk pin is stale, keeping the session tool-dead", async () => {
      const h = harness()
      try {
        writeAgentFile(h, "code-engineer-junior", pinnedFile("glm-5.3"))
        // preToolUse(Task) never ran for this launch.
        const output = await stampedStart(h, "tu-stale", "glm-5.3")
        expectDenyBoth(output)
        expect(output.agent_message ?? "").toContain("janus-grok sync")
        expect(output.agent_message ?? "").toContain("glm-5.3-flash")
        const record = await h.correlation("tu-stale")
        expect(record).toBeDefined()
        expect(record?.admitted).toBeUndefined()
        expect(record?.subagent_id).toBe("sa-tu-stale")
        const tool = await h.handle(
          insideTool({ parentToolCallID: "tu-stale", toolUseID: "tu-stale-read", toolName: "Read", workspace: h.test.workspace }),
        )
        expectDenyBoth(tool)
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a mismatch whose agent file has no model line", async () => {
      const h = harness()
      try {
        writeAgentFile(h, "code-engineer-junior", "---\nname: x\n---\nbody\n")
        expectDenyBoth(await stampedStart(h, "tu-nomodel", "glm-5.3"))
        expect((await h.correlation("tu-nomodel"))?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("admits a mismatch with a missing agent file and records the advisory with an unrecorded-launch note", async () => {
      const h = harness()
      try {
        expect((await stampedStart(h, "tu-nofile", "glm-5.3")).permission).toBe("allow")
        const record = await h.correlation("tu-nofile")
        expect(record?.admitted).toBe(true)
        expect(record?.model_pin_advisory).toContain("preToolUse(Task) was unrecorded")
      } finally {
        h.test.cleanup()
      }
    })

    it("fails closed on a non-ENOENT agent file read error", async () => {
      const h = harness()
      try {
        mkdirSync(join(h.test.cursorDir, "agents", `${ENGINEER}.md`), { recursive: true })
        const output = await stampedStart(h, "tu-eisdir", "glm-5.3")
        expectDenyBoth(output)
        const record = await h.correlation("tu-eisdir")
        expect(record).toBeDefined()
        expect(record?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("discloses a model/subagent_model disagreement and checks every reported model", async () => {
      const h = harness()
      try {
        // The primary model matches the pin; only subagent_model deviates.
        expect((await stampedStart(h, "tu-disagree", "glm-5.3-flash", "glm-5.3")).permission).toBe("allow")
        const advisory = (await h.correlation("tu-disagree"))?.model_pin_advisory ?? ""
        expect(advisory).toContain("glm-5.3-flash")
        expect(advisory).toContain("served glm-5.3-flash, glm-5.3 (")
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("model_pin_advisory correlation field", () => {
    it("round-trips a valid value and drops a malformed one without invalidating the record", async () => {
      const h = harness()
      try {
        const record = janusCorrelation(
          { toolUseID: "tu-adv", subagentType: ENGINEER, workspace: h.test.workspace, projectID: h.test.projectID },
          { role: "code-engineer-junior", model_pin_advisory: "pin drift" },
        )
        await writeCorrelation(h.test.activeRoot, h.test.projectID, record)
        expect((await h.correlation("tu-adv"))?.model_pin_advisory).toBe("pin drift")

        const path = correlationPath(h.test.activeRoot, h.test.projectID, "tu-adv")
        for (const bad of [42, "", ["a"], { a: 1 }, null]) {
          const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
          raw.model_pin_advisory = bad
          writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8")
          const read = await h.correlation("tu-adv")
          expect(read, JSON.stringify(bad)).toBeDefined()
          expect(read?.admitted).toBe(true)
          expect(read?.model_pin_advisory).toBeUndefined()
        }
      } finally {
        h.test.cleanup()
      }
    })
  })

  it("keeps the hook runner free of exporter, prompt-assembly and probe imports", () => {
    const source = readFileSync(join(import.meta.dir, "hook-runner.ts"), "utf8")
    const imports = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1] as string)
    expect(imports.length).toBeGreaterThan(0)
    for (const specifier of imports) {
      expect(specifier).not.toMatch(/exporter|prompt-assembly|probeGrokModels/)
    }
    expect(source).not.toMatch(/\bprobeGrokModels\b/)
  })
})

describe("hook runner — nested Task caller correlation", () => {
  const SENIOR = "janus-agent-code-engineer-senior"
  const JUNIOR = "janus-agent-code-engineer-junior"
  const TECH_LEAD_NAME = "janus-agent-tech-lead"

  /** Seed one correlation record exactly as the runner would have written it. */
  async function seed(
    h: Harness,
    toolUseID: string,
    subagentType: string,
    overrides: Partial<CorrelationRecord> = {},
  ): Promise<void> {
    await writeCorrelation(
      h.test.activeRoot,
      h.test.projectID,
      janusCorrelation(
        { toolUseID, subagentType, workspace: h.test.workspace, projectID: h.test.projectID },
        overrides,
      ),
    )
  }

  /** A nested preToolUse(Task) as the host sends it: no parent_tool_call_id. */
  const nestedTask = (
    h: Harness,
    input: { toolUseID: string; subagentType: string; conv: string; resume?: string; prompt?: string },
  ): Record<string, unknown> =>
    taskPre({
      toolUseID: input.toolUseID,
      subagentType: input.subagentType,
      workspace: h.test.workspace,
      conversationID: input.conv,
      parentAgentID: "conv-root",
      parentAgentName: "janus-skill-architect",
      model: "",
      ...(input.resume !== undefined ? { resume: input.resume } : {}),
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    })

  /** The launched child's subagentStart: conversation_id = parent_agent_id = launcher UUID. */
  const nestedStart = (
    h: Harness,
    input: { toolCallID: string; subagentType: string; launcherConv: string; launcherName?: string; model?: string },
  ): Record<string, unknown> =>
    agentStart({
      toolCallID: input.toolCallID,
      subagentType: input.subagentType,
      workspace: h.test.workspace,
      conversationID: input.launcherConv,
      parentAgentID: input.launcherConv,
      ...(input.launcherName !== undefined ? { parentAgentName: input.launcherName } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
    })

  /** A read-only inside-subagent tool call that binds the caller's conversation_id. */
  const insideRead = (h: Harness, parentToolCallID: string, conv: string, toolUseID = `read-${parentToolCallID}`) =>
    insideTool({
      parentToolCallID,
      toolUseID,
      toolName: "Read",
      workspace: h.test.workspace,
      toolInput: { file_path: join(h.test.workspace, "src", "a.ts") },
      conversationID: conv,
      parentAgentID: "conv-root",
      parentAgentName: "janus-skill-architect",
    })

  it("allows tech-lead -> code-engineer-senior on the warm path and records the tech-lead caller", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      expect((await h.handle(insideRead(h, "tu-tech", "conv-tl"))).permission).toBe("allow")
      expect((await h.correlation("tu-tech"))?.conversation_id).toBe("conv-tl")

      const launch = await h.handle(nestedTask(h, { toolUseID: "tu-senior", subagentType: SENIOR, conv: "conv-tl" }))
      expect(launch.permission).toBe("allow")
      const launched = await h.correlation("tu-senior")
      expect(launched?.caller).toBe("tech-lead")
      expect(launched?.caller_deferred).toBeUndefined()

      const start = await h.handle(
        nestedStart(h, { toolCallID: "tu-senior", subagentType: SENIOR, launcherConv: "conv-tl", launcherName: TECH_LEAD_NAME }),
      )
      expect(start.permission).toBe("allow")
      const admitted = await h.correlation("tu-senior")
      expect(admitted?.admitted).toBe(true)
      expect(admitted?.caller).toBe("tech-lead")
    } finally {
      h.test.cleanup()
    }
  })

  it("verifies a cold-start nested launch in subagentStart and back-binds the launcher", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      // The tech-lead's very first tool is Task: no conversation_id bound yet.
      expect((await h.correlation("tu-tech"))?.conversation_id).toBeUndefined()
      const launch = await h.handle(nestedTask(h, { toolUseID: "tu-cold", subagentType: SENIOR, conv: "conv-tl" }))
      expect(launch.permission).toBe("allow")
      const deferred = await h.correlation("tu-cold")
      expect(deferred?.caller).toBe("subagent")
      expect(deferred?.caller_deferred).toBe(true)

      const start = await h.handle(
        nestedStart(h, { toolCallID: "tu-cold", subagentType: SENIOR, launcherConv: "conv-tl", launcherName: TECH_LEAD_NAME }),
      )
      expect(start.permission).toBe("allow")
      const admitted = await h.correlation("tu-cold")
      expect(admitted?.admitted).toBe(true)
      expect(admitted?.caller).toBe("tech-lead")
      expect(admitted?.caller_deferred).toBeUndefined()
      expect(admitted?.denied).toBeUndefined()
      // Back-bind: the launcher is now reachable on the warm path.
      expect((await h.correlation("tu-tech"))?.conversation_id).toBe("conv-tl")
      const warm = await h.handle(nestedTask(h, { toolUseID: "tu-warm", subagentType: SENIOR, conv: "conv-tl" }))
      expect(warm.permission).toBe("allow")
      expect((await h.correlation("tu-warm"))?.caller).toBe("tech-lead")
    } finally {
      h.test.cleanup()
    }
  })

  it("is idempotent when the nested preToolUse(Task) fires twice", async () => {
    const h = harness()
    try {
      await runTechLeadChain(h)
      const payload = nestedTask(h, { toolUseID: "tu-twice", subagentType: SENIOR, conv: "conv-tl" })
      const first = await h.handle(payload)
      const record = await h.correlation("tu-twice")
      const second = await h.handle(payload)
      expect(first.permission).toBe("allow")
      expect(second.permission).toBe("allow")
      expect(await h.correlation("tu-twice")).toEqual(record)

      await h.handle(insideRead(h, "tu-tech", "conv-tl"))
      const warm = nestedTask(h, { toolUseID: "tu-twice-warm", subagentType: SENIOR, conv: "conv-tl" })
      expect((await h.handle(warm)).permission).toBe("allow")
      expect((await h.handle(warm)).permission).toBe("allow")
      expect((await h.correlation("tu-twice-warm"))?.caller).toBe("tech-lead")
    } finally {
      h.test.cleanup()
    }
  })

  describe("multiplicity > 1 fails closed", () => {
    it("denies a janus child unconditionally when conversation_id matches several records", async () => {
      const h = harness()
      try {
        await seed(h, "tu-a", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-dup" })
        await seed(h, "tu-b", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-dup" })
        const output = await h.handle(nestedTask(h, { toolUseID: "tu-dup-child", subagentType: SENIOR, conv: "conv-dup" }))
        expectDenyBoth(output)
        expect(output.agent_message).toContain("ambiguous parent correlation: 2 records share conversation_id")
        expect(await h.correlation("tu-dup-child")).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a foreign child only when a matching Janus record is unadmitted", async () => {
      const h = harness()
      try {
        await seed(h, "tu-a", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-dup" })
        await seed(h, "tu-b", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-dup" })
        const allowed = await h.handle(nestedTask(h, { toolUseID: "tu-f1", subagentType: "general-purpose", conv: "conv-dup" }))
        expect(allowed.permission).toBe("allow")
        const foreign = await h.correlation("tu-f1")
        expect(foreign?.kind).toBe("foreign")
        expect(foreign?.caller).toBe("subagent")

        await seed(h, "tu-b", "janus-agent-tech-lead", {
          role: "tech-lead",
          conversation_id: "conv-dup",
          admitted: undefined,
        })
        expectDenyBoth(await h.handle(nestedTask(h, { toolUseID: "tu-f2", subagentType: "general-purpose", conv: "conv-dup" })))
        expect(await h.correlation("tu-f2")).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("denies in subagentStart when several records match the launcher conversation_id", async () => {
      const h = harness()
      try {
        await seed(h, "tu-a", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-tl" })
        await seed(h, "tu-b", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-tl" })
        await seed(h, "tu-child", SENIOR, {
          role: "code-engineer-senior",
          caller: "subagent",
          caller_deferred: true,
          admitted: undefined,
        })
        const start = await h.handle(
          nestedStart(h, { toolCallID: "tu-child", subagentType: SENIOR, launcherConv: "conv-tl", launcherName: TECH_LEAD_NAME }),
        )
        expectDenyBoth(start)
        expect(start.agent_message).toContain("ambiguous parent correlation")
        const record = await h.correlation("tu-child")
        expect(record?.denied).toBe(true)
        expect(record?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("forbidden edges (warm path)", () => {
    it("denies a non-tech-lead Janus parent launching code-engineer-senior", async () => {
      const h = harness()
      try {
        await seed(h, "tu-junior", JUNIOR, { role: "code-engineer-junior", conversation_id: "conv-j" })
        const output = await h.handle(nestedTask(h, { toolUseID: "tu-s", subagentType: SENIOR, conv: "conv-j" }))
        expectDenyBoth(output)
        expect(output.agent_message).toContain("restricted to the code-engineer-junior probe seat")
      } finally {
        h.test.cleanup()
      }
    })

    it("denies any subagent launching consultant, tech-lead or author", async () => {
      const h = harness()
      try {
        await seed(h, "tu-tl", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-tl" })
        for (const target of ["consultant", "tech-lead", "author"]) {
          const output = await h.handle(
            nestedTask(h, { toolUseID: `tu-${target}`, subagentType: `janus-agent-${target}`, conv: "conv-tl" }),
          )
          expectDenyBoth(output)
          expect(output.agent_message).toContain(`dispatched session cannot dispatch ${target}`)
        }
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a foreign subagent launching a janus-* role but lets it launch a foreign child", async () => {
      const h = harness()
      try {
        await seed(h, "tu-foreign-parent", "general-purpose", { kind: "foreign", conversation_id: "conv-f" })
        const output = await h.handle(nestedTask(h, { toolUseID: "tu-j", subagentType: JUNIOR, conv: "conv-f" }))
        expectDenyBoth(output)
        expect(output.agent_message).toContain("foreign Cursor subagent cannot dispatch")
        expect((await h.handle(nestedTask(h, { toolUseID: "tu-fc", subagentType: "explore", conv: "conv-f" }))).permission).toBe(
          "allow",
        )
      } finally {
        h.test.cleanup()
      }
    })

    it("denies every child of an unadmitted Janus parent", async () => {
      const h = harness()
      try {
        await seed(h, "tu-dead", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-dead", admitted: undefined })
        for (const [id, type] of [
          ["tu-c1", JUNIOR],
          ["tu-c2", "general-purpose"],
        ] as const) {
          const output = await h.handle(nestedTask(h, { toolUseID: id, subagentType: type, conv: "conv-dead" }))
          expectDenyBoth(output)
          expect(output.agent_message).toContain("is not admitted")
          expect(await h.correlation(id)).toBeUndefined()
        }
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("forbidden edges (cold start)", () => {
    it("denies consultant, tech-lead and author children immediately without a recorded parent", async () => {
      const h = harness()
      try {
        for (const target of ["consultant", "tech-lead", "author"]) {
          const output = await h.handle(
            nestedTask(h, { toolUseID: `tu-${target}`, subagentType: `janus-agent-${target}`, conv: "conv-cold" }),
          )
          expectDenyBoth(output)
          expect(await h.correlation(`tu-${target}`)).toBeUndefined()
        }
      } finally {
        h.test.cleanup()
      }
    })

    it("records a cold-start foreign child as a subagent launch", async () => {
      const h = harness()
      try {
        expect((await h.handle(nestedTask(h, { toolUseID: "tu-cf", subagentType: "explore", conv: "conv-cold" }))).permission).toBe(
          "allow",
        )
        const record = await h.correlation("tu-cf")
        expect(record?.kind).toBe("foreign")
        expect(record?.caller).toBe("subagent")
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a non-tech-lead launcher of code-engineer-senior in subagentStart", async () => {
      const h = harness()
      try {
        await seed(h, "tu-junior", JUNIOR, { role: "code-engineer-junior" })
        expect((await h.handle(nestedTask(h, { toolUseID: "tu-s", subagentType: SENIOR, conv: "conv-j" }))).permission).toBe("allow")
        const start = await h.handle(
          nestedStart(h, { toolCallID: "tu-s", subagentType: SENIOR, launcherConv: "conv-j", launcherName: JUNIOR }),
        )
        expectDenyBoth(start)
        expect(start.agent_message).toContain("restricted to the code-engineer-junior probe seat")
        const record = await h.correlation("tu-s")
        expect(record?.denied).toBe(true)
        expect(record?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("denies an unadmitted launcher, a missing launcher record and a lone denied record", async () => {
      const h = harness()
      try {
        const start = async (id: string) => {
          expect((await h.handle(nestedTask(h, { toolUseID: id, subagentType: JUNIOR, conv: "conv-tl" }))).permission).toBe("allow")
          return h.handle(
            nestedStart(h, { toolCallID: id, subagentType: JUNIOR, launcherConv: "conv-tl", launcherName: TECH_LEAD_NAME }),
          )
        }
        // No launcher record at all.
        expectDenyBoth(await start("tu-none"))
        // An unadmitted launcher.
        await seed(h, "tu-tl", "janus-agent-tech-lead", { role: "tech-lead", admitted: undefined })
        expectDenyBoth(await start("tu-unadmitted"))
        // A denied record is excluded from the scan, so nothing is left.
        await seed(h, "tu-tl", "janus-agent-tech-lead", { role: "tech-lead", admitted: undefined, denied: true })
        const denied = await start("tu-denied-only")
        expectDenyBoth(denied)
        expect(denied.agent_message).toContain("no live tech-lead launch correlation")
        // An admitted launcher alongside the denied residue is the sole candidate.
        await seed(h, "tu-tl-live", "janus-agent-tech-lead", { role: "tech-lead" })
        expect((await start("tu-ok")).permission).toBe("allow")
        expect((await h.correlation("tu-ok"))?.caller).toBe("tech-lead")
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a missing or non-Janus parent_agent_name on a deferred launch", async () => {
      const h = harness()
      try {
        await seed(h, "tu-tl", "janus-agent-tech-lead", { role: "tech-lead" })
        for (const [id, name] of [
          ["tu-noname", undefined],
          ["tu-foreign-name", "general-purpose"],
          ["tu-skill-name", "janus-skill-architect"],
        ] as const) {
          expect((await h.handle(nestedTask(h, { toolUseID: id, subagentType: JUNIOR, conv: "conv-tl" }))).permission).toBe("allow")
          const output = await h.handle(
            nestedStart(h, {
              toolCallID: id,
              subagentType: JUNIOR,
              launcherConv: "conv-tl",
              ...(name !== undefined ? { launcherName: name } : {}),
            }),
          )
          expectDenyBoth(output)
          expect((await h.correlation(id))?.denied).toBe(true)
        }
      } finally {
        h.test.cleanup()
      }
    })

    it("excludes the launch's own record from the verification scan on a resume", async () => {
      const h = harness()
      try {
        await seedEngineerRoot(h, "conv-tl")
        await seed(h, "tu-tl", "janus-agent-tech-lead", { role: "tech-lead" })
        const launch = await h.handle(
          nestedTask(h, { toolUseID: "tu-resume", subagentType: JUNIOR, conv: "conv-tl", resume: "conv-tl" }),
        )
        expect(launch.permission).toBe("allow")
        const pre = await h.correlation("tu-resume")
        expect(pre?.conversation_id).toBe("conv-tl")
        expect(pre?.caller_deferred).toBe(true)
        // The resumed launch itself carries conversation_id === launcher UUID; it
        // must not count as the launcher's own record.
        const start = await h.handle(
          nestedStart(h, {
            toolCallID: "tu-resume",
            subagentType: JUNIOR,
            launcherConv: "conv-tl",
            launcherName: TECH_LEAD_NAME,
            model: "glm-5.3-flash",
          }),
        )
        expect(start.permission).toBe("allow")
        const admitted = await h.correlation("tu-resume")
        expect(admitted?.admitted).toBe(true)
        expect(admitted?.caller).toBe("tech-lead")
        expect(admitted?.conversation_id).toBe("conv-tl")
        expect((await h.correlation("tu-tl"))?.conversation_id).toBe("conv-tl")
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("denied hygiene", () => {
    const earlyDeny = async (h: Harness, id: string) => {
      expect(
        (await h.handle(taskPre({ toolUseID: id, subagentType: JUNIOR, workspace: h.test.workspace }))).permission,
      ).toBe("allow")
      return h.handle(agentStart({ toolCallID: id, subagentType: JUNIOR, workspace: h.test.workspace, model: "auto" }))
    }

    it("marks an early pin deny denied without adding subagent_id or admitted", async () => {
      const h = harness()
      try {
        expectDenyBoth(await earlyDeny(h, "tu-early"))
        const record = await h.correlation("tu-early")
        expect(record?.denied).toBe(true)
        expect(record?.subagent_id).toBeUndefined()
        expect(record?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("writes no record for an early deny with no preToolUse record", async () => {
      const h = harness()
      try {
        expectDenyBoth(
          await h.handle(agentStart({ toolCallID: "tu-ghost", subagentType: JUNIOR, workspace: h.test.workspace, model: "auto" })),
        )
        expect(await h.correlation("tu-ghost")).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("clears the denied mark when the launch is retried and admitted", async () => {
      const h = harness()
      try {
        expectDenyBoth(await earlyDeny(h, "tu-retry"))
        expect((await h.correlation("tu-retry"))?.denied).toBe(true)
        const retry = await h.handle(agentStart({ toolCallID: "tu-retry", subagentType: JUNIOR, workspace: h.test.workspace }))
        expect(retry.permission).toBe("allow")
        const record = await h.correlation("tu-retry")
        expect(record?.admitted).toBe(true)
        expect(record?.denied).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("marks a post-write deny (resume drift) denied without admitted", async () => {
      const h = harness()
      try {
        await seedEngineerRoot(h, "root-drift")
        expect(
          (
            await h.handle(
              taskPre({ toolUseID: "tu-drift", subagentType: JUNIOR, workspace: h.test.workspace, resume: "root-drift" }),
            )
          ).permission,
        ).toBe("allow")
        expectDenyBoth(
          await h.handle(
            agentStart({ toolCallID: "tu-drift", subagentType: JUNIOR, workspace: h.test.workspace, model: "claude-sonnet-5-5" }),
          ),
        )
        const record = await h.correlation("tu-drift")
        expect(record?.denied).toBe(true)
        expect(record?.admitted).toBeUndefined()
        expect(record?.resume_agent_id).toBe("root-drift")
        expect(record?.conversation_id).toBe("root-drift")
      } finally {
        h.test.cleanup()
      }
    })

    it("marks a review-guard deny denied without admitted", async () => {
      const h = harness()
      try {
        expect(
          (
            await h.handle(
              taskPre({
                toolUseID: "tu-guard",
                subagentType: "janus-agent-code-reviewer-senior",
                workspace: h.test.workspace,
                prompt: "[janus-dispatch: protocol=code_plan_review reviews_job_ids=ce-missing]\nReview.",
              }),
            )
          ).permission,
        ).toBe("allow")
        const start = await h.handle(
          agentStart({ toolCallID: "tu-guard", subagentType: "janus-agent-code-reviewer-senior", workspace: h.test.workspace }),
        )
        expectDenyBoth(start)
        const record = await h.correlation("tu-guard")
        expect(record?.denied).toBe(true)
        expect(record?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("marks an unadmitted record denied when subagentStart throws", async () => {
      const h = harness()
      try {
        await h.handle(
          taskPre({
            toolUseID: "tu-throw",
            subagentType: "janus-agent-code-reviewer-senior",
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
            toolCallID: "tu-throw",
            subagentType: "janus-agent-code-reviewer-senior",
            workspace: h.test.workspace,
            model: "claude-sonnet-5-5",
          }),
          [],
          { env: h.test.env, now: () => NOW, journal: broken },
        )
        expectDenyBoth(output)
        const record = await h.correlation("tu-throw")
        expect(record?.denied).toBe(true)
        expect(record?.admitted).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("never marks an admitted record denied from the catch path", async () => {
      const h = harness()
      try {
        await runTechLeadChain(h)
        expect((await h.correlation("tu-tech"))?.admitted).toBe(true)
        // A real throw before the pre-guard write: loadConfig rejects the broken file.
        writeFileSync(join(h.test.configDir, "grok-build.jsonc"), "{ not valid json", "utf8")
        const output = await h.handle(
          agentStart({ toolCallID: "tu-tech", subagentType: TECH_LEAD_NAME, workspace: h.test.workspace }),
        )
        expectDenyBoth(output)
        expect(output.agent_message ?? "").toContain("internal hook error")
        const record = await h.correlation("tu-tech")
        expect(record?.admitted).toBe(true)
        expect(record?.denied).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("deferred verification: bound launcher (exactMatches === 1)", () => {
    const seedDeferredChild = (h: Harness, id: string, type = SENIOR) =>
      seed(h, id, type, {
        role: type === SENIOR ? "code-engineer-senior" : "code-engineer-junior",
        caller: "subagent",
        caller_deferred: true,
        admitted: undefined,
      })
    const startChild = (h: Harness, id: string, launcherName = TECH_LEAD_NAME, type = SENIOR) =>
      h.handle(nestedStart(h, { toolCallID: id, subagentType: type, launcherConv: "conv-tl", launcherName }))

    it("admits a launch whose bound launcher is an admitted record of the named role", async () => {
      const h = harness()
      try {
        await seed(h, "tu-tl", "janus-agent-tech-lead", { role: "tech-lead", conversation_id: "conv-tl", model: "glm-5.3" })
        await seedDeferredChild(h, "tu-child")
        expect((await startChild(h, "tu-child")).permission).toBe("allow")
        const record = await h.correlation("tu-child")
        expect(record?.admitted).toBe(true)
        expect(record?.caller).toBe("tech-lead")
        expect(record?.caller_model).toBe("glm-5.3")
        expect(record?.caller_deferred).toBeUndefined()
        expect(record?.denied).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })

    it("denies a bound launcher that is foreign, unadmitted, or of a different role", async () => {
      const cases: ReadonlyArray<{ name: string; launcher: Partial<CorrelationRecord>; launcherName?: string }> = [
        { name: "foreign", launcher: { kind: "foreign" } },
        { name: "unadmitted", launcher: { role: "tech-lead", admitted: undefined } },
        { name: "role mismatch (bound junior, named tech-lead)", launcher: { role: "code-engineer-junior" } },
        { name: "role mismatch (bound tech-lead, named junior)", launcher: { role: "tech-lead" }, launcherName: "janus-agent-code-engineer-junior" },
      ]
      for (const testCase of cases) {
        const h = harness()
        try {
          await seed(h, "tu-tl", "janus-agent-tech-lead", { conversation_id: "conv-tl", ...testCase.launcher })
          await seedDeferredChild(h, "tu-child")
          const output = await startChild(h, "tu-child", testCase.launcherName)
          expectDenyBoth(output)
          const record = await h.correlation("tu-child")
          expect(record?.denied).toBe(true)
          expect(record?.admitted).toBeUndefined()
        } finally {
          h.test.cleanup()
        }
      }
    })
  })

  describe("deferred verification: unbound scan (unbound.length > 1)", () => {
    const seedChild = (h: Harness, id: string) =>
      seed(h, id, JUNIOR, {
        role: "code-engineer-junior",
        caller: "subagent",
        caller_deferred: true,
        admitted: undefined,
      })
    const start = (h: Harness, id: string) =>
      h.handle(nestedStart(h, { toolCallID: id, subagentType: JUNIOR, launcherConv: "conv-tl", launcherName: TECH_LEAD_NAME }))

    it("denies when any unbound record of the launcher role is unadmitted", async () => {
      const h = harness()
      try {
        await seed(h, "tu-a", "janus-agent-tech-lead", { role: "tech-lead" })
        await seed(h, "tu-b", "janus-agent-tech-lead", { role: "tech-lead", admitted: undefined })
        await seedChild(h, "tu-child")
        expectDenyBoth(await start(h, "tu-child"))
        expect((await h.correlation("tu-child"))?.denied).toBe(true)
      } finally {
        h.test.cleanup()
      }
    })

    it("admits several admitted candidates with the newest model and binds none of them", async () => {
      const h = harness()
      try {
        await seed(h, "tu-a", "janus-agent-tech-lead", { role: "tech-lead", created_at: 100, model: "m-old" })
        await seed(h, "tu-c", "janus-agent-tech-lead", { role: "tech-lead", created_at: 200, model: "m-c" })
        await seed(h, "tu-b", "janus-agent-tech-lead", { role: "tech-lead", created_at: 200, caller_model: "m-b" })
        await seedChild(h, "tu-child")
        expect((await start(h, "tu-child")).permission).toBe("allow")
        const record = await h.correlation("tu-child")
        expect(record?.admitted).toBe(true)
        expect(record?.caller).toBe("tech-lead")
        // Newest created_at wins; the tie breaks on tool_use_id ascending (tu-b).
        expect(record?.caller_model).toBe("m-b")
        for (const id of ["tu-a", "tu-b", "tu-c"]) {
          expect((await h.correlation(id))?.conversation_id).toBeUndefined()
        }
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("deferred caller model reaches the review guard", () => {
    const PLAN = "[janus-dispatch: protocol=code_plan_review stage=plan]\nReview the plan."
    const coldReview = async (h: Harness, toolUseID: string, conv: string, reviewerModel: string) => {
      expect(
        (
          await h.handle(
            nestedTask(h, { toolUseID, subagentType: "janus-agent-solution-reviewer", conv, prompt: PLAN }),
          )
        ).permission,
      ).toBe("allow")
      expect((await h.correlation(toolUseID))?.caller_deferred).toBe(true)
      return h.handle(
        agentStart({
          toolCallID: toolUseID,
          subagentType: "janus-agent-solution-reviewer",
          workspace: h.test.workspace,
          conversationID: conv,
          parentAgentID: conv,
          parentAgentName: TECH_LEAD_NAME,
          model: reviewerModel,
        }),
      )
    }

    it("compares the reviewer with the resolved launcher model, not the configured tech-lead default", async () => {
      const h = harness({ tech_lead_model: "claude-opus-5-5" })
      try {
        // The launcher served glm-5.3; the configured default would be claude-opus-5-5.
        await seed(h, "tu-tl-1", "janus-agent-tech-lead", { role: "tech-lead", model: "glm-5.3" })
        const same = await coldReview(h, "tu-rev-same", "conv-1", "glm-5.3")
        expect(same.permission).toBe("allow")
        const sameRecord = await h.correlation("tu-rev-same")
        expect(sameRecord?.admitted).toBe(true)
        expect(sameRecord?.caller).toBe("tech-lead")
        expect(sameRecord?.caller_model).toBe("glm-5.3")
        expect(sameRecord?.review_advisories?.join(" ")).toContain("tech-lead model glm-5.3")

        // A reviewer in the configured default's family is clear of the real launcher model.
        await seed(h, "tu-tl-2", "janus-agent-tech-lead", { role: "tech-lead", model: "glm-5.3" })
        const other = await coldReview(h, "tu-rev-other", "conv-2", "claude-opus-5-5-medium")
        expect(other.permission).toBe("allow")
        const otherRecord = await h.correlation("tu-rev-other")
        expect(otherRecord?.admitted).toBe(true)
        expect(otherRecord?.review_advisories).toBeUndefined()
      } finally {
        h.test.cleanup()
      }
    })
  })

  describe("conversation_id binding (C2)", () => {
    it("binds conversation_id for foreign and janus correlations and rebinds a changed value", async () => {
      const h = harness()
      try {
        await runTechLeadChain(h)
        await seed(h, "tu-fg", "general-purpose", { kind: "foreign" })
        expect((await h.handle(insideRead(h, "tu-fg", "conv-fg"))).permission).toBe("allow")
        expect((await h.correlation("tu-fg"))?.conversation_id).toBe("conv-fg")
        expect((await h.handle(insideRead(h, "tu-tech", "conv-a"))).permission).toBe("allow")
        expect((await h.correlation("tu-tech"))?.conversation_id).toBe("conv-a")
        expect((await h.handle(insideRead(h, "tu-tech", "conv-b"))).permission).toBe("allow")
        expect((await h.correlation("tu-tech"))?.conversation_id).toBe("conv-b")
      } finally {
        h.test.cleanup()
      }
    })

    it("binds before the admission gate so an unadmitted session is still denied", async () => {
      const h = harness()
      try {
        await seed(h, "tu-dead", "janus-agent-tech-lead", { role: "tech-lead", admitted: undefined })
        const output = await h.handle(insideRead(h, "tu-dead", "conv-dead"))
        expectDenyBoth(output)
        expect(output.agent_message).toContain("admission")
        expect((await h.correlation("tu-dead"))?.conversation_id).toBe("conv-dead")
      } finally {
        h.test.cleanup()
      }
    })

    it("does not fail the tool call when the binding write fails", async () => {
      if (process.getuid?.() === 0) return
      const h = harness()
      const projectDir = join(h.test.activeRoot, h.test.projectID)
      try {
        await runTechLeadChain(h)
        const entries: string[] = []
        const options = h.options({ logError: (entry) => entries.push(entry) })
        chmodSync(projectDir, 0o500)
        const output = await runGrokHookEvent(insideRead(h, "tu-tech", "conv-tl"), [], options)
        expect(output.permission).toBe("allow")
        expect(entries.length).toBeGreaterThan(0)
        chmodSync(projectDir, 0o700)
        expect((await h.correlation("tu-tech"))?.conversation_id).toBeUndefined()
      } finally {
        try {
          chmodSync(projectDir, 0o700)
        } catch {
          // Best-effort restore before cleanup.
        }
        h.test.cleanup()
      }
    })
  })
})
