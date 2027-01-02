import { hasExhaustedSubscriptionQuota, pickWorkerForQuotaPeriod } from "./assistant-quota-routing.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { normalizePathKey, samePath, writeFileAtomicSync } from "./platform.mjs";
import { sameSessionWorkspace as sameWorkspacePath } from "./session-workspace.mjs";
import { latestLinkedAssistantSession, matchingSessionTopics } from "./assistant-session-relevance.mjs";
import { toPlainPreview } from "./sanitize.mjs";
import { hasTruncationMarker, isUntruncatedExpansion } from "./transcript-integrity.mjs";
import { preservePromptUrls, redactHttpUrls } from "./prompt-urls.mjs";
import { buildSessionTitle, buildSessionTitleMessages, cleanGeneratedTitle, isPromptDerivedTitle } from "./session-titles.mjs";
import { isBlockedSystemPath } from "./security.mjs";
import { buildMasterRequest, masterEndpoint, normalizeMasterWire } from "./master-wire.mjs";
import {
  ANTIGRAVITY_LOW_PCT,
  ANTIGRAVITY_RESERVE_PCT,
  COPILOT_ABUNDANT_PCT,
  allCatalogScores,
  assertDispatchModelAllowed,
  ensureResolvedScoringConfig,
  isCodexTranslationRelay,
  isMaiModel,
  isModelQuotaExhausted,
  normalizeModelKey,
  rankModelsByCapability,
  rankModelsForHarness,
  resolveModelScoringConfig,
  scoreCatalogModel,
  scoreModel,
  summarizeModelScores,
} from "./model-scoring.mjs";
import { fallbackRepairEvidence, matchRepairEvidence, sanitizeRepairEvidence, summarizePatchEvidence, summarizeToolEvidence } from "./assistant-repair-evidence.mjs";
import { MANUAL_VERIFICATION_POLICY, explicitManualVerificationGate, manualVerificationOnly, reviewManualVerification } from "./assistant-manual-verification.mjs";
import { buildAssistantHandoff, handoffSessionRef } from "./assistant-handoff.mjs";
import { memoryRecallEvidence } from "./memory-recall.mjs";
import {
  detectRequestedHarness,
  detectRequestedModel,
  extractExplicitWorkspacePath,
  isBrokenWorkerToolBridgeReply,
  isMissingCodexResume,
  matchModelInCatalog,
  matchRequestedModel,
  replacementForMissingSession,
  requestsSameNativeSession,
} from "./assistant-routing-resilience.mjs";
import { createModelHealthTracker } from "./assistant-model-health.mjs";
import {
  currentRepairCriteria, explicitlyContinuesLinkedWork, inspectTaskIntent, namesWorkspace, refersToAssistantProject,
  requestsExactOutput, requestsImplementedFix, requestsLocalClaude, requestsRepairFollowup, requestsRepairVerificationOnly,
} from "./assistant-task-intent.mjs";
import {
  getAssistantDispatchOutcome,
  getAssistantThreadStatus,
  isActiveDispatch,
} from "../../web/assistant-status.js";

const HUB_REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function isHubWorkspace(cwd) {
  const candidate = normalizePathKey(cwd);
  const root = normalizePathKey(HUB_REPO_ROOT);
  return Boolean(candidate && root && (candidate === root || candidate.startsWith(root + "/") ||
    /(?:^|\/)harness-hub(?:\/|$)/i.test(candidate)));
}

const MAX_THREADS = 60;
const MAX_TURNS_PER_THREAD = 100;
const MAX_AUTO_ESCALATIONS = 1;
const MAX_SAME_SESSION_COMPLETIONS = 2;
const MAX_BRIDGE_RESTART_RECOVERIES = 8;
const MAX_REPLY_PREVIEW_CHARS = 1800;
const MAX_VERIFICATION_REPLY_CHARS = 12_000;
const TERMINAL_DISPATCH_STATUSES = new Set(["completed", "error", "interrupted"]);
const RELATED_COMPLETION_GAP_RE = /related[- ]path (?:checks?|audit|evidence)|same[- ]root[- ]cause (?:paths?|checks?)|同类路径排查|同根因(?:路径)?(?:核查|排查)/i;
const EXTERNAL_COMPLETION_BLOCKER_RE = /(?:needs?|requires?|lacks?|wait(?:s|ing)?)\b.{0,30}\b(?:approval|permission|consent|credentials?|mfa|manual intervention)|\b(?:permission denied|access denied|manual intervention|external dependency|external service (?:is )?unavailable)\b|(?:需|待|缺少|没有|等待).{0,12}(?:用户确认|人工确认|额外授权|权限|凭据|验证码|人工介入)|(?:外部依赖|上游服务).{0,12}(?:不可用|离线)/i;

function taskScopePrompt(turn) {
  return turn.repairSourcePrompt ? turn.repairSourcePrompt + "\n\n" + turn.userPrompt : turn.userPrompt;
}

function refusesContextRollover(prompt) {
  const text = String(prompt || "").trim();
  return /^(?:(?:请(?:你)?|麻烦(?:你)?|直接|务必|please)\s*)*(?:(?:继续|续接|恢复|接着|沿用)[^。！？；，,.!?\n]{0,20}会话|(?:continue|resume) (?:(?:the|this|my|same|existing|previous|native|worker) )*session\b)/i.test(text) ||
    refusesRepairContinuation(text);
}

function refusesRepairContinuation(text) {
  return /(?:不要|禁止|请勿|不得|无需|别)\s*(?:再|自动)?\s*(?:重试|重跑|续跑|补跑)|\b(?:do not|don['’]t|never)\s+(?:automatically\s+)?(?:retry|rerun)\b|(?:等|待|须经)(?:我|用户|人工)(?:确认|批准|同意)(?:后|再|才)|\b(?:wait for my (?:approval|confirmation|next message)|after i (?:approve|confirm))\b/i.test(text);
}

function requiresRepairEvidence(turn, routing = turn.routing) {
  const intent = inspectTaskIntent(taskScopePrompt(turn));
  return !["read-only", "plan"].includes(routing?.mode) && !intent.readOnly && !intent.planOnly &&
    (requestsImplementedFix(turn.userPrompt) || requestsImplementedFix(turn.repairSourcePrompt));
}

function addRepairCriterion(turn, routing) {
  if (!requiresRepairEvidence(turn, routing)) return;
  const criterion = L(turn.lang,
    "Apply the fix within scope and provide the actual change, checks of paths affected by the same root cause, targeted regression results, and readback through the normal entry point.",
    "在授权范围内完成修复，给出实际改动、同根因路径排查、针对性回归结果和正常功能入口读回的证据。");
  routing.outcomeCriteria = [...new Set([...routing.outcomeCriteria, criterion])];
}

function workerPromptWithLinks(text, userPrompt, lang, options) {
  return preservePromptUrls(text, userPrompt, L(lang, "Original URLs from this request", "本次请求中的原始链接"), options);
}

function retryInstruction(lang) {
  return L(lang,
    "Continue the original task and verify the remaining acceptance criteria.",
    "继续完成原任务并验证尚未满足的验收要点。");
}

function promptTitle(text, limit) {
  return toPlainPreview(redactHttpUrls(text), limit);
}

function assistantImageAdapters(adapters, turn, requested = turn.requestedHarness) {
  if (!turn.images?.length) return adapters;
  const ready = adapters.filter((a) =>
    a?.available && a.supportsImageInput === true && (!requested || a.id === requested));
  if (ready.length) return ready;
  throw Object.assign(new Error(L(turn.lang,
    "No selected online harness can receive images. Choose a compatible harness.",
    "当前没有可接收图片的在线目标引擎，请切换到支持图片的引擎。")), { statusCode: 415 });
}

const DEFAULT_PREFERENCES = Object.freeze({
  masterModel: "auto",
  dispatchMode: "auto",
  autoEscalate: false,
  autoFallbackMaster: true,
});

export const MASTER_MODELS = Object.freeze([
  { id: "copilot:gpt-6.2-sol", provider: "copilot", model: "gpt-6.2-sol", label: "Copilot · GPT-6.2 Sol" },
  { id: "copilot:gpt-6.1-terra", provider: "copilot", model: "gpt-6.1-terra", label: "Copilot · GPT-6.1 Terra" },
  { id: "copilot:gemini-4-carbon", provider: "copilot", model: "gemini-4-carbon", label: "Copilot · Gemini 4 Carbon" },
  { id: "copilot:gemini-4-neon", provider: "copilot", model: "gemini-4-neon", label: "Copilot · Gemini 4 Neon" },
  { id: "copilot:gpt-5.6-sol", provider: "copilot", model: "gpt-5.6-sol", label: "Copilot · GPT-5.6 Sol" },
  { id: "copilot:gpt-5.3-codex", provider: "copilot", model: "gpt-5.3-codex", label: "Copilot · GPT-5.3 Codex" },
  { id: "copilot:grok-4.7", provider: "copilot", model: "grok-4.7", label: "Copilot · Grok 4.7" },
  { id: "openai:gpt-5", provider: "openai", model: "gpt-5", label: "OpenAI · GPT-5" },
  { id: "openai:gpt-4.1", provider: "openai", model: "gpt-4.1", label: "OpenAI · GPT-4.1" },
  { id: "anthropic:claude-opus-4-6", provider: "anthropic", model: "claude-opus-4-6", label: "Anthropic · Claude Opus 4.6" },
  { id: "anthropic:claude-sonnet-4-6", provider: "anthropic", model: "claude-sonnet-4-6", label: "Anthropic · Claude Sonnet 4.6" },
  { id: "builtin:heuristic", provider: "builtin", model: "heuristic", label: "Built-in Smart Router" },
]);

const EFFORT_RANK = Object.freeze({
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  persistent: 5,
  xhigh: 5,
  max: 6,
  ultra: 7,
});

export const HARNESS_PROFILES = Object.freeze({
  codex: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: false,
    isRemote: false,
    strengthsEn: "Local coding, debugging, refactoring, shell tests, and git workflows",
    strengthsZh: "本地代码开发、调试、重构、终端测试与 Git 工作流",
  },
  claude: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: false,
    isRemote: false,
    strengthsEn: "Deep codebase reasoning, multi-file editing, architecture, and verification",
    strengthsZh: "深度代码推理、多文件编辑、架构设计与测试验证",
  },
  copilot: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: false,
    isRemote: false,
    strengthsEn: "Local repository editing, planning, code review, and terminal execution",
    strengthsZh: "本地仓库修改、规划落地、代码审查与终端执行",
  },
  gemini: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: false,
    isRemote: false,
    strengthsEn: "Long-context repository analysis, research, and CLI coding tasks",
    strengthsZh: "超长上下文分析、调研综合与 CLI 开发任务",
  },
  antigravity: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: false,
    isRemote: false,
    strengthsEn: "Native Antigravity desktop conversations and registered workspaces",
    strengthsZh: "反重力桌面原生会话与已注册工作区",
  },
  openclaw: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: false,
    isRemote: false,
    strengthsEn: "Multi-agent automation, scheduled workflows, and gateway orchestration",
    strengthsZh: "多 Agent 自动化、定时工作流与网关编排任务",
  },
  ollama: {
    canEditLocalFiles: false,
    canRunShell: false,
    isLocalFree: true,
    isRemote: false,
    strengthsEn: "Zero-cost local offline inference for quick Q&A, drafting, and lightweight analysis",
    strengthsZh: "零费用本地离线推理，适合轻量问答、文案整理与简单分析",
  },
  demo: {
    canEditLocalFiles: true,
    canRunShell: true,
    isLocalFree: true,
    isRemote: false,
    strengthsEn: "Built-in bilingual sandbox harness for offline preview and workflow testing",
    strengthsZh: "内置双语演示引擎，适合离线体验与流程验证",
  },
});

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "have", "please", "help",
  "into", "about", "just", "some", "make", "more", "check", "also", "then", "need",
  "一下", "帮我", "帮忙", "请问", "可以", "这个", "那个", "现在", "目前", "需要",
  "问题", "看看", "查一下", "怎么", "为什么", "如果", "一个", "还是", "进行", "使用",
  "处理", "解决", "一下吧", "给我", "我们", "没有", "已经", "就是", "然后", "继续",
]);

function safeTrim(v, maxLen = 0) {
  const s = String(v ?? "").trim();
  return maxLen > 0 && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function nowMs() {
  return Date.now();
}

function isZh(lang) {
  return String(lang || "en").toLowerCase().startsWith("zh");
}

function L(lang, en, zh) {
  return isZh(lang) ? zh : en;
}

function writeJsonAtomic(filePath, data) {
  writeFileAtomicSync(filePath, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
    dirMode: 0o700,
  });
}

export function getHarnessProfile(harnessId, descriptor = null) {
  const id = String(harnessId || "").toLowerCase();
  if (id.startsWith("remote:") || descriptor?.remote) {
    return {
      canEditLocalFiles: true,
      canRunShell: true,
      isLocalFree: false,
      isRemote: true,
      strengthsEn: "Remote LAN peer harness for tasks targeting that machine",
      strengthsZh: "局域网远端节点引擎，适合在目标机器上执行任务",
    };
  }
  return (
    HARNESS_PROFILES[id] || {
      canEditLocalFiles: Boolean(descriptor?.capabilities?.workspace),
      canRunShell: Boolean(descriptor?.capabilities?.workspace),
      isLocalFree: false,
      isRemote: false,
      strengthsEn: "General-purpose connected harness",
      strengthsZh: "通用已接入引擎",
    }
  );
}

const LOCALIZED_CODE_LABEL_RE = /^(?:(?:代码段|代码片段|Code snippet|JSON)\s*\n)+/i;

function stripLeadingJsonLabel(rawText) {
  return String(rawText ?? "")
    .trim()
    .replace(LOCALIZED_CODE_LABEL_RE, "")
    .replace(/^JSON\s*(?=\{)/i, "")
    .trim();
}

export function parseRenderedJsonObject(rawText) {
  const raw = String(rawText ?? "").trim().replace(LOCALIZED_CODE_LABEL_RE, "").trim();
  const marker = /^(?:JSON\s*\{\s*|\{\s*(?=[a-zA-Z_]\w*\s*:(?:\s*(?:"|\[|\{|-?\d|(?:true|false|null)(?:\s*(?:[,}\]\n]|[a-zA-Z_]\w*\s*:|\d+\s*:|$))))))/.exec(raw);
  if (!marker) return null;
  const text = raw;
  let cursor = marker[0].indexOf("{");

  const wsAndComma = /\s*,?\s*/y;
  const keyToken = /(?:([a-zA-Z_]\w*)|"((?:\\.|[^"\\])*)")\s*:\s*/y;
  const indexToken = /(\d+)\s*:\s*/y;
  const literalToken = /(?:(true|false|null)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))(?=\s*(?:[,}\]]|[a-zA-Z_]\w*\s*:|"[^"\\]*"\s*:|\d+\s*:|$))/y;
  const stringEndObject = /\s*(?:[,}\]]|(?:[a-zA-Z_]\w*|"[^"\\]*")\s*:\s*(?:"|\[|\{|-?\d|(?:true|false|null)(?=\s*(?:[,}\]]|[a-zA-Z_]\w*\s*:|\d+\s*:|$)))|$)/y;
  const stringEndIndexedItem = /\s*(?:,\s*\d+\s*:|\d+\s*:\s*(?:"|\[|\{|-?\d|(?:true|false|null))|\]\s*(?:[,}\]]|(?:[a-zA-Z_]\w*|"[^"\\]*")\s*:|$)|(?:[a-zA-Z_]\w*|"[^"\\]*")\s*:\s*(?:"|\[|\{|-?\d|(?:true|false|null))|\}\s*$|$)/y;
  const stringEndPlainItem = /\s*(?:,\s*(?:"|\[|\{|-?\d|(?:true|false|null)|\])|\])/y;

  const read = (pattern) => {
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (match) cursor = pattern.lastIndex;
    return match;
  };

  const unescapeRenderedString = (slice) =>
    slice.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (full, esc) => {
      if (esc === '"') return '"';
      if (esc === "\\") return "\\";
      if (esc === "/") return "/";
      if (esc === "b") return "\b";
      if (esc === "f") return "\f";
      if (esc === "n") return "\n";
      if (esc === "r") return "\r";
      if (esc === "t") return "\t";
      if (esc.startsWith("u")) return String.fromCharCode(parseInt(esc.slice(1), 16));
      return full;
    });

  const readString = (boundary) => {
    if (text[cursor] !== '"') return null;
    const start = ++cursor;
    for (let i = cursor; i < text.length; i += 1) {
      if (text[i] === "\\") {
        i += 1;
        continue;
      }
      if (text[i] === '"') {
        boundary.lastIndex = i + 1;
        if (!boundary.test(text)) continue;
        cursor = i + 1;
        return unescapeRenderedString(text.slice(start, i));
      }
    }
    return null;
  };

  const readValue = (stringBoundary, depth) => {
    if (depth > 8) return undefined;
    read(/\s*/y);
    if (cursor >= text.length) return undefined;
    const ch = text[cursor];
    if (ch === '"') {
      const s = readString(stringBoundary);
      return s === null ? undefined : s;
    }
    if (ch === "{") return readObject(depth + 1);
    if (ch === "[") return readArray(depth + 1);
    const lit = read(literalToken);
    if (!lit) return undefined;
    if (lit[1] === "true") return true;
    if (lit[1] === "false") return false;
    if (lit[1] === "null") return null;
    const num = Number(lit[2]);
    return Number.isFinite(num) ? num : undefined;
  };

  const readArray = (depth) => {
    if (!read(/\[\s*/y)) return undefined;
    if (text[cursor] === "]") {
      cursor += 1;
      return [];
    }
    const probeIdx = /0\s*:\s*/y;
    probeIdx.lastIndex = cursor;
    if (probeIdx.test(text)) {
      const items = [];
      let idxMatch;
      while ((idxMatch = read(indexToken))) {
        if (idxMatch[1] !== String(items.length)) return undefined;
        const val = readValue(stringEndIndexedItem, depth);
        if (val === undefined) return undefined;
        items.push(val);
        read(wsAndComma);
      }
      if (text[cursor] === "]") cursor += 1;
      return items;
    }
    const items = [];
    while (cursor < text.length && text[cursor] !== "]") {
      const val = readValue(stringEndPlainItem, depth);
      if (val === undefined) return undefined;
      items.push(val);
      read(wsAndComma);
    }
    if (text[cursor] === "]") cursor += 1;
    else if (!items.length) return undefined;
    return items;
  };

  const readObject = (depth) => {
    if (!read(/\{\s*/y)) return undefined;
    const obj = {};
    let count = 0;
    while (cursor < text.length && text[cursor] !== "}") {
      const km = read(keyToken);
      if (!km) return undefined;
      const key = km[1] ?? unescapeRenderedString(km[2] ?? "");
      if (!key || Object.hasOwn(obj, key)) return undefined;
      const val = readValue(stringEndObject, depth);
      if (val === undefined) return undefined;
      obj[key] = val;
      count += 1;
      read(wsAndComma);
    }
    if (text[cursor] === "}") cursor += 1;
    else if (count === 0) return undefined;
    return obj;
  };

  const root = readObject(0);
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  if (!/^[\]\}\s]*$/.test(text.slice(cursor))) return null;
  return root;
}

export function extractJsonObjectFromText(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const stripped = stripLeadingJsonLabel(text);
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}

  const fenceRegex = /(?:^|\n)[ \t]*(?:(?:代码段|代码片段|Code snippet|JSON)\s*\n)?(`{3,}|~{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*(?=\r?\n|$)/gi;
  let m;
  while ((m = fenceRegex.exec(text)) !== null) {
    const inner = stripLeadingJsonLabel(m[2]);
    try {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      const rendered = parseRenderedJsonObject(inner);
      if (rendered) return rendered;
    }
  }

  const renderedTop = parseRenderedJsonObject(text);
  if (renderedTop) return renderedTop;

  const firstIdx = text.indexOf("{");
  if (firstIdx < 0) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = firstIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(firstIdx, i + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch {}
        break;
      }
    }
  }
  return null;
}

const ROUTING_ACTIONS = new Set(["create_session", "continue_session", "direct_reply"]);
const ROUTING_LIST_FIELDS = new Set(["requiredCapabilities", "outcomeCriteria"]);
const ROUTING_TEXT_FIELDS = new Set([
  "action", "difficulty", "harness", "projectCwd", "cwd", "projectId", "projectName", "agentId", "model",
  "reasoningEffort", "mode", "permission", "targetSessionId", "targetSessionKey", "targetSessionTitle",
  "contextMatchReason", "titleForNewSession", "promptToWorker", "rationale", "quotaRationale",
  "assistantReply", "directAnswer",
]);

export function parseRoutingDecision(rawText, candidates) {
  const text = String(rawText ?? "").trim();
  if (!text) return null;
  const fence = /^(?:(?:代码段|代码片段|Code snippet|JSON)\s*\n)*(`{3,}|~{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i.exec(text);
  const body = stripLeadingJsonLabel(fence?.[2] ?? text);
  let decision;
  let recovered = false;
  try {
    decision = JSON.parse(body);
  } catch {
    decision = parseRenderedJsonObject(fence?.[2] ?? text);
    recovered = true;
  }
  if (!decision || typeof decision !== "object" || Array.isArray(decision) || !ROUTING_ACTIONS.has(decision.action)) {
    return null;
  }
  for (const [key, value] of Object.entries(decision)) {
    if (ROUTING_TEXT_FIELDS.has(key) && value != null && typeof value !== "string") return null;
    if (ROUTING_LIST_FIELDS.has(key) &&
        value != null &&
        (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))) return null;
  }
  if (recovered && decision.action !== "direct_reply") {
    if (!decision.harness?.trim() || !decision.promptToWorker?.trim()) return null;
  }
  if (decision.action === "continue_session") {
    const targetId = decision.targetSessionId?.trim();
    if (!targetId || (recovered && candidates &&
        !candidates.some((candidate) => candidate.harness === decision.harness && candidate.sessionId === targetId))) return null;
  }
  if (decision.action === "direct_reply" && !(decision.assistantReply || decision.directAnswer)?.trim()) return null;
  return decision;
}

function explicitlyRequestsDispatch(prompt) {
  const text = String(prompt || "").trim();
  const instruction = text.replace(/^(?:(?:那你|你要|你得|请你?|帮我|给我|直接|你来|麻烦你?|我需要你?|必须|务必|你(?=(?:让|叫|派|交|发|委派)))\s*)+/, "");
  if (/^(?:派活|派发|派给|新建会话|续接会话)(?:是什么|是什么意思|的含义|怎么用|了吗|成功了吗)/.test(instruction)) return false;
  return /^(?:派活|派发|派给|(?:新建|续接|继续)[^。！？；，,.!?\n]{0,20}会话)/.test(instruction) ||
    (instruction !== text && /^(?:实际|直接|彻底)?(?:落地|验收|实测|验证)/.test(instruction)) ||
    (/^(?:把[^。！？；，,.!?\n]{1,60})?(?:交给|发给|派给|派发给|委派给?|让|叫)/.test(instruction) && Boolean(detectRequestedHarness(text))) ||
    (/(?:，|,|。|；|;)\s*(?:你|请你?|那你|麻烦你?|直接|帮我)?(?:交给|发给|派给|派发给|委派给?|让|叫)\s*(?:codex|(?:github\s+)?copilot|openclaw|antigravity|反重力|claude(?:\s+code)?|gemini|muse|ollama|demo)(?![a-z0-9-])/i.test(text) && Boolean(detectRequestedHarness(text))) ||
    /^(?:please\s+)?(?:dispatch\b|delegate\b|send (?:this|it|the task) to\b|(?:start|create|continue|resume) (?:a|the|this) (?:new |existing )?(?:worker |native )?session\b)/i.test(text);
}

export function classifyModelTier(harness, modelId, modelScoring) {
  const id = String(modelId || "").toLowerCase();
  if (!id) return "tier2";
  if (harness === "demo") return "tier1";
  const rating = scoreModel(harness, id, "expert", modelScoring).rating;
  if (rating) return rating;
  if (
    /(?:opus|o3(?![0-9])|gpt-5(?!-mini|-nano)|gpt-4\.1(?!-mini|-nano)|codex|gemini-2\.5-pro|gemini-pro|deepseek-r1|qwen3-coder|70b|72b|120b|405b)/i.test(
      id
    )
  ) {
    return "tier1";
  }
  if (
    /(?:haiku|flash-lite|flash(?![a-z0-9-]*pro)|mini|nano|small|tiny|3b|4b|7b|8b|fast|lite)/i.test(
      id
    ) &&
    !/opus|sonnet|gpt-5(?!-mini|-nano)|pro/i.test(id)
  ) {
    return "tier3";
  }
  return "tier2";
}

export function inferTaskProfile(prompt) {
  const text = String(prompt || "");
  const needsCodeExecution =
    /(?:fix|bug|debug|refactor|implement|feature|add a|write test|unit test|e2e|pytest|npm test|git |commit|diff|deploy|build|compile|docker|nginx|sqlite|script|codebase|repository|repo|endpoint|api route|frontend|backend|css|html|\.mjs\b|\.js\b|\.ts\b|\.py\b|\.go\b|\.rs\b|修改代码|改代码|加一个功能|新增功能|开发|实现|重构|修复|修bug|排查|调试|测试|部署|脚本|仓库|源码|前端|后端|接口|报错|异常|性能|配置)/i.test(
      text
    );

  const wantsPureChat =
    !needsCodeExecution &&
    /(?:translate|summarize|explain|what is|compare|brainstorm|draft an email|rewrite|hello|hi\b|翻译|润色|解释一下|什么是|对比|头脑风暴|写一篇|总结|你好)/i.test(
      text
    );

  const wantsReadOnly = inspectTaskIntent(text).readOnly;

  let inferredDifficulty = "medium";
  if (
    /(?:architecture|end-to-end|multi-file|concurrency|deadlock|race condition|memory leak|security audit|production incident|full-stack|migration|refactor|架构|全栈|端到端|重构|生产事故|并发|多模块|跨端|复杂|根因|深度排查|死锁|内存泄漏|安全漏洞)/i.test(
      text
    ) ||
    text.length > 260
  ) {
    inferredDifficulty = "hard";
  } else if (
    /(?:quick check|status|typo|one line|translate|explain|what is|hello|hi\b|看一眼|查一下状态|翻译|润色|改个文案|改个标题|简单问|一句话|什么是)/i.test(
      text
    ) &&
    text.length < 80
  ) {
    inferredDifficulty = "simple";
  }

  return {
    needsCodeExecution,
    wantsPureChat,
    wantsReadOnly,
    inferredDifficulty,
  };
}

export function extractQueryTokens(text) {
  const raw = String(text || "");
  const out = new Set();

  const latinMatches = raw.match(/[A-Za-z0-9][A-Za-z0-9._:/-]{1,48}/g) || [];
  for (const tok of latinMatches) {
    const clean = tok.toLowerCase().replace(/^[:/.-]+|[:/.-]+$/g, "");
    if (clean.length >= 2 && !STOP_WORDS.has(clean)) {
      out.add(clean);
      if (clean.includes("/") || clean.includes("_") || clean.includes("-")) {
        for (const sub of clean.split(/[/_:-]+/)) {
          if (sub.length >= 2 && !STOP_WORDS.has(sub)) out.add(sub);
        }
      }
    }
  }

  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length <= 4 && !STOP_WORDS.has(run)) out.add(run);
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOP_WORDS.has(bi)) out.add(bi);
    }
    for (let i = 0; i <= run.length - 3; i += 1) {
      const tri = run.slice(i, i + 3);
      if (!STOP_WORDS.has(tri)) out.add(tri);
    }
  }

  return Array.from(out).slice(0, 60);
}

export function rankExistingSessions({
  prompt,
  sessions = [],
  thread = null,
  availableHarnessIds = null,
  workspaceCwd = "",
  limit = 16,
}) {
  const recentAssistantContext = Array.isArray(thread?.turns)
    ? thread.turns
        .slice(-3)
        .map((t) => t.userPrompt || "")
        .join(" ")
    : "";
  const queryTokens = extractQueryTokens(prompt);
  const threadTokens = recentAssistantContext ? extractQueryTokens(recentAssistantContext) : [];
  const linkedContinuation = explicitlyContinuesLinkedWork(prompt) || requestsSameNativeSession(prompt)
    ? latestLinkedAssistantSession(thread) : "";
  const linkedMap = new Map();
  for (const ls of thread?.linkedSessions || []) {
    if (ls?.harness && ls?.sessionId) {
      linkedMap.set(ls.harness + ":" + ls.sessionId, ls);
    }
  }

  const now = nowMs();
  const scored = [];
  for (const s of sessions || []) {
    if (!s || !s.id || !s.harness || s.archived || s.status === "archived" || s.canReply === false) continue;
    const key = s.harness + ":" + s.id;
    const title = String(s.title || "");
    const cwd = String(s.projectCwd ?? s.cwd ?? "");
    if (workspaceCwd && !sameWorkspacePath(cwd, workspaceCwd)) continue;
    if (!matchingSessionTopics(prompt, { title }).length && key !== linkedContinuation) continue;
    const projectName = String(s.projectName || (cwd ? path.basename(cwd) : ""));
    const preview = String(s.preview || s.lastMessagePreview || "");
    const hayTitle = (title + " " + projectName + " " + cwd.replace(/\\/g, "/")).toLowerCase();
    const hayPreview = preview.toLowerCase();

    let score = 0;
    const matchedTokens = [];
    for (const tok of queryTokens) {
      if (hayTitle.includes(tok)) {
        score += tok.length >= 4 ? 4.5 : 2.5;
        matchedTokens.push(tok);
      } else if (hayPreview.includes(tok)) {
        score += tok.length >= 4 ? 2.0 : 1.0;
        matchedTokens.push(tok);
      }
    }
    for (const tok of threadTokens) {
      if (hayTitle.includes(tok)) score += 0.6;
    }

    const linked = linkedMap.get(key);
    if (linked) score += 5.5;

    const ageHours = Math.max(0, (now - Number(s.updatedAtMs || 0)) / 3_600_000);
    if (ageHours <= 2) score += 3.0;
    else if (ageHours <= 24) score += 2.0;
    else if (ageHours <= 72) score += 1.0;
    else if (ageHours <= 168) score += 0.4;
    else if (ageHours > 336) score -= 1.0;

    if (s.status === "running" || s.status === "waiting_input") score += 0.8;

    const online = !availableHarnessIds || availableHarnessIds.has(s.harness);
    if (!online) score -= 4;

    scored.push({
      harness: s.harness,
      sessionId: s.id,
      title: title || s.id,
      projectName,
      cwd,
      model: s.model || "",
      reasoningEffort: s.reasoningEffort || s.thinking || "",
      status: s.status || "idle",
      updatedAtMs: Number(s.updatedAtMs || 0),
      ageHours: Number(ageHours.toFixed(1)),
      preview: toPlainPreview(preview, 180),
      linkedToCurrentAssistantThread: Boolean(linked) || key === linkedContinuation,
      online,
      score: Number(score.toFixed(2)),
      matchedTokens: Array.from(new Set(matchedTokens)).slice(0, 6),
    });
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs);

  const picked = [];
  const seen = new Set();
  for (const item of scored) {
    if (item.linkedToCurrentAssistantThread && !seen.has(item.harness + ":" + item.sessionId)) {
      picked.push(item);
      seen.add(item.harness + ":" + item.sessionId);
      if (picked.length >= 4) break;
    }
  }
  for (const item of scored) {
    if (picked.length >= limit) break;
    const k = item.harness + ":" + item.sessionId;
    if (seen.has(k)) continue;
    picked.push(item);
    seen.add(k);
  }
  return picked;
}

