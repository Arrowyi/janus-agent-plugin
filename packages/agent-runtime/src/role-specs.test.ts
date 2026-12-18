import { describe, expect, it } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"

import {
  AGENT_ROLES,
  CODE_ENGINEER_BASH_DENY_RULES,
  COMMON_EXPLORER_DESCRIPTION,
  LEAF_DISPATCH_DENY,
  READONLY_BASH_RULES,
  ROLE_CAPABILITY_INTENTS,
  ROLE_DESCRIPTIONS,
  computeProjectId,
  isAuthorReviewerRole,
  isAuthorWriterRole,
  isCodeEngineerRole,
  isCodeReviewerRole,
  getRoleSeniority,
  resolveAgentRoleMap,
  resolveAuthorStateDir,
  resolveCapabilityDirPatterns,
  resolveDesignStateDir,
  resolveJournalStateDir,
  resolveLedgerStateDir,
  resolveRoleRegistrations,
  resolveSimpleWorkspaceDir,
  type AgentRoleKey,
  type CapabilityDir,
  type CapabilityRule,
  type ExternalDirGrant,
  type RoleCapabilityIntent,
} from "./role-specs.ts"
import { JanusPluginConfigSchema, type JanusPluginConfig } from "./plugin-config.ts"

const ENV: NodeJS.ProcessEnv = {
  HOME: "/home/test-user",
  XDG_DATA_HOME: "/xdg/data",
  XDG_STATE_HOME: "/xdg/state",
}

const CONFIG: JanusPluginConfig = JanusPluginConfigSchema.parse({})

const CONTEXT = { env: ENV, pluginConfig: CONFIG, directory: "/work/project" }

function intentFor(role: AgentRoleKey): RoleCapabilityIntent {
  return ROLE_CAPABILITY_INTENTS[role]
}

function literalRule(role: AgentRoleKey, pattern: string): CapabilityRule | undefined {
  return intentFor(role).shell.rules?.find(
    (rule) => rule.target.kind === "literal" && rule.target.pattern === pattern,
  )
}

function editDirRule(role: AgentRoleKey, dir: CapabilityDir): CapabilityRule | undefined {
  return intentFor(role).workspaceEdit.rules?.find(
    (rule) => rule.target.kind === "dir" && rule.target.dir === dir,
  )
}

function sortedByDir<T extends { readonly dir: CapabilityDir }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.dir.localeCompare(b.dir))
}

/** Pin the complete external-grant set so an extra unauthorized grant fails. */
function expectGrants(role: AgentRoleKey, expected: readonly ExternalDirGrant[]): void {
  expect(sortedByDir(intentFor(role).external.grants ?? [])).toEqual(sortedByDir(expected))
}

/** Pin the complete workspace-edit rule set so an extra allow rule fails. */
function expectEditRules(role: AgentRoleKey, expected: readonly CapabilityRule[]): void {
  expect(intentFor(role).workspaceEdit.rules ?? []).toEqual(expected)
}

describe("role specs", () => {
  it("owns all 19 role keys", () => {
    expect(AGENT_ROLES).toHaveLength(19)
    expect([...AGENT_ROLES].map(String).sort()).toEqual(
      [
        "architect",
        "author",
        "author-reviewer-junior",
        "author-reviewer-senior",
        "author-writer-junior",
        "author-writer-senior",
        "code-engineer-junior",
        "code-engineer-senior",
        "code-reviewer-junior",
        "code-reviewer-senior",
        "common-explorer",
        "consultant",
        "consultant-analyst",
        "consultant-auditor",
        "consultant-critic",
        "janus",
        "simple",
        "solution-reviewer",
        "tech-lead",
      ].sort(),
    )
  })

  it("provides a non-empty description for every role", () => {
    for (const role of AGENT_ROLES) {
      expect(typeof ROLE_DESCRIPTIONS[role]).toBe("string")
      expect(ROLE_DESCRIPTIONS[role].length).toBeGreaterThan(0)
    }
  })

  it("COMMON_EXPLORER_DESCRIPTION names tech-lead and not code-engineer", () => {
    expect(COMMON_EXPLORER_DESCRIPTION).toContain("tech-lead")
    expect(COMMON_EXPLORER_DESCRIPTION).not.toContain("code-engineer")
    expect(ROLE_DESCRIPTIONS["common-explorer"]).toBe(COMMON_EXPLORER_DESCRIPTION)
  })
})

