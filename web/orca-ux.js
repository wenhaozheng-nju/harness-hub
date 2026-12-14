// Workspace UX primitives & stateful controllers for Harness Hub.
// Pure helpers are 100% Node-importable without DOM globals.
// Zero external dependencies; bilingual EN/ZH with graceful fallback strings.

import { formatRelativeTime, getLang, t } from "./i18n.js";
import { escapeHtml, shortenHomePath } from "./rich-render.js";

export const UNREAD_STORAGE_KEY = "harness_hub_unread_v1";
export const FOLLOWUP_QUEUE_STORAGE_KEY = "harness_hub_followup_queue_v1";
export const PROMPT_HISTORY_STORAGE_KEY = "harness_hub_prompt_history_v1";

const NOTIFY_COOLDOWN_MS = 10_000;
const MAX_PLAN_ITEMS = 16;
const MAX_JUMP_TICKS = 24;
const JUMP_FLASH_MS = 1200;
const BACKTICK = String.fromCharCode(96);

const KNOWN_VIEWS = new Set(["assistant", "workspace", "discovery", "skills", "memory", "launchpad"]);

const RUNNING_STATUSES = new Set(["running", "in_progress", "streaming", "starting"]);
const WAITING_STATUSES = new Set([
  "waiting",
  "waiting_input",
  "needs_input",
  "needs-you",
  "awaiting_approval",
  "pending_interaction"
]);
const ERROR_STATUSES = new Set(["error", "failed", "errored"]);
const CANCEL_STATUSES = new Set(["cancelled", "canceled", "aborted", "stopped", "interrupted"]);

const ATTENTION_RANK = {
  "needs-you": 0,
  "done-unread": 1,
  working: 2,
  error: 3,
  idle: 4
};

const FALLBACK_I18N = {
  en: {
    "orca.attention.needsYou": "Needs You",
    "orca.attention.doneUnread": "Done Unread",
    "orca.attention.working": "Working",
    "orca.attention.error": "Errored",
    "orca.attention.idle": "Idle",
    "orca.popover.title": "Activity & Notifications",
    "orca.popover.markAllRead": "Mark all read",
    "orca.popover.markAllReadHint": "Clears unread completions while preserving pending approvals.",
    "orca.popover.empty": "All caught up. No pending approvals or unread updates.",
    "orca.popover.inspectApproval": "Inspect & Respond",
    "orca.popover.approvalNotice": "Open session to inspect full payload before approving.",
    "orca.popover.open": "Open",
    "orca.popover.viewProgress": "Progress",
    "orca.popover.unnamedSession": "Session",
    "orca.popover.pendingFallback": "Approval or input required",
    "orca.popover.errorFallback": "Execution error",
    "orca.notify.needsYouTitle": "Approval needed · {title}",
    "orca.notify.doneTitle": "Completed · {title}",
    "orca.notify.doneBody": "Session finished and is ready to review.",
    "orca.queue.title": "Follow-up Queue ({count})",
    "orca.queue.runningHint": "Follow-up Queue ({count}) · Auto-sends when turn finishes",
    "orca.queue.paused": "Queue paused",
    "orca.queue.pausedDefault": "Paused after previous turn error",
    "orca.queue.pausedInterrupted": "Turn was interrupted; queue paused",
    "orca.queue.sending": "Sending queued message...",
    "orca.queue.resume": "Resume",
    "orca.queue.sendNext": "Send Next",
    "orca.queue.clear": "Clear",
    "orca.queue.steer": "⚡ Steer",
    "orca.queue.steerTitle": "Steer active run now",
    "orca.queue.moveUp": "Move up",
    "orca.queue.moveDown": "Move down",
    "orca.queue.remove": "Remove",
    "orca.plan.allDone": "All plan steps completed",
    "orca.plan.toggleAria": "Toggle plan checklist",
    "orca.progress.toolRunning": "Running tool",
    "orca.progress.reasoning": "Reasoning",
    "orca.progress.responding": "Writing response",
    "orca.progress.thinking": "Thinking",
    "orca.progress.starting": "Working",
    "orca.progress.waitingDetail": "Waiting for response...",
    "orca.jumpRail.aria": "Jump to user prompt",
    "orca.jumpRail.turnAria": "Jump to prompt #{index}",
    "orca.jumpRail.emptyPreview": "(Empty prompt)",
    "orca.diff.header": "Please address the following code review annotations ({count} note(s) across {files} file(s)):",
    "orca.diff.workspace": "Workspace",
    "orca.diff.branch": "Branch",
    "orca.diff.sideAdd": "+ added",
    "orca.diff.sideDel": "- removed",
    "orca.diff.sideCtx": "context",
    "orca.diff.fileNote": "File note",
    "orca.diff.unspecifiedFile": "(unspecified file)",
    "orca.diff.commentLabel": "Note",
    "orca.diff.footer": "Apply each requested change carefully and summarize your updates and verification."
  },
  zh: {
    "orca.attention.needsYou": "待你确认",
    "orca.attention.doneUnread": "已完成未读",
    "orca.attention.working": "运行中",
    "orca.attention.error": "执行异常",
    "orca.attention.idle": "空闲",
    "orca.popover.title": "活动与通知",
    "orca.popover.markAllRead": "全部已读",
    "orca.popover.markAllReadHint": "仅清除已完成未读项，保留全部待审批请求。",
    "orca.popover.empty": "全部已处理完毕，暂无待确认或未读更新。",
    "orca.popover.inspectApproval": "查看详情并审批",
    "orca.popover.approvalNotice": "进入会话核对完整内容后再决定是否批准。",
    "orca.popover.open": "打开",
    "orca.popover.viewProgress": "进度",
    "orca.popover.unnamedSession": "会话",
    "orca.popover.pendingFallback": "需要你的审批或输入",
    "orca.popover.errorFallback": "执行出现异常",
    "orca.notify.needsYouTitle": "待你确认 · {title}",
    "orca.notify.doneTitle": "已完成 · {title}",
    "orca.notify.doneBody": "会话已运行完成，可返回查看结果。",
    "orca.queue.title": "后续队列 ({count})",
    "orca.queue.runningHint": "后续队列 ({count}) · 本轮结束后自动发送",
    "orca.queue.paused": "队列已暂停",
    "orca.queue.pausedDefault": "上一轮执行异常，已自动暂停队列",
    "orca.queue.pausedInterrupted": "当前轮次已停止，队列已暂停",
    "orca.queue.sending": "正在发送队列消息...",
    "orca.queue.resume": "继续发送",
    "orca.queue.sendNext": "发送下一条",
    "orca.queue.clear": "清空",
    "orca.queue.steer": "⚡ 插队",
    "orca.queue.steerTitle": "立即插队引导当前运行",
    "orca.queue.moveUp": "上移",
    "orca.queue.moveDown": "下移",
    "orca.queue.remove": "移除",
    "orca.plan.allDone": "计划条目已全部完成",
    "orca.plan.toggleAria": "展开或折叠计划清单",
    "orca.progress.toolRunning": "正在执行工具",
    "orca.progress.reasoning": "正在推理",
    "orca.progress.responding": "正在生成回复",
    "orca.progress.thinking": "正在思考",
    "orca.progress.starting": "正在处理",
    "orca.progress.waitingDetail": "等待响应中...",
    "orca.jumpRail.aria": "快速跳转到用户提问",
    "orca.jumpRail.turnAria": "跳转到第 {index} 条提问",
    "orca.jumpRail.emptyPreview": "（空消息）",
    "orca.diff.header": "请按以下 Diff 评审批注逐项修改代码（共 {count} 条，涉及 {files} 个文件）：",
    "orca.diff.workspace": "工作区",
    "orca.diff.branch": "分支",
    "orca.diff.sideAdd": "+ 新增行",
    "orca.diff.sideDel": "- 删除行",
    "orca.diff.sideCtx": "上下文",
    "orca.diff.fileNote": "文件批注",
    "orca.diff.unspecifiedFile": "（未指定文件）",
    "orca.diff.commentLabel": "修改说明",
    "orca.diff.footer": "请逐条定位上述文件与行号完成修改，并在完成后说明每处变更与验证结果。"
  }
};

function interpolate(template, vars) {
  if (!vars || typeof vars !== "object") return template;
  return String(template).replace(/\{(\w+)\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null
      ? String(vars[key])
      : ""
  );
}

function tr(key, vars = null, lang = getLang()) {
  const activeLang = lang === "zh" ? "zh" : "en";
  const fromHost = t(key, vars, activeLang);
  if (fromHost !== key) return fromHost;
  const fallbackTable = FALLBACK_I18N[activeLang] || FALLBACK_I18N.en;
  const template = Object.prototype.hasOwnProperty.call(fallbackTable, key)
    ? fallbackTable[key]
    : (Object.prototype.hasOwnProperty.call(FALLBACK_I18N.en, key) ? FALLBACK_I18N.en[key] : key);
  return interpolate(template, vars);
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    }
  };
}

