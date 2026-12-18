import { describe, expect, it } from "bun:test"
import { execSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runMilestoneCli } from "../milestone-cli.ts"
import {
  runBuildPatch,
  runCheckSyncGate,
  runCleanup,
  runReconcile,
  runSnapshot,
  runVerifyClean,
} from "./engine.ts"
import { decodeTar, encodeTar, restoreNonGitViolations } from "./non-git.ts"
import {
  evaluateCheckpoint,
  initPlanFile,
  parsePlanDocument,
  parseSimpleYaml,
  updatePlanFile,
  upgradePlanFile,
  validatePlanFile,
} from "./plan-state.ts"
import {
  formatRedlineList,
  matchRedline,
  normalizeRelPath,
  resolveWorkspacePath,
} from "./redlines.ts"

const ISOLATED_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
}

function makeTempDir(prefix: string): string {
  const base = join(tmpdir(), "opencode")
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, prefix))
}

function runGit(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, env: ISOLATED_GIT_ENV })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr?.toString() ?? ""}`)
  }
  return res.stdout?.toString("utf8") ?? ""
}

function seedGitRepo(repo: string): void {
  mkdirSync(join(repo, "src"), { recursive: true })
  mkdirSync(join(repo, "bin"), { recursive: true })
  writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\nguard content\n")
  writeFileSync(join(repo, "CLAUDE.md"), "# Claude\n\nguard content\n")
  writeFileSync(join(repo, "src", "app.ts"), "export const app = 1\n")
  writeFileSync(join(repo, "src", "helper.ts"), "export const helper = 1\n")
  writeFileSync(join(repo, "src", "dirty.ts"), "export const dirty = 1\n")
  writeFileSync(join(repo, "bin", "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]))
  runGit(repo, ["init", "-q"])
  runGit(repo, ["config", "user.email", "test@example.com"])
  runGit(repo, ["config", "user.name", "Test"])
  runGit(repo, ["config", "commit.gpgsign", "false"])
  runGit(repo, ["add", "-A"])
  runGit(repo, ["commit", "-q", "-m", "initial"])
  // Pre-existing dirty file before task start.
  writeFileSync(join(repo, "src", "dirty.ts"), "export const dirty = 2\n")
}

async function execCli(argv: readonly string[]): Promise<{
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}> {
  const outLines: string[] = []
  const errLines: string[] = []
  const code = await runMilestoneCli(argv, {
    out: (text) => outLines.push(text),
    err: (text) => errLines.push(text),
  })
  return {
    code,
    stdout: outLines.join("\n"),
    stderr: errLines.join("\n"),
  }
}

describe("bin/janus-milestone — Git repository & Git worktree (AC2, QS2)", () => {
  it("snapshots without mutating real .git/index, enforces guard & report-first restore with replayable incantation", async () => {
    const repo = makeTempDir("ms-git-repo-")
    const designDir = makeTempDir("ms-git-design-")
    try {
      seedGitRepo(repo)
      // Stage one intentional change in real .git/index to prove snapshot never touches it.
      writeFileSync(join(repo, "src", "staged.ts"), "export const staged = 1\n")
      runGit(repo, ["add", "src/staged.ts"])
      const realIndexBefore = readFileSync(join(repo, ".git", "index"))
      const statusBefore = runGit(repo, ["status", "--porcelain", "--untracked-files=all"])

      const taskStart = runSnapshot({
        workspace: repo,
        designDir,
        milestone: "task-start",
        phase: "pre",
      })
      expect(taskStart.vcs).toBe("git")
      expect(taskStart.tree).toMatch(/^[0-9a-f]{40}$/)

      const pre = runSnapshot({
        workspace: repo,
        designDir,
        milestone: "m1",
        phase: "pre",
      })
      // Real .git/index must be byte-for-byte untouched.
      expect(readFileSync(join(repo, ".git", "index")).equals(realIndexBefore)).toBe(true)
      expect(runGit(repo, ["status", "--porcelain", "--untracked-files=all"])).toBe(statusBefore)

      // Confirmed edit + guard violation + out-of-scope edits (text, binary, executable mode, rogue untracked).
      writeFileSync(join(repo, "src", "app.ts"), "export const app = 2\n")
      writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\nPOLLUTED\n")
      writeFileSync(join(repo, "src", "helper.ts"), "export const helper = 999\n")
      chmodSync(join(repo, "src", "helper.ts"), 0o755)
      writeFileSync(join(repo, "bin", "blob.bin"), Buffer.from([0xde, 0xad, 0xbe, 0xef]))
      writeFileSync(join(repo, "src", "rogue.ts"), "export const rogue = true\n")

      const post = runSnapshot({
        workspace: repo,
        designDir,
        milestone: "m1",
        phase: "post",
      })
      expect(post.tree).not.toBe(pre.tree)
      expect(readFileSync(join(repo, ".git", "index")).equals(realIndexBefore)).toBe(true)

      // 1. Report-first reconcile (--mode report default) makes ZERO edits.
      const reportCli = await execCli([
        "reconcile",
        "--workspace",
        repo,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--confirmed",
        "src/app.ts",
      ])
      expect(reportCli.code).toBe(1)
      const report = JSON.parse(reportCli.stdout) as {
        ok: boolean
        clean: boolean
        guardViolations: string[]
        outOfScope: string[]
        restored: boolean
      }
      expect(report.ok).toBe(false)
      expect(report.clean).toBe(false)
      expect(report.restored).toBe(false)
      expect(report.guardViolations).toEqual(["AGENTS.md"])
      expect(report.outOfScope).toEqual(["bin/blob.bin", "src/helper.ts", "src/rogue.ts"])
      // Workspace untouched during --mode report.
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toContain("POLLUTED")
      expect(existsSync(join(repo, "src", "rogue.ts"))).toBe(true)

      // 2. Restore mode captures CURRENT_TREE, restores violations, emits replayable incantation.
      const restore = runReconcile({
        workspace: repo,
        designDir,
        milestone: "m1",
        confirmed: ["src/app.ts"],
        mode: "restore",
      })
      expect(restore.restored).toBe(true)
      expect(restore.currentTree).toMatch(/^[0-9a-f]{40}$/)
      expect(restore.restoredTree).toMatch(/^[0-9a-f]{40}$/)
      expect(restore.restoreIncantation).toContain("diff --binary")
      // Confirmed edit stays intact; violations are restored.
      expect(readFileSync(join(repo, "src", "app.ts"), "utf8")).toBe("export const app = 2\n")
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# Agents\n\nguard content\n")
      expect(readFileSync(join(repo, "src", "helper.ts"), "utf8")).toBe("export const helper = 1\n")
      expect(statSync(join(repo, "src", "helper.ts")).mode & 0o777).toBe(0o644)
      expect(
        readFileSync(join(repo, "bin", "blob.bin")).equals(
          Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
        ),
      ).toBe(true)
      expect(existsSync(join(repo, "src", "rogue.ts"))).toBe(false)

      // 3. Replaying the emitted user restore incantation restores the pre-restore polluted state cleanly.
      execSync(restore.restoreIncantation!, { env: ISOLATED_GIT_ENV })
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toContain("POLLUTED")
      expect(readFileSync(join(repo, "src", "helper.ts"), "utf8")).toBe("export const helper = 999\n")
      expect(existsSync(join(repo, "src", "rogue.ts"))).toBe(true)

      // 4. Final milestone allows AGENTS.md when in confirmed paths.
      const finalCheck = runReconcile({
        workspace: repo,
        designDir,
        milestone: "m1",
        confirmed: ["src/app.ts", "AGENTS.md", "src/helper.ts", "bin/blob.bin", "src/rogue.ts"],
        final: true,
        mode: "report",
      })
      expect(finalCheck.clean).toBe(true)
      expect(finalCheck.guardViolations).toEqual([])
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })

  it("handles Git worktrees where .git is a file without mutating the worktree index", () => {
    const mainRepo = makeTempDir("ms-wt-main-")
    const worktreeRoot = join(makeTempDir("ms-wt-parent-"), "wt")
    const designDir = makeTempDir("ms-wt-design-")
    try {
      seedGitRepo(mainRepo)
      runGit(mainRepo, ["worktree", "add", "-q", "-b", "feat/wt", worktreeRoot])
      // Prove .git is a regular file in the worktree.
      expect(statSync(join(worktreeRoot, ".git")).isFile()).toBe(true)

      const pre = runSnapshot({
        workspace: worktreeRoot,
        designDir,
        milestone: "m1",
        phase: "pre",
      })
      expect(pre.vcs).toBe("git")

      writeFileSync(join(worktreeRoot, "src", "app.ts"), "export const app = 42\n")
      const post = runSnapshot({
        workspace: worktreeRoot,
        designDir,
        milestone: "m1",
        phase: "post",
      })

      const patch = runBuildPatch({
        workspace: worktreeRoot,
        designDir,
        milestone: "m1",
        pre: pre.tree,
        post: post.tree,
      })
      const text = readFileSync(patch.patchPath, "utf8")
      expect(text.startsWith(`# review-patch: milestone=m1 pre_tree=${pre.tree} post_tree=${post.tree}`)).toBe(true)
      expect(text.trimEnd().endsWith("=== EOF .review-m1.patch ===")).toBe(true)
      expect(text).toContain("+export const app = 42")

      // verify-clean detects drift and emits working restore incantation.
      const cleanRes = runVerifyClean({
        workspace: worktreeRoot,
        designDir,
        expectedTree: pre.tree,
      })
      expect(cleanRes.clean).toBe(false)
      expect(cleanRes.options).toEqual(["restore", "keep-going", "abort"])
      execSync(cleanRes.restoreIncantation!, { env: ISOLATED_GIT_ENV })
      expect(
        runVerifyClean({ workspace: worktreeRoot, designDir, expectedTree: pre.tree }).clean,
      ).toBe(true)
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true })
      rmSync(mainRepo, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })

  it("classifies +/context vs - overlong lines and verifies endStateMaxLineLength in build-patch", () => {
    const repo = makeTempDir("ms-patch-long-")
    const designDir = makeTempDir("ms-patch-design-")
    try {
      seedGitRepo(repo)
      const longPayload = "x".repeat(2500)
      writeFileSync(join(repo, "src", "delete-long.ts"), `export const old = "${longPayload}"\n`)
      writeFileSync(
        join(repo, "src", "context-long.ts"),
        `export const ctx = "${longPayload}"\nexport const val = 1\n`,
      )
      writeFileSync(join(repo, "src", "add-long.ts"), "export const short = 1\n")
      runGit(repo, ["add", "-A"])
      runGit(repo, ["commit", "-q", "-m", "add long fixtures"])

      const pre = runSnapshot({ workspace: repo, designDir, milestone: "m2", phase: "pre" })

      // 1. Delete-only overlong: replace 2500-char line with short line.
      writeFileSync(join(repo, "src", "delete-long.ts"), "export const clean = 1\n")
      const postDelete = runSnapshot({ workspace: repo, designDir, milestone: "m2", phase: "post" })
      const deletePatch = runBuildPatch({
        workspace: repo,
        designDir,
        milestone: "m2",
        pre: pre.tree,
        post: postDelete.tree,
      })
      expect(deletePatch.longLineFiles).toEqual(["src/delete-long.ts"])
      expect(deletePatch.overlongDeletedOnly).toEqual(["src/delete-long.ts"])
      expect(deletePatch.overlongAddedOrContext).toEqual([])
      expect(deletePatch.endStateMaxLineLength).toBeLessThanOrEqual(2000)
      expect(deletePatch.endStateOverlongFiles).toEqual([])

      // 2. Added (+) and context ( ) overlong lines.
      writeFileSync(
        join(repo, "src", "context-long.ts"),
        `export const ctx = "${longPayload}"\nexport const val = 2\n`,
      )
      writeFileSync(join(repo, "src", "add-long.ts"), `export const added = "${longPayload}"\n`)
      const postAdd = runSnapshot({ workspace: repo, designDir, milestone: "m2", phase: "post" })
      const addPatch = runBuildPatch({
        workspace: repo,
        designDir,
        milestone: "m2-r1",
        pre: pre.tree,
        post: postAdd.tree,
      })
      expect(addPatch.overlongAddedOrContext).toEqual(["src/add-long.ts", "src/context-long.ts"])
      expect(addPatch.overlongDeletedOnly).toEqual(["src/delete-long.ts"])
      expect(addPatch.longLineFiles).toEqual([
        "src/add-long.ts",
        "src/context-long.ts",
        "src/delete-long.ts",
      ])
      expect(addPatch.endStateMaxLineLength).toBeGreaterThan(2000)
      expect(addPatch.endStateOverlongFiles).toEqual(["src/add-long.ts", "src/context-long.ts"])
      expect(readFileSync(addPatch.patchPath, "utf8").trimEnd().endsWith("=== EOF .review-m2-r1.patch ===")).toBe(true)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })

  it("enforces Git check-sync-gate pre-write and post-write checks", () => {
    const repo = makeTempDir("ms-sync-git-")
    const designDir = makeTempDir("ms-sync-design-")
    try {
      seedGitRepo(repo)
      // Add an untracked file and a symlink.
      writeFileSync(join(repo, "src", "untracked.ts"), "export const u = 1\n")
      symlinkSync("app.ts", join(repo, "src", "link.ts"))
      runGit(repo, ["add", "src/link.ts"])
      runGit(repo, ["commit", "-q", "-m", "track symlink"])

      const taskStart = runSnapshot({
        workspace: repo,
        designDir,
        milestone: "task-start",
        phase: "pre",
      })
      const pre = runSnapshot({ workspace: repo, designDir, milestone: "m1", phase: "pre" })

      // Valid clean tracked regular file passes pre-write gate.
      const ok = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/helper.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
      })
      expect(ok.allowed).toBe(true)
      expect(ok.gitChecks?.tracked).toBe(true)
      expect(ok.gitChecks?.preTaskClean).toBe(true)
      expect(ok.gitChecks?.regularMode).toBe(true)
      expect(ok.gitChecks?.unmodifiedAtValidation).toBe(true)

      // Pre-task dirty file rejected.
      const dirty = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/dirty.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
      })
      expect(dirty.allowed).toBe(false)
      expect(dirty.gitChecks?.preTaskClean).toBe(false)

      // Untracked file rejected.
      const untracked = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/untracked.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
      })
      expect(untracked.allowed).toBe(false)
      expect(untracked.gitChecks?.tracked).toBe(false)

      // Symlink rejected.
      const link = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/link.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
      })
      expect(link.allowed).toBe(false)
      expect(link.gitChecks?.regularMode).toBe(false)

      // Already modified before validation rejected.
      writeFileSync(join(repo, "src", "helper.ts"), "export const helper = 2\n")
      const alreadyModified = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/helper.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
      })
      expect(alreadyModified.allowed).toBe(false)
      expect(alreadyModified.gitChecks?.unmodifiedAtValidation).toBe(false)

      // Post-write check passes when status=M and mode unchanged.
      const postOk = runSnapshot({ workspace: repo, designDir, milestone: "m1", phase: "post" })
      const postValid = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/helper.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
        postTree: postOk.tree,
      })
      expect(postValid.allowed).toBe(true)
      expect(postValid.gitChecks?.postWriteStatus).toBe("M")
      expect(postValid.gitChecks?.postWriteModeUnchanged).toBe(true)

      // Post-write check fails when mode changes (100644 -> 100755).
      chmodSync(join(repo, "src", "helper.ts"), 0o755)
      const postModeChanged = runSnapshot({
        workspace: repo,
        designDir,
        milestone: "m1",
        phase: "post",
      })
      const postInvalid = runCheckSyncGate({
        workspace: repo,
        designDir,
        milestone: "m1",
        path: "src/helper.ts",
        taskPreTree: taskStart.tree,
        preTree: pre.tree,
        postTree: postModeChanged.tree,
      })
      expect(postInvalid.allowed).toBe(false)
      expect(postInvalid.gitChecks?.postWriteModeUnchanged).toBe(false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })
})

