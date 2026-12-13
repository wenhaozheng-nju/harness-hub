# 系统架构与 API 参考

**[English](ARCHITECTURE.md)** | **[简体中文](ARCHITECTURE.zh-CN.md)** · [返回 README](../README.zh-CN.md)

---

## 运行时与设计原则

- **纯 Node.js ESM** — 要求 Node.js `>=22.16.0`（推荐 Node.js 24 LTS，无 `node:sqlite` 实验性告警），采用 `"type": "module"`，零第三方运行时 npm 依赖。
- **可嵌入服务工厂** — `server/index.mjs` 导出 `createHubServer(opts)`，同时支持命令行启动与测试环境下的临时端口隔离实例。
- **基于 SSE 的实时事件流** — 对话增量文本、思考过程、工具调用、待确认交互及自动发现变更均通过 `GET /api/events?afterSeq=<seq>` 推送，支持断线按序号回放与焦点会话上报。
- **自动发现驱动界面** — 前端直接依据 `GET /api/bootstrap` 与 `GET /api/discovery` 动态呈现本机代理、桌面/网页应用与局域网节点。

## 目录与模块结构

```text
harness-hub/
├── bin/
│   ├── harness-hub.mjs          # 主 CLI（start、init、discover）
│   ├── harness-memory.mjs       # 统一记忆 CLI（SIM v2）
│   └── hub-ask.mjs              # 快速单次查询与跨代理问询 CLI
├── server/
│   ├── index.mjs                # HTTP + SSE 服务端，导出 createHubServer(opts)
│   ├── config.mjs               # CLI 参数、环境变量与 JSON 配置加载器
│   ├── lib/
│   │   ├── auth.mjs             # 加盐 scrypt 认证、HttpOnly Cookie 与 CSRF 校验
│   │   ├── security.mjs         # safeSessionId、assertPathUnderRoots、assertLoopbackUrl、sanitizeChildEnv、scrubSecrets、isSensitiveFilename
│   │   ├── sanitize.mjs         # 负载与输出净化工具
│   │   ├── session-meta.mjs     # 会话标题、置顶与自定义分组
│   │   ├── quick-commands.mjs   # 常用快捷指令模板
│   │   ├── interactions.mjs     # 待确认审批与交互输入中转
│   │   ├── cross-harness.mjs    # 跨 Harness 交接（Handoff）与问询回传（Relay）
│   │   ├── workspace-git.mjs    # 路径受限的 Git 状态、Diff 与 Worktree 查询
│   │   ├── composer-assist.mjs  # "/" 指令目录与 "@" 上下文引用补全
│   │   └── qr.mjs               # 纯 Node SVG 与 ASCII 二维码生成器
│   ├── discovery/
│   │   ├── index.mjs            # createDiscoveryService(config) 协调器
│   │   ├── mdns.mjs             # 纯 Node UDP 多播 mDNS（224.0.0.251:5353）
│   │   ├── local.mjs            # 本机代理可执行文件与回环端口探测
│   │   ├── apps.mjs             # 桌面/网页应用检测与自定义连接器管理
│   │   └── lan.mjs              # 受信任局域网节点直连注册表与可选令牌校验
│   ├── adapters/
│   │   ├── registry.mjs         # createAdapterRegistry({ config, discovery, interactions })
│   │   ├── codex.mjs            # Codex CLI / 本地 app-server 适配器
│   │   ├── claude.mjs           # 本机 Claude Code CLI 适配器
│   │   ├── copilot.mjs          # 官方 GitHub Copilot CLI 适配器
│   │   ├── gemini.mjs           # 官方 Gemini CLI / API 适配器
│   │   ├── openclaw.mjs         # 本机 OpenClaw 适配器
│   │   ├── ollama.mjs           # Ollama 与本地 OpenAI 兼容端点适配器
│   │   ├── remote-node.mjs      # 远端局域网节点 HTTP + SSE 桥接适配器
│   │   └── demo.mjs             # 内置双语模拟流式适配器
│   └── memory/
│       ├── index.mjs            # createMemoryService(opts) 编排器
│       ├── config.mjs           # 记忆目录与 Skill 根目录默认配置
│       ├── lock-io.mjs          # 跨平台排他锁与原子写入
│       ├── schema.mjs           # SIM v2 结构校验与敏感信息脱敏
│       ├── render.mjs           # CURRENT/INDEX/SIM/ROBUST/TRANSFER/STALE/SKILLS 渲染器
│       ├── query.mjs            # Latin + CJK 二元分词检索与 CRSI 迁移复核
│       ├── skills.mjs           # 双 SHA-256 Skill 矩阵、LCS Diff 与显式确认软链
│       ├── native-probes.mjs    # 本机只读原生记忆文件探测
│       └── reflection.mjs       # 中英文增量 .learnings 与摩擦模式复盘扫描
├── web/
│   ├── index.html               # PWA 入口页（viewport-fit=cover，零 CDN）
│   ├── manifest.json            # iPhone / iPad / Desktop PWA 清单
│   ├── favicon.svg              # 矢量应用图标
│   ├── i18n.js                  # 实时中英文国际化词表
│   ├── styles.css               # 响应式布局、安全区与明暗主题变量
│   ├── app.js                   # 主工作台控制器与 SSE 客户端
│   ├── rich-render.js           # 防 XSS Markdown、表格与代码复制渲染
│   ├── discovery-view.js        # 本机代理、局域网节点、二维码与应用启动台
│   ├── memory-view.js           # 统一记忆与 Skill 治理控制台
│   ├── diff-drawer.js           # 按需加载 Git Diff 抽屉
│   ├── session-groups.js        # 会话分组与置顶管理
│   └── composer-assist.js       # "/" 与 "@" 输入补全弹层
└── deploy/                      # Dockerfile、Compose、Nginx SSE、systemd、launchd
```

