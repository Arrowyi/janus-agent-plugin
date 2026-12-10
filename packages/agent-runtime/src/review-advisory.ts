import { parseOutcomeEnvelope } from "./dispatch-contract.ts"

/**
 * Host-neutral review-advisory vocabulary: a relayed non-blocking notice the
 * dispatch guard (dispatch-guard.ts) produces when an admitted reviewer
 * shares a model or model family with a reviewed job. The dispatch handlers
 * (dispatch-handlers.ts) run the peek-then-commit dedupe/delivery pipeline
 * over these entries; the OpenCode tool transform (tool-transform.ts) shares
 * one process-scoped tracker instance across handlers.
 */

/**
 * One advisory. `key` identifies the advisory for dedupe across dispatch
 * rounds; `message` is the reviewer-facing text that gets delivered.
 */
export interface ReviewAdvisory {
  readonly key: string
  readonly message: string
}

/**
 * Peek/commit ledger of delivered advisories, keyed by `(callerSessionID,
 * key)` so distinct caller sessions never see or consume each other's
 * advisories. `peekUnseen` is a pure read: it filters to advisories not yet
 * marked seen for the caller without committing anything, so a re-peek
 * returns the same list. `markSeen` commits the pairs.
 */
export interface ReviewAdvisoryTracker {
  peekUnseen(callerSessionID: string, advisories: ReadonlyArray<ReviewAdvisory>): ReviewAdvisory[]
  markSeen(callerSessionID: string, advisories: ReadonlyArray<ReviewAdvisory>): void
}

export function createReviewAdvisoryTracker(): ReviewAdvisoryTracker {
  const seen = new Set<string>()
  const pairKey = (callerSessionID: string, key: string) => `${callerSessionID}\u0000${key}`
  return {
    peekUnseen(callerSessionID, advisories) {
      const unseen: ReviewAdvisory[] = []
      const batchKeys = new Set<string>()
      for (const advisory of advisories) {
        if (seen.has(pairKey(callerSessionID, advisory.key))) continue
        // Duplicate keys within one call are delivered once: the first
        // occurrence wins, later occurrences are the same advisory.
        if (batchKeys.has(advisory.key)) continue
        batchKeys.add(advisory.key)
        unseen.push(advisory)
      }
      return unseen
    },
    markSeen(callerSessionID, advisories) {
      for (const advisory of advisories) seen.add(pairKey(callerSessionID, advisory.key))
    },
  }
}

/**
 * Attach advisories to a dispatch return text. Sanitization happens first and
 * unconditionally: a bare-JSON reviewer reply is later re-parsed via first
 * `{` to last `}`, so a brace inside an appended advisory line would corrupt
 * that span — every `{`/`}` in an advisory message becomes `(`/`)` before any
 * branch runs. Zero-length messages are dropped in the same step: the
 * envelope schemas require `min(1)` per element, so an empty message would
 * make the decorated envelope unparseable. When nothing survives the filter
 * the output passes through untouched. An ok, non-cancelled outcome envelope
 * gains a `review_advisories` field (never free text: envelope forms must
 * stay parseable); a cancelled envelope and `Error:` text pass through
 * untouched; anything else (plain text, markdown, or a bare-JSON review
 * reply) gets an appended advisory line.
 */
export function applyReviewAdvisories(
  output: string,
  advisories: ReadonlyArray<ReviewAdvisory>,
): { text: string; delivered: boolean } {
  const messages = advisories
    .map((a) => a.message.replaceAll("{", "(").replaceAll("}", ")"))
    .filter((message) => message.length > 0)
  if (messages.length === 0) return { text: output, delivered: false }
  const parsed = parseOutcomeEnvelope(output)
  if (parsed.ok) {
    if (parsed.value.status === "cancelled") return { text: output, delivered: false }
    const envelope = JSON.parse(output) as Record<string, unknown>
    envelope.review_advisories = messages
    return { text: JSON.stringify(envelope), delivered: true }
  }
  if (output.startsWith("Error:")) return { text: output, delivered: false }
  return { text: `${output}\n[review-model-advisory: ${messages.join("; ")}]`, delivered: true }
}
