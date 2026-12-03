/**
 * Mechanical coverage for the tech-lead tree-snapshot protocol.
 *
 * Relocated from the deleted `agent-registration.test.ts` (M2.1). These are
 * host-independent shell/git/tar scenarios, not V1 registration assertions, so
 * they live beside the adapter's integration-support surface and keep their
 * assertion-equivalent originals: temporary-index tree capture that never
 * touches the real `.git/index`, binary + mode-bit restoration, the
 * AGENTS.md/CLAUDE.md guard restore, the review-patch header/sentinel, and the
 * no-VCS tar snapshot fallback.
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

import { resolveAsset } from "@janus-agent/agent-runtime"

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

  it("captures the pre tree with a temporary index and restores every pollution scenario via the binary-diff incantation", async () => {
    // The tech-lead asset pins the recipe commands; the scenario below proves
    // those commands mechanically restore a polluted worktree.
    const techLeadPrompt = await readFile(resolveAsset("agents/tech-lead.md"), "utf8")
    for (const command of [
      'GIT_INDEX_FILE="$BASELINE_DIR/index.pre" git -C "$ROOT" add -A',
      'GIT_INDEX_FILE="$BASELINE_DIR/index.post" git -C "$ROOT" add -A',
      'git -C "$ROOT" write-tree',
      'git -C "$ROOT" diff --binary "$POST_TREE" "$PRE_TREE" -- <files> | git -C "$ROOT" apply',
      'git -C "$ROOT" diff --name-only "$PRE_TREE" "$POST_TREE" -- AGENTS.md CLAUDE.md',
      'git -C "$ROOT" diff --binary "$POST_TREE" "$PRE_TREE" -- AGENTS.md CLAUDE.md | git -C "$ROOT" apply',
      "# review-patch: milestone=mK pre_tree=<PRE_TREE> post_tree=<POST_TREE> total_lines=<N> max_line_length=<M> long_line_files=[",
      "=== EOF .review-mK.patch ===",
      "diff -ruN",
      ".git",
      "node_modules",
      "__pycache__",
      ".venv",
      "dist",
      "build",
      ".baseline-*",
      "shasum -a 256",
    ]) {
      expect(techLeadPrompt).toContain(command)
    }

    const repo = mkdtempSync(join(tmpdir(), "tree-snapshot-"))
    // The baseline dir lives outside the worktree so it never shows as ?? .
    const baselineDir = mkdtempSync(join(tmpdir(), "tree-snapshot-artifacts-"))
    try {
      seedRepo(repo, true)

      const preStatus = run(repo, "git status --porcelain --untracked-files=all")
      writeFileSync(join(baselineDir, "status.txt"), preStatus)

      // (a) PRE tree via a temporary index: the real .git/index is untouched
      // (status output is identical after the snapshot) and untracked files
      // enter the tree.
      const preTree = snapshotTree(repo, join(baselineDir, "index.pre"))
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

      const postTree = snapshotTree(repo, join(baselineDir, "index.post"))
      const postListing = run(repo, `git ls-tree -r --name-only "${postTree}"`)
      // Untracked files and tracked build-dir modifications enter the tree;
      // the ignored build artifact stays out.
      expect(postListing).toContain("src/rogue.ts")
      expect(postListing).toContain("dist/api.js")
      expect(postListing).not.toContain("dist/bundle.js")

      // (c) AGENTS.md guard: name-only check non-empty, then restore.
      const guardCheck = run(repo, `git diff --name-only "${preTree}" "${postTree}" -- AGENTS.md CLAUDE.md`)
      expect(guardCheck).toContain("AGENTS.md")
      run(repo, `git diff --binary "${postTree}" "${preTree}" -- AGENTS.md CLAUDE.md | git apply`)
      expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# Agents\n\ncontroller guidance\n")

      // (b) restore the remaining polluted files with the incantation.
      run(
        repo,
        `git diff --binary "${postTree}" "${preTree}" -- src/app.ts src/wip.ts notes.md src/rogue.ts bin/blob.bin dist/api.js | git apply`,
      )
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
})
