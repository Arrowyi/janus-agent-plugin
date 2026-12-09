#!/usr/bin/env bun
/**
 * `bin/janus-config --client <id> <action> ...`: the terminal front end of the
 * host-neutral config surface (`runConfigAction` + the 3-tier model picker).
 *
 * Client wiring:
 *
 * - `grok-build`: the strict Grok schema, the shipped Grok defaults, the
 *   Grok identity resolver (the user's `model_aliases` layered on the strict
 *   native family map), a native-model validator, and the config groups/fields
 *   that mean nothing on Grok hidden. A successful `--apply` AUTO-RUNS the
 *   export sync (the `janus-grok sync` semantics: re-export the `janus-*`
 *   agent pins with the export-time cross-family check) so a config change
 *   never leaves stale exported pins (design C3/F3).
 * - `opencode`: the agent-runtime default surface and default identity
 *   resolver only. This package depends on `agent-runtime` and `zod` alone, so
 *   it never imports the OpenCode adapter's resolver (`config-cli.test.ts`
 *   pins both the option shape and the source).
 *
 * The CLI never accepts a secret and never writes without `--apply`; the
 * preview/confirm discipline is owned by `runConfigAction`.
 */
import { readFile } from "node:fs/promises"

import {
  CONFIG_ACTIONS,
  CONFIG_FIELDS,
  CONFIG_GROUPS,
  readConfigState,
  resolveClientConfigPath,
  runConfigAction,
  type ConfigAction,
  type ConfigGroupId,
  type ReadConfigStateOptions,
} from "@janus-agent/agent-runtime"

import { GROK_BUILD_CLIENT_ID, GrokBuildConfigSchema } from "./config.ts"
import {
  GrokExportError,
  exportGrok,
  renderExportResult,
  resolveGrokExportContext,
  type GrokExportContext,
  type GrokExportResult,
} from "./exporter.ts"
import {
  GROK_BUILD_MODEL_DEFAULTS,
  GROK_BUILD_MODEL_IDENTITY_RESOLVER,
  createGrokBuildModelIdentityResolver,
  probeGrokModels,
  type GrokModelsProbe,
} from "./model-catalog.ts"

/** The client id of the OpenCode host (a CLI argument value, not an import). */
const OPENCODE_CLIENT_ID = "opencode"

/** The action-runner argument shape (the runtime exports the runner, not its arg type). */
type ConfigActionArgs = Parameters<typeof runConfigAction>[0]
type PickMode = NonNullable<ConfigActionArgs["mode"]>

const WRITE_ACTIONS: ReadonlySet<ConfigAction> = new Set<ConfigAction>(["set", "unset", "reset"])

export interface ConfigCliDeps {
  readonly env: NodeJS.ProcessEnv
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  /** Roots for the Grok auto-sync; resolved lazily from the real process when absent. */
  readonly context?: GrokExportContext
  /** The workspace used when the Grok context is resolved lazily. */
  readonly cwd?: string
  /** The bundle URL the lazily resolved install root derives from. */
  readonly moduleUrl?: string
  /** Seam over the host-neutral action runner (tests capture its options). */
  readonly runAction?: typeof runConfigAction
  /** Seam over the read-only `grok models` probe feeding the Grok picker. */
  readonly probeModels?: () => GrokModelsProbe
}

const USAGE = `用法: janus-config --client <opencode|grok-build> <动作> [key] [value] [选项]
动作: ${CONFIG_ACTIONS.join(" | ")}
  catalog [分组]            列出分组 / 分组内字段
  describe <key>            字段说明、当前值、提示块匹配
  get [key]                 查看当前值
  pick <role>_model         渐进式模型选择（--mode recommend|providers|search  --query <文本>  --page <n>  --models <id,id,...>）
  set <key> <value>         预览改动；加 --apply 才写入
  unset <key> | reset       同上
选项: --apply  仅在用户确认预览后使用。grok-build 写入成功后会自动执行与 \`janus-grok sync\` 相同的导出同步。`

interface ParsedConfigArgs {
  readonly client?: string
  readonly action?: string
  readonly key?: string
  readonly value?: string
  readonly apply: boolean
  readonly mode?: string
  readonly query?: string
  readonly page?: string
  readonly models?: string
  readonly help: boolean
  readonly unknownFlag?: string
}

const VALUE_FLAGS = new Set(["--client", "--mode", "--query", "--page", "--models"])

