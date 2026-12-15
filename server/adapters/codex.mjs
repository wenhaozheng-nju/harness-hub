import crypto from "node:crypto";
import { watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  spawnCli,
  stripWinVerbatimPrefix,
  terminateChildProcessTree,
  writeFileAtomic
} from "../lib/platform.mjs";
import {
  assertPathUnderRoots,
  canUseFullAccess as checkFullAccessGate,
  safeSessionFilename,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { COPILOT_IMAGE_ONLY_PROMPT } from "../lib/input-images.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import { createCodexAppServer, normalizeCodexCollaborationMode } from "../lib/codex-app-server.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["read-only", "workspace-write"]);
const FULL_ACCESS_MODE = "danger-full-access";
const MAX_MODEL_CACHE_BYTES = 8 * 1024 * 1024;
const MODEL_CATALOG_TTL_MS = 30_000;
const MAX_JSONL_BYTES = 1_500_000;
const MAX_SCANNED_FILES = 60;
const MAX_SCANNED_THREADS = 200;
const MAX_ZST_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_ZST_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZST_CACHE_ENTRIES = 4;
const decompressZstd = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : null;

function makeHttpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function archivedSessionError(id) {
  return makeHttpError(`Codex session ${id} is archived. Unarchive it before continuing.`, 409);
}

function isArchivedCliError(message) {
  return /\b(?:thread|session) (?:[\w.:@-]+ )?is archived\b/i.test(message);
}

function parsePositiveTokenInt(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean" || typeof raw === "string") {
    return undefined;
  }
  const num = typeof raw === "bigint" ? Number(raw) : Number(raw);
  return Number.isFinite(num) && Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function normalizeSqliteTimestampMs(msVal, secVal, fallbackMs) {
  const ms = Number(msVal);
  if (Number.isFinite(ms) && ms > 0) return Math.floor(ms);
  const sec = Number(secVal);
  if (Number.isFinite(sec) && sec > 0) {
    return sec < 1e12 ? Math.floor(sec * 1000) : Math.floor(sec);
  }
  return fallbackMs;
}

const PUBLIC_CODEX_MODELS = Object.freeze([
  { id: "gpt-5-codex", label: "GPT-5 Codex", provider: "openai", default: true },
  { id: "gpt-5", label: "GPT-5", provider: "openai" },
  { id: "o4-mini", label: "o4-mini", provider: "openai" },
  { id: "o3", label: "o3", provider: "openai" }
]);

function parseNativeModelCatalog(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((model) => !model?.hidden && model?.visibility !== "hide")
    .map((model) => {
      const id = String(model?.model || model?.slug || model?.id || "").trim();
      const rawLevels = model?.supportedReasoningEfforts ?? model?.supported_reasoning_levels;
      const efforts = Array.isArray(rawLevels)
        ? [...new Set(rawLevels.map((level) => String(level?.reasoningEffort || level?.effort || level || "").trim())
          .filter((level) => /^[a-z][a-z0-9_-]{0,31}$/.test(level)))]: undefined;
      const defaultEffort = model?.defaultReasoningEffort || model?.default_reasoning_level;
      return {
        id,
        label: model?.displayName || model?.display_name || id,
        provider: "openai",
        ...(model?.isDefault ? { default: true } : {}),
        ...(efforts ? { efforts } : {}),
        ...(efforts?.includes(defaultEffort) ? { defaultEffort } : {}),
      };
    })
    .filter((model) => model.id);
}

function rolloutTail(buffer, truncated) {
  const text = buffer.toString("utf8");
  if (!truncated) return text;
  const firstNl = text.indexOf("\n");
  return firstNl >= 0 ? text.slice(firstNl + 1) : "";
}

async function readBoundedText(filePath, compressedCache) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return "";
    if (/\.zst$/i.test(filePath)) {
      if (!decompressZstd || !stat.size || stat.size > MAX_ZST_COMPRESSED_BYTES) return "";
      const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const cached = compressedCache.get(filePath);
      if (cached?.key === key) {
        compressedCache.delete(filePath);
        compressedCache.set(filePath, cached);
        return cached.text;
      }
      const compressed = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < compressed.length) {
        const { bytesRead } = await handle.read(compressed, offset, compressed.length - offset, offset);
        if (!bytesRead) return "";
        offset += bytesRead;
      }
      const raw = await decompressZstd(compressed, { maxOutputLength: MAX_ZST_DECOMPRESSED_BYTES });
      const tail = Math.max(0, raw.length - MAX_JSONL_BYTES);
      const text = rolloutTail(raw.subarray(tail), tail > 0);
      compressedCache.delete(filePath);
      if (compressedCache.size >= MAX_ZST_CACHE_ENTRIES) {
        compressedCache.delete(compressedCache.keys().next().value);
      }
      compressedCache.set(filePath, { key, text });
      return text;
    }
    const size = Math.min(stat.size, MAX_JSONL_BYTES);
    const offset = Math.max(0, stat.size - size);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, offset);
    return rolloutTail(buf.subarray(0, bytesRead), offset > 0);
  } finally {
    await handle.close();
  }
}

async function walkJsonlFiles(rootDir, out = [], depth = 0) {
  if (depth > 5 || out.length >= MAX_SCANNED_FILES * 2) return out;
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(full, out, depth + 1);
    } else if (entry.isFile() && /\.jsonl(?:\.zst)?$/i.test(entry.name)) {
      try {
        const stat = await fs.stat(full);
        out.push({ path: full, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs || stat.mtimeMs });
      } catch {
        // ignore disappearing files
      }
    }
  }
  return out;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      return part?.text || part?.output_text || part?.input_text || "";
    })
    .filter(Boolean)
    .join("\n");
}

