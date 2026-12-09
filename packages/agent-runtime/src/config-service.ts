/**
 * Host-neutral runner for the janus-config action surface: catalog,
 * describe, get, validate, and the two-phase set/unset/reset writes.
 * The adapter keeps only the thin `janus_config` tool shell and
 * delegates every action here.
 */
import {
  CONFIG_FIELDS,
  CONFIG_GROUPS,
  CONFIG_PLACEHOLDERS,
  fieldDefault,
  fieldsInGroup,
  resolveField,
  splitKey,
  type ConfigField,
  type ConfigGroup,
} from "./config-catalog.ts"
import {
  applyChange,
  effectiveValue,
  planChange,
  readConfigState,
  userSetPaths,
  type ChangePlan,
  type ConfigOp,
  type ConfigState,
  type ConfigStateOptions,
  type FieldSource,
  type ReadConfigStateOptions,
} from "./config-editor.ts"
import { existsSync, readdirSync } from "node:fs"
import { resolveAsset } from "./asset-paths.ts"
import { createModelIdentityResolver, normalizeModelKey, type ModelIdentityResolver } from "./model-identity.ts"
import { MODEL_DEFAULTS, type ModelRole } from "./plugin-config.ts"
import { ROLE_INFO } from "./config-catalog.ts"

export const CONFIG_ACTIONS = ["catalog", "describe", "get", "pick", "set", "unset", "reset", "validate"] as const
export type ConfigAction = (typeof CONFIG_ACTIONS)[number]

/** Which tier of the progressive model picker to render. */
export type PickMode = "recommend" | "providers" | "search"

export interface ConfigActionArgs {
  action: ConfigAction
  key?: string
  value?: string
  apply?: boolean
  /** `pick`: which tier to render (default `recommend`). */
  mode?: PickMode
  /** `pick`: search keyword or provider id (tier 3). */
  query?: string
  /** `pick`: 1-based page for tier-2/3 lists longer than 10. */
  page?: number
  /** `pick`: host-collected candidate model ids, e.g. from the host CLI. */
  models?: readonly string[]
}

/**
 * What one action concluded beside its text: `ok: false` marks a refused or
 * failed action (an error, a validation-rejected change, an invalid config),
 * so a caller sets its exit status from this instead of parsing the text.
 */
export interface ConfigActionOutcome {
  readonly ok: boolean
}

interface ActionResult extends ConfigActionOutcome {
  readonly text: string
}

const succeeded = (text: string): ActionResult => ({ text, ok: true })
const failed = (text: string): ActionResult => ({ text, ok: false })

const SOURCE_LABEL: Record<FieldSource, string> = {
  user: "用户设置",
  inherited: "继承 consultant_model",
  default: "默认",
  unset: "未设置",
}

const TYPE_LABEL: Record<ConfigField["type"], string> = {
  boolean: "开关 true/false",
  string: "文本",
  integer: "整数",
  number: "数字",
  "string[]": "文本列表（逗号分隔或 JSON 数组）",
  model: "模型 provider/model",
  object: "对象（整体用 JSON 设置，或逐个子项设置）",
  record: "键值表（逐个子项设置）",
}

/** A model field's type label; a host-validated model field carries no mandatory slash shape. */
function typeLabel(state: ConfigState, field: ConfigField): string {
  if (field.type === "model" && state.options.modelValidator !== undefined) return "模型 id（由宿主校验）"
  return TYPE_LABEL[field.type]
}

