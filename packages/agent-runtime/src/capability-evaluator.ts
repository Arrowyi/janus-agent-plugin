import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import {
  LEAF_DISPATCH_DENY,
  ROLE_CAPABILITY_INTENTS,
  resolveCapabilityDirPatterns,
  resolveCapabilityTargetPatterns,
  type AgentRoleKey,
  type CapabilityEffect,
  type CapabilityResolveContext,
  type RoleCapabilityIntent,
} from "./role-specs.ts"

/**
 * Host-neutral capability evaluation.
 *
 * A host compiles a role's `RoleCapabilityIntent` into its own ordered rule
 * array (the OpenCode adapter does this in `compileOpencodePermissions`). This
 * module is the symmetric reader: it evaluates a single tool invocation against
 * the same intent with the same last-match-wins glob semantics, so a host that
 * has no native permission engine (a native/shell-capable adapter gating tool
 * calls through a hook) can decide allow/deny/ask without importing a host
 * compiler.
 *
 * The evaluator is host-neutral by construction. Its only privileged-path
 * surface mirrors the intent (the journal state dir); a host with additional
 * host-specific privileged directories passes them through `privilegedPaths` at
 * call time. That keeps every host literal in the adapter, never here.
 *
 * Slash behavior: the pattern `*` matches across `/` (the host glob semantics
 * the adapter compiler assumes; tagged `inferred` in the design record OQ2b).
 */

/** The coarse access class a role's workspace-edit intent implies. */
export type AccessProfile = "read-only" | "scoped-write" | "full-write"

/** One resolved capability effect the evaluator answers with. */
export type CapabilityDecision = "allow" | "deny" | "ask"

/** The result of evaluating one invocation against a role's intent. */
export interface CapabilityEvaluation {
  readonly effect: CapabilityDecision
  /** A short, human-readable explanation of the deciding rule. */
  readonly reason: string
}

/** The invocation a host asks about: a capability action plus an optional target. */
export interface CapabilityInvocation {
  /** The capability action name (e.g. `edit`, `read`, `shell`, a plugin tool). */
  readonly tool: string
  /** The concrete target (a path or a shell command); defaults to the wildcard `*`. */
  readonly pattern?: string
  /** Workspace directory used to expand session-relative targets; defaults to `ctx.directory`. */
  readonly directory?: string
}

/**
 * Evaluation context. Extends the compiler's resolve context with additive
 * host extensions: the built-in privileged surface is the journal state dir
 * carried by the intent, and any host-specific privileged directory (supplied
 * by the adapter) is denied on top; `hostReadOnlyExceptions` then re-opens
 * read-only holes through those denies for host runtime spill paths. The
 * adapter owns which patterns are safe to pass (it must never pass one that
 * overlaps a journal or config root).
 */
export interface CapabilityEvalContext extends CapabilityResolveContext {
  readonly privilegedPaths?: readonly string[]
  readonly hostReadOnlyExceptions?: readonly string[]
}

/** Stricter containment modes; both default off (plain open-path containment). */
export interface PathContainmentOptions {
  /** The root itself never counts as inside; only `<root>/<non-empty-subpath>` does. */
  readonly requireStrictChild?: boolean
  /**
   * Directory-entry semantics (what `rm` unlinks): symlinks above the root
   * resolve, but the root and every existing component below it down to the
   * target's parent must be real directories (any non-`ENOENT` stat error
   * fails closed), and the target itself is not followed unless it ends with
   * `/` (then it must be a real directory too). A `.` or `..` segment in the
   * target fails closed. A missing root is canonicalized through its deepest
   * existing ancestor, and so is the target.
   */
  readonly checkIntermediateSymlinksFromRoot?: boolean
}

/** Where one target sits relative to a root, lexically and after symlink resolution. */
export interface PathContainment {
  /** `resolve(root, target)`: normalized, symlinks untouched. */
  readonly lexical: string
  /**
   * The path the OS would open: segments walked left to right, symlinks
   * (dangling ones included) resolved before any `..` applies, missing tail
   * segments appended. `undefined` when resolution failed (symlink loop, `..`
   * past a missing segment, unreadable component), which callers must treat as
   * external.
   */
  readonly real: string | undefined
  readonly lexicalInside: boolean
  readonly realInside: boolean
  /** The effective verdict: the resolved target lands under the resolved root. */
  readonly inside: boolean
}

const MAX_SYMLINK_HOPS = 40

/** True for a Windows drive-letter absolute path (`X:/...` or `X:\...`). */
function isDrivePath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path)
}

/** True for a POSIX or Windows drive-letter absolute path. */
function isAbsoluteAnyPath(path: string): boolean {
  return path.startsWith("/") || isDrivePath(path)
}

/** Convert backslashes to forward slashes. */
function toForwardSlashes(path: string): string {
  return path.replace(/\\/g, "/")
}

/** Lowercase a leading Windows drive letter; the rest of the path stays untouched. */
function lowercaseDrive(path: string): string {
  return /^[a-zA-Z]:/.test(path) ? `${path[0]!.toLowerCase()}${path.slice(1)}` : path
}

/** Comparison form: forward slashes with a case-insensitive drive letter. */
function comparablePath(path: string): string {
  return lowercaseDrive(toForwardSlashes(path))
}

function isWithin(path: string, root: string): boolean {
  const candidate = comparablePath(path)
  const base = comparablePath(root)
  if (candidate === base) return true
  const prefix = base.endsWith("/") ? base : `${base}/`
  return candidate.startsWith(prefix)
}

function sameContainmentPath(first: string, second: string): boolean {
  return comparablePath(first) === comparablePath(second)
}

/**
 * Normalize a Windows drive-letter path lexically: forward slashes, `.` and
 * `..` collapsed without escaping the drive root (`X:/`).
 */
function normalizeDrivePath(path: string): string {
  const slashes = toForwardSlashes(path)
  const drive = slashes.slice(0, 2)
  const segments: string[] = []
  for (const segment of slashes.slice(2).split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `${drive}/${segments.join("/")}`
}

/** Lexical `resolve` that recognizes drive-letter paths without a POSIX cwd prefix. */
function resolveLexicalPath(target: string, base?: string): string {
  if (isDrivePath(target)) return normalizeDrivePath(target)
  if (base !== undefined && isDrivePath(base)) {
    if (target.startsWith("/")) return normalizeDrivePath(`${base.slice(0, 2)}/${target.replace(/^\/+/, "")}`)
    return normalizeDrivePath(`${base.replace(/\/+$/, "")}/${target}`)
  }
  return base === undefined ? resolve(target) : resolve(base, target)
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined
}

function pathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter((segment) => segment.length > 0)
}

/** Split an absolute path into its base (`/` or `X:/`) and the segments below it. */
function parseOsPath(path: string): { readonly base: string; readonly segments: string[] } {
  if (isDrivePath(path)) return { base: `${path.slice(0, 2)}/`, segments: pathSegments(path).slice(1) }
  return { base: sep, segments: pathSegments(path) }
}

