# 跨 Harness 统一记忆（SIM v2）

**[English](UNIFIED-MEMORY.md)** | **[简体中文](UNIFIED-MEMORY.zh-CN.md)** · [返回 README](../README.zh-CN.md)

---

现代 AI 辅助开发往往跨多个工具协同进行：你可能在 **Codex** 中写功能、用 **Claude Code** 重构、用 **官方 GitHub Copilot CLI** 排查问题、用 **Gemini** 做方案审阅，再用 **OpenClaw** 跑自动化任务。如果缺少共享记忆，同一个坑会在不同代理间反复踩，多处 Skill 目录也会逐渐漂移。

Harness Hub 内置了**纯 Node 跨 Harness 统一记忆引擎（`sim.v2`）**，无需 Python、零第三方依赖，且默认开箱零个人数据。

## 架构总览

```mermaid
flowchart LR
  subgraph Inputs["写入入口与本地信号"]
    UI["Web 统一记忆控制台<br/>(/api/kb*, /api/skills*)"]
    CLI["bin/harness-memory.mjs"]
    Native["本机原生记忆探测（只读）<br/>AGENTS.md / CLAUDE.md / GEMINI.md / Copilot"]
    Reflect["双语增量复盘扫描器<br/>.learnings 与通用摩擦模式"]
  end

  subgraph Engine["纯 Node SIM v2 引擎（server/memory/*）"]
    Lock["跨平台排他锁 + 敏感脱敏<br/>(lock-io.mjs & schema.mjs)"]
    Log["追加式事件日志<br/>data/attempts.jsonl + data/problems.seed.json"]
    Views["物化 JSON 视图<br/>memory.json / skill-catalog.json / freshness.json"]
    Docs["分层 Markdown 文档<br/>CURRENT / INDEX / SIM / ROBUST / TRANSFER / STALE / SKILLS"]
    Search["Latin + CJK 加权检索与<br/>CRSI 跨代理迁移复核"]
    Skills["多根目录 Skill 治理矩阵<br/>双 SHA-256 + LCS Diff + 显式确认软链"]
  end

  UI & CLI --> Lock
  Lock --> Log
  Log --> Views
  Views --> Docs
  Views --> Search
  Native & Reflect --> UI
  Skills --> Docs
  Docs -->|"日常轻量快读（CURRENT.md）"| Harnesses["任意 AI 编程代理"]
```

## 零隐私干净初始化

统一记忆默认完全空白，不会预置任何个人路径、私有规则或历史项目记录。

```bash
# 通过 Harness Hub 主 CLI 初始化（默认 ~/.harness-hub/memory 或工作区 .harness-memory）
node bin/harness-hub.mjs init

# 可选附带 3 条通用工程示例条目
node bin/harness-hub.mjs init --with-examples

# 或直接调用独立记忆 CLI
node bin/harness-memory.mjs init --with-examples
```

记忆目录解析优先级（`server/memory/config.mjs`）：

1. 显式传入的 `--memory-dir` / `memoryDir` 参数。
2. 环境变量 `HARNESS_HUB_MEMORY_DIR`、`HARNESS_MEMORY_DIR` 或 `HARNESS_KB_DIR`。
3. 当前工作目录或已配置工作区下已存在的 `.harness-memory/`。
4. 跨 macOS、Linux 与 Windows 统一的默认用户数据目录 `<home>/.harness-hub/memory`（`~/.harness-hub/memory`）；当 `<home>/.harness-hub/memory` 尚不存在时，自动发现并兼容已存在的 Windows `%LOCALAPPDATA%\harness-hub\memory`（或 Linux/POSIX `$XDG_DATA_HOME/harness-hub/memory`）。

### 初始化生成的文件结构

- `memory.config.json` — 可编辑配置文件，包含语言（`en` / `zh`）、纳管代理列表、常驻护栏、可选 `domainCwdPatterns`、`skillRoots`、`customSecretPatterns` 及 `frictionPatterns`。
- `data/problems.seed.json` — `sim.v2` 基础种子文件（默认空数组；指定 `--with-examples` 时生成 `atomic-json-state-writes`、`ci-timeout-recalibration` 与 `preserve-diverged-skill-variants` 3 条通用工程示例）。
- `data/attempts.jsonl` — 追加式事件日志（`attempt`、`verify`、`alias`）。
- `data/memory.json`、`data/skill-catalog.json`、`data/freshness.json` — 每次写入后自动原子重建的物化视图。
- 分层 Markdown 文档：`CURRENT.md`、`INDEX.md`、`SIM.md`、`ROBUST.md`、`TRANSFER.md`、`STALE.md`、`SKILLS.md`。

## 分层文档模型

借鉴 Self-Improvement Memory（SIM）思想，将日常低 Token 读取与深度演化历史分离：

| 文档 | 读取场景 | 核心内容 |
| --- | --- | --- |
| `CURRENT.md` | 日常任务（优先只读） | 精炼的核心护栏与当前环境摘要，大幅节省上下文 Token。 |
| `INDEX.md` | 排障与检索路由 | 全部问题、护栏、合并别名与 Skill 状态计数的紧凑索引表。 |
| `SIM.md` | 深度复盘与审计 | 完整经验演化链：原因分析、预期修复目标、实测状态、证据、跨代理验证矩阵与迁移规则。 |
| `ROBUST.md` | 治理方法论 | 去重原则、验证闭环与防回归规范。 |
| `TRANSFER.md` | 跨代理复用准则 | `direct`、`recalibrate`、`extend` 与 `setting-specific` 四类迁移策略说明。 |
| `STALE.md` | 过期隔离 | 已替代或过期经验的隔离归档，避免污染活跃检索。 |
| `SKILLS.md` | 跨代理 Skill 一致性 | 多根目录 Skill 哈希清单，标出一致副本、分叉副本与未软链物理重复。 |