describe("resolveRoleRegistrations", () => {
  it("registers all 19 roles in family order, enabled by default", () => {
    const registrations = resolveRoleRegistrations(CONFIG)
    expect(registrations.map((registration) => registration.role)).toEqual([...AGENT_ROLES])
    expect(registrations.every((registration) => registration.enabled)).toBe(true)
  })

  it("pins the serving mode and step cap per role", () => {
    const modeOf = (role: AgentRoleKey): string =>
      resolveRoleRegistrations(CONFIG).find((registration) => registration.role === role)!.mode
    for (const role of ["janus", "simple", "tech-lead"] as const) expect(modeOf(role)).toBe("all")
    for (const role of ["consultant", "architect", "author"] as const) expect(modeOf(role)).toBe("primary")
    for (const role of AGENT_ROLES) {
      if (["janus", "simple", "tech-lead", "consultant", "architect", "author"].includes(role)) continue
      expect(modeOf(role)).toBe("subagent")
    }
    const stepsOf = (role: AgentRoleKey): number | undefined =>
      resolveRoleRegistrations(CONFIG).find((registration) => registration.role === role)!.steps
    for (const seat of ["code-engineer-junior", "code-engineer-senior", "author-writer-junior", "author-writer-senior"] as const) {
      expect(stepsOf(seat)).toBe(CONFIG.subagent_steps)
    }
    expect(
      resolveRoleRegistrations(CONFIG).filter(
        (registration) =>
          !["code-engineer-junior", "code-engineer-senior", "author-writer-junior", "author-writer-senior"].includes(registration.role) &&
          registration.steps !== undefined,
      ),
    ).toEqual([])
  })

  it("disables both bundled author-writer seats when writer_delegate_agent is configured", () => {
    const delegated = JanusPluginConfigSchema.parse({ writer_delegate_agent: "host-writer" })
    const registrations = resolveRoleRegistrations(delegated)
    for (const role of ["author-writer-junior", "author-writer-senior"] as const) {
      expect(registrations.find((registration) => registration.role === role)!.enabled).toBe(false)
    }
    expect(registrations.find((registration) => registration.role === "janus")!.enabled).toBe(true)
  })
})

describe("resolveAgentRoleMap", () => {
  it("maps every configured agent name to its canonical role", () => {
    const roleMap = resolveAgentRoleMap(CONFIG)
    for (const registration of resolveRoleRegistrations(CONFIG)) {
      expect(roleMap.get(registration.agentName)).toBe(registration.role)
    }
    expect(roleMap.size).toBe(AGENT_ROLES.length)
  })

  it("maps a configured writer_delegate_agent to author-writer-senior", () => {
    const roleMap = resolveAgentRoleMap(JanusPluginConfigSchema.parse({ writer_delegate_agent: "host-writer" }))
    expect(roleMap.get("host-writer")).toBe("author-writer-senior")
    expect(roleMap.size).toBe(AGENT_ROLES.length + 1)
  })
})

describe("role-group predicates", () => {
  it("matches exactly the roles of their split group", () => {
    const groupOf = (role: AgentRoleKey): string[] => {
      const group = role.replace(/-(junior|senior)$/, "")
      const flags: ReadonlyArray<readonly [string, (r: AgentRoleKey) => boolean]> = [
        ["code-engineer", isCodeEngineerRole],
        ["code-reviewer", isCodeReviewerRole],
        ["author-writer", isAuthorWriterRole],
        ["author-reviewer", isAuthorReviewerRole],
      ]
      return flags.filter(([, predicate]) => predicate(role)).map(([name]) => name)
    }
    for (const role of AGENT_ROLES) {
      const split = /^(code-engineer|code-reviewer|author-writer|author-reviewer)-(junior|senior)$/.exec(role)
      const expectedGroup = split?.[1]
      expect(groupOf(role)).toEqual(expectedGroup === undefined ? [] : [expectedGroup])
    }
  })
})