/** Parent of an OS path, keeping a drive root (`X:/`) stable. */
function osParent(current: string): string {
  if (isDrivePath(current)) {
    const normalized = toForwardSlashes(current)
    const root = `${normalized.slice(0, 2)}/`
    if (normalized === root) return root
    const lastSlash = normalized.lastIndexOf("/")
    return lastSlash <= root.length - 1 ? root : normalized.slice(0, lastSlash)
  }
  return dirname(current)
}

/** Append one segment to an OS path, keeping drive paths forward-slashed. */
function osAppend(current: string, segment: string): string {
  if (isDrivePath(current)) return `${toForwardSlashes(current).replace(/\/+$/, "")}/${segment}`
  return join(current, segment)
}

/**
 * Resolve an absolute, uncollapsed path the way the OS opens it: walk the
 * segments left to right, replacing each symlink by its target (relative
 * targets resolve against the already-resolved containing directory) before a
 * following `..` applies. Once a segment is missing, the rest is appended
 * verbatim; a `..` after that point, a symlink loop, or any error other than
 * "does not exist" yields `undefined` (fail-closed). Drive-letter paths keep
 * their drive root (`X:/...`) instead of acquiring a POSIX root or cwd.
 */
function resolveOsPath(path: string): string | undefined {
  const parsed = parseOsPath(path)
  const pending = [...parsed.segments].reverse()
  let current: string = parsed.base
  let missing = false
  let hops = 0
  while (pending.length > 0) {
    const segment = pending.pop() as string
    if (segment === ".") continue
    if (segment === "..") {
      if (missing) return undefined
      current = osParent(current)
      continue
    }
    const next = osAppend(current, segment)
    if (missing) {
      current = next
      continue
    }
    let isLink: boolean
    try {
      isLink = lstatSync(next).isSymbolicLink()
    } catch (error) {
      const code = errorCode(error)
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined
      missing = true
      current = next
      continue
    }
    if (!isLink) {
      current = next
      continue
    }
    hops += 1
    if (hops > MAX_SYMLINK_HOPS) return undefined
    let linkTarget: string
    try {
      linkTarget = readlinkSync(next)
    } catch {
      return undefined
    }
    if (isAbsolute(linkTarget) || isDrivePath(linkTarget)) {
      const linkParts = parseOsPath(linkTarget)
      current = linkParts.base
      pending.push(...[...linkParts.segments].reverse())
    } else {
      pending.push(...pathSegments(linkTarget).reverse())
    }
  }
  return current
}

/**
 * Decide whether `target` lands inside `root`. The lexical form is
 * `resolve`-normalized; the real form walks the uncollapsed path through
 * every symlink (see `resolveOsPath`), so a symlink inside the root that
 * points elsewhere — including via `link/../x` or a relative dangling link —
 * counts as external, while an alias spelling of the same tree (macOS `/var`
 * vs `/private/var`, `/tmp` vs `/private/tmp`) does not.
 */
export function resolvePathContainment(
  target: string,
  root: string,
  opts: PathContainmentOptions = {},
): PathContainment {
  const strict = opts.requireStrictChild === true
  if (opts.checkIntermediateSymlinksFromRoot === true) return resolveEntryContainment(target, root, strict)
  const lexicalRoot = resolveLexicalPath(root)
  const lexical = resolveLexicalPath(target, lexicalRoot)
  const lexicalInside = isWithin(lexical, lexicalRoot) && !(strict && sameContainmentPath(lexical, lexicalRoot))
  const uncollapsedRoot = isAbsoluteAnyPath(root) ? root : `${process.cwd()}${sep}${root}`
  const uncollapsed = isAbsoluteAnyPath(target) ? target : `${uncollapsedRoot}${sep}${target}`
  const real = resolveOsPath(uncollapsed)
  const realRoot = resolveOsPath(uncollapsedRoot)
  const realInside =
    real !== undefined &&
    realRoot !== undefined &&
    isWithin(real, realRoot) &&
    !(strict && sameContainmentPath(real, realRoot))
  return { lexical, real, lexicalInside, realInside, inside: realInside }
}

/**
 * The target's path below the root, found by the first ancestor named like the
 * root whose parent resolves to the root's resolved parent (so `/tmp/x` and
 * `/private/tmp/x` both locate a `/tmp` root). `undefined` when no ancestor
 * qualifies.
 */
function pathBelowRoot(lexical: string, rootName: string, realRootParent: string): string | undefined {
  const segments = pathSegments(lexical)
  for (let index = 0; index < segments.length; index += 1) {
    if (segments[index] !== rootName) continue
    if (resolveOsPath(`${sep}${segments.slice(0, index).join(sep)}`) !== realRootParent) continue
    return segments.slice(index + 1).join(sep)
  }
  return undefined
}

/** True when no existing component of `chain` is a symlink; non-`ENOENT` stat errors fail closed. */
function chainHasNoSymlink(chain: readonly string[]): boolean {
  for (const path of chain) {
    try {
      if (lstatSync(path).isSymbolicLink()) return false
    } catch (error) {
      if (errorCode(error) === "ENOENT") return true
      return false
    }
  }
  return true
}

/** `resolvePathContainment` under `checkIntermediateSymlinksFromRoot` (see the option). */
function resolveEntryContainment(target: string, root: string, strict: boolean): PathContainment {
  const lexicalRoot = resolve(root)
  const lexical = resolve(lexicalRoot, target)
  const outside: PathContainment = { lexical, real: undefined, lexicalInside: false, realInside: false, inside: false }
  const rootName = basename(lexicalRoot)
  const targetSegments = pathSegments(target)
  if (rootName === "" || targetSegments.includes("..") || targetSegments.includes(".")) return outside
  const realRootParent = resolveOsPath(dirname(lexicalRoot))
  if (realRootParent === undefined) return outside
  const below = pathBelowRoot(lexical, rootName, realRootParent)
  if (below === undefined || (strict && below === "")) return outside

  const effectiveRoot = join(realRootParent, rootName)
  const followsEntry = /[\\/]$/.test(target)
  const parentSegments = followsEntry ? pathSegments(below) : pathSegments(below).slice(0, -1)
  const chain = [effectiveRoot, ...parentSegments.map((_, index) => join(effectiveRoot, ...parentSegments.slice(0, index + 1)))]
  if (below === "") {
    const realInside = chainHasNoSymlink(chain)
    return { lexical, real: effectiveRoot, lexicalInside: true, realInside, inside: realInside }
  }
  const entry = join(effectiveRoot, below)
  const realParent = chainHasNoSymlink(chain) ? resolveOsPath(dirname(entry)) : undefined
  const real = realParent === undefined ? undefined : join(realParent, basename(entry))
  const realInside = realParent !== undefined && isWithin(realParent, effectiveRoot)
  return { lexical, real, lexicalInside: true, realInside, inside: realInside }
}

/** The compiled form of one ordered rule. Resource patterns are already expanded. */
export interface CompiledCapabilityRule {
  readonly action: string
  readonly resource: string
  readonly effect: CapabilityDecision
}

/**
 * Derive the coarse access profile from the workspace-edit intent: an
 * allow/inherit baseline is full write; a deny/ask baseline with at least one
 * allowed scoped exception is scoped write; otherwise read-only.
 */
