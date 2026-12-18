#!/usr/bin/env bun
/**
 * `bin/janus-milestone <subcommand> [options]`: host-neutral, language-agnostic
 * milestone controller CLI for Git and pure-Node Non-Git repositories.
 *
 * Subcommands:
 *   snapshot | verify-clean | reconcile | build-patch | check-sync-gate |
 *   redline-list | plan-header | checkpoint-eval | cleanup
 */
import { readFileSync } from "node:fs"

import {
  evaluateCheckpoint,
  initPlanFile,
  runBuildPatch,
  runCheckSyncGate,
  runCleanup,
  runReconcile,
  runRedlineList,
  runSnapshot,
  runVerifyClean,
  updatePlanFile,
  upgradePlanFile,
  validatePlanFile,
} from "./milestone/engine.ts"
import {
  FollowOnSyncSchema,
  PlanCheckpointSchema,
  PlanHeaderV1Schema,
  PlanRegimeSchema,
  ReviewVerdictSchema,
  Stage2LedgerSchema,
  type MilestoneLedgerEntry,
  type PlanHeaderUpdatePatch,
} from "./milestone/plan-state.ts"
import { REDLINE_CATEGORIES, REDLINE_PATTERNS } from "./milestone/redlines.ts"

export interface MilestoneCliDeps {
  readonly out: (text: string) => void
  readonly err: (text: string) => void
}

const USAGE = `Usage: janus-milestone <subcommand> [options]

Subcommands:
  snapshot         --workspace <dir> --design-dir <dir> --milestone <mK|task-start|stage2-rN> --phase <pre|post> [--exclude <g>...] [--include <g>...] [--no-default-excludes]
  verify-clean     --workspace <dir> --design-dir <dir> --expected-tree <tree> [--exclude <g>...] [--include <g>...] [--no-default-excludes]
  reconcile        --workspace <dir> --design-dir <dir> --milestone <mK> --confirmed <p>... [--syncs <p>...] [--final] [--mode report|restore] [--extract-sync-rollback <p>...]
  build-patch      --workspace <dir> --design-dir <dir> --milestone <mK|mK-rN|final|final-rN> --pre <t> --post <t> [--exclude <g>...] [--include <g>...] [--no-default-excludes]
  check-sync-gate  --workspace <dir> --design-dir <dir> --milestone <mK> --path <p> [--stage2-prev-tree <t>] [--task-pre-tree <t>] [--pre-tree <t>] [--post-tree <t>]
  redline-list     [--json]
  plan-header      <init|update|validate|upgrade> --plan <plan.md> [...]
  checkpoint-eval  --plan <plan.md> --prev-completed <N> --prev-stage2 <R> [--resumed] [--stop-signal]
  cleanup          --design-dir <dir> --scope <milestone|landing> [--milestone <mK>] [--workspace <dir>]`

class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UsageError"
  }
}

interface ParsedFlags {
  readonly positionals: string[]
  readonly values: Map<string, string[]>
  readonly booleans: Set<string>
}

const BOOLEAN_FLAGS = new Set([
  "--help",
  "-h",
  "--no-default-excludes",
  "--final",
  "--json",
  "--resumed",
  "--stop-signal",
  "--clear-checkpoint-reason",
])

function parseFlags(argv: readonly string[]): ParsedFlags {
  const positionals: string[] = []
  const values = new Map<string, string[]>()
  const booleans = new Set<string>()

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? ""
    if (token === "--") {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (BOOLEAN_FLAGS.has(token)) {
      booleans.add(token)
      continue
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=")
      if (eq !== -1) {
        const key = token.slice(0, eq)
        const val = token.slice(eq + 1)
        const list = values.get(key) ?? []
        list.push(val)
        values.set(key, list)
      } else {
        const next = argv[i + 1]
        if (next === undefined) {
          throw new UsageError(`Missing value for option ${token}`)
        }
        const list = values.get(token) ?? []
        list.push(next)
        values.set(token, list)
        i += 1
      }
      continue
    }
    positionals.push(token)
  }

  return { positionals, values, booleans }
}