function show(value: unknown, max = 60): string {
  if (value === undefined) return "—"
  const text = JSON.stringify(value) ?? String(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ")
}

function statusLine(state: ConfigState): string {
  const customized = userSetPaths(state.raw).length
  const file = state.exists ? "已存在" : "尚不存在，全部使用默认值，首次写入时创建"
  const valid = state.errors.length === 0 ? "校验通过" : "校验失败"
  return `配置文件: ${state.path}（${file}）｜${valid}｜已自定义 ${customized} 项`
}

function visibleGroups(state: ConfigState): readonly ConfigGroup[] {
  const hidden = new Set(state.options.hiddenGroups ?? [])
  return CONFIG_GROUPS.filter((group) => !hidden.has(group.id))
}

function visibleFields(state: ConfigState, group: ConfigGroup): ConfigField[] {
  const hidden = new Set(state.options.hiddenFields ?? [])
  return fieldsInGroup(group.id).filter((field) => !hidden.has(field.key))
}

function findGroup(state: ConfigState, key: string | undefined): ConfigGroup | undefined {
  if (key === undefined) return undefined
  const trimmed = key.trim()
  const groups = visibleGroups(state)
  const index = Number(trimmed)
  if (Number.isInteger(index) && index >= 1 && index <= groups.length) return groups[index - 1]
  return groups.find((group) => group.id === trimmed || group.label === trimmed)
}

function renderOverview(state: ConfigState): string {
  const userPaths = userSetPaths(state.raw)
  const groups = visibleGroups(state)
  const lines = [statusLine(state), ""]
  if (state.errors.length > 0) lines.push("当前问题:", ...state.errors, "")
  lines.push("分组（catalog key=<编号或分组 id> 查看字段）:")
  groups.forEach((group, index) => {
    const fields = visibleFields(state, group)
    const customized = userPaths.filter((path) => resolveField(path.join("."))?.field.group === group.id).length
    lines.push(`${index + 1}. ${group.label} [${group.id}] — ${group.summary}（${fields.length} 项，已自定义 ${customized}）`)
  })
  lines.push(`${groups.length + 1}. Provider 密钥 — OpenCode 各 provider 的 API key（由 janus_provider_keys 工具管理，action: "list"）`)
  return lines.join("\n")
}

function isPattern(field: ConfigField): boolean {
  return field.key.includes("<")
}

function renderGroup(state: ConfigState, group: ConfigGroup): string {
  const userPaths = userSetPaths(state.raw)
  const lines = [statusLine(state), "", `## ${group.label} — ${group.summary}`, "", "| 字段 | 当前值 | 默认值 | 来源 | 说明 |", "|---|---|---|---|---|"]
  for (const field of visibleFields(state, group)) {
    if (isPattern(field)) {
      lines.push(`| \`${field.key}\` | — | ${cell(field.defaultNote ?? "—")} | 模板 | ${cell(field.summary)} |`)
      for (const path of userPaths) {
        const resolved = resolveField(path.join("."))
        if (resolved?.field !== field) continue
        const effective = effectiveValue(state, path)
        lines.push(`| \`${path.join(".")}\` | ${cell(show(effective.value))} | ${cell(show(fieldDefault(resolved)))} | ${SOURCE_LABEL[effective.source]} | ${cell(field.summary)} |`)
      }
      continue
    }
    const path = splitKey(field.key)
    const effective = effectiveValue(state, path)
    const defaultText = field.defaultNote ?? show(field.default)
    lines.push(`| \`${field.key}\` | ${cell(show(effective.value))} | ${cell(defaultText)} | ${SOURCE_LABEL[effective.source]} | ${cell(field.summary)} |`)
  }
  return lines.join("\n")
}

function placeholderHelp(field: ConfigField): string[] {
  const out: string[] = []
  for (const match of field.key.matchAll(/<([^>]+)>/g)) {
    const name = match[1] ?? ""
    const values = CONFIG_PLACEHOLDERS[name] ?? []
    out.push(`- <${name}> 可选: ${values.length > 0 ? values.join(", ") : "任意规范化模型键（去 provider 前缀、小写、只留字母数字）"}`)
  }
  return out
}

function renderDescribe(state: ConfigState, key: string | undefined): ActionResult {
  if (key === undefined || key.trim().length === 0) return failed("Error: describe 需要 key")
  const group = findGroup(state, key)
  if (group !== undefined) return succeeded(renderGroup(state, group))
  const template = CONFIG_FIELDS.find((entry) => entry.key === key.trim())
  const resolved = template === undefined ? resolveField(key) : { field: template, path: splitKey(template.key) }
  if (resolved === undefined) return failed(`Error: 未知配置项 "${key}"；用 catalog 查看可配置项`)
  const { field, path } = resolved
  const concrete = !path.some((segment) => /^<.+>$/.test(segment))
  const lines = [`# ${path.join(".")}`, "", field.summary, "", `- 分组: ${CONFIG_GROUPS.find((g) => g.id === field.group)?.label ?? field.group}`, `- 类型: ${typeLabel(state, field)}`]
  const defaultValue = fieldDefault(resolved)
  lines.push(`- 默认值: ${field.defaultNote ?? (defaultValue === undefined ? "未设置（可选项）" : show(defaultValue, 200))}`)
  if (concrete) {
    const effective = effectiveValue(state, path)
    lines.push(`- 当前值: ${show(effective.value, 200)}（${SOURCE_LABEL[effective.source]}）`)
    if (field.type === "model" && typeof effective.value === "string") {
      const resolver = state.options.modelIdentityResolver ?? DEFAULT_PICK_RESOLVER
      const identity = resolver.resolve(effective.value)
      lines.push(
        `- 提示块键: ${identity.promptKey || "—"}（来源: ${identity.promptMatchSource}）；厂商家族: ${identity.family ?? "未映射"}；固定模型: ${identity.isPinned ? "是" : "否"}`,
      )
      const offer = aliasOffer(state, resolver, effective.value)
      if (offer !== undefined) lines.push(`- ${offer}`)
    }
  }
  if (field.type === "boolean") lines.push("- 可选: true（开）/ false（关）")
  if (field.choices !== undefined) lines.push(`- 可选: ${field.choices.join(", ")}`)
  lines.push(...placeholderHelp(field))
  if (field.type === "model") lines.push("- 候选: 运行 `opencode models` 列出本机已配置提供商的模型")
  if (field.example !== undefined) lines.push(`- 示例: ${field.example}`)
  if (field.seedParent !== undefined) lines.push(`- 说明: 首次设置会把 ${field.seedParent.key} 的其余子项按出厂值一并写入；unset 恢复出厂值`)
  if (field.type === "object" || field.type === "record") {
    const children = fieldsInGroup(field.group).filter((child) => child.key.startsWith(`${field.key}.`))
    if (children.length > 0) lines.push(`- 子项: ${children.map((child) => child.key).join(", ")}`)
  }
  lines.push(`- 生效: ${field.hotReload === true ? "下一轮对话即生效" : "重启 OpenCode 后生效"}`)
  return succeeded(lines.join("\n"))
}

function renderGet(state: ConfigState, key: string | undefined): string {
  if (key !== undefined && key.trim().length > 0) {
    const resolved = resolveField(key)
    const path = resolved?.path ?? splitKey(key)
    const effective = effectiveValue(state, path)
    const known = resolved === undefined ? "（不在目录中的键）" : ""
    return `${path.join(".")} = ${show(effective.value, 2000)}（${SOURCE_LABEL[effective.source]}）${known}`
  }
  const paths = userSetPaths(state.raw)
  const lines = [statusLine(state), ""]
  if (state.errors.length > 0) lines.push("当前问题:", ...state.errors, "")
  if (paths.length === 0) {
    lines.push("没有自定义项，全部使用默认值。")
  } else {
    lines.push("已自定义:")
    for (const path of paths) {
      const known = resolveField(path.join(".")) === undefined ? "  ← 不在目录中，schema 会拒绝" : ""
      lines.push(`- ${path.join(".")} = ${show(effectiveValue(state, path).value)}${known}`)
    }
  }
  return lines.join("\n")
}

// --- 3-tier progressive model picker ---

const PICK_PAGE_SIZE = 10
const PICK_MAX_RECOMMENDATIONS = 8
const DEFAULT_PICK_RESOLVER = createModelIdentityResolver({ strictFamily: true })

let shippedPromptKeysCache: readonly string[] | undefined

/** Prompt-block keys shipped under `assets/model-prompts/`. */
function shippedPromptKeys(): readonly string[] {
  if (shippedPromptKeysCache === undefined) {
    try {
      shippedPromptKeysCache = readdirSync(resolveAsset("model-prompts"))
        .filter((name) => name.endsWith(".md"))
        .map((name) => name.replace(/\.md$/, ""))
        .sort()
    } catch {
      shippedPromptKeysCache = []
    }
  }
  return shippedPromptKeysCache
}

function effectiveDefaultModel(options: ConfigStateOptions, role: ModelRole): string {
  return options.defaultModels?.[role] ?? MODEL_DEFAULTS[role]
}

function roleFromModelField(path: readonly string[]): ModelRole | undefined {
  const head = path[0] ?? ""
  const last = path[path.length - 1] ?? ""
  if (head === "tier_models" || head === "mode_models") {
    return Object.hasOwn(MODEL_DEFAULTS, last) ? (last as ModelRole) : undefined
  }
  if (!last.endsWith("_model")) return undefined
  const role = last.slice(0, -"_model".length).replace(/_/g, "-")
  return Object.hasOwn(MODEL_DEFAULTS, role) ? (role as ModelRole) : undefined
}

/** Prompt-block status: user override > shipped block > missing. */
function promptBlockStatus(state: ConfigState, promptKey: string): string {
  const overrides = state.raw?.model_prompts
  const override =
    overrides !== undefined && typeof overrides === "object" && !Array.isArray(overrides)
      ? (overrides as Record<string, unknown>)[promptKey]
      : undefined
  if (typeof override === "string" && override.length > 0) return "块:自定义"
  if (override === "") return "块:已禁用"
  return shippedPromptKeys().includes(promptKey) ? `块:${promptKey}` : "块:缺失"
}

/** The `model_aliases` borrow offer; only when no shipped prompt block matches. */
function aliasOffer(
  state: ConfigState,
  resolver: ModelIdentityResolver,
  modelId: string,
): string | undefined {
  const promptKey = resolver.resolve(modelId).promptKey
  if (promptBlockStatus(state, promptKey) !== "块:缺失") return undefined
  const keys = shippedPromptKeys()
  if (keys.length === 0) return undefined
  return `提示块缺失: ${promptKey} 没有出厂适配块。可借已出厂块（只影响提示块匹配，不改厂商家族）: model_aliases.${promptKey} = <已出厂键>；可选: ${keys.join(", ")}`
}

function annotateCandidate(
  state: ConfigState,
  resolver: ModelIdentityResolver,
  model: string,
  currentModel: string | undefined,
  defaultModel: string | undefined,
): string {
  const identity = resolver.resolve(model)
  const badges: string[] = []
  if (currentModel !== undefined && model === currentModel) badges.push("当前")
  if (defaultModel !== undefined && model === defaultModel) badges.push("默认")
  badges.push(promptBlockStatus(state, identity.promptKey))
  if (currentModel !== undefined && model !== currentModel) {
    const currentFamily = resolver.resolve(currentModel).family
    badges.push(identity.family !== undefined && identity.family === currentFamily ? "同家族" : "跨家族")
  }
  return `${model}｜${badges.join("｜")}`
}

function pickCandidates(args: ConfigActionArgs): readonly string[] {
  return [...new Set(args.models ?? [])]
}

function paginate<T>(
  items: readonly T[],
  page: number | undefined,
): { slice: readonly T[]; page: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(items.length / PICK_PAGE_SIZE))
  const safePage = Math.min(Math.max(1, Math.trunc(page ?? 1)), totalPages)
  return {
    slice: items.slice((safePage - 1) * PICK_PAGE_SIZE, safePage * PICK_PAGE_SIZE),
    page: safePage,
    totalPages,
  }
}

