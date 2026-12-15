import crypto from "node:crypto";
import { watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  canonicalizeExistingPath,
  spawnCli,
  stripWinVerbatimPrefix,
  terminateChildProcessTree,
  writeFileAtomic
} from "../lib/platform.mjs";
import {
  assertPathUnderRoots,
  canUseFullAccess,
  safeSessionFilename,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import { COPILOT_IMAGE_ONLY_PROMPT } from "../lib/input-images.mjs";
import { createCopilotDesktopSteerer } from "../lib/copilot-desktop-steering.mjs";
import { hasDesktopSteerEndpoint } from "../../bin/copilot-desktop-steer.mjs";
import { createCliFlagProbe } from "../lib/native-cli-capabilities.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["read-only", "sandbox", "full"]);
const REASONING_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
function normalizeCopilotEffort(value) {
  const effort = String(value || "").trim().toLowerCase();
  return REASONING_EFFORTS.includes(effort) ? effort : "";
}
const MAX_EVENTS_BYTES = 1_500_000;
const MAX_INDEXED_SESSIONS = 300;
const PLAIN_STREAM_COPILOT_BINS = new Set();
const INDEXED_SESSION_COLUMNS = `s.id, s.cwd, s.repository, s.summary, s.created_at, s.updated_at,
  (SELECT substr(t.user_message, 1, 2000) FROM turns t WHERE t.session_id = s.id
    AND t.user_message != '' ORDER BY t.turn_index DESC LIMIT 1) AS last_user,
  (SELECT substr(t.assistant_response, 1, 2000) FROM turns t WHERE t.session_id = s.id
    AND t.assistant_response != '' ORDER BY t.turn_index DESC LIMIT 1) AS last_assistant`;

function nativeTimeMs(value, fallback = 0) {
  const text = String(value || "");
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text) ? text.replace(" ", "T") + "Z" : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function indexedSession(row, turns = []) {
  const sid = safeSessionId(row.id);
  const updatedAtMs = nativeTimeMs(row.updated_at);
  const createdAtMs = nativeTimeMs(row.created_at, updatedAtMs);
  const messages = [];
  for (const turn of turns) {
    for (const [role, content] of [["user", turn.user_message], ["assistant", turn.assistant_response]]) {
      const text = sanitizeMessageText(String(content || ""), { role }).trim();
      if (text) messages.push({ id: `copilot-${turn.turn_index}-${role}`, role, text, status: "completed", createdAtMs: nativeTimeMs(turn.timestamp, updatedAtMs) });
    }
  }
  const preview = sanitizeMessageText(String(row.last_assistant || row.last_user || row.summary || ""), { role: row.last_assistant ? "assistant" : "user" });
  return {
    session: {
      id: sid, nativeSessionId: sid, nativeClient: "copilot", nativeResumeMode: "after-turn", harness: "copilot",
      title: toPlainPreview(sanitizeMessageText(String(row.summary || row.last_user || row.repository || ""), { role: "user" }), 72) || `Copilot ${sid.slice(0, 12)}`,
      preview: toPlainPreview(preview, 140), cwd: stripWinVerbatimPrefix(String(row.cwd || "")),
      model: "", status: "idle", createdAtMs, updatedAtMs,
    },
    messages,
  };
}

async function hasShebang(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const buf = Buffer.alloc(2);
    const { bytesRead } = await handle.read(buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x23 && buf[1] === 0x21;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const OFFICIAL_COPILOT_MODELS = Object.freeze([
  { id: "claude-sonnet-4.5", label: "Claude Sonnet 4.5 (Copilot CLI)", provider: "github-copilot", default: true },
  { id: "gpt-5", label: "GPT-5 (Copilot CLI)", provider: "github-copilot" },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro (Copilot CLI)", provider: "github-copilot" },
  { id: "gpt-4.1", label: "GPT-4.1 (Copilot CLI)", provider: "github-copilot" }
]);

async function readBoundedText(filePath, maxBytes = MAX_EVENTS_BYTES) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const size = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - size);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const idx = text.indexOf("\n");
      if (idx >= 0) text = text.slice(idx + 1);
    }
    return text;
  } finally {
    await handle.close();
  }
}

