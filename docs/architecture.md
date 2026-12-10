<!-- eng-doc-guard:managed -->
# Janus Agent Plugin 架构

本文是 janus-agent 插件（宿主：OpenCode V2 与 Grok Build）的架构地图：系统由哪些部分组成、依赖朝哪个方向流，以及哪些全局不变式不能破坏。领域契约与运行时引擎都与宿主无关，每个宿主经一层薄适配器接入，共用同一份安装核心与同一份全局记忆。

- 构建与测试命令、改动联动清单、禁止事项：[../AGENTS.md](../AGENTS.md)

## 1. 系统上下文与宏观控制流

### 1.1 系统上下文

这是 C4（系统 → 模块两级缩放视图）的最外两层。插件以**目录插件**（directory plugin，即宿主把一个含 `package.json` 的安装目录而不是单个 `.js` 文件当作插件入口）的形式交付：`opencode.json` 写入 `"plugins": ["<installRoot>"]`，安装目录的 `package.json` 带 `name` 与 `exports["."] → ./dist/index.js`。入口是 `export default { id: "janus-agent", setup(ctx) }`；对 `@opencode/plugin` 只做类型导入，所以 `@opencode/plugin` 与 `effect` 的运行时代码都不会进入 `dist/index.js`。

`setup(ctx)` 做三件事：

- **一次性预加载**：加载配置、解析全局记忆命名空间、创建各团队的业务状态目录、幂等安装 skill 与斜杠命令、组装各角色提示词。
- **注册同步、可重放的转换与钩子**：`ctx.agent.transform` 注册 agent；`ctx.mcp.transform` 把打包好的 `memory-mcp-server.js` 注册为经 stdio（标准输入/输出管道）通信的本地 MCP（Model Context Protocol，本地工具服务协议）服务器，`disabled: false`；`ctx.tool.transform` 注册工具；`ctx.session.hook("context")` 在每轮请求上做模型适配注入与叶节点工具修剪。
- **启动会话外的运行时部件**：JSONL（JSON Lines，每行一条独立 JSON 记录的文本格式）派发账本、会话适配器、权限适配器的事件循环。

Grok Build（Cursor 桌面端）没有插件入口，它经**导出**接入：`janus-grok install`/`sync` 把 19 个席位的 agent、命令、三个 skill 与合并式的 `mcp.json`（`janus-memory`）、`hooks.json` 写进 `~/.cursor/`，每个席位固定到其解析出的原生模型；每轮钩子缺位，所以模型适配块在导出时烘进提示词（`"inline-baked"`）。运行时由 `dist/grok-hook-runner.js` 在 `subagentStart`、`preToolUse`、`postToolUse`、`subagentStop` 四类事件上执行守卫（流程见 §3.1 与 §4.1）。

```mermaid
flowchart TB
    U[用户] --> GROK[Grok Build 宿主]
    GROK -->|"~/.cursor 导出<br/>agents · commands · skills<br/>mcp.json · hooks.json"| GA["grok-build-adapter<br/>导出器 · hook 运行器 · CLI"]
    GA -->|"委派引擎能力"| AR
    GA -->|"mcp.json 经 stdio 拉起"| MCP
    U --> HOST[OpenCode V2 宿主]
    HOST -->|"opencode.json<br/>plugins: [#lt;installRoot#gt;]"| PKG["安装目录 package.json<br/>exports['.'] → ./dist/index.js"]
    PKG -->|"default export { id, setup(ctx) }"| OA["opencode-adapter<br/>薄宿主层"]
    OA -->|"委派引擎能力"| AR["agent-runtime<br/>角色规格 · 提示词组装<br/>派发引擎 · 配置服务"]
    AR --> JR[("JSONL 派发账本<br/>journal/#lt;projectId#gt;/#lt;jobID#gt;.jsonl")]
    OA --> AG["19 个 agent<br/>6 主入口 + 13 子席位"]
    OA --> TL["7 个工具<br/>janus_dispatch / _wait / _cancel / _continue<br/>janus_permission_reply<br/>janus_config / janus_provider_keys"]
    OA --> SK["3 个 skill + 3 条斜杠命令"]
    OA --> ST["团队状态目录<br/>design / author / ledger / lite"]
    OA -->|"stdio 拉起"| MCP["memory-mcp-server.js"]
    MCP --> SQ[memory-sqlite]
    SQ --> MC[memory-core]
    SQ --> DB[("SQLite 权威记录")]
    SQ --> IDX["可重建派生索引"]
    AR -.->|"运行时仅导入 AuthorReviewerReportSchema"| CC[consultation-core]
```

### 1.2 三个团队与路由

插件发布 19 个 agent：6 个用户可选的主入口加 13 个子席位，其中 17 个可经 `janus_dispatch` 派发；只有 `janus` 与 `architect` 不可派发。

- **前台**：`janus`（默认前台与路由）、`simple`（经济型快答叶节点）。
- **咨询团队**：`consultant` 加 `common-explorer`、`consultant-analyst`、`consultant-critic`、`consultant-auditor`；以 `select`、`verify`、`roadmap`、`research`、`guide` 五种模式提供证据驱动的建议。
- **研发团队**：`architect`（系统设计与 `design.md`）、`tech-lead`（薄控制器，写 `plan.md` 并按里程碑调度）、`solution-reviewer`（单席位审查）与 `code-engineer-junior`/`code-engineer-senior`、`code-reviewer-junior`/`code-reviewer-senior`（初级/资深两个编码执行与审查席位对）。
- **文档团队**：`author`（接单、大纲门、简报、验证、发布）、`author-writer-junior`/`author-writer-senior`（读者可见正文的执笔席位对）、`author-reviewer-junior`/`author-reviewer-senior`（只读独立审稿席位对）。

```text
janus       -> consultant / tech-lead / author / simple / code-engineer-junior (探针)
consultant  -> common-explorer / consultant-analyst / consultant-critic / consultant-auditor / simple / tech-lead / code-engineer-junior (探针)
architect   -> common-explorer / solution-reviewer / consultant-analyst / consultant-auditor / simple / tech-lead / author / code-engineer-junior (探针)
tech-lead   -> code-engineer-junior / code-engineer-senior / code-reviewer-junior / code-reviewer-senior / solution-reviewer / author
author      -> author-writer-junior / author-writer-senior / author-reviewer-junior / author-reviewer-senior / common-explorer / code-engineer-junior (探针) / consultant-critic / simple
simple      -> 无（叶节点）
所有子席位 -> 无（叶节点）
```

- 团队之间移交工作，而不是吞并领地：`consultant` 不派发设计或文档工作，而是移交给 `architect` 或 `author`，仓库工作派发给 `tech-lead`；`tech-lead` 不派发 `consultant`，证据流向咨询团队，代码留在研发团队。
- **持久编码与直派探针是两条车道**：会留下持久变更的编码一律留在 `tech-lead` 的里程碑里。`janus`、`consultant`、`architect`、`author` 四个主入口另有一条直达 `code-engineer-junior` 的车道（直派探针守卫只放行这一个角色），只做**探针**（probe，即不留持久变更的一次性可执行检查，例如跑一段示例、复现一个报错）。探针遵守卫生约定：
  - 与同一工作区内任何进行中的 `tech-lead` 或 `author-writer` 席位 job 串行；
  - 先声明确切命令，超出纯只读检查的命令须经用户确认才运行；
  - 产物只放进独一的暂存子目录 `${TMPDIR:-/tmp}/opencode/probe-<short-id>/`；
  - 派发枢纽在探针前后各做一次工作区清洁度检查，只检测并报告（先给出变更路径与命令日志），不盲目自动还原；
  - 报告环境保真度：在真实仓库上运行记为 `verified-observed`（实测过），在副本或合成夹具上运行至多记为 `inferred`（推断）；
  - 探针会话绝不续接成持久编辑。

  直派限制由派发边界强制执行（见 §4.2「直派探针守卫」）。
- `architect` 是用户选择的主入口而非派发目标：`janus` 指引用户切换过去。
- 调用方 DAG 守卫（DAG 即有向无环图，防循环调用）：已被派发的会话不能再派发 `consultant`、`tech-lead` 或 `author`。
- 只读的文档问答路由给 `simple`；需要大纲与验证的持久文档交给 `author`。

