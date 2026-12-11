/**
 * `journal-grok/` persistence for native dispatch jobs.
 *
 * The Grok Build adapter has no host session id, so the native `agentId` UUID
 * is the canonical job id: `postToolUse(Task)` returns it and `subagentStop`
 * confirms it as `child_conversation_id` on a fresh launch (`subagentStop`
 * omits it on `resume`, where the hook runner falls back to the correlation's
 * `resume_agent_id`, the same agentId). Persistence is double-redundant and idempotent — `subagentStop`
 * and `postToolUse` both write, and whichever runs second is a no-op:
 *
 * - a FRESH launch writes the authoritative `JobSpec` at `<agentId>.jsonl`;
 * - a RESUME launch touches the root journal's mtime and records a
 *   continuation `JobSpec` (`continued_from: <agentId>`,
 *   `session_id: <agentId>`) under `sha256(tool_use_id)`, because the resume
 *   returns the SAME `agentId` under a NEW `tool_use_id`.
 *
 * ---------------------------------------------------------------------------
 * PUBLICATION PROTOCOL (crash-safe, no locks, no timeouts)
 * ---------------------------------------------------------------------------
 * Goal: exactly one JobSpec per job file even when two hook processes complete
 * the same job concurrently, and a crashed writer must never block the other.
 *
 *   1. read: an existing spec short-circuits to `exists`;
 *   2. `prepare`: write the complete spec line to a unique
 *      `<journal>.jsonl.tmp.<uuid>` file, fsync, close;
 *   3. `publish`: `link(temp, <journal>.jsonl)` — the OS atomically creates
 *      the canonical name with the complete content, and fails with `EEXIST`
 *      when a competitor already created it. There is no partially written
 *      canonical file to repair and no shared lock to steal;
 *   4. `discard`: unlink only our own temp (namespace-unique, so a cleanup can
 *      never delete a foreign writer's artifact).
 *
 * INVARIANTS a reader can check:
 * - at most one writer publishes a given job file (`link` succeeds once);
 * - a writer that crashes before step 3 leaves only a temp file, which is not
 *   a journal and never blocks a redundant completion;
 * - a writer that stalls arbitrarily long cannot publish after a competitor:
 *   its late `link` gets `EEXIST` and it reports `exists`;
 * - the canonical file either does not exist or contains complete records.
 *
 * This intentionally bypasses `JournalStore.append` for the FIRST record: the
 * store serializes its own appends but cannot make read-check-append atomic
 * across processes, whereas an atomic `link` of a fully written temp can. The
 * store remains the single read/format owner (`baseDir` scoping, parsing,
 * retention); only publication uses the stronger primitive.
 *
 * ---------------------------------------------------------------------------
 * HOLD-AWARE READS (evidence pinned by the sweep exclusion)
 * ---------------------------------------------------------------------------
 * The sweep may unlink an aged canonical `<agentId>.jsonl` after a resume
 * pinned its inode under a hold (see `hook-hold.ts`). Every read therefore
 * falls back to the project's holds directory for that root when the canonical
 * name is ABSENT or EMPTY, so the resume-drift check, the review guard and
 * completion inherit the fallback through this one adapter. A nonempty canonical
 * body that yields no complete record line — an unterminated torn fragment — is
 * an explicit error, never the zero-records fallback: a torn canonical must not
 * be silently masked by a held copy. A canonical that parses (including one cut
 * short after complete records) wins unchanged.
 *
 * IDENTITY is enforced on every read path (canonical, race-recovered body, held
 * copy) by the namespace-aware `journalIdentityProblem` (`hook-identity.ts`): a
 * body is evidence for `jobID` only when it carries exactly one JobSpec that is
 * authoritative in the namespace `jobID` lies in — a root spec naming `jobID`,
 * or an internally consistent continuation spec under a continuation name
 * (`sha256(tool_use_id)`). A spec of another root, or a continuation spec under
 * a root name, is reported, never returned, so `readJobSpec(rootA)` can never
 * expose rootB's evidence.
 *
 * PERSISTENCE is bound to the intended job: the spec to publish must itself be
 * authoritative for its journal name, and an existing journal satisfies the
 * publish (`exists`) only when it records the same parent, `continued_from` and
 * `session_id` (`specBindingProblem`). A foreign spec under the intended name is
 * an explicit error, never a suppressed write.
 */