describe("resolveDesignStateDir", () => {
  it("resolves to $XDG_DATA_HOME/janus-agent/design with a HOME fallback", () => {
    expect(resolveDesignStateDir({ XDG_DATA_HOME: "/xdg-data" } as NodeJS.ProcessEnv)).toBe(
      "/xdg-data/janus-agent/design",
    )
    expect(resolveDesignStateDir({ HOME: "/home/test-user" } as NodeJS.ProcessEnv)).toBe(
      "/home/test-user/.local/share/janus-agent/design",
    )
  })
})

describe("resolveLedgerStateDir", () => {
  it("resolves to $XDG_DATA_HOME/janus-agent/ledger with a HOME fallback", () => {
    expect(resolveLedgerStateDir({ XDG_DATA_HOME: "/xdg-data" } as NodeJS.ProcessEnv)).toBe(
      "/xdg-data/janus-agent/ledger",
    )
    expect(resolveLedgerStateDir({ HOME: "/home/test-user" } as NodeJS.ProcessEnv)).toBe(
      "/home/test-user/.local/share/janus-agent/ledger",
    )
  })
})

describe("resolveAuthorStateDir", () => {
  it("defaults under XDG data home with the janus-agent/author suffix", () => {
    expect(resolveAuthorStateDir(ENV)).toBe("/xdg/data/janus-agent/author")
  })

  it("falls back to HOME/.local/share when XDG_DATA_HOME is unset", () => {
    expect(resolveAuthorStateDir({ HOME: "/home/test-user" } as NodeJS.ProcessEnv)).toBe(
      "/home/test-user/.local/share/janus-agent/author",
    )
  })
})

describe("resolveSimpleWorkspaceDir", () => {
  it("defaults under XDG data home", () => {
    expect(resolveSimpleWorkspaceDir(CONFIG, ENV)).toBe("/xdg/data/janus-agent/lite")
  })

  it("falls back to HOME/.local/share when XDG_DATA_HOME is unset", () => {
    expect(resolveSimpleWorkspaceDir(CONFIG, { HOME: "/home/test-user" } as NodeJS.ProcessEnv)).toBe(
      "/home/test-user/.local/share/janus-agent/lite",
    )
  })

  it("honors simple_workspace_dir when configured", () => {
    const configured = { ...CONFIG, simple_workspace_dir: "/custom/lite-ws" }
    expect(resolveSimpleWorkspaceDir(configured, { HOME: "/home/test-user" } as NodeJS.ProcessEnv)).toBe(
      "/custom/lite-ws",
    )
  })
})

describe("resolveJournalStateDir", () => {
  it("resolves to $XDG_STATE_HOME/janus-agent/journal with a HOME fallback", () => {
    expect(
      resolveJournalStateDir({ XDG_STATE_HOME: "/xdg-state" } as NodeJS.ProcessEnv),
    ).toBe("/xdg-state/janus-agent/journal")
    expect(resolveJournalStateDir({ HOME: "/home/test-user" } as NodeJS.ProcessEnv)).toBe(
      "/home/test-user/.local/state/janus-agent/journal",
    )
  })
})

describe("computeProjectId", () => {
  it("is stable for the same directory and shaped as basename-<8 hex>", () => {
    const first = computeProjectId("/tmp/project")
    const second = computeProjectId("/tmp/project")
    expect(first).toBe(second)
    expect(first).toMatch(/^[a-z0-9-]+-[0-9a-f]{8}$/)
    expect(first.startsWith("project-")).toBe(true)
  })

  it("sanitizes the basename and distinguishes same-named projects by hash", () => {
    const a = computeProjectId("/work/My Project")
    const b = computeProjectId("/elsewhere/My Project")
    expect(a.startsWith("my-project-")).toBe(true)
    expect(a).not.toBe(b)
  })
})

