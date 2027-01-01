import fs from "node:fs/promises";
import { stripWinVerbatimPrefix } from "../lib/platform.mjs";
import { scrubSecrets } from "../lib/security.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import { advanceCopilotDesktopTurn } from "../lib/copilot-session-status.mjs";
import { mergeAssistantText } from "./transcript.mjs";

export const REASONING_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export function normalizeCopilotEffort(value) {
  const effort = String(value || "").trim().toLowerCase();
  return REASONING_EFFORTS.includes(effort) ? effort : "";
}
export const MAX_EVENTS_BYTES = 32 * 1024 * 1024;
const MAX_EVENTS_HEAD_BYTES = 65_536;

export async function readBoundedText(filePath, maxBytes = MAX_EVENTS_BYTES) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (maxBytes === Infinity) return handle.readFile("utf8");
    const size = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - size);
    let headPrefix = "";
    if (offset > 0) {
      const headLen = Math.min(MAX_EVENTS_HEAD_BYTES, offset);
      const headBuf = Buffer.alloc(headLen);
      const { bytesRead: headRead } = await handle.read(headBuf, 0, headLen, 0);
      const rawHead = headBuf.subarray(0, headRead).toString("utf8");
      const lastNl = rawHead.lastIndexOf("\n");
      if (lastNl > 0) {
        headPrefix = rawHead.slice(0, lastNl + 1);
      }
    }
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const idx = text.indexOf("\n");
      if (idx >= 0) text = text.slice(idx + 1);
    }
    return headPrefix ? headPrefix + text : text;
  } finally {
    await handle.close();
  }
}

function formatCopilotToolArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === "") return "";
  if (typeof rawArgs === "string") return rawArgs;
  try {
    return JSON.stringify(rawArgs, null, 2);
  } catch {
    return String(rawArgs);
  }
}

function copilotMessageContent(data) {
  if (typeof data?.content === 'string') return data.content;
  if (Array.isArray(data?.content)) return data.content.map((block) => typeof block === 'string' ? block : block?.text || '').filter(Boolean).join(String.fromCharCode(10));
  return typeof data?.text === 'string' ? data.text : '';
}