import { randomUUID } from "node:crypto"
import { link, mkdir, open, unlink, utimes } from "node:fs/promises"
import { dirname, join } from "node:path"

import {
  JournalStore,
  computeProjectId,
  type DispatchProtocol,
  type DispatchRole,
  type DispatchStage,
  type JobSpec,
  type JournalRecord,
  type PortResult,
} from "@janus-agent/agent-runtime"

import { readCanonicalJournalState, readHeldJobRecords } from "./hook-hold.ts"
import { journalIdentityProblem, specBindingProblem } from "./hook-identity.ts"
import { resolveGrokJournalRoot } from "./hook-paths.ts"

/**
 * The host-scoped journal store (`baseDir` = `journal-grok/`) whose reads fall
 * back to the hold that pinned the canonical inode.
 */
export class GrokJournalStore extends JournalStore {
  private readonly grokEnv: NodeJS.ProcessEnv

  constructor(env: NodeJS.ProcessEnv) {
    super({ env, baseDir: resolveGrokJournalRoot(env) })
    this.grokEnv = env
  }

  override async read(input: {
    readonly jobID: string
    readonly directory: string
  }): Promise<PortResult<ReadonlyArray<JournalRecord>>> {
    const direct = await super.read(input)
    if (!direct.ok) return direct
    if (direct.value.length > 0) return this.checked(input.jobID, direct.value, "journal")
    // Zero records can mean absent, empty, or a nonempty unterminated body.
    // Classify the file before falling back: a torn canonical is an error.
    const state = await readCanonicalJournalState(grokJournalFilePath(this.grokEnv, input.directory, input.jobID).file)
    if (state.kind === "corrupt") return { ok: false, error: `corrupt journal ${input.jobID}: ${state.reason}` }
    if (state.kind === "valid") return this.checked(input.jobID, state.records, "journal")
    // Absent or empty: the pinned hold is the root. The held reader applies the
    // root identity proof itself, so only an authoritative body is returned.
    const held = await readHeldJobRecords(this.grokEnv, input.directory, input.jobID)
    return held ?? direct
  }

  /** Invariant (I): refuse a body that is not authoritative evidence for `jobID`. */
  private checked(
    jobID: string,
    records: ReadonlyArray<JournalRecord>,
    source: string,
  ): PortResult<ReadonlyArray<JournalRecord>> {
    const problem = journalIdentityProblem(records, jobID)
    if (problem !== undefined) return { ok: false, error: `foreign ${source} ${jobID}: ${problem}` }
    return { ok: true, value: records }
  }
}

/** The host-scoped journal store for this adapter (`baseDir` = journal-grok). */
export function createGrokJournalStore(env: NodeJS.ProcessEnv): GrokJournalStore {
  return new GrokJournalStore(env)
}

/** The on-disk journal file for one job id (used for the resume mtime touch). */
export function grokJournalFilePath(
  env: NodeJS.ProcessEnv,
  directory: string,
  jobID: string,
): { readonly root: string; readonly projectDir: string; readonly file: string } {
  const root = resolveGrokJournalRoot(env)
  const projectDir = computeProjectId(directory)
  return { root, projectDir, file: join(root, projectDir, `${jobID}.jsonl`) }
}

/** Everything a `JobSpec` needs; `continuationOf` marks a resume job. */
export interface GrokJobSpecInput {
  readonly jobID: string
  readonly role: DispatchRole
  readonly agentName: string
  readonly model: string | undefined
  readonly prompt: string
  readonly parentID: string
  readonly directory: string
  readonly createdAt: number
  readonly protocol?: DispatchProtocol
  readonly stage?: DispatchStage
  readonly continuationOf?: string
}

/** Build a schema-shaped `JobSpec` (a continuation carries `session_id`).
 *
 * `parentID` is the job's own root id: the native host exposes no dispatch
 * caller session id, and every journal read on this host keys by the native
 * `agentId`, so the field is recorded for schema completeness rather than
 * ownership checks (the store's `loadJob` ownership check is never used here).
 * `continuationOf` fills both `continued_from` and `session_id`, the resume
 * contract the review guard and sweep understand.
 */
