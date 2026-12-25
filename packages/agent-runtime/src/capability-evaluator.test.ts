import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  compileRoleCapabilityRules,
  evaluateRoleCapability,
  deriveAccessProfile,
  extractShellSegments,
  resolvePathContainment,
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

  it("lets a code-engineer read design.md/plan.md under the design dir but nothing else there", () => {
    const base = "/xdg/data/janus-agent/design/proj/id"
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      const run = (tool: string, pattern: string) => evaluateRoleCapability(role, { tool, pattern }, ctx()).effect
      for (const file of [`${base}/design.md`, `${base}/plan.md`]) {
        expect(run("external_directory", file)).toBe("allow")
        expect(run("read", file)).toBe("allow")
        expect(run("edit", file)).toBe("deny")
      }
      for (const file of [`${base}/.baseline-m1/index.pre`, `${base}/.review-m1.patch`]) {
        expect(run("read", file)).toBe("deny")
        expect(run("edit", file)).toBe("deny")
      }
      // shared tmpdir stays fully allowed
      expect(run("read", "/tmp/opencode/x")).toBe("allow")
      expect(run("edit", "/tmp/opencode/x")).toBe("allow")
    }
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

/** A real temp workspace plus a second spelling of the same tree (macOS `/var` alias, else a symlink). */
function aliasedWorkspace(): { readonly real: string; readonly alias: string } {
  const unresolved = mkdtempSync(join(tmpdir(), "cap-eval-"))
  const real = realpathSync(unresolved)
  if (unresolved !== real) return { real, alias: unresolved }
  const alias = `${real}-alias`
  symlinkSync(real, alias)
  return { real, alias }
}

describe("resolvePathContainment", () => {
  it("keeps a lexically contained, not-yet-existing target inside", () => {
    const { real } = aliasedWorkspace()
    const result = resolvePathContainment("src/new/file.ts", real)
    expect(result.lexical).toBe(join(real, "src/new/file.ts"))
    expect(result.real).toBe(join(real, "src/new/file.ts"))
    expect(result.inside).toBe(true)
  })

  it("treats a workspace symlink to /etc/passwd as external", () => {
    const { real } = aliasedWorkspace()
    symlinkSync("/etc/passwd", join(real, "passwd-link"))
    const result = resolvePathContainment(join(real, "passwd-link"), real)
    expect(result.lexicalInside).toBe(true)
    expect(result.real).toBe(realpathSync("/etc/passwd"))
    expect(result.inside).toBe(false)
  })

  it("follows a dangling symlink to its out-of-root target", () => {
    const { real } = aliasedWorkspace()
    const outside = mkdtempSync(join(tmpdir(), "cap-eval-outside-"))
    symlinkSync(join(outside, "not-yet"), join(real, "dangling"))
    const result = resolvePathContainment(join(real, "dangling", "x.txt"), real)
    expect(result.lexicalInside).toBe(true)
    expect(result.real).toBe(join(realpathSync(outside), "not-yet", "x.txt"))
    expect(result.inside).toBe(false)
  })

  it("rejects a lexical `..` escape", () => {
    const { real } = aliasedWorkspace()
    expect(resolvePathContainment("../elsewhere/x", real).inside).toBe(false)
  })

  it("applies `..` after following a symlink, as the OS does", () => {
    const { real } = aliasedWorkspace()
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "cap-eval-outside-")))
    mkdirSync(join(outside, "sub"))
    writeFileSync(join(outside, "passwd"), "x", "utf8")
    symlinkSync(join(outside, "sub"), join(real, "sublink"))
    const result = resolvePathContainment(`${real}/sublink/../passwd`, real)
    expect(result.lexical).toBe(join(real, "passwd"))
    expect(result.lexicalInside).toBe(true)
    expect(result.real).toBe(join(outside, "passwd"))
    expect(result.inside).toBe(false)
  })

  it("resolves a relative dangling symlink against its real containing directory", () => {
    const { real } = aliasedWorkspace()
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "cap-eval-outside-")))
    mkdirSync(join(outside, "sub"))
    symlinkSync("../pwned", join(outside, "sub", "dangling"))
    symlinkSync(join(outside, "sub"), join(real, "sublink"))
    const result = resolvePathContainment(join(real, "sublink", "dangling"), real)
    expect(result.real).toBe(join(outside, "pwned"))
    expect(result.inside).toBe(false)
  })

  it("returns no real form for a symlink loop or a `..` past a missing segment", () => {
    const { real } = aliasedWorkspace()
    symlinkSync("loop-b", join(real, "loop-a"))
    symlinkSync("loop-a", join(real, "loop-b"))
    const loop = resolvePathContainment(join(real, "loop-a", "x"), real)
    expect(loop.real).toBeUndefined()
    expect(loop.inside).toBe(false)
    const pastMissing = resolvePathContainment(`${real}/missing/../a.ts`, real)
    expect(pastMissing.real).toBeUndefined()
    expect(pastMissing.inside).toBe(false)
  })

  it("does not false-externalize an alias spelling of the root (/var vs /private/var)", () => {
    const { real, alias } = aliasedWorkspace()
    expect(resolvePathContainment(join(real, "src/a.ts"), alias).inside).toBe(true)
    expect(resolvePathContainment(join(alias, "src/a.ts"), real).inside).toBe(true)
  })
})

