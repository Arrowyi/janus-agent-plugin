/**
 * `plan.md` machine header (`schema_version: 1`) schema, pure-TS YAML
 * frontmatter parser/serializer, legacy-tolerant reader, atomic upgrade, and
 * 4-condition checkpoint relay evaluator.
 */
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { z } from "zod"

export const PlanCheckpointSchema = z.enum(["running", "continue", "blocked", "planned"])
export type PlanCheckpoint = z.infer<typeof PlanCheckpointSchema>

export const PlanRegimeSchema = z.enum(["R0", "R1", "R2", "R3", "R4"])
export type PlanRegime = z.infer<typeof PlanRegimeSchema>

export const FollowOnSyncSchema = z.enum(["enabled", "disabled"])
export type FollowOnSync = z.infer<typeof FollowOnSyncSchema>

export const ReviewVerdictSchema = z.enum(["pass", "revise", "block"])
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>

export const MilestoneLedgerEntrySchema = z.object({
  id: z.string().min(1),
  status: z.enum(["pending", "done"]),
  pre_tree: z.string().min(1).optional(),
  post_tree: z.string().min(1).optional(),
  jobs: z.array(z.string()).optional(),
  verdict: ReviewVerdictSchema.optional(),
  escalated_models: z.array(z.string()).optional(),
  debt: z.array(z.string()).optional(),
  auto_approved_syncs: z.array(z.string()).optional(),
})
export type MilestoneLedgerEntry = z.infer<typeof MilestoneLedgerEntrySchema>

export const Stage2LedgerSchema = z.object({
  round: z.number().int().nonnegative(),
  reviewed_tree: z.string().min(1),
  verdict: ReviewVerdictSchema,
  drift: z.boolean(),
  auto_approved_syncs: z.array(z.string()),
})
export type Stage2Ledger = z.infer<typeof Stage2LedgerSchema>

export const PlanHeaderV1Schema = z.object({
  schema_version: z.literal(1),
  checkpoint: PlanCheckpointSchema,
  checkpoint_reason: z.string().min(1).optional(),
  regime: PlanRegimeSchema,
  task_pre_tree: z.string().min(1).optional(),
  follow_on_sync: FollowOnSyncSchema,
  design_path: z.string().min(1).optional(),
  generated_exclusions: z.array(z.string()).optional(),
  milestones: z.array(MilestoneLedgerEntrySchema),
  stage2: Stage2LedgerSchema.optional(),
})
export type PlanHeaderV1 = z.infer<typeof PlanHeaderV1Schema>

/* ------------------------------------------------------------------------- *
 * Pure-TS YAML Frontmatter Parser & Serializer
 * ------------------------------------------------------------------------- */

function splitFrontmatter(markdown: string): { readonly frontmatter: string | null; readonly body: string } {
  const match = markdown.match(
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n(?:\r?\n)?|$)([\s\S]*)$/,
  )
  if (match === null) return { frontmatter: null, body: markdown }
  return {
    frontmatter: match[1] ?? "",
    body: match[2] ?? "",
  }
}

function splitTopLevelComma(input: string): string[] {
  const parts: string[] = []
  let current = ""
  let quote: '"' | "'" | null = null
  let bracketDepth = 0
  let braceDepth = 0

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? ""
    if (quote !== null) {
      current += ch
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[i + 1] ?? ""
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === "[") {
      bracketDepth += 1
      current += ch
    } else if (ch === "]") {
      bracketDepth -= 1
      current += ch
    } else if (ch === "{") {
      braceDepth += 1
      current += ch
    } else if (ch === "}") {
      braceDepth -= 1
      current += ch
    } else if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
      parts.push(current.trim())
      current = ""
    } else {
      current += ch
    }
  }
  if (current.trim().length > 0) parts.push(current.trim())
  return parts
}

function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null
  let bracketDepth = 0
  let braceDepth = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? ""
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "[") bracketDepth += 1
    else if (ch === "]") bracketDepth -= 1
    else if (ch === "{") braceDepth += 1
    else if (ch === "}") braceDepth -= 1
    else if (
      ch === "#" &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")
    ) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

