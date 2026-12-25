#!/usr/bin/env bun
/**
 * Isolated OpenCode V2 integration proof for the janus-agent plugin.
 *
 * `resolveV2Host()` is the flow's FIRST statement: a missing or non-V2 host is
 * a hard failure, never a SKIP. The flow then boots the version-asserted host
 * against a deterministic fixture provider, loads the plugin from the
 * `install:local` directory through its `exports["."]`, and proves the 14
 * milestone gates against that live host in one run.
 *
 * Gates:
 *   (a) directory plugin load via exports["."]
 *   (b) 19-role permission matrix + worktree directory resolution (assumption 6)
 *   (c) out-of-order msg_ id transcript order
 *   (d) multi-turn continuation stale-answer rejection
 *   (e) cold-start busy detection
 *   (f) compaction before inbox promotion vs first wait after mid-turn compaction
 *   (g) journal persistence, torn-tail, repair-on-append, session.deleted cleanup, retention sweep
 *   (h) readCallerContextTokens watermark + cache invalidation
 *   (i) worktree/workspace tool directory resolution
 *   (j) user agents.<name> override preservation, and the retired
 *       agents.code-engineer key staying an inert user agent
 *   (k) one-time skill/command install idempotency
 *   (l) event-stream resubscribe + per-session pull backfill
 *   (m) per-serving-model adaptation injection + leaf event.tools pruning
 *   (n) per-create-model binding: a tier dispatch's child session serves the
 *       create-bound tier model, not the agent-registered model
 *
 * Self-contained: Bun builtins, node:fs/os/crypto, and the repo's own runtime
 * packages. Temp artifacts live only under the OS tmpdir (`${TMPDIR:-/tmp}/**`).
 */

import { createHash } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  JournalStore,
  PermissionAskRegistry,
  computeProjectId,
  createPendingAsksProbe,
  createSystemClock,
  loadPluginConfig,
  resolveJournalStateDir,
  type JournalRecord,
} from "@janus-agent/agent-runtime"

import { buildAgentDefinitions } from "../packages/opencode-adapter/src/agent-transform.ts"
import {
  RetrySchedule,
  createAskEventSink,
  createPermissionAdapter,
  startPermissionEventLoop,
} from "../packages/opencode-adapter/src/permission-adapter.ts"
import { createSessionAdapter } from "../packages/opencode-adapter/src/session-adapter.ts"
import { startRuntimeProvider } from "./integration-runtime-provider.ts"
import { createRuntimeHost, type RuntimeHost } from "./integration-runtime-host.ts"
import {
  createControllableEventDomain,
  createLivePermissionDomain,
  createLiveSessionDomain,
  findTurnToolResult,
  parseDispatchEnvelope,
} from "./integration-runtime-driver.ts"
import {
  type Assertion,
  resolvePluginEntry,
  resolveV2Host,
  type ResolvedHost,
} from "./integration-helpers.ts"

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function textOfParts(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return []
      const record = entry as Record<string, unknown>
      return record["type"] === "text" && typeof record["text"] === "string" ? [record["text"]] : []
    })
    .join("")
}

function toolErrorOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) continue
    const record = entry as Record<string, unknown>
    if (record["type"] !== "tool") continue
    const state = record["state"] as Record<string, unknown> | undefined
    if (state?.["status"] === "error") {
      const error = state["error"] as Record<string, unknown> | undefined
      return typeof error?.["message"] === "string" ? error["message"] : JSON.stringify(error)
    }
  }
  return undefined
}

function toolStatusOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) continue
    const record = entry as Record<string, unknown>
    if (record["type"] !== "tool") continue
    return (record["state"] as Record<string, unknown> | undefined)?.["status"] as string | undefined
  }
  return undefined
}

/** The last assistant message in the turn slice that carries a tool entry. */
function assistantWithTool(messages: readonly { type: string; content?: unknown }[]): { type: string; content?: unknown } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.type === "assistant" && toolStatusOf(message.content) !== undefined) return message
  }
  return undefined
}

function permissionError(message: string | undefined, token: string): boolean {
  return message !== undefined && message.includes(token)
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

interface MainContext {
  readonly host: RuntimeHost
  readonly assertions: Assertion[]
  readonly provider: ReturnType<typeof startRuntimeProvider>
  /** The main repo backing the genuine git worktree used by gates (b)/(i). */
  readonly repoDir: string
  /** A real `git worktree add` linked checkout inside the cleanroom. */
  readonly worktreeDir: string
}

/** Run one hermetic git command (no developer git config can leak in). */
function git(env: NodeJS.ProcessEnv, cwd: string, args: readonly string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Integration",
      GIT_AUTHOR_EMAIL: "integration@example.invalid",
      GIT_COMMITTER_NAME: "Integration",
      GIT_COMMITTER_EMAIL: "integration@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${proc.stderr.toString()}`)
  }
}

/** Construct a genuine git repository + linked worktree under the sandbox. */
function createRealGitWorktree(host: RuntimeHost): { repoDir: string; worktreeDir: string } {
  const repoDir = join(host.sandbox, "git-repo")
  mkdirSync(repoDir, { recursive: true })
  git(host.env, repoDir, ["-c", "init.defaultBranch=main", "init", "-q"])
  writeFileSync(join(repoDir, "base.txt"), "base\n")
  git(host.env, repoDir, ["add", "."])
  git(host.env, repoDir, ["commit", "-qm", "base"])
  const worktreeDir = join(host.sandbox, "git-worktree")
  git(host.env, repoDir, ["worktree", "add", "-q", "-b", "gate-worktree", worktreeDir])
  return { repoDir, worktreeDir }
}