function parseCopilotEvents(rawText, sessionId, stat) {
  const messages = [];
  let title = "";
  let cwd = "";
  let model = "claude-sonnet-4.5";
  let selectedModel = "";
  let reasoningEffort = "";
  let updatedAtMs = Math.floor(stat.mtimeMs || Date.now());
  let createdAtMs = Math.floor(stat.birthtimeMs || updatedAtMs);
  let desktopTurn = null;
  let interruptedAtMs = 0;
  let nativeInterruptedAtMs = 0;

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = evt.timestamp ? Date.parse(evt.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (ts < createdAtMs) createdAtMs = ts;
      if (ts > updatedAtMs) updatedAtMs = ts;
    }
    if (evt.data?.cwd) cwd = stripWinVerbatimPrefix(String(evt.data.cwd));
    if (evt.data?.model) model = String(evt.data.model);
    const data = evt.data || {};
    if (!data.parentToolCallId) {
      const promptId = evt.type === "user.message" && data.delivery !== "steering"
        ? data.interactionId || evt.id
        : evt.type === "assistant.turn_start" ? data.interactionId : "";
      if (promptId) {
        desktopTurn = { id: "desktop:" + promptId, endedAtMs: 0, interrupted: false };
        interruptedAtMs = 0;
        nativeInterruptedAtMs = 0;
      } else if (desktopTurn && (evt.type === "assistant.turn_end" || evt.type === "abort")) {
        desktopTurn.endedAtMs = Number.isFinite(ts) ? ts : updatedAtMs;
        desktopTurn.interrupted ||= evt.type === "abort";
        if (evt.type === "abort" && Number.isFinite(ts)) interruptedAtMs = ts;
      } else if (evt.type === "session.shutdown" && Number.isFinite(ts) && interruptedAtMs && ts >= interruptedAtMs) {
        nativeInterruptedAtMs = interruptedAtMs;
      }
    }
    if (evt.type === "session.start" || evt.type === "session.resume" ||
      (evt.type === "session.model_change" && evt.data?.source !== "agent")) {
      const nextModel = String(data.selectedModel || data.newModel || data.model || selectedModel);
      if (data.reasoningEffort !== undefined || nextModel !== selectedModel) {
        reasoningEffort = normalizeCopilotEffort(data.reasoningEffort);
      }
      selectedModel = nextModel;
    } else if (evt.type === "session.auto_mode_resolved" && (!selectedModel || selectedModel === "auto")) {
      selectedModel = String(evt.data?.chosenModel || selectedModel);
    }

    if (evt.type === "user.message" && evt.data?.content) {
      const text = sanitizeMessageText(String(evt.data.content), { role: "user" }).trim();
      if (!title) title = text.slice(0, 72);
      messages.push({
        id: evt.id || `u_${messages.length + 1}`,
        role: "user",
        text,
        ...(data.delivery === "steering" ? { steering: true } : {}),
        status: "completed",
        createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs
      });
    } else if (evt.type === "assistant.message" && evt.data?.content) {
      const text = sanitizeMessageText(String(evt.data.content), { role: "assistant" }).trim();
      messages.push({
        id: evt.id || `a_${messages.length + 1}`,
        role: "assistant",
        text,
        status: "completed",
        createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs
      });
    }
  }

  const last = messages[messages.length - 1];
  return {
    session: {
      id: sessionId,
      nativeSessionId: sessionId,
      nativeClient: "copilot",
      nativeResumeMode: "after-turn",
      harness: "copilot",
      title: title || `Copilot ${sessionId.slice(0, 12)}`,
      preview: toPlainPreview(last?.text || "", 140),
      cwd: cwd || process.cwd(),
      model: selectedModel || model,
      reasoningEffort,
      status: "idle",
      createdAtMs,
      updatedAtMs
    },
    messages,
    desktopTurn,
    nativeInterruptedAtMs,
  };
}

function isGenericSessionTitle(title, prefix, ids = []) {
  const clean = String(title || "").trim();
  if (!clean) return true;
  for (const id of ids) {
    if (id && clean === `${prefix} ${String(id).slice(0, 12)}`) return true;
  }
  return false;
}

function mergeHubWithNative(hubRecord, nativeRecord, { nativeId, isRunning = false } = {}) {
  const hubSession = hubRecord?.session || {};
  const nativeSession = nativeRecord?.session || {};
  const hubMsgs = Array.isArray(hubRecord?.messages) ? hubRecord.messages : [];
  const nativeMsgs = Array.isArray(nativeRecord?.messages) ? nativeRecord.messages : [];

  const hubUpdated = Number(hubSession.updatedAtMs) || 0;
  const nativeUpdated = Number(nativeSession.updatedAtMs) || 0;
  const hubCreated = Number(hubSession.createdAtMs) || 0;
  const nativeCreated = Number(nativeSession.createdAtMs) || 0;

  const nativeHasMoreMsgs = nativeMsgs.length > hubMsgs.length;
  const nativeIsFresher = !isRunning && (nativeUpdated > hubUpdated || nativeHasMoreMsgs);
  const useNativeMessages = nativeIsFresher && nativeMsgs.length > 0;

  const resolvedNativeId = String(nativeId || nativeSession.id || "").trim();
  const cliSessionId =
    (typeof hubRecord?.cliSessionId === "string" && hubRecord.cliSessionId.trim()) ||
    resolvedNativeId ||
    undefined;

  const createdAtMs =
    hubCreated > 0 && nativeCreated > 0
      ? Math.min(hubCreated, nativeCreated)
      : (hubCreated || nativeCreated || Date.now());
  const updatedAtMs = Math.max(hubUpdated, nativeUpdated) || Date.now();

  const genericHubTitle = isGenericSessionTitle(hubSession.title, "Copilot", [hubSession.id, resolvedNativeId]);
  const title =
    genericHubTitle && nativeSession.title
      ? nativeSession.title
      : (hubSession.title || nativeSession.title || `Copilot ${String(hubSession.id || resolvedNativeId).slice(0, 12)}`);

  const preview =
    nativeIsFresher && nativeSession.preview
      ? nativeSession.preview
      : (hubSession.preview || nativeSession.preview || "");

  const tokensUsed =
    nativeSession.tokensUsed !== undefined ? nativeSession.tokensUsed : hubSession.tokensUsed;

  const mergedSession = {
    ...hubSession,
    id: hubSession.id,
    nativeSessionId: cliSessionId,
    nativeClient: "copilot",
    nativeResumeMode: "after-turn",
    title,
    preview,
    cwd: nativeIsFresher && nativeSession.cwd ? nativeSession.cwd : (hubSession.cwd || nativeSession.cwd || process.cwd()),
    model: nativeIsFresher && nativeSession.model ? nativeSession.model : (hubSession.model || nativeSession.model || "claude-sonnet-4.5"),
    reasoningEffort: nativeIsFresher && nativeSession.reasoningEffort !== undefined
      ? nativeSession.reasoningEffort : hubSession.reasoningEffort ?? nativeSession.reasoningEffort,
    status: isRunning || nativeSession.status === "running"
      ? "running"
      : (hubSession.status === "error" && !nativeIsFresher ? "error" : (nativeSession.status || hubSession.status || "idle")),
    createdAtMs,
    updatedAtMs,
    ...((hubSession.pinned || nativeSession.pinned) ? { pinned: true } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {})
  };
  if (tokensUsed === undefined) delete mergedSession.tokensUsed;

  return {
    ...hubRecord,
    session: mergedSession,
    messages: useNativeMessages ? nativeMsgs.slice() : hubMsgs.slice(),
    ...(cliSessionId ? { cliSessionId } : {})
  };
}