function resolveStorage(candidate) {
  if (
    candidate &&
    typeof candidate.getItem === "function" &&
    typeof candidate.setItem === "function"
  ) {
    return candidate;
  }
  try {
    if (typeof globalThis !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {}
  return createMemoryStorage();
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

export function sessionKeyOf(sessionOrHarness, id) {
  if (sessionOrHarness && typeof sessionOrHarness === "object") {
    const harness = String(sessionOrHarness.harness || "").trim();
    const sid = String(sessionOrHarness.id ?? sessionOrHarness.sessionId ?? sessionOrHarness.threadId ?? "").trim();
    return harness && sid ? harness + ":" + sid : sid || harness;
  }
  const harness = String(sessionOrHarness || "").trim();
  const sid = String(id || "").trim();
  return harness && sid ? harness + ":" + sid : sid || harness;
}

function extractPendingKeySet(pendingInteractions) {
  const keys = new Set();
  if (!pendingInteractions) return keys;
  if (pendingInteractions instanceof Set) {
    for (const item of pendingInteractions) {
      if (typeof item === "string" && item.trim()) {
        keys.add(item.trim());
      } else if (item && typeof item === "object") {
        const k = sessionKeyOf(item.harness, item.sessionId || item.threadId || item.id);
        if (k) keys.add(k);
      }
    }
    return keys;
  }
  if (pendingInteractions instanceof Map) {
    for (const [k, v] of pendingInteractions.entries()) {
      if (v && k) keys.add(String(k));
    }
    return keys;
  }
  if (Array.isArray(pendingInteractions)) {
    for (const item of pendingInteractions) {
      if (typeof item === "string" && item.trim()) {
        keys.add(item.trim());
      } else if (item && typeof item === "object") {
        const k = sessionKeyOf(item.harness, item.sessionId || item.threadId || item.id);
        if (k) keys.add(k);
      }
    }
    return keys;
  }
  if (typeof pendingInteractions === "object") {
    for (const [k, v] of Object.entries(pendingInteractions)) {
      if (v && k) keys.add(String(k));
    }
  }
  return keys;
}

function hasKeyInCollection(collection, key) {
  if (!collection || !key) return false;
  if (collection instanceof Set) return collection.has(key);
  if (collection instanceof Map) return Boolean(collection.get(key));
  if (Array.isArray(collection)) return collection.includes(key);
  if (typeof collection === "object") return Boolean(collection[key]);
  return false;
}

function compactSingleLine(raw, maxLen = 120) {
  const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…" : clean;
}

const INLINE_CODE_RE = new RegExp(BACKTICK + "([^" + BACKTICK + "]+)" + BACKTICK, "g");
const JSON_FENCE_RE = new RegExp(BACKTICK + "{3}(?:json|plan)?[ \\t]*\\n([\\s\\S]*?)" + BACKTICK + "{3}", "gi");
const FENCE_LINE_RE = new RegExp("^(?:" + BACKTICK + "{3}|~~~)");

function cleanChecklistText(raw) {
  return String(raw ?? "")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(INLINE_CODE_RE, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

// ============================================================================
// 1. PURE HELPERS (100% Node-importable without DOM)
// ============================================================================

export function computeSessionAttention(session, ctx = {}) {
  if (!session || typeof session !== "object") return "idle";
  const key = sessionKeyOf(session);
  const pendingSet = extractPendingKeySet(ctx?.pendingInteractions ?? ctx?.pendingInteractionKeys);
  const unreadMap = ctx?.unreadMap;
  const status = String(session.status || "idle").trim().toLowerCase();

  if (
    (key && pendingSet.has(key)) ||
    Number(session.pendingInteractionCount || 0) > 0 ||
    session.hasPendingInteraction === true ||
    session.waitingForInput === true ||
    WAITING_STATUSES.has(status)
  ) {
    return "needs-you";
  }

  if (RUNNING_STATUSES.has(status) || session.running === true) {
    return "working";
  }

  if (key && hasKeyInCollection(unreadMap, key)) {
    return "done-unread";
  }

  if (ERROR_STATUSES.has(status) || Boolean(session.lastError)) {
    return "error";
  }

  return "idle";
}

export function rankSessionsByAttention(sessions, ctx = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (!list.length) return [];

  const activeKey = String(ctx?.activeSessionKey || ctx?.activeKey || "");
  const limit = ctx?.limit;

  const decorated = list.map((session, idx) => {
    const key = sessionKeyOf(session);
    const attention = computeSessionAttention(session, ctx);
    let rank = ATTENTION_RANK[attention] ?? 4;
    if (activeKey && key === activeKey && attention === "idle") {
      rank = 5;
    }
    return {
      session,
      rank,
      updatedAtMs: Number(session?.updatedAtMs || session?.createdAtMs || 0),
      pinned: session?.pinned ? 1 : 0,
      idx
    };
  });

  decorated.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    if (b.pinned !== a.pinned) return b.pinned - a.pinned;
    return a.idx - b.idx;
  });

  const sorted = decorated.map((entry) => entry.session);
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 0) {
    return sorted.slice(0, limit);
  }
  return sorted;
}

function parseStructuredPlanArray(arr) {
  if (!Array.isArray(arr) || !arr.length) return [];
  const items = [];
  for (const entry of arr) {
    if (typeof entry === "string" && entry.trim()) {
      items.push({ text: cleanChecklistText(entry), done: false });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const rawText = entry.step ?? entry.content ?? entry.text ?? entry.title ?? entry.task ?? entry.label ?? "";
    const text = cleanChecklistText(rawText);
    if (!text) continue;
    const status = String(entry.status || "").toLowerCase();
    const done =
      entry.done === true ||
      entry.completed === true ||
      entry.checked === true ||
      status === "completed" ||
      status === "done" ||
      status === "finished";
    items.push({ text, done });
  }
  return items;
}

function isPlanHeadingLine(line) {
  const trimmed = String(line || "")
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .replace(/:\s*$|：\s*$/, "")
    .trim();
  if (!trimmed || trimmed.length > 64) return false;
  return /^(?:(?:implementation|action|execution|work|task|step[- ]by[- ]step|proposed|updated|current)\s+)?(?:plan|checklist|todo(?:\s*list)?|tasks?|steps?)$/i.test(trimmed) ||
    /^(?:执行|实施|行动|工作|任务|当前)?(?:计划|清单|步骤|待办(?:事项)?)$/.test(trimmed);
}

function parseNumberedItemStatus(content) {
  const raw = String(content || "").trim();
  if (!raw) return null;

  const checkboxMatch = raw.match(/^\[([ xX✓✔\-~])\]\s+(.+)$/);
  if (checkboxMatch) {
    const mark = checkboxMatch[1];
    const done = mark === "x" || mark === "X" || mark === "✓" || mark === "✔";
    const text = cleanChecklistText(checkboxMatch[2]);
    return text ? { text, done, hasExplicitMarker: true } : null;
  }

  const doneEmojiMatch = raw.match(/^(?:✅|☑️|☑|✓|✔)\s*(.+)$/);
  if (doneEmojiMatch) {
    const text = cleanChecklistText(doneEmojiMatch[1]);
    return text ? { text, done: true, hasExplicitMarker: true } : null;
  }

  const pendingEmojiMatch = raw.match(/^(?:⬜|☐|⏳|🔄|○|◐|▶️|▶)\s*(.+)$/);
  if (pendingEmojiMatch) {
    const text = cleanChecklistText(pendingEmojiMatch[1]);
    return text ? { text, done: false, hasExplicitMarker: true } : null;
  }

  const strikeMatch = raw.match(/^~~(.+?)~~(?:\s*(?:[-—–]\s*.*|\(.*\)))?$/);
  if (strikeMatch) {
    const text = cleanChecklistText(strikeMatch[1]);
    return text ? { text, done: true, hasExplicitMarker: true } : null;
  }

  const suffixTagMatch = raw.match(/^(.+?)\s*(?:\[(done|completed|pending|todo|in[\s_-]?progress)\]|\((done|completed|已完成|待处理|进行中)\))\s*$/i);
  if (suffixTagMatch) {
    const tag = String(suffixTagMatch[2] || suffixTagMatch[3] || "").toLowerCase();
    const done = tag === "done" || tag === "completed" || tag === "已完成";
    const text = cleanChecklistText(suffixTagMatch[1]);
    return text ? { text, done, hasExplicitMarker: true } : null;
  }

  const text = cleanChecklistText(raw);
  return text ? { text, done: false, hasExplicitMarker: false } : null;
}

function extractPlanItemsFromText(rawText) {
  const src = String(rawText || "").replace(/\r\n?/g, "\n");
  if (!src.trim()) return [];

  // 1. Check JSON plan objects/fences first if explicitly structured
  const jsonCandidates = [];
  const trimmed = src.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    jsonCandidates.push(trimmed);
  }
  JSON_FENCE_RE.lastIndex = 0;
  let fenceMatch;
  while ((fenceMatch = JSON_FENCE_RE.exec(src)) !== null) {
    if (fenceMatch[1] && fenceMatch[1].length < 24_000) {
      jsonCandidates.push(fenceMatch[1].trim());
    }
  }
  for (const candidate of jsonCandidates) {
    try {
      const parsed = JSON.parse(candidate);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed?.plan || parsed?.todos || parsed?.steps || parsed?.items;
      const items = parseStructuredPlanArray(arr);
      if (items.length) return items;
    } catch {}
  }

  const lines = src.split("\n");
  let inFence = false;

  // 2. Explicit markdown task list items (- [x], * [ ], 1. [x], 1) [ ]) outside code fences
  const taskListItems = [];
  for (const line of lines) {
    const tLine = line.trim();
    if (FENCE_LINE_RE.test(tLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^\s*(?:[-*+]|\d+[.)])\s+\[([ xX✓✔\-~])\]\s+(.+)$/);
    if (!match) continue;
    const mark = match[1];
    const done = mark === "x" || mark === "X" || mark === "✓" || mark === "✔";
    const text = cleanChecklistText(match[2]);
    if (text) taskListItems.push({ text, done });
  }
  if (taskListItems.length) return taskListItems;

  // 3. Numbered plan checklists (under a plan/checklist heading OR with explicit status markers)
  inFence = false;
  let underPlanHeading = false;
  let blankSinceHeading = 0;
  let currentBlock = [];
  let currentHasMarker = false;
  let currentFromHeading = false;
  const candidateBlocks = [];

  const flushBlock = () => {
    if (currentBlock.length >= 2 && (currentHasMarker || currentFromHeading)) {
      candidateBlocks.push(currentBlock.map(({ text, done }) => ({ text, done })));
    }
    currentBlock = [];
    currentHasMarker = false;
    currentFromHeading = false;
  };

  for (const line of lines) {
    const tLine = line.trim();
    if (FENCE_LINE_RE.test(tLine)) {
      flushBlock();
      inFence = !inFence;
      underPlanHeading = false;
      continue;
    }
    if (inFence) continue;

    if (!tLine) {
      if (currentBlock.length) {
        flushBlock();
        underPlanHeading = false;
      } else if (underPlanHeading) {
        blankSinceHeading += 1;
        if (blankSinceHeading > 1) underPlanHeading = false;
      }
      continue;
    }

    const numMatch = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (numMatch) {
      const parsed = parseNumberedItemStatus(numMatch[1]);
      if (parsed) {
        if (!currentBlock.length) {
          currentFromHeading = underPlanHeading;
        }
        if (parsed.hasExplicitMarker) currentHasMarker = true;
        currentBlock.push(parsed);
        continue;
      }
    }

    flushBlock();
    if (isPlanHeadingLine(tLine)) {
      underPlanHeading = true;
      blankSinceHeading = 0;
    } else {
      underPlanHeading = false;
    }
  }
  flushBlock();

  if (candidateBlocks.length) {
    return candidateBlocks[candidateBlocks.length - 1];
  }
  return [];
}

export function extractPlanProgress(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;

  const startIdx = Math.max(0, messages.length - 25);
  for (let i = messages.length - 1; i >= startIdx; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || msg.type || "").trim().toLowerCase();
    if (role === "user") continue;

    let rawItems = [];
    const structured = msg.plan || msg.todos || msg.steps || (msg.kind === "plan" ? msg.items : null);
    if (Array.isArray(structured) && structured.length) {
      rawItems = parseStructuredPlanArray(structured);
    }
    if (!rawItems.length) {
      const combinedText = [msg.text, msg.content, msg.output, msg.summary]
        .filter((part) => typeof part === "string" && part.trim())
        .join("\n");
      if (combinedText) {
        rawItems = extractPlanItemsFromText(combinedText);
      }
    }

    if (rawItems.length) {
      const seen = new Set();
      const items = [];
      for (const item of rawItems) {
        const key = item.text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ text: item.text, done: Boolean(item.done) });
        if (items.length >= MAX_PLAN_ITEMS) break;
      }
      if (items.length) {
        const done = items.filter((item) => item.done).length;
        return {
          total: items.length,
          done,
          items
        };
      }
    }
  }

  return null;
}

