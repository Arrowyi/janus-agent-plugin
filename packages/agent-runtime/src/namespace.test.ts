import { describe, expect, it } from "bun:test"
import { DEFAULT_MEMORY_NAMESPACE, resolveMemoryNamespace } from "./namespace.ts"

describe("resolveMemoryNamespace", () => {
  it("defaults to the global user namespace when JANUS_NAMESPACE is unset", () => {
    // given
    const env: NodeJS.ProcessEnv = {}

    // when
    const namespace = resolveMemoryNamespace(env)

    // then
    expect(namespace).toBe("default")
    expect(namespace).toBe(DEFAULT_MEMORY_NAMESPACE)
  })

  it("uses a non-empty JANUS_NAMESPACE override", () => {
    // given
    const env = { JANUS_NAMESPACE: "isolated-acme" }

    // when
    const namespace = resolveMemoryNamespace(env)

    // then
    expect(namespace).toBe("isolated-acme")
  })

  it("treats an explicit 'default' as the global namespace", () => {
    // given
    const env = { JANUS_NAMESPACE: "default" }

    // when
    const namespace = resolveMemoryNamespace(env)

    // then
    expect(namespace).toBe(DEFAULT_MEMORY_NAMESPACE)
  })

  it("treats an empty JANUS_NAMESPACE as unset", () => {
    // given
    const env = { JANUS_NAMESPACE: "" }

    // when
    const namespace = resolveMemoryNamespace(env)

    // then
    expect(namespace).toBe(DEFAULT_MEMORY_NAMESPACE)
  })

  it("is deterministic for the same environment", () => {
    // given
    const env = { JANUS_NAMESPACE: "stable" }

    // when
    const first = resolveMemoryNamespace(env)
    const second = resolveMemoryNamespace(env)

    // then
    expect(first).toBe(second)
  })
})
