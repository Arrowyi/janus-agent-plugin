import { createHash } from "node:crypto"
import { mkdirSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

import { normalizeWriterDocsRoots, type JanusPluginConfig } from "./plugin-config.ts"

/**
 * Single owner of the host-neutral role vocabulary: the 19 role keys and
 * descriptions, the shared rule constants consumed by the permission compiler,
 * every XDG state-dir resolver, and the expressive `RoleCapabilityIntent` model
 * that mirrors the design record's 19-role permission matrix. Hosts translate
 * the intent into their own ordered permission rules; nothing here references a
 * specific host.
 */

/** The 19 registered roles, in family order (primaries, then leaves). */
export const AGENT_ROLES = [
  "janus",
  "simple",
  "consultant",
  "architect",
  "tech-lead",
  "code-engineer-junior",
  "code-engineer-senior",
  "author",
  "author-writer-junior",
  "author-writer-senior",
  "author-reviewer-junior",
  "author-reviewer-senior",
  "common-explorer",
  "consultant-analyst",
  "consultant-critic",
  "consultant-auditor",
  "solution-reviewer",
  "code-reviewer-junior",
  "code-reviewer-senior",
] as const

export type AgentRoleKey = (typeof AGENT_ROLES)[number]

export const COMMON_EXPLORER_DESCRIPTION =
  "Shared research floor for all three teams: searches external documentation and open-source practice and surveys the local codebase for bounded questions. Dispatched by consultant, architect, tech-lead, and author; read-only and a leaf that never dispatches."

export const CONSULTANT_ANALYST_DESCRIPTION =
  "Consultation team analyst. Reasons over gathered evidence when interpretation, conflicting sources, or important trade-offs could change the conclusion; returns a structured analysis. Model diversity is a runtime property reported in bindings, not a role guarantee."

export const CONSULTANT_CRITIC_DESCRIPTION =
  "Consultation team challenger. Independently searches for opposing, qualifying, and superseding sources when a consequential conclusion or uncertain plan step needs challenge; runs the counter_evidence, hypothesis_matrix, and plan_robustness protocol cards and reports only correctness-affecting problems."

export const CONSULTANT_AUDITOR_DESCRIPTION =
  "Consultation team source-intent specialist. Audits user reviews, promotional claims, and purportedly independent third-party material when sponsorship, coordination, or provenance is relevant or uncertain; reports observable signals and missing evidence rather than assuming clean."

export const CODE_REVIEWER_JUNIOR_DESCRIPTION =
  "R&D team's junior per-milestone reviewer: independently reviews a junior code-engineer milestone's git diff patch (code_plan_review) against the accepted design record, the plan.md baseline, and the actual verification output; reports only correctness-affecting problems. Read-only leaf."

export const CODE_REVIEWER_SENIOR_DESCRIPTION =
  "R&D team's senior per-milestone reviewer: independently reviews a senior code-engineer milestone's git diff patch (code_plan_review) against the accepted design record, the plan.md baseline, and the actual verification output; reports only correctness-affecting problems. Read-only leaf."

export const AUTHOR_WRITER_JUNIOR_DESCRIPTION =
  "Documentation team's junior scoped-write author executor and the sole author of reader-facing prose for D0/D1 maintenance. Produces small drafts and maintenance edits under the configured writer roots; targeted web lookups with a source ledger only — no shell, no dispatch, no memory."

export const AUTHOR_WRITER_SENIOR_DESCRIPTION =
  "Documentation team's senior scoped-write author executor and the sole author of reader-facing prose. Produces the pre-approval writing blueprint, drafts and maintains approved document files under the configured writer roots, and runs coherence and editorial passes; targeted web lookups with a source ledger only — no shell, no dispatch, no memory."

export const AUTHOR_REVIEWER_JUNIOR_DESCRIPTION =
  "Documentation team's junior independent read-only reviewer for the `reader` cold-read stage: checks whether a newcomer can follow the text and which terms arrive unexplained. Returns a structured report; no edits, no shell, no dispatch."

export const AUTHOR_REVIEWER_SENIOR_DESCRIPTION =
  "Documentation team's senior independent read-only reviewer, dispatched by the author after the writer's draft: checks facts, source symbols, and paths against the source ledger and current source, alignment with the brief's outline, audience, and section goals, and human readability including first-use term explanations. Returns a structured report; budgeted web lookups only — no shell, no dispatch, no edits."

export const SIMPLE_DESCRIPTION =
  "Economical quick-answer entry (DeepSeek V4.1-Flash by default) for low-risk facts, concepts, and simple how-to. A leaf: never dispatches; escalates multi-source/contested questions to the consultant, architecture questions to the architect, coding to the tech-lead, documents to the author, and general questions to janus."

export const CODE_ENGINEER_JUNIOR_DESCRIPTION =
  "Junior coding execution leaf (Junior Code Engineer). The tech-lead dispatches L1/L2 milestones here; the four primary hubs (janus, consultant, architect, author) also dispatch it for zero-persistent-change probes and executable tests. It implements spec-complete modules, unit tests from a scenario checklist, batch mechanical coding, CRUD/schema/glue code, and one-off probes from a settled spec. A leaf: never dispatches; runs the project's own compile/typecheck/lint/test commands to green before returning; stops and reports up on anything ambiguous, judgment-heavy, debugging, protocol-precision, unplanned cross-module, or security-sensitive — never attempts them."

export const CODE_ENGINEER_SENIOR_DESCRIPTION =
  "Senior coding execution leaf (Senior Code Engineer). The tech-lead dispatches L3 milestones here: concurrency, idempotency, replay, transaction boundaries, auth, money, data deletion or migration, encryption, and its red-green failing-test proofs. A leaf: never dispatches; runs the project's own compile/typecheck/lint/test commands to green before returning; stops and reports up when the spec conflicts with reality or the fix needs files outside the confirmed paths."

export const TECH_LEAD_DESCRIPTION =
  "R&D team's thin controller (Tech Lead): reads an accepted design.md 100% read-only or starts from the raw requirement, writes plan.md beside the record, and schedules its milestones to completion in fresh code-engineer and reviewer sessions — it never writes business code itself. Routes L1/L2 milestones to code-engineer-junior and L3 core logic to code-engineer-senior, builds the tree-snapshot baselines and review patches, guards AGENTS.md/CLAUDE.md and the confirmed paths, and escalates one-way design deviations back to the architect."

export const SOLUTION_REVIEWER_DESCRIPTION =
  "R&D team's independent solution reviewer with exactly three duties: a one-way design pre-mortem for the architect, Stage-1 plan review of the tech-lead's plan.md, and Stage-2 final review of the whole task's integrated patch; reports only correctness-affecting problems. Read-only leaf: never edits, never dispatches, never audits web sources."

export const ARCHITECT_DESCRIPTION =
  "R&D team's solution and architecture entry, starting from a one-sentence requirement: runs brainstorming ⇄ convergence ⇄ system/module design with the user, dispatches common-explorer for research, sends one-way decisions to the solution-reviewer for a design pre-mortem, and dispatches code-engineer-junior for zero-persistent-change probes that confirm a design claim by running it. Sole author of `design.md`; the tech-lead plans and the code-engineer implements, with the record 100% read-only."

export const AUTHOR_DESCRIPTION =
  "Documentation team's editor-in-chief entry: owns doc-mode profiles (tutorial / architecture / explanation), the outline approval gate, the author brief, verification of load-bearing claims, and publishing. Dispatches author-writer-junior/author-writer-senior for prose and code-engineer-junior for executable verification; reviews the writer's diff and reuses writer sessions."

export const JANUS_DESCRIPTION =
  "Daily-driver primary and default entry point. Handles general questions, light tasks, and routing: sends quick answers to simple, evidence work to consultant, architecture work to architect, coding to the tech-lead, durable documents to author, and zero-persistent-change probes and spot tests to code-engineer-junior. Does not do deep research or heavy coding itself."

export const CONSULTANT_DESCRIPTION =
  "Consultation team's evidence and decision entry for consultation requests: owns intake, evidence, synthesis, memory, and delivery for select, verify, roadmap, research, and guide requests, hands design work to the architect and durable documents to the author, and dispatches code-engineer-junior for one-off executable probes and tests that leave no persistent file change."

/** Description per role, keyed by the canonical host-neutral role name. */
export const ROLE_DESCRIPTIONS: Record<AgentRoleKey, string> = {
  janus: JANUS_DESCRIPTION,
  simple: SIMPLE_DESCRIPTION,
  consultant: CONSULTANT_DESCRIPTION,
  architect: ARCHITECT_DESCRIPTION,
  "tech-lead": TECH_LEAD_DESCRIPTION,
  "code-engineer-junior": CODE_ENGINEER_JUNIOR_DESCRIPTION,
  "code-engineer-senior": CODE_ENGINEER_SENIOR_DESCRIPTION,
  author: AUTHOR_DESCRIPTION,
  "author-writer-junior": AUTHOR_WRITER_JUNIOR_DESCRIPTION,
  "author-writer-senior": AUTHOR_WRITER_SENIOR_DESCRIPTION,
  "author-reviewer-junior": AUTHOR_REVIEWER_JUNIOR_DESCRIPTION,
  "author-reviewer-senior": AUTHOR_REVIEWER_SENIOR_DESCRIPTION,
  "common-explorer": COMMON_EXPLORER_DESCRIPTION,
  "consultant-analyst": CONSULTANT_ANALYST_DESCRIPTION,
  "consultant-critic": CONSULTANT_CRITIC_DESCRIPTION,
  "consultant-auditor": CONSULTANT_AUDITOR_DESCRIPTION,
  "solution-reviewer": SOLUTION_REVIEWER_DESCRIPTION,
  "code-reviewer-junior": CODE_REVIEWER_JUNIOR_DESCRIPTION,
  "code-reviewer-senior": CODE_REVIEWER_SENIOR_DESCRIPTION,
}

export const READONLY_BASH_RULES: Record<string, "allow"> = {
  ls: "allow",
  "ls *": "allow",
  pwd: "allow",
  "echo *": "allow",
  "cat *": "allow",
  "head *": "allow",
  "tail *": "allow",
  "wc *": "allow",
  "file *": "allow",
  "stat *": "allow",
  "du *": "allow",
  "df *": "allow",
  "which *": "allow",
  whoami: "allow",
  id: "allow",
  date: "allow",
  "date *": "allow",
  uname: "allow",
  "uname *": "allow",
  printenv: "allow",
  "printenv *": "allow",
  "git status": "allow",
  "git status *": "allow",
  "git log": "allow",
  "git log *": "allow",
  "git diff": "allow",
  "git diff *": "allow",
  "git show": "allow",
  "git show *": "allow",
}

/**
 * Tool-level denial shared by every leaf role. `subagent: "deny"` blocks the
 * host's built-in subagent tool; the four dispatch rules block the plugin's
 * own dispatch tools so a leaf can never recurse into the dispatch lifecycle,
 * and `janus_config` / `janus_provider_keys` keep plugin-config and provider
 * credential edits with the primary entries.
 */
export const LEAF_DISPATCH_DENY = {
  janus_dispatch: "deny",
  janus_dispatch_wait: "deny",
  janus_dispatch_cancel: "deny",
  janus_dispatch_continue: "deny",
  janus_permission_reply: "deny",
  janus_config: "deny",
  janus_provider_keys: "deny",
} as const

/**
 * code-engineer's shell guardrails (speed bumps, not a sandbox). Denying VCS
 * write/restore commands across git/svn/hg, destructive recursive deletes,
 * sudo, and the provider-key CLI keeps a dispatched milestone from rewriting
 * history or touching credentials; a host spreads them after its `"*": allow`
 * catch-all so the last matching rule wins. They do not defend against a
 * hostile sub-shell or redirected writes — workspace integrity is backstopped
 * by the tech-lead's baseline reconciliation.
 */
export const CODE_ENGINEER_BASH_DENY_RULES: Record<string, "deny"> = {
  "git add*": "deny",
  "git commit*": "deny",
  "git push*": "deny",
  "git reset*": "deny",
  "git checkout*": "deny",
  "git restore*": "deny",
  "git clean*": "deny",
  "git stash*": "deny",
  "git rm*": "deny",
  "git mv*": "deny",
  "git switch*": "deny",
  "git rebase*": "deny",
  "git merge*": "deny",
  "git pull*": "deny",
  "git apply*": "deny",
  "git am*": "deny",
  "git cherry-pick*": "deny",
  "git revert*": "deny",
  "svn commit*": "deny",
  "svn revert*": "deny",
  "hg commit*": "deny",
  "hg push*": "deny",
  "hg revert*": "deny",
  "rm -rf *": "deny",
  "sudo *": "deny",
  "janus-keys*": "deny",
  "*/janus-keys*": "deny",
  "janus-config*": "deny",
  "*/janus-config*": "deny",
  "janus-grok*": "deny",
  "*/janus-grok*": "deny",
  "janus-uninstall*": "deny",
  "*/janus-uninstall*": "deny",
  "janus-milestone*": "deny",
  "*/janus-milestone*": "deny",
  "bun run install:local*": "deny",
  "bun *install-local*": "deny",
  "bun run uninstall*": "deny",
  "bun *uninstall-local*": "deny",
}

/**
 * Resolve simple's pre-approved writable workspace directory:
 * `simple_workspace_dir` > `$XDG_DATA_HOME/janus-agent/lite` >
 * `$HOME/.local/share/janus-agent/lite`.
 */
export function resolveSimpleWorkspaceDir(
  pluginConfig: JanusPluginConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (pluginConfig.simple_workspace_dir !== undefined) return pluginConfig.simple_workspace_dir
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir()
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share")
  return join(dataHome, "janus-agent", "lite")
}

/**
 * Resolve the fixed author state directory:
 * `$XDG_DATA_HOME/janus-agent/author` > `$HOME/.local/share/janus-agent/author`.
 * The author writes author briefs there; author-writer only reads them.
 */
export function resolveAuthorStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir()
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share")
  return join(dataHome, "janus-agent", "author")
}

