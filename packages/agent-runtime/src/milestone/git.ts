/**
 * Git adapter for `bin/janus-milestone`.
 *
 * Uses `GIT_INDEX_FILE` stored strictly inside `<designDir>/.baseline-<milestone>/`
 * (mode `0700`) so the repository's real `.git/index` is never mutated.
 * Supports both regular `.git/` repositories and Git worktrees (`.git` file).
 */
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, rmSync } from "node:fs"
import { dirname } from "node:path"

import { normalizeRelPath } from "./redlines.ts"

const MAX_GIT_BUFFER = 128 * 1024 * 1024

export interface GitCommandResult {
  readonly status: number
  readonly stdout: Buffer
  readonly stderr: string
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(value)) return value
  return `'${value.replaceAll("'", "'\\''")}'`
}

function buildGitEnv(indexFile?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (indexFile === undefined) {
    delete env.GIT_INDEX_FILE
  } else {
    env.GIT_INDEX_FILE = indexFile
  }
  return env
}

function runGitRaw(
  root: string,
  args: readonly string[],
  options: { readonly indexFile?: string; readonly input?: Buffer } = {},
): GitCommandResult {
  const result = spawnSync("git", ["-C", root, ...args], {
    env: buildGitEnv(options.indexFile),
    input: options.input,
    maxBuffer: MAX_GIT_BUFFER,
  })
  if (result.error !== undefined) {
    throw new Error(`git ${args[0] ?? ""} failed to spawn: ${result.error.message}`)
  }
  const stdout =
    result.stdout === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(result.stdout, "utf8")
  const stderr =
    result.stderr === null
      ? ""
      : Buffer.isBuffer(result.stderr)
        ? result.stderr.toString("utf8")
        : String(result.stderr)
  return {
    status: result.status ?? 1,
    stdout,
    stderr,
  }
}

