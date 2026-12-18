/**
 * Host-neutral, language-agnostic milestone controller engine implementing all
 * 9 `bin/janus-milestone` subcommands:
 *   1. snapshot
 *   2. verify-clean
 *   3. reconcile
 *   4. build-patch
 *   5. check-sync-gate
 *   6. redline-list
 *   7. plan-header (init | update | validate | upgrade)
 *   8. checkpoint-eval
 *   9. cleanup
 *
 * All baseline, patch, and rollback artifacts live strictly inside `<designDir>`,
 * never inside `<workspace>`.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"

import {
  captureGitTree,
  checkGitSyncGate,
  detectGitRoot,
  formatGitRestoreIncantation,
  gitBuildPatchBody,
  gitDiffNameOnly,
  gitRestorePaths,
  gitShowBlob,
  shellQuote,
  type GitSyncGateChecks,
} from "./git.ts"
import {
  buildManifestText,
  buildNonGitPatchFromTars,
  computeTreeFingerprint,
  diffManifests,
  extractFromTar,
  isBinaryBuffer,
  parseManifest,
  restoreNonGitViolations,
  scanNonGitWorkspace,
  sha256Hex,
  writeNonGitSnapshot,
  type ManifestDelta,
  type NonGitFilterOptions,
} from "./non-git.ts"
import {
  evaluateCheckpoint,
  initPlanFile,
  updatePlanFile,
  upgradePlanFile,
  validatePlanFile,
  type CheckpointEvalInput,
  type CheckpointEvalResult,
  type ParsedPlanDocument,
  type PlanHeaderUpdatePatch,
  type PlanHeaderV1,
} from "./plan-state.ts"
import {
  formatRedlineList,
  matchRedline,
  normalizeRelPath,
  resolveWorkspacePath,
} from "./redlines.ts"

export type VcsMode = "git" | "none"

const GUARD_FILES = new Set(["AGENTS.md", "CLAUDE.md"])
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const OVERLONG_LINE_THRESHOLD = 2000
const SENIOR_PATCH_BYTES_THRESHOLD = 120 * 1024

function assertSafeIdentifier(label: string, value: string): string {
  if (!SAFE_NAME_RE.test(value) || value.includes("..")) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirPath, 0o700)
  } catch {
    // Best effort on platforms that ignore POSIX mode bits.
  }
}

function baselineDirFor(designDir: string, milestone: string): string {
  assertSafeIdentifier("milestone", milestone)
  return join(resolve(designDir), `.baseline-${milestone}`)
}

function readOptionalText(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  return readFileSync(filePath, "utf8").trim()
}

interface SavedFilterMeta {
  readonly filterOptions: NonGitFilterOptions
  readonly effectiveExclusions: readonly string[]
}

function readSavedFilterMeta(exclusionsPath: string): SavedFilterMeta | undefined {
  if (!existsSync(exclusionsPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(exclusionsPath, "utf8")) as {
      exclude?: string[]
      include?: string[]
      noDefaultExcludes?: boolean
      effectiveExclusions?: string[]
    }
    return {
      filterOptions: {
        ...(Array.isArray(parsed.exclude) ? { exclude: parsed.exclude } : {}),
        ...(Array.isArray(parsed.include) ? { include: parsed.include } : {}),
        ...(parsed.noDefaultExcludes === true ? { noDefaultExcludes: true } : {}),
      },
      effectiveExclusions: Array.isArray(parsed.effectiveExclusions)
        ? parsed.effectiveExclusions
        : [],
    }
  } catch {
    return undefined
  }
}

function hasExplicitFilterFlags(options: NonGitFilterOptions): boolean {
  return (
    (options.exclude !== undefined && options.exclude.length > 0) ||
    (options.include !== undefined && options.include.length > 0) ||
    options.noDefaultExcludes === true
  )
}

interface ResolvedNonGitArtifact {
  readonly tree: string
  readonly tarPath: string
  readonly manifestPath: string
  readonly baselineDir: string
}

/**
 * Resolve a Non-Git tree reference (`sha256:<hex>`, `<milestone>:<phase>`, or a
 * `.tar` path) to its baseline `.tar` + `.sha256` inside `<designDir>`.
 */
