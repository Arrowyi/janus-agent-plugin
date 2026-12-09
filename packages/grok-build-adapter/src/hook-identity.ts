/**
 * Journal identity — the single owner of "is this body evidence for this job?".
 *
 * `journal-grok/<projectId>/` holds two disjoint namespaces, told apart by the
 * file name alone:
 *
 * - ROOT journals `<agentId>.jsonl` (native agent ids). Each carries exactly one
 *   authoritative, non-continuation JobSpec whose `parent_id` is its own job id.
 * - CONTINUATION journals `<sha256(tool_use_id)>.jsonl` (64 lowercase hex). Each
 *   carries exactly one continuation JobSpec recording ONE resumed root:
 *   `parent_id`, `continued_from` and `session_id` all name it.
 *
 * A body is evidence only inside its own namespace and only when it is
 * internally consistent. Every reader, publisher, promoter and releaser of
 * journal bytes decides through these pure predicates, so no path can accept a
 * shape another path would refuse:
 *
 * - a continuation spec stored under a root name is not that root's evidence
 *   (it would hand another root's model chain to the resume drift check);
 * - a continuation whose three root references disagree names no single root;
 * - an existing journal satisfies a publish only when it records the SAME
 *   intended job ({@link specBindingProblem}), never merely "some spec".
 */
import type { JobSpec, JournalRecord } from "@janus-agent/agent-runtime"

const CONTINUATION_JOURNAL_NAME = /^[0-9a-f]{64}$/

/** True when `jobID` lies in the continuation namespace (`sha256(tool_use_id)` hex). */
export function isContinuationJournalName(jobID: string): boolean {
  return CONTINUATION_JOURNAL_NAME.test(jobID)
}

/** Every JobSpec record of a body, in order. */
export function jobSpecRecords(records: readonly JournalRecord[]): JobSpec[] {
  return records.filter((record): record is JobSpec => record.kind === "job-spec")
}

/** True when the spec carries any continuation marker. */
export function isContinuationSpec(spec: JobSpec): boolean {
  return spec.continued_from !== undefined || spec.session_id !== undefined
}

/**
 * Internal consistency of a continuation spec: both markers present and naming
 * the same root as `parent_id` (the runner records `parent_id` = the resumed
 * agent id, `continued_from` = `session_id` = the resume target).
 */
export function continuationSpecProblem(spec: JobSpec): string | undefined {
  const { continued_from: continuedFrom, session_id: sessionID, parent_id: parentID } = spec
  if (continuedFrom === undefined || sessionID === undefined) {
    return "a continuation JobSpec must carry both continued_from and session_id"
  }
  if (continuedFrom !== sessionID || continuedFrom !== parentID) {
    return (
      `the continuation names ${continuedFrom} (continued_from), ${sessionID} (session_id) and ` +
      `${parentID} (parent_id), which are not one resumed root`
    )
  }
  return undefined
}

/**
 * Invariant (I) — CANONICAL IDENTITY of a ROOT journal: `<rootID>.jsonl` is the
 * root's authoritative evidence only when it carries EXACTLY ONE JobSpec, that
 * spec is not a continuation, and it names `rootID` as its own job root. A
 * schema-valid spec of another root, a continuation spec, or several specs is
 * not evidence for this root, whatever its shape.
 */
export function canonicalRootProblem(records: readonly JournalRecord[], rootID: string): string | undefined {
  if (isContinuationJournalName(rootID)) {
    return `${rootID} lies in the continuation namespace, which holds no root journal`
  }
  const specs = jobSpecRecords(records)
  if (specs.length !== 1) {
    return `the body carries ${specs.length} JobSpec records, not exactly one authoritative root spec`
  }
  const spec = specs[0] as JobSpec
  if (isContinuationSpec(spec)) {
    return "the body carries a continuation JobSpec, not the root's authoritative spec"
  }
  if (spec.parent_id !== rootID) {
    return `the body carries the JobSpec of ${spec.parent_id}, not of ${rootID}`
  }
  return undefined
}

/**
 * The authority test for a generic journal read of `jobID`, namespace-aware: an
 * empty body is honest non-evidence; otherwise exactly one JobSpec must be
 * authoritative in the namespace `jobID` lies in — a root spec naming its own
 * file's job root, or a continuation spec that is internally consistent AND
 * stored under a continuation name. A continuation spec under a root name, and
 * a root-shaped spec under a continuation name, are both refused whatever their
 * content: the namespaces are disjoint in both directions.
 */
export function journalIdentityProblem(records: readonly JournalRecord[], jobID: string): string | undefined {
  if (records.length === 0) return undefined
  const specs = jobSpecRecords(records)
  if (specs.length !== 1) return `the body carries ${specs.length} JobSpec records, not exactly one`
  const spec = specs[0] as JobSpec
  if (isContinuationSpec(spec)) {
    if (!isContinuationJournalName(jobID)) {
      return `the body carries a continuation JobSpec of ${spec.continued_from ?? spec.session_id}, which is not evidence under the root name ${jobID}`
    }
    return continuationSpecProblem(spec)
  }
  if (isContinuationJournalName(jobID)) {
    return `the body carries a root JobSpec of ${spec.parent_id}, which is not evidence under the continuation name ${jobID}`
  }
  if (spec.parent_id !== jobID) return `the body carries the JobSpec of ${spec.parent_id}, not of ${jobID}`
  return undefined
}

/**
 * Expected-resume binding for a publish that finds a spec already on disk: the
 * existing journal satisfies the publish only when it records the same job the
 * caller intends to record — the same `parent_id`, `continued_from` and
 * `session_id` — so a foreign (even internally consistent) spec under the
 * intended name can never suppress the intended write.
 */
export function specBindingProblem(existing: JobSpec, intended: JobSpec): string | undefined {
  if (
    existing.parent_id === intended.parent_id &&
    existing.continued_from === intended.continued_from &&
    existing.session_id === intended.session_id
  ) {
    return undefined
  }
  return (
    `the journal records parent ${existing.parent_id} / continued_from ${existing.continued_from ?? "none"} / ` +
    `session ${existing.session_id ?? "none"}, not the intended parent ${intended.parent_id} / ` +
    `continued_from ${intended.continued_from ?? "none"} / session ${intended.session_id ?? "none"}`
  )
}