/**
 * Resolve the fixed design state directory:
 * `$XDG_DATA_HOME/janus-agent/design` > `$HOME/.local/share/janus-agent/design`.
 * The architect writes the records' decision content there; the code-engineer reads
 * them read-only and writes plan.md beside them.
 */
export function resolveDesignStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir()
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share")
  return join(dataHome, "janus-agent", "design")
}

/**
 * Resolve the fixed candidate-ledger state directory:
 * `$XDG_DATA_HOME/janus-agent/ledger` > `$HOME/.local/share/janus-agent/ledger`.
 * The consultant writes open-pool candidate ledgers there, one file per
 * consultation_id, scoped per project.
 */
export function resolveLedgerStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir()
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.length > 0
      ? env.XDG_DATA_HOME
      : join(home, ".local", "share")
  return join(dataHome, "janus-agent", "ledger")
}

/**
 * Resolve the fixed dispatch-journal state directory:
 * `$XDG_STATE_HOME/janus-agent/journal` >
 * `$HOME/.local/state/janus-agent/journal`. The runtime writes append-only
 * JSONL dispatch journals there; every role carries a final denial so the
 * journal stays outside the file-tool surface.
 */
export function resolveJournalStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir()
  const stateHome =
    env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME.length > 0
      ? env.XDG_STATE_HOME
      : join(home, ".local", "state")
  return join(stateHome, "janus-agent", "journal")
}

