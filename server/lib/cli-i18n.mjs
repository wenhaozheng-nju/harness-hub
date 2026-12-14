// Shared EN/ZH language resolution and CLI translation tables for Harness Hub.

export function normalizeLang(raw) {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!clean) return null;
  if (clean === "en" || clean.startsWith("en-") || clean === "english") return "en";
  if (
    clean === "zh" ||
    clean.startsWith("zh-") ||
    clean === "cn" ||
    clean === "chinese" ||
    clean === "中文"
  ) {
    return "zh";
  }
  return null;
}

export function resolveLang({ flagLang, configLang, env = process.env } = {}) {
  const fromFlag = normalizeLang(flagLang);
  if (fromFlag) return fromFlag;

  const fromEnv = normalizeLang(env?.HARNESS_HUB_LANG);
  if (fromEnv) return fromEnv;

  const fromConfig = normalizeLang(configLang);
  if (fromConfig) return fromConfig;

  const locale = String(env?.LC_ALL || env?.LC_MESSAGES || env?.LANG || "")
    .trim()
    .toLowerCase();
  if (locale.startsWith("zh")) return "zh";
  if (locale) return "en";

  if (env === process.env) {
    try {
      const sysLocale = String(Intl.DateTimeFormat().resolvedOptions().locale || "")
        .trim()
        .toLowerCase();
      if (sysLocale.startsWith("zh")) return "zh";
    } catch {
      // ignore Intl errors
    }
  }

  return "en";
}

