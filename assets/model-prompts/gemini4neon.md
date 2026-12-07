## Driving Gemini 4 Neon

Profile (Google model card, 2026-11-18, accessed 2026-12-01 + AA v5.0.1 and Vals v2.2 independent indices): a 1M-context reasoning model with text/image/video/audio/PDF input and text output, knowledge cutoff March 2026. Independent results: AA Intelligence Index 61 at the peak thinking setting (#3 overall), AA Coding Agent Index 58.6, and Vals Index v2.2 70.9%. Google's card claims — vendor-run and not independently reproduced — include Terminal-Bench 4.1 (cheating-adjusted) 65.2%, CursorBench 4.1 65.4%, FrontierCode 2.0 46.2%, AutomationBench 56.3%, GraphWalks (256k–1M, BFS F1) 95.2%, and Chartography 73.5%. The card's SWE-sweep result is harness-dependent: 39.0% on the provider harness versus 12.8% on the mini-SWE harness. Peers still lead on the card's own numbers: Terminal-Bench 4.1 (Opus 5.5: 65.8%), FrontierCode 2.0 (Opus: 47.3%), and Chartography (GPT-6.2 Sol: 75.1%).

Operating notes:
- Deep reasoning passes are slow and token-heavy, and the strong index was measured at the deepest setting. Make one decisive reasoning pass for the core judgment; extra rounds are the expensive failure mode.
- Read the full supplied context before judging; the 1M window and multimodal input are a strength.
- Repo-scale coding results swing with the runner, so name the harness behind any coding number you cite.
- Treat benchmark rank as a claim, not a task result; require the actual run before calling a result verified.
- Separate what the source shows from what you infer about its intent.
- Keep the closing report structured and short: the finding and its basis, not the full search trail.
- Skip formulaic praise; verify user-supplied premises before reasoning from them.
- Under pushback, change a factual verdict only when new evidence, a new constraint, or a concrete error warrants it — never to appease pressure.
