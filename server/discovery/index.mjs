import os from "node:os";
import path from "node:path";
import {
  buildContextHandoff,
  deleteCustomAppFromDisk,
  discoverApps,
  loadCustomApps,
  saveCustomAppToDisk
} from "./apps.mjs";
import { createLanRegistry, getLanUrls } from "./lan.mjs";
import { discoverLocalHarnesses } from "./local.mjs";
import { createMdnsService, pickPrimaryLanIpv4 } from "./mdns.mjs";

const CACHE_TTL_MS = 15_000;

export function createDiscoveryService(config = {}) {
  const stateDir = config.stateDir || config.dataDir || path.join(os.homedir(), ".harness-hub");
  const getPort = () => {
    const p = Number(config.port);
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 18788;
  };
  const mode = config.mode === "node" ? "node" : "hub";
  const demo = config.demo === true;
  const localOnly = config.localOnly === true || demo;
  const manualAllowed = !config.localOnly;
  const instanceName = demo ? "studio-hub" : String(config.instanceName || config.name || os.hostname()).trim() || "harness-hub";
  const mdnsEnabled = !demo && config.mdns !== false && config.noMdns !== true;

  const listeners = new Set();
  const lan = createLanRegistry({
    ...config,
    stateDir: demo ? path.join(stateDir, "demo-lan") : stateDir,
    onAsyncChange: () => emitChange(),
  });

  let initialized = false;
  let customApps = [];
  let localHarnesses = [];
  let apps = [];
  let lastScanMs = 0;
  let scannedAt = new Date().toISOString();
  let inFlightScan = null;
  let mdns = null;

  const buildHostInfo = () => ({
    hostname: demo ? "studio-hub" : os.hostname(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    lanUrls: localOnly ? [] : getLanUrls(getPort()),
    mode,
    instanceName,
    nodeId: lan.nodeId
  });

  const getBeacon = () => ({
    nodeId: lan.nodeId,
    name: instanceName,
    mode,
    os: process.platform,
    proto: 1,
    harnesses: localHarnesses.filter((h) => h.available).map((h) => h.id),
    apps: apps.filter((a) => a.installed || a.running).map((a) => a.id)
  });

  const getSnapshot = () => ({
    scannedAt,
    host: buildHostInfo(),
    localHarnesses: localHarnesses.map((h) => ({ ...h, models: [...(h.models || [])] })),
    apps: apps.map((a) => ({
      ...a,
      description: { ...(a.description || {}) },
      capabilities: [...(a.capabilities || [])]
    })),
    lanPeers: localOnly ? (demo && manualAllowed ? lan.getLanPeers().filter((peer) => peer.source === "manual") : []) : lan.getLanPeers(),
    mdns: mdns ? mdns.getStatus() : { enabled: mdnsEnabled, available: false, fallbackReason: null }
  });

  const emitChange = () => {
    if (listeners.size === 0) return;
    const snap = getSnapshot();
    for (const cb of listeners) {
      try {
        cb(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  };

  const ensureInit = async () => {
    if (initialized) return;
    initialized = true;
    if (demo) return;
    await lan.init();
    customApps = await loadCustomApps(stateDir);
  };

  const runScan = ({ fresh = false } = {}) => {
    if (inFlightScan) return inFlightScan;
    inFlightScan = (async () => {
      try {
        const [nextHarnesses, nextApps] = await Promise.all([
          demo ? Promise.resolve([{ id: "demo", name: "Demo Playground", available: true, running: true, models: ["demo-balanced"], source: "local" }]) : discoverLocalHarnesses(config, { fresh }),
          demo ? Promise.resolve([]) : discoverApps(config, customApps),
          localOnly ? Promise.resolve() : lan.refreshNodesHealth()
        ]);
        localHarnesses = nextHarnesses;
        apps = nextApps;
        lastScanMs = Date.now();
        scannedAt = new Date(lastScanMs).toISOString();
        if (mdns) {
          mdns.announce();
          if (fresh) mdns.browse();
        }
        const snap = getSnapshot();
        emitChange();
        return snap;
      } finally {
        inFlightScan = null;
      }
    })();
    return inFlightScan;
  };

  const discoverAll = async ({ fresh = false } = {}) => {
    await ensureInit();
    const now = Date.now();
    if (!fresh && lastScanMs > 0) {
      if (now - lastScanMs >= CACHE_TTL_MS && !inFlightScan) {
        void runScan({ fresh: false }).catch(() => {});
      }
      return getSnapshot();
    }
    return runScan({ fresh });
  };

  const start = async () => {
    await ensureInit();
    await discoverAll({ fresh: true });

    if (!mdns) {
      mdns = createMdnsService({
        enabled: mdnsEnabled,
        getAnnouncement: () => ({
          nodeId: lan.nodeId,
          name: instanceName,
          mode,
          os: process.platform,
          port: getPort(),
          proto: 1,
          host: pickPrimaryLanIpv4(),
          harnesses: localHarnesses.filter((h) => h.available).map((h) => h.id),
          apps: apps.filter((a) => a.installed || a.running).map((a) => a.id)
        }),
        onPeer: (peer) => {
          const changed = lan.upsertMdnsPeer(peer);
          if (changed) emitChange();
        },
        onPeerGoodbye: (peer) => {
          if (lan.markMdnsPeerOffline(peer.nodeId)) {
            emitChange();
          }
        }
      });
      await mdns.start();
    }
  };

  const stop = async () => {
    if (mdns) {
      const active = mdns;
      mdns = null;
      await active.stop();
    }
  };

  const connectLanNode = async (opts) => {
    if (localOnly && !(demo && manualAllowed)) return { ok: false, status: 403, error: "LAN nodes are disabled in local-only mode" };
    await ensureInit();
    if (demo) await lan.init();
    const res = await lan.connectLanNode(opts);
    if (res.ok) emitChange();
    return res;
  };

  const addManualNode = async (opts) => {
    if (localOnly && !(demo && manualAllowed)) return { ok: false, status: 403, error: "LAN nodes are disabled in local-only mode" };
    await ensureInit();
    if (demo) await lan.init();
    const res = await lan.addManualNode(opts);
    if (res.ok) emitChange();
    return res;
  };

  const removeLanNode = async (nodeId) => {
    await ensureInit();
    const res = await lan.removeLanNode(nodeId);
    if (res.ok) emitChange();
    return res;
  };

  const getCustomApps = () => customApps.map((a) => ({ ...a }));

  const saveCustomApp = async (appInput) => {
    await ensureInit();
    const { saved, all } = await saveCustomAppToDisk(stateDir, appInput);
    customApps = all;
    apps = await discoverApps(config, customApps);
    scannedAt = new Date().toISOString();
    emitChange();
    return saved;
  };

  const deleteCustomApp = async (id) => {
    await ensureInit();
    const { ok, all } = await deleteCustomAppFromDisk(stateDir, id);
    if (ok) {
      customApps = all;
      apps = await discoverApps(config, customApps);
      scannedAt = new Date().toISOString();
      emitChange();
    }
    return { ok };
  };

  const buildAppHandoff = (appId, context = {}) => {
    const app = apps.find((a) => a.id === appId) || customApps.find((a) => a.id === appId);
    return buildContextHandoff(app, context);
  };

  const onChange = (cb) => {
    if (typeof cb !== "function") return () => {};
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  };

  return {
    start,
    stop,
    discoverAll,
    getSnapshot,
    getBeacon,
    getConnectedNodes: () => localOnly ? (demo && manualAllowed ? lan.getConnectedNodes().filter((peer) => peer.source === "manual") : []) : lan.getConnectedNodes(),
    getLanNodes: () => localOnly ? (demo && manualAllowed ? lan.getLanPeers().filter((peer) => peer.source === "manual") : []) : lan.getLanPeers(),
    getLanNodeSecret: (nodeId) => lan.getLanNodeSecret(nodeId),
    connectLanNode,
    removeLanNode,
    addManualNode,
    verifyNodeAccess: (req) => lan.verifyNodeAccess(req),
    verifyNodeBearer: (token) => lan.verifyNodeBearer(token),
    getCustomApps,
    saveCustomApp,
    deleteCustomApp,
    buildAppHandoff,
    onChange
  };
}

