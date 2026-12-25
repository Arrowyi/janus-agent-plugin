/**
 * OpenCode V2 agent surface: the static capability-intent compiler and the
 * agent-definition builder consumed by `ctx.agent.transform`.
 *
 * `RoleCapabilityIntent` in `@janus-agent/agent-runtime` is the host-neutral
 * single owner of the 19-role permission matrix. This adapter compiles each
 * intent into V2's ordered `agent.permissions` array (`{ action, resource,
 * effect }`, last match wins) — never a runtime permission hook — and builds
 * the role's `system` prompt / mode / model / steps once in `setup` so the
 * synchronous transform callback stays pure.
 */
import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  LEAF_DISPATCH_DENY,
  ROLE_CAPABILITY_INTENTS,
  ROLE_DESCRIPTIONS,
  composeRolePrompt,
  resolveCapabilityDirPatterns,
  resolveCapabilityTargetPatterns,
  resolveRoleModel,
  resolveRoleRegistrations,
  splitModel,
  type CapabilityEffect,
  type CapabilityResolveContext,
  type JanusPluginConfig,
  type RoleCapabilityIntent,
} from "@janus-agent/agent-runtime"

/** One V2 ordered permission rule. */
export interface OpenCodePermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/** The subset of the V2 agent shape this adapter writes. */
export interface AgentTransformTarget {
  name?: string
  description?: string
  mode?: "subagent" | "primary" | "all"
  system?: string
  steps?: number
  model?: { readonly providerID: string; readonly id: string }
  permissions?: OpenCodePermissionRule[]
}

/** The subset of the V2 `AgentEditor` this adapter touches. */
export interface AgentEditorPort {
  get(id: string): unknown
  update(id: string, update: (agent: AgentTransformTarget) => void): void
  remove(id: string): void
}

/** A fully assembled role agent delta, ready for a synchronous transform pass. */
export interface AgentDefinition {
  readonly name: string
  /** The plugin's ordered rule delta, appended to the host's default baseline. */
  readonly target: AgentTransformTarget
}

const V2_EFFECT: Record<CapabilityEffect, OpenCodePermissionRule["effect"] | undefined> = {
  inherit: undefined,
  allow: "allow",
  deny: "deny",
  ask: "ask",
}

function effectOf(effect: CapabilityEffect): OpenCodePermissionRule["effect"] | undefined {
  return V2_EFFECT[effect]
}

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

/**
 * Expand one resource pattern into the forms a V2 host evaluates.
 *
 * V2 submits **worktree-internal** paths (edits, reads, external checks) as
 * session-relative resources (`path.relative(worktree, target)`); only paths
 * outside the worktree arrive as absolute globs (M0 probe evidence). A relative
 * literal (e.g. a writer root `userdoc/**`) is already in that form, so it is
 * paired with its absolute form for call sites that submit an absolute path. An
 * absolute pattern that resolves **inside** the worktree is paired with its
 * session-relative form (relative first so it matches the real submission);
 * an absolute pattern outside the worktree stays absolute-only. The wildcard
 * `*` is action-shaped, not a path, and stays verbatim.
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
 * Compile one role's `RoleCapabilityIntent` into the ordered V2 permission
 * array. Ordering is load-bearing (V2's last matching rule wins):
 *
 *  1. workspace `edit` baseline + exceptions;
 *  2. `external_directory` baseline, then per-directory grants (`external_directory`
 *     + `read` + `edit`) so a grant overrides the baseline; a restrictive role
 *     whose workspace is covered by an edit-allowed ancestor grant gets absolute
 *     workspace protection emitted right after that grant; `role-specs` owns the
 *     concrete pattern (the ledger grant is project-scoped);
 *  3. `shell` baseline + literal exceptions;
 *  4. `subagent`, and the `webfetch`/`websearch` web family;
 *  5. the seven dispatch/config/provider-key tool denies;
 *  6. both `janus-memory_*` / `janus_memory_*` tool forms;
 *  7. the trailing journal-dir denies (always last, all three path actions).
 *
 * Every path-shaped pattern is emitted in both the session-relative and absolute
 * forms when it resolves inside the worktree (see `resourceForms`).
 */
