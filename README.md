<!-- eng-doc-guard:managed -->
# janus-agent-plugin

Janus is a daily-driver agent family built as one shared local core with thin adapters (small host-specific layers) for two clients: [OpenCode](https://opencode.ai) and Grok Build (the agent runtime in the Cursor desktop app). Both clients get the same 19-agent family and the same global local memory. It brings three teams into one plugin: a consultation team for evidence and decisions, an R&D team for design and coding, and a documentation team for durable documents. `janus` is the default front desk, `simple` answers quick questions at low cost, and all three teams share one local memory. The table below lists every agent, its default model, and the seats each team uses.

## What you get

| Agent | Default model | What it does |
|-------|---------------|--------------|
| `janus` (primary/all) | `opencode-go/glm-5.3-flash` | Default front desk, not dispatchable. Handles general questions and light tasks, and routes: quick answers to `simple`, evidence to `consultant`, design to `architect` (you switch), coding, code comments, `AGENTS.md`, and ≤ 2-edit doc syncs to `tech-lead`, and substantive documentation to `author` (`janus_dispatch` with `role="author"`, or you switch). It may send a zero-persistent-change probe or spot test (a check that leaves no file changes behind) to `code-engineer-junior`. Does not do deep research, design, documentation, or heavy coding itself |
| `simple` (primary/all) | `opencode-go/deepseek-v4.1-flash` | Economical quick-answer leaf: facts, concepts, simple how-to. Never dispatches; escalates evidence to `consultant`, design to `architect`, coding to `tech-lead`, documents to `author` |
| `consultant` (primary) | `opencode-go/gemini-4-argon` | Consultation-team entry for five evidence modes: `select`, `verify`, `roadmap`, `research`, `guide`. Leads `common-explorer`, `consultant-analyst`, `consultant-critic`, and `consultant-auditor`; hands design to `architect` and documents to `author`; may dispatch `code-engineer-junior` for one-off executable probes |
| `architect` (primary) | `opencode-go/gemini-4-argon` | R&D-team design entry, not dispatchable. Runs brainstorming ⇄ convergence ⇄ system/module design; dispatches `common-explorer`, `solution-reviewer` (design pre-mortem: imagining how a design could fail before anything is built), `consultant-analyst`, `consultant-auditor`, and `simple` for evidence and review, `code-engineer-junior` for zero-persistent-change probes that confirm a design claim by running it, `tech-lead` to implement an accepted `design.md`, and `author` for substantive architecture/design documentation. It is the sole author of `design.md` — defining module scope, contracts, active principles, key flows, one-way doors, and observable acceptance criteria without locking mutable file lists — while `tech-lead` treats the record as 100% read-only |
| `tech-lead` (primary/all) | `opencode-go/glm-5.3` | R&D-team thin controller, dispatchable as `role: "tech-lead"`. Reads an accepted `design.md` (100% read-only) or the raw requirement, owns exact file mapping and the confirmed edit scope, writes `plan.md` beside `design.md`, runs mechanical milestone operations through `bin/janus-milestone`, and dispatches isolated `code-engineer-junior`/`code-engineer-senior` and `code-reviewer-junior`/`code-reviewer-senior` sessions milestone by milestone — it never writes business code itself. Code comments, `AGENTS.md`, and ≤ 2-edit doc syncs stay in R&D; substantive documentation goes to `author` |
| `code-engineer-junior` (subagent) | `opencode-go/glm-5.3-flash` | Junior execution leaf. `tech-lead` dispatches it for `L0`, `L1`, and `L2` milestones (`L0` is a micro-change or one-off probe, `L1` a focused single-file change, `L2` a multi-file planned change). It writes spec-complete modules, CRUD/schema/glue code, and unit tests from a scenario checklist. The other primary hubs (`janus`, `architect`, `consultant`, `author`) may dispatch only this seat directly, and only for zero-persistent-change probes; any other direct coding dispatch from them is rejected. Each coding seat has a `subagent_steps` cap (default 200). Workspace edits allowed; project-native build/test commands allowed with VCS-write/destructive guardrails; stops and reports up on ambiguity |
| `code-engineer-senior` (subagent) | `opencode-go/deepseek-v4.1-flash` | Senior execution leaf for `L3` milestones: high-risk core logic (irreversible or wide-blast-radius changes such as concurrency, transactions, auth, or migrations) and its red-green tests (tests proven to fail before the implementation and pass afterward). Dispatched by `tech-lead` only; a direct dispatch from `janus`, `architect`, `consultant`, or `author` is rejected. Same workspace and shell guardrails as the junior seat; stops and reports up when the spec conflicts with reality |
| `author` (primary) | `opencode-go/gemini-4-argon` | Documentation-team entry. Owns doc profiles, the outline gate, the author brief, verification, and publishing; dispatches `author-writer-junior`/`author-writer-senior` for prose, `author-reviewer-junior`/`author-reviewer-senior` for staged independent reviews scaled by document level (`D0`–`D3`, from a micro-fix to a large document set), `common-explorer` for research, `code-engineer-junior` for `L0` executable verification, `consultant-critic`, and `simple`. Dispatchable for substantive documentation from top-level entries (`janus_dispatch` with `role="author"`), but not from a session that was itself dispatched |
| `author-writer-junior` (subagent) | `opencode-go/claude-haiku-5-5` | Documentation-team's junior author of reader-facing prose, for `D0` micro-fixes (typo, punctuation, broken link) and ordinary `D1` editorial edits. A `D1` edit that touches a load-bearing claim (a factual statement the document's correctness depends on) or an `architecture` document goes to `author-writer-senior` instead. Writes directly under `writer_docs_roots` (default `userdoc`); for an approved path outside the roots (such as `README.md` or `docs/**`), or when the roots are `[]`, it returns prose or a patch in read-only mode and `author` applies it. Never writes source, config, build files, or `AGENTS.md` |
| `author-writer-senior` (subagent) | `opencode/claude-sonnet-5-6` | Documentation-team's senior author of reader-facing prose: pre-approval blueprints, `D2`/`D3` drafts, `D1` edits that touch a load-bearing claim or an `architecture` document, and coherence and editorial passes. Same write rules as the junior seat: scoped writes under `writer_docs_roots`, a read-only patch for paths outside them, never source, config, build files, or `AGENTS.md` |
| `author-reviewer-junior` (subagent) | `opencode-go/deepseek-v4.1-flash` | Documentation-team's independent reader: runs the `reader` stage, a cold read that checks whether a newcomer can follow the text and which terms arrive unexplained. Read-only (no edit, shell, or dispatch). It cannot review `author-writer-senior` work at any other stage |
| `author-reviewer-senior` (subagent) | `opencode-go/kimi-k3.1-pro` | Documentation-team's independent reviewer for the `outline`, `unit`, and `final` stages: checks facts and sources against the source ledger, alignment with the brief, and readability. Read-only (no edit, shell, or dispatch) with budgeted `webfetch`/`websearch` lookups per stage; `D0` micro-fixes are not reviewed |
| `common-explorer` (subagent) | `opencode-go/deepseek-v4.1-flash` | Shared research floor for all three teams: external documentation, open-source practice, and bounded codebase survey. Read-only leaf |
| `consultant-analyst` (subagent) | `opencode-go/kimi-k3.1-pro` | Consultation-team reasoning: causal mechanism, outside view (checking how comparable past cases turned out, not only the details of this one), assumption checks, competing hypotheses |
| `consultant-critic` (subagent) | `opencode/claude-sonnet-5-6` | Consultation-team challenger: counter-evidence, hypothesis matrices, plan robustness |
| `consultant-auditor` (subagent) | `opencode-go/grok-4.7` | Consultation-team source-intent audit: shilling, smear campaigns, undisclosed sponsorship |
| `solution-reviewer` (subagent) | `opencode/claude-sonnet-5-6` | R&D-team independent gate with three duties: one-way design pre-mortems for `architect`, Stage-1 plan review (`stage: "plan"`) of the tech-lead's `plan.md`, and Stage-2 final review (`stage: "final"`) of the integrated diff. Read-only leaf with design-directory read access |
| `code-reviewer-junior` (subagent) | `opencode-go/claude-haiku-5-5` | R&D-team milestone reviewer for work done by `code-engineer-junior`: reviews each `tech-lead` milestone's patch against the plan. A junior reviewer is rejected on `code-engineer-senior` work |
| `code-reviewer-senior` (subagent) | `opencode-go/kimi-k3.1-pro` | R&D-team milestone reviewer for `L3` milestones done by `code-engineer-senior`, and for any patch the `tech-lead` escalates because of its size |
| `janus-memory` (MCP: Model Context Protocol, a local tool-server interface) | — | Local SQLite memory shared across the family: auto-saved consultation records, recall, edit, delete, outcome feedback |
| `janus-models` (command) | — | Model-rotation entry: inventory the 19 agents, evaluate model/prompt fit, and apply approved model or routing changes to the user-level Janus config |
| `janus-config` (command) | — | Guided editor for the plugin config file: browse every setting by group, see its current value, default, and choices, then set, clear, reset, or validate it with a preview and confirmation |

