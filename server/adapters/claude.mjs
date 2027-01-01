import crypto from "node:crypto";
import { watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  canonicalizeExistingPath,
  execCliFile,
  spawnCli,
  stripWinVerbatimPrefix,
  terminateChildProcessTree,
  writeFileAtomic
} from "../lib/platform.mjs";
import {
  assertPathUnderRoots,
  canUseFullAccess,
  safeSessionFilename,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { sanitizeMessageText, toPlainPreview } from "../lib/sanitize.mjs";
import { assertDispatchModelAllowed } from "../lib/model-scoring.mjs";
import { sameSessionWorkspace } from "../lib/session-workspace.mjs";
import {
  deduplicateDatedModelSnapshots,
  formatHumanModelName,
  sanitizeChatModelCatalog,
} from "../lib/model-catalog-utils.mjs";
import { normalizeUserInputAnswers } from "../lib/interactions.mjs";
import { createCliFlagProbe, createCliHelpProbe } from "../lib/native-cli-capabilities.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";
import {
  claudeDesktopResumeUrl, claudeDesktopTurnId, isClaudeDesktopOwner, isClaudeDesktopWaiting,
  observeClaudeDesktopReply, readClaudeDesktopPeer, readClaudeDesktopPeerInput,
  stopClaudeDesktopReceiptListeners, submitClaudeDesktopText,
} from "./claude-desktop-peer.mjs";
import { startClaudeDesktopQuestions } from "./claude-desktop-questions.mjs";
import { mergeHubAndNativeMessages, sliceMessagesPreservingTurns } from "./transcript.mjs";

const SAFE_MODES = Object.freeze(["plan", "default", "manual", "acceptEdits", "auto", "dontAsk", "bypassPermissions"]);
const REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const MAX_JSONL_BYTES = 1_500_000;
const MAX_SCANNED_FILES = 60;
const NATIVE_AGENT_ID = /^[a-f0-9]{8}$/i;
const NATIVE_SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function claudeError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function summarizeClaudeToolInput(tool, input) {
  if (!input || typeof input !== "object") return tool ? `Tool: ${tool}` : "";
  if (input.command) return String(input.command).slice(0, 600);
  if (input.file_path || input.path) return String(input.file_path || input.path).slice(0, 300);
  if (input.url) return String(input.url).slice(0, 300);
  try {
    return JSON.stringify(input).slice(0, 400);
  } catch {
    return "";
  }
}

export function createClaudeInteractionChannel({ runId = "", getSessionId = () => "", emit = () => {}, send = async () => {} } = {}) {
  const pending = new Map();

  const emitResolved = (interaction, reason) =>
    emit({
      type: "interaction.resolved",
      harness: "claude",
      sessionId: interaction.sessionId,
      runId,
      requestId: interaction.requestId,
      reason,
    });

  function acceptFrame(frame) {
    if (!frame || typeof frame !== "object") return false;
    if (frame.type === "control_cancel_request") {
      const requestId = `claude:${runId}:${String(frame.request_id || "")}`;
      const existing = pending.get(requestId);
      if (existing) {
        pending.delete(requestId);
        emitResolved(existing.interaction, "cancelled_by_native");
      }
      return true;
    }
    if (frame.type !== "control_request") return false;
    const rawId = String(frame.request_id || "").trim();
    const req = frame.request;
    if (!rawId || req?.subtype !== "can_use_tool") return false;
    const tool = String(req.tool_name || "").trim();
    const input = req.input && typeof req.input === "object" && !Array.isArray(req.input) ? req.input : {};
    const sessionId = String(getSessionId() || "");
    const requestId = `claude:${runId}:${rawId}`;
    if (pending.has(requestId)) return true;

    if (tool === "AskUserQuestion") {
      const questions = (Array.isArray(input.questions) ? input.questions : [])
        .map((q, idx) => ({
          id: `q${idx + 1}`,
          header: String(q?.header || `Question ${idx + 1}`),
          question: String(q?.question || q?.title || "").trim(),
          options: (Array.isArray(q?.options) ? q.options : [])
            .map((o) =>
              typeof o === "string"
                ? { label: o.trim(), description: "" }
                : {
                    label: String(o?.label ?? o?.title ?? o?.text ?? o?.value ?? "").trim(),
                    description: String(o?.description || ""),
                    ...(typeof o?.value === "string" && o.value ? { value: o.value } : {}),
                  }
            )
            .filter((o) => o.label),
          multiSelect: q?.multiSelect === true || q?.isMultiSelect === true,
          allowFreeform: true,
          isOther: true,
        }))
        .filter((q) => q.question);
      if (!questions.length) {
        send({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: rawId,
            response: { behavior: "deny", message: "AskUserQuestion contained no answerable questions" },
          },
        }).catch(() => {});
        return true;
      }
      const interaction = {
        requestId,
        rawRequestId: rawId,
        harness: "claude",
        sessionId,
        runId,
        kind: "user_input",
        title: questions[0].header || "Claude awaits your input",
        prompt: String(req.decision_reason || ""),
        questions,
        actions: [{ id: "dismiss", label: "Cancel", style: "secondary" }],
        details: { tool: "AskUserQuestion", toolName: "AskUserQuestion" },
        createdAt: Date.now(),
      };
      pending.set(requestId, { interaction, input, sending: false });
      emit({ type: "interaction.requested", harness: "claude", sessionId, runId, interaction });
      return true;
    }

    const isExitPlan = tool === "ExitPlanMode";
    const fileTarget = input.file_path || input.path ? [String(input.file_path || input.path)] : undefined;
    const interaction = {
      requestId,
      rawRequestId: rawId,
      harness: "claude",
      sessionId,
      runId,
      kind: isExitPlan ? "exit_plan_mode" : "approval",
      title: isExitPlan
        ? "Claude completed a plan and awaits confirmation"
        : `Claude requests tool approval: ${tool || "tool"}`,
      reason: String(req.decision_reason || (isExitPlan ? "" : summarizeClaudeToolInput(tool, input))),
      ...(isExitPlan
        ? { plan: String(input.plan || ""), planMarkdown: String(input.plan || "") }
        : {
            ...(input.command ? { command: String(input.command) } : {}),
            ...(fileTarget ? { files: fileTarget } : {}),
          }),
      actions: isExitPlan
        ? [
            { id: "accept", label: "Approve Plan", style: "primary" },
            { id: "decline", label: "Request Changes", style: "danger" },
          ]
        : [
            { id: "accept", label: "Approve", style: "primary" },
            { id: "decline", label: "Deny", style: "danger" },
          ],
      details: {
        tool,
        toolName: tool,
        ...(input.command ? { command: String(input.command) } : {}),
        ...(fileTarget ? { files: fileTarget } : {}),
      },
      createdAt: Date.now(),
    };
    pending.set(requestId, { interaction, input, sending: false });
    emit({ type: "interaction.requested", harness: "claude", sessionId, runId, interaction });
    return true;
  }

  async function respond({ requestId, sessionId, body } = {}) {
    const current = pending.get(requestId);
    if (!current) {
      return {
        ok: false,
        notFound: true,
        statusCode: 404,
        error: "This Claude interaction has already completed or expired.",
      };
    }
    const { interaction, input } = current;
    if (sessionId && interaction.sessionId && sessionId !== interaction.sessionId) {
      return { ok: false, notFound: true, statusCode: 404, error: "Claude interaction session mismatch." };
    }
    if (current.sending) {
      return { ok: false, statusCode: 409, error: "Claude interaction response is already being sent." };
    }
    const rawDecision = String(body?.decision || body?.action || "").trim().toLowerCase();
    const dismissed = ["dismiss", "cancel", "decline", "deny", "reject"].includes(rawDecision);
    const feedback = String(body?.feedback || body?.note || "").trim();
    let response;
    if (interaction.kind === "user_input") {
      if (dismissed) {
        response = { behavior: "deny", message: feedback || "User cancelled the question prompt" };
      } else {
        const normalized = normalizeUserInputAnswers(body?.answers, interaction.questions);
        const answers = {};
        for (const q of interaction.questions) {
          const picked = (normalized[q.id]?.answers || []).map((v) => String(v).trim()).filter(Boolean);
          if (!picked.length) {
            return {
              ok: false,
              statusCode: 400,
              error: `Please answer: ${q.header || q.question}`,
            };
          }
          if (!q.multiSelect && picked.length > 1) {
            return {
              ok: false,
              statusCode: 400,
              error: `Single-select question accepts only one answer: ${q.header || q.question}`,
            };
          }
          answers[q.question] = q.multiSelect ? picked : picked[0];
        }
        response = { behavior: "allow", updatedInput: { ...input, answers } };
      }
    } else if (!dismissed && ["accept", "approve", "allow", "confirm", "acceptforsession", ""].includes(rawDecision)) {
      if (!rawDecision) {
        return { ok: false, statusCode: 400, error: "Missing approval decision" };
      }
      response = { behavior: "allow", updatedInput: input };
    } else if (dismissed) {
      response = {
        behavior: "deny",
        message:
          feedback ||
          (interaction.kind === "exit_plan_mode"
            ? "User requested plan revisions"
            : "User declined tool execution"),
      };
    } else {
      return { ok: false, statusCode: 400, error: `Unsupported Claude interaction decision: ${rawDecision}` };
    }

    current.sending = true;
    try {
      await send({
        type: "control_response",
        response: { subtype: "success", request_id: interaction.rawRequestId, response },
      });
    } catch {
      current.sending = false;
      return { ok: false, statusCode: 502, error: "Claude input stream closed before the response was delivered." };
    }
    if (pending.get(requestId) === current) {
      pending.delete(requestId);
      emitResolved(interaction, dismissed ? "dismissed" : "answered");
    }
    return { ok: true, requestId, harness: "claude", sessionId: interaction.sessionId };
  }

  function clear(reason = "run_ended") {
    for (const { interaction } of pending.values()) emitResolved(interaction, reason);
    pending.clear();
  }

  function has(requestId) {
    return pending.has(requestId);
  }

  function list() {
    return Array.from(pending.values(), (entry) => entry.interaction);
  }

  return { acceptFrame, respond, clear, has, list };
}

