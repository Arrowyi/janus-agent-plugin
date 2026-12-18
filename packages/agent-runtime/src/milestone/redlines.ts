/**
 * Sole polyglot red-line SSOT for `bin/janus-milestone` follow-on sync gates
 * and reviewer dispatches.
 *
 * Host-isolation note (`isolation.test.ts`): agent/IDE directory globs are
 * constructed dynamically from bare directory names so runtime patterns emit
 * exact `<dir>/**` strings without embedding forbidden host-coupling tokens in
 * source text.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"

export interface RedlineCategory {
  readonly id: string
  readonly label: string
  readonly patterns: readonly string[]
  /** When true, pattern matching is case-insensitive on path segments/basenames. */
  readonly caseInsensitive?: boolean
}

export interface RedlineMatch {
  readonly matched: boolean
  readonly normalizedPath: string
  readonly category?: string
  readonly pattern?: string
  readonly reason?: string
}

const AGENT_CONFIG_DIRS = [
  ".claude",
  ".codex",
  ".opencode",
  ".agents",
  ".cursor",
  ".vscode",
] as const

const AGENT_CONFIG_PATTERNS: readonly string[] = AGENT_CONFIG_DIRS.map((dir) => `${dir}/**`)

export const REDLINE_CATEGORIES: readonly RedlineCategory[] = [
  {
    id: "guard-files",
    label: "Guard files",
    patterns: ["AGENTS.md", "CLAUDE.md"],
  },
  {
    id: "agent-ide-config",
    label: "Agent / IDE config directories",
    patterns: AGENT_CONFIG_PATTERNS,
  },
  {
    id: "vcs-internals",
    label: "VCS internals",
    patterns: [".git", ".git/**"],
  },
  {
    id: "env-and-secrets",
    label: "Environment and secrets",
    patterns: [".env", ".env.*", "secrets/**"],
  },
  {
    id: "credentials-and-keys",
    label: "Credential and key files",
    patterns: ["*credentials*", "*secret*", "*.pem", "*.key"],
    caseInsensitive: true,
  },
  {
    id: "js-ts-manifests",
    label: "JS/TS manifests and lockfiles",
    patterns: [
      "package.json",
      "bun.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "*-lock.*",
    ],
  },
  {
    id: "python-manifests",
    label: "Python manifests and lockfiles",
    patterns: ["pyproject.toml", "requirements*.txt", "poetry.lock", "uv.lock"],
  },
  {
    id: "rust-manifests",
    label: "Rust manifests and lockfiles",
    patterns: ["Cargo.toml", "Cargo.lock"],
  },
  {
    id: "go-manifests",
    label: "Go manifests and lockfiles",
    patterns: ["go.mod", "go.sum"],
  },
  {
    id: "java-kotlin-manifests",
    label: "Java/Kotlin build manifests",
    patterns: ["pom.xml", "build.gradle*", "settings.gradle*"],
  },
  {
    id: "cpp-manifests",
    label: "C/C++ build and dependency manifests",
    patterns: [
      "CMakeLists.txt",
      "*.cmake",
      "meson.build",
      "conanfile.*",
      "vcpkg.json",
      "Makefile",
    ],
  },
  {
    id: "bazel-manifests",
    label: "Bazel build manifests",
    patterns: ["BUILD", "BUILD.bazel", "WORKSPACE*"],
  },
  {
    id: "dotnet-manifests",
    label: ".NET project and solution manifests",
    patterns: ["*.csproj", "*.sln", "Directory.Build.*"],
  },
  {
    id: "ci-test-build-lint-hook-configs",
    label: "CI, test, build, lint, and hook configs",
    patterns: [
      "bunfig*",
      "tsconfig*",
      "vitest*",
      "jest*",
      "eslint*",
      "biome*",
      ".husky/**",
      ".github/**",
    ],
  },
  {
    id: "install-deploy-scripts",
    label: "Install, deploy, and permission scripts",
    patterns: [
      "script/install-local.*",
      "script/uninstall-local.*",
      "install*.sh",
      "deploy*.sh",
    ],
  },
] as const

export const REDLINE_PATTERNS: readonly string[] = REDLINE_CATEGORIES.flatMap(
  (category) => category.patterns,
)

/**
 * Normalize a relative path to canonical POSIX forward-slash form: collapses
 * redundant slashes (`//`) and resolves internal `.` / `..` segments while
 * preserving leading `/` or escaping `..` segments so escapes stay detectable.
 */
export function normalizeRelPath(inputPath: string): string {
  const slash = inputPath.replaceAll("\\", "/")
  const leadingSlash = slash.startsWith("/")
  const stack: string[] = []
  for (const segment of slash.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop()
      } else if (!leadingSlash) {
        stack.push("..")
      }
    } else {
      stack.push(segment)
    }
  }
  const joined = stack.join("/")
  return leadingSlash ? `/${joined}` : joined
}

