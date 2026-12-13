import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertLoopbackUrl, sanitizeChildEnv, scrubSecrets } from "../lib/security.mjs";

const execFileAsync = promisify(execFile);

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
  if (path.isAbsolute(binaryName)) {
    return (await pathExists(binaryName)) ? binaryName : null;
  }

  const isWin = process.platform === "win32";
  const pathEnv = process.env.PATH || "";
  const searchDirs = [
    ...pathEnv.split(path.delimiter).filter(Boolean),
    ...extraDirs.filter(Boolean)
  ];

  const extensions = isWin
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [""];

  const seen = new Set();
  for (const dir of searchDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of extensions) {
      const candidate = path.join(dir, isWin && !binaryName.includes(".") ? binaryName + ext : binaryName);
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
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      timeout: 1200,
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

export function probeTcpPort(host = "127.0.0.1", port = 0, timeoutMs = 250) {
  if (!port || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function fetchJsonSafe(urlStr, { timeoutMs = 700, requireLoopback = true, headers = {} } = {}) {
  try {
    const parsed = requireLoopback ? assertLoopbackUrl(urlStr) : new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const res = await fetch(parsed.toString(), {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function readCodexConfigModel(codexHome) {
  try {
    const cfgPath = path.join(codexHome, "config.toml");
    const content = await fs.readFile(cfgPath, "utf8");
    const match = content.match(/^\s*model\s*=\s*["']([^"'\n]+)["']/m);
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

  const [running, version, configuredModel] = await Promise.all([
    probeTcpPort(wsHost, wsPort, 250),
    binPath ? readBinaryVersion(binPath) : Promise.resolve(undefined),
    hasHome ? readCodexConfigModel(codexHome) : Promise.resolve(null)
  ]);

  const models = [];
  if (configuredModel) models.push(configuredModel);
  for (const m of ["gpt-5-codex", "gpt-5", "o4-mini", "o3"]) {
    if (!models.includes(m)) models.push(m);
  }

  return {
    id: "codex",
    name: "Codex CLI",
    category: running ? "daemon" : "cli",
    available: Boolean(binPath || running),
    running,
    version,
    command: binPath ? path.basename(binPath) : undefined,
    endpoint: running ? endpoint : undefined,
    source: "local",
    safeDefaultMode: "workspace-write",
    models,
    note: running
      ? "Local app-server detected"
      : binPath
        ? "Official Codex CLI ready (sandboxed workspace-write)"
        : "Install @openai/codex to enable"
  };
}

async function probeClaude(config = {}) {
  const home = os.homedir();
  const extraDirs = [path.join(home, ".local", "bin"), path.join(home, ".claude", "local")];
  const [binPath, hasDir] = await Promise.all([
    findBinaryOnPath(config.claudeBin || process.env.HARNESS_HUB_CLAUDE_BIN || "claude", extraDirs),
    pathExists(path.join(home, ".claude"))
  ]);
  const version = binPath ? await readBinaryVersion(binPath) : undefined;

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
    note: binPath
      ? "Official Claude Code CLI ready (standard permission mode)"
      : hasDir
        ? "Local .claude directory found; install claude CLI on PATH"
        : "Install Claude Code CLI to enable"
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
    note: binPath
      ? "Official GitHub Copilot CLI ready"
      : "Install official GitHub Copilot CLI to enable"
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
    note: hasApiKey && binPath
      ? "Official Gemini CLI + API key configured"
      : hasApiKey
        ? "Official Gemini API ready via GEMINI_API_KEY"
        : binPath
          ? "Official Gemini CLI ready (sandbox mode)"
          : "Install gemini CLI or set GEMINI_API_KEY"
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

  const [binPath, hasHome, running] = await Promise.all([
    findBinaryOnPath(config.openclawBin || process.env.HARNESS_HUB_OPENCLAW_BIN || "openclaw", extraDirs),
    pathExists(openclawHome),
    probeTcpPort("127.0.0.1", gatewayPort, 250)
  ]);
  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  return {
    id: "openclaw",
    name: "OpenClaw",
    category: running ? "daemon" : "cli",
    available: Boolean(binPath || running),
    running,
    version,
    command: binPath ? path.basename(binPath) : undefined,
    endpoint: running ? `http://127.0.0.1:${gatewayPort}` : undefined,
    source: "local",
    safeDefaultMode: "standard",
    models: ["default"],
    note: running
      ? "Local OpenClaw gateway detected"
      : binPath || hasHome
        ? "Official OpenClaw CLI ready"
        : "Install openclaw CLI to enable"
  };
}

async function probeOllama(config = {}) {
  const home = os.homedir();
  const configuredUrl = config.ollamaUrl || process.env.OLLAMA_HOST || "";
  const ollamaUrl = configuredUrl
    ? (/^https?:\/\//i.test(configuredUrl) ? configuredUrl : `http://${configuredUrl}`).replace(/\/+$/, "")
    : "http://127.0.0.1:11434";
  const openaiBaseUrl = (config.openaiBaseUrl || process.env.OPENAI_BASE_URL || "").replace(/\/+$/, "");

  const [binPath, tagsPayload] = await Promise.all([
    findBinaryOnPath(config.ollamaBin || "ollama", [path.join(home, ".local", "bin")]),
    fetchJsonSafe(`${ollamaUrl}/api/tags`, {
      timeoutMs: 650,
      requireLoopback: !configuredUrl
    })
  ]);

  let models = Array.isArray(tagsPayload?.models)
    ? tagsPayload.models.map((m) => String(m?.name || m?.model || "")).filter(Boolean)
    : [];
  let running = Boolean(tagsPayload && Array.isArray(tagsPayload.models));
  let endpoint = running ? ollamaUrl : undefined;

  // Optional user-configured OpenAI-compatible local/LAN endpoint
  if (!running && openaiBaseUrl) {
    const headers = {};
    const apiKey = config.openaiApiKey || process.env.OPENAI_API_KEY;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const list = await fetchJsonSafe(`${openaiBaseUrl}/models`, {
      timeoutMs: 650,
      requireLoopback: false,
      headers
    });
    if (Array.isArray(list?.data)) {
      models = list.data.map((m) => String(m?.id || "")).filter(Boolean).slice(0, 40);
      running = true;
      endpoint = openaiBaseUrl;
    }
  }

  const version = binPath ? await readBinaryVersion(binPath) : undefined;

  return {
    id: "ollama",
    name: openaiBaseUrl && endpoint === openaiBaseUrl ? "OpenAI-Compatible API" : "Ollama Local Models",
    category: running ? "api" : "daemon",
    available: Boolean(running || binPath),
    running,
    version,
    command: binPath ? path.basename(binPath) : undefined,
    endpoint,
    source: "local",
    safeDefaultMode: "chat",
    models,
    note: running
      ? `${models.length} local model(s) ready`
      : binPath
        ? "Ollama installed; start ollama serve to expose local models"
        : "Install Ollama or set OPENAI_BASE_URL for local models"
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
        const reachable = await probeTcpPort("127.0.0.1", port, 250);
        if (reachable) {
          return {
            id: "antigravity",
            name: "Antigravity Local Daemon",
            category: "daemon",
            available: true,
            running: true,
            endpoint: `http://127.0.0.1:${port}`,
            source: "local",
            safeDefaultMode: "review",
            models: [],
            note: "Local daemon detected (read-only status)"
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
      note: "Interactive bilingual demo with live streaming and sample sessions"
    });
  }

  list.push(codex, claude, copilot, gemini, openclaw, ollama);
  if (antigravity) {
    list.push(antigravity);
  }
  return list;
}

export const detectLocalHarnesses = discoverLocalHarnesses;