function normalizeModelList(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  return rawModels
    .map((m) => {
      if (typeof m === "string") {
        return { id: m, name: m };
      }
      if (!m || !m.id) return null;
      const levels = [m.efforts, m.reasoningEfforts, m.supportedReasoningEfforts].find(Array.isArray);
      return {
        ...m,
        id: String(m.id),
        name: String(m.displayName || m.name || m.label || m.id),
        efforts: m.reasoning === false ? [] : levels
          ? [...new Set(levels.map((level) =>
              normalizeRequestedEffort(level?.reasoningEffort || level?.effort || level?.id || level)).filter(Boolean))]
          : undefined,
      };
    })
    .filter(Boolean);
}

function normalizeRequestedEffort(value) {
  const effort = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ["auto", "default"].includes(effort) ? "" : effort;
}

function resolveWorkerEffort({ requested, model, adapter, difficulty, explicit, lang }) {
  const effort = normalizeRequestedEffort(requested);
  const supported = Array.isArray(model?.efforts) ? model.efforts : null;
  if (explicit) {
    if (!effort) return "";
    const transportLevels = adapter?.reasoningEfforts;
    if ((supported || transportLevels)?.includes(effort)) return effort;
    throw Object.assign(new Error(L(lang,
      "The selected model or harness does not advertise this reasoning effort: " + effort,
      "所选模型或引擎未提供此推理等级：" + effort
    )), { statusCode: 400 });
  }
  if (!supported?.length) return "";
  const desired = desiredEffortForDifficulty(difficulty, adapter?.id);
  if (!desired) return "";
  const rank = EFFORT_RANK[effort];
  if (effort && supported.includes(effort) &&
      (!["hard", "expert"].includes(difficulty) || rank === undefined || rank >= (EFFORT_RANK[desired] ?? 0))) {
    return effort;
  }
  return pickClosestEffort(supported, desired);
}

function desiredEffortForDifficulty(difficulty, harness) {
  if (harness === "ollama") return "";
  if (difficulty === "expert") return "ultra";
  if (difficulty === "hard") return "high";
  if (difficulty === "medium") return "medium";
  return "low";
}

function pickClosestEffort(validEfforts, desired) {
  if (!Array.isArray(validEfforts) || validEfforts.length === 0) return "";
  if (!desired) return validEfforts.includes("high") ? "high" : validEfforts[0];
  if (validEfforts.includes(desired)) return desired;
  const targetRank = EFFORT_RANK[desired] ?? 3;
  const sorted = [...validEfforts].sort((a, b) => (EFFORT_RANK[a] ?? 3) - (EFFORT_RANK[b] ?? 3));
  const atOrAbove = sorted.find((e) => (EFFORT_RANK[e] ?? 3) >= targetRank);
  return atOrAbove || sorted[sorted.length - 1];
}

function extractHarnessModelEntries(modelsByHarnessOrCaps, harness) {
  const entry = modelsByHarnessOrCaps?.[harness];
  if (Array.isArray(entry)) return entry;
  if (entry && Array.isArray(entry.models)) return entry.models;
  return [];
}

function normalizeModelsByHarnessMap(modelsByHarness = {}, capabilities = null) {
  const out = {};
  const source = capabilities && typeof capabilities === "object" && Object.keys(capabilities).length
    ? { ...(modelsByHarness || {}), ...capabilities }
    : (modelsByHarness || {});
  for (const [h, val] of Object.entries(source)) {
    out[h] = Array.isArray(val) ? val : Array.isArray(val?.models) ? val.models : [];
  }
  return out;
}

function antigravityCostTier(model) {
  const clean = String(model || "").toLowerCase();
  if (/helium|hydrogen|argon|flash|haiku/.test(clean)) return 0;
  if (/^(?:claude|gemini).*(?:sonnet|neon)/.test(clean) && !clean.includes("orchestrator")) return 1;
  if (/opus|carbon|orchestrator/.test(clean)) return 2;
  return null;
}

function chooseAntigravityWorker(ranked, difficulty, baseline) {
  if (!baseline || baseline.quotaBlocked || baseline.healthBlocked) return null;
  if (difficulty === "expert" && baseline.fiveHourRemainingPct == null) return null;
  const flagshipRequired = difficulty === "hard" || difficulty === "expert";
  const eligible = ranked.filter((candidate) => !candidate.unroutable && !candidate.quotaBlocked && !candidate.healthBlocked &&
    candidate.modelObj?.supportsToolCalls !== false && !candidate.modelObj?.leavingSoon &&
    (flagshipRequired ? candidate.tier === "tier1" && candidate.capabilityScore >= baseline.capabilityScore - 4 : candidate.tier !== "tier3"));
  const ample = eligible.filter((candidate) => candidate.fiveHourRemainingPct >= ANTIGRAVITY_LOW_PCT);
  const baselineShort = baseline.fiveHourRemainingPct;
  const savingWindow = Number.isFinite(baselineShort) && baselineShort < ANTIGRAVITY_LOW_PCT && ample.length;
  const baselineCost = antigravityCostTier(baseline.canonicalId);
  const options = ample.length ? ample : eligible;
  const cheaper = options.filter((candidate) => {
    if (Number.isFinite(baselineShort) && !savingWindow &&
        (candidate.fiveHourRemainingPct == null || candidate.fiveHourRemainingPct < Math.min(baselineShort, ANTIGRAVITY_LOW_PCT))) return false;
    if (candidate.blendedCost != null && baseline.blendedCost != null) return candidate.blendedCost < baseline.blendedCost;
    const cost = antigravityCostTier(candidate.canonicalId);
    return cost != null && baselineCost != null && cost < baselineCost;
  });
  cheaper.sort((a, b) => {
    if (a.blendedCost != null && b.blendedCost != null && a.blendedCost !== b.blendedCost) {
      return a.blendedCost - b.blendedCost;
    }
    const tierDiff = (antigravityCostTier(a.canonicalId) ?? Infinity) - (antigravityCostTier(b.canonicalId) ?? Infinity);
    if (tierDiff !== 0) return tierDiff;
    if (b.total !== a.total) return b.total - a.total;
    return b.capabilityScore - a.capabilityScore;
  });
  return cheaper[0] || (savingWindow ? ample[0] : null);
}

function isCatalogScoringOptions(arg) {
  return Boolean(
    arg &&
    typeof arg === "object" &&
    ("scoringConfig" in arg ||
      "quotaSnapshot" in arg ||
      "excludeModels" in arg ||
      "modelHealth" in arg ||
      "routingHistory" in arg ||
      "preferSeparateQuota" in arg)
  );
}

export function pickBestModelForHarness(harness, modelsByHarness, difficulty, modelScoring) {
  const rawList = extractHarnessModelEntries(modelsByHarness, harness);
  const models = normalizeModelList(rawList).filter((m) => !isMaiModel(m));
  if (!models.length) {
    return {
      model: "",
      effort: "",
      score: 0,
      quotaBlocked: false,
      remainingPct: null,
      breakdown: null,
    };
  }
  const hasStructuredCap = Boolean(modelsByHarness?.[harness] && !Array.isArray(modelsByHarness[harness]) && Array.isArray(modelsByHarness[harness].models));
  if (isCatalogScoringOptions(modelScoring) || hasStructuredCap) {
    const opts = isCatalogScoringOptions(modelScoring) ? modelScoring : {};
    const cfg = ensureResolvedScoringConfig(opts.scoringConfig ?? (!isCatalogScoringOptions(modelScoring) ? modelScoring : undefined));
    const ranked = rankModelsForHarness({
      harness,
      models,
      difficulty,
      quotaSnapshot: opts.quotaSnapshot || {},
      preferSeparateQuota: Boolean(opts.preferSeparateQuota),
      scoringConfig: cfg,
      excludeModels: opts.excludeModels || null,
      modelHealth: opts.modelHealth || null,
      routingHistory: opts.routingHistory || [],
    });
    const top = ranked.find((item) => !item.unroutable);
    const best = harness === "antigravity" ? chooseAntigravityWorker(ranked, difficulty, top) || top : top;
    if (!best) {
      return { model: "", effort: "", score: 0, quotaBlocked: false, remainingPct: null, breakdown: null };
    }
    const efforts = Array.isArray(best.modelObj?.efforts) ? best.modelObj.efforts : [];
    return {
      model: best.modelId,
      effort: pickClosestEffort(efforts, desiredEffortForDifficulty(difficulty, harness)),
      score: best.total,
      capabilityScore: best.capabilityScore,
      intrinsicScore: best.intrinsicScore,
      tier: best.tier,
      quotaBlocked: Boolean(best.quotaBlocked),
      remainingPct: best.remainingPct,
      quotaPool: best.quotaPool,
      breakdown: best,
    };
  }

  const eligible = models.filter((model) => !isModelQuotaExhausted(model));
  const healthy = eligible.filter((model) => model.healthBlocked !== true);
  const pool = healthy.length ? healthy : eligible.length ? eligible : models;
  const ranked = rankModelsByCapability(harness, pool, difficulty, modelScoring);
  const preferredTiers = difficulty === "simple" ? ["tier3", "tier2"] : ["tier1", "tier2"];
  const chosen = ranked[0]?.modelScore.score != null
    ? ranked[0].model
    : preferredTiers.map((tier) => pool.find((model) => classifyModelTier(harness, model.id, modelScoring) === tier))
      .find(Boolean) || pool[0];

  return {
    model: chosen.id,
    effort: pickClosestEffort(chosen.efforts, desiredEffortForDifficulty(difficulty, harness)),
  };
}

