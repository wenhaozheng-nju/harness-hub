import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TRACKED_EXTS = new Set([".mjs", ".js", ".json", ".css", ".html"]);
const IGNORED_DIRS = new Set([".git", ".test-tmp", "__pycache__", "node_modules", "dist"]);
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const SESSION_SEND_RE = /^\/api\/(?:node\/)?sessions\/[^/]+\/send$/;
const ASSISTANT_MSG_RE = /^\/api\/assistant\/threads\/[^/]+\/messages$/;
const ASSISTANT_DISPATCH_ACTION_RE =
  /^\/api\/assistant\/threads\/[^/]+\/turns\/[^/]+\/(confirm|escalate|reverify)$/;

function collectFilesSorted(dir, baseDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesSorted(full, baseDir, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!TRACKED_EXTS.has(ext)) continue;
    out.push({ rel: path.relative(baseDir, full).split(path.sep).join("/"), full });
  }
}

export function computeBundleDigest(rootDir) {
  if (!rootDir) return "";
  const resolvedRoot = path.resolve(rootDir);
  const files = [];
  collectFilesSorted(path.join(resolvedRoot, "server"), resolvedRoot, files);
  collectFilesSorted(path.join(resolvedRoot, "web"), resolvedRoot, files);
  if (files.length === 0) return "";
  const hash = crypto.createHash("sha256");
  for (const item of files) {
    try {
      const bytes = fs.readFileSync(item.full);
      hash.update(item.rel + "\0", "utf8");
      hash.update(bytes);
      hash.update("\0", "utf8");
    } catch {
      // Ignore transient file races during external edits.
    }
  }
  return hash.digest("hex").slice(0, 16);
}

export function isDirectLoopbackRequest(req) {
  const remote = String(req?.socket?.remoteAddress || "").trim();
  if (!LOOPBACK_IPS.has(remote)) return false;
  const headers = req?.headers || {};
  if (headers["x-forwarded-for"] || headers.forwarded) return false;
  return true;
}

function sanitizeReason(raw) {
  return String(raw || "")
    .replace(/[^\w .:/@-]+/g, " ")
    .trim()
    .slice(0, 120);
}

export function createMaintenanceGate({
  rootDir = "",
  now = () => Date.now(),
  defaultTtlSec = 60,
  maxTtlSec = 180,
} = {}) {
  const bootDigest = computeBundleDigest(rootDir);
  let drainUntilMs = 0;
  let drainReason = "";
  let leaseToken = "";

  function refreshClock() {
    const ts = now();
    if (drainUntilMs > 0 && ts >= drainUntilMs) {
      drainUntilMs = 0;
      drainReason = "";
      leaseToken = "";
    }
    return ts;
  }

  function status({ includeDiskDigest = false } = {}) {
    const ts = refreshClock();
    const draining = drainUntilMs > ts;
    const remainingMs = draining ? Math.max(0, drainUntilMs - ts) : 0;
    const diskDigest = includeDiskDigest ? computeBundleDigest(rootDir) : undefined;
    return {
      ok: true,
      pid: process.pid,
      draining,
      untilMs: draining ? drainUntilMs : 0,
      remainingMs,
      retryAfterSec: draining ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0,
      reason: draining ? drainReason : "",
      bootDigest,
      ...(includeDiskDigest
        ? {
            diskDigest,
            needsReload: Boolean(bootDigest && diskDigest && bootDigest !== diskDigest),
          }
        : {}),
    };
  }

  function configure(body = {}) {
    const ts = refreshClock();
    const currentlyDraining = drainUntilMs > ts;
    const requested = body?.draining;
    if (typeof requested !== "boolean") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_MAINTENANCE_REQUEST",
        error: "Boolean field 'draining' is required",
      };
    }
    const providedToken = typeof body?.token === "string" ? body.token.trim() : "";
    if (currentlyDraining && leaseToken && providedToken && providedToken !== leaseToken && body?.force !== true) {
      return {
        ok: false,
        status: 409,
        code: "MAINTENANCE_LEASE_CONFLICT",
        error: "Another maintenance lease is currently active",
      };
    }
    if (!requested) {
      if (currentlyDraining && leaseToken && !providedToken && body?.force !== true) {
        return {
          ok: false,
          status: 409,
          code: "MAINTENANCE_LEASE_TOKEN_REQUIRED",
          error: "Active maintenance lease requires matching token or force=true to clear",
        };
      }
      drainUntilMs = 0;
      drainReason = "";
      leaseToken = "";
      return status({ includeDiskDigest: true });
    }
    const rawTtl = Number(body?.ttlSec);
    const ttlSec = Number.isFinite(rawTtl)
      ? Math.min(maxTtlSec, Math.max(5, Math.round(rawTtl)))
      : defaultTtlSec;
    drainUntilMs = ts + ttlSec * 1000;
    drainReason = sanitizeReason(body?.reason) || "maintenance";
    if (!leaseToken) {
      leaseToken = crypto.randomBytes(16).toString("hex");
    }
    return {
      ...status({ includeDiskDigest: true }),
      token: leaseToken,
    };
  }

  function isNewTurnRoute(method, pathname, { isSteeringExistingTurn = false } = {}) {
    if (method !== "POST") return false;
    if (SESSION_SEND_RE.test(pathname)) return !isSteeringExistingTurn;
    if (ASSISTANT_MSG_RE.test(pathname)) return true;
    if (ASSISTANT_DISPATCH_ACTION_RE.test(pathname)) return true;
    if (pathname === "/api/cross-harness/handoff" || pathname === "/api/cross-harness/relay") {
      return true;
    }
    return false;
  }

  function checkAdmission({ method, pathname, isSteeringExistingTurn = false } = {}) {
    const snap = status();
    if (!snap.draining) return { allowed: true };
    if (!isNewTurnRoute(String(method || "GET").toUpperCase(), String(pathname || ""), { isSteeringExistingTurn })) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 503,
      retryAfterSec: snap.retryAfterSec,
      payload: {
        ok: false,
        code: "MAINTENANCE_DRAINING",
        error: "Harness Hub is draining active work for maintenance; retry shortly.",
        retryAfterSec: snap.retryAfterSec,
      },
    };
  }

  return {
    bootDigest,
    status,
    configure,
    checkAdmission,
  };
}