export function compileOpencodePermissions(
  intent: RoleCapabilityIntent,
  ctx: CapabilityResolveContext,
): OpenCodePermissionRule[] {
  const rules: OpenCodePermissionRule[] = []
  const push = (action: string, resource: string, effect: OpenCodePermissionRule["effect"]): void => {
    rules.push({ action, resource, effect })
  }

  // 1. Workspace edit: baseline first, then scoped exceptions.
  const editBaseline = effectOf(intent.workspaceEdit.effect)
  if (editBaseline !== undefined) push("edit", "*", editBaseline)
  for (const rule of intent.workspaceEdit.rules ?? []) {
    const effect = effectOf(rule.effect)
    if (effect === undefined) continue
    for (const pattern of resolveCapabilityTargetPatterns(rule.target, ctx)) {
      for (const form of resourceForms(pattern, ctx.directory)) push("edit", form, effect)
    }
  }

  // 2. External access: baseline on external_directory first, then grants.
  // A restrictive role whose workspace is covered by an edit-allowed ancestor
  // grant gets absolute workspace protection emitted right after that grant.
  const externalBaseline = effectOf(intent.external.effect)
  if (externalBaseline !== undefined) push("external_directory", "*", externalBaseline)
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
    const externalDirectory = effectOf(grant.externalDirectory)
    const read = effectOf(grant.read)
    const edit = effectOf(grant.edit)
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
        if (externalDirectory !== undefined) push("external_directory", form, externalDirectory)
        if (read !== undefined) push("read", form, read)
        if (edit !== undefined && !(suppressBareEdit && !isAbsoluteAnyPath(form))) push("edit", form, edit)
      }
    }
    if (grantTriggersProtection && !workspaceProtected) {
      workspaceProtected = true
      const protectionEffect = effectOf(intent.workspaceEdit.effect)
      if (protectionEffect !== undefined) {
        for (const resource of workspaceProtectionResources(ctx.directory, coveringRoots, workspaceCanon)) {
          push("edit", resource, protectionEffect)
        }
      }
      // Re-emit declared inside-worktree exceptions so they stay allowed.
      for (const rule of intent.workspaceEdit.rules ?? []) {
        const effect = effectOf(rule.effect)
        if (effect === undefined) continue
        for (const pattern of resolveCapabilityTargetPatterns(rule.target, ctx)) {
          for (const form of resourceForms(pattern, ctx.directory)) push("edit", form, effect)
        }
      }
    }
  }

  // 3. Shell: baseline first, then the literal allow/deny exceptions.
  const shellBaseline = effectOf(intent.shell.effect)
  if (shellBaseline !== undefined) push("shell", "*", shellBaseline)
  for (const rule of intent.shell.rules ?? []) {
    const effect = effectOf(rule.effect)
    if (effect === undefined) continue
    for (const pattern of resolveCapabilityTargetPatterns(rule.target, ctx)) {
      push("shell", pattern, effect)
    }
  }

  // 4. Subagent + the web-access family. The matrix's single `webfetch`
  // capability compiles to both V2 `webfetch` and `websearch` actions: they are
  // distinct V2 actions (`websearch` would otherwise inherit and could hang a
  // non-interactive leaf on an ask).
  const subagent = effectOf(intent.subagent)
  if (subagent !== undefined) push("subagent", "*", subagent)
  const webfetch = effectOf(intent.webfetch)
  if (webfetch !== undefined) {
    push("webfetch", "*", webfetch)
    push("websearch", "*", webfetch)
  }

  // 5. The seven dispatch/config/provider-key tools.
  const dispatch = effectOf(intent.dispatch)
  if (dispatch !== undefined) {
    for (const toolName of Object.keys(LEAF_DISPATCH_DENY)) push(toolName, "*", dispatch)
  }

  // 6. Both MCP tool-name forms (hyphen/underscore variants survive verbatim).
  const memory = effectOf(intent.memory)
  if (memory !== undefined) {
    push("janus-memory_*", "*", memory)
    push("janus_memory_*", "*", memory)
  }

  // 7. Journal-dir final denies on all three path actions. Both resource forms
  // are emitted here (last in the array) so an inside-worktree journal cannot
  // escape the deny via its session-relative path.
  for (const pattern of resolveCapabilityDirPatterns(intent.journal.dir, ctx)) {
    const externalDirectory = effectOf(intent.journal.externalDirectory)
    const read = effectOf(intent.journal.read)
    const edit = effectOf(intent.journal.edit)
    for (const form of resourceForms(pattern, ctx.directory)) {
      if (externalDirectory !== undefined) push("external_directory", form, externalDirectory)
      if (read !== undefined) push("read", form, read)
      if (edit !== undefined) push("edit", form, edit)
    }
  }

  return rules
}

