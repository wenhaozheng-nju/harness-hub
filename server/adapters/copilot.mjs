import crypto from "node:crypto";
import { lstatSync, readdirSync, statSync, watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Worker } from "node:worker_threads";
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
import { assertDispatchModelAllowed } from "../lib/model-scoring.mjs";
import { sameSessionWorkspace } from "../lib/session-workspace.mjs";
import {
  deduplicateDatedModelSnapshots,
  formatHumanModelName,
  sanitizeChatModelCatalog,
} from "../lib/model-catalog-utils.mjs";
import { openReadOnlyDb } from "../lib/db-utils.mjs";
import { mergeHubAndNativeMessages, transcriptMessageLimit } from "./transcript.mjs";
import {
  MAX_EVENTS_BYTES,
  REASONING_EFFORTS,
  normalizeCopilotEffort,
  parseCopilotEvents,
  readBoundedText,
} from "./copilot-events.mjs";
import { COPILOT_IMAGE_ONLY_PROMPT } from "../lib/input-images.mjs";
import { normalizeUserInputAnswers } from "../lib/interactions.mjs";
import { createCopilotDesktopSteerer } from "../lib/copilot-desktop-steering.mjs";
import { advanceCopilotDesktopTurn, resolveCopilotDesktopRunning } from "../lib/copilot-session-status.mjs";
import {
  backfillRecentSessionsToDesktopDb,
  createCopilotDesktopSyncBridge,
  syncSessionToDesktopDb,
} from "../lib/copilot-desktop-sync.mjs";
import {
  dispatchDesktopInteraction,
  dispatchDesktopRpc,
  hasDesktopSteerEndpoint,
  listLiveDesktopSessionIds,
  subscribeDesktopEvents,
} from "../../bin/copilot-desktop-steer.mjs";
import { createCliFlagProbe } from "../lib/native-cli-capabilities.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["read-only", "sandbox", "full"]);
const LARGE_EVENTS_BYTES = 1024 * 1024;
const SESSION_FILE_CACHE_MAX = 1500;
const HUB_FILE_CACHE_MAX = 500;
const MAX_INDEXED_SESSIONS = 300;
const PLAIN_STREAM_COPILOT_BINS = new Set();
const DEFAULT_ACP_STALL_MS = 30 * 60_000;
let eventsReader;
const INDEXED_SESSION_COLUMNS = `s.id, s.cwd, s.repository, s.summary, s.created_at, s.updated_at,
  (SELECT substr(t.user_message, 1, 2000) FROM turns t WHERE t.session_id = s.id
    AND t.user_message != '' ORDER BY t.turn_index DESC LIMIT 1) AS last_user,
  (SELECT substr(t.assistant_response, 1, 2000) FROM turns t WHERE t.session_id = s.id
    AND t.assistant_response != '' ORDER BY t.turn_index DESC LIMIT 1) AS last_assistant`;

function parseEventsInWorker(eventsPath, sessionId, times, maxBytes) {
  if (!eventsReader) {
    const worker = new Worker(new URL("./copilot-events-worker.mjs", import.meta.url), { execArgv: ["--no-warnings=ExperimentalWarning"] });
    const pending = new Map();
    let requestId = 0;
    const stop = (error) => {
      if (eventsReader?.worker === worker) eventsReader = undefined;
      for (const { reject } of pending.values()) reject(error);
      pending.clear();
    };
    worker.on("error", stop);
    worker.on("exit", (code) => stop(new Error(`Copilot events reader exited (${code})`)));
    worker.on("message", ({ id, parsed, error }) => {
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (!pending.size) worker.unref();
      if (error) request.reject(new Error(error));
      else request.resolve(parsed);
    });
    eventsReader = {
      worker,
      parse: (job) => new Promise((resolve, reject) => {
        const id = ++requestId;
        pending.set(id, { resolve, reject });
        worker.ref();
        try {
          worker.postMessage({ id, ...job });
        } catch (error) {
          pending.delete(id);
          if (!pending.size) worker.unref();
          reject(error);
        }
      }),
    };
  }
  return eventsReader.parse({ eventsPath, sessionId, times, maxBytes });
}

function eventsVersion(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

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
  { id: "claude-sonnet-4.5", displayName: "Claude Sonnet 4.5", name: "Claude Sonnet 4.5", label: "Claude Sonnet 4.5 (Copilot CLI)", provider: "github-copilot", default: true },
  { id: "mai-code-2.1", displayName: "MAI Code 2.1", name: "MAI Code 2.1", label: "MAI Code 2.1 (Early Access)", provider: "github-copilot" },
  { id: "gpt-5", displayName: "GPT-5", name: "GPT-5", label: "GPT-5 (Copilot CLI)", provider: "github-copilot" },
  { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", name: "Gemini 2.5 Pro", label: "Gemini 2.5 Pro (Copilot CLI)", provider: "github-copilot" },
  { id: "gpt-4.1", displayName: "GPT-4.1", name: "GPT-4.1", label: "GPT-4.1 (Copilot CLI)", provider: "github-copilot" }
]);

function cloneParsedEvents(parsed, { deepCloneMessages = true } = {}) {
  return {
    session: { ...parsed.session },
    messages: deepCloneMessages ? parsed.messages.map((msg) => ({ ...msg })) : parsed.messages,
    desktopTurn: parsed.desktopTurn
      ? {
          ...parsed.desktopTurn,
          ...(Array.isArray(parsed.desktopTurn.activeSubagents)
            ? { activeSubagents: parsed.desktopTurn.activeSubagents.slice() }
            : {}),
          ...(Array.isArray(parsed.desktopTurn.activeAttachedShells)
            ? { activeAttachedShells: parsed.desktopTurn.activeAttachedShells.slice() }
            : {}),
        }
      : null,
    nativeInterruptedAtMs: parsed.nativeInterruptedAtMs,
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

function safeIdSegment(val) {
  return String(val ?? "").replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 120) || "0";
}

function mimeFromFilePath(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

function mapAcpPermissionActions(options) {
  const raw = Array.isArray(options) ? options : [];
  const actions = raw
    .map((opt) => {
      const id = String(opt?.optionId ?? opt?.id ?? "").trim();
      const kind = String(opt?.kind || "").toLowerCase();
      if (!id) return null;
      return {
        id,
        label: String(opt?.name || opt?.label || id),
        style: kind.startsWith("allow") ? "primary" : kind.startsWith("reject") ? "danger" : "secondary",
      };
    })
    .filter(Boolean);
  return actions.length
    ? actions
    : [
        { id: "allow_once", label: "Approve", style: "primary" },
        { id: "reject_once", label: "Deny", style: "danger" },
      ];
}

function getAcpElicitationResponse(interaction, body) {
  const rawAction = String(body?.action || body?.decision || "accept").trim().toLowerCase();
  const action =
    rawAction === "approve" || rawAction === "submit" || rawAction === "confirm"
      ? "accept"
      : rawAction === "deny" || rawAction === "reject"
      ? "decline"
      : rawAction === "dismiss"
      ? "cancel"
      : rawAction;
  if (!["accept", "decline", "cancel"].includes(action)) {
    throw Object.assign(new Error("Invalid form elicitation action"), { statusCode: 400 });
  }
  if (action !== "accept" || interaction.mode === "url") return { action };
  const schema = interaction.requestedSchema;
  const props = schema?.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required.map(String) : []);
  const raw =
    body?.content && typeof body.content === "object" && !Array.isArray(body.content)
      ? body.content
      : body?.values && typeof body.values === "object" && !Array.isArray(body.values)
      ? body.values
      : body?.formValues && typeof body.formValues === "object" && !Array.isArray(body.formValues)
      ? body.formValues
      : body?.answers && typeof body.answers === "object" && !Array.isArray(body.answers)
      ? body.answers
      : {};
  const content = {};
  if (Object.keys(props).length > 0) {
    for (const key of Object.keys(raw)) {
      if (!Object.hasOwn(props, key)) {
        throw Object.assign(new Error(`Unknown Copilot form field "${key}"`), { statusCode: 400 });
      }
    }
  }
  for (const [key, field] of Object.entries(props)) {
    const value = raw[key];
    if (value === undefined || value === null || value === "") {
      if (required.has(key)) {
        throw Object.assign(new Error(`Field "${field?.title || key}" is required`), { statusCode: 400 });
      }
      continue;
    }
    const type = String(field?.type || "string");
    if (type === "boolean") {
      if (typeof value !== "boolean") {
        throw Object.assign(new Error(`Field "${field?.title || key}" must be a boolean`), { statusCode: 400 });
      }
      content[key] = value;
    } else if (type === "number" || type === "integer") {
      const n = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(n) || (type === "integer" && !Number.isInteger(n))) {
        throw Object.assign(new Error(`Field "${field?.title || key}" must be a valid ${type}`), { statusCode: 400 });
      }
      content[key] = n;
    } else if (type === "array") {
      if (!Array.isArray(value)) {
        throw Object.assign(new Error(`Field "${field?.title || key}" must be an array`), { statusCode: 400 });
      }
      const allowed = Array.isArray(field?.items?.enum)
        ? field.items.enum.map(String)
        : Array.isArray(field?.items?.oneOf)
        ? field.items.oneOf.map((item) => item?.const).filter((item) => item !== undefined).map(String)
        : Array.isArray(field?.items?.anyOf)
        ? field.items.anyOf.map((item) => item?.const).filter((item) => item !== undefined).map(String)
        : null;
      const items = value.map((item) => String(item));
      if (allowed && items.some((item) => !allowed.includes(item))) {
        throw Object.assign(new Error(`Field "${field?.title || key}" contains an invalid option`), { statusCode: 400 });
      }
      content[key] = items;
    } else {
      const allowed = Array.isArray(field?.enum)
        ? field.enum.map(String)
        : Array.isArray(field?.oneOf)
        ? field.oneOf.map((item) => item?.const).filter((item) => item !== undefined).map(String)
        : Array.isArray(field?.anyOf)
        ? field.anyOf.map((item) => item?.const).filter((item) => item !== undefined).map(String)
        : null;
      const text = String(value);
      if (allowed && !allowed.includes(text)) {
        throw Object.assign(new Error(`Field "${field?.title || key}" has an invalid option value`), { statusCode: 400 });
      }
      content[key] = text;
    }
  }
  return { action: "accept", content };
}

function getDesktopUserInputResponse(interaction, body) {
  const question = interaction.questions?.[0];
  if (!question) throw Object.assign(new Error("Copilot user_input question definition is missing"), { statusCode: 400 });
  const normalized = normalizeUserInputAnswers(body?.answers, interaction.questions);
  const rawSelection = body?.answers?.[question.id];
  const rawAnswers = Array.isArray(rawSelection?.answers)
    ? rawSelection.answers
    : Array.isArray(rawSelection)
    ? rawSelection
    : typeof rawSelection === "string"
    ? [rawSelection]
    : normalized[question.id]?.answers || [];
  const cleaned = rawAnswers.map((item) => String(item ?? "").trim()).filter(Boolean);
  if (!cleaned.length || (!question.multiSelect && cleaned.length > 1)) {
    throw Object.assign(new Error("Please select or enter an answer"), { statusCode: 400 });
  }
  const resolved = [];
  let allChoices = true;
  for (const ans of cleaned) {
    const matched = (Array.isArray(question.options) ? question.options : []).find(
      (item) => (typeof item === "string" ? item === ans : item.value === ans || item.label === ans)
    );
    if (matched) {
      resolved.push(typeof matched === "string" ? matched : String(matched.label ?? matched));
    } else if (question.allowFreeform !== false || !question.options?.length) {
      allChoices = false;
      resolved.push(ans);
    } else {
      throw Object.assign(new Error("This question only accepts predefined options"), { statusCode: 400 });
    }
  }
  return { answer: resolved.join(", "), wasFreeform: !allChoices };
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

  const mergedTranscript = mergeHubAndNativeMessages({
    hubMsgs,
    nativeMsgs,
    hubUpdated,
    nativeUpdated,
    isRunning,
  });
  const nativeIsFresher = mergedTranscript.nativeIsFresher;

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
    messages: mergedTranscript.messages,
    ...(cliSessionId ? { cliSessionId } : {})
  };
}

