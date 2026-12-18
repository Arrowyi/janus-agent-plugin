/**
 * Pure Node/Bun Non-Git snapshot, manifest, diff, and restore engine.
 *
 * Uses ONLY `node:fs`, `node:crypto`, and `node:path` — zero shell-outs to
 * `tar`, `shasum`, or `diff` — so behavior is deterministic across macOS,
 * Linux, and Windows on any polyglot repository without Git.
 */
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"

import { globToRegExp, isPathEscape, normalizeRelPath } from "./redlines.ts"

/** Excluded even when `--no-default-excludes` is set (unless explicitly `--include`d). */
export const NON_GIT_ALWAYS_EXCLUDES: readonly string[] = [
  ".git",
  ".baseline-*",
] as const

/**
 * Conservative default build/dependency excludes.
 * NEVER default-excludes check-in-capable directories (`bin/`, `vendor/`, `out/`, `build/`).
 */
export const NON_GIT_DEFAULT_BUILD_EXCLUDES: readonly string[] = [
  "node_modules",
  "dist",
  ".next",
  ".turbo",
  "target",
  "cmake-build-*",
  ".gradle",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  ".zig-cache",
  "zig-out",
  "obj",
] as const

export const NON_GIT_DEFAULT_EXCLUDES: readonly string[] = [
  ...NON_GIT_ALWAYS_EXCLUDES,
  ...NON_GIT_DEFAULT_BUILD_EXCLUDES,
] as const

export interface NonGitFilterOptions {
  readonly exclude?: readonly string[]
  readonly include?: readonly string[]
  readonly noDefaultExcludes?: boolean
}

export interface CompiledNonGitFilter {
  readonly effectiveExclusions: readonly string[]
  readonly includePatterns: readonly string[]
  shouldDescendDir(dirRel: string): boolean
  shouldIncludeFile(fileRel: string): boolean
}

function matchesFilterPattern(relPath: string, pattern: string): boolean {
  const normPath = normalizeRelPath(relPath)
  const normPat = normalizeRelPath(pattern)
  if (normPat.length === 0) return false

  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3)
    const dirRe = globToRegExp(prefix)
    const subRe = globToRegExp(`${prefix}/**`)
    if (dirRe.test(normPath) || subRe.test(normPath)) return true
    if (!prefix.includes("/")) {
      return globToRegExp(`**/${prefix}`).test(normPath) || globToRegExp(`**/${prefix}/**`).test(normPath)
    }
    return false
  }

  const fullRe = globToRegExp(normPat)
  if (fullRe.test(normPath)) return true

  // A bare directory/file pattern without `/` matches any path segment or prefix
  // (e.g. `dist` excludes `dist/bundle.js` and `packages/a/dist/index.js`,
  // `cmake-build-*` excludes `cmake-build-debug/app`).
  if (!normPat.includes("/")) {
    const segments = normPath.split("/")
    for (const seg of segments) {
      if (fullRe.test(seg)) return true
    }
    return false
  }

  // Multi-segment pattern without trailing `/**` also matches descendants if it names a dir.
  if (globToRegExp(`${normPat}/**`).test(normPath)) return true
  return false
}

/**
 * Determine whether an `--include` pattern could possibly match `dirRel` or
 * any descendant inside `dirRel`, so we descend into an otherwise-excluded dir.
 */
function includeCouldMatchUnderDir(dirRel: string, includePattern: string): boolean {
  const normDir = normalizeRelPath(dirRel)
  const normPat = normalizeRelPath(includePattern)
  if (normPat.length === 0) return false
  if (matchesFilterPattern(normDir, normPat)) return true
  if (normPat.startsWith("**/") || !normPat.includes("/")) return true

  const dirParts = normDir.split("/")
  const patParts = normPat.split("/")
  for (let i = 0; i < dirParts.length; i += 1) {
    const patPart = patParts[i]
    if (patPart === undefined) return false
    if (patPart === "**") return true
    const dirPart = dirParts[i] ?? ""
    if (!globToRegExp(patPart).test(dirPart)) return false
  }
  return true
}