describe("external_directory enforcement on concrete read/edit targets", () => {
  const enforced = (directory: string, extra: Partial<CapabilityEvalContext> = {}): CapabilityEvalContext =>
    ctx(makeConfig(), { directory, ...extra })

  it("denies a read/edit through a workspace symlink that escapes to /etc/passwd", () => {
    const { real } = aliasedWorkspace()
    symlinkSync("/etc/passwd", join(real, "passwd-link"))
    symlinkSync("/etc", join(real, "etc-link"))
    for (const role of ["code-engineer-senior", "code-engineer-junior", "common-explorer"] as const) {
      for (const tool of ["read", "edit"]) {
        for (const pattern of [join(real, "passwd-link"), "passwd-link", join(real, "etc-link", "hosts")]) {
          const result = evaluateRoleCapability(role, { tool, pattern }, enforced(real))
          expect(result.effect).toBe("deny")
          expect(result.reason).toContain("external_directory")
        }
      }
    }
  })

  it("denies traversal, relative dangling links, and loops that escape through symlinks", () => {
    const { real } = aliasedWorkspace()
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "cap-eval-outside-")))
    mkdirSync(join(outside, "sub"))
    writeFileSync(join(outside, "passwd"), "x", "utf8")
    symlinkSync("../pwned", join(outside, "sub", "dangling"))
    symlinkSync(join(outside, "sub"), join(real, "sublink"))
    symlinkSync("loop-b", join(real, "loop-a"))
    symlinkSync("loop-a", join(real, "loop-b"))
    for (const role of ["code-engineer-senior", "common-explorer"] as const) {
      for (const tool of ["read", "edit"]) {
        const run = (pattern: string) => evaluateRoleCapability(role, { tool, pattern }, enforced(real))
        const traversal = run(`${real}/sublink/../passwd`)
        expect(traversal.effect).toBe("deny")
        expect(traversal.reason).toContain("external_directory")
        expect(run("sublink/../passwd").effect).toBe("deny")
        const dangling = run(join(real, "sublink", "dangling"))
        expect(dangling.effect).toBe("deny")
        expect(dangling.reason).toContain("external_directory")
        const loop = run(join(real, "loop-a", "x"))
        expect(loop.effect).toBe("deny")
        expect(loop.reason).toContain("fail-closed")
      }
    }
    // the same workspace still allows an ordinary in-tree edit
    expect(evaluateRoleCapability("code-engineer-senior", { tool: "edit", pattern: "src/a.ts" }, enforced(real)).effect).toBe(
      "allow",
    )
  })

  it("does not false-deny a workspace addressed through its alias spelling", () => {
    const { real, alias } = aliasedWorkspace()
    for (const [directory, spelling] of [[alias, real], [real, alias]] as const) {
      const file = join(spelling, "src", "a.ts")
      expect(evaluateRoleCapability("code-engineer-senior", { tool: "edit", pattern: file }, enforced(directory)).effect).toBe("allow")
      expect(evaluateRoleCapability("code-engineer-senior", { tool: "read", pattern: file }, enforced(directory)).effect).toBe("allow")
      expect(evaluateRoleCapability("common-explorer", { tool: "read", pattern: file }, enforced(directory)).effect).toBe("allow")
      expect(evaluateRoleCapability("common-explorer", { tool: "edit", pattern: file }, enforced(directory)).effect).toBe("deny")
    }
  })

  it("denies a code-engineer read of /etc/hosts but keeps its design.md/plan.md and tmpdir grants", () => {
    const base = "/xdg/data/janus-agent/design/proj/id"
    for (const role of ["code-engineer-junior", "code-engineer-senior"] as const) {
      const run = (tool: string, pattern: string) =>
        evaluateRoleCapability(role, { tool, pattern }, enforced(DIRECTORY)).effect
      expect(run("read", "/etc/hosts")).toBe("deny")
      expect(run("edit", "/etc/hosts")).toBe("deny")
      for (const file of [`${base}/design.md`, `${base}/plan.md`]) {
        expect(run("read", file)).toBe("allow")
        expect(run("edit", file)).toBe("deny")
      }
      expect(run("read", `${base}/.baseline-m1/index.pre`)).toBe("deny")
      expect(run("read", "/tmp/opencode/x")).toBe("allow")
      expect(run("edit", "/tmp/opencode/x")).toBe("allow")
      expect(run("edit", "src/a.ts")).toBe("allow")
    }
  })

  it("applies the stricter of the lexical and realpath forms", () => {
    // given — a shared-tmpdir path (lexically granted) that symlinks to /etc/passwd
    mkdirSync(join(tmpdir(), "opencode"), { recursive: true })
    const scratch = mkdtempSync(join(tmpdir(), "opencode", "cap-eval-"))
    const link = join(scratch, "passwd-link")
    symlinkSync("/etc/passwd", link)
    writeFileSync(join(scratch, "plain.txt"), "ok", "utf8")
    const run = (pattern: string) =>
      evaluateRoleCapability("code-engineer-senior", { tool: "read", pattern }, enforced(DIRECTORY)).effect
    expect(run(join(scratch, "plain.txt"))).toBe("allow")
    expect(run(link)).toBe("deny")
  })

  it("gates an external read on external_directory even on the default ctx", () => {
    expect(evaluateRoleCapability("common-explorer", { tool: "read", pattern: "/etc/hosts" }, ctx()).effect).toBe("deny")
    // a host with no external baseline (inherit) still reads external paths
    expect(evaluateRoleCapability("tech-lead", { tool: "read", pattern: "/etc/hosts" }, enforced(DIRECTORY)).effect).toBe("allow")
  })
})

