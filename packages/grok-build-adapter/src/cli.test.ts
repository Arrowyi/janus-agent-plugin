import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import {
  buildGrokValidateReport,
  runGrokCli,
  scanGrokLiveness,
  validateExitCode,
  type GrokCliDeps,
  type GrokValidateReport,
} from "./cli.ts"
import type { GrokExportContext } from "./exporter.ts"
import { writeCorrelation, type CorrelationRecord } from "./hook-correlation.ts"
import { createHookTestEnv, type HookTestEnv } from "./hook-test-support.ts"
import type { GrokSweepResult } from "./hook-sweep.ts"
import { GROK_BUILD_MODEL_CATALOG, type GrokModelsProbe } from "./model-catalog.ts"
import { resolveGrokToolMapPath } from "./tool-map.ts"

const BUN = "/opt/test/bin/bun"
const NOW = 1_800_000_000_000

let fixtures: HookTestEnv[] = []
afterEach(() => {
  for (const h of fixtures) h.cleanup()
  fixtures = []
})

interface Harness {
  readonly h: HookTestEnv
  readonly deps: GrokCliDeps
  readonly out: string[]
  readonly err: string[]
  readonly sweeps: { force?: boolean }[]
  run(...argv: string[]): Promise<number>
  text(): string
}

function makeHarness(options: { config?: unknown; probe?: () => GrokModelsProbe; now?: number } = {}): Harness {
  const h = createHookTestEnv(options.config)
  fixtures.push(h)
  const installRoot = join(h.root, "install")
  mkdirSync(join(installRoot, "dist"), { recursive: true })
  writeFileSync(join(installRoot, "dist", "grok-hook-runner.js"), "//\n", "utf8")
  writeFileSync(join(installRoot, "dist", "memory-mcp-server.js"), "//\n", "utf8")
  const context: GrokExportContext = {
    env: h.env,
    cursorDir: h.cursorDir,
    installRoot,
    bunPath: BUN,
    directory: h.workspace,
  }
  const out: string[] = []
  const err: string[] = []
  const sweeps: { force?: boolean }[] = []
  const emptySweep: GrokSweepResult = {
    skipped: false,
    activeDeleted: [],
    journalDeleted: [],
    journalDeletionSkipped: false,
  }
  const deps: GrokCliDeps = {
    context,
    now: () => options.now ?? NOW,
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    ...(options.probe === undefined ? {} : { probeModels: options.probe }),
    runSweep: async (input) => {
      sweeps.push(input.force === undefined ? {} : { force: input.force })
      return emptySweep
    },
  }
  return {
    h,
    deps,
    out,
    err,
    sweeps,
    run: (...argv) => runGrokCli(argv, deps),
    text: () => [...out, ...err].join("\n"),
  }
}

function janusCorrelation(h: HookTestEnv, createdAt: number): CorrelationRecord {
  return {
    v: 1,
    kind: "janus",
    tool_use_id: "toolu_1",
    subagent_type: "janus-agent-code-engineer-junior",
    project_id: h.projectID,
    workspace: h.workspace,
    created_at: createdAt,
    role: "code-engineer-junior",
  }
}

function touch(path: string, ms: number): void {
  utimesSync(path, new Date(ms), new Date(ms))
}

async function writeActiveCorrelation(h: HookTestEnv, record: CorrelationRecord, mtimeMs: number): Promise<void> {
  await writeCorrelation(h.activeRoot, h.projectID, record)
  const dir = join(h.activeRoot, h.projectID)
  for (const name of readdirSync(dir)) touch(join(dir, name), mtimeMs)
}

