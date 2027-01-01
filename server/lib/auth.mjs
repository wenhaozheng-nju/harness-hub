import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "./platform.mjs";
import { safeEqual } from "./security.mjs";

export const SESSION_COOKIE_NAME = "harness_hub_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 10;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password) {
  const plain = String(password || "");
  if (!plain) throw new Error("Password cannot be empty");
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("hex"),
    derived.toString("hex"),
  ].join("$");
}

export function verifyPasswordHash(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const keyHex = parts[5];
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (!saltHex || !keyHex) return false;
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(keyHex, "hex");
    const actual = crypto.scryptSync(password, salt, expected.length, { N, r, p });
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function generateBootstrapPassword() {
  // Unambiguous alphanumeric alphabet (16 chars -> ~88 bits entropy)
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== "string" || !cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

export function createAuthManager({
  authFile,
  username = "admin",
  password = "",
  authRequired = false,
  lanMode = false,
  mode = "hub",
  cookieSecure = "auto",
  trustProxy = false,
} = {}) {
  const resolvedAuthFile = authFile ? path.resolve(authFile) : "";
  const sessions = new Map(); // sha256(token) -> { username, createdAtMs, expiresAtMs }
  const failedAttempts = new Map(); // ip -> number[] timestamps
  const httpsHandoffs = new Map(); // code -> { username, draft, composerTarget, expiresAtMs }
  const HTTPS_HANDOFF_TTL_MS = 30_000;
  const MAX_HTTPS_HANDOFFS = 64;
  let credentials = null; // { username, passwordHash, createdAt, updatedAt }
  let generatedPassword = null;

  function loadCredentials() {
    if (!resolvedAuthFile) return null;
    try {
      if (!fs.existsSync(resolvedAuthFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(resolvedAuthFile, "utf8"));
      if (
        parsed &&
        typeof parsed.username === "string" &&
        typeof parsed.passwordHash === "string" &&
        parsed.passwordHash.startsWith("scrypt$")
      ) {
        return parsed;
      }
    } catch {
      // Ignore corrupt or unreadable auth file and regenerate below if needed.
    }
    return null;
  }

  function saveCredentials(record) {
    if (!resolvedAuthFile) return;
    writeFileAtomicSync(resolvedAuthFile, JSON.stringify(record, null, 2) + "\n", {
      mode: 0o600,
      dirMode: 0o700,
      restrictAcl: true,
    });
  }

  function ensureCredentials({ forcePassword = "" } = {}) {
    const existing = loadCredentials();
    const nowIso = new Date().toISOString();
    if (forcePassword) {
      credentials = {
        version: 1,
        username: username || existing?.username || "admin",
        passwordHash: hashPassword(forcePassword),
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
      };
      saveCredentials(credentials);
      return { credentials, generatedPassword: null };
    }
    if (existing) {
      credentials = existing;
      return { credentials, generatedPassword: null };
    }
    if (password) {
      credentials = {
        version: 1,
        username: username || "admin",
        passwordHash: hashPassword(password),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      saveCredentials(credentials);
      return { credentials, generatedPassword: null };
    }
    if (authRequired) {
      const gen = generateBootstrapPassword();
      generatedPassword = gen;
      credentials = {
        version: 1,
        username: username || "admin",
        passwordHash: hashPassword(gen),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      saveCredentials(credentials);
      return { credentials, generatedPassword: gen };
    }
    credentials = null;
    return { credentials: null, generatedPassword: null };
  }

  // Initialize credentials eagerly at construction so authRequired always has a hash ready.
  ensureCredentials();

  function getClientIp(req) {
    if (trustProxy) {
      const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      if (fwd) return fwd;
    }
    return String(req.socket?.remoteAddress || "unknown");
  }

  function isRequestSecure(req) {
    if (cookieSecure === "1" || cookieSecure === "true") return true;
    if (cookieSecure === "0" || cookieSecure === "false") return false;
    if (req.socket?.encrypted) return true;
    if (trustProxy) {
      const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      if (proto === "https") return true;
    }
    return false;
  }

  function checkRateLimit(ip) {
    const now = Date.now();
    const prev = (failedAttempts.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (prev.length === 0) {
      failedAttempts.delete(ip);
      return { allowed: true, retryAfterSec: 0 };
    }
    failedAttempts.set(ip, prev);
    if (prev.length >= MAX_FAILED_ATTEMPTS) {
      const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - prev[0])) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  function recordFailedAttempt(ip) {
    const now = Date.now();
    const prev = (failedAttempts.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
    prev.push(now);
    failedAttempts.set(ip, prev);
    if (failedAttempts.size > 500) {
      for (const [k, list] of failedAttempts.entries()) {
        const fresh = list.filter((ts) => now - ts < RATE_WINDOW_MS);
        if (fresh.length === 0) failedAttempts.delete(k);
      }
    }
  }

  function clearFailedAttempts(ip) {
    failedAttempts.delete(ip);
  }

  function createSessionCookieHeader(token, req, { clear = false } = {}) {
    const parts = [
      SESSION_COOKIE_NAME + "=" + (clear ? "" : encodeURIComponent(token)),
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      clear ? "Max-Age=0" : "Max-Age=" + Math.floor(SESSION_TTL_MS / 1000),
    ];
    if (isRequestSecure(req)) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  function getCookieSession(req) {
    const cookies = parseCookies(req.headers?.cookie || "");
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) return null;
    const key = tokenDigest(rawToken);
    const rec = sessions.get(key);
    if (!rec) return null;
    if (Date.now() > rec.expiresAtMs) {
      sessions.delete(key);
      return null;
    }
    return { ...rec, tokenHash: key };
  }

  function login(req, res, { username: inputUser, password: inputPass } = {}) {
    const ip = getClientIp(req);
    const limit = checkRateLimit(ip);
    if (!limit.allowed) {
      return {
        ok: false,
        status: 429,
        retryAfterSec: limit.retryAfterSec,
        error: "Too many failed login attempts. Try again later.",
      };
    }

    if (!credentials) {
      if (!authRequired) {
        return {
          ok: true,
          status: 200,
          authenticated: true,
          username: username || "local",
        };
      }
      ensureCredentials();
    }

    const expectedUser = credentials?.username || username || "admin";
    const providedUser =
      inputUser === undefined || inputUser === null || String(inputUser).trim() === ""
        ? expectedUser
        : String(inputUser).trim();
    const userOk = safeEqual(providedUser, expectedUser);
    const passOk = credentials ? verifyPasswordHash(String(inputPass || ""), credentials.passwordHash) : false;

    if (!userOk || !passOk) {
      recordFailedAttempt(ip);
      return {
        ok: false,
        status: 401,
        error: "Invalid username or password",
      };
    }

    clearFailedAttempts(ip);
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    sessions.set(tokenDigest(rawToken), {
      username: expectedUser,
      createdAtMs: now,
      expiresAtMs: now + SESSION_TTL_MS,
    });

    res.setHeader("Set-Cookie", createSessionCookieHeader(rawToken, req));
    return {
      ok: true,
      status: 200,
      authenticated: true,
      username: expectedUser,
    };
  }

  function logout(req, res) {
    const session = getCookieSession(req);
    if (session) {
      sessions.delete(session.tokenHash);
    }
    res.setHeader("Set-Cookie", createSessionCookieHeader("", req, { clear: true }));
    return { ok: true, authenticated: false };
  }

  function getStatus(req) {
    const session = getCookieSession(req);
    if (!authRequired) {
      return {
        authenticated: true,
        authRequired: false,
        secureRequest: isRequestSecure(req),
        lanMode: Boolean(lanMode),
        mode,
        username: session?.username || credentials?.username || "local",
      };
    }
    return {
      authenticated: Boolean(session),
      authRequired: true,
      secureRequest: isRequestSecure(req),
      lanMode: Boolean(lanMode),
      mode,
      ...(session ? { username: session.username } : {}),
    };
  }

  function pruneHttpsHandoffs(now = Date.now()) {
    for (const [k, rec] of httpsHandoffs.entries()) {
      if (!rec || rec.expiresAtMs <= now) httpsHandoffs.delete(k);
    }
    while (httpsHandoffs.size > MAX_HTTPS_HANDOFFS) {
      const oldest = httpsHandoffs.keys().next().value;
      if (oldest === undefined) break;
      httpsHandoffs.delete(oldest);
    }
  }

  function createHttpsHandoff(req, { draft = "", composerTarget = "launch" } = {}) {
    const status = getStatus(req);
    if (!status.authenticated) {
      return { ok: false, status: 401, error: "Authentication required" };
    }
    const now = Date.now();
    pruneHttpsHandoffs(now);
    const code = crypto.randomBytes(32).toString("base64url");
    const safeTarget = ["launch", "followup", "assistant"].includes(String(composerTarget || "").trim())
      ? String(composerTarget).trim()
      : "launch";
    httpsHandoffs.set(code, {
      username: status.username || credentials?.username || username || "admin",
      draft: typeof draft === "string" ? draft.slice(0, 16_000) : "",
      composerTarget: safeTarget,
      expiresAtMs: now + HTTPS_HANDOFF_TTL_MS,
    });
    pruneHttpsHandoffs(now);
    return {
      ok: true,
      status: 200,
      code,
      expiresInMs: HTTPS_HANDOFF_TTL_MS,
    };
  }

  function redeemHttpsHandoff(req, res, { code = "" } = {}) {
    const ip = getClientIp(req);
    const limit = checkRateLimit(ip);
    if (!limit.allowed) {
      return {
        ok: false,
        status: 429,
        retryAfterSec: limit.retryAfterSec,
        error: "Too many failed login attempts. Try again later.",
      };
    }
    if (!isRequestSecure(req)) {
      return {
        ok: false,
        status: 400,
        error: "HTTPS handoff requires an HTTPS secure request",
      };
    }
    const trimmed = String(code || "").trim();
    const now = Date.now();
    pruneHttpsHandoffs(now);
    const ticket = trimmed ? httpsHandoffs.get(trimmed) : null;
    if (trimmed) httpsHandoffs.delete(trimmed);
    if (!ticket || ticket.expiresAtMs <= now) {
      recordFailedAttempt(ip);
      return {
        ok: false,
        status: 401,
        error: "Invalid or expired HTTPS handoff token",
      };
    }
    clearFailedAttempts(ip);
    if (authRequired) {
      const rawToken = crypto.randomBytes(32).toString("base64url");
      sessions.set(tokenDigest(rawToken), {
        username: ticket.username,
        createdAtMs: now,
        expiresAtMs: now + SESSION_TTL_MS,
      });
      res.setHeader("Set-Cookie", createSessionCookieHeader(rawToken, req));
    }
    return {
      ok: true,
      status: 200,
      authenticated: true,
      username: ticket.username,
      draft: ticket.draft,
      composerTarget: ticket.composerTarget,
    };
  }

  function verifySameOrigin(req) {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return { ok: true };
    }
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return { ok: false, error: "Cross-site request rejected" };
    }
    const origin = String(req.headers.origin || "").trim();
    if (origin) {
      const hostHeader = String(req.headers.host || "").trim().toLowerCase();
      try {
        const parsedOrigin = new URL(origin);
        if (parsedOrigin.host.toLowerCase() !== hostHeader) {
          return { ok: false, error: "Origin mismatch" };
        }
      } catch {
        return { ok: false, error: "Invalid Origin header" };
      }
    } else {
      const referer = String(req.headers.referer || "").trim();
      if (referer) {
        const hostHeader = String(req.headers.host || "").trim().toLowerCase();
        try {
          const parsedReferer = new URL(referer);
          if (parsedReferer.host.toLowerCase() !== hostHeader) {
            return { ok: false, error: "Referer mismatch" };
          }
        } catch {
          return { ok: false, error: "Invalid Referer header" };
        }
      }
    }
    return { ok: true };
  }

  return {
    authRequired: Boolean(authRequired),
    lanMode: Boolean(lanMode),
    get generatedPassword() {
      return generatedPassword;
    },
    get username() {
      return credentials?.username || username || "admin";
    },
    ensureCredentials,
    getCookieSession,
    login,
    logout,
    getStatus,
    createHttpsHandoff,
    redeemHttpsHandoff,
    verifySameOrigin,
  };
}
