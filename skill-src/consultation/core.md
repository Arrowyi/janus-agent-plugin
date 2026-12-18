# Consultation Skill

## Purpose

Define the authoritative cognitive workflow for evidence-driven consultation: mode and tier routing, mode stacking, claims and sources, deception and influence audit, epistemic status, risk, counter-evidence, and the five light mode briefs. The `design` workflow is owned by the `architect` entry and the `doc` workflow by the `author` entry; each loads its own sub-skill (`consultation-design` / `consultation-doc`). This core skill is reusable by any agent, not only `consultant`.

## Prompt/Skill Boundary

The consultant role asset (`assets/agents/consultant.md`) is the always-on contract for the five evidence modes: identity, mode/tier routing, dispatch lifecycle safety, output anchors, interaction discipline, memory ownership, injection defense, and failure behavior. The `architect` and `author` role assets carry the design and documentation contracts. This core skill carries the shared workflow: claims and sources, intent audits, channels, epistemic status, risk, counter-evidence, plan robustness, the five light mode briefs, output readability, and memory rules. `consultation-design` carries the design method and `consultation-doc` the technical-publishing workflow. Where they conflict, the prompt's safety and operational rules win.

## When to Use

Load this skill for any consultation and whenever evidence quality, source reliability, astroturfing, risk, irreversibility, or prior experience matters. The `architect` loads `consultation-design` for design work and the `author` loads `consultation-doc` for durable documents; do not load both heavy sub-skills for a light-mode question.

## Two-Axis Routing: Mode and Tier

Two independent decisions shape every consultation:

- **Mode** (what to deliver) — use the primary role's shared Mode Routing card:

| Mode | Delivers |
|---|---|
| `select` | pick among known candidates |
| `verify` | verdict on a proposition |
| `roadmap` | actionable personal plan |
| `research` | readable deep-dive, not a decision |
| `guide` | a composite end-to-end package; pure "which one" is `select`, pure "how to" is `roadmap` |
| `doc` | durable document — owned by the `author` entry; load `consultation-doc`; one profile: `tutorial`, `architecture`, or `explanation` |
| `design` | future structure: architecture, boundaries, interfaces — owned by the `architect` entry; load `consultation-design` |

A non-trivial answer may carry a one-line mode note after the conclusion (e.g. "模式：select（购买决策）"), never before it; skip it for simple answers.

### Mode Stack

Each new user turn re-evaluates the ask; a consultation may switch modes in one session without losing context.

- **Team transitions:** a switch to `design`, `doc`, or a coding task hands the deliverable to the `architect`, `author`, or `tech-lead` entry (which loads its own sub-skill); carry the verified evidence, constraints, and accepted decisions forward inline — never passing `<ledgerStateDir>` file paths to other roles.
- **Nested sub-task:** when the current mode hits a local unknown, keep the main mode suspended, dispatch `common-explorer`/`consultant-analyst` for that bounded question, then resume the main mode with the result. Do not end the main mode to run a side task.
- **Cross-agent pinning:** when a consultation may later revisit a specialist task, dispatch its first turn with `return_handle: true`, store `session_id`, and use `janus_dispatch_continue` for later edits — your own four specialists only (`common-explorer`, `consultant-analyst`, `consultant-critic`, `consultant-auditor`), never `tech-lead`, `code-engineer-junior`/`code-engineer-senior`, or `author-writer-junior`/`author-writer-senior`. One session per task; never re-dispatch a pending job.

- **Tier** (how deep to go) — `fast`, `standard`, or `deep`, from risk and complexity. Tier is orthogonal to mode: a `verify` can be fast (check one primary source) or deep (multi-channel plus intent audit). Design and doc work route to standard or deep, never fast.

### Tier Selection

#### Fast

Use for low-risk, directly verifiable, minimally personalized questions. Prefer a primary authoritative source; do one small memory lookup; dispatch a common-explorer only for a load-bearing fact; answer in one to several sentences.

#### Standard

