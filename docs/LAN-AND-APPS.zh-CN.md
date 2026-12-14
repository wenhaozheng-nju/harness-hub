# 局域网自动发现与桌面/网页应用连接器

**[English](LAN-AND-APPS.md)** | **[简体中文](LAN-AND-APPS.zh-CN.md)** · [返回 README](../README.zh-CN.md)

---

Harness Hub 启动后即可自动发现本机已登录运行的 AI 编程代理、本地/局域网服务端点、常用桌面与网页 AI 应用以及受信任局域网内的其他主机，开箱直连、零繁琐配置仪式。

## 1. 本机代理与本地服务自动发现

在服务启动或手动触发刷新（`GET /api/discovery?fresh=1` 或 `node bin/harness-hub.mjs discover`）时，`server/discovery/local.mjs` 会通过净化后的 `PATH`、标准用户配置目录与本机回环探测并行扫描环境。

| 代理 | 本地检测方式 | 默认安全模式 | 说明 |
| --- | --- | --- | --- |
| **Codex** | `PATH` 中的 `codex` CLI、`CODEX_HOME` / `~/.codex`、本地 app-server 回环端点 | `workspace-write` / `on-request` | 读取本地会话与官方配置模型。 |
| **Claude Code** | `PATH` 中的 `claude` CLI、`~/.claude` | `default`（工具调用显式审批） | 直接流式调用官方 `claude` CLI，无需任何 SSH 包装脚本。 |
| **官方 Copilot CLI** | `PATH` 中的官方 `copilot` CLI | 受限安全交互模式 | 仅对接官方 CLI 并动态获取模型列表。 |
| **Gemini** | `PATH` 中的官方 `gemini` CLI 与/或 `GEMINI_API_KEY` | 官方 CLI / 官方 API 安全模式 | 直接调用官方 Gemini CLI 或 Google Gemini API。 |
| **OpenClaw** | `PATH` 中的 `openclaw` CLI、`OPENCLAW_HOME` / `~/.openclaw`、本地网关回环探测 | 受限本地代理模式 | 检测到运行中的本地 OpenClaw 网关时自动呈现。 |
| **Ollama** | `ollama` CLI 与 `OLLAMA_HOST`（默认 `http://127.0.0.1:11434`） | 本机回环 / OpenAI 兼容端点 | 自动列出本地已拉取模型，支持可选 `OPENAI_BASE_URL`。 |
| **Demo** | 通过 `--demo` 或 `HARNESS_HUB_DEMO=1` 启用 | 模拟沙盒 | 内置中英双语流式演示代理，零依赖即可体验全部界面。 |

本地探测还会经由严格回环校验（`assertLoopbackUrl`）识别已在运行的兼容本地服务（如 Ollama `:11434`、OpenClaw 网关、Codex app-server 以及已安装的本地 Antigravity 守护进程）。

## 2. 桌面与网页 AI 应用自动发现

实际开发往往同时使用终端代理与桌面/网页 AI 应用。`server/discovery/apps.mjs` 跨 macOS、Windows 与 Linux 自动检测桌面应用安装与运行状态，结合网页应用元数据统一呈现在发现面板与启动台中。

| 应用（`id`） | 类型 | 连接器类型 | 能力说明 |
| --- | --- | --- | --- |
| **Muse**（`muse`） | `web` | `launcher` | 安全网页启动（`https://muse.ai`）、桌面安装检测与一键上下文交接。 |
| **Gemini**（`gemini`） | `hybrid` | `official-api` | 桌面安装探测、网页直达（`https://gemini.google.com/app`）、上下文交接及官方 CLI/API 代理接入。 |
| **Claude Desktop**（`claude-desktop`） | `hybrid` | `launcher` | 跨平台桌面检测、网页启动（`https://claude.ai`）、`claude://` 深链、上下文交接与 MCP 兼容。 |
| **ChatGPT**（`chatgpt`） | `hybrid` | `launcher` | 桌面安装探测、网页启动（`https://chatgpt.com`）、`chatgpt://` 深链与结构化上下文交接。 |
| **Cursor**（`cursor`） | `desktop` | `launcher` | Cursor IDE 检测、`cursor://` 深链、MCP 兼容及工作区上下文交接。 |
| **Ollama**（`ollama-app`） | `hybrid` | `official-api` | 本地桌面应用与回环模型服务（`http://127.0.0.1:11434`）检测，支持 `ollama://` 深链。 |

### 安全一键上下文交接

在任意会话或发现面板中，你可以将当前任务摘要、关键片段与工作区路径一键整理并交接给 Muse、Gemini、Claude Desktop、ChatGPT、Cursor 或自定义连接器（通过剪贴板/Deep Link 或官方 API/MCP/Webhook）。整个流程零浏览器 Cookie 抓取、零私有应用数据库解析、零界面自动化劫持。

### 自定义桌面与网页应用连接器

可在界面中直接新增、编辑或删除自定义应用（例如团队内部 AI 门户、自托管 Open WebUI 或 MCP 网关），也可通过 API 管理：

```bash
# 新增或更新自定义应用连接器
curl -X POST http://127.0.0.1:18788/api/discovery/apps \
  -H "Content-Type: application/json" \
  -d '{
    "id": "team-webui",
    "name": "Local AI Studio",
    "kind": "web",
    "webUrl": "http://127.0.0.1:3000",
    "connectorType": "launcher",
    "description": {
      "en": "Self-hosted local model playground",
      "zh": "本地自托管模型工作台"
    },
    "capabilities": ["chat", "handoff"]
  }'

# 删除自定义应用连接器
curl -X DELETE http://127.0.0.1:18788/api/discovery/apps/team-webui
```