export function deriveAccessProfile(intent: RoleCapabilityIntent): AccessProfile {
  const baseline = intent.workspaceEdit.effect
  const hasAllowedScope = (intent.workspaceEdit.rules ?? []).some((rule) => rule.effect === "allow")
  if (baseline === "allow" || baseline === "inherit") return "full-write"
  if (hasAllowedScope) return "scoped-write"
  return "read-only"
}

/**
 * Expand one resource pattern into the forms a host evaluates: an absolute
 * pattern inside the worktree is paired with its session-relative form (relative
 * first), an absolute pattern outside the worktree stays absolute-only, and a
 * relative pattern is paired with its absolute form. Mirrors the adapter
 * compiler so both surfaces see the same resource set.
 */
function resourceForms(pattern: string, directory: string): string[] {
  if (pattern === "*") return ["*"]
  const absolute = pattern.startsWith("/") || isDrivePath(pattern)
  if (absolute) {
    const relativeForm = relative(directory, pattern)
    if (relativeForm !== "" && !relativeForm.startsWith("..") && !isDrivePath(relativeForm)) {
      return [relativeForm, pattern]
    }
    return [pattern]
  }
  const companion = isDrivePath(directory)
    ? `${toForwardSlashes(directory).replace(/\/+$/, "")}/${toForwardSlashes(pattern)}`
    : `${resolve(directory)}/${pattern}`
  return [pattern, companion]
}

/**
 * Derive the literal directory prefix from a privileged-path glob so a shell
 * command that merely mentions that directory can be matched as a substring
 * (`*<prefix>*`). A trailing `/**`, `/*`, `*`, or `/` is stripped; a path with
 * no trailing wildcard is used as-is.
 */
function privilegedPathPrefix(pattern: string): string {
  const stripped = pattern.replace(/\/\*\*$/, "").replace(/\/\*$/, "").replace(/\*$/, "")
  const trimmed = stripped.length > 1 ? stripped.replace(/\/+$/, "") : stripped
  return trimmed.length > 0 ? trimmed : pattern
}

