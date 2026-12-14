import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { writeFileAtomic } from "../lib/platform.mjs";
import { sanitizeChildEnv } from "../lib/security.mjs";
import { findBinaryOnPath, pathExists, probeTcpPort } from "./local.mjs";

const execFileAsync = promisify(execFile);

const ALLOWED_KINDS = new Set(["desktop", "web", "hybrid"]);
const ALLOWED_CONNECTOR_TYPES = new Set(["launcher", "official-api", "mcp", "webhook"]);
const BLOCKED_URL_SCHEMES = /^(?:javascript|vbscript|data|file):/i;

export const BUILTIN_APP_DEFINITIONS = Object.freeze([
  {
    id: "muse",
    name: "Muse",
    kind: "web",
    webUrl: "https://muse.ai",
    connectorType: "launcher",
    description: {
      en: "Muse AI visual research and artifact workspace via safe web launcher and context handoff.",
      zh: "通过安全网页启动与上下文交接打开 Muse AI 可视化研究与产物工作区。"
    },
    icon: "sparkles",
    capabilities: ["web-launch", "context-handoff", "artifact-workspace"],
    detect: {
      macApps: ["Muse.app"],
      processNames: ["muse"]
    }
  },
  {
    id: "gemini",
    name: "Gemini",
    kind: "hybrid",
    webUrl: "https://gemini.google.com/app",
    connectorType: "official-api",
    description: {
      en: "Google Gemini desktop presence detection, web launcher, and official Gemini CLI/API integration.",
      zh: "Google Gemini 桌面端检测、网页快捷启动与官方 Gemini CLI/API 接入。"
    },
    icon: "gemini",
    capabilities: ["desktop-detect", "web-launch", "context-handoff", "official-api"],
    detect: {
      macApps: ["Gemini.app"],
      processNames: ["gemini"]
    }
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    kind: "hybrid",
    webUrl: "https://claude.ai",
    deepLink: "claude://",
    connectorType: "launcher",
    description: {
      en: "Anthropic Claude Desktop & Web companion with safe deep-link launch and MCP compatibility.",
      zh: "Anthropic Claude 桌面端与网页端联动启动器，支持安全深链与上下文交接。"
    },
    icon: "claude",
    capabilities: ["desktop-detect", "web-launch", "deep-link", "context-handoff", "mcp"],
    detect: {
      macApps: ["Claude.app"],
      winLocalAppDataPaths: [
        "Programs/Claude/Claude.exe",
        "AnthropicClaude/claude.exe",
        "Microsoft/WindowsApps/Claude.exe"
      ],
      winProgramFilesPaths: ["Claude/Claude.exe"],
      linuxDesktopIds: ["claude-desktop.desktop", "claude.desktop"],
      linuxBins: ["claude-desktop"],
      processNames: ["claude"],
      winRequireInstallForProcess: true
    }
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    kind: "hybrid",
    webUrl: "https://chatgpt.com",
    deepLink: "chatgpt://",
    connectorType: "launcher",
    description: {
      en: "OpenAI ChatGPT Desktop & Web launcher with structured cross-harness prompt handoff.",
      zh: "OpenAI ChatGPT 桌面端与网页端启动器，支持跨 Harness 结构化上下文交接。"
    },
    icon: "openai",
    capabilities: ["desktop-detect", "web-launch", "deep-link", "context-handoff"],
    detect: {
      macApps: ["ChatGPT.app"],
      winLocalAppDataPaths: [
        "Microsoft/WindowsApps/ChatGPT.exe",
        "Programs/chatgpt/ChatGPT.exe"
      ],
      linuxDesktopIds: ["chatgpt.desktop"],
      processNames: ["chatgpt"]
    }
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "desktop",
    webUrl: "https://cursor.com",
    deepLink: "cursor://",
    connectorType: "launcher",
    description: {
      en: "Cursor AI IDE detection and safe deep-link launcher with workspace context handoff.",
      zh: "Cursor AI IDE 自动检测、安全深链启动与工作区上下文交接。"
    },
    icon: "cursor",
    capabilities: ["desktop-detect", "deep-link", "context-handoff", "mcp"],
    detect: {
      macApps: ["Cursor.app"],
      winLocalAppDataPaths: ["Programs/cursor/Cursor.exe"],
      winProgramFilesPaths: ["Cursor/Cursor.exe"],
      linuxDesktopIds: ["cursor.desktop"],
      linuxBins: ["cursor"],
      processNames: ["cursor"]
    }
  },
  {
    id: "ollama-app",
    name: "Ollama",
    kind: "hybrid",
    webUrl: "http://127.0.0.1:11434",
    deepLink: "ollama://",
    connectorType: "official-api",
    description: {
      en: "Local Ollama desktop app and loopback model runtime for private offline inference.",
      zh: "本地 Ollama 桌面应用与回环模型服务，用于隐私友好的离线推理。"
    },
    icon: "ollama",
    capabilities: ["desktop-detect", "local-api", "context-handoff"],
    detect: {
      macApps: ["Ollama.app"],
      winLocalAppDataPaths: ["Programs/Ollama/ollama app.exe"],
      winProgramFilesPaths: ["Ollama/ollama app.exe"],
      linuxDesktopIds: ["ollama.desktop"],
      linuxBins: ["ollama"],
      processNames: ["ollama app", "ollama"],
      loopbackPort: 11434
    }
  }
]);

