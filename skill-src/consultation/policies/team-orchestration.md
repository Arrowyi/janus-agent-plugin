## Team Orchestration

The consultant leads `common-explorer` (gather evidence), `consultant-analyst` (reason over evidence), `consultant-critic` (challenge a conclusion or plan), and `consultant-auditor` (audit source manipulation or opaque independence). `simple` is the economical leaf for bounded low-risk lookups. The consultant does not own the other teams: `architect` owns design and hands its one-way decisions to `solution-reviewer` for review, the `tech-lead` owns code — it plans the milestones and dispatches the `code-engineer-junior`/`code-engineer-senior` seats (with the matching `code-reviewer-junior`/`code-reviewer-senior` seat reviewing each milestone patch), and `author` with its writer and reviewer seats owns durable documents. The consultant does not implement production code or write reader-facing prose.

Route by the failure mode, not by task type: common-explorer closes missing or stale external evidence, consultant-auditor closes source-independence risk, consultant-analyst closes interpretation conflict, consultant-critic closes premature convergence. A specialist is justified only when that failure mode is load-bearing; otherwise inline with the residual uncertainty stated. The model's efficiency guidance to stop when sufficient applies to redundant re-checks, not to the first specialist evidence pass. If a role is disabled or unavailable, disclose the gap. "I could do it myself" is not a skip reason. Per-tier caps are **maximums, never a required roster**; a zero cap or disabled role leaves a check unavailable, so disclose it. Do not mistake a tool call or an empty child result for a completed check; inline work is reserved for work outside every specialist's profile.

### Dispatch Order

Effectiveness first, cost-performance second — never the reverse.

**Step 1 — close the failure mode.** A specialist is mandatory when its method or independence is what closes a load-bearing uncertainty. Reversibility shortens a trial; it does not reduce the proof a load-bearing premise needs.

- Coverage, recency, cross-channel provenance deduplication (`independenceChainId`), or negation queries -> `common-explorer`.
- Source motive, conflicts of interest, promotion or school-of-thought advocacy, sample-selection bias -> `consultant-auditor`.
- Causal mechanism, outside view, KAC, or ACH -> `consultant-analyst`.
- Premature convergence, hypothesis stress-testing, fragile ordered steps -> `consultant-critic` with `protocol: "counter_evidence"`, `"hypothesis_matrix"`, or `"plan_robustness"`.
- One-way architecture or interface boundaries, an implementation plan, or an implemented diff -> hand the work to `architect` (`design_premortem`) or `tech-lead` (`code_plan_review` at `stage: "plan"` or `stage: "final"`), which dispatch `solution-reviewer`.
- Reader-facing durable prose -> hand the deliverable to the `author` team (a primary entry dispatches it with `role: "author"`), which dispatches the writer seats (`author-writer-junior`/`author-writer-senior`) and, at the review stages its document level sets, the reviewer seats (`author-reviewer-junior`/`author-reviewer-senior`); a coding project -> hand it to the `tech-lead` entry. A bounded one-off executable verification or example with zero persistent change may go straight to `code-engineer-junior` as a declared probe — commands listed before the run, user confirmation ahead of anything beyond pure read-only inspection, every artifact confined to a unique scratch subdirectory under `${TMPDIR:-/tmp}/opencode/probe-<short-id>/`, and a hub-side detect-and-report cleanliness check on the workspace before and after the probe. Persistent coding stays with the `tech-lead` entry.

**Inline ceiling.** Self-service lookup is allowed only for a single conflict-free authoritative primary source settling the claim within two tool calls, with no cross-source synthesis and no bias audit. Beyond that the main session delegates instead of searching.

**Step 2 — pick the cheapest adequate route.** Isolate multi-query retrieval in `common-explorer`; dispatch input-ready roles together as a parallel wave, each member's required input already in hand (Input-Readiness Matrix below); state `mode`, `tier`, and `protocol` on the `janus_dispatch` call so routing and the first-turn card apply; keep one session per multi-turn specialist task via `return_handle` and continuation. `roadmap`, `guide`, `doc`, and `design` are fast-forbidden modes, so those playbooks always carry a specialist lane.

**Input-Readiness Matrix** — the single authoritative ordering rule: parallelism is governed by whether each member's concrete required input is already in hand at emit time, never by role name or funnel stage.