describe("bin/janus-milestone — Pure-Node Non-Git engine (AC3, QS2, QS4)", () => {
  it("contains zero shell-outs to tar, shasum, or diff in non-git.ts", () => {
    const src = readFileSync(join(import.meta.dir, "non-git.ts"), "utf8")
    expect(src).not.toContain("child_process")
    expect(src).not.toContain("Bun.spawn")
    expect(src).not.toContain("execSync")
    expect(src).not.toContain("spawnSync")
  })

  it("supports pure-TS PAX tar round-trips for paths > 100 bytes, non-ASCII UTF-8 paths, and binary payloads", () => {
    const longPath = `packages/${"very-long-segment-".repeat(6)}file.bin`
    const utf8Path = "文档/里程碑/测试-文件.txt"
    expect(longPath.length).toBeGreaterThan(100)
    const payload = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff])
    const utf8Payload = Buffer.from("中文内容\n", "utf8")
    const archive = encodeTar([
      { path: longPath, type: "file", mode: 0o644, mtime: 1700000000, data: payload },
      { path: utf8Path, type: "file", mode: 0o644, mtime: 1700000000, data: utf8Payload },
    ])
    const decoded = decodeTar(archive)
    expect(decoded).toHaveLength(2)
    expect(decoded[0]?.path).toBe(longPath)
    expect(decoded[0]?.data.equals(payload)).toBe(true)
    expect(decoded[1]?.path).toBe(utf8Path)
    expect(decoded[1]?.data.equals(utf8Payload)).toBe(true)
  })

  it("QS4 behavioral twin (a) & (b): ignores dist/target builds, detects vendor/bin edits, and honors --include / --no-default-excludes", () => {
    const ws = makeTempDir("ms-nongit-ws-")
    const designDir = makeTempDir("ms-nongit-design-")
    try {
      mkdirSync(join(ws, "src"), { recursive: true })
      mkdirSync(join(ws, "vendor"), { recursive: true })
      mkdirSync(join(ws, "bin"), { recursive: true })
      mkdirSync(join(ws, "out"), { recursive: true })
      mkdirSync(join(ws, "build"), { recursive: true })
      writeFileSync(join(ws, "src", "main.rs"), "fn main() {}\n")
      writeFileSync(join(ws, "vendor", "lib.go"), "package vendor\n")
      writeFileSync(join(ws, "bin", "tool.sh"), "#!/bin/sh\necho v1\n")
      writeFileSync(join(ws, "out", "keep.txt"), "v1\n")
      writeFileSync(join(ws, "build", "script.sh"), "echo build\n")

      const pre = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "pre" })
      expect(pre.vcs).toBe("none")
      expect(pre.tree).toMatch(/^sha256:[0-9a-f]{64}$/)

      // Twin (a): build artifacts under dist/, target/, cmake-build-debug/ produce ZERO violations.
      mkdirSync(join(ws, "dist"), { recursive: true })
      mkdirSync(join(ws, "target", "debug"), { recursive: true })
      mkdirSync(join(ws, "cmake-build-debug"), { recursive: true })
      writeFileSync(join(ws, "dist", "bundle.js"), "console.log(1)\n")
      writeFileSync(join(ws, "target", "debug", "app"), "binary-ish")
      writeFileSync(join(ws, "cmake-build-debug", "CMakeCache.txt"), "cache")
      writeFileSync(join(ws, "src", "main.rs"), "fn main() { println!(\"hi\"); }\n")

      const postA = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "post" })
      const recA = runReconcile({
        workspace: ws,
        designDir,
        milestone: "m1",
        confirmed: ["src/main.rs"],
      })
      expect(recA.clean).toBe(true)
      expect(recA.violations).toEqual([])
      expect(postA.tree).not.toBe(pre.tree)

      // Twin (b): out-of-scope edits in checked-in vendor/ and bin/ are 100% detected!
      writeFileSync(join(ws, "vendor", "lib.go"), "package vendor // modified\n")
      writeFileSync(join(ws, "bin", "tool.sh"), "#!/bin/sh\necho hacked\n")
      runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "post" })
      const recB = runReconcile({
        workspace: ws,
        designDir,
        milestone: "m1",
        confirmed: ["src/main.rs"],
      })
      expect(recB.clean).toBe(false)
      expect(recB.outOfScope).toEqual(["bin/tool.sh", "vendor/lib.go"])

      // Restore twin (b) violations; dist/ and target/ must remain untouched.
      const restored = runReconcile({
        workspace: ws,
        designDir,
        milestone: "m1",
        confirmed: ["src/main.rs"],
        mode: "restore",
      })
      expect(restored.restored).toBe(true)
      expect(existsSync(restored.currentTarPath!)).toBe(true)
      expect(restored.restoreIncantation).toContain("tar -xf")
      expect(readFileSync(join(ws, "vendor", "lib.go"), "utf8")).toBe("package vendor\n")
      expect(readFileSync(join(ws, "bin", "tool.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n")
      expect(readFileSync(join(ws, "dist", "bundle.js"), "utf8")).toBe("console.log(1)\n")
      expect(readFileSync(join(ws, "target", "debug", "app"), "utf8")).toBe("binary-ish")

      // --include overrides default excludes deterministically.
      const preInc = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "m2",
        phase: "pre",
        include: ["dist/bundle.js"],
      })
      writeFileSync(join(ws, "dist", "bundle.js"), "console.log(2)\n")
      const postInc = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "m2",
        phase: "post",
        include: ["dist/bundle.js"],
      })
      expect(postInc.tree).not.toBe(preInc.tree)
      const recInc = runReconcile({
        workspace: ws,
        designDir,
        milestone: "m2",
        confirmed: ["src/main.rs"],
      })
      expect(recInc.outOfScope).toEqual(["dist/bundle.js"])

      // --no-default-excludes includes dist/ and target/ unless explicitly --excluded.
      const preNoDef = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "m3",
        phase: "pre",
        noDefaultExcludes: true,
        exclude: ["cmake-build-*"],
      })
      writeFileSync(join(ws, "target", "debug", "app"), "binary-v2")
      writeFileSync(join(ws, "cmake-build-debug", "CMakeCache.txt"), "cache-v2")
      const postNoDef = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "m3",
        phase: "post",
        noDefaultExcludes: true,
        exclude: ["cmake-build-*"],
      })
      expect(postNoDef.tree).not.toBe(preNoDef.tree)
      const recNoDef = runReconcile({
        workspace: ws,
        designDir,
        milestone: "m3",
        confirmed: [],
      })
      expect(recNoDef.outOfScope).toEqual(["target/debug/app"])
      // No baseline or patch artifact was ever created inside workspace.
      expect(existsSync(join(ws, ".baseline-m1"))).toBe(false)
      expect(existsSync(join(ws, ".sync-rollback"))).toBe(false)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })

  it("handles Non-Git guard changed/added/deleted, Stage-2 final & repair patches, .sync-rollback retention, and cold-entry options", () => {
    const ws = makeTempDir("ms-nongit-s2-")
    const designDir = makeTempDir("ms-nongit-s2-design-")
    try {
      mkdirSync(join(ws, "src"), { recursive: true })
      writeFileSync(join(ws, "AGENTS.md"), "# Agents\noriginal\n")
      writeFileSync(join(ws, "src", "app.py"), "x = 1\n")
      writeFileSync(join(ws, "src", "doc.md"), "doc v1\n")
      writeFileSync(join(designDir, "design.md"), "# Design\n")
      writeFileSync(join(designDir, "plan.md"), "# Plan\n")

      const taskStart = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "task-start",
        phase: "pre",
      })
      const m1Pre = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "pre" })

      // Non-Git sync-gate accepts clean existing file and rejects after modification.
      expect(
        runCheckSyncGate({
          workspace: ws,
          designDir,
          milestone: "m1",
          path: "src/doc.md",
        }).allowed,
      ).toBe(true)

      // Guard violations: delete AGENTS.md, add CLAUDE.md.
      rmSync(join(ws, "AGENTS.md"))
      writeFileSync(join(ws, "CLAUDE.md"), "# rogue claude\n")
      writeFileSync(join(ws, "src", "app.py"), "x = 2\n")
      writeFileSync(join(ws, "src", "doc.md"), "doc v2\n")
      runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "post" })

      const recGuard = runReconcile({
        workspace: ws,
        designDir,
        milestone: "m1",
        confirmed: ["src/app.py"],
        syncs: ["src/doc.md"],
        mode: "restore",
        extractSyncRollback: ["src/doc.md"],
      })
      expect(recGuard.guardViolations).toEqual(["AGENTS.md", "CLAUDE.md"])
      expect(recGuard.outOfScope).toEqual([])
      expect(recGuard.extractedRollback).toEqual(["src/doc.md"])
      expect(readFileSync(join(ws, "AGENTS.md"), "utf8")).toBe("# Agents\noriginal\n")
      expect(existsSync(join(ws, "CLAUDE.md"))).toBe(false)
      expect(readFileSync(join(designDir, ".sync-rollback", "src", "doc.md"), "utf8")).toBe(
        "doc v1\n",
      )

      // Re-snapshot clean post after guard restore and build m1 patch.
      const m1Post = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "post" })
      const m1Patch = runBuildPatch({
        workspace: ws,
        designDir,
        milestone: "m1",
        pre: m1Pre.tree,
        post: m1Post.tree,
      })
      expect(m1Patch.header).toContain("vcs=none")
      expect(m1Patch.header).toContain("exclusions=[")
      expect(readFileSync(m1Patch.patchPath, "utf8").trimEnd().endsWith("=== EOF .review-m1.patch ===")).toBe(true)

      // Stage 2 round 0 snapshot + final patch from task-start.
      const s2r0 = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "stage2-r0",
        phase: "post",
      })
      const finalPatch = runBuildPatch({
        workspace: ws,
        designDir,
        milestone: "final",
        pre: taskStart.tree,
        post: s2r0.tree,
      })
      const finalText = readFileSync(finalPatch.patchPath, "utf8")
      expect(finalText).toContain("-x = 1")
      expect(finalText).toContain("+x = 2")
      expect(finalText.trimEnd().endsWith("=== EOF .review-final.patch ===")).toBe(true)

      // Milestone cleanup deletes .baseline-m1 and .review-m1.patch, retains task-start and stage2-r0.
      const msClean = runCleanup({ designDir, scope: "milestone", milestone: "m1" })
      expect(existsSync(join(designDir, ".baseline-m1"))).toBe(false)
      expect(existsSync(join(designDir, ".review-m1.patch"))).toBe(false)
      expect(existsSync(join(designDir, ".baseline-task-start"))).toBe(true)
      expect(existsSync(join(designDir, ".baseline-stage2-r0"))).toBe(true)
      expect(msClean.retained.some((p) => p.endsWith(".baseline-task-start"))).toBe(true)

      // Stage 2 repair round 1: incremental patch from stage2-r0 to stage2-r1.
      writeFileSync(join(ws, "src", "app.py"), "x = 3\n")
      const s2r1 = runSnapshot({
        workspace: ws,
        designDir,
        milestone: "stage2-r1",
        phase: "post",
      })
      const repairPatch = runBuildPatch({
        workspace: ws,
        designDir,
        milestone: "final-r1",
        pre: s2r0.tree,
        post: s2r1.tree,
      })
      const repairText = readFileSync(repairPatch.patchPath, "utf8")
      expect(repairText).toContain("-x = 2")
      expect(repairText).toContain("+x = 3")
      expect(repairText).not.toContain("-x = 1")
      expect(repairText.trimEnd().endsWith("=== EOF .review-final-r1.patch ===")).toBe(true)
      // Regression 1: Stage-2 repair patch sourced from post.tar preserves active exclusions in header.
      expect(repairPatch.exclusions).toContain("node_modules")
      expect(repairPatch.exclusions).toContain("dist")
      expect(repairPatch.header).toContain("node_modules")
      expect(repairPatch.header).toContain("dist")

      // Regression 1b: explicit --exclude/--include on build-patch preserves active default exclusions too.
      const filteredRepair = runBuildPatch({
        workspace: ws,
        designDir,
        milestone: "final-r2",
        pre: s2r0.tree,
        post: s2r1.tree,
        exclude: ["generated/**"],
        include: ["dist/keep.js"],
      })
      expect(filteredRepair.exclusions).toContain("node_modules")
      expect(filteredRepair.exclusions).toContain("generated/**")
      expect(filteredRepair.header).toContain("node_modules")
      expect(filteredRepair.header).toContain("generated/**")

      // Cold-entry verify-clean mismatch in Non-Git offers ONLY keep-going or abort.
      const coldMismatch = runVerifyClean({
        workspace: ws,
        designDir,
        expectedTree: s2r0.tree,
      })
      expect(coldMismatch.clean).toBe(false)
      expect(coldMismatch.options).toEqual(["keep-going", "abort"])
      expect(coldMismatch.restoreIncantation).toBeUndefined()

      // Landing cleanup deletes baselines, patches, and plan.md; retains design.md & .sync-rollback/.
      const landing = runCleanup({ designDir, scope: "landing", workspace: ws })
      expect(existsSync(join(designDir, ".baseline-task-start"))).toBe(false)
      expect(existsSync(join(designDir, ".baseline-stage2-r0"))).toBe(false)
      expect(existsSync(join(designDir, ".baseline-stage2-r1"))).toBe(false)
      expect(existsSync(join(designDir, ".review-final.patch"))).toBe(false)
      expect(existsSync(join(designDir, "plan.md"))).toBe(false)
      expect(existsSync(join(designDir, "design.md"))).toBe(true)
      expect(existsSync(join(designDir, ".sync-rollback", "src", "doc.md"))).toBe(true)
      expect(landing.rollbackFiles).toEqual(["src/doc.md"])
      expect(landing.restoreCommands[0]).toContain("cp ")
      expect(landing.cleanupCommand).toContain("rm -rf ")
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })
})

