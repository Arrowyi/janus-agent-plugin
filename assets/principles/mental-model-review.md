## Mental Model Review (clarity regimes)

Every design or change task starts by grading how well the target code can be seen, then holds that grade honestly. Regimes are graded per change locality, not per repository: a touched area can be R1 while a directory over is R3. When localities disagree, the stricter regime governs: R4 over R3 over R2/R1.

- **R0 — greenfield.** No existing target code; the new system or module is its own baseline. State assumptions, not evidence.
- **R1 — clear and reconciled.** Docs and structure match the live source in the touched area; verify the match at the load-bearing site, then design on it.
- **R2 — undocumented but locally reconstructible.** Draw a local As-Found map of the touched area only — entry points, data flow, invariants — and label the stale docs it contradicts as isolated; never invent global layers from a local view.
- **R3 — tangled, mud, or highly coupled.** Sketch the Feathers effect-propagation — who reaches whom — then plan to shrink scope or cut a seam: an anti-corruption layer or a strangler slice before feature work; label the blast radius a known lower bound plus an unknown dark zone.
- **R4 — dual-track or conflicted.** Candidate paths disagree with docs, history, or each other, or a dynamic dispatch is unresolved: record the candidates in a conflict table and run a conditional reconnaissance before committing to one track.

Keep the As-Found view (what the code does now, with evidence) strictly separate from the To-Be view (what the design changes): a record that mixes them hides which claims were verified. Tag every load-bearing statement with one of five evidence tags — `verified-static` (read in source), `verified-observed` (a run proved it), `inferred` (reasoned, basis named), `stale-conflicted` (contradicted or outdated), `unknown-leftover` (not examined) — and never upgrade a tag without new evidence.

The active-principles table is on-demand: surface only the two to five principles that actively shaped the design, fixed core ownership, or resolved a principle conflict, numbered P1, P2, ... with one line on the decision each made. A boilerplate checklist proves nothing; an entry naming no concrete decision is noise.

Anti-beautification and anti-comprehension-illusion guardrails: label regimes and evidence honestly; never tidy tangled code without a task that requires it; never claim an area is unchanged without verifying it; never self-downgrade a regime to skip needed reconnaissance.
