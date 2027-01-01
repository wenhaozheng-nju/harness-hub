import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandUserPath, stripWinVerbatimPrefix } from "./platform.mjs";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,179}$/;
const SAFE_HARNESS_ID_RE = /^[a-z0-9][a-z0-9._:@-]{0,127}$/;

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  ".pgpass",
  ".my.cnf",
  ".git-credentials",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "auth.json",
  "lan-nodes.json",
  "relay-token",
  "node-identity.json",
  "master.key",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "hosts.yml",
  "shadow",
  "passwd",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".kdbx",
  ".keystore",
  ".ppk",
]);

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  "gnupg",
  ".aws",
  ".azure",
  ".kube",
  "keychains",
]);

const STRIPPED_CHILD_ENV_KEYS = new Set([
  "HARNESS_HUB_PASSWORD",
  "HARNESS_HUB_AUTH_PASSWORD",
  "HARNESS_HUB_SECRET",
  "HARNESS_HUB_RELAY_TOKEN",
  "HARNESS_HUB_RELAY_TOKEN_FILE",
  "HARNESS_HUB_CODEX_APP_SERVER_TOKEN_FILE",
  "HARNESS_HUB_NODE_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AZURE_CLIENT_SECRET",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
]);

function makeHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function normalizePathForCompare(p) {
  const clean = stripWinVerbatimPrefix(p);
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

function safeRealpath(targetPath) {
  const cleaned = stripWinVerbatimPrefix(targetPath);
  try {
    const real =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(cleaned)
        : fs.realpathSync(cleaned);
    return stripWinVerbatimPrefix(real);
  } catch {
    return path.resolve(cleaned);
  }
}

function resolveWithExistingAncestorRealpath(absPath) {
  const normalized = path.resolve(stripWinVerbatimPrefix(absPath));
  try {
    const real =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(normalized)
        : fs.realpathSync(normalized);
    return stripWinVerbatimPrefix(real);
  } catch {
    const tail = [];
    let current = normalized;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return normalized;
      }
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor =
          typeof fs.realpathSync.native === "function"
            ? fs.realpathSync.native(current)
            : fs.realpathSync(current);
        return path.join(stripWinVerbatimPrefix(realAncestor), ...tail);
      } catch {
        // Walk up until an existing ancestor is found.
      }
    }
  }
}

function isPathUnderRoot(candidate, root) {
  const normCand = normalizePathForCompare(path.resolve(stripWinVerbatimPrefix(candidate)));
  const normRoot = normalizePathForCompare(path.resolve(stripWinVerbatimPrefix(root)));
  if (normCand === normRoot) return true;
  const rel = path.relative(normRoot, normCand);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function safeEqual(a, b) {
  const hashA = crypto.createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const hashB = crypto.createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function safeSessionId(id) {
  if (typeof id !== "string") {
    throw makeHttpError("Invalid session id: must be a string", 400);
  }
  const trimmed = id.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !SAFE_SESSION_ID_RE.test(trimmed)
  ) {
    throw makeHttpError("Invalid session id", 400);
  }
  return trimmed;
}

export function safeSessionFilename(id) {
  const cleanId = safeSessionId(id);
  // Encode colons (e.g. OpenClaw session keys like "agent:main:web") so local
  // JSON filenames never collide with Windows NTFS Alternate Data Streams (ADS).
  // Standard IDs without ":" or "%" remain verbatim.
  return cleanId.replace(/%/g, "%25").replace(/:/g, "%3A");
}

export function safeHarnessId(id) {
  if (typeof id !== "string") {
    throw makeHttpError("Invalid harness id: must be a string", 400);
  }
  const trimmed = id.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !SAFE_HARNESS_ID_RE.test(trimmed)
  ) {
    throw makeHttpError("Invalid harness id", 400);
  }
  return trimmed;
}