function parseYamlScalar(raw: string): unknown {
  const value = stripInlineComment(raw).trim()
  if (value.length === 0 || value === "null" || value === "~") return null
  if (value === "true") return true
  if (value === "false") return false
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10)

  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitTopLevelComma(inner).map((item) => parseYamlScalar(item))
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const inner = value.slice(1, -1).trim()
    const obj: Record<string, unknown> = {}
    if (inner.length === 0) return obj
    for (const pair of splitTopLevelComma(inner)) {
      const colonIdx = findKeyColon(pair)
      if (colonIdx === -1) continue
      const k = pair.slice(0, colonIdx).trim()
      const v = pair.slice(colonIdx + 1).trim()
      obj[k] = parseYamlScalar(v)
    }
    return obj
  }
  return value
}

function findKeyColon(line: string): number {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? ""
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === ":" && (i + 1 === line.length || line[i + 1] === " " || line[i + 1] === "\t")) {
      return i
    }
  }
  return -1
}

interface YamlLine {
  readonly indent: number
  readonly content: string
  readonly lineNo: number
}

function tokenizeYamlLines(yamlText: string): YamlLine[] {
  const out: YamlLine[] = []
  const rawLines = yamlText.split(/\r?\n/)
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? ""
    const stripped = line.trim()
    if (stripped.length === 0 || stripped.startsWith("#")) continue
    let indent = 0
    while (indent < line.length && line[indent] === " ") indent += 1
    out.push({ indent, content: stripped, lineNo: i + 1 })
  }
  return out
}

function parseYamlBlock(lines: readonly YamlLine[], startIdx: number, minIndent: number): { value: unknown; nextIdx: number } {
  const first = lines[startIdx]
  if (first === undefined || first.indent < minIndent) {
    return { value: null, nextIdx: startIdx }
  }
  if (first.content.startsWith("- ") || first.content === "-") {
    return parseYamlSequence(lines, startIdx, first.indent)
  }
  return parseYamlMapping(lines, startIdx, first.indent)
}

function parseYamlSequence(lines: readonly YamlLine[], startIdx: number, seqIndent: number): { value: unknown[]; nextIdx: number } {
  const items: unknown[] = []
  let idx = startIdx

  while (idx < lines.length) {
    const line = lines[idx]
    if (line === undefined || line.indent < seqIndent) break
    if (line.indent > seqIndent) {
      throw new Error(`Unexpected indentation at YAML line ${line.lineNo}`)
    }
    if (!line.content.startsWith("- ") && line.content !== "-") break

    const rest = line.content === "-" ? "" : line.content.slice(2).trim()
    idx += 1

    if (rest.length === 0) {
      const next = lines[idx]
      if (next !== undefined && next.indent > seqIndent) {
        const nested = parseYamlBlock(lines, idx, next.indent)
        items.push(nested.value)
        idx = nested.nextIdx
      } else {
        items.push(null)
      }
      continue
    }

    const colonIdx = findKeyColon(rest)
    if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[") && !rest.startsWith('"') && !rest.startsWith("'")) {
      const obj: Record<string, unknown> = {}
      const key = rest.slice(0, colonIdx).trim()
      const valText = rest.slice(colonIdx + 1).trim()
      if (valText.length > 0) {
        obj[key] = parseYamlScalar(valText)
      } else {
        const next = lines[idx]
        const keyIndent = seqIndent + 2
        const isSameIndentSeq =
          next !== undefined &&
          next.indent === keyIndent &&
          (next.content.startsWith("- ") || next.content === "-")
        if (next !== undefined && (next.indent > keyIndent || isSameIndentSeq)) {
          const nested = parseYamlBlock(lines, idx, next.indent)
          obj[key] = nested.value
          idx = nested.nextIdx
        } else {
          obj[key] = null
        }
      }

      // Consume sibling keys belonging to this sequence-item object.
      const nextLine = lines[idx]
      if (nextLine !== undefined && nextLine.indent > seqIndent) {
        const siblingIndent = nextLine.indent
        const siblingMap = parseYamlMapping(lines, idx, siblingIndent)
        Object.assign(obj, siblingMap.value)
        idx = siblingMap.nextIdx
      }
      items.push(obj)
    } else {
      items.push(parseYamlScalar(rest))
    }
  }

  return { value: items, nextIdx: idx }
}