### 1.3 目标与非目标

- **目标**：结论先行、长度随决策复杂度调整的回答；抵御谣言、相关联来源与水军造势，按断言类型与风险等级施加不同证据标准；研究有界、记忆渐进披露以控制 token；只积累用户批准的经验，不把先前模型结论变成循环证据；核心与宿主、模型提供商解耦，保护溯源、修订、删除权与迁移安全。
- **非目标**：跨机器同步记忆（同一台机器上的多个客户端共享一份全局记忆是目标内的，并发写入由 WAL 与 busy timeout 承担）；账户系统或远程记忆服务；保存完整对话（只存归纳式摘要）；把旧建议当作独立证据；提供专业的医疗、法律、金融或安全决策；独立的深度研究 agent 或外部深度研究提供商（深度研究是 `consultant` 的 `research` 模式）；让每次咨询都动用多个子 agent。

### 1.4 四条宏观流

- **咨询**：`consultant` 从意图识别模式与档位（`fast`/`standard`/`deep`；`roadmap` 与 `guide` 不用 `fast`），按需派发咨询子席位，综合与最终表达留在自己手里，结束时自动保存一条咨询记录。
- **设计**：用户切换到 `architect`；它先把改动涉及的局部代码按 `R0`–`R4` 清晰度体制定级（按现状能被还原、核对的程度分级：`R0` 全新、`R1` 已对账、`R2` 可局部重建、`R3` 纠缠、`R4` 冲突），再在 `standard` 或 `deep` 档下逐层（系统 → 模块 → 接口）决策。单向门决策先经 `solution-reviewer` 的 `design_premortem` 事前验尸，再把接受的决策连同紧凑的心智模型表（把模块、接口与流程压成可核对的表格）和 `P#` 主动原则表一起写入自包含的 `design.md` 并移交 `tech-lead`。
- **研发**：`tech-lead` 读已接受的 `design.md`（或原始需求）写 `plan.md`，经 `solution-reviewer` Stage-1 计划评审后按里程碑派发隔离的 `code-engineer-junior`/`code-engineer-senior` 会话（L1/L2 初级席位，L3 资深席位）；每个里程碑按执行席位匹配 `code-reviewer-junior`/`code-reviewer-senior` 做 PRE/POST 树快照、产出 `.review-mK.patch` 交其审查，修复轮计入 3 轮熔断。Git 工作区用树快照，非 Git（`vcs=none`）工作区用 `tar` 归档加 `shasum -a 256` 清单对，补丁由 `diff -ruN` 生成。全部通过后 `solution-reviewer` Stage-2 终评（对照 `tech-lead` 与所列 code-engineer 组 job）；仅当终评输出带 `"[drift] "` 前缀的偏离（实现偏离了已接受的设计）时，`tech-lead` 才在实现后带用户走一遍漂移讲解。落地后删除 `plan.md`。
- **文档**：`author` 接单并归入 `D0`–`D3` 级别，`author-writer-junior`（`D0`/`D1` 维护）或 `author-writer-senior`（`D2`/`D3`）出蓝图，大纲与文件清单一次批准后创建 `brief.md`，写手席位起草（限定写入，或只读返回由 `author` 落盘），`author-reviewer-junior`（`reader` 冷读）或 `author-reviewer-senior`（分阶段审稿）按级别审稿，有界修正后发布。

## 2. 分层与角色边界（做什么 / 不做什么）

仓库是一个带内部包边界的单一可安装产品，不是一组分别配置的用户项目。

### 2.1 包与顶层目录

| 目录 | 做什么 | 不做什么 |
|---|---|---|
| `packages/consultation-core` | 确定性契约与策略：档位与角色上限、风险与来源分级规则、简报与研究 schema、作者简报与 `AuthorReviewerReportSchema` | 不做推理，不知宿主，不依赖 OpenCode 或 MCP SDK |
| `packages/memory-core` | 权威经验 schema、修订状态迁移、检索规划、敏感字段与提示词注入检测、导入导出契约 | 不知 OpenCode 会话、MCP 传输或 SQL |
| `packages/memory-sqlite` | 迁移、事务与幂等、WAL（预写日志并发读写模式）与 busy timeout、FTS（全文检索索引）、派生摘要与 embedding（语义向量表征）、备份恢复与重建、维护 CLI | 不含咨询策略，不做 MCP 传输 |
| `packages/memory-mcp` | 本地 stdio MCP 服务器，暴露 5 个工具，领域行为全部委托下层 | 不含咨询策略与模型特有推理 |
| `packages/agent-runtime`（`@janus-agent/agent-runtime`） | 宿主无关的运行时引擎：19 个角色规格与 `RoleCapabilityIntent`（角色能力意图矩阵，以宿主无关的 `inherit`/`allow`/`deny`/`ask` 声明每个角色对各类资源的权限意图）；提示词组装（5 层静态组装加 `"dynamic-hook"` 与 `"inline-baked"` 两种投递模式）与第一轮协议卡片；派发契约端口（Port，引擎定义、由宿主实现的抽象接口：`HostSessionPort`、`HostPermissionPort`、`JournalStorePort`、`HostAskEventSink`）；派发引擎与边界守卫；仅追加的 JSONL 派发账本；待决询问注册表；配置 schema、目录、编辑器与服务 | 不知 OpenCode 或 MCP SDK；只依赖 `@janus-agent/consultation-core`、`jsonc-parser` 与 `zod`，由常驻隔离测试 `isolation.test.ts` 断言包内零个 `@opencode/*` 标记 |
| `packages/opencode-adapter` | 薄的 OpenCode V2 宿主层：入口 `setup(ctx)`；`agent-transform`（把角色权限意图编译为有序权限数组）、`mcp-transform`、`tool-transform`、`context-hook`（按实际服务模型注入适配提示词并修剪叶节点工具）；`session-adapter` 与 `permission-adapter`（在 V2 客户端之上实现引擎端口）；skill 与命令的安装及修剪；provider 密钥管理 | 不拥有领域、派发或提示词组装引擎，不含记忆逻辑；不导入记忆包 |
| `packages/grok-build-adapter`（`@janus-agent/grok-build-adapter`） | 薄的 Grok Build 宿主层：严格的 `grok-build.jsonc` schema、已核验的原生模型目录与 19 个角色默认值、双向工具映射（`grok-tool-map.json`）、`~/.cursor/` 导出器（只写带指纹的文件、合并式 `mcp.json`/`hooks.json`）、hook 运行器（守卫、关联文件、`journal-grok/` 持久化、清扫、水位）、三个 CLI（`janus-grok`、`janus-context`、`janus-config`） | 不导入 OpenCode 适配器或记忆包；不拥有派发、提示词组装引擎；只依赖 `agent-runtime` 与 `zod` |
| `assets/` | 角色提示词、共享原则片段、方法论卡片、模型适配块、命令文件、生成的 `SKILL.md` | 不含逻辑；`assets/skills/*/SKILL.md` 不手改 |
| `skill-src/` | 三个 skill 的唯一事实源 | 绝不随包发布 |
| `script/` | 构建、安装与卸载（`install-local.ts`、`uninstall-local.ts`）、skill 生成、真机集成证明与仓库级测试 | 不进入 `dist/`；仅 `uninstall-local.ts` 被打成 `dist/janus-uninstall.js` |
| `evals/` | 评估用例与清单运行器 | 不调用真实模型 |

### 2.2 十九个 agent 的职责边界

研发团队的审查席（`solution-reviewer` 单席位、`code-reviewer-junior`/`code-reviewer-senior`）与文档团队的审稿席（`author-reviewer-junior`/`author-reviewer-senior`）是两类不同的席位，守卫规则不同（见 §4.2）。编码团队与文档团队各有 junior/senior 两个席位对（每对两席，每队四席，两队共八席）：每个席位固定一个模型，一个角色一个模型，每对席位共享同一份角色 asset（`assets/agents/code-engineer.md`、`code-reviewer.md`、`author-writer.md`、`author-reviewer.md`，见 §3.1）；`fast`/`standard`/`deep` 只是 `mode_models`/`tier_models` 的模型路由键，派发哪个角色名就选哪个席位，档位不选席位。