const DECORATIVE_LINE_RE = new RegExp("^(?:" + BACKTICK + "{3}|~~~|---+|\\*\\*\\*+)$");

function lastMeaningfulLine(rawText) {
  const lines = String(rawText ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+>#]+|\d+[.)])\s*/, "").trim())
    .filter((line) => line && !DECORATIVE_LINE_RE.test(line));
  return lines.length ? lines[lines.length - 1] : "";
}

export function extractLiveProgress(messages, isRunning, lang = getLang()) {
  if (!isRunning) return null;

  const list = Array.isArray(messages) ? messages : [];
  let turnStartIdx = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i]?.role || "").toLowerCase() === "user") {
      turnStartIdx = i + 1;
      break;
    }
  }
  const turnMsgs = list.slice(turnStartIdx).filter((m) => m && typeof m === "object");

  for (let i = turnMsgs.length - 1; i >= 0; i--) {
    const msg = turnMsgs[i];
    const role = String(msg.role || msg.type || "").toLowerCase();
    const status = String(msg.status || "").toLowerCase();

    if (role === "tool" || msg.kind === "tool") {
      const detail = compactSingleLine(msg.title || msg.name || msg.toolName || lastMeaningfulLine(msg.text || msg.output), 120);
      if (status === "running" || i === turnMsgs.length - 1) {
        return {
          phase: "tool",
          label: tr("orca.progress.toolRunning", null, lang),
          detail: detail || tr("orca.progress.waitingDetail", null, lang)
        };
      }
    }

    if (role === "reasoning" || role === "thinking") {
      const detail = compactSingleLine(msg.title || lastMeaningfulLine(msg.text || msg.content), 120);
      if (status === "running" || i === turnMsgs.length - 1) {
        return {
          phase: "reasoning",
          label: tr("orca.progress.reasoning", null, lang),
          detail: detail || tr("orca.progress.waitingDetail", null, lang)
        };
      }
    }

    if (role === "assistant") {
      const text = String(msg.text || msg.content || "").trim();
      if (text) {
        const plan = extractPlanProgress([msg]);
        const nextStep = plan?.items?.find((item) => !item.done);
        const detail = nextStep
          ? compactSingleLine(nextStep.text, 120)
          : compactSingleLine(lastMeaningfulLine(text), 120);
        return {
          phase: "responding",
          label: tr("orca.progress.responding", null, lang),
          detail: detail || tr("orca.progress.waitingDetail", null, lang)
        };
      }
    }
  }

  const lastStep = turnMsgs[turnMsgs.length - 1];
  if (lastStep) {
    const detail = compactSingleLine(lastStep.title || lastMeaningfulLine(lastStep.text || lastStep.content), 120);
    return {
      phase: "thinking",
      label: tr("orca.progress.thinking", null, lang),
      detail: detail || tr("orca.progress.waitingDetail", null, lang)
    };
  }

  return {
    phase: "starting",
    label: tr("orca.progress.starting", null, lang),
    detail: tr("orca.progress.waitingDetail", null, lang)
  };
}

function normalizeDiffSideLabel(side, lang) {
  const s = String(side || "").trim().toLowerCase();
  if (s === "add" || s === "+" || s === "new" || s === "right") return tr("orca.diff.sideAdd", null, lang);
  if (s === "del" || s === "-" || s === "old" || s === "left") return tr("orca.diff.sideDel", null, lang);
  if (s === "context" || s === "ctx") return tr("orca.diff.sideCtx", null, lang);
  return "";
}

function formatInlineCodeSnippet(code) {
  const clean = String(code ?? "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return "";
  const single = clean.replace(/\s+/g, " ").slice(0, 140);
  const fence = single.includes(BACKTICK) ? BACKTICK + BACKTICK : BACKTICK;
  return fence + (fence.length > 1 ? " " + single + " " : single) + fence;
}

export function buildDiffAnnotationPrompt(opts = {}) {
  const normalizedOpts = Array.isArray(opts) ? { annotations: opts } : (opts && typeof opts === "object" ? opts : {});
  const { cwd = "", branch = "", annotations = [], lang = getLang() } = normalizedOpts;

  const valid = (Array.isArray(annotations) ? annotations : [])
    .filter((item) => item && typeof item === "object" && String(item.comment ?? item.text ?? "").trim())
    .map((item) => {
      const rawLine = item.line;
      const lineNum =
        rawLine !== undefined && rawLine !== null && String(rawLine).trim() !== ""
          ? Number(rawLine)
          : null;
      return {
        file: String(item.file || tr("orca.diff.unspecifiedFile", null, lang)).trim(),
        line: Number.isFinite(lineNum) ? lineNum : null,
        side: String(item.side || "").trim(),
        code: String(item.code || ""),
        comment: String(item.comment ?? item.text ?? "").trim()
      };
    });

  if (!valid.length) return "";

  const byFile = new Map();
  for (const item of valid) {
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }

  const lines = [
    tr("orca.diff.header", { count: valid.length, files: byFile.size }, lang)
  ];

  const metaParts = [];
  const cleanCwd = shortenHomePath(String(cwd || "").trim());
  const cleanBranch = String(branch || "").trim();
  if (cleanCwd) metaParts.push(tr("orca.diff.workspace", null, lang) + " " + BACKTICK + cleanCwd + BACKTICK);
  if (cleanBranch) metaParts.push(tr("orca.diff.branch", null, lang) + " " + BACKTICK + cleanBranch + BACKTICK);
  if (metaParts.length) {
    lines.push("> " + metaParts.join(" · "));
  }
  lines.push("");

  const commentPrefix = tr("orca.diff.commentLabel", null, lang);
  for (const [file, items] of byFile.entries()) {
    const sorted = items.slice().sort((a, b) => {
      const la = a.line !== null ? a.line : Number.MAX_SAFE_INTEGER;
      const lb = b.line !== null ? b.line : Number.MAX_SAFE_INTEGER;
      return la - lb;
    });
    lines.push("### " + BACKTICK + file + BACKTICK);
    for (const item of sorted) {
      const sideLabel = normalizeDiffSideLabel(item.side, lang);
      const anchor = item.line !== null
        ? "**L" + item.line + "**" + (sideLabel ? " (" + sideLabel + ")" : "")
        : "**" + tr("orca.diff.fileNote", null, lang) + "**" + (sideLabel ? " (" + sideLabel + ")" : "");
      const snippet = formatInlineCodeSnippet(item.code);
      if (snippet) {
        lines.push("- " + anchor + " " + snippet);
        lines.push("  - " + commentPrefix + ": " + item.comment.replace(/\n+/g, "\n    "));
      } else {
        lines.push("- " + anchor + " — " + item.comment.replace(/\n+/g, "\n  "));
      }
    }
    lines.push("");
  }

  lines.push(tr("orca.diff.footer", null, lang));
  return lines.join("\n").trim();
}

function safeDecode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function parseHashRoute(hash) {
  let raw = String(hash ?? "").trim();
  if (raw.startsWith("#")) raw = raw.slice(1);
  if (raw.startsWith("!")) raw = raw.slice(1);
  raw = raw.trim();
  if (!raw) return { view: "workspace", harness: "", sessionId: "" };

  // Primary format: #session=<harness>/<id> or #view=<view>
  if (raw.includes("=") && !raw.startsWith("/")) {
    const segments = raw.split("&");
    let view = "";
    let harness = "";
    let sessionId = "";
    let threadId = "";
    for (const seg of segments) {
      const eqIdx = seg.indexOf("=");
      if (eqIdx < 0) continue;
      const k = seg.slice(0, eqIdx).trim().toLowerCase();
      const v = seg.slice(eqIdx + 1).trim();
      if (k === "session" && v) {
        const slashIdx = v.indexOf("/");
        if (slashIdx > 0 && slashIdx < v.length - 1) {
          harness = safeDecode(v.slice(0, slashIdx)).trim();
          sessionId = safeDecode(v.slice(slashIdx + 1)).trim();
        }
      } else if (k === "view" && v) {
        const decoded = safeDecode(v).trim().toLowerCase();
        if (KNOWN_VIEWS.has(decoded)) view = decoded;
      } else if (k === "thread" && v) {
        threadId = safeDecode(v).trim();
      }
    }
    if (harness && sessionId) {
      return { view: view || "workspace", harness, sessionId };
    }
    if (view === "assistant" && threadId) {
      return { view: "assistant", harness: "", sessionId: "", threadId, id: threadId };
    }
    if (view) {
      return { view, harness: "", sessionId: "" };
    }
    return { view: "workspace", harness: "", sessionId: "" };
  }

  // Legacy slash format: #/session/<harness>/<id> or #/<view>
  const qIdx = raw.indexOf("?");
  if (qIdx >= 0) raw = raw.slice(0, qIdx);
  const cleaned = raw.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) return { view: "workspace", harness: "", sessionId: "" };
  const parts = cleaned.split("/");
  const head = parts[0].toLowerCase();
  if (head === "session" && parts.length >= 3) {
    const harness = safeDecode(parts[1]).trim();
    const sessionId = safeDecode(parts.slice(2).join("/")).trim();
    if (harness && sessionId) {
      return { view: "workspace", harness, sessionId };
    }
  }
  if (head === "assistant" && parts.length >= 2) {
    const threadId = safeDecode(parts.slice(1).join("/")).trim();
    if (threadId) {
      return { view: "assistant", harness: "", sessionId: "", threadId, id: threadId };
    }
  }
  if (KNOWN_VIEWS.has(head)) {
    return { view: head, harness: "", sessionId: "" };
  }
  return { view: "workspace", harness: "", sessionId: "" };
}

