import path from "node:path";
import { assertPathUnderRoots, safeSessionId } from "../lib/security.mjs";
import { matchesSessionWorkspace } from "../lib/session-workspace.mjs";
import { acceptsInputImages } from "../lib/input-images.mjs";
import { createAntigravityDesktopCatalog } from "../lib/antigravity-desktop.mjs";
import { createAntigravityAdapter } from "./antigravity.mjs";
import { createClaudeAdapter } from "./claude.mjs";
import { createCodexAdapter } from "./codex.mjs";
import { createCopilotAdapter } from "./copilot.mjs";
import { createDemoAdapter } from "./demo.mjs";
import { createGeminiAdapter } from "./gemini.mjs";
import { createMuseAdapter } from "./muse.mjs";
import { createOllamaAdapter } from "./ollama.mjs";
import { createOpenClawAdapter } from "./openclaw.mjs";
import {
  createRemoteNodeAdapter,
  formatRemoteHarnessId,
  parseRemoteHarnessId
} from "./remote-node.mjs";

export { formatRemoteHarnessId, parseRemoteHarnessId };

export function createAdapterRegistry({ config = {}, discovery, interactions } = {}) {
  const localAdapters = new Map();
  const executionConfig = config.dataDir && config.allowedRoots?.length
    ? { ...config, allowedRoots: [...config.allowedRoots, path.join(config.dataDir, "assistant-workspace")] }
    : config;
  // Node endpoints need an explicit token before they can attach to desktop-owned sessions.
  const nativeConfig = config.mode === "node" && !config.nodeToken
    ? { ...executionConfig, codexAppServerUrl: "", claudeNativeAttach: false }
    : executionConfig;
  const enableAntigravity = config.antigravityNative && !config.demo && config.mode !== "node";
  const listAntigravityModels = config.antigravityQuota && !config.demo && !enableAntigravity
    ? createAntigravityDesktopCatalog()
    : null;

  const demoAdapter = createDemoAdapter({ config, enabled: Boolean(config.demo) });
  const codexAdapter = createCodexAdapter({ config: nativeConfig, discovery, interactions });
  const claudeAdapter = createClaudeAdapter({ config: nativeConfig, discovery, interactions });
  const copilotAdapter = createCopilotAdapter({ config: executionConfig, discovery, interactions });
  const geminiAdapter = createGeminiAdapter({ config: executionConfig, discovery, interactions });
  const openclawAdapter = createOpenClawAdapter({ config: executionConfig, discovery, interactions });
  const ollamaAdapter = createOllamaAdapter({ config: executionConfig, discovery, interactions });

  if (config.demo) {
    localAdapters.set("demo", demoAdapter);
  }
  localAdapters.set("codex", codexAdapter);
  localAdapters.set("claude", claudeAdapter);
  localAdapters.set("copilot", copilotAdapter);
  localAdapters.set("gemini", geminiAdapter);
  localAdapters.set("openclaw", openclawAdapter);
  localAdapters.set("ollama", ollamaAdapter);
  if (enableAntigravity) {
    localAdapters.set("antigravity", createAntigravityAdapter({ config: executionConfig, discovery, interactions }));
  }
  if (!config.demo && config.mode !== "node") {
    localAdapters.set("muse", createMuseAdapter({ config: executionConfig, discovery, interactions }));
  }
  if (!config.demo) {
    localAdapters.set("demo", demoAdapter);
  }

  const remoteAdapterCache = new Map();
  const activeRuns = new Map();
  let observerOptions = null;

  const syncRemoteAdapters = () => {
    const peers = discovery?.getConnectedNodes?.() || [];
    const activeIds = new Set();

    for (const peer of peers) {
      if (!peer || !peer.nodeId) continue;
      if (peer.mode === "hub") continue;
      const advertised = Array.isArray(peer.harnesses) && peer.harnesses.length > 0
        ? peer.harnesses
        : [];
      const harnesses = config.demo ? (advertised.includes("demo") ? ["demo"] : []) : advertised;
      for (const remoteHarness of harnesses) {
        const id = formatRemoteHarnessId(peer.nodeId, remoteHarness);
        activeIds.add(id);
        if (!remoteAdapterCache.has(id)) {
          const remoteAdapter = createRemoteNodeAdapter({
            node: peer,
            remoteHarness,
            discovery,
            interactions,
          });
          remoteAdapterCache.set(id, remoteAdapter);
          if (observerOptions && typeof remoteAdapter.startObserver === "function") {
            try {
              remoteAdapter.startObserver(observerOptions);
            } catch {}
          }
        }
      }
    }

    for (const [id, remoteAdapter] of remoteAdapterCache.entries()) {
      if (!activeIds.has(id)) {
        try {
          remoteAdapter?.stopObserver?.();
        } catch {}
        remoteAdapterCache.delete(id);
      }
    }
    return remoteAdapterCache;
  };

  const getAdapter = (harnessId) => {
    if (!harnessId || typeof harnessId !== "string") return null;
    const key = harnessId.trim().toLowerCase();
    if (config.demo && key !== "demo" && parseRemoteHarnessId(key)?.remoteHarness !== "demo") return null;
    if (localAdapters.has(key)) {
      return localAdapters.get(key);
    }
    syncRemoteAdapters();
    if (remoteAdapterCache.has(key)) {
      return remoteAdapterCache.get(key);
    }
    const parsed = parseRemoteHarnessId(key);
    if (parsed) {
      const canonical = formatRemoteHarnessId(parsed.nodeId, parsed.remoteHarness);
      if (remoteAdapterCache.has(canonical)) {
        return remoteAdapterCache.get(canonical);
      }
      const peer = discovery?.getConnectedNodes?.()?.find(
        (p) => p.nodeId.toLowerCase() === parsed.nodeId.toLowerCase()
      );
      if (peer) {
        const adapter = createRemoteNodeAdapter({
          node: peer,
          remoteHarness: parsed.remoteHarness,
          discovery,
          interactions,
        });
        remoteAdapterCache.set(adapter.id, adapter);
        if (observerOptions && typeof adapter.startObserver === "function") {
          try {
            adapter.startObserver(observerOptions);
          } catch {}
        }
        return adapter;
      }
    }
    return null;
  };

  const listAdapters = () => {
    syncRemoteAdapters();
    const descriptors = [];
    for (const adapter of localAdapters.values()) {
      const desc = adapter.getDescriptor();
      if (desc.id === "demo" && !config.demo) continue;
      if (config.demo && desc.id !== "demo") {
        descriptors.push({
          id: desc.id, name: desc.name, category: desc.category, icon: desc.icon,
          available: false, running: false, remote: false,
          safeModes: desc.safeModes || [], defaultMode: desc.defaultMode,
          supportsStreaming: desc.supportsStreaming, supportsSessions: desc.supportsSessions,
          supportsImageInput: false,
        });
        continue;
      }
      descriptors.push({ ...desc, supportsImageInput: acceptsInputImages(adapter) });
    }
    for (const remote of remoteAdapterCache.values()) {
      descriptors.push({ ...remote.getDescriptor(), supportsImageInput: false });
    }
    return descriptors;
  };

  const modelsInFlight = new Map();

  const listModels = async (harnessId) => {
    const flightKey = harnessId ? String(harnessId) : "__all__";
    const inflight = modelsInFlight.get(flightKey);
    if (inflight) return inflight;
    const task = (async () => {
      if (harnessId) {
        if (harnessId === "antigravity" && listAntigravityModels) {
          return { antigravity: await listAntigravityModels() };
        }
        const adapter = getAdapter(harnessId);
        if (!adapter) return {};
        const models = await adapter.listModels().catch(() => []);
        return { [adapter.id]: models };
      }

      syncRemoteAdapters();
      const targets = [];
      for (const adapter of localAdapters.values()) {
        if (adapter.id === "demo" && !config.demo) continue;
        if (config.demo && adapter.id !== "demo") continue;
        targets.push(adapter);
      }
      for (const remote of remoteAdapterCache.values()) {
        if (remote.getDescriptor().available) {
          targets.push(remote);
        }
      }

      const queries = targets.map(async (adapter) => [adapter.id, await adapter.listModels()]);
      if (listAntigravityModels) {
        queries.push(listAntigravityModels().then((models) => ["antigravity", models]));
      }
      const settled = await Promise.allSettled(queries);
      const result = {};
      for (const item of settled) {
        if (item.status === "fulfilled") {
          const [id, models] = item.value;
          result[id] = Array.isArray(models) ? models : [];
        }
      }
      return result;
    })().finally(() => {
      if (modelsInFlight.get(flightKey) === task) {
        modelsInFlight.delete(flightKey);
      }
    });
    modelsInFlight.set(flightKey, task);
    return task;
  };

  const listSessions = async ({ harness = "all", search = "", cwd = "", limit = 80 } = {}) => {
    const maxLimit = Math.max(1, Math.min(500, Number(limit) || 80));
    const adapterQuery = { search, limit: cwd ? 500 : maxLimit };
    const matchesWorkspace = (session) => !cwd || matchesSessionWorkspace(session, cwd);
    if (harness && harness !== "all") {
      const adapter = getAdapter(harness);
      if (!adapter) return [];
      const sessions = await adapter.listSessions(adapterQuery).catch(() => []);
      return sessions.filter(matchesWorkspace).slice(0, maxLimit);
    }

    syncRemoteAdapters();
    const targets = [];
    for (const adapter of localAdapters.values()) {
      if (adapter.id === "demo" && !config.demo) continue;
      if (config.demo && adapter.id !== "demo") continue;
      targets.push(adapter);
    }
    for (const remote of remoteAdapterCache.values()) {
      if (remote.getDescriptor().available) {
        targets.push(remote);
      }
    }

    const settled = await Promise.allSettled(
      targets.map((adapter) => adapter.listSessions(adapterQuery))
    );

    const merged = [];
    for (const item of settled) {
      if (item.status === "fulfilled" && Array.isArray(item.value)) {
        merged.push(...item.value.filter(matchesWorkspace));
      }
    }
    merged.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    return merged.slice(0, maxLimit);
  };

  const getSessionDetail = async (harness, sessionId, opts = {}) => {
    const adapter = getAdapter(harness);
    if (!adapter) {
      const err = new Error(`Unknown harness adapter: ${harness}`);
      err.statusCode = 404;
      throw err;
    }
    const cleanId = safeSessionId(sessionId);
    const detail = await adapter.getSessionDetail(cleanId, opts);
    return {
      session: detail.session,
      messages: Array.isArray(detail.messages) ? detail.messages : [],
      ...(Number.isFinite(detail.totalMessageCount) ? { totalMessageCount: detail.totalMessageCount } : {}),
      ...(typeof detail.hasMoreMessages === "boolean" ? { hasMoreMessages: detail.hasMoreMessages } : {}),
      artifacts: Array.isArray(detail.artifacts) ? detail.artifacts : [],
      canReply: Boolean(detail.canReply ?? true),
      ...(detail.supportsSteer !== undefined ? { supportsSteer: detail.supportsSteer === true } : {}),
      activeTurnId: detail.activeTurnId || null,
      ...(opts.includeNativeMessages && Array.isArray(detail.nativeMessages) ? { nativeMessages: detail.nativeMessages } : {}),
      ...(opts.includeNativeMessages && Number.isFinite(detail.nativeInterruptedAtMs) ? {
        nativeInterruptedAtMs: detail.nativeInterruptedAtMs,
      } : {}),
      ...(detail.externalTurn ? {
        externalTurn: true,
        canSteer: detail.canSteer === true,
        ...(detail.canInterrupt ? { canInterrupt: true } : {}),
      } : {
        ...(detail.canSteer !== undefined ? { canSteer: detail.canSteer === true } : {}),
        ...(detail.canInterrupt ? { canInterrupt: true } : {}),
      }),
      ...(detail.desktopRegistered !== undefined ? { desktopRegistered: detail.desktopRegistered === true } : {}),
      ...(detail.desktopLiveBridge !== undefined ? { desktopLiveBridge: detail.desktopLiveBridge === true } : {}),
      ...(detail.terminalTurnId ? {
        terminalTurnId: detail.terminalTurnId,
        terminalTurnStatus: detail.terminalTurnStatus,
        terminalTurnEndedAtMs: detail.terminalTurnEndedAtMs,
        ...(typeof detail.terminalError === "string" && detail.terminalError ? { terminalError: detail.terminalError } : {}),
      } : {}),
    };
  };

  const startTurn = async (harness, params = {}) => {
    const adapter = getAdapter(harness);
    if (!adapter) {
      const err = new Error(`Unknown harness adapter: ${harness}`);
      err.statusCode = 404;
      throw err;
    }

    let safeCwd = params.cwd;
    const allowedCwdRoots =
      Array.isArray(executionConfig.allowedRoots) && executionConfig.allowedRoots.length > 0
        ? executionConfig.allowedRoots
        : config.workspaces;
    if (
      safeCwd &&
      !(adapter.id === "copilot" && safeCwd === "__general__") &&
      !(adapter.id === "muse" && safeCwd === "__none__") &&
      !adapter.getDescriptor().remote &&
      adapter.id !== "demo" &&
      Array.isArray(allowedCwdRoots) &&
      allowedCwdRoots.length > 0
    ) {
      safeCwd = assertPathUnderRoots(safeCwd, allowedCwdRoots);
    }

    const runId = params.runId || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    activeRuns.set(runId, { adapter, harness: adapter.id, sessionId: params.sessionId || null });

    try {
      const res = await adapter.startTurn({
        ...params,
        runId,
        cwd: safeCwd
      });
      return res;
    } finally {
      activeRuns.delete(runId);
    }
  };

  const interruptTurn = async (harnessOrRunId, params = {}) => {
    let harness = harnessOrRunId;
    let payload = params;
    if (harnessOrRunId && typeof harnessOrRunId === "object") {
      payload = harnessOrRunId;
      harness = payload.harness;
    }
    const runId = payload?.runId;
    if (runId && activeRuns.has(runId)) {
      const entry = activeRuns.get(runId);
      return entry.adapter.interruptTurn({ ...payload, runId });
    }
    if (harness) {
      const adapter = getAdapter(harness);
      if (adapter) {
        return adapter.interruptTurn(payload);
      }
      // Also allow passing runId as first argument if caller omits harness
      if (activeRuns.has(harness)) {
        const entry = activeRuns.get(harness);
        return entry.adapter.interruptTurn({ ...payload, runId: harness });
      }
    }
    return { ok: false };
  };

  const deleteSession = async (harness, sessionId) => {
    const adapter = getAdapter(harness);
    if (!adapter) {
      return { ok: false };
    }
    const cleanId = safeSessionId(sessionId);
    return adapter.deleteSession(cleanId);
  };

  const watchSession = (harness, sessionId, notify) => {
    const adapter = getAdapter(harness);
    return adapter?.watchSession?.(safeSessionId(sessionId), notify) || (() => {});
  };

  const steerTurn = async (harness, params) => {
    const adapter = getAdapter(harness);
    if (!adapter?.steerTurn) {
      throw Object.assign(new Error("This harness cannot steer an active turn"), { statusCode: 409 });
    }
    return adapter.steerTurn({
      ...params,
      sessionId: safeSessionId(params.sessionId),
      expectedTurnId: harness === "antigravity" && params.expectedTurnId === undefined
        ? undefined : safeSessionId(params.expectedTurnId),
    });
  };

  const renameSession = async (harness, sessionId, title) => {
    const adapter = getAdapter(harness);
    if (!adapter?.renameSession) return { ok: false, unsupported: true };
    return adapter.renameSession(safeSessionId(sessionId), title);
  };

  const respondToInteraction = async (harness, params = {}) => {
    const adapter = getAdapter(harness);
    if (!adapter?.respondToInteraction) {
      return { ok: false, unsupported: true, statusCode: 501, error: "This harness adapter does not support interactive replies" };
    }
    return adapter.respondToInteraction(params);
  };

  const isSessionIdle = async (harness, sessionId, opts = {}) => {
    const adapter = getAdapter(harness);
    if (typeof adapter?.isSessionActuallyIdle === "function") {
      return adapter.isSessionActuallyIdle(sessionId, opts);
    }
    if (typeof adapter?.isSessionIdle === "function") {
      return adapter.isSessionIdle(sessionId, opts);
    }
    return null;
  };

  const startObservers = (opts = {}) => {
    observerOptions = opts;
    for (const adapter of localAdapters.values()) {
      if (adapter.id === "demo" && !config.demo) continue;
      if (config.demo && adapter.id !== "demo") continue;
      try {
        adapter.startObserver?.(opts);
      } catch {}
    }
    syncRemoteAdapters();
    for (const remote of remoteAdapterCache.values()) {
      try {
        remote.startObserver?.(opts);
      } catch {}
    }
  };

  const syncRemoteObservers = () => {
    syncRemoteAdapters();
  };

  const pollRemoteInteractions = async (harnessFilter = "") => {
    syncRemoteAdapters();
    const target = String(harnessFilter || "").trim().toLowerCase();
    const tasks = [];
    for (const [id, remote] of remoteAdapterCache.entries()) {
      if (target && id.toLowerCase() !== target) continue;
      if (typeof remote?.pollPendingInteractions === "function") {
        tasks.push(remote.pollPendingInteractions().catch(() => []));
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
  };

  const stopObservers = () => {
    observerOptions = null;
    for (const adapter of localAdapters.values()) {
      try {
        adapter.stopObserver?.();
      } catch {}
    }
    for (const remote of remoteAdapterCache.values()) {
      try {
        remote.stopObserver?.();
      } catch {}
    }
  };

  const hasActiveRun = (runId) => {
    if (!runId) return false;
    const entry = activeRuns.get(runId);
    if (!entry) return false;
    if (typeof entry.adapter?.hasActiveRun === "function") {
      return Boolean(entry.adapter.hasActiveRun(runId));
    }
    return true;
  };

  const isSubprocessRun = (runId, harness = "") => {
    const entry = runId ? activeRuns.get(runId) : null;
    const adapter = entry?.adapter || (harness ? getAdapter(harness) : null);
    if (typeof adapter?.isSubprocessRun === "function") {
      return Boolean(adapter.isSubprocessRun(runId));
    }
    const hid = String(adapter?.id || harness || "").toLowerCase();
    return hid === "copilot" || hid === "openclaw" || hid === "claude" || hid === "gemini";
  };

  return {
    listAdapters,
    getAdapter,
    hasActiveRun,
    isSubprocessRun,
    listModels,
    listSessions,
    getSessionDetail,
    watchSession,
    steerTurn,
    renameSession,
    respondToInteraction,
    isSessionIdle,
    startObservers,
    syncRemoteObservers,
    pollRemoteInteractions,
    stopObservers,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