function resolveNonGitTreeArtifact(designDir: string, ref: string): ResolvedNonGitArtifact {
  const absDesignDir = resolve(designDir)

  // 1. Direct `.tar` file path.
  if (ref.endsWith(".tar") && existsSync(ref)) {
    const tarPath = resolve(ref)
    const manifestPath = tarPath.replace(/\.tar$/, ".sha256")
    const treePath = tarPath.replace(/\.tar$/, ".tree")
    const tree =
      readOptionalText(treePath) ??
      (existsSync(manifestPath)
        ? computeTreeFingerprint(readFileSync(manifestPath, "utf8"))
        : `sha256:${sha256Hex(readFileSync(tarPath))}`)
    return { tree, tarPath, manifestPath, baselineDir: dirname(tarPath) }
  }

  // 2. `<milestone>:<phase>` shorthand.
  const colonIdx = ref.indexOf(":")
  if (colonIdx !== -1 && !ref.startsWith("sha256:")) {
    const ms = ref.slice(0, colonIdx)
    const phase = ref.slice(colonIdx + 1)
    if (SAFE_NAME_RE.test(ms) && (phase === "pre" || phase === "post")) {
      const bDir = baselineDirFor(absDesignDir, ms)
      const tarPath = join(bDir, `${phase}.tar`)
      const manifestPath = join(bDir, `${phase}.sha256`)
      const treePath = join(bDir, `${phase}.tree`)
      if (existsSync(tarPath)) {
        const tree =
          readOptionalText(treePath) ??
          computeTreeFingerprint(readFileSync(manifestPath, "utf8"))
        return { tree, tarPath, manifestPath, baselineDir: bDir }
      }
    }
  }

  // 3. Scan `<designDir>/.baseline-*/*.tree` matching the `sha256:...` fingerprint.
  if (existsSync(absDesignDir)) {
    const dirs = readdirSync(absDesignDir)
      .filter((name) => name.startsWith(".baseline-"))
      .sort()
    for (const dirName of dirs) {
      const bDir = join(absDesignDir, dirName)
      try {
        if (!statSync(bDir).isDirectory()) continue
      } catch {
        continue
      }
      for (const phase of ["pre", "post", "current"] as const) {
        const treePath = join(bDir, `${phase}.tree`)
        const tarPath = join(bDir, `${phase}.tar`)
        const manifestPath = join(bDir, `${phase}.sha256`)
        const recorded = readOptionalText(treePath)
        if (recorded === ref && existsSync(tarPath)) {
          return { tree: recorded, tarPath, manifestPath, baselineDir: bDir }
        }
        if (recorded === undefined && existsSync(manifestPath) && existsSync(tarPath)) {
          const computed = computeTreeFingerprint(readFileSync(manifestPath, "utf8"))
          if (computed === ref) {
            return { tree: computed, tarPath, manifestPath, baselineDir: bDir }
          }
        }
      }
    }
  }

  throw new Error(
    `Could not locate Non-Git snapshot artifact for tree reference "${ref}" inside "${absDesignDir}"`,
  )
}

/* ------------------------------------------------------------------------- *
 * 1. snapshot
 * ------------------------------------------------------------------------- */

export interface SnapshotInput extends NonGitFilterOptions {
  readonly workspace: string
  readonly designDir: string
  readonly milestone: string
  readonly phase: "pre" | "post"
}

export interface SnapshotResult {
  readonly ok: true
  readonly vcs: VcsMode
  readonly workspace: string
  readonly designDir: string
  readonly milestone: string
  readonly phase: "pre" | "post"
  readonly tree: string
  readonly baselineDir: string
  readonly indexFile?: string
  readonly tarPath?: string
  readonly manifestPath?: string
  readonly fileCount?: number
  readonly exclusions?: readonly string[]
}