/**
 * Compute the stable per-project id used in author brief and design record
 * paths: sanitized project basename + first 8 hex of a sha256 over the
 * resolved absolute directory, e.g. `my-project-a1b2c3d4`. Same directory
 * always yields the same id; two projects sharing a basename differ in the
 * hash.
 */
export function computeProjectId(directory: string): string {
  const absolute = resolve(directory)
  const sanitized = basename(absolute)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
  const base = sanitized.length > 0 ? sanitized : "project"
  const hash = createHash("sha256").update(absolute).digest("hex").slice(0, 8)
  return `${base}-${hash}`
}

/** A role's registration descriptor: the config-owned name + enabled gate. */
export interface RoleRegistration {
  readonly role: AgentRoleKey
  readonly agentName: string
  readonly enabled: boolean
  readonly mode: "primary" | "all" | "subagent"
  readonly steps?: number
}

/** The role-group predicates over the 19-role single-model vocabulary. */
export function isCodeEngineerRole(role: AgentRoleKey): boolean {
  return role === "code-engineer-junior" || role === "code-engineer-senior"
}

export function isCodeReviewerRole(role: AgentRoleKey): boolean {
  return role === "code-reviewer-junior" || role === "code-reviewer-senior"
}

export function isAuthorWriterRole(role: AgentRoleKey): boolean {
  return role === "author-writer-junior" || role === "author-writer-senior"
}

