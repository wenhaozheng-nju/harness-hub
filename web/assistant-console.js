import { bindComposerEnter } from "./composer-enter.js";
import { scrollTranscriptToBottom } from "./transcript-scroll.js";
import { mountComposerImages } from "./composer-images.js";
import { mountComposerVoice } from "./composer-voice.js";
import { mountComposerQuotes } from "./quote-reply.js";
import { renderMessageImagesHtml, renderUserMessageContent, buildClampedUserHtml } from "./rich-render.js";
import { formatAssistantAcceptance, getAssistantDispatchOutcome, getAssistantRepairEvidence, getAssistantThreadStatus } from "./assistant-status.js";

const HARNESS_LABELS = {
  codex: "Codex",
  antigravity: "反重力",
  copilot: "Copilot",
  openclaw: "OpenClaw",
  claude: "Claude Code",
  gemini: "Gemini",
  muse: "Muse",
  ollama: "Ollama",
  demo: "Demo",
};

const DIFFICULTY_META = {
  simple: { label: "简单", cls: "diff-simple" },
  medium: { label: "中等", cls: "diff-medium" },
  hard: { label: "困难", cls: "diff-hard" },
  expert: { label: "专家级", cls: "diff-expert" },
};

const STARTERS = [
  {
    tag: "代码与工程",
    text: "帮我检查当前仓库最近的改动与测试状态，有报错就直接定位修复并完成回归验证",
  },
  {
    tag: "延续已有会话",
    text: "继续刚才那个工程会话的收尾工作，顺便核对一下前端和后端的健康状态",
  },
  {
    tag: "联网深度调研",
    text: "帮我联网整理本周主流大模型的最新能力与价格变化，用清晰表格对比",
  },
  {
    tag: "多引擎与运维",
    text: "查看当前在线引擎、定时任务与各专职 Agent 的运行和交付状态",
  },
];