export async function runIntegration(): Promise<number> {
  // FIRST statement: resolve and assert the V2 host. Missing/V1 host throws.
  const resolvedHost: ResolvedHost = await resolveV2Host()
  console.log(
    `integration: V2 host tier=${resolvedHost.tier} version=${resolvedHost.version} binary=${resolvedHost.binary}`,
  )

  const plugin = resolvePluginEntry()
  console.log(`integration: plugin install dir = ${plugin.installDir}`)
  console.log(`integration: plugin entry (exports["."]) = ${plugin.entry}`)

  const provider = startRuntimeProvider()
  const host = await createRuntimeHost(provider.url, {
    // code-engineer gets a tiny context so gate (f) can force real auto-compaction;
    // every other model keeps 1M so reported watermark usage never compacts.
    modelContextById: { "code-engineer-compact": 1500 },
    compactionAuto: true,
    // Register a second real memory server (`janus_memory`) so assumption-7 can
    // exercise both host-facing tool-name forms on the live host.
    memoryAliasServer: true,
    pluginConfigOverrides: {
      install_skill: true,
      install_commands: true,
      memory_enabled: true,
      model_prompts: { janus: "## FIXTURE ADAPTATION BLOCK\nsentinel-adaptation-janus" },
    },
  })
  const { repoDir, worktreeDir } = createRealGitWorktree(host)
  const assertions: Assertion[] = []
  const ctx: MainContext = { host, assertions, provider, repoDir, worktreeDir }

  const push = (name: string, pass: boolean, detail: string): void => {
    assertions.push({ name, pass, detail })
  }

  try {
    await host.start()

    // -- Gate (a): plugin directory load through exports["."] -------------
    await proveGateA(ctx, plugin, push)

    // -- Gate (b): 19-role matrix, live exclusion, worktree resolution -----
    await proveGateB(ctx, push)

    // -- Gate (c): out-of-order msg_ id transcript order ------------------
    await proveGateC(ctx, push)

    // -- Gate (d): continuation stale-answer rejection --------------------
    await proveGateD(ctx, push)

    // -- Gate (e): cold-start busy detection ------------------------------
    await proveGateE(ctx, push)

    // -- Gate (f): compaction before promotion / first wait after ---------
    await proveGateF(ctx, push)

    // -- Gate (g): journal persistence and lifecycle ----------------------
    await proveGateG(ctx, push)

    // -- Gate (h): caller context watermark + cache invalidation ----------
    await proveGateH(ctx, push)

    // -- Gate (i): worktree tool directory resolution ---------------------
    await proveGateI(ctx, push)

    // -- Gate (l): event-stream resubscribe + pull backfill ---------------
    await proveGateL(ctx, push)

    // -- Gate (m): adaptation injection + leaf tool pruning ---------------
    await proveGateM(ctx, push)

    // -- Gate (n): tier dispatch binds the model the host serves ----------
    await proveGateN(ctx, push)

    // -- Gate (j-c): no config block => plugin-registered lane effective --
    await proveGateJLaneDefault(ctx, push)

    // -- Gate (k, first half): snapshot installed skills/commands ---------
    const beforeReload = snapshotInstalled(host)

    // -- Gate (j-a/j-d) + (k, second half): reload with an ordinary
    // override and the retired `agents.code-engineer` key ------------------
    host.setAgents({
      consultant: { model: "fixture/simple", mode: "primary", description: "FIXTURE-USER-CONSULTANT" },
      "code-engineer": {
        model: "fixture/simple",
        mode: "subagent",
        description: "FIXTURE-RETIRED-CODE-ENGINEER",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
    })
    await host.restart()
    console.log("integration: reload mechanism = restart `opencode serve` against the same cleanroom state")
    await proveGateJReload1(ctx, push)

    // -- Gate (j-b): reload with an explicit code-engineer-junior override ------
    host.setAgents({
      "code-engineer-junior": {
        model: "fixture/simple",
        mode: "subagent",
        description: "FIXTURE-USER-ENGINEER",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
      "code-engineer-senior": {
        model: "fixture/simple",
        mode: "subagent",
        description: "FIXTURE-USER-ENGINEER-SENIOR",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
      // The retired unsplit key is an ordinary inert user agent, never the seat.
      "code-engineer": {
        model: "fixture/simple",
        mode: "subagent",
        description: "RETIRED-CODE-ENGINEER",
      },
    })
    await host.restart()
    await proveGateJPrecedence(ctx, push)

    const afterReload = snapshotInstalled(host)
    proveGateK(beforeReload, afterReload, push)
  } finally {
    try {
      await host.cleanup()
    } finally {
      provider.stop()
    }
  }

  console.log("")
  console.log("=== integration evidence ===")
  let gate = ""
  for (const assertion of assertions) {
    const tag = assertion.pass ? "PASS" : "FAIL"
    console.log(`  [${tag}] ${assertion.name} - ${assertion.detail}`)
    gate = assertion.name
  }
  void gate
  const failed = assertions.filter((assertion) => !assertion.pass)
  console.log("")
  if (assertions.length > 0 && failed.length === 0) {
    console.log(`integration: PASS (${assertions.length} assertions)`)
    return 0
  }
  console.error(`integration: FAIL (${failed.length} of ${assertions.length} assertions failed)`)
  for (const assertion of failed) console.error(`  FAIL: ${assertion.name} - ${assertion.detail}`)
  return 1
}

async function newSession(
  host: RuntimeHost,
  agent: string,
  directory = host.project,
  modelId = agent,
): Promise<string> {
  const session = (await host.apiData("/session", {
    title: `integration ${agent} ${crypto.randomUUID().slice(0, 8)}`,
    agent,
    model: { providerID: "fixture", id: modelId },
    location: { directory },
  })) as { id: string }
  return session.id
}

/** Create a session that inherits the agent's configured model (no model override). */
async function newConfiguredSession(host: RuntimeHost, agent: string, directory = host.project): Promise<string> {
  const session = (await host.apiData("/session", {
    title: `integration ${agent} ${crypto.randomUUID().slice(0, 8)}`,
    agent,
    location: { directory },
  })) as { id: string }
  return session.id
}

/**
 * Prompt one scripted edit/write and return the raw pending permission shape
 * (action + submitted resources), then reject it to unblock the turn.
 */
async function probeAskResource(
  host: RuntimeHost,
  sessionID: string,
  path: string,
): Promise<{ action: string | undefined; resources: string[] }> {
  await host.prompt(sessionID, {
    text: `FIXTURE_COMMAND:${JSON.stringify({ tool: "write", args: { path, content: "x" } })}`,
  })
  let pending: Array<{ id: string; action?: string; resources?: unknown }> = []
  for (let i = 0; i < 120; i++) {
    pending = (await host.permissions(sessionID)) as Array<{ id: string; action?: string; resources?: unknown }>
    if (pending.length > 0) break
    await sleep(150)
  }
  const first = pending[0]
  for (const ask of pending) {
    try {
      await host.replyPermission(sessionID, ask.id, "reject")
    } catch {
      // best-effort unblock
    }
  }
  return {
    action: first?.action,
    resources: Array.isArray(first?.resources) ? (first.resources as string[]) : [],
  }
}

/** Prompt one scripted tool call and return its raw tool output text. */
async function invokeScriptedTool(
  host: RuntimeHost,
  sessionID: string,
  tool: string,
  args: unknown,
  timeoutMs = 120_000,
): Promise<{ output: string; error?: string; status?: string }> {
  const requestID = `msg_gate_${crypto.randomUUID().replaceAll("-", "")}`
  await host.prompt(sessionID, {
    id: requestID,
    text: `FIXTURE_COMMAND:${JSON.stringify({ tool, args })}`,
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const messages = await host.context(sessionID)
    const result = findTurnToolResult(messages, requestID, tool)
    if (result.status === "completed") return { output: result.output, status: "completed" }
    if (result.status === "error") {
      const record = assistantWithTool(messages)
      return {
        output: "",
        error: toolErrorOf(record?.content) ?? JSON.stringify(result.detail),
        status: "error",
      }
    }
    if (result.status === "turn-closed") return { output: "", error: "turn closed", status: "turn-closed" }
    await sleep(200)
  }
  throw new Error(`scripted ${tool} did not finish within ${timeoutMs}ms`)
}

async function waitSessionIdle(host: RuntimeHost, sessionID: string, timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = await host.session(sessionID)
    if (info.time?.idle !== undefined) return true
    await sleep(150)
  }
  return false
}

async function proveGateA(
  ctx: MainContext,
  plugin: ReturnType<typeof resolvePluginEntry>,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host } = ctx
  push(
    "gate (a) install manifest exports[\".\"] resolves the entry",
    plugin.kind === "installed" ? plugin.entry.endsWith(join("dist", "index.js")) : existsSync(plugin.entry),
    `kind=${plugin.kind} installDir=${plugin.installDir} entry=${plugin.entry}`,
  )
  push(
    "gate (a) host config points the directory loader at the install dir",
    Array.isArray(host.config["plugins"]) && (host.config["plugins"] as string[])[0] === host.installDir,
    `plugins=${JSON.stringify(host.config["plugins"])}`,
  )

  // Warm the plugin (setup is lazy on first use) and prove a plugin-provided
  // tool executes end-to-end from the directory-loaded bundle.
  const janus = await newSession(host, "janus")
  ctx.provider.arm("common-explorer", [{ kind: "text", text: "gate-a child" }])
  const result = await invokeScriptedTool(host, janus, "janus_dispatch", {
    role: "common-explorer",
    prompt: "gate a",
    return_handle: true,
  })
  const envelope = result.output.length > 0 ? parseDispatchEnvelope(result.output) : undefined
  push(
    "gate (a) directory-loaded plugin registers and executes janus_dispatch",
    result.status === "completed" && envelope?.["status"] === "completed",
    result.status === "completed"
      ? `envelope status=${String(envelope?.["status"])} job_id=${String(envelope?.["job_id"])}`
      : `tool ${result.status}: ${result.error ?? "no output"}`,
  )
}

async function proveGateB(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host } = ctx
  // -- Static rule inspection of the 19-role matrix ---------------------
  const pluginConfig = await loadPluginConfig(host.env, { clientId: "opencode" })
  const definitions = await buildAgentDefinitions({
    pluginConfig,
    namespace: "integration",
    directory: host.project,
    env: host.env,
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition.target]))
  // `byName` is keyed by the host-facing agent name; resolve each role key to
  // its configured name (the coding lane is split into the two code-engineer seats).
  const agentNameOf = (role: string): string =>
    String((pluginConfig as unknown as Record<string, unknown>)[`${role.replaceAll("-", "_")}_agent`])
  const roles = [
    "janus", "simple", "consultant", "architect", "tech-lead", "code-engineer-junior",
    "code-engineer-senior", "author", "author-writer-junior", "author-writer-senior",
    "author-reviewer-junior", "author-reviewer-senior", "common-explorer", "consultant-analyst",
    "consultant-critic", "consultant-auditor", "solution-reviewer", "code-reviewer-junior",
    "code-reviewer-senior",
  ]
  push(
    "gate (b) static: compiler emits exactly the 19-role matrix",
    definitions.length === roles.length && roles.every((role) => byName.has(agentNameOf(role))),
    `definitions=${definitions.length} names=${[...byName.keys()].join(",")}`,
  )

  const rules = (role: string): Array<{ action: string; resource: string; effect: string }> =>
    (byName.get(agentNameOf(role))?.permissions ?? []) as Array<{ action: string; resource: string; effect: string }>
  const hasRule = (role: string, action: string, resource: string, effect: string): boolean =>
    rules(role).some((rule) => rule.action === action && rule.resource === resource && rule.effect === effect)
  const lastRule = (role: string) => rules(role).at(-1)
  const journalRoot = resolveJournalStateDir(host.env)

  push(
    "gate (b) static: code-engineer allows workspace edit, denies external roots, grants only the shared tmp scope",
    hasRule("code-engineer-junior", "edit", "*", "allow") &&
      hasRule("code-engineer-junior", "external_directory", "*", "deny") &&
      rules("code-engineer-junior").some(
        (rule) =>
          rule.action === "external_directory" &&
          rule.effect === "allow" &&
          rule.resource.endsWith("/opencode/**"),
      ) &&
      hasRule("code-engineer-junior", "shell", "*", "allow") &&
      hasRule("code-engineer-junior", "subagent", "*", "deny") &&
      hasRule("code-engineer-junior", "janus_dispatch", "*", "deny"),
    `edit=${hasRule("code-engineer-junior", "edit", "*", "allow")} externalDeny=${hasRule("code-engineer-junior", "external_directory", "*", "deny")} dispatchDeny=${hasRule("code-engineer-junior", "janus_dispatch", "*", "deny")}`,
  )
  push(
    "gate (b) static: common-explorer is a read-only leaf that denies edit/shell/dispatch and allows web",
    hasRule("common-explorer", "edit", "*", "deny") &&
      hasRule("common-explorer", "external_directory", "*", "deny") &&
      hasRule("common-explorer", "shell", "*", "deny") &&
      hasRule("common-explorer", "subagent", "*", "deny") &&
      hasRule("common-explorer", "janus_dispatch", "*", "deny") &&
      hasRule("common-explorer", "webfetch", "*", "allow") &&
      hasRule("common-explorer", "websearch", "*", "allow"),
    `editDeny=${hasRule("common-explorer", "edit", "*", "deny")} webAllow=${hasRule("common-explorer", "webfetch", "*", "allow")}`,
  )
  push(
    "gate (b) static: simple asks on workspace edit and denies dispatch/subagent",
    hasRule("simple", "edit", "*", "ask") &&
      hasRule("simple", "subagent", "*", "deny") &&
      hasRule("simple", "janus_dispatch", "*", "deny"),
    `editAsk=${hasRule("simple", "edit", "*", "ask")}`,
  )
  push(
    "gate (b) static: author-reviewer-senior is read-only and keeps budgeted web lookups",
    hasRule("author-reviewer-senior", "edit", "*", "deny") &&
      hasRule("author-reviewer-senior", "shell", "*", "deny") &&
      hasRule("author-reviewer-senior", "subagent", "*", "deny") &&
      hasRule("author-reviewer-senior", "webfetch", "*", "allow") &&
      hasRule("author-reviewer-senior", "websearch", "*", "allow"),
    `editDeny=${hasRule("author-reviewer-senior", "edit", "*", "deny")} shellDeny=${hasRule("author-reviewer-senior", "shell", "*", "deny")} subagentDeny=${hasRule("author-reviewer-senior", "subagent", "*", "deny")} web=${hasRule("author-reviewer-senior", "webfetch", "*", "allow")}`,
  )
  push(
    "gate (b) static: every role ends with the journal-dir edit deny (last-match wins)",
    roles.every((role) => {
      const last = lastRule(role)
      return last?.action === "edit" && last.effect === "deny" && last.resource.startsWith(journalRoot)
    }),
    `lastRules=${roles.map((role) => `${role}:${lastRule(role)?.resource}`).join("|")}`,
  )
  push(
    "gate (b) static assumption-6: an inside-worktree pattern compiles to session-relative + absolute twins",
    hasRule("author-writer-senior", "edit", "userdoc/**", "allow") &&
      hasRule("author-writer-senior", "edit", `${host.project}/userdoc/**`, "allow"),
    `relative=${hasRule("author-writer-senior", "edit", "userdoc/**", "allow")} absolute=${hasRule("author-writer-senior", "edit", `${host.project}/userdoc/**`, "allow")}`,
  )

  // -- Static temp-dir tiering: primaries hold the system tmpdir, coding leaves
  // hold only the shared `<tmpdir>/opencode/**` scope, non-coding sub-leaves
  // hold neither ----------------------------------------------------------
  const primaries = ["janus", "simple", "consultant", "architect", "tech-lead", "author"]
  const codingSeats = ["code-engineer-junior", "code-engineer-senior"]
  const nonCodingSubagents = [
    "author-writer-junior", "author-writer-senior", "author-reviewer-junior", "author-reviewer-senior",
    "common-explorer", "consultant-analyst", "consultant-critic", "consultant-auditor",
    "solution-reviewer", "code-reviewer-junior", "code-reviewer-senior",
  ]
  // The portable `/tmp` and `/private/tmp` fallback roots are always admitted
  // by `resolveTempRoots`, so these exact rules are always emitted.
  const primaryTmpOk = primaries.every((role) =>
    ["edit", "read", "external_directory"].every((action) =>
      hasRule(role, action, "/tmp/**", "allow") && hasRule(role, action, "/private/tmp/**", "allow"),
    ),
  )
  push(
    "gate (b) static: the six primaries hold portable system-tmpdir edit/read/external allows",
    primaryTmpOk,
    primaries.map((role) =>
      `${role}:${["edit", "read", "external_directory"].map((action) => `${action}=${hasRule(role, action, "/tmp/**", "allow") && hasRule(role, action, "/private/tmp/**", "allow")}`).join(",")}`,
    ).join("|"),
  )
  const codingTmpOk = codingSeats.every((role) =>
    rules(role).some(
      (rule) =>
        rule.action === "edit" &&
        rule.effect === "allow" &&
        (rule.resource === "/tmp/opencode/**" || rule.resource === "/private/tmp/opencode/**"),
    ) &&
    !hasRule(role, "edit", "/tmp/**", "allow") &&
    !hasRule(role, "edit", "/private/tmp/**", "allow"),
  )
  push(
    "gate (b) static: the coding seats hold only /opencode/**-suffixed temp allows (no bare temp-root edit allow)",
    codingTmpOk,
    codingSeats.map((role) =>
      `${role}:shared=${rules(role).some((rule) => rule.action === "edit" && rule.effect === "allow" && (rule.resource === "/tmp/opencode/**" || rule.resource === "/private/tmp/opencode/**"))} bare=${hasRule(role, "edit", "/tmp/**", "allow") || hasRule(role, "edit", "/private/tmp/**", "allow")}`,
    ).join("|"),
  )
  const isTempAllow = (rule: { action: string; resource: string; effect: string }): boolean =>
    (rule.action === "edit" || rule.action === "read" || rule.action === "external_directory") &&
    rule.effect === "allow" &&
    rule.resource.endsWith("/**") &&
    (rule.resource.startsWith("/tmp/") || rule.resource.startsWith("/private/tmp/"))
  const subagentLeak = nonCodingSubagents.filter((role) => rules(role).some(isTempAllow))
  push(
    "gate (b) static: the 11 non-coding subagents hold no temp-root edit/read/external allow",
    subagentLeak.length === 0,
    subagentLeak.length === 0 ? `checked=${nonCodingSubagents.length}` : `leaks=${subagentLeak.join(",")}`,
  )

  // -- Live exclusion + simple ask --------------------------------------
  const explorer = await newSession(host, "common-explorer")
  const editDenied = await invokeScriptedTool(host, explorer, "edit", {
    path: "fixture.txt",
    oldString: "deterministic",
    newString: "X",
  })
  push(
    "gate (b) live: common-explorer edit fails by tool exclusion",
    editDenied.error?.includes('No tool named "edit" is currently available') === true,
    editDenied.error ?? "no error",
  )
  const dispatchDenied = await invokeScriptedTool(host, explorer, "janus_dispatch", {
    role: "common-explorer",
    prompt: "leaf recursion",
  })
  push(
    "gate (b) live: common-explorer janus_dispatch fails by tool exclusion",
    dispatchDenied.error?.includes('No tool named "janus_dispatch" is currently available') === true,
    dispatchDenied.error ?? "no error",
  )
  const reviewer = await newSession(host, "author-reviewer-senior")
  const bashDenied = await invokeScriptedTool(host, reviewer, "bash", { command: "echo hi" })
  push(
    "gate (b) live: author-reviewer-senior bash fails by tool exclusion",
    bashDenied.error?.includes('No tool named "shell" is currently available') === true,
    bashDenied.error ?? "no error",
  )
  const techLead = await newSession(host, "tech-lead")
  const tlEdit = await invokeScriptedTool(host, techLead, "edit", {
    path: "fixture.txt",
    oldString: "deterministic",
    newString: "X",
  })
  push(
    "gate (b) live: tech-lead edit is denied (exclusion or per-call permission denial)",
    tlEdit.error?.includes('No tool named "edit" is currently available') === true ||
      tlEdit.error?.includes("Permission denied: edit") === true,
    tlEdit.error ?? "no error",
  )

  const simple = await newSession(host, "simple")
  // The ask must fire on a target OUTSIDE the system tmpdir: the six primaries
  // (and simple in particular) now hold a system-tmpdir edit allow, so a probe
  // under tmpdir() would complete silently instead of surfacing an ask. The
  // sentinel root is never written (the ask fires before any disk write and the
  // ask is rejected below), so a lexical guard that it stays outside every
  // known temp/workspace root is enough.
  const outsideProbeRoot = "/janus-integration-external-probe"
  const outsideTmpRoots = [tmpdir(), realpathSync(tmpdir()), host.project, ctx.worktreeDir]
  if (outsideTmpRoots.some((root) => outsideProbeRoot === root || outsideProbeRoot.startsWith(`${root}/`))) {
    throw new Error(
      `simple-outside sentinel ${outsideProbeRoot} collides with a tmpdir/workspace root (${outsideTmpRoots.join(", ")}); refusing to run the outside-workspace ask probe`,
    )
  }
  const outside = join(outsideProbeRoot, "simple-outside.txt")
  await host.prompt(simple, {
    text: `FIXTURE_COMMAND:${JSON.stringify({ tool: "write", args: { path: outside, content: "x" } })}`,
  })
  let pending: Array<{ id: string; action: string; sessionID: string }> = []
  const askDeadline = Date.now() + 20_000
  while (Date.now() < askDeadline) {
    pending = (await host.permissions(simple)) as Array<{ id: string; action: string; sessionID: string }>
    if (pending.length > 0) break
    await sleep(200)
  }
  push(
    "gate (b) live: simple's outside-tmpdir edit surfaces a pending ask (not silent allow/deny)",
    pending.length > 0,
    pending.length > 0 ? `requestID=${pending[0]?.id} action=${pending[0]?.action}` : "no pending permission",
  )
  // Detail-conditioned: only meaningful when an ask surfaced above.
  push(
    "gate (b) live: the surfaced simple-outside ask targets action edit (as observed)",
    pending.length === 0 || pending[0]?.action === "edit",
    `askCount=${pending.length} action=${pending[0]?.action}`,
  )
  for (const ask of pending) {
    try {
      await host.replyPermission(simple, ask.id, "reject")
    } catch {
      // best-effort unblock
    }
  }

  // -- AC7(b)/(c): the system-tmpdir tier completes without an ask ---------
  // tech-lead writes across the tmpdir spellings; simple writes once and must
  // surface ZERO pending asks for the session.
  const probeRoot = join(tmpdir(), "janus-any-plugin-probe")
  mkdirSync(probeRoot, { recursive: true })
  const realTmpRoot = realpathSync(tmpdir())
  const uniqueSuffix = () => `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`
  const tlTargets = [
    join(tmpdir(), "opencode", `tl-${uniqueSuffix()}.txt`),
    join(realTmpRoot, "opencode", `tl-${uniqueSuffix()}.txt`),
    join(probeRoot, `tl-${uniqueSuffix()}.txt`),
  ]
  const touched: string[] = []
  try {
    for (const target of tlTargets) {
      touched.push(target)
      const outcome = await invokeScriptedTool(host, techLead, "write", { path: target, content: "x" })
      push(
        "gate (b) live AC7(b): tech-lead write completes inside the system tmpdir",
        outcome.status === "completed" && existsSync(target),
        `path=${target} status=${outcome.status} exists=${existsSync(target)} ${outcome.error ?? ""}`.trim(),
      )
    }
    const simpleTmpTarget = join(probeRoot, `simple-${uniqueSuffix()}.txt`)
    touched.push(simpleTmpTarget)
    const simpleOutcome = await invokeScriptedTool(host, simple, "write", { path: simpleTmpTarget, content: "x" })
    push(
      "gate (b) live AC7(c): simple write completes inside the system tmpdir",
      simpleOutcome.status === "completed" && existsSync(simpleTmpTarget),
      `path=${simpleTmpTarget} status=${simpleOutcome.status} exists=${existsSync(simpleTmpTarget)} ${simpleOutcome.error ?? ""}`.trim(),
    )
    let lateAsks: unknown[] = []
    for (let i = 0; i < 14; i++) {
      lateAsks = (await host.permissions(simple)) as unknown[]
      if (lateAsks.length > 0) break
      await sleep(150)
    }
    push(
      "gate (b) live AC7(c): simple's tmpdir write surfaces zero pending asks",
      lateAsks.length === 0,
      `pending=${lateAsks.length}`,
    )
  } finally {
    for (const target of touched) {
      try {
        rmSync(target, { force: true })
      } catch {
        // best-effort cleanup
      }
    }
    try {
      rmSync(probeRoot, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }

  // -- Worktree directory resolution (assumption-6, real git worktree) ---
  const worktree = ctx.worktreeDir
  mkdirSync(join(worktree, "userdoc"), { recursive: true })
  writeFileSync(join(worktree, "fixture.txt"), "worktree fixture")
  writeFileSync(join(host.project, "fixture-project-b.txt"), "project fixture")

  // A `simple` session observes the raw permission resource shapes: the host
  // submits a worktree-internal path session-relative and an outside path as
  // an absolute glob (M0-verified semantics).
  const simpleWt = await newSession(host, "simple", worktree)
  const insideResource = await probeAskResource(host, simpleWt, "gate-inside.txt")
  push(
    "gate (b) live assumption-6: an inside-worktree edit targets action edit with a session-relative resource",
    insideResource.action === "edit" && insideResource.resources[0] === "gate-inside.txt",
    `action=${insideResource.action} resources=${JSON.stringify(insideResource.resources)} root=${worktree}`,
  )
  const outsideAbsolute = "/janus-integration-external-probe/gate-outside-resource.txt"
  const outsideResource = await probeAskResource(host, simpleWt, outsideAbsolute)
  push(
    "gate (b) live assumption-6: an outside-worktree edit targets an absolute resource",
    outsideResource.resources[0] === outsideAbsolute && outsideResource.resources[0]?.startsWith("/") === true,
    `action=${outsideResource.action} resources=${JSON.stringify(outsideResource.resources)}`,
  )

  const writer = await newSession(host, "author-writer-senior", worktree)
  const insideOk = await invokeScriptedTool(host, writer, "write", { path: "userdoc/ok.md", content: "inside" })
  const insideFile = join(worktree, "userdoc", "ok.md")
  push(
    "gate (b) live assumption-6: a worktree-relative writer-root edit resolves against location.directory",
    insideOk.status === "completed" && existsSync(insideFile),
    `status=${insideOk.status} fileExists=${existsSync(insideFile)} path=${insideFile} worktree=${worktree}`,
  )
  const relativeDeny = await invokeScriptedTool(host, writer, "write", { path: "other.txt", content: "x" })
  push(
    "gate (b) live assumption-6: an inside-worktree path outside the grant is a session-relative edit denial",
    permissionError(relativeDeny.error, "Permission denied: edit") === true,
    relativeDeny.error ?? "no error",
  )
  const outsideDeny = await invokeScriptedTool(host, writer, "write", {
    path: join(host.project, "fixture-project-b.txt"),
    content: "x",
  })
  push(
    "gate (b) live assumption-6: an outside-worktree path is denied through external_directory (absolute glob)",
    permissionError(outsideDeny.error, "Permission denied: external_directory") === true,
    outsideDeny.error ?? "no error",
  )

  // -- Memory tool-name forms (assumption-7) ----------------------------
  push(
    "gate (b) static assumption-7: memory-denied roles deny BOTH janus-memory_* and janus_memory_*",
    ["code-engineer-junior", "code-engineer-senior", "common-explorer", "author-reviewer-senior"].every(
      (role) => hasRule(role, "janus-memory_*", "*", "deny") && hasRule(role, "janus_memory_*", "*", "deny"),
    ),
    `perRole=${["code-engineer-junior", "code-engineer-senior", "common-explorer", "author-reviewer-senior"]
      .map((role) => `${role}:${hasRule(role, "janus-memory_*", "*", "deny") && hasRule(role, "janus_memory_*", "*", "deny")}`)
      .join(",")}`,
  )
  push(
    "gate (b) static assumption-7: a memory-capable role (janus) carries no memory deny rule",
    !hasRule("janus", "janus-memory_*", "*", "deny") && !hasRule("janus", "janus_memory_*", "*", "deny"),
    `janusHyphenDeny=${hasRule("janus", "janus-memory_*", "*", "deny")} janusUnderscoreDeny=${hasRule("janus", "janus_memory_*", "*", "deny")}`,
  )
  const memoryCapable = await newSession(host, "janus")
  const memoryLeaf = await newSession(host, "common-explorer")
  const hyphenCapable = await invokeScriptedTool(host, memoryCapable, "janus-memory_memory_recall", { tier: "fast", limit: 1 }, 90_000)
  const hyphenLeaf = await invokeScriptedTool(host, memoryLeaf, "janus-memory_memory_recall", { tier: "fast", limit: 1 }, 90_000)
  push(
    "gate (b) live assumption-7: janus-memory_* is retained by a memory-capable role and pruned in a memory-denied leaf",
    hyphenCapable.status === "completed" &&
      hyphenLeaf.error?.includes('No tool named "janus-memory_memory_recall" is currently available') === true,
    `capable=${hyphenCapable.status} leaf=${hyphenLeaf.error ?? hyphenLeaf.status}`,
  )
  const underscoreCapable = await invokeScriptedTool(host, memoryCapable, "janus_memory_memory_recall", { tier: "fast", limit: 1 }, 90_000)
  const underscoreLeaf = await invokeScriptedTool(host, memoryLeaf, "janus_memory_memory_recall", { tier: "fast", limit: 1 }, 90_000)
  push(
    "gate (b) live assumption-7: janus_memory_* is retained by a memory-capable role and pruned in a memory-denied leaf",
    underscoreCapable.status === "completed" &&
      underscoreLeaf.error?.includes('No tool named "janus_memory_memory_recall" is currently available') === true,
    `capable=${underscoreCapable.status} leaf=${underscoreLeaf.error ?? underscoreLeaf.status}`,
  )
}

async function proveGateC(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const domain = createLiveSessionDomain(host)
  const adapter = createSessionAdapter(domain)
  const created = await adapter.createSession({
    title: "gate c out-of-order ids",
    agentName: "janus",
    model: { providerID: "fixture", modelID: "janus" },
    directory: host.project,
  })
  if (!created.ok) {
    push("gate (c) out-of-order msg_ ids", false, `createSession failed: ${created.error}`)
    return
  }
  const sessionID = created.value.id
  // Non-ascending ids: "zzz" is inserted first, "aaa" second.
  const firstID = "msg_zzz_out_of_order"
  const secondID = "msg_aaa_out_of_order"
  provider.arm("janus", [{ kind: "text", text: "order-first" }, { kind: "text", text: "order-second" }])
  const submit = async (id: string, prompt: string) =>
    adapter.submitTurn({
      sessionID,
      directory: host.project,
      requestMessageID: id,
      prompt,
      agentName: "janus",
      model: null,
    })
  await submit(firstID, "first turn")
  for (let i = 0; i < 100 && !(await host.session(sessionID)).time?.idle; i++) await sleep(100)
  await submit(secondID, "second turn")
  for (let i = 0; i < 100; i++) {
    const read = await adapter.readTurn({ sessionID, directory: host.project, requestMessageID: secondID, reservedAt: 0 })
    if (read.ok && read.value.terminalIdle !== undefined) break
    await sleep(100)
  }
  const firstRead = await adapter.readTurn({ sessionID, directory: host.project, requestMessageID: firstID, reservedAt: 0 })
  const secondRead = await adapter.readTurn({ sessionID, directory: host.project, requestMessageID: secondID, reservedAt: 0 })
  const firstText = firstRead.ok ? firstRead.value.assistantMessages.map((m) => m.text).join("") : ""
  const secondText = secondRead.ok ? secondRead.value.assistantMessages.map((m) => m.text).join("") : ""
  const context = await host.context(sessionID)
  const firstIndex = context.findIndex((message) => message.id === firstID)
  const secondIndex = context.findIndex((message) => message.id === secondID)
  push(
    "gate (c) readTurn anchors on insertion order, not ascending msg_ id order",
    firstText.includes("order-first") &&
      secondText.includes("order-second") &&
      firstIndex >= 0 &&
      secondIndex > firstIndex,
    `first="${firstText}" second="${secondText}" insertion firstIndex=${firstIndex} secondIndex=${secondIndex} ids=${firstID}<${secondID}`,
  )
}

async function proveGateD(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const caller = await newSession(host, "janus")
  provider.arm("common-explorer", [{ kind: "text", text: "ANSWER-ONE" }, { kind: "text", text: "ANSWER-TWO" }])
  const launched = await invokeScriptedTool(host, caller, "janus_dispatch", {
    role: "common-explorer",
    prompt: "turn one",
    return_handle: true,
  })
  const envelope = parseDispatchEnvelope(launched.output)
  const sessionID = envelope?.["session_id"]
  push(
    "gate (d) first dispatch completes with answer one and returns a reusable session id",
    launched.status === "completed" &&
      typeof sessionID === "string" &&
      typeof envelope?.["text"] === "string" &&
      (envelope?.["text"] as string).includes("ANSWER-ONE"),
    `status=${launched.status} session=${String(sessionID)} text=${String(envelope?.["text"]).slice(0, 80)}`,
  )
  if (typeof sessionID !== "string") return
  const continued = await invokeScriptedTool(host, caller, "janus_dispatch_continue", {
    session_id: sessionID,
    prompt: "turn two",
  })
  push(
    "gate (d) the continuation returns only the NEW turn's answer, never the earlier turn's",
    continued.status === "completed" &&
      continued.output.includes("ANSWER-TWO") &&
      !continued.output.includes("ANSWER-ONE"),
    `status=${continued.status} output=${continued.output.slice(0, 160)}`,
  )
}

async function proveGateE(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const domain = createLiveSessionDomain(host)
  const adapter = createSessionAdapter(domain)
  const created = await adapter.createSession({
    title: "gate e busy",
    agentName: "consultant",
    model: { providerID: "fixture", modelID: "consultant" },
    directory: host.project,
  })
  if (!created.ok) {
    push("gate (e) cold-start busy detection", false, `createSession failed: ${created.error}`)
    return
  }
  const sessionID = created.value.id
  provider.arm("consultant", [{ kind: "held", gate: "gate-e-busy", text: "gate-e never final" }])
  const requestID = "msg_gate_e_busy"
  await adapter.submitTurn({
    sessionID,
    directory: host.project,
    requestMessageID: requestID,
    prompt: "hold this turn open",
    agentName: "consultant",
    model: null,
  })
  // Wait until the provider is serving and an in-flight assistant exists.
  for (let i = 0; i < 100; i++) {
    if (provider.hasRequested("consultant")) break
    await sleep(100)
  }
  await sleep(500)
  const status = await adapter.readSessionStatus({ sessionID, directory: host.project })
  push(
    "gate (e) a session mid-generation at observation start reports busy, never false idle",
    status.ok && status.value === "busy",
    `readSessionStatus=${status.ok ? status.value : `error ${status.error}`}`,
  )
  await provider.release("gate-e-busy")
  await waitSessionIdle(host, sessionID, 30_000)
}

async function proveGateF(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const domain = createLiveSessionDomain(host)
  const adapter = createSessionAdapter(domain)
  const created = await adapter.createSession({
    title: "gate f compaction",
    agentName: "code-engineer-junior",
    model: { providerID: "fixture", modelID: "code-engineer-compact" },
    directory: host.project,
  })
  if (!created.ok) {
    push("gate (f) compaction before promotion / first wait after", false, `createSession failed: ${created.error}`)
    return
  }
  const sessionID = created.value.id
  const t0 = Date.now()
  const r1 = "msg_f_r1_inbox"
  const r2 = "msg_f_r2_inbox"
  provider.arm("code-engineer-compact", [
    { kind: "held", gate: "gate-f-turn1", text: "turn1 final" },
    { kind: "held", gate: "gate-f-turn2", text: "turn2 final" },
  ])
  await adapter.submitTurn({
    sessionID,
    directory: host.project,
    requestMessageID: r1,
    prompt: 'USAGECMD:{"promptTokens":50000} first turn over the tiny ceiling',
    agentName: "code-engineer-junior",
    model: null,
  })
  // Wait for the in-flight held turn to register its gate.
  for (let i = 0; i < 100; i++) {
    const read = await adapter.readTurn({ sessionID, directory: host.project, requestMessageID: r1, reservedAt: t0 })
    if (read.ok && read.value.assistantMessages.length > 0) break
    await sleep(150)
  }
  // Queue the promotion turn while the session is busy.
  await adapter.submitTurn({
    sessionID,
    directory: host.project,
    requestMessageID: r2,
    prompt: "second turn after promotion",
    agentName: "code-engineer-junior",
    model: null,
  })
  await provider.release("gate-f-turn1")

  // Wait for the real auto-compaction to land in the transcript.
  let sawCompaction = false
  for (let i = 0; i < 150; i++) {
    const entries = await domain.context({ sessionID })
    if (entries.some((entry) => (entry as { type: string }).type === "compaction")) {
      sawCompaction = true
      break
    }
    await sleep(200)
  }
  const midEntries = await domain.context({ sessionID })
  const midRead = await adapter.readTurn({
    sessionID,
    directory: host.project,
    requestMessageID: r2,
    baselineEntryID: r1,
    reservedAt: t0,
  })
  push(
    "gate (f) real auto-compaction occurs mid-turn with the tiny context ceiling",
    sawCompaction && midEntries.some((entry) => (entry as { type: string }).type === "compaction"),
    `compaction=${sawCompaction} types=${midEntries.map((entry) => (entry as { type: string }).type).join(",")}`,
  )
  push(
    "gate (f) compaction before inbox promotion stays pending (no terminal idle)",
    midRead.ok && midRead.value.terminalIdle === undefined,
    midRead.ok
      ? `requestFound=${midRead.value.requestFound} terminalIdle=${JSON.stringify(midRead.value.terminalIdle)}`
      : `error ${midRead.error}`,
  )
  const compactedRequestAway = !midEntries.some((entry) => (entry as { id: string }).id === r1 || (entry as { id: string }).id === r2)
  push(
    "gate (f) the pre-compaction request entries vanish from ctx.session.context",
    compactedRequestAway,
    `r1Gone=${!midEntries.some((entry) => (entry as { id: string }).id === r1)} r2Gone=${!midEntries.some((entry) => (entry as { id: string }).id === r2)}`,
  )

  await provider.release("gate-f-turn2")
  await waitSessionIdle(host, sessionID, 60_000)
  const endRead = await adapter.readTurn({
    sessionID,
    directory: host.project,
    requestMessageID: r2,
    baselineEntryID: r1,
    reservedAt: t0,
  })
  const endText = endRead.ok ? endRead.value.assistantMessages.map((m) => m.text).join("") : ""
  push(
    "gate (f) the first wait after mid-turn compaction recovers completed via the baseline_entry_id anchor",
    endRead.ok &&
      endRead.value.requestFound === true &&
      endRead.value.terminalIdle?.outcome === "succeeded" &&
      endText.includes("turn2 final") &&
      !endText.includes("turn1 final"),
    endRead.ok
      ? `requestFound=${endRead.value.requestFound} terminal=${JSON.stringify(endRead.value.terminalIdle)} text=${endText.slice(0, 120)}`
      : `error ${endRead.error}`,
  )
}

async function proveGateG(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host } = ctx
  const journal = new JournalStore({ env: host.env })
  const journalRoot = resolveJournalStateDir(host.env)
  const projectDir = join(journalRoot, computeProjectId(host.project))
  mkdirSync(projectDir, { recursive: true })

  const record = (jobID: string): JournalRecord =>
    ({
      v: 1,
      kind: "job-spec",
      role: "common-explorer",
      agent_name: "common-explorer",
      model_chain: ["fixture/common-explorer"],
      prompt: "gate g journal",
      parent_id: "ses_gate_g_parent",
      directory: host.project,
      created_at: Date.now(),
    }) as unknown as JournalRecord

  // Persistence + torn-tail read + repair-on-append.
  const tornJob = "ses_gate_g_torn"
  const tornFile = join(projectDir, `${tornJob}.jsonl`)
  const first = await journal.append({ jobID: tornJob, directory: host.project, record: record(tornJob) })
  appendFileSync(tornFile, '{"v":1,"kind":"job-spec","role":"common-exp') // torn tail, no newline
  const readTorn = await journal.read({ jobID: tornJob, directory: host.project })
  push(
    "gate (g) non-mutating read ignores a torn tail",
    first.ok && readTorn.ok && readTorn.value.length === 1,
    `append=${first.ok} records=${readTorn.ok ? readTorn.value.length : `error ${readTorn.error}`}`,
  )
  const repaired = await journal.append({ jobID: tornJob, directory: host.project, record: record(tornJob) })
  const rawTorn = readFileSync(tornFile, "utf8")
  const readRepaired = await journal.read({ jobID: tornJob, directory: host.project })
  const completeLines = rawTorn.split("\n").filter((line) => line.length > 0)
  push(
    "gate (g) lock-held append repairs the torn tail and appends a complete line",
    repaired.ok && rawTorn.endsWith("\n") && readRepaired.ok && readRepaired.value.length === 2 && completeLines.length === 2,
    `records=${readRepaired.ok ? readRepaired.value.length : "err"} endsNewline=${rawTorn.endsWith("\n")} completeLines=${completeLines.length}`,
  )

  // session.deleted -> plugin event loop -> journal cleanup.
  const doomed = await newSession(host, "common-explorer")
  await journal.append({ jobID: doomed, directory: host.project, record: record(doomed) })
  const doomedFile = join(projectDir, `${doomed}.jsonl`)
  await host.api(`/session/${encodeURIComponent(doomed)}`, undefined, "DELETE")
  let cleaned = false
  for (let i = 0; i < 100; i++) {
    if (!existsSync(doomedFile)) {
      cleaned = true
      break
    }
    await sleep(150)
  }
  push(
    "gate (g) deleting the session triggers journal cleanup through the plugin event loop",
    cleaned,
    `session=${doomed} file=${doomedFile} exists=${existsSync(doomedFile)}`,
  )

  // Retention sweep deletes only on confirmed typed-404 + age.
  const live = await newSession(host, "common-explorer")
  const bogus = "ses_gate_g_absent_404"
  const liveFile = join(projectDir, `${live}.jsonl`)
  const bogusFile = join(projectDir, `${bogus}.jsonl`)
  writeFileSync(liveFile, `${JSON.stringify(record(live))}\n`)
  writeFileSync(bogusFile, `${JSON.stringify(record(bogus))}\n`)
  utimesSync(liveFile, new Date(0), new Date(0))
  utimesSync(bogusFile, new Date(0), new Date(0))
  const sessionPort = createSessionAdapter(createLiveSessionDomain(host))
  const sweep = await journal.sweepRetention({ hostSessionPort: sessionPort, now: Date.now(), maxAgeMs: 0 })
  push(
    "gate (g) retention sweep deletes only the confirmed typed-404 journal, never the live session",
    !existsSync(bogusFile) && existsSync(liveFile),
    `deleted=${JSON.stringify(sweep.deleted)} bogusExists=${existsSync(bogusFile)} liveExists=${existsSync(liveFile)}`,
  )
}

async function proveGateH(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const caller = await newSession(host, "janus")
  provider.arm("common-explorer", [{ kind: "text", text: "wm low" }, { kind: "text", text: "wm high" }])

  // Turn 1: usage below the watermark threshold.
  await host.prompt(caller, { id: "msg_h_low", text: 'USAGECMD:{"promptTokens":100000} low context turn' })
  await waitSessionIdle(host, caller, 30_000)
  const lowDispatch = await invokeScriptedTool(host, caller, "janus_dispatch", {
    role: "common-explorer",
    prompt: "low",
    return_handle: true,
  })
  const lowEnvelope = parseDispatchEnvelope(lowDispatch.output)

  // Turn 2: usage far above the threshold, on a NEW completed assistant turn.
  await host.prompt(caller, { id: "msg_h_high", text: 'USAGECMD:{"promptTokens":300000} high context turn' })
  await waitSessionIdle(host, caller, 30_000)
  const highDispatch = await invokeScriptedTool(host, caller, "janus_dispatch", {
    role: "common-explorer",
    prompt: "high",
    return_handle: true,
  })
  const highEnvelope = parseDispatchEnvelope(highDispatch.output)
  const lowWatermark = lowEnvelope?.["context_watermark"]
  const highWatermark = highEnvelope?.["context_watermark"]
  push(
    "gate (h) below-threshold caller context carries no watermark",
    lowDispatch.status === "completed" && lowWatermark === undefined,
    `status=${lowDispatch.status} context_watermark=${JSON.stringify(lowWatermark)}`,
  )
  push(
    "gate (h) the watermark reflects the LAST completed turn only (single-step, not cumulative)",
    typeof highWatermark === "number" && highWatermark >= 250_000 && highWatermark < 400_000,
    `context_watermark=${JSON.stringify(highWatermark)} (low turn 100000, high turn 300000; cumulative would exceed 400000)`,
  )
  push(
    "gate (h) the caller-token cache invalidates right after the new completed turn",
    typeof highWatermark === "number" && highWatermark !== lowWatermark,
    `low=${JSON.stringify(lowWatermark)} high=${JSON.stringify(highWatermark)} changed=${highWatermark !== lowWatermark}`,
  )
}

async function proveGateI(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const worktree = ctx.worktreeDir
  const caller = await newSession(host, "janus", worktree)
  provider.arm("common-explorer", [{ kind: "text", text: "worktree child" }])
  const dispatched = await invokeScriptedTool(host, caller, "janus_dispatch", {
    role: "common-explorer",
    prompt: "from worktree",
    return_handle: true,
  })
  const envelope = parseDispatchEnvelope(dispatched.output)
  const children = await host.children(caller)
  const child = children.find((candidate) => candidate.title?.startsWith("[consultation-dispatch:v1] "))
  push(
    "gate (i) a worktree-rooted tool call resolves directory from ctx.session.get({sessionID}).location.directory",
    dispatched.status === "completed" && child?.location.directory === worktree,
    `callerDir=${worktree} childDir=${child?.location.directory ?? "none"} envelope=${String(envelope?.["status"])}`,
  )
}

async function proveGateL(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host } = ctx
  const sessionDomain = createLiveSessionDomain(host)
  const sessionPort = createSessionAdapter(sessionDomain)
  const permissionDomain = createLivePermissionDomain(host)
  const permissionPort = createPermissionAdapter(permissionDomain)
  const journal = new JournalStore({ env: host.env })
  const clock = createSystemClock()

  // Part 1: the event-stream error path resubscribes.
  const registry = new PermissionAskRegistry()
  const eventDomain = createControllableEventDomain(host)
  const sink = createAskEventSink(registry, journal)
  const loop = startPermissionEventLoop({
    event: eventDomain.domain,
    permission: permissionDomain,
    sink,
    askRegistry: registry,
    retrySchedule: new RetrySchedule(),
    fallbackDirectory: host.project,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve()
        const timer = setTimeout(resolve, Math.min(ms, 50))
        signal.addEventListener("abort", () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      }),
  })
  try {
    const asker = await newSession(host, "simple")
    await host.prompt(asker, {
      text: `FIXTURE_COMMAND:${JSON.stringify({ tool: "write", args: { path: "gate-l-ask.txt", content: "x" } })}`,
    })
    let firstAsk = false
    for (let i = 0; i < 100; i++) {
      if (registry.getActive(host.project).length > 0) {
        firstAsk = true
        break
      }
      await sleep(100)
    }
    eventDomain.forceDisconnect()
    let resubscribed = false
    for (let i = 0; i < 100; i++) {
      if (eventDomain.connections() >= 2) {
        resubscribed = true
        break
      }
      await sleep(100)
    }
    push(
      "gate (l) the event stream resubscribes after a disconnect",
      firstAsk && resubscribed,
      `firstAsk=${firstAsk} connections=${eventDomain.connections()}`,
    )

    // Part 2: a fresh registry that received NO event still gets the ask via
    // the per-session probe pull (the carried M2.2 debt: first connect with
    // empty trackedSessions performs no host pull).
    const second = await newSession(host, "simple")
    await host.prompt(second, {
      text: `FIXTURE_COMMAND:${JSON.stringify({ tool: "write", args: { path: "gate-l-second.txt", content: "x" } })}`,
    })
    for (let i = 0; i < 100; i++) {
      const asks = (await host.permissions(second)) as unknown[]
      if (asks.length > 0) break
      await sleep(100)
    }
    const fresh = new PermissionAskRegistry()
    const probe = createPendingAsksProbe(sessionPort, permissionPort, journal, fresh, clock)
    const result = await probe({
      jobID: second,
      childSessionID: second,
      parentID: undefined,
      role: "simple",
    })
    push(
      "gate (l) ctx.permission.list per-session pull backfills an ask the event stream never delivered",
      result.asks.some((ask) => ask.sessionID === second),
      `pulled=${result.asks.length} session=${second} asks=${JSON.stringify(result.asks.map((ask) => ({ sessionID: ask.sessionID, permission: ask.permission })))}`,
    )
    for (const sessionID of [asker, second]) {
      const asks = (await host.permissions(sessionID)) as Array<{ id: string }>
      for (const ask of asks) {
        try {
          await host.replyPermission(sessionID, ask.id, "reject")
        } catch {
          // best-effort unblock
        }
      }
    }
  } finally {
    loop.stop()
    await loop.done
  }
}

async function proveGateM(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const before = provider.requests().length

  // Adaptation block keyed by the serving model, not the agent.
  const janus = await newSession(host, "janus")
  await host.prompt(janus, { text: "adaptation probe" })
  await waitSessionIdle(host, janus, 30_000)
  const leaf = await newSession(host, "common-explorer")
  await host.prompt(leaf, { text: "leaf adaptation probe" })
  await waitSessionIdle(host, leaf, 30_000)

  const requests = provider.requests().slice(before)
  const janusRequests = requests.filter((request) => request.model === "janus")
  const leafRequests = requests.filter((request) => request.model === "common-explorer")
  const janusInjected = janusRequests.some((request) => request.systemText.includes("sentinel-adaptation-janus"))
  const leafInjected = leafRequests.some((request) => request.systemText.includes("sentinel-adaptation-janus"))
  push(
    "gate (m) the serving model's model_prompt block is injected into the system prompt for fixture/janus only",
    janusInjected && !leafInjected,
    `janusRequests=${janusRequests.length} janusInjected=${janusInjected} leafRequests=${leafRequests.length} leafInjected=${leafInjected}`,
  )

  // Leaf event.tools pruning: the same tool call is absent in a leaf and
  // retained in a non-leaf session.
  const leafDenied = await invokeScriptedTool(host, leaf, "janus_dispatch", {
    role: "common-explorer",
    prompt: "leaf prune",
  })
  provider.arm("common-explorer", [{ kind: "text", text: "non-leaf child" }])
  const nonLeaf = await invokeScriptedTool(host, janus, "janus_dispatch", {
    role: "common-explorer",
    prompt: "non-leaf retains",
    return_handle: true,
  })
  push(
    "gate (m) leaf event.tools pruning removes denied tools while a non-leaf session retains them",
    leafDenied.error?.includes('No tool named "janus_dispatch" is currently available') === true &&
      nonLeaf.status === "completed",
    `leaf=${leafDenied.error ?? "no error"} nonLeaf=${nonLeaf.status}`,
  )
}

/**
 * (n) Per-create-model binding: a tier "fast" code-engineer dispatch resolves
 * its chain head from `tier_models.fast` and creates the child session bound
 * to that model. V2 binds agent and model at session creation and the prompt
 * body carries no model field, so the only way the bound model can serve the
 * turn is the host honoring the create-time binding. The gate asserts the
 * fixture provider received a request for the bound id (with the armed reply
 * surfacing in the envelope) and the agent-registered id served nothing in
 * the same window.
 */
async function proveGateN(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const { host, provider } = ctx
  const caller = await newSession(host, "janus")
  const before = new Map(provider.counts)
  provider.arm("code-engineer-fast", [{ kind: "text", text: "TIER-BOUND-ANSWER" }])
  const dispatched = await invokeScriptedTool(host, caller, "janus_dispatch", {
    role: "code-engineer-junior",
    tier: "fast",
    prompt: "gate n per-create-model binding probe",
    return_handle: true,
  })
  const envelope = dispatched.output.length > 0 ? parseDispatchEnvelope(dispatched.output) : undefined
  const servedModels: string[] = []
  for (const [model, count] of provider.counts) {
    if ((before.get(model) ?? 0) !== count) servedModels.push(model)
  }
  const answer = typeof envelope?.["text"] === "string" ? (envelope["text"] as string) : ""
  const childSessionID = typeof envelope?.["session_id"] === "string" ? envelope["session_id"] : undefined
  let sessionModel: string | undefined
  if (childSessionID !== undefined) {
    try {
      sessionModel = (await host.session(childSessionID)).model?.id
    } catch {
      // Supplementary evidence only; the provider counts are the gate.
    }
  }
  push(
    "gate (n) a tier fast code-engineer dispatch is served by the create-bound tier model, not the registered one",
    dispatched.status === "completed" &&
      envelope?.["status"] === "completed" &&
      answer.includes("TIER-BOUND-ANSWER") &&
      servedModels.includes("code-engineer-fast") &&
      !servedModels.includes("code-engineer-junior"),
    `status=${dispatched.status} envelope=${String(envelope?.["status"])} servedModels=${JSON.stringify(servedModels)} sessionModel=${sessionModel ?? "unreported"} bound=fixture/code-engineer-fast registered=fixture/code-engineer-junior job=${String(envelope?.["job_id"])} child=${childSessionID ?? "none"}`,
  )
}

interface AgentProbe {
  readonly models: string[]
  readonly outcome: "completed" | "denied" | "error" | "timeout"
  readonly error?: string
}

/**
 * Drive one scripted `janus_dispatch` attempt from a session whose agent is
 * created from the host config (no explicit model), and report which serving
 * model(s) handled the turn plus whether the dispatch tool was available.
 */
async function probeAgentDispatch(ctx: MainContext, agent: string): Promise<AgentProbe> {
  const { host, provider } = ctx
  const before = new Map(provider.counts)
  const sessionID = await newConfiguredSession(host, agent)
  const requestID = `msg_j_${crypto.randomUUID().replaceAll("-", "")}`
  await host.prompt(sessionID, {
    id: requestID,
    text: `FIXTURE_COMMAND:${JSON.stringify({ tool: "janus_dispatch", args: { role: "common-explorer", prompt: "gate j probe" } })}`,
  })
  let outcome: AgentProbe["outcome"] = "timeout"
  let error: string | undefined
  for (let i = 0; i < 120; i++) {
    const messages = await host.context(sessionID)
    const result = findTurnToolResult(messages, requestID, "janus_dispatch")
    if (result.status === "completed") {
      outcome = "completed"
      break
    }
    if (result.status === "error") {
      const message = toolErrorOf(assistantWithTool(messages)?.content) ?? JSON.stringify(result.detail)
      error = message
      outcome = message.includes('No tool named "janus_dispatch" is currently available') ? "denied" : "error"
      break
    }
    await sleep(150)
  }
  const models: string[] = []
  for (const [model, count] of provider.counts) {
    if ((before.get(model) ?? 0) !== count) models.push(model)
  }
  return { models, outcome, ...(error !== undefined ? { error } : {}) }
}

/** (c) Absent any config block, the plugin-registered lane definition is effective. */
async function proveGateJLaneDefault(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const probe = await probeAgentDispatch(ctx, "code-engineer-junior")
  push(
    "gate (j-c) absent a config block, the plugin-registered code-engineer-junior seat is effective (default model + guarded tools)",
    probe.outcome === "denied" && probe.models.includes("code-engineer-junior") && !probe.models.includes("simple"),
    `outcome=${probe.outcome} models=${JSON.stringify(probe.models)} error=${probe.error ?? "none"}`,
  )
  const senior = await probeAgentDispatch(ctx, "code-engineer-senior")
  push(
    "gate (j-c) absent a config block, the plugin-registered code-engineer-senior seat is effective (default model + guarded tools)",
    senior.outcome === "denied" && senior.models.includes("code-engineer-senior") && !senior.models.includes("simple"),
    `senior outcome=${senior.outcome} models=${JSON.stringify(senior.models)} error=${senior.error ?? "none"}`,
  )
}

/** (a)+(d) After reload with an ordinary override and the retired agents.code-engineer key. */
async function proveGateJReload1(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const consultant = await probeAgentDispatch(ctx, "consultant")
  push(
    "gate (j-a) a config-level user agents.<name> override survives the reload (consultant keeps the user model)",
    consultant.models.includes("simple"),
    `consultant outcome=${consultant.outcome} models=${JSON.stringify(consultant.models)}`,
  )
  const lane = await probeAgentDispatch(ctx, "code-engineer-junior")
  push(
    "gate (j-d) the retired config agents.code-engineer key leaves code-engineer-junior unaffected (plugin default model + guarded tools)",
    lane.outcome === "denied" && lane.models.includes("code-engineer-junior") && !lane.models.includes("simple"),
    `code-engineer-junior outcome=${lane.outcome} models=${JSON.stringify(lane.models)} error=${lane.error ?? "none"}`,
  )
  const seniorLane = await probeAgentDispatch(ctx, "code-engineer-senior")
  push(
    "gate (j-d) the retired config agents.code-engineer key leaves code-engineer-senior unaffected (plugin default model + guarded tools)",
    seniorLane.outcome === "denied" && seniorLane.models.includes("code-engineer-senior") && !seniorLane.models.includes("simple"),
    `code-engineer-senior outcome=${seniorLane.outcome} models=${JSON.stringify(seniorLane.models)} error=${seniorLane.error ?? "none"}`,
  )
  const retired = await probeAgentDispatch(ctx, "code-engineer")
  push(
    "gate (j-d) the retired config agents.code-engineer key stays an inert user agent that serves its own configured model",
    retired.outcome === "completed" &&
      retired.models.includes("simple") &&
      !retired.models.includes("code-engineer-junior") &&
      !retired.models.includes("code-engineer-senior"),
    `agent "code-engineer" outcome=${retired.outcome} models=${JSON.stringify(retired.models)}`,
  )
}

/** (b) After reload with an explicit agents.code-engineer-junior override. */
async function proveGateJPrecedence(
  ctx: MainContext,
  push: (name: string, pass: boolean, detail: string) => void,
): Promise<void> {
  const lane = await probeAgentDispatch(ctx, "code-engineer-junior")
  push(
    "gate (j-b) V2 precedence incl. the coding lane: a config agents.code-engineer-junior block wins over the plugin registration",
    lane.outcome === "completed" && lane.models.includes("simple") && !lane.models.includes("code-engineer-junior"),
    `code-engineer-junior outcome=${lane.outcome} models=${JSON.stringify(lane.models)} error=${lane.error ?? "none"}`,
  )
  const senior = await probeAgentDispatch(ctx, "code-engineer-senior")
  push(
    "gate (j-b) V2 precedence incl. the coding lane: a config agents.code-engineer-senior block wins over the plugin registration",
    senior.outcome === "completed" && senior.models.includes("simple") && !senior.models.includes("code-engineer-senior"),
    `code-engineer-senior outcome=${senior.outcome} models=${JSON.stringify(senior.models)} error=${senior.error ?? "none"}`,
  )
  // The retired `agents.code-engineer` key survives only as an inert user
  // agent — it never serves a registered seat's model.
  const retired = await probeAgentDispatch(ctx, "code-engineer")
  push(
    "gate (j-d) the retired agents.code-engineer key is an inert user agent, never a registered seat",
    retired.models.includes("simple") &&
      !retired.models.includes("code-engineer-junior") &&
      !retired.models.includes("code-engineer-senior"),
    `retired outcome=${retired.outcome} models=${JSON.stringify(retired.models)}`,
  )
}

function snapshotInstalled(host: RuntimeHost): Record<string, string> {
  const configDir = join(host.env.XDG_CONFIG_HOME ?? "", "opencode")
  const snapshot: Record<string, string> = {}
  for (const sub of ["skills", "commands"]) {
    const dir = join(configDir, sub)
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names.sort()) {
      const path = join(dir, name)
      const stat = statSync(path)
      if (stat.isFile()) {
        snapshot[`${sub}/${name}`] = hashFile(path)
        continue
      }
      const skillFile = join(path, "SKILL.md")
      if (existsSync(skillFile)) snapshot[`${sub}/${name}/SKILL.md`] = hashFile(skillFile)
    }
  }
  return snapshot
}

function proveGateK(
  before: Record<string, string>,
  after: Record<string, string>,
  push: (name: string, pass: boolean, detail: string) => void,
): void {
  const beforeKeys = Object.keys(before).sort()
  const afterKeys = Object.keys(after).sort()
  const sameSet = JSON.stringify(beforeKeys) === JSON.stringify(afterKeys)
  const sameBytes = sameSet && beforeKeys.every((key) => before[key] === after[key])
  const skills = afterKeys.filter((key) => key.startsWith("skills/"))
  const commands = afterKeys.filter((key) => key.startsWith("commands/"))
  push(
    "gate (k) the one-time skill/command install is idempotent across the reload (byte-identical, no duplicates)",
    sameBytes && skills.length === 3 && commands.length === 3,
    `sameSet=${sameSet} sameBytes=${sameBytes} skills=${skills.length} commands=${commands.length} keys=${afterKeys.join(",")}`,
  )
}

const exitCode = await runIntegration()
process.exit(exitCode)
