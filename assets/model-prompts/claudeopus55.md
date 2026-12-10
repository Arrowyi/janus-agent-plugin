## Driving Claude Opus 5.5

Profile (Anthropic launch and system-card coverage (genztech.blog, ai-model-timeline.org, modelglass.com.au, heybeckon.ai) + Vals + AA, accessed 2026-12-10): Anthropic's agentic flagship, released 2026-09-22, first of the 5.5 family. $4/M input, $20/M output (40% below Opus 5), $0.20 cache read, $5 cache write, fast mode $8/$40; Anthropic claims output over 30% faster than Opus 5. Vendor figures: Terminal-Bench 4.0 66.4% (xhigh effort), SWE-bench Pro 89.9% (max effort; Opus 5: 79.2), OSWorld 2.0 81.8%, CursorBench 4.0 57.8%, FrontierCode v1.1 54.4% (AA independently measured 56), AutomationBench 40.0%, GDPval-AA v2.1 1846 Elo; no SWE-bench Verified figure was published. Independent results scatter by harness: Vals TB4.0 65.15% (rank 1 of 42, counting safeguard-fallback completions as successes; 53.54% when the 30 of 198 fallback-completed tasks count as failures), official TB4.0 leaderboard 64.8%, AA Claude-Code run 63.1%, AA mini-swe-agent 59.6%. AA Intelligence Index 58, the highest measured.

Operating notes:
- The same TB4.0 test yields 59.6-66.4 depending on who runs the harness; name the runner when citing a figure.
- Long-horizon agentic work (terminal, computer use) is the strength; vendor top figures need xhigh/max effort.
- Fluency can outrun evidence: settle load-bearing facts with tool calls and quoted sources, then cite them.
- Expensive seat: $4/$20 ($8/$40 fast mode); match effort to the ask, since cost-aware operation matters.
- Run the check and read the actual output before claiming completion; keep the closing report short and structured.