function writeJournal(h: HookTestEnv, agentId: string, mtimeMs: number): void {
  const dir = join(h.journalRoot, h.projectID)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${agentId}.jsonl`)
  writeFileSync(path, "{}\n", "utf8")
  touch(path, mtimeMs)
}

describe("janus-grok usage", () => {
  it("prints usage for --help (exit 0), no command (exit 2) and an unknown command (exit 2)", async () => {
    const harness = makeHarness()
    expect(await harness.run("--help")).toBe(0)
    expect(harness.out.join("\n")).toContain("validate [--expect-active]")
    expect(await harness.run()).toBe(2)
    expect(await harness.run("frobnicate")).toBe(2)
    expect(harness.err.join("\n")).toContain('unknown command "frobnicate"')
  })
})

describe("janus-grok install / sync / uninstall", () => {
  it("install exports the surface and reports the summary without sweeping", async () => {
    const harness = makeHarness()
    expect(await harness.run("install")).toBe(0)
    expect(readdirSync(join(harness.h.cursorDir, "agents"))).toHaveLength(17)
    expect(harness.text()).toContain("agents:   17 created")
    expect(harness.text()).toContain("grok-tool-map.json: seeded")
    expect(harness.sweeps).toEqual([])
  })

  it("sync is idempotent, runs the gated sweep, and preserves userModified tool-map entries", async () => {
    const harness = makeHarness()
    await harness.run("install")
    const path = resolveGrokToolMapPath(harness.h.env) as string
    const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    map.Shell = { action: "shell", patternField: "cmd", userModified: true }
    writeFileSync(path, JSON.stringify(map, null, 2), "utf8")

    harness.out.length = 0
    expect(await harness.run("sync")).toBe(0)
    const first = harness.text()
    expect(first).toContain("preserved userModified: Shell")
    expect(JSON.parse(readFileSync(path, "utf8")).Shell).toEqual({
      action: "shell",
      patternField: "cmd",
      userModified: true,
    })
    expect(harness.sweeps).toEqual([{}])

    harness.out.length = 0
    expect(await harness.run("sync")).toBe(0)
    expect(harness.text()).toContain("agents:   17 unchanged")
    expect(harness.text()).toContain("grok-tool-map.json: unchanged")
  })

  it("sync exits 1 and names the fail-closed consequence when the tool map is corrupt", async () => {
    const harness = makeHarness()
    await harness.run("install")
    const path = resolveGrokToolMapPath(harness.h.env) as string
    writeFileSync(path, "{ broken", "utf8")
    harness.out.length = 0
    expect(await harness.run("sync")).toBe(1)
    expect(harness.text()).toContain("grok-tool-map.json: CORRUPT")
    expect(readFileSync(path, "utf8")).toBe("{ broken")
  })

  it("a failed export (unpinned model) exits 1 with the problems and writes nothing", async () => {
    const harness = makeHarness({ config: { code_reviewer_junior_model: "auto-smart" } })
    expect(await harness.run("sync")).toBe(1)
    expect(harness.err.join("\n")).toContain("export refused")
    expect(harness.err.join("\n")).toContain("is not pinned")
    expect(() => statSync(harness.h.cursorDir)).toThrow()
  })

  it("a same-family pair exports with an advisory warning and exits 0", async () => {
    const harness = makeHarness({ config: { code_reviewer_junior_model: "glm-5.3-flash" } })
    expect(await harness.run("sync")).toBe(0)
    expect(harness.text()).toContain("warning:")
    expect(harness.text()).toContain('shares family "glm"')
    expect(() => statSync(harness.h.cursorDir)).not.toThrow()
  })

  it("uninstall removes only Janus-owned files and reports what it left", async () => {
    const harness = makeHarness()
    mkdirSync(join(harness.h.cursorDir, "agents"), { recursive: true })
    writeFileSync(join(harness.h.cursorDir, "agents", "keep-me.md"), "foreign\n", "utf8")
    await harness.run("install")
    harness.out.length = 0
    expect(await harness.run("uninstall")).toBe(0)
    expect(readdirSync(join(harness.h.cursorDir, "agents"))).toEqual(["keep-me.md"])
    expect(harness.text()).toContain("left in place (your data)")
    expect(harness.text()).toContain("grok-tool-map.json")
  })

  it("validate owns the --skip-task preToolUse entry (0 drift) and uninstall leaves no hook residue", async () => {
    const harness = makeHarness()
    await harness.run("install")
    const hooksPath = join(harness.h.cursorDir, "hooks.json")
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, { command: string }[]> }
    expect(hooks.hooks.preToolUse?.map((entry) => entry.command.split(" --event ")[1])).toEqual([
      "preToolUse",
      "preToolUse --skip-task",
    ])

    const report = await buildGrokValidateReport(harness.deps, { expectActive: false, windowHours: 24, sweep: false })
    expect("error" in report.install).toBe(false)
    if (!("error" in report.install)) {
      expect(report.install.hooks).toBe("ok")
      expect(report.install.problems).toEqual([])
    }
    expect(report.outcome).toBe("unknown")

    expect(await harness.run("uninstall")).toBe(0)
    expect(() => statSync(hooksPath)).toThrow()
  })
})

describe("janus-grok models", () => {
  it("lists the live probe result and annotates catalog entries", async () => {
    const harness = makeHarness({ probe: () => ({ source: "live", ids: ["glm-5.3", "mystery-model-9"] }) })
    expect(await harness.run("models")).toBe(0)
    const text = harness.text()
    expect(text).toContain("Models (live: `grok models`):")
    expect(text).toContain("glm-5.3  vendor=zhipu evidence=verified-observed prompt-block=glm53")
    expect(text).toContain("mystery-model-9  (not in the built-in catalog)")
    expect(text).toContain("tech-lead")
    expect(text).toContain("[default]")
  })

  it("falls back to the verified catalog when the grok CLI is unavailable", async () => {
    const harness = makeHarness({ probe: () => ({ source: "catalog", ids: GROK_BUILD_MODEL_CATALOG.map((e) => e.id) }) })
    expect(await harness.run("models")).toBe(0)
    expect(harness.text()).toContain("built-in verified catalog")
    expect(harness.text()).toContain("composer-2.5")
  })

  it("marks config-sourced models and reports a same-family pair as an advisory with exit 0", async () => {
    const harness = makeHarness({ config: { tech_lead_model: "gemini-4-argon", code_reviewer_junior_model: "glm-5.3-flash" } })
    expect(await harness.run("models")).toBe(0)
    expect(harness.text()).toMatch(/tech-lead\s+gemini-4-argon\s+\[config\]/)
    expect(harness.text()).toContain("cross-family advisory:")
    expect(harness.text()).toContain('shares family "glm"')
  })

  it("reports an unpinned role model with exit 1", async () => {
    const harness = makeHarness({ config: { code_reviewer_junior_model: "auto-smart" } })
    expect(await harness.run("models")).toBe(1)
    expect(harness.text()).toContain("cross-family check:")
    expect(harness.text()).toContain("is not pinned")
  })
})

describe("janus-grok validate — four outcomes (guardrails 0.2 / 0.3)", () => {
  it("healthy: install intact, tool map valid, recent Janus activity", async () => {
    const harness = makeHarness()
    await harness.run("install")
    await writeActiveCorrelation(harness.h, janusCorrelation(harness.h, NOW - 60_000), NOW - 60_000)
    harness.out.length = 0
    expect(await harness.run("validate", "--expect-active")).toBe(0)
    expect(harness.text()).toContain("validate: healthy")
    expect(harness.text()).toContain("1 janus correlation(s)")
  })

  it("healthy via a recently touched journal-grok journal", async () => {
    const harness = makeHarness()
    await harness.run("install")
    writeJournal(harness.h, "agent-uuid-1", NOW - 3_600_000)
    const report = await buildGrokValidateReport(harness.deps, { expectActive: false, windowHours: 24, sweep: false })
    expect(report.outcome).toBe("healthy")
    expect(report.liveness.recentJournals).toBe(1)
  })

  it("unknown by default when there is no Janus activity — never `hooks inert`", async () => {
    const harness = makeHarness()
    await harness.run("install")
    harness.out.length = 0
    expect(await harness.run("validate")).toBe(0)
    expect(harness.text()).toContain("validate: unknown")
    expect(harness.text()).not.toContain("hooks inert")
    expect(harness.text()).toContain("cannot tell")
  })

  it("reports `hooks inert` ONLY under --expect-active, and exits non-zero", async () => {
    const harness = makeHarness()
    await harness.run("install")
    harness.out.length = 0
    expect(await harness.run("validate", "--expect-active")).toBe(1)
    expect(harness.text()).toContain("validate: hooks inert")
  })

  it("ignores stale evidence and foreign-only launches when judging Janus liveness", async () => {
    const harness = makeHarness()
    await harness.run("install")
    // A 3-day-old journal and a recent FOREIGN correlation are not Janus activity.
    writeJournal(harness.h, "old-agent", NOW - 3 * 86_400_000)
    await writeActiveCorrelation(
      harness.h,
      { ...janusCorrelation(harness.h, NOW), kind: "foreign", tool_use_id: "toolu_f", subagent_type: "explore" },
      NOW - 1000,
    )
    const defaultMode = await buildGrokValidateReport(harness.deps, { expectActive: false, windowHours: 24, sweep: false })
    expect(defaultMode.outcome).toBe("unknown")
    expect(defaultMode.liveness.foreignCorrelations).toBe(1)
    expect(defaultMode.liveness.janusCorrelations).toBe(0)
    const expecting = await buildGrokValidateReport(harness.deps, { expectActive: true, windowHours: 24, sweep: false })
    expect(expecting.outcome).toBe("hooks-inert")
    // A wider window sees the old journal.
    const wide = await buildGrokValidateReport(harness.deps, { expectActive: true, windowHours: 24 * 7, sweep: false })
    expect(wide.outcome).toBe("healthy")
  })

  it("tool-map corruption outranks liveness and names the fail-closed consequence", async () => {
    const harness = makeHarness()
    await harness.run("install")
    await writeActiveCorrelation(harness.h, janusCorrelation(harness.h, NOW), NOW - 1000)
    const path = resolveGrokToolMapPath(harness.h.env) as string
    writeFileSync(path, JSON.stringify({ Shell: { action: "shell", surprise: true } }), "utf8")
    harness.out.length = 0
    expect(await harness.run("validate", "--expect-active")).toBe(1)
    const text = harness.text()
    expect(text).toContain("validate: tool-map corrupt")
    expect(text).toContain("grok-tool-map.json: CORRUPT at")
    expect(text).toContain("reason:")
    expect(text).toContain("fail-closed: every Janus-correlated subagent tool call is DENIED")
    expect(text).not.toContain("hooks inert")
  })

  it("an uninstalled or drifted tree is an install problem, not `hooks inert`", async () => {
    const harness = makeHarness()
    expect(await harness.run("validate", "--expect-active")).toBe(1)
    expect(harness.text()).toContain("validate: install problem")
    expect(harness.text()).not.toContain("hooks inert")

    await harness.run("install")
    writeFileSync(
      join(harness.h.configDir, "grok-build.jsonc"),
      JSON.stringify({ tech_lead_model: "gemini-4-argon" }),
      "utf8",
    )
    harness.out.length = 0
    expect(await harness.run("validate")).toBe(1)
    expect(harness.text()).toContain('janus-agent-tech-lead.md pins "glm-5.3" but the config resolves "gemini-4-argon"')
  })

  it("--sweep runs a forced sweep first; --json emits the structured report", async () => {
    const harness = makeHarness()
    await harness.run("install")
    harness.out.length = 0
    expect(await harness.run("validate", "--sweep", "--json")).toBe(0)
    expect(harness.sweeps).toEqual([{ force: true }])
    const report = JSON.parse(harness.out.join("\n")) as GrokValidateReport
    expect(report.outcome).toBe("unknown")
    expect(report.sweep?.skipped).toBe(false)
  })

  it("rejects a malformed --window-hours", async () => {
    const harness = makeHarness()
    expect(await harness.run("validate", "--window-hours", "0")).toBe(2)
    expect(harness.err.join("\n")).toContain("--window-hours")
  })

  it("exit codes: only healthy and the honest unknown succeed", () => {
    expect(validateExitCode("healthy")).toBe(0)
    expect(validateExitCode("unknown")).toBe(0)
    for (const outcome of ["hooks-inert", "tool-map-corrupt", "install-problem"] as const) {
      expect(validateExitCode(outcome)).toBe(1)
    }
  })

  it("surfaces the hook error log size when the runner has logged exceptions", async () => {
    const harness = makeHarness()
    await harness.run("install")
    mkdirSync(harness.h.stateRoot, { recursive: true })
    writeFileSync(join(harness.h.stateRoot, "grok-hook-errors.log"), "boom\n", "utf8")
    const report = await buildGrokValidateReport(harness.deps, { expectActive: false, windowHours: 24, sweep: false })
    expect(report.errorLogBytes).toBe(5)
  })
})

describe("janus-grok validate — inspection failures are not absence (F5)", () => {
  /** Plant a regular file where a state directory belongs: readdir fails with ENOTDIR, not ENOENT. */
  function blockWithFile(path: string): void {
    rmSync(path, { recursive: true, force: true })
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, "not a directory\n", "utf8")
  }

  it("an unreadable grok-active root under --expect-active is an inspect failure, never `hooks inert`", async () => {
    const harness = makeHarness()
    await harness.run("install")
    blockWithFile(harness.h.activeRoot)
    harness.out.length = 0
    expect(await harness.run("validate", "--expect-active")).toBe(1)
    const text = harness.text()
    expect(text).toContain("validate: liveness not inspectable")
    expect(text).not.toContain("hooks inert")
    expect(text).toContain("grok-active")
  })

  it("an unreadable journal-grok root is an inspect failure in the default mode too (not a quiet `unknown`)", async () => {
    const harness = makeHarness()
    await harness.run("install")
    blockWithFile(harness.h.journalRoot)
    const report = await buildGrokValidateReport(harness.deps, { expectActive: false, windowHours: 24, sweep: false })
    expect(report.outcome).toBe("inspect-failed")
    expect(report.liveness.inspectFailures?.join("\n")).toContain("journal-grok")
    expect(validateExitCode(report.outcome)).toBe(1)
  })

  it("an unreadable project directory and unreadable correlation records are surfaced distinctly", async () => {
    const harness = makeHarness()
    await harness.run("install")
    const projectDir = join(harness.h.activeRoot, harness.h.projectID)
    mkdirSync(projectDir, { recursive: true })
    // A directory named like a record (EISDIR on read) and a half-written record (not JSON).
    mkdirSync(join(projectDir, "a.json"))
    writeFileSync(join(projectDir, "b.json"), "{ half", "utf8")
    const now = Date.now()
    const report = await buildGrokValidateReport(
      { ...harness.deps, now: () => now },
      { expectActive: true, windowHours: 24, sweep: false },
    )
    expect(report.outcome).toBe("inspect-failed")
    expect(report.liveness.inspectFailures).toHaveLength(2)
    expect(report.liveness.janusCorrelations).toBe(0)
  })

  it("a real permission denial on journal-grok is reported (self-skips where permissions are not enforced)", async () => {
    const harness = makeHarness()
    await harness.run("install")
    const projectDir = join(harness.h.journalRoot, harness.h.projectID)
    mkdirSync(projectDir, { recursive: true })
    chmodSync(harness.h.journalRoot, 0o000)
    try {
      let enforced = false
      try {
        readdirSync(harness.h.journalRoot)
      } catch {
        enforced = true
      }
      if (!enforced) return
      const report = await buildGrokValidateReport(harness.deps, { expectActive: true, windowHours: 24, sweep: false })
      expect(report.outcome).toBe("inspect-failed")
      expect(report.liveness.inspectFailures?.join("\n")).toMatch(/EACCES|EPERM/)
    } finally {
      chmodSync(harness.h.journalRoot, 0o700)
    }
  })

  it("positive Janus evidence still wins over an unrelated unreadable path, and the failure stays visible", async () => {
    const harness = makeHarness()
    await harness.run("install")
    await writeActiveCorrelation(harness.h, janusCorrelation(harness.h, NOW - 60_000), NOW - 60_000)
    blockWithFile(harness.h.journalRoot)
    harness.out.length = 0
    expect(await harness.run("validate", "--expect-active")).toBe(0)
    expect(harness.text()).toContain("validate: healthy")
    expect(harness.text()).toContain("journal-grok")
  })

  it("true absence (missing roots, a missing project dir) stays non-evidence: `hooks inert` is still affirmed under --expect-active", async () => {
    const harness = makeHarness()
    await harness.run("install")
    const report = await buildGrokValidateReport(harness.deps, { expectActive: true, windowHours: 24, sweep: false })
    expect(report.outcome).toBe("hooks-inert")
    expect(report.liveness.inspectFailures).toBeUndefined()
  })

  it("inspect-failed exits non-zero", () => {
    expect(validateExitCode("inspect-failed")).toBe(1)
  })
})

describe("janus-grok validate — a requested --sweep that fails is never swallowed (F5)", () => {
  const throwingSweep: GrokCliDeps["runSweep"] = async () => {
    throw new Error("disk on fire")
  }

  it("surfaces the rejection in the human report and exits non-zero", async () => {
    const harness = makeHarness()
    await harness.run("install")
    harness.out.length = 0
    expect(await runGrokCli(["validate", "--sweep"], { ...harness.deps, runSweep: throwingSweep })).toBe(1)
    const text = harness.text()
    expect(text).toContain("sweep: FAILED")
    expect(text).toContain("disk on fire")
  })

  it("surfaces the rejection in the JSON report and exits non-zero", async () => {
    const harness = makeHarness()
    await harness.run("install")
    harness.out.length = 0
    expect(await runGrokCli(["validate", "--sweep", "--json"], { ...harness.deps, runSweep: throwingSweep })).toBe(1)
    const report = JSON.parse(harness.out.join("\n")) as GrokValidateReport
    expect(report.sweepError).toContain("disk on fire")
    expect(report.sweep).toBeUndefined()
  })

  it("without --sweep a throwing sweeper is never invoked", async () => {
    const harness = makeHarness()
    await harness.run("install")
    expect(await runGrokCli(["validate", "--json"], { ...harness.deps, runSweep: throwingSweep })).toBe(0)
  })
})

describe("scanGrokLiveness", () => {
  it("is read-only and tolerates missing state trees", async () => {
    const h = createHookTestEnv()
    fixtures.push(h)
    const report = await scanGrokLiveness(h.env, NOW, 24)
    expect(report).toEqual({
      windowHours: 24,
      janusCorrelations: 0,
      foreignCorrelations: 0,
      recentJournals: 0,
      totalJournals: 0,
      recentJanusActivity: false,
    })
    expect(() => statSync(h.stateRoot)).toThrow()
  })
})
