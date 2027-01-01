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
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const VALID_AGENT_MODES = new Set(["interactive", "plan", "autopilot"]);
const DROPPED_STREAM_EVENTS = new Set([
  "tool.shell_output",
  "session.binary_asset",
  "model.messages_snapshot",
  "session.usage_record",
  "session.usage_info",
  "skill.context_delivered_ref",
]);
const WAITING_REQUEST_EVENTS = new Map([
  ["user_input.requested", "user_input"],
  ["elicitation.requested", "elicitation"],
  ["permission.requested", "permission"],
  ["exit_plan_mode.requested", "exit_plan_mode"],
  ["external_tool.requested", "external_tool"],
  ["auto_mode_recovery_consent.requested", "auto_mode_recovery_consent"],
  ["session_limits_exhausted.requested", "session_limits_exhausted"],
]);
const WAITING_COMPLETED_EVENTS = new Map([
  ["user_input.completed", "user_input"],
  ["human_response.recorded", "user_input"],
  ["elicitation.completed", "elicitation"],
  ["permission.completed", "permission"],
  ["exit_plan_mode.completed", "exit_plan_mode"],
  ["external_tool.completed", "external_tool"],
  ["auto_mode_recovery_consent.completed", "auto_mode_recovery_consent"],
  ["session_limits_exhausted.completed", "session_limits_exhausted"],
]);
let activeInteractionId = "";
let abortedInteractionId = "";
let currentModel = "";
let currentReasoningEffort = "";
let fusionActive = false;
let sending = false;
let pendingSteer = null;
const subscribers = new Set();
let lastAssistantTurn = "";
let lastAssistantWasFinal = false;
const activeSubagents = new Set();
const activeRootTools = new Set();
const pendingWaitingIds = new Set();

function hasPendingWork() {
  return activeSubagents.size > 0 || activeRootTools.size > 0 || pendingWaitingIds.size > 0;
}

function waitingKeyFor(prefix, data, event) {
  const id = data?.requestId || data?.toolCallId || event?.id || "";
  return id ? `${prefix}:${id}` : prefix;
}

