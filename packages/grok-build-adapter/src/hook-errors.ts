/**
 * The best-effort hook error log.
 *
 * Design C6(1): the runner's top-level catch writes to
 * `$XDG_STATE_HOME/janus-agent/grok-hook-errors.log`, capped/rotated at
 * 256 KB. The log is never load-bearing — a failure to write it must not
 * change the fail-closed hook decision — so every operation is best-effort and
 * synchronous (it runs from the catch path right before the process returns).
 *
 * Cap strategy: before appending, an oversized file is rewritten with its own
 * tail so the result stays at or below the cap. That keeps one bounded file
 * rather than an unbounded `.1` chain.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { GROK_ERROR_LOG_CAP_BYTES } from "./hook-paths.ts"

/**
 * Append one entry, trimming to the cap when needed. Returns the bytes written
 * (or 0 when the best-effort write failed) — tests assert the bound.
 */
export function appendBoundedErrorLog(
  path: string,
  entry: string,
  cap: number = GROK_ERROR_LOG_CAP_BYTES,
): number {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const line = entry.endsWith("\n") ? entry : `${entry}\n`
    let existing = ""
    try {
      existing = readFileSync(path, "utf8")
    } catch {
      existing = ""
    }
    let next = existing + line
    if (Buffer.byteLength(next, "utf8") > cap) {
      const bytes = Buffer.from(next, "utf8")
      let tail = bytes.subarray(Math.max(0, bytes.length - cap))
      const newline = tail.indexOf(0x0a)
      if (newline >= 0 && newline < tail.length - 1) tail = tail.subarray(newline + 1)
      next = tail.toString("utf8")
    }
    writeFileSync(path, next, { encoding: "utf8", mode: 0o600 })
    return Buffer.byteLength(next, "utf8")
  } catch {
    return 0
  }
}

/** One compact error entry: ISO time, event, and the error detail. */
export function formatHookErrorEntry(input: {
  readonly now: number
  readonly event: string | undefined
  readonly error: unknown
  readonly context?: string
}): string {
  const detail = input.error instanceof Error ? `${input.error.name}: ${input.error.message}` : String(input.error)
  const stamp = new Date(input.now).toISOString()
  return `[${stamp}] event=${input.event ?? "unknown"} ${input.context ?? ""} ${detail}`.replace(/\s+/g, " ").trim()
}
