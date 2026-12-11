/**
 * Launch correlation files under `grok-active/<projectId>/<sha256(tool_use_id)>.json`.
 *
 * The native ids (`tool_use_id` / `tool_call_id` / `parent_tool_call_id`) may
 * contain newline characters (Stage-0 verified), so every file name is a
 * `sha256` hex digest and the raw id lives inside the record.
 *
 * A correlation records whether the launch is a Janus dispatch (`kind:
 * "janus"`, carrying the canonical role, the caller identity, the parsed
 * line-1 dispatch header and the caller model) or a foreign Cursor subagent
 * (`kind: "foreign"`). Inside-subagent `preToolUse` reads it to decide whose
 * capability intent applies; a foreign launch with no correlation must never
 * be blocked, which is why a missing correlation only fails closed while at
 * least one live Janus correlation exists in the workspace (design C6(4),
 * accepted limit).
 *
 * A record may also carry the launch's `conversation_id` (the lookup key for
 * `findCorrelationsByConversationId`) plus the `caller_deferred` and `denied`
 * flags, each present only as `true`. A `denied` record carries the bounded
 * `denied_reason` the `subagentStart` deny gave (hardening C6), so the later
 * hooks of a tool-dead session can name the real cause.
 */
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { DispatchRole } from "@janus-agent/agent-runtime"

import type { ParsedDispatchHeader } from "./hook-header.ts"
import { GROK_ACTIVE_MAX_AGE_MS, sha256Hex } from "./hook-paths.ts"

export type CorrelationKind = "janus" | "foreign"

/** One recorded `Task` launch. */
export interface CorrelationRecord {
  readonly v: 1
  readonly kind: CorrelationKind
  readonly tool_use_id: string
  readonly subagent_type: string
  readonly project_id: string
  readonly workspace: string
  readonly created_at: number
  readonly role?: DispatchRole
  readonly subagent_id?: string
  /** The dispatching identity: `depth-0-user`, a dispatch role, or `subagent`. */
  readonly caller?: string
  /** The model that issued the `Task` call (the review guard's reference model). */
  readonly caller_model?: string
  /** The subagent's own model, recorded at `subagentStart`. */
  readonly model?: string
  /** The root `agentId` this launch resumes, when it is a resume. */
  readonly resume_agent_id?: string
  /** The parsed anchored dispatch header (review seats). */
  readonly dispatch?: ParsedDispatchHeader
  /** The `Task` prompt (persisted into the journal on a fresh launch). */
  readonly prompt?: string
  readonly transcript_path?: string | null
  /** Hash of the executing hook bundle, compared at completion for skew advisory. */
  readonly core_hash?: string
  /**
   * Review-model advisories the admission guard returned (same-family review
   * pairs). Written once at the admission stamp; emitted read-only at
   * completion and never written back by the emit paths.
   */
  readonly review_advisories?: ReadonlyArray<string>
  /**
   * The inner message of the `[model-pin-advisory: ...]` line, recorded at the
   * admission stamp when the serving model differs from the configured pin but
   * the exported agent file still carries that pin. Emitted read-only.
   */
  readonly model_pin_advisory?: string
  /**
   * The admission stamp: written by `subagentStart` only after every deny and
   * throw point has passed. An unstamped `kind: "janus"` record is a session
   * the host may still be running after a denied launch, so every tool call
   * inside it is denied (the host ignores a `subagentStart` deny).
   */
  readonly admitted?: true
  /** The native `conversation_id` of the launch, used to find a record by conversation. */
  readonly conversation_id?: string
  /** Present only as `true`: the caller verification is deferred. */
  readonly caller_deferred?: true
  /** Present only as `true`: the launch was denied. */
  readonly denied?: true
  /**
   * hardening C6: why `subagentStart` denied the launch, written with `denied`
   * and never with the admission stamp. Present only as a non-empty string.
   */
  readonly denied_reason?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function parseHeaderBlock(value: unknown): ParsedDispatchHeader | undefined {
  if (!isRecord(value)) return undefined
  const protocol = stringField(value.protocol)
  const stage = stringField(value.stage)
  const ids = Array.isArray(value.reviewsJobIDs)
    ? value.reviewsJobIDs.filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined
  const header: ParsedDispatchHeader = {
    ...(protocol !== undefined ? { protocol: protocol as NonNullable<ParsedDispatchHeader["protocol"]> } : {}),
    ...(stage !== undefined ? { stage: stage as NonNullable<ParsedDispatchHeader["stage"]> } : {}),
    ...(ids !== undefined ? { reviewsJobIDs: ids } : {}),
  }
  return header
}

/**
 * `review_advisories` is admitted only as a non-empty array of non-empty
 * strings; any other shape (non-array, empty array, or a blank/non-string
 * entry) is dropped and the record survives without the field.
 */
function parseReviewAdvisories(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  if (!value.every((entry): entry is string => typeof entry === "string" && entry.length > 0)) return undefined
  return value
}

/** Validate a raw parsed JSON value into a correlation record (or undefined). */
export function parseCorrelation(value: unknown): CorrelationRecord | undefined {
  if (!isRecord(value)) return undefined
  if (value.v !== 1) return undefined
  if (value.kind !== "janus" && value.kind !== "foreign") return undefined
  const toolUseID = stringField(value.tool_use_id)
  const subagentType = stringField(value.subagent_type)
  const projectID = stringField(value.project_id)
  const workspace = stringField(value.workspace)
  const createdAt = typeof value.created_at === "number" ? value.created_at : undefined
  if (toolUseID === undefined || subagentType === undefined || projectID === undefined || workspace === undefined) {
    return undefined
  }
  if (createdAt === undefined) return undefined
  const header = parseHeaderBlock(value.dispatch)
  const reviewAdvisories = parseReviewAdvisories(value.review_advisories)
  return {
    v: 1,
    kind: value.kind,
    tool_use_id: toolUseID,
    subagent_type: subagentType,
    project_id: projectID,
    workspace,
    created_at: createdAt,
    ...(stringField(value.role) !== undefined ? { role: value.role as DispatchRole } : {}),
    ...(stringField(value.subagent_id) !== undefined ? { subagent_id: value.subagent_id as string } : {}),
    ...(stringField(value.caller) !== undefined ? { caller: value.caller as string } : {}),
    ...(stringField(value.caller_model) !== undefined ? { caller_model: value.caller_model as string } : {}),
    ...(stringField(value.model) !== undefined ? { model: value.model as string } : {}),
    ...(stringField(value.resume_agent_id) !== undefined
      ? { resume_agent_id: value.resume_agent_id as string }
      : {}),
    ...(header !== undefined ? { dispatch: header } : {}),
    ...(stringField(value.prompt) !== undefined ? { prompt: value.prompt as string } : {}),
    ...(typeof value.transcript_path === "string" || value.transcript_path === null
      ? { transcript_path: value.transcript_path }
      : {}),
    ...(stringField(value.core_hash) !== undefined ? { core_hash: value.core_hash as string } : {}),
    ...(reviewAdvisories !== undefined ? { review_advisories: reviewAdvisories } : {}),
    ...(stringField(value.model_pin_advisory) !== undefined
      ? { model_pin_advisory: value.model_pin_advisory as string }
      : {}),
    ...(value.admitted === true ? { admitted: true as const } : {}),
    ...(stringField(value.conversation_id) !== undefined
      ? { conversation_id: value.conversation_id as string }
      : {}),
    ...(value.caller_deferred === true ? { caller_deferred: true as const } : {}),
    ...(value.denied === true ? { denied: true as const } : {}),
    ...(stringField(value.denied_reason) !== undefined ? { denied_reason: value.denied_reason as string } : {}),
  }
}

/** The correlation file path for one raw `tool_use_id`. */
export function correlationPath(activeRoot: string, projectID: string, toolUseID: string): string {
  return join(activeRoot, projectID, `${sha256Hex(toolUseID)}.json`)
}

/** Atomically write one correlation record (temp + rename inside the same dir). */
export async function writeCorrelation(
  activeRoot: string,
  projectID: string,
  record: CorrelationRecord,
): Promise<void> {
  const dir = join(activeRoot, projectID)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = correlationPath(activeRoot, projectID, record.tool_use_id)
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 })
  await rename(temporary, target)
}

