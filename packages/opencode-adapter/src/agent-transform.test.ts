import { describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  JanusPluginConfigSchema,
  ROLE_CAPABILITY_INTENTS,
  ROLE_DESCRIPTIONS,
  computeProjectId,
  ensureStateDirs,
  type AgentRoleKey,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

import {
  applyAgentDefinitions,
  buildAgentDefinitions,
  compileOpencodePermissions,
  resolveOpencodeInstallRoot,
  type AgentDefinition,
  type OpenCodePermissionRule,
} from "./agent-transform.ts"

const ENV: NodeJS.ProcessEnv = {
  HOME: "/home/u",
  XDG_DATA_HOME: "/x/data",
  XDG_STATE_HOME: "/x/state",
}
const DIRECTORY = "/work/proj"

const DATA = "/x/data/janus-agent"
const DESIGN = `${DATA}/design`
const AUTHOR = `${DATA}/author`
const LEDGER = `${DATA}/ledger`
const LITE = `${DATA}/lite`
const JOURNAL = "/x/state/janus-agent/journal"
/** The project id the ledger grant and the runtime binding scope by. */
const PROJECT_ID = computeProjectId(DIRECTORY)
const LEDGER_PROJECT = `${LEDGER}/${PROJECT_ID}`

/**
 * The permission baseline V2 seeds through `Agent.Info.default(id)`
 * (`@opencode/schema/agent`): an allow-all rule followed by the env-read asks.
 * The plugin's own rules append onto this array, so an unconstrained action
 * (e.g. a plain `read`) still resolves `allow` through the baseline.
 */
const BASELINE: readonly OpenCodePermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "skill", resource: "*@sha256:*", effect: "ask" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

function baselinePermissions(): OpenCodePermissionRule[] {
  return BASELINE.map((rule) => ({ ...rule }))
}

function config(overrides: Partial<JanusPluginConfig> = {}): JanusPluginConfig {
  return JanusPluginConfigSchema.parse(overrides)
}

function compile(role: AgentRoleKey, pluginConfig: JanusPluginConfig = config()): OpenCodePermissionRule[] {
  return compileWith(role, { pluginConfig })
}

function compileWith(
  role: AgentRoleKey,
  overrides: {
    env?: NodeJS.ProcessEnv
    pluginConfig?: JanusPluginConfig
    directory?: string
  } = {},
): OpenCodePermissionRule[] {
  return compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], {
    env: overrides.env ?? ENV,
    pluginConfig: overrides.pluginConfig ?? config(),
    directory: overrides.directory ?? DIRECTORY,
  })
}

/** Mirror V2's `Wildcard.match` (glob `*`/`?`, anchored, slash-insensitive). */
function matches(input: string, pattern: string): boolean {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"
  return new RegExp("^" + escaped + "$", "s").test(normalized)
}

/** Mirror V2's last-match-wins evaluation; `undefined` means "no rule" (inherit). */
function effect(
  rules: readonly OpenCodePermissionRule[],
  action: string,
  resource: string,
): "allow" | "deny" | "ask" | undefined {
  const rule = [...rules].reverse().find((r) => matches(action, r.action) && matches(resource, r.resource))
  return rule?.effect
}

const EXTERNAL = (dir: string, file = "p/x") => `${dir}/${file}`
const DIR_RESOURCE = (dir: string) => `${dir}/p/*`

