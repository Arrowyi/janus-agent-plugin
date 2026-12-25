import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

import {
  AGENT_ROLES,
  LEAF_DISPATCH_DENY,
  ROLE_CAPABILITY_INTENTS,
  JanusPluginConfigSchema,
  compileRoleCapabilityRules,
  evaluateRoleCapability,
  resolvePathContainment,
  type CapabilityEvalContext,
  type JanusPluginConfig,
} from "@janus-agent/agent-runtime"

import { compileOpencodePermissions, type OpenCodePermissionRule } from "./agent-transform.ts"

/**
 * Capability parity fitness function (QS4): the host-neutral
 * `evaluateRoleCapability` must reproduce, for every registered role, exactly
 * what the OpenCode adapter's `compileOpencodePermissions` compiles from the
 * same `RoleCapabilityIntent`. The compiler is the oracle.
 *
 * Scope of the parity claim — stated, never silently narrowed:
 * - It runs on the DEFAULT `CapabilityEvalContext` (no `privilegedPaths`), i.e.
 *   exactly the host-neutral intent surface OpenCode compiles today.
 * - A host that supplies `ctx.privilegedPaths` (a native adapter's
 *   host-specific state dirs) adds deny rules that intentionally sit OUTSIDE
 *   this comparison. That extension is proven separately by
 *   `capability-evaluator.test.ts`.
 * - The probe oracle models the host's two-step check: a concrete `read`/`edit`
 *   target outside the worktree must first clear `external_directory`, then
 *   the tool's own rules decide. Containment uses `resolvePathContainment` so
 *   alias spellings of the same workspace (`/var` vs `/private/var`, a
 *   symlinked TMPDIR) are inside exactly as the host sees them. Arbitrary
 *   in-tree symlink targets are out of this probe set; symlink coverage lives
 *   in `capability-evaluator.test.ts`.
 *
 * Host glob semantics: the pattern `*` matches across `/`. This is the
 * compiler's assumed behavior and is tagged `inferred` in the design record
 * (§0 / OQ2b) — the same assumption is applied on both sides here. Path
 * actions normalize backslashes and drive paths like the evaluator; shell
 * resources stay raw.
 */

const ENV: NodeJS.ProcessEnv = {
  HOME: "/home/u",
  XDG_DATA_HOME: "/xdg/data",
  XDG_STATE_HOME: "/xdg/state",
}
const DIRECTORY = "/work/project"
const PROJECT_ID = "proj-1234abcd"

const WINDOWS_ENV: NodeJS.ProcessEnv = {
  HOME: "C:\\Users\\a",
  XDG_DATA_HOME: "C:\\Users\\a\\data",
  XDG_STATE_HOME: "C:\\Users\\a\\state",
  TMPDIR: "C:\\Users\\a\\Temp",
  TEMP: "C:\\Users\\a\\Temp",
  TMP: "C:\\Users\\a\\Temp",
}
const WINDOWS_LOWER_ENV: NodeJS.ProcessEnv = {
  ...WINDOWS_ENV,
  HOME: "c:\\users\\a",
  TMPDIR: "c:\\users\\a\\Temp",
  TEMP: "c:\\users\\a\\Temp",
  TMP: "c:\\users\\a\\Temp",
}

const ACTIONS = [
  "edit",
  "read",
  "external_directory",
  "shell",
  "subagent",
  "webfetch",
  "websearch",
  "janus-memory_recall",
  "janus_memory_recall",
  ...Object.keys(LEAF_DISPATCH_DENY),
]

function makeConfig(overrides: Partial<JanusPluginConfig> = {}): JanusPluginConfig {
  return JanusPluginConfigSchema.parse(overrides)
}

function makeContext(
  pluginConfig: JanusPluginConfig = makeConfig(),
  overrides: Partial<CapabilityEvalContext> = {},
): CapabilityEvalContext {
  return { env: ENV, pluginConfig, directory: DIRECTORY, ...overrides }
}

function isDrivePath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path)
}

function toForwardSlashes(path: string): string {
  return path.replace(/\\/g, "/")
}

