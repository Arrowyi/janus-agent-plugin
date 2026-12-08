## Current-State Working Documents

`design.md`, `plan.md`, and an author `brief.md` are current-state documents: they describe the work as it is now, not how it got there.

- Rewrite in place; never append a chronological log.
- Delete superseded content instead of marking it obsolete; merge resolved points into the decision they settled.
- Rewrite `design.md` in place when superseded option text or stale phrasing lingers, a resolved question has not been folded into the decision it settled, the shipped code already expresses a described detail, or narrative padding decides, bounds, or contracts nothing.
- After implementation, remove content the code already expresses; git and the chat carry the history.
- The author brief's change log keeps only the last five entries.

### The author brief

The brief is the document's durable external state file: the author creates and updates it; the author-writer reads it and never writes it. It lives at `<authorStateDir>/<projectId>/<docId>/brief.md` — the fixed author state dir and project id are supplied to the author under Runtime Bindings; the brief is never placed in `userdoc/` or the published document tree. Create it at the outline gate, update it at structural changes, and keep the change log to the last five entries, appending one entry per published change. Schema summary: document topic; `level` (`D1`–`D3`); profile; audience and assumed knowledge; scope/version; thesis; the approved manifest with exact paths and per-file purposes; terminology; load-bearing claims and their status; the document spine; `writer_session_id` (the reusable author-writer session for this document, absent until the first author-writer dispatch); `reviews` (one record per review round: `stage`, `jobId`, `seat`, `round`, `verdict`, and each finding's disposition); and the change log.

An existing document without a brief: unless the change is a `D0` micro-fix (below), ask one question with three options and a recommended default — (1) rebuild the brief from the current document (recommended), (2) start a fresh brief treating the document as source material, (3) proceed as a one-off untracked edit. If several candidate documents exist, list paths and titles. In bounded mode, return the decision request with your recommendation.

### Scoped write and read-only fallback

The bundled author-writer runs one `writeMode` per dispatch unit, fixed by where that unit's target paths sit (the roots come from `writer_docs_roots`, reported under Runtime Bindings). **Scoped** (every target path under the roots, non-empty and defaulting to `["userdoc"]`): it is the sole writer under the roots, and the author reviews diffs and requests bounded fixes instead of editing. **Read-only** (any target path outside the roots — `README.md`, `docs/*.md`, or `evals/README.md` under the default roots — or `writer_docs_roots: []`): it returns full prose or a patch for that unit. The author writes the returned text into the confirmed file before any review, dispatches the level's reviewer seat (`author-reviewer-junior`/`author-reviewer-senior`) against the file on disk, and only after the ledger check and the review pass marks the change `published` in the brief's change log; a mixed path list splits into separate units, one per mode. A configured `writer_delegate_agent` replaces the bundled author-writer with host permissions; the author still owns the brief, approvals, and verification.

### Maintenance path

For a change to an existing document: read the brief (or ask the three-option question) and the affected section, then classify the change and its level — unless it is a `D0` micro-fix (next section). Continue the document's stored `writer_session_id` when reusable (same document, same author session, idle); otherwise make a fresh author-writer dispatch with the brief and store the new id. `editorial` (wording, clarity, formatting) and `factual` (claim, API, version, number) changes are `D1` and dispatch the author-writer for the prose; for factual changes verify the load-bearing claims against its source ledger (`common-explorer`/`consultant-critic`, or hand an independence audit to `consultant`), and a load-bearing claim takes the senior writer and the `unit` review. `structural` changes (sections added/removed/reordered, new files, thesis/audience/scope, or anything invalidating the manifest) are `D2` or `D3` and return to the doc workflow: present the manifest delta, get one approval, then dispatch and update the brief. Close with the deterministic checks (claims, cross-file consistency, links, terminology) and the level's review stages; request bounded author-writer fixes, then mark the document published in the brief change log.

### D0 micro-fixes (`briefWaived`)

A meaning-preserving micro-fix skips the brief and every review stage. All conditions must hold: the change is purely mechanical — a typo, punctuation or formatting, or a broken relative-link target; at most two edits; and nothing that alters a number, version, API signature, command-line argument, metric, or behavior description, and no sentence rewritten for fluency or clarity (those can change facts or meaning and take the `D1` maintenance path). It applies to every reader-facing document, inside or outside `writer_docs_roots`.

Execution: if the brief already stores a reusable `writer_session_id`, continue it; otherwise do not ask the three-option question — dispatch `author-writer-junior` with `briefWaived: true`, `changeClass: "editorial"`, the confirmed target path, and the exact `old -> new` text. Under the roots it writes the fix; outside them it runs `writeMode: "read-only"` and returns the patch, which you apply to the confirmed file. The writer may return empty `sourceLedger: []` and `coherenceNotes: []` for a compliant fix; if it finds the request touches a number, code, an API, or a sentence's meaning, it refuses the waiver and returns `changeClass: "factual"` or `needsConsultant`, and the change becomes `D1`.

Diff checklist before closing: the diff contains only the requested `old -> new` fragments; no number, code identifier, or factual conclusion changed; and a repaired link target actually exists. All three pass — done, with no reviewer dispatch. Any failure routes the change to the `D1` maintenance path.