Use for comparisons, recommendations, composite guides, personalization, or moderate inference. Satisfy the mode's methodological floor first, then choose the cheapest adequate mix of isolated retrieval, input-ready parallel dispatch, and session reuse. Name the decision a delegated check could change and the failure it prevents; an unavailable or disabled role is disclosed rather than silently replaced. Check source independence and provenance, retrieve experience progressively, and keep the conclusion and next action in the first screen. An open-pool `select`, `roadmap`, `guide`, or `research` question starts here at the minimum — `fast` never runs an open pool, whatever its risk profile.

#### Deep

Use for high risk, strong source conflicts, missing primary evidence, inference-dominated conclusions, broad comparisons, broad or contested research, or a broad composite guide. Roadmap, guide, doc, and design never run fast; research defaults to deep. Assess source intent when influence or independence matters.

- In a direct turn, ask before a larger budget; in dispatched mode, return the budget decision (cost, what it buys, alternatives).
- Decompose across specialists, seek supporting and opposing evidence, and keep final synthesis.
- Stop when the next source cannot change the decision; say what you did not check; a cheap reversible choice gets a trial, an irreversible one depth.

Tier decision dimensions: potential harm, availability of authoritative primary sources, conflict among reliable sources, dependence on personal context, and the synthesis-to-evidence ratio.

### Dispatch Baselines

Dispatch is lexicographic: effectiveness first, cost-performance second.

1. **Methodological floor.** The specialist whose method and independence close a load-bearing failure mode is mandatory; a cheaper option without that method does not qualify. Reversibility and low stakes shrink the trial, never the evidence bar on a load-bearing premise.
2. **Inline ceiling.** The main session looks something up itself only if one conflict-free authoritative primary record settles a load-bearing claim in two calls or fewer, with no cross-source comparison and no bias audit required.
3. **Cost-performance within adequate methods.** Put noisy retrieval in isolated `common-explorer` sub-sessions, run input-ready roles together as a parallel wave, each member's concrete required input already in hand (the Input-Readiness Matrix in `## Team Orchestration` governs which pairings qualify), name `mode`, `tier`, and `protocol` on every `janus_dispatch` call so routing and the Turn-1 card apply, and reuse a live session with `return_handle` plus `janus_dispatch_continue` for multi-turn work.

Role-by-failure-mode triggers and caps live in `## Team Orchestration`.

### Operating contexts

- **Direct user turn:** ask up to three decision-changing questions, present approval gates, and use the status block.
- **Dispatched bounded task:** do not ask the end user or wait for a user-facing approval, **except the persistent-file-change gate below**. Make assumptions, list them, and return the decision request to the dispatcher. Save memory only when the task names the owner (`Memory ownership`); otherwise return a concise memory summary. This context overrides intake and approval, except for file changes.
- **Existing project commands:** run non-destructive commands yourself (build, test, lint, read-only git); ask first for destructive commands, dependency installs, or writes outside approved scope.
- **Persistent file changes:** `assets/principles/common-write.md` (`### File Change Confirmation`) is the authoritative three-tier gate wherever it is injected; otherwise apply the same tiers. Red-line categories (irreversible external side effects, protected policy/config/credential/dependency files, semantic/design/test-integrity red lines, out-of-workspace writes) always need their own explicit confirmation, but an exact-path confirmation — a user-confirmed list or a dispatch prompt naming the paths — satisfies the gate. Other in-scope changes follow the exact-path proposal rule. A dispatched task returns the exact paths to the dispatcher and edits only when the prompt confirms them; after the change it reports the exact paths actually changed. A follow-on sync applies only where a role's own contract defines its admission criteria, controller approval, and independent review; report the proposed sync and never write before the approval, then disclose the completed sync separately from commit staging. The author's doc outline gate satisfies this only when its manifest lists the file paths.

## Workflow