That is 19 agents: 6 primary entries (`janus`, `simple`, `consultant`, `architect`, `tech-lead`, `author`) and 13 subagents. Seventeen are dispatchable; only `janus` and `architect` are not. Dispatched sub-sessions can never dispatch the three coordinating roles (`consultant`, `tech-lead`, `author`). Every role ships with exactly one default model. The models shown above are the OpenCode defaults; on Grok Build each role is pinned to a native Grok Build model, which `bin/janus-grok models` lists (see Grok Build below).

### Which agent should I use?

```text
General question / unsure          -> janus
Evidence, comparison, verify,
research, personal roadmap, guide  -> consultant
System/module/interface design     -> architect
Bug, feature, refactor, tests      -> tech-lead
Tutorial, course, durable document -> author
Quick fact / how-to                -> simple
```

Start at `janus` when unsure; start directly at the specialist when you already know the task type. Coding work flows through `tech-lead`, which plans the milestones and dispatches isolated `code-engineer-junior` and `code-engineer-senior` sessions; those leaves are normally dispatched by `tech-lead`, not selected directly.

Every agent's model is configurable (`*_model` fields), and every prompt layers a role asset with an optional model-adaptation block keyed by the model (`model_prompts` map overrides the shipped `assets/model-prompts/` library) — swap a model, keep the role, and the driving notes follow the model. Blocks are matched **provider-agnostically**: the key drops the provider prefix, lowercases, and keeps only letters and digits, so `deepseek/deepseek-v4-pro` and `opencode-go/deepseek-v4-pro` both resolve to `deepseekv4pro`.

