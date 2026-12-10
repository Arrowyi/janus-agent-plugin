import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { runContextCli, readJanusContext, renderJanusContext, type ContextCliDeps, type JanusContext } from "./context-cli.ts"
import { buildGrokJobSpec } from "./hook-journal.ts"
import { createHookTestEnv, type HookTestEnv } from "./hook-test-support.ts"

const NOW = 1_800_000_000_000

let fixtures: HookTestEnv[] = []
afterEach(() => {
  for (const h of fixtures) h.cleanup()
  fixtures = []
})

function make(): { h: HookTestEnv; deps: ContextCliDeps; out: string[]; err: string[] } {
  const h = createHookTestEnv()
  fixtures.push(h)
  const out: string[] = []
  const err: string[] = []
  return { h, out, err, deps: { env: h.env, now: () => NOW, out: (t) => out.push(t), err: (t) => err.push(t) } }
}

/** Every file and directory under `dir` with its size and mtime. */
function snapshot(dir: string): string[] {
  const entries: string[] = []
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const info = statSync(path)
      entries.push(`${relative(dir, path)}|${info.isDirectory() ? "d" : info.size}|${info.mtimeMs}`)
      if (info.isDirectory()) walk(path)
    }
  }
  walk(dir)
  return entries
}

function seedState(h: HookTestEnv): void {
  const dataRoot = join(h.env.XDG_DATA_HOME as string, "janus-agent")
  const design = join(dataRoot, "design", h.projectID, "feature-x")
  mkdirSync(design, { recursive: true })
  writeFileSync(join(design, "design.md"), "# design\n", "utf8")
  writeFileSync(join(design, "plan.md"), "# plan\n", "utf8")
  writeFileSync(join(design, "notes.txt"), "ignored\n", "utf8")
  const briefs = join(dataRoot, "author", h.projectID)
  mkdirSync(join(briefs, "doc-1"), { recursive: true })
  const ledgers = join(dataRoot, "ledger", h.projectID)
  mkdirSync(ledgers, { recursive: true })
  writeFileSync(join(ledgers, "consult-1.json"), "{}\n", "utf8")

  const journal = join(h.journalRoot, h.projectID)
  mkdirSync(journal, { recursive: true })
  const root = buildGrokJobSpec({
    jobID: "agent-uuid-1",
    role: "code-engineer-junior",
    agentName: "janus-agent-code-engineer-junior",
    model: "glm-5.3-flash",
    prompt: "do it",
    parentID: "agent-uuid-1",
    directory: h.workspace,
    createdAt: NOW - 1000,
  })
  writeFileSync(join(journal, "agent-uuid-1.jsonl"), `${JSON.stringify(root)}\n`, "utf8")
  writeFileSync(join(journal, "broken.jsonl"), "not json\n", "utf8")
  writeFileSync(join(journal, "agent-uuid-9.jsonl.tmp.123"), "temp\n", "utf8")
  mkdirSync(join(h.activeRoot, h.projectID), { recursive: true })
  writeFileSync(join(h.activeRoot, h.projectID, "a.json"), "{}", "utf8")
}

describe("janus-context", () => {
  it("lists design records, briefs, ledgers and journal roots for the workspace", async () => {
    const { h } = make()
    seedState(h)
    const context = await readJanusContext(h.env, h.workspace)

    expect(context.projectId).toBe(h.projectID)
    expect(context.designRecords.exists).toBe(true)
    expect(context.designRecords.records.map((r) => r.designId)).toEqual(["feature-x"])
    expect(context.designRecords.records[0]?.files.map((f) => f.name)).toEqual(["design.md", "plan.md"])
    expect(context.authorBriefs.entries.map((e) => e.name)).toEqual(["doc-1"])
    expect(context.ledgers.entries.map((e) => e.name)).toEqual(["consult-1.json"])
    expect(context.liveCorrelations.count).toBe(1)

    const byId = new Map(context.journal.roots.map((r) => [r.agentId, r]))
    expect(byId.get("agent-uuid-1")).toMatchObject({
      role: "code-engineer-junior",
      model: "glm-5.3-flash",
      parentId: "agent-uuid-1",
      continued: false,
    })
    // An unreadable journal is listed without invented fields; temp files are skipped.
    expect(byId.get("broken")?.role).toBeUndefined()
    expect([...byId.keys()]).not.toContain("agent-uuid-9")
  })

  it("renders readable lines and --json output", async () => {
    const { h, deps, out } = make()
    seedState(h)
    expect(await runContextCli([h.workspace], deps)).toBe(0)
    const text = out.join("\n")
    expect(text).toContain(`Project id: ${h.projectID}`)
    expect(text).toContain("feature-x/")
    expect(text).toContain("design.md")
    expect(text).toContain("role=code-engineer-junior model=glm-5.3-flash")
    expect(text).toContain("Live launch correlations: 1")

    out.length = 0
    expect(await runContextCli([h.workspace, "--json"], deps)).toBe(0)
    const parsed = JSON.parse(out.join("\n")) as JanusContext
    expect(parsed.projectId).toBe(h.projectID)
    expect(renderJanusContext(parsed, NOW).length).toBeGreaterThan(5)
  })

  it("is PURE read-only: it changes nothing and creates no missing state directory", async () => {
    const { h, deps } = make()
    seedState(h)
    const before = snapshot(h.root)
    expect(await runContextCli([h.workspace], deps)).toBe(0)
    expect(await runContextCli([h.workspace, "--json"], deps)).toBe(0)
    expect(snapshot(h.root)).toEqual(before)

    // A workspace with no state at all: reported absent, nothing created.
    const bare = createHookTestEnv()
    fixtures.push(bare)
    const out: string[] = []
    const bareDeps: ContextCliDeps = { env: bare.env, now: () => NOW, out: (t) => out.push(t), err: () => undefined }
    const rootBefore = snapshot(bare.root)
    expect(await runContextCli([bare.workspace], bareDeps)).toBe(0)
    expect(out.join("\n")).toContain("— absent")
    expect(snapshot(bare.root)).toEqual(rootBefore)
    expect(() => statSync(bare.stateRoot)).toThrow()
  })

  it("imports no write-capable filesystem API", () => {
    const source = readFileSync(join(import.meta.dir, "context-cli.ts"), "utf8")
    const imports = source.match(/import \{[^}]*\} from "node:fs\/promises"/)?.[0] ?? ""
    expect(imports).toBe('import { readFile, readdir, stat } from "node:fs/promises"')
    expect(source).not.toMatch(/node:fs"/)
    expect(source).not.toMatch(/\b(writeFile|appendFile|mkdir|rmdir|unlink|rename|copyFile|createWriteStream)\b/)
  })

  it("rejects a missing directory, no argument, and extra arguments with exit 2", async () => {
    const { h, deps, err } = make()
    expect(await runContextCli([join(h.root, "nope")], deps)).toBe(2)
    expect(err.join("\n")).toContain("is not an existing directory")
    expect(await runContextCli([], deps)).toBe(2)
    expect(await runContextCli([h.workspace, h.root], deps)).toBe(2)
  })

  it("--help exits 0", async () => {
    const { deps, out } = make()
    expect(await runContextCli(["--help"], deps)).toBe(0)
    expect(out.join("\n")).toContain("janus-context")
  })
})
