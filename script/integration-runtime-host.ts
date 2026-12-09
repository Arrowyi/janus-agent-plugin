import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

import { buildCleanRoomEnv } from "./integration-env.ts"
import {
  pickFreePort,
  resolvePluginEntry,
  resolveV2Host,
  waitForHealth,
} from "./integration-helpers.ts"
import {
  resolveBunExecutable,
  resolveMemoryMcpServerEntry,
} from "../packages/opencode-adapter/src/mcp-transform.ts"
import {
  MessageSchema,
  SessionInfoSchema,
  SessionSchema,
  type HostMessage,
  type HostSession,
  type HostSessionInfo,
} from "./integration-dispatch-primitives.ts"

const ROLE_MODELS = [
  "janus",
  "simple",
  "consultant",
  "architect",
  "tech-lead",
  "code-engineer-junior",
  "code-engineer-senior",
  "code-reviewer-junior",
  "code-reviewer-senior",
  "solution-reviewer",
  "author",
  "author-writer-junior",
  "author-writer-senior",
  "author-reviewer-junior",
  "author-reviewer-senior",
  "common-explorer",
  "consultant-analyst",
  "consultant-critic",
  "consultant-auditor",
  "code-engineer-fast",
  "code-engineer-compact",
  "delegate",
] as const

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fixtureModels(contextByModel: Record<string, number> = {}, defaultContext = 1_000_000): Record<string, unknown> {
  return Object.fromEntries(
    ROLE_MODELS.map((name) => [
      name,
      {
        name,
        capabilities: { tools: true },
        cost: { input: 0, output: 0 },
        limit: { context: contextByModel[name] ?? defaultContext, output: 4096 },
      },
    ]),
  )
}

function fixturePluginConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consultant_model: "fixture/consultant",
    architect_model: "fixture/architect",
    tech_lead_model: "fixture/tech-lead",
    author_model: "fixture/author",
    code_engineer_junior_model: "fixture/code-engineer-junior",
    code_engineer_senior_model: "fixture/code-engineer-senior",
    code_reviewer_junior_model: "fixture/code-reviewer-junior",
    code_reviewer_senior_model: "fixture/code-reviewer-senior",
    solution_reviewer_model: "fixture/solution-reviewer",
    simple_model: "fixture/simple",
    common_explorer_model: "fixture/common-explorer",
    consultant_analyst_model: "fixture/consultant-analyst",
    consultant_critic_model: "fixture/consultant-critic",
    consultant_auditor_model: "fixture/consultant-auditor",
    author_writer_junior_model: "fixture/author-writer-junior",
    author_writer_senior_model: "fixture/author-writer-senior",
    author_reviewer_junior_model: "fixture/author-reviewer-junior",
    author_reviewer_senior_model: "fixture/author-reviewer-senior",
    writer_delegate_model: "fixture/delegate",
    // Tier-routing fixture: a `tier: "fast"` `code-engineer-junior` dispatch
    // binds `code-engineer-fast`, distinct from the agent-registered
    // `code-engineer-junior`, so the per-create-model gate can observe which
    // id the host actually serves.
    tier_models: { fast: { "code-engineer-junior": "fixture/code-engineer-fast" } },
    install_skill: false,
    install_commands: false,
    memory_enabled: false,
    ...overrides,
  }
}

export interface RuntimeHostOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly healthTimeoutMs?: number
  readonly idleTimeoutMs?: number
  /** Context ceiling for every fixture model (default 1,000,000). */
  readonly modelContext?: number
  /** Per-model context ceiling overrides, keyed by the model id (e.g. "common-explorer"). */
  readonly modelContextById?: Record<string, number>
  /** Enable the host's auto-compaction (default off). */
  readonly compactionAuto?: boolean
  /** Extra config-level `agents.<name>` blocks merged into the host config. */
  readonly extraAgents?: Record<string, unknown>
  /** Extra janus plugin config entries (e.g. install_skill, model_prompts). */
  readonly pluginConfigOverrides?: Record<string, unknown>
  /**
   * Register a second real janus-memory MCP server named `janus_memory` (the
   * underscore alias) so both host-facing memory tool-name forms
   * (`janus-memory_*` and `janus_memory_*`) exist for the assumption-7 probes.
   */
  readonly memoryAliasServer?: boolean
}