function normalizeSlug(input, fallback = "custom-app") {
  const slug = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || fallback;
}

export function validateWebUrl(urlStr) {
  if (!urlStr) return undefined;
  const trimmed = String(urlStr).trim();
  if (!trimmed) return undefined;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid webUrl: must be a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid webUrl protocol: only http and https are allowed");
  }
  return parsed.toString();
}

export function validateDeepLink(linkStr) {
  if (!linkStr) return undefined;
  const trimmed = String(linkStr).trim();
  if (!trimmed) return undefined;
  if (BLOCKED_URL_SCHEMES.test(trimmed)) {
    throw new Error("Unsafe deepLink scheme is not allowed");
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new Error("Invalid deepLink: must include a URI scheme (e.g. cursor://)");
  }
  return trimmed;
}

async function listRunningProcessNames() {
  const names = new Set();
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
        timeout: 2500,
        maxBuffer: 1024 * 1024,
        env: sanitizeChildEnv(),
        windowsHide: true
      });
      for (const line of String(stdout || "").split(/\r?\n/)) {
        const match = line.match(/^"([^"]+)"/);
        if (match) {
          names.add(match[1].replace(/\.exe$/i, "").toLowerCase());
        }
      }
    } else {
      const { stdout } = await execFileAsync("ps", ["-ax", "-o", "comm="], {
        timeout: 650,
        maxBuffer: 256 * 1024,
        env: sanitizeChildEnv()
      });
      for (const line of String(stdout || "").split(/\r?\n/)) {
        const base = path.basename(line.trim()).toLowerCase();
        if (base) names.add(base);
      }
    }
  } catch {
    // Graceful fallback when process listing is restricted
  }
  return names;
}

async function winExecutableExists(targetPath) {
  if (!targetPath) return false;
  try {
    const lst = await fs.lstat(targetPath);
    if (lst.isFile() || lst.isSymbolicLink()) return true;
  } catch {
    // Fall back to access check for MSIX execution aliases
  }
  return pathExists(targetPath);
}