/**
 * Resolve the installed-core prefix from a bundled `dist/index.js` module URL.
 * Returns `undefined` in repo source/test runs so prompts fall back to relative
 * `bin/<name>` paths without guessing a host prefix.
 */
export function resolveOpencodeInstallRoot(moduleUrl: string = import.meta.url): string | undefined {
  let dir: string
  try {
    dir = dirname(fileURLToPath(moduleUrl))
  } catch {
    return undefined
  }
  if (basename(dir) !== "dist") return undefined
  const root = dirname(dir)
  return existsSync(join(root, "package.json")) ? root : undefined
}

/**
 * Assemble every enabled role's agent definition. Prompt composition and
 * state-dir resolution are async/filesystem work, so this runs in `setup` and
 * the synchronous `ctx.agent.transform` callback only applies the result.
 */
export async function buildAgentDefinitions(input: {
  readonly pluginConfig: JanusPluginConfig
  readonly namespace: string
  readonly directory: string
  readonly env: NodeJS.ProcessEnv
  readonly installRoot?: string
}): Promise<AgentDefinition[]> {
  const { pluginConfig, namespace, directory, env } = input
  const installRoot = input.installRoot ?? resolveOpencodeInstallRoot()
  const ctx: CapabilityResolveContext = { env, pluginConfig, directory }
  const definitions: AgentDefinition[] = []

  for (const registration of resolveRoleRegistrations(pluginConfig)) {
    if (!registration.enabled) continue
    const { role } = registration
    const prompt = await composeRolePrompt({
      role,
      pluginConfig,
      namespace,
      directory,
      env,
      ...(installRoot === undefined ? {} : { installRoot }),
    })
    const model = splitModel(resolveRoleModel(pluginConfig, role))
    const target: AgentTransformTarget = {
      name: registration.agentName,
      description: ROLE_DESCRIPTIONS[role],
      mode: registration.mode,
      system: prompt,
      model: { providerID: model.providerID, id: model.modelID },
      permissions: compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], ctx),
      ...(registration.steps === undefined ? {} : { steps: registration.steps }),
    }
    definitions.push({ name: registration.agentName, target })
  }

  return definitions
}

/**
 * Apply the precomputed definitions to a V2 agent editor.
 *
 * V2 seeds every agent (via `Agent.Info.default`) with an allow-all permission
 * baseline, and its own built-in agents append their rules onto it. This
 * transform does the same: the compiled rules are **appended** so unmatched
 * actions keep the baseline (`read`/`grep`/`skill` stay allowed) while the
 * role's own rules win by last-match order. Replacing the array would turn
 * every unconstrained action into the `ask` default and hang non-interactive
 * leaves.
 *
 * A user-defined agent (`editor.get(name) !== undefined`) is preserved
 * untouched across every transform invocation, so a host `agents.<name>` block
 * survives `reload()`. The two coding seats are the exception: the plugin
 * removes and recreates them so a dispatched milestone never runs stale user
 * fields.
 */
export function applyAgentDefinitions(
  editor: AgentEditorPort,
  definitions: readonly AgentDefinition[],
  codingLaneAgentNames: ReadonlySet<string>,
): void {
  for (const definition of definitions) {
    const existing = editor.get(definition.name)
    const isCodingLane = codingLaneAgentNames.has(definition.name)
    if (existing !== undefined && !isCodingLane) continue
    // Both coding seats are always fully replaced: removing the prior entry
    // first means `update` seeds a fresh default instead of mutating stale
    // user fields.
    if (isCodingLane) editor.remove(definition.name)
    editor.update(definition.name, (agent) => {
      const { permissions, ...rest } = definition.target
      Object.assign(agent, rest)
      if (permissions !== undefined) {
        agent.permissions = [...(agent.permissions ?? []), ...permissions]
      }
    })
  }
}