const PICK_EMPTY_HINT = [
  "候选列表为空: 先在宿主收集模型清单（宿主 CLI 的模型列表命令），再用 models 参数调用 pick。",
  "",
  "b 返回推荐  0 退出",
]

function renderPickRecommendations(
  state: ConfigState,
  resolver: ModelIdentityResolver,
  role: ModelRole | undefined,
  currentModel: string | undefined,
): string[] {
  const lines = ["推荐（出厂默认，按角色相关度排序）:"]
  const ordered: string[] = []
  const push = (model: string) => {
    if (!ordered.includes(model)) ordered.push(model)
  }
  if (role !== undefined) push(effectiveDefaultModel(state.options, role))
  for (const info of ROLE_INFO) push(effectiveDefaultModel(state.options, info.role))
  const defaultModel = role !== undefined ? effectiveDefaultModel(state.options, role) : undefined
  for (const [index, model] of ordered.slice(0, PICK_MAX_RECOMMENDATIONS).entries()) {
    const usedBy = ROLE_INFO.filter((info) => effectiveDefaultModel(state.options, info.role) === model).map(
      (info) => info.role,
    )
    lines.push(
      `${index + 1}. ${annotateCandidate(state, resolver, model, currentModel, defaultModel)}${
        usedBy.length > 0 ? `（默认用于 ${usedBy.join("、")}）` : ""
      }`,
    )
  }
  // A host that validates model ids itself (`modelValidator`) is not told a slash shape is mandatory.
  const directReply = state.options.modelValidator === undefined ? "provider/model" : "模型 id"
  lines.push("", `回复编号选择；p 按提供商分组  s <关键字> 搜索；或直接给出${directReply}  0 退出`)
  return lines
}

