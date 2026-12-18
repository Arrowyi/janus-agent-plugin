/**
 * Mechanical coverage for the tech-lead tree-snapshot protocol.
 *
 * Relocated from the deleted `agent-registration.test.ts` (M2.1). These are
 * host-independent shell/git/tar scenarios, not V1 registration assertions, so
 * they live beside the adapter's integration-support surface and keep their
 * assertion-equivalent originals: temporary-index tree capture that never
 * touches the real `.git/index`, binary + mode-bit restoration, the
 * AGENTS.md/CLAUDE.md guard restore, the review-patch header/sentinel, and the
 * no-VCS tar snapshot fallback. The non-Git (vcs=none) branches of the same
 * protocol carry their own executable scenarios on a plain temp directory:
 * mode detection, tar + shasum snapshot pairs, the symmetric manifest diff,
 * the pollution restore, generated_exclusions, the Stage-2 final/repair
 * patches, the cold-entry mismatch options, and the tech-lead asset's
 * non-Git clause pins.
 */
import { describe, expect, it } from "bun:test"
import { execSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  resolveAsset,
  runBuildPatch,
  runCleanup,
  runReconcile,
  runSnapshot,
  runVerifyClean,
} from "@janus-agent/agent-runtime"

/** A symmetric diff between two non-Git shasum manifests. */
type ManifestDelta = { changed: string[]; added: string[]; deleted: string[] }