## 对话轮次与 SSE 流式生命周期

```mermaid
sequenceDiagram
  participant UI as Web 前端（手机 / 平板 / 桌面）
  participant Hub as Harness Hub（server/index.mjs）
  participant Reg as 适配器注册中心
  participant Target as 本机代理或局域网节点

  UI->>Hub: GET /api/events?afterSeq=0（SSE）
  UI->>Hub: POST /api/events/focus { clientId, harness, sessionId }
  UI->>Hub: POST /api/sessions/:harness/send { prompt, cwd, model, mode }
  Hub->>Reg: startTurn(harness, params)
  Hub-->>UI: 200 { ok: true, runId, sessionId, harness }
  Reg->>Target: 调用官方 CLI / 官方 API / POST /api/node/sessions/:h/send
  loop 实时流式推送
    Target-->>Reg: 思考过程 / 工具调用 / 文本分片
    Reg-->>Hub: onEvent(chunk)
    Hub-->>UI: SSE event: message（id: seq, data: JSON）
  end
  opt 需要审批或人工补充信息
    Target-->>Hub: 发出待确认交互请求
    Hub-->>UI: SSE 推送交互事件
    UI->>Hub: POST /api/interactions/:requestId/respond { decision, answers }
    Hub->>Target: 恢复执行
  end
  Target-->>Hub: 本轮完成
  Hub-->>UI: SSE 推送完成事件
```

## 核心模块契约

### `server/lib/security.mjs`

- `safeSessionId(id)` — 严格校验会话 ID，拒绝路径穿越字符与非法格式。
- `assertPathUnderRoots(targetPath, roots)` — 基于 `realpath` 校验目标路径位于允许的工作区或 Skill 根目录之内。
- `assertLoopbackUrl(urlStr)` — 确保本地服务探测请求仅访问本机回环地址。
- `sanitizeChildEnv(extra)` — 为子代理 CLI 构造精简且净化后的环境变量集合。
- `scrubSecrets(text)` — 在日志与记忆落盘前自动替换令牌、API Key 与凭据模式。
- `isSensitiveFilename(name)` — 识别并屏蔽 `.env`、私钥与凭据等敏感文件。

