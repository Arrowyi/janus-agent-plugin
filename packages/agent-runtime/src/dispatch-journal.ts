import { chmod, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { join, normalize } from "node:path"

import {
  parseJournalRecord,
  type AttemptReceipt,
  type AttemptReservation,
  type CancelIntent,
  type HostSessionPort,
  type JobSpec,
  type JournalRecord,
  type JournalStorePort,
  type PortResult,
} from "./dispatch-contract.ts"
import { bindJob, normalizeWorkspacePath, validateJournalRecordSemantics } from "./dispatch-journal-binding.ts"
import { computeProjectId, resolveJournalStateDir } from "./role-specs.ts"

/**
 * Append-only JSONL journal store for dispatch job records, rooted at
 * `$XDG_STATE_HOME/janus-agent/journal/<projectId>/<jobID>.jsonl` (falling back
 * to the home state dir). Single-writer: the owning caller session holds the
 * per-job keyed mutex and every append is guarded by a torn-tail repair.
 */
export interface JournalStoreOptions {
  readonly env?: NodeJS.ProcessEnv
  /**
   * Explicit journal root, overriding the env-derived
   * `$XDG_STATE_HOME/janus-agent/journal`. A host scopes its own journal
   * (e.g. a native adapter's `journal-grok/`) by passing this, so its retention
   * sweep can never reach another host's journal directory.
   */
  readonly baseDir?: string
}

export interface LoadJobInput {
  readonly jobID: string
  readonly directory: string
  readonly expectedParentID: string
  /**
   * Host session port used to derive the root/child snapshot and run the full
   * `bindJob` binding. Optional for pure store reads (record-semantics only).
   */
  readonly sessionPort?: HostSessionPort
}

export interface LoadedJournal {
  readonly jobID: string
  readonly spec: JobSpec
  readonly reservations: AttemptReservation[]
  readonly receipts: AttemptReceipt[]
  readonly cancelIntents: CancelIntent[]
  readonly records: JournalRecord[]
}

export interface RetentionSweepInput {
  readonly hostSessionPort: HostSessionPort
  readonly now?: number
  readonly maxAgeMs?: number
}

export interface RetentionSweepResult {
  readonly deleted: ReadonlyArray<string>
}

/**
 * The slice of a file handle the append path needs. Real `FileHandle`s satisfy
 * it structurally; tests inject a fake to simulate partial writes and tracing.
 */
export interface JournalFileHandle {
  stat(): Promise<{ size: number }>
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  truncate(length: number): Promise<void>
  write(buffer: Buffer, offset: number, length: number, position: number | null): Promise<{ bytesWritten: number }>
  sync(): Promise<void>
  close(): Promise<void>
}

const NEWLINE = 0x0a
const FILE_SUFFIX = ".jsonl"
const DIR_MODE = 0o700
const FILE_MODE = 0o600
const RETENTION_AGE_MS = 30 * 86_400_000

/**
 * Private in-process keyed mutex. A single module-level instance serializes
 * every store against the same job id; consolidation with the shared dispatch
 * mutex happens in the port migration.
 */
class JobMutex {
  private readonly held = new Set<string>()
  private readonly waiters = new Map<string, Array<() => void>>()

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    await this.acquire(key)
    try {
      return await fn()
    } finally {
      this.release(key)
    }
  }

  private acquire(key: string): Promise<void> {
    if (!this.held.has(key)) {
      this.held.add(key)
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const queue = this.waiters.get(key) ?? []
      this.waiters.set(key, queue)
      queue.push(resolve)
    })
  }

  private release(key: string): void {
    const queue = this.waiters.get(key)
    const next = queue?.shift()
    if (next !== undefined) {
      next()
    } else {
      this.waiters.delete(key)
      this.held.delete(key)
    }
  }
}

const journalLocks = new JobMutex()

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT"
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