export function buildGrokJobSpec(input: GrokJobSpecInput): JobSpec {
  return {
    v: 1,
    kind: "job-spec",
    role: input.role,
    agent_name: input.agentName,
    model_chain: [input.model ?? null],
    prompt: input.prompt,
    parent_id: input.parentID,
    directory: input.directory,
    created_at: input.createdAt,
    ...(input.protocol !== undefined ? { protocol: input.protocol } : {}),
    ...(input.stage !== undefined ? { stage: input.stage } : {}),
    ...(input.continuationOf !== undefined
      ? { continued_from: input.continuationOf, session_id: input.continuationOf }
      : {}),
  }
}

/** The result of one idempotent persist attempt. */
export type PersistResult =
  | { readonly status: "written" }
  | { readonly status: "exists" }
  | { readonly status: "error"; readonly error: string }

/** Suffix of a prepared (unpublished) journal temp: `.jsonl.tmp.<uuid>`. */
export const JOURNAL_TEMP_SUFFIX = ".jsonl.tmp."

/** A fully written, not-yet-published journal temp owned by one caller. */
export interface PreparedJobSpecPublish {
  readonly tempPath: string
  readonly directory: string
  readonly jobID: string
}

function isExistsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === "EEXIST" || code === "EPERM"
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
  let handle: import("node:fs/promises").FileHandle | undefined
  try {
    handle = await open(dir, "r")
    await handle.sync()
  } catch {
    // Directory fsync is best-effort/platform-dependent; the file is synced.
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // ignore best-effort close failure
      }
    }
  }
}

/**
 * Step 2: write the complete spec line to a unique temp and fsync it. The temp
 * lives beside the journal and is invisible to `JournalStore.read` (its name
 * is not `<job>.jsonl`).
 */