const ast = {
  mounted: false,
  loaded: false,
  loading: false,
  sending: false,
  drawerOpen: false,
  preferences: {
    masterModel: "builtin:smart-heuristic",
    dispatchMode: "auto",
    autoEscalate: false,
    autoFallbackMaster: true,
  },
  savedPreferences: {},
  preferencesRevision: -1,
  pendingPreferences: new Map(),
  preferencesSave: Promise.resolve(),
  masterModels: [],
  masterHealth: null,
  modelScores: null,
  modelScoreError: "",
  modelScoreFilters: { harness: "all", difficulty: "hard", query: "", page: 0 },
  quotaSnapshot: null,
  harnessOnline: {},
  imageHarnesses: [],
  imageHarnessesKnown: false,
  threads: [],
  deletedThreadIds: new Set(),
  pendingThreadDeletes: new Set(),
  activeThreadId: "",
  activeThread: null,
  threadSelection: 0,
  composerImages: null,
  composerVoice: null,
  composerQuotes: null,
  composerDrafts: new Map(),
  pendingMessage: null,
  expandedCustomEscalate: new Set(),
  overrideDrafts: new Map(),
  turnHtmlCache: new Map(),
  threadRevisions: new Map(),
  pendingLiveThreadUpdates: new Map(),
  dirty: { list: false, conversation: false, header: false, quota: false },
  renderedThreadId: "",
  renderedConversationKey: "",
  renderedConversationHtml: null,
  pendingConversationRender: null,
  selectingPointer: null,
  deps: null,
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function modelPrice(model) {
  const price = model?.tokenPrices;
  if (!price) return "价格未知";
  return "$" + (price.input * 1000).toFixed(3) + " / $" + (price.output * 1000).toFixed(3) + " 每 1K 输入/输出";
}

export function renderModelScoresHtml(data, filters = {}) {
  if (!data?.harnesses) return '<p class="ast-score-empty">尚未加载模型目录。</p>';
  const harness = filters.harness || "all";
  const difficulty = ["simple", "medium", "hard", "expert"].includes(filters.difficulty) ? filters.difficulty : "hard";
  const query = String(filters.query || "").trim().toLowerCase();
  const page = Math.max(0, Number(filters.page) || 0);
  const rows = Object.entries(data.harnesses)
    .flatMap(([name, models]) => (harness === "all" || name === harness ? models : []))
    .filter((model) => !query || (model.modelId + " " + model.displayName).toLowerCase().includes(query))
    .sort(
      (a, b) =>
        Number(a.unroutable || a.quotaBlocked || a.healthBlocked || !a.online) -
          Number(b.unroutable || b.quotaBlocked || b.healthBlocked || !b.online) ||
        b.scores[difficulty] - a.scores[difficulty] ||
        a.modelId.localeCompare(b.modelId)
    );
  const pages = Math.max(1, Math.ceil(rows.length / 30));
  const current = Math.min(page, pages - 1);
  const shown = rows.slice(current * 30, current * 30 + 30);
  const status = (model) =>
    model.unroutable ? "不可路由" : model.quotaBlocked ? "配额熔断" : model.healthBlocked ? "运行冷却" : !model.online ? "离线" : "可用";
  return (
    '<div class="ast-score-meta">' +
    esc(String(rows.length)) +
    " 个模型 · " +
    esc(DIFFICULTY_META[difficulty].label) +
    "评分 · " +
    (current + 1) +
    "/" +
    pages +
    " 页</div>" +
    '<div class="ast-score-table-wrap"><table class="ast-score-table"><thead><tr><th>引擎 / 型号</th><th>综合 / 能力</th><th>价 / 速</th><th>配额 / 状态</th></tr></thead><tbody>' +
    shown
      .map((model) => {
        const friendly = model.displayName && model.displayName !== model.modelId ? esc(model.displayName) : "";
        return (
          "<tr><td><strong>" +
          esc(HARNESS_LABELS[model.harness] || model.harness) +
          "</strong><br>" +
          (friendly
            ? friendly + '<small class="ast-score-id">' + esc(model.modelId) + "</small>"
            : '<span class="ast-score-id">' + esc(model.modelId) + "</span>") +
          (model.profileSource === "fallback" ? "<small>能力为估算</small>" : "") +
          "</td><td>" +
          model.scores[difficulty].toFixed(1) +
          " / " +
          model.intrinsicScore.toFixed(1) +
          "<small>" +
          esc(model.tier.toUpperCase()) +
          "</small></td><td>" +
          (model.costScore == null ? "未知" : model.costScore.toFixed(1)) +
          " / " +
          model.dimensions.speed +
          "<small>" +
          esc(modelPrice(model)) +
          "</small></td><td>" +
          (model.remainingPct == null ? "未知" : model.remainingPct + "%") +
          "<small>" +
          esc(status(model)) +
          (model.cheap ? " · 最高推理档" : "") +
          "</small></td></tr>"
        );
      })
      .join("") +
    "</tbody></table></div>" +
    (rows.length ? "" : '<p class="ast-score-empty">没有匹配的模型。</p>') +
    '<div class="ast-score-pages"><button type="button" class="ast-btn-sm" data-score-page="-1"' +
    (current === 0 ? " disabled" : "") +
    ">上一页</button>" +
    '<button type="button" class="ast-btn-sm" data-score-page="1"' +
    (current >= pages - 1 ? " disabled" : "") +
    ">下一页</button></div>"
  );
}

function renderModelScoresPanel() {
  const panel = document.getElementById("astModelScoresPanel");
  if (!panel) return;
  const filters = ast.modelScoreFilters;
  const controls = panel.querySelector('[data-score-filter="harness"]');
  if (controls && controls.options.length === 1) {
    for (const [value, label] of Object.entries(HARNESS_LABELS)) controls.add(new Option(label, value));
  }
  const result = panel.querySelector("[data-score-result]");
  if (result) {
    result.innerHTML = ast.modelScoreError
      ? '<p class="ast-score-empty">' + esc(ast.modelScoreError) + "</p>"
      : renderModelScoresHtml(ast.modelScores, filters);
  }
  const current = panel.querySelector('[data-score-filter="difficulty"]');
  if (current) current.value = filters.difficulty;
  if (controls) controls.value = filters.harness;
}

async function loadModelScores() {
  try {
    const result = await ast.deps.api("/api/assistant/model-scores");
    if (!result?.ok) throw new Error(result?.error || "读取模型评分失败");
    ast.modelScores = result;
    ast.modelScoreError = "";
  } catch (error) {
    ast.modelScoreError = String(error?.message || error);
  }
  renderModelScoresPanel();
}

const PENDING_MESSAGE_KEY = "hh_ast_pending_message";

function getPendingMessage() {
  if (ast.pendingMessage) return ast.pendingMessage;
  try {
    const entry = JSON.parse(sessionStorage.getItem(PENDING_MESSAGE_KEY) || "null");
    if (entry && typeof entry.identity === "string" && typeof entry.requestId === "string") ast.pendingMessage = entry;
  } catch {}
  return ast.pendingMessage;
}

function setPendingMessage(entry) {
  ast.pendingMessage = entry;
  try {
    if (entry) sessionStorage.setItem(PENDING_MESSAGE_KEY, JSON.stringify(entry));
    else sessionStorage.removeItem(PENDING_MESSAGE_KEY);
  } catch {}
}

export function renderRepairEvidenceHtml(evidence, lang = "zh") {
  if (!evidence || typeof evidence !== "object") return "";
  const entries = getAssistantRepairEvidence(evidence, lang);
  if (!entries.length) return "";
  return '<ul class="ast-gaps-list ast-repair-evidence">' + entries.map((item) =>
    '<li data-repair-field="' + esc(item.field) + '"><strong>' + esc(item.label) + (lang === "en" ? ': ' : '：') + '</strong><span>' +
    esc(item.value) + '</span></li>').join("") + '</ul>';
}

function fmtRelTime(ms) {
  const n = Number(ms || 0);
  if (!n) return "";
  const diff = Math.max(0, Date.now() - n);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + " 分钟前";
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + " 小时前";
  const d = new Date(n);
  return (d.getMonth() + 1) + "-" + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

function fmtElapsed(startMs, endMs) {
  const s = Number(startMs || 0);
  if (!s) return "";
  const e = Number(endMs || 0) || Date.now();
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60);
  return m + "m " + (sec % 60) + "s";
}

function isNearBottom(el, threshold = 110) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

function scrollToBottom(el, contentReady) {
  const threadId = ast.activeThreadId;
  const html = ast.renderedConversationHtml;
  const pane = document.getElementById("view-assistant");
  scrollTranscriptToBottom(el, () => ast.activeThreadId === threadId &&
    ast.renderedConversationHtml === html && pane?.isConnected !== false && !pane?.classList?.contains?.("hidden"),
  undefined, contentReady);
}

function getCaps() {
  return ast.deps?.getCapabilities?.() || {};
}

function hasOnlineImageHarness() {
  if (!ast.loaded) return true;
  if (ast.imageHarnessesKnown) {
    return ast.imageHarnesses.some((id) => ast.harnessOnline?.[id] !== false);
  }
  const caps = getCaps();
  return Object.entries(caps).some(
    ([id, cap]) => cap?.supportsImageInput === true && ast.harnessOnline?.[id] !== false
  );
}

function ensureStylesheet() {
  if (typeof document === "undefined") return;
  if (document.querySelector('link[href^="/assistant-console.css"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/assistant-console.css";
  document.head.appendChild(link);
}

function updateTopbarBadge() {
  const badge = document.getElementById("navAssistantBadge");
  if (!badge) return;
  const activeCount = (ast.threads || []).filter(
    (t) => ["running", "native_running", "awaiting_confirm", "waiting_input", "needs_escalation"].includes(t.status)
  ).length;
  if (activeCount > 0) {
    badge.textContent = String(activeCount);
    badge.classList.remove("hidden");
  } else {
    badge.textContent = "";
    badge.classList.add("hidden");
  }
}

function setDrawerOpen(open) {
  ast.drawerOpen = Boolean(open);
  const sb = document.getElementById("astSidebar");
  const bd = document.getElementById("astDrawerBackdrop");
  sb?.classList.toggle("is-open", ast.drawerOpen);
  bd?.classList.toggle("is-open", ast.drawerOpen);
}

export function toggleAssistantDrawer(force) {
  if (typeof force === "boolean") setDrawerOpen(force);
  else setDrawerOpen(!ast.drawerOpen);
}

export function isAssistantDrawerOpen() {
  return Boolean(ast.drawerOpen);
}

export function addAssistantQuote({ text, roleLabel = "" } = {}) {
  if (!ast.mounted) mountScaffold();
  return Boolean(ast.composerQuotes?.addQuote?.({ text, roleLabel }));
}

export function getAssistantQuoteCount() {
  return Number(ast.composerQuotes?.count?.() || 0);
}

function composerKey() {
  return ast.activeThreadId || "new";
}

function hasComposerDraft() {
  return Boolean(
    ast.composerDrafts.get(composerKey())?.trim() ||
      ast.composerImages?.snapshot().entries.length ||
      ast.composerQuotes?.count?.()
  );
}

export function getAssistantComposerTypingUntil() {
  return _astTypingUntil;
}

export function isAssistantImeComposing() {
  return _astComposingActive;
}

export function isAssistantComposerTypingBusy() {
  return _astComposingActive || Date.now() < _astTypingUntil;
}

const _astResizeCache = typeof WeakMap === "function" ? new WeakMap() : null;
let _astComposerResizeRaf = 0;
let _astTypingUntil = 0;
let _astScrollingUntil = 0;
let _astComposingActive = false;
let _astDeferredConvTimer = null;
const AST_TYPING_HOLDOFF_MS = 850;
const AST_IME_HOLDOFF_MS = 900;
const AST_COMPOSITION_END_HOLDOFF_MS = 480;
const NON_EDITING_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Escape", "Tab"]);

function isAssistantViewActive() {
  if (ast.drawerOpen) return true;
  const el = typeof document !== "undefined" ? document.getElementById?.("view-assistant") : null;
  if (!el) return Boolean(ast.mounted);
  return !el.classList?.contains?.("hidden");
}

function isAssistantInteractionBusy() {
  const now = Date.now();
  return _astComposingActive || now < _astTypingUntil || now < _astScrollingUntil;
}

function queueDeferredConversationRender(opts = {}) {
  const prev = ast.pendingConversationRender || {};
  ast.pendingConversationRender = {
    scrollBottom: Boolean(prev.scrollBottom || opts.scrollBottom),
    preserveScroll:
      prev.scrollBottom || opts.scrollBottom
        ? false
        : opts.preserveScroll !== undefined
        ? opts.preserveScroll
        : Boolean(prev.preserveScroll),
  };
  ast.dirty.conversation = true;
}

function scheduleDeferredAssistantFlush() {
  if (_astDeferredConvTimer) return;
  const now = Date.now();
  const waitMs = _astComposingActive
    ? 220
    : Math.max(24, Math.min(480, Math.max(_astTypingUntil - now, _astScrollingUntil - now) + 16));
  _astDeferredConvTimer = setTimeout(() => {
    _astDeferredConvTimer = null;
    const hasDeferredWork =
      Boolean(ast.pendingConversationRender) ||
      ast.dirty.quota ||
      ast.dirty.list ||
      ast.dirty.header ||
      ast.dirty.conversation;
    if (!hasDeferredWork) return;
    if (!ast.mounted || !isAssistantViewActive()) return;
    if (isAssistantInteractionBusy()) {
      scheduleDeferredAssistantFlush();
      return;
    }
    if (ast.dirty.quota) {
      ast.dirty.quota = false;
      renderQuotaPulse();
    }
    if (ast.dirty.list) {
      ast.dirty.list = false;
      renderThreadList();
    }
    if (ast.dirty.header) {
      ast.dirty.header = false;
      renderHeaderControls();
    }
    if (ast.pendingConversationRender || ast.dirty.conversation) {
      const opts = ast.pendingConversationRender || { preserveScroll: true };
      ast.pendingConversationRender = null;
      ast.dirty.conversation = false;
      renderConversation(opts);
    }
    updateTopbarBadge();
  }, waitMs);
}

function applyComposerResizeNow(input) {
  if (!input?.style) return;
  const val = String(input.value || "");
  const prev = _astResizeCache?.get(input) || { len: 0, newlines: 0, width: 0, heightPx: 36 };
  if (!val.trim()) {
    _astResizeCache?.set(input, { len: 0, newlines: 0, width: prev.width || input.clientWidth || 300, heightPx: 36 });
    if (input.style.height !== "36px") input.style.height = "36px";
    return;
  }
  let newlines = 0;
  for (let i = 0; i < val.length; i++) {
    if (val.charCodeAt(i) === 10) newlines += 1;
  }
  if (newlines === 0 && val.length <= 28 && prev.heightPx <= 36) {
    _astResizeCache?.set(input, { len: val.length, newlines: 0, width: prev.width, heightPx: 36 });
    if (input.style.height !== "36px") input.style.height = "36px";
    return;
  }
  const width = prev.width || input.clientWidth || 300;
  const approxCols = Math.max(10, Math.floor((width - 20) / 16));
  const shrinking = val.length < prev.len;
  const atMinAndShrinking = shrinking && newlines === 0 && prev.heightPx <= 36;
  const atMaxAndGrowing = !shrinking && newlines >= prev.newlines && prev.heightPx >= 160;
  if (atMinAndShrinking || atMaxAndGrowing || (!shrinking && newlines === prev.newlines && Math.ceil(val.length / approxCols) <= Math.ceil(prev.len / approxCols))) {
    _astResizeCache?.set(input, { len: val.length, newlines, width, heightPx: prev.heightPx });
    return;
  }
  input.style.height = "auto";
  const nextPx = Math.min(160, Math.max(36, Number(input.scrollHeight) || 36));
  _astResizeCache?.set(input, { len: val.length, newlines, width: input.clientWidth || width, heightPx: nextPx });
  const next = nextPx + "px";
  if (input.style.height !== next) input.style.height = next;
}

function resizeComposer(input) {
  if (!input?.style) return;
  if (typeof requestAnimationFrame !== "function") {
    applyComposerResizeNow(input);
    return;
  }
  if (_astComposerResizeRaf) return;
  _astComposerResizeRaf = requestAnimationFrame(() => {
    _astComposerResizeRaf = 0;
    applyComposerResizeNow(input);
  });
}

function renderComposerDraft() {
  const input = document.getElementById("astComposerInput");
  if (input) {
    const draft = ast.composerDrafts.get(composerKey()) || "";
    if (input.value !== draft) input.value = draft;
    resizeComposer(input);
  }
  ast.composerImages?.update();
  ast.composerQuotes?.update?.();
}

function selectAssistantThread(threadId, thread) {
  const changed = threadId !== ast.activeThreadId;
  ast.activeThreadId = threadId;
  ast.activeThread = thread;
  if (thread && threadId) {
    ast.pendingLiveThreadUpdates?.delete?.(threadId);
  }
  if (changed) {
    ast.threadSelection += 1;
    ast.pendingLiveThreadUpdates?.clear?.();
    ast.overrideDrafts.clear();
    ast.selectingPointer = null;
    ast.composerVoice?.stop({ silent: true });
    ast.deps?.composerAssist?.closeFor(document.getElementById("astComposerInput"));
    const stream = document.getElementById("astStream");
    if (hasConversationSelection(stream)) document.getSelection?.()?.removeAllRanges?.();
    renderComposerDraft();
  }
}

function clearThreadDraft(threadId) {
  ast.composerDrafts.delete(threadId);
  ast.composerImages?.clearKey?.(threadId);
  ast.composerQuotes?.clearKey?.(threadId);
}

export function clearAssistantComposerDrafts() {
  setPendingMessage(null);
  ast.threadSelection += 1;
  ast.composerDrafts.clear();
  ast.composerImages?.clearAll();
  ast.composerVoice?.stop({ silent: true });
  ast.composerQuotes?.clearAll?.();
  renderComposerDraft();
}

function mountScaffold() {
  if (ast.mounted && document.getElementById("astStream")) return;
  const pane = document.getElementById("view-assistant");
  if (!pane) return;
  ensureStylesheet();
  pane.innerHTML = [
    '<div class="ast-drawer-backdrop" id="astDrawerBackdrop"></div>',
    '<aside class="ast-sidebar" id="astSidebar" aria-label="统一助手对话列表">',
    '  <div class="ast-sidebar-top">',
    '    <button type="button" class="ast-new-btn" id="astBtnNewThread">',
    '      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 5v14M5 12h14"/></svg>',
    '      <span>新建助手对话</span>',
    '    </button>',
    '    <div class="ast-quota-pulse" id="astQuotaPulse"></div>',
    '  </div>',
    '  <div class="ast-sidebar-head">',
    '    <span>助手对话</span>',
    '    <span id="astThreadCount">0</span>',
    '  </div>',
    '  <div class="ast-thread-list" id="astThreadList"></div>',
    '</aside>',
    '<main class="ast-main">',
    '  <div class="ast-header">',
    '    <div class="ast-header-left">',
    '      <button type="button" class="ast-mobile-drawer-btn" id="astBtnMobileDrawer">☰ 对话</button>',
    '      <h2 class="ast-header-title" id="astHeaderTitle">统一助手</h2>',
    '      <span class="ast-master-health" id="astMasterHealth" title="主调度模型实时健康状态">',
    '        <span class="ast-dot"></span><span>检测中…</span>',
    '      </span>',
    '    </div>',
    '    <div class="ast-header-controls">',
    '      <select class="ast-control-select" id="astMasterModelSelect" aria-label="选择主调度模型"></select>',
    '      <div class="ast-seg" role="group" aria-label="派活模式">',
    '        <button type="button" class="ast-seg-btn is-active" data-dispatch-mode="auto">自动派活</button>',
    '        <button type="button" class="ast-seg-btn" data-dispatch-mode="plan">先看方案</button>',
    '      </div>',
    '      <button type="button" class="ast-toggle-chip" id="astBtnAutoEscalate" title="若子会话执行报错或未达验收，自动按更强模型/引擎升级重试 1 次">⚡ 失败自动升级</button>',
    '      <button type="button" class="ast-icon-action" id="astBtnRefresh" title="刷新主模型状态与实时配额">刷新</button>',
    '      <button type="button" class="ast-icon-action" id="astBtnModelScores" aria-expanded="false" aria-controls="astModelScoresPanel">模型评分</button>',
    '    </div>',
    '  </div>',
    '  <section class="ast-score-panel" id="astModelScoresPanel" hidden aria-label="全可用模型性价比评分">',
    '    <div class="ast-score-controls"><strong>全可用模型性价比</strong><select data-score-filter="harness" aria-label="筛选引擎"><option value="all">全部引擎</option></select>',
    '    <select data-score-filter="difficulty" aria-label="评分难度"><option value="simple">简单</option><option value="medium">中等</option><option value="hard">困难</option><option value="expert">专家级</option></select>',
    '    <input type="search" data-score-filter="query" placeholder="搜索型号" aria-label="搜索型号"></div>',
    '    <div data-score-result></div>',
    '  </section>',
    '  <div class="ast-viewport" id="astViewport">',
    '    <div class="ast-stream" id="astStream"></div>',
    '  </div>',
    '  <div class="ast-composer-wrap">',
    '    <form class="ast-composer-form" id="astComposerForm">',
    '      <div class="composer-voice-status" id="astVoiceStatus" aria-live="polite" hidden></div>',
    '      <div class="composer-quote-previews" id="astQuotePreviews" hidden></div>',
    '      <div class="composer-image-previews" id="astImagePreviews" hidden></div>',
    '      <input type="file" id="astImageInput" multiple hidden>',
    '      <div class="ast-composer-box">',
    '        <button type="button" class="ast-image-btn composer-voice-button" id="astBtnVoice" title="语音输入" aria-label="语音输入" aria-pressed="false">',
    '          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
    '        </button>',
    '        <button type="button" class="ast-image-btn composer-image-button" id="astBtnImage" title="添加图片" aria-label="添加图片">',
    '          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1"/><path d="m3 17 5-4 3 2 4-5 6 6"/></svg>',
    '        </button>',
    '        <button type="button" class="ca-mini-trigger" data-trigger-char="/" data-trigger-role="assistant" title="插入技能或提示词模板" aria-label="插入技能或提示词模板">/</button>',
    '        <button type="button" class="ca-mini-trigger" data-trigger-char="@" data-trigger-role="assistant" title="引用上下文" aria-label="引用上下文">@</button>',
    '        <textarea class="ast-composer-input" id="astComposerInput" rows="1" enterkeyhint="send" placeholder="描述要解决的问题（/ 技能和模板，@ 引用）…"></textarea>',
    '        <button type="submit" class="ast-send-btn" id="astBtnSend">发送 ↵</button>',
    '      </div>',
    '      <div class="ast-composer-foot">',
    '        <span id="astComposerHint">主 Agent 默认结合实时配额、任务难度与已有上下文智能派活并自动验收</span>',
    '        <span>Enter 发送 · Shift+Enter 换行</span>',
    '      </div>',
    '    </form>',
    '  </div>',
    '</main>',
  ].join("\n");

  bindStaticEvents();
  ast.mounted = true;
  if (typeof window !== "undefined") window.__hhEnhanceSelects?.(pane);
}

function applyAssistantPreferences({ preferences, preferencesRevision = 0 } = {}) {
  if (preferences && preferencesRevision >= ast.preferencesRevision) {
    ast.savedPreferences = { ...ast.savedPreferences, ...preferences };
    ast.preferencesRevision = preferencesRevision;
  }
  Object.assign(ast.preferences, ast.savedPreferences);
  for (const [name, draft] of ast.pendingPreferences) ast.preferences[name] = draft.value;
}

function saveAssistantPreference(name, value, failureMessage) {
  const draft = { value };
  ast.pendingPreferences.set(name, draft);
  ast.preferences[name] = value;
  renderHeaderControls();
  ast.preferencesSave = ast.preferencesSave.then(async () => {
    if (ast.pendingPreferences.get(name) !== draft) return false;
    try {
      const snapshot = await ast.deps.api("/api/assistant/preferences", {
        method: "PATCH",
        body: JSON.stringify({ [name]: value }),
      });
      if (ast.pendingPreferences.get(name) === draft) ast.pendingPreferences.delete(name);
      applyAssistantPreferences(snapshot);
      renderHeaderControls();
      return true;
    } catch (err) {
      if (ast.pendingPreferences.get(name) === draft) ast.deps.toast?.(failureMessage + (err?.message || err));
      return false;
    }
  });
  return ast.preferencesSave;
}

function bindStaticEvents() {
  document.getElementById("astDrawerBackdrop")?.addEventListener("click", () => setDrawerOpen(false));
  document.getElementById("astBtnMobileDrawer")?.addEventListener("click", () => toggleAssistantDrawer());

  document.getElementById("astBtnNewThread")?.addEventListener("click", async () => {
    setDrawerOpen(false);
    if (!ast.activeThreadId && hasComposerDraft()) {
      ast.deps.toast?.("当前草稿尚未发送，发送后会创建助手对话");
      document.getElementById("astComposerInput")?.focus();
      return;
    }
    const selection = ast.threadSelection;
    try {
      const res = await ast.deps.api("/api/assistant/threads", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res?.thread) {
        upsertThreadSummary(res.thread);
        if (selection !== ast.threadSelection) {
          renderThreadList();
          return;
        }
        selectAssistantThread(res.thread.id, res.thread);
        renderAll({ scrollBottom: true });
        ast.deps.syncHashRoute?.({ view: "assistant", id: res.thread.id });
        document.getElementById("astComposerInput")?.focus();
      }
    } catch (err) {
      ast.deps.toast?.("新建对话失败：" + (err?.message || err));
    }
  });

  document.getElementById("astMasterModelSelect")?.addEventListener("change", (e) =>
    saveAssistantPreference("masterModel", e.target.value, "保存主模型偏好失败：")
  );

  document.querySelectorAll("[data-dispatch-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-dispatch-mode");
      if (!mode || mode === ast.preferences.dispatchMode) return;
      return saveAssistantPreference("dispatchMode", mode, "切换派活模式失败：");
    });
  });

  document.getElementById("astBtnAutoEscalate")?.addEventListener("click", async () => {
    const next = !ast.preferences.autoEscalate;
    if (await saveAssistantPreference("autoEscalate", next, "保存升级偏好失败：")) {
      ast.deps.toast?.(next ? "已开启：执行失败自动升级重试 1 次" : "已关闭自动升级，改为手动一键升级");
    }
  });

  document.getElementById("astBtnRefresh")?.addEventListener("click", async () => {
    await ensureAssistantLoaded({ force: true, probe: true, fresh: true });
    const scorePanel = document.getElementById("astModelScoresPanel");
    if (ast.modelScores || (scorePanel && !scorePanel.hidden)) await loadModelScores();
    ast.deps.toast?.("已刷新主模型健康状态与实时配额");
  });

  document.getElementById("astBtnModelScores")?.addEventListener("click", () => {
    const panel = document.getElementById("astModelScoresPanel");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    document.getElementById("astBtnModelScores")?.setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) {
      renderModelScoresPanel();
      if (!ast.modelScores) loadModelScores();
    }
  });
  document.getElementById("astModelScoresPanel")?.addEventListener("change", (event) => {
    const key = event.target.getAttribute?.("data-score-filter");
    if (key === "harness" || key === "difficulty") {
      ast.modelScoreFilters[key] = event.target.value;
      ast.modelScoreFilters.page = 0;
      renderModelScoresPanel();
    }
  });
  let modelScoreSearchTimer = null;
  document.getElementById("astModelScoresPanel")?.addEventListener("input", (event) => {
    if (event.target.getAttribute?.("data-score-filter") !== "query") return;
    if (event?.isComposing) return;
    const nextVal = event.target.value;
    ast.modelScoreFilters.query = nextVal;
    ast.modelScoreFilters.page = 0;
    if (modelScoreSearchTimer) {
      clearTimeout(modelScoreSearchTimer);
      modelScoreSearchTimer = null;
    }
    if (!String(nextVal || "").trim()) {
      renderModelScoresPanel();
      return;
    }
    modelScoreSearchTimer = setTimeout(() => {
      modelScoreSearchTimer = null;
      renderModelScoresPanel();
    }, 120);
  });
  document.getElementById("astModelScoresPanel")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-score-page]");
    if (button && !button.disabled) {
      ast.modelScoreFilters.page += Number(button.getAttribute("data-score-page"));
      renderModelScoresPanel();
    }
  });

  const ta = document.getElementById("astComposerInput");
  const form = document.getElementById("astComposerForm");
  ast.composerImages = mountComposerImages({
    button: document.getElementById("astBtnImage"),
    input: document.getElementById("astImageInput"),
    previews: document.getElementById("astImagePreviews"),
    textarea: ta,
    dropTarget: form,
    getKey: composerKey,
    getSupport: () => hasOnlineImageHarness(),
    unsupportedMessage: () => "当前没有可接收图片的在线执行引擎",
    notify: (message) => ast.deps.toast?.(message),
  });
  ast.composerVoice = typeof mountComposerVoice === "function" ? mountComposerVoice({
    button: document.getElementById("astBtnVoice"),
    statusEl: document.getElementById("astVoiceStatus"),
    textarea: ta,
    transcribeAudio: (payload) => ast.deps.api("/api/voice/transcribe", { method: "POST", body: JSON.stringify(payload) }),
    getHttpsOrigin: () => ast.deps.getHttpsOrigin?.() || "",
    onInsecureContext: typeof ast.deps.upgradeToHttpsForVoice === "function"
      ? ({ textarea }) => ast.deps.upgradeToHttpsForVoice({ textarea })
      : null,
    notify: (message) => ast.deps.toast?.(message),
  }) : null;
  ast.composerQuotes = mountComposerQuotes({
    previews: document.getElementById("astQuotePreviews"),
    textarea: ta,
    getKey: composerKey,
    notify: (message) => ast.deps.toast?.(message),
  });
  let astComposing = false;
  ta?.addEventListener("keydown", (ev) => {
    if (ev && !NON_EDITING_KEYS.has(ev.key) && !ev.metaKey && !ev.ctrlKey) {
      _astTypingUntil = Date.now() + AST_TYPING_HOLDOFF_MS;
    }
  });
  ta?.addEventListener("beforeinput", () => {
    _astTypingUntil = Date.now() + AST_TYPING_HOLDOFF_MS;
  });
  ta?.addEventListener("compositionstart", () => {
    astComposing = true;
    _astComposingActive = true;
    _astTypingUntil = Date.now() + AST_IME_HOLDOFF_MS;
  });
  ta?.addEventListener("compositionupdate", () => {
    _astComposingActive = true;
    _astTypingUntil = Date.now() + AST_IME_HOLDOFF_MS;
  });
  ta?.addEventListener("compositionend", () => {
    astComposing = false;
    _astComposingActive = false;
    _astTypingUntil = Date.now() + AST_COMPOSITION_END_HOLDOFF_MS;
    if (ta.value) ast.composerDrafts.set(composerKey(), ta.value);
    else ast.composerDrafts.delete(composerKey());
    resizeComposer(ta);
  });
  ta?.addEventListener("compositioncancel", () => {
    astComposing = false;
    _astComposingActive = false;
  });
  ta?.addEventListener("blur", () => {
    astComposing = false;
    _astComposingActive = false;
  });
  ta?.addEventListener("input", (ev) => {
    _astTypingUntil = Date.now() + AST_TYPING_HOLDOFF_MS;
    if (astComposing && ev?.isComposing === false && ev?.inputType !== "insertCompositionText" && ev?.inputType !== "deleteCompositionText") {
      astComposing = false;
      _astComposingActive = false;
    }
    if (_astComposingActive || ev?.isComposing) return;
    resizeComposer(ta);
    if (ta.value) ast.composerDrafts.set(composerKey(), ta.value);
    else ast.composerDrafts.delete(composerKey());
  });
  const vp = document.getElementById("astViewport");
  vp?.addEventListener(
    "scroll",
    () => {
      _astScrollingUntil = Date.now() + 220;
    },
    { passive: true }
  );
  bindComposerEnter(ta, form, {
    handleKeyDown: (event) => Boolean(ast.deps.composerAssist?.isOpen() && !event.metaKey && !event.ctrlKey),
    getSubmitter: () => document.getElementById("astBtnSend"),
  });
  ast.deps.composerAssist?.attach(ta, "assistant");

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    ast.composerVoice?.stop({ silent: true });
    await submitComposerPrompt();
  });

  // Event delegation for stream actions
  const stream = document.getElementById("astStream");
  stream?.addEventListener("click", onStreamClick);
  stream?.addEventListener("change", onStreamChange);
  const flushConversation = () => {
    if (ast.pendingConversationRender) renderConversation(ast.pendingConversationRender);
  };
  stream?.addEventListener("pointerdown", (e) => {
    if (e.button === 0 && e.isPrimary && !e.target?.closest?.("button, select, summary, a")) {
      ast.selectingPointer = e.pointerId;
    }
  });
  const releasePointer = (e) => {
    if (ast.selectingPointer !== e.pointerId) return;
    ast.selectingPointer = null;
    if (ast.pendingConversationRender) requestAnimationFrame(flushConversation);
  };
  document.addEventListener?.("pointerup", releasePointer);
  document.addEventListener?.("pointercancel", releasePointer);
  document.addEventListener?.("selectionchange", () => {
    if (ast.pendingConversationRender && !hasConversationSelection(stream)) flushConversation();
  });
  stream?.addEventListener("focusout", (e) => {
    const form = e.target.closest(".ast-override-form");
    if (!ast.pendingConversationRender || !form || form.contains(e.relatedTarget)) return;
    requestAnimationFrame(flushConversation);
  });
}

