# Harness Hub 双仓完整 diff 分类清单

> 比较范围：自用版（本机私有目录）与开源版（当前仓库）。本报告只列相对路径、通用能力和处置；不包含私有路径、账号、凭据、业务数据或真实会话。

- 开源基线：`f074a34`；自用版不是 Git checkout，无法提供提交哈希或可靠的提交顺序，按当前文件内容及可读 mtime 对照。
- 统计口径：逐文件字节相同判定；排除 Git 元数据、缓存、`.test-tmp`、`__pycache__`、依赖目录和本报告自身。开源工作树中的未提交改动纳入对照。
- 状态定义：`已迁移/补齐`＝通用能力已落地；`开源已有`＝开源已有同类能力或等价重构，不重复迁移；`保留双端差异`＝同一能力有不同部署/环境；`保留自用`＝自用工具/运维；`排除`＝私有数据、配置或业务；`开源专有`＝开源发布基线，不回迁。

## 汇总：303 个文件

| 关系 | 数量 |
|---|---:|
| 双端同字节 | 82 |
| 双端均有且内容不同 | 62 |
| 仅自用版 | 67 |
| 仅开源版 | 92 |
| 差异合计（不含同字节） | 221 |

## 双端均有且内容不同

| 路径 | 关系 | 行数/字节（开源/自用） | 分类 | 处理与依据 |
|---|---|---:|---|---|
| `bin/copilot-desktop-extension.mjs` | 共同/不同 | 637/639 | 开源已有 | 开源保留模型大小写识别、计时器释放与 steering 竞争修复；自用通用接入协议已覆盖。 |
| `bin/harness_maintenance.py` | 共同/不同 | 1505/1631 | 保留双端差异 | 开源保留通用 CLI 与门禁；自用增加本机升级器、通知与调度，不能整文件覆盖。 |
| `bin/hub-ask.mjs` | 共同/不同 | 479/525 | 开源已有 | 开源有双语、零依赖 CLI 与安全参数；自用额外路径与运行约定不复制。 |
| `ios/Resources/Info.plist` | 共同/不同 | 147/147 | 保留双端差异 | 签名、Bundle、ATS 与部署配置分离；其余 iOS 文件逐项核对为同字节。 |
| `server/adapters/antigravity.mjs` | 共同/不同 | 1296/3590 | 开源已有 | 开源独立实现原生会话、swarm、4KB 截断、权限和交互；自用 RPC/本机状态由适配器隔离。 |
| `server/adapters/codex.mjs` | 共同/不同 | 2762/3728 | 开源已有 | 开源拆分到 codex-app-server、registry、platform；保留归档、续聊、模型 effort、原生 turn 与回执。 |
| `server/adapters/copilot.mjs` | 共同/不同 | 4827/4968 | 已迁移/补齐 | 已补完整 native transcript、默认不限 5000 条、steering turn ID、内容块、独立 reasoning 去重、同 ID 消息合并与终态错误；开源保留 ACP、桌面双向同步、队列与交互。自用路径、SDK 与账号配置不复制。 |
| `server/adapters/gemini.mjs` | 共同/不同 | 566/2613 | 保留双端差异 | 开源使用官方 CLI/API；自用桌面浏览器、MCP、会话数据库与账号状态不导出。 |
| `server/adapters/muse.mjs` | 共同/不同 | 1714/3285 | 保留双端差异 | 开源保留安全工作区上下文、官方网页与隔离存储；自用持仓/风险、Cookie、历史与私人浏览器数据排除。 |
| `server/adapters/openclaw.mjs` | 共同/不同 | 2045/1994 | 开源已有 | 开源保留会话、模型、交互及本地只读记录；自用网关凭据、数据库和 Agent 配置不导出。 |
| `server/adapters/transcript.mjs` | 共同/不同 | 113/120 | 开源已有 | 开源 transcript/console 协议保留；自用额外显示字段无通用契约。 |
| `server/index.mjs` | 共同/不同 | 3692/5617 | 已迁移/补齐 | 开源独立架构保留认证、发现、SSE、维护与远端协议；已补助手回执、模型健康及 demo 隔离。 |
| `server/lib/assistant-handoff.mjs` | 共同/不同 | 77/77 | 开源已有 | 接力与 repair 证据均在开源；本轮保留开源的 Markdown 列表归一化，不覆盖自用实现。 |
| `server/lib/assistant-model-health.mjs` | 共同/不同 | 61/255 | 已迁移/补齐 | 已迁移限流、空输出、瞬态故障、冷却与成功清除；私有经验阈值和本机文件位置不复制。 |
| `server/lib/assistant-routing-resilience.mjs` | 共同/不同 | 49/189 | 已迁移/补齐 | 已迁移显式工作区、显式型号、缺失 Codex 会话与禁重试边界；私有专属路径与规则排除。 |
| `server/lib/assistant-task-intent.mjs` | 共同/不同 | 106/98 | 开源已有 | 开源保留同根因修复、委派、只读/离线、精确输出、相关路径证据判定；自用额外语义不整文件替换。 |
| `server/lib/composer-assist.mjs` | 共同/不同 | 1714/1341 | 保留双端差异 | 开源补全支持通用工作区、模型、技能与安全文件路径；自用 KB/目录预设不迁移。 |
| `server/lib/copilot-desktop-steering.mjs` | 共同/不同 | 60/59 | 开源已有 | 开源保留输入图片拒绝、活动轮次校验、双语错误及 SDK 回执兼容。 |
| `server/lib/copilot-desktop-sync.mjs` | 共同/不同 | 1506/1432 | 已迁移/补齐 | 已补 WebSocket RFC6455 握手校验、runtime 退役时清空运行态与 workspace.yaml 元数据事件；开源保留桌面双向同步、终态与断线恢复。自用额外本机探针不复制。 |
| `server/lib/cross-harness.mjs` | 共同/不同 | 1084/1314 | 开源已有 | 开源保留去重、交接、relay 与安全边界；自用本机锁与文件布局不复制。 |
| `server/lib/input-images.mjs` | 共同/不同 | 362/357 | 开源已有 | 开源保留 MIME、大小、隔离与持久化；自用路径与状态差异不复制。 |
| `server/lib/interactions.mjs` | 共同/不同 | 681/288 | 开源已有 | 开源保留四类交互、会话隔离、锁与 SSE；自用状态/业务字段不复制。 |
| `server/lib/master-wire.mjs` | 共同/不同 | 43/75 | 开源已有 | 开源拆分通用 Chat Completions / Responses 请求与鉴权；自用代理端点不复制。 |
| `server/lib/media-store.mjs` | 共同/不同 | 956/676 | 开源已有 | 开源保留路径约束、SVG CSP、缓存与图片读取；自用本机目录规则不复制。 |
| `server/lib/model-scoring.mjs` | 共同/不同 | 103/1048 | 已迁移/补齐 | MAI Code 2.1 评分已保留；开源已有可配置评分。私有成本、账号池与经验权重不复制。 |
| `server/lib/quick-commands.mjs` | 共同/不同 | 307/233 | 保留双端差异 | 开源通用快捷指令与双语保留；自用个人项目、持仓与业务快捷项排除。 |
| `server/lib/run-lifecycle.mjs` | 共同/不同 | 57/101 | 开源已有 | 开源保留 run/turn 生命周期；自用额外状态字段不整文件覆盖。 |
| `server/lib/sanitize.mjs` | 共同/不同 | 372/376 | 开源已有 | 开源保留脱敏和协议噪声处理；私有规则不复制。 |
| `server/lib/session-meta.mjs` | 共同/不同 | 293/296 | 保留双端差异 | 开源通用分组、置顶、别名与元数据保留；自用本机状态不复制。 |
| `server/lib/unified-assistant.mjs` | 共同/不同 | 4381/7030 | 已迁移/补齐 | 已补回执、显式工作区/型号、缺失会话与健康；开源保留修复证据、验收、图片与原生接力。自用工作流/切换/账号规则排除。 |
| `server/lib/workspace-git.mjs` | 共同/不同 | 500/489 | 开源已有 | 开源保留 Git diff、工作区约束、敏感文件过滤和跨平台实现；自用固定项目路径不复制。 |
| `tests/test-antigravity-interactions.mjs` | 共同/不同 | 378/258 | 开源已有 | 开源同类交互用例保留；自用本机 DB 与私有工作区夹具不导出。 |
| `tests/test-assistant-interruption.mjs` | 共同/不同 | 83/106 | 开源已有 | 开源保留原生停止、恢复与幂等边界；私有服务用例不复制。 |
| `tests/test-claude-openclaw-interactions.mjs` | 共同/不同 | 537/133 | 开源已有 | 开源保留 Claude/OpenClaw 原生交互与 LAN 隔离用例。 |
| `tests/test-copilot-desktop-extension.mjs` | 共同/不同 | 467/437 | 开源已有 | 开源保留 SDK/扩展、排队、终态与隔离测试。 |
| `tests/test-copilot-desktop-sync.mjs` | 共同/不同 | 650/528 | 已迁移/补齐 | 已补握手拒绝、HTTP 5100+ 事件回读、内容块、steering、reasoning 去重、终态错误、workspace.yaml 变化及 runtime 退役恢复；开源保留桌面双向同步与去重测试。 |
| `tests/test-copilot-interactions.mjs` | 共同/不同 | 198/207 | 开源已有 | 开源保留 ACP 权限/交互测试；自用端点不导出。 |
| `tests/test-copilot-session-status.mjs` | 共同/不同 | 597/652 | 开源已有 | 开源保留终态、空输出、native 轮次测试。 |
| `tests/test-input-images.mjs` | 共同/不同 | 278/211 | 开源已有 | 开源保留图像原件、重载、权限与隔离测试。 |
| `tests/test-interactions-frontend.mjs` | 共同/不同 | 461/314 | 开源已有 | 开源保留前端四类交互与安全渲染。 |
| `tests/test-interactions.mjs` | 共同/不同 | 381/1365 | 开源已有 | 开源保留交互锁、SSE、远端隔离；自用生产服务夹具不复制。 |
| `tests/test-maintenance-gate.mjs` | 共同/不同 | 199/142 | 开源已有 | 开源保留排空、租约和准入竞态；私有服务状态不复制。 |
| `tests/test-model-scoring.mjs` | 共同/不同 | 75/270 | 开源已有 | 开源通用评分与配额门禁已覆盖；自用个人权重、成本与账号池不导出。 |
| `tests/test-pwa-and-quote-reply.mjs` | 共同/不同 | 360/311 | 开源已有 | 开源保留 PWA、选中引用和 Copilot 僵尸运行测试。 |
| `tests/test-unified-assistant.mjs` | 共同/不同 | 1588/2783 | 已迁移/补齐 | 已补回执、工作区、模型与健康回归；保留开源验收、图片、同会话修复及历史证据测试。 |
| `tests/test_maintenance.py` | 共同/不同 | 300/392 | 保留双端差异 | 开源通用维护测试保留；自用升级器、NAS 与账号夹具排除。 |
| `web/app.js` | 共同/不同 | 9093/8574 | 已迁移/补齐 | 已补回执错误状态、Retry-After 与模型健康展示；开源保留安全、LAN、双语与移动端。私有路径、设备名与业务文案排除。 |
| `web/assistant-console.css` | 共同/不同 | 1330/1342 | 保留双端差异 | 开源保留响应式与回复限制；自用评分面板样式未整文件复制。 |
| `web/assistant-console.js` | 共同/不同 | 2019/2224 | 已迁移/补齐 | 已补消息幂等、临时错误查回执与重发；保留开源修复证据、选区与原生接力。私有评分面板/本机默认模型不复制；自用独有折叠状态与修订恢复未迁移，开源现有选区保护与状态刷新保留。 |
| `web/assistant-repair-evidence.js` | 共同/不同 | 222/238 | 开源已有 | 开源保留四字段修复证据与相关路径；自用旧验收提示不复制。 |
| `web/assistant-status.js` | 共同/不同 | 85/73 | 开源已有 | 开源保留 native_running、waiting_input、修复验收与状态去重。 |
| `web/composer-assist.js` | 共同/不同 | 821/815 | 保留双端差异 | 开源保留动态 memoryDir 和通用路径；自用 KB 固定路径排除。 |
| `web/composer-images.js` | 共同/不同 | 227/220 | 开源已有 | 开源保留 MIME、扩展名与图片输入契约。 |
| `web/cross-harness.js` | 共同/不同 | 1702/1696 | 开源已有 | 开源保留双语、通用 Harness 标签、交接与跨端提问。 |
| `web/diff-drawer.js` | 共同/不同 | 945/944 | 开源已有 | 开源保留行级批注、引用与导出函数；通用能力等价。 |
| `web/index.html` | 共同/不同 | 517/496 | 保留双端差异 | 开源保留通用品牌、默认账号、远端/云端标签；LAN 示例改为文档专用地址。私有设备名、内网与密码提示排除。 |
| `web/kb-console.js` | 共同/不同 | 979/956 | 已迁移/补齐 | 已修领域统计对象兼容；开源保留通用 KB/技能界面。私有 KB 路径与内容不导出。 |
| `web/manifest.json` | 共同/不同 | 79/79 | 保留双端差异 | 开源保留通用多端名称；自用设备与个人部署文案不复制。 |
| `web/orca-ux.js` | 共同/不同 | 3361/2777 | 开源已有 | 开源保留移动端、队列、引用与命令面板；自用额外状态不整文件覆盖。 |
| `web/rich-render.js` | 共同/不同 | 1665/1652 | 开源已有 | 开源保留 Windows/Unix 路径、Markdown、媒体与安全渲染；自用额外兼容别名不影响公共契约。 |
| `web/session-groups.js` | 共同/不同 | 775/773 | 保留双端差异 | 开源通用项目名与分组保留；自用量化/NAS 示例排除。 |
| `web/styles.css` | 共同/不同 | 2956/2872 | 开源已有 | 开源保留响应式、LAN、PWA 与安全布局；自用额外样式不整文件覆盖。 |

