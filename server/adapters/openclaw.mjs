import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  execCliFile,
  expandUserPath,
  spawnCli,
  terminateChildProcessTree,
  writeFileAtomic
} from "../lib/platform.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import { assertDispatchModelAllowed } from "../lib/model-scoring.mjs";
import {
  deduplicateDatedModelSnapshots,
  formatHumanModelName,
  isNonChatModelId,
} from "../lib/model-catalog-utils.mjs";
import { openReadOnlyDb } from "../lib/db-utils.mjs";
import { createCliFlagProbe } from "../lib/native-cli-capabilities.mjs";
import {
  assertPathUnderRoots,
  safeSessionFilename,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";
import { mergeHubAndNativeMessages, sliceMessagesPreservingTurns } from "./transcript.mjs";

const SAFE_MODES = Object.freeze(["standard"]);
const MAX_STDOUT_BYTES = 512 * 1024;
const SAFE_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const URL_LIKE_RE = /(?:https?|wss?|socks5?):\/\//i;
const STALE_RUNNING_NODE_MS = 10 * 60_000;

let sqliteModulePromise = null;
let sqliteDatabaseSyncClass = null;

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

async function loadDatabaseSync() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import("node:sqlite")
      .then((mod) => {
        sqliteDatabaseSyncClass = mod?.DatabaseSync || null;
        return sqliteDatabaseSyncClass;
      })
      .catch(() => null);
  }
  return sqliteModulePromise;
}

function isSafeAgentId(agentId) {
  const s = String(agentId || "").trim();
  if (!s || s === "." || s === ".." || s.includes("..") || s.includes("/") || s.includes("\\")) {
    return false;
  }
  return SAFE_AGENT_ID_RE.test(s);
}

function normalizeSafeThinking(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "default" || s === "adaptive") return "";
  if (s === "ultra") return "max";
  return SAFE_THINKING_LEVELS.has(s) ? s : "";
}

function normalizeSafeModelId(rawModel) {
  if (!rawModel) return "";
  let raw = "";
  if (typeof rawModel === "string") {
    raw = rawModel;
  } else if (typeof rawModel === "object" && typeof rawModel.primary === "string") {
    raw = rawModel.primary;
  } else if (typeof rawModel === "object" && typeof rawModel.id === "string") {
    raw = rawModel.id;
  }
  const trimmed = raw.split("@")[0].trim();
  if (!trimmed || URL_LIKE_RE.test(trimmed)) return "";
  const scrubbed = scrubSecrets(trimmed);
  if (!scrubbed || scrubbed.includes("[REDACTED") || !SAFE_MODEL_ID_RE.test(scrubbed)) return "";
  return scrubbed;
}

function normalizeTimestampMs(val, fallbackMs = Date.now()) {
  if (val === null || val === undefined || typeof val === "boolean") return fallbackMs;
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.floor(asNum * 1000) : Math.floor(asNum);
    }
    return fallbackMs;
  }
  const num = typeof val === "bigint" ? Number(val) : Number(val);
  if (!Number.isFinite(num) || num <= 0) return fallbackMs;
  return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
}

function decodeEventRow(row) {
  if (!row) return null;
  let raw = row.event_json;
  if (!raw && row.event_zstd && typeof zlib.zstdDecompressSync === "function") {
    try {
      raw = zlib.zstdDecompressSync(row.event_zstd).toString("utf8");
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractTextFromOpenClawContent(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") {
      parts.push(block);
    } else if (
      (block.type === "text" || block.type === "input_text" || block.type === "output_text") &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function isAutomatedSessionKey(sessionKey, createdVia) {
  if (createdVia === "cron") return true;
  const k = String(sessionKey || "");
  return (
    k.includes(":cron:") ||
    k.includes(":maintenance-") ||
    k.includes(":heartbeat") ||
    k.includes(":explicit:") ||
    k.includes(":subagent:") ||
    k.includes("internal-session-effects")
  );
}

function parseEntryMeta(entryJson) {
  if (!entryJson) return { thinking: "", model: "", modelProvider: "" };
  let obj = null;
  if (typeof entryJson === "object") {
    obj = entryJson;
  } else {
    try {
      obj = JSON.parse(String(entryJson));
    } catch {
      return { thinking: "", model: "", modelProvider: "" };
    }
  }
  if (!obj || typeof obj !== "object") return { thinking: "", model: "", modelProvider: "" };
  return {
    thinking: normalizeSafeThinking(obj.thinkingLevel || obj.thinking || ""),
    model: normalizeSafeModelId(obj.model || ""),
    modelProvider: String(obj.modelProvider || obj.model_provider || "").trim(),
  };
}

function formatCanonicalModel(model, provider = "") {
  const m = normalizeSafeModelId(model);
  if (!m) return "";
  if (m.includes("/")) return m;
  const p = String(provider || "").trim();
  if (p && SAFE_AGENT_ID_RE.test(p)) {
    return normalizeSafeModelId(`${p}/${m}`) || m;
  }
  return m;
}

function parseCompositeSessionId(sessionId) {
  const raw = String(sessionId || "").trim();
  const sepIdx = raw.indexOf("__");
  if (sepIdx > 0 && sepIdx < raw.length - 2) {
    const agentId = raw.slice(0, sepIdx);
    const targetId = raw.slice(sepIdx + 2);
    if (isSafeAgentId(agentId) && targetId) {
      return { agentId, targetId, isComposite: true };
    }
  }
  return { agentId: "", targetId: raw, isComposite: false };
}

function buildCompositeSafeId(agentId, rawSessionId) {
  const raw = `${agentId}__${String(rawSessionId || "").trim()}`;
  const cleaned = raw.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 179);
  if (!cleaned) return "";
  try {
    return safeSessionId(cleaned);
  } catch {
    return "";
  }
}

function canonicalSessionId(agentId, rawSessionId, sessionKey) {
  const prefix = `agent:${agentId}:dashboard:`;
  const dashboardId = typeof sessionKey === "string" && sessionKey.startsWith(prefix)
    ? sessionKey.slice(prefix.length)
    : "";
  return buildCompositeSafeId(agentId, dashboardId || rawSessionId);
}

function parseOpenClawAgentJsonOutput(stdoutText) {
  const trimmed = String(stdoutText || "").trim();
  if (!trimmed) {
    return { replyText: "", errorText: "", failed: false };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        // Treat stdout as plain text
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return { replyText: trimmed, errorText: "", failed: false };
  }

  let replyText = "";
  const payloads = Array.isArray(parsed?.result?.payloads) ? parsed.result.payloads : [];
  if (payloads.length > 0) {
    const parts = payloads
      .map((p) => (p && typeof p.text === "string" ? p.text.trim() : ""))
      .filter(Boolean);
    replyText = parts.join("\n\n");
  }
  if (!replyText) {
    replyText =
      parsed?.result?.meta?.finalAssistantVisibleText ||
      parsed?.result?.meta?.terminalReply?.text ||
      parsed?.reply ||
      parsed?.message ||
      parsed?.result?.text ||
      parsed?.output ||
      parsed?.text ||
      extractTextFromOpenClawContent(parsed?.content) ||
      "";
  }

  const status = String(parsed?.status || "").toLowerCase();
  const failed = status === "error" || status === "timeout" || status === "failed" || Boolean(parsed?.error);
  const errorText = failed
    ? String(parsed?.error?.message || parsed?.error || parsed?.summary || `OpenClaw status: ${status}`)
    : "";

  return {
    replyText: String(replyText || ""),
    errorText,
    failed,
  };
}

function sanitizeStoredMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    const role = m?.role || "assistant";
    const rawText = scrubSecrets(String(m?.text || ""));
    const cleanText =
      m?.status === "error"
        ? rawText
        : sanitizeMessageText(rawText, { role });
    return {
      ...m,
      text: cleanText,
    };
  });
}

function sanitizeSessionSummary(session) {
  if (!session || typeof session !== "object") return session;
  const cleanTitle = toPlainPreview(scrubSecrets(String(session.title || "")), 80) || String(session.id || "OpenClaw");
  const cleanPreview = toPlainPreview(scrubSecrets(String(session.preview || "")), 140);
  return {
    ...session,
    title: cleanTitle,
    preview: cleanPreview,
  };
}

function safeOpenClawIdSegment(val) {
  return String(val ?? "").replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 120);
}

function resolveStandaloneOpenClawSessionId(agentId, sessionKey, rec, openclawHome = "") {
  const aid = isSafeAgentId(agentId) ? String(agentId).trim() : "main";
  const sk = String(sessionKey || "").trim();
  if (sk) {
    const dashPrefix = `agent:${aid}:dashboard:`;
    if (sk.startsWith(dashPrefix) && sk.slice(dashPrefix.length)) {
      return buildCompositeSafeId(aid, sk.slice(dashPrefix.length));
    }
    if (openclawHome) {
      try {
        const dbPath = path.join(openclawHome, "agents", aid, "state.db");
        const db = openReadOnlyDb(dbPath, { timeout: 400 });
        if (db) {
          try {
            const row = db
              .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ? LIMIT 1")
              .get(sk);
            if (row?.current_session_id) {
              return buildCompositeSafeId(aid, String(row.current_session_id));
            }
          } finally {
            db.close();
          }
        }
      } catch {}
    }
  }
  const rawSid = String(rec?.sessionId || "").trim();
  if (rawSid) {
    const parsed = parseCompositeSessionId(rawSid);
    if (parsed.isComposite) return buildCompositeSafeId(parsed.agentId, parsed.targetId);
    return buildCompositeSafeId(aid, rawSid);
  }
  return sk ? buildCompositeSafeId(aid, sk) : buildCompositeSafeId(aid, "main");
}

