import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { CONTEXT_WATERMARK_DEFAULTS } from "@janus-agent/agent-runtime"

import {
  buildWatermarkAdvisory,
  estimateTranscriptTokens,
  readTranscriptTokens,
  transcriptCharacters,
} from "./hook-watermark.ts"

const ROWS = [
  '{"role":"user","message":{"content":[{"type":"text","text":"0123456789"}]}}',
  '{"type":"turn_ended"}',
  '{"role":"assistant","message":{"content":[{"type":"text","text":"abcde"},{"type":"tool_use","name":"Read"}]}}',
].join("\n")

describe("transcript watermark", () => {
  it("counts text blocks only and estimates ceil(chars/2)", () => {
    expect(transcriptCharacters(ROWS)).toBe(15)
    expect(estimateTranscriptTokens(ROWS)).toBe(8)
  })

  it("labels the estimate while staying advisory at warn and hard thresholds", () => {
    const watermark = { enabled: true, warn_tokens: 10, hard_ceiling_tokens: 20 }
    const warn = buildWatermarkAdvisory(10, watermark)
    expect(warn).toContain("chars/2 estimate")
    expect(warn).toContain("warn threshold")
    const hard = buildWatermarkAdvisory(25, watermark)
    expect(hard).toContain("hard ceiling")
    expect(buildWatermarkAdvisory(9, watermark)).toBeUndefined()
    expect(buildWatermarkAdvisory(10, { ...watermark, enabled: false })).toBeUndefined()
    expect(buildWatermarkAdvisory(undefined, watermark)).toBeUndefined()
    expect(buildWatermarkAdvisory(300_000, CONTEXT_WATERMARK_DEFAULTS)).toContain("chars/2")
  })

  it("fails open on a null or unreadable transcript", async () => {
    expect(await readTranscriptTokens(null)).toBeUndefined()
    expect(await readTranscriptTokens(undefined)).toBeUndefined()
    expect(await readTranscriptTokens("/definitely/not/a/transcript.jsonl")).toBeUndefined()

    const dir = mkdtempSync(join(tmpdir(), "grok-watermark-"))
    try {
      const file = join(dir, "transcript.jsonl")
      writeFileSync(file, ROWS, "utf8")
      expect(await readTranscriptTokens(file)).toBe(8)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