export function compileNonGitFilter(options: NonGitFilterOptions = {}): CompiledNonGitFilter {
  const baseExcludes = options.noDefaultExcludes
    ? [...NON_GIT_ALWAYS_EXCLUDES]
    : [...NON_GIT_DEFAULT_EXCLUDES]
  const extraExcludes = (options.exclude ?? [])
    .map(normalizeRelPath)
    .filter((p) => p.length > 0)
  const includePatterns = (options.include ?? [])
    .map(normalizeRelPath)
    .filter((p) => p.length > 0)

  const excludeSet = new Set<string>([...baseExcludes, ...extraExcludes])
  const includeSet = new Set<string>(includePatterns)
  const activeExcludes = [...excludeSet]
  const effectiveExclusions = activeExcludes.filter((pat) => !includeSet.has(pat))

  return {
    effectiveExclusions,
    includePatterns,
    shouldDescendDir(dirRel: string): boolean {
      const normDir = normalizeRelPath(dirRel)
      const isExcluded = activeExcludes.some((pat) => matchesFilterPattern(normDir, pat))
      if (!isExcluded) return true
      return includePatterns.some((pat) => includeCouldMatchUnderDir(normDir, pat))
    },
    shouldIncludeFile(fileRel: string): boolean {
      const normFile = normalizeRelPath(fileRel)
      if (includePatterns.some((pat) => matchesFilterPattern(normFile, pat))) return true
      if (activeExcludes.some((pat) => matchesFilterPattern(normFile, pat))) return false
      return true
    },
  }
}

/* ------------------------------------------------------------------------- *
 * Workspace walk & SHA-256 manifest
 * ------------------------------------------------------------------------- */

export interface ScannedEntry {
  readonly relPath: string
  readonly type: "file" | "symlink"
  readonly mode: number
  readonly mtime: number
  readonly data: Buffer
  readonly linkTarget?: string
  readonly sha256: string
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

export function scanNonGitWorkspace(
  workspace: string,
  options: NonGitFilterOptions = {},
): { readonly entries: ScannedEntry[]; readonly filter: CompiledNonGitFilter } {
  const root = resolve(workspace)
  const filter = compileNonGitFilter(options)
  const entries: ScannedEntry[] = []

  const walk = (absDir: string, relPrefix: string): void => {
    const dirents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const dirent of dirents) {
      const relPath = relPrefix.length === 0 ? dirent.name : `${relPrefix}/${dirent.name}`
      const absPath = join(absDir, dirent.name)
      const stat = lstatSync(absPath)

      if (stat.isDirectory()) {
        if (filter.shouldDescendDir(relPath)) walk(absPath, relPath)
        continue
      }

      if (!filter.shouldIncludeFile(relPath)) continue

      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(absPath)
        entries.push({
          relPath,
          type: "symlink",
          mode: stat.mode & 0o7777,
          mtime: Math.floor(stat.mtimeMs / 1000),
          data: Buffer.alloc(0),
          linkTarget,
          sha256: sha256Hex(`symlink:${linkTarget}`),
        })
      } else if (stat.isFile()) {
        const data = readFileSync(absPath)
        entries.push({
          relPath,
          type: "file",
          mode: stat.mode & 0o7777,
          mtime: Math.floor(stat.mtimeMs / 1000),
          data,
          sha256: sha256Hex(data),
        })
      }
    }
  }

  walk(root, "")
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  return { entries, filter }
}

export function buildManifestText(entries: readonly Pick<ScannedEntry, "relPath" | "sha256">[]): string {
  const sorted = [...entries].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  )
  if (sorted.length === 0) return ""
  return sorted.map((entry) => `${entry.sha256}  ${entry.relPath}`).join("\n") + "\n"
}

export function computeTreeFingerprint(manifestText: string): string {
  return `sha256:${sha256Hex(manifestText)}`
}

