import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CONFIG_COMMAND_PREFIX,
  INSTALLED_COMMAND_PREFIXES,
  MEMORY_COMMAND_PREFIX,
  MODELS_COMMAND_PREFIX,
  installConfigCommand,
  installMemoryCommands,
  installModelsCommand,
  pruneRetiredCommands,
} from "./command-installer.ts"
import { resolveAsset } from "@janus-agent/agent-runtime"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })))
})

async function tempConfigDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "consultation-cmd-"))
  directories.push(dir)
  return dir
}

function envFor(configDir: string): NodeJS.ProcessEnv {
  return { OPENCODE_CONFIG_DIR: configDir }
}

describe("installMemoryCommands", () => {
  test("writes the janus-memory command with the resolved CLI path and subcommand dispatch", async () => {
    // given
    const configDir = await tempConfigDir()
    // when
    await installMemoryCommands(envFor(configDir))
    const file = await readFile(join(configDir, "commands", `${MEMORY_COMMAND_PREFIX}.md`), "utf8")
    // then
    expect(file).toContain("description:")
    expect(file).toContain("memory_recall")
    expect(file).toContain("memory_expand")
    expect(file).toContain("memory_manage")
    expect(file).toContain("操作提示")
    expect(file).toContain("retire")
    expect(file).toContain("forget")
    expect(file).toContain("itemId")
    expect(file).toContain("删 2，4，5")
    expect(file).toContain("删 4~9")
    expect(file).toContain("留 5，7")
    expect(file).toContain("global user memory")
    expect(file).not.toContain("per-project")
    expect(file).not.toContain("current project")
  })

  test("is idempotent: a second call leaves the file unchanged", async () => {
    // given
    const configDir = await tempConfigDir()
    await installMemoryCommands(envFor(configDir))
    const first = await readFile(join(configDir, "commands", `${MEMORY_COMMAND_PREFIX}.md`), "utf8")
    // when
    await installMemoryCommands(envFor(configDir))
    const second = await readFile(join(configDir, "commands", `${MEMORY_COMMAND_PREFIX}.md`), "utf8")
    // then
    expect(second).toBe(first)
  })

  test("does not overwrite a user-modified command file", async () => {
    // given
    const configDir = await tempConfigDir()
    const commandsDir = join(configDir, "commands")
    await mkdir(commandsDir, { recursive: true })
    const target = join(commandsDir, `${MEMORY_COMMAND_PREFIX}.md`)
    await writeFile(target, "<!-- user-modified -->\ncustom", "utf8")
    // when
    await installMemoryCommands(envFor(configDir))
    const after = await readFile(target, "utf8")
    // then
    expect(after).toBe("<!-- user-modified -->\ncustom")
  })

  function tmpResidue(entries: string[]): string[] {
    return entries.filter((entry) => entry.endsWith(".tmp"))
  }

  test("16 concurrent installs into one fresh config dir all resolve with exact content and zero temp residue", async () => {
    // given: a reference install to pin the in-code expected content byte-exact
    const referenceDir = await tempConfigDir()
    await installMemoryCommands(envFor(referenceDir))
    const expected = await readFile(
      join(referenceDir, "commands", `${MEMORY_COMMAND_PREFIX}.md`),
      "utf8",
    )
    // when: 16 concurrent installs into one fresh config dir
    const configDir = await tempConfigDir()
    const results = await Promise.allSettled(
      Array.from({ length: 16 }, () => installMemoryCommands(envFor(configDir))),
    )
    // then
    for (const result of results) expect(result.status).toBe("fulfilled")
    const file = await readFile(join(configDir, "commands", `${MEMORY_COMMAND_PREFIX}.md`), "utf8")
    expect(file).toBe(expected)
    const residue = tmpResidue(await readdir(join(configDir, "commands")))
    expect(residue).toEqual([])
  })

  test("rejects and cleans up its temp when the target path is a non-empty directory", async () => {
    // given: the target path is a non-empty directory — the target readFile
    // error is swallowed, the temp write succeeds, and the rename fails
    const configDir = await tempConfigDir()
    const target = join(configDir, "commands", `${MEMORY_COMMAND_PREFIX}.md`)
    await mkdir(join(target, "occupied"), { recursive: true })
    // when
    let rejected: unknown
    try {
      await installMemoryCommands(envFor(configDir))
    } catch (error) {
      rejected = error
    }
    // then
    expect(rejected).toBeDefined()
    const residue = tmpResidue(await readdir(join(configDir, "commands")))
    expect(residue).toEqual([])
  })
})

describe("installModelsCommand", () => {
  test("writes the shipped janus-models command and leaves the frontmatter unpinned", async () => {
    // given
    const configDir = await tempConfigDir()
    // when
    await installModelsCommand(envFor(configDir))
    const file = await readFile(join(configDir, "commands", `${MODELS_COMMAND_PREFIX}.md`), "utf8")
    const asset = await readFile(resolveAsset("commands/janus-models.md"), "utf8")
    // then
    expect(file).toBe(asset)
    expect(file).toContain("Inventory")
    expect(file).toContain("Model evaluation")
    expect(file).toContain("Prompt evaluation")
    expect(file).toContain("Combined recommendation")
    expect(file).toContain("Execute changes")
    expect(file).toContain("盘点")
    expect(file).toContain("评估")
    expect(file).toContain("model_prompts")
    expect(file).toContain("Write only to the user-level Janus config; overwrite existing values and add missing keys.")
    expect(file).not.toContain("中文输出")
    const frontmatter = file.split("---")[1] ?? ""
    expect(frontmatter).not.toContain("agent:")
  })

  test("is idempotent: a second call leaves the file unchanged", async () => {
    // given
    const configDir = await tempConfigDir()
    await installModelsCommand(envFor(configDir))
    const first = await readFile(join(configDir, "commands", `${MODELS_COMMAND_PREFIX}.md`), "utf8")
    // when
    await installModelsCommand(envFor(configDir))
    const second = await readFile(join(configDir, "commands", `${MODELS_COMMAND_PREFIX}.md`), "utf8")
    // then
    expect(second).toBe(first)
  })

  test("does not overwrite a user-modified command file", async () => {
    // given
    const configDir = await tempConfigDir()
    const commandsDir = join(configDir, "commands")
    await mkdir(commandsDir, { recursive: true })
    const target = join(commandsDir, `${MODELS_COMMAND_PREFIX}.md`)
    await writeFile(target, "<!-- user-modified -->\ncustom", "utf8")
    // when
    await installModelsCommand(envFor(configDir))
    const after = await readFile(target, "utf8")
    // then
    expect(after).toBe("<!-- user-modified -->\ncustom")
  })
})

