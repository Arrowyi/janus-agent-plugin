/**
 * The Two-Way Grok Build tool map.
 *
 * A data-driven bridge from Grok Build's `tool_name` + `tool_input` field
 * names to `evaluateRoleCapability` invocations, so a field-name correction
 * never needs a rebuild: the runtime override file
 * `$XDG_CONFIG_HOME/janus-agent/grok-tool-map.json` (seeded by `bin/janus-grok
 * sync`) is read at hook time and wins per entry.
 *
 * EVIDENCE TAGS (design record §0 Two-Way items; corrected via
 * `grok-tool-map.json` after the post-deploy 5-check, without a rebuild):
 *
 * - `verified-observed` (Stage-0 probe): the `Read` tool carries
 *   `tool_input.file_path`, and the `Task` tool is the subagent surface
 *   (`{ description, prompt, subagent_type, resume? }`).
 * - `inferred`: every other entry below — the exact `tool_name` spellings and
 *   `tool_input` field keys for `Shell`, `Write`/`Edit`/`Delete`, the web
 *   tools, and the MCP (`janus-memory`) naming convention. They are honest
 *   defaults, not facts: unmapped tool names fail closed (deny) on
 *   read-only/scoped-write profiles, and a mapped tool whose configured
 *   `patternField` yields no string is denied fail-closed as well — a
 *   wildcard fallback would disable the deny-bearing rules exactly when the
 *   inferred key is wrong.
 *
 * Failure semantics (guardrail 0.2): the override file is optional; when it
 * exists but is unreadable or invalid, `readGrokToolMap` returns an EXPLICIT
 * `error` state and `resolveActiveToolMap` throws — there is NEVER a silent
 * fallback to the built-in defaults. The hook runner consumes the error state
 * fail-closed and `bin/janus-grok validate` reports it.
 */
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { z } from "zod"
import {
  evaluateRoleCapability,
  isMissingFileError,
  type AgentRoleKey,
  type CapabilityEvalContext,
  type CapabilityEvaluation,
} from "@janus-agent/agent-runtime"

/** One mapping: a Grok tool name → one capability invocation. */
export interface GrokToolMapEntry {
  /** The capability action fed to `evaluateRoleCapability` (e.g. `edit`, `shell`). */
  readonly action: string
  /** The `tool_input` field carrying the target resource; absent → wildcard. */
  readonly patternField?: string
  /** A static target that overrides the field-extracted pattern. */
  readonly pattern?: string
  /**
   * `true` = `patternField` may be absent; an absent field evaluates against
   * the workspace directory. A present field must still be a non-empty string.
   */
  readonly optionalPatternField?: boolean
}

/** A `grok-tool-map.json` entry: a mapping plus its `sync` provenance flag. */
export interface GrokToolMapFileEntry extends GrokToolMapEntry {
  /** `true` = the user edited or added this entry; `sync` must preserve it. */
  readonly userModified?: boolean
}

/**
 * The built-in map. Keys ending in `*` are prefix wildcards (longest prefix
 * wins; exact keys always beat wildcards).
 */
export const GROK_BUILTIN_TOOL_MAP: Readonly<Record<string, GrokToolMapEntry>> = {
  Read: { action: "read", patternField: "file_path" },
  Write: { action: "edit", patternField: "file_path" },
  Edit: { action: "edit", patternField: "file_path" },
  Delete: { action: "edit", patternField: "file_path" },
  // Live Cursor `Grep` carries an optional `file_path`; an absent path searches
  // the workspace. `Glob` is deliberately unmapped (fail-closed).
  Grep: { action: "read", patternField: "file_path", optionalPatternField: true },
  Shell: { action: "shell", patternField: "command" },
  // The Task surface is capability-evaluated through the same intent
  // (`subagent` baseline); the correlation/dispatch guard runs beside it.
  Task: { action: "subagent" },
  // Live Cursor `WebSearch` sends `search_term`; no field is required.
  WebSearch: { action: "websearch" },
  WebFetch: { action: "webfetch", patternField: "url" },
  // MCP (janus-memory): the capability vocabulary knows the `janus-memory_*`
  // tool family, so every MCP tool under the server maps onto it.
  "mcp__janus-memory__*": { action: "janus-memory_*" },
  "mcp__user-janus-memory__*": { action: "janus-memory_*" },
}

