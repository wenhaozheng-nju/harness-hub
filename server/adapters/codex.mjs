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

const SAFE_MODES = Object.freeze(["read-only", "workspace-write"]);
const MAX_JSONL_BYTES = 1_500_000;
const MAX_SCANNED_FILES = 60;

const PUBLIC_CODEX_MODELS = Object.freeze([
  { id: "gpt-5-codex", label: "GPT-5 Codex", provider: "openai", default: true },
  { id: "gpt-5", label: "GPT-5", provider: "openai" },
  { id: "o4-mini", label: "o4-mini", provider: "openai" },
  { id: "o3", label: "o3", provider: "openai" }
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
      const firstNl = text.indexOf("\n");
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    return text;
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
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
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
  let sessionId = path.basename(fileInfo.path, ".jsonl").replace(/^rollout-/, "");
  let cwd = "";
  let model = "gpt-5-codex";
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
      if (obj.payload.cwd) cwd = String(obj.payload.cwd);
    } else if (obj.type === "turn_context" && obj.payload) {
      if (obj.payload.cwd) cwd = String(obj.payload.cwd);
      if (obj.payload.model) model = String(obj.payload.model);
    } else if (obj.type === "response_item" && obj.payload) {
      const p = obj.payload;
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
        const text = extractTextFromContent(p.content).trim();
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
      preview: (lastMsg?.text || "").replace(/\s+/g, " ").slice(0, 140),
      cwd: cwd || process.cwd(),
      model,
      status: "idle",
      createdAtMs,
      updatedAtMs
    },
    messages
  };
}

export function createCodexAdapter({ config = {}, discovery } = {}) {
  const home = os.homedir();
  const codexHome = config.codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const codexSessionsDir = path.join(codexHome, "sessions");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".local", "state", "harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "codex");
  const allowedRoots = [codexSessionsDir, hubStoreDir];
  const activeProcs = new Map();

  const resolveSafeMode = (mode) => (SAFE_MODES.includes(mode) ? mode : "workspace-write");

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "codex") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "codex",
      name: "Codex CLI",
      category: info?.category || "cli",
      available: Boolean(info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: [...SAFE_MODES],
      defaultMode: "workspace-write",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "terminal"
    };
  };

  const listModels = async () => {
    const list = PUBLIC_CODEX_MODELS.map((m) => ({ ...m }));
    try {
      const raw = await fs.readFile(path.join(codexHome, "config.toml"), "utf8");
      const match = raw.match(/^\s*model\s*=\s*["']([^"'\n]+)["']/m);
      if (match && match[1]) {
        const cfgModel = match[1].trim();
        if (!list.some((m) => m.id === cfgModel)) {
          list.unshift({ id: cfgModel, label: `${cfgModel} (configured)`, provider: "openai", default: true });
        }
      }
    } catch {
      // ignore missing config.toml
    }
    return list;
  };

  const loadHubSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  };

  const saveHubSession = async (record) => {
    const cleanId = safeSessionId(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanId}.json`), allowedRoots);
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, filePath);
  };

  const scanLocalRollouts = async () => {
    const map = new Map();
    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) {
            map.set(parsed.session.id, { kind: "hub", filePath: full, data: parsed });
          }
        } catch {
          // ignore malformed file
        }
      }
    } catch {
      // hub store may not exist yet
    }

    const files = await walkJsonlFiles(codexSessionsDir);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const fileInfo of files.slice(0, MAX_SCANNED_FILES)) {
      try {
        const confined = assertPathUnderRoots(fileInfo.path, allowedRoots);
        const text = await readBoundedText(confined, MAX_JSONL_BYTES);
        const parsed = parseCodexRollout(text, fileInfo);
        if (!map.has(parsed.session.id)) {
          map.set(parsed.session.id, { kind: "rollout", filePath: confined, data: parsed });
        }
      } catch {
        // skip unreadable rollout
      }
    }
    return map;
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const map = await scanLocalRollouts();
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
      // fall back to rollout scan
    }
    const map = await scanLocalRollouts();
    const found = map.get(cleanId);
    if (!found) {
      const err = new Error(`Codex session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    return {
      session: found.data.session,
      messages: found.data.messages.slice(-Math.max(1, Number(limit) || 200)),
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
      config.codexBin || process.env.HARNESS_HUB_CODEX_BIN || "codex",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      const err = new Error("Codex CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }

    const safeMode = resolveSafeMode(mode);
    const resolvedModel = model ? String(model).trim() : "gpt-5-codex";
    const resolvedCwd = cwd ? String(cwd) : process.cwd();
    const sid = sessionId ? safeSessionId(sessionId) : `codex_${crypto.randomBytes(6).toString("hex")}`;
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

    emit({ type: "turn.started", runId: activeKey, harness: "codex", sessionId: sid, turnId, model: resolvedModel, mode: safeMode, timestampMs: now });
    emit({ type: "message.created", runId: activeKey, harness: "codex", sessionId: sid, message: { ...userMsg } });
    emit({ type: "message.created", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });

    const args = ["exec", "--json", "-s", safeMode];
    if (resolvedCwd) args.push("--cd", resolvedCwd);
    if (resolvedModel) args.push("-m", resolvedModel);
    args.push("--", cleanPrompt);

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

      const handleJsonLine = (line) => {
        if (!line.trim()) return;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          assistantMsg.text += (assistantMsg.text ? "\n" : "") + line;
          emit({ type: "message.delta", runId: activeKey, harness: "codex", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
          return;
        }
        const deltaText =
          evt?.delta ||
          evt?.item?.text ||
          evt?.msg?.message ||
          (evt?.type === "item.completed" && evt?.item?.type === "agent_message" ? evt.item.text : "");
        if (deltaText && typeof deltaText === "string") {
          const piece = evt?.type === "item.completed" && assistantMsg.text.includes(deltaText) ? "" : deltaText;
          if (piece) {
            assistantMsg.text += piece;
            emit({ type: "message.delta", runId: activeKey, harness: "codex", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: piece, text: assistantMsg.text });
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || "";
        for (const line of lines) handleJsonLine(line);
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
      });

      child.on("error", async (err) => {
        activeProcs.delete(activeKey);
        const safeErr = scrubSecrets(err?.message || "Failed to spawn codex CLI");
        assistantMsg.status = "error";
        record.session.status = "error";
        await saveHubSession(record).catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "codex", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      });

      child.on("close", async (code) => {
        if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
        const entry = activeProcs.get(activeKey);
        activeProcs.delete(activeKey);

        if (entry?.interrupted) {
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Date.now();
          await saveHubSession(record).catch(() => {});
          emit({ type: "message.completed", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "codex", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        if (code !== 0 && !assistantMsg.text) {
          const safeErr = scrubSecrets(stderrBuf.trim() || `codex exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await saveHubSession(record).catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "codex", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Date.now();
        record.session.preview = assistantMsg.text.replace(/\s+/g, " ").slice(0, 140);
        await saveHubSession(record).catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "codex", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "codex", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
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
    id: "codex",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