export async function prepareJobSpecPublish(input: {
  readonly env: NodeJS.ProcessEnv
  readonly jobID: string
  readonly directory: string
  readonly spec: JobSpec
}): Promise<PreparedJobSpecPublish> {
  const { file } = grokJournalFilePath(input.env, input.directory, input.jobID)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tempPath = `${file}${JOURNAL_TEMP_SUFFIX}${randomUUID()}`
  const handle = await open(tempPath, "wx", 0o600)
  try {
    const payload = Buffer.from(`${JSON.stringify(input.spec)}\n`, "utf8")
    let written = 0
    while (written < payload.length) {
      const { bytesWritten } = await handle.write(payload, written, payload.length - written, null)
      if (bytesWritten <= 0) throw new Error("journal temp write made no progress")
      written += bytesWritten
    }
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
  await handle.close()
  return { tempPath, directory: input.directory, jobID: input.jobID }
}

/**
 * Step 3: atomically publish the prepared temp at the canonical journal path.
 * `link` succeeds exactly once for a given job id; an existing file yields
 * `occupied` (never overwrites).
 */
export async function publishPreparedJobSpec(
  env: NodeJS.ProcessEnv,
  prepared: PreparedJobSpecPublish,
): Promise<"published" | "occupied"> {
  const { file } = grokJournalFilePath(env, prepared.directory, prepared.jobID)
  try {
    await link(prepared.tempPath, file)
    await syncDirectoryBestEffort(dirname(file))
    return "published"
  } catch (error) {
    if (isExistsError(error)) return "occupied"
    throw error
  }
}

/** Step 4: remove our own temp; never touches the canonical file or a foreign temp. */
export async function discardPreparedJobSpec(prepared: PreparedJobSpecPublish): Promise<void> {
  try {
    await unlink(prepared.tempPath)
  } catch {
    // Already gone.
  }
}

type SpecState =
  | { readonly kind: "present"; readonly spec: JobSpec }
  | { readonly kind: "absent" }
  | { readonly kind: "error"; readonly error: string }

async function readSpecState(
  store: JournalStore,
  input: { readonly jobID: string; readonly directory: string },
): Promise<SpecState> {
  const read = await store.read({ jobID: input.jobID, directory: input.directory })
  if (!read.ok) return { kind: "error", error: read.error }
  const identity = journalIdentityProblem(read.value, input.jobID)
  if (identity !== undefined) return { kind: "error", error: `foreign journal ${input.jobID}: ${identity}` }
  const spec = read.value.find((record): record is JobSpec => record.kind === "job-spec")
  return spec === undefined ? { kind: "absent" } : { kind: "present", spec }
}

/** `exists` only when the spec on disk IS the intended job; anything else is an explicit error. */
function boundExisting(jobID: string, existing: JobSpec, intended: JobSpec): PersistResult {
  const problem = specBindingProblem(existing, intended)
  if (problem === undefined) return { status: "exists" }
  return { status: "error", error: `journal ${jobID} already records a different job: ${problem}` }
}

/**
 * Append a `JobSpec` only when the journal has no spec yet, atomically across
 * the hook-process boundary. See the module header for the protocol and
 * invariants. A canonical file that exists without a JobSpec (a torn or
 * foreign write) is an explicit `error`, never a blind append: publishing a
 * second spec over unknown bytes is exactly what the review guard rejects.
 * The intended spec must be authoritative for `jobID`, and an existing spec
 * satisfies the call only when it is bound to the same intended job.
 */
export async function persistJobSpec(
  store: JournalStore,
  input: { readonly env: NodeJS.ProcessEnv; readonly jobID: string; readonly directory: string; readonly spec: JobSpec },
): Promise<PersistResult> {
  const intendedProblem = journalIdentityProblem([input.spec], input.jobID)
  if (intendedProblem !== undefined) {
    return {
      status: "error",
      error: `refusing to publish a JobSpec that is not authoritative for ${input.jobID}: ${intendedProblem}`,
    }
  }

  const initial = await readSpecState(store, input)
  if (initial.kind === "present") return boundExisting(input.jobID, initial.spec, input.spec)
  if (initial.kind === "error") return { status: "error", error: initial.error }

  let prepared: PreparedJobSpecPublish
  try {
    prepared = await prepareJobSpecPublish(input)
  } catch (error) {
    return { status: "error", error: `journal temp write failed for ${input.jobID}: ${error instanceof Error ? error.message : String(error)}` }
  }

  try {
    const published = await publishPreparedJobSpec(input.env, prepared)
    if (published === "published") return { status: "written" }
    const after = await readSpecState(store, input)
    if (after.kind === "present") return boundExisting(input.jobID, after.spec, input.spec)
    if (after.kind === "error") return { status: "error", error: after.error }
    return {
      status: "error",
      error:
        `journal ${grokJournalFilePath(input.env, input.directory, input.jobID).file} exists without a JobSpec ` +
        "(torn or foreign write); refusing to append a second spec",
    }
  } catch (error) {
    return { status: "error", error: `journal publish failed for ${input.jobID}: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    await discardPreparedJobSpec(prepared)
  }
}

/** Read the single job spec of one journal (undefined when absent). A
 * hold-aware store (`createGrokJournalStore`) falls back to the pinned hold
 * when the canonical name was swept. */
export async function readJobSpec(
  store: JournalStore,
  input: { readonly jobID: string; readonly directory: string },
): Promise<{ readonly spec?: JobSpec; readonly error?: string }> {
  const read = await store.read({ jobID: input.jobID, directory: input.directory })
  if (!read.ok) return { error: read.error }
  // Identity is proven here as well, so a store that does not apply it (any
  // plain `JournalStore`) can never expose another job's spec as this job's.
  const identity = journalIdentityProblem(read.value, input.jobID)
  if (identity !== undefined) return { error: `foreign journal ${input.jobID}: ${identity}` }
  const spec = read.value.find((record): record is JobSpec => record.kind === "job-spec")
  return spec === undefined ? {} : { spec }
}

/** Best-effort mtime refresh on the root journal of a resumed dispatch. */
export async function touchJobRoot(
  env: NodeJS.ProcessEnv,
  input: { readonly directory: string; readonly jobID: string; readonly now: number },
): Promise<void> {
  const { file } = grokJournalFilePath(env, input.directory, input.jobID)
  try {
    await utimes(file, new Date(input.now), new Date(input.now))
  } catch {
    // The root journal may not exist yet (postToolUse before subagentStop);
    // the later publish path recreates it with a fresh mtime.
  }
}
