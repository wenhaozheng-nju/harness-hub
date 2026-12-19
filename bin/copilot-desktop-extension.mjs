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
const MAX_REQUEST_BYTES = 24 * 1024 * 1024;
const VALID_AGENT_MODES = new Set(["interactive", "plan", "autopilot"]);
let activeInteractionId = "";
let currentModel = "";
let currentReasoningEffort = "";
let sending = false;
const subscribers = new Set();
let lastAssistantTurn = "";
let lastAssistantWasFinal = false;
let waitingInput = false;

function isFinalAssistantMessage(data) {
  if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) return false;
  const phase = String(data.phase || "").toLowerCase();
  if (phase && !["final", "final_answer", "answer"].includes(phase)) return false;
  const content = Array.isArray(data.content)
    ? data.content.map((part) => typeof part === "string" ? part : part?.type === "text" ? part.text : "").join("")
    : typeof data.content === "string" ? data.content : "";
  return Boolean(content.trim());
}

function activeTurnId() {
  return activeInteractionId ? "desktop:" + activeInteractionId : "";
}

function broadcastSubscriberEvent(event) {
  if (!subscribers.size) return;
  const line = JSON.stringify({
    type: "session.event",
    sessionId,
    activeTurnId: activeTurnId() || null,
    event,
  }) + "\n";
  for (const subscriber of [...subscribers]) {
    try {
      if (subscriber.destroyed || !subscriber.writable) {
        subscribers.delete(subscriber);
        continue;
      }
      subscriber.write(line);
    } catch {
      subscribers.delete(subscriber);
      try { subscriber.destroy(); } catch {}
    }
  }
}

const stopListening = session.on((event) => {
  const data = event.data || {};
  if (!event.agentId && !data.parentToolCallId) {
    if (event.type === "user.message" && data.delivery !== "steering" && data.interactionId) {
      activeInteractionId = data.interactionId;
      lastAssistantWasFinal = false;
      waitingInput = false;
    } else if (event.type === "assistant.turn_start" && data.interactionId) {
      activeInteractionId = data.interactionId;
      lastAssistantWasFinal = false;
    } else if (event.type === "assistant.message") {
      lastAssistantTurn = data.turnId == null ? "__no_turn__" : String(data.turnId);
      lastAssistantWasFinal = isFinalAssistantMessage(data);
    } else if (event.type === "assistant.turn_end") {
      const turn = data.turnId == null ? "__no_turn__" : String(data.turnId);
      if (lastAssistantWasFinal && lastAssistantTurn === turn && !waitingInput) activeInteractionId = "";
    } else if (["user_input.requested", "elicitation.requested"].includes(event.type)) {
      waitingInput = true;
    } else if (["user_input.completed", "elicitation.completed", "human_response.recorded"].includes(event.type)) {
      waitingInput = false;
    } else if (["assistant.idle", "session.idle", "session.shutdown", "abort", "session.error"].includes(event.type) ||
      (event.type === "hook.start" && data.hookType === "agentStop" && !waitingInput) ||
      (event.type === "session.usage_checkpoint" && lastAssistantWasFinal && !waitingInput)) {
      activeInteractionId = "";
    }
    if (event.type === "session.start" || event.type === "session.resume") {
      if (data.selectedModel) currentModel = String(data.selectedModel);
      if (data.reasoningEffort !== undefined) currentReasoningEffort = String(data.reasoningEffort || "");
    } else if (event.type === "session.model_change" && data.source !== "agent") {
      if (data.newModel || data.model) currentModel = String(data.newModel || data.model);
      currentReasoningEffort = data.reasoningEffort !== undefined && data.reasoningEffort !== null
        ? String(data.reasoningEffort)
        : "";
    }
  }
  broadcastSubscriberEvent(event);
});

function replyError(socket, code, error, statusCode = 409, extra = {}) {
  socket.end(JSON.stringify({ ok: false, code, error, statusCode, ...extra }) + "\n");
}

function normalizeAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const normalized = [];
  for (const item of rawAttachments) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "blob" && typeof item.data === "string" && item.data && typeof item.mimeType === "string" && item.mimeType) {
      normalized.push({
        type: "blob",
        data: item.data,
        mimeType: item.mimeType,
        ...(typeof item.displayName === "string" && item.displayName ? { displayName: item.displayName } : {}),
      });
    } else if (item.type === "file" && typeof item.path === "string" && item.path) {
      normalized.push({
        type: "file",
        path: item.path,
        ...(typeof item.displayName === "string" && item.displayName ? { displayName: item.displayName } : {}),
      });
    }
  }
  return normalized;
}