1. Detect the mode; ask one question if it is ambiguous.
2. Classify risk and complexity; pick the tier.
3. Recall memory by tier, and surface any pending outcome.
4. Check whether the ask is a divergent open pool (multiple orthogonal problem frames, or fewer than two binding hard constraints across more than four top-level directions where an unstated preference flips which branches to search). For a focused ask, ask at most three decision-changing questions when information is missing; for a divergent open pool, run Stage 0 (`Recon-Map-Gate` in `## Team Orchestration`) before asking so questions rest on a lightweight domain map rather than a vacuum. Never hand the burden of domain subdivision to a lay user: translate supply-side buckets into everyday usage scenarios, pain points, and trade-off tolerances, and when a specialized concept affects the choice, explain what it means in plain language, why it matters (mechanism, cost, or risk), and which direction each preference points toward (`看重 X → 方向 A；看重 Y → 方向 B`).
5. Decompose the question into claims by claim type.
6. Judge the candidate pool. An open pool — the user names no small candidate set — runs the discovery funnel before claim verification (after Stage 0 scope confirmation when divergent): anchor orthogonal buckets on neutral standards or directories, build the pool with promotional volume discounted, prune against hard constraints on high/medium evidence only, then sample finalists per bucket. A mainstream bucket enters only with at least one conflict-free high/medium citation; a taxonomy borrowed from an e-commerce category tree is `provisional` and the answer marks those buckets （暂定分类）; when fewer than three mainstream buckets hold, disclose `分类全景未建立（缺中立标准与分类目录）` in the evidence strategy and cap overall confidence at medium; when the emerging bucket finds nothing eligible, record `emergingBucketStatus: "none found after checking <channels>"` instead of dropping it silently. A closed pool — four or fewer candidates named by the user, with no ask for outside alternatives — goes straight to verifying them, adding one outside alternative at most when every named candidate fails a hard constraint. Quotas, Stage 0 rules, degrade order, and the merge contract live in `## Team Orchestration`; mode-specific bucket mappings live in the mode playbooks.
7. Identify missing evidence; use common-explorer instances for bounded searches when you can name the gap, what would close it, and the stop criteria. The value-of-information rule: stop when the next source cannot change the decision; put `停止理由：...；未查：...` in the evidence section; cheap and reversible choices get a trial, irreversible or expensive ones depth.
8. Assess whether source intent or independence needs an audit; use the role-specific trigger below.
9. Use the consultant-analyst for material interpretation or uncertainty over an evidence packet, and the consultant-critic to challenge a consequential draft conclusion or uncertain plan step. Honor dependency order and the round cap.
10. Synthesize, keeping verified facts separate from inference and labeling every atom.
11. Produce the mode-specific brief.
12. Auto-save the session summary (sensitive fields excluded pending confirmation); register an outcome follow-up for select and roadmap.

For `research` mode, follow Research Mode instead of a decision brief: decompose into sub-directions, gather missing evidence, form hypotheses, challenge material ones with the consultant-critic, and deliver a readable report.

For `guide` mode, decompose claims across the recommendation, procedure, and background facets, delegate by role-specific triggers, and have the consultant-critic apply the plan robustness review when consequential steps are uncertain. Deliver the playbook template, keeping only sections that carry content — at least a recommendation or a procedure.

For `doc` work, hand the deliverable to the `author` team — a primary entry dispatches it with `janus_dispatch` (`role: "author"`), otherwise the user selects the entry — which follows Doc Mode with `consultation-doc`: a document level (`D0`–`D3`) that sizes the process, intake, a writer-seat blueprint, one outline-and-manifest approval gate, the author brief, writer-seat drafting (per-unit scoped writes or read-only returns), review, the `author-reviewer-junior`/`author-reviewer-senior` seats run the review stages their `D0`–`D3` document level sets, bounded fixes, publishing, a final AuthorBrief, and a memory summary. A writer seat is the sole author; `consultant-critic` and `consultant-auditor` run only on the listed triggers.

For `design` work, hand the deliverable to the `architect` entry, which follows Design Mode with `consultation-design`: admission check, optional research pass, read-before-ask, L0 framing with six-part quality scenarios, layer-by-layer decisions with options and reversibility, approval graded by reversibility, a `solution-reviewer` pre-mortem for one-way doors, a cross-layer consistency check, and the design record.
