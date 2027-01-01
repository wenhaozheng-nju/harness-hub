import crypto from "node:crypto";
import { readdirSync, statSync, watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  spawnCli,
  stripWinVerbatimPrefix,
  terminateChildProcessTree,
  writeFileAtomic
} from "../lib/platform.mjs";
import {
  assertPathUnderRoots,
  canUseFullAccess as checkFullAccessGate,
  safeSessionFilename,
  safeSessionId,
  sanitizeChildEnv,
  scrubSecrets
} from "../lib/security.mjs";
import { COPILOT_IMAGE_ONLY_PROMPT, stripInputImageMarkers } from "../lib/input-images.mjs";
import { normalizeInteraction, normalizeUserInputAnswers } from "../lib/interactions.mjs";
import { readCodexAsyncQuestionReplies } from "../lib/codex-async-questions.mjs";
import { sanitizeMessageText, sanitizeToolText, toPlainPreview } from "../lib/sanitize.mjs";
import { assertDispatchModelAllowed } from "../lib/model-scoring.mjs";
import { sameSessionWorkspace } from "../lib/session-workspace.mjs";
import {
  deduplicateDatedModelSnapshots,
  formatHumanModelName,
  isNonChatModelId,
} from "../lib/model-catalog-utils.mjs";
import { openReadOnlyDb } from "../lib/db-utils.mjs";
import { countDialogueMessages, mergeHubAndNativeMessages } from "./transcript.mjs";
import {
  CODEX_HANDOFF_CONFIG,
  createCodexAppServer,
  normalizeCodexCollaborationMode,
  sessionFromCodexThread,
} from "../lib/codex-app-server.mjs";
import { findBinaryOnPath } from "../discovery/local.mjs";

const SAFE_MODES = Object.freeze(["read-only", "workspace-write"]);
const FULL_ACCESS_MODE = "danger-full-access";
const MAX_MODEL_CACHE_BYTES = 8 * 1024 * 1024;
const MODEL_CATALOG_TTL_MS = 30_000;
const MAX_JSONL_BYTES = 1_500_000;
const MAX_SCANNED_FILES = 60;
const MAX_SCANNED_THREADS = 200;
const MAX_ROLLOUT_SUMMARY_CACHE = 1500;
const MAX_HUB_FILE_CACHE = 500;
const MAX_ZST_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_ZST_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZST_CACHE_ENTRIES = 4;
const MAX_LOADED_STATUS_PROBES_PER_POLL = 8;
const DEFAULT_OBSERVER_POLL_MS = 4_000;
const OBSERVER_RECONNECT_BASE_MS = 2_000;
const OBSERVER_RECONNECT_MAX_MS = 15_000;
const CODEX_INTERACTION_METHODS = new Set([
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);
const decompressZstd = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : null;

function makeHttpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function archivedSessionError(id) {
  return makeHttpError(`Codex session ${id} is archived. Unarchive it before continuing.`, 409);
}

function isArchivedCliError(message) {
  return /\b(?:thread|session) (?:[\w.:@-]+ )?is archived\b/i.test(message);
}

function parsePositiveTokenInt(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean" || typeof raw === "string") {
    return undefined;
  }
  const num = typeof raw === "bigint" ? Number(raw) : Number(raw);
  return Number.isFinite(num) && Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function normalizeSqliteTimestampMs(msVal, secVal, fallbackMs) {
  const ms = Number(msVal);
  if (Number.isFinite(ms) && ms > 0) return Math.floor(ms);
  const sec = Number(secVal);
  if (Number.isFinite(sec) && sec > 0) {
    return sec < 1e12 ? Math.floor(sec * 1000) : Math.floor(sec);
  }
  return fallbackMs;
}

const PUBLIC_CODEX_MODELS = Object.freeze([
  { id: "gpt-5-codex", displayName: "GPT-5 Codex", name: "GPT-5 Codex", label: "GPT-5 Codex", provider: "openai", default: true },
  { id: "gpt-5", displayName: "GPT-5", name: "GPT-5", label: "GPT-5", provider: "openai" },
  { id: "o4-mini", displayName: "o4-mini", name: "o4-mini", label: "o4-mini", provider: "openai" },
  { id: "o3", displayName: "o3", name: "o3", label: "o3", provider: "openai" }
]);

function parseNativeModelCatalog(items) {
  if (!Array.isArray(items)) return [];
  return items.filter((model) => !model?.hidden && model?.visibility !== "hide")
    .map((model) => {
      const id = String(model?.model || model?.slug || model?.id || "").trim();
      if (!id || isNonChatModelId(id) || /^mai[-_/]/i.test(id)) return null;
      const rawLevels = model?.supportedReasoningEfforts ?? model?.supported_reasoning_levels;
      const efforts = Array.isArray(rawLevels)
        ? [...new Set(rawLevels.map((level) => String(level?.reasoningEffort || level?.effort || level || "").trim())
          .filter((level) => /^[a-z][a-z0-9_-]{0,31}$/.test(level)))]: undefined;
      const defaultEffort = model?.defaultReasoningEffort || model?.default_reasoning_level;
      const friendly = formatHumanModelName(id, model?.displayName || model?.display_name);
      return {
        id,
        displayName: friendly,
        name: friendly,
        label: friendly,
        provider: "openai",
        ...(model?.isDefault ? { default: true } : {}),
        ...(efforts ? { efforts } : {}),
        ...(efforts?.includes(defaultEffort) ? { defaultEffort } : {}),
      };
    })
    .filter((model) => model?.id);
}

function rolloutFileInfo(filePath, stat) {
  return {
    path: filePath,
    mtimeMs: Number(stat.mtimeNs) / 1e6,
    birthtimeMs: Number(stat.birthtimeNs || stat.mtimeNs) / 1e6,
    signature: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
  };
}

function rolloutTail(buffer, truncated) {
  const text = buffer.toString("utf8");
  if (!truncated) return text;
  const firstNl = text.indexOf("\n");
  return firstNl >= 0 ? text.slice(firstNl + 1) : "";
}

async function readBoundedText(filePath, compressedCache) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return "";
    if (/\.zst$/i.test(filePath)) {
      if (!decompressZstd || !stat.size || stat.size > MAX_ZST_COMPRESSED_BYTES) return "";
      const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const cached = compressedCache.get(filePath);
      if (cached?.key === key) {
        compressedCache.delete(filePath);
        compressedCache.set(filePath, cached);
        return cached.text;
      }
      const compressed = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < compressed.length) {
        const { bytesRead } = await handle.read(compressed, offset, compressed.length - offset, offset);
        if (!bytesRead) return "";
        offset += bytesRead;
      }
      const raw = await decompressZstd(compressed, { maxOutputLength: MAX_ZST_DECOMPRESSED_BYTES });
      const tail = Math.max(0, raw.length - MAX_JSONL_BYTES);
      const text = rolloutTail(raw.subarray(tail), tail > 0);
      compressedCache.delete(filePath);
      if (compressedCache.size >= MAX_ZST_CACHE_ENTRIES) {
        compressedCache.delete(compressedCache.keys().next().value);
      }
      compressedCache.set(filePath, { key, text });
      return text;
    }
    const size = Math.min(stat.size, MAX_JSONL_BYTES);
    const offset = Math.max(0, stat.size - size);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, offset);
    return rolloutTail(buf.subarray(0, bytesRead), offset > 0);
  } finally {
    await handle.close();
  }
}