function normalizeOpenClawApprovalInteraction(app, { resolveSession = null, openclawHome = "" } = {}) {
  if (!app || typeof app !== "object" || !app.id) return null;
  if (app.status && app.status !== "pending" && app.status !== "open") return null;
  const expiresAtMs = Number(app.expiresAtMs || app.expiresAt || 0);
  if (expiresAtMs > 0 && expiresAtMs < Date.now()) return null;
  const sessionKey = String(app.sessionKey || app.request?.sessionKey || "");
  const rawAgent = String(app.agentId || /^agent:([^:]+):/.exec(sessionKey)?.[1] || "main");
  const agentId = isSafeAgentId(rawAgent) ? rawAgent : "main";
  const resolved = typeof resolveSession === "function" ? resolveSession(agentId, sessionKey, app) : null;
  const sessionId =
    resolved?.sessionId || resolveStandaloneOpenClawSessionId(agentId, sessionKey, app, openclawHome);
  const matchedRunId = resolved?.runId || "";
  const kindLabel =
    app.kind === "plugin" ? "Plugin" : app.kind === "system-agent" ? "System Agent" : "Command Execution";
  const summary = String(
    app.summary ||
      (Array.isArray(app.request?.command) ? app.request.command.join(" ") : app.request?.command) ||
      app.command ||
      ""
  );
  const rawId = String(app.id);

  return {
    interaction: {
      requestId: `openclaw:a:${safeOpenClawIdSegment(rawId)}`,
      rawRequestId: rawId,
      harness: "openclaw",
      sessionId,
      runId: matchedRunId,
      turnId: matchedRunId,
      method: "approval.requested",
      kind: "approval",
      title: `OpenClaw Approval · ${kindLabel}`,
      message: summary || "Awaiting approval confirmation",
      ...(summary ? { command: summary } : {}),
      questions: [],
      schema: null,
      actions: [
        { id: "allow-once", label: "Allow Once", style: "primary" },
        { id: "allow-always", label: "Allow Always", style: "secondary" },
        { id: "deny", label: "Deny", style: "danger" },
      ],
      details: {
        approvalKind: String(app.kind || "exec"),
        agentId,
        sessionKey,
        command: summary,
        expiresAtMs,
      },
      isBlocking: true,
      source: matchedRunId ? "hub" : "observer",
      createdAtMs: Number(app.createdAtMs || app.createdAt || Date.now()),
    },
    meta: {
      entryType: "approval",
      rawId,
      agentId,
      sessionKey,
    },
  };
}

export function normalizeOpenClawQuestionInteraction(rec, { resolveSession = null, openclawHome = "" } = {}) {
  if (!rec || typeof rec !== "object" || !rec.id) return null;
  if (rec.status !== undefined && rec.status !== "pending") return null;
  const expiresAtMs = Number(rec.expiresAtMs || rec.expiresAt || 0);
  if (expiresAtMs > 0 && expiresAtMs < Date.now()) return null;
  const sessionKey = String(rec.sessionKey || rec.request?.sessionKey || "");
  const rawAgent = String(rec.agentId || /^agent:([^:]+):/.exec(sessionKey)?.[1] || "main");
  const agentId = isSafeAgentId(rawAgent) ? rawAgent : "main";
  const resolved = typeof resolveSession === "function" ? resolveSession(agentId, sessionKey, rec) : null;
  const sessionId =
    resolved?.sessionId || resolveStandaloneOpenClawSessionId(agentId, sessionKey, rec, openclawHome);
  const matchedRunId = resolved?.runId || "";

  const rawQs = Array.isArray(rec.questions) ? rec.questions : [];
  const questions = rawQs
    .map((q, idx) => {
      const options = Array.isArray(q?.options)
        ? q.options
            .map((o) => ({
              label: String(typeof o === "string" ? o : o?.label ?? o?.title ?? o?.text ?? o?.value ?? "").trim(),
              value: String(typeof o === "string" ? o : (typeof o?.value === "string" && o.value ? o.value : o?.label ?? o?.title ?? o?.text ?? "")).trim(),
              description: String(o?.description || ""),
            }))
            .filter((o) => o.label)
        : [];
      const allowFreeform =
        q?.allowFreeform !== undefined ? Boolean(q.allowFreeform) : q?.isOther !== false;
      return {
        id: String(q?.questionId || q?.id || `q${idx + 1}`),
        header: String(q?.header || ""),
        question: String(q?.question || q?.title || "").trim(),
        options,
        allowFreeform,
        isOther: allowFreeform,
        isSecret: Boolean(q?.isSecret),
        multiSelect: q?.multiSelect === true || q?.isMultiSelect === true,
        allowEmpty: q?.allowEmpty === true,
      };
    })
    .filter((q) => q.question);
  if (!questions.length) return null;

  const rawId = String(rec.id);
  const message = String(rec.message || rec.prompt || questions[0]?.question || "");
  const canCancel = rec.canCancel !== false && rec.canDismiss !== false;

  return {
    interaction: {
      requestId: `openclaw:q:${safeOpenClawIdSegment(rawId)}`,
      rawRequestId: rawId,
      harness: "openclaw",
      sessionId,
      runId: matchedRunId,
      turnId: matchedRunId,
      method: "question.requested",
      kind: "user_input",
      title: String(rec.title || "OpenClaw awaits your answer"),
      message,
      prompt: message,
      questions,
      schema: null,
      actions: canCancel ? [{ id: "cancel", label: "Cancel", style: "secondary" }] : [],
      details: {
        agentId,
        sessionKey,
        expiresAtMs,
      },
      isBlocking: true,
      source: matchedRunId ? "hub" : "observer",
      createdAtMs: Number(rec.createdAtMs || rec.createdAt || Date.now()),
    },
    meta: {
      entryType: "question",
      rawId,
      agentId,
      sessionKey,
    },
  };
}

export function normalizeOpenClawAnswersPayload(rawAnswers, questions = []) {
  const toList = (val) => {
    if (val == null) return [];
    if (Array.isArray(val)) return val.map((x) => String(x ?? "").trim()).filter(Boolean);
    if (typeof val === "object" && Array.isArray(val.answers)) {
      return val.answers.map((x) => String(x ?? "").trim()).filter(Boolean);
    }
    if (typeof val === "object" && typeof val.value === "string") {
      const s = val.value.trim();
      return s ? [s] : [];
    }
    const s = typeof val === "string" ? val.trim() : "";
    return s ? [s] : [];
  };
  const source =
    typeof rawAnswers === "string" || Array.isArray(rawAnswers)
      ? { [questions[0]?.id]: rawAnswers }
      : rawAnswers;
  return Object.fromEntries(
    (Array.isArray(questions) ? questions : []).map((question) => {
      const hasExplicit = Boolean(source && typeof source === "object" && Object.hasOwn(source, question.id));
      const rawVal = hasExplicit ? source[question.id] : undefined;
      const answers = toList(rawVal).map(
        (answer) =>
          question.options?.find((option) => option.value === answer)?.value ||
          question.options?.find((option) => option.label === answer)?.value ||
          answer
      );
      if (
        (!question.allowEmpty && !answers.length) ||
        (!question.multiSelect && answers.length > 1) ||
        (!question.allowFreeform &&
          Array.isArray(question.options) &&
          question.options.length > 0 &&
          answers.some((answer) => !question.options.some((option) => (option.value ?? option.label) === answer)))
      ) {
        throw Object.assign(
          new Error(`Invalid option value or missing answer for OpenClaw question "${question.id}"`),
          { statusCode: 400 }
        );
      }
      return [question.id, answers];
    })
  );
}