const DENY_KEYS = [
  "git add*",
  "git commit*",
  "git push*",
  "git reset*",
  "git checkout*",
  "git restore*",
  "git clean*",
  "git stash*",
  "git rm*",
  "git mv*",
  "git switch*",
  "git rebase*",
  "git merge*",
  "git pull*",
  "git apply*",
  "git am*",
  "git cherry-pick*",
  "git revert*",
  "svn commit*",
  "svn revert*",
  "hg commit*",
  "hg push*",
  "hg revert*",
  "rm -rf *",
  "sudo *",
  "janus-keys*",
  "*/janus-keys*",
  "janus-config*",
  "*/janus-config*",
  "janus-grok*",
  "*/janus-grok*",
  "janus-uninstall*",
  "*/janus-uninstall*",
  "janus-milestone*",
  "*/janus-milestone*",
  "bun run install:local*",
  "bun *install-local*",
  "bun run uninstall*",
  "bun *uninstall-local*",
] as const

describe("shared rule constants", () => {
  it("LEAF_DISPATCH_DENY pins exactly the seven denied plugin tools", () => {
    const keys = Object.keys(LEAF_DISPATCH_DENY)
    expect(keys).toHaveLength(7)
    expect(keys.sort()).toEqual(
      [
        "janus_config",
        "janus_dispatch",
        "janus_dispatch_cancel",
        "janus_dispatch_continue",
        "janus_dispatch_wait",
        "janus_permission_reply",
        "janus_provider_keys",
      ].sort(),
    )
    for (const value of Object.values(LEAF_DISPATCH_DENY)) expect(value).toBe("deny")
  })

  it("CODE_ENGINEER_BASH_DENY_RULES pins the 39 denied shell patterns", () => {
    expect(Object.keys(CODE_ENGINEER_BASH_DENY_RULES)).toEqual([...DENY_KEYS])
    expect(Object.keys(CODE_ENGINEER_BASH_DENY_RULES)).toHaveLength(39)
    for (const value of Object.values(CODE_ENGINEER_BASH_DENY_RULES)) expect(value).toBe("deny")
  })

  it("READONLY_BASH_RULES only grants inspection commands", () => {
    for (const value of Object.values(READONLY_BASH_RULES)) expect(value).toBe("allow")
    expect(READONLY_BASH_RULES["cat *"]).toBe("allow")
    expect(READONLY_BASH_RULES["git status"]).toBe("allow")
    expect(READONLY_BASH_RULES["rm *"]).toBeUndefined()
    expect(READONLY_BASH_RULES["git commit"]).toBeUndefined()
  })

  it("getRoleSeniority owns the junior/senior split-role vocabulary", () => {
    for (const role of ["code-engineer-junior", "code-reviewer-junior", "author-writer-junior", "author-reviewer-junior"] as const) {
      expect(getRoleSeniority(role)).toBe("junior")
    }
    for (const role of ["code-engineer-senior", "code-reviewer-senior", "author-writer-senior", "author-reviewer-senior", "tech-lead", "solution-reviewer"] as const) {
      expect(getRoleSeniority(role)).toBe("senior")
    }
  })
})

describe("journal dir final denies (all 19 roles)", () => {
  const journalPatterns = [`${resolveJournalStateDir(ENV)}/*`]

  for (const role of AGENT_ROLES) {
    it(`${role} denies external_directory/read/edit on the journal dir`, () => {
      const journal = intentFor(role).journal
      expect(journal.dir).toBe("journal")
      expect(journal.externalDirectory).toBe("deny")
      expect(journal.read).toBe("deny")
      expect(journal.edit).toBe("deny")
      expect(resolveCapabilityDirPatterns(journal.dir, CONTEXT)).toEqual(journalPatterns)
    })
  }
})