/** Detect absolute paths, NUL bytes, or `..` traversal escaping the workspace. */
export function isPathEscape(inputPath: string): boolean {
  if (inputPath.length === 0 || inputPath.includes("\0")) return true
  const slash = inputPath.replaceAll("\\", "/")
  if (slash.startsWith("/") || /^[A-Za-z]:\//.test(slash)) return true
  const segments = slash.split("/")
  let depth = 0
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      depth -= 1
      if (depth < 0) return true
    } else {
      depth += 1
    }
  }
  return false
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch
}

/** Compile a glob pattern supporting `**`, `*`, and `?` into a RegExp. */
export function globToRegExp(pattern: string, caseInsensitive = false): RegExp {
  let regex = "^"
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i] ?? ""
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?"
          i += 3
        } else {
          regex += ".*"
          i += 2
        }
      } else {
        regex += "[^/]*"
        i += 1
      }
    } else if (ch === "?") {
      regex += "[^/]"
      i += 1
    } else {
      regex += escapeRegexChar(ch)
      i += 1
    }
  }
  regex += "$"
  return new RegExp(regex, caseInsensitive ? "i" : "")
}

/**
 * Match a normalized workspace-relative path against a red-line pattern:
 * - Patterns without `/` match either the full path OR the file basename (so
 *   `Cargo.lock` matches both `Cargo.lock` and `crates/core/Cargo.lock`).
 * - Patterns ending in `/**` match the directory itself and anything nested
 *   under it at root or any parent directory (e.g. `secrets/**` matches
 *   `secrets/a` and `pkg/secrets/a`).
 * - Other slash-bearing patterns (e.g. `script/install-local.*`) match against
 *   the full normalized relative path.
 */
export function matchGlob(relPath: string, pattern: string, caseInsensitive = false): boolean {
  const normalized = normalizeRelPath(relPath)
  const normPattern = normalizeRelPath(pattern)

  if (normPattern.endsWith("/**")) {
    const prefix = normPattern.slice(0, -3)
    const dirRe = globToRegExp(prefix, caseInsensitive)
    const nestedRe = globToRegExp(`${prefix}/**`, caseInsensitive)
    if (dirRe.test(normalized) || nestedRe.test(normalized)) return true
    if (!prefix.includes("/")) {
      const deepRe = globToRegExp(`**/${prefix}/**`, caseInsensitive)
      const deepDirRe = globToRegExp(`**/${prefix}`, caseInsensitive)
      return deepRe.test(normalized) || deepDirRe.test(normalized)
    }
    return false
  }

  const fullRe = globToRegExp(normPattern, caseInsensitive)
  if (fullRe.test(normalized)) return true

  if (!normPattern.includes("/")) {
    const basename = normalized.split("/").pop() ?? normalized
    return fullRe.test(basename)
  }

  return false
}

/** Test whether a workspace-relative path hits any polyglot red-line rule. */
export function matchRedline(inputPath: string): RedlineMatch {
  const normalizedPath = normalizeRelPath(inputPath)
  if (isPathEscape(inputPath)) {
    return {
      matched: true,
      normalizedPath,
      category: "out-of-workspace",
      pattern: "<out-of-workspace>",
      reason: "path escapes workspace or is absolute/invalid",
    }
  }

  for (const category of REDLINE_CATEGORIES) {
    for (const pattern of category.patterns) {
      if (matchGlob(normalizedPath, pattern, category.caseInsensitive === true)) {
        return {
          matched: true,
          normalizedPath,
          category: category.id,
          pattern,
          reason: `matches red-line category "${category.label}" (${pattern})`,
        }
      }
    }
  }

  return { matched: false, normalizedPath }
}

export interface WorkspacePathCheck {
  readonly ok: boolean
  readonly relPath: string
  readonly absPath: string
  readonly reason?: string
}

function isWithinRoot(realRoot: string, candidate: string, allowEqual: boolean): boolean {
  const rel = relative(realRoot, candidate)
  if (rel === "") return allowEqual
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    return false
  }
  return true
}

function checkNearestExistingAncestor(realRoot: string, startPath: string): string | null {
  let cursor = startPath
  for (;;) {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(cursor)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        const parent = dirname(cursor)
        if (parent === cursor) return `no existing ancestor inside workspace for "${startPath}"`
        cursor = parent
        continue
      }
      return `cannot inspect ancestor "${cursor}": ${error instanceof Error ? error.message : String(error)}`
    }

    let real: string
    try {
      real = realpathSync(cursor)
    } catch (realErr) {
      return stat.isSymbolicLink()
        ? `ancestor symlink "${cursor}" is dangling or unresolvable`
        : `cannot resolve ancestor "${cursor}": ${realErr instanceof Error ? realErr.message : String(realErr)}`
    }

    if (!isWithinRoot(realRoot, real, true)) {
      return stat.isSymbolicLink()
        ? `ancestor symlink "${cursor}" resolves outside workspace`
        : `ancestor "${cursor}" resolves outside workspace`
    }
    return null
  }
}

