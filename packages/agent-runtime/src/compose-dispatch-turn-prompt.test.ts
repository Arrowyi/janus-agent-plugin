import { describe, expect, it } from "bun:test"

import { composeDispatchTurnPrompt, loadProtocolCard, prependProtocolCard } from "./dispatch-protocol.ts"
import { JanusPluginConfigSchema } from "./plugin-config.ts"

const MODEL_BLOCK = "## Model adaptation\n\nFollow the target model's tool-call format."

function configWithModelPrompt(key: string, block: string) {
  return JanusPluginConfigSchema.parse({ model_prompts: { [key]: block } })
}

describe("composeDispatchTurnPrompt", () => {
  it("bakes the resolved target model block before the protocol card and prompt", async () => {
    const config = configWithModelPrompt("testmodel", MODEL_BLOCK)
    const composed = await composeDispatchTurnPrompt({
      prompt: "review this roadmap",
      protocol: "plan_robustness",
      pluginConfig: config,
      targetModelId: "provider/test-model",
      bakeModelPromptIntoTurn: true,
    })
    const card = await loadProtocolCard("plan_robustness")

    // Explicit order: model block -> protocol card -> prompt.
    expect(composed).toBe(`${MODEL_BLOCK}\n\n${card}\n\nreview this roadmap`)
    const modelIndex = composed.indexOf(MODEL_BLOCK)
    const cardIndex = composed.indexOf(card)
    const promptIndex = composed.indexOf("review this roadmap")
    expect(modelIndex).toBeGreaterThanOrEqual(0)
    expect(modelIndex).toBeLessThan(cardIndex)
    expect(cardIndex).toBeLessThan(promptIndex)
  })

  it("composes only the protocol card when baking is off", async () => {
    const config = configWithModelPrompt("testmodel", MODEL_BLOCK)
    const card = await loadProtocolCard("plan_robustness")
    const composed = await composeDispatchTurnPrompt({
      prompt: "review this roadmap",
      protocol: "plan_robustness",
      pluginConfig: config,
      targetModelId: "provider/test-model",
      bakeModelPromptIntoTurn: false,
    })
    expect(composed).toBe(prependProtocolCard("review this roadmap", card))
    expect(composed).not.toContain(MODEL_BLOCK)
  })

  it("treats baking as off by default", async () => {
    const composed = await composeDispatchTurnPrompt({
      prompt: "plain task",
      targetModelId: "provider/test-model",
    })
    expect(composed).toBe("plain task")
  })

  it("bakes the model block without a protocol card", async () => {
    const config = configWithModelPrompt("testmodel", MODEL_BLOCK)
    const composed = await composeDispatchTurnPrompt({
      prompt: "plain task",
      pluginConfig: config,
      targetModelId: "provider/test-model",
      bakeModelPromptIntoTurn: true,
    })
    expect(composed).toBe(`${MODEL_BLOCK}\n\nplain task`)
  })

  it("adds nothing when the target model has no resolved block", async () => {
    const config = JanusPluginConfigSchema.parse({})
    const composed = await composeDispatchTurnPrompt({
      prompt: "plain task",
      protocol: "counter_evidence",
      pluginConfig: config,
      targetModelId: "provider/model-with-no-block",
      bakeModelPromptIntoTurn: true,
    })
    const card = await loadProtocolCard("counter_evidence")
    expect(composed).toBe(prependProtocolCard("plain task", card))
  })

  it("fails loud when baking is requested without a target model", async () => {
    const config = JanusPluginConfigSchema.parse({})
    await expect(
      composeDispatchTurnPrompt({
        prompt: "plain task",
        pluginConfig: config,
        targetModelId: "   ",
        bakeModelPromptIntoTurn: true,
      }),
    ).rejects.toThrow(/targetModelId/)
    await expect(
      composeDispatchTurnPrompt({
        prompt: "plain task",
        pluginConfig: config,
        bakeModelPromptIntoTurn: true,
      }),
    ).rejects.toThrow(/targetModelId/)
  })

  it("fails loud when baking is requested without a plugin config", async () => {
    await expect(
      composeDispatchTurnPrompt({
        prompt: "plain task",
        targetModelId: "provider/test-model",
        bakeModelPromptIntoTurn: true,
      }),
    ).rejects.toThrow(/pluginConfig/)
  })

  it("forwards role and stage to slice code_plan_review cleanly", async () => {
    const config = configWithModelPrompt("testmodel", MODEL_BLOCK)
    const planPrompt = await composeDispatchTurnPrompt({
      prompt: "review plan.md",
      protocol: "code_plan_review",
      role: "solution-reviewer",
      stage: "plan",
      pluginConfig: config,
      targetModelId: "provider/test-model",
      bakeModelPromptIntoTurn: true,
    })
    expect(planPrompt).toContain(MODEL_BLOCK)
    expect(planPrompt).toContain("### Stage 1 — Plan Review")
    expect(planPrompt).not.toContain("### Single-Milestone Patch Review")
    expect(planPrompt).not.toContain("### Stage 2 — Final Diff Review")
    expect(planPrompt.indexOf(MODEL_BLOCK)).toBeLessThan(planPrompt.indexOf("## Protocol: code_plan_review"))

    const finalPrompt = await composeDispatchTurnPrompt({
      prompt: "review final patch",
      protocol: "code_plan_review",
      role: "solution-reviewer",
      stage: "final",
    })
    expect(finalPrompt).toContain("### Stage 2 — Final Diff Review")
    expect(finalPrompt).not.toContain("### Stage 1 — Plan Review")
    expect(finalPrompt).not.toContain("### Single-Milestone Patch Review")

    const milestonePrompt = await composeDispatchTurnPrompt({
      prompt: "review m1 patch",
      protocol: "code_plan_review",
      role: "code-reviewer-junior",
    })
    expect(milestonePrompt).toContain("### Single-Milestone Patch Review")
    expect(milestonePrompt).not.toContain("### Stage 1 — Plan Review")
    expect(milestonePrompt).not.toContain("### Stage 2 — Final Diff Review")
  })
})
