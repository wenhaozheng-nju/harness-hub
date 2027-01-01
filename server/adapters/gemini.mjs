import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  canonicalizeExistingPath,
  samePath,
  spawnCli,
  stripWinVerbatimPrefix,
  terminateChildProcessTree,
  writeFileAtomic
} from "../lib/platform.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import {
  assertPathUnderRoots,
  safeSessionFilename,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { createCliHelpProbe } from "../lib/native-cli-capabilities.mjs";
import { findBinaryOnPath, probeGemini, resetGeminiProbeCacheForTests } from "../discovery/local.mjs";

export { probeGemini, resetGeminiProbeCacheForTests };

const SAFE_MODES = Object.freeze(["read-only", "sandbox"]);
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const NATIVE_SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CLI_INIT_TIMEOUT_MS = 30_000;

function sessionError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function advertisesPlanApprovalMode(helpText) {
  const approvalMode = helpText.split(/\r?\n(?=[ \t]*-{1,2}[\w?])/).find(
    (option) => /^[ \t]*(?:-\w,[ \t]+)?--approval-mode(?=[= \t\r\n]|$)/.test(option)
  );
  const choices = approvalMode?.match(/\[choices:\s*([^\]]+)\]/i)?.[1];
  return Boolean(choices?.split(",").some((choice) => /^(?:plan|"plan"|'plan')$/.test(choice.trim())));
}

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
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "gemini");
  const allowedRoots = [hubStoreDir];
  const activeRuns = new Map();
  const activeSessions = new Map();
  const probeHelp = createCliHelpProbe([]);
  const effectivePlatform = config.platform || process.platform;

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
          if (parsed?.session?.id && !activeSessions.get(parsed.session.id)?.record) {
            list.push(sanitizeSessionSummary(parsed.session));
          }
        } catch {
          // skip
        }
      }
    } catch {
      // empty store
    }
    for (const run of activeSessions.values()) {
      if (run.record) list.push(sanitizeSessionSummary(run.record.session));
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
    const run = activeSessions.get(cleanId);
    try {
      const rec = run?.record || await loadSession(cleanId);
      return {
        session: sanitizeSessionSummary(rec.session),
        messages: sanitizeStoredMessages((rec.messages || []).slice(-Math.max(1, Number(limit) || 200))),
        artifacts: [],
        canReply: true,
        activeTurnId: run?.record ? run.turnId : null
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

  const runViaOfficialCli = async ({
    binPath, record, assistantMsg, activeKey, sid, turnId, model, safeMode, cwd, prompt, relayDepth, relayChain, emit, onStarted,
  }) => {
    const expectedId = record.session.nativeSessionId;
    const requiresSandbox = safeMode === "sandbox" || safeMode === "read-only";
    if (requiresSandbox && effectivePlatform === "win32") {
      if (safeMode === "read-only" || config.geminiAllowUnsandboxedWin !== true) {
        throw sessionError(
          "Gemini CLI sandbox/read-only isolation is unavailable on Windows. Use Gemini API (GEMINI_API_KEY) or a sandboxed POSIX host.",
          403
        );
      }
    }
    const args = ["--output-format", "stream-json", "-m", model, "-p", prompt];
    if (safeMode === "read-only") {
      if (!advertisesPlanApprovalMode(await probeHelp(binPath))) {
        throw sessionError("Gemini CLI read-only mode requires verifiable --approval-mode plan support.", 403);
      }
      args.unshift("--approval-mode", "plan");
    }
    if (requiresSandbox && effectivePlatform !== "win32") {
      args.unshift("--sandbox");
    }
    if (expectedId) args.unshift("--resume", expectedId);

    let child;
    try {
      const geminiEnvExtra = {};
      const gKey = config.geminiApiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
      if (gKey) geminiEnvExtra.GEMINI_API_KEY = String(gKey);
      if (relayDepth !== undefined) geminiEnvExtra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
      if (relayChain !== undefined) {
        geminiEnvExtra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
          ? relayChain.join(",")
          : String(relayChain);
      }
      child = spawnCli(binPath, args, {
        cwd,
        env: sanitizeChildEnv(geminiEnvExtra),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (err) {
      throw sessionError(scrubSecrets(err?.message || "Failed to spawn official gemini CLI"), 502);
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const run = { type: "cli", child, sessionId: sid, interrupted: false };
    activeRuns.set(activeKey, run);

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 16_384) stderrBuf += String(chunk).slice(0, 16_384 - stderrBuf.length);
    });
    let processError;
    const closed = new Promise((resolve) => {
      child.once("close", resolve);
      child.once("error", (err) => {
        processError = err;
        resolve(null);
      });
    });
    let nativeBound = false;
    let initTimedOut = false;
    let result;
    const initTimer = setTimeout(() => {
      initTimedOut = true;
      terminateChildProcessTree(child);
    }, CLI_INIT_TIMEOUT_MS);
    initTimer.unref();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

    try {
      for await (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event?.type === "init" && !nativeBound && !run.interrupted) {
          const nativeId = event.session_id;
          if (!NATIVE_SESSION_ID.test(nativeId || "")) {
            throw sessionError("Gemini CLI returned an invalid session identifier.", 502);
          }
          if (expectedId && expectedId !== nativeId) {
            throw sessionError("Gemini CLI did not resume the requested native session.", 409);
          }
          clearTimeout(initTimer);
          Object.assign(record.session, {
            nativeSessionId: nativeId,
            nativeClient: "gemini-cli",
            nativeResumeMode: "after-turn",
          });
          await saveSession(record);
          nativeBound = true;
          onStarted();
        } else if (nativeBound && !run.interrupted &&
          event?.type === "message" && event.role === "assistant" && typeof event.content === "string") {
          assistantMsg.text = event.delta === true ? assistantMsg.text + event.content : event.content;
          emit({
            type: "message.delta",
            runId: activeKey,
            harness: "gemini",
            sessionId: sid,
            messageId: assistantMsg.id,
            role: "assistant",
            ...(event.delta === true ? { delta: event.content } : {}),
            text: assistantMsg.text,
          });
        } else if (event?.type === "result") {
          result = event;
        }
      }

      const code = await closed;
      if (!nativeBound) {
        if (run.interrupted) throw sessionError("Gemini CLI was stopped before the session opened.", 409);
        if (initTimedOut) throw sessionError("Gemini CLI did not identify a session before the startup deadline.", 504);
        const reason = processError?.message || result?.error?.message || stderrBuf.trim() ||
          "Gemini CLI did not report a native session ID. Verify that your CLI supports stream-json.";
        throw sessionError(scrubSecrets(String(reason).slice(0, 1000)), 502);
      }
      if (!run.interrupted && (code !== 0 || processError || result?.status !== "success")) {
        const reason = result?.error?.message || processError?.message || stderrBuf.trim() ||
          "Gemini CLI exited without a successful result.";
        throw sessionError(scrubSecrets(String(reason).slice(0, 1000)), 502);
      }

      assistantMsg.text = sanitizeMessageText(scrubSecrets(assistantMsg.text), { role: "assistant" });
      assistantMsg.status = run.interrupted ? "interrupted" : "completed";
      record.session.status = "idle";
      record.session.updatedAtMs = Date.now();
      if (assistantMsg.text) record.session.preview = toPlainPreview(assistantMsg.text, 140);
      await saveSession(record);
      emit({ type: "message.completed", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", harness: "gemini", sessionId: sid, session: record.session });
      emit({
        type: run.interrupted ? "turn.interrupted" : "turn.completed",
        runId: activeKey, harness: "gemini", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now(),
      });
      return { sessionId: sid, turnId, reply: assistantMsg.text };
    } catch (err) {
      if (child.exitCode === null && child.signalCode === null) terminateChildProcessTree(child);
      await closed;
      const cleanError = sessionError(scrubSecrets(err?.message || "Gemini CLI request failed"), err.statusCode || 502);
      if (nativeBound) {
        assistantMsg.status = "error";
        assistantMsg.text = cleanError.message;
        record.session.status = "error";
        await saveSession(record).catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "gemini", sessionId: sid, turnId,
          error: cleanError.message, timestampMs: Date.now() });
      }
      throw cleanError;
    } finally {
      clearTimeout(initTimer);
      lines.close();
      activeRuns.delete(activeKey);
    }
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, model, mode, sandbox, relayDepth, relayChain, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw sessionError("Prompt is required", 400);

    const sid = sessionId ? safeSessionId(sessionId) : `gemini_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    if (activeSessions.has(sid)) throw sessionError("Gemini session already has an active turn.", 409);
    const sessionLock = { turnId, record: null };
    activeSessions.set(sid, sessionLock);

    try {
      const existing = sessionId ? await loadSession(sid).catch((err) => {
        if (err?.code === "ENOENT") throw sessionError("Gemini session not found.", 404);
        throw err;
      }) : null;
      const apiKey = getApiKey();
      const backend = existing?.backend || (existing?.session?.nativeSessionId ? "cli" : apiKey ? "api" : "cli");
      if (backend !== "api" && backend !== "cli") throw sessionError("Unknown Gemini session backend.", 409);
      if (backend === "cli" && existing && !NATIVE_SESSION_ID.test(existing.session?.nativeSessionId || "")) {
        throw sessionError("This legacy Gemini session has no native CLI ID. Start a new CLI session.", 409);
      }
      const binPath = backend === "cli" ? await findBinaryOnPath(
        config.geminiBin || process.env.HARNESS_HUB_GEMINI_BIN || "gemini", [path.join(home, ".local", "bin")],
      ) : null;
      if (backend === "api" && !apiKey) throw sessionError("Set GEMINI_API_KEY to resume the Gemini API session.", 503);
      if (backend === "cli" && !binPath) throw sessionError("Install the official Gemini CLI to use its native sessions.", 503);

      const safeMode = resolveSafeMode(sandbox || mode);
      const resolvedModel = String(model || existing?.session?.model || "gemini-2.5-pro").trim();
      const savedCwd = existing?.session?.cwd ? stripWinVerbatimPrefix(String(existing.session.cwd)) : "";
      const requestedCwd = stripWinVerbatimPrefix(
        String(backend === "cli" && savedCwd ? savedCwd : cwd || savedCwd || config.workspaces?.[0] || process.cwd())
      );
      const confinedCwd = config.allowedRoots?.length
        ? assertPathUnderRoots(requestedCwd, config.allowedRoots)
        : requestedCwd;
      const resolvedCwd = canonicalizeExistingPath(confinedCwd) || confinedCwd;
      if (backend === "cli" && savedCwd && cwd) {
        const cleanSupplied = stripWinVerbatimPrefix(String(cwd));
        const [supplied, original] = await Promise.all([
          fs.realpath(cleanSupplied).catch(() => path.resolve(cleanSupplied)),
          fs.realpath(resolvedCwd).catch(() => path.resolve(resolvedCwd)),
        ]);
        if (!samePath(supplied, original)) {
          throw sessionError("Resume the Gemini CLI session from its original workspace.", 409);
        }
      }
      const now = Date.now();
      const record = existing || {
        session: {
          id: sid, harness: "gemini", title: toPlainPreview(cleanPrompt, 64),
          preview: toPlainPreview(cleanPrompt, 120), cwd: resolvedCwd, createdAtMs: now,
        },
        messages: [],
      };
      record.backend = backend;
      const userMsg = {
        id: `msg_${crypto.randomBytes(4).toString("hex")}`, role: "user", text: cleanPrompt,
        status: "completed", createdAtMs: now,
      };
      const assistantMsg = {
        id: `msg_${crypto.randomBytes(4).toString("hex")}`, role: "assistant", text: "",
        status: "running", createdAtMs: now,
      };
      record.messages.push(userMsg, assistantMsg);
      Object.assign(record.session, { status: "running", model: resolvedModel, cwd: resolvedCwd, updatedAtMs: now });
      const announce = () => {
        sessionLock.record = record;
        const { nativeSessionId, nativeClient, nativeResumeMode } = record.session;
        emit({ type: "turn.started", runId: activeKey, harness: "gemini", sessionId: sid, turnId,
          model: resolvedModel, mode: safeMode, timestampMs: now,
          ...(nativeSessionId ? { nativeSessionId, nativeClient, nativeResumeMode } : {}) });
        emit({ type: "message.created", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...userMsg } });
        emit({ type: "message.created", runId: activeKey, harness: "gemini", sessionId: sid, message: { ...assistantMsg } });
      };

      const execution = { record, assistantMsg, activeKey, sid, turnId, model: resolvedModel, safeMode, emit };
      if (backend === "api") {
        announce();
        return await runViaOfficialApi({ ...execution, apiKey });
      }
      return await runViaOfficialCli({
        ...execution, binPath, cwd: resolvedCwd, prompt: cleanPrompt, relayDepth, relayChain, onStarted: announce,
      });
    } finally {
      activeSessions.delete(sid);
    }
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    for (const [key, entry] of activeRuns.entries()) {
      if (runId ? key === runId : sessionId && entry.sessionId === sessionId) {
        if (entry.type === "api") {
          entry.controller.abort();
        } else {
          entry.interrupted = true;
          terminateChildProcessTree(entry.child);
        }
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    if (activeSessions.has(cleanId)) throw sessionError("Stop the active Gemini turn before deleting its Hub session.", 409);
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  const hasActiveRun = (runId) => Boolean(runId && activeRuns.has(runId));
  const isSubprocessRun = (runId) => {
    const entry = runId ? activeRuns.get(runId) : null;
    return Boolean(entry && entry.type !== "api");
  };

  return {
    id: "gemini",
    getDescriptor,
    probe: ({ force = false } = {}) => probeGemini(config, { force }),
    hasActiveRun,
    isSubprocessRun,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

