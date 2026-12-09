#!/usr/bin/env bun
/**
 * `bin/janus-context <dir>`: the PURE READ-ONLY project-context lookup a
 * native Janus seat runs instead of globbing state directories.
 *
 * It lists, for one workspace, where its project-scoped Janus state lives and
 * what is there: the design records (`design.md` / `plan.md`), the author
 * briefs, the candidate ledgers, and the `journal-grok/` dispatch journals
 * (role, model and parent per agent root). It never writes, creates a
 * directory, dispatches, or touches memory: only `stat`, `readdir` and
 * `readFile` are used, and a missing state directory is reported as absent
 * rather than created.
 */
import { readFile, readdir, stat } from "node:fs/promises"
import { join, resolve } from "node:path"

import {
  computeProjectId,
  resolveAuthorStateDir,
  resolveDesignStateDir,
  resolveLedgerStateDir,
} from "@janus-agent/agent-runtime"

import { resolveGrokActiveRoot, resolveGrokJournalRoot } from "./hook-paths.ts"
import { jobSpecsOf } from "./hook-sweep.ts"

export interface ContextEntry {
  readonly name: string
  readonly bytes: number
  readonly modifiedMs: number
}

export interface ContextDirectory {
  readonly path: string
  readonly exists: boolean
  readonly entries: readonly ContextEntry[]
}

export interface ContextDesignRecord {
  readonly designId: string
  readonly path: string
  readonly files: readonly ContextEntry[]
}

export interface ContextJournal {
  readonly agentId: string
  readonly role?: string
  readonly model?: string | null
  readonly parentId?: string
  readonly continued: boolean
  readonly modifiedMs: number
}

export interface JanusContext {
  readonly directory: string
  readonly projectId: string
  readonly designRecords: {
    readonly path: string
    readonly exists: boolean
    readonly records: readonly ContextDesignRecord[]
  }
  readonly authorBriefs: ContextDirectory
  readonly ledgers: ContextDirectory
  readonly journal: {
    readonly path: string
    readonly exists: boolean
    readonly roots: readonly ContextJournal[]
  }
  readonly liveCorrelations: { readonly path: string; readonly count: number }
}

async function describeEntries(dir: string, only?: (name: string) => boolean): Promise<ContextDirectory> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return { path: dir, exists: false, entries: [] }
  }
  const entries: ContextEntry[] = []
  for (const name of names.sort()) {
    if (only !== undefined && !only(name)) continue
    try {
      const info = await stat(join(dir, name))
      entries.push({ name, bytes: info.size, modifiedMs: info.mtimeMs })
    } catch {
      // Raced with a delete: not an entry.
    }
  }
  return { path: dir, exists: true, entries }
}

async function readDesignRecords(projectDir: string): Promise<JanusContext["designRecords"]> {
  const listing = await describeEntries(projectDir)
  if (!listing.exists) return { path: projectDir, exists: false, records: [] }
  const records: ContextDesignRecord[] = []
  for (const entry of listing.entries) {
    const recordDir = join(projectDir, entry.name)
    let isDir = false
    try {
      isDir = (await stat(recordDir)).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) continue
    const files = await describeEntries(recordDir, (name) => name.endsWith(".md"))
    records.push({ designId: entry.name, path: recordDir, files: files.entries })
  }
  return { path: projectDir, exists: true, records }
}

async function readJournals(projectDir: string): Promise<JanusContext["journal"]> {
  let names: string[]
  try {
    names = await readdir(projectDir)
  } catch {
    return { path: projectDir, exists: false, roots: [] }
  }
  const roots: ContextJournal[] = []
  for (const name of names.sort()) {
    if (!name.endsWith(".jsonl") || name.includes(".tmp.")) continue
    const path = join(projectDir, name)
    try {
      const info = await stat(path)
      const specs = jobSpecsOf(await readFile(path, "utf8"))
      const root = specs.find((spec) => spec.continued_from === undefined && spec.session_id === undefined) ?? specs[0]
      roots.push({
        agentId: name.slice(0, -".jsonl".length),
        ...(root === undefined
          ? {}
          : { role: root.role, model: root.model_chain[0] ?? null, parentId: root.parent_id }),
        continued: specs.some((spec) => spec.continued_from !== undefined),
        modifiedMs: info.mtimeMs,
      })
    } catch {
      // An unreadable journal is omitted rather than guessed at.
    }
  }
  return { path: projectDir, exists: true, roots }
}

