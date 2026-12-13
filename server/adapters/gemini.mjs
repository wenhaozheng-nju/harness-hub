import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import {
  assertPathUnderRoots,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["read-only", "sandbox"]);
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

const OFFICIAL_GEMINI_MODELS = Object.freeze([
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "google", default: true },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", provider: "google" },
  { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash", provider: "google" }
]);

function sanitizeSessionSummary(session) {
  if (!session || typeof session !== "object") return session;
  const cleanTitle = toPlainPreview(scrubSecrets(String(session.title || "")), 80) || String(session.id || "Gemini");
  const cleanPreview = toPlainPreview(scrubSecrets(String(session.preview || "")), 140);
  return { ...session, title: cleanTitle, preview: cleanPreview };
}

function sanitizeStoredMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    const role = m?.role || "assistant";
    const rawText = scrubSecrets(String(m?.text || ""));
    return {
      ...m,
      text: m?.status === "error" ? rawText : sanitizeMessageText(rawText, { role })
    };
  });
}

export function createGeminiAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".local", "state", "harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "gemini");
  const allowedRoots = [hubStoreDir];
  const activeRuns = new Map();

  const getApiKey = () => String(config.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
  const resolveSafeMode = (mode) => (SAFE_MODES.includes(mode) ? mode : "sandbox");

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "gemini") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    const hasKey = Boolean(getApiKey());
    return {
      id: "gemini",
      name: "Gemini CLI & API",
      category: info?.category || (hasKey ? "api" : "cli"),
      available: Boolean(info?.available || hasKey),
      running: Boolean(info?.running || hasKey),
      remote: false,
      safeModes: [...SAFE_MODES],
      defaultMode: "sandbox",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "gemini"
    };
  };

  const listModels = async () => OFFICIAL_GEMINI_MODELS.map((m) => ({ ...m }));

  const loadSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  };

  const saveSession = async (record) => {
    const cleanId = safeSessionId(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, filePath);
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const list = [];
    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) list.push(sanitizeSessionSummary(parsed.session));
        } catch {
          // skip
        }
      }
    } catch {
      // empty store
    }
    const q = String(search || "").trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.preview.toLowerCase().includes(q) ||
            s.cwd.toLowerCase().includes(q)
        )
      : list;
    filtered.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return filtered.slice(0, Math.max(1, Number(limit) || 80));
  };

  const getSessionDetail = async (sessionId, { limit = 200 } = {}) => {
    const cleanId = safeSessionId(sessionId);
    try {
      const rec = await loadSession(cleanId);
      return {
        session: sanitizeSessionSummary(rec.session),
        messages: sanitizeStoredMessages((rec.messages || []).slice(-Math.max(1, Number(limit) || 200))),
        artifacts: [],
        canReply: true,
        activeTurnId: null
      };
    } catch {
      const err = new Error(`Gemini session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
  };

  const runViaOfficialApi = async ({ apiKey, record, assistantMsg, activeKey, sid, turnId, model, emit }) => {
    const controller = new AbortController();
    activeRuns.set(activeKey, { type: "api", controller, sessionId: sid });

    const safeModel = encodeURIComponent(model.replace(/^models\//, ""));
    const url = `${GEMINI_API_BASE}/models/${safeModel}:streamGenerateContent?alt=sse`;

    const contents = record.messages
      .filter((m) => (m.role === "user" || m.role === "assistant") && m.id !== assistantMsg.id && m.text)
      .slice(-24)
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.text }]
      }));

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({ contents }),
        signal: controller.signal
      });

      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => "");
        throw new Error(scrubSecrets(`Gemini API returned HTTP ${res.status}: ${errBody.slice(0, 300)}`));
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const parsed = JSON.parse(payload);
            const parts = parsed?.candidates?.[0]?.content?.parts || [];
            for (const part of parts) {
              if (typeof part?.text === "string" && part.text) {
                assistantMsg.text += part.text;
                emit({
                  type: "message.delta",
                  runId: activeKey,
                  harness: "gemini",
                  sessionId: sid,
                  messageId: assistantMsg.id,
                  role: "assistant",
                  delta: part.text,
                  text: assistantMsg.text
                });
              }
            }
          } catch {
            // ignore non-JSON SSE lines
          }
        }
      }

      assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
      assistantMsg.status = "completed";
      record.session.status = "idle";
      record.session.updatedAtMs = Date.now();
      record.session.preview = toPlainPreview(assistantMsg.text, 140);
      await saveSession(record).catch(() => {});
      emit({ type: "message.completed", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", harness: "gemini", sessionId: sid, session: record.session });
      emit({ type: "turn.completed", runId: activeKey, harness: "gemini", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
      return { sessionId: sid, turnId, reply: assistantMsg.text };
    } catch (err) {
      if (controller.signal.aborted) {
        assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Date.now();
        if (assistantMsg.text) record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await saveSession(record).catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "turn.interrupted", runId: activeKey, harness: "gemini", sessionId: sid, turnId, timestampMs: Date.now() });
        return { sessionId: sid, turnId, reply: assistantMsg.text };
      }
      const safeErr = scrubSecrets(err?.message || "Gemini API request failed");
      assistantMsg.status = "error";
      assistantMsg.text = safeErr;
      record.session.status = "error";
      await saveSession(record).catch(() => {});
      emit({ type: "turn.error", runId: activeKey, harness: "gemini", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
      throw new Error(safeErr);
    } finally {
      activeRuns.delete(activeKey);
    }
  };

  const runViaOfficialCli = async ({ binPath, record, assistantMsg, activeKey, sid, turnId, model, cwd, prompt, emit }) => {
    const args = ["--sandbox", "-p", prompt];
    if (model) args.unshift("-m", model);

    return new Promise((resolve, reject) => {
      const child = spawn(binPath, args, {
        cwd,
        env: sanitizeChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      activeRuns.set(activeKey, { type: "cli", child, sessionId: sid, interrupted: false });

      let stderrBuf = "";
      child.stdout.on("data", (chunk) => {
        const delta = chunk.toString("utf8");
        if (!delta) return;
        assistantMsg.text += delta;
        emit({
          type: "message.delta",
          runId: activeKey,
          harness: "gemini",
          sessionId: sid,
          messageId: assistantMsg.id,
          role: "assistant",
          delta,
          text: assistantMsg.text
        });
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
      });

      child.on("error", async (err) => {
        activeRuns.delete(activeKey);
        const safeErr = scrubSecrets(err?.message || "Failed to spawn official gemini CLI");
        assistantMsg.status = "error";
        record.session.status = "error";
        await saveSession(record).catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "gemini", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      });

      child.on("close", async (code) => {
        const entry = activeRuns.get(activeKey);
        activeRuns.delete(activeKey);

        if (entry?.interrupted) {
          assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Date.now();
          if (assistantMsg.text) record.session.preview = toPlainPreview(assistantMsg.text, 140);
          await saveSession(record).catch(() => {});
          emit({ type: "message.completed", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "gemini", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        if (code !== 0 && !assistantMsg.text) {
          const safeErr = scrubSecrets(stderrBuf.trim() || `gemini CLI exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await saveSession(record).catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "gemini", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Date.now();
        record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await saveSession(record).catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "gemini", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "gemini", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
        resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
      });
    });
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, model, mode, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const apiKey = getApiKey();
    const binPath = await findBinaryOnPath(
      config.geminiBin || process.env.HARNESS_HUB_GEMINI_BIN || "gemini",
      [path.join(home, ".local", "bin")]
    );
    if (!apiKey && !binPath) {
      const err = new Error("Install official gemini CLI or set GEMINI_API_KEY to use Gemini");
      err.statusCode = 503;
      throw err;
    }

    const safeMode = resolveSafeMode(mode);
    const resolvedModel = model ? String(model).trim() : "gemini-2.5-pro";
    const resolvedCwd = cwd ? String(cwd) : process.cwd();
    const sid = sessionId ? safeSessionId(sessionId) : `gemini_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    try {
      record = await loadSession(sid);
    } catch {
      record = {
        session: {
          id: sid,
          harness: "gemini",
          title: toPlainPreview(cleanPrompt, 64) || cleanPrompt.slice(0, 64),
          preview: toPlainPreview(cleanPrompt, 120) || cleanPrompt.slice(0, 120),
          cwd: resolvedCwd,
          model: resolvedModel,
          status: "running",
          createdAtMs: now,
          updatedAtMs: now
        },
        messages: []
      };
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
    record.session.updatedAtMs = now;

    emit({ type: "turn.started", runId: activeKey, harness: "gemini", sessionId: sid, turnId, model: resolvedModel, mode: safeMode, timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });

    if (apiKey) {
      return runViaOfficialApi({ apiKey, record, assistantMsg, activeKey, sid, turnId, model: resolvedModel, emit });
    }
    return runViaOfficialCli({
      binPath,
      record,
      assistantMsg,
      activeKey,
      sid,
      turnId,
      model: resolvedModel,
      cwd: resolvedCwd,
      prompt: cleanPrompt,
      emit
    });
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeRuns.entries()) {
      if ((runId && key === runId) || (sessionId && entry.sessionId === sessionId)) {
        if (entry.type === "api") {
          entry.controller.abort();
        } else {
          entry.interrupted = true;
          try {
            entry.child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "gemini",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