async function chmodBestEffort(target: string, mode: number): Promise<void> {
  try {
    await chmod(target, mode)
  } catch {
    // The requested mode is best-effort under the process umask/platform.
  }
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(dir, "r")
    await handle.sync()
  } catch {
    // Directory fsync is best-effort and platform-dependent (unsupported on
    // some filesystems); the record append itself is always synced.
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

async function truncateToLastNewline(handle: JournalFileHandle, size: number): Promise<void> {
  const buffer = Buffer.alloc(size)
  let total = 0
  while (total < size) {
    const { bytesRead } = await handle.read(buffer, total, size - total, total)
    if (bytesRead <= 0) break
    total += bytesRead
  }
  await handle.truncate(buffer.subarray(0, total).lastIndexOf(NEWLINE) + 1)
}

/**
 * Repair a torn tail (if present), then append one JSON line in a
 * `bytesWritten` loop and fsync. Runs under the caller-job lock.
 */
export async function writeRecordToHandle(handle: JournalFileHandle, record: JournalRecord): Promise<void> {
  const { size } = await handle.stat()
  if (size > 0) {
    const lastByte = Buffer.alloc(1)
    const { bytesRead } = await handle.read(lastByte, 0, 1, size - 1)
    if (bytesRead === 1 && lastByte[0] !== NEWLINE) await truncateToLastNewline(handle, size)
  }
  const payload = Buffer.from(`${JSON.stringify(record)}\n`, "utf8")
  let written = 0
  while (written < payload.length) {
    const { bytesWritten } = await handle.write(payload, written, payload.length - written, null)
    if (bytesWritten <= 0) throw new Error("journal append made no progress")
    written += bytesWritten
  }
  await handle.sync()
}

export class JournalStore implements JournalStorePort {
  private readonly env: NodeJS.ProcessEnv
  private readonly baseDir: string | undefined

  constructor(options: JournalStoreOptions = {}) {
    this.env = options.env ?? process.env
    this.baseDir = options.baseDir
  }

  private journalRoot(): string {
    return this.baseDir ?? resolveJournalStateDir(this.env)
  }

  private projectDir(directory: string): string {
    return join(this.journalRoot(), computeProjectId(directory))
  }

  private filePath(jobID: string, directory: string): string {
    return join(this.projectDir(directory), `${jobID}${FILE_SUFFIX}`)
  }

  async append(input: { readonly jobID: string; readonly directory: string; readonly record: JournalRecord }): Promise<PortResult<void>> {
    return journalLocks.withLock(input.jobID, async () => {
      const dir = this.projectDir(input.directory)
      const file = this.filePath(input.jobID, input.directory)
      try {
        await mkdir(dir, { recursive: true, mode: DIR_MODE })
        const existed = await pathExists(file)
        const handle = await open(file, "a+", FILE_MODE)
        try {
          if (!existed) {
            await chmodBestEffort(dir, DIR_MODE)
            await chmodBestEffort(file, FILE_MODE)
            await syncDirectoryBestEffort(dir)
          }
          await writeRecordToHandle(handle, input.record)
        } finally {
          await handle.close()
        }
        return { ok: true, value: undefined }
      } catch (error) {
        return { ok: false, error: `journal append failed for ${input.jobID}: ${errorText(error)}` }
      }
    })
  }

  async read(input: { readonly jobID: string; readonly directory: string }): Promise<PortResult<ReadonlyArray<JournalRecord>>> {
    let raw: string
    try {
      raw = await readFile(this.filePath(input.jobID, input.directory), "utf8")
    } catch (error) {
      if (isNotFound(error)) return { ok: true, value: [] }
      return { ok: false, error: `journal read failed for ${input.jobID}: ${errorText(error)}` }
    }
    // Parse only complete lines; an unterminated trailing fragment is ignored.
    const end = raw.lastIndexOf("\n")
    if (end < 0) return { ok: true, value: [] }
    const records: JournalRecord[] = []
    for (const line of raw.slice(0, end).split("\n")) {
      if (line.length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return { ok: false, error: `corrupt journal line in ${input.jobID}: invalid JSON` }
      }
      const result = parseJournalRecord(parsed)
      if (!result.ok) return { ok: false, error: `corrupt journal record in ${input.jobID}: ${result.error.message}` }
      records.push(result.value)
    }
    return { ok: true, value: records }
  }

  async deleteByJobId(jobID: string): Promise<void> {
    await journalLocks.withLock(jobID, async () => {
      for (const dir of await this.listProjectDirs()) {
        try {
          await unlink(join(dir, `${jobID}${FILE_SUFFIX}`))
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      }
    })
  }

  async loadJob(input: LoadJobInput): Promise<PortResult<LoadedJournal>> {
    const readResult = await this.read({ jobID: input.jobID, directory: input.directory })
    if (!readResult.ok) return { ok: false, error: readResult.error }
    return loadJobFromRecords(readResult.value, input)
  }

  sweepRetention(input: RetentionSweepInput): Promise<RetentionSweepResult> {
    return sweepJournalRetention(this.journalRoot(), input)
  }

  private async listProjectDirs(): Promise<string[]> {
    const root = this.journalRoot()
    try {
      const entries = await readdir(root, { withFileTypes: true })
      return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
    } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }
  }
}

/**
 * Validate already-read journal records into a `LoadedJournal`. The production
 * path supplies the host `sessionPort`, so the full `bindJob` snapshot
 * validation runs (host root/workspace/title, child binding, record
 * semantics, permitted receipt sessions). A port-less read still runs the
 * record-semantics subset (foreign job ids, model-chain slots, conflicting
 * duplicates, orphan receipts, and receipts naming anything other than the
 * job root or continuation target).
 */
export async function loadJobFromRecords(
  records: ReadonlyArray<JournalRecord>,
  input: LoadJobInput,
): Promise<PortResult<LoadedJournal>> {
  const specs = records.filter((record): record is JobSpec => record.kind === "job-spec")
  if (specs.length === 0) return { ok: false, error: `job ${input.jobID} has no job spec` }
  if (specs.length > 1) return { ok: false, error: `job ${input.jobID} has multiple job specs` }
  const spec = specs[0]
  if (spec === undefined) return { ok: false, error: `job ${input.jobID} has no job spec` }
  // Single-writer basis: only the owning caller session may load the job.
  if (spec.parent_id !== input.expectedParentID) return { ok: false, error: `job ${input.jobID} ownership mismatch` }
  if (normalizeWorkspacePath(spec.directory) !== normalizeWorkspacePath(input.directory)) return { ok: false, error: `job ${input.jobID} workspace mismatch` }

  if (input.sessionPort !== undefined) {
    const root = await input.sessionPort.getSession({ sessionID: input.jobID, directory: input.directory })
    if (!root.ok) return { ok: false, error: root.error }
    if (root.status !== "found") return { ok: false, error: `job ${input.jobID} not found` }
    const children = await input.sessionPort.listChildSessions({ parentID: input.jobID, directory: input.directory })
    if (!children.ok) return { ok: false, error: children.error }
    const bound = bindJob({ root: root.session, records, children: children.value }, input)
    if (!bound.ok) return { ok: false, error: bound.error.message }
  } else {
    const permitted = new Set<string>([input.jobID])
    if (spec.session_id !== undefined) permitted.add(spec.session_id)
    const semantics = validateJournalRecordSemantics(spec, records, input, permitted)
    if (!semantics.ok) return { ok: false, error: semantics.error.message }
  }

  return {
    ok: true,
    value: {
      jobID: input.jobID,
      spec,
      reservations: records.filter((record): record is AttemptReservation => record.kind === "attempt-reservation"),
      receipts: records.filter((record): record is AttemptReceipt => record.kind === "attempt-receipt"),
      cancelIntents: records.filter((record): record is CancelIntent => record.kind === "cancel-intent"),
      records: [...records],
    },
  }
}

/**
 * Delete aged journals only when the host confirms the job session no longer
 * exists. A transport error (`ok: false`) or a found session never deletes.
 * `root` is the resolved journal root (the caller owns `baseDir` scoping) so a
 * host-scoped store sweeps only its own directory.
 */
export async function sweepJournalRetention(root: string, input: RetentionSweepInput): Promise<RetentionSweepResult> {
  const now = input.now ?? Date.now()
  const maxAgeMs = input.maxAgeMs ?? RETENTION_AGE_MS
  const deleted: string[] = []

  let projectDirs: string[]
  try {
    const entries = await readdir(root, { withFileTypes: true })
    projectDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
  } catch (error) {
    if (isNotFound(error)) return { deleted }
    throw error
  }

  for (const projectDir of projectDirs) {
    let entries
    try {
      entries = await readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(FILE_SUFFIX)) continue
      const file = join(projectDir, entry.name)
      let fileStat
      try {
        fileStat = await stat(file)
      } catch {
        continue
      }
      if (!(fileStat.mtimeMs < now - maxAgeMs)) continue
      const jobID = entry.name.slice(0, -FILE_SUFFIX.length)
      const session = await input.hostSessionPort.getSession({ sessionID: jobID })
      if (!session.ok) continue
      if (session.status !== "not-found") continue
      try {
        await unlink(file)
        deleted.push(jobID)
      } catch {
        // Leave it for the next sweep if the unlink races another writer.
      }
    }
  }

  return { deleted }
}
