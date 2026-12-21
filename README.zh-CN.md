<div align="center">

# Harness Hub

**零依赖、跨端响应式的本地与局域网 AI 编程代理工作台，内置桌面/网页应用自动发现与跨 Harness 统一记忆（SIM v2）。**

**[English](README.md)** | **[简体中文](README.zh-CN.md)**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.16.0%20%7C%2024%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/第三方依赖-0-0f766e)](#系统架构)
[![Module Format](https://img.shields.io/badge/ESM-纯%20Node-2563eb)](#系统架构)
[![Responsive PWA](https://img.shields.io/badge/多端适配-iPhone%20%7C%20iPad%20%7C%20Desktop-7c3aed)](#iphone-ipad-与桌面端体验)
[![License: MIT](https://img.shields.io/badge/协议-MIT-475569)](LICENSE)

</div>

---

Harness Hub 将本机已登录运行的 AI 编程代理、局域网内的其他主机、桌面与网页 AI 应用以及跨代理统一工程记忆汇聚到一个轻快、自托管的 Web 工作台中。项目采用纯 Node.js ESM 实现，零第三方运行时依赖，启动即自动发现可用代理与局域网节点，通过 Server-Sent Events（SSE）实时流式呈现对话，并深度适配 iPhone、iPad 与桌面端浏览器。

## 产品演示与界面一览

<div align="center">
  <a href="docs/assets/harness-hub-demo.mp4">
    <img src="docs/assets/harness-hub-preview.gif" alt="Harness Hub 1080p 产品发布演示预览" width="900">
  </a>
  <p>
    <strong>查看完整 1080p 产品演示视频：</strong> <a href="docs/assets/harness-hub-demo.mp4">docs/assets/harness-hub-demo.mp4</a> · <a href="docs/assets/harness-hub-poster.jpg">封面帧</a>
  </p>
</div>

> **隐私说明：** 演示素材在隔离浏览器配置中使用合成会话与文档专用局域网地址（`192.0.2.x`），不使用真实会话、账号、主机名、路径或令牌。自部署时，界面仅读取本机与受信任节点的真实会话及本地统计。刷新素材时，先在 `18977` 端口启动隔离的 `--demo` 实例，按需单独安装 `playwright-core` 并设置 `HARNESS_HUB_PLAYWRIGHT`、`HARNESS_HUB_BROWSER`，再运行 `node bin/capture-showcase.mjs --video`（需 `ffmpeg`）。

| 统一助手（智能派活、已有上下文复用与验收升级） | 工作台（实时 SSE、KaTeX 公式、Mermaid 图表与血缘链条） |
| :---: | :---: |
| ![统一助手主界面](docs/assets/00-unified-assistant.png) | ![工作台对话](docs/assets/01-workspace-chat.png) |
| **自动发现、主机资源水位与真实本地用量** | **零仪式 mDNS 局域网节点与桌面/网页 AI 应用** |
| ![自动发现与本地用量](docs/assets/02-discovery-usage.png) | ![局域网节点与应用启动台](docs/assets/03-lan-nodes-apps.png) |
| **独立技能与模型治理页签（零反代）** | **跨 Harness 统一记忆（SIM v2，浅色主题）** |
| ![技能与模型目录](docs/assets/04-skills-models.png) | ![统一记忆 SIM v2](docs/assets/05-unified-memory.png) |
| **iPad 中文界面 · 统一助手（实时 EN / 中文切换）** | **iPhone 移动端 PWA · 五页签自适应** |
| ![iPad 中文界面](docs/assets/06-ipad-zh.png) | <img src="docs/assets/07-iphone-mobile.png" alt="iPhone 移动端界面" width="300"> |

## 核心亮点

- **统一助手发图** — 主助手选择支持图片的执行引擎。新建或续聊时，子会话收到原始附件，刷新统一助手后仍可查看历史图片。
- **会话标题** — Hub 在本地整理从原始问题生成的标题，统一助手也会使用调度模型生成的标题，并保留手工和原生明确设置的标题。设置 `HARNESS_HUB_ASSISTANT_AUTO_SESSION_TITLES=true` 后，可用已配置的助手模型根据脱敏的首条回复摘要精炼子会话标题。
- **统一助手投递恢复** — 消息持久化幂等回执。网关短暂故障或重启后，浏览器先查回执，仅在 Hub 未接受消息时重发。显式指定的型号在所选引擎目录内时会保留；显式工作区必须存在。Codex 原生会话已不存在时，仅当用户未要求同一会话且未禁止重试，才可在原工作区新建。
- **统一助手模型健康** — 状态接口与技能/模型页展示限流或反复瞬态故障后的冷却。自动选型会在有健康替代时优先使用，不会静默替换用户显式指定的型号。
- **主控 Responses API** — 配置端点和模型后，可设置 `HARNESS_HUB_ASSISTANT_WIRE_API=responses`，或在单个服务商配置中设定 `"wireApi": "responses"`。默认沿用 Chat Completions。
- **工作台发送图片** — 在新建或已有对话中选择文件、粘贴剪贴板图片或拖放上传。发送前可以预览和移除，发送后可以在消息中打开原图。每条消息支持最多 4 张 PNG、JPEG、GIF 或 WebP 图片，单张最多 5 MiB，合计最多 12 MiB。本机 Codex、支持附件的 Copilot CLI 和 Claude Code 的标准打印模式可在所选模型支持视觉时接收图片。其他连接会提示并保留草稿。原图存放在 Hub 的本机数据目录，删除对话时会删除 Hub 保存的副本。
- **五大独立顶栏视图** — 清晰划分为 **统一助手**（主 Agent 统一对话派活、已有会话上下文匹配、执行追踪与验收升级）、**工作台**（多代理会话、启动台、实时流式对话与跨端协作）、**发现与应用**（本机引擎与 TCP 探活延迟、主机 CPU/内存/磁盘/运行时间水位条、真实本地活跃度与已记录 Token 用量、只读 OpenClaw Cron 看板、局域网节点及桌面/网页 AI 应用）、**技能与模型**（跨代理双 SHA-256 Skill 治理矩阵 + 零反代官方/本地模型目录一键发起会话）以及 **统一记忆**（SIM v2 知识库控制台）。
- **统一助手（主 Agent 智能派活与结果验收）** — 直接在统一入口对话，由可配置的主调度模型（支持通过 `HARNESS_HUB_ASSISTANT_BASE_URL` 接入任意 OpenAI 兼容 `/v1` 端点、自动发现本机 Ollama 模型，或使用零配置的内置智能路由器）结合任务难度、本地用量遥测与已有会话上下文完成选型。内置「以能解决问题为底线」的能力护栏（禁止把高难度代码任务降配到弱模型或无工具引擎），命中相关活跃上下文时直接向已有会话发消息，支持 **自动派活** 与 **先看方案** 两种模式，在子会话结束后执行结果验收，未达验收时支持一键或受控自动升级重试。
- **30 秒开箱即用** — 默认安全监听 `127.0.0.1:18788`；内置双语 `--demo` 沙盒无需预装任何 CLI 即可体验全部界面；`--lan` 自动启用加盐 `scrypt` 登录并打印局域网二维码；局域网内其他 Windows、macOS、Linux 主机运行 `--mode node` 即可免仪式自动接入。
- **零仪式本机、局域网与应用自动发现** — 自动探测本机已安装的代理（Codex、Claude Code、官方 GitHub Copilot CLI、Gemini CLI/API、OpenClaw、Ollama）及运行中的本地/局域网端点与 TCP 延迟（Ollama `:11434`、OpenClaw 网关、Codex app-server、Antigravity 守护进程），内置桌面与网页 AI 应用发现（Muse、Gemini、Claude Desktop、ChatGPT、Cursor、Ollama 及自定义连接器），并通过纯 Node UDP 多播 mDNS（`_harness-hub._tcp.local`）直连局域网节点。对更严格的网络环境可选配置 `HARNESS_HUB_NODE_TOKEN`。
- **Hub 与原生会话双向同步** — 在 Harness Hub 发起或续聊会话时，直接通过各官方 CLI 原生恢复参数写回（`codex exec resume`、`claude --resume`、`copilot --resume=`）；你在原生 CLI 或桌面端继续产生的最新轮次也会自动合并去重同步回 Harness Hub，避免侧边栏重复会话或读回过期历史。
- **真实本地用量、主机遥测与只读 OpenClaw Cron（零反代）** — 仅从官方本地记录（Codex `state_5.sqlite`、Claude JSONL `usage`、Copilot 与 OpenClaw 只读 SQLite）汇总真实会话数、近 7 天活跃度与已记录 Token（零估算、零反代），配套跨平台主机资源水位条与不触发网关重载的只读 OpenClaw Cron 任务看板。
- **跨 Harness 统一记忆（SIM v2）与技能治理** — 纯 Node 分层记忆引擎（`CURRENT.md`、`INDEX.md`、`SIM.md`、`ROBUST.md`、`TRANSFER.md`、`STALE.md`、`SKILLS.md`），提供追加式事件日志、中英文二元分词检索、三态解决筛选（`resolved` / `observing` / `action_needed`）、CRSI 跨代理迁移复核、分组只读原生记忆探测、支持 `dryRun` 的增量复盘扫描，以及独立 **技能与模型** 页签（双 SHA-256 哈希、完整 `SKILL.md` 预览、LCS 统一 Diff、分叉保护与显式确认软链）。
- **富文本渲染与深度工作台体验** — 内置纯本地离线 KaTeX 数学公式与严格沙盒 Mermaid 图表（零 CDN）、受 `allowedRoots` 约束的 Media Lightbox 图片/SVG 灯箱、活动与未读通知铃铛（待审批项一律跳转完整审批栏检查，绝不盲点一键放行）、运行中后续消息队列与 Mid-Turn Steer、Prompt Jump Rail、计划与实时进度条、双页签跨代理交接/协同问答（Handoff & Relay）面板、4 类标准化交互审批栏（`approval` / `user_input` / `form_elicitation` / `exit_plan_mode`）、支持逐文件钻取与行级批注的 Git Diff 抽屉、`/` / `@` / `$` 补全、URL Hash 直达路由（`#view=...`、`#session=...`）及 `Cmd/Ctrl+K`（`Cmd/Ctrl+J`）命令面板。
- **iPhone、iPad 与桌面端 PWA 体验** — 完整支持 `viewport-fit=cover` 与四向 `env(safe-area-inset-*)` 安全区、横竖屏手机与 iPad（`<=1024px`）`visualViewport` 软键盘避让、`>=44px` 触控目标、`16px` 移动端输入框防 iOS Safari 自动放大、`85vw` 侧滑会话抽屉、手机底部弹出面板、iPad 与桌面端分栏布局、明暗主题以及中英文实时切换。
- **全栈 EN / 中文 双语切换** — 主顶栏与局域网登录页均内置实时 `EN / 中文` 切换按钮（按浏览器持久化保存，默认遵循服务端 `--lang en|zh` 或 `HARNESS_HUB_LANG=en|zh`）；`harness-hub`、`harness-memory` 与 `hub-ask` 全线支持双语 CLI 输出（自动解析 `--lang`、`HARNESS_HUB_LANG` 与系统 `LANG`）；后端接口同步返回双语本机代理发现说明、桌面/网页应用描述、斜杠命令说明与预置快捷指令。
- **默认安全与清晰边界** — 默认仅绑定本机回环地址，`--lan` 强制加盐 `scrypt` 登录与 `Sec-Fetch-Site` / `Origin` / `Referer` 同源 CSRF 校验，`/api/node/*` 严格仅在 `--mode node` 开启，显式 `HARNESS_HUB_WORKSPACES` 严格收敛路径边界，`/api/media/file` 路径隔离并附带 SVG 沙盒 CSP，子进程环境变量净化、敏感信息自动脱敏与默认安全沙盒，绝不包含非官方反代。

## 运行环境与依赖说明

- **运行环境（必需）** — **Node.js `>=22.16.0`**（推荐 **Node.js 24 LTS**，无 `node:sqlite` 实验性告警，根目录 `.nvmrc` 已固定为 `24`）。
  - macOS — `brew install node@24`
  - Linux — 使用 [nvm](https://github.com/nvm-sh/nvm) 执行 `nvm use` 或通过 [NodeSource Node 24 LTS](https://github.com/nodesource/distributions) 安装
  - Windows — `winget install OpenJS.NodeJS.LTS`
  - 零 Node 宿主方案 — 直接通过 [deploy/Dockerfile](deploy/Dockerfile) 或 [deploy/docker-compose.yaml](deploy/docker-compose.yaml) 使用 Docker 运行，无需在宿主机安装 Node.js。
- **零 npm 第三方依赖** — 纯 Node.js ESM 实现，无需执行 `npm install`。如需全局命令，可按需运行 `npm link` 安装 `harness-hub`、`harness-memory` 与 `hub-ask`。
- **可选系统工具** — 安装 `git` 可启用按需 Git Diff 抽屉，安装 `rg`（ripgrep）可加速 `@` 文件引用补全（未安装时自动回退为纯 JS 遍历）。
- **可选 AI 代理与应用** — 已安装的本机代理（Codex、Claude Code、官方 GitHub Copilot CLI、Gemini CLI/API、OpenClaw、Ollama）及桌面/网页应用（Muse、Gemini、Claude Desktop、ChatGPT、Cursor、Ollama）会自动发现，体验 `--demo` 模式无需预装任何代理。

跨平台环境快速自检：

```bash
node -v
node bin/harness-hub.mjs discover
```

## 30 秒快速上手

### 1. 零前置即时体验（`--demo` 模式）

无需安装任何外部 AI CLI，即可完整体验流式对话、局域网与应用发现面板、Git Diff 抽屉、跨代理交接以及统一记忆控制台。

```bash
git clone https://github.com/wenhaozheng-nju/harness-hub.git
cd harness-hub
node bin/harness-hub.mjs --demo
# 或: npm run demo
```

在浏览器中打开 `http://127.0.0.1:18788` 即可开始。

### 2. 本机工作台（默认安全回环）

初始化配置、登录凭据与干净的统一记忆目录（可选 `--with-examples` 附带通用工程示例），随后启动服务。

```bash
node bin/harness-hub.mjs init --with-examples
node bin/harness-hub.mjs start
# 或: npm start
```

服务监听 `127.0.0.1:18788`，自动扫描本机已登录运行的代理、守护进程与桌面/网页应用。

已归档的 Codex 会话不会出现在可续聊列表中。需要继续时，先在 Codex 中取消归档，或新建会话。

### 3. 手机、iPad 与局域网访问（`--lan` + 二维码）

```bash
node bin/harness-hub.mjs start --lan
# 或: npm run lan
```

- 监听 `0.0.0.0:18788` 并自动强制启用加盐 `scrypt` 认证与 `HttpOnly` `SameSite=Lax` 会话 Cookie。
- 终端直接输出局域网 URL 与 **ASCII 二维码**（界面中亦通过 `GET /api/discovery/qr` 提供 SVG 二维码）。
- 使用 iPhone 或 iPad Safari 扫码登录后，点击“添加到主屏幕”即可作为全屏 PWA 使用。

### 4. 自动发现 Windows / macOS / Linux 局域网主机（`--mode node`）

在受信任局域网内的其他主力机上，代理本身已完成登录并正常运行，直接以节点模式启动 Harness Hub。

```bash
# macOS / Linux
node bin/harness-hub.mjs start --mode node --name "dev-workstation"
# 或: npm run node-agent

# Windows PowerShell
node bin/harness-hub.mjs start --mode node --name "windows-workstation"
```

- 通过纯 Node UDP 多播 mDNS（`_harness-hub._tcp.local`）立即广播不含敏感信息的节点信标。
- 主 Hub 自动发现该节点并直连就绪，远端主机上的代理与应用即刻出现在控制台，全程免繁琐交互步骤。
- 若所处网络禁用多播 mDNS，可在发现面板点击 **+ 添加局域网节点 URL**（或调用 `POST /api/discovery/nodes/manual`）直接接入。
- 在需要更严格访问控制的局域网环境中，可在节点侧设置 `HARNESS_HUB_NODE_TOKEN=<共享令牌>`（Windows PowerShell 使用 `$env:HARNESS_HUB_NODE_TOKEN="<共享令牌>"`），并在 Hub 配置或手动节点表单中填写相同令牌。

### 5. 命令行快速探测环境

```bash
node bin/harness-hub.mjs discover --timeout 3000
node bin/harness-hub.mjs discover --json
```

## 系统架构

```mermaid
flowchart TB
  subgraph Clients["多端访问界面（响应式 Web UI / PWA）"]
    Phone["iPhone / 手机浏览器<br/>85vw 侧滑抽屉 + 底部弹窗"]
    Tablet["iPad / 平板<br/>分栏布局 + 触控优化"]
    Desktop["桌面浏览器与 CLI<br/>Cmd/Ctrl+K + Git Diff 抽屉"]
  end

  subgraph Hub["Harness Hub 服务端（Node.js >=22.16 ESM，零外部依赖）"]
    HTTP["HTTP 与 SSE 网关<br/>server/index.mjs (:18788)<br/>认证 + CSRF + 安全守卫"]
    Disc["自动发现服务<br/>server/discovery/*<br/>本机 CLI + 应用 + UDP mDNS"]
    Telemetry["运行态遥测与媒体存储<br/>runtime-telemetry.mjs + media-store.mjs<br/>主机资源、Cron 与隔离媒体"]
    Adapters["适配器注册中心<br/>server/adapters/*<br/>双向同步 + 默认安全沙盒"]
    Memory["统一记忆引擎（SIM v2）<br/>server/memory/*<br/>分层文档 + Skill 治理 + 复盘"]
    Collab["工作区与协作模块<br/>Git Diff + 跨代理交接 + 交互审批"]
  end

  subgraph Local["本机代理与应用"]
    CLIs["Codex / Claude Code / 官方 Copilot CLI<br/>Gemini CLI 或 API / OpenClaw / Ollama"]
    Apps["桌面与网页应用连接器<br/>Muse / Gemini / Claude Desktop / ChatGPT / Cursor"]
  end

  subgraph LAN["自动发现的局域网节点（--mode node）"]
    PeerWin["Windows 局域网节点<br/>受信任局域网直接就绪"]
    PeerUnix["macOS / Linux 局域网节点<br/>/api/node/* + SSE 流<br/>（可选 HARNESS_HUB_NODE_TOKEN）"]
  end

  Phone & Tablet & Desktop -->|"HTTP + SSE (/api/events)"| HTTP
  HTTP --> Disc
  HTTP --> Telemetry
  HTTP --> Adapters
  HTTP --> Memory
  HTTP --> Collab
  Disc -->|"PATH / 标准配置 / 回环探测"| CLIs
  Disc -->|"安装探测 / 连接器目录"| Apps
  Disc <-->|"UDP 多播 mDNS<br/>_harness-hub._tcp.local"| PeerWin & PeerUnix
  Adapters -->|"官方 CLI / 官方 API / 回环"| CLIs
  Adapters -->|"节点 HTTP + SSE 直连"| PeerWin & PeerUnix
```

完整的模块契约、HTTP/SSE 接口与数据结构请参阅 [docs/ARCHITECTURE.zh-CN.md](docs/ARCHITECTURE.zh-CN.md)。

## 本机代理、局域网节点与应用自动发现

Harness Hub 并行扫描本机工具、桌面/网页应用以及局域网节点，动态渲染启动台与可用能力，无需硬编码路径或主机列表。

| 类别 | 内置支持对象 | 发现机制 | 集成方式 |
| --- | --- | --- | --- |
| **本机编程代理** | Codex、Claude Code、官方 GitHub Copilot CLI、Gemini CLI / API、OpenClaw、Ollama、Demo | 净化后的 `PATH` 命令探测、标准用户配置目录、回环端口探测（`:11434`、app-server、守护进程） | 官方 CLI、官方 API、默认受限沙盒 |
| **桌面与网页 AI 应用** | Muse、Gemini、Claude Desktop、ChatGPT、Cursor、Ollama 及自定义连接器 | 跨平台安装与进程状态探测，结合可编辑连接器目录 | 一键启动、Deep Link、上下文交接、官方 API / MCP / Webhook 连接器 |
| **局域网对等节点** | 运行 `--mode node` 的 Windows、macOS、Linux 主机 | 纯 Node UDP 多播 mDNS（`224.0.0.251:5353`，`_harness-hub._tcp.local`）与手动节点 URL | 受信任局域网自动直连，可选 `HARNESS_HUB_NODE_TOKEN` |

详细部署步骤、Muse/Gemini/自定义应用连接器、多播受限网络回退及防火墙建议请查看 [docs/LAN-AND-APPS.zh-CN.md](docs/LAN-AND-APPS.zh-CN.md)。

### 可选桌面集成

- **GitHub Copilot App（macOS）。** 在同时运行 Copilot App 和 Hub 桥接的 Mac 上执行 `./bin/install-copilot-desktop-steering.sh`。在 App 新建本机会话，或等已有会话的当前轮结束后重新打开，让扩展加入会话。网页识别到活动轮次和扩展后，可从输入框或队列选择「引导当前轮次」发送文字。普通排队会在当前轮结束后发送。原生最终回复和代理停止信号会清除运行状态；中间工具步骤不会误判为结束。
- **Codex。** 将 `HARNESS_HUB_CODEX_APP_SERVER_URL` 设为原生客户端共用的 Codex App Server 回环 WebSocket 地址。如果服务启用了 capability token 认证，通过 `HARNESS_HUB_CODEX_APP_SERVER_TOKEN_FILE` 指定本机私有令牌文件。Hub 在该服务创建持久线程，原生客户端可向同一活动轮次追加消息。规划协作模式需要 App Server，且不会改变所选沙盒。默认 CLI 路径可以在轮次结束后按原生 ID 续聊。统一助手识别到明确的离线要求时，只派给禁用工具网络的本机 Codex 沙盒；模型服务连接不受这一限制。
- **Claude Code。** 在支持 Agent view 与 `--bg` 的客户端上启用 `HARNESS_HUB_CLAUDE_NATIVE_ATTACH=1`。新会话交由 Claude Code 后台代理执行，可从 Agent view 打开，或在 Hub 的「原生会话」复制 `claude attach` 命令。普通打印模式可在当前轮次结束后续聊。
- **反重力。** 在桌面主机启用 `HARNESS_HUB_ANTIGRAVITY_NATIVE=1`。指定工作区前先在桌面端注册。派发使用桌面原生会话 ID、权限和会话记录。蜂群主控在等待期间仍保持运行状态，直到原生工作完成；显式停止时也会请求取消正在运行的子代理。可在桌面查看任务、处理确认和继续输入。
- **其他 Harness。** OpenClaw 在 CLI 支持时使用共享 Gateway 会话键。标准模式沿用 OpenClaw 原生权限；Hub 会拒绝单独指定只读模式或沙盒的请求。Copilot CLI 和 Gemini CLI 可按原生 ID 在当前轮次结束后续聊。Gemini API、Ollama 和 Demo 的会话由 Hub 管理。局域网转发继承节点的实际能力。
- 在工作台新建本地 OpenClaw 会话时，可以选择已配置的交互智能体，或沿用 Gateway 默认智能体。模型和推理等级选择「默认」时沿用该智能体的设置，续聊保持原会话绑定的智能体。

- 在桌面主机设置 `HARNESS_HUB_ANTIGRAVITY_QUOTA=1`，打开 **技能与模型 → 模型**。Hub 从本地 Antigravity 守护进程读取配额，真实的零显示为 `0%`，缺失数据则显示配额未知。
- 将 `HARNESS_HUB_MUSE_BROWSEROS_RUNTIME_FILE` 设为本机 BrowserOS 运行时 JSON 文件路径，在已登录的 BrowserOS 中打开目标会话。进入 **发现 → Muse → 同步回复**，粘贴完整原消息。Hub 读取对应回复与产物链接，供查看或复制。弹窗内容不会写入 Hub 会话历史。此操作需要通过回环地址访问 Hub，或登录已启用认证的 Hub。

## 模型能力与推理等级

在 **技能与模型 → 模型** 查看各工作模型的能力分和分数来源。0–100 分用于跨提供商比较编码、推理、长上下文和速度。目录使用高难度任务权重，自动派发按任务难度调整权重，同时检查引擎可用性和所需工具。缺少能力档案的模型显示「未评分」。实时配额单独展示。有其他合格选项时，自动派发会避开已知剩余额度不超过 5% 的模型。

可在 Hub JSON 配置的 `assistant.modelScoring.profiles` 中覆盖默认估算。键为模型 ID 或 `harness:model-id`，每项填写 `coding`、`reasoning`、`longContext` 和 `speed` 四个 0–100 的数字。目录会将这些分数标为「已配置」。

输入框和统一助手会根据所选模型显示可用推理等级。选择「自动」时，由引擎使用自己的默认值。引擎提供回读信息时，会话显示引擎报告的实际模型或推理等级。

## 会话标题

Hub 根据首条请求为工作台新会话生成简洁标题，也会修正由原始提问直接截断而成的旧标题。手工命名和原生客户端明确设置的标题优先。设置 `HARNESS_HUB_ASSISTANT_AUTO_SESSION_TITLES=1` 后，已配置的助手提供商可根据脱敏的首条请求和回复进一步精炼标题。

## 跨 Harness 统一记忆（SIM v2）

在 Codex、Claude Code、官方 Copilot CLI、Gemini 与 OpenClaw 之间切换工作时，经验容易分散在不同历史中，Skill 目录也容易各自漂移。Harness Hub 内置纯 Node **跨 Harness 统一记忆引擎（SIM v2）**，无需 Python 且开箱零个人数据：

- **分层按需读取** — 日常任务仅加载轻量的 `CURRENT.md`，精准检索通过 `INDEX.md` 路由，完整问题与护栏演化链保留在 `SIM.md`、`ROBUST.md`、`TRANSFER.md`、`STALE.md` 与 `SKILLS.md`。
- **追加式日志与自动脱敏** — 所有 `attempt`、`verify`、`alias` 变更在跨平台排他锁下追加至 `data/attempts.jsonl`，写入前自动清除敏感凭据，并原子重建 JSON 视图与 Markdown 文档。
- **中英文加权检索与跨代理迁移复核** — 支持 Latin + CJK 二元分词加权搜索（`GET /api/kb/query`）与 CRSI 迁移复核（`forHarness` / `forModel`），在切换代理或模型时自动提示需要重新验证的规则。
- **多根目录 Skill 治理矩阵** — 对各代理 Skill 目录计算 `SKILL.md` 与整目录树双 SHA-256 哈希，内置 LCS 统一 Diff 视图，并在用户显式确认（`confirm: true`）及路径受控校验通过后创建软链统一管理。
- **本地只读原生记忆探测与复盘扫描** — 只读检测本机 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、Copilot 指令文件，并对本地 `.learnings` 与通用工作流摩擦模式执行中英文增量复盘扫描。

完整数据模型、CLI 命令（`bin/harness-memory.mjs`）与接口文档请阅读 [docs/UNIFIED-MEMORY.zh-CN.md](docs/UNIFIED-MEMORY.zh-CN.md)。

## iPhone, iPad 与桌面端体验

Web UI（`web/`）采用零框架、零外部 CDN 的原生浏览器 ESM 与现代 CSS，局域网与移动端加载迅速、交互顺滑。

- **iPhone 与手机端** — 启用 `viewport-fit=cover` 并为顶栏、抽屉、弹窗与输入框配置四向 `env(safe-area-inset-*)`；横竖屏均通过 `visualViewport` 动态适配软键盘高度；输入框采用 `16px` 字号防止 iOS Safari 自动放大；核心触控控件不小于 `44px`；会话栏采用 `85vw` 侧滑抽屉，选择器与交接窗采用底部弹窗。
- **iPad 与平板端** — 分栏工作区布局，在 `<=1024px` 粗指针设备上同时保持触控目标尺寸与软键盘视口适配。
- **桌面端** — 五标签页多栏工作台配备 `Cmd/Ctrl+K` / `Cmd/Ctrl+J` 命令面板、活动与未读通知铃铛、运行中后续消息队列与 Prompt Jump Rail、支持行级批注的 Git Diff 抽屉、`/` / `@` / `$` 补全、离线 KaTeX 公式与 Mermaid 图表、Media Lightbox 灯箱、URL Hash 路由、明暗主题，以及主顶栏与局域网登录页同步提供的实时 `EN / 中文` 语言切换（按浏览器持久化，默认读取 `--lang` / `HARNESS_HUB_LANG`）。

## 命令行参考

| 命令 | 对应 npm 脚本 | 用途 |
| --- | --- | --- |
| `node bin/harness-hub.mjs [start] [选项]` | `npm start` | 以主工作台（默认）或局域网节点模式启动服务。 |
| `node bin/harness-hub.mjs start --demo` | `npm run demo` | 启动内置双语 Demo 沙盒，无需本地 CLI。 |
| `node bin/harness-hub.mjs start --lan` | `npm run lan` | 监听 `0.0.0.0`，启用加盐 `scrypt` 登录并打印局域网 URL 与 ASCII 二维码。 |
| `node bin/harness-hub.mjs start --mode node` | `npm run node-agent` | 通过 mDNS 在受信任局域网广播本机代理。 |
| `node bin/harness-hub.mjs init [--with-examples]` | `npm run init` | 初始化凭据、配置文件与干净的统一记忆模板。 |
| `node bin/harness-hub.mjs discover [--timeout 3000] [--json]` | `npm run discover` | 扫描并输出本机代理、桌面/网页应用及局域网节点。 |
| `node bin/harness-memory.mjs <子命令>` | `npm run memory:init` / `memory:build` | 通过命令行管理统一记忆与 Skill 矩阵。 |
| `node bin/hub-ask.mjs send <代理> <问题>` | — | 跨代理命令行工具（`list`、`read`、`send`、`wait`、`handoff`、`links`），支持 `--context`、`--agent`、`--effort`、`--thinking` 与 `--no-wait`。 |

### `harness-hub start` 启动参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--host <地址>` | `127.0.0.1` | 监听地址（指定 `--lan` 时默认切换为 `0.0.0.0`）。 |
| `--port <端口>` | `18788` | 监听 TCP 端口。 |
| `--lan` | `false` | 监听 `0.0.0.0`，启用加盐 `scrypt` 认证并输出局域网 URL 与 ASCII 二维码。 |
| `--mode <hub\|node>` | `hub` | 以完整工作台（`hub`）或轻量局域网节点（`node`）运行。 |
| `--demo` | `false` | 启用内置双语模拟适配器，支持实时流式演示。 |
| `--name <实例名>` | 操作系统主机名 | mDNS 广播与界面显示的实例名称。 |
| `--no-mdns` | `false` | 禁用 UDP 多播 mDNS 广播与监听。 |
| `--local-only` | `false` | 仅监听回环地址并关闭局域网节点连接及发现。已配置的模型端点仍可使用。 |
| `--lang <en\|zh>` | `HARNESS_HUB_LANG` 或系统 `LANG` | 指定 CLI 输出（`harness-hub`、`harness-memory`、`hub-ask`）、后端双语数据与 Web UI 初始默认语言。 |
| `--config <路径>` | `~/.harness-hub/config.json` | 指定自定义 JSON 配置文件路径。 |

## 部署方式

仓库提供可选的 [macOS 维护命令](docs/maintenance.md)，用于健康检查、版本巡检和独立 CLI 版本发布。

`deploy/` 目录提供开箱即用的生产化模板：

- **Docker 镜像** — [deploy/Dockerfile](deploy/Dockerfile) 基于 `node:24-alpine` 以非 root 用户运行，内置 `/healthz` 健康检查。
- **Docker Compose 与可选 Nginx SSE 代理** — [deploy/docker-compose.yaml](deploy/docker-compose.yaml) 与 [deploy/nginx.conf.template](deploy/nginx.conf.template) 提供最小权限容器加固与针对 `/api/events` 的无缓冲 SSE 代理配置。
- **Linux systemd 服务** — [deploy/harness-hub.service.example](deploy/harness-hub.service.example) 支持用户级或系统级后台运行。
- **macOS launchd 代理** — [deploy/harness-hub.plist.example](deploy/harness-hub.plist.example) 支持原生 LaunchAgent 开机自启。
- **Windows 计划任务** — [deploy/harness-hub-task.ps1.example](deploy/harness-hub-task.ps1.example) 通过 `Register-ScheduledTask` 注册用户登录自动启动任务。

```bash
# 使用 Docker 快速启动 Demo 容器（使用 admin / demo 登录）
docker build -f deploy/Dockerfile -t harness-hub .
docker run --rm -p 127.0.0.1:18788:18788 -e HARNESS_HUB_PASSWORD=demo harness-hub start --host 0.0.0.0 --demo

# 或使用 Docker Compose 启动
HARNESS_HUB_PASSWORD="change-me" docker compose -f deploy/docker-compose.yaml up -d
```

## 安全模型与明确非目标

Harness Hub 在保证受信任局域网零仪式直连的同时，维持严格的安全边界：

- **默认安全网络与认证** — 默认仅监听 `127.0.0.1`。开启 `--lan` 自动强制加盐 `scrypt` 登录、`HttpOnly` `SameSite=Lax` 会话 Cookie、登出吊销及 `Sec-Fetch-Site` / `Origin` / `Referer` 同源 CSRF 校验。`/api/node/*` 严格仅在 `--mode node` 启用（Hub 模式下返回 `404`），并支持通过 `HARNESS_HUB_NODE_TOKEN` 为严格环境启用共享 Bearer 令牌校验。
- **路径隔离与输入净化** — 工作区文件访问、Git Diff、`/api/media/file` 与 Skill 软链均经过真实路径边界校验（`assertPathUnderRoots`），显式配置 `HARNESS_HUB_WORKSPACES` 时严格限定允许根目录，SVG 附带沙盒 CSP 响应头；会话 ID 经 `safeSessionId` 严格验证；本地探测经 `assertLoopbackUrl` 限制回环；子进程使用 `sanitizeChildEnv` 剥离冗余环境变量；敏感文件经 `isSensitiveFilename` 拦截；输出与记忆落盘前经 `sanitizeMessageText` 与 `scrubSecrets` 净化脱敏。
- **安全适配器默认态与显式审批** — 所有编码代理适配器默认以受限沙盒模式启动，活动铃铛中的待处理项一律跳转至完整待确认交互审批栏核查（零盲点一键批准）。
- **明确非目标（Non-Goals）** — 本项目刻意**不提供**非官方 API 反向代理、凭据转发中继、浏览器 Cookie/历史或私有应用数据库抓取、界面/剪贴板自动化劫持以及跨机任意 SSH 命令执行。如需在受信任局域网之外访问，请务必前置 TLS 终止反向代理（Nginx/Caddy）或通过私有 VPN 接入。

完整威胁模型与加固清单请阅读 [docs/SECURITY.zh-CN.md](docs/SECURITY.zh-CN.md)。

## 文档导航

| 主题 | English | 简体中文 |
| --- | --- | --- |
| 项目概览与快速开始 | [README.md](README.md) | [README.zh-CN.md](README.zh-CN.md) |
| 系统架构与 API 参考 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | [docs/ARCHITECTURE.zh-CN.md](docs/ARCHITECTURE.zh-CN.md) |
| 局域网自动发现与桌面/网页应用 | [docs/LAN-AND-APPS.md](docs/LAN-AND-APPS.md) | [docs/LAN-AND-APPS.zh-CN.md](docs/LAN-AND-APPS.zh-CN.md) |
| 跨 Harness 统一记忆（SIM v2） | [docs/UNIFIED-MEMORY.md](docs/UNIFIED-MEMORY.md) | [docs/UNIFIED-MEMORY.zh-CN.md](docs/UNIFIED-MEMORY.zh-CN.md) |
| 安全模型与非目标 | [docs/SECURITY.md](docs/SECURITY.md) | [docs/SECURITY.zh-CN.md](docs/SECURITY.zh-CN.md) |

## 开源协议

基于 [MIT License](LICENSE) 开源发布。