export function runSnapshot(input: SnapshotInput): SnapshotResult {
  const milestone = assertSafeIdentifier("milestone", input.milestone)
  const designDir = resolve(input.designDir)
  const baselineDir = baselineDirFor(designDir, milestone)
  ensurePrivateDir(baselineDir)

  const gitRoot = detectGitRoot(input.workspace)
  if (gitRoot !== null) {
    const indexFile = join(baselineDir, `index.${input.phase}`)
    const tree = captureGitTree(gitRoot, indexFile)
    writeFileSync(join(baselineDir, `${input.phase}.tree`), `${tree}\n`, "utf8")
    return {
      ok: true,
      vcs: "git",
      workspace: gitRoot,
      designDir,
      milestone,
      phase: input.phase,
      tree,
      baselineDir,
      indexFile,
    }
  }

  const absWorkspace = resolve(input.workspace)
  const tarPath = join(baselineDir, `${input.phase}.tar`)
  const manifestPath = join(baselineDir, `${input.phase}.sha256`)
  const filterOptions: NonGitFilterOptions = {
    ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
    ...(input.include !== undefined ? { include: input.include } : {}),
    ...(input.noDefaultExcludes === true ? { noDefaultExcludes: true } : {}),
  }

  const snap = writeNonGitSnapshot(absWorkspace, tarPath, manifestPath, filterOptions)
  writeFileSync(join(baselineDir, `${input.phase}.tree`), `${snap.tree}\n`, "utf8")
  writeFileSync(
    join(baselineDir, `${input.phase}.exclusions.json`),
    JSON.stringify(
      {
        exclude: input.exclude ?? [],
        include: input.include ?? [],
        noDefaultExcludes: input.noDefaultExcludes === true,
        effectiveExclusions: snap.exclusions,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )

  return {
    ok: true,
    vcs: "none",
    workspace: absWorkspace,
    designDir,
    milestone,
    phase: input.phase,
    tree: snap.tree,
    baselineDir,
    tarPath,
    manifestPath,
    fileCount: snap.fileCount,
    exclusions: snap.exclusions,
  }
}

/* ------------------------------------------------------------------------- *
 * 2. verify-clean
 * ------------------------------------------------------------------------- */

export interface VerifyCleanInput extends NonGitFilterOptions {
  readonly workspace: string
  readonly designDir: string
  readonly expectedTree: string
}

export interface VerifyCleanResult {
  readonly ok: boolean
  readonly vcs: VcsMode
  readonly clean: boolean
  readonly expectedTree: string
  readonly currentTree: string
  readonly changedPaths?: readonly string[]
  readonly restoreIncantation?: string
  readonly options: readonly string[]
}

export function runVerifyClean(input: VerifyCleanInput): VerifyCleanResult {
  const designDir = resolve(input.designDir)
  const gitRoot = detectGitRoot(input.workspace)

  if (gitRoot !== null) {
    const verifyDir = join(designDir, ".baseline-verify-clean")
    ensurePrivateDir(verifyDir)
    const currentTree = captureGitTree(gitRoot, join(verifyDir, "index.current"))
    const clean = currentTree === input.expectedTree
    if (clean) {
      return {
        ok: true,
        vcs: "git",
        clean: true,
        expectedTree: input.expectedTree,
        currentTree,
        changedPaths: [],
        options: ["resume"],
      }
    }
    const changedPaths = gitDiffNameOnly(gitRoot, input.expectedTree, currentTree)
    const restoreIncantation = formatGitRestoreIncantation(
      gitRoot,
      currentTree,
      input.expectedTree,
    )
    return {
      ok: false,
      vcs: "git",
      clean: false,
      expectedTree: input.expectedTree,
      currentTree,
      changedPaths,
      restoreIncantation,
      options: ["restore", "keep-going", "abort"],
    }
  }

  const absWorkspace = resolve(input.workspace)
  const { entries } = scanNonGitWorkspace(absWorkspace, {
    ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
    ...(input.include !== undefined ? { include: input.include } : {}),
    ...(input.noDefaultExcludes === true ? { noDefaultExcludes: true } : {}),
  })
  const currentTree = computeTreeFingerprint(buildManifestText(entries))
  const clean = currentTree === input.expectedTree
  return {
    ok: clean,
    vcs: "none",
    clean,
    expectedTree: input.expectedTree,
    currentTree,
    options: clean ? ["resume"] : ["keep-going", "abort"],
  }
}

/* ------------------------------------------------------------------------- *
 * 3. reconcile
 * ------------------------------------------------------------------------- */

export interface ReconcileInput extends NonGitFilterOptions {
  readonly workspace: string
  readonly designDir: string
  readonly milestone: string
  readonly confirmed: readonly string[]
  readonly syncs?: readonly string[]
  readonly final?: boolean
  readonly mode?: "report" | "restore"
  readonly extractSyncRollback?: readonly string[]
  readonly preTree?: string
  readonly postTree?: string
}

export interface ReconcileResult {
  readonly ok: boolean
  readonly clean: boolean
  readonly vcs: VcsMode
  readonly mode: "report" | "restore"
  readonly milestone: string
  readonly changedPaths: readonly string[]
  readonly delta?: ManifestDelta
  readonly guardViolations: readonly string[]
  readonly outOfScope: readonly string[]
  readonly violations: readonly string[]
  readonly restored: boolean
  readonly currentTree?: string
  readonly restoredTree?: string
  readonly currentTarPath?: string
  readonly restoreIncantation?: string
  readonly extractedRollback: readonly string[]
}

export function runReconcile(input: ReconcileInput): ReconcileResult {
  const milestone = assertSafeIdentifier("milestone", input.milestone)
  const designDir = resolve(input.designDir)
  const baselineDir = baselineDirFor(designDir, milestone)
  const mode = input.mode ?? "report"
  const isFinal = input.final === true
  const allowed = new Set<string>([
    ...input.confirmed.map(normalizeRelPath),
    ...(input.syncs ?? []).map(normalizeRelPath),
  ])
  const rollbackTargets = (input.extractSyncRollback ?? []).map(normalizeRelPath)

  const gitRoot = detectGitRoot(input.workspace)
  if (gitRoot !== null) {
    const preTree = input.preTree ?? readOptionalText(join(baselineDir, "pre.tree"))
    const postTree = input.postTree ?? readOptionalText(join(baselineDir, "post.tree"))
    if (preTree === undefined || postTree === undefined) {
      throw new Error(
        `Missing pre.tree or post.tree in "${baselineDir}"; run snapshot --phase pre and --phase post first`,
      )
    }

    const changedPaths = gitDiffNameOnly(gitRoot, preTree, postTree)
    const guardViolations = isFinal
      ? []
      : changedPaths.filter((p) => GUARD_FILES.has(p))
    const guardSet = new Set(guardViolations)
    const outOfScope = changedPaths.filter((p) => !allowed.has(p) && !guardSet.has(p))
    const violations = [...new Set([...guardViolations, ...outOfScope])].sort()

    const extractedRollback: string[] = []
    if (rollbackTargets.length > 0) {
      const taskPreTree =
        readOptionalText(join(baselineDirFor(designDir, "task-start"), "pre.tree")) ?? preTree
      const rollbackDir = join(designDir, ".sync-rollback")
      ensurePrivateDir(rollbackDir)
      for (const relPath of rollbackTargets) {
        const blob = gitShowBlob(gitRoot, taskPreTree, relPath)
        if (blob === null) continue
        const dest = join(rollbackDir, relPath)
        ensurePrivateDir(dirname(dest))
        writeFileSync(dest, blob)
        extractedRollback.push(relPath)
      }
    }

    if (mode === "report" || violations.length === 0) {
      const clean = violations.length === 0
      return {
        ok: clean,
        clean,
        vcs: "git",
        mode,
        milestone,
        changedPaths,
        guardViolations,
        outOfScope,
        violations,
        restored: false,
        extractedRollback,
      }
    }

    // Report-first restore: capture CURRENT_TREE first, restore violations, capture RESTORED_TREE.
    const currentTree = captureGitTree(gitRoot, join(baselineDir, "index.current"))
    gitRestorePaths(gitRoot, currentTree, preTree, violations)
    const restoredTree = captureGitTree(gitRoot, join(baselineDir, "index.restored"))
    const restoreIncantation = formatGitRestoreIncantation(gitRoot, restoredTree, currentTree)

    return {
      ok: true,
      clean: false,
      vcs: "git",
      mode,
      milestone,
      changedPaths,
      guardViolations,
      outOfScope,
      violations,
      restored: true,
      currentTree,
      restoredTree,
      restoreIncantation,
      extractedRollback,
    }
  }

  // Non-Git mode.
  const absWorkspace = resolve(input.workspace)
  const preManifestPath = join(baselineDir, "pre.sha256")
  const postManifestPath = join(baselineDir, "post.sha256")
  const preTarPath = join(baselineDir, "pre.tar")
  if (!existsSync(preManifestPath) || !existsSync(postManifestPath) || !existsSync(preTarPath)) {
    throw new Error(
      `Missing Non-Git snapshot files (pre.tar / pre.sha256 / post.sha256) in "${baselineDir}"`,
    )
  }

  const preManifest = parseManifest(readFileSync(preManifestPath, "utf8"))
  const postManifest = parseManifest(readFileSync(postManifestPath, "utf8"))
  const delta = diffManifests(preManifest, postManifest)
  const changedPaths = [...new Set([...delta.changed, ...delta.added, ...delta.deleted])].sort()

  const guardViolations = isFinal ? [] : changedPaths.filter((p) => GUARD_FILES.has(p))
  const guardSet = new Set(guardViolations)
  const outOfScope = changedPaths.filter((p) => !allowed.has(p) && !guardSet.has(p))
  const violations = [...new Set([...guardViolations, ...outOfScope])].sort()

  const extractedRollback: string[] = []
  if (rollbackTargets.length > 0) {
    const taskStartTar = join(baselineDirFor(designDir, "task-start"), "pre.tar")
    const sourceTar = existsSync(taskStartTar) ? taskStartTar : preTarPath
    const rollbackDir = join(designDir, ".sync-rollback")
    extractedRollback.push(...extractFromTar(sourceTar, rollbackTargets, rollbackDir))
  }

  if (mode === "report" || violations.length === 0) {
    const clean = violations.length === 0
    return {
      ok: clean,
      clean,
      vcs: "none",
      mode,
      milestone,
      changedPaths,
      delta,
      guardViolations,
      outOfScope,
      violations,
      restored: false,
      extractedRollback,
    }
  }

  // Non-Git report-first restore: save `current.tar` FIRST, then restore violations from `pre.tar`.
  const filterOptions = hasExplicitFilterFlags(input)
    ? {
        ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
        ...(input.include !== undefined ? { include: input.include } : {}),
        ...(input.noDefaultExcludes === true ? { noDefaultExcludes: true } : {}),
      }
    : (readSavedFilterMeta(join(baselineDir, "pre.exclusions.json"))?.filterOptions ?? {})
  const currentTarPath = join(baselineDir, "current.tar")
  const currentManifestPath = join(baselineDir, "current.sha256")
  const currentSnap = writeNonGitSnapshot(
    absWorkspace,
    currentTarPath,
    currentManifestPath,
    filterOptions,
  )
  writeFileSync(join(baselineDir, "current.tree"), `${currentSnap.tree}\n`, "utf8")

  restoreNonGitViolations({
    workspace: absWorkspace,
    preTarPath,
    violationPaths: violations,
  })

  const restoreIncantation = `tar -xf ${shellQuote(currentTarPath)} -C ${shellQuote(absWorkspace)}`
  return {
    ok: true,
    clean: false,
    vcs: "none",
    mode,
    milestone,
    changedPaths,
    delta,
    guardViolations,
    outOfScope,
    violations,
    restored: true,
    currentTarPath,
    restoreIncantation,
    extractedRollback,
  }
}

/* ------------------------------------------------------------------------- *
 * 4. build-patch
 * ------------------------------------------------------------------------- */

export interface BuildPatchInput extends NonGitFilterOptions {
  readonly workspace: string
  readonly designDir: string
  readonly milestone: string
  readonly pre: string
  readonly post: string
}

export interface BuildPatchResult {
  readonly ok: true
  readonly vcs: VcsMode
  readonly milestone: string
  readonly patchPath: string
  readonly preTree: string
  readonly postTree: string
  readonly header: string
  readonly sentinel: string
  readonly bytes: number
  readonly exceedsSeniorThreshold: boolean
  readonly totalLines: number
  readonly maxLineLength: number
  readonly longLineFiles: readonly string[]
  readonly overlongAddedOrContext: readonly string[]
  readonly overlongDeletedOnly: readonly string[]
  readonly endStateMaxLineLength: number
  readonly endStateOverlongFiles: readonly string[]
  readonly exclusions: readonly string[]
}

function classifyUnifiedDiffOverlong(diffBody: string): {
  readonly longLineFiles: string[]
  readonly overlongAddedOrContext: string[]
  readonly overlongDeletedOnly: string[]
} {
  if (diffBody.trim().length === 0) {
    return { longLineFiles: [], overlongAddedOrContext: [], overlongDeletedOnly: [] }
  }

  const lines = diffBody.split("\n")
  let currentFile: string | null = null
  let inHunk = false
  const fileFlags = new Map<string, { addedOrContext: boolean; deleted: boolean }>()

  const mark = (file: string, kind: "addedOrContext" | "deleted"): void => {
    const existing = fileFlags.get(file) ?? { addedOrContext: false, deleted: false }
    existing[kind] = true
    fileFlags.set(file, existing)
  }

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith("diff --git ")) {
      inHunk = false
      const m = line.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/)
      currentFile = normalizeRelPath(m?.[2] ?? m?.[1] ?? "")
      continue
    }
    if (line.startsWith("+++ b/") && (currentFile === null || currentFile.length === 0)) {
      currentFile = normalizeRelPath(line.slice("+++ b/".length))
      continue
    }
    if (line.startsWith("--- a/") && (currentFile === null || currentFile.length === 0)) {
      currentFile = normalizeRelPath(line.slice("--- a/".length))
      continue
    }
    if (line.startsWith("@@ ")) {
      inHunk = true
      continue
    }
    if (!inHunk || currentFile === null || currentFile.length === 0) continue

    if (line.length > OVERLONG_LINE_THRESHOLD) {
      if (line.startsWith("+") || line.startsWith(" ")) {
        mark(currentFile, "addedOrContext")
      } else if (line.startsWith("-")) {
        mark(currentFile, "deleted")
      }
    }
  }

  const longLineFiles: string[] = []
  const overlongAddedOrContext: string[] = []
  const overlongDeletedOnly: string[] = []
  for (const [file, flags] of [...fileFlags.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (flags.addedOrContext) {
      longLineFiles.push(file)
      overlongAddedOrContext.push(file)
    } else if (flags.deleted) {
      longLineFiles.push(file)
      overlongDeletedOnly.push(file)
    }
  }

  return { longLineFiles, overlongAddedOrContext, overlongDeletedOnly }
}