function parseConfigArgs(argv: readonly string[]): ParsedConfigArgs {
  const positional: string[] = []
  const values = new Map<string, string>()
  let apply = false
  let help = false
  let unknownFlag: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg === "--apply") apply = true
    else if (arg === "--help" || arg === "-h") help = true
    else if (VALUE_FLAGS.has(arg)) {
      values.set(arg, argv[index + 1] ?? "")
      index += 1
    } else if (arg.startsWith("--")) unknownFlag = unknownFlag ?? arg
    else positional.push(arg)
  }
  const [action, key, ...rest] = positional
  return {
    ...(values.has("--client") ? { client: values.get("--client") } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(rest.length > 0 ? { value: rest.join(" ") } : {}),
    apply,
    ...(values.has("--mode") ? { mode: values.get("--mode") } : {}),
    ...(values.has("--query") ? { query: values.get("--query") } : {}),
    ...(values.has("--page") ? { page: values.get("--page") } : {}),
    ...(values.has("--models") ? { models: values.get("--models") } : {}),
    help,
    ...(unknownFlag !== undefined ? { unknownFlag } : {}),
  }
}

function isConfigAction(value: string): value is ConfigAction {
  return (CONFIG_ACTIONS as readonly string[]).includes(value)
}

function isPickMode(value: string): value is PickMode {
  return value === "recommend" || value === "providers" || value === "search"
}

/* ------------------------------------------------------------------------- *
 * per-client options
 * ------------------------------------------------------------------------- */

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return undefined
    out[key] = entry
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The catalog surface that has no meaning on Grok: every field whose top-level
 * key is absent from the strict Grok schema (the `*_enabled` / `*_agent`
 * switches, `mode_models`, `tier_models`, `writer_delegate_*`,
 * `install_commands`, ...) and every group left with no visible field.
 */
export function grokHiddenCatalog(): {
  readonly hiddenFields: readonly string[]
  readonly hiddenGroups: readonly ConfigGroupId[]
} {
  const supported = new Set(Object.keys(GrokBuildConfigSchema.shape))
  const hiddenFields = CONFIG_FIELDS.filter((field) => !supported.has(field.key.split(".")[0] ?? "")).map(
    (field) => field.key,
  )
  const hidden = new Set(hiddenFields)
  const hiddenGroups = CONFIG_GROUPS.filter((group) =>
    CONFIG_FIELDS.filter((field) => field.group === group.id).every((field) => hidden.has(field.key)),
  ).map((group) => group.id)
  return { hiddenFields, hiddenGroups }
}

/** The host-neutral options for the Grok client (reads `model_aliases` from the user's file). */
export async function buildGrokConfigOptions(env: NodeJS.ProcessEnv): Promise<ReadConfigStateOptions> {
  let resolver = GROK_BUILD_MODEL_IDENTITY_RESOLVER
  try {
    const state = await readConfigState(env, { clientId: GROK_BUILD_CLIENT_ID, schema: GrokBuildConfigSchema })
    const aliases = stringRecord(state.raw?.model_aliases)
    if (aliases !== undefined) resolver = createGrokBuildModelIdentityResolver(aliases)
  } catch {
    // Unreadable or legacy-blocked config: the shipped resolver still applies.
  }
  const { hiddenFields, hiddenGroups } = grokHiddenCatalog()
  return {
    clientId: GROK_BUILD_CLIENT_ID,
    schema: GrokBuildConfigSchema,
    defaultModels: GROK_BUILD_MODEL_DEFAULTS,
    hiddenGroups,
    hiddenFields,
    modelIdentityResolver: resolver,
    modelValidator: (modelId) => {
      // The persisted string is the validated string: a quoted value decodes
      // with its inner whitespace intact, so outer whitespace is refused, never trimmed.
      if (modelId !== modelId.trim()) {
        return `${JSON.stringify(modelId)}: model ids take no leading or trailing whitespace`
      }
      if (modelId.includes("/")) {
        return `${modelId}: Grok Build takes bare native model ids (for example glm-5.3), not provider-slashed ids`
      }
      if (!resolver.resolve(modelId).isPinned) {
        return `${modelId}: auto/auto-smart/inherit name no concrete model; pin a native Grok Build model id`
      }
      return undefined
    },
  }
}

/** The options for a client id, or `undefined` for an unsupported client. */
export async function buildConfigOptions(
  clientId: string,
  env: NodeJS.ProcessEnv,
): Promise<ReadConfigStateOptions | undefined> {
  if (clientId === GROK_BUILD_CLIENT_ID) return buildGrokConfigOptions(env)
  // OpenCode uses the agent-runtime default surface and identity resolver.
  if (clientId === OPENCODE_CLIENT_ID) return { clientId }
  return undefined
}