function normalizeDrivePath(path: string): string {
  const slashes = toForwardSlashes(path)
  const drive = slashes.slice(0, 2)
  const segments: string[] = []
  for (const segment of slashes.slice(2).split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return `${drive}/${segments.join("/")}`
}

/** Lexical `resolve` that recognizes drive-letter paths without a POSIX cwd prefix. */
function resolveLexicalPath(target: string, base?: string): string {
  if (isDrivePath(target)) return normalizeDrivePath(target)
  if (base !== undefined && isDrivePath(base)) {
    if (target.startsWith("/")) return normalizeDrivePath(`${base.slice(0, 2)}/${target.replace(/^\/+/, "")}`)
    return normalizeDrivePath(`${base.replace(/\/+$/, "")}/${target}`)
  }
  return base === undefined ? resolve(target) : resolve(base, target)
}

function escapeAndGlob(pattern: string): RegExp {
  // `*` matches across `/` (inferred host semantics); other metacharacters are literal.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`, "s")
}

function resourceForms(pattern: string, directory: string): string[] {
  if (pattern === "*") return ["*"]
  const absolute = pattern.startsWith("/") || isDrivePath(pattern)
  if (absolute) {
    const relativeForm = relative(directory, pattern)
    if (relativeForm !== "" && !relativeForm.startsWith("..") && !isDrivePath(relativeForm)) {
      return [relativeForm, pattern]
    }
    return [pattern]
  }
  const companion = isDrivePath(directory)
    ? `${toForwardSlashes(directory).replace(/\/+$/, "")}/${toForwardSlashes(pattern)}`
    : `${resolve(directory)}/${pattern}`
  return [pattern, companion]
}

function isPathAction(action: string): boolean {
  return action === "edit" || action === "read" || action === "external_directory"
}

/** The OpenCode last-match-wins oracle over an already-compiled rule array. */
function lastMatchEffect(
  rules: readonly OpenCodePermissionRule[],
  action: string,
  resource: string,
  directory: string = DIRECTORY,
): "allow" | "deny" | "ask" {
  let effect: "allow" | "deny" | "ask" = "allow"
  const normalize = isPathAction(action)
  for (const rule of rules) {
    if (!escapeAndGlob(rule.action).test(action)) continue
    const ruleResource = normalize ? toForwardSlashes(rule.resource) : rule.resource
    const forms = resourceForms(resource, directory)
    const matched = forms.some((form) =>
      escapeAndGlob(ruleResource).test(normalize ? toForwardSlashes(form) : form),
    )
    if (!matched) continue
    effect = rule.effect
  }
  return effect
}

/**
 * The host's probe answer: an external concrete `read`/`edit` target is gated
 * by `external_directory` first; when that allows, the tool's own last-match
 * decides. Every other probe is the plain last-match.
 */
function hostEffect(
  rules: readonly OpenCodePermissionRule[],
  action: string,
  resource: string,
  directory: string = DIRECTORY,
): "allow" | "deny" | "ask" {
  const own = lastMatchEffect(rules, action, resource, directory)
  if ((action !== "read" && action !== "edit") || resource === "*") return own
  if (resolvePathContainment(resource, directory).inside) return own
  const absolute = resolveLexicalPath(resource, resolveLexicalPath(directory))
  const gate = lastMatchEffect(rules, "external_directory", absolute, directory)
  return gate === "allow" ? own : gate
}

function expectCompiledParity(ctx: CapabilityEvalContext): void {
  for (const role of AGENT_ROLES) {
    const compiled = compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], ctx)
    const evaluated = compileRoleCapabilityRules(role, ctx)
    // Exact array equality: action, resource, and effect in the same order.
    expect([...evaluated]).toEqual(compiled)
  }
}

function expectProbeParity(ctx: CapabilityEvalContext, resources: readonly string[]): void {
  for (const role of AGENT_ROLES) {
    const compiled = compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], ctx)
    for (const action of ACTIONS) {
      for (const resource of resources) {
        const oracle = hostEffect(compiled, action, resource, ctx.directory)
        const actual = evaluateRoleCapability(role, { tool: action, pattern: resource }, ctx).effect
        if (actual !== oracle) {
          throw new Error(
            `parity mismatch for ${role} ${action} ${resource} (directory ${ctx.directory}): evaluator=${actual} compiler=${oracle}`,
          )
        }
        expect(actual).toBe(oracle)
      }
    }
  }
}