function maxTextLineLength(buf: Buffer): number {
  if (buf.length === 0 || isBinaryBuffer(buf)) return 0
  let maxLen = 0
  for (const rawLine of buf.toString("utf8").split("\n")) {
    const len = rawLine.endsWith("\r") ? rawLine.length - 1 : rawLine.length
    if (len > maxLen) maxLen = len
  }
  return maxLen
}

export function runBuildPatch(input: BuildPatchInput): BuildPatchResult {
  const milestone = assertSafeIdentifier("milestone", input.milestone)
  const designDir = resolve(input.designDir)
  ensurePrivateDir(designDir)
  const patchPath = join(designDir, `.review-${milestone}.patch`)
  const sentinel = `=== EOF .review-${milestone}.patch ===`

  const gitRoot = detectGitRoot(input.workspace)
  if (gitRoot !== null) {
    const excludes = (input.exclude ?? []).map(normalizeRelPath).filter((p) => p.length > 0)
    const { stat, diff, touchedFiles } = gitBuildPatchBody(gitRoot, input.pre, input.post, excludes)
    const { longLineFiles, overlongAddedOrContext, overlongDeletedOnly } =
      classifyUnifiedDiffOverlong(diff)

    let endStateMaxLineLength = 0
    const endStateOverlongFiles: string[] = []
    for (const relPath of touchedFiles) {
      const blob = gitShowBlob(gitRoot, input.post, relPath)
      if (blob === null) continue
      const maxLen = maxTextLineLength(blob)
      if (maxLen > endStateMaxLineLength) endStateMaxLineLength = maxLen
      if (maxLen > OVERLONG_LINE_THRESHOLD) endStateOverlongFiles.push(relPath)
    }

    const bodyParts = [stat, diff].filter((part) => part.length > 0)
    const bodyText = bodyParts.join("\n")
    const bodyLines = bodyText.length > 0 ? bodyText.split("\n") : []
    const totalLines = bodyLines.length + 2 // header + body + sentinel
    const maxLineLength = bodyLines.reduce((max, line) => Math.max(max, line.length), 0)

    const header = `# review-patch: milestone=${milestone} pre_tree=${input.pre} post_tree=${input.post} total_lines=${totalLines} max_line_length=${maxLineLength} long_line_files=[${longLineFiles.join(", ")}]`
    const patchContent = [header, ...bodyParts, sentinel].join("\n") + "\n"
    writeFileSync(patchPath, patchContent, "utf8")
    const bytes = Buffer.byteLength(patchContent, "utf8")

    return {
      ok: true,
      vcs: "git",
      milestone,
      patchPath,
      preTree: input.pre,
      postTree: input.post,
      header,
      sentinel,
      bytes,
      exceedsSeniorThreshold: bytes > SENIOR_PATCH_BYTES_THRESHOLD,
      totalLines,
      maxLineLength,
      longLineFiles,
      overlongAddedOrContext,
      overlongDeletedOnly,
      endStateMaxLineLength,
      endStateOverlongFiles,
      exclusions: excludes,
    }
  }

  // Non-Git mode.
  const preArt = resolveNonGitTreeArtifact(designDir, input.pre)
  const postArt = resolveNonGitTreeArtifact(designDir, input.post)
  const preMeta = readSavedFilterMeta(preArt.tarPath.replace(/\.tar$/, ".exclusions.json"))
  const postMeta = readSavedFilterMeta(postArt.tarPath.replace(/\.tar$/, ".exclusions.json"))
  const filterOptions: NonGitFilterOptions = hasExplicitFilterFlags(input)
    ? {
        ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
        ...(input.include !== undefined ? { include: input.include } : {}),
        ...(input.noDefaultExcludes === true ? { noDefaultExcludes: true } : {}),
      }
    : (preMeta?.filterOptions ?? postMeta?.filterOptions ?? {})

  const { stat, diff, touchedFiles, postEntries, effectiveExclusions } = buildNonGitPatchFromTars(
    preArt.tarPath,
    postArt.tarPath,
    filterOptions,
  )
  const { longLineFiles, overlongAddedOrContext, overlongDeletedOnly } =
    classifyUnifiedDiffOverlong(diff)

  let endStateMaxLineLength = 0
  const endStateOverlongFiles: string[] = []
  for (const relPath of touchedFiles) {
    const entry = postEntries.get(relPath)
    if (entry === undefined || entry.type !== "file") continue
    const maxLen = maxTextLineLength(entry.data)
    if (maxLen > endStateMaxLineLength) endStateMaxLineLength = maxLen
    if (maxLen > OVERLONG_LINE_THRESHOLD) endStateOverlongFiles.push(relPath)
  }

  // Disclose the full union of exclusions active when snapshots were captured and during diffing.
  const exclusions = [
    ...new Set([
      ...(preMeta?.effectiveExclusions ?? []),
      ...(postMeta?.effectiveExclusions ?? []),
      ...effectiveExclusions,
    ]),
  ]

  const bodyParts = [stat, diff].filter((part) => part.length > 0)
  const bodyText = bodyParts.join("\n")
  const bodyLines = bodyText.length > 0 ? bodyText.split("\n") : []
  const totalLines = bodyLines.length + 2
  const maxLineLength = bodyLines.reduce((max, line) => Math.max(max, line.length), 0)

  const header = `# review-patch: milestone=${milestone} vcs=none pre_tree=${preArt.tree} post_tree=${postArt.tree} exclusions=[${exclusions.join(", ")}] total_lines=${totalLines} max_line_length=${maxLineLength} long_line_files=[${longLineFiles.join(", ")}]`
  const patchContent = [header, ...bodyParts, sentinel].join("\n") + "\n"
  writeFileSync(patchPath, patchContent, "utf8")
  const bytes = Buffer.byteLength(patchContent, "utf8")

  return {
    ok: true,
    vcs: "none",
    milestone,
    patchPath,
    preTree: preArt.tree,
    postTree: postArt.tree,
    header,
    sentinel,
    bytes,
    exceedsSeniorThreshold: bytes > SENIOR_PATCH_BYTES_THRESHOLD,
    totalLines,
    maxLineLength,
    longLineFiles,
    overlongAddedOrContext,
    overlongDeletedOnly,
    endStateMaxLineLength,
    endStateOverlongFiles,
    exclusions,
  }
}

