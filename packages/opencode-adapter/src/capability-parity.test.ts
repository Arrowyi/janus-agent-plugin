import { describe, expect, it } from "bun:test"
import { relative, resolve } from "node:path"

import {
  AGENT_ROLES,
  LEAF_DISPATCH_DENY,
  ROLE_CAPABILITY_INTENTS,
  JanusPluginConfigSchema,
  compileRoleCapabilityRules,
  evaluateRoleCapability,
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
 *   the tool's own rules decide.
 *
 * Host glob semantics: the pattern `*` matches across `/`. This is the
 * compiler's assumed behavior and is tagged `inferred` in the design record
 * (§0 / OQ2b) — the same assumption is applied on both sides here.
 */

const ENV: NodeJS.ProcessEnv = {
  HOME: "/home/u",
  XDG_DATA_HOME: "/xdg/data",
  XDG_STATE_HOME: "/xdg/state",
}
const DIRECTORY = "/work/project"
const PROJECT_ID = "proj-1234abcd"

function makeConfig(): JanusPluginConfig {
  return JanusPluginConfigSchema.parse({})
}

function makeContext(pluginConfig: JanusPluginConfig = makeConfig()): CapabilityEvalContext {
  return { env: ENV, pluginConfig, directory: DIRECTORY }
}

function escapeAndGlob(pattern: string): RegExp {
  // `*` matches across `/` (inferred host semantics); other metacharacters are literal.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`)
}

function resourceForms(pattern: string, directory: string): string[] {
  if (pattern === "*") return ["*"]
  const absolute = pattern.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(pattern)
  if (absolute) {
    const relativeForm = relative(directory, pattern)
    if (relativeForm !== "" && !relativeForm.startsWith("..") && !/^[a-zA-Z]:[\\/]/.test(relativeForm)) {
      return [relativeForm, pattern]
    }
    return [pattern]
  }
  return [pattern, `${resolve(directory)}/${pattern}`]
}

/** The OpenCode last-match-wins oracle over an already-compiled rule array. */
function lastMatchEffect(
  rules: readonly OpenCodePermissionRule[],
  action: string,
  resource: string,
  directory: string = DIRECTORY,
): "allow" | "deny" | "ask" {
  let effect: "allow" | "deny" | "ask" = "allow"
  for (const rule of rules) {
    if (!escapeAndGlob(rule.action).test(action)) continue
    if (!resourceForms(resource, directory).some((form) => escapeAndGlob(rule.resource).test(form))) continue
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
  const absolute = resolve(directory, resource)
  const fromRoot = relative(directory, absolute)
  const external = fromRoot.startsWith("..") || /^[a-zA-Z]:[\\/]/.test(fromRoot)
  if (!external) return own
  const gate = lastMatchEffect(rules, "external_directory", absolute, directory)
  return gate === "allow" ? own : gate
}

describe("capability parity with the OpenCode permission compiler (default ctx)", () => {
  it("compiles the exact same ordered rule array for all 19 roles", () => {
    const ctx = makeContext()
    for (const role of AGENT_ROLES) {
      const compiled = compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], ctx)
      const evaluated = compileRoleCapabilityRules(role, ctx)
      // Exact array equality: action, resource, and effect in the same order.
      expect([...evaluated]).toEqual(compiled)
    }
  })

  it("agrees on every action/resource probe across every role", () => {
    const ctx = makeContext()
    const designDir = "/xdg/data/janus-agent/design"
    const authorDir = "/xdg/data/janus-agent/author"
    const ledgerDir = "/xdg/data/janus-agent/ledger"
    const liteDir = "/xdg/data/janus-agent/lite"
    const journalDir = "/xdg/state/janus-agent/journal"

    const actions = [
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

    for (const role of AGENT_ROLES) {
      const compiled = compileOpencodePermissions(ROLE_CAPABILITY_INTENTS[role], ctx)
      for (const action of actions) {
        for (const resource of resources) {
          const oracle = hostEffect(compiled, action, resource)
          const actual = evaluateRoleCapability(role, { tool: action, pattern: resource }, ctx).effect
          if (actual !== oracle) {
            throw new Error(
              `parity mismatch for ${role} ${action} ${resource}: evaluator=${actual} compiler=${oracle}`,
            )
          }
          expect(actual).toBe(oracle)
        }
      }
    }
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