describe("matrix: primary seats inherit and grant their state dirs", () => {
  it("janus inherits every family and grants design read+edit", () => {
    const intent = intentFor("janus")
    expect(intent.workspaceEdit.effect).toBe("inherit")
    expect(intent.external.effect).toBe("inherit")
    expect(intent.shell.effect).toBe("inherit")
    expect(intent.subagent).toBe("inherit")
    expect(intent.webfetch).toBe("inherit")
    expect(intent.dispatch).toBe("inherit")
    expect(intent.memory).toBe("inherit")
    expectGrants("janus", [{ dir: "design", externalDirectory: "allow", read: "allow", edit: "allow" }])
  })

  it("consultant inherits every family and grants the ledger read+edit", () => {
    const intent = intentFor("consultant")
    expect(intent.workspaceEdit.effect).toBe("inherit")
    expect(intent.external.effect).toBe("inherit")
    expect(intent.shell.effect).toBe("inherit")
    expect(intent.subagent).toBe("inherit")
    expect(intent.webfetch).toBe("inherit")
    expect(intent.dispatch).toBe("inherit")
    expect(intent.memory).toBe("inherit")
    expectGrants("consultant", [
      { dir: "ledger", externalDirectory: "allow", read: "allow", edit: "allow" },
    ])
    // The ledger resolver owns the project scope: the grant names this
    // project's subdirectory, never the cross-project ledger root.
    expect(resolveCapabilityDirPatterns("ledger", CONTEXT)).toEqual([
      `${resolveLedgerStateDir(ENV)}/${computeProjectId(CONTEXT.directory)}/**`,
    ])
  })

  it("architect inherits every family and grants design read+edit", () => {
    const intent = intentFor("architect")
    expect(intent.workspaceEdit.effect).toBe("inherit")
    expect(intent.external.effect).toBe("inherit")
    expect(intent.shell.effect).toBe("inherit")
    expect(intent.subagent).toBe("inherit")
    expect(intent.webfetch).toBe("inherit")
    expect(intent.dispatch).toBe("inherit")
    expect(intent.memory).toBe("inherit")
    expectGrants("architect", [
      { dir: "design", externalDirectory: "allow", read: "allow", edit: "allow" },
    ])
  })

  it("author inherits every family and grants author + design read+edit", () => {
    const intent = intentFor("author")
    expect(intent.workspaceEdit.effect).toBe("inherit")
    expect(intent.external.effect).toBe("inherit")
    expect(intent.shell.effect).toBe("inherit")
    expect(intent.subagent).toBe("inherit")
    expect(intent.webfetch).toBe("inherit")
    expect(intent.dispatch).toBe("inherit")
    expect(intent.memory).toBe("inherit")
    expectGrants("author", [
      { dir: "author", externalDirectory: "allow", read: "allow", edit: "allow" },
      { dir: "design", externalDirectory: "allow", read: "allow", edit: "allow" },
    ])
  })

  it("tech-lead denies workspace edit, allows shell, and grants design read+edit", () => {
    const intent = intentFor("tech-lead")
    expect(intent.workspaceEdit.effect).toBe("deny")
    expect(intent.workspaceEdit.rules ?? []).toEqual([])
    expect(intent.external.effect).toBe("inherit")
    expect(intent.shell.effect).toBe("allow")
    expect(intent.shell.rules ?? []).toEqual([])
    expect(intent.subagent).toBe("inherit")
    expect(intent.webfetch).toBe("inherit")
    expect(intent.dispatch).toBe("inherit")
    expect(intent.memory).toBe("inherit")
    expectGrants("tech-lead", [
      { dir: "design", externalDirectory: "allow", read: "allow", edit: "allow" },
    ])
  })
})

