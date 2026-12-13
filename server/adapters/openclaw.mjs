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
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["read-only", "standard"]);

export function createOpenClawAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".local", "state", "harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "openclaw");
  const allowedRoots = [hubStoreDir];
  const activeProcs = new Map();

  const resolveSafeMode = (mode) => (SAFE_MODES.includes(mode) ? mode : "standard");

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

  const listModels = async () => [
    { id: "default", label: "OpenClaw Default Agent", provider: "openclaw", default: true }
  ];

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
          if (parsed?.session?.id) list.push(parsed.session);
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
        session: rec.session,
        messages: (rec.messages || []).slice(-Math.max(1, Number(limit) || 200)),
        artifacts: [],
        canReply: true,
        activeTurnId: null
      };
    } catch {
      const err = new Error(`OpenClaw session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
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
      config.openclawBin || process.env.HARNESS_HUB_OPENCLAW_BIN || "openclaw",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      const err = new Error("OpenClaw CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }

    const safeMode = resolveSafeMode(mode);
    const resolvedModel = model ? String(model).trim() : "default";
    const resolvedCwd = cwd ? String(cwd) : process.cwd();
    const sid = sessionId ? safeSessionId(sessionId) : `openclaw_${crypto.randomBytes(6).toString("hex")}`;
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
          harness: "openclaw",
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
    record.session.updatedAtMs = now;

    emit({ type: "turn.started", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, model: resolvedModel, mode: safeMode, timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...assistantMsg } });

    const args = ["agent", "--session-id", sid, "--message", cleanPrompt, "--json"];

    return new Promise((resolve, reject) => {
      const child = spawn(binPath, args, {
        cwd: resolvedCwd,
        env: sanitizeChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      activeProcs.set(activeKey, { child, sessionId: sid, interrupted: false });

      let rawStdout = "";
      let stderrBuf = "";

      child.stdout.on("data", (chunk) => {
        rawStdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
      });

      child.on("error", async (err) => {
        activeProcs.delete(activeKey);
        const safeErr = scrubSecrets(err?.message || "Failed to spawn openclaw CLI");
        assistantMsg.status = "error";
        record.session.status = "error";
        await saveSession(record).catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      });

      child.on("close", async (code) => {
        const entry = activeProcs.get(activeKey);
        activeProcs.delete(activeKey);

        if (entry?.interrupted) {
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Date.now();
          await saveSession(record).catch(() => {});
          emit({ type: "message.completed", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        let replyText = rawStdout.trim();
        try {
          const parsed = JSON.parse(replyText);
          replyText =
            parsed?.reply ||
            parsed?.message ||
            parsed?.result?.text ||
            parsed?.output ||
            replyText;
        } catch {
          // treat stdout as plain text
        }

        if (code !== 0 && !replyText) {
          const safeErr = scrubSecrets(stderrBuf.trim() || `openclaw exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await saveSession(record).catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.text = scrubSecrets(String(replyText || ""));
        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Date.now();
        record.session.preview = assistantMsg.text.replace(/\s+/g, " ").slice(0, 140);
        await saveSession(record).catch(() => {});

        emit({ type: "message.delta", runId: activeKey, harness: "openclaw", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: assistantMsg.text, text: assistantMsg.text });
        emit({ type: "message.completed", runId: activeKey, harness: "openclaw", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "openclaw", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "openclaw", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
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
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "openclaw",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