export function formatHashRoute(route = {}) {
  if (!route) return "#view=workspace";
  if (typeof route === "string") {
    const clean = route.replace(/^#?(?:view=|\/)?/, "").trim().toLowerCase();
    return "#view=" + encodeURIComponent(KNOWN_VIEWS.has(clean) ? clean : "workspace");
  }
  const view = String(route.view || "").trim().toLowerCase();
  const harness = String(route.harness || "").trim();
  const sid = String(route.sessionId ?? route.id ?? "").trim();

  if (harness && sid && (!view || view === "workspace" || view === "session")) {
    return "#session=" + encodeURIComponent(harness) + "/" + encodeURIComponent(sid);
  }
  if (view === "assistant" && (route.threadId || route.id)) {
    return "#view=assistant&thread=" + encodeURIComponent(String(route.threadId || route.id).trim());
  }
  if (KNOWN_VIEWS.has(view)) {
    return "#view=" + encodeURIComponent(view);
  }
  return "#view=workspace";
}

// ============================================================================
// 2. ATTENTION & NOTIFICATIONS CONTROLLER
// ============================================================================

const popoverHandlersMap = new WeakMap();

export function createAttentionController({
  getSessions,
  getPendingInteractions,
  getActiveSessionKey,
  onJumpSession,
  onOpenApprovals,
  storage: storageArg,
  baseTitle
} = {}) {
  const storage = resolveStorage(storageArg);
  const loadedUnread = safeJsonParse(storage.getItem(UNREAD_STORAGE_KEY), {});
  const unreadMap =
    loadedUnread && typeof loadedUnread === "object" && !Array.isArray(loadedUnread)
      ? { ...loadedUnread }
      : {};
  const prevStatusMap = new Map();
  const notifyCooldown = new Map();

  function persistUnread() {
    try {
      storage.setItem(UNREAD_STORAGE_KEY, JSON.stringify(unreadMap));
    } catch {}
  }

  function readSessions() {
    const list = typeof getSessions === "function" ? getSessions() : [];
    return Array.isArray(list) ? list : [];
  }

  function readPendingInteractions() {
    const list = typeof getPendingInteractions === "function" ? getPendingInteractions() : [];
    return Array.isArray(list) ? list : [];
  }

  function readActiveKey() {
    return typeof getActiveSessionKey === "function" ? String(getActiveSessionKey() || "") : "";
  }

  function isPageVisibleNow(override) {
    if (typeof override === "boolean") return override;
    if (typeof document === "undefined") return true;
    return document.visibilityState !== "hidden";
  }

  function getAttention(session) {
    return computeSessionAttention(session, {
      pendingInteractions: readPendingInteractions(),
      unreadMap
    });
  }

  function jumpToSessionAndApprovals(session, interaction) {
    if (!session) return;
    const harness = session.harness || interaction?.harness || "";
    const sessionId = session.id || session.sessionId || interaction?.sessionId || "";
    const jumpResult = typeof onJumpSession === "function"
      ? onJumpSession(harness, sessionId, session)
      : undefined;

    // Security invariant: always open full inspection approval dock; never blind-approve.
    if (typeof onOpenApprovals === "function") {
      if (jumpResult && typeof jumpResult.then === "function") {
        jumpResult.then(
          () => onOpenApprovals(session, interaction || null),
          () => onOpenApprovals(session, interaction || null)
        );
      } else {
        onOpenApprovals(session, interaction || null);
      }
    }
  }

  function maybeNotify({ title, body, key = "", session = null, interaction = null, isApproval = false } = {}) {
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    if (document.visibilityState === "visible" && typeof document.hasFocus === "function" && document.hasFocus()) {
      return false;
    }

    const dedupeKey = String(key || title || "harness-hub");
    const now = Date.now();
    const lastSent = notifyCooldown.get(dedupeKey) || 0;
    if (now - lastSent < NOTIFY_COOLDOWN_MS) return false;
    notifyCooldown.set(dedupeKey, now);

    try {
      const notif = new Notification(String(title || t("app.name")), {
        body: compactSingleLine(body || "", 180),
        tag: dedupeKey
      });
      notif.onclick = () => {
        try {
          if (typeof window.focus === "function") window.focus();
          if (isApproval && session) {
            jumpToSessionAndApprovals(session, interaction);
          } else if (session && typeof onJumpSession === "function") {
            onJumpSession(session.harness, session.id || session.sessionId, session);
          }
          notif.close();
        } catch {}
      };
      return true;
    } catch {
      return false;
    }
  }

  async function requestNotificationPermission() {
    if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
      return "unsupported";
    }
    try {
      return await Notification.requestPermission();
    } catch {
      return "denied";
    }
  }

  function onStatusTransition(sessionKey, prevStatus, nextStatus, { activeKey, isPageVisible, session } = {}) {
    const key = String(sessionKey || "").trim();
    if (!key) return false;
    const prev = String(prevStatus || "").toLowerCase();
    const next = String(nextStatus || "").toLowerCase();
    prevStatusMap.set(key, next || "idle");

    const wasRunning = RUNNING_STATUSES.has(prev);
    const isNowComplete = next === "idle" || next === "completed" || next === "done";
    const isFailedOrCancelled = ERROR_STATUSES.has(next) || CANCEL_STATUSES.has(next);

    if (!wasRunning || !isNowComplete || isFailedOrCancelled) return false;

    const currentActive = activeKey !== undefined ? String(activeKey || "") : readActiveKey();
    if (currentActive && key === currentActive && isPageVisibleNow(isPageVisible)) {
      return false;
    }

    unreadMap[key] = Date.now();
    persistUnread();

    if (session) {
      maybeNotify({
        title: tr("orca.notify.doneTitle", { title: session.title || session.id || tr("orca.popover.unnamedSession") }),
        body: tr("orca.notify.doneBody"),
        key: "done:" + key,
        session,
        isApproval: false
      });
    }
    return true;
  }

  function updateDocumentTitle() {
    const sessions = readSessions();
    const pendingInteractions = readPendingInteractions();
    const pendingSet = extractPendingKeySet(pendingInteractions);
    const badgeKeys = new Set();

    for (const k of pendingSet) badgeKeys.add(k);
    for (const s of sessions) {
      const k = sessionKeyOf(s);
      if (!k) continue;
      const att = computeSessionAttention(s, { pendingInteractions, unreadMap });
      if (att === "needs-you" || att === "done-unread") {
        badgeKeys.add(k);
      }
    }
    for (const [k, ts] of Object.entries(unreadMap)) {
      if (ts) badgeKeys.add(k);
    }

    const total = badgeKeys.size;
    const titleText = String(baseTitle || t("app.name") || "Harness Hub");
    if (typeof document !== "undefined") {
      document.title = total > 0 ? "(" + total + ") " + titleText : titleText;
    }
    return total;
  }

  function observeSessions(sessionsOverride, { isPageVisible } = {}) {
    const sessions = Array.isArray(sessionsOverride) ? sessionsOverride : readSessions();
    const activeKey = readActiveKey();
    const visible = isPageVisibleNow(isPageVisible);
    const newlyUnread = [];

    for (const s of sessions) {
      if (!s || typeof s !== "object") continue;
      const key = sessionKeyOf(s);
      if (!key) continue;
      const nextStatus = String(s.status || "idle").toLowerCase();
      const prevStatus = prevStatusMap.get(key);
      if (prevStatus !== undefined) {
        if (onStatusTransition(key, prevStatus, nextStatus, { activeKey, isPageVisible: visible, session: s })) {
          newlyUnread.push(s);
        }
        if (!WAITING_STATUSES.has(prevStatus) && WAITING_STATUSES.has(nextStatus)) {
          maybeNotify({
            title: tr("orca.notify.needsYouTitle", { title: s.title || s.id || tr("orca.popover.unnamedSession") }),
            body: tr("orca.popover.approvalNotice"),
            key: "needs:" + key,
            session: s,
            isApproval: true
          });
        }
      } else {
        prevStatusMap.set(key, nextStatus);
      }
    }

    updateDocumentTitle();
    return newlyUnread;
  }

  function markRead(sessionKey) {
    const key = typeof sessionKey === "object" ? sessionKeyOf(sessionKey) : String(sessionKey || "").trim();
    if (!key || !unreadMap[key]) return false;
    delete unreadMap[key];
    persistUnread();
    updateDocumentTitle();
    return true;
  }

  function markUnread(sessionKey) {
    const key = typeof sessionKey === "object" ? sessionKeyOf(sessionKey) : String(sessionKey || "").trim();
    if (!key) return false;
    unreadMap[key] = Date.now();
    persistUnread();
    updateDocumentTitle();
    return true;
  }

  function markAllRead() {
    const pendingSet = extractPendingKeySet(readPendingInteractions());
    let cleared = 0;
    for (const key of Object.keys(unreadMap)) {
      if (pendingSet.has(key)) continue;
      delete unreadMap[key];
      cleared += 1;
    }
    if (cleared > 0) persistUnread();
    updateDocumentTitle();
    return { cleared, remainingPending: pendingSet.size };
  }

  function collectGroups() {
    const sessions = readSessions();
    const pendingInteractions = readPendingInteractions();
    const sessionByKey = new Map();
    for (const s of sessions) {
      const k = sessionKeyOf(s);
      if (k) sessionByKey.set(k, s);
    }

    const interactionsByKey = new Map();
    for (const it of pendingInteractions) {
      if (!it || typeof it !== "object") continue;
      const k = sessionKeyOf(it.harness, it.sessionId || it.threadId || it.id);
      if (!k) continue;
      if (!interactionsByKey.has(k)) interactionsByKey.set(k, []);
      interactionsByKey.get(k).push(it);
    }

    const needsYou = [];
    const doneUnread = [];
    const working = [];
    const errored = [];
    const seenNeeds = new Set();

    for (const it of pendingInteractions) {
      if (!it || typeof it !== "object") continue;
      const k = sessionKeyOf(it.harness, it.sessionId || it.threadId || it.id);
      if (!k) continue;
      const sess = sessionByKey.get(k) || {
        harness: it.harness || "",
        id: it.sessionId || it.threadId || it.id || "",
        title: it.sessionTitle || it.title || tr("orca.popover.unnamedSession"),
        updatedAtMs: Number(it.createdAtMs) || Date.now()
      };
      seenNeeds.add(k);
      needsYou.push({ key: k, session: sess, interaction: it });
    }

    for (const s of sessions) {
      const k = sessionKeyOf(s);
      if (!k) continue;
      const att = computeSessionAttention(s, { pendingInteractions, unreadMap });
      if (att === "needs-you") {
        if (!seenNeeds.has(k)) {
          seenNeeds.add(k);
          needsYou.push({ key: k, session: s, interaction: interactionsByKey.get(k)?.[0] || null });
        }
      } else if (att === "done-unread") {
        doneUnread.push({ key: k, session: s });
      } else if (att === "working") {
        working.push({ key: k, session: s });
      } else if (att === "error") {
        errored.push({ key: k, session: s });
      }
    }

    const byRecent = (a, b) => (Number(b.session?.updatedAtMs) || 0) - (Number(a.session?.updatedAtMs) || 0);
    doneUnread.sort(byRecent);
    working.sort(byRecent);
    errored.sort(byRecent);

    return {
      needsYou,
      doneUnread,
      working,
      errored,
      totalBadge: needsYou.length + doneUnread.length
    };
  }

  function renderPopover(popoverEl, badgeEl) {
    const groups = collectGroups();
    updateDocumentTitle();

    if (badgeEl) {
      const total = groups.totalBadge;
      badgeEl.textContent = total > 99 ? "99+" : (total > 0 ? String(total) : "");
      badgeEl.hidden = total === 0;
      if (badgeEl.classList) {
        badgeEl.classList.toggle("has-urgent", groups.needsYou.length > 0);
        badgeEl.classList.toggle("has-unread", groups.needsYou.length === 0 && groups.doneUnread.length > 0);
      }
    }

    if (!popoverEl || typeof document === "undefined") {
      return groups;
    }

    const lang = getLang();
    const sections = [];

    if (groups.needsYou.length) {
      sections.push(
        '<div class="orca-pop-group is-needs-you">' +
          '<div class="orca-pop-group-head">' +
            '<span>' + escapeHtml(tr("orca.attention.needsYou", null, lang)) + "</span>" +
            '<span class="pill">' + groups.needsYou.length + "</span>" +
          "</div>" +
          groups.needsYou
            .map((entry, idx) => {
              const s = entry.session;
              const it = entry.interaction;
              const summary = compactSingleLine(
                it?.title || it?.prompt || it?.command || tr("orca.popover.pendingFallback", null, lang),
                110
              );
              return (
                '<div class="orca-pop-card is-needs-you">' +
                  '<button type="button" class="orca-pop-card-btn" data-orca-act="needs" data-orca-idx="' + idx + '">' +
                    '<div class="orca-pop-card-top">' +
                      '<span class="status-dot is-waiting" aria-hidden="true"></span>' +
                      '<span class="pill pill-accent">' + escapeHtml(s.harness || "") + "</span>" +
                      '<span class="orca-pop-title">' + escapeHtml(s.title || s.id || tr("orca.popover.unnamedSession", null, lang)) + "</span>" +
                    "</div>" +
                    '<div class="orca-pop-sub">' + escapeHtml(summary) + "</div>" +
                    '<div class="orca-pop-foot-row">' +
                      '<span class="meta-muted">' + escapeHtml(tr("orca.popover.approvalNotice", null, lang)) + "</span>" +
                      '<span class="btn btn-primary btn-xs">' + escapeHtml(tr("orca.popover.inspectApproval", null, lang)) + " →</span>" +
                    "</div>" +
                  "</button>" +
                "</div>"
              );
            })
            .join("") +
        "</div>"
      );
    }

    if (groups.doneUnread.length) {
      sections.push(
        '<div class="orca-pop-group is-done-unread">' +
          '<div class="orca-pop-group-head">' +
            '<span>' + escapeHtml(tr("orca.attention.doneUnread", null, lang)) + "</span>" +
            '<span class="pill">' + groups.doneUnread.length + "</span>" +
          "</div>" +
          groups.doneUnread
            .map((entry, idx) => {
              const s = entry.session;
              const rel = formatRelativeTime(s.updatedAtMs, lang);
              return (
                '<button type="button" class="orca-pop-row" data-orca-act="unread" data-orca-idx="' + idx + '">' +
                  '<span class="status-dot is-ready" aria-hidden="true"></span>' +
                  '<span class="pill">' + escapeHtml(s.harness || "") + "</span>" +
                  '<span class="orca-pop-row-main">' +
                    '<span class="orca-pop-title">' + escapeHtml(s.title || s.id || tr("orca.popover.unnamedSession", null, lang)) + "</span>" +
                    (rel ? '<span class="orca-pop-sub">' + escapeHtml(rel) + "</span>" : "") +
                  "</span>" +
                  '<span class="meta-muted">' + escapeHtml(tr("orca.popover.open", null, lang)) + "</span>" +
                "</button>"
              );
            })
            .join("") +
        "</div>"
      );
    }

    if (groups.working.length) {
      sections.push(
        '<div class="orca-pop-group is-working">' +
          '<div class="orca-pop-group-head">' +
            '<span>' + escapeHtml(tr("orca.attention.working", null, lang)) + "</span>" +
            '<span class="pill">' + groups.working.length + "</span>" +
          "</div>" +
          groups.working
            .map((entry, idx) => {
              const s = entry.session;
              const rel = formatRelativeTime(s.updatedAtMs, lang);
              return (
                '<button type="button" class="orca-pop-row" data-orca-act="working" data-orca-idx="' + idx + '">' +
                  '<span class="status-dot is-running" aria-hidden="true"></span>' +
                  '<span class="pill">' + escapeHtml(s.harness || "") + "</span>" +
                  '<span class="orca-pop-row-main">' +
                    '<span class="orca-pop-title">' + escapeHtml(s.title || s.id || tr("orca.popover.unnamedSession", null, lang)) + "</span>" +
                    (rel ? '<span class="orca-pop-sub">' + escapeHtml(rel) + "</span>" : "") +
                  "</span>" +
                  '<span class="meta-muted">' + escapeHtml(tr("orca.popover.viewProgress", null, lang)) + "</span>" +
                "</button>"
              );
            })
            .join("") +
        "</div>"
      );
    }

    if (groups.errored.length) {
      sections.push(
        '<div class="orca-pop-group is-error">' +
          '<div class="orca-pop-group-head">' +
            '<span>' + escapeHtml(tr("orca.attention.error", null, lang)) + "</span>" +
            '<span class="pill">' + groups.errored.length + "</span>" +
          "</div>" +
          groups.errored
            .slice(0, 6)
            .map((entry, idx) => {
              const s = entry.session;
              const errText = compactSingleLine(s.lastError || tr("orca.popover.errorFallback", null, lang), 80);
              return (
                '<button type="button" class="orca-pop-row" data-orca-act="error" data-orca-idx="' + idx + '">' +
                  '<span class="status-dot is-error" aria-hidden="true"></span>' +
                  '<span class="pill">' + escapeHtml(s.harness || "") + "</span>" +
                  '<span class="orca-pop-row-main">' +
                    '<span class="orca-pop-title">' + escapeHtml(s.title || s.id || tr("orca.popover.unnamedSession", null, lang)) + "</span>" +
                    '<span class="orca-pop-sub">' + escapeHtml(errText) + "</span>" +
                  "</span>" +
                "</button>"
              );
            })
            .join("") +
        "</div>"
      );
    }

    const bodyHtml = sections.length
      ? sections.join("")
      : '<div class="orca-pop-empty meta-muted">' + escapeHtml(tr("orca.popover.empty", null, lang)) + "</div>";

    popoverEl.innerHTML =
      '<div class="orca-pop-panel" role="dialog" aria-label="' + escapeHtml(tr("orca.popover.title", null, lang)) + '">' +
        '<div class="orca-pop-head">' +
          '<strong>' + escapeHtml(tr("orca.popover.title", null, lang)) + "</strong>" +
          '<div class="orca-pop-head-actions">' +
            '<button type="button" class="btn btn-ghost btn-xs" data-orca-act="mark-all-read"' +
              (groups.doneUnread.length === 0 ? " disabled" : "") +
              ' title="' + escapeHtml(tr("orca.popover.markAllReadHint", null, lang)) + '">' +
              escapeHtml(tr("orca.popover.markAllRead", null, lang)) +
            "</button>" +
          "</div>" +
        "</div>" +
        '<div class="orca-pop-body">' + bodyHtml + "</div>" +
        (groups.needsYou.length > 0 && groups.doneUnread.length > 0
          ? '<div class="orca-pop-foot meta-muted">' + escapeHtml(tr("orca.popover.markAllReadHint", null, lang)) + "</div>"
          : "") +
      "</div>";

    const prevHandler = popoverHandlersMap.get(popoverEl);
    if (prevHandler) {
      popoverEl.removeEventListener("click", prevHandler);
    }

    const onClick = (event) => {
      const btn = event.target?.closest?.("[data-orca-act]");
      if (!btn || btn.disabled) return;
      const act = btn.getAttribute("data-orca-act");
      if (act === "mark-all-read") {
        markAllRead();
        renderPopover(popoverEl, badgeEl);
        return;
      }
      const idx = Number(btn.getAttribute("data-orca-idx"));
      if (!Number.isInteger(idx) || idx < 0) return;

      if (act === "needs") {
        const entry = groups.needsYou[idx];
        if (entry?.session) {
          jumpToSessionAndApprovals(entry.session, entry.interaction);
        }
        return;
      }

      if (act === "unread") {
        const entry = groups.doneUnread[idx];
        if (entry?.session) {
          markRead(entry.key);
          onJumpSession?.(entry.session.harness, entry.session.id || entry.session.sessionId, entry.session);
          renderPopover(popoverEl, badgeEl);
        }
        return;
      }

      if (act === "working") {
        const entry = groups.working[idx];
        if (entry?.session) {
          onJumpSession?.(entry.session.harness, entry.session.id || entry.session.sessionId, entry.session);
        }
        return;
      }

      if (act === "error") {
        const entry = groups.errored[idx];
        if (entry?.session) {
          onJumpSession?.(entry.session.harness, entry.session.id || entry.session.sessionId, entry.session);
        }
      }
    };

    popoverHandlersMap.set(popoverEl, onClick);
    popoverEl.addEventListener("click", onClick);
    return groups;
  }

  return {
    getAttention,
    observeSessions,
    sync: observeSessions,
    onStatusTransition,
    markRead,
    markUnread,
    markAllRead,
    isUnread: (key) => {
      const k = typeof key === "object" ? sessionKeyOf(key) : String(key || "").trim();
      return Boolean(k && unreadMap[k]);
    },
    getUnreadMap: () => ({ ...unreadMap }),
    getUnreadCount: () => Object.keys(unreadMap).length,
    getSummary: collectGroups,
    updateDocumentTitle,
    maybeNotify,
    requestNotificationPermission,
    renderPopover
  };
}

