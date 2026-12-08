import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { MODEL_DEFAULTS } from "./plugin-config.ts"

/**
 * Package isolation fitness function (Scenario 1): every source file and the
 * package manifest of `@janus-agent/agent-runtime` must stay free of host
 * coupling. Comments count as coupling signals, so the scan runs over raw
 * file text.
 *
 * Exceptions are data-scoped, never blanket ignores: a scanned text is first
 * stripped of the exact shipped data literals below (the model-ID strings
 * imported from MODEL_DEFAULTS, the runtime-binding
 * `hostLabel` default parameter **as the quoted literal** so the bare host
 * label and any `packages/<host>` path form stay fully scannable, and
 * declared user-facing hint strings), and the remaining text must contain
 * none of the forbidden tokens.
 */

// The tokens are assembled from fragments so this file's own source never
// contains a forbidden token itself.
const AT = String.fromCharCode(64) // "@"

// Host-vocabulary coupling tokens (design M7 / QS4): the Phase-2 host set the
// fitness function must catch. Assembled from fragments so this file's own
// source never contains a forbidden token, and never colliding with the
// shipped model ids (e.g. a `grok-4.7` model id shares no fragment here).
const HOST_VOCABULARY_TOKENS: readonly string[] = [
  ".cursor" + "-plugin", // cursor host plugin entry name
  ".cursor" + "/", // cursor plugin config directory
  "grok-build" + "-adapter", // grok host adapter package name
  "CURSOR_" + "PLUGIN_ROOT", // cursor plugin root env variable
  "vscode" + ".cursor", // vscode cursor extension scope
  "grok-build" + ".jsonc", // grok host config file name
]

const FORBIDDEN_TOKENS: readonly string[] = [
  AT + "opencode/", // scoped package import of the host
  AT + "opencode-ai/", // host plugin SDK import
  "packages/opencode-ada" + "pter", // adapter source path
  "opencode." + "json", // host config file name
  "auth." + "json", // host credentials file name
  "resolveOpencodeConfig" + "Dir", // host config resolver
  "noRe" + "ply", // host protocol shim
  "syn" + "thetic", // host protocol shim
  "/per" + "mission", // host route path
  "/api/ses" + "sion", // host route path
  ...HOST_VOCABULARY_TOKENS,
]

// Shipped model-ID strings: the only place host-adjacent provider names may
// appear inside the package.
const MODEL_ID_EXCEPTIONS: readonly string[] = [...Object.values(MODEL_DEFAULTS)]

// The default `hostLabel` parameter of the runtime-binding header builder,
// exempted only in its quoted literal form; an unquoted host label (for
// example inside a repo path) is never stripped.
const HOST_LABEL_EXCEPTIONS: readonly string[] = [`"opencode-ada` + `pter"`]

// User-facing hint strings that must mention the host by name. Empty today;
// add exact literals here when a hint legitimately names the host.
const USER_FACING_HINT_EXCEPTIONS: readonly string[] = []

const EXEMPT_LITERALS: readonly string[] = [
  ...new Set([...MODEL_ID_EXCEPTIONS, ...HOST_LABEL_EXCEPTIONS, ...USER_FACING_HINT_EXCEPTIONS]),
]
  .filter((literal) => literal.length > 0)
  // Longest first, so a short model ID cannot partially split a longer one.
  .sort((a, b) => b.length - a.length)

function stripExempts(text: string): string {
  let out = text
  for (const literal of EXEMPT_LITERALS) out = out.split(literal).join(" ")
  return out
}

/** Scan already-exempt-stripped text and report one entry per token found. */
function scanStripped(text: string): string[] {
  const hits: string[] = []
  for (const token of FORBIDDEN_TOKENS) {
    let from = 0
    for (;;) {
      const index = text.indexOf(token, from)
      if (index === -1) break
      const line = text.slice(0, index).split("\n").length
      hits.push(`${token} (near line ${line})`)
      from = index + 1
    }
  }
  return hits
}

/** The full scanner: strip the data-scoped exemptions, then scan. */
function scanText(text: string): string[] {
  return scanStripped(stripExempts(text))
}

/**
 * Recursively walk `root` collecting every `.ts` file, including files in
 * nested directories, so a future `src/<subdir>/**` module cannot hide from
 * the scan.
 */
function listSourceFiles(root: string = import.meta.dir): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith(".ts")) files.push(path)
    }
  }
  walk(root)
  return files.sort()
}