## 仅自用版

| 路径 | 关系 | 行数/字节（开源/自用） | 分类 | 处理与依据 |
|---|---|---:|---|---|
| `AGENT_WORKFLOWS.md` | 仅自用 | —/90 | 排除 | 自用工作流文档；含个人项目、部署和账号边界，不能公开。 |
| `ASSISTANT_ROUTING.md` | 仅自用 | —/69 | 排除 | 自用路由策略文档；含私有模型池、路径与业务规则。 |
| `SPEC.md` | 仅自用 | —/96 | 排除 | 自用规格；含私有部署与环境契约。 |
| `bin/copilot_api_upgrader.py` | 仅自用 | —/3490 | 保留自用 | 本机 Copilot API 升级器与私有网关。 |
| `bin/openclaw_upgrader.py` | 仅自用 | —/1076 | 保留自用 | 本机 OpenClaw 升级器与服务依赖。 |
| `local.harness-hub-bridge.plist` | 仅自用 | —/20 | 保留自用 | 本机 LaunchAgent、路径和环境。 |
| `maintenance/README.md` | 仅自用 | —/48 | 保留自用 | 本机维护流程；开源已有通用维护文档。 |
| `maintenance/codex-app-server-probe.mjs` | 仅自用 | —/65 | 保留自用 | 本机 Codex App Server 端口与探针。 |
| `maintenance/codex-desktop-upgrader.py` | 仅自用 | —/396 | 保留自用 | 本机 Codex 桌面升级器。 |
| `maintenance/copilot-cli.sh` | 仅自用 | —/13 | 保留自用 | 本机 Copilot CLI 包装。 |
| `maintenance/install-agent.sh` | 仅自用 | —/56 | 保留自用 | 本机维护 LaunchAgent 安装。 |
| `maintenance/install-assistant-cutover-agent.sh` | 仅自用 | —/46 | 保留自用 | 自用助手切换任务安装。 |
| `maintenance/local.json` | 仅自用 | —/681 | 排除 | 本机服务、路径、账号与调度配置。 |
| `maintenance/notify.sh` | 仅自用 | —/5 | 排除 | 本机通知渠道与账号。 |
| `maintenance/reload-codex-app-server.py` | 仅自用 | —/12 | 保留自用 | 本机 Codex App Server 重载。 |
| `maintenance/shims/claude` | 仅自用 | —/13 | 保留自用 | 本机 Claude shim。 |
| `maintenance/shims/codex` | 仅自用 | —/12 | 保留自用 | 本机 Codex shim。 |
| `maintenance/shims/copilot` | 仅自用 | —/13 | 保留自用 | 本机 Copilot shim。 |
| `maintenance/shims/gemini-api` | 仅自用 | —/12 | 保留自用 | 本机 Gemini API shim。 |
| `maintenance/windows-claude-upgrader.py` | 仅自用 | —/319 | 保留自用 | Windows Claude 升级器与远端环境。 |
| `nas-docker/compose.yaml` | 仅自用 | —/33 | 保留自用 | NAS Compose 部署配置。 |
| `nas-docker/deploy_nas.py` | 仅自用 | —/450 | 保留自用 | NAS 部署脚本与本机路径。 |
| `nas-docker/docker-compose.yaml` | 仅自用 | —/33 | 保留自用 | NAS 旧 Compose 配置。 |
| `nas-docker/install.sh` | 仅自用 | —/31 | 保留自用 | NAS 安装脚本。 |
| `nas-docker/nginx.conf` | 仅自用 | —/244 | 排除 | NAS 内网、反代与认证配置。 |
| `nas-docker/test_deploy_nas.py` | 仅自用 | —/127 | 保留自用 | NAS 部署测试。 |
| `run-bridge.sh` | 仅自用 | —/27 | 保留自用 | 本机 Bridge 启动路径和环境。 |
| `server/adapters/claude-win.mjs` | 仅自用 | —/1900 | 保留自用 | Windows Claude 专用远端适配器；开源有通用 Claude CLI 适配器。 |
| `server/adapters/governance.mjs` | 仅自用 | —/925 | 排除 | 自用治理数据、账号与本机服务；开源统一记忆不读取该适配器。 |
| `server/adapters/memory-console.mjs` | 仅自用 | —/864 | 排除 | 自用 KB 路径和治理入口；开源有独立通用 memory 服务。 |
| `server/adapters/subscriptions.mjs` | 仅自用 | —/2558 | 排除 | 自用订阅账号、额度池、Azure 和私有服务；开源已有脱敏订阅模块。 |
| `server/lib/assistant-workflows.mjs` | 仅自用 | —/30 | 排除 | 工作流选择器含私有项目、部署与业务名；开源通用修复/任务意图已覆盖，未复制该路由表。 |
| `server/lib/bridge-cutover-readback.mjs` | 仅自用 | —/46 | 保留自用 | 自用 Bridge 切换、NAS 与 Mac 读回。 |
| `server/lib/session-permissions.mjs` | 仅自用 | —/65 | 开源已有 | 通用权限在开源 native-cli-capabilities、web/session-permissions 与各适配器；私有默认权限不复制。 |
| `tests/test-adapter-permissions.mjs` | 仅自用 | —/163 | 开源已有 | 开源 backend-regressions、windows-compat 与适配器测试覆盖权限契约。 |
| `tests/test-adapter-transcript-full.mjs` | 仅自用 | —/165 | 开源已有 | 开源 native/rollout 与 transcript-integrity 测试覆盖完整转录。 |
| `tests/test-adapters-agy-gemini-reliability.mjs` | 仅自用 | —/971 | 开源已有 | 开源 native-antigravity、gemini-native 与 runtime-recovery 覆盖通用可靠性。 |
| `tests/test-adapters-codex-copilot-reliability.mjs` | 仅自用 | —/993 | 开源已有 | 开源 native-codex、copilot/openclaw 与 runtime-recovery 覆盖通用可靠性。 |
| `tests/test-agent-workflows.mjs` | 仅自用 | —/80 | 排除 | 测试私有项目路由、账号与业务工作流。 |
| `tests/test-assistant-delete-recovery.mjs` | 仅自用 | —/480 | 开源已有 | 开源 assistant/backend 回归覆盖删除恢复与图片清理。 |
| `tests/test-assistant-model-health.mjs` | 仅自用 | —/140 | 已迁移/补齐 | 通用限流、空输出、成功清除已在开源 assistant 测试补齐；私有经验阈值不导出。 |
| `tests/test-assistant-oneshot-reliability.mjs` | 仅自用 | —/819 | 开源已有 | 开源 assistant 及 backend 回归覆盖单轮可靠性；私有账号夹具排除。 |
| `tests/test-assistant-repair-evidence.mjs` | 仅自用 | —/172 | 开源已有 | 开源 assistant-status、assistant 与 repair-evidence 测试覆盖。 |
| `tests/test-assistant-routing-resilience.mjs` | 仅自用 | —/191 | 已迁移/补齐 | 显式工作区/型号、缺失原生会话与禁重试已在开源 assistant 测试补齐。 |
| `tests/test-assistant-verification-resilience.mjs` | 仅自用 | —/243 | 开源已有 | 开源 assistant 测试覆盖验收恢复与历史证据。 |
| `tests/test-claude-win.mjs` | 仅自用 | —/364 | 保留自用 | Windows Claude 专用远端测试。 |
| `tests/test-copilot-desktop-steering.mjs` | 仅自用 | —/492 | 开源已有 | 开源 Copilot 扩展、同步、交互与 backend 回归覆盖 steering。 |
| `tests/test-cross-harness.mjs` | 仅自用 | —/956 | 开源已有 | 开源 adapters-and-api、interactions 与 frontend 覆盖交接/relay。 |
| `tests/test-followup-queue.mjs` | 仅自用 | —/871 | 开源已有 | 开源 frontend-responsive、orca-ux 与 Copilot 回归覆盖队列。 |
| `tests/test-groups-and-assist.mjs` | 仅自用 | —/409 | 开源已有 | 开源 frontend、composer 与 assistant 回归覆盖分组/补全。 |
| `tests/test-harness-hub.mjs` | 仅自用 | —/653 | 排除 | 依赖自用在线 KB、NAS 与运行服务；不作为开源默认全套。 |
| `tests/test-kb-api.mjs` | 仅自用 | —/179 | 开源已有 | 开源 unified-memory、adapters-and-api 覆盖通用 KB API。 |
| `tests/test-media-and-math.mjs` | 仅自用 | —/500 | 开源已有 | 开源 frontend、adapters-and-api 覆盖媒体与数学渲染。 |
| `tests/test-model-and-permissions.mjs` | 仅自用 | —/363 | 开源已有 | 开源 model-scoring、backend 与 native 适配器覆盖通用模型/权限。 |
| `tests/test-native-message-rendering.mjs` | 仅自用 | —/343 | 开源已有 | 开源 frontend 与各 native 测试覆盖消息渲染。 |
| `tests/test-orca-upgrades.mjs` | 仅自用 | —/836 | 开源已有 | 开源 frontend、PWA 与 quote-reply 测试覆盖通用 UX。 |
| `tests/test-permission-controls.mjs` | 仅自用 | —/267 | 开源已有 | 开源 frontend、security 与 backend 覆盖权限控件。 |
| `tests/test-run-lifecycle.mjs` | 仅自用 | —/77 | 开源已有 | 开源 runtime-recovery、interactions 与 native 回归覆盖生命周期。 |
| `tests/test-session-transcript-frontend.mjs` | 仅自用 | —/121 | 开源已有 | 开源 frontend 与 assistant 回归覆盖转录选择与刷新。 |
| `tests/test-subscriptions-frontend.mjs` | 仅自用 | —/52 | 开源已有 | 开源 frontend 与 backend 覆盖通用订阅显示。 |
| `tests/test-subscriptions.mjs` | 仅自用 | —/556 | 开源已有 | 开源 runtime-telemetry 与 backend 覆盖通用订阅；私有账号池排除。 |
| `tests/test-transcript-frontend-integrity.mjs` | 仅自用 | —/214 | 开源已有 | 开源 frontend、assistant 与 native 回归覆盖转录完整性。 |
| `tests/test-transcript-integrity.mjs` | 仅自用 | —/78 | 开源已有 | 开源同名基础模块与 native/rollout 测试覆盖完整性。 |
| `tests/test_codex_desktop_upgrader.py` | 仅自用 | —/70 | 保留自用 | 本机 Codex 桌面升级器测试。 |
| `tests/test_copilot_api_upgrader.py` | 仅自用 | —/214 | 保留自用 | 本机 Copilot API 升级器测试。 |
| `tests/test_openclaw_upgrader.py` | 仅自用 | —/143 | 保留自用 | 本机 OpenClaw 升级器测试。 |
| `workflows.json` | 仅自用 | —/18 | 排除 | 含私有项目、部署、个人业务工作流；通用修复准则已在开源助手实现。 |