function renderPickProviders(args: ConfigActionArgs): string[] {
  const models = pickCandidates(args)
  if (models.length === 0) return PICK_EMPTY_HINT
  const groups = new Map<string, string[]>()
  for (const model of models) {
    const provider = model.includes("/") ? model.slice(0, model.indexOf("/")) : "(无前缀)"
    const list = groups.get(provider) ?? []
    list.push(model)
    groups.set(provider, list)
  }
  const providers = [...groups.keys()]
  const lines = [`按提供商分组（共 ${models.length} 个候选）:`]
  const { slice, page, totalPages } = paginate(providers, args.page)
  slice.forEach((provider, index) => {
    lines.push(`${(page - 1) * PICK_PAGE_SIZE + index + 1}. ${provider}（${groups.get(provider)?.length ?? 0} 个模型）`)
  })
  const footer = totalPages > 1 ? `第 ${page}/${totalPages} 页（m 下一页；m 3 跳到第 3 页）  ` : ""
  lines.push("", `${footer}s <provider> 查看该提供商的模型（每页 10 个）  b 返回推荐  0 退出`)
  return lines
}

function renderPickSearch(
  state: ConfigState,
  resolver: ModelIdentityResolver,
  role: ModelRole | undefined,
  currentModel: string | undefined,
  args: ConfigActionArgs,
): string[] {
  const models = pickCandidates(args)
  if (models.length === 0) return PICK_EMPTY_HINT
  const query = (args.query ?? "").trim()
  const lowered = query.toLowerCase()
  const needle = normalizeModelKey(query)
  const matched =
    lowered.length === 0
      ? models
      : models.filter((model) => model.toLowerCase().includes(lowered) || normalizeModelKey(model).includes(needle))
  if (matched.length === 0) {
    return [`没有匹配 "${query}" 的候选。`, "", "s <关键字> 重新搜索  b 返回推荐  0 退出"]
  }
  const defaultModel = role !== undefined ? effectiveDefaultModel(state.options, role) : undefined
  const lines = [`搜索 "${query}"（${matched.length} 个匹配）:`]
  const { slice, page, totalPages } = paginate(matched, args.page)
  slice.forEach((model, index) => {
    lines.push(
      `${(page - 1) * PICK_PAGE_SIZE + index + 1}. ${annotateCandidate(state, resolver, model, currentModel, defaultModel)}`,
    )
    const offer = aliasOffer(state, resolver, model)
    if (offer !== undefined) lines.push(`   ${offer}`)
  })
  const footer = totalPages > 1 ? `第 ${page}/${totalPages} 页（m 下一页；m 3 跳到第 3 页）  ` : ""
  lines.push("", `${footer}s <关键字> 重新搜索  b 返回推荐  0 退出`)
  return lines
}