/** Normalize a directory-root spelling: forward slashes, no trailing slash except `/` and `X:/`. */
function normalizeRootSpelling(root: string): string {
  const slashes = toForwardSlashes(root)
  if (/^[a-zA-Z]:\/*$/.test(slashes)) return `${slashes.slice(0, 2)}/`
  const stripped = slashes.replace(/\/+$/, "")
  return stripped === "" ? "/" : stripped
}

/** The root of a `<root>/**` directory grant pattern, or `undefined` when the pattern is not that shape. */
function dirGrantRoot(pattern: string): string | undefined {
  const slashes = toForwardSlashes(pattern)
  if (!slashes.endsWith("/**")) return undefined
  const raw = slashes.slice(0, -3)
  return normalizeRootSpelling(raw === "" ? "/" : raw)
}

/** Canonical form for workspace coverage: forward slashes, safe realpath, lowercase drive letter. */
function canonicalPath(path: string): string {
  let normalized = toForwardSlashes(path)
  try {
    normalized = toForwardSlashes(realpathSync(path))
  } catch {
    // Unresolved paths keep their normalized lexical spelling.
  }
  normalized = lowercaseDrive(normalized)
  if (/^[a-z]:\/+$/.test(normalized)) return `${normalized.slice(0, 2)}/`
  const stripped = normalized.replace(/\/+$/, "")
  return stripped === "" ? "/" : stripped
}

/** True when `pathCanon` is equal to or a strict descendant of `rootCanon`. */
function canonicalCovers(rootCanon: string, pathCanon: string): boolean {
  if (pathCanon === rootCanon) return true
  const prefix = rootCanon.endsWith("/") ? rootCanon : `${rootCanon}/`
  return pathCanon.startsWith(prefix)
}

/** The suffix of `pathCanon` below `rootCanon` (empty when equal), or `undefined` when not covered. */
function canonicalRelativeSuffix(rootCanon: string, pathCanon: string): string | undefined {
  if (pathCanon === rootCanon) return ""
  const prefix = rootCanon.endsWith("/") ? rootCanon : `${rootCanon}/`
  return pathCanon.startsWith(prefix) ? pathCanon.slice(prefix.length) : undefined
}

/** Build `<root>/<suffix>/**` without producing a double slash when suffix is empty or root ends in `/`. */
function appendRootPattern(root: string, suffix: string): string {
  const stripped = normalizeRootSpelling(root).replace(/\/+$/, "")
  const middle = suffix === "" ? "" : `/${suffix}`
  return `${stripped}${middle}/**`
}

/** A drive-letter resource emits both letter cases; other resources emit once. */
function driveCaseVariants(resource: string): string[] {
  if (!/^[a-zA-Z]:\//.test(resource)) return [resource]
  const toggledCase = resource[0]!.toLowerCase() === resource[0] ? resource[0]!.toUpperCase() : resource[0]!.toLowerCase()
  return [resource, `${toggledCase}${resource.slice(1)}`]
}

/** True when `resourceForms` pairs `pattern` with the bare `"**"` session-relative form. */
function pairsBareSessionWildcard(pattern: string, directory: string): boolean {
  if (pattern === "*") return false
  if (!pattern.startsWith("/") && !isDrivePath(pattern)) return false
  const directoryForm = isDrivePath(directory) ? normalizeDrivePath(directory) : directory
  const patternForm = isDrivePath(pattern) ? normalizeDrivePath(pattern) : toForwardSlashes(pattern)
  return toForwardSlashes(relative(directoryForm, patternForm)) === "**"
}

/**
 * The absolute edit-protection resources for a workspace a restrictive role
 * must not re-open through an ancestor directory grant: both workspace-root
 * spellings plus every covering grant root rebased onto the workspace subtree.
 */
function workspaceProtectionResources(
  directory: string,
  coveringRoots: readonly string[],
  workspaceCanon: string,
): string[] {
  const resources: string[] = []
  const seen = new Set<string>()
  const add = (root: string, suffix: string): void => {
    for (const resource of driveCaseVariants(appendRootPattern(root, suffix))) {
      if (seen.has(resource)) continue
      seen.add(resource)
      resources.push(resource)
    }
  }
  add(directory, "")
  try {
    add(realpathSync(directory), "")
  } catch {
    // An unresolvable workspace root contributes only its lexical spelling.
  }
  for (const root of coveringRoots) {
    const suffix = canonicalRelativeSuffix(canonicalPath(root), workspaceCanon)
    if (suffix === undefined) continue
    add(root, suffix)
  }
  return resources
}

/** Compile one intent into an ordered (action, resource, effect) rule list. */
function compileCapabilityRules(
  intent: RoleCapabilityIntent,
  ctx: CapabilityEvalContext,
): CompiledCapabilityRule[] {
  const rules: CompiledCapabilityRule[] = []
  const push = (action: string, resource: string, effect: CapabilityEffect): void => {
    if (effect === "inherit") return
    rules.push({ action, resource, effect })
  }

  // 1. Workspace edit baseline + scoped exceptions.
  push("edit", "*", intent.workspaceEdit.effect)
  for (const rule of intent.workspaceEdit.rules ?? []) {
    for (const pattern of resolveCapabilityTargetPatterns(rule.target, ctx)) {
      for (const form of resourceForms(pattern, ctx.directory)) push("edit", form, rule.effect)
    }
  }

  // 2. External baseline + per-directory grants (external_directory/read/edit).
  // A restrictive role whose workspace is covered by an edit-allowed ancestor
  // grant gets absolute workspace protection emitted right after that grant.
  push("external_directory", "*", intent.external.effect)
  const restrictiveWorkspace = intent.workspaceEdit.effect === "deny" || intent.workspaceEdit.effect === "ask"
  const workspaceCanon = restrictiveWorkspace ? canonicalPath(ctx.directory) : ""
  const coveringRoots: string[] = []
  if (restrictiveWorkspace) {
    for (const grant of intent.external.grants ?? []) {
      if (grant.edit !== "allow") continue
      for (const pattern of resolveCapabilityDirPatterns(grant.dir, ctx)) {
        const root = dirGrantRoot(pattern)
        if (root === undefined) continue
        if (!canonicalCovers(canonicalPath(root), workspaceCanon)) continue
        if (!coveringRoots.includes(root)) coveringRoots.push(root)
      }
    }
  }
  let workspaceProtected = false
  for (const grant of intent.external.grants ?? []) {
    const patterns = resolveCapabilityDirPatterns(grant.dir, ctx)
    const grantTriggersProtection =
      restrictiveWorkspace &&
      grant.edit === "allow" &&
      patterns.some((pattern) => {
        const root = dirGrantRoot(pattern)
        return root !== undefined && canonicalCovers(canonicalPath(root), workspaceCanon)
      })
    for (const pattern of patterns) {
      const forms = resourceForms(pattern, ctx.directory)
      const suppressBareEdit =
        restrictiveWorkspace && grant.edit === "allow" && pairsBareSessionWildcard(pattern, ctx.directory)
      for (const form of forms) {
        push("external_directory", form, grant.externalDirectory)
        push("read", form, grant.read)
        if (suppressBareEdit && !isAbsoluteAnyPath(form)) continue
        push("edit", form, grant.edit)
      }
    }
    if (grantTriggersProtection && !workspaceProtected) {
      workspaceProtected = true
      for (const resource of workspaceProtectionResources(ctx.directory, coveringRoots, workspaceCanon)) {
        push("edit", resource, intent.workspaceEdit.effect)
      }
      // Re-emit declared inside-worktree exceptions so they stay allowed.
      for (const rule of intent.workspaceEdit.rules ?? []) {
        for (const pattern of resolveCapabilityTargetPatterns(rule.target, ctx)) {
          for (const form of resourceForms(pattern, ctx.directory)) push("edit", form, rule.effect)
        }
      }
    }
  }

  // 3. Shell baseline + literal exceptions (never path-expanded).
  push("shell", "*", intent.shell.effect)
  for (const rule of intent.shell.rules ?? []) {
    for (const pattern of resolveCapabilityTargetPatterns(rule.target, ctx)) {
      push("shell", pattern, rule.effect)
    }
  }

  // 4. Subagent + the web-access family (webfetch + websearch).
  push("subagent", "*", intent.subagent)
  push("webfetch", "*", intent.webfetch)
  push("websearch", "*", intent.webfetch)

  // 5. The seven plugin dispatch/config/provider-key tools.
  for (const toolName of Object.keys(LEAF_DISPATCH_DENY)) push(toolName, "*", intent.dispatch)

  // 6. Both MCP tool-name forms.
  push("janus-memory_*", "*", intent.memory)
  push("janus_memory_*", "*", intent.memory)

  // 7. The trailing journal-dir denies (last, on all three path actions).
  for (const pattern of resolveCapabilityDirPatterns(intent.journal.dir, ctx)) {
    for (const form of resourceForms(pattern, ctx.directory)) {
      push("external_directory", form, intent.journal.externalDirectory)
      push("read", form, intent.journal.read)
      push("edit", form, intent.journal.edit)
    }
  }

  // 8. Adapter-supplied privileged paths (host-specific extension), additive
  // denies on all path actions and on shell commands that name the directory.
  // Absent when the host supplies none, so the default output stays byte-equal
  // to the intent's compiled surface (parity runs on the default ctx).
  for (const pattern of ctx.privilegedPaths ?? []) {
    for (const form of resourceForms(pattern, ctx.directory)) {
      rules.push({ action: "external_directory", resource: form, effect: "deny" })
      rules.push({ action: "read", resource: form, effect: "deny" })
      rules.push({ action: "edit", resource: form, effect: "deny" })
    }
    // Shell: a command whose text names the privileged directory is denied.
    // Appended last so it overrides the shell allow baseline by last-match-wins;
    // this is the LLM-error guardrail, not an OS sandbox.
    const prefix = privilegedPathPrefix(pattern)
    rules.push({ action: "shell", resource: `*${prefix}*`, effect: "deny" })
  }

  // 9. Adapter-supplied host read-only exceptions: appended after the
  // privileged denies so they re-open reads (never edits) by last-match-wins.
  for (const pattern of ctx.hostReadOnlyExceptions ?? []) {
    for (const form of resourceForms(pattern, ctx.directory)) {
      rules.push({ action: "external_directory", resource: form, effect: "allow" })
      rules.push({ action: "read", resource: form, effect: "allow" })
      rules.push({ action: "edit", resource: form, effect: "deny" })
    }
  }

  return rules
}

/**
 * Compile one role's intent into the same ordered (action, resource, effect)
 * rule array the host adapter compiles. Exposed so the parity test can assert
 * exact array equality against `compileOpencodePermissions`; the evaluation
 * path uses it internally.
 */
export function compileRoleCapabilityRules(
  role: AgentRoleKey,
  ctx: CapabilityEvalContext,
): readonly CompiledCapabilityRule[] {
  return compileCapabilityRules(ROLE_CAPABILITY_INTENTS[role], ctx)
}

/**
 * The capability action vocabulary the intent can compile to. A tool name
 * outside this set (and outside the role's own compiled actions) is an unmapped
 * host tool: allowed under a full-write profile, denied under read-only/scoped.
 */
const CAPABILITY_ACTION_PATTERNS: readonly string[] = [
  "edit",
  "read",
  "external_directory",
  "shell",
  "subagent",
  "webfetch",
  "websearch",
  ...Object.keys(LEAF_DISPATCH_DENY),
  "janus-memory_*",
  "janus_memory_*",
]

function escapeAndGlob(pattern: string): RegExp {
  // `*` matches across `/` and newlines; every other regex metacharacter is literal.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`, "s")
}

function globMatches(pattern: string, value: string): boolean {
  return escapeAndGlob(pattern).test(value)
}

function isKnownAction(tool: string): boolean {
  return CAPABILITY_ACTION_PATTERNS.some((pattern) => globMatches(pattern, tool))
}

/** True when the invocation target (in either path form) matches the rule resource. */
function resourceMatches(
  ruleResource: string,
  invocationPattern: string,
  directory: string,
  normalizeBackslashes = false,
): boolean {
  const resource = normalizeBackslashes ? toForwardSlashes(ruleResource) : ruleResource
  return resourceForms(invocationPattern, directory).some((form) =>
    globMatches(resource, normalizeBackslashes ? toForwardSlashes(form) : form),
  )
}

const DECISION_SEVERITY: Record<CapabilityDecision, number> = { allow: 0, ask: 1, deny: 2 }

function strictest(evaluations: readonly CapabilityEvaluation[]): CapabilityEvaluation {
  return evaluations.reduce((worst, next) =>
    DECISION_SEVERITY[next.effect] > DECISION_SEVERITY[worst.effect] ? next : worst,
  )
}

/** Last-match-wins scan of the compiled rules, then the baseline/unmapped fallback. */
function evaluateCompiledRules(
  intent: RoleCapabilityIntent,
  rules: readonly CompiledCapabilityRule[],
  tool: string,
  pattern: string,
  directory: string,
): CapabilityEvaluation {
  let matched: CompiledCapabilityRule | undefined
  const pathAction = tool === "edit" || tool === "read" || tool === "external_directory"
  for (const rule of rules) {
    if (!globMatches(rule.action, tool)) continue
    if (!resourceMatches(rule.resource, pattern, directory, pathAction)) continue
    matched = rule
  }

  if (matched !== undefined) {
    return {
      effect: matched.effect,
      reason: `${matched.action} ${matched.resource} => ${matched.effect} (last matching rule)`,
    }
  }

  if (isKnownAction(tool)) {
    return { effect: "allow", reason: `${tool} matched no rule; host baseline allows` }
  }

  const profile = deriveAccessProfile(intent)
  if (profile === "full-write") {
    return { effect: "allow", reason: `unmapped tool ${tool} allowed under full-write profile` }
  }
  return {
    effect: "deny",
    reason: `unmapped tool ${tool} denied under ${profile} profile`,
  }
}

/** The suffix of `path` below `root` (empty when equal), comparing drive letters case-insensitively. */
function relativeFromRoot(root: string, path: string): string | undefined {
  const comparableRoot = comparablePath(root)
  const comparableTarget = comparablePath(path)
  if (comparableTarget === comparableRoot) return ""
  const prefix = comparableRoot.endsWith("/") ? comparableRoot : `${comparableRoot}/`
  if (!comparableTarget.startsWith(prefix)) return undefined
  return toForwardSlashes(path).slice(prefix.length)
}

/**
 * Rebase a resolved real path into the `directory` spelling the compiled rules
 * use. Drive-letter directories are joined textually (`X:/...`), never through
 * POSIX `resolve`.
 */
function rebaseRealPath(real: string, directory: string): string | undefined {
  const absoluteDirectory = isAbsoluteAnyPath(directory) ? directory : resolve(directory)
  const realRoot = resolveOsPath(absoluteDirectory)
  if (realRoot === undefined) return undefined
  const suffix = relativeFromRoot(realRoot, real)
  if (suffix === undefined) return undefined
  if (isDrivePath(absoluteDirectory)) {
    const base = normalizeRootSpelling(absoluteDirectory)
    if (suffix === "") return base
    return `${base.endsWith("/") ? base : `${base}/`}${suffix}`
  }
  return join(resolve(absoluteDirectory), suffix)
}

/**
 * Rebased real-form evaluation for an internal target: when the containment
 * real form differs from the lexical absolute form, rebase it into the
 * `directory` spelling and keep the stricter verdict. Returns `undefined` when
 * the lexical-only evaluation already suffices. Never evaluates the raw real
 * form (rules are emitted in the `directory` spelling).
 */
function evaluateContainedRealForm(
  intent: RoleCapabilityIntent,
  rules: readonly CompiledCapabilityRule[],
  tool: string,
  pattern: string,
  directory: string,
  containment: PathContainment,
): CapabilityEvaluation | undefined {
  if (!containment.inside) return undefined
  if (containment.real === undefined || containment.real === containment.lexical) return undefined
  const lexical = evaluateCompiledRules(intent, rules, tool, pattern, directory)
  const rebased = rebaseRealPath(containment.real, directory)
  if (rebased === undefined) {
    return {
      effect: "deny",
      reason: `${tool} ${containment.lexical}: real path could not be rebased into the workspace spelling; denied fail-closed`,
    }
  }
  return strictest([lexical, evaluateCompiledRules(intent, rules, tool, rebased, directory)])
}

/**
 * A concrete `read`/`edit` target outside the workspace (lexically, or through
 * a symlink) must clear `external_directory` before the tool's own rules are
 * consulted. Both the lexical and the realpath spelling are evaluated and the
 * stricter effect wins (deny > ask > allow). An internal target whose real
 * form differs from its lexical spelling is additionally evaluated rebased
 * into the workspace spelling (see `evaluateContainedRealForm`); returns
 * `undefined` when the plain lexical evaluation already suffices.
 */
function evaluateExternalPathAccess(
  intent: RoleCapabilityIntent,
  rules: readonly CompiledCapabilityRule[],
  tool: string,
  pattern: string,
  directory: string,
): CapabilityEvaluation | undefined {
  const containment = resolvePathContainment(pattern, directory)
  if (containment.inside) {
    return evaluateContainedRealForm(intent, rules, tool, pattern, directory, containment)
  }
  if (containment.real === undefined) {
    return {
      effect: "deny",
      reason: `${tool} ${containment.lexical}: path could not be resolved for containment; denied fail-closed`,
    }
  }
  const forms = containment.real === containment.lexical ? [containment.lexical] : [containment.lexical, containment.real]
  const external = strictest(
    forms.map((form) => evaluateCompiledRules(intent, rules, "external_directory", form, directory)),
  )
  if (external.effect !== "allow") {
    return { effect: external.effect, reason: `external target ${forms.join(" -> ")}: ${external.reason}` }
  }
  return strictest(forms.map((form) => evaluateCompiledRules(intent, rules, tool, form, directory)))
}

/** Scanner result: the expected construct does not apply at this position. */
const NO_CONSTRUCT = -1

/** The separator width at `index` (`&&`, `||`, `|&`, `;`, `|`, `&`, newline), or 0; `>&`/`<&`/`&>` are redirections. */
function separatorLength(src: string, index: number, current: string): number {
  const char = src[index]
  const next = src[index + 1]
  if (char === "\n" || char === ";") return 1
  if (char === "|") return next === "|" || next === "&" ? 2 : 1
  if (char !== "&") return 0
  if (next === "&") return 2
  const previous = current[current.length - 1]
  if (next === ">" || previous === ">" || previous === "<") return 0
  return 1
}

/**
 * Scan a backtick body starting after the opening backtick: `\\`, `` \` ``,
 * `\$` (and `\"` inside double quotes) unescape, then the body is scanned as
 * a command of its own. Returns the index after the closing backtick.
 */
function scanBacktick(src: string, start: number, out: string[], inDoubleQuotes: boolean): number | undefined {
  let body = ""
  let index = start
  while (index < src.length) {
    const char = src[index] as string
    if (char === "\\") {
      const next = src[index + 1]
      if (next === undefined) return undefined
      const unescapes = next === "`" || next === "\\" || next === "$" || (inDoubleQuotes && next === '"')
      body += unescapes ? next : `${char}${next}`
      index += 2
      continue
    }
    if (char === "`") return scanCommand(body, 0, false, out) === undefined ? undefined : index + 1
    body += char
    index += 1
  }
  return undefined
}

/**
 * Scan an arithmetic body starting after `$((`, extracting nested `$(...)`
 * and backtick substitutions. Returns the index after the closing `))`, or
 * `NO_CONSTRUCT` when the parens close as `)` + something else (then the
 * construct is `$(` around a subshell).
 */
function scanArithmetic(src: string, start: number, out: string[]): number | undefined {
  let depth = 2
  let index = start
  while (index < src.length) {
    const char = src[index] as string
    if (char === "\\") {
      index += 2
      continue
    }
    const nested = char === "`" || (char === "$" && src[index + 1] === "(") || char === '"' || char === "'"
    if (nested) {
      const end = scanQuotedOrSubstitution(src, index, out)
      if (end === undefined) return undefined
      index = end
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") {
      depth -= 1
      if (depth === 0) return index + 1
      if (depth === 1 && src[index + 1] !== ")") return NO_CONSTRUCT
    }
    index += 1
  }
  return undefined
}

/** Scan `$(...)` or `$((...))` starting at the `$`. */
function scanDollarParen(src: string, start: number, out: string[]): number | undefined {
  if (src[start + 2] === "(") {
    const arithmetic = scanArithmetic(src, start + 3, out)
    if (arithmetic !== NO_CONSTRUCT) return arithmetic
  }
  return scanCommand(src, start + 2, true, out)
}

/** Scan a double-quoted string starting after the opening quote; substitutions inside are extracted. */
function scanDoubleQuoted(src: string, start: number, out: string[]): number | undefined {
  let index = start
  while (index < src.length) {
    const char = src[index] as string
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === '"') return index + 1
    if (char === "`" || (char === "$" && src[index + 1] === "(")) {
      const end = char === "`" ? scanBacktick(src, index + 1, out, true) : scanDollarParen(src, index, out)
      if (end === undefined) return undefined
      index = end
      continue
    }
    index += 1
  }
  return undefined
}

/**
 * Scan the quote or substitution starting at `start` (`'`, `"`, backtick,
 * `$(`, `$((`, `<(`, `>(`). Returns its end index, `undefined` when it is
 * unterminated, or `NO_CONSTRUCT` when none starts there.
 */
function scanQuotedOrSubstitution(src: string, start: number, out: string[]): number | undefined {
  const char = src[start]
  const next = src[start + 1]
  if (char === "'") {
    const close = src.indexOf("'", start + 1)
    return close < 0 ? undefined : close + 1
  }
  if (char === '"') return scanDoubleQuoted(src, start + 1, out)
  if (char === "`") return scanBacktick(src, start + 1, out, false)
  if (char === "$" && next === "(") return scanDollarParen(src, start, out)
  if ((char === "<" || char === ">") && next === "(") return scanCommand(src, start + 2, true, out)
  return NO_CONSTRUCT
}

/**
 * Scan an unquoted command list from `start`, pushing each trimmed segment.
 * With `closeParen` the scan ends at the unbalanced `)` and returns the index
 * after it; otherwise it runs to the end. `undefined` means unterminated.
 */
function scanCommand(src: string, start: number, closeParen: boolean, out: string[]): number | undefined {
  let current = ""
  let depth = 0
  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed.length > 0) out.push(trimmed)
    current = ""
  }
  let index = start
  while (index < src.length) {
    const char = src[index] as string
    if (char === "\\") {
      if (src[index + 1] !== "\n") current += src.slice(index, index + 2)
      index += 2
      continue
    }
    const end = scanQuotedOrSubstitution(src, index, out)
    if (end === undefined) return undefined
    if (end !== NO_CONSTRUCT) {
      current += src.slice(index, end)
      index = end
      continue
    }
    if (closeParen && char === "(") depth += 1
    if (closeParen && char === ")") {
      if (depth === 0) {
        flush()
        return index + 1
      }
      depth -= 1
    }
    const separator = separatorLength(src, index, current)
    if (separator > 0) {
      flush()
      index += separator
      continue
    }
    current += char
    index += 1
  }
  if (closeParen) return undefined
  flush()
  return index
}