describe("compileOpencodePermissions: primary/state-owning roles", () => {
  it("janus inherits edits/shell/dispatch and grants externals on the design dir only", () => {
    const rules = compile("janus")
    expect(effect(rules, "edit", "src/a.ts")).toBeUndefined()
    expect(effect(rules, "shell", "bun test")).toBeUndefined()
    expect(effect(rules, "subagent", "x")).toBeUndefined()
    expect(effect(rules, "webfetch", "https://a")).toBeUndefined()
    expect(effect(rules, "janus_dispatch", "*")).toBeUndefined()
    expect(effect(rules, "external_directory", DIR_RESOURCE(DESIGN))).toBe("allow")
    expect(effect(rules, "read", EXTERNAL(DESIGN))).toBe("allow")
    expect(effect(rules, "edit", EXTERNAL(DESIGN))).toBe("allow")
    expect(effect(rules, "external_directory", DIR_RESOURCE(LEDGER))).toBeUndefined()
  })

  it("consultant grants only its own project-scoped ledger dir", () => {
    const rules = compile("consultant")
    expect(effect(rules, "external_directory", DIR_RESOURCE(LEDGER_PROJECT))).toBe("allow")
    expect(effect(rules, "read", EXTERNAL(LEDGER_PROJECT))).toBe("allow")
    expect(effect(rules, "edit", EXTERNAL(LEDGER_PROJECT))).toBe("allow")
    // The grant carries the exact project id, never the cross-project root.
    expect(rules.some((r) => r.resource === `${LEDGER_PROJECT}/**`)).toBe(true)
    expect(rules.some((r) => r.resource === `${LEDGER}/**`)).toBe(false)
    // Another project's ledger dir is outside this project's grant.
    const other = `${LEDGER}/other-project-deadbeef`
    expect(effect(rules, "external_directory", DIR_RESOURCE(other))).toBeUndefined()
    expect(effect(rules, "read", EXTERNAL(other))).toBeUndefined()
    expect(effect(rules, "edit", EXTERNAL(other))).toBeUndefined()
  })

  it("architect grants the design dir", () => {
    const rules = compile("architect")
    expect(effect(rules, "external_directory", DIR_RESOURCE(DESIGN))).toBe("allow")
    expect(effect(rules, "read", EXTERNAL(DESIGN))).toBe("allow")
    expect(effect(rules, "edit", EXTERNAL(DESIGN))).toBe("allow")
  })

  it("author grants both the author and design dirs", () => {
    const rules = compile("author")
    for (const dir of [AUTHOR, DESIGN]) {
      expect(effect(rules, "external_directory", DIR_RESOURCE(dir))).toBe("allow")
      expect(effect(rules, "read", EXTERNAL(dir))).toBe("allow")
      expect(effect(rules, "edit", EXTERNAL(dir))).toBe("allow")
    }
  })

  it("tech-lead denies workspace edits, allows shell, and scopes writes to the design dir", () => {
    const rules = compile("tech-lead")
    expect(effect(rules, "edit", "src/a.ts")).toBe("deny")
    expect(effect(rules, "edit", EXTERNAL(DESIGN))).toBe("allow")
    expect(effect(rules, "external_directory", DIR_RESOURCE(DESIGN))).toBe("allow")
    expect(effect(rules, "shell", "bun test")).toBe("allow")
    expect(effect(rules, "edit", "userdoc/a.md")).toBe("deny")
  })
})

/** The six primaries that hold the system-tmpdir edit grant. */
const TEMP_PRIMARIES: readonly AgentRoleKey[] = [
  "janus",
  "simple",
  "consultant",
  "architect",
  "tech-lead",
  "author",
]

describe("compileOpencodePermissions: system tmpdir grants", () => {
  const tempTargets = ["/tmp/other-plugin/p.json", join(tmpdir(), "other-plugin", "p.json")]

  it("allows edit/read/external_directory on system temp paths for every primary", () => {
    for (const role of TEMP_PRIMARIES) {
      const rules = compile(role)
      for (const target of tempTargets) {
        expect(effect(rules, "external_directory", target)).toBe("allow")
        expect(effect(rules, "read", target)).toBe("allow")
        expect(effect(rules, "edit", target)).toBe("allow")
      }
    }
  })

  it("keeps code-engineer's shared tmpdir allow and denies other temp paths", () => {
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      const rules = compile(role)
      expect(effect(rules, "external_directory", DIR_RESOURCE("/tmp/opencode"))).toBe("allow")
      expect(effect(rules, "read", EXTERNAL("/tmp/opencode"))).toBe("allow")
      expect(effect(rules, "edit", EXTERNAL("/tmp/opencode"))).toBe("allow")
      expect(effect(rules, "external_directory", DIR_RESOURCE("/tmp/other-plugin"))).toBe("deny")
      expect(effect(rules, "external_directory", `${join(tmpdir(), "other-plugin")}/p/*`)).toBe("deny")
      expect(effect(rules, "read", EXTERNAL("/tmp/other-plugin"))).toBeUndefined()
    }
  })

  it("lets the system-tmpdir grant override a host external_directory deny baseline for all six primaries", () => {
    const hostBaseline: OpenCodePermissionRule[] = [
      ...BASELINE.map((rule) => ({ ...rule })),
      { action: "external_directory", resource: "*", effect: "deny" },
    ]
    for (const role of TEMP_PRIMARIES) {
      const full = [...hostBaseline, ...compile(role)]
      for (const target of tempTargets) {
        expect(effect(full, "external_directory", target)).toBe("allow")
        expect(effect(full, "read", target)).toBe("allow")
        expect(effect(full, "edit", target)).toBe("allow")
      }
    }
  })
})

describe("compileOpencodePermissions: simple", () => {
  it("asks for workspace edits but allows the lite workspace, asks for shell minus readonly allows", () => {
    const rules = compile("simple")
    expect(effect(rules, "edit", "src/a.ts")).toBe("ask")
    expect(effect(rules, "edit", EXTERNAL(LITE))).toBe("allow")
    expect(effect(rules, "external_directory", DIR_RESOURCE(LITE))).toBe("allow")
    expect(effect(rules, "read", EXTERNAL(LITE))).toBe("allow")
    expect(effect(rules, "shell", "rm -rf x")).toBe("ask")
    expect(effect(rules, "shell", "git status")).toBe("allow")
    expect(effect(rules, "subagent", "x")).toBe("deny")
    expect(effect(rules, "webfetch", "https://a")).toBe("allow")
    expect(effect(rules, "websearch", "query")).toBe("allow")
    expect(effect(rules, "janus_dispatch", "*")).toBe("deny")
    expect(effect(rules, "janus-memory_memory_prepare", "*")).toBeUndefined()
  })
})

