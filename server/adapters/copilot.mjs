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
  const updatedAtMs = Math.floor(stat.mtimeMs || Date.now());
  const createdAtMs = Math.floor(stat.birthtimeMs || updatedAtMs);

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = evt.timestamp ? Date.parse(evt.timestamp) : updatedAtMs;
    if (evt.data?.cwd) cwd = String(evt.data.cwd);
    if (evt.data?.model) model = String(evt.data.model);

    if (evt.type === "user.message" && evt.data?.content) {
      const text = String(evt.data.content).trim();
      if (!title) title = text.slice(0, 72);
      messages.push({
        id: evt.id || `u_${messages.length + 1}`,
        role: "user",
        text,
        status: "completed",
        createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs
      });
    } else if (evt.type === "assistant.message" && evt.data?.content) {
      const text = String(evt.data.content).trim();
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
      preview: (last?.text || "").replace(/\s+/g, " ").slice(0, 140),
      cwd: cwd || process.cwd(),
      model,
      status: "idle",
      createdAtMs,
      updatedAtMs
    },
    messages
  };
}

export function createCopilotAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const copilotStateDir = path.join(home, ".copilot", "session-state");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".local", "state", "harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "copilot");
  const allowedRoots = [copilotStateDir, hubStoreDir];
  const activeProcs = new Map();

  const resolveSafeMode = (mode) => (SAFE_MODES.includes(mode) ? mode : "sandbox");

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

  const loadHubSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  };

  const saveHubSession = async (record) => {
    const cleanId = safeSessionId(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, filePath);
  };

  const scanLocalSessions = async () => {
    const map = new Map();
    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) map.set(parsed.session.id, parsed);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    try {
      const dirs = await fs.readdir(copilotStateDir, { withFileTypes: true });
      for (const dir of dirs.slice(0, 60)) {
        if (!dir.isDirectory()) continue;
        try {
          const sid = safeSessionId(dir.name);
          if (map.has(sid)) continue;
          const eventsPath = assertPathUnderRoots(path.join(copilotStateDir, sid, "events.jsonl"), allowedRoots);
          const stat = await fs.stat(eventsPath);
          const text = await readBoundedText(eventsPath);
          map.set(sid, parseCopilotEvents(text, sid, stat));
        } catch {
          // ignore invalid or missing events file
        }
      }
    } catch {
      // ~/.copilot/session-state may not exist
    }
    return map;
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const map = await scanLocalSessions();
    const q = String(search || "").trim().toLowerCase();
    let list = Array.from(map.values()).map((r) => r.session);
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
    try {
      const hub = await loadHubSession(cleanId);
      return {
        session: hub.session,
        messages: (hub.messages || []).slice(-Math.max(1, Number(limit) || 200)),
        artifacts: [],
        canReply: true,
        activeTurnId: null
      };
    } catch {
      // fall through
    }
    const eventsPath = assertPathUnderRoots(path.join(copilotStateDir, cleanId, "events.jsonl"), allowedRoots);
    try {
      const stat = await fs.stat(eventsPath);
      const parsed = parseCopilotEvents(await readBoundedText(eventsPath), cleanId, stat);
      return {
        session: parsed.session,
        messages: parsed.messages.slice(-Math.max(1, Number(limit) || 200)),
        artifacts: [],
        canReply: true,
        activeTurnId: null
      };
    } catch {
      const err = new Error(`Copilot session not found: ${cleanId}`);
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
      config.copilotBin || process.env.HARNESS_HUB_COPILOT_BIN || "copilot",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      const err = new Error("Official GitHub Copilot CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }

    const safeMode = resolveSafeMode(mode);
    const resolvedModel = model ? String(model).trim() : "claude-sonnet-4.5";
    const resolvedCwd = cwd ? String(cwd) : process.cwd();
    const sid = sessionId ? safeSessionId(sessionId) : `copilot_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    try {
      record = await loadHubSession(sid);
    } catch {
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

    emit({ type: "turn.started", runId: activeKey, harness: "copilot", sessionId: sid, turnId, model: resolvedModel, mode: safeMode, timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "copilot", sessionId: sid, message: { ...assistantMsg } });

    const args = ["-p", cleanPrompt, "--output-format", "json", "--stream", "on"];
    if (resolvedModel) args.push("--model", resolvedModel);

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
        await saveHubSession(record).catch(() => {});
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
          record.session.updatedAtMs = Date.now();
          await saveHubSession(record).catch(() => {});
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
          await saveHubSession(record).catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "copilot", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Date.now();
        record.session.preview = assistantMsg.text.replace(/\s+/g, " ").slice(0, 140);
        await saveHubSession(record).catch(() => {});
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

