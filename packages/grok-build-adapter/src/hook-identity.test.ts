import { describe, expect, it } from "bun:test"

import type { JobSpec } from "@janus-agent/agent-runtime"

import { buildGrokJobSpec } from "./hook-journal.ts"
import {
  canonicalRootProblem,
  continuationSpecProblem,
  isContinuationJournalName,
  journalIdentityProblem,
  specBindingProblem,
} from "./hook-identity.ts"
import { sha256Hex } from "./hook-paths.ts"

const DIRECTORY = "/tmp/workspace"

function root(jobID: string): JobSpec {
  return buildGrokJobSpec({
    jobID,
    role: "code-engineer-junior",
    agentName: "janus-agent-code-engineer-junior",
    model: "glm-5.3-flash",
    prompt: "",
    parentID: jobID,
    directory: DIRECTORY,
    createdAt: 1,
  })
}

function continuation(rootID: string, overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    ...buildGrokJobSpec({
      jobID: sha256Hex("tu"),
      role: "code-engineer-junior",
      agentName: "janus-agent-code-engineer-junior",
      model: "glm-5.3-flash",
      prompt: "",
      parentID: rootID,
      directory: DIRECTORY,
      createdAt: 2,
      continuationOf: rootID,
    }),
    ...overrides,
  }
}

describe("journal identity predicates", () => {
  it("tells the continuation namespace from the root namespace by name", () => {
    expect(isContinuationJournalName(sha256Hex("tu"))).toBe(true)
    expect(isContinuationJournalName("agent-a")).toBe(false)
    expect(isContinuationJournalName("5b6f0e0a-0000-4000-8000-000000000000")).toBe(false)
    expect(isContinuationJournalName(sha256Hex("tu").toUpperCase())).toBe(false)
  })

  it("accepts an empty body and each namespace's own authoritative spec", () => {
    const name = sha256Hex("tu")
    expect(journalIdentityProblem([], "agent-a")).toBeUndefined()
    expect(journalIdentityProblem([root("agent-a")], "agent-a")).toBeUndefined()
    expect(journalIdentityProblem([continuation("agent-a")], name)).toBeUndefined()
  })

  it("refuses a spec outside its namespace, of another root, inconsistent, or repeated", () => {
    const name = sha256Hex("tu")
    expect(journalIdentityProblem([continuation("agent-b")], "agent-a")).toContain("continuation JobSpec of agent-b")
    expect(journalIdentityProblem([root("agent-b")], "agent-a")).toContain("agent-b")
    expect(journalIdentityProblem([root("agent-a"), root("agent-a")], "agent-a")).toContain("2 JobSpec")
    for (const overrides of [
      { parent_id: "agent-y" },
      { session_id: "agent-y" },
      { continued_from: "agent-y" },
    ] satisfies Partial<JobSpec>[]) {
      expect(journalIdentityProblem([continuation("agent-x", overrides)], name)).toContain("not one resumed root")
    }
    const halfMarked: JobSpec = { ...continuation("agent-x") }
    delete (halfMarked as { session_id?: string }).session_id
    expect(continuationSpecProblem(halfMarked)).toContain("both continued_from and session_id")
  })

  it("refuses a root-shaped spec under a continuation name, even one naming that very name", () => {
    const name = sha256Hex("tu")
    expect(journalIdentityProblem([root(name)], name)).toContain("continuation name")
    expect(journalIdentityProblem([root("agent-a")], name)).toContain("continuation name")
    expect(canonicalRootProblem([root(name)], name)).toContain("continuation namespace")
  })

  it("proves a canonical root body as exactly one non-continuation spec of that root", () => {
    expect(canonicalRootProblem([root("agent-a")], "agent-a")).toBeUndefined()
    expect(canonicalRootProblem([], "agent-a")).toContain("0 JobSpec")
    expect(canonicalRootProblem([root("agent-b")], "agent-a")).toContain("agent-b")
    expect(canonicalRootProblem([continuation("agent-a")], "agent-a")).toContain("continuation JobSpec")
    expect(canonicalRootProblem([root("agent-a"), root("agent-a")], "agent-a")).toContain("2 JobSpec")
  })

  it("binds an existing spec to the intended parent, continued_from and session_id", () => {
    expect(specBindingProblem(root("agent-a"), root("agent-a"))).toBeUndefined()
    expect(specBindingProblem(continuation("agent-a"), continuation("agent-a"))).toBeUndefined()
    expect(specBindingProblem(continuation("agent-b"), continuation("agent-a"))).toContain("agent-b")
    expect(specBindingProblem(root("agent-a"), continuation("agent-a"))).toContain("continued_from none")
    expect(specBindingProblem(continuation("agent-a"), root("agent-a"))).toContain("intended parent agent-a")
  })
})