describe("adapter-supplied hostReadOnlyExceptions", () => {
  const ZONE = "/janus-test-zone/privileged"
  const SPILL = `${ZONE}/spill`

  it("compiles nothing extra when omitted or empty", () => {
    const base = compileRoleCapabilityRules("code-engineer-senior", ctx())
    expect([...compileRoleCapabilityRules("code-engineer-senior", ctx(makeConfig(), { hostReadOnlyExceptions: [] }))]).toEqual([
      ...base,
    ])
  })

  it("appends read-only holes after the privileged denies", () => {
    const privileged = ctx(makeConfig(), { privilegedPaths: [`${ZONE}/**`] })
    const withHoles = ctx(makeConfig(), { privilegedPaths: [`${ZONE}/**`], hostReadOnlyExceptions: [`${SPILL}/**`] })
    const before = compileRoleCapabilityRules("code-engineer-senior", privileged)
    const after = compileRoleCapabilityRules("code-engineer-senior", withHoles)
    expect(after.slice(0, before.length)).toEqual([...before])
    expect(after.slice(before.length)).toEqual([
      { action: "external_directory", resource: `${SPILL}/**`, effect: "allow" },
      { action: "read", resource: `${SPILL}/**`, effect: "allow" },
      { action: "edit", resource: `${SPILL}/**`, effect: "deny" },
    ])
  })

  it("re-opens reads (never edits) inside the hole and nothing beside it", () => {
    const withHoles = ctx(makeConfig(), {
      privilegedPaths: [`${ZONE}/**`],
      hostReadOnlyExceptions: [`${SPILL}/**`],
    })
    const run = (tool: string, pattern: string) =>
      evaluateRoleCapability("code-engineer-senior", { tool, pattern }, withHoles).effect
    expect(run("read", `${SPILL}/out.txt`)).toBe("allow")
    expect(run("edit", `${SPILL}/out.txt`)).toBe("deny")
    expect(run("read", `${ZONE}/other.txt`)).toBe("deny")
    expect(run("shell", `cat ${SPILL}/out.txt`)).toBe("deny")
  })
})

const CODE_ENGINEERS = ["code-engineer-junior", "code-engineer-senior"] as const

describe("extractShellSegments", () => {
  it("splits top-level lists and extracts substitutions, leaving quoted text whole", () => {
    expect(extractShellSegments("cd /r && git rm --cached x")).toEqual(["cd /r", "git rm --cached x"])
    expect(extractShellSegments("a || b; c | d |& e & f\ng")).toEqual(["a", "b", "c", "d", "e", "f", "g"])
    expect(extractShellSegments("echo 'a && git reset'")).toEqual(["echo 'a && git reset'"])
    expect(extractShellSegments('echo "x; y"')).toEqual(['echo "x; y"'])
    expect(extractShellSegments('echo "$(git commit -m x)"')).toEqual(["git commit -m x", 'echo "$(git commit -m x)"'])
    expect(extractShellSegments("echo `git push`")).toEqual(["git push", "echo `git push`"])
    expect(extractShellSegments("cat <(git push)")).toEqual(["git push", "cat <(git push)"])
    expect(extractShellSegments('echo "\\$(git commit)"')).toEqual(['echo "\\$(git commit)"'])
  })

  it("keeps arithmetic whole but scans it for nested substitutions; `$( (` is a subshell", () => {
    expect(extractShellSegments("echo $((1 + 2))")).toEqual(["echo $((1 + 2))"])
    expect(extractShellSegments('echo "$((1 + $(git reset)))"')).toEqual(["git reset", 'echo "$((1 + $(git reset)))"'])
    expect(extractShellSegments("echo $( (git push) )")).toEqual(["(git push)", "echo $( (git push) )"])
    expect(extractShellSegments("echo $((git push) )")).toEqual(["(git push)", "echo $((git push) )"])
  })

  it("treats redirections and line continuations as part of the command", () => {
    expect(extractShellSegments("ls 2>&1 >&2 &>/dev/null")).toEqual(["ls 2>&1 >&2 &>/dev/null"])
    expect(extractShellSegments("git \\\ncommit")).toEqual(["git commit"])
  })

  it("returns undefined for an unterminated quote or substitution", () => {
    for (const command of ["echo 'x", 'echo "x', "echo $(x", "echo `x", "echo $((1 + 2)", 'echo "$(x"']) {
      expect(extractShellSegments(command)).toBeUndefined()
    }
  })
})

describe("compound shell evaluation for code-engineer seats", () => {
  const evaluate = (role: (typeof CODE_ENGINEERS)[number], command: string) =>
    evaluateRoleCapability(role, { tool: "shell", pattern: command }, ctx()).effect

  it("denies every bypass spelling of a denied command", () => {
    const bypasses = [
      "cd /r && git rm --cached x",
      "echo ok\ngit commit -m x",
      "FOO=1 git push",
      "/usr/bin/git reset --hard",
      "git -C /r checkout .",
      'echo "$(git commit -m x)"',
      "echo `git push`",
      'echo "$((1 + $(git reset)))"',
      "rm -fr /",
      "rm -r -f .",
      "rm -rf -- /etc",
      "rm -rfv /etc",
      "rm -f -r /etc",
      "rm --recursive --force /etc",
      "rm / -rf",
      'rm -rf "$R"',
      "env FOO=1 nohup time git push",
      "env -i git commit -m x",
      "command git stash",
      "exec git clean -fdx",
      "(git push)",
      "{ git push; }",
      "! git push",
      "git --no-pager --git-dir=/r/.git --work-tree /r commit -m x",
      "git -c user.name=x commit -m x",
      "git  commit -m x",
      '"git" commit -m x',
      "g\\it push",
      "git \\\ncommit -m x",
      "cat <(git push)",
      "ls | sudo tee /etc/x",
      "/opt/bin/janus-keys set",
      "/usr/bin/env git push",
      "/usr/bin/nohup git push",
      "/usr/bin/time git reset --hard",
      "env - git push",
      "(rm / -rf)",
      "(rm / -r -f)",
      "(rm / --recursive --force)",
      "{ rm / -rf; }",
      "git -C/r push",
      "git -cuser.name=x commit -m x",
      "echo 'x",
      'echo "x',
      "echo $(git status",
    ]
    for (const role of CODE_ENGINEERS) {
      for (const command of bypasses) {
        expect([command, evaluate(role, command)]).toEqual([command, "deny"])
      }
    }
  })

  it("allows commands that only mention a denied command as data", () => {
    const legitimate = [
      'echo "git commit -m wip"',
      "echo 'a && git reset'",
      'rg "git rm" src/',
      'echo "\\$(git commit)"',
      "echo $((1 + 2))",
      "git status && bun test",
      "git -C /r status",
      "FOO=1 bun test 2>&1 | tail -5",
      "rm -r build",
      "bin/janus-context /work/project",
    ]
    for (const role of CODE_ENGINEERS) {
      for (const command of legitimate) {
        expect([command, evaluate(role, command)]).toEqual([command, "allow"])
      }
    }
  })

  it("reports the denying segment", () => {
    const result = evaluateRoleCapability("code-engineer-senior", { tool: "shell", pattern: "ls && git push" }, ctx())
    expect(result.reason).toContain('segment "git push"')
    const unterminated = evaluateRoleCapability("code-engineer-senior", { tool: "shell", pattern: "echo 'x" }, ctx())
    expect(unterminated.reason).toContain("unterminated")
  })

  it("checks the full raw command against privileged substring rules first", () => {
    const zone = "/janus-test-zone/privileged"
    const withPaths = ctx(makeConfig(), { privilegedPaths: [`${zone}/**`] })
    const result = evaluateRoleCapability(
      "code-engineer-junior",
      { tool: "shell", pattern: `echo 'harmless ${zone}/x'` },
      withPaths,
    )
    expect(result.effect).toBe("deny")
    expect(result.reason).toContain("full command")
  })
})