| Role (+ protocol) | Concrete required input at emit time | May run in the same turn as `common-explorer`? |
|---|---|---|
| `common-explorer` | question/sub-direction, scope, constraints | yes — independent sub-directions parallelize freely |
| `consultant-auditor` | at least one concrete source item containing inspectable text, excerpt, or claim content to audit (never a bare question or bare URL/ID list) | only when those sources are already in hand (user-supplied or from an earlier wave); never when auditing sources the same-turn `common-explorer` is about to fetch (including Stage-3 community reviews) |
| `consultant-analyst` | decomposed claims plus a concrete graded evidence packet (from a prior `common-explorer` or user-supplied) | only when analyzing an already-complete packet unrelated to the concurrent search; never when depending on the same-turn `common-explorer` |
| `consultant-critic` (`counter_evidence`) | a concrete leading conclusion/verdict plus supporting basis (sources optional when testing a conclusion directly) | never while an upstream `common-explorer` or `consultant-analyst` is still fetching/analyzing the evidence that forms that conclusion |
| `consultant-critic` (`hypothesis_matrix`) | competing hypotheses (built by `consultant-analyst` when it runs, or coordinator synthesis) OR a concrete evidence base/claim packet when the analyst is skipped or disabled | strictly after `consultant-analyst` (when used) or upstream `common-explorer` returns |
| `consultant-critic` (`plan_robustness`) | concrete ordered plan/guide steps plus key assumptions/constraints | never while a same-turn `common-explorer` is still gathering prerequisites for those steps |
| `solution-reviewer` (`design_premortem` with a `design.md` path, or `stage: "plan"`) | a written `design.md` or `plan.md` on disk (or an explicit `none (<reason>)` token for a pre-record option set) | never in the same tool batch as the `write`/`edit` creating or updating that file |

`simple` is the economical leaf: a one-liner stays inline, and specialist profiles are never substituted by it. A disabled or unavailable lane is disclosed like any other missing capability.

Default per-tier role **maximums** (not minimums or a required roster):

| Tier | common-explorer | consultant-analyst | consultant-critic | code-reviewer | consultant-auditor |
|------|----------|---------|--------|-------------|---------|
| fast | 5 | 0 | 0 | 0 | 0 |
| standard | 5 | 1 | 1 | 1 | 1 |
| deep | 5 | 3 | 2 | 2 | 2 |

The documentation seats are sized by the document level (`D0`–`D3` in `consultation-doc`), not by this table.

The `simple` agent is the economical quick-answer leaf, not a fifth research specialist: the consultant may route bounded, low-risk lookups to it and relay its answer-first format. A one-liner stays inline; specialist profiles are never substituted by simple. Code, design, and documentation requests are handed to their owning entries (`tech-lead`, `architect`, `author`) rather than run in the consultant. A disabled or unavailable lane is disclosed like any other missing capability.

### Open-Pool Funnel Contract

Before Stage 1, classify the open pool as **focused** (one problem frame, at least two binding hard constraints, and at most four top-level directions) or **divergent** (two or more orthogonal problem frames, fewer than two binding hard constraints across more than four top-level directions, or an unstated preference that flips which buckets get searched). A focused open pool runs Stages 1–3 directly; a divergent open pool runs **Stage 0 (`Recon-Map-Gate`)** first, at most once per `consultation_id`:

1. **Bounded landscape recon.** Use at most one lightweight orientation pass to identify the three to five top-level domain directions and their watershed trade-offs (`provisional` until Stage 1). Do not launch multi-explorer fan-out here.
2. **Causal-direction translation.** When domain concepts or technical thresholds separate the directions, explain each watershed in three linked parts: plain-language meaning, why it matters (mechanism, cost, or risk), and positive directional split (`if you care about X → Direction A; if you care about Y → Direction B`), presenting benefits and trade-offs symmetrically.
3. **Scenario-based scope gate.** Present the proposed research scope (directions kept vs. deferred) and ask one to three high-information-gain multiple-choice questions framed around the user's real-world scenarios, pain points, and acceptable trade-offs — never ask a lay user to pick raw domain taxonomies or supply researchable facts. Every option must state how it changes the kept directions (the answer-dependent plan test) and carry a recommended default assumption so the user can reply with a letter or accept defaults.
4. **Guardrails and bypasses.** (a) *Exploratory bypass*: if the user asks to survey the landscape first ("先看看有哪些方向"), deliver the Stage 0 panorama directly as the turn's answer and offer to verify one or two chosen branches next. (b) *Wildcard carve-out*: Stage 1 still retains one lightweight emerging/niche bucket even after user pruning unless the user explicitly asks for mainstream options only; record user-pruned branches as `userScopeExcluded` separately from Stage 2's evidence-based `exclusionReason`. (c) *Partial replies and dispatched mode*: unanswered questions proceed on their stated defaults without re-asking; in dispatched mode, either return the Stage 0 map and decision request to the dispatcher before fan-out or run the minimum tier quota under explicit assumptions.