/* ------------------------------------------------------------------------- *
 * 5. check-sync-gate
 * ------------------------------------------------------------------------- */

export interface CheckSyncGateInput {
  readonly workspace: string
  readonly designDir: string
  readonly milestone: string
  readonly path: string
  readonly stage2PrevTree?: string
  readonly taskPreTree?: string
  readonly preTree?: string
  readonly postTree?: string
}

export interface NonGitSyncGateChecks {
  readonly existedAtTaskStart: boolean
  readonly existsInBasePre: boolean
  readonly regularFile: boolean
  readonly unmodifiedAtValidation?: boolean
  readonly postWriteModified?: boolean
}

export interface CheckSyncGateResult {
  readonly ok: boolean
  readonly allowed: boolean
  readonly vcs: VcsMode
  readonly path: string
  readonly redlineHit: boolean
  readonly redlineCategory?: string
  readonly redlinePattern?: string
  readonly gitChecks?: GitSyncGateChecks
  readonly nonGitChecks?: NonGitSyncGateChecks
  readonly failures: readonly string[]
}

export function runCheckSyncGate(input: CheckSyncGateInput): CheckSyncGateResult {
  const milestone = assertSafeIdentifier("milestone", input.milestone)
  const designDir = resolve(input.designDir)
  const gitRoot = detectGitRoot(input.workspace)
  const vcs: VcsMode = gitRoot !== null ? "git" : "none"
  const effectiveWorkspace = gitRoot ?? resolve(input.workspace)

  // 1. Workspace containment check.
  const containment = resolveWorkspacePath(effectiveWorkspace, input.path)
  if (!containment.ok) {
    return {
      ok: false,
      allowed: false,
      vcs,
      path: containment.relPath,
      redlineHit: true,
      redlineCategory: "out-of-workspace",
      redlinePattern: "<out-of-workspace>",
      failures: [containment.reason ?? "path escapes workspace"],
    }
  }

  // 2. Polyglot red-line SSOT check.
  const redline = matchRedline(containment.relPath)
  if (redline.matched) {
    return {
      ok: false,
      allowed: false,
      vcs,
      path: containment.relPath,
      redlineHit: true,
      ...(redline.category !== undefined ? { redlineCategory: redline.category } : {}),
      ...(redline.pattern !== undefined ? { redlinePattern: redline.pattern } : {}),
      failures: [redline.reason ?? `red-line hit: ${redline.pattern}`],
    }
  }

  // 3. VCS mechanical sync-gate checks.
  if (gitRoot !== null) {
    const taskPreTree =
      input.taskPreTree ??
      readOptionalText(join(baselineDirFor(designDir, "task-start"), "pre.tree"))
    const baseTree =
      input.stage2PrevTree ??
      input.preTree ??
      readOptionalText(join(baselineDirFor(designDir, milestone), "pre.tree"))
    if (baseTree === undefined) {
      return {
        ok: false,
        allowed: false,
        vcs: "git",
        path: containment.relPath,
        redlineHit: false,
        failures: [
          `missing base tree for milestone "${milestone}" (supply --pre-tree / --stage2-prev-tree or run snapshot --phase pre)`,
        ],
      }
    }

    const gitRes = checkGitSyncGate({
      root: gitRoot,
      relPath: containment.relPath,
      ...(taskPreTree !== undefined ? { taskPreTree } : {}),
      baseTree,
      ...(input.postTree !== undefined ? { postTree: input.postTree } : {}),
    })
    return {
      ok: gitRes.passed,
      allowed: gitRes.passed,
      vcs: "git",
      path: containment.relPath,
      redlineHit: false,
      gitChecks: gitRes.checks,
      failures: gitRes.failures,
    }
  }

  // Non-Git mechanical sync-gate checks.
  const failures: string[] = []
  const taskStartManifestPath = join(baselineDirFor(designDir, "task-start"), "pre.sha256")
  let existedAtTaskStart = false
  if (!existsSync(taskStartManifestPath)) {
    failures.push(`missing task-start manifest at "${taskStartManifestPath}"`)
  } else {
    const taskStartManifest = parseManifest(readFileSync(taskStartManifestPath, "utf8"))
    existedAtTaskStart = taskStartManifest.has(containment.relPath)
    if (!existedAtTaskStart) {
      failures.push(`file did not exist at task start (${containment.relPath})`)
    }
  }

  let baseManifestPath: string
  if (input.stage2PrevTree !== undefined) {
    baseManifestPath = resolveNonGitTreeArtifact(designDir, input.stage2PrevTree).manifestPath
  } else if (input.preTree !== undefined) {
    baseManifestPath = resolveNonGitTreeArtifact(designDir, input.preTree).manifestPath
  } else {
    baseManifestPath = join(baselineDirFor(designDir, milestone), "pre.sha256")
  }

  let existsInBasePre = false
  let expectedBaseHash: string | undefined
  if (!existsSync(baseManifestPath)) {
    failures.push(`missing base manifest at "${baseManifestPath}"`)
  } else {
    const baseManifest = parseManifest(readFileSync(baseManifestPath, "utf8"))
    expectedBaseHash = baseManifest.get(containment.relPath)
    existsInBasePre = expectedBaseHash !== undefined
    if (!existsInBasePre) {
      failures.push(`file absent from base pre manifest (${containment.relPath})`)
    }
  }

  let regularFile = false
  try {
    const stat = lstatSync(containment.absPath)
    regularFile = stat.isFile() && !stat.isSymbolicLink()
    if (!regularFile) failures.push(`path is not a regular file (${containment.relPath})`)
  } catch {
    failures.push(`file does not exist on disk (${containment.relPath})`)
  }

  let unmodifiedAtValidation: boolean | undefined
  let postWriteModified: boolean | undefined

  if (input.postTree === undefined) {
    if (regularFile && expectedBaseHash !== undefined) {
      const actualHash = sha256Hex(readFileSync(containment.absPath))
      unmodifiedAtValidation = actualHash === expectedBaseHash
      if (!unmodifiedAtValidation) {
        failures.push(
          `file was already modified before sync-gate validation (${containment.relPath})`,
        )
      }
    } else {
      unmodifiedAtValidation = false
    }
  } else {
    const postArt = resolveNonGitTreeArtifact(designDir, input.postTree)
    if (!existsSync(postArt.manifestPath)) {
      postWriteModified = false
      failures.push(`missing post manifest for "${input.postTree}"`)
    } else {
      const postManifest = parseManifest(readFileSync(postArt.manifestPath, "utf8"))
      const postHash = postManifest.get(containment.relPath)
      postWriteModified =
        postHash !== undefined && expectedBaseHash !== undefined && postHash !== expectedBaseHash
      if (!postWriteModified) {
        failures.push(
          `post-write manifest did not record an in-place edit for ${containment.relPath}`,
        )
      }
    }
  }

  return {
    ok: failures.length === 0,
    allowed: failures.length === 0,
    vcs: "none",
    path: containment.relPath,
    redlineHit: false,
    nonGitChecks: {
      existedAtTaskStart,
      existsInBasePre,
      regularFile,
      ...(unmodifiedAtValidation !== undefined ? { unmodifiedAtValidation } : {}),
      ...(postWriteModified !== undefined ? { postWriteModified } : {}),
    },
    failures,
  }
}