describe("shell rules match across quoted newlines", () => {
  const run = (role: Parameters<typeof evaluateRoleCapability>[0], command: string, extra: Partial<CapabilityEvalContext> = {}) =>
    evaluateRoleCapability(role, { tool: "shell", pattern: command }, ctx(makeConfig(), extra)).effect

  it("keeps code-engineer denies on multi-line commands", () => {
    for (const role of CODE_ENGINEERS) {
      expect(run(role, 'git commit -m "title\n\nbody"')).toBe("deny")
      expect(run(role, 'rm -rf / "a\nb"')).toBe("deny")
      expect(run(role, "git push origin 'x\ny'")).toBe("deny")
      expect(run(role, 'echo "a\nb"')).toBe("allow")
    }
  })

  it("keeps the simple seat's ask baseline and the read-only leaf's deny baseline", () => {
    expect(run("simple", 'git commit -m "a\nb"')).toBe("ask")
    expect(run("simple", 'echo "a\nb"')).toBe("allow")
    expect(run("common-explorer", "echo 'a\nb'")).toBe("deny")
    expect(run("common-explorer", 'ls "x\ny"')).toBe("deny")
  })

  it("denies a privileged path named on a later line of a quoted string", () => {
    const zone = "/janus-test-zone/privileged"
    const withPaths = { privilegedPaths: [`${zone}/**`] }
    for (const role of CODE_ENGINEERS) {
      expect(run(role, `echo 'a\n${zone}/x'`, withPaths)).toBe("deny")
      expect(run(role, `cat "first line\nsecond ${zone}/x\nthird"`, withPaths)).toBe("deny")
    }
  })
})

describe("compound shell evaluation for other roles", () => {
  it("never loosens a segment: the simple seat asks for a non-read-only segment", () => {
    const run = (command: string) => evaluateRoleCapability("simple", { tool: "shell", pattern: command }, ctx()).effect
    expect(run("ls && git status")).toBe("allow")
    expect(run("ls && rm x")).toBe("ask")
    expect(run("echo $(rm x)")).toBe("ask")
    expect(run("FOO=1 ls")).toBe("ask")
  })

  it("gives no shared-tmpdir rm exemption to roles without the grant", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cap-rm-other-"))
    const env = { ...ENV, TMPDIR: tmp }
    const command = `rm -rf ${tmp}/opencode/probe-1`
    expect(evaluateRoleCapability("simple", { tool: "shell", pattern: command }, ctx(makeConfig(), { env })).effect).toBe("ask")
    for (const role of ["author-writer-junior", "common-explorer", "code-reviewer-senior"] as const) {
      expect(evaluateRoleCapability(role, { tool: "shell", pattern: command }, ctx(makeConfig(), { env })).effect).toBe("deny")
    }
  })
})

/** A fresh TMPDIR (OS tmpdir, outside every static shared-tmpdir root) whose `opencode` root does not exist yet. */
function freshTmpdir(label: string): string {
  return mkdtempSync(join(tmpdir(), `cap-rm-${label}-`))
}