// ============================================================================
// 3. FOLLOW-UP QUEUE CONTROLLER (Per-Session Persistent Queue + Auto-Drain + Steer)
// ============================================================================

export function createFollowupQueueController({
  containerEl,
  getSessionKey,
  isSessionRunning,
  canSteer,
  onSendNext,
  onSteerNow,
  onRender,
  storage: storageArg
} = {}) {
  const storage = resolveStorage(storageArg);
  const loaded = safeJsonParse(storage.getItem(FOLLOWUP_QUEUE_STORAGE_KEY), {});
  const store = loaded && typeof loaded === "object" && !Array.isArray(loaded) ? { ...loaded } : {};
  const drainingKeys = new Map();
  for (const entry of Object.values(store)) {
    if (!entry?.inFlightId) continue;
    delete entry.inFlightId;
    entry.paused = true;
    entry.pauseReason = tr("orca.queue.pausedUnconfirmed");
  }

  function persist() {
    try {
      const persistable = {};
      for (const [key, entry] of Object.entries(store)) {
        const items = (Array.isArray(entry?.items) ? entry.items : []).filter((item) => !item?.images?.length);
        if (items.length) persistable[key] = { ...entry, items };
      }
      storage.setItem(FOLLOWUP_QUEUE_STORAGE_KEY, JSON.stringify(persistable));
      return true;
    } catch {
      return false;
    }
  }

  function resolveKey(overrideKey) {
    const raw = overrideKey !== undefined && overrideKey !== null
      ? overrideKey
      : (typeof getSessionKey === "function" ? getSessionKey() : "");
    return String(raw || "").trim();
  }

  function isRunningForKey(k) {
    if (!k) return false;
    if (typeof isSessionRunning === "function") {
      if (isSessionRunning.length > 0) return Boolean(isSessionRunning(k));
      return k === resolveKey() && Boolean(isSessionRunning());
    }
    return k === resolveKey() && Boolean(isSessionRunning);
  }

  function canSteerForKey(k, item) {
    if (!k) return false;
    if (typeof canSteer === "function") {
      if (canSteer.length > 0) return Boolean(canSteer(k, item));
      return k === resolveKey() && Boolean(canSteer());
    }
    return k === resolveKey() && Boolean(canSteer);
  }

  function isSending(key) {
    const k = resolveKey(key);
    return Boolean(k && drainingKeys.has(k));
  }

  function ensureEntry(key) {
    const k = resolveKey(key);
    if (!k) return null;
    if (!store[k] || typeof store[k] !== "object") {
      store[k] = { items: [], paused: false, pauseReason: "" };
    }
    if (!Array.isArray(store[k].items)) store[k].items = [];
    return store[k];
  }

  function cleanupIfEmpty(key) {
    const k = resolveKey(key);
    const entry = k ? store[k] : null;
    if (entry && entry.items.length === 0 && !entry.paused) {
      delete store[k];
    }
  }

  function getQueue(key) {
    const k = resolveKey(key);
    const entry = k ? store[k] : null;
    return entry && Array.isArray(entry.items) ? entry.items.map((it) => ({ ...it })) : [];
  }

  function getCount(key) {
    const k = resolveKey(key);
    return (k && store[k]?.items?.length) || 0;
  }

  function isPaused(key) {
    const k = resolveKey(key);
    return Boolean(k && store[k]?.paused);
  }

  function getPauseReason(key) {
    const k = resolveKey(key);
    return String((k && store[k]?.pauseReason) || "");
  }

  function enqueue(itemOrText, overrides = null, keyOverride, { first = false } = {}) {
    const k = resolveKey(keyOverride);
    const entry = ensureEntry(k);
    if (!entry) return null;
    const isObj = Boolean(itemOrText && typeof itemOrText === "object");
    const rawText = typeof itemOrText === "string"
      ? itemOrText
      : (itemOrText?.text ?? itemOrText?.prompt ?? "");
    const text = String(rawText || "").trim();
    if (!text && !itemOrText?.images?.length) return null;

    const item = {
      ...(isObj ? itemOrText : {}),
      id: (isObj && itemOrText.id) || ("fq_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7)),
      text,
      prompt: text,
      overrides: isObj && itemOrText.overrides !== undefined ? itemOrText.overrides : (overrides || null),
      createdAtMs: (isObj && Number(itemOrText.createdAtMs)) || Date.now()
    };
    if (first) entry.items.unshift(item);
    else entry.items.push(item);
    if (!persist() && !item.images?.length) {
      entry.items.splice(entry.items.indexOf(item), 1);
      cleanupIfEmpty(k);
      throw new Error(tr("orca.queue.saveFailed"));
    }
    render();
    return { ...item };
  }

  function remove(idOrIndex, keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return getQueue(k);
    const entry = ensureEntry(k);
    if (!entry) return [];

    let idx = -1;
    if (typeof idOrIndex === "number") {
      idx = idOrIndex;
    } else if (idOrIndex && typeof idOrIndex === "object" && idOrIndex.id) {
      idx = entry.items.findIndex((it) => it.id === String(idOrIndex.id));
    } else {
      const targetId = String(idOrIndex || "");
      idx = entry.items.findIndex((it) => it.id === targetId);
    }

    if (idx >= 0 && idx < entry.items.length) {
      entry.items.splice(idx, 1);
      if (entry.items.length === 0) {
        entry.paused = false;
        entry.pauseReason = "";
      }
      cleanupIfEmpty(k);
      persist();
      render();
    }
    return getQueue(k);
  }

  function move(idOrIndex, directionOrToIndex, keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return getQueue(k);
    const entry = ensureEntry(k);
    if (!entry || entry.items.length < 2) return getQueue(k);

    let fromIdx = -1;
    if (typeof idOrIndex === "number") {
      fromIdx = idOrIndex;
    } else {
      const targetId = String(idOrIndex?.id ?? idOrIndex ?? "");
      fromIdx = entry.items.findIndex((it) => it.id === targetId);
    }
    if (fromIdx < 0 || fromIdx >= entry.items.length) return getQueue(k);

    let toIdx;
    if (directionOrToIndex === "up") toIdx = fromIdx - 1;
    else if (directionOrToIndex === "down") toIdx = fromIdx + 1;
    else toIdx = Number(directionOrToIndex);

    if (!Number.isFinite(toIdx)) return getQueue(k);
    const clamped = Math.max(0, Math.min(entry.items.length - 1, Math.trunc(toIdx)));
    if (clamped !== fromIdx) {
      const [moved] = entry.items.splice(fromIdx, 1);
      entry.items.splice(clamped, 0, moved);
      persist();
      render();
    }
    return getQueue(k);
  }

  function clear(keyOverride, { force = false } = {}) {
    const k = resolveKey(keyOverride);
    if (!k || (!force && drainingKeys.has(k))) return;
    delete store[k];
    persist();
    render();
  }

  function clearImages() {
    for (const [key, entry] of Object.entries(store)) {
      if (!Array.isArray(entry?.items)) continue;
      entry.items = entry.items.filter((item) => !item?.images?.length);
      cleanupIfEmpty(key);
    }
    persist();
    render();
  }

  function pauseOnError(reason = "", keyOverride) {
    const k = resolveKey(keyOverride);
    const entry = ensureEntry(k);
    if (!entry || entry.items.length === 0) return false;
    entry.paused = true;
    entry.pauseReason = String(reason || tr("orca.queue.pausedDefault")).trim();
    persist();
    render();
    return true;
  }

  async function sendItem(idOrIndex, callback, keyOverride, { steer = false } = {}) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return null;
    const entry = store[k];
    if (!entry || !entry.items.length) return null;

    const idx = typeof idOrIndex === "number"
      ? idOrIndex
      : entry.items.findIndex((it) => it.id === String(idOrIndex?.id ?? idOrIndex ?? ""));
    if (idx < 0 || idx >= entry.items.length) return null;

    const item = { ...entry.items[idx] };
    if (typeof callback !== "function") {
      entry.items.splice(idx, 1);
      if (entry.items.length === 0) {
        entry.paused = false;
        entry.pauseReason = "";
      }
      cleanupIfEmpty(k);
      persist();
      render();
      return item;
    }

    const pending = { steer, completed: false, completedRuns: new Set() };
    drainingKeys.set(k, pending);
    entry.inFlightId = item.id;
    let replayCompletion = false;
    let replayNativeCompletion;
    try {
      if (!persist()) throw new Error(tr("orca.queue.saveFailed"));
      render();
      const result = await callback(item, k);
      if (result === false) {
        throw new Error(tr("orca.queue.pausedDefault"));
      }
      if (store[k] === entry) {
        delete entry.inFlightId;
        const curIdx = entry.items.findIndex((it) => it.id === item.id);
        if (result?.deferred && curIdx >= 0) {
          for (const queued of entry.items) {
            queued.waitForNative = true;
            queued.afterTurnId = result.activeTurnId || null;
          }
          persist();
          return null;
        }
        if (curIdx >= 0) entry.items.splice(curIdx, 1);
        if (entry.items.length === 0) {
          entry.paused = false;
          entry.pauseReason = "";
        }
        cleanupIfEmpty(k);
        persist();
        replayCompletion = (pending.completed && result?.nativeSteer === true) ||
          pending.completedRuns.has(result?.runId);
        if (result?.desktopTurnId === pending.nativeCompletion?.terminalTurnId) {
          replayNativeCompletion = pending.nativeCompletion;
        }
      }
      return item;
    } catch (err) {
      if (store[k] === entry) {
        delete entry.inFlightId;
        entry.paused = entry.items.length > 0;
        entry.pauseReason = entry.paused ? String(err?.message || tr("orca.queue.pausedDefault")).trim() : "";
        cleanupIfEmpty(k);
        persist();
      }
      throw err;
    } finally {
      drainingKeys.delete(k);
      render();
      if (replayNativeCompletion) void reconcileNativeTurn(k, replayNativeCompletion);
      else if (replayCompletion) void drainNext(k);
    }
  }

  async function drainNext(keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return null;
    const entry = store[k];
    if (!entry || entry.paused || !entry.items.length) return null;
    if (isRunningForKey(k)) return null;

    try {
      return await sendItem(entry.items[0].id, onSendNext, k);
    } catch {
      return null;
    }
  }

  function resume(keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return getQueue(k);
    const entry = ensureEntry(k);
    if (!entry) return [];
    entry.paused = false;
    entry.pauseReason = "";
    cleanupIfEmpty(k);
    persist();
    render();
    if (entry.items.length > 0 && !isRunningForKey(k)) {
      void drainNext(k);
    }
    return getQueue(k);
  }

  async function steerNow(idOrIndex, keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return null;
    const entry = store[k];
    if (!entry || !entry.items.length) return null;

    const idx = typeof idOrIndex === "number"
      ? idOrIndex
      : entry.items.findIndex((it) => it.id === String(idOrIndex?.id ?? idOrIndex ?? ""));
    if (idx < 0 || idx >= entry.items.length) return null;

    return sendItem(entry.items[idx].id, onSteerNow, k, { steer: true });
  }

  function onTurnComplete(arg = {}) {
    const isStr = typeof arg === "string";
    const sessionKey = isStr ? arg : arg?.sessionKey;
    const error = isStr ? null : arg?.error;
    const k = resolveKey(sessionKey);
    if (!k) return null;
    if (error) {
      pauseOnError(typeof error === "string" ? error : (error?.message || ""), k);
      return null;
    }
    const pending = drainingKeys.get(k);
    if (pending) {
      if (pending.steer) pending.completed = true;
      if (!isStr && arg.runId) pending.completedRuns.add(arg.runId);
      return null;
    }
    return drainNext(k);
  }

  function completedBeforeAcknowledgement(key, runId) {
    return drainingKeys.get(resolveKey(key))?.completedRuns.has(runId) === true;
  }

  function reconcileNativeTurn(key, detail) {
    const k = resolveKey(key);
    const entry = store[k];
    if (!entry?.items.length) return;
    if (detail.externalTurn) {
      const turnId = detail.activeTurnId;
      if (turnId) {
        let changed = false;
        for (const item of entry.items) {
          if (!item.waitForNative || item.afterTurnId !== turnId) {
            item.waitForNative = true;
            item.afterTurnId = turnId;
            changed = true;
          }
        }
        if (changed) persist();
      }
      return;
    }
    const { terminalTurnId, terminalTurnStatus, terminalTurnEndedAtMs } = detail;
    const next = entry.items[0];
    if (detail.session?.status !== "idle" || isRunningForKey(k) || entry.paused || !next.waitForNative ||
        !terminalTurnId || !["completed", "interrupted"].includes(terminalTurnStatus) || entry.lastNativeTurnId === terminalTurnId ||
        (next.afterTurnId ? next.afterTurnId !== terminalTurnId : !(terminalTurnEndedAtMs >= next.createdAtMs))) return;
    const pending = drainingKeys.get(k);
    if (pending) {
      if (pending.steer) pending.nativeCompletion = detail;
      return;
    }
    entry.lastNativeTurnId = terminalTurnId;
    return onTurnComplete({ sessionKey: k, error: terminalTurnStatus === "interrupted" ? tr("orca.queue.pausedInterrupted") : "" });
  }

  const onContainerClick = (event) => {
    const btn = event.target?.closest?.("[data-fq-action]");
    if (!btn || btn.disabled) return;
    if (drainingKeys.has(resolveKey())) return;
    const action = btn.getAttribute("data-fq-action");
    const idx = Number(btn.getAttribute("data-fq-idx"));
    if (action === "up") move(idx, "up");
    else if (action === "down") move(idx, "down");
    else if (action === "remove") remove(idx);
    else if (action === "steer") void steerNow(idx).catch(() => {});
    else if (action === "resume") resume();
    else if (action === "clear") clear();
  };

  if (containerEl && typeof containerEl.addEventListener === "function") {
    containerEl.addEventListener("click", onContainerClick);
  }

  function render() {
    if (!containerEl || typeof document === "undefined") return;
    const k = resolveKey();
    const list = getQueue(k);
    onRender?.({ key: k, count: list.length, sending: drainingKeys.has(k) });
    if (!list.length) {
      containerEl.hidden = true;
      containerEl.innerHTML = "";
      return;
    }

    const lang = getLang();
    const paused = isPaused(k);
    const pauseReason = getPauseReason(k);
    const running = isRunningForKey(k);
    const sending = drainingKeys.has(k);
    const steerAllowed = running && !sending && canSteerForKey(k) && typeof onSteerNow === "function";

    const statusText = sending
      ? tr("orca.queue.sending", null, lang)
      : paused
      ? tr("orca.queue.paused", null, lang) + (pauseReason ? " · " + compactSingleLine(pauseReason, 72) : "")
      : (running
        ? tr("orca.queue.runningHint", { count: list.length }, lang)
        : tr("orca.queue.title", { count: list.length }, lang));

    containerEl.hidden = false;
    containerEl.innerHTML =
      '<div class="fq-wrap' + (paused ? " is-paused" : "") + (sending ? " is-sending" : "") + '">' +
        '<div class="fq-head">' +
          '<span class="fq-status' + (paused ? " is-paused" : (running || sending ? " is-running" : "")) + '">' +
            escapeHtml(statusText) +
          "</span>" +
          '<div class="fq-head-actions">' +
            (paused || !running
              ? '<button type="button" class="btn btn-primary btn-xs" data-fq-action="resume"' + (sending ? " disabled" : "") + ">" +
                  escapeHtml(paused ? tr("orca.queue.resume", null, lang) : tr("orca.queue.sendNext", null, lang)) +
                "</button>"
              : "") +
            '<button type="button" class="btn btn-ghost btn-xs" data-fq-action="clear"' + (sending ? " disabled" : "") + ">" +
              escapeHtml(tr("orca.queue.clear", null, lang)) +
            "</button>" +
          "</div>" +
        "</div>" +
        '<div class="fq-list">' +
          list
            .map((item, idx) => {
              const label = item.images?.length
                ? [item.text, tr("composer.queuedImages", { count: item.images.length }, lang)].filter(Boolean).join(" · ")
                : item.text;
              return '<div class="fq-item" data-fq-id="' + escapeHtml(item.id) + '">' +
                '<span class="fq-idx">#' + (idx + 1) + "</span>" +
                '<span class="fq-text" title="' + escapeHtml(label) + '">' + escapeHtml(compactSingleLine(label, 160)) + "</span>" +
                '<div class="fq-item-actions">' +
                  (steerAllowed && canSteerForKey(k, item)
                    ? '<button type="button" class="btn btn-secondary btn-xs fq-btn-steer" data-fq-action="steer" data-fq-idx="' + idx + '" title="' + escapeHtml(tr("orca.queue.steerTitle", null, lang)) + '">' +
                        escapeHtml(tr("orca.queue.steer", null, lang)) +
                      "</button>"
                    : "") +
                  '<button type="button" class="btn btn-ghost btn-xs" data-fq-action="up" data-fq-idx="' + idx + '"' +
                    (sending || idx === 0 ? " disabled" : "") +
                    ' aria-label="' + escapeHtml(tr("orca.queue.moveUp", null, lang)) + '" title="' + escapeHtml(tr("orca.queue.moveUp", null, lang)) + '">↑</button>' +
                  '<button type="button" class="btn btn-ghost btn-xs" data-fq-action="down" data-fq-idx="' + idx + '"' +
                    (sending || idx === list.length - 1 ? " disabled" : "") +
                    ' aria-label="' + escapeHtml(tr("orca.queue.moveDown", null, lang)) + '" title="' + escapeHtml(tr("orca.queue.moveDown", null, lang)) + '">↓</button>' +
                  '<button type="button" class="btn btn-ghost btn-xs" data-fq-action="remove" data-fq-idx="' + idx + '"' +
                    (sending ? " disabled" : "") +
                    ' aria-label="' + escapeHtml(tr("orca.queue.remove", null, lang)) + '" title="' + escapeHtml(tr("orca.queue.remove", null, lang)) + '">✕</button>' +
                "</div>" +
              "</div>";
            })
            .join("") +
        "</div>" +
      "</div>";
  }

  function destroy() {
    if (containerEl && typeof containerEl.removeEventListener === "function") {
      containerEl.removeEventListener("click", onContainerClick);
    }
  }

  return {
    enqueue,
    remove,
    move,
    moveUp: (idOrIndex, keyOverride) => move(idOrIndex, "up", keyOverride),
    moveDown: (idOrIndex, keyOverride) => move(idOrIndex, "down", keyOverride),
    clear,
    clearImages,
    pauseOnError,
    resume,
    sendItem,
    isSending,
    drainNext,
    onTurnComplete,
    completedBeforeAcknowledgement,
    reconcileNativeTurn,
    steerNow,
    getQueue,
    getCount,
    isPaused,
    getPauseReason,
    render,
    destroy
  };
}