export function isAuthorReviewerRole(role: AgentRoleKey): boolean {
  return role === "author-reviewer-junior" || role === "author-reviewer-senior"
}

/** The two seniority seats every split role family carries. */
export type RoleSeniority = "junior" | "senior"

/**
 * The single owner of the junior/senior split-role vocabulary. A role is
 * "junior" only when it is one of the four junior seats; every other role is
 * "senior" for the review-floor comparison the dispatch guards run. Replaces
 * the ad-hoc `endsWith("-junior")` sniffing so the seat set is source-of-truth
 * data, not string heuristics.
 */
const JUNIOR_ROLE_KEYS: ReadonlySet<string> = new Set([
  "code-engineer-junior",
  "code-reviewer-junior",
  "author-writer-junior",
  "author-reviewer-junior",
])

export function getRoleSeniority(role: string): RoleSeniority {
  return JUNIOR_ROLE_KEYS.has(role) ? "junior" : "senior"
}

/**
 * The registration table: every role's config-owned agent name, enabled gate,
 * serving mode, and optional step cap, in family order. The single owner of
 * which agents the plugin registers; hosts iterate it to build definitions.
 */
export function resolveRoleRegistrations(pluginConfig: JanusPluginConfig): RoleRegistration[] {
  const writerDisabledByDelegate = pluginConfig.writer_delegate_agent !== undefined
  return [
    { role: "janus", agentName: pluginConfig.janus_agent, enabled: pluginConfig.janus_enabled, mode: "all" },
    { role: "simple", agentName: pluginConfig.simple_agent, enabled: pluginConfig.simple_enabled, mode: "all" },
    { role: "consultant", agentName: pluginConfig.consultant_agent, enabled: true, mode: "primary" },
    { role: "architect", agentName: pluginConfig.architect_agent, enabled: pluginConfig.architect_enabled, mode: "primary" },
    { role: "tech-lead", agentName: pluginConfig.tech_lead_agent, enabled: pluginConfig.tech_lead_enabled, mode: "all" },
    { role: "code-engineer-junior", agentName: pluginConfig.code_engineer_junior_agent, enabled: pluginConfig.code_engineer_junior_enabled, mode: "subagent", steps: pluginConfig.subagent_steps },
    { role: "code-engineer-senior", agentName: pluginConfig.code_engineer_senior_agent, enabled: pluginConfig.code_engineer_senior_enabled, mode: "subagent", steps: pluginConfig.subagent_steps },
    { role: "author", agentName: pluginConfig.author_agent, enabled: pluginConfig.author_enabled, mode: "primary" },
    {
      role: "author-writer-junior",
      agentName: pluginConfig.author_writer_junior_agent,
      enabled: pluginConfig.author_writer_junior_enabled && !writerDisabledByDelegate,
      mode: "subagent",
      steps: pluginConfig.subagent_steps,
    },
    {
      role: "author-writer-senior",
      agentName: pluginConfig.author_writer_senior_agent,
      enabled: pluginConfig.author_writer_senior_enabled && !writerDisabledByDelegate,
      mode: "subagent",
      steps: pluginConfig.subagent_steps,
    },
    { role: "author-reviewer-junior", agentName: pluginConfig.author_reviewer_junior_agent, enabled: pluginConfig.author_reviewer_junior_enabled, mode: "subagent" },
    { role: "author-reviewer-senior", agentName: pluginConfig.author_reviewer_senior_agent, enabled: pluginConfig.author_reviewer_senior_enabled, mode: "subagent" },
    { role: "common-explorer", agentName: pluginConfig.common_explorer_agent, enabled: pluginConfig.common_explorer_enabled, mode: "subagent" },
    { role: "consultant-analyst", agentName: pluginConfig.consultant_analyst_agent, enabled: pluginConfig.consultant_analyst_enabled, mode: "subagent" },
    { role: "consultant-critic", agentName: pluginConfig.consultant_critic_agent, enabled: pluginConfig.consultant_critic_enabled, mode: "subagent" },
    { role: "consultant-auditor", agentName: pluginConfig.consultant_auditor_agent, enabled: pluginConfig.consultant_auditor_enabled, mode: "subagent" },
    { role: "solution-reviewer", agentName: pluginConfig.solution_reviewer_agent, enabled: pluginConfig.solution_reviewer_enabled, mode: "subagent" },
    { role: "code-reviewer-junior", agentName: pluginConfig.code_reviewer_junior_agent, enabled: pluginConfig.code_reviewer_junior_enabled, mode: "subagent" },
    { role: "code-reviewer-senior", agentName: pluginConfig.code_reviewer_senior_agent, enabled: pluginConfig.code_reviewer_senior_enabled, mode: "subagent" },
  ]
}