function isFinalAssistantMessage(data) {
  if (Number.isInteger(data.chunkCount) && Number.isInteger(data.chunkIndex) && data.chunkIndex < data.chunkCount - 1) {
    return false;
  }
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

function canSteerTurn() {
  return Boolean(activeInteractionId && !fusionActive && !["auto", "hydrafusion"].includes(currentModel.toLowerCase()));
}

function normalizeEventForBroadcast(event) {
  const evtType = String(event?.type || "");
  if (DROPPED_STREAM_EVENTS.has(evtType)) return null;
  if (evtType === "hook.start" || evtType === "hook.end") {
    const hookType = String(event?.data?.hookType || "");
    if (hookType !== "agentStop") return null;
    return {
      ...event,
      data: { hookType },
    };
  }
  return event;
}

function broadcastSubscriberEvent(rawEvent) {
  if (!subscribers.size) return;
  const event = normalizeEventForBroadcast(rawEvent);
  if (!event) return;
  let line = JSON.stringify({
    type: "session.event",
    sessionId,
    activeTurnId: activeTurnId() || null,
    canSteer: canSteerTurn(),
    hasBackgroundWork: activeSubagents.size > 0,
    event,
  }) + "\n";
  if (Buffer.byteLength(line, "utf8") > MAX_EVENT_BYTES) {
    line = JSON.stringify({
      type: "session.event_oversized",
      sessionId,
      activeTurnId: activeTurnId() || null,
      canSteer: canSteerTurn(),
      hasBackgroundWork: activeSubagents.size > 0,
      eventType: String(event.type || ""),
      interactionId: event?.data?.interactionId || null,
    }) + "\n";
  }
  for (const subscriber of [...subscribers]) {
    try {
      if (subscriber.destroyed || !subscriber.writable || subscriber.writableLength > MAX_EVENT_BYTES) {
        subscribers.delete(subscriber);
        if (!subscriber.destroyed) subscriber.destroy();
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
  if (event.type === "user.message" && pendingSteer && pendingSteer.clientTurnId === data.clientTurnId) {
    pendingSteer.confirm(data.delivery);
  }
  if (event.type === "session.fusion_resolved") fusionActive = true;
  if (["session.fusion_completed", "abort", "session.shutdown", "session.error"].includes(event.type)) fusionActive = false;
  if (event.type === "subagent.started") {
    const subKey = data.agentId || event.agentId || data.toolCallId || "";
    if (subKey) activeSubagents.add(String(subKey));
  } else if (event.type === "subagent.completed" || event.type === "subagent.failed") {
    for (const candidate of [data.agentId, event.agentId, data.toolCallId]) {
      if (candidate) activeSubagents.delete(String(candidate));
    }
  } else if (!event.agentId && !data.parentToolCallId && !String(data.source || "").startsWith("agent-")) {
    const interactionId = data.interactionId || (event.type === "user.message" ? event.id : "");
    if (event.type === "user.message") {
      abortedInteractionId = "";
      if (data.delivery === "steering" || data.delivery === "queued") {
        if (!activeInteractionId && interactionId) activeInteractionId = interactionId;
        lastAssistantWasFinal = false;
      } else if (interactionId) {
        activeInteractionId = interactionId;
        lastAssistantWasFinal = false;
        pendingWaitingIds.clear();
        activeRootTools.clear();
      }
    } else if (event.type === "assistant.turn_start") {
      if (interactionId && abortedInteractionId && abortedInteractionId === interactionId) {
        // Ignore trailing turn_start emitted immediately after abort for the same interaction.
      } else if (interactionId) {
        activeInteractionId = interactionId;
        abortedInteractionId = "";
        lastAssistantWasFinal = false;
      } else if (activeInteractionId) {
        lastAssistantWasFinal = false;
      }
    } else if (event.type === "assistant.message") {
      lastAssistantTurn = data.turnId == null ? "__no_turn__" : String(data.turnId);
      lastAssistantWasFinal = isFinalAssistantMessage(data);
    } else if (event.type === "tool.execution_start") {
      const callId = data.toolCallId || event.id || "";
      if (callId) activeRootTools.add(String(callId));
      lastAssistantWasFinal = false;
    } else if (event.type === "tool.execution_complete") {
      const callId = data.toolCallId || event.id || "";
      if (callId) activeRootTools.delete(String(callId));
    } else if (event.type === "system.notification") {
      lastAssistantWasFinal = false;
    } else if (event.type === "assistant.turn_end") {
      const turn = data.turnId == null ? "__no_turn__" : String(data.turnId);
      if (lastAssistantWasFinal && lastAssistantTurn === turn && !hasPendingWork()) activeInteractionId = "";
    } else if (WAITING_REQUEST_EVENTS.has(event.type)) {
      pendingWaitingIds.add(waitingKeyFor(WAITING_REQUEST_EVENTS.get(event.type), data, event));
    } else if (WAITING_COMPLETED_EVENTS.has(event.type)) {
      const prefix = WAITING_COMPLETED_EVENTS.get(event.type);
      const wKey = waitingKeyFor(prefix, data, event);
      pendingWaitingIds.delete(wKey);
      if (event.type === "human_response.recorded" && data.requestId) {
        pendingWaitingIds.delete(`elicitation:${data.requestId}`);
        pendingWaitingIds.delete(`user_input:${data.requestId}`);
      }
      if (!data.requestId && !data.toolCallId) {
        for (const entry of [...pendingWaitingIds]) {
          if (entry.startsWith(`${prefix}:`) || entry === prefix) pendingWaitingIds.delete(entry);
        }
      }
    } else if (event.type === "abort" || event.type === "session.error" || event.type === "session.shutdown" || event.type === "session.idle") {
      if (event.type === "abort") abortedInteractionId = data.interactionId || activeInteractionId;
      activeInteractionId = "";
      activeSubagents.clear();
      activeRootTools.clear();
      pendingWaitingIds.clear();
      lastAssistantWasFinal = false;
    } else if (
      (event.type === "hook.start" && data.hookType === "agentStop" && !hasPendingWork()) ||
      (event.type === "session.usage_checkpoint" && lastAssistantWasFinal && !hasPendingWork())
    ) {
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

async function hydrateInitialState() {
  const [modelInfo, uiSnap, tasksInfo] = await Promise.all([
    typeof session.rpc?.model?.getCurrent === "function" ? session.rpc.model.getCurrent().catch(() => null) : null,
    typeof session.rpc?.ui?.snapshot === "function" ? session.rpc.ui.snapshot().catch(() => null) : null,
    typeof session.rpc?.tasks?.list === "function" ? session.rpc.tasks.list().catch(() => null) : null,
  ]);
  if (modelInfo && typeof modelInfo === "object") {
    const m = modelInfo.modelId || modelInfo.model || modelInfo.selectedModel || "";
    if (m && !currentModel) currentModel = String(m);
    if (modelInfo.reasoningEffort !== undefined && !currentReasoningEffort) {
      currentReasoningEffort = String(modelInfo.reasoningEffort || "");
    }
  }
  if (Array.isArray(tasksInfo?.agents)) {
    for (const agent of tasksInfo.agents) {
      const id = agent?.agentId || agent?.id || "";
      const st = String(agent?.status || agent?.state || "").toLowerCase();
      if (id && !["completed", "failed", "cancelled", "canceled", "stopped", "done"].includes(st)) {
        activeSubagents.add(String(id));
      }
    }
  }
  if (uiSnap && typeof uiSnap === "object") {
    for (const [key, list] of [
      ["elicitation", uiSnap.pendingElicitationRequests],
      ["user_input", uiSnap.pendingUserInputRequests],
      ["exit_plan_mode", uiSnap.pendingExitPlanModeRequests],
    ]) {
      if (Array.isArray(list)) {
        for (const item of list) {
          const rid = item?.requestId || item?.id || "";
          pendingWaitingIds.add(rid ? `${key}:${rid}` : key);
        }
      }
    }
  }
}
void hydrateInitialState().catch(() => {});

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

async function handleOperationRequest(socket, request) {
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
        turnActive: Boolean(activeInteractionId || activeSubagents.size > 0),
        canSteer: canSteerTurn(),
        hasBackgroundWork: activeSubagents.size > 0,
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
        turnActive: Boolean(activeInteractionId || activeSubagents.size > 0),
        canSteer: canSteerTurn(),
        hasBackgroundWork: activeSubagents.size > 0,
        model: currentModel || null,
        reasoningEffort: currentReasoningEffort || null,
      }) + "\n");
      return;
    }

    if (operation === "startTurn") {
      const prompt = typeof request.prompt === "string" ? request.prompt.trim() : "";
      const attachments = normalizeAttachments(request.attachments);
      if ((!prompt && !attachments.length) || Buffer.byteLength(prompt, "utf8") > 512 * 1024) {
        replyError(socket, "COPILOT_DESKTOP_STEER_INVALID", "Copilot App 发送内容无效。", 400);
        return;
      }
      if (sending) {
        replyError(socket, "COPILOT_DESKTOP_STEER_BUSY", "正在提交另一条 Copilot App 消息。", 409);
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
      const clientTurnId = typeof request.clientTurnId === "string" && request.clientTurnId.trim()
        ? request.clientTurnId.trim()
        : randomUUID();
      let accepted = false;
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
        if (typeof request.approveAll === "boolean") {
          try {
            // Extensions cannot elevate permissions. A host session that already
            // auto-approves tools needs no mutation for an allow-all follow-up.
            const current = request.approveAll && typeof perms?.getAllowAll === "function"
              ? await perms.getAllowAll() : null;
            if (current?.approveAllTools !== true) {
              const result = await perms?.setApproveAll?.({ enabled: request.approveAll });
              if (result?.success !== true) throw new Error("Copilot did not confirm the permission setting");
            }
          } catch {
            replyError(socket, "COPILOT_DESKTOP_PERMISSION_FAILED", "Copilot App 未能应用权限设置，已取消发送。", 502);
            return;
          }
        }
        if (activeInteractionId) {
          replyError(socket, "COPILOT_DESKTOP_BUSY", "Copilot Desktop is still running this turn.", 409, { activeTurnId: activeTurnId() });
          return;
        }
        activeInteractionId = clientTurnId;
        const messageId = await session.send({
          prompt,
          ...(attachments.length ? { attachments } : {}),
          ...(agentMode ? { agentMode } : {}),
          clientTurnId,
        });
        if (!messageId) {
          replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot App 未确认提交，请先核对原生会话再重试。", 502);
          return;
        }
        accepted = true;
        socket.end(JSON.stringify({
          ok: true,
          sessionId,
          messageId,
          clientTurnId,
          activeTurnId: activeTurnId() || null,
          canSteer: canSteerTurn(),
        }) + "\n");
      } catch {
        replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot App 未确认提交，请先核对原生会话再重试。", 502);
      } finally {
        if (!accepted && activeInteractionId === clientTurnId) activeInteractionId = "";
        sending = false;
      }
      return;
    }

    if (operation === "abort") {
      if (typeof session.abort !== "function") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 会话不支持远程中断。", 501);
        return;
      }
      const previousTurnId = activeTurnId() || null;
      await session.abort();
      if (typeof session.rpc?.cancelAllBackgroundAgents === "function") {
        await session.rpc.cancelAllBackgroundAgents().catch(() => {});
      }
      abortedInteractionId = activeInteractionId;
      activeInteractionId = "";
      activeSubagents.clear();
      activeRootTools.clear();
      pendingWaitingIds.clear();
      lastAssistantWasFinal = false;
      socket.end(JSON.stringify({ ok: true, aborted: true, previousTurnId }) + "\n");
      return;
    }

    if (operation === "rename") {
      const title = typeof request.title === "string" ? request.title.trim() : "";
      if (!title || title.length > 300) {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_INVALID", "会话标题无效。", 400);
        return;
      }
      if (typeof session.rpc?.workspaces?.updateMetadata !== "function") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 会话不支持原生标题更新。", 501);
        return;
      }
      await session.rpc.workspaces.updateMetadata({ name: title });
      socket.end(JSON.stringify({ ok: true, title }) + "\n");
      return;
    }

    if (operation === "listInteractions") {
      if (typeof ui?.snapshot !== "function" && typeof perms?.pendingRequests !== "function") {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 未提供原生交互接口。", 501);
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
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_INVALID", "原生交互请求或回复无效。", 400);
        return;
      }
      let answered;
      if (operation === "replyElicitation") {
        if (typeof ui?.handlePendingElicitation !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 未提供原生交互接口。", 501);
          return;
        }
        answered = await ui.handlePendingElicitation({ requestId, result: request.result });
      } else if (operation === "replyUserInput") {
        if (typeof ui?.handlePendingUserInput !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 未提供原生交互接口。", 501);
          return;
        }
        answered = await ui.handlePendingUserInput({ requestId, response: request.result });
      } else if (operation === "replyPermission") {
        if (typeof perms?.handlePendingPermissionRequest !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 未提供原生权限接口。", 501);
          return;
        }
        answered = await perms.handlePendingPermissionRequest({ requestId, result: request.result });
      } else {
        if (typeof ui?.handlePendingExitPlanMode !== "function") {
          replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 未提供原生退出计划接口。", 501);
          return;
        }
        answered = await ui.handlePendingExitPlanMode({ requestId, response: request.result });
      }
      if (answered?.success === true) {
        socket.end(JSON.stringify({ ok: true }) + "\n");
        return;
      }
      if (answered?.success === false) {
        replyError(socket, "COPILOT_DESKTOP_INTERACTION_GONE", "原生交互请求已结束或已被其他客户端回复。", 404);
        return;
      }
      replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNCONFIRMED", "Copilot App 未确认原生交互请求，请在 App 内查看。", 502);
      return;
    }
    replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNSUPPORTED", "当前 Copilot App 未提供原生交互接口。", 501);
  } catch {
    replyError(socket, "COPILOT_DESKTOP_INTERACTION_UNCONFIRMED", "Copilot App 未确认原生交互请求，请在 App 内查看。", 502);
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
    await handleOperationRequest(socket, request);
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
  if (!canSteerTurn()) {
    replyError(socket, "COPILOT_DESKTOP_STEER_REQUIRES_QUEUE", "Use queued delivery for this Copilot Desktop turn.", 409);
    return;
  }

  sending = true;
  const clientTurnId = randomUUID();
  let confirm;
  const delivered = new Promise((resolve) => { confirm = resolve; });
  pendingSteer = { clientTurnId, confirm };
  let timer;
  try {
    const messageId = await session.send({ prompt, mode: "immediate", clientTurnId });
    if (!messageId) {
      replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot App 未确认提交，请先核对原生会话再重试。", 502);
      return;
    }
    timer = setTimeout(() => confirm("pending"), 1200);
    timer.unref?.();
    const delivery = await delivered;
    socket.end(JSON.stringify({ ok: true, messageId, delivery: delivery || "pending" }) + "\n");
  } catch {
    replyError(socket, "COPILOT_DESKTOP_STEER_UNCONFIRMED", "Copilot App 未确认提交，请先核对原生会话再重试。", 502);
  } finally {
    clearTimeout(timer);
    if (pendingSteer?.clientTurnId === clientTurnId) pendingSteer = null;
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
process.once("SIGINT", () => {
  removeSocket();
  process.kill(process.pid, "SIGINT");
});
process.once("SIGHUP", () => {
  removeSocket();
  process.kill(process.pid, "SIGHUP");
});
