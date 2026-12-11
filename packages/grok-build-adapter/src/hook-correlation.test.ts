import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  countLiveJanusCorrelations,
  findCorrelationBySubagentId,
  findCorrelationsByConversationId,
  listCorrelations,
  parseCorrelation,
  readCorrelation,
  removeCorrelation,
  writeCorrelation,
  correlationPath,
  type CorrelationRecord,
} from "./hook-correlation.ts"
import { GROK_ACTIVE_MAX_AGE_MS, sha256Hex } from "./hook-paths.ts"

const record = (overrides: Partial<CorrelationRecord> = {}): CorrelationRecord => ({
  v: 1,
  kind: "janus",
  tool_use_id: "tu-with\nnewline",
  subagent_type: "janus-agent-tech-lead",
  project_id: "demo-project-00000000",
  workspace: "/tmp/workspace",
  created_at: 1_700_000_000_000,
  role: "tech-lead",
  subagent_id: "sa-1",
  caller: "depth-0-user",
  caller_model: "glm-5.3",
  model: "glm-5.3",
  ...overrides,
})

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "grok-correlation-"))
}

describe("correlation files", () => {
  it("names files by sha256 so newline-bearing ids are safe", async () => {
    const root = tempRoot()
    try {
      const project = "demo-project-00000000"
      expect(correlationPath(root, project, "a\nb")).toBe(
        join(root, project, `${sha256Hex("a\nb")}.json`),
      )
      expect(correlationPath(root, project, "a\nb")).not.toContain("\n")

      await writeCorrelation(root, project, record())
      const loaded = await readCorrelation(root, project, "tu-with\nnewline")
      expect(loaded?.role).toBe("tech-lead")
      expect(loaded?.dispatch).toBeUndefined()

      await removeCorrelation(root, project, "tu-with\nnewline")
      expect(await readCorrelation(root, project, "tu-with\nnewline")).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("round-trips the dispatch header and resume fields", () => {
    const parsed = parseCorrelation(JSON.parse(JSON.stringify(record({
      resume_agent_id: "agent-root",
      dispatch: { protocol: "code_plan_review", reviewsJobIDs: ["ce-1"] },
      transcript_path: null,
      core_hash: "deadbeef",
    }))))
    expect(parsed?.resume_agent_id).toBe("agent-root")
    expect(parsed?.dispatch).toEqual({ protocol: "code_plan_review", reviewsJobIDs: ["ce-1"] })
    expect(parsed?.core_hash).toBe("deadbeef")
    expect(parseCorrelation({ v: 2 })).toBeUndefined()
    expect(parseCorrelation({ ...record(), kind: "other" })).toBeUndefined()
  })

  it("round-trips the admission stamp and keeps unstamped records valid", () => {
    const admitted = parseCorrelation(JSON.parse(JSON.stringify(record({ admitted: true }))))
    expect(admitted?.admitted).toBe(true)
    // The stamp is optional: every legacy/unstamped record still parses, and a
    // non-true value never becomes an admission.
    expect(parseCorrelation(JSON.parse(JSON.stringify(record())))?.admitted).toBeUndefined()
    expect(parseCorrelation({ ...record(), admitted: "yes" })?.admitted).toBeUndefined()
  })

  it("round-trips conversation_id, caller_deferred and denied", () => {
    const parsed = parseCorrelation(JSON.parse(JSON.stringify(record({
      conversation_id: "conv-1",
      caller_deferred: true,
      denied: true,
    }))))
    expect(parsed?.conversation_id).toBe("conv-1")
    expect(parsed?.caller_deferred).toBe(true)
    expect(parsed?.denied).toBe(true)
  })

  it("parses records without the conversation/deferred/denied fields as before", () => {
    const parsed = parseCorrelation(JSON.parse(JSON.stringify(record())))
    expect(parsed).toBeDefined()
    expect("conversation_id" in (parsed ?? {})).toBe(false)
    expect("caller_deferred" in (parsed ?? {})).toBe(false)
    expect("denied" in (parsed ?? {})).toBe(false)
  })

  it("drops invalid conversation_id, caller_deferred and denied values", () => {
    for (const bad of ["", 1, null, {}, []]) {
      const parsed = parseCorrelation({ ...record(), conversation_id: bad })
      expect(parsed).toBeDefined()
      expect("conversation_id" in (parsed ?? {})).toBe(false)
    }
    for (const bad of [false, "true", 1, null, {}, []]) {
      const parsed = parseCorrelation({ ...record(), caller_deferred: bad, denied: bad })
      expect(parsed).toBeDefined()
      expect("caller_deferred" in (parsed ?? {})).toBe(false)
      expect("denied" in (parsed ?? {})).toBe(false)
    }
  })

  it("round-trips denied_reason and drops invalid shapes (hardening C6)", () => {
    const parsed = parseCorrelation(JSON.parse(JSON.stringify(record({
      denied: true,
      denied_reason: "[janus hook] model \"auto\" is not pinned",
    }))))
    expect(parsed?.denied).toBe(true)
    expect(parsed?.denied_reason).toBe("[janus hook] model \"auto\" is not pinned")
    expect("denied_reason" in (parseCorrelation(JSON.parse(JSON.stringify(record()))) ?? {})).toBe(false)
    for (const bad of [42, "", {}, [], null, true]) {
      const dropped = parseCorrelation({ ...record(), denied: true, denied_reason: bad })
      expect(dropped).toBeDefined()
      expect(dropped?.denied).toBe(true)
      expect(dropped?.role).toBe("tech-lead")
      expect("denied_reason" in (dropped ?? {})).toBe(false)
    }
  })

  it("finds correlations by conversation id (0, 1 and many matches)", async () => {
    const root = tempRoot()
    const project = "demo-project-00000000"
    try {
      expect(await findCorrelationsByConversationId(root, project, "conv-a")).toEqual([])

      await writeCorrelation(root, project, record({ tool_use_id: "no-conv", subagent_id: "sa-0" }))
      await writeCorrelation(
        root,
        project,
        record({ tool_use_id: "tu-a1", subagent_id: "sa-a1", conversation_id: "conv-a" }),
      )
      await writeCorrelation(
        root,
        project,
        record({ tool_use_id: "tu-b1", subagent_id: "sa-b1", conversation_id: "conv-b" }),
      )
      expect(await findCorrelationsByConversationId(root, project, "conv-zzz")).toEqual([])
      const one = await findCorrelationsByConversationId(root, project, "conv-a")
      expect(one.map((r) => r.tool_use_id)).toEqual(["tu-a1"])

      await writeCorrelation(
        root,
        project,
        record({ tool_use_id: "tu-a2", subagent_id: "sa-a2", conversation_id: "conv-a", created_at: 1 }),
      )
      const many = await findCorrelationsByConversationId(root, project, "conv-a")
      expect(many.map((r) => r.tool_use_id).sort()).toEqual(["tu-a1", "tu-a2"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("counts only live janus correlations (24h mtime, foreign excluded)", async () => {
    const root = tempRoot()
    const project = "demo-project-00000000"
    const now = Date.now()
    try {
      mkdirSync(join(root, project), { recursive: true })
      await writeCorrelation(root, project, record({ tool_use_id: "live-janus", subagent_id: "sa-live" }))
      await writeCorrelation(root, project, record({ tool_use_id: "stale-janus", subagent_id: "sa-stale" }))
      await writeCorrelation(
        root,
        project,
        record({ tool_use_id: "live-foreign", kind: "foreign", subagent_id: "sa-foreign" }),
      )
      const stale = join(root, project, `${sha256Hex("stale-janus")}.json`)
      const old = new Date(now - GROK_ACTIVE_MAX_AGE_MS - 60_000)
      utimesSync(stale, old, old)

      expect(await countLiveJanusCorrelations(root, project, now)).toBe(1)
      expect((await listCorrelations(root, project)).length).toBe(3)
      expect((await findCorrelationBySubagentId(root, project, "sa-live"))?.tool_use_id).toBe("live-janus")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("treats a corrupt correlation as absent", async () => {
    const root = tempRoot()
    const project = "demo-project-00000000"
    try {
      mkdirSync(join(root, project), { recursive: true })
      writeFileSync(correlationPath(root, project, "broken"), "{ not json", "utf8")
      expect(await readCorrelation(root, project, "broken")).toBeUndefined()
      expect(await countLiveJanusCorrelations(root, project, Date.now())).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