const PUBLIC_CLAUDE_MODELS = Object.freeze([
  { id: "sonnet", displayName: "Claude Sonnet", name: "Claude Sonnet", label: "Claude Sonnet (Official CLI)", provider: "anthropic", default: true },
  { id: "opus", displayName: "Claude Opus", name: "Claude Opus", label: "Claude Opus (Official CLI)", provider: "anthropic" },
  { id: "haiku", displayName: "Claude Haiku", name: "Claude Haiku", label: "Claude Haiku (Official CLI)", provider: "anthropic" }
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
      const idx = text.indexOf("\n");
      if (idx >= 0) text = text.slice(idx + 1);
    }
    return text;
  } finally {
    await handle.close();
  }
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block?.type === "text") return block.text || "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractRealUsageTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const fields = [
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens
  ];
  let sum = 0;
  for (const val of fields) {
    if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) {
      sum += val;
    }
  }
  return sum;
}

function parseClaudeJsonl(rawText, fileInfo) {
  const messages = [];
  const peerMessages = new Set();
  let permissionMode = "";
  let sessionId = path.basename(fileInfo.path).replace(/\.jsonl$/i, "");
  let cwd = "";
  let model = "sonnet";
  let title = "";
  let tokensTotal = 0;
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
    if (obj.isSidechain || obj.type === "api-request-blob") continue;
    if (obj.sessionId) sessionId = String(obj.sessionId);
    if (obj.cwd) cwd = stripWinVerbatimPrefix(String(obj.cwd));
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (ts < createdAtMs) createdAtMs = ts;
      if (ts > updatedAtMs) updatedAtMs = ts;
    }

    const peerInput = readClaudeDesktopPeerInput(obj);
    if (peerInput) {
      if (!peerMessages.has(peerInput.id)) {
        peerMessages.add(peerInput.id);
        messages.push({ id: peerInput.id, role: "user", text: sanitizeMessageText(peerInput.text, { role: "user" }),
          status: "completed", createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
          ...(peerInput.steering ? { steering: true, delivery: "steering" } : {}) });
      }
      continue;
    }
    if (obj.message?.role === "user" && (obj.isMeta || obj.isCompactSummary || obj.origin?.kind === "task-notification")) continue;
    if (obj.type === "user" && !obj.isMeta && SAFE_MODES.includes(obj.permissionMode)) permissionMode = obj.permissionMode;
    const msg = obj.message;
    const isAssistantOrMessage =
      (msg && (msg.role === "assistant" || msg.role === "user")) ||
      obj.type === "assistant";
    if (isAssistantOrMessage) {
      const usage =
        (msg?.usage && typeof msg.usage === "object" ? msg.usage : null) ||
        (obj.usage && typeof obj.usage === "object" ? obj.usage : null);
      if (usage) {
        tokensTotal += extractRealUsageTokens(usage);
      }
    }
    if (msg && (msg.role === "user" || msg.role === "assistant")) {
      if (msg.model) model = String(msg.model);
      const text = sanitizeMessageText(extractMessageText(msg.content), { role: msg.role }).trim();
      if (text) {
        if (msg.role === "user" && !title) title = text.slice(0, 72);
        messages.push({
          id: obj.uuid || `msg_${messages.length + 1}`,
          role: msg.role,
          text,
          status: "completed",
          createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs
        });
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "thinking" && block.thinking) {
            messages.push({
              id: `thk_${messages.length + 1}`,
              role: "reasoning",
              title: "Thinking",
              text: String(block.thinking),
              status: "completed",
              createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
              collapsible: true
            });
          } else if (block?.type === "tool_use") {
            messages.push({
              id: block.id || `tool_${messages.length + 1}`,
              role: "tool",
              title: String(block.name || "tool"),
              text: scrubSecrets(JSON.stringify(block.input || {}, null, 2)),
              status: "completed",
              createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
              collapsible: true
            });
          }
        }
      }
    }
  }

  const safeId = sessionId.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 160) || "claude_session";
  const lastMsg = messages[messages.length - 1];
  return {
    session: {
      id: safeId,
      harness: "claude",
      title: title || `Claude ${safeId.slice(0, 12)}`,
      preview: toPlainPreview(lastMsg?.text || "", 140),
      cwd: cwd || process.cwd(),
      model,
      ...(permissionMode ? { permissionMode } : {}),
      status: "idle",
      createdAtMs,
      updatedAtMs,
      ...(tokensTotal > 0 ? { tokensUsed: tokensTotal } : {})
    },
    messages
  };
}

function isGenericSessionTitle(title, prefix, ids = []) {
  const clean = String(title || "").trim();
  if (!clean) return true;
  for (const id of ids) {
    if (id && clean === `${prefix} ${String(id).slice(0, 12)}`) return true;
  }
  return false;
}

