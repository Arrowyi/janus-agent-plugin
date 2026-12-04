import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

import { normalizeWriterDocsRoots, type JanusPluginConfig } from "./plugin-config.ts"

/**
 * Single owner of the host-neutral role vocabulary: the 15 role keys and
 * descriptions, the shared rule constants consumed by the permission compiler,
 * every XDG state-dir resolver, and the expressive `RoleCapabilityIntent` model
 * that mirrors the design record's 15-role permission matrix. Hosts translate
 * the intent into their own ordered permission rules; nothing here references a
 * specific host.
 */

/** The 15 registered roles, in family order (primaries, then leaves). */
export const AGENT_ROLES = [
  "janus",
  "simple",
  "consultant",
  "architect",
  "tech-lead",
  "code-engineer",
  "author",
  "author-writer",
  "author-reviewer",
  "common-explorer",
  "consultant-analyst",
  "consultant-critic",
  "consultant-auditor",
  "solution-reviewer",
  "code-reviewer",
] as const

export type AgentRoleKey = (typeof AGENT_ROLES)[number]

export const COMMON_EXPLORER_DESCRIPTION =
  "Shared research floor for all three teams: searches external documentation and open-source practice and surveys the local codebase for bounded questions. Dispatched by consultant, architect, code-engineer, and author; read-only and a leaf that never dispatches."

export const CONSULTANT_ANALYST_DESCRIPTION =
  "Consultation team analyst. Reasons over gathered evidence when interpretation, conflicting sources, or important trade-offs could change the conclusion; returns a structured analysis. Model diversity is a runtime property reported in bindings, not a role guarantee."

export const CONSULTANT_CRITIC_DESCRIPTION =
  "Consultation team challenger. Independently searches for opposing, qualifying, and superseding sources when a consequential conclusion or uncertain plan step needs challenge; runs the counter_evidence, hypothesis_matrix, and plan_robustness protocol cards and reports only correctness-affecting problems."

export const CONSULTANT_AUDITOR_DESCRIPTION =
  "Consultation team source-intent specialist. Audits user reviews, promotional claims, and purportedly independent third-party material when sponsorship, coordination, or provenance is relevant or uncertain; reports observable signals and missing evidence rather than assuming clean."

export const CODE_REVIEWER_DESCRIPTION =
  "R&D team's per-milestone reviewer: independently reviews each completed milestone's git diff patch (code_plan_review) against the accepted design record, the plan.md baseline, and the code-engineer's actual verification output; reports only correctness-affecting problems."

export const AUTHOR_WRITER_DESCRIPTION =
  "Documentation team's scoped-write author executor and the sole author of reader-facing prose. Produces the pre-approval writing blueprint, drafts and maintains approved document files under the configured writer roots, and runs coherence and editorial passes; targeted web lookups with a source ledger only — no shell, no dispatch, no memory."

export const AUTHOR_REVIEWER_DESCRIPTION =
  "Documentation team's independent read-only reviewer, dispatched by the author after the writer's draft: checks facts, source symbols, and paths against the source ledger and current source, alignment with the brief's outline, audience, and section goals, and human readability including first-use term explanations. Returns a structured report; budgeted web lookups only — no shell, no dispatch, no edits."

export const SIMPLE_DESCRIPTION =
  "Economical quick-answer entry (DeepSeek V4.1-Flash by default) for low-risk facts, concepts, and simple how-to. A leaf: never dispatches; escalates multi-source/contested questions to the consultant, architecture questions to the architect, coding to the tech-lead, documents to the author, and general questions to janus."

export const CODE_ENGINEER_DESCRIPTION =
  "Dual-tier coding execution leaf. The tech-lead dispatches its milestones at both tiers; the four primary hubs (janus, consultant, architect, author) also dispatch it at tier \"fast\" for zero-persistent-change probes and executable tests. At tier \"standard\" (Senior Code Engineer) it writes L3 core logic — concurrency, idempotency, transaction boundaries, auth, money, data deletion or migration — and its red-green failing-test proofs; at tier \"fast\" (Junior Code Engineer) it implements spec-complete modules, unit tests, batch mechanical coding, and one-off probes from a settled spec. A leaf: never dispatches; runs the project's own compile/typecheck/lint/test commands to green before returning; stops and reports up on anything ambiguous, judgment-heavy, debugging, protocol-precision, unplanned cross-module, or security-sensitive — never attempts them."

export const TECH_LEAD_DESCRIPTION =
  "R&D team's thin controller (Tech Lead): reads an accepted design.md 100% read-only or starts from the raw requirement, writes plan.md beside the record, and schedules its milestones to completion in fresh code-engineer and reviewer sessions — it never writes business code itself. Routes L1/L2 milestones to the code-engineer's fast tier and L3 core logic to the standard tier, builds the tree-snapshot baselines and review patches, guards AGENTS.md/CLAUDE.md and the confirmed paths, and escalates one-way design deviations back to the architect."

export const SOLUTION_REVIEWER_DESCRIPTION =
  "R&D team's independent solution reviewer with exactly three duties: a one-way design pre-mortem for the architect, Stage-1 plan review of the tech-lead's plan.md, and Stage-2 final review of the whole task's integrated patch; reports only correctness-affecting problems. Read-only leaf: never edits, never dispatches, never audits web sources."

export const ARCHITECT_DESCRIPTION =
  "R&D team's solution and architecture entry, starting from a one-sentence requirement: runs brainstorming ⇄ convergence ⇄ system/module design with the user, dispatches common-explorer for research, sends one-way decisions to the solution-reviewer for a design pre-mortem, and dispatches code-engineer at tier \"fast\" for zero-persistent-change probes that confirm a design claim by running it. Sole author of `design.md`; the tech-lead plans and the code-engineer implements, with the record 100% read-only."

