// Orca-inspired UX primitives & UI controllers for Harness Hub.
// Pure helpers are 100% Node-importable without DOM globals.

import { shortenHomePath } from "./rich-render.js";

export const UNREAD_STORAGE_KEY = "harness_hub_unread_v1";
const QUEUE_STORAGE_KEY = "harness_hub_followup_queue_v1";
export const FOLLOWUP_QUEUE_STORAGE_KEY = QUEUE_STORAGE_KEY;
const DRAFTS_STORAGE_KEY = "harness_hub_drafts_v1";
const HISTORY_STORAGE_KEY = "harness_hub_prompt_history_v1";
export const PROMPT_HISTORY_STORAGE_KEY = HISTORY_STORAGE_KEY;
const MAX_DRAFTS = 80;
const MAX_HISTORY = 50;
const MAX_PLAN_ITEMS = 12;
const NOTIFY_COOLDOWN_MS = 10_000;

export const HARNESS_BADGE_META = {
  codex: { label: "Codex", short: "Codex", colorVar: "var(--c-codex, #6366f1)" },
  openclaw: { label: "OpenClaw", short: "Claw", colorVar: "var(--c-openclaw, #f97316)" },
  copilot: { label: "GitHub Copilot", short: "Copilot", colorVar: "var(--c-copilot, #10b981)" },
  antigravity: { label: "反重力", short: "反重力", colorVar: "var(--c-antigravity, #a855f7)" },
  muse: { label: "Muse", short: "Muse", colorVar: "var(--c-muse, #ec4899)" },
  claude: { label: "Claude Code", short: "Claude", colorVar: "var(--c-claude, #d97706)" },
  gemini: { label: "Gemini", short: "Gemini", colorVar: "var(--c-gemini, #4285f4)" },
  ollama: { label: "Ollama 本地模型", short: "Ollama", colorVar: "var(--c-ollama, #14b8a6)" },
  demo: { label: "Demo 演示引擎", short: "Demo", colorVar: "var(--accent)" },
};

export const ATTENTION_META = {
  "needs-you": { state: "needs-you", label: "等你确认", short: "待确认", glyph: "!", rank: 0 },
  "done-unread": { state: "done-unread", label: "已完成未读", short: "未读", glyph: "●", rank: 1 },
  working: { state: "working", label: "运行中", short: "运行中", glyph: "◐", rank: 2 },
  error: { state: "error", label: "执行异常", short: "异常", glyph: "✕", rank: 3 },
  idle: { state: "idle", label: "空闲", short: "空闲", glyph: "○", rank: 4 },
};

const ATTENTION_RANK = {
  "needs-you": 0,
  "done-unread": 1,
  working: 2,
  error: 3,
  idle: 4,
};

const RUNNING_STATUSES = new Set(["running", "in_progress", "streaming", "starting"]);
const WAITING_STATUSES = new Set([
  "waiting",
  "waiting_input",
  "needs_input",
  "needs-you",
  "awaiting_approval",
  "pending_interaction",
]);
const ERROR_STATUSES = new Set(["error", "failed", "errored"]);
const CANCEL_STATUSES = new Set(["cancelled", "canceled", "aborted", "stopped", "interrupted"]);
const KNOWN_VIEWS = new Set(["assistant", "launchpad", "runtime", "skills", "kb"]);

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function sessionKeyOf(sessionOrHarness, id) {
  if (sessionOrHarness && typeof sessionOrHarness === "object") {
    const h = String(sessionOrHarness.harness || "").trim();
    const sid = String(sessionOrHarness.id || "").trim();
    return h && sid ? h + ":" + sid : sid || h;
  }
  const h = String(sessionOrHarness || "").trim();
  const sid = String(id || "").trim();
  return h && sid ? h + ":" + sid : sid || h;
}

function hasKeyInCollection(collection, key) {
  if (!collection || !key) return false;
  if (collection instanceof Set) return collection.has(key);
  if (collection instanceof Map) return Boolean(collection.get(key));
  if (Array.isArray(collection)) return collection.includes(key);
  if (typeof collection === "object") return Boolean(collection[key]);
  return false;
}

function toKeySet(collection) {
  const out = new Set();
  if (!collection) return out;
  if (collection instanceof Set) {
    for (const k of collection) if (k) out.add(String(k));
    return out;
  }
  if (collection instanceof Map) {
    for (const [k, v] of collection.entries()) if (v && k) out.add(String(k));
    return out;
  }
  if (Array.isArray(collection)) {
    for (const k of collection) if (k) out.add(String(k));
    return out;
  }
  if (typeof collection === "object") {
    for (const [k, v] of Object.entries(collection)) if (v && k) out.add(String(k));
  }
  return out;
}

function resolveStorage(arg) {
  const candidate =
    arg && typeof arg === "object" && "storage" in arg ? arg.storage : arg;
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
  const mem = new Map();
  return {
    getItem(k) {
      return mem.has(k) ? mem.get(k) : null;
    },
    setItem(k, v) {
      mem.set(k, String(v));
    },
    removeItem(k) {
      mem.delete(k);
    },
  };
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

function fmtRelativeTime(ms) {
  const t = Number(ms) || 0;
  if (!t) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return Math.floor(diffSec / 60) + "m 前";
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + "h 前";
  const d = new Date(t);
  const pad = (n) => String(n).padStart(2, "0");
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}

function getHarnessMeta(harness) {
  const raw = String(harness || "codex").trim();
  const h = raw.toLowerCase();
  if (HARNESS_BADGE_META[h]) return HARNESS_BADGE_META[h];
  if (h.startsWith("remote:")) {
    const parts = raw.split(":");
    const baseKey = String(parts[2] || "").toLowerCase();
    const base = HARNESS_BADGE_META[baseKey];
    const nodePart = parts[1] || "远端";
    return {
      label: (base ? base.label : parts[2] || raw) + " (" + nodePart + ")",
      short: (base ? base.short : parts[2] || "远端") + "@远端",
      colorVar: base ? base.colorVar : "var(--accent)",
    };
  }
  return { label: raw || "Unknown", short: raw || "?", colorVar: "var(--accent)" };
}

export function renderAttentionGlyphHtml(state, { compact = false } = {}) {
  const meta = ATTENTION_META[state] || ATTENTION_META.idle;
  return (
    '<span class="att-glyph is-' +
    escHtml(meta.state) +
    (compact ? " is-compact" : "") +
    '" title="' +
    escHtml(meta.label) +
    '" aria-label="' +
    escHtml(meta.label) +
    '"></span>'
  );
}

// ============================================================================
// 1. PURE HELPERS (Node-importable without DOM)
// ============================================================================

export function computeSessionAttentionState(session, ctx = {}) {
  if (!session || typeof session !== "object") return "idle";
  const key = sessionKeyOf(session);
  const unreadMap = ctx?.unreadMap;
  const pendingInteractionKeys = ctx?.pendingInteractionKeys;
  const status = String(session.status || "idle").toLowerCase();

  if (
    hasKeyInCollection(pendingInteractionKeys, key) ||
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

  if (hasKeyInCollection(unreadMap, key)) {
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

  const activeKey = String(ctx?.activeKey || "");
  const limit = ctx?.limit === undefined ? 6 : ctx.limit;

  const decorated = list.map((session, idx) => {
    const key = sessionKeyOf(session);
    const att = computeSessionAttentionState(session, ctx);
    let rank = ATTENTION_RANK[att] ?? 4;
    if (activeKey && key === activeKey && att === "idle") {
      rank = 5;
    }
    return {
      session,
      rank,
      updatedAtMs: Number(session?.updatedAtMs || session?.createdAtMs || 0),
      pinned: session?.pinned ? 1 : 0,
      idx,
    };
  });

  decorated.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    if (b.pinned !== a.pinned) return b.pinned - a.pinned;
    return a.idx - b.idx;
  });

  const sorted = decorated.map((d) => d.session);
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 0) {
    return sorted.slice(0, limit);
  }
  return sorted;
}

function normalizeDiffSideLabel(side) {
  const s = String(side || "").toLowerCase();
  if (s === "add" || s === "+" || s === "new" || s === "right") return "+ 新增行";
  if (s === "del" || s === "-" || s === "old" || s === "left") return "- 删除行";
  if (s === "context" || s === "ctx" || s === " ") return "上下文";
  return "";
}

function formatInlineSnippet(code) {
  const clean = String(code ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  const single = clean.replace(/\s+/g, " ").slice(0, 140);
  const fence = single.includes("`") ? "``" : "`";
  return fence + (fence === "``" ? " " + single + " " : single) + fence;
}

export function buildDiffAnnotationPrompt(opts = {}, extraOpts = null) {
  const normalizedOpts = Array.isArray(opts)
    ? { ...(extraOpts && typeof extraOpts === "object" ? extraOpts : {}), annotations: opts }
    : opts && typeof opts === "object"
    ? opts
    : {};
  const { cwd = "", branch = "", annotations = [] } = normalizedOpts;
  const valid = (Array.isArray(annotations) ? annotations : [])
    .filter((a) => a && typeof a === "object" && String(a.comment ?? a.text ?? a.note ?? "").trim())
    .map((a) => ({
      file: shortenHomePath(String(a.file || "(未指定文件)").trim()),
      line: a.line !== undefined && a.line !== null && String(a.line).trim() !== "" ? Number(a.line) : null,
      side: String(a.side || "").trim(),
      code: String(a.code || ""),
      comment: String(a.comment ?? a.text ?? a.note ?? "").trim(),
    }));

  if (!valid.length) return "";

  const byFile = new Map();
  for (const item of valid) {
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }

  const lines = [];
  const metaParts = [];
  const cleanCwd = shortenHomePath(String(cwd || "").trim());
  if (cleanCwd) metaParts.push("工作区 `" + cleanCwd + "`");
  if (branch) metaParts.push("分支 `" + String(branch).trim() + "`");

  lines.push(
    "请按以下 Diff 逐行批注修改代码（共 " +
      valid.length +
      " 处，涉及 " +
      byFile.size +
      " 个文件）："
  );
  if (metaParts.length) {
    lines.push("> " + metaParts.join(" · "));
  }
  lines.push("");

  for (const [file, items] of byFile.entries()) {
    const sorted = items.slice().sort((a, b) => {
      const la = Number.isFinite(a.line) ? a.line : Number.MAX_SAFE_INTEGER;
      const lb = Number.isFinite(b.line) ? b.line : Number.MAX_SAFE_INTEGER;
      return la - lb;
    });
    lines.push("### `" + file + "`");
    for (const item of sorted) {
      const sideLabel = normalizeDiffSideLabel(item.side);
      const anchor = Number.isFinite(item.line)
        ? "**L" + item.line + "**" + (sideLabel ? " (" + sideLabel + ")" : "")
        : "**文件批注**" + (sideLabel ? " (" + sideLabel + ")" : "");
      const snippet = formatInlineSnippet(item.code);
      if (snippet) {
        lines.push("- " + anchor + " " + snippet);
        lines.push("  - 修改要求：" + item.comment.replace(/\n+/g, "\n    "));
      } else {
        lines.push("- " + anchor + "：" + item.comment.replace(/\n+/g, "\n  "));
      }
    }
    lines.push("");
  }

  lines.push("请逐条定位上述文件与行号完成修改，并在完成后简要说明每处变更与验证结果。");
  return lines.join("\n").trim();
}

function safeDecode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const LEGACY_VIEW_ALIASES = {
  workspace: "launchpad",
  discovery: "runtime",
  memory: "kb",
};

function normalizeRouteView(rawView) {
  const low = String(rawView || "").trim().toLowerCase();
  return LEGACY_VIEW_ALIASES[low] || low;
}

export function parseHashRoute(hash) {
  let raw = String(hash ?? "").trim();
  if (raw.startsWith("#")) raw = raw.slice(1);
  if (raw.startsWith("!")) raw = raw.slice(1);
  raw = raw.trim();
  if (!raw) return { view: "launchpad" };

  // Support legacy query-style hashes (#view=assistant&thread=..., #session=<h>/<id>, #view=workspace)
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
        const mapped = normalizeRouteView(safeDecode(v));
        if (KNOWN_VIEWS.has(mapped)) view = mapped;
      } else if (k === "thread" && v) {
        threadId = safeDecode(v).trim();
      }
    }
    if (harness && sessionId) {
      return { view: "session", harness, id: sessionId, sessionId };
    }
    if (view === "assistant" && threadId) {
      return { view: "assistant", id: threadId, threadId };
    }
    if (view) {
      return { view };
    }
    return { view: "launchpad" };
  }

  const qIdx = raw.indexOf("?");
  if (qIdx >= 0) raw = raw.slice(0, qIdx);
  raw = raw.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!raw) return { view: "launchpad" };

  const parts = raw.split("/");
  const head = parts[0].toLowerCase();
  if ((head === "session" || head === "workspace") && parts.length >= 3) {
    const harness = safeDecode(parts[1]).trim();
    const id = safeDecode(parts.slice(2).join("/")).trim();
    if (harness && id) {
      return { view: "session", harness, id, sessionId: id };
    }
  }
  if (head === "assistant" && parts.length >= 2) {
    const id = safeDecode(parts.slice(1).join("/")).trim();
    if (id) {
      return { view: "assistant", id, threadId: id };
    }
  }
  const mappedHead = normalizeRouteView(head);
  if (KNOWN_VIEWS.has(mappedHead)) {
    return { view: mappedHead };
  }
  return { view: "launchpad" };
}