function requestedWorkspacePath(prompt, workspaces = []) {
  const explicit = extractExplicitWorkspacePath(prompt);
  if (explicit) return explicit;
  const permitted = workspaces.filter((cwd) => cwd && (!isHubWorkspace(cwd) || refersToAssistantProject(prompt)));
  const absoluteMatches = permitted.filter((cwd) => {
    const escaped = cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(^|[^a-z0-9_./\\\\-])" + escaped + "($|[^a-z0-9_./\\\\-])", "i").test(prompt);
  });
  if (absoluteMatches.length === 1) return absoluteMatches[0];
  if (absoluteMatches.length > 1) return "";
  const nameText = String(prompt || "").replace(/(?:https?:\/\/|\/)[^\s，。；！？,;`"']+/gi, " ");
  const nameMatches = permitted.filter((cwd) => namesWorkspace(nameText, path.basename(cwd)));
  return nameMatches.length === 1 ? nameMatches[0] : "";
}

function resolveWorkspacePath(rawCwd, workspaces = [], prompt = "", explicit = false) {
  const permitsHub = explicit || refersToAssistantProject(prompt);
  const list = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const cleaned = safeTrim(rawCwd);
  if (cleaned) {
    const alias = path.isAbsolute(cleaned) ? [] : list.filter((w) => path.basename(w).toLowerCase() === cleaned.toLowerCase());
    const exact = list.find((w) => sameWorkspacePath(w, cleaned)) || (alias.length === 1 ? alias[0] : "");
    if (exact && (permitsHub || !isHubWorkspace(exact))) {
      return { cwd: exact, projectName: path.basename(exact) || exact };
    }
    try {
      if (
        path.isAbsolute(cleaned) &&
        (permitsHub || !isHubWorkspace(cleaned)) && !isBlockedSystemPath(cleaned) &&
        fs.existsSync(cleaned) &&
        fs.statSync(cleaned).isDirectory()
      ) {
        return { cwd: cleaned, projectName: path.basename(cleaned) || cleaned };
      }
    } catch {}
  }

  const hit = requestedWorkspacePath(prompt, list);
  if (hit) return { cwd: hit, projectName: path.basename(hit) || hit };

  return { cwd: "", projectName: "" };
}

function requireHandoffWorkspace(cwd, lang, remote = false) {
  if (remote) return { cwd, projectName: path.basename(cwd) || cwd };
  if (isBlockedSystemPath(cwd)) {
    throw Object.assign(new Error(L(lang, "Requested workspace is a protected system path.",
      "指定工作区属于受保护的系统路径。")), { statusCode: 403 });
  }
  let isDirectory = false;
  try {
    isDirectory = Boolean(fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory());
  } catch {}
  if (!isDirectory) {
    throw Object.assign(new Error(L(lang, "Requested workspace does not exist or is unavailable.",
      "指定工作区不存在或不可用，任务尚未提交。")), { statusCode: 422 });
  }
  return { cwd, projectName: path.basename(cwd) || cwd };
}

function canUseInheritedWorkspace(harness, descriptor, sourceHarness) {
  const profile = getHarnessProfile(harness, descriptor);
  return profile.canEditLocalFiles && (harness === sourceHarness ||
    (!profile.isRemote && !getHarnessProfile(sourceHarness).isRemote));
}

function routingQuotaSnapshot(subscriptions) {
  const summary = subscriptions?.summary;
  return summary ? {
    ...summary,
    copilotRemainingPct: summary.copilotRemainingPct ?? summary.copilotPremiumRemainingPct ?? null,
  } : null;
}

export function extractTelemetrySnapshot({
  usageSummary = null,
  localUsageRollups = null,
  resources = null,
  subscriptions = null,
  adapters = [],
} = {}) {
  const byHarness = {};
  const rollups = localUsageRollups?.byHarness || localUsageRollups || {};
  for (const ad of adapters || []) {
    const r = rollups?.[ad.id] || {};
    byHarness[ad.id] = {
      available: Boolean(ad.available),
      remote: Boolean(ad.remote),
      sessions24h: Number(r.sessions24h || r.recentSessions || 0),
      tokens24h: Number(r.tokens24h || r.totalTokens24h || 0),
      tokens7d: Number(r.tokens7d || r.totalTokens7d || 0),
    };
  }
  return {
    capturedAtMs: nowMs(),
    readyHarnesses: Number(
      usageSummary?.readyHarnesses ?? (adapters || []).filter((a) => a.available).length
    ),
    totalHarnesses: Number(usageSummary?.totalHarnesses ?? (adapters || []).length),
    totalSessions: Number(usageSummary?.totalSessions ?? 0),
    activeRuns: Number(usageSummary?.activeRuns ?? 0),
    totalTokens24h: Number(localUsageRollups?.totalTokens24h || 0),
    totalTokens7d: Number(localUsageRollups?.totalTokens7d || 0),
    memUsedPct: typeof resources?.memory?.usedPct === "number" ? resources.memory.usedPct : null,
    cpuLoad1m: typeof resources?.cpu?.load1m === "number" ? resources.cpu.load1m : null,
    byHarness,
    subscriptions: routingQuotaSnapshot(subscriptions),
  };
}

function chooseBestCapableHarness({
  adapters = [],
  telemetry = {},
  profile = {},
  preferredHarness = "",
  modelsByHarness = {},
  modelScoring,
}) {
  const available = (adapters || []).filter((a) => a && a.available);
  if (!available.length) {
    return (adapters || [])[0]?.id || "demo";
  }

  const capable = profile.needsCodeExecution
    ? available.filter((a) => getHarnessProfile(a.id, a).canEditLocalFiles)
    : available;
  const pool = capable.length ? capable : available;

  if (preferredHarness && pool.some((a) => a.id === preferredHarness)) {
    return preferredHarness;
  }

  if (!profile.needsCodeExecution && profile.inferredDifficulty === "simple") {
    const ollama = pool.find((a) => a.id === "ollama");
    if (ollama) return ollama.id;
  }

  const baseOrder = ["codex", "claude", "copilot", "gemini", "openclaw", "demo", "ollama"];
  const scored = pool.map((a) => {
    const idx = baseOrder.indexOf(a.id);
    let score = idx >= 0 ? 100 - idx * 8 : a.remote ? 45 : 50;
    const models = normalizeModelList(modelsByHarness[a.id]);
    const eligible = models.filter((model) => !isModelQuotaExhausted(model));
    const exhausted = models.length > 0 && eligible.length === 0;
    const capability = rankModelsByCapability(a.id, eligible, profile.inferredDifficulty, modelScoring)[0]?.modelScore.score;
    const usage = telemetry?.byHarness?.[a.id];
    if (usage && usage.tokens24h > 0) {
      score -= Math.min(12, Math.log10(usage.tokens24h + 1) * 1.5);
    }
    return { id: a.id, score, capability, exhausted };
  });
  scored.sort((a, b) => Number(a.exhausted) - Number(b.exhausted) ||
    (b.capability ?? -1) - (a.capability ?? -1) || b.score - a.score);
  return scored[0].id;
}

export function buildDefaultEscalationBackup({
  currentHarness,
  currentModel,
  currentEffort,
  adapters = [],
  modelsByHarness = {},
  capabilities = null,
  harnessOnline = null,
  quotaSnapshot = null,
  scoringConfig = undefined,
  modelScoring,
  failureKind = "reasoning_error_or_gap",
  excludeModels = null,
  excludeAcrossHarnesses = false,
  lang = "en",
}) {
  const effectiveScoring = modelScoring ?? scoringConfig;
  const normalizedMap = normalizeModelsByHarnessMap(modelsByHarness, capabilities);
  const effectiveAdapters = Array.isArray(adapters) && adapters.length > 0
    ? adapters
    : Object.keys(normalizedMap).map((id) => ({
        id,
        name: id,
        available: harnessOnline?.[id] !== false && capabilities?.[id]?.online !== false,
      }));
  const curModels = normalizeModelList(normalizedMap?.[currentHarness]).filter((m) => !isMaiModel(m));
  const curModelObj = curModels.find((m) => m.id === currentModel);
  const curIsMai = isMaiModel(currentModel);
  const curIsRelay = currentHarness === "codex" && normalizeModelKey(currentModel || "").isGeminiAppPool;
  const curEfforts = curModelObj?.efforts || [];
  const curTier = curIsMai ? "tier3" : classifyModelTier(currentHarness, currentModel, effectiveScoring);
  const excludedSet = new Set(Array.isArray(excludeModels) ? excludeModels.filter(Boolean) : []);
  if ((curIsMai || curIsRelay) && currentModel) excludedSet.add(currentModel);
  const filterModels = (h, models) => {
    const list = normalizeModelList(models).filter((m) => !isMaiModel(m));
    if (!excludedSet.size) return list;
    const excludeHere = h === currentHarness || excludeAcrossHarnesses;
    if (!excludeHere) return list;
    return list.filter((m) => !excludedSet.has(m.id));
  };
  const filteredModelsByHarness = Object.fromEntries(
    Object.entries(normalizedMap || {}).map(([h, models]) => [h, filterModels(h, models)])
  );
  const pickOpts = scoringConfig !== undefined || quotaSnapshot
    ? { scoringConfig: effectiveScoring, quotaSnapshot: quotaSnapshot || {} }
    : effectiveScoring;

  if ((failureKind !== "runtime_error" && curTier !== "tier1") || curIsMai || curIsRelay || curModelObj?.healthBlocked === true) {
    const top = pickBestModelForHarness(currentHarness, filteredModelsByHarness, "expert", pickOpts);
    if (
      top.model &&
      top.model !== currentModel &&
      !excludedSet.has(top.model) &&
      !isMaiModel(top.model) &&
      !(currentHarness === "codex" && normalizeModelKey(top.model).isGeminiAppPool)
    ) {
      return {
        harness: currentHarness,
        model: top.model,
        reasoningEffort: top.effort,
        reason: curIsRelay
          ? L(
              lang,
              "Switch off the gemini_app web translation relay to native Codex tool model " + top.model + ".",
              "脱离 gemini_app 网页转译中继，切回同引擎原生工具模型 " + top.model + " 恢复本机工具调用。"
            )
          : L(
              lang,
              "Upgrade to the flagship model tier with higher reasoning effort on the same harness.",
              "升级至同引擎旗舰模型与更高推理深度以彻底解决问题。"
            ),
      };
    }
  }

  const curRank = EFFORT_RANK[currentEffort] ?? 3;
  const maxEffort = curEfforts.length
    ? [...curEfforts].sort((a, b) => (EFFORT_RANK[b] ?? 0) - (EFFORT_RANK[a] ?? 0))[0]
    : "";
  if (!curIsMai && !curIsRelay && failureKind !== "runtime_error" && !curModelObj?.healthBlocked && maxEffort && (EFFORT_RANK[maxEffort] ?? 0) >= curRank + 2) {
    return {
      harness: currentHarness,
      model: currentModel,
      reasoningEffort: maxEffort,
      reason: L(
        lang,
        "Keep the flagship model and raise reasoning effort to " + maxEffort + ".",
        "保持旗舰模型并将推理深度提升至 " + maxEffort + "。"
      ),
    };
  }

  const alternatives = (effectiveAdapters || []).filter(
    (a) =>
      a &&
      a.available &&
      a.id !== currentHarness &&
      getHarnessProfile(a.id, a).canEditLocalFiles &&
      (!excludeAcrossHarnesses || !excludedSet.size || filterModels(a.id, normalizedMap?.[a.id]).length > 0)
  );
  if (alternatives.length > 0) {
    const target = chooseBestCapableHarness({
      adapters: alternatives, modelsByHarness: filteredModelsByHarness, modelScoring: effectiveScoring,
      profile: { needsCodeExecution: true, inferredDifficulty: "expert" },
    });
    const alt = alternatives.find((adapter) => adapter.id === target) || alternatives[0];
    const top = pickBestModelForHarness(alt.id, filteredModelsByHarness, "expert", pickOpts);
    return {
      harness: alt.id,
      model: top.model,
      reasoningEffort: top.effort,
      reason: L(
        lang,
        "Switch to an independent available harness (" + (alt.name || alt.id) + ") with a flagship model to recover.",
        "跨引擎切换至另一个可用的独立引擎（" + (alt.name || alt.id) + "）及旗舰模型接力解决。"
      ),
    };
  }

  const fallbackModel = curIsMai ? (curModels[0]?.id || "") : currentModel;
  return {
    harness: currentHarness,
    model: fallbackModel,
    reasoningEffort: maxEffort,
    reason: L(
      lang,
      "Retry with maximum reasoning effort and failure handoff context.",
      "提升推理深度并携带上一轮失败上下文重试。"
    ),
  };
}

function adapterSupportsMode(desc, targetMode) {
  const adv = desc?.safeModes || desc?.modes;
  return Array.isArray(adv) && adv.some((m) => (m?.id || m) === targetMode);
}

function validateExplicitWorkerMode(desc, value, lang) {
  const mode = typeof value === "string" ? value.trim() : "";
  if (!mode || !adapterSupportsMode(desc, mode)) {
    throw Object.assign(new Error(L(
      lang,
      "The selected engine does not support the requested permission mode.",
      "所选引擎不支持指定的权限模式。"
    )), { statusCode: 400 });
  }
  return mode;
}

function offlineWorkerMode(intent, mode) {
  return intent.readOnly || (typeof mode === "string" && mode.trim() === "read-only")
    ? "read-only"
    : "workspace-write";
}

function supportsOfflineWorker(adapter, mode) {
  return adapter?.id === "codex" && adapter.available === true && !adapter.remote &&
    adapterSupportsMode(adapter, mode);
}

function offlineWorkerRequired(lang) {
  return Object.assign(new Error(L(
    lang,
    "Offline tool execution requires an available local Codex worker with a restricted sandbox.",
    "离线工具执行需要在线的本机 Codex 引擎及受限沙盒。"
  )), { statusCode: 415 });
}

function workerNetworkAccess(intent, harness, mode) {
  if (intent.offline) return false;
  return harness === "codex" && mode === "read-only" && intent.network ? true : undefined;
}

export function validateAndNormalizeRoutingDecision({
  rawDecision,
  prompt,
  adapters = [],
  modelsByHarness = {},
  capabilities = null,
  harnessOnline = null,
  quotaSnapshot = null,
  scoringConfig = undefined,
  modelScoring,
  workspaces = [],
  telemetry = {},
  candidates = [],
  sessionInventory = [],
  explicitHarness = "",
  explicitWorkspace = false,
  inheritedWorkspaceCwd = "",
  inheritedWorkspaceHarness = "",
  explicitMode = false,
  explicitModel = false,
  explicitEffort = false,
  explicitWorkerPrompt = false,
  lang = "en",
}) {
  const effectiveScoring = modelScoring ?? scoringConfig;
  const resolvedScoringCfg = ensureResolvedScoringConfig(scoringConfig ?? modelScoring);
  const effectiveQuotaSnapshot = quotaSnapshot || telemetry?.subscriptions || null;
  modelsByHarness = normalizeModelsByHarnessMap(modelsByHarness, capabilities);
  if ((!Array.isArray(adapters) || adapters.length === 0) && capabilities && typeof capabilities === "object") {
    adapters = Object.keys(capabilities).map((id) => ({
      id,
      name: id,
      available: harnessOnline?.[id] !== false && capabilities[id]?.online !== false,
      safeModes: ["read-only", "workspace-write", "default"],
      defaultMode: "default",
    }));
  }
  const useWave3CatalogScoring = Boolean(capabilities || effectiveQuotaSnapshot || scoringConfig !== undefined);
  const adjustments = [];
  const profile = inferTaskProfile(prompt);
  const intent = inspectTaskIntent(prompt);
  let d = rawDecision && typeof rawDecision === "object" ? rawDecision : {};
  let action = ["create_session", "continue_session", "direct_reply"].includes(d.action)
    ? d.action
    : "create_session";

  let difficulty = ["simple", "medium", "hard", "expert"].includes(d.difficulty)
    ? d.difficulty
    : profile.inferredDifficulty;

  if (profile.inferredDifficulty === "hard" && difficulty === "simple") {
    difficulty = "hard";
    adjustments.push(
      L(
        lang,
        "Task involves multi-module or complex changes; raised difficulty floor from simple to hard.",
        "任务涉及多模块或复杂改动，已将难度底线从 simple 修正为 hard。"
      )
    );
  }

  if (action === "direct_reply" && (profile.needsCodeExecution || requestsImplementedFix(prompt))) {
    action = "create_session";
    adjustments.push(
      L(
        lang,
        "Task requires local repository or shell execution; switched from direct reply to harness dispatch.",
        "任务涉及本地代码或终端执行，已从直接回答修正为派发到可执行引擎。"
      )
    );
  } else if (action === "direct_reply" && explicitlyRequestsDispatch(prompt)) {
    action = "create_session";
    adjustments.push(
      L(
        lang,
        "User explicitly requested task dispatch; switched from direct reply to worker session.",
        "用户明确要求派发任务，已改为执行会话。"
      )
    );
  }

  if (action === "direct_reply") {
    return {
      action: "direct_reply",
      difficulty,
      requiredCapabilities: Array.isArray(d.requiredCapabilities)
        ? d.requiredCapabilities.map((x) => safeTrim(x, 40)).filter(Boolean).slice(0, 6)
        : ["direct_qa"],
      harness: "",
      projectCwd: "",
      projectName: "",
      model: "",
      reasoningEffort: "",
      mode: "",
      targetSessionId: "",
      targetSessionTitle: "",
      contextMatchReason: safeTrim(d.contextMatchReason, 280),
      candidateSessionsChecked: candidates.slice(0, 6).map((c) => ({
        harness: c.harness,
        sessionId: c.sessionId,
        title: c.title,
        score: c.score,
      })),
      promptToWorker: "",
      titleForNewSession: cleanGeneratedTitle(d.titleForNewSession),
      rationale:
        safeTrim(d.rationale, 400) ||
        L(
          lang,
          "No repository edits or shell tools are needed; answering directly saves time and tokens.",
          "该问题无需修改代码或调用工具，由主 Agent 直接回答更省时省 Token。"
        ),
      quotaRationale:
        safeTrim(d.quotaRationale, 280) ||
        L(lang, "Direct reply avoids spawning a worker session.", "直接回答无需拉起子会话。"),
      outcomeCriteria: Array.isArray(d.outcomeCriteria)
        ? d.outcomeCriteria.map((x) => safeTrim(x, 140)).filter((x) => x && !manualVerificationOnly(x, prompt)).slice(0, 5)
        : [],
      guardrailAdjustments: adjustments,
      escalationBackup: null,
      assistantReply:
        safeTrim(d.assistantReply || d.directAnswer, 8000) ||
        L(
          lang,
          "Please share a bit more detail so I can route this task.",
          "请补充更具体的目标，我再为你派发会话。"
        ),
    };
  }

  if (d.action === "direct_reply") {
    d = { action: "direct_reply", harness: d.harness || "" };
  }

  const offlineMode = intent.offline ? offlineWorkerMode(intent, d.mode) : "";
  if (offlineMode) {
    adapters = (adapters || []).filter((adapter) => supportsOfflineWorker(adapter, offlineMode));
    if (!adapters.length) throw offlineWorkerRequired(lang);
    adjustments.push(L(
      lang,
      "Offline request: use restricted local Codex with tool networking disabled.",
      "离线请求：使用受限的本机 Codex，禁用工具网络。"
    ));
  }
  const availableSet = new Set((adapters || []).filter((a) => a && a.available).map((a) => a.id));
  if (inheritedWorkspaceCwd && explicitHarness && !availableSet.has(explicitHarness)) {
    throw Object.assign(new Error(L(lang, "The requested harness is unavailable.",
      "指定的派发引擎当前不可用，任务尚未提交。")), { statusCode: 503 });
  }
  const adapterById = new Map((adapters || []).map((a) => [a.id, a]));
  const preferredHarness = safeTrim(explicitHarness) || detectRequestedHarness(prompt);
  const plannedCwd = safeTrim(d.projectCwd || d.cwd);
  const plannedWorkspace = path.isAbsolute(plannedCwd) || path.win32.isAbsolute(plannedCwd)
    ? plannedCwd : plannedCwd ? resolveWorkspacePath(plannedCwd, workspaces, "", explicitWorkspace).cwd : "";
  let harness = adapterById.has(d.harness) ? d.harness : "";
  if (
    preferredHarness &&
    availableSet.has(preferredHarness) &&
    (!profile.needsCodeExecution || getHarnessProfile(preferredHarness, adapterById.get(preferredHarness)).canEditLocalFiles) &&
    harness !== preferredHarness
  ) {
    harness = preferredHarness;
    adjustments.push(
      L(
        lang,
        "Aligned dispatch target with user-specified harness: " + preferredHarness + ".",
        "已按用户明确指定的引擎路由至 " + preferredHarness + "。"
      )
    );
  }
  let targetSession = null;
  let continuationSource = null;
  let rejectedContinuation = false;
  let staleWorkspace = false;

  if (action === "continue_session") {
    const reqSid = safeTrim(d.targetSessionId);
    const reqHarness = safeTrim(explicitHarness) || (adapterById.has(d.harness) ? d.harness : "");
    targetSession = reqHarness && harness === reqHarness && (!d.harness || d.harness === reqHarness)
      ? candidates.find((candidate) => candidate.sessionId === reqSid && candidate.harness === reqHarness &&
        (explicitWorkspace || !isHubWorkspace(candidate.cwd) || refersToAssistantProject(prompt) ||
          (candidate.linkedToCurrentAssistantThread &&
            (explicitlyContinuesLinkedWork(prompt) || requestsSameNativeSession(prompt))))) || null
      : null;
    if (!targetSession) {
      action = "create_session";
      rejectedContinuation = true;
      staleWorkspace = !explicitWorkspace && Boolean(plannedWorkspace && sessionInventory.some((session) =>
        session.id === reqSid && sameWorkspacePath(session.projectCwd ?? session.cwd, plannedWorkspace)));
      adjustments.push(
        L(
          lang,
          "Requested existing session was not found in active candidates; creating a new session instead.",
          "指定的已有会话不在活跃候选列表中，已改为新建会话。"
        )
      );
    } else if (plannedWorkspace && !sameWorkspacePath(targetSession.cwd, plannedWorkspace)) {
      action = "create_session";
      targetSession = null;
      rejectedContinuation = true;
      adjustments.push(L(lang, "The planned workspace differs from the native session. A new session will use the planned directory.",
        "路由计划中的工作区与目标原生会话不同，已改为在目标工作区新建会话。"));
    } else if (!availableSet.has(targetSession.harness)) {
      action = "create_session";
      continuationSource = targetSession;
      targetSession = null;
      adjustments.push(
        L(
          lang,
          "Matched existing session belongs to an offline harness; creating a new session on an online harness.",
          "命中的已有会话所属引擎当前不可用，已改为在在线引擎新建会话。"
        )
      );
    } else {
      continuationSource = targetSession;
      harness = targetSession.harness;
    }
  }

  const chosenProfile = getHarnessProfile(harness, adapterById.get(harness));
  if (profile.needsCodeExecution && (!harness || !chosenProfile.canEditLocalFiles)) {
    const prev = harness || "none";
    harness = chooseBestCapableHarness({ adapters, telemetry, profile, modelsByHarness, modelScoring });
    if (action === "continue_session" && targetSession && targetSession.harness !== harness) {
      action = "create_session";
      targetSession = null;
    }
    adjustments.push(
      L(
        lang,
        "Task requires local workspace/shell tools; switched from " + prev + " to " + harness + " so the problem can be solved end-to-end.",
        "任务需要本地代码与终端执行能力，已从 " + prev + " 修正为 " + harness + " 以保障问题能被彻底解决。"
      )
    );
  }

  if (!harness || (availableSet.size > 0 && !availableSet.has(harness))) {
    const prev = harness;
    harness = chooseBestCapableHarness({ adapters, telemetry, profile, modelsByHarness, modelScoring });
    if (prev && prev !== harness) {
      adjustments.push(
        L(
          lang,
          "Selected harness " + prev + " is unavailable; switched to online harness " + harness + ".",
          "原选引擎 " + prev + " 不可用，已切换至在线引擎 " + harness + "。"
        )
      );
    }
    if (action === "continue_session" && targetSession?.harness !== harness) {
      action = "create_session";
      targetSession = null;
    }
  }

  if (!offlineMode && intent.readOnly && !explicitMode) {
    const currentDesc = adapterById.get(harness);
    if (!adapterSupportsMode(currentDesc, "read-only")) {
      const readOnlyAdapters = (adapters || []).filter(
        (a) => a && a.available !== false && adapterSupportsMode(a, "read-only")
      );
      if (readOnlyAdapters.length === 0) {
        const err = new Error(
          L(
            lang,
            "No online engine supports read-only mode for this request. Refusing to downgrade to a writable mode.",
            "当前没有支持只读模式的在线引擎，已拒绝降级为可写模式。"
          )
        );
        err.statusCode = 415;
        throw err;
      }
      const prev = harness || "none";
      harness = chooseBestCapableHarness({ adapters: readOnlyAdapters, telemetry, profile, modelsByHarness, modelScoring });
      if (action === "continue_session" && targetSession?.harness !== harness) {
        action = "create_session";
        targetSession = null;
      }
      adjustments.push(
        L(
          lang,
          "Request requires read-only execution; switched from " + prev + " to " + harness + " which enforces read-only mode.",
          "任务要求只读执行，已从 " + prev + " 切换为支持只读模式的 " + harness + "。"
        )
      );
    }
  }

  const requestCwd = inheritedWorkspaceCwd || requestedWorkspacePath(prompt, workspaces);
  if (targetSession && requestCwd && !sameWorkspacePath(targetSession.cwd, requestCwd)) {
    action = "create_session";
    targetSession = null;
    continuationSource = null;
    rejectedContinuation = true;
    adjustments.push(L(lang, "The candidate session uses a different workspace. A new session will use the requested directory.",
      "候选会话使用其他工作区，已改为在指定目录新建会话。"));
  }
  const continuationCwd = continuationSource?.harness !== harness && path.isAbsolute(continuationSource?.cwd || "")
    ? continuationSource.cwd : "";
  const boundCwd = requestCwd || continuationCwd;
  const workspaceSourceHarness = inheritedWorkspaceHarness || (!requestCwd && continuationCwd ? continuationSource.harness : "");
  const ws =
    action === "continue_session" && targetSession
      ? {
          cwd: targetSession.cwd || "",
          projectName:
            targetSession.projectName || (targetSession.cwd ? path.basename(targetSession.cwd) : ""),
        }
      : boundCwd ? requireHandoffWorkspace(boundCwd, lang, getHarnessProfile(harness, adapterById.get(harness)).isRemote)
      : resolveWorkspacePath(staleWorkspace ? "" : plannedCwd, workspaces, prompt, explicitWorkspace);

  const promptDetectedMai = detectRequestedModel(prompt);
  if (promptDetectedMai && isMaiModel(promptDetectedMai)) {
    assertDispatchModelAllowed(promptDetectedMai);
  }
  if (explicitModel && d.model) {
    assertDispatchModelAllowed(d.model);
  }

  // Legacy effective-quota balancing applies when the provider did not report the short window.
  if (
    useWave3CatalogScoring &&
    !explicitHarness &&
    !explicitModel &&
    action === "create_session" &&
    harness === "antigravity"
  ) {
    const agyPick = pickBestModelForHarness("antigravity", capabilities || modelsByHarness, difficulty, {
      quotaSnapshot: effectiveQuotaSnapshot || {},
      scoringConfig: resolvedScoringCfg,
    });
    const agyShortLow =
      agyPick.breakdown?.fiveHourRemainingPct == null &&
      (agyPick.quotaBlocked ||
      (agyPick.remainingPct != null && agyPick.remainingPct < ANTIGRAVITY_LOW_PCT &&
        Number.isFinite(effectiveQuotaSnapshot?.copilotRemainingPct) &&
        effectiveQuotaSnapshot.copilotRemainingPct >= COPILOT_ABUNDANT_PCT));
    if (agyShortLow) {
      const altCandidates = (adapters || []).filter(
        (a) => a && a.available !== false && a.id !== "antigravity" && getHarnessProfile(a.id, a).canEditLocalFiles &&
          normalizeModelList(modelsByHarness?.[a.id]).some((m) => !isMaiModel(m))
      );
      for (const alt of altCandidates) {
        const altPick = pickBestModelForHarness(alt.id, capabilities || modelsByHarness, difficulty, {
          quotaSnapshot: effectiveQuotaSnapshot || {},
          scoringConfig: resolvedScoringCfg,
        });
        if (altPick.model && !altPick.quotaBlocked && (altPick.remainingPct == null || altPick.remainingPct >= ANTIGRAVITY_LOW_PCT)) {
          harness = alt.id;
          d = { ...d, model: "" };
          adjustments.push(
            L(
              lang,
              "Antigravity 5h window is low; balanced dispatch to " + harness + ".",
              "Antigravity 5h 滚动窗口余量偏低，已均衡切换至 " + harness + "。"
            )
          );
          break;
        }
      }
    }
  }

  const rawAvailModels = normalizeModelList(modelsByHarness?.[harness]);
  const availModels = rawAvailModels.filter((m) => !isMaiModel(m));
  const reqModel = safeTrim(d.model ?? targetSession?.model);
  const requestedModel =
    detectRequestedModel(prompt, rawAvailModels) || matchRequestedModel(prompt, rawAvailModels);
  if (requestedModel) {
    assertDispatchModelAllowed(requestedModel);
    explicitModel = true;
  }
  const hasNativeCodexPool =
    harness === "codex" && availModels.some((m) => !normalizeModelKey(m.id).isGeminiAppPool);
  const nonMaiReqModel =
    !explicitModel &&
    (isMaiModel(reqModel) || (hasNativeCodexPool && normalizeModelKey(reqModel).isGeminiAppPool))
      ? ""
      : reqModel;
  let matchedModel =
    matchModelInCatalog(requestedModel || nonMaiReqModel, availModels) ||
    availModels.find((m) => m.id.toLowerCase() === (requestedModel || nonMaiReqModel).toLowerCase()) ||
    availModels.find((m) => m.name.toLowerCase() === (requestedModel || nonMaiReqModel).toLowerCase()) ||
    null;

  const isMatchedExhausted = (modelObj) => {
    if (!modelObj) return false;
    if (isModelQuotaExhausted(modelObj)) return true;
    if (!useWave3CatalogScoring) return false;
    return scoreCatalogModel({
      harness,
      modelId: modelObj.id,
      modelObj,
      difficulty,
      quotaSnapshot: effectiveQuotaSnapshot || {},
      scoringConfig: resolvedScoringCfg,
    }).quotaBlocked;
  };

  const quotaFallback = !explicitModel && !targetSession && isMatchedExhausted(matchedModel) &&
    availModels.some((model) => !isMatchedExhausted(model));
  if (quotaFallback) {
    adjustments.push(L(lang,
      "Selected another model because " + matchedModel.id + " has at most 5% reported quota remaining.",
      matchedModel.id + " 已知剩余额度不超过 5%，已改选其他模型。"));
    matchedModel = null;
  }

  const pickOpts = useWave3CatalogScoring
    ? { quotaSnapshot: effectiveQuotaSnapshot || {}, scoringConfig: resolvedScoringCfg }
    : effectiveScoring;

  if (!matchedModel && !explicitModel && availModels.length > 0) {
    const picked = pickBestModelForHarness(harness, capabilities || modelsByHarness, difficulty, pickOpts);
    matchedModel = availModels.find((m) => m.id === picked.model) || availModels[0];
    if (nonMaiReqModel && !quotaFallback) {
      adjustments.push(
        L(
          lang,
          "Model " + nonMaiReqModel + " is not listed on " + harness + "; resolved to " + matchedModel.id + ".",
          "模型 " + nonMaiReqModel + " 不在 " + harness + " 可用列表中，已匹配为 " + matchedModel.id + "。"
        )
      );
    }
  }

  let finalModel = matchedModel?.id || requestedModel || nonMaiReqModel || "";
  if (finalModel) assertDispatchModelAllowed(finalModel);

  const computeEffectiveTier = (modelId, modelObj) => {
    if (!useWave3CatalogScoring) return classifyModelTier(harness, modelId, effectiveScoring);
    return scoreCatalogModel({
      harness,
      modelId,
      modelObj,
      difficulty,
      quotaSnapshot: effectiveQuotaSnapshot || {},
      scoringConfig: resolvedScoringCfg,
    }).tier;
  };

  const tier = computeEffectiveTier(finalModel, matchedModel);
  if (!explicitModel && !targetSession && (difficulty === "hard" || difficulty === "expert") && tier !== "tier1" && availModels.length > 0) {
    const upgraded = pickBestModelForHarness(harness, capabilities || modelsByHarness, difficulty, pickOpts);
    const upgradedObj = availModels.find((m) => m.id === upgraded.model);
    if (
      upgraded.model &&
      upgraded.model !== finalModel &&
      computeEffectiveTier(upgraded.model, upgradedObj) === "tier1"
    ) {
      adjustments.push(
        L(
          lang,
          "Hard tasks avoid weak models to prevent wasted retries; upgraded " + finalModel + " to " + upgraded.model + ".",
          "高难度任务禁止降配到弱模型，已将 " + finalModel + " 升级为旗舰模型 " + upgraded.model + "。"
        )
      );
      finalModel = upgraded.model;
      matchedModel = upgradedObj || matchedModel;
    }
  } else if (!explicitModel && !targetSession && difficulty === "medium" && profile.needsCodeExecution && tier === "tier3" && availModels.length > 0) {
    const upgraded = pickBestModelForHarness(harness, capabilities || modelsByHarness, "medium", pickOpts);
    if (upgraded.model && upgraded.model !== finalModel) {
      adjustments.push(
        L(
          lang,
          "Avoided lightweight model on coding task; adjusted " + finalModel + " to " + upgraded.model + ".",
          "本地代码任务避免弱模型返工，已将 " + finalModel + " 调整为 " + upgraded.model + "。"
        )
      );
      finalModel = upgraded.model;
      matchedModel = availModels.find((m) => m.id === finalModel) || matchedModel;
    }
  }

  if (
    useWave3CatalogScoring &&
    !explicitModel &&
    !explicitEffort &&
    action === "create_session" &&
    harness === "antigravity" &&
    availModels.length > 1
  ) {
    const ranked = rankModelsForHarness({
      harness: "antigravity",
      models: availModels,
      difficulty,
      quotaSnapshot: effectiveQuotaSnapshot || {},
      scoringConfig: resolvedScoringCfg,
    });
    const baselineScore = ranked.find((entry) => entry.modelId === finalModel) || ranked[0];
    const economy = chooseAntigravityWorker(ranked, difficulty, baselineScore);
    if (economy && economy.modelId !== finalModel) {
      adjustments.push(
        L(
          lang,
          "Antigravity selected lighter eligible model " + economy.modelId + " preserving tier and 5h quota.",
          "Antigravity 优先使用符合能力门槛及 5h 余量要求的模型 " + economy.modelId + "。"
        )
      );
      finalModel = economy.modelId;
      matchedModel = economy.modelObj || availModels.find((m) => m.id === finalModel) || matchedModel;
    }
  }

  if (useWave3CatalogScoring && action === "create_session" && !explicitModel && !explicitMode) {
    const baseline = scoreCatalogModel({ harness, modelId: finalModel, modelObj: matchedModel, difficulty,
      quotaSnapshot: effectiveQuotaSnapshot || {}, scoringConfig: resolvedScoringCfg });
    if (baseline.quotaPeriod !== "hourly" || isCodexTranslationRelay(baseline) || baseline.quotaBlocked || baseline.healthBlocked ||
        baseline.unroutable || !Number.isFinite(baseline.fiveHourRemainingPct)) {
      const options = {
        catalogs: modelsByHarness, difficulty, quotaSnapshot: effectiveQuotaSnapshot || {},
        scoringConfig: resolvedScoringCfg, baseline, needsTools: profile.needsCodeExecution || intent.network,
        effort: explicitEffort ? normalizeRequestedEffort(d.reasoningEffort ?? d.thinking) : "",
        harnesses: adapters.filter((adapter) => adapter.available &&
          (!explicitHarness || adapter.id === explicitHarness) &&
          (!offlineMode || supportsOfflineWorker(adapter, offlineMode)) &&
          (!intent.readOnly || adapterSupportsMode(adapter, "read-only")) &&
          (!profile.needsCodeExecution || getHarnessProfile(adapter.id, adapter).canEditLocalFiles) &&
          (!path.isAbsolute(ws.cwd) || canUseInheritedWorkspace(adapter.id, adapter, workspaceSourceHarness || harness)))
          .map(({ id }) => id),
      };
      const hourly = pickWorkerForQuotaPeriod({ ...options, period: "hourly" });
      const quotaPick = hourly || ((baseline.quotaBlocked || baseline.healthBlocked) &&
        baseline.quotaPeriod === "hourly" ? pickWorkerForQuotaPeriod({ ...options, period: "monthly" }) : null);
      if (quotaPick && (quotaPick.harness !== harness || quotaPick.modelId !== finalModel)) {
        if (quotaPick.harness !== harness) d = { ...d, mode: "", ...(explicitEffort ? {} : { reasoningEffort: "", thinking: "" }) };
        harness = quotaPick.harness;
        finalModel = quotaPick.modelId;
        matchedModel = quotaPick.modelObj;
        adjustments.push(hourly ? L(lang, "Used an available hourly subscription first.", "自动首派优先使用可用的小时限额套餐。") :
          L(lang, "Used a monthly subscription because the hourly quota is unavailable.", "小时限额套餐不可用，改用可用的月限额套餐。"));
      }
    }
  }

  const adapterDesc = adapterById.get(harness);
  if (workspaceSourceHarness && action === "create_session" &&
      !canUseInheritedWorkspace(harness, adapterDesc, workspaceSourceHarness)) {
    throw Object.assign(new Error(L(lang, "The target harness cannot use the original workspace.",
      "目标引擎无法使用原工作区，任务尚未提交。")), { statusCode: 415 });
  }
  const requestedEffort = normalizeRequestedEffort(d.reasoningEffort ?? d.thinking);
  const finalEffort = resolveWorkerEffort({
    requested: requestedEffort,
    model: matchedModel,
    adapter: adapterDesc,
    difficulty,
    explicit: explicitEffort,
    lang,
  });
  if (requestedEffort && requestedEffort !== finalEffort) {
    adjustments.push(L(lang,
      "Adjusted reasoning effort for the selected model: " + requestedEffort + " → " + (finalEffort || "default") + ".",
      "已按所选模型调整推理等级：" + requestedEffort + " → " + (finalEffort || "默认") + "。"
    ));
  }
  const advertisedModes = adapterDesc?.safeModes || adapterDesc?.modes;
  const supportedModes = Array.isArray(advertisedModes)
    ? advertisedModes.map((m) => m.id || m)
    : [];
  let mode = explicitMode ? validateExplicitWorkerMode(adapterDesc, d.mode, lang) : safeTrim(d.mode);
  if (
    !explicitMode &&
    (!intent.explicitlyFull || intent.refusesFull) &&
    ["danger-full-access", "bypassPermissions", "full", "turbo"].includes(mode)
  ) {
    mode = "";
  }
  if (offlineMode) {
    mode = offlineMode;
  } else if (intent.readOnly && !explicitMode) {
    if (!supportedModes.includes("read-only")) {
      const err = new Error(
        L(
          lang,
          "Selected engine does not support read-only mode. Refusing to downgrade to a writable mode.",
          "目标引擎不支持只读模式，已拒绝降级为可写模式。"
        )
      );
      err.statusCode = 415;
      throw err;
    }
    mode = "read-only";
  } else if (intent.planOnly && !explicitMode && supportedModes.includes("plan")) {
    mode = "plan";
  }
  if (mode && supportedModes.length > 0 && !supportedModes.includes(mode)) {
    mode = "";
  }
  if (!mode && supportedModes.length > 0) {
    if (profile.wantsReadOnly && supportedModes.includes("read-only")) mode = "read-only";
    else mode = intent.refusesFull && supportedModes.includes("default")
      ? "default" : adapterDesc?.defaultMode || supportedModes[0] || "";
  }

  const promptToWorker = explicitWorkerPrompt ? safeTrim(d.promptToWorker, 12000) || prompt : prompt;

  const escalationBackup = buildDefaultEscalationBackup({
    currentHarness: harness,
    currentModel: finalModel,
    currentEffort: finalEffort,
    adapters,
    modelsByHarness,
    capabilities,
    harnessOnline,
    quotaSnapshot: effectiveQuotaSnapshot,
    scoringConfig: resolvedScoringCfg,
    modelScoring: effectiveScoring,
    lang,
  });

  const adapterLabel = adapterDesc?.name || harness;
  const networkAccess = workerNetworkAccess(intent, harness, mode);
  const computedModelScore = finalModel
    ? (() => {
        const baseScore = scoreModel(harness, finalModel, difficulty, effectiveScoring);
        const catScore = scoreCatalogModel({
          harness,
          modelId: finalModel,
          modelObj: matchedModel,
          difficulty,
          quotaSnapshot: effectiveQuotaSnapshot || {},
          scoringConfig: resolvedScoringCfg,
        });
        const normTokenPrices =
          matchedModel?.tokenPrices &&
          typeof matchedModel.tokenPrices === "object" &&
          (Number.isFinite(matchedModel.tokenPrices.inputPerM) || Number.isFinite(matchedModel.tokenPrices.outputPerM))
            ? {
                inputPerM: Number.isFinite(matchedModel.tokenPrices.inputPerM) ? matchedModel.tokenPrices.inputPerM : null,
                outputPerM: Number.isFinite(matchedModel.tokenPrices.outputPerM) ? matchedModel.tokenPrices.outputPerM : null,
              }
            : null;
        return {
          ...catScore,
          ...baseScore,
          id: finalModel,
          tier: catScore.tier,
          tokenPrices: normTokenPrices,
        };
      })()
    : undefined;
  return {
    action,
    difficulty,
    requiredCapabilities: Array.isArray(d.requiredCapabilities)
      ? d.requiredCapabilities.map((x) => safeTrim(x, 40)).filter(Boolean).slice(0, 6)
      : profile.needsCodeExecution
      ? ["workspace_edit", "shell_verification"]
      : ["analysis"],
    harness,
    projectCwd: ws.cwd,
    projectName: ws.projectName,
    ...(action === "create_session" && continuationSource?.harness !== harness &&
      sameWorkspacePath(continuationSource?.cwd, ws.cwd) ? { handoffReference: handoffSessionRef(continuationSource) } : {}),
    model: finalModel,
    ...(computedModelScore ? { modelScore: computedModelScore } : {}),
    reasoningEffort: finalEffort,
    ...(explicitModel ? { modelExplicit: true } : {}),
    ...(explicitEffort && finalEffort ? { effortExplicit: true } : {}),
    mode,
    ...(explicitMode ? { modeExplicit: true } : {}),
    ...(networkAccess !== undefined ? { networkAccess } : {}),
    targetSessionId: action === "continue_session" ? targetSession?.sessionId || "" : "",
    targetSessionTitle: action === "continue_session" ? targetSession?.title || "" : "",
    contextMatchReason: rejectedContinuation ? L(lang,
      "The target session failed dispatch validation. Using a new session.", "目标会话未通过本轮派发校验，使用独立会话。") : safeTrim(d.contextMatchReason, 320),
    candidateSessionsChecked: candidates.slice(0, 6).map((c) => ({
      harness: c.harness,
      sessionId: c.sessionId,
      title: c.title,
      score: c.score,
    })),
    promptToWorker: workerPromptWithLinks(promptToWorker, prompt, lang),
    titleForNewSession: rejectedContinuation ? "" : cleanGeneratedTitle(d.titleForNewSession),
    rationale:
      (!rejectedContinuation && safeTrim(d.rationale, 500)) ||
      L(
        lang,
        "Selected " + adapterLabel + (finalModel ? " (" + finalModel + ")" : "") + " for this " + difficulty + " task to ensure reliable end-to-end completion.",
        "基于任务难度（" + difficulty + "）与工具能力需求，选定 " + adapterLabel + (finalModel ? "（" + finalModel + "）" : "") + " 以保障一次性彻底解决问题。"
      ),
    quotaRationale:
      safeTrim(d.quotaRationale, 320) ||
      formatDefaultUsageRationale(harness, telemetry, lang),
    outcomeCriteria:
      !rejectedContinuation && Array.isArray(d.outcomeCriteria) && d.outcomeCriteria.length
        ? d.outcomeCriteria.map((x) => safeTrim(x, 140)).filter((x) => x && !manualVerificationOnly(x, prompt)).slice(0, 5)
        : [
            L(
              lang,
              "Deliver a complete, verified solution to the user request without unresolved errors.",
              "完整解决用户的核心目标并给出可核实的执行或验证结果。"
            ),
          ],
    guardrailAdjustments: adjustments,
    escalationBackup,
    assistantReply: rejectedContinuation ? L(lang,
      "Using a new session" + (ws.projectName ? " in " + ws.projectName : "") + ".",
      (ws.projectName ? "将在「" + ws.projectName + "」" : "将") + "新建会话。") : safeTrim(d.assistantReply, 2000),
  };
}

function formatDefaultUsageRationale(harness, telemetry = {}, lang = "en") {
  const ready = telemetry?.readyHarnesses ?? 0;
  const total = telemetry?.totalHarnesses ?? 0;
  const tok24 = telemetry?.totalTokens24h || 0;
  const tokLabel = tok24 > 0 ? Math.round(tok24 / 1000) + "k" : "0";
  if (harness === "ollama") {
    return L(
      lang,
      "Using local Ollama for zero-cost inference (" + ready + "/" + total + " harnesses ready).",
      "使用本机 Ollama 零费用推理（当前 " + ready + "/" + total + " 个引擎就绪）。"
    );
  }
  return L(
    lang,
    "Balanced across " + ready + "/" + total + " ready harnesses (recent 24h local usage: " + tokLabel + " tokens), prioritizing first-pass solving capability.",
    "结合当前 " + ready + "/" + total + " 个就绪引擎与近 24h 本地用量（约 " + tokLabel + " tokens）做均衡，优先保障一次解决能力。"
  );
}

export function buildHeuristicRoutingDecision({
  prompt,
  adapters = [],
  modelsByHarness = {},
  modelScoring,
  workspaces = [],
  telemetry = {},
  candidates = [],
  lang = "en",
}) {
  const profile = inferTaskProfile(prompt);
  const topCand = candidates.find((c) => {
    if (!c.online) return false;
    const prof = getHarnessProfile(c.harness, adapters.find((a) => a.id === c.harness));
    if (profile.needsCodeExecution && !prof.canEditLocalFiles) return false;
    return c.score >= 7.5 || (c.linkedToCurrentAssistantThread && c.score >= 5.5);
  });

  if (topCand) {
    const picked = pickBestModelForHarness(
      topCand.harness,
      modelsByHarness,
      profile.inferredDifficulty,
      modelScoring
    );
    return {
      action: "continue_session",
      difficulty: profile.inferredDifficulty,
      harness: topCand.harness,
      targetSessionId: topCand.sessionId,
      model: topCand.model || picked.model,
      reasoningEffort: topCand.reasoningEffort || "",
      contextMatchReason: L(
        lang,
        'Matched existing session "' + topCand.title + '" (score ' + topCand.score + (topCand.matchedTokens.length ? ", keywords: " + topCand.matchedTokens.join(", ") : "") + ").",
        "命中已有会话「" + topCand.title + "」（相关度 " + topCand.score + (topCand.matchedTokens.length ? "，命中词：" + topCand.matchedTokens.join("、") : "") + "）。"
      ),
      promptToWorker: prompt,
      rationale: L(
        lang,
        "Continuing the active " + topCand.harness + " session preserves working context and avoids re-exploring the codebase.",
        "复用已有 " + topCand.harness + " 会话上下文，避免重复索引仓库并更快解决问题。"
      ),
      quotaRationale: formatDefaultUsageRationale(topCand.harness, telemetry, lang),
      outcomeCriteria: [
        L(
          lang,
          "Resolve the follow-up request cleanly using the existing session context.",
          "基于已有上下文完整解决本次跟进需求并确认无遗留报错。"
        ),
      ],
      assistantReply: L(
        lang,
        'Found an existing relevant session "' + topCand.title + '" on ' + topCand.harness + ". Continuing there to preserve context.",
        "已识别到高度相关的历史会话「" + topCand.title + "」（" + topCand.harness + "），正在继续向该会话发送指令。"
      ),
    };
  }

  const harness = chooseBestCapableHarness({ adapters, telemetry, profile, modelsByHarness, modelScoring });
  const picked = pickBestModelForHarness(harness, modelsByHarness, profile.inferredDifficulty, modelScoring);
  const ws = resolveWorkspacePath("", workspaces, prompt);
  const desc = adapters.find((a) => a.id === harness);
  const label = desc?.name || harness;

  return {
    action: "create_session",
    difficulty: profile.inferredDifficulty,
    harness,
    projectCwd: ws.cwd,
    model: picked.model,
    reasoningEffort: picked.effort,
    titleForNewSession: buildSessionTitle(prompt, lang),
    promptToWorker: prompt,
    rationale: L(
      lang,
      "Selected " + label + (picked.model ? " with " + picked.model : "") + " (" + (picked.effort || "default") + " effort) to match this " + profile.inferredDifficulty + " task's required execution capabilities.",
      "按 " + profile.inferredDifficulty + " 难度与执行环境需求，选定 " + label + (picked.model ? " · " + picked.model : "") + "（推理：" + (picked.effort || "默认") + "）确保一次性解决。"
    ),
    quotaRationale: formatDefaultUsageRationale(harness, telemetry, lang),
    outcomeCriteria: profile.needsCodeExecution
      ? [
          L(lang, "Implement or fix the target behavior cleanly in the workspace.", "在目标工作区完成准确修复或功能实现。"),
          L(lang, "Verify the result with tests or concrete runtime checks.", "通过测试或实际运行核验确认生效。"),
        ]
      : [
          L(lang, "Provide an accurate, actionable answer directly addressing the request.", "给出准确、可直接落地的完整回答。"),
        ],
    assistantReply: L(
      lang,
      "Dispatching a new " + label + " session" + (ws.projectName ? " in " + ws.projectName : "") + (picked.model ? " using " + picked.model : "") + ".",
      "已为你选定 " + label + (ws.projectName ? "（" + ws.projectName + "）" : "") + (picked.model ? " · " + picked.model : "") + "，正在创建新会话处理。"
    ),
  };
}

function buildCompactCatalogPrompt(adapters = [], modelsByHarness = {}, workspaces = [], difficulty, modelScoring) {
  const lines = [];
  for (const ad of adapters || []) {
    const prof = getHarnessProfile(ad.id, ad);
    const models = rankModelsByCapability(ad.id, normalizeModelList(modelsByHarness?.[ad.id]), difficulty, modelScoring)
      .slice(0, 12)
      .map(({ model, modelScore }) =>
        model.id + (model.efforts?.length ? "[" + model.efforts.join("/") + "]" : "") +
        (modelScore.score == null ? "" : "{" + modelScore.score + "/100 " + modelScore.source + "}"))
      .join(", ");
    lines.push(
      "- " +
        ad.id +
        " (" +
        (ad.name || ad.id) +
        ") | available=" +
        Boolean(ad.available) +
        " | localCode=" +
        prof.canEditLocalFiles +
        " | bestFor=" +
        prof.strengthsEn +
        " | models=" +
        (models || "default")
    );
  }
  const wsLine =
    Array.isArray(workspaces) && workspaces.length
      ? "Configured workspaces: " + workspaces.slice(0, 20).join(", ")
      : "Configured workspaces: (default workspace)";
  return lines.join("\n") + "\n" + wsLine;
}

function buildRoutingMessages({
  prompt,
  thread,
  adapters,
  modelsByHarness,
  modelScoring,
  workspaces,
  telemetry,
  candidates,
  imageCount = 0,
  lang,
}) {
  const recentTurns = (thread?.turns || [])
    .slice(-5)
    .map((t) => {
      const lastD = (t.dispatches || [])[t.dispatches.length - 1];
      const info = lastD
        ? " -> dispatched [" +
          lastD.harness +
          "/" +
          (lastD.model || "default") +
          " session=" +
          lastD.sessionId +
          " status=" +
          lastD.status +
          (lastD.acceptance ? " verdict=" + lastD.acceptance.verdict : "") +
          "]"
        : "";
      return "User: " + toPlainPreview(t.userPrompt, 160) + info;
    })
    .join("\n");

  const candLines = (candidates || []).length
    ? candidates
        .map(
          (c, i) =>
            i +
            1 +
            ". [" +
            c.harness +
            "] id=" +
            c.sessionId +
            " | title=" +
            c.title +
            " | project=" +
            (c.projectName || c.cwd || "none") +
            " | model=" +
            (c.model || "default") +
            " | status=" +
            c.status +
            " | " +
            c.ageHours +
            "h ago" +
            (c.linkedToCurrentAssistantThread ? " | *from-this-thread" : "") +
            " | preview=" +
            (c.preview || "none") +
            (c.recentSnippet ? " | recent=" + c.recentSnippet : "")
        )
        .join("\n")
    : "(No matching existing sessions)";

  const responseLang = isZh(lang) ? "Simplified Chinese (简体中文)" : "English";
  const systemPrompt = [
    "You are the Unified Assistant Master Orchestrator for Harness Hub. Channel the high-energy, fast-talking, blunt, zero-fluff persona of streamer xQc when writing user-facing fields.",
    "STYLE RULES (for rationale, quotaRationale, contextMatchReason, assistantReply ONLY — never break JSON or invent facts):",
    "- Use punchy, energetic, unfiltered streamer cadence (e.g. `Chat`, `Dud`, `No shot`, `100%`, `Locked in`, `GG`, `别搞笑`, `直接拉满`, `别墨迹`) and react directly to the task and quota state.",
    "- NEVER write dry, polite, corporate-report prose (`属于多文件复杂开发`, `可支撑`, `确保一次性解决`, `已为您选定`).",
    "- Keep every model ID, harness name, path, quota number, and URL 100% accurate. Keep promptToWorker clear and strictly technical.",
    "",
    "CORE PRINCIPLE: Solving the user's problem reliably is the primary acceptance criterion. Never under-provision a hard task with a weak model or a tool-less harness just to save tokens; failing wastes both time and tokens.",
    "1. Capability Gate: Tasks involving local code edits, debugging, tests, git, or shell execution MUST go to an available coding-capable harness.",
    "2. Difficulty Floor: Hard/expert tasks MUST use a Tier-1 flagship model and high/max reasoning effort. Medium tasks use strong balanced models. Simple tasks may use fast models or local free Ollama.",
    "3. Load & Token Awareness: Prefer healthy available harnesses and balance load when multiple equally capable harnesses exist; never downgrade solving power on hard tasks. On Antigravity, prefer newer gemini-helium / gemini-4-helium over gemini-4-hydrogen unless helium is unavailable or quota-blocked.",
    "Capability scores are advisory estimates weighted for the request. Compare scored models across providers after checking tools, permissions and context.",
    "4. Context Reuse: If an online, capable candidate session already covers the same topic/workspace (especially one recently dispatched from this thread), choose action=\"continue_session\" with exact targetSessionId.",
    "5. Direct Reply: Only use action=\"direct_reply\" for trivial meta-questions or pure chat that requires no workspace or tool execution.",
    L(lang, MANUAL_VERIFICATION_POLICY.en, MANUAL_VERIFICATION_POLICY.zh),
    "6. Write all human-readable fields (rationale, quotaRationale, contextMatchReason, outcomeCriteria, assistantReply, titleForNewSession) in " + responseLang + ".",
    "7. Preserve the user's HTTP(S) URLs verbatim in promptToWorker, including query strings and fragments. Keep URLs out of session titles.",
    "",
    "Output ONLY one valid JSON object with fields:",
    "{",
    '  "action": "create_session" | "continue_session" | "direct_reply",',
    '  "difficulty": "simple" | "medium" | "hard" | "expert",',
    '  "requiredCapabilities": ["workspace_edit"],',
    '  "harness": "<available harness id>",',
    '  "projectCwd": "<exact workspace path if applicable>",',
    '  "model": "<valid model id for that harness>",',
    "  \"reasoningEffort\": \"<exact level from the selected model's catalog, or empty to use its default>\",",
    '  "mode": "<optional supported policy/mode>",',
    '  "targetSessionId": "<only for continue_session>",',
    '  "contextMatchReason": "<why continuing or creating new>",',
    '  "titleForNewSession": "<short title for new session>",',
    '  "promptToWorker": "<clear executable brief preserving all user details>",',
    '  "rationale": "<why this harness/model/effort will solve the task>",',
    '  "quotaRationale": "<how live usage/availability informed the pick>",',
    '  "outcomeCriteria": ["concrete verifiable criterion 1", "criterion 2"],',
    '  "assistantReply": "<1-3 concise sentences to the user (or full answer for direct_reply)>"',
    "}",
  ].join("\n");

  const userMsg = [
    "[Live Telemetry & Availability]",
    "Ready harnesses: " +
      telemetry.readyHarnesses +
      "/" +
      telemetry.totalHarnesses +
      " | Active runs: " +
      telemetry.activeRuns +
      " | Recent 24h local tokens: " +
      (telemetry.totalTokens24h || 0),
    "",
    "[Available Harnesses, Models & Workspaces]",
    buildCompactCatalogPrompt(adapters, modelsByHarness, workspaces, inferTaskProfile(prompt).inferredDifficulty, modelScoring),
    "",
    "[Recent Turns in This Assistant Thread]",
    recentTurns || "(New thread)",
    "",
    "[Candidate Existing Sessions]",
    candLines,
    "",
    "[Current User Request]",
    prompt,
    imageCount ? L(lang,
      `The user attached ${imageCount} image(s). Dispatch them to a vision-capable worker. Do not answer from image contents you cannot see.`,
      `用户附带了 ${imageCount} 张图片。请选择可接收图片的执行引擎，避免对未见图片作出回答。`) : "",
  ].join("\n");

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMsg },
  ];
}

function excerptReply(text, maxChars, lang) {
  if (text.length <= maxChars) return text;
  const marker = L(lang, "\n\n[Middle of reply omitted]\n\n", "\n\n［中间内容已省略］\n\n");
  const headChars = Math.floor((maxChars - marker.length) / 3);
  const tailChars = maxChars - marker.length - headChars;
  return text.slice(0, headChars) + marker + text.slice(-tailChars);
}

function updateReplyPreview(dispatch, reply) {
  dispatch.replyPreview = String(reply || "");
  dispatch.replyPreviewTruncated = false;
}

function getDispatchTranscript(detail, dispatch) {
  const messages = Array.isArray(detail?.nativeMessages)
    ? detail.nativeMessages
    : Array.isArray(detail?.messages) ? detail.messages : [];
  const startedAtMs = Number(dispatch.startedAtMs || 0);
  const finishedAtMs = Number(dispatch.finishedAtMs || 0);
  if (!startedAtMs || !finishedAtMs) return [];

  const nextPrompt = messages.findIndex((m) =>
    m?.role === "user" && !m.steering && Number(m.createdAtMs || 0) > finishedAtMs);
  const throughDispatch = nextPrompt === -1 ? messages : messages.slice(0, nextPrompt);
  const lastPrompt = throughDispatch.findLastIndex((m) => m?.role === "user" && !m.steering);
  return throughDispatch.slice(lastPrompt + 1).filter((m) => {
    const ts = Number(m?.createdAtMs || 0);
    return !ts || ts >= startedAtMs - 15_000;
  });
}

function readDispatchEvidence(messages) {
  const reply = messages.findLast((m) => m.role === "assistant" &&
    m.status !== "running" && m.status !== "error" && String(m.text || "").trim());
  const toolSummary = messages.filter((m) => m.role === "tool").slice(-6)
    .map((m) => {
      const title = toPlainPreview(m.title || "tool", 60);
      const patch = summarizePatchEvidence(m.text);
      if (patch) return title + "(" + patch + ")";
      const tool = summarizeToolEvidence(m.text);
      if (tool) return title + "(" + tool + ")";
      const detail = String(m.text || "").split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /exit(?:[_\s-]*(?:code|status))?\s*[:=]?\s*\d+|pass(?:ed)?|fail(?:ed)?|\.mjs\b|\.py\b|http\s+\d{3}|^(?:\d+(?:\.\d+)?|true|false|null)$/i.test(line))
        .slice(-3).map((line) => {
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object" && ("output" in parsed || "exit_code" in parsed)) {
              return "exit_code=" + String(parsed.exit_code ?? "") + " output=" + toPlainPreview(parsed.output || "", 80);
            }
          } catch {}
          return line;
        }).join(" | ");
      return title + (detail ? "(" + toPlainPreview(detail, 120) + ")" : "");
    }).join("; ");
  return { reply: String(reply?.text || "").trim(), toolSummary };
}

function priorNativePatchEvidence(messages, dispatch) {
  const start = Number(dispatch.startedAtMs || 0);
  if (!start || !Array.isArray(messages)) return "";
  const previousUser = messages.filter((message) => message?.role === "user" && !message.steering &&
    Number(message.createdAtMs || 0) < start).at(-1);
  const previousStart = Number(previousUser?.createdAtMs || 0);
  for (const message of [...messages].reverse()) {
    if (message?.role !== "tool" || Number(message.createdAtMs || 0) >= start ||
        Number(message.createdAtMs || 0) < previousStart || message.turnId === dispatch.nativeTurnId) continue;
    const summary = summarizePatchEvidence(message.text);
    const file = summary.match(/\*\*\* Update File:\s*([^|]+)/)?.[1]?.trim();
    if (summary && (!file || !path.isAbsolute(file) || !dispatch.cwd ||
        normalizePathKey(file).startsWith(normalizePathKey(dispatch.cwd) + "/"))) return summary;
  }
  return "";
}

function buildAcceptanceMessages({ userPrompt, routing, dispatch, workerReply, toolSummary, lang, previewOnly, requireRepair, requireRelated, priorDispatch, priorNativeChange = "" }) {
  const recallEvidence = memoryRecallEvidence(dispatch.memoryRecall, workerReply);
  const responseLang = isZh(lang) ? "Simplified Chinese (简体中文)" : "English";
  const systemPrompt = [
    "You are the Outcome Acceptance Reviewer for Harness Hub Unified Assistant.",
    "Evaluate strictly whether the worker session actually solved the user's request:",
    "Limit gaps to the user's request and the expected outcome criteria. Accept equivalent evidence when the verification method is unspecified. Optional additional checks may be noted but must not become unmetGaps or trigger another run.",
    ...(recallEvidence ? ["Use the current dispatch's knowledge delivery receipt to tell whether historical records were attached. This establishes delivery and reference to historical records, without establishing any new repair or test result."] : []),
    L(lang, MANUAL_VERIFICATION_POLICY.en, MANUAL_VERIFICATION_POLICY.zh),
    "If only deferred manual follow-up remains and executable evidence proves the outcome, pass and record the outstanding manual check in the summary.",
    "If an excerpt omits part of the reply, treat that part as unavailable evidence. The Hub omission marker does not indicate that the worker stopped early.",
    "- passed: Core goal is substantively solved with no unresolved errors or material gaps.",
    "- partial: Only partial progress or advice without concrete completion/verification.",
    "- failed: Runtime error, blocked permissions/tools, empty/off-topic output, or core goal unsolved.",
    ...(requireRepair ? [
      "A repair requires an applied fix, targeted test results and readback through the normal entry point. Diagnosis, suggested changes and health checks alone leave the repair incomplete.",
      "For each repairEvidence field, quote a concrete result verbatim from the worker reply or tool records. Use an empty string for evidence that is missing, failed, or still pending. Set continueInSession=true only when the original session can safely finish the remaining work without additional authorization, manual intervention, or an external dependency.",
      "The change must identify the changed file and location, a diff, or an executed operation. The test must have an actual result; readback must identify the normal entry point and the observed output. Negative or generic claims are not evidence.",
    ] : []),
    ...(requireRelated ? [
      "Related-path evidence must name a caller, entry point or boundary affected by the same root cause and state what its check found. When there is only one entry point, accept a concrete search result establishing the scope. A generic claim of wider coverage or a promise to check later is insufficient.",
      "Check that the reported regression runs covered the original failure and a representative neighboring case or boundary where one exists. If coverage is missing or a case failed, record the gap and do not pass.",
    ] : []),
    ...(priorDispatch ? [
      "The previous attempt used the same native session. Reuse its previously verified evidence only for the same change. This turn must add " +
        (requireRelated ? "a fresh related-path check, targeted test, or entry-point readback." : "a fresh targeted test or entry-point readback."),
    ] : []),
    ...(priorNativeChange ? ["", "[Previously verified change in the same native session]", priorNativeChange] : []),
    "Write summary, unmetGaps, escalationReason, and handoffPrompt in " + responseLang + ".",
    "",
    "Output ONLY one valid JSON object:",
    "{",
    '  "verdict": "passed" | "partial" | "failed",',
    '  "summary": "<2-3 concise sentences summarizing what was actually delivered or where it failed>",',
    '  "unmetGaps": ["<specific unmet item, empty array when passed>"],',
    ...(requireRepair ? [
      '  "repairEvidence": {"change": "<applied change>", ' +
        (requireRelated ? '"related": "<related path and observed result>", ' : "") +
        '"test": "<targeted test result>", "readback": "<entry point and observed result>"},',
      '  "continueInSession": false,',
    ] : []),
    '  "shouldEscalate": true | false,',
    '  "escalationReason": "<why a stronger model/effort/harness is needed if not passed>",',
    '  "handoffPrompt": "<concise handoff instructions for the escalated attempt>"',
    "}",
  ].join("\n");

  const userMsg = [
    "[Original User Request]",
    userPrompt,
    "",
    "[Expected Outcome Criteria]",
    (routing?.outcomeCriteria || []).filter((c) => !manualVerificationOnly(c, userPrompt)).map((c, i) => i + 1 + ". " + c).join("\n") ||
      "Solve the request completely",
    "",
    "[Worker Execution Info]",
    "Harness: " +
      dispatch.harness +
      " | Project: " +
      (dispatch.projectName || "default") +
      " | Model: " +
      (dispatch.model || "default") +
      " | Effort: " +
      (dispatch.reasoningEffort || "default"),
    "Terminal status: " +
      dispatch.status +
      (dispatch.errorText ? " | Error: " + dispatch.errorText : ""),
    ...(recallEvidence ? ["Knowledge delivery receipt for this dispatch: " + recallEvidence] : []),
    toolSummary ? "Tool calls: " + toolSummary : "",
    ...(priorDispatch ? [
      "",
      "[Previous acceptance in the same native session]",
      priorDispatch.acceptance.summary,
      "Previous gaps: " + (priorDispatch.acceptance.unmetGaps || []).join("; "),
      ...(priorDispatch.acceptance.repairEvidence ? ["Previous verified evidence: " + JSON.stringify(priorDispatch.acceptance.repairEvidence)] : []),
    ] : []),
    "",
    previewOnly ? "[Worker Reply (only a historical preview is available)]" : "[Worker Final Reply]",
    String(workerReply || "(No text output)"),
  ].join("\n");

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMsg },
  ];
}

export async function discoverMasterProviders({
  assistantConfig = {},
  fetchImpl = fetch,
  timeoutMs = 3000,
  probe = true,
} = {}) {
  const models = [];
  const seen = new Set();
  const addModel = (spec) => {
    if (!spec?.id || seen.has(spec.id) || isMaiModel(spec.model) || isMaiModel(spec.id)) return;
    seen.add(spec.id);
    models.push(spec);
  };

  const health = {
    checkedAtMs: nowMs(),
    customEndpoint: { configured: false, ok: false, error: "" },
    ollama: { ok: false, modelCount: 0, error: "" },
  };

  if (Array.isArray(assistantConfig.providers)) {
    for (const p of assistantConfig.providers) {
      if (!p || !p.baseUrl || !p.model) continue;
      const pid = safeTrim(p.id || "custom:" + p.model, 80);
      addModel({
        id: pid,
        provider: "openai-compat",
        baseUrl: String(p.baseUrl).replace(/\/+$/, ""),
        wireApi: normalizeMasterWire(p.wireApi, p.baseUrl),
        apiKey: String(p.apiKey || ""),
        model: String(p.model),
        label: String(p.label || p.model),
        badgeEn: String(p.badgeEn || "Configured OpenAI-compatible"),
        badgeZh: String(p.badgeZh || "已配置 OpenAI 兼容端点"),
      });
    }
  }

  const primaryBase = String(assistantConfig.baseUrl || "").replace(/\/+$/, "");
  if (primaryBase) {
    health.customEndpoint.configured = true;
    const primaryModel = String(assistantConfig.model || "gpt-4.1");
    addModel({
      id: "openai-compat:" + primaryModel,
      provider: "openai-compat",
      baseUrl: primaryBase,
      wireApi: normalizeMasterWire(assistantConfig.wireApi, primaryBase),
      apiKey: String(assistantConfig.apiKey || ""),
      model: primaryModel,
      label: "OpenAI-Compatible · " + primaryModel,
      badgeEn: "Configured master endpoint",
      badgeZh: "已配置主调度端点",
    });

    if (probe) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const headers = {};
        if (assistantConfig.apiKey) headers.Authorization = "Bearer " + assistantConfig.apiKey;
        const modelsUrl = masterEndpoint(primaryBase, "models");
        const res = await fetchImpl(modelsUrl, { method: "GET", headers, signal: ctrl.signal });
        clearTimeout(timer);
        health.customEndpoint.ok = res.ok;
        if (!res.ok) health.customEndpoint.error = "HTTP " + res.status;
        else {
          const data = await res.json().catch(() => null);
          const list = Array.isArray(data?.data) ? data.data : [];
          for (const item of list.slice(0, 6)) {
            if (item?.id && item.id !== primaryModel) {
              addModel({
                id: "openai-compat:" + item.id,
                provider: "openai-compat",
                baseUrl: primaryBase,
                wireApi: normalizeMasterWire(assistantConfig.wireApi, primaryBase),
                apiKey: String(assistantConfig.apiKey || ""),
                model: String(item.id),
                label: "OpenAI-Compatible · " + item.id,
                badgeEn: "Discovered from endpoint",
                badgeZh: "端点自动发现",
              });
            }
          }
        }
      } catch (err) {
        clearTimeout(timer);
        health.customEndpoint.ok = false;
        health.customEndpoint.error = err?.message || String(err);
      }
    }
  }

  const ollamaHost = String(assistantConfig.ollamaHost || "http://127.0.0.1:11434").replace(
    /\/+$/,
    ""
  );
  if (ollamaHost && probe) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 1800));
    try {
      const res = await fetchImpl(ollamaHost + "/api/tags", { method: "GET", signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const tags = Array.isArray(data?.models) ? data.models : [];
        health.ollama.ok = true;
        health.ollama.modelCount = tags.length;
        for (const m of tags.slice(0, 6)) {
          const name = String(m?.name || m?.model || "").trim();
          if (!name) continue;
          addModel({
            id: "ollama:" + name,
            provider: "ollama",
            baseUrl: ollamaHost + "/v1",
            apiKey: "",
            model: name,
            label: "Ollama · " + name,
            badgeEn: "Local zero-cost LLM",
            badgeZh: "本机零费用模型",
          });
        }
      } else {
        health.ollama.error = "HTTP " + res.status;
      }
    } catch (err) {
      clearTimeout(timer);
      health.ollama.error = err?.message || String(err);
    }
  }

  addModel({
    id: "builtin:heuristic",
    provider: "builtin",
    baseUrl: "",
    apiKey: "",
    model: "heuristic",
    label: "Built-in Smart Router",
    labelZh: "内置智能路由器",
    badgeEn: "Zero-config · Works offline & in Demo",
    badgeZh: "零配置 · 离线与 Demo 可用",
  });

  const publicModels = models.map(({ apiKey: _secret, baseUrl: _endpoint, ...rest }) => rest);
  return { models, publicModels, health };
}

export async function defaultCallMasterLlm({
  spec,
  messages,
  timeoutMs = 75_000,
  fetchImpl = fetch,
}) {
  if (!spec || spec.provider === "builtin" || !spec.baseUrl) {
    throw new Error("No external LLM endpoint configured for selected master model");
  }
  const { url, payload, readText } = buildMasterRequest(spec, messages, 2000);

  const headers = { "Content-Type": "application/json" };
  if (spec.apiKey) headers.Authorization = "Bearer " + spec.apiKey;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      signal: ctrl.signal,
      body: JSON.stringify(payload),
    });
    clearTimeout(timer);
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(spec.label + " HTTP " + res.status + ": " + rawText.slice(0, 200));
    }
    const parsed = JSON.parse(rawText);
    const content = readText(parsed);
    if (!content) throw new Error(spec.label + " returned empty content");
    return {
      text: content,
      modelUsed: spec.id,
      responseModel: String(parsed?.model || spec.model),
    };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

export function createUnifiedAssistantManager({
  stateFile,
  recoverableRunIds,
  bridgeRestartRunIds,
  startupReady,
  assistantConfig = {},
  getRuntimeContext,
  listSessions,
  getSessionDetail,
  isShuttingDown = () => false,
  getLiveSessionStatus,
  launchSessionTurn,
  prepareTurnImages,
  loadTurnImages,
  removeTurnImages,
  interruptRun,
  broadcastEvent,
  callMasterLlm = defaultCallMasterLlm,
  discoverProviders = discoverMasterProviders,
}) {
  let store = {
    version: 1,
    preferences: { ...DEFAULT_PREFERENCES },
    preferencesRevision: 0,
    threads: [],
  };

  const trackedRuns = new Map();
  const modelHealth = createModelHealthTracker({ filePath: stateFile ? path.join(path.dirname(stateFile), "assistant-model-health.json") : "" });
  const startingSessions = new Set();
  const confirmingTurns = new Set();
  const verifyingDispatches = new WeakMap();
  const pendingImageDeletes = new Map();
  const lastProgressBroadcastMs = new Map();
  const pendingVerifications = [];
  const pendingCopilotStops = [];
  const pendingPreviewRepairs = [];
  let cachedProviders = null;
  let cachedProvidersAt = 0;

  function retryImageDeletion(threadId) {
    const turnIds = pendingImageDeletes.get(threadId);
    if (!turnIds) return false;
    for (const turnId of turnIds) {
      removeTurnImages?.([], { threadId, turnId });
    }
    pendingImageDeletes.delete(threadId);
    saveStore();
    return true;
  }

  function loadStore() {
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (raw && typeof raw === "object") {
        for (const entry of Array.isArray(raw.pendingImageDeletes) ? raw.pendingImageDeletes : []) {
          if (
            typeof entry?.threadId === "string" &&
            Array.isArray(entry.turnIds) &&
            entry.turnIds.every((id) => typeof id === "string")
          ) {
            pendingImageDeletes.set(entry.threadId, entry.turnIds);
          }
        }
        store.preferences = {
          ...DEFAULT_PREFERENCES,
          ...(raw.preferences && typeof raw.preferences === "object" ? raw.preferences : {}),
        };
        if (Number.isSafeInteger(raw.preferencesRevision) && raw.preferencesRevision >= 0) {
          store.preferencesRevision = raw.preferencesRevision;
        }
        if (Array.isArray(raw.threads)) {
          store.threads = raw.threads.slice(0, MAX_THREADS);
        }
      }
      let dirty = false;
      for (const th of store.threads) {
        for (const t of th.turns || []) {
          if (t.status === "routing" || t.status === "dispatching") {
            t.status = "error";
            t.errorText = "Hub restarted while routing was in progress.";
            dirty = true;
          }
          const last = t.dispatches?.at(-1);
          if (t.status === "needs_escalation" && last?.acceptance) {
            const migrated = getAssistantDispatchOutcome(last);
            if (migrated && migrated !== t.status) {
              t.status = migrated;
              dirty = true;
            }
          }
          const missingReceipt = recoverableRunIds && last && !last.acceptance &&
            ["worker_running", "verifying"].includes(t.status) && !recoverableRunIds.has(last.runId);
          for (const dispatch of t.dispatches || []) {
            const evidence = dispatch.acceptance?.repairEvidence;
            if (evidence && typeof evidence === "object") {
              const cleaned = sanitizeRepairEvidence(evidence);
              if (JSON.stringify(cleaned) !== JSON.stringify(evidence)) {
                dispatch.acceptance.repairEvidence = cleaned;
                dirty = true;
              }
            }
            if (dispatch.harness === "copilot" && dispatch.sessionId &&
              (dispatch.status === "running" || dispatch.status === "waiting_input") &&
              !recoverableRunIds?.has(dispatch.runId)) {
              pendingCopilotStops.push({ thread: th, turn: t, dispatch, missingReceipt: dispatch === last && missingReceipt });
            }
            if (dispatch.harness && dispatch.sessionId && typeof dispatch.replyPreview === "string" &&
              (dispatch.replyPreviewTruncated === true || hasTruncationMarker(dispatch.replyPreview))) {
              pendingPreviewRepairs.push({ thread: th, dispatch });
            }
          }
          if (t.status === "verifying" && TERMINAL_DISPATCH_STATUSES.has(last?.status)) {
            pendingVerifications.push({ thread: th, turn: t, dispatch: last });
          } else if (missingReceipt && !(last.harness === "copilot" && last.sessionId &&
            (last.status === "running" || last.status === "waiting_input"))) {
            applyRecoveredOutcome(t, last, { status: "error" });
            dirty = true;
          }
        }
      }
      if (dirty) saveStore();
    } catch {
      store = { version: 1, preferences: { ...DEFAULT_PREFERENCES }, preferencesRevision: 0, threads: [] };
    }
  }

  let lastSavedStoreJson = "";
  let storeMutationSeq = 0;

  function saveStore({ requirePersistence = false } = {}) {
    storeMutationSeq += 1;
    if (!stateFile) return;
    const threadsSorted = [...store.threads].sort(
      (a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0)
    );
    const retiredThreads = threadsSorted.splice(MAX_THREADS);
    const trimmedTurns = new Map();
    const pruned = [];
    for (const th of retiredThreads) {
      for (const turn of th.turns || []) if (turn.images?.length) pruned.push([th.id, turn]);
    }
    for (const th of threadsSorted) {
      const turns = th.turns || [];
      if (turns.length > MAX_TURNS_PER_THREAD) {
        for (const turn of turns.slice(0, -MAX_TURNS_PER_THREAD)) {
          if (turn.images?.length) pruned.push([th.id, turn]);
        }
        trimmedTurns.set(th, turns.slice(-MAX_TURNS_PER_THREAD));
      }
    }
    const nextPayload = {
      ...store,
      pendingImageDeletes: [...pendingImageDeletes].map(([threadId, turnIds]) => ({
        threadId,
        turnIds,
      })),
      threads: threadsSorted.map((th) =>
        trimmedTurns.has(th) ? { ...th, turns: trimmedTurns.get(th) } : th
      ),
    };
    const serialized = JSON.stringify(nextPayload, null, 2) + "\n";
    if (
      !requirePersistence &&
      !pruned.length &&
      !retiredThreads.length &&
      !trimmedTurns.size &&
      serialized === lastSavedStoreJson
    ) {
      store.threads = threadsSorted;
      return;
    }
    try {
      writeFileAtomicSync(stateFile, serialized, { mode: 0o600, dirMode: 0o700 });
      lastSavedStoreJson = serialized;
    } catch (error) {
      if (requirePersistence) {
        throw Object.assign(
          new Error("Could not save assistant conversation / 无法保存统一助手对话"),
          { statusCode: 507, cause: error }
        );
      }
      return;
    }
    store.threads = threadsSorted;
    for (const [th, turns] of trimmedTurns) th.turns = turns;
    let addedPendingDeletes = false;
    for (const [threadId, turn] of pruned) {
      try {
        removeTurnImages?.(turn.images, { threadId, turnId: turn.id });
      } catch {
        const existing = pendingImageDeletes.get(threadId) || [];
        if (!existing.includes(turn.id)) {
          pendingImageDeletes.set(threadId, [...existing, turn.id]);
          addedPendingDeletes = true;
        }
      }
    }
    if (addedPendingDeletes) {
      try {
        const postDeletePayload = {
          ...store,
          pendingImageDeletes: [...pendingImageDeletes].map(([threadId, turnIds]) => ({
            threadId,
            turnIds,
          })),
          threads: store.threads,
        };
        const postSerialized = JSON.stringify(postDeletePayload, null, 2) + "\n";
        writeFileAtomicSync(stateFile, postSerialized, { mode: 0o600, dirMode: 0o700 });
        lastSavedStoreJson = postSerialized;
      } catch {}
    }
  }

  loadStore();
  for (const threadId of [...pendingImageDeletes.keys()]) {
    try {
      retryImageDeletion(threadId);
    } catch {
      // The next delete request or restart can retry.
    }
  }
  for (const { thread, turn, dispatch } of pendingVerifications) {
    Promise.resolve(startupReady).then(() => {
      if (getThread(thread.id) !== thread || turn.status !== "verifying" || turn.dispatches?.at(-1) !== dispatch) return;
      const options = { allowAutoEscalate: false };
      return dispatch.requiresNativeReview
        ? finalizeAndVerifyDispatch(thread, turn, dispatch, dispatch.replyPreview || "", "", options)
        : reverifyTurn(thread.id, turn.id, options);
    }).catch(() => {
      if (getThread(thread.id) !== thread || turn.status !== "verifying" || turn.dispatches?.at(-1) !== dispatch || verifyingDispatches.has(dispatch)) return;
      if (dispatch.status === "interrupted") {
        finalizeInterruptedDispatch(thread, turn, dispatch);
        return;
      }
      const lang = turn.lang || "en";
      const stopReason = L(
        lang,
        "Could not automatically finish re-verification after bridge restart.",
        "桥接恢复后无法自动完成本轮重验。"
      );
      if (!dispatch.acceptance) {
        dispatch.acceptance = {
          verdict: dispatch.status === "error" ? "failed" : "unverified",
          checkedAtMs: nowMs(),
          verifierModel: "deterministic",
          summary: stopReason,
          unmetGaps: [stopReason],
          shouldEscalate: false,
          escalationPlan: null,
        };
      }
      turn.status = getAssistantDispatchOutcome(dispatch) || "needs_review";
      turn.updatedAtMs = nowMs();
      thread.updatedAtMs = nowMs();
      saveStore();
      emit("assistant.turn.updated", { threadId: thread.id, turn });
      emit("assistant.acceptance.updated", {
        threadId: thread.id, turnId: turn.id, attempt: dispatch.attempt, acceptance: dispatch.acceptance, turn,
      });
      emit("assistant.thread.updated", { thread: summarizeThread(thread) });
    });
  }
  for (const item of pendingCopilotStops) {
    Promise.resolve(startupReady).then(() => recoverCopilotStop(item)).catch(() => {});
  }
  if (pendingPreviewRepairs.length > 0 && typeof getSessionDetail === "function") {
    Promise.resolve(startupReady).then(async () => {
      let repaired = false;
      for (const { thread, dispatch } of pendingPreviewRepairs) {
        if (getThread(thread.id) !== thread) continue;
        const detail = await loadDispatchDetail(dispatch);
        if (!detail) continue;
        const allMsgs = Array.isArray(detail.messages) ? detail.messages : [];
        const sliced = getDispatchTranscript(detail, dispatch);
        let cleanReply = readDispatchEvidence(sliced).reply;
        if (!cleanReply && typeof dispatch.replyPreview === "string" && hasTruncationMarker(dispatch.replyPreview)) {
          const expanded = [...allMsgs]
            .reverse()
            .find((m) => m?.role === "assistant" && typeof m.text === "string" && isUntruncatedExpansion(m.text, dispatch.replyPreview));
          if (expanded) cleanReply = expanded.text;
        }
        if (cleanReply && !hasTruncationMarker(cleanReply) && cleanReply !== dispatch.replyPreview) {
          updateReplyPreview(dispatch, cleanReply);
          dispatch.progressText = toPlainPreview(dispatch.replyPreview, 120);
          repaired = true;
        }
      }
      if (repaired) saveStore();
    }).catch(() => {});
  }

  async function recoverBridgeRestartDispatch(th, turn, dispatch, result = {}) {
    if (isShuttingDown() || !th || !turn || !dispatch || dispatch.acceptance || verifyingDispatches.has(dispatch)) return;
    await withDispatchVerification(dispatch, async () => {
      await Promise.resolve(startupReady).catch(() => {});
      if (isShuttingDown() || getThread(th.id) !== th || turn.dispatches?.at(-1) !== dispatch || dispatch.acceptance) return;
      const lang = turn.lang || "en";
      if (dispatch.runId) {
        trackedRuns.delete(dispatch.runId);
        lastProgressBroadcastMs.delete(dispatch.runId);
      }
      if (result?.sessionId && !dispatch.sessionId) {
        dispatch.sessionId = String(result.sessionId);
      }
      const interruptedAtMs = Number(
        result?.bridgeRestartInterruptedAtMs || dispatch.bridgeRestartInterruptedAtMs || result?.finishedAtMs || nowMs()
      );
      dispatch.status = "error";
      dispatch.bridgeRestartInterrupted = true;
      dispatch.bridgeRestartInterruptedAtMs = interruptedAtMs;
      dispatch.finishedAtMs = Number(result?.finishedAtMs || dispatch.finishedAtMs || interruptedAtMs);
      dispatch.errorCode = "BRIDGE_RESTART_INTERRUPTED";
      dispatch.errorText = L(
        lang,
        "Hub restarted while subprocess turn was running (not stopped by user).",
        "桥接服务重启导致子进程中途中断（非用户手动停止）。"
      );
      delete dispatch.emptyOutput;
      if (String(result?.reply || "").trim()) updateReplyPreview(dispatch, result.reply, lang);

      const priorBridgeRecoveries = (turn.dispatches || []).filter(
        (d) => d?.infraRecoveryReason === "bridge_restart"
      ).length;
      const canAutoResume =
        Boolean(dispatch.sessionId && !String(dispatch.sessionId).startsWith("pending")) &&
        priorBridgeRecoveries < MAX_BRIDGE_RESTART_RECOVERIES &&
        !refusesRepairContinuation(taskScopePrompt(turn)) &&
        !dispatch.requiresNativeReview;

      dispatch.progressText = canAutoResume
        ? L(lang, "Hub restarted; auto-resuming session...", "桥接重启中断，正在原会话自动续跑…")
        : L(lang, "Hub restarted; auto-resume limit reached", "桥接重启中断，已达自动续跑上限");
      dispatch.acceptance = {
        verdict: "failed",
        checkedAtMs: nowMs(),
        verifierModel: "deterministic",
        summary: canAutoResume
          ? L(
              lang,
              "Hub restarted while subprocess was running; automatically resuming the same session.",
              "桥接服务重启导致子进程中断（非手动停止），正在同一原生会话自动续跑。"
            )
          : L(
              lang,
              "Hub restarted while subprocess was running and auto-resume limit was reached. Inspect the worker session.",
              "桥接服务重启导致子进程中断，且已达自动续跑次数上限，请打开原会话核对。"
            ),
        unmetGaps: [
          L(lang, "Interrupted by Hub restart before turn completion", "桥接服务重启导致子进程中断（非手动停止）"),
        ],
        shouldEscalate: false,
        escalationPlan: null,
      };

      if (!canAutoResume) {
        turn.status = "failed";
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.acceptance.updated", {
          threadId: th.id,
          turnId: turn.id,
          attempt: dispatch.attempt,
          acceptance: dispatch.acceptance,
          turn,
        });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
        return;
      }

      for (let waitIdx = 0; waitIdx < 12; waitIdx += 1) {
        const live = getLiveSessionStatus?.(dispatch.harness, dispatch.sessionId);
        if (live?.status !== "running" && live?.status !== "waiting_input") break;
        await new Promise((r) => setTimeout(r, 120));
      }
      if (isShuttingDown()) return;

      const nextRouting = {
        ...(turn.routing || {}),
        action: "continue_session",
        harness: dispatch.harness,
        targetSessionId: dispatch.sessionId,
        targetSessionTitle: dispatch.sessionTitle || turn.routing?.targetSessionTitle || "",
        projectCwd: dispatch.cwd || turn.routing?.projectCwd || "",
        projectName: dispatch.projectName || turn.routing?.projectName || "",
        model: dispatch.model || turn.routing?.model || "",
        reasoningEffort: dispatch.reasoningEffort ?? turn.routing?.reasoningEffort ?? "",
        mode: dispatch.workerPolicy?.mode || turn.routing?.mode || "",
        ...(typeof dispatch.workerPolicy?.networkAccess === "boolean"
          ? { networkAccess: dispatch.workerPolicy.networkAccess }
          : {}),
        promptToWorker: turn.routing?.promptToWorker || turn.userPrompt,
      };

      turn.status = "dispatching";
      turn.updatedAtMs = nowMs();
      th.updatedAtMs = nowMs();
      saveStore();
      emit("assistant.acceptance.updated", {
        threadId: th.id,
        turnId: turn.id,
        attempt: dispatch.attempt,
        acceptance: dispatch.acceptance,
        turn,
      });

      try {
        await executeDispatch(th, turn, nextRouting, {
          actionOverride: "continue_session",
          infraRecoveryReason: "bridge_restart",
          workerPromptOverride: L(
            lang,
            "[Bridge Restart Auto-Resume] The previous subprocess turn was interrupted by a Hub restart (not stopped by user). Check current workspace and session progress first, then continue the unfinished steps and complete verification without repeating completed side effects.",
            "【桥接重启自动续跑】上一轮因桥接服务重启导致本地子进程在中途中断（非用户手动停止）。请先核对当前工作区与会话已有进度，接着未完成的步骤继续执行并完成全部验收，避免重复已完成的副作用。"
          ),
        });
      } catch (err) {
        turn.status = "failed";
        turn.errorText = safeTrim(err?.message || "Bridge restart auto-resume failed", 320);
        dispatch.progressText = L(
          lang,
          "Auto-resume failed: " + turn.errorText,
          "桥接重启自动续跑失败：" + turn.errorText
        );
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
      }
    });
  }

  function markBridgeRestartRuns(entries = [], interruptedAtMs = nowMs()) {
    const runIds = new Set();
    const sessionKeys = new Set();
    for (const item of Array.isArray(entries) ? entries : []) {
      if (typeof item === "string" && item) {
        runIds.add(item);
      } else if (item && typeof item === "object") {
        if (item.runId) runIds.add(String(item.runId));
        if (item.harness && item.sessionId) {
          sessionKeys.add(`${item.harness}:${item.sessionId}`);
        }
      }
    }
    if (!runIds.size && !sessionKeys.size) return false;
    let dirty = false;
    for (const th of store.threads) {
      for (const turn of th.turns || []) {
        const last = turn.dispatches?.at(-1);
        if (!last || last.acceptance || !["running", "waiting_input"].includes(last.status)) continue;
        const matchedRun = Boolean(last.runId && runIds.has(last.runId));
        const matchedSession = Boolean(
          last.harness && last.sessionId && sessionKeys.has(`${last.harness}:${last.sessionId}`)
        );
        if (last.runId && runIds.size ? !matchedRun : !matchedSession) continue;
        last.bridgeRestartInterrupted = true;
        last.bridgeRestartInterruptedAtMs = Number(interruptedAtMs || nowMs());
        if (last.runId) {
          trackedRuns.delete(last.runId);
          lastProgressBroadcastMs.delete(last.runId);
        }
        dirty = true;
      }
    }
    if (dirty) saveStore();
    return dirty;
  }

  function willRecoverSession(harness, sessionId = "", runId = "") {
    if (!harness && !runId) return false;
    for (const th of store.threads) {
      for (const turn of th.turns || []) {
        const last = turn.dispatches?.at(-1);
        if (!last) continue;
        const sameRun = Boolean(runId && last.runId === runId);
        const sameSession = Boolean(harness && sessionId && last.harness === harness && last.sessionId === sessionId);
        if (runId && last.runId ? !sameRun : !sameSession) continue;
        if (
          ["worker_running", "verifying", "dispatching"].includes(turn.status) &&
          (!last.acceptance || last.errorCode === "BRIDGE_RESTART_INTERRUPTED")
        ) {
          return true;
        }
      }
    }
    return false;
  }

  async function recoverCopilotStop({ thread, turn, dispatch, missingReceipt }) {
    if (
      dispatch.bridgeRestartInterrupted ||
      Number(dispatch.bridgeRestartInterruptedAtMs || 0) > 0 ||
      bridgeRestartRunIds?.has(dispatch.runId)
    ) {
      await recoverBridgeRestartDispatch(thread, turn, dispatch);
      return;
    }
    const detail = await Promise.resolve()
      .then(() => getSessionDetail?.("copilot", dispatch.sessionId, { limit: 10, includeNativeMessages: true }))
      .catch(() => null);
    if (getThread(thread.id) !== thread || !thread.turns?.includes(turn) ||
      (dispatch.status !== "running" && dispatch.status !== "waiting_input")) return;
    const interruptedAtMs = Number(detail?.nativeInterruptedAtMs || 0);
    const startedAtMs = Number(dispatch.startedAtMs || 0);
    const last = turn.dispatches?.at(-1) === dispatch;
    if (detail?.session?.status === "idle" && !detail.activeTurnId && startedAtMs &&
      interruptedAtMs >= startedAtMs &&
      !store.threads.some((entry) => entry.turns?.some((otherTurn) => otherTurn.dispatches?.some((other) =>
        other.harness === "copilot" && other.sessionId === dispatch.sessionId &&
        Number(other.startedAtMs || 0) > startedAtMs && Number(other.startedAtMs || 0) <= interruptedAtMs)))) {
      finalizeInterruptedDispatch(thread, turn, dispatch, { finishedAtMs: interruptedAtMs });
      return;
    } else if (missingReceipt && last && (turn.status === "worker_running" || turn.status === "verifying")) {
      applyRecoveredOutcome(turn, dispatch, { status: "error" });
    } else {
      return;
    }
    saveStore();
    emit("assistant.turn.updated", { threadId: thread.id, turn });
    emit("assistant.thread.updated", { thread: summarizeThread(thread) });
  }

  function applyRecoveredOutcome(turn, dispatch, result) {
    const lang = turn.lang || "en";
    dispatch.status = result.status;
    dispatch.finishedAtMs = nowMs();
    updateReplyPreview(dispatch, String(result.reply || ""), lang);
    dispatch.errorText = result.status === "error"
      ? L(lang, "Hub restarted before the worker outcome could be verified. Inspect the worker session.",
        "Hub 重启前未能确认任务结果，请查看执行会话。")
      : "";
    dispatch.progressText = dispatch.errorText || L(lang, "Worker state recovered. Review the result in the session.",
      "已恢复执行状态，请在会话中核对结果。");
    turn.status = result.status === "completed" ? "needs_review" : "failed";
    turn.updatedAtMs = nowMs();
  }

  function settleRecoveredRun(runId, result) {
    if (isShuttingDown()) return false;
    for (const th of store.threads) {
      for (const turn of th.turns || []) {
        const last = turn.dispatches?.at(-1);
        if (last?.runId !== runId || last.acceptance ||
          !["worker_running", "verifying"].includes(turn.status)) continue;
        if (turn.status === "verifying" && TERMINAL_DISPATCH_STATUSES.has(last.status)) return true;
        if (result?.sessionId && last.sessionId && last.sessionId !== result.sessionId) return false;
        const isBridgeRestart =
          result?.bridgeRestartInterrupted === true ||
          last.bridgeRestartInterrupted === true ||
          Number(last.bridgeRestartInterruptedAtMs || 0) > 0 ||
          Boolean(bridgeRestartRunIds?.has(runId));
        if (isBridgeRestart && result?.status !== "completed") {
          void recoverBridgeRestartDispatch(th, turn, last, result);
          return true;
        }
        if (result.status === "interrupted") {
          finalizeInterruptedDispatch(th, turn, last, result);
          return true;
        }
        applyRecoveredOutcome(turn, last, result);
        th.updatedAtMs = turn.updatedAtMs;
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
        return true;
      }
    }
    return false;
  }

  function emit(type, payload) {
    if (typeof broadcastEvent === "function") {
      try {
        broadcastEvent({ type, ...payload });
      } catch {}
    }
  }

  let providersInFlight = null;

  async function ensureProviders({ force = false, probe = true } = {}) {
    const now = nowMs();
    if (!force && cachedProviders && (now - cachedProvidersAt < 15_000 || !probe)) {
      return cachedProviders;
    }
    if (!force && !probe && discoverProviders === discoverMasterProviders) {
      return discoverMasterProviders({ assistantConfig, probe: false });
    }
    if (!force && providersInFlight) {
      return providersInFlight;
    }
    const run = Promise.resolve()
      .then(() => discoverProviders({ assistantConfig, probe }))
      .then((res) => {
        cachedProviders = res;
        cachedProvidersAt = nowMs();
        return res;
      })
      .finally(() => {
        if (providersInFlight === run) providersInFlight = null;
      });
    providersInFlight = run;
    if (!force && !probe) {
      let timer = null;
      return Promise.race([
        run,
        new Promise((resolve) => {
          timer = setTimeout(
            () => resolve(discoverMasterProviders({ assistantConfig, probe: false })),
            50
          );
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
    return run;
  }

  function resolveEffectiveMasterSpec(requestedId, providers) {
    const list = providers?.models || [];
    if (requestedId && requestedId !== "auto") {
      const exact = list.find((m) => m.id === requestedId || m.model === requestedId);
      if (exact) return exact;
    }
    const primary = list.find((m) => m.provider === "openai-compat");
    if (primary && providers?.health?.customEndpoint?.ok !== false) return primary;
    const ollama = list.find((m) => m.provider === "ollama");
    if (ollama) return ollama;
    return list.find((m) => m.provider === "builtin") || list[0];
  }

  async function suggestConversationTitle(prompt, reply, lang) {
    const providers = await ensureProviders();
    const spec = resolveEffectiveMasterSpec(store.preferences.masterModel, providers);
    if (!spec || spec.provider === "builtin") return "";
    const result = await callMasterLlm({
      spec,
      messages: buildSessionTitleMessages(prompt, reply, lang),
      timeoutMs: 8000,
    });
    return cleanGeneratedTitle(result?.text);
  }

  function overlayLiveSessionStates(th) {
    if (!th || typeof getLiveSessionStatus !== "function") return th;
    for (const turn of th.turns || []) {
      const list = turn.dispatches || [];
      if (!list.length) continue;
      for (let i = 0; i < list.length - 1; i += 1) {
        if (list[i]?.liveSessionStatus) delete list[i].liveSessionStatus;
      }
      const lastD = list[list.length - 1];
      if (!lastD || !lastD.harness || !lastD.sessionId) continue;
      const live = getLiveSessionStatus(lastD.harness, lastD.sessionId, lastD.sessionKey || "");
      if (
        (turn === th.turns.at(-1) || isActiveDispatch(lastD)) &&
        (live?.status === "running" || live?.status === "waiting_input")
      ) {
        lastD.liveSessionStatus = live.status;
        if (live.progressText && isActiveDispatch(lastD)) {
          lastD.progressText = live.progressText;
        }
      } else if (lastD.liveSessionStatus) {
        delete lastD.liveSessionStatus;
      }
    }
    return th;
  }

  function summarizeThread(th) {
    overlayLiveSessionStates(th);
    const turns = Array.isArray(th.turns) ? th.turns : [];
    const lastTurn = turns[turns.length - 1] || null;
    return {
      id: th.id,
      title: th.title || "New Assistant Thread",
      createdAtMs: th.createdAtMs,
      updatedAtMs: th.updatedAtMs,
      turnCount: turns.length,
      linkedSessionCount: (th.linkedSessions || []).length,
      preview: lastTurn
        ? toPlainPreview(lastTurn.userPrompt || lastTurn.assistantReply || "", 80)
        : "",
      status: getAssistantThreadStatus(turns),
    };
  }

  function listThreads() {
    return store.threads.map(summarizeThread);
  }

  function getThread(threadId) {
    const th = store.threads.find((t) => t.id === threadId) || null;
    return th ? overlayLiveSessionStates(th) : null;
  }

  function getMessageReceipt(clientRequestId) {
    if (typeof clientRequestId !== "string" || !/^[a-f0-9]{32}$/i.test(clientRequestId)) return null;
    for (const thread of store.threads) {
      const turn = (thread.turns || []).find((entry) => entry.clientRequestId === clientRequestId);
      if (turn) return { thread, turn };
    }
    return null;
  }

  function newThreadRecord(title) {
    const now = nowMs();
    return {
      id: "ast_" + crypto.randomUUID().slice(0, 12),
      title: safeTrim(title, 60) || "",
      createdAtMs: now,
      updatedAtMs: now,
      linkedSessions: [],
      turns: [],
    };
  }

  function createThread({ title = "" } = {}) {
    const th = newThreadRecord(title);
    if (th.title) th.titleLocked = true;
    store.threads.unshift(th);
    saveStore();
    emit("assistant.thread.updated", { thread: summarizeThread(th) });
    return th;
  }

  function renameThread(threadId, title) {
    const th = getThread(threadId);
    if (!th) return null;
    const clean = safeTrim(title, 60);
    if (!clean) return th;
    th.title = clean;
    th.titleLocked = true;
    th.updatedAtMs = nowMs();
    saveStore();
    emit("assistant.thread.updated", { thread: summarizeThread(th) });
    return th;
  }

  function deleteThread(threadId) {
    const idx = store.threads.findIndex((t) => t.id === threadId);
    if (idx < 0) {
      cleanDeletedThreadImages(threadId);
      return false;
    }
    const [thread] = store.threads.splice(idx, 1);
    const attachedTurns = (thread.turns || []).filter((turn) => turn.images?.length);
    const hadPendingDeletes = pendingImageDeletes.has(threadId);
    const prevPendingDeletes = hadPendingDeletes ? [...pendingImageDeletes.get(threadId)] : null;
    if (attachedTurns.length) {
      const merged = [...new Set([...(prevPendingDeletes || []), ...attachedTurns.map((turn) => turn.id)])];
      pendingImageDeletes.set(threadId, merged);
    }
    try {
      saveStore({ requirePersistence: true });
    } catch (error) {
      if (hadPendingDeletes) pendingImageDeletes.set(threadId, prevPendingDeletes);
      else pendingImageDeletes.delete(threadId);
      store.threads.splice(idx, 0, thread);
      throw error;
    }
    for (const [runId, ref] of trackedRuns) {
      if (ref.threadId === threadId) trackedRuns.delete(runId);
    }
    emit("assistant.thread.deleted", { threadId });
    cleanDeletedThreadImages(threadId);
    return true;
  }

  function cleanDeletedThreadImages(threadId) {
    try {
      retryImageDeletion(threadId);
    } catch (error) {
      // The persisted deletion record retries on another DELETE or Bridge startup.
      console.warn("[unified-assistant] Attachment cleanup pending:", error.message);
    }
  }

  function getPreferencesSnapshot() {
    return { preferences: { ...store.preferences }, preferencesRevision: store.preferencesRevision };
  }

  function updatePreferences(patch = {}) {
    const previous = getPreferencesSnapshot();
    if (typeof patch.masterModel === "string" && patch.masterModel.trim()) {
      store.preferences.masterModel = patch.masterModel.trim().slice(0, 120);
    }
    if (patch.dispatchMode === "auto" || patch.dispatchMode === "plan") {
      store.preferences.dispatchMode = patch.dispatchMode;
    }
    if (typeof patch.autoEscalate === "boolean") {
      store.preferences.autoEscalate = patch.autoEscalate;
    }
    if (typeof patch.autoFallbackMaster === "boolean") {
      store.preferences.autoFallbackMaster = patch.autoFallbackMaster;
    }
    store.preferencesRevision += 1;
    try {
      saveStore({ requirePersistence: true });
    } catch (error) {
      Object.assign(store, previous);
      throw Object.assign(new Error("Could not save assistant preferences / 无法保存统一助手偏好", { cause: error }), {
        statusCode: 507,
      });
    }
    const snapshot = getPreferencesSnapshot();
    emit("assistant.preferences.updated", snapshot);
    return snapshot;
  }

  const stateSnapshotBaseInFlight = new Map();
  const stateSnapshotInFlight = new Map();
  const EMPTY_RUNTIME_CONTEXT = Object.freeze({
    adapters: [],
    models: {},
    workspaces: [],
    usageSummary: null,
    localUsageRollups: null,
    resources: null,
    subscriptions: null,
  });

  function resolveRuntimeContextForSnapshot({ probe = true, fresh = false } = {}) {
    const p = Promise.resolve()
      .then(() => getRuntimeContext({ probe, fresh }))
      .catch(() => EMPTY_RUNTIME_CONTEXT);
    if (probe !== false || fresh) return p;
    let timer = null;
    return Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(EMPTY_RUNTIME_CONTEXT), 50);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function fetchStateSnapshotBase({ probe = true, fresh = false } = {}) {
    const baseKey = probe ? "probe" : "noprobe";
    if (!fresh) {
      const existing = stateSnapshotBaseInFlight.get(baseKey);
      if (existing) return existing;
    }
    const task = Promise.all([
      resolveRuntimeContextForSnapshot({ probe, fresh }),
      ensureProviders({ force: Boolean(probe || fresh), probe: Boolean(probe || fresh) }),
    ]).finally(() => {
      if (stateSnapshotBaseInFlight.get(baseKey) === task) {
        stateSnapshotBaseInFlight.delete(baseKey);
      }
    });
    if (!fresh) {
      stateSnapshotBaseInFlight.set(baseKey, task);
    }
    return task;
  }

  async function buildStateSnapshot({ threadId = "", probe = true, fresh = false } = {}) {
    const [ctx, providers] = await fetchStateSnapshotBase({ probe, fresh });
    const telemetry = extractTelemetrySnapshot(ctx);
    const rawActive = threadId ? getThread(threadId) : store.threads[0] || null;
    const activeThread = rawActive ? overlayLiveSessionStates(rawActive) : null;
    const effective = resolveEffectiveMasterSpec(store.preferences.masterModel, providers);
    return {
      ...getPreferencesSnapshot(),
      effectiveMasterModel: effective?.id || "builtin:heuristic",
      masterModels: providers.publicModels,
      masterHealth: providers.health,
      modelScores: summarizeModelScores(ctx.models, assistantConfig.modelScoring),
      modelHealth: modelHealth.snapshot(),
      telemetry,
      adapters: (ctx.adapters || []).map((a) => ({
        id: a.id,
        name: a.name || a.id,
        available: Boolean(a.available),
        remote: Boolean(a.remote),
      })),
      threads: listThreads(),
      activeThread,
    };
  }

  function getStateSnapshot({ threadId = "", probe = true, fresh = false } = {}) {
    const cleanThreadId = String(threadId || "");
    const cleanProbe = Boolean(probe);
    const cleanFresh = Boolean(fresh);
    if (cleanFresh) {
      return buildStateSnapshot({ threadId: cleanThreadId, probe: cleanProbe, fresh: true });
    }
    const inflightKey = `${cleanProbe ? 1 : 0}\0${cleanThreadId}\0${storeMutationSeq}`;
    let pending = stateSnapshotInFlight.get(inflightKey);
    if (!pending) {
      pending = buildStateSnapshot({ threadId: cleanThreadId, probe: cleanProbe, fresh: false }).finally(() => {
        if (stateSnapshotInFlight.get(inflightKey) === pending) {
          stateSnapshotInFlight.delete(inflightKey);
        }
      });
      stateSnapshotInFlight.set(inflightKey, pending);
    }
    return pending;
  }

  function rememberLinkedSession(th, { harness, sessionId, title, projectName, cwd, model, effort }) {
    if (!harness || !sessionId) return;
    th.linkedSessions = Array.isArray(th.linkedSessions) ? th.linkedSessions : [];
    const idx = th.linkedSessions.findIndex((x) => x.harness === harness && x.sessionId === sessionId);
    const rec = {
      harness,
      sessionId,
      title: title || sessionId,
      projectName: projectName || "",
      cwd: cwd || "",
      model: model || "",
      effort: effort || "",
      lastUsedAtMs: nowMs(),
    };
    if (idx >= 0) th.linkedSessions[idx] = rec;
    else th.linkedSessions.unshift(rec);
    if (th.linkedSessions.length > 20) th.linkedSessions = th.linkedSessions.slice(0, 20);
  }

  function updateLinkedSessionTitle(harness, sessionId, title) {
    const changed = [];
    for (const thread of store.threads) {
      let dirty = false;
      for (const linked of thread.linkedSessions || []) {
        if (linked.harness === harness && linked.sessionId === sessionId && linked.title !== title) {
          linked.title = title;
          dirty = true;
        }
      }
      for (const turn of thread.turns || []) {
        let updated = false;
        for (const dispatch of turn.dispatches || []) {
          if (dispatch.harness === harness && dispatch.sessionId === sessionId && dispatch.sessionTitle !== title) {
            dispatch.sessionTitle = title;
            updated = true;
          }
        }
        if (updated) changed.push({ threadId: thread.id, turn });
        dirty ||= updated;
      }
      if (dirty) changed.push({ thread: summarizeThread(thread) });
    }
    if (!changed.length) return;
    saveStore();
    for (const event of changed) emit(event.turn ? "assistant.turn.updated" : "assistant.thread.updated", event);
  }

  async function enrichTopCandidatesWithSnippets(candidates, topN = 6) {
    const out = candidates.map((c) => ({ ...c, recentSnippet: "" }));
    const slice = out.slice(0, topN);
    await Promise.allSettled(
      slice.map(async (cand) => {
        if (!cand.online || typeof getSessionDetail !== "function") return;
        const detail = await Promise.race([
          getSessionDetail(cand.harness, cand.sessionId, { limit: 10 }).catch(() => null),
          new Promise((r) => setTimeout(() => r(null), 800)),
        ]);
        const msgs = Array.isArray(detail?.messages) ? detail.messages : [];
        const meaningful = msgs
          .filter((m) => (m.role === "user" || m.role === "assistant") && m.text)
          .slice(-4)
          .map((m) => (m.role === "user" ? "U:" : "A:") + toPlainPreview(m.text, 90))
          .join(" / ");
        if (meaningful) cand.recentSnippet = meaningful.slice(0, 360);
      })
    );
    return out;
  }

  async function executeDispatch(
    th,
    turn,
    routing,
    { actionOverride = "", escalatedFromAttempt = 0, escalationReason = "", repairContinuation = false,
      workerPromptOverride = "", infraRecoveryReason = "" } = {}
  ) {
    const lang = turn.lang || "en";
    if (escalatedFromAttempt && path.isAbsolute(routing.projectCwd || "") && !getHarnessProfile(routing.harness).isRemote) {
      requireHandoffWorkspace(routing.projectCwd, lang);
    }
    const intent = inspectTaskIntent(taskScopePrompt(turn));
    if (intent.offline && (routing.harness !== "codex" ||
        routing.mode !== offlineWorkerMode(intent, routing.mode) || routing.networkAccess !== false)) {
      throw offlineWorkerRequired(lang);
    }
    const attempt = (turn.dispatches || []).length + 1;
    const isContinue =
      (actionOverride || routing.action) === "continue_session" && Boolean(routing.targetSessionId);
    const targetKey = isContinue ? routing.harness + ":" + routing.targetSessionId : "";
    const scopedContinuation = isContinue && (repairContinuation || turn.repairSourcePrompt);
    if (isContinue) {
      const detail = await getSessionDetail?.(routing.harness, routing.targetSessionId, { limit: 1 }).catch(() => null);
      const nativeCwd = detail?.session?.projectCwd ?? detail?.session?.cwd;
      if (detail?.canReply === false || detail?.session?.archived ||
          (nativeCwd && routing.projectCwd && !sameWorkspacePath(nativeCwd, routing.projectCwd)) ||
          ["running", "waiting_input"].includes(detail?.session?.status)) {
        throw Object.assign(new Error(L(lang, "The original session is busy or unavailable in its original workspace.",
          "原生会话仍在执行或无法在原工作区继续。")), { statusCode: 409 });
      }
    }

    const requireRepair = requiresRepairEvidence(turn, routing);
    const isHandoff = Boolean(escalatedFromAttempt || repairContinuation);
    const handoffContext = isHandoff
      ? turn.dispatches.filter((dispatch) => sameWorkspacePath(dispatch.cwd, routing.projectCwd)) : [];
    const previous = handoffContext.at(-1);
    const nativeContinuation = Boolean(isContinue && previous?.harness === routing.harness &&
      previous.sessionId === routing.targetSessionId && !previous.sessionId.startsWith("pending"));
    const nativeContext = nativeContinuation ? handoffContext.filter((dispatch) =>
      dispatch.status === "completed" && dispatch.harness === routing.harness &&
      dispatch.sessionId === routing.targetSessionId) : [];
    const originalDelivered = nativeContext.some((dispatch) =>
      dispatch.handoffOriginalDelivered ?? (dispatch.attempt === 1 && dispatch.repairRequired));
    const repairInstruction = requireRepair ? L(lang,
      "Apply the fix within the authorized scope. Report what you checked in named entry points, callers, or boundaries affected by the same root cause on a line starting with ‘Related-path check:’. If there is only one entry point, give the search and what it found. Add or extend regression coverage for the original failure and a representative neighboring case or boundary where one exists. Report the test command and actual result, and read back the observed result through the normal consumer entry point. Report any specific blocker and missing evidence.",
      "在已授权范围内实际修复。用以「同类路径排查：」开头的一行列出同根因的具名入口、调用点或边界，以及核查结果。仅有一个入口时给出检索依据和结果。补充或扩展原故障和代表性邻案或边界的回归测试，给出命令和实际结果，并从正常消费者入口读回观测值。确有阻塞时报告具体阻塞和仍缺的证据。") : "";
    let taskPrompt = routing.promptToWorker || turn.userPrompt;
    const composeHandoff = isHandoff || Boolean(workerPromptOverride && (requireRepair || turn.repairSourcePrompt));
    if (composeHandoff) {
      const criteria = (routing.outcomeCriteria || []).filter((criterion) => !manualVerificationOnly(criterion, taskScopePrompt(turn)));
      taskPrompt = buildAssistantHandoff({
        lang,
        userPrompt: turn.userPrompt,
        repairSourcePrompt: turn.repairSourcePrompt,
        guidance: [workerPromptOverride, isHandoff && workerPromptWithLinks(taskPrompt, taskScopePrompt(turn), lang, {
          appendMissing: false,
        })].filter(Boolean).join("\n\n"),
        context: nativeContinuation ? nativeContext : handoffContext,
        nativeContinuation,
        originalDelivered,
        fallbackReference: infraRecoveryReason ? handoffSessionRef(handoffContext.at(-1)) : "",
        instructions: [
          repairInstruction,
          L(lang, MANUAL_VERIFICATION_POLICY.en, MANUAL_VERIFICATION_POLICY.zh),
          criteria.length ? L(lang, "Acceptance criteria", "验收要点") + "\n" +
            criteria.map((criterion) => "- " + criterion).join("\n") : "",
        ].filter(Boolean).join("\n\n"),
      });
    } else if (requireRepair || turn.repairSourcePrompt) {
      taskPrompt = [
        turn.userPrompt,
        turn.repairSourcePrompt
          ? L(lang, "Original task and authorization", "同一任务的原始目标与授权") + "\n" + turn.repairSourcePrompt : "",
        repairInstruction,
        L(lang, MANUAL_VERIFICATION_POLICY.en, MANUAL_VERIFICATION_POLICY.zh),
      ].filter(Boolean).join("\n\n");
    }
    if (!isContinue && routing.handoffReference && !taskPrompt.includes(routing.handoffReference)) {
      taskPrompt += "\n\n" + L(lang, "Previous session for reference: ", "历史材料，仅作证据参考：") + routing.handoffReference;
    }

    // Hard execution-time choke-point guardrail: no non-explicit dispatch on Codex may ever launch
    // on gemini_app/* while any healthy non-blocked native Codex model exists in catalog.
    if (
      routing.harness === "codex" &&
      normalizeModelKey(routing.model || "").isGeminiAppPool &&
      routing.modelExplicit !== true &&
      turn.routing?.modelExplicit !== true
    ) {
      const guardCtx = await Promise.resolve().then(() => getRuntimeContext()).catch(() => null);
      if (getThread(th.id) !== th) return null;
      const nativeGuardPick = pickBestModelForHarness(
        "codex",
        guardCtx?.models || {},
        routing.difficulty || "hard",
        {
          quotaSnapshot: routingQuotaSnapshot(guardCtx?.subscriptions) || {},
          scoringConfig: assistantConfig.modelScoring,
        }
      );
      if (
        nativeGuardPick.model &&
        !normalizeModelKey(nativeGuardPick.model).isGeminiAppPool &&
        !nativeGuardPick.quotaBlocked
      ) {
        routing.model = nativeGuardPick.model;
        routing.reasoningEffort = nativeGuardPick.effort || routing.reasoningEffort || "";
      }
    }

    if (routing.model) {
      assertDispatchModelAllowed(routing.model);
    }
    const body = {
      prompt: originalDelivered ? taskPrompt : workerPromptWithLinks(taskPrompt, turn.userPrompt, lang),
      restrictDispatchModel: true,
      ...(routing.model ? { model: routing.model } : {}),
      ...(routing.mode ? { mode: routing.mode } : {}),
      ...(typeof routing.networkAccess === "boolean" ? { networkAccess: routing.networkAccess } : {}),
      ...(routing.reasoningEffort ? { reasoningEffort: routing.reasoningEffort } : {}),
      ...(isContinue
        ? { sessionId: routing.targetSessionId }
        : {
            ...(routing.projectCwd ? { cwd: routing.projectCwd } : {}),
            ...(routing.titleForNewSession ? { title: routing.titleForNewSession } : {}),
          }),
    };
    if (turn.images?.length) {
      const ctx = await getRuntimeContext();
      assistantImageAdapters(ctx.adapters || [], turn, routing.harness);
      const images = loadTurnImages?.(turn.images, { threadId: th.id, turnId: turn.id });
      if (!Array.isArray(images) || images.length !== turn.images.length) {
        throw Object.assign(new Error(L(lang, "Original images are unavailable.", "原图不可用，请重新添加图片。")), { statusCode: 410 });
      }
      body.images = images;
    }
    if (getThread(th.id) !== th) return null;
    if (targetKey && (startingSessions.has(targetKey) || (scopedContinuation &&
        ["running", "waiting_input"].includes(getLiveSessionStatus?.(routing.harness, routing.targetSessionId)?.status)))) {
      throw Object.assign(new Error(L(lang, "The original session already has an active turn.",
        "原生会话已有在途回合，本轮尚未补跑。")), { statusCode: 409 });
    }
    if (targetKey) startingSessions.add(targetKey);

    turn.status = "dispatching";
    turn.updatedAtMs = nowMs();
    saveStore();
    emit("assistant.turn.updated", { threadId: th.id, turn });

    let launched;
    try {
      const cwd = routing.projectCwd || "";
      launched = await launchSessionTurn(routing.harness, body, {
        memoryPrompt: taskScopePrompt(turn),
        expectedWorkspaceCwd: isContinue && (path.isAbsolute(cwd) || path.win32.isAbsolute(cwd)) ? cwd : "",
      });
    } catch (err) {
      const replacement = isMissingCodexResume(err, routing.targetSessionId) && replacementForMissingSession(routing, turn.userPrompt);
      const failedDispatch = {
        attempt,
        repairRequired: requireRepair,
        ...(requireRepair ? { repairFollowthroughRequired: true } : {}),
        ...(workerPromptOverride ? { handoffUserPrompt: workerPromptOverride } : {}),
        ...(escalatedFromAttempt ? { escalatedFromAttempt, escalationReason } : {}),
        action: escalatedFromAttempt
          ? "escalate_session"
          : isContinue
          ? "continue_session"
          : "create_session",
        harness: routing.harness,
        sessionId: err?.nativeSessionId || routing.targetSessionId || "",
        sessionTitle:
          routing.targetSessionTitle ||
          routing.titleForNewSession ||
          promptTitle(turn.userPrompt, 28),
        projectName: routing.projectName || "",
        cwd: routing.projectCwd || "",
        model: routing.model || "",
        quotaPeriod: routing.modelScore?.quotaPeriod || null,
        reasoningEffort: routing.reasoningEffort || "",
        runId: "",
        status: "error",
        startedAtMs: nowMs(),
        finishedAtMs: nowMs(),
        progressText: L(lang, "Dispatch failed: ", "派活启动失败：") + (err?.message || String(err)),
        replyPreview: "",
        errorText: err?.message || String(err),
        requiresNativeReview: err?.requiresNativeReview === true,
        ...(err?.code ? { errorCode: String(err.code) } : {}),
        ...(err?.statusCode ? { launchStatusCode: Number(err.statusCode) } : {}),
        ...(err?.submissionNotStarted === true ? { submissionNotStarted: true } : {}),
        acceptance: null,
      };
      turn.dispatches.push(failedDispatch);
      if (replacement) {
        failedDispatch.submissionNotStarted = true;
        failedDispatch.acceptance = { verdict: 'failed', checkedAtMs: nowMs(), verifierModel: 'deterministic',
          summary: L(lang, 'The native session no longer exists; the request was not submitted.', '原生会话已不存在，本次请求未提交。'),
          unmetGaps: [], shouldEscalate: false, escalationPlan: null };
        turn.routing = replacement;
        turn.assistantReply = replacement.assistantReply;
        return executeDispatch(th, turn, replacement, { workerPromptOverride });
      }
      await finalizeAndVerifyDispatch(th, turn, failedDispatch, "");
      return failedDispatch;
    } finally {
      if (targetKey) startingSessions.delete(targetKey);
    }

    const started = launched?.started || launched || {};
    const runRecord = launched?.runRecord || null;
    const runId = started.runId || runRecord?.runId || "";
    const sessionId = started.sessionId || runRecord?.sessionId || routing.targetSessionId || "";

    const dispatch = {
      attempt,
      repairRequired: requireRepair,
      ...(requireRepair ? { repairFollowthroughRequired: true } : {}),
      handoffOriginalDelivered: originalDelivered || (composeHandoff ||
        (taskPrompt.includes(turn.userPrompt) && (!turn.repairSourcePrompt || taskPrompt.includes(turn.repairSourcePrompt)))),
      workerPolicy: { mode: body.mode || "", networkAccess: body.networkAccess },
      ...(workerPromptOverride ? { handoffUserPrompt: workerPromptOverride } : {}),
      ...(repairContinuation ? { repairContinuation: true } : {}),
      ...(infraRecoveryReason ? { infraRecoveryReason } : {}),
      ...(escalatedFromAttempt ? { escalatedFromAttempt, escalationReason } : {}),
      action: escalatedFromAttempt
        ? "escalate_session"
        : isContinue
        ? "continue_session"
        : "create_session",
      harness: started.harness || routing.harness,
      sessionId,
      sessionTitle:
        routing.targetSessionTitle ||
        routing.titleForNewSession ||
        promptTitle(turn.userPrompt, 30),
      projectName: routing.projectName || "",
      cwd: routing.projectCwd && started.cwd ? started.cwd : routing.projectCwd || "",
      model: runRecord?.model || routing.model || "",
      quotaPeriod: routing.modelScore?.quotaPeriod || null,
      reasoningEffort: runRecord?.reasoningEffort ?? routing.reasoningEffort ?? "",
      runId,
      ...(runRecord?.turnId ? { nativeTurnId: runRecord.turnId } : {}),
      ...(runRecord?.memoryRecall ? { memoryRecall: runRecord.memoryRecall } : {}),
      status: TERMINAL_DISPATCH_STATUSES.has(runRecord?.status) ? runRecord.status : "running",
      startedAtMs: Number(runRecord?.startedAtMs || nowMs()),
      progressText: isContinue
        ? L(lang, "Message sent to existing session...", "已向已有会话发送消息，等待执行…")
        : L(lang, "New session created and running...", "已新建子会话并开始执行…"),
      errorText: runRecord?.error || "",
      requiresNativeReview: runRecord?.requiresNativeReview === true,
      acceptance: null,
    };
    updateReplyPreview(dispatch, String(runRecord?.reply || ""), lang);

    turn.dispatches.push(dispatch);
    turn.status = dispatch.status === "running" ? "worker_running" : "verifying";
    turn.updatedAtMs = nowMs();
    th.updatedAtMs = nowMs();
    rememberLinkedSession(th, {
      harness: dispatch.harness,
      sessionId: dispatch.sessionId,
      title: dispatch.sessionTitle,
      projectName: dispatch.projectName,
      cwd: dispatch.cwd,
      model: dispatch.model,
      effort: dispatch.reasoningEffort,
    });
    saveStore();
    emit("assistant.turn.updated", { threadId: th.id, turn });
    emit("assistant.thread.updated", { thread: summarizeThread(th) });

    if (runId && dispatch.status === "running") {
      trackedRuns.set(runId, { threadId: th.id, turnId: turn.id, attempt: dispatch.attempt });
      if (launched?.turnPromise && typeof launched.turnPromise.then === "function") {
        launched.turnPromise.then(
          (res) => {
            if (res?.detached) return;
            onTrackedRunFinished(runId, {
              status: TERMINAL_DISPATCH_STATUSES.has(runRecord?.status) ? runRecord.status : "completed",
              sessionId: res?.sessionId || runRecord?.sessionId || dispatch.sessionId,
              turnId: res?.turnId || runRecord?.turnId,
              finishedAtMs: runRecord?.completedAtMs,
              error: runRecord?.error,
              requiresNativeReview: runRecord?.requiresNativeReview,
              reply: typeof res?.reply === "string" && res.reply.trim() ? res.reply : runRecord?.reply ?? res?.reply,
            }).catch(() => {});
          },
          (err) => {
            onTrackedRunFinished(runId, {
              status: "error",
              sessionId: runRecord?.sessionId || dispatch.sessionId,
              turnId: runRecord?.turnId,
              error: err?.message || String(err),
              requiresNativeReview: err?.requiresNativeReview === true,
              finishedAtMs: runRecord?.completedAtMs,
              reply: runRecord?.reply,
            }).catch(() => {});
          }
        );
      }
    } else {
      await withDispatchVerification(dispatch, () => completeDispatch(th, turn, dispatch, {
        status: dispatch.status,
        finishedAtMs: runRecord?.completedAtMs,
        reply: runRecord?.reply,
      }));
    }

    return dispatch;
  }

  async function onTrackedRunFinished(runId, result) {
    if (isShuttingDown()) return;
    const ref = trackedRuns.get(runId);
    if (!ref) return;
    trackedRuns.delete(runId);
    lastProgressBroadcastMs.delete(runId);

    const th = getThread(ref.threadId);
    if (!th) return;
    const turn = (th.turns || []).find((t) => t.id === ref.turnId);
    if (!turn) return;
    const dispatch = (turn.dispatches || []).find((d) => d.attempt === ref.attempt);
    if (!dispatch || dispatch.acceptance) return;

    await withDispatchVerification(dispatch, () => completeDispatch(th, turn, dispatch, result));
  }

  function finalizeInterruptedDispatch(th, turn, dispatch, result = {}) {
    if (getThread(th.id) !== th) return;
    if (dispatch.status === "interrupted" && dispatch.acceptance?.verdict === "failed") {
      if (dispatch.runId) {
        trackedRuns.delete(dispatch.runId);
        lastProgressBroadcastMs.delete(dispatch.runId);
      }
      if (turn.dispatches.at(-1) === dispatch && turn.status !== "interrupted") {
        turn.status = "interrupted";
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
      }
      return;
    }
    const lang = turn.lang || "en";
    if (dispatch.runId) {
      trackedRuns.delete(dispatch.runId);
      lastProgressBroadcastMs.delete(dispatch.runId);
    }
    if (result.sessionId) dispatch.sessionId = String(result.sessionId);
    dispatch.status = "interrupted";
    dispatch.finishedAtMs = Number(result.finishedAtMs || dispatch.finishedAtMs || nowMs());
    dispatch.progressText = L(lang, "Stopped by user", "已手动停止");
    delete dispatch.emptyOutput;
    if (String(result.reply || "").trim()) updateReplyPreview(dispatch, result.reply, lang);
    dispatch.acceptance = {
      verdict: "failed",
      checkedAtMs: nowMs(),
      verifierModel: "deterministic",
      summary: L(lang, "Worker turn was stopped before completion.", "子任务已被手动停止，目标尚未完成。"),
      unmetGaps: [L(lang, "Turn interrupted", "任务被中断")],
      shouldEscalate: false,
      escalationPlan: null,
    };
    if (turn.dispatches.at(-1) === dispatch) turn.status = "interrupted";
    turn.updatedAtMs = nowMs();
    th.updatedAtMs = nowMs();
    saveStore();
    emit("assistant.turn.updated", { threadId: th.id, turn });
    emit("assistant.acceptance.updated", {
      threadId: th.id, turnId: turn.id, attempt: dispatch.attempt, acceptance: dispatch.acceptance, turn,
    });
    emit("assistant.thread.updated", { thread: summarizeThread(th) });
  }

  async function completeDispatch(th, turn, dispatch, result) {
    if (isShuttingDown()) return;
    if (result?.status === "interrupted") {
      finalizeInterruptedDispatch(th, turn, dispatch, result);
      return;
    }
    if (dispatch.acceptance) return;
    const lang = turn.lang || "en";
    const detail = await loadDispatchDetail(result?.sessionId ? { ...dispatch, sessionId: String(result.sessionId) } : dispatch);
    if (isShuttingDown() || dispatch.acceptance || getThread(th.id) !== th) return;
    if (result?.sessionId) dispatch.sessionId = String(result.sessionId);
    if (result?.turnId) dispatch.nativeTurnId = String(result.turnId);
    dispatch.status = TERMINAL_DISPATCH_STATUSES.has(result?.status) ? result.status : "completed";
    dispatch.finishedAtMs = Number(result?.finishedAtMs || nowMs());
    if (result?.error) dispatch.errorText = String(result.error);
    if (result?.errorCode) dispatch.errorCode = String(result.errorCode);
    if (result?.requiresNativeReview) dispatch.requiresNativeReview = true;

    const nativeError = reconcileNativeDispatchError(detail, dispatch);
    if (detail?.session?.title) dispatch.sessionTitle = detail.session.title;
    const { reply: nativeReply, toolSummary } = readDispatchEvidence(getDispatchTranscript(detail, dispatch));
    const streamedReply = typeof result?.reply === "string";
    let finalReply = String(streamedReply ? result.reply : dispatch.replyPreview || "").trim();
    const canUseNative =
      !nativeError && nativeReply &&
      !hasTruncationMarker(nativeReply) &&
      (dispatch.status === "completed" || !finalReply || hasTruncationMarker(finalReply));
    if (canUseNative) finalReply = nativeReply;
    if (nativeError) finalReply = "";
    const previewOnly =
      !nativeError && !canUseNative &&
      (hasTruncationMarker(finalReply) || (!streamedReply && dispatch.replyPreviewTruncated === true));
    if (dispatch.status === "completed" && !finalReply.trim() && !previewOnly) {
      dispatch.emptyOutput = true;
    } else {
      delete dispatch.emptyOutput;
    }
    if (!previewOnly) updateReplyPreview(dispatch, finalReply, lang);
    dispatch.progressText =
      dispatch.status === "error"
        ? L(lang, "Error: ", "执行出错：") + (dispatch.errorText || "unknown")
        : finalReply
        ? toPlainPreview(finalReply, 120)
        : L(lang, "Completed without reply output", "子会话未输出有效回复");

    rememberLinkedSession(th, {
      harness: dispatch.harness,
      sessionId: dispatch.sessionId,
      title: dispatch.sessionTitle,
      projectName: dispatch.projectName,
      cwd: dispatch.cwd,
      model: dispatch.model,
      effort: dispatch.reasoningEffort,
    });

    await verifyDispatch(th, turn, dispatch, finalReply, toolSummary, { previewOnly, allowRepairContinuation: true });
  }

  async function loadDispatchDetail(dispatch) {
    if (dispatch.requiresNativeReview || !dispatch.sessionId || typeof getSessionDetail !== "function") return null;
    const bounded = await getSessionDetail(dispatch.harness, dispatch.sessionId, {
      limit: 80, includeNativeMessages: true, nativeTurnId: dispatch.nativeTurnId,
    }).catch(() => null);
    if (!bounded?.hasMoreMessages) return bounded;
    const sliced = getDispatchTranscript(bounded, dispatch);
    if (
      Array.isArray(sliced) &&
      sliced.length > 0 &&
      (!dispatch.nativeTurnId ||
        (bounded.nativeMessages || bounded.messages || []).some((m) => m?.turnId === dispatch.nativeTurnId))
    ) {
      return bounded;
    }
    const full = await getSessionDetail(dispatch.harness, dispatch.sessionId, {
      limit: Infinity, includeNativeMessages: true, nativeTurnId: dispatch.nativeTurnId,
    }).catch(() => null);
    return full || bounded;
  }

  function reconcileNativeDispatchError(detail, dispatch) {
    if (dispatch.status === "interrupted" || !dispatch.nativeTurnId ||
        detail?.terminalTurnId !== dispatch.nativeTurnId || detail.terminalTurnStatus !== "error") return false;
    dispatch.status = "error";
    dispatch.errorText = detail.terminalError || "Native turn failed";
    delete dispatch.emptyOutput;
    return true;
  }

  async function withDispatchVerification(dispatch, verify) {
    if (verifyingDispatches.has(dispatch)) {
      return verifyingDispatches.get(dispatch);
    }
    const promise = Promise.resolve().then(verify);
    verifyingDispatches.set(dispatch, promise);
    try {
      return await promise;
    } finally {
      if (verifyingDispatches.get(dispatch) === promise) verifyingDispatches.delete(dispatch);
    }
  }

  function finalizeAndVerifyDispatch(th, turn, dispatch, reply, toolSummary = "", options) {
    return withDispatchVerification(dispatch, () => verifyDispatch(th, turn, dispatch, reply, toolSummary, options));
  }

  async function verifyDispatch(th, turn, dispatch, workerReply, toolSummary, {
    allowAutoEscalate = true,
    allowRepairContinuation = false,
    previewOnly = false,
  } = {}) {
    if (dispatch.status === "interrupted") {
      finalizeInterruptedDispatch(th, turn, dispatch);
      return;
    }
    const lang = turn.lang || "en";
    const intent = inspectTaskIntent(taskScopePrompt(turn));
    const requireRepair = dispatch.repairRequired ?? requiresRepairEvidence(turn);
    const requireRelated = requireRepair && dispatch.repairFollowthroughRequired === true;
    const acceptanceRouting = turn.routing && (turn.repairSourcePrompt || dispatch.repairContinuation)
      ? { ...turn.routing, outcomeCriteria: currentRepairCriteria(turn.routing.outcomeCriteria, turn.userPrompt) }
      : turn.routing;
    if (acceptanceRouting && JSON.stringify(acceptanceRouting.outcomeCriteria) !== JSON.stringify(turn.routing?.outcomeCriteria)) {
      turn.routing.outcomeCriteria = acceptanceRouting.outcomeCriteria;
      saveStore();
    }
    let priorNativeChange = "";
    if (requireRepair && dispatch.action === "continue_session" && requestsRepairVerificationOnly(turn.userPrompt) &&
        typeof getSessionDetail === "function") {
      const detail = await getSessionDetail(dispatch.harness, dispatch.sessionId, { limit: Infinity, includeNativeMessages: true }).catch(() => null);
      const messages = detail?.nativeMessages?.length ? detail.nativeMessages : detail?.messages || [];
      priorNativeChange = priorNativePatchEvidence(messages, dispatch);
    }
    const previous = dispatch.repairContinuation && turn.dispatches[turn.dispatches.indexOf(dispatch) - 1];
    const priorDispatch = previous?.status === "completed" && previous.acceptance &&
      previous.harness === dispatch.harness && samePath(previous.cwd, dispatch.cwd) && previous.sessionId === dispatch.sessionId
      ? previous : null;
    let continueRepair = false;
    let quotaContinuationGap = false;
    let repairContinuationPrompt = "";
    turn.status = "verifying";
    turn.updatedAtMs = nowMs();
    saveStore();
    emit("assistant.turn.updated", { threadId: th.id, turn });

    const ctx = await Promise.resolve()
      .then(() => getRuntimeContext())
      .catch(() => ({ adapters: [], models: {}, workspaces: [] }));

    let compatibleAdapters = turn.images?.length
      ? (ctx.adapters || []).filter((adapter) =>
        adapter?.available && adapter.supportsImageInput === true
        && (!turn.requestedHarness || adapter.id === turn.requestedHarness))
      : ctx.adapters || [];
    const offlineMode = intent.offline ? offlineWorkerMode(intent, turn.routing?.mode) : "";
    if (offlineMode) {
      compatibleAdapters = compatibleAdapters.filter((adapter) => supportsOfflineWorker(adapter, offlineMode));
    } else if (intent.readOnly) {
      compatibleAdapters = compatibleAdapters.filter((adapter) =>
        adapter?.available !== false && adapterSupportsMode(adapter, "read-only")
      );
    }
    const isEmptyCompleted =
      dispatch.status === "completed" && !previewOnly && !String(workerReply || "").trim();
    const brokenToolBridge =
      dispatch.status === "completed" &&
      !previewOnly &&
      !isEmptyCompleted &&
      isBrokenWorkerToolBridgeReply(workerReply, dispatch.harness);
    if (brokenToolBridge) dispatch.brokenToolBridge = true;
    else delete dispatch.brokenToolBridge;
    if (dispatch.harness && dispatch.model && !dispatch.submissionNotStarted) {
      if (dispatch.status === "error" || isEmptyCompleted || brokenToolBridge) {
        modelHealth.recordFailure({
          harness: dispatch.harness,
          modelId: dispatch.model,
          errorText: dispatch.errorText || (brokenToolBridge ? "Worker runtime missing local tool execution bridge" : ""),
          status: brokenToolBridge ? "error" : dispatch.status,
          isEmptyCompleted,
          brokenToolBridge,
        });
      } else if (dispatch.status === "completed" && !previewOnly && String(workerReply || "").trim()) {
        modelHealth.recordSuccess({ harness: dispatch.harness, modelId: dispatch.model });
      }
    }
    const quotaSnapshot = routingQuotaSnapshot(ctx.subscriptions) || {};
    const currentModel = matchModelInCatalog(dispatch.model, normalizeModelList(ctx.models?.[dispatch.harness]));
    const scoreSourceQuota = (snapshot) => scoreCatalogModel({
      harness: dispatch.harness, modelId: dispatch.model, modelObj: currentModel,
      quotaSnapshot: snapshot, scoringConfig: assistantConfig.modelScoring,
    });
    const sourceQuota = scoreSourceQuota(quotaSnapshot);
    const hourlyPool = sourceQuota.quotaPeriod === "hourly";
    const hourlyRateLimited = hourlyPool && dispatch.status === "error" &&
      (dispatch.launchStatusCode === 429 || dispatch.errorCode === "RATE_LIMIT_EXCEEDED" ||
        /rate[ _-]?limit|too many requests|\b429\b|resource_exhausted/i.test(dispatch.errorText));
    let quotaForHandoff = quotaSnapshot;
    let hourlyQuotaUnavailable = hourlyPool && sourceQuota.quotaBlocked;
    const quotaHandoffAuthorized = (turn.dispatchMode === "auto" || turn.dispatchConfirmed === true) &&
      !intent.readOnly && !intent.planOnly && !["read-only", "plan"].includes(dispatch.workerPolicy?.mode || turn.routing?.mode) &&
      !requestsExactOutput(taskScopePrompt(turn)) && !turn.repairSourcePrompt &&
      ![turn.userPrompt, dispatch.handoffUserPrompt].some(refusesContextRollover) &&
      turn.routing?.modelExplicit !== true && !detectRequestedModel(taskScopePrompt(turn), normalizeModelList(ctx.models?.[dispatch.harness]));
    const terminalKnown = !dispatch.requiresNativeReview && (dispatch.runId || dispatch.submissionNotStarted);
    if (hourlyPool && dispatch.status === "error") {
      if (hasExhaustedSubscriptionQuota(dispatch)) {
        hourlyQuotaUnavailable = true;
      } else if (!hourlyQuotaUnavailable && quotaHandoffAuthorized && terminalKnown && hourlyRateLimited) {
        const fresh = await getRuntimeContext({ fresh: true }).catch(() => null);
        const snapshot = routingQuotaSnapshot(fresh?.subscriptions);
        if (snapshot) {
          quotaForHandoff = snapshot;
          hourlyQuotaUnavailable = scoreSourceQuota(snapshot).quotaBlocked;
        }
      }
    }
    const exhaustedHourlyQuota = hourlyPool && hourlyQuotaUnavailable;
    const pinnedHarness = turn.requestedHarness || (turn.routing?.modeExplicit ? dispatch.harness : "");
    const difficulty = turn.routing?.difficulty || "hard";
    const health = modelHealth.snapshot().models;
    const dispatchCwd = dispatch.cwd || turn.routing?.projectCwd || "";
    const workspaceAdapters = compatibleAdapters.filter((adapter) => !path.isAbsolute(dispatchCwd) ||
      canUseInheritedWorkspace(adapter.id, adapter, dispatch.harness));
    const quotaPick = (exhaustedHourlyQuota || hourlyRateLimited) && quotaHandoffAuthorized && terminalKnown &&
      !(exhaustedHourlyQuota && turn.dispatches.some((entry) => entry.infraRecoveryReason === "hourly_quota_exhausted"))
      ? pickWorkerForQuotaPeriod({
          period: exhaustedHourlyQuota ? "monthly" : "hourly", catalogs: ctx.models || {}, quotaSnapshot: quotaForHandoff,
          scoringConfig: assistantConfig.modelScoring, difficulty,
          effort: turn.routing?.effortExplicit ? dispatch.reasoningEffort : "",
          needsTools: inferTaskProfile(taskScopePrompt(turn)).needsCodeExecution || intent.network || Boolean(turn.images?.length),
          harnesses: workspaceAdapters.filter((adapter) => adapter.available &&
            (!pinnedHarness || adapter.id === pinnedHarness)).map(({ id }) => id),
          excludeModels: [dispatch.model, ...Object.values(health).filter((entry) => entry.cooldownBlocked).map((entry) => entry.modelId)],
        }) : null;
    const monthlyPick = quotaPick?.quotaPeriod === "monthly" ? quotaPick : null;
    const quotaHandoffReason = L(lang, "The hourly subscription is exhausted. Continue the unfinished task using a monthly subscription.",
      "小时限额套餐已无法继续，使用月限额套餐接力未完成的任务。");
    const backup = exhaustedHourlyQuota || hourlyRateLimited ? (quotaPick && {
      harness: quotaPick.harness, model: quotaPick.modelId,
      reason: monthlyPick ? quotaHandoffReason :
        L(lang, "The provider is rate limiting this model. Continue with an available hourly model.", "上游暂时限流，切换到另一个可用的小时限额模型接力。"),
      reasoningEffort: turn.routing?.effortExplicit ? dispatch.reasoningEffort : desiredEffortForDifficulty(difficulty, quotaPick.harness),
    }) : buildDefaultEscalationBackup({
      currentHarness: dispatch.harness,
      currentModel: dispatch.model,
      currentEffort: dispatch.reasoningEffort,
      adapters: workspaceAdapters,
      modelsByHarness: ctx.models || {},
      modelScoring: assistantConfig.modelScoring,
      failureKind: dispatch.status === "error" || isEmptyCompleted || brokenToolBridge ? "runtime_error" : "reasoning_gap",
      lang,
    });

    const buildEscalationPlan = (reason, handoffPrompt) => {
      const ws = path.isAbsolute(dispatchCwd)
        ? { cwd: dispatchCwd, projectName: dispatch.projectName || path.basename(dispatchCwd) || dispatchCwd }
        : resolveWorkspacePath(dispatchCwd, ctx.workspaces || [], turn.userPrompt);
      return {
        harness: backup.harness,
        projectCwd: ws.cwd,
        projectName: ws.projectName,
        model: backup.model,
        reasoningEffort: backup.reasoningEffort || "",
        reason: quotaPick ? backup.reason : reason || backup.reason,
        handoffPrompt: handoffPrompt ? workerPromptWithLinks(handoffPrompt, taskScopePrompt(turn), lang, {
          appendMissing: false,
        }) : retryInstruction(lang),
      };
    };

    const contextOverflowContinuation = dispatch.status === "error" && dispatch.harness === "codex" &&
      (dispatch.action === "continue_session" || dispatch.repairContinuation === true) &&
      (dispatch.errorCode === "CODEX_CONTEXT_WINDOW_EXCEEDED" ||
        /context_window_exceeded|ran out of room in the model['’]s context window|(?:context length|context window) exceeded/i.test(dispatch.errorText));
    const policy = dispatch.workerPolicy ?? (dispatch.harness === turn.routing?.harness ? turn.routing : null);
    const contextRolloverPlan = contextOverflowContinuation && dispatch.runId && dispatch.cwd && policy &&
      !intent.readOnly && !intent.planOnly && !["read-only", "plan"].includes(policy.mode) &&
      !requestsExactOutput(taskScopePrompt(turn)) &&
      ![turn.userPrompt, turn.repairSourcePrompt, dispatch.handoffUserPrompt].some(refusesContextRollover) &&
      !turn.dispatches.some((entry) => entry.infraRecoveryReason === "context_overflow_rollover") &&
      compatibleAdapters.some((adapter) => adapter.id === dispatch.harness && adapter.available)
      ? {
          harness: dispatch.harness, projectCwd: dispatch.cwd, projectName: dispatch.projectName,
          model: dispatch.model, reasoningEffort: dispatch.reasoningEffort,
          reason: L(lang, "The original session exceeded its context window. Continue in a fresh session in the same workspace.",
            "原会话上下文窗口已满，在同一工作区新建会话接力。"),
          handoffPrompt: retryInstruction(lang),
        }
      : null;

    if (dispatch.status === "error") {
      const escalationPlan = contextOverflowContinuation ? contextRolloverPlan : buildEscalationPlan("", "");
      dispatch.acceptance = {
        verdict: "failed",
        checkedAtMs: nowMs(),
        verifierModel: "deterministic",
        summary: L(
              lang,
              "Worker execution failed (" +
                (dispatch.errorText || "unknown error") +
                ") and did not meet acceptance criteria.",
              "子任务执行失败（" + (dispatch.errorText || "未知异常") + "），未达到验收标准。"
            ),
        unmetGaps: [L(lang, "Execution error: ", "执行报错：") + (dispatch.errorText || "error")],
        shouldEscalate: Boolean(escalationPlan),
        escalationPlan,
      };
    } else {
      const providers = await ensureProviders({ force: false });
      const spec = resolveEffectiveMasterSpec(
        turn.masterModelRequested || store.preferences.masterModel,
        providers
      );
      if (spec && spec.provider !== "builtin") {
        try {
          const llmRes = await callMasterLlm({
            spec,
            messages: buildAcceptanceMessages({
              userPrompt: taskScopePrompt(turn),
              routing: acceptanceRouting,
              dispatch,
              workerReply,
              toolSummary,
              lang,
              previewOnly,
              requireRepair,
              requireRelated,
              priorDispatch,
              priorNativeChange,
            }),
            timeoutMs: 60_000,
          });
          const parsed = extractJsonObjectFromText(llmRes.text);
          const rawVerdict = ["passed", "partial", "failed", "unverified"].includes(parsed?.verdict)
            ? parsed.verdict
            : typeof parsed?.action === "string" && parsed?.verdict === undefined && workerReply.trim().length > 0
            ? "passed"
            : null;
          if (!rawVerdict) {
            throw new Error("Master LLM acceptance response missing valid verdict");
          }
          const repairEvidence = {};
          const repairGaps = [];
          if (requireRepair) {
            const sources = [workerReply, toolSummary];
            const currentEvidence = new Set();
            const previousEvidence = priorDispatch?.acceptance.repairEvidence || {};
            const labels = {
              change: L(lang, "an applied change", "实际改动"),
              ...(requireRelated ? { related: L(lang, "related-path checks", "同类路径排查") } : {}),
              test: L(lang, "targeted test results", "针对性测试结果"),
              readback: L(lang, "normal entry-point readback", "正常功能入口读回"),
            };
            for (const [field, label] of Object.entries(labels)) {
              const evidence = parsed.repairEvidence?.[field];
              const quote = matchRepairEvidence(field, evidence, sources);
              const fallback = !quote ? fallbackRepairEvidence(field, workerReply, toolSummary) : "";
              if (field === "change" && priorNativeChange) {
                repairEvidence[field] = priorNativeChange;
              } else if (quote) {
                repairEvidence[field] = quote;
                currentEvidence.add(field);
              } else if (fallback) {
                repairEvidence[field] = fallback;
                currentEvidence.add(field);
              } else if (requireRelated && ["passed", "partial"].includes(priorDispatch?.acceptance.verdict) && previousEvidence[field]) {
                repairEvidence[field] = previousEvidence[field];
              } else if (typeof evidence === "string" && evidence.trim() === previousEvidence[field] &&
                  matchRepairEvidence(field, evidence, [evidence, priorDispatch?.replyPreview])) {
                repairEvidence[field] = evidence.trim();
              } else {
                repairGaps.push(L(lang, "Missing evidence of ", "缺少") + label);
              }
            }
            if (requireRelated && currentEvidence.has("change") && previousEvidence.change &&
                repairEvidence.change !== previousEvidence.change) {
              for (const field of ["related", "test", "readback"]) {
                if (currentEvidence.has(field) || !repairEvidence[field]) continue;
                delete repairEvidence[field];
                repairGaps.push(L(lang, "Change updated. Missing evidence of ", "改动更新后缺少") + labels[field]);
              }
            }
            if ((priorDispatch || priorNativeChange) && !currentEvidence.has("test") && !currentEvidence.has("readback") &&
                !(requireRelated && currentEvidence.has("related") && !priorNativeChange)) {
              repairGaps.push(requireRelated && !priorNativeChange
                ? L(lang, "Missing fresh related-path checks, targeted verification, or entry-point readback in this turn",
                  "缺少本轮新的同类路径排查、针对性验证或入口读回")
                : L(lang, "Missing fresh targeted verification or entry-point readback in this turn", "缺少本轮新的针对性验证或入口读回"));
            }
          }
          const rawGaps = Array.isArray(parsed?.unmetGaps)
            ? parsed.unmetGaps.map((gap) => safeTrim(gap)).filter(Boolean) : [];
          const userPrompt = taskScopePrompt(turn);
          const manualReview = reviewManualVerification(rawGaps, parsed?.summary, userPrompt);
          const { manualChecks, remainingSummary } = manualReview;
          const reportedGaps = [...new Set([
            ...manualReview.blockingGaps.filter((gap) => !priorNativeChange || !/missing.*(?:change|diff|write)/i.test(gap)),
            ...manualReview.deliveryGaps,
          ])];
          const incompleteRepair = repairGaps.length > 0 || (requireRelated || manualChecks.length > 0) && reportedGaps.length > 0 ||
            manualReview.deliveryGaps.length > 0 || reportedGaps.some((gap) => explicitManualVerificationGate(gap, userPrompt));
          const manualChecksDeferred = rawVerdict === "partial" && !repairGaps.length && !reportedGaps.length &&
            (rawGaps.length ? !manualReview.blockingGaps.length : manualReview.pendingInSummary) &&
            dispatch.status === "completed" && !previewOnly && !hasTruncationMarker(workerReply) &&
            !isEmptyCompleted && !brokenToolBridge && !dispatch.requiresNativeReview &&
            (requireRepair || fallbackRepairEvidence("readback", workerReply, toolSummary));
          const verdict = (isEmptyCompleted || brokenToolBridge) && rawVerdict !== "unverified" ? "failed"
            : incompleteRepair && rawVerdict === "passed" ? "partial"
            : manualChecksDeferred ? "passed" : rawVerdict;
          const externalBlocker = reportedGaps.some((gap) => explicitManualVerificationGate(gap, userPrompt)) ||
            requireRelated && [...reportedGaps, safeTrim(remainingSummary, 420)].some((gap) => EXTERNAL_COMPLETION_BLOCKER_RE.test(gap));
          quotaContinuationGap = dispatch.status === "completed" && !previewOnly && !hasTruncationMarker(workerReply) &&
            !isEmptyCompleted && !brokenToolBridge && ["partial", "failed"].includes(verdict) &&
            [...reportedGaps, ...repairGaps].some((gap) => !EXTERNAL_COMPLETION_BLOCKER_RE.test(gap)) && !externalBlocker;
          const unattendedRelatedGap = requireRelated && verdict === "partial" &&
            reportedGaps.every((gap) => RELATED_COMPLETION_GAP_RE.test(gap)) &&
            repairGaps.length === 1 && !repairEvidence.related &&
            repairEvidence.change && repairEvidence.test && repairEvidence.readback;
          continueRepair = !brokenToolBridge && requireRepair && verdict !== "passed" && !refusesRepairContinuation(taskScopePrompt(turn)) &&
            !externalBlocker && (parsed?.continueInSession === true || unattendedRelatedGap);
          if (continueRepair) {
            repairContinuationPrompt = [
              manualChecks.length ? "" : safeTrim(parsed?.handoffPrompt),
              ...repairGaps,
              ...(manualChecks.length ? reportedGaps : []),
            ].filter(Boolean).join("\n");
          }
          const wantsEscalation =
            brokenToolBridge
              ? true
              : continueRepair || externalBlocker || verdict === "passed"
              ? false
              : isEmptyCompleted
              ? rawVerdict === "passed" || parsed?.shouldEscalate !== false
              : verdict === "failed"
              ? parsed?.shouldEscalate !== false
              : verdict === "partial" && parsed?.shouldEscalate === true;
          const escalationPlan = wantsEscalation
            ? buildEscalationPlan(
                safeTrim(parsed?.escalationReason, 240) ||
                  (brokenToolBridge
                    ? L(
                        lang,
                        "Previous worker runtime lacked local tool execution; switch to a native tool-capable engine/model.",
                        "上一轮模型工具桥接失效（缺少本地命令执行能力），切换原生工具模型接力解决"
                      )
                    : isEmptyCompleted
                    ? L(
                        lang,
                        "Previous worker turn produced no reply output; switch to a reliable backup engine/model.",
                        "上一轮子会话空输出提前结束，切换更稳妥的引擎或旗舰模型接力解决"
                      )
                    : ""),
                safeTrim(parsed?.handoffPrompt)
              )
            : null;
          const shouldEscalate = Boolean(escalationPlan);
          dispatch.acceptance = {
            verdict,
            checkedAtMs: nowMs(),
            verifierModel: llmRes.modelUsed,
            summary: (
              (incompleteRepair && rawVerdict === "passed"
                ? L(lang, "The repair still lacks verifiable evidence.", "修复尚缺少可核对证据。")
                : safeTrim(remainingSummary, 420)) ||
              L(
                lang,
                verdict === "passed"
                  ? "Worker session completed the goal with a clear output."
                  : verdict === "partial"
                  ? "Worker partially completed the goal; review remaining details."
                  : shouldEscalate
                  ? "Worker output did not meet acceptance criteria; escalation recommended."
                  : "Worker output did not meet acceptance criteria.",
                verdict === "passed"
                  ? "子会话已完成目标并给出明确结果。"
                  : verdict === "partial"
                  ? "子会话已完成部分目标，请核对剩余细节。"
                  : shouldEscalate
                  ? "子会话未达验收标准，建议升级重试。"
                  : "子会话未达验收标准。"
              )) + (manualChecks.length
                ? L(lang, " Manual follow-up pending: ", " 待人工复测：") + safeTrim(manualChecks.join("; "), 240)
                : ""),
            unmetGaps: [...new Set([...repairGaps, ...reportedGaps])].slice(0, 5),
            ...(manualChecks.length ? { manualChecks } : {}),
            ...(requireRepair ? { repairEvidence } : {}),
            shouldEscalate,
            escalationPlan,
          };
        } catch {
          if (isEmptyCompleted || brokenToolBridge) {
            const escalationPlan = buildEscalationPlan(
              brokenToolBridge
                ? L(
                    lang,
                    "Previous worker runtime lacked local tool execution; switch to a native tool-capable engine/model.",
                    "上一轮模型工具桥接失效（缺少本地命令执行能力），切换原生工具模型接力解决"
                  )
                : L(
                    lang,
                    "Previous worker turn produced no reply output; switch to a reliable backup engine/model.",
                    "上一轮子会话空输出提前结束，切换更稳妥的引擎或旗舰模型接力解决"
                  ),
              ""
            );
            dispatch.acceptance = {
              verdict: "failed",
              checkedAtMs: nowMs(),
              verifierModel: "deterministic",
              summary: brokenToolBridge
                ? L(
                    lang,
                    "Worker runtime lacked local tool execution bridge; goal not completed.",
                    "子会话模型工具桥接失效，无法执行本地工具，目标尚未完成。"
                  )
                : L(
                    lang,
                    "Worker turn finished without producing any assistant reply.",
                    "子会话结束时未产生任何有效正文输出，目标尚未完成。"
                  ),
              unmetGaps: [
                brokenToolBridge
                  ? L(
                      lang,
                      "Worker lacked local tool execution or leaked raw tool tags",
                      "子会话模型缺少本地工具执行能力或泄露伪工具标签"
                    )
                  : L(lang, "Worker exited without reply output", "子会话空输出结束（未返回有效回复正文）"),
              ],
              shouldEscalate: Boolean(escalationPlan),
              escalationPlan,
            };
          } else {
            dispatch.acceptance = {
              verdict: "unverified",
              checkedAtMs: nowMs(),
              verifierModel: "fallback",
              summary: L(
                lang,
                "Master verifier unavailable; open the worker session to review output or click Re-verify later.",
                "主模型验收暂不可用，请点开原会话复核输出，或稍后点击「重新验收」。"
              ),
              unmetGaps: [
                L(lang, "Outcome not automatically verified", "验收未完成（主模型暂不可用）"),
              ],
              shouldEscalate: false,
              escalationPlan: null,
            };
          }
        }
      } else {
        const looksFailed =
          /(?:fatal error|unhandled exception|permission denied|failed to solve|无法解决|执行失败)/i.test(
            workerReply
          );
        const hasReply = Boolean(workerReply && workerReply.trim().length > 10);
        const verdict = requireRepair ? "unverified" : !hasReply || looksFailed ? "partial" : "passed";
        dispatch.acceptance = {
          verdict,
          checkedAtMs: nowMs(),
          verifierModel: "builtin:heuristic",
          summary:
            verdict === "passed"
              ? L(
                  lang,
                  "Worker completed cleanly with a substantive response.",
                  "子会话已正常完成并输出实质结果。"
                )
              : L(
                  lang,
                  "Worker output may be incomplete or contain unresolved warnings; open the session to review.",
                  "子会话结果可能不完整或包含待核对信息，建议点开原会话复核。"
                ),
          unmetGaps:
            verdict === "passed"
              ? []
              : [
                  L(
                    lang,
                    "Needs outcome review in worker session",
                    "建议在原会话中复核结果"
                  ),
                ],
          shouldEscalate: false,
          escalationPlan: null,
        };
      }
    }

    const madeProgress = !dispatch.repairContinuation || !priorDispatch ||
      dispatch.acceptance?.unmetGaps.length < (priorDispatch.acceptance.unmetGaps || []).length ||
      Object.keys(dispatch.acceptance?.repairEvidence || {}).some((field) => !priorDispatch.acceptance.repairEvidence?.[field]);
    const canContinueAttempt = requireRelated
      ? dispatch.attempt <= MAX_SAME_SESSION_COMPLETIONS && madeProgress
      : dispatch.attempt === 1;
    if (continueRepair && !exhaustedHourlyQuota && allowRepairContinuation && !previewOnly &&
        (turn.dispatchMode === "auto" || requireRelated && turn.dispatchConfirmed === true) &&
        dispatch.status === "completed" && canContinueAttempt && dispatch.sessionId &&
        !dispatch.requiresNativeReview && getThread(th.id) === th &&
        th.turns.at(-1) === turn && turn.dispatches.at(-1) === dispatch &&
        compatibleAdapters.some((adapter) => adapter.id === dispatch.harness && adapter.available) &&
        dispatch.harness === turn.routing?.harness && dispatch.cwd === turn.routing.projectCwd) {
      saveStore();
      emit("assistant.acceptance.updated", {
        threadId: th.id, turnId: turn.id, attempt: dispatch.attempt, acceptance: dispatch.acceptance, turn,
      });
      try {
        await executeDispatch(th, turn, {
          ...turn.routing,
          action: "continue_session",
          targetSessionId: dispatch.sessionId,
          targetSessionTitle: dispatch.sessionTitle,
          promptToWorker: repairContinuationPrompt || retryInstruction(lang),
        }, { repairContinuation: true });
        return;
      } catch (error) {
        dispatch.acceptance.unmetGaps.push(L(lang, "Could not continue the original session: ", "原会话未能补跑：") + error.message);
      }
    }

    const quotaPlan = monthlyPick && (dispatch.status === "error" ||
      quotaContinuationGap) && !previewOnly
      ? buildEscalationPlan(quotaHandoffReason, retryInstruction(lang)) : null;
    if (quotaPlan) {
      dispatch.acceptance.escalationPlan = quotaPlan;
      dispatch.acceptance.shouldEscalate = true;
    }
    const canHandoffQuota = quotaPlan && allowAutoEscalate && getThread(th.id) === th &&
      th.turns.at(-1) === turn && turn.dispatches.at(-1) === dispatch;
    const canRollOver = contextRolloverPlan && allowAutoEscalate && allowRepairContinuation &&
      !previewOnly && !dispatch.requiresNativeReview && getThread(th.id) === th &&
      th.turns.at(-1) === turn && turn.dispatches.at(-1) === dispatch;
    const canAutoEscalate =
      allowAutoEscalate &&
      !contextOverflowContinuation &&
      !exhaustedHourlyQuota &&
      !turn.repairSourcePrompt &&
      !previewOnly &&
      !dispatch.requiresNativeReview &&
      store.preferences.autoEscalate &&
      dispatch.acceptance?.verdict === "failed" &&
      dispatch.acceptance?.shouldEscalate &&
      dispatch.acceptance?.escalationPlan &&
      (!turn.images?.length || compatibleAdapters.some((adapter) =>
        adapter.id === dispatch.acceptance.escalationPlan.harness)) &&
      (!(intent.readOnly || intent.offline) || compatibleAdapters.some((adapter) =>
        adapter.id === dispatch.acceptance.escalationPlan.harness)) &&
      dispatch.attempt <= MAX_AUTO_ESCALATIONS;

    if (canHandoffQuota || canRollOver || canAutoEscalate) {
      const plan = dispatch.acceptance.escalationPlan;
      const crossHarness = Boolean(
        plan.harness && turn.routing?.harness && plan.harness !== turn.routing.harness
      );
      const nextMode = canRollOver ? policy.mode : offlineMode || (intent.readOnly
        ? "read-only"
        : crossHarness
        ? ""
        : turn.routing?.mode || "");
      const nextRouting = {
        ...(turn.routing || {}),
        action: "create_session",
        harness: plan.harness,
        projectCwd: plan.projectCwd,
        projectName: plan.projectName,
        model: plan.model,
        ...(canHandoffQuota ? { modelScore: monthlyPick } : {}),
        reasoningEffort: canRollOver ? plan.reasoningEffort : resolveWorkerEffort({
          requested: plan.reasoningEffort,
          model: normalizeModelList(ctx.models?.[plan.harness]).find(({ id }) => id === plan.model),
          adapter: compatibleAdapters.find(({ id }) => id === plan.harness),
          difficulty: turn.routing?.difficulty || "hard",
          explicit: Boolean(canHandoffQuota && turn.routing?.effortExplicit),
          lang,
        }),
        mode: nextMode,
        networkAccess: canRollOver ? policy.networkAccess : workerNetworkAccess(intent, plan.harness, nextMode),
        promptToWorker: plan.handoffPrompt,
        titleForNewSession:
          L(lang, "Escalated: ", "升级重试 · ") + promptTitle(turn.userPrompt, 24),
      };
      if (nextRouting.networkAccess === undefined) delete nextRouting.networkAccess;
      turn.status = "dispatching";
      turn.updatedAtMs = nowMs();
      saveStore();
      emit("assistant.acceptance.updated", {
        threadId: th.id,
        turnId: turn.id,
        attempt: dispatch.attempt,
        acceptance: dispatch.acceptance,
        turn,
      });
      try {
        await executeDispatch(th, turn, nextRouting, {
          actionOverride: "create_session",
          escalatedFromAttempt: dispatch.attempt,
          escalationReason: plan.reason,
          ...(canHandoffQuota ? { infraRecoveryReason: "hourly_quota_exhausted" } :
            canRollOver ? { infraRecoveryReason: "context_overflow_rollover" } : {}),
        });
        return;
      } catch (err) {
        turn.status = getAssistantDispatchOutcome(dispatch) || "failed";
        turn.errorText = safeTrim(err?.message || "Auto-escalation failed", 320);
        dispatch.progressText = L(
          lang,
          "Auto-escalation failed: " + turn.errorText,
          "自动升级失败：" + turn.errorText
        );
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
        return;
      }
    }

    turn.status = getAssistantDispatchOutcome(dispatch) || "needs_review";
    turn.updatedAtMs = nowMs();
    th.updatedAtMs = nowMs();
    saveStore();
    emit("assistant.acceptance.updated", {
      threadId: th.id,
      turnId: turn.id,
      attempt: dispatch.attempt,
      acceptance: dispatch.acceptance,
      turn,
    });
    emit("assistant.thread.updated", { thread: summarizeThread(th) });
  }

  function handleWorkerBroadcastEvent(evt) {
    if (!evt || !evt.runId) return;
    const ref = trackedRuns.get(evt.runId);
    if (!ref) return;
    const th = getThread(ref.threadId);
    if (!th) return;
    const turn = (th.turns || []).find((t) => t.id === ref.turnId);
    if (!turn) return;
    const dispatch = (turn.dispatches || []).find((d) => d.attempt === ref.attempt);
    if (!dispatch) return;

    const lang = turn.lang || "en";
    let changed = false;
    let urgent = false;
    if (evt.sessionId && !dispatch.sessionId) {
      dispatch.sessionId = String(evt.sessionId);
      changed = true;
      urgent = true;
    }
    const type = String(evt.type || "");
    if (type === "session.updated" && evt.session) {
      const model = evt.session.model;
      const reasoningEffort = evt.session.reasoningEffort ?? evt.session.thinking;
      if (model && dispatch.model !== model) {
        dispatch.model = model;
        changed = true;
      }
      if (typeof reasoningEffort === "string" && dispatch.reasoningEffort !== reasoningEffort) {
        dispatch.reasoningEffort = reasoningEffort;
        changed = true;
      }
    }
    if (type === "message.delta" && typeof evt.text === "string") {
      const prevPreview = dispatch.replyPreview;
      const prevProgress = dispatch.progressText;
      updateReplyPreview(dispatch, evt.text, lang);
      dispatch.progressText = toPlainPreview(evt.text, 110);
      if (dispatch.replyPreview !== prevPreview || dispatch.progressText !== prevProgress) {
        changed = true;
      }
    } else if (type === "message.created" || type === "message.completed") {
      if (evt.message?.role === "tool") {
        const nextProgress = toPlainPreview(evt.message.title || evt.message.text || "tool", 90);
        if (dispatch.progressText !== nextProgress) {
          dispatch.progressText = nextProgress;
          changed = true;
        }
      } else if (evt.message?.role === "assistant" && evt.message.text) {
        const prevPreview = dispatch.replyPreview;
        const prevProgress = dispatch.progressText;
        updateReplyPreview(dispatch, String(evt.message.text), lang);
        dispatch.progressText = toPlainPreview(evt.message.text, 110);
        if (dispatch.replyPreview !== prevPreview || dispatch.progressText !== prevProgress) {
          changed = true;
        }
      }
    } else if (type === "interaction.created" || type === "interaction.request") {
      const nextProgress = L(lang, "Waiting for user input or approval", "子会话等待你的确认或回复");
      if (dispatch.status !== "waiting_input" || dispatch.progressText !== nextProgress) {
        dispatch.status = "waiting_input";
        dispatch.progressText = nextProgress;
        changed = true;
        urgent = true;
      }
    } else if (type === "interaction.resolved") {
      if (dispatch.status === "waiting_input") {
        dispatch.status = "running";
        dispatch.progressText = L(lang, "Input received, continuing...", "已收到回复，继续执行…");
        changed = true;
        urgent = true;
      }
    } else if (type === "turn.interrupted") {
      onTrackedRunFinished(evt.runId, {
        status: "interrupted",
        sessionId: dispatch.sessionId,
        finishedAtMs: evt.timestampMs,
      }).catch(() => {});
      return;
    }

    if (!changed) return;
    const now = nowMs();
    const lastAt = lastProgressBroadcastMs.get(evt.runId) || 0;
    if (urgent || now - lastAt >= 650) {
      lastProgressBroadcastMs.set(evt.runId, now);
      emit("assistant.dispatch.progress", {
        threadId: th.id,
        turnId: turn.id,
        attempt: dispatch.attempt,
        dispatch,
      });
    }
  }

  async function processTurnAsync(th, turn, { dispatchMode, masterModel, lang }) {
    try {
      const [ctx, sessions, providers] = await Promise.all([
        getRuntimeContext(),
        listSessions({ limit: 150 }).catch(() => []),
        ensureProviders({ force: false }),
      ]);
      const localClaude = turn.requestedHarness === "claude" && requestsLocalClaude(turn.userPrompt);
      const eligible = localClaude
        ? (ctx.adapters || []).filter((adapter) => adapter.id === "claude" && adapter.remote !== true && adapter.available)
        : ctx.adapters || [];
      if (localClaude && !eligible.length) {
        throw Object.assign(new Error(L(lang, "Local Claude Code is unavailable.", "本机 Claude Code 当前不可用。")),
          { statusCode: 503 });
      }
      const adapters = assistantImageAdapters(eligible, turn);
      const health = modelHealth.snapshot().models;
      const modelsByHarness = Object.fromEntries(Object.entries(ctx.models || {}).map(([harness, models]) => [harness,
        (Array.isArray(models) ? models : []).map((model) => {
          const entry = health[modelHealth.keyFor(harness, model.id)];
          return entry?.cooldownBlocked ? { ...model, healthBlocked: true } : model;
        }),
      ]));
      const workspaces = ctx.workspaces || [];
      const telemetry = extractTelemetrySnapshot(ctx);
      turn.telemetrySnapshot = telemetry;

      const availableSet = new Set(adapters.filter((a) => a && a.available).map((a) => a.id));
      const previousTurn = th.turns[th.turns.indexOf(turn) - 1];
      const previousDispatch = previousTurn?.dispatches?.at(-1);
      const namesOtherWorkspace = workspaces.some((workspace) => {
        const cwd = typeof workspace === "string" ? workspace : workspace?.path;
        return cwd && !sameWorkspacePath(cwd, previousDispatch?.cwd) &&
          (turn.userPrompt.toLowerCase().includes(cwd.toLowerCase()) ||
            namesWorkspace(turn.userPrompt, workspace?.name || path.basename(cwd)));
      });
      const requestedHarness = turn.requestedHarness || detectRequestedHarness(turn.userPrompt);
      const namedCwd = extractExplicitWorkspacePath(turn.userPrompt);
      const handoffSource = requestedHarness && previousDispatch?.sessionId && requestedHarness !== previousDispatch.harness &&
        path.isAbsolute(previousDispatch.cwd || "") && !namesOtherWorkspace &&
        (!namedCwd || sameWorkspacePath(namedCwd, previousDispatch.cwd)) &&
        (explicitlyContinuesLinkedWork(turn.userPrompt) ||
          /^(?:请(?:你)?|麻烦(?:你)?|直接|帮我|那你|请将|把[^。！？\n]{1,40})*\s*(?:转接(?:给|到)|切换到|(?:please\s+)?hand off\b)/i.test(turn.userPrompt))
        ? previousDispatch : null;
      if (handoffSource) {
        if (!TERMINAL_DISPATCH_STATUSES.has(handoffSource.status) || handoffSource.requiresNativeReview) {
          throw Object.assign(new Error(L(lang, "The original native session is still active or requires review.",
            "原任务的原生会话尚未结束，任务未转接。")), { statusCode: 409 });
        }
        turn.repairSourcePrompt = taskScopePrompt(previousTurn);
      }
      const repairSource = previousDispatch?.sessionId && previousTurn.routing &&
        previousDispatch.harness === previousTurn.routing.harness &&
        (!turn.requestedHarness || turn.requestedHarness === previousDispatch.harness) &&
        !namesOtherWorkspace && !requestsExactOutput(previousTurn.userPrompt) &&
        requestsRepairFollowup(turn.userPrompt, taskScopePrompt(previousTurn)) ? previousDispatch : null;
      if (repairSource) {
        turn.repairSourcePrompt = taskScopePrompt(previousTurn);
        const originalIntent = inspectTaskIntent(turn.repairSourcePrompt);
        if (originalIntent.readOnly || originalIntent.planOnly || ["read-only", "plan"].includes(previousTurn.routing.mode)) {
          throw new Error(L(lang, "The original task authorized inspection or planning. Applying a change requires an explicit scope update.",
            "原任务只授权查看或规划，实际修改需要明确更新授权范围。"));
        }
        const current = sessions.find((session) => session.harness === repairSource.harness && session.id === repairSource.sessionId);
        const currentCwd = current?.projectCwd ?? current?.cwd;
        if (current?.archived || current?.canReply === false || !availableSet.has(repairSource.harness) ||
            (currentCwd && !sameWorkspacePath(currentCwd, repairSource.cwd))) {
          throw new Error(L(lang, "The original session is unavailable in its original workspace.",
            "上一轮原生会话已无法在原工作区继续。"));
        }
      }
      const scopePrompt = taskScopePrompt(turn);
      const requestedContinuation = explicitlyContinuesLinkedWork(turn.userPrompt) || requestsSameNativeSession(turn.userPrompt)
        ? latestLinkedAssistantSession(th) : "";
      const ranked = rankExistingSessions({
        prompt: turn.userPrompt,
        sessions: sessions.filter((session) => (!turn.requestedHarness || session.harness === turn.requestedHarness) &&
          (refersToAssistantProject(turn.userPrompt) || !isHubWorkspace(session.projectCwd ?? session.cwd) ||
            requestedContinuation === session.harness + ":" + session.id)),
        thread: th,
        availableHarnessIds: availableSet,
        workspaceCwd: requestedWorkspacePath(scopePrompt, workspaces),
        limit: 16,
      });
      if (repairSource && !ranked.some((candidate) =>
        candidate.harness === repairSource.harness && candidate.sessionId === repairSource.sessionId)) {
        ranked.unshift({
          ...repairSource,
          title: repairSource.sessionTitle,
          online: true,
          linkedToCurrentAssistantThread: true,
        });
      }
      const enriched = await enrichTopCandidatesWithSnippets(ranked, 6);

      const spec = resolveEffectiveMasterSpec(masterModel, providers);
      let rawDecision = null;
      if (repairSource) {
        rawDecision = {
          ...previousTurn.routing,
          outcomeCriteria: currentRepairCriteria(previousTurn.routing?.outcomeCriteria, turn.userPrompt),
          action: "continue_session",
          targetSessionId: repairSource.sessionId,
          model: repairSource.model,
          reasoningEffort: repairSource.reasoningEffort,
          promptToWorker: turn.userPrompt,
          assistantReply: "",
          contextMatchReason: L(lang, "User requested a correction to the same task; resuming its native session.",
            "用户要求继续修复上一轮任务，沿用相同的原生会话与授权范围。"),
        };
        turn.masterModelUsed = "builtin:heuristic";
      } else if (spec && spec.provider !== "builtin") {
        const messages = buildRoutingMessages({
          prompt: turn.userPrompt,
          thread: th,
          adapters,
          modelsByHarness,
          modelScoring: assistantConfig.modelScoring,
          workspaces,
          telemetry,
          candidates: enriched,
          imageCount: turn.images?.length || 0,
          lang,
        });
        try {
          const llmRes = await callMasterLlm({ spec, messages, timeoutMs: 75_000 });
          turn.masterModelUsed = llmRes.modelUsed;
          rawDecision = parseRoutingDecision(llmRes.text, enriched);
          if (!rawDecision) {
            throw new Error(
              L(
                lang,
                "Master router did not return a valid routing decision; task was not dispatched.",
                "主调度模型未返回有效的路由决策，任务尚未派发。"
              )
            );
          }
        } catch (err) {
          if (!store.preferences.autoFallbackMaster) throw err;
          turn.masterFallbackUsed = true;
          turn.masterFallbackReason = err?.message || String(err);
          turn.masterModelUsed = "builtin:heuristic";
        }
      } else {
        turn.masterModelUsed = "builtin:heuristic";
      }

      if (!rawDecision) {
        rawDecision = buildHeuristicRoutingDecision({
          prompt: turn.userPrompt,
          adapters,
          modelsByHarness,
          modelScoring: assistantConfig.modelScoring,
          workspaces,
          telemetry,
          candidates: enriched,
          lang,
        });
      }

      if (turn.images?.length || localClaude) {
        rawDecision = {
          ...rawDecision,
          action: rawDecision.action === "direct_reply" ? "create_session" : rawDecision.action,
          ...(localClaude ? { harness: "claude" } : {}),
          assistantReply: "",
          directAnswer: "",
          promptToWorker: turn.userPrompt,
        };
      }
      const normalized = validateAndNormalizeRoutingDecision({
        rawDecision: handoffSource ? { ...rawDecision, action: "create_session", targetSessionId: "" } : rawDecision,
        prompt: scopePrompt,
        adapters,
        modelsByHarness,
        modelScoring: assistantConfig.modelScoring,
        workspaces,
        telemetry,
        candidates: enriched,
        sessionInventory: sessions,
        explicitHarness: handoffSource ? requestedHarness : turn.requestedHarness || "",
        explicitWorkspace: Boolean(repairSource),
        inheritedWorkspaceCwd: handoffSource?.cwd || "",
        inheritedWorkspaceHarness: handoffSource?.harness || "",
        explicitMode: Boolean(repairSource && rawDecision.mode),
        explicitModel: Boolean(repairSource && rawDecision.model),
        explicitEffort: Boolean(repairSource && rawDecision.reasoningEffort),
        lang,
      });
      if (handoffSource) normalized.handoffReference = handoffSessionRef(handoffSource);
      if (repairSource && (normalized.action !== "continue_session" || normalized.harness !== repairSource.harness ||
          normalized.targetSessionId !== repairSource.sessionId || !samePath(normalized.projectCwd, repairSource.cwd))) {
        throw new Error(L(lang, "The original session cannot satisfy the current task constraints.",
          "本轮约束与上一轮原生会话不兼容。"));
      }
      if (requestsSameNativeSession(turn.userPrompt) && normalized.action !== "continue_session") {
        throw new Error(L(lang, "The requested native session is unavailable. No task was submitted.",
          "没有可继续的指定原生会话，任务尚未提交。"));
      }
      addRepairCriterion(turn, normalized);
      if (turn.images?.length) normalized.promptToWorker = turn.userPrompt;

      turn.routing = normalized;
      turn.assistantReply = normalized.assistantReply;
      if (!th.titleLocked && th.turns.length === 1) {
        const generated = normalized.titleForNewSession;
        if (generated && !isPromptDerivedTitle(generated, turn.userPrompt)) th.title = generated;
      }

      if (normalized.action === "direct_reply") {
        turn.status = "direct_replied";
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
        return;
      }

      if (dispatchMode === "plan") {
        turn.status = "awaiting_confirm";
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
        return;
      }

      await executeDispatch(th, turn, normalized);
    } catch (err) {
      turn.status = "error";
      turn.errorText = err?.message || String(err);
      turn.updatedAtMs = nowMs();
      th.updatedAtMs = nowMs();
      saveStore();
      emit("assistant.turn.updated", { threadId: th.id, turn });
      emit("assistant.thread.updated", { thread: summarizeThread(th) });
    }
  }

  function submitUserMessage(threadId, body = {}) {
    const prompt = safeTrim(body.prompt, 16000);
    if (body.images !== undefined && !Array.isArray(body.images)) {
      throw Object.assign(new Error("Invalid image attachments / 图片数据无效"), { statusCode: 400 });
    }
    const hasImages = Boolean(body.images?.length);
    const clientRequestId = body.clientRequestId;
    let requestDigest = "";
    if (clientRequestId !== undefined) {
      if (typeof clientRequestId !== "string" || !/^[a-f0-9]{32}$/i.test(clientRequestId)) {
        throw Object.assign(new Error("Invalid message request ID / 消息请求标识无效"), { statusCode: 400 });
      }
      const lang = isZh(body.lang) ? "zh" : "en";
      requestDigest = crypto.createHash("sha256").update(JSON.stringify([
        threadId, prompt, body.images, body.harness, body.masterModel, body.dispatchMode, body.autoEscalate, lang,
      ])).digest("hex");
      const prior = getMessageReceipt(clientRequestId);
      if (prior) {
        if (prior.turn.requestDigest !== requestDigest) {
          throw Object.assign(new Error("Message request ID already used for different content / 消息请求标识已用于不同内容"), { statusCode: 409 });
        }
        return { ...prior, done: Promise.resolve() };
      }
    }
    if (!prompt && !hasImages) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }
    const lang = isZh(body.lang) ? "zh" : "en";
    const existing = threadId ? getThread(threadId) : null;
    if (threadId && !existing) {
      throw Object.assign(new Error(L(lang, "Assistant thread not found", "未找到对应的统一助手对话")), { statusCode: 404 });
    }
    const title = prompt ? buildSessionTitle(prompt, lang) : L(lang, "Image message", "图片消息");
    const th = existing || newThreadRecord(title);

    const masterModel = safeTrim(body.masterModel) || store.preferences.masterModel;
    const dispatchMode =
      body.dispatchMode === "auto" || body.dispatchMode === "plan"
        ? body.dispatchMode
        : store.preferences.dispatchMode;
    const now = nowMs();
    const id = "turn_" + crypto.randomUUID().slice(0, 12);
    const owner = { threadId: th.id, turnId: id };
    const images = hasImages ? prepareTurnImages?.(body.images, { ...owner, text: prompt, createdAtMs: now }) : null;
    if (hasImages && (!Array.isArray(images) || images.length !== body.images.length || !loadTurnImages)) {
      removeTurnImages?.(images, owner);
      throw Object.assign(new Error("Could not save all attached images / 无法保存全部图片"), { statusCode: 507 });
    }
    const previousTitle = th.title;
    const previousUpdated = th.updatedAtMs;
    const previousAutoEscalate = store.preferences.autoEscalate;
    if (typeof body.autoEscalate === "boolean") store.preferences.autoEscalate = body.autoEscalate;
    const turn = {
      id,
      lang,
      createdAtMs: now,
      updatedAtMs: now,
      userPrompt: prompt,
      ...(clientRequestId ? { clientRequestId, requestDigest } : {}),
      dispatchMode,
      ...(hasImages ? {
        images: images.map(({ url, mimeType, bytes, alt }) => ({ url, mimeType, bytes, alt })),
        ...(body.harness ? { requestedHarness: safeTrim(body.harness, 100) } : {}),
      } : {}),
      ...(!body.harness && requestsLocalClaude(prompt) ? { requestedHarness: "claude" } : {}),
      status: "routing",
      masterModelRequested: masterModel,
      masterModelUsed: "",
      masterFallbackUsed: false,
      masterFallbackReason: "",
      assistantReply: "",
      routing: null,
      telemetrySnapshot: null,
      dispatches: [],
      errorText: "",
    };
    if (!existing) store.threads.unshift(th);
    th.turns.push(turn);
    if (!th.titleLocked && th.turns.length === 1) {
      th.title = title;
    }
    th.updatedAtMs = now;
    try {
      saveStore({ requirePersistence: hasImages || Boolean(clientRequestId) });
    } catch (error) {
      th.turns.pop();
      th.title = previousTitle;
      th.updatedAtMs = previousUpdated;
      if (!existing) store.threads = store.threads.filter((item) => item !== th);
      store.preferences.autoEscalate = previousAutoEscalate;
      removeTurnImages?.(images, owner);
      throw error;
    }
    emit("assistant.turn.updated", { threadId: th.id, turn });
    emit("assistant.thread.updated", { thread: summarizeThread(th) });

    const done = processTurnAsync(th, turn, { dispatchMode, masterModel, lang });
    return { thread: th, turn, done };
  }

  async function confirmTurnDispatch(threadId, turnId, overrides = {}) {
    const th = getThread(threadId);
    if (!th) {
      const err = new Error("Assistant thread not found");
      err.statusCode = 404;
      throw err;
    }
    const turn = (th.turns || []).find((t) => t.id === turnId);
    if (!turn || !turn.routing) {
      const err = new Error("Pending routing plan not found");
      err.statusCode = 404;
      throw err;
    }
    if (turn.status !== "awaiting_confirm" || confirmingTurns.has(turnId)) {
      throw Object.assign(new Error("This dispatch has already been confirmed / 此轮已确认或正在确认派活"), { statusCode: 409 });
    }
    if (overrides.harness && overrides.harness !== "codex" && inspectTaskIntent(taskScopePrompt(turn)).offline) {
      throw offlineWorkerRequired(turn.lang);
    }
    confirmingTurns.add(turnId);
    try {
    const ctx = await getRuntimeContext().catch(() => ({ adapters: [], models: {}, workspaces: [] }));
    const switchedHarness =
      Boolean(overrides.harness) && overrides.harness !== turn.routing.harness;
    const selectedCwd = safeTrim(overrides.projectCwd ?? turn.routing.projectCwd);
    const inheritedWorkspaceCwd = (switchedHarness || overrides.projectCwd !== undefined) && path.isAbsolute(selectedCwd)
      ? selectedCwd : "";
    const mergedRaw = {
      ...turn.routing,
      ...(switchedHarness
        ? {
            action: overrides.action || "create_session",
            targetSessionId: "",
            targetSessionTitle: "",
            model: overrides.model || "",
            reasoningEffort: "",
            mode: overrides.mode || "",
            networkAccess: undefined,
          }
        : {}),
      ...(overrides.action && !switchedHarness ? { action: overrides.action } : {}),
      ...(overrides.harness ? { harness: overrides.harness } : {}),
      ...(overrides.projectCwd !== undefined ? { projectCwd: overrides.projectCwd } : {}),
      ...(overrides.model !== undefined ? {
        model: overrides.model,
        ...(overrides.model !== turn.routing.model ? { reasoningEffort: "" } : {}),
      } : {}),
      ...(overrides.reasoningEffort !== undefined
        ? { reasoningEffort: overrides.reasoningEffort }
        : {}),
      ...(overrides.mode ? { mode: overrides.mode } : {}),
      ...(overrides.targetSessionId !== undefined
        ? { targetSessionId: overrides.targetSessionId }
        : {}),
      ...(overrides.promptToWorker ? { promptToWorker: overrides.promptToWorker } : {}),
    };
    const continuingPlan = mergedRaw.action === "continue_session";
    const inheritsSessionWorkspace = !continuingPlan && overrides.projectCwd === undefined &&
      turn.routing.action === "continue_session";
    const sourcePlan = continuingPlan ? mergedRaw : inheritsSessionWorkspace ? turn.routing : null;
    let confirmedSource = null;
    if (sourcePlan?.targetSessionId) {
      const sourceKey = sourcePlan.harness + ":" + sourcePlan.targetSessionId;
      const priorSession = latestLinkedAssistantSession({ turns: th.turns.slice(0, th.turns.indexOf(turn)) });
      const linkedContinuation = priorSession === sourceKey &&
        (explicitlyContinuesLinkedWork(turn.userPrompt) || requestsSameNativeSession(turn.userPrompt));
      const liveCheck = await getSessionDetail?.(sourcePlan.harness, sourcePlan.targetSessionId, { limit: 1 }).catch(() => null);
      const native = liveCheck?.session;
      const nativeCwd = native?.projectCwd ?? native?.cwd;
      if (nativeCwd && sourcePlan.projectCwd && !sameWorkspacePath(nativeCwd, sourcePlan.projectCwd)) {
        throw Object.assign(new Error(L(turn.lang, "The native session workspace differs from the confirmed directory.",
          "原生会话的工作区与已确认的目录不同，任务尚未提交。")), { statusCode: 409 });
      }
      if (continuingPlan && (native?.archived || native?.canReply === false || liveCheck?.canReply === false)) {
        throw Object.assign(new Error(L(turn.lang, "The native session is archived or cannot accept new tasks.",
          "原生会话已归档或暂不可续接，任务尚未提交。")), { statusCode: 409 });
      }
      confirmedSource = {
        harness: sourcePlan.harness,
        sessionId: sourcePlan.targetSessionId,
        title: native?.title || sourcePlan.targetSessionTitle || "",
        cwd: nativeCwd || sourcePlan.projectCwd || "",
        projectName: sourcePlan.projectName || "",
        model: native?.model,
        reasoningEffort: native?.reasoningEffort || native?.thinking,
        linkedToCurrentAssistantThread: linkedContinuation,
        online: true,
      };
      if (!(continuingPlan && overrides.targetSessionId !== undefined) && !turn.repairSourcePrompt &&
          !linkedContinuation && !matchingSessionTopics(turn.userPrompt, confirmedSource).length) {
        throw Object.assign(new Error(L(turn.lang, "The saved native session could not be matched to the current task.",
          "已保存的派活计划无法确认原生会话与本轮目标相关，任务尚未提交。")), { statusCode: 409 });
      }
    }
    const candidates = continuingPlan && confirmedSource ? [confirmedSource] : [];
    const normalized = validateAndNormalizeRoutingDecision({
      rawDecision: turn.images?.length && mergedRaw.action === "direct_reply"
        ? { ...mergedRaw, action: "create_session" } : mergedRaw,
      prompt: taskScopePrompt(turn),
      adapters: assistantImageAdapters(ctx.adapters || [], turn, overrides.harness || turn.requestedHarness),
      modelsByHarness: ctx.models || {},
      modelScoring: assistantConfig.modelScoring,
      workspaces: ctx.workspaces || [],
      telemetry: extractTelemetrySnapshot(ctx),
      candidates,
      explicitHarness: overrides.harness || turn.requestedHarness || "",
      explicitWorkspace: Boolean(turn.repairSourcePrompt) || overrides.projectCwd !== undefined || overrides.targetSessionId !== undefined,
      inheritedWorkspaceCwd,
      inheritedWorkspaceHarness: switchedHarness && overrides.projectCwd === undefined ? turn.routing.harness : "",
      explicitMode: Boolean(overrides.mode || (turn.repairSourcePrompt && turn.routing.mode)),
      explicitModel: overrides.model !== undefined,
      explicitEffort: overrides.reasoningEffort !== undefined,
      explicitWorkerPrompt: Boolean(overrides.promptToWorker),
      lang: turn.lang || "en",
    });
    if (mergedRaw.action === "continue_session" && (normalized.action !== "continue_session" ||
        normalized.targetSessionId !== mergedRaw.targetSessionId || normalized.harness !== mergedRaw.harness)) {
      throw Object.assign(new Error(L(turn.lang, "The confirmed native session cannot accept this task.",
        "已确认的原生会话无法续接，任务尚未提交。")), { statusCode: 409 });
    }
    if (turn.repairSourcePrompt && turn.routing.action === "continue_session" && (normalized.action !== "continue_session" ||
        normalized.harness !== turn.routing.harness || normalized.targetSessionId !== turn.routing.targetSessionId ||
        !samePath(normalized.projectCwd, turn.routing.projectCwd))) {
      throw Object.assign(new Error(L(turn.lang, "The correction must keep the original session and workspace.",
        "同一任务的纠正需要继续原生会话和原工作区。")), { statusCode: 409 });
    }
    if (normalized.action === "create_session" && sameWorkspacePath(normalized.projectCwd, turn.routing.projectCwd)) {
      const sourceReference = switchedHarness && inheritsSessionWorkspace ? handoffSessionRef(confirmedSource) : "";
      const handoffReference = sourceReference || turn.routing.handoffReference;
      if (handoffReference) normalized.handoffReference = handoffReference;
    }
    addRepairCriterion(turn, normalized);
    turn.routing = normalized;
    turn.dispatchConfirmed = true;
    const dispatch = await executeDispatch(th, turn, normalized, { workerPromptOverride: safeTrim(overrides.promptToWorker) });
    return { thread: th, turn, dispatch };
    } finally {
      confirmingTurns.delete(turnId);
    }
  }

  async function escalateTurn(threadId, turnId, overrides = {}) {
    const th = getThread(threadId);
    if (!th) {
      const err = new Error("Assistant thread not found");
      err.statusCode = 404;
      throw err;
    }
    const turn = (th.turns || []).find((t) => t.id === turnId);
    if (!turn) {
      const err = new Error("Assistant turn not found");
      err.statusCode = 404;
      throw err;
    }
    const lang = turn.lang || "en";
    const intent = inspectTaskIntent(taskScopePrompt(turn));
    const lastDispatch = Array.isArray(turn.dispatches) ? turn.dispatches.at(-1) || null : null;
    const ctx = await getRuntimeContext().catch(() => ({ adapters: [], models: {}, workspaces: [] }));
    let escalationAdapters = assistantImageAdapters(ctx.adapters || [], turn, overrides.harness || turn.requestedHarness);
    const offlineMode = intent.offline
      ? offlineWorkerMode(intent, overrides.mode || turn.routing?.mode)
      : "";
    if (offlineMode) {
      escalationAdapters = escalationAdapters.filter((adapter) => supportsOfflineWorker(adapter, offlineMode));
      if (!escalationAdapters.length) throw offlineWorkerRequired(lang);
    } else if (intent.readOnly) {
      escalationAdapters = escalationAdapters.filter(
        (adapter) => adapter?.available !== false && adapterSupportsMode(adapter, "read-only")
      );
      if (escalationAdapters.length === 0) {
        const err = new Error(
          L(
            lang,
            "No online engine supports read-only mode for escalation.",
            "当前没有支持只读模式的在线引擎，无法升级派活。"
          )
        );
        err.statusCode = 415;
        throw err;
      }
    }
    const suggestedPlan = lastDispatch?.acceptance?.escalationPlan;
    const requestedHarness = safeTrim(overrides.harness);
    const previousPlanHarness = suggestedPlan?.harness || lastDispatch?.harness || turn.routing?.harness || "";
    const switchedFromSuggested =
      Boolean(requestedHarness) && Boolean(suggestedPlan?.harness) && requestedHarness !== suggestedPlan.harness;
    const suggested =
      suggestedPlan &&
      !switchedFromSuggested &&
      (!turn.images?.length || escalationAdapters.some((adapter) => adapter.id === suggestedPlan.harness)) &&
      (!(intent.readOnly || intent.offline) || escalationAdapters.some((adapter) => adapter.id === suggestedPlan.harness))
        ? suggestedPlan
        : null;
    const lastReplyEmpty =
      lastDispatch?.status === "completed" && !String(lastDispatch?.replyPreview || "").trim();
    const lastBrokenToolBridge = Boolean(lastDispatch?.brokenToolBridge);
    const isLastRuntimeErr = lastDispatch?.status === "error" || lastReplyEmpty || lastBrokenToolBridge;
    const failedModelsInTurn = isLastRuntimeErr
      ? [...new Set(
          turn.dispatches
            .filter((d) => d.status === "error" || d.emptyOutput || d.brokenToolBridge)
            .map((d) => d.model)
            .filter(Boolean)
        )]
      : null;
    const fallback = buildDefaultEscalationBackup({
      currentHarness: lastDispatch?.harness || turn.routing?.harness || "demo",
      currentModel: lastDispatch?.model || turn.routing?.model || "",
      currentEffort: lastDispatch?.reasoningEffort || turn.routing?.reasoningEffort || "",
      adapters: escalationAdapters,
      modelsByHarness: ctx.models || {},
      modelScoring: assistantConfig.modelScoring,
      failureKind: isLastRuntimeErr ? "runtime_error" : "reasoning_gap",
      excludeModels: failedModelsInTurn,
      excludeAcrossHarnesses: lastBrokenToolBridge,
      lang,
    });

    const targetHarness = requestedHarness || suggested?.harness || fallback.harness;
    if (offlineMode && !escalationAdapters.some((adapter) => adapter.id === targetHarness)) {
      throw offlineWorkerRequired(lang);
    }
    const targetDesc = escalationAdapters.find((a) => a.id === targetHarness) ||
      (ctx.adapters || []).find((a) => a.id === targetHarness);
    const requestedMode = overrides.mode ? validateExplicitWorkerMode(targetDesc, overrides.mode, lang) : "";
    if (intent.readOnly) {
      if (targetDesc && !adapterSupportsMode(targetDesc, "read-only")) {
        const err = new Error(
          L(
            lang,
            "Selected escalation engine does not support read-only mode.",
            "所选升级引擎不支持只读模式，已拒绝降级为可写模式。"
          )
        );
        err.statusCode = 415;
        throw err;
      }
    }
    const sourceCwd = [lastDispatch?.cwd, turn.routing?.projectCwd].find((cwd) => path.isAbsolute(cwd || ""));
    const requestedCwd = safeTrim(overrides.projectCwd ?? sourceCwd);
    const sourceHarness = lastDispatch?.harness || turn.routing?.harness;
    if (sourceCwd && overrides.projectCwd === undefined && !canUseInheritedWorkspace(targetHarness, targetDesc, sourceHarness)) {
      throw Object.assign(new Error(L(lang, "The target harness cannot use the original workspace.",
        "目标引擎无法使用原工作区，任务尚未提交。")), { statusCode: 415 });
    }
    const ws = path.isAbsolute(requestedCwd)
      ? requireHandoffWorkspace(requestedCwd, lang, getHarnessProfile(targetHarness, targetDesc).isRemote) : resolveWorkspacePath(
      overrides.projectCwd ?? (sourceCwd || suggested?.projectCwd || lastDispatch?.cwd || turn.routing?.projectCwd || ""),
      ctx.workspaces || [],
      turn.userPrompt,
      overrides.projectCwd !== undefined
    );
    const crossHarness = Boolean(
      targetHarness && previousPlanHarness && targetHarness !== previousPlanHarness
    );
    const targetModel = overrides.model !== undefined ? safeTrim(overrides.model) :
      suggested?.model ||
      (targetHarness === fallback.harness
        ? fallback.model
        : pickBestModelForHarness(
            targetHarness,
            ctx.models || {},
            turn.routing?.difficulty || "hard",
            assistantConfig.modelScoring
          ).model);
    const targetEffort = resolveWorkerEffort({
      requested: overrides.reasoningEffort ?? (targetModel === suggested?.model && targetHarness === suggested?.harness
        ? suggested.reasoningEffort
        : targetModel === fallback.model && targetHarness === fallback.harness ? fallback.reasoningEffort : ""),
      model: normalizeModelList(ctx.models?.[targetHarness]).find(({ id }) => id === targetModel),
      adapter: targetDesc,
      difficulty: turn.routing?.difficulty || "hard",
      explicit: overrides.reasoningEffort !== undefined,
      lang,
    });
    const reasonMatchesTarget = (plan) => plan?.harness === targetHarness &&
      (!plan.model || plan.model === targetModel) &&
      (!plan.reasoningEffort || plan.reasoningEffort === targetEffort);
    const reason = safeTrim(overrides.reason) ||
      (reasonMatchesTarget(suggested) && suggested.reason) ||
      (reasonMatchesTarget(fallback) && fallback.reason) ||
      L(lang, "Retried with the selected engine and model.", "按实际选择的引擎和模型重新派发");
    const workerPromptOverride = safeTrim(overrides.promptToWorker);
    const handoffPrompt = suggested?.handoffPrompt || suggestedPlan?.handoffPrompt || retryInstruction(lang);

    const retryBridgeInterruption = overrides.action === "continue_session" &&
      ["interrupted", "error"].includes(lastDispatch?.status) && Number(lastDispatch?.bridgeRestartInterruptedAtMs) > 0;
    const nextMode = offlineMode || (intent.readOnly
      ? "read-only"
      : requestedMode || (retryBridgeInterruption ? lastDispatch.workerPolicy?.mode : "") ||
        (crossHarness ? "" : turn.routing?.mode || ""));
    const continuePartial = requiresRepairEvidence(turn) && lastDispatch?.status === "completed" &&
      lastDispatch.acceptance?.verdict === "partial";
    const reuseNative = Boolean(
      (continuePartial || retryBridgeInterruption) && lastDispatch?.harness === targetHarness &&
      lastDispatch.sessionId && !lastDispatch.sessionId.startsWith("pending") && sameWorkspacePath(lastDispatch.cwd, ws.cwd) &&
      (!overrides.targetSessionId || overrides.targetSessionId === lastDispatch.sessionId) &&
      overrides.action !== "create_session"
    );
    if (retryBridgeInterruption && !reuseNative) {
      throw Object.assign(new Error(L(lang, "Resume the interrupted turn in its original session and workspace.",
        "桥接重启后的续跑必须使用原会话与工作区")), { statusCode: 409 });
    }
    const nextRouting = {
      ...(turn.routing || {}),
      action: reuseNative ? "continue_session" : "create_session",
      harness: targetHarness,
      ...(reuseNative ? {
        targetSessionId: lastDispatch.sessionId,
        targetSessionTitle: lastDispatch.sessionTitle || "",
      } : {}),
      projectCwd: ws.cwd,
      projectName: ws.projectName,
      model: targetModel,
      modelExplicit: Boolean(safeTrim(overrides.model) || (turn.routing?.harness === targetHarness && turn.routing?.model === targetModel && turn.routing?.modelExplicit)),
      modelScore: targetModel
        ? scoreModel(targetHarness, targetModel, turn.routing?.difficulty || "hard", assistantConfig.modelScoring)
        : undefined,
      reasoningEffort: targetEffort,
      mode: nextMode,
      networkAccess: retryBridgeInterruption && typeof lastDispatch.workerPolicy?.networkAccess === "boolean"
        ? lastDispatch.workerPolicy.networkAccess : workerNetworkAccess(intent, targetHarness, nextMode),
      promptToWorker: handoffPrompt,
      titleForNewSession:
        L(lang, "Escalated: ", "升级重试 · ") + promptTitle(turn.userPrompt, 24),
    };
    if (nextRouting.networkAccess === undefined) delete nextRouting.networkAccess;

    const dispatch = await executeDispatch(
      th,
      turn,
      nextRouting,
      {
        actionOverride: reuseNative ? "continue_session" : "create_session",
        escalatedFromAttempt: lastDispatch?.attempt || 1,
        escalationReason: reason,
        workerPromptOverride,
        repairContinuation: reuseNative,
        ...(retryBridgeInterruption ? { infraRecoveryReason: "bridge_restart" } : {}),
      }
    );
    return { thread: th, turn, dispatch };
  }

  async function reverifyTurn(threadId, turnId, { allowAutoEscalate = true } = {}) {
    const th = getThread(threadId);
    if (!th) {
      const err = new Error("Assistant thread not found");
      err.statusCode = 404;
      throw err;
    }
    const turn = (th.turns || []).find((t) => t.id === turnId);
    const lastDispatch = Array.isArray(turn?.dispatches) ? turn.dispatches.at(-1) : null;
    if (!turn || !lastDispatch) {
      const err = new Error("No dispatch found to re-verify");
      err.statusCode = 404;
      throw err;
    }
    if (lastDispatch.requiresNativeReview) {
      const err = new Error("Open the native session to verify which response belongs to this task.");
      err.statusCode = 409;
      throw err;
    }
    if (!TERMINAL_DISPATCH_STATUSES.has(lastDispatch.status)) {
      const err = new Error(L(turn.lang, "Wait for the worker turn to finish before verifying its result.",
        "子会话结束后即可重新验收。"));
      err.statusCode = 409;
      throw err;
    }
    await withDispatchVerification(lastDispatch, async () => {
      const detail = await loadDispatchDetail(lastDispatch);
      const nativeError = reconcileNativeDispatchError(detail, lastDispatch);
      if (nativeError) lastDispatch.progressText = L(turn.lang, "Error: ", "执行出错：") + lastDispatch.errorText;
      const { reply: nativeReply, toolSummary } = readDispatchEvidence(getDispatchTranscript(detail, lastDispatch));
      const preview = lastDispatch.replyPreview || "";
      const reply = nativeError ? "" : (nativeReply && !hasTruncationMarker(nativeReply)) ? nativeReply : (preview || nativeReply);
      const previewOnly = !nativeError && (!nativeReply || hasTruncationMarker(nativeReply)) &&
        (hasTruncationMarker(reply) || (lastDispatch.replyPreviewTruncated ?? (preview.length === MAX_REPLY_PREVIEW_CHARS)));
      if (previewOnly) lastDispatch.replyPreviewTruncated = true;
      else updateReplyPreview(lastDispatch, reply, turn.lang);
      await verifyDispatch(th, turn, lastDispatch, reply, toolSummary, { allowAutoEscalate, previewOnly });
      if (getThread(th.id) === th && turn.dispatches.at(-1) === lastDispatch && turn.status === "verifying") {
        turn.status = getAssistantDispatchOutcome(lastDispatch) || "needs_review";
        turn.updatedAtMs = nowMs();
        th.updatedAtMs = nowMs();
        saveStore();
        emit("assistant.turn.updated", { threadId: th.id, turn });
        emit("assistant.thread.updated", { thread: summarizeThread(th) });
      }
    });
    return { thread: th, turn };
  }

  async function stopTurnDispatch(threadId, turnId) {
    const th = getThread(threadId);
    if (!th) {
      const err = new Error("Assistant thread not found");
      err.statusCode = 404;
      throw err;
    }
    const turn = (th.turns || []).find((t) => t.id === turnId);
    const running = turn?.dispatches?.at(-1);
    if (!running?.runId || running.acceptance || !["running", "waiting_input"].includes(running.status)) {
      const err = new Error("No active worker run to stop");
      err.statusCode = 409;
      throw err;
    }
    const result = await interruptRun(running.runId);
    if (!result || result.ok === false) {
      throw Object.assign(new Error(result?.error || "The harness did not accept the stop request"), { statusCode: 409 });
    }
    if (!running.acceptance && !["completed", "error"].includes(running.status)) {
      finalizeInterruptedDispatch(th, turn, running);
    }
    return { ok: true, result, thread: th, turn };
  }

  async function getModelScores() {
    const ctx = await resolveRuntimeContextForSnapshot({ probe: false, fresh: false });
    const capabilitiesMap = {};
    const harnessOnlineMap = {};
    for (const ad of ctx.adapters || []) {
      harnessOnlineMap[ad.id] = Boolean(ad.available);
      capabilitiesMap[ad.id] = {
        online: Boolean(ad.available),
        models: Array.isArray(ctx.models?.[ad.id]) ? ctx.models[ad.id] : [],
      };
    }
    for (const [h, list] of Object.entries(ctx.models || {})) {
      if (!capabilitiesMap[h]) {
        capabilitiesMap[h] = { online: true, models: Array.isArray(list) ? list : [] };
      }
    }
    const resolvedCfg = resolveModelScoringConfig({
      ...(assistantConfig?.modelScoring && typeof assistantConfig.modelScoring === "object"
        ? assistantConfig.modelScoring
        : {}),
      useFile: false,
    });
    return allCatalogScores({
      capabilities: capabilitiesMap,
      harnessOnline: harnessOnlineMap,
      quotaSnapshot: routingQuotaSnapshot(ctx.subscriptions) || {},
      scoringConfig: resolvedCfg,
      modelHealth,
    });
  }

  return {
    getStateSnapshot,
    getModelScores,
    listThreads,
    suggestConversationTitle,
    updateLinkedSessionTitle,
    getThread,
    getMessageReceipt,
    getModelHealthSnapshot: modelHealth.snapshot,
    createThread,
    renameThread,
    deleteThread,
    updatePreferences,
    submitUserMessage,
    confirmTurnDispatch,
    escalateTurn,
    reverifyTurn,
    stopTurnDispatch,
    settleRecoveredRun,
    markBridgeRestartRuns,
    willRecoverSession,
    handleWorkerBroadcastEvent,
  };
}

export const createUnifiedAssistantService = createUnifiedAssistantManager;