function parseYamlMapping(
  lines: readonly YamlLine[],
  startIdx: number,
  mapIndent: number,
): { value: Record<string, unknown>; nextIdx: number } {
  const obj: Record<string, unknown> = {}
  let idx = startIdx

  while (idx < lines.length) {
    const line = lines[idx]
    if (line === undefined || line.indent < mapIndent) break
    if (line.indent > mapIndent) {
      throw new Error(`Unexpected indentation at YAML line ${line.lineNo}`)
    }
    if (line.content.startsWith("- ") || line.content === "-") break

    const colonIdx = findKeyColon(line.content)
    if (colonIdx === -1) {
      throw new Error(`Expected key: value at YAML line ${line.lineNo}: ${line.content}`)
    }
    const key = line.content.slice(0, colonIdx).trim()
    const valText = line.content.slice(colonIdx + 1).trim()
    idx += 1

    if (valText.length > 0) {
      obj[key] = parseYamlScalar(valText)
    } else {
      const next = lines[idx]
      const isSameIndentSeq =
        next !== undefined &&
        next.indent === mapIndent &&
        (next.content.startsWith("- ") || next.content === "-")
      if (next !== undefined && (next.indent > mapIndent || isSameIndentSeq)) {
        const nested = parseYamlBlock(lines, idx, next.indent)
        obj[key] = nested.value
        idx = nested.nextIdx
      } else {
        obj[key] = []
      }
    }
  }

  return { value: obj, nextIdx: idx }
}

export function parseSimpleYaml(yamlText: string): Record<string, unknown> {
  const lines = tokenizeYamlLines(yamlText)
  if (lines.length === 0) return {}
  const first = lines[0]
  if (first === undefined) return {}
  const parsed = parseYamlMapping(lines, 0, first.indent)
  if (parsed.nextIdx < lines.length) {
    const leftover = lines[parsed.nextIdx]
    throw new Error(
      `Unexpected unconsumed YAML line ${leftover?.lineNo ?? "?"}: ${leftover?.content ?? ""}`,
    )
  }
  return parsed.value
}

function formatYamlString(value: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    value === "true" ||
    value === "false" ||
    value === "null" ||
    value === "~" ||
    /^-?\d+(\.\d+)?$/.test(value) ||
    /[:#\[\]{},&*!|>'"%@`\n\r]/.test(value)
  ) {
    return JSON.stringify(value)
  }
  return value
}

function formatYamlStringArray(items: readonly string[]): string {
  if (items.length === 0) return "[]"
  return `[${items.map(formatYamlString).join(", ")}]`
}