export function formatHashRoute(route) {
  if (!route) return "#/launchpad";
  if (typeof route === "string") {
    const clean = normalizeRouteView(route.replace(/^#?(?:view=|\/)?/, ""));
    return KNOWN_VIEWS.has(clean) ? "#/" + clean : "#/launchpad";
  }
  const rawView = String(route.view || "").trim().toLowerCase();
  const view = normalizeRouteView(rawView);
  const harness = String(route.harness || "").trim();
  const sid = String(route.sessionId ?? route.id ?? "").trim();
  if ((rawView === "session" || view === "launchpad" || !rawView) && harness && sid) {
    return (
      "#/session/" +
      encodeURIComponent(harness) +
      "/" +
      encodeURIComponent(sid)
    );
  }
  if (view === "assistant" && (route.threadId || sid)) {
    return "#/assistant/" + encodeURIComponent(String(route.threadId || sid).trim());
  }
  if (KNOWN_VIEWS.has(view)) {
    return "#/" + view;
  }
  return "#/launchpad";
}

function parsePlanJsonItemsFromArray(arr) {
  if (!Array.isArray(arr) || !arr.length) return [];
  const out = [];
  for (const entry of arr) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ text: entry.trim().slice(0, 140), done: false, inProgress: false });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const rawText = entry.step ?? entry.content ?? entry.text ?? entry.title ?? entry.task ?? entry.label ?? "";
    const text = String(rawText).replace(/\s+/g, " ").trim().slice(0, 140);
    if (!text) continue;
    const st = String(entry.status || "").toLowerCase();
    const done =
      entry.done === true ||
      entry.completed === true ||
      entry.checked === true ||
      st === "completed" ||
      st === "done" ||
      st === "finished";
    const inProgress =
      !done && (entry.inProgress === true || st === "in_progress" || st === "in-progress" || st === "running" || st === "active");
    out.push({ text, done, inProgress });
  }
  return out;
}

