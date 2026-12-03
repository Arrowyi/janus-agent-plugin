/**
 * OpenCode V2 MCP surface: the `ctx.mcp.transform` registration of the
 * `janus-memory` local server.
 *
 * V2 replaced V1's `enabled: true` with `disabled: false`; everything else
 * (the bun executable, the bundled/workspace server entry, the namespace and
 * embedding environment) carries over. The transform callback is pure — the
 * entry is resolved once in `setup` and only applied on each transform pass.
 */
import { existsSync } from "node:fs"
import { basename } from "node:path"
import { fileURLToPath } from "node:url"

import type { JanusPluginConfig } from "@janus-agent/agent-runtime"

/** The MCP server name the plugin owns. */
export const MEMORY_MCP_SERVER_NAME = "janus-memory"

/** The V2 local MCP server entry shape this adapter writes. */
export interface MemoryMcpServerConfig {
  readonly type: "local"
  readonly command: readonly string[]
  readonly disabled: boolean
  readonly environment: Readonly<Record<string, string>>
}

/** The subset of the V2 `MCPEditor` this adapter touches. */
export interface McpEditorPort {
  set(name: string, config: MemoryMcpServerConfig): void
}

/**
 * Resolve the bun executable to use for spawning the memory MCP server.
 *
 * Returns `process.execPath` when its basename starts with `"bun"`
 * (running under the Bun runtime), otherwise returns the bare `"bun"`
 * string (expected on PATH).
 */
export function resolveBunExecutable(): string {
  const execPath = process.execPath
  const base = basename(execPath)
  if (base.startsWith("bun")) {
    return execPath
  }
  return "bun"
}

/**
 * Resolve the memory MCP server entry: bundled `memory-mcp-server.js`
 * sibling first (installed layout), then the workspace `src/server.ts`,
 * then the relative workspace fallback. Never throws.
 */
export function resolveMemoryMcpServerEntry(moduleUrl: string = import.meta.url): string {
  const bundled = fileURLToPath(new URL("memory-mcp-server.js", moduleUrl))
  if (existsSync(bundled)) return bundled

  try {
    const pkgUrl = import.meta.resolve("@janus-agent/memory-mcp/package.json")
    const fromPackage = fileURLToPath(new URL("src/server.ts", pkgUrl))
    if (existsSync(fromPackage)) return fromPackage
  } catch {
    // workspace package unavailable (installed layout) — fall through
  }

  return fileURLToPath(new URL("../../memory-mcp/src/server.ts", moduleUrl))
}

function buildEmbeddingEnv(pluginConfig: JanusPluginConfig): Record<string, string> {
  if (!pluginConfig.embedding) return {}
  return {
    JANUS_EMBEDDING_BASE_URL: pluginConfig.embedding.base_url,
    JANUS_EMBEDDING_API_KEY_ENV: pluginConfig.embedding.api_key_env,
    JANUS_EMBEDDING_MODEL: pluginConfig.embedding.model,
    JANUS_EMBEDDING_DIMENSIONS: String(pluginConfig.embedding.dimensions),
  }
}

/**
 * Build the `janus-memory` local MCP server entry. The command is
 * `[bunExecutable, serverEntry]`; the environment carries `JANUS_NAMESPACE`
 * and, when the plugin config has an `embedding` block, the four
 * `JANUS_EMBEDDING_*` passthrough variables. `disabled: false` keeps the
 * server enabled (V2's replacement for V1 `enabled: true`).
 */
export function buildMemoryMcpServer(
  pluginConfig: JanusPluginConfig,
  namespace: string,
): MemoryMcpServerConfig {
  return {
    type: "local",
    command: [resolveBunExecutable(), resolveMemoryMcpServerEntry()],
    disabled: false,
    environment: {
      JANUS_NAMESPACE: namespace,
      ...buildEmbeddingEnv(pluginConfig),
    },
  }
}

/**
 * Apply the precomputed memory MCP entry to a V2 MCP editor. Kept separate from
 * `buildMemoryMcpServer` so the transform callback stays a pure apply.
 */
export function applyMemoryMcp(editor: McpEditorPort, entry: MemoryMcpServerConfig): void {
  editor.set(MEMORY_MCP_SERVER_NAME, entry)
}
