import { expect, test } from "bun:test"
import { startRuntimeProvider } from "./integration-runtime-provider.ts"

test("holds a streamed final marker until fixture control releases it", async () => {
  // Given a specialist stream armed with an explicit release gate.
  const provider = startRuntimeProvider()
  provider.arm("common-explorer", [{ kind: "held", gate: "late", text: "report" }])
  try {
    // When the provider receives a real OpenAI-compatible HTTP request.
    const response = await fetch(`${provider.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "common-explorer", messages: [{ role: "user", content: "fixture" }] }),
    })
    const reader = response.body?.getReader()
    if (!reader) throw new Error("missing stream")
    const first = new TextDecoder().decode((await reader.read()).value)
    // Then the final marker is absent until the control endpoint releases it.
    expect(first).not.toContain('"finish_reason":"stop"')
    await provider.release("late")
    const rest = new TextDecoder().decode((await reader.read()).value)
    expect(rest).toContain('"finish_reason":"stop"')
  } finally {
    provider.stop()
  }
})

test("turns a FIXTURE_COMMAND directive into an OpenAI-compatible tool call", async () => {
  const provider = startRuntimeProvider()
  try {
    const response = await fetch(`${provider.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "consultant",
        messages: [
          {
            role: "user",
            content: `FIXTURE_COMMAND:${JSON.stringify({ tool: "read", args: { path: "fixture.txt" } })}`,
          },
        ],
      }),
    })
    const body = await response.text()
    expect(body).toContain('"tool_calls"')
    expect(body).toContain('"name":"read"')
    expect(body).toContain('"arguments":"{\\"path\\":\\"fixture.txt\\"}"')
    expect(provider.counts.get("consultant")).toBe(1)
  } finally {
    provider.stop()
  }
})

test("captures every request with system and last-user text", async () => {
  const provider = startRuntimeProvider()
  try {
    await fetch(`${provider.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "janus",
        messages: [
          { role: "system", content: "SYSTEM-BLOCK sentinel-adapt" },
          { role: "user", content: "hello" },
        ],
      }),
    }).then((response) => response.text())
    expect(provider.hasRequested("janus")).toBe(true)
    const requests = provider.requests("janus")
    expect(requests).toHaveLength(1)
    expect(requests[0]?.systemText).toContain("sentinel-adapt")
    expect(requests[0]?.userText).toBe("hello")
    expect(provider.requests("absent")).toHaveLength(0)
  } finally {
    provider.stop()
  }
})
