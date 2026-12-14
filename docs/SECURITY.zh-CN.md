# 安全模型与明确非目标

**[English](SECURITY.md)** | **[简体中文](SECURITY.zh-CN.md)** · [返回 README](../README.zh-CN.md)

---

Harness Hub 面向本机与受信任局域网的 AI 工程协作场景，以最小权限、严格路径隔离与清晰边界为设计核心。

## 1. 网络与认证边界

### 默认本机回环模式（`127.0.0.1:18788`）

- 未指定 `--lan` 时，服务仅绑定 `127.0.0.1`，不对任何外部网卡暴露。
- 如需在本机也启用登录保护，可设置 `HARNESS_HUB_AUTH_REQUIRED=1` 或运行 `node bin/harness-hub.mjs init`。

### 局域网工作台模式（`--lan` 或非回环 `--host`）

- 一旦绑定非回环地址，系统自动强制启用 `authRequired: true`。
- 登录密码以加盐 `scrypt` 哈希存储于 `<dataDir>/auth.json`（POSIX 文件权限 `0o600`；Windows NTFS 卷自动通过 `icacls` 移除继承并收敛为仅当前用户、`SYSTEM` 与 `Administrators` 可访问）；明文 `HARNESS_HUB_PASSWORD` 仅用于首次引导生成哈希凭据文件。
- `POST /api/auth/login` 成功后签发随机令牌并写入 `HttpOnly`、`SameSite=Lax` Cookie；`POST /api/auth/logout` 在服务端立即吊销会话并清除 Cookie。
- 所有状态变更类 `/api/*` 请求均校验 `Sec-Fetch-Site`、`Origin` 以及 `Referer` 回退请求头与目标 Host 一致性，防范跨站请求伪造（CSRF）。
- 在主控模式（`--mode hub`，默认）下，所有 `/api/node/*` 路由均关闭并返回 `404`，确保局域网请求无法绕过 Hub Cookie 登录与同源校验。
- 部署于 TLS 反向代理之后时，请开启 `HARNESS_HUB_TRUST_PROXY=1` 与 `HARNESS_HUB_COOKIE_SECURE=1`（或保持 `auto` 并透传 `X-Forwarded-Proto: https`）。

### 受信任局域网节点模式（`--mode node`）

- `--mode node` 面向用户受信任的私有局域网，各节点机器上的代理已在本地完成登录并正常运行。
- 公开信标（`GET /api/discovery/beacon`）与 mDNS TXT 记录仅包含最小化无敏感元数据（`nodeId`、`name`、`mode`、`proto` 及代理/应用名称），绝不包含凭据、本机路径或会话内容。
- 在多人共享办公局域网等更严格的网络环境中，可在节点与主 Hub 侧设置共享的 `HARNESS_HUB_NODE_TOKEN`；启用后全部 `/api/node/*` 请求均需携带 `Authorization: Bearer <token>` 并以恒定时间比对校验。

## 2. 纵深防御原语（`server/lib/security.mjs`）

| 防护函数 | 安全作用 |
| --- | --- |
| `safeSessionId(id)` | 在全部适配器与路由中拒绝路径穿越（`..`、斜杠、空字节）与非法会话 ID。 |
| `assertPathUnderRoots(targetPath, roots)` | 在执行工作区 Git Diff、`@` 文件补全、`/api/media/file` 读取或 Skill 软链前解析软链与 Windows 目录联接（`realpath`），拦截 NTFS 备用数据流（ADS）与保留设备名，确保目标严格位于允许根目录内。 |
| `assertLoopbackUrl(urlStr)` | 将本地守护进程探测严格限制在本机回环地址，防范 SSRF。 |
| `sanitizeChildEnv(extra)` | 启动本地代理 CLI 子进程前构造干净的环境变量集合（Windows 下支持大小写不敏感的敏感键剥离并保留规范化 `PATH`），避免无关机密泄露。 |
| `scrubSecrets(text)` | 在持久化统一记忆或输出脱敏日志前自动替换 Bearer 令牌、API Key、私钥头与常见凭据模式。 |
| `isSensitiveFilename(name)` | 在文件引用与工作区浏览中拦截 `.env*`、私钥、凭据库、令牌文件、NTFS 备用数据流（`::$DATA`）及尾部点/空格变体。 |