export function createOpenClawAdapter({ config = {}, discovery, interactions } = {}) {
  const home = os.homedir();
  const explicitHome = config.openclawHome || process.env.OPENCLAW_STATE_DIR || process.env.OPENCLAW_HOME;
  const openclawHome = explicitHome || path.join(home, ".openclaw");
  const openclawConfigPath = path.join(openclawHome, "openclaw.json");
  const openclawAgentsDir = path.join(openclawHome, "agents");
  const openclawStateDbPath = path.join(openclawHome, "state", "openclaw.sqlite");

  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "openclaw");
  const allowedRoots = [hubStoreDir];
  const openclawAllowedRoots = [openclawHome];
  const activeProcs = new Map();
  const pendingInteractions = new Map();
  const respondingIds = new Set();
  let interactionRevision = 0;
  let observerTimer = null;
  let pollInFlight = null;
  const probeSessionKeyFlag = createCliFlagProbe(["agent"], "--session-key");
  const supportsSessionKey = async (binary) => {
    if (/\.(?:mjs|cjs|js)$/i.test(binary) && !(await hasShebang(binary))) return false;
    return probeSessionKeyFlag(binary);
  };
  const findActive = (ids, key) => [...activeProcs.values()].find((run) =>
    ids.includes(run.sessionId) || (key && key === run.sessionKey)
  );

  let configCache = { sig: "", data: null };

  const resolveSafeMode = (mode) => {
    if (mode == null || mode === "" || mode === "default") return "standard";
    if (!SAFE_MODES.includes(mode)) {
      throw Object.assign(new Error("OpenClaw does not support the requested permission mode; only standard execution is available."), { statusCode: 415 });
    }
    return mode;
  };

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "openclaw") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "openclaw",
      name: "OpenClaw",
      category: info?.category || "cli",
      available: Boolean(info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: [...SAFE_MODES],
      defaultMode: "standard",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "bot"
    };
  };

  // Strictly READ-ONLY config loader; never reads or exports tokens/keys/proxy URLs.
  const readNativeConfig = async () => {
    try {
      const confined = assertPathUnderRoots(openclawConfigPath, openclawAllowedRoots);
      const stat = await fs.stat(confined);
      const sig = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
      if (configCache.sig === sig && configCache.data) {
        return configCache.data;
      }
      const parsed = JSON.parse(await fs.readFile(confined, "utf8"));
      configCache = { sig, data: parsed && typeof parsed === "object" ? parsed : null };
      return configCache.data;
    } catch {
      return null;
    }
  };

  const listModels = async () => {
    const cfg = await readNativeConfig();
    if (!cfg) {
      return [{ id: "default", label: "OpenClaw Default Agent", provider: "openclaw", default: true }];
    }

    const defaultModel = normalizeSafeModelId(cfg?.agents?.defaults?.model);
    const allowList = Array.isArray(cfg?.agents?.defaults?.modelPolicy?.allow)
      ? cfg.agents.defaults.modelPolicy.allow.map((m) => normalizeSafeModelId(m)).filter(Boolean)
      : [];
    const allowSet = new Set(allowList);

    const models = [];
    const seen = new Set();

    const addModel = (entry) => {
      if (!entry?.id || seen.has(entry.id)) return;
      const leafId = entry.id.includes("/") ? entry.id.split("/").slice(1).join("/") : entry.id;
      if (isNonChatModelId(leafId) || /^mai[-_/]/i.test(leafId)) return;
      if (allowSet.size > 0 && !allowSet.has(entry.id)) return;
      seen.add(entry.id);
      models.push(entry);
    };

    const providers = cfg?.models?.providers && typeof cfg.models.providers === "object"
      ? cfg.models.providers
      : {};
    for (const [providerId, pv] of Object.entries(providers)) {
      if (!isSafeAgentId(providerId)) continue;
      const list = Array.isArray(pv?.models) ? pv.models : [];
      for (const m of list) {
        const rawId = typeof m === "string" ? m : m?.id;
        const fullId = formatCanonicalModel(rawId, providerId);
        if (!fullId) continue;
        const leafId = fullId.split("/").slice(1).join("/") || fullId;
        const explicitName =
          typeof m === "object" && typeof m?.name === "string" && m.name.trim()
            ? scrubSecrets(m.name.trim()).slice(0, 120)
            : "";
        const friendly = formatHumanModelName(leafId, explicitName);
        const reasoning = typeof m === "object" ? m?.reasoning !== false : true;
        let efforts;
        if (!reasoning) {
          efforts = ["off"];
        } else if (Array.isArray(m?.compat?.supportedReasoningEfforts)) {
          const mapped = m.compat.supportedReasoningEfforts
            .map((lvl) => normalizeSafeThinking(lvl))
            .filter(Boolean);
          efforts = [...new Set(["off", ...mapped])];
        }
        const ctxWin = typeof m === "object" ? Number(m?.contextWindow || 0) : 0;
        addModel({
          id: fullId,
          displayName: friendly,
          name: friendly,
          label: `${friendly} (${providerId})`,
          provider: providerId,
          default: Boolean(defaultModel && fullId === defaultModel),
          reasoning,
          ...(Number.isFinite(ctxWin) && ctxWin > 0 ? { contextWindow: Math.floor(ctxWin) } : {}),
          ...(efforts ? { efforts } : {}),
        });
      }
    }

    // Also include primary + fallback + configured agents.defaults.models / allowList IDs if not already in providers
    const fallbacks = Array.isArray(cfg?.agents?.defaults?.model?.fallbacks)
      ? cfg.agents.defaults.model.fallbacks
      : [];
    const defaultsModels = cfg?.agents?.defaults?.models && typeof cfg.agents.defaults.models === "object"
      ? cfg.agents.defaults.models
      : {};
    for (const rawId of [defaultModel, ...fallbacks, ...Object.keys(defaultsModels), ...allowList]) {
      const fullId = normalizeSafeModelId(rawId);
      if (!fullId) continue;
      const provider = fullId.includes("/") ? fullId.split("/")[0] : "openclaw";
      const leafId = fullId.includes("/") ? fullId.split("/").slice(1).join("/") : fullId;
      const meta = defaultsModels[fullId] || {};
      const explicitName = meta.name || meta.alias || "";
      const friendly = formatHumanModelName(leafId, explicitName);
      addModel({
        id: fullId,
        displayName: friendly,
        name: friendly,
        label: provider !== "openclaw" ? `${friendly} (${provider})` : friendly,
        provider,
        default: Boolean(defaultModel && fullId === defaultModel),
        ...(meta.reasoning === false ? { reasoning: false, efforts: ["off"] } : {}),
      });
    }

    const deduped = deduplicateDatedModelSnapshots(models, {
      preserveIds: defaultModel ? [defaultModel] : [],
    });

    if (deduped.length === 0) {
      return [{ id: "default", displayName: "OpenClaw Default Agent", name: "OpenClaw Default Agent", label: "OpenClaw Default Agent", provider: "openclaw", default: true }];
    }

    if (!deduped.some((m) => m.default)) {
      deduped[0].default = true;
    }
    return deduped;
  };

  const listAgents = async () => {
    const cfg = await readNativeConfig();
    const defaultModel = normalizeSafeModelId(cfg?.agents?.defaults?.model) || "default";
    const defaultThinking = normalizeSafeThinking(cfg?.agents?.defaults?.thinkingDefault || "");
    const defaultWorkspace = typeof cfg?.agents?.defaults?.workspace === "string" ? cfg.agents.defaults.workspace : "";
    const agentWorkspace = (entry) => {
      const configured = (typeof entry?.workspace === "string" ? entry.workspace.trim() : "") || defaultWorkspace.trim();
      return configured ? expandUserPath(configured, { homeDir: home }) : "";
    };

    const agentDirIds = new Set();
    const dbExistsMap = new Map();
    try {
      const confinedAgentsDir = assertPathUnderRoots(openclawAgentsDir, openclawAllowedRoots);
      const ents = await fs.readdir(confinedAgentsDir, { withFileTypes: true });
      for (const ent of ents) {
        if (!ent.isDirectory() || !isSafeAgentId(ent.name)) continue;
        agentDirIds.add(ent.name);
        const dbPath = path.join(confinedAgentsDir, ent.name, "agent", "openclaw-agent.sqlite");
        try {
          await fs.access(dbPath);
          dbExistsMap.set(ent.name, true);
        } catch {
          dbExistsMap.set(ent.name, false);
        }
      }
    } catch {
      // No native agents directory
    }

    // Optional read-only lastSeenAt metadata from state/openclaw.sqlite
    const dbMetaMap = new Map();
    try {
      const confinedStateDb = assertPathUnderRoots(openclawStateDbPath, openclawAllowedRoots);
      await fs.access(confinedStateDb);
      const db = openReadOnlyDb(confinedStateDb, { timeout: 400 });
      if (db) {
        try {
          const colsRaw = db.prepare("PRAGMA table_info(agent_databases)").all();
          if (Array.isArray(colsRaw) && colsRaw.length > 0) {
            const rows = db.prepare("SELECT agent_id, last_seen_at, size_bytes FROM agent_databases").all();
            for (const r of rows) {
              const aid = String(r?.agent_id || "").trim();
              if (isSafeAgentId(aid)) {
                dbMetaMap.set(aid, {
                  lastSeenAtMs: Number(r.last_seen_at || 0),
                  dbSizeBytes: Number(r.size_bytes || 0),
                });
              }
            }
          }
        } catch {
          // Ignore schema differences
        } finally {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // Optional state db absent
    }

    const entriesObj =
      cfg?.agents?.entries && typeof cfg.agents.entries === "object" ? cfg.agents.entries : null;
    const entriesList = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : null;

    const agents = [];
    const seen = new Set();

    if (entriesObj && Object.keys(entriesObj).length > 0) {
      for (const [id, entry] of Object.entries(entriesObj)) {
        if (!isSafeAgentId(id) || seen.has(id)) continue;
        seen.add(id);
        const e = entry && typeof entry === "object" ? entry : {};
        const emoji = typeof e?.identity?.emoji === "string"
          ? e.identity.emoji.slice(0, 8)
          : typeof e?.emoji === "string"
            ? e.emoji.slice(0, 8)
            : "";
        const rawName = String(e?.identity?.name || e?.name || id).trim();
        const name = scrubSecrets(rawName).slice(0, 100) || id;
        const denyList = Array.isArray(e?.tools?.deny) ? e.tools.deny : [];
        const interactive = !denyList.includes("*");
        const meta = dbMetaMap.get(id);
        agents.push({
          id,
          name,
          ...(emoji ? { emoji } : {}),
          model: normalizeSafeModelId(e?.model) || defaultModel,
          thinkingDefault: normalizeSafeThinking(e?.thinkingDefault) || defaultThinking,
          workspace: agentWorkspace(e),
          interactive,
          hasDatabase: Boolean(dbExistsMap.get(id) || (meta && meta.dbSizeBytes > 0)),
          ...(meta?.lastSeenAtMs ? { lastSeenAtMs: meta.lastSeenAtMs } : {}),
        });
      }
    } else if (entriesList && entriesList.length > 0) {
      for (const e of entriesList) {
        const id = String(e?.id || "").trim();
        if (!isSafeAgentId(id) || seen.has(id)) continue;
        seen.add(id);
        const rawName = String(e?.identity?.name || e?.name || id).trim();
        const name = scrubSecrets(rawName).slice(0, 100) || id;
        const denyList = Array.isArray(e?.tools?.deny) ? e.tools.deny : [];
        const meta = dbMetaMap.get(id);
        agents.push({
          id,
          name,
          model: normalizeSafeModelId(e?.model) || defaultModel,
          thinkingDefault: normalizeSafeThinking(e?.thinkingDefault) || defaultThinking,
          workspace: agentWorkspace(e),
          interactive: !denyList.includes("*"),
          hasDatabase: Boolean(dbExistsMap.get(id) || (meta && meta.dbSizeBytes > 0)),
          ...(meta?.lastSeenAtMs ? { lastSeenAtMs: meta.lastSeenAtMs } : {}),
        });
      }
    } else if (agentDirIds.size > 0) {
      for (const id of agentDirIds) {
        seen.add(id);
        const meta = dbMetaMap.get(id);
        agents.push({
          id,
          name: id,
          model: defaultModel,
          thinkingDefault: defaultThinking,
          workspace: agentWorkspace(),
          interactive: true,
          hasDatabase: Boolean(dbExistsMap.get(id)),
          ...(meta?.lastSeenAtMs ? { lastSeenAtMs: meta.lastSeenAtMs } : {}),
        });
      }
    }

    if (agents.length === 0) {
      return [
        {
          id: "main",
          name: "main",
          model: defaultModel,
          thinkingDefault: defaultThinking,
          workspace: agentWorkspace(),
          interactive: true,
          hasDatabase: false,
        },
      ];
    }

    agents.sort((a, b) => {
      if (a.id === "main") return -1;
      if (b.id === "main") return 1;
      if (a.interactive !== b.interactive) return a.interactive ? -1 : 1;
      return (b.lastSeenAtMs || 0) - (a.lastSeenAtMs || 0);
    });
    return agents;
  };

  const getAgentDbPath = (agentId) => {
    if (!isSafeAgentId(agentId)) return null;
    const candidate = path.join(openclawAgentsDir, agentId, "agent", "openclaw-agent.sqlite");
    try {
      return assertPathUnderRoots(candidate, openclawAllowedRoots);
    } catch {
      return null;
    }
  };

  const loadSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    try {
      return JSON.parse(await fs.readFile(filePath, "utf8"));
    } catch (err) {
      if (err?.code === "ENOENT" && cleanFile !== cleanId && process.platform !== "win32") {
        const legacyPath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
        return JSON.parse(await fs.readFile(legacyPath, "utf8"));
      }
      throw err;
    }
  };

  const saveSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  const scanNativeSqliteSessions = async ({ limit = 80, agentId = "", includeAutomated = false } = {}) => {
    const DatabaseSync = await loadDatabaseSync();
    if (!DatabaseSync) return [];

    const agents = await listAgents();
    const agentMeta = new Map(agents.map((a) => [a.id, a]));
    const targetAgentIds = agentId && isSafeAgentId(agentId)
      ? [agentId]
      : agents
          .filter((a) => a.hasDatabase && (includeAutomated || a.interactive !== false))
          .map((a) => a.id);

    const collected = [];
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 80));

    for (const aid of targetAgentIds) {
      const dbPath = getAgentDbPath(aid);
      if (!dbPath) continue;
      try {
        await fs.access(dbPath);
      } catch {
        continue;
      }

      const meta = agentMeta.get(aid) || { id: aid, name: aid, model: "default" };
      let db = null;
      try {
        db = openReadOnlyDb(dbPath, { timeout: 400 });
        if (!db) continue;
        const nodeColsRaw = db.prepare("PRAGMA table_info(session_nodes)").all();
        if (!Array.isArray(nodeColsRaw) || nodeColsRaw.length === 0) continue;
        const nodeCols = new Set(nodeColsRaw.map((c) => String(c?.name || "").toLowerCase()));
        if (!nodeCols.has("session_key") || !nodeCols.has("current_session_id")) continue;

        const winColsRaw = db.prepare("PRAGMA table_info(session_windows)").all();
        const winCols = new Set(
          Array.isArray(winColsRaw)
            ? winColsRaw.map((c) => String(c?.name || "").toLowerCase())
            : []
        );
        const hasWinJoin = winCols.has("session_id");

        const selectCols = ["n.session_key", "n.current_session_id"];
        for (const col of [
          "display_name",
          "label",
          "created_via",
          "status",
          "updated_at",
          "created_at",
          "last_activity_at",
          "pinned_at",
          "archived_at",
          "entry_json",
        ]) {
          if (nodeCols.has(col)) selectCols.push(`n.${col}`);
        }
        if (hasWinJoin) {
          for (const col of ["model", "model_provider", "row_transcript_json"]) {
            if (winCols.has(col)) selectCols.push(`w.${col}`);
          }
        }

        const joinClause = hasWinJoin
          ? " LEFT JOIN session_windows w ON w.session_id = n.current_session_id"
          : "";
        const orderExpr = nodeCols.has("last_activity_at") && nodeCols.has("updated_at")
          ? "COALESCE(n.last_activity_at, n.updated_at, 0) DESC"
          : nodeCols.has("updated_at")
            ? "COALESCE(n.updated_at, 0) DESC"
            : "n.rowid DESC";

        const perAgentCap = agentId ? safeLimit : Math.min(25, safeLimit);
        const nodes = db
          .prepare(`SELECT ${selectCols.join(", ")} FROM session_nodes n${joinClause} ORDER BY ${orderExpr} LIMIT ?`)
          .all(perAgentCap * 2);

        const hasTranscript = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_events'")
          .get();
        let previewStmt = null;
        if (hasTranscript) {
          const evColsRaw = db.prepare("PRAGMA table_info(transcript_events)").all();
          const evCols = new Set(evColsRaw.map((c) => String(c?.name || "").toLowerCase()));
          if (evCols.has("session_id") && evCols.has("seq") && evCols.has("event_json")) {
            const extra = evCols.has("event_zstd") ? ", event_zstd" : "";
            const roleWhere = evCols.has("message_role")
              ? " AND message_role IN ('user', 'assistant')"
              : "";
            previewStmt = db.prepare(
              `SELECT event_json${extra} FROM transcript_events WHERE session_id = ?${roleWhere} ORDER BY seq DESC LIMIT 2`
            );
          }
        }

        let agentCount = 0;
        let fallbackQueries = 0;
        for (const n of nodes) {
          if (!includeAutomated && isAutomatedSessionKey(n.session_key, n.created_via)) continue;
          const compositeId = canonicalSessionId(aid, n.current_session_id, n.session_key);
          if (!compositeId) continue;

          let preview = "";
          if (typeof n.row_transcript_json === "string" && n.row_transcript_json) {
            try {
              const rt = JSON.parse(n.row_transcript_json);
              const candidate =
                rt?.lastAssistantMessage?.text ||
                rt?.lastMessagePreview ||
                rt?.lastUserMessage?.text ||
                "";
              if (candidate) preview = toPlainPreview(scrubSecrets(String(candidate)), 140);
            } catch {
              // ignore
            }
          }
          if (!preview && previewStmt && fallbackQueries < 6) {
            fallbackQueries += 1;
            try {
              const evRows = previewStmt.all(n.current_session_id);
              for (const er of evRows) {
                const parsed = decodeEventRow(er);
                const txt = extractTextFromOpenClawContent(parsed?.message?.content);
                if (txt) {
                  preview = toPlainPreview(scrubSecrets(txt), 140);
                  if (preview) break;
                }
              }
            } catch {
              // ignore
            }
          }

          if (!preview && !n.display_name && !n.label && !includeAutomated) continue;

          const entryMeta = parseEntryMeta(n.entry_json);
          const title =
            toPlainPreview(scrubSecrets(String(n.display_name || n.label || "")), 80) ||
            toPlainPreview(preview, 80) ||
            `${meta.name} · ${String(n.current_session_id).slice(0, 8)}`;

          const canonicalModel =
            formatCanonicalModel(n.model || entryMeta.model || meta.model, n.model_provider || entryMeta.modelProvider) ||
            "default";

          const updatedAtMs = normalizeTimestampMs(n.last_activity_at ?? n.updated_at);
          const createdAtMs = normalizeTimestampMs(n.created_at ?? n.updated_at, updatedAtMs);

          collected.push({
            id: compositeId,
            rawSessionId: String(n.current_session_id),
            sessionKey: String(n.session_key),
            agentId: aid,
            agentName: meta.name,
            harness: "openclaw",
            source: "native",
            title,
            preview,
            cwd: openclawHome,
            projectCwd: meta.workspace || "",
            model: canonicalModel,
            ...(entryMeta.thinking ? { thinking: entryMeta.thinking, reasoningEffort: entryMeta.thinking } : {}),
            status:
              n.status === "running" &&
              (Boolean(findActive([compositeId, String(n.current_session_id)], String(n.session_key))) ||
                (updatedAtMs > 0 && Date.now() - updatedAtMs < STALE_RUNNING_NODE_MS))
                ? "running"
                : n.archived_at
                ? "archived"
                : n.status === "failed"
                ? "error"
                : "idle",
            updatedAtMs,
            createdAtMs,
            ...(n.pinned_at ? { pinned: true } : {}),
            ...(n.archived_at ? { archived: true } : {}),
          });

          agentCount += 1;
          if (agentCount >= perAgentCap) break;
        }
      } catch {
        // Gracefully skip unreadable SQLite DB
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    }

    return collected;
  };

  const readNativeSqliteSessionDetail = async (cleanId, { limit = 200, sessionKey } = {}) => {
    const DatabaseSync = await loadDatabaseSync();
    if (!DatabaseSync) return null;

    const parsedId = parseCompositeSessionId(cleanId);
    const agents = await listAgents();
    const agentMeta = new Map(agents.map((a) => [a.id, a]));
    const candidateAgents = parsedId.isComposite
      ? [parsedId.agentId]
      : agents.filter((a) => a.hasDatabase).map((a) => a.id);

    for (const aid of candidateAgents) {
      const dbPath = getAgentDbPath(aid);
      if (!dbPath) continue;
      try {
        await fs.access(dbPath);
      } catch {
        continue;
      }

      let db = null;
      try {
        db = openReadOnlyDb(dbPath, { timeout: 400 });
        if (!db) continue;
        const nodeColsRaw = db.prepare("PRAGMA table_info(session_nodes)").all();
        if (!Array.isArray(nodeColsRaw) || nodeColsRaw.length === 0) continue;
        const nodeCols = new Set(nodeColsRaw.map((c) => String(c?.name || "").toLowerCase()));
        if (!nodeCols.has("session_key") || !nodeCols.has("current_session_id")) continue;

        const winColsRaw = db.prepare("PRAGMA table_info(session_windows)").all();
        const winCols = new Set(
          Array.isArray(winColsRaw)
            ? winColsRaw.map((c) => String(c?.name || "").toLowerCase())
            : []
        );
        const hasWinJoin = winCols.has("session_id");

        const selectCols = ["n.session_key", "n.current_session_id"];
        for (const col of [
          "display_name",
          "label",
          "status",
          "updated_at",
          "created_at",
          "last_activity_at",
          "pinned_at",
          "archived_at",
          "entry_json",
        ]) {
          if (nodeCols.has(col)) selectCols.push(`n.${col}`);
        }
        if (hasWinJoin) {
          for (const col of ["model", "model_provider"]) {
            if (winCols.has(col)) selectCols.push(`w.${col}`);
          }
        }

        const joinClause = hasWinJoin
          ? " LEFT JOIN session_windows w ON w.session_id = n.current_session_id"
          : "";
        const dashboardKey = `agent:${aid}:dashboard:${parsedId.targetId}`;
        const node = db
          .prepare(
            `SELECT ${selectCols.join(", ")} FROM session_nodes n${joinClause}
             WHERE n.current_session_id = ? OR n.session_key = ? OR n.session_key = ? OR n.session_key = ?
             ORDER BY CASE WHEN n.session_key = ? THEN 0 ELSE 1 END
             LIMIT 1`
          )
          .get(parsedId.targetId, parsedId.targetId, dashboardKey, sessionKey || dashboardKey, sessionKey || dashboardKey);

        if (!node) continue;

        const messages = [];
        const hasTranscript = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_events'")
          .get();
        if (hasTranscript) {
          const evColsRaw = db.prepare("PRAGMA table_info(transcript_events)").all();
          const evCols = new Set(evColsRaw.map((c) => String(c?.name || "").toLowerCase()));
          if (evCols.has("session_id") && evCols.has("seq") && evCols.has("event_json")) {
            const sel = ["seq", "event_json"];
            if (evCols.has("event_zstd")) sel.push("event_zstd");
            if (evCols.has("created_at")) sel.push("created_at");
            const rows = db
              .prepare(
                `SELECT ${sel.join(", ")} FROM transcript_events WHERE session_id = ? ORDER BY seq ASC`
              )
              .all(node.current_session_id);

            for (const row of rows) {
              const parsed = decodeEventRow(row);
              const msg = parsed?.message;
              if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
              const tsMs = normalizeTimestampMs(parsed?.timestamp ?? row.created_at);
              if (msg.role === "assistant" && Array.isArray(msg.content)) {
                for (let idx = 0; idx < msg.content.length; idx++) {
                  const block = msg.content[idx];
                  if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
                    const cleanThink = sanitizeMessageText(scrubSecrets(block.thinking), { role: "reasoning" });
                    if (cleanThink) {
                      messages.push({
                        id: `${parsed.id || row.seq}-think-${idx}`,
                        role: "reasoning",
                        text: cleanThink,
                        status: "completed",
                        createdAtMs: tsMs,
                      });
                    }
                  }
                }
              }
              const rawText = extractTextFromOpenClawContent(msg.content);
              const cleanText = sanitizeMessageText(scrubSecrets(rawText), { role: msg.role });
              if (!cleanText) continue;
              messages.push({
                id: String(parsed?.id || `oc-${msg.role[0]}-${row.seq}`),
                role: msg.role,
                text: cleanText,
                status: "completed",
                createdAtMs: tsMs,
              });
            }
          }
        }

        const meta = agentMeta.get(aid) || { id: aid, name: aid, model: "default" };
        const entryMeta = parseEntryMeta(node.entry_json);
        const lastVisible = [...messages].reverse().find((m) => m.role === "assistant" || m.role === "user");
        const preview = lastVisible ? toPlainPreview(lastVisible.text, 140) : "";
        const title =
          toPlainPreview(scrubSecrets(String(node.display_name || node.label || "")), 80) ||
          toPlainPreview(preview, 80) ||
          `${meta.name} · ${String(node.current_session_id).slice(0, 8)}`;
        const canonicalModel =
          formatCanonicalModel(node.model || entryMeta.model || meta.model, node.model_provider || entryMeta.modelProvider) ||
          "default";
        const updatedAtMs = normalizeTimestampMs(node.last_activity_at ?? node.updated_at);
        const createdAtMs = normalizeTimestampMs(node.created_at ?? node.updated_at, updatedAtMs);
        const returnedId = canonicalSessionId(aid, node.current_session_id, node.session_key) || cleanId;

        const window = sliceMessagesPreservingTurns(messages, limit);
        return {
          session: {
            id: returnedId,
            rawSessionId: String(node.current_session_id),
            sessionKey: String(node.session_key),
            agentId: aid,
            agentName: meta.name,
            harness: "openclaw",
            source: "native",
            title,
            preview,
            cwd: openclawHome,
            projectCwd: meta.workspace || "",
            model: canonicalModel,
            ...(entryMeta.thinking ? { thinking: entryMeta.thinking, reasoningEffort: entryMeta.thinking } : {}),
            status:
              node.status === "running" &&
              (Boolean(findActive([returnedId, String(node.current_session_id)], String(node.session_key))) ||
                (updatedAtMs > 0 && Date.now() - updatedAtMs < STALE_RUNNING_NODE_MS))
                ? "running"
                : node.archived_at
                ? "archived"
                : node.status === "failed"
                ? "error"
                : "idle",
            updatedAtMs,
            createdAtMs,
            ...(node.pinned_at ? { pinned: true } : {}),
            ...(node.archived_at ? { archived: true } : {}),
          },
          messages: window,
          totalMessageCount: messages.length,
          hasMoreMessages: window.length < messages.length,
          artifacts: [],
          canReply: !node.archived_at,
          activeTurnId: null,
        };
      } catch {
        // Ignore unreadable DB
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    }

    return null;
  };

  const listSessions = async ({ search = "", limit = 80, agentId = "", includeAutomated = false } = {}) => {
    const byId = new Map();
    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!/\.json$/i.test(file)) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) {
            const clean = sanitizeSessionSummary(parsed.session);
            if (!agentId || clean.agentId === agentId) {
              byId.set(clean.id, clean);
            }
          }
        } catch {
          // skip
        }
      }
    } catch {
      // empty hub store
    }

    for (const run of activeProcs.values()) {
      if (!agentId || run.record.session.agentId === agentId) {
        byId.set(run.sessionId, sanitizeSessionSummary(run.record.session));
      }
    }

    const aliases = new Map([...byId.values()].filter((session) => session.sessionKey)
      .map((session) => [session.sessionKey, session.id]));
    const nativeSessions = await scanNativeSqliteSessions({ limit, agentId, includeAutomated }).catch(() => []);
    for (const s of nativeSessions) {
      const id = aliases.get(s.sessionKey) || s.id;
      const active = findActive([id, s.id], s.sessionKey);
      const existing = byId.get(id);
      const hubFresher = Boolean(
        existing &&
          !s.archived &&
          !active &&
          (existing.updatedAtMs || 0) > (s.updatedAtMs || 0)
      );
      byId.set(id, {
        ...s,
        id,
        nativeSessionId: s.rawSessionId,
        nativeClient: "openclaw",
        nativeResumeMode: "shared",
        ...(hubFresher ? {
          updatedAtMs: existing.updatedAtMs,
          ...(existing.preview ? { preview: existing.preview } : {}),
          ...(existing.status && existing.status !== "running" ? { status: existing.status } : {}),
        } : {}),
        ...(active && !s.archived ? { status: "running" } : {}),
      });
    }

    const list = Array.from(byId.values());
    const q = String(search || "").trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (s) =>
            String(s.title || "").toLowerCase().includes(q) ||
            String(s.preview || "").toLowerCase().includes(q) ||
            String(s.cwd || "").toLowerCase().includes(q) ||
            String(s.agentId || "").toLowerCase().includes(q) ||
            String(s.sessionKey || "").toLowerCase().includes(q)
        )
      : list;
    filtered.sort(
      (a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || ((b.updatedAtMs || 0) - (a.updatedAtMs || 0))
    );
    return filtered.slice(0, Math.max(1, Number(limit) || 80));
  };

  const getSessionDetail = async (sessionId, { limit = 200 } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const cached = findActive([cleanId])?.record || await loadSession(cleanId).catch(() => null);
    const hasCachedMessages = Array.isArray(cached?.messages) && cached.messages.length > 0;
    const nativeDetail = await readNativeSqliteSessionDetail(cleanId, {
      limit: hasCachedMessages ? Infinity : limit,
      sessionKey: cached?.session?.sessionKey,
    });
    if (nativeDetail) {
      const active = findActive([cleanId, nativeDetail.session.id], nativeDetail.session.sessionKey);
      const cachedSession = cached?.session || active?.record.session;
      const mergedTranscript = hasCachedMessages
        ? mergeHubAndNativeMessages({
            hubMsgs: sanitizeStoredMessages(cached.messages),
            nativeMsgs: nativeDetail.messages || [],
            hubUpdated: Number(cachedSession?.updatedAtMs) || 0,
            nativeUpdated: Number(nativeDetail.session.updatedAtMs) || 0,
            isRunning: false,
          })
        : { messages: nativeDetail.messages || [], nativeIsFresher: true };
      const allMessages = mergedTranscript.messages;
      const messages = hasCachedMessages ? sliceMessagesPreservingTurns(allMessages, limit) : allMessages;
      const totalMessageCount = hasCachedMessages ? allMessages.length : nativeDetail.totalMessageCount;
      const hubIsFresher = !mergedTranscript.nativeIsFresher && (Number(cachedSession?.updatedAtMs) || 0) > (Number(nativeDetail.session.updatedAtMs) || 0);
      return {
        ...nativeDetail,
        messages,
        totalMessageCount,
        hasMoreMessages: messages.length < totalMessageCount,
        session: { ...nativeDetail.session, id: cachedSession?.id || nativeDetail.session.id,
          cwd: cachedSession?.cwd || nativeDetail.session.cwd,
          projectCwd: nativeDetail.session.projectCwd || cachedSession?.cwd || "",
          nativeSessionId: nativeDetail.session.rawSessionId,
          nativeClient: "openclaw", nativeResumeMode: "shared",
          updatedAtMs: Math.max(Number(nativeDetail.session.updatedAtMs) || 0, Number(cachedSession?.updatedAtMs) || 0),
          ...(hubIsFresher && cachedSession?.preview ? { preview: cachedSession.preview } : {}),
          ...(hubIsFresher && cachedSession?.status && cachedSession.status !== "running" ? { status: cachedSession.status } : {}),
          ...(active && !nativeDetail.session.archived ? { status: "running" } : {}) },
        activeTurnId: active?.turnId || null,
      };
    }
    if (cached) {
      const history = cached.messages || [];
      const messages = sanitizeStoredMessages(sliceMessagesPreservingTurns(history, limit));
      return {
        session: sanitizeSessionSummary(cached.session),
        messages,
        totalMessageCount: history.length,
        hasMoreMessages: messages.length < history.length,
        artifacts: [],
        canReply: !cached.session?.archived,
        activeTurnId: findActive([cleanId], cached.session.sessionKey)?.turnId || null,
      };
    }

    const err = new Error(`OpenClaw session not found: ${cleanId}`);
    err.statusCode = 404;
    throw err;
  };

  const startTurn = async ({
    runId,
    sessionId,
    cwd,
    prompt,
    model,
    restrictDispatchModel = false,
    mode,
    thinking,
    reasoningEffort,
    agentId,
    relayDepth,
    relayChain,
    onEvent
  } = {}) => {
    if (restrictDispatchModel && model) {
      assertDispatchModelAllowed(model);
    }
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const safeMode = resolveSafeMode(mode);
    const binPath = await findBinaryOnPath(
      config.openclawBin || process.env.HARNESS_HUB_OPENCLAW_BIN || "openclaw",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      const err = new Error("OpenClaw CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }

    const safeModel = model && String(model).trim() !== "default" ? normalizeSafeModelId(model) : "";
    const requestedThinking = String(thinking ?? reasoningEffort ?? "").trim();
    const safeThinking = normalizeSafeThinking(requestedThinking);
    if (requestedThinking && !safeThinking && !["auto", "default", "adaptive"].includes(requestedThinking.toLowerCase())) {
      throw Object.assign(new Error("Invalid OpenClaw reasoning effort"), { statusCode: 400 });
    }
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    const inputId = sessionId ? safeSessionId(sessionId) : "";
    const parsedComposite = parseCompositeSessionId(inputId);
    let record = inputId ? await loadSession(inputId).catch(() => null) : null;
    const nativeDetail = inputId ? await readNativeSqliteSessionDetail(inputId, {
      limit: 200, sessionKey: record?.session?.sessionKey,
    }) : null;
    if (!record && nativeDetail?.session?.id) {
      record = await loadSession(nativeDetail.session.id).catch(() => null);
    }
    if (nativeDetail?.session?.archived || (!nativeDetail && record?.session?.archived)) {
      const sid = inputId;
      const err = new Error("OpenClaw session " + sid + " is archived. Unarchive it before continuing.");
      err.statusCode = 409;
      throw err;
    }
    const requestedAgent = String(agentId ?? "").trim();
    if (requestedAgent && !isSafeAgentId(requestedAgent)) {
      throw Object.assign(new Error("Invalid OpenClaw agent ID"), { statusCode: 400 });
    }
    const boundAgent = nativeDetail?.session?.agentId || record?.session?.agentId || parsedComposite.agentId;
    if (boundAgent && requestedAgent && boundAgent !== requestedAgent) {
      throw Object.assign(new Error("Cannot change the agent for an existing OpenClaw session"), { statusCode: 409 });
    }
    let resolvedAgentId = boundAgent || requestedAgent;
    if (!resolvedAgentId) {
      const { agents } = await readNativeConfig() || {};
      const systemAgent = agents?.defaults?.systemAgent?.agentId;
      const legacyDefault = Array.isArray(agents?.list) ? agents.list.find((entry) => entry?.default === true)?.id : "";
      const configured = systemAgent || legacyDefault;
      resolvedAgentId = isSafeAgentId(configured) ? configured : (await listAgents())[0]?.id || "main";
    }
    const generatedId = inputId ? "" : crypto.randomUUID();
    const sid = record?.session?.id || nativeDetail?.session?.id || inputId ||
      buildCompositeSafeId(resolvedAgentId, generatedId);
    const cliSessionId = nativeDetail?.session?.rawSessionId || parsedComposite.targetId || generatedId;
    const knownKey = nativeDetail?.session?.sessionKey || record?.session?.sessionKey || "";
    const sessionKey = await supportsSessionKey(binPath)
      ? knownKey || (!inputId ? `agent:${resolvedAgentId}:dashboard:${generatedId}` : "")
      : "";
    const freshExternalDbRun =
      nativeDetail?.session?.status === "running" &&
      Date.now() - Number(nativeDetail.session.updatedAtMs || 0) < STALE_RUNNING_NODE_MS;
    if (findActive([inputId, sid], knownKey || sessionKey) || freshExternalDbRun) {
      throw Object.assign(new Error("OpenClaw session already has an active Hub turn"), {
        statusCode: 409,
        code: "OPENCLAW_SESSION_BUSY",
      });
    }
    const sourceSession = nativeDetail?.session || record?.session;
    const resolvedCwd = cwd
      ? String(cwd)
      : (record?.session?.cwd || nativeDetail?.session?.cwd || config.workspaces?.[0] || process.cwd());
    const resolvedModel = safeModel || sourceSession?.model || "default";
    if (safeThinking) {
      const levels = (await listModels()).find((entry) => entry.id === resolvedModel)?.efforts;
      if (levels && !levels.includes(safeThinking)) {
        throw Object.assign(new Error("OpenClaw model does not advertise this reasoning effort"), { statusCode: 400 });
      }
    }
    const runRecord = sourceSession ? {
      session: {
        ...sourceSession,
        id: sid,
        cwd: resolvedCwd,
        ...(knownKey || sessionKey ? { sessionKey: knownKey || sessionKey } : {})
      },
      messages: [...(nativeDetail?.messages?.length ? nativeDetail.messages : record?.messages || [])],
    } : {
      session: {
        id: sid,
        harness: "openclaw",
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        title: toPlainPreview(cleanPrompt, 64) || cleanPrompt.slice(0, 64),
        preview: toPlainPreview(cleanPrompt, 120) || cleanPrompt.slice(0, 120),
        cwd: resolvedCwd,
        model: resolvedModel,
        ...(safeThinking ? { thinking: safeThinking, reasoningEffort: safeThinking } : {}),
        status: "running",
        createdAtMs: now,
        updatedAtMs: now
      },
      messages: []
    };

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
    runRecord.messages.push(userMsg, assistantMsg);
    runRecord.session.status = "running";
    runRecord.session.model = resolvedModel;
    if (safeThinking) {
      runRecord.session.thinking = safeThinking;
      runRecord.session.reasoningEffort = safeThinking;
    } else if (safeModel && sourceSession?.model !== resolvedModel) {
      delete runRecord.session.thinking;
      delete runRecord.session.reasoningEffort;
    }
    runRecord.session.updatedAtMs = now;

    const args = ["agent", "--agent", resolvedAgentId];
    if (sessionKey) args.push("--session-key", safeSessionId(sessionKey));
    else args.push("--session-id", safeSessionId(cliSessionId));
    const cliModel =
      safeModel ||
      (resolvedModel && resolvedModel !== "default" ? normalizeSafeModelId(resolvedModel) : "");
    if (cliModel) args.push("--model", cliModel);
    if (safeThinking) args.push("--thinking", safeThinking);
    args.push("--message", cleanPrompt, "--json");

    return new Promise((resolve, reject) => {
      let rawStdout = "";
      let stdoutBytes = 0;
      let stdoutOverflow = false;
      let stderrBuf = "";
      let finished = false;
      let startedSave = Promise.resolve();
      const fastPollTimer =
        !config.demo && config.mode !== "node" && process.env.HARNESS_HUB_DISABLE_OPENCLAW_OBSERVER !== "1"
          ? setInterval(() => {
              void pollPendingInteractions();
            }, Math.max(400, Number(config.openclawTurnPollMs) || 1200))
          : null;
      fastPollTimer?.unref?.();
      const saveFinal = async () => {
        if (fastPollTimer) clearInterval(fastPollTimer);
        await startedSave;
        await saveSession(runRecord).catch(() => {});
        activeProcs.delete(activeKey);
      };

      const emitStartedEvents = () => {
        emit({
          type: "turn.started",
          runId: activeKey,
          harness: "openclaw",
          sessionId: sid,
          turnId,
          ...(sessionKey ? { sessionKey } : {}),
          ...(nativeDetail?.session?.rawSessionId ? { nativeSessionId: nativeDetail.session.rawSessionId } : {}),
          model: resolvedModel,
          reasoningEffort: runRecord.session.reasoningEffort || "",
          ...(safeThinking ? { thinking: safeThinking } : {}),
          agentId: resolvedAgentId,
          mode: safeMode,
          timestampMs: now
        });
        emit({ type: "message.created", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...userMsg } });
        emit({ type: "message.created", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...assistantMsg } });
      };

      const handleSpawnError = async (err) => {
        if (finished) return;
        finished = true;
        const safeErr = scrubSecrets(err?.message || "Failed to spawn openclaw CLI");
        assistantMsg.status = "error";
        runRecord.session.status = "error";
        await saveFinal();
        emit({ type: "turn.error", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      };

      let child;
      try {
        const openclawEnvExtra = explicitHome ? { OPENCLAW_STATE_DIR: openclawHome } : {};
        if (relayDepth !== undefined) openclawEnvExtra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
        if (relayChain !== undefined) {
          openclawEnvExtra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
            ? relayChain.join(",")
            : String(relayChain);
        }
        child = spawnCli(binPath, args, {
          cwd: resolvedCwd,
          env: sanitizeChildEnv(openclawEnvExtra),
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true
        });
      } catch (err) {
        emitStartedEvents();
        void handleSpawnError(err);
        return;
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      activeProcs.set(activeKey, {
        child,
        sessionId: sid,
        sessionKey: knownKey || sessionKey,
        record: runRecord,
        turnId,
        onEvent: emit,
        interrupted: false
      });
      startedSave = saveSession(structuredClone(runRecord)).catch(() => {});
      emitStartedEvents();

      child.stdout.on("data", (chunk) => {
        if (stdoutOverflow) return;
        stdoutBytes += Buffer.byteLength(chunk);
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          stdoutOverflow = true;
          rawStdout = "";
        } else {
          rawStdout += chunk;
        }
      });
      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += String(chunk);
      });

      child.on("error", handleSpawnError);

      child.on("close", async (code) => {
        if (finished) return;
        finished = true;
        const entry = activeProcs.get(activeKey);

        if (entry?.interrupted) {
          assistantMsg.status = "completed";
          runRecord.session.status = "idle";
          runRecord.session.updatedAtMs = Date.now();
          await saveFinal();
          emit({ type: "message.completed", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        const parsedOut = stdoutOverflow ? null : parseOpenClawAgentJsonOutput(rawStdout);
        if (stdoutOverflow || code !== 0 || parsedOut.failed) {
          const safeErr = stdoutOverflow
            ? `OpenClaw CLI output exceeded the ${MAX_STDOUT_BYTES / 1024} KiB limit; no reply was saved.`
            : scrubSecrets(parsedOut.errorText || stderrBuf.trim() || `openclaw exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          runRecord.session.status = "error";
          await saveFinal();
          emit({ type: "turn.error", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.text = sanitizeMessageText(scrubSecrets(String(parsedOut.replyText || "")), { role: "assistant" });
        assistantMsg.status = "completed";
        runRecord.session.status = "idle";
        runRecord.session.updatedAtMs = Date.now();
        runRecord.session.preview = toPlainPreview(assistantMsg.text, 140);
        await saveFinal();

        emit({ type: "message.delta", runId: activeKey, harness: "openclaw", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: assistantMsg.text, text: assistantMsg.text });
        emit({ type: "message.completed", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "openclaw", sessionId: sid, session: runRecord.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
        resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
      });
    });
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeProcs.entries()) {
      if (runId ? key === runId : sessionId && (entry.sessionId === sessionId || entry.sessionKey === sessionId)) {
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
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      if (cleanFile !== cleanId && process.platform !== "win32") {
        try {
          const legacyPath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
          await fs.unlink(legacyPath);
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }
      return { ok: false };
    }
  };

  const emitInteractionEvent = (evt) => {
    try {
      interactions?.emit?.(evt);
    } catch {}
    for (const [key, run] of activeProcs.entries()) {
      if ((evt.runId && key === evt.runId) || (evt.sessionId && run.sessionId === evt.sessionId)) {
        try {
          run.onEvent?.(evt);
        } catch {}
      }
    }
  };

  const resolveInteractionSession = (agentId, sessionKey, rec) => {
    const key = String(sessionKey || "").trim();
    const rawRunId = String(rec?.runId || "").trim();
    for (const [runId, run] of activeProcs.entries()) {
      if ((rawRunId && runId === rawRunId) || (key && run.sessionKey && run.sessionKey === key)) {
        return { sessionId: run.sessionId, runId };
      }
    }
    const standalone = resolveStandaloneOpenClawSessionId(agentId, key, rec, openclawHome);
    if (standalone) {
      for (const [runId, run] of activeProcs.entries()) {
        if (run.sessionId === standalone) {
          return { sessionId: standalone, runId };
        }
      }
      return { sessionId: standalone, runId: "" };
    }
    return null;
  };

  const runOpenClawCliJson = async (args, timeoutMs = 6000) => {
    const binPath = await findBinaryOnPath(
      config.openclawBin || process.env.HARNESS_HUB_OPENCLAW_BIN || "openclaw",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      throw Object.assign(new Error("OpenClaw CLI is not installed on PATH"), { statusCode: 503 });
    }
    const envExtra = explicitHome ? { OPENCLAW_STATE_DIR: openclawHome } : {};
    try {
      const { stdout } = await execCliFile(binPath, args, {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: sanitizeChildEnv(envExtra),
        windowsHide: true,
      });
      const raw = String(stdout || "").trim();
      if (!raw) return {};
      try {
        return JSON.parse(raw);
      } catch {
        const idx = raw.indexOf("{");
        const end = raw.lastIndexOf("}");
        if (idx >= 0 && end > idx) return JSON.parse(raw.slice(idx, end + 1));
        throw new Error(`Invalid JSON returned by OpenClaw CLI (${args.slice(0, 3).join(" ")})`);
      }
    } catch (err) {
      const detail = scrubSecrets(String(err?.stderr || err?.stdout || err?.message || "OpenClaw CLI call failed").trim());
      throw new Error(detail.slice(0, 320));
    }
  };

  const listPendingInteractions = () =>
    Array.from(pendingInteractions.values())
      .map((entry) => entry.interaction)
      .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));

  const pollPendingInteractions = async () => {
    if (pollInFlight) return pollInFlight;
    const revision = interactionRevision;
    pollInFlight = (async () => {
      try {
        const [qRes, aRes] = await Promise.all([
          runOpenClawCliJson(["gateway", "call", "question.list", "--json"], 6000).catch(() => null),
          runOpenClawCliJson(["approvals", "pending", "--json"], 6000).catch(() => null),
        ]);
        if (revision !== interactionRevision) return listPendingInteractions();

        const seenIds = new Set();
        const nextEntries = [];

        if (qRes && Array.isArray(qRes.questions)) {
          for (const q of qRes.questions) {
            const built = normalizeOpenClawQuestionInteraction(q, {
              resolveSession: resolveInteractionSession,
              openclawHome,
            });
            if (built) nextEntries.push(built);
          }
        }
        if (aRes && Array.isArray(aRes.approvals)) {
          for (const a of aRes.approvals) {
            const built = normalizeOpenClawApprovalInteraction(a, {
              resolveSession: resolveInteractionSession,
              openclawHome,
            });
            if (built) nextEntries.push(built);
          }
        }

        for (const built of nextEntries) {
          const reqId = built.interaction.requestId;
          seenIds.add(reqId);
          if (respondingIds.has(reqId)) continue;
          const prev = pendingInteractions.get(reqId);
          const changed = !prev || JSON.stringify(prev.interaction) !== JSON.stringify(built.interaction);
          pendingInteractions.set(reqId, built);
          if (changed) {
            emitInteractionEvent({
              type: "interaction.requested",
              harness: "openclaw",
              sessionId: built.interaction.sessionId || "",
              runId: built.interaction.runId || "",
              interaction: built.interaction,
            });
          }
        }

        const qChecked = Boolean(qRes && Array.isArray(qRes.questions));
        const aChecked = Boolean(aRes && Array.isArray(aRes.approvals));
        for (const [reqId, entry] of Array.from(pendingInteractions.entries())) {
          if (seenIds.has(reqId) || respondingIds.has(reqId)) continue;
          if (entry.meta.entryType === "question" && !qChecked) continue;
          if (entry.meta.entryType === "approval" && !aChecked) continue;
          pendingInteractions.delete(reqId);
          emitInteractionEvent({
            type: "interaction.resolved",
            harness: "openclaw",
            sessionId: entry.interaction.sessionId || "",
            runId: entry.interaction.runId || "",
            requestId: reqId,
            reason: "resolved",
          });
        }
        return listPendingInteractions();
      } finally {
        pollInFlight = null;
      }
    })();
    return pollInFlight;
  };

  const respondToInteraction = async ({ sessionId = "", runId = "", requestId = "", interaction: passedInteraction = null, body = {} } = {}) => {
    const key = String(requestId || passedInteraction?.requestId || "").trim();
    if (!key) {
      return { ok: false, notFound: true, statusCode: 404, error: "Missing OpenClaw interaction requestId" };
    }
    let entry = pendingInteractions.get(key);
    if (!entry) {
      await pollPendingInteractions().catch(() => {});
      entry = pendingInteractions.get(key);
    }
    if (!entry && passedInteraction && typeof passedInteraction === "object") {
      const entryType = passedInteraction.kind === "approval" ? "approval" : "question";
      const rawId = String(
        passedInteraction.rawRequestId ||
          String(passedInteraction.requestId || key).replace(/^openclaw:(?:q|a|question|approval):/, "")
      );
      if (rawId) {
        entry = {
          interaction: passedInteraction,
          meta: {
            entryType,
            rawId,
            agentId: String(passedInteraction.details?.agentId || "main"),
            sessionKey: String(passedInteraction.details?.sessionKey || ""),
          },
        };
      }
    }
    if (
      !entry ||
      (sessionId && entry.interaction.sessionId && entry.interaction.sessionId !== sessionId) ||
      (runId && entry.interaction.runId && entry.interaction.runId !== runId)
    ) {
      return {
        ok: false,
        notFound: true,
        statusCode: 404,
        error: "OpenClaw interaction request was not found or has already completed.",
      };
    }

    const { meta, interaction } = entry;
    if (respondingIds.has(key)) {
      return { ok: false, statusCode: 409, error: "An OpenClaw interaction reply is already in flight." };
    }
    respondingIds.add(key);
    interactionRevision += 1;
    let receipt = null;
    let resolvedReason = "answered";
    try {
      if (meta.entryType === "question") {
        const act = String(body?.action || body?.decision || "submit").toLowerCase();
        const isCancel = act === "cancel" || act === "dismiss";
        let paramsObj;
        if (isCancel) {
          resolvedReason = "dismissed";
          paramsObj = { id: meta.rawId, cancel: true, resolvedBy: "harness-hub" };
        } else {
          let answersPayload;
          try {
            answersPayload = normalizeOpenClawAnswersPayload(body?.answers, interaction.questions);
          } catch (validationErr) {
            return {
              ok: false,
              statusCode: validationErr?.statusCode || 400,
              error: validationErr?.message || String(validationErr),
            };
          }
          paramsObj = {
            id: meta.rawId,
            answers: { answers: answersPayload },
            resolvedBy: "harness-hub",
          };
        }
        receipt = await runOpenClawCliJson(
          ["gateway", "call", "question.resolve", "--json", "--params", JSON.stringify(paramsObj)],
          10_000
        );
        if (receipt?.status && receipt.status !== (paramsObj.cancel ? "cancelled" : "answered")) {
          return {
            ok: false,
            statusCode: 502,
            error: "OpenClaw did not confirm acceptance of this answer.",
          };
        }
      } else {
        const rawDecision = String(body?.decision || body?.action || "").trim();
        const decisionMap = {
          accept: "allow-once",
          approve: "allow-once",
          allow: "allow-once",
          allow_once: "allow-once",
          acceptForSession: "allow-always",
          allow_always: "allow-always",
          decline: "deny",
          cancel: "deny",
          dismiss: "deny",
          reject: "deny",
          reject_once: "deny",
        };
        const decision = decisionMap[rawDecision] || rawDecision;
        if (!["allow-once", "allow-always", "deny"].includes(decision)) {
          return {
            ok: false,
            statusCode: 400,
            error: `Unsupported OpenClaw approval action: ${rawDecision || "(empty)"}`,
          };
        }
        if (decision === "deny") resolvedReason = "dismissed";
        receipt = await runOpenClawCliJson(["approvals", "resolve", meta.rawId, decision, "--json"], 10_000);
        if (receipt?.approval?.decision && receipt.approval.decision !== decision) {
          return {
            ok: false,
            statusCode: 502,
            error: "OpenClaw did not confirm this approval decision.",
          };
        }
      }
    } catch (err) {
      const msg = scrubSecrets(err?.message || "OpenClaw interaction reply failed");
      const expired = /not found|expired|already resolved/i.test(msg);
      if (expired) {
        pendingInteractions.delete(interaction.requestId);
        emitInteractionEvent({
          type: "interaction.resolved",
          harness: "openclaw",
          sessionId: interaction.sessionId || "",
          runId: interaction.runId || runId || "",
          requestId: interaction.requestId,
          reason: "expired",
        });
      }
      return {
        ok: false,
        statusCode: expired ? 404 : 502,
        ...(expired ? { notFound: true } : {}),
        error: toPlainPreview(msg, 240),
      };
    } finally {
      interactionRevision += 1;
      respondingIds.delete(key);
    }

    pendingInteractions.delete(interaction.requestId);
    emitInteractionEvent({
      type: "interaction.resolved",
      harness: "openclaw",
      sessionId: interaction.sessionId || "",
      runId: interaction.runId || runId || "",
      requestId: interaction.requestId,
      reason: resolvedReason,
    });
    return {
      ok: true,
      requestId: interaction.requestId,
      harness: "openclaw",
      sessionId: interaction.sessionId || "",
      ...(receipt !== null ? { response: receipt } : {}),
    };
  };

  const isSessionIdle = async (sessionId) => {
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return true;
    }
    if (findActive([cleanId])) return false;
    for (const entry of pendingInteractions.values()) {
      if (entry.interaction.sessionId === cleanId) return false;
    }
    return true;
  };

  const startObserver = ({ shouldPoll } = {}) => {
    if (
      observerTimer ||
      config.demo ||
      config.mode === "node" ||
      process.env.HARNESS_HUB_DISABLE_OPENCLAW_OBSERVER === "1"
    ) {
      return;
    }
    const pollMs = Math.max(500, Number(config.openclawObserverPollMs) || 3500);
    const tick = () => {
      if (typeof shouldPoll === "function" && shouldPoll() === false) return;
      void pollPendingInteractions();
    };
    tick();
    observerTimer = setInterval(tick, pollMs);
    observerTimer.unref?.();
  };

  const stopObserver = () => {
    if (observerTimer) {
      clearInterval(observerTimer);
      observerTimer = null;
    }
    for (const [reqId, entry] of Array.from(pendingInteractions.entries())) {
      pendingInteractions.delete(reqId);
      emitInteractionEvent({
        type: "interaction.resolved",
        harness: "openclaw",
        sessionId: entry.interaction.sessionId || "",
        runId: entry.interaction.runId || "",
        requestId: reqId,
        reason: "observer_stopped",
      });
    }
  };

  return {
    id: "openclaw",
    getDescriptor,
    hasActiveRun: (runId) => Boolean(runId && activeProcs.has(runId)),
    isSubprocessRun: (runId) => Boolean(runId && activeProcs.has(runId)),
    listModels,
    listAgents,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    respondToInteraction,
    listPendingInteractions,
    pollPendingInteractions,
    isSessionIdle,
    startObserver,
    stopObserver,
    deleteSession
  };
}

