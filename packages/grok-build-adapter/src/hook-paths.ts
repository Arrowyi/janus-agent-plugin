/**
 * Path, hashing and role-classification helpers for the Grok Build hook runner.
 *
 * Every state root is derived from an injected environment record (never from
 * `process.env` directly) so the runner's tests can simulate the whole state
 * tree under a temporary directory: no test ever touches the live
 * `~/.local/state/janus-agent`, `~/.config/janus-agent`, or `~/.cursor`.
 *
 * Two sibling state trees live under `$XDG_STATE_HOME/janus-agent`:
 *
 * - `journal-grok/` — the host-scoped dispatch journal (MS3 `JournalStore`
 *   `baseDir`), deliberately separate from OpenCode's `journal/` so its 30-day
 *   sweep can never reach another host's evidence.
 * - `grok-active/` — the launch correlation files, one per live `Task` call,
 *   named by `sha256(tool_use_id)` because the native ids may contain newline
 *   characters and are therefore unsafe as file names.
 */
import { createHash } from "node:crypto"
import { join } from "node:path"

import type { AgentRoleKey } from "@janus-agent/agent-runtime"

/** Prefix of an exported Janus subagent type (`janus-agent-<role>`). */
export const GROK_AGENT_PREFIX = "janus-agent-"

/** A live correlation older than this is stale and swept from `grok-active/`. */
export const GROK_ACTIVE_MAX_AGE_MS = 24 * 3_600_000

/** An unreferenced `journal-grok/` journal older than this is swept. */
export const GROK_JOURNAL_RETENTION_MS = 30 * 86_400_000

/** The sweep runs at most once per hour; `subagentStop` calls the gate. */
export const GROK_SWEEP_INTERVAL_MS = 3_600_000

/** The best-effort hook error log is capped at 256 KB (design C6(1)). */
export const GROK_ERROR_LOG_CAP_BYTES = 256 * 1024

/** The four primary hubs: their own `~/.cursor` state is not privileged. */
const PRIMARY_ROLES: ReadonlySet<AgentRoleKey> = new Set<AgentRoleKey>([
  "janus",
  "consultant",
  "architect",
  "author",
])

/** True for the four primary hubs whose `~/.cursor` surface stays unprivileged. */
export function isPrimaryRole(role: AgentRoleKey): boolean {
  return PRIMARY_ROLES.has(role)
}

function homeDir(env: NodeJS.ProcessEnv): string | undefined {
  return env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : undefined
}

/** `$XDG_STATE_HOME` > `$HOME/.local/state`; undefined when neither resolves. */
export function resolveStateHome(env: NodeJS.ProcessEnv): string | undefined {
  if (env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME.length > 0) return env.XDG_STATE_HOME
  const home = homeDir(env)
  return home === undefined ? undefined : join(home, ".local", "state")
}

/** `$XDG_CONFIG_HOME` > `$HOME/.config`; undefined when neither resolves. */
export function resolveConfigHome(env: NodeJS.ProcessEnv): string | undefined {
  if (env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME.length > 0) return env.XDG_CONFIG_HOME
  const home = homeDir(env)
  return home === undefined ? undefined : join(home, ".config")
}

/** `$XDG_STATE_HOME/janus-agent` > `$HOME/.local/state/janus-agent`. */
export function resolveGrokStateRoot(env: NodeJS.ProcessEnv): string {
  const stateHome = resolveStateHome(env)
  if (stateHome === undefined) throw new Error("grok hook: cannot resolve a state directory (set XDG_STATE_HOME or HOME)")
  return join(stateHome, "janus-agent")
}

/** The `JournalStore` `baseDir`: `$XDG_STATE_HOME/janus-agent/journal-grok`. */
export function resolveGrokJournalRoot(env: NodeJS.ProcessEnv): string {
  return join(resolveGrokStateRoot(env), "journal-grok")
}

/** The live correlation root: `$XDG_STATE_HOME/janus-agent/grok-active`. */
export function resolveGrokActiveRoot(env: NodeJS.ProcessEnv): string {
  return join(resolveGrokStateRoot(env), "grok-active")
}

/** The capped best-effort error log: `$XDG_STATE_HOME/janus-agent/grok-hook-errors.log`. */
export function resolveGrokErrorLogPath(env: NodeJS.ProcessEnv): string {
  return join(resolveGrokStateRoot(env), "grok-hook-errors.log")
}

/** The hourly sweep gate marker: `$XDG_STATE_HOME/janus-agent/grok-sweep.stamp`. */
export function resolveGrokSweepStampPath(env: NodeJS.ProcessEnv): string {
  return join(resolveGrokStateRoot(env), "grok-sweep.stamp")
}

/** `$XDG_CONFIG_HOME/janus-agent` — the Janus config surface for this host. */
export function resolveGrokConfigDir(env: NodeJS.ProcessEnv): string | undefined {
  const configHome = resolveConfigHome(env)
  return configHome === undefined ? undefined : join(configHome, "janus-agent")
}

/** `$HOME/.cursor` — the native Grok Build state surface. */
export function resolveGrokCursorDir(env: NodeJS.ProcessEnv): string | undefined {
  const home = homeDir(env)
  return home === undefined ? undefined : join(home, ".cursor")
}

/** Hex `sha256` of a raw native id, used for every correlation file name. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}