function renderPick(state: ConfigState, args: ConfigActionArgs): ActionResult {
  const resolved = args.key === undefined ? undefined : resolveField(args.key.trim())
  if (resolved === undefined || resolved.field.type !== "model") {
    return failed("Error: pick 需要一个模型字段的 key（例如 code_engineer_junior_model，或 mode_models.<mode>.<role>）")
  }
  if (args.mode !== undefined && !["recommend", "providers", "search"].includes(args.mode)) {
    return failed(`Error: 未知 pick mode "${args.mode}"；可选: recommend, providers, search`)
  }
  const resolver = state.options.modelIdentityResolver ?? DEFAULT_PICK_RESOLVER
  const current = effectiveValue(state, resolved.path)
  const currentModel = typeof current.value === "string" ? current.value : undefined
  const role = roleFromModelField(resolved.path)
  const lines = [
    statusLine(state),
    "",
    `模型选择: ${resolved.path.join(".")}${role === undefined ? "" : `（角色 ${role}）`}`,
    "",
    currentModel === undefined
      ? "当前: 未设置（用默认值）"
      : `当前: ${annotateCandidate(
          state,
          resolver,
          currentModel,
          currentModel,
          role !== undefined ? effectiveDefaultModel(state.options, role) : undefined,
        )}`,
    "",
  ]
  if (currentModel !== undefined) {
    const offer = aliasOffer(state, resolver, currentModel)
    if (offer !== undefined) lines.push(offer, "")
  }
  switch (args.mode ?? "recommend") {
    case "providers":
      return succeeded([...lines, ...renderPickProviders(args)].join("\n"))
    case "search":
      return succeeded([...lines, ...renderPickSearch(state, resolver, role, currentModel, args)].join("\n"))
    default:
      return succeeded([...lines, ...renderPickRecommendations(state, resolver, role, currentModel)].join("\n"))
  }
}