describe("capability parity with the OpenCode permission compiler (default ctx)", () => {
  it("compiles the exact same ordered rule array for all 19 roles", () => {
    expectCompiledParity(makeContext())
  })

  it("agrees on every action/resource probe across every role", () => {
    const ctx = makeContext()
    const designDir = "/xdg/data/janus-agent/design"
    const authorDir = "/xdg/data/janus-agent/author"
    const ledgerDir = "/xdg/data/janus-agent/ledger"
    const liteDir = "/xdg/data/janus-agent/lite"
    const journalDir = "/xdg/state/janus-agent/journal"

    const resources = [
      "*",
      "src/a.ts",
      `${DIRECTORY}/src/a.ts`,
      "userdoc/guide.md",
      `${DIRECTORY}/userdoc/guide.md`,
      `${designDir}/${PROJECT_ID}/d1/design.md`,
      `${authorDir}/${PROJECT_ID}/d1/brief.md`,
      `${ledgerDir}/${PROJECT_ID}/c1.md`,
      `${liteDir}/note.md`,
      `${journalDir}/ses_job.jsonl`,
      "/etc/hosts",
      "git status",
      "git commit -m wip",
      "janus-keys set",
      "janus-milestone snapshot",
      "/opt/bin/janus-milestone snapshot",
      "bun run install:local",
    ]

    expectProbeParity(ctx, resources)
  })

  it("denies janus-milestone shell invocations for both code-engineer seats", () => {
    const ctx = makeContext()
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      const compiled = compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], ctx)
      for (const command of [
        "janus-milestone",
        "janus-milestone snapshot --workspace .",
        "/opt/bin/janus-milestone",
        "/opt/bin/janus-milestone reconcile --mode restore",
      ]) {
        expect(hostEffect(compiled, "shell", command)).toBe("deny")
        expect(evaluateRoleCapability(role, { tool: "shell", pattern: command }, ctx).effect).toBe("deny")
      }
    }
  })

  it("documents that adapter-supplied privilegedPaths sit outside the parity scope", () => {
    const ctx = makeContext()
    const base = compileRoleCapabilityRules("janus", ctx)
    const extended = compileRoleCapabilityRules("janus", {
      ...ctx,
      privilegedPaths: ["/host/privileged/**"],
    })
    // The extension is additive-only: every base rule is preserved in order,
    // and the compiler (which never receives privilegedPaths) equals the base.
    expect(extended.slice(0, base.length)).toEqual([...base])
    expect(extended.length).toBeGreaterThan(base.length)
    const compiled = compileOpencodePermissions(ROLE_CAPABILITY_INTENTS.janus, ctx)
    expect([...base]).toEqual(compiled)
  })
})