/** Read one correlation; absent or corrupt → undefined. */
export async function readCorrelation(
  activeRoot: string,
  projectID: string,
  toolUseID: string,
): Promise<CorrelationRecord | undefined> {
  const path = correlationPath(activeRoot, projectID, toolUseID)
  try {
    const raw = await readFile(path, "utf8")
    return parseCorrelation(JSON.parse(raw))
  } catch {
    return undefined
  }
}

/** Remove the correlation for one raw `tool_use_id`; missing is fine. */
export async function removeCorrelation(activeRoot: string, projectID: string, toolUseID: string): Promise<void> {
  try {
    await unlink(correlationPath(activeRoot, projectID, toolUseID))
  } catch {
    // Already gone (or never written): cleanup is idempotent.
  }
}

/** List every readable correlation in one project directory. */
export async function listCorrelations(activeRoot: string, projectID: string): Promise<CorrelationRecord[]> {
  const dir = join(activeRoot, projectID)
  let names: string[]
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }
  const records: CorrelationRecord[] = []
  for (const name of names) {
    try {
      const raw = await readFile(join(dir, name), "utf8")
      const parsed = parseCorrelation(JSON.parse(raw))
      if (parsed !== undefined) records.push(parsed)
    } catch {
      // A corrupt correlation is treated as absent.
    }
  }
  return records
}

/**
 * Count live (`<24h` by file mtime) `kind: "janus"` correlations. The accepted
 * limit is deliberate: a lone live Janus subagent that lost its own
 * correlation file sees a count of 0 and is allowed, trading a narrow
 * fail-open gap for zero foreign Cursor breakage.
 */
export async function countLiveJanusCorrelations(
  activeRoot: string,
  projectID: string,
  now: number,
  maxAgeMs: number = GROK_ACTIVE_MAX_AGE_MS,
): Promise<number> {
  const dir = join(activeRoot, projectID)
  let names: string[]
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json"))
  } catch {
    return 0
  }
  let count = 0
  for (const name of names) {
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (!(info.mtimeMs >= now - maxAgeMs)) continue
      const parsed = parseCorrelation(JSON.parse(await readFile(path, "utf8")))
      if (parsed?.kind === "janus") count += 1
    } catch {
      // Skip unreadable/corrupt files.
    }
  }
  return count
}

/** Find the correlation recorded for one native `subagent_id` (cleanup path). */
export async function findCorrelationBySubagentId(
  activeRoot: string,
  projectID: string,
  subagentID: string,
): Promise<CorrelationRecord | undefined> {
  const records = await listCorrelations(activeRoot, projectID)
  return records.find((record) => record.subagent_id === subagentID)
}

/** Find every correlation recorded for one native `conversation_id` (no age filter). */
export async function findCorrelationsByConversationId(
  activeRoot: string,
  projectID: string,
  conversationID: string,
): Promise<CorrelationRecord[]> {
  const records = await listCorrelations(activeRoot, projectID)
  return records.filter((record) => record.conversation_id === conversationID)
}