export function serializePlanHeaderV1(header: PlanHeaderV1): string {
  const validated = PlanHeaderV1Schema.parse(header)
  const lines: string[] = [
    "---",
    `schema_version: ${validated.schema_version}`,
    `checkpoint: ${validated.checkpoint}`,
  ]
  if (validated.checkpoint_reason !== undefined) {
    lines.push(`checkpoint_reason: ${formatYamlString(validated.checkpoint_reason)}`)
  }
  lines.push(`regime: ${validated.regime}`)
  if (validated.task_pre_tree !== undefined) {
    lines.push(`task_pre_tree: ${formatYamlString(validated.task_pre_tree)}`)
  }
  lines.push(`follow_on_sync: ${validated.follow_on_sync}`)
  if (validated.design_path !== undefined) {
    lines.push(`design_path: ${formatYamlString(validated.design_path)}`)
  }
  if (validated.generated_exclusions !== undefined) {
    lines.push(`generated_exclusions: ${formatYamlStringArray(validated.generated_exclusions)}`)
  }

  if (validated.milestones.length === 0) {
    lines.push("milestones: []")
  } else {
    lines.push("milestones:")
    for (const ms of validated.milestones) {
      lines.push(`  - id: ${formatYamlString(ms.id)}`)
      lines.push(`    status: ${ms.status}`)
      if (ms.pre_tree !== undefined) lines.push(`    pre_tree: ${formatYamlString(ms.pre_tree)}`)
      if (ms.post_tree !== undefined) lines.push(`    post_tree: ${formatYamlString(ms.post_tree)}`)
      if (ms.jobs !== undefined) lines.push(`    jobs: ${formatYamlStringArray(ms.jobs)}`)
      if (ms.verdict !== undefined) lines.push(`    verdict: ${ms.verdict}`)
      if (ms.escalated_models !== undefined) {
        lines.push(`    escalated_models: ${formatYamlStringArray(ms.escalated_models)}`)
      }
      if (ms.debt !== undefined) lines.push(`    debt: ${formatYamlStringArray(ms.debt)}`)
      if (ms.auto_approved_syncs !== undefined) {
        lines.push(`    auto_approved_syncs: ${formatYamlStringArray(ms.auto_approved_syncs)}`)
      }
    }
  }

  if (validated.stage2 !== undefined) {
    lines.push("stage2:")
    lines.push(`  round: ${validated.stage2.round}`)
    lines.push(`  reviewed_tree: ${formatYamlString(validated.stage2.reviewed_tree)}`)
    lines.push(`  verdict: ${validated.stage2.verdict}`)
    lines.push(`  drift: ${validated.stage2.drift ? "true" : "false"}`)
    lines.push(`  auto_approved_syncs: ${formatYamlStringArray(validated.stage2.auto_approved_syncs)}`)
  }

  lines.push("---")
  return lines.join("\n")
}

export function serializePlanMarkdown(header: PlanHeaderV1, body: string): string {
  const fm = serializePlanHeaderV1(header)
  const cleanBody = body.replace(/^\r?\n/, "")
  return cleanBody.length > 0 ? `${fm}\n\n${cleanBody}` : `${fm}\n`
}

/* ------------------------------------------------------------------------- *
 * Legacy Pre-Upgrade Markdown Parser
 * ------------------------------------------------------------------------- */

function parseBracketList(raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return []
  return splitTopLevelComma(trimmed)
    .map((item) => {
      const s = item.trim()
      if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        return s.slice(1, -1)
      }
      return s
    })
    .filter((s) => s.length > 0)
}

function parseLegacyLedgerEntry(line: string): MilestoneLedgerEntry | null {
  const m = line.match(/^\s*(?:[-*]\s+)?\[([ xX])\]\s+(M_?[A-Za-z0-9._-]+)(?:\s*\((.*)\))?/)
  if (m === null) return null
  const done = (m[1] ?? " ").toLowerCase() === "x"
  const id = (m[2] ?? "").replace(/^M_/, "M")
  const meta = m[3] ?? ""

  const entry: Record<string, unknown> = {
    id,
    status: done ? "done" : "pending",
  }

  const preMatch = meta.match(/\bpre_tree:\s*([^\s,)]+)/)
  if (preMatch?.[1] !== undefined) entry.pre_tree = preMatch[1]

  const postMatch = meta.match(/\bpost_tree:\s*([^\s,)]+)/)
  if (postMatch?.[1] !== undefined) entry.post_tree = postMatch[1]

  const verdictMatch = meta.match(/\bverdict:\s*(pass|revise|block)\b/)
  if (verdictMatch?.[1] !== undefined) entry.verdict = verdictMatch[1]

  const jobsMatch = meta.match(/\bjobs:\s*\[([^\]]*)\]/)
  if (jobsMatch?.[1] !== undefined) entry.jobs = parseBracketList(jobsMatch[1])

  const escMatch = meta.match(/\bescalated_models:\s*\[([^\]]*)\]/)
  if (escMatch?.[1] !== undefined) entry.escalated_models = parseBracketList(escMatch[1])

  const debtMatch = meta.match(/\bdebt:\s*\[([^\]]*)\]/)
  if (debtMatch?.[1] !== undefined) entry.debt = parseBracketList(debtMatch[1])

  const syncMatch = meta.match(/\bauto_approved_syncs:\s*\[([^\]]*)\]/)
  if (syncMatch?.[1] !== undefined) entry.auto_approved_syncs = parseBracketList(syncMatch[1])

  return MilestoneLedgerEntrySchema.parse(entry)
}

