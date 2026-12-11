/**
 * Shared test scaffolding for the Grok hook runner: an isolated temp state
 * tree (never the live `~/.local/state`, `~/.config`, or `~/.cursor`), payload
 * builders that mirror the Stage-0 documented hook shapes, and a fixture
 * replayer.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { computeProjectId } from "@janus-agent/agent-runtime"

import type { CorrelationRecord } from "./hook-correlation.ts"

export interface HookTestEnv {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
  readonly workspace: string
  readonly stateHome: string
  readonly stateRoot: string
  readonly projectID: string
  readonly activeRoot: string
  readonly journalRoot: string
  readonly configDir: string
  readonly cursorDir: string
  readonly fixturesDir: string
  cleanup(): void
}

export function createHookTestEnv(config?: unknown): HookTestEnv {
  // Resolve the system temp symlink once so `process.cwd()` (which returns the
  // real path after chdir) matches the path strings the harness passes around —
  // otherwise a CWD fallback would derive a different projectId on macOS.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grok-hook-")))
  const stateHome = join(root, "state")
  const configHome = join(root, "config")
  const dataHome = join(root, "data")
  const home = join(root, "home")
  const workspace = join(root, "workspace")
  for (const dir of [stateHome, configHome, dataHome, home, workspace]) mkdirSync(dir, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_STATE_HOME: stateHome,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
  }
  const stateRoot = join(stateHome, "janus-agent")
  const configDir = join(configHome, "janus-agent")
  mkdirSync(configDir, { recursive: true })
  if (config !== undefined) {
    writeFileSync(join(configDir, "grok-build.jsonc"), JSON.stringify(config), "utf8")
  }
  const projectID = computeProjectId(workspace)
  return {
    root,
    env,
    workspace,
    stateHome,
    stateRoot,
    projectID,
    activeRoot: join(stateRoot, "grok-active"),
    journalRoot: join(stateRoot, "journal-grok"),
    configDir,
    cursorDir: join(home, ".cursor"),
    fixturesDir: join(import.meta.dir, "fixtures"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

export function taskPre(input: {
  readonly toolUseID: string
  readonly subagentType: string
  readonly workspace: string
  readonly prompt?: string
  readonly model?: string
  readonly parentToolCallID?: string
  readonly resume?: string
  readonly transcriptPath?: string | null
  readonly conversationID?: string
  readonly parentAgentID?: string
  readonly parentAgentName?: string
}): Record<string, unknown> {
  return {
    hook_event_name: "preToolUse",
    conversation_id: input.conversationID ?? "conv-test",
    tool_name: "Task",
    tool_use_id: input.toolUseID,
    model: input.model ?? "glm-5.3",
    workspace_roots: [input.workspace],
    ...(input.parentAgentID !== undefined ? { parent_agent_id: input.parentAgentID } : {}),
    ...(input.parentAgentName !== undefined ? { parent_agent_name: input.parentAgentName } : {}),
    ...(input.parentToolCallID !== undefined ? { parent_tool_call_id: input.parentToolCallID } : {}),
    ...(input.transcriptPath !== undefined ? { transcript_path: input.transcriptPath } : {}),
    tool_input: {
      description: "test dispatch",
      subagent_type: input.subagentType,
      prompt: input.prompt ?? "Do the bounded task.",
      ...(input.resume !== undefined ? { resume: input.resume } : {}),
    },
  }
}

export function agentStart(input: {
  readonly toolCallID: string
  readonly subagentType: string
  readonly workspace: string
  readonly model?: string
  readonly subagentModel?: string
  readonly subagentID?: string
  readonly conversationID?: string
  readonly parentAgentID?: string
  readonly parentAgentName?: string
}): Record<string, unknown> {
  return {
    hook_event_name: "subagentStart",
    conversation_id: input.conversationID ?? "conv-test",
    ...(input.parentAgentID !== undefined ? { parent_agent_id: input.parentAgentID } : {}),
    ...(input.parentAgentName !== undefined ? { parent_agent_name: input.parentAgentName } : {}),
    parent_conversation_id: "conv-test",
    subagent_type: input.subagentType,
    subagent_id: input.subagentID ?? `sa-${input.toolCallID}`,
    tool_call_id: input.toolCallID,
    model: input.model ?? "glm-5.3",
    subagent_model: input.subagentModel ?? input.model ?? "glm-5.3",
    workspace_roots: [input.workspace],
    task: "Do the bounded task.",
  }
}

export function insideTool(input: {
  readonly parentToolCallID: string
  readonly toolUseID: string
  readonly toolName: string
  readonly workspace: string
  readonly toolInput?: Record<string, unknown>
  readonly model?: string
  readonly conversationID?: string
  readonly parentAgentID?: string
  readonly parentAgentName?: string
}): Record<string, unknown> {
  return {
    hook_event_name: "preToolUse",
    conversation_id: input.conversationID ?? "conv-child",
    ...(input.parentAgentID !== undefined ? { parent_agent_id: input.parentAgentID } : {}),
    ...(input.parentAgentName !== undefined ? { parent_agent_name: input.parentAgentName } : {}),
    parent_tool_call_id: input.parentToolCallID,
    tool_name: input.toolName,
    tool_use_id: input.toolUseID,
    model: input.model ?? "glm-5.3-flash",
    workspace_roots: [input.workspace],
    tool_input: input.toolInput ?? {},
  }
}

export function taskPost(input: {
  readonly toolUseID: string
  readonly subagentType: string
  readonly workspace: string
  readonly agentID: string
  readonly resume?: string
  /** Encode `tool_output` as a JSON string instead of an object. */
  readonly stringifyToolOutput?: boolean
}): Record<string, unknown> {
  const toolOutput = { agentId: input.agentID }
  return {
    hook_event_name: "postToolUse",
    conversation_id: "conv-test",
    tool_name: "Task",
    tool_use_id: input.toolUseID,
    tool_input: {
      subagent_type: input.subagentType,
      prompt: "Do the bounded task.",
      ...(input.resume !== undefined ? { resume: input.resume } : {}),
    },
    tool_output: input.stringifyToolOutput === true ? JSON.stringify(toolOutput) : toolOutput,
    additional_context: "",
    workspace_roots: [input.workspace],
  }
}