function resolveEffectiveDispatchStatus(d, isLatestActiveForSession) {
  if (d.status !== "running" && d.status !== "waiting_input") {
    return { status: d.status, isLiveOverride: false, liveProgress: "" };
  }
  const liveSess =
    d.harness && d.sessionId
      ? ast.deps?.getLiveSession?.(d.harness, d.sessionId) || null
      : null;
  let matchesLive = false;
  if (liveSess) {
    if (liveSess.activeRunId && d.runId) {
      matchesLive = liveSess.activeRunId === d.runId;
    } else if (!liveSess.activeRunId) {
      matchesLive = Boolean(isLatestActiveForSession);
    }
  }
  const liveSt = (matchesLive ? liveSess?.status : null) || (isLatestActiveForSession ? d.liveSessionStatus : null);
  const status = liveSt === "running" || liveSt === "waiting_input" ? liveSt : d.status;
  return {
    status,
    isLiveOverride: status !== d.status || Boolean(matchesLive && liveSess?.progressText),
    liveProgress: matchesLive ? liveSess?.progressText || "" : "",
  };
}

function upsertThreadSummary(th) {
  if (!th?.id) return;
  const turns = Array.isArray(th.turns) ? th.turns : [];
  const lastTurn = turns[turns.length - 1] || null;
  const summary =
    th.turnCount != null
      ? th
      : {
          id: th.id,
          title: th.title || "新助手对话",
          createdAtMs: th.createdAtMs,
          updatedAtMs: th.updatedAtMs,
          turnCount: turns.length,
          linkedSessionCount: (th.linkedSessions || []).length,
          preview: lastTurn ? String(lastTurn.userPrompt || (lastTurn.images?.length ? "图片消息" : "")).slice(0, 80) : "",
          status: getAssistantThreadStatus(turns),
        };
  const idx = ast.threads.findIndex((x) => x.id === summary.id);
  if (idx >= 0) ast.threads[idx] = { ...ast.threads[idx], ...summary };
  else ast.threads.unshift(summary);
  ast.threads.sort((a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0));
  updateTopbarBadge();
}

async function submitComposerPrompt(overrideText = "") {
  const ta = document.getElementById("astComposerInput");
  const draft = ta?.value || "";
  const prompt = String(overrideText || draft).trim();
  const pending = ast.composerImages.snapshot();
  const pendingQuotes = ast.composerQuotes?.snapshot?.() || { key: pending.key, entries: [] };
  if (ast.sending) return;
  if (overrideText && (draft.trim() || pending.entries.length || pendingQuotes.entries.length)) {
    ast.deps.toast?.("输入框已有待发送内容，请先发送或清空草稿");
    ta?.focus();
    return;
  }
  if (!prompt && !pending.entries.length) {
    if (!overrideText && pendingQuotes.entries.length) {
      ast.deps.toast?.("请输入针对引用内容的追问或指令");
      ta?.focus();
    }
    return;
  }
  if (!overrideText && pending.entries.length && ast.loaded && !hasOnlineImageHarness()) {
    ast.deps.toast?.("当前没有可接收图片的在线执行引擎");
    return;
  }
  const finalPrompt =
    !overrideText && pendingQuotes.entries.length && ast.composerQuotes
      ? ast.composerQuotes.composePrompt(prompt, pendingQuotes)
      : prompt;
  const selection = ast.threadSelection;
  const { masterModel, dispatchMode, autoEscalate } = ast.preferences;
  ast.sending = true;
  const sendBtn = document.getElementById("astBtnSend");
  if (sendBtn) sendBtn.disabled = true;
  ast.composerImages.setBusy(true);
  ast.composerQuotes?.setBusy?.(true);

  try {
    const images = overrideText ? [] : await ast.composerImages.encode(pending);
    const identity = JSON.stringify([pending.key, finalPrompt, masterModel, dispatchMode, autoEscalate,
      pending.entries.map((entry) => entry.previewUrl)]);
    let request = getPendingMessage();
    if (request?.identity !== identity) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      request = { identity, requestId: Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("") };
      setPendingMessage(request);
    }
    const send = () => ast.deps.api("/api/assistant/threads/" + encodeURIComponent(pending.key) + "/messages", {
      method: "POST",
      body: JSON.stringify({
        prompt: finalPrompt,
        clientRequestId: request.requestId,
        masterModel,
        dispatchMode,
        autoEscalate,
        ...(images.length ? { images } : {}),
      }),
    });
    let res;
    try {
      res = await send();
    } catch (error) {
      if (!(error instanceof TypeError || [502, 503, 504].includes(error?.status))) throw error;
      if (error?.code === "MAINTENANCE_DRAINING" || (error?.status === 503 && Number(error?.retryAfterSec) > 0)) {
        const wait = Math.min(Math.max(1, Number(error.retryAfterSec) || 3), 15);
        ast.deps.toast?.("桥接正在排空切换，约 " + wait + " 秒后自动重发…");
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
      const receipt = await ast.deps.api("/api/assistant/receipts/" + request.requestId).catch(() => null);
      if (receipt?.accepted === true) res = receipt;
      else if (receipt?.accepted === false) res = await send();
      else throw error;
    }
    setPendingMessage(null);
    if (!overrideText) {
      if ((pending.key === composerKey() ? ta?.value : ast.composerDrafts.get(pending.key) || "") === draft) {
        ast.composerDrafts.delete(pending.key);
        if (pending.key === composerKey()) {
          ast.deps.composerAssist?.closeFor(ta);
          renderComposerDraft();
        }
      }
      ast.composerImages.clear(pending);
      ast.composerQuotes?.clear?.(pendingQuotes);
    }
    if (res?.thread) {
      if (ast.deletedThreadIds.has(res.thread.id)) return;
      upsertThreadSummary(res.thread);
      if (selection !== ast.threadSelection && res.thread.id !== ast.activeThreadId) {
        renderThreadList();
        return;
      }
      if (res.thread.id !== pending.key && ast.composerDrafts.has(pending.key)) {
        ast.composerDrafts.set(res.thread.id, ast.composerDrafts.get(pending.key));
        ast.composerDrafts.delete(pending.key);
      }
      selectAssistantThread(res.thread.id, res.thread);
      renderComposerDraft();
      ast.deps.syncHashRoute?.({ view: "assistant", id: res.thread.id });
      renderAll({ scrollBottom: true });
    }
  } catch (err) {
    if (!ast.deletedThreadIds.has(pending.key)) ast.deps.toast?.("发送失败：" + (err?.message || err));
  } finally {
    ast.sending = false;
    if (sendBtn) sendBtn.disabled = false;
    ast.composerImages.setBusy(false);
    ast.composerQuotes?.setBusy?.(false);
  }
}

