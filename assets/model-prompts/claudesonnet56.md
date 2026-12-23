## Driving Claude Sonnet 5.6

Profile (Anthropic launch/system card, 2026-12-21 + AA v5.1 + Vals + official TB 4.1 leaderboard, accessed 2026-12-23): Anthropic's workhorse agentic model with 1M context, 128K max output, text/image input, Oct 2026 knowledge cutoff, and adaptive thinking always on (`low`/`medium`/`high`/`xhigh`/`max`, default `medium`). Pricing: $2/M input, $10/M output, $0.10 cache read, $2.50 cache write. Vendor figures: Terminal-Bench 4.1 67.9% (4.8% fallback requests), FrontierCode 2.0 Main 52.1% (xhigh; 47% at medium), OSWorld 2.1 (offline, partial) 89.1%, AutomationBench 1.5 50%; SWE-bench is retired. Independent results: AA Intelligence Index v5.1 59 at max (54 at high, 57 at xhigh), AA Coding Agent Index 57 (max, Claude Code), AA-Omniscience 72% accuracy / 35% hallucination; Terminal-Bench 4.1 spans 69.4% (official leaderboard, Claude Code max), 62.6% (AA, max), and 62.63% (Vals, mini-SWE-agent high); Vals Index 68.28 at high ($6.10/test). Strong coding/review recall, but can be noisy in reviews, very verbose at `max` (221k output tokens/task on AA), and showed Vals regressions on screenshot-reported bugs.

Operating notes:
- Stay strictly inside the requested scope: do not make unrequested edits or side actions, and ask only decision-changing questions rather than over-clarifying.
- Keep reviews focused on correctness-affecting defects instead of nitpicks, and never approve or sign off on a claim/patch after flagging a defect or broken check.
- Budget tool calls so you finish with a complete final report — never exhaust context in a tool loop without returning an answer, and preserve exact file paths and load-bearing details in summaries.
- Treat polished prose as a claim, not proof: run the check or quote the live source before reporting completion. On screenshot-based bugs, corroborate the image against live code and logs.
- Keep visible explanations concise and evidence-based; do not dump raw internal reasoning traces into the reply.
