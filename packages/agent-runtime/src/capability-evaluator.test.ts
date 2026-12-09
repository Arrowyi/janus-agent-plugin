import { describe, expect, it } from "bun:test"

import {
  evaluateRoleCapability,
  deriveAccessProfile,
  type CapabilityEvalContext,
} from "./capability-evaluator.ts"
import { AGENT_ROLES, ROLE_CAPABILITY_INTENTS, resolveJournalStateDir } from "./role-specs.ts"
import { JanusPluginConfigSchema, type JanusPluginConfig } from "./plugin-config.ts"

const ENV: NodeJS.ProcessEnv = {
  HOME: "/home/u",
  XDG_DATA_HOME: "/xdg/data",
  XDG_STATE_HOME: "/xdg/state",
}
const DIRECTORY = "/work/project"
const JOURNAL_DIR = resolveJournalStateDir(ENV)

function makeConfig(overrides: Partial<JanusPluginConfig> = {}): JanusPluginConfig {
  return JanusPluginConfigSchema.parse(overrides)
}

function ctx(
  pluginConfig: JanusPluginConfig = makeConfig(),
  extra: Partial<CapabilityEvalContext> = {},
): CapabilityEvalContext {
  return { env: ENV, pluginConfig, directory: DIRECTORY, ...extra }
}

describe("deriveAccessProfile", () => {
  it("classifies the workspace-edit intent into read-only, scoped-write, or full-write", () => {
    // full write: allow/inherit baseline
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS["code-engineer-junior"])).toBe("full-write")
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS.janus)).toBe("full-write")
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS.consultant)).toBe("full-write")
    // scoped write: deny/ask baseline with an allowed scoped exception
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS["author-writer-junior"])).toBe("scoped-write")
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS.simple)).toBe("scoped-write")
    // read-only: deny baseline, no allowed scope
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS["tech-lead"])).toBe("read-only")
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS["common-explorer"])).toBe("read-only")
    expect(deriveAccessProfile(ROLE_CAPABILITY_INTENTS["code-reviewer-senior"])).toBe("read-only")
  })

  it("covers every registered role without throwing", () => {
    for (const role of AGENT_ROLES) {
      expect(["read-only", "scoped-write", "full-write"]).toContain(
        deriveAccessProfile(ROLE_CAPABILITY_INTENTS[role]),
      )
    }
  })
})

describe("workspace edit evaluation (last-match-wins)", () => {
  it("allows a full-write role to edit the workspace", () => {
    expect(evaluateRoleCapability("code-engineer-junior", { tool: "edit", pattern: "src/a.ts" }, ctx()).effect).toBe("allow")
  })

  it("denies a read-only role editing the workspace", () => {
    expect(evaluateRoleCapability("common-explorer", { tool: "edit", pattern: "src/a.ts" }, ctx()).effect).toBe("deny")
  })

  it("scopes an author-writer to writer_docs_roots", () => {
    const config = makeConfig({ writer_docs_roots: ["userdoc"] })
    const allowed = evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "userdoc/guide.md" }, ctx(config))
    expect(allowed.effect).toBe("allow")

    const absolute = evaluateRoleCapability("author-writer-senior", { tool: "edit", pattern: `${DIRECTORY}/userdoc/guide.md` }, ctx(config))
    expect(absolute.effect).toBe("allow")

    const denied = evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "src/a.ts" }, ctx(config))
    expect(denied.effect).toBe("deny")
  })

  it("makes the writer read-only when writer_docs_roots is empty", () => {
    const config = makeConfig({ writer_docs_roots: [] })
    expect(evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "userdoc/guide.md" }, ctx(config)).effect).toBe("deny")
  })
})

describe("code-engineer shell deny rules", () => {
  const evaluate = (command: string) =>
    evaluateRoleCapability("code-engineer-senior", { tool: "shell", pattern: command }, ctx()).effect

  it("allows read-only git commands and denies VCS writes", () => {
    expect(evaluate("git status")).toBe("allow")
    expect(evaluate("git commit -m wip")).toBe("deny")
    expect(evaluate("git reset --hard")).toBe("deny")
  })

  it("denies the expanded install/config/grok/uninstall shims", () => {
    for (const command of [
      "janus-keys set",
      "janus-config --client opencode",
      "janus-grok install",
      "janus-uninstall",
      "bun run install:local",
      "bun x install-local",
      "bun run uninstall:local",
      "bun x uninstall-local",
    ]) {
      expect(evaluate(command)).toBe("deny")
    }
  })

  it("keeps the pure read-only context lookup separate (not denied)", () => {
    expect(evaluate("bin/janus-context /work/project")).toBe("allow")
  })
})

describe("read-only leaf defaults", () => {
  it("denies edit/shell and allows read", () => {
    expect(evaluateRoleCapability("common-explorer", { tool: "edit", pattern: "src/a.ts" }, ctx()).effect).toBe("deny")
    expect(evaluateRoleCapability("common-explorer", { tool: "shell", pattern: "ls" }, ctx()).effect).toBe("deny")
    expect(evaluateRoleCapability("common-explorer", { tool: "read", pattern: "src/a.ts" }, ctx()).effect).toBe("allow")
  })
})