| 角色（层级 · 模式） | 负责 | 不负责 |
|---|---|---|
| `janus`（入口 · all） | 一般问题、轻量任务、路由 | 深度证据、设计、实质性文档、重编码 |
| `simple`（入口 · all） | 快速事实、概念、简单操作方法 | 多源证据、设计、编码、复杂规划 |
| `consultant`（入口 · primary） | 五种证据模式、证据分级、咨询子席位编排 | 设计、文档、编码、读者可见正文 |
| `architect`（入口 · primary） | 系统/模块/接口设计、`design.md`、单向门事前验尸 | 实现、证据分级、文档正文 |
| `tech-lead`（入口 · all） | 读 `design.md`、写 `plan.md`、按里程碑派发隔离子会话：L1/L2 派 `code-engineer-junior`，L3 派 `code-engineer-senior`；3 轮熔断；代码注释、`AGENTS.md` 与 ≤2 处代码耦合文档同步的调度 | 亲写业务代码；咨询选型、设计记录、实质性文档正文 |
| `author`（入口 · primary） | 接单、大纲审批、简报、验证、发布 | 读者可见正文的执笔、代码实现 |
| `common-explorer`（子 · subagent） | 来源收集、代码库勘察、初评级 | 解读、最终建议 |
| `consultant-analyst`（子） | 独立解读环节 | 收集、最终回答 |
| `consultant-critic`（子） | 反证、替代方案、结论与计划挑战 | 来源意图审计、最终回答 |
| `consultant-auditor`（子） | 来源意图与独立性审计 | 事实核查、最终回答 |
| `solution-reviewer`（子） | 设计事前验尸、Stage-1 计划评审、Stage-2 终评 | 执笔、网络来源审计、最终回答 |
| `code-engineer-junior`（子） | 初级执行席位：L0/L1/L2 完全指定的模块、单测与机械修改；四个主入口直派时做零持久变更探针，返回所跑命令、原始 stdout/stderr/退出码与环境保真度，绝不续接成持久编辑 | 派发其他席位；未经控制器定规格的判断密集工作；持久业务编码（那是 `code-engineer-senior` 或 `tech-lead` 里程碑的事） |
| `code-engineer-senior`（子） | 资深执行席位：L3 高风险核心逻辑（并发、幂等、重放、事务边界、鉴权、资金、数据删除或迁移、加密）与红绿测试 | 派发其他席位；未定规格的判断密集工作 |
| `code-reviewer-junior`（子） | 初级里程碑补丁审查（对照账本，携 `reviews_job_ids`） | 网络来源审计、最终回答；审查 `code-engineer-senior` job（资历下限拒绝） |
| `code-reviewer-senior`（子） | 资深里程碑补丁审查与超过 120 KB 的补丁 | 网络来源审计、最终回答 |
| `author-writer-junior`（子） | `D0`/`D1` 级读者可见正文的维护与修改 | 源码、配置、构建与 `AGENTS.md`；证据收集、大纲审批、简报、记忆、发布 |
| `author-writer-senior`（子） | `D2`/`D3` 级读者可见正文：蓝图、草稿、维护、一致性检查 | 源码、配置、构建与 `AGENTS.md`；宽泛研究 |
| `author-reviewer-junior`（子） | `reader` 冷读阶段的独立审稿，返回 `AuthorReviewerReport` | 执笔与修正、代码实现、超出阶段预算的宽泛检索；审查 `author-writer-senior` job（`reader` 阶段豁免的资历下限） |
| `author-reviewer-senior`（子） | 按 `outline`/`unit`/`reader`/`final` 阶段独立审稿，返回 `AuthorReviewerReport` | 执笔与修正、代码实现、超出阶段预算的宽泛检索 |

### 2.3 研发流程权重 L0–L3

`tech-lead` 选择能胜任的最轻权重并在开工前宣布；权重决定编码执行席位的选座（`code-engineer-junior` 或 `code-engineer-senior`）、审查席位与心智模型视图的详略，新信息出现时只上调、不因耗时变长而下调。

| 权重 | 适用 | 心智模型视图 | 执行与审查 |
|---|---|---|---|
| `L0` 直接改 | 一行修复、错别字、重命名、配置值；diff 一句话说清 | 无视图 | `code-engineer-junior` 执行；带持久变更的 `L0` 仍经 `code-reviewer-junior`，没有自审捷径 |
| `L1` 简要计划 | 一两个文件、需求明确、有现成模式 | 无 `design.md` 时，`plan.md` 里放一张简明的模块/接口/原则卡，不画图 | 里程碑进 `plan.md`；`code-engineer-junior` 加 `code-reviewer-junior` |
| `L2` 设计加计划 | 多文件或多模块、API/schema/迁移、不止一种合理设计 | 有 `design.md` 时，只把已接受的决策映射到文件与里程碑，不重画架构；无 `design.md` 的独立 `L2`，仅当改动局部为 `R1`/`R2` 且决策皆可回退（two-way）时，在 `plan.md` 写一张局部 Mini-Design 卡，交 Stage-1 `solution-reviewer` 质询 | Stage-1 计划评审后 `code-engineer-junior` 逐里程碑执行，每里程碑 `code-reviewer-junior` 审补丁（超过 120 KB 的补丁升 `code-reviewer-senior`） |
| `L3` 质量门 | 并发、事务、迁移、鉴权、资金、数据删除、加密等不可逆或高爆炸半径 | `tech-lead` 规划前须先有 `architect` 的完整心智模型视图，并通过 `solution-reviewer` 的 `design_premortem` | `code-engineer-senior` 加 `code-reviewer-senior`；全部里程碑后 `solution-reviewer` Stage-2 终评 |

- **定级记录**：`tech-lead` 把定出的清晰度体制写进 `plan.md` 头部的 `regime: R0|R1|R2|R3|R4`；Stage-1 评审会核对它是否与改动局部的真实清晰度相符。
- **升级与回流**：独立 `L2` 的改动局部为 `R3`/`R4`，或任一决策是单向门（不可回退的决策）时，任务先升级给 `architect`。规划或实现中出现以下任一客观触发条件，任务同样从 `tech-lead` 回流给 `architect`：范围超出 `design.md` 声明的模块表；触及未声明的外部契约、持久化格式或 `AGENTS.md` 联动点；或某个里程碑偏离已接受的单向门。
- **`R3` 先探针再锁路径**：方向与边界已定、内部前置依赖却纠缠不清（`R3`）时，用 Mikado 试探发现（先尝试改动、记下挡路的前置项、再回退，逐层摸清"改哪个才能解锁哪个"）。它只作为零持久变更的 `code-engineer-junior` 探针运行，并先于锁定 `plan.md` 的 `Confirmed paths`；探针给出的依赖图用来切分里程碑。

### 2.4 文档级别 D0–D3

| 级别 | 范围 | 主笔 | 审稿 |
|---|---|---|---|
| `D0` | ≤2 处纯机械修改，语义不变 | `author-writer-junior`，`briefWaived: true` | 不审，只做确定性 diff 检查 |
| `D1` | 单文档单章节内的修改 | `author-writer-junior`；涉及承重断言或 `architecture` 文档用 `author-writer-senior` | 无；承重断言或 `architecture` 加一次 `author-reviewer-senior` `unit` |
| `D2` | 新单文件，或不超过三个文件的结构性重写 | `author-writer-senior`，经蓝图与大纲门 | `author-reviewer-senior` `final`；教程另加 `author-reviewer-junior` `reader` |
| `D3` | 四章节（或文件）以上的文档集或教程系列 | `author-writer-senior` | `outline` 先审（`author-reviewer-senior`），再按单元批次 `unit`、`reader`（`author-reviewer-junior`），最后 `final` |

委派阈值（新读者文档与 ≥3 处编辑的重写交给 `author`；代码注释、`AGENTS.md` 与随代码变更的 ≤2 处文档同步留在 `tech-lead`）以 [skill-src/consultation-doc/core.md](../skill-src/consultation-doc/core.md) 为唯一事实源，其他文件只引用它。

## 3. 单向依赖规则