/* ------------------------------------------------------------------------- *
 * 6. redline-list
 * ------------------------------------------------------------------------- */

export function runRedlineList(): string {
  return formatRedlineList()
}

/* ------------------------------------------------------------------------- *
 * 7. plan-header & 8. checkpoint-eval
 * ------------------------------------------------------------------------- */

export {
  evaluateCheckpoint,
  initPlanFile,
  updatePlanFile,
  upgradePlanFile,
  validatePlanFile,
  type CheckpointEvalInput,
  type CheckpointEvalResult,
  type ParsedPlanDocument,
  type PlanHeaderUpdatePatch,
  type PlanHeaderV1,
}

/* ------------------------------------------------------------------------- *
 * 9. cleanup
 * ------------------------------------------------------------------------- */

export interface CleanupInput {
  readonly designDir: string
  readonly scope: "milestone" | "landing"
  readonly milestone?: string
  readonly workspace?: string
}

export interface CleanupResult {
  readonly ok: true
  readonly scope: "milestone" | "landing"
  readonly milestone?: string
  readonly removed: readonly string[]
  readonly retained: readonly string[]
  readonly rollbackDir?: string
  readonly rollbackFiles: readonly string[]
  readonly restoreCommands: readonly string[]
  readonly cleanupCommand?: string
}