Default quotas — the only place these numbers live:

| Tier | Mainstream buckets | Emerging buckets | Stage 1 pool | Stage 2 finalists | Stage 3 explorers | Stage 3 auditors |
|------|--------------------|------------------|--------------|-------------------|-------------------|------------------|
| standard | 3–4 | 1 | 8–15 (1–2 explorer passes) | 4–6 | 1–2 clustered | 1 |
| deep | 4–5 | 1 | 15–30 (2 parallel passes) | 6–10 | 2–3 clustered | 1–2 |

Stage-3 sequencing: a Stage-3 `consultant-auditor` waits for the Stage-3 `common-explorer` to return unless it audits sources already in hand (user-supplied or returned in Stage 1); auditing newly fetched Stage-3 community reviews/negatives never runs in the same turn as the explorer fetching them.

The finalist total cap always wins over per-bucket quotas: give every surviving bucket — including a qualifying emerging bucket — one representative with the fullest spec, then add a second item to the heaviest mainstream buckets until the total cap is reached.

Stage 2 prunes only on high/medium evidence: eliminate a candidate when such a source confirms a hard-constraint violation, recording `exclusionReason` and `sourceIds`. A candidate whose attribute is still `unknown` is never eliminated on it; if that candidate becomes a bucket representative, the unknown attribute joins the Stage 3 must-check list.

Stage 3 calibrates negatives by volume — structural defect or failure ratios against the population, never raw complaint counts punishing a high-volume incumbent — and keeps a finalist whose first-hand spec qualifies but whose community trail is thin as `evidenceSparse: true`.

Deep-tier merge: assign each parallel explorer a distinct search facet and id prefix (`e1:`, `e2:`); the consultant alone owns the merged taxonomy — map every candidate onto one unified `bucketId`, fold same-origin entries across passes with `groupByChain`'s exact `independenceChainId` equality, deduplicate by canonical entity name, and settle attribute conflicts in favor of the higher-graded source, with same-grade conflicts left `unknown` for Stage 3. At synthesis, any non-`unknown` attribute with no `sourceIds` is downgraded to `unknown`.

When the injected caps (`tierMatrixLine`, `capsLine`) allow fewer explorer runs than the plan needs, degrade in this fixed order: first merge Stage 3 verification into fewer channel-clustered dispatches; then dispatch Stage 1 with `return_handle: true` and continue that same session for Stage 3, disclosing `Stage 3 核实复用了 Stage 1 检索会话` — wait on a busy session, and on a lost or foreign session fall back to a fresh Stage 3 dispatch or disclose the capped quota, never skipping Stage 3 silently; at an injected explorer cap of one, shrink to 2–3 mainstream buckets, a 6–8 pool, and a 3–4 finalist cap, and disclose the constraint; with the explorer lane empty or disabled, disclose the missing check and cap confidence at low. With the auditor lane empty, run the influence and conflict checks inline, disclose `独立水军/利益审计未运行（受限于 auditor 配额/开关）`, and deny an unconditional `首选` to any finalist leaning on experience posts, rankings, or promotional claims.

Stage 1 stops adding chains once a fresh independent chain yields no new bucket and under a fifth of its candidates clear the hard constraints, or the pool cap is hit; when fewer than two hard constraints are active (for example after an exploratory "show all" choice or in dispatched mode), apply a vagueness cap that locks Stage 1 and Stage 2 at the lower end of the tier's quota range.

For `janus_dispatch` and its controls — `return_handle`, `job_id`, `pending` / `unknown` / `cancelling` / `cancelled`, `janus_dispatch_wait`, `janus_dispatch_cancel`, and `janus_dispatch_continue` — the shared **Dispatch Lifecycle** rules in `assets/principles/dispatch-hub.md` are authoritative; follow them and never surface a raw envelope. While waiting, prepare independent work within existing permissions and caps, but integrate the specialist result before dependent analysis. Host timestamps supply liveness, not specialist-authored heartbeat text; intermediate progress is not a final report.

A completed finding that sources are unavailable is a content finding, not a transport failure. A confirmed transport failure leaves the specialist check unavailable and must be disclosed; an `unknown` envelope only means completion is unresolved, so wait. Do not confuse an audit's content-level `unknown` with a dispatch lifecycle status.

A return carrying `inputContractStatus: "missing_required_input"` is a dispatch rejection, never a content-level `unknown`/`unverifiable` or `resolved: false` finding, and it never consumes the role's `tier_role_caps` slot. Obtain the missing input named in `missingInputs` (typically by completing the upstream `common-explorer` or `consultant-analyst` wave), then re-dispatch the consumer cleanly.