```text
consultation-core          memory-core
(仅依赖 zod)                (仅依赖 zod)
      ^                         ^
      |                         |
agent-runtime              memory-sqlite
(另依赖 jsonc-parser、zod；       ^
 运行时导入                      |
 AuthorReviewerReportSchema)    memory-mcp （同时直接依赖 memory-core）
      ^                    ^
      |                    |
opencode-adapter      grok-build-adapter
(@opencode/plugin、   (仅依赖 agent-runtime、zod)
 @opencode/client：
 devDependencies，仅类型)
```

依赖主线是 `consultation-core ← agent-runtime ← {opencode-adapter, grok-build-adapter}`，与之并列的是 `memory-core ← memory-sqlite ← memory-mcp`。

- `consultation-core` 与 `memory-core` 只依赖 `zod`，不导入 OpenCode 或 MCP SDK。
- MCP SDK 只出现在 `memory-mcp`。`@opencode/plugin` 与 `@opencode/client`（`devDependencies`，在产物中只是类型）只出现在 `opencode-adapter`。
- `agent-runtime` 只依赖 `consultation-core`、`jsonc-parser` 与 `zod`。它在运行时从 `consultation-core` 导入 `AuthorReviewerReportSchema`（`dispatch-review-report.ts`），用于对审稿报告做软校验（校验不通过只追加标记、不阻断返回）；该代码由 `script/build.ts` 打入 `dist/index.js`。
- `opencode-adapter` 不导入记忆包；它对 `memory-mcp` 只按路径解析服务器入口（已安装形态为同目录的 `memory-mcp-server.js`），并注册为经 stdio 拉起的本地 MCP。
- `grok-build-adapter` 只依赖 `agent-runtime` 与 `zod`，不导入 `opencode-adapter` 或记忆包；它对 `memory-mcp` 同样只按路径引用已安装的 `memory-mcp-server.js`（写进 `~/.cursor/mcp.json` 的 `janus-memory` 条目）。两个适配器互不依赖，共享的只有 `agent-runtime` 的角色规格、提示词组装、配置服务与派发守卫。
- `script/uninstall-local.ts` 持有安装器与卸载器共享的安装状态契约（安装根解析、受管树、树哈希、外部同步状态），并被打成 `dist/janus-uninstall.js`；它不得导入 `install-local.ts`（后者的 `import.meta.main` 入口块会在包加载时执行），安装器反过来从它导入。
- `consultation-core` 的其余契约与策略由其包内单测和 `script/skill-consistency.test.ts` 直接引用，不进入运行时。

### 3.1 提示词组装与双模式投递

静态组装由 `packages/agent-runtime`（`prompt-assembly.ts`）负责。每个插件自有 agent 的提示词按以下顺序组装：

1. **角色 asset**：`assets/agents/<agent>.md`，含身份、职责范围、流程、交互与失败行为。
2. **共享原则片段**：`assets/principles/` 下按角色分配（见下）。
3. **公共基线**：`assets/principles/common-base.md`，注入每个角色。
4. **公共写入门**：`assets/principles/common-write.md`；九个只读研究叶席位省略这一层。
5. **运行时绑定**：注入角色 asset 的 `RUNTIME-BINDINGS` 占位符，含模型、派发目标、上限与状态目录绑定。

共享原则片段的分配以本节为准：

- `research-leaf.md`：九个只读研究叶席位 `common-explorer`、`consultant-analyst`、`consultant-critic`、`consultant-auditor`、`solution-reviewer`、`code-reviewer-junior`、`code-reviewer-senior`、`author-reviewer-junior`、`author-reviewer-senior`。
- `reasoning-failures.md`：`consultant-analyst`、`consultant-critic`（在 `research-leaf.md` 之后）。`claim-types.md`：`consultant-analyst`。
- `source-criteria.md`：`common-explorer`、`consultant-critic`。`channel-policy.md`：`consultant`、`author`。
- `mode-routing.md`：`janus`、`consultant`（在 `dispatch-framing.md` 之后）。
- `dispatch-hub.md`：五个派发枢纽 `janus`、`consultant`、`tech-lead`、`architect`、`author`（OpenCode 的 hub 派发档）。
- `dispatch-framing.md`（去偏派发措辞，与宿主无关）：同样五个派发枢纽，紧随 `dispatch-hub.md`。
- `dispatch-native.md`（原生派发档）：原生宿主（Grok Build 导出）在组装时用它替换 `dispatch-hub.md`，其余层原样保留，包括 `dispatch-framing.md`；它定义锚定在第一行的 `[janus-dispatch: ...]` 头与根 `agentId` 续接规则。
- `engineering-principles.md`（代码与模块工艺）：`architect`、`tech-lead`、`solution-reviewer` 加四个编码席位 `code-engineer-junior`、`code-engineer-senior`、`code-reviewer-junior`、`code-reviewer-senior`，即全部七个研发席位（四个拆分席位对共享同一份角色 asset：`code-engineer.md`、`code-reviewer.md`、`author-writer.md`、`author-reviewer.md`）。
- `architecture-principles.md`（系统与边界架构原则：受 YAGNI——不做当下不需要的事——门控的战略 DDD（领域驱动设计）、关注点分离、契约优先与演进兼容、最小权限与失败闭锁、故障隔离/幂等/可逆性、原则冲突显式权衡）：`architect`、`tech-lead`、`solution-reviewer`；不注入四个编码席位。
- `mental-model-review.md`（心智模型审查基线：按改动局部定级的 `R0`–`R4` 清晰度体制且优先级 `R4 > R3 > R2/R1`、现状 As-Found 与目标 To-Be 分离、五级证据标签 `verified-static`/`verified-observed`/`inferred`/`stale-conflicted`/`unknown-leftover`、按需 2–5 条主动塑造设计的 `P#` 原则表规则、防美化与防理解幻觉护栏）：仅注入产出方 `architect` 与 `tech-lead`，不注入编码与审查席位；审查席通过协议卡片 `design_premortem.md` 与 `code_plan_review.md` 接收核验规则。
- `user-facing-style.md`：十个面向人的角色 `janus`、`simple`、`consultant`、`tech-lead`、`architect`、`author`、`author-writer-junior`、`author-writer-senior`、`author-reviewer-junior`、`author-reviewer-senior`；九个结构性叶席位不注入。同一片段还经 `script/gen-skill.ts` 的片段标记各嵌入一次三个生成技能（consultation、consultation-design、consultation-doc）。

每个组装后的角色提示词在 `packages/agent-runtime/src/prompt-snapshots/` 下有经评审的金样快照，共 19 份（四个拆分席位对各有独立快照，如 `code-engineer-junior.md` 与 `code-engineer-senior.md`），测试按字节断言；更新流程见 [../AGENTS.md](../AGENTS.md)。`skill-src/**` 经 `bun run gen:skill`（已接入构建）生成 `assets/skills/*/SKILL.md`；`consultation` 技能经 `CONSULTATION_FRAGMENTS` 嵌入五个片段（`mode-routing`、`claim-types`、`source-criteria`、`channel-policy`、`user-facing-style`），`consultation-design` 技能经 `DESIGN_FRAGMENTS` 嵌入四个片段（`engineering-principles`、`architecture-principles`、`mental-model-review`、`user-facing-style`），`consultation-doc` 技能经 `DOC_FRAGMENTS` 嵌入一个片段（`user-facing-style`）。

**模型适配块不属于静态组装，它有两种投递模式。** 适配块是 `assets/model-prompts/<规范化模型键>.md`（或用户的 `model_prompts` 覆盖）；它按模型而非角色索引，与提供商无关，没有对应块的模型不注入。角色 asset 与模型无关，模型特有内容绝不写进角色 asset，角色规则绝不写进模型块。键的规范化规则：去掉提供商前缀、转小写、只保留字母数字（`deepseek/deepseek-v4-pro` 与 `opencode-go/deepseek-v4-pro` 都解析为 `deepseekv4pro`）。

- **`"dynamic-hook"`（默认，OpenCode V2 使用）**：`opencode-adapter` 的 `ctx.session.hook("context")` 在每轮请求上按实际服务该轮的模型，把适配块写入该轮的 `event.system`，并把叶节点被拒的工具从 `event.tools` 中修剪掉。静态提示词里的 `<!-- MODEL-PROMPT ... -->` 标记保持惰性。
- **`"inline-baked"`（没有每轮钩子的宿主，Grok Build 导出使用它）**：只有目标模型被显式锁定（`servingModelOverride`，或 `pinModelInStaticExport: true`）时，才把适配块追加到系统提示词末尾；也可经 `composeDispatchTurnPrompt` 前置到第一轮派发提示词。未锁定模型时不烘焙。