// ============================================================================
// 4. PROMPT HISTORY CONTROLLER (ArrowUp/ArrowDown + Draft Stash Backup)
// ============================================================================

export function createPromptHistoryController({
  storageKey = PROMPT_HISTORY_STORAGE_KEY,
  maxItems = 50,
  storage: storageArg
} = {}) {
  const storage = resolveStorage(storageArg);
  const cap = Math.max(1, Number(maxItems) || 50);
  const raw = safeJsonParse(storage.getItem(storageKey), []);
  let history = Array.isArray(raw)
    ? raw.filter((item) => typeof item === "string" && item.trim()).slice(-cap)
    : [];

  let cursor = -1;
  let stashedDraft = "";

  function persist() {
    try {
      storage.setItem(storageKey, JSON.stringify(history));
    } catch {}
  }

  function push(prompt) {
    const clean = String(prompt ?? "").trim();
    if (!clean) return history.slice();
    history = history.filter((item) => item !== clean);
    history.push(clean);
    if (history.length > cap) {
      history = history.slice(history.length - cap);
    }
    cursor = -1;
    stashedDraft = "";
    persist();
    return history.slice();
  }

  function reset() {
    cursor = -1;
    stashedDraft = "";
  }

  function clear() {
    history = [];
    reset();
    persist();
  }

  function recallPrev(currentValue = "") {
    if (!history.length) return null;
    if (cursor === -1) {
      stashedDraft = String(currentValue ?? "");
      cursor = history.length - 1;
    } else if (cursor > 0) {
      cursor -= 1;
    }
    return history[cursor] ?? null;
  }

  function recallNext() {
    if (cursor === -1) return null;
    if (cursor < history.length - 1) {
      cursor += 1;
      return history[cursor];
    }
    cursor = -1;
    const restored = stashedDraft;
    stashedDraft = "";
    return restored;
  }

  function attach(textareaEl, { onChange } = {}) {
    if (!textareaEl || typeof textareaEl.addEventListener !== "function") {
      return () => {};
    }

    const onInput = () => {
      reset();
    };

    const onKeydown = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.isComposing) return;

      if (event.key === "ArrowUp") {
        const val = String(textareaEl.value || "");
        const atStart = textareaEl.selectionStart === 0 && textareaEl.selectionEnd === 0;
        const canRecall =
          val === "" ||
          atStart ||
          (cursor !== -1 && !val.includes("\n"));
        if (!canRecall) return;
        const prev = recallPrev(val);
        if (prev !== null) {
          event.preventDefault();
          textareaEl.value = prev;
          try {
            textareaEl.setSelectionRange(prev.length, prev.length);
          } catch {}
          onChange?.(prev);
        }
        return;
      }

      if (event.key === "ArrowDown" && cursor !== -1) {
        const val = String(textareaEl.value || "");
        const atEnd = textareaEl.selectionStart === val.length && textareaEl.selectionEnd === val.length;
        if (!atEnd && val.includes("\n")) return;
        const next = recallNext();
        if (next !== null) {
          event.preventDefault();
          textareaEl.value = next;
          try {
            textareaEl.setSelectionRange(next.length, next.length);
          } catch {}
          onChange?.(next);
        }
      }
    };

    textareaEl.addEventListener("input", onInput);
    textareaEl.addEventListener("keydown", onKeydown);
    return () => {
      textareaEl.removeEventListener("input", onInput);
      textareaEl.removeEventListener("keydown", onKeydown);
    };
  }

  return {
    push,
    record: push,
    add: push,
    getHistory: () => history.slice(),
    recallPrev,
    recallNext,
    reset,
    resetCursor: reset,
    clear,
    attach,
    attachTextarea: attach
  };
}