export function parseManifest(manifestText: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of manifestText.split("\n")) {
    const line = rawLine.replace(/\r$/, "")
    if (line.trim().length === 0) continue
    const match = line.match(/^([0-9a-f]{64})  (.+)$/)
    if (match === null || match[1] === undefined || match[2] === undefined) {
      throw new Error(`Invalid manifest line: ${line}`)
    }
    map.set(normalizeRelPath(match[2]), match[1])
  }
  return map
}

export interface ManifestDelta {
  readonly changed: string[]
  readonly added: string[]
  readonly deleted: string[]
}

export function diffManifests(
  pre: ReadonlyMap<string, string>,
  post: ReadonlyMap<string, string>,
): ManifestDelta {
  const changed: string[] = []
  const deleted: string[] = []
  const added: string[] = []

  for (const [path, preHash] of pre) {
    const postHash = post.get(path)
    if (postHash === undefined) deleted.push(path)
    else if (postHash !== preHash) changed.push(path)
  }
  for (const path of post.keys()) {
    if (!pre.has(path)) added.push(path)
  }

  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  return {
    changed: changed.sort(cmp),
    added: added.sort(cmp),
    deleted: deleted.sort(cmp),
  }
}

/* ------------------------------------------------------------------------- *
 * Pure-TS POSIX ustar + PAX .tar writer & reader
 * ------------------------------------------------------------------------- */

export interface TarEntry {
  readonly path: string
  readonly type: "file" | "symlink" | "dir"
  readonly mode: number
  readonly mtime: number
  readonly data: Buffer
  readonly linkTarget?: string
}

const TAR_BLOCK = 512

function formatOctal(value: number, width: number): string {
  const clamped = Math.max(0, Math.floor(value))
  const octal = clamped.toString(8)
  const digits = width - 1
  if (octal.length > digits) {
    return "7".repeat(digits) + "\0"
  }
  return octal.padStart(digits, "0") + "\0"
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, "utf8")
  let len = bodyBytes + 1
  while (true) {
    const candidate = Buffer.byteLength(String(len), "utf8") + bodyBytes
    if (candidate === len) break
    len = candidate
  }
  return Buffer.from(`${len}${body}`, "utf8")
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function createUstarHeader(params: {
  name: string
  mode: number
  size: number
  mtime: number
  typeflag: string
  linkname?: string
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK, 0)
  header.write(params.name.slice(0, 100), 0, 100, "utf8")
  header.write(formatOctal(params.mode & 0o7777, 8), 100, 8, "ascii")
  header.write(formatOctal(0, 8), 108, 8, "ascii") // uid
  header.write(formatOctal(0, 8), 116, 8, "ascii") // gid
  header.write(formatOctal(params.size, 12), 124, 12, "ascii")
  header.write(formatOctal(params.mtime, 12), 136, 12, "ascii")
  // Checksum placeholder: 8 spaces.
  header.fill(0x20, 148, 156)
  header.write(params.typeflag, 156, 1, "ascii")
  if (params.linkname !== undefined) {
    header.write(params.linkname.slice(0, 100), 157, 100, "utf8")
  }
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")

  let checksum = 0
  for (let i = 0; i < TAR_BLOCK; i += 1) checksum += header[i] ?? 0
  const chkStr = checksum.toString(8).padStart(6, "0") + "\0 "
  header.write(chkStr, 148, 8, "ascii")
  return header
}

function padToTarBlock(data: Buffer): Buffer {
  const remainder = data.length % TAR_BLOCK
  if (remainder === 0) return data
  return Buffer.concat([data, Buffer.alloc(TAR_BLOCK - remainder, 0)])
}