/** STRICT schema for one `grok-tool-map.json` entry: unknown keys are rejected. */
const GrokToolMapEntrySchema = z
  .object({
    action: z.string().min(1),
    patternField: z.string().min(1).optional(),
    pattern: z.string().min(1).optional(),
    optionalPatternField: z.boolean().optional(),
    userModified: z.boolean().optional(),
  })
  .strict()

/** STRICT schema for the whole override file: `toolName → entry`. */
export const GrokToolMapFileSchema = z.record(z.string().min(1), GrokToolMapEntrySchema)

/** The resolved override-file state; the `error` variant is consumed fail-closed. */
export type GrokToolMapState =
  | { readonly status: "absent"; readonly path: string | undefined }
  | {
      readonly status: "loaded"
      readonly path: string
      readonly map: Readonly<Record<string, GrokToolMapFileEntry>>
    }
  | { readonly status: "error"; readonly path: string | undefined; readonly reason: string }

/** The override file path: `$XDG_CONFIG_HOME/janus-agent/grok-tool-map.json`. */
export function resolveGrokToolMapPath(env: NodeJS.ProcessEnv): string | undefined {
  const xdg = env.XDG_CONFIG_HOME
  if (xdg !== undefined && xdg.trim().length > 0) return join(xdg, "janus-agent", "grok-tool-map.json")
  const home = env.HOME
  if (home === undefined || home.length === 0) return undefined
  return join(home, ".config", "janus-agent", "grok-tool-map.json")
}

/**
 * Read the optional runtime override. ABSENT → `absent` (built-in defaults
 * apply). PRESENT but unreadable, unparseable, or schema-invalid → `error`
 * with the path and the reason; callers must NOT fall back to the defaults.
 */