export function assertPathUnderRoots(targetPath, roots) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw makeHttpError("Invalid filesystem path", 400);
  }
  if (!Array.isArray(roots) || roots.length === 0) {
    throw makeHttpError("No allowed root directories configured", 403);
  }

  const home = os.homedir();
  const expanded = expandUserPath(targetPath, { homeDir: home });
  if (process.platform === "win32") {
    const withoutDrive = expanded.replace(/^[A-Za-z]:/, "");
    if (withoutDrive.includes(":")) {
      throw makeHttpError("Invalid filesystem path: NTFS alternate data streams are not allowed", 400);
    }
    const parts = withoutDrive.split(/[\\/]+/).filter(Boolean);
    if (parts.some((seg) => WIN_RESERVED_DEVICE_RE.test(seg.replace(/[. ]+$/, "")))) {
      throw makeHttpError("Invalid filesystem path: reserved Windows device name", 400);
    }
  }

  const resolvedTarget = resolveWithExistingAncestorRealpath(expanded);
  const resolvedRoots = roots
    .filter((r) => typeof r === "string" && r.trim())
    .map((r) => resolveWithExistingAncestorRealpath(expandUserPath(r, { homeDir: home })));

  const allowed = resolvedRoots.some((root) => isPathUnderRoot(resolvedTarget, root));
  if (!allowed) {
    throw makeHttpError("Path is outside allowed root directories", 403);
  }
  return resolvedTarget;
}

export function isBlockedSystemPath(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return true;
  const home = safeRealpath(os.homedir());
  const realTarget = resolveWithExistingAncestorRealpath(targetPath);
  const rawBlocked = [
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".azure"),
    path.join(home, ".kube"),
    path.join(home, "Library", "Keychains"),
  ];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const progData = process.env.ProgramData || "C:\\ProgramData";
    rawBlocked.push(
      path.join(appData, "Microsoft", "Credentials"),
      path.join(localAppData, "Microsoft", "Credentials"),
      path.join(appData, "Microsoft", "Protect"),
      path.join(appData, "Microsoft", "Crypto"),
      path.join(localAppData, "Microsoft", "Vault"),
      path.join(appData, "gnupg"),
      path.join(appData, "gcloud"),
      path.join(appData, "GitHub CLI"),
      sysRoot,
      path.join(progData, "ssh")
    );
  }
  const blocked = rawBlocked.map((p) => resolveWithExistingAncestorRealpath(p));
  return blocked.some((b) => isPathUnderRoot(realTarget, b));
}

function isLoopbackIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  return nums[0] === 127;
}

export function isLoopbackAddress(remoteAddress) {
  const raw = String(remoteAddress || "").trim().toLowerCase();
  if (!raw) return false;
  const clean = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (clean === "::1" || clean === "[::1]" || clean === "localhost") return true;
  return isLoopbackIpv4(clean);
}

export function canUseFullAccess(config = {}, { env = process.env, adapterOptIn = undefined } = {}) {
  const cfg = config && typeof config === "object" ? config : {};
  if (cfg.demo === true) return false;
  if (
    adapterOptIn === true ||
    cfg.allowFullAccess === true ||
    env?.HARNESS_HUB_ALLOW_FULL_ACCESS === "1"
  ) {
    return true;
  }
  if (adapterOptIn === false || cfg.allowFullAccess === false) {
    return false;
  }
  if (cfg.lan === true || cfg.trustProxy === true) {
    return false;
  }
  const host = cfg.host ?? "127.0.0.1";
  return isLoopbackAddress(host);
}