function buildModelOptionsHtml(harness, selectedModel) {
  const cap = getCaps()[harness] || {};
  const models = Array.isArray(cap.models) ? cap.models : [];
  if (!models.length) {
    return '<option value="' + esc(selectedModel || "") + '">' + esc(selectedModel || "默认模型") + "</option>";
  }
  const hasSelected = models.some((m) => m.id === selectedModel);
  const opts = [];
  if (selectedModel && !hasSelected) {
    opts.push('<option value="' + esc(selectedModel) + '" selected>' + esc(selectedModel) + "</option>");
  }
  for (const m of models) {
    const label = m.displayName || m.name || m.label || m.id;
    opts.push(
      '<option value="' +
        esc(m.id) +
        '"' +
        (m.id === selectedModel ? " selected" : "") +
        ">" +
        esc(label) +
        "</option>"
    );
  }
  return opts.join("");
}

function getModelEfforts(harness, modelId) {
  const cap = getCaps()[harness] || {};
  const m = (cap.models || []).find((x) => x.id === modelId);
  return Array.isArray(m?.efforts) ? m.efforts : [];
}

function buildEffortOptionsHtml(harness, modelId, selectedEffort) {
  const efforts = getModelEfforts(harness, modelId);
  if (!efforts.length) {
    return '<option value="">随模式自动</option>';
  }
  return efforts
    .map(
      (e) =>
        '<option value="' +
        esc(e) +
        '"' +
        (e === selectedEffort ? " selected" : "") +
        ">" +
        esc(e) +
        "</option>"
    )
    .join("");
}

function buildProjectOptionsHtml(harness, selectedCwd, selectedAgentId) {
  const cap = getCaps()[harness] || {};
  if (harness === "openclaw") {
    const agents = Array.isArray(cap.agents) ? cap.agents : [];
    return agents
      .map(
        (a) =>
          '<option value="' +
          esc(a.id) +
          '"' +
          (a.id === (selectedAgentId || "main") ? " selected" : "") +
          ">" +
          esc(a.name || a.id) +
          "</option>"
      )
      .join("");
  }
  const ws = Array.isArray(cap.workspaces) ? cap.workspaces : [];
  if (!ws.length) {
    return '<option value="' + esc(selectedCwd || "__none__") + '">' + esc(selectedCwd || "默认空间") + "</option>";
  }
  const hasSel = ws.some((w) => (w.path || w.id) === selectedCwd);
  const opts = [];
  if (selectedCwd && !hasSel) {
    opts.push('<option value="' + esc(selectedCwd) + '" selected>' + esc(selectedCwd) + "</option>");
  }
  for (const w of ws.slice(0, 30)) {
    const v = w.path || w.id;
    opts.push(
      '<option value="' +
        esc(v) +
        '"' +
        (v === selectedCwd ? " selected" : "") +
        ">" +
        esc(w.name || v) +
        "</option>"
    );
  }
  return opts.join("");
}

function onStreamChange(e) {
  const sel = e.target;
  if (!(sel instanceof HTMLSelectElement)) return;
  const formBox = sel.closest(".ast-override-form");
  if (!formBox) return;
  if (sel.dataset.overrideField === "harness") {
    const nextHarness = sel.value;
    const cap = getCaps()[nextHarness] || {};
    const defModel = cap.defaultModel || cap.models?.[0]?.id || "";
    const defEffort =
      (cap.models || []).find((m) => m.id === defModel)?.defaultEffort || cap.defaultEffort || "";
    const projSel = formBox.querySelector('[data-override-field="project"]');
    const modelSel = formBox.querySelector('[data-override-field="model"]');
    const effSel = formBox.querySelector('[data-override-field="effort"]');
    const prevProject = projSel?.value || "";
    const nextWorkspaces = Array.isArray(cap.workspaces) ? cap.workspaces : [];
    const sharedProject =
      nextHarness !== "openclaw" &&
      prevProject &&
      nextWorkspaces.some((w) => (w.path || w.id) === prevProject)
        ? prevProject
        : "";
    if (projSel) projSel.innerHTML = buildProjectOptionsHtml(nextHarness, sharedProject, "main");
    if (modelSel) modelSel.innerHTML = buildModelOptionsHtml(nextHarness, defModel);
    if (effSel) {
      effSel.disabled = getModelEfforts(nextHarness, defModel).length === 0;
      effSel.innerHTML = buildEffortOptionsHtml(nextHarness, defModel, defEffort);
    }
  } else if (sel.dataset.overrideField === "model") {
    const h = formBox.querySelector('[data-override-field="harness"]')?.value || "codex";
    const effSel = formBox.querySelector('[data-override-field="effort"]');
    const curEff = effSel?.value || "";
    if (effSel) {
      effSel.disabled = getModelEfforts(h, sel.value).length === 0;
      effSel.innerHTML = buildEffortOptionsHtml(h, sel.value, curEff);
    }
  }
  if (typeof window !== "undefined") window.__hhEnhanceSelects?.(formBox);
  const button = formBox.querySelector("[data-ast-action][data-turn-id]");
  if (button) {
    ast.overrideDrafts.set(overrideDraftKey(button.dataset.turnId, button.dataset.astAction), {
      harness: formBox.querySelector('[data-override-field="harness"]')?.value || "",
      project: formBox.querySelector('[data-override-field="project"]')?.value || "",
      model: formBox.querySelector('[data-override-field="model"]')?.value || "",
      effort: formBox.querySelector('[data-override-field="effort"]')?.value || "",
    });
  }
}

async function onStreamClick(e) {
  const btn = e.target.closest("button");
  if (!btn) return;

  const clampId = btn.getAttribute?.("data-toggle-user-clamp") ?? null;
  if (clampId !== null) {
    const wrap = btn.closest(".user-clamp-wrap");
    const metaText = btn.getAttribute?.("data-clamp-meta") || "长消息";
    if (!(window.__hhExpandedUserClamps instanceof Set)) {
      window.__hhExpandedUserClamps = new Set();
    }
    if (wrap) {
      const nowClamped = wrap.classList.toggle("is-clamped");
      if (nowClamped) {
        window.__hhExpandedUserClamps.delete(clampId);
        btn.textContent = "展开全文（" + metaText + "）▾";
      } else {
        if (clampId) window.__hhExpandedUserClamps.add(clampId);
        btn.textContent = "收起长消息 ▴";
      }
    }
    return;
  }

  if (btn.classList?.contains?.("code-copy-btn")) {
    e.stopPropagation?.();
    const codeText = btn.closest(".code-block, .code-wrap")?.querySelector("pre code")?.textContent || "";
    const copied = codeText && await ast.deps.copyTextToClipboard?.(codeText);
    ast.deps.toast?.(copied ? "已复制代码" : "复制失败，可选中代码后复制");
    return;
  }

  const copyField = btn.dataset.astCopy;
  if (copyField) {
    const turnId = btn.closest(".ast-turn")?.dataset.turnId;
    const turn = ast.activeThread?.turns?.find((item) => item.id === turnId);
    const dispatch = turn?.dispatches?.find((item) => String(item.attempt) === btn.dataset.copyAttempt);
    const text = copyField === "prompt" ? turn?.userPrompt :
      copyField === "reply" ? turn?.assistantReply :
      copyField === "preview" ? dispatch?.replyPreview :
      formatAssistantAcceptance(dispatch?.acceptance, turn?.lang || "zh");
    const copied = text && await ast.deps.copyTextToClipboard?.(text);
    ast.deps.toast?.(copied ? "已复制文字" : "复制失败，可选中文字后使用系统菜单复制");
    return;
  }

  const starterText = btn.dataset.starterPrompt;
  if (starterText) {
    await submitComposerPrompt(starterText);
    return;
  }

  const openHarness = btn.dataset.openHarness;
  const openSessionId = btn.dataset.openSessionId;
  if (openHarness && openSessionId) {
    ast.deps.switchToView?.("launchpad", { syncHash: false });
    ast.deps.openSession?.(openHarness, openSessionId);
    return;
  }

  const turnId = btn.dataset.turnId;
  const threadId = ast.activeThreadId;
  if (!turnId || !threadId) return;

  const action = btn.dataset.astAction;
  if (!action) return;

  if (action === "toggle-custom-escalate") {
    if (ast.expandedCustomEscalate.has(turnId)) {
      ast.expandedCustomEscalate.delete(turnId);
      ast.overrideDrafts.delete(overrideDraftKey(turnId, "escalate-custom"));
    } else {
      ast.expandedCustomEscalate.add(turnId);
    }
    renderConversation({ preserveScroll: true });
    return;
  }

  btn.disabled = true;
  try {
    if (action === "confirm-dispatch") {
      const formBox = btn.closest(".ast-override-form");
      const payload = {};
      if (formBox) {
        const h = formBox.querySelector('[data-override-field="harness"]')?.value;
        const p = formBox.querySelector('[data-override-field="project"]')?.value;
        const m = formBox.querySelector('[data-override-field="model"]')?.value;
        const ef = formBox.querySelector('[data-override-field="effort"]')?.value;
        if (h) payload.harness = h;
        if (p) {
          if (h === "openclaw") payload.agentId = p;
          else payload.projectCwd = p;
        }
        if (m) payload.model = m;
        if (ef !== undefined) payload.reasoningEffort = ef;
      }
      const res = await ast.deps.api(
        "/api/assistant/threads/" + encodeURIComponent(threadId) + "/turns/" + encodeURIComponent(turnId) + "/confirm",
        { method: "POST", body: JSON.stringify(payload) }
      );
      ast.overrideDrafts.delete(overrideDraftKey(turnId, "confirm-dispatch"));
      if (res?.thread && ast.activeThreadId === threadId) {
        ast.activeThread = res.thread;
        upsertThreadSummary(res.thread);
        renderAll({ preserveScroll: true });
      }
      ast.deps.toast?.("已确认并派发到目标会话");
    } else if (action === "escalate-suggested") {
      const res = await ast.deps.api(
        "/api/assistant/threads/" + encodeURIComponent(threadId) + "/turns/" + encodeURIComponent(turnId) + "/escalate",
        { method: "POST", body: JSON.stringify({}) }
      );
      if (res?.thread && ast.activeThreadId === threadId) {
        ast.activeThread = res.thread;
        upsertThreadSummary(res.thread);
        renderAll({ scrollBottom: true });
      }
      ast.deps.toast?.("已按建议方案启动升级重试");
    } else if (action === "escalate-custom") {
      const formBox = btn.closest(".ast-override-form");
      const payload = {};
      if (formBox) {
        const h = formBox.querySelector('[data-override-field="harness"]')?.value;
        const p = formBox.querySelector('[data-override-field="project"]')?.value;
        const m = formBox.querySelector('[data-override-field="model"]')?.value;
        const ef = formBox.querySelector('[data-override-field="effort"]')?.value;
        if (h) payload.harness = h;
        if (p) {
          if (h === "openclaw") payload.agentId = p;
          else payload.projectCwd = p;
        }
        if (m) payload.model = m;
        if (ef !== undefined) payload.reasoningEffort = ef;
      }
      const res = await ast.deps.api(
        "/api/assistant/threads/" + encodeURIComponent(threadId) + "/turns/" + encodeURIComponent(turnId) + "/escalate",
        { method: "POST", body: JSON.stringify(payload) }
      );
      ast.expandedCustomEscalate.delete(turnId);
      ast.overrideDrafts.delete(overrideDraftKey(turnId, "escalate-custom"));
      if (res?.thread && ast.activeThreadId === threadId) {
        ast.activeThread = res.thread;
        upsertThreadSummary(res.thread);
        renderAll({ scrollBottom: true });
      }
      ast.deps.toast?.("已按自定义方案重新派发");
    } else if (action === "reverify") {
      const res = await ast.deps.api(
        "/api/assistant/threads/" + encodeURIComponent(threadId) + "/turns/" + encodeURIComponent(turnId) + "/reverify",
        { method: "POST", body: JSON.stringify({ allowAutoEscalate: false }) }
      );
      if (res?.thread && ast.activeThreadId === threadId) {
        ast.activeThread = res.thread;
        upsertThreadSummary(res.thread);
        renderAll({ preserveScroll: true });
      }
      ast.deps.toast?.("已完成重新验收");
    } else if (action === "stop-worker") {
      const res = await ast.deps.api(
        "/api/assistant/threads/" + encodeURIComponent(threadId) + "/turns/" + encodeURIComponent(turnId) + "/stop",
        { method: "POST", body: JSON.stringify({}) }
      );
      if (res?.thread && ast.activeThreadId === threadId) {
        ast.activeThread = res.thread;
        upsertThreadSummary(res.thread);
        renderAll({ preserveScroll: true });
      }
      ast.deps.toast?.("已发送停止指令");
    }
  } catch (err) {
    ast.deps.toast?.("操作失败：" + (err?.message || err));
  } finally {
    btn.disabled = false;
  }
}