function listFilesRecursive(root: string, prefix = ""): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const dirent of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const rel = prefix.length === 0 ? dirent.name : `${prefix}/${dirent.name}`
    const full = join(root, dirent.name)
    if (dirent.isDirectory()) out.push(...listFilesRecursive(full, rel))
    else out.push(rel)
  }
  return out
}

function parseStage2Round(dirName: string): number | null {
  const m = dirName.match(/^\.baseline-stage2-r(\d+)$/)
  if (m?.[1] === undefined) return null
  return Number.parseInt(m[1], 10)
}

export function runCleanup(input: CleanupInput): CleanupResult {
  const designDir = resolve(input.designDir)
  const removed: string[] = []
  const retained: string[] = []

  if (!existsSync(designDir)) {
    return {
      ok: true,
      scope: input.scope,
      ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
      removed,
      retained,
      rollbackFiles: [],
      restoreCommands: [],
    }
  }

  if (input.scope === "milestone") {
    if (input.milestone === undefined) {
      throw new Error("cleanup --scope milestone requires --milestone <mK>")
    }
    const milestone = assertSafeIdentifier("milestone", input.milestone)
    const targetBaseline = `.baseline-${milestone}`
    const exactPatch = `.review-${milestone}.patch`
    const repairPrefix = `.review-${milestone}-r`

    const entries = readdirSync(designDir).sort()
    // Identify latest stage2 round so older superseded stage2 baselines are not mistakenly preferred over latest.
    let latestStage2Dir: string | null = null
    let latestStage2Round = -1
    for (const name of entries) {
      const round = parseStage2Round(name)
      if (round !== null && round > latestStage2Round) {
        latestStage2Round = round
        latestStage2Dir = name
      }
    }

    for (const name of entries) {
      const fullPath = join(designDir, name)
      const isTargetBaseline = name === targetBaseline
      const isTargetPatch =
        name === exactPatch || (name.startsWith(repairPrefix) && name.endsWith(".patch"))

      if (isTargetBaseline || isTargetPatch) {
        rmSync(fullPath, { recursive: true, force: true })
        removed.push(fullPath)
      } else if (
        name === ".baseline-task-start" ||
        name === latestStage2Dir ||
        name === ".sync-rollback" ||
        name === "plan.md" ||
        name === "design.md"
      ) {
        retained.push(fullPath)
      }
    }

    return {
      ok: true,
      scope: "milestone",
      milestone,
      removed,
      retained,
      rollbackFiles: [],
      restoreCommands: [],
    }
  }

  // Landing cleanup: remove all `.baseline-*`, `.review-*.patch`, and `plan.md`.
  // Retain `design.md` and non-empty `.sync-rollback/`.
  const entries = readdirSync(designDir).sort()
  for (const name of entries) {
    const fullPath = join(designDir, name)
    if (
      name.startsWith(".baseline-") ||
      (name.startsWith(".review-") && name.endsWith(".patch")) ||
      name === "plan.md"
    ) {
      rmSync(fullPath, { recursive: true, force: true })
      removed.push(fullPath)
    } else if (name === "design.md") {
      retained.push(fullPath)
    }
  }

  const rollbackDir = join(designDir, ".sync-rollback")
  const rollbackFiles = listFilesRecursive(rollbackDir)
  const restoreCommands: string[] = []
  let cleanupCommand: string | undefined

  if (rollbackFiles.length > 0) {
    retained.push(rollbackDir)
    const ws = input.workspace !== undefined ? resolve(input.workspace) : undefined
    for (const rel of rollbackFiles) {
      const src = join(rollbackDir, rel)
      const dst = ws !== undefined ? join(ws, rel) : rel
      restoreCommands.push(`cp ${shellQuote(src)} ${shellQuote(dst)}`)
    }
    cleanupCommand = `rm -rf ${shellQuote(rollbackDir)}`
  } else if (existsSync(rollbackDir)) {
    rmSync(rollbackDir, { recursive: true, force: true })
    removed.push(rollbackDir)
  }

  return {
    ok: true,
    scope: "landing",
    removed,
    retained,
    ...(rollbackFiles.length > 0 ? { rollbackDir } : {}),
    rollbackFiles,
    restoreCommands,
    ...(cleanupCommand !== undefined ? { cleanupCommand } : {}),
  }
}