describe("capability parity with the OpenCode permission compiler (temp and alias workspaces)", () => {
  it("compiles the exact same ordered rule array for all 19 roles with a workspace under tmpdir()", () => {
    const base = mkdtempSync(join(tmpdir(), "parity-tmp-"))
    try {
      const real = join(base, "real")
      mkdirSync(real)
      const alias = join(base, "alias")
      symlinkSync(real, alias)
      for (const directory of [...new Set([real, alias, realpathSync(real)])]) {
        expectCompiledParity(makeContext(makeConfig(), { directory }))
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("compiles the exact same ordered rule array for all 19 roles when the workspace equals a temp root", () => {
    const base = mkdtempSync(join(tmpdir(), "parity-eq-"))
    try {
      const real = join(base, "real")
      mkdirSync(real)
      const alias = join(base, "alias")
      symlinkSync(real, alias)
      const env = { ...ENV, TMPDIR: alias }
      for (const directory of [alias, real]) {
        expectCompiledParity(makeContext(makeConfig(), { directory, env }))
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("compiles the exact same ordered rule array for all 19 roles on Windows drive-letter contexts", () => {
    expectCompiledParity(makeContext(makeConfig(), { directory: "C:\\Users\\a\\work", env: WINDOWS_ENV }))
    expectCompiledParity(makeContext(makeConfig(), { directory: "C:/Users/a/Temp/ws", env: WINDOWS_ENV }))
    expectCompiledParity(makeContext(makeConfig(), { directory: "c:\\users\\a\\work", env: WINDOWS_LOWER_ENV }))
  })

  it("agrees on POSIX temp paths and an inside-temp workspace across alias spellings", () => {
    const base = mkdtempSync(join(tmpdir(), "parity-ws-"))
    try {
      const realRoot = join(base, "real-tmp")
      mkdirSync(realRoot)
      const aliasRoot = join(base, "alias-tmp")
      symlinkSync(realRoot, aliasRoot)
      const workspace = join(realRoot, "workspace")
      mkdirSync(workspace)
      const workspaceAlias = join(aliasRoot, "workspace")
      const canonical = realpathSync(workspace)
      const env = { ...ENV, TMPDIR: aliasRoot }
      const designDir = "/xdg/data/janus-agent/design"
      const resources = [
        "*",
        "src/a.ts",
        `${workspace}/src/a.ts`,
        `${workspaceAlias}/src/a.ts`,
        `${canonical}/src/a.ts`,
        join(tmpdir(), "other-plugin", "p.json"),
        "/tmp/other-plugin/p.json",
        `${realRoot}/other-plugin/p.json`,
        `${designDir}/proj/d1/design.md`,
        "/etc/hosts",
        "git status",
      ]
      for (const directory of [...new Set([workspace, workspaceAlias, canonical])]) {
        expectProbeParity(makeContext(makeConfig(), { directory, env }), resources)
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("agrees on the equality case (workspace equals a temp root) in both directions", () => {
    const base = mkdtempSync(join(tmpdir(), "parity-eq-probe-"))
    try {
      const real = join(base, "real")
      mkdirSync(real)
      const alias = join(base, "alias")
      symlinkSync(real, alias)
      const env = { ...ENV, TMPDIR: alias }
      const resources = [
        "*",
        "src/a.ts",
        `${alias}/src/a.ts`,
        `${real}/src/a.ts`,
        "/tmp/other-plugin/p.json",
        "git status",
        "janus-milestone snapshot",
      ]
      for (const directory of [alias, real]) {
        expectProbeParity(makeContext(makeConfig(), { directory, env }), resources)
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("agrees on Windows backslash and lowercase-drive forms in both directions", () => {
    const resources = [
      "*",
      "src/a.ts",
      "C:\\Users\\a\\work\\src\\a.ts",
      "c:/Users/a/work/src/a.ts",
      "C:\\Users\\a\\Temp\\f.txt",
      "c:/Users/a/Temp/f.txt",
      "c:\\Users\\a\\Temp\\f.txt",
      "C:/Users/a/Temp/f.txt",
      "C:\\Users\\a\\f.txt",
      "c:/Users/a/f.txt",
      "C:\\Users\\a\\data\\janus-agent\\design\\proj\\d1\\design.md",
      "git status",
    ]
    expectProbeParity(makeContext(makeConfig(), { directory: "C:\\Users\\a\\work", env: WINDOWS_ENV }), resources)
    expectProbeParity(
      makeContext(makeConfig(), { directory: "c:\\users\\a\\work", env: WINDOWS_LOWER_ENV }),
      resources,
    )
  })

  it("agrees on an aliased workspace with a scoped writer-root allow", () => {
    const base = mkdtempSync(join(tmpdir(), "parity-writer-"))
    try {
      const real = join(base, "real")
      mkdirSync(real)
      const alias = join(base, "alias")
      symlinkSync(real, alias)
      const writerConfig = makeConfig({ writer_docs_roots: ["userdoc"] })
      const resources = ["userdoc/guide.md", "userdoc/other.md", "src/a.ts", "git status"]
      for (const directory of [alias, real]) {
        expectProbeParity(makeContext(writerConfig, { directory }), resources)
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