function renderQuotaPulse() {
  const el = document.getElementById("astQuotaPulse");
  if (!el) return;
  const q = ast.quotaSnapshot || {};
  const tone = (pct) =>
    pct == null ? "" : pct <= 15 ? "tone-err" : pct <= 35 ? "tone-warn" : "tone-ok";
  const agyGroups = Array.isArray(q.antigravityGroups) ? q.antigravityGroups : [];
  const hasDualWindows = q.antigravityWeeklyMinPct != null && q.antigravityFiveHourMinPct != null;
  const agyTitleParts = agyGroups.map((g) => {
    const label = g.label || g.groupName || "分组";
    const pct = g.remainingPct != null ? g.remainingPct + "%" : "--";
    const extra = g.subtext ? "（" + g.subtext + "）" : "";
    return label + ": " + pct + extra;
  });
  if (hasDualWindows && !q.antigravityHasDailyWindow) {
    agyTitleParts.push("机制：周额度 + 5h 滚动窗口（无单独日额度）");
  }
  const agyTitle = agyTitleParts.join(" · ");
  const geminiGroup = agyGroups.find((g) => /gemini/i.test(String(g.label || g.groupName || "")) && Number.isFinite(Number(g.remainingPct)));
  const maxGroup = agyGroups
    .filter((g) => Number.isFinite(Number(g.remainingPct)))
    .sort((a, b) => Number(b.remainingPct) - Number(a.remainingPct))[0];
  const agyPrimary = geminiGroup || maxGroup || null;
  const agyHasMixedZero = Boolean(
    agyPrimary && Number(agyPrimary.remainingPct) > 0 && q.antigravityMinPct === 0
  );
  const agyVal = hasDualWindows
    ? "周" + q.antigravityWeeklyMinPct + "% · 5h" + q.antigravityFiveHourMinPct + "%"
    : agyHasMixedZero
    ? "G4 " + Number(agyPrimary.remainingPct) + "%"
    : q.antigravityMinPct != null
    ? q.antigravityMinPct + "%"
    : "--";
  const agyCls = agyHasMixedZero && !hasDualWindows ? tone(Number(agyPrimary.remainingPct)) : tone(q.antigravityMinPct);
  const onlineValues = Object.values(ast.harnessOnline || {});
  const onlineCount = onlineValues.filter(Boolean).length;
  const thirdItem =
    q.azureRemainingUsd != null
      ? {
          label: "云端额度",
          val: "$" + q.azureRemainingUsd.toFixed(0),
          cls: tone(q.azureRemainingPct),
        }
      : {
          label: "在线引擎",
          val: onlineValues.length ? onlineCount + "/" + onlineValues.length : "--",
          cls: onlineCount > 0 ? "tone-ok" : "tone-warn",
        };
  const items = [
    {
      label: "Copilot 池",
      val: q.copilotRemainingPct != null ? q.copilotRemainingPct + "%" : "--",
      cls: tone(q.copilotRemainingPct),
    },
    {
      label: "Google AI",
      val: agyVal,
      cls: agyCls,
      title: agyTitle || undefined,
    },
    thirdItem,
    {
      label: "Gemini",
      val: ast.masterHealth?.geminiApp?.ok ? "在线" : q.geminiDesktopOnline ? "桌面在线" : "待命",
      cls: ast.masterHealth?.geminiApp?.ok || q.geminiDesktopOnline ? "tone-ok" : "tone-warn",
    },
  ];
  el.innerHTML = items
    .map(
      (it) =>
        '<button type="button" class="ast-qp-item" data-jump-runtime="1"' +
        (it.title ? ' title="' + esc(it.title) + '"' : "") +
        ">" +
        '<span class="ast-qp-label">' +
        esc(it.label) +
        "</span>" +
        '<span class="ast-qp-val ' +
        it.cls +
        '">' +
        esc(it.val) +
        "</span>" +
        "</button>"
    )
    .join("");
  el.querySelectorAll("[data-jump-runtime]").forEach((b) => {
    b.addEventListener("click", () => {
      setDrawerOpen(false);
      ast.deps.switchToView?.("runtime");
    });
  });
}

function renderThreadList() {
  const listEl = document.getElementById("astThreadList");
  const countEl = document.getElementById("astThreadCount");
  if (countEl) countEl.textContent = String(ast.threads.length);
  if (!listEl) return;

  if (!ast.threads.length) {
    listEl.innerHTML =
      '<div style="padding:18px 10px;text-align:center;font-size:12px;color:var(--text-3)">还没有助手对话，直接在右侧发消息即可自动创建</div>';
    return;
  }

  const statusMeta = (st) => {
    if (st === "running") return { cls: "is-running", label: "执行中" };
    if (st === "native_running") return { cls: "is-running", label: "原会话执行中" };
    if (st === "awaiting_confirm") return { cls: "is-waiting", label: "待确认" };
    if (st === "waiting_input") return { cls: "is-waiting", label: "待回复" };
    if (st === "needs_escalation") return { cls: "is-err", label: "建议升级" };
    if (st === "partial") return { cls: "is-muted", label: "部分完成" };
    if (st === "interrupted") return { cls: "is-muted", label: "已停止" };
    if (st === "failed") return { cls: "is-err", label: "未达成" };
    if (st === "needs_review") return { cls: "is-muted", label: "待复核" };
    if (st === "completed") return { cls: "is-ok", label: "已完成" };
    return { cls: "is-muted", label: "空闲" };
  };

  listEl.innerHTML = ast.threads
    .map((th) => {
      const active = th.id === ast.activeThreadId;
      const sm = statusMeta(th.status);
      return (
        '<div class="ast-thread-item' +
        (active ? " is-active" : "") +
        '" data-thread-id="' +
        esc(th.id) +
        '" role="button" tabindex="0">' +
        '  <div class="ast-thread-row">' +
        '    <span class="ast-thread-title">' +
        esc(th.title || "新助手对话") +
        "</span>" +
        '    <button type="button" class="ast-thread-del" data-del-thread="' +
        esc(th.id) +
        '" title="删除对话">✕</button>' +
        "  </div>" +
        (th.preview
          ? '<div class="ast-thread-preview">' + esc(th.preview) + "</div>"
          : "") +
        '  <div class="ast-thread-meta">' +
        '    <span class="ast-status-chip ' +
        sm.cls +
        '">' +
        esc(sm.label) +
        "</span>" +
        "    <span>" +
        esc(fmtRelTime(th.updatedAtMs)) +
        "</span>" +
        "  </div>" +
        "</div>"
      );
    })
    .join("");

  listEl.querySelectorAll(".ast-thread-item").forEach((item) => {
    item.addEventListener("click", async (ev) => {
      const delBtn = ev.target.closest("[data-del-thread]");
      if (delBtn) {
        ev.stopPropagation();
        const delId = delBtn.getAttribute("data-del-thread");
        if (!delId || ast.pendingThreadDeletes.has(delId) || ast.deletedThreadIds.has(delId)) return;
        ast.pendingThreadDeletes.add(delId);
        try {
          await ast.deps.api("/api/assistant/threads/" + encodeURIComponent(delId), {
            method: "DELETE",
          });
          await removeAssistantThread(delId);
        } catch (err) {
          if (!ast.deletedThreadIds.has(delId)) ast.deps.toast?.("删除失败：" + (err?.message || err));
        } finally {
          ast.pendingThreadDeletes.delete(delId);
        }
        return;
      }
      const tid = item.getAttribute("data-thread-id");
      if (tid) {
        setDrawerOpen(false);
        await openAssistantThread(tid, { syncHash: true });
      }
    });
  });
}

function renderHeaderControls() {
  const titleEl = document.getElementById("astHeaderTitle");
  if (titleEl) {
    titleEl.textContent = ast.activeThread?.title || "统一助手";
  }

  const sel = document.getElementById("astMasterModelSelect");
  if (sel && ast.masterModels.length) {
    const curHtml = ast.masterModels
      .map(
        (m) =>
          '<option value="' +
          esc(m.id) +
          '">' +
          esc(m.labelZh || m.label || m.id) +
          "</option>"
      )
      .join("");
    if (sel.innerHTML !== curHtml) sel.innerHTML = curHtml;
    const effectiveVal = ast.masterModels.some((m) => m.id === ast.preferences.masterModel)
      ? ast.preferences.masterModel
      : ast.effectiveMasterModel || ast.masterModels[0]?.id || "";
    if (effectiveVal && sel.value !== effectiveVal) sel.value = effectiveVal;
    if (typeof window !== "undefined") window.__hhEnhanceSelects?.(sel.parentElement || document);
  }

  document.querySelectorAll("[data-dispatch-mode]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-dispatch-mode") === ast.preferences.dispatchMode);
  });

  const escBtn = document.getElementById("astBtnAutoEscalate");
  if (escBtn) {
    escBtn.classList.toggle("is-on", Boolean(ast.preferences.autoEscalate));
    escBtn.textContent = ast.preferences.autoEscalate ? "⚡ 失败自动升级：开" : "⚡ 失败自动升级：关";
  }

  const healthEl = document.getElementById("astMasterHealth");
  if (healthEl) {
    const selectedSpec =
      ast.masterModels.find((m) => m.id === ast.preferences.masterModel) ||
      ast.masterModels.find((m) => m.id === ast.effectiveMasterModel) ||
      ast.masterModels[0] ||
      null;
    const provider = selectedSpec?.provider || "builtin";
    const gOk = Boolean(ast.masterHealth?.geminiApp?.ok);
    const cOk = Boolean(ast.masterHealth?.copilotApi?.ok);
    const customOk = Boolean(ast.masterHealth?.customEndpoint?.ok);
    const ollamaOk = Boolean(ast.masterHealth?.ollama?.ok);
    let dotCls = "warn";
    let text = "检测中";
    if (ast.masterHealth) {
      if (provider === "builtin") {
        dotCls = "ok";
        text = "内置路由就绪";
      } else if (provider === "ollama") {
        dotCls = ollamaOk ? "ok" : "warn";
        text = ollamaOk ? "Ollama 本地就绪" : "Ollama 离线 · 自动回退";
      } else if (provider === "openai-compat" || provider === "custom") {
        dotCls = customOk ? "ok" : "warn";
        text = customOk ? "主调度端点就绪" : "主端点离线 · 自动回退";
      } else if (provider === "gemini-app") {
        if (gOk) {
          dotCls = "ok";
          text = "Gemini 就绪";
        } else if (cOk && ast.preferences.autoFallbackMaster) {
          dotCls = "warn";
          text = "Gemini 暂离线 · 自动回退";
        } else {
          dotCls = "warn";
          text = "已回退内置路由";
        }
      } else {
        dotCls = cOk ? "ok" : "warn";
        text = cOk ? "Copilot API 就绪" : "已回退内置路由";
      }
    }
    healthEl.innerHTML = '<span class="ast-dot ' + dotCls + '"></span><span>' + esc(text) + "</span>";
  }

  const hintEl = document.getElementById("astComposerHint");
  if (hintEl) {
    const spec =
      ast.masterModels.find((m) => m.id === ast.preferences.masterModel) ||
      ast.masterModels.find((m) => m.id === ast.effectiveMasterModel) ||
      null;
    const specLabel = spec ? spec.labelZh || spec.label || spec.id : ast.preferences.masterModel;
    const specBadge = spec ? spec.badgeZh || spec.badge || spec.badgeEn || "主调度" : "";
    hintEl.textContent =
      "主 Agent：" +
      (specBadge ? specLabel + "（" + specBadge + "）" : specLabel) +
      " · " +
      (ast.preferences.dispatchMode === "auto" ? "自动派活并验收" : "先出方案确认后派活");
  }
}

function overrideDraftKey(turnId, actionName) {
  return JSON.stringify([turnId, actionName]);
}

function renderOverrideFormHtml({ turnId, actionName, buttonLabel, harness, projectCwd, agentId, model, effort, hasImages }) {
  const choices = hasImages
    ? ast.imageHarnesses.filter((id) => ast.harnessOnline[id] !== false)
    : ["codex", "antigravity", "copilot", "openclaw", "claude", "gemini", "muse"];
  if (!choices.length) return '<div class="ast-guardrail-box">当前没有可接收图片的在线执行引擎。</div>';
  const draft = ast.overrideDrafts.get(overrideDraftKey(turnId, actionName));
  if (draft && choices.includes(draft.harness)) {
    harness = draft.harness;
    projectCwd = agentId = draft.project;
    model = draft.model;
    effort = draft.effort;
  }
  if (!choices.includes(harness)) {
    harness = choices[0];
    projectCwd = agentId = model = effort = "";
  }
  const harnessOptions = choices
    .map(
      (h) =>
        '<option value="' +
        h +
        '"' +
        (h === harness ? " selected" : "") +
        ">" +
        esc(HARNESS_LABELS[h] || h) +
        "</option>"
    )
    .join("");
  return (
    '<div class="ast-override-form">' +
    '  <div class="ast-override-grid">' +
    '    <div class="ast-field"><label>目标 Harness</label><select data-override-field="harness">' +
    harnessOptions +
    "</select></div>" +
    '    <div class="ast-field"><label>项目 / Agent</label><select data-override-field="project">' +
    buildProjectOptionsHtml(harness, projectCwd, agentId) +
    "</select></div>" +
    '    <div class="ast-field"><label>模型</label><select data-override-field="model">' +
    buildModelOptionsHtml(harness, model) +
    "</select></div>" +
    '    <div class="ast-field"><label>推理复杂度</label><select data-override-field="effort"' +
    (getModelEfforts(harness, model).length === 0 ? " disabled" : "") +
    ">" +
    buildEffortOptionsHtml(harness, model, effort) +
    "</select></div>" +
    "  </div>" +
    '  <div class="ast-override-actions">' +
    '    <button type="button" class="ast-btn-sm primary" data-ast-action="' +
    esc(actionName) +
    '" data-turn-id="' +
    esc(turnId) +
    '">' +
    esc(buttonLabel) +
    "</button>" +
    "  </div>" +
    "</div>"
  );
}

function renderCopyButton(field, label, attempt) {
  return '<button type="button" class="ast-btn-sm ast-copy-text" data-ast-copy="' + field + '"' +
    (attempt == null ? "" : ' data-copy-attempt="' + esc(attempt) + '"') + ">" + label + "</button>";
}