function getOne(flags: ParsedFlags, name: string): string | undefined {
  const list = flags.values.get(name)
  if (list === undefined || list.length === 0) return undefined
  return list[list.length - 1]
}

function requireOne(flags: ParsedFlags, name: string): string {
  const value = getOne(flags, name)
  if (value === undefined || value.length === 0) {
    throw new UsageError(`Missing required option ${name}`)
  }
  return value
}

function getMany(flags: ParsedFlags, name: string): string[] {
  return flags.values.get(name) ?? []
}

function requireNonNegInt(flags: ParsedFlags, name: string): number {
  const raw = requireOne(flags, name)
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`${name} must be a non-negative integer (got ${JSON.stringify(raw)})`)
  }
  return Number.parseInt(raw, 10)
}

function parseBooleanValue(name: string, raw: string): boolean {
  if (raw === "true") return true
  if (raw === "false") return false
  throw new UsageError(`${name} must be true or false (got ${JSON.stringify(raw)})`)
}

function handlePlanHeader(rest: readonly string[], deps: MilestoneCliDeps): number {
  const action = rest[0]
  if (
    action !== "init" &&
    action !== "update" &&
    action !== "validate" &&
    action !== "upgrade"
  ) {
    throw new UsageError(
      `plan-header requires an action: init | update | validate | upgrade (got ${JSON.stringify(action ?? "")})`,
    )
  }
  const flags = parseFlags(rest.slice(1))
  const planPath = requireOne(flags, "--plan")

  if (action === "validate") {
    try {
      const parsed = validatePlanFile(planPath)
      deps.out(
        JSON.stringify(
          {
            ok: true,
            format: parsed.format,
            header: parsed.header,
            warnings: parsed.warnings,
          },
          null,
          2,
        ),
      )
      return 0
    } catch (error) {
      deps.out(
        JSON.stringify(
          {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
          null,
          2,
        ),
      )
      return 1
    }
  }

  if (action === "upgrade") {
    const res = upgradePlanFile(planPath)
    deps.out(JSON.stringify({ ok: true, ...res }, null, 2))
    return 0
  }

  if (action === "init") {
    const regimeRaw = requireOne(flags, "--regime")
    const regime = PlanRegimeSchema.safeParse(regimeRaw)
    if (!regime.success) {
      throw new UsageError(`Invalid --regime: ${JSON.stringify(regimeRaw)}`)
    }
    const cpRaw = getOne(flags, "--checkpoint") ?? "planned"
    const checkpoint = PlanCheckpointSchema.safeParse(cpRaw)
    if (!checkpoint.success) {
      throw new UsageError(`Invalid --checkpoint: ${JSON.stringify(cpRaw)}`)
    }
    const syncRaw = getOne(flags, "--follow-on-sync") ?? "enabled"
    const followOnSync = FollowOnSyncSchema.safeParse(syncRaw)
    if (!followOnSync.success) {
      throw new UsageError(`Invalid --follow-on-sync: ${JSON.stringify(syncRaw)}`)
    }
    const reason = getOne(flags, "--checkpoint-reason")
    const taskPreTree = getOne(flags, "--task-pre-tree")
    const designPath = getOne(flags, "--design-path")
    const exclusions = getMany(flags, "--exclude")
    const milestones: MilestoneLedgerEntry[] = getMany(flags, "--milestone").map((id) => ({
      id,
      status: "pending",
    }))
    const bodyFile = getOne(flags, "--body-file")
    const body = bodyFile !== undefined ? readFileSync(bodyFile, "utf8") : undefined

    const header = PlanHeaderV1Schema.parse({
      schema_version: 1,
      checkpoint: checkpoint.data,
      ...(reason !== undefined ? { checkpoint_reason: reason } : {}),
      regime: regime.data,
      ...(taskPreTree !== undefined ? { task_pre_tree: taskPreTree } : {}),
      follow_on_sync: followOnSync.data,
      ...(designPath !== undefined ? { design_path: designPath } : {}),
      ...(exclusions.length > 0 ? { generated_exclusions: exclusions } : {}),
      milestones,
    })

    const saved = initPlanFile({ planPath, header, ...(body !== undefined ? { body } : {}) })
    deps.out(JSON.stringify({ ok: true, planPath, header: saved.header }, null, 2))
    return 0
  }

  // action === "update"
  const patch: Record<string, unknown> = {}
  const cpRaw = getOne(flags, "--checkpoint")
  if (cpRaw !== undefined) {
    const cp = PlanCheckpointSchema.safeParse(cpRaw)
    if (!cp.success) throw new UsageError(`Invalid --checkpoint: ${JSON.stringify(cpRaw)}`)
    patch.checkpoint = cp.data
  }
  if (flags.booleans.has("--clear-checkpoint-reason")) {
    patch.checkpoint_reason = null
  } else {
    const reason = getOne(flags, "--checkpoint-reason")
    if (reason !== undefined) {
      patch.checkpoint_reason = reason.length === 0 ? null : reason
    }
  }
  const regimeRaw = getOne(flags, "--regime")
  if (regimeRaw !== undefined) {
    const reg = PlanRegimeSchema.safeParse(regimeRaw)
    if (!reg.success) throw new UsageError(`Invalid --regime: ${JSON.stringify(regimeRaw)}`)
    patch.regime = reg.data
  }
  const taskPreTree = getOne(flags, "--task-pre-tree")
  if (taskPreTree !== undefined) patch.task_pre_tree = taskPreTree

  const syncRaw = getOne(flags, "--follow-on-sync")
  if (syncRaw !== undefined) {
    const sync = FollowOnSyncSchema.safeParse(syncRaw)
    if (!sync.success) throw new UsageError(`Invalid --follow-on-sync: ${JSON.stringify(syncRaw)}`)
    patch.follow_on_sync = sync.data
  }
  const designPath = getOne(flags, "--design-path")
  if (designPath !== undefined) patch.design_path = designPath

  const milestoneId = getOne(flags, "--milestone-id")
  if (milestoneId !== undefined) {
    const msPatch: Record<string, unknown> = { id: milestoneId }
    const status = getOne(flags, "--status")
    if (status !== undefined) {
      if (status !== "pending" && status !== "done") {
        throw new UsageError(`Invalid --status: ${JSON.stringify(status)}`)
      }
      msPatch.status = status
    }
    const preTree = getOne(flags, "--pre-tree")
    if (preTree !== undefined) msPatch.pre_tree = preTree
    const postTree = getOne(flags, "--post-tree")
    if (postTree !== undefined) msPatch.post_tree = postTree
    const jobs = getMany(flags, "--job")
    if (jobs.length > 0) msPatch.jobs = jobs
    const verdictRaw = getOne(flags, "--verdict")
    if (verdictRaw !== undefined) {
      const verdict = ReviewVerdictSchema.safeParse(verdictRaw)
      if (!verdict.success) throw new UsageError(`Invalid --verdict: ${JSON.stringify(verdictRaw)}`)
      msPatch.verdict = verdict.data
    }
    const escalated = getMany(flags, "--escalated-model")
    if (escalated.length > 0) msPatch.escalated_models = escalated
    const debt = getMany(flags, "--debt")
    if (debt.length > 0) msPatch.debt = debt
    const syncs = getMany(flags, "--auto-approved-sync")
    if (syncs.length > 0) msPatch.auto_approved_syncs = syncs
    patch.milestone = msPatch
  }

  const stage2RoundRaw = getOne(flags, "--stage2-round")
  if (stage2RoundRaw !== undefined) {
    const round = Number.parseInt(stage2RoundRaw, 10)
    if (!/^\d+$/.test(stage2RoundRaw)) {
      throw new UsageError(`Invalid --stage2-round: ${JSON.stringify(stage2RoundRaw)}`)
    }
    const reviewedTree = requireOne(flags, "--stage2-reviewed-tree")
    const verdictRaw = requireOne(flags, "--stage2-verdict")
    const driftRaw = getOne(flags, "--stage2-drift") ?? "false"
    const stage2 = Stage2LedgerSchema.parse({
      round,
      reviewed_tree: reviewedTree,
      verdict: verdictRaw,
      drift: parseBooleanValue("--stage2-drift", driftRaw),
      auto_approved_syncs: getMany(flags, "--stage2-sync"),
    })
    patch.stage2 = stage2
  }

  const updated = updatePlanFile(planPath, patch as PlanHeaderUpdatePatch)
  deps.out(JSON.stringify({ ok: true, planPath, header: updated.header }, null, 2))
  return 0
}

/** Run one `janus-milestone` CLI invocation; returns exit code (0=OK, 1=fail, 2=usage). */
export async function runMilestoneCli(
  argv: readonly string[],
  deps: MilestoneCliDeps,
): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    deps.out(USAGE)
    return 0
  }

  const subcommand = argv[0] ?? ""
  const rest = argv.slice(1)

  if (rest.includes("--help") || rest.includes("-h")) {
    deps.out(USAGE)
    return 0
  }

  try {
    switch (subcommand) {
      case "snapshot": {
        const flags = parseFlags(rest)
        const phase = requireOne(flags, "--phase")
        if (phase !== "pre" && phase !== "post") {
          throw new UsageError(`--phase must be pre or post (got ${JSON.stringify(phase)})`)
        }
        const res = runSnapshot({
          workspace: requireOne(flags, "--workspace"),
          designDir: requireOne(flags, "--design-dir"),
          milestone: requireOne(flags, "--milestone"),
          phase,
          exclude: getMany(flags, "--exclude"),
          include: getMany(flags, "--include"),
          noDefaultExcludes: flags.booleans.has("--no-default-excludes"),
        })
        deps.out(JSON.stringify(res, null, 2))
        return 0
      }

      case "verify-clean": {
        const flags = parseFlags(rest)
        const res = runVerifyClean({
          workspace: requireOne(flags, "--workspace"),
          designDir: requireOne(flags, "--design-dir"),
          expectedTree: requireOne(flags, "--expected-tree"),
          exclude: getMany(flags, "--exclude"),
          include: getMany(flags, "--include"),
          noDefaultExcludes: flags.booleans.has("--no-default-excludes"),
        })
        deps.out(JSON.stringify(res, null, 2))
        return res.clean ? 0 : 1
      }

      case "reconcile": {
        const flags = parseFlags(rest)
        const modeRaw = getOne(flags, "--mode") ?? "report"
        if (modeRaw !== "report" && modeRaw !== "restore") {
          throw new UsageError(`--mode must be report or restore (got ${JSON.stringify(modeRaw)})`)
        }
        const res = runReconcile({
          workspace: requireOne(flags, "--workspace"),
          designDir: requireOne(flags, "--design-dir"),
          milestone: requireOne(flags, "--milestone"),
          confirmed: getMany(flags, "--confirmed"),
          syncs: getMany(flags, "--syncs"),
          final: flags.booleans.has("--final"),
          mode: modeRaw,
          extractSyncRollback: getMany(flags, "--extract-sync-rollback"),
          exclude: getMany(flags, "--exclude"),
          include: getMany(flags, "--include"),
          noDefaultExcludes: flags.booleans.has("--no-default-excludes"),
          ...(getOne(flags, "--pre") !== undefined ? { preTree: getOne(flags, "--pre") } : {}),
          ...(getOne(flags, "--post") !== undefined ? { postTree: getOne(flags, "--post") } : {}),
        })
        deps.out(JSON.stringify(res, null, 2))
        return res.ok ? 0 : 1
      }

      case "build-patch": {
        const flags = parseFlags(rest)
        const res = runBuildPatch({
          workspace: requireOne(flags, "--workspace"),
          designDir: requireOne(flags, "--design-dir"),
          milestone: requireOne(flags, "--milestone"),
          pre: requireOne(flags, "--pre"),
          post: requireOne(flags, "--post"),
          exclude: getMany(flags, "--exclude"),
          include: getMany(flags, "--include"),
          noDefaultExcludes: flags.booleans.has("--no-default-excludes"),
        })
        deps.out(JSON.stringify(res, null, 2))
        return 0
      }

      case "check-sync-gate": {
        const flags = parseFlags(rest)
        const stage2PrevTree = getOne(flags, "--stage2-prev-tree")
        const taskPreTree = getOne(flags, "--task-pre-tree")
        const preTree = getOne(flags, "--pre-tree")
        const postTree = getOne(flags, "--post-tree")
        const res = runCheckSyncGate({
          workspace: requireOne(flags, "--workspace"),
          designDir: requireOne(flags, "--design-dir"),
          milestone: requireOne(flags, "--milestone"),
          path: requireOne(flags, "--path"),
          ...(stage2PrevTree !== undefined ? { stage2PrevTree } : {}),
          ...(taskPreTree !== undefined ? { taskPreTree } : {}),
          ...(preTree !== undefined ? { preTree } : {}),
          ...(postTree !== undefined ? { postTree } : {}),
        })
        deps.out(JSON.stringify(res, null, 2))
        return res.allowed ? 0 : 1
      }

      case "redline-list": {
        const flags = parseFlags(rest)
        if (flags.booleans.has("--json")) {
          deps.out(
            JSON.stringify(
              {
                categories: REDLINE_CATEGORIES,
                patterns: REDLINE_PATTERNS,
                text: runRedlineList(),
              },
              null,
              2,
            ),
          )
        } else {
          deps.out(runRedlineList())
        }
        return 0
      }

      case "plan-header": {
        return handlePlanHeader(rest, deps)
      }

      case "checkpoint-eval": {
        const flags = parseFlags(rest)
        const planPath = requireOne(flags, "--plan")
        const prevCompleted = requireNonNegInt(flags, "--prev-completed")
        const prevStage2 = requireNonNegInt(flags, "--prev-stage2")
        const parsed = validatePlanFile(planPath)
        const res = evaluateCheckpoint(parsed.header, {
          prevCompleted,
          prevStage2,
          resumed: flags.booleans.has("--resumed"),
          stopSignal: flags.booleans.has("--stop-signal"),
        })
        deps.out(
          JSON.stringify(
            {
              ok: true,
              format: parsed.format,
              warnings: parsed.warnings,
              ...res,
            },
            null,
            2,
          ),
        )
        return 0
      }

      case "cleanup": {
        const flags = parseFlags(rest)
        const scope = requireOne(flags, "--scope")
        if (scope !== "milestone" && scope !== "landing") {
          throw new UsageError(`--scope must be milestone or landing (got ${JSON.stringify(scope)})`)
        }
        const milestone = getOne(flags, "--milestone")
        const workspace = getOne(flags, "--workspace")
        if (scope === "milestone" && milestone === undefined) {
          throw new UsageError("cleanup --scope milestone requires --milestone <mK>")
        }
        const res = runCleanup({
          designDir: requireOne(flags, "--design-dir"),
          scope,
          ...(milestone !== undefined ? { milestone } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
        })
        deps.out(JSON.stringify(res, null, 2))
        return 0
      }

      default: {
        deps.err(`janus-milestone: unknown subcommand ${JSON.stringify(subcommand)}\n${USAGE}`)
        return 2
      }
    }
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(`janus-milestone: ${error.message}\n${USAGE}`)
      return 2
    }
    deps.err(`janus-milestone: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

async function main(): Promise<void> {
  const argv = typeof Bun === "undefined" ? process.argv.slice(2) : Bun.argv.slice(2)
  process.exitCode = await runMilestoneCli(argv, {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
  })
}

if (import.meta.main) void main()