export function parseCopilotEvents(rawText, sessionId, stat) {
  const messages = [];
  const toolItemsByCallId = new Map();
  const assistantIndexById = new Map();
  const seenReasoning = new Set();
  let rootInteractionId = '';
  let title = "";
  let cwd = "";
  let model = "claude-sonnet-4.5";
  let selectedModel = "";
  let reasoningEffort = "";
  let updatedAtMs = Math.floor(stat.mtimeMs || Date.now());
  let createdAtMs = Math.floor(stat.birthtimeMs || updatedAtMs);
  let desktopTurn = null;
  let desktopTurnState = null;
  let interruptedAtMs = 0;
  let nativeInterruptedAtMs = 0;

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = evt.timestamp ? Date.parse(evt.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (ts < createdAtMs) createdAtMs = ts;
      if (ts > updatedAtMs) updatedAtMs = ts;
    }
    if (evt.data?.cwd) cwd = stripWinVerbatimPrefix(String(evt.data.cwd));
    if (evt.data?.model) model = String(evt.data.model);
    const data = evt.data || {};
    const interactionId = String(data.interactionId || evt.interactionId || '').trim();
    desktopTurnState = advanceCopilotDesktopTurn(desktopTurnState, evt, ts);
    if (!evt.agentId && !data.parentToolCallId) {
      const promptId = evt.type === "user.message" && data.delivery !== "steering"
        ? data.interactionId || evt.id
        : evt.type === "assistant.turn_start" ? data.interactionId : "";
      if (promptId) {
        const nextId = "desktop:" + promptId;
        if (desktopTurn?.id !== nextId) desktopTurn = { id: nextId, endedAtMs: 0, interrupted: false };
        rootInteractionId = interactionId || String(promptId);
        interruptedAtMs = 0;
        nativeInterruptedAtMs = 0;
        seenReasoning.clear();
      } else if (desktopTurn && (evt.type === "assistant.turn_end" || evt.type === "abort")) {
        desktopTurn.endedAtMs = Number.isFinite(ts) ? ts : updatedAtMs;
        desktopTurn.interrupted ||= evt.type === "abort";
        if (evt.type === "abort" && Number.isFinite(ts)) interruptedAtMs = ts;
      } else if (evt.type === "session.shutdown" && Number.isFinite(ts) && interruptedAtMs && ts >= interruptedAtMs) {
        nativeInterruptedAtMs = interruptedAtMs;
      }
    }
    if (desktopTurnState) {
      if (!desktopTurn && desktopTurnState.id) {
        desktopTurn = { id: desktopTurnState.id, endedAtMs: 0, interrupted: false };
      }
      if (desktopTurn) {
        desktopTurn.startedAtMs = desktopTurnState.startedAtMs || 0;
        desktopTurn.settledAtMs = desktopTurnState.settledAtMs || 0;
        desktopTurn.lastWorkAtMs = desktopTurnState.lastWorkAtMs || 0;
        desktopTurn.waitingInput = Boolean(desktopTurnState.waitingInput);
        desktopTurn.fusionActive = Boolean(desktopTurnState.fusionActive);
        desktopTurn.shutdownConfirmed = Boolean(desktopTurnState.shutdownConfirmed);
        desktopTurn.interrupted = Boolean(desktopTurn.interrupted || desktopTurnState.interrupted);
        desktopTurn.errored = Boolean(desktopTurnState.errored);
        desktopTurn.errorText = desktopTurnState.errorText ? scrubSecrets(desktopTurnState.errorText) : "";
        desktopTurn.activeSubagents = Array.isArray(desktopTurnState.activeSubagents) ? desktopTurnState.activeSubagents.slice() : [];
        desktopTurn.activeAttachedShells = Array.isArray(desktopTurnState.activeAttachedShells) ? desktopTurnState.activeAttachedShells.slice() : [];
      }
    }
    if (evt.type === "session.start" || evt.type === "session.resume" ||
      (evt.type === "session.model_change" && evt.data?.source !== "agent")) {
      const nextModel = String(data.selectedModel || data.newModel || data.model || selectedModel);
      if (data.reasoningEffort !== undefined || nextModel !== selectedModel) {
        reasoningEffort = normalizeCopilotEffort(data.reasoningEffort);
      }
      selectedModel = nextModel;
    } else if (evt.type === "session.auto_mode_resolved" && (!selectedModel || selectedModel === "auto")) {
      selectedModel = String(evt.data?.chosenModel || selectedModel);
    }

    if (data.parentToolCallId) continue;
    const msgTs = Number.isFinite(ts) ? ts : updatedAtMs;

    if (evt.type === "user.message") {
      const text = sanitizeMessageText(copilotMessageContent(data), { role: "user" }).trim();
      if (!text) continue;
      if (!title) title = text.slice(0, 72);
      messages.push({
        id: evt.id || `u_${messages.length + 1}`,
        role: "user",
        text,
        ...((interactionId || (data.delivery === 'steering' && rootInteractionId)) ? { turnId: 'desktop:' + (interactionId || rootInteractionId) } : {}),
        ...(data.delivery === "steering" ? { delivery: 'steering', steering: true }
          : data.delivery === "queued" ? { delivery: 'queued' } : {}),
        status: "completed",
        createdAtMs: msgTs
      });
    } else if (evt.type === 'assistant.reasoning') {
      const text = sanitizeMessageText(String(data.content || data.reasoningText || data.text || ''), { role: 'reasoning' }).trim();
      if (text && !seenReasoning.has(text)) {
        seenReasoning.add(text);
        messages.push({ id: data.reasoningId || evt.id || `reason_${messages.length + 1}`, role: 'reasoning', title: 'Reasoning', text, status: 'completed', createdAtMs: msgTs, collapsible: true });
      }
    } else if (evt.type === "assistant.message") {
      const baseId = evt.id || `a_${messages.length + 1}`;
      if (typeof data.reasoningText === "string" && data.reasoningText.trim()) {
        const reason = scrubSecrets(data.reasoningText.trim());
        if (!seenReasoning.has(reason)) {
          seenReasoning.add(reason);
          messages.push({
          id: `${baseId}:reasoning`,
          role: "reasoning",
          title: "Reasoning",
          text: reason,
          status: "completed",
          createdAtMs: msgTs,
          collapsible: true
        });
        }
      }
      if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) {
        for (let idx = 0; idx < data.toolRequests.length; idx += 1) {
          const req = data.toolRequests[idx];
          if (!req || typeof req !== "object") continue;
          const callId = String(req.toolCallId || req.id || "").trim();
          const toolName = String(req.name || req.toolName || "tool");
          const argText = formatCopilotToolArgs(req.arguments);
          const item = {
            id: callId || `${baseId}:tool:${idx + 1}`,
            role: "tool",
            title: toolName,
            text: scrubSecrets(argText || toolName),
            status: "completed",
            createdAtMs: msgTs,
            collapsible: true
          };
          messages.push(item);
          if (callId) toolItemsByCallId.set(callId, item);
        }
      }
      const content = copilotMessageContent(data);
      if (content) {
        const text = sanitizeMessageText(content, { role: "assistant" }).trim();
        if (text) {
          const id = data.messageId || baseId;
          const existing = assistantIndexById.get(id);
          const turnId = interactionId || rootInteractionId;
          if (existing !== undefined && messages[existing]) {
            messages[existing].text = mergeAssistantText(messages[existing].text, text);
            if (turnId) messages[existing].turnId = 'desktop:' + turnId;
          } else {
          assistantIndexById.set(id, messages.length);
          messages.push({
            id,
            role: "assistant",
            text,
            ...(turnId ? { turnId: 'desktop:' + turnId } : {}),
            ...(data.phase ? { phase: String(data.phase) } : {}),
            status: "completed",
            createdAtMs: msgTs
          });
          }
        }
      }
    } else if (evt.type === "tool.execution_start") {
      const callId = String(data.toolCallId || "").trim();
      if (callId && toolItemsByCallId.has(callId)) continue;
      const toolName = String(data.toolName || data.mcpToolName || "tool");
      const argText = formatCopilotToolArgs(data.arguments);
      const item = {
        id: callId || evt.id || `tool_${messages.length + 1}`,
        role: "tool",
        title: toolName,
        text: scrubSecrets(argText || toolName),
        status: "completed",
        createdAtMs: msgTs,
        collapsible: true
      };
      messages.push(item);
      if (callId) toolItemsByCallId.set(callId, item);
    } else if (evt.type === "tool.execution_complete") {
      const callId = String(data.toolCallId || "").trim();
      const existing = callId ? toolItemsByCallId.get(callId) : null;
      if (existing) {
        if (data.success === false) existing.status = "error";
        const rawOut =
          typeof data.result?.content === "string"
            ? data.result.content
            : typeof data.error?.message === "string"
            ? data.error.message
            : "";
        if (rawOut.trim()) {
          const snippet = scrubSecrets(rawOut.trim().slice(0, 1600));
          existing.text = existing.text ? `${existing.text}\n\n---\n${snippet}` : snippet;
        }
      }
    }
  }

  let previewSource = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "assistant" || messages[i].role === "user") {
      previewSource = messages[i];
      break;
    }
  }
  const last = previewSource || messages[messages.length - 1];
  return {
    session: {
      id: sessionId,
      nativeSessionId: sessionId,
      nativeClient: "copilot",
      nativeResumeMode: "after-turn",
      harness: "copilot",
      title: title || `Copilot ${sessionId.slice(0, 12)}`,
      preview: toPlainPreview(last?.text || "", 140),
      cwd: cwd || process.cwd(),
      projectCwd: cwd,
      model: selectedModel || model,
      reasoningEffort,
      status: "idle",
      createdAtMs,
      updatedAtMs,
      stepCount: messages.length,
      totalMessageCount: messages.length
    },
    messages,
    desktopTurn,
    nativeInterruptedAtMs,
  };
}