## 经验演化闭环（Attempt / Verify / Alias）

每条工程经验均以可审计的追加事件记录：

- **条目类型** — `problem`（问题）或 `guardrail`（护栏）。
- **变更动作** — `add`、`retain`、`revise`、`replace`、`remove`。
- **产物类型** — `skill`、`rule`、`memory`、`script`、`paper`、`catalog`。
- **观测状态** — `unmeasured`、`confirmed`、`partial`、`regressed`、`paper-only`。
- **安装状态** — `active`、`superseded`、`reverted`、`reference`。
- **迁移模式** — `direct`、`recalibrate`、`extend`、`setting-specific`。

验证结果不会直接覆盖旧记录，而是向 `data/attempts.jsonl` 追加 `verify` 事件以更新 `verified_on` / `tested_on` 矩阵并保留验证历史；重复问题编号通过 `alias` 事件无损合并。所有写入在跨平台排他锁保护下先经 `scrubSecrets` 自动脱敏，再通过临时文件 + `fsync` + 原子重命名落盘。

## 中英文加权检索与 CRSI 迁移复核

- **Latin + CJK 二元分词评分** — `GET /api/kb/query?q=...` 综合标题、领域、原因、证据与别名加权打分，同时精准支持英文词元与中文双字切分。
- **CRSI 跨代理迁移复核** — 传入 `forHarness=<代理>` 与/或 `forModel=<模型>` 时，自动依据 `transfer_mode`、`recheck_on` 条件与 `verified_on` 矩阵标记出在目标代理或新模型上需要重新校准、扩展或补验的条目。

## 多根目录 Skill 治理矩阵

不同编程代理通常维护各自的 Skill 根目录：

- `~/.agents/skills`（共享根目录）
- `~/.codex/skills`
- `~/.claude/skills`
- `~/.copilot/skills`
- `~/.gemini/skills` 与 `~/.gemini/config/skills`
- `~/.openclaw/workspace/skills`（默认标记 `linkable: false`）
- 当前工作区下已存在的 `.agents/skills` 与 `.claude/skills`

`server/memory/skills.mjs` 为每个 Skill 目录计算 **双 SHA-256 哈希**（`SKILL.md` 哈希 + 完整目录树哈希，对 UTF-8 文本文件自动统一 CRLF 换行与 UTF-8 BOM，避免跨平台 Git 检出误报分叉），自动识别一致副本、未软链物理重复与内容分叉，支持通过 `GET /api/skills/:folder` 查看 **LCS 统一 Diff**，并提供安全可控的 **显式确认软链统一**（`POST /api/skills/:folder/link`）：

- 检测到内容分叉时拒绝盲目覆盖。
- 严格校验真实路径根目录边界（`assertPathUnderRoots`）与 `linkable: true`。
- 必须由调用方显式传入 `confirm: true` 方可执行链接创建（Windows 下默认使用无需管理员权限的 NTFS 目录联接 `junction`，当目标卷不支持联接时自动回退为目录复制）。

## 本地只读原生记忆探测与复盘扫描

- **本机原生记忆探测（`server/memory/native-probes.mjs`）** — 仅在本地只读检测 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、Copilot 指令文件及原生记忆目录，绝不修改原文件，也不发起任何跨机 SSH 访问。
- **双语增量复盘扫描（`server/memory/reflection.mjs`）** — 通过 `POST /api/kb/scan` 增量扫描本地 `.learnings/*.md` 与通用中英文摩擦模式，提炼可沉淀至 `attempts.jsonl` 的候选经验。

## API 与命令行速查

### HTTP 接口

| 接口 | 说明 |
| --- | --- |
| `GET /api/kb?search=&domain=&kind=&harness=&unresolvedOnly=0` | 获取统一记忆总览、统计卡片、条目、别名、新鲜度、原生记忆与文档。 |
| `GET /api/kb/doc/:name` | 读取分层渲染文档（`CURRENT.md`、`INDEX.md`、`SIM.md` 等）。 |
| `GET /api/kb/query?q=&domain=&forHarness=&forModel=` | Latin + CJK 加权检索与可选 CRSI 迁移复核。 |
| `POST /api/kb/attempts` | 追加脱敏后的 `attempt` 事件并自动重建视图。 |
| `POST /api/kb/attempts/:id/verify` | 追加实测验证证据并更新 `verified_on` 矩阵。 |
| `POST /api/kb/aliases` | 将重复问题 ID 合并指向主条目 ID。 |
| `POST /api/kb/refresh` | 手动触发 JSON 视图与 Markdown 文档的原子重建。 |
| `POST /api/kb/scan` | 执行本地双语增量复盘扫描。 |
| `GET /api/skills` 与 `GET /api/skills/:folder` | 查看多根目录 Skill 治理矩阵与 LCS 统一 Diff。 |
| `POST /api/skills/:folder/link` | 显式确认软链统一（须传入 `{ targetRoot, confirm: true }`）。 |

### CLI 用法（`bin/harness-memory.mjs`）

```bash
# 初始化干净的统一记忆目录（可选附带通用工程示例）
node bin/harness-memory.mjs init --with-examples

# 重建物化 JSON 视图与 Markdown 文档
node bin/harness-memory.mjs build

# 检索问题与护栏（可选指定目标代理做迁移复核）
node bin/harness-memory.mjs query --q "timeout" --for-harness claude-code

# 查看多根目录 Skill 状态或执行本地复盘扫描
node bin/harness-memory.mjs skills
node bin/harness-memory.mjs scan
```