export function encodeTar(entries: readonly TarEntry[]): Buffer {
  const chunks: Buffer[] = []

  for (const entry of entries) {
    const normPath = normalizeRelPath(entry.path)
    const paxRecords: Buffer[] = []
    if (Buffer.byteLength(normPath, "utf8") > 100 || !isPureAscii(normPath)) {
      paxRecords.push(buildPaxRecord("path", normPath))
    }
    if (
      entry.linkTarget !== undefined &&
      (Buffer.byteLength(entry.linkTarget, "utf8") > 100 || !isPureAscii(entry.linkTarget))
    ) {
      paxRecords.push(buildPaxRecord("linkpath", entry.linkTarget))
    }
    if (entry.data.length > 0o77777777777) {
      paxRecords.push(buildPaxRecord("size", String(entry.data.length)))
    }

    if (paxRecords.length > 0) {
      const paxData = Buffer.concat(paxRecords)
      const paxName = `PaxHeader/${normPath.replace(/[^\x20-\x7e]/g, "_").slice(-80)}`
      chunks.push(
        createUstarHeader({
          name: paxName,
          mode: 0o644,
          size: paxData.length,
          mtime: entry.mtime,
          typeflag: "x",
        }),
      )
      chunks.push(padToTarBlock(paxData))
    }

    const fallbackName = normPath.replace(/[^\x20-\x7e]/g, "_").slice(0, 100)
    const fallbackLink =
      entry.linkTarget === undefined
        ? undefined
        : entry.linkTarget.replace(/[^\x20-\x7e]/g, "_").slice(0, 100)
    const typeflag = entry.type === "symlink" ? "2" : entry.type === "dir" ? "5" : "0"
    const payload = entry.type === "file" ? entry.data : Buffer.alloc(0)

    chunks.push(
      createUstarHeader({
        name: fallbackName,
        mode: entry.mode,
        size: payload.length,
        mtime: entry.mtime,
        typeflag,
        ...(fallbackLink !== undefined ? { linkname: fallbackLink } : {}),
      }),
    )
    if (payload.length > 0) chunks.push(padToTarBlock(payload))
  }

  // Two zero blocks mark end-of-archive.
  chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0))
  return Buffer.concat(chunks)
}

function readNullTerminated(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8")
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = readNullTerminated(buf, start, length).trim()
  if (raw.length === 0) return 0
  return Number.parseInt(raw, 8) || 0
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < TAR_BLOCK; i += 1) {
    if ((buf[offset + i] ?? 0) !== 0) return false
  }
  return true
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const map = new Map<string, string>()
  let bytePos = 0
  while (bytePos < data.length) {
    const spaceIdx = data.indexOf(0x20, bytePos)
    if (spaceIdx === -1) break
    const byteLen = Number.parseInt(data.subarray(bytePos, spaceIdx).toString("ascii"), 10)
    if (!Number.isFinite(byteLen) || byteLen <= 0 || bytePos + byteLen > data.length) break
    const record = data.subarray(spaceIdx + 1, bytePos + byteLen).toString("utf8")
    bytePos += byteLen
    const eq = record.indexOf("=")
    if (eq !== -1) {
      const key = record.slice(0, eq)
      const val = record.slice(eq + 1).replace(/\n$/, "")
      map.set(key, val)
    }
  }
  return map
}

