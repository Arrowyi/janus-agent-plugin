// Cross-package contract: the memory namespace the agent runtime resolves for
// an environment is the namespace memory-mcp opens the store on, and the
// legacy re-consolidation stays enabled exactly on the shared global namespace.
//
// This lives OUTSIDE production code on purpose: memory-mcp must not import
// agent-runtime (the memory packages form a separate dependency tree) and the
// store-from-env flag is derived inline to avoid an import cycle with
// mcp-server.ts. The parity of the two independently written expressions is
// pinned here instead.

import { describe, expect, test } from "bun:test"
import { DEFAULT_MEMORY_NAMESPACE, resolveMemoryNamespace } from "@janus-agent/agent-runtime"
import { resolveNamespace, storeOptionsFromEnv } from "@janus-agent/memory-mcp"

describe("global memory namespace parity", () => {
  test("agent-runtime and memory-mcp resolve the same default namespace", () => {
    // then
    expect(DEFAULT_MEMORY_NAMESPACE).toBe("default")
    expect(resolveNamespace({})).toBe(DEFAULT_MEMORY_NAMESPACE)
    expect(resolveMemoryNamespace({})).toBe(resolveNamespace({}))
  })

  const cases: readonly { readonly label: string; readonly env: NodeJS.ProcessEnv; readonly global: boolean }[] = [
    { label: "an explicit 'default' (production)", env: { JANUS_NAMESPACE: "default" }, global: true },
    { label: "an isolated namespace", env: { JANUS_NAMESPACE: "acme" }, global: false },
    { label: "an unset namespace", env: {}, global: true },
    { label: "an empty namespace", env: { JANUS_NAMESPACE: "" }, global: true },
  ]

  for (const { label, env, global } of cases) {
    test(`memory-mcp enables re-consolidation for ${label} exactly when the runtime resolves the global namespace`, () => {
      // given
      const runtimeNamespace = resolveMemoryNamespace(env)
      const mcpNamespace = resolveNamespace(env)

      // when
      const options = storeOptionsFromEnv(env)

      // then — the two resolvers agree, and the flag mirrors "is global"
      expect(mcpNamespace).toBe(runtimeNamespace)
      expect(options.consolidateLegacyOnOpen).toBe(mcpNamespace === resolveNamespace({}))
      expect(options.consolidateLegacyOnOpen).toBe(global)
    })
  }
})