describe("shared-tmpdir rm -rf exemption (code-engineer seats)", () => {
  const runWith = (tmp: string, command: string, role: (typeof CODE_ENGINEERS)[number] = "code-engineer-senior") =>
    evaluateRoleCapability(role, { tool: "shell", pattern: command }, ctx(makeConfig(), { env: { ...ENV, TMPDIR: tmp } }))
      .effect

  it("allows removing a child of a root that does not exist yet (fresh machine)", () => {
    const tmp = freshTmpdir("fresh")
    for (const role of CODE_ENGINEERS) {
      expect(runWith(tmp, `rm -rf -- ${tmp}/opencode/probe-1`, role)).toBe("allow")
      expect(runWith(tmp, `rm -rf -- ${realpathSync(tmp)}/opencode/probe-1`, role)).toBe("allow")
      expect(runWith(tmp, 'rm -rf "${TMPDIR:-/tmp}/opencode/m3" && echo cleaned', role)).toBe("allow")
    }
  })

  it("canonicalizes an aliased TMPDIR above a missing root (/tmp vs /private/tmp, /var/folders)", () => {
    const base = freshTmpdir("alias")
    const real = join(base, "private-tmp")
    const alias = join(base, "tmp")
    mkdirSync(real)
    symlinkSync(real, alias)
    for (const tmp of [alias, real]) {
      expect(runWith(tmp, `rm -rf -- ${alias}/opencode/probe-1`)).toBe("allow")
      expect(runWith(tmp, `rm -rf -- ${real}/opencode/probe-1`)).toBe("allow")
      expect(runWith(tmp, "rm -rf $TMPDIR/opencode/probe-1")).toBe("allow")
    }
    expect(runWith(alias, `rm -rf -- ${alias}/opencode`)).toBe("deny")
  })

  it("allows the literal /tmp and /private/tmp spellings of a not-yet-existing probe", () => {
    const tmp = freshTmpdir("literal")
    const probe = `probe-${Date.now()}-${process.pid}`
    expect(runWith(tmp, `rm -rf -- /tmp/opencode/${probe}`)).toBe("allow")
    expect(runWith(tmp, `rm -rf -- /private/tmp/opencode/${probe}`)).toBe("allow")
  })

  it("allows an existing or missing child of an existing root and every accepted TMPDIR spelling", () => {
    const tmp = freshTmpdir("existing")
    mkdirSync(join(tmp, "opencode", "m3"), { recursive: true })
    for (const role of CODE_ENGINEERS) {
      expect(runWith(tmp, 'rm -rf "${TMPDIR:-/tmp}/opencode/m3" && echo cleaned', role)).toBe("allow")
      expect(runWith(tmp, 'rm -rf "${TMPDIR:-/tmp}/opencode/m4" && echo cleaned', role)).toBe("allow")
      expect(runWith(tmp, 'rm -rf "${TMPDIR:-/private/tmp}/opencode/m3"', role)).toBe("allow")
      expect(runWith(tmp, "rm -rf ${TMPDIR}/opencode/m3", role)).toBe("allow")
      expect(runWith(tmp, "rm -rf '" + tmp + "/opencode/m3' " + tmp + "/opencode/m4 2>/dev/null", role)).toBe("allow")
    }
  })

  it("allows a final leaf that is itself a symlink inside the root", () => {
    const tmp = freshTmpdir("leaf")
    mkdirSync(join(tmp, "opencode", "sub"), { recursive: true })
    symlinkSync("/etc", join(tmp, "opencode", "sub", "leaf-symlink"))
    expect(runWith(tmp, `rm -rf ${tmp}/opencode/sub/leaf-symlink`)).toBe("allow")
  })

  it("denies a leaf symlink addressed with a trailing `/` or `/.` (rm follows it)", () => {
    const tmp = freshTmpdir("leaf-follow")
    mkdirSync(join(tmp, "opencode", "sub", "realdir"), { recursive: true })
    symlinkSync("/etc", join(tmp, "opencode", "sub", "leaf-symlink"))
    for (const role of CODE_ENGINEERS) {
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/sub/leaf-symlink/`, role)).toBe("deny")
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/sub/leaf-symlink/.`, role)).toBe("deny")
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/sub/./leaf-symlink`, role)).toBe("deny")
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/sub/realdir/`, role)).toBe("allow")
      expect(runWith(tmp, `(rm -rf ${tmp}/opencode/sub/realdir)`, role)).toBe("allow")
    }
  })

  it("expands TMPDIR as the shell does when it is unset or empty", () => {
    const run = (env: NodeJS.ProcessEnv, command: string) =>
      evaluateRoleCapability("code-engineer-senior", { tool: "shell", pattern: command }, ctx(makeConfig(), { env })).effect
    // given — a symlink under os.tmpdir()/opencode, so expanding the `:-` default to
    // os.tmpdir() instead of the literal /tmp would turn the verdict into deny
    mkdirSync(join(tmpdir(), "opencode"), { recursive: true })
    const scratch = mkdtempSync(join(tmpdir(), "opencode", "cap-tmpdir-"))
    symlinkSync(mkdtempSync(join(tmpdir(), "cap-tmpdir-outside-")), join(scratch, "link"))
    const probe = `${basename(scratch)}/link/f`
    const opts = { requireStrictChild: true, checkIntermediateSymlinksFromRoot: true }
    for (const env of [ENV, { ...ENV, TMPDIR: "" }]) {
      expect(run(env, `rm -rf "$TMPDIR/opencode/${probe}"`)).toBe("deny")
      expect(run(env, `rm -rf "\${TMPDIR}/opencode/${probe}"`)).toBe("deny")
      const tmpExpected = resolvePathContainment(`/tmp/opencode/${probe}`, "/tmp/opencode", opts).inside ? "allow" : "deny"
      expect(run(env, `rm -rf "\${TMPDIR:-/tmp}/opencode/${probe}"`)).toBe(tmpExpected)
      expect(run(env, `rm -rf "\${TMPDIR:-/tmp}/opencode/${probe}"`)).toBe(run(env, `rm -rf /tmp/opencode/${probe}`))
      expect(run(env, `rm -rf "\${TMPDIR:-/private/tmp}/opencode/${probe}"`)).toBe(
        run(env, `rm -rf /private/tmp/opencode/${probe}`),
      )
    }
  })

  it("denies the root itself, `..` escapes, variables, globs, and non-literal operands", () => {
    const tmp = freshTmpdir("deny")
    mkdirSync(join(tmp, "opencode", "x"), { recursive: true })
    const denied = [
      'rm -rf "${TMPDIR:-/tmp}/opencode"',
      'rm -rf "${TMPDIR:-/tmp}/opencode/"',
      'rm -rf "${TMPDIR:-/tmp}/opencode/.."',
      `rm -rf ${tmp}/opencode/x/..`,
      `rm -rf ${tmp}/opencode/x/../../etc`,
      'rm -rf "$R"',
      `rm -rf ${tmp}/opencode/$R`,
      `rm -rf ${tmp}/opencode/*`,
      `rm -rf ${tmp}/opencode/x?`,
      `rm -rf ${tmp}/opencode/[ab]`,
      `rm -rf ${tmp}/opencode/$(echo x)`,
      `rm -rf "${tmp}/opencode/\`echo x\`"`,
      "rm -rf '$TMPDIR/opencode/x'",
      'rm -rf "$HOME/opencode/x"',
      "rm -rf ~/opencode/x",
      "rm -rf opencode/x",
      "rm -rf",
      `rm -rf ${tmp}/opencode/x /etc`,
      `rm -rf ${tmp}/opencode/x -important`,
      `(rm -rf ${tmp}/opencode/x/..)`,
      'export TMPDIR=/etc; rm -rf "$TMPDIR/opencode/x"',
      'TMPDIR=/etc rm -rf "$TMPDIR/opencode/x"',
      `rm -rf ${tmp}/opencode/x && git push`,
      `sudo rm -rf ${tmp}/opencode/x`,
    ]
    for (const role of CODE_ENGINEERS) {
      for (const command of denied) {
        expect([command, runWith(tmp, command, role)]).toEqual([command, "deny"])
      }
    }
  })

  it("denies a path through an intermediate symlink inside the root", () => {
    const tmp = freshTmpdir("intermediate")
    const outside = join(tmp, "outside")
    mkdirSync(join(tmp, "opencode"), { recursive: true })
    mkdirSync(outside)
    writeFileSync(join(outside, "file"), "x", "utf8")
    symlinkSync(outside, join(tmp, "opencode", "link"))
    for (const role of CODE_ENGINEERS) {
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/link/file`, role)).toBe("deny")
      expect(runWith(tmp, "rm -rf $TMPDIR/opencode/link/file", role)).toBe("deny")
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/link/missing/deeper`, role)).toBe("deny")
    }
  })

  it("denies a child of a root that is itself a symlink", () => {
    const tmp = freshTmpdir("root-link")
    const outside = join(tmp, "outside")
    mkdirSync(outside)
    symlinkSync(outside, join(tmp, "opencode"))
    for (const role of CODE_ENGINEERS) {
      expect(runWith(tmp, `rm -rf ${tmp}/opencode/child`, role)).toBe("deny")
      expect(runWith(tmp, 'rm -rf "${TMPDIR:-/tmp}/opencode/child"', role)).toBe("deny")
    }
  })

  it("leaves the compiled rm -rf deny rule in place", () => {
    for (const role of CODE_ENGINEERS) {
      const rules = compileRoleCapabilityRules(role, ctx())
      expect(rules).toContainEqual({ action: "shell", resource: "rm -rf *", effect: "deny" })
      expect(rules.filter((rule) => rule.action === "shell" && rule.effect === "allow")).toEqual([
        { action: "shell", resource: "*", effect: "allow" },
      ])
    }
  })
})

