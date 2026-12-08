import { startRuntimeProvider } from "./integration-runtime-provider.ts"
import { createRuntimeHost } from "./integration-runtime-host.ts"

const provider = startRuntimeProvider()
const host = await createRuntimeHost(provider.url)
try {
  await host.start()
  for (const status of [402, 429]) {
    provider.arm("author-writer-senior", [{ kind: "error", status }])
    const parent = (
      await host.createSession({
        title: `controlled error ${status}`,
        agent: "author-writer-senior",
        model: { providerID: "fixture", id: "author-writer-senior" },
      })
    ).id
    await host.prompt(parent, { text: "controlled error fixture" })
    const deadline = Date.now() + 120000
    let captured = false
    while (Date.now() < deadline) {
      const messages = await host.messages(parent)
      const error = messages
        .map((message) => (message as Record<string, unknown>)["error"])
        .find((candidate) => candidate !== undefined)
      if (error !== undefined) {
        console.log(JSON.stringify({ status, error }))
        captured = true
        break
      }
      await Bun.sleep(500)
    }
    if (!captured) {
      console.log(
        JSON.stringify({
          status,
          terminal_error: "absent",
          provider_requests: provider.counts.get("author-writer-senior"),
        }),
      )
    }
    await host.interrupt(parent)
  }
} finally {
  try {
    await host.cleanup()
  } finally {
    provider.stop()
  }
}
