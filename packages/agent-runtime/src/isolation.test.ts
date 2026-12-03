import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { MODEL_DEFAULTS, TIER_MODEL_DEFAULTS } from "./plugin-config.ts"

/**
 * Package isolation fitness function (Scenario 1): every source file and the
 * package manifest of `@janus-agent/agent-runtime` must stay free of host
 * coupling. Comments count as coupling signals, so the scan runs over raw
 * file text.
 *
 * Exceptions are data-scoped, never blanket ignores: a scanned text is first
 * stripped of the exact shipped data literals below (the model-ID strings
 * imported from MODEL_DEFAULTS / TIER_MODEL_DEFAULTS, the runtime-binding
 * `hostLabel` default parameter **as the quoted literal** so the bare host
 * label and any `packages/<host>` path form stay fully scannable, and
 * declared user-facing hint strings), and the remaining text must contain
 * none of the forbidden tokens.
 */

// The tokens are assembled from fragments so this file's own source never
// contains a forbidden token itself.
const AT = String.fromCharCode(64) // "@"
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
]

// Shipped model-ID strings: the only place host-adjacent provider names may
// appear inside the package.
const MODEL_ID_EXCEPTIONS: readonly string[] = [
  ...Object.values(MODEL_DEFAULTS),
  ...Object.values(TIER_MODEL_DEFAULTS).flatMap((tier) => Object.values(tier ?? {})),
]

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

function listSourceFiles(): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (name.endsWith(".ts")) files.push(path)
    }
  }
  walk(import.meta.dir)
  return files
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
  })

  for (const file of files) {
    it(`stays host-neutral: ${file.split("/").slice(-2).join("/")}`, () => {
      expect(scanText(readFileSync(file, "utf8"))).toEqual([])
    })
  }
})