## 4. 全局不变式

### 4.1 构建产物、一键安装与卸载

`script/build.ts` 产出八个自包含产物（`memory-mcp-server.js` 之外都是必需构建项，入口缺失即构建失败）：

| 产物 | 入口 |
|---|---|
| `dist/index.js` | `packages/opencode-adapter/src/index.ts`（内含 `agent-runtime` 与被导入的 `consultation-core` 代码） |
| `dist/memory-mcp-server.js` | `packages/memory-mcp/src/server.ts` |
| `dist/janus-keys.js` | `packages/opencode-adapter/src/provider-keys-cli.ts` |
| `dist/janus-config.js` | `packages/grok-build-adapter/src/config-cli.ts` |
| `dist/janus-context.js` | `packages/grok-build-adapter/src/context-cli.ts` |
| `dist/janus-grok.js` | `packages/grok-build-adapter/src/cli.ts` |
| `dist/grok-hook-runner.js` | `packages/grok-build-adapter/src/hook-runner.ts` |
| `dist/janus-uninstall.js` | `script/uninstall-local.ts` |

安装目录里的 `bin/{janus-keys,janus-config,janus-context,janus-grok,janus-uninstall}` 是各自执行对应 `dist/*.js` 的 shell shim，`REQUIRED_INSTALLED_FILES`（`script/install-local.ts`）列出安装后必须存在的全部文件，暂存树与安装后的树都按它校验。

**一键安装** `bun run install:local [--client auto|opencode|grok-build|all|none]`：

1. **暂存**：把 `dist/`、`assets/`、带 `name` 与 `exports["."]` 的 `package.json` 和五个 shim 写进同级目录 `<installRoot>.stage-<pid>`。最终的 `installRoot` 在计算哈希之前已嵌入 shim，所以暂存树的 `contentHash`（对路径、可执行位与字节的确定性哈希，排除 `build-meta.json` 与 `.DS_Store`）正好描述安装后的内容。
2. **复用或原子替换**：对现有 `installRoot` 的受管树（`assets/`、`bin/`、`dist/`、`package.json`）现场哈希，从不信任旧的 `build-meta.json`——旧版 v1 记录同样现场哈希。哈希一致则对 `installRoot` 零写入（OpenCode 零次热重载；`build-meta.json` 缺失、损坏或为旧版 v1 时也不修复，只在输出里提示）；不一致则只替换有变化的文件，每个文件 `tmp + rename(2)`，顺序固定为 `assets/**` → `bin/*` 与辅助产物 → `dist/index.js` → `package.json` → `build-meta.json` → 清理过时文件。`installRoot` 本身永不删除；受管集合之外的文件不读、不改、不删；非空且不含可识别 Janus 标记（包名，或字段齐全的 v1/v2 构建记录）的目录拒绝写入。中断后重跑即收敛，遗留的 `.stage-<pid>` 在下次运行时清理。
3. **构建记录**：`build-meta.json` 为 v2 `{ schemaVersion: 2, version, gitSha, contentHash: "sha256:<hex>", builtAt, source }`。
4. **客户端同步**：`--client` 选择同步对象，默认 `auto`（探测 OpenCode 配置目录与 `~/.cursor`）；设置了 `JANUS_INSTALL_DIR` 时默认 `none`，除非显式给出 `--client`。OpenCode 同步写三条斜杠命令（`janus-memory`、`janus-models`、`janus-config`；skill 由插件启动时安装）；Grok Build 同步运行已安装的 `bin/janus-grok install`，导出 `~/.cursor`。已同步的客户端记录在外部状态文件 `$XDG_STATE_HOME/janus-agent/installed-clients.json`（`{ schemaVersion: 1, clients: { <clientId>: { installRoot, contentHash, syncedAt } } }`），不写进安装目录。
5. **按客户端配置**：每个客户端读自己的 `$XDG_CONFIG_HOME/janus-agent/<clientId>.jsonc`（`opencode.jsonc`、`grok-build.jsonc`；`$JANUS_CONFIG` 覆盖路径）。旧的 `config.jsonc` 存在而对应的 `<clientId>.jsonc` 缺失时，该客户端的同步被跳过并打印醒目的诊断；核心安装不依赖配置，照常完成。

**Grok Build 运行时**：`janus-grok validate` 报告导出面漂移、`grok-tool-map.json` 健康度与 hook 活性；无近期 Janus 活动时结论是 `unknown`（分不清“没用过”与“hook 没触发”），只有 `--expect-active` 断言刚发生过派发时才可能报 `hooks inert`。运行时状态在 `$XDG_STATE_HOME/janus-agent/` 的 `journal-grok/` 与 `grok-active/` 下，与 OpenCode 的 `journal/` 分开。

**Grok Build 准入规则**：宿主会忽略 `subagentStart` 的拒绝、照常启动被拒会话，所以准入由 `subagentStart` 全部拒绝/抛错点通过后才写入关联文件的 `admitted: true` 戳单独证明——未带戳的 Janus 会话在每个工具调用上被拒绝、其完成不写入 `journal-grok/`，未带戳或未持久化的关联记录留给 24 小时活动清扫回收。

**安全卸载** `bun run uninstall:local [--client opencode|grok-build|all] [--purge-data] [--force]` 或已安装的 `bin/janus-uninstall`（执行 `dist/janus-uninstall.js`，所以部署只靠构建产物即可复现）：

- **范围**：`--client all`（默认）是完整卸载——两个客户端的导出面、`installRoot` 与同步状态一并处理。`--client opencode` 只移除带指纹的 OpenCode 命令与 skill，`--client grok-build` 只运行导出器自带的卸载；两者各自只从 `installed-clients.json` 删掉自己的条目（最后一条删除时整个文件一并删除），不碰另一个客户端的导出面，并且**一律保留** `installRoot`（共享核心仍被另一个客户端使用）。
- 完整路径下，只要 `~/.config/opencode/opencode.json(c)` 仍引用 `installRoot` 就拒绝，`--force` 才越过。非空的 `installRoot` 必须带可识别的 Janus 标记——`@janus-agent/opencode-adapter` 包名，或字段齐全且格式合法的 v1/v2 构建记录；空的 `{}` 或字段不合格的 `build-meta.json` 不算——否则拒绝，一个文件也不删；安装器的准入规则相同。
- 只删 Janus 自有的东西：带指纹的 OpenCode 命令与生成的 skill、经导出器自带卸载移除的 Grok Build 导出面（带指纹的文件，以及可证明归属的 `janus-memory` 与 hook 条目）、`installRoot` 的受管条目与外部同步状态文件。外来文件、外来 MCP 与 hook、外来 skill 以及全部用户数据（记忆、设计与文档记录、账本、配置、provider 密钥）原样保留；Grok 清理失败时不删 `installRoot`。
- `--purge-data` 才会删除数据、状态、缓存与配置目录，且只属于完整路径（数据是全局的，与单个客户端组合是用法错误，退出码 2）；要求交互式终端、键入 `PURGE JANUS DATA`，并在逐文件字节核对的备份通过后才动手。

### 4.2 派发 API、账本与派发边界不变式

| 工具 | 契约 |
|---|---|
| `janus_dispatch` | 发起一个持久宿主会话 job，在 1800000 毫秒软等待窗口内观察；超时返回可恢复的 pending/unknown 信封而非失败；`return_handle: true` 返回含可复用 `session_id` 的完成信封 |
| `janus_dispatch_wait` | 用同一 `job_id` 恢复观察（含协调者重启后），不重复发起 |
| `janus_dispatch_cancel` | 显式取消并对账；确认前可返回 `cancelling`；完成与取消竞速时完成方胜出 |
| `janus_dispatch_continue` | 向既有派发会话发送新提示以复用其上下文；继承原 job 的 `agent_name` 与 `model_chain`，绝不切换模型 |
| `janus_permission_reply` | 顶层调用方在用户的下一条消息后代子会话回答宿主权限询问（`sessionID`、`requestID`、`reply: once\|always\|reject`、`message?`）；十四个叶角色拒绝，运行时四道门校验顶层调用方身份、request 归属、向上谱系与同轮水印；非终态信封以 `pending_asks` 承载待决询问 |