function renderTurnHtml(turn, latestActiveDispatchBySession = null) {
  const md = (txt) => (ast.deps?.renderMarkdown ? ast.deps.renderMarkdown(txt || "") : esc(txt || ""));
  const masterSpec = ast.masterModels.find((m) => m.id === (turn.masterModelUsed || turn.masterModelRequested));
  const masterLabel = masterSpec?.label || turn.masterModelUsed || turn.masterModelRequested || "主 Agent";

  let bodyParts = [];

  if (turn.status === "routing") {
    bodyParts.push(
      '<div class="ast-routing-busy"><span class="ast-dot pulse"></span><span>主 Agent（' +
        esc(masterLabel) +
        "）正在狂扫上下文、配额和难度，秒出派活方案…</span></div>"
    );
  }

  if (turn.errorText) {
    bodyParts.push('<div class="ast-error-box">调度异常：' + esc(turn.errorText) + "</div>");
  }

  if (turn.assistantReply) {
    bodyParts.push('<div class="ast-master-reply markdown-body">' + md(turn.assistantReply) +
      '<div class="ast-copy-actions">' + renderCopyButton("reply", "复制回复") + "</div></div>");
  }

  const r = turn.routing;
  if (r) {
    const actionBadge =
      r.action === "continue_session"
        ? { cls: "action-cont", text: "延续已有会话" }
        : r.action === "direct_reply"
        ? { cls: "action-direct", text: "主 Agent 直接回答" }
        : { cls: "action-new", text: "新建子会话" };
    const diff = DIFFICULTY_META[r.difficulty] || DIFFICULTY_META.medium;
    const hLabel = HARNESS_LABELS[r.harness] || r.harness;

    let routeInner = [];
    let routeDetailsInner = [];
    if (r.action === "continue_session" && r.targetSessionId) {
      routeInner.push(
        '<div class="ast-context-hit">' +
          "<div><strong>命中已有上下文：</strong>" +
          esc(r.targetSessionTitle || r.targetSessionId) +
          (r.contextMatchReason ? " · " + esc(r.contextMatchReason) : "") +
          "</div>" +
          '<button type="button" class="ast-btn-sm" data-open-harness="' +
          esc(r.harness) +
          '" data-open-session-id="' +
          esc(r.targetSessionId) +
          '">查看原会话 ↗</button>' +
          "</div>"
      );
    }

    if (r.rationale || r.quotaRationale) {
      routeDetailsInner.push(
        '<div class="ast-kv-grid">' +
          '  <div class="ast-kv-box"><div class="ast-kv-label">能解决问题的选型依据</div><div>' +
          esc(r.rationale) +
          "</div></div>" +
          '  <div class="ast-kv-box"><div class="ast-kv-label">Token 与配额协同</div><div>' +
          esc(r.quotaRationale) +
          "</div></div>" +
          "</div>"
      );
    }

    if (Array.isArray(r.outcomeCriteria) && r.outcomeCriteria.length) {
      routeDetailsInner.push(
        '<div class="ast-kv-box"><div class="ast-kv-label">验收标准</div><ul class="ast-criteria-list">' +
          r.outcomeCriteria.map((c) => "<li>" + esc(c) + "</li>").join("") +
          "</ul></div>"
      );
    }

    if (routeDetailsInner.length) {
      const openByDefault = turn.status === "awaiting_confirm" ? " open" : "";
      routeInner.push(
        '<details class="ast-route-details"' +
          openByDefault +
          '><summary class="ast-route-details-sum">调度依据与验收标准</summary><div class="ast-route-details-body">' +
          routeDetailsInner.join("") +
          "</div></details>"
      );
    }

    if (Array.isArray(r.guardrailAdjustments) && r.guardrailAdjustments.length) {
      routeInner.push(
        '<div class="ast-guardrail-box"><strong>能力底线护栏已自动修正：</strong>' +
          esc(r.guardrailAdjustments.join("；")) +
          "</div>"
      );
    }

    const confirmForm =
      turn.status === "awaiting_confirm"
        ? renderOverrideFormHtml({
            turnId: turn.id,
            hasImages: Boolean(turn.images?.length),
            actionName: "confirm-dispatch",
            buttonLabel: "确认并立即派活 ↵",
            harness: r.harness || "codex",
            projectCwd: r.projectCwd || "",
            agentId: r.agentId || "main",
            model: r.model || "",
            effort: r.reasoningEffort || "",
          })
        : "";

    bodyParts.push(
      '<div class="ast-route-card">' +
        '  <div class="ast-route-head">' +
        '    <div class="ast-pill-group">' +
        '      <span class="ast-pill ' +
        actionBadge.cls +
        '">' +
        esc(actionBadge.text) +
        "</span>" +
        '      <span class="ast-pill ' +
        diff.cls +
        '">难度：' +
        esc(diff.label) +
        "</span>" +
        (r.harness
          ? '<span class="ast-pill h-' + esc(r.harness) + '">' + esc(hLabel) + "</span>"
          : "") +
        (r.projectName ? '<span class="ast-pill">📁 ' + esc(r.projectName) + "</span>" : "") +
        (r.model ? '<span class="ast-pill">' + esc(r.model) + "</span>" : "") +
        (r.reasoningEffort ? '<span class="ast-pill">推理：' + esc(r.reasoningEffort) + "</span>" : "") +
        "    </div>" +
        "  </div>" +
        '  <div class="ast-route-body">' +
        routeInner.join("") +
        "  </div>" +
        confirmForm +
        "</div>"
    );
  }

  for (const d of turn.dispatches || []) {
    const isLastDispatchInTurn = d === turn.dispatches[turn.dispatches.length - 1];
    const sessKey = d.harness && d.sessionId ? d.harness + ":" + d.sessionId : "";
    const isLatestActiveForSession = sessKey && latestActiveDispatchBySession
      ? latestActiveDispatchBySession.get(sessKey) === d
      : isLastDispatchInTurn;
    const eff = resolveEffectiveDispatchStatus(d, isLatestActiveForSession);
    const isRunning = eff.status === "running";
    const isWaiting = eff.status === "waiting_input";
    const isEmptyCompleted =
      d.status === "completed" &&
      !isRunning &&
      !isWaiting &&
      !d.replyPreview &&
      !(d.replyImagesCount > 0) &&
      (d.emptyOutput === true || d.replyPreview === "" || d.acceptance?.verdict === "failed");
    const statusChip = isRunning
      ? {
          cls: "is-running",
          text: eff.isLiveOverride ? "原会话运行中" : "运行中 · " + fmtElapsed(d.startedAtMs),
        }
      : isWaiting
      ? { cls: "is-waiting", text: "等待你回复确认" }
      : isEmptyCompleted
      ? { cls: "is-waiting", text: "空回复 · " + fmtElapsed(d.startedAtMs, d.finishedAtMs) }
      : d.status === "completed"
      ? { cls: "is-ok", text: "已完成 · " + fmtElapsed(d.startedAtMs, d.finishedAtMs) }
      : d.status === "interrupted"
      ? { cls: "is-muted", text: "已手动停止" }
      : { cls: "is-err", text: "执行出错" };

    const openBtn = d.sessionId
      ? '<button type="button" class="ast-btn-sm ' +
        (isWaiting ? "warn" : "") +
        '" data-open-harness="' +
        esc(d.harness) +
        '" data-open-session-id="' +
        esc(d.sessionId) +
        '">' +
        (isWaiting ? "去回复确认 ↗" : "打开原会话 ↗") +
        "</button>"
      : "";

    const stopBtn =
      d === turn.dispatches.at(-1) && !d.acceptance && (d.status === "running" || d.status === "waiting_input")
        ? '<button type="button" class="ast-btn-sm danger" data-ast-action="stop-worker" data-turn-id="' +
          esc(turn.id) +
          '">停止子任务</button>'
        : "";

    const replyDetails = d.replyPreview
      ? '<details class="ast-reply-details"' +
        (!d.acceptance || d.acceptance.verdict !== "passed" ? " open" : "") +
        "><summary>子会话输出预览</summary>" +
        '<div class="ast-reply-preview markdown-body">' +
        md(d.replyPreview) +
        '<div class="ast-copy-actions">' + renderCopyButton("preview", "复制输出", d.attempt) + "</div>" +
        "</div></details>"
      : isEmptyCompleted
      ? '<div class="ast-empty-reply-note">子会话已结束但未输出正文内容</div>'
      : "";

    let acceptHtml = "";
    if (d.acceptance) {
      const a = d.acceptance;
      const outcome = getAssistantDispatchOutcome(d);
      const vLabel =
        outcome === "completed"
          ? "已达验收"
          : outcome === "partial"
          ? "部分完成"
          : outcome === "interrupted"
          ? "已停止"
          : outcome === "needs_review"
          ? "未能自动验收"
          : outcome === "needs_escalation"
          ? "未达成 · 建议升级重试"
          : "未达成";
      const gapsHtml =
        Array.isArray(a.unmetGaps) && a.unmetGaps.length
          ? '<ul class="ast-gaps-list">' + a.unmetGaps.map((g) => "<li>" + esc(g) + "</li>").join("") + "</ul>"
          : "";
      const repairEvidenceHtml = renderRepairEvidenceHtml(a.repairEvidence, turn.lang || "zh");
      const isLastDispatch = d === turn.dispatches[turn.dispatches.length - 1];
      let escHtml = "";
      if (isLastDispatch && outcome !== "completed") {
        const plan = a.shouldEscalate !== false && outcome !== "interrupted" && outcome !== "needs_review"
          ? a.escalationPlan
          : null;
        const planDesc = plan
          ? "<strong>建议升级方案：</strong>" +
            esc(HARNESS_LABELS[plan.harness] || plan.harness) +
            " · " +
            esc(plan.projectName || plan.projectCwd || "") +
            " · " +
            esc(plan.model) +
            (plan.reasoningEffort ? " (" + esc(plan.reasoningEffort) + ")" : "") +
            "<br/><span>" +
            esc(plan.reason) +
            "</span>"
          : "";
        escHtml =
          '<div class="ast-escalate-box">' +
          (planDesc ? '  <div class="ast-escalate-info">' + planDesc + "</div>" : "") +
          '  <div class="ast-dispatch-actions">' +
          (plan
            ? '<button type="button" class="ast-btn-sm primary" data-ast-action="escalate-suggested" data-turn-id="' +
              esc(turn.id) +
              '">⚡ 按建议升级重试</button>'
            : "") +
          '    <button type="button" class="ast-btn-sm" data-ast-action="toggle-custom-escalate" data-turn-id="' +
          esc(turn.id) +
          '">自定义方案</button>' +
          '    <button type="button" class="ast-btn-sm" data-ast-action="reverify" data-turn-id="' +
          esc(turn.id) +
          '">重新验收</button>' +
          "  </div>" +
          "</div>";
        if (ast.expandedCustomEscalate.has(turn.id)) {
          escHtml += renderOverrideFormHtml({
            turnId: turn.id,
            hasImages: Boolean(turn.images?.length),
            actionName: "escalate-custom",
            buttonLabel: "按自定义方案派活重试 ↵",
            harness: plan?.harness || d.harness || "codex",
            projectCwd: plan?.projectCwd || d.cwd || "",
            agentId: plan?.agentId || d.agentId || "main",
            model: plan?.model || d.model || "",
            effort: plan?.reasoningEffort || "high",
          });
        }
      } else if (isLastDispatch) {
        escHtml =
          '<div class="ast-dispatch-actions">' +
          '  <button type="button" class="ast-btn-sm" data-ast-action="reverify" data-turn-id="' +
          esc(turn.id) +
          '">重新验收</button>' +
          '  <button type="button" class="ast-btn-sm" data-ast-action="toggle-custom-escalate" data-turn-id="' +
          esc(turn.id) +
          '">仍不满意 · 升级重试</button>' +
          "</div>" +
          (ast.expandedCustomEscalate.has(turn.id)
            ? renderOverrideFormHtml({
                turnId: turn.id,
                hasImages: Boolean(turn.images?.length),
                actionName: "escalate-custom",
                buttonLabel: "按自定义方案升级重试 ↵",
                harness: d.harness || "codex",
                projectCwd: d.cwd || "",
                agentId: d.agentId || "main",
                model: d.model || "",
                effort: "xhigh",
              })
            : "");
      }

      acceptHtml =
        '<div class="ast-accept-card verdict-' +
        esc(a.verdict) +
        '">' +
        '  <div class="ast-accept-head">' +
        '    <span class="ast-accept-verdict">' +
        esc(vLabel) +
        "</span>" +
        '    <span class="ast-pill">验收评审：' +
        esc(a.verifierModel || "主 Agent") +
        "</span>" +
        "  </div>" +
        '  <div class="ast-accept-summary">' +
        esc(a.summary) +
        "</div>" +
        gapsHtml +
        repairEvidenceHtml +
        '<div class="ast-copy-actions">' + renderCopyButton("acceptance", "复制验收", d.attempt) + "</div>" +
        escHtml +
        "</div>";
    } else if (turn.status === "verifying" && d === turn.dispatches[turn.dispatches.length - 1]) {
      acceptHtml =
        '<div class="ast-progress-line"><span class="ast-dot pulse"></span><span>子会话已结束，主 Agent 正在对照目标执行结果验收…</span></div>';
    }

    bodyParts.push(
      '<div class="ast-dispatch-card">' +
        '  <div class="ast-dispatch-head">' +
        '    <div class="ast-dispatch-title-group">' +
        '      <span class="ast-pill h-' +
        esc(d.harness) +
        '">' +
        (d.escalatedFromAttempt ? "⚡ 升级 #" + d.attempt : "派活 #" + d.attempt) +
        " · " +
        esc(HARNESS_LABELS[d.harness] || d.harness) +
        "</span>" +
        '      <span class="ast-dispatch-title">' +
        esc(d.sessionTitle || d.sessionId || "子会话") +
        "</span>" +
        '      <span class="ast-status-chip ' +
        statusChip.cls +
        '">' +
        esc(statusChip.text) +
        "</span>" +
        "    </div>" +
        '    <div class="ast-dispatch-actions">' +
        openBtn +
        stopBtn +
        "    </div>" +
        "  </div>" +
        '  <div class="ast-dispatch-body">' +
        '    <div class="ast-pill-group">' +
        (d.projectName ? '<span class="ast-pill">📁 ' + esc(d.projectName) + "</span>" : "") +
        (d.model ? '<span class="ast-pill">' + esc(d.model) + "</span>" : "") +
        (d.reasoningEffort ? '<span class="ast-pill">推理：' + esc(d.reasoningEffort) + "</span>" : "") +
        (d.escalationReason ? '<span class="ast-pill">升级原因：' + esc(d.escalationReason) + "</span>" : "") +
        "    </div>" +
        '    <div class="ast-progress-line">' +
        (isRunning ? '<span class="ast-dot pulse"></span>' : "") +
        "<span>" +
        esc((eff.isLiveOverride && eff.liveProgress) || d.progressText || (isRunning ? "正在执行…" : "")) +
        "</span></div>" +
        replyDetails +
        acceptHtml +
        "  </div>" +
        "</div>"
    );
  }

  const clampSet = typeof window !== "undefined" && window.__hhExpandedUserClamps instanceof Set
    ? window.__hhExpandedUserClamps
    : null;
  const userClampId = "ast-user-" + String(turn.id || "");
  const userInnerHtml = turn.userPrompt
    ? buildClampedUserHtml(
        renderUserMessageContent(turn.userPrompt, []),
        turn.userPrompt,
        userClampId,
        Boolean(clampSet?.has(userClampId))
      )
    : "";

  return (
    '<article class="ast-turn" data-turn-id="' +
    esc(turn.id) +
    '">' +
    '  <div class="ast-user-row"><div class="ast-user-bubble">' +
    (userInnerHtml
      ? '<div class="ast-user-text">' + userInnerHtml + "</div>" +
        '<div class="ast-copy-actions">' + renderCopyButton("prompt", "复制问题") + "</div>"
      : "") +
    renderMessageImagesHtml(turn.images || []) +
    "</div></div>" +
    '  <div class="ast-assistant-block">' +
    '    <div class="ast-master-head">' +
    '      <span class="ast-master-tag">主 Agent · ' +
    esc(masterLabel) +
    "</span>" +
    (turn.masterFallbackUsed
      ? '<span class="ast-fallback-note">主通道暂不可用，已自动回退</span>'
      : "") +
    "      <span>" +
    esc(fmtRelTime(turn.createdAtMs)) +
    "</span>" +
    "    </div>" +
    bodyParts.join("") +
    "  </div>" +
    "</article>"
  );
}

