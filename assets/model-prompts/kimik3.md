## Driving Kimi K3

Profile (Moonshot launch and model card coverage (themodelpress.com, spectrumailab.com, startupfeed.in, ai-model-timeline.org) + Vals + morphllm.com K3.1-Pro roundup, accessed 2026-12-10): an open-weight Moonshot AI model, launched 2026-07-16 with full weights on Hugging Face 2026-07-27 under the revenue-tiered Kimi K3 License. A 2.8T-total MoE with a 1M-token context, native text/image/video input, and vision-in-the-loop agent feedback. Pricing is $3/M input, $15/M output, $0.30 cache-hit input. Vendor benchmarks (max effort): GPQA Diamond 93.5, Terminal-Bench 2.1 88.3 (80.9 on Vals' Terminus 2 run), BrowseComp 91.2, MMMU-Pro 81.6, DeepSWE v1.1 67.3. Independent numbers diverge sharply: Artificial Analysis measured 13% on Terminal-Bench 4.0, where K3.1 Pro scores 67%, and K3.1 Pro sits 312 Elo above it on GDPval-AA.

Operating notes:
- The vendor-vs-independent gap is the defining risk: treat vendor benchmark figures as unproven until a harness result you can read backs them.
- Calibration and hallucination rates have no independent measurement for this model; settle load-bearing facts with tool calls and quoted sources, never from memory.
- K3.1 Pro (2026-10-23) supersedes this model on every measured axis; prefer the successor unless the serving pool offers only this one.
- Open weights allow self-hosting, but the license is revenue-tiered; check the terms before a deployment choice.
- Keep output proportional to the ask; this model expands free-form text.
- In long sessions restate the objective and remaining steps instead of trusting recall.
- Run the check and read the actual output before claiming completion.