export function assertLoopbackUrl(urlStr) {
  if (typeof urlStr !== "string" || !urlStr.trim()) {
    throw makeHttpError("Invalid URL", 400);
  }
  let parsed;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    throw makeHttpError("Malformed URL", 400);
  }
  const allowedProtocols = new Set(["http:", "https:", "ws:", "wss:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw makeHttpError("Unsupported URL protocol: " + parsed.protocol, 400);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "::1" || host === "[::1]" || isLoopbackIpv4(host);
  if (!isLoopback) {
    throw makeHttpError("URL must target a loopback address", 403);
  }
  return parsed;
}

export function sanitizeChildEnv(extra = {}) {
  const env = {};
  const isWin = process.platform === "win32";
  const upperKeyMap = new Map();

  const setEnvKey = (key, val, forceCanonical = false) => {
    const upper = key.toUpperCase();
    if (isWin && upperKeyMap.has(upper)) {
      const prevKey = upperKeyMap.get(upper);
      if (forceCanonical && prevKey !== key) {
        delete env[prevKey];
        upperKeyMap.set(upper, key);
        env[key] = val;
        return;
      }
      env[prevKey] = val;
      return;
    }
    if (isWin) upperKeyMap.set(upper, key);
    env[key] = val;
  };

  const deleteEnvKey = (key) => {
    if (isWin) {
      const upper = key.toUpperCase();
      const prevKey = upperKeyMap.get(upper);
      if (prevKey !== undefined) {
        delete env[prevKey];
        upperKeyMap.delete(upper);
      }
    }
    delete env[key];
  };

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_CHILD_ENV_KEYS.has(upper)) continue;
    if (/(?:_SECRET|_TOKEN|_API_KEY|_PASSWORD|_PASSWD|_PRIVATE_KEY)$/i.test(key)) continue;
    if (isWin && upper === "PATH") {
      setEnvKey("PATH", String(value), true);
    } else {
      setEnvKey(key, String(value));
    }
  }

  const loopbackHosts = ["localhost", "127.0.0.1", "[::1]", "::1"];
  const rawNoProxyKey = isWin ? upperKeyMap.get("NO_PROXY") : null;
  const existingNoProxy = String(
    (rawNoProxyKey ? env[rawNoProxyKey] : "") || env.NO_PROXY || env.no_proxy || ""
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const h of loopbackHosts) {
    if (!existingNoProxy.includes(h)) existingNoProxy.push(h);
  }
  const mergedNoProxy = existingNoProxy.join(",");
  if (isWin) {
    setEnvKey("NO_PROXY", mergedNoProxy, true);
    if (!upperKeyMap.has("PYTHONUTF8")) setEnvKey("PYTHONUTF8", "1", true);
    if (!upperKeyMap.has("PYTHONIOENCODING")) setEnvKey("PYTHONIOENCODING", "utf-8", true);
  } else {
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
  }

  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined || value === null) {
        deleteEnvKey(key);
      } else if (isWin && key.toUpperCase() === "PATH") {
        setEnvKey("PATH", String(value), true);
      } else {
        setEnvKey(key, String(value), true);
      }
    }
  }
  return env;
}

export function scrubSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  let out = text;

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]"
  );

  // Provider API tokens & keys
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]");
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, "[REDACTED]");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED]");
  out = out.replace(/\bhf_[A-Za-z0-9]{20,}\b/g, "[REDACTED]");

  // JWT tokens
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    "[REDACTED_JWT]"
  );

  // Authorization headers (Bearer / Basic)
  out = out.replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"']+)/gi, "$1[REDACTED]");
  out = out.replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi, "$1[REDACTED]");

  // Credentials embedded in URLs: https://user:pass@host
  out = out.replace(/(https?:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi, "$1[REDACTED]$3");

  // Generic key=value / key: value secret assignments
  out = out.replace(
    /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret[_-]?key)\b\s*[:=]\s*["']?)([^\s"'\r\n,;]{6,})(["']?)/gi,
    (full, pre, val, post) => {
      if (/^(?:\[REDACTED|your[_-]|changeme|example|placeholder|null|none|true|false|\$\{)/i.test(val)) {
        return full;
      }
      return pre + "[REDACTED]" + post;
    }
  );

  return out;
}

export function isSensitiveFilename(name) {
  if (typeof name !== "string" || !name.trim()) return false;
  const normalized = stripWinVerbatimPrefix(name.trim()).replace(/\\/g, "/");
  const withoutDrive = normalized.replace(/^[A-Za-z]:(?=\/|$)/, "");
  // Any remaining colon indicates an NTFS Alternate Data Stream (e.g. auth.json::$DATA)
  if (withoutDrive.includes(":")) return true;
  const rawSegments = withoutDrive.split("/").filter(Boolean);
  if (rawSegments.length === 0) return false;
  // Win32 CreateFileW strips trailing dots and spaces from path components
  const segments = rawSegments.map((seg) => seg.replace(/[. ]+$/, "")).filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments.slice(0, -1)) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }

  const base = segments[segments.length - 1].toLowerCase();
  if (ALLOWED_ENV_TEMPLATES.has(base)) return false;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base.startsWith("service-account") && base.endsWith(".json")) return true;
  const cleanJoined = segments.map((s) => s.toLowerCase()).join("/");
  if (cleanJoined.endsWith(".docker/config.json")) return true;

  const ext = path.extname(base);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return true;

  return false;
}

export function applySecurityHeaders(res, { isHtml = false } = {}) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(self), geolocation=()");
  if (isHtml) {
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' https:",
        "media-src 'self' blob: data:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "object-src 'none'",
        "manifest-src 'self'",
        "worker-src 'self'",
      ].join("; ")
    );
  }
}