function mergeHubWithNative(hubRecord, nativeRecord, { nativeId, isRunning = false } = {}) {
  const hubSession = hubRecord?.session || {};
  const nativeSession = nativeRecord?.session || {};
  const hubMsgs = Array.isArray(hubRecord?.messages) ? hubRecord.messages : [];
  const nativeMsgs = Array.isArray(nativeRecord?.messages) ? nativeRecord.messages : [];

  const hubUpdated = Number(hubSession.updatedAtMs) || 0;
  const nativeUpdated = Number(nativeSession.updatedAtMs) || 0;
  const hubCreated = Number(hubSession.createdAtMs) || 0;
  const nativeCreated = Number(nativeSession.createdAtMs) || 0;

  const mergedTranscript = mergeHubAndNativeMessages({
    hubMsgs,
    nativeMsgs,
    hubUpdated,
    nativeUpdated,
    isRunning,
  });
  const nativeIsFresher = mergedTranscript.nativeIsFresher;

  const resolvedNativeId = String(nativeId || nativeSession.id || "").trim();
  const cliSessionId =
    (typeof hubRecord?.cliSessionId === "string" && hubRecord.cliSessionId.trim()) ||
    resolvedNativeId ||
    undefined;

  const createdAtMs =
    hubCreated > 0 && nativeCreated > 0
      ? Math.min(hubCreated, nativeCreated)
      : (hubCreated || nativeCreated || Date.now());
  const updatedAtMs = Math.max(hubUpdated, nativeUpdated) || Date.now();

  const genericHubTitle = isGenericSessionTitle(hubSession.title, "Claude", [hubSession.id, resolvedNativeId]);
  const title =
    genericHubTitle && nativeSession.title
      ? nativeSession.title
      : (hubSession.title || nativeSession.title || `Claude ${String(hubSession.id || resolvedNativeId).slice(0, 12)}`);

  const preview =
    nativeIsFresher && nativeSession.preview
      ? nativeSession.preview
      : (hubSession.preview || nativeSession.preview || "");

  const tokensUsed =
    nativeSession.tokensUsed !== undefined ? nativeSession.tokensUsed : hubSession.tokensUsed;

  const mergedSession = {
    ...hubSession,
    id: hubSession.id,
    title,
    preview,
    cwd: nativeIsFresher && nativeSession.cwd ? nativeSession.cwd : (hubSession.cwd || nativeSession.cwd || process.cwd()),
    model: nativeIsFresher && nativeSession.model ? nativeSession.model : (hubSession.model || nativeSession.model || "sonnet"),
    permissionMode: nativeSession.permissionMode || hubSession.permissionMode,
    status: isRunning
      ? "running"
      : (hubSession.status === "error" && !nativeIsFresher ? "error" : (nativeSession.status || hubSession.status || "idle")),
    createdAtMs,
    updatedAtMs,
    ...((hubSession.pinned || nativeSession.pinned) ? { pinned: true } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {})
  };
  if (tokensUsed === undefined) delete mergedSession.tokensUsed;

  return {
    ...hubRecord,
    session: mergedSession,
    messages: mergedTranscript.messages,
    ...(cliSessionId ? { cliSessionId } : {})
  };
}

