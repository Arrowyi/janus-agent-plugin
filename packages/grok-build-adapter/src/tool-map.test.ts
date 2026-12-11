import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { JanusPluginConfigSchema } from "@janus-agent/agent-runtime"

import {
  GROK_BUILTIN_TOOL_MAP,
  GrokToolMapFileSchema,
  evaluateGrokToolCapability,
  mergeGrokToolMapForSync,
  readGrokToolMap,
  resolveActiveToolMap,
  resolveGrokToolMapPath,
} from "./tool-map.ts"

const ctx = () => ({
  env: process.env,
  pluginConfig: JanusPluginConfigSchema.parse({}),
  directory: tmpdir(),
})

describe("resolveGrokToolMapPath", () => {
  it("prefers XDG_CONFIG_HOME and falls back to ~/.config", () => {
    expect(resolveGrokToolMapPath({ XDG_CONFIG_HOME: "/xdg", HOME: "/home" })).toBe(
      join("/xdg", "janus-agent", "grok-tool-map.json"),
    )
    expect(resolveGrokToolMapPath({ HOME: "/home" })).toBe(join("/home", ".config", "janus-agent", "grok-tool-map.json"))
    expect(resolveGrokToolMapPath({})).toBeUndefined()
  })
})

describe("readGrokToolMap / resolveActiveToolMap", () => {
  const makeConfigHome = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "grok-toolmap-"))
    mkdirSync(join(dir, "janus-agent"), { recursive: true })
    return dir
  }
  const writeOverride = (dir: string, content: string): void => {
    writeFileSync(join(dir, "janus-agent", "grok-tool-map.json"), content)
  }

  it("returns absent when the file is missing, and the built-in defaults apply", async () => {
    const dir = makeConfigHome()
    try {
      const state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("absent")
      const active = resolveActiveToolMap(state)
      expect(Object.keys(active).sort()).toEqual(Object.keys(GROK_BUILTIN_TOOL_MAP).sort())
      expect(active.Shell).toEqual({ action: "shell", patternField: "command" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns an EXPLICIT error state on corrupt JSON — never a silent fallback", async () => {
    const dir = makeConfigHome()
    try {
      writeOverride(dir, "{ not json")
      const state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("error")
      if (state.status === "error") {
        expect(state.reason).toContain(join(dir, "janus-agent", "grok-tool-map.json"))
      }
      expect(() => resolveActiveToolMap(state)).toThrow("failing closed")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns an EXPLICIT error state on schema-invalid files (strict validation)", async () => {
    const dir = makeConfigHome()
    try {
      // missing `action`
      writeOverride(dir, '{ "Shell": { "patternField": "command" } }')
      let state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("error")
      expect(() => resolveActiveToolMap(state)).toThrow()

      // unknown key inside an entry (strict)
      writeOverride(dir, '{ "Shell": { "action": "shell", "frob": true } }')
      state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("error")

      // wrong top-level shape
      writeOverride(dir, "[1, 2, 3]")
      state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("error")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns an EXPLICIT error state on unreadable override paths", async () => {
    const dir = makeConfigHome()
    try {
      // A DIRECTORY at the override path makes readFile fail with EISDIR on
      // every platform and uid (chmod 000 is unreliable when run as root).
      mkdirSync(join(dir, "janus-agent", "grok-tool-map.json"), { recursive: true })
      const state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("error")
      if (state.status === "error") {
        expect(state.reason).toContain("grok-tool-map.json")
      }
      expect(() => resolveActiveToolMap(state)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("merges a loaded override over the built-in defaults per tool name", async () => {
    const dir = makeConfigHome()
    try {
      writeOverride(
        dir,
        JSON.stringify({ Shell: { action: "shell", patternField: "user_cmd", userModified: true } }),
      )
      const state = await readGrokToolMap({ XDG_CONFIG_HOME: dir })
      expect(state.status).toBe("loaded")
      const active = resolveActiveToolMap(state)
      expect(active.Shell).toEqual({ action: "shell", patternField: "user_cmd", userModified: true })
      // untouched built-ins remain
      expect(active.Read).toEqual({ action: "read", patternField: "file_path" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("mergeGrokToolMapForSync", () => {
  it("regenerates non-userModified entries and preserves userModified ones", () => {
    const existing = {
      Shell: { action: "shell", patternField: "user_cmd", userModified: true },
      Read: { action: "read", patternField: "file_path", userModified: false },
      "Custom*": { action: "read", patternField: "path", userModified: true },
      Stale: { action: "read", userModified: false },
    }
    const merged = mergeGrokToolMapForSync(GROK_BUILTIN_TOOL_MAP, existing)
    // regenerated from the current built-ins, flag reset
    expect(merged.Read).toEqual({ action: "read", patternField: "file_path", userModified: false })
    expect(merged.Write).toEqual({ action: "edit", patternField: "file_path", userModified: false })
    // stale non-userModified entry dropped
    expect(Object.hasOwn(merged, "Stale")).toBe(false)
    // user edits preserved even against a newer built-in
    expect(merged.Shell).toEqual({ action: "shell", patternField: "user_cmd", userModified: true })
    // user-added tools preserved even though no built-in covers them
    expect(merged["Custom*"]).toEqual({ action: "read", patternField: "path", userModified: true })
    // every current built-in key is present
    for (const key of Object.keys(GROK_BUILTIN_TOOL_MAP)) {
      expect(Object.hasOwn(merged, key)).toBe(true)
    }
  })

  it("handles an absent existing file", () => {
    const merged = mergeGrokToolMapForSync(GROK_BUILTIN_TOOL_MAP, undefined)
    expect(Object.keys(merged).sort()).toEqual(Object.keys(GROK_BUILTIN_TOOL_MAP).sort())
    expect(merged.Shell?.userModified).toBe(false)
  })
})

describe("evaluateGrokToolCapability", () => {
  const active = resolveActiveToolMap({ status: "absent", path: undefined })

  it("denies unmapped tools on read-only and scoped-write profiles", () => {
    expect(evaluateGrokToolCapability(active, "common-explorer", "GrokUnknownTool", {}, ctx()).effect).toBe("deny")
    expect(evaluateGrokToolCapability(active, "author-writer-junior", "GrokUnknownTool", {}, ctx()).effect).toBe("deny")
  })

  it("allows unmapped tools on a full-write profile (LLM-error guardrail, not a sandbox)", () => {
    expect(evaluateGrokToolCapability(active, "code-engineer-junior", "GrokUnknownTool", {}, ctx()).effect).toBe("allow")
  })

  it("maps the Read tool with the verified file_path field", () => {
    const evaluation = evaluateGrokToolCapability(
      active,
      "common-explorer",
      "Read",
      { file_path: "src/a.ts" },
      ctx(),
    )
    expect(evaluation.effect).toBe("allow")
    expect(evaluation.reason).toContain("read")
  })

  it("maps Shell so the shell deny rules apply with the command field", () => {
    // read-only seat: shell baseline deny
    expect(evaluateGrokToolCapability(active, "common-explorer", "Shell", { command: "ls" }, ctx()).effect).toBe("deny")
    // engineer seat: ordinary commands allow, forbidden shell commands deny
    expect(evaluateGrokToolCapability(active, "code-engineer-junior", "Shell", { command: "bun test" }, ctx()).effect).toBe(
      "allow",
    )
    expect(
      evaluateGrokToolCapability(active, "code-engineer-junior", "Shell", { command: "git reset --hard" }, ctx()).effect,
    ).toBe("deny")
  })

  it("maps Write/Edit onto the edit action with the file_path field", () => {
    expect(
      evaluateGrokToolCapability(active, "author-writer-junior", "Write", { file_path: "userdoc/guide.md" }, ctx()).effect,
    ).toBe("allow")
    expect(
      evaluateGrokToolCapability(active, "author-writer-junior", "Write", { file_path: "src/a.ts" }, ctx()).effect,
    ).toBe("deny")
    expect(
      evaluateGrokToolCapability(active, "common-explorer", "Edit", { file_path: "src/a.ts" }, ctx()).effect,
    ).toBe("deny")
  })

  it("maps the Task surface onto the subagent action", () => {
    expect(evaluateGrokToolCapability(active, "common-explorer", "Task", { prompt: "explore" }, ctx()).effect).toBe("deny")
    expect(evaluateGrokToolCapability(active, "tech-lead", "Task", { prompt: "dispatch" }, ctx()).effect).toBe("allow")
  })

  it("resolves the MCP wildcard onto the janus-memory capability family", () => {
    const evaluation = evaluateGrokToolCapability(
      active,
      "janus",
      "mcp__janus-memory__search",
      { query: "test" },
      ctx(),
    )
    expect(evaluation.reason).toContain("janus-memory")
  })

  it("pins the live Cursor built-in entries and the optionalPatternField schema flag", () => {
    expect(GROK_BUILTIN_TOOL_MAP.Grep).toEqual({ action: "read", patternField: "file_path", optionalPatternField: true })
    expect(GROK_BUILTIN_TOOL_MAP.WebSearch).toEqual({ action: "websearch" })
    expect(GROK_BUILTIN_TOOL_MAP["mcp__user-janus-memory__*"]).toEqual({ action: "janus-memory_*" })
    expect(Object.hasOwn(GROK_BUILTIN_TOOL_MAP, "Glob")).toBe(false)
    expect(GrokToolMapFileSchema.safeParse({ X: { action: "read", optionalPatternField: true } }).success).toBe(true)
    expect(GrokToolMapFileSchema.safeParse({ X: { action: "read", optionalPatternField: "yes" } }).success).toBe(false)
    expect(GrokToolMapFileSchema.safeParse({ X: { action: "read", optionalPatternFields: ["a"] } }).success).toBe(false)
  })

  it("optionalPatternField only relaxes an ABSENT field; required fields stay fail-closed", () => {
    expect(evaluateGrokToolCapability(active, "common-explorer", "Grep", { pattern: "x" }, ctx()).effect).toBe("allow")
    expect(evaluateGrokToolCapability(active, "common-explorer", "Grep", { file_path: 42 }, ctx()).effect).toBe("deny")
    expect(evaluateGrokToolCapability(active, "common-explorer", "Grep", { file_path: "" }, ctx()).effect).toBe("deny")
    expect(evaluateGrokToolCapability(active, "common-explorer", "Read", {}, ctx()).effect).toBe("deny")
  })

  it("denies fail-closed when a mapped patternField yields no string (deny rules stay armed)", () => {
    // The Shell field key is inferred; with `{}` or a non-string `command` an
    // `*` fallback would allow `git reset --hard` etc. It must deny instead.
    const empty = evaluateGrokToolCapability(active, "code-engineer-junior", "Shell", {}, ctx())
    expect(empty.effect).toBe("deny")
    expect(empty.reason).toContain("fail-closed")
    expect(
      evaluateGrokToolCapability(active, "code-engineer-junior", "Shell", { command: 42 }, ctx()).effect,
    ).toBe("deny")
    // The forbidden command set is NOT consulted (the mapping, not the command, failed)...
    expect(empty.reason).not.toContain("git reset")
    // ...so the reason points at the Two-Way fix path.
    expect(empty.reason).toContain("grok-tool-map.json")
    // read-only seats deny too, and a user-mapped entry with a wrong field is not exempt
    expect(evaluateGrokToolCapability(active, "common-explorer", "Read", { wrong_key: "x" }, ctx()).effect).toBe("deny")
  })

  it("still evaluates normally when a mapped patternField resolves", () => {
    expect(evaluateGrokToolCapability(active, "code-engineer-junior", "Shell", { command: "bun test" }, ctx()).effect).toBe(
      "allow",
    )
    expect(
      evaluateGrokToolCapability(active, "code-engineer-junior", "Shell", { command: "git reset --hard" }, ctx()).effect,
    ).toBe("deny")
  })

  it("applies a static pattern override", () => {
    // The static target wins over whatever tool_input carries.
    const allowed = { ...active, Clipboard: { action: "edit", pattern: "userdoc/guide.md" } }
    expect(
      evaluateGrokToolCapability(allowed, "author-writer-junior", "Clipboard", { file_path: "src/a.ts" }, ctx()).effect,
    ).toBe("allow")
    const denied = { ...active, Clipboard: { action: "edit", pattern: "src/a.ts" } }
    expect(
      evaluateGrokToolCapability(denied, "author-writer-junior", "Clipboard", { file_path: "userdoc/guide.md" }, ctx())
        .effect,
    ).toBe("deny")
  })
})

describe("GrokToolMapFileSchema", () => {
  it("accepts the seeded shape and rejects unknown entry keys", () => {
    expect(GrokToolMapFileSchema.safeParse({ Shell: { action: "shell", patternField: "cmd" } }).success).toBe(true)
    expect(GrokToolMapFileSchema.safeParse({ Shell: { action: "shell", frob: true } }).success).toBe(false)
    expect(GrokToolMapFileSchema.safeParse({ Shell: { action: "" } }).success).toBe(false)
  })
})