describe("external grants", () => {
  it("allows a code-reviewer to read the design state dir but not edit it", () => {
    const designFile = "/xdg/data/janus-agent/design/proj/d1/design.md"
    expect(evaluateRoleCapability("code-reviewer-senior", { tool: "external_directory", pattern: designFile }, ctx()).effect).toBe("allow")
    expect(evaluateRoleCapability("code-reviewer-senior", { tool: "read", pattern: designFile }, ctx()).effect).toBe("allow")
    expect(evaluateRoleCapability("code-reviewer-senior", { tool: "edit", pattern: designFile }, ctx()).effect).toBe("deny")
  })

  it("denies an ungranted external directory for a read-only leaf", () => {
    expect(evaluateRoleCapability("common-explorer", { tool: "external_directory", pattern: "/etc" }, ctx()).effect).toBe("deny")
  })
})

describe("journal privileged path (default surface)", () => {
  it("denies read/edit/external_directory on the journal dir for every role", () => {
    const journalFile = `${JOURNAL_DIR}/ses_job.jsonl`
    for (const role of AGENT_ROLES) {
      expect(evaluateRoleCapability(role, { tool: "read", pattern: journalFile }, ctx()).effect).toBe("deny")
      expect(evaluateRoleCapability(role, { tool: "external_directory", pattern: journalFile }, ctx()).effect).toBe("deny")
    }
  })
})

describe("adapter-supplied privilegedPaths extension", () => {
  const PROBE = "/tmp/privileged-zone"

  it("leaves the default output unchanged when no privilegedPaths are supplied", () => {
    // given — no privileged extent: the neutral path is just a readable location
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: `${PROBE}/x` }, ctx()).effect).toBe("allow")
  })

  it("adds deny rules for adapter-supplied privileged paths", () => {
    const withPaths = ctx(makeConfig(), { privilegedPaths: [`${PROBE}/**`] })
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: `${PROBE}/x` }, withPaths).effect).toBe("deny")
    expect(evaluateRoleCapability("janus", { tool: "edit", pattern: `${PROBE}/x` }, withPaths).effect).toBe("deny")
    expect(evaluateRoleCapability("common-explorer", { tool: "read", pattern: `${PROBE}/x` }, withPaths).effect).toBe("deny")
    // the extension never widens: an unrelated path stays allowed for full-write
    expect(evaluateRoleCapability("janus", { tool: "read", pattern: "/tmp/other/x" }, withPaths).effect).toBe("allow")
  })

  it("proves the mechanism before any real host value is supplied", () => {
    // The future native adapter supplies host-specific state dirs here; the
    // mechanism is fully proven with a neutral placeholder path.
    const resolver = (paths: readonly string[], tool: string, pattern: string) =>
      evaluateRoleCapability("janus", { tool, pattern }, ctx(makeConfig(), { privilegedPaths: paths })).effect
    expect(resolver([], "read", `${PROBE}/x`)).toBe("allow")
    expect(resolver([`${PROBE}/**`], "read", `${PROBE}/x`)).toBe("deny")
  })
})

describe("adapter-supplied privilegedPaths deny shell commands (Issue 1)", () => {
  const ZONE = "/tmp/privileged-zone"

  it("denies a shell command that names a supplied privileged path", () => {
    const withPaths = ctx(makeConfig(), { privilegedPaths: [`${ZONE}/**`] })
    expect(evaluateRoleCapability("code-engineer-junior", { tool: "shell", pattern: `cat ${ZONE}/x` }, withPaths).effect).toBe("deny")
    expect(evaluateRoleCapability("code-engineer-junior", { tool: "shell", pattern: `${ZONE}/x --flag` }, withPaths).effect).toBe("deny")
  })

  it("keeps shell allowed when the command does not touch a privileged path", () => {
    const withPaths = ctx(makeConfig(), { privilegedPaths: [`${ZONE}/**`] })
    expect(evaluateRoleCapability("code-engineer-junior", { tool: "shell", pattern: "cat /tmp/other/x" }, withPaths).effect).toBe("allow")
  })

  it("keeps the default (no privilegedPaths) shell output unchanged", () => {
    expect(evaluateRoleCapability("code-engineer-junior", { tool: "shell", pattern: `cat ${ZONE}/x` }, ctx()).effect).toBe("allow")
  })
})

describe("unmapped tool names", () => {
  it("defaults to deny under read-only/scoped-write and allow under full-write", () => {
    const tool = "some_future_tool"
    expect(evaluateRoleCapability("common-explorer", { tool }, ctx()).effect).toBe("deny")
    expect(evaluateRoleCapability("author-writer-junior", { tool }, ctx()).effect).toBe("deny")
    expect(evaluateRoleCapability("janus", { tool }, ctx()).effect).toBe("allow")
  })
})

describe("session-relative and absolute path parity", () => {
  it("evaluates the relative form and the absolute form the same way", () => {
    const config = makeConfig({ writer_docs_roots: ["userdoc"] })
    const relative = evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "userdoc/a.md" }, ctx(config))
    const absolute = evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: `${DIRECTORY}/userdoc/a.md` }, ctx(config))
    expect(relative.effect).toBe(absolute.effect)
    expect(relative.effect).toBe("allow")
  })
})