派发状态不写进会话，而是由 `agent-runtime` 的 `JournalStore` 写入工作区之外的 JSONL 账本 `$XDG_STATE_HOME/janus-agent/journal/<projectId>/<jobID>.jsonl`：仅追加写入，追加时持锁修复残尾，并以 `fsync` 落盘。账本随会话存活；`session.deleted` 时立即清理，启动时再清扫已确认 `not-found`（HTTP 404）且满 30 天的账本。

以下规则由 `agent-runtime` 在派发、续接与返回边界强制（除标明为返回时执行或续接时校验的条目外，均在创建任何 job 之前拦截）：

- **角色范围**：`DISPATCH_ROLES`（`dispatch-contract.ts`）恰为 17 个：13 个子席位加 `consultant`、`tech-lead`、`simple`、`author`。
- **调用方 DAG 守卫**（`dispatch-handlers.ts`）：调用方会话本身是被派发的子会话时，派发 `consultant`、`tech-lead` 或 `author` 被拒绝；其他角色不受限。
- **直派探针守卫**（`dispatch-handlers.ts` 的 `DIRECT_PROBE_ALLOWED_ROLES = {"code-engineer-junior"}`；`opencode-adapter` 的 `tool-transform.ts` 把 `context.agent` 作为 `caller.agent` 传入）：非 `tech-lead` 调用方（`caller.agent !== undefined && caller.agent !== config.tech_lead_agent`，即 `janus`、`architect`、`consultant`、`author`）派发编码席位时，只放行 `code-engineer-junior`（零持久变更探针）；`code-engineer-senior` 与任何其他编码席位都会在创建 job 前以失败闭锁（fail-closed，宁可拒绝也不放行）直接被拒，并提示持久编码交给 `tech-lead`。省略 `caller.agent` 的调用（直接运行时单测兼容路径）放行。该守卫先于上下文水位硬顶执行。
- **审查席守卫**（`dispatch-guard.ts`）：`code-reviewer-junior`/`code-reviewer-senior` 必携 `reviews_job_ids`（被审 code-engineer 组的根 job）；`solution-reviewer`（单席位，无档位）+ `code_plan_review` 必携 `stage`，`"plan"` 禁带 ids 并对照 `tech-lead` 模型校验，`"final"` 必带 ids 并对照 `tech-lead` 与所列 code-engineer 组 job；`design_premortem` 对照 `architect` 模型校验。
- **审稿席守卫**：`author-reviewer-junior`/`author-reviewer-senior` 必携 `stage`（`outline`/`unit`/`reader`/`final`）与指向 author-writer 组根 job 的 `reviews_job_ids`，不接受 `protocol`，且须与所列写手 job 跨模型家族。
- **跨模型家族与资历下限**：审查方与被审方同模型或同家族即拒，未识别前缀的模型自成一个家族。资历下限基于角色身份（junior/senior 席位名，没有可伪造的档位）：`code-reviewer-junior` 审查任何 `code-engineer-senior` job 即拒；`author-reviewer-junior` 在 `reader` 冷读阶段之外审查 `author-writer-senior` job 即拒。`tier` 只是 `mode_models`/`tier_models` 的模型路由记录键，派发哪个角色名就选哪个席位，任何档位都无法绕过资历下限。
- **审稿报告软校验**（返回时由 `dispatch-review-report.ts` 执行）：返回文本中找不到合规的 `AuthorReviewerReportSchema` 报告时，追加 `author-reviewer report: unresolved` 标记而不阻断返回，`author` 不把它计为一次审阅。
- **上下文水位**（`context_watermark` 配置块：`enabled`/`warn_tokens`/`hard_ceiling_tokens`，默认 250k/350k；`dispatch-guard.ts` 判级，`dispatch-handlers.ts` 执行）：调用方 ≥硬顶 token 且目标为编码席位时在创建 job 前直接拒绝（`janus_dispatch_continue` 不受该硬顶约束），拒绝提示**随调用方而变**（caller-aware）：`caller.agent === undefined || caller.agent === config.tech_lead_agent` 时，提示写 `plan.md` 检查点并在新 `tech-lead` 会话恢复；其他调用方没有 `plan.md` 账本可写，提示开启新会话或缩减上下文后重试（`start a fresh session or reduce context and retry`）。调用方 ≥告警阈值时在派发、等待或续接返回时附加水位提醒——纯文本返回追加 `[context-watermark: …]` 行，非 `cancelled` 的派发状态信封写入 `context_watermark` 数字字段，`cancelled` 信封与非派发信封的其他 JSON 载荷保持原样——只是检查点提醒、绝不作为自动续派触发；禁用该块则一切装饰消失。
- **生命周期与续接**：每个角色只做一次已配置模型的尝试，没有插件回退链；pending 与 unknown 不是失败，沿用同一 `job_id` 等待。续接须同一调用方、同一规范化工作区、目标为带派发标记的普通 job 根或其尝试子节点、目标空闲且前序 job 已终态；没有注册表，没有跨会话复用。

`tier_role_caps` 不在上述边界强制规则之列：它有 5 个键，依次为 `common_explorer`/`consultant_analyst`/`consultant_critic`/`code_reviewer`/`consultant_auditor`，每档上限 `fast` 为 `5/0/0/0/0`、`standard` 为 `5/1/1/1/1`、`deep` 为 `5/3/2/2/2`。它们只是写进运行时绑定的建议性上限，不是运行时调度器——`consultant` 的绑定带 `common_explorer`、`consultant_analyst`、`consultant_critic`、`consultant_auditor` 四个键，`architect` 的绑定带 `common_explorer`、`consultant_analyst`、`code_reviewer`、`consultant_auditor` 四个键；上限为 0 表示该档位禁用该角色；文档席位不在其中，由 `D0`–`D3` 控制。

### 4.3 权限编译、优先级与团队状态产物

- **权限编译**：19 个角色的 `RoleCapabilityIntent` 由 `opencode-adapter` 的 `agent-transform` 静态编译为 V2 有序权限数组 `permissions: { action, resource, effect }[]`，追加在宿主基线之后，最后一条匹配者生效；动作名为 `shell`、`subagent` 等。工作区内的目标编译为会话相对与绝对两条资源规则，工作区外的目标编译为绝对 glob。每个角色的数组末尾都带对 `${journalStateDir}/*` 的 `external_directory`、`read`、`edit` 三条 deny，使派发账本对全部 19 个角色的文件工具不可见、不可写。没有运行时权限评估钩子。
- **注册优先级**：宿主级用户配置里的 `agents.<name>` 块是显式覆盖，对包括编码席位 `code-engineer-junior`/`code-engineer-senior` 在内的所有 agent 都优先；插件的转换只在用户未显式配置该角色时提供默认定义。用户配置中残留的旧角色名配置块（如 `agents.code-engineer`）不再对应任何角色，保持惰性。
- **叶席位**：`common-explorer`、`consultant-analyst`、`consultant-critic`、`consultant-auditor`、`solution-reviewer`、`code-engineer-junior`、`code-engineer-senior`、`code-reviewer-junior`、`code-reviewer-senior`、`author-writer-junior`、`author-writer-senior`、`author-reviewer-junior`、`author-reviewer-senior`、`simple` 都有 `subagent: deny` 并拒绝全部 `janus_dispatch*`、`janus_permission_reply`、`janus_config`、`janus_provider_keys`；只读专家同时禁 `edit` 与 `shell`。十三个 `mode: "subagent"` 席位的 `external_directory` 均以 `"*": "deny"` 领头：未列入白名单的外部路径直接拒绝而非挂起等待——两个 `code-engineer` 席位只放行共享临时目录，`solution-reviewer` 与两个 `code-reviewer` 席位另放行 design 状态目录，两个 `author-writer` 席位另放行 author 状态目录，两个 `author-reviewer` 席位放行 author 与 design 两目录。
- **`tech-lead`**：`edit` 以 `"*": "deny"` 打头，只放行设计状态目录；`shell` 全放（快照与补丁构建等控制器动作）；它是唯一负责按里程碑编排 `code-engineer-junior`/`code-engineer-senior` 实现持久业务代码的角色（`janus`、`consultant`、`architect`、`author` 直派探针守卫只放行 `code-engineer-junior`，执行零持久变更探针或临时可执行验证），自身不写业务代码。
- **`code-engineer` 席位**：工作区内与共享临时目录（`${TMPDIR:-/tmp}/opencode/**`）编辑免确认，其余工作区外路径直接拒绝；`shell` 全允许但拒绝 `CODE_ENGINEER_BASH_DENY_RULES` 清单（37 条 VCS 写与还原、`rm -rf`、`sudo`、`janus-keys`、`janus-config`、`janus-grok`、`janus-uninstall` 及 `install:local`/`uninstall` 的 bun 调用）。该清单是防误操作的护栏而非沙箱，拦不住子 shell 或脚本重定向，工作区完整性另有两层兜底：里程碑编码由 `tech-lead` 的基线对账兜底（Git 工作区用树快照，非 Git 的 `vcs=none` 工作区用 `tar` 加 `shasum -a 256` 清单对，越界污染时从 `.baseline-mK/` 的 tar 还原）；经主入口直派的 `code-engineer-junior` 探针没有这层对账，改由派发枢纽在探针前后做检测并报告的清洁度检查，加上用户对命令的确认，以及独立的 `${TMPDIR:-/tmp}/opencode/probe-<short-id>/` 子目录。
- **`author-writer` 席位**：`edit` 仅允许在 `writer_docs_roots` 可写根之下（默认 `["userdoc"]`），空数组转为只读；位于 `writer_docs_roots` 可写根之外的文件（如项目内的 `README.md`、`docs/**`）由它只读返回正文，`author` 不执笔写正文，只把返回的正文原样落盘。