describe("compileOpencodePermissions: code-engineer", () => {
  it("allows workspace edits, denies unlisted externals first, and allows only shared tmp scopes", () => {
    const rules = compile("code-engineer-junior")
    expect(effect(rules, "edit", "src/a.ts")).toBe("allow")
    expect(effect(rules, "external_directory", DIR_RESOURCE("/other"))).toBe("deny")
    expect(effect(rules, "external_directory", DIR_RESOURCE("/tmp/opencode"))).toBe("allow")
    expect(effect(rules, "read", EXTERNAL("/tmp/opencode"))).toBe("allow")
    expect(effect(rules, "edit", EXTERNAL("/tmp/opencode"))).toBe("allow")
    expect(effect(rules, "shell", "bun test")).toBe("allow")
    expect(effect(rules, "shell", "git commit -m x")).toBe("deny")
    expect(effect(rules, "subagent", "x")).toBe("deny")
    expect(effect(rules, "webfetch", "https://a")).toBeUndefined()
    expect(effect(rules, "websearch", "query")).toBeUndefined()
    expect(effect(rules, "janus_dispatch", "*")).toBe("deny")
    expect(effect(rules, "janus-memory_memory_prepare", "*")).toBe("deny")
    expect(effect(rules, "janus_memory_memory_prepare", "*")).toBe("deny")
  })
})

describe("compileOpencodePermissions: code-engineer design docs", () => {
  for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
    it(`${role} reads design.md/plan.md but never edits them or touches other design files`, () => {
      const rules = compile(role)
      const base = `${DESIGN}/proj/id`
      for (const file of [`${base}/design.md`, `${base}/plan.md`]) {
        expect(effect(rules, "external_directory", file)).toBe("allow")
        expect(effect(rules, "read", file)).toBe("allow")
        expect(effect(rules, "edit", file)).toBe("deny")
      }
      for (const file of [`${base}/.baseline-m1/index.pre`, `${base}/.review-m1.patch`]) {
        expect(effect(rules, "read", file)).toBe("deny")
        expect(effect(rules, "edit", file)).toBe("deny")
      }
      expect(effect(rules, "read", EXTERNAL("/tmp/opencode"))).toBe("allow")
      expect(effect(rules, "edit", EXTERNAL("/tmp/opencode"))).toBe("allow")
    })
  }
})

describe("compileOpencodePermissions: author-writer", () => {
  it("denies workspace edits except the relative writer roots, and reads but never edits the author dir", () => {
    const rules = compile("author-writer-senior")
    expect(effect(rules, "edit", "userdoc/a.md")).toBe("allow")
    expect(effect(rules, "edit", "src/a.md")).toBe("deny")
    expect(effect(rules, "external_directory", DIR_RESOURCE(AUTHOR))).toBe("allow")
    expect(effect(rules, "read", EXTERNAL(AUTHOR))).toBe("allow")
    expect(effect(rules, "edit", EXTERNAL(AUTHOR))).toBe("deny")
    expect(effect(rules, "shell", "ls")).toBe("deny")
    expect(effect(rules, "subagent", "x")).toBe("deny")
    expect(effect(rules, "webfetch", "https://a")).toBe("allow")
    expect(effect(rules, "janus_provider_keys", "*")).toBe("deny")
    expect(effect(rules, "janus_memory_x", "*")).toBe("deny")
  })

  it("drops the writer-root allow when writer_docs_roots is empty (read-only fallback)", () => {
    const rules = compile("author-writer-senior", config({ writer_docs_roots: [] }))
    expect(effect(rules, "edit", "userdoc/a.md")).toBe("deny")
  })
})