## 3. 安全适配器与工作区默认态

- **默认受限沙盒与显式核查审批** — 每个编程代理适配器默认以受限沙盒模式启动（如 `workspace-write`、`default` 或 `sandbox`）。所有高风险工具调用与人工确认统一汇总至完整 **待确认交互栏**（`/api/interactions`）；从活动通知铃铛点击待审批项时始终跳转会话并展开完整审批详情（命令、工作目录与差异），绝不提供盲点一键放行。
- **严格工作区与媒体路径隔离** — 显式配置 `HARNESS_HUB_WORKSPACES`（或配置文件中的 `workspaces`）后，`allowedRoots` 将严格收敛在已配置的真实工作区目录内（不隐式放宽至 `$HOME` 或 `/tmp`），统一覆盖 Git Diff、`@` 引用、会话 `cwd` 与 `GET /api/media/file`。媒体路由要求认证、附带 `X-Content-Type-Options: nosniff`，并对 SVG 响应强制附加严格沙盒 CSP（`default-src 'none'; style-src 'unsafe-inline'; sandbox`）。
- **受控 Skill 软链治理** — `POST /api/skills/:folder/link` 检测到内容分叉时拒绝覆盖并在前端隐藏自动软链控件，强制校验 `linkable: true` 与真实路径根目录边界，并要求显式传入 `confirm: true`。
- **前端内容安全** — Web UI 渲染 Markdown、本地离线 KaTeX 公式（`trust: false`）与本地离线 Mermaid 图表（`securityLevel: "strict"`）时防 XSS 注入，不加载任何外部 CDN 脚本，并下发严格的安全响应头。

## 4. 明确非目标（Non-Goals）

为保持攻击面精简可控，Harness Hub 刻意排除以下功能：

- **零非官方 API 反向代理** — 不内置也不依赖任何非官方 API 反向代理、凭据转发中继或订阅共享代理，仅对接官方 CLI、官方 API 及本地 OpenAI 兼容服务（如 Ollama）。
- **零浏览器与私有应用数据库抓取** — 不读取浏览器 Cookie/历史数据库，不解析未公开的私有桌面应用缓存，不向第三方已登录网页标签页注入脚本，也不通过界面自动化劫持剪贴板。
- **零跨机任意 SSH 命令执行** — 多机协作统一通过职责受限的 `--mode node` HTTP + SSE 协议完成，不在远端主机动态拼接或执行任意 SSH 脚本。
- **零无人值守的无限制默认执行** — 适配器默认不启用跳过权限校验的参数，也不运行后台自动批准循环。
- **不建议无 TLS 直接暴露于公网** — 为兼顾本地与局域网效率，服务原生提供 HTTP。如需在私有局域网外远程访问，请务必前置 TLS 终止反向代理（参见 [deploy/nginx.conf.template](../deploy/nginx.conf.template)）或通过 WireGuard / Tailscale 等私有加密组网访问。

## 5. 部署加固清单

1. 若无局域网多设备访问需求，保持默认的 `127.0.0.1` 本机回环监听。
2. 启用 `--lan` 前运行 `node bin/harness-hub.mjs init` 设置强密码。
3. 在共享办公网或多租户局域网运行 `--mode node` 时，配置 `HARNESS_HUB_NODE_TOKEN`。
4. 显式设置 `HARNESS_HUB_WORKSPACES`，仅暴露需要查看 Git Diff 与 `@` 引用的项目目录。
5. 容器部署使用非 root 用户、只读根文件系统（`read_only: true`）与 `cap_drop: [ALL]`（[deploy/docker-compose.yaml](../deploy/docker-compose.yaml) 已默认配置）。
6. 跨公网访问时在 Nginx/Caddy 层终止 TLS（并设置 `HARNESS_HUB_TRUST_PROXY=1` 与 `HARNESS_HUB_COOKIE_SECURE=1`），或使用私有 VPN 隧道。

## 6. 安全漏洞反馈

如发现安全隐患，请勿在公开 Issue 中直接披露利用细节。请通过私密渠道联系仓库维护者，提供复现步骤、受影响版本与潜在影响范围以便及时协同修复。