describe("resolvePathContainment strict entry options", () => {
  const opts = { requireStrictChild: true, checkIntermediateSymlinksFromRoot: true }

  it("rejects the root itself under requireStrictChild in both modes", () => {
    const { real } = aliasedWorkspace()
    expect(resolvePathContainment(real, real, { requireStrictChild: true }).inside).toBe(false)
    expect(resolvePathContainment(real, real).inside).toBe(true)
    expect(resolvePathContainment(real, real, opts).inside).toBe(false)
    expect(resolvePathContainment(join(real, "a"), real, opts).inside).toBe(true)
  })

  it("does not follow the final entry but rejects a symlinked parent", () => {
    const { real } = aliasedWorkspace()
    mkdirSync(join(real, "sub"))
    symlinkSync("/etc", join(real, "sub", "leaf"))
    symlinkSync("/etc", join(real, "dirlink"))
    const leaf = resolvePathContainment(join(real, "sub", "leaf"), real, opts)
    expect(leaf.inside).toBe(true)
    expect(leaf.real).toBe(join(real, "sub", "leaf"))
    expect(resolvePathContainment(join(real, "dirlink", "hosts"), real, opts).inside).toBe(false)
  })

  it("canonicalizes a missing root through its deepest existing ancestor", () => {
    const { real, alias } = aliasedWorkspace()
    const root = join(alias, "missing-root")
    const result = resolvePathContainment(join(real, "missing-root", "child"), root, opts)
    expect(result.inside).toBe(true)
    expect(result.real).toBe(join(real, "missing-root", "child"))
  })
})