function verifyDanglingSymlinkChain(realRoot: string, symlinkPath: string): string | null {
  let current = symlinkPath
  const MAX_HOPS = 40
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const parentErr = checkNearestExistingAncestor(realRoot, dirname(current))
    if (parentErr !== null) return parentErr

    let targetRaw: string
    try {
      targetRaw = readlinkSync(current)
    } catch (error) {
      return `cannot read symlink "${current}": ${error instanceof Error ? error.message : String(error)}`
    }

    const nextPath = isAbsolute(targetRaw)
      ? resolve(targetRaw)
      : resolve(dirname(current), targetRaw)
    if (!isWithinRoot(realRoot, nextPath, false)) {
      return `symlink "${symlinkPath}" targets "${targetRaw}" outside workspace`
    }

    try {
      const nextStat = lstatSync(nextPath)
      if (nextStat.isSymbolicLink()) {
        current = nextPath
        continue
      }
      const realTarget = realpathSync(nextPath)
      if (!isWithinRoot(realRoot, realTarget, false)) {
        return `symlink "${symlinkPath}" resolves outside workspace`
      }
      return null
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        return checkNearestExistingAncestor(realRoot, dirname(nextPath))
      }
      return `cannot inspect symlink target "${nextPath}": ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return `symlink chain at "${symlinkPath}" exceeded maximum hop limit`
}

/**
 * Resolve `inputPath` strictly inside `workspace`, checking lexical containment,
 * realpath containment (including intermediate symlinked directories), and
 * dangling-symlink target containment (fail-closed).
 */
export function resolveWorkspacePath(workspace: string, inputPath: string): WorkspacePathCheck {
  if (inputPath.length === 0 || inputPath.includes("\0")) {
    return {
      ok: false,
      relPath: "",
      absPath: "",
      reason: "empty or NUL-bearing path",
    }
  }

  let realWorkspace: string
  try {
    realWorkspace = realpathSync(resolve(workspace))
  } catch {
    realWorkspace = resolve(workspace)
  }

  const candidateAbs = isAbsolute(inputPath)
    ? resolve(inputPath)
    : resolve(realWorkspace, inputPath)
  const rel = relative(realWorkspace, candidateAbs)
  if (!isWithinRoot(realWorkspace, candidateAbs, false)) {
    return {
      ok: false,
      relPath: normalizeRelPath(inputPath),
      absPath: candidateAbs,
      reason: `path "${inputPath}" resolves outside workspace "${realWorkspace}"`,
    }
  }

  try {
    const stat = lstatSync(candidateAbs)
    try {
      const realTarget = realpathSync(candidateAbs)
      if (!isWithinRoot(realWorkspace, realTarget, false)) {
        return {
          ok: false,
          relPath: normalizeRelPath(rel),
          absPath: candidateAbs,
          reason: `path "${inputPath}" resolves via symlink to "${realTarget}" outside workspace`,
        }
      }
    } catch (realErr) {
      if (!stat.isSymbolicLink()) {
        return {
          ok: false,
          relPath: normalizeRelPath(rel),
          absPath: candidateAbs,
          reason: `cannot resolve realpath for "${inputPath}": ${realErr instanceof Error ? realErr.message : String(realErr)}`,
        }
      }
      const chainErr = verifyDanglingSymlinkChain(realWorkspace, candidateAbs)
      if (chainErr !== null) {
        return {
          ok: false,
          relPath: normalizeRelPath(rel),
          absPath: candidateAbs,
          reason: chainErr,
        }
      }
    }
  } catch (statErr) {
    const code = (statErr as NodeJS.ErrnoException).code
    if (code !== "ENOENT") {
      return {
        ok: false,
        relPath: normalizeRelPath(rel),
        absPath: candidateAbs,
        reason: `cannot inspect "${inputPath}": ${statErr instanceof Error ? statErr.message : String(statErr)}`,
      }
    }
    const ancestorErr = checkNearestExistingAncestor(realWorkspace, dirname(candidateAbs))
    if (ancestorErr !== null) {
      return {
        ok: false,
        relPath: normalizeRelPath(rel),
        absPath: candidateAbs,
        reason: ancestorErr,
      }
    }
  }

  return {
    ok: true,
    relPath: normalizeRelPath(rel),
    absPath: candidateAbs,
  }
}

/** Format the verbatim polyglot red-line SSOT list for reviewer dispatches. */
export function formatRedlineList(): string {
  const lines: string[] = [
    "# Polyglot Red-Line SSOT (janus-milestone redline-list)",
  ]
  for (const category of REDLINE_CATEGORIES) {
    lines.push(`- ${category.label}: ${category.patterns.join(", ")}`)
  }
  lines.push(
    "- Additional mechanical blocks: pre-existing dirty or untracked files, symlinks / mode changes, hand-edited generated outputs, and out-of-workspace / path-escape paths",
  )
  return lines.join("\n")
}
