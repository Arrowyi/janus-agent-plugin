/**
 * The Grok-side capability context and tool-call guard.
 *
 * `evaluateRoleCapability` mirrors each role's `RoleCapabilityIntent` and, by
 * default, denies only the OpenCode journal directory. A native host owns
 * additional privileged state — this adapter's `journal-grok/` and
 * `grok-active/` evidence trees, its own config directory, and (for every
 * non-primary seat) the native `~/.cursor` state — so it passes those four
 * families through the `privilegedPaths` ctx extension, and re-opens only the
 * current Cursor project's tool/terminal spill folders read-only through
 * `hostReadOnlyExceptions`.
 *
 * `grokHookCapabilityCtx` is deliberately NOT named `grokCapabilityContext`:
 * that MS5 export builds the plain config→writer-roots bridge, while this one
 * adds the host privileged paths for a specific role.
 */
import { join, resolve } from "node:path"

import {
  AGENT_ROLES,
  JanusPluginConfigSchema,
  resolveJournalStateDir,
  resolvePathContainment,
  roleFieldPrefix,
  type AgentRoleKey,
  type CapabilityEvalContext,
  type CapabilityEvaluation,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

import { grokCapabilityContext, type GrokBuildConfig } from "./config.ts"
import { resolveGrokRoleModels } from "./model-pin.ts"
import {
  evaluateGrokToolCapability,
  resolveActiveToolMap,
  type GrokToolMapFileEntry,
  type GrokToolMapState,
} from "./tool-map.ts"
import { isPrimaryRole, resolveGrokActiveRoot, resolveGrokConfigDir, resolveGrokCursorDir, resolveGrokJournalRoot } from "./hook-paths.ts"

/**
 * The adapter-side privileged path families (globs), additive denies on the
 * three path actions plus a shell substring deny. `~/.cursor` is privileged
 * only for non-primary seats: the four primary hubs keep their native surface.
 */
export function grokPrivilegedPaths(env: NodeJS.ProcessEnv, role: AgentRoleKey): string[] {
  const paths = [
    `${resolveGrokJournalRoot(env)}/**`,
    `${resolveGrokActiveRoot(env)}/**`,
  ]
  const configDir = resolveGrokConfigDir(env)
  if (configDir !== undefined) paths.push(`${configDir}/**`)
  if (!isPrimaryRole(role)) {
    const cursorDir = resolveGrokCursorDir(env)
    if (cursorDir !== undefined) paths.push(`${cursorDir}/**`)
  }
  return paths
}

const CURSOR_PROJECT_SLUG = /^[A-Za-z0-9._-]+$/

/** Cursor's per-project folder name for a workspace path. */
function slugFromDirectory(directory: string): string {
  return resolve(directory).replace(/^\/+/, "").replace(/[^A-Za-z0-9_-]/g, "-")
}

/**
 * The project slug a host transcript lives under
 * (`<cursorDir>/projects/<slug>/...`), covering single-root and multi-root
 * `.code-workspace` projects alike. A slug that could widen the glob or walk
 * out of `projects/` is rejected.
 */
function slugFromTranscript(cursorDir: string, transcriptPath: string | undefined): string | undefined {
  if (transcriptPath === undefined || transcriptPath.length === 0) return undefined
  const projectsRoot = `${resolve(cursorDir)}/projects/`
  const resolved = resolve(transcriptPath)
  if (!resolved.startsWith(projectsRoot)) return undefined
  const [slug, ...rest] = resolved.slice(projectsRoot.length).split("/")
  if (slug === undefined || rest.length === 0) return undefined
  if (slug === "." || slug === ".." || !CURSOR_PROJECT_SLUG.test(slug)) return undefined
  return slug
}

/** True when either path contains the other, or when either cannot be resolved (fail-closed). */
function pathsOverlap(a: string, b: string): boolean {
  const ab = resolvePathContainment(a, b)
  const ba = resolvePathContainment(b, a)
  if (ab.real === undefined || ba.real === undefined) return true
  return ab.lexicalInside || ab.realInside || ba.lexicalInside || ba.realInside
}

/**
 * The read-only `~/.cursor` spill holes a non-primary seat needs: the current
 * Cursor project's `agent-tools/**` (spilled tool output) and `terminals/**`.
 * Primary seats get none (they keep the whole native surface). A hole that
 * overlaps a journal, the correlation tree, or the config dir is dropped, so
 * an exotic `HOME`/XDG layout can never re-open privileged state.
 */
export function grokHostReadOnlyExceptions(
  env: NodeJS.ProcessEnv,
  role: AgentRoleKey,
  input: { readonly directory: string; readonly transcriptPath?: string | undefined },
): string[] {
  if (isPrimaryRole(role)) return []
  const cursorDir = resolveGrokCursorDir(env)
  if (cursorDir === undefined) return []
  const slug = slugFromTranscript(cursorDir, input.transcriptPath) ?? slugFromDirectory(input.directory)
  const protectedRoots = [
    resolveJournalStateDir(env),
    resolveGrokJournalRoot(env),
    resolveGrokActiveRoot(env),
    ...(resolveGrokConfigDir(env) !== undefined ? [resolveGrokConfigDir(env) as string] : []),
  ]
  return ["agent-tools", "terminals"]
    .map((leaf) => join(resolve(cursorDir), "projects", slug, leaf))
    .filter((root) => !protectedRoots.some((protectedRoot) => pathsOverlap(root, protectedRoot)))
    .map((root) => `${root}/**`)
}

/** Build the capability-evaluation context for one Grok subagent tool call. */
export function grokHookCapabilityCtx(
  env: NodeJS.ProcessEnv,
  input: {
    readonly config: GrokBuildConfig
    readonly directory: string
    readonly role: AgentRoleKey
    readonly transcriptPath?: string | undefined
  },
): CapabilityEvalContext {
  return grokCapabilityContext(
    input.config,
    env,
    input.directory,
    grokPrivilegedPaths(env, input.role),
    grokHostReadOnlyExceptions(env, input.role, input),
  )
}

/** The user's explicit `<role>_model` scalars. Unset roles stay absent so resolution can apply the Grok default. */
function explicitRoleModels(config: GrokBuildConfig): Record<string, string> {
  const out: Record<string, string> = {}
  for (const role of AGENT_ROLES) {
    const key = `${roleFieldPrefix(role)}_model`
    const value = (config as Record<string, unknown>)[key]
    if (typeof value === "string" && value.length > 0) out[key] = value
  }
  return out
}

/**
 * The complete host-neutral config record the capability evaluator and the
 * review guard read. Shared block shapes are copied through. Every role model
 * is the Grok-resolved pin: the user's scalar, with architect/author consultant
 * inheritance, else `GROK_BUILD_MODEL_DEFAULTS`. A launch that recorded
 * `caller_model` still overrides that pin inside the review guard. OpenCode
 * `MODEL_DEFAULTS` are not consulted.
 */
export function toRuntimePluginConfig(config: GrokBuildConfig): JanusPluginConfig {
  const shared = {
    writer_docs_roots: config.writer_docs_roots,
    ...(config.simple_workspace_dir !== undefined
      ? { simple_workspace_dir: config.simple_workspace_dir }
      : {}),
    ...(config.context_watermark !== undefined ? { context_watermark: config.context_watermark } : {}),
    ...explicitRoleModels(config),
  }
  const pins: Record<string, string> = {}
  const models = resolveGrokRoleModels(config)
  for (const role of AGENT_ROLES) pins[`${roleFieldPrefix(role)}_model`] = models[role]
  return JanusPluginConfigSchema.parse({ ...shared, ...pins })
}

/** The outcome of guarding one inside-subagent tool call. */export type GrokToolGuardResult =
  | { readonly ok: true; readonly evaluation: CapabilityEvaluation; readonly map: Readonly<Record<string, GrokToolMapFileEntry>> }
  | { readonly ok: false; readonly reason: string }

/**
 * Resolve the runtime tool map and evaluate one tool call for a Janus
 * subagent. The tool-map error state (unreadable/invalid override file) is
 * fail-closed: guardrail 0.2 forbids a silent fallback to the built-in
 * defaults, because a corrupt override is exactly when a deny-bearing rule
 * could be lost.
 */
export function guardGrokToolCall(input: {
  readonly mapState: GrokToolMapState
  readonly role: AgentRoleKey
  readonly toolName: string
  readonly toolInput: Readonly<Record<string, unknown>> | undefined
  readonly ctx: CapabilityEvalContext
  readonly mcpServerName?: string | undefined
}): GrokToolGuardResult {
  let map: Readonly<Record<string, GrokToolMapFileEntry>>
  try {
    map = resolveActiveToolMap(input.mapState)
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  return {
    ok: true,
    map,
    evaluation: evaluateGrokToolCapability(map, input.role, input.toolName, input.toolInput, input.ctx, input.mcpServerName),
  }
}