function extractPlanItemsFromText(rawText) {
  const src = String(rawText || "").replace(/\r\n/g, "\n");
  if (!src.trim()) return [];

  const jsonCandidates = [];
  const trimmed = src.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    jsonCandidates.push(trimmed);
  }
  const fenceRe = /```(?:json|plan)?[ \t]*\n([\s\S]*?)```/gi;
  let fm;
  while ((fm = fenceRe.exec(src)) !== null) {
    if (fm[1] && fm[1].length < 24_000) jsonCandidates.push(fm[1].trim());
  }
  if (!jsonCandidates.length && /"(?:plan|todos|steps)"\s*:\s*\[/.test(src)) {
    const start = src.indexOf("{");
    const end = src.lastIndexOf("}");
    if (start >= 0 && end > start && end - start < 24_000) {
      jsonCandidates.push(src.slice(start, end + 1));
    }
  }

  for (const cand of jsonCandidates) {
    try {
      const parsed = JSON.parse(cand);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed?.plan || parsed?.todos || parsed?.steps || parsed?.items;
      const items = parsePlanJsonItemsFromArray(arr);
      if (items.length) return items;
    } catch {}
  }

  const lines = src.split("\n");
  let inFence = false;
  const items = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^(?:```|~~~)/.test(t)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+\[([ xX✓✔\-~])\]\s+(.+)$/);
    if (!m) continue;
    const mark = m[1];
    const done = mark === "x" || mark === "X" || mark === "✓" || mark === "✔";
    const inProgress = mark === "~" || mark === "-";
    const text = m[2]
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    if (text) {
      items.push({ text, done, inProgress });
    }
  }
  return items;
}

export function extractActivePlanItems(messages) {
  const empty = { items: [], doneCount: 0, totalCount: 0, completed: 0, total: 0, percent: 0 };
  if (!Array.isArray(messages) || !messages.length) return empty;

  const startIdx = Math.max(0, messages.length - 25);
  for (let i = messages.length - 1; i >= startIdx; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || m.type || "").toLowerCase();
    if (role === "user") continue;

    let rawItems = [];
    const structured = m.plan || m.todos || m.steps || (m.kind === "plan" ? m.items : null);
    if (Array.isArray(structured) && structured.length) {
      rawItems = parsePlanJsonItemsFromArray(structured);
    }
    if (!rawItems.length) {
      const textParts = [m.text, m.content, m.output, m.summary, m.arguments, m.input]
        .filter((v) => typeof v === "string" && v.trim())
        .join("\n");
      if (textParts) {
        rawItems = extractPlanItemsFromText(textParts);
      }
    }

    if (rawItems.length) {
      const seen = new Set();
      const deduped = [];
      for (const it of rawItems) {
        const key = it.text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push({
          text: it.text,
          done: Boolean(it.done),
          ...(it.inProgress ? { inProgress: true } : {}),
        });
        if (deduped.length >= MAX_PLAN_ITEMS) break;
      }
      const doneCount = deduped.filter((it) => it.done).length;
      const totalCount = deduped.length;
      const percent = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
      return {
        items: deduped,
        doneCount,
        totalCount,
        completed: doneCount,
        total: totalCount,
        percent,
      };
    }
  }

  return empty;
}

export function createFollowupQueueModel(storageArg) {
  const storage = resolveStorage(storageArg);

  function loadAll() {
    const parsed = safeJsonParse(storage.getItem(QUEUE_STORAGE_KEY), {});
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  }

  let store = loadAll();
  const sending = new Set();
  const completed = new Set();
  for (const entry of Object.values(store)) {
    if (!entry?.inFlightId) continue;
    delete entry.inFlightId;
    entry.paused = true;
    entry.pauseReason = "上次发送结果未确认，请核对会话后移除已发送消息或手动继续";
  }

  function persist() {
    try {
      const persistable = {};
      for (const [key, entry] of Object.entries(store)) {
        const items = (Array.isArray(entry?.items) ? entry.items : []).filter((item) => !item?.payload?.images?.length);
        if (items.length) persistable[key] = { ...entry, items };
      }
      storage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(persistable));
      return true;
    } catch {
      return false;
    }
  }

  function ensureEntry(sessionKey) {
    const k = String(sessionKey || "").trim();
    if (!k) return null;
    if (!store[k] || typeof store[k] !== "object") {
      store[k] = { items: [], paused: false, pauseReason: "" };
    }
    if (!Array.isArray(store[k].items)) store[k].items = [];
    return store[k];
  }

  function cleanupIfEmpty(sessionKey) {
    const k = String(sessionKey || "").trim();
    const entry = store[k];
    if (entry && entry.items.length === 0 && !entry.paused) {
      delete store[k];
    }
  }

  function getQueue(sessionKey) {
    const k = String(sessionKey || "").trim();
    const entry = k ? store[k] : null;
    return entry && Array.isArray(entry.items) ? entry.items.map((it) => ({ ...it })) : [];
  }

  function isPaused(sessionKey) {
    const k = String(sessionKey || "").trim();
    return Boolean(k && store[k]?.paused);
  }

  function getPauseReason(sessionKey) {
    const k = String(sessionKey || "").trim();
    return String((k && store[k]?.pauseReason) || "");
  }

  function enqueue(sessionKey, itemOrText, overrides = null, { first = false } = {}) {
    const entry = ensureEntry(sessionKey);
    if (!entry) return null;
    const isObj = Boolean(itemOrText && typeof itemOrText === "object");
    const rawText =
      typeof itemOrText === "string"
        ? itemOrText
        : itemOrText?.prompt ?? itemOrText?.text ?? "";
    const text = String(rawText || "").trim();
    if (!text && !itemOrText?.payload?.images?.length) return null;
    const item = {
      ...(isObj ? itemOrText : {}),
      id:
        (isObj && itemOrText?.id) ||
        "fq_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7),
      text,
      prompt: text,
      overrides:
        isObj && itemOrText?.overrides !== undefined
          ? itemOrText.overrides
          : overrides || null,
      createdAtMs:
        (isObj && Number(itemOrText?.createdAtMs)) || Date.now(),
    };
    if (first) entry.items.unshift(item);
    else entry.items.push(item);
    persist();
    return { ...item };
  }

  function remove(sessionKey, idOrIndex) {
    if (sending.has(sessionKey)) return getQueue(sessionKey);
    const entry = ensureEntry(sessionKey);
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
      cleanupIfEmpty(sessionKey);
      persist();
    }
    return getQueue(sessionKey);
  }

  function move(sessionKey, fromIdOrIndex, toIndexOrDir) {
    if (sending.has(sessionKey)) return getQueue(sessionKey);
    const entry = ensureEntry(sessionKey);
    if (!entry || entry.items.length < 2) return getQueue(sessionKey);

    let fromIdx = -1;
    let toIdx = -1;
    if (typeof fromIdOrIndex === "number") {
      fromIdx = fromIdOrIndex;
      if (toIndexOrDir === "up") toIdx = fromIdx - 1;
      else if (toIndexOrDir === "down") toIdx = fromIdx + 1;
      else toIdx = Number(toIndexOrDir);
    } else {
      const targetId = String(fromIdOrIndex || "");
      fromIdx = entry.items.findIndex((it) => it.id === targetId);
      if (fromIdx < 0) return getQueue(sessionKey);
      if (toIndexOrDir === "up") toIdx = fromIdx - 1;
      else if (toIndexOrDir === "down") toIdx = fromIdx + 1;
      else if (typeof toIndexOrDir === "number") {
        toIdx = toIndexOrDir < 0 ? fromIdx + toIndexOrDir : toIndexOrDir;
      }
    }

    if (fromIdx < 0 || fromIdx >= entry.items.length || !Number.isFinite(toIdx)) {
      return getQueue(sessionKey);
    }
    const clampedTo = Math.max(0, Math.min(entry.items.length - 1, Math.trunc(toIdx)));
    if (clampedTo !== fromIdx) {
      const [moved] = entry.items.splice(fromIdx, 1);
      entry.items.splice(clampedTo, 0, moved);
      persist();
    }
    return getQueue(sessionKey);
  }

  function shiftNext(sessionKey) {
    const entry = ensureEntry(sessionKey);
    if (!entry || entry.paused || entry.items.length === 0) return null;
    const next = entry.items.shift();
    cleanupIfEmpty(sessionKey);
    persist();
    return next ? { ...next } : null;
  }

  function peekNext(sessionKey) {
    const k = String(sessionKey || "").trim();
    const first = k && store[k]?.items?.[0];
    return first ? { ...first } : null;
  }

  function pauseOnError(sessionKey, reason = "") {
    const entry = ensureEntry(sessionKey);
    if (!entry) return false;
    if (entry.items.length === 0) return false;
    entry.paused = true;
    entry.pauseReason = String(reason || "上一轮执行异常，已暂停队列").trim();
    persist();
    return true;
  }

  function resume(sessionKey) {
    const entry = ensureEntry(sessionKey);
    if (!entry || sending.has(sessionKey)) return getQueue(sessionKey);
    entry.paused = false;
    entry.pauseReason = "";
    cleanupIfEmpty(sessionKey);
    persist();
    return getQueue(sessionKey);
  }

  function clear(sessionKey) {
    const k = String(sessionKey || "").trim();
    if (!k || sending.has(k)) return;
    delete store[k];
    persist();
  }

  function clearImages() {
    for (const [key, entry] of Object.entries(store)) {
      if (!Array.isArray(entry?.items)) continue;
      entry.items = entry.items.filter((item) => !item?.payload?.images?.length);
      cleanupIfEmpty(key);
    }
    persist();
  }

  function getCount(sessionKey) {
    const k = String(sessionKey || "").trim();
    return (k && store[k]?.items?.length) || 0;
  }

  function bindPendingTurn(sessionKey, turnId, { replace = false, clearUnknown = false } = {}) {
    if (!turnId && !clearUnknown) return;
    const items = store[sessionKey]?.items || [];
    let changed = false;
    for (const item of items) {
      if ((!item.afterTurnId || replace) && item.afterTurnId !== turnId) {
        if (turnId) item.afterTurnId = turnId;
        else delete item.afterTurnId;
        changed = true;
      }
    }
    if (changed) persist();
  }

  function recordCompletion(sessionKey, turnId) {
    if (!turnId) return false;
    const key = sessionKey + "\0" + turnId;
    if (completed.has(key)) return false;
    completed.add(key);
    if (completed.size > 256) completed.delete(completed.values().next().value);
    return true;
  }

  async function sendItem(sessionKey, id, callback, { onChange } = {}) {
    const entry = store[sessionKey];
    const item = entry?.items?.find((row) => row.id === id);
    if (!item || entry.paused || sending.has(sessionKey)) return false;
    sending.add(sessionKey);
    entry.inFlightId = id;
    if (!persist()) {
      sending.delete(sessionKey);
      delete entry.inFlightId;
      pauseOnError(sessionKey, "无法保存发送状态，队列已暂停");
      onChange?.();
      return false;
    }
    let sent = false;
    let deferred = false;
    let error = "";
    try {
      onChange?.();
      const result = await callback(item);
      deferred = result === "deferred";
      sent = !deferred && Boolean(result);
    } catch (cause) {
      error = String(cause?.message || "");
    } finally {
      sending.delete(sessionKey);
      delete entry.inFlightId;
    }
    if (sent && entry.items.some((row) => row.id === id)) remove(sessionKey, id);
    else if (sent || deferred) persist();
    else pauseOnError(sessionKey, error || "发送失败，已保留队列消息");
    onChange?.();
    return sent;
  }

  return {
    enqueue,
    remove,
    move,
    shiftNext,
    peekNext,
    pauseOnError,
    resume,
    clear,
    clearImages,
    getQueue,
    isPaused,
    getPauseReason,
    getCount,
    bindPendingTurn,
    recordCompletion,
    sendItem,
    isSending: (sessionKey) => sending.has(sessionKey),
  };
}

// ============================================================================
// 2. ATTENTION TRACKER & DRAFT/HISTORY STORE
// ============================================================================

export function createAttentionTracker(opts = {}) {
  const storage = resolveStorage(opts);
  const rawUnread = safeJsonParse(storage.getItem(UNREAD_STORAGE_KEY), {});
  const unreadMap = rawUnread && typeof rawUnread === "object" && !Array.isArray(rawUnread) ? { ...rawUnread } : {};
  const prevStatusMap = new Map();
  const notifyCooldown = new Map();

  function persist() {
    try {
      storage.setItem(UNREAD_STORAGE_KEY, JSON.stringify(unreadMap));
    } catch {}
  }

  function isVisibleNow(override) {
    if (typeof override === "boolean") return override;
    if (typeof document === "undefined") return true;
    return document.visibilityState !== "hidden";
  }

  function onStatusTransition(sessionKey, prevStatus, nextStatus, { activeKey = "", isPageVisible } = {}) {
    const key = String(sessionKey || "").trim();
    if (!key) return false;
    const prev = String(prevStatus || "").toLowerCase();
    const next = String(nextStatus || "").toLowerCase();

    prevStatusMap.set(key, next || "idle");

    const wasRunning = RUNNING_STATUSES.has(prev);
    const isNowIdle = next === "idle" || next === "completed" || next === "done";
    const isBadEnd = ERROR_STATUSES.has(next) || CANCEL_STATUSES.has(next);

    if (!wasRunning || !isNowIdle || isBadEnd) return false;
    if (activeKey && key === activeKey && isVisibleNow(isPageVisible)) {
      return false;
    }

    unreadMap[key] = Date.now();
    persist();
    return true;
  }

  function observeSessions(sessions, { activeKey = "", isPageVisible } = {}) {
    const list = Array.isArray(sessions) ? sessions : [];
    const newlyUnread = [];
    const visible = isVisibleNow(isPageVisible);

    for (const s of list) {
      if (!s || typeof s !== "object") continue;
      const key = sessionKeyOf(s);
      if (!key) continue;
      const nextStatus = String(s.status || "idle").toLowerCase();
      const prevStatus = prevStatusMap.get(key);
      if (prevStatus !== undefined) {
        if (onStatusTransition(key, prevStatus, nextStatus, { activeKey, isPageVisible: visible })) {
          newlyUnread.push(s);
        }
      } else {
        prevStatusMap.set(key, nextStatus);
      }
    }
    return newlyUnread;
  }

  function markRead(sessionKey) {
    const key = String(sessionKey || "").trim();
    if (!key || !unreadMap[key]) return false;
    delete unreadMap[key];
    persist();
    return true;
  }

  function markUnread(sessionKey) {
    const key = String(sessionKey || "").trim();
    if (!key) return false;
    unreadMap[key] = Date.now();
    persist();
    return true;
  }

  function markAllRead(pendingKeys) {
    const pendingSet = toKeySet(pendingKeys);
    let cleared = 0;
    for (const key of Object.keys(unreadMap)) {
      if (pendingSet.has(key)) continue;
      delete unreadMap[key];
      cleared++;
    }
    if (cleared > 0) persist();
    return { cleared, remainingPending: pendingSet.size };
  }

  function isUnread(sessionKey) {
    const key = String(sessionKey || "").trim();
    return Boolean(key && unreadMap[key]);
  }

  function getUnreadMap() {
    return { ...unreadMap };
  }

  function getUnreadCount() {
    return Object.keys(unreadMap).length;
  }

  function updateDocumentTitle({ sessions = [], pendingInteractionKeys, baseTitle = "Harness Hub · 统一指挥台" } = {}) {
    const pendingSet = toKeySet(pendingInteractionKeys);
    const countedKeys = new Set();
    for (const k of pendingSet) countedKeys.add(k);

    for (const s of Array.isArray(sessions) ? sessions : []) {
      const key = sessionKeyOf(s);
      if (!key) continue;
      const st = computeSessionAttentionState(s, { unreadMap, pendingInteractionKeys: pendingSet });
      if (st === "needs-you" || st === "done-unread") {
        countedKeys.add(key);
      }
    }
    for (const k of Object.keys(unreadMap)) {
      if (unreadMap[k]) countedKeys.add(k);
    }

    const total = countedKeys.size;
    if (typeof document !== "undefined") {
      document.title = total > 0 ? "(" + total + ") " + baseTitle : baseTitle;
    }
    return total;
  }

  function maybeNotify({ title, body, key = "", onOpen } = {}) {
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    if (document.visibilityState === "visible" && document.hasFocus?.()) return false;

    const dedupeKey = String(key || title || "default");
    const last = notifyCooldown.get(dedupeKey) || 0;
    const now = Date.now();
    if (now - last < NOTIFY_COOLDOWN_MS) return false;
    notifyCooldown.set(dedupeKey, now);

    try {
      const n = new Notification(String(title || "Harness Hub"), {
        body: String(body || "").slice(0, 180),
        tag: dedupeKey,
      });
      n.onclick = () => {
        try {
          window.focus?.();
          onOpen?.(key);
          n.close();
        } catch {}
      };
      return true;
    } catch {
      return false;
    }
  }

  return {
    observeSessions,
    reconcileSessions: observeSessions,
    updateFromSessions: observeSessions,
    onStatusTransition,
    recordTransition: onStatusTransition,
    markRead,
    markUnread,
    markAllRead,
    isUnread,
    getUnreadMap,
    getUnreadCount,
    updateDocumentTitle,
    maybeNotify,
  };
}

export function createDraftAndHistoryStore(opts = {}) {
  const storage = resolveStorage(opts);
  const rawDrafts = safeJsonParse(storage.getItem(DRAFTS_STORAGE_KEY), {});
  const drafts = rawDrafts && typeof rawDrafts === "object" && !Array.isArray(rawDrafts) ? { ...rawDrafts } : {};
  const rawHist = safeJsonParse(storage.getItem(HISTORY_STORAGE_KEY), []);
  let history = Array.isArray(rawHist) ? rawHist.filter((x) => typeof x === "string" && x.trim()).slice(-MAX_HISTORY) : [];

  let cursor = -1;
  let stashedDraft = "";

  function persistDrafts() {
    try {
      const entries = Object.entries(drafts);
      if (entries.length > MAX_DRAFTS) {
        entries.sort((a, b) => (Number(a[1]?.updatedAtMs) || 0) - (Number(b[1]?.updatedAtMs) || 0));
        const removeCount = entries.length - MAX_DRAFTS;
        for (let i = 0; i < removeCount; i++) {
          delete drafts[entries[i][0]];
        }
      }
      storage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(drafts));
    } catch {}
  }

  function persistHistory() {
    try {
      storage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history));
    } catch {}
  }

  function saveDraft(key, text) {
    const k = String(key || "").trim();
    if (!k) return;
    const val = String(text ?? "");
    if (!val.trim()) {
      if (k in drafts) {
        delete drafts[k];
        persistDrafts();
      }
      return;
    }
    drafts[k] = { text: val, updatedAtMs: Date.now() };
    persistDrafts();
  }

  function loadDraft(key) {
    const k = String(key || "").trim();
    if (!k) return "";
    const entry = drafts[k];
    if (typeof entry === "string") return entry;
    return String(entry?.text || "");
  }

  function clearDraft(key) {
    const k = String(key || "").trim();
    if (!k || !(k in drafts)) return;
    delete drafts[k];
    persistDrafts();
  }

  function pushHistory(prompt) {
    const clean = String(prompt || "").trim();
    if (!clean) return history.slice();
    history = history.filter((item) => item !== clean);
    history.push(clean);
    if (history.length > MAX_HISTORY) {
      history = history.slice(history.length - MAX_HISTORY);
    }
    cursor = -1;
    stashedDraft = "";
    persistHistory();
    return history.slice();
  }

  function getHistory() {
    return history.slice();
  }

  function resetCursor() {
    cursor = -1;
    stashedDraft = "";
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

  function attachTextarea(textareaEl, { getKey, onChange } = {}) {
    if (!textareaEl || typeof textareaEl.addEventListener !== "function") return () => {};
    let saveTimer = null;

    const onInput = () => {
      resetCursor();
      const key = typeof getKey === "function" ? getKey() : "";
      const val = textareaEl.value;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        if (key) saveDraft(key, val);
      }, 150);
    };

    const onKeydown = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.isComposing || e.keyCode === 229 || e.which === 229 || e.key === "Process") return;

      if (e.key === "ArrowUp") {
        const val = textareaEl.value || "";
        const atStart = textareaEl.selectionStart === 0 && textareaEl.selectionEnd === 0;
        const canRecall = val === "" || (cursor !== -1 && (atStart || !val.includes("\n")));
        if (!canRecall) return;
        const prev = recallPrev(val);
        if (prev !== null) {
          e.preventDefault();
          textareaEl.value = prev;
          try {
            textareaEl.setSelectionRange(prev.length, prev.length);
          } catch {}
          onChange?.(prev);
        }
        return;
      }

      if (e.key === "ArrowDown" && cursor !== -1) {
        const val = textareaEl.value || "";
        const atEnd =
          textareaEl.selectionStart === val.length && textareaEl.selectionEnd === val.length;
        if (!atEnd && val.includes("\n")) return;
        const next = recallNext();
        if (next !== null) {
          e.preventDefault();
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
      clearTimeout(saveTimer);
      textareaEl.removeEventListener("input", onInput);
      textareaEl.removeEventListener("keydown", onKeydown);
    };
  }

  return {
    saveDraft,
    loadDraft,
    clearDraft,
    pushHistory,
    addHistory: pushHistory,
    recordPrompt: pushHistory,
    getHistory,
    recallPrev,
    recallNext,
    resetCursor,
    resetHistoryCursor: resetCursor,
    attachTextarea,
  };
}

// ============================================================================
// 3. JUMP PALETTE (Cmd+K / Cmd+J · Anti-misclick Frozen Snapshot · Mobile Sheet)
// ============================================================================

function scoreFuzzyMatch(query, haystack) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 1;
  const h = String(haystack || "").toLowerCase();
  if (!h) return 0;
  if (h === q) return 200;
  if (h.startsWith(q)) return 140;
  const idx = h.indexOf(q);
  if (idx >= 0) return 100 - Math.min(35, idx);

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((t) => h.includes(t))) {
    return 80;
  }

  let qi = 0;
  for (let i = 0; i < h.length && qi < q.length; i++) {
    if (h[i] === q[qi]) qi++;
  }
  return qi === q.length ? 30 : 0;
}

export function createJumpPalette(opts = {}) {
  const {
    mountEl,
    getSessions,
    getAttentionState,
    getActiveKey,
    getPendingKeys,
    getPendingInteractionKeys,
    getQuickActions,
    onSelectSession,
    onRunAction,
  } = opts;

  let openState = false;
  let frozenSessions = [];
  let frozenRanked = [];
  let frozenStateMap = new Map();
  let frozenActions = [];
  let query = "";
  let selectedIdx = 0;
  let visibleEntries = [];
  let prevFocusedEl = null;

  function resolveAttention(session, pendingSet) {
    if (typeof getAttentionState === "function") {
      try {
        const res = getAttentionState(session);
        if (res) return res;
      } catch {}
    }
    return computeSessionAttentionState(session, { pendingInteractionKeys: pendingSet });
  }

  function takeSnapshot() {
    const rawSessions = Array.isArray(getSessions?.()) ? getSessions() : [];
    const pendingSet = toKeySet(getPendingKeys?.() ?? getPendingInteractionKeys?.());
    const activeKey = String(getActiveKey?.() || "");

    frozenStateMap = new Map();
    const unreadShim = {};
    for (const s of rawSessions) {
      const k = sessionKeyOf(s);
      const st = resolveAttention(s, pendingSet);
      frozenStateMap.set(k, st);
      if (st === "done-unread") unreadShim[k] = 1;
    }

    frozenSessions = rawSessions.slice();
    frozenRanked = rankSessionsByAttention(frozenSessions, {
      unreadMap: unreadShim,
      pendingInteractionKeys: pendingSet,
      activeKey,
      limit: 6,
    });
    frozenActions = Array.isArray(getQuickActions?.()) ? getQuickActions().slice() : [];
  }

  function buildEntries() {
    const q = query.trim();
    const entries = [];

    if (!q) {
      frozenRanked.forEach((s, idx) => {
        entries.push({
          kind: "session",
          session: s,
          shortcut: idx < 6 ? String(idx + 1) : "",
          attention: frozenStateMap.get(sessionKeyOf(s)) || "idle",
        });
      });
      for (const act of frozenActions) {
        if (!act) continue;
        entries.push({ kind: "action", action: act });
      }
      return entries;
    }

    const matchedSessions = [];
    for (const s of frozenSessions) {
      const hm = getHarnessMeta(s.harness);
      const hay = [
        s.title,
        s.projectName,
        s.groupName,
        s.cwd,
        s.harness,
        hm.label,
        hm.short,
        s.id,
        s.agentId,
      ]
        .filter(Boolean)
        .join(" ");
      const score = scoreFuzzyMatch(q, hay);
      if (score > 0) {
        const att = frozenStateMap.get(sessionKeyOf(s)) || "idle";
        const attBoost = (4 - (ATTENTION_RANK[att] ?? 4)) * 6;
        matchedSessions.push({ session: s, attention: att, score: score + attBoost });
      }
    }
    matchedSessions.sort(
      (a, b) =>
        b.score - a.score ||
        (Number(b.session.updatedAtMs) || 0) - (Number(a.session.updatedAtMs) || 0)
    );

    for (const ms of matchedSessions.slice(0, 14)) {
      entries.push({ kind: "session", session: ms.session, shortcut: "", attention: ms.attention });
    }

    for (const act of frozenActions) {
      if (!act) continue;
      const hay = [act.label, act.title, act.desc, act.description, act.subtitle, act.keywords, act.id]
        .filter(Boolean)
        .join(" ");
      if (scoreFuzzyMatch(q, hay) > 0) {
        entries.push({ kind: "action", action: act });
      }
    }

    return entries;
  }

  function chooseEntry(entry) {
    if (!entry) return;
    close();
    if (entry.kind === "session") {
      onSelectSession?.(entry.session);
    } else if (entry.kind === "action") {
      if (typeof entry.action.run === "function") {
        entry.action.run();
      } else {
        onRunAction?.(entry.action);
      }
    }
  }

  function renderList() {
    if (!mountEl) return;
    const listEl = mountEl.querySelector(".jp-list");
    if (!listEl) return;

    visibleEntries = buildEntries();
    if (selectedIdx >= visibleEntries.length) selectedIdx = Math.max(0, visibleEntries.length - 1);

    if (!visibleEntries.length) {
      listEl.innerHTML = '<div class="jp-empty">未找到匹配的会话或快捷动作</div>';
      return;
    }

    const q = query.trim();
    const parts = [];
    let sessionHeaderDone = false;
    let actionHeaderDone = false;

    visibleEntries.forEach((entry, idx) => {
      if (entry.kind === "session" && !sessionHeaderDone) {
        sessionHeaderDone = true;
        parts.push(
          '<div class="jp-section-title">' +
            (q ? "匹配会话" : "优先关注 · Top 6") +
            (q ? "" : '<span class="orca-kbd-hint">按 1–6 / ⌘1–6 直达</span>') +
            "</div>"
        );
      }
      if (entry.kind === "action" && !actionHeaderDone) {
        actionHeaderDone = true;
        parts.push('<div class="jp-section-title">快捷操作</div>');
      }

      const isSel = idx === selectedIdx;
      if (entry.kind === "session") {
        const s = entry.session;
        const hm = getHarnessMeta(s.harness);
        const att = entry.attention || "idle";
        const attMeta = ATTENTION_META[att] || ATTENTION_META.idle;
        const subParts = [s.projectName || s.agentId || "", fmtRelativeTime(s.updatedAtMs)].filter(Boolean);
        parts.push(
          '<button type="button" class="jp-item' +
            (isSel ? " is-selected" : "") +
            '" data-jp-idx="' +
            idx +
            '" role="option" aria-selected="' +
            (isSel ? "true" : "false") +
            '">' +
            renderAttentionGlyphHtml(att, { compact: true }) +
            '<span class="orca-h-badge" data-harness="' +
            escHtml(s.harness || "codex") +
            '">' +
            escHtml(hm.short) +
            "</span>" +
            '<span class="jp-item-main">' +
            '<span class="jp-item-title">' +
            escHtml(s.title || s.id || "未命名会话") +
            "</span>" +
            '<span class="jp-item-sub">' +
            escHtml(subParts.join(" · ") || attMeta.label) +
            "</span>" +
            "</span>" +
            (att !== "idle"
              ? '<span class="jp-att-tag is-' + escHtml(att) + '">' + escHtml(attMeta.short) + "</span>"
              : "") +
            (entry.shortcut
              ? '<kbd class="jp-kbd orca-kbd-hint">' + escHtml(entry.shortcut) + "</kbd>"
              : "") +
            "</button>"
        );
      } else {
        const act = entry.action;
        const label = act.label || act.title || act.id || "操作";
        const desc = act.desc || act.description || act.subtitle || "";
        parts.push(
          '<button type="button" class="jp-item is-action' +
            (isSel ? " is-selected" : "") +
            '" data-jp-idx="' +
            idx +
            '" role="option" aria-selected="' +
            (isSel ? "true" : "false") +
            '">' +
            '<span class="jp-action-icon">' +
            escHtml(act.icon || "⚡") +
            "</span>" +
            '<span class="jp-item-main">' +
            '<span class="jp-item-title">' +
            escHtml(label) +
            "</span>" +
            (desc ? '<span class="jp-item-sub">' + escHtml(desc) + "</span>" : "") +
            "</span>" +
            (act.shortcut ? '<kbd class="jp-kbd orca-kbd-hint">' + escHtml(act.shortcut) + "</kbd>" : "") +
            "</button>"
        );
      }
    });

    listEl.innerHTML = parts.join("");
    const activeEl = listEl.querySelector(".jp-item.is-selected");
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }

  function onKeydown(e) {
    if (!openState) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (visibleEntries.length) {
        selectedIdx = (selectedIdx + 1) % visibleEntries.length;
        renderList();
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (visibleEntries.length) {
        selectedIdx = (selectedIdx - 1 + visibleEntries.length) % visibleEntries.length;
        renderList();
      }
      return;
    }
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      chooseEntry(visibleEntries[selectedIdx]);
      return;
    }
    if (!query.trim() && /^[1-6]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      const target = visibleEntries[idx];
      if (target && target.kind === "session") {
        e.preventDefault();
        chooseEntry(target);
      }
    }
  }

  function open() {
    if (typeof document === "undefined" || !mountEl) return;
    if (openState) {
      mountEl.querySelector(".jp-input")?.focus();
      return;
    }
    prevFocusedEl = document.activeElement;
    takeSnapshot();
    query = "";
    selectedIdx = 0;
    openState = true;

    mountEl.innerHTML =
      '<div class="orca-modal-backdrop jp-backdrop" data-jp-backdrop="1">' +
      '<div class="jp-dialog" role="dialog" aria-modal="true" aria-label="快速跳转会话与操作">' +
      '<div class="jp-head">' +
      '<span class="jp-search-ico" aria-hidden="true">⌕</span>' +
      '<input type="search" class="jp-input" placeholder="快速跳转会话、引擎、项目或操作…" autocomplete="off" spellcheck="false" />' +
      '<button type="button" class="orca-close-btn" data-jp-close="1" aria-label="关闭快速跳转">✕</button>' +
      "</div>" +
      '<div class="jp-list" role="listbox"></div>' +
      '<div class="jp-foot">' +
      '<span class="jp-freeze-hint">列表已冻结，避免新事件导致误点</span>' +
      '<span class="orca-kbd-hint">↑↓ 选择 · ↵ 打开 · Esc 关闭</span>' +
      "</div>" +
      "</div>" +
      "</div>";

    const backdrop = mountEl.querySelector("[data-jp-backdrop]");
    const input = mountEl.querySelector(".jp-input");
    const listEl = mountEl.querySelector(".jp-list");

    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    mountEl.querySelector("[data-jp-close]")?.addEventListener("click", close);
    input?.addEventListener("input", () => {
      query = input.value || "";
      selectedIdx = 0;
      renderList();
    });
    listEl?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-jp-idx]");
      if (!btn) return;
      const idx = Number(btn.dataset.jpIdx);
      chooseEntry(visibleEntries[idx]);
    });

    document.addEventListener("keydown", onKeydown, true);
    renderList();
    setTimeout(() => input?.focus(), 20);
  }

  function close() {
    if (!openState) return;
    openState = false;
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onKeydown, true);
    }
    if (mountEl) mountEl.innerHTML = "";
    if (prevFocusedEl && typeof prevFocusedEl.focus === "function") {
      try {
        prevFocusedEl.focus();
      } catch {}
    }
    prevFocusedEl = null;
  }

  function toggle() {
    if (openState) close();
    else open();
  }

  function selectByRank(oneBasedIndex) {
    const idx = Number(oneBasedIndex) - 1;
    if (!Number.isInteger(idx) || idx < 0) return false;
    if (openState) {
      const target = visibleEntries[idx];
      if (target && target.kind === "session") {
        chooseEntry(target);
        return true;
      }
      return false;
    }
    takeSnapshot();
    const s = frozenRanked[idx];
    if (s) {
      onSelectSession?.(s);
      return true;
    }
    return false;
  }

  return {
    open,
    close,
    toggle,
    isOpen: () => openState,
    selectByRank,
    destroy: close,
  };
}

// ============================================================================
// 4. ACTIVITY POPOVER (Needs You + Quick Approve / Done Unread / Working)
// ============================================================================

function findQuickApproveAction(interaction) {
  if (!interaction || typeof interaction !== "object") return null;
  const kind = String(interaction.kind || "").toLowerCase();
  if (kind !== "approval" && kind !== "exit_plan_mode") return null;

  const actions = Array.isArray(interaction.actions) ? interaction.actions : [];
  if (!actions.length) {
    return {
      id: kind === "exit_plan_mode" ? "approve" : "accept",
      label: kind === "exit_plan_mode" ? "批准计划" : "一键同意",
    };
  }
  const preferred =
    actions.find((a) => /accept|approve|allow|confirm|yes|ok/i.test(String(a.id || ""))) ||
    actions.find((a) => a.style === "primary") ||
    actions[0];
  if (!preferred || !preferred.id) return null;
  return { id: preferred.id, label: preferred.label || "一键同意" };
}

export function createActivityPopover(opts = {}) {
  const {
    mountEl,
    triggerBtn,
    badgeEl,
    getSessions,
    getAttentionState,
    getInteractions,
    onOpenSession,
    onQuickApprove,
    onMarkAllRead,
    onMarkUnread,
  } = opts;

  let openState = false;
  let togglingTick = false;
  let docClickArmed = false;

  function collectGroups() {
    const sessions = Array.isArray(getSessions?.()) ? getSessions() : [];
    const interactions = Array.isArray(getInteractions?.()) ? getInteractions() : [];
    const byKey = new Map();
    for (const s of sessions) {
      byKey.set(sessionKeyOf(s), s);
    }

    const interactionsBySession = new Map();
    const pendingKeySet = new Set();
    for (const it of interactions) {
      if (!it) continue;
      const k = sessionKeyOf(it.harness, it.sessionId || it.threadId || it.id);
      if (!k) continue;
      pendingKeySet.add(k);
      if (!interactionsBySession.has(k)) interactionsBySession.set(k, []);
      interactionsBySession.get(k).push(it);
    }

    const needsYou = [];
    const doneUnread = [];
    const working = [];
    const errored = [];
    const seenNeeds = new Set();

    for (const it of interactions) {
      if (!it) continue;
      const k = sessionKeyOf(it.harness, it.sessionId || it.threadId || it.id);
      const sess = byKey.get(k) || {
        harness: it.harness || "codex",
        id: it.sessionId || it.threadId || it.id || "",
        title: it.sessionTitle || it.title || "待确认会话",
        updatedAtMs: it.createdAtMs || Date.now(),
      };
      seenNeeds.add(k);
      needsYou.push({ session: sess, interaction: it, key: k });
    }

    for (const s of sessions) {
      const k = sessionKeyOf(s);
      const att =
        typeof getAttentionState === "function"
          ? getAttentionState(s) || computeSessionAttentionState(s, { pendingInteractionKeys: pendingKeySet })
          : computeSessionAttentionState(s, { pendingInteractionKeys: pendingKeySet });

      if (att === "needs-you") {
        if (!seenNeeds.has(k)) {
          seenNeeds.add(k);
          needsYou.push({ session: s, interaction: interactionsBySession.get(k)?.[0] || null, key: k });
        }
      } else if (att === "done-unread") {
        doneUnread.push({ session: s, key: k });
      } else if (att === "working") {
        working.push({ session: s, key: k });
      } else if (att === "error") {
        errored.push({ session: s, key: k });
      }
    }

    const sortByTime = (a, b) => (Number(b.session?.updatedAtMs) || 0) - (Number(a.session?.updatedAtMs) || 0);
    doneUnread.sort(sortByTime);
    working.sort(sortByTime);
    errored.sort(sortByTime);

    return { needsYou, doneUnread, working, errored, pendingKeySet };
  }

  function updateBadge() {
    const { needsYou, doneUnread, working } = collectGroups();
    const total = needsYou.length + doneUnread.length;
    if (badgeEl) {
      if (total > 0) {
        badgeEl.textContent = total > 99 ? "99+" : String(total);
        badgeEl.classList.remove("hidden");
        badgeEl.classList.toggle("has-urgent", needsYou.length > 0);
        badgeEl.classList.toggle("has-unread", needsYou.length === 0 && doneUnread.length > 0);
      } else {
        badgeEl.textContent = "";
        badgeEl.classList.add("hidden");
        badgeEl.classList.remove("has-urgent", "has-unread");
      }
    }
    if (triggerBtn) {
      triggerBtn.classList.toggle("has-needs-you", needsYou.length > 0);
      triggerBtn.classList.toggle("has-working", working.length > 0 && needsYou.length === 0);
      triggerBtn.setAttribute("aria-expanded", openState ? "true" : "false");
      triggerBtn.title =
        needsYou.length > 0
          ? "活动收件箱：" + needsYou.length + " 项等你确认，" + doneUnread.length + " 项未读"
          : doneUnread.length > 0
          ? "活动收件箱：" + doneUnread.length + " 项已完成未读"
          : working.length > 0
          ? "活动收件箱：" + working.length + " 个会话运行中"
          : "活动收件箱";
    }
    return { needsYou: needsYou.length, doneUnread: doneUnread.length, working: working.length, total };
  }

  function positionPopover(panelEl) {
    if (!panelEl || typeof window === "undefined") return;
    if (window.innerWidth <= 680) {
      panelEl.style.left = "";
      panelEl.style.right = "";
      panelEl.style.top = "";
      return;
    }
    if (triggerBtn && typeof triggerBtn.getBoundingClientRect === "function") {
      const rect = triggerBtn.getBoundingClientRect();
      const vw = window.innerWidth;
      const width = Math.min(392, vw - 24);
      let left = rect.right - width;
      if (left < 12) left = 12;
      if (left + width > vw - 12) left = Math.max(12, vw - width - 12);
      panelEl.style.left = Math.round(left) + "px";
      panelEl.style.top = Math.round(rect.bottom + 8) + "px";
      panelEl.style.right = "auto";
    }
  }

  function renderContent() {
    updateBadge();
    if (!openState || !mountEl) return;

    const { needsYou, doneUnread, working, errored, pendingKeySet } = collectGroups();
    const sections = [];

    if (needsYou.length) {
      sections.push(
        '<div class="act-group">' +
          '<div class="act-group-head is-needs-you"><span>⚡ 等你确认</span><span class="act-count">' +
          needsYou.length +
          "</span></div>" +
          needsYou
            .map((entry, idx) => {
              const s = entry.session;
              const it = entry.interaction;
              const hm = getHarnessMeta(s.harness);
              const quick = findQuickApproveAction(it);
              const summary = it?.title || it?.summary || it?.prompt || it?.command || "等待你的确认或输入";
              return (
                '<div class="act-card is-needs-you">' +
                '<div class="act-card-top">' +
                renderAttentionGlyphHtml("needs-you", { compact: true }) +
                '<span class="orca-h-badge" data-harness="' +
                escHtml(s.harness || "codex") +
                '">' +
                escHtml(hm.short) +
                "</span>" +
                '<span class="act-card-title">' +
                escHtml(s.title || s.id || "会话") +
                "</span>" +
                "</div>" +
                '<div class="act-card-summary">' +
                escHtml(String(summary).slice(0, 120)) +
                "</div>" +
                '<div class="act-card-actions">' +
                (quick && it?.requestId
                  ? '<button type="button" class="act-btn act-btn-approve" data-act-approve="' +
                    idx +
                    '">✓ ' +
                    escHtml(quick.label) +
                    "</button>"
                  : "") +
                '<button type="button" class="act-btn act-btn-jump" data-act-open-needs="' +
                idx +
                '">去处理 →</button>' +
                "</div>" +
                "</div>"
              );
            })
            .join("") +
          "</div>"
      );
    }

    if (doneUnread.length) {
      sections.push(
        '<div class="act-group">' +
          '<div class="act-group-head is-done-unread"><span>● 已完成未读</span><span class="act-count">' +
          doneUnread.length +
          "</span></div>" +
          doneUnread
            .map((entry, idx) => {
              const s = entry.session;
              const hm = getHarnessMeta(s.harness);
              return (
                '<button type="button" class="act-row" data-act-open-unread="' +
                idx +
                '">' +
                renderAttentionGlyphHtml("done-unread", { compact: true }) +
                '<span class="orca-h-badge" data-harness="' +
                escHtml(s.harness || "codex") +
                '">' +
                escHtml(hm.short) +
                "</span>" +
                '<span class="act-row-main">' +
                '<span class="act-row-title">' +
                escHtml(s.title || s.id || "会话") +
                "</span>" +
                '<span class="act-row-sub">' +
                escHtml([s.projectName || "", fmtRelativeTime(s.updatedAtMs)].filter(Boolean).join(" · ")) +
                "</span>" +
                "</span>" +
                '<span class="act-row-go">查看</span>' +
                "</button>"
              );
            })
            .join("") +
          "</div>"
      );
    }

    if (working.length) {
      sections.push(
        '<div class="act-group">' +
          '<div class="act-group-head is-working"><span>◐ 运行中</span><span class="act-count">' +
          working.length +
          "</span></div>" +
          working
            .map((entry, idx) => {
              const s = entry.session;
              const hm = getHarnessMeta(s.harness);
              return (
                '<button type="button" class="act-row" data-act-open-working="' +
                idx +
                '">' +
                renderAttentionGlyphHtml("working", { compact: true }) +
                '<span class="orca-h-badge" data-harness="' +
                escHtml(s.harness || "codex") +
                '">' +
                escHtml(hm.short) +
                "</span>" +
                '<span class="act-row-main">' +
                '<span class="act-row-title">' +
                escHtml(s.title || s.id || "会话") +
                "</span>" +
                '<span class="act-row-sub">' +
                escHtml([s.projectName || "", fmtRelativeTime(s.updatedAtMs)].filter(Boolean).join(" · ")) +
                "</span>" +
                "</span>" +
                '<span class="act-row-go">进度</span>' +
                "</button>"
              );
            })
            .join("") +
          "</div>"
      );
    }

    if (errored.length) {
      sections.push(
        '<div class="act-group">' +
          '<div class="act-group-head is-error"><span>✕ 最近异常</span><span class="act-count">' +
          errored.length +
          "</span></div>" +
          errored
            .slice(0, 4)
            .map((entry, idx) => {
              const s = entry.session;
              const hm = getHarnessMeta(s.harness);
              return (
                '<button type="button" class="act-row" data-act-open-error="' +
                idx +
                '">' +
                renderAttentionGlyphHtml("error", { compact: true }) +
                '<span class="orca-h-badge" data-harness="' +
                escHtml(s.harness || "codex") +
                '">' +
                escHtml(hm.short) +
                "</span>" +
                '<span class="act-row-main">' +
                '<span class="act-row-title">' +
                escHtml(s.title || s.id || "会话") +
                "</span>" +
                '<span class="act-row-sub">' +
                escHtml(String(s.lastError || "运行异常").slice(0, 60)) +
                "</span>" +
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
      : '<div class="act-empty">全部会话已处理完毕，暂无待确认或未读更新 ✓</div>';

    mountEl.innerHTML =
      '<div class="act-backdrop" data-act-backdrop="1"></div>' +
      '<div class="act-popover" role="dialog" aria-modal="false" aria-label="活动与待办收件箱">' +
      '<div class="act-head">' +
      '<div class="act-head-title">活动收件箱</div>' +
      '<div class="act-head-actions">' +
      '<button type="button" class="act-mark-all-btn" data-act-mark-all="1"' +
      (doneUnread.length === 0 ? " disabled" : "") +
      ' title="仅清除已完成未读，不会清除等你确认项">全部已读</button>' +
      '<button type="button" class="orca-close-btn" data-act-close="1" aria-label="关闭活动收件箱">✕</button>' +
      "</div>" +
      "</div>" +
      '<div class="act-body">' +
      bodyHtml +
      "</div>" +
      (needsYou.length > 0 && doneUnread.length > 0
        ? '<div class="act-foot">「全部已读」仅清理未读通知，保留全部待你确认的审批/问答</div>'
        : "") +
      "</div>";

    const popoverEl = mountEl.querySelector(".act-popover");
    positionPopover(popoverEl);

    mountEl.querySelector("[data-act-backdrop]")?.addEventListener("click", close);
    mountEl.querySelector("[data-act-close]")?.addEventListener("click", close);
    mountEl.querySelector("[data-act-mark-all]")?.addEventListener("click", () => {
      onMarkAllRead?.(pendingKeySet);
      renderContent();
    });

    mountEl.querySelectorAll("[data-act-approve]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.actApprove);
        const item = needsYou[idx];
        if (!item?.interaction) return;
        const quick = findQuickApproveAction(item.interaction);
        btn.disabled = true;
        btn.textContent = "提交中…";
        try {
          await onQuickApprove?.(item.interaction, quick?.id || "accept", item.session);
          renderContent();
        } catch {
          btn.disabled = false;
          btn.textContent = "✓ " + (quick?.label || "一键同意");
        }
      });
    });

    mountEl.querySelectorAll("[data-act-open-needs]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = needsYou[Number(btn.dataset.actOpenNeeds)];
        if (item?.session) {
          close();
          onOpenSession?.(item.session);
        }
      });
    });

    mountEl.querySelectorAll("[data-act-open-unread]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = doneUnread[Number(btn.dataset.actOpenUnread)];
        if (item?.session) {
          close();
          onOpenSession?.(item.session);
        }
      });
    });

    mountEl.querySelectorAll("[data-act-open-working]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = working[Number(btn.dataset.actOpenWorking)];
        if (item?.session) {
          close();
          onOpenSession?.(item.session);
        }
      });
    });

    mountEl.querySelectorAll("[data-act-open-error]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = errored[Number(btn.dataset.actOpenError)];
        if (item?.session) {
          close();
          onOpenSession?.(item.session);
        }
      });
    });
  }

  function onDocClick(e) {
    if (!openState || !docClickArmed) return;
    if (mountEl?.contains(e.target)) return;
    if (triggerBtn?.contains(e.target)) return;
    close();
  }

  function onDocKey(e) {
    if (!openState) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  }

  function open() {
    if (typeof document === "undefined" || !mountEl) return;
    openState = true;
    docClickArmed = false;
    renderContent();
    document.addEventListener("keydown", onDocKey);
    document.addEventListener("click", onDocClick);
    setTimeout(() => {
      docClickArmed = true;
    }, 0);
  }

  function close() {
    if (!openState) return;
    openState = false;
    docClickArmed = false;
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onDocKey);
      document.removeEventListener("click", onDocClick);
    }
    if (mountEl) mountEl.innerHTML = "";
    updateBadge();
  }

  function toggle() {
    if (togglingTick) return;
    togglingTick = true;
    setTimeout(() => {
      togglingTick = false;
    }, 0);
    if (openState) close();
    else open();
  }

  const onTriggerClick = () => toggle();
  if (triggerBtn && typeof triggerBtn.addEventListener === "function") {
    triggerBtn.addEventListener("click", onTriggerClick);
  }

  updateBadge();

  return {
    open,
    close,
    toggle,
    isOpen: () => openState,
    refresh: () => {
      updateBadge();
      if (openState) renderContent();
    },
    updateBadge,
    markUnread: (session) => {
      const key = typeof session === "string" ? session : sessionKeyOf(session);
      onMarkUnread?.(key, session);
      updateBadge();
    },
    destroy: () => {
      close();
      if (triggerBtn && typeof triggerBtn.removeEventListener === "function") {
        triggerBtn.removeEventListener("click", onTriggerClick);
      }
    },
  };
}

// ============================================================================
// 5. FOLLOW-UP QUEUE BAR, PROMPT JUMP RAIL & PLAN PROGRESS STRIP
// ============================================================================

const queueHandlersMap = new WeakMap();

export function renderFollowupQueueBar(opts = {}) {
  const {
    containerEl,
    queue = [],
    paused = false,
    pauseReason = "",
    isRunning = false,
    canSteer = false,
    steerWithImages = true,
    steerTitle = "沿用当前 Codex 轮次的模型和权限",
    sending = false,
    onDelete,
    onRemove,
    onMoveUp,
    onMoveDown,
    onSteerNow,
    onSteer,
    onResume,
    onClear,
  } = opts;

  if (!containerEl) return;
  const list = Array.isArray(queue) ? queue : [];

  if (!list.length) {
    if (containerEl.dataset?.fqSig === "__empty__" && containerEl.classList.contains("hidden")) {
      return;
    }
    if (containerEl.dataset) containerEl.dataset.fqSig = "__empty__";
    containerEl.classList.add("hidden");
    containerEl.innerHTML = "";
    return;
  }

  const fqSig = JSON.stringify([
    paused ? 1 : 0,
    String(pauseReason || ""),
    isRunning ? 1 : 0,
    canSteer ? 1 : 0,
    steerWithImages ? 1 : 0,
    String(steerTitle || ""),
    sending ? 1 : 0,
    list.map((item, idx) => [
      typeof item === "object" && item?.id ? String(item.id) : String(idx),
      typeof item === "string" ? item : String(item?.text || item?.prompt || ""),
      Number(item?.payload?.images?.length || 0),
    ]),
  ]);
  if (containerEl.dataset?.fqSig === fqSig && !containerEl.classList.contains("hidden")) {
    return;
  }
  if (containerEl.dataset) containerEl.dataset.fqSig = fqSig;

  containerEl.classList.remove("hidden");

  const statusHtml = paused
    ? '<span class="fq-status is-paused">⏸ 队列已暂停' +
      (pauseReason ? " · " + escHtml(String(pauseReason).slice(0, 56)) : "（上一轮异常）") +
      "</span>"
    : isRunning
    ? '<span class="fq-status is-running">⏳ 待发队列 (' + list.length + ") · 当前轮次结束后自动发送</span>"
    : '<span class="fq-status">📋 待发队列 (' + list.length + ")</span>";

  const cardsHtml = list
    .map((item, idx) => {
      const prompt = typeof item === "string" ? item : item?.text || item?.prompt || "";
      const imageCount = item?.payload?.images?.length || 0;
      const text = imageCount ? [prompt, imageCount + " 张图片"].filter(Boolean).join(" · ") : prompt;
      const id = typeof item === "object" && item?.id ? item.id : String(idx);
      return (
        '<div class="fq-item" data-fq-id="' +
        escHtml(id) +
        '" data-fq-idx="' +
        idx +
        '">' +
        '<span class="fq-idx">#' +
        (idx + 1) +
        "</span>" +
        '<span class="fq-text" title="' +
        escHtml(text) +
        '">' +
        escHtml(text) +
        "</span>" +
        '<div class="fq-item-actions">' +
        (canSteer && isRunning && !paused && !sending && (steerWithImages || (!imageCount && prompt))
          ? '<button type="button" class="fq-btn fq-btn-steer" data-fq-action="steer" data-fq-idx="' +
            idx +
            '" title="' + escHtml(steerTitle) + '">引导当前轮次</button>'
          : "") +
        '<button type="button" class="fq-btn" data-fq-action="up" data-fq-idx="' +
        idx +
        '"' +
        (idx === 0 ? " disabled" : "") +
        ' aria-label="上移" title="上移">↑</button>' +
        '<button type="button" class="fq-btn" data-fq-action="down" data-fq-idx="' +
        idx +
        '"' +
        (idx === list.length - 1 ? " disabled" : "") +
        ' aria-label="下移" title="下移">↓</button>' +
        '<button type="button" class="fq-btn fq-btn-del" data-fq-action="del" data-fq-idx="' +
        idx +
        '" aria-label="移除" title="移除">✕</button>' +
        "</div>" +
        "</div>"
      );
    })
    .join("");

  containerEl.innerHTML =
    '<div class="fq-wrap' +
    (paused ? " is-paused" : "") +
    '">' +
    '<div class="fq-head">' +
    statusHtml +
    '<div class="fq-head-actions">' +
    (paused || !isRunning
      ? '<button type="button" class="fq-btn fq-btn-primary" data-fq-action="resume">' +
        (paused ? "▶ 继续发送" : "▶ 立即发送") +
        "</button>"
      : "") +
    '<button type="button" class="fq-btn" data-fq-action="clear">清空</button>' +
    "</div>" +
    "</div>" +
    '<div class="fq-list">' +
    cardsHtml +
    "</div>" +
    "</div>";

  const prevHandler = queueHandlersMap.get(containerEl);
  if (prevHandler) {
    containerEl.removeEventListener("click", prevHandler);
  }

  const delCb = onDelete || onRemove;
  const steerCb = onSteerNow || onSteer;

  const onClick = (e) => {
    const btn = e.target.closest("[data-fq-action]");
    if (!btn || btn.disabled || sending) return;
    const action = btn.dataset.fqAction;
    const idx = Number(btn.dataset.fqIdx);
    const item = Number.isInteger(idx) ? list[idx] : null;
    if (action === "del") delCb?.(item?.id ?? idx, idx, item);
    else if (action === "up") onMoveUp?.(idx, item);
    else if (action === "down") onMoveDown?.(idx, item);
    else if (action === "steer") steerCb?.(item ?? idx, idx);
    else if (action === "resume") onResume?.();
    else if (action === "clear") onClear?.();
  };

  queueHandlersMap.set(containerEl, onClick);
  containerEl.addEventListener("click", onClick);
}

const railBindingsMap = new WeakMap();

export function renderPromptJumpRail(opts = {}) {
  const { railEl, viewportEl, messages = [] } = opts;
  if (!railEl) return;

  const userMsgs = [];
  (Array.isArray(messages) ? messages : []).forEach((m, origIdx) => {
    if (!m || typeof m !== "object") return;
    if (String(m.role || "").toLowerCase() !== "user") return;
    const text = String(m.text || m.content || "").replace(/\s+/g, " ").trim();
    const msgId = String(m.id || m.msgId || m.messageId || "user-" + userMsgs.length);
    userMsgs.push({
      id: msgId,
      userIdx: userMsgs.length,
      origIdx,
      preview: (text || "(图片或空消息)").slice(0, 72),
    });
  });

  const prev = railBindingsMap.get(railEl);
  if (prev) {
    railEl.removeEventListener("click", prev.onClick);
    if (prev.viewportEl && prev.onScroll) {
      prev.viewportEl.removeEventListener("scroll", prev.onScroll);
    }
    railBindingsMap.delete(railEl);
  }

  if (userMsgs.length < 4) {
    railEl.classList.add("hidden");
    railEl.innerHTML = "";
    return;
  }

  const maxTicks = 24;
  let sampled = userMsgs;
  if (userMsgs.length > maxTicks) {
    sampled = [];
    const step = (userMsgs.length - 1) / (maxTicks - 1);
    for (let i = 0; i < maxTicks; i++) {
      sampled.push(userMsgs[Math.round(i * step)]);
    }
  }

  railEl.classList.remove("hidden");
  railEl.innerHTML =
    '<div class="pjr-track" role="navigation" aria-label="对话提问快速跳转">' +
    sampled
      .map(
        (u) =>
          '<button type="button" class="pjr-tick" data-jump-msg-id="' +
          escHtml(u.id) +
          '" data-user-idx="' +
          u.userIdx +
          '" aria-label="跳转到第 ' +
          (u.userIdx + 1) +
          ' 条提问">' +
          '<span class="pjr-bar"></span>' +
          '<span class="pjr-tooltip">#' +
          (u.userIdx + 1) +
          " " +
          escHtml(u.preview) +
          "</span>" +
          "</button>"
      )
      .join("") +
    "</div>";

  const findTargetEl = (msgId, userIdx) => {
    if (!viewportEl) return null;
    if (msgId) {
      const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(msgId) : msgId.replace(/"/g, '\\"');
      const byAttr = viewportEl.querySelector('[data-msg-id="' + escaped + '"]');
      if (byAttr) return byAttr;
    }
    const userRows = viewportEl.querySelectorAll(".msg-row.user");
    return userRows[userIdx] || null;
  };

  const onClick = (e) => {
    const btn = e.target.closest(".pjr-tick");
    if (!btn) return;
    const msgId = btn.dataset.jumpMsgId || "";
    const userIdx = Number(btn.dataset.userIdx);
    const target = findTargetEl(msgId, userIdx);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    target.classList.remove("is-jump-flash");
    void target.offsetWidth;
    target.classList.add("is-jump-flash");
    setTimeout(() => target.classList.remove("is-jump-flash"), 1200);
    railEl.querySelectorAll(".pjr-tick").forEach((t) => t.classList.toggle("is-active", t === btn));
  };

  let scrollRaf = 0;
  const onScroll = () => {
    if (scrollRaf || !viewportEl) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const vpRect = viewportEl.getBoundingClientRect();
      const ticks = Array.from(railEl.querySelectorAll(".pjr-tick"));
      let bestTick = ticks[0] || null;
      let bestDist = Infinity;
      for (const tick of ticks) {
        const el = findTargetEl(tick.dataset.jumpMsgId || "", Number(tick.dataset.userIdx));
        if (!el) continue;
        const dist = Math.abs(el.getBoundingClientRect().top - vpRect.top - 24);
        if (dist < bestDist) {
          bestDist = dist;
          bestTick = tick;
        }
      }
      for (const tick of ticks) {
        tick.classList.toggle("is-active", tick === bestTick);
      }
    });
  };

  railEl.addEventListener("click", onClick);
  if (viewportEl) {
    viewportEl.addEventListener("scroll", onScroll, { passive: true });
  }
  railBindingsMap.set(railEl, { onClick, onScroll, viewportEl });
}

const planHandlersMap = new WeakMap();

export function renderPlanProgressStrip(opts = {}) {
  const { containerEl, items } = opts;
  if (!containerEl) return;

  const list = Array.isArray(items)
    ? items
    : Array.isArray(items?.items)
    ? items.items
    : [];

  if (!list.length) {
    containerEl.classList.add("hidden");
    containerEl.innerHTML = "";
    return;
  }

  containerEl.classList.remove("hidden");
  const doneCount = list.filter((it) => it && it.done).length;
  const totalCount = list.length;
  const pct = Math.round((doneCount / totalCount) * 100);
  const expanded = containerEl.dataset.expanded === "1";
  const nextPending = list.find((it) => it && !it.done);
  const headline = nextPending
    ? nextPending.text
    : "计划条目已全部完成 ✓";

  containerEl.innerHTML =
    '<div class="pps-card' +
    (expanded ? " is-open" : "") +
    '">' +
    '<button type="button" class="pps-summary" data-pps-toggle="1" aria-expanded="' +
    (expanded ? "true" : "false") +
    '">' +
    '<span class="pps-icon">' +
    (doneCount === totalCount ? "✓" : "▤") +
    "</span>" +
    '<span class="pps-count">' +
    doneCount +
    "/" +
    totalCount +
    "</span>" +
    '<span class="pps-bar-track"><span class="pps-bar-fill" style="width:' +
    pct +
    '%"></span></span>' +
    '<span class="pps-current">' +
    escHtml(headline) +
    "</span>" +
    '<span class="pps-chevron">' +
    (expanded ? "▴" : "▾") +
    "</span>" +
    "</button>" +
    '<div class="pps-list' +
    (expanded ? "" : " hidden") +
    '">' +
    list
      .map(
        (it) =>
          '<div class="pps-item' +
          (it.done ? " is-done" : it.inProgress ? " is-progress" : "") +
          '">' +
          '<span class="pps-mark">' +
          (it.done ? "✓" : it.inProgress ? "◐" : "○") +
          "</span>" +
          '<span class="pps-item-text">' +
          escHtml(it.text) +
          "</span>" +
          "</div>"
      )
      .join("") +
    "</div>" +
    "</div>";

  const prevHandler = planHandlersMap.get(containerEl);
  if (prevHandler) {
    containerEl.removeEventListener("click", prevHandler);
  }
  const onClick = (e) => {
    if (!e.target.closest("[data-pps-toggle]")) return;
    const nextExp = containerEl.dataset.expanded !== "1";
    containerEl.dataset.expanded = nextExp ? "1" : "0";
    renderPlanProgressStrip(opts);
  };
  planHandlersMap.set(containerEl, onClick);
  containerEl.addEventListener("click", onClick);
}

// ============================================================================
// 6. QUICK COMMANDS CONTROLLER (/api/quick-commands · Modal / Mobile Sheet)
// ============================================================================

export function createQuickCommandsController(opts = {}) {
  const {
    api,
    mountEl,
    getCwd,
    getHarness,
    onInsertPrompt,
    onSendPrompt,
    toast,
  } = opts;

  let openState = false;
  let commands = [];
  let loading = false;
  let errorMsg = "";
  let scopeFilter = "all";
  let searchText = "";
  let showCreateForm = false;
  let loadSeq = 0;
  let abortCtrl = null;

  function currentCwd() {
    const raw = String(getCwd?.() || "").trim();
    return raw && !raw.startsWith("__") ? raw : "";
  }

  function currentHarness() {
    return String(getHarness?.() || "").trim();
  }

  let searchComposing = false;

  function buildListHtml() {
    const list = filteredCommands();
    return loading
      ? '<div class="qc-empty">正在加载快捷指令…</div>'
      : errorMsg
      ? '<div class="qc-empty is-err">' +
        escHtml(errorMsg) +
        ' <button type="button" class="qc-btn" data-qc-retry="1">重试</button></div>'
      : list.length
      ? list
          .map((cmd) => {
            const cmdHm = cmd.harness ? getHarnessMeta(cmd.harness) : null;
            return (
              '<div class="qc-card" data-qc-id="' +
              escHtml(cmd.id) +
              '">' +
              '<div class="qc-card-head">' +
              '<span class="qc-card-title">' +
              escHtml(cmd.label) +
              "</span>" +
              '<div class="qc-card-tags">' +
              '<span class="qc-pill' +
              (cmd.scope === "project" ? " is-project" : "") +
              '">' +
              (cmd.scope === "project" ? "当前项目" : "全局") +
              "</span>" +
              (cmdHm
                ? '<span class="orca-h-badge" data-harness="' +
                  escHtml(cmd.harness) +
                  '">' +
                  escHtml(cmdHm.short) +
                  "</span>"
                : "") +
              "</div>" +
              "</div>" +
              '<div class="qc-card-prompt">' +
              escHtml(cmd.prompt) +
              "</div>" +
              '<div class="qc-card-actions">' +
              '<button type="button" class="qc-btn" data-qc-insert="' +
              escHtml(cmd.id) +
              '">填入输入框</button>' +
              '<button type="button" class="qc-btn qc-btn-primary" data-qc-send="' +
              escHtml(cmd.id) +
              '">立即发送</button>' +
              '<button type="button" class="qc-btn qc-btn-danger" data-qc-del="' +
              escHtml(cmd.id) +
              '" aria-label="删除快捷指令">删除</button>' +
              "</div>" +
              "</div>"
            );
          })
          .join("")
      : '<div class="qc-empty">暂无匹配的快捷指令，可点击上方「+ 新建」添加常用提示词</div>';
  }

  function bindListEvents(container) {
    if (!container) return;
    container.querySelector("[data-qc-retry]")?.addEventListener("click", () => fetchCommands());
    container.querySelectorAll("[data-qc-insert]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cmd = commands.find((c) => c.id === btn.dataset.qcInsert);
        if (!cmd) return;
        close();
        onInsertPrompt?.(cmd.prompt, cmd);
      });
    });
    container.querySelectorAll("[data-qc-send]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cmd = commands.find((c) => c.id === btn.dataset.qcSend);
        if (!cmd) return;
        close();
        onSendPrompt?.(cmd.prompt, cmd);
      });
    });
    container.querySelectorAll("[data-qc-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.qcDel;
        if (!id || typeof api !== "function") return;
        btn.disabled = true;
        try {
          await api("/api/quick-commands/" + encodeURIComponent(id), { method: "DELETE" });
          commands = commands.filter((c) => c.id !== id);
          toast?.("已删除快捷指令");
          updateListOnly();
        } catch (err) {
          toast?.("删除失败：" + (err?.message || err));
          btn.disabled = false;
        }
      });
    });
  }

  function updateListOnly() {
    if (!openState || !mountEl) return;
    const listEl = mountEl.querySelector(".qc-list");
    if (!listEl) {
      render();
      return;
    }
    listEl.innerHTML = buildListHtml();
    bindListEvents(listEl);
  }

  async function fetchCommands() {
    if (typeof api !== "function") return;
    const reqId = ++loadSeq;
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
    }
    abortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    loading = true;
    errorMsg = "";
    if (openState) updateListOnly();

    const qs = new URLSearchParams();
    const cwd = currentCwd();
    const harness = currentHarness();
    if (cwd) qs.set("cwd", cwd);
    if (harness) qs.set("harness", harness);

    try {
      const res = await api(
        "/api/quick-commands" + (qs.toString() ? "?" + qs.toString() : ""),
        abortCtrl ? { signal: abortCtrl.signal } : {}
      );
      if (reqId !== loadSeq) return;
      commands = Array.isArray(res?.commands) ? res.commands : [];
      loading = false;
      if (openState) updateListOnly();
    } catch (err) {
      if (reqId !== loadSeq || err?.name === "AbortError") return;
      loading = false;
      errorMsg = err?.message || "加载快捷指令失败";
      if (openState) updateListOnly();
    }
  }

  function filteredCommands() {
    const q = searchText.trim().toLowerCase();
    return commands.filter((c) => {
      if (scopeFilter === "project" && c.scope !== "project") return false;
      if (scopeFilter === "global" && c.scope !== "global") return false;
      if (q) {
        const hay = (c.label + " " + c.prompt + " " + (c.harness || "")).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function render() {
    if (!openState || !mountEl) return;
    const cwd = currentCwd();
    const harness = currentHarness();
    const hm = harness ? getHarnessMeta(harness) : null;
    const listHtml = buildListHtml();

    mountEl.innerHTML =
      '<div class="orca-modal-backdrop qc-backdrop" data-qc-backdrop="1">' +
      '<div class="qc-dialog" role="dialog" aria-modal="true" aria-label="快捷指令模板">' +
      '<div class="qc-head">' +
      '<div class="qc-head-main">' +
      "<h3>⚡ 快捷指令模板</h3>" +
      (cwd ? '<span class="qc-cwd-hint" title="' + escHtml(cwd) + '">' + escHtml(cwd.split(/[\\/]/).pop() || cwd) + "</span>" : "") +
      "</div>" +
      '<div class="qc-head-actions">' +
      '<button type="button" class="qc-btn qc-btn-primary" data-qc-toggle-create="1">' +
      (showCreateForm ? "收起表单" : "+ 新建") +
      "</button>" +
      '<button type="button" class="orca-close-btn" data-qc-close="1" aria-label="关闭快捷指令">✕</button>' +
      "</div>" +
      "</div>" +
      (showCreateForm
        ? '<form class="qc-create-form" id="qcCreateForm">' +
          '<input type="text" class="qc-input" id="qcNewLabel" maxlength="60" placeholder="指令名称（如：回归验收、检查日志）" required autocomplete="off" />' +
          '<textarea class="qc-textarea" id="qcNewPrompt" rows="3" maxlength="4000" placeholder="输入可复用的完整提示词…" required></textarea>' +
          '<div class="qc-form-row">' +
          '<select class="qc-select" id="qcNewScope">' +
          '<option value="global">作用域：全局通用</option>' +
          (cwd ? '<option value="project">作用域：仅当前项目</option>' : "") +
          "</select>" +
          '<select class="qc-select" id="qcNewHarness">' +
          '<option value="">引擎：全部适用</option>' +
          (hm ? '<option value="' + escHtml(harness) + '">仅 ' + escHtml(hm.label) + "</option>" : "") +
          "</select>" +
          '<button type="submit" class="qc-btn qc-btn-primary">保存指令</button>' +
          "</div>" +
          "</form>"
        : "") +
      '<div class="qc-toolbar">' +
      '<div class="qc-tabs" role="tablist">' +
      '<button type="button" class="qc-tab' + (scopeFilter === "all" ? " is-active" : "") + '" data-qc-scope="all">全部</button>' +
      '<button type="button" class="qc-tab' + (scopeFilter === "project" ? " is-active" : "") + '" data-qc-scope="project">当前项目</button>' +
      '<button type="button" class="qc-tab' + (scopeFilter === "global" ? " is-active" : "") + '" data-qc-scope="global">全局</button>' +
      "</div>" +
      '<input type="search" class="qc-search" id="qcSearchInput" value="' +
      escHtml(searchText) +
      '" placeholder="搜索名称或内容…" autocomplete="off" />' +
      "</div>" +
      '<div class="qc-list">' +
      listHtml +
      "</div>" +
      "</div>" +
      "</div>";

    const backdrop = mountEl.querySelector("[data-qc-backdrop]");
    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    mountEl.querySelector("[data-qc-close]")?.addEventListener("click", close);
    mountEl.querySelector("[data-qc-toggle-create]")?.addEventListener("click", () => {
      showCreateForm = !showCreateForm;
      render();
      if (showCreateForm) mountEl.querySelector("#qcNewLabel")?.focus();
    });

    mountEl.querySelectorAll("[data-qc-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        scopeFilter = btn.dataset.qcScope || "all";
        mountEl.querySelectorAll("[data-qc-scope]").forEach((tab) => {
          tab.classList?.toggle?.("is-active", (tab.dataset.qcScope || "all") === scopeFilter);
        });
        updateListOnly();
      });
    });

    const searchEl = mountEl.querySelector("#qcSearchInput");
    searchEl?.addEventListener("compositionstart", () => {
      searchComposing = true;
    });
    searchEl?.addEventListener("compositioncancel", () => {
      searchComposing = false;
    });
    searchEl?.addEventListener("compositionend", () => {
      searchComposing = false;
      searchText = searchEl.value || "";
      updateListOnly();
    });
    searchEl?.addEventListener("input", (e) => {
      if (
        searchComposing &&
        e?.isComposing === false &&
        e?.inputType !== "insertCompositionText" &&
        e?.inputType !== "deleteCompositionText"
      ) {
        searchComposing = false;
      }
      if (searchComposing || e?.isComposing) return;
      searchText = searchEl.value || "";
      updateListOnly();
    });
    searchEl?.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229 || e.which === 229 || e.key === "Process") {
        e.stopPropagation();
      }
    });

    bindListEvents(mountEl.querySelector(".qc-list"));

    mountEl.querySelector("#qcCreateForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (typeof api !== "function") return;
      const label = String(mountEl.querySelector("#qcNewLabel")?.value || "").trim();
      const prompt = String(mountEl.querySelector("#qcNewPrompt")?.value || "").trim();
      const scope = mountEl.querySelector("#qcNewScope")?.value || "global";
      const targetHarness = mountEl.querySelector("#qcNewHarness")?.value || "";
      if (!label || !prompt) return;
      const submitBtn = mountEl.querySelector('#qcCreateForm button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await api("/api/quick-commands", {
          method: "POST",
          body: JSON.stringify({
            label,
            prompt,
            scope,
            cwd: scope === "project" ? cwd : "",
            harness: targetHarness,
          }),
        });
        showCreateForm = false;
        toast?.("已保存快捷指令「" + label + "」");
        render();
        await fetchCommands();
      } catch (err) {
        toast?.("保存失败：" + (err?.message || err));
        if (submitBtn) submitBtn.disabled = false;
      }
    });
    if (typeof window !== "undefined") window.__hhEnhanceSelects?.(mountEl);
  }

  function onKeydown(e) {
    if (!openState) return;
    if (e.isComposing || e.keyCode === 229 || e.which === 229 || e.key === "Process") return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  }

  function open() {
    if (typeof document === "undefined" || !mountEl) return;
    openState = true;
    showCreateForm = false;
    searchText = "";
    searchComposing = false;
    render();
    document.addEventListener("keydown", onKeydown);
    fetchCommands();
  }

  function close() {
    if (!openState) return;
    openState = false;
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
      abortCtrl = null;
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onKeydown);
    }
    if (typeof window !== "undefined") window.__hhCloseOptionPicker?.();
    if (mountEl) mountEl.innerHTML = "";
  }

  function toggle() {
    if (openState) close();
    else open();
  }

  return {
    open,
    close,
    toggle,
    isOpen: () => openState,
    refresh: () => fetchCommands(),
    destroy: close,
  };
}

export const createJumpPaletteController = createJumpPalette;
export const createActivityPopoverController = createActivityPopover;

export function createFollowupQueueController({
  containerEl,
  getSessionKey,
  isSessionRunning,
  canSteer,
  onSendNext,
  onSteerNow,
  onRender,
  storage: storageArg,
} = {}) {
  const storage = resolveStorage(storageArg);
  const loaded = safeJsonParse(storage.getItem(FOLLOWUP_QUEUE_STORAGE_KEY), {});
  const store = loaded && typeof loaded === "object" && !Array.isArray(loaded) ? { ...loaded } : {};
  const drainingKeys = new Map();
  for (const entry of Object.values(store)) {
    if (!entry?.inFlightId) continue;
    delete entry.inFlightId;
    entry.paused = true;
    entry.pauseReason = "页面刷新时上一条追问尚未确认送达，已自动暂停队列";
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
    const raw =
      overrideKey !== undefined && overrideKey !== null
        ? overrideKey
        : typeof getSessionKey === "function"
        ? getSessionKey()
        : "";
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
    const rawText =
      typeof itemOrText === "string" ? itemOrText : itemOrText?.text ?? itemOrText?.prompt ?? "";
    const text = String(rawText || "").trim();
    if (!text && !itemOrText?.images?.length) return null;

    const item = {
      ...(isObj ? itemOrText : {}),
      id:
        (isObj && itemOrText.id) ||
        "fq_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7),
      text,
      prompt: text,
      overrides:
        isObj && itemOrText.overrides !== undefined ? itemOrText.overrides : overrides || null,
      createdAtMs: (isObj && Number(itemOrText.createdAtMs)) || Date.now(),
    };
    if (first) entry.items.unshift(item);
    else entry.items.push(item);
    if (!persist() && !item.images?.length) {
      entry.items.splice(entry.items.indexOf(item), 1);
      cleanupIfEmpty(k);
      throw new Error("保存追问队列失败");
    }
    render();
    return { ...item };
  }

  function shiftNext(keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return null;
    const entry = store[k];
    if (!entry || !entry.items?.length) return null;
    const item = entry.items.shift();
    if (entry.items.length === 0) {
      entry.paused = false;
      entry.pauseReason = "";
    }
    cleanupIfEmpty(k);
    persist();
    render();
    return { ...item };
  }

  function takeAll(keyOverride) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return [];
    const items = getQueue(k);
    delete store[k];
    persist();
    render();
    return items;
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
    entry.pauseReason = String(reason || "发送失败，已暂停自动续发").trim();
    persist();
    render();
    return true;
  }

  async function sendItem(idOrIndex, callback, keyOverride, { steer = false } = {}) {
    const k = resolveKey(keyOverride);
    if (!k || drainingKeys.has(k)) return null;
    const entry = store[k];
    if (!entry || !entry.items.length) return null;

    const idx =
      typeof idOrIndex === "number"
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
      if (!persist()) throw new Error("保存追问队列失败");
      render();
      const result = await callback(item, k);
      if (result === false) {
        throw new Error("发送失败，已暂停自动续发");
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
        replayCompletion =
          (pending.completed && result?.nativeSteer === true) ||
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
        entry.pauseReason = entry.paused
          ? String(err?.message || "发送失败，已暂停自动续发").trim()
          : "";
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

    const idx =
      typeof idOrIndex === "number"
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
      pauseOnError(typeof error === "string" ? error : error?.message || "", k);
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
    if (
      detail.session?.status !== "idle" ||
      isRunningForKey(k) ||
      entry.paused ||
      !next.waitForNative ||
      !terminalTurnId ||
      !["completed", "interrupted"].includes(terminalTurnStatus) ||
      entry.lastNativeTurnId === terminalTurnId ||
      (next.afterTurnId ? next.afterTurnId !== terminalTurnId : !(terminalTurnEndedAtMs >= next.createdAtMs))
    )
      return;
    const pending = drainingKeys.get(k);
    if (pending) {
      if (pending.steer) pending.nativeCompletion = detail;
      return;
    }
    entry.lastNativeTurnId = terminalTurnId;
    return onTurnComplete({
      sessionKey: k,
      error: terminalTurnStatus === "interrupted" ? "本轮被中断，已暂停后续排队消息" : "",
    });
  }

  function render() {
    const k = resolveKey();
    const list = getQueue(k);
    onRender?.({ key: k, count: list.length, sending: drainingKeys.has(k) });
    if (!containerEl || typeof document === "undefined") return;
    renderFollowupQueueBar({
      containerEl,
      queue: list,
      paused: isPaused(k),
      pauseReason: getPauseReason(k),
      canSteer: isRunningForKey(k) && !drainingKeys.has(k) && canSteerForKey(k) && typeof onSteerNow === "function",
      isRunning: isRunningForKey(k) || drainingKeys.has(k),
      onMoveUp: (id) => move(id, "up"),
      onMoveDown: (id) => move(id, "down"),
      onRemove: (id) => remove(id),
      onSteerNow: (id) => void steerNow(id).catch(() => {}),
      onSendNext: () => resume(),
      onResume: () => resume(),
      onClear: () => clear(),
    });
  }

  return {
    enqueue,
    list: getQueue,
    getQueue,
    shiftNext,
    takeAll,
    remove,
    move,
    moveToFront: (idOrIndex, keyOverride) => move(idOrIndex, 0, keyOverride),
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
    getCount,
    isPaused,
    getPauseReason,
    render,
    destroy() {
      if (containerEl) containerEl.innerHTML = "";
    },
  };
}