describe("bin/janus-milestone — Polyglot red-line SSOT & redline-list (AC4, QS4)", () => {
  it("rejects all polyglot red-line categories and out-of-workspace escapes while allowing ordinary source", async () => {
    const agentCursorPath = [".cursor", "hooks.json"].join("/")
    const agentOpencodePath = [".opencode", "plugins.json"].join("/")
    const mustReject = [
      "AGENTS.md",
      "CLAUDE.md",
      "nested/AGENTS.md",
      agentCursorPath,
      agentOpencodePath,
      ".claude/settings.json",
      ".vscode/settings.json",
      ".git/config",
      ".env",
      ".env.production",
      "secrets/db.txt",
      "config/aws-credentials.json",
      "keys/server.pem",
      "certs/private.key",
      "package.json",
      "bun.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "pyproject.toml",
      "requirements.txt",
      "requirements-dev.txt",
      "poetry.lock",
      "uv.lock",
      "Cargo.toml",
      "Cargo.lock",
      "go.mod",
      "go.sum",
      "pom.xml",
      "build.gradle.kts",
      "settings.gradle",
      "CMakeLists.txt",
      "cmake/FindFoo.cmake",
      "meson.build",
      "conanfile.py",
      "vcpkg.json",
      "Makefile",
      "BUILD",
      "BUILD.bazel",
      "WORKSPACE.bazel",
      "src/App.csproj",
      "MyApp.sln",
      "Directory.Build.props",
      "bunfig.toml",
      "tsconfig.json",
      "vitest.config.ts",
      "jest.config.js",
      "eslint.config.mjs",
      "biome.json",
      ".husky/pre-commit",
      ".github/workflows/ci.yml",
      "script/install-local.ts",
      "script/uninstall-local.ts",
      "install-deps.sh",
      "deploy-prod.sh",
      "../escape.ts",
      "/etc/passwd",
    ]
    for (const candidate of mustReject) {
      expect(matchRedline(candidate).matched, `expected red-line match for ${candidate}`).toBe(true)
    }

    const mustAllow = [
      "src/main.cpp",
      "src/lib.rs",
      "pkg/server.go",
      "src/app.py",
      "src/Program.cs",
      "src/build.ts",
      "src/workspace.ts",
      "docs/guide.md",
    ]
    for (const candidate of mustAllow) {
      expect(matchRedline(candidate).matched, `expected clean path for ${candidate}`).toBe(false)
    }

    // Verify CLI redline-list matches SSOT verbatim and check-sync-gate rejects red-line paths.
    const listRes = await execCli(["redline-list"])
    expect(listRes.code).toBe(0)
    expect(listRes.stdout).toBe(formatRedlineList())
    expect(listRes.stdout).toContain("CMakeLists.txt")
    expect(listRes.stdout).toContain("Cargo.lock")
    expect(listRes.stdout).toContain("go.sum")
    expect(listRes.stdout).toContain("BUILD.bazel")
    expect(listRes.stdout).toContain("*.csproj")
    expect(listRes.stdout).toContain([".cursor", "**"].join("/"))

    const ws = makeTempDir("ms-redline-ws-")
    const designDir = makeTempDir("ms-redline-design-")
    try {
      writeFileSync(join(ws, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.20)\n")
      const gateCli = await execCli([
        "check-sync-gate",
        "--workspace",
        ws,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--path",
        "CMakeLists.txt",
      ])
      expect(gateCli.code).toBe(1)
      expect(JSON.parse(gateCli.stdout).redlineHit).toBe(true)

      const escapeCli = await execCli([
        "check-sync-gate",
        "--workspace",
        ws,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--path",
        "../outside.txt",
      ])
      expect(escapeCli.code).toBe(1)
      expect(JSON.parse(escapeCli.stdout).redlineCategory).toBe("out-of-workspace")
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })
})

describe("bin/janus-milestone — plan-header & checkpoint-eval (AC5, C3)", () => {
  it("supports schema_version: 1 init/update/validate and legacy Markdown tolerant read + atomic upgrade", async () => {
    const dir = makeTempDir("ms-plan-")
    try {
      const planPath = join(dir, "plan.md")
      initPlanFile({
        planPath,
        header: {
          schema_version: 1,
          checkpoint: "running",
          regime: "R1",
          task_pre_tree: "abc123",
          follow_on_sync: "enabled",
          milestones: [
            { id: "M1", status: "pending" },
            { id: "M2", status: "pending" },
          ],
        },
        body: "# Plan Body\n\nHuman notes here.\n",
      })

      updatePlanFile(planPath, {
        checkpoint: "continue",
        milestone: {
          id: "M1",
          status: "done",
          pre_tree: "aaa",
          post_tree: "bbb",
          jobs: ["job-1", "job-2"],
          verdict: "pass",
          escalated_models: ["job-2=provider/model"],
          debt: ["cross-file cleanup"],
          auto_approved_syncs: ["docs/x.md (stale ref)"],
        },
      })

      const validated = validatePlanFile(planPath)
      expect(validated.format).toBe("v1")
      expect(validated.header.checkpoint).toBe("continue")
      expect(validated.header.milestones[0]?.status).toBe("done")
      expect(validated.header.milestones[0]?.debt).toEqual(["cross-file cleanup"])
      expect(validated.body).toContain("Human notes here.")

      // Legacy Markdown plan.md: tolerant read + atomic upgrade preserving body.
      const legacyPath = join(dir, "legacy-plan.md")
      const legacyBody = [
        "# Legacy Plan",
        "",
        "- checkpoint: continue",
        "- regime: R2",
        "- task_pre_tree: sha256:1111111111111111111111111111111111111111111111111111111111111111",
        "- Follow-on sync: enabled",
        "",
        "## Ledger",
        "[x] M1 (pre_tree: pre1, post_tree: post1, jobs: [j1], verdict: pass, debt: [minor debt])",
        "[ ] M2",
        "stage2: { round: 0, reviewed_tree: post1, verdict: revise, drift: false, auto_approved_syncs: [] }",
        "",
      ].join("\n")
      writeFileSync(legacyPath, legacyBody, "utf8")

      const legacyRead = validatePlanFile(legacyPath)
      expect(legacyRead.format).toBe("legacy")
      expect(legacyRead.header.checkpoint).toBe("continue")
      expect(legacyRead.header.regime).toBe("R2")
      expect(legacyRead.header.follow_on_sync).toBe("enabled")
      expect(legacyRead.header.milestones).toHaveLength(2)
      expect(legacyRead.header.milestones[0]?.status).toBe("done")
      expect(legacyRead.header.milestones[1]?.status).toBe("pending")
      expect(legacyRead.header.stage2?.verdict).toBe("revise")

      const upgraded = upgradePlanFile(legacyPath)
      expect(upgraded.upgraded).toBe(true)
      const afterUpgrade = parsePlanDocument(readFileSync(legacyPath, "utf8"))
      expect(afterUpgrade.format).toBe("v1")
      expect(afterUpgrade.header.schema_version).toBe(1)
      expect(afterUpgrade.body).toBe(legacyBody)

      // Upgrading again is a no-op.
      expect(upgradePlanFile(legacyPath).upgraded).toBe(false)

      // CLI plan-header validate + update.
      const cliValidate = await execCli(["plan-header", "validate", "--plan", legacyPath])
      expect(cliValidate.code).toBe(0)
      expect(JSON.parse(cliValidate.stdout).format).toBe("v1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("evaluates all 4 relay conditions and the one-time (0, 0) initial hard-ceiling carve-out", async () => {
    const dir = makeTempDir("ms-cp-eval-")
    try {
      const planPath = join(dir, "plan.md")
      initPlanFile({
        planPath,
        header: {
          schema_version: 1,
          checkpoint: "continue",
          regime: "R1",
          follow_on_sync: "enabled",
          milestones: [
            { id: "M1", status: "pending" },
            { id: "M2", status: "pending" },
          ],
        },
      })

      // 1. Initial-dispatch (0, 0) carve-out admitted once.
      const initialZero = await execCli([
        "checkpoint-eval",
        "--plan",
        planPath,
        "--prev-completed",
        "0",
        "--prev-stage2",
        "0",
      ])
      expect(initialZero.code).toBe(0)
      const initialJson = JSON.parse(initialZero.stdout)
      expect(initialJson.shouldRelay).toBe(true)
      expect(initialJson.usedInitialZeroCarveOut).toBe(true)

      // 2. Second (0, 0) on an already-resumed session is BLOCKED.
      const secondZero = await execCli([
        "checkpoint-eval",
        "--plan",
        planPath,
        "--prev-completed",
        "0",
        "--prev-stage2",
        "0",
        "--resumed",
      ])
      expect(secondZero.code).toBe(0)
      const secondJson = JSON.parse(secondZero.stdout)
      expect(secondJson.shouldRelay).toBe(false)
      expect(secondJson.conditions.progressAdvanced).toBe(false)

      // 3. Normal progress (1, 0) > (0, 0) passes.
      updatePlanFile(planPath, {
        checkpoint: "continue",
        milestone: { id: "M1", status: "done", verdict: "pass" },
      })
      const adv = evaluateCheckpoint(validatePlanFile(planPath).header, {
        prevCompleted: 0,
        prevStage2: 0,
        resumed: true,
      })
      expect(adv.shouldRelay).toBe(true)
      expect(adv.usedInitialZeroCarveOut).toBe(false)
      expect(adv.resumeToken).toBe("resuming after ledger=(completed_milestones: 1, stage2_round: 0)")

      // 4. Stalled progress (1, 0) vs (1, 0) is rejected.
      const stalled = evaluateCheckpoint(validatePlanFile(planPath).header, {
        prevCompleted: 1,
        prevStage2: 0,
      })
      expect(stalled.shouldRelay).toBe(false)
      expect(stalled.conditions.progressAdvanced).toBe(false)

      // 5. Blocked checkpoint (e.g. second hard-ceiling or circuit breaker) is rejected.
      updatePlanFile(planPath, {
        checkpoint: "blocked",
        checkpoint_reason: "hard ceiling before M_1 on a resumed session",
      })
      const blocked = evaluateCheckpoint(validatePlanFile(planPath).header, {
        prevCompleted: 0,
        prevStage2: 0,
      })
      expect(blocked.shouldRelay).toBe(false)
      expect(blocked.conditions.checkpointIsContinue).toBe(false)
      expect(blocked.conditions.noStopOrBlock).toBe(false)

      // 6. All milestones done + stage2 pass -> no remaining work -> rejected.
      updatePlanFile(planPath, {
        checkpoint: "continue",
        checkpoint_reason: null,
        milestone: { id: "M2", status: "done", verdict: "pass" },
        stage2: {
          round: 1,
          reviewed_tree: "deadbeef",
          verdict: "pass",
          drift: false,
          auto_approved_syncs: [],
        },
      })
      const finished = evaluateCheckpoint(validatePlanFile(planPath).header, {
        prevCompleted: 1,
        prevStage2: 0,
      })
      expect(finished.shouldRelay).toBe(false)
      expect(finished.conditions.hasRemainingWork).toBe(false)

      // 7. Stop signal vetoes relay even when checkpoint=continue.
      updatePlanFile(planPath, {
        stage2: {
          round: 1,
          reviewed_tree: "deadbeef",
          verdict: "revise",
          drift: false,
          auto_approved_syncs: [],
        },
      })
      const stopped = evaluateCheckpoint(validatePlanFile(planPath).header, {
        prevCompleted: 2,
        prevStage2: 0,
        stopSignal: true,
      })
      expect(stopped.shouldRelay).toBe(false)
      expect(stopped.conditions.noStopOrBlock).toBe(false)

      // 8. Usage error returns exit 2.
      expect((await execCli(["unknown-cmd"])).code).toBe(2)
      expect((await execCli(["snapshot", "--workspace", dir])).code).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("exercises CLI plan-header init/update/upgrade, Git build-patch --exclude, and cleanup retention end-to-end", async () => {
    const repo = makeTempDir("ms-e2e-repo-")
    const designDir = makeTempDir("ms-e2e-design-")
    try {
      seedGitRepo(repo)
      writeFileSync(join(designDir, "design.md"), "# Accepted Design\n")
      const planPath = join(designDir, "plan.md")

      const initRes = await execCli([
        "plan-header",
        "init",
        "--plan",
        planPath,
        "--regime",
        "R1",
        "--checkpoint",
        "running",
        "--follow-on-sync",
        "enabled",
        "--milestone",
        "M1",
        "--milestone",
        "M2",
      ])
      expect(initRes.code).toBe(0)

      const taskSnap = await execCli([
        "snapshot",
        "--workspace",
        repo,
        "--design-dir",
        designDir,
        "--milestone",
        "task-start",
        "--phase",
        "pre",
      ])
      expect(taskSnap.code).toBe(0)
      const taskPreTree = JSON.parse(taskSnap.stdout).tree as string

      const preSnap = await execCli([
        "snapshot",
        "--workspace",
        repo,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--phase",
        "pre",
      ])
      const preTree = JSON.parse(preSnap.stdout).tree as string

      writeFileSync(join(repo, "src", "app.ts"), "export const app = 10\n")
      writeFileSync(join(repo, "src", "helper.ts"), "export const helper = 10\n")
      mkdirSync(join(repo, "generated"), { recursive: true })
      writeFileSync(join(repo, "generated", "out.txt"), "generated content\n")

      const postSnap = await execCli([
        "snapshot",
        "--workspace",
        repo,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--phase",
        "post",
      ])
      const postTree = JSON.parse(postSnap.stdout).tree as string

      // Extract sync rollback in Git mode for src/helper.ts.
      const recRes = await execCli([
        "reconcile",
        "--workspace",
        repo,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--confirmed",
        "src/app.ts",
        "--confirmed",
        "generated/out.txt",
        "--syncs",
        "src/helper.ts",
        "--extract-sync-rollback",
        "src/helper.ts",
      ])
      expect(recRes.code).toBe(0)
      expect(readFileSync(join(designDir, ".sync-rollback", "src", "helper.ts"), "utf8")).toBe(
        "export const helper = 1\n",
      )

      // build-patch with --exclude omits generated/out.txt from BOTH stat and diff body.
      const patchRes = await execCli([
        "build-patch",
        "--workspace",
        repo,
        "--design-dir",
        designDir,
        "--milestone",
        "m1",
        "--pre",
        preTree,
        "--post",
        postTree,
        "--exclude",
        "generated/out.txt",
      ])
      expect(patchRes.code).toBe(0)
      const patchText = readFileSync(JSON.parse(patchRes.stdout).patchPath as string, "utf8")
      expect(patchText).toContain("src/app.ts")
      expect(patchText).not.toContain("generated/out.txt")

      // Update plan header via CLI.
      const updRes = await execCli([
        "plan-header",
        "update",
        "--plan",
        planPath,
        "--task-pre-tree",
        taskPreTree,
        "--checkpoint",
        "continue",
        "--milestone-id",
        "M1",
        "--status",
        "done",
        "--pre-tree",
        preTree,
        "--post-tree",
        postTree,
        "--verdict",
        "pass",
        "--job",
        "job-a",
        "--auto-approved-sync",
        "src/helper.ts (causal update)",
      ])
      expect(updRes.code).toBe(0)
      const parsed = validatePlanFile(planPath)
      expect(parsed.header.task_pre_tree).toBe(taskPreTree)
      expect(parsed.header.milestones[0]?.auto_approved_syncs).toEqual([
        "src/helper.ts (causal update)",
      ])

      // Milestone cleanup keeps task-start and .sync-rollback, removes .baseline-m1 & .review-m1.patch.
      const msCleanCli = await execCli([
        "cleanup",
        "--design-dir",
        designDir,
        "--scope",
        "milestone",
        "--milestone",
        "m1",
      ])
      expect(msCleanCli.code).toBe(0)
      expect(existsSync(join(designDir, ".baseline-m1"))).toBe(false)
      expect(existsSync(join(designDir, ".review-m1.patch"))).toBe(false)
      expect(existsSync(join(designDir, ".baseline-task-start"))).toBe(true)

      // Landing cleanup deletes task-start & plan.md, retains design.md & .sync-rollback/.
      const landCli = await execCli([
        "cleanup",
        "--design-dir",
        designDir,
        "--scope",
        "landing",
        "--workspace",
        repo,
      ])
      expect(landCli.code).toBe(0)
      const landJson = JSON.parse(landCli.stdout)
      expect(existsSync(join(designDir, ".baseline-task-start"))).toBe(false)
      expect(existsSync(join(designDir, "plan.md"))).toBe(false)
      expect(existsSync(join(designDir, "design.md"))).toBe(true)
      expect(existsSync(join(designDir, ".sync-rollback", "src", "helper.ts"))).toBe(true)
      expect(landJson.rollbackFiles).toEqual(["src/helper.ts"])
      expect(landJson.restoreCommands[0]).toContain("cp ")
      expect(landJson.cleanupCommand).toContain("rm -rf ")
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })

  it("enforces Non-Git runCheckSyncGate rejections and post-write verification", () => {
    const ws = makeTempDir("ms-nongit-gate-ws-")
    const designDir = makeTempDir("ms-nongit-gate-design-")
    try {
      mkdirSync(join(ws, "src"), { recursive: true })
      writeFileSync(join(ws, "src", "existing.py"), "v = 1\n")
      symlinkSync("existing.py", join(ws, "src", "sym.py"))

      runSnapshot({ workspace: ws, designDir, milestone: "task-start", phase: "pre" })

      // File added AFTER task-start exists in m1 pre, but not task-start.
      writeFileSync(join(ws, "src", "added-later.py"), "late = 1\n")
      const m1Pre = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "pre" })

      // 1. Absent-at-task-start rejected.
      const absentStart = runCheckSyncGate({
        workspace: ws,
        designDir,
        milestone: "m1",
        path: "src/added-later.py",
      })
      expect(absentStart.allowed).toBe(false)
      expect(absentStart.nonGitChecks?.existedAtTaskStart).toBe(false)

      // 2. Symlink rejected.
      const symRes = runCheckSyncGate({
        workspace: ws,
        designDir,
        milestone: "m1",
        path: "src/sym.py",
      })
      expect(symRes.allowed).toBe(false)
      expect(symRes.nonGitChecks?.regularFile).toBe(false)

      // 3. Already-modified before validation rejected.
      writeFileSync(join(ws, "src", "existing.py"), "v = 2\n")
      const alreadyMod = runCheckSyncGate({
        workspace: ws,
        designDir,
        milestone: "m1",
        path: "src/existing.py",
      })
      expect(alreadyMod.allowed).toBe(false)
      expect(alreadyMod.nonGitChecks?.unmodifiedAtValidation).toBe(false)

      // 4. Post-write verification with postTree passes when modified in-place, fails when unmodified.
      const m1Post = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "post" })
      const postOk = runCheckSyncGate({
        workspace: ws,
        designDir,
        milestone: "m1",
        path: "src/existing.py",
        preTree: m1Pre.tree,
        postTree: m1Post.tree,
      })
      expect(postOk.allowed).toBe(true)
      expect(postOk.nonGitChecks?.postWriteModified).toBe(true)

      const postUnchanged = runCheckSyncGate({
        workspace: ws,
        designDir,
        milestone: "m1",
        path: "src/existing.py",
        preTree: m1Pre.tree,
        postTree: m1Pre.tree,
      })
      expect(postUnchanged.allowed).toBe(false)
      expect(postUnchanged.nonGitChecks?.postWriteModified).toBe(false)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })

  it("removes newly added dangling symlinks and restores files over dangling symlinks without touching external targets", () => {
    const ws = makeTempDir("ms-dangling-ws-")
    const designDir = makeTempDir("ms-dangling-design-")
    const outsideDir = makeTempDir("ms-dangling-outside-")
    try {
      mkdirSync(join(ws, "src"), { recursive: true })
      writeFileSync(join(ws, "src", "target.txt"), "original content\n")
      const pre = runSnapshot({ workspace: ws, designDir, milestone: "m1", phase: "pre" })

      // 1. Add a brand-new dangling symlink in workspace.
      const danglingNew = join(ws, "src", "rogue-link.txt")
      const outsideNewTarget = join(outsideDir, "never-created.txt")
      symlinkSync(outsideNewTarget, danglingNew)

      // 2. Replace existing file with a dangling symlink pointing outside workspace.
      const outsideOverwriteTarget = join(outsideDir, "must-stay-absent.txt")
      rmSync(join(ws, "src", "target.txt"))
      symlinkSync(outsideOverwriteTarget, join(ws, "src", "target.txt"))

      const restored = restoreNonGitViolations({
        workspace: ws,
        preTarPath: pre.tarPath!,
        violationPaths: ["src/rogue-link.txt", "src/target.txt"],
      })
      expect(restored.removedFiles).toEqual(["src/rogue-link.txt"])
      expect(restored.restoredFiles).toEqual(["src/target.txt"])

      // Newly added dangling symlink must be completely removed (lstat throws ENOENT).
      expect(() => lstatSync(danglingNew)).toThrow()
      // Restored file must be a regular file with original content, NOT a symlink, and external target untouched.
      expect(lstatSync(join(ws, "src", "target.txt")).isSymbolicLink()).toBe(false)
      expect(readFileSync(join(ws, "src", "target.txt"), "utf8")).toBe("original content\n")
      expect(existsSync(outsideOverwriteTarget)).toBe(false)
      expect(existsSync(outsideNewTarget)).toBe(false)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it("selects the latest stage2 round in multi-round legacy plan.md and handles 0-indent YAML sequences & trailing garbage", () => {
    // Multi-round legacy plan.md: rounds 0, 1, 2 -> must select round 2.
    const multiRoundLegacy = [
      "# Multi-Round Legacy Plan",
      "- checkpoint: continue",
      "- regime: R1",
      "- Follow-on sync: enabled",
      "[x] M1 (pre_tree: a, post_tree: b, verdict: pass)",
      "stage2: { round: 0, reviewed_tree: t0, verdict: revise, drift: false, auto_approved_syncs: [] }",
      "stage2: { round: 1, reviewed_tree: t1, verdict: revise, drift: true, auto_approved_syncs: [a.ts] }",
      "stage2: { round: 2, reviewed_tree: t2, verdict: pass, drift: false, auto_approved_syncs: [b.ts] }",
    ].join("\n")
    const parsedLegacy = parsePlanDocument(multiRoundLegacy)
    expect(parsedLegacy.format).toBe("legacy")
    expect(parsedLegacy.header.stage2).toEqual({
      round: 2,
      reviewed_tree: "t2",
      verdict: "pass",
      drift: false,
      auto_approved_syncs: ["b.ts"],
    })

    // Valid 0-indent YAML sequence (`milestones:\n- id: M1`) + trailing `stage2:` parses cleanly.
    const zeroIndentYamlPlan = [
      "---",
      "schema_version: 1",
      "checkpoint: continue",
      "regime: R1",
      "follow_on_sync: enabled",
      "milestones:",
      "- id: M1",
      "  status: done",
      "  verdict: pass",
      "  jobs:",
      "  - job-1",
      "  - job-2",
      "- id: M2",
      "  status: pending",
      "stage2:",
      "  round: 1",
      "  reviewed_tree: deadbeef",
      "  verdict: revise",
      "  drift: false",
      "  auto_approved_syncs: []",
      "---",
      "",
      "# Body",
    ].join("\n")
    const parsedZeroIndent = parsePlanDocument(zeroIndentYamlPlan)
    expect(parsedZeroIndent.format).toBe("v1")
    expect(parsedZeroIndent.header.milestones).toHaveLength(2)
    expect(parsedZeroIndent.header.milestones[0]?.jobs).toEqual(["job-1", "job-2"])
    expect(parsedZeroIndent.header.milestones[1]?.id).toBe("M2")
    expect(parsedZeroIndent.header.stage2?.round).toBe(1)

    // Unconsumed trailing lines in parseSimpleYaml must throw.
    expect(() =>
      parseSimpleYaml("schema_version: 1\n- orphan-item\ncheckpoint: running\n"),
    ).toThrow(/unconsumed YAML line/i)
  })

  it("blocks intermediate symlinked directory escapes, dangling symlink escapes, and obfuscated red-line paths", () => {
    // Obfuscated paths in matchRedline / normalizeRelPath.
    expect(normalizeRelPath("script//install-local.ts")).toBe("script/install-local.ts")
    expect(normalizeRelPath("script/./install-local.ts")).toBe("script/install-local.ts")
    expect(normalizeRelPath("src/../script/install-local.ts")).toBe("script/install-local.ts")
    expect(matchRedline("script//install-local.ts").matched).toBe(true)
    expect(matchRedline("script/./install-local.ts").matched).toBe(true)
    expect(matchRedline("src/../script/install-local.ts").matched).toBe(true)

    const ws = makeTempDir("ms-sym-ws-")
    const outside = makeTempDir("ms-sym-outside-")
    try {
      writeFileSync(join(outside, "secret.txt"), "external\n")
      // 1. Intermediate symlinked directory pointing outside workspace.
      symlinkSync(outside, join(ws, "linked-dir"))
      const existingViaLinkedDir = resolveWorkspacePath(ws, "linked-dir/secret.txt")
      expect(existingViaLinkedDir.ok).toBe(false)

      const newViaLinkedDir = resolveWorkspacePath(ws, "linked-dir/new-file.txt")
      expect(newViaLinkedDir.ok).toBe(false)

      // 2. Dangling symlink pointing outside workspace.
      symlinkSync(join(outside, "does-not-exist.txt"), join(ws, "dangling-abs.txt"))
      expect(resolveWorkspacePath(ws, "dangling-abs.txt").ok).toBe(false)

      symlinkSync("../nonexistent-outside.txt", join(ws, "dangling-rel.txt"))
      expect(resolveWorkspacePath(ws, "dangling-rel.txt").ok).toBe(false)

      // 3. Dangling symlink pointing through an intermediate symlinked dir to outside.
      symlinkSync("linked-dir/missing.txt", join(ws, "dangling-indirect.txt"))
      expect(resolveWorkspacePath(ws, "dangling-indirect.txt").ok).toBe(false)

      // 4. Path beneath a dangling ancestor symlink pointing outside workspace fails closed.
      symlinkSync(join(outside, "missing-dir"), join(ws, "dangling-dir"))
      expect(resolveWorkspacePath(ws, "dangling-dir/file.txt").ok).toBe(false)
      expect(resolveWorkspacePath(ws, "dangling-dir/sub/file.txt").ok).toBe(false)

      // 5. Legitimate regular file inside workspace stays allowed.
      writeFileSync(join(ws, "ok.txt"), "safe\n")
      expect(resolveWorkspacePath(ws, "ok.txt").ok).toBe(true)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