function runGitOrThrow(
  root: string,
  args: readonly string[],
  options: { readonly indexFile?: string; readonly input?: Buffer } = {},
): Buffer {
  const res = runGitRaw(root, args, options)
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr.trim()}`)
  }
  return res.stdout
}

/**
 * Detect whether `workspace` is inside a Git repository or Git worktree.
 * Returns the resolved repository/worktree toplevel, or `null` for Non-Git dirs.
 */
export function detectGitRoot(workspace: string): string | null {
  const res = runGitRaw(workspace, ["rev-parse", "--show-toplevel"])
  if (res.status !== 0) return null
  const toplevel = res.stdout.toString("utf8").trim()
  return toplevel.length > 0 ? toplevel : null
}

/**
 * Capture the full workspace tree (tracked + untracked non-ignored files) into
 * an isolated `GIT_INDEX_FILE` under `<designDir>/.baseline-<milestone>/`.
 * Never modifies the repository's real `.git/index`.
 */
export function captureGitTree(root: string, indexFile: string): string {
  const dir = dirname(indexFile)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Best effort on platforms that ignore POSIX mode bits.
  }
  rmSync(indexFile, { force: true })

  const hasHead = runGitRaw(root, ["rev-parse", "--verify", "HEAD"]).status === 0
  if (hasHead) {
    runGitOrThrow(root, ["read-tree", "HEAD"], { indexFile })
  }
  runGitOrThrow(root, ["add", "-A"], { indexFile })
  return runGitOrThrow(root, ["write-tree"], { indexFile }).toString("utf8").trim()
}

/** List changed relative paths between two Git trees using NUL-delimited output. */
export function gitDiffNameOnly(
  root: string,
  treeA: string,
  treeB: string,
  pathspecs: readonly string[] = [],
): string[] {
  const args = ["-c", "core.quotepath=false", "diff", "--name-only", "-z", treeA, treeB]
  if (pathspecs.length > 0) args.push("--", ...pathspecs)
  const raw = runGitOrThrow(root, args).toString("utf8")
  return raw
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(normalizeRelPath)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Apply binary diff from `fromTree` to `toTree` restricted to `paths`. */
export function gitRestorePaths(
  root: string,
  fromTree: string,
  toTree: string,
  paths: readonly string[],
): void {
  if (paths.length === 0) return
  const patch = runGitOrThrow(root, [
    "-c",
    "diff.noprefix=false",
    "diff",
    "--binary",
    fromTree,
    toTree,
    "--",
    ...paths,
  ])
  if (patch.length === 0) return
  runGitOrThrow(root, ["apply"], { input: patch })
}

/** Build the copy-paste user restore incantation to replay `targetTree` from `baseTree`. */
export function formatGitRestoreIncantation(
  root: string,
  baseTree: string,
  targetTree: string,
): string {
  const qRoot = shellQuote(root)
  return `git -C ${qRoot} diff --binary ${shellQuote(baseTree)} ${shellQuote(targetTree)} | git -C ${qRoot} apply`
}

/** Build filtered `--stat` and full diff body with identical exclusion pathspecs. */
export function gitBuildPatchBody(
  root: string,
  preTree: string,
  postTree: string,
  excludes: readonly string[] = [],
): { readonly stat: string; readonly diff: string; readonly touchedFiles: string[] } {
  const pathspecs = [".", ...excludes.map((pat) => `:(exclude)${normalizeRelPath(pat)}`)]
  const stat = runGitOrThrow(root, [
    "-c",
    "diff.noprefix=false",
    "-c",
    "core.quotepath=false",
    "diff",
    "--stat",
    preTree,
    postTree,
    "--",
    ...pathspecs,
  ])
    .toString("utf8")
    .trimEnd()

  const diff = runGitOrThrow(root, [
    "-c",
    "diff.noprefix=false",
    "-c",
    "core.quotepath=false",
    "diff",
    preTree,
    postTree,
    "--",
    ...pathspecs,
  ])
    .toString("utf8")
    .trimEnd()

  const touchedFiles = gitDiffNameOnly(root, preTree, postTree, pathspecs)
  return { stat, diff, touchedFiles }
}

/** Read a file's raw bytes from a specific Git tree object (`<tree>:<relPath>`). */
export function gitShowBlob(root: string, tree: string, relPath: string): Buffer | null {
  const res = runGitRaw(root, ["show", `${tree}:${normalizeRelPath(relPath)}`])
  if (res.status !== 0) return null
  return res.stdout
}

export interface GitSyncGateChecks {
  readonly tracked: boolean
  readonly preTaskClean: boolean
  readonly regularMode: boolean
  readonly treeMode: string | null
  readonly unmodifiedAtValidation?: boolean
  readonly postWriteStatus?: string | null
  readonly postWriteModeUnchanged?: boolean
}

/** Run mechanical Git sync-gate checks for one workspace-relative file path. */
export function checkGitSyncGate(params: {
  readonly root: string
  readonly relPath: string
  readonly taskPreTree?: string
  readonly baseTree: string
  readonly postTree?: string
}): { readonly passed: boolean; readonly checks: GitSyncGateChecks; readonly failures: string[] } {
  const path = normalizeRelPath(params.relPath)
  const failures: string[] = []

  // 1. Tracked in repository index (`git ls-files --error-unmatch`).
  const tracked =
    runGitRaw(params.root, ["ls-files", "--error-unmatch", "--", path]).status === 0
  if (!tracked) failures.push(`not tracked by Git (${path})`)

  // 2. Pre-task clean relative to HEAD (`git diff --quiet HEAD <task_pre_tree>`).
  let preTaskClean = false
  if (params.taskPreTree === undefined || params.taskPreTree.length === 0) {
    failures.push("missing task_pre_tree to verify pre-task cleanliness")
  } else {
    preTaskClean =
      runGitRaw(params.root, ["diff", "--quiet", "HEAD", params.taskPreTree, "--", path])
        .status === 0
    if (!preTaskClean) {
      failures.push(`pre-existing dirty or untracked file before task start (${path})`)
    }
  }

  // 3. Regular file mode in base tree (`100644` or `100755`, no symlink/submodule).
  const lsTreeRes = runGitRaw(params.root, ["ls-tree", params.baseTree, "--", path])
  const lsTreeLine = lsTreeRes.status === 0 ? lsTreeRes.stdout.toString("utf8").trim() : ""
  const treeMode = lsTreeLine.length > 0 ? (lsTreeLine.split(/\s+/)[0] ?? null) : null
  const regularMode = treeMode === "100644" || treeMode === "100755"
  if (!regularMode) {
    failures.push(
      treeMode === null
        ? `file absent from base tree ${params.baseTree} (${path})`
        : `non-regular git mode ${treeMode} in base tree (${path})`,
    )
  }

  let unmodifiedAtValidation: boolean | undefined
  let postWriteStatus: string | null | undefined
  let postWriteModeUnchanged: boolean | undefined

  if (params.postTree === undefined) {
    // 4a. Pre-write validation: working-tree file must still match `baseTree`.
    unmodifiedAtValidation =
      runGitRaw(params.root, ["diff", "--quiet", params.baseTree, "--", path]).status === 0
    if (!unmodifiedAtValidation) {
      failures.push(
        `file was already modified before sync-gate validation relative to ${params.baseTree} (${path})`,
      )
    }
  } else {
    // 4b. Post-write verification: `git diff --raw <baseTree> <postTree>` must show status `M` + identical regular mode.
    const rawRes = runGitRaw(params.root, [
      "diff",
      "--raw",
      params.baseTree,
      params.postTree,
      "--",
      path,
    ])
    const line = rawRes.status === 0 ? rawRes.stdout.toString("utf8").trim() : ""
    const match = line.match(/^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*\t/)
    if (match === null) {
      postWriteStatus = null
      postWriteModeUnchanged = false
      failures.push(`post-write diff did not report an in-place modification for ${path}`)
    } else {
      const oldMode = match[1] ?? ""
      const newMode = match[2] ?? ""
      postWriteStatus = match[3] ?? null
      postWriteModeUnchanged =
        oldMode === newMode && (oldMode === "100644" || oldMode === "100755")
      if (postWriteStatus !== "M") {
        failures.push(`post-write status was ${postWriteStatus}, expected M (${path})`)
      }
      if (!postWriteModeUnchanged) {
        failures.push(`post-write mode changed (${oldMode} -> ${newMode}) for ${path}`)
      }
    }
  }

  return {
    passed: failures.length === 0,
    checks: {
      tracked,
      preTaskClean,
      regularMode,
      treeMode,
      ...(unmodifiedAtValidation !== undefined ? { unmodifiedAtValidation } : {}),
      ...(postWriteStatus !== undefined ? { postWriteStatus } : {}),
      ...(postWriteModeUnchanged !== undefined ? { postWriteModeUnchanged } : {}),
    },
    failures,
  }
}
