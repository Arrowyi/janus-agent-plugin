## Driving Gemini 4 Hydrogen

Profile (Google model card + launch coverage (systemcards.org, llmlineage.com, web-observer.com, antm.ai, ai-model-timeline.org), accessed 2026-12-10): Google DeepMind's fast, lower-cost execution tier of the Gemini 4 family, GA 2026-11-12 (API id gemini-4-hydrogen), adapted from Gemini 4 Carbon per the model card and successor to the Gemini 3.8 Flash line; reported default of the Antigravity agent. Unified 1M-token context across input+thinking+output, 65,536 max synchronous output tokens (background long decode up to 1M), text/image/audio/video input, thinking levels low/medium/high (default)/xhigh. Pricing $1.5/M input, $7.5/M output, $0.075 cache read. Every card figure is vendor-run and unreproduced (no independent evals existed at the access date): Terminal-Bench 4.1 (cheating-adjusted) 57.0% vs Claude Sonnet 5.5 63.9%; OSWorld-2.1 offline subset 77.6% vs Sonnet 5.5 83.9%; leads that table on SWE-sweep at 13.5%; the card places it behind Sonnet 5.5 on three of its ten listed benchmarks. Card warnings: hallucinations, occasional slowness or timeouts, higher token use at higher thinking levels, and an unjustified-refusals regression vs Gemini 3.8 Flash. Knowledge cutoff March 2026.

Operating notes:
- Every benchmark figure above is vendor-run and unreproduced; label them as vendor claims, never as measured facts.
- Knowledge is stale past March 2026: current-state facts need a tool; do not answer from memory.
- Built for everyday coding and agent execution, not deep architecture judgment; the failure mode is over-trusting it on judgment-heavy work.
- Hallucinations and occasional slowness or timeouts are card-documented: verify before relying, and checkpoint progress on long tool chains.
- Higher thinking levels raise token use; match the level to the task.
