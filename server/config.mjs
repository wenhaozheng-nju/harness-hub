import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeLang, resolveLang } from "./lib/cli-i18n.mjs";
import {
  expandUserPath,
  listRankedLanIpv4Addresses,
  normalizeOllamaBaseUrl,
  normalizePathKey,
  splitPathList,
  writeFileAtomicSync,
} from "./lib/platform.mjs";
import { isLoopbackAddress } from "./lib/security.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_PORT = 18788;
export const DEFAULT_HOST = "127.0.0.1";

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "1.0.0";
  } catch {
    return "1.0.0";
  }
}

export const APP_VERSION = readPackageVersion();

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function readJsonConfigFile(filePath) {
  if (!filePath) return {};
  try {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) return {};
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveConfigFile(filePath, data) {
  const resolved = path.resolve(expandUserPath(filePath));
  return writeFileAtomicSync(resolved, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
    restrictAcl: true,
  });
}

export function listLanIpv4Addresses() {
  return listRankedLanIpv4Addresses();
}

export function getLanUrls(port = DEFAULT_PORT, protocol = "http") {
  const p = Number(port) || DEFAULT_PORT;
  return listLanIpv4Addresses().map((ip) => protocol + "://" + ip + ":" + p);
}

function uniqueResolvedPaths(list) {
  const out = [];
  const seen = new Set();
  const home = os.homedir();
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const expanded = expandUserPath(raw, { homeDir: home });
    if (!expanded) continue;
    const resolved = path.resolve(expanded);
    const key = normalizePathKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

export function loadConfig(overrides = {}) {
  const env = process.env;
  const home = os.homedir();
  const defaultDataDir = path.join(home, ".harness-hub");
  const explicitConfigPath =
    overrides.configFile ||
    overrides.config ||
    env.HARNESS_HUB_CONFIG ||
    env.HARNESS_HUB_CONFIG_PATH ||
    "";
  const prelimDataDir = path.resolve(
    expandUserPath(
      String(overrides.dataDir || env.HARNESS_HUB_DATA_DIR || defaultDataDir),
      { homeDir: home, env }
    )
  );
  const configFile = explicitConfigPath
    ? path.resolve(expandUserPath(String(explicitConfigPath), { homeDir: home, env }))
    : path.join(prelimDataDir, "config.json");
  const fileCfg = readJsonConfigFile(configFile);

  const hasCustomDataDir = Boolean(
    overrides.dataDir || fileCfg.dataDir || env.HARNESS_HUB_DATA_DIR
  );
  const dataDir = path.resolve(
    expandUserPath(
      String(overrides.dataDir || fileCfg.dataDir || env.HARNESS_HUB_DATA_DIR || defaultDataDir),
      { homeDir: home, env }
    )
  );
  const rawExplicitMemDir =
    overrides.memoryDir ||
    env.HARNESS_HUB_MEMORY_DIR ||
    env.HARNESS_MEMORY_DIR ||
    env.HARNESS_KB_DIR ||
    fileCfg.memoryDir ||
    "";
  let defaultMemDir = path.join(dataDir, "memory");
  if (
    !rawExplicitMemDir &&
    !hasCustomDataDir &&
    process.platform === "win32" &&
    env.LOCALAPPDATA &&
    !fs.existsSync(defaultMemDir)
  ) {
    const winLocalMem = path.join(env.LOCALAPPDATA, "harness-hub", "memory");
    if (fs.existsSync(winLocalMem)) {
      defaultMemDir = winLocalMem;
    }
  }
  const memoryDir = path.resolve(
    expandUserPath(String(rawExplicitMemDir || defaultMemDir), { homeDir: home, env })
  );

  const rawMode = String(
    overrides.mode ?? env.HARNESS_HUB_MODE ?? fileCfg.mode ?? "hub"
  )
    .trim()
    .toLowerCase();
  const localOnly = parseBool(overrides.localOnly ?? env.HARNESS_HUB_LOCAL_ONLY ?? fileCfg.localOnly, false);
  const mode = rawMode === "node" && !localOnly ? "node" : "hub";

  const lanExplicit = parseBool(
    overrides.lan ?? env.HARNESS_HUB_LAN ?? fileCfg.lan,
    false
  );

  const rawHost = overrides.host ?? env.HARNESS_HUB_HOST ?? fileCfg.host;
  let host;
  if (localOnly) {
    host = DEFAULT_HOST;
  } else if (lanExplicit && !overrides.host) {
    host = "0.0.0.0";
  } else if (rawHost && String(rawHost).trim()) {
    host = String(rawHost).trim();
  } else if (mode === "node") {
    host = "0.0.0.0";
  } else {
    host = DEFAULT_HOST;
  }

  const isNonLoopbackBind = !isLoopbackAddress(host);
  const lan = !localOnly && (lanExplicit || isNonLoopbackBind);

  const rawPort =
    overrides.port !== undefined
      ? overrides.port
      : env.HARNESS_HUB_PORT !== undefined && env.HARNESS_HUB_PORT !== ""
      ? env.HARNESS_HUB_PORT
      : fileCfg.port !== undefined
      ? fileCfg.port
      : DEFAULT_PORT;
  const parsedPort = Number(rawPort);
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : DEFAULT_PORT;

  const demo = parseBool(overrides.demo ?? env.HARNESS_HUB_DEMO ?? fileCfg.demo, false);
  const noMdnsFlag = parseBool(overrides.noMdns ?? env.HARNESS_HUB_NO_MDNS, false);
  const mdns = localOnly || noMdnsFlag
    ? false
    : parseBool(overrides.mdns ?? env.HARNESS_HUB_MDNS ?? fileCfg.mdns, true);

  const explicitLang =
    normalizeLang(overrides.lang) ||
    normalizeLang(env.HARNESS_HUB_LANG) ||
    normalizeLang(fileCfg.lang) ||
    "";
  const lang = resolveLang({
    flagLang: overrides.lang,
    configLang: fileCfg.lang,
    env,
  });

  const defaultName = os.hostname().replace(/\.local$/i, "") || "harness-hub";
  const instanceName = String(
    overrides.instanceName ??
      overrides.name ??
      env.HARNESS_HUB_INSTANCE_NAME ??
      fileCfg.instanceName ??
      defaultName
  )
    .trim()
    .slice(0, 64) || defaultName;

  const username = String(
    overrides.username ?? env.HARNESS_HUB_USERNAME ?? fileCfg.username ?? "admin"
  ).trim() || "admin";
  const password = String(
    overrides.password ?? env.HARNESS_HUB_PASSWORD ?? ""
  );

  const nodeToken = String(
    overrides.nodeToken ?? env.HARNESS_HUB_NODE_TOKEN ?? fileCfg.nodeToken ?? ""
  ).trim();

  const authPref = overrides.authRequired ?? env.HARNESS_HUB_AUTH_REQUIRED ?? fileCfg.authRequired;
  const authRequired =
    (mode === "hub" && lan) ||
    parseBool(authPref, false) ||
    (authPref === undefined && Boolean(password));

  const cookieSecure = String(
    overrides.cookieSecure ?? env.HARNESS_HUB_COOKIE_SECURE ?? fileCfg.cookieSecure ?? "auto"
  ).trim().toLowerCase();
  const trustProxy = parseBool(
    overrides.trustProxy ?? env.HARNESS_HUB_TRUST_PROXY ?? fileCfg.trustProxy,
    false
  );
  const httpsOrigin = (() => {
    const raw = String(
      overrides.httpsOrigin ?? env.HARNESS_HUB_HTTPS_ORIGIN ?? fileCfg.httpsOrigin ?? ""
    ).trim();
    if (!raw) return "";
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" && parsed.host ? "https://" + parsed.host : "";
    } catch {
      return "";
    }
  })();

  const envWorkspaces = splitPathList(env.HARNESS_HUB_WORKSPACES);
  const hasExplicitWorkspaces =
    (Array.isArray(overrides.workspaces) && overrides.workspaces.length > 0) ||
    envWorkspaces.length > 0 ||
    (Array.isArray(fileCfg.workspaces) && fileCfg.workspaces.length > 0);
  const rawWorkspaces = Array.isArray(overrides.workspaces)
    ? overrides.workspaces
    : envWorkspaces.length > 0
    ? envWorkspaces
    : Array.isArray(fileCfg.workspaces) && fileCfg.workspaces.length > 0
    ? fileCfg.workspaces
    : [process.cwd()];
  const workspaces = uniqueResolvedPaths(rawWorkspaces);
  const allowedRoots = hasExplicitWorkspaces
    ? uniqueResolvedPaths([...workspaces])
    : uniqueResolvedPaths([...workspaces, os.homedir(), os.tmpdir(), dataDir, memoryDir]);

  const webDir = path.resolve(
    expandUserPath(String(overrides.webDir || path.join(REPO_ROOT, "web")), { homeDir: home, env })
  );

  const parseAssistantProviders = (raw) => {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  };

  const assistantCfg = {
    autoSessionTitles: parseBool(overrides.assistantAutoSessionTitles ??
      env.HARNESS_HUB_ASSISTANT_AUTO_SESSION_TITLES ?? fileCfg.assistant?.autoSessionTitles, false),
    modelScoring: overrides.assistantModelScoring ?? fileCfg.assistant?.modelScoring ?? null,
    wireApi: String(overrides.assistantWireApi ?? env.HARNESS_HUB_ASSISTANT_WIRE_API ?? fileCfg.assistant?.wireApi ?? "").trim(),
    baseUrl: String(
      overrides.assistantBaseUrl ??
        env.HARNESS_HUB_ASSISTANT_BASE_URL ??
        fileCfg.assistant?.baseUrl ??
        env.OPENAI_BASE_URL ??
        ""
    )
      .trim()
      .replace(/\/+$/, ""),
    apiKey: String(
      overrides.assistantApiKey ??
        env.HARNESS_HUB_ASSISTANT_API_KEY ??
        fileCfg.assistant?.apiKey ??
        env.OPENAI_API_KEY ??
        ""
    ).trim(),
    model: String(
      overrides.assistantModel ??
        env.HARNESS_HUB_ASSISTANT_MODEL ??
        fileCfg.assistant?.model ??
        ""
    ).trim(),
    ollamaHost: (() => {
      const rawOllama = String(
        overrides.ollamaHost ??
          env.OLLAMA_HOST ??
          fileCfg.assistant?.ollamaHost ??
          "http://127.0.0.1:11434"
      ).trim();
      try {
        return normalizeOllamaBaseUrl(rawOllama) || "http://127.0.0.1:11434";
      } catch {
        return rawOllama.replace(/\/+$/, "") || "http://127.0.0.1:11434";
      }
    })(),
    providers: parseAssistantProviders(
      overrides.assistantProviders ??
        env.HARNESS_HUB_ASSISTANT_PROVIDERS ??
        fileCfg.assistant?.providers
    ),
  };

  const cfg = {
    version: APP_VERSION,
    repoRoot: REPO_ROOT,
    webDir,
    configFile,
    dataDir,
    stateDir: dataDir,
    memoryDir,
    authFile: path.join(dataDir, "auth.json"),
    metaFile: path.join(dataDir, "session-meta.json"),
    quickCommandsFile: path.join(dataDir, "quick-commands.json"),
    handoffFile: path.join(dataDir, "cross-harness-links.json"),
    relayTokenFile: path.join(dataDir, "relay-token"),
    lanNodesFile: path.join(dataDir, "lan-nodes.json"),
    customAppsFile: path.join(dataDir, "custom-apps.json"),
    nodeIdentityFile: path.join(dataDir, "node-identity.json"),
    assistantFile: path.join(dataDir, "assistant-threads.json"),
    assistant: assistantCfg,
    codexAppServerUrl: String(
      overrides.codexAppServerUrl ?? env.HARNESS_HUB_CODEX_APP_SERVER_URL ?? fileCfg.codexAppServerUrl ?? ""
    ).trim(),
    codexAppServerTokenFile: expandUserPath(
      String(
        overrides.codexAppServerTokenFile ??
          env.HARNESS_HUB_CODEX_APP_SERVER_TOKEN_FILE ??
          fileCfg.codexAppServerTokenFile ??
          ""
      ),
      { homeDir: home, env }
    ),
    claudeNativeAttach: parseBool(
      overrides.claudeNativeAttach ?? env.HARNESS_HUB_CLAUDE_NATIVE_ATTACH ?? fileCfg.claudeNativeAttach
    ),
    museBrowserosRuntimeFile: expandUserPath(
      String(
        overrides.museBrowserosRuntimeFile ??
          env.HARNESS_HUB_MUSE_BROWSEROS_RUNTIME_FILE ??
          fileCfg.museBrowserosRuntimeFile ??
          ""
      ),
      { homeDir: home, env }
    ),
    antigravityQuota: parseBool(
      overrides.antigravityQuota ?? env.HARNESS_HUB_ANTIGRAVITY_QUOTA ?? fileCfg.antigravityQuota,
      Boolean(overrides.defaultAntigravity) && !demo && mode !== "node"
    ),
    antigravityNative: parseBool(
      overrides.antigravityNative ?? env.HARNESS_HUB_ANTIGRAVITY_NATIVE ?? fileCfg.antigravityNative,
      Boolean(overrides.defaultAntigravity) && !demo && mode !== "node"
    ),
    host,
    localOnly,
    port,
    lan,
    mode,
    demo,
    mdns,
    lang,
    explicitLang,
    instanceName,
    nodeToken,
    authRequired,
    username,
    password,
    cookieSecure,
    trustProxy,
    httpsOrigin,
    workspaces,
    allowedRoots,
    getLanUrls(portOverride) {
      return localOnly ? [] : getLanUrls(portOverride ?? cfg.port);
    },
  };
  return cfg;
}