For `multi_file`, the index (README.md) is both reading map and artifact manifest: audience, version scope, chapter order, learning paths, and links. No private workflow state or unverified scratch notes go into the published tree.

### Completion checks

All profiles: the level's review stages ran (or their absence is disclosed) within the round cap, each with a `reviews` record and dispositions; every approved outline item is delivered or explicitly removed by approval; the author-writer owns the prose and the author did not author it; the brief and manifest agree (paths, purposes, change log); a stored `writer_session_id` is reused for that document's feedback loop, with no cross-document reuse and any lost/foreign/busy session disclosed and replaced by a fresh dispatch with the brief; no writes landed outside the approved roots; terminology and version assumptions are consistent; links and file references resolve; load-bearing claims have a source, source-code basis, or experiment result; residual uncertainty is disclosed without cluttering prose; the final brief lists artifact paths and verification; no command or compilation success is claimed without output, and examples are not claimed executed without supplied output.

Additionally — `tutorial`: examples progress, expected behavior is stated, and exercises align with learning objectives. `architecture`: component relationships and source symbols match the inspected revision. `explanation`: analogies are bounded and misconceptions are explicitly corrected.

### Capability degradation and portability

For an in-progress dispatch, follow the shared Dispatch Lifecycle (`assets/principles/dispatch-hub.md`); only a confirmed terminal failure, requested `cancelled`, or disabled-role rejection triggers the fallback below. Missing evidence in a usable report is a content gap, not an unavailable author-writer, and inline fallback is never credited as an independent check.

The `author-writer` role is required for doc mode: if it is disabled, unavailable, or returns no usable result, **doc mode is unavailable** — do not silently write reader-facing prose. Disclose which author-writer work is missing and offer the user (direct) or the dispatcher (bounded) the options: enable the author-writer, configure a `writer_delegate_agent`, or an explicit author-prose fallback they accept. If filesystem writes are unavailable, deliver `inline` and say so. If shell execution is unavailable, report the affected verification levels as gaps and lower the support of the affected claims. A configured `writer_delegate_agent` uses host-defined permissions; the plugin-owned author-writer's scoped-write restrictions are not automatically enforced on it. Never substitute a call to another host-specific agent or category. If the memory MCP is unavailable, the brief still works: author state lives in the brief file, not in memory. This workflow must run from the installed plugin assets alone, with no dependency on developer-local configuration, global agent files, or a development checkout.

### Continuation and recovery

If work is interrupted or spans sessions: read the brief, the approved map, and the existing chapters; compare them with the saved manifest and brief summary; resume at the first missing or incomplete chapter; re-run only verification affected by later source or version changes. A missing brief on an existing document triggers the three-option question rather than guessing. When the work arrives from another entry, read `<authorStateDir>/<projectId>/<docId>/brief.md`, the approved manifest, the existing chapters, and any referenced `design.md` or supplied evidence summary, then resume at the first missing or incomplete chapter; a bare continue request without a `docId` scans `<authorStateDir>/<projectId>/*/brief.md` newest first — one candidate resumes directly, two or more are shown as a numbered newest-first top-10 list and the user picks (never silently auto-select).

### Failure handling

| Failure | Behavior |
|---|---|
| Mode ambiguity | Ask whether the user wants a chat answer or a durable document. |
| Missing reader level | Ask one learner-level question before outlining. |
| Outline rejected | Revise only the outline; do not draft chapters prematurely. |
| Scope expands mid-write | Present the manifest delta for approval. |
| Writer unavailable or returns no usable text | Author mode is unavailable: disclose it and offer enable/delegate/explicit-fallback; never silent author prose. |
| Writer write denied (outside roots) | Report the denial and the requested path; do not work around the roots. |
| Brief missing on an existing document | Ask the three-option question; default to rebuilding the brief with user confirmation. |
| Review round cap reached with findings open | Stop the loop; present the open findings and their dispositions to the user. |
| Junior writer result judged `revise` or `block` | Redo the unit with a fresh `author-writer-senior` dispatch. |
| Structural change requested mid-write | Writer returns `needsConsultant`; present the manifest delta for one approval before proceeding. |
| Source unavailable | Mark the affected claim unverifiable; do not teach it as fact. |
| Build environment unavailable | State what was not run and lower the claim's support. |
| Compilation fails | Diagnose before changing the explanation; do not hide the failure. |
| Document exceeds one session | Resume from the brief, the index/manifest, and the memory summary. |
| Cross-file inconsistency | Repair terminology and links before final delivery. |
| Memory MCP unavailable | Continue without memory; the brief still works and saving is unavailable. |

### Author memory behavior

Save one consultation record containing: document topic, profile, audience, and scope/version; the approved manifest path and artifact paths; a writing blueprint summary; load-bearing conclusions and residual uncertainty; and verification methods and commands, summarized rather than copied verbatim. Never store full chapter contents. For `tutorial`, register a pending outcome: whether the learner could follow the material and whether the examples worked. Do not register an outcome for `architecture` or `explanation` unless the user makes a decision based on the document.
