import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertPathUnderRoots,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["plan", "default", "acceptEdits"]);
const MAX_JSONL_BYTES = 1_500_000;
const MAX_SCANNED_FILES = 60;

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
  let sessionId = path.basename(fileInfo.path, ".jsonl");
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
    if (obj.sessionId) sessionId = String(obj.sessionId);
    if (obj.cwd) cwd = String(obj.cwd);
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

export function createClaudeAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const claudeProjectsDir =
    config.claudeProjectsDir || path.join(config.claudeHome || path.join(home, ".claude"), "projects");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".local", "state", "harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "claude");
  const allowedRoots = [claudeProjectsDir, hubStoreDir];
  const activeProcs = new Map();

  const resolveSafeMode = (mode) => (SAFE_MODES.includes(mode) ? mode : "default");

  const hasActiveProcForSession = (sessionId) => {
    for (const entry of activeProcs.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  };
  const isHubRecordRunning = (hubRecord) =>
    hubRecord?.session?.status === "running" || hasActiveProcForSession(hubRecord?.session?.id);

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
      safeModes: [...SAFE_MODES],
      defaultMode: "default",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "claude"
    };
  };

  const listModels = async () => PUBLIC_CLAUDE_MODELS.map((m) => ({ ...m }));

  const saveHubSession = async (record) => {
    const cleanId = safeSessionId(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, filePath);
  };

  const scanLocalSessions = async () => {
    const map = new Map();
    const aliasToCanonical = new Map();
    const seenNativeIds = new Set();

    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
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
              nativeSynced: false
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

    const foundFiles = [];
    try {
      const projectDirs = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
      for (const dir of projectDirs) {
        if (!dir.isDirectory()) continue;
        const projPath = path.join(claudeProjectsDir, dir.name);
        try {
          const entries = await fs.readdir(projPath, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isFile() && entry.name.endsWith(".jsonl")) {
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

    foundFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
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
          const merged = mergeHubWithNative(existing.rawHubData, parsed, {
            nativeId,
            isRunning: isHubRecordRunning(existing.rawHubData)
          });
          existing.data = merged.record;
          existing.nativeSynced = merged.syncedFromNative;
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
    const { map, aliasToCanonical } = await scanLocalSessions();
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    if (!found) {
      const err = new Error(`Claude session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    if (
      found.kind === "hub" &&
      found.nativeSynced &&
      !isHubRecordRunning(found.rawHubData) &&
      !hasActiveProcForSession(found.data.session.id)
    ) {
      await saveHubSession(found.data).catch(() => {});
    }
    return {
      session: found.data.session,
      messages: (found.data.messages || []).slice(-maxLimit),
      artifacts: [],
      canReply: true,
      activeTurnId: null
    };
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, model, mode, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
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

    const safeMode = resolveSafeMode(mode);
    const requestedModel = model ? String(model).trim() : "";
    const resolvedCwd = cwd ? String(cwd) : process.cwd();
    let sid = sessionId ? safeSessionId(sessionId) : `claude_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    if (sessionId) {
      const { map, aliasToCanonical } = await scanLocalSessions();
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
    }
    const resolvedModel = requestedModel || record?.session?.model || "sonnet";
    if (!record) {
      record = {
        session: {
          id: sid,
          harness: "claude",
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
    record.session.updatedAtMs = turnStartMs;

    emit({ type: "turn.started", runId: activeKey, harness: "claude", sessionId: sid, turnId, model: resolvedModel, mode: safeMode, timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "claude", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });

    const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", safeMode];
    if (requestedModel || !record.cliSessionId) {
      if (resolvedModel) args.push("--model", resolvedModel);
    }
    if (record.cliSessionId) args.push("--resume", record.cliSessionId);
    args.push("--", cleanPrompt);

    let pendingSave = Promise.resolve();
    const persistRecord = () => {
      const snapshot = structuredClone(record);
      pendingSave = pendingSave
        .catch(() => {})
        .then(() => saveHubSession(snapshot));
      return pendingSave;
    };

    return new Promise((resolve, reject) => {
      const child = spawn(binPath, args, {
        cwd: resolvedCwd,
        env: sanitizeChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      activeProcs.set(activeKey, { child, sessionId: sid, interrupted: false });

      let stdoutBuf = "";
      let stderrBuf = "";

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
          const capturedId = obj.session_id.trim();
          if (capturedId && record.cliSessionId !== capturedId) {
            record.cliSessionId = capturedId;
            persistRecord().catch(() => {});
          }
        }
        if (obj.type === "assistant" && obj.message) {
          const text = extractMessageText(obj.message.content);
          if (text && text !== assistantMsg.text) {
            const delta = text.startsWith(assistantMsg.text) ? text.slice(assistantMsg.text.length) : text;
            assistantMsg.text = text.startsWith(assistantMsg.text) ? text : (assistantMsg.text + text);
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
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || "";
        for (const line of lines) handleLine(line);
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
      });

      child.on("error", async (err) => {
        activeProcs.delete(activeKey);
        const safeErr = scrubSecrets(err?.message || "Failed to spawn claude CLI");
        assistantMsg.status = "error";
        record.session.status = "error";
        await persistRecord().catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "claude", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      });

      child.on("close", async (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        const entry = activeProcs.get(activeKey);
        activeProcs.delete(activeKey);

        if (entry?.interrupted) {
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
          await persistRecord().catch(() => {});
          emit({ type: "message.completed", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "claude", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        if (code !== 0 && !assistantMsg.text) {
          const safeErr = scrubSecrets(stderrBuf.trim() || `claude exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await persistRecord().catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "claude", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
        record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await persistRecord().catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "claude", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "claude", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
        resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
      });
    });
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeProcs.entries()) {
      if ((runId && key === runId) || (sessionId && entry.sessionId === sessionId)) {
        entry.interrupted = true;
        try {
          entry.child.kill("SIGTERM");
        } catch {
          // ignore
        }
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), [hubStoreDir]);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "claude",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