## Prerequisites

- A host client: [OpenCode](https://opencode.ai) (the agent harness), Grok Build (the agent runtime in the Cursor desktop app), or both
- [Bun](https://bun.sh) >= 1.1 (runs the local memory MCP server and the installer)
- [Node.js](https://nodejs.org) >= 22.5 (runtime engine baseline required by the package manifest)
- The shipped OpenCode model defaults assume an **OpenCode Go (Go Plus) subscription**: 16 of the 19 roles default to `opencode-go/*` models. The other three roles — `consultant-critic`, `solution-reviewer`, and `author-writer-senior` — default to `opencode/claude-sonnet-5-6`, which needs the `opencode` provider (Zen pay-per-use). Without these, set every `*_model` to a provider configured on your machine in `~/.config/janus-agent/opencode.jsonc` (JSONC is JSON that allows comments), for example:

  ```jsonc
  {
    "janus_model": "<your-provider>/fast-tool-caller",
    "simple_model": "<your-provider>/fast-cheap-model",
    "consultant_model": "<your-provider>/strong-agentic-model",
    "architect_model": "<your-provider>/strong-agentic-model",
    "tech_lead_model": "<your-provider>/strong-coding-model",
    "code_engineer_junior_model": "<your-provider>/fast-coding-model",
    "code_engineer_senior_model": "<your-provider>/strong-coding-model",
    "code_reviewer_junior_model": "<your-provider>/different-family-model",
    "code_reviewer_senior_model": "<your-provider>/different-family-model",
    "solution_reviewer_model": "<your-provider>/different-family-model",
    "author_model": "<your-provider>/strong-agentic-model",
    "author_writer_junior_model": "<your-provider>/writing-model",
    "author_writer_senior_model": "<your-provider>/writing-model",
    "author_reviewer_junior_model": "<your-provider>/different-family-model",
    "author_reviewer_senior_model": "<your-provider>/different-family-model",
    "common_explorer_model": "<your-provider>/fast-cheap-model",
    "consultant_analyst_model": "<your-provider>/reasoning-model",
    "consultant_critic_model": "<your-provider>/different-family-model",
    "consultant_auditor_model": "<your-provider>/different-family-model"
  }
  ```

  Each client reads its own config file at `$XDG_CONFIG_HOME/janus-agent/<clientId>.jsonc` (`XDG_CONFIG_HOME` is the standard per-user config-folder variable on Linux and macOS): `~/.config/janus-agent/opencode.jsonc` for OpenCode and `~/.config/janus-agent/grok-build.jsonc` for Grok Build. A reviewer seat sharing a model or model family with the work it reviews is admitted with a non-blocking reminder the hub relays; picking reviewer models from a different family than the matching engineer and writer models is still recommended. Each role also has an `<role>_agent` field (for example `code_engineer_junior_agent` and `code_reviewer_senior_agent`) that overrides the agent name OpenCode shows. Dispatch failures print a remediation hint naming the exact config field.

## Install

```bash
git clone https://github.com/Arrowyi/janus-agent-plugin.git
cd janus-agent-plugin
bun install

# Build and install the packaged bundle into ~/.local/share/janus-agent-plugin,
# then sync the clients you choose (default: auto)
bun run install:local [--client auto|opencode|grok-build|all|none]
```

`install:local` builds nine self-contained bundles into `dist/` (no `node_modules` is needed at runtime) and stages them with `assets/`, `package.json`, and six `bin/*` launchers into `~/.local/share/janus-agent-plugin`. `$XDG_DATA_HOME/janus-agent-plugin` or `$JANUS_INSTALL_DIR` override that location. Re-running it is safe. The installer hashes the managed tree (`assets/`, `bin/`, `dist/`, `package.json`) on disk, so an unchanged install writes nothing and triggers no OpenCode hot reload. When something changed, it swaps only the changed files, each atomically (written to a temporary file, then renamed). It never removes the install folder or touches files outside those managed entries, and it refuses a non-empty install directory that carries no recognizable Janus marker.

`--client` chooses what to sync after the core install:

- `auto` (default): detects the OpenCode config directory and `~/.cursor`. If `JANUS_INSTALL_DIR` is set, the default becomes `none` unless you pass `--client`.
- `opencode`: writes the three slash commands.
- `grok-build`: runs the installed `bin/janus-grok install`, which exports agents, commands, skills, `mcp.json`, and `hooks.json` into `~/.cursor`.
- `all`: both clients. `none`: core install only.

Synced clients are recorded outside the install tree in `$XDG_STATE_HOME/janus-agent/installed-clients.json`.

### OpenCode

The install directory is a V2 *directory plugin*: OpenCode loads the whole folder and finds its entry point through the `exports["."]` field of the staged `package.json` (it resolves to `./dist/index.js`), rather than through a path to a single script file. Register the install directory (not a file inside it, and never the repo source) in `~/.config/opencode/opencode.json` (create if missing); the installer prints your exact absolute `"plugins"` line:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/home/you/.local/share/janus-agent-plugin"]
}
```

Restart OpenCode. The plugin registers the 19 agents, the memory MCP, the three skills (`consultation`, `consultation-design`, `consultation-doc`), the three commands (`/janus-memory`, `/janus-models`, `/janus-config`), and the seven tools (`janus_dispatch`, `janus_dispatch_wait`, `janus_dispatch_cancel`, `janus_dispatch_continue`, `janus_permission_reply`, `janus_config`, `janus_provider_keys`) automatically, and prunes generated skills and command files this plugin has retired (user-modified and foreign files are kept).

### Grok Build (Cursor desktop)

Grok Build has no plugin entry point, so Janus reaches it by export: `bin/janus-grok install` (or `sync`) writes Janus into `~/.cursor/`. The export contains:

- the 17 dispatchable roles as `janus-agent-<role>` subagents, and the five entry roles (`janus`, `simple`, `consultant`, `architect`, `author`) as `janus-skill-<role>` skills, which the Agents Window can hold as a Custom Mode for a whole session;
- the `/janus-config` and `/janus-models` commands and the three skills (`consultation`, `consultation-design`, `consultation-doc`);
- a `mcp.json` that merges in the `janus-memory` server (MCP: the local tool-server interface) and a `hooks.json` that adds Janus's guard hooks (small scripts Grok Build runs at agent events). Both are merged into your existing files, so other entries stay;
- `grok-tool-map.json`, the two-way map between Grok Build and Janus tool names. It is seeded under `~/.config/janus-agent/` rather than `~/.cursor/`. On `sync`, Janus regenerates the entries from its current defaults and preserves only the entries you have marked `userModified: true`; unmarked edits and unmarked entries you added are not kept.

`bin/janus-grok` has five subcommands:

- `install`: export Janus into `~/.cursor/`.
- `sync`: re-export idempotently (running it again changes nothing that is already current).
- `uninstall`: remove only Janus-owned files and entries.
- `models`: list Grok Build's native models and each role's effective model.
- `validate`: check the install (see Verify your install).

### Terminal CLIs

The install stages six commands under `<installRoot>/bin/` (by default `~/.local/share/janus-agent-plugin/bin/`). Each is a *shim*, a tiny shell script that runs one bundled `dist/*.js` file:

- `janus-keys`: manage OpenCode provider API keys; the only place a key value is ever entered, with hidden input.
- `janus-config`: edit the plugin config from a terminal (`janus-config --client <opencode|grok-build> <action> …`).
- `janus-context`: read-only lookup of a workspace's design records, author briefs, candidate ledgers (the consultation team's records of the options it is evaluating), and Grok Build dispatch records; it never writes.
- `janus-grok`: the Grok Build operator described above.
- `janus-milestone`: host-neutral, polyglot (multi-language) milestone controller CLI for both Git repositories (including Git worktrees) and pure-Node non-Git repositories, with zero external `tar`, `shasum`, or `diff` shell-outs. It runs tree snapshots, cleanliness checks, guard and scope reconciliation, review-patch generation, `plan.md` `schema_version: 1` header management, checkpoint evaluation, and baseline cleanup. It also enforces multi-language red-line gates via `check-sync-gate` and `redline-list` for follow-on sync (causally coupled edits to related files outside the initially confirmed list): red-line files are protected paths — such as `AGENTS.md`, dependency manifests, secrets, and continuous-integration or build configs — that cannot be auto-synced without explicit user approval. Both `code-engineer-junior` and `code-engineer-senior` are denied from running it.
- `janus-uninstall`: the standalone uninstaller (see Uninstall).

## Usage

**Ask the consultant.** It detects the mode and delivers the matching answer. For non-trivial answers it may add a one-line mode note after the conclusion (e.g. “模式：select（购买决策）”), never before it:

| Mode | Triggers on | You get |
|------|--------------|---------|
| `select` | choosing among candidates — 买哪个、选课、选工具 | the pick (or "no clear winner" with a tie-break), 2–3 reasons, and a trial/switch action; evidence is folded away |
| `verify` | checking a claim or rumor — 这说法是不是真的 | true / false / unverifiable first, then the key reasons, what would change the verdict, and the next evidence step |
| `roadmap` | an actionable personal plan — 健身、保养、学习路线 | feasibility first (可行 / 有条件可行 / 不建议), then constraints, steps, stop/rollback, and an alternative |
| `guide` | a composite end-to-end package — 攻略、X入门 | the shortest path, steps, pitfalls, completion check, and a recommendation/alternative only when there are real choices |
| `research` | understanding a topic deeply — 深度研究、调查一下 | a bottom line, 3–5 plain-language points, what it means for you, and what is still uncertain; no forced recommendation |
| `doc` | a durable document to keep or share — 教程、架构分析文档、write-up | a document delivery brief (status, location, scope, verification, next action); the document itself is the artifact |
| `design` | deciding the future structure — 架构设计、模块设计、接口设计 | the decision record: layer, goal/constraints, quality scenarios, options and trade-offs, recommendation, risks/reversibility, open questions — written to `design.md` and handed to `tech-lead` for an implementation plan |

Answers are terminal-first: a full answer opens with `结论 / 理由 / 下一步`, ends with `一句话 / 下一步`, and puts evidence under `证据与来源（可跳过）`. Short answers skip the repetition. Facts are separated from inference and labeled with an epistemic status (how strongly a claim is supported — such as verified, inferred, or unverified).

**Daily questions go to `simple`.** Select the `simple` agent for quick lookups and explanations at a fraction of the cost; it escalates to `consultant` (one line, with a reason) when a question needs multi-source adversarial verification or is high-stakes, to `architect` for design, and to `author` for documents. **Coding goes to `tech-lead`**, which plans the lightest process that fits: a single `code-engineer-junior` milestone for a one-line change, a brief plan for a small feature, and a design gate plus quality gate (Stage-1/Stage-2 reviews) for multi-file or correctness-critical work. Every persistent code change lands in an isolated engineer session with a per-milestone patch review. `L0`, `L1`, and `L2` milestones use `code-engineer-junior` and `code-reviewer-junior`. `L3` milestones use `code-engineer-senior` and `code-reviewer-senior`. A seniority floor rejects a `code-reviewer-junior` review of `code-engineer-senior` work. Multi-file (`L2`) and correctness-critical (`L3`) work also runs the `solution-reviewer` Stage-1 plan and Stage-2 final gates. Outside `tech-lead`, the other hubs (`janus`, `architect`, `consultant`, `author`) may dispatch only `code-engineer-junior`, and only for zero-persistent-change probes; `code-engineer-senior` is rejected.

**Memory.** Consultations auto-save (question + conclusion summaries — never transcripts). Browse and manage them with the `/janus-memory` command or the `janus-memory` CLI. Prior experience and preferences surface in later consultations, with an outcome-feedback loop. Every client shares one global memory namespace, `"default"` (`JANUS_NAMESPACE` overrides it only for isolated runs and tests), so what you save from OpenCode is available from Grok Build. `janus-memory consolidate-namespaces` merges any existing `oc-*` namespaces into `"default"`.

**Models.** Run `/janus-models` for an explicit, interactive model-rotation workflow. With no arguments it inventories every suite agent's effective model and prompt source, then offers a menu: model evaluation, `model_prompt` evaluation, a combined recommendation, or execution. Model and prompt changes are written only to the user-level Janus config; the command shows an exact diff and waits for confirmation before writing. `/janus-models 帮助` lists the argument forms.

**Settings.** Run `/janus-config` to change any plugin setting without touching JSON. With no arguments it shows the config file path and nine numbered groups (role switches and names, role models, advanced routing, model prompts, team caps, document writer, simple workspace, memory/embedding, install), plus group 10 for provider keys. Group 5 (team caps) also holds `context_watermark`, the context-size thresholds described under Configuration. Pick a group to see every field with its current value, default, and source. Pick a field to get numbered choices for its type; model fields list candidates from `opencode models`. Every write goes through the plugin's `janus_config` tool: it validates against the config schema, shows a preview diff, waits for your confirmation, keeps your comments, and leaves a `.bak` backup. Shortcuts such as `/janus-config 设 author_writer_senior_enabled false`, `/janus-config 清除 team_caps.round_cap`, and `/janus-config 校验` skip the menus.

**Provider keys.** Group 10 of `/janus-config` (or `/janus-config key`) manages OpenCode's provider API keys. It lists the providers that have a key, which named key is active, how many candidates each one has, and whether a switch is waiting for a restart. It can also search the full provider catalog. Each provider can hold several named keys, for example `work` and `personal`. You can switch between them, rename them, or delete them. Switching writes the chosen key into OpenCode's `auth.json` (backed up first) and needs a full OpenCode restart; the command prints the exact steps to confirm the switch and to roll it back. On first use it offers to save your existing unnamed keys under the name `default`, and it will not switch away from an unnamed key, so no key is ever lost. Keys are added only in a terminal, so a key never enters the conversation: `~/.local/share/janus-agent-plugin/bin/janus-keys add <provider> <name> --use` prompts twice with hidden input. It also accepts `--stdin` (for example `pbpaste | …`) or `--env VAR`. Candidates live in `~/.local/share/janus-agent/provider-keys.json` (mode 600), and every output masks keys as `sk-…ab12`.

**Documents.** A durable document is produced by a loop of explicit seats. `author` owns intake, evidence, the outline approval, verification, and publishing. The writer seats are the sole authors of reader-facing prose, and the reviewer seats independently check facts and sources, alignment with the agreed brief, and readability; reviewers cannot edit files. The process scales with the document level:

- `D0` micro-fix (typo, punctuation, broken link): `author-writer-junior` makes the fix and a deterministic diff check confirms it. There is no brief and no review.
- `D1` local maintenance (an edit inside one section of an existing document): no outline gate. An ordinary editorial edit goes to `author-writer-junior` with no independent review. A `D1` edit that touches a load-bearing claim or edits an `architecture` document goes to `author-writer-senior`, and `author-reviewer-senior` then runs a `unit` review over the diff.
- `D2` standard document and `D3` large set: `author-writer-senior` first produces a pre-approval blueprint, and `author` presents one outline approval gate before any drafting. `D2` then runs a `final` review by `author-reviewer-senior`, plus a `reader` cold read by `author-reviewer-junior` for tutorials. `D3` runs an `outline` review before the gate, a pilot `unit` review after the first unit and batch `unit` reviews after that, `reader` cold reads on the first and hardest chapters, and a `final` review.

A seniority floor rejects `author-reviewer-junior` on `author-writer-senior` work at every stage except `reader`. If a review is disabled, fails, or returns no valid report, the delivery says so instead of claiming a review. Under `writer_docs_roots` (default `userdoc`), the writer seat writes the approved files itself; for an approved path outside the roots (such as `README.md` or `docs/**`), or with `writer_docs_roots: []`, `author` writes the returned text to disk and the reviewer checks the written file. Substantive documentation reaches `author` from `janus`, `architect`, or `tech-lead`, or by you switching to it. Code comments, `AGENTS.md`, and ≤ 2-edit doc syncs tied to a code change stay with `tech-lead`.

**Design.** A structural decision goes to `architect` (architecture, module boundaries, interfaces), not to `select` or a doc-mode architecture write-up. The architect loads `consultation-design` and works layer by layer: each decision brings at least two real options, a recommendation, what would change it, and a one-way/two-way reversibility label; one-way doors are approved individually and get a `solution-reviewer` pre-mortem, and two-way doors get a default and one batch approval per layer. The result is a self-contained `design.md` at `~/.local/share/janus-agent/design/<projectId>/<designId>/design.md`. As its sole writer, `architect` defines future module scope (`M#`), contracts (`C#`), active principles (`P#`), key flows (`F#`), one-way doors, and observable acceptance criteria (`AC#`: concrete trigger-to-outcome checks) without locking mutable file lists.

Handing off to `tech-lead` defaults to a fresh `/new` `tech-lead` session seeded with `design.md`, or a two-phase inline handoff whose prompt opens with `phase: plan-and-confirm` (the first pass builds and reviews the plan with zero workspace edits; execution starts on the same session only after you confirm the file list). If implementation hits an objective design departure — such as scope exceeding the declared modules, an undeclared external or persisted contract change, or a departure from an accepted one-way door — `tech-lead` stops and returns a *Backflow Packet* (a structured handoff carrying the record paths, trigger, repository evidence, and decision question for `architect` to settle with you).

`tech-lead` treats `design.md` as 100% read-only and exclusively owns the *Pre-Flight Sweep* (a repo-wide scan of changed symbols, co-change coupling, and structural debt before locking the plan), exact file mapping, `Confirmed paths` (the user-confirmed list of workspace files allowed to change), and `Follow-on sync` (causally coupled edits to related files gated by `bin/janus-milestone`). It writes `plan.md` (with `schema_version: 1` YAML frontmatter) beside `design.md`, runs all mechanical milestone operations through `bin/janus-milestone`, gets a Stage-1 plan review from `solution-reviewer`, and schedules isolated `code-engineer-junior` and `code-engineer-senior` sessions milestone by milestone with per-milestone `code-reviewer-junior` and `code-reviewer-senior` patch reviews and a Stage-2 final review from `solution-reviewer`. Once all milestones are verified, review is resolved, and the final report is delivered, it deletes the landed temporary `plan.md` without confirmation. Both roles have pre-approved access to that external design directory only; neither writes planning or design records into your project tree.

**Team state, outside your project tree.** Each team keeps its session state in its own directory under `~/.local/share/janus-agent/`, and nothing is written into your project tree. The R&D team holds `design.md` (the architect's decision record) and the tech-lead's `plan.md` beside it under `design/`; `plan.md` doubles as a checkpoint, so a long coding task resumes in a fresh `tech-lead` session and stops for you when it is blocked or needs a decision. The documentation team keeps one `brief.md` per document under `author/`; the consultation team keeps its per-project candidate ledgers under `ledger/`. Startup installs prune generated skills and commands this plugin has retired by fingerprint (a generated-file signature Janus embeds so it can tell its own files from yours) — user-modified and foreign files are always kept.

**Configuration.** Each client reads its own optional JSONC config at `$XDG_CONFIG_HOME/janus-agent/<clientId>.jsonc`: `~/.config/janus-agent/opencode.jsonc` for OpenCode and `~/.config/janus-agent/grok-build.jsonc` for Grok Build. `$JANUS_CONFIG` overrides the path. A standalone `config.jsonc` is not read as a fallback: if `config.jsonc` exists but the client's own `<clientId>.jsonc` does not, the installer prints a prominent diagnostic and skips syncing that client, while the core install still completes. The bullets below describe `opencode.jsonc`:

- **Per-role settings.** All 19 roles have a `<role>_agent` name and a `<role>_model`, and every role except `consultant` has a `<role>_enabled` switch. The four seat pairs carry the seat in the key: `code_engineer_junior_*`, `code_engineer_senior_*`, `code_reviewer_junior_*`, `code_reviewer_senior_*`, `author_writer_junior_*`, `author_writer_senior_*`, `author_reviewer_junior_*`, and `author_reviewer_senior_*`.
- **Model routing.** A role's model resolves in this order: `mode_models` (per consultation mode) > `tier_models` (per `fast`/`standard`/`deep` dispatch depth) > `<role>_model` > the role's single shipped default. There is no shipped per-tier default layer, so a `tier_models` entry always beats a plain `<role>_model` for that dispatch. One exception to the scalar step: when `architect_model` or `author_model` is unset, that role falls back to an explicitly configured `consultant_model` before using its shipped default. `mode_models` and `tier_models`, including `tier_models.deep`, accept all 19 roles.
- **Context watermark.** `context_watermark` watches how large the dispatching session's context has grown. Its defaults are `enabled: true`, `warn_tokens: 250000`, and `hard_ceiling_tokens: 350000`. Once a session reaches `warn_tokens`, dispatch, wait, and continue results carry a `[context-watermark: …]` marker, a cue to checkpoint at the next milestone boundary. At `hard_ceiling_tokens`, further `code-engineer-junior` and `code-engineer-senior` dispatches are rejected until you checkpoint (a long `tech-lead` task resumes from `plan.md` in a fresh session) or start a fresh session. `warn_tokens` must be less than `hard_ceiling_tokens`, which is checked when the config loads. Setting `enabled: false` turns off both the markers and the ceiling. Edit it in `/janus-config` group 5 (team caps).
- **Other settings.** Model-prompt overrides and disable markers, `writer_docs_roots`, team caps (`tier_role_caps` sizes five specialist roles across the consultation and R&D teams — `common_explorer`, `consultant_analyst`, `consultant_critic`, `code_reviewer`, and `consultant_auditor`; documentation seats are sized by document level), and memory and embedding settings.
- **Strict validation.** The config schema is strict at the top level and in the nested `mode_models`, `tier_models`, and per-tier `tier_role_caps.<tier>` maps: unknown keys fail config load with a schema error instead of being silently ignored. The unsplit seat keys `code_engineer_*`, `code_reviewer_*`, `author_writer_*`, and `author_reviewer_*` — and the unsplit role names `code-engineer`, `code-reviewer`, `author-writer`, and `author-reviewer` inside `mode_models` or `tier_models` — are rejected with a targeted error that names the matching `-junior` and `-senior` keys.

**Verify your install:**

```bash
bun run integration
```

`bun run integration` (OpenCode) runs an isolated 14-gate proof against the pinned OpenCode V2 host (`@opencode/cli@2.4.3`). It checks that the installed directory plugin loads through `exports["."]` and registers the 19 agents, the 19-role permission matrix, the off-session dispatch journal, the memory MCP, the skills, and the commands, all without touching your real config or data. To point it at a specific installed directory or `dist/index.js`, set `JANUS_PLUGIN_ENTRY`, for example:

```bash
JANUS_PLUGIN_ENTRY=~/.local/share/janus-agent-plugin bun run integration
```

For Grok Build, run the installed validator:

```bash
~/.local/share/janus-agent-plugin/bin/janus-grok validate
```

It reports install drift (the exported files in `~/.cursor/` no longer matching the installed bundle), the health of `grok-tool-map.json`, and hook liveness (whether the guard hooks are actually firing). Without recent Janus activity its verdict is `unknown`, because it cannot tell "never used" from "hooks not firing". Only `bin/janus-grok validate --expect-active`, run right after a Janus dispatch, may report `hooks inert`.

**Uninstall.** Run `bun run uninstall:local [--client opencode|grok-build|all] [--purge-data] [--force]` from the checkout, or `~/.local/share/janus-agent-plugin/bin/janus-uninstall` with the same options, which needs only the installed artifacts and no repo checkout.

- `--client all` (default) is the full uninstall: both client surfaces, then the install root and the sync state.
- `--client opencode` removes only the fingerprinted OpenCode commands and skills. It drops `opencode` from `installed-clients.json`, leaves Grok Build untouched, and keeps the shared install root.
- `--client grok-build` runs the Grok exporter's own uninstall, drops `grok-build` from `installed-clients.json`, leaves OpenCode untouched, and keeps the shared install root. `installed-clients.json` is deleted when its last entry is removed.

Safety guards for the full uninstall:

- It refuses while `opencode.json(c)` (in the OpenCode config dir or `$OPENCODE_CONFIG`) still references the install root, so delete the `"plugins"` entry first, or pass `--force`.
- It refuses a non-empty install root that carries no recognizable Janus marker.
- It deletes only Janus-owned, fingerprinted files, and aborts before removing the install root if the Grok cleanup fails.
- It keeps foreign files, foreign MCP servers, foreign skills, and all your data.

`--purge-data` is for the full uninstall only; combining it with a single-client `--client` is a usage error (exit code 2), because your data is global. It requires an interactive TTY (a real terminal session, not a pipe or script), the typed phrase `PURGE JANUS DATA`, and a backup that is re-read and byte-verified before anything is deleted. It then removes the XDG data, state, cache, and config directories — `$XDG_DATA_HOME/janus-agent`, `$XDG_STATE_HOME/janus-agent`, `$XDG_CACHE_HOME/janus-agent`, and `$XDG_CONFIG_HOME/janus-agent` (by default `~/.local/share/janus-agent`, `~/.local/state/janus-agent`, `~/.cache/janus-agent`, and `~/.config/janus-agent`). It does not follow `JANUS_DATA_DIR`, `JANUS_STATE_DIR`, or `JANUS_CACHE_DIR`, which override only the memory MCP server and `janus-memory` CLI store paths. `simple`'s default workspace (`$XDG_DATA_HOME/janus-agent/lite`, or `~/.local/share/janus-agent/lite`) sits inside the data directory unless you move it with `simple_workspace_dir`.

## Development

```bash
bun test                     # all unit tests
bun run typecheck            # tsc --noEmit
bun run build                # regenerate the skills, then bundle the nine self-contained dist/ bundles
bun run gen:skill            # regenerate the three skills from skill-src/
bun run install:local        # build + install the bundle, then sync clients (--client auto|opencode|grok-build|all|none)
bun run uninstall:local      # remove client surfaces and/or the install (--client, --purge-data, --force)
bun run integration          # isolated OpenCode integration proof
bun run evals/run-evals.ts   # print the evaluation checklist
```

Contributor rules (generated skills, prompt goldens, change → verification map) live in [AGENTS.md](AGENTS.md).

**Deployment rule:** always deploy the packaged bundle — never point an OpenCode config at the repo source. The installed bundle is self-contained (no `node_modules` required at runtime).

## Documentation

- [docs/architecture.md](docs/architecture.md) — architecture specification
- [evals/README.md](evals/README.md) — evaluation fixtures and grading
