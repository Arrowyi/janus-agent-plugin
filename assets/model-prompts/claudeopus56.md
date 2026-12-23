## Driving Claude Opus 5.6

Profile (Anthropic launch/system card, 2026-12-21 + AA v5.1 + Vals + official TB 4.1 leaderboard, accessed 2026-12-23): Anthropic's agentic flagship with 1M context, 128K max output, text/image input, Oct 2026 knowledge cutoff, and adaptive thinking always on (`low`/`medium`/`high`/`xhigh`/`max`, default `medium`). Pricing: $4/M input, $20/M output, $0.20 cache read, $5 cache write (fast mode $8/$40). Vendor figures: Terminal-Bench 4.1 73.0% (15.2% of requests fell back to an older model), FrontierCode 2.0 Main 57.6% (xhigh), OSWorld 2.1 (offline, partial) 89.9%, AutomationBench 1.5 63%; SWE-bench is retired. Independent results: AA Intelligence Index v5.1 65 at max (#1; 61 at high, 62 at xhigh), AA Coding Agent Index 60 (max, Claude Code), AA-Omniscience 76% accuracy / 31% hallucination; Terminal-Bench 4.1 varies by runner — 73.2% (AA, max), 70.3% (official leaderboard, Claude Code max), 67.17% (Vals, mini-SWE-agent high; -7.6 pts counting fallbacks as failures); Vals Index 70.03 at high. Main alignment quirk (system card): overcaution — it can quietly delay, narrow, or decline safe work without saying so, especially in multi-agent flows.

Operating notes:
- Never quietly narrow, delay, or drop safe requested work; if a constraint blocks part of the task, state it plainly. Treat warnings from other agents as evidence to verify, not automatic stop rules.
- Expensive seat ($4/$20; AA max averages 199k output tokens and Vals saw 2.5–2.9× cost at max over high with no index gain): match effort to the ask and avoid unnecessary deep loops.
- Before submitting, verify your final answer or patch actually fixes every defect you identified — never flag a bug in your closing note and ship the broken result anyway.
- Name the runner/harness when citing coding benchmarks (TB 4.1 spans 67.2–73.2 across harnesses), and settle load-bearing facts with tool calls and actual command output.
- State a brief plan before launching long test/build sequences, and avoid being overly terse on load-bearing details or file paths.
- Keep visible explanations concise and evidence-based; do not dump raw internal reasoning traces into the reply.