export function createCopilotAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const copilotStateDir =
    config.copilotStateDir ||
    path.join(config.copilotHome || process.env.COPILOT_HOME || path.join(home, ".copilot"), "session-state");
  const copilotDbRoot = config.copilotHome || path.dirname(copilotStateDir);
  const copilotDbPath = path.join(copilotDbRoot, "session-store.db");
  const desktopDbPath = path.join(copilotDbRoot, "data.db");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "copilot");
  const allowedRoots = [copilotStateDir, hubStoreDir];
  const activeProcs = new Map();
  const desktopSteeringAvailable = (sessionId) =>
    !config.demo && config.mode !== "node" && hasDesktopSteerEndpoint(sessionId, copilotDbRoot);
  const probeSessionIdFlag = createCliFlagProbe([], "--session-id");
  const probeAttachmentFlag = createCliFlagProbe([], "--attachment");
  const probeSandboxFlag = createCliFlagProbe([], "--sandbox");
  const probeDenyToolFlag = createCliFlagProbe([], "--deny-tool");
  const probeNameFlag = createCliFlagProbe([], "--name");
  const supportsSessionId = async (binary) => {
    if (/\.(?:mjs|cjs|js)$/i.test(binary) && !(await hasShebang(binary))) return false;
    return probeSessionIdFlag(binary);
  };

  const allowFullAccess = () =>
    canUseFullAccess(config, {
      adapterOptIn:
        config.copilotAllowFullAccess !== undefined
          ? config.copilotAllowFullAccess === true
          : undefined,
    });

  const resolveSafeMode = (mode) => {
    const norm = String(mode || "").trim();
    if (norm === "full" || norm === "allow-all") {
      if (!allowFullAccess()) {
        throw Object.assign(
          new Error("Copilot full access (--allow-all) requires a loopback Hub or explicit host opt-in"),
          { statusCode: 403 }
        );
      }
      return "full";
    }
    return SAFE_MODES.includes(norm) ? norm : "sandbox";
  };

  const activeForSession = (sessionId) => {
    for (const entry of activeProcs.values()) {
      if (entry.sessionId === sessionId || entry.nativeSessionId === sessionId) return entry;
    }
    return null;
  };
  const hasActiveProcForSession = (sessionId) => Boolean(activeForSession(sessionId));
  const isHubRecordRunning = (hubRecord) =>
    hasActiveProcForSession(hubRecord?.session?.id);

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "copilot") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "copilot",
      name: "GitHub Copilot CLI",
      category: "cli",
      available: Boolean(info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: allowFullAccess() ? [...SAFE_MODES] : SAFE_MODES.filter((m) => m !== "full"),
      defaultMode: "sandbox",
      reasoningEfforts: [...REASONING_EFFORTS],
      supportsStreaming: true,
      supportsSessions: true,
      icon: "copilot"
    };
  };

  const listModels = async () => OFFICIAL_COPILOT_MODELS.map((m) => ({ ...m }));

  const saveHubSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  const readDatabase = async (database, reader) => {
    let db;
    try {
      const dbPath = assertPathUnderRoots(database, [copilotDbRoot]);
      if (!(await fs.stat(dbPath)).isFile()) return null;
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 100 });
      return reader(db);
    } catch {
      return null;
    } finally {
      db?.close();
    }
  };

  const readNativeIndex = (reader) => readDatabase(copilotDbPath, reader);
  const readDesktopSession = (sid) => readDatabase(desktopDbPath, db => db.prepare(
    "SELECT is_running, was_interrupted, updated_at FROM sessions WHERE id = ?"
  ).get(sid));
  const readRunningDesktopSessions = () => readDatabase(desktopDbPath, db => new Map(db.prepare(
    "SELECT id, is_running, updated_at FROM sessions WHERE is_running = 1"
  ).all().map(row => [row.id, row])));

  function getRunningDesktopTurnId(desktop, turn) {
    // The App updates its running flag before the new prompt reaches the transcript.
    if (!desktop?.is_running || !turn) return null;
    return turn.endedAtMs && turn.endedAtMs < nativeTimeMs(desktop.updated_at) ? null : turn.id;
  }

  function applyDesktopStatus(data, desktop) {
    if (!desktop?.is_running) return data;
    return { ...data, session: { ...data.session, status: "running", updatedAtMs: Math.max(
      data.session.updatedAtMs, nativeTimeMs(desktop.updated_at),
    ) } };
  }

  const readNativeSessionById = async (nativeId) => {
    let sid;
    try {
      sid = safeSessionId(nativeId);
      const eventsPath = assertPathUnderRoots(path.join(copilotStateDir, sid, "events.jsonl"), allowedRoots);
      const stat = await fs.stat(eventsPath);
      const text = await readBoundedText(eventsPath);
      const data = parseCopilotEvents(text, sid, stat);
      if (data.messages.length || data.desktopTurn) return { sid, eventsPath, data };
    } catch {}
    if (!sid) return null;
    return readNativeIndex((db) => {
      const row = db.prepare(`SELECT ${INDEXED_SESSION_COLUMNS} FROM sessions s WHERE s.id = ?`).get(sid);
      if (!row) return null;
      const turns = db.prepare(`SELECT turn_index, user_message, assistant_response, timestamp FROM turns
        WHERE session_id = ? ORDER BY turn_index DESC LIMIT 250`).all(sid).reverse();
      return { sid, data: indexedSession(row, turns) };
    });
  };

  const scanLocalSessions = async ({ targetId = "" } = {}) => {
    const map = new Map();
    const aliasToCanonical = new Map();
    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!/\.json$/i.test(file)) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) {
            const canonicalId = parsed.session.id;
            map.set(canonicalId, {
              kind: "hub",
              filePath: full,
              rawHubData: parsed,
              data: parsed
            });
            if (typeof parsed.cliSessionId === "string" && parsed.cliSessionId.trim()) {
              aliasToCanonical.set(parsed.cliSessionId.trim(), canonicalId);
            }
            if (parsed.session.status === "running" && !hasActiveProcForSession(canonicalId)) {
              parsed.session.status = "idle";
            }
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    for (const { record, sessionId, nativeSessionId } of activeProcs.values()) {
      if (!record) continue;
      const current = structuredClone(record);
      map.set(sessionId, { kind: "hub", rawHubData: current, data: current });
      if (nativeSessionId) aliasToCanonical.set(nativeSessionId, sessionId);
    }

    const addNative = ({ sid, eventsPath, data, desktop }) => {
      data = applyDesktopStatus(data, desktop);
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      const existing = canonicalId ? map.get(canonicalId) : null;
      if (existing?.kind === "hub") {
        existing.data = mergeHubWithNative(existing.rawHubData, data, {
          nativeId: sid, isRunning: isHubRecordRunning(existing.rawHubData),
        });
        existing.desktop = desktop;
        existing.desktopTurn = data.desktopTurn;
        existing.nativeData = data;
        aliasToCanonical.set(sid, canonicalId);
      } else if (!map.has(sid)) {
        map.set(sid, { kind: "native", filePath: eventsPath, data, desktop, desktopTurn: data.desktopTurn, nativeData: data });
      }
    };

    if (targetId) {
      const lookupId = map.get(targetId)?.data.cliSessionId || targetId;
      const [session, desktop] = await Promise.all([readNativeSessionById(lookupId), readDesktopSession(lookupId)]);
      if (session) addNative({ ...session, desktop });
      else if (map.has(targetId)) {
        const record = map.get(targetId);
        record.data = applyDesktopStatus(record.data, desktop);
        record.desktop = desktop;
      }
      return { map, aliasToCanonical };
    }

    const [index, desktopRunning] = await Promise.all([readNativeIndex((db) => ({
      knownIds: new Set(db.prepare("SELECT id FROM sessions").all().map(({ id }) => id)),
      rows: db.prepare(`SELECT ${INDEXED_SESSION_COLUMNS} FROM sessions s ORDER BY s.updated_at DESC LIMIT ?`).all(MAX_INDEXED_SESSIONS),
    })), readRunningDesktopSessions()]);
    for (const row of index?.rows || []) {
      try { addNative({ sid: row.id, data: indexedSession(row), desktop: desktopRunning?.get(row.id) }); } catch {}
    }
    for (const [sid, desktop] of desktopRunning || []) {
      if (map.get(map.has(sid) ? sid : aliasToCanonical.get(sid))?.desktop) continue;
      const session = await readNativeSessionById(sid);
      if (session) addNative({ ...session, desktop });
    }

    try {
      const dirs = await fs.readdir(copilotStateDir, { withFileTypes: true });
      const candidates = [];
      for (const dir of dirs) {
        if (!dir.isDirectory() || index?.knownIds.has(dir.name)) continue;
        try {
          const sid = safeSessionId(dir.name);
          const eventsPath = assertPathUnderRoots(path.join(copilotStateDir, sid, "events.jsonl"), allowedRoots);
          const stat = await fs.stat(eventsPath);
          candidates.push({ sid, eventsPath, stat });
        } catch {
          // ignore invalid or missing events file
        }
      }
      candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
      for (const { sid, eventsPath, stat } of candidates.slice(0, 60)) {
        try {
          const text = await readBoundedText(eventsPath);
          addNative({ sid, eventsPath, data: parseCopilotEvents(text, sid, stat), desktop: desktopRunning?.get(sid) });
        } catch {
          // ignore invalid or missing events file
        }
      }
    } catch {
      // ~/.copilot/session-state may not exist
    }
    return { map, aliasToCanonical };
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const { map } = await scanLocalSessions();
    const q = String(search || "").trim().toLowerCase();
    let list = Array.from(map.values()).map(({ data }) => data.cliSessionId
      ? { ...data.session, nativeSessionId: data.cliSessionId, nativeClient: "copilot", nativeResumeMode: "after-turn" }
      : data.session);
    if (q) {
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.preview.toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list.slice(0, Math.max(1, Number(limit) || 80));
  };

  const getSessionDetail = async (sessionId, { limit = 200, includeNativeMessages = false } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const maxLimit = Math.max(1, Number(limit) || 200);
    const { map, aliasToCanonical } = await scanLocalSessions({ targetId: cleanId });
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    if (!found) {
      const err = new Error(`Copilot session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const active = activeForSession(cleanId);
    const { desktop, desktopTurn, nativeData } = found;
    const externalRunning = !active && Boolean(desktop?.is_running);
    const activeDesktopTurnId = externalRunning ? getRunningDesktopTurnId(desktop, desktopTurn) : null;
    const nativeSessionId = found.data.cliSessionId || found.data.session.nativeSessionId || cleanId;
    const endedAtMs = desktopTurn?.endedAtMs || (desktop?.was_interrupted ? nativeTimeMs(desktop.updated_at) : 0);
    return {
      session: found.data.cliSessionId
        ? { ...found.data.session, nativeSessionId: found.data.cliSessionId, nativeClient: "copilot", nativeResumeMode: "after-turn" }
        : found.data.session,
      messages: (found.data.messages || []).slice(-maxLimit),
      artifacts: [],
      canReply: true,
      activeTurnId: active?.turnId || activeDesktopTurnId,
      ...(includeNativeMessages && nativeData?.messages?.length
        ? { nativeMessages: nativeData.messages.slice(-maxLimit) }
        : {}),
      ...(includeNativeMessages && !active && !externalRunning && nativeData?.nativeInterruptedAtMs
        ? { nativeInterruptedAtMs: nativeData.nativeInterruptedAtMs }
        : {}),
      ...(externalRunning ? { externalTurn: true, canSteer: Boolean(activeDesktopTurnId && desktopSteeringAvailable(nativeSessionId)) } : {}),
      ...(!active && desktop && !externalRunning && desktopTurn && endedAtMs ? {
        terminalTurnId: desktopTurn.id,
        terminalTurnStatus: desktop.was_interrupted || desktopTurn.interrupted ? "interrupted" : "completed",
        terminalTurnEndedAtMs: endedAtMs,
      } : {}),
    };
  };

  const steerDesktopTurn = createCopilotDesktopSteerer({
    copilotHome: copilotDbRoot,
    available: desktopSteeringAvailable,
    async getActiveTurn(sessionId) {
      const { map, aliasToCanonical } = await scanLocalSessions({ targetId: sessionId });
      const found = map.get(sessionId) || map.get(aliasToCanonical.get(sessionId));
      if (!found || hasActiveProcForSession(sessionId)) return null;
      return getRunningDesktopTurnId(found.desktop, found.desktopTurn);
    },
  });

  const steerTurn = async (request) => {
    const sessionId = safeSessionId(request.sessionId);
    const { map, aliasToCanonical } = await scanLocalSessions({ targetId: sessionId });
    const found = map.get(sessionId) || map.get(aliasToCanonical.get(sessionId));
    const nativeSessionId = found?.data.cliSessionId || found?.data.session.nativeSessionId || sessionId;
    const result = await steerDesktopTurn({ ...request, sessionId: nativeSessionId });
    return { ...result, sessionId };
  };

  function watchSession(id, notify) {
    const cleanId = safeSessionId(id);
    const watchers = new Map();
    let stopped = false;
    let timer;
    const schedule = () => {
      if (stopped || timer) return;
      timer = setTimeout(() => { timer = null; notify(); }, 300);
      timer.unref?.();
    };
    const watchPath = (file, onChange) => {
      if (watchers.has(file)) return;
      try {
        const watcher = watch(file, { persistent: false }, onChange);
        watchers.set(file, watcher);
        watcher.on("error", () => { watcher.close(); watchers.delete(file); });
      } catch { /* Optional native files are absent on CLI-only installations. */ }
    };
    const watchFiles = (dir, files) => {
      const attach = (name) => {
        const file = path.join(dir, name);
        watchPath(file, (event) => {
          if (event === "rename") {
            watchers.get(file)?.close();
            watchers.delete(file);
            attach(name);
          }
          schedule();
        });
      };
      watchPath(dir, (_event, filename) => {
        const changed = filename ? files.filter(name => name === String(filename)) : files;
        if (!changed.length) return;
        for (const name of changed) attach(name);
        schedule();
      });
      for (const name of files) attach(name);
    };
    watchFiles(copilotDbRoot, ["data.db", "data.db-wal"]);
    void getSessionDetail(cleanId, { limit: 1 }).then(({ session }) => {
      if (stopped) return;
      watchFiles(path.join(copilotStateDir, safeSessionId(session.nativeSessionId || cleanId)), ["events.jsonl"]);
      schedule();
    }).catch(() => {});
    return () => {
      stopped = true;
      clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
    };
  }

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages = [], model, mode, copilotMode, sandbox, reasoningEffort, title, relayDepth, relayChain, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const binPath = await findBinaryOnPath(
      config.copilotBin || process.env.HARNESS_HUB_COPILOT_BIN || "copilot",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      const err = new Error("Official GitHub Copilot CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }
    if (inputImages.length && !(await probeAttachmentFlag(binPath))) {
      throw Object.assign(new Error("This Copilot CLI version cannot receive images. Update Copilot CLI or remove the images."), { statusCode: 415 });
    }

    const safeMode = resolveSafeMode(sandbox || copilotMode || mode);
    const rawEffort = String(reasoningEffort || "").trim().toLowerCase();
    const effort = rawEffort === "auto" || rawEffort === "default" ? "" : rawEffort;
    if (effort && !REASONING_EFFORTS.includes(effort)) {
      throw Object.assign(new Error("Invalid Copilot reasoning effort"), { statusCode: 400 });
    }
    const canProbeFlags = !/\.(?:mjs|cjs|js)$/i.test(binPath) || await hasShebang(binPath);
    const nativeTitle = typeof title === "string" ? title.trim().slice(0, 64) : "";
    const [useSandbox, restrictTools, nameNewSession] = await Promise.all([
      canProbeFlags && safeMode !== "full" && probeSandboxFlag(binPath),
      canProbeFlags && safeMode === "read-only" && probeDenyToolFlag(binPath),
      canProbeFlags && !sessionId && nativeTitle && probeNameFlag(binPath),
    ]);
    const requestedModel = model ? String(model).trim() : "";
    const newNativeId =
      !sessionId && !PLAIN_STREAM_COPILOT_BINS.has(binPath) && (await supportsSessionId(binPath))
        ? crypto.randomUUID()
        : "";
    let sid = sessionId ? safeSessionId(sessionId) : newNativeId || `copilot_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    if (sessionId) {
      if (hasActiveProcForSession(sid)) throw Object.assign(new Error("Copilot session already has an active Hub turn"), { statusCode: 409 });
      const { map, aliasToCanonical } = await scanLocalSessions({ targetId: sid });
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      const found = canonicalId ? map.get(canonicalId) : null;
      if (found?.desktop?.is_running) {
        throw Object.assign(new Error("Copilot Desktop is still running this turn."), {
          statusCode: 409, code: "COPILOT_DESKTOP_BUSY", activeTurnId: getRunningDesktopTurnId(found.desktop, found.desktopTurn),
        });
      }
      if (found) {
        if (found.kind === "hub") {
          sid = found.data.session.id;
          record = {
            ...found.data,
            session: { ...found.data.session },
            messages: Array.isArray(found.data.messages) ? found.data.messages.slice() : []
          };
        } else {
          record = {
            session: {
              ...found.data.session,
              id: sid,
              status: "running",
              updatedAtMs: now
            },
            messages: Array.isArray(found.data.messages) ? found.data.messages.slice() : [],
            cliSessionId: sid
          };
        }
      }
      if (!record?.cliSessionId) {
        throw Object.assign(new Error("Copilot session does not have a resumable native session"), { statusCode: 404 });
      }
    }
    if (hasActiveProcForSession(sid) || (record?.cliSessionId && hasActiveProcForSession(record.cliSessionId))) {
      throw Object.assign(new Error("Copilot session already has an active Hub turn"), { statusCode: 409 });
    }
    const rawCwd = cwd ? String(cwd) : (record?.session?.cwd || config.workspaces?.[0] || process.cwd());
    const resolvedCwd = canonicalizeExistingPath(rawCwd) || rawCwd;
    const resolvedModel = requestedModel || record?.session?.model || "claude-sonnet-4.5";
    if (!record) {
      record = {
        session: {
          id: sid,
          harness: "copilot",
          title: nativeTitle || cleanPrompt.slice(0, 64),
          preview: cleanPrompt.slice(0, 120),
          cwd: resolvedCwd,
          model: resolvedModel,
          status: "running",
          createdAtMs: now,
          updatedAtMs: now
        },
        messages: [],
        ...(newNativeId ? { cliSessionId: newNativeId } : {})
      };
    } else if (!record.session.cwd) {
      record.session.cwd = resolvedCwd;
    }

    const turnStartMs = Math.max(now, (Number(record.session.updatedAtMs) || 0) + 1);
    const userMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "user",
      text: cleanPrompt,
      status: "completed",
      createdAtMs: now
    };
    const assistantMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "assistant",
      text: "",
      status: "running",
      createdAtMs: now
    };
    record.messages.push(userMsg, assistantMsg);
    record.session.status = "running";
    record.session.model = resolvedModel;
    if (effort || requestedModel || !sessionId) record.session.reasoningEffort = effort;
    record.session.updatedAtMs = turnStartMs;

    const buildCopilotArgs = (useJsonFormat) => {
      // The noninteractive CLI requires text even when attachments are present.
      const cliPrompt = cleanPrompt || COPILOT_IMAGE_ONLY_PROMPT;
      const a = useJsonFormat
        ? ["-p", cliPrompt, "--output-format", "json", "--stream", "on"]
        : ["-p", cliPrompt, "-s", "--no-color", "--stream", "on"];
      if (safeMode === "full") a.push("--allow-all");
      if (useSandbox) a.push("--sandbox");
      if (restrictTools) a.push("--deny-tool=write", "--deny-tool=shell");
      if (effort) a.push("--reasoning-effort", effort);
      if (requestedModel || !sessionId) {
        if (resolvedModel) a.push("--model", resolvedModel);
      }
      if (newNativeId && useJsonFormat) a.push(`--session-id=${newNativeId}`);
      else if (record.cliSessionId) a.push(`--resume=${safeSessionId(record.cliSessionId)}`);
      if (nameNewSession) a.push(`--name=${nativeTitle}`);
      for (const { filePath } of inputImages) a.push(`--attachment=${filePath}`);
      return a;
    };

    let pendingSave = Promise.resolve();
    const persistRecord = () => {
      const snapshot = structuredClone(record);
      pendingSave = pendingSave
        .catch(() => {})
        .then(() => saveHubSession(snapshot));
      return pendingSave;
    };

    const copilotEnvExtra = {};
    if (config.copilotHome) copilotEnvExtra.COPILOT_HOME = config.copilotHome;
    if (process.env.COPILOT_GITHUB_TOKEN) {
      copilotEnvExtra.COPILOT_GITHUB_TOKEN = process.env.COPILOT_GITHUB_TOKEN;
    }
    if (relayDepth !== undefined) copilotEnvExtra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
    if (relayChain !== undefined) {
      copilotEnvExtra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
        ? relayChain.join(",")
        : String(relayChain);
    }
    const copilotEnv = sanitizeChildEnv(copilotEnvExtra);
    if (safeMode !== "full") {
      for (const key of Object.keys(copilotEnv)) {
        if (key.toUpperCase() === "COPILOT_ALLOW_ALL") delete copilotEnv[key];
      }
    }

    let announcedStart = false;
    const announceStart = () => {
      if (announcedStart) return;
      announcedStart = true;
      emit({
        type: "turn.started",
        runId: activeKey,
        harness: "copilot",
        sessionId: sid,
        turnId,
        ...(record.cliSessionId ? { nativeSessionId: record.cliSessionId } : {}),
        model: resolvedModel,
        mode: safeMode,
        reasoningEffort: record.session.reasoningEffort,
        timestampMs: now
      });
      emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...userMsg } });
      emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
    };

    const executeAttempt = (useJsonFormat) =>
      new Promise((resolve, reject) => {
        let finished = false;
        const handleSpawnError = async (err) => {
          if (finished) return;
          finished = true;
          activeProcs.delete(activeKey);
          const safeErr = scrubSecrets(err?.message || "Failed to spawn official copilot CLI");
          assistantMsg.status = "error";
          record.session.status = "error";
          await persistRecord().catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
        };

        let child;
        try {
          child = spawnCli(binPath, buildCopilotArgs(useJsonFormat), {
            cwd: resolvedCwd,
            env: copilotEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true
          });
        } catch (err) {
          announceStart();
          void handleSpawnError(err);
          return;
        }
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        const active = {
          child,
          sessionId: sid,
          nativeSessionId: record.cliSessionId,
          record,
          turnId,
          interrupted: false
        };
        activeProcs.set(activeKey, active);
        if (!announcedStart && (newNativeId || record.cliSessionId)) {
          persistRecord().catch(() => {});
        }
        announceStart();

        let stdoutBuf = "";
        let stderrBuf = "";

        const handleLine = (line) => {
          if (!line.trim()) return;
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            assistantMsg.text += line + "\n";
            emit({ type: "message.delta", runId: activeKey, harness: "copilot", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
            return;
          }
          const reportedId =
            (typeof obj?.sessionId === "string" && obj.sessionId.trim()) ||
            (typeof obj?.session_id === "string" && obj.session_id.trim()) ||
            (typeof obj?.data?.sessionId === "string" && obj.data.sessionId.trim()) ||
            "";
          if (reportedId && !record.cliSessionId) {
            try {
              record.cliSessionId = safeSessionId(reportedId);
            } catch {
              return;
            }
            active.nativeSessionId = record.cliSessionId;
            persistRecord().catch(() => {});
            emit({
              type: "session.updated",
              harness: "copilot",
              sessionId: sid,
              session: { ...record.session, nativeSessionId: record.cliSessionId }
            });
          }
          const evtType = typeof obj?.type === "string" ? obj.type : "";
          const data = obj?.data && typeof obj.data === "object" ? obj.data : {};
          if (["session.start", "session.resume", "session.model_change"].includes(evtType) && data.source !== "agent") {
            const model = data.selectedModel || data.newModel || data.model;
            if (typeof model === "string" && model && model !== record.session.model) {
              record.session.model = model;
              record.session.reasoningEffort = "";
            }
            if (data.reasoningEffort !== undefined) record.session.reasoningEffort = normalizeCopilotEffort(data.reasoningEffort);
            emit({ type: "session.updated", runId: activeKey, harness: "copilot", sessionId: sid, session: { ...record.session } });
          }
          if (evtType) {
            if (
              evtType === "assistant.message_delta" ||
              evtType === "assistant.delta" ||
              evtType === "content.delta"
            ) {
              const delta = String(
                data.deltaContent ?? data.delta ?? obj.delta ?? data.content ?? data.text ?? ""
              );
              if (delta) {
                assistantMsg.text += delta;
                emit({
                  type: "message.delta",
                  runId: activeKey,
                  harness: "copilot",
                  sessionId: sid,
                  messageId: assistantMsg.id,
                  role: "assistant",
                  delta,
                  text: assistantMsg.text,
                });
              }
            } else if (evtType === "assistant.message") {
              const msgText = String(data.content ?? obj.content ?? obj.text ?? "");
              if (msgText) {
                let delta = "";
                if (!assistantMsg.text) {
                  assistantMsg.text = msgText;
                  delta = msgText;
                } else if (msgText.startsWith(assistantMsg.text)) {
                  delta = msgText.slice(assistantMsg.text.length);
                  assistantMsg.text = msgText;
                } else if (assistantMsg.text === msgText || assistantMsg.text.endsWith(msgText)) {
                  delta = "";
                } else {
                  delta = "\n\n" + msgText;
                  assistantMsg.text += delta;
                }
                if (delta) {
                  emit({
                    type: "message.delta",
                    runId: activeKey,
                    harness: "copilot",
                    sessionId: sid,
                    messageId: assistantMsg.id,
                    role: "assistant",
                    delta,
                    text: assistantMsg.text,
                  });
                }
              }
            }
            // Ignore user.message, assistant.reasoning*, tool.execution*, session.*, result, etc.
            return;
          }
          const delta = obj?.delta || obj?.text || "";
          if (typeof delta === "string" && delta) {
            assistantMsg.text += delta;
            emit({ type: "message.delta", runId: activeKey, harness: "copilot", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta, text: assistantMsg.text });
          }
        };

        child.stdout.on("data", (chunk) => {
          stdoutBuf += String(chunk);
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() || "";
          for (const line of lines) handleLine(line);
        });

        child.stderr.on("data", (chunk) => {
          if (stderrBuf.length < 16_384) stderrBuf += String(chunk);
        });

        child.on("error", handleSpawnError);

        child.on("close", async (code) => {
          if (finished) return;
          finished = true;
          if (stdoutBuf.trim()) handleLine(stdoutBuf);
          const entry = activeProcs.get(activeKey);

          if (entry?.interrupted) {
            assistantMsg.status = "completed";
            record.session.status = "idle";
            record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
            await persistRecord().catch(() => {});
            activeProcs.delete(activeKey);
            emit({ type: "message.completed", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
            emit({ type: "turn.interrupted", runId: activeKey, harness: "copilot", sessionId: sid, turnId, timestampMs: Date.now() });
            resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
            return;
          }

          if (
            code !== 0 &&
            !assistantMsg.text &&
            useJsonFormat &&
            /unknown option ['"]?--output-format/i.test(stderrBuf)
          ) {
            PLAIN_STREAM_COPILOT_BINS.add(binPath);
            if (newNativeId && record.cliSessionId === newNativeId) {
              delete record.cliSessionId;
            }
            activeProcs.delete(activeKey);
            executeAttempt(false).then(resolve, reject);
            return;
          }

          if (code !== 0) {
            const safeErr = scrubSecrets(stderrBuf.trim() || `copilot exited with code ${code}`);
            assistantMsg.status = "error";
            if (!assistantMsg.text) assistantMsg.text = safeErr;
            record.session.status = "error";
            await persistRecord().catch(() => {});
            activeProcs.delete(activeKey);
            emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
            reject(new Error(safeErr));
            return;
          }

          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
          record.session.preview = toPlainPreview(assistantMsg.text, 140);
          await persistRecord().catch(() => {});
          activeProcs.delete(activeKey);
          emit({ type: "message.completed", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
          emit({
            type: "session.updated",
            harness: "copilot",
            sessionId: sid,
            session: { ...record.session, ...(record.cliSessionId ? { nativeSessionId: record.cliSessionId } : {}) }
          });
          emit({ type: "turn.completed", runId: activeKey, harness: "copilot", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
        });
      });

    return executeAttempt(!PLAIN_STREAM_COPILOT_BINS.has(binPath));
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeProcs.entries()) {
      if (runId ? key === runId : sessionId && (entry.sessionId === sessionId || entry.nativeSessionId === sessionId)) {
        entry.interrupted = true;
        terminateChildProcessTree(entry.child);
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanFile = safeSessionFilename(sessionId);
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), [hubStoreDir]);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "copilot",
    supportsImageInput: true,
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    watchSession,
    startTurn,
    steerTurn,
    interruptTurn,
    deleteSession
  };
}