describe("compileOpencodePermissions: read-only leaves", () => {
  const plainLeaves: AgentRoleKey[] = [
    "common-explorer",
    "consultant-analyst",
    "consultant-critic",
    "consultant-auditor",
  ]

  for (const role of plainLeaves) {
    it(`${role} denies edit/external/shell/subagent/dispatch/memory and allows webfetch`, () => {
      const rules = compile(role)
      expect(effect(rules, "edit", "src/a.ts")).toBe("deny")
      expect(effect(rules, "external_directory", DIR_RESOURCE("/any"))).toBe("deny")
      expect(effect(rules, "external_directory", DIR_RESOURCE(DESIGN))).toBe("deny")
      expect(effect(rules, "read", EXTERNAL(DESIGN))).toBeUndefined()
      expect(effect(rules, "shell", "ls")).toBe("deny")
      expect(effect(rules, "subagent", "x")).toBe("deny")
      expect(effect(rules, "webfetch", "https://a")).toBe("allow")
      expect(effect(rules, "websearch", "query")).toBe("allow")
      expect(effect(rules, "janus_dispatch_wait", "*")).toBe("deny")
      expect(effect(rules, "janus_memory_x", "*")).toBe("deny")
    })
  }

  it("solution-reviewer and code-reviewer add design read allow / edit deny", () => {
    for (const role of ["solution-reviewer", "code-reviewer-senior"] as const) {
      const rules = compile(role)
      expect(effect(rules, "external_directory", DIR_RESOURCE(DESIGN))).toBe("allow")
      expect(effect(rules, "read", EXTERNAL(DESIGN))).toBe("allow")
      expect(effect(rules, "edit", EXTERNAL(DESIGN))).toBe("deny")
    }
  })

  it("author-reviewer adds author + design read allow / edit deny", () => {
    const rules = compile("author-reviewer-senior")
    for (const dir of [AUTHOR, DESIGN]) {
      expect(effect(rules, "external_directory", DIR_RESOURCE(dir))).toBe("allow")
      expect(effect(rules, "read", EXTERNAL(dir))).toBe("allow")
      expect(effect(rules, "edit", EXTERNAL(dir))).toBe("deny")
    }
  })
})

describe("compileOpencodePermissions: journal-dir final denies", () => {
  const roles = Object.keys(ROLE_CAPABILITY_INTENTS) as AgentRoleKey[]
  for (const role of roles) {
    it(`${role} denies external_directory/read/edit under the journal dir last`, () => {
      const rules = compile(role)
      const resource = `${JOURNAL}/proj/job.jsonl`
      expect(effect(rules, "external_directory", resource)).toBe("deny")
      expect(effect(rules, "read", resource)).toBe("deny")
      expect(effect(rules, "edit", resource)).toBe("deny")
      // The journal denies are the trailing rules for every path action.
      const lastEdit = [...rules].reverse().find((r) => r.action === "edit")
      expect(lastEdit?.resource).toBe(`${JOURNAL}/*`)
    })
  }
})

describe("compileOpencodePermissions: last-match-wins ordering", () => {
  it("a later grant overrides the earlier external baseline", () => {
    const rules = compile("code-engineer-junior")
    const externalRules = rules.filter((r) => r.action === "external_directory")
    expect(externalRules[0]).toEqual({ action: "external_directory", resource: "*", effect: "deny" })
    expect(externalRules.at(-1)?.action).toBe("external_directory")
  })

  it("journal deny overrides the code-engineer workspace allow for an edit", () => {
    const rules = compile("code-engineer-junior")
    expect(effect(rules, "edit", `${JOURNAL}/p/j.jsonl`)).toBe("deny")
  })
})

describe("baseline composition (Agent.Info.default + appended role rules)", () => {
  const roles = Object.keys(ROLE_CAPABILITY_INTENTS) as AgentRoleKey[]

  it("resolves inherit cells through the baseline default, not the compiled delta", () => {
    const inheritSamples = [
      ["read", "src/a.ts"],
      ["grep", "src/a.ts"],
      ["skill", "plain-skill"],
      ["unknown_action", "x"],
    ] as const
    for (const role of roles) {
      const delta = compile(role)
      const full = [...BASELINE, ...delta]
      for (const [action, resource] of inheritSamples) {
        if (effect(delta, action, resource) !== undefined) continue
        expect(effect(full, action, resource)).toBe(effect(BASELINE, action, resource))
      }
    }
  })

  it("keeps every explicit compiled cell authoritative over the earlier baseline", () => {
    for (const role of roles) {
      const delta = compile(role)
      const full = [...BASELINE, ...delta]
      const seen = new Set<string>()
      for (const rule of delta) {
        const key = `${rule.action}\u0000${rule.resource}`
        if (seen.has(key)) continue
        seen.add(key)
        expect(effect(full, rule.action, rule.resource)).toBe(
          effect(delta, rule.action, rule.resource),
        )
      }
    }
  })

  it("still honors the baseline env-read asks when the role adds no read rule", () => {
    const full = [...BASELINE, ...compile("janus")]
    expect(effect(full, "read", "config/.env")).toBe("ask")
    expect(effect(full, "read", "config/.env.example")).toBe("allow")
  })
})

/**
 * A temp root with a second spelling (macOS `/var` vs `/private/var`, else a
 * symlinked TMPDIR) and a workspace under both spellings.
 */