async function handleInteractionRequest(socket, request) {
  const ui = session.rpc?.ui;
  const perms = session.rpc?.permissions;
  const operation = request.operation;
  try {
    if (operation === "subscribe") {
      socket.setNoDelay(true);
      const cleanup = () => { subscribers.delete(socket); };
      socket.once("close", cleanup);
      socket.once("end", cleanup);
      socket.once("error", cleanup);
      subscribers.add(socket);
      socket.write(JSON.stringify({
        ok: true,
        type: "subscribed",
        sessionId,
        activeTurnId: activeTurnId() || null,
        turnActive: Boolean(activeInteractionId),
        model: currentModel || null,
        reasoningEffort: currentReasoningEffort || null,
      }) + "\n");
      return;
    }

    if (operation === "status") {
      socket.end(JSON.stringify({
        ok: true,
        sessionId,
        activeTurnId: activeTurnId() || null,
        turnActive: Boolean(activeInteractionId),
        model: currentModel || null,
        reasoningEffort: currentReasoningEffort || null,
      }) + "\n");
      return;
    }

    if (operation === "startTurn") {
      const prompt = typeof request.prompt === "string" ? request.prompt.trim() : "";
      const attachments = normalizeAttachments(request.attachments);
      if ((!prompt && !attachments.length) || Buffer.byteLength(prompt, "utf8") > 512 * 1024) {
        replyError(socket, "COPILOT_DESKTOP_STEER_INVALID", "Invalid Copilot Desktop turn payload.", 400);
        return;
      }
      if (sending) {
        replyError(socket, "COPILOT_DESKTOP_STEER_BUSY", "Another Copilot Desktop message is currently being submitted.", 409);
        return;
      }
      if (activeInteractionId) {
        replyError(
          socket,
          "COPILOT_DESKTOP_BUSY",
          "Copilot Desktop is still running this turn.",
          409,
          { activeTurnId: activeTurnId() },
        );
        return;
      }
      sending = true;
      try {
        const agentMode = typeof request.agentMode === "string" && VALID_AGENT_MODES.has(request.agentMode)
          ? request.agentMode
          : "";
        if (agentMode && typeof session.rpc?.mode?.set === "function") {
          await session.rpc.mode.set({ mode: agentMode }).catch(() => {});
        }
        const requestedModel = typeof request.model === "string" ? request.model.trim() : "";
        const requestedEffort = typeof request.reasoningEffort === "string" ? request.reasoningEffort.trim() : "";
        if (typeof session.switchModel === "function") {
          if (requestedModel && requestedModel !== "auto") {
            await session.switchModel(
              requestedModel,
              requestedEffort ? { reasoningEffort: requestedEffort } : undefined,
            ).catch(() => {});
          } else if (!requestedModel && requestedEffort && currentModel && currentModel !== "auto") {
            await session.switchModel(currentModel, { reasoningEffort: requestedEffort }).catch(() => {});
          }
        }
        if (typeof request.approveAll === "boolean" && typeof perms?.setApproveAll === "function") {
          await perms.setApproveAll({ approveAll: request.approveAll }).catch(() => {});
        }
        const clientTurnId = typeof request.clientTurnId === "string" && request.clientTurnId.trim()
          ? request.clientTurnId.trim()
          : randomUUID();
        const messageId = await session.send({
          prompt,
          ...(attachments.length ? { attachments } : {}),
          ...(agentMode ? { agentMode } : {}),
          clientTurnId,
        });
        if (!messageId) {
          replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot Desktop did not confirm the turn submission.", 502);
          return;
        }
        if (!activeInteractionId) activeInteractionId = clientTurnId;
        socket.end(JSON.stringify({
          ok: true,
          sessionId,
          messageId,
          clientTurnId,
          activeTurnId: activeTurnId(),
        }) + "\n");
      } catch {
        replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot Desktop did not confirm the turn submission.", 502);
      } finally {
        sending = false;
      }
      return;
    }

    if (operation === "abort") {
      if (typeof session.abort !== "function") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not support remote abort for this session.", 501);
        return;
      }
      const previousTurnId = activeTurnId() || null;
      await session.abort();
      activeInteractionId = "";
      socket.end(JSON.stringify({ ok: true, aborted: true, previousTurnId }) + "\n");
      return;
    }

    if (operation === "rename") {
      const title = typeof request.title === "string" ? request.title.trim() : "";
      if (!title || title.length > 300) {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_INVALID", "Invalid session title.", 400);
        return;
      }
      if (typeof session.rpc?.workspaces?.updateMetadata !== "function") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native session rename RPC.", 501);
        return;
      }
      await session.rpc.workspaces.updateMetadata({ name: title });
      socket.end(JSON.stringify({ ok: true, title }) + "\n");
      return;
    }

    if (operation === "listInteractions") {
      if (typeof ui?.snapshot !== "function" && typeof perms?.pendingRequests !== "function") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native interaction RPC for this session.", 501);
        return;
      }
      const [current, pendingPerms] = await Promise.all([
        typeof ui?.snapshot === "function" ? ui.snapshot() : null,
        typeof perms?.pendingRequests === "function" ? perms.pendingRequests().catch(() => null) : null,
      ]);
      socket.end(JSON.stringify({
        ok: true,
        elicitation: current?.pendingElicitationRequests || [],
        userInput: current?.pendingUserInputRequests || [],
        exitPlanMode: current?.pendingExitPlanModeRequests || [],
        permissions: pendingPerms?.items || [],
      }) + "\n");
      return;
    }

    if (operation === "replyElicitation" || operation === "replyUserInput" || operation === "replyPermission" || operation === "replyExitPlanMode") {
      const requestId = typeof request.requestId === "string" ? request.requestId.trim() : "";
      if (!requestId || requestId.length > 300 || !request.result || typeof request.result !== "object") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_INVALID", "Invalid Copilot Desktop interaction request or reply.", 400);
        return;
      }
      let answered;
      if (operation === "replyElicitation") {
        if (typeof ui?.handlePendingElicitation !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native interaction RPC for this session.", 501);
          return;
        }
        answered = await ui.handlePendingElicitation({ requestId, result: request.result });
      } else if (operation === "replyUserInput") {
        if (typeof ui?.handlePendingUserInput !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native interaction RPC for this session.", 501);
          return;
        }
        answered = await ui.handlePendingUserInput({ requestId, response: request.result });
      } else if (operation === "replyPermission") {
        if (typeof perms?.handlePendingPermissionRequest !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native permission RPC for this session.", 501);
          return;
        }
        answered = await perms.handlePendingPermissionRequest({ requestId, result: request.result });
      } else {
        if (typeof ui?.handlePendingExitPlanMode !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "Copilot Desktop does not expose native exit-plan RPC for this session.", 501);
          return;
        }
        answered = await ui.handlePendingExitPlanMode({ requestId, response: request.result });
      }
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
