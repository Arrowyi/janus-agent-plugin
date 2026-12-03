import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { JanusPluginConfigSchema } from "@janus-agent/agent-runtime"

import {
  MEMORY_MCP_SERVER_NAME,
  applyMemoryMcp,
  buildMemoryMcpServer,
  resolveBunExecutable,
  resolveMemoryMcpServerEntry,
  type MemoryMcpServerConfig,
} from "./mcp-transform.ts"

describe("resolveBunExecutable", () => {
  it("returns process.execPath when its basename starts with bun", () => {
    const base = basename(process.execPath)
    const result = resolveBunExecutable()

    if (base.startsWith("bun")) {
      expect(result).toBe(process.execPath)
    } else {
      expect(result).toBe("bun")
    }
  })

  it("returns a non-empty string", () => {
    const result = resolveBunExecutable()
    expect(typeof result).toBe("string")
    expect(result.length).toBeGreaterThan(0)
  })
})

describe("resolveMemoryMcpServerEntry", () => {
  it("returns a path ending with memory-mcp/src/server.ts in the workspace layout", () => {
    const result = resolveMemoryMcpServerEntry()
    expect(typeof result).toBe("string")
    expect(result.endsWith("memory-mcp/src/server.ts")).toBe(true)
  })

  it("prefers the bundled memory-mcp-server.js sibling in an installed layout", () => {
    const installRoot = mkdtempSync(join(tmpdir(), "mcp-entry-"))
    const distDir = join(installRoot, "dist")
    mkdirSync(distDir, { recursive: true })
    const bundledServer = join(distDir, "memory-mcp-server.js")
    writeFileSync(bundledServer, "")
    const installedModuleUrl = new URL(`file://${join(distDir, "index.js")}`).href

    try {
      const result = resolveMemoryMcpServerEntry(installedModuleUrl)
      expect(result).toBe(bundledServer)
    } finally {
      rmSync(installRoot, { recursive: true, force: true })
    }
  })
})

describe("buildMemoryMcpServer", () => {
  it("builds a disabled:false local entry from the seeded resolvers", () => {
    const config = JanusPluginConfigSchema.parse({})
    const entry = buildMemoryMcpServer(config, "oc-test")

    expect(entry.type).toBe("local")
    expect(entry.command).toEqual([resolveBunExecutable(), resolveMemoryMcpServerEntry()])
    expect(entry.disabled).toBe(false)
    expect(entry.environment).toEqual({ JANUS_NAMESPACE: "oc-test" })
  })

  it("passes the embedding block through as JANUS_EMBEDDING_* variables", () => {
    const config = JanusPluginConfigSchema.parse({
      embedding: {
        base_url: "https://embed.example/v1",
        api_key_env: "EMBED_KEY",
        model: "embed-1",
        dimensions: 1536,
      },
    })
    const entry = buildMemoryMcpServer(config, "oc-embed")

    expect(entry.environment).toEqual({
      JANUS_NAMESPACE: "oc-embed",
      JANUS_EMBEDDING_BASE_URL: "https://embed.example/v1",
      JANUS_EMBEDDING_API_KEY_ENV: "EMBED_KEY",
      JANUS_EMBEDDING_MODEL: "embed-1",
      JANUS_EMBEDDING_DIMENSIONS: "1536",
    })
  })
})

describe("applyMemoryMcp", () => {
  it("sets the janus-memory server on the editor", () => {
    const config = JanusPluginConfigSchema.parse({})
    const entry = buildMemoryMcpServer(config, "oc-test")
    const calls: Array<{ name: string; config: MemoryMcpServerConfig }> = []
    const editor = {
      set(name: string, server: MemoryMcpServerConfig) {
        calls.push({ name, config: server })
      },
    }

    applyMemoryMcp(editor, entry)

    expect(calls).toEqual([{ name: MEMORY_MCP_SERVER_NAME, config: entry }])
    expect(MEMORY_MCP_SERVER_NAME).toBe("janus-memory")
  })
})