/**
 * Boot an isolated OpenCode V2 host against the deterministic fixture provider
 * and the installed plugin directory (V2 `plugins: [<installDir>]`).
 *
 * The resolved host binary is asserted to be V2 before anything starts; a
 * missing or V1 host throws and never runs. The sandbox lives under
 * `${TMPDIR:-/tmp}/opencode/**` so the developer's real state is untouched.
 */
export async function createRuntimeHost(providerURL: string, options: RuntimeHostOptions = {}) {
  const parentEnv = options.env ?? process.env
  const healthTimeoutMs = options.healthTimeoutMs ?? 30000
  const idleTimeoutMs = options.idleTimeoutMs ?? 120000

  // Build the clean-room environment FIRST: host resolution (including any
  // fresh npm acquisition) must never run before the isolation exists.
  mkdirSync(join(tmpdir(), "opencode"), { recursive: true })
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "opencode", "janus-runtime-")))
  const home = join(sandbox, "home")
  const configHome = join(sandbox, "config")
  const dataHome = join(sandbox, "data")
  const stateHome = join(sandbox, "state")
  const cacheHome = join(sandbox, "cache")
  const project = join(sandbox, "proj")
  for (const dir of [
    home,
    join(configHome, "opencode"),
    join(configHome, "janus-agent"),
    dataHome,
    stateHome,
    cacheHome,
    project,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(project, "fixture.txt"), "deterministic read fixture")

  const env = buildCleanRoomEnv(parentEnv, {
    home,
    xdgConfigHome: configHome,
    xdgDataHome: dataHome,
    xdgStateHome: stateHome,
    xdgCacheHome: cacheHome,
  })

  let host: Awaited<ReturnType<typeof resolveV2Host>>
  let plugin: ReturnType<typeof resolvePluginEntry>
  try {
    // `installV2HostToTempPrefix` builds its own hermetic npm env, so a fresh
    // install cannot read `~/.npmrc` or write into the developer's home.
    host = await resolveV2Host(parentEnv)
    plugin = resolvePluginEntry(parentEnv)
  } catch (error) {
    rmSync(sandbox, { recursive: true, force: true })
    throw error
  }

  const opencodeConfigPath = join(configHome, "opencode", "opencode.json")
  const pluginConfigPath = join(configHome, "janus-agent", "opencode.jsonc")
  const opencodeConfig: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    model: "fixture/consultant",
    share: "disabled",
    snapshots: false,
    update: "disable",
    plugins: [plugin.installDir],
    providers: {
      fixture: {
        package: "@ai-sdk/openai-compatible",
        name: "Deterministic local fixture",
        settings: {
          baseURL: `${providerURL}/v1`,
          apiKey: "fixture-only",
          timeout: false,
          headerTimeout: false,
          chunkTimeout: false,
        },
        models: fixtureModels(options.modelContextById ?? {}, options.modelContext ?? 1_000_000),
      },
    },
    agents: {
      "fixture-delegate": {
        model: "fixture/delegate",
        mode: "subagent",
        description: "Deterministic fixture delegate",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
      ...(options.extraAgents ?? {}),
    },
    compaction: { auto: options.compactionAuto ?? false },
    ...(options.memoryAliasServer === true
      ? {
          mcp: {
            servers: {
              janus_memory: {
                type: "local",
                command: [resolveBunExecutable(), resolveMemoryMcpServerEntry()],
                environment: {
                  JANUS_NAMESPACE: "integration-memory-alias",
                  JANUS_DATA_DIR: join(sandbox, "memory-alias", "data"),
                  JANUS_STATE_DIR: join(sandbox, "memory-alias", "state"),
                  JANUS_CACHE_DIR: join(sandbox, "memory-alias", "cache"),
                },
                disabled: false,
              },
            },
          },
        }
      : {}),
  }
  if (options.memoryAliasServer === true) {
    for (const sub of ["data", "state", "cache"]) {
      mkdirSync(join(sandbox, "memory-alias", sub), { recursive: true })
    }
  }
  let pluginConfig: Record<string, unknown> = fixturePluginConfig(options.pluginConfigOverrides ?? {})
  writeFileSync(opencodeConfigPath, `${JSON.stringify(opencodeConfig, null, 2)}\n`)
  writeFileSync(pluginConfigPath, `${JSON.stringify(pluginConfig, null, 2)}\n`)

  const password = `janus-v2-${crypto.randomUUID().slice(0, 12)}`
  const auth = `Basic ${btoa(`opencode:${password}`)}`
  const port = pickFreePort()
  const url = `http://127.0.0.1:${port}`
  const logPath = join(sandbox, "host.log")
  writeFileSync(logPath, "")

  env.OPENCODE_SERVER_PASSWORD = password

  const calls: { readonly path: string; readonly method: string }[] = []
  const eventControllers = new Set<AbortController>()
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let startupLog = ""

  function appendLog(chunk: string): void {
    startupLog += chunk
    appendFileSync(logPath, chunk)
  }

  async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        appendLog(decoder.decode(value, { stream: true }))
      }
    } catch {
      // stream closed during teardown
    } finally {
      reader.releaseLock()
    }
  }

  async function api(
    path: string,
    body?: unknown,
    method?: "GET" | "POST" | "DELETE" | "PATCH",
  ): Promise<unknown> {
    const verb = method ?? (body === undefined ? "GET" : "POST")
    const apiPath = path === "/api" || path.startsWith("/api/") ? path : `/api${path}`
    calls.push({ path: apiPath, method: verb })
    const response = await fetch(`${url}${apiPath}`, {
      method: verb,
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
        "x-opencode-directory": project,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(420000),
    })
    const text = await response.text()
    if (!response.ok) {
      const error = new Error(`host HTTP ${response.status}: ${text}`) as Error & {
        status?: number
        body?: string
      }
      error.status = response.status
      error.body = text
      throw error
    }
    return text.length === 0 ? null : JSON.parse(text)
  }

  function unwrap(value: unknown): unknown {
    if (typeof value === "object" && value !== null && "data" in value) {
      return (value as { data: unknown }).data
    }
    return value
  }

  async function apiData(path: string, body?: unknown): Promise<unknown> {
    return unwrap(await api(path, body))
  }

  async function createSession(input: Record<string, unknown>): Promise<HostSession> {
    return SessionSchema.parse(
      await apiData("/session", { location: { directory: project }, ...input }),
    )
  }

  async function session(sessionID: string): Promise<HostSessionInfo> {
    return SessionInfoSchema.parse(await apiData(`/session/${encodeURIComponent(sessionID)}`))
  }

  async function waitIdle(sessionID: string, timeoutMs = idleTimeoutMs): Promise<HostSessionInfo> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const info = await session(sessionID)
      if (info.time?.idle !== undefined) return info
      await sleep(150)
    }
    throw new Error(`session ${sessionID} did not become idle within ${timeoutMs}ms`)
  }

  async function start(): Promise<void> {
    proc = Bun.spawn(
      [host.binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)],
      {
        cwd: project,
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    if (proc.stdout instanceof ReadableStream) void drain(proc.stdout)
    if (proc.stderr instanceof ReadableStream) void drain(proc.stderr)
    if (!(await waitForHealth(`${url}/api/config`, auth, healthTimeoutMs))) {
      throw new Error(`V2 host did not become healthy within ${healthTimeoutMs}ms; log:\n${startupLog}`)
    }
    await apiData("/config")
  }

  async function stop(): Promise<void> {
    const current = proc
    if (current === undefined) return
    proc = undefined
    for (const controller of eventControllers) controller.abort()
    eventControllers.clear()
    try {
      current.kill("SIGTERM")
    } catch {
      // already exited
    }
    await Promise.race([current.exited.catch(() => undefined), sleep(3000)])
    try {
      current.kill("SIGKILL")
    } catch {
      // already exited
    }
    await current.exited.catch(() => undefined)
  }

  async function events(types?: readonly string[]): Promise<AsyncGenerator<unknown>> {
    const controller = new AbortController()
    eventControllers.add(controller)
    const query =
      types !== undefined && types.length > 0
        ? `?types=${encodeURIComponent(types.join(","))}`
        : ""
    const response = await fetch(`${url}/api/event${query}`, {
      headers: { Authorization: auth, Accept: "text/event-stream" },
      signal: controller.signal,
    })
    if (!response.ok || response.body === null) {
      eventControllers.delete(controller)
      throw new Error(`event stream HTTP ${response.status}`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    return (async function* () {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf("\n\n")
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const payload = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice("data:".length).trim())
              .join("\n")
            if (payload.length > 0) {
              try {
                yield JSON.parse(payload)
              } catch {
                // ignore non-JSON keepalives
              }
            }
            boundary = buffer.indexOf("\n\n")
          }
        }
      } finally {
        eventControllers.delete(controller)
        controller.abort()
      }
    })()
  }

  function writeConfigs(): void {
    writeFileSync(opencodeConfigPath, `${JSON.stringify(opencodeConfig, null, 2)}\n`)
    writeFileSync(pluginConfigPath, `${JSON.stringify(pluginConfig, null, 2)}\n`)
  }

  return {
    hostBinary: host.binary,
    hostVersion: host.version,
    hostTier: host.tier,
    sandbox,
    project,
    installDir: plugin.installDir,
    entry: plugin.entry,
    url,
    auth,
    env,
    calls,
    config: opencodeConfig,
    get pluginConfig(): Record<string, unknown> {
      return pluginConfig
    },
    opencodeConfigPath,
    pluginConfigPath,
    start,
    stop,
    events,
    api,
    apiData,
    readStartupLog: () => startupLog,
    createSession,
    async createParent(title = "deterministic lifecycle parent"): Promise<string> {
      return (await createSession({ title })).id
    },
    session,
    waitIdle,
    prompt(sessionID: string, input: { readonly text: string; readonly id?: string }) {
      return api(`/session/${encodeURIComponent(sessionID)}/prompt`, {
        sessionID,
        ...input,
      })
    },
    synthetic(
      sessionID: string,
      input: {
        readonly text: string
        readonly id?: string
        readonly description?: string
        readonly metadata?: Record<string, unknown>
      },
    ) {
      return api(`/session/${encodeURIComponent(sessionID)}/synthetic`, {
        sessionID,
        ...input,
      })
    },
    async messages(sessionID: string): Promise<HostMessage[]> {
      return z
        .array(MessageSchema)
        .parse(await apiData(`/session/${encodeURIComponent(sessionID)}/message`))
    },
    async context(sessionID: string): Promise<HostMessage[]> {
      return z
        .array(MessageSchema)
        .parse(await apiData(`/session/${encodeURIComponent(sessionID)}/context`))
    },
    async children(sessionID: string): Promise<HostSession[]> {
      return z
        .array(SessionSchema)
        .parse(await apiData(`/session?parentID=${encodeURIComponent(sessionID)}`))
    },
    permissions(sessionID: string) {
      return apiData(`/session/${encodeURIComponent(sessionID)}/permission`)
    },
    replyPermission(sessionID: string, requestID: string, decision: "once" | "always" | "reject") {
      return api(
        `/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
        { decision },
      )
    },
    interrupt(sessionID: string) {
      return api(`/session/${encodeURIComponent(sessionID)}/interrupt`, {})
    },
    /** Merge a patch into the config-level `agents` map for the next reload. */
    setAgents(patch: Record<string, unknown>): void {
      const agents = (opencodeConfig["agents"] ?? {}) as Record<string, unknown>
      opencodeConfig["agents"] = { ...agents, ...patch }
      writeConfigs()
    },
    /** Merge a patch into the janus plugin config for the next reload. */
    setPluginConfig(patch: Record<string, unknown>): void {
      pluginConfig = { ...pluginConfig, ...patch }
      writeConfigs()
    },
    /**
     * Reload-equivalent: restart `serve` against the same cleanroom state so
     * setup re-runs and transforms re-apply. Optional delegate/plugin-config
     * overrides are merged before the restart.
     */
    async restart(
      delegate = false,
      delegateModel?: string,
      pluginConfigPatch?: Record<string, unknown>,
    ): Promise<void> {
      await stop()
      const extra: Record<string, unknown> = { ...(pluginConfigPatch ?? {}) }
      if (delegate) extra["writer_delegate_agent"] = "fixture-delegate"
      if (delegateModel !== undefined) extra["writer_delegate_model"] = delegateModel
      pluginConfig = { ...pluginConfig, ...extra }
      writeConfigs()
      await start()
    },
    async cleanup(): Promise<void> {
      await stop()
      rmSync(sandbox, { recursive: true, force: true })
    },
  }
}

export type RuntimeHost = Awaited<ReturnType<typeof createRuntimeHost>>