## 3. 零仪式局域网节点自动发现（`--mode node`）

在你的受信任局域网中，每台机器上的代理本身都已登录并正常运行（例如 Windows GPU 主机上的 Claude Code/Codex、Linux 服务器上的 Ollama、macOS 主力机上的 OpenClaw）。在这些机器上以 `--mode node` 启动 Harness Hub，即可直接汇聚到同一个工作台。

### 工作流程

```mermaid
sequenceDiagram
  participant Node as 局域网主机（--mode node）
  participant mDNS as UDP 多播 mDNS<br/>224.0.0.251:5353
  participant Hub as 主 Harness Hub

  Node->>mDNS: 广播 _harness-hub._tcp.local<br/>（nodeId, name, os, port, harnesses, apps）
  Hub->>mDNS: 发现 _harness-hub._tcp.local
  mDNS-->>Hub: 解析对端节点地址与端口
  Hub->>Node: GET /api/discovery/beacon
  Node-->>Hub: { nodeId, name, mode: "node", proto: 1, harnesses, apps }
  Note over Hub,Node: 自动注册为已连接就绪，立即可用
  Hub->>Node: GET /api/node/sessions 与 GET /api/node/events（SSE）
  Hub->>Node: POST /api/node/sessions/:harness/send
  Node-->>Hub: 实时流式推送对话与工具事件
```

### 在 Windows / macOS / Linux 启动局域网节点

在局域网中的任意辅助主机上执行：

```bash
# Linux / macOS
node bin/harness-hub.mjs start --mode node --name "linux-gpu-box"

# Windows PowerShell
node bin\harness-hub.mjs start --mode node --name "windows-workstation"
```

- 节点自动监听局域网接口（默认端口 `18788`），扫描该机已安装的代理与应用，并通过纯 Node `node:dgram` UDP 多播广播 `_harness-hub._tcp.local`。
- 主 Hub 自动发现该节点，并在发现面板与启动台中直接显示为**已连接就绪**。
- 在受信任局域网内无需配置 SSH、无需远端执行脚本，也无需任何人工握手步骤。
- 如需在 Windows 登录时自动后台启动节点或主 Hub，可使用 [deploy/harness-hub-task.ps1.example](../deploy/harness-hub-task.ps1.example)（`Register-ScheduledTask`）。

### 多播受限网络回退（`--no-mdns` 与手动添加节点 URL）

部分企业 Wi-Fi、隔离 VLAN 或 Docker 桥接网络会屏蔽 UDP 多播（`224.0.0.251:5353`），此时可无缝切换为手动节点 URL：

1. 如需完全关闭多播，启动时传入 `--no-mdns`（或设置 `HARNESS_HUB_MDNS=0`）。
2. 在 Hub 界面的发现面板点击 **+ 添加局域网节点 URL**，填写节点地址（例如 `http://workstation.local:18788` 或 `http://198.51.100.20:18788`），或直接调用接口：

```bash
curl -X POST http://127.0.0.1:18788/api/discovery/nodes/manual \
  -H "Content-Type: application/json" \
  -d '{
    "url": "http://198.51.100.20:18788",
    "name": "windows-workstation"
  }'
```

移除节点：

```bash
curl -X DELETE http://127.0.0.1:18788/api/discovery/nodes/<nodeId>
```

### 可选 `HARNESS_HUB_NODE_TOKEN`（更严格的局域网环境）

在多人共享办公局域网等需要共享密钥校验的场景下，可静默启用令牌校验：

1. 启动节点时配置 `HARNESS_HUB_NODE_TOKEN`：

```bash
# Linux / macOS
HARNESS_HUB_NODE_TOKEN="replace-with-strong-random-secret" \
  node bin/harness-hub.mjs start --mode node --name "office-build-box"
```

```powershell
# Windows PowerShell
$env:HARNESS_HUB_NODE_TOKEN="replace-with-strong-random-secret"
node bin/harness-hub.mjs start --mode node --name "office-build-box"
```

2. 在主 Hub 侧设置相同令牌（通过环境变量/配置文件，或在 **+ 添加局域网节点 URL** / `POST /api/discovery/nodes/manual` 的 `token` 字段指定）。
3. 节点将对全部 `/api/node/*` 接口校验 `Authorization: Bearer <token>`，同时保持 `GET /healthz` 与 `GET /api/discovery/beacon` 仅返回无敏感元数据。

## 4. 手机与平板局域网扫码接入（`--lan` + 二维码）

在 iPhone、iPad 或局域网内其他电脑访问主 Hub：

```bash
node bin/harness-hub.mjs start --lan
```

- 自动监听 `0.0.0.0:18788` 并强制加盐 `scrypt` 登录认证。
- 终端输出全部可达局域网地址及可扫描的 **ASCII 二维码**。
- 在 Web 界面的发现面板中也可直接查看高清 SVG 二维码（`GET /api/discovery/qr`），方便多设备接入。

## 5. 防火墙与网络建议

- **TCP `18788`**（或自定义 `--port`）— 主 Hub 与局域网节点通信，以及手机/平板访问 `--lan` Hub 所需端口。
- **UDP `5353`**（多播地址 `224.0.0.251`）— mDNS 自动发现可选端口；如被防火墙拦截，可直接使用手动节点 URL。
- **Linux Docker 环境** — 默认 bridge 网络隔离多播流量；若需容器内 mDNS 自动发现可使用 `network_mode: host`，或通过手动 URL 接入节点。
- **跨公网远程访问** — 务必前置 TLS 终止反向代理（参见 [deploy/nginx.conf.template](../deploy/nginx.conf.template)）或通过 Tailscale、WireGuard 等私有加密组网访问。