describe("pruneRetiredCommands", () => {
  async function stageCommand(configDir: string, name: string, content: string): Promise<string> {
    const commandsDir = join(configDir, "commands")
    await mkdir(commandsDir, { recursive: true })
    const target = join(commandsDir, name)
    await writeFile(target, content, "utf8")
    return target
  }

  const retiredProbeContent = `---
description: retired janus command probe
---

Run the CLI at $XDG_DATA_HOME/janus-agent/legacy-tool.
`

  test("removes a fingerprint-bearing retired janus command that is not user-modified", async () => {
    // given
    const configDir = await tempConfigDir()
    const probe = await stageCommand(configDir, "janus-retired-probe.md", retiredProbeContent)
    // when
    await pruneRetiredCommands(envFor(configDir))
    // then
    expect(existsSync(probe)).toBe(false)
  })

  test("keeps a janus command the user modified", async () => {
    // given
    const configDir = await tempConfigDir()
    const target = await stageCommand(
      configDir,
      "janus-retired-probe.md",
      `<!-- user-modified -->\n${retiredProbeContent}`,
    )
    // when
    await pruneRetiredCommands(envFor(configDir))
    // then
    expect(existsSync(target)).toBe(true)
  })

  test("keeps a janus command without the janus data-root fingerprint", async () => {
    // given
    const configDir = await tempConfigDir()
    const target = await stageCommand(
      configDir,
      "janus-retired-probe.md",
      "---\ndescription: my own janus-named command\n---\n\nNo janus data paths here.\n",
    )
    // when
    await pruneRetiredCommands(envFor(configDir))
    // then
    expect(existsSync(target)).toBe(true)
  })

  test("never considers a non-janus command file", async () => {
    // given
    const configDir = await tempConfigDir()
    const target = await stageCommand(
      configDir,
      "my-command.md",
      `Fingerprint-looking text: $XDG_DATA_HOME/janus-agent/`,
    )
    // when
    await pruneRetiredCommands(envFor(configDir))
    // then
    expect(existsSync(target)).toBe(true)
  })

  test("never touches the currently installed commands", async () => {
    // given
    const configDir = await tempConfigDir()
    for (const prefix of INSTALLED_COMMAND_PREFIXES) {
      await stageCommand(configDir, `${prefix}.md`, `fingerprint $XDG_DATA_HOME/janus-agent/ ${prefix}`)
    }
    // when
    await pruneRetiredCommands(envFor(configDir))
    // then
    for (const prefix of INSTALLED_COMMAND_PREFIXES) {
      expect(existsSync(join(configDir, "commands", `${prefix}.md`))).toBe(true)
    }
  })

  test("returns silently when the commands directory does not exist", async () => {
    // given
    const configDir = await tempConfigDir()
    // when
    await pruneRetiredCommands(envFor(configDir))
    // then
    expect(existsSync(join(configDir, "commands"))).toBe(false)
  })
})

describe("installConfigCommand", () => {
  test("writes the shipped janus-config command driving the janus_config tool", async () => {
    // given
    const configDir = await tempConfigDir()
    // when
    await installConfigCommand(envFor(configDir))
    const file = await readFile(join(configDir, "commands", `${CONFIG_COMMAND_PREFIX}.md`), "utf8")
    const asset = await readFile(resolveAsset("commands/janus-config.md"), "utf8")
    // then
    expect(file).toBe(asset)
    expect(file).toContain("`janus_config`")
    expect(file).toContain("without** `apply`")
    expect(file).toContain("apply: true")
    expect(file).toContain("/janus-models")
    expect(file).toContain("Never edit the janus per-client config (`opencode.jsonc`")
    expect(file).toContain("OpenCode's `auth.json`")
    expect(file).toContain("## Provider keys (group 10)")
    expect(file).toContain("`janus_provider_keys`")
    expect(file).toContain("**in full and in order**")
    expect(file).toContain("do not pass it to any tool")
    const frontmatter = file.split("---")[1] ?? ""
    expect(frontmatter).not.toContain("agent:")
  })

  test("does not overwrite a user-modified command file", async () => {
    // given
    const configDir = await tempConfigDir()
    const commandsDir = join(configDir, "commands")
    await mkdir(commandsDir, { recursive: true })
    const target = join(commandsDir, `${CONFIG_COMMAND_PREFIX}.md`)
    await writeFile(target, "<!-- user-modified -->\ncustom", "utf8")
    // when
    await installConfigCommand(envFor(configDir))
    // then
    expect(await readFile(target, "utf8")).toBe("<!-- user-modified -->\ncustom")
  })
})