function renderWelcomeHtml() {
  const engines = ["codex", "antigravity", "copilot", "openclaw", "claude", "gemini", "muse"];
  const pills = engines
    .map((h) => {
      const on = ast.harnessOnline[h] !== false;
      return (
        '<span class="ast-engine-pill"><span class="ast-dot ' +
        (on ? "ok" : "err") +
        '"></span>' +
        esc(HARNESS_LABELS[h] || h) +
        "</span>"
      );
    })
    .join("");

  const startersHtml = STARTERS.map(
    (s) =>
      '<button type="button" class="ast-starter-card" data-starter-prompt="' +
      esc(s.text) +
      '">' +
      '<span class="ast-starter-tag">' +
      esc(s.tag) +
      "</span>" +
      '<span class="ast-starter-text">' +
      esc(s.text) +
      "</span>" +
      "</button>"
  ).join("");

  return (
    '<div class="ast-welcome">' +
    '  <div class="ast-welcome-hero">' +
    "    <h2>统一助手 · 高能派活与硬核验收</h2>" +
    "    <p>别墨迹，直接把要干的事甩过来。主调度 Agent 会秒扫历史上下文、七端工具能力和实时配额，直接把最能一把通关的 Harness、项目、模型和推理档拉满开冲；干完自动硬核验收，敢糊弄直接升级重派。</p>" +
    '    <div class="ast-engine-pills">' +
    pills +
    "</div>" +
    "  </div>" +
    '  <div class="ast-starters-grid">' +
    startersHtml +
    "  </div>" +
    "</div>"
  );
}

function recordPendingLiveThreadUpdate(threadId, evt) {
  if (!threadId || !ast.pendingLiveThreadUpdates) return;
  let bucket = ast.pendingLiveThreadUpdates.get(threadId);
  if (!bucket) {
    bucket = { turnsById: new Map(), dispatchesByTurnAttempt: new Map(), title: "" };
    ast.pendingLiveThreadUpdates.set(threadId, bucket);
  }
  if (evt.thread?.title) {
    bucket.title = evt.thread.title;
  }
  if (evt.turn?.id) {
    bucket.turnsById.set(evt.turn.id, evt.turn);
    for (const k of Array.from(bucket.dispatchesByTurnAttempt.keys())) {
      if (k.startsWith(evt.turn.id + ":")) bucket.dispatchesByTurnAttempt.delete(k);
    }
  } else if (evt.turnId && evt.dispatch) {
    bucket.dispatchesByTurnAttempt.set(evt.turnId + ":" + String(evt.attempt ?? evt.dispatch.attempt ?? ""), {
      turnId: evt.turnId,
      attempt: evt.attempt ?? evt.dispatch.attempt,
      dispatch: evt.dispatch,
    });
  }
}

function consumePendingLiveThreadUpdates(threadId, baseThread) {
  const bucket = ast.pendingLiveThreadUpdates?.get(threadId);
  ast.pendingLiveThreadUpdates?.delete(threadId);
  if (!bucket || !baseThread || typeof baseThread !== "object") return baseThread;
  const turns = Array.isArray(baseThread.turns) ? baseThread.turns.slice() : [];
  for (const [turnId, liveTurn] of bucket.turnsById.entries()) {
    const idx = turns.findIndex((t) => t?.id === turnId);
    if (idx >= 0) turns[idx] = liveTurn;
    else turns.push(liveTurn);
  }
  for (const { turnId, attempt, dispatch } of bucket.dispatchesByTurnAttempt.values()) {
    const tIdx = turns.findIndex((t) => t?.id === turnId);
    if (tIdx < 0) continue;
    const prevTurn = turns[tIdx];
    const dispatches = Array.isArray(prevTurn.dispatches) ? prevTurn.dispatches.slice() : [];
    const dIdx = dispatches.findIndex((d) => d?.attempt === attempt);
    if (dIdx >= 0) dispatches[dIdx] = dispatch;
    else dispatches.push(dispatch);
    turns[tIdx] = { ...prevTurn, dispatches };
  }
  return {
    ...baseThread,
    ...(bucket.title ? { title: bucket.title } : {}),
    turns,
  };
}

function hashTurnStr(val) {
  const s = String(val || "");
  if (!s) return "0";
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return s.length + ":" + (h >>> 0).toString(36);
}

function renderLoadingSkeleton() {
  return (
    '<div class="ast-skeleton-stream" aria-hidden="true">' +
    '<div class="ast-skeleton-card"></div><div class="ast-skeleton-card short"></div>' +
    "</div>"
  );
}

function getTurnRenderKey(turn, latestActiveDispatchBySession, relBucket, secBucket) {
  const masterSpec = ast.masterModels.find((m) => m.id === (turn.masterModelUsed || turn.masterModelRequested));
  const masterLabel = masterSpec?.label || turn.masterModelUsed || turn.masterModelRequested || "主 Agent";
  const r = turn.routing;
  const routeSig = r
    ? [
        r.action || "",
        r.difficulty || "",
        r.harness || "",
        r.projectName || "",
        r.projectCwd || "",
        r.agentId || "",
        r.model || "",
        r.reasoningEffort || "",
        r.targetSessionId || "",
        r.targetSessionTitle || "",
        r.contextMatchReason || "",
        hashTurnStr(r.rationale),
        hashTurnStr(r.quotaRationale),
        r.modelScore?.total ?? "",
        Array.isArray(r.outcomeCriteria) ? hashTurnStr(r.outcomeCriteria.join("\n")) : "",
      ].join("|")
    : "";
  const dispatches = turn.dispatches || [];
  let dispSig = "";
  let hasRunningDispatch = false;
  for (let i = 0; i < dispatches.length; i++) {
    const d = dispatches[i];
    const isLastDispatchInTurn = i === dispatches.length - 1;
    const sessKey = d.harness && d.sessionId ? d.harness + ":" + d.sessionId : "";
    const isLatestActiveForSession =
      sessKey && latestActiveDispatchBySession ? latestActiveDispatchBySession.get(sessKey) === d : isLastDispatchInTurn;
    const eff = resolveEffectiveDispatchStatus(d, isLatestActiveForSession);
    if (eff.status === "running") hasRunningDispatch = true;
    const a = d.acceptance;
    const accSig = a
      ? `${a.verdict || ""}:${a.shouldEscalate !== false ? 1 : 0}:${a.verifierModel || ""}:${hashTurnStr(a.summary)}:${Array.isArray(a.unmetGaps) ? hashTurnStr(a.unmetGaps.join("\n")) : ""}:${a.escalationPlan ? hashTurnStr(JSON.stringify(a.escalationPlan)) : ""}:${a.repairEvidence ? hashTurnStr(JSON.stringify(a.repairEvidence)) : ""}`
      : "";
    dispSig += `${d.attempt}:${d.harness || ""}:${d.model || ""}:${d.reasoningEffort || ""}:${d.projectName || ""}:${d.sessionTitle || ""}:${d.status}:${eff.status}:${eff.isLiveOverride ? 1 : 0}:${eff.liveProgress}:${d.progressText || ""}:${d.sessionId || ""}:${d.emptyOutput ? 1 : 0}:${d.replyImagesCount || 0}:${hashTurnStr(d.replyPreview)}:${accSig}:${d.startedAtMs || 0}:${d.finishedAtMs || 0};`;
  }
  const expanded = ast.expandedCustomEscalate.has(turn.id) ? 1 : 0;
  const confirmDraft = ast.overrideDrafts.get(overrideDraftKey(turn.id, "confirm-dispatch"));
  const escDraft = ast.overrideDrafts.get(overrideDraftKey(turn.id, "escalate-custom"));
  const draftSig = [
    confirmDraft ? `${confirmDraft.harness}|${confirmDraft.projectCwd}|${confirmDraft.agentId}|${confirmDraft.model}|${confirmDraft.effort}` : "",
    escDraft ? `${escDraft.harness}|${escDraft.projectCwd}|${escDraft.agentId}|${escDraft.model}|${escDraft.effort}` : "",
  ].join("~");
  const key = [
    ast.activeThreadId,
    turn.id,
    turn.status || "",
    turn.lang || "",
    turn.masterFallbackUsed ? 1 : 0,
    turn.createdAtMs || 0,
    turn.images?.length || 0,
    masterLabel,
    hashTurnStr(turn.userPrompt),
    hashTurnStr(turn.assistantReply),
    turn.errorText || "",
    routeSig,
    dispatches.length,
    dispSig,
    expanded,
    draftSig,
    relBucket,
    hasRunningDispatch ? secBucket : 0,
  ].join("\x01");
  return { key };
}

function renderTurnMemoized(turn, entry, latestActiveDispatchBySession) {
  const cached = ast.turnHtmlCache.get(turn.id);
  if (cached && cached.key === entry.key) {
    cached.turnRef = turn;
    return cached.html;
  }
  const html = renderTurnHtml(turn, latestActiveDispatchBySession);
  if (ast.turnHtmlCache.size >= 240 && !ast.turnHtmlCache.has(turn.id)) {
    const oldest = ast.turnHtmlCache.keys().next().value;
    if (oldest !== undefined) ast.turnHtmlCache.delete(oldest);
  }
  ast.turnHtmlCache.set(turn.id, { turnRef: turn, key: entry.key, html });
  return html;
}

function hasConversationSelection(stream) {
  const selection = document.getSelection?.();
  return Boolean(stream && selection?.rangeCount && !selection.isCollapsed &&
    selection.getRangeAt(0).intersectsNode(stream));
}

function renderConversation({ scrollBottom = false, preserveScroll = false } = {}) {
  const vp = document.getElementById("astViewport");
  const stream = document.getElementById("astStream");
  if (!stream) return;

  const wasBottom = isNearBottom(vp);

  const turns = ast.activeThread?.turns || [];
  const latestActiveDispatchBySession = new Map();
  for (const t of turns) {
    const dispatches = t?.dispatches || [];
    const last = dispatches[dispatches.length - 1];
    if (last && (last.status === "running" || last.status === "waiting_input") && last.harness && last.sessionId) {
      latestActiveDispatchBySession.set(last.harness + ":" + last.sessionId, last);
    }
  }
  const sameThread = ast.renderedThreadId === ast.activeThreadId;
  const isThreadLoading = Boolean(ast.activeThreadId && !ast.activeThread);
  const nowMs = Date.now();
  const relBucket = Math.floor(nowMs / 60_000);
  const secBucket = Math.floor(nowMs / 1000);
  let turnEntries = null;
  let convKey = "";
  if (turns.length) {
    turnEntries = turns.map((t) => getTurnRenderKey(t, latestActiveDispatchBySession, relBucket, secBucket));
    convKey =
      "t:" +
      turnEntries
        .map((e, idx) => {
          const c = ast.turnHtmlCache.get(turns[idx].id);
          return e.key + (c && c.key === e.key ? "\x021" : "\x020");
        })
        .join("\x03");
    if (sameThread && ast.renderedConversationHtml !== null && convKey === ast.renderedConversationKey && !scrollBottom) {
      return;
    }
  } else if (isThreadLoading) {
    convKey = "loading:" + ast.activeThreadId;
    if (sameThread && ast.renderedConversationHtml !== null && convKey === ast.renderedConversationKey && !scrollBottom) {
      return;
    }
  } else {
    const engines = ["codex", "antigravity", "copilot", "openclaw", "claude", "gemini", "muse"];
    convKey = "w:" + ast.activeThreadId + ":" + engines.map((h) => (ast.harnessOnline[h] !== false ? "1" : "0")).join("");
    if (sameThread && ast.renderedConversationHtml !== null && convKey === ast.renderedConversationKey && !scrollBottom) {
      return;
    }
  }

  const focused = document.activeElement;
  const html = turns.length
    ? turns.map((t, idx) => renderTurnMemoized(t, turnEntries[idx], latestActiveDispatchBySession)).join("")
    : isThreadLoading
    ? renderLoadingSkeleton()
    : renderWelcomeHtml();
  const nextConvKey = turns.length ? "t:" + turnEntries.map((e) => e.key + "\x021").join("\x03") : convKey;
  const unchanged = sameThread && html === ast.renderedConversationHtml;
  const usingOverride = focused instanceof HTMLSelectElement && focused.closest(".ast-override-form") && stream.contains(focused);
  const selecting = ast.selectingPointer !== null || hasConversationSelection(stream);
  if (sameThread && (usingOverride || selecting)) {
    if (unchanged) return;
    ast.pendingConversationRender = { scrollBottom, preserveScroll };
    return;
  }
  ast.pendingConversationRender = null;
  ast.renderedThreadId = ast.activeThreadId;
  ast.renderedConversationKey = nextConvKey;
  let contentReady;
  if (!unchanged) {
    stream.innerHTML = html;
    ast.renderedConversationHtml = html;
    if (turns.length) contentReady = ast.deps?.hydrateMermaidBlocks?.(stream);
    if (typeof window !== "undefined") window.__hhEnhanceSelects?.(stream);
  }

  if (scrollBottom || (!unchanged && (!sameThread || wasBottom) && !preserveScroll)) {
    scrollToBottom(vp, contentReady);
  } else if (vp && preserveScroll) {
    const maxTop = Math.max(0, vp.scrollHeight - vp.clientHeight);
    if (vp.scrollTop > maxTop) {
      vp.scrollTop = maxTop;
    }
  }
}

