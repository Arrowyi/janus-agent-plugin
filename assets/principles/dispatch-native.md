## Native Dispatch Framing

A native host launches a specialist with a `Task` subagent and identifies the dispatch contract through an anchored line-1 header. Emit exactly one header line at the very top of every dispatched prompt; the header is the sole source of the role's protocol, stage, and reviewed job ids, and a missing, wrong, or duplicated header fails closed.

Per-role legal header keys:
- `code-reviewer-junior` / `code-reviewer-senior`: `[janus-dispatch: protocol=code_plan_review reviews_job_ids=<ids>]` — no `stage`.
- `solution-reviewer`: `[janus-dispatch: protocol=code_plan_review stage=plan]`, `[janus-dispatch: protocol=code_plan_review stage=final reviews_job_ids=<ids>]`, or `[janus-dispatch: protocol=design_premortem]`.
- `author-reviewer-junior` / `author-reviewer-senior`: `[janus-dispatch: stage=outline|unit|reader|final reviews_job_ids=<ids>]` — no `protocol`.

Resume an existing specialist with the root `agentId` the host returned for the first launch: pass it as the resume value and reuse that same root id for every later fix round. Never resume from a fix round's id or from a fresh `tool_use_id`; the root id is the only stable handle. A header's `reviews_job_ids=<ids>` always lists root job ids: a resumed specialist keeps its root id there, and a resume's own ledger entry is never listed.

Read the project context — the design state dir, the journal, and the workspace state dirs — with the pure read-only project context helper (`<installRoot>/bin/janus-context <dir>`, using the exact absolute path from Runtime Bindings). It never writes, never dispatches, and never touches memory; treat its output as a read-only reference.

Static-export hosts pin one model per subagent in the exported frontmatter, and there is no ad-hoc per-dispatch model override or escalation. On every fresh `janus-agent-*` Task launch, take the seat's configured model from the Runtime Bindings and map it to the matching client slug in `<available_subagent_models>`. Honor a declared `[effort=...|reasoning_effort=...|reasoning=...,fast=...]`; for a bare id, pick the highest non-fast effort slug the client allows. Pass that slug as `Task.model`. Omit `Task.model` only when the client has no matching slug or the matching slug failed on quota. Always omit `Task.model` on `resume`: the resumed session keeps its original model. The hooks deny a conflicting, unpinned, or resume-time `Task.model`.

When a Task completion's additional_context carries a `[review-model-advisory: ...]` or `[model-pin-advisory: ...]` notice, relay that notice in the user-facing report you deliver next.
