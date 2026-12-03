import { expect, test } from "bun:test"
import { proveDispatchPrimitives } from "./integration-dispatch-primitives.ts"

test("fails admission when the V2 host normalizes away the synthetic journal flags and rewrites the msg_ id", async () => {
  // Given a V2 wire-level host that strips description/metadata and generates
  // its own message id instead of honoring the client id.
  const api = async (path: string, body?: unknown): Promise<unknown> => {
    if (path.startsWith("/session?")) {
      return {
        data: [
          {
            id: "ses-attempt",
            parentID: "ses-root",
            directory: "/sandbox",
            location: { directory: "/sandbox" },
            title: "attempt",
          },
        ],
      }
    }
    if (path.endsWith("/context")) {
      return {
        data: [{ id: "msg_generated", type: "synthetic", time: { created: 1 }, text: "{}" }],
      }
    }
    if (path.endsWith("/synthetic")) {
      return { data: { accepted: true } }
    }
    const input = body as { parentID?: string; title?: string } | undefined
    const id =
      input?.parentID === undefined
        ? "ses-parent"
        : input.parentID === "ses-parent"
          ? "ses-root"
          : "ses-attempt"
    return {
      data: {
        id,
        parentID: input?.parentID,
        location: { directory: "/sandbox" },
        title: input?.title,
      },
    }
  }

  // When the primitive proof reads the persisted entry.
  const assertions = await proveDispatchPrimitives(api, "/sandbox")

  // Then the hierarchy and workspace pass, but normalization is a failed
  // assertion, never a silent PASS.
  expect(assertions.find((a) => a.name === "host root/attempt parent hierarchy")?.pass).toBe(true)
  expect(assertions.find((a) => a.name === "host workspace binding")?.pass).toBe(true)
  expect(
    assertions.find((a) => a.name === "synthetic journal entry persists with its description and metadata")
      ?.pass,
  ).toBe(false)
  expect(assertions.find((a) => a.name === "client-supplied msg_ id is honored verbatim")?.pass).toBe(
    false,
  )
})
