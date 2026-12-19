export function isCopilotFinalAssistantMessage(data = {}) {
  if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) return false;
  const phase = String(data.phase || "").toLowerCase();
  if (phase && !["final", "final_answer", "answer"].includes(phase)) return false;
  const content = Array.isArray(data.content)
    ? data.content.map((part) => typeof part === "string" ? part : part?.type === "text" ? part.text : "").join("")
    : typeof data.content === "string" ? data.content : "";
  return Boolean(content.trim());
}

export function advanceCopilotDesktopTurn(previous, event, timestampMs = 0) {
  const state = previous || {};
  const data = event?.data || {};
  if (!event || event.agentId || data.parentToolCallId || String(data.source || "").startsWith("agent-")) return state;
  const type = event.type;
  const turnId = data.turnId == null ? "" : String(data.turnId);
  const interactionId = data.interactionId || (type === "user.message" ? event.id : "");
  const ts = Number.isFinite(timestampMs) ? timestampMs : 0;
  const next = { ...state };
  if (type === "user.message" || (type === "assistant.turn_start" && interactionId)) {
    if (type === "user.message" && data.delivery === "steering" && state.id) {
      if (state.settledAtMs) {
        next.startedAtMs = ts;
        next.settledAtMs = 0;
        next.endedAtMs = 0;
        next.interrupted = false;
      }
    } else if (interactionId) {
      const id = "desktop:" + interactionId;
      if (state.id !== id) {
        next.id = id;
        next.interrupted = false;
        next.waitingInput = false;
      }
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
      next.finalAssistantTurn = "";
    }
  } else if (type === "assistant.message") {
    if (state.settledAtMs && (!state.finalAssistantTurn || state.finalAssistantTurn !== (turnId || "__no_turn__"))) {
      next.startedAtMs = ts;
      next.settledAtMs = 0;
      next.endedAtMs = 0;
    }
    if (isCopilotFinalAssistantMessage(data)) next.finalAssistantTurn = turnId || "__no_turn__";
    else next.finalAssistantTurn = "";
  } else if (["assistant.message_delta", "assistant.delta", "content.delta", "tool.execution_start"].includes(type) && state.settledAtMs) {
    next.startedAtMs = ts;
    next.settledAtMs = 0;
    next.endedAtMs = 0;
    next.finalAssistantTurn = "";
  } else if (type === "assistant.turn_end") {
    if (state.id) {
      next.endedAtMs = ts;
      if (state.finalAssistantTurn && state.finalAssistantTurn === (turnId || "__no_turn__")) {
        next.settledAtMs = ts;
      }
    }
  } else if (["user_input.requested", "elicitation.requested"].includes(type)) {
    next.waitingInput = true;
  } else if (["user_input.completed", "elicitation.completed", "human_response.recorded"].includes(type)) {
    next.waitingInput = false;
  } else if (type === "abort" || type === "session.error" || type === "assistant.idle" || type === "session.idle" || type === "session.shutdown") {
    if (state.id) {
      if (type === "abort") next.interrupted = true;
      next.settledAtMs = ts;
    }
  } else if (type === "hook.start" && String(data.hookType || "") === "agentStop") {
    if (state.id && !state.waitingInput) next.settledAtMs = ts;
  } else if (type === "session.usage_checkpoint") {
    if (state.id && state.finalAssistantTurn && !state.waitingInput) next.settledAtMs = ts;
  }
  return next;
}

export function resolveCopilotDesktopRunning({ nativeRunning = false, activity = null, turn = null, ownRunning = false, nowMs = Date.now() } = {}) {
  if (ownRunning) return true;
  const started = Number(turn?.startedAtMs || 0);
  const settled = Number(turn?.settledAtMs || 0);
  if (settled && settled >= started) return false;
  if (activity && typeof activity.running === "boolean") {
    if (activity.running) return true;
    const activityAt = Number(activity.updatedAtMs || 0);
    if (started && started > activityAt) return Boolean(nativeRunning) || Boolean(turn?.id && nowMs - started < 60_000);
    return false;
  }
  return Boolean(nativeRunning);
}