/**
 * Map each configured agent name back to its canonical role. The agent name is
 * config-owned (`<role>_agent`), so a dynamic context hook resolves a serving
 * agent to its role through this map instead of hardcoding a second list.
 *
 * `resolveRoleTarget` is the authoritative role→agent-name resolver. Every role
 * except the two `author-writer` seats serves `config.<role>_agent`, all of
 * which are in the registration table. A configured `writer_delegate_agent`
 * replaces both bundled author-writer seats at dispatch time
 * (`resolveRoleTarget` returns it and the session adapter serves that exact
 * name), yet it is not a registration entry — so it is mapped to
 * `author-writer-senior` here explicitly, or the delegated writer would run
 * with no dynamic leaf pruning.
 */
export function resolveAgentRoleMap(pluginConfig: JanusPluginConfig): Map<string, AgentRoleKey> {
  const roleByAgent = new Map(resolveRoleRegistrations(pluginConfig).map((registration) => [registration.agentName, registration.role]))
  if (pluginConfig.writer_delegate_agent !== undefined) {
    roleByAgent.set(pluginConfig.writer_delegate_agent, "author-writer-senior")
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

/** The effect a host applies to a capability family resource. */
export type CapabilityEffect = "inherit" | "allow" | "deny" | "ask"

/** Symbolic directories a host resolves to concrete path scopes at compile time. */
export type CapabilityDir =
  | "design"
  | "design-docs"
  | "ledger"
  | "author"
  | "lite"
  | "system-tmpdir"
  | "shared-tmpdir"
  | "writer-roots"
  | "journal"

/** A rule target: either a literal host pattern or a resolved state directory. */
export type CapabilityTarget =
  | { readonly kind: "literal"; readonly pattern: string }
  | { readonly kind: "dir"; readonly dir: CapabilityDir }

/** One ordered, pattern-scoped exception inside a capability family. */
export interface CapabilityRule {
  readonly target: CapabilityTarget
  readonly effect: CapabilityEffect
}

/** A single-resource capability family: a baseline effect plus exceptions. */
export interface CapabilityScope {
  readonly effect: CapabilityEffect
  readonly rules?: readonly CapabilityRule[]
}

/**
 * A per-directory external-access grant. Crossing the workspace boundary is a
 * host `external_directory` action, while reading and writing the granted
 * directory are separate `read` / `edit` resources; each carries its own
 * effect so read-only grants (review, briefs) stay distinct from full grants.
 */
export interface ExternalDirGrant {
  readonly dir: CapabilityDir
  readonly externalDirectory: CapabilityEffect
  readonly read: CapabilityEffect
  readonly edit: CapabilityEffect
}

/** External-directory access: a baseline effect plus per-directory grants. */
export interface ExternalCapability {
  readonly effect: CapabilityEffect
  readonly grants?: readonly ExternalDirGrant[]
}

/**
 * The trailing journal denial every role carries. A host appends these last so
 * the journal directory denies on all three path-facing actions even for roles
 * whose external baseline is `inherit`.
 */
export interface JournalDenyIntent {
  readonly dir: CapabilityDir
  readonly externalDirectory: CapabilityEffect
  readonly read: CapabilityEffect
  readonly edit: CapabilityEffect
}

/**
 * Host-neutral permission intent for one role. Each field names one matrix
 * column: workspace `edit`; external state directories (`external_directory`
 * plus `read`/`edit` grants); `shell` (with literal pattern exceptions);
 * `subagent`; `webfetch`; the seven dispatch/config/key tools; the memory
 * tools; and the trailing journal denial. A host compiles this into its own
 * ordered rules; it never inspects a specific host here.
 */
export interface RoleCapabilityIntent {
  readonly workspaceEdit: CapabilityScope
  readonly external: ExternalCapability
  readonly shell: CapabilityScope
  readonly subagent: CapabilityEffect
  readonly webfetch: CapabilityEffect
  readonly dispatch: CapabilityEffect
  readonly memory: CapabilityEffect
  readonly journal: JournalDenyIntent
}

function scope(effect: CapabilityEffect, rules?: readonly CapabilityRule[]): CapabilityScope {
  return rules === undefined ? { effect } : { effect, rules }
}

function dirTarget(dir: CapabilityDir): CapabilityTarget {
  return { kind: "dir", dir }
}

function dirRule(dir: CapabilityDir, effect: CapabilityEffect): CapabilityRule {
  return { target: dirTarget(dir), effect }
}

function literalRules(rules: Record<string, CapabilityEffect>): CapabilityRule[] {
  return Object.entries(rules).map(([pattern, effect]) => ({
    target: { kind: "literal", pattern },
    effect,
  }))
}

function grant(
  dir: CapabilityDir,
  externalDirectory: CapabilityEffect,
  read: CapabilityEffect,
  edit: CapabilityEffect,
): ExternalDirGrant {
  return { dir, externalDirectory, read, edit }
}

const JOURNAL_DENY: JournalDenyIntent = {
  dir: "journal",
  externalDirectory: "deny",
  read: "deny",
  edit: "deny",
}

function intent(
  overrides: Omit<Partial<RoleCapabilityIntent>, "journal"> = {},
): RoleCapabilityIntent {
  return {
    workspaceEdit: scope("inherit"),
    external: { effect: "inherit" },
    shell: scope("inherit"),
    subagent: "inherit",
    webfetch: "inherit",
    dispatch: "inherit",
    memory: "inherit",
    ...overrides,
    journal: JOURNAL_DENY,
  }
}

const READ_ONLY_LEAF = {
  workspaceEdit: scope("deny"),
  external: { effect: "deny" },
  shell: scope("deny"),
  subagent: "deny",
  webfetch: "allow",
  dispatch: "deny",
  memory: "deny",
} satisfies Partial<RoleCapabilityIntent>

const EXTERNAL_AUTHOR_READ = grant("author", "allow", "allow", "deny")

const EXTERNAL_DESIGN_READ = grant("design", "allow", "allow", "deny")

/**
 * Per-role capability intent mirroring the design record's 19-role permission
 * matrix cell-for-cell. The compiled effect is the contract; see
 * `role-specs.test.ts` for the row-by-row assertions.
 */
export const ROLE_CAPABILITY_INTENTS: Record<AgentRoleKey, RoleCapabilityIntent> = {
  janus: intent({
    external: {
      effect: "inherit",
      grants: [
        grant("system-tmpdir", "allow", "allow", "allow"),
        grant("design", "allow", "allow", "allow"),
      ],
    },
  }),
  consultant: intent({
    external: {
      effect: "inherit",
      grants: [
        grant("system-tmpdir", "allow", "allow", "allow"),
        grant("ledger", "allow", "allow", "allow"),
      ],
    },
  }),
  architect: intent({
    external: {
      effect: "inherit",
      grants: [
        grant("system-tmpdir", "allow", "allow", "allow"),
        grant("design", "allow", "allow", "allow"),
      ],
    },
  }),
  author: intent({
    external: {
      effect: "inherit",
      grants: [
        grant("system-tmpdir", "allow", "allow", "allow"),
        grant("author", "allow", "allow", "allow"),
        grant("design", "allow", "allow", "allow"),
      ],
    },
  }),
  "tech-lead": intent({
    workspaceEdit: scope("deny"),
    external: {
      effect: "inherit",
      grants: [
        grant("system-tmpdir", "allow", "allow", "allow"),
        grant("design", "allow", "allow", "allow"),
      ],
    },
    shell: scope("allow"),
  }),
  simple: intent({
    workspaceEdit: scope("ask", [dirRule("lite", "allow")]),
    external: {
      effect: "inherit",
      grants: [
        grant("system-tmpdir", "allow", "allow", "allow"),
        grant("lite", "allow", "allow", "allow"),
      ],
    },
    shell: scope("ask", literalRules(READONLY_BASH_RULES)),
    subagent: "deny",
    webfetch: "allow",
    dispatch: "deny",
  }),
  "code-engineer-junior": intent({
    workspaceEdit: scope("allow"),
    external: {
      effect: "deny",
      grants: [
        grant("shared-tmpdir", "allow", "allow", "allow"),
        grant("design", "allow", "deny", "deny"),
        grant("design-docs", "inherit", "allow", "inherit"),
      ],
    },
    shell: scope("allow", literalRules(CODE_ENGINEER_BASH_DENY_RULES)),
    subagent: "deny",
    dispatch: "deny",
    memory: "deny",
  }),
  "code-engineer-senior": intent({
    workspaceEdit: scope("allow"),
    external: {
      effect: "deny",
      grants: [
        grant("shared-tmpdir", "allow", "allow", "allow"),
        grant("design", "allow", "deny", "deny"),
        grant("design-docs", "inherit", "allow", "inherit"),
      ],
    },
    shell: scope("allow", literalRules(CODE_ENGINEER_BASH_DENY_RULES)),
    subagent: "deny",
    dispatch: "deny",
    memory: "deny",
  }),
  "author-writer-junior": intent({
    workspaceEdit: scope("deny", [dirRule("writer-roots", "allow")]),
    external: { effect: "deny", grants: [EXTERNAL_AUTHOR_READ] },
    shell: scope("deny"),
    subagent: "deny",
    webfetch: "allow",
    dispatch: "deny",
    memory: "deny",
  }),
  "author-writer-senior": intent({
    workspaceEdit: scope("deny", [dirRule("writer-roots", "allow")]),
    external: { effect: "deny", grants: [EXTERNAL_AUTHOR_READ] },
    shell: scope("deny"),
    subagent: "deny",
    webfetch: "allow",
    dispatch: "deny",
    memory: "deny",
  }),
  "author-reviewer-junior": intent({
    ...READ_ONLY_LEAF,
    external: { effect: "deny", grants: [EXTERNAL_AUTHOR_READ, EXTERNAL_DESIGN_READ] },
  }),
  "author-reviewer-senior": intent({
    ...READ_ONLY_LEAF,
    external: { effect: "deny", grants: [EXTERNAL_AUTHOR_READ, EXTERNAL_DESIGN_READ] },
  }),
  "common-explorer": intent({ ...READ_ONLY_LEAF }),
  "consultant-analyst": intent({ ...READ_ONLY_LEAF }),
  "consultant-critic": intent({ ...READ_ONLY_LEAF }),
  "consultant-auditor": intent({ ...READ_ONLY_LEAF }),
  "solution-reviewer": intent({
    ...READ_ONLY_LEAF,
    external: { effect: "deny", grants: [EXTERNAL_DESIGN_READ] },
  }),
  "code-reviewer-junior": intent({
    ...READ_ONLY_LEAF,
    external: { effect: "deny", grants: [EXTERNAL_DESIGN_READ] },
  }),
  "code-reviewer-senior": intent({
    ...READ_ONLY_LEAF,
    external: { effect: "deny", grants: [EXTERNAL_DESIGN_READ] },
  }),
}

/** Inputs a host supplies when resolving symbolic capability directories. */
export interface CapabilityResolveContext {
  readonly env: NodeJS.ProcessEnv
  readonly pluginConfig: JanusPluginConfig
  readonly directory: string
}

/** True when a raw candidate is an absolute POSIX or Windows drive-prefixed path. */
function isAbsoluteTempRoot(candidate: string): boolean {
  return candidate.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(candidate)
}

/**
 * Normalize a temp root: convert backslashes to forward slashes and strip
 * redundant trailing slashes while preserving `/` and the drive form `X:/`.
 */
function normalizeTempRoot(root: string): string {
  const slashes = root.replace(/\\/g, "/")
  if (/^[a-zA-Z]:\/+$/.test(slashes)) return `${slashes.slice(0, 2)}/`
  const stripped = slashes.replace(/\/+$/, "")
  return stripped === "" ? "/" : stripped
}

/** Add one normalized root, emitting both drive-letter spellings for `X:/...`. */
function addTempRootVariants(roots: Set<string>, root: string): void {
  roots.add(root)
  if (/^[a-zA-Z]:\//.test(root)) {
    const drive = root.charAt(0)
    roots.add(`${drive.toUpperCase()}${root.slice(1)}`)
    roots.add(`${drive.toLowerCase()}${root.slice(1)}`)
  }
}

/** Admit one raw candidate if non-empty and absolute, plus its realpath form when resolvable. */
function admitTempRoot(roots: Set<string>, raw: string | undefined): void {
  if (raw === undefined || raw.length === 0 || !isAbsoluteTempRoot(raw)) return
  addTempRootVariants(roots, normalizeTempRoot(raw))
  try {
    addTempRootVariants(roots, normalizeTempRoot(realpathSync(raw)))
  } catch {
    // A missing or unreadable path contributes only its lexical form.
  }
}

/**
 * Resolve the candidate temp roots for a host: the OS tmpdir, the `TMPDIR` /
 * `TEMP` / `TMP` env values, and the `/tmp` and `/private/tmp` fallbacks.
 * Relative or empty env values are ignored; each admitted root appears in
 * lexical and realpath form (deduplicated in insertion order), with both
 * drive-letter spellings for Windows drive-prefixed roots.
 */
export function resolveTempRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = new Set<string>()
  admitTempRoot(roots, tmpdir())
  for (const key of ["TMPDIR", "TEMP", "TMP"] as const) {
    admitTempRoot(roots, env[key])
  }
  admitTempRoot(roots, "/tmp")
  admitTempRoot(roots, "/private/tmp")
  return [...roots]
}

/** Append a suffix to every resolved temp root without producing a double slash. */
function tempRootPatterns(env: NodeJS.ProcessEnv, suffix: string): string[] {
  return resolveTempRoots(env).map((root) => `${root.replace(/\/+$/, "")}${suffix}/**`)
}

/**
 * Resolve one symbolic capability directory to the concrete path scopes a host
 * compiles into rules. The ledger scope is project-scoped to
 * `<ledgerStateDir>/<projectId>` so a consultant grant never widens to every
 * project's ledger. The journal scope is a single-level `/*` glob so the
 * trailing denial covers journal files without swallowing sibling state
 * directories.
 */
export function resolveCapabilityDirPatterns(
  dir: CapabilityDir,
  ctx: CapabilityResolveContext,
): string[] {
  switch (dir) {
    case "design":
      return [`${resolveDesignStateDir(ctx.env)}/**`]
    case "design-docs": {
      const designDir = resolveDesignStateDir(ctx.env)
      return [`${designDir}/**/design.md`, `${designDir}/**/plan.md`]
    }
    case "ledger":
      return [`${resolveLedgerStateDir(ctx.env)}/${computeProjectId(ctx.directory)}/**`]
    case "author":
      return [`${resolveAuthorStateDir(ctx.env)}/**`]
    case "lite":
      return [`${resolveSimpleWorkspaceDir(ctx.pluginConfig, ctx.env)}/**`]
    case "journal":
      return [`${resolveJournalStateDir(ctx.env)}/*`]
    case "system-tmpdir":
      return tempRootPatterns(ctx.env, "")
    case "shared-tmpdir":
      return tempRootPatterns(ctx.env, "/opencode")
    case "writer-roots":
      return normalizeWriterDocsRoots(ctx.pluginConfig.writer_docs_roots).map((root) => `${root}/**`)
  }
}

/** Resolve a capability rule target to its concrete host pattern(s). */
export function resolveCapabilityTargetPatterns(
  target: CapabilityTarget,
  ctx: CapabilityResolveContext,
): string[] {
  return target.kind === "literal" ? [target.pattern] : resolveCapabilityDirPatterns(target.dir, ctx)
}