### `server/discovery/index.mjs`

`createDiscoveryService(config)` 提供生命周期、发现快照、局域网节点与自定义应用管理方法：

- `start()`、`stop()`、`discoverAll({ fresh })`、`getSnapshot()`、`onChange(cb)`
- `connectLanNode({ host, port, name?, token? })`、`removeLanNode(nodeId)`、`addManualNode({ url, name?, token? })`、`verifyNodeAccess(req)`
- `getCustomApps()`、`saveCustomApp(app)`、`deleteCustomApp(id)`

#### `DiscoverySnapshot` 结构示例

```json
{
  "scannedAt": "2026-01-01T00:00:00.000Z",
  "host": {
    "hostname": "dev-host",
    "platform": "darwin",
    "arch": "arm64",
    "nodeVersion": "v24.0.0",
    "lanUrls": ["http://198.51.100.10:18788"],
    "mode": "hub",
    "instanceName": "dev-host",
    "nodeId": "node-example-id"
  },
  "localHarnesses": [],
  "apps": [],
  "lanPeers": []
}
```

### `server/adapters/registry.mjs`

`createAdapterRegistry({ config, discovery, interactions })` 为本地与远端节点代理提供统一接口：

- `listAdapters()`、`getAdapter(harnessId)`、`listModels(harnessId?)`
- `listSessions({ harness?, search?, limit? })`、`getSessionDetail(harness, sessionId, { limit? })`
- `startTurn(harness, { runId, sessionId?, cwd?, prompt, model?, mode?, onEvent })`
- `interruptTurn(harness, { runId, sessionId?, turnId? })`、`deleteSession(harness, sessionId)`

### `server/memory/index.mjs`

`createMemoryService({ memoryDir?, workspaces?, skillRoots? })` 提供完整记忆能力：

- `ensureInitialized({ withExamples? })`、`getOverview(opts)`、`getDoc(name)`、`query(opts)`
- `appendAttempt(payload)`、`verifyAttempt(attemptId, payload)`、`addAlias(fromId, toId)`
- `rebuild()`、`runReflection({ hours? })`
- `getSkillsMatrix()`、`getSkillDetail(folder)`、`linkSkill({ folder, targetRoot, confirm })`

## HTTP 与 SSE API 契约

默认监听 `127.0.0.1:18788`。

### 公开接口

| 方法与路径 | 说明 |
| --- | --- |
| `GET /healthz` | 存活检查，返回 `{ ok: true, mode, version }`。 |
| `GET /api/discovery/beacon` | 最小化无敏感节点元数据 `{ nodeId, name, mode, proto: 1, harnesses, apps }`。 |
| `GET /api/auth/status` | 返回 `{ authenticated, authRequired, lanMode, mode, username? }`。 |
| `POST /api/auth/login` | 校验 `{ username, password }` 并写入 `HttpOnly` `SameSite=Lax` 会话 Cookie。 |
| `POST /api/auth/logout` | 吊销当前令牌并清除 Cookie。 |

### 已认证 Hub 接口（`/api/*`）

