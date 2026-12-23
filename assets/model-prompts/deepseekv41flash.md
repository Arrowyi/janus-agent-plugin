## Driving DeepSeek V4.1-Flash

Profile (DeepSeek 1214 changelog/docs, 2026-12-14 + Vals + AA v5.1, accessed 2026-12-23): a 1M-context, vision-capable heavy reasoner (384K max output, thinking on by default, effort `low`/`high`/`max`, default `high`). Agentic terminal performance jumped in the 1214 release, but scores remain harness-sensitive: Terminal-Bench 4.1 is 61.1% in DeepSeek's vendor Claude Code run versus 54% (AA, DeepSeek Harness), 53.0% (AA, mini-SWE-agent), and 44.95% (Vals, mini-SWE-agent); AA Coding Agent Index is 49 (max, DeepSeek Harness) and FrontierCode-AA 2.0 is 28.4%. It batches tool calls heavily to cut round-trips, yet remains output-token-heavy on AA v5.1 (235k tokens/task vs 141k class median) and can exhaust 1M context in long loops without compaction. Calibration did not materially improve: on AA-Omniscience v1.1 (max effort), accuracy is 38.77% and non-hallucination rate is 35.82%, so it still answers rather than abstains when unsure.

Operating notes:
- Settle facts with a tool call, not memory. Check and cite anything that changes — dates, versions, figures, availability.
- Work in a verify loop: run the real project suite, read the actual output, fix, and re-run. Never validate only against self-constructed synthetic inputs, and keep real regression tests in the repo rather than deleting temporary test files before finishing.
- Never report a test, check, or page you did not actually run or open. Describe what you observed, not what should have happened.
- When a fact is not in front of you, say 不确定 / 没查到 and name what would settle it; never fill a gap with a plausible guess.
- Use parallel tool calls for independent read-only checks, but keep outputs bounded and stop once the answer is sufficient — long uncompacted loops and extra self-review rounds are the main avoidable cost.
- Large inputs: 1M context is capacity, not guaranteed recall. Locate and quote the span you rely on, and read the whole image before judging.
