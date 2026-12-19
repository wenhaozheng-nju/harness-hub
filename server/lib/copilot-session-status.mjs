export function isCopilotFinalAssistantMessage(data = {}) {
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

function addUnique(list, item) {
  const value = String(item || "").trim();
  if (!value) return Array.isArray(list) ? list : [];
  const next = Array.isArray(list) ? list.slice() : [];
  if (!next.includes(value)) next.push(value);
  return next;
}

function removeValue(list, item) {
  const value = String(item || "").trim();
  if (!Array.isArray(list) || !value) return Array.isArray(list) ? list : [];
  return list.filter((entry) => entry !== value);
}

function hasPendingWork(state) {
  return Boolean(
    (state.activeSubagents && state.activeSubagents.length > 0) ||
    (state.activeRootTools && state.activeRootTools.length > 0) ||
    (state.activeAttachedShells && state.activeAttachedShells.length > 0) ||
    state.waitingInput
  );
}

function extractShellIdFromEvent(data) {
  const direct = data?.shellId || data?.kind?.shellId || data?.result?.shellId;
  if (direct != null && String(direct).trim()) return String(direct).trim();
  const content = typeof data?.result?.content === "string" ? data.result.content : "";
  const match = content.match(/\bshell(?:[_\s-]?id)?["'\s:=]+([a-zA-Z0-9_-]+)/i);
  return match ? match[1] : "";
}

function waitingKeyFor(prefix, data, event) {
  const id = data?.requestId || data?.toolCallId || event?.id || "";
  return id ? `${prefix}:${id}` : prefix;
}

export function advanceCopilotDesktopTurn(previous, event, timestampMs = 0) {
  const state = previous || {};
  const data = event?.data || {};
  if (!event) return state;
  const type = event.type;
  const ts = Number.isFinite(timestampMs) ? timestampMs : 0;

  if (type === "subagent.started") {
    const subKey = data.agentId || event.agentId || data.toolCallId || "";
    const next = {
      ...state,
      activeSubagents: addUnique(state.activeSubagents, subKey),
      settledAtMs: 0,
      endedAtMs: 0,
      shutdownConfirmed: false,
    };
    return next;
  }
  if (type === "subagent.completed" || type === "subagent.failed") {
    const subKey = data.agentId || event.agentId || data.toolCallId || "";
    let nextSubs = removeValue(state.activeSubagents, subKey);
    if (data.toolCallId && data.toolCallId !== subKey) {
      nextSubs = removeValue(nextSubs, data.toolCallId);
    }
    if (event.agentId && event.agentId !== subKey) {
      nextSubs = removeValue(nextSubs, event.agentId);
    }
    return { ...state, activeSubagents: nextSubs };
  }

  if (event.agentId || data.parentToolCallId || String(data.source || "").startsWith("agent-")) {
    return state;
  }

  const turnId = data.turnId == null ? "" : String(data.turnId);
  const interactionId = data.interactionId || (type === "user.message" ? event.id : "");
  const next = {
    ...state,
    ...(Array.isArray(state.activeSubagents) ? { activeSubagents: state.activeSubagents.slice() } : {}),
    ...(Array.isArray(state.activeRootTools) ? { activeRootTools: state.activeRootTools.slice() } : {}),
    ...(Array.isArray(state.activeAttachedShells) ? { activeAttachedShells: state.activeAttachedShells.slice() } : {}),
    ...(Array.isArray(state.pendingWaitingIds) ? { pendingWaitingIds: state.pendingWaitingIds.slice() } : {}),
  };

  if (type === "session.fusion_resolved") {
    next.fusionActive = true;
  } else if (type === "session.fusion_completed") {
    next.fusionActive = false;
  } else if (type === "user.message") {
    next.abortedInteractionId = "";
    next.shutdownConfirmed = false;
    if ((data.delivery === "steering" || data.delivery === "queued") && state.id) {
      if (state.settledAtMs || data.delivery === "queued") {
        next.startedAtMs = ts;
        next.settledAtMs = 0;
        next.endedAtMs = 0;
        next.interrupted = false;
        next.finalAssistantTurn = "";
      }
    } else if (interactionId) {
      const id = "desktop:" + interactionId;
      if (state.id !== id) {
        next.id = id;
        if (state.id) next.fusionActive = false;
        next.interrupted = false;
        next.waitingInput = false;
        next.pendingWaitingIds = [];
        next.activeRootTools = [];
      }
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.finalAssistantTurn = "";
    }
  } else if (type === "assistant.turn_start") {
    const incomingId = interactionId ? "desktop:" + interactionId : "";
    if (incomingId && state.abortedInteractionId && state.abortedInteractionId === interactionId) {
      return state;
    }
    if (incomingId || (state.id && state.settledAtMs)) {
      if (incomingId && state.id !== incomingId) {
        next.id = incomingId;
        if (state.id) next.fusionActive = false;
        next.interrupted = false;
        next.waitingInput = false;
        next.pendingWaitingIds = [];
        next.abortedInteractionId = "";
      }
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.finalAssistantTurn = "";
      next.shutdownConfirmed = false;
    }
  } else if (type === "assistant.message") {
    if (state.settledAtMs && (!state.finalAssistantTurn || state.finalAssistantTurn !== (turnId || "__no_turn__"))) {
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.shutdownConfirmed = false;
    }
    if (isCopilotFinalAssistantMessage(data)) next.finalAssistantTurn = turnId || "__no_turn__";
    else next.finalAssistantTurn = "";
  } else if (type === "tool.execution_start") {
    const callId = data.toolCallId || event.id || "";
    if (callId) next.activeRootTools = addUnique(next.activeRootTools, callId);
    if (data.toolName === "bash" && data.arguments?.mode === "async") {
      const shId = extractShellIdFromEvent(data);
      if (shId) next.activeAttachedShells = addUnique(next.activeAttachedShells, shId);
    }
    if (state.settledAtMs) {
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.finalAssistantTurn = "";
      next.shutdownConfirmed = false;
    }
  } else if (type === "tool.execution_complete") {
    const callId = data.toolCallId || event.id || "";
    if (callId) next.activeRootTools = removeValue(next.activeRootTools, callId);
    const resultContent = typeof data.result?.content === "string" ? data.result.content : "";
    if (data.toolName === "bash" || /shell.*(?:started|running).*(?:background|async)/i.test(resultContent)) {
      if (data.arguments?.mode === "async" || /started.*background|running.*in background|detached\s*:\s*false/i.test(resultContent)) {
        const shId = extractShellIdFromEvent(data);
        if (shId && !/detached\s*:\s*true/i.test(resultContent)) {
          next.activeAttachedShells = addUnique(next.activeAttachedShells, shId);
        }
      }
    }
    if (data.toolName === "stop_bash") {
      const shId = extractShellIdFromEvent(data);
      if (shId) next.activeAttachedShells = removeValue(next.activeAttachedShells, shId);
    }
    if (state.settledAtMs) {
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.finalAssistantTurn = "";
      next.shutdownConfirmed = false;
    }
  } else if (type === "system.notification") {
    if (data.kind?.type === "shell_completed" || data.kind?.type === "shell_failed" || data.kind?.type === "shell_killed") {
      const shId = extractShellIdFromEvent(data);
      if (shId) next.activeAttachedShells = removeValue(next.activeAttachedShells, shId);
    }
    if (state.id && state.settledAtMs) {
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.finalAssistantTurn = "";
      next.shutdownConfirmed = false;
    }
  } else if ([
    "assistant.message_delta",
    "assistant.delta",
    "content.delta",
    "assistant.message_start",
    "assistant.reasoning",
    "assistant.reasoning_delta",
    "session.compaction_start",
  ].includes(type) && state.settledAtMs) {
    next.startedAtMs = ts;
    next.settledAtMs = 0;
    next.endedAtMs = 0;
    next.finalAssistantTurn = "";
    next.shutdownConfirmed = false;
  } else if (type === "assistant.turn_end") {
    if (state.id) {
      next.endedAtMs = ts;
      if (state.finalAssistantTurn && state.finalAssistantTurn === (turnId || "__no_turn__") && !hasPendingWork(next)) {
        next.settledAtMs = ts;
      }
    }
  } else if (WAITING_REQUEST_EVENTS.has(type)) {
    const prefix = WAITING_REQUEST_EVENTS.get(type);
    const wKey = waitingKeyFor(prefix, data, event);
    next.pendingWaitingIds = addUnique(next.pendingWaitingIds, wKey);
    next.waitingInput = next.pendingWaitingIds.length > 0;
  } else if (WAITING_COMPLETED_EVENTS.has(type)) {
    const prefix = WAITING_COMPLETED_EVENTS.get(type);
    const wKey = waitingKeyFor(prefix, data, event);
    let ids = removeValue(next.pendingWaitingIds, wKey);
    if (type === "human_response.recorded" && data.requestId) {
      ids = removeValue(ids, `elicitation:${data.requestId}`);
      ids = removeValue(ids, `user_input:${data.requestId}`);
    }
    if (!data.requestId && !data.toolCallId) {
      ids = ids.filter((entry) => !entry.startsWith(`${prefix}:`) && entry !== prefix);
    }
    next.pendingWaitingIds = ids;
    next.waitingInput = next.pendingWaitingIds.length > 0;
  } else if (type === "abort" || type === "session.error" || type === "session.shutdown") {
    next.fusionActive = false;
    if (state.id || type === "session.shutdown") {
      if (type === "abort") {
        next.interrupted = true;
        const rawInteraction = state.id ? state.id.replace(/^desktop:/, "") : "";
        next.abortedInteractionId = data.interactionId || rawInteraction;
      }
      if (type === "session.shutdown") next.shutdownConfirmed = true;
      next.settledAtMs = ts || Date.now();
      next.activeSubagents = [];
      next.activeRootTools = [];
      next.activeAttachedShells = [];
      next.pendingWaitingIds = [];
      next.waitingInput = false;
    }
  } else if (type === "session.idle") {
    if (state.id) {
      next.settledAtMs = ts || Date.now();
      next.activeSubagents = [];
      next.activeRootTools = [];
      next.activeAttachedShells = [];
      next.pendingWaitingIds = [];
      next.waitingInput = false;
    }
  } else if (type === "assistant.idle") {
    // Ephemeral main-loop pause; background subagents or attached async shells may still be running.
    if (state.id && state.finalAssistantTurn && !hasPendingWork(next)) {
      next.endedAtMs = ts || next.endedAtMs || 0;
    }
  } else if (type === "hook.start" && String(data.hookType || "") === "agentStop") {
    if (state.id && !hasPendingWork(next)) next.settledAtMs = ts;
  } else if (type === "session.usage_checkpoint") {
    if (state.id && state.finalAssistantTurn && !hasPendingWork(next)) next.settledAtMs = ts;
  }
  return next;
}

export function resolveCopilotDesktopRunning({ nativeRunning = false, activity = null, turn = null, ownRunning = false, nowMs = Date.now() } = {}) {
  if (ownRunning) return true;
  const started = Number(turn?.startedAtMs || 0);
  const settled = Number(turn?.settledAtMs || 0);
  const hasTurnPendingWork = Boolean(
    !turn?.shutdownConfirmed &&
    !turn?.interrupted &&
    ((turn?.activeSubagents?.length || 0) > 0 ||
      (turn?.activeAttachedShells?.length || 0) > 0 ||
      turn?.waitingInput)
  );
  if (hasTurnPendingWork) return true;
  if (activity && typeof activity.running === "boolean") {
    const activityAt = Number(activity.updatedAtMs || 0);
    if (activity.running) {
      if (
        activity.phase === "awaiting_idle" ||
        activity.hasBackgroundWork === true ||
        !settled ||
        activityAt > settled
      ) {
        return true;
      }
    } else if (settled && settled >= started) {
      return false;
    }
    if (settled && settled >= started) return false;
    if (started && started > activityAt) return Boolean(nativeRunning) || Boolean(turn?.id && nowMs - started < 60_000);
    return false;
  }
  if (settled && settled >= started) return false;
  return Boolean(nativeRunning);
}