/* ------------------------------------------------------------------------- *
 * run
 * ------------------------------------------------------------------------- */

async function readConfigText(env: NodeJS.ProcessEnv, clientId: string): Promise<string | undefined> {
  const path = resolveClientConfigPath(env, clientId)
  if (path === undefined) return undefined
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}

async function syncAfterApply(deps: ConfigCliDeps): Promise<number> {
  let result: GrokExportResult
  try {
    const context =
      deps.context ??
      resolveGrokExportContext(deps.env, deps.moduleUrl ?? import.meta.url, deps.cwd ?? process.cwd())
    result = await exportGrok(context)
  } catch (error) {
    const problems = error instanceof GrokExportError ? error.problems : [error instanceof Error ? error.message : String(error)]
    deps.err("janus-config: the config was written, but the Grok export sync was refused — the exported pins may be stale:")
    for (const problem of problems) deps.err(`  - ${problem}`)
    deps.err("  Fix the config (or roll it back with the command above) and run `janus-grok sync`.")
    return 1
  }
  deps.out("")
  deps.out("已自动同步 Grok Build 导出（等同 janus-grok sync）:")
  for (const line of renderExportResult(result)) deps.out(`  ${line}`)
  return result.toolMap.status === "corrupt" ? 1 : 0
}

/** Run one `janus-config` invocation; returns the process exit code. */
export async function runConfigCli(argv: readonly string[], deps: ConfigCliDeps): Promise<number> {
  const args = parseConfigArgs(argv)
  if (args.help) {
    deps.out(USAGE)
    return 0
  }
  if (args.unknownFlag !== undefined) {
    deps.err(`janus-config: unknown option ${args.unknownFlag}\n${USAGE}`)
    return 2
  }
  if (args.client === undefined || args.client.length === 0 || args.action === undefined) {
    deps.err(USAGE)
    return 2
  }
  if (!isConfigAction(args.action)) {
    deps.err(`janus-config: unknown action "${args.action}"\n${USAGE}`)
    return 2
  }
  const options = await buildConfigOptions(args.client, deps.env)
  if (options === undefined) {
    deps.err(`janus-config: unsupported client "${args.client}" (expected ${OPENCODE_CLIENT_ID} or ${GROK_BUILD_CLIENT_ID})`)
    return 2
  }
  if (args.mode !== undefined && !isPickMode(args.mode)) {
    deps.err(`janus-config: --mode must be recommend, providers or search (got "${args.mode}")`)
    return 2
  }
  const page = args.page === undefined ? undefined : Number(args.page)
  if (page !== undefined && (!Number.isInteger(page) || page < 1)) {
    deps.err("janus-config: --page must be a positive integer")
    return 2
  }

  let models: readonly string[] | undefined =
    args.models === undefined ? undefined : args.models.split(",").map((id) => id.trim()).filter((id) => id.length > 0)
  if (models === undefined && args.action === "pick" && args.client === GROK_BUILD_CLIENT_ID) {
    models = (deps.probeModels ?? probeGrokModels)().ids
  }

  const actionArgs: ConfigActionArgs = {
    action: args.action,
    ...(args.key !== undefined ? { key: args.key } : {}),
    ...(args.value !== undefined ? { value: args.value } : {}),
    ...(args.apply ? { apply: true } : {}),
    ...(args.mode !== undefined && isPickMode(args.mode) ? { mode: args.mode } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(models !== undefined ? { models } : {}),
  }

  const isWrite = args.apply && WRITE_ACTIONS.has(args.action)
  const before = isWrite ? await readConfigText(deps.env, args.client) : undefined
  // The runner reports its own verdict: an error, a validation-rejected change
  // and an invalid config all fail the process (no output-text matching).
  let actionOk = true
  const output = await (deps.runAction ?? runConfigAction)(actionArgs, deps.env, options, (outcome) => {
    actionOk = outcome.ok
  })
  deps.out(output)
  let code = actionOk ? 0 : 1

  if (isWrite && args.client === GROK_BUILD_CLIENT_ID) {
    const after = await readConfigText(deps.env, args.client)
    if (after !== before) {
      const syncCode = await syncAfterApply(deps)
      code = code === 0 ? syncCode : code
    }
  }
  return code
}

async function main(): Promise<void> {
  const argv = typeof Bun === "undefined" ? process.argv.slice(2) : Bun.argv.slice(2)
  process.exitCode = await runConfigCli(argv, {
    env: process.env,
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    moduleUrl: import.meta.url,
    cwd: process.cwd(),
  })
}

if (import.meta.main) void main()