function aliasedTempRootWorkspace(): {
  readonly base: string
  readonly env: NodeJS.ProcessEnv
  readonly workspaceReal: string
  readonly workspaceAlias: string
  readonly canonical: string
  readonly spellings: readonly string[]
} {
  const base = mkdtempSync(join(tmpdir(), "janus-oc-ws-"))
  const realRoot = join(base, "real-tmp")
  const aliasRoot = join(base, "alias-tmp")
  mkdirSync(realRoot)
  symlinkSync(realRoot, aliasRoot)
  const workspaceReal = join(realRoot, "workspace")
  mkdirSync(workspaceReal)
  const workspaceAlias = join(aliasRoot, "workspace")
  const canonical = realpathSync(workspaceReal)
  const env: NodeJS.ProcessEnv = { ...ENV, TMPDIR: aliasRoot }
  const spellings = [...new Set([workspaceReal, workspaceAlias, canonical])]
  return { base, env, workspaceReal, workspaceAlias, canonical, spellings }
}

describe("compileOpencodePermissions: workspace protection under an ancestor temp grant", () => {
  it("denies/asks workspace edits across every workspace-root spelling and both directions", () => {
    const { base, env, spellings } = aliasedTempRootWorkspace()
    const sibling = join(tmpdir(), "other-plugin", "p.json")
    try {
      for (const directory of spellings) {
        for (const [role, expected] of [["tech-lead", "deny"], ["simple", "ask"]] as const) {
          const rules = compileWith(role, { directory, env })
          for (const target of ["src/a.ts", ...spellings.map((spelling) => `${spelling}/src/a.ts`)]) {
            expect([role, directory, target, effect(rules, "edit", target)]).toEqual([
              role,
              directory,
              target,
              expected,
            ])
          }
          expect(effect(rules, "edit", sibling)).toBe("allow")
          if (role === "tech-lead") {
            expect(effect(rules, "edit", EXTERNAL(DESIGN))).toBe("allow")
            expect(effect(rules, "external_directory", DIR_RESOURCE(DESIGN))).toBe("allow")
          } else {
            expect(effect(rules, "edit", EXTERNAL(DESIGN))).toBe("ask")
          }
          expect(rules.some((rule) => rule.resource === "**")).toBe(false)
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("keeps simple's lite allow intact over the workspace-edit protection", () => {
    const { base, env, spellings } = aliasedTempRootWorkspace()
    try {
      for (const directory of spellings) {
        const rules = compileWith("simple", {
          directory,
          env,
          pluginConfig: config({ simple_workspace_dir: `${directory}/lite` }),
        })
        expect(effect(rules, "edit", "lite/note.md")).toBe("allow")
        expect(effect(rules, "edit", `${directory}/lite/note.md`)).toBe("allow")
        expect(effect(rules, "edit", "src/a.ts")).toBe("ask")
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("compileOpencodePermissions: workspace equal to a system temp root", () => {
  it("suppresses the bare session-relative grant form and protects every absolute spelling", () => {
    const base = mkdtempSync(join(tmpdir(), "janus-oc-eq-"))
    const real = join(base, "real")
    mkdirSync(real)
    const alias = join(base, "alias")
    symlinkSync(real, alias)
    const env: NodeJS.ProcessEnv = { ...ENV, TMPDIR: alias }
    try {
      for (const directory of [alias, real] as const) {
        const other = directory === alias ? real : alias
        for (const [role, expected] of [["tech-lead", "deny"], ["simple", "ask"]] as const) {
          const rules = compileWith(role, { directory, env })
          expect(rules.some((rule) => rule.action === "edit" && rule.resource === "**")).toBe(false)
          expect(rules.some((rule) => rule.resource.includes("//"))).toBe(false)
          for (const target of ["src/a.ts", `${directory}/src/a.ts`, `${other}/src/a.ts`]) {
            expect([role, directory, target, effect(rules, "edit", target)]).toEqual([
              role,
              directory,
              target,
              expected,
            ])
          }
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("compileOpencodePermissions: Windows drive-letter paths", () => {
  const WINDOWS_ENV: NodeJS.ProcessEnv = {
    HOME: "C:\\Users\\a",
    XDG_DATA_HOME: "C:\\Users\\a\\data",
    XDG_STATE_HOME: "C:\\Users\\a\\state",
    TMPDIR: "C:\\Users\\a\\Temp",
    TEMP: "C:\\Users\\a\\Temp",
    TMP: "C:\\Users\\a\\Temp",
  }

  it("resolves temp grants and workspace denials in both drive-case directions", () => {
    const upper = compileWith("tech-lead", { directory: "C:\\Users\\a\\work", env: WINDOWS_ENV })
    for (const target of ["C:\\Users\\a\\Temp\\f.txt", "c:/Users/a/Temp/f.txt"]) {
      expect(effect(upper, "edit", target)).toBe("allow")
      expect(effect(upper, "external_directory", target)).toBe("allow")
    }
    for (const target of ["C:\\Users\\a\\f.txt", "c:/Users/a/f.txt"]) {
      expect(effect(upper, "edit", target)).toBe("deny")
    }
    const lowercaseEnv: NodeJS.ProcessEnv = {
      ...WINDOWS_ENV,
      HOME: "c:\\users\\a",
      TMPDIR: "c:\\users\\a\\Temp",
      TEMP: "c:\\users\\a\\Temp",
      TMP: "c:\\users\\a\\Temp",
    }
    const lower = compileWith("tech-lead", { directory: "c:\\users\\a\\work", env: lowercaseEnv })
    for (const target of ["c:\\users\\a\\Temp\\f.txt", "C:/users/a/Temp/f.txt"]) {
      expect(effect(lower, "edit", target)).toBe("allow")
      expect(effect(lower, "external_directory", target)).toBe("allow")
    }
    for (const target of ["c:\\users\\a\\f.txt", "C:/users/a/f.txt"]) {
      expect(effect(lower, "edit", target)).toBe("deny")
    }
  })

  it("protects a Windows workspace under a temp root in both drive cases", () => {
    const rules = compileWith("tech-lead", { directory: "C:/Users/a/Temp/ws", env: WINDOWS_ENV })
    for (const target of ["C:/Users/a/Temp/ws/src/a.ts", "c:/Users/a/Temp/ws/src/a.ts"]) {
      expect(effect(rules, "edit", target)).toBe("deny")
    }
    expect(effect(rules, "edit", "C:/Users/a/Temp/f.txt")).toBe("allow")
    expect(rules.some((rule) => rule.resource.includes("//"))).toBe(false)
    expect(rules.some((rule) => rule.resource === "**")).toBe(false)
  })
})

describe("inside-worktree resource forms", () => {
  it("emits the session-relative form for an inside-worktree lite workspace", () => {
    const rules = compileWith("simple", {
      pluginConfig: config({ simple_workspace_dir: `${DIRECTORY}/lite` }),
    })
    // V2 submits the edit as `lite/note.md`, which must match the lite allow,
    // not only the `edit * ask` baseline.
    expect(effect(rules, "edit", "lite/note.md")).toBe("allow")
    expect(effect(rules, "edit", `${DIRECTORY}/lite/note.md`)).toBe("allow")
    expect(effect(rules, "edit", "src/a.ts")).toBe("ask")
  })

  it("emits the session-relative form for an inside-worktree state-dir grant", () => {
    const env: NodeJS.ProcessEnv = { ...ENV, XDG_DATA_HOME: `${DIRECTORY}/.data` }
    const rules = compileWith("tech-lead", { env })
    const designRel = ".data/janus-agent/design"
    const designAbs = `${DIRECTORY}/.data/janus-agent/design`
    // The tech-lead `edit *` deny precedes the grant; the relative/absolute
    // grant forms still win by later position.
    expect(effect(rules, "edit", `${designRel}/proj/design.md`)).toBe("allow")
    expect(effect(rules, "edit", `${designAbs}/proj/design.md`)).toBe("allow")
    expect(effect(rules, "external_directory", `${designRel}/proj/*`)).toBe("allow")
    expect(effect(rules, "read", `${designRel}/proj/design.md`)).toBe("allow")
    expect(effect(rules, "edit", "src/a.ts")).toBe("deny")
  })

  it("keeps an inside-worktree design grant winning over workspace protection for a temp-located workspace", () => {
    const base = mkdtempSync(join(tmpdir(), "janus-oc-desc-"))
    try {
      const workspace = realpathSync(base)
      const env: NodeJS.ProcessEnv = { ...ENV, XDG_DATA_HOME: join(workspace, ".data") }
      const rules = compileWith("tech-lead", { directory: workspace, env })
      const designRel = ".data/janus-agent/design"
      const designAbs = `${workspace}/.data/janus-agent/design`
      // The temp grant covers the workspace, so the protection fires...
      expect(rules.some((rule) => rule.action === "edit" && rule.resource === `${workspace}/**` && rule.effect === "deny")).toBe(true)
      // ...yet the descendant design grant still wins for design files.
      expect(effect(rules, "edit", `${designRel}/proj/design.md`)).toBe("allow")
      expect(effect(rules, "edit", `${designAbs}/proj/design.md`)).toBe("allow")
      expect(effect(rules, "edit", "src/a.ts")).toBe("deny")
      expect(effect(rules, "edit", `${workspace}/src/a.ts`)).toBe("deny")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("keeps an inside-worktree journal deny last and winning over workspace allows", () => {
    const env: NodeJS.ProcessEnv = { ...ENV, XDG_STATE_HOME: `${DIRECTORY}/.state` }
    const rules = compileWith("code-engineer-junior", { env })
    const journalRel = ".state/janus-agent/journal"
    const journalAbs = `${DIRECTORY}/.state/janus-agent/journal`
    // Code Engineer's workspace allow is an earlier rule; the journal deny overrides it.
    expect(rules.some((r) => r.action === "edit" && r.resource === "*" && r.effect === "allow")).toBe(true)
    expect(effect(rules, "edit", `${journalRel}/proj/job.jsonl`)).toBe("deny")
    expect(effect(rules, "read", `${journalRel}/proj/job.jsonl`)).toBe("deny")
    expect(effect(rules, "external_directory", `${journalRel}/proj/*`)).toBe("deny")
    expect(effect(rules, "edit", `${journalAbs}/proj/job.jsonl`)).toBe("deny")
    // The deny also wins once the allow-all baseline is folded underneath.
    expect(effect([...BASELINE, ...rules], "edit", `${journalRel}/proj/job.jsonl`)).toBe("deny")
    // Both journal forms are trailing denies (nothing after them escapes).
    const firstJournal = rules.findIndex(
      (r) => r.resource.startsWith(journalRel) || r.resource.startsWith(journalAbs),
    )
    expect(firstJournal).toBeGreaterThan(-1)
    expect(rules.slice(firstJournal).every((r) => r.effect === "deny")).toBe(true)
  })

  it("keeps outside-worktree targets absolute-only (no relative escape form)", () => {
    const rules = compile("janus")
    const designRules = rules.filter((r) => r.resource.startsWith(`${DESIGN}/**`))
    expect(designRules.length).toBeGreaterThan(0)
    expect(designRules.every((r) => r.resource === `${DESIGN}/**`)).toBe(true)
    expect(rules.some((r) => r.resource.startsWith(".."))).toBe(false)
  })
})

/**
 * Mirror V2's `Agent.Info.default(id)`: a freshly created agent carries the
 * allow-all permission baseline (plus the required `request`/`mode`/`hidden`
 * fields). `update` seeds this shape when the id is absent, exactly as the host
 * does before handing the mutable agent to the transform callback.
 */
function defaultAgent(id: string): Record<string, unknown> {
  return {
    id,
    name: id,
    request: { settings: {}, headers: {}, body: {} },
    mode: "primary",
    hidden: false,
    permissions: baselinePermissions(),
  }
}

function makeEditor(existing: Record<string, unknown> = {}) {
  const agents = new Map<string, unknown>(Object.entries(existing))
  const updates: string[] = []
  return {
    agents,
    updates,
    get: (id: string) => agents.get(id),
    update: (id: string, update: (agent: Record<string, unknown>) => void) => {
      updates.push(id)
      const agent = (agents.get(id) as Record<string, unknown> | undefined) ?? defaultAgent(id)
      update(agent)
      agents.set(id, agent)
    },
    remove: (id: string) => {
      agents.delete(id)
    },
  }
}

async function definitions(pluginConfig: JanusPluginConfig = config()): Promise<AgentDefinition[]> {
  return buildAgentDefinitions({ pluginConfig, namespace: "oc-test", directory: DIRECTORY, env: ENV })
}

describe("buildAgentDefinitions", () => {
  it("builds all 19 roles with V2 mode/system/model/permissions", async () => {
    const defs = await definitions()
    const byName = new Map(defs.map((d) => [d.name, d.target]))
    expect([...byName.keys()].sort()).toEqual([
      "architect", "author", "author-reviewer-junior", "author-reviewer-senior",
      "author-writer-junior", "author-writer-senior", "code-engineer-junior",
      "code-engineer-senior", "code-reviewer-junior", "code-reviewer-senior",
      "common-explorer", "consultant", "consultant-analyst", "consultant-auditor",
      "consultant-critic", "janus", "simple", "solution-reviewer", "tech-lead",
    ])
    expect(byName.get("consultant")?.mode).toBe("primary")
    expect(byName.get("janus")?.mode).toBe("all")
    expect(byName.get("code-engineer-junior")?.mode).toBe("subagent")
    expect(byName.get("code-engineer-junior")?.steps).toBe(200)
    expect(byName.get("code-engineer-junior")?.model).toEqual({ providerID: "opencode-go", id: "glm-5.3-flash" })
    expect(byName.get("code-engineer-senior")?.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash" })
    expect(typeof byName.get("janus")?.system).toBe("string")
    expect(byName.get("janus")?.system?.length).toBeGreaterThan(0)
    expect(byName.get("janus")?.permissions).toEqual(compile("janus"))
  })

  it("omits disabled roles and both delegated author-writer seats", async () => {
    const defs = await definitions(
      config({ simple_enabled: false, writer_delegate_agent: "host-writer" }),
    )
    const names = defs.map((d) => d.name)
    expect(names).not.toContain("simple")
    expect(names).not.toContain("author-writer-junior")
    expect(names).not.toContain("author-writer-senior")
  })

  it("registers the tech-lead agent under exactly config.tech_lead_agent", async () => {
    const pluginConfig = config()
    const defs = await definitions(pluginConfig)
    expect(
      defs.find((definition) => definition.name === pluginConfig.tech_lead_agent)?.target.description,
    ).toBe(ROLE_DESCRIPTIONS["tech-lead"])
  })

  it("forwards explicit installRoot into milestone controller CLI bindings and resolves dist/index.js layout", async () => {
    const defs = await buildAgentDefinitions({
      pluginConfig: config(),
      namespace: "oc-test",
      directory: DIRECTORY,
      env: ENV,
      installRoot: "/opt/janus-oc",
    })
    const byName = new Map(defs.map((d) => [d.name, d.target.system ?? ""]))
    for (const role of ["tech-lead", "janus", "architect"] as const) {
      expect(byName.get(role)).toContain("- Milestone controller CLI: `/opt/janus-oc/bin/janus-milestone`")
    }

    // Repo source layout returns undefined (fallback to bin/janus-milestone).
    expect(resolveOpencodeInstallRoot(import.meta.url)).toBeUndefined()

    // Bundled <root>/dist/index.js with <root>/package.json resolves <root>.
    const base = join(tmpdir(), "opencode")
    mkdirSync(base, { recursive: true })
    const root = mkdtempSync(join(base, "oc-install-root-"))
    try {
      const distDir = join(root, "dist")
      mkdirSync(distDir, { recursive: true })
      const bundleUrl = new URL(`file://${join(distDir, "index.js")}`).href
      expect(resolveOpencodeInstallRoot(bundleUrl)).toBeUndefined()
      writeFileSync(join(root, "package.json"), "{}\n", "utf8")
      expect(resolveOpencodeInstallRoot(bundleUrl)).toBe(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("applyAgentDefinitions", () => {
  const CODING_LANES = new Set(["code-engineer-junior", "code-engineer-senior"])

  it("preserves a user-defined agent and always overwrites both coding lanes", async () => {
    const defs = await definitions()
    const editor = makeEditor({
      janus: { userOwned: true },
      "code-engineer-junior": { stale: true },
      "code-engineer-senior": { stale: true },
    })
    applyAgentDefinitions(editor, defs, CODING_LANES)

    expect(editor.get("janus")).toEqual({ userOwned: true })
    expect(editor.updates).not.toContain("janus")
    expect(editor.updates).toContain("code-engineer-junior")
    expect(editor.updates).toContain("code-engineer-senior")
    expect((editor.get("code-engineer-junior") as { stale?: boolean }).stale).toBeUndefined()
    expect((editor.get("code-engineer-junior") as { mode?: string }).mode).toBe("subagent")
    expect((editor.get("code-engineer-senior") as { stale?: boolean }).stale).toBeUndefined()
    expect((editor.get("code-engineer-senior") as { mode?: string }).mode).toBe("subagent")
  })

  it("appends the compiled role rules onto the seeded allow-all baseline", async () => {
    const defs = await definitions()
    const editor = makeEditor()
    applyAgentDefinitions(editor, defs, CODING_LANES)

    const janus = editor.get("janus") as {
      permissions: OpenCodePermissionRule[]
    }
    expect(janus.permissions.slice(0, BASELINE.length)).toEqual([...BASELINE])
    expect(janus.permissions.slice(BASELINE.length)).toEqual(compile("janus"))
    // A plain internal read has no role rule, so it resolves through the
    // baseline allowance instead of defaulting to `ask`.
    expect(effect(janus.permissions, "read", "src/a.ts")).toBe("allow")

    // The coding lane is removed and recreated, yet still starts from the baseline and
    // its own explicit deny wins by last match.
    const codeEngineer = editor.get("code-engineer-junior") as {
      permissions: OpenCodePermissionRule[]
    }
    expect(codeEngineer.permissions.slice(0, BASELINE.length)).toEqual([...BASELINE])
    expect(effect(codeEngineer.permissions, "read", "src/a.ts")).toBe("allow")
    expect(effect(codeEngineer.permissions, "janus_dispatch", "*")).toBe("deny")
  })

  it("is idempotent across repeated transform passes (reload semantics)", async () => {
    const defs = await definitions()
    const editor = makeEditor()
    applyAgentDefinitions(editor, defs, CODING_LANES)
    const firstJanus = editor.get("janus")
    const countAfterFirst = editor.agents.size
    applyAgentDefinitions(editor, defs, CODING_LANES)
    expect(editor.agents.size).toBe(countAfterFirst)
    expect(editor.get("janus")).toEqual(firstJanus)
    expect(editor.updates.filter((id) => id === "janus")).toHaveLength(1)
  })
})

describe("ensureStateDirs", () => {
  it("creates the project-scoped ledger directory", () => {
    const root = mkdtempSync(join(tmpdir(), "janus-state-"))
    const env: NodeJS.ProcessEnv = {
      HOME: join(root, "home"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
    }
    try {
      ensureStateDirs(config(), env, DIRECTORY)
      const ledgerRoot = join(root, "data", "janus-agent", "ledger")
      expect(existsSync(join(ledgerRoot, PROJECT_ID))).toBe(true)
      // The cross-project root exists as the parent but the project dir is the
      // directory the grant and the runtime binding name.
      expect(existsSync(join(ledgerRoot, computeProjectId("/work/other")))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
