import fs from "node:fs";
import path from "node:path";

let tmpWriteSeq = 0;

function isConcreteSessionId(sessionId) {
  const s = String(sessionId || "").trim();
  return Boolean(s && !s.startsWith("pending") && !s.endsWith("__pending"));
}

function cloneEntry(entry) {
  return entry && typeof entry === "object" ? { ...entry } : null;
}

export function createInFlightRunJournal({ filePath = "" } = {}) {
  const resolvedPath = filePath ? path.resolve(filePath) : "";
  const entries = new Map();
  const startupMap = new Map();

  if (resolvedPath) {
    try {
      if (fs.existsSync(resolvedPath)) {
        const parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
        const rawRuns = parsed?.runs && typeof parsed.runs === "object" ? Object.values(parsed.runs) : [];
        for (const item of rawRuns) {
          if (!item || typeof item !== "object" || !item.runId || !item.harness) continue;
          const clean = cloneEntry(item);
          entries.set(String(clean.runId), clean);
          startupMap.set(String(clean.runId), cloneEntry(clean));
        }
      }
    } catch {
      // Corrupted or unreadable journal should never block server startup.
    }
  }

  function flushSync() {
    if (!resolvedPath) return;
    try {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
      const payload = {
        version: 1,
        updatedAtMs: Date.now(),
        runs: Object.fromEntries(entries.entries()),
      };
      const tmpPath = `${resolvedPath}.tmp.${process.pid}.${++tmpWriteSeq}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmpPath, resolvedPath);
    } catch {
      // Best-effort persistence on read-only/ephemeral filesystems.
    }
  }

  function deduplicateSameSession(keepRunId, harness, sessionId, sessionKey = "") {
    if (!harness || (!isConcreteSessionId(sessionId) && !sessionKey)) return;
    for (const [rid, existing] of Array.from(entries.entries())) {
      if (rid === keepRunId || existing.harness !== harness) continue;
      const sameId = isConcreteSessionId(sessionId) && existing.sessionId === sessionId;
      const sameKey = Boolean(sessionKey && existing.sessionKey && existing.sessionKey === sessionKey);
      if (sameId || sameKey) {
        entries.delete(rid);
        startupMap.delete(rid);
      }
    }
  }

  function upsert(raw) {
    if (!raw || typeof raw !== "object" || !raw.runId || !raw.harness) return null;
    const runId = String(raw.runId);
    const prev = entries.get(runId) || {};
    const next = {
      ...prev,
      ...raw,
      runId,
      harness: String(raw.harness),
      updatedAtMs: Date.now(),
    };
    deduplicateSameSession(runId, next.harness, next.sessionId, next.sessionKey);
    entries.set(runId, next);
    flushSync();
    return cloneEntry(next);
  }

  function patch(runId, updates = {}) {
    const key = String(runId || "");
    if (!key || !entries.has(key)) return null;
    const prev = entries.get(key);
    const next = {
      ...prev,
      ...updates,
      runId: key,
      updatedAtMs: Date.now(),
    };
    deduplicateSameSession(key, next.harness, next.sessionId, next.sessionKey);
    entries.set(key, next);
    if (startupMap.has(key)) {
      startupMap.set(key, cloneEntry(next));
    }
    flushSync();
    return cloneEntry(next);
  }

  function markBridgeRestart(runIds = [], shutdownAtMs = Date.now(), extraEntries = []) {
    let dirty = false;
    for (const extra of Array.isArray(extraEntries) ? extraEntries : []) {
      if (!extra || !extra.runId || !extra.harness) continue;
      const rid = String(extra.runId);
      const prev = entries.get(rid) || {};
      const next = {
        ...prev,
        ...extra,
        runId: rid,
        harness: String(extra.harness),
        isSubprocess: true,
        bridgeRestartInterruptedAtMs: shutdownAtMs,
        updatedAtMs: shutdownAtMs,
      };
      deduplicateSameSession(rid, next.harness, next.sessionId, next.sessionKey);
      entries.set(rid, next);
      dirty = true;
    }
    for (const rawId of Array.isArray(runIds) ? runIds : []) {
      const rid = String(rawId || "");
      if (!rid || !entries.has(rid)) continue;
      const prev = entries.get(rid);
      entries.set(rid, {
        ...prev,
        isSubprocess: true,
        bridgeRestartInterruptedAtMs: shutdownAtMs,
        updatedAtMs: shutdownAtMs,
      });
      dirty = true;
    }
    if (dirty) flushSync();
  }

  function remove(runId) {
    const key = String(runId || "");
    if (!key) return false;
    const hadEntry = entries.delete(key);
    const hadStartup = startupMap.delete(key);
    if (hadEntry) flushSync();
    return hadEntry || hadStartup;
  }

  function removeBySession(harness, sessionId = "", sessionKey = "") {
    if (!harness || (!sessionId && !sessionKey)) return false;
    let dirty = false;
    for (const [rid, item] of Array.from(entries.entries())) {
      if (item.harness !== harness) continue;
      if ((sessionId && item.sessionId === sessionId) || (sessionKey && item.sessionKey === sessionKey)) {
        entries.delete(rid);
        startupMap.delete(rid);
        dirty = true;
      }
    }
    for (const [rid, item] of Array.from(startupMap.entries())) {
      if (item.harness !== harness) continue;
      if ((sessionId && item.sessionId === sessionId) || (sessionKey && item.sessionKey === sessionKey)) {
        startupMap.delete(rid);
      }
    }
    if (dirty) flushSync();
    return dirty;
  }

  function get(runId) {
    const item = entries.get(String(runId || ""));
    return cloneEntry(item);
  }

  function findBySession(harness, sessionId = "", sessionKey = "") {
    if (!harness || (!sessionId && !sessionKey)) return null;
    for (const item of entries.values()) {
      if (item.harness !== harness) continue;
      if ((sessionId && item.sessionId === sessionId) || (sessionKey && item.sessionKey === sessionKey)) {
        return cloneEntry(item);
      }
    }
    return null;
  }

  function getStartupEntries() {
    return Array.from(startupMap.values()).map(cloneEntry).filter(Boolean);
  }

  function consumeStartupEntry(runId) {
    const key = String(runId || "");
    if (!key) return false;
    const hadStartup = startupMap.delete(key);
    const hadEntry = entries.delete(key);
    if (hadEntry) flushSync();
    return hadStartup || hadEntry;
  }

  function list() {
    return Array.from(entries.values()).map(cloneEntry).filter(Boolean);
  }

  return {
    filePath: resolvedPath,
    upsert,
    patch,
    markBridgeRestart,
    remove,
    removeBySession,
    get,
    findBySession,
    getStartupEntries,
    consumeStartupEntry,
    list,
    flushSync,
  };
}