describe("matrix: simple", () => {
  it("asks for edits with a lite-workspace allow", () => {
    const intent = intentFor("simple")
    expect(intent.workspaceEdit.effect).toBe("ask")
    expect(editDirRule("simple", "lite")).toEqual({
      target: { kind: "dir", dir: "lite" },
      effect: "allow",
    })
    expectEditRules("simple", [{ target: { kind: "dir", dir: "lite" }, effect: "allow" }])
    expect(resolveCapabilityDirPatterns("lite", CONTEXT)).toEqual([
      `${resolveSimpleWorkspaceDir(CONFIG, ENV)}/**`,
    ])
  })

  it("inherits external access except the lite workspace read+edit allow", () => {
    const intent = intentFor("simple")
    expect(intent.external.effect).toBe("inherit")
    expectGrants("simple", [
      { dir: "lite", externalDirectory: "allow", read: "allow", edit: "allow" },
    ])
  })

  it("asks for shell with READONLY_BASH_RULES allows, denies subagent/dispatch, allows webfetch, inherits memory", () => {
    const intent = intentFor("simple")
    expect(intent.shell.effect).toBe("ask")
    expect(intent.shell.rules).toHaveLength(Object.keys(READONLY_BASH_RULES).length)
    for (const [pattern, effect] of Object.entries(READONLY_BASH_RULES)) {
      expect(literalRule("simple", pattern)?.effect).toBe(effect)
    }
    expect(intent.subagent).toBe("deny")
    expect(intent.webfetch).toBe("allow")
    expect(intent.dispatch).toBe("deny")
    expect(intent.memory).toBe("inherit")
  })
})

describe("matrix: code-engineer seats", () => {
  for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
    it(`${role} allows workspace edits`, () => {
      expect(intentFor(role).workspaceEdit.effect).toBe("allow")
      expect(intentFor(role).workspaceEdit.rules ?? []).toEqual([])
    })

    it(`${role} denies external access except the shared tmpdir read+edit allow`, () => {
      const intent = intentFor(role)
      expect(intent.external.effect).toBe("deny")
      expectGrants(role, [
        { dir: "shared-tmpdir", externalDirectory: "allow", read: "allow", edit: "allow" },
        { dir: "design", externalDirectory: "allow", read: "deny", edit: "deny" },
        { dir: "design-docs", externalDirectory: "inherit", read: "allow", edit: "inherit" },
      ])
      const tmp = tmpdir()
      // Derive the expected scopes from the same inputs as the implementation so
      // the assertion stays portable across hosts whose tmpdir aliases collapse.
      const expectedScopes = [
        ...new Set([
          `${tmp}/opencode`,
          `${realpathSync(tmp)}/opencode`,
          "/tmp/opencode",
          "/private/tmp/opencode",
        ]),
      ].map((scopeDir) => `${scopeDir}/**`)
      expect(resolveCapabilityDirPatterns("shared-tmpdir", CONTEXT)).toEqual(expectedScopes)
    })

    it(`${role} resolves design-docs to the design.md and plan.md globs under the design dir`, () => {
      const designDir = resolveDesignStateDir(CONTEXT.env)
      expect(resolveCapabilityDirPatterns("design-docs", CONTEXT)).toEqual([
        `${designDir}/**/design.md`,
        `${designDir}/**/plan.md`,
      ])
    })

    it(`${role} allows shell minus CODE_ENGINEER_BASH_DENY_RULES, denies subagent/dispatch/memory, inherits webfetch`, () => {
      const intent = intentFor(role)
      expect(intent.shell.effect).toBe("allow")
      expect(intent.shell.rules).toHaveLength(Object.keys(CODE_ENGINEER_BASH_DENY_RULES).length)
      for (const [pattern, effect] of Object.entries(CODE_ENGINEER_BASH_DENY_RULES)) {
        expect(literalRule(role, pattern)?.effect).toBe(effect)
      }
      expect(intent.subagent).toBe("deny")
      expect(intent.webfetch).toBe("inherit")
      expect(intent.dispatch).toBe("deny")
      expect(intent.memory).toBe("deny")
    })
  }
})