describe("ancestor-grant workspace protection", () => {
  it("keeps tech-lead and simple workspace edits deny/ask across every spelling and both directions", () => {
    const { real, alias } = aliasedWorkspace()
    const sibling = join(tmpdir(), "other-plugin", "p.json")
    for (const [directory, other] of [[real, alias], [alias, real]] as const) {
      const context = ctx(makeConfig(), { directory })
      for (const role of ["tech-lead", "simple"] as const) {
        const expected = role === "tech-lead" ? "deny" : "ask"
        for (const target of ["src/a.ts", `${directory}/src/a.ts`, `${other}/src/a.ts`]) {
          expect([role, directory, target, evaluateRoleCapability(role, { tool: "edit", pattern: target }, context).effect]).toEqual([
            role,
            directory,
            target,
            expected,
          ])
        }
        expect([role, directory, evaluateRoleCapability(role, { tool: "edit", pattern: sibling }, context).effect]).toEqual([
          role,
          directory,
          "allow",
        ])
        const rules = compileRoleCapabilityRules(role, context)
        expect(rules.some((rule) => rule.resource === "**")).toBe(false)
      }
      // the design grant still allows tech-lead edits
      const design = "/xdg/data/janus-agent/design/proj/d1/design.md"
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: design }, context).effect).toBe("allow")
    }
  })

  it("keeps a descendant design grant winning over the protection", () => {
    const workspace = aliasedWorkspace().real
    const env = { ...ENV, XDG_DATA_HOME: join(workspace, "data") }
    const context = ctx(makeConfig(), { directory: workspace, env })
    expect(
      evaluateRoleCapability("tech-lead", { tool: "edit", pattern: "data/janus-agent/design/proj/d1/design.md" }, context).effect,
    ).toBe("allow")
    expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: "src/a.ts" }, context).effect).toBe("deny")
  })

  it("suppresses the bare session-relative grant form when the workspace equals a temp root", () => {
    const base = mkdtempSync(join(tmpdir(), "cap-eq-"))
    const real = join(base, "real")
    mkdirSync(real)
    const alias = join(base, "alias")
    symlinkSync(real, alias)
    const env = { ...ENV, TMPDIR: alias }
    for (const [directory, other] of [[alias, real], [real, alias]] as const) {
      const context = ctx(makeConfig(), { directory, env })
      for (const role of ["tech-lead", "simple"] as const) {
        const expected = role === "tech-lead" ? "deny" : "ask"
        const rules = compileRoleCapabilityRules(role, context)
        expect(rules.some((rule) => rule.action === "edit" && rule.resource === "**")).toBe(false)
        expect(rules.some((rule) => rule.resource === `${directory}//**`)).toBe(false)
        for (const target of ["src/a.ts", `${directory}/src/a.ts`, `${other}/src/a.ts`]) {
          expect([role, directory, target, evaluateRoleCapability(role, { tool: "edit", pattern: target }, context).effect]).toEqual([
            role,
            directory,
            target,
            expected,
          ])
        }
      }
    }
  })

  it("emits absolute workspace protection for a literal temp root without a double slash", () => {
    let realTmp: string | undefined
    try {
      realTmp = realpathSync("/tmp")
    } catch {
      realTmp = undefined
    }
    if (realTmp !== "/private/tmp") return
    for (const [directory, other] of [["/private/tmp", "/tmp"], ["/tmp", "/private/tmp"]] as const) {
      const context = ctx(makeConfig(), { directory })
      const rules = compileRoleCapabilityRules("tech-lead", context)
      expect(rules.some((rule) => rule.action === "edit" && rule.resource === "/tmp/**" && rule.effect === "deny")).toBe(true)
      expect(rules.some((rule) => rule.resource.includes("//**"))).toBe(false)
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: `${other}/src/a.ts` }, context).effect).toBe("deny")
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: "src/a.ts" }, context).effect).toBe("deny")
    }
  })

  it("keeps scoped allows intact under an aliased directory in both directions", () => {
    const { real, alias } = aliasedWorkspace()
    for (const [directory, other] of [[real, alias], [alias, real]] as const) {
      const writerContext = ctx(makeConfig({ writer_docs_roots: ["userdoc"] }), { directory })
      expect(
        evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: "userdoc/guide.md" }, writerContext).effect,
      ).toBe("allow")
      expect(
        evaluateRoleCapability("author-writer-junior", { tool: "edit", pattern: `${other}/userdoc/guide.md` }, writerContext).effect,
      ).toBe("deny")

      const env = { ...ENV, XDG_DATA_HOME: join(directory, "data") }
      const context = ctx(makeConfig(), { directory, env })
      expect(
        evaluateRoleCapability("simple", { tool: "edit", pattern: "data/janus-agent/lite/note.md" }, context).effect,
      ).toBe("allow")
      expect(
        evaluateRoleCapability("tech-lead", { tool: "edit", pattern: "data/janus-agent/design/proj/id/design.md" }, context).effect,
      ).toBe("allow")
    }
  })

  it("denies an in-workspace symlink that leaves a scoped-allow writer root", () => {
    const { real, alias } = aliasedWorkspace()
    mkdirSync(join(real, "userdoc"))
    mkdirSync(join(real, "src"))
    symlinkSync("../src", join(real, "userdoc", "link"))
    const config = makeConfig({ writer_docs_roots: ["userdoc"] })
    for (const directory of [real, alias]) {
      const result = evaluateRoleCapability(
        "author-writer-junior",
        { tool: "edit", pattern: "userdoc/link/a.ts" },
        ctx(config, { directory }),
      )
      expect(result.effect).toBe("deny")
    }
  })

  it("denies a cross-spelled absolute in-workspace design submission", () => {
    const { real, alias } = aliasedWorkspace()
    const env = { ...ENV, XDG_DATA_HOME: join(alias, "data") }
    const context = ctx(makeConfig(), { directory: real, env })
    const target = join(alias, "data", "janus-agent", "design", "proj", "id", "design.md")
    expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: target }, context).effect).toBe("deny")
  })

  it("evaluates a temp symlink pointing into a non-temp-located workspace by the rebased real form", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cap-link-"))
    const workspace = "/work/project"
    const link = join(tmp, "link")
    symlinkSync(workspace, link)
    const context = ctx(makeConfig(), { directory: workspace })
    const target = `${link}/src/a.ts`
    expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: target }, context).effect).toBe("deny")
    expect(evaluateRoleCapability("simple", { tool: "edit", pattern: target }, context).effect).toBe("ask")
  })
})