| 分组 | 路由列表 |
| --- | --- |
| **启动与自动发现** | `GET /api/bootstrap`、`GET /api/discovery?fresh=0\|1`、`POST /api/discovery/nodes/manual`、`DELETE /api/discovery/nodes/:nodeId`、`GET /api/discovery/qr`、`POST /api/discovery/apps`、`DELETE /api/discovery/apps/:id` |
| **会话与流式输出** | `GET /api/sessions?harness=all&search=&limit=80`、`GET /api/sessions/:harness/:id`、`POST /api/sessions/:harness/send`、`PATCH /api/sessions/:harness/:id`、`DELETE /api/sessions/:harness/:id`、`POST /api/runs/:runId/interrupt`、`GET /api/events?afterSeq=0`、`POST /api/events/focus` |
| **交互与组织管理** | `GET /api/interactions`、`POST /api/interactions/:requestId/respond`、`GET/POST /api/groups`、`PATCH/DELETE /api/groups/:id`、`GET/POST /api/quick-commands`、`DELETE /api/quick-commands/:id` |
| **工作区与跨代理协作** | `GET /api/workspace/diff?cwd=...`、`GET /api/assist/catalog?harness=...`、`GET /api/assist/mentions?q=&cwd=`、`GET /api/cross-harness/links`、`POST /api/cross-harness/handoff/preview`、`POST /api/cross-harness/handoff`、`POST /api/cross-harness/relay` |
| **统一记忆与 Skill 治理** | `GET /api/kb`、`GET /api/kb/doc/:name`、`GET /api/kb/query`、`POST /api/kb/attempts`、`POST /api/kb/attempts/:id/verify`、`POST /api/kb/aliases`、`POST /api/kb/refresh`、`POST /api/kb/scan`、`GET /api/skills`、`GET /api/skills/:folder`、`POST /api/skills/:folder/link` |

### 局域网节点接口（`--mode node`）

受信任局域网下可直接访问，或在配置 `HARNESS_HUB_NODE_TOKEN` 后通过 `Authorization: Bearer <token>` 访问：

- `GET /api/node/info` — 节点主机信息、本机可用代理与应用列表。
- `GET /api/node/sessions` 与 `GET /api/node/sessions/:harness/:id` — 远端会话列表与详情。
- `POST /api/node/sessions/:harness/send` 与 `POST /api/node/runs/:runId/interrupt` — 远端轮次执行与中断。
- `GET /api/node/events` — 远端节点 SSE 事件流，由主 Hub 透明桥接至前端。

## 响应式与 PWA 前端架构

- **安全区与视口适配** — `web/index.html` 声明 `viewport-fit=cover`，顶栏、侧滑抽屉、输入框与底部弹窗全面应用 `env(safe-area-inset-top/bottom/left/right)`，完整避让刘海屏与横屏指示条。
- **软键盘视口追踪** — 监听 `window.visualViewport` 的尺寸与滚动变化，覆盖竖屏手机、横屏手机以及粗指针 iPad（`<=1024px`），确保输入框始终紧贴软键盘上方。
- **触控人体工学** — 触控设备按钮保持 `>=44px` 点击热区；移动端输入域使用 `16px` 字号防止 iOS Safari 聚焦时自动放大页面。
- **自适应界面形态** — 手机端将导航抽屉控制在 `max-width: 85vw` 并使用底部弹出面板承载选择器与交接框；iPad 与桌面端自动切换为分栏工作台，支持 `Cmd/Ctrl+K` 快速命令跳转。
- **零 CDN 主题系统** — 明暗主题完全基于 CSS 自定义变量实现，不依赖任何外部字体或脚本 CDN。

## 全栈 EN / 中文 双语架构

- **Web 前端（主顶栏与局域网登录页）** — `web/i18n.js` 在主顶栏与 `--lan` 登录界面均提供实时 `EN / 中文` 切换，CSS 伪元素不硬编码语言文案。用户选择按浏览器持久化保存，未手动切换时继承服务端默认语言（`--lang en|zh` 或 `HARNESS_HUB_LANG=en|zh`）。
- **双语命令行工具** — `bin/harness-hub.mjs`、`bin/harness-memory.mjs` 与 `bin/hub-ask.mjs` 按 `--lang en|zh` -> `HARNESS_HUB_LANG` -> 系统 `LANG` 自动识别优先级输出英文或简体中文提示。
- **后端双语负载** — 本机代理发现说明、桌面/网页应用描述、`/` 斜杠命令目录说明与预置快捷指令均提供中英双语元数据，界面切换语言时服务端驱动文案同步无缝更新。