/**
 * Split a shell command into every simple-command segment the shell would
 * run: the top-level list split on `&&`, `||`, `;`, `|`, `|&`, `&` and
 * newlines, plus (recursively) the bodies of `$(...)`, `<(...)`, `>(...)` and
 * backtick substitutions, including those inside double quotes and inside
 * arithmetic `$((...))`. Single quotes are literal; backslash escapes the next
 * character. Returns `undefined` for an unterminated quote or substitution.
 */
export function extractShellSegments(command: string): string[] | undefined {
  const segments: string[] = []
  return scanCommand(command, 0, false, segments) === undefined ? undefined : segments
}

/** One shell word: its raw spelling and its quote-removed value (substitutions kept verbatim). */
interface ShellWord {
  readonly raw: string
  readonly value: string
}

/** Split one segment into words on unquoted blanks, removing quotes and escapes from each value. */
function splitShellWords(segment: string): ShellWord[] {
  const words: ShellWord[] = []
  let raw = ""
  let value = ""
  const flush = (): void => {
    if (raw.length > 0) words.push({ raw, value })
    raw = ""
    value = ""
  }
  let index = 0
  while (index < segment.length) {
    const char = segment[index] as string
    if (char === " " || char === "\t") {
      flush()
      index += 1
      continue
    }
    if (char === "\\") {
      raw += segment.slice(index, index + 2)
      value += segment[index + 1] ?? ""
      index += 2
      continue
    }
    const end = scanQuotedOrSubstitution(segment, index, [])
    if (end === NO_CONSTRUCT) {
      raw += char
      value += char
      index += 1
      continue
    }
    const stop = end ?? segment.length
    const text = segment.slice(index, stop)
    raw += text
    if (char === "'") value += text.slice(1, -1)
    else if (char === '"') value += text.slice(1, -1).replace(/\\([\\"$`])/g, "$1")
    else value += text
    index = stop
  }
  flush()
  return words
}

const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const PREFIX_COMMANDS = new Set(["time", "nohup", "command", "exec", "env"])
const PREFIX_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-a"])

/** Drop leading prefix options (and `--`) after a prefix command. */
function skipPrefixOptions(words: readonly ShellWord[]): ShellWord[] {
  let index = 0
  while (index < words.length) {
    const word = (words[index] as ShellWord).value
    if (word === "--") return words.slice(index + 1)
    if (!word.startsWith("-")) break
    index += PREFIX_OPTIONS_WITH_VALUE.has(word) ? 2 : 1
  }
  return words.slice(index)
}

function countChar(text: string, char: string): number {
  return text.split(char).length - 1
}

/** Strip unbalanced trailing `)`/`}` grouping from the last word, dropping it when nothing remains. */
function stripGroupingTail(words: readonly ShellWord[]): ShellWord[] {
  const last = words[words.length - 1]
  if (last === undefined) return [...words]
  let { raw, value } = last
  for (;;) {
    const closer = raw[raw.length - 1]
    if (closer !== ")" && closer !== "}") break
    if (countChar(raw, closer) <= countChar(raw, closer === ")" ? "(" : "{")) break
    raw = raw.slice(0, -1)
    if (value.endsWith(closer)) value = value.slice(0, -1)
  }
  const head = words.slice(0, -1)
  return raw.length > 0 ? [...head, { raw, value }] : head
}

/**
 * Strip leading grouping (`(`, `{`, `!`), prefix commands (`time`, `nohup`,
 * `command`, `exec`, `env` with its options, by basename) and `KEY=VAL`
 * assignments, repeatedly, so the first word is the command that actually
 * runs; unbalanced trailing `)`/`}` grouping is stripped too.
 */
function stripCommandPrefixes(words: readonly ShellWord[]): ShellWord[] {
  let rest = stripGroupingTail(words)
  for (;;) {
    const head = rest[0]
    if (head === undefined) return rest
    const ungrouped = head.value.replace(/^[({!]+/, "")
    if (ungrouped !== head.value) {
      const tail = rest.slice(1)
      rest = ungrouped.length > 0 ? [{ raw: head.raw.replace(/^[({!]+/, ""), value: ungrouped }, ...tail] : tail
      continue
    }
    if (SHELL_ASSIGNMENT.test(head.value)) {
      rest = rest.slice(1)
      continue
    }
    if (PREFIX_COMMANDS.has(commandName(head.value))) {
      rest = skipPrefixOptions(rest.slice(1))
      continue
    }
    return rest
  }
}

const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
])
const GIT_FLAGS = new Set([
  "--no-pager",
  "-p",
  "--paginate",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--exec-path",
])

/** Drop git global options before the subcommand (`-C <dir>`, `-C<dir>`, `--git-dir=<dir>`, `--no-pager`, ...). */
function stripGitGlobalOptions(args: readonly string[]): string[] {
  let index = 0
  while (index < args.length) {
    const arg = args[index] as string
    const name = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg
    const attachedShort = /^-[Cc]./.test(arg)
    if (GIT_FLAGS.has(arg) || attachedShort || (name !== arg && (GIT_OPTIONS_WITH_VALUE.has(name) || name === "--exec-path"))) {
      index += 1
      continue
    }
    if (GIT_OPTIONS_WITH_VALUE.has(arg)) {
      index += 2
      continue
    }
    break
  }
  return args.slice(index)
}

/** True when `rm` arguments request a recursive force removal in any spelling (options end at `--`). */
function isRecursiveForceRm(args: readonly string[]): boolean {
  let recursive = false
  let force = false
  for (const arg of args) {
    if (arg === "--") break
    if (/^-[A-Za-z]+$/.test(arg)) {
      recursive ||= /[rR]/.test(arg)
      force ||= arg.includes("f")
    } else if (arg.startsWith("--") && arg.length > 2) {
      recursive ||= "--recursive".startsWith(arg)
      force ||= "--force".startsWith(arg)
    }
  }
  return recursive && force
}

/** The command's basename (`/usr/bin/git` → `git`). */
function commandName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1)
}

/**
 * The normalized form of one segment: prefixes stripped, the binary path
 * reduced to its basename, git global options dropped, words re-joined with
 * single spaces, and any recursive-force `rm` rewritten to `rm -rf <args>`.
 */
function normalizeShellSegment(segment: string): string {
  const words = stripCommandPrefixes(splitShellWords(segment)).map((word) => word.value)
  const head = words[0]
  if (head === undefined) return ""
  const name = commandName(head)
  const args = words.slice(1)
  if (name === "git") return ["git", ...stripGitGlobalOptions(args)].join(" ")
  if (name === "rm" && isRecursiveForceRm(args)) return ["rm", "-rf", ...args].join(" ")
  return [name, ...args].join(" ")
}

const RM_RF_RESOURCE = "rm -rf *"
const REDIRECTION = /^(?:\d*(?:>>?|<<?|>&|<&|>\|)|&>>?)/
/** Accepted `TMPDIR` expansion prefixes and the shell's fallback when `TMPDIR` is unset or empty. */
const TMPDIR_EXPANSIONS: ReadonlyMap<string, string | undefined> = new Map([
  ["$TMPDIR/", undefined],
  ["${TMPDIR}/", undefined],
  ["${TMPDIR:-/tmp}/", "/tmp"],
  ["${TMPDIR:-/private/tmp}/", "/private/tmp"],
])
const TMPDIR_PREFIXES = [...TMPDIR_EXPANSIONS.keys()]
const SAFE_OPERAND = /^[A-Za-z0-9._/@%+=:,-]+$/
const SAFE_QUOTED_OPERAND = /^[A-Za-z0-9._/@%+=:, -]+$/

/** The `rm` operands (raw), or `undefined` when there are none or an option follows an operand. */
function rmOperands(args: readonly ShellWord[]): ShellWord[] | undefined {
  const operands: ShellWord[] = []
  let parsingOptions = true
  let skipNext = false
  for (const word of args) {
    if (skipNext) {
      skipNext = false
      continue
    }
    const redirection = REDIRECTION.exec(word.raw)
    if (redirection !== null) {
      skipNext = redirection[0].length === word.raw.length
      continue
    }
    if (parsingOptions && word.raw === "--") {
      parsingOptions = false
      continue
    }
    if (parsingOptions && word.value.startsWith("-") && word.value.length > 1) {
      if (operands.length > 0) return undefined
      continue
    }
    operands.push(word)
  }
  return operands.length > 0 ? operands : undefined
}

/** True when every `TMPDIR` mention in the command is one of the accepted read-only expansion prefixes. */
function onlyTmpdirExpansions(command: string): boolean {
  const mentions = command.split("TMPDIR").length - 1
  const expansions = TMPDIR_PREFIXES.reduce((count, prefix) => count + command.split(prefix).length - 1, 0)
  return mentions === expansions
}

/**
 * The literal absolute path one raw `rm` operand names, or `undefined` when it
 * is not provably literal: matching surrounding quotes are stripped, a leading
 * `$TMPDIR/`-style prefix expands as the shell would from a non-empty
 * `ctx.env.TMPDIR`, else from its `:-` default (a bare `$TMPDIR/` with no value
 * is refused), only when the command never otherwise mentions `TMPDIR`; the
 * rest must be plain path characters (no substitution, glob, variable, escape
 * or tilde).
 */
function literalRmOperand(raw: string, command: string, ctx: CapabilityEvalContext): string | undefined {
  const quote = raw.length >= 2 && (raw[0] === "'" || raw[0] === '"') && raw.endsWith(raw[0]) ? raw[0] : undefined
  let text = quote === undefined ? raw : raw.slice(1, -1)
  let prefix = ""
  const tmpdirPrefix = quote === "'" ? undefined : TMPDIR_PREFIXES.find((candidate) => text.startsWith(candidate))
  if (tmpdirPrefix !== undefined) {
    if (!onlyTmpdirExpansions(command)) return undefined
    const envTmpdir = ctx.env.TMPDIR
    const value = envTmpdir !== undefined && envTmpdir !== "" ? envTmpdir : TMPDIR_EXPANSIONS.get(tmpdirPrefix)
    if (value === undefined) return undefined
    prefix = `${value}/`
    text = text.slice(tmpdirPrefix.length)
  }
  if (!(quote === undefined ? SAFE_OPERAND : SAFE_QUOTED_OPERAND).test(text)) return undefined
  const path = `${prefix}${text}`
  return isAbsolute(path) ? path : undefined
}

/** The shared-tmpdir roots a role may `rm -rf` inside: empty unless it holds an edit-allow shared-tmpdir grant. */
function sharedTmpdirRoots(intent: RoleCapabilityIntent, ctx: CapabilityEvalContext): string[] {
  const granted = (intent.external.grants ?? []).some((grant) => grant.dir === "shared-tmpdir" && grant.edit === "allow")
  if (!granted) return []
  return resolveCapabilityDirPatterns("shared-tmpdir", ctx).map((pattern) => pattern.replace(/\/\*\*$/, ""))
}

/** True when every operand of the segment's `rm` is a literal path strictly inside a shared-tmpdir root. */
function rmTargetsSharedTmpdirOnly(
  segment: string,
  command: string,
  roots: readonly string[],
  ctx: CapabilityEvalContext,
): boolean {
  const words = stripCommandPrefixes(splitShellWords(segment))
  const head = words[0]
  if (head === undefined || commandName(head.value) !== "rm") return false
  const operands = rmOperands(words.slice(1))
  if (operands === undefined) return false
  return operands.every((operand) => {
    const path = literalRmOperand(operand.raw, command, ctx)
    if (path === undefined) return false
    return roots.some(
      (root) =>
        resolvePathContainment(path, root, { requireStrictChild: true, checkIntermediateSymlinksFromRoot: true }).inside,
    )
  })
}

/** The resources of every shell deny rule matching any of the forms. */
function matchingShellDenies(
  rules: readonly CompiledCapabilityRule[],
  forms: readonly string[],
  directory: string,
): Set<string> {
  const denies = new Set<string>()
  for (const rule of rules) {
    if (rule.effect !== "deny" || !globMatches(rule.action, "shell")) continue
    if (forms.some((form) => resourceMatches(rule.resource, form, directory))) denies.add(rule.resource)
  }
  return denies
}

interface ShellEvaluationScope {
  readonly intent: RoleCapabilityIntent
  readonly rules: readonly CompiledCapabilityRule[]
  readonly command: string
  readonly directory: string
  readonly ctx: CapabilityEvalContext
}

/**
 * One segment: the raw trimmed and the normalized form are both evaluated and
 * the stricter wins. A deny whose only matching deny rule is `rm -rf *` is
 * lifted for a shared-tmpdir-granted role when every operand is a literal
 * path strictly inside a shared-tmpdir root (see `rmTargetsSharedTmpdirOnly`).
 */
function evaluateShellSegment(scope: ShellEvaluationScope, segment: string): CapabilityEvaluation {
  const { intent, rules, command, directory, ctx } = scope
  const normalized = normalizeShellSegment(segment)
  const forms = normalized === segment || normalized === "" ? [segment] : [segment, normalized]
  const evaluate = (ruleSet: readonly CompiledCapabilityRule[]): CapabilityEvaluation =>
    strictest(forms.map((form) => evaluateCompiledRules(intent, ruleSet, "shell", form, directory)))
  const verdict = evaluate(rules)
  if (verdict.effect !== "deny") return verdict

  const denies = matchingShellDenies(rules, forms, directory)
  if (denies.size !== 1 || !denies.has(RM_RF_RESOURCE)) return verdict
  const roots = sharedTmpdirRoots(intent, ctx)
  if (roots.length === 0 || !rmTargetsSharedTmpdirOnly(segment, command, roots, ctx)) return verdict
  const lifted = evaluate(rules.filter((rule) => !(rule.resource === RM_RF_RESOURCE && rule.effect === "deny")))
  if (lifted.effect === "deny") return verdict
  return { effect: lifted.effect, reason: `rm -rf inside the shared tmpdir: ${lifted.reason}` }
}

/**
 * A concrete shell command: the full raw text is checked first against the
 * substring rules (`*...*`, e.g. privileged paths), then every segment from
 * `extractShellSegments` is evaluated on its own (`evaluateShellSegment`);
 * any deny wins, then any ask, else allow. An unterminated quote or
 * substitution is denied.
 */
function evaluateShellCommand(scope: ShellEvaluationScope): CapabilityEvaluation {
  const { intent, rules, command, directory } = scope
  const substringRules = rules.filter(
    (rule) =>
      globMatches(rule.action, "shell") && rule.resource.length > 1 && rule.resource.startsWith("*") && rule.resource.endsWith("*"),
  )
  const whole = evaluateCompiledRules(intent, substringRules, "shell", command, directory)
  if (whole.effect === "deny") return { effect: "deny", reason: `full command: ${whole.reason}` }

  const segments = extractShellSegments(command)
  if (segments === undefined) {
    return { effect: "deny", reason: "shell command has an unterminated quote or substitution; denied fail-closed" }
  }
  if (segments.length === 0) return evaluateCompiledRules(intent, rules, "shell", command, directory)
  const verdicts = segments.map((segment) => {
    const verdict = evaluateShellSegment(scope, segment)
    return verdict.effect === "allow" ? verdict : { effect: verdict.effect, reason: `segment "${segment}": ${verdict.reason}` }
  })
  return strictest(verdicts)
}

/**
 * Evaluate one role capability invocation against the host-neutral intent.
 *
 * Resolution mirrors the host compiler exactly: the ordered rules are scanned
 * and the **last** matching rule wins. When no rule matches, a recognized
 * capability action falls back to the host baseline (`allow`); an unmapped tool
 * name defaults to `deny` for a read-only or scoped-write profile and `allow`
 * for a full-write profile (the LLM-error guardrail, not an OS sandbox). A
 * concrete `read`/`edit` target outside the workspace is first gated by
 * `external_directory`, as the host checks it (see
 * `evaluateExternalPathAccess`). A concrete shell command is evaluated per
 * segment (see `evaluateShellCommand`); the compiled rules stay the same.
 */
export function evaluateRoleCapability(
  role: AgentRoleKey,
  invocation: CapabilityInvocation,
  ctx: CapabilityEvalContext,
): CapabilityEvaluation {
  const intent = ROLE_CAPABILITY_INTENTS[role]
  const directory = invocation.directory ?? ctx.directory
  const pattern = invocation.pattern ?? "*"
  const rules = compileCapabilityRules(intent, ctx)

  if ((invocation.tool === "read" || invocation.tool === "edit") && pattern !== "*") {
    const external = evaluateExternalPathAccess(intent, rules, invocation.tool, pattern, directory)
    if (external !== undefined) return external
  }
  if (invocation.tool === "external_directory" && pattern !== "*") {
    const containment = resolvePathContainment(pattern, directory)
    const contained = evaluateContainedRealForm(intent, rules, invocation.tool, pattern, directory, containment)
    if (contained !== undefined) return contained
  }
  if (invocation.tool === "shell" && pattern !== "*") {
    return evaluateShellCommand({ intent, rules, command: pattern, directory, ctx })
  }
  return evaluateCompiledRules(intent, rules, invocation.tool, pattern, directory)
}