export const AUTHOR_DESCRIPTION =
  "Documentation team's editor-in-chief entry: owns doc-mode profiles (tutorial / architecture / explanation), the outline approval gate, the author brief, verification of load-bearing claims, and publishing. Dispatches author-writer for prose and code-engineer for executable verification; reviews the writer's diff and reuses writer sessions."

export const JANUS_DESCRIPTION =
  "Daily-driver primary and default entry point. Handles general questions, light tasks, and routing: sends quick answers to simple, evidence work to consultant, architecture work to architect, coding to the tech-lead, durable documents to author, and zero-persistent-change probes and spot tests to code-engineer at tier \"fast\". Does not do deep research or heavy coding itself."

export const CONSULTANT_DESCRIPTION =
  "Consultation team's evidence and decision entry for consultation requests: owns intake, evidence, synthesis, memory, and delivery for select, verify, roadmap, research, and guide requests, hands design work to the architect and durable documents to the author, and dispatches code-engineer at tier \"fast\" for one-off executable probes and tests that leave no persistent file change."

/** Description per role, keyed by the canonical host-neutral role name. */
export const ROLE_DESCRIPTIONS: Record<AgentRoleKey, string> = {
  janus: JANUS_DESCRIPTION,
  simple: SIMPLE_DESCRIPTION,
  consultant: CONSULTANT_DESCRIPTION,
  architect: ARCHITECT_DESCRIPTION,
  "tech-lead": TECH_LEAD_DESCRIPTION,
  "code-engineer": CODE_ENGINEER_DESCRIPTION,
  author: AUTHOR_DESCRIPTION,
  "author-writer": AUTHOR_WRITER_DESCRIPTION,
  "author-reviewer": AUTHOR_REVIEWER_DESCRIPTION,
  "common-explorer": COMMON_EXPLORER_DESCRIPTION,
  "consultant-analyst": CONSULTANT_ANALYST_DESCRIPTION,
  "consultant-critic": CONSULTANT_CRITIC_DESCRIPTION,
  "consultant-auditor": CONSULTANT_AUDITOR_DESCRIPTION,
  "solution-reviewer": SOLUTION_REVIEWER_DESCRIPTION,
  "code-reviewer": CODE_REVIEWER_DESCRIPTION,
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

/** The effect a host applies to a capability family resource. */
export type CapabilityEffect = "inherit" | "allow" | "deny" | "ask"

/** Symbolic directories a host resolves to concrete path scopes at compile time. */
export type CapabilityDir =
  | "design"
  | "ledger"
  | "author"
  | "lite"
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
 * Per-role capability intent mirroring the design record's 15-role permission
 * matrix cell-for-cell. The compiled effect is the contract; see
 * `role-specs.test.ts` for the row-by-row assertions.
 */
export const ROLE_CAPABILITY_INTENTS: Record<AgentRoleKey, RoleCapabilityIntent> = {
  janus: intent({
    external: { effect: "inherit", grants: [grant("design", "allow", "allow", "allow")] },
  }),
  consultant: intent({
    external: { effect: "inherit", grants: [grant("ledger", "allow", "allow", "allow")] },
  }),
  architect: intent({
    external: { effect: "inherit", grants: [grant("design", "allow", "allow", "allow")] },
  }),
  author: intent({
    external: {
      effect: "inherit",
      grants: [
        grant("author", "allow", "allow", "allow"),
        grant("design", "allow", "allow", "allow"),
      ],
    },
  }),
  "tech-lead": intent({
    workspaceEdit: scope("deny"),
    external: { effect: "inherit", grants: [grant("design", "allow", "allow", "allow")] },
    shell: scope("allow"),
  }),
  simple: intent({
    workspaceEdit: scope("ask", [dirRule("lite", "allow")]),
    external: { effect: "inherit", grants: [grant("lite", "allow", "allow", "allow")] },
    shell: scope("ask", literalRules(READONLY_BASH_RULES)),
    subagent: "deny",
    webfetch: "allow",
    dispatch: "deny",
  }),
  "code-engineer": intent({
    workspaceEdit: scope("allow"),
    external: { effect: "deny", grants: [grant("shared-tmpdir", "allow", "allow", "allow")] },
    shell: scope("allow", literalRules(CODE_ENGINEER_BASH_DENY_RULES)),
    subagent: "deny",
    dispatch: "deny",
    memory: "deny",
  }),
  "author-writer": intent({
    workspaceEdit: scope("deny", [dirRule("writer-roots", "allow")]),
    external: { effect: "deny", grants: [EXTERNAL_AUTHOR_READ] },
    shell: scope("deny"),
    subagent: "deny",
    webfetch: "allow",
    dispatch: "deny",
    memory: "deny",
  }),
  "author-reviewer": intent({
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
  "code-reviewer": intent({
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

/** The shared temporary scratch scopes a coding leaf may touch. */
function sharedTmpdirPatterns(): string[] {
  const tmp = tmpdir()
  const scopes = new Set([
    `${tmp}/opencode`,
    `${realpathSync(tmp)}/opencode`,
    "/tmp/opencode",
    "/private/tmp/opencode",
  ])
  return [...scopes].map((scopeDir) => `${scopeDir}/**`)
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
    case "ledger":
      return [`${resolveLedgerStateDir(ctx.env)}/${computeProjectId(ctx.directory)}/**`]
    case "author":
      return [`${resolveAuthorStateDir(ctx.env)}/**`]
    case "lite":
      return [`${resolveSimpleWorkspaceDir(ctx.pluginConfig, ctx.env)}/**`]
    case "journal":
      return [`${resolveJournalStateDir(ctx.env)}/*`]
    case "shared-tmpdir":
      return sharedTmpdirPatterns()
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