export function decodeTar(archive: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  let offset = 0
  let pendingPax: Map<string, string> | null = null

  while (offset + TAR_BLOCK <= archive.length) {
    if (isZeroBlock(archive, offset)) {
      offset += TAR_BLOCK
      if (offset + TAR_BLOCK <= archive.length && isZeroBlock(archive, offset)) break
      continue
    }

    const header = archive.subarray(offset, offset + TAR_BLOCK)
    offset += TAR_BLOCK

    const rawName = readNullTerminated(header, 0, 100)
    const prefix = readNullTerminated(header, 345, 155)
    const mode = parseOctal(header, 100, 8)
    let size = parseOctal(header, 124, 12)
    const mtime = parseOctal(header, 136, 12)
    const typeByte = header[156] ?? 0
    const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte)
    const rawLink = readNullTerminated(header, 157, 100)

    if (pendingPax !== null && pendingPax.has("size")) {
      const paxSize = Number.parseInt(pendingPax.get("size") ?? "", 10)
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize
    }

    const payload = Buffer.from(archive.subarray(offset, offset + size))
    const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    offset += paddedSize

    if (typeflag === "x") {
      pendingPax = parsePaxRecords(payload)
      continue
    }
    if (typeflag === "g") {
      // Global PAX headers are ignored for per-entry resolution.
      continue
    }

    const fullPath =
      pendingPax?.get("path") ?? (prefix.length > 0 ? `${prefix}/${rawName}` : rawName)
    const linkTarget = pendingPax?.get("linkpath") ?? (rawLink.length > 0 ? rawLink : undefined)
    pendingPax = null

    const normalized = normalizeRelPath(fullPath)
    if (normalized.length === 0 || normalized === "." || isPathEscape(normalized)) {
      throw new Error(`Unsafe tar entry path: ${JSON.stringify(fullPath)}`)
    }

    const type: TarEntry["type"] =
      typeflag === "2" ? "symlink" : typeflag === "5" ? "dir" : "file"
    entries.push({
      path: normalized,
      type,
      mode,
      mtime,
      data: payload,
      ...(linkTarget !== undefined ? { linkTarget } : {}),
    })
  }

  return entries
}

export function writeNonGitSnapshot(
  workspace: string,
  tarPath: string,
  manifestPath: string,
  options: NonGitFilterOptions = {},
): {
  readonly tree: string
  readonly manifestText: string
  readonly fileCount: number
  readonly exclusions: readonly string[]
} {
  const { entries, filter } = scanNonGitWorkspace(workspace, options)
  const tarEntries: TarEntry[] = entries.map((entry) => ({
    path: entry.relPath,
    type: entry.type,
    mode: entry.mode,
    mtime: entry.mtime,
    data: entry.data,
    ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}),
  }))
  const archive = encodeTar(tarEntries)
  mkdirSync(dirname(tarPath), { recursive: true, mode: 0o700 })
  writeFileSync(tarPath, archive)

  const manifestText = buildManifestText(entries)
  writeFileSync(manifestPath, manifestText, "utf8")
  const tree = computeTreeFingerprint(manifestText)

  return {
    tree,
    manifestText,
    fileCount: entries.length,
    exclusions: filter.effectiveExclusions,
  }
}

export function restoreNonGitViolations(params: {
  readonly workspace: string
  readonly preTarPath: string
  readonly violationPaths: readonly string[]
}): { readonly restoredFiles: string[]; readonly removedFiles: string[] } {
  const root = resolve(params.workspace)
  const preEntries = new Map<string, TarEntry>()
  for (const entry of decodeTar(readFileSync(params.preTarPath))) {
    preEntries.set(entry.path, entry)
  }

  const restoredFiles: string[] = []
  const removedFiles: string[] = []

  for (const rawPath of params.violationPaths) {
    const relPath = normalizeRelPath(rawPath)
    if (isPathEscape(relPath)) continue
    const absPath = join(root, relPath)
    const preEntry = preEntries.get(relPath)

    if (preEntry === undefined) {
      rmSync(absPath, { recursive: true, force: true })
      removedFiles.push(relPath)
      continue
    }

    mkdirSync(dirname(absPath), { recursive: true })
    rmSync(absPath, { recursive: true, force: true })
    if (preEntry.type === "symlink" && preEntry.linkTarget !== undefined) {
      symlinkSync(preEntry.linkTarget, absPath)
    } else if (preEntry.type === "file") {
      writeFileSync(absPath, preEntry.data)
      if (preEntry.mode > 0) chmodSync(absPath, preEntry.mode & 0o777)
    }
    restoredFiles.push(relPath)
  }

  return { restoredFiles, removedFiles }
}

