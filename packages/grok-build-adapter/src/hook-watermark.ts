/**
 * The advisory transcript watermark.
 *
 * Grok Build's `transcript_path` JSONL carries text blocks only — no provider
 * token usage (Stage-0 verified: `null` on the first turn, no usage rows
 * later). The runner therefore estimates tokens conservatively as
 * `ceil(characters / 2)` and labels the number as an estimate everywhere it is
 * surfaced. It never blocks: an unreadable or null transcript fails open, a
 * missing `janus-agent-tech-lead` transcript just produces no advisory.
 *
 * Row schema (synthetic fixtures mirror it): `{ role, message: { content:
 * [{ type: "text", text }] } }` plus `{ type: "turn_ended" }` rows.
 */
import { readFile } from "node:fs/promises"
import type { ContextWatermarkConfig } from "@janus-agent/agent-runtime"

/** The honest label attached to every estimate. */
export const WATERMARK_ESTIMATE_LABEL = "chars/2 estimate, not provider usage"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Sum the text-block characters of one transcript JSONL body. */
export function transcriptCharacters(raw: string): number {
  let characters = 0
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row)) continue
    if (row.type === "turn_ended") continue
    const message = isRecord(row.message) ? row.message : undefined
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!isRecord(block)) continue
      if (block.type === "text" && typeof block.text === "string") characters += block.text.length
    }
  }
  return characters
}

/** Conservative token estimate: `ceil(chars / 2)`. */
export function estimateTranscriptTokens(raw: string): number {
  return Math.ceil(transcriptCharacters(raw) / 2)
}

/**
 * Read and estimate one transcript. Returns undefined for a null/empty path or
 * an unreadable file, so every caller fails open by construction.
 */
export async function readTranscriptTokens(path: string | null | undefined): Promise<number | undefined> {
  if (path === null || path === undefined || path.length === 0) return undefined
  try {
    return estimateTranscriptTokens(await readFile(path, "utf8"))
  } catch {
    return undefined
  }
}

/**
 * Build the advisory line for a `janus-agent-tech-lead` launch, or undefined when
 * the estimate is unknown, the watermark is disabled, or the estimate is below
 * the warn threshold.
 */
export function buildWatermarkAdvisory(
  tokens: number | undefined,
  watermark: ContextWatermarkConfig,
): string | undefined {
  if (!watermark.enabled || tokens === undefined) return undefined
  if (tokens >= watermark.hard_ceiling_tokens) {
    return (
      `[janus-context-watermark] ~${tokens} tokens (${WATERMARK_ESTIMATE_LABEL}) >= hard ceiling ` +
      `${watermark.hard_ceiling_tokens}; checkpoint the plan.md ledger before further coding dispatch.`
    )
  }
  if (tokens >= watermark.warn_tokens) {
    return (
      `[janus-context-watermark] ~${tokens} tokens (${WATERMARK_ESTIMATE_LABEL}) >= warn threshold ` +
      `${watermark.warn_tokens}; checkpoint at the next milestone boundary.`
    )
  }
  return undefined
}