function parseCodexRollout(rawText, fileInfo) {
  const messages = [];
  let sessionId = path.basename(fileInfo.path).replace(/\.jsonl(?:\.zst)?$/i, "").replace(/^rollout-/, "");
  let cwd = "";
  let model = "gpt-5-codex";
  let reasoningEffort = "";
  let title = "";
  let createdAtMs = Math.floor(fileInfo.birthtimeMs || fileInfo.mtimeMs || Date.now());
  let updatedAtMs = Math.floor(fileInfo.mtimeMs || Date.now());

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (ts < createdAtMs) createdAtMs = ts;
      if (ts > updatedAtMs) updatedAtMs = ts;
    }

    if (obj.type === "session_meta" && obj.payload) {
      if (obj.payload.id) sessionId = String(obj.payload.id);
      if (obj.payload.cwd) cwd = stripWinVerbatimPrefix(String(obj.payload.cwd));
    } else if (obj.type === "turn_context" && obj.payload) {
      if (obj.payload.cwd) cwd = stripWinVerbatimPrefix(String(obj.payload.cwd));
      if (obj.payload.model) model = String(obj.payload.model);
      reasoningEffort = String(obj.payload.effort || obj.payload.reasoning_effort ||
        obj.payload.collaboration_mode?.settings?.reasoning_effort || reasoningEffort);
    } else if (obj.type === "response_item" && obj.payload) {
      const p = obj.payload;
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
        const text = sanitizeMessageText(extractTextFromContent(p.content), { role: p.role }).trim();
        if (text) {
          if (p.role === "user" && !title) title = text.slice(0, 72);
          messages.push({
            id: p.id || `msg_${messages.length + 1}`,
            role: p.role,
            text,
            status: "completed",
            createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs
          });
        }
      } else if (p.type === "reasoning") {
        const summary = Array.isArray(p.summary)
          ? p.summary.map((s) => s?.text || "").filter(Boolean).join("\n")
          : "";
        if (summary) {
          messages.push({
            id: p.id || `rsn_${messages.length + 1}`,
            role: "reasoning",
            title: "Reasoning",
            text: summary,
            status: "completed",
            createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
            collapsible: true
          });
        }
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        messages.push({
          id: p.call_id || `tool_${messages.length + 1}`,
          role: "tool",
          title: String(p.name || "tool"),
          text: scrubSecrets(typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.input || {}, null, 2)),
          status: "completed",
          createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
          collapsible: true
        });
      }
    }
  }

  const safeId = sessionId.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 160) || "codex_session";
  const lastMsg = messages[messages.length - 1];
  return {
    session: {
      id: safeId,
      harness: "codex",
      title: title || `Codex ${safeId.slice(0, 12)}`,
      preview: toPlainPreview(lastMsg?.text || "", 140),
      cwd: cwd || process.cwd(),
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      status: "idle",
      createdAtMs,
      updatedAtMs
    },
    messages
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

  const genericHubTitle = isGenericSessionTitle(hubSession.title, "Codex", [hubSession.id, resolvedNativeId]);
  const title =
    genericHubTitle && nativeSession.title
      ? nativeSession.title
      : (hubSession.title || nativeSession.title || `Codex ${String(hubSession.id || resolvedNativeId).slice(0, 12)}`);

  const preview =
    nativeIsFresher && nativeSession.preview
      ? nativeSession.preview
      : (hubSession.preview || nativeSession.preview || "");

  const tokensUsed =
    nativeSession.tokensUsed !== undefined ? nativeSession.tokensUsed : hubSession.tokensUsed;

  const mergedSession = {
    ...hubSession,
    id: hubSession.id,
    title,
    preview,
    cwd: nativeIsFresher && nativeSession.cwd ? nativeSession.cwd : (hubSession.cwd || nativeSession.cwd || process.cwd()),
    model: nativeIsFresher && nativeSession.model ? nativeSession.model : (hubSession.model || nativeSession.model || "gpt-5-codex"),
    reasoningEffort: nativeIsFresher
      ? nativeSession.reasoningEffort || hubSession.reasoningEffort
      : hubSession.reasoningEffort || nativeSession.reasoningEffort,
    status: isRunning
      ? "running"
      : (hubSession.status === "error" && !nativeIsFresher ? "error" : (nativeSession.status || hubSession.status || "idle")),
    createdAtMs,
    updatedAtMs,
    ...((hubSession.pinned || nativeSession.pinned) ? { pinned: true } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {})
  };
  if (tokensUsed === undefined) delete mergedSession.tokensUsed;

  const mergedRecord = {
    ...hubRecord,
    session: mergedSession,
    messages: useNativeMessages ? nativeMsgs.slice() : hubMsgs.slice(),
    ...(cliSessionId ? { cliSessionId } : {})
  };

  return {
    record: mergedRecord,
    syncedFromNative: Boolean(useNativeMessages || (nativeIsFresher && nativeUpdated > hubUpdated))
  };
}