const MESSAGES = {
  en: {
    "hub.help": [
      "harness-hub v{version} - Unified Cross-Harness AI Console (Zero Dependencies)",
      "",
      "Usage:",
      "  harness-hub [start] [options]",
      "  harness-hub init [--with-examples] [--lang <en|zh>] [--data-dir <dir>] [--memory-dir <dir>] [--config <path>]",
      "  harness-hub discover [--timeout <ms>] [--json] [--no-mdns] [--lang <en|zh>]",
      "",
      "Start Options:",
      "  --host <addr>       Bind address (default: 127.0.0.1; --lan binds 0.0.0.0)",
      "  --port <num>        HTTP port (default: 18788, use 0 for ephemeral port)",
      "  --lan               Bind 0.0.0.0, require salted scrypt login, print LAN URLs & QR code",
      "  --mode <hub|node>   Run full console (hub) or lightweight LAN peer agent (node)",
      "  --demo              Enable built-in bilingual Demo Playground harness",
      "  --lang <en|zh>      CLI and default Web UI language (default: auto-detect from locale)",
      "  --name <label>      Friendly instance name announced on LAN via mDNS",
      "  --no-mdns           Disable UDP multicast mDNS discovery/announcement",
      "  --local-only        Listen on loopback and disable LAN node connections",
      "  --config <path>     Path to JSON configuration file",
      "  --data-dir <dir>    State directory (default: ~/.harness-hub)",
      "  --memory-dir <dir>  Unified Memory directory (default: <data-dir>/memory)",
      "  --username <name>   Login username when auth is enabled (default: admin)",
      "  --password <pass>   Bootstrap login password (stored only as salted scrypt hash)",
      "  --node-token <tok>  Optional shared Bearer token for LAN node endpoints",
      "  -v, --version       Print version",
      "  -h, --help          Show this help message",
      "",
      "Examples:",
      "  harness-hub --demo",
      "  harness-hub --lan --lang en",
      "  harness-hub --mode node --name workstation",
      "  harness-hub discover --json",
      "  harness-hub init --with-examples",
    ].join("\n"),
    "hub.start.banner": "Harness Hub v{version} started ({mode} mode)",
    "hub.start.localUrl": "  Local URL   : {url}",
    "hub.start.lanUrl": "  LAN URL     : {url}",
    "hub.start.instance": "  Instance    : {name} ({nodeId})",
    "hub.start.harnesses": "  Harnesses   : {list}",
    "hub.start.harnessesNone": "none detected",
    "hub.start.mdns": "  mDNS LAN    : {state}",
    "hub.start.mdnsEnabled": "enabled (_harness-hub._tcp.local)",
    "hub.start.mdnsDisabled": "disabled",
    "hub.start.memoryDir": "  Memory dir  : {dir}",
    "hub.start.lang": "  Language    : {lang}",
    "hub.start.demoEnabled": "  Demo mode   : enabled (bilingual starter sessions ready)",
    "hub.start.nodeAccess": "  Node access : {state}",
    "hub.start.nodeAccessToken": "protected by optional HARNESS_HUB_NODE_TOKEN",
    "hub.start.nodeAccessDirect": "direct trusted-LAN auto-discovery enabled",
    "hub.start.authRequired": "  Auth        : required (salted scrypt, username={username})",
    "hub.start.generatedPassword": "  Password    : {password}  (generated once; stored hashed in auth.json)",
    "hub.start.qrTitle": "Scan from iPhone / iPad ({url}):",
    "hub.init.success": "Harness Hub initialized successfully:",
    "hub.init.configFile": "  Config file : {path}",
    "hub.init.authFile": "  Auth file   : {path} (salted scrypt hash, mode 0600)",
    "hub.init.username": "  Username    : {username}",
    "hub.init.password": "  Password    : {password}  (save this; shown once)",
    "hub.init.lang": "  Language    : {lang}",
    "hub.init.memoryDir": "  Memory dir  : {dir}",
    "hub.init.created": "  Created     : {files}",
    "hub.discover.header": "Harness Hub Discovery ({name} / {platform})",
    "hub.discover.localHarnesses": "Local Harnesses:",
    "hub.discover.apps": "Desktop & Web Apps:",
    "hub.discover.lanPeers": "LAN Peers ({count}):",
    "hub.discover.lanEmpty": "  None discovered on LAN yet. Start peer machines with: harness-hub --mode node",
    "hub.discover.col.id": "ID",
    "hub.discover.col.name": "Name",
    "hub.discover.col.status": "Status",
    "hub.discover.col.defaultMode": "Default Mode",
    "hub.discover.col.version": "Version",
    "hub.discover.col.kind": "Kind",
    "hub.discover.col.connector": "Connector",
    "hub.discover.col.nodeId": "Node ID",
    "hub.discover.col.endpoint": "Endpoint",
    "hub.discover.col.harnesses": "Harnesses",
    "hub.discover.status.running": "running",
    "hub.discover.status.available": "available",
    "hub.discover.status.notFound": "not found",
    "hub.discover.status.installed": "installed",
    "hub.discover.status.web": "web",
    "hub.discover.status.online": "online",
    "hub.discover.status.offline": "offline",
    "hub.err.unknownCommand": "Unknown command: {cmd}",
    "hub.err.helpHint": "Run 'harness-hub --help' for usage.",
    "hub.err.prefix": "harness-hub error:",
    "ask.help": [
      "hub-ask - Cross-harness session collaboration CLI (zero dependencies)",
      "",
      "Usage:",
      "  hub-ask list [--harness <id>] [--limit <n>] [--search <q>] [--lang <en|zh>] [--json]",
      "  hub-ask read <harness> <sessionId> [--turns <n>] [--lang <en|zh>] [--json]",
      "  hub-ask send <toHarness> <prompt...> [--session <id>] [--from <h:id>] [--model <m>] [--cwd <dir>] [--mode <mode>] [--wait|--no-wait] [--timeout <ms>] [--depth <n>] [--chain <a,b>] [--lang <en|zh>] [--json]",
      "  hub-ask wait <relayId> [--timeout <ms>] [--lang <en|zh>] [--json]",
      "  hub-ask handoff <fromH:fromId> <toHarness> [--mode summary|recent] [--turns <n>] [--diff] [--note <text>] [--title <t>] [--cwd <dir>] [--model <m>] [--preview] [--lang <en|zh>] [--json]",
      "  hub-ask links [<harness> <sessionId>] [--limit <n>] [--lang <en|zh>] [--json]",
      "",
      "Environment:",
      "  HARNESS_HUB_URL               Hub base URL (default http://127.0.0.1:18788)",
      "  HARNESS_HUB_LANG              CLI language (en or zh)",
      "  HARNESS_HUB_RELAY_TOKEN_FILE  Loopback relay Bearer token path",
      "  HARNESS_HUB_RELAY_DEPTH       Default relay recursion depth",
      "  HARNESS_HUB_RELAY_CHAIN       Comma-separated visited session chain",
    ].join("\n"),
    "ask.untitled": "(untitled)",
    "ask.relayStarted": "Relay started: relayId={relayId} session={harness}:{sessionId}",
    "ask.statusLine": "Status: {status}",
    "ask.statusUnknown": "unknown",
    "ask.handoffStarted": "Handoff started: {harness}:{sessionId} (runId={runId})",
    "ask.err.timeout": "Request to Harness Hub timed out",
    "ask.err.invalidJson": "Invalid JSON response",
    "ask.err.invalidSpec": "Invalid session spec (expected <harness>:<sessionId>): {spec}",
    "ask.err.usageRead": "Usage: hub-ask read <harness> <sessionId>",
    "ask.err.usageSend": "Usage: hub-ask send <toHarness> <prompt...>",
    "ask.err.usageWait": "Usage: hub-ask wait <relayId>",
    "ask.err.usageHandoff": "Usage: hub-ask handoff <fromH:fromId> <toHarness>",
    "ask.err.unknownCmd": "Unknown subcommand: {cmd}",
    "ask.err.prefix": "hub-ask error:",
  },
  zh: {
    "hub.help": [
      "harness-hub v{version} - 跨端统一 AI 编程控制台（零外部依赖）",
      "",
      "用法:",
      "  harness-hub [start] [选项]",
      "  harness-hub init [--with-examples] [--lang <en|zh>] [--data-dir <dir>] [--memory-dir <dir>] [--config <path>]",
      "  harness-hub discover [--timeout <ms>] [--json] [--no-mdns] [--lang <en|zh>]",
      "",
      "启动选项:",
      "  --host <addr>       监听地址（默认 127.0.0.1；--lan 自动绑定 0.0.0.0）",
      "  --port <num>        HTTP 端口（默认 18788，传 0 使用随机空闲端口）",
      "  --lan               绑定 0.0.0.0，启用加盐 scrypt 登录认证，并打印局域网地址与二维码",
      "  --mode <hub|node>   运行完整控制台（hub）或轻量局域网节点代理（node）",
      "  --demo              启用内置中英双语 Demo Playground 演示模式",
      "  --lang <en|zh>      设置 CLI 与 Web UI 默认语言（默认按系统语言自动识别）",
      "  --name <label>      在局域网 mDNS 中广播的友好实例名称",
      "  --no-mdns           禁用 UDP 组播 mDNS 局域网发现与广播",
      "  --local-only        仅监听本机回环地址，并关闭局域网节点连接",
      "  --config <path>     指定 JSON 配置文件路径",
      "  --data-dir <dir>    本地状态目录（默认 ~/.harness-hub）",
      "  --memory-dir <dir>  统一记忆库目录（默认 <data-dir>/memory）",
      "  --username <name>   启用认证时的登录用户名（默认 admin）",
      "  --password <pass>   初始化登录密码（磁盘仅保存加盐 scrypt 哈希）",
      "  --node-token <tok>  可选的局域网节点共享 Bearer 令牌",
      "  -v, --version       显示版本号",
      "  -h, --help          显示帮助信息",
      "",
      "示例:",
      "  harness-hub --demo",
      "  harness-hub --lan --lang zh",
      "  harness-hub --mode node --name workstation",
      "  harness-hub discover --json",
      "  harness-hub init --with-examples",
    ].join("\n"),
    "hub.start.banner": "Harness Hub v{version} 已启动（{mode} 模式）",
    "hub.start.localUrl": "  本机地址    : {url}",
    "hub.start.lanUrl": "  局域网地址  : {url}",
    "hub.start.instance": "  实例名称    : {name} ({nodeId})",
    "hub.start.harnesses": "  可用 Harness: {list}",
    "hub.start.harnessesNone": "未检测到本地 CLI",
    "hub.start.mdns": "  mDNS 发现   : {state}",
    "hub.start.mdnsEnabled": "已启用 (_harness-hub._tcp.local)",
    "hub.start.mdnsDisabled": "已禁用",
    "hub.start.memoryDir": "  统一记忆库  : {dir}",
    "hub.start.lang": "  当前语言    : {lang}",
    "hub.start.demoEnabled": "  演示模式    : 已启用（内置中英双语示例会话）",
    "hub.start.nodeAccess": "  节点访问    : {state}",
    "hub.start.nodeAccessToken": "已启用可选 HARNESS_HUB_NODE_TOKEN 令牌校验",
    "hub.start.nodeAccessDirect": "已启用受信局域网免配置直连发现",
    "hub.start.authRequired": "  登录认证    : 已启用（加盐 scrypt，用户名={username}）",
    "hub.start.generatedPassword": "  初始密码    : {password}  （仅展示一次，磁盘仅存哈希 auth.json）",
    "hub.start.qrTitle": "使用 iPhone / iPad 扫码打开（{url}）:",
    "hub.init.success": "Harness Hub 初始化完成:",
    "hub.init.configFile": "  配置文件    : {path}",
    "hub.init.authFile": "  认证文件    : {path}（加盐 scrypt 哈希，权限 0600）",
    "hub.init.username": "  用户名      : {username}",
    "hub.init.password": "  初始密码    : {password}  （请妥善保存，仅展示一次）",
    "hub.init.lang": "  默认语言    : {lang}",
    "hub.init.memoryDir": "  统一记忆库  : {dir}",
    "hub.init.created": "  已创建文件  : {files}",
    "hub.discover.header": "Harness Hub 自动发现（{name} / {platform}）",
    "hub.discover.localHarnesses": "本机 Harness:",
    "hub.discover.apps": "桌面与网页应用:",
    "hub.discover.lanPeers": "局域网节点（{count}）:",
    "hub.discover.lanEmpty": "  暂未发现其他局域网节点。可在其他设备上运行: harness-hub --mode node",
    "hub.discover.col.id": "标识",
    "hub.discover.col.name": "名称",
    "hub.discover.col.status": "状态",
    "hub.discover.col.defaultMode": "默认模式",
    "hub.discover.col.version": "版本",
    "hub.discover.col.kind": "类型",
    "hub.discover.col.connector": "连接方式",
    "hub.discover.col.nodeId": "节点 ID",
    "hub.discover.col.endpoint": "地址",
    "hub.discover.col.harnesses": "可用 Harness",
    "hub.discover.status.running": "运行中",
    "hub.discover.status.available": "可用",
    "hub.discover.status.notFound": "未安装",
    "hub.discover.status.installed": "已安装",
    "hub.discover.status.web": "网页应用",
    "hub.discover.status.online": "在线",
    "hub.discover.status.offline": "离线",
    "hub.err.unknownCommand": "未知命令: {cmd}",
    "hub.err.helpHint": "运行 'harness-hub --help' 查看完整用法。",
    "hub.err.prefix": "harness-hub 错误:",
    "ask.help": [
      "hub-ask - 跨 Harness 会话协作 CLI（零外部依赖）",
      "",
      "用法:",
      "  hub-ask list [--harness <id>] [--limit <n>] [--search <q>] [--lang <en|zh>] [--json]",
      "  hub-ask read <harness> <sessionId> [--turns <n>] [--lang <en|zh>] [--json]",
      "  hub-ask send <toHarness> <prompt...> [--session <id>] [--from <h:id>] [--model <m>] [--cwd <dir>] [--mode <mode>] [--wait|--no-wait] [--timeout <ms>] [--depth <n>] [--chain <a,b>] [--lang <en|zh>] [--json]",
      "  hub-ask wait <relayId> [--timeout <ms>] [--lang <en|zh>] [--json]",
      "  hub-ask handoff <fromH:fromId> <toHarness> [--mode summary|recent] [--turns <n>] [--diff] [--note <text>] [--title <t>] [--cwd <dir>] [--model <m>] [--preview] [--lang <en|zh>] [--json]",
      "  hub-ask links [<harness> <sessionId>] [--limit <n>] [--lang <en|zh>] [--json]",
      "",
      "环境变量:",
      "  HARNESS_HUB_URL               Hub 服务地址（默认 http://127.0.0.1:18788）",
      "  HARNESS_HUB_LANG              CLI 输出语言（en 或 zh）",
      "  HARNESS_HUB_RELAY_TOKEN_FILE  本机回环 Relay Bearer 令牌文件路径",
      "  HARNESS_HUB_RELAY_DEPTH       默认跨端委派深度",
      "  HARNESS_HUB_RELAY_CHAIN       逗号分隔的委派链（防环路）",
    ].join("\n"),
    "ask.untitled": "（未命名会话）",
    "ask.relayStarted": "已启动跨端委派: relayId={relayId} session={harness}:{sessionId}",
    "ask.statusLine": "状态: {status}",
    "ask.statusUnknown": "未知",
    "ask.handoffStarted": "已启动跨端交接: {harness}:{sessionId} (runId={runId})",
    "ask.err.timeout": "请求 Harness Hub 超时",
    "ask.err.invalidJson": "返回了无效的 JSON 响应",
    "ask.err.invalidSpec": "无效的会话标识（应为 <harness>:<sessionId>）: {spec}",
    "ask.err.usageRead": "用法: hub-ask read <harness> <sessionId>",
    "ask.err.usageSend": "用法: hub-ask send <toHarness> <prompt...>",
    "ask.err.usageWait": "用法: hub-ask wait <relayId>",
    "ask.err.usageHandoff": "用法: hub-ask handoff <fromH:fromId> <toHarness>",
    "ask.err.unknownCmd": "未知子命令: {cmd}",
    "ask.err.prefix": "hub-ask 错误:",
  },
};

export function createCliTranslator(lang = "en") {
  const activeLang = normalizeLang(lang) || "en";
  const dict = MESSAGES[activeLang] || MESSAGES.en;
  const fallback = MESSAGES.en;

  function t(key, vars = {}) {
    const template = Object.prototype.hasOwnProperty.call(dict, key)
      ? dict[key]
      : Object.prototype.hasOwnProperty.call(fallback, key)
      ? fallback[key]
      : key;
    if (!vars || typeof vars !== "object") return template;
    return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
    );
  }

  t.lang = activeLang;
  return t;
}