const WINDOWS_ENV: NodeJS.ProcessEnv = {
  HOME: "C:\\Users\\a",
  XDG_DATA_HOME: "C:\\Users\\a\\data",
  XDG_STATE_HOME: "C:\\Users\\a\\state",
  TMPDIR: "C:\\Users\\a\\Temp",
  TEMP: "C:\\Users\\a\\Temp",
  TMP: "C:\\Users\\a\\Temp",
}

describe("Windows drive-letter paths on a POSIX host", () => {
  it("recognizes drive-letter absolute roots and targets without a POSIX cwd prefix", () => {
    const containment = resolvePathContainment("C:\\Users\\a\\f.txt", "C:\\Users\\a")
    expect(containment.lexical).toBe("C:/Users/a/f.txt")
    expect(containment.real).toBe("C:/Users/a/f.txt")
    expect(containment.inside).toBe(true)
    expect(resolvePathContainment("src\\a.ts", "C:\\Users\\a").lexical).toBe("C:/Users/a/src/a.ts")
    expect(resolvePathContainment("c:/Users/a/f.txt", "C:\\Users\\a").inside).toBe(true)
    expect(resolvePathContainment("C:/users/a/f.txt", "c:\\users\\a").inside).toBe(true)
    expect(resolvePathContainment("C:\\Users\\a\\f.txt", "c:/Users/a").inside).toBe(true)
    expect(resolvePathContainment("C:\\Users\\b\\f.txt", "C:\\Users\\a").inside).toBe(false)
    expect(resolvePathContainment("D:/Users/a/f.txt", "C:/Users/a").inside).toBe(false)
  })

  it("evaluates edit/read verdicts with case-insensitive drive letters", () => {
    const uppercase = ctx(makeConfig(), { directory: "C:\\Users\\a\\work", env: WINDOWS_ENV })
    for (const target of ["C:\\Users\\a\\Temp\\f.txt", "c:/Users/a/Temp/f.txt"]) {
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: target }, uppercase).effect).toBe("allow")
      expect(evaluateRoleCapability("tech-lead", { tool: "external_directory", pattern: target }, uppercase).effect).toBe("allow")
    }
    for (const target of ["C:\\Users\\a\\f.txt", "c:/Users/a/f.txt"]) {
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: target }, uppercase).effect).toBe("deny")
      expect(evaluateRoleCapability("tech-lead", { tool: "read", pattern: target }, uppercase).effect).toBe("allow")
    }
    const lowercaseEnv = {
      ...WINDOWS_ENV,
      HOME: "c:\\users\\a",
      TMPDIR: "c:\\users\\a\\Temp",
      TEMP: "c:\\users\\a\\Temp",
      TMP: "c:\\users\\a\\Temp",
    }
    const lowercase = ctx(makeConfig(), { directory: "c:\\users\\a\\work", env: lowercaseEnv })
    for (const target of ["c:\\users\\a\\Temp\\f.txt", "C:/users/a/Temp/f.txt"]) {
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: target }, lowercase).effect).toBe("allow")
    }
    for (const target of ["c:\\users\\a\\f.txt", "C:/users/a/f.txt"]) {
      expect(evaluateRoleCapability("tech-lead", { tool: "edit", pattern: target }, lowercase).effect).toBe("deny")
      expect(evaluateRoleCapability("tech-lead", { tool: "read", pattern: target }, lowercase).effect).toBe("allow")
    }
  })

  it("normalizes backslashes for path actions but keeps shell raw", () => {
    const context = ctx(makeConfig(), {
      directory: "C:/Users/a/work",
      env: WINDOWS_ENV,
      privilegedPaths: ["C:\\Users\\a\\Zone\\**"],
    })
    for (const tool of ["read", "edit", "external_directory"] as const) {
      expect(evaluateRoleCapability("tech-lead", { tool, pattern: "C:/Users/a/Zone/x.txt" }, context).effect).toBe("deny")
    }
    const forwardPrivileged = ctx(makeConfig(), {
      directory: "C:/Users/a/work",
      env: WINDOWS_ENV,
      privilegedPaths: ["C:/Users/a/Zone/**"],
    })
    expect(evaluateRoleCapability("tech-lead", { tool: "read", pattern: "C:\\Users\\a\\Zone\\x.txt" }, forwardPrivileged).effect).toBe(
      "deny",
    )
    expect(evaluateRoleCapability("tech-lead", { tool: "shell", pattern: "cat C:/Users/a/Zone/x.txt" }, context).effect).toBe("allow")
    expect(evaluateRoleCapability("tech-lead", { tool: "shell", pattern: "cat C:\\Users\\a\\Zone\\x.txt" }, context).effect).toBe("deny")
  })
})

describe("sharedTmpdirRoots single source", () => {
  it("consumes resolveCapabilityDirPatterns without a duplicate env root append", () => {
    const tmp = freshTmpdir("ssot")
    const env = { ...ENV, TMPDIR: tmp }
    const context = ctx(makeConfig(), { env })
    const rules = compileRoleCapabilityRules("code-engineer-senior", context)
    const editAllows = rules.filter((rule) => rule.action === "edit" && rule.effect === "allow")
    expect(editAllows.filter((rule) => rule.resource === `${tmp}/opencode/**`)).toEqual([
      { action: "edit", resource: `${tmp}/opencode/**`, effect: "allow" },
    ])
    expect(new Set(editAllows.map((rule) => rule.resource)).size).toBe(editAllows.length)
    expect(
      evaluateRoleCapability("code-engineer-senior", { tool: "shell", pattern: `rm -rf ${tmp}/opencode/probe-1` }, context).effect,
    ).toBe("allow")
    expect(
      evaluateRoleCapability("code-engineer-senior", { tool: "shell", pattern: `rm -rf ${tmp}/other/probe-1` }, context).effect,
    ).toBe("deny")
  })
})