async function walkJsonlFiles(rootDir, out = [], depth = 0) {
  if (depth > 5 || out.length >= MAX_SCANNED_FILES * 2) return out;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  for (const entry of entries) {
    if (out.length >= MAX_SCANNED_FILES * 2) break;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(full, out, depth + 1);
    } else if (entry.isFile() && /\.jsonl(?:\.zst)?$/i.test(entry.name)) {
      try {
        out.push(rolloutFileInfo(full, statSync(full, { bigint: true })));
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

function parseRequestUserInputArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === "object") return rawArgs;
  try {
    const parsed = JSON.parse(String(rawArgs || "{}"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function parseRequestUserInputOutput(rawOutput) {
  if (rawOutput == null) return { answers: null, note: "" };
  let textOut = "";
  if (typeof rawOutput === "string") {
    textOut = rawOutput;
  } else if (Array.isArray(rawOutput)) {
    textOut = rawOutput.map((b) => (typeof b === "string" ? b : b?.text || "")).filter(Boolean).join("\n");
  } else if (typeof rawOutput === "object") {
    if (rawOutput.answers && typeof rawOutput.answers === "object") {
      return { answers: rawOutput.answers, note: "" };
    }
    textOut = JSON.stringify(rawOutput);
  }
  const trimmed = String(textOut || "").trim();
  if (!trimmed) return { answers: null, note: "" };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      if (parsed.answers && typeof parsed.answers === "object") return { answers: parsed.answers, note: "" };
      if (parsed.accepted === true) return { answers: null, note: "Sent to the originating client" };
    }
  } catch {}
  return { answers: null, note: scrubSecrets(sanitizeToolText(trimmed)).slice(0, 400) };
}

function parseAsyncQuestionReplies(text, questionItemsByCallId) {
  const rows = readCodexAsyncQuestionReplies(text);
  if (!rows.length) return null;
  const replies = [];
  for (const { itemId, index, answer } of rows) {
    const question = questionItemsByCallId.get(itemId);
    if (!question?.isAsync || !question.parsedArgs.questions?.[index]) return null;
    replies.push({ question, questionIndex: index, answer: scrubSecrets(sanitizeToolText(answer).trim()) });
  }
  return replies;
}

export function formatRequestUserInputMessage(parsedArgs, rawOutput = null, asyncAnswers = null) {
  const questions = Array.isArray(parsedArgs?.questions) ? parsedArgs.questions : [];
  const { answers, note } = parseRequestUserInputOutput(rawOutput);
  const lines = ["**Interactive Question**"];

  if (questions.length === 0) {
    lines.push("Requested user input.");
  } else {
    for (let idx = 0; idx < questions.length; idx++) {
      const q = questions[idx] || {};
      const qId = String(q.id || `q${idx + 1}`);
      const header = q.header ? `[${String(q.header)}] ` : "";
      const qText = scrubSecrets(sanitizeToolText(String(q.question || q.title || "")).trim());
      lines.push(`${idx + 1}. ${header}${qText || "Requested user input."}`);
      const opts = Array.isArray(q.options) ? q.options : [];
      for (const opt of opts) {
        const label = scrubSecrets(sanitizeToolText(typeof opt === "string" ? opt : String(opt?.label || "")).trim());
        const desc = String(opt?.description || "").trim();
        if (label) {
          lines.push(`   - **${label}**${desc ? ` — ${desc}` : ""}`);
        }
      }
      const ansObj = asyncAnswers?.get(idx) ?? answers?.[qId];
      if (ansObj !== undefined) {
        const list = Array.isArray(ansObj?.answers)
          ? ansObj.answers
          : Array.isArray(ansObj)
          ? ansObj
          : [ansObj];
        const cleanAns = list.map((x) => scrubSecrets(String(x ?? "").trim())).filter(Boolean);
        if (cleanAns.length > 0) {
          lines.push(`   - Answer: ${cleanAns.join(" / ")}`);
        }
      }
    }
  }

  if (note && !asyncAnswers?.size) {
    lines.push(`\n> Status: ${note}`);
  }
  return lines.join("\n");
}

function makeCodexRequestId(threadId, rawId) {
  return `codex:${threadId || "global"}:${String(rawId)}`;
}

function sanitizeRpcThreadId(raw) {
  const str = String(raw || "").trim();
  if (!str) return "";
  try {
    return safeSessionId(str);
  } catch {
    return str.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 160);
  }
}

export function buildCodexInteractionFromRpcRequest(
  msg,
  { fallbackThreadId = "", runId = "", turnId = "", source = "hub" } = {}
) {
  if (!msg || msg.id === undefined || msg.id === null || typeof msg.method !== "string") return null;
  const method = String(msg.method);
  if (!CODEX_INTERACTION_METHODS.has(method)) return null;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};
  const threadId = sanitizeRpcThreadId(
    params.threadId || params.conversationId || params.thread?.id || fallbackThreadId
  );
  const resolvedTurnId = String(params.turnId || turnId || "");
  const requestId = makeCodexRequestId(threadId, msg.id);
  const createdAtMs = Number(params.startedAtMs) || Date.now();

  if (method === "item/tool/requestUserInput") {
    const questions = (Array.isArray(params.questions) ? params.questions : []).map((q, idx) => ({
      id: String(q?.id || `q${idx + 1}`),
      header: String(q?.header || ""),
      question: String(q?.question || q?.title || ""),
      options: Array.isArray(q?.options)
        ? q.options.map((o) =>
            typeof o === "string"
              ? { label: o, description: "" }
              : {
                  label: String(o?.label ?? o?.title ?? o?.text ?? o?.value ?? ""),
                  description: String(o?.description || ""),
                  ...(typeof o?.value === "string" && o.value ? { value: o.value } : {}),
                }
          )
        : [],
      allowFreeform: q?.allowFreeform !== false,
      multiSelect: Boolean(q?.multiSelect || q?.isMultiSelect),
      isOther: q?.isOther !== undefined ? Boolean(q.isOther) : true,
      isSecret: Boolean(q?.isSecret),
      ...(q?.allowEmpty === true ? { allowEmpty: true } : {}),
    }));
    const firstHeader = questions.length === 1 && questions[0].header ? questions[0].header : "";
    return normalizeInteraction({
      requestId,
      rawRequestId: msg.id,
      harness: "codex",
      sessionId: threadId,
      runId,
      turnId: resolvedTurnId,
      method,
      kind: "user_input",
      title: firstHeader ? `User Input · ${firstHeader}` : "User Input Required",
      message: questions.map((q) => q.question).filter(Boolean).join("\n"),
      questions,
      schema: null,
      actions: [
        { id: "submit", label: "Submit", style: "primary" },
        { id: "dismiss", label: "Dismiss", style: "secondary" },
      ],
      details: {
        itemId: String(params.itemId || ""),
        autoResolutionMs: params.autoResolutionMs ?? null,
      },
      isBlocking: params.isBlocking !== false,
      source,
      createdAtMs,
    });
  }

  if (method === "mcpServer/elicitation/request") {
    const mode = String(params.mode || "form");
    const serverName = String(params.serverName || "MCP");
    const schema =
      params.requestedSchema && typeof params.requestedSchema === "object" ? params.requestedSchema : null;
    return normalizeInteraction({
      requestId,
      rawRequestId: msg.id,
      harness: "codex",
      sessionId: threadId,
      runId,
      turnId: resolvedTurnId,
      method,
      kind: "form_elicitation",
      title: `MCP Elicitation · ${serverName}`,
      message: String(params.message || ""),
      questions: [],
      schema,
      actions: [
        { id: "accept", label: "Submit", style: "primary" },
        { id: "decline", label: "Decline", style: "danger" },
        { id: "cancel", label: "Cancel", style: "secondary" },
      ],
      details: {
        serverName,
        mode,
        url: params.url ? String(params.url) : "",
        elicitationId: params.elicitationId ? String(params.elicitationId) : "",
      },
      isBlocking: true,
      source,
      createdAtMs,
    });
  }

  if (method === "item/commandExecution/requestApproval") {
    const cmdStr = Array.isArray(params.command)
      ? params.command.join(" ")
      : params.command
      ? String(params.command)
      : "";
    const msgParts = [];
    if (params.reason) msgParts.push(String(params.reason));
    if (cmdStr) msgParts.push(`$ ${cmdStr}`);
    if (params.cwd) msgParts.push(`Directory: ${String(params.cwd)}`);
    return normalizeInteraction({
      requestId,
      rawRequestId: msg.id,
      harness: "codex",
      sessionId: threadId,
      runId,
      turnId: resolvedTurnId,
      method,
      kind: "approval",
      title: params.kind === "network" ? "Network Approval Required" : "Command Approval Required",
      message: msgParts.join("\n") || "Codex requested approval to execute a command.",
      questions: [],
      schema: null,
      actions: [
        { id: "accept", label: "Allow Once", style: "primary" },
        { id: "acceptForSession", label: "Allow for Session", style: "secondary" },
        { id: "decline", label: "Decline", style: "danger" },
        { id: "cancel", label: "Cancel", style: "ghost" },
      ],
      details: {
        approvalKind: String(params.kind || "command"),
        itemId: String(params.itemId || ""),
        approvalId: params.approvalId ? String(params.approvalId) : "",
        command: cmdStr,
        cwd: params.cwd ? String(params.cwd) : "",
        reason: params.reason ? String(params.reason) : "",
        proposedExecpolicyAmendment: params.proposedExecpolicyAmendment || null,
        networkApprovalContext: params.networkApprovalContext || null,
        proposedNetworkPolicyAmendments: params.proposedNetworkPolicyAmendments || null,
      },
      isBlocking: true,
      source,
      createdAtMs,
    });
  }

  if (method === "item/fileChange/requestApproval") {
    const msgParts = [];
    if (params.reason) msgParts.push(String(params.reason));
    if (params.grantRoot) msgParts.push(`Grant root: ${String(params.grantRoot)}`);
    return normalizeInteraction({
      requestId,
      rawRequestId: msg.id,
      harness: "codex",
      sessionId: threadId,
      runId,
      turnId: resolvedTurnId,
      method,
      kind: "approval",
      title: "File Change Approval Required",
      message: msgParts.join("\n") || "Codex requested approval to modify files.",
      questions: [],
      schema: null,
      actions: [
        { id: "accept", label: "Allow Once", style: "primary" },
        { id: "acceptForSession", label: "Allow for Session", style: "secondary" },
        { id: "decline", label: "Decline", style: "danger" },
        { id: "cancel", label: "Cancel", style: "ghost" },
      ],
      details: {
        approvalKind: "file_change",
        itemId: String(params.itemId || ""),
        grantRoot: params.grantRoot ? String(params.grantRoot) : "",
        reason: params.reason ? String(params.reason) : "",
      },
      isBlocking: true,
      source,
      createdAtMs,
    });
  }

  if (method === "item/permissions/requestApproval") {
    const msgParts = [];
    if (params.reason) msgParts.push(String(params.reason));
    if (params.cwd) msgParts.push(`Directory: ${String(params.cwd)}`);
    return normalizeInteraction({
      requestId,
      rawRequestId: msg.id,
      harness: "codex",
      sessionId: threadId,
      runId,
      turnId: resolvedTurnId,
      method,
      kind: "approval",
      title: "Permissions Approval Required",
      message: msgParts.join("\n") || "Codex requested additional permissions.",
      questions: [],
      schema: null,
      actions: [
        { id: "accept", label: "Allow for Turn", style: "primary" },
        { id: "acceptForSession", label: "Allow for Session", style: "secondary" },
        { id: "decline", label: "Decline", style: "danger" },
      ],
      details: {
        approvalKind: "permissions",
        itemId: String(params.itemId || ""),
        cwd: params.cwd ? String(params.cwd) : "",
        reason: params.reason ? String(params.reason) : "",
        permissions: params.permissions || {},
      },
      isBlocking: true,
      source,
      createdAtMs,
    });
  }

  if (method === "execCommandApproval") {
    const cmdStr = Array.isArray(params.command) ? params.command.join(" ") : String(params.command || "");
    const msgParts = [];
    if (params.reason) msgParts.push(String(params.reason));
    if (cmdStr) msgParts.push(`$ ${cmdStr}`);
    if (params.cwd) msgParts.push(`Directory: ${String(params.cwd)}`);
    return normalizeInteraction({
      requestId,
      rawRequestId: msg.id,
      harness: "codex",
      sessionId: threadId,
      runId,
      turnId: resolvedTurnId,
      method,
      kind: "approval",
      title: "Command Approval Required",
      message: msgParts.join("\n") || "Codex requested approval to execute a command.",
      questions: [],
      schema: null,
      actions: [
        { id: "accept", label: "Allow Once", style: "primary" },
        { id: "acceptForSession", label: "Allow for Session", style: "secondary" },
        { id: "decline", label: "Decline", style: "danger" },
        { id: "cancel", label: "Cancel", style: "ghost" },
      ],
      details: {
        approvalKind: "exec_legacy",
        callId: String(params.callId || ""),
        command: cmdStr,
        cwd: String(params.cwd || ""),
        reason: params.reason ? String(params.reason) : "",
      },
      isBlocking: true,
      source,
      createdAtMs,
    });
  }

  const files = params.fileChanges && typeof params.fileChanges === "object" ? Object.keys(params.fileChanges) : [];
  const msgParts = [];
  if (params.reason) msgParts.push(String(params.reason));
  if (files.length) msgParts.push(`Files: ${files.join(", ")}`);
  if (params.grantRoot) msgParts.push(`Grant root: ${String(params.grantRoot)}`);
  return normalizeInteraction({
    requestId,
    rawRequestId: msg.id,
    harness: "codex",
    sessionId: threadId,
    runId,
    turnId: resolvedTurnId,
    method,
    kind: "approval",
    title: "Patch Approval Required",
    message: msgParts.join("\n") || "Codex requested approval to apply file changes.",
    questions: [],
    schema: null,
    actions: [
      { id: "accept", label: "Allow Once", style: "primary" },
      { id: "acceptForSession", label: "Allow for Session", style: "secondary" },
      { id: "decline", label: "Decline", style: "danger" },
      { id: "cancel", label: "Cancel", style: "ghost" },
    ],
    details: {
      approvalKind: "patch_legacy",
      callId: String(params.callId || ""),
      files,
      grantRoot: params.grantRoot ? String(params.grantRoot) : "",
      reason: params.reason ? String(params.reason) : "",
    },
    isBlocking: true,
    source,
    createdAtMs,
  });
}

function coerceElicitationContent(rawContent, schema) {
  if (rawContent === null || rawContent === undefined) return {};
  if (typeof rawContent !== "object" || Array.isArray(rawContent)) {
    throw makeHttpError("Form elicitation content must be an object", 400);
  }
  const out = { ...rawContent };
  const props = schema?.properties;
  if (props && typeof props === "object") {
    for (const [key, propSchema] of Object.entries(props)) {
      if (!(key in out) || out[key] === undefined) continue;
      const val = out[key];
      const rawType = Array.isArray(propSchema?.type)
        ? propSchema.type.find((t) => t !== "null")
        : propSchema?.type;
      if (rawType === "boolean" && typeof val === "string") {
        const lower = val.trim().toLowerCase();
        if (lower === "true") out[key] = true;
        else if (lower === "false") out[key] = false;
      } else if ((rawType === "integer" || rawType === "number") && typeof val === "string" && val.trim() !== "") {
        const num = Number(val);
        if (Number.isFinite(num) && (rawType !== "integer" || Number.isInteger(num))) {
          out[key] = num;
        }
      }
    }
  }
  return out;
}

function normalizeApprovalDecision(raw) {
  const s = String(raw ?? "").trim();
  if (s === "accept" || s === "approve" || s === "allow" || s === "approved") return "accept";
  if (s === "acceptForSession" || s === "approved_for_session") return "acceptForSession";
  if (s === "cancel" || s === "abort") return "cancel";
  return "decline";
}

export function buildCodexRpcResponseFromUserBody(entry, body = {}) {
  const method = entry?.method || entry?.interaction?.method || "";
  const b = body && typeof body === "object" ? body : {};

  if (method === "item/tool/requestUserInput") {
    const act = String(b.action || "submit").trim().toLowerCase();
    if (act === "dismiss" || act === "cancel") {
      return { answers: {} };
    }
    const rawAnswers = b.answers !== undefined ? b.answers : b.answer !== undefined ? b.answer : {};
    return {
      answers: normalizeUserInputAnswers(rawAnswers, entry?.interaction?.questions || []),
    };
  }

  if (method === "mcpServer/elicitation/request") {
    const rawAction = String(b.action || b.decision || "decline").trim().toLowerCase();
    const action =
      rawAction === "accept" || rawAction === "submit" || rawAction === "approve"
        ? "accept"
        : rawAction === "cancel"
        ? "cancel"
        : "decline";
    const rawContent =
      b.content !== undefined
        ? b.content
        : b.values !== undefined
        ? b.values
        : b.formValues !== undefined
        ? b.formValues
        : {};
    const out = {
      action,
      content: action === "accept" ? coerceElicitationContent(rawContent, entry?.interaction?.schema) : null,
    };
    if (b._meta !== undefined) out._meta = b._meta;
    return out;
  }

  if (method === "item/commandExecution/requestApproval") {
    const rawDecision = b.decision !== undefined ? b.decision : b.action;
    if (rawDecision && typeof rawDecision === "object") {
      return { decision: rawDecision };
    }
    const amendment = b.execpolicyAmendment ?? b.execpolicy_amendment;
    if (amendment !== undefined && amendment !== null) {
      return {
        decision: {
          acceptWithExecpolicyAmendment: {
            execpolicy_amendment: amendment,
          },
        },
      };
    }
    return { decision: normalizeApprovalDecision(rawDecision) };
  }

  if (method === "item/fileChange/requestApproval") {
    const rawDecision = b.decision !== undefined ? b.decision : b.action;
    if (rawDecision && typeof rawDecision === "object") {
      return { decision: rawDecision };
    }
    return { decision: normalizeApprovalDecision(rawDecision) };
  }

  if (method === "item/permissions/requestApproval") {
    if (b.permissions && typeof b.permissions === "object") {
      const out = {
        permissions: b.permissions,
        scope: b.scope === "session" ? "session" : "turn",
      };
      if (typeof b.strictAutoReview === "boolean") out.strictAutoReview = b.strictAutoReview;
      return out;
    }
    const decision = normalizeApprovalDecision(b.decision !== undefined ? b.decision : b.action);
    if (decision === "accept" || decision === "acceptForSession") {
      return {
        permissions: entry?.params?.permissions || entry?.interaction?.details?.permissions || {},
        scope: decision === "acceptForSession" || b.scope === "session" ? "session" : "turn",
      };
    }
    return { permissions: {}, scope: "turn" };
  }

  const rawDecision = b.decision !== undefined ? b.decision : b.action;
  if (rawDecision && typeof rawDecision === "object") {
    return { decision: rawDecision };
  }
  const normalized = normalizeApprovalDecision(rawDecision);
  const legacyMap = {
    accept: "approved",
    acceptForSession: "approved_for_session",
    decline: "denied",
    cancel: "abort",
  };
  return { decision: legacyMap[normalized] || "denied" };
}

export function parseCodexRollout(rawText, fileInfo) {
  const messages = [];
  const questionItemsByCallId = new Map();
  const toolItemsByCallId = new Map();
  let currentTurnId = "";
  let sessionId = path.basename(fileInfo.path).replace(/\.jsonl(?:\.zst)?$/i, "").replace(/^rollout-/, "");
  let cwd = "";
  let model = "gpt-5-codex";
  let reasoningEffort = "";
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
      if (obj.payload.cwd) cwd = stripWinVerbatimPrefix(String(obj.payload.cwd));
    } else if (obj.type === "turn_context" && obj.payload) {
      currentTurnId = String(obj.payload.turn_id || obj.payload.turnId || currentTurnId).trim();
      if (obj.payload.cwd) cwd = stripWinVerbatimPrefix(String(obj.payload.cwd));
      if (obj.payload.model) model = String(obj.payload.model);
      reasoningEffort = String(obj.payload.effort || obj.payload.reasoning_effort ||
        obj.payload.collaboration_mode?.settings?.reasoning_effort || reasoningEffort);
    } else if (obj.type === "event_msg" && obj.payload?.type === "task_started") {
      currentTurnId = String(obj.payload.turn_id || obj.payload.turnId || "").trim();
    } else if (obj.type === "event_msg" && (obj.payload?.type === "task_complete" || obj.payload?.type === "turn_aborted")) {
      currentTurnId = "";
    } else if (obj.type === "response_item" && obj.payload) {
      const p = obj.payload;
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
        const rawText = extractTextFromContent(p.content);
        const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
        if (p.role === "user" && Array.isArray(kinds) && kinds.length === 1 && kinds[0] === "unknown" && rawText.startsWith(
          "Side conversation boundary.\n\nEverything before this boundary is inherited history from the parent thread."
        )) continue;
        const questionReplies = p.role === "user" ? parseAsyncQuestionReplies(rawText, questionItemsByCallId) : null;
        if (questionReplies) {
          for (const { question, questionIndex, answer } of questionReplies) {
            question.answers.set(questionIndex, answer);
            question.item.text = formatRequestUserInputMessage(question.parsedArgs, question.output, question.answers);
          }
          continue;
        }
        const text = sanitizeMessageText(rawText, { role: p.role }).trim();
        if (text) {
          if (p.role === "user" && !title) title = text.slice(0, 72);
          const phase = p.role === "assistant" ? p.phase : "";
          messages.push({
            id: p.id || `msg_${messages.length + 1}`,
            role: p.role,
            text,
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
            ...(phase === "commentary" || phase === "final_answer" ? { phase } : {}),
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
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
            status: "completed",
            createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
            collapsible: true
          });
        }
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        const bareName = String(p.name || "").replace(/^functions\./, "");
        if (bareName === "request_user_input" || bareName === "request_user_input_async") {
          const rawArgs =
            typeof p.arguments === "string"
              ? p.arguments
              : typeof p.input === "string"
              ? p.input
              : JSON.stringify(p.input || p.arguments || {});
          const parsedArgs = parseRequestUserInputArgs(rawArgs);
          const qItem = {
            id: p.call_id || `tool_${messages.length + 1}`,
            role: "assistant",
            phase: "interaction",
            isInteractionPrompt: true,
            title: "Interactive Question",
            text: formatRequestUserInputMessage(parsedArgs, null),
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
            status: p.status === "failed" ? "error" : "completed",
            createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
            collapsible: false,
          };
          messages.push(qItem);
          if (p.call_id) {
            questionItemsByCallId.set(p.call_id, { item: qItem, parsedArgs, isAsync: bareName === "request_user_input_async", answers: new Map() });
          }
        } else {
          const toolItem = {
            id: p.call_id || `tool_${messages.length + 1}`,
            role: "tool",
            title: String(p.name || "tool"),
            text: scrubSecrets(typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.input || {}, null, 2)),
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
            status: "completed",
            createdAtMs: Number.isFinite(ts) ? ts : updatedAtMs,
            collapsible: true
          };
          messages.push(toolItem);
          if (p.call_id) toolItemsByCallId.set(p.call_id, toolItem);
        }
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const callId = p.call_id || "";
        if (callId && questionItemsByCallId.has(callId)) {
          const recQ = questionItemsByCallId.get(callId);
          recQ.output = p.output;
          recQ.item.text = formatRequestUserInputMessage(recQ.parsedArgs, recQ.output, recQ.answers);
        } else if (callId && toolItemsByCallId.has(callId)) {
          const toolItem = toolItemsByCallId.get(callId);
          const output = typeof p.output === "string" ? p.output :
            Array.isArray(p.output) ? p.output.map((part) => typeof part === "string" ? part : part?.text || "").join("\n") :
            p.output == null ? "" : JSON.stringify(p.output, null, 2);
          const clean = sanitizeToolText(scrubSecrets(output));
          if (clean && !toolItem.text.endsWith(clean)) toolItem.text = [toolItem.text, clean].filter(Boolean).join("\n\n");
        }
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
      preview: toPlainPreview(lastMsg?.text || "", 140),
      cwd: cwd || process.cwd(),
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      status: "idle",
      createdAtMs,
      updatedAtMs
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
    nativeDialogueCount: nativeRecord?.dialogueCount,
    isRunning,
    stripUserMarkers: stripInputImageMarkers,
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

  const genericHubTitle = isGenericSessionTitle(hubSession.title, "Codex", [hubSession.id, resolvedNativeId]);
  const title =
    genericHubTitle && nativeSession.title
      ? nativeSession.title
      : (hubSession.title || nativeSession.title || `Codex ${String(hubSession.id || resolvedNativeId).slice(0, 12)}`);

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
    model: nativeIsFresher && nativeSession.model ? nativeSession.model : (hubSession.model || nativeSession.model || "gpt-5-codex"),
    reasoningEffort: nativeIsFresher
      ? nativeSession.reasoningEffort || hubSession.reasoningEffort
      : hubSession.reasoningEffort || nativeSession.reasoningEffort,
    status: isRunning
      ? "running"
      : (hubSession.status === "error" && !nativeIsFresher ? "error" : (nativeSession.status || hubSession.status || "idle")),
    createdAtMs,
    updatedAtMs,
    ...((hubSession.pinned || nativeSession.pinned) ? { pinned: true } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {})
  };
  if (tokensUsed === undefined) delete mergedSession.tokensUsed;

  const mergedRecord = {
    ...hubRecord,
    session: mergedSession,
    messages: mergedTranscript.messages,
    ...(cliSessionId ? { cliSessionId } : {})
  };

  return {
    record: mergedRecord,
    syncedFromNative: Boolean(mergedTranscript.usedNative || nativeIsFresher)
  };
}