export function extractFromTar(
  tarPath: string,
  relPaths: readonly string[],
  destDir: string,
): string[] {
  const entries = new Map<string, TarEntry>()
  for (const entry of decodeTar(readFileSync(tarPath))) {
    entries.set(entry.path, entry)
  }

  const extracted: string[] = []
  mkdirSync(destDir, { recursive: true, mode: 0o700 })
  for (const raw of relPaths) {
    const relPath = normalizeRelPath(raw)
    if (isPathEscape(relPath)) continue
    const entry = entries.get(relPath)
    if (entry === undefined || entry.type !== "file") continue
    const outPath = join(destDir, relPath)
    mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 })
    writeFileSync(outPath, entry.data)
    if (entry.mode > 0) chmodSync(outPath, entry.mode & 0o777)
    extracted.push(relPath)
  }
  return extracted
}

/* ------------------------------------------------------------------------- *
 * Pure-TS Unified Diff & Stat Generator
 * ------------------------------------------------------------------------- */

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8000)
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

interface DiffOp {
  readonly kind: "equal" | "delete" | "insert"
  readonly line: string
}

function splitLinesPreservingEof(text: string): { readonly lines: string[]; readonly trailingNewline: boolean } {
  if (text.length === 0) return { lines: [], trailingNewline: true }
  const trailingNewline = text.endsWith("\n")
  const raw = trailingNewline ? text.slice(0, -1) : text
  const lines = raw.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
  return { lines, trailingNewline }
}

/**
 * Myers O((N+M)D) line diff with bounded fallback for giant files so diffing
 * never stalls or exhausts memory.
 */
function computeLineDiff(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix)
  const midNew = newLines.slice(prefix, newLines.length - suffix)

  const prefixOps: DiffOp[] = oldLines.slice(0, prefix).map((line) => ({ kind: "equal", line }))
  const suffixOps: DiffOp[] =
    suffix > 0 ? oldLines.slice(oldLines.length - suffix).map((line) => ({ kind: "equal", line })) : []

  if (midOld.length === 0 && midNew.length === 0) return [...prefixOps, ...suffixOps]
  if (midOld.length === 0) {
    return [
      ...prefixOps,
      ...midNew.map((line): DiffOp => ({ kind: "insert", line })),
      ...suffixOps,
    ]
  }
  if (midNew.length === 0) {
    return [
      ...prefixOps,
      ...midOld.map((line): DiffOp => ({ kind: "delete", line })),
      ...suffixOps,
    ]
  }

  const n = midOld.length
  const m = midNew.length
  const maxD = Math.min(n + m, 4000)

  // Fall back to whole-block replacement when edit distance exceeds safety cap.
  if (n + m > 20000) {
    return [
      ...prefixOps,
      ...midOld.map((line): DiffOp => ({ kind: "delete", line })),
      ...midNew.map((line): DiffOp => ({ kind: "insert", line })),
      ...suffixOps,
    ]
  }

  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(Int32Array.from(v))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0
      } else {
        x = (v[offset + k - 1] ?? 0) + 1
      }
      let y = x - k
      while (x < n && y < m && midOld[x] === midNew[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD !== -1) break
  }

  if (foundD === -1) {
    return [
      ...prefixOps,
      ...midOld.map((line): DiffOp => ({ kind: "delete", line })),
      ...midNew.map((line): DiffOp => ({ kind: "insert", line })),
      ...suffixOps,
    ]
  }

  const midOps: DiffOp[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d]
    if (prevV === undefined) break
    const k = x - y
    const prevK =
      k === -d || (k !== d && (prevV[offset + k - 1] ?? 0) < (prevV[offset + k + 1] ?? 0))
        ? k + 1
        : k - 1
    const prevX = prevV[offset + prevK] ?? 0
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x -= 1
      y -= 1
      midOps.push({ kind: "equal", line: midOld[x] ?? "" })
    }
    if (x === prevX) {
      y -= 1
      midOps.push({ kind: "insert", line: midNew[y] ?? "" })
    } else {
      x -= 1
      midOps.push({ kind: "delete", line: midOld[x] ?? "" })
    }
  }
  while (x > 0 && y > 0) {
    x -= 1
    y -= 1
    midOps.push({ kind: "equal", line: midOld[x] ?? "" })
  }
  midOps.reverse()

  return [...prefixOps, ...midOps, ...suffixOps]
}