describe("agent-runtime package isolation (Scenario 1 fitness function)", () => {
  const files = [...listSourceFiles(), join(import.meta.dir, "..", "package.json")]

  it("scans the manifest and at least the known moved modules", () => {
    const names = files.map((file) => file.split("/").pop() ?? file)
    for (const expected of [
      "package.json",
      "plugin-config.ts",
      "config-catalog.ts",
      "config-editor.ts",
      "config-service.ts",
      "asset-paths.ts",
      "namespace.ts",
      "jsonc.ts",
      "prompt-assembly.ts",
      "dispatch-contract.ts",
      "dispatch-errors.ts",
      "dispatch-classifier.ts",
      "dispatch-observer.ts",
      "dispatch-helpers.ts",
      "dispatch-journal.ts",
      "dispatch-journal-ops.ts",
      "dispatch-journal-binding.ts",
      "dispatch-mutex.ts",
      "dispatch-review-report.ts",
      "dispatch-protocol.ts",
      "pending-ask-registry.ts",
      "dispatch-cancel.ts",
      "dispatch-attempt.ts",
      "dispatch-lifecycle.ts",
      "dispatch-test-fixtures.ts",
      "dispatch-guard.ts",
      "dispatch-handlers.ts",
      "dispatch-handlers.test.ts",
      "pending-ask-registry.test.ts",
      "dispatch-observer-ask.test.ts",
    ]) {
      expect(names).toContain(expected)
    }
  })

  // Negative self-checks: prove the scanner catches real violations despite
  // the exemption stripping. probe inputs are assembled from fragments so
  // this file's own source stays scannable.
  describe("scanner self-checks (violations must be flagged)", () => {
    it("flags a packages/<host> source path (Scenario 1 regression guard)", () => {
      const probe = `import x from "packages/opencode-ada` + `pter/src/index.ts"`
      expect(scanText(probe)).toEqual([
        `${"packages/opencode-ada"}${"pter"} (near line 1)`,
      ])
    })

    it("flags a repeated violation on a later line", () => {
      const probe = `const ok = 1\nconst path = "packages/opencode-ada` + `pter"`
      expect(scanText(probe)).toEqual([
        `${"packages/opencode-ada"}${"pter"} (near line 2)`,
      ])
    })

    it("allows the bare unquoted host label (it is not a forbidden token)", () => {
      const probe = `const label = opencode-ada` + `pter`
      expect(scanText(probe)).toEqual([])
    })

    it("flags the host plugin SDK import", () => {
      const probe = `import { tool } from "${AT}opencode-ai/plugin"`
      expect(scanText(probe).length).toBe(1)
    })

    it("still exempts the quoted hostLabel default parameter", () => {
      const probe = `function header(hostLabel: string = "opencode-ada` + `pter") {}`
      expect(scanText(probe)).toEqual([])
    })

    it("keeps the hostLabel exemption exact-scoped: a host path beside the quoted literal still flags", () => {
      const probe = [
        `const hostLabel = "opencode-ada` + `pter"`,
        `const asset = "packages/opencode-ada` + `pter/assets/x.md"`,
      ].join("\n")
      expect(scanText(probe)).toEqual([
        `${"packages/opencode-ada"}${"pter"} (near line 2)`,
      ])
    })

    it("flags a host SDK import that would otherwise ride inside prompt-assembly.ts", () => {
      const probe = `import { tool } from "${AT}opencode-ai/plugin"\nconst hostLabel = "opencode-ada` + `pter"`
      expect(scanText(probe)).toEqual([`${AT + "opencode-ai/"} (near line 1)`])
    })

    it("flags every host-vocabulary token on a violating probe", () => {
      for (const token of HOST_VOCABULARY_TOKENS) {
        const probe = `const value = ${JSON.stringify(token)}`
        expect(scanText(probe)).toEqual([`${token} (near line 1)`])
      }
    })

    it("keeps the current tree clean of the host-vocabulary tokens", () => {
      const combined = files.map((file) => readFileSync(file, "utf8")).join("\n")
      for (const token of HOST_VOCABULARY_TOKENS) {
        expect(combined.includes(token)).toBe(false)
      }
    })
  })

  describe("recursive source walk", () => {
    it("collects .ts files from nested directories (and only .ts files)", () => {
      const base = join(tmpdir(), "opencode")
      mkdirSync(base, { recursive: true })
      const root = mkdtempSync(join(base, "iso-walk-"))
      try {
        mkdirSync(join(root, "a", "b", "c"), { recursive: true })
        writeFileSync(join(root, "top.ts"), "export const x = 1\n")
        writeFileSync(join(root, "a", "b", "deep.ts"), "export const y = 2\n")
        writeFileSync(join(root, "a", "b", "c", "deeper.ts"), "export const z = 3\n")
        writeFileSync(join(root, "a", "b", "notes.md"), "not source\n")
        expect(listSourceFiles(root)).toEqual([
          join(root, "a", "b", "c", "deeper.ts"),
          join(root, "a", "b", "deep.ts"),
          join(root, "top.ts"),
        ])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  for (const file of files) {
    it(`stays host-neutral: ${file.split("/").slice(-2).join("/")}`, () => {
      expect(scanText(readFileSync(file, "utf8"))).toEqual([])
    })
  }
})