/** Gather the project context for one workspace (read-only). */
export async function readJanusContext(env: NodeJS.ProcessEnv, directory: string): Promise<JanusContext> {
  const absolute = resolve(directory)
  const projectId = computeProjectId(absolute)
  const activeDir = join(resolveGrokActiveRoot(env), projectId)
  let count = 0
  try {
    count = (await readdir(activeDir)).filter((name) => name.endsWith(".json")).length
  } catch {
    count = 0
  }
  return {
    directory: absolute,
    projectId,
    designRecords: await readDesignRecords(join(resolveDesignStateDir(env), projectId)),
    authorBriefs: await describeEntries(join(resolveAuthorStateDir(env), projectId)),
    ledgers: await describeEntries(join(resolveLedgerStateDir(env), projectId)),
    journal: await readJournals(join(resolveGrokJournalRoot(env), projectId)),
    liveCorrelations: { path: activeDir, count },
  }
}

function age(modifiedMs: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - modifiedMs) / 60_000))
  if (minutes < 120) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  return hours < 72 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`
}

/** Render the context as operator/agent-facing lines. */
export function renderJanusContext(context: JanusContext, now: number): string[] {
  const lines = [`Project: ${context.directory}`, `Project id: ${context.projectId}`, ""]
  lines.push(`Design records (${context.designRecords.path})${context.designRecords.exists ? "" : " — absent"}:`)
  for (const record of context.designRecords.records) {
    lines.push(`  ${record.designId}/`)
    for (const file of record.files) lines.push(`    ${file.name}  ${file.bytes} B  ${age(file.modifiedMs, now)}`)
  }
  for (const [label, dir] of [
    ["Author briefs", context.authorBriefs],
    ["Candidate ledgers", context.ledgers],
  ] as const) {
    lines.push("", `${label} (${dir.path})${dir.exists ? "" : " — absent"}:`)
    for (const entry of dir.entries) lines.push(`  ${entry.name}  ${entry.bytes} B  ${age(entry.modifiedMs, now)}`)
  }
  lines.push("", `Dispatch journal (${context.journal.path})${context.journal.exists ? "" : " — absent"}:`)
  for (const root of context.journal.roots) {
    const detail =
      root.role === undefined
        ? "no readable job spec"
        : `role=${root.role} model=${root.model ?? "unpinned"} parent=${root.parentId ?? "?"}${root.continued ? " (resumed)" : ""}`
    lines.push(`  ${root.agentId}  ${detail}  ${age(root.modifiedMs, now)}`)
  }
  lines.push("", `Live launch correlations: ${context.liveCorrelations.count} (${context.liveCorrelations.path})`)
  return lines
}

export interface ContextCliDeps {
  readonly env: NodeJS.ProcessEnv
  readonly now: () => number
  readonly out: (text: string) => void
  readonly err: (text: string) => void
}

const USAGE = "用法: janus-context <工作区目录> [--json]\n只读：列出该工作区的设计记录、作者简报、候选账本与 journal-grok 派发记录；从不写入或创建任何目录。"

/** Run one `janus-context` invocation; returns the process exit code. */
export async function runContextCli(argv: readonly string[], deps: ContextCliDeps): Promise<number> {
  const json = argv.includes("--json")
  const positional = argv.filter((arg) => !arg.startsWith("-"))
  if (argv.includes("--help") || argv.includes("-h")) {
    deps.out(USAGE)
    return 0
  }
  const directory = positional[0]
  if (directory === undefined || positional.length > 1) {
    deps.err(USAGE)
    return 2
  }
  try {
    if (!(await stat(directory)).isDirectory()) throw new Error("not a directory")
  } catch {
    deps.err(`janus-context: ${directory} is not an existing directory`)
    return 2
  }
  try {
    const context = await readJanusContext(deps.env, directory)
    if (json) deps.out(JSON.stringify(context, null, 2))
    else for (const line of renderJanusContext(context, deps.now())) deps.out(line)
    return 0
  } catch (error) {
    deps.err(`janus-context: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

async function main(): Promise<void> {
  const argv = typeof Bun === "undefined" ? process.argv.slice(2) : Bun.argv.slice(2)
  process.exitCode = await runContextCli(argv, {
    env: process.env,
    now: () => Date.now(),
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
  })
}

if (import.meta.main) void main()