function renderAll({ scrollBottom = false, preserveScroll = false } = {}) {
  ast.dirty.quota = false;
  ast.dirty.list = false;
  ast.dirty.header = false;
  ast.dirty.conversation = false;
  renderQuotaPulse();
  renderThreadList();
  renderHeaderControls();
  renderConversation({ scrollBottom, preserveScroll });
  ast.composerImages?.update?.();
  ast.composerQuotes?.update?.();
  updateTopbarBadge();
}

export function getActiveAssistantThreadId() {
  return ast.activeThreadId || "";
}

export async function openAssistantThread(threadId, { syncHash = false } = {}) {
  if (!threadId || ast.deletedThreadIds.has(threadId)) return;
  mountScaffold();
  const changed = ast.activeThreadId !== threadId;
  const previous = changed ? null : ast.activeThread;
  selectAssistantThread(threadId, previous);
  const selection = ast.threadSelection;
  const revAtStart = ast.threadRevisions.get(threadId) || 0;
  if (changed) renderAll({ scrollBottom: true });
  if (syncHash) {
    ast.deps?.syncHashRoute?.({ view: "assistant", id: threadId });
  }
  try {
    const res = await ast.deps.api("/api/assistant/threads/" + encodeURIComponent(threadId));
    if (res?.thread && !ast.deletedThreadIds.has(threadId) && selection === ast.threadSelection) {
      if ((ast.threadRevisions.get(threadId) || 0) === revAtStart) {
        ast.pendingLiveThreadUpdates?.delete?.(threadId);
        upsertThreadSummary(res.thread);
        ast.activeThread = res.thread;
        renderAll({ scrollBottom: true });
      } else if (ast.pendingLiveThreadUpdates?.has?.(threadId)) {
        const merged = consumePendingLiveThreadUpdates(threadId, res.thread);
        upsertThreadSummary(merged);
        ast.activeThread = merged;
        renderAll({ scrollBottom: true });
      } else if (!ast.activeThread) {
        upsertThreadSummary(res.thread);
        ast.activeThread = res.thread;
        renderAll({ scrollBottom: true });
      }
    }
  } catch (err) {
    if (!ast.deletedThreadIds.has(threadId) && selection === ast.threadSelection) {
      ast.deps.toast?.("读取助手对话失败：" + (err?.message || err));
    }
  }
}

export async function ensureAssistantLoaded({ force = false, probe = true, fresh = false, threadId = "" } = {}) {
  mountScaffold();
  if (ast.loading && !force) return;
  if (ast.loaded && !force && !threadId) {
    renderAll({ preserveScroll: true });
    return;
  }
  ast.loading = true;
  const loadSeq = (ast.loadSeq = (ast.loadSeq || 0) + 1);
  const selection = ast.threadSelection;
  const revSnapshot = new Map(ast.threadRevisions);
  try {
    const q = new URLSearchParams();
    if (threadId || ast.activeThreadId) q.set("threadId", threadId || ast.activeThreadId);
    q.set("probe", probe ? "1" : "0");
    if (fresh) q.set("fresh", "1");
    const res = await ast.deps.api("/api/assistant/state?" + q.toString());
    if (loadSeq !== ast.loadSeq) return;
    if (res?.ok) {
      applyAssistantPreferences(res);
      if (res.effectiveMasterModel) ast.effectiveMasterModel = res.effectiveMasterModel;
      if (Array.isArray(res.masterModels)) ast.masterModels = res.masterModels;
      if (res.masterHealth) ast.masterHealth = res.masterHealth;
      if (res.quotaSnapshot) ast.quotaSnapshot = res.quotaSnapshot;
      else if (res.telemetry) ast.quotaSnapshot = res.telemetry;
      if (res.harnessOnline) {
        ast.harnessOnline = res.harnessOnline;
      } else if (Array.isArray(res.adapters)) {
        const map = {};
        for (const a of res.adapters) {
          if (a?.id) map[a.id] = Boolean(a.available);
        }
        ast.harnessOnline = map;
      }
      if (Array.isArray(res.imageHarnesses)) {
        ast.imageHarnesses = res.imageHarnesses;
        ast.imageHarnessesKnown = true;
      }
      if (Array.isArray(res.threads)) ast.threads = res.threads.filter((thread) => !ast.deletedThreadIds.has(thread.id));
      const newDraft = !ast.activeThreadId && hasComposerDraft();
      let openFallbackId = "";
      const fetchedTid = res.activeThread?.id || "";
      const revMatch =
        !fetchedTid || (ast.threadRevisions.get(fetchedTid) || 0) === (revSnapshot.get(fetchedTid) || 0);
      if (selection === ast.threadSelection && !newDraft) {
        if (res.activeThread && !ast.deletedThreadIds.has(res.activeThread.id)) {
          if (revMatch) {
            ast.pendingLiveThreadUpdates?.delete?.(fetchedTid);
            selectAssistantThread(res.activeThread.id, res.activeThread);
          } else if (!ast.activeThread && ast.pendingLiveThreadUpdates?.has?.(fetchedTid)) {
            const merged = consumePendingLiveThreadUpdates(fetchedTid, res.activeThread);
            selectAssistantThread(merged.id, merged);
          } else if (!ast.activeThread) {
            selectAssistantThread(res.activeThread.id, res.activeThread);
          }
        } else if (!ast.activeThreadId && ast.threads[0]?.id) {
          openFallbackId = ast.threads[0].id;
        }
      }
      if (ast.activeThread) upsertThreadSummary(ast.activeThread);
      ast.loaded = true;
      if (openFallbackId) {
        await openAssistantThread(openFallbackId, { syncHash: false });
      } else {
        renderAll({ scrollBottom: !force });
      }
    }
  } catch (err) {
    if (loadSeq !== ast.loadSeq) return;
    ast.deps.toast?.("加载统一助手状态失败：" + (err?.message || err));
  } finally {
    if (loadSeq === ast.loadSeq) ast.loading = false;
  }
}

async function removeAssistantThread(threadId) {
  if (ast.deletedThreadIds.has(threadId)) return;
  ast.deletedThreadIds.add(threadId);
  ast.pendingLiveThreadUpdates?.delete?.(threadId);
  ast.threads = ast.threads.filter((t) => t.id !== threadId);
  clearThreadDraft(threadId);
  updateTopbarBadge();
  if (ast.activeThreadId !== threadId) {
    if (ast.mounted) renderThreadList();
    return;
  }
  const paneVisible = !document.getElementById("view-assistant")?.classList?.contains?.("hidden");
  const nextId = ast.threads[0]?.id;
  if (nextId) {
    await openAssistantThread(nextId, { syncHash: paneVisible });
  } else {
    selectAssistantThread("", null);
    if (paneVisible) ast.deps?.syncHashRoute?.({ view: "assistant" });
    if (ast.mounted) renderAll({ preserveScroll: true });
  }
}

export function handleAssistantSseEvent(evt) {
  if (!evt || !String(evt.type || "").startsWith("assistant.")) return;
  const evtTid = evt.threadId || evt.thread?.id || "";
  if (ast.deletedThreadIds.has(evtTid)) return;
  const visible = ast.mounted && isAssistantViewActive();
  const busy = visible && isAssistantInteractionBusy();
  if (evt.type === "assistant.preferences.updated" && evt.preferences) {
    applyAssistantPreferences(evt);
    if (visible && !busy) {
      renderHeaderControls();
    } else if (ast.mounted) {
      ast.dirty.header = true;
      if (busy) scheduleDeferredAssistantFlush();
    }
    return;
  }
  if (evt.type === "assistant.thread.updated" && evt.thread) {
    ast.threadRevisions.set(evt.thread.id, (ast.threadRevisions.get(evt.thread.id) || 0) + 1);
    upsertThreadSummary(evt.thread);
    let titleChanged = false;
    if (ast.activeThread?.id === evt.thread.id) {
      if (evt.thread.title && ast.activeThread.title !== evt.thread.title) {
        ast.activeThread.title = evt.thread.title;
        titleChanged = true;
      }
    } else if (!ast.activeThread && ast.activeThreadId === evt.thread.id && evt.thread.title) {
      recordPendingLiveThreadUpdate(evt.thread.id, evt);
    }
    if (visible && !busy) {
      if (titleChanged) renderHeaderControls();
      renderThreadList();
    } else if (ast.mounted) {
      if (titleChanged) ast.dirty.header = true;
      ast.dirty.list = true;
      if (busy) scheduleDeferredAssistantFlush();
    }
    return;
  }
  if (evt.type === "assistant.thread.deleted" && evt.threadId) {
    return removeAssistantThread(evt.threadId);
  }
  if (
    (evt.type === "assistant.turn.updated" || evt.type === "assistant.acceptance.updated") &&
    evt.threadId &&
    evt.turn
  ) {
    ast.threadRevisions.set(evt.threadId, (ast.threadRevisions.get(evt.threadId) || 0) + 1);
    if (ast.activeThread && ast.activeThread.id === evt.threadId) {
      const turns = ast.activeThread.turns || [];
      const idx = turns.findIndex((t) => t.id === evt.turn.id);
      if (idx >= 0) turns[idx] = evt.turn;
      else turns.push(evt.turn);
      ast.activeThread.turns = turns;
      upsertThreadSummary(ast.activeThread);
      if (visible && !busy) {
        renderAll({ preserveScroll: false });
      } else if (ast.mounted) {
        ast.dirty.quota = true;
        ast.dirty.list = true;
        ast.dirty.header = true;
        queueDeferredConversationRender({ preserveScroll: false });
        updateTopbarBadge();
        if (busy) scheduleDeferredAssistantFlush();
      }
    } else if (!ast.activeThread && ast.activeThreadId === evt.threadId) {
      recordPendingLiveThreadUpdate(evt.threadId, evt);
    }
    return;
  }
  if (evt.type === "assistant.dispatch.progress" && evt.threadId && evt.turnId && evt.dispatch) {
    ast.threadRevisions.set(evt.threadId, (ast.threadRevisions.get(evt.threadId) || 0) + 1);
    if (ast.activeThread && ast.activeThread.id === evt.threadId) {
      const turn = (ast.activeThread.turns || []).find((t) => t.id === evt.turnId);
      if (turn) {
        const idx = (turn.dispatches || []).findIndex((d) => d.attempt === evt.attempt);
        if (idx >= 0) turn.dispatches[idx] = evt.dispatch;
        upsertThreadSummary(ast.activeThread);
        if (visible && !busy) {
          renderConversation({ preserveScroll: true });
        } else if (ast.mounted) {
          ast.dirty.list = true;
          queueDeferredConversationRender({ preserveScroll: true });
          if (busy) scheduleDeferredAssistantFlush();
        }
      }
    } else if (!ast.activeThread && ast.activeThreadId === evt.threadId) {
      recordPendingLiveThreadUpdate(evt.threadId, evt);
    }
  }
}

export function syncAssistantLiveSessions() {
  if (ast.activeThread) {
    upsertThreadSummary(ast.activeThread);
  }
  if (!ast.mounted) {
    updateTopbarBadge();
    return;
  }
  if (!isAssistantViewActive()) {
    ast.dirty.list = true;
    ast.dirty.conversation = true;
    updateTopbarBadge();
    return;
  }
  if (isAssistantInteractionBusy()) {
    ast.dirty.list = true;
    queueDeferredConversationRender({ preserveScroll: true });
    updateTopbarBadge();
    scheduleDeferredAssistantFlush();
    return;
  }
  renderThreadList();
  renderConversation({ preserveScroll: true });
  updateTopbarBadge();
}

export function initUnifiedAssistant(deps) {
  if (!document?.getElementById?.("astStream")) {
    if (_astDeferredConvTimer) {
      clearTimeout(_astDeferredConvTimer);
      _astDeferredConvTimer = null;
    }
    _astTypingUntil = 0;
    _astScrollingUntil = 0;
    _astComposingActive = false;
    ast.mounted = false;
    ast.loaded = false;
    ast.loading = false;
    ast.sending = false;
    ast.drawerOpen = false;
    ast.preferences = {
      masterModel: "builtin:smart-heuristic",
      dispatchMode: "auto",
      autoEscalate: false,
      autoFallbackMaster: true,
    };
    ast.savedPreferences = {};
    ast.preferencesRevision = -1;
    ast.pendingPreferences.clear();
    ast.preferencesSave = Promise.resolve();
    ast.masterModels = [];
    ast.masterHealth = null;
    ast.quotaSnapshot = null;
    ast.harnessOnline = {};
    ast.imageHarnesses = [];
    ast.imageHarnessesKnown = false;
    ast.threads = [];
    ast.activeThreadId = "";
    ast.activeThread = null;
    ast.threadSelection = 0;
    ast.composerImages = null;
    ast.composerQuotes = null;
    ast.composerDrafts.clear();
    ast.expandedCustomEscalate.clear();
    ast.overrideDrafts.clear();
    ast.turnHtmlCache.clear();
    ast.threadRevisions.clear();
    ast.pendingLiveThreadUpdates.clear();
    ast.dirty = { list: false, conversation: false, header: false, quota: false };
    ast.renderedThreadId = "";
    ast.renderedConversationKey = "";
    ast.renderedConversationHtml = null;
    ast.pendingConversationRender = null;
    ast.selectingPointer = null;
  }
  ast.deps = deps;
}

export function hasActiveAssistantTurns() {
  const activeStatuses = new Set(["routing", "dispatching", "worker_running", "verifying"]);
  if ((ast.activeThread?.turns || []).some((turn) => activeStatuses.has(turn?.status))) return true;
  return (ast.threads || []).some((th) => th?.status === "running" || th?.status === "waiting_input");
}