describe("matrix: author-writer seats", () => {
  for (const role of ["author-writer-junior", "author-writer-senior"] as const) {
    it(`${role} denies workspace edits except the writer roots allow`, () => {
      const intent = intentFor(role)
      expect(intent.workspaceEdit.effect).toBe("deny")
      expect(editDirRule(role, "writer-roots")).toEqual({
        target: { kind: "dir", dir: "writer-roots" },
        effect: "allow",
      })
      expectEditRules(role, [
        { target: { kind: "dir", dir: "writer-roots" }, effect: "allow" },
      ])
      expect(resolveCapabilityDirPatterns("writer-roots", CONTEXT)).toEqual(
        CONFIG.writer_docs_roots.map((root) => `${root}/**`),
      )
    })

    it(`${role} denies external access except author-dir read allow / edit deny`, () => {
      const intent = intentFor(role)
      expect(intent.external.effect).toBe("deny")
      expectGrants(role, [
        { dir: "author", externalDirectory: "allow", read: "allow", edit: "deny" },
      ])
    })

    it(`${role} denies shell/subagent/dispatch/memory and allows webfetch`, () => {
      const intent = intentFor(role)
      expect(intent.shell.effect).toBe("deny")
      expect(intent.subagent).toBe("deny")
      expect(intent.webfetch).toBe("allow")
      expect(intent.dispatch).toBe("deny")
      expect(intent.memory).toBe("deny")
    })
  }
})

describe("matrix: read-only research leaves", () => {
  const researchLeaves: AgentRoleKey[] = [
    "common-explorer",
    "consultant-analyst",
    "consultant-critic",
    "consultant-auditor",
  ]

  for (const role of researchLeaves) {
    it(`${role} denies edit/external/shell/subagent/dispatch/memory and allows webfetch`, () => {
      const intent = intentFor(role)
      expect(intent.workspaceEdit.effect).toBe("deny")
      expect(intent.external.effect).toBe("deny")
      expect(intent.external.grants ?? []).toEqual([])
      expect(intent.shell.effect).toBe("deny")
      expect(intent.subagent).toBe("deny")
      expect(intent.webfetch).toBe("allow")
      expect(intent.dispatch).toBe("deny")
      expect(intent.memory).toBe("deny")
    })
  }
})

describe("matrix: reviewer seats", () => {
  it("solution-reviewer and both code-reviewer seats add design read allow / edit deny", () => {
    for (const role of ["solution-reviewer", "code-reviewer-junior", "code-reviewer-senior"] as const) {
      const intent = intentFor(role)
      expect(intent.workspaceEdit.effect).toBe("deny")
      expect(intent.external.effect).toBe("deny")
      expect(intent.shell.effect).toBe("deny")
      expect(intent.subagent).toBe("deny")
      expect(intent.webfetch).toBe("allow")
      expect(intent.dispatch).toBe("deny")
      expect(intent.memory).toBe("deny")
      expectGrants(role, [
        { dir: "design", externalDirectory: "allow", read: "allow", edit: "deny" },
      ])
    }
  })

  it("both author-reviewer seats add author + design read allow / edit deny", () => {
    for (const role of ["author-reviewer-junior", "author-reviewer-senior"] as const) {
      const intent = intentFor(role)
      expect(intent.workspaceEdit.effect).toBe("deny")
      expect(intent.external.effect).toBe("deny")
      expect(intent.shell.effect).toBe("deny")
      expect(intent.subagent).toBe("deny")
      expect(intent.webfetch).toBe("allow")
      expect(intent.dispatch).toBe("deny")
      expect(intent.memory).toBe("deny")
      expectGrants(role, [
        { dir: "author", externalDirectory: "allow", read: "allow", edit: "deny" },
        { dir: "design", externalDirectory: "allow", read: "allow", edit: "deny" },
      ])
    }
  })
})