function buildUnifiedHunks(
  ops: readonly DiffOp[],
  oldTrailingNewline: boolean,
  newTrailingNewline: boolean,
  contextLines = 3,
): { readonly hunkLines: string[]; readonly insertions: number; readonly deletions: number } {
  const indexed: Array<{ op: DiffOp; oldNo: number; newNo: number }> = []
  let oldNo = 1
  let newNo = 1
  let insertions = 0
  let deletions = 0

  for (const op of ops) {
    indexed.push({ op, oldNo, newNo })
    if (op.kind === "equal") {
      oldNo += 1
      newNo += 1
    } else if (op.kind === "delete") {
      oldNo += 1
      deletions += 1
    } else {
      newNo += 1
      insertions += 1
    }
  }

  const changeIndices: number[] = []
  for (let i = 0; i < indexed.length; i += 1) {
    if (indexed[i]?.op.kind !== "equal") changeIndices.push(i)
  }
  if (changeIndices.length === 0) return { hunkLines: [], insertions: 0, deletions: 0 }

  // Group nearby changes into unified hunks.
  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(indexed.length - 1, idx + contextLines)
    const last = ranges[ranges.length - 1]
    if (last !== undefined && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  const hunkLines: string[] = []
  const lastOldIdx = indexed.reduce((acc, item, idx) => (item.op.kind !== "insert" ? idx : acc), -1)
  const lastNewIdx = indexed.reduce((acc, item, idx) => (item.op.kind !== "delete" ? idx : acc), -1)

  for (const range of ranges) {
    const slice = indexed.slice(range.start, range.end + 1)
    let oldCount = 0
    let newCount = 0
    for (const item of slice) {
      if (item.op.kind !== "insert") oldCount += 1
      if (item.op.kind !== "delete") newCount += 1
    }
    const first = slice[0]
    const oldStart = oldCount === 0 ? Math.max(0, (first?.oldNo ?? 1) - 1) : (first?.oldNo ?? 1)
    const newStart = newCount === 0 ? Math.max(0, (first?.newNo ?? 1) - 1) : (first?.newNo ?? 1)

    hunkLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let j = 0; j < slice.length; j += 1) {
      const globalIdx = range.start + j
      const item = slice[j]
      if (item === undefined) continue
      const prefix = item.op.kind === "equal" ? " " : item.op.kind === "delete" ? "-" : "+"
      hunkLines.push(`${prefix}${item.op.line}`)
      if (item.op.kind === "delete" && globalIdx === lastOldIdx && !oldTrailingNewline) {
        hunkLines.push("\\ No newline at end of file")
      } else if (item.op.kind === "insert" && globalIdx === lastNewIdx && !newTrailingNewline) {
        hunkLines.push("\\ No newline at end of file")
      } else if (
        item.op.kind === "equal" &&
        ((globalIdx === lastOldIdx && !oldTrailingNewline) ||
          (globalIdx === lastNewIdx && !newTrailingNewline))
      ) {
        hunkLines.push("\\ No newline at end of file")
      }
    }
  }

  return { hunkLines, insertions, deletions }
}

export interface NonGitPatchBodyResult {
  readonly stat: string
  readonly diff: string
  readonly touchedFiles: string[]
  readonly postEntries: Map<string, TarEntry>
  readonly effectiveExclusions: readonly string[]
}