export function agentStop(input: {
  readonly subagentType: string
  readonly subagentID: string
  readonly childConversationID: string
  readonly workspace: string
  readonly model?: string
}): Record<string, unknown> {
  return {
    hook_event_name: "subagentStop",
    conversation_id: "conv-test",
    subagent_type: input.subagentType,
    subagent_id: input.subagentID,
    child_conversation_id: input.childConversationID,
    model: input.model ?? "glm-5.3",
    status: "completed",
    workspace_roots: [input.workspace],
  }
}

export interface ReplayStep {
  readonly payload: Record<string, unknown>
  readonly argv: readonly string[]
}

/**
 * One `kind: "janus"` launch correlation in the shape the runner writes.
 * `admitted: true` is the default: the `subagentStart` guard stamps it after
 * every deny/throw point, so a fixture is tool-usable unless a test clears the
 * stamp with `{ admitted: undefined }`.
 */
export function janusCorrelation(
  base: {
    readonly toolUseID: string
    readonly subagentType: string
    readonly workspace: string
    readonly projectID: string
  },
  overrides: Partial<CorrelationRecord> = {},
): CorrelationRecord {
  return {
    v: 1,
    kind: "janus",
    tool_use_id: base.toolUseID,
    subagent_type: base.subagentType,
    project_id: base.projectID,
    workspace: base.workspace,
    created_at: 1_700_000_000_000,
    admitted: true,
    ...overrides,
  }
}

/**
 * Load the synthetic `events.jsonl` fixture and substitute the per-test paths.
 * The argv is derived exactly as the exported hooks.json does: the
 * `--foreign-only` entry handles an unmatched (non-Janus) subagentStart, and a
 * non-`Task` preToolUse reaches only the general `--skip-task` entry.
 */
export function loadReplaySteps(fixturesDir: string, values: {
  readonly workspace: string
  readonly stateRoot: string
  readonly agentCE: string
  readonly agentTL: string
}): ReplayStep[] {
  const raw = readFileSync(join(fixturesDir, "events.jsonl"), "utf8")
  const substituted = raw
    .replaceAll("{{WORKSPACE}}", values.workspace)
    .replaceAll("{{STATE_ROOT}}", values.stateRoot)
    .replaceAll("{{FIXTURES}}", fixturesDir)
    .replaceAll("{{AGENT_CE}}", values.agentCE)
    .replaceAll("{{AGENT_TL}}", values.agentTL)
  return substituted
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const payload = JSON.parse(line) as Record<string, unknown>
      const isForeignStart =
        payload.hook_event_name === "subagentStart" &&
        typeof payload.subagent_type === "string" &&
        !(payload.subagent_type as string).startsWith("janus-")
      const isGeneralPreToolUse = payload.hook_event_name === "preToolUse" && payload.tool_name !== "Task"
      return { payload, argv: isForeignStart ? ["--foreign-only"] : isGeneralPreToolUse ? ["--skip-task"] : [] }
    })
}
