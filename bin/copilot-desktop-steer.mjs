#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_PROMPT_BYTES = 16 * 1024;
const defaultCopilotHome = () => process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
const unavailable = {
  ok: false,
  statusCode: 503,
  code: "COPILOT_DESKTOP_STEER_UNAVAILABLE",
  error: "此 Copilot App 会话还未连接 Hub 引导扩展，请在 App 内重新打开该会话。",
};
const unconfirmed = {
  ok: false,
  statusCode: 502,
  code: "COPILOT_DESKTOP_STEER_UNCONFIRMED",
  error: "Copilot App 未确认提交，请先核对原生会话再重试。",
};

const MUTATING_OPERATIONS = new Set([
  "startTurn", "abort", "rename", "replyElicitation", "replyUserInput", "replyPermission", "replyExitPlanMode",
]);

function requestEndpoint(socketName, request, timeoutMs = 8000) {
  const maxResponseBytes = request.operation === "listInteractions" ? 8 * 1024 * 1024 : 64 * 1024;
  return new Promise((resolve) => {
    const socket = net.createConnection(socketName);
    let response = "";
    let sent = false;
    socket.setEncoding("utf8");
    const timer = setTimeout(() => socket.destroy(), timeoutMs);
    socket.once("close", () => clearTimeout(timer));
    socket.on("error", () => {});
    socket.once("connect", () => {
      sent = true;
      socket.write(JSON.stringify(request) + "\n");
    });
    socket.on("data", (chunk) => {
      response += chunk;
      if (Buffer.byteLength(response, "utf8") > maxResponseBytes) {
        socket.destroy();
        return;
      }
      if (!response.includes("\n")) return;
      try {
        resolve(JSON.parse(response.split("\n", 1)[0]));
      } catch {
        resolve(unconfirmed);
      }
      socket.destroy();
    });
    socket.once("close", () => resolve(sent ? unconfirmed : null));
  });
}

function sessionEndpoints(sessionId, copilotHome) {
  if (!SESSION_ID.test(sessionId || "") || typeof process.getuid !== "function") return [];
  const directory = path.join(copilotHome, ".hub-steer");
  try {
    const socketDirectory = fs.lstatSync(directory);
    if (!socketDirectory.isDirectory() || socketDirectory.uid !== process.getuid() ||
        (socketDirectory.mode & 0o077) !== 0) return [];
    const offset = sessionId.length + 1;
    const entries = fs.readdirSync(directory).flatMap((name) => {
      if (!name.startsWith(sessionId.toLowerCase() + ".") || !/^\d+\.sock$/.test(name.slice(offset))) return [];
      const socketName = path.join(directory, name);
      try {
        const entry = fs.lstatSync(socketName);
        if (!entry.isSocket() || entry.uid !== process.getuid()) return [];
        process.kill(Number(name.slice(offset, -5)), 0);
        return [{ socketName, mtimeMs: entry.mtimeMs || 0 }];
      } catch (err) {
        if (err?.code === "ESRCH") {
          try {
            const stale = fs.lstatSync(socketName);
            if (stale.isSocket() && stale.uid === process.getuid()) fs.unlinkSync(socketName);
          } catch {}
        }
        return [];
      }
    });
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return entries.map((e) => e.socketName);
  } catch {
    return [];
  }
}

export function listLiveDesktopSessionIds(copilotHome = defaultCopilotHome()) {
  if (typeof process.getuid !== "function") return [];
  const directory = path.join(copilotHome, ".hub-steer");
  try {
    const socketDirectory = fs.lstatSync(directory);
    if (!socketDirectory.isDirectory() || socketDirectory.uid !== process.getuid() ||
        (socketDirectory.mode & 0o077) !== 0) return [];
    const ids = new Set();
    for (const name of fs.readdirSync(directory)) {
      const m = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(\d+)\.sock$/i.exec(name);
      if (!m) continue;
      const socketName = path.join(directory, name);
      try {
        const entry = fs.lstatSync(socketName);
        if (!entry.isSocket() || entry.uid !== process.getuid()) continue;
        process.kill(Number(m[2]), 0);
        ids.add(m[1].toLowerCase());
      } catch (err) {
        if (err?.code === "ESRCH") {
          try {
            const stale = fs.lstatSync(socketName);
            if (stale.isSocket() && stale.uid === process.getuid()) fs.unlinkSync(socketName);
          } catch {}
        }
      }
    }
    return [...ids];
  } catch {
    return [];
  }
}

export function hasDesktopSteerEndpoint(sessionId, copilotHome = defaultCopilotHome()) {
  return sessionEndpoints(sessionId, copilotHome).length > 0;
}

export async function dispatchDesktopSteer({ sessionId, turnId, prompt, copilotHome = defaultCopilotHome() }) {
  let changed;
  for (const socketName of sessionEndpoints(sessionId, copilotHome)) {
    const reply = await requestEndpoint(socketName, { sessionId: sessionId.toLowerCase(), turnId, prompt });
    if (reply?.code === "COPILOT_DESKTOP_TURN_CHANGED") changed = reply;
    else if (reply?.code === "COPILOT_DESKTOP_STEER_UNCONFIRMED") return reply;
    else if (reply) return reply;
  }
  return changed || unavailable;
}