export function buildNonGitPatchFromTars(
  preTarPath: string,
  postTarPath: string,
  filterOptions: NonGitFilterOptions = {},
): NonGitPatchBodyResult {
  const filter = compileNonGitFilter(filterOptions)
  const preEntries = new Map<string, TarEntry>()
  for (const entry of decodeTar(readFileSync(preTarPath))) {
    if (filter.shouldIncludeFile(entry.path)) preEntries.set(entry.path, entry)
  }
  const postEntries = new Map<string, TarEntry>()
  for (const entry of decodeTar(readFileSync(postTarPath))) {
    if (filter.shouldIncludeFile(entry.path)) postEntries.set(entry.path, entry)
  }

  const allPaths = [...new Set([...preEntries.keys(), ...postEntries.keys()])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )

  const diffBlocks: string[] = []
  const statLines: string[] = []
  const touchedFiles: string[] = []
  let totalInsertions = 0
  let totalDeletions = 0

  for (const relPath of allPaths) {
    const pre = preEntries.get(relPath)
    const post = postEntries.get(relPath)

    if (
      pre !== undefined &&
      post !== undefined &&
      pre.type === post.type &&
      pre.data.equals(post.data) &&
      pre.linkTarget === post.linkTarget
    ) {
      continue
    }

    touchedFiles.push(relPath)
    const preBuf =
      pre === undefined
        ? Buffer.alloc(0)
        : pre.type === "symlink"
          ? Buffer.from(`${pre.linkTarget ?? ""}\n`, "utf8")
          : pre.data
    const postBuf =
      post === undefined
        ? Buffer.alloc(0)
        : post.type === "symlink"
          ? Buffer.from(`${post.linkTarget ?? ""}\n`, "utf8")
          : post.data

    const binary =
      (pre !== undefined && pre.type === "file" && isBinaryBuffer(preBuf)) ||
      (post !== undefined && post.type === "file" && isBinaryBuffer(postBuf))

    if (binary) {
      diffBlocks.push(
        [
          `diff --git a/${relPath} b/${relPath}`,
          `Binary files ${pre === undefined ? "/dev/null" : `a/${relPath}`} and ${post === undefined ? "/dev/null" : `b/${relPath}`} differ`,
        ].join("\n"),
      )
      statLines.push(` ${relPath} | Bin ${preBuf.length} -> ${postBuf.length} bytes`)
      continue
    }

    const oldSplit = pre === undefined ? { lines: [], trailingNewline: true } : splitLinesPreservingEof(preBuf.toString("utf8"))
    const newSplit = post === undefined ? { lines: [], trailingNewline: true } : splitLinesPreservingEof(postBuf.toString("utf8"))
    const ops = computeLineDiff(oldSplit.lines, newSplit.lines)
    const { hunkLines, insertions, deletions } = buildUnifiedHunks(
      ops,
      oldSplit.trailingNewline,
      newSplit.trailingNewline,
    )

    totalInsertions += insertions
    totalDeletions += deletions

    const headerLines = [`diff --git a/${relPath} b/${relPath}`]
    if (pre === undefined) {
      headerLines.push("new file mode 100644")
      headerLines.push("--- /dev/null")
      headerLines.push(`+++ b/${relPath}`)
    } else if (post === undefined) {
      headerLines.push("deleted file mode 100644")
      headerLines.push(`--- a/${relPath}`)
      headerLines.push("+++ /dev/null")
    } else {
      headerLines.push(`--- a/${relPath}`)
      headerLines.push(`+++ b/${relPath}`)
    }

    diffBlocks.push([...headerLines, ...hunkLines].join("\n"))
    const total = insertions + deletions
    const plusBar = "+".repeat(Math.min(insertions, 30))
    const minusBar = "-".repeat(Math.min(deletions, 30))
    statLines.push(` ${relPath} | ${total} ${plusBar}${minusBar}`.trimEnd())
  }

  if (touchedFiles.length > 0) {
    statLines.push(
      ` ${touchedFiles.length} file${touchedFiles.length === 1 ? "" : "s"} changed, ${totalInsertions} insertion${totalInsertions === 1 ? "" : "s"}(+), ${totalDeletions} deletion${totalDeletions === 1 ? "" : "s"}(-)`,
    )
  }

  return {
    stat: statLines.join("\n"),
    diff: diffBlocks.join("\n"),
    touchedFiles,
    postEntries,
    effectiveExclusions: filter.effectiveExclusions,
  }
}