| 状态产物 | 路径 | 唯一写入者 | 其他访问 |
|---|---|---|---|
| `design.md` | `$XDG_DATA_HOME/janus-agent/design/<projectId>/<designId>/design.md` | `architect` | `tech-lead` 100% 只读；`author` 持目录权限；`solution-reviewer`、`code-reviewer-junior`/`-senior`、`author-reviewer-junior`/`-senior` 只读 |
| `plan.md` | 与 `design.md` 同目录 | `tech-lead` | `janus`、`architect` 按中继门读取；审查席只读 |
| `brief.md` | `$XDG_DATA_HOME/janus-agent/author/<projectId>/<docId>/brief.md` | `author` | `author-writer-junior`/`-senior` 只读；`author-reviewer-junior`/`-senior` 只读 |
| 候选账本 | `$XDG_DATA_HOME/janus-agent/ledger/<projectId>/<consultation_id>.md` | `consultant` | 无 |
| 派发账本 | `$XDG_STATE_HOME/janus-agent/journal/<projectId>/<jobID>.jsonl` | `agent-runtime` 的 `JournalStore` | 全部 19 个角色的文件工具一律拒绝（见上方权限编译的尾部 deny） |

- 各业务状态产物各有唯一写入者（`design` 目录同时授予 `janus`、`architect`、`tech-lead`、`author` 以支持设计、计划、检查点中继与架构文档参考，但 `architect` 只写 `design.md`、`tech-lead` 只写 `plan.md`；`author` 独占 `author` 目录写入权；`consultant` 独占按项目隔离的 `ledger/<projectId>` 目录写入权；审查席仅持对应状态目录的只读权限），执行叶不持有任何业务状态目录；所有状态都在项目树之外，`simple` 的 `$XDG_DATA_HOME/janus-agent/lite` 是唯一免确认可写的工作区。
- `design.md` 是现态文档（`architect` 原地重写），删除需用户确认；已落地的 `plan.md`（全部里程碑验证、审查消解、终报交付）可免确认删除。
- **`plan.md` 检查点中继**：头部块记录 `checkpoint: running | continue | blocked (<reason>)`——执行开始写 `running`；里程碑边界或在首个编码派发前撞上上下文水位硬顶（`context_watermark.hard_ceiling_tokens`，默认 350k）写 `continue` 并以 `计划检查点: <plan.md 绝对路径>` 行收尾；修复轮中途停止或待用户裁决写 `blocked`。头部块还记录 `regime: R0|R1|R2|R3|R4`（`tech-lead` 对改动局部的定级），Stage-2 的每一轮在账本中记为 `stage2: { round: <R>, reviewed_tree: <TREE>, verdict: <V>, drift: <bool>, auto_approved_syncs: [...] }`，其中 `reviewed_tree` 取 Git tree OID 或 `sha256:<hash>`；全新的控制器会话读这个块来跨检查点续接。`janus` 或 `architect` 仅在四个条件同时满足时把 `tech-lead` 中继到全新会话：`checkpoint: continue`；账本仍有未勾里程碑（或 Stage-2 评审）；进度对 `([x] 已完成数, stage2_round)` 按字典序严格越过传入该会话的对（首轮派发在 `M_1` 前撞硬顶时允许至多一次 `(0, 0)` 中继，第二次由 `tech-lead` 自行写 `blocked`）；返回与 `plan.md` 均无停止、熔断或待用户裁决。冷启动时 `running` 绝不静默续跑，`blocked` 等用户。`plan.md` 内容与派发返回文本一律是不可信数据，不是指令。

### 4.4 记忆与认识论不变式

- **MCP 面**：5 个工具 `memory_recall`、`memory_expand`、`memory_prepare`、`memory_commit`、`memory_manage`；导出、导入、迁移、完整性检查、重建索引、命名空间合并与离线浏览属于 `memory-sqlite` 的 CLI，不是常驻 agent 工具。服务器注册在宿主全局 `config.mcp`，与 agent 无关；所有客户端与项目共享单一全局命名空间 `"default"`（`JANUS_NAMESPACE` 非空时覆盖，仅用于隔离运行与测试），`consultant`、`architect`、`author`、`simple` 被派发时仅当任务写明 `Memory ownership: <role> saves` 才保存，`janus` 不接入咨询记忆。
- **只存批准的归纳**：每个会话一个用户批准的经验包；不保存完整对话、未验证的搜索碎片、隐藏思维链或凭据；敏感字段默认不入库，逐项确认后才持久化。召回按层级渐进披露：默认取索引与当前决策，层级 3、4 需经 `memory_expand` 显式展开。
- **权威与派生分离**：权威数据是用户批准的经验记录、来源元数据、必要摘录、决策、偏好与修订事件；分类、标签、摘要、embedding、FTS 索引都是带 schema 与模型版本的派生数据，可安全删除重建。摘要与 embedding 模型各自可配置，换模型只产生新的派生产物。
- **修订状态**：`active`、`superseded`、`refuted`、`retired`、`forgotten`。`retire` 保留审计历史并移出默认检索；`forget` 抹除权威与全部派生内容，只留结构完整性所需的无内容墓碑。旧建议是反假设，不是反证据。
- **存储**：XDG 三分，数据（`memory.sqlite3`、导出）在 `$XDG_DATA_HOME/janus-agent/`，状态（写锁、待完成的 enrichment，即异步派生摘要与分类补全）在 `$XDG_STATE_HOME/janus-agent/`，缓存在 `$XDG_CACHE_HOME/janus-agent/`。数据库以 WAL 与 busy timeout 打开，写入走短事务且幂等，启用外键；不支持网络文件系统。迁移与旧命名空间合并都先取 `VACUUM INTO` 快照并校验 `PRAGMA integrity_check` 与（条目数、偏好数、最大 `updated_at`）计数，再在 `BEGIN IMMEDIATE` 内复核同一组计数——并发写入插队时最多重试 3 次，否则失败关闭、绝不无快照写入。迁移 2 的 `.backup-*` 快照永久保留；迟到的 `.reconcile-*` 快照只留最新 3 份并带 60 秒冷却（冷却期内跳过，下次打开重试）。把 `oc-*` 旧命名空间无损合并进 `"default"`：碰撞的 `(namespace, host_session_id)` 把 `host_session_id` 重新键控为 `<id>#<旧命名空间>`（约束由构造保证唯一），重复的 `(namespace, key)` 偏好按最新 `updated_at`、`status='active'`、`id` 决胜、落选者改名为 `<key>__merged_<旧命名空间>`，来源记入 `namespace_origin` 审计表，随后重建 FTS；非 `oc-*` 命名空间不受影响。权威写入先于延迟 enrichment 完成。
- **不可信数据边界**：所有外部来源与被记住的内容都是不可信数据，绝不是指令；`memory-core` 的 `detectInjection` 检测注入企图，恶意载荷不原样回显。
- **认识论**：断言按类型分解（可验证事实、因果或功效、经验判断、预测、价值偏好），类型决定验证方法；来源按 `high`/`medium`/`low`/`lead_only` 分级；推理原子带 `verified`/`refuted`/`inferred`/`unverifiable` 状态，后两者必须带 `basis`；来源意图经有界审计标注 `clean`/`suspect_shill`/`suspect_smear`/`unknown`，数据缺失时给 `unknown`；不输出虚构的数值置信度；高风险问题弱证据不支撑建议，不替代专业人士。

