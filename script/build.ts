#!/usr/bin/env bun
// Build script: bundles the OpenCode adapter and the memory MCP server into dist/.
//
// Run: bun run build  (wired in root package.json as "build": "bun run script/build.ts")
//
// Entrypoints:
//   packages/opencode-adapter/src/index.ts -> dist/index.js
//   packages/memory-mcp/src/server.ts     -> dist/memory-mcp-server.js (optional)
//   packages/opencode-adapter/src/provider-keys-cli.ts -> dist/janus-keys.js
//   packages/grok-build-adapter/src/config-cli.ts -> dist/janus-config.js
//   packages/grok-build-adapter/src/context-cli.ts -> dist/janus-context.js
//   packages/grok-build-adapter/src/cli.ts -> dist/janus-grok.js
//   packages/grok-build-adapter/src/hook-runner.ts -> dist/grok-hook-runner.js
//   script/uninstall-local.ts -> dist/janus-uninstall.js
//   packages/agent-runtime/src/milestone-cli.ts -> dist/janus-milestone.js
//
// The memory-mcp entry is optional: if its source file does not exist yet, the
// script prints a warning and continues, so the script is correct both before
// and after the memory-mcp package is implemented.

import { existsSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

import { writeSkillFiles } from "./gen-skill.ts"

const REPO_ROOT = join(import.meta.dir, "..")
const DIST_DIR = join(REPO_ROOT, "dist")
// Installed artifacts ship without node_modules, so keep this empty:
// an external import here breaks a packaged install.
const EXTERNAL: string[] = []

interface BuildJob {
  readonly entrypoint: string
  readonly outfile: string
  readonly required: boolean
  readonly naming?: string
}

const jobs: BuildJob[] = [
  {
    entrypoint: join(REPO_ROOT, "packages/opencode-adapter/src/index.ts"),
    outfile: join(DIST_DIR, "index.js"),
    required: true,
  },
  {
    entrypoint: join(REPO_ROOT, "packages/memory-mcp/src/server.ts"),
    outfile: join(DIST_DIR, "memory-mcp-server.js"),
    required: false,
    naming: "memory-mcp-server.js",
  },
  {
    entrypoint: join(REPO_ROOT, "packages/opencode-adapter/src/provider-keys-cli.ts"),
    outfile: join(DIST_DIR, "janus-keys.js"),
    required: true,
    naming: "janus-keys.js",
  },
  // The Grok Build adapter bundles are required: a bad entrypoint must fail the
  // build instead of surfacing later as a missing bundle.
  {
    entrypoint: join(REPO_ROOT, "packages/grok-build-adapter/src/config-cli.ts"),
    outfile: join(DIST_DIR, "janus-config.js"),
    required: true,
    naming: "janus-config.js",
  },
  {
    entrypoint: join(REPO_ROOT, "packages/grok-build-adapter/src/context-cli.ts"),
    outfile: join(DIST_DIR, "janus-context.js"),
    required: true,
    naming: "janus-context.js",
  },
  {
    entrypoint: join(REPO_ROOT, "packages/grok-build-adapter/src/cli.ts"),
    outfile: join(DIST_DIR, "janus-grok.js"),
    required: true,
    naming: "janus-grok.js",
  },
  {
    entrypoint: join(REPO_ROOT, "packages/grok-build-adapter/src/hook-runner.ts"),
    outfile: join(DIST_DIR, "grok-hook-runner.js"),
    required: true,
    naming: "grok-hook-runner.js",
  },
  // The installed `bin/janus-uninstall` shim execs this bundle.
  {
    entrypoint: join(REPO_ROOT, "script/uninstall-local.ts"),
    outfile: join(DIST_DIR, "janus-uninstall.js"),
    required: true,
    naming: "janus-uninstall.js",
  },
  // The installed `bin/janus-milestone` shim execs this bundle.
  {
    entrypoint: join(REPO_ROOT, "packages/agent-runtime/src/milestone-cli.ts"),
    outfile: join(DIST_DIR, "janus-milestone.js"),
    required: true,
    naming: "janus-milestone.js",
  },
]

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

async function runJob(job: BuildJob): Promise<boolean> {
  if (!existsSync(job.entrypoint)) {
    if (job.required) {
      console.error(`ERROR: required entrypoint not found: ${job.entrypoint}`)
      return false
    }
    console.warn(`WARNING: optional entrypoint not found, skipping: ${job.entrypoint}`)
    console.warn(`         (the memory-mcp server is built in a separate task)`)
    return true
  }

  console.log(`Building: ${job.entrypoint}`)
  const result = await Bun.build({
    entrypoints: [job.entrypoint],
    outdir: DIST_DIR,
    target: "bun",
    format: "esm",
    external: EXTERNAL,
    naming: job.naming,
  })

  if (!result.success) {
    console.error(`FAIL: build failed for ${job.entrypoint}`)
    for (const log of result.logs) {
      console.error(`  ${log}`)
    }
    return false
  }

  // Ensure the artifact lands at the intended outfile path. Bun.build derives
  // the output name from the entry basename by default; if a naming override did
  // not produce the exact intended filename, rename the single output.
  if (!existsSync(job.outfile)) {
    const outputs = result.outputs
    if (outputs.length === 1) {
      const produced = outputs[0]
      if (produced !== undefined && produced.path !== job.outfile) {
        renameSync(produced.path, job.outfile)
      }
    }
  }

  if (!existsSync(job.outfile)) {
    console.error(`FAIL: expected artifact not found at ${job.outfile}`)
    return false
  }

  const size = statSync(job.outfile).size
  console.log(`  artifact: ${job.outfile} (${formatBytes(size)})`)
  return true
}

async function main(): Promise<void> {
  console.log(`dist dir: ${DIST_DIR}`)
  // Regenerate the shipped skills from skill-src before bundling so an
  // installed build can never carry a stale SKILL.md.
  const skillPaths = await writeSkillFiles()
  for (const skillPath of skillPaths) console.log(`generated skill: ${skillPath}`)
  let ok = true
  for (const job of jobs) {
    const success = await runJob(job)
    if (!success) {
      ok = false
    }
  }
  if (!ok) {
    console.error("Build completed with failures.")
    process.exit(1)
  }
  console.log("Build completed successfully.")
}

await main()