## 仅开源版

| 路径 | 关系 | 行数/字节（开源/自用） | 分类 | 处理与依据 |
|---|---|---:|---|---|
| `.env.example` | 仅开源 | 73/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `.gitattributes` | 仅开源 | 16/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `.gitignore` | 仅开源 | 53/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `.nvmrc` | 仅开源 | 1/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `LICENSE` | 仅开源 | 21/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `README.md` | 仅开源 | 319/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `README.zh-CN.md` | 仅开源 | 319/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `bin/capture-showcase.mjs` | 仅开源 | 126/— | 开源专有 | 开源 CLI 或素材工具；不替换自用本机脚本。 |
| `bin/harness-hub.mjs` | 仅开源 | 376/— | 开源专有 | 开源 CLI 或素材工具；不替换自用本机脚本。 |
| `bin/harness-memory.mjs` | 仅开源 | 770/— | 开源专有 | 开源 CLI 或素材工具；不替换自用本机脚本。 |
| `deploy/Dockerfile` | 仅开源 | 36/— | 开源专有 | 通用 Docker、systemd、LaunchAgent、Windows 与 nginx 部署模板；不替换自用 NAS。 |
| `deploy/docker-compose.yaml` | 仅开源 | 100/— | 开源专有 | 通用 Docker、systemd、LaunchAgent、Windows 与 nginx 部署模板；不替换自用 NAS。 |
| `deploy/harness-hub-task.ps1.example` | 仅开源 | 79/— | 开源专有 | 通用 Docker、systemd、LaunchAgent、Windows 与 nginx 部署模板；不替换自用 NAS。 |
| `deploy/harness-hub.plist.example` | 仅开源 | 71/— | 开源专有 | 通用 Docker、systemd、LaunchAgent、Windows 与 nginx 部署模板；不替换自用 NAS。 |
| `deploy/harness-hub.service.example` | 仅开源 | 44/— | 开源专有 | 通用 Docker、systemd、LaunchAgent、Windows 与 nginx 部署模板；不替换自用 NAS。 |
| `deploy/nginx.conf.template` | 仅开源 | 112/— | 开源专有 | 通用 Docker、systemd、LaunchAgent、Windows 与 nginx 部署模板；不替换自用 NAS。 |
| `docs/ARCHITECTURE.md` | 仅开源 | 230/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/ARCHITECTURE.zh-CN.md` | 仅开源 | 230/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/LAN-AND-APPS.md` | 仅开源 | 167/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/LAN-AND-APPS.zh-CN.md` | 仅开源 | 167/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/SECURITY.md` | 仅开源 | 70/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/SECURITY.zh-CN.md` | 仅开源 | 70/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/UNIFIED-MEMORY.md` | 仅开源 | 158/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/UNIFIED-MEMORY.zh-CN.md` | 仅开源 | 158/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `docs/assets/00-unified-assistant.png` | 仅开源 | 386534 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/01-workspace-chat.png` | 仅开源 | 501168 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/02-discovery-usage.png` | 仅开源 | 422777 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/03-lan-nodes-apps.png` | 仅开源 | 398144 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/04-skills-models.png` | 仅开源 | 284076 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/05-unified-memory.png` | 仅开源 | 298352 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/06-ipad-zh.png` | 仅开源 | 363480 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/07-iphone-mobile.png` | 仅开源 | 183608 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/harness-hub-demo.mp4` | 仅开源 | 390477 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/harness-hub-poster.jpg` | 仅开源 | 135543 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/assets/harness-hub-preview.gif` | 仅开源 | 76453 B/— | 开源专有 | 公开演示素材；本轮已使用合成数据重生成，不回迁自用版。 |
| `docs/maintenance.md` | 仅开源 | 55/— | 开源专有 | 公开双语文档；自用版不回迁。 |
| `package.json` | 仅开源 | 55/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `server/adapters/claude.mjs` | 仅开源 | 1424/— | 开源专有 | 开源通用适配器/注册表；不回迁自用专用实现。 |
| `server/adapters/demo.mjs` | 仅开源 | 592/— | 开源专有 | 开源通用适配器/注册表；不回迁自用专用实现。 |
| `server/adapters/ollama.mjs` | 仅开源 | 418/— | 开源专有 | 开源通用适配器/注册表；不回迁自用专用实现。 |
| `server/adapters/registry.mjs` | 仅开源 | 467/— | 开源专有 | 开源通用适配器/注册表；已补终态错误透传至 HTTP；不回迁自用专用实现。 |
| `server/adapters/remote-node.mjs` | 仅开源 | 809/— | 开源专有 | 开源通用适配器/注册表；不回迁自用专用实现。 |
| `server/config.mjs` | 仅开源 | 390/— | 开源专有 | 开源发布、许可、环境模板或工程基线；不回迁自用版。 |
| `server/discovery/apps.mjs` | 仅开源 | 494/— | 开源专有 | 通用本机/LAN/应用发现、mDNS 与节点协议；自用版无同名开源实现。 |
| `server/discovery/index.mjs` | 仅开源 | 261/— | 开源专有 | 通用本机/LAN/应用发现、mDNS 与节点协议；自用版无同名开源实现。 |
| `server/discovery/lan.mjs` | 仅开源 | 515/— | 开源专有 | 通用本机/LAN/应用发现、mDNS 与节点协议；自用版无同名开源实现。 |
| `server/discovery/local.mjs` | 仅开源 | 599/— | 开源专有 | 通用本机/LAN/应用发现、mDNS 与节点协议；自用版无同名开源实现。 |
| `server/discovery/mdns.mjs` | 仅开源 | 639/— | 开源专有 | 通用本机/LAN/应用发现、mDNS 与节点协议；自用版无同名开源实现。 |
| `server/lib/antigravity-desktop.mjs` | 仅开源 | 787/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/auth.mjs` | 仅开源 | 403/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/cli-i18n.mjs` | 仅开源 | 310/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/codex-app-server.mjs` | 仅开源 | 977/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/console-protocol.mjs` | 仅开源 | 254/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/native-cli-capabilities.mjs` | 仅开源 | 40/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/platform.mjs` | 仅开源 | 630/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/prompt-urls.mjs` | 仅开源 | 50/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/qr.mjs` | 仅开源 | 565/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/runtime-telemetry.mjs` | 仅开源 | 1237/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/security.mjs` | 仅开源 | 513/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/session-titles.mjs` | 仅开源 | 67/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/lib/subscriptions.mjs` | 仅开源 | 2382/— | 开源专有 | 开源通用安全、协议、跨平台或配置模块；不回迁自用版。 |
| `server/memory/config.mjs` | 仅开源 | 476/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/index.mjs` | 仅开源 | 682/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/lock-io.mjs` | 仅开源 | 368/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/native-probes.mjs` | 仅开源 | 544/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/query.mjs` | 仅开源 | 250/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/reflection.mjs` | 仅开源 | 875/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/render.mjs` | 仅开源 | 408/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/schema.mjs` | 仅开源 | 1062/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `server/memory/skills.mjs` | 仅开源 | 587/— | 开源专有 | 通用 SIM v2、锁、查询、技能与原生记忆隔离；自用适配器不能替换。 |
| `tests/run-all.mjs` | 仅开源 | 154/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-adapters-and-api.mjs` | 仅开源 | 1701/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-antigravity-desktop.mjs` | 仅开源 | 148/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-antigravity-quota.mjs` | 仅开源 | 49/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-assistant-status.mjs` | 仅开源 | 895/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-assistant-wire-and-routing.mjs` | 仅开源 | 137/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-backend-regressions.mjs` | 仅开源 | 1354/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-claude-native.mjs` | 仅开源 | 190/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-codex-rollouts.mjs` | 仅开源 | 200/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-composer-enter.mjs` | 仅开源 | 114/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-discovery.mjs` | 仅开源 | 442/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-frontend-responsive.mjs` | 仅开源 | 597/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-gemini-native.mjs` | 仅开源 | 108/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-muse.mjs` | 仅开源 | 169/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-native-antigravity.mjs` | 仅开源 | 330/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-native-codex.mjs` | 仅开源 | 1081/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-native-copilot-openclaw.mjs` | 仅开源 | 833/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-runtime-recovery.mjs` | 仅开源 | 409/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-runtime-telemetry.mjs` | 仅开源 | 757/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-security-auth.mjs` | 仅开源 | 401/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-unified-memory.mjs` | 仅开源 | 488/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |
| `tests/test-windows-compat.mjs` | 仅开源 | 502/— | 开源专有 | 开源隔离回归；不回迁自用生产测试。 |