export function createClaudeAdapter({ config = {}, discovery, interactions } = {}) {
  const home = os.homedir();
  const claudeHome = config.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const claudeProjectsDir =
    config.claudeProjectsDir || path.join(claudeHome, "projects");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "claude");
  const allowedRoots = [claudeProjectsDir, hubStoreDir];
  const activeProcs = new Map();
  const activeSessions = new Map();
  const desktopSends = new Set();
  const sessionsDir = path.join(claudeHome, "sessions");
  const desktopEnabled = process.platform === "darwin" && (config.mode !== "node" || Boolean(config.nodeToken));
  let desktopQuestions;
  const probeInputFormatFlag = createCliFlagProbe([], "--input-format");
  const probePermissionModeFlag = createCliFlagProbe([], "--permission-mode");
  const probePermissionPromptsFlag = createCliFlagProbe([], "--permission-prompts");
  const probePermissionToolFlag = createCliFlagProbe([], "--permission-prompt-tool");
  const probePartialMessagesFlag = createCliFlagProbe([], "--include-partial-messages");
  const probeHelpText = createCliHelpProbe([]);
  const attachEnabled = config.claudeNativeAttach ??
    /^(1|true|yes|on)$/i.test(process.env.HARNESS_HUB_CLAUDE_NATIVE_ATTACH || "");
  const allowFullAccess = () =>
    canUseFullAccess(config, {
      adapterOptIn:
        config.claudeAllowFullAccess !== undefined
          ? config.claudeAllowFullAccess === true
          : undefined,
    });
  const buildChildEnv = ({ relayDepth, relayChain } = {}) => {
    const extra = {};
    if (config.claudeHome) extra.CLAUDE_CONFIG_DIR = config.claudeHome;
    const anthropicKey = config.anthropicApiKey || process.env.ANTHROPIC_API_KEY;
    if (anthropicKey) extra.ANTHROPIC_API_KEY = String(anthropicKey);
    if (relayDepth !== undefined) extra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
    if (relayChain !== undefined) {
      extra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
        ? relayChain.join(",")
        : String(relayChain);
    }
    return sanitizeChildEnv(extra);
  };

  const defaultMode = () =>
    (config.claudeAllowFullAccess === true || config.allowFullAccess === true ||
      process.env.HARNESS_HUB_ALLOW_FULL_ACCESS === "1") && allowFullAccess()
      ? "bypassPermissions" : "default";

  const resolveSafeMode = (mode) => {
    const norm = String(mode || "").trim();
    if (norm === "bypassPermissions" || norm === "bypass") {
      if (!allowFullAccess()) {
        throw claudeError("Claude bypassPermissions requires a loopback Hub or explicit host opt-in", 403);
      }
      return "bypassPermissions";
    }
    return SAFE_MODES.includes(norm) ? norm : defaultMode();
  };

  const resolveCliPermissionMode = async (binPath, safeMode) => {
    if (safeMode !== "default" && safeMode !== "manual") return safeMode;
    const help = await probeHelpText(binPath).catch(() => "");
    const pmSection = help.match(/--permission-mode[\s\S]{0,240}/i)?.[0] || "";
    const mentionsManual = /["'\s,(|]manual["'\s,)|]/i.test(pmSection);
    const mentionsDefault = /["'\s,(|]default["'\s,)|]/i.test(pmSection);
    if (safeMode === "default" && mentionsManual && !mentionsDefault) return "manual";
    if (safeMode === "manual" && mentionsDefault && !mentionsManual) return "default";
    return safeMode;
  };

  const hasActiveProcForSession = (sessionId) => activeSessions.has(sessionId);
  const isHubRecordRunning = (hubRecord) =>
    hasActiveProcForSession(hubRecord?.session?.id);

  const nativeFields = (record) => ({
    ...(desktopEnabled && record.cliSessionId ? { nativeDesktopUrl: claudeDesktopResumeUrl(record.cliSessionId) } : {}),
    ...(record.cliSessionId ? { nativeSessionId: record.cliSessionId } : {}),
    ...(record.cliSessionId ? {
      nativeClient: "claude-code",
      nativeResumeMode: record.backgroundId ? "shared" : "after-turn",
    } : {}),
    ...(NATIVE_AGENT_ID.test(record.backgroundId || "") ? { nativeAttachId: record.backgroundId } : {}),
    ...(NATIVE_SESSION_ID.test(record.cliSessionId || "") && !record.backgroundId
      ? { nativeDesktopCommand: "claude --desktop --resume " + record.cliSessionId }
      : {}),
  });

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "claude") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "claude",
      name: "Claude Code",
      category: "cli",
      available: Boolean(info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: allowFullAccess()
        ? [...SAFE_MODES]
        : SAFE_MODES.filter((m) => m !== "bypassPermissions"),
      defaultMode: defaultMode(),
      reasoningEfforts: [...REASONING_EFFORTS],
      supportsStreaming: true,
      supportsSessions: true,
      icon: "claude"
    };
  };

  let modelCatalog = { until: 0, promise: null };

  const loadModelCatalog = async () => {
    const fallback = () => PUBLIC_CLAUDE_MODELS.map((m) => ({ ...m }));
    if (config.demo) return fallback();
    let settings = null;
    try {
      const settingsPath = assertPathUnderRoots(path.join(claudeHome, "settings.json"), [claudeHome]);
      settings = JSON.parse(await readBoundedText(settingsPath, 256 * 1024));
    } catch {}
    const pickerOptions = Array.isArray(settings?.modelPicker?.options)
      ? settings.modelPicker.options
      : [];
    const envModel = String(
      settings?.env?.ANTHROPIC_MODEL || settings?.model || ""
    ).trim();
    const rawBaseUrl = String(
      config.claudeModelsUrl ||
      process.env.HARNESS_HUB_CLAUDE_MODELS_URL ||
      settings?.env?.ANTHROPIC_BASE_URL ||
      ""
    ).trim();
    let gatewayItems = [];
    if (rawBaseUrl && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawBaseUrl)) {
      try {
        const endpoint = rawBaseUrl.endsWith("/v1/models")
          ? rawBaseUrl
          : `${rawBaseUrl.replace(/\/+$/, "")}/v1/models`;
        const res = await fetch(endpoint, { signal: AbortSignal.timeout(1200) });
        if (res.ok) {
          const payload = await res.json();
          if (Array.isArray(payload?.data)) gatewayItems = payload.data;
          else if (Array.isArray(payload?.models)) gatewayItems = payload.models;
        }
      } catch {}
    }
    const rawCandidates = [
      ...pickerOptions.map((opt) =>
        typeof opt === "string"
          ? { id: opt, label: formatHumanModelName(opt) }
          : {
              id: String(opt?.value || opt?.id || opt?.model || "").trim(),
              displayName: opt?.label || opt?.displayName || opt?.name || "",
              description: opt?.description || "",
            }
      ),
      ...gatewayItems,
    ].filter((entry) => entry && (typeof entry === "string" || entry.id));
    if (!rawCandidates.length && !envModel) return fallback();
    const sanitized = deduplicateDatedModelSnapshots(
      sanitizeChatModelCatalog(rawCandidates, { excludeMai: true, defaultProvider: "anthropic" }),
      { preserveIds: envModel ? [envModel] : [] }
    );
    const merged = sanitized.length ? sanitized : fallback();
    if (envModel && !/^mai[-_/]/i.test(envModel)) {
      const idx = merged.findIndex((m) => m.id === envModel);
      const chosen = idx >= 0
        ? merged.splice(idx, 1)[0]
        : {
            id: envModel,
            displayName: formatHumanModelName(envModel),
            name: formatHumanModelName(envModel),
            label: formatHumanModelName(envModel),
            provider: "anthropic",
          };
      for (const m of merged) delete m.default;
      merged.unshift({ ...chosen, default: true });
    } else if (merged.length && !merged.some((m) => m.default)) {
      merged[0].default = true;
    }
    return merged.map((m) => {
      const friendly = formatHumanModelName(m.id, m.displayName || m.name);
      return {
        ...m,
        displayName: friendly,
        name: friendly,
        label: m.label || friendly,
      };
    });
  };

  const listModels = async () => {
    const now = Date.now();
    if (!modelCatalog.promise || modelCatalog.until <= now) {
      modelCatalog = { until: now + 30_000, promise: loadModelCatalog() };
    }
    return modelCatalog.promise;
  };

  const saveHubSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  async function findNativeAgent(binPath, cwd, backgroundId) {
    const { stdout } = await execCliFile(binPath, ["agents", "--json", "--all"], {
      cwd, env: buildChildEnv(), timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    const agents = JSON.parse(stdout);
    if (!Array.isArray(agents)) throw new Error("Claude Code agent status could not be read");
    return agents.find((agent) => agent.id === backgroundId && agent.kind === "background" &&
      NATIVE_SESSION_ID.test(agent.sessionId) && agent.sessionId.startsWith(backgroundId)) || null;
  }

  async function listNativeOwners(nativeId) {
    if (!NATIVE_SESSION_ID.test(nativeId || "")) return [];
    const owners = [];
    const files = await fs.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !/^\d+\.json$/i.test(file.name)) continue;
      try {
        const candidate = path.join(sessionsDir, file.name);
        const stat = await fs.lstat(candidate);
        if (!stat.isFile() || stat.size > 32 * 1024 ||
            (desktopEnabled && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) continue;
        const filePath = assertPathUnderRoots(candidate, [sessionsDir]);
        const state = JSON.parse(await readBoundedText(filePath, 32 * 1024));
        if (state.sessionId !== nativeId || state.pid !== Number(file.name.replace(/\.json$/i, "")) ||
            !Number.isSafeInteger(state.pid) || state.pid < 1 || (state.pidDomain && state.pidDomain !== process.platform)) continue;
        try {
          process.kill(state.pid, 0);
        } catch (error) {
          if (error.code !== "EPERM") continue;
        }
        if (isClaudeDesktopOwner(state) && desktopEnabled) {
          const result = await execCliFile("/bin/ps", ["-ww", "-p", String(state.pid), "-o", "lstart="], {
            timeout: 500, maxBuffer: 4096, env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
          }).catch(() => null);
          const normalize = (value) => String(value || "").trim().replace(/\s+/g, " ");
          if (!result?.stdout || !state.procStart || normalize(result.stdout) !== normalize(state.procStart)) continue;
        }
        owners.push(state);
      } catch {
        // A stale or incomplete native registration does not own the session.
      }
    }
    return owners;
  }

  function desktopOwner(owners) {
    return desktopEnabled && owners.length === 1 && readClaudeDesktopPeer(owners[0], sessionsDir) ? owners[0] : null;
  }

  const scanLocalSessions = async (targetId = "") => {
    const map = new Map();
    const aliasToCanonical = new Map();
    const seenNativeIds = new Set();

    try {
      const files = await fs.readdir(hubStoreDir);
      for (const file of files) {
        if (!/\.json$/i.test(file)) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const parsed = JSON.parse(await fs.readFile(full, "utf8"));
          if (parsed?.session?.id) {
            const canonicalId = parsed.session.id;
            Object.assign(parsed.session, nativeFields(parsed));
            const active = activeSessions.get(canonicalId);
            if (!active && parsed.session.status === "running" && !parsed.backgroundId) parsed.session.status = "idle";
            map.set(canonicalId, {
              kind: "hub",
              filePath: full,
              rawHubData: parsed,
              data: parsed
            });
            if (typeof parsed.cliSessionId === "string" && parsed.cliSessionId.trim()) {
              aliasToCanonical.set(parsed.cliSessionId.trim(), canonicalId);
            }
          }
        } catch {
          // skip
        }
      }
    } catch {
      // hub store empty
    }

    const lookupId = aliasToCanonical.get(targetId) || targetId;
    const preferredNativeId = map.get(lookupId)?.data?.cliSessionId || targetId;
    const projectDirs = (await fs.readdir(claudeProjectsDir, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory()).map((entry) => path.join(claudeProjectsDir, entry.name));
    const nativeFileInfo = async (filePath) => {
      const stat = await fs.lstat(filePath).catch(() => null);
      return stat?.isFile() ? { path: filePath, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs } : null;
    };
    const preferred = (f) => path.basename(f.path).replace(/\.jsonl$/i, "") === preferredNativeId;
    const canFindExact = targetId && /^[A-Za-z0-9._@-]{1,160}$/.test(preferredNativeId);
    let foundFiles = canFindExact ? (await Promise.all(projectDirs.map((dir) =>
      nativeFileInfo(path.join(dir, preferredNativeId + ".jsonl"))))).filter(Boolean) : [];
    if (!foundFiles.length) {
      for (const dir of projectDirs) {
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isFile() || !/\.jsonl$/i.test(entry.name)) continue;
          const info = await nativeFileInfo(path.join(dir, entry.name));
          if (info) foundFiles.push(info);
        }
      }
    }
    foundFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const preferredFiles = targetId ? foundFiles.filter(preferred) : [];
    for (const fileInfo of preferredFiles.length ? preferredFiles : foundFiles.slice(0, MAX_SCANNED_FILES)) {
      try {
        const confined = assertPathUnderRoots(fileInfo.path, allowedRoots);
        const text = preferredFiles.length ? await fs.readFile(confined, "utf8") : await readBoundedText(confined, MAX_JSONL_BYTES);
        const parsed = parseClaudeJsonl(text, fileInfo);
        const nativeId = parsed.session.id;
        if (seenNativeIds.has(nativeId)) continue;
        seenNativeIds.add(nativeId);
        const canonicalId = map.has(nativeId) ? nativeId : aliasToCanonical.get(nativeId);
        const existing = canonicalId ? map.get(canonicalId) : null;
        if (existing?.kind === "hub") {
          existing.transcriptFile = confined;
          existing.data = mergeHubWithNative(existing.rawHubData, parsed, {
            nativeId,
            isRunning: isHubRecordRunning(existing.rawHubData)
          });
          existing.nativeData = parsed;
          aliasToCanonical.set(nativeId, canonicalId);
        } else if (!map.has(nativeId)) {
          map.set(nativeId, { kind: "native", filePath: confined, data: parsed });
        }
      } catch {
        // skip
      }
    }
    return { map, aliasToCanonical };
  };

  const findLocalSession = async (sessionId) => {
    const { map, aliasToCanonical } = await scanLocalSessions(sessionId);
    return map.get(sessionId) || map.get(aliasToCanonical.get(sessionId));
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const { map } = await scanLocalSessions();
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
    const found = await findLocalSession(cleanId);
    if (!found) {
      const err = new Error(`Claude session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const active = activeSessions.get(found.data.session.id);
    const nativeId = found.kind === "native" ? found.data.session.id : found.data.cliSessionId;
    const owners = await listNativeOwners(nativeId);
    const owner = desktopOwner(owners);
    const waiting = Boolean(active?.desktopHeld || (owner && isClaudeDesktopWaiting(owner)));
    const nativeTurn = claudeDesktopTurnId(owner);
    const nativeMessages = active?.nativeMode && found.nativeData?.messages?.length
      ? found.nativeData.messages
      : owner && found.nativeData?.messages?.length
        ? mergeHubAndNativeMessages({
            hubMsgs: found.rawHubData?.messages || found.data.messages || [],
            nativeMsgs: found.nativeData.messages,
            hubUpdated: Number(found.rawHubData?.session?.updatedAtMs ?? found.data.session?.updatedAtMs) || 0,
            nativeUpdated: Number(found.nativeData.session?.updatedAtMs) || 0,
            isRunning: false,
          }).messages
        : null;
    const history = nativeMessages || found.data.messages || [];
    const messages = sliceMessagesPreservingTurns(history, limit);
    return {
      session: { ...found.data.session, ...nativeFields({ ...found.data, cliSessionId: nativeId }),
        ...(owner ? { status: waiting ? "waiting_input" : active || nativeTurn ? "running" : "idle",
          nativeDesktopConnected: true, nativeResumeMode: "shared",
          nativeDesktopDelivery: active?.desktopHeld ? "held" : "" } : {}),
      },
      messages,
      totalMessageCount: history.length,
      hasMoreMessages: messages.length < history.length,
      artifacts: [],
      canReply: owner ? !waiting : !active && !found.data.backgroundId && owners.length === 0,
      activeTurnId: nativeTurn || active?.turnId || null,
      ...(owner ? { externalTurn: true, canSteer: Boolean(nativeTurn && !waiting) } : {}),
    };
  };

  const getFreshDesktopOwner = async (nativeId) => desktopOwner(await listNativeOwners(nativeId));

  async function sendDesktopInput(nativeId, options) {
    // Revalidate after any asynchronous session discovery and before offering the frame.
    if (desktopSends.has(nativeId)) throw claudeError("Claude Desktop is receiving an earlier message", 409);
    desktopSends.add(nativeId);
    try {
      const before = await getFreshDesktopOwner(nativeId);
      if (!before) throw claudeError("Claude Desktop session is not connected", 409);
      return await submitClaudeDesktopText({
        registry: sessionsDir, sessionId: nativeId, readOwner: () => getFreshDesktopOwner(nativeId),
        ownerPid: before.pid, ...options,
      });
    } finally {
      desktopSends.delete(nativeId);
    }
  }

  const steerTurn = async ({ sessionId, expectedTurnId, prompt, inputImages = [] }) => {
    if (inputImages.length) throw claudeError("Claude Desktop steering accepts text only", 415);
    const found = await findLocalSession(sessionId);
    if (found && config.allowedRoots?.length) assertPathUnderRoots(found.data.session.cwd, config.allowedRoots);
    const nativeId = found?.data.cliSessionId || found?.data.session.id;
    if (!nativeId) throw claudeError("Claude Desktop session was not found", 404);
    let receipt;
    const submission = await sendDesktopInput(nativeId, { prompt, expectedTurnId, onReceipt: status => { receipt = status; } });
    try {
      await delay(150);
      if (receipt === "denied" || receipt === "expired") throw claudeError("Claude Desktop declined this message", 409);
      return { sessionId, turnId: expectedTurnId, accepted: true, steered: false,
        delivery: receipt === "held" ? "held" : "pending", uuid: submission.messageId };
    } finally {
      submission.close();
    }
  };

  const watchSession = (sessionId, notify) => {
    let disposed = false;
    const watchers = [];
    if (desktopEnabled) void findLocalSession(sessionId).then(found => {
      const file = found?.transcriptFile || (found?.kind === "native" ? found.filePath : null);
      if (disposed || !file) return;
      for (const target of [file, sessionsDir]) {
        try {
          const watcher = watch(target, { persistent: false }, notify);
          watcher.on("error", () => watcher.close());
          watchers.push(watcher);
        } catch {}
      }
    }).catch(() => {});
    return () => {
      disposed = true;
      for (const watcher of watchers) watcher.close();
    };
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages = [], model, restrictDispatchModel = false, mode, claudeMode, reasoningEffort, title, relayDepth, relayChain, onEvent } = {}) => {
    if (restrictDispatchModel && model) {
      assertDispatchModelAllowed(model);
    }
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }
    if (inputImages.length && attachEnabled && !sessionId) {
      throw claudeError("Claude Code background sessions cannot receive images from the Hub. Send them in Claude Code or remove the images.", 415);
    }

    const binPath = await findBinaryOnPath(
      config.claudeBin || process.env.HARNESS_HUB_CLAUDE_BIN || "claude",
      [path.join(home, ".local", "bin"), path.join(home, ".claude", "local")]
    );
    if (!binPath) {
      const err = new Error("Claude Code CLI is not installed on PATH");
      err.statusCode = 503;
      throw err;
    }
    if (inputImages.length && !(await probeInputFormatFlag(binPath))) {
      throw claudeError("This Claude Code version cannot receive images. Update Claude Code or remove the images.", 415);
    }

    const safeMode = resolveSafeMode(claudeMode || mode);
    const cliPermissionMode = await resolveCliPermissionMode(binPath, safeMode);
    const rawEffort = String(reasoningEffort || "").trim().toLowerCase();
    const effort = rawEffort === "auto" || rawEffort === "default" ? "" : rawEffort;
    if (effort && !REASONING_EFFORTS.includes(effort)) throw claudeError("Invalid Claude Code reasoning effort", 400);
    const requestedModel = model ? String(model).trim() : "";
    let sid = sessionId ? safeSessionId(sessionId) : `claude_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    let transcriptFile;
    if (sessionId) {
      const found = await findLocalSession(sid);
      if (found) {
        transcriptFile = found.transcriptFile || (found.kind === "native" ? found.filePath : null);
        if (found.kind === "hub") {
          sid = found.data.session.id;
          record = {
            ...found.data,
            session: { ...found.data.session },
            messages: Array.isArray(found.data.messages) ? found.data.messages.slice() : []
          };
        } else {
          record = {
            session: {
              ...found.data.session,
              id: sid,
              status: "running",
              updatedAtMs: now
            },
            messages: Array.isArray(found.data.messages) ? found.data.messages.slice() : [],
            cliSessionId: sid
          };
        }
      }
      if (!record?.cliSessionId) throw claudeError("Claude session could not be located for resume", 404);
      if (record.backgroundId) {
        throw claudeError("This conversation is owned by a Claude Code background agent. Continue it with Claude Code Agent view or claude attach.", 409);
      }
    }
    const nativeCwd = record?.session?.cwd;
    if (nativeCwd && cwd && !sameSessionWorkspace(nativeCwd, cwd)) {
      throw claudeError("The requested workspace does not match the native session", 409);
    }
    const rawCwd = nativeCwd && config.allowedRoots?.length
      ? assertPathUnderRoots(nativeCwd, config.allowedRoots)
      : nativeCwd || cwd || config.workspaces?.[0] || process.cwd();
    const resolvedCwd = canonicalizeExistingPath(rawCwd) || rawCwd;
    if (!(await fs.stat(resolvedCwd).catch(() => null))?.isDirectory()) {
      throw claudeError("Claude working directory does not exist or is unavailable", 400);
    }
    const resolvedModel = requestedModel || record?.session?.model || "sonnet";
    if (!record) {
      record = {
        session: {
          id: sid,
          harness: "claude",
          title: String(title || cleanPrompt).slice(0, 64),
          preview: cleanPrompt.slice(0, 120),
          cwd: resolvedCwd,
          model: resolvedModel,
          status: "running",
          createdAtMs: now,
          updatedAtMs: now
        },
        messages: []
      };
    } else if (!record.session.cwd) {
      record.session.cwd = resolvedCwd;
    }

    const turnStartMs = Math.max(now, (Number(record.session.updatedAtMs) || 0) + 1);
    const nativeLockId = record.cliSessionId || sid;
    if (activeSessions.has(sid) || activeSessions.has(nativeLockId)) {
      throw claudeError("A Hub turn is already running in this Claude session", 409);
    }
    if (activeProcs.has(activeKey)) throw claudeError("A Claude run already has this ID", 409);
    const entry = { sessionId: sid, turnId, runId: activeKey,
      child: null, channel: null, interrupted: false, monitor: new AbortController() };
    const lockedIds = new Set([sid, nativeLockId]);
    for (const id of lockedIds) activeSessions.set(id, entry);
    activeProcs.set(activeKey, entry);
    const bindNativeId = (id) => {
      if (activeSessions.has(id) && activeSessions.get(id) !== entry) {
        throw claudeError("Another Hub run owns this native Claude session", 409);
      }
      record.cliSessionId = id;
      lockedIds.add(id);
      activeSessions.set(id, entry);
    };
    const release = () => {
      entry.channel?.clear("run_ended");
      for (const id of lockedIds) {
        if (activeSessions.get(id) === entry) activeSessions.delete(id);
      }
      if (activeProcs.get(activeKey) === entry) activeProcs.delete(activeKey);
    };
    const owners = sessionId ? await listNativeOwners(record.cliSessionId) : [];
    if (owners.length) {
      try {
        const owner = desktopOwner(owners);
        if (!owner || owner.status !== "idle" || !transcriptFile) {
          throw claudeError("Open Claude Code owns this session. Continue it in the native client or detach before resuming here.", 409);
        }
        if (inputImages.length) throw claudeError("An open Claude Desktop session accepts text only", 415);
        if (config.allowedRoots?.length) assertPathUnderRoots(owner.cwd || record.session.cwd, config.allowedRoots);
        const existingMode = record.session.permissionMode === "manual" ? "default" : record.session.permissionMode;
        const requestedMode = cliPermissionMode === "manual" ? "default" : cliPermissionMode;
        if (((claudeMode || mode) && requestedMode !== existingMode) ||
            (requestedModel && requestedModel !== record.session.model) ||
            (effort && effort !== record.session.reasoningEffort)) {
          throw claudeError("Change the permission mode, model, or effort in Claude Desktop before sending", 409);
        }
        entry.desktop = true;
        const stat = await fs.lstat(transcriptFile);
        if (!stat.isFile()) throw claudeError("Claude Desktop transcript is not available", 409);
        const cursor = { inode: stat.ino, offset: stat.size, remainder: Buffer.alloc(0) };
        let delivery = "";
        const nativeId = record.cliSessionId;
        const submission = await sendDesktopInput(nativeId, { prompt: cleanPrompt, starting: true, ownerPid: owner.pid,
          onReceipt(status) { delivery = status; entry.desktopHeld = status === "held"; } });
        emit({ type: "turn.started", runId: activeKey, harness: "claude", sessionId: sid, canSteer: false,
          model: record.session.model });
        try {
          const outcome = await observeClaudeDesktopReply({ file: transcriptFile, cursor, sessionId: nativeId,
            messageId: submission.messageId, ownerPid: owner.pid, signal: entry.monitor.signal,
            readOwner: () => getFreshDesktopOwner(nativeId), readDelivery: () => delivery,
            onDelivery(status) {
              if (status === "held") emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid,
                session: { ...record.session, status: "waiting_input", nativeDesktopDelivery: "held" } });
            },
          });
          if (!outcome.text) {
            throw Object.assign(claudeError("Claude Desktop message: " + outcome.delivery, 409), { requiresNativeReview: true });
          }
          emit({ type: "turn.completed", runId: activeKey, harness: "claude", sessionId: sid, reply: outcome.text });
          return { sessionId: sid, reply: outcome.text };
        } catch (error) {
          if (entry.monitor.signal.aborted) return { sessionId: sid, detached: true };
          error.requiresNativeReview = true;
          throw error;
        } finally {
          submission.close();
        }
      } finally {
        release();
      }
    }
    const userMsg = {
      id: crypto.randomUUID(),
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
    record.session.reasoningEffort = effort;
    record.session.updatedAtMs = turnStartMs;

    let pendingSave = Promise.resolve();
    const persistRecord = () => {
      Object.assign(record.session, nativeFields(record));
      const snapshot = structuredClone(record);
      pendingSave = pendingSave
        .catch(() => {})
        .then(() => saveHubSession(snapshot));
      return pendingSave;
    };

    const announce = () => {
      emit({ type: "turn.started", runId: activeKey, harness: "claude", sessionId: sid, turnId,
        nativeInputId: userMsg.id, model: resolvedModel, mode: safeMode, reasoningEffort: effort, timestampMs: now });
      emit({ type: "message.created", runId: activeKey, harness: "claude", sessionId: sid, message: { ...userMsg } });
      emit({ type: "message.created", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid, session: record.session });
    };

    const finish = async (status, error = "") => {
      assistantMsg.status = status === "error" ? "error" : "completed";
      if (error) assistantMsg.text = error;
      record.session.status = status === "error" ? "error" : "idle";
      record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
      record.session.preview = toPlainPreview(assistantMsg.text, 140);
      await persistRecord().catch(() => {});
      emit({ type: "message.completed", runId: activeKey, harness: "claude", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid, session: record.session });
      emit({ type: "turn." + status, runId: activeKey, harness: "claude", sessionId: sid, turnId,
        ...(status === "completed" ? { reply: assistantMsg.text } : {}), ...(error ? { error } : {}), timestampMs: Date.now() });
      if (status === "error") {
        throw Object.assign(new Error(error), {
          ...(entry.nativeMode ? { requiresNativeReview: true, nativeSessionId: record.cliSessionId } : {}),
        });
      }
      return { sessionId: sid, turnId, reply: assistantMsg.text };
    };

    if (attachEnabled && !sessionId) {
      entry.nativeMode = true;
      let backgroundId = "";
      let announced = false;
      try {
        const launchArgs = ["--bg", "--permission-mode", cliPermissionMode, "--model", resolvedModel];
        if (effort) launchArgs.push("--effort", effort);
        if (title) launchArgs.push("--name", String(title).slice(0, 64));
        // Background mode owns the conversation; do not generate or replace its UUID.
        const { stdout } = await execCliFile(binPath, [...launchArgs, "--", cleanPrompt], {
          cwd: resolvedCwd, env: buildChildEnv({ relayDepth, relayChain }), timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true,
        }).catch((error) => {
          // execFile errors include argv (and thus the user's prompt) in their message.
          throw claudeError(scrubSecrets(String(error.stderr || "Claude Code could not start a background session").slice(0, 600)), 503);
        });
        backgroundId = /^backgrounded[^\r\n]*?\b([a-f0-9]{8})\s*$/im.exec(stdout)?.[1] || "";
        if (!backgroundId) throw claudeError("Claude Code started without a recognizable attachment ID. Check Claude Code Agent view.", 503);
        entry.stop = () => execCliFile(binPath, ["stop", backgroundId], {
          cwd: resolvedCwd, env: buildChildEnv(), timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true,
        });
        let agent;
        const attachDeadline = Date.now() + 10_000;
        do {
          agent = await findNativeAgent(binPath, resolvedCwd, backgroundId).catch(() => null);
          if (agent || entry.interrupted || entry.detached) break;
          await delay(250);
        } while (Date.now() < attachDeadline);
        if (entry.detached) return { sessionId: sid, turnId, detached: true };
        if (entry.interrupted) return { sessionId: sid, turnId, interrupted: true };
        if (!agent) throw claudeError("Claude Code has not registered this background session. Check Claude Code Agent view.", 503);
        record.backgroundId = backgroundId;
        bindNativeId(agent.sessionId);
        await persistRecord();
        announce();
        announced = true;

        let unknownStates = 0;
        while (!entry.interrupted && !entry.detached) {
          if (agent?.state === "done") {
            const { map } = await scanLocalSessions(agent.sessionId);
            // Read native transcript without rewriting it or confusing another conversation with this one.
            const transcript = map.get(sid)?.nativeData?.messages || [];
            const index = transcript.findIndex((message) => message.role === "user" &&
              message.text === sanitizeMessageText(cleanPrompt, { role: "user" }).trim());
            const turnMessages = index < 0 ? [] : transcript.slice(index + 1);
            const nextPrompt = turnMessages.findIndex((message) => message.role === "user");
            const originalTurn = nextPrompt < 0 ? turnMessages : turnMessages.slice(0, nextPrompt);
            assistantMsg.text = originalTurn.filter((message) => message.role === "assistant")
              .map((message) => message.text).join("\n");
            if (assistantMsg.text) return await finish("completed");
          }
          if (agent?.state === "failed" || agent?.state === "stopped") {
            return await finish("error", "Claude Code background session ended before a response could be confirmed.");
          }
          unknownStates = !agent || agent.state === "done" ? unknownStates + 1 : 0;
          if (unknownStates >= 5) return await finish("error", "Could not verify the Claude Code background response. Check Agent view.");
          // The CLI daemon remains the only writer. During waits, reply in the attached native session.
          await delay(config.claudeNativePollMs || 2500, undefined, { signal: entry.monitor.signal }).catch(() => {});
          if (!entry.interrupted && !entry.detached) {
            agent = await findNativeAgent(binPath, resolvedCwd, backgroundId).catch(() => null);
            if (agent?.sessionId !== record.cliSessionId) agent = null;
          }
        }
        if (entry.detached) return { sessionId: sid, turnId, detached: true };
        return await finish("interrupted");
      } catch (error) {
        error.requiresNativeReview = true;
        if (announced && assistantMsg.status === "running") return await finish("error", error.message);
        throw error;
      } finally {
        release();
      }
    }

    const preferInteractiveStdio =
      config.claudeInteractiveStdio !== false && process.env.HARNESS_HUB_CLAUDE_STDIO !== "0";
    const useInteractiveStdio =
      preferInteractiveStdio &&
      (config.claudeInteractiveStdio === true ||
        ((await probeInputFormatFlag(binPath)) &&
          ((await probePermissionModeFlag(binPath)) ||
            (await probePermissionPromptsFlag(binPath)) ||
            (await probePermissionToolFlag(binPath)))));
    const includePartials = useInteractiveStdio && (await probePartialMessagesFlag(binPath));

    const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", cliPermissionMode];
    if (useInteractiveStdio) {
      args.push("--input-format", "stream-json", "--permission-prompt-tool", "stdio");
      if (includePartials) args.push("--include-partial-messages");
    }
    if (effort) args.push("--effort", effort);
    if (requestedModel || !record.cliSessionId) {
      if (resolvedModel) args.push("--model", resolvedModel);
    }
    if (record.cliSessionId) args.push("--resume", record.cliSessionId);
    else {
      bindNativeId(crypto.randomUUID());
      args.push("--session-id", record.cliSessionId);
      if (title) args.push("--name", String(title).trim().slice(0, 64));
    }
    let inputLine = "";
    let interactiveUserFrame = null;
    if (useInteractiveStdio) {
      const content = inputImages.length
        ? [
            ...(cleanPrompt ? [{ type: "text", text: cleanPrompt }] : []),
            ...inputImages.map(({ mimeType, data }) => ({
              type: "image",
              source: { type: "base64", media_type: mimeType, data },
            })),
          ]
        : cleanPrompt;
      interactiveUserFrame = {
        type: "user",
        uuid: userMsg.id,
        message: { role: "user", content },
        parent_tool_use_id: null,
        session_id: sessionId ? record.cliSessionId : "",
      };
    } else if (inputImages.length) {
      args.push("--input-format", "stream-json");
      const content = cleanPrompt ? [{ type: "text", text: cleanPrompt }] : [];
      for (const { mimeType, data } of inputImages) {
        content.push({ type: "image", source: { type: "base64", media_type: mimeType, data } });
      }
      inputLine = JSON.stringify({
        type: "user", uuid: userMsg.id, message: { role: "user", content }, parent_tool_use_id: null, session_id: record.cliSessionId,
      }) + "\n";
    } else {
      args.push("--", cleanPrompt);
    }

    try {
      await persistRecord();
    } catch (error) {
      release();
      throw error;
    }
    announce();

    return new Promise((resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      let nativeResultError = "";
      let settled = false;
      let inputError = false;
      let promptSent = !useInteractiveStdio;
      let initTimer = null;
      let postResultCloseTimer = null;
      let currentStreamMsgId = "";
      const streamedMsgIds = new Set();

      const clearTimers = () => {
        if (initTimer) {
          clearTimeout(initTimer);
          initTimer = null;
        }
        if (postResultCloseTimer) {
          clearTimeout(postResultCloseTimer);
          postResultCloseTimer = null;
        }
      };

      const handleSpawnError = async (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try {
          await finish("error", scrubSecrets(stderrBuf.trim() || err?.message || "Failed to spawn claude CLI"));
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      };

      let child;
      try {
        child = spawnCli(binPath, args, {
          cwd: resolvedCwd,
          env: {
            CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
            ...buildChildEnv({ relayDepth, relayChain }),
          },
          stdio: [useInteractiveStdio || inputLine ? "pipe" : "ignore", "pipe", "pipe"],
          windowsHide: true
        });
      } catch (err) {
        void handleSpawnError(err);
        return;
      }
      entry.child = child;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      const sendControlFrame = (frame) =>
        new Promise((res, rej) => {
          if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
            rej(new Error("Claude input stream has closed"));
            return;
          }
          child.stdin.write(JSON.stringify(frame) + "\n", (err) => (err ? rej(err) : res()));
        });

      const emitInteractionEvent = (evt) => {
        try {
          interactions?.emit?.(evt);
        } catch {}
        try {
          emit(evt);
        } catch {}
      };

      const initId = useInteractiveStdio ? `hub-init-${crypto.randomUUID()}` : "";
      if (useInteractiveStdio) {
        child.stdin.on("error", () => {});
        entry.channel = createClaudeInteractionChannel({
          runId: activeKey,
          getSessionId: () => sid,
          emit: emitInteractionEvent,
          send: sendControlFrame,
        });
        initTimer = setTimeout(() => {
          if (promptSent || settled) return;
          stderrBuf += "\nClaude interactive stdio initialization timed out";
          terminateChildProcessTree(child);
        }, 30_000);
        initTimer.unref?.();
        sendControlFrame({
          type: "control_request",
          request_id: initId,
          request: { subtype: "initialize" },
        }).catch(() => {
          if (!settled) terminateChildProcessTree(child);
        });
      }

      const sendPromptOnce = () => {
        if (promptSent || !interactiveUserFrame) return;
        promptSent = true;
        if (initTimer) {
          clearTimeout(initTimer);
          initTimer = null;
        }
        sendControlFrame(interactiveUserFrame).catch(() => {
          inputError = true;
          if (!settled) terminateChildProcessTree(child);
        });
      };

      const handleLine = (line) => {
        if (!line.trim()) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          assistantMsg.text += line + "\n";
          emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
          return;
        }
        if (useInteractiveStdio && obj.type === "control_response" && obj.response?.request_id === initId) {
          if (obj.response.subtype === "success") {
            sendPromptOnce();
          } else {
            stderrBuf += "\n" + String(obj.response.error || "Claude interactive initialization failed").slice(0, 300);
            terminateChildProcessTree(child);
          }
          return;
        }
        if (useInteractiveStdio && !settled && !entry.interrupted && entry.channel?.acceptFrame(obj)) {
          return;
        }
        if (obj.session_id && typeof obj.session_id === "string") {
          try {
            const capturedId = safeSessionId(obj.session_id.trim());
            if (!sessionId && record.cliSessionId !== capturedId) {
              bindNativeId(capturedId);
              persistRecord().then(() => {
                emit({ type: "session.updated", runId: activeKey, harness: "claude", sessionId: sid, session: record.session });
              }).catch(() => {});
            }
          } catch {
            // A malformed CLI identifier cannot be used to bind a conversation.
          }
        }
        if (obj.type === "stream_event" && obj.event) {
          const ev = obj.event;
          if (ev.type === "message_start" && ev.message?.id) {
            currentStreamMsgId = String(ev.message.id);
          } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
            if (currentStreamMsgId) streamedMsgIds.add(currentStreamMsgId);
            const delta = String(ev.delta.text);
            assistantMsg.text += delta;
            emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta, text: assistantMsg.text });
          }
          return;
        }
        if (obj.type === "assistant" && obj.message) {
          const msgId = obj.message.id ? String(obj.message.id) : "";
          if (msgId && streamedMsgIds.has(msgId)) return;
          if (msgId) streamedMsgIds.add(msgId);
          const text = extractMessageText(obj.message.content);
          if (text && text !== assistantMsg.text) {
            const sep = assistantMsg.text ? "\n\n" : "";
            const delta = text.startsWith(assistantMsg.text)
              ? text.slice(assistantMsg.text.length)
              : sep + text;
            assistantMsg.text = text.startsWith(assistantMsg.text)
              ? text
              : assistantMsg.text + sep + text;
            if (delta) {
              emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta, text: assistantMsg.text });
            }
          }
        } else if (obj.type === "result") {
          if (obj.is_error || String(obj.subtype || "").startsWith("error")) {
            const resultError = typeof obj.result === "string" ? obj.result.trim() : "";
            const diagnostics = Array.isArray(obj.errors) ? obj.errors.map(String).join("; ") : "";
            const emptyReply = /\[ede_diagnostic\]\s+result_type=assistant\s+last_content_type=none(?:\s|$)/;
            nativeResultError = emptyReply.test(diagnostics) || emptyReply.test(resultError)
              ? ["Claude Code received no model reply. You can continue in the same session with another model.",
                  resultError, diagnostics].filter(Boolean).join("\n")
              : resultError || diagnostics || "Claude Code reported a failed turn.";
          } else if (typeof obj.result === "string" && !nativeResultError && !assistantMsg.text.trim()) {
            assistantMsg.text = obj.result;
            emit({ type: "message.delta", runId: activeKey, harness: "claude", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: obj.result, text: assistantMsg.text });
          }
          if (useInteractiveStdio) {
            entry.channel?.clear("completed");
            try {
              if (child.stdin && !child.stdin.destroyed) child.stdin.end();
            } catch {}
            if (!postResultCloseTimer) {
              postResultCloseTimer = setTimeout(() => {
                postResultCloseTimer = null;
                if (child.exitCode === null && !child.killed) {
                  terminateChildProcessTree(child);
                }
              }, 3000);
              postResultCloseTimer.unref?.();
            }
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || "";
        for (const line of lines) handleLine(line);
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += String(chunk);
      });

      child.on("error", handleSpawnError);

      if (inputLine) {
        child.stdin.on("error", () => { inputError = true; });
        child.stdin.end(inputLine);
      }

      child.once("close", async (code) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        try {
          if (entry.interrupted) resolve(await finish("interrupted"));
          else if (nativeResultError || code !== 0) {
            await finish("error", scrubSecrets(nativeResultError || stderrBuf.trim() || `claude exited with code ${code}`));
          } else if (inputError) {
            await finish("error", "Claude Code stopped before reading the image input.");
          } else if (!assistantMsg.text.trim()) {
            await finish("error", "Claude Code received no model reply. You can continue in the same session.");
          } else resolve(await finish("completed"));
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      });
    });
  };

  const interruptTurn = async ({ runId, sessionId, reason } = {}) => {
    const entry = runId ? activeProcs.get(runId) : activeSessions.get(sessionId);
    if (!entry) return { ok: false };
    if (entry.desktop) {
      if (reason === "shutdown") entry.monitor.abort();
      return { ok: false, detached: reason === "shutdown" };
    }
    if (entry.nativeMode && reason === "shutdown") {
      entry.detached = true;
      entry.monitor.abort();
      return { ok: false, detached: true };
    }
    if (entry.nativeMode) {
      if (!entry.stop) return { ok: false };
      try {
        await entry.stop();
      } catch {
        return { ok: false };
      }
      entry.interrupted = true;
      entry.monitor.abort();
      return { ok: true };
    }
    if (!entry.child) return { ok: false };
    entry.interrupted = true;
    entry.channel?.clear("interrupted");
    terminateChildProcessTree(entry.child);
    return { ok: true };
  };

  const listPendingInteractions = () => {
    const out = [];
    for (const entry of activeProcs.values()) {
      if (entry.channel) out.push(...entry.channel.list());
    }
    return out;
  };

  const respondToInteraction = async ({ runId = "", sessionId = "", requestId = "", interaction = null, body = {} } = {}) => {
    const desktopAnswer = await desktopQuestions?.respond({ sessionId, requestId, body });
    if (desktopAnswer) return desktopAnswer;
    const targetRunId = String(runId || interaction?.runId || "").trim();
    let entry = targetRunId ? activeProcs.get(targetRunId) : null;
    if (!entry && !runId && requestId) {
      for (const candidate of activeProcs.values()) {
        if (candidate.channel?.has(requestId)) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry || entry.interrupted || !entry.channel) {
      return {
        ok: false,
        notFound: true,
        statusCode: 404,
        error: "The Claude turn owning this interaction has already ended.",
      };
    }
    return entry.channel.respond({
      requestId,
      sessionId: sessionId || interaction?.sessionId || entry.sessionId,
      body,
    });
  };

  function startObserver({ hasSessionViewer }) {
    const socketPath = process.env.HARNESS_HUB_CLAUDE_QUESTIONS_SOCKET;
    if (!socketPath || desktopQuestions || !interactions || !hasSessionViewer) return;
    desktopQuestions = startClaudeDesktopQuestions({ socketPath,
      createChannel: createClaudeInteractionChannel,
      hasViewer: (id) => hasSessionViewer("claude", id),
      onEvent: interactions.emit,
      async findOwner(nativeId) {
        const owner = desktopOwner(await listNativeOwners(nativeId));
        if (!owner) return null;
        const found = await findLocalSession(nativeId);
        return { ...owner, hubSessionId: found?.data.session.id || nativeId };
      },
    });
  }

  function stopObserver() {
    desktopQuestions?.close();
    desktopQuestions = null;
    stopClaudeDesktopReceiptListeners();
  }

  const isSessionIdle = async (sessionId) => {
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return true;
    }
    if (hasActiveProcForSession(cleanId)) return false;
    const found = await findLocalSession(cleanId);
    const nativeId = found?.data.cliSessionId || cleanId;
    const owners = await listNativeOwners(nativeId);
    if (owners.length && desktopOwner(owners)?.status !== "idle") return false;
    return true;
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    if (activeSessions.has(cleanId)) return { ok: false };
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), [hubStoreDir]);
      await fs.unlink(filePath);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  return {
    id: "claude",
    supportsImageInput: true,
    hasActiveRun: (runId) => Boolean(runId && activeProcs.has(runId)),
    isSubprocessRun: (runId) => Boolean(runId && activeProcs.has(runId)),
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    ...(desktopEnabled ? { steerTurn, watchSession, startObserver, stopObserver } : {}),
    interruptTurn,
    respondToInteraction,
    listPendingInteractions,
    isSessionIdle,
    deleteSession
  };
}