export async function dispatchDesktopRpc({
  sessionId,
  operation,
  copilotHome = defaultCopilotHome(),
  timeoutMs = 8000,
  ...payload
}) {
  if (!SESSION_ID.test(sessionId || "") || !operation) return unavailable;
  let fallbackReply = null;
  for (const socketName of sessionEndpoints(sessionId, copilotHome)) {
    const reply = await requestEndpoint(
      socketName,
      { sessionId: sessionId.toLowerCase(), operation, ...payload },
      timeoutMs,
    );
    if (reply?.code === "COPILOT_DESKTOP_STEER_INVALID" || reply?.code === "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED") {
      fallbackReply = reply;
      continue;
    }
    if (MUTATING_OPERATIONS.has(operation) && (
      reply?.code === "COPILOT_DESKTOP_STEER_UNCONFIRMED" ||
      reply?.code === "COPILOT_DESKTOP_INTERACTION_UNCONFIRMED"
    )) return reply;
    if (reply) return reply;
  }
  return fallbackReply || unavailable;
}

export async function dispatchDesktopInteraction({ sessionId, operation, requestId, result, copilotHome = defaultCopilotHome() }) {
  for (const socketName of sessionEndpoints(sessionId, copilotHome)) {
    const reply = await requestEndpoint(socketName, {
      sessionId: sessionId.toLowerCase(), operation, requestId, result,
    });
    if (reply?.code === "COPILOT_DESKTOP_STEER_INVALID" || reply?.code === "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED") continue;
    if (MUTATING_OPERATIONS.has(operation) && (
      reply?.code === "COPILOT_DESKTOP_STEER_UNCONFIRMED" ||
      reply?.code === "COPILOT_DESKTOP_INTERACTION_UNCONFIRMED"
    )) return reply;
    if (reply) return reply;
  }
  return unavailable;
}

export function subscribeDesktopEvents({
  sessionId,
  copilotHome = defaultCopilotHome(),
  onPacket,
  onClose,
}) {
  const endpoints = sessionEndpoints(sessionId, copilotHome);
  if (!endpoints.length) {
    queueMicrotask(() => onClose?.({ reason: "unavailable" }));
    return () => {};
  }
  let closed = false;
  let socket = null;
  let index = 0;

  const tryConnect = () => {
    if (closed || index >= endpoints.length) {
      if (!closed) {
        closed = true;
        onClose?.({ reason: "exhausted" });
      }
      return;
    }
    const socketName = endpoints[index++];
    const sock = net.createConnection(socketName);
    socket = sock;
    let buffer = "";
    let subscribed = false;

    sock.setEncoding("utf8");
    sock.setNoDelay(true);
    sock.setTimeout(5000, () => {
      if (!subscribed) sock.destroy();
    });
    sock.on("error", () => {});
    sock.once("connect", () => {
      sock.write(JSON.stringify({ sessionId: sessionId.toLowerCase(), operation: "subscribe" }) + "\n");
    });
    sock.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (Buffer.byteLength(buffer, "utf8") > 32 * 1024 * 1024) {
        sock.destroy();
        return;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        if (Buffer.byteLength(line, "utf8") > 32 * 1024 * 1024) {
          continue;
        }
        let packet;
        try {
          packet = JSON.parse(line);
        } catch {
          continue;
        }
        if (!subscribed) {
          if (packet?.ok === true && packet?.type === "subscribed") {
            subscribed = true;
            sock.setTimeout(0);
            onPacket?.(packet);
            continue;
          }
          // Pre-upgrade extension socket rejected subscribe; try next socket if any.
          sock.destroy();
          return;
        }
        onPacket?.(packet);
      }
    });
    sock.once("close", () => {
      if (closed) return;
      if (!subscribed && index < endpoints.length) {
        tryConnect();
        return;
      }
      closed = true;
      onClose?.({ reason: subscribed ? "closed" : "unsupported" });
    });
  };

  tryConnect();

  return () => {
    if (closed) return;
    closed = true;
    try { socket?.destroy(); } catch {}
  };
}

async function main() {
  const [action, sessionId, turnId] = process.argv.slice(2);
  if (action !== "--send" || !SESSION_ID.test(sessionId || "") || !turnId?.startsWith("desktop:") ||
      turnId.length > 100) return unavailable;
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PROMPT_BYTES) {
      return { ok: false, code: "COPILOT_DESKTOP_STEER_INVALID", error: "Copilot App 引导文字超过 16 KiB。" };
    }
    chunks.push(chunk);
  }
  const prompt = Buffer.concat(chunks).toString("utf8").trim();
  if (!prompt) {
    return { ok: false, code: "COPILOT_DESKTOP_STEER_INVALID", error: "请输入 Copilot App 引导文字。" };
  }
  return dispatchDesktopSteer({ sessionId, turnId, prompt });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await main().catch(() => unconfirmed)));
}