// ============================================================================
// 5. PROMPT JUMP RAIL CONTROLLER (>= 4 User Turns, Smooth Scroll + Flash + Sync)
// ============================================================================

export function createPromptJumpRailController({ railEl, viewportEl } = {}) {
  let scrollRaf = 0;
  let flashTimer = null;
  let bound = false;

  function findTargetMessageEl(msgId, userIdx) {
    if (!viewportEl || typeof viewportEl.querySelector !== "function") return null;
    if (msgId) {
      const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(msgId)
        : msgId.replace(/"/g, '\\"');
      const byAttr = viewportEl.querySelector('[data-msg-id="' + escaped + '"]');
      if (byAttr) return byAttr;
    }
    const rows = viewportEl.querySelectorAll(".msg-row.is-user, .msg-row.user");
    return rows[userIdx] || null;
  }

  function syncActive() {
    if (!railEl || !viewportEl || railEl.hidden) return;
    const ticks = Array.from(railEl.querySelectorAll(".pjr-tick"));
    if (!ticks.length) return;
    const vpRect = viewportEl.getBoundingClientRect();
    let bestTick = ticks[0];
    let bestDist = Infinity;

    for (const tick of ticks) {
      const target = findTargetMessageEl(tick.getAttribute("data-jump-msg-id") || "", Number(tick.getAttribute("data-user-idx")));
      if (!target || typeof target.getBoundingClientRect !== "function") continue;
      const dist = Math.abs(target.getBoundingClientRect().top - vpRect.top - 24);
      if (dist < bestDist) {
        bestDist = dist;
        bestTick = tick;
      }
    }

    for (const tick of ticks) {
      tick.classList.toggle("is-active", tick === bestTick);
    }
  }

  const onRailClick = (event) => {
    const btn = event.target?.closest?.(".pjr-tick");
    if (!btn) return;
    const msgId = btn.getAttribute("data-jump-msg-id") || "";
    const userIdx = Number(btn.getAttribute("data-user-idx"));
    const target = findTargetMessageEl(msgId, userIdx);
    if (!target) return;

    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    target.classList.remove("is-jump-flash");
    void target.offsetWidth;
    target.classList.add("is-jump-flash");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      target.classList.remove("is-jump-flash");
    }, JUMP_FLASH_MS);

    for (const tick of railEl.querySelectorAll(".pjr-tick")) {
      tick.classList.toggle("is-active", tick === btn);
    }
  };

  const onViewportScroll = () => {
    if (scrollRaf) return;
    const schedule = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : (fn) => setTimeout(fn, 16);
    scrollRaf = schedule(() => {
      scrollRaf = 0;
      syncActive();
    });
  };

  function bindListeners() {
    if (bound) return;
    bound = true;
    if (railEl && typeof railEl.addEventListener === "function") {
      railEl.addEventListener("click", onRailClick);
    }
    if (viewportEl && typeof viewportEl.addEventListener === "function") {
      viewportEl.addEventListener("scroll", onViewportScroll, { passive: true });
    }
  }

  function unbindListeners() {
    if (!bound) return;
    bound = false;
    if (railEl && typeof railEl.removeEventListener === "function") {
      railEl.removeEventListener("click", onRailClick);
    }
    if (viewportEl && typeof viewportEl.removeEventListener === "function") {
      viewportEl.removeEventListener("scroll", onViewportScroll);
    }
    if (scrollRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    clearTimeout(flashTimer);
  }

  function update(messages) {
    if (!railEl || typeof document === "undefined") return;
    const lang = getLang();
    const userMsgs = [];
    for (const msg of Array.isArray(messages) ? messages : []) {
      if (!msg || typeof msg !== "object") continue;
      if (String(msg.role || "").toLowerCase() !== "user") continue;
      const preview = compactSingleLine(msg.text || msg.content || "", 72) || tr("orca.jumpRail.emptyPreview", null, lang);
      userMsgs.push({
        id: String(msg.id || msg.msgId || msg.messageId || ""),
        userIdx: userMsgs.length,
        preview
      });
    }

    if (userMsgs.length < 4) {
      railEl.hidden = true;
      railEl.innerHTML = "";
      unbindListeners();
      return;
    }

    let sampled = userMsgs;
    if (userMsgs.length > MAX_JUMP_TICKS) {
      sampled = [];
      const step = (userMsgs.length - 1) / (MAX_JUMP_TICKS - 1);
      for (let i = 0; i < MAX_JUMP_TICKS; i++) {
        sampled.push(userMsgs[Math.round(i * step)]);
      }
    }

    railEl.hidden = false;
    railEl.innerHTML =
      '<div class="pjr-track" role="navigation" aria-label="' + escapeHtml(tr("orca.jumpRail.aria", null, lang)) + '">' +
        sampled
          .map((turn) => (
            '<button type="button" class="pjr-tick" data-jump-msg-id="' + escapeHtml(turn.id) + '" data-user-idx="' + turn.userIdx + '" aria-label="' + escapeHtml(tr("orca.jumpRail.turnAria", { index: turn.userIdx + 1 }, lang)) + '">' +
              '<span class="pjr-bar" aria-hidden="true"></span>' +
              '<span class="pjr-tooltip">#' + (turn.userIdx + 1) + " " + escapeHtml(turn.preview) + "</span>" +
            "</button>"
          ))
          .join("") +
      "</div>";

    bindListeners();
    syncActive();
  }

  function destroy() {
    unbindListeners();
    if (railEl) {
      railEl.hidden = true;
      railEl.innerHTML = "";
    }
  }

  return {
    update,
    render: update,
    syncActive,
    destroy
  };
}

