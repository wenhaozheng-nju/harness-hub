import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  execCliFile,
  expandUserPath,
  getPlatformExtraBinDirs,
  normalizeOllamaBaseUrl,
  normalizePathKey
} from "../lib/platform.mjs";
import { assertLoopbackUrl, sanitizeChildEnv, scrubSecrets } from "../lib/security.mjs";

const VERSION_CACHE = new Map();
const VERSION_CACHE_TTL_MS = 60_000;

export async function pathExists(targetPath) {
  if (!targetPath) return false;
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function findBinaryOnPath(binaryName, extraDirs = []) {
  if (!binaryName || typeof binaryName !== "string") return null;
  const isWin = process.platform === "win32";
  const home = os.homedir();
  const cleaned = expandUserPath(binaryName.trim(), { homeDir: home });
  if (!cleaned) return null;

  const extensions = isWin
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [""];

  const hasKnownExecExt =
    !isWin ||
    extensions.some((ext) => ext && cleaned.toLowerCase().endsWith(ext.toLowerCase())) ||
    /\.(?:mjs|cjs|js|ps1)$/i.test(cleaned);

  if (path.isAbsolute(cleaned)) {
    if (!hasKnownExecExt) {
      for (const ext of extensions) {
        const cand = cleaned + ext;
        try {
          const st = await fs.stat(cand);
          if (st.isFile()) return cand;
        } catch {
          // continue
        }
      }
    }
    try {
      const st = await fs.stat(cleaned);
      return st.isFile() ? cleaned : null;
    } catch {
      return null;
    }
  }

  const pathEnv = process.env.PATH || process.env.Path || "";
  const allExtraDirs = getPlatformExtraBinDirs(home, extraDirs);
  const searchDirs = [
    ...pathEnv
      .split(path.delimiter)
      .map((d) => d.trim().replace(/^"+|"+$/g, ""))
      .filter(Boolean),
    ...allExtraDirs.filter(Boolean)
  ];

  const seen = new Set();
  for (const dir of searchDirs) {
    const key = normalizePathKey(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    for (const ext of extensions) {
      const candidate = path.join(dir, !hasKnownExecExt ? cleaned + ext : cleaned);
      try {
        await fs.access(candidate, isWin ? fs.constants.F_OK : fs.constants.X_OK);
        const stat = await fs.stat(candidate);
        if (stat.isFile()) {
          return candidate;
        }
      } catch {
        // continue scanning PATH
      }
    }
  }
  return null;
}

async function readBinaryVersion(binPath, args = ["--version"]) {
  if (!binPath) return undefined;
  const key = `${binPath}::${args.join(" ")}`;
  const cached = VERSION_CACHE.get(key);
  if (cached && Date.now() - cached.ts < VERSION_CACHE_TTL_MS) {
    return cached.version;
  }
  try {
    const { stdout, stderr } = await execCliFile(binPath, args, {
      timeout: process.platform === "win32" ? 3500 : 1200,
      maxBuffer: 64 * 1024,
      env: sanitizeChildEnv(),
      windowsHide: true
    });
    const raw = String(stdout || stderr || "").trim();
    const firstLine = scrubSecrets(raw.split(/\r?\n/)[0] || "").slice(0, 80) || undefined;
    VERSION_CACHE.set(key, { ts: Date.now(), version: firstLine });
    return firstLine;
  } catch {
    VERSION_CACHE.set(key, { ts: Date.now(), version: undefined });
    return undefined;
  }
}

export function probeTcpPortDetailed(host = "127.0.0.1", port = 0, timeoutMs = 250) {
  if (!port || port < 1 || port > 65535) {
    return Promise.resolve({ online: false, latencyMs: null });
  }
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      const latencyMs = ok ? Math.max(0, Math.round(performance.now() - startedAt)) : null;
      resolve({ online: ok, latencyMs });
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export function probeTcpPort(host = "127.0.0.1", port = 0, timeoutMs = 250) {
  return probeTcpPortDetailed(host, port, timeoutMs).then((res) => res.online);
}

async function fetchJsonSafe(urlStr, { timeoutMs = 700, requireLoopback = true, headers = {} } = {}) {
  try {
    const parsed = requireLoopback ? assertLoopbackUrl(urlStr) : new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { data: null, latencyMs: null };
    const startedAt = performance.now();
    const res = await fetch(parsed.toString(), {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { data: null, latencyMs: null };
    const data = await res.json();
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    return { data, latencyMs };
  } catch {
    return { data: null, latencyMs: null };
  }
}

async function readCodexConfigModel(codexHome) {
  try {
    const cfgPath = path.join(codexHome, "config.toml");
    const content = await fs.readFile(cfgPath, "utf8");
    const match = content.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

async function probeCodex(config = {}) {
  const home = os.homedir();
  const codexHome = config.codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const extraDirs = [path.join(home, ".local", "bin")];
  const [binPath, hasHome] = await Promise.all([
    findBinaryOnPath(config.codexBin || process.env.HARNESS_HUB_CODEX_BIN || "codex", extraDirs),
    pathExists(codexHome)
  ]);

  let wsPort = 18792;
  let wsHost = "127.0.0.1";
  const wsUrlStr = config.codexAppServerUrl || process.env.CODEX_APP_SERVER_WS_URL || "ws://127.0.0.1:18792";
  let endpoint;
  try {
    const parsed = assertLoopbackUrl(wsUrlStr);
    wsHost = parsed.hostname;
    wsPort = Number(parsed.port) || 18792;
    endpoint = parsed.toString();
  } catch {
    endpoint = undefined;
  }

  const [tcpProbe, version, configuredModel] = await Promise.all([
    probeTcpPortDetailed(wsHost, wsPort, 250),
    binPath ? readBinaryVersion(binPath) : Promise.resolve(undefined),
    hasHome ? readCodexConfigModel(codexHome) : Promise.resolve(null)
  ]);
  const running = tcpProbe.online;
  const latencyMs = running ? tcpProbe.latencyMs : undefined;

  const models = [];
  if (configuredModel) models.push(configuredModel);
  for (const m of ["gpt-5-codex", "gpt-5", "o4-mini", "o3"]) {
    if (!models.includes(m)) models.push(m);
  }

  const noteI18n = running
    ? {
        en: "Local app-server detected",
        zh: "已检测到本地 app-server 服务"
      }
    : binPath
      ? {
          en: "Official Codex CLI ready (sandboxed workspace-write)",
          zh: "官方 Codex CLI 已就绪（安全沙箱 workspace-write 模式）"
        }
      : {
          en: "Install @openai/codex to enable",
          zh: "安装 @openai/codex 后即可启用"
        };

  return {
    id: "codex",
    name: "Codex CLI",
    category: running ? "daemon" : "cli",
    available: Boolean(binPath || running),
    running,
    version,
    ...(running && Number.isInteger(latencyMs) ? { latencyMs } : {}),
    command: binPath ? path.basename(binPath) : undefined,
    endpoint: running ? endpoint : undefined,
    source: "local",
    safeDefaultMode: "workspace-write",
    models,
    note: noteI18n.en,
    noteI18n
  };
}

async function probeClaude(config = {}) {
  const home = os.homedir();
  const claudeHome = config.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const extraDirs = [path.join(home, ".local", "bin"), path.join(home, ".claude", "local")];
  const [binPath, hasDir] = await Promise.all([
    findBinaryOnPath(config.claudeBin || process.env.HARNESS_HUB_CLAUDE_BIN || "claude", extraDirs),
    pathExists(claudeHome)
  ]);
  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  const noteI18n = binPath
    ? {
        en: "Official Claude Code CLI ready (standard permission mode)",
        zh: "官方 Claude Code CLI 已就绪（标准权限模式）"
      }
    : hasDir
      ? {
          en: "Local .claude directory found; install claude CLI on PATH",
          zh: "已发现本地 .claude 目录，请在 PATH 中安装 claude CLI"
        }
      : {
          en: "Install Claude Code CLI to enable",
          zh: "安装 Claude Code CLI 后即可启用"
        };

  return {
    id: "claude",
    name: "Claude Code",
    category: "cli",
    available: Boolean(binPath),
    running: false,
    version,
    command: binPath ? path.basename(binPath) : undefined,
    source: "local",
    safeDefaultMode: "default",
    models: ["sonnet", "opus", "haiku"],
    note: noteI18n.en,
    noteI18n
  };
}

async function probeCopilot(config = {}) {
  const home = os.homedir();
  const extraDirs = [path.join(home, ".local", "bin")];
  const binPath = await findBinaryOnPath(
    config.copilotBin || process.env.HARNESS_HUB_COPILOT_BIN || "copilot",
    extraDirs
  );
  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  const noteI18n = binPath
    ? {
        en: "Official GitHub Copilot CLI ready",
        zh: "官方 GitHub Copilot CLI 已就绪"
      }
    : {
        en: "Install official GitHub Copilot CLI to enable",
        zh: "安装官方 GitHub Copilot CLI 后即可启用"
      };

  return {
    id: "copilot",
    name: "GitHub Copilot CLI",
    category: "cli",
    available: Boolean(binPath),
    running: false,
    version,
    command: binPath ? path.basename(binPath) : undefined,
    source: "local",
    safeDefaultMode: "sandbox",
    models: ["claude-sonnet-4.5", "gpt-5", "gemini-2.5-pro", "gpt-4.1"],
    note: noteI18n.en,
    noteI18n
  };
}

async function probeGemini(config = {}) {
  const home = os.homedir();
  const extraDirs = [path.join(home, ".local", "bin")];
  const binPath = await findBinaryOnPath(
    config.geminiBin || process.env.HARNESS_HUB_GEMINI_BIN || "gemini",
    extraDirs
  );
  const hasApiKey = Boolean(config.geminiApiKey || process.env.GEMINI_API_KEY);
  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  const noteI18n = hasApiKey && binPath
    ? {
        en: "Official Gemini CLI + API key configured",
        zh: "官方 Gemini CLI 与 API 密钥均已配置"
      }
    : hasApiKey
      ? {
          en: "Official Gemini API ready via GEMINI_API_KEY",
          zh: "已通过 GEMINI_API_KEY 接入官方 Gemini API"
        }
      : binPath
        ? {
            en: "Official Gemini CLI ready (sandbox mode)",
            zh: "官方 Gemini CLI 已就绪（沙箱模式）"
          }
        : {
            en: "Install gemini CLI or set GEMINI_API_KEY",
            zh: "安装 gemini CLI 或设置 GEMINI_API_KEY 后即可启用"
          };

  return {
    id: "gemini",
    name: "Gemini CLI & API",
    category: hasApiKey && !binPath ? "api" : "cli",
    available: Boolean(binPath || hasApiKey),
    running: hasApiKey,
    version,
    command: binPath ? path.basename(binPath) : undefined,
    endpoint: hasApiKey ? "https://generativelanguage.googleapis.com" : undefined,
    source: "local",
    safeDefaultMode: "sandbox",
    models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"],
    note: noteI18n.en,
    noteI18n
  };
}

async function probeOpenClaw(config = {}) {
  const home = os.homedir();
  const openclawHome = config.openclawHome || process.env.OPENCLAW_HOME || path.join(home, ".openclaw");
  const gatewayPort = Number.parseInt(
    String(config.openclawGatewayPort || process.env.OPENCLAW_GATEWAY_PORT || "18789"),
    10
  ) || 18789;
  const extraDirs = [path.join(home, ".local", "bin")];

  const [binPath, hasHome, tcpProbe] = await Promise.all([
    findBinaryOnPath(config.openclawBin || process.env.HARNESS_HUB_OPENCLAW_BIN || "openclaw", extraDirs),
    pathExists(openclawHome),
    probeTcpPortDetailed("127.0.0.1", gatewayPort, 250)
  ]);
  const running = tcpProbe.online;
  const latencyMs = running ? tcpProbe.latencyMs : undefined;
  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  const noteI18n = running
    ? {
        en: "Local OpenClaw gateway detected",
        zh: "已检测到本地 OpenClaw 网关"
      }
    : binPath || hasHome
      ? {
          en: "Official OpenClaw CLI ready",
          zh: "官方 OpenClaw CLI 已就绪"
        }
      : {
          en: "Install openclaw CLI to enable",
          zh: "安装 openclaw CLI 后即可启用"
        };

  return {
    id: "openclaw",
    name: "OpenClaw",
    category: running ? "daemon" : "cli",
    available: Boolean(binPath || running),
    running,
    version,
    ...(running && Number.isInteger(latencyMs) ? { latencyMs } : {}),
    command: binPath ? path.basename(binPath) : undefined,
    endpoint: running ? `http://127.0.0.1:${gatewayPort}` : undefined,
    source: "local",
    safeDefaultMode: "standard",
    models: ["default"],
    note: noteI18n.en,
    noteI18n
  };
}

async function probeOllama(config = {}) {
  const home = os.homedir();
  const configuredUrl = String(config.ollamaUrl || process.env.OLLAMA_HOST || "").trim();
  let ollamaUrl = "http://127.0.0.1:11434";
  let isLoopbackTarget = true;
  if (configuredUrl) {
    try {
      ollamaUrl = normalizeOllamaBaseUrl(configuredUrl);
      const parsed = new URL(ollamaUrl);
      const h = parsed.hostname.toLowerCase();
      isLoopbackTarget = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    } catch {
      ollamaUrl = (/^https?:\/\//i.test(configuredUrl) ? configuredUrl : `http://${configuredUrl}`).replace(/\/+$/, "");
      isLoopbackTarget = false;
    }
  }
  const openaiBaseUrl = (config.openaiBaseUrl || process.env.OPENAI_BASE_URL || "").replace(/\/+$/, "");

  const [binPath, tagsRes] = await Promise.all([
    findBinaryOnPath(config.ollamaBin || "ollama", [path.join(home, ".local", "bin")]),
    fetchJsonSafe(`${ollamaUrl}/api/tags`, {
      timeoutMs: 650,
      requireLoopback: isLoopbackTarget
    })
  ]);

  const tagsPayload = tagsRes.data;
  let models = Array.isArray(tagsPayload?.models)
    ? tagsPayload.models.map((m) => String(m?.name || m?.model || "")).filter(Boolean)
    : [];
  let running = Boolean(tagsPayload && Array.isArray(tagsPayload.models));
  let latencyMs = running ? tagsRes.latencyMs : undefined;
  let endpoint = running ? ollamaUrl : undefined;

  // Optional user-configured OpenAI-compatible local/LAN endpoint
  if (!running && openaiBaseUrl) {
    const headers = {};
    const apiKey = config.openaiApiKey || process.env.OPENAI_API_KEY;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const listRes = await fetchJsonSafe(`${openaiBaseUrl}/models`, {
      timeoutMs: 650,
      requireLoopback: false,
      headers
    });
    const list = listRes.data;
    if (Array.isArray(list?.data)) {
      models = list.data.map((m) => String(m?.id || "")).filter(Boolean).slice(0, 40);
      running = true;
      latencyMs = listRes.latencyMs;
      endpoint = openaiBaseUrl;
    }
  }

  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  const noteI18n = running
    ? {
        en: `${models.length} local model(s) ready`,
        zh: `已有 ${models.length} 个本地模型就绪`
      }
    : binPath
      ? {
          en: "Ollama installed; start ollama serve to expose local models",
          zh: "已安装 Ollama，启动 ollama serve 即可提供本地模型"
        }
      : {
          en: "Install Ollama or set OPENAI_BASE_URL for local models",
          zh: "安装 Ollama 或设置 OPENAI_BASE_URL 以接入本地模型"
        };

  return {
    id: "ollama",
    name: openaiBaseUrl && endpoint === openaiBaseUrl ? "OpenAI-Compatible API" : "Ollama Local Models",
    category: running ? "api" : "daemon",
    available: Boolean(running || binPath),
    running,
    version,
    ...(running && Number.isInteger(latencyMs) ? { latencyMs } : {}),
    command: binPath ? path.basename(binPath) : undefined,
    endpoint,
    source: "local",
    safeDefaultMode: "chat",
    models,
    note: noteI18n.en,
    noteI18n
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function probeOptionalAntigravityDaemon() {
  const daemonDir = path.join(os.homedir(), ".gemini", "antigravity", "daemon");
  try {
    const files = await fs.readdir(daemonDir);
    const hubFiles = files.filter((f) => /^hub_.*\.json$/i.test(f));
    for (const file of hubFiles) {
      const fullPath = path.join(daemonDir, file);
      const raw = await fs.readFile(fullPath, "utf8");
      const parsed = JSON.parse(raw);
      // Read ONLY non-sensitive PID and loopback port; never read or export tokens.
      const pid = Number.parseInt(String(parsed?.pid || 0), 10);
      const port = Number.parseInt(String(parsed?.httpPort || parsed?.port || 0), 10);
      if (isPidAlive(pid) && port > 0 && port <= 65535) {
        const tcpProbe = await probeTcpPortDetailed("127.0.0.1", port, 250);
        if (tcpProbe.online) {
          const noteI18n = {
            en: "Local daemon detected (read-only status)",
            zh: "已检测到本地守护进程（只读状态）"
          };
          return {
            id: "antigravity",
            name: "Antigravity Local Daemon",
            category: "daemon",
            available: true,
            running: true,
            ...(Number.isInteger(tcpProbe.latencyMs) ? { latencyMs: tcpProbe.latencyMs } : {}),
            endpoint: `http://127.0.0.1:${port}`,
            source: "local",
            safeDefaultMode: "review",
            models: [],
            note: noteI18n.en,
            noteI18n
          };
        }
      }
    }
  } catch {
    // Not installed or unreadable; silently omit
  }
  return null;
}

export async function discoverLocalHarnesses(config = {}) {
  const [codex, claude, copilot, gemini, openclaw, ollama, antigravity] = await Promise.all([
    probeCodex(config),
    probeClaude(config),
    probeCopilot(config),
    probeGemini(config),
    probeOpenClaw(config),
    probeOllama(config),
    probeOptionalAntigravityDaemon()
  ]);

  const list = [];
  if (config.demo) {
    const demoNoteI18n = {
      en: "Interactive bilingual demo with live streaming and sample sessions",
      zh: "内置中英双语交互演示，支持实时流式输出与示例会话"
    };
    list.push({
      id: "demo",
      name: "Demo Playground",
      category: "demo",
      available: true,
      running: true,
      version: "built-in",
      source: "local",
      safeDefaultMode: "demo",
      models: ["demo-balanced", "demo-fast", "demo-reasoning"],
      note: demoNoteI18n.en,
      noteI18n: demoNoteI18n
    });
  }

  list.push(codex, claude, copilot, gemini, openclaw, ollama);
  if (antigravity) {
    list.push(antigravity);
  }
  return list;
}

export const detectLocalHarnesses = discoverLocalHarnesses;

