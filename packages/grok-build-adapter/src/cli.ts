#!/usr/bin/env bun
/**
 * `bin/janus-grok`: the Grok Build adapter's operator CLI.
 *
 *   janus-grok install | sync        export the Janus surface into ~/.cursor
 *   janus-grok uninstall             remove only Janus-owned files/entries
 *   janus-grok models                list native models + the effective role pins
 *   janus-grok validate [flags]      install drift, tool-map health, hook liveness
 *
 * `validate` liveness semantics (plan guardrail 0.3): with no recent Janus
 * activity the default verdict is `unknown` — "never used" cannot be told from
 * "hooks not firing". `hooks inert` is reported ONLY under `--expect-active`,
 * where the operator asserts a Janus dispatch just happened, and only when the
 * evidence trees were genuinely inspected: a missing path is absence, but one
 * that cannot be read (EACCES, EIO, a file where a directory belongs, an
 * unreadable record) is an operational failure reported as `inspect-failed`,
 * never as "hooks inert". A requested `--sweep` that fails is reported in both
 * report forms and fails the exit status. A present but
 * corrupt `grok-tool-map.json` outranks everything (guardrail 0.2): it is
 * reported together with its fail-closed consequence.
 *
 * Every function takes explicit roots (`cursorDir`, `installRoot`, an env
 * record); only `main()` derives the real ones.
 */
import { readFile, readdir, stat } from "node:fs/promises"
import { join } from "node:path"

import { AGENT_ROLES } from "@janus-agent/agent-runtime"

import { loadGrokBuildConfig } from "./config.ts"
import {
  GrokExportError,
  checkExportedRoleModels,
  exportGrok,
  inspectGrokInstall,
  renderExportResult,
  resolveGrokExportContext,
  resolveGrokRoleModels,
  uninstallGrok,
  type GrokExportContext,
  type GrokExportResult,
  type GrokInstallInspection,
} from "./exporter.ts"
import { parseCorrelation } from "./hook-correlation.ts"
import {
  resolveGrokActiveRoot,
  resolveGrokErrorLogPath,
  resolveGrokJournalRoot,
} from "./hook-paths.ts"
import { runGrokSweep, type GrokSweepResult } from "./hook-sweep.ts"
import {
  GROK_BUILD_MODEL_CATALOG,
  GROK_BUILD_MODEL_DEFAULTS,
  createGrokBuildModelIdentityResolver,
  probeGrokModels,
  type GrokModelsProbe,
} from "./model-catalog.ts"
import { readGrokToolMap, type GrokToolMapState } from "./tool-map.ts"

/** The hours of Janus activity `validate` treats as "recent" by default. */
export const GROK_VALIDATE_DEFAULT_WINDOW_HOURS = 24

/** The overall `validate` verdict. */
export type GrokValidateOutcome =
  | "healthy"
  | "unknown"
  | "hooks-inert"
  | "tool-map-corrupt"
  | "install-problem"
  | "inspect-failed"

export interface GrokLivenessReport {
  readonly windowHours: number
  /** Live (`grok-active/`) `kind: "janus"` correlations inside the window. */
  readonly janusCorrelations: number
  /** `kind: "foreign"` correlations inside the window (hooks fired, but not for Janus). */
  readonly foreignCorrelations: number
  /** `journal-grok/` journals touched inside the window. */
  readonly recentJournals: number
  readonly totalJournals: number
  /** Newest Janus activity evidence (ms epoch), when any exists. */
  readonly newestJanusActivityMs?: number
  /** True when Janus-specific evidence exists inside the window. */
  readonly recentJanusActivity: boolean
  /**
   * Operational read failures (unreadable directories or records), present only
   * when there were any. Missing paths and races are absence, not failures.
   */
  readonly inspectFailures?: readonly string[]
}

export interface GrokValidateReport {
  readonly outcome: GrokValidateOutcome
  readonly expectActive: boolean
  readonly toolMap:
    | { readonly status: "absent" | "loaded"; readonly path: string | undefined }
    | { readonly status: "error"; readonly path: string | undefined; readonly reason: string; readonly consequence: string }
  readonly install: GrokInstallInspection | { readonly error: string }
  readonly liveness: GrokLivenessReport
  readonly errorLogBytes?: number
  readonly sweep?: GrokSweepResult
  /** Why a REQUESTED `--sweep` failed; present only then. */
  readonly sweepError?: string
}

