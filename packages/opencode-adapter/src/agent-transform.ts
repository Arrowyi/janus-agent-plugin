/**
 * OpenCode V2 agent surface: the static capability-intent compiler and the
 * agent-definition builder consumed by `ctx.agent.transform`.
 *
 * `RoleCapabilityIntent` in `@janus-agent/agent-runtime` is the host-neutral
 * single owner of the 15-role permission matrix. This adapter compiles each
 * intent into V2's ordered `agent.permissions` array (`{ action, resource,
 * effect }`, last match wins) — never a runtime permission hook — and builds
 * the role's `system` prompt / mode / model / steps once in `setup` so the
 * synchronous transform callback stays pure.
 */
import { mkdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"

import {
  LEAF_DISPATCH_DENY,
  ROLE_CAPABILITY_INTENTS,
  ROLE_DESCRIPTIONS,
  composeRolePrompt,
  computeProjectId,
  resolveAuthorStateDir,
  resolveCapabilityDirPatterns,
  resolveCapabilityTargetPatterns,
  resolveDesignStateDir,
  resolveLedgerStateDir,
  resolveRoleModel,
  resolveSimpleWorkspaceDir,
  splitModel,
  type AgentRoleKey,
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
 * Compile one role's `RoleCapabilityIntent` into the ordered V2 permission
 * array. Ordering is load-bearing (V2's last matching rule wins):
 *
 *  1. workspace `edit` baseline + exceptions;
 *  2. `external_directory` baseline, then per-directory grants (`external_directory`
 *     + `read` + `edit`) so a grant overrides the baseline; `role-specs` owns the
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
  const externalBaseline = effectOf(intent.external.effect)
  if (externalBaseline !== undefined) push("external_directory", "*", externalBaseline)
  for (const grant of intent.external.grants ?? []) {
    const patterns = resolveCapabilityDirPatterns(grant.dir, ctx)
    const externalDirectory = effectOf(grant.externalDirectory)
    const read = effectOf(grant.read)
    const edit = effectOf(grant.edit)
    for (const pattern of patterns) {
      for (const form of resourceForms(pattern, ctx.directory)) {
        if (externalDirectory !== undefined) push("external_directory", form, externalDirectory)
        if (read !== undefined) push("read", form, read)
        if (edit !== undefined) push("edit", form, edit)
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

/** A role's registration descriptor: the config-owned name + enabled gate. */
interface RoleRegistration {
  readonly role: AgentRoleKey
  readonly agentName: string
  readonly enabled: boolean
  readonly mode: "primary" | "all" | "subagent"
  readonly steps?: number
}

function roleRegistrations(pluginConfig: JanusPluginConfig): RoleRegistration[] {
  return [
    { role: "janus", agentName: pluginConfig.janus_agent, enabled: pluginConfig.janus_enabled, mode: "all" },
    { role: "simple", agentName: pluginConfig.simple_agent, enabled: pluginConfig.simple_enabled, mode: "all" },
    { role: "consultant", agentName: pluginConfig.consultant_agent, enabled: true, mode: "primary" },
    { role: "architect", agentName: pluginConfig.architect_agent, enabled: pluginConfig.architect_enabled, mode: "primary" },
    { role: "tech-lead", agentName: pluginConfig.tech_lead_agent, enabled: pluginConfig.tech_lead_enabled, mode: "all" },
    { role: "code-engineer", agentName: pluginConfig.code_engineer_agent, enabled: pluginConfig.code_engineer_enabled, mode: "subagent", steps: pluginConfig.subagent_steps },
    { role: "author", agentName: pluginConfig.author_agent, enabled: pluginConfig.author_enabled, mode: "primary" },
    {
      role: "author-writer",
      agentName: pluginConfig.author_writer_agent,
      enabled: pluginConfig.author_writer_enabled && pluginConfig.writer_delegate_agent === undefined,
      mode: "subagent",
      steps: pluginConfig.subagent_steps,
    },
    { role: "author-reviewer", agentName: pluginConfig.author_reviewer_agent, enabled: pluginConfig.author_reviewer_enabled, mode: "subagent" },
    { role: "common-explorer", agentName: pluginConfig.common_explorer_agent, enabled: pluginConfig.common_explorer_enabled, mode: "subagent" },
    { role: "consultant-analyst", agentName: pluginConfig.consultant_analyst_agent, enabled: pluginConfig.consultant_analyst_enabled, mode: "subagent" },
    { role: "consultant-critic", agentName: pluginConfig.consultant_critic_agent, enabled: pluginConfig.consultant_critic_enabled, mode: "subagent" },
    { role: "consultant-auditor", agentName: pluginConfig.consultant_auditor_agent, enabled: pluginConfig.consultant_auditor_enabled, mode: "subagent" },
    { role: "solution-reviewer", agentName: pluginConfig.solution_reviewer_agent, enabled: pluginConfig.solution_reviewer_enabled, mode: "subagent" },
    { role: "code-reviewer", agentName: pluginConfig.code_reviewer_agent, enabled: pluginConfig.code_reviewer_enabled, mode: "subagent" },
  ]
}

/**
 * Map each configured agent name back to its canonical role. The agent name is
 * config-owned (`<role>_agent`), so the dynamic context hook resolves a serving
 * agent to its role through this map instead of hardcoding a second list.
 *
 * `resolveRoleTarget` is the authoritative role→agent-name resolver. Every role
 * except `author-writer` serves `config.<role>_agent`, all of which are in the
 * registration table. A configured `writer_delegate_agent` replaces the bundled
 * author-writer at dispatch time (`resolveRoleTarget` returns it and the session
 * adapter serves that exact name), yet it is not a registration entry — so it is
 * mapped to `author-writer` here explicitly, or the delegated writer would run
 * with no dynamic leaf pruning.
 */
export function resolveAgentRoleMap(pluginConfig: JanusPluginConfig): Map<string, AgentRoleKey> {
  const roleByAgent = new Map(roleRegistrations(pluginConfig).map((registration) => [registration.agentName, registration.role]))
  if (pluginConfig.writer_delegate_agent !== undefined) {
    roleByAgent.set(pluginConfig.writer_delegate_agent, "author-writer")
  }
  return roleByAgent
}

/**
 * Create the plugin-owned business-state directories once during setup. Each
 * `mkdir` is non-fatal: the permission still ships, and a genuinely unwritable
 * directory surfaces later as a tool-level error rather than a load failure.
 * The ledger directory is project-scoped (`<ledgerStateDir>/<projectId>`), the
 * same path the consultant's grant and the runtime binding name.
 */
export function ensureStateDirs(
  pluginConfig: JanusPluginConfig,
  env: NodeJS.ProcessEnv,
  directory: string,
): void {
  const dirs = [
    resolveDesignStateDir(env),
    resolveAuthorStateDir(env),
    join(resolveLedgerStateDir(env), computeProjectId(directory)),
    resolveSimpleWorkspaceDir(pluginConfig, env),
  ]
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      // Non-fatal: the permission pattern still ships.
    }
  }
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
}): Promise<AgentDefinition[]> {
  const { pluginConfig, namespace, directory, env } = input
  const ctx: CapabilityResolveContext = { env, pluginConfig, directory }
  const definitions: AgentDefinition[] = []

  for (const registration of roleRegistrations(pluginConfig)) {
    if (!registration.enabled) continue
    const { role } = registration
    const prompt = await composeRolePrompt({ role, pluginConfig, namespace, directory, env })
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
 * survives `reload()`. `code-engineer` is the one exception: the plugin removes and
 * recreates it so a dispatched milestone never runs stale user fields.
 */
export function applyAgentDefinitions(
  editor: AgentEditorPort,
  definitions: readonly AgentDefinition[],
  codeEngineerAgentName: string,
): void {
  for (const definition of definitions) {
    const existing = editor.get(definition.name)
    if (existing !== undefined && definition.name !== codeEngineerAgentName) continue
    // `code-engineer` is always fully replaced: removing the prior entry first means
    // `update` seeds a fresh default instead of mutating stale user fields.
    if (definition.name === codeEngineerAgentName) editor.remove(definition.name)
    editor.update(definition.name, (agent) => {
      const { permissions, ...rest } = definition.target
      Object.assign(agent, rest)
      if (permissions !== undefined) {
        agent.permissions = [...(agent.permissions ?? []), ...permissions]
      }
    })
  }
}
