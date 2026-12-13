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

const SAFE_MODES = Object.freeze(["read-only", "sandbox"]);
const MAX_EVENTS_BYTES = 1_500_000;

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
  let updatedAtMs = Math.floor(stat.mtimeMs || Date.now());
  let createdAtMs = Math.floor(stat.birthtimeMs || updatedAtMs);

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
    if (evt.data?.cwd) cwd = String(evt.data.cwd);
    if (evt.data?.model) model = String(evt.data.model);

    if (evt.type === "user.message" && evt.data?.content) {
      const text = sanitizeMessageText(String(evt.data.content), { role: "user" }).trim();
      if (!title) title = text.slice(0, 72);
      messages.push({
        id: evt.id || `u_${messages.length + 1}`,
        role: "user",
        text,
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
      harness: "copilot",
      title: title || `Copilot ${sessionId.slice(0, 12)}`,
      preview: toPlainPreview(last?.text || "", 140),
      cwd: cwd || process.cwd(),
      model,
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
    title,
    preview,
    cwd: nativeIsFresher && nativeSession.cwd ? nativeSession.cwd : (hubSession.cwd || nativeSession.cwd || process.cwd()),
    model: nativeIsFresher && nativeSession.model ? nativeSession.model : (hubSession.model || nativeSession.model || "claude-sonnet-4.5"),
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

export function createCopilotAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const copilotStateDir =
    config.copilotStateDir ||
    path.join(config.copilotHome || process.env.COPILOT_HOME || path.join(home, ".copilot"), "session-state");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".local", "state", "harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "copilot");
  const allowedRoots = [copilotStateDir, hubStoreDir];
  const activeProcs = new Map();

  const resolveSafeMode = (mode) => (SAFE_MODES.includes(mode) ? mode : "sandbox");

  const hasActiveProcForSession = (sessionId) => {
    for (const entry of activeProcs.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  };
  const isHubRecordRunning = (hubRecord) =>
    hubRecord?.session?.status === "running" || hasActiveProcForSession(hubRecord?.session?.id);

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
      safeModes: [...SAFE_MODES],
      defaultMode: "sandbox",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "copilot"
    };
  };

  const listModels = async () => OFFICIAL_COPILOT_MODELS.map((m) => ({ ...m }));

  const saveHubSession = async (record) => {
    const cleanId = safeSessionId(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, filePath);
  };

  const readNativeSessionById = async (nativeId) => {
    try {
      const sid = safeSessionId(nativeId);
      const eventsPath = assertPathUnderRoots(path.join(copilotStateDir, sid, "events.jsonl"), allowedRoots);
      const stat = await fs.stat(eventsPath);
      const text = await readBoundedText(eventsPath);
      return { sid, eventsPath, data: parseCopilotEvents(text, sid, stat) };
    } catch {
      return null;
    }
  };

  const scanLocalSessions = async () => {
    const map = new Map();
    const aliasToCanonical = new Map();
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
              nativeMatched: false,
              nativeSynced: false
            });
            if (typeof parsed.cliSessionId === "string" && parsed.cliSessionId.trim()) {
              aliasToCanonical.set(parsed.cliSessionId.trim(), canonicalId);
            }
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    try {
      const dirs = await fs.readdir(copilotStateDir, { withFileTypes: true });
      const candidates = [];
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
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
          const parsed = parseCopilotEvents(text, sid, stat);
          const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
          const existing = canonicalId ? map.get(canonicalId) : null;
          if (existing?.kind === "hub") {
            const merged = mergeHubWithNative(existing.rawHubData, parsed, {
              nativeId: sid,
              isRunning: isHubRecordRunning(existing.rawHubData)
            });
            existing.data = merged.record;
            existing.nativeMatched = true;
            existing.nativeSynced = merged.syncedFromNative;
            aliasToCanonical.set(sid, canonicalId);
          } else if (!map.has(sid)) {
            map.set(sid, { kind: "native", filePath: eventsPath, data: parsed });
          }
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
    let found = canonicalId ? map.get(canonicalId) : null;
    if (found?.kind === "hub" && !found.nativeMatched) {
      const lookupNativeId = found.data.cliSessionId || found.data.session.id;
      const directNative = await readNativeSessionById(lookupNativeId);
      if (directNative) {
        const merged = mergeHubWithNative(found.rawHubData, directNative.data, {
          nativeId: directNative.sid,
          isRunning: isHubRecordRunning(found.rawHubData)
        });
        found.data = merged.record;
        found.nativeMatched = true;
        found.nativeSynced = merged.syncedFromNative;
      }
    } else if (!found) {
      const directNative = await readNativeSessionById(cleanId);
      if (directNative) {
        found = { kind: "native", filePath: directNative.eventsPath, data: directNative.data };
      }
    }
    if (!found) {
      const err = new Error(`Copilot session not found: ${cleanId}`);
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
      config.copilotBin || process.env.HARNESS_HUB_COPILOT_BIN || "copilot",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      const err = new Error("Official GitHub Copilot CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }

    const safeMode = resolveSafeMode(mode);
    const requestedModel = model ? String(model).trim() : "";
    const resolvedCwd = cwd ? String(cwd) : process.cwd();
    let sid = sessionId ? safeSessionId(sessionId) : `copilot_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    if (sessionId) {
      const { map, aliasToCanonical } = await scanLocalSessions();
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      let found = canonicalId ? map.get(canonicalId) : null;
      if (found?.kind === "hub" && !found.nativeMatched) {
        const lookupNativeId = found.data.cliSessionId || found.data.session.id;
        const directNative = await readNativeSessionById(lookupNativeId);
        if (directNative) {
          const merged = mergeHubWithNative(found.rawHubData, directNative.data, {
            nativeId: directNative.sid,
            isRunning: isHubRecordRunning(found.rawHubData)
          });
          found.data = merged.record;
          found.nativeMatched = true;
          found.nativeSynced = merged.syncedFromNative;
        }
      } else if (!found) {
        const directNative = await readNativeSessionById(sid);
        if (directNative) {
          found = { kind: "native", filePath: directNative.eventsPath, data: directNative.data };
        }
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
    }
    const resolvedModel = requestedModel || record?.session?.model || "claude-sonnet-4.5";
    if (!record) {
      record = {
        session: {
          id: sid,
          harness: "copilot",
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

    emit({ type: "turn.started", runId: activeKey, harness: "copilot", sessionId: sid, turnId, model: resolvedModel, mode: safeMode, timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });

    const args = ["-p", cleanPrompt, "--output-format", "json", "--stream", "on"];
    if (requestedModel || !record.cliSessionId) {
      if (resolvedModel) args.push("--model", resolvedModel);
    }
    if (record.cliSessionId) args.push(`--resume=${record.cliSessionId}`);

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
          emit({ type: "message.delta", runId: activeKey, harness: "copilot", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
          return;
        }
        const capturedId =
          (typeof obj?.sessionId === "string" && obj.sessionId.trim()) ||
          (typeof obj?.session_id === "string" && obj.session_id.trim()) ||
          (typeof obj?.data?.sessionId === "string" && obj.data.sessionId.trim()) ||
          "";
        if (capturedId && record.cliSessionId !== capturedId) {
          record.cliSessionId = capturedId;
          persistRecord().catch(() => {});
        }
        const delta = obj?.delta || obj?.data?.deltaContent || obj?.data?.content || obj?.text || "";
        if (typeof delta === "string" && delta) {
          assistantMsg.text += delta;
          emit({ type: "message.delta", runId: activeKey, harness: "copilot", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta, text: assistantMsg.text });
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
        const safeErr = scrubSecrets(err?.message || "Failed to spawn official copilot CLI");
        assistantMsg.status = "error";
        record.session.status = "error";
        await persistRecord().catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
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
          emit({ type: "message.completed", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "copilot", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        if (code !== 0 && !assistantMsg.text) {
          const safeErr = scrubSecrets(stderrBuf.trim() || `copilot exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await persistRecord().catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
        record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await persistRecord().catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "copilot", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "copilot", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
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
    id: "copilot",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