// ============================================================================
// 6. PLAN PROGRESS STRIP & LIVE PROGRESS STRIP RENDERERS
// ============================================================================

const planStripHandlersMap = new WeakMap();

export function renderPlanProgressStrip(stripEl, messages) {
  if (!stripEl || typeof document === "undefined") return;
  const plan = Array.isArray(messages)
    ? extractPlanProgress(messages)
    : (messages && Array.isArray(messages.items)
      ? {
          total: messages.items.length,
          done: messages.items.filter((it) => it && it.done).length,
          items: messages.items
        }
      : null);

  if (!plan || !plan.items.length) {
    stripEl.hidden = true;
    stripEl.innerHTML = "";
    return;
  }

  const lang = getLang();
  const pct = plan.total > 0 ? Math.round((plan.done / plan.total) * 100) : 0;
  const expanded = stripEl.dataset?.expanded === "1";
  const nextPending = plan.items.find((item) => !item.done);
  const headline = nextPending ? nextPending.text : tr("orca.plan.allDone", null, lang);

  stripEl.hidden = false;
  stripEl.innerHTML =
    '<div class="pps-card' + (expanded ? " is-open" : "") + '">' +
      '<button type="button" class="pps-summary" data-pps-toggle="1" aria-expanded="' + (expanded ? "true" : "false") + '" aria-label="' + escapeHtml(tr("orca.plan.toggleAria", null, lang)) + '">' +
        '<span class="pps-icon" aria-hidden="true">' + (plan.done === plan.total ? "✓" : "▤") + "</span>" +
        '<span class="pps-count">' + plan.done + "/" + plan.total + "</span>" +
        '<span class="pps-bar-track" aria-hidden="true"><span class="pps-bar-fill" style="width:' + pct + '%"></span></span>' +
        '<span class="pps-current">' + escapeHtml(headline) + "</span>" +
        '<span class="pps-chevron" aria-hidden="true">' + (expanded ? "▴" : "▾") + "</span>" +
      "</button>" +
      '<div class="pps-list"' + (expanded ? "" : " hidden") + ">" +
        plan.items
          .map((item) => (
            '<div class="pps-item' + (item.done ? " is-done" : "") + '">' +
              '<span class="pps-mark" aria-hidden="true">' + (item.done ? "✓" : "○") + "</span>" +
              '<span class="pps-item-text">' + escapeHtml(item.text) + "</span>" +
            "</div>"
          ))
          .join("") +
      "</div>" +
    "</div>";

  const prevHandler = planStripHandlersMap.get(stripEl);
  if (prevHandler) {
    stripEl.removeEventListener("click", prevHandler);
  }
  const onClick = (event) => {
    if (!event.target?.closest?.("[data-pps-toggle]")) return;
    const nextExpanded = stripEl.dataset.expanded !== "1";
    stripEl.dataset.expanded = nextExpanded ? "1" : "0";
    renderPlanProgressStrip(stripEl, messages);
  };
  planStripHandlersMap.set(stripEl, onClick);
  stripEl.addEventListener("click", onClick);
}

export function renderLiveProgressStrip(stripEl, messages, isRunning) {
  if (!stripEl || typeof document === "undefined") return;
  const progress = extractLiveProgress(messages, isRunning);
  if (!progress) {
    stripEl.hidden = true;
    stripEl.innerHTML = "";
    return;
  }

  stripEl.hidden = false;
  stripEl.innerHTML =
    '<div class="lps-bar is-phase-' + escapeHtml(progress.phase) + '" role="status" aria-live="polite">' +
      '<span class="status-dot is-running" aria-hidden="true"></span>' +
      '<span class="lps-phase pill pill-accent">' + escapeHtml(progress.label) + "</span>" +
      '<span class="lps-detail">' + escapeHtml(progress.detail) + "</span>" +
    "</div>";
}