export function createCodexAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const codexHome = config.codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const codexSessionsDir = path.join(codexHome, "sessions");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "codex");
  const allowedRoots = [codexHome, codexSessionsDir, hubStoreDir];
  const activeProcs = new Map();
  const compressedCache = new Map();
  const rolloutWatches = new Map();
  const canUseFullAccess = checkFullAccessGate(config, {
    adapterOptIn:
      config.codexAllowFullAccess !== undefined
        ? config.codexAllowFullAccess === true
        : process.env.HARNESS_HUB_CODEX_ALLOW_FULL_ACCESS === "1"
        ? true
        : undefined,
  });
  let modelCatalog = { until: 0, promise: null };
  const appServer = config.codexAppServerUrl && !config.demo ? createCodexAppServer({
    config,
    resolveNativeId: async (id) => {
      const cleanId = safeSessionId(id);
      if (!cleanId.startsWith("codex_")) return cleanId;
      const { map } = await scanLocalRollouts(cleanId);
      const nativeId = map.get(cleanId)?.data?.cliSessionId;
      if (!nativeId) throw makeHttpError("Codex session does not have a native thread binding", 409);
      return safeSessionId(nativeId);
    },
    readArchived: async (id) => (await readArchivedThreadIds([id])).has(id),
  }) : null;

  const resolveSafeMode = (mode) => {
    if (mode === FULL_ACCESS_MODE) {
      if (!canUseFullAccess) {
        throw makeHttpError("Codex full access requires a loopback Hub or explicit host opt-in", 403);
      }
      return mode;
    }
    return SAFE_MODES.includes(mode) ? mode : "workspace-write";
  };

  const readArchivedThreadIds = async (ids) => {
    const archivedIds = new Set();
    if (!ids.length) return archivedIds;
    let db = null;
    try {
      const dbPath = assertPathUnderRoots(path.join(codexHome, "state_5.sqlite"), [codexHome]);
      await fs.access(dbPath);
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
      if (!db.prepare("PRAGMA table_info(threads)").all().some((col) => col.name === "archived")) {
        return archivedIds;
      }
      const stmt = db.prepare("SELECT archived FROM threads WHERE id = ?");
      for (const id of ids) {
        if (stmt.get(id)?.archived) archivedIds.add(id);
      }
      return archivedIds;
    } catch {
      return archivedIds;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
      }
    }
  };

  const hasActiveProcForSession = (sessionId) => {
    for (const entry of activeProcs.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  };
  const findActiveCliSession = (id) => [...activeProcs.values()].find((entry) =>
    entry.sessionId === id || entry.record.cliSessionId === id);
  const isHubRecordRunning = (hubRecord) =>
    hubRecord?.session?.status === "running" || hasActiveProcForSession(hubRecord?.session?.id);

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "codex") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "codex",
      name: appServer ? "Codex App Server" : "Codex CLI",
      category: appServer ? "app-server" : info?.category || "cli",
      available: Boolean(appServer || info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: canUseFullAccess ? [...SAFE_MODES, FULL_ACCESS_MODE] : [...SAFE_MODES],
      defaultMode: "workspace-write",
      supportsStreaming: true,
      supportsSessions: true,
      supportsTurnSteering: Boolean(appServer),
      icon: "terminal"
    };
  };

  const loadModelCatalog = async () => {
    const fallback = () => PUBLIC_CODEX_MODELS.map((model) => ({ ...model }));
    if (config.demo) return fallback();
    const nativeConfigPromise = fs.readFile(path.join(codexHome, "config.toml"), "utf8").catch(() => "");
    const [cachedModels, liveModels, nativeConfig] = await Promise.all([
      nativeConfigPromise.then(async (nativeConfig) => {
        const settings = nativeConfig.split(/^\s*\[/m, 1)[0];
        const configuredCatalog = settings.match(/^\s*model_catalog_json\s*=\s*["']([^"'\r\n]+)["']/m)?.[1];
        const byId = new Map();
        for (const file of ["models_cache.json", "model_catalog.compat.json", configuredCatalog].filter(Boolean)) {
          try {
            const cachePath = assertPathUnderRoots(path.resolve(codexHome, file), [codexHome]);
            const stat = await fs.stat(cachePath);
            if (!stat.isFile() || stat.size > MAX_MODEL_CACHE_BYTES) continue;
            for (const model of parseNativeModelCatalog(JSON.parse(await fs.readFile(cachePath, "utf8")).models)) {
              byId.set(model.id, model);
            }
          } catch {}
        }
        return [...byId.values()];
      }),
      Promise.resolve().then(() => appServer?.listModels?.()).then((items) => parseNativeModelCatalog(items?.data || items)).catch(() => []),
      nativeConfigPromise,
    ]);
    const byId = new Map(cachedModels.map((model) => [model.id, model]));
    const list = liveModels.length ? liveModels.map((model) => ({ ...byId.get(model.id), ...model }))
      : cachedModels.length ? cachedModels : fallback();
    const settings = nativeConfig.split(/^\s*\[/m, 1)[0];
    const cfgModel = settings.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m)?.[1]?.trim();
    const cfgEffort = settings.match(/^\s*model_reasoning_effort\s*=\s*["']([^"'\r\n]+)["']/m)?.[1]?.trim();
    if (cfgModel) {
      const index = list.findIndex((model) => model.id === cfgModel);
      const configured = index < 0
        ? { id: cfgModel, label: `${cfgModel} (configured)`, provider: "openai" }
        : list.splice(index, 1)[0];
      for (const model of list) delete model.default;
      list.unshift({ ...configured, default: true,
        ...(configured.efforts?.includes(cfgEffort) ? { defaultEffort: cfgEffort } : {}),
      });
    }
    return list;
  };

  const listModels = () => {
    const now = Date.now();
    if (!modelCatalog.promise || modelCatalog.until <= now) {
      modelCatalog = { until: now + MODEL_CATALOG_TTL_MS, promise: loadModelCatalog() };
    }
    return modelCatalog.promise;
  };

  const validateEffortForModel = async (model, effort) => {
    if (!model || !effort) return;
    const levels = (await listModels()).find((entry) => entry.id === model)?.efforts;
    if (Array.isArray(levels) && !levels.includes(effort)) {
      throw makeHttpError(`Codex model ${model} does not advertise reasoning effort ${effort}`, 400);
    }
  };

  const saveHubSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  const readCodexStateThreads = async (lookupIds) => {
    const dbMap = new Map();
    const dbPath = path.join(codexHome, "state_5.sqlite");
    let confinedDbPath;
    try {
      confinedDbPath = assertPathUnderRoots(dbPath, [codexHome]);
      await fs.access(confinedDbPath);
    } catch {
      return dbMap;
    }

    let db = null;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(confinedDbPath, { readOnly: true, timeout: 2000 });
      const tableInfo = db.prepare("PRAGMA table_info(threads)").all();
      if (!Array.isArray(tableInfo) || tableInfo.length === 0) {
        return dbMap;
      }
      const colSet = new Set(tableInfo.map((c) => String(c?.name || "").toLowerCase()));
      if (!colSet.has("id")) {
        return dbMap;
      }

      const hasTokensUsed = colSet.has("tokens_used");
      const selectCols = ["id"];
      for (const col of [
        "title",
        "preview",
        "first_user_message",
        "cwd",
        "model",
        "reasoning_effort",
        "created_at",
        "created_at_ms",
        "updated_at",
        "updated_at_ms",
        "rollout_path",
        "is_pinned",
        "archived"
      ]) {
        if (colSet.has(col)) selectCols.push(col);
      }
      if (hasTokensUsed) selectCols.push("tokens_used");

      const whereClause = colSet.has("archived") ? "WHERE (archived IS NULL OR archived = 0)" : "";
      const orderExpr = colSet.has("updated_at_ms")
        ? "COALESCE(updated_at_ms, 0) DESC"
        : colSet.has("updated_at")
          ? "COALESCE(updated_at, 0) DESC"
          : "rowid DESC";

      const sql = `SELECT ${selectCols.join(", ")} FROM threads ${whereClause} ORDER BY ${orderExpr} LIMIT ?`;
      const rows = db.prepare(sql).all(MAX_SCANNED_THREADS);
      for (const lookupId of lookupIds) {
        if (rows.some((row) => row.id === lookupId)) continue;
        const row = db.prepare(`SELECT ${selectCols.join(", ")} FROM threads WHERE id = ?`).get(lookupId);
        if (row) rows.push(row);
      }
      const now = Date.now();

      for (const row of rows) {
        const rawId = String(row?.id || "").trim();
        if (!rawId) continue;
        const safeId = rawId.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 160);
        if (!safeId) continue;

        const updatedAtMs = normalizeSqliteTimestampMs(row.updated_at_ms, row.updated_at, now);
        const createdAtMs = normalizeSqliteTimestampMs(row.created_at_ms, row.created_at, updatedAtMs);
        const title = String(row.title || row.first_user_message || "").trim().slice(0, 72) || `Codex ${safeId.slice(0, 12)}`;
        const preview = toPlainPreview(String(row.preview || row.first_user_message || row.title || ""), 140);
        const tokensUsed = hasTokensUsed ? parsePositiveTokenInt(row.tokens_used) : undefined;

        const session = {
          id: safeId,
          harness: "codex",
          title,
          preview,
          cwd: stripWinVerbatimPrefix(String(row.cwd || "").trim()) || process.cwd(),
          model: String(row.model || "").trim() || "gpt-5-codex",
          ...(row.reasoning_effort ? { reasoningEffort: String(row.reasoning_effort).trim() } : {}),
          status: row.archived ? "archived" : "idle",
          createdAtMs,
          updatedAtMs,
          ...(row.archived ? { archived: true } : {}),
          ...(row.is_pinned ? { pinned: true } : {}),
          ...(tokensUsed !== undefined ? { tokensUsed } : {})
        };

        dbMap.set(safeId, {
          kind: "sqlite",
          rolloutPath: typeof row.rollout_path === "string" ? stripWinVerbatimPrefix(row.rollout_path.trim()) : "",
          data: { session, messages: [] }
        });
      }
    } catch {
      // Graceful fallback if sqlite DB is unreadable or schema differs
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
      }
    }
    return dbMap;
  };

  const readRolloutFromPath = async (rolloutPath, dbSession = null) => {
    const cleanRolloutPath = stripWinVerbatimPrefix(String(rolloutPath || "").trim());
    if (!/\.jsonl(?:\.zst)?$/i.test(cleanRolloutPath)) return null;
    const alternatePath = /\.zst$/i.test(cleanRolloutPath)
      ? cleanRolloutPath.slice(0, -4)
      : `${cleanRolloutPath}.zst`;
    for (const candidate of [cleanRolloutPath, alternatePath]) {
      try {
        const confinedRollout = assertPathUnderRoots(candidate, [codexSessionsDir, codexHome]);
        const stat = await fs.stat(confinedRollout);
        if (!stat.isFile()) continue;
        const text = await readBoundedText(confinedRollout, compressedCache);
        if (!text) continue;
        const parsed = parseCodexRollout(text, {
          path: confinedRollout,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs || stat.mtimeMs
        });
        // SQLite supplies the original identity and session metadata even if
        // the bounded rollout tail no longer includes its opening metadata.
        if (dbSession) {
          parsed.session.id = dbSession.id;
          if (!parsed.session.reasoningEffort && dbSession.reasoningEffort) {
            parsed.session.reasoningEffort = dbSession.reasoningEffort;
          }
          if (dbSession.tokensUsed !== undefined) parsed.session.tokensUsed = dbSession.tokensUsed;
          if (dbSession.pinned) parsed.session.pinned = true;
          if (dbSession.archived) {
            parsed.session.archived = true;
            parsed.session.status = "archived";
          }
        }
        return parsed;
      } catch {
        // Try the sibling file when a rollout is migrated between formats.
      }
    }
    return null;
  };

  const scanLocalRollouts = async (lookupId) => {
    const map = new Map();
    const aliasToCanonical = new Map();
    const seenNativeIds = new Set();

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
              data: parsed,
              nativeSynced: false,
              rolloutHydrated: false,
              sqliteRolloutPath: ""
            });
            if (typeof parsed.cliSessionId === "string" && parsed.cliSessionId.trim()) {
              aliasToCanonical.set(parsed.cliSessionId.trim(), canonicalId);
            }
          }
        } catch {
          // ignore malformed file
        }
      }
    } catch {
      // hub store may not exist yet
    }

    const nativeLookupId = map.get(lookupId)?.data?.cliSessionId;
    const lookupIds = [...new Set([lookupId, nativeLookupId].filter(Boolean))];
    const dbThreads = await readCodexStateThreads(lookupIds);
    const files = await walkJsonlFiles(codexSessionsDir);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const fileInfo of files.slice(0, MAX_SCANNED_FILES)) {
      try {
        const confined = assertPathUnderRoots(fileInfo.path, allowedRoots);
        const text = await readBoundedText(confined, compressedCache);
        if (!text) continue;
        const parsed = parseCodexRollout(text, fileInfo);
        const nativeId = parsed.session.id;
        if (seenNativeIds.has(nativeId)) continue;
        const dbMatch = dbThreads.get(nativeId);
        if (dbMatch?.data?.session?.tokensUsed !== undefined) {
          parsed.session.tokensUsed = dbMatch.data.session.tokensUsed;
        }
        if (dbMatch?.data?.session?.pinned) {
          parsed.session.pinned = true;
        }
        seenNativeIds.add(nativeId);

        const canonicalId = map.has(nativeId) ? nativeId : aliasToCanonical.get(nativeId);
        const existing = canonicalId ? map.get(canonicalId) : null;
        if (existing?.kind === "hub") {
          const merged = mergeHubWithNative(existing.rawHubData, parsed, {
            nativeId,
            isRunning: isHubRecordRunning(existing.rawHubData)
          });
          existing.data = merged.record;
          existing.nativeSynced = merged.syncedFromNative;
          existing.rolloutHydrated = true;
          aliasToCanonical.set(nativeId, canonicalId);
        } else if (!map.has(nativeId)) {
          map.set(nativeId, { kind: "rollout", filePath: confined, data: parsed });
        }
      } catch {
        // skip unreadable rollout
      }
    }

    for (const [id, entry] of dbThreads.entries()) {
      if (seenNativeIds.has(id)) continue;
      const canonicalId = map.has(id) ? id : aliasToCanonical.get(id);
      const existing = canonicalId ? map.get(canonicalId) : null;
      if (existing?.kind === "hub") {
        const merged = mergeHubWithNative(existing.rawHubData, entry.data, {
          nativeId: id,
          isRunning: isHubRecordRunning(existing.rawHubData)
        });
        existing.data = merged.record;
        existing.nativeSynced = existing.nativeSynced || merged.syncedFromNative;
        existing.sqliteRolloutPath = entry.rolloutPath || "";
        existing.sqliteSession = entry.data.session;
        aliasToCanonical.set(id, canonicalId);
      } else if (!map.has(id)) {
        map.set(id, entry);
      }
    }
    return { map, aliasToCanonical };
  };

  const cliSessionSummary = (data) => {
    const nativeSessionId = data.cliSessionId || (!data.session.id.startsWith("codex_") ? data.session.id : "");
    return nativeSessionId ? { ...data.session, nativeSessionId,
      nativeClient: "codex", nativeResumeMode: "after-turn" } : data.session;
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    if (appServer) return appServer.listSessions({ search, limit });
    const { map } = await scanLocalRollouts();
    const q = String(search || "").trim().toLowerCase();
    const entries = Array.from(map.values());
    const archivedIds = await readArchivedThreadIds(entries.map(({ data }) => data.cliSessionId || data.session.id));
    let list = entries
      .filter(({ data }) => !archivedIds.has(data.cliSessionId || data.session.id))
      .map(({ data }) => cliSessionSummary(data));
    if (q) {
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.preview.toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list.slice(0, Math.max(1, Number(limit) || 80));
  };

  const hydrateEntryIfNeeded = async (found) => {
    if (!found) return null;
    if (found.kind === "hub" && !found.rolloutHydrated && found.sqliteRolloutPath) {
      const parsed = await readRolloutFromPath(found.sqliteRolloutPath, found.sqliteSession);
      if (parsed) {
        const merged = mergeHubWithNative(found.rawHubData, parsed, {
          nativeId: parsed.session.id,
          isRunning: isHubRecordRunning(found.rawHubData)
        });
        found.data = merged.record;
        found.nativeSynced = merged.syncedFromNative;
        found.rolloutHydrated = true;
      }
    } else if (found.kind === "sqlite" && found.rolloutPath) {
      const parsed = await readRolloutFromPath(found.rolloutPath, found.data.session);
      if (parsed) {
        found.data = parsed;
      }
    }
    return found;
  };

  const getSessionDetail = async (sessionId, { limit = 200 } = {}) => {
    if (appServer) return appServer.getSessionDetail(sessionId, { limit });
    const cleanId = safeSessionId(sessionId);
    const maxLimit = Math.max(1, Number(limit) || 200);
    const active = findActiveCliSession(cleanId);
    if (active) {
      return {
        session: cliSessionSummary(active.record),
        messages: active.record.messages.slice(-maxLimit).map((message) => ({
          ...message, text: sanitizeMessageText(message.text, { role: message.role }),
        })),
        artifacts: [],
        canReply: true,
        activeTurnId: active.record.session.status === "running" ? active.turnId : null,
      };
    }
    const observed = rolloutWatches.get(cleanId);
    if (observed?.directRollout) {
      const current = await readRolloutFromPath(observed.filePath, observed.sqliteSession);
      if (current?.session.id === cleanId) {
        const archived = (await readArchivedThreadIds([cleanId])).has(cleanId);
        return {
          session: archived ? { ...cliSessionSummary(current), archived: true, status: "archived" } : cliSessionSummary(current),
          messages: current.messages.slice(-maxLimit),
          artifacts: [],
          canReply: !archived,
          activeTurnId: null,
        };
      }
    }
    const { map, aliasToCanonical } = await scanLocalRollouts(cleanId);
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    if (!found) {
      const err = new Error(`Codex session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    await hydrateEntryIfNeeded(found);
    const archived = (await readArchivedThreadIds([found.data.cliSessionId || found.data.session.id])).size > 0;
    if (
      found.kind === "hub" &&
      found.nativeSynced &&
      !isHubRecordRunning(found.rawHubData) &&
      !hasActiveProcForSession(found.data.session.id)
    ) {
      await saveHubSession(found.data).catch(() => {});
    }
    return {
      session: archived ? { ...cliSessionSummary(found.data), archived: true, status: "archived" } : cliSessionSummary(found.data),
      messages: (found.data.messages || []).slice(-maxLimit),
      artifacts: [],
      canReply: !archived,
      activeTurnId: null
    };
  };

  function watchSession(id, notify) {
    if (appServer) return appServer.watchSession(id, notify);
    const cleanId = safeSessionId(id);
    let active = true;
    let entry = rolloutWatches.get(cleanId);
    if (!entry && rolloutWatches.size >= 16) return () => {};
    if (!entry) {
      entry = { listeners: new Set(), filePath: "", directRollout: false };
      rolloutWatches.set(cleanId, entry);
      void (async () => {
        const { map, aliasToCanonical } = await scanLocalRollouts(cleanId);
        if (rolloutWatches.get(cleanId) !== entry) return;
        const found = map.get(cleanId) || map.get(aliasToCanonical.get(cleanId));
        if (found?.kind === "hub" && findActiveCliSession(cleanId)) return;
        const candidate = found?.kind === "rollout" ? found.filePath : found?.rolloutPath || found?.sqliteRolloutPath;
        if (!candidate) return;
        const file = assertPathUnderRoots(candidate, allowedRoots);
        entry.watcher = watch(file, { persistent: false }, () => {
          if (entry.timer) return;
          entry.timer = setTimeout(() => {
            entry.timer = null;
            for (const listener of entry.listeners) {
              try { listener(); } catch { /* The focused SSE stream may have closed. */ }
            }
          }, 1200);
          entry.timer.unref?.();
        });
        entry.watcher.on("error", () => entry.watcher.close());
        entry.filePath = file;
        entry.directRollout = found.kind !== "hub";
        entry.sqliteSession = found.data.session;
      })().catch(() => {});
    }
    const listener = () => notify();
    entry.listeners.add(listener);
    return () => {
      if (!active) return;
      active = false;
      entry.listeners.delete(listener);
      if (entry.listeners.size) return;
      clearTimeout(entry.timer);
      entry.watcher?.close();
      rolloutWatches.delete(cleanId);
    };
  }

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages = [], model, mode, sandbox, reasoningEffort, collaborationMode, networkAccess, relayDepth, relayChain, onEvent } = {}) => {
    const safeMode = resolveSafeMode(sandbox || mode);
    const requestedModel = String(model || "").trim();
    const rawEffort = String(reasoningEffort || "").trim().toLowerCase();
    const requestedEffort = ["auto", "default"].includes(rawEffort) ? "" : rawEffort;
    if (requestedEffort && !/^[a-z][a-z0-9_-]{0,31}$/.test(requestedEffort)) {
      throw makeHttpError("Invalid Codex reasoning effort", 400);
    }
    if (appServer) {
      return appServer.startTurn({
        runId, sessionId, cwd, prompt, inputImages, model, mode: safeMode,
        reasoningEffort: requestedEffort, collaborationMode, networkAccess, onEvent,
        validateReasoningEffort: validateEffortForModel,
      });
    }
    if (normalizeCodexCollaborationMode(collaborationMode) === "plan") {
      throw makeHttpError("Codex plan mode requires the Codex App Server; the CLI cannot enforce it.", 415);
    }
    if (networkAccess === false && safeMode === FULL_ACCESS_MODE) {
      throw makeHttpError("Codex full access cannot disable tool networking. Choose a restricted sandbox.", 415);
    }
    if (networkAccess === true && safeMode === "read-only") {
      throw makeHttpError("Network-enabled read-only execution requires the Codex App Server. Configure it and retry.", 415);
    }
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) {
      throw makeHttpError("Prompt is required", 400);
    }
    const binPath = await findBinaryOnPath(
      config.codexBin || process.env.HARNESS_HUB_CODEX_BIN || "codex",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      throw makeHttpError("Codex CLI is not installed on PATH", 503);
    }

    let sid = sessionId ? safeSessionId(sessionId) : `codex_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    if (sessionId) {
      if (findActiveCliSession(sid)) throw makeHttpError("Codex session already has an active Hub turn", 409);
      const assertNotArchived = async (nativeId) => {
        if ((await readArchivedThreadIds([nativeId])).has(nativeId)) {
          throw archivedSessionError(nativeId);
        }
      };
      await assertNotArchived(sid);
      const { map, aliasToCanonical } = await scanLocalRollouts(sid);
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      const found = canonicalId ? map.get(canonicalId) : null;
      if (found) {
        await hydrateEntryIfNeeded(found);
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
      if (record?.cliSessionId && record.cliSessionId !== sessionId) {
        await assertNotArchived(record.cliSessionId);
      }
      if (!record?.cliSessionId) throw makeHttpError(`Codex session not found or cannot be resumed: ${sid}`, 404);
    }
    let resolvedCwd = stripWinVerbatimPrefix(
      cwd ? String(cwd) : record?.session.cwd || config.workspaces?.[0] || process.cwd()
    );
    if (config.allowedRoots?.length) resolvedCwd = assertPathUnderRoots(resolvedCwd, config.allowedRoots);
    if (!sessionId && resolvedCwd) {
      const cwdStat = await fs.stat(resolvedCwd).catch(() => null);
      if (!cwdStat || !cwdStat.isDirectory()) {
        throw makeHttpError("Codex working directory does not exist or is not a directory", 400);
      }
    }
    const modelCatalog = await listModels();
    const resolvedModel = requestedModel || record?.session.model || modelCatalog[0].id;
    await validateEffortForModel(resolvedModel, requestedEffort);
    const previousEffort = record?.session.reasoningEffort;
    const supported = modelCatalog.find((entry) => entry.id === resolvedModel)?.efforts;
    const previousSupported = /^[a-z][a-z0-9_-]{0,31}$/.test(previousEffort || "") &&
      (!supported || supported.includes(previousEffort));
    const effort = requestedEffort || (record?.session.model === resolvedModel &&
      previousSupported ? previousEffort : "");
    if (!record) {
      record = {
        session: {
          id: sid,
          harness: "codex",
          title: cleanPrompt.slice(0, 64),
          preview: cleanPrompt.slice(0, 120),
          cwd: resolvedCwd,
          model: resolvedModel,
          status: "running",
          createdAtMs: now,
          updatedAtMs: now
        },
        messages: []
      };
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
    if (effort) record.session.reasoningEffort = effort;
    else delete record.session.reasoningEffort;
    record.session.updatedAtMs = turnStartMs;

    let announcedStart = false;
    const announceStart = () => {
      if (announcedStart) return;
      announcedStart = true;
      emit({ type: "turn.started", runId: activeKey, harness: "codex", sessionId: sid, turnId,
        model: resolvedModel, reasoningEffort: effort, mode: safeMode, timestampMs: now });
      emit({ type: "message.created", runId: activeKey, harness: "codex", sessionId: sid, message: { ...userMsg } });
      emit({ type: "message.created", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
    };

    let args;
    if (record.cliSessionId) {
      args = ["exec", "resume", "--json", "-c", `sandbox_mode="${safeMode}"`];
    } else {
      args = ["exec", "--json", "-s", safeMode];
      if (resolvedCwd) args.push("--cd", resolvedCwd);
    }
    const effectiveCliModel = requestedModel || (record.cliSessionId ? record.session.model : "");
    if (effectiveCliModel) args.push("-m", effectiveCliModel);
    if (typeof networkAccess === "boolean" && safeMode === "workspace-write") {
      args.push("-c", `sandbox_workspace_write.network_access=${networkAccess}`);
    }
    if (effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
    for (const { filePath } of inputImages) args.push("--image", filePath);
    const cliPrompt = cleanPrompt || COPILOT_IMAGE_ONLY_PROMPT;
    args.push("--", ...(record.cliSessionId ? [record.cliSessionId] : []), cliPrompt);

    let pendingSave = Promise.resolve();
    const persistRecord = () => {
      const snapshot = structuredClone(record);
      pendingSave = pendingSave
        .catch(() => {})
        .then(() => saveHubSession(snapshot));
      return pendingSave;
    };

    return new Promise((resolve, reject) => {
      if (findActiveCliSession(sid) || (record.cliSessionId && findActiveCliSession(record.cliSessionId))) {
        reject(makeHttpError("Codex session already has an active Hub turn", 409));
        return;
      }

      let stdoutBuf = "";
      let stderrBuf = "";
      let turnFailure = "";
      let spawnFailed = false;

      const handleSpawnError = async (err) => {
        if (spawnFailed) return;
        spawnFailed = true;
        activeProcs.delete(activeKey);
        const safeErr = scrubSecrets(err?.message || "Failed to spawn codex CLI");
        if (!announcedStart) {
          reject(new Error(safeErr));
          return;
        }
        assistantMsg.status = "error";
        record.session.status = "error";
        await persistRecord().catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "codex", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      };

      let child;
      try {
        const codexEnvExtra = { CODEX_HOME: codexHome };
        const openaiKey = config.openaiApiKey || process.env.OPENAI_API_KEY;
        if (openaiKey) codexEnvExtra.OPENAI_API_KEY = String(openaiKey);
        if (relayDepth !== undefined) codexEnvExtra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
        if (relayChain !== undefined) {
          codexEnvExtra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
            ? relayChain.join(",")
            : String(relayChain);
        }
        child = spawnCli(binPath, args, {
          cwd: resolvedCwd,
          env: sanitizeChildEnv(codexEnvExtra),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
      } catch (err) {
        void handleSpawnError(err);
        return;
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      activeProcs.set(activeKey, { child, sessionId: sid, turnId, record, interrupted: false });

      const handleJsonLine = (line) => {
        if (!line.trim()) return;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          assistantMsg.text += (assistantMsg.text ? "\n" : "") + line;
          if (announcedStart) {
            emit({ type: "message.delta", runId: activeKey, harness: "codex", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
          }
          return;
        }
        if (evt?.type === "turn.failed") {
          turnFailure = evt.error?.message || "Codex turn failed";
          return;
        }
        const capturedId =
          (typeof evt?.thread_id === "string" && evt.thread_id.trim()) ||
          (typeof evt?.session_id === "string" && evt.session_id.trim()) ||
          "";
        if (capturedId && !record.cliSessionId) {
          try { record.cliSessionId = safeSessionId(capturedId); } catch { return; }
          persistRecord().then(() => {
            if (activeProcs.has(activeKey)) emit({
              type: "session.updated", harness: "codex", sessionId: sid, session: cliSessionSummary(record),
            });
          }).catch(() => {});
        }
        if (evt?.type === "turn.started" || String(evt?.type || "").startsWith("item.")) announceStart();
        const evtType = String(evt?.type || "");
        let deltaText = "";
        if (evt?.item?.type === "agent_message" && typeof evt?.item?.text === "string") {
          deltaText = evt.item.text;
        } else if (
          typeof evt?.delta === "string" &&
          (!evt?.item?.type || evt.item.type === "agent_message") &&
          (!evtType || /(?:agent_message|agentMessage|assistant|message)\.delta$/i.test(evtType) || evtType === "agent_message_delta")
        ) {
          deltaText = evt.delta;
        } else if (evtType === "agent_message" && typeof evt?.msg?.message === "string") {
          deltaText = evt.msg.message;
        }
        if (deltaText && typeof deltaText === "string") {
          const piece = evtType === "item.completed" && assistantMsg.text.includes(deltaText) ? "" : deltaText;
          if (piece && announcedStart) {
            assistantMsg.text += piece;
            emit({ type: "message.delta", runId: activeKey, harness: "codex", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: piece, text: assistantMsg.text });
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || "";
        for (const line of lines) handleJsonLine(line);
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += String(chunk);
      });

      child.on("error", handleSpawnError);

      child.on("close", async (code) => {
        if (spawnFailed) return;
        if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
        const entry = activeProcs.get(activeKey);

        if (entry?.interrupted) {
          announceStart();
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
          await persistRecord().catch(() => {});
          emit({ type: "message.completed", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "codex", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        if (code !== 0 || turnFailure) {
          if (!announcedStart) {
            const failure = turnFailure || stderrBuf.trim() || assistantMsg.text;
            const archivedIds = record.cliSessionId
              ? await readArchivedThreadIds([record.cliSessionId]).catch(() => new Set()) : new Set();
            if (archivedIds.size || isArchivedCliError(failure)) {
              reject(archivedSessionError(record.cliSessionId));
            } else {
              reject(new Error(scrubSecrets(failure || `codex exited with code ${code}`)));
            }
            return;
          }
          const safeErr = scrubSecrets(turnFailure || stderrBuf.trim() || `codex exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await persistRecord().catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "codex", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        announceStart();
        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
        record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await persistRecord().catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "codex", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "codex", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
        resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
      });
    }).finally(() => {
      if (activeProcs.get(activeKey)?.record === record) activeProcs.delete(activeKey);
    });
  };

  const interruptTurn = async ({ runId, sessionId, reason } = {}) => {
    if (appServer) return appServer.interruptTurn({ runId, sessionId, reason });
    for (const [key, entry] of activeProcs.entries()) {
      if ((runId && key === runId) || (sessionId && entry.sessionId === sessionId)) {
        entry.interrupted = true;
        terminateChildProcessTree(entry.child);
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    let removedLocal = false;
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), [hubStoreDir]);
      await fs.unlink(filePath);
      removedLocal = true;
    } catch {
      // Hub shadow file may not exist for App Server / native sessions
    }
    if (appServer?.archiveThread) {
      try {
        await appServer.archiveThread(cleanId);
        return { ok: true };
      } catch {
        return { ok: removedLocal };
      }
    }
    return { ok: removedLocal };
  };

  return {
    id: "codex",
    supportsImageInput: true,
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    watchSession,
    ...(appServer ? { steerTurn: appServer.steerTurn, renameSession: appServer.renameSession } : {}),
    startTurn,
    interruptTurn,
    deleteSession
  };
}