async function checkAppInstalled(detect = {}) {
  const home = os.homedir();
  const checks = [];

  if (process.platform === "darwin" && Array.isArray(detect.macApps)) {
    for (const bundle of detect.macApps) {
      checks.push(pathExists(path.join("/Applications", bundle)));
      checks.push(pathExists(path.join(home, "Applications", bundle)));
    }
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const programFilesRoots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"]
    ].filter(Boolean);

    for (const rel of detect.winLocalAppDataPaths || []) {
      if (localAppData) {
        checks.push(winExecutableExists(path.join(localAppData, rel)));
      }
    }
    for (const rel of detect.winProgramFilesPaths || []) {
      for (const root of programFilesRoots) {
        checks.push(winExecutableExists(path.join(root, rel)));
      }
    }
    for (const rel of detect.winPaths || []) {
      const isUserLocalRel = /^(?:Programs|AnthropicClaude|Microsoft[\\/]WindowsApps)[\\/]/i.test(rel);
      if (isUserLocalRel) {
        if (localAppData) checks.push(winExecutableExists(path.join(localAppData, rel)));
      } else {
        for (const root of [localAppData, ...programFilesRoots].filter(Boolean)) {
          checks.push(winExecutableExists(path.join(root, rel)));
        }
      }
    }
  } else if (process.platform === "linux") {
    const desktopDirs = [
      "/usr/share/applications",
      "/usr/local/share/applications",
      path.join(home, ".local", "share", "applications")
    ];
    for (const desktopId of detect.linuxDesktopIds || []) {
      for (const dir of desktopDirs) {
        checks.push(pathExists(path.join(dir, desktopId)));
      }
    }
    for (const bin of detect.linuxBins || []) {
      checks.push(findBinaryOnPath(bin).then(Boolean));
    }
  }

  if (checks.length === 0) return false;
  const results = await Promise.all(checks);
  return results.some(Boolean);
}