function renderPlan(plan: ChangePlan): string {
  const lines = [`配置文件: ${plan.path}${plan.exists ? "" : "（将新建）"}`]
  if (plan.errors.length > 0) {
    lines.push("", "改动未通过校验，不能写入:", ...plan.errors)
    return lines.join("\n")
  }
  if (plan.noop) {
    lines.push("", "无改动：新值与当前值相同（或该项本来就是默认值）。")
    return lines.join("\n")
  }
  lines.push("", "改动:")
  for (const change of plan.changes) lines.push(`- ${change.key}: ${show(change.before, 120)} -> ${show(change.after, 120)}`)
  lines.push("", "文件 diff:", "```diff", plan.diff, "```")
  return lines.join("\n")
}

async function runWrite(state: ConfigState, op: ConfigOp, apply: boolean): Promise<ActionResult> {
  if (state.legacyBlocked) {
    return failed(`Error: ${state.errors.join("\n")}\n\n未写入任何文件；请先按提示迁移 legacy 配置。`)
  }
  const plan = planChange(state, op)
  if (plan.errors.length > 0) return failed(renderPlan(plan))
  if (plan.noop) return succeeded(renderPlan(plan))
  if (!apply) {
    return succeeded(`${renderPlan(plan)}\n\n这是预览，尚未写入。请用户确认后，用相同参数加 apply: true 再调用一次。`)
  }
  const result = await applyChange(plan)
  const after = await readConfigState(
    { JANUS_CONFIG: result.path },
    { clientId: state.clientId, ...state.options },
  )
  const hot = op.kind !== "reset" && resolveField(op.key)?.field.hotReload === true
  const rollback =
    result.backupPath === undefined ? `rm "${result.path}"` : `cp "${result.backupPath}" "${result.path}"`
  const text = [
    renderPlan(plan).replace("改动:", "已写入:"),
    "",
    `回读校验: ${after.errors.length === 0 ? "通过" : after.errors.join("\n")}`,
    `回滚: ${rollback}`,
    hot ? "生效: 下一轮对话即生效。" : "生效: 配置不热加载，需重启 OpenCode。",
  ].join("\n")
  return after.errors.length === 0 ? succeeded(text) : failed(text)
}

/**
 * Run one config action and return its text. The optional `onOutcome` receives
 * the structured result (`ok: false` for an error, a validation-rejected change
 * or an invalid config) so a terminal front end can set its exit status
 * without parsing the text.
 */
export async function runConfigAction(
  args: ConfigActionArgs,
  env: NodeJS.ProcessEnv,
  options: ReadConfigStateOptions,
  onOutcome?: (outcome: ConfigActionOutcome) => void,
): Promise<string> {
  const result = await executeConfigAction(args, env, options)
  onOutcome?.({ ok: result.ok })
  return result.text
}

async function executeConfigAction(
  args: ConfigActionArgs,
  env: NodeJS.ProcessEnv,
  options: ReadConfigStateOptions,
): Promise<ActionResult> {
  let state: ConfigState
  try {
    state = await readConfigState(env, options)
  } catch (e) {
    return failed(`Error: ${e instanceof Error ? e.message : String(e)}`)
  }
  switch (args.action) {
    case "catalog": {
      const group = findGroup(state, args.key)
      if (args.key !== undefined && args.key.trim().length > 0 && group === undefined) {
        return failed(`Error: 未知分组 "${args.key}"；可选: ${visibleGroups(state).map((g, i) => `${i + 1}/${g.id}`).join(", ")}`)
      }
      return succeeded(group === undefined ? renderOverview(state) : renderGroup(state, group))
    }
    case "describe":
      return renderDescribe(state, args.key)
    case "pick":
      return renderPick(state, args)
    case "get":
      return succeeded(renderGet(state, args.key))
    case "validate":
      return state.errors.length === 0
        ? succeeded(`${statusLine(state)}\n配置有效。`)
        : failed(`${statusLine(state)}\n${state.errors.join("\n")}`)
    case "set":
      if (args.key === undefined || args.value === undefined) return failed("Error: set 需要 key 和 value")
      return runWrite(state, { kind: "set", key: args.key, value: args.value }, args.apply === true)
    case "unset":
      if (args.key === undefined) return failed("Error: unset 需要 key")
      return runWrite(state, { kind: "unset", key: args.key }, args.apply === true)
    case "reset":
      return runWrite(state, { kind: "reset" }, args.apply === true)
  }
}