export function createCopilotAdapter({ config = {}, discovery, interactions } = {}) {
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
  const pendingInteractions = new Map();
  const liveDesktopStreams = new Map();
  const unsupportedLiveDesktopUntil = new Map();
  const knownDesktopCatalogDigests = new Map();
  let observerTimer = null;
  let observerEmit = null;
  let observerShouldPoll = null;
  let desktopPollInFlight = null;
  let desktopBackfillDone = false;
  let catalogReconcileTimer = null;
  let catalogReconcileInFlight = null;
  let desktopSchemaCache = { mtimeMs: -1, schema: null };
  const sessionFileCache = new Map();
  const eventReadsInFlight = new Map();
  const hubFileCache = new Map();
  let sessionStoreSummariesCache = { sig: "", knownIds: new Set(), entries: [], extraById: new Map() };
  let desktopDbSessionsCache = { allSig: "", allMap: null, runningSig: "", runningMap: null };
  let sqliteModulePromise = null;
  const loadDatabaseSync = async () => {
    if (!sqliteModulePromise) {
      sqliteModulePromise = import("node:sqlite").then((m) => m.DatabaseSync);
    }
    return sqliteModulePromise;
  };
  const getSqliteSignature = (dbPath) => {
    try {
      const mainStat = statSync(dbPath, { bigint: true });
      if (!mainStat.isFile()) return "";
      let walSig = "0";
      try {
        const walStat = statSync(`${dbPath}-wal`, { bigint: true });
        if (walStat.isFile()) {
          walSig = `${walStat.size}:${walStat.mtimeNs}:${walStat.ctimeNs}`;
        }
      } catch {}
      return `${dbPath}|${mainStat.size}:${mainStat.mtimeNs}:${mainStat.ctimeNs}|${walSig}`;
    } catch {
      return "";
    }
  };
  const upsertSessionFileCache = (sid, patch) => {
    const prev = sessionFileCache.get(sid);
    const next = prev ? { ...prev, ...patch } : {
      confinedDirPath: "",
      dirMtimeNs: null,
      confinedWsPath: "",
      wsMissing: false,
      wsMtimeMs: -1,
      wsMtimeNs: null,
      wsSize: -1,
      wsMeta: null,
      confinedEvPath: "",
      evMissing: false,
      ...patch,
    };
    sessionFileCache.delete(sid);
    if (sessionFileCache.size >= SESSION_FILE_CACHE_MAX) {
      const oldest = sessionFileCache.keys().next().value;
      if (oldest !== undefined) sessionFileCache.delete(oldest);
    }
    sessionFileCache.set(sid, next);
    return next;
  };
  const invalidateSessionCaches = (...sids) => {
    for (const raw of sids) {
      if (!raw) continue;
      try {
        sessionFileCache.delete(safeSessionId(raw));
      } catch {}
      sessionFileCache.delete(String(raw));
    }
    sessionStoreSummariesCache = { sig: "", knownIds: new Set(), entries: [], extraById: new Map() };
    desktopDbSessionsCache = { allSig: "", allMap: null, runningSig: "", runningMap: null };
  };

  const defaultStateDir = path.join(home, ".harness-hub");
  const canSyncDesktopDb = () =>
    !config.demo &&
    config.mode !== "node" &&
    config.copilotPublishToDesktop !== false &&
    process.env.COPILOT_PUBLISH_TO_DESKTOP !== "0" &&
    Boolean(
      config.copilotHome ||
      config.copilotStateDir ||
      process.env.COPILOT_HOME ||
      (!config.stateDir && !config.dataDir) ||
      path.resolve(stateDir) === path.resolve(defaultStateDir)
    );

  const desktopSteeringAvailable = (sessionId) =>
    !config.demo && config.mode !== "node" && getLiveDesktopStreamEntry(sessionId)?.connected !== false &&
    hasDesktopSteerEndpoint(sessionId, copilotDbRoot);
  const buildLiveDesktopSteerCheck = () => {
    if (config.demo || config.mode === "node" || typeof process.getuid !== "function") {
      return () => false;
    }
    const directory = path.join(copilotDbRoot, ".hub-steer");
    try {
      const socketDirectory = lstatSync(directory);
      if (
        !socketDirectory.isDirectory() ||
        socketDirectory.uid !== process.getuid() ||
        (socketDirectory.mode & 0o077) !== 0
      ) {
        return () => false;
      }
      const liveIds = new Set();
      for (const name of readdirSync(directory)) {
        const m = /^(.+)\.(\d+)\.sock$/i.exec(name);
        if (!m) continue;
        const socketName = path.join(directory, name);
        try {
          const entry = lstatSync(socketName);
          if (!entry.isSocket() || entry.uid !== process.getuid()) continue;
          process.kill(Number(m[2]), 0);
          liveIds.add(m[1].toLowerCase());
        } catch {}
      }
      return (sid) => Boolean(sid && getLiveDesktopStreamEntry(sid)?.connected !== false && liveIds.has(String(sid).toLowerCase()));
    } catch {
      return () => false;
    }
  };
  const probeAcpFlag = createCliFlagProbe([], "--acp");
  const probeDisableTelemetryFlag = createCliFlagProbe([], "--disable-client-telemetry");
  const probeSessionIdFlag = createCliFlagProbe([], "--session-id");
  const probeAttachmentFlag = createCliFlagProbe([], "--attachment");
  const probeSandboxFlag = createCliFlagProbe([], "--sandbox");
  const probeDenyToolFlag = createCliFlagProbe([], "--deny-tool");
  const probeNameFlag = createCliFlagProbe([], "--name");
  const supportsSessionId = async (binary) => {
    if (/\.(?:mjs|cjs|js)$/i.test(binary) && !(await hasShebang(binary))) return false;
    return probeSessionIdFlag(binary);
  };

  const emitInteraction = (event, turnEmit = null) => {
    try {
      interactions?.emit?.(event);
    } catch {}
    if (typeof turnEmit === "function") {
      try {
        turnEmit(event);
      } catch {}
    }
  };

  const clearInteractionsForRun = (runId, reason = "run_ended") => {
    for (const [requestId, entry] of Array.from(pendingInteractions.entries())) {
      if (entry.runId !== runId) continue;
      pendingInteractions.delete(requestId);
      emitInteraction(
        {
          type: "interaction.resolved",
          harness: "copilot",
          sessionId: entry.sessionId,
          runId: entry.runId,
          requestId,
          reason,
        },
        entry.onEvent
      );
    }
  };

  const hasPendingInteractionForRun = (runId) => {
    if (!runId) return false;
    for (const entry of pendingInteractions.values()) {
      if (entry?.runId === runId) return true;
    }
    return false;
  };

  const acpSteerError = (statusCode, code, message) =>
    Object.assign(new Error(message), { statusCode, code });

  const clearDesktopInteractions = (filter = () => true, reason = "resolved") => {
    for (const [requestId, entry] of Array.from(pendingInteractions.entries())) {
      if (entry.interaction?.details?.source !== "copilot-desktop" || !filter(entry, requestId)) continue;
      pendingInteractions.delete(requestId);
      emitInteraction({
        type: "interaction.resolved",
        harness: "copilot",
        sessionId: entry.sessionId,
        runId: "",
        requestId,
        reason,
      });
    }
  };

  const addDesktopInteraction = (sessionId, nativeSessionId, raw, isUserInput = false) => {
    const rawId = typeof raw?.requestId === "string" ? raw.requestId.trim() : "";
    const reqPayload = raw?.request && typeof raw.request === "object" ? raw.request : raw;
    if (!rawId || rawId.length > 300 || !reqPayload || typeof reqPayload !== "object") return null;
    const requestId = `copilot:desktop:${sessionId}:${safeIdSegment(rawId)}`;
    if (pendingInteractions.has(requestId)) return requestId;
    let interaction;
    if (!isUserInput) {
      const schema =
        reqPayload.requestedSchema && typeof reqPayload.requestedSchema === "object"
          ? reqPayload.requestedSchema
          : { type: "object", properties: {} };
      const mode = reqPayload.mode === "url" ? "url" : "form";
      interaction = {
        requestId,
        rawRequestId: rawId,
        harness: "copilot",
        sessionId,
        runId: "",
        source: "observer",
        kind: "form_elicitation",
        mode,
        title: reqPayload._meta?.elicitationSource || reqPayload.elicitationSource
          ? `Copilot Desktop (${reqPayload._meta?.elicitationSource || reqPayload.elicitationSource}) requests information`
          : "Copilot Desktop requests information",
        message: String(reqPayload.message || ""),
        url: String(reqPayload.url || ""),
        schema,
        requestedSchema: schema,
        actions: [
          { id: "accept", label: mode === "url" ? "Completed" : "Submit", style: "primary" },
          { id: "decline", label: "Decline", style: "danger" },
          { id: "cancel", label: "Cancel", style: "secondary" },
        ],
        details: { source: "copilot-desktop", nativeSessionId, mode },
        createdAt: Date.now(),
      };
    } else {
      const questionText = typeof reqPayload.question === "string" ? reqPayload.question.trim() : "";
      if (!questionText) return null;
      const rawChoices = Array.isArray(reqPayload.choices)
        ? reqPayload.choices
        : Array.isArray(reqPayload.options)
        ? reqPayload.options
        : [];
      const options = rawChoices
        .map((choice) => {
          if (typeof choice === "string") return { label: choice, description: "" };
          if (!choice || typeof choice !== "object") return null;
          const label = String(choice.label ?? choice.title ?? choice.text ?? choice.value ?? "").trim();
          if (!label) return null;
          const value = typeof choice.value === "string" && choice.value ? choice.value : "";
          return {
            label,
            description: String(choice.description || ""),
            ...(value ? { value } : {}),
          };
        })
        .filter(Boolean);
      const allowFreeform = reqPayload.allowFreeform !== false || options.length === 0;
      interaction = {
        requestId,
        rawRequestId: rawId,
        harness: "copilot",
        sessionId,
        runId: "",
        source: "observer",
        kind: "user_input",
        title: "Copilot Desktop awaits your input",
        prompt: "",
        questions: [
          {
            id: "answer",
            header: "Copilot Desktop",
            question: questionText,
            options,
            allowFreeform,
            isOther: allowFreeform,
            ...(reqPayload.multiSelect === true || reqPayload.isMultiSelect === true || reqPayload.allowMultiSelect === true
              ? { multiSelect: true }
              : {}),
          },
        ],
        details: { source: "copilot-desktop", nativeSessionId, canDismiss: false },
        createdAt: Date.now(),
      };
    }
    const entry = {
      requestId,
      sessionId,
      nativeSessionId,
      runId: "",
      desktop: true,
      interaction,
      sending: false,
      onEvent: null,
      async reply(body) {
        const result = isUserInput
          ? getDesktopUserInputResponse(interaction, body)
          : getAcpElicitationResponse(interaction, body);
        const res = await dispatchDesktopInteraction({
          sessionId: nativeSessionId,
          copilotHome: copilotDbRoot,
          operation: isUserInput ? "replyUserInput" : "replyElicitation",
          requestId: rawId,
          result,
        });
        if (res?.ok !== true) {
          if (res?.statusCode === 404 && pendingInteractions.get(requestId) === entry) {
            pendingInteractions.delete(requestId);
            emitInteraction({
              type: "interaction.resolved",
              harness: "copilot",
              sessionId,
              runId: "",
              requestId,
              reason: "already_resolved",
            });
          }
          throw Object.assign(
            new Error(res?.error || "Copilot Desktop did not confirm the interaction reply."),
            { statusCode: res?.statusCode || 409, ...(res?.statusCode === 404 ? { notFound: true } : {}) }
          );
        }
      },
    };
    pendingInteractions.set(requestId, entry);
    emitInteraction({
      type: "interaction.requested",
      harness: "copilot",
      sessionId,
      runId: "",
      interaction,
    });
    return requestId;
  };

  const addDesktopPermissionInteraction = (sessionId, nativeSessionId, raw) => {
    const rawId = typeof raw?.requestId === "string" ? raw.requestId.trim() : "";
    const perm = raw?.permissionRequest && typeof raw.permissionRequest === "object" ? raw.permissionRequest : raw;
    if (!rawId || rawId.length > 300 || !perm || typeof perm !== "object") return null;
    const requestId = `copilot:desktop:${sessionId}:perm:${safeIdSegment(rawId)}`;
    if (pendingInteractions.has(requestId)) return requestId;
    const kind = String(perm.kind || "tool");
    const command = String(perm.fullCommandText || perm.command || "");
    const fileName = String(perm.fileName || perm.path || "");
    const intention = String(perm.intention || perm.serverName || perm.toolName || "");
    const active = activeForSession(sessionId) || activeForSession(nativeSessionId);
    const runId = active?.transport === "desktop" ? active.runId || "" : "";
    const interaction = {
      requestId,
      rawRequestId: rawId,
      harness: "copilot",
      sessionId,
      runId,
      source: "observer",
      kind: "approval",
      title: intention ? `Copilot Desktop: ${intention}` : `Copilot Desktop requests ${kind} permission`,
      message: intention || `Allow ${kind} action in Copilot Desktop?`,
      ...(command ? { command } : {}),
      actions: [
        { id: "decline", label: "Deny", style: "danger" },
        { id: "acceptForSession", label: "Allow for session", style: "secondary" },
        { id: "accept", label: "Allow once", style: "primary" },
      ],
      details: {
        source: "copilot-desktop",
        nativeSessionId,
        kind,
        ...(raw?.toolCallId ? { toolCallId: String(raw.toolCallId) } : {}),
        ...(command ? { command } : {}),
        ...(fileName ? { files: [fileName] } : {}),
      },
      createdAt: Date.now(),
    };
    const entry = {
      requestId,
      sessionId,
      nativeSessionId,
      runId,
      desktop: true,
      interaction,
      sending: false,
      onEvent: active?.onEvent || null,
      async reply(body) {
        const decision = String(body?.decision || body?.action || "accept").trim();
        const feedback = typeof body?.note === "string" ? body.note.trim() : typeof body?.feedback === "string" ? body.feedback.trim() : "";
        const result =
          decision === "acceptForSession" || decision === "allow_always"
            ? { kind: "approve-for-session" }
            : decision === "decline" || decision === "deny" || decision === "reject" || decision === "cancel"
            ? { kind: "reject", ...(feedback ? { feedback } : {}) }
            : { kind: "approve-once" };
        const res = await dispatchDesktopInteraction({
          sessionId: nativeSessionId,
          copilotHome: copilotDbRoot,
          operation: "replyPermission",
          requestId: rawId,
          result,
        });
        if (res?.ok !== true) {
          throw Object.assign(
            new Error(res?.error || "Copilot Desktop did not confirm the permission decision."),
            { statusCode: res?.statusCode || 409, ...(res?.statusCode === 404 ? { notFound: true } : {}) }
          );
        }
      },
    };
    pendingInteractions.set(requestId, entry);
    emitInteraction(
      { type: "interaction.requested", harness: "copilot", sessionId, runId, interaction },
      entry.onEvent
    );
    return requestId;
  };

  const addDesktopExitPlanInteraction = (sessionId, nativeSessionId, raw) => {
    const rawId = typeof raw?.requestId === "string" ? raw.requestId.trim() : "";
    const reqPayload = raw?.request && typeof raw.request === "object" ? raw.request : raw;
    if (!rawId || rawId.length > 300 || !reqPayload || typeof reqPayload !== "object") return null;
    const requestId = `copilot:desktop:${sessionId}:plan:${safeIdSegment(rawId)}`;
    if (pendingInteractions.has(requestId)) return requestId;
    const rawActions = Array.isArray(reqPayload.actions) && reqPayload.actions.length
      ? reqPayload.actions.map(String)
      : ["interactive", "autopilot", "exit_only"];
    const actionLabels = {
      interactive: "Approve & Implement",
      autopilot: "Approve (Autopilot)",
      autopilot_fleet: "Approve (Fleet)",
      exit_only: "Exit Plan Only",
    };
    const recommended = String(reqPayload.recommendedAction || "interactive");
    const actions = rawActions.map((id) => ({
      id,
      label: actionLabels[id] || id,
      style: id === recommended ? "primary" : "secondary",
    }));
    actions.push({ id: "reject", label: "Request Changes", style: "danger" });
    const active = activeForSession(sessionId) || activeForSession(nativeSessionId);
    const runId = active?.transport === "desktop" ? active.runId || "" : "";
    const interaction = {
      requestId,
      rawRequestId: rawId,
      harness: "copilot",
      sessionId,
      runId,
      source: "observer",
      kind: "exit_plan_mode",
      title: String(reqPayload.summary || "Copilot Desktop plan ready for review"),
      message: String(reqPayload.planContent || reqPayload.summary || ""),
      actions,
      details: { source: "copilot-desktop", nativeSessionId, recommendedAction: recommended },
      createdAt: Date.now(),
    };
    const entry = {
      requestId,
      sessionId,
      nativeSessionId,
      runId,
      desktop: true,
      interaction,
      sending: false,
      onEvent: active?.onEvent || null,
      async reply(body) {
        const selected = String(body?.action || body?.decision || recommended || "interactive").trim();
        const feedback = typeof body?.feedback === "string" ? body.feedback.trim() : typeof body?.note === "string" ? body.note.trim() : "";
        const rejected = selected === "reject" || selected === "decline" || selected === "deny" || selected === "cancel";
        const result = rejected
          ? { approved: false, ...(feedback ? { feedback } : {}) }
          : {
              approved: true,
              selectedAction: rawActions.includes(selected) ? selected : recommended,
              autoApproveEdits: selected === "autopilot" || selected === "autopilot_fleet",
              ...(feedback ? { feedback } : {}),
            };
        const res = await dispatchDesktopInteraction({
          sessionId: nativeSessionId,
          copilotHome: copilotDbRoot,
          operation: "replyExitPlanMode",
          requestId: rawId,
          result,
        });
        if (res?.ok !== true) {
          throw Object.assign(
            new Error(res?.error || "Copilot Desktop did not confirm the plan review reply."),
            { statusCode: res?.statusCode || 409, ...(res?.statusCode === 404 ? { notFound: true } : {}) }
          );
        }
      },
    };
    pendingInteractions.set(requestId, entry);
    emitInteraction(
      { type: "interaction.requested", harness: "copilot", sessionId, runId, interaction },
      entry.onEvent
    );
    return requestId;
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
      ...(!config.demo && config.mode !== "node" ? {
        desktopOnline: Boolean(desktopSyncBridge?.isWsConnected()),
        desktopAvailable: Boolean(desktopSyncBridge?.hasWsEndpoint()),
      } : {}),
      remote: false,
      safeModes: allowFullAccess() ? [...SAFE_MODES] : SAFE_MODES.filter((m) => m !== "full"),
      defaultMode: "sandbox",
      reasoningEfforts: [...REASONING_EFFORTS],
      supportsStreaming: true,
      supportsSessions: true,
      icon: "copilot"
    };
  };

  let modelCatalog = { until: 0, promise: null };

  const loadModelCatalog = async () => {
    const base = OFFICIAL_COPILOT_MODELS.map((m) => ({ ...m }));
    if (config.demo) return base;
    let cfgModel = "";
    try {
      const cfgPath = assertPathUnderRoots(path.join(copilotDbRoot, "config.json"), [copilotDbRoot]);
      const parsed = JSON.parse(await readBoundedText(cfgPath, 128 * 1024));
      cfgModel = String(parsed?.model || parsed?.defaultModel || "").trim();
    } catch {}
    const modelsUrl = String(
      config.copilotModelsUrl || process.env.HARNESS_HUB_COPILOT_MODELS_URL || ""
    ).trim();
    let discovered = [];
    if (modelsUrl && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(modelsUrl)) {
      try {
        const endpoint = modelsUrl.endsWith("/v1/models")
          ? modelsUrl
          : `${modelsUrl.replace(/\/+$/, "")}/v1/models`;
        const res = await fetch(endpoint, { signal: AbortSignal.timeout(1200) });
        if (res.ok) {
          const payload = await res.json();
          const rawList = Array.isArray(payload?.data)
            ? payload.data
            : Array.isArray(payload?.models)
              ? payload.models
              : [];
          discovered = deduplicateDatedModelSnapshots(
            sanitizeChatModelCatalog(rawList, { excludeMai: true, defaultProvider: "github-copilot" }),
            { preserveIds: cfgModel ? [cfgModel] : [] }
          );
        }
      } catch {}
    }
    const byId = new Map();
    for (const item of [...discovered, ...base]) {
      if (!item?.id || byId.has(item.id)) continue;
      const friendly = formatHumanModelName(item.id, item.displayName || item.name);
      byId.set(item.id, {
        ...item,
        displayName: friendly,
        name: friendly,
        label: item.label || friendly,
      });
    }
    const merged = [...byId.values()];
    if (cfgModel && !/^mai[-_/]/i.test(cfgModel)) {
      const idx = merged.findIndex((m) => m.id === cfgModel);
      const friendlyCfg = formatHumanModelName(cfgModel);
      const chosen = idx >= 0
        ? merged.splice(idx, 1)[0]
        : {
            id: cfgModel,
            displayName: friendlyCfg,
            name: friendlyCfg,
            label: `${friendlyCfg} (Copilot CLI)`,
            provider: "github-copilot",
          };
      for (const m of merged) delete m.default;
      merged.unshift({ ...chosen, default: true });
    } else if (merged.length && !merged.some((m) => m.default)) {
      merged[0].default = true;
    }
    return merged;
  };

  const listModels = async () => {
    const now = Date.now();
    if (!modelCatalog.promise || modelCatalog.until <= now) {
      modelCatalog = { until: now + 30_000, promise: loadModelCatalog() };
    }
    return modelCatalog.promise;
  };

  const saveHubSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    hubFileCache.delete(filePath);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  const readDatabase = async (database, reader) => {
    let db;
    try {
      const dbPath = assertPathUnderRoots(database, [copilotDbRoot]);
      if (!statSync(dbPath).isFile()) return null;
      db = openReadOnlyDb(dbPath, { timeout: 400 });
      if (!db) return null;
      return reader(db);
    } catch {
      return null;
    } finally {
      db?.close();
    }
  };

  const readNativeIndex = (reader) => readDatabase(copilotDbPath, reader);

  const readSessionStoreSummaries = async () => {
    let dbPath;
    try {
      dbPath = assertPathUnderRoots(copilotDbPath, [copilotDbRoot]);
    } catch {
      return null;
    }
    const sig = getSqliteSignature(dbPath);
    if (!sig) return null;
    if (sessionStoreSummariesCache.sig === sig) {
      return sessionStoreSummariesCache;
    }
    const raw = await readNativeIndex((db) => ({
      knownIds: new Set(db.prepare("SELECT id FROM sessions").all().map(({ id }) => id)),
      rows: db.prepare(`SELECT ${INDEXED_SESSION_COLUMNS} FROM sessions s ORDER BY s.updated_at DESC LIMIT ?`).all(MAX_INDEXED_SESSIONS),
    }));
    if (!raw) return null;
    const entries = [];
    for (const row of raw.rows || []) {
      try {
        entries.push({ id: row.id, data: indexedSession(row) });
      } catch {}
    }
    sessionStoreSummariesCache = { sig, knownIds: raw.knownIds, entries, extraById: new Map() };
    return sessionStoreSummariesCache;
  };

  const readNativeSummaryById = async (nativeId, stateDirNames, index) => {
    let sid;
    try {
      sid = safeSessionId(nativeId);
    } catch {
      return null;
    }
    if (!stateDirNames || stateDirNames.has(sid)) {
      const cached = sessionFileCache.get(sid);
      let skipMissing = false;
      if (stateDirNames && cached?.evMissing && cached.confinedDirPath) {
        try {
          const dirStat = lstatSync(cached.confinedDirPath, { bigint: true });
          if (dirStat.isDirectory() && dirStat.mtimeNs === cached.dirMtimeNs) {
            skipMissing = true;
          }
        } catch {}
      }
      if (!skipMissing) {
        try {
          let eventsPath = "";
          let stat = null;
          if (stateDirNames && cached?.confinedEvPath) {
            try {
              const fastStat = lstatSync(cached.confinedEvPath, { bigint: true });
              if (fastStat.isFile()) {
                eventsPath = cached.confinedEvPath;
                stat = fastStat;
              }
            } catch {}
          }
          if (!eventsPath) {
            const confinedDir = cached?.confinedDirPath || assertPathUnderRoots(path.join(copilotStateDir, sid), allowedRoots);
            eventsPath = path.join(confinedDir, "events.jsonl");
            try {
              stat = lstatSync(eventsPath, { bigint: true });
              if (stat.isSymbolicLink()) {
                eventsPath = assertPathUnderRoots(eventsPath, allowedRoots);
                stat = statSync(eventsPath, { bigint: true });
              }
            } catch {
              try {
                const dirStat = lstatSync(confinedDir, { bigint: true });
                if (dirStat.isDirectory()) {
                  upsertSessionFileCache(sid, { confinedDirPath: confinedDir, dirMtimeNs: dirStat.mtimeNs, evMissing: true, confinedEvPath: "" });
                }
              } catch {}
            }
          }
          if (stat?.isFile()) {
            const data = await readCachedParsedEvents(eventsPath, sid, stat, { deepCloneMessages: false });
            upsertSessionFileCache(sid, { confinedEvPath: eventsPath, evMissing: false });
            if (data.messages.length || data.desktopTurn) return { sid, eventsPath, data };
          }
        } catch {}
      }
    }
    if (index && !index.knownIds.has(sid)) return null;
    if (index?.extraById?.has(sid)) {
      const cached = index.extraById.get(sid);
      return cached ? { sid, data: { session: { ...cached.session }, messages: [] } } : null;
    }
    const fetched = await readNativeIndex((db) => {
      const row = db.prepare(`SELECT ${INDEXED_SESSION_COLUMNS} FROM sessions s WHERE s.id = ?`).get(sid);
      return row ? indexedSession(row) : null;
    });
    if (index?.extraById) {
      index.extraById.set(sid, fetched || null);
    }
    return fetched ? { sid, data: { session: { ...fetched.session }, messages: [] } } : null;
  };

  const inspectDesktopDbSchema = (db, mtimeMs = 0) => {
    if (desktopSchemaCache.schema && desktopSchemaCache.mtimeMs === mtimeMs) {
      return desktopSchemaCache.schema;
    }
    const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name));
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name)
    );
    const wsCols = tables.has("workspaces")
      ? new Set(db.prepare("PRAGMA table_info(workspaces)").all().map((c) => c.name))
      : new Set();
    const wtCols = tables.has("worktrees")
      ? new Set(db.prepare("PRAGMA table_info(worktrees)").all().map((c) => c.name))
      : new Set();
    const projCols = tables.has("projects")
      ? new Set(db.prepare("PRAGMA table_info(projects)").all().map((c) => c.name))
      : new Set();

    let workspaceCwdExpr = "NULL AS workspace_cwd";
    let projectCwdExpr = "NULL AS project_cwd";
    if (wsCols.has("session_id")) {
      const wsCandidates = [];
      const wsJoins = [];
      if (wsCols.has("worktree_path")) wsCandidates.push("NULLIF(w.worktree_path, '')");
      if (wsCols.has("worktree_id") && wtCols.has("id") && wtCols.has("path")) {
        wsJoins.push("LEFT JOIN worktrees wt ON wt.id = w.worktree_id");
        wsCandidates.push("NULLIF(wt.path, '')");
      }
      if (wsCols.has("source_path")) wsCandidates.push("NULLIF(w.source_path, '')");
      if (wsCandidates.length > 0) {
        workspaceCwdExpr = `(SELECT COALESCE(${wsCandidates.join(", ")}) FROM workspaces w ${wsJoins.join(" ")} WHERE w.session_id = s.id LIMIT 1) AS workspace_cwd`;
      }
      if (wsCols.has("project_id") && projCols.has("id") && projCols.has("main_repo_path")) {
        projectCwdExpr = "(SELECT p.main_repo_path FROM workspaces w JOIN projects p ON p.id = w.project_id WHERE w.session_id = s.id LIMIT 1) AS project_cwd";
      }
    }

    const selectCols = [
      "s.id",
      cols.has("is_running") ? "s.is_running" : "0 AS is_running",
      cols.has("was_interrupted") ? "s.was_interrupted" : "0 AS was_interrupted",
      cols.has("updated_at") ? "s.updated_at" : "NULL AS updated_at",
      cols.has("created_at") ? "s.created_at" : "NULL AS created_at",
      cols.has("title") ? "s.title" : "NULL AS title",
      cols.has("title_source") ? "s.title_source" : "NULL AS title_source",
      cols.has("model") ? "s.model" : "NULL AS model",
      cols.has("reasoning_effort") ? "s.reasoning_effort" : "NULL AS reasoning_effort",
      cols.has("archived_at") ? "s.archived_at" : "NULL AS archived_at",
      workspaceCwdExpr,
      projectCwdExpr,
    ].join(", ");
    const schema = { cols, selectCols, hasArchived: cols.has("archived_at"), hasUpdatedAt: cols.has("updated_at") };
    desktopSchemaCache = { mtimeMs, schema };
    return schema;
  };

  const readDesktopSession = async (sid) => {
    const stat = await fs.stat(desktopDbPath).catch(() => null);
    if (!stat?.isFile()) return null;
    return readDatabase(desktopDbPath, (db) => {
      const { selectCols } = inspectDesktopDbSchema(db, stat.mtimeMs);
      return (
        db.prepare(`SELECT ${selectCols} FROM sessions s WHERE s.id = ?`).get(sid) ||
        db.prepare(`SELECT ${selectCols} FROM sessions s WHERE LOWER(s.id) = LOWER(?)`).get(sid) ||
        null
      );
    });
  };

  const readDesktopSessionsMap = async ({ runningOnly = false } = {}) => {
    let dbPath;
    try {
      dbPath = assertPathUnderRoots(desktopDbPath, [copilotDbRoot]);
    } catch {
      return null;
    }
    const sig = getSqliteSignature(dbPath);
    if (!sig) return null;
    if (runningOnly && desktopDbSessionsCache.runningSig === sig && desktopDbSessionsCache.runningMap) {
      return new Map(desktopDbSessionsCache.runningMap);
    }
    if (!runningOnly && desktopDbSessionsCache.allSig === sig && desktopDbSessionsCache.allMap) {
      return new Map(desktopDbSessionsCache.allMap);
    }
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(dbPath).mtimeMs;
    } catch {
      return null;
    }
    const map = await readDatabase(desktopDbPath, (db) => {
      const { selectCols, hasArchived, hasUpdatedAt } = inspectDesktopDbSchema(db, mtimeMs);
      const where = runningOnly ? "WHERE s.is_running = 1" : "";
      const order = hasUpdatedAt ? "ORDER BY s.updated_at DESC" : "";
      const limit = runningOnly ? "" : `LIMIT ${MAX_INDEXED_SESSIONS}`;
      const rows = db.prepare(`SELECT ${selectCols} FROM sessions s ${where} ${order} ${limit}`).all();
      const sessions = new Map(rows.map((row) => [row.id, {
        ...row,
        _plainTitle: row.title ? toPlainPreview(String(row.title).trim(), 80) : "",
        _plainTitle72: row.title ? toPlainPreview(String(row.title).trim(), 72) : "",
        _updatedAtMs: row.updated_at ? nativeTimeMs(row.updated_at) : 0,
        _createdAtMs: row.created_at ? nativeTimeMs(row.created_at) : 0,
      }]));
      if (!runningOnly && hasArchived) {
        for (const row of db.prepare("SELECT id, archived_at FROM sessions WHERE archived_at IS NOT NULL AND archived_at <> ''").iterate()) {
          if (!sessions.has(row.id)) sessions.set(row.id, row);
        }
      }
      return sessions;
    });
    if (!map) return null;
    if (runningOnly) {
      desktopDbSessionsCache.runningSig = sig;
      desktopDbSessionsCache.runningMap = map;
    } else {
      desktopDbSessionsCache.allSig = sig;
      desktopDbSessionsCache.allMap = map;
    }
    return new Map(map);
  };

  const readRunningDesktopSessions = () => readDesktopSessionsMap({ runningOnly: true });

  const readWorkspaceYamlMeta = async (sid, stateDirNames = null) => {
    try {
      const cleanSid = safeSessionId(sid);
      if (stateDirNames && !stateDirNames.has(cleanSid)) return null;
      const cached = sessionFileCache.get(cleanSid);
      if (stateDirNames && cached?.confinedWsPath) {
        try {
          const fastStat = lstatSync(cached.confinedWsPath, { bigint: true });
          if (
            fastStat.isFile() &&
            cached.wsSize === Number(fastStat.size) &&
            cached.wsMtimeNs === fastStat.mtimeNs
          ) {
            return cached.wsMeta ? { ...cached.wsMeta } : null;
          }
        } catch {
          // Fall through to full confined resolution
        }
      }
      const wsPath = assertPathUnderRoots(path.join(copilotStateDir, cleanSid, "workspace.yaml"), allowedRoots);
      let stat;
      try {
        stat = statSync(wsPath, { bigint: true });
        if (!stat.isFile()) return null;
      } catch {
        if (cached && cached.wsMeta !== null) {
          upsertSessionFileCache(cleanSid, { confinedWsPath: "", wsMtimeMs: -1, wsMtimeNs: null, wsSize: -1, wsMeta: null });
        }
        return null;
      }
      const mtimeMs = Number(stat.mtimeNs) / 1e6;
      const size = Number(stat.size);
      if (
        cached &&
        cached.wsMtimeMs === mtimeMs &&
        cached.wsSize === size &&
        cached.wsMtimeNs === stat.mtimeNs
      ) {
        upsertSessionFileCache(cleanSid, { confinedWsPath: wsPath });
        return cached.wsMeta ? { ...cached.wsMeta } : null;
      }
      const raw = await fs.readFile(wsPath, "utf8");
      const pick = (key) => {
        const m = new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m").exec(raw);
        if (!m) return "";
        return m[1].replace(/^(['"])(.*)\1$/, "$2").trim();
      };
      const name = pick("name");
      const wsMeta = {
        name,
        _plainName: name ? toPlainPreview(name, 80) : "",
        _plainName72: name ? toPlainPreview(name, 72) : "",
        userNamed: /^user_named:\s*true\s*$/m.test(raw),
        clientName: pick("client_name"),
        cwd: stripWinVerbatimPrefix(pick("cwd") || pick("git_root")),
      };
      upsertSessionFileCache(cleanSid, {
        confinedWsPath: wsPath,
        wsMtimeMs: mtimeMs,
        wsMtimeNs: stat.mtimeNs,
        wsSize: size,
        wsMeta,
      });
      return { ...wsMeta };
    } catch {
      return null;
    }
  };

  const readCachedParsedEvents = async (eventsPath, sessionId, stat, { deepCloneMessages = true, full = false } = {}) => {
    const size = Number(stat.size);
    const version = eventsVersion(stat);
    const maxBytes = full ? Infinity : MAX_EVENTS_BYTES;
    const mode = full || size <= MAX_EVENTS_BYTES ? "full" : "bounded";
    const cached = sessionFileCache.get(sessionId);
    const cachedReads = cached?.eventReads;
    if (cachedReads?.eventsPath === eventsPath && cachedReads.version === version && cachedReads[mode]) {
      upsertSessionFileCache(sessionId, {});
      return cloneParsedEvents(cachedReads[mode], { deepCloneMessages });
    }
    const key = `${eventsPath}\0${sessionId}\0${version}\0${mode}`;
    let read = eventReadsInFlight.get(key);
    if (!read) {
      const times = {
        mtimeMs: Number(stat.mtimeNs) / 1e6,
        birthtimeMs: Number(stat.birthtimeNs || stat.mtimeNs) / 1e6,
      };
      const load = async () => {
        const parsed = size >= LARGE_EVENTS_BYTES
          ? await parseEventsInWorker(eventsPath, sessionId, times, maxBytes)
          : parseCopilotEvents(await readBoundedText(eventsPath, maxBytes), sessionId, times);
        const current = await fs.stat(eventsPath, { bigint: true }).catch(() => null);
        if (current && eventsVersion(current) === version) {
          const previous = sessionFileCache.get(sessionId)?.eventReads;
          const sameVersion = previous?.version === version && previous.eventsPath === eventsPath;
          upsertSessionFileCache(sessionId, {
            eventReads: { ...(sameVersion ? previous : {}), eventsPath, version, [mode]: parsed },
          });
        }
        return parsed;
      };
      read = load().finally(() => eventReadsInFlight.delete(key));
      eventReadsInFlight.set(key, read);
    }
    return cloneParsedEvents(await read, { deepCloneMessages });
  };

  let desktopSyncBridge = null;

  function getLiveDesktopStreamEntry(sessionId) {
    const raw = String(sessionId || "").trim();
    if (!raw) return null;
    return liveDesktopStreams.get(raw.toLowerCase()) || liveDesktopStreams.get(raw) || null;
  }

  function getLiveDesktopStreamStatus(sessionId) {
    const st = getLiveDesktopStreamEntry(sessionId);
    if (!st || !st.connected || typeof st.turnActive !== "boolean") return null;
    const turnId = typeof st.activeTurnId === "string" && st.activeTurnId.startsWith("desktop:")
      ? st.activeTurnId
      : "";
    return {
      connected: true,
      turnActive: st.turnActive,
      hasBackgroundWork: Boolean(st.hasBackgroundWork),
      updatedAtMs: Number(st.liveUpdatedAtMs || 0),
      turnId,
    };
  }

  function isOwnDesktopTurnRunning(liveTurnId, turn) {
    if (!liveTurnId) return false;
    const diskSettled = Boolean(turn?.settledAtMs && turn.settledAtMs >= Number(turn.startedAtMs || 0));
    return !diskSettled || liveTurnId !== turn?.id;
  }

  function syncDesktopStopNow(sid, cwdFallback = "", opts = {}) {
    if (!sid || !canSyncDesktopDb()) return;
    try {
      const cleanSid = safeSessionId(sid);
      const syncRes = syncSessionToDesktopDb({
        copilotHome: copilotDbRoot,
        copilotStateDir,
        sessionId: cleanSid,
        workDir: cwdFallback,
        title: opts.title || "",
        prompt: opts.prompt || "",
        model: opts.model || "",
        reasoningEffort: opts.reasoningEffort || "",
        isRunning: false,
        titleSource: opts.titleSource || "",
        publishToDesktop: true,
        ensureStateDir: false,
      });
      if (syncRes.synced) {
        desktopDbSessionsCache = { allSig: "", allMap: null, runningSig: "", runningMap: null };
        desktopSyncBridge?.requestDesktopSidebarRefresh(syncRes);
      }
    } catch {}
  }

  const publishSessionToDesktop = async (sid, cwdFallback = "", opts = {}) => {
    if (!canSyncDesktopDb()) return;
    try {
      const cleanSid = safeSessionId(sid);
      const dir = assertPathUnderRoots(path.join(copilotStateDir, cleanSid), allowedRoots);
      const stat = await fs.stat(dir).catch(() => null);
      const syncRes = syncSessionToDesktopDb({
        copilotHome: copilotDbRoot,
        copilotStateDir,
        sessionId: cleanSid,
        workDir: cwdFallback,
        title: opts.title || "",
        prompt: opts.prompt || "",
        model: opts.model || "",
        reasoningEffort: opts.reasoningEffort || "",
        isRunning: opts.isRunning,
        titleSource: opts.titleSource || "",
        publishToDesktop: true,
        ensureStateDir: Boolean(opts.ensureStateDir || stat?.isDirectory()),
      });
      if (syncRes.synced) {
        desktopDbSessionsCache = { allSig: "", allMap: null, runningSig: "", runningMap: null };
        desktopSyncBridge?.requestDesktopSidebarRefresh(syncRes);
      } else if (stat?.isDirectory()) {
        const wsPath = path.join(dir, "workspace.yaml");
        let raw = await fs.readFile(wsPath, "utf8").catch(() => "");
        if (!raw) {
          const nowIso = new Date().toISOString();
          raw = [
            `id: ${cleanSid}`,
            ...(cwdFallback ? [`cwd: ${cwdFallback}`] : []),
            "client_name: github/cli",
            `created_at: ${nowIso}`,
            `updated_at: ${nowIso}`,
            "",
          ].join("\n");
          await writeFileAtomic(wsPath, raw, { mode: 0o600 });
          sessionFileCache.delete(cleanSid);
        } else if (!/^client_name:/m.test(raw)) {
          raw = raw.replace(/\s*$/, "\nclient_name: github/cli\n");
          await writeFileAtomic(wsPath, raw, { mode: 0o600 });
          sessionFileCache.delete(cleanSid);
        }
      }
    } catch {}
  };

  function getRunningDesktopTurnId(desktop, turn, nativeSid = "") {
    const liveStream = nativeSid ? getLiveDesktopStreamStatus(nativeSid) : null;
    const liveTurn = liveStream?.turnId || "";
    const diskSettled = turn?.settledAtMs && turn.settledAtMs >= Number(turn.startedAtMs || 0);
    if (diskSettled && (!liveTurn || liveTurn === turn.id)) return null;
    if (liveTurn && liveStream?.turnActive !== false) return liveTurn;
    const isRunning = resolveCopilotDesktopRunning({
      nativeRunning: Boolean(desktop?.is_running),
      nativeUpdatedAtMs: desktop?.updated_at ? nativeTimeMs(desktop.updated_at, 0) : 0,
      activity: nativeSid ? desktopSyncBridge?.getWsSessionActivity(nativeSid) : null,
      liveStream,
      turn,
    });
    // The App updates its running flag before the new prompt reaches the transcript.
    if (!isRunning || !turn) return null;
    const refMs = Math.max(
      desktop?.updated_at ? nativeTimeMs(desktop.updated_at) : 0,
      (nativeSid && desktopSyncBridge?.getWsSessionActivity(nativeSid)?.updatedAtMs) || 0
    );
    return turn.endedAtMs && refMs && turn.endedAtMs < refMs ? null : turn.id;
  }

  function desktopCanSteer({ turn, model = "", live = null } = {}) {
    if (turn?.fusionActive || turn?.waitingInput || live?.turnState?.fusionActive || live?.turnState?.waitingInput) return false;
    if (typeof live?.canSteer === "boolean") return live.canSteer;
    return !["auto", "hydrafusion"].includes(String(live?.model || model || "").trim().toLowerCase());
  }

  function applyDesktopStatus(data, desktop, wsMeta = null, steerCheck = desktopSteeringAvailable) {
    const nativeId = data?.session?.nativeSessionId || data?.session?.id || "";
    const activity = nativeId ? desktopSyncBridge?.getWsSessionActivity(nativeId) : null;
    const liveStream = nativeId ? getLiveDesktopStreamStatus(nativeId) : null;
    const liveTurn = liveStream?.turnId || "";
    const turn = data?.desktopTurn;
    const running = resolveCopilotDesktopRunning({
      nativeRunning: Boolean(desktop?.is_running),
      nativeUpdatedAtMs: desktop?.updated_at ? nativeTimeMs(desktop.updated_at, 0) : 0,
      activity,
      liveStream,
      turn,
      ownRunning: isOwnDesktopTurnRunning(liveTurn, turn),
    });
    if (!desktop && !wsMeta && !activity && !liveTurn && !liveStream?.turnActive && !liveStream?.hasBackgroundWork) return data;
    const nextSession = { ...data.session };
    if (desktop || wsMeta?.clientName) nextSession.desktopRegistered = true;
    const liveBridge = steerCheck(nextSession.nativeSessionId || nextSession.id);
    if (liveBridge) {
      nextSession.desktopLiveBridge = true;
      nextSession.nativeResumeMode = "shared";
    }
    const resolvedCwd = stripWinVerbatimPrefix(
      String(wsMeta?.cwd || desktop?.workspace_cwd || desktop?.project_cwd || "")
    );
    if (resolvedCwd && (!nextSession.cwd || nextSession.cwd === process.cwd())) {
      nextSession.cwd = resolvedCwd;
    }
    if (desktop?.model && (!nextSession.model || nextSession.model === "claude-sonnet-4.5")) {
      nextSession.model = String(desktop.model);
    }
    if (desktop?.reasoning_effort && !nextSession.reasoningEffort) {
      nextSession.reasoningEffort = normalizeCopilotEffort(desktop.reasoning_effort);
    }
    const explicitPlainTitle =
      wsMeta?.userNamed && wsMeta.name
        ? (wsMeta._plainName ?? toPlainPreview(wsMeta.name, 80))
        : desktop?.title_source === "user" && desktop.title
        ? (desktop._plainTitle ?? toPlainPreview(String(desktop.title).trim(), 80))
        : "";
    const autoPlainTitle = desktop?.title
      ? (desktop._plainTitle ?? toPlainPreview(String(desktop.title).trim(), 80))
      : wsMeta?.name
      ? (wsMeta._plainName ?? toPlainPreview(wsMeta.name, 80))
      : "";
    if (explicitPlainTitle) {
      nextSession.title = explicitPlainTitle;
      nextSession.nativeTitle = nextSession.title;
    } else if (autoPlainTitle) {
      nextSession.nativeTitle = autoPlainTitle;
      if (isGenericSessionTitle(nextSession.title, "Copilot", [nextSession.id, nextSession.nativeSessionId])) {
        nextSession.title = nextSession.nativeTitle;
      }
    }
    if (desktop?.updated_at) {
      const desktopUpdatedMs = desktop._updatedAtMs ?? nativeTimeMs(desktop.updated_at);
      nextSession.updatedAtMs = Math.max(nextSession.updatedAtMs || 0, desktopUpdatedMs);
    }
    if (desktop?.created_at) {
      const desktopCreatedMs = desktop._createdAtMs || nativeTimeMs(desktop.created_at, nextSession.createdAtMs);
      if (!nextSession.createdAtMs || desktopCreatedMs < nextSession.createdAtMs) {
        nextSession.createdAtMs = desktopCreatedMs;
      }
    }
    if (desktop || activity || liveTurn || liveStream?.turnActive || liveStream?.hasBackgroundWork) {
      nextSession.status = running ? "running" : "idle";
    }
    return { ...data, session: nextSession };
  }

  const readNativeSessionById = async (nativeId) => {
    let sid;
    try {
      sid = safeSessionId(nativeId);
      const eventsPath = assertPathUnderRoots(path.join(copilotStateDir, sid, "events.jsonl"), allowedRoots);
      const stat = await fs.stat(eventsPath, { bigint: true });
      const data = await readCachedParsedEvents(eventsPath, sid, stat, { full: true });
      if (data.messages.length || data.desktopTurn) return { sid, eventsPath, data };
    } catch {}
    if (!sid) return null;
    return readNativeIndex((db) => {
      const row =
        db.prepare(`SELECT ${INDEXED_SESSION_COLUMNS} FROM sessions s WHERE s.id = ?`).get(sid) ||
        db.prepare(`SELECT ${INDEXED_SESSION_COLUMNS} FROM sessions s WHERE LOWER(s.id) = LOWER(?)`).get(sid);
      if (!row) return null;
      const turns = db.prepare(`SELECT turn_index, user_message, assistant_response, timestamp FROM turns
        WHERE session_id = ? ORDER BY turn_index DESC LIMIT 2500`).all(row.id).reverse();
      return { sid: row.id, data: indexedSession(row, turns) };
    });
  };

  const scanLocalSessions = async ({ targetId = "" } = {}) => {
    const map = new Map();
    const aliasToCanonical = new Map();
    const steerCheck = targetId ? desktopSteeringAvailable : buildLiveDesktopSteerCheck();
    try {
      const files = readdirSync(hubStoreDir);
      for (const file of files) {
        if (!/\.json$/i.test(file)) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const stat = statSync(full, { bigint: true });
          const size = Number(stat.size);
          let parsed = null;
          const cachedHub = hubFileCache.get(full);
          if (cachedHub && cachedHub.mtimeNs === stat.mtimeNs && cachedHub.size === size) {
            parsed = {
              ...cachedHub.parsed,
              session: { ...cachedHub.parsed.session },
              messages: Array.isArray(cachedHub.parsed.messages) ? cachedHub.parsed.messages.slice() : [],
            };
          } else {
            const rawParsed = JSON.parse(await fs.readFile(full, "utf8"));
            if (rawParsed?.session?.id) {
              hubFileCache.delete(full);
              if (hubFileCache.size >= HUB_FILE_CACHE_MAX) {
                hubFileCache.delete(hubFileCache.keys().next().value);
              }
              hubFileCache.set(full, { mtimeNs: stat.mtimeNs, size, parsed: rawParsed });
              parsed = {
                ...rawParsed,
                session: { ...rawParsed.session },
                messages: Array.isArray(rawParsed.messages) ? rawParsed.messages.slice() : [],
              };
            }
          }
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

    const addNative = ({ sid, eventsPath, data, desktop, wsMeta }) => {
      if (!targetId && desktop?.archived_at) return;
      data = applyDesktopStatus(data, desktop, wsMeta, steerCheck);
      const canonicalId = targetId && map.get(targetId)?.data.cliSessionId === sid ? targetId
        : map.has(sid) ? sid : aliasToCanonical.get(sid);
      const existing = canonicalId ? map.get(canonicalId) : null;
      if (existing?.kind === "hub") {
        existing.data = mergeHubWithNative(existing.rawHubData, data, {
          nativeId: sid, isRunning: isHubRecordRunning(existing.rawHubData),
        });
        existing.desktop = desktop;
        existing.wsMeta = wsMeta;
        existing.desktopTurn = data.desktopTurn;
        existing.nativeData = data;
        aliasToCanonical.set(sid, canonicalId);
      } else if (!map.has(sid)) {
        map.set(sid, { kind: "native", filePath: eventsPath, data, desktop, wsMeta, desktopTurn: data.desktopTurn, nativeData: data });
      }
    };

    if (targetId) {
      const lookupId = map.get(targetId)?.data.cliSessionId || targetId;
      const [session, desktop, wsMeta] = await Promise.all([
        readNativeSessionById(lookupId),
        readDesktopSession(lookupId),
        readWorkspaceYamlMeta(lookupId),
      ]);
      if (session) addNative({ ...session, desktop, wsMeta });
      else if (map.has(targetId)) {
        const record = map.get(targetId);
        record.data = applyDesktopStatus(record.data, desktop, wsMeta, steerCheck);
        record.desktop = desktop;
        record.wsMeta = wsMeta;
      } else if (desktop && !desktop.archived_at) {
        const updatedAtMs = nativeTimeMs(desktop.updated_at, Date.now());
        const createdAtMs = nativeTimeMs(desktop.created_at, updatedAtMs);
        addNative({
          sid: lookupId,
          desktop,
          wsMeta,
          data: {
            session: {
              id: lookupId,
              nativeSessionId: lookupId,
              nativeClient: "copilot",
              nativeResumeMode: steerCheck(lookupId) ? "shared" : "after-turn",
              harness: "copilot",
              title: toPlainPreview(desktop.title || wsMeta?.name || "", 72) || `Copilot ${lookupId.slice(0, 12)}`,
              preview: "",
              cwd: stripWinVerbatimPrefix(String(wsMeta?.cwd || desktop.workspace_cwd || desktop.project_cwd || "")),
              model: String(desktop.model || "claude-sonnet-4.5"),
              reasoningEffort: normalizeCopilotEffort(desktop.reasoning_effort),
              status: desktop.is_running ? "running" : "idle",
              createdAtMs,
              updatedAtMs,
            },
            messages: [],
          },
        });
      }
      return { map, aliasToCanonical, steerCheck };
    }

    let stateDirs = [];
    let stateDirNames = null;
    try {
      stateDirs = readdirSync(copilotStateDir, { withFileTypes: true });
      stateDirNames = new Set();
      for (const dir of stateDirs) {
        if (dir.isDirectory()) stateDirNames.add(dir.name);
      }
    } catch {
      stateDirNames = new Set();
    }

    const [index, desktopSessions] = await Promise.all([
      readSessionStoreSummaries(),
      readDesktopSessionsMap(),
    ]);
    for (const entry of index?.entries || []) {
      const desktop = desktopSessions?.get(entry.id);
      if (desktop?.archived_at) continue;
      const wsMeta = await readWorkspaceYamlMeta(entry.id, stateDirNames);
      try {
        addNative({
          sid: entry.id,
          data: { session: { ...entry.data.session }, messages: [] },
          desktop,
          wsMeta,
        });
      } catch {}
    }
    for (const [sid, desktop] of desktopSessions || []) {
      if (desktop?.archived_at) continue;
      const canonical = map.has(sid) ? sid : aliasToCanonical.get(sid);
      if (canonical && map.get(canonical)?.desktop) continue;
      const [session, wsMeta] = await Promise.all([
        readNativeSummaryById(sid, stateDirNames, index),
        readWorkspaceYamlMeta(sid, stateDirNames),
      ]);
      if (session) {
        addNative({ ...session, desktop, wsMeta });
      } else if (desktop.title || desktop.is_running) {
        const updatedAtMs = nativeTimeMs(desktop.updated_at, Date.now());
        const createdAtMs = nativeTimeMs(desktop.created_at, updatedAtMs);
        addNative({
          sid,
          desktop,
          wsMeta,
          data: {
            session: {
              id: sid,
              nativeSessionId: sid,
              nativeClient: "copilot",
              nativeResumeMode: steerCheck(sid) ? "shared" : "after-turn",
              harness: "copilot",
              title: toPlainPreview(desktop.title || wsMeta?.name || "", 72) || `Copilot ${sid.slice(0, 12)}`,
              preview: "",
              cwd: stripWinVerbatimPrefix(String(wsMeta?.cwd || desktop.workspace_cwd || desktop.project_cwd || "")),
              model: String(desktop.model || "claude-sonnet-4.5"),
              reasoningEffort: normalizeCopilotEffort(desktop.reasoning_effort),
              status: desktop.is_running ? "running" : "idle",
              createdAtMs,
              updatedAtMs,
            },
            messages: [],
          },
        });
      }
    }

    if (stateDirs.length > 0) {
      const candidates = [];
      for (const dir of stateDirs) {
        if (!dir.isDirectory() || index?.knownIds.has(dir.name)) continue;
        try {
          const sid = safeSessionId(dir.name);
          if (desktopSessions?.get(sid)?.archived_at) continue;
          const cached = sessionFileCache.get(sid);
          if (cached?.evMissing && cached.confinedDirPath) {
            try {
              const dirStat = lstatSync(cached.confinedDirPath, { bigint: true });
              if (dirStat.isDirectory() && dirStat.mtimeNs === cached.dirMtimeNs) continue;
            } catch {}
          }
          let eventsPath = "";
          let stat = null;
          if (cached?.confinedEvPath) {
            try {
              const fastStat = lstatSync(cached.confinedEvPath, { bigint: true });
              if (fastStat.isFile()) {
                eventsPath = cached.confinedEvPath;
                stat = fastStat;
              }
            } catch {}
          }
          if (!eventsPath) {
            const confinedDir = cached?.confinedDirPath || assertPathUnderRoots(path.join(copilotStateDir, sid), allowedRoots);
            eventsPath = path.join(confinedDir, "events.jsonl");
            try {
              stat = lstatSync(eventsPath, { bigint: true });
              if (stat.isSymbolicLink()) {
                eventsPath = assertPathUnderRoots(eventsPath, allowedRoots);
                stat = statSync(eventsPath, { bigint: true });
              }
            } catch {
              try {
                const dirStat = lstatSync(confinedDir, { bigint: true });
                if (dirStat.isDirectory()) {
                  upsertSessionFileCache(sid, { confinedDirPath: confinedDir, dirMtimeNs: dirStat.mtimeNs, evMissing: true, confinedEvPath: "" });
                }
              } catch {}
              continue;
            }
          }
          const mtimeMs = Number(stat.mtimeNs) / 1e6;
          candidates.push({ sid, eventsPath, stat, mtimeMs });
        } catch {
          // ignore invalid or missing events file
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const { sid, eventsPath, stat } of candidates.slice(0, 60)) {
        try {
          const [data, wsMeta] = await Promise.all([
            readCachedParsedEvents(eventsPath, sid, stat, { deepCloneMessages: false }),
            readWorkspaceYamlMeta(sid, stateDirNames),
          ]);
          upsertSessionFileCache(sid, { confinedEvPath: eventsPath });
          addNative({ sid, eventsPath, data, desktop: desktopSessions?.get(sid), wsMeta });
        } catch {
          // ignore invalid or missing events file
        }
      }
    }
    for (const [id, { data }] of map) {
      const nativeId = data.cliSessionId || data.session.nativeSessionId || id;
      if (desktopSessions?.get(nativeId)?.archived_at) map.delete(id);
    }
    return { map, aliasToCanonical, steerCheck };
  };

  function sessionWorkspace(entry, activeCwd = "") {
    const observed = entry.nativeData?.session;
    const observedCwd = (observed?.projectCwd ?? observed?.cwd) || entry.wsMeta?.cwd || "";
    const desktopCwd = stripWinVerbatimPrefix(String(entry.desktop?.workspace_cwd || entry.desktop?.project_cwd || ""));
    const chatRoot = path.join(copilotDbRoot, "chats") + path.sep;
    const stored = entry.rawHubData?.session;
    return activeCwd ||
      (path.isAbsolute(observedCwd) && !observedCwd.startsWith(chatRoot) ? observedCwd : desktopCwd) ||
      (stored?.projectCwd ?? stored?.cwd) || observedCwd;
  }

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const { map, steerCheck = desktopSteeringAvailable } = await scanLocalSessions();
    const q = String(search || "").trim().toLowerCase();
    let list = Array.from(map.values(), (entry) => {
      const { data } = entry;
      const session = { ...data.session, projectCwd: sessionWorkspace(entry) };
      return data.cliSessionId ? {
          ...session,
          nativeSessionId: data.cliSessionId,
          nativeClient: "copilot",
          nativeResumeMode: steerCheck(data.cliSessionId) ? "shared" : "after-turn",
        } : session;
    });
    if (q) {
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.preview.toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q) || s.projectCwd.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list.slice(0, Math.max(1, Number(limit) || 80));
  };

  const getSessionDetail = async (sessionId, { limit = Infinity, includeNativeMessages = false } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const maxLimit = transcriptMessageLimit(limit, Infinity);
    const { map, aliasToCanonical } = await scanLocalSessions({ targetId: cleanId });
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    if (!found) {
      const err = new Error(`Copilot session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const { desktop, wsMeta, desktopTurn, nativeData } = found;
    const nativeSessionId = found.data.cliSessionId || found.data.session.nativeSessionId || cleanId;
    const active = activeForSession(canonicalId) || activeForSession(nativeSessionId);
    const liveEntry = getLiveDesktopStreamEntry(nativeSessionId);
    const liveStream = getLiveDesktopStreamStatus(nativeSessionId);
    const externalRunning = !active && resolveCopilotDesktopRunning({
      nativeRunning: Boolean(desktop?.is_running),
      nativeUpdatedAtMs: desktop?.updated_at ? nativeTimeMs(desktop.updated_at, 0) : 0,
      activity: desktopSyncBridge?.getWsSessionActivity(nativeSessionId),
      liveStream,
      turn: desktopTurn,
      ownRunning: isOwnDesktopTurnRunning(liveStream?.turnId || "", desktopTurn),
    });
    const activeDesktopTurnId = externalRunning ? getRunningDesktopTurnId(desktop, desktopTurn, nativeSessionId) : null;
    const liveBridge = desktopSteeringAvailable(nativeSessionId);
    const activeTurnId = (active?.transport === "desktop" ? active.desktopSteerTurnId : active?.turnId) || activeDesktopTurnId;
    const currentDesktopTurn = desktopTurn?.id === activeTurnId ? desktopTurn : null;
    const canSteerDesktop = desktopCanSteer({ turn: currentDesktopTurn, model: found.data.session.model, live: liveEntry });
    const wsAbortAvailable = Boolean(!config.demo && config.mode !== "node" && desktopSyncBridge?.hasWsEndpoint());
    const desktopRegistered = Boolean(desktop || wsMeta?.clientName === "github/cli" || liveBridge);
    const endedAtMs = desktopTurn?.endedAtMs || (desktop?.was_interrupted ? nativeTimeMs(desktop.updated_at) : 0);
    const allMessages = found.data.messages || [];
    const totalMessages = allMessages.length;
    const archived = Boolean(desktop?.archived_at);
    const projectCwd = sessionWorkspace(found, active?.record?.session?.projectCwd);
    const session = { ...found.data.session, projectCwd, ...(archived ? { archived, status: "archived" } : {}) };
    return {
      session: found.data.cliSessionId
        ? {
            ...session,
            nativeSessionId: found.data.cliSessionId,
            nativeClient: "copilot",
            nativeResumeMode: liveBridge ? "shared" : "after-turn",
            stepCount: totalMessages,
            totalMessageCount: totalMessages,
          }
        : {
            ...session,
            nativeResumeMode: liveBridge ? "shared" : (found.data.session.nativeResumeMode || "after-turn"),
            stepCount: totalMessages,
            totalMessageCount: totalMessages,
          },
      messages: allMessages.slice(-maxLimit),
      artifacts: [],
      canReply: !archived,
      desktopRegistered,
      desktopLiveBridge: liveBridge,
      activeTurnId,
      ...(includeNativeMessages && nativeData?.messages?.length
        ? { nativeMessages: nativeData.messages.slice(-maxLimit) }
        : {}),
      ...(includeNativeMessages && !active && !externalRunning && nativeData?.nativeInterruptedAtMs
        ? { nativeInterruptedAtMs: nativeData.nativeInterruptedAtMs }
        : {}),
      ...(externalRunning ? {
        externalTurn: true,
        canSteer: Boolean(activeDesktopTurnId && liveBridge && canSteerDesktop),
        canInterrupt: Boolean(liveBridge || wsAbortAvailable),
      } : active ? {
        canSteer: Boolean(
          (active.transport === "acp" && active.canSteer && active.turnId && !hasPendingInteractionForRun(active.runId)) ||
          (active.transport === "desktop" && active.desktopSteerTurnId && liveBridge && active.canSteer === true &&
            !currentDesktopTurn?.fusionActive && !currentDesktopTurn?.waitingInput && !hasPendingInteractionForRun(active.runId))
        ),
        canInterrupt: true,
      } : {}),
      ...(!active && !externalRunning && desktopTurn && (desktopTurn.settledAtMs || endedAtMs || desktopTurn.errored) ? {
        terminalTurnId: desktopTurn.id,
        terminalTurnStatus: desktopTurn.errored ? "error" : desktop?.was_interrupted || desktopTurn.interrupted ? "interrupted" : "completed",
        ...(desktopTurn.errored && desktopTurn.errorText ? { terminalError: desktopTurn.errorText } : {}),
        terminalTurnEndedAtMs: desktopTurn.settledAtMs || endedAtMs,
      } : {}),
    };
  };

  const steerDesktopTurn = createCopilotDesktopSteerer({
    copilotHome: copilotDbRoot,
    available: desktopSteeringAvailable,
    async getActiveTurn(sessionId) {
      const { map, aliasToCanonical } = await scanLocalSessions({ targetId: sessionId });
      const found = map.get(sessionId) || map.get(aliasToCanonical.get(sessionId));
      const active = activeForSession(sessionId);
      if (active) {
        return active.transport === "desktop" ? (active.desktopSteerTurnId || null) : null;
      }
      if (!found) return null;
      return getRunningDesktopTurnId(found.desktop, found.desktopTurn, sessionId);
    },
  });

  const steerTurn = async (request) => {
    const sessionId = safeSessionId(request.sessionId);
    const expectedTurnId = String(request.expectedTurnId || "").trim();
    if (!expectedTurnId.startsWith("desktop:")) {
      if (!expectedTurnId || expectedTurnId.length > 100) {
        throw acpSteerError(400, "COPILOT_ACP_STEER_INVALID", "A valid Copilot session and active turn are required.");
      }
      if (request.inputImages?.length || request.images?.length) {
        throw acpSteerError(415, "COPILOT_ACP_STEER_TEXT_ONLY", "Copilot steering accepts text only.");
      }
      const text = typeof request.prompt === "string" ? request.prompt.trim() : "";
      if (!text || Buffer.byteLength(text, "utf8") > 16 * 1024) {
        throw acpSteerError(400, "COPILOT_ACP_STEER_INVALID", "Enter a steering message of up to 16 KiB.");
      }
      let active = activeForSession(sessionId);
      if (!active) {
        const { aliasToCanonical } = await scanLocalSessions({ targetId: sessionId });
        const canonical = aliasToCanonical.get(sessionId);
        if (canonical) active = activeForSession(canonical);
      }
      if (!active || active.transport !== "acp" || active.turnId !== expectedTurnId) {
        throw acpSteerError(409, "COPILOT_ACP_TURN_CHANGED", "The active Copilot turn changed. Refresh the session and try again.");
      }
      if (hasPendingInteractionForRun(active.runId)) {
        throw acpSteerError(409, "COPILOT_ACP_TURN_CHANGED", "Copilot is waiting for an interaction reply before steering.");
      }
      if (!active.canSteer || typeof active.steerAcp !== "function") {
        throw acpSteerError(503, "COPILOT_ACP_STEER_UNAVAILABLE", "This Copilot CLI version does not support mid-turn ACP steering.");
      }
      const delivery = await active.steerAcp(text);
      return { sessionId, turnId: active.turnId, steered: delivery === "steering", accepted: true, delivery };
    }
    const { map, aliasToCanonical } = await scanLocalSessions({ targetId: sessionId });
    const found = map.get(sessionId) || map.get(aliasToCanonical.get(sessionId));
    const nativeSessionId = found?.data.cliSessionId || found?.data.session.nativeSessionId || sessionId;
    const active = activeForSession(sessionId) || activeForSession(nativeSessionId);
    if (active?.transport === "acp") {
      throw acpSteerError(409, "COPILOT_ACP_TURN_CHANGED", "The active Copilot turn changed. Refresh the session and try again.");
    }
    let nativeTurnId = active?.transport === "desktop" && active.desktopClientTurnId === expectedTurnId
      ? active.desktopSteerTurnId || expectedTurnId
      : expectedTurnId;
    if (active?.transport === "desktop" && active.desktopClientTurnId === expectedTurnId && nativeTurnId === expectedTurnId) {
      const status = await dispatchDesktopRpc({ sessionId: nativeSessionId, copilotHome: copilotDbRoot, operation: "status", timeoutMs: 1500 }).catch(() => null);
      if (status?.ok && status.turnActive && typeof status.activeTurnId === "string" && status.activeTurnId.startsWith("desktop:")) {
        nativeTurnId = status.activeTurnId;
        active.desktopSteerTurnId = nativeTurnId;
        active.turnId = nativeTurnId;
      }
    }
    const connected = desktopSteeringAvailable(nativeSessionId);
    if (connected && active?.transport === "desktop" && active.desktopSteerTurnId === nativeTurnId &&
        (active.canSteer === false || hasPendingInteractionForRun(active.runId))) {
      throw acpSteerError(409, "COPILOT_DESKTOP_STEER_REQUIRES_QUEUE", "Use queued delivery for this Copilot Desktop turn.");
    }
    if (connected && !active && !desktopCanSteer({
      turn: found?.desktopTurn?.id === nativeTurnId ? found.desktopTurn : null,
      model: found?.data.session.model,
      live: getLiveDesktopStreamEntry(nativeSessionId),
    })) {
      throw acpSteerError(409, "COPILOT_DESKTOP_STEER_REQUIRES_QUEUE", "Use queued delivery for this Copilot Desktop turn.");
    }
    const result = await steerDesktopTurn({ ...request, sessionId: nativeSessionId, expectedTurnId: nativeTurnId });
    return { ...result, sessionId, turnId: expectedTurnId };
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
    watchPath(path.join(copilotDbRoot, ".hub-steer"), () => schedule());
    void getSessionDetail(cleanId, { limit: 1 }).then(({ session }) => {
      if (stopped) return;
      watchFiles(path.join(copilotStateDir, safeSessionId(session.nativeSessionId || cleanId)), ["events.jsonl", "workspace.yaml"]);
      schedule();
    }).catch(() => {});
    return () => {
      stopped = true;
      clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
    };
  }

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages = [], model, restrictDispatchModel = false, mode, copilotMode, sandbox, reasoningEffort, title, relayDepth, relayChain, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const safeMode = resolveSafeMode(sandbox || copilotMode || mode);
    const rawEffort = String(reasoningEffort || "").trim().toLowerCase();
    const effort = rawEffort === "auto" || rawEffort === "default" ? "" : rawEffort;
    if (effort && !REASONING_EFFORTS.includes(effort)) {
      throw Object.assign(new Error("Invalid Copilot reasoning effort"), { statusCode: 400 });
    }

    const nativeTitle = typeof title === "string" ? title.trim().slice(0, 64) : "";
    const requestedModel = model ? String(model).trim() : "";
    if (restrictDispatchModel && requestedModel) {
      assertDispatchModelAllowed(requestedModel);
    }
    let turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let sid = sessionId ? safeSessionId(sessionId) : "";
    let record;
    if (sessionId) {
      if (hasActiveProcForSession(sid)) throw Object.assign(new Error("Copilot session already has an active Hub turn"), { statusCode: 409 });
      const { map, aliasToCanonical } = await scanLocalSessions({ targetId: sid });
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      const found = canonicalId ? map.get(canonicalId) : null;
      if (found?.desktop?.archived_at) {
        throw Object.assign(new Error("Copilot Desktop session is archived"), { statusCode: 409 });
      }
      const busyTarget = found?.data?.cliSessionId || found?.data?.session?.nativeSessionId || sid;
      const busyLiveEntry = getLiveDesktopStreamEntry(busyTarget);
      const busyLiveStream = getLiveDesktopStreamStatus(busyTarget);
      if (resolveCopilotDesktopRunning({
        nativeRunning: Boolean(found?.desktop?.is_running),
        nativeUpdatedAtMs: found?.desktop?.updated_at ? nativeTimeMs(found.desktop.updated_at, 0) : 0,
        activity: desktopSyncBridge?.getWsSessionActivity(busyTarget),
        liveStream: busyLiveStream,
        turn: found?.desktopTurn,
        ownRunning: isOwnDesktopTurnRunning(busyLiveEntry?.activeTurnId || "", found?.desktopTurn),
      })) {
        const nativeTarget = found.data?.cliSessionId || found.data?.session?.nativeSessionId || sid;
        throw Object.assign(new Error("Copilot Desktop is still running this turn."), {
          statusCode: 409, code: "COPILOT_DESKTOP_BUSY", activeTurnId: getRunningDesktopTurnId(found.desktop, found.desktopTurn, nativeTarget),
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
        record.session.projectCwd = sessionWorkspace(found);
        if (record.session.projectCwd && cwd && cwd !== "__general__" &&
            !sameSessionWorkspace(record.session.projectCwd, cwd) && !sameSessionWorkspace(record.session.cwd, cwd)) {
          throw Object.assign(new Error("The requested workspace does not match the native session"), { statusCode: 409 });
        }
      }
      if (!record?.cliSessionId) {
        throw Object.assign(new Error("Copilot session does not have a resumable native session"), { statusCode: 404 });
      }
      if (hasActiveProcForSession(sid) || hasActiveProcForSession(record.cliSessionId)) {
        throw Object.assign(new Error("Copilot session already has an active Hub turn"), { statusCode: 409 });
      }

      if (desktopSteeringAvailable(record.cliSessionId)) {
        const desktopAttempt = await (async () => {
          const nativeSid = record.cliSessionId;
          const rawAgentMode = String(copilotMode || "").trim().toLowerCase();
          const promptText =
            rawAgentMode === "fleet" && !cleanPrompt.startsWith("/fleet")
              ? ("/fleet " + cleanPrompt).trim()
              : (cleanPrompt || COPILOT_IMAGE_ONLY_PROMPT);
          const agentMode =
            rawAgentMode === "plan" ? "plan" : rawAgentMode === "autopilot" ? "autopilot" : "interactive";
          const attachments = [];
          for (let idx = 0; idx < inputImages.length; idx++) {
            const img = inputImages[idx];
            const data =
              typeof img?.data === "string" && img.data
                ? img.data
                : img?.filePath
                ? (await fs.readFile(img.filePath)).toString("base64")
                : "";
            if (data) {
              attachments.push({
                type: "blob",
                data,
                mimeType: img?.mimeType || mimeFromFilePath(img?.filePath),
                displayName: img?.fileName || path.basename(String(img?.filePath || `image-${idx + 1}`)),
              });
            }
          }

          let resolveSubscribed;
          const subscribedReady = new Promise((res) => { resolveSubscribed = res; });
          const subTimer = setTimeout(() => resolveSubscribed({ ok: false, reason: "timeout" }), 2500);
          subTimer.unref?.();

          let settled = false;
          let launched = false;
          let dispatching = false;
          let seenTurnActivity = false;
          let announced = false;
          let nativeTurnConfirmed = false;
          let turnState = null;
          let idleTimer = null;
          let resolveTurn;
          let rejectTurn;
          const turnPromise = new Promise((res, rej) => {
            resolveTurn = res;
            rejectTurn = rej;
          });
          const bufferedPackets = [];

          const resolvedModel = requestedModel || record.session.model || "claude-sonnet-4.5";
          const userMsg = {
            id: `msg_${crypto.randomBytes(4).toString("hex")}`,
            role: "user",
            text: cleanPrompt,
            status: "completed",
            createdAtMs: now,
          };
          const assistantMsg = {
            id: `msg_${crypto.randomBytes(4).toString("hex")}`,
            role: "assistant",
            text: "",
            status: "running",
            createdAtMs: now,
          };

          let unsubscribe = null;
          const active = {
            transport: "desktop",
            runId: activeKey,
            sessionId: sid,
            nativeSessionId: nativeSid,
            record,
            turnId,
            canSteer: undefined,
            desktopSteerTurnId: "",
            desktopClientTurnId: "",
            onEvent: emit,
            interrupted: false,
            updateDesktopSteering(nativeTurnId, canSteer, desktopLiveBridge) {
              if (settled || !nativeTurnId || nativeTurnId !== active.desktopSteerTurnId || active.canSteer === canSteer) return;
              active.canSteer = canSteer;
              if (announced) {
                emit({ type: "session.updated", runId: activeKey, harness: "copilot", sessionId: sid,
                  turnId: nativeTurnId, desktopNative: true, canSteer,
                  ...(desktopLiveBridge === undefined ? {} : { desktopLiveBridge }) });
              }
            },
            cancelDesktop: async () => {
              clearInteractionsForRun(activeKey, "interrupted");
              await dispatchDesktopRpc({
                sessionId: nativeSid,
                copilotHome: copilotDbRoot,
                operation: "abort",
                timeoutMs: 6000,
              }).catch(() => null);
            },
          };

          const finishDesktopTurn = async ({ ok, aborted = false, error = "" }) => {
            if (settled) return;
            settled = true;
            if (idleTimer) {
              clearInterval(idleTimer);
              idleTimer = null;
            }
            try { unsubscribe?.(); } catch {}
            clearInteractionsForRun(activeKey, aborted ? "interrupted" : ok ? "completed" : "run_failed");
            clearDesktopInteractions((e) => e.nativeSessionId === nativeSid, aborted ? "interrupted" : "completed");
            activeProcs.delete(activeKey);
            record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
            if (!ok && !aborted) {
              const safeErr = scrubSecrets(error || "Copilot Desktop turn failed");
              assistantMsg.status = "error";
              if (!assistantMsg.text) assistantMsg.text = safeErr;
              record.session.status = "error";
              if (found?.kind === "hub") await saveHubSession(structuredClone(record)).catch(() => {});
              emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
              rejectTurn(new Error(safeErr));
              return;
            }
            assistantMsg.status = "completed";
            record.session.status = "idle";
            record.session.preview = toPlainPreview(assistantMsg.text, 140);
            if (found?.kind === "hub") await saveHubSession(structuredClone(record)).catch(() => {});
            emit({ type: "message.completed", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
            if (aborted) {
              emit({ type: "turn.interrupted", runId: activeKey, harness: "copilot", sessionId: sid, turnId, timestampMs: Date.now() });
            } else {
              emit({
                type: "session.updated",
                harness: "copilot",
                sessionId: sid,
                session: { ...record.session, nativeSessionId: nativeSid, nativeResumeMode: "shared" },
              });
              emit({ type: "turn.completed", runId: activeKey, harness: "copilot", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
            }
            resolveTurn({ sessionId: sid, turnId, reply: assistantMsg.text });
          };

          const nativeTurnFromPacket = (packet) => {
            const evt = packet?.event || {};
            const data = evt.data || {};
            if (evt.agentId || data.parentToolCallId || String(data.source || "").startsWith("agent-")) return "";
            if (evt.type === "user.message" && data.delivery !== "steering" && data.interactionId &&
                (!data.clientTurnId || data.clientTurnId === active.desktopClientTurnId.slice("desktop:".length))) {
              return "desktop:" + data.interactionId;
            }
            if (evt.type === "assistant.turn_start" && data.interactionId) return "desktop:" + data.interactionId;
            return "";
          };

          const updateNativeTurn = (nativeTurn, { confirmed = false, notify = false } = {}) => {
            if (!nativeTurn || (nativeTurnConfirmed && !confirmed && nativeTurn !== active.desktopSteerTurnId)) return;
            if (confirmed) nativeTurnConfirmed = true;
            const previous = active.desktopSteerTurnId;
            active.desktopSteerTurnId = nativeTurn;
            active.turnId = nativeTurn;
            turnId = nativeTurn;
            if (notify && announced && previous && previous !== nativeTurn) {
              emit({
                type: "session.updated",
                runId: activeKey,
                harness: "copilot",
                sessionId: sid,
                turnId: nativeTurn,
                previousTurnId: previous,
                desktopNative: true,
                canSteer: active.canSteer === true,
              });
            }
          };

          const handleDesktopPacket = (packet) => {
            if (settled || packet?.type !== "session.event") return;
            const evt = packet.event || {};
            const evtType = String(evt.type || "");
            const data = evt.data || {};
            const isRoot = !evt.agentId && !data.parentToolCallId && !String(data.source || "").startsWith("agent-");
            if (isRoot) {
              const nativeTurn = nativeTurnFromPacket(packet);
              if (nativeTurn) updateNativeTurn(nativeTurn, { confirmed: true, notify: true });
              else if (packet.activeTurnId) updateNativeTurn(packet.activeTurnId);
            }
            const previousSettled = Number(turnState?.settledAtMs || 0);
            if (isRoot) turnState = advanceCopilotDesktopTurn(turnState, evt, nativeTimeMs(evt.timestamp, Date.now()));
            if (isRoot) {
              let canSteer = packet.canSteer;
              if (typeof canSteer !== "boolean" && evtType === "session.fusion_resolved") canSteer = false;
              if (typeof canSteer !== "boolean" && evtType === "session.fusion_completed") canSteer = desktopCanSteer({ model: resolvedModel });
              if (typeof canSteer === "boolean") active.updateDesktopSteering(active.desktopSteerTurnId, canSteer);
            }

            if (
              evtType.startsWith("elicitation.") ||
              evtType.startsWith("user_input.") ||
              evtType.startsWith("permission.") ||
              evtType.startsWith("exit_plan_mode.") ||
              evtType === "human_response.recorded"
            ) {
              void refreshDesktopInteractions().catch(() => {});
            }

            if (isRoot && evtType === "assistant.turn_start" && data.interactionId) {
              seenTurnActivity = true;
            } else if (isRoot && (evtType === "assistant.message_delta" || evtType === "assistant.delta" || evtType === "content.delta")) {
              const delta = String(data.deltaContent ?? data.delta ?? data.content ?? data.text ?? "");
              if (delta) {
                seenTurnActivity = true;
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
            } else if (isRoot && evtType === "assistant.message") {
              const msgText = String(data.content ?? "");
              if (msgText) {
                seenTurnActivity = true;
                const delta = !assistantMsg.text
                  ? msgText
                  : msgText.startsWith(assistantMsg.text)
                  ? msgText.slice(assistantMsg.text.length)
                  : "";
                if (!assistantMsg.text || msgText.startsWith(assistantMsg.text)) {
                  assistantMsg.text = msgText;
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
            } else if (isRoot && evtType === "abort") {
              void finishDesktopTurn({ ok: true, aborted: true });
            } else if (isRoot && evtType === "session.error") {
              void finishDesktopTurn({ ok: false, error: String(data.message || data.error || "Copilot Desktop turn failed") });
            } else if (isRoot && (evtType === "session.idle" || evtType === "session.shutdown")) {
              if (seenTurnActivity || active.interrupted || evtType === "session.shutdown") {
                void finishDesktopTurn({ ok: true, aborted: active.interrupted });
              }
            } else if (isRoot && turnState?.settledAtMs && !previousSettled && seenTurnActivity) {
              void finishDesktopTurn({ ok: true, aborted: active.interrupted });
            }
          };

          unsubscribe = subscribeDesktopEvents({
            sessionId: nativeSid,
            copilotHome: copilotDbRoot,
            onPacket: (packet) => {
              if (packet?.type === "subscribed") {
                clearTimeout(subTimer);
                resolveSubscribed({ ok: true, packet });
                return;
              }
              if (packet?.type !== "session.event") return;
              if (dispatching && !launched) {
                if (bufferedPackets.length < 512) bufferedPackets.push(packet);
                return;
              }
              if (launched) handleDesktopPacket(packet);
            },
            onClose: ({ reason } = {}) => {
              clearTimeout(subTimer);
              resolveSubscribed({ ok: false, reason });
              if (launched && !settled) {
                active.updateDesktopSteering(active.desktopSteerTurnId, false);
                idleTimer = setInterval(async () => {
                  const latest = await readDesktopSession(nativeSid).catch(() => null);
                  const activity = desktopSyncBridge?.getWsSessionActivity(nativeSid);
                  const liveStream = getLiveDesktopStreamStatus(nativeSid);
                  const native =
                    latest?.is_running || activity?.running || liveStream?.turnActive || liveStream?.hasBackgroundWork
                      ? await readNativeSessionById(nativeSid).catch(() => null)
                      : null;
                  if (!resolveCopilotDesktopRunning({
                    nativeRunning: Boolean(latest?.is_running),
                    nativeUpdatedAtMs: latest?.updated_at ? nativeTimeMs(latest.updated_at, 0) : 0,
                    activity,
                    liveStream,
                    turn: native?.data?.desktopTurn,
                  })) {
                    void finishDesktopTurn({ ok: true, aborted: active.interrupted });
                  }
                }, 1200);
                idleTimer.unref?.();
              }
            },
          });

          const subRes = await subscribedReady;
          if (!subRes.ok) {
            try { unsubscribe?.(); } catch {}
            return null;
          }
          const diskTurn = found?.desktopTurn;
          if (subRes.packet?.turnActive &&
              !(diskTurn?.settledAtMs && diskTurn.id === subRes.packet.activeTurnId)) {
            try { unsubscribe?.(); } catch {}
            throw Object.assign(new Error("Copilot Desktop is still running this turn."), {
              statusCode: 409,
              code: "COPILOT_DESKTOP_BUSY",
              activeTurnId: subRes.packet.activeTurnId || null,
            });
          }

          const clientTurnId = crypto.randomUUID();
          active.desktopClientTurnId = "desktop:" + clientTurnId;
          dispatching = true;
          const sendReply = await dispatchDesktopRpc({
            sessionId: nativeSid,
            copilotHome: copilotDbRoot,
            timeoutMs: 12000,
            operation: "startTurn",
            prompt: promptText,
            ...(attachments.length ? { attachments } : {}),
            clientTurnId,
            ...(copilotMode ? { agentMode } : {}),
            ...(requestedModel ? { model: requestedModel } : {}),
            ...(effort ? { reasoningEffort: effort } : {}),
            approveAll: safeMode === "full",
          });
          dispatching = false;

          if (!sendReply?.ok) {
            bufferedPackets.length = 0;
            try { unsubscribe?.(); } catch {}
            if (sendReply?.code === "COPILOT_DESKTOP_BUSY") {
              throw Object.assign(new Error("Copilot Desktop is still running this turn."), {
                statusCode: 409,
                code: "COPILOT_DESKTOP_BUSY",
                activeTurnId: sendReply.activeTurnId || null,
              });
            }
            if (
              sendReply?.statusCode === 501 ||
              sendReply?.statusCode === 503 ||
              sendReply?.code === "COPILOT_DESKTOP_STEER_UNAVAILABLE" ||
              sendReply?.code === "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED" ||
              sendReply?.code === "COPILOT_DESKTOP_STEER_INVALID"
            ) {
              return null;
            }
            throw Object.assign(new Error(sendReply?.error || "Copilot Desktop did not confirm the turn submission."), {
              statusCode: sendReply?.statusCode || 502,
              code: sendReply?.code,
            });
          }

          record.messages.push(userMsg, assistantMsg);
          record.session.status = "running";
          record.session.model = resolvedModel;
          if (effort || requestedModel) record.session.reasoningEffort = effort;
          record.session.updatedAtMs = Math.max(now, (Number(record.session.updatedAtMs) || 0) + 1);
          const acknowledgedTurn = sendReply.activeTurnId || active.desktopClientTurnId;
          updateNativeTurn(acknowledgedTurn, { confirmed: acknowledgedTurn !== active.desktopClientTurnId });
          active.canSteer = typeof sendReply.canSteer === "boolean"
            ? sendReply.canSteer
            : desktopCanSteer({ model: resolvedModel });
          for (const packet of bufferedPackets) {
            const nativeTurn = nativeTurnFromPacket(packet);
            if (nativeTurn) updateNativeTurn(nativeTurn, { confirmed: true });
          }
          launched = true;
          turnState = { id: active.desktopSteerTurnId, startedAtMs: Date.now() };
          activeProcs.set(activeKey, active);
          if (found?.kind === "hub") await saveHubSession(structuredClone(record)).catch(() => {});

          emit({
            type: "turn.started",
            runId: activeKey,
            harness: "copilot",
            sessionId: sid,
            turnId,
            desktopNative: true,
            canSteer: active.canSteer,
            nativeSessionId: nativeSid,
            model: resolvedModel,
            mode: safeMode,
            reasoningEffort: record.session.reasoningEffort,
            timestampMs: now,
          });
          announced = true;
          emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...userMsg } });
          emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
          for (const pkt of bufferedPackets.splice(0)) {
            handleDesktopPacket(pkt);
          }
          if (!settled) void refreshDesktopInteractions().catch(() => {});
          return turnPromise;
        })();
        if (desktopAttempt !== null) return desktopAttempt;
      }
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

    const canProbeFlags = !/\.(?:mjs|cjs|js)$/i.test(binPath) || await hasShebang(binPath);
    const preferAcp =
      config.copilotPreferAcp !== false &&
      process.env.COPILOT_PREFER_ACP !== "0" &&
      process.env.HARNESS_HUB_COPILOT_RUNNER !== "legacy";
    const useAcp =
      preferAcp &&
      (config.copilotPreferAcp === true ||
        (canProbeFlags && !PLAIN_STREAM_COPILOT_BINS.has(binPath) && (await probeAcpFlag(binPath))));
    if (!useAcp && inputImages.length && !(await probeAttachmentFlag(binPath))) {
      throw Object.assign(new Error("This Copilot CLI version cannot receive images. Update Copilot CLI or remove the images."), { statusCode: 415 });
    }

    const [useSandbox, restrictTools, nameNewSession, useDisableTelemetry] = await Promise.all([
      canProbeFlags && safeMode !== "full" && probeSandboxFlag(binPath),
      canProbeFlags && safeMode === "read-only" && probeDenyToolFlag(binPath),
      !useAcp && canProbeFlags && !sessionId && nativeTitle && probeNameFlag(binPath),
      useAcp && canProbeFlags && probeDisableTelemetryFlag(binPath),
    ]);
    const newNativeId =
      !sessionId && !useAcp && !PLAIN_STREAM_COPILOT_BINS.has(binPath) && (await supportsSessionId(binPath))
        ? crypto.randomUUID()
        : "";
    if (!sid) {
      sid = newNativeId || `copilot_${crypto.randomBytes(6).toString("hex")}`;
    }
    const rawCwd = record?.session?.projectCwd ||
      (cwd === "__general__"
        ? path.join(copilotDbRoot, "chats", new Date().toISOString().slice(0, 10), `hub-${sid.slice(0, 8)}`)
        : cwd || config.workspaces?.[0] || process.cwd());
    if (!sessionId && cwd === "__general__") {
      await fs.mkdir(rawCwd, { recursive: true, mode: 0o700 });
    }
    const resolvedCwd = canonicalizeExistingPath(rawCwd) || rawCwd;
    if (!(await fs.stat(resolvedCwd).catch(() => null))?.isDirectory()) {
      throw Object.assign(new Error("Copilot working directory does not exist or is unavailable"), { statusCode: 400 });
    }
    const desktopTitleArg = nativeTitle || (!sessionId ? record?.session?.title || "" : "");
    const desktopTitleSource = nativeTitle ? "user" : "";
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
    record.session.projectCwd = resolvedCwd;

    const turnStartMs = Math.max(now, (Number(record.session.updatedAtMs) || 0) + 1);
    const userMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "user",
      text: cleanPrompt,
      status: "completed",
      createdAtMs: now
    };
    let assistantMsg = {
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
    const announceStart = (extra = {}) => {
      if (announcedStart) return;
      announcedStart = true;
      emit({
        type: "turn.started",
        runId: activeKey,
        harness: "copilot",
        sessionId: sid,
        turnId,
        ...(extra.canSteer !== undefined ? { canSteer: Boolean(extra.canSteer) } : {}),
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
          if (record.cliSessionId) {
            await publishSessionToDesktop(record.cliSessionId, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
              isRunning: false,
            });
          }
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
            detached: process.platform !== "win32",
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
          interrupted: false,
          syncDesktopStop: () => {
            const targetSid = active.nativeSessionId || record.cliSessionId || newNativeId;
            if (!targetSid) return;
            syncDesktopStopNow(targetSid, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
            });
          },
        };
        activeProcs.set(activeKey, active);
        if (!announcedStart && (newNativeId || record.cliSessionId)) {
          persistRecord().catch(() => {});
          void publishSessionToDesktop(record.cliSessionId || newNativeId, resolvedCwd, {
            title: desktopTitleArg,
            titleSource: desktopTitleSource,
            prompt: cleanPrompt,
            model: record.session.model,
            reasoningEffort: record.session.reasoningEffort,
            isRunning: true,
          });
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
            void publishSessionToDesktop(record.cliSessionId, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
              isRunning: true,
            });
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
            if (record.cliSessionId) {
              await publishSessionToDesktop(record.cliSessionId, resolvedCwd, {
                title: desktopTitleArg,
                titleSource: desktopTitleSource,
                prompt: cleanPrompt,
                model: record.session.model,
                reasoningEffort: record.session.reasoningEffort,
                isRunning: false,
              });
            }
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
            if (record.cliSessionId) {
              await publishSessionToDesktop(record.cliSessionId, resolvedCwd, {
                title: desktopTitleArg,
                titleSource: desktopTitleSource,
                prompt: cleanPrompt,
                model: record.session.model,
                reasoningEffort: record.session.reasoningEffort,
                isRunning: false,
              });
            }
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
          if (record.cliSessionId) {
            await publishSessionToDesktop(record.cliSessionId, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
              isRunning: false,
            });
          }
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

    const executeAcpAttempt = () =>
      new Promise((resolve, reject) => {
        const acpArgs = ["--acp"];
        if (useDisableTelemetry) acpArgs.push("--disable-client-telemetry");
        if (safeMode === "full") acpArgs.push("--allow-all");
        else if (useSandbox) acpArgs.push("--sandbox");
        if (restrictTools) acpArgs.push("--deny-tool=write", "--deny-tool=shell");

        let finished = false;
        let loadingHistory = false;
        let promptActive = false;
        let lastPromptProgressAt = 0;
        let promptStallTimer;
        let promptKillTimer;
        let promptStallError;
        const configuredStallMs = Number(process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS);
        const promptStallMs = Number.isSafeInteger(configuredStallMs) && configuredStallMs > 0 && configuredStallMs <= 2 ** 31 - 1
          ? configuredStallMs : DEFAULT_ACP_STALL_MS;
        const pendingTools = new Map();
        let steeringInFlight = false;
        const awaitingSteeringDelivery = [];
        const promptInteractionsByMessage = new Map();
        let nativePromptFailure = null;
        let nativeUserAbortInteraction = null;
        let acpSessionId = record.cliSessionId || "";
        let nextRpcId = 1;
        let stderrBuf = "";
        const rpcPending = new Map();

        const failPendingRpc = (err) => {
          for (const [, waiter] of rpcPending) {
            clearTimeout(waiter.timer);
            waiter.reject(err);
          }
          rpcPending.clear();
        };

        let child;
        try {
          child = spawnCli(binPath, acpArgs, {
            cwd: resolvedCwd,
            env: copilotEnv,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
          });
        } catch (err) {
          const safeErr = scrubSecrets(err?.message || "Failed to spawn official copilot CLI (--acp)");
          announceStart();
          emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdin.on("error", () => {});

        const writeJson = (payload) =>
          new Promise((res, rej) => {
            if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
              rej(new Error("Copilot ACP stdin is closed"));
              return;
            }
            child.stdin.write(JSON.stringify(payload) + "\n", (err) => (err ? rej(err) : res()));
          });

        const rpcCall = (method, params, timeoutMs = 0) => {
          const id = nextRpcId++;
          return new Promise((res, rej) => {
            const timer = timeoutMs
              ? setTimeout(() => {
                  rpcPending.delete(id);
                  rej(new Error(`Copilot ACP ${method} timed out`));
                }, timeoutMs)
              : null;
            timer?.unref?.();
            rpcPending.set(id, { resolve: res, reject: rej, timer });
            writeJson({ jsonrpc: "2.0", id, method, params }).catch((err) => {
              if (timer) clearTimeout(timer);
              rpcPending.delete(id);
              rej(err);
            });
          });
        };

        const replyToAcpRequest = async (id, result) => {
          await writeJson({ jsonrpc: "2.0", id, result });
          recordPromptProgress();
        };

        const forgetSteeringDelivery = (request) => {
          const index = awaitingSteeringDelivery.indexOf(request);
          if (index !== -1) awaitingSteeringDelivery.splice(index, 1);
        };

        const saveNativeFollowup = (data, text) => {
          const now = Date.now();
          const input = {
            id: data.messageId || `msg_${crypto.randomBytes(4).toString("hex")}`,
            role: "user",
            text,
            status: "completed",
            delivery: data.delivery,
            ...(data.delivery === "steering" ? { steering: true } : {}),
            ...(data.interactionId ? { turnId: "desktop:" + data.interactionId } : {}),
            createdAtMs: now,
          };
          const emitMessage = (type, message) => emit({ type, runId: activeKey, harness: "copilot",
            sessionId: sid, message: { ...message } });
          if (assistantMsg.text) {
            assistantMsg.status = "completed";
            emitMessage("message.completed", assistantMsg);
            assistantMsg = { id: `msg_${crypto.randomBytes(4).toString("hex")}`,
              role: "assistant", text: "", status: "running", createdAtMs: now };
            record.messages.push(input, assistantMsg);
            emitMessage("message.created", input);
            emitMessage("message.created", assistantMsg);
          } else {
            const index = record.messages.indexOf(assistantMsg);
            if (index >= 0) record.messages.splice(index, 0, input);
            else record.messages.push(input);
            emitMessage("message.created", input);
          }
          record.session.updatedAtMs = Math.max(now, Number(record.session.updatedAtMs) + 1 || 0);
          void persistRecord().catch(() => {});
        };

        const active = {
          child,
          runId: activeKey,
          transport: "acp",
          canSteer: false,
          sessionId: sid,
          nativeSessionId: acpSessionId,
          record,
          turnId,
          interrupted: false,
          steerAcp: async (text) => {
            if (finished || !promptActive || !acpSessionId) {
              throw acpSteerError(409, "COPILOT_ACP_TURN_CHANGED", "The active Copilot turn changed. Refresh the session and try again.");
            }
            if (!active.canSteer) {
              throw acpSteerError(503, "COPILOT_ACP_STEER_UNAVAILABLE", "This Copilot CLI version does not support mid-turn ACP steering.");
            }
            if (steeringInFlight) {
              throw acpSteerError(409, "COPILOT_ACP_STEER_BUSY", "A steering message is already being submitted to this Copilot turn.");
            }
            steeringInFlight = true;
            const request = { text, interactionId: active.nativeInteractionId, delivery: "" };
            const confirmed = new Promise((resolve) => { request.confirm = resolve; });
            awaitingSteeringDelivery.push(request);
            let confirmationTimer;
            try {
              let res;
              try {
                res = await rpcCall(
                  "_session/steering",
                  {
                    sessionId: acpSessionId,
                    prompt: [{ type: "text", text }],
                  },
                  120_000
                );
              } catch (err) {
                if (request.delivery) return request.delivery;
                throw acpSteerError(
                  502,
                  "COPILOT_ACP_STEER_UNCONFIRMED",
                  scrubSecrets(err?.message || "Copilot ACP did not confirm delivery.")
                );
              }
              if (request.delivery) return request.delivery;
              if (res?.outcome === "injected") {
                // The ACK means accepted; the native user event determines delivery.
                return await Promise.race([confirmed, new Promise((resolve) => {
                  confirmationTimer = setTimeout(resolve, 1200, "pending");
                })]);
              }
              if (res?.outcome === "promptRequired") {
                forgetSteeringDelivery(request);
                throw acpSteerError(409, "COPILOT_ACP_TURN_CHANGED", "The active Copilot turn has already finished.");
              }
              throw acpSteerError(502, "COPILOT_ACP_STEER_UNCONFIRMED", "Copilot ACP did not confirm delivery.");
            } finally {
              clearTimeout(confirmationTimer);
              steeringInFlight = false;
            }
          },
          cancelAcp: () => {
            if (acpSessionId) {
              writeJson({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } }).catch(() => {});
            }
          },
          syncDesktopStop: () => {
            const targetSid = acpSessionId || active.nativeSessionId || record.cliSessionId;
            if (!targetSid) return;
            syncDesktopStopNow(targetSid, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
            });
          },
        };
        activeProcs.set(activeKey, active);

        const currentInteraction = () => active.nativeInteractionId || "";
        const currentNativePromptError = () => nativePromptFailure?.interactionId === currentInteraction()
          ? nativePromptFailure.error : "";

        const cleanupProcess = () => {
          try {
            if (child.stdin && !child.stdin.destroyed) child.stdin.end();
          } catch {}
          setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null && !child.killed) {
              terminateChildProcessTree(child);
            }
          }, 600).unref?.();
        };

        function forceStopStalledProcess() {
          if (process.platform === "win32") {
            if (child.exitCode === null && child.signalCode === null) terminateChildProcessTree(child);
            return;
          }
          if (Number.isInteger(child.pid) && child.pid > 0) {
            try { process.kill(-child.pid, "SIGKILL"); } catch {}
          }
        }

        function recordPromptProgress() {
          if (!promptActive || finished || promptStallError) return;
          lastPromptProgressAt = Date.now();
          clearTimeout(promptStallTimer);
          promptStallTimer = setTimeout(checkPromptStall, promptStallMs).unref();
        }

        function checkPromptStall() {
          if (!promptActive || finished || active.interrupted || hasPendingInteractionForRun(activeKey)) return;
          // Copilot also records progress such as compaction and background tool work on disk.
          const now = Date.now();
          let nativeProgressAt = 0;
          if (acpSessionId) {
            try {
              nativeProgressAt = statSync(path.join(copilotStateDir, acpSessionId, "events.jsonl"), { throwIfNoEntry: false })?.mtimeMs || 0;
            } catch {}
          }
          const lastProgressAt = nativeProgressAt <= now ? Math.max(lastPromptProgressAt, nativeProgressAt) : lastPromptProgressAt;
          const remaining = promptStallMs - (now - lastProgressAt);
          if (remaining > 0) {
            promptStallTimer = setTimeout(checkPromptStall, Math.ceil(remaining)).unref();
            return;
          }
          const pending = Array.from(new Set(pendingTools.values())).slice(0, 3).join(", ");
          promptStallError = new Error(`COPILOT_ACP_STALLED: Copilot made no progress for ${Math.ceil(promptStallMs / 1000)} seconds` +
            (pending ? ` while waiting for: ${pending}` : "") + ". The turn was stopped. Continue in the same session.");
          active.canSteer = false;
          active.cancelAcp();
          cleanupProcess();
          // Reap the stalled subprocess before releasing the session for another turn.
          promptKillTimer = setTimeout(forceStopStalledProcess, 3500).unref();
        }

        const finalizeError = async (err, statusCode = 0) => {
          if (finished) return;
          finished = true;
          promptActive = false;
          clearTimeout(promptStallTimer);
          clearTimeout(promptKillTimer);
          for (const request of awaitingSteeringDelivery.splice(0)) request.confirm("pending");
          clearInteractionsForRun(activeKey, "run_failed");
          failPendingRpc(err instanceof Error ? err : new Error(String(err)));
          if (acpSessionId) {
            await publishSessionToDesktop(acpSessionId, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
              isRunning: false,
            });
          }
          activeProcs.delete(activeKey);
          cleanupProcess();
          const safeErr = scrubSecrets(err?.message || String(err || "Copilot ACP turn failed"));
          assistantMsg.status = "error";
          if (!assistantMsg.text) assistantMsg.text = safeErr;
          record.session.status = "error";
          if (announcedStart) {
            await persistRecord().catch(() => {});
            emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          }
          const wrapped = new Error(safeErr);
          if (statusCode || err?.statusCode) wrapped.statusCode = statusCode || err.statusCode;
          reject(wrapped);
        };

        const finalizeCompleted = async (interrupted = false) => {
          if (finished) return;
          finished = true;
          promptActive = false;
          clearTimeout(promptStallTimer);
          clearTimeout(promptKillTimer);
          for (const request of awaitingSteeringDelivery.splice(0)) request.confirm("pending");
          clearInteractionsForRun(activeKey, interrupted ? "interrupted" : "completed");
          failPendingRpc(new Error("Copilot ACP turn finished"));
          if (acpSessionId && !interrupted) {
            await rpcCall("session/close", { sessionId: acpSessionId }, 2500).catch(() => {});
          }
          cleanupProcess();
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
          record.session.preview = toPlainPreview(assistantMsg.text, 140);
          if (acpSessionId) {
            await publishSessionToDesktop(acpSessionId, resolvedCwd, {
              title: desktopTitleArg,
              titleSource: desktopTitleSource,
              prompt: cleanPrompt,
              model: record.session.model,
              reasoningEffort: record.session.reasoningEffort,
              isRunning: false,
            });
          }
          await persistRecord().catch(() => {});
          activeProcs.delete(activeKey);
          emit({ type: "message.completed", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
          if (interrupted) {
            emit({ type: "turn.interrupted", runId: activeKey, harness: "copilot", sessionId: sid, turnId, timestampMs: Date.now() });
          } else {
            emit({
              type: "session.updated",
              harness: "copilot",
              sessionId: sid,
              session: { ...record.session, ...(record.cliSessionId ? { nativeSessionId: record.cliSessionId } : {}) },
            });
            emit({ type: "turn.completed", runId: activeKey, harness: "copilot", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
          }
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
        };

        const handleAcpServerRequest = (msg) => {
          const params = msg.params || {};
          if (msg.method === "elicitation/create") {
            const requestId = `copilot:acp:${safeIdSegment(activeKey)}:${safeIdSegment(msg.id)}`;
            const elicitationMode = params.mode === "url" ? "url" : "form";
            const schema =
              params.requestedSchema && typeof params.requestedSchema === "object"
                ? params.requestedSchema
                : { type: "object", properties: {} };
            const interaction = {
              requestId,
              rawRequestId: msg.id,
              harness: "copilot",
              sessionId: sid,
              runId: activeKey,
              kind: "form_elicitation",
              mode: elicitationMode,
              title: params._meta?.elicitationSource
                ? `Copilot (${params._meta.elicitationSource}) requests information`
                : "Copilot requests form input",
              message: String(params.message || ""),
              url: String(params.url || ""),
              schema,
              requestedSchema: schema,
              actions: [
                { id: "accept", label: elicitationMode === "url" ? "Completed" : "Submit", style: "primary" },
                { id: "decline", label: "Decline", style: "danger" },
                { id: "cancel", label: "Cancel", style: "secondary" },
              ],
              details: {
                source: "copilot-acp",
                mode: elicitationMode,
                ...(params.toolCallId ? { toolCallId: String(params.toolCallId) } : {}),
              },
              createdAt: Date.now(),
            };
            pendingInteractions.set(requestId, {
              requestId,
              sessionId: sid,
              nativeSessionId: acpSessionId,
              runId: activeKey,
              interaction,
              sending: false,
              onEvent: emit,
              reply: (body) => replyToAcpRequest(msg.id, getAcpElicitationResponse(interaction, body)),
            });
            emitInteraction(
              { type: "interaction.requested", harness: "copilot", sessionId: sid, runId: activeKey, interaction },
              emit
            );
            return;
          }
          if (msg.method === "session/request_permission") {
            const requestId = `copilot:acp:${safeIdSegment(activeKey)}:${safeIdSegment(msg.id)}`;
            const toolCall = params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {};
            const rawOpts = Array.isArray(params.options) ? params.options : [];
            const rawInput = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
            const command = String(rawInput.command || toolCall.command || "");
            const interaction = {
              requestId,
              rawRequestId: msg.id,
              harness: "copilot",
              sessionId: sid,
              runId: activeKey,
              kind: "approval",
              title: String(toolCall.title || "Copilot requests tool approval"),
              reason: String(toolCall.kind || ""),
              ...(command ? { command } : {}),
              actions: mapAcpPermissionActions(rawOpts),
              details: {
                source: "copilot-acp",
                toolCallId: String(toolCall.toolCallId || ""),
                kind: String(toolCall.kind || ""),
                ...(command ? { command } : {}),
              },
              createdAt: Date.now(),
            };
            pendingInteractions.set(requestId, {
              requestId,
              sessionId: sid,
              nativeSessionId: acpSessionId,
              runId: activeKey,
              interaction,
              sending: false,
              onEvent: emit,
              reply(body) {
                const decision = String(body?.decision || body?.action || "").trim();
                if (decision === "cancel" || decision === "dismiss") {
                  return replyToAcpRequest(msg.id, { outcome: { outcome: "cancelled" } });
                }
                const exact = rawOpts.find((o) => String(o?.optionId ?? o?.id ?? "") === decision);
                const mappedKind =
                  {
                    accept: "allow_once",
                    approve: "allow_once",
                    allow: "allow_once",
                    acceptForSession: "allow_always",
                    decline: "reject_once",
                    deny: "reject_once",
                    reject: "reject_once",
                  }[decision] || decision;
                const byKind = rawOpts.find((o) => o?.kind === mappedKind);
                const optionId = String(exact?.optionId ?? exact?.id ?? byKind?.optionId ?? byKind?.id ?? "");
                if (!optionId) {
                  throw Object.assign(new Error("Unsupported Copilot permission decision"), { statusCode: 400 });
                }
                return replyToAcpRequest(msg.id, { outcome: { outcome: "selected", optionId } });
              },
            });
            emitInteraction(
              { type: "interaction.requested", harness: "copilot", sessionId: sid, runId: activeKey, interaction },
              emit
            );
            return;
          }
          writeJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not supported" } }).catch(() => {});
        };

        const handleAcpNotification = (msg) => {
          if (loadingHistory) return;
          const params = msg.params || {};
          if (msg.method === "session/update") {
            const u = params.update || {};
            if (
              u.sessionUpdate === "agent_message_chunk" &&
              (!u.content?.type || u.content.type === "text") &&
              typeof u.content?.text === "string" &&
              u.content.text
            ) {
              recordPromptProgress();
              const delta = String(u.content.text);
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
            } else if (u.sessionUpdate === "agent_thought_chunk" && u.content?.text) {
              recordPromptProgress();
            } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
              recordPromptProgress();
              if (u.toolCallId) {
                if (["completed", "failed", "error"].includes(u.status)) {
                  pendingTools.delete(u.toolCallId);
                } else if (u.title || !pendingTools.has(u.toolCallId)) {
                  pendingTools.set(u.toolCallId, toPlainPreview(String(u.title || u.kind || "tool"), 80));
                }
              }
            } else if (u.sessionUpdate === "session_info_update" && u.title) {
              const cleanTitle = toPlainPreview(String(u.title), 72);
              if (cleanTitle) {
                record.session.title = cleanTitle;
                emit({ type: "session.updated", runId: activeKey, harness: "copilot", sessionId: sid, session: { ...record.session } });
              }
            } else if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
              let changed = false;
              for (const opt of u.configOptions) {
                if (opt?.id === "model" && opt.currentValue && opt.currentValue !== record.session.model) {
                  record.session.model = String(opt.currentValue);
                  changed = true;
                } else if (opt?.id === "reasoning_effort" && opt.currentValue !== undefined) {
                  record.session.reasoningEffort = normalizeCopilotEffort(opt.currentValue);
                  changed = true;
                }
              }
              if (changed) {
                emit({ type: "session.updated", runId: activeKey, harness: "copilot", sessionId: sid, session: { ...record.session } });
              }
            }
            return;
          }
          if (msg.method === "github.com/copilot/sessionEvent") {
            const evt = params.event && typeof params.event === "object" ? params.event : params;
            const evtData = evt.data || {};
            const root = !evt.agentId && !evtData.agentId && !evtData.parentToolCallId &&
              !String(evtData.source || "").startsWith("agent-");
            if (promptActive && root && evt.type === "assistant.turn_start") {
              recordPromptProgress();
              if (evtData.interactionId) active.nativeInteractionId = String(evtData.interactionId);
            }
            if (promptActive && root && evt.type === "user.message" && evtData.messageId && evtData.interactionId) {
              promptInteractionsByMessage.set(String(evtData.messageId), String(evtData.interactionId));
            }
            if (promptActive && root && evt.type === "session.error") {
              const failedInteraction = evtData.originatingMessageId
                ? promptInteractionsByMessage.get(String(evtData.originatingMessageId))
                : String(evtData.interactionId || currentInteraction());
              if (failedInteraction === currentInteraction()) {
                recordPromptProgress();
                const reason = scrubSecrets(String(evtData.message || evtData.error?.message || evtData.error || "Native Copilot execution failed").trim()).slice(0, 420);
                nativePromptFailure = { interactionId: failedInteraction, error: "Copilot ACP native turn failed: " + reason };
                emit({ type: "tool.started", runId: activeKey, harness: "copilot", sessionId: sid, turnId,
                  messageId: "copilot-native-error-" + (evt.id || activeKey), title: "Copilot native turn failed",
                  text: reason, status: "error", timestampMs: Date.now() });
              }
            }
            if (promptActive && root && evt.type === "abort" && evtData.reason === "user_initiated") {
              nativeUserAbortInteraction = String(evtData.interactionId || currentInteraction());
            }
            if (!loadingHistory && promptActive && root && evt.type === "user.message" &&
                (evtData.delivery === "steering" || evtData.delivery === "queued")) {
              const request = awaitingSteeringDelivery.find((entry) => entry.text === evtData.content &&
                (evtData.delivery === "queued" || !entry.interactionId || entry.interactionId === evtData.interactionId));
              if (request) {
                forgetSteeringDelivery(request);
                request.delivery = evtData.delivery;
                saveNativeFollowup(evtData, request.text);
                request.confirm(request.delivery);
              }
            }
            if (["elicitation.completed", "permission.completed", "user_input.completed", "human_response.recorded"].includes(evt.type)) {
              const toolCallId = String(evtData.toolCallId || "");
              const rawId = String(evtData.requestId ?? "");
              const isPermission = evt.type === "permission.completed";
              for (const [reqId, entry] of Array.from(pendingInteractions.entries())) {
                if (entry.runId !== activeKey) continue;
                if ((entry.interaction.kind === "approval") !== isPermission && evt.type !== "human_response.recorded") continue;
                if (
                  !(toolCallId && toolCallId === String(entry.interaction.details?.toolCallId || "")) &&
                  !(rawId && rawId === String(entry.interaction.rawRequestId))
                ) {
                  continue;
                }
                pendingInteractions.delete(reqId);
                recordPromptProgress();
                emitInteraction(
                  {
                    type: "interaction.resolved",
                    harness: "copilot",
                    sessionId: entry.sessionId,
                    runId: entry.runId,
                    requestId: reqId,
                    reason: "completed",
                  },
                  entry.onEvent
                );
              }
            }
          }
        };

        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
          if (promptStallError || !line.trim()) return;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          if (msg.id !== undefined && msg.method) {
            if (!finished) handleAcpServerRequest(msg);
          } else if (msg.id !== undefined) {
            const waiter = rpcPending.get(msg.id);
            if (!waiter) return;
            rpcPending.delete(msg.id);
            if (waiter.timer) clearTimeout(waiter.timer);
            if (msg.error) {
              waiter.reject(new Error(String(msg.error.message || JSON.stringify(msg.error))));
            } else {
              waiter.resolve(msg.result);
            }
          } else if (!finished && msg.method) {
            handleAcpNotification(msg);
          }
        });

        child.stderr.on("data", (chunk) => {
          if (stderrBuf.length < 16_384) stderrBuf += String(chunk);
        });

        child.on("error", (err) => {
          void finalizeError(promptStallError || err);
        });

        child.on("exit", () => {
          if (!promptStallError) return;
          // A surviving tool can still hold the CLI's stdout pipe open.
          forceStopStalledProcess();
          void finalizeError(promptStallError);
        });

        child.on("close", (code) => {
          if (finished) return;
          if (active.interrupted) {
            void finalizeCompleted(true);
            return;
          }
          const safeErr = currentNativePromptError() || stderrBuf.trim() || `copilot --acp exited unexpectedly with code ${code}`;
          void finalizeError(new Error(safeErr));
        });

        void (async () => {
          try {
            const initialized = await rpcCall(
              "initialize",
              {
                protocolVersion: 1,
                clientInfo: { name: "harness-hub", version: "1.0.0" },
                clientCapabilities: {
                  elicitation: { form: {}, url: {} },
                  _meta: { sessionEvents: true, "github.com/copilot": {
                    interactive: true, events: ["user.message", "assistant.turn_start", "session.error", "abort"],
                  } },
                },
              },
              15_000
            );
            if (inputImages.length && initialized?.agentCapabilities?.promptCapabilities?.image !== true) {
              const imgErr = new Error("This Copilot CLI ACP version does not advertise image prompt capabilities.");
              imgErr.statusCode = 415;
              throw imgErr;
            }
            active.canSteer = initialized?._meta?.steering?.supported === true;
            if (sessionId && record.cliSessionId) {
              loadingHistory = true;
              try {
                await rpcCall(
                  "session/load",
                  { sessionId: record.cliSessionId, cwd: resolvedCwd, mcpServers: [] },
                  15_000
                );
                acpSessionId = record.cliSessionId;
              } finally {
                loadingHistory = false;
              }
            } else {
              const created = await rpcCall("session/new", { cwd: resolvedCwd, mcpServers: [] }, 15_000);
              const createdSid =
                typeof created?.sessionId === "string" && created.sessionId.trim()
                  ? safeSessionId(created.sessionId.trim())
                  : "";
              if (createdSid) {
                acpSessionId = createdSid;
                if (!sessionId) {
                  sid = createdSid;
                  record.session.id = sid;
                }
                record.cliSessionId = createdSid;
                record.session.nativeSessionId = createdSid;
                active.sessionId = sid;
                active.nativeSessionId = createdSid;
              }
            }
            if (acpSessionId) {
              await publishSessionToDesktop(acpSessionId, resolvedCwd, {
                title: desktopTitleArg,
                titleSource: desktopTitleSource,
                prompt: cleanPrompt,
                model: resolvedModel || record.session.model,
                reasoningEffort: effort || record.session.reasoningEffort,
                isRunning: true,
              });
            }
            await persistRecord().catch(() => {});
            announceStart({ canSteer: active.canSteer });

            const rawAgentMode = String(copilotMode || "").trim().toLowerCase();
            if (rawAgentMode === "plan" || rawAgentMode === "autopilot") {
              const modeUri =
                rawAgentMode === "plan"
                  ? "https://agentclientprotocol.com/ns/modes#plan"
                  : "https://agentclientprotocol.com/ns/modes#autopilot";
              await rpcCall("session/set_mode", { sessionId: acpSessionId, modeId: modeUri }, 6_000).catch(() => {});
            }
            if ((requestedModel || !sessionId) && resolvedModel && resolvedModel !== "auto") {
              const selected = await rpcCall(
                "session/set_config_option",
                { sessionId: acpSessionId, configId: "model", value: resolvedModel },
                8_000
              ).catch((error) => {
                if (!requestedModel) return null;
                throw Object.assign(new Error(`Copilot could not select model ${resolvedModel}: ${error.message}`, { cause: error }), { statusCode: 502 });
              });
              const option = Array.isArray(selected?.configOptions)
                ? selected.configOptions.find((entry) => entry?.id === "model")
                : null;
              if (requestedModel && typeof option?.currentValue === "string" && option.currentValue !== resolvedModel) {
                throw Object.assign(new Error(`Copilot selected model ${option.currentValue} instead of ${resolvedModel}.`), { statusCode: 502 });
              }
            }
            if (effort) {
              await rpcCall(
                "session/set_config_option",
                { sessionId: acpSessionId, configId: "reasoning_effort", value: effort },
                6_000
              ).catch(() => {});
            }
            await rpcCall(
              "session/set_config_option",
              { sessionId: acpSessionId, configId: "allow_all", value: safeMode === "full" ? "on" : "off" },
              6_000
            ).catch(() => {});

            const promptBlocks = [{ type: "text", text: cleanPrompt || COPILOT_IMAGE_ONLY_PROMPT }];
            for (const img of inputImages) {
              const data =
                typeof img?.data === "string" && img.data
                  ? img.data
                  : img?.filePath
                  ? (await fs.readFile(img.filePath)).toString("base64")
                  : "";
              if (data) {
                promptBlocks.push({
                  type: "image",
                  mimeType: img?.mimeType || mimeFromFilePath(img?.filePath),
                  data,
                });
              }
            }

            promptActive = true;
            recordPromptProgress();
            const result = await rpcCall("session/prompt", {
              sessionId: acpSessionId,
              prompt: promptBlocks,
            });
            promptActive = false;
            const stopReason = String(result?.stopReason || "");
            const interrupted = active.interrupted || (stopReason === "cancelled" && nativeUserAbortInteraction === currentInteraction());
            const nativeError = currentNativePromptError();
            if (interrupted) {
              await finalizeCompleted(true);
            } else if (nativeError) {
              await finalizeError(new Error(nativeError));
            } else if (stopReason === "end_turn") {
              await finalizeCompleted();
            } else {
              const reason = {
                max_tokens: "output token limit reached",
                max_turn_requests: "turn request limit reached",
                refusal: "the model refused the request",
                cancelled: "cancelled without a user stop receipt",
              }[stopReason] || (stopReason ? "unknown stop reason " + stopReason : "no stop reason received");
              await finalizeError(new Error("Copilot ACP did not complete: " + reason));
            }
          } catch (err) {
            if (active.interrupted) {
              await finalizeCompleted(true);
            } else {
              await finalizeError(currentNativePromptError() || err, err?.statusCode || 0);
            }
          }
        })();
      });

    if (useAcp) {
      return executeAcpAttempt();
    }
    return executeAttempt(!PLAIN_STREAM_COPILOT_BINS.has(binPath));
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeProcs.entries()) {
      if (runId ? key === runId : sessionId && (entry.sessionId === sessionId || entry.nativeSessionId === sessionId)) {
        entry.interrupted = true;
        clearInteractionsForRun(key, "interrupted");
        if (entry.transport === "desktop") {
          await entry.cancelDesktop?.();
        } else {
          entry.cancelAcp?.();
          terminateChildProcessTree(entry.child);
        }
        return { ok: true };
      }
    }
    if (sessionId) {
      let cleanSid;
      try {
        cleanSid = safeSessionId(sessionId);
      } catch {
        return { ok: false };
      }
      const { map, aliasToCanonical } = await scanLocalSessions({ targetId: cleanSid }).catch(() => ({ map: new Map(), aliasToCanonical: new Map() }));
      const found = map.get(cleanSid) || map.get(aliasToCanonical.get(cleanSid));
      const nativeSid = found?.data?.cliSessionId || found?.data?.session?.nativeSessionId || cleanSid;
      if (desktopSteeringAvailable(nativeSid)) {
        const res = await dispatchDesktopRpc({
          sessionId: nativeSid,
          copilotHome: copilotDbRoot,
          operation: "abort",
          timeoutMs: 6000,
        });
        if (res?.ok === true) {
          clearDesktopInteractions((e) => e.nativeSessionId === nativeSid, "interrupted");
          return { ok: true, sessionId: cleanSid, aborted: true };
        }
      }
      if (!config.demo && config.mode !== "node" && desktopSyncBridge) {
        const sent = await desktopSyncBridge.sendAbortSessionViaWs(nativeSid);
        if (sent) {
          clearDesktopInteractions((e) => e.nativeSessionId === nativeSid, "interrupted");
          return { ok: true, sessionId: cleanSid, aborted: true };
        }
      }
    }
    return { ok: false };
  };

  const refreshDesktopInteractions = async () => {
    if (desktopPollInFlight) return desktopPollInFlight;
    desktopPollInFlight = (async () => {
      try {
        const running = await readRunningDesktopSessions();
        const candidateIds = new Set(running ? running.keys() : []);
        for (const [nativeSid, st] of liveDesktopStreams.entries()) {
          if (st.activeTurnId) candidateIds.add(nativeSid);
        }
        for (const entry of activeProcs.values()) {
          if (entry.transport === "desktop" && entry.nativeSessionId) candidateIds.add(entry.nativeSessionId);
        }
        if (candidateIds.size === 0) {
          clearDesktopInteractions(() => true, "session_idle");
          return;
        }
        clearDesktopInteractions((entry) => !candidateIds.has(entry.nativeSessionId || entry.sessionId), "run_ended");
        for (const nativeSid of candidateIds) {
          const active = activeForSession(nativeSid);
          if ((active && active.transport !== "desktop") || !hasDesktopSteerEndpoint(nativeSid, copilotDbRoot)) continue;
          const snapshot = await dispatchDesktopInteraction({
            sessionId: nativeSid,
            copilotHome: copilotDbRoot,
            operation: "listInteractions",
          });
          if (snapshot?.ok !== true) continue;
          let canonicalSid = active?.sessionId || nativeSid;
          if (!active) {
            try {
              const { aliasToCanonical } = await scanLocalSessions({ targetId: nativeSid });
              canonicalSid = aliasToCanonical.get(nativeSid) || nativeSid;
            } catch {}
          }
          const seen = new Set();
          for (const raw of Array.isArray(snapshot.elicitation) ? snapshot.elicitation : []) {
            const reqId = addDesktopInteraction(canonicalSid, nativeSid, raw, false);
            if (reqId) seen.add(reqId);
          }
          for (const raw of Array.isArray(snapshot.userInput) ? snapshot.userInput : []) {
            const reqId = addDesktopInteraction(canonicalSid, nativeSid, raw, true);
            if (reqId) seen.add(reqId);
          }
          for (const raw of Array.isArray(snapshot.permissions) ? snapshot.permissions : []) {
            const reqId = addDesktopPermissionInteraction(canonicalSid, nativeSid, raw);
            if (reqId) seen.add(reqId);
          }
          for (const raw of Array.isArray(snapshot.exitPlanMode) ? snapshot.exitPlanMode : []) {
            const reqId = addDesktopExitPlanInteraction(canonicalSid, nativeSid, raw);
            if (reqId) seen.add(reqId);
          }
          clearDesktopInteractions(
            (entry, requestId) => entry.nativeSessionId === nativeSid && !seen.has(requestId),
            "completed"
          );
        }
      } catch {
        // Ignore transient SQLite / socket read errors
      } finally {
        desktopPollInFlight = null;
      }
    })();
    return desktopPollInFlight;
  };

  const listPendingInteractions = () =>
    Array.from(pendingInteractions.values(), (entry) => entry.interaction);

  const respondToInteraction = async ({ runId = "", sessionId = "", requestId = "", body = {} } = {}) => {
    const entry = pendingInteractions.get(requestId);
    if (!entry) {
      return {
        ok: false,
        notFound: true,
        statusCode: 404,
        error: "This Copilot interaction has ended or was already handled.",
      };
    }
    if (runId && entry.runId && entry.runId !== runId) {
      return {
        ok: false,
        notFound: true,
        statusCode: 404,
        error: "This Copilot interaction belongs to a different turn.",
      };
    }
    if (sessionId && entry.sessionId && entry.sessionId !== sessionId && entry.nativeSessionId !== sessionId) {
      return {
        ok: false,
        statusCode: 409,
        error: "Copilot interaction session mismatch.",
      };
    }
    if (entry.sending) {
      return {
        ok: false,
        statusCode: 409,
        error: "A response for this Copilot interaction is already in flight.",
      };
    }
    entry.sending = true;
    try {
      await entry.reply(body);
    } catch (err) {
      entry.sending = false;
      const statusCode = err?.statusCode || 400;
      if (statusCode === 404) {
        pendingInteractions.delete(requestId);
        emitInteraction(
          {
            type: "interaction.resolved",
            harness: "copilot",
            sessionId: entry.sessionId,
            runId: entry.runId,
            requestId,
            reason: "expired",
          },
          entry.onEvent
        );
      }
      return {
        ok: false,
        statusCode,
        ...(statusCode === 404 ? { notFound: true } : {}),
        error: scrubSecrets(err?.message || String(err)),
      };
    }
    pendingInteractions.delete(requestId);
    const rawDecision = String(body?.action || body?.decision || "").toLowerCase();
    const reason = ["cancel", "decline", "dismiss", "deny", "reject"].includes(rawDecision)
      ? "dismissed"
      : "answered";
    emitInteraction(
      {
        type: "interaction.resolved",
        harness: "copilot",
        sessionId: entry.sessionId,
        runId: entry.runId,
        requestId,
        reason,
      },
      entry.onEvent
    );
    return { ok: true, requestId, harness: "copilot", sessionId: entry.sessionId };
  };

  const isSessionIdle = async (sessionId) => {
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return true;
    }
    if (hasActiveProcForSession(cleanId)) return false;
    for (const entry of pendingInteractions.values()) {
      if (entry.sessionId === cleanId || entry.nativeSessionId === cleanId) return false;
    }
    const desktop = await readDesktopSession(cleanId).catch(() => null);
    const activity = desktopSyncBridge?.getWsSessionActivity(cleanId);
    const liveEntry = getLiveDesktopStreamEntry(cleanId);
    const liveStream = getLiveDesktopStreamStatus(cleanId);
    if (
      !desktop?.is_running &&
      !activity?.running &&
      !liveEntry?.activeTurnId &&
      !liveStream?.turnActive &&
      !liveStream?.hasBackgroundWork
    ) {
      return true;
    }
    const native = await readNativeSessionById(cleanId).catch(() => null);
    return !resolveCopilotDesktopRunning({
      nativeRunning: Boolean(desktop?.is_running),
      nativeUpdatedAtMs: desktop?.updated_at ? nativeTimeMs(desktop.updated_at, 0) : 0,
      activity,
      liveStream,
      turn: native?.data?.desktopTurn,
      ownRunning: isOwnDesktopTurnRunning(liveEntry?.activeTurnId || "", native?.data?.desktopTurn),
    });
  };

  const emitPassiveEvent = (evt) => {
    if (typeof observerEmit === "function") {
      try { observerEmit(evt); } catch {}
    }
  };

  const syncLiveDesktopSubscriptions = async () => {
    if (config.demo || config.mode === "node") return;
    const now = Date.now();
    const liveIds = new Set(listLiveDesktopSessionIds(copilotDbRoot));
    for (const [nativeSid, st] of Array.from(liveDesktopStreams.entries())) {
      if (!liveIds.has(nativeSid)) {
        liveDesktopStreams.delete(nativeSid);
        try { st.unsubscribe?.(); } catch {}
      }
    }
    for (const nativeSid of liveIds) {
      if (liveDesktopStreams.get(nativeSid)?.unsubscribe) continue;
      if ((unsupportedLiveDesktopUntil.get(nativeSid) || 0) > now) continue;
      let canonicalSid = nativeSid;
      try {
        const { aliasToCanonical } = await scanLocalSessions({ targetId: nativeSid });
        canonicalSid = aliasToCanonical.get(nativeSid) || nativeSid;
      } catch {}
      const previous = liveDesktopStreams.get(nativeSid);
      if (previous?.unsubscribe) continue;
      const st = previous || {
        nativeSid,
        canonicalSid,
        connected: false,
        turnActive: null,
        hasBackgroundWork: false,
        liveUpdatedAtMs: 0,
        activeTurnId: "",
        runId: "",
        assistantMsgId: "",
        accumulatedText: "",
        model: "",
        canSteer: undefined,
        turnState: null,
        unsubscribe: null,
      };
      liveDesktopStreams.set(nativeSid, st);

      const updateSteering = (turnId, canSteer, desktopLiveBridge) => {
        if (!turnId) return;
        const active = activeForSession(st.canonicalSid) || activeForSession(nativeSid);
        if (active?.transport === "desktop") {
          active.updateDesktopSteering(turnId, canSteer, desktopLiveBridge);
        } else if (!active) {
          emitPassiveEvent({ type: "session.updated", harness: "copilot", sessionId: st.canonicalSid,
            ...(st.runId ? { runId: st.runId } : {}), turnId, desktopNative: true, canSteer,
            ...(desktopLiveBridge === undefined ? {} : { desktopLiveBridge }) });
        }
      };

      const ensurePassiveTurn = (interactionId) => {
        const nextTurnId = interactionId ? "desktop:" + interactionId : (st.activeTurnId || `desktop:${Date.now()}`);
        if (st.runId && st.activeTurnId === nextTurnId) return;
        st.activeTurnId = nextTurnId;
        st.runId = `desktop_live_${nativeSid.slice(0, 8)}_${safeIdSegment(interactionId || Date.now())}`;
        st.assistantMsgId = `msg_desk_${crypto.randomBytes(4).toString("hex")}`;
        st.accumulatedText = "";
        emitPassiveEvent({
          type: "turn.started",
          runId: st.runId,
          harness: "copilot",
          sessionId: st.canonicalSid,
          turnId: st.activeTurnId,
          nativeSessionId: nativeSid,
          externalTurn: true,
          canSteer: desktopCanSteer({ live: st }),
          canInterrupt: true,
          ...(st.model ? { model: st.model } : {}),
          timestampMs: Date.now(),
        });
        emitPassiveEvent({
          type: "message.created",
          runId: st.runId,
          harness: "copilot",
          sessionId: st.canonicalSid,
          message: {
            id: st.assistantMsgId,
            role: "assistant",
            text: "",
            status: "running",
            createdAtMs: Date.now(),
          },
        });
      };

      const finishPassiveTurn = (aborted = false, errText = "") => {
        if (!st.runId) {
          st.activeTurnId = "";
          return;
        }
        const finishedRunId = st.runId;
        const finishedTurnId = st.activeTurnId;
        const replyText = st.accumulatedText;
        const msgId = st.assistantMsgId;
        st.runId = "";
        st.activeTurnId = "";
        st.assistantMsgId = "";
        st.accumulatedText = "";
        clearDesktopInteractions((e) => e.nativeSessionId === nativeSid, aborted ? "interrupted" : "completed");
        if (errText) {
          emitPassiveEvent({
            type: "turn.error",
            runId: finishedRunId,
            harness: "copilot",
            sessionId: st.canonicalSid,
            turnId: finishedTurnId,
            error: scrubSecrets(errText),
            timestampMs: Date.now(),
          });
          return;
        }
        if (msgId) {
          emitPassiveEvent({
            type: "message.completed",
            runId: finishedRunId,
            harness: "copilot",
            sessionId: st.canonicalSid,
            message: {
              id: msgId,
              role: "assistant",
              text: replyText,
              status: "completed",
              createdAtMs: Date.now(),
            },
          });
        }
        emitPassiveEvent({
          type: aborted ? "turn.interrupted" : "turn.completed",
          runId: finishedRunId,
          harness: "copilot",
          sessionId: st.canonicalSid,
          turnId: finishedTurnId,
          reply: replyText,
          timestampMs: Date.now(),
        });
      };

      st.unsubscribe = subscribeDesktopEvents({
        sessionId: nativeSid,
        copilotHome: copilotDbRoot,
        onPacket: (packet) => {
          if (packet?.type === "subscribed") {
            st.connected = true;
            st.liveUpdatedAtMs = Date.now();
            if (packet.model) st.model = String(packet.model);
            st.canSteer = typeof packet.canSteer === "boolean" ? packet.canSteer : undefined;
            st.hasBackgroundWork = Boolean(packet.hasBackgroundWork);
            st.turnActive =
              typeof packet.turnActive === "boolean"
                ? packet.turnActive
                : Boolean(packet.activeTurnId || st.hasBackgroundWork);
            if (st.turnActive === false) {
              if (st.runId) finishPassiveTurn(false);
              st.activeTurnId = "";
              st.runId = "";
            } else if (st.turnActive && packet.activeTurnId) {
              const nextTurnId = String(packet.activeTurnId);
              if (st.activeTurnId !== nextTurnId) {
                st.runId = "";
                st.accumulatedText = "";
              }
              st.activeTurnId = nextTurnId;
            }
            if (st.activeTurnId) {
              if (st.turnState?.id !== st.activeTurnId) st.turnState = { id: st.activeTurnId };
              if (typeof packet.canSteer === "boolean") updateSteering(st.activeTurnId, desktopCanSteer({ live: st }), true);
            }
            emitPassiveEvent({ type: "session.native.updated", harness: "copilot", sessionId: st.canonicalSid });
            return;
          }
          if (packet?.type === "session.event_oversized") {
            st.connected = true;
            st.liveUpdatedAtMs = Date.now();
            if (typeof packet.hasBackgroundWork === "boolean") {
              st.hasBackgroundWork = packet.hasBackgroundWork;
            }
            if (typeof packet.turnActive === "boolean") {
              st.turnActive = Boolean(packet.turnActive || st.hasBackgroundWork);
            } else if (packet.activeTurnId || st.hasBackgroundWork) {
              st.turnActive = true;
            } else if (["session.idle", "abort", "session.shutdown", "session.error"].includes(String(packet.eventType || ""))) {
              st.turnActive = false;
            }
            return;
          }
          if (packet?.type !== "session.event") return;
          const evt = packet.event || {};
          const evtType = String(evt.type || "");
          const data = evt.data || {};
          const isRoot = !evt.agentId && !data.parentToolCallId && !String(data.source || "").startsWith("agent-");
          const previousSettled = Number(st.turnState?.settledAtMs || 0);
          const previousCanSteer = isRoot ? desktopCanSteer({ live: st }) : false;
          if (isRoot || evtType === "subagent.started" || evtType === "subagent.completed" || evtType === "subagent.failed") {
            st.turnState = advanceCopilotDesktopTurn(st.turnState, evt, nativeTimeMs(evt.timestamp, Date.now()));
          }
          st.connected = true;
          st.liveUpdatedAtMs = Date.now();
          const isHardTerminalRoot = isRoot && ["session.idle", "abort", "session.shutdown", "session.error"].includes(evtType);
          const isTerminalRoot = isHardTerminalRoot || Boolean(isRoot && st.turnState?.settledAtMs && !previousSettled);
          const turnStateBgWork = Boolean(
            !st.turnState?.shutdownConfirmed &&
            !st.turnState?.interrupted &&
            !st.turnState?.errored &&
            ((st.turnState?.activeSubagents?.length || 0) > 0 || (st.turnState?.activeAttachedShells?.length || 0) > 0)
          );
          if (isHardTerminalRoot) {
            st.hasBackgroundWork = false;
          } else if (typeof packet.hasBackgroundWork === "boolean") {
            st.hasBackgroundWork = Boolean(packet.hasBackgroundWork || turnStateBgWork);
          } else {
            st.hasBackgroundWork = turnStateBgWork;
          }
          if (isTerminalRoot) {
            st.turnActive = Boolean(st.hasBackgroundWork);
          } else if (typeof packet.turnActive === "boolean") {
            st.turnActive = Boolean(packet.turnActive || st.hasBackgroundWork);
          } else if (Object.prototype.hasOwnProperty.call(packet, "activeTurnId")) {
            st.turnActive = Boolean(packet.activeTurnId || st.hasBackgroundWork);
          } else if (
            isRoot &&
            [
              "user.message",
              "assistant.turn_start",
              "assistant.message_delta",
              "assistant.delta",
              "content.delta",
              "assistant.reasoning_delta",
              "tool.execution_start",
              "session.compaction_start",
            ].includes(evtType) &&
            !(evtType === "assistant.turn_start" && st.turnState?.abortedInteractionId && data.interactionId === st.turnState.abortedInteractionId)
          ) {
            st.turnActive = true;
          } else if (st.hasBackgroundWork) {
            st.turnActive = true;
          }
          if (isRoot) {
            if (typeof packet.canSteer === "boolean") st.canSteer = packet.canSteer;
            else if (evtType === "session.fusion_completed" || evtType === "session.model_change") st.canSteer = undefined;
            if (["session.start", "session.resume", "session.model_change"].includes(evtType) && data.source !== "agent") {
              const nextModel = data.selectedModel || data.newModel || data.model;
              if (typeof nextModel === "string" && nextModel) st.model = nextModel;
            }
            const nextCanSteer = desktopCanSteer({ live: st });
            const ownedCapability = typeof packet.canSteer === "boolean" && hasActiveProcForSession(nativeSid);
            if (previousCanSteer !== nextCanSteer || ownedCapability) {
              const activeTurnId = typeof packet.activeTurnId === "string" ? packet.activeTurnId : st.activeTurnId;
              updateSteering(activeTurnId, nextCanSteer);
            }
          }

          if (
            evtType.startsWith("elicitation.") ||
            evtType.startsWith("user_input.") ||
            evtType.startsWith("permission.") ||
            evtType.startsWith("exit_plan_mode.") ||
            evtType === "human_response.recorded"
          ) {
            void refreshDesktopInteractions().catch(() => {});
          }

          // When Hub itself is running a turn on this session, Hub's startTurn stream owns emission.
          if (hasActiveProcForSession(st.canonicalSid) || hasActiveProcForSession(nativeSid)) {
            if (isRoot && (["session.idle", "abort", "session.shutdown", "session.error"].includes(evtType) ||
                (st.turnState?.settledAtMs && !previousSettled))) {
              st.activeTurnId = "";
            }
            return;
          }

          if (isRoot && evtType === "user.message" && data.content) {
            const text = sanitizeMessageText(String(data.content), { role: "user" }).trim();
            const isSteering = data.delivery === "steering";
            if (!isSteering) {
              ensurePassiveTurn(data.interactionId || evt.id || "");
            }
            if (text) {
              emitPassiveEvent({
                type: "message.created",
                ...(st.runId ? { runId: st.runId } : {}),
                harness: "copilot",
                sessionId: st.canonicalSid,
                message: {
                  id: evt.id || `u_desk_${crypto.randomBytes(4).toString("hex")}`,
                  role: "user",
                  text,
                  ...(isSteering ? { steering: true } : {}),
                  status: "completed",
                  createdAtMs: Date.now(),
                },
              });
            }
          } else if (isRoot && evtType === "assistant.turn_start") {
            ensurePassiveTurn(data.interactionId || "");
          } else if (isRoot && (evtType === "assistant.message_delta" || evtType === "assistant.delta" || evtType === "content.delta")) {
            const delta = String(data.deltaContent ?? data.delta ?? data.content ?? data.text ?? "");
            if (delta) {
              if (!st.runId) ensurePassiveTurn(data.interactionId || "");
              st.accumulatedText += delta;
              emitPassiveEvent({
                type: "message.delta",
                runId: st.runId,
                harness: "copilot",
                sessionId: st.canonicalSid,
                messageId: st.assistantMsgId,
                role: "assistant",
                delta,
                text: st.accumulatedText,
              });
            }
          } else if (isRoot && evtType === "assistant.message" && data.content) {
            const msgText = String(data.content);
            if (!st.runId) ensurePassiveTurn(data.interactionId || "");
            const delta = !st.accumulatedText
              ? msgText
              : msgText.startsWith(st.accumulatedText)
              ? msgText.slice(st.accumulatedText.length)
              : "";
            if (!st.accumulatedText || msgText.startsWith(st.accumulatedText)) {
              st.accumulatedText = msgText;
            }
            if (delta) {
              emitPassiveEvent({
                type: "message.delta",
                runId: st.runId,
                harness: "copilot",
                sessionId: st.canonicalSid,
                messageId: st.assistantMsgId,
                role: "assistant",
                delta,
                text: st.accumulatedText,
              });
            }
          } else if (isRoot && evtType === "abort") {
            finishPassiveTurn(true);
          } else if (isRoot && evtType === "session.error") {
            finishPassiveTurn(false, String(data.message || data.error || "Copilot Desktop turn failed"));
          } else if (isRoot && ["session.idle", "session.shutdown"].includes(evtType)) {
            finishPassiveTurn(false);
          } else if (isRoot && st.turnState?.settledAtMs && !previousSettled) {
            finishPassiveTurn(false);
          }
        },
        onClose: ({ reason } = {}) => {
          const wasConnected = st.connected;
          st.connected = false;
          st.unsubscribe = null;
          if (reason === "unsupported") {
            unsupportedLiveDesktopUntil.set(nativeSid, Date.now() + 30_000);
          }
          if (wasConnected) {
            updateSteering(st.activeTurnId, false, false);
            emitPassiveEvent({ type: "session.native.updated", harness: "copilot", sessionId: st.canonicalSid });
          }
        },
      });
    }
  };

  const sessionDigest = (s) =>
    `${s.status || "idle"}:${Number(s.updatedAtMs) || 0}:${s.title || ""}:${s.preview || ""}:${s.model || ""}`;

  const reconcileDesktopCatalog = async ({ emitInitial = false } = {}) => {
    if (catalogReconcileInFlight) return catalogReconcileInFlight;
    catalogReconcileInFlight = (async () => {
      try {
        const list = await listSessions({ limit: 80 });
        const seenIds = new Set();
        const hadBaseline = knownDesktopCatalogDigests.size > 0;
        for (const s of list) {
          seenIds.add(s.id);
          const nextDigest = sessionDigest(s);
          const prevDigest = knownDesktopCatalogDigests.get(s.id);
          knownDesktopCatalogDigests.set(s.id, nextDigest);
          if ((hadBaseline || emitInitial) && prevDigest !== nextDigest) {
            emitPassiveEvent({
              type: "session.updated",
              harness: "copilot",
              sessionId: s.id,
              session: s,
            });
          }
        }
        if (hadBaseline) {
          for (const prevId of Array.from(knownDesktopCatalogDigests.keys())) {
            if (!seenIds.has(prevId)) {
              knownDesktopCatalogDigests.delete(prevId);
              const desktop = await readDesktopSession(prevId).catch(() => null);
              if (desktop?.archived_at) {
                emitPassiveEvent({
                  type: "session.deleted",
                  harness: "copilot",
                  sessionId: prevId,
                });
              }
            }
          }
        }
      } catch {}
    })().finally(() => {
      catalogReconcileInFlight = null;
    });
    return catalogReconcileInFlight;
  };

  const scheduleCatalogReconcile = (delayMs = 220) => {
    if (catalogReconcileTimer) return;
    catalogReconcileTimer = setTimeout(() => {
      catalogReconcileTimer = null;
      void reconcileDesktopCatalog({ emitInitial: true });
    }, delayMs);
    catalogReconcileTimer.unref?.();
  };

  const handleDesktopSyncEvent = (evt) => {
    if (!evt || typeof evt !== "object") return;
    if (evt.type === "desktop.connection_changed") {
      emitPassiveEvent(evt);
      return;
    }
    const rawSid = String(evt.sessionId || "").trim();
    if (rawSid) {
      void (async () => {
        try {
          const cleanSid = safeSessionId(rawSid);
          const { map, aliasToCanonical } = await scanLocalSessions({ targetId: cleanSid });
          const canonicalId = map.has(cleanSid) ? cleanSid : (aliasToCanonical.get(cleanSid) || cleanSid);
          const found = map.get(canonicalId);
          if (found?.desktop?.archived_at) {
            knownDesktopCatalogDigests.delete(canonicalId);
            emitPassiveEvent({
              type: "session.deleted",
              harness: "copilot",
              sessionId: canonicalId,
            });
            return;
          }
          if (found?.data?.session) {
            const session = found.data.cliSessionId
              ? {
                  ...found.data.session,
                  nativeSessionId: found.data.cliSessionId,
                  nativeClient: "copilot",
                  nativeResumeMode: desktopSteeringAvailable(found.data.cliSessionId) ? "shared" : "after-turn",
                }
              : found.data.session;
            knownDesktopCatalogDigests.set(canonicalId, sessionDigest(session));
            emitPassiveEvent({
              type: "session.updated",
              harness: "copilot",
              sessionId: canonicalId,
              session,
            });
            emitPassiveEvent({
              type: "session.native.updated",
              harness: "copilot",
              sessionId: canonicalId,
            });
          } else if (evt.type === "desktop.catalog_changed") {
            const desktop = await readDesktopSession(cleanSid).catch(() => null);
            if (desktop?.archived_at || evt.eventType === "session_deletion_succeeded" || evt.eventType === "workspace_deleted") {
              knownDesktopCatalogDigests.delete(canonicalId);
              emitPassiveEvent({
                type: "session.deleted",
                harness: "copilot",
                sessionId: canonicalId,
              });
            }
          }
        } catch {}
      })();
    }
    if (evt.type === "desktop.catalog_changed") {
      scheduleCatalogReconcile(200);
    }
  };

  desktopSyncBridge = createCopilotDesktopSyncBridge({
    copilotHome: copilotDbRoot,
    copilotStateDir,
    shouldPoll: () => (typeof observerShouldPoll === "function" ? observerShouldPoll() : true),
    onEvent: handleDesktopSyncEvent,
  });

  const setLiveEventHandler = (fn) => {
    observerEmit = typeof fn === "function" ? fn : null;
  };

  const startObserver = ({ shouldPoll, onEvent } = {}) => {
    if (onEvent !== undefined) observerEmit = typeof onEvent === "function" ? onEvent : null;
    if (shouldPoll !== undefined) observerShouldPoll = typeof shouldPoll === "function" ? shouldPoll : null;
    if (
      observerTimer ||
      config.demo ||
      config.mode === "node" ||
      process.env.HARNESS_HUB_DISABLE_COPILOT_OBSERVER === "1"
    ) {
      return;
    }
    if (!desktopBackfillDone && canSyncDesktopDb()) {
      desktopBackfillDone = true;
      try {
        const bf = backfillRecentSessionsToDesktopDb({
          copilotHome: copilotDbRoot,
          copilotStateDir,
        });
        if (bf.syncedCount > 0 || bf.repairedCount > 0) {
          desktopSyncBridge.requestDesktopSidebarRefresh({ hints: bf.refreshHints });
        }
      } catch {}
    }
    desktopSyncBridge.start();
    void reconcileDesktopCatalog({ emitInitial: false });
    const pollMs = Math.max(500, Number(config.copilotObserverPollMs) || 2500);
    const tick = () => {
      if (typeof observerShouldPoll === "function" && observerShouldPoll() === false) return;
      void syncLiveDesktopSubscriptions().catch(() => {});
      void refreshDesktopInteractions();
    };
    tick();
    observerTimer = setInterval(tick, pollMs);
    observerTimer.unref?.();
  };

  const stopObserver = () => {
    for (const active of Array.from(activeProcs.values())) {
      if (!active || active.transport === "desktop") continue;
      active.interrupted = true;
      try { active.cancelAcp?.(); } catch {}
      try {
        if (active.child?.stdin && !active.child.stdin.destroyed) active.child.stdin.end();
      } catch {}
      if (active.child && active.child.exitCode === null && !active.child.killed) {
        try { terminateChildProcessTree(active.child); } catch {}
      }
      try {
        const targetSid = active.nativeSessionId || active.sessionId || "";
        const liveStream = getLiveDesktopStreamStatus(targetSid);
        if (!liveStream?.turnActive && !liveStream?.hasBackgroundWork) {
          active.syncDesktopStop?.();
        }
      } catch {}
    }
    if (observerTimer) {
      clearInterval(observerTimer);
      observerTimer = null;
    }
    if (catalogReconcileTimer) {
      clearTimeout(catalogReconcileTimer);
      catalogReconcileTimer = null;
    }
    desktopSyncBridge?.stop();
    knownDesktopCatalogDigests.clear();
    for (const st of liveDesktopStreams.values()) {
      st.connected = false;
      try { st.unsubscribe?.(); } catch {}
    }
    liveDesktopStreams.clear();
    clearDesktopInteractions(() => true, "observer_stopped");
  };

  const renameSession = async (sessionId, title) => {
    const cleanId = safeSessionId(sessionId);
    const cleanTitle = toPlainPreview(String(title || "").trim(), 120);
    if (!cleanTitle) {
      throw Object.assign(new Error("Session title cannot be empty"), { statusCode: 400 });
    }
    const { map, aliasToCanonical } = await scanLocalSessions({ targetId: cleanId });
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    const nativeSid = found?.data?.cliSessionId || found?.data?.session?.nativeSessionId || cleanId;
    let updatedAny = false;

    if (desktopSteeringAvailable(nativeSid)) {
      const rpcRes = await dispatchDesktopRpc({
        sessionId: nativeSid,
        copilotHome: copilotDbRoot,
        operation: "rename",
        title: cleanTitle,
      }).catch(() => null);
      if (rpcRes?.ok) updatedAny = true;
    }

    try {
      const wsDir = assertPathUnderRoots(path.join(copilotStateDir, safeSessionId(nativeSid)), allowedRoots);
      if ((await fs.stat(wsDir).catch(() => null))?.isDirectory()) {
        const wsPath = path.join(wsDir, "workspace.yaml");
        let raw = await fs.readFile(wsPath, "utf8").catch(() => `id: ${nativeSid}\n`);
        const escaped = JSON.stringify(cleanTitle);
        raw = /^name:/m.test(raw)
          ? raw.replace(/^name:.*$/m, `name: ${escaped}`)
          : raw.replace(/\s*$/, `\nname: ${escaped}\n`);
        raw = /^user_named:/m.test(raw)
          ? raw.replace(/^user_named:.*$/m, "user_named: true")
          : raw.replace(/\s*$/, "\nuser_named: true\n");
        await writeFileAtomic(wsPath, raw, { mode: 0o600 });
        updatedAny = true;
      }
    } catch {}

    let desktopSessionType = "";
    let desktopWorkspaceId = "";
    let desktopProjectPath = "";
    let desktopContainerKind = "";
    try {
      if ((await fs.stat(desktopDbPath).catch(() => null))?.isFile()) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(desktopDbPath, { timeout: 500 });
        try {
          const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name));
          if (cols.has("session_type")) {
            const sRow = db.prepare("SELECT session_type FROM sessions WHERE id = ? LIMIT 1").get(nativeSid);
            desktopSessionType = String(sRow?.session_type || "");
          }
          if (cols.has("title")) {
            const sql = cols.has("title_source")
              ? "UPDATE sessions SET title = ?, title_source = 'user' WHERE id = ?"
              : "UPDATE sessions SET title = ? WHERE id = ?";
            const info = db.prepare(sql).run(cleanTitle, nativeSid);
            if (info.changes > 0) updatedAny = true;
          }
          const hasWorkspaces = db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
            .get();
          if (hasWorkspaces) {
            const wsCols = new Set(db.prepare("PRAGMA table_info(workspaces)").all().map((c) => c.name));
            if (wsCols.has("session_id")) {
              try {
                const wsInfo = db
                  .prepare(
                    "SELECT w.id AS workspace_id, p.main_repo_path, p.container_kind FROM workspaces w LEFT JOIN projects p ON p.id = w.project_id WHERE w.session_id = ? LIMIT 1"
                  )
                  .get(nativeSid);
                desktopWorkspaceId = String(wsInfo?.workspace_id || "");
                desktopProjectPath = String(wsInfo?.main_repo_path || "");
                desktopContainerKind = String(wsInfo?.container_kind || "");
              } catch {}
            }
            if (wsCols.has("name") && wsCols.has("session_id")) {
              const wsSets = ["name = ?"];
              const wsParams = [cleanTitle];
              if (wsCols.has("name_source")) wsSets.push("name_source = 'user'");
              if (wsCols.has("updated_at")) {
                wsSets.push("updated_at = ?");
                wsParams.push(new Date().toISOString());
              }
              wsParams.push(nativeSid);
              const wsInfo = db.prepare(`UPDATE workspaces SET ${wsSets.join(", ")} WHERE session_id = ?`).run(...wsParams);
              if (wsInfo.changes > 0) updatedAny = true;
            }
          }
        } finally {
          db.close();
        }
      }
    } catch {}

    try {
      if ((await fs.stat(copilotDbPath).catch(() => null))?.isFile()) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(copilotDbPath, { timeout: 500 });
        try {
          const info = db.prepare("UPDATE sessions SET summary = ? WHERE id = ?").run(cleanTitle, nativeSid);
          if (info.changes > 0) updatedAny = true;
        } finally {
          db.close();
        }
      }
    } catch {}

    if (found?.kind === "hub" && found.rawHubData) {
      const next = structuredClone(found.rawHubData);
      next.session.title = cleanTitle;
      next.session.updatedAtMs = Date.now();
      await saveHubSession(next).catch(() => {});
      updatedAny = true;
    }
    invalidateSessionCaches(cleanId, canonicalId, nativeSid);

    if (updatedAny && !config.demo && config.mode !== "node") {
      desktopSyncBridge?.requestDesktopSidebarRefresh({
        sessionId: nativeSid,
        sessionType: desktopSessionType,
        workspaceId: desktopWorkspaceId,
        projectPath: desktopProjectPath,
        containerKind: desktopContainerKind,
        title: cleanTitle,
        titleSource: "user",
      });
    }
    return updatedAny ? { ok: true, title: cleanTitle } : { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    if (!(await isSessionIdle(cleanId))) {
      return { ok: false, error: "Copilot session is currently running." };
    }
    const { map, aliasToCanonical } = await scanLocalSessions({ targetId: cleanId }).catch(() => ({ map: new Map(), aliasToCanonical: new Map() }));
    const canonicalId = map.has(cleanId) ? cleanId : (aliasToCanonical.get(cleanId) || cleanId);
    const found = map.get(canonicalId);
    const nativeSid = found?.data?.cliSessionId || found?.data?.session?.nativeSessionId || cleanId;
    let removed = false;

    try {
      const cleanFile = safeSessionFilename(canonicalId);
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), [hubStoreDir]);
      hubFileCache.delete(filePath);
      await fs.unlink(filePath);
      removed = true;
    } catch {}

    let desktopSessionType = "";
    let desktopWorkspaceId = "";
    try {
      if ((await fs.stat(desktopDbPath).catch(() => null))?.isFile()) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(desktopDbPath, { timeout: 500 });
        try {
          const nowIso = new Date().toISOString();
          const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name));
          if (cols.has("session_type")) {
            const sRow = db.prepare("SELECT session_type FROM sessions WHERE id = ? LIMIT 1").get(nativeSid);
            desktopSessionType = String(sRow?.session_type || "");
          }
          if (cols.has("archived_at")) {
            const archiveSql = cols.has("is_running")
              ? "UPDATE sessions SET archived_at = ?, is_running = 0 WHERE id = ?"
              : "UPDATE sessions SET archived_at = ? WHERE id = ?";
            const info = db.prepare(archiveSql).run(nowIso, nativeSid);
            if (info.changes > 0) removed = true;
          }
          const hasWorkspaces = db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
            .get();
          if (hasWorkspaces) {
            const wsCols = new Set(db.prepare("PRAGMA table_info(workspaces)").all().map((c) => c.name));
            if (wsCols.has("session_id")) {
              const wsRow = db.prepare("SELECT id FROM workspaces WHERE session_id = ? LIMIT 1").get(nativeSid);
              desktopWorkspaceId = String(wsRow?.id || "");
            }
            if (wsCols.has("archived_at") && wsCols.has("session_id")) {
              const wsInfo = db.prepare("UPDATE workspaces SET archived_at = ? WHERE session_id = ?").run(nowIso, nativeSid);
              if (wsInfo.changes > 0) removed = true;
            }
          }
        } finally {
          db.close();
        }
      }
    } catch {}

    try {
      if ((await fs.stat(copilotDbPath).catch(() => null))?.isFile()) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(copilotDbPath, { timeout: 500 });
        try {
          db.prepare("DELETE FROM turns WHERE session_id = ?").run(nativeSid);
          const info = db.prepare("DELETE FROM sessions WHERE id = ?").run(nativeSid);
          if (info.changes > 0) removed = true;
        } finally {
          db.close();
        }
      }
    } catch {}

    try {
      const stateFolder = assertPathUnderRoots(path.join(copilotStateDir, safeSessionId(nativeSid)), [copilotStateDir]);
      if ((await fs.stat(stateFolder).catch(() => null))?.isDirectory()) {
        await fs.rm(stateFolder, { recursive: true, force: true });
        removed = true;
      }
    } catch {}
    invalidateSessionCaches(cleanId, canonicalId, nativeSid);

    if (removed && !config.demo && config.mode !== "node") {
      desktopSyncBridge?.requestDesktopSidebarRefresh({
        action: "archive",
        sessionId: nativeSid,
        sessionType: desktopSessionType,
        workspaceId: desktopWorkspaceId,
      });
    }
    return removed ? { ok: true } : { ok: false };
  };

  return {
    id: "copilot",
    supportsImageInput: true,
    hasActiveRun: (runId) => Boolean(runId && activeProcs.has(runId)),
    isSubprocessRun: (runId) => {
      const entry = runId ? activeProcs.get(runId) : null;
      return Boolean(entry && entry.transport !== "desktop");
    },
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    watchSession,
    startTurn,
    steerTurn,
    interruptTurn,
    renameSession,
    respondToInteraction,
    listPendingInteractions,
    refreshDesktopInteractions,
    setLiveEventHandler,
    isSessionIdle,
    startObserver,
    stopObserver,
    deleteSession
  };
}