export async function readGrokToolMap(env: NodeJS.ProcessEnv): Promise<GrokToolMapState> {
  const path = resolveGrokToolMapPath(env)
  if (path === undefined) return { status: "absent", path: undefined }

  let rawText: string
  try {
    rawText = await readFile(path, "utf8")
  } catch (e) {
    if (isMissingFileError(e)) return { status: "absent", path }
    const detail = e instanceof Error ? e.message : String(e)
    return { status: "error", path, reason: `cannot read ${path}: ${detail}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    return { status: "error", path, reason: `invalid JSON in ${path}: ${detail}` }
  }

  const result = GrokToolMapFileSchema.safeParse(parsed)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
    return { status: "error", path, reason: `invalid grok-tool-map.json in ${path}: ${issues}` }
  }

  return { status: "loaded", path, map: result.data }
}

/**
 * Resolve the active tool map. `absent` → the built-in defaults; `loaded` →
 * built-in defaults with the file's entries winning per tool name; `error` →
 * THROW (fail closed, never a silent fallback to defaults).
 */
export function resolveActiveToolMap(
  state: GrokToolMapState,
): Readonly<Record<string, GrokToolMapFileEntry>> {
  if (state.status === "error") {
    throw new Error(
      `grok-tool-map: ${state.reason} (failing closed; fix or remove the file — defaults are NOT silently restored)`,
    )
  }
  if (state.status === "absent") {
    return Object.fromEntries(Object.entries(GROK_BUILTIN_TOOL_MAP).map(([k, v]) => [k, { ...v }]))
  }
  return { ...GROK_BUILTIN_TOOL_MAP, ...state.map }
}

/**
 * The pure `sync` merge: regenerate every entry from the current built-in
 * defaults EXCEPT the entries the user marked `userModified: true`, which are
 * preserved as-is — including entries that no longer exist in the built-ins
 * (a user-added tool) and entries whose keys a default no longer covers.
 * Non-`userModified` file entries are dropped (stale regenerations).
 */
export function mergeGrokToolMapForSync(
  builtIn: Readonly<Record<string, GrokToolMapEntry>>,
  existing: Readonly<Record<string, GrokToolMapFileEntry>> | undefined,
): Record<string, GrokToolMapFileEntry> {
  const merged: Record<string, GrokToolMapFileEntry> = {}
  for (const [key, value] of Object.entries(builtIn)) {
    merged[key] = { ...value, userModified: false }
  }
  if (existing !== undefined) {
    for (const [key, value] of Object.entries(existing)) {
      if (value.userModified === true) merged[key] = { ...value, userModified: true }
    }
  }
  return merged
}

/** Longest-prefix wildcard lookup: exact own-property keys first. */
function lookupGrokToolEntry(
  map: Readonly<Record<string, GrokToolMapFileEntry>>,
  toolName: string,
): GrokToolMapFileEntry | undefined {
  if (Object.hasOwn(map, toolName)) return map[toolName]
  let best: { readonly prefix: string; readonly entry: GrokToolMapFileEntry } | undefined
  for (const [key, value] of Object.entries(map)) {
    if (!key.endsWith("*")) continue
    const prefix = key.slice(0, -1)
    if (toolName.startsWith(prefix) && (best === undefined || prefix.length > best.prefix.length)) {
      best = { prefix, entry: value }
    }
  }
  return best?.entry
}

/**
 * Resolve the invocation pattern for a mapped entry. Returns `undefined` when
 * a `patternField` IS configured but `tool_input` carries no string under it —
 * exactly the Two-Way hazard where the inferred field key is wrong. Callers
 * must fail closed in that case: an `*` fallback would bypass every
 * deny-bearing rule (the forbidden-command set, the journal-dir denies) at the
 * one moment the field mapping is unproven.
 */
function fieldPattern(
  entry: GrokToolMapEntry,
  toolInput: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (entry.pattern !== undefined) return entry.pattern
  if (entry.patternField === undefined) return "*"
  const value = toolInput?.[entry.patternField]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Evaluate one Grok tool invocation against a role's capability intent.
 *
 * A mapped tool becomes the entry's capability invocation (the pattern comes
 * from `tool_input[patternField]`, or the static `pattern`, or the wildcard).
 * When a configured `patternField` yields no string — the field key is tagged
 * `inferred` and may be wrong — the call is DENIED fail-closed (design P3 /
 * plan §0.2): an `*` fallback would silently disable the deny rules exactly
 * when the mapping is unproven. The fix lands in `grok-tool-map.json` without
 * a rebuild.
 *
 * An UNMAPPED tool name is delegated to the evaluator as-is, which defaults
 * unmapped tools to `deny` on read-only/scoped-write profiles and `allow` on
 * full-write profiles — the LLM-error guardrail, not an OS sandbox.
 */
export function evaluateGrokToolCapability(
  map: Readonly<Record<string, GrokToolMapFileEntry>>,
  role: AgentRoleKey,
  toolName: string,
  toolInput: Readonly<Record<string, unknown>> | undefined,
  ctx: CapabilityEvalContext,
  mcpServerName?: string,
): CapabilityEvaluation {
  const qualified =
    toolName.startsWith("MCP:") && mcpServerName !== undefined && mcpServerName.length > 0
      ? `mcp__${mcpServerName}__${toolName.slice(4)}`
      : undefined
  const entry =
    (qualified !== undefined ? lookupGrokToolEntry(map, qualified) : undefined) ??
    lookupGrokToolEntry(map, toolName)
  if (entry === undefined) {
    return evaluateRoleCapability(
      role,
      { tool: qualified ?? toolName, pattern: "*", directory: ctx.directory },
      ctx,
    )
  }
  if (entry.action === "shell" && toolInput !== undefined && Object.hasOwn(toolInput, "cwd")) {
    const cwd = toolInput.cwd
    if (typeof cwd !== "string" || cwd.length === 0) {
      return {
        effect: "deny",
        reason: `grok tool "${toolName}": tool_input.cwd is not a non-empty string; denied fail-closed`,
      }
    }
    const cwdEval = evaluateRoleCapability(role, { tool: "read", pattern: cwd, directory: ctx.directory }, ctx)
    if (cwdEval.effect !== "allow") {
      return { effect: "deny", reason: `grok tool "${toolName}": shell cwd ${cwdEval.effect} — ${cwdEval.reason}` }
    }
  }
  if (entry.optionalPatternField === true && entry.pattern === undefined && entry.patternField !== undefined) {
    const value = toolInput !== undefined && Object.hasOwn(toolInput, entry.patternField)
      ? toolInput[entry.patternField]
      : undefined
    if (value === undefined) {
      return evaluateRoleCapability(
        role,
        { tool: entry.action, pattern: ctx.directory, directory: ctx.directory },
        ctx,
      )
    }
  }
  const pattern = fieldPattern(entry, toolInput)
  if (pattern === undefined) {
    return {
      effect: "deny",
      reason:
        `grok tool "${toolName}": tool_input field "${entry.patternField}" is missing or not a string; ` +
        "denied fail-closed because the field mapping is unproven " +
        "(correct it via grok-tool-map.json without a rebuild)",
    }
  }
  return evaluateRoleCapability(role, { tool: entry.action, pattern, directory: ctx.directory }, ctx)
}