describe("tech-lead tree-snapshot protocol", () => {
  // Proves the tech-lead asset's snapshot recipe mechanically works: a
  // temporary-index tree capture that never touches the real .git/index, the
  // binary-diff restore incantation, the AGENTS.md/CLAUDE.md guard, the
  // review-patch header and sentinel, and the no-VCS tar fallback. The code-engineer
  // leaf never runs these commands — the tree snapshot, patch construction,
  // and restoration belong to the dispatching tech-lead.
  const ISOLATED_GIT_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  }

  function run(cwd: string, command: string): string {
    return execSync(command, {
      cwd,
      env: ISOLATED_GIT_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString()
  }

  function snapshotTree(cwd: string, indexFile: string): string {
    execSync("git read-tree HEAD", {
      cwd,
      env: { ...ISOLATED_GIT_ENV, GIT_INDEX_FILE: indexFile },
      stdio: ["ignore", "pipe", "pipe"],
    })
    execSync("git add -A", {
      cwd,
      env: { ...ISOLATED_GIT_ENV, GIT_INDEX_FILE: indexFile },
      stdio: ["ignore", "pipe", "pipe"],
    })
    return execSync("git write-tree", {
      cwd,
      env: { ...ISOLATED_GIT_ENV, GIT_INDEX_FILE: indexFile },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString().trim()
  }

  function walkFiles(root: string, dir: string = root): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? walkFiles(root, path) : [path]
    })
  }

  function seedRepo(repo: string, withUntracked: boolean): void {
    mkdirSync(join(repo, "src"))
    mkdirSync(join(repo, "bin"))
    writeFileSync(join(repo, ".gitignore"), "dist/\n")
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\ncontroller guidance\n")
    writeFileSync(join(repo, "src", "app.ts"), "export const app = 1\n")
    writeFileSync(join(repo, "src", "wip.ts"), "export const wip = 1\n")
    writeFileSync(join(repo, "bin", "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]))
    mkdirSync(join(repo, "dist"))
    writeFileSync(join(repo, "dist", "api.js"), "export const api = 1\n")
    run(repo, "git init -q")
    run(repo, 'git config user.email "t@example.com"')
    run(repo, 'git config user.name "t"')
    run(repo, "git config commit.gpgsign false")
    run(repo, "git add -A")
    run(repo, "git add -f dist/api.js")
    run(repo, 'git commit -q -m "initial"')
    // wip.ts is dirty before the dispatch; notes.md exists untracked.
    writeFileSync(join(repo, "src", "wip.ts"), "export const wip = 1\n// pre-dispatch edit\n")
    if (withUntracked) writeFileSync(join(repo, "notes.md"), "untracked before dispatch\n")
  }

  // The non-Git (vcs=none) branch of the same protocol: `git rev-parse
  // --show-toplevel` fails, the current working directory is the root,
  // snapshots are tar archives carrying the default exclusions plus
  // `shasum -a 256` manifests, and every guard or scope check is the
  // symmetric manifest diff.
  const NON_GIT_DEFAULT_EXCLUDES = [".git", "node_modules", "__pycache__", ".venv", ".baseline-*"]

  function detectVcsMode(cwd: string): "git" | "none" {
    try {
      run(cwd, "git rev-parse --show-toplevel")
      return "git"
    } catch {
      return "none"
    }
  }

  function nonGitTarCommand(outPath: string, generatedExclusions: string[] = []): string {
    const excludes = [...NON_GIT_DEFAULT_EXCLUDES, ...generatedExclusions]
      .map((name) => `--exclude=${name}`)
      .join(" ")
    return `tar -cf ${JSON.stringify(outPath)} ${excludes} .`
  }

  function nonGitDiffCommand(
    preExtract: string,
    postExtract: string,
    generatedExclusions: string[] = [],
  ): string {
    const excludes = [...NON_GIT_DEFAULT_EXCLUDES, ...generatedExclusions]
      .map((name) => `--exclude=${name}`)
      .join(" ")
    return `diff -ruN ${excludes} ${JSON.stringify(preExtract)} ${JSON.stringify(postExtract)}`
  }

  function nonGitManifestCommand(generatedExclusions: string[] = []): string {
    const filters = [...NON_GIT_DEFAULT_EXCLUDES, ...generatedExclusions]
      .flatMap((name) => [`! -path "./${name}"`, `! -path "./${name}/*"`])
      .join(" ")
    return `find . -type f ${filters} | sort | xargs shasum -a 256`
  }

  function runDiff(cwd: string, command: string): string {
    try {
      return run(cwd, command)
    } catch (error) {
      // `diff` exits 1 when the trees differ — the patch body is the payload.
      const thrown = error as { status?: number; stdout?: Buffer | string }
      if (thrown.status === 1 && thrown.stdout !== undefined) return thrown.stdout.toString()
      throw error
    }
  }

  function parseManifest(manifest: string): Map<string, string> {
    const entries = new Map<string, string>()
    for (const line of manifest.split("\n")) {
      if (line.trim().length === 0) continue
      const [, hash, path] = line.match(/^([0-9a-f]{64})  (.*)$/) ?? []
      if (hash === undefined || path === undefined) {
        throw new Error(`unparsable shasum line: ${line}`)
      }
      entries.set(path.replace(/^\.\//, ""), hash)
    }
    return entries
  }

  function diffManifests(pre: Map<string, string>, post: Map<string, string>): ManifestDelta {
    const changed: string[] = []
    const deleted: string[] = []
    for (const [path, hash] of pre) {
      const postHash = post.get(path)
      if (postHash === undefined) deleted.push(path)
      else if (postHash !== hash) changed.push(path)
    }
    const added = [...post.keys()].filter((path) => !pre.has(path))
    return { changed: changed.sort(), added: added.sort(), deleted: deleted.sort() }
  }

  function guardViolations(delta: ManifestDelta): string[] {
    // The non-Git guard check: any AGENTS.md or CLAUDE.md entry that differs
    // between pre.sha256 and post.sha256 — changed, newly added, or deleted.
    return [...delta.changed, ...delta.added, ...delta.deleted]
      .filter((path) => path === "AGENTS.md" || path === "CLAUDE.md")
      .sort()
  }

  function outOfScopePaths(delta: ManifestDelta, confirmedPaths: string[]): string[] {
    const guard = new Set(guardViolations(delta))
    return [...delta.changed, ...delta.added, ...delta.deleted]
      .filter((path) => !guard.has(path))
      .filter(
        (path) =>
          !confirmedPaths.some((confirmed) => path === confirmed || path.startsWith(`${confirmed}/`)),
      )
      .sort()
  }

  function longLineFilesFromUnifiedDiff(body: string, preExtractDir: string): string[] {
    // The same long-line scan the Git-mode header computation uses, over
    // `diff -ruN` sections: every file whose section carries a line over
    // 2000 characters. The section header echoes the diff options, so the
    // pre-side path is the second-to-last whitespace field.
    return body
      .split("diff -ruN")
      .slice(1)
      .map((section) => section.split("\n"))
      .filter((sectionLines) => sectionLines.slice(1).some((line) => line.length > 2000))
      .map((sectionLines) => {
        const headerFields = (sectionLines[0] ?? "").trim().split(/\s+/)
        return headerFields[headerFields.length - 2] ?? ""
      })
      .map((headerPath) =>
        headerPath.startsWith(`${preExtractDir}/`)
          ? headerPath.slice(preExtractDir.length + 1)
          : headerPath,
      )
      .filter((name) => name.length > 0)
  }

  function treeFingerprint(cwd: string, manifestPath: string): string {
    // The non-Git tree identity the plan.md ledger records: the sha256 of
    // the manifest itself.
    return `sha256:${run(cwd, `shasum -a 256 ${JSON.stringify(manifestPath)}`).split("  ")[0]}`
  }

  function nonGitColdEntryOptions(manifestMatchesLedger: boolean): string[] {
    // A non-Git cold-entry mismatch cannot restore from a manifest: the
    // only options offered are keep-going or abort.
    return manifestMatchesLedger ? ["resume"] : ["keep-going", "abort"]
  }

  it("captures the pre tree with a temporary index and restores every pollution scenario via the binary-diff incantation", async () => {
    // tech-lead delegates every mechanical milestone operation to bin/janus-milestone
    // with zero hand-written Git/Non-Git bash recipes.
    const techLeadPrompt = await readFile(resolveAsset("agents/tech-lead.md"), "utf8")
    for (const token of [
      "bin/janus-milestone",
      "snapshot --workspace <dir> --design-dir <dir> --milestone mK --phase pre",
      "snapshot --workspace <dir> --design-dir <dir> --milestone mK --phase post",
      "reconcile --workspace <dir> --design-dir <dir> --milestone mK --confirmed <p>...",
      "--mode report",
      "--mode restore",
      "build-patch --workspace <dir> --design-dir <dir> --milestone mK --pre <pre> --post <post>",
      "check-sync-gate",
      "redline-list",
      "plan-header",
      "verify-clean",
      "cleanup --design-dir <dir> --scope milestone",
      "=== EOF .review-mK.patch ===",
      "=== EOF .review-mK-rN.patch ===",
      "long_line_files",
      "generated_exclusions",
    ]) {
      expect(techLeadPrompt).toContain(token)
    }
    for (const forbiddenRecipe of [
      "GIT_INDEX_FILE",
      "tar -cf",
      "shasum -a 256",
      "diff -ruN",
      "git rev-parse --show-toplevel",
      "git diff --binary",
    ]) {
      expect(techLeadPrompt).not.toContain(forbiddenRecipe)
    }

    const repo = mkdtempSync(join(tmpdir(), "tree-snapshot-"))
    // The baseline dir lives outside the worktree so it never shows as ?? .
    const baselineDir = mkdtempSync(join(tmpdir(), "tree-snapshot-artifacts-"))
    try {
      seedRepo(repo, true)

      const preStatus = run(repo, "git status --porcelain --untracked-files=all")
      writeFileSync(join(baselineDir, "status.txt"), preStatus)

      // (a) PRE tree via bin/janus-milestone (temporary index; real .git/index untouched
      // and untracked files enter the tree).
      const preSnap = runSnapshot({
        workspace: repo,
        designDir: baselineDir,
        milestone: "m1",
        phase: "pre",
      })
      const preTree = preSnap.tree
      expect(preSnap.vcs).toBe("git")
      expect(run(repo, "git status --porcelain --untracked-files=all")).toBe(preStatus)
      expect(run(repo, `git ls-tree -r --name-only "${preTree}"`)).toContain("notes.md")

      // pollution: a tracked edit plus mode flip, a further edit to the
      // pre-dirty file, an edit to the pre-existing untracked file, an
      // unauthorized new file, a binary rewrite, a guard-file edit, a fresh
      // ignored build artifact, and a tracked edit inside the build-named dir.
      writeFileSync(join(repo, "src", "app.ts"), "export const app = 1\n// polluted\n")
      chmodSync(join(repo, "src", "app.ts"), 0o755)
      writeFileSync(join(repo, "src", "wip.ts"), "export const wip = 1\n// pre-dispatch edit\n// polluted\n")
      writeFileSync(join(repo, "notes.md"), "untracked before dispatch\n// polluted\n")
      writeFileSync(join(repo, "src", "rogue.ts"), "unauthorized new file\n")
      writeFileSync(join(repo, "bin", "blob.bin"), Buffer.from([0xde, 0xad, 0xbe, 0xef]))
      writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\npolluted\n")
      writeFileSync(join(repo, "dist", "bundle.js"), "build output\n")
      writeFileSync(join(repo, "dist", "api.js"), "export const api = 1\n// polluted\n")

      const postSnap = runSnapshot({
        workspace: repo,
        designDir: baselineDir,
        milestone: "m1",
        phase: "post",
      })
      const postTree = postSnap.tree
      const postListing = run(repo, `git ls-tree -r --name-only "${postTree}"`)
      // Untracked files and tracked build-dir modifications enter the tree;
      // the ignored build artifact stays out.
      expect(postListing).toContain("src/rogue.ts")
      expect(postListing).toContain("dist/api.js")
      expect(postListing).not.toContain("dist/bundle.js")

      // (b)+(c) Report-first reconcile detects AGENTS.md guard violation and all
      // out-of-scope edits without mutating the workspace; restore reverts all
      // violations and emits the replay incantation.
      const report = runReconcile({
        workspace: repo,
        designDir: baselineDir,
        milestone: "m1",
        confirmed: [],
        mode: "report",
      })
      expect(report.clean).toBe(false)
      expect(report.restored).toBe(false)
      expect(report.guardViolations).toEqual(["AGENTS.md"])
      expect(report.outOfScope).toEqual([
        "bin/blob.bin",
        "dist/api.js",
        "notes.md",
        "src/app.ts",
        "src/rogue.ts",
        "src/wip.ts",
      ])

      const restored = runReconcile({
        workspace: repo,
        designDir: baselineDir,
        milestone: "m1",
        confirmed: [],
        mode: "restore",
      })
      expect(restored.restored).toBe(true)
      expect(restored.restoreIncantation).toContain("git -C")
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# Agents\n\ncontroller guidance\n")
      expect(readFileSync(join(repo, "src", "app.ts"), "utf8")).toBe("export const app = 1\n")
      expect(statSync(join(repo, "src", "app.ts")).mode & 0o777).toBe(0o644)
      expect(readFileSync(join(repo, "src", "wip.ts"), "utf8")).toBe(
        "export const wip = 1\n// pre-dispatch edit\n",
      )
      expect(readFileSync(join(repo, "notes.md"), "utf8")).toBe("untracked before dispatch\n")
      expect(existsSync(join(repo, "src", "rogue.ts"))).toBe(false)
      expect(readFileSync(join(repo, "bin", "blob.bin")).equals(Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]))).toBe(true)
      expect(readFileSync(join(repo, "dist", "api.js"), "utf8")).toBe("export const api = 1\n")
      // The ignored build output is outside the snapshot's reach and untouched.
      expect(readFileSync(join(repo, "dist", "bundle.js"), "utf8")).toBe("build output\n")
      // The restored tree matches the recorded baseline byte for byte.
      expect(run(repo, "git status --porcelain --untracked-files=all")).toBe(preStatus)
      expect(
        runVerifyClean({ workspace: repo, designDir: baselineDir, expectedTree: preTree }).clean,
      ).toBe(true)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it("still restores tracked pollution when nothing untracked exists at snapshot time", () => {
    const repo = mkdtempSync(join(tmpdir(), "tree-snapshot-empty-"))
    const baselineDir = mkdtempSync(join(tmpdir(), "tree-snapshot-artifacts-empty-"))
    try {
      seedRepo(repo, false)

      // Guard path: nothing untracked exists, so no untracked capture is needed.
      expect(run(repo, "git ls-files -o --exclude-standard")).toBe("")
      writeFileSync(
        join(baselineDir, "status.txt"),
        run(repo, "git status --porcelain --untracked-files=all"),
      )
      const preTree = snapshotTree(repo, join(baselineDir, "index.pre"))
      writeFileSync(join(repo, "src", "app.ts"), "export const app = 1\n// polluted\n")
      const postTree = snapshotTree(repo, join(baselineDir, "index.post"))
      run(repo, `git diff --binary "${postTree}" "${preTree}" -- src/app.ts | git apply`)
      expect(readFileSync(join(repo, "src", "app.ts"), "utf8")).toBe("export const app = 1\n")
      expect(run(repo, "git status --porcelain --untracked-files=all")).toBe(
        readFileSync(join(baselineDir, "status.txt"), "utf8"),
      )
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it("builds the review-patch header with long_line_files and the sentinel, and falls back to tar plus a manifest outside git", () => {
    // (d) patch header and sentinel over a git worktree.
    const repo = mkdtempSync(join(tmpdir(), "review-patch-"))
    const baselineDir = mkdtempSync(join(tmpdir(), "review-patch-artifacts-"))
    try {
      seedRepo(repo, false)
      writeFileSync(join(repo, "src", "long.ts"), "export const long = 1\n")
      run(repo, "git add src/long.ts")
      run(repo, 'git commit -q -m "track long"')
      const preTree = snapshotTree(repo, join(baselineDir, "index.pre"))
      writeFileSync(
        join(repo, "src", "long.ts"),
        `export const long = "${"x".repeat(2500)}"\n`,
      )
      const postTree = snapshotTree(repo, join(baselineDir, "index.post"))

      const statLine = run(repo, `git diff --stat "${preTree}" "${postTree}"`).trimEnd()
      const body = run(repo, `git diff "${preTree}" "${postTree}"`)
      const bodyLines = body.split("\n")
      const totalLines = bodyLines.length
      const maxLineLength = Math.max(...bodyLines.map((line) => line.length))
      const longLineFiles = body
        .split("diff --git ")
        .slice(1)
        .filter((chunk) => chunk.split("\n").some((line) => line.length > 2000))
        .map((chunk) => chunk.match(/^a\/(\S+) b\//)?.[1] ?? "")
        .filter((name) => name.length > 0)
      // mechanical long-line detection: the >2000-character file is named
      expect(longLineFiles).toEqual(["src/long.ts"])
      expect(maxLineLength).toBeGreaterThan(2000)

      const header = `# review-patch: milestone=m3 pre_tree=${preTree} post_tree=${postTree} total_lines=${totalLines} max_line_length=${maxLineLength} long_line_files=[${longLineFiles.join(", ")}]`
      const patch = [header, statLine, body.trimEnd(), "=== EOF .review-m3.patch ==="].join("\n") + "\n"
      writeFileSync(join(baselineDir, ".review-m3.patch"), patch)
      const written = readFileSync(join(baselineDir, ".review-m3.patch"), "utf8")
      expect(written.startsWith(header)).toBe(true)
      expect(written.trimEnd().endsWith("=== EOF .review-m3.patch ===")).toBe(true)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }

    // (e) no-VCS fallback: tar snapshot + manifest, pollution, restore.
    const dir = mkdtempSync(join(tmpdir(), "tree-snapshot-tar-"))
    const backupDir = mkdtempSync(join(tmpdir(), "tree-snapshot-tar-backup-"))
    try {
      mkdirSync(join(dir, "sub"))
      writeFileSync(join(dir, "doc.md"), "hello\n")
      writeFileSync(join(dir, "sub", "note.txt"), "note\n")
      // Directories the snapshot must exclude.
      mkdirSync(join(dir, "node_modules"))
      writeFileSync(join(dir, "node_modules", "pkg.js"), "dep\n")
      mkdirSync(join(dir, ".baseline-m1"))
      writeFileSync(join(dir, ".baseline-m1", "state"), "snap\n")

      const snapshot = join(backupDir, "snapshot.tar")
      run(
        dir,
        `tar -cf ${JSON.stringify(snapshot)} --exclude=.git --exclude=node_modules --exclude=__pycache__ --exclude=.venv --exclude=dist --exclude=build --exclude=.baseline-* .`,
      )
      const listing = run(dir, `tar -tf ${JSON.stringify(snapshot)}`)
      for (const excluded of ["node_modules", ".baseline-m1", ".git"]) {
        expect(listing).not.toContain(excluded)
      }
      const listedEntries = new Set(
        listing
          .split("\n")
          .map((entry) => entry.replace(/^\.\//, "").replace(/\/$/, ""))
          .filter((entry) => entry.length > 0 && entry !== "."),
      )
      expect(listedEntries.has("doc.md")).toBe(true)
      expect(listedEntries.has("sub/note.txt")).toBe(true)

      const manifestCommand =
        'find . -type f ! -path "./.git/*" ! -path "./node_modules/*" ! -path "./__pycache__/*" ! -path "./.venv/*" ! -path "./dist/*" ! -path "./build/*" ! -path "./.baseline-*" | sort | xargs shasum -a 256'
      const manifest = run(dir, manifestCommand)
      const preCopy = join(backupDir, "pre")
      run(backupDir, `cp -R ${JSON.stringify(dir)} ${JSON.stringify(preCopy)}`)

      // pollution: a content edit, a deletion, and an unauthorized new file.
      writeFileSync(join(dir, "doc.md"), "polluted\n")
      rmSync(join(dir, "sub", "note.txt"))
      writeFileSync(join(dir, "rogue.txt"), "unauthorized\n")

      // Restore: extract the tar, then drop files the snapshot never carried.
      // The excluded directories sit outside the snapshot's responsibility.
      const excludedPrefixes = ["node_modules/", "__pycache__/", ".venv/", "dist/", "build/", ".baseline-"]
      run(dir, `tar -xf ${JSON.stringify(snapshot)}`)
      for (const path of walkFiles(dir)) {
        const relative = path.slice(dir.length + 1)
        if (excludedPrefixes.some((prefix) => relative.startsWith(prefix))) continue
        if (!listedEntries.has(relative)) rmSync(path)
      }
      expect(readFileSync(join(dir, "doc.md"), "utf8")).toBe("hello\n")
      expect(readFileSync(join(dir, "sub", "note.txt"), "utf8")).toBe("note\n")
      expect(existsSync(join(dir, "rogue.txt"))).toBe(false)
      // The excluded directories are outside the snapshot and untouched.
      expect(readFileSync(join(dir, "node_modules", "pkg.js"), "utf8")).toBe("dep\n")
      expect(readFileSync(join(dir, ".baseline-m1", "state"), "utf8")).toBe("snap\n")
      // The restored tree matches the recorded manifest and the pre copy.
      expect(run(dir, manifestCommand)).toBe(manifest)
      run(
        backupDir,
        `diff -ruN --exclude=.git --exclude=node_modules --exclude=__pycache__ --exclude=.venv --exclude=dist --exclude=build --exclude=.baseline-* ${JSON.stringify(preCopy)} ${JSON.stringify(dir)}`,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(backupDir, { recursive: true, force: true })
    }
  })

  it("runs a non-Git milestone: detection, snapshot pair, symmetric manifest diff, guard, and pollution restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "non-git-milestone-"))
    const baselineDir = mkdtempSync(join(tmpdir(), "non-git-milestone-artifacts-"))
    try {
      // Mode detection: `git rev-parse --show-toplevel` fails with no .git
      // anywhere, so the protocol runs in Non-Git mode with the current
      // working directory as root.
      expect(detectVcsMode(dir)).toBe("none")

      mkdirSync(join(dir, "src"))
      mkdirSync(join(dir, "docs"))
      writeFileSync(join(dir, "AGENTS.md"), "# Agents\n\ncontroller guidance\n")
      // No CLAUDE.md exists in pre: the pollution block below adds one
      // post-only, so the guard covers the added class too.
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 1\n")
      writeFileSync(join(dir, "src", "lib.ts"), "export const lib = 1\n")
      writeFileSync(join(dir, "docs", "guide.md"), "# Guide\n")
      // Dependency state and stray baseline artifacts never enter a
      // snapshot: both are default exclusions.
      mkdirSync(join(dir, "node_modules"))
      writeFileSync(join(dir, "node_modules", "pkg.js"), "dep\n")
      mkdirSync(join(dir, ".baseline-m1"))
      writeFileSync(join(dir, ".baseline-m1", "state"), "stray snapshot artifact\n")

      // Task-start capture (once, before M_1): the Stage-2 final patch is
      // built against this archive.
      const taskStartDir = join(baselineDir, ".baseline-task-start")
      mkdirSync(taskStartDir)
      run(dir, nonGitTarCommand(join(taskStartDir, "pre.tar")))
      const taskStartListing = run(dir, `tar -tf ${JSON.stringify(join(taskStartDir, "pre.tar"))}`)
      for (const excluded of ["node_modules", ".baseline-m1", "pkg.js", "state"]) {
        expect(taskStartListing).not.toContain(excluded)
      }

      // M_1 pre snapshot: tar plus manifest, same default exclusions.
      const m1Dir = join(baselineDir, ".baseline-m1")
      mkdirSync(m1Dir)
      run(dir, nonGitTarCommand(join(m1Dir, "pre.tar")))
      const m1PreManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m1Dir, "pre.sha256"), m1PreManifest)
      expect([...parseManifest(m1PreManifest).keys()].sort()).toEqual([
        "AGENTS.md",
        "docs/guide.md",
        "src/app.ts",
        "src/lib.ts",
      ])

      // The simulated code-engineer change: an in-scope edit.
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 2\n")

      // M_1 post snapshot.
      run(dir, nonGitTarCommand(join(m1Dir, "post.tar")))
      const m1PostManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m1Dir, "post.sha256"), m1PostManifest)

      // The symmetric diff sees exactly the in-scope change: nothing
      // added, nothing deleted, no guard entry, nothing out of scope.
      const m1Delta = diffManifests(parseManifest(m1PreManifest), parseManifest(m1PostManifest))
      expect(m1Delta).toEqual({ changed: ["src/app.ts"], added: [], deleted: [] })
      expect(guardViolations(m1Delta)).toEqual([])
      expect(outOfScopePaths(m1Delta, ["src/app.ts"])).toEqual([])

      // M_2: the returning session carries only pollution, so the pre.tar
      // extraction below restores the recorded pre state wholesale.
      const m2Dir = join(baselineDir, ".baseline-m2")
      mkdirSync(m2Dir)
      run(dir, nonGitTarCommand(join(m2Dir, "pre.tar")))
      const m2PreManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m2Dir, "pre.sha256"), m2PreManifest)
      const m2PreEntries = parseManifest(m2PreManifest)

      // Pollution set: a modified tracked-area file, an unauthorized new
      // file, a deleted pre-existing file, a guard-file modification, and a
      // brand-new CLAUDE.md added post-only.
      writeFileSync(join(dir, "src", "lib.ts"), "export const lib = 1\n// polluted\n")
      writeFileSync(join(dir, "rogue.txt"), "unauthorized\n")
      rmSync(join(dir, "docs", "guide.md"))
      writeFileSync(join(dir, "AGENTS.md"), "# Agents\n\npolluted\n")
      writeFileSync(join(dir, "CLAUDE.md"), "# Claude\n\npolluted\n")

      run(dir, nonGitTarCommand(join(m2Dir, "post.tar")))
      const m2PostManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m2Dir, "post.sha256"), m2PostManifest)

      // The full symmetric manifest diff flags all three classes, and the
      // guard variant flags the AGENTS.md/CLAUDE.md entries specifically —
      // the modified AGENTS.md and the post-only added CLAUDE.md alike, so
      // a guard check that ignores the added class fails here.
      const m2Delta = diffManifests(m2PreEntries, parseManifest(m2PostManifest))
      expect(m2Delta.changed).toEqual(["AGENTS.md", "src/lib.ts"])
      expect(m2Delta.added).toEqual(["CLAUDE.md", "rogue.txt"])
      expect(m2Delta.deleted).toEqual(["docs/guide.md"])
      expect(guardViolations(m2Delta)).toEqual(["AGENTS.md", "CLAUDE.md"])
      // Scope reconciliation: outside the confirmed set (src/feature.ts)
      // everything else the session delivered is out of scope.
      expect(outOfScopePaths(m2Delta, ["src/feature.ts"])).toEqual([
        "docs/guide.md",
        "rogue.txt",
        "src/lib.ts",
      ])

      // Pollution restore, report-first: the polluted current tree is
      // saved as current.tar before anything is reverted, so the reported
      // tar restore command can replay it.
      run(dir, nonGitTarCommand(join(m2Dir, "current.tar")))
      const currentReplay = join(baselineDir, "current-replay")
      mkdirSync(currentReplay)
      run(currentReplay, `tar -xf ${JSON.stringify(join(m2Dir, "current.tar"))}`)
      expect(readFileSync(join(currentReplay, "rogue.txt"), "utf8")).toBe("unauthorized\n")
      expect(readFileSync(join(currentReplay, "src", "lib.ts"), "utf8")).toContain("// polluted")
      expect(readFileSync(join(currentReplay, "CLAUDE.md"), "utf8")).toContain("polluted")

      // Restore modified and deleted (pre-only) files from pre.tar, then
      // remove the newly added files: post.sha256 minus pre.sha256.
      run(dir, `tar -xf ${JSON.stringify(join(m2Dir, "pre.tar"))}`)
      const postOnlyAdditions = [...parseManifest(m2PostManifest).keys()].filter((path) =>
        !m2PreEntries.has(path),
      )
      expect(postOnlyAdditions).toEqual(["CLAUDE.md", "rogue.txt"])
      for (const path of postOnlyAdditions) rmSync(join(dir, path))

      // The restored tree matches the pre manifest exactly.
      expect(run(dir, nonGitManifestCommand())).toBe(m2PreManifest)
      expect(readFileSync(join(dir, "src", "lib.ts"), "utf8")).toBe("export const lib = 1\n")
      expect(readFileSync(join(dir, "docs", "guide.md"), "utf8")).toBe("# Guide\n")
      expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# Agents\n\ncontroller guidance\n")
      // The post-only added guard file is removed with the rest of the
      // post.sha256-minus-pre.sha256 set, never restored from pre.tar.
      expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false)
      expect(existsSync(join(dir, "rogue.txt"))).toBe(false)
      // The excluded directories sit outside the snapshot's responsibility
      // and are untouched by the restore.
      expect(readFileSync(join(dir, "node_modules", "pkg.js"), "utf8")).toBe("dep\n")
      expect(readFileSync(join(dir, ".baseline-m1", "state"), "utf8")).toBe(
        "stray snapshot artifact\n",
      )

      // m3: a second pollution whose delta carries the pre-only DELETED
      // guard class — AGENTS.md exists in the m3 pre state and is removed.
      const m3Dir = join(baselineDir, ".baseline-m3")
      mkdirSync(m3Dir)
      run(dir, nonGitTarCommand(join(m3Dir, "pre.tar")))
      const m3PreManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m3Dir, "pre.sha256"), m3PreManifest)

      // Pollution: AGENTS.md is deleted (pre-only guard entry) and one
      // ordinary file is modified.
      rmSync(join(dir, "AGENTS.md"))
      writeFileSync(join(dir, "src", "lib.ts"), "export const lib = 1\n// polluted again\n")

      run(dir, nonGitTarCommand(join(m3Dir, "post.tar")))
      const m3PostManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m3Dir, "post.sha256"), m3PostManifest)

      // The guard names the deleted guard entry from the pre-only class.
      const m3Delta = diffManifests(parseManifest(m3PreManifest), parseManifest(m3PostManifest))
      expect(m3Delta.changed).toEqual(["src/lib.ts"])
      expect(m3Delta.added).toEqual([])
      expect(m3Delta.deleted).toEqual(["AGENTS.md"])
      expect(guardViolations(m3Delta)).toEqual(["AGENTS.md"])

      // Restore: the m3 pre.tar extraction extracts the deleted AGENTS.md
      // back, and the recomputed manifest equals the m3 pre manifest.
      run(dir, `tar -xf ${JSON.stringify(join(m3Dir, "pre.tar"))}`)
      expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# Agents\n\ncontroller guidance\n")
      expect(run(dir, nonGitManifestCommand())).toBe(m3PreManifest)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it("builds the vcs=none review patch with generated_exclusions and flags an undeclared regenerated artifact", () => {
    const dir = mkdtempSync(join(tmpdir(), "non-git-review-patch-"))
    const baselineDir = mkdtempSync(join(tmpdir(), "non-git-review-patch-artifacts-"))
    const minifiedBundle = (payload: string) =>
      `!function(){"use strict";var e="${payload}";console.log(e)}();\n`
    try {
      expect(detectVcsMode(dir)).toBe("none")

      mkdirSync(join(dir, "src"))
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 1\n")
      // A generated output whose single minified line is far over the
      // 2000-character budget.
      mkdirSync(join(dir, "dist"))
      writeFileSync(join(dir, "dist", "bundle.min.js"), minifiedBundle("x".repeat(3000)))

      // m_4: the plan declares dist in generated_exclusions, so the
      // snapshot pair and the manifest both exclude it.
      const m4Dir = join(baselineDir, ".baseline-m4")
      mkdirSync(m4Dir)
      run(dir, nonGitTarCommand(join(m4Dir, "pre.tar"), ["dist"]))
      const m4PreManifest = run(dir, nonGitManifestCommand(["dist"]))
      writeFileSync(join(m4Dir, "pre.sha256"), m4PreManifest)
      // Default manifests (no generated exclusions) witness the same
      // milestone for the undeclared control below.
      const m4DefaultPre = run(dir, nonGitManifestCommand())

      // The simulated change: an in-scope source edit plus a dist
      // regeneration.
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 2\n")
      writeFileSync(join(dir, "dist", "bundle.min.js"), minifiedBundle("y".repeat(3000)))

      run(dir, nonGitTarCommand(join(m4Dir, "post.tar"), ["dist"]))
      const m4PostManifest = run(dir, nonGitManifestCommand(["dist"]))
      writeFileSync(join(m4Dir, "post.sha256"), m4PostManifest)
      const m4DefaultPost = run(dir, nonGitManifestCommand())

      // Declared side: the regenerated bundle never reaches the manifest
      // diff.
      const declaredDelta = diffManifests(
        parseManifest(m4PreManifest),
        parseManifest(m4PostManifest),
      )
      expect(declaredDelta).toEqual({ changed: ["src/app.ts"], added: [], deleted: [] })

      // Undeclared control: without the declaration the same regeneration
      // IS flagged by the symmetric manifest diff — false-clean prevention.
      const defaultDelta = diffManifests(parseManifest(m4DefaultPre), parseManifest(m4DefaultPost))
      expect(defaultDelta).toEqual({
        changed: ["dist/bundle.min.js", "src/app.ts"],
        added: [],
        deleted: [],
      })

      // The patch is built from the two tar extracts with diff -ruN.
      const m4PreX = join(m4Dir, "pre.x")
      const m4PostX = join(m4Dir, "post.x")
      mkdirSync(m4PreX)
      mkdirSync(m4PostX)
      run(m4PreX, `tar -xf ${JSON.stringify(join(m4Dir, "pre.tar"))}`)
      run(m4PostX, `tar -xf ${JSON.stringify(join(m4Dir, "post.tar"))}`)
      const body = runDiff(baselineDir, nonGitDiffCommand(m4PreX, m4PostX, ["dist"]))
      const bodyLines = body.split("\n")
      const totalLines = bodyLines.length
      const maxLineLength = Math.max(...bodyLines.map((line) => line.length))
      const longLineFiles = longLineFilesFromUnifiedDiff(body, m4PreX)
      // The declared exclusion keeps the minified bundle's long line out of
      // the patch body entirely.
      expect(body).not.toContain("bundle.min.js")
      expect(longLineFiles).toEqual([])
      expect(maxLineLength).toBeLessThanOrEqual(2000)
      expect(body).toContain("+export const app = 2")

      const header = `# review-patch: milestone=m4 vcs=none pre_tree=${treeFingerprint(dir, join(m4Dir, "pre.sha256"))} post_tree=${treeFingerprint(dir, join(m4Dir, "post.sha256"))} exclusions=[dist] total_lines=${totalLines} max_line_length=${maxLineLength} long_line_files=[${longLineFiles.join(", ")}]`
      const patch = [header, body.trimEnd(), "=== EOF .review-m4.patch ==="].join("\n") + "\n"
      writeFileSync(join(baselineDir, ".review-m4.patch"), patch)
      const written = readFileSync(join(baselineDir, ".review-m4.patch"), "utf8")
      expect(written.startsWith(header)).toBe(true)
      expect(written).toContain("vcs=none")
      expect(written).toContain("+export const app = 2")
      expect(written.trimEnd().endsWith("=== EOF .review-m4.patch ===")).toBe(true)

      // Undeclared milestone m_5: the plan declares nothing, so the same
      // kind of regeneration is not excluded anywhere.
      const m5Dir = join(baselineDir, ".baseline-m5")
      mkdirSync(m5Dir)
      run(dir, nonGitTarCommand(join(m5Dir, "pre.tar")))
      const m5PreManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m5Dir, "pre.sha256"), m5PreManifest)
      writeFileSync(join(dir, "dist", "bundle.min.js"), minifiedBundle("z".repeat(3000)))
      run(dir, nonGitTarCommand(join(m5Dir, "post.tar")))
      const m5PostManifest = run(dir, nonGitManifestCommand())
      writeFileSync(join(m5Dir, "post.sha256"), m5PostManifest)

      const m5Delta = diffManifests(parseManifest(m5PreManifest), parseManifest(m5PostManifest))
      expect(m5Delta).toEqual({ changed: ["dist/bundle.min.js"], added: [], deleted: [] })

      // The regenerated bundle enters the diff body, and the long-line scan
      // names it exactly as the header computation does in Git mode.
      const m5PreX = join(m5Dir, "pre.x")
      const m5PostX = join(m5Dir, "post.x")
      mkdirSync(m5PreX)
      mkdirSync(m5PostX)
      run(m5PreX, `tar -xf ${JSON.stringify(join(m5Dir, "pre.tar"))}`)
      run(m5PostX, `tar -xf ${JSON.stringify(join(m5Dir, "post.tar"))}`)
      const undeclaredBody = runDiff(baselineDir, nonGitDiffCommand(m5PreX, m5PostX))
      const undeclaredLines = undeclaredBody.split("\n")
      expect(longLineFilesFromUnifiedDiff(undeclaredBody, m5PreX)).toEqual(["dist/bundle.min.js"])
      expect(Math.max(...undeclaredLines.map((line) => line.length))).toBeGreaterThan(2000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it("builds the non-Git Stage-2 final patch from the retained task-start archive and the repair patch from the prior round's post.tar", () => {
    const dir = mkdtempSync(join(tmpdir(), "non-git-stage2-"))
    const baselineDir = mkdtempSync(join(tmpdir(), "non-git-stage2-artifacts-"))
    try {
      expect(detectVcsMode(dir)).toBe("none")

      mkdirSync(join(dir, "src"))
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 1\n")

      // Task start: the retained pre.tar the Stage-2 final patch is built
      // against, captured once before M_1.
      const taskStartDir = join(baselineDir, ".baseline-task-start")
      mkdirSync(taskStartDir)
      run(dir, nonGitTarCommand(join(taskStartDir, "pre.tar")))
      writeFileSync(join(taskStartDir, "pre.sha256"), run(dir, nonGitManifestCommand()))

      // M_1 lands the only milestone change.
      const m1Dir = join(baselineDir, ".baseline-m1")
      mkdirSync(m1Dir)
      run(dir, nonGitTarCommand(join(m1Dir, "pre.tar")))
      writeFileSync(join(m1Dir, "pre.sha256"), run(dir, nonGitManifestCommand()))
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 2\n")
      run(dir, nonGitTarCommand(join(m1Dir, "post.tar")))
      writeFileSync(join(m1Dir, "post.sha256"), run(dir, nonGitManifestCommand()))

      // Milestone acceptance deletes the per-milestone baseline and retains
      // the task-start archive.
      rmSync(m1Dir, { recursive: true, force: true })
      expect(existsSync(m1Dir)).toBe(false)
      expect(existsSync(join(taskStartDir, "pre.tar"))).toBe(true)

      // Stage 2, round r0: capture the current tree as post.tar first.
      const r0Dir = join(baselineDir, ".baseline-stage2-r0")
      mkdirSync(r0Dir)
      run(dir, nonGitTarCommand(join(r0Dir, "post.tar")))
      writeFileSync(join(r0Dir, "post.sha256"), run(dir, nonGitManifestCommand()))

      // .review-final.patch via diff -ruN from the retained task-start
      // pre.tar to the r0 post.tar.
      const finalPreX = join(baselineDir, "final-pre.x")
      const finalPostX = join(baselineDir, "final-post.x")
      mkdirSync(finalPreX)
      mkdirSync(finalPostX)
      run(finalPreX, `tar -xf ${JSON.stringify(join(taskStartDir, "pre.tar"))}`)
      run(finalPostX, `tar -xf ${JSON.stringify(join(r0Dir, "post.tar"))}`)
      const finalBody = runDiff(baselineDir, nonGitDiffCommand(finalPreX, finalPostX))
      const finalLines = finalBody.split("\n")
      const finalHeader = `# review-patch: milestone=final vcs=none pre_tree=${treeFingerprint(dir, join(taskStartDir, "pre.sha256"))} post_tree=${treeFingerprint(dir, join(r0Dir, "post.sha256"))} exclusions=[] total_lines=${finalLines.length} max_line_length=${Math.max(...finalLines.map((line) => line.length))} long_line_files=[${longLineFilesFromUnifiedDiff(finalBody, finalPreX).join(", ")}]`
      const finalPatch = [
        finalHeader,
        finalBody.trimEnd(),
        "=== EOF .review-final.patch ===",
      ].join("\n") + "\n"
      writeFileSync(join(baselineDir, ".review-final.patch"), finalPatch)
      const writtenFinal = readFileSync(join(baselineDir, ".review-final.patch"), "utf8")
      expect(writtenFinal.startsWith(finalHeader)).toBe(true)
      expect(writtenFinal.trimEnd().endsWith("=== EOF .review-final.patch ===")).toBe(true)
      // The final patch spans the whole task: the task-start line is
      // removed, the milestone line is added.
      expect(finalBody).toContain("-export const app = 1")
      expect(finalBody).toContain("+export const app = 2")

      // Stage-2 repair round r1: the fix lands on the r0-reviewed tree.
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 3\n")
      writeFileSync(join(dir, "src", "fix.ts"), "export const fix = 1\n")
      const r1Dir = join(baselineDir, ".baseline-stage2-r1")
      mkdirSync(r1Dir)
      run(dir, nonGitTarCommand(join(r1Dir, "post.tar")))
      writeFileSync(join(r1Dir, "post.sha256"), run(dir, nonGitManifestCommand()))

      // The incremental repair patch is built from the PRIOR round's
      // post.tar (.baseline-stage2-r0), never from the task-start archive.
      const repairPreX = join(baselineDir, "repair-pre.x")
      const repairPostX = join(baselineDir, "repair-post.x")
      mkdirSync(repairPreX)
      mkdirSync(repairPostX)
      run(repairPreX, `tar -xf ${JSON.stringify(join(r0Dir, "post.tar"))}`)
      run(repairPostX, `tar -xf ${JSON.stringify(join(r1Dir, "post.tar"))}`)
      const repairBody = runDiff(baselineDir, nonGitDiffCommand(repairPreX, repairPostX))
      const repairLines = repairBody.split("\n")
      const repairHeader = `# review-patch: milestone=final vcs=none pre_tree=${treeFingerprint(dir, join(r0Dir, "post.sha256"))} post_tree=${treeFingerprint(dir, join(r1Dir, "post.sha256"))} exclusions=[] total_lines=${repairLines.length} max_line_length=${Math.max(...repairLines.map((line) => line.length))} long_line_files=[${longLineFilesFromUnifiedDiff(repairBody, repairPreX).join(", ")}]`
      const repairPatch = [
        repairHeader,
        repairBody.trimEnd(),
        "=== EOF .review-final-r1.patch ===",
      ].join("\n") + "\n"
      writeFileSync(join(baselineDir, ".review-final-r1.patch"), repairPatch)
      const writtenRepair = readFileSync(join(baselineDir, ".review-final-r1.patch"), "utf8")
      expect(writtenRepair.startsWith(repairHeader)).toBe(true)
      expect(writtenRepair.trimEnd().endsWith("=== EOF .review-final-r1.patch ===")).toBe(true)
      // The repair patch carries only the r0→r1 delta: the new fix file and
      // the app.ts edit; the task-start-era line never enters it.
      expect(repairBody).toContain("src/fix.ts")
      expect(repairBody).toContain("-export const app = 2")
      expect(repairBody).toContain("+export const app = 3")
      expect(repairBody).not.toContain("app = 1")

      // Acceptance retains the task-start archive and the LATEST Stage-2
      // post.tar; the per-milestone baseline stays deleted.
      expect(existsSync(join(taskStartDir, "pre.tar"))).toBe(true)
      expect(existsSync(join(r1Dir, "post.tar"))).toBe(true)
      expect(existsSync(m1Dir)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it("detects a non-Git cold-entry manifest mismatch and offers only keep-going or abort", () => {
    const dir = mkdtempSync(join(tmpdir(), "non-git-cold-entry-"))
    const baselineDir = mkdtempSync(join(tmpdir(), "non-git-cold-entry-artifacts-"))
    try {
      expect(detectVcsMode(dir)).toBe("none")

      mkdirSync(join(dir, "src"))
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 1\n")

      const m1Dir = join(baselineDir, ".baseline-m1")
      mkdirSync(m1Dir)
      run(dir, nonGitTarCommand(join(m1Dir, "pre.tar")))
      writeFileSync(join(m1Dir, "pre.sha256"), run(dir, nonGitManifestCommand()))
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 2\n")
      run(dir, nonGitTarCommand(join(m1Dir, "post.tar")))
      writeFileSync(join(m1Dir, "post.sha256"), run(dir, nonGitManifestCommand()))

      // The ledger records the accepted post_tree; acceptance deletes the
      // per-milestone baseline, so only the ledger retains the fingerprint.
      const planPath = join(baselineDir, "plan.md")
      writeFileSync(
        planPath,
        `[x] M1 (pre_tree: ${treeFingerprint(dir, join(m1Dir, "pre.sha256"))}, post_tree: ${treeFingerprint(dir, join(m1Dir, "post.sha256"))}, verdict: pass)\n`,
      )
      rmSync(m1Dir, { recursive: true, force: true })

      const recordedPostTree =
        readFileSync(planPath, "utf8").match(/post_tree: (sha256:[0-9a-f]{64})/)?.[1] ?? ""
      expect(recordedPostTree).toMatch(/^sha256:[0-9a-f]{64}$/)

      // Cold entry before any drift: the recomputed manifest still hashes
      // to the ledger's recorded post_tree, so the resume path stays open.
      const recomputedPath = join(baselineDir, "recomputed.sha256")
      writeFileSync(recomputedPath, run(dir, nonGitManifestCommand()))
      const matchingTree = treeFingerprint(dir, recomputedPath)
      expect(matchingTree).toBe(recordedPostTree)
      expect(nonGitColdEntryOptions(matchingTree === recordedPostTree)).toEqual(["resume"])

      // Drift between sessions: the tree no longer matches the ledger, and
      // a non-Git cold-entry mismatch cannot restore from a manifest — the
      // only options offered are keep-going or abort.
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 3\n")
      writeFileSync(recomputedPath, run(dir, nonGitManifestCommand()))
      const driftedTree = treeFingerprint(dir, recomputedPath)
      expect(driftedTree).not.toBe(recordedPostTree)
      expect(nonGitColdEntryOptions(driftedTree === recordedPostTree)).toEqual([
        "keep-going",
        "abort",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it("pins the tech-lead asset's CLI-delegated non-Git protocol clauses and exercises the pure-Node engine", async () => {
    const techLeadPrompt = await readFile(resolveAsset("agents/tech-lead.md"), "utf8")
    for (const token of [
      "bin/janus-milestone",
      "pure-Node Non-Git",
      "无 Git 历史（跳过历史共变耦合检查）",
      "vcs=none",
      "exclusions=[...]",
      "=== EOF .review-mK.patch ===",
      "=== EOF .review-mK-rN.patch ===",
      "=== EOF .review-final.patch ===",
      "=== EOF .review-final-rN.patch ===",
      "current.tar",
      "pre.tar",
      ".baseline-task-start/",
      ".baseline-stage2-r<R>/",
      "offer only keep-going or abort",
      "plan-header validate",
      "plan-header upgrade",
      "verify-clean",
      "--no-default-excludes",
    ]) {
      expect(techLeadPrompt).toContain(token)
    }

    // Exercise the pure-Node Non-Git milestone engine end to end.
    const dir = mkdtempSync(join(tmpdir(), "non-git-engine-"))
    const designDir = mkdtempSync(join(tmpdir(), "non-git-engine-design-"))
    try {
      mkdirSync(join(dir, "src"))
      writeFileSync(join(dir, "AGENTS.md"), "# Agents\n")
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 1\n")

      const taskPre = runSnapshot({ workspace: dir, designDir, milestone: "task-start", phase: "pre" })
      expect(taskPre.vcs).toBe("none")

      const m1Pre = runSnapshot({ workspace: dir, designDir, milestone: "m1", phase: "pre" })
      writeFileSync(join(dir, "src", "app.ts"), "export const app = 2\n")
      writeFileSync(join(dir, "AGENTS.md"), "# Agents polluted\n")
      const m1Post = runSnapshot({ workspace: dir, designDir, milestone: "m1", phase: "post" })

      const rec = runReconcile({
        workspace: dir,
        designDir,
        milestone: "m1",
        confirmed: ["src/app.ts"],
        mode: "restore",
      })
      expect(rec.guardViolations).toEqual(["AGENTS.md"])
      expect(rec.restored).toBe(true)
      expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# Agents\n")

      const cleanPost = runSnapshot({ workspace: dir, designDir, milestone: "m1", phase: "post" })
      const patch = runBuildPatch({
        workspace: dir,
        designDir,
        milestone: "m1",
        pre: m1Pre.tree,
        post: cleanPost.tree,
      })
      expect(patch.header).toContain("vcs=none")
      expect(patch.sentinel).toBe("=== EOF .review-m1.patch ===")
      expect(readFileSync(patch.patchPath, "utf8")).toContain("+export const app = 2")

      const verify = runVerifyClean({ workspace: dir, designDir, expectedTree: m1Post.tree })
      expect(verify.clean).toBe(false)
      expect(verify.options).toEqual(["keep-going", "abort"])

      const cleaned = runCleanup({ designDir, scope: "milestone", milestone: "m1" })
      expect(cleaned.retained.some((p) => p.endsWith(".baseline-task-start"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(designDir, { recursive: true, force: true })
    }
  })
})
