import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeOllamaBaseUrl, writeFileAtomic } from "../lib/platform.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import {
  assertLoopbackUrl,
  assertPathUnderRoots,
  safeSessionFilename,
  safeSessionId,
  scrubSecrets
} from "../lib/security.mjs";

const SAFE_MODES = Object.freeze(["chat"]);

function sanitizeSessionSummary(session) {
  if (!session || typeof session !== "object") return session;
  const cleanTitle = toPlainPreview(scrubSecrets(String(session.title || "")), 80) || String(session.id || "Ollama");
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

export function createOllamaAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "ollama");
  const allowedRoots = [hubStoreDir];
  const activeRuns = new Map();
  const activeSessions = new Set();

  const resolveEndpoint = () => {
    const explicitOllama = String(config.ollamaUrl || process.env.OLLAMA_HOST || "").trim();
    if (explicitOllama) {
      return { kind: "ollama", baseUrl: normalizeOllamaBaseUrl(explicitOllama) };
    }
    const openaiBase = (config.openaiBaseUrl || process.env.OPENAI_BASE_URL || "").trim();
    if (openaiBase) {
      const parsed = new URL(openaiBase);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Invalid OPENAI_BASE_URL protocol");
      }
      return {
        kind: "openai",
        baseUrl: parsed.toString().replace(/\/+$/, ""),
        apiKey: String(config.openaiApiKey || process.env.OPENAI_API_KEY || "").trim()
      };
    }
    const loopback = assertLoopbackUrl("http://127.0.0.1:11434");
    return { kind: "ollama", baseUrl: loopback.toString().replace(/\/+$/, "") };
  };

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "ollama") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "ollama",
      name: info?.name || "Ollama Local Models",
      category: info?.category || "api",
      available: Boolean(info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: [...SAFE_MODES],
      defaultMode: "chat",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "ollama"
    };
  };

  const modelsInFlight = new Map();

  const listModels = async () => {
    const ep = resolveEndpoint();
    const flightKey = `${ep.kind}|${ep.baseUrl}|${ep.apiKey ? "1" : "0"}`;
    const existing = modelsInFlight.get(flightKey);
    if (existing) return existing;
    const task = (async () => {
      try {
        if (ep.kind === "ollama") {
          const res = await fetch(`${ep.baseUrl}/api/tags`, {
            signal: AbortSignal.timeout(1000)
          });
          if (!res.ok) return [];
          const data = await res.json();
          const models = Array.isArray(data?.models) ? data.models : [];
          return models
            .map((m, idx) => ({
              id: String(m?.name || m?.model || ""),
              label: String(m?.name || m?.model || ""),
              provider: "ollama",
              ...(idx === 0 ? { default: true } : {})
            }))
            .filter((m) => m.id);
        }

        const headers = {};
        if (ep.apiKey) headers.Authorization = `Bearer ${ep.apiKey}`;
        const res = await fetch(`${ep.baseUrl}/models`, {
          headers,
          signal: AbortSignal.timeout(1000)
        });
        if (!res.ok) return [];
        const data = await res.json();
        const models = Array.isArray(data?.data) ? data.data : [];
        return models
          .slice(0, 40)
          .map((m, idx) => ({
            id: String(m?.id || ""),
            label: String(m?.id || ""),
            provider: "openai-compatible",
            ...(idx === 0 ? { default: true } : {})
          }))
          .filter((m) => m.id);
      } catch {
        const discovered = getDiscovered();
        return (discovered?.models || []).map((id, idx) => ({
          id,
          label: id,
          provider: "ollama",
          ...(idx === 0 ? { default: true } : {})
        }));
      }
    })().finally(() => {
      if (modelsInFlight.get(flightKey) === task) {
        modelsInFlight.delete(flightKey);
      }
    });
    modelsInFlight.set(flightKey, task);
    return task;
  };

  const loadSession = async (sessionId) => {
    const cleanFile = safeSessionFilename(sessionId);
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  };

  const saveSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const list = [];
    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!/\.json$/i.test(file)) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) list.push(sanitizeSessionSummary(parsed.session));
        } catch {
          // skip
        }
      }
    } catch {
      // empty
    }
    const q = String(search || "").trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.preview.toLowerCase().includes(q) ||
            s.model.toLowerCase().includes(q)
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
      const err = new Error(`Ollama session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, model, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const ep = resolveEndpoint();
    const sid = sessionId ? safeSessionId(sessionId) : `ollama_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    if (activeSessions.has(sid)) {
      const err = new Error("Ollama session already has an active turn");
      err.statusCode = 409;
      throw err;
    }
    activeSessions.add(sid);
    try {
    const now = Date.now();

    let existing = null;
    try {
      existing = await loadSession(sid);
    } catch {
      existing = null;
    }

    let resolvedModel = model ? String(model).trim() : String(existing?.session?.model || "").trim();
    if (!resolvedModel) {
      const availableModels = await listModels();
      resolvedModel = availableModels[0]?.id || "";
    }
    if (!resolvedModel) {
      const err = new Error("No local Ollama/OpenAI-compatible model found. Pull a model (e.g. ollama pull llama3.2) first.");
      err.statusCode = 503;
      throw err;
    }

    const record = existing || {
      session: {
        id: sid,
        harness: "ollama",
        title: toPlainPreview(cleanPrompt, 64) || cleanPrompt.slice(0, 64),
        preview: toPlainPreview(cleanPrompt, 120) || cleanPrompt.slice(0, 120),
        cwd: cwd ? String(cwd) : (config.workspaces?.[0] || process.cwd()),
        model: resolvedModel,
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
    record.messages.push(userMsg, assistantMsg);
    record.session.status = "running";
    record.session.model = resolvedModel;
    record.session.updatedAtMs = now;

    emit({ type: "turn.started", runId: activeKey, harness: "ollama", sessionId: sid, turnId, model: resolvedModel, mode: "chat", timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "ollama", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "ollama", sessionId: sid, message: { ...assistantMsg } });

    const controller = new AbortController();
    activeRuns.set(activeKey, { controller, sessionId: sid });

    const history = record.messages
      .filter((m) => (m.role === "user" || m.role === "assistant") && m.id !== assistantMsg.id && m.text)
      .slice(-24)
      .map((m) => ({ role: m.role, content: m.text }));

    try {
      const isOllama = ep.kind === "ollama";
      const url = isOllama ? `${ep.baseUrl}/api/chat` : `${ep.baseUrl}/chat/completions`;
      const headers = { "Content-Type": "application/json" };
      if (!isOllama && ep.apiKey) headers.Authorization = `Bearer ${ep.apiKey}`;

      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: resolvedModel,
          messages: history,
          stream: true
        }),
        signal: controller.signal
      });

      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => "");
        throw new Error(scrubSecrets(`Local model API returned HTTP ${res.status}: ${body.slice(0, 240)}`));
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

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          const payload = isOllama ? line : (line.startsWith("data:") ? line.slice(5).trim() : "");
          if (!payload || payload === "[DONE]") continue;
          try {
            const parsed = JSON.parse(payload);
            const delta = isOllama
              ? (parsed?.message?.content || parsed?.response || "")
              : (parsed?.choices?.[0]?.delta?.content || "");
            if (delta) {
              assistantMsg.text += delta;
              emit({
                type: "message.delta",
                runId: activeKey,
                harness: "ollama",
                sessionId: sid,
                messageId: assistantMsg.id,
                role: "assistant",
                delta,
                text: assistantMsg.text
              });
            }
          } catch {
            // ignore non-JSON chunk
          }
        }
      }

      assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
      assistantMsg.status = "completed";
      record.session.status = "idle";
      record.session.updatedAtMs = Date.now();
      record.session.preview = toPlainPreview(assistantMsg.text, 140);
      await saveSession(record).catch(() => {});
      emit({ type: "message.completed", runId: activeKey, harness: "ollama", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", harness: "ollama", sessionId: sid, session: record.session });
      emit({ type: "turn.completed", runId: activeKey, harness: "ollama", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
      return { sessionId: sid, turnId, reply: assistantMsg.text };
    } catch (err) {
      if (controller.signal.aborted) {
        assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Date.now();
        if (assistantMsg.text) record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await saveSession(record).catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "ollama", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "turn.interrupted", runId: activeKey, harness: "ollama", sessionId: sid, turnId, timestampMs: Date.now() });
        return { sessionId: sid, turnId, reply: assistantMsg.text };
      }
      const safeErr = scrubSecrets(err?.message || "Local model turn failed");
      assistantMsg.status = "error";
      assistantMsg.text = safeErr;
      record.session.status = "error";
      await saveSession(record).catch(() => {});
      emit({ type: "turn.error", runId: activeKey, harness: "ollama", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
      throw new Error(safeErr);
    } finally {
      activeRuns.delete(activeKey);
    }
    } finally {
      activeSessions.delete(sid);
    }
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeRuns.entries()) {
      if ((runId && key === runId) || (sessionId && entry.sessionId === sessionId)) {
        entry.controller.abort();
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    if (activeSessions.has(cleanId)) {
      const err = new Error("Stop the active Ollama turn before deleting its session");
      err.statusCode = 409;
      throw err;
    }
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "ollama",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