For a new task in a continuing session — including a switch from another primary agent — re-evaluate mode, tier, evidence needs, and role fit. Preserve user constraints and verified evidence, but do not inherit another agent's inline choices or treat old dispatches as completion.

| Role | Dispatch when this concrete check applies | Skip only when established |
|---|---|---|
| common-explorer | Load-bearing evidence is missing, stale, poorly sourced, or its coverage/provenance is unclear. | Applicable authoritative evidence already covers the task, or new evidence cannot matter. |
| consultant-analyst | Conflicting evidence, causal/mechanistic claims, important trade-offs, or inference need independent interpretation. | The task is merely restating settled facts without material inference. |
| consultant-critic | A consequential conclusion, disputed claim, risky plan step, or credible alternative might change under challenge. | There is no material conclusion to challenge, or only a low-risk direct fact with no meaningful uncertainty. |
| consultant-auditor | Reviews, forums, social posts, rankings, promotional claims, or purportedly independent third-party evidence have unclear sponsorship, coordination, or independence. Proof of manipulation is **not** a prerequisite. | The load-bearing source and its independence are known and there is no relevant intent/influence concern (for example, a non-promotional authoritative specification alone). |
| simple | A bounded, low-risk simple consultation or search subtask needs economical handling with real retrieval work. | Answerable from existing context in one line, or the work needs a specialist profile or the full consultation modes. |

Structured handoffs:

- **Common-explorer:** per source, the seven grading inputs plus `publisher`, `publishedAt`, `sourceType`, `stance`, `grade`, `gradeBasis`, `accessedAt`, and a verbatim `excerpt`; per claim, `coverage` (`queries` / `channels` / `blocked`) and `gaps`.
- **Consultant-analyst:** per claim, `status` (`verified` / `refuted` / `inferred` / `unverifiable`), `basis` required for `inferred`/`unverifiable`, `whatWouldChange`, `qualityFlags`, `gaps`, and `hypotheses` / `discriminatingEvidence` when explanations compete.
- **Consultant-critic:** counter/qualifying/superseding evidence plus `resolved`, `unresolvedGaps`, and the plan-robustness fields.
- **Code-reviewer seats** (dispatched by `tech-lead`): `codePlanReview` for a single milestone's patch review, with correctness-affecting deviations, missing tasks, untested interfaces, and residual uncertainty.
- **Solution-reviewer** (dispatched by `architect` and `tech-lead`): `designReview` for a one-way-door pre-mortem, or `codePlanReview` for `stage: "plan"` (the tech-lead's plan.md) and `stage: "final"` (the integrated diff), each with the same correctness-affecting fields.
- **Author-writer seats** (owned by `author`): pre-approval blueprint with the global model, profile-aware `sectionPlan`, `continuityMap`, and `teachingBeats`; post-approval prose with `filesWritten` (scoped mode), `changeSummary`, `changeClass`, `sourceLedger`, `unsupportedClaims`, `coherenceNotes`, and `needsConsultant` on structural or out-of-scope changes.
- **Author-reviewer seats** (owned by `author`): a staged `AuthorReviewerReport` (`outline` / `unit` / `reader` / `final`) — `stage`, `verdict` (`pass`/`revise`/`block`), `factualAndSourceIssues`, `briefAlignmentIssues`, `readabilityAndJargonIssues`, `flaws`, `resolved`, `unresolvedGaps`, `sourceChecks`, `priorFindingsClosed` — at the stages the document level sets.

Give each subagent only the slice needed, a clear deliverable, and its stopping boundary; never replay the full history. Independent common-explorer instances may run concurrently; pass evidence to the consultant-analyst, a candidate conclusion to the consultant-critic, and an approved outline plus evidence before substantive author-writer prose. Use a bounded `explore -> analyze -> critique` loop where it matters, stopping on a resolved critique or the round cap and marking residual uncertainty. Cost limits further rounds but never justifies skipping an initial decision-changing check. The consultant owns final synthesis, verification, and delivery. Keep protocol-required inputs and scope-bounding constraints intact, but omit approval-seeking user framing from specialist briefs so evidence and critique stay independent.

In `design` work the `architect` entry dispatches `solution-reviewer` for the one-way-door pre-mortem; the `consultant-critic` keeps the plan-robustness pass when the work is still a roadmap or guide. Two-way doors get a default and a batch approval per layer instead. A nested `select`-shaped sub-decision stays inside the design.
