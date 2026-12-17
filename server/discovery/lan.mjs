import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listRankedLanIpv4Addresses, writeFileAtomic } from "../lib/platform.mjs";

const MDNS_STALE_MS = 95_000;

function sha256Digest(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest();
}

function timingSafeTokenMatch(expected, candidate) {
  if (!expected || !candidate) return false;
  const a = sha256Digest(expected);
  const b = sha256Digest(candidate);
  return crypto.timingSafeEqual(a, b);
}

async function atomicWriteJson(filePath, data, mode = 0o600) {
  await writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n", {
    mode,
    dirMode: 0o700,
    restrictAcl: true
  });
}

export function getLanUrls(port = 18788, scheme = "http") {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : 18788;
  return listRankedLanIpv4Addresses().map((ip) => `${scheme}://${ip}:${safePort}`);
}

function normalizeHost(host) {
  const cleaned = String(host || "").trim().replace(/^\[|\]$/g, "");
  if (!cleaned || /[\s/@?#\\]/.test(cleaned)) {
    throw new Error("Invalid LAN node host");
  }
  return cleaned;
}

function normalizePort(port, scheme = "http") {
  if (port === undefined || port === null || port === "") {
    return scheme === "https" ? 443 : 18788;
  }
  const parsed = Number.parseInt(String(port), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error("Invalid LAN node port (must be 1-65535)");
  }
  return parsed;
}

function formatBaseUrl(scheme, host, port) {
  const safeScheme = scheme === "https" ? "https" : "http";
  const hostPart = host.includes(":") ? `[${host}]` : host;
  const isDefaultPort = (safeScheme === "http" && port === 80) || (safeScheme === "https" && port === 443);
  return isDefaultPort ? `${safeScheme}://${hostPart}` : `${safeScheme}://${hostPart}:${port}`;
}

function makeDeterministicNodeId(host, port) {
  const hash = crypto.createHash("sha256").update(`${host}:${port}`).digest("hex").slice(0, 14);
  return `node_${hash}`;
}

function toPublicPeer(rec, now = Date.now()) {
  const online = rec.source === "mdns"
    ? Boolean(rec.online && now - (rec.lastSeenMs || 0) < MDNS_STALE_MS)
    : Boolean(rec.online);
  return {
    nodeId: rec.nodeId,
    name: rec.name || rec.nodeId,
    host: rec.host,
    port: rec.port,
    ...(rec.mode ? { mode: rec.mode } : {}),
    os: rec.os || "unknown",
    proto: Number(rec.proto) || 1,
    harnesses: Array.isArray(rec.harnesses) ? [...rec.harnesses] : [],
    apps: Array.isArray(rec.apps) ? [...rec.apps] : [],
    connected: true,
    online,
    lastSeenMs: rec.lastSeenMs || now,
    source: rec.source === "manual" ? "manual" : "mdns",
    url: rec.baseUrl || formatBaseUrl(rec.scheme, rec.host, rec.port)
  };
}

export function extractBearerFromReq(reqOrToken) {
  if (typeof reqOrToken === "string") {
    const trimmed = reqOrToken.trim();
    return trimmed.toLowerCase().startsWith("bearer ")
      ? trimmed.slice(7).trim()
      : trimmed;
  }
  if (!reqOrToken || typeof reqOrToken !== "object") return "";
  const headers = reqOrToken.headers || reqOrToken;
  const authHeader = headers.authorization || headers.Authorization || "";
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  const directHeader = headers["x-harness-node-token"] || headers["X-Harness-Node-Token"] || "";
  if (typeof directHeader === "string" && directHeader.trim()) {
    return directHeader.trim();
  }
  return "";
}

export function createLanRegistry(config = {}) {
  const stateDir = config.stateDir || config.dataDir || path.join(os.homedir(), ".harness-hub");
  const identityFile = path.join(stateDir, "node-identity.json");
  const nodesFile = path.join(stateDir, "lan-nodes.json");

  const getConfiguredNodeToken = () => {
    if (config.nodeToken !== undefined) {
      return String(config.nodeToken || "").trim();
    }
    return String(process.env.HARNESS_HUB_NODE_TOKEN || "").trim();
  };

  let nodeId = config.nodeId || `node_${crypto.randomBytes(8).toString("hex")}`;
  const savedNodes = new Map();
  const mdnsPeers = new Map();

  const init = async () => {
    if (!config.nodeId) {
      try {
        const raw = await fs.readFile(identityFile, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed?.nodeId && typeof parsed.nodeId === "string") {
          nodeId = parsed.nodeId;
        }
      } catch {
        try {
          await atomicWriteJson(identityFile, { nodeId, createdAt: new Date().toISOString() }, 0o600);
        } catch {
          // Non-fatal in read-only test environments
        }
      }
    }

    try {
      const raw = await fs.readFile(nodesFile, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item?.nodeId && item?.host && item?.port) {
            savedNodes.set(item.nodeId, {
              ...item,
              scheme: item.scheme === "https" ? "https" : "http",
              baseUrl: item.baseUrl || formatBaseUrl(item.scheme, item.host, item.port),
              connected: true,
              online: Boolean(item.online ?? false),
              source: item.source === "mdns" ? "mdns" : "manual"
            });
          }
        }
      }
    } catch {
      // No saved LAN nodes yet
    }
  };

  const persistSavedNodes = async () => {
    const records = Array.from(savedNodes.values());
    await atomicWriteJson(nodesFile, records, 0o600);
  };

  const probeBeacon = async (baseUrl, token, timeoutMs = 2500) => {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const res = await fetch(`${baseUrl}/api/discovery/beacon`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        return { ok: true, data: await res.json() };
      }
    } catch (err) {
      // Network/TCP timeout or connection refused means baseUrl itself is unreachable; do not double-wait.
      return { ok: false, error: err?.message || "Node unreachable" };
    }
    try {
      const res = await fetch(`${baseUrl}/api/node/info`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        const info = await res.json();
        return {
          ok: true,
          data: {
            nodeId: info?.host?.nodeId || info?.nodeId,
            name: info?.host?.instanceName || info?.name,
            mode: info?.host?.mode || "node",
            os: info?.host?.platform || info?.os,
            proto: 1,
            harnesses: Array.isArray(info?.localHarnesses)
              ? info.localHarnesses.filter((h) => h.available).map((h) => h.id)
              : Array.isArray(info?.harnesses)
                ? info.harnesses
                : [],
            apps: Array.isArray(info?.apps)
              ? info.apps.filter((a) => a.installed || a.running).map((a) => a.id)
              : []
          }
        };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: res.status, error: "Unauthorized: node requires a valid HARNESS_HUB_NODE_TOKEN" };
      }
    } catch (err) {
      return { ok: false, error: err?.message || "Node unreachable" };
    }
    return { ok: false, error: "Node beacon unavailable" };
  };

  const connectLanNode = async ({ host, port, scheme = "http", name, token, source = "manual" } = {}) => {
    let cleanHost;
    let cleanPort;
    try {
      cleanHost = normalizeHost(host);
      cleanPort = normalizePort(port, scheme);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const safeScheme = scheme === "https" ? "https" : "http";
    const baseUrl = formatBaseUrl(safeScheme, cleanHost, cleanPort);
    const effectiveToken = typeof token === "string" && token.trim() ? token.trim() : "";

    const probe = await probeBeacon(baseUrl, effectiveToken || getConfiguredNodeToken(), 3500);
    if (!probe.ok) {
      return { ok: false, error: probe.error || `Could not reach LAN node at ${baseUrl}` };
    }

    const beacon = probe.data || {};
    const resolvedNodeId = String(beacon.nodeId || makeDeterministicNodeId(cleanHost, cleanPort));
    if (resolvedNodeId === nodeId) {
      return { ok: false, error: "Cannot connect a Harness Hub instance to itself" };
    }

    // If node has token enforcement enabled, also verify /api/node/info access when reachable
    const verifyToken = effectiveToken || getConfiguredNodeToken();
    try {
      const infoRes = await fetch(`${baseUrl}/api/node/info`, {
        method: "GET",
        headers: verifyToken ? { Authorization: `Bearer ${verifyToken}` } : {},
        signal: AbortSignal.timeout(2500)
      });
      if (infoRes.status === 401 || infoRes.status === 403) {
        return { ok: false, error: "Node requires a matching optional HARNESS_HUB_NODE_TOKEN" };
      }
    } catch {
      // Allow connection when only beacon is reachable (e.g. peer in hub mode)
    }

    const record = {
      nodeId: resolvedNodeId,
      name: String(name || beacon.name || `${cleanHost}:${cleanPort}`).trim().slice(0, 80),
      host: cleanHost,
      port: cleanPort,
      scheme: safeScheme,
      baseUrl,
      os: String(beacon.os || "unknown"),
      proto: Number(beacon.proto) || 1,
      harnesses: Array.isArray(beacon.harnesses) ? beacon.harnesses.map(String) : [],
      apps: Array.isArray(beacon.apps) ? beacon.apps.map(String) : [],
      token: effectiveToken || undefined,
      connected: true,
      online: true,
      lastSeenMs: Date.now(),
      source: source === "mdns" ? "mdns" : "manual"
    };

    savedNodes.set(resolvedNodeId, record);
    await persistSavedNodes();
    return { ok: true, node: toPublicPeer(record) };
  };

  const addManualNode = async ({ url, name, token } = {}) => {
    if (!url || typeof url !== "string") {
      return { ok: false, error: "LAN node URL is required" };
    }
    let parsed;
    try {
      const normalized = /^https?:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;
      parsed = new URL(normalized);
    } catch {
      return { ok: false, error: "Invalid LAN node URL" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: "Only http:// and https:// LAN node URLs are supported" };
    }
    const scheme = parsed.protocol === "https:" ? "https" : "http";
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : (scheme === "https" ? 443 : 18788);
    return connectLanNode({
      host: parsed.hostname,
      port,
      scheme,
      name,
      token,
      source: "manual"
    });
  };

  const removeLanNode = async (targetNodeId) => {
    const id = String(targetNodeId || "").trim();
    if (!id) return { ok: false };
    const hadSaved = savedNodes.delete(id);
    const hadMdns = mdnsPeers.delete(id);
    if (hadSaved) {
      await persistSavedNodes();
    }
    return { ok: Boolean(hadSaved || hadMdns) };
  };

  const mdnsProbeInFlight = new Set();

  const verifyMdnsPeerHttp = async (targetNodeId) => {
    if (mdnsProbeInFlight.has(targetNodeId)) return;
    const rec = mdnsPeers.get(targetNodeId);
    if (!rec) return;
    mdnsProbeInFlight.add(targetNodeId);
    try {
      const saved = savedNodes.get(targetNodeId);
      const token = saved?.token || rec.token || getConfiguredNodeToken();
      const res = await probeBeacon(rec.baseUrl, token, 1200);
      const current = mdnsPeers.get(targetNodeId);
      if (!current) return;
      const wasOnline = Boolean(current.online);
      current.lastProbeMs = Date.now();
      if (res.ok && res.data) {
        current.online = true;
        current.httpVerified = true;
        current.lastSeenMs = Date.now();
        if (res.data.mode) current.mode = String(res.data.mode);
        if (res.data.name) current.name = String(res.data.name);
        if (res.data.os) current.os = String(res.data.os);
        if (Array.isArray(res.data.harnesses)) current.harnesses = res.data.harnesses.map(String);
        if (Array.isArray(res.data.apps)) current.apps = res.data.apps.map(String);
        if (saved) {
          saved.online = true;
          saved.lastSeenMs = current.lastSeenMs;
          if (current.mode) saved.mode = current.mode;
        }
      } else {
        current.online = false;
        current.httpVerified = false;
        if (saved && saved.source === "mdns") saved.online = false;
      }
      if (wasOnline !== Boolean(current.online) && typeof config.onAsyncChange === "function") {
        try { config.onAsyncChange(); } catch {}
      }
    } finally {
      mdnsProbeInFlight.delete(targetNodeId);
    }
  };

  const upsertMdnsPeer = (peer) => {
    if (!peer || !peer.nodeId || peer.nodeId === nodeId) return false;
    const now = Date.now();
    const baseUrl = formatBaseUrl("http", peer.host, peer.port);
    const prev = mdnsPeers.get(peer.nodeId);
    const sameEndpoint = Boolean(prev && prev.host === peer.host && prev.port === peer.port);
    const verifiedOnline = Boolean(sameEndpoint && prev?.httpVerified && prev?.online);
    const next = {
      nodeId: peer.nodeId,
      name: peer.name || peer.nodeId,
      host: peer.host,
      port: peer.port,
      scheme: "http",
      baseUrl,
      mode: peer.mode || prev?.mode || undefined,
      os: peer.os || "unknown",
      proto: Number(peer.proto) || 1,
      harnesses: Array.isArray(peer.harnesses) ? [...peer.harnesses] : [],
      apps: Array.isArray(peer.apps) ? [...peer.apps] : [],
      connected: true,
      online: verifiedOnline,
      httpVerified: verifiedOnline,
      lastProbeMs: sameEndpoint ? (prev?.lastProbeMs || 0) : 0,
      lastSeenMs: peer.lastSeenMs || now,
      source: "mdns"
    };
    mdnsPeers.set(peer.nodeId, next);

    // Keep saved manual override updated if same nodeId is also seen via mDNS
    const saved = savedNodes.get(peer.nodeId);
    if (saved) {
      saved.host = next.host;
      saved.port = next.port;
      saved.baseUrl = formatBaseUrl(saved.scheme, next.host, next.port);
      if (next.mode) saved.mode = next.mode;
      saved.os = next.os;
      saved.harnesses = next.harnesses;
      saved.apps = next.apps;
      if (verifiedOnline) saved.online = true;
      saved.lastSeenMs = next.lastSeenMs;
    }

    // Verify HTTP reachability in background before marking mDNS peer online
    if (!verifiedOnline && now - (next.lastProbeMs || 0) >= 15_000) {
      void verifyMdnsPeerHttp(peer.nodeId);
    }

    return !prev
      || prev.host !== next.host
      || prev.port !== next.port
      || prev.name !== next.name
      || prev.mode !== next.mode
      || prev.online !== next.online
      || prev.harnesses.join(",") !== next.harnesses.join(",")
      || prev.apps.join(",") !== next.apps.join(",");
  };

  const markMdnsPeerOffline = (targetNodeId) => {
    const existing = mdnsPeers.get(targetNodeId);
    if (!existing) return false;
    existing.online = false;
    existing.httpVerified = false;
    const saved = savedNodes.get(targetNodeId);
    if (saved) saved.online = false;
    return true;
  };

  const refreshNodesHealth = async () => {
    const allIds = new Set([...savedNodes.keys(), ...mdnsPeers.keys()]);
    await Promise.all(
      Array.from(allIds).map(async (id) => {
        const saved = savedNodes.get(id);
        const mdnsRec = mdnsPeers.get(id);
        const rec = saved || mdnsRec;
        if (!rec) return;
        const token = rec.token || getConfiguredNodeToken();
        const res = await probeBeacon(rec.baseUrl, token, 1200);
        const probedAt = Date.now();
        if (res.ok && res.data) {
          for (const target of [saved, mdnsRec].filter(Boolean)) {
            target.online = true;
            target.httpVerified = true;
            target.lastProbeMs = probedAt;
            target.lastSeenMs = probedAt;
            if (res.data.mode) target.mode = String(res.data.mode);
            if (res.data.name) target.name = String(res.data.name);
            if (res.data.os) target.os = String(res.data.os);
            if (Array.isArray(res.data.harnesses)) target.harnesses = res.data.harnesses.map(String);
            if (Array.isArray(res.data.apps)) target.apps = res.data.apps.map(String);
          }
        } else {
          for (const target of [saved, mdnsRec].filter(Boolean)) {
            target.online = false;
            target.httpVerified = false;
            target.lastProbeMs = probedAt;
          }
        }
      })
    );
  };

  const getLanPeers = () => {
    const now = Date.now();
    const merged = new Map();
    for (const rec of mdnsPeers.values()) {
      if (rec.nodeId === nodeId) continue;
      merged.set(rec.nodeId, toPublicPeer(rec, now));
    }
    for (const rec of savedNodes.values()) {
      if (rec.nodeId === nodeId) continue;
      merged.set(rec.nodeId, toPublicPeer(rec, now));
    }
    return Array.from(merged.values()).sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.lastSeenMs || 0) - (a.lastSeenMs || 0);
    });
  };

  const getLanNodeSecret = (targetNodeId) => {
    const rec = savedNodes.get(targetNodeId) || mdnsPeers.get(targetNodeId);
    if (!rec) return null;
    const fallbackToken = getConfiguredNodeToken();
    return {
      ...rec,
      token: rec.token || fallbackToken || undefined
    };
  };

  const verifyNodeAccess = (reqOrToken) => {
    const expected = getConfiguredNodeToken();
    if (!expected) {
      // Open trusted-LAN default when HARNESS_HUB_NODE_TOKEN is not explicitly set
      return true;
    }
    const candidate = extractBearerFromReq(reqOrToken);
    return timingSafeTokenMatch(expected, candidate);
  };

  return {
    init,
    get nodeId() {
      return nodeId;
    },
    connectLanNode,
    addManualNode,
    removeLanNode,
    upsertMdnsPeer,
    markMdnsPeerOffline,
    refreshNodesHealth,
    getLanPeers,
    getConnectedNodes: getLanPeers,
    getLanNodeSecret,
    verifyNodeAccess,
    verifyNodeBearer: verifyNodeAccess
  };
}