/** Explicit dependencies of the CLI; `main()` fills them from the real process. */
export interface GrokCliDeps {
  readonly context: GrokExportContext
  readonly now: () => number
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  /** Probe seam; defaults to the read-only `grok models` probe. */
  readonly probeModels?: () => GrokModelsProbe
  readonly runSweep?: typeof runGrokSweep
}

const USAGE = `用法: janus-grok <命令>
  install                  导出 Janus 到 ~/.cursor（agents / commands / skills / mcp.json / hooks.json）
  sync                     幂等重新导出（保留 userModified 的 tool-map 条目）并按小时门限清扫陈旧证据
  uninstall                仅移除 Janus 自有文件与条目（外来文件、外来 MCP/hook 不动）
  models                   列出 Grok Build 原生模型（已装 grok CLI 时只读探测，否则用内置目录）与各角色生效模型
  validate [--expect-active] [--window-hours N] [--sweep] [--json]
                           报告安装漂移、grok-tool-map.json 健康度与 hook 活性。
                           默认无近期 Janus 活动 → unknown；仅 --expect-active 时才报 hooks inert。
`

interface ParsedArgs {
  readonly positional: readonly string[]
  readonly flags: ReadonlyMap<string, string | true>
}

function parseArgs(argv: readonly string[], withValue: ReadonlySet<string>): ParsedArgs {
  const positional: string[] = []
  const flags = new Map<string, string | true>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg.startsWith("--")) {
      if (withValue.has(arg)) {
        flags.set(arg, argv[index + 1] ?? "")
        index += 1
      } else {
        flags.set(arg, true)
      }
    } else if (arg === "-h") {
      flags.set("--help", true)
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

/* ------------------------------------------------------------------------- *
 * export / uninstall rendering
 * ------------------------------------------------------------------------- */

async function runExport(
  command: "install" | "sync",
  deps: GrokCliDeps,
): Promise<number> {
  let result: GrokExportResult
  try {
    result = await exportGrok(deps.context)
  } catch (error) {
    reportFailure(deps, error)
    return 1
  }
  deps.out(`janus-grok ${command}: exported to ${deps.context.cursorDir}`)
  for (const line of renderExportResult(result)) deps.out(`  ${line}`)

  if (command === "sync") {
    try {
      const sweep = await (deps.runSweep ?? runGrokSweep)({ env: deps.context.env, now: deps.now() })
      deps.out(
        sweep.skipped
          ? "  sweep: skipped (ran within the last hour)"
          : `  sweep: ${sweep.activeDeleted.length} stale correlation(s), ${sweep.journalDeleted.length} aged journal(s) removed${
              sweep.journalDeletionSkipped ? " (journal deletion skipped: incomplete reference evidence)" : ""
            }`,
      )
    } catch (error) {
      deps.err(`janus-grok sync: sweep failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  deps.out("  Restart Grok Build (or reload hooks) so the new agents and hooks take effect.")
  return result.toolMap.status === "corrupt" ? 1 : 0
}

function reportFailure(deps: GrokCliDeps, error: unknown): void {
  if (error instanceof GrokExportError) {
    deps.err("janus-grok: export refused (nothing was written beyond what is listed):")
    for (const problem of error.problems) deps.err(`  - ${problem}`)
    return
  }
  deps.err(`janus-grok: ${error instanceof Error ? error.message : String(error)}`)
}

async function runUninstall(deps: GrokCliDeps): Promise<number> {
  try {
    const result = await uninstallGrok(deps.context)
    deps.out(`janus-grok uninstall: ${result.removed.length} Janus path(s) removed from ${deps.context.cursorDir}`)
    for (const outcome of result.removed) deps.out(`  removed: ${outcome.path}${outcome.note === undefined ? "" : ` (${outcome.note})`}`)
    for (const outcome of result.kept) deps.out(`  kept (foreign): ${outcome.path}`)
    deps.out(`  left in place (your data): ${result.leftInPlace.join(", ")}`)
    return 0
  } catch (error) {
    reportFailure(deps, error)
    return 1
  }
}

/* ------------------------------------------------------------------------- *
 * models
 * ------------------------------------------------------------------------- */

async function runModels(deps: GrokCliDeps): Promise<number> {
  const probe = (deps.probeModels ?? probeGrokModels)()
  deps.out(
    probe.source === "live"
      ? "Models (live: `grok models`):"
      : "Models (built-in verified catalog; the `grok` CLI was not available):",
  )
  const known = new Map(GROK_BUILD_MODEL_CATALOG.map((entry) => [entry.id, entry]))
  for (const id of probe.ids) {
    const entry = known.get(id)
    deps.out(
      entry === undefined
        ? `  ${id}  (not in the built-in catalog)`
        : `  ${id}  vendor=${entry.vendor} evidence=${entry.evidence} prompt-block=${entry.promptBlockShipped ? entry.promptKey : "none"}`,
    )
  }

  try {
    const config = await loadGrokBuildConfig(deps.context.env)
    const models = resolveGrokRoleModels(config, deps.context.defaultModels ?? GROK_BUILD_MODEL_DEFAULTS)
    deps.out("Effective role models (config over shipped default):")
    for (const role of AGENT_ROLES) {
      const origin = (config as Record<string, unknown>)[`${role.replace(/-/g, "_")}_model`] === undefined ? "default" : "config"
      deps.out(`  ${role.padEnd(24)} ${models[role]}  [${origin}]`)
    }
    const { errors, advisories } = checkExportedRoleModels(models, createGrokBuildModelIdentityResolver(config.model_aliases))
    for (const problem of errors) deps.out(`  cross-family check: ${problem}`)
    for (const advisory of advisories) deps.out(`  cross-family advisory: ${advisory}`)
    return errors.length > 0 ? 1 : 0
  } catch (error) {
    deps.err(`janus-grok models: cannot resolve the role models: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

/* ------------------------------------------------------------------------- *
 * validate
 * ------------------------------------------------------------------------- */

/** Only a missing path is absence; every other failure is operational. */
function isAbsentError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
}

function failureText(path: string, what: string, error: unknown): string {
  return `${path}: ${what} (${error instanceof Error ? error.message : String(error)})`
}

/** List a directory: a missing one is empty, any other failure is recorded and also empty. */
async function listDir(path: string, failures: string[]): Promise<string[]> {
  try {
    return await readdir(path)
  } catch (error) {
    if (!isAbsentError(error)) failures.push(failureText(path, "cannot read directory", error))
    return []
  }
}

/** Read-only scan of `grok-active/` and `journal-grok/` for Janus activity evidence. */
export async function scanGrokLiveness(
  env: NodeJS.ProcessEnv,
  now: number,
  windowHours: number,
): Promise<GrokLivenessReport> {
  const cutoff = now - windowHours * 3_600_000
  let janusCorrelations = 0
  let foreignCorrelations = 0
  let recentJournals = 0
  let totalJournals = 0
  let newest: number | undefined
  const failures: string[] = []

  const note = (mtimeMs: number): void => {
    if (newest === undefined || mtimeMs > newest) newest = mtimeMs
  }

  const activeRoot = resolveGrokActiveRoot(env)
  for (const project of await listDir(activeRoot, failures)) {
    for (const name of await listDir(join(activeRoot, project), failures)) {
      if (!name.endsWith(".json")) continue
      const path = join(activeRoot, project, name)
      try {
        const info = await stat(path)
        if (!(info.mtimeMs >= cutoff)) continue
        const record = parseCorrelation(JSON.parse(await readFile(path, "utf8")))
        if (record === undefined) {
          failures.push(`${path}: not a valid correlation record`)
          continue
        }
        if (record.kind === "janus") {
          janusCorrelations += 1
          note(info.mtimeMs)
        } else {
          foreignCorrelations += 1
        }
      } catch (error) {
        // A record swept between the listing and the read is a race, not a failure.
        if (!isAbsentError(error)) failures.push(failureText(path, "unreadable correlation record", error))
      }
    }
  }

  const journalRoot = resolveGrokJournalRoot(env)
  for (const project of await listDir(journalRoot, failures)) {
    for (const name of await listDir(join(journalRoot, project), failures)) {
      if (!name.endsWith(".jsonl")) continue
      totalJournals += 1
      try {
        const info = await stat(join(journalRoot, project, name))
        if (info.mtimeMs >= cutoff) {
          recentJournals += 1
          note(info.mtimeMs)
        }
      } catch (error) {
        // Raced with a sweep: not evidence; anything else is a failure to inspect.
        if (!isAbsentError(error)) failures.push(failureText(join(journalRoot, project, name), "cannot stat journal", error))
      }
    }
  }

  return {
    windowHours,
    janusCorrelations,
    foreignCorrelations,
    recentJournals,
    totalJournals,
    ...(newest === undefined ? {} : { newestJanusActivityMs: newest }),
    recentJanusActivity: janusCorrelations > 0 || recentJournals > 0,
    ...(failures.length === 0 ? {} : { inspectFailures: failures }),
  }
}

const TOOL_MAP_CORRUPT_CONSEQUENCE =
  "fail-closed: every Janus-correlated subagent tool call is DENIED until the file is fixed or removed (defaults are never silently restored)"

function toolMapSection(state: GrokToolMapState): GrokValidateReport["toolMap"] {
  if (state.status === "error") {
    return { status: "error", path: state.path, reason: state.reason, consequence: TOOL_MAP_CORRUPT_CONSEQUENCE }
  }
  return { status: state.status, path: state.path }
}

/** Compute the full validate report (read-only except the optional sweep). */
export async function buildGrokValidateReport(
  deps: GrokCliDeps,
  options: { readonly expectActive: boolean; readonly windowHours: number; readonly sweep: boolean },
): Promise<GrokValidateReport> {
  const env = deps.context.env
  const now = deps.now()

  let sweep: GrokSweepResult | undefined
  let sweepError: string | undefined
  if (options.sweep) {
    try {
      sweep = await (deps.runSweep ?? runGrokSweep)({ env, now, force: true })
    } catch (error) {
      sweepError = error instanceof Error ? error.message : String(error)
    }
  }

  const toolMap = toolMapSection(await readGrokToolMap(env))
  let install: GrokValidateReport["install"]
  try {
    install = await inspectGrokInstall(deps.context)
  } catch (error) {
    install = { error: error instanceof Error ? error.message : String(error) }
  }
  const liveness = await scanGrokLiveness(env, now, options.windowHours)

  let errorLogBytes: number | undefined
  try {
    errorLogBytes = (await stat(resolveGrokErrorLogPath(env))).size
  } catch {
    errorLogBytes = undefined
  }

  const installOk = !("error" in install) && install.problems.length === 0
  let outcome: GrokValidateOutcome
  if (toolMap.status === "error") outcome = "tool-map-corrupt"
  else if (!installOk) outcome = "install-problem"
  else if (liveness.recentJanusActivity) outcome = "healthy"
  else if (liveness.inspectFailures !== undefined) outcome = "inspect-failed"
  else outcome = options.expectActive ? "hooks-inert" : "unknown"

  return {
    outcome,
    expectActive: options.expectActive,
    toolMap,
    install,
    liveness,
    ...(errorLogBytes === undefined ? {} : { errorLogBytes }),
    ...(sweep === undefined ? {} : { sweep }),
    ...(sweepError === undefined ? {} : { sweepError }),
  }
}

/** Exit code per outcome: only `healthy` and the honest `unknown` succeed. */
export function validateExitCode(outcome: GrokValidateOutcome): number {
  return outcome === "healthy" || outcome === "unknown" ? 0 : 1
}

/** The report's exit code: the outcome's, forced non-zero by a failed requested sweep. */
export function validateReportExitCode(report: GrokValidateReport): number {
  return report.sweepError === undefined ? validateExitCode(report.outcome) : 1
}

const OUTCOME_HEADLINE: Record<GrokValidateOutcome, string> = {
  healthy: "healthy — install intact, tool map valid, recent Janus activity observed",
  unknown:
    "unknown — install intact and tool map valid, but no recent Janus activity: this cannot tell \"never used\" from \"hooks not firing\". Run a Janus dispatch, then `validate --expect-active`.",
  "hooks-inert":
    "hooks inert — --expect-active asserted recent Janus dispatch activity, but no grok-active/ correlation or journal-grok/ journal exists inside the window: the hooks are not firing (check hooks.json, the runner path and grok-hook-errors.log)",
  "tool-map-corrupt":
    "tool-map corrupt — grok-tool-map.json is present but invalid; Janus subagent tool calls are denied fail-closed",
  "install-problem": "install problem — the exported ~/.cursor tree does not match the config (run `janus-grok sync`)",
  "inspect-failed":
    "liveness not inspectable — grok-active/ or journal-grok/ could not be read, so neither activity nor inactivity is established (no verdict about the hooks is possible; fix the read failure below and re-run)",
}

/** Render the report as operator-facing lines. */
export function renderValidateReport(report: GrokValidateReport): string[] {
  const lines = [`validate: ${OUTCOME_HEADLINE[report.outcome]}`]
  if (report.toolMap.status === "error") {
    lines.push(`  grok-tool-map.json: CORRUPT at ${report.toolMap.path ?? "(unresolved)"}`)
    lines.push(`    reason: ${report.toolMap.reason}`)
    lines.push(`    consequence: ${report.toolMap.consequence}`)
  } else {
    lines.push(`  grok-tool-map.json: ${report.toolMap.status === "loaded" ? "valid override file" : "absent (built-in defaults apply)"}`)
  }
  if ("error" in report.install) {
    lines.push(`  install: cannot inspect — ${report.install.error}`)
  } else if (report.install.problems.length === 0) {
    lines.push("  install: agents, commands, skills, hooks.json and mcp.json match the config")
  } else {
    for (const problem of report.install.problems) lines.push(`  install: ${problem}`)
  }
  const live = report.liveness
  lines.push(
    `  liveness (last ${live.windowHours}h): ${live.janusCorrelations} janus correlation(s), ${live.recentJournals}/${live.totalJournals} journal(s) touched` +
      `${live.foreignCorrelations > 0 ? `, ${live.foreignCorrelations} foreign launch(es) recorded` : ""}` +
      `${live.newestJanusActivityMs === undefined ? "" : `; newest ${new Date(live.newestJanusActivityMs).toISOString()}`}`,
  )
  for (const failure of live.inspectFailures ?? []) lines.push(`  liveness inspection failed: ${failure}`)
  if (report.errorLogBytes !== undefined) {
    lines.push(`  grok-hook-errors.log: ${report.errorLogBytes} bytes (inspect it for runner exceptions)`)
  }
  if (report.sweepError !== undefined) {
    lines.push(`  sweep: FAILED — ${report.sweepError}`)
  }
  if (report.sweep !== undefined) {
    lines.push(
      `  sweep: ${report.sweep.activeDeleted.length} stale correlation(s), ${report.sweep.journalDeleted.length} aged journal(s) removed`,
    )
  }
  return lines
}

async function runValidate(argv: readonly string[], deps: GrokCliDeps): Promise<number> {
  const args = parseArgs(argv, new Set(["--window-hours"]))
  const rawWindow = args.flags.get("--window-hours")
  let windowHours = GROK_VALIDATE_DEFAULT_WINDOW_HOURS
  if (rawWindow !== undefined) {
    const parsed = typeof rawWindow === "string" ? Number(rawWindow) : Number.NaN
    if (!Number.isFinite(parsed) || parsed <= 0) {
      deps.err("janus-grok validate: --window-hours needs a positive number")
      return 2
    }
    windowHours = parsed
  }
  const report = await buildGrokValidateReport(deps, {
    expectActive: args.flags.has("--expect-active"),
    windowHours,
    sweep: args.flags.has("--sweep"),
  })
  if (args.flags.has("--json")) deps.out(JSON.stringify(report, null, 2))
  else for (const line of renderValidateReport(report)) deps.out(line)
  return validateReportExitCode(report)
}

/* ------------------------------------------------------------------------- *
 * entry
 * ------------------------------------------------------------------------- */

/** Run one `janus-grok` invocation; returns the process exit code. */
export async function runGrokCli(argv: readonly string[], deps: GrokCliDeps): Promise<number> {
  const [command, ...rest] = argv
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    deps.out(USAGE)
    return command === undefined ? 2 : 0
  }
  switch (command) {
    case "install":
    case "sync":
      return runExport(command, deps)
    case "uninstall":
      return runUninstall(deps)
    case "models":
      return runModels(deps)
    case "validate":
      return runValidate(rest, deps)
    default:
      deps.err(`janus-grok: unknown command "${command}"\n${USAGE}`)
      return 2
  }
}

/** Build production dependencies (the only place real roots are derived). */
export function createGrokCliDeps(env: NodeJS.ProcessEnv, moduleUrl: string): GrokCliDeps {
  return {
    context: resolveGrokExportContext(env, moduleUrl, process.cwd()),
    now: () => Date.now(),
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
  }
}

async function main(): Promise<void> {
  const argv = typeof Bun === "undefined" ? process.argv.slice(2) : Bun.argv.slice(2)
  // `--help` must work without any resolvable root.
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write(`${USAGE}\n`)
    process.exitCode = argv.length === 0 ? 2 : 0
    return
  }
  let deps: GrokCliDeps
  try {
    deps = createGrokCliDeps(process.env, import.meta.url)
  } catch (error) {
    const problems = error instanceof GrokExportError ? error.problems : [error instanceof Error ? error.message : String(error)]
    for (const problem of problems) process.stderr.write(`janus-grok: ${problem}\n`)
    process.exitCode = 1
    return
  }
  process.exitCode = await runGrokCli(argv, deps)
}

if (import.meta.main) void main()
