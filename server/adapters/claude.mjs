import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  canonicalizeExistingPath,
  execCliFile,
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
import { createCliFlagProbe, createCliHelpProbe } from "../lib/native-cli-capabilities.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["plan", "default", "manual", "acceptEdits", "auto", "dontAsk", "bypassPermissions"]);
const REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const MAX_JSONL_BYTES = 1_500_000;
const MAX_SCANNED_FILES = 60;
const NATIVE_AGENT_ID = /^[a-f0-9]{8}$/i;
const NATIVE_SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function claudeError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

const PUBLIC_CLAUDE_MODELS = Object.freeze([
  { id: "sonnet", label: "Claude Sonnet (Official CLI)", provider: "anthropic", default: true },
  { id: "opus", label: "Claude Opus (Official CLI)", provider: "anthropic" },
  { id: "haiku", label: "Claude Haiku (Official CLI)", provider: "anthropic" }
]);

async function readBoundedText(filePath, maxBytes = MAX_JSONL_BYTES) {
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

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block?.type === "text") return block.text || "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractRealUsageTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const fields = [
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens
  ];
  let sum = 0;
  for (const val of fields) {
    if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) {
      sum += val;
    }
  }
  return sum;
}

function parseClaudeJsonl(rawText, fileInfo) {
  const messages = [];
  let sessionId = path.basename(fileInfo.path).replace(/\.jsonl$/i, "");
  let cwd = "";
  let model = "sonnet";
  let title = "";
  let tokensTotal = 0;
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
    if (obj.isSidechain || obj.type === "api-request-blob") continue;
    if (obj.sessionId) sessionId = String(obj.sessionId);
    if (obj.cwd) cwd = stripWinVerbatimPrefix(String(obj.cwd));
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (ts < createdAtMs) createdAtMs = ts;
      if (ts > updatedAtMs) updatedAtMs = ts;
    }

    const msg = obj.message;
    const isAssistantOrMessage =
      (msg && (msg.role === "assistant" || msg.role === "user")) ||
      obj.type === "assistant";
    if (isAssistantOrMessage) {
      const usage =
        (msg?.usage && typeof msg.usage === "object" ? msg.usage : null) ||
        (obj.usage && typeof obj.usage === "object" ? obj.usage : null);
      if (usage) {
        tokensTotal += extractRealUsageTokens(usage);
      }
    }
    if (msg && (msg.role === "user" || msg.role === "assistant")) {
      if (msg.model) model = String(msg.model);
      const text = sanitizeMessageText(extractMessageText(msg.content), { role: msg.role }).trim();
      if (text) {
        if (msg.role === "user" && !title) title = text.slice(0, 72);
        messages.push({
          id: obj.uuid || `msg_${messages.length + 1}`,
          role: msg.role,
          text,
          status: "completed",
          createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs
        });
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "thinking" && block.thinking) {
            messages.push({
              id: `thk_${messages.length + 1}`,
              role: "reasoning",
              title: "Thinking",
              text: String(block.thinking),
              status: "completed",
              createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
              collapsible: true
            });
          } else if (block?.type === "tool_use") {
            messages.push({
              id: block.id || `tool_${messages.length + 1}`,
              role: "tool",
              title: String(block.name || "tool"),
              text: scrubSecrets(JSON.stringify(block.input || {}, null, 2)),
              status: "completed",
              createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
              collapsible: true
            });
          }
        }
      }
    }
  }

  const safeId = sessionId.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 160) || "claude_session";
  const lastMsg = messages[messages.length - 1];
  return {
    session: {
      id: safeId,
      harness: "claude",
      title: title || `Claude ${safeId.slice(0, 12)}`,
      preview: toPlainPreview(lastMsg?.text || "", 140),
      cwd: cwd || process.cwd(),
      model,
      status: "idle",
      createdAtMs,
      updatedAtMs,
      ...(tokensTotal > 0 ? { tokensUsed: tokensTotal } : {})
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

  const genericHubTitle = isGenericSessionTitle(hubSession.title, "Claude", [hubSession.id, resolvedNativeId]);
  const title =
    genericHubTitle && nativeSession.title
      ? nativeSession.title
      : (hubSession.title || nativeSession.title || `Claude ${String(hubSession.id || resolvedNativeId).slice(0, 12)}`);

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
    model: nativeIsFresher && nativeSession.model ? nativeSession.model : (hubSession.model || nativeSession.model || "sonnet"),
    status: isRunning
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

export function createClaudeAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const claudeHome = config.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const claudeProjectsDir =
    config.claudeProjectsDir || path.join(claudeHome, "projects");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "claude");
  const allowedRoots = [claudeProjectsDir, hubStoreDir];
  const activeProcs = new Map();
  const activeSessions = new Map();
  const probeInputFormatFlag = createCliFlagProbe([], "--input-format");
  const probeHelpText = createCliHelpProbe([]);
  const attachEnabled = config.claudeNativeAttach ??
    /^(1|true|yes|on)$/i.test(process.env.HARNESS_HUB_CLAUDE_NATIVE_ATTACH || "");
  const allowFullAccess = () =>
    canUseFullAccess(config, {
      adapterOptIn:
        config.claudeAllowFullAccess !== undefined
          ? config.claudeAllowFullAccess === true
          : undefined,
    });
  const buildChildEnv = ({ relayDepth, relayChain } = {}) => {
    const extra = {};
    if (config.claudeHome) extra.CLAUDE_CONFIG_DIR = config.claudeHome;
    const anthropicKey = config.anthropicApiKey || process.env.ANTHROPIC_API_KEY;
    if (anthropicKey) extra.ANTHROPIC_API_KEY = String(anthropicKey);
    if (relayDepth !== undefined) extra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
    if (relayChain !== undefined) {
      extra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
        ? relayChain.join(",")
        : String(relayChain);
    }
    return sanitizeChildEnv(extra);
  };

  const resolveSafeMode = (mode) => {
    const norm = String(mode || "").trim();
    if (norm === "bypassPermissions" || norm === "bypass") {
      if (!allowFullAccess()) {
        throw claudeError("Claude bypassPermissions requires a loopback Hub or explicit host opt-in", 403);
      }
      return "bypassPermissions";
    }
    return SAFE_MODES.includes(norm) ? norm : "default";
  };

  const resolveCliPermissionMode = async (binPath, safeMode) => {
    if (safeMode !== "default" && safeMode !== "manual") return safeMode;
    const help = await probeHelpText(binPath).catch(() => "");
    const pmSection = help.match(/--permission-mode[\s\S]{0,240}/i)?.[0] || "";
    const mentionsManual = /["'\s,(|]manual["'\s,)|]/i.test(pmSection);
    const mentionsDefault = /["'\s,(|]default["'\s,)|]/i.test(pmSection);
    if (safeMode === "default" && mentionsManual && !mentionsDefault) return "manual";
    if (safeMode === "manual" && mentionsDefault && !mentionsManual) return "default";
    return safeMode;
  };

  const hasActiveProcForSession = (sessionId) => activeSessions.has(sessionId);
  const isHubRecordRunning = (hubRecord) =>
    hasActiveProcForSession(hubRecord?.session?.id);

  const nativeFields = (record) => ({
    ...(record.cliSessionId ? { nativeSessionId: record.cliSessionId } : {}),
    ...(record.cliSessionId ? {
      nativeClient: "claude-code",
      nativeResumeMode: record.backgroundId ? "shared" : "after-turn",
    } : {}),
    ...(NATIVE_AGENT_ID.test(record.backgroundId || "") ? { nativeAttachId: record.backgroundId } : {}),
    ...(NATIVE_SESSION_ID.test(record.cliSessionId || "") && !record.backgroundId
      ? { nativeDesktopCommand: "claude --desktop --resume " + record.cliSessionId }
      : {}),
  });

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "claude") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "claude",
      name: "Claude Code",
      category: "cli",
      available: Boolean(info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: allowFullAccess()
        ? [...SAFE_MODES]
        : SAFE_MODES.filter((m) => m !== "bypassPermissions"),
      defaultMode: "default",
      reasoningEfforts: [...REASONING_EFFORTS],
      supportsStreaming: true,
      supportsSessions: true,
      icon: "claude"
    };
  };

  const listModels = async () => PUBLIC_CLAUDE_MODELS.map((m) => ({ ...m }));

  const saveHubSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  async function findNativeAgent(binPath, cwd, backgroundId) {
    const { stdout } = await execCliFile(binPath, ["agents", "--json", "--all"], {
      cwd, env: buildChildEnv(), timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    const agents = JSON.parse(stdout);
    if (!Array.isArray(agents)) throw new Error("Claude Code agent status could not be read");
    return agents.find((agent) => agent.id === backgroundId && agent.kind === "background" &&
      NATIVE_SESSION_ID.test(agent.sessionId) && agent.sessionId.startsWith(backgroundId)) || null;
  }

  async function hasNativeOwner(nativeId) {
    const sessionsDir = path.join(claudeHome, "sessions");
    const files = await fs.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !/^\d+\.json$/i.test(file.name)) continue;
      try {
        const filePath = assertPathUnderRoots(path.join(sessionsDir, file.name), [sessionsDir]);
        const state = JSON.parse(await readBoundedText(filePath, 32 * 1024));
        if (state.sessionId !== nativeId || state.pid !== Number(file.name.replace(/\.json$/i, "")) ||
            !Number.isSafeInteger(state.pid) || state.pid < 1) continue;
        try {
          process.kill(state.pid, 0);
          return true;
        } catch (error) {
          if (error.code === "EPERM") return true;
        }
      } catch {
        // A stale or incomplete native registration does not own the session.
      }
    }
    return false;
  }

  const scanLocalSessions = async (targetId = "") => {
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
            Object.assign(parsed.session, nativeFields(parsed));
            const active = activeSessions.get(canonicalId);
            if (!active && parsed.session.status === "running" && !parsed.backgroundId) parsed.session.status = "idle";
            map.set(canonicalId, {
              kind: "hub",
              filePath: full,
              rawHubData: parsed,
              data: parsed
            });
            if (typeof parsed.cliSessionId === "string" && parsed.cliSessionId.trim()) {
              aliasToCanonical.set(parsed.cliSessionId.trim(), canonicalId);
            }
          }
        } catch {
          // skip
        }
      }
    } catch {
      // hub store empty
    }

    const lookupId = aliasToCanonical.get(targetId) || targetId;
    const preferredNativeId = map.get(lookupId)?.data?.cliSessionId || targetId;
    const foundFiles = [];
    try {
      const projectDirs = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
      for (const dir of projectDirs) {
        if (!dir.isDirectory()) continue;
        const projPath = path.join(claudeProjectsDir, dir.name);
        try {
          const entries = await fs.readdir(projPath, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
              const full = path.join(projPath, entry.name);
              const stat = await fs.stat(full);
              foundFiles.push({ path: full, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs || stat.mtimeMs });
            }
          }
        } catch {
          // ignore unreadable project dir
        }
      }
    } catch {
      // ~/.claude/projects may not exist
    }

    const preferred = (f) => path.basename(f.path).replace(/\.jsonl$/i, "") === preferredNativeId;
    foundFiles.sort((a, b) => Number(preferred(b)) - Number(preferred(a)) || b.mtimeMs - a.mtimeMs);
    for (const fileInfo of foundFiles.slice(0, MAX_SCANNED_FILES)) {
      try {
        const confined = assertPathUnderRoots(fileInfo.path, allowedRoots);
        const text = await readBoundedText(confined, MAX_JSONL_BYTES);
        const parsed = parseClaudeJsonl(text, fileInfo);
        const nativeId = parsed.session.id;
        if (seenNativeIds.has(nativeId)) continue;
        seenNativeIds.add(nativeId);
        const canonicalId = map.has(nativeId) ? nativeId : aliasToCanonical.get(nativeId);
        const existing = canonicalId ? map.get(canonicalId) : null;
        if (existing?.kind === "hub") {
          existing.data = mergeHubWithNative(existing.rawHubData, parsed, {
            nativeId,
            isRunning: isHubRecordRunning(existing.rawHubData)
          });
          existing.nativeData = parsed;
          aliasToCanonical.set(nativeId, canonicalId);
        } else if (!map.has(nativeId)) {
          map.set(nativeId, { kind: "native", filePath: confined, data: parsed });
        }
      } catch {
        // skip
      }
    }
    return { map, aliasToCanonical };
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const { map } = await scanLocalSessions();
    const q = String(search || "").trim().toLowerCase();
    let list = Array.from(map.values()).map((entry) => entry.data.session);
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

  const getSessionDetail = async (sessionId, { limit = 200 } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const maxLimit = Math.max(1, Number(limit) || 200);
    const { map, aliasToCanonical } = await scanLocalSessions(cleanId);
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    if (!found) {
      const err = new Error(`Claude session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const active = activeSessions.get(found.data.session.id);
    const liveBackgroundMessages = active?.nativeMode && found.nativeData?.messages?.length
      ? found.nativeData.messages : null;
    return {
      session: { ...found.data.session,
        ...nativeFields(found.kind === "native" ? { cliSessionId: found.data.session.id } : found.data),
      },
      messages: (liveBackgroundMessages || found.data.messages || []).slice(-maxLimit),
      artifacts: [],
      canReply: !hasActiveProcForSession(found.data.session.id) && !found.data.backgroundId,
      activeTurnId: active?.turnId || null
    };
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages = [], model, mode, claudeMode, reasoningEffort, title, relayDepth, relayChain, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }
    if (inputImages.length && attachEnabled && !sessionId) {
      throw claudeError("Claude Code background sessions cannot receive images from the Hub. Send them in Claude Code or remove the images.", 415);
    }

    const binPath = await findBinaryOnPath(
      config.claudeBin || process.env.HARNESS_HUB_CLAUDE_BIN || "claude",
      [path.join(home, ".local", "bin"), path.join(home, ".claude", "local")]
    );
    if (!binPath) {
      const err = new Error("Claude Code CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }
    if (inputImages.length && !(await probeInputFormatFlag(binPath))) {
      throw claudeError("This Claude Code version cannot receive images. Update Claude Code or remove the images.", 415);
    }

    const safeMode = resolveSafeMode(claudeMode || mode);
    const cliPermissionMode = await resolveCliPermissionMode(binPath, safeMode);
    const rawEffort = String(reasoningEffort || "").trim().toLowerCase();
    const effort = rawEffort === "auto" || rawEffort === "default" ? "" : rawEffort;
    if (effort && !REASONING_EFFORTS.includes(effort)) throw claudeError("Invalid Claude Code reasoning effort", 400);
    const requestedModel = model ? String(model).trim() : "";
    let sid = sessionId ? safeSessionId(sessionId) : `claude_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    if (sessionId) {
      const { map, aliasToCanonical } = await scanLocalSessions(sid);
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      const found = canonicalId ? map.get(canonicalId) : null;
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
      if (!record?.cliSessionId) throw claudeError("Claude session could not be located for resume", 404);
      if (record.backgroundId) {
        throw claudeError("This conversation is owned by a Claude Code background agent. Continue it with Claude Code Agent view or claude attach.", 409);
      }
    }
    const rawCwd = cwd
      ? String(cwd)
      : record?.session?.cwd
        ? (config.allowedRoots?.length
            ? assertPathUnderRoots(record.session.cwd, config.allowedRoots)
            : record.session.cwd)
        : (config.workspaces?.[0] || process.cwd());
    const resolvedCwd = canonicalizeExistingPath(rawCwd) || rawCwd;
    const resolvedModel = requestedModel || record?.session?.model || "sonnet";
    if (!record) {
      record = {
        session: {
          id: sid,
          harness: "claude",
          title: String(title || cleanPrompt).slice(0, 64),
          preview: cleanPrompt.slice(0, 120),
          cwd: resolvedCwd,
          model: resolvedModel,
          status: "running",
          createdAtMs: now,
          updatedAtMs: now
        },
        messages: []
      };
    } else if (!record.session.cwd) {
      record.session.cwd = resolvedCwd;
    }

    const turnStartMs = Math.max(now, (Number(record.session.updatedAtMs) || 0) + 1);
    const nativeLockId = record.cliSessionId || sid;
    if (activeSessions.has(sid) || activeSessions.has(nativeLockId)) {
      throw claudeError("A Hub turn is already running in this Claude session", 409);
    }
    if (activeProcs.has(activeKey)) throw claudeError("A Claude run already has this ID", 409);
    const entry = { sessionId: sid, turnId,
      child: null, interrupted: false, monitor: new AbortController() };
    const lockedIds = new Set([sid, nativeLockId]);
    for (const id of lockedIds) activeSessions.set(id, entry);
    activeProcs.set(activeKey, entry);
    const bindNativeId = (id) => {
      if (activeSessions.has(id) && activeSessions.get(id) !== entry) {
        throw claudeError("Another Hub run owns this native Claude session", 409);
      }
      record.cliSessionId = id;
      lockedIds.add(id);
      activeSessions.set(id, entry);
    };
    const release = () => {
      for (const id of lockedIds) {
        if (activeSessions.get(id) === entry) activeSessions.delete(id);
      }
      if (activeProcs.get(activeKey) === entry) activeProcs.delete(activeKey);
    };
    if (sessionId && await hasNativeOwner(record.cliSessionId)) {
      release();
      throw claudeError("Open Claude Code owns this session. Continue it in the native client or detach before resuming here.", 409);
    }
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
    record.session.updatedAtMs = turnStartMs;

    let pendingSave = Promise.resolve();
    const persistRecord = () => {
      Object.assign(record.session, nativeFields(record));
      const snapshot = structuredClone(record);
      pendingSave = pendingSave
        .catch(() => {})
        .then(() => saveHubSession(snapshot));
      return pendingSave;
    };

    const announce = () => {
      emit({ type: "turn.started", runId: activeKey, harness: "claude", sessionId: sid, turnId,
        model: resolvedModel, mode: safeMode, ...(effort ? { reasoningEffort: effort } : {}), timestampMs: now });
      emit({ type: "message.created", runId: activeKey, harness: "claude", sessionId: sid, message: { ...userMsg } });
      emit({ type: "message.created", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid, session: record.session });
    };

    const finish = async (status, error = "") => {
      assistantMsg.status = status === "error" ? "error" : "completed";
      if (error) assistantMsg.text = error;
      record.session.status = status === "error" ? "error" : "idle";
      record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
      record.session.preview = toPlainPreview(assistantMsg.text, 140);
      await persistRecord().catch(() => {});
      emit({ type: "message.completed", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid, session: record.session });
      emit({ type: "turn." + status, runId: activeKey, harness: "claude", sessionId: sid, turnId,
        ...(status === "completed" ? { reply: assistantMsg.text } : {}), ...(error ? { error } : {}), timestampMs: Date.now() });
      if (status === "error") {
        throw Object.assign(new Error(error), {
          ...(entry.nativeMode ? { requiresNativeReview: true, nativeSessionId: record.cliSessionId } : {}),
        });
      }
      return { sessionId: sid, turnId, reply: assistantMsg.text };
    };

    if (attachEnabled && !sessionId) {
      entry.nativeMode = true;
      let backgroundId = "";
      let announced = false;
      try {
        const launchArgs = ["--bg", "--permission-mode", cliPermissionMode, "--model", resolvedModel];
        if (effort) launchArgs.push("--effort", effort);
        if (title) launchArgs.push("--name", String(title).slice(0, 64));
        // Background mode owns the conversation; do not generate or replace its UUID.
        const { stdout } = await execCliFile(binPath, [...launchArgs, "--", cleanPrompt], {
          cwd: resolvedCwd, env: buildChildEnv({ relayDepth, relayChain }), timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true,
        }).catch((error) => {
          // execFile errors include argv (and thus the user's prompt) in their message.
          throw claudeError(scrubSecrets(String(error.stderr || "Claude Code could not start a background session").slice(0, 600)), 503);
        });
        backgroundId = /^backgrounded[^\r\n]*?\b([a-f0-9]{8})\s*$/im.exec(stdout)?.[1] || "";
        if (!backgroundId) throw claudeError("Claude Code started without a recognizable attachment ID. Check Claude Code Agent view.", 503);
        entry.stop = () => execCliFile(binPath, ["stop", backgroundId], {
          cwd: resolvedCwd, env: buildChildEnv(), timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true,
        });
        let agent;
        const attachDeadline = Date.now() + 10_000;
        do {
          agent = await findNativeAgent(binPath, resolvedCwd, backgroundId).catch(() => null);
          if (agent || entry.interrupted || entry.detached) break;
          await delay(250);
        } while (Date.now() < attachDeadline);
        if (entry.detached) return { sessionId: sid, turnId, detached: true };
        if (entry.interrupted) return { sessionId: sid, turnId, interrupted: true };
        if (!agent) throw claudeError("Claude Code has not registered this background session. Check Claude Code Agent view.", 503);
        record.backgroundId = backgroundId;
        bindNativeId(agent.sessionId);
        await persistRecord();
        announce();
        announced = true;

        let unknownStates = 0;
        while (!entry.interrupted && !entry.detached) {
          if (agent?.state === "done") {
            const { map } = await scanLocalSessions(agent.sessionId);
            // Read native transcript without rewriting it or confusing another conversation with this one.
            const transcript = map.get(sid)?.nativeData?.messages || [];
            const index = transcript.findIndex((message) => message.role === "user" &&
              message.text === sanitizeMessageText(cleanPrompt, { role: "user" }).trim());
            const turnMessages = index < 0 ? [] : transcript.slice(index + 1);
            const nextPrompt = turnMessages.findIndex((message) => message.role === "user");
            const originalTurn = nextPrompt < 0 ? turnMessages : turnMessages.slice(0, nextPrompt);
            assistantMsg.text = originalTurn.filter((message) => message.role === "assistant")
              .map((message) => message.text).join("\n");
            if (assistantMsg.text) return await finish("completed");
          }
          if (agent?.state === "failed" || agent?.state === "stopped") {
            return await finish("error", "Claude Code background session ended before a response could be confirmed.");
          }
          unknownStates = !agent || agent.state === "done" ? unknownStates + 1 : 0;
          if (unknownStates >= 5) return await finish("error", "Could not verify the Claude Code background response. Check Agent view.");
          // The CLI daemon remains the only writer. During waits, reply in the attached native session.
          await delay(config.claudeNativePollMs || 2500, undefined, { signal: entry.monitor.signal }).catch(() => {});
          if (!entry.interrupted && !entry.detached) {
            agent = await findNativeAgent(binPath, resolvedCwd, backgroundId).catch(() => null);
            if (agent?.sessionId !== record.cliSessionId) agent = null;
          }
        }
        if (entry.detached) return { sessionId: sid, turnId, detached: true };
        return await finish("interrupted");
      } catch (error) {
        error.requiresNativeReview = true;
        if (announced && assistantMsg.status === "running") return await finish("error", error.message);
        throw error;
      } finally {
        release();
      }
    }

    const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", cliPermissionMode];
    if (effort) args.push("--effort", effort);
    if (requestedModel || !record.cliSessionId) {
      if (resolvedModel) args.push("--model", resolvedModel);
    }
    if (record.cliSessionId) args.push("--resume", record.cliSessionId);
    else {
      bindNativeId(crypto.randomUUID());
      args.push("--session-id", record.cliSessionId);
      if (title) args.push("--name", String(title).trim().slice(0, 64));
    }
    let inputLine = "";
    if (inputImages.length) {
      args.push("--input-format", "stream-json");
      const content = cleanPrompt ? [{ type: "text", text: cleanPrompt }] : [];
      for (const { mimeType, data } of inputImages) {
        content.push({ type: "image", source: { type: "base64", media_type: mimeType, data } });
      }
      inputLine = JSON.stringify({
        type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: record.cliSessionId,
      }) + "\n";
    } else {
      args.push("--", cleanPrompt);
    }

    try {
      await persistRecord();
    } catch (error) {
      release();
      throw error;
    }
    announce();

    return new Promise((resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      let settled = false;
      let inputError = false;

      const handleSpawnError = async (err) => {
        if (settled) return;
        settled = true;
        try {
          await finish("error", scrubSecrets(stderrBuf.trim() || err?.message || "Failed to spawn claude CLI"));
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      };

      let child;
      try {
        child = spawnCli(binPath, args, {
          cwd: resolvedCwd,
          env: buildChildEnv({ relayDepth, relayChain }),
          stdio: [inputLine ? "pipe" : "ignore", "pipe", "pipe"],
          windowsHide: true
        });
      } catch (err) {
        void handleSpawnError(err);
        return;
      }
      entry.child = child;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      const handleLine = (line) => {
        if (!line.trim()) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          assistantMsg.text += line + "\n";
          emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
          return;
        }
        if (obj.session_id && typeof obj.session_id === "string") {
          try {
            const capturedId = safeSessionId(obj.session_id.trim());
            if (!sessionId && record.cliSessionId !== capturedId) {
              bindNativeId(capturedId);
              persistRecord().then(() => {
                emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid, session: record.session });
              }).catch(() => {});
            }
          } catch {
            // A malformed CLI identifier cannot be used to bind a conversation.
          }
        }
        if (obj.type === "assistant" && obj.message) {
          const text = extractMessageText(obj.message.content);
          if (text && text !== assistantMsg.text) {
            const sep = assistantMsg.text ? "\n\n" : "";
            const delta = text.startsWith(assistantMsg.text)
              ? text.slice(assistantMsg.text.length)
              : sep + text;
            assistantMsg.text = text.startsWith(assistantMsg.text)
              ? text
              : assistantMsg.text + sep + text;
            if (delta) {
              emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta, text: assistantMsg.text });
            }
          }
        } else if (obj.type === "result" && typeof obj.result === "string" && !assistantMsg.text) {
          assistantMsg.text = obj.result;
          emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: obj.result, text: assistantMsg.text });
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

      if (inputLine) {
        child.stdin.on("error", () => { inputError = true; });
        child.stdin.end(inputLine);
      }

      child.once("close", async (code) => {
        if (settled) return;
        settled = true;
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        try {
          if (entry.interrupted) resolve(await finish("interrupted"));
          else if (code !== 0) {
            await finish("error", scrubSecrets(stderrBuf.trim() || `claude exited with code ${code}`));
          } else if (inputError) {
            await finish("error", "Claude Code stopped before reading the image input.");
          } else resolve(await finish("completed"));
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      });
    });
  };

  const interruptTurn = async ({ runId, sessionId, reason } = {}) => {
    const entry = runId ? activeProcs.get(runId) : activeSessions.get(sessionId);
    if (!entry) return { ok: false };
    if (entry.nativeMode && reason === "shutdown") {
      entry.detached = true;
      entry.monitor.abort();
      return { ok: false, detached: true };
    }
    if (entry.nativeMode) {
      if (!entry.stop) return { ok: false };
      try {
        await entry.stop();
      } catch {
        return { ok: false };
      }
      entry.interrupted = true;
      entry.monitor.abort();
      return { ok: true };
    }
    if (!entry.child) return { ok: false };
    entry.interrupted = true;
    terminateChildProcessTree(entry.child);
    return { ok: true };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    if (activeSessions.has(cleanId)) return { ok: false };
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), [hubStoreDir]);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "claude",
    supportsImageInput: true,
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