## 双端同字节（不属于差异）

这些文件无需迁移或脱敏重写；逐项列出以便复核清单完整性。

| 路径 | 关系 | 行数/字节（开源/自用） | 分类 | 处理与依据 |
|---|---|---:|---|---|
| `bin/copilot-desktop-steer.mjs` | 共同/相同 | 296/296 | 同字节 | 无需改动。 |
| `bin/install-copilot-desktop-steering.sh` | 共同/相同 | 13/13 | 同字节 | 无需改动。 |
| `ios/HarnessHubIOS.xcodeproj/project.pbxproj` | 共同/相同 | 339/339 | 同字节 | 无需改动。 |
| `ios/HarnessHubIOS.xcodeproj/xcshareddata/xcschemes/HarnessHubIOS.xcscheme` | 共同/相同 | 51/51 | 同字节 | 无需改动。 |
| `ios/Package.swift` | 共同/相同 | 31/31 | 同字节 | 无需改动。 |
| `ios/README.md` | 共同/相同 | 66/66 | 同字节 | 无需改动。 |
| `ios/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png` | 共同/相同 | 212482/212482 B | 同字节 | 无需改动。 |
| `ios/Resources/Assets.xcassets/AppIcon.appiconset/Contents.json` | 共同/相同 | 14/14 | 同字节 | 无需改动。 |
| `ios/Resources/Assets.xcassets/Contents.json` | 共同/相同 | 6/6 | 同字节 | 无需改动。 |
| `ios/Resources/Assets.xcassets/LaunchBackground.colorset/Contents.json` | 共同/相同 | 20/20 | 同字节 | 无需改动。 |
| `ios/Resources/Icons/AppIcon60x60@2x.png` | 共同/相同 | 12316/12316 B | 同字节 | 无需改动。 |
| `ios/Resources/Icons/AppIcon60x60@3x.png` | 共同/相同 | 23765/23765 B | 同字节 | 无需改动。 |
| `ios/Resources/Icons/AppIcon76x76@2x~ipad.png` | 共同/相同 | 18342/18342 B | 同字节 | 无需改动。 |
| `ios/Resources/Icons/AppIcon83.5x83.5@2x~ipad.png` | 共同/相同 | 21298/21298 B | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/AppCoordinator.swift` | 共同/相同 | 635/635 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/ControlAndOfflineSheets.swift` | 共同/相同 | 256/256 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/HarnessHubIOSApp.swift` | 共同/相同 | 244/244 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/NativeSessionConsoleView.swift` | 共同/相同 | 946/946 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/SelectableQuoteTextView.swift` | 共同/相同 | 307/307 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/UnifiedAssistantAndDiffViews.swift` | 共同/相同 | 691/691 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubApp/WebWorkbenchView.swift` | 共同/相同 | 214/214 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/BackgroundRunDiffEngine.swift` | 共同/相同 | 278/278 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/EndpointRacer.swift` | 共同/相同 | 182/182 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/HubAPIClient.swift` | 共同/相同 | 775/775 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/HubEndpointModels.swift` | 共同/相同 | 206/206 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/KeychainAuthStore.swift` | 共同/相同 | 157/157 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/MarkdownAndDiffModels.swift` | 共同/相同 | 454/454 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/NativeBridgeUserScript.swift` | 共同/相同 | 413/413 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/OfflineSnapshotStore.swift` | 共同/相同 | 136/136 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/ProvisioningProfileInspector.swift` | 共同/相同 | 156/156 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/QuoteReplyModels.swift` | 共同/相同 | 83/83 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubCore/TailscaleAndNetworkMonitor.swift` | 共同/相同 | 160/160 | 同字节 | 无需改动。 |
| `ios/Sources/HarnessHubVerify/main.swift` | 共同/相同 | 211/211 | 同字节 | 无需改动。 |
| `ios/scripts/export-ipa.sh` | 共同/相同 | 351/351 | 同字节 | 无需改动。 |
| `ios/scripts/generate-icon.py` | 共同/相同 | 120/120 | 同字节 | 无需改动。 |
| `ios/scripts/install-renew-launchd.sh` | 共同/相同 | 86/86 | 同字节 | 无需改动。 |
| `ios/scripts/preflight-env.sh` | 共同/相同 | 85/85 | 同字节 | 无需改动。 |
| `ios/scripts/renew-personal-team.sh` | 共同/相同 | 171/171 | 同字节 | 无需改动。 |
| `ios/scripts/setup-auto-sign.sh` | 共同/相同 | 331/331 | 同字节 | 无需改动。 |
| `ios/tests/test-ios-bridge-and-scripts.mjs` | 共同/相同 | 521/521 | 同字节 | 无需改动。 |
| `server/lib/antigravity-quota.mjs` | 共同/相同 | 56/56 | 同字节 | 无需改动。 |
| `server/lib/assistant-repair-evidence.mjs` | 共同/相同 | 1/1 | 同字节 | 无需改动。 |
| `server/lib/copilot-session-status.mjs` | 共同/相同 | 497/497 | 同字节 | 无需改动。 |
| `server/lib/maintenance-gate.mjs` | 共同/相同 | 207/207 | 同字节 | 无需改动。 |
| `server/lib/transcript-integrity.mjs` | 共同/相同 | 117/117 | 同字节 | 无需改动。 |
| `web/composer-enter.js` | 共同/相同 | 26/26 | 同字节 | 无需改动。 |
| `web/favicon.svg` | 共同/相同 | 19/19 | 同字节 | 无需改动。 |
| `web/icons/apple-touch-icon.png` | 共同/相同 | 21654/21654 B | 同字节 | 无需改动。 |
| `web/icons/icon-192.png` | 共同/相同 | 23833/23833 B | 同字节 | 无需改动。 |
| `web/icons/icon-512.png` | 共同/相同 | 106236/106236 B | 同字节 | 无需改动。 |
| `web/icons/icon-maskable-512.png` | 共同/相同 | 71021/71021 B | 同字节 | 无需改动。 |
| `web/kb-console.css` | 共同/相同 | 820/820 | 同字节 | 无需改动。 |
| `web/orca-ux.css` | 共同/相同 | 2899/2899 | 同字节 | 无需改动。 |
| `web/pwa-experience.js` | 共同/相同 | 411/411 | 同字节 | 无需改动。 |
| `web/quote-reply.js` | 共同/相同 | 846/846 | 同字节 | 无需改动。 |
| `web/session-permissions.js` | 共同/相同 | 165/165 | 同字节 | 无需改动。 |
| `web/sw.js` | 共同/相同 | 135/135 | 同字节 | 无需改动。 |
| `web/vendor/katex/LICENSE` | 共同/相同 | 21/21 | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_AMS-Regular.woff2` | 共同/相同 | 28076/28076 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2` | 共同/相同 | 6912/6912 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2` | 共同/相同 | 6908/6908 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2` | 共同/相同 | 11348/11348 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2` | 共同/相同 | 11316/11316 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Main-Bold.woff2` | 共同/相同 | 25324/25324 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2` | 共同/相同 | 16780/16780 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Main-Italic.woff2` | 共同/相同 | 16988/16988 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Main-Regular.woff2` | 共同/相同 | 26272/26272 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2` | 共同/相同 | 16400/16400 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Math-Italic.woff2` | 共同/相同 | 16440/16440 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2` | 共同/相同 | 12216/12216 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2` | 共同/相同 | 12028/12028 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2` | 共同/相同 | 10344/10344 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Script-Regular.woff2` | 共同/相同 | 9644/9644 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Size1-Regular.woff2` | 共同/相同 | 5468/5468 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Size2-Regular.woff2` | 共同/相同 | 5208/5208 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Size3-Regular.woff2` | 共同/相同 | 3624/3624 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Size4-Regular.woff2` | 共同/相同 | 4928/4928 B | 同字节 | 无需改动。 |
| `web/vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2` | 共同/相同 | 13568/13568 B | 同字节 | 无需改动。 |
| `web/vendor/katex/katex.js` | 共同/相同 | 16470/16470 | 同字节 | 无需改动。 |
| `web/vendor/katex/katex.min.css` | 共同/相同 | 1/1 | 同字节 | 无需改动。 |
| `web/vendor/mermaid/LICENSE` | 共同/相同 | 21/21 | 同字节 | 无需改动。 |
| `web/vendor/mermaid/mermaid.min.js` | 共同/相同 | 4329/4329 | 同字节 | 无需改动。 |

## 验证与边界

- 完整性：脚本对两份目录做全集合差分，逐项输出；本报告覆盖所有差异文件和同字节文件。
- 功能：同名文件不等于同实现；大文件逐项对照了函数、入口、测试和配置边界。开源已有等价功能不重复搬运。
- 隐私：报告不含真实私有路径、用户名、账号、Token、内网 IP、资产、量化业务或会话内容。
- 本轮不修改自用版；不提交、不推送。

## 本轮 Copilot App：原未同步修复、脱敏与入口核对

以下是对自用版实际差异做出的处置。未将私有工作区、真实会话、账号、凭据或业务数据纳入开源；所有新增验证使用临时目录、合成会话 ID、合成提示词和本机回环地址。

| 原未同步项 | 当前状态及脱敏处理 | 实际改动与入口证据 | 验证边界 |
|---|---|---|---|
| 完整原生 transcript 读取 | 已补齐。显式读取使用全文件，列表仍有界；没有复制私有日志或路径。 | `server/adapters/copilot.mjs:114`、`:1481`、`:1709`；HTTP 夹具 `tests/test-copilot-desktop-sync.mjs:93`、`:111`。 | HTTP 回读 5103 条消息，首条仍为 `fixture-0`；另有 2 MB / 280 工具步骤夹具。 |
| 默认 2000 条、显式上限 5000 条 | 已补齐。复用共享 `transcriptMessageLimit`，默认不限条数；夹具使用合成事件。 | `server/adapters/copilot.mjs:2013`；`server/index.mjs:2691`；`web/app.js:4373`、`:4469`；`tests/test-copilot-desktop-sync.mjs:114`。 | 已验证 `GET /api/sessions/copilot/<合成ID>?limit=all` 返回 5103 条；前端 URL 有源码断言，未在真实 App UI 手动打开。 |
| steering 缺失 turn ID | 已补齐。显式 `interactionId` 优先，无 ID 的 steering 继承根轮次；保留 `delivery` 与 `steering` 标志，仅用合成 `turn-5099` 验证。 | `server/adapters/copilot.mjs:195`、`:254`；`tests/test-copilot-desktop-sync.mjs:101`、`:117`。 | HTTP 验证 `desktop:turn-5099`；真实 App 的跨轮次关联未验证。 |
| 原生文本内容块与文本回退 | 已补齐。支持字符串、数组块 `text` 及 `data.text` 回退；不复制自用数据或附件。 | `server/adapters/copilot.mjs:154`、`:302`；`tests/test-copilot-desktop-sync.mjs:103`、`:120`。 | HTTP 验证合成文本块 `final fixture`；未验证真实 App 的图片附件或文件附件。 |
| 独立 reasoning 与重复内联 reasoning | 已补齐。独立 `assistant.reasoning` 可见，重复文本去重；使用合成 reasoning。 | `server/adapters/copilot.mjs:259`、`:269`；`tests/test-copilot-desktop-sync.mjs:102`、`:118`。 | HTTP 验证仅出现一条 `fixture reasoning`；未验证真实 App 的流式分块形式。 |
| 重复 assistant 消息 ID | 已补齐。复用 `mergeAssistantText`，按 `messageId` 合并，保留轮次与阶段；不使用私有回答。 | `server/adapters/copilot.mjs:305`；`tests/test-copilot-desktop-sync.mjs:104`、`:120`。 | HTTP 验证重复内容不增加消息；未验证真实 App 的非重复增量分块。 |
| 终态错误及 HTTP 透传 | 已补齐。适配器使用 `scrubSecrets` 脱敏错误，再由 registry 传出；无需 Desktop DB 行即可返回 `error`。未复制真实错误。 | `server/adapters/copilot.mjs:227`、`:2087`；`server/adapters/registry.mjs:280`；`server/index.mjs:958`、`:2693`；`tests/test-copilot-desktop-sync.mjs:105`、`:123`。 | HTTP 验证 `terminalTurnStatus=error`、`terminalError=fixture terminal failure`；真实生产错误未验证。 |
| WebSocket 握手接受值未校验 | 已补齐。按 RFC6455 校验 `Sec-WebSocket-Accept`；模拟服务返回错误值，不使用真实端点或 token。 | `server/lib/copilot-desktop-sync.mjs:838`、`:869`；`tests/test-copilot-desktop-sync.mjs:79`。 | 夹具验证无效接受值返回 `handshake_rejected`；正常握手由模拟服务验证。未连接真实 App。 |
| runtime 退役后状态残留 | 已补齐。退役写入空闲、无后台工作及 `retired` 阶段；后续活动可恢复运行。没有访问真实运行状态。 | `server/lib/copilot-desktop-sync.mjs:1107`；`tests/test-copilot-desktop-sync.mjs:558`、`:575`。 | 模拟 WebSocket 验证 idle、`externalTurn` 清除及再次 running；未验证真实 App 的退役/重连。 |
| `workspace.yaml` 独立元数据变化 | 已补齐。单独跟踪签名，发出 `desktop.metadata_changed`；覆盖修改和删除，不将它误报为 transcript 活动。 | `server/lib/copilot-desktop-sync.mjs:976`、`:1015`、`:1050`；`tests/test-copilot-desktop-sync.mjs:130`、`:149`、`:157`。 | 临时目录真实 fs watcher 验证两次元数据事件、无 transcript 活动；未验证真实 Copilot App 写入时序。 |

仍未迁移、已明确识别的自用版能力：

| 未迁移项 | 处置与脱敏 | 核对/缺失验证 |
|---|---|---|
| 助手面板的折叠状态保留 | `web/assistant-console.js` 的自用版独有 `disclosures`、`captureDisclosures` 和 `disclosureOpen`；本轮未迁移。自用代码使用内存映射，不宣称跨重启持久化。未复制私有对话、折叠状态或 UI 数据。开源现有选区保护与状态刷新保留。 | 自用版函数 `disclosureKey`、`disclosureOpen`、`captureDisclosures`；开源未发现相同状态；未验证此特性在开源 UI。 |
| 助手线程/轮次修订恢复 | `web/assistant-console.js` 的自用版独有 `threadRevisions`、`turnRevisions` 和 `recoverAssistantThread`；本轮未迁移。未复制线程 ID、回复内容或真实请求。 | 自用版函数 `markAssistantRevision`、`applyThreadRecovery`、`recoverAssistantThread`；开源未发现相同状态；未验证此特性的开源 UI 回放。 |
| 原生 transcript 图片块/附件回读 | 自用版 `server/adapters/copilot.mjs` 有 `extractImagesFromContentBlocks`、附件归一化及图片合并；开源原生 transcript 解析未发现对应逻辑。开源现有发送图片与 Hub 记录不能替代原生回读。本轮未迁移，未复制真实图片、路径或附件。 | 自用版函数 `parseCopilotEventsFile` 内的 `blockImgs`、`attachImgs`；开源当前原生解析只处理文本块；未验证真实 App 的图片回读。 |
| 带工具请求的 assistant 默认阶段 | 自用版在有工具请求且无图片时把消息标为 `commentary`；开源当前原生解析仅保留显式 `data.phase`。本轮未迁移，不复制私有消息。 | 自用版 `isExplicitCommentary`；开源 `server/adapters/copilot.mjs:318`；未验证真实 App 的默认阶段输出。 |

本轮 Git 与验证记录：

- `git status --short --untracked-files=all`：28 个已跟踪修改、4 个未跟踪。Copilot 的 4 个已跟踪文件为 `server/adapters/copilot.mjs`（57 增/19 删）、`server/adapters/registry.mjs`（1/0）、`server/lib/copilot-desktop-sync.mjs`（27/4）、`tests/test-copilot-desktop-sync.mjs`（104/0）。
- 其余 24 个已跟踪修改沿用此前工作：README 双语 2 个、showcase 资产 11 个、发现/服务器/助手/内存源码 5 个、发现/助手测试 2 个、web 4 个。4 个未跟踪为 `bin/capture-showcase.mjs`、`docs/PARITY-DIFF.md`、`server/lib/assistant-model-health.mjs`、`server/lib/assistant-routing-resilience.mjs`；未回退或提交。
- `git diff --stat` 仅覆盖已跟踪文件，不能反映 `docs/PARITY-DIFF.md`。为单独核对该未跟踪文件，使用 `git diff --no-index --stat /dev/null docs/PARITY-DIFF.md`；退出码 1 表示文件存在差异，非执行失败。
- 已复用定向验证：`node --test tests/test-copilot-desktop-sync.mjs tests/test-copilot-session-status.mjs tests/test-copilot-desktop-extension.mjs`，13/13 通过；全量 `npm test`，34/34 套件通过；`git diff --check` 无输出。定向测试中的 HTTP 夹具实际调用 `createHubServer`，请求真实 Hub 路由并断言 JSON；WebSocket 夹具使用本机模拟服务。
- 对本轮 4 个 Copilot 源码/测试文件扫描私有家目录、RFC1918 地址、邮箱及常见 token 模式，结果为空；`127.0.0.1` 为测试回环，未作为私网地址报告。未使用真实 Copilot App、真实账户或真实会话；真实 App 的握手、运行时退役/恢复、workspace 文件时序及 UI 未验证。本轮无提交、无推送。