export function createCodexAdapter({ config = {}, discovery, interactions, connectAppServerClient } = {}) {
  const home = os.homedir();
  const codexHome = config.codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const codexSessionsDir = path.join(codexHome, "sessions");
  const stateDir = config.stateDir || config.dataDir || path.join(home, ".harness-hub");
  const hubStoreDir = path.join(stateDir, "sessions", "codex");
  const allowedRoots = [codexHome, codexSessionsDir, hubStoreDir];
  const activeProcs = new Map();
  const compressedCache = new Map();
  const pendingRolloutReads = new Map();
  const rolloutSummaryCache = new Map();
  const hubFileCache = new Map();
  let sqliteThreadsCache = { sig: "", entries: [] };
  let sqliteArchivedCache = { sig: "", archivedIds: new Set() };
  let sqliteModulePromise = null;
  const loadDatabaseSync = async () => {
    if (!sqliteModulePromise) {
      sqliteModulePromise = import("node:sqlite").then((m) => m.DatabaseSync);
    }
    return sqliteModulePromise;
  };
  const getSqliteSignature = (dbPath) => {
    try {
      const mainStat = statSync(dbPath, { bigint: true });
      if (!mainStat.isFile()) return "";
      let walSig = "0";
      try {
        const walStat = statSync(`${dbPath}-wal`, { bigint: true });
        if (walStat.isFile()) {
          walSig = `${walStat.size}:${walStat.mtimeNs}:${walStat.ctimeNs}`;
        }
      } catch {}
      return `${dbPath}|${mainStat.size}:${mainStat.mtimeNs}:${mainStat.ctimeNs}|${walSig}`;
    } catch {
      return "";
    }
  };
  const rolloutWatches = new Map();
  const pendingRpcInteractions = new Map();
  const observerState = {
    enabled: false,
    shouldPoll: null,
    client: null,
    connecting: false,
    polling: false,
    subscribedThreads: new Set(),
    activeFlagThreads: new Map(),
    observedThreads: new Map(),
    loadedScanOffset: 0,
    pollTimer: null,
    reconnectTimer: null,
    reconnectDelayMs: OBSERVER_RECONNECT_BASE_MS,
  };
  const canUseFullAccess = checkFullAccessGate(config, {
    adapterOptIn:
      config.codexAllowFullAccess !== undefined
        ? config.codexAllowFullAccess === true
        : process.env.HARNESS_HUB_CODEX_ALLOW_FULL_ACCESS === "1"
        ? true
        : undefined,
  });
  let modelCatalog = { until: 0, promise: null };

  const emitInteraction = (event, turnEmit = null) => {
    try {
      interactions?.emit?.(event);
    } catch {}
    if (typeof turnEmit === "function") {
      try {
        turnEmit(event);
      } catch {}
    }
  };

  const countPendingForThread = (threadId) => {
    if (!threadId) return 0;
    let count = 0;
    for (const entry of pendingRpcInteractions.values()) {
      if (entry.threadId === threadId) count += 1;
    }
    return count;
  };

  const pickPrimaryTurnEmit = (entry) => {
    for (const sock of entry.sockets.values()) {
      if (sock.source === "hub" && typeof sock.onEvent === "function") return sock.onEvent;
    }
    for (const sock of entry.sockets.values()) {
      if (typeof sock.onEvent === "function") return sock.onEvent;
    }
    return null;
  };

  const pickOpenResponder = (entry) => {
    for (const sock of entry.sockets.values()) {
      if (sock.source === "hub" && sock.client?.isOpen?.()) return sock;
    }
    for (const sock of entry.sockets.values()) {
      if (sock.client?.isOpen?.()) return sock;
    }
    return null;
  };

  const handleRpcServerRequest = (
    message,
    sendResponse,
    { client, fallbackThreadId = "", runId = "", turnId = "", source = "hub", onEvent = null } = {}
  ) => {
    const interaction = buildCodexInteractionFromRpcRequest(message, {
      fallbackThreadId,
      runId,
      turnId,
      source,
    });
    if (!interaction) return false;
    if (interaction.sessionId && appServer && !appServer.isWorkspaceAllowed(interaction.cwd)) {
      if (interaction.cwd) return false;
    }
    const existing = pendingRpcInteractions.get(interaction.requestId);
    if (existing) {
      existing.sockets.set(client, { client, sendResponse, source, runId, onEvent });
      let upgraded = false;
      if (source === "hub" && existing.interaction.source !== "hub") {
        existing.interaction = {
          ...existing.interaction,
          source: "hub",
          runId: runId || existing.runId,
          turnId: turnId || existing.turnId,
        };
        existing.runId = runId || existing.runId;
        existing.turnId = turnId || existing.turnId;
        upgraded = true;
      }
      if (upgraded) {
        emitInteraction(
          {
            type: "interaction.requested",
            harness: "codex",
            sessionId: existing.threadId,
            runId: existing.runId,
            turnId: existing.turnId,
            interaction: existing.interaction,
          },
          onEvent
        );
      }
      return true;
    }

    const entry = {
      requestId: interaction.requestId,
      rawId: message.id,
      method: message.method,
      threadId: interaction.sessionId,
      turnId: interaction.turnId,
      runId: interaction.runId,
      params: message.params && typeof message.params === "object" ? message.params : {},
      interaction,
      sending: false,
      sockets: new Map([[client, { client, sendResponse, source, runId, onEvent }]]),
    };
    pendingRpcInteractions.set(entry.requestId, entry);
    emitInteraction(
      {
        type: "interaction.requested",
        harness: "codex",
        sessionId: entry.threadId,
        runId: entry.runId,
        turnId: entry.turnId,
        interaction: entry.interaction,
      },
      onEvent
    );
    return true;
  };

  const resolvePendingByServerNotification = (params = {}, fallbackOnEvent = null) => {
    const rawReqId = params?.requestId;
    if (rawReqId === undefined || rawReqId === null) return;
    const threadId = sanitizeRpcThreadId(params.threadId || "");
    const exactKey = threadId ? makeCodexRequestId(threadId, rawReqId) : "";
    for (const [reqId, entry] of Array.from(pendingRpcInteractions.entries())) {
      const matches =
        (exactKey && reqId === exactKey) ||
        (String(entry.rawId) === String(rawReqId) && (!threadId || entry.threadId === threadId));
      if (!matches) continue;
      const turnEmit = pickPrimaryTurnEmit(entry) || fallbackOnEvent;
      pendingRpcInteractions.delete(reqId);
      emitInteraction(
        {
          type: "interaction.resolved",
          harness: "codex",
          sessionId: entry.threadId,
          runId: entry.runId,
          requestId: entry.requestId,
          reason: "server_resolved",
        },
        turnEmit
      );
    }
  };

  const resolvePendingForThread = (threadId, { turnId = "", reason = "turn_completed", fallbackOnEvent = null } = {}) => {
    if (!threadId) return;
    for (const [reqId, entry] of Array.from(pendingRpcInteractions.entries())) {
      if (entry.threadId !== threadId) continue;
      if (turnId && entry.turnId && entry.turnId !== turnId) continue;
      const turnEmit = pickPrimaryTurnEmit(entry) || fallbackOnEvent;
      pendingRpcInteractions.delete(reqId);
      emitInteraction(
        {
          type: "interaction.resolved",
          harness: "codex",
          sessionId: entry.threadId,
          runId: entry.runId,
          requestId: entry.requestId,
          reason,
        },
        turnEmit
      );
    }
  };

  const detachClientFromPendingInteractions = (client, { reason = "socket_closed", onEvent = null } = {}) => {
    if (!client) return;
    for (const [reqId, entry] of Array.from(pendingRpcInteractions.entries())) {
      if (!entry.sockets.has(client)) continue;
      const turnEmit = entry.sockets.get(client)?.onEvent || onEvent || null;
      entry.sockets.delete(client);
      if (entry.sockets.size === 0) {
        pendingRpcInteractions.delete(reqId);
        emitInteraction(
          {
            type: "interaction.resolved",
            harness: "codex",
            sessionId: entry.threadId,
            runId: entry.runId,
            requestId: entry.requestId,
            reason,
          },
          turnEmit
        );
      }
    }
  };

  const resolveNativeId = async (id) => {
    const cleanId = safeSessionId(id);
    if (!cleanId.startsWith("codex_")) return cleanId;
    const { map } = await scanLocalRollouts(cleanId);
    const nativeId = map.get(cleanId)?.data?.cliSessionId;
    if (!nativeId) throw makeHttpError("Codex session does not have a native thread binding", 409);
    return safeSessionId(nativeId);
  };

  const appServer = config.codexAppServerUrl && !config.demo ? createCodexAppServer({
    config,
    resolveNativeId,
    readArchived: async (id) => (await readArchivedThreadIds([id])).has(id),
    ...(connectAppServerClient ? { connectClient: connectAppServerClient } : {}),
    onServerRequest: handleRpcServerRequest,
    onInteraction: emitInteraction,
    allowFullAccess: canUseFullAccess,
    onServerNotification: (method, params, ctx = {}) => {
      if (method === "serverRequest/resolved") {
        resolvePendingByServerNotification(params, ctx.onEvent);
      } else if (method === "turn/completed" && ctx.threadId) {
        resolvePendingForThread(ctx.threadId, {
          turnId: ctx.turnId || params?.turn?.id || "",
          reason: "turn_completed",
          fallbackOnEvent: ctx.onEvent,
        });
      }
    },
    onClientClosed: (client, ctx = {}) => {
      detachClientFromPendingInteractions(client, {
        reason: ctx.reason || "socket_closed",
        onEvent: ctx.onEvent,
      });
    },
    getObservedSessions: () => [...observerState.observedThreads.values()],
  }) : null;

  const resolveSafeMode = (mode) => {
    if (mode === FULL_ACCESS_MODE) {
      if (!canUseFullAccess) {
        throw makeHttpError("Codex full access requires a loopback Hub or explicit host opt-in", 403);
      }
      return mode;
    }
    return SAFE_MODES.includes(mode) ? mode : "workspace-write";
  };

  const readArchivedThreadIds = async (ids) => {
    const archivedIds = new Set();
    if (!ids.length) return archivedIds;
    let db = null;
    try {
      const dbPath = assertPathUnderRoots(path.join(codexHome, "state_5.sqlite"), [codexHome]);
      const sig = getSqliteSignature(dbPath);
      if (!sig) return archivedIds;
      if (sqliteArchivedCache.sig === sig) {
        for (const id of ids) {
          if (sqliteArchivedCache.archivedIds.has(id)) archivedIds.add(id);
        }
        return archivedIds;
      }
      db = openReadOnlyDb(dbPath, { timeout: 400 });
      if (!db) return archivedIds;
      if (!db.prepare("PRAGMA table_info(threads)").all().some((col) => col.name === "archived")) {
        sqliteArchivedCache = { sig, archivedIds: new Set() };
        return archivedIds;
      }
      const allArchived = new Set(
        db
          .prepare("SELECT id FROM threads WHERE archived IS NOT NULL AND archived != 0")
          .all()
          .map((row) => String(row?.id || "").trim())
          .filter(Boolean)
      );
      sqliteArchivedCache = { sig, archivedIds: allArchived };
      for (const id of ids) {
        if (allArchived.has(id)) archivedIds.add(id);
      }
      return archivedIds;
    } catch {
      return archivedIds;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
      }
    }
  };

  const hasActiveProcForSession = (sessionId) => {
    for (const entry of activeProcs.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  };
  const findActiveCliSession = (id) => [...activeProcs.values()].find((entry) =>
    entry.sessionId === id || entry.record.cliSessionId === id);
  const isHubRecordRunning = (hubRecord) =>
    hubRecord?.session?.status === "running" || hasActiveProcForSession(hubRecord?.session?.id);

  const getDiscovered = () =>
    discovery?.getSnapshot?.()?.localHarnesses?.find((h) => h.id === "codex") || null;

  const getDescriptor = () => {
    const info = getDiscovered();
    return {
      id: "codex",
      name: appServer ? "Codex App Server" : "Codex CLI",
      category: appServer ? "app-server" : info?.category || "cli",
      available: Boolean(appServer || info?.available),
      running: Boolean(info?.running),
      remote: false,
      safeModes: canUseFullAccess ? [...SAFE_MODES, FULL_ACCESS_MODE] : [...SAFE_MODES],
      defaultMode: "workspace-write",
      supportsStreaming: true,
      supportsSessions: true,
      supportsTurnSteering: Boolean(appServer),
      icon: "terminal"
    };
  };

  const loadModelCatalog = async () => {
    const fallback = () => PUBLIC_CODEX_MODELS.map((model) => ({ ...model }));
    if (config.demo) return fallback();
    const nativeConfigPromise = fs.readFile(path.join(codexHome, "config.toml"), "utf8").catch(() => "");
    const [cachedModels, liveModels, nativeConfig] = await Promise.all([
      nativeConfigPromise.then(async (nativeConfig) => {
        const settings = nativeConfig.split(/^\s*\[/m, 1)[0];
        const configuredCatalog = settings.match(/^\s*model_catalog_json\s*=\s*["']([^"'\r\n]+)["']/m)?.[1];
        const byId = new Map();
        for (const file of ["models_cache.json", "model_catalog.compat.json", configuredCatalog].filter(Boolean)) {
          try {
            const cachePath = assertPathUnderRoots(path.resolve(codexHome, file), [codexHome]);
            const stat = await fs.stat(cachePath);
            if (!stat.isFile() || stat.size > MAX_MODEL_CACHE_BYTES) continue;
            for (const model of parseNativeModelCatalog(JSON.parse(await fs.readFile(cachePath, "utf8")).models)) {
              byId.set(model.id, model);
            }
          } catch {}
        }
        return [...byId.values()];
      }),
      Promise.resolve().then(() => appServer?.listModels?.()).then((items) => parseNativeModelCatalog(items?.data || items)).catch(() => []),
      nativeConfigPromise,
    ]);
    const byId = new Map(cachedModels.map((model) => [model.id, model]));
    const list = liveModels.length ? liveModels.map((model) => ({ ...byId.get(model.id), ...model }))
      : cachedModels.length ? cachedModels : fallback();
    const settings = nativeConfig.split(/^\s*\[/m, 1)[0];
    const cfgModel = settings.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/m)?.[1]?.trim();
    const cfgEffort = settings.match(/^\s*model_reasoning_effort\s*=\s*["']([^"'\r\n]+)["']/m)?.[1]?.trim();
    if (cfgModel && !/^mai[-_/]/i.test(cfgModel) && !isNonChatModelId(cfgModel)) {
      const index = list.findIndex((model) => model.id === cfgModel);
      const friendlyCfg = formatHumanModelName(cfgModel);
      const configured = index < 0
        ? { id: cfgModel, displayName: friendlyCfg, name: friendlyCfg, label: `${friendlyCfg} (configured)`, provider: "openai" }
        : list.splice(index, 1)[0];
      for (const model of list) delete model.default;
      list.unshift({ ...configured, default: true,
        ...(configured.efforts?.includes(cfgEffort) ? { defaultEffort: cfgEffort } : {}),
      });
    }
    return deduplicateDatedModelSnapshots(list, { preserveIds: cfgModel ? [cfgModel] : [] }).map((entry) => {
      const friendly = formatHumanModelName(entry.id, entry.displayName || entry.name);
      return {
        ...entry,
        displayName: friendly,
        name: friendly,
        label: entry.label || friendly,
      };
    });
  };

  const listModels = () => {
    const now = Date.now();
    if (!modelCatalog.promise || modelCatalog.until <= now) {
      modelCatalog = { until: now + MODEL_CATALOG_TTL_MS, promise: loadModelCatalog() };
    }
    return modelCatalog.promise;
  };

  const validateEffortForModel = async (model, effort) => {
    if (!model || !effort) return;
    const levels = (await listModels()).find((entry) => entry.id === model)?.efforts;
    if (Array.isArray(levels) && !levels.includes(effort)) {
      throw makeHttpError(`Codex model ${model} does not advertise reasoning effort ${effort}`, 400);
    }
  };

  const saveHubSession = async (record) => {
    const cleanFile = safeSessionFilename(record.session.id);
    await fs.mkdir(hubStoreDir, { recursive: true, mode: 0o700 });
    const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), allowedRoots);
    hubFileCache.delete(filePath);
    await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  };

  const readCodexStateThreads = async (lookupIds) => {
    const dbMap = new Map();
    const dbPath = path.join(codexHome, "state_5.sqlite");
    let confinedDbPath;
    let sig = "";
    try {
      confinedDbPath = assertPathUnderRoots(dbPath, [codexHome]);
      sig = getSqliteSignature(confinedDbPath);
      if (!sig) return dbMap;
    } catch {
      return dbMap;
    }

    if (sqliteThreadsCache.sig === sig && lookupIds.every((id) => sqliteThreadsCache.byId?.has(id))) {
      for (const [safeId, item] of sqliteThreadsCache.entries) {
        dbMap.set(safeId, {
          kind: "sqlite",
          rolloutPath: item.rolloutPath,
          data: { session: { ...item.session }, messages: [] }
        });
      }
      return dbMap;
    }

    let db = null;
    try {
      db = openReadOnlyDb(confinedDbPath, { timeout: 400 });
      if (!db) return dbMap;
      const tableInfo = db.prepare("PRAGMA table_info(threads)").all();
      if (!Array.isArray(tableInfo) || tableInfo.length === 0) {
        return dbMap;
      }
      const colSet = new Set(tableInfo.map((c) => String(c?.name || "").toLowerCase()));
      if (!colSet.has("id")) {
        return dbMap;
      }

      const hasTokensUsed = colSet.has("tokens_used");
      const selectCols = ["id"];
      for (const col of [
        "title",
        "preview",
        "first_user_message",
        "cwd",
        "model",
        "reasoning_effort",
        "created_at",
        "created_at_ms",
        "updated_at",
        "updated_at_ms",
        "rollout_path",
        "is_pinned",
        "archived"
      ]) {
        if (colSet.has(col)) selectCols.push(col);
      }
      if (hasTokensUsed) selectCols.push("tokens_used");

      const whereClause = colSet.has("archived") ? "WHERE (archived IS NULL OR archived = 0)" : "";
      const orderExpr = colSet.has("updated_at_ms")
        ? "COALESCE(updated_at_ms, 0) DESC"
        : colSet.has("updated_at")
          ? "COALESCE(updated_at, 0) DESC"
          : "rowid DESC";

      const sql = `SELECT ${selectCols.join(", ")} FROM threads ${whereClause} ORDER BY ${orderExpr} LIMIT ?`;
      const baseRows = db.prepare(sql).all(MAX_SCANNED_THREADS);
      const rows = baseRows.slice();
      for (const lookupId of lookupIds) {
        if (rows.some((row) => row.id === lookupId)) continue;
        const row = db.prepare(`SELECT ${selectCols.join(", ")} FROM threads WHERE id = ?`).get(lookupId);
        if (row) rows.push(row);
      }
      const now = Date.now();
      const baseCacheEntries = [];
      const baseById = new Set();

      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx];
        const rawId = String(row?.id || "").trim();
        if (!rawId) continue;
        const safeId = rawId.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 160);
        if (!safeId) continue;

        const updatedAtMs = normalizeSqliteTimestampMs(row.updated_at_ms, row.updated_at, now);
        const createdAtMs = normalizeSqliteTimestampMs(row.created_at_ms, row.created_at, updatedAtMs);
        const title = String(row.title || row.first_user_message || "").trim().slice(0, 72) || `Codex ${safeId.slice(0, 12)}`;
        const preview = toPlainPreview(String(row.preview || row.first_user_message || row.title || ""), 140);
        const tokensUsed = hasTokensUsed ? parsePositiveTokenInt(row.tokens_used) : undefined;

        const session = {
          id: safeId,
          harness: "codex",
          title,
          preview,
          cwd: stripWinVerbatimPrefix(String(row.cwd || "").trim()) || process.cwd(),
          model: String(row.model || "").trim() || "gpt-5-codex",
          ...(row.reasoning_effort ? { reasoningEffort: String(row.reasoning_effort).trim() } : {}),
          status: row.archived ? "archived" : "idle",
          createdAtMs,
          updatedAtMs,
          ...(row.archived ? { archived: true } : {}),
          ...(row.is_pinned ? { pinned: true } : {}),
          ...(tokensUsed !== undefined ? { tokensUsed } : {})
        };
        const rolloutPath = typeof row.rollout_path === "string" ? stripWinVerbatimPrefix(row.rollout_path.trim()) : "";

        dbMap.set(safeId, {
          kind: "sqlite",
          rolloutPath,
          data: { session, messages: [] }
        });
        if (idx < baseRows.length) {
          baseCacheEntries.push([safeId, { rolloutPath, session: { ...session } }]);
          baseById.add(rawId);
          baseById.add(safeId);
        }
      }
      sqliteThreadsCache = { sig, entries: baseCacheEntries, byId: baseById };
    } catch {
      // Graceful fallback if sqlite DB is unreadable or schema differs
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
      }
    }
    return dbMap;
  };

  const readParsedRollout = async (confinedPath, fileInfo) => {
    const { signature } = fileInfo;
    let pending = pendingRolloutReads.get(confinedPath);
    if (pending?.signature !== signature) {
      const read = readBoundedText(confinedPath, compressedCache).then((text) => (
        text ? parseCodexRollout(text, fileInfo) : null
      ));
      pending = { signature, read };
      pendingRolloutReads.set(confinedPath, pending);
      const cleanup = () => {
        if (pendingRolloutReads.get(confinedPath) === pending) pendingRolloutReads.delete(confinedPath);
      };
      read.then(cleanup, cleanup);
    }
    const parsed = await pending.read;
    // SQLite and Hub metadata are applied separately by each caller.
    return parsed && { ...parsed, session: { ...parsed.session } };
  };

  const readRolloutFromPath = async (rolloutPath, dbSession = null) => {
    const cleanRolloutPath = stripWinVerbatimPrefix(String(rolloutPath || "").trim());
    if (!/\.jsonl(?:\.zst)?$/i.test(cleanRolloutPath)) return null;
    const alternatePath = /\.zst$/i.test(cleanRolloutPath)
      ? cleanRolloutPath.slice(0, -4)
      : `${cleanRolloutPath}.zst`;
    for (const candidate of [cleanRolloutPath, alternatePath]) {
      try {
        const confinedRollout = assertPathUnderRoots(candidate, [codexSessionsDir, codexHome]);
        const stat = await fs.stat(confinedRollout, { bigint: true });
        if (!stat.isFile()) continue;
        const parsed = await readParsedRollout(confinedRollout, rolloutFileInfo(confinedRollout, stat));
        if (!parsed) continue;
        // SQLite supplies the original identity and session metadata even if
        // the bounded rollout tail no longer includes its opening metadata.
        if (dbSession) {
          parsed.session.id = dbSession.id;
          if (!parsed.session.reasoningEffort && dbSession.reasoningEffort) {
            parsed.session.reasoningEffort = dbSession.reasoningEffort;
          }
          if (dbSession.tokensUsed !== undefined) parsed.session.tokensUsed = dbSession.tokensUsed;
          if (dbSession.pinned) parsed.session.pinned = true;
          if (dbSession.archived) {
            parsed.session.archived = true;
            parsed.session.status = "archived";
          }
        }
        return parsed;
      } catch {
        // Try the sibling file when a rollout is migrated between formats.
      }
    }
    return null;
  };

  const scanLocalRollouts = async (lookupId) => {
    const map = new Map();
    const aliasToCanonical = new Map();
    const seenNativeIds = new Set();

    try {
      const files = readdirSync(hubStoreDir);
      for (const file of files) {
        if (!/\.json$/i.test(file)) continue;
        try {
          const full = assertPathUnderRoots(path.join(hubStoreDir, file), allowedRoots);
          const stat = statSync(full, { bigint: true });
          const size = Number(stat.size);
          let parsed = null;
          const cachedHub = hubFileCache.get(full);
          if (cachedHub && cachedHub.mtimeNs === stat.mtimeNs && cachedHub.size === size) {
            parsed = {
              ...cachedHub.parsed,
              session: { ...cachedHub.parsed.session },
              messages: Array.isArray(cachedHub.parsed.messages) ? cachedHub.parsed.messages.slice() : []
            };
          } else {
            const rawParsed = JSON.parse(await fs.readFile(full, "utf8"));
            if (rawParsed?.session?.id) {
              hubFileCache.delete(full);
              if (hubFileCache.size >= MAX_HUB_FILE_CACHE) {
                hubFileCache.delete(hubFileCache.keys().next().value);
              }
              hubFileCache.set(full, { mtimeNs: stat.mtimeNs, size, parsed: rawParsed });
              parsed = {
                ...rawParsed,
                session: { ...rawParsed.session },
                messages: Array.isArray(rawParsed.messages) ? rawParsed.messages.slice() : []
              };
            }
          }
          if (parsed?.session?.id) {
            const canonicalId = parsed.session.id;
            map.set(canonicalId, {
              kind: "hub",
              filePath: full,
              rawHubData: parsed,
              data: parsed,
              nativeSynced: false,
              rolloutHydrated: false,
              rolloutPath: "",
              sqliteRolloutPath: ""
            });
            if (typeof parsed.cliSessionId === "string" && parsed.cliSessionId.trim()) {
              aliasToCanonical.set(parsed.cliSessionId.trim(), canonicalId);
            }
          }
        } catch {
          // ignore malformed file
        }
      }
    } catch {
      // hub store may not exist yet
    }

    const nativeLookupId = map.get(lookupId)?.data?.cliSessionId;
    const lookupIds = [...new Set([lookupId, nativeLookupId].filter(Boolean))];
    const dbThreads = await readCodexStateThreads(lookupIds);
    const files = await walkJsonlFiles(codexSessionsDir);
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const fileInfo of files.slice(0, MAX_SCANNED_FILES)) {
      try {
        const confined = assertPathUnderRoots(fileInfo.path, allowedRoots);
        const cachedSummary = rolloutSummaryCache.get(confined);
        let parsed = null;
        let hydrated = false;
        if (cachedSummary?.signature === fileInfo.signature) {
          rolloutSummaryCache.delete(confined);
          rolloutSummaryCache.set(confined, cachedSummary);
          parsed = {
            session: { ...cachedSummary.summary.session },
            messages: [],
            messageCount: cachedSummary.summary.messageCount,
            dialogueCount: cachedSummary.summary.dialogueCount
          };
        } else {
          const fullParsed = await readParsedRollout(confined, fileInfo);
          if (!fullParsed) continue;
          const summaryEntry = {
            signature: fileInfo.signature,
            summary: {
              session: { ...fullParsed.session },
              messageCount: fullParsed.messages.length,
              dialogueCount: countDialogueMessages(fullParsed.messages)
            }
          };
          rolloutSummaryCache.delete(confined);
          if (rolloutSummaryCache.size >= MAX_ROLLOUT_SUMMARY_CACHE) {
            rolloutSummaryCache.delete(rolloutSummaryCache.keys().next().value);
          }
          rolloutSummaryCache.set(confined, summaryEntry);
          parsed = fullParsed;
          hydrated = true;
        }
        const nativeId = parsed.session.id;
        if (seenNativeIds.has(nativeId)) continue;
        const dbMatch = dbThreads.get(nativeId);
        if (dbMatch?.data?.session?.tokensUsed !== undefined) {
          parsed.session.tokensUsed = dbMatch.data.session.tokensUsed;
        }
        if (dbMatch?.data?.session?.pinned) {
          parsed.session.pinned = true;
        }
        seenNativeIds.add(nativeId);

        const canonicalId = map.has(nativeId) ? nativeId : aliasToCanonical.get(nativeId);
        const existing = canonicalId ? map.get(canonicalId) : null;
        if (existing?.kind === "hub") {
          const merged = mergeHubWithNative(existing.rawHubData, parsed, {
            nativeId,
            isRunning: isHubRecordRunning(existing.rawHubData)
          });
          existing.data = merged.record;
          existing.nativeSynced = merged.syncedFromNative;
          existing.rolloutPath = confined;
          existing.rolloutHydrated = hydrated;
          aliasToCanonical.set(nativeId, canonicalId);
        } else if (!map.has(nativeId)) {
          map.set(nativeId, { kind: "rollout", filePath: confined, rolloutHydrated: hydrated, data: parsed });
        }
      } catch {
        // skip unreadable rollout
      }
    }

    for (const [id, entry] of dbThreads.entries()) {
      if (seenNativeIds.has(id)) continue;
      const canonicalId = map.has(id) ? id : aliasToCanonical.get(id);
      const existing = canonicalId ? map.get(canonicalId) : null;
      if (existing?.kind === "hub") {
        const merged = mergeHubWithNative(existing.rawHubData, entry.data, {
          nativeId: id,
          isRunning: isHubRecordRunning(existing.rawHubData)
        });
        existing.data = merged.record;
        existing.nativeSynced = existing.nativeSynced || merged.syncedFromNative;
        existing.sqliteRolloutPath = entry.rolloutPath || "";
        existing.sqliteSession = entry.data.session;
        aliasToCanonical.set(id, canonicalId);
      } else if (!map.has(id)) {
        map.set(id, entry);
      }
    }
    return { map, aliasToCanonical };
  };

  const cliSessionSummary = (data) => {
    const nativeSessionId = data.cliSessionId || (!data.session.id.startsWith("codex_") ? data.session.id : "");
    return nativeSessionId ? { ...data.session, nativeSessionId,
      nativeClient: "codex", nativeResumeMode: "after-turn" } : data.session;
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    if (appServer) return appServer.listSessions({ search, limit });
    const { map } = await scanLocalRollouts();
    const q = String(search || "").trim().toLowerCase();
    const entries = Array.from(map.values());
    const archivedIds = await readArchivedThreadIds(entries.map(({ data }) => data.cliSessionId || data.session.id));
    let list = entries
      .filter(({ data }) => !archivedIds.has(data.cliSessionId || data.session.id))
      .map(({ data }) => cliSessionSummary(data));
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

  const hydrateEntryIfNeeded = async (found) => {
    if (!found) return null;
    if (found.kind === "hub" && !found.rolloutHydrated && (found.rolloutPath || found.sqliteRolloutPath)) {
      const parsed = await readRolloutFromPath(found.rolloutPath || found.sqliteRolloutPath, found.sqliteSession);
      if (parsed) {
        if (found.data?.session?.tokensUsed !== undefined && parsed.session.tokensUsed === undefined) {
          parsed.session.tokensUsed = found.data.session.tokensUsed;
        }
        if (found.data?.session?.pinned) parsed.session.pinned = true;
        const merged = mergeHubWithNative(found.rawHubData, parsed, {
          nativeId: parsed.session.id,
          isRunning: isHubRecordRunning(found.rawHubData)
        });
        found.data = merged.record;
        found.nativeSynced = merged.syncedFromNative;
        found.rolloutHydrated = true;
      }
    } else if (found.kind === "rollout" && !found.rolloutHydrated && found.filePath) {
      const prevTokensUsed = found.data?.session?.tokensUsed;
      const prevPinned = found.data?.session?.pinned;
      const parsed = await readRolloutFromPath(found.filePath, null);
      if (parsed) {
        if (prevTokensUsed !== undefined && parsed.session.tokensUsed === undefined) {
          parsed.session.tokensUsed = prevTokensUsed;
        }
        if (prevPinned) parsed.session.pinned = true;
        found.data = parsed;
        found.rolloutHydrated = true;
      }
    } else if (found.kind === "sqlite" && found.rolloutPath) {
      const parsed = await readRolloutFromPath(found.rolloutPath, found.data.session);
      if (parsed) {
        found.data = parsed;
      }
    }
    return found;
  };

  const getSessionDetail = async (sessionId, { limit = 200, nativeTurnId } = {}) => {
    if (appServer) return appServer.getSessionDetail(sessionId, { limit, nativeTurnId });
    const cleanId = safeSessionId(sessionId);
    const maxLimit = Math.max(1, Number(limit) || 200);
    const active = findActiveCliSession(cleanId);
    if (active) {
      return {
        session: cliSessionSummary(active.record),
        messages: active.record.messages.slice(-maxLimit).map((message) => ({
          ...message, text: sanitizeMessageText(message.text, { role: message.role }),
        })),
        artifacts: [],
        canReply: true,
        activeTurnId: active.record.session.status === "running" ? active.turnId : null,
      };
    }
    const observed = rolloutWatches.get(cleanId);
    if (observed?.directRollout) {
      const current = await readRolloutFromPath(observed.filePath, observed.sqliteSession);
      if (current?.session.id === cleanId) {
        const archived = (await readArchivedThreadIds([cleanId])).has(cleanId);
        return {
          session: archived ? { ...cliSessionSummary(current), archived: true, status: "archived" } : cliSessionSummary(current),
          messages: current.messages.slice(-maxLimit),
          artifacts: [],
          canReply: !archived,
          activeTurnId: null,
        };
      }
    }
    const { map, aliasToCanonical } = await scanLocalRollouts(cleanId);
    const canonicalId = map.has(cleanId) ? cleanId : aliasToCanonical.get(cleanId);
    const found = canonicalId ? map.get(canonicalId) : null;
    if (!found) {
      const err = new Error(`Codex session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    await hydrateEntryIfNeeded(found);
    const archived = (await readArchivedThreadIds([found.data.cliSessionId || found.data.session.id])).size > 0;
    if (
      found.kind === "hub" &&
      found.nativeSynced &&
      !isHubRecordRunning(found.rawHubData) &&
      !hasActiveProcForSession(found.data.session.id)
    ) {
      await saveHubSession(found.data).catch(() => {});
    }
    return {
      session: archived ? { ...cliSessionSummary(found.data), archived: true, status: "archived" } : cliSessionSummary(found.data),
      messages: (found.data.messages || []).slice(-maxLimit),
      artifacts: [],
      canReply: !archived,
      activeTurnId: null
    };
  };

  function watchSession(id, notify) {
    if (appServer) return appServer.watchSession(id, notify);
    const cleanId = safeSessionId(id);
    let active = true;
    let entry = rolloutWatches.get(cleanId);
    if (!entry && rolloutWatches.size >= 16) return () => {};
    if (!entry) {
      entry = { listeners: new Set(), filePath: "", directRollout: false };
      rolloutWatches.set(cleanId, entry);
      void (async () => {
        const { map, aliasToCanonical } = await scanLocalRollouts(cleanId);
        if (rolloutWatches.get(cleanId) !== entry) return;
        const found = map.get(cleanId) || map.get(aliasToCanonical.get(cleanId));
        if (found?.kind === "hub" && findActiveCliSession(cleanId)) return;
        const candidate = found?.kind === "rollout" ? found.filePath : found?.rolloutPath || found?.sqliteRolloutPath;
        if (!candidate) return;
        const file = assertPathUnderRoots(candidate, allowedRoots);
        entry.watcher = watch(file, { persistent: false }, () => {
          if (entry.timer) return;
          entry.timer = setTimeout(() => {
            entry.timer = null;
            for (const listener of entry.listeners) {
              try { listener(); } catch { /* The focused SSE stream may have closed. */ }
            }
          }, 1200);
          entry.timer.unref?.();
        });
        entry.watcher.on("error", () => entry.watcher.close());
        entry.filePath = file;
        entry.directRollout = found.kind !== "hub";
        entry.sqliteSession = found.data.session;
      })().catch(() => {});
    }
    const listener = () => notify();
    entry.listeners.add(listener);
    return () => {
      if (!active) return;
      active = false;
      entry.listeners.delete(listener);
      if (entry.listeners.size) return;
      clearTimeout(entry.timer);
      entry.watcher?.close();
      rolloutWatches.delete(cleanId);
    };
  }

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages = [], model, restrictDispatchModel = false, mode, sandbox, reasoningEffort, collaborationMode, networkAccess, relayDepth, relayChain, onEvent } = {}) => {
    const safeMode = resolveSafeMode(sandbox || mode);
    const requestedModel = String(model || "").trim();
    if (restrictDispatchModel && requestedModel) {
      assertDispatchModelAllowed(requestedModel);
    }
    const rawEffort = String(reasoningEffort || "").trim().toLowerCase();
    const requestedEffort = ["auto", "default"].includes(rawEffort) ? "" : rawEffort;
    if (requestedEffort && !/^[a-z][a-z0-9_-]{0,31}$/.test(requestedEffort)) {
      throw makeHttpError("Invalid Codex reasoning effort", 400);
    }
    if (appServer) {
      return appServer.startTurn({
        runId, sessionId, cwd, prompt, inputImages, model, mode: safeMode,
        reasoningEffort: requestedEffort, collaborationMode, networkAccess, onEvent,
        validateReasoningEffort: validateEffortForModel,
      });
    }
    if (normalizeCodexCollaborationMode(collaborationMode) === "plan") {
      throw makeHttpError("Codex plan mode requires the Codex App Server; the CLI cannot enforce it.", 415);
    }
    if (networkAccess === false && safeMode === FULL_ACCESS_MODE) {
      throw makeHttpError("Codex full access cannot disable tool networking. Choose a restricted sandbox.", 415);
    }
    if (networkAccess === true && safeMode === "read-only") {
      throw makeHttpError("Network-enabled read-only execution requires the Codex App Server. Configure it and retry.", 415);
    }
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) {
      throw makeHttpError("Prompt is required", 400);
    }
    const binPath = await findBinaryOnPath(
      config.codexBin || process.env.HARNESS_HUB_CODEX_BIN || "codex",
      [path.join(home, ".local", "bin")]
    );
    if (!binPath) {
      throw makeHttpError("Codex CLI is not installed on PATH", 503);
    }

    let sid = sessionId ? safeSessionId(sessionId) : `codex_${crypto.randomBytes(6).toString("hex")}`;
    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const now = Date.now();

    let record;
    if (sessionId) {
      if (findActiveCliSession(sid)) throw makeHttpError("Codex session already has an active Hub turn", 409);
      const assertNotArchived = async (nativeId) => {
        if ((await readArchivedThreadIds([nativeId])).has(nativeId)) {
          throw archivedSessionError(nativeId);
        }
      };
      await assertNotArchived(sid);
      const { map, aliasToCanonical } = await scanLocalRollouts(sid);
      const canonicalId = map.has(sid) ? sid : aliasToCanonical.get(sid);
      const found = canonicalId ? map.get(canonicalId) : null;
      if (found) {
        await hydrateEntryIfNeeded(found);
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
      if (record?.cliSessionId && record.cliSessionId !== sessionId) {
        await assertNotArchived(record.cliSessionId);
      }
      if (!record?.cliSessionId) throw makeHttpError(`Codex session not found or cannot be resumed: ${sid}`, 404);
    }
    const nativeCwd = record?.session.cwd;
    if (nativeCwd && cwd && !sameSessionWorkspace(nativeCwd, cwd)) {
      throw makeHttpError("The requested workspace does not match the native session", 409);
    }
    let resolvedCwd = stripWinVerbatimPrefix(nativeCwd || cwd || config.workspaces?.[0] || process.cwd());
    if (config.allowedRoots?.length) resolvedCwd = assertPathUnderRoots(resolvedCwd, config.allowedRoots);
    if (resolvedCwd) {
      const cwdStat = await fs.stat(resolvedCwd).catch(() => null);
      if (!cwdStat || !cwdStat.isDirectory()) {
        throw makeHttpError("Codex working directory does not exist or is not a directory", 400);
      }
    }
    const modelCatalog = await listModels();
    const storedModel = String(record?.session.model || "").trim();
    const defaultNativeModel =
      modelCatalog.find((entry) => entry?.id && !String(entry.id).toLowerCase().startsWith("gemini_app/"))?.id ||
      modelCatalog[0]?.id ||
      "";
    const resolvedModel =
      requestedModel ||
      (storedModel && !storedModel.toLowerCase().startsWith("gemini_app/")
        ? storedModel
        : defaultNativeModel || storedModel);
    await validateEffortForModel(resolvedModel, requestedEffort);
    const previousEffort = record?.session.reasoningEffort;
    const supported = modelCatalog.find((entry) => entry.id === resolvedModel)?.efforts;
    const previousSupported = /^[a-z][a-z0-9_-]{0,31}$/.test(previousEffort || "") &&
      (!supported || supported.includes(previousEffort));
    const effort = requestedEffort || (record?.session.model === resolvedModel &&
      previousSupported ? previousEffort : "");
    if (!record) {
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

    const turnStartMs = Math.max(now, (Number(record.session.updatedAtMs) || 0) + 1);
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
    if (effort) record.session.reasoningEffort = effort;
    else delete record.session.reasoningEffort;
    record.session.updatedAtMs = turnStartMs;

    let announcedStart = false;
    const announceStart = () => {
      if (announcedStart) return;
      announcedStart = true;
      emit({ type: "turn.started", runId: activeKey, harness: "codex", sessionId: sid, turnId,
        model: resolvedModel, reasoningEffort: effort, mode: safeMode, timestampMs: now });
      emit({ type: "message.created", runId: activeKey, harness: "codex", sessionId: sid, message: { ...userMsg } });
      emit({ type: "message.created", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
    };

    let args;
    if (record.cliSessionId) {
      args = ["exec", "resume", "--json", "-c", `sandbox_mode="${safeMode}"`];
    } else {
      args = ["exec", "--json", "-s", safeMode];
      if (resolvedCwd) args.push("--cd", resolvedCwd);
    }
    const effectiveCliModel = requestedModel || (record.cliSessionId ? record.session.model : "");
    if (effectiveCliModel) args.push("-m", effectiveCliModel);
    if (typeof networkAccess === "boolean" && safeMode === "workspace-write") {
      args.push("-c", `sandbox_workspace_write.network_access=${networkAccess}`);
    }
    if (effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
    for (const { filePath } of inputImages) args.push("--image", filePath);
    const cliPrompt = cleanPrompt || COPILOT_IMAGE_ONLY_PROMPT;
    args.push("--", ...(record.cliSessionId ? [record.cliSessionId] : []), cliPrompt);

    let pendingSave = Promise.resolve();
    const persistRecord = () => {
      const snapshot = structuredClone(record);
      pendingSave = pendingSave
        .catch(() => {})
        .then(() => saveHubSession(snapshot));
      return pendingSave;
    };

    return new Promise((resolve, reject) => {
      if (findActiveCliSession(sid) || (record.cliSessionId && findActiveCliSession(record.cliSessionId))) {
        reject(makeHttpError("Codex session already has an active Hub turn", 409));
        return;
      }

      let stdoutBuf = "";
      let stderrBuf = "";
      let turnFailure = "";
      let spawnFailed = false;

      const handleSpawnError = async (err) => {
        if (spawnFailed) return;
        spawnFailed = true;
        activeProcs.delete(activeKey);
        const safeErr = scrubSecrets(err?.message || "Failed to spawn codex CLI");
        if (!announcedStart) {
          reject(new Error(safeErr));
          return;
        }
        assistantMsg.status = "error";
        record.session.status = "error";
        await persistRecord().catch(() => {});
        emit({ type: "turn.error", runId: activeKey, harness: "codex", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
        reject(new Error(safeErr));
      };

      let child;
      try {
        const codexEnvExtra = { CODEX_HOME: codexHome };
        const openaiKey = config.openaiApiKey || process.env.OPENAI_API_KEY;
        if (openaiKey) codexEnvExtra.OPENAI_API_KEY = String(openaiKey);
        if (relayDepth !== undefined) codexEnvExtra.HARNESS_HUB_RELAY_DEPTH = String(relayDepth);
        if (relayChain !== undefined) {
          codexEnvExtra.HARNESS_HUB_RELAY_CHAIN = Array.isArray(relayChain)
            ? relayChain.join(",")
            : String(relayChain);
        }
        child = spawnCli(binPath, args, {
          cwd: resolvedCwd,
          env: sanitizeChildEnv(codexEnvExtra),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
      } catch (err) {
        void handleSpawnError(err);
        return;
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      activeProcs.set(activeKey, { child, sessionId: sid, turnId, record, interrupted: false });

      const handleJsonLine = (line) => {
        if (!line.trim()) return;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          assistantMsg.text += (assistantMsg.text ? "\n" : "") + line;
          if (announcedStart) {
            emit({ type: "message.delta", runId: activeKey, harness: "codex", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: line + "\n", text: assistantMsg.text });
          }
          return;
        }
        if (evt?.type === "turn.failed") {
          turnFailure = evt.error?.message || "Codex turn failed";
          return;
        }
        const capturedId =
          (typeof evt?.thread_id === "string" && evt.thread_id.trim()) ||
          (typeof evt?.session_id === "string" && evt.session_id.trim()) ||
          "";
        if (capturedId && !record.cliSessionId) {
          try { record.cliSessionId = safeSessionId(capturedId); } catch { return; }
          persistRecord().then(() => {
            if (activeProcs.has(activeKey)) emit({
              type: "session.updated", harness: "codex", sessionId: sid, session: cliSessionSummary(record),
            });
          }).catch(() => {});
        }
        if (evt?.type === "turn.started" || String(evt?.type || "").startsWith("item.")) announceStart();
        const evtType = String(evt?.type || "");
        let deltaText = "";
        if (evt?.item?.type === "agent_message" && typeof evt?.item?.text === "string") {
          deltaText = evt.item.text;
        } else if (
          typeof evt?.delta === "string" &&
          (!evt?.item?.type || evt.item.type === "agent_message") &&
          (!evtType || /(?:agent_message|agentMessage|assistant|message)\.delta$/i.test(evtType) || evtType === "agent_message_delta")
        ) {
          deltaText = evt.delta;
        } else if (evtType === "agent_message" && typeof evt?.msg?.message === "string") {
          deltaText = evt.msg.message;
        }
        if (deltaText && typeof deltaText === "string") {
          const piece = evtType === "item.completed" && assistantMsg.text.includes(deltaText) ? "" : deltaText;
          if (piece && announcedStart) {
            assistantMsg.text += piece;
            emit({ type: "message.delta", runId: activeKey, harness: "codex", sessionId: sid, messageId: assistantMsg.id, role: "assistant", delta: piece, text: assistantMsg.text });
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || "";
        for (const line of lines) handleJsonLine(line);
      });

      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16_384) stderrBuf += String(chunk);
      });

      child.on("error", handleSpawnError);

      child.on("close", async (code) => {
        if (spawnFailed) return;
        if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
        const entry = activeProcs.get(activeKey);

        if (entry?.interrupted) {
          announceStart();
          assistantMsg.status = "completed";
          record.session.status = "idle";
          record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
          await persistRecord().catch(() => {});
          emit({ type: "message.completed", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
          emit({ type: "turn.interrupted", runId: activeKey, harness: "codex", sessionId: sid, turnId, timestampMs: Date.now() });
          resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
          return;
        }

        if (code !== 0 || turnFailure) {
          if (!announcedStart) {
            const failure = turnFailure || stderrBuf.trim() || assistantMsg.text;
            const archivedIds = record.cliSessionId
              ? await readArchivedThreadIds([record.cliSessionId]).catch(() => new Set()) : new Set();
            if (archivedIds.size || isArchivedCliError(failure)) {
              reject(archivedSessionError(record.cliSessionId));
            } else {
              reject(new Error(scrubSecrets(failure || `codex exited with code ${code}`)));
            }
            return;
          }
          const safeErr = scrubSecrets(turnFailure || stderrBuf.trim() || `codex exited with code ${code}`);
          assistantMsg.status = "error";
          assistantMsg.text = safeErr;
          record.session.status = "error";
          await persistRecord().catch(() => {});
          emit({ type: "turn.error", runId: activeKey, harness: "codex", sessionId: sid, turnId, error: safeErr, timestampMs: Date.now() });
          reject(new Error(safeErr));
          return;
        }

        announceStart();
        assistantMsg.status = "completed";
        record.session.status = "idle";
        record.session.updatedAtMs = Math.max(Date.now(), (Number(record.session.updatedAtMs) || 0) + 1);
        record.session.preview = toPlainPreview(assistantMsg.text, 140);
        await persistRecord().catch(() => {});
        emit({ type: "message.completed", runId: activeKey, harness: "codex", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "codex", sessionId: sid, session: record.session });
        emit({ type: "turn.completed", runId: activeKey, harness: "codex", sessionId: sid, turnId, reply: assistantMsg.text, timestampMs: Date.now() });
        resolve({ sessionId: sid, turnId, reply: assistantMsg.text });
      });
    }).finally(() => {
      if (activeProcs.get(activeKey)?.record === record) activeProcs.delete(activeKey);
    });
  };

  const interruptTurn = async ({ runId, sessionId, reason } = {}) => {
    if (appServer) return appServer.interruptTurn({ runId, sessionId, reason });
    for (const [key, entry] of activeProcs.entries()) {
      if ((runId && key === runId) || (sessionId && entry.sessionId === sessionId)) {
        entry.interrupted = true;
        terminateChildProcessTree(entry.child);
        return { ok: true };
      }
    }
    return { ok: false };
  };

  const getObserverPollMs = () => {
    const raw = Number(
      config.codexObserverPollMs ?? process.env.HARNESS_HUB_CODEX_OBSERVER_POLL_MS ?? DEFAULT_OBSERVER_POLL_MS
    );
    return Number.isFinite(raw) && raw >= 50 ? Math.floor(raw) : DEFAULT_OBSERVER_POLL_MS;
  };

  const subscribeObserverThread = async (client, threadId) => {
    if (!threadId || !client?.isOpen?.() || observerState.client !== client) return false;
    if (observerState.subscribedThreads.has(threadId)) return true;
    observerState.subscribedThreads.add(threadId);
    try {
      const params = { threadId, config: CODEX_HANDOFF_CONFIG };
      const resumed = await client.call("thread/resume", { ...params, excludeTurns: true }).catch((err) => {
        if (observerState.client === client &&
            (err?.rpcCode === -32602 || /unknown field.*excludeTurns/i.test(err?.message || ""))) {
          return client.call("thread/resume", params);
        }
        throw err;
      });
      if (observerState.client !== client) return false;
      if (resumed?.thread?.status?.type === "idle") {
        await unsubscribeObserverThread(client, threadId);
        return false;
      }
      return true;
    } catch {
      if (observerState.client === client) {
        observerState.subscribedThreads.delete(threadId);
      }
      return false;
    }
  };

  const unsubscribeObserverThread = async (client, threadId) => {
    if (!threadId || !observerState.subscribedThreads.has(threadId)) return;
    if (countPendingForThread(threadId) > 0) return;
    observerState.subscribedThreads.delete(threadId);
    if (client?.isOpen?.() && observerState.client === client) {
      await client.call("thread/unsubscribe", { threadId }).catch(() => null);
    }
  };

  const isWaitingStatus = (st) => {
    if (!st || typeof st !== "object") return false;
    const flags = Array.isArray(st.activeFlags) ? st.activeFlags : [];
    return (
      flags.includes("waitingOnUserInput") ||
      flags.includes("waitingOnApproval") ||
      st.type === "waitingOnUserInput" ||
      st.type === "waitingOnApproval"
    );
  };

  const pollObserverThreads = async () => {
    const client = observerState.client;
    if (!observerState.enabled || !appServer || observerState.polling || !client?.isOpen?.()) return;
    observerState.polling = true;
    try {
      const [recent, loaded] = await Promise.all([
        client.call("thread/list", { limit: 30, archived: false }).catch(() => null),
        client.call("thread/loaded/list", {}).catch(() => null),
      ]);
      if (observerState.client !== client) return;

      const threads = Array.isArray(recent?.data) ? recent.data.filter((t) => t && typeof t === "object") : [];
      const rawLoaded = Array.isArray(loaded?.data)
        ? loaded.data
        : Array.isArray(loaded?.threadIds)
        ? loaded.threadIds
        : null;

      if (Array.isArray(rawLoaded)) {
        const loadedIds = rawLoaded
          .map((item) => (typeof item === "string" ? item : item?.id))
          .filter((id) => typeof id === "string" && id.trim());
        const recentIds = new Set(threads.map((t) => t?.id).filter(Boolean));
        const missing = loadedIds.filter((id) => !recentIds.has(id));
        if (missing.length > 0) {
          const offset = observerState.loadedScanOffset % missing.length;
          const count = Math.min(missing.length, MAX_LOADED_STATUS_PROBES_PER_POLL);
          const probeIds = Array.from({ length: count }, (_, idx) => missing[(offset + idx) % missing.length]);
          observerState.loadedScanOffset = (offset + count) % missing.length;
          const snapshots = await Promise.all(
            probeIds.map((tid) =>
              client
                .call("thread/read", { threadId: tid, includeTurns: false })
                .then((res) => res?.thread || null)
                .catch(() => null)
            )
          );
          if (observerState.client !== client) return;
          for (const snap of snapshots) {
            if (snap && typeof snap === "object") threads.push(snap);
          }
        }
        const loadedSet = new Set(loadedIds);
        for (const tid of Array.from(observerState.activeFlagThreads.keys())) {
          if (!loadedSet.has(tid) && !recentIds.has(tid) && countPendingForThread(tid) === 0) {
            observerState.activeFlagThreads.delete(tid);
            observerState.observedThreads.delete(tid);
            if (observerState.subscribedThreads.has(tid)) {
              await unsubscribeObserverThread(client, tid);
            }
          }
        }
      }

      for (const thread of threads) {
        if (observerState.client !== client) return;
        let tid;
        try {
          tid = safeSessionId(thread?.id);
        } catch {
          continue;
        }
        if (!appServer.isWorkspaceAllowed(thread.cwd)) continue;
        const st = thread.status || {};
        const flags = Array.isArray(st.activeFlags) ? st.activeFlags : [];
        const waiting = isWaitingStatus(st);
        const active = st.type === "active" || Boolean(thread.activeTurnId) || waiting;

        if (active) {
          observerState.activeFlagThreads.set(tid, flags);
          observerState.observedThreads.set(
            tid,
            sessionFromCodexThread(thread, observerState.observedThreads.get(tid))
          );
          if (waiting && !appServer.hasActiveTurn(tid) && !observerState.subscribedThreads.has(tid)) {
            await subscribeObserverThread(client, tid);
          }
        } else {
          if (countPendingForThread(tid) > 0) continue;
          observerState.activeFlagThreads.delete(tid);
          observerState.observedThreads.delete(tid);
          if (observerState.subscribedThreads.has(tid)) {
            await unsubscribeObserverThread(client, tid);
          }
        }
      }
    } catch {
      // Best-effort observer poll; reconnect handles dropped sockets.
    } finally {
      observerState.polling = false;
    }
  };

  const scheduleObserverReconnect = () => {
    if (!observerState.enabled || observerState.reconnectTimer) return;
    const delay = observerState.reconnectDelayMs;
    observerState.reconnectDelayMs = Math.min(OBSERVER_RECONNECT_MAX_MS, Math.floor(delay * 1.6));
    observerState.reconnectTimer = setTimeout(() => {
      observerState.reconnectTimer = null;
      if (observerState.enabled) void connectObserverLoop();
    }, delay);
    observerState.reconnectTimer.unref?.();
  };

  const handleObserverNotification = (client, method, params = {}) => {
    if (observerState.client !== client) return;
    if (method === "serverRequest/resolved") {
      resolvePendingByServerNotification(params);
      return;
    }
    if (method === "thread/status/changed") {
      let tid;
      try {
        tid = safeSessionId(params.threadId);
      } catch {
        return;
      }
      const st = params.status || {};
      const flags = Array.isArray(st.activeFlags) ? st.activeFlags : [];
      const waiting = isWaitingStatus(st);
      if (st.type === "active" || waiting) {
        observerState.activeFlagThreads.set(tid, flags);
        if (waiting && !appServer.hasActiveTurn(tid) && !observerState.subscribedThreads.has(tid)) {
          void (async () => {
            const snap = await client
              .call("thread/read", { threadId: tid, includeTurns: false })
              .then((res) => res?.thread || null)
              .catch(() => null);
            if (!snap || !appServer.isWorkspaceAllowed(snap.cwd)) return;
            observerState.observedThreads.set(
              tid,
              sessionFromCodexThread(snap, observerState.observedThreads.get(tid))
            );
            await subscribeObserverThread(client, tid);
          })();
        }
      } else {
        observerState.activeFlagThreads.delete(tid);
        observerState.observedThreads.delete(tid);
        resolvePendingForThread(tid, { reason: `thread_status_${st.type || "idle"}` });
        if (!appServer.hasActiveTurn(tid) && countPendingForThread(tid) === 0) {
          void unsubscribeObserverThread(client, tid);
        }
      }
      return;
    }
    if (method === "turn/completed") {
      let tid;
      try {
        tid = safeSessionId(params.threadId);
      } catch {
        return;
      }
      resolvePendingForThread(tid, {
        turnId: params.turn?.id || params.turnId || "",
        reason: "turn_completed",
      });
      if (!appServer.hasActiveTurn(tid) && countPendingForThread(tid) === 0) {
        observerState.activeFlagThreads.delete(tid);
        observerState.observedThreads.delete(tid);
        void unsubscribeObserverThread(client, tid);
      }
    }
  };

  const connectObserverLoop = async () => {
    if (!observerState.enabled || !appServer || observerState.connecting || observerState.client?.isOpen?.()) {
      return;
    }
    observerState.connecting = true;
    let activeClient = null;
    try {
      const client = await appServer.connectObserver({
        onNotification: (method, params) => handleObserverNotification(activeClient, method, params),
        onServerRequest: (message, sendResponse) => {
          if (!activeClient || observerState.client !== activeClient) return;
          handleRpcServerRequest(message, sendResponse, {
            client: activeClient,
            source: "observer",
            runId: "",
          });
        },
      });
      activeClient = client;
      if (!observerState.enabled) {
        client.close();
        observerState.connecting = false;
        return;
      }
      observerState.client = client;
      observerState.connecting = false;
      observerState.reconnectDelayMs = OBSERVER_RECONNECT_BASE_MS;
      observerState.subscribedThreads.clear();

      void pollObserverThreads();
      if (observerState.pollTimer) clearInterval(observerState.pollTimer);
      observerState.pollTimer = setInterval(() => {
        if (
          typeof observerState.shouldPoll === "function" &&
          observerState.shouldPoll() === false &&
          pendingRpcInteractions.size === 0
        ) {
          return;
        }
        void pollObserverThreads();
      }, getObserverPollMs());
      observerState.pollTimer.unref?.();

      void client.unexpectedClose
        .catch(() => {})
        .finally(() => {
          if (observerState.client !== client) return;
          observerState.client = null;
          observerState.subscribedThreads.clear();
          if (observerState.pollTimer) {
            clearInterval(observerState.pollTimer);
            observerState.pollTimer = null;
          }
          detachClientFromPendingInteractions(client, { reason: "observer_disconnected" });
          if (observerState.enabled) scheduleObserverReconnect();
        });
    } catch {
      observerState.connecting = false;
      if (activeClient) {
        try {
          activeClient.close();
        } catch {}
      }
      if (observerState.enabled) scheduleObserverReconnect();
    }
  };

  const startObserver = ({ shouldPoll } = {}) => {
    if (
      process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER === "1" ||
      !appServer ||
      config.demo ||
      config.mode === "node"
    ) {
      return false;
    }
    if (shouldPoll !== undefined) {
      observerState.shouldPoll = typeof shouldPoll === "function" ? shouldPoll : null;
    }
    if (observerState.enabled) {
      if (!observerState.client && !observerState.connecting && !observerState.reconnectTimer) {
        void connectObserverLoop();
      }
      return true;
    }
    observerState.enabled = true;
    observerState.reconnectDelayMs = OBSERVER_RECONNECT_BASE_MS;
    void connectObserverLoop();
    return true;
  };

  const stopObserver = () => {
    observerState.enabled = false;
    observerState.shouldPoll = null;
    appServer?.closeAnswerTurns();
    if (observerState.pollTimer) {
      clearInterval(observerState.pollTimer);
      observerState.pollTimer = null;
    }
    if (observerState.reconnectTimer) {
      clearTimeout(observerState.reconnectTimer);
      observerState.reconnectTimer = null;
    }
    const client = observerState.client;
    observerState.client = null;
    observerState.connecting = false;
    observerState.subscribedThreads.clear();
    observerState.activeFlagThreads.clear();
    observerState.observedThreads.clear();
    if (client) {
      detachClientFromPendingInteractions(client, { reason: "observer_stopped" });
      try {
        client.close();
      } catch {}
    }
  };

  const listPendingInteractions = ({ sessionId = "" } = {}) => {
    const cleanFilter = sessionId ? sanitizeRpcThreadId(sessionId) : "";
    const out = [];
    for (const entry of pendingRpcInteractions.values()) {
      if (cleanFilter && entry.threadId !== cleanFilter) continue;
      out.push(entry.interaction);
    }
    out.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
    return out;
  };

  const respondToInteraction = async ({ sessionId = "", requestId = "", body = {} } = {}) => {
    const key = String(requestId || "").trim();
    if (appServer && key.startsWith("codex-async:")) {
      return appServer.respondToAsyncQuestion({ sessionId, requestId: key, body });
    }
    const entry = pendingRpcInteractions.get(key);
    if (!entry) {
      return {
        ok: false,
        notFound: true,
        statusCode: 404,
        error: "Codex interaction request not found or already resolved.",
      };
    }
    if (sessionId && entry.threadId) {
      let targetThreadId = "";
      try {
        targetThreadId = safeSessionId(sessionId);
      } catch {
        return { ok: false, statusCode: 400, error: "Invalid session identifier." };
      }
      if (targetThreadId !== entry.threadId && targetThreadId.startsWith("codex_")) {
        targetThreadId = await resolveNativeId(targetThreadId).catch(() => targetThreadId);
      }
      if (targetThreadId !== entry.threadId) {
        return {
          ok: false,
          statusCode: 409,
          error: "Codex interaction request does not match target session.",
        };
      }
    }
    if (entry.sending) {
      return {
        ok: false,
        statusCode: 409,
        error: "A response for this Codex interaction is already in progress.",
      };
    }

    let responsePayload;
    try {
      responsePayload = buildCodexRpcResponseFromUserBody(entry, body);
    } catch (err) {
      return {
        ok: false,
        statusCode: err?.statusCode || 400,
        error: scrubSecrets(err?.message || "Invalid interaction response payload."),
      };
    }

    const responder = pickOpenResponder(entry);
    if (!responder) {
      const turnEmit = pickPrimaryTurnEmit(entry);
      pendingRpcInteractions.delete(key);
      emitInteraction(
        {
          type: "interaction.resolved",
          harness: "codex",
          sessionId: entry.threadId,
          runId: entry.runId,
          requestId: entry.requestId,
          reason: "socket_closed",
        },
        turnEmit
      );
      return {
        ok: false,
        notFound: true,
        statusCode: 410,
        error: "Codex connection closed before the interaction response could be sent.",
      };
    }

    entry.sending = true;
    const sent = responder.sendResponse(entry.rawId, responsePayload);
    entry.sending = false;
    if (!sent) {
      const turnEmit = pickPrimaryTurnEmit(entry);
      pendingRpcInteractions.delete(key);
      emitInteraction(
        {
          type: "interaction.resolved",
          harness: "codex",
          sessionId: entry.threadId,
          runId: entry.runId,
          requestId: entry.requestId,
          reason: "socket_closed",
        },
        turnEmit
      );
      return {
        ok: false,
        notFound: true,
        statusCode: 410,
        error: "Codex connection closed before the interaction response could be sent.",
      };
    }

    const turnEmit = pickPrimaryTurnEmit(entry);
    pendingRpcInteractions.delete(key);
    emitInteraction(
      {
        type: "interaction.resolved",
        harness: "codex",
        sessionId: entry.threadId,
        runId: entry.runId,
        requestId: entry.requestId,
        reason: "responded",
      },
      turnEmit
    );
    return {
      ok: true,
      requestId: entry.requestId,
      sessionId: entry.threadId,
      response: responsePayload,
    };
  };

  const isSessionIdle = (sessionId) => {
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return true;
    }
    if (findActiveCliSession(cleanId)) return false;
    if (appServer?.hasActiveTurn(cleanId)) return false;
    if (countPendingForThread(cleanId) > 0) return false;
    if (interactions?.hasPendingForSession?.("codex", cleanId)) return false;
    if (observerState.activeFlagThreads.has(cleanId)) return false;
    return true;
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const cleanFile = safeSessionFilename(cleanId);
    let removedLocal = false;
    try {
      const filePath = assertPathUnderRoots(path.join(hubStoreDir, `${cleanFile}.json`), [hubStoreDir]);
      hubFileCache.delete(filePath);
      await fs.unlink(filePath);
      removedLocal = true;
    } catch {
      // Hub shadow file may not exist for App Server / native sessions
    }
    sqliteThreadsCache = { sig: "", entries: [] };
    sqliteArchivedCache = { sig: "", archivedIds: new Set() };
    if (appServer?.archiveThread) {
      try {
        await appServer.archiveThread(cleanId);
        return { ok: true };
      } catch {
        return { ok: removedLocal };
      }
    }
    return { ok: removedLocal };
  };

  return {
    id: "codex",
    supportsImageInput: true,
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    watchSession,
    ...(appServer ? { steerTurn: appServer.steerTurn, renameSession: appServer.renameSession } : {}),
    listPendingInteractions,
    respondToInteraction,
    startObserver,
    stopObserver,
    isSessionIdle,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

