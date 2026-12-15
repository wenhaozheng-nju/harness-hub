import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { joinSession } = await import("@github/copilot-sdk/extension").catch((error) => {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return import("@microsoft/copilot-sdk/extension");
});

const session = await joinSession();
const sessionId = session.sessionId.toLowerCase();
const socketDirectory = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), ".hub-steer");
const socketName = path.join(socketDirectory, sessionId + "." + process.pid + ".sock");
const MAX_REQUEST_BYTES = 100 * 1024;
let activeInteractionId = "";
let sending = false;
const stopListening = session.on((event) => {
  const data = event.data || {};
  if (event.agentId || data.parentToolCallId) return;
  if (event.type === "assistant.turn_start" && data.interactionId) {
    activeInteractionId = data.interactionId;
  } else if (["assistant.idle", "session.idle", "session.shutdown", "abort"].includes(event.type)) {
    activeInteractionId = "";
  }
});

function replyError(socket, code, error, statusCode = 409) {
  socket.end(JSON.stringify({ ok: false, code, error, statusCode }) + "\n");
}

async function handleInteractionRequest(socket, request) {
  const ui = session.rpc?.ui;
  const operation = request.operation;
  try {
    if (operation === "listInteractions" && typeof ui?.snapshot === "function") {
      const current = await ui.snapshot();
      socket.end(JSON.stringify({
        ok: true,
        elicitation: current?.pendingElicitationRequests || [],
        userInput: current?.pendingUserInputRequests || [],
      }) + "\n");
      return;
    }
    if (operation === "replyElicitation" || operation === "replyUserInput") {
      const requestId = typeof request.requestId === "string" ? request.requestId.trim() : "";
      if (!requestId || requestId.length > 300 || !request.result || typeof request.result !== "object") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_INVALID", "Invalid Copilot Desktop interaction request or reply.", 400);
        return;
      }
      const answered = operation === "replyElicitation"
        ? await ui?.handlePendingElicitation?.({ requestId, result: request.result })
        : await ui?.handlePendingUserInput?.({ requestId, response: request.result });
      if (answered?.success === true) {
        socket.end(JSON.stringify({ ok: true }) + "\n");
        return;
      }
      if (answered?.success === false) {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_GONE", "This Copilot Desktop interaction has expired or was already handled.", 404);
        return;
      }
    }
    replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native interaction RPC for this session.", 501);
  } catch {
    replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNCONFIRMED", "Copilot Desktop did not confirm the interaction request.", 502);
  }
}

async function handleRequest(socket, raw) {
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    replyError(socket, "COPILOT_DESKTOP_STEER_INVALID", "Copilot App 引导请求格式错误。");
    return;
  }
  if (request?.operation && typeof request.operation === "string" && request.sessionId === sessionId) {
    await handleInteractionRequest(socket, request);
    return;
  }
  const prompt = typeof request?.prompt === "string" ? request.prompt.trim() : "";
  if (request?.sessionId !== sessionId || !prompt || Buffer.byteLength(prompt, "utf8") > 16 * 1024) {
    replyError(socket, "COPILOT_DESKTOP_STEER_INVALID", "Copilot App 目标会话或引导文字无效。");
    return;
  }
  if (sending) {
    replyError(socket, "COPILOT_DESKTOP_STEER_BUSY", "正在提交另一条 Copilot App 引导。");
    return;
  }
  if (!activeInteractionId || request.turnId !== "desktop:" + activeInteractionId) {
    replyError(socket, "COPILOT_DESKTOP_TURN_CHANGED", "Copilot App 的活动轮次已变化，请刷新后再试。");
    return;
  }

  sending = true;
  try {
    const messageId = await session.send({ prompt, mode: "immediate", clientTurnId: randomUUID() });
    if (!messageId) {
      replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot App 未确认提交，请先核对原生会话再重试。", 502);
      return;
    }
    socket.end(JSON.stringify({ ok: true, messageId }) + "\n");
  } catch {
    replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot App 未确认提交，请先核对原生会话再重试。", 502);
  } finally {
    sending = false;
  }
}

if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId)) {
  throw new Error("Cannot identify the Copilot session for Harness Hub.");
}
fs.mkdirSync(socketDirectory, { mode: 0o700, recursive: true });
const directory = fs.lstatSync(socketDirectory);
if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
  throw new Error("Harness Hub Copilot socket directory must be private to this user.");
}

const listener = net.createServer((socket) => {
  let request = "";
  let handled = false;
  socket.setTimeout(5000, () => socket.destroy());
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    if (handled) return;
    request += chunk;
    if (Buffer.byteLength(request, "utf8") > MAX_REQUEST_BYTES) {
      handled = true;
      socket.destroy();
    } else if (request.includes("\n")) {
      handled = true;
      socket.setTimeout(0);
      void handleRequest(socket, request.split("\n", 1)[0]);
    }
  });
});

await new Promise((resolve, reject) => {
  listener.once("error", reject);
  listener.listen(socketName, () => {
    listener.off("error", reject);
    fs.chmodSync(socketName, 0o600);
    resolve();
  });
});
listener.on("error", () => listener.close());
listener.unref();
function removeSocket() {
  try {
    fs.unlinkSync(socketName);
  } catch {}
}
process.once("exit", () => {
  removeSocket();
  stopListening();
});
process.once("SIGTERM", () => {
  removeSocket();
  process.kill(process.pid, "SIGTERM");
});