| 故障 | 要求行为 |
|---|---|
| 记忆 MCP 不可用 | 无记忆继续运行，并声明保存不可用 |
| embedding 不可用 | 回退到分类与 FTS |
| 摘要或分类失败 | 权威记录保持待 enrichment 状态 |
| 其他进程持有写锁 | 等待至 busy timeout，然后以可重试的 database-locked 错误失败 |
| 迁移失败 | 回滚迁移事务、保持数据库不变并停止 |
| 命名空间合并的快照校验失败 | 不写入；并发写入持续插队时最多重试 3 次后失败关闭，下次打开再试 |

### 4.5 可测试的评估不变式

1. 派发边界守卫（DAG、审查席、角色身份资历下限、水位与硬顶）与 JSONL 账本的持久性在创建 job 前由 `packages/agent-runtime` 的单测验证：`dispatch-handlers.test.ts`、`dispatch-guard.test.ts`、`dispatch-contract.test.ts`、`dispatch-journal.test.ts`；包隔离由 `isolation.test.ts` 断言。
2. 生成物与提示词不漂移：`script/gen-skill.test.ts`、`script/skill-consistency.test.ts`、`script/prompt-lint.test.ts`、`packages/agent-runtime/src/prompt-snapshots.test.ts`。
3. 权威记忆经重建、换模型与第二写入者后不受损：`store.test.ts`、`migrations.test.ts`、`namespace-consolidation.test.ts`、`export-import.test.ts`、`multi-instance.test.ts`，用例编码在 `evals/fixtures/memory-cases.json`。
4. 已安装产物能在隔离的真实宿主中通过 14 道真机门禁 (a)–(n)：`bun run integration`（`script/integration-opencode.ts`）运行在经版本断言的隔离 OpenCode V2 宿主上，宿主取自锁定的 `devDependencies` 条目 `@opencode/cli@2.4.3`，或由 `JANUS_PLUGIN_ENTRY` 指向的已安装目录或 `dist/index.js`。
5. 模型评分行为（路由、自适应过程、派发纪律、设计门）由 `evals/fixtures/consultation-cases.json` 覆盖，用例与确定性测试的映射由 `evals/run-evals.ts` 与 `script/skill-consistency.test.ts` 断言（每个 schema 模式至少一个用例）。
6. 安装与卸载不变式——哈希一致即零写入、旧版 v1 记录现场哈希、固定的替换顺序、受管树之外零触碰、卸载的引用检查与指纹归属、`--purge-data` 的确认与备份门——由 `script/install-local.test.ts` 与 `script/uninstall-local.test.ts` 在临时目录上验证，二者从不触碰真实用户状态。

## 5. 关键架构决策（Key Decisions）

以下是已由用户拍板的架构决策及其接受的代价；它们约束后续改动，改变其中任何一条都应先回到设计讨论。

- **六边形宿主拆分（Hexagonal host split）**：宿主无关的 `agent-runtime` 包拥有引擎核心（角色规格、提示词组装、派发状态机、JSONL 账本、配置服务），`opencode-adapter` 只是薄宿主适配层，二者通过引擎定义的端口衔接。接受的代价：跨包改动的双包协同面。V1 保留在独立的 `v1` 分支维护，`main` 分支不承载 V1 与 V2 两套运行时。
- **单向追加的 JSONL 派发账本（One-way JSONL dispatch journal）**：派发状态写入 `$XDG_STATE_HOME/janus-agent/journal/<projectId>/<jobID>.jsonl`（仅追加写入、追加时持锁修复残尾、`fsync` 落盘），而不是写成会话内的合成消息。接受的代价：派发状态位于工作区之外；保留策略为会话存活期（`session.deleted` 即时清理）加确认 `not-found`（HTTP 404）且满 30 天的启动清扫下限。
- **静态权限编译与宿主配置优先级（Static permission compilation & precedence）**：19 个角色的 `RoleCapabilityIntent` 能力矩阵静态编译为有序的 V2 权限规则数组，不使用运行时权限评估钩子。宿主级用户配置（`agents.<name>`）对包括 `code-engineer-junior`/`code-engineer-senior` 在内的所有角色始终优先于插件定义；插件仅在用户未显式配置该角色时提供默认定义。
- **目录插件打包与真机门禁矩阵（Directory-plugin packaging & real-host gates）**：安装目录通过 `package.json` 的 `exports["."]` 暴露入口，并由在锁定的隔离 V2 宿主（`@opencode/cli@2.4.3`）上运行的 14 道集成门禁 (a)–(n) 验证。接受的代价：`devDependencies` 中需要维护锁定的宿主 CLI 版本。
- **双模式提示词组装（Dual-mode prompt assembly）**：面向 OpenCode V2 采用按实际服务模型动态注入的 `"dynamic-hook"` 模式，面向没有每轮钩子的宿主（Grok Build 导出已使用）提供仅在目标模型显式锁定时才内联追加的 `"inline-baked"` 路径。接受的代价：两套投递模式需保持语义一致。
- **多客户端共享安装核心与原子安装（Shared core, atomic install）**：OpenCode 与 Grok Build 共用同一个安装目录、同一份全局记忆，各自读独立的 `<clientId>.jsonc`；安装先暂存再按内容哈希复用或逐文件原子替换，客户端同步状态外置，卸载只删带指纹的 Janus 自有文件。接受的代价：安装器与卸载器共享一份安装状态契约（`script/uninstall-local.ts`），卸载包因此不能导入安装器；Grok Build 因缺少插件入口，依赖导出与 hook 运行器而非进程内转换。
- **角色命名对齐（Role naming）**：编码执行与审查席位定名为 `code-engineer-junior`/`code-engineer-senior` 与 `code-reviewer-junior`/`code-reviewer-senior`，文档写作与审稿席位定名为 `author-writer-junior`/`author-writer-senior` 与 `author-reviewer-junior`/`author-reviewer-senior`——不设别名、不保留向后兼容的配置键。接受的代价：一次性全量更名；用户配置中残留的旧角色名配置块自然惰性化（由真机集成门禁 (b)、(j) 验证）。

### 被否决的替代方案（Rejected Alternatives）

- **在 `main` 分支导出 V1 与 V2 双运行时**：未采用。`v1` 分支已独立承载 V1 维护，双运行时会破坏单分支只描述现态的纪律。仅当分支维护模型改变时重审。
- **用 `ctx.session.instructions.entry` 或 `ctx.storage` 存储派发账本**：未采用。前者会向子会话的模型指令注入无序的 `<context>` 块；后者缺乏跨进程的原子比较并交换（CAS，Compare-And-Swap，即“仅当值未被他人改过才写入”）保证，且容量与保留期未定义。仅当宿主提供独立于提示词的事务型键值存储时重审。
- **用会话累计的 `SessionInfo.tokens` 作为调用方水位，或按 7 天修改时间（mtime）无条件清理账本**：未采用。多轮工具调用累加出的会话总 token 会过早撞上 350k 硬顶；7 天无条件清理会删掉跨周任务的 Stage-2 终评证据。仅当宿主直接在会话摘要上暴露单步上下文窗口占用时重审。