function checkProcessRunning(detect = {}, runningProcesses = new Set()) {
  if (!Array.isArray(detect.processNames) || runningProcesses.size === 0) {
    return false;
  }
  for (const target of detect.processNames) {
    const needle = String(target || "").toLowerCase();
    if (!needle) continue;
    for (const proc of runningProcesses) {
      if (proc === needle || proc === `${needle} helper` || proc.startsWith(`${needle}.`) || proc.startsWith(`${needle}-`)) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeCustomApp(raw = {}, existing = null) {
  const name = String(raw.name || existing?.name || "").trim().slice(0, 80);
  if (!name) {
    throw new Error("App name is required");
  }
  const id = normalizeSlug(raw.id || existing?.id || name, `app-${Date.now().toString(36)}`);
  const kind = ALLOWED_KINDS.has(raw.kind) ? raw.kind : existing?.kind || "web";
  const connectorType = ALLOWED_CONNECTOR_TYPES.has(raw.connectorType)
    ? raw.connectorType
    : existing?.connectorType || "launcher";

  const webUrl = raw.webUrl !== undefined
    ? validateWebUrl(raw.webUrl)
    : existing?.webUrl;
  const deepLink = raw.deepLink !== undefined
    ? validateDeepLink(raw.deepLink)
    : existing?.deepLink;

  if (!webUrl && !deepLink) {
    throw new Error("Custom app requires at least a valid webUrl or deepLink");
  }

  const descObj = typeof raw.description === "string"
    ? { en: raw.description.trim(), zh: raw.description.trim() }
    : {
        en: String(raw.description?.en || existing?.description?.en || `Custom connector for ${name}`).trim().slice(0, 240),
        zh: String(raw.description?.zh || existing?.description?.zh || `${name} 自定义应用连接器`).trim().slice(0, 240)
      };

  const capabilities = Array.isArray(raw.capabilities)
    ? raw.capabilities.map((c) => String(c).trim()).filter(Boolean).slice(0, 12)
    : existing?.capabilities || [
        ...(webUrl ? ["web-launch"] : []),
        ...(deepLink ? ["deep-link"] : []),
        "context-handoff"
      ];

  return {
    id,
    name,
    kind,
    installed: Boolean(raw.installed ?? existing?.installed ?? false),
    running: Boolean(raw.running ?? existing?.running ?? false),
    ...(webUrl ? { webUrl } : {}),
    ...(deepLink ? { deepLink } : {}),
    connectorType,
    description: descObj,
    icon: String(raw.icon || existing?.icon || "globe").trim().slice(0, 40),
    capabilities,
    custom: true
  };
}

function customAppsFilePath(stateDir) {
  return path.join(stateDir, "custom-apps.json");
}

async function atomicWriteJson(filePath, data, mode = 0o600) {
  await writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n", {
    mode,
    dirMode: 0o700
  });
}

export async function loadCustomApps(stateDir) {
  if (!stateDir) return [];
  try {
    const raw = await fs.readFile(customAppsFilePath(stateDir), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const item of parsed) {
      try {
        out.push(normalizeCustomApp(item));
      } catch {
        // skip invalid persisted entries
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function saveCustomAppToDisk(stateDir, appInput) {
  const list = await loadCustomApps(stateDir);
  const candidateId = appInput?.id ? normalizeSlug(appInput.id) : null;
  const idx = candidateId ? list.findIndex((a) => a.id === candidateId) : -1;
  const existing = idx >= 0 ? list[idx] : null;
  const normalized = normalizeCustomApp(appInput, existing);
  if (idx >= 0) {
    list[idx] = normalized;
  } else {
    const dupIdx = list.findIndex((a) => a.id === normalized.id);
    if (dupIdx >= 0) list[dupIdx] = normalized;
    else list.push(normalized);
  }
  await atomicWriteJson(customAppsFilePath(stateDir), list, 0o600);
  return { saved: normalized, all: list };
}

export async function deleteCustomAppFromDisk(stateDir, id) {
  const targetId = normalizeSlug(id, "");
  if (!targetId) return { ok: false, all: await loadCustomApps(stateDir) };
  const list = await loadCustomApps(stateDir);
  const next = list.filter((a) => a.id !== targetId);
  if (next.length === list.length) {
    return { ok: false, all: list };
  }
  await atomicWriteJson(customAppsFilePath(stateDir), next, 0o600);
  return { ok: true, all: next };
}

export async function discoverApps(config = {}, customApps = []) {
  const runningProcesses = await listRunningProcessNames();

  const builtins = await Promise.all(
    BUILTIN_APP_DEFINITIONS.map(async (def) => {
      const [desktopInstalled, portAlive] = await Promise.all([
        checkAppInstalled(def.detect),
        def.detect?.loopbackPort
          ? probeTcpPort("127.0.0.1", def.detect.loopbackPort, 250)
          : Promise.resolve(false)
      ]);
      const allowProcMatch =
        !(process.platform === "win32" && def.detect?.winRequireInstallForProcess && !desktopInstalled);
      const procRunning = allowProcMatch
        ? checkProcessRunning(def.detect, runningProcesses)
        : false;
      const running = Boolean(procRunning || portAlive);

      return {
        id: def.id,
        name: def.name,
        kind: def.kind,
        installed: Boolean(desktopInstalled || running),
        desktopInstalled: Boolean(desktopInstalled),
        running,
        ...(def.webUrl ? { webUrl: def.webUrl } : {}),
        ...(def.deepLink ? { deepLink: def.deepLink } : {}),
        connectorType: def.connectorType,
        description: { ...def.description },
        icon: def.icon,
        capabilities: [...def.capabilities],
        custom: false
      };
    })
  );

  // Merge custom apps (custom definitions override same-id builtin if desired, or append cleanly)
  const byId = new Map(builtins.map((a) => [a.id, a]));
  for (const custom of customApps || []) {
    if (!custom || !custom.id) continue;
    byId.set(custom.id, { ...custom, custom: true });
  }
  return Array.from(byId.values());
}

export function buildContextHandoff(app, context = {}) {
  if (!app) {
    throw new Error("App connector not found");
  }
  const lines = [];
  lines.push(`# Context Handoff -> ${app.name}`);
  if (context.title) lines.push(`- Session: ${String(context.title).trim()}`);
  if (context.harness) lines.push(`- Source Harness: ${String(context.harness).trim()}`);
  if (context.cwd) lines.push(`- Workspace: ${String(context.cwd).trim()}`);
  if (context.summary) {
    lines.push("", "## Summary", String(context.summary).trim());
  }
  if (context.prompt) {
    lines.push("", "## Next Task", String(context.prompt).trim());
  }

  const hasDesktopApp =
    app.desktopInstalled !== undefined ? Boolean(app.desktopInstalled) : Boolean(app.installed);
  const openUrl = (hasDesktopApp && app.deepLink) ? app.deepLink : (app.webUrl || app.deepLink || "");
  return {
    appId: app.id,
    appName: app.name,
    webUrl: app.webUrl || null,
    deepLink: app.deepLink || null,
    openUrl,
    clipboardText: lines.join("\n"),
    instructions: {
      en: `Copy the handoff context and open ${app.name} safely in your browser or desktop app.`,
      zh: `复制上方交接上下文，然后在浏览器或桌面端安全打开 ${app.name}。`,
    }
  };
}