function parseLegacyStage2(markdown: string): Stage2Ledger | undefined {
  let latest: Stage2Ledger | undefined
  for (const match of markdown.matchAll(/\bstage2:\s*\{([^}]*)\}/g)) {
    const inner = match[1]
    if (inner === undefined) continue
    const rawObj = parseYamlScalar(`{${inner}}`)
    if (typeof rawObj !== "object" || rawObj === null || Array.isArray(rawObj)) continue
    const rec = rawObj as Record<string, unknown>
    const parsed = Stage2LedgerSchema.safeParse({
      round:
        typeof rec.round === "number" ? rec.round : Number.parseInt(String(rec.round ?? "0"), 10),
      reviewed_tree: String(rec.reviewed_tree ?? ""),
      verdict: rec.verdict,
      drift: rec.drift === true || rec.drift === "true",
      auto_approved_syncs: Array.isArray(rec.auto_approved_syncs)
        ? rec.auto_approved_syncs.map(String)
        : [],
    })
    if (parsed.success && (latest === undefined || parsed.data.round >= latest.round)) {
      latest = parsed.data
    }
  }
  return latest
}

function parseLegacyPlanMarkdown(markdown: string): {
  readonly header: PlanHeaderV1
  readonly body: string
  readonly warnings: string[]
} {
  const warnings: string[] = ["legacy plan.md header format detected (missing schema_version: 1 YAML frontmatter)"]

  // Checkpoint (+ optional parenthesized reason).
  let checkpoint: PlanCheckpoint = "planned"
  let checkpointReason: string | undefined
  const cpMatch = markdown.match(
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?checkpoint(?:\*\*)?:\s*`?(running|continue|blocked|planned)`?(?:\s*\(([^)\n]+)\))?/i,
  )
  if (cpMatch?.[1] !== undefined) {
    checkpoint = cpMatch[1].toLowerCase() as PlanCheckpoint
    if (cpMatch[2] !== undefined && cpMatch[2].trim().length > 0) {
      checkpointReason = cpMatch[2].trim()
    }
  } else {
    warnings.push("legacy header missing explicit checkpoint; defaulted to planned")
  }

  // Regime.
  let regime: PlanRegime = "R1"
  const regimeMatch = markdown.match(
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:clarity\s+)?regime(?:\*\*)?:\s*`?(R[0-4])`?/i,
  )
  if (regimeMatch?.[1] !== undefined) {
    regime = regimeMatch[1].toUpperCase() as PlanRegime
  } else {
    warnings.push("legacy header missing explicit regime; defaulted to R1")
  }

  // task_pre_tree.
  let taskPreTree: string | undefined
  const taskPreMatch = markdown.match(
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?task_pre_tree(?:\*\*)?:\s*`?([^\s`\n]+)`?/i,
  )
  if (taskPreMatch?.[1] !== undefined) taskPreTree = taskPreMatch[1]

  // Follow-on sync.
  let followOnSync: FollowOnSync = "disabled"
  const syncMatch = markdown.match(
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?follow[-_ ]on[-_ ]sync(?:\*\*)?:\s*`?(enabled|disabled)`?/i,
  )
  if (syncMatch?.[1] !== undefined) {
    followOnSync = syncMatch[1].toLowerCase() as FollowOnSync
  } else {
    warnings.push("legacy header missing Follow-on sync flag; defaulted to disabled (fail-closed)")
  }

  // Milestones from body ledger lines.
  const milestonesById = new Map<string, MilestoneLedgerEntry>()
  for (const line of markdown.split(/\r?\n/)) {
    const entry = parseLegacyLedgerEntry(line)
    if (entry !== null) milestonesById.set(entry.id, entry)
  }

  const stage2 = parseLegacyStage2(markdown)

  const header = PlanHeaderV1Schema.parse({
    schema_version: 1,
    checkpoint,
    ...(checkpointReason !== undefined ? { checkpoint_reason: checkpointReason } : {}),
    regime,
    ...(taskPreTree !== undefined ? { task_pre_tree: taskPreTree } : {}),
    follow_on_sync: followOnSync,
    milestones: [...milestonesById.values()],
    ...(stage2 !== undefined ? { stage2 } : {}),
  })

  return { header, body: markdown, warnings }
}

export interface ParsedPlanDocument {
  readonly format: "v1" | "legacy"
  readonly header: PlanHeaderV1
  readonly body: string
  readonly warnings: readonly string[]
}

/**
 * Parse a `plan.md` document supporting both `schema_version: 1` YAML
 * frontmatter and pre-upgrade legacy Markdown format.
 */
export function parsePlanDocument(markdown: string): ParsedPlanDocument {
  const { frontmatter, body } = splitFrontmatter(markdown)
  if (frontmatter === null) {
    const legacy = parseLegacyPlanMarkdown(markdown)
    return { format: "legacy", ...legacy }
  }

  const raw = parseSimpleYaml(frontmatter)
  if (raw.schema_version === undefined) {
    const legacy = parseLegacyPlanMarkdown(markdown)
    return { format: "legacy", ...legacy }
  }

  const parsed = PlanHeaderV1Schema.safeParse(raw)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ")
    throw new Error(`Invalid plan.md schema_version: 1 frontmatter: ${details}`)
  }

  return {
    format: "v1",
    header: parsed.data,
    body,
    warnings: [],
  }
}

/* ------------------------------------------------------------------------- *
 * Atomic file operations (tmp + rename(2))
 * ------------------------------------------------------------------------- */

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
  writeFileSync(tmpPath, content, "utf8")
  renameSync(tmpPath, targetPath)
}

export function initPlanFile(params: {
  readonly planPath: string
  readonly header: PlanHeaderV1
  readonly body?: string
}): ParsedPlanDocument {
  const validated = PlanHeaderV1Schema.parse(params.header)
  let body = params.body ?? ""
  if (params.body === undefined && existsSync(params.planPath)) {
    const existing = splitFrontmatter(readFileSync(params.planPath, "utf8"))
    body = existing.body
  }
  const serialized = serializePlanMarkdown(validated, body)
  writeFileAtomic(params.planPath, serialized)
  return { format: "v1", header: validated, body, warnings: [] }
}

export interface PlanHeaderUpdatePatch {
  readonly checkpoint?: PlanCheckpoint
  readonly checkpoint_reason?: string | null
  readonly regime?: PlanRegime
  readonly task_pre_tree?: string
  readonly follow_on_sync?: FollowOnSync
  readonly design_path?: string
  readonly generated_exclusions?: string[]
  readonly milestone?: Partial<MilestoneLedgerEntry> & { readonly id: string }
  readonly stage2?: Stage2Ledger
}

export function updatePlanFile(planPath: string, patch: PlanHeaderUpdatePatch): ParsedPlanDocument {
  const raw = readFileSync(planPath, "utf8")
  const parsed = parsePlanDocument(raw)
  const current = parsed.header

  const nextMilestones = current.milestones.map((m) => ({ ...m }))
  if (patch.milestone !== undefined) {
    const idx = nextMilestones.findIndex((m) => m.id === patch.milestone?.id)
    if (idx === -1) {
      nextMilestones.push(
        MilestoneLedgerEntrySchema.parse({
          status: "pending",
          ...patch.milestone,
        }),
      )
    } else {
      const existing = nextMilestones[idx]!
      nextMilestones[idx] = MilestoneLedgerEntrySchema.parse({
        ...existing,
        ...patch.milestone,
      })
    }
  }

  const nextReason =
    patch.checkpoint_reason === null
      ? undefined
      : patch.checkpoint_reason !== undefined
        ? patch.checkpoint_reason
        : current.checkpoint_reason

  const updated = PlanHeaderV1Schema.parse({
    ...current,
    ...(patch.checkpoint !== undefined ? { checkpoint: patch.checkpoint } : {}),
    ...(patch.regime !== undefined ? { regime: patch.regime } : {}),
    ...(patch.task_pre_tree !== undefined ? { task_pre_tree: patch.task_pre_tree } : {}),
    ...(patch.follow_on_sync !== undefined ? { follow_on_sync: patch.follow_on_sync } : {}),
    ...(patch.design_path !== undefined ? { design_path: patch.design_path } : {}),
    ...(patch.generated_exclusions !== undefined
      ? { generated_exclusions: patch.generated_exclusions }
      : {}),
    milestones: nextMilestones,
    ...(patch.stage2 !== undefined ? { stage2: patch.stage2 } : {}),
    checkpoint_reason: nextReason,
  })

  const serialized = serializePlanMarkdown(updated, parsed.body)
  writeFileAtomic(planPath, serialized)
  return { format: "v1", header: updated, body: parsed.body, warnings: [] }
}

export function validatePlanFile(planPath: string): ParsedPlanDocument {
  const raw = readFileSync(planPath, "utf8")
  return parsePlanDocument(raw)
}

export function upgradePlanFile(planPath: string): {
  readonly upgraded: boolean
  readonly formatBefore: "v1" | "legacy"
  readonly header: PlanHeaderV1
  readonly warnings: readonly string[]
} {
  const raw = readFileSync(planPath, "utf8")
  const parsed = parsePlanDocument(raw)
  if (parsed.format === "v1") {
    return {
      upgraded: false,
      formatBefore: "v1",
      header: parsed.header,
      warnings: parsed.warnings,
    }
  }
  const serialized = serializePlanMarkdown(parsed.header, parsed.body)
  writeFileAtomic(planPath, serialized)
  return {
    upgraded: true,
    formatBefore: "legacy",
    header: parsed.header,
    warnings: parsed.warnings,
  }
}

/* ------------------------------------------------------------------------- *
 * 4-Condition Checkpoint Relay Evaluator
 * ------------------------------------------------------------------------- */

export interface CheckpointEvalInput {
  readonly prevCompleted: number
  readonly prevStage2: number
  /**
   * True when the evaluated session was itself already a resumed session
   * (received `resuming after ledger=(...)`), disabling the one-time `(0, 0)`
   * initial-dispatch hard-ceiling carve-out.
   */
  readonly resumed?: boolean
  /** True when the dispatch return text reported a stop, block, or user decision. */
  readonly stopSignal?: boolean
}

export interface CheckpointEvalResult {
  readonly shouldRelay: boolean
  readonly usedInitialZeroCarveOut: boolean
  readonly completedMilestones: number
  readonly pendingMilestones: number
  readonly stage2Round: number
  readonly stage2Verdict: ReviewVerdict | null
  readonly checkpoint: PlanCheckpoint
  readonly checkpointReason?: string
  readonly resumeToken: string
  readonly conditions: {
    readonly checkpointIsContinue: boolean
    readonly hasRemainingWork: boolean
    readonly progressAdvanced: boolean
    readonly noStopOrBlock: boolean
  }
  readonly reasons: readonly string[]
}

const STOP_REASON_PATTERN =
  /\b(block|blocked|circuit[- ]?breaker|pending[- ]?user[- ]?decision|awaiting[- ]?user|design[- ]?backflow|stop|stopped)\b/i

export function evaluateCheckpoint(
  planState: PlanHeaderV1,
  input: CheckpointEvalInput,
): CheckpointEvalResult {
  const completed = planState.milestones.filter((m) => m.status === "done").length
  const pending = planState.milestones.filter((m) => m.status === "pending").length
  const stage2Round = planState.stage2?.round ?? 0
  const stage2Verdict = planState.stage2?.verdict ?? null
  const resumed = input.resumed === true

  // Condition 1: `plan.md` records `checkpoint: continue`.
  const checkpointIsContinue = planState.checkpoint === "continue"

  // Condition 2: unchecked milestones remain OR Stage-2 review is missing / not `pass`.
  const hasRemainingWork = pending > 0 || stage2Verdict !== "pass"

  // Condition 3: lexicographic progress `(completed, stage2Round) > (prevCompleted, prevStage2)`,
  // OR single one-time `(0, 0)` initial-dispatch hard-ceiling carve-out.
  const lexicographicallyAdvanced =
    completed > input.prevCompleted ||
    (completed === input.prevCompleted && stage2Round > input.prevStage2)
  const usedInitialZeroCarveOut =
    !lexicographicallyAdvanced &&
    !resumed &&
    checkpointIsContinue &&
    input.prevCompleted === 0 &&
    input.prevStage2 === 0 &&
    completed === 0 &&
    stage2Round === 0
  const progressAdvanced = lexicographicallyAdvanced || usedInitialZeroCarveOut

  // Condition 4: no stop, block, circuit breaker, or pending user decision.
  const hasBlockedMilestone = planState.milestones.some((m) => m.verdict === "block")
  const hasBlockedStage2 = stage2Verdict === "block"
  const hasStopReason =
    planState.checkpoint_reason !== undefined &&
    STOP_REASON_PATTERN.test(planState.checkpoint_reason)
  const noStopOrBlock =
    planState.checkpoint !== "blocked" &&
    input.stopSignal !== true &&
    !hasBlockedMilestone &&
    !hasBlockedStage2 &&
    !hasStopReason

  const reasons: string[] = []
  if (!checkpointIsContinue) {
    reasons.push(`checkpoint is "${planState.checkpoint}", expected "continue"`)
  }
  if (!hasRemainingWork) {
    reasons.push("all milestones are done and stage2 verdict is pass (no remaining work)")
  }
  if (!progressAdvanced) {
    if (
      resumed &&
      input.prevCompleted === 0 &&
      input.prevStage2 === 0 &&
      completed === 0 &&
      stage2Round === 0
    ) {
      reasons.push(
        "second (0, 0) stall on an already-resumed session (one-time initial carve-out exhausted)",
      )
    } else {
      reasons.push(
        `progress (${completed}, ${stage2Round}) did not strictly advance past (${input.prevCompleted}, ${input.prevStage2})`,
      )
    }
  }
  if (!noStopOrBlock) {
    if (planState.checkpoint === "blocked") {
      reasons.push(
        `checkpoint is blocked${planState.checkpoint_reason ? `: ${planState.checkpoint_reason}` : ""}`,
      )
    }
    if (input.stopSignal === true) reasons.push("dispatch return reported a stop/block/pending decision")
    if (hasBlockedMilestone) reasons.push("a milestone carries verdict: block")
    if (hasBlockedStage2) reasons.push("stage2 carries verdict: block")
    if (hasStopReason) {
      reasons.push(`checkpoint_reason indicates stop/block: ${planState.checkpoint_reason}`)
    }
  }

  const shouldRelay =
    checkpointIsContinue && hasRemainingWork && progressAdvanced && noStopOrBlock

  return {
    shouldRelay,
    usedInitialZeroCarveOut,
    completedMilestones: completed,
    pendingMilestones: pending,
    stage2Round,
    stage2Verdict,
    checkpoint: planState.checkpoint,
    ...(planState.checkpoint_reason !== undefined
      ? { checkpointReason: planState.checkpoint_reason }
      : {}),
    resumeToken: `resuming after ledger=(completed_milestones: ${completed}, stage2_round: ${stage2Round})`,
    conditions: {
      checkpointIsContinue,
      hasRemainingWork,
      progressAdvanced,
      noStopOrBlock,
    },
    reasons,
  }
}
