import { relative, resolve } from "node:path"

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
 * Evaluation context. Extends the compiler's resolve context with the additive
 * `privilegedPaths` host extension: the built-in privileged surface is the
 * journal state dir carried by the intent, and any host-specific privileged
 * directory (supplied by the adapter) is denied on top.
 */
export interface CapabilityEvalContext extends CapabilityResolveContext {
  readonly privilegedPaths?: readonly string[]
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
  const absolute = pattern.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(pattern)
  if (absolute) {
    const relativeForm = relative(directory, pattern)
    if (relativeForm !== "" && !relativeForm.startsWith("..") && !/^[a-zA-Z]:[\\/]/.test(relativeForm)) {
      return [relativeForm, pattern]
    }
    return [pattern]
  }
  return [pattern, `${resolve(directory)}/${pattern}`]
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
  push("external_directory", "*", intent.external.effect)
  for (const grant of intent.external.grants ?? []) {
    for (const pattern of resolveCapabilityDirPatterns(grant.dir, ctx)) {
      for (const form of resourceForms(pattern, ctx.directory)) {
        push("external_directory", form, grant.externalDirectory)
        push("read", form, grant.read)
        push("edit", form, grant.edit)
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
  // `*` matches across `/`; every other regex metacharacter is literal.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`)
}

function globMatches(pattern: string, value: string): boolean {
  return escapeAndGlob(pattern).test(value)
}

function isKnownAction(tool: string): boolean {
  return CAPABILITY_ACTION_PATTERNS.some((pattern) => globMatches(pattern, tool))
}

/** True when the invocation target (in either path form) matches the rule resource. */
function resourceMatches(ruleResource: string, invocationPattern: string, directory: string): boolean {
  return resourceForms(invocationPattern, directory).some((form) => globMatches(ruleResource, form))
}

/**
 * Evaluate one role capability invocation against the host-neutral intent.
 *
 * Resolution mirrors the host compiler exactly: the ordered rules are scanned
 * and the **last** matching rule wins. When no rule matches, a recognized
 * capability action falls back to the host baseline (`allow`); an unmapped tool
 * name defaults to `deny` for a read-only or scoped-write profile and `allow`
 * for a full-write profile (the LLM-error guardrail, not an OS sandbox).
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

  let matched: CompiledCapabilityRule | undefined
  for (const rule of rules) {
    if (!globMatches(rule.action, invocation.tool)) continue
    if (!resourceMatches(rule.resource, pattern, directory)) continue
    matched = rule
  }

  if (matched !== undefined) {
    return {
      effect: matched.effect,
      reason: `${matched.action} ${matched.resource} => ${matched.effect} (last matching rule)`,
    }
  }

  if (isKnownAction(invocation.tool)) {
    return { effect: "allow", reason: `${invocation.tool} matched no rule; host baseline allows` }
  }

  const profile = deriveAccessProfile(intent)
  if (profile === "full-write") {
    return { effect: "allow", reason: `unmapped tool ${invocation.tool} allowed under full-write profile` }
  }
  return {
    effect: "deny",
    reason: `unmapped tool ${invocation.tool} denied under ${profile} profile`,
  }
}
