import { artifactPreviewButton, artifactReference, bindArtifactPreview } from "./artifact-preview.js";
import {
  initMemoryConsole,
  ensureKbLoaded as ensureUnifiedKbLoaded,
  handleMemorySseEvent,
} from "./kb-console.js";
import {
  initUnifiedAssistant,
  ensureAssistantLoaded,
  getActiveAssistantThreadId,
  openAssistantThread,
  handleAssistantSseEvent,
  toggleAssistantDrawer,
  isAssistantDrawerOpen,
  addAssistantQuote,
  getAssistantQuoteCount,
  syncAssistantLiveSessions,
  clearAssistantComposerDrafts,
  getAssistantComposerTypingUntil,
  hasActiveAssistantTurns,
  isAssistantComposerTypingBusy,
  isAssistantImeComposing,
} from "./assistant-console.js";
import {
  GROUP_COLORS_FALLBACK,
  groupColorHex,
  loadRailPrefs,
  saveRailPrefs,
  buildSessionGroups,
  patchSessionRail,
  openSessionGroupDialog,
  openGroupManagerDialog,
} from "./session-groups.js";
import { createComposerAssist } from "./composer-assist.js";
import { scrollTranscriptToBottom } from "./transcript-scroll.js";
import { cacheCompletedTranscriptReply, clearTranscriptPreview, readTranscriptPreview, refreshSections, retainObservedTranscriptTail, saveTranscriptPreview } from "./refresh-content.js";
import { bindComposerEnter } from "./composer-enter.js";
import { mountComposerImages } from "./composer-images.js";
import {
  buildHttpsVoiceHandoffUrl,
  mountComposerVoice,
  normalizeHttpsOrigin,
  parseHttpsVoiceHandoffHash,
} from "./composer-voice.js";
import {
  shouldAutoFocusPickerSearch,
  triggerHaptic,
  detectPlatformKind,
  isStandalonePwa,
  syncStandaloneRootAttributes,
  mountTopbarHeightObserver,
  mountSheetSwipeToDismiss,
  mountEdgeSwipeDrawer,
  mountAppLifecycle,
  registerPwaServiceWorker,
  readStandaloneAssetUpdate,
} from "./pwa-experience.js";
import { mountComposerQuotes, mountSelectionQuotePopover } from "./quote-reply.js";
import {
  renderMarkdown,
  renderUserMessageContent,
  renderMessageImagesHtml,
  formatToolBodyHtml,
  buildClampedUserHtml,
  hydrateMermaidBlocks,
  isImageFileTarget,
  toPlainSummary,
  stripRawProtocolNoise,
  shortenHomePath,
} from "./rich-render.js";
import {
  computeSessionAttentionState,
  rankSessionsByAttention,
  buildDiffAnnotationPrompt,
  parseHashRoute,
  formatHashRoute,
  extractActivePlanItems,
  createFollowupQueueModel,
  createAttentionTracker,
  createJumpPalette,
  createActivityPopover,
  createDraftAndHistoryStore,
  renderFollowupQueueBar,
  renderPromptJumpRail,
  renderPlanProgressStrip,
  createQuickCommandsController,
} from "./orca-ux.js";
import { createDiffDrawer } from "./diff-drawer.js";
import { createCrossHarnessController, renderSessionLineageStrip } from "./cross-harness.js";
import {
  getSessionPermissionControl,
  parseInlinePermissionOverride,
  parseSessionPermissionValue,
  renderSessionPermissionOptions,
  resolveSessionPermission,
} from "./session-permissions.js";

const CACHE_KEY = "harness_hub_swr_v7";
let authenticatedUsername = "";
let authGeneration = 0;
const LEGACY_CACHE_KEYS = ["harness_hub_swr_v6", "harness_hub_swr_v5", "harness_hub_swr_v4", "harness_hub_swr_v3", "harness_hub_swr_v2"];
const THEME_KEY = "harness_hub_theme";
const SUBSCRIPTIONS_FRESH_MS = 45_000;
const SUBSCRIPTIONS_REFRESH_INTERVAL_MS = 120_000;
const COPILOT_NATIVE_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const initialRailPrefs = typeof localStorage !== "undefined" ? loadRailPrefs() : { groupBy: "project", collapsed: {} };
const zhCollator = typeof Intl !== "undefined" ? new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" }) : null;

const STATIC_HARNESS_IDS = new Set([
  "codex",
  "openclaw",
  "copilot",
  "antigravity",
  "muse",
  "claude",
  "gemini",
]);

const HARNESS_META = {
  codex: {
    label: "Codex",
    shortLabel: "Codex",
    macApp: "ChatGPT.app / Codex CLI",
    starters: [
      "排查当前项目最近一次报错并给出修复",
      "梳理本仓库的核心模块结构与测试覆盖",
      "检查未提交改动并按主题整理验证",
    ],
  },
  openclaw: {
    label: "OpenClaw",
    shortLabel: "Claw",
    macApp: "OpenClaw 控制台 (:18789)",
    starters: [
      "检查各定时任务的最新执行与交付状态",
      "检查网关各通道与模型路由健康状态",
      "汇总近期关键告警与待办事项",
    ],
  },
  copilot: {
    label: "GitHub Copilot",
    shortLabel: "Copilot",
    macApp: "GitHub Copilot 桌面端 / CLI",
    starters: [
      "比较你的 Fleet 模式、反重力蜂群与 Codex Ultra 模式的异同",
      "启用多子代理并发审查当前仓库的潜在性能瓶颈",
      "为当前项目制定重构规划并逐步验证",
    ],
  },
  antigravity: {
    label: "反重力 Antigravity",
    shortLabel: "反重力",
    macApp: "Antigravity.app (Cascade)",
    starters: [
      "全面分析当前项目架构并生成实施计划文档",
      "启用蜂群模式并行审查各核心模块的边界风险",
      "检查最近一次配置改动的兼容性并给出验证步骤",
    ],
  },
  muse: {
    label: "Muse",
    shortLabel: "Muse",
    macApp: "Muse 云端智能体空间 (muse.ai)",
    starters: [
      "联网深度追踪今日全球科技与 AI 行业核心动态并生成研报",
      "围绕系统架构或业务指标生成可交互的多维数据可视化看板",
      "创建每日自动刷新的技术趋势与核心指标监控看板",
    ],
  },
  claude: {
    label: "Claude Code",
    shortLabel: "Claude",
    macApp: "Claude Code CLI",
    starters: [
      "检查当前工作目录的 Git 状态与近期修改并汇总重点",
      "排查当前项目依赖、运行进程与日志异常并定位根因",
      "制定实施计划并在当前工程目录完成改动与测试验收",
    ],
  },
  gemini: {
    label: "Gemini",
    shortLabel: "Gemini",
    macApp: "Gemini.app / Gemini CLI",
    starters: [
      "联网梳理今日科技与 AI 行业最值得关注的核心动态",
      "用结构化表格对比多方案优缺点并给出可落地建议",
      "围绕指定主题做深度联网调研并附来源摘要",
    ],
  },
  ollama: {
    label: "Ollama 本地模型",
    shortLabel: "Ollama",
    macApp: "Ollama 本地推理引擎",
    starters: [
      "用本地模型快速梳理当前仓库的核心目录与模块职责",
      "为指定函数或模块编写单元测试用例并解释边界条件",
      "离线审查当前代码改动的潜在缺陷与优化空间",
    ],
  },
  demo: {
    label: "Demo 演示引擎",
    shortLabel: "Demo",
    macApp: "内置离线演示沙盒",
    starters: [
      "演示多步骤代码分析、工具执行折叠与实时流式输出",
      "生成包含 Markdown 表格、代码块与架构图的完整报告",
      "模拟一次交互式审批问答与跨端接力流程",
    ],
  },
};

function getHarnessMeta(harness) {
  const key = String(harness || "").trim();
  if (HARNESS_META[key]) {
    if (key === "claude" && state.capabilities?.claude?.host) {
      return {
        ...HARNESS_META.claude,
        macApp: "Claude Code (" + state.capabilities.claude.host + ")",
      };
    }
    return HARNESS_META[key];
  }
  if (key.startsWith("remote:")) {
    const parts = key.split(":");
    const nodeId = parts[1] || "remote";
    const baseId = parts.slice(2).join(":") || "codex";
    const baseMeta = HARNESS_META[baseId] || { label: baseId, shortLabel: baseId, starters: HARNESS_META.codex.starters };
    const adapter = (state.adapters || []).find((a) => a.id === key);
    const peer = (state.discovery?.lanPeers || []).find((p) => p.nodeId === nodeId);
    const nodeName = adapter?.nodeName || peer?.name || nodeId.replace(/^node_/, "").slice(0, 8);
    return {
      label: adapter?.label || (baseMeta.label + " (" + nodeName + ")"),
      shortLabel: (baseMeta.shortLabel || baseId) + "·" + nodeName,
      macApp: "远端节点 " + nodeName + " · " + baseMeta.label,
      starters: baseMeta.starters || HARNESS_META.codex.starters,
      accent: STATIC_HARNESS_IDS.has(baseId) || baseId === "ollama" ? baseId : "codex",
    };
  }
  const adapter = (state.adapters || []).find((a) => a.id === key);
  return {
    label: adapter?.label || key || "Harness",
    shortLabel: adapter?.shortLabel || adapter?.label || key || "Harness",
    macApp: adapter?.label || key || "桌面端",
    starters: HARNESS_META.codex.starters,
    accent: "codex",
  };
}

const EFFORT_LABELS = {
  off: "Off (关闭思考)",
  none: "None (极速无推理)",
  minimal: "Minimal",
  low: "Low (轻量)",
  medium: "Medium (均衡)",
  high: "High (深度)",
  xhigh: "XHigh (高强)",
  max: "Max (满血)",
  ultra: "Ultra (极限)",
};

const state = {
  authenticated: false,
  authRequired: true,
  csrfToken: "",
  demo: false,
  userPickedHarness: false,
  selectedHarness: "codex",
  activeView: "launchpad",
  activeSession: null,
  sessions: [],
  groups: [],
  groupColors: GROUP_COLORS_FALLBACK,
  skillsSummary: [],
  railFilter: "all",
  railSearch: "",
  railGroupBy: initialRailPrefs.groupBy,
  collapsedGroups: initialRailPrefs.collapsed,
  followupOverrides: {},
  chatControlState: {
    sessionKey: "",
    baselineModel: "",
    baselineEffort: "",
    baselinePermission: "",
    dirty: {},
  },
  overview: null,
  discovery: null,
  lanQrOpen: false,
  lanQrData: null,
  adapters: [],
  defaultWorkspace: "",
  memoryDir: "",
  subscriptions: null,
  subscriptionsLoading: false,
  capabilities: {},
  models: { codex: [], openclaw: [], copilot: [], antigravity: [], muse: [], claude: [], gemini: [], ollama: [], demo: [] },
  openclawAgents: [],
  codexProjects: [],
  workspaces: [],
  skillsData: null,
  kbData: null,
  chatDetail: null,
  liveStream: new Map(),
  pendingInteractions: [],
  interactionRevision: 0,
  interactionSnapshotSeq: 0,
  interactionDrafts: new Map(),
  interactionSubmitting: new Set(),
  es: null,
  sseConnectStartedAt: 0,
  lastSseEventAt: 0,
  lastDataEventAt: 0,
  lastBootstrapSyncAt: 0,
  lastSseSeq: 0,
  sseRetryAttempt: 0,
  sseReconnectTimer: null,
  macOffline: false,
  activeRunStartedAtMs: 0,
};

let lastActiveSessionEventAt = 0;

let composerAssist = null;
let launchImages = null;
let followupImages = null;
let launchVoice = null;
let followupVoice = null;
let followupQuotes = null;
let selectionQuotePopover = null;
let attentionTracker = null;
let followupQueue = null;
let followupSubmitInFlight = false;
const followupPayloadSendLocks = new Map();
let followupSteeringKey = "";
let resetFollowupHistory = () => {};
const pendingQueueCompletions = new Map();
let draftHistoryStore = null;
let jumpPalette = null;
let activityPopover = null;
let quickCommandsCtrl = null;
let diffDrawer = null;
let crossHarnessCtrl = null;
let activeSessionAbortCtrl = null;
let sessionLoadSeq = 0;
let activeTranscriptSeq = 0;
let activeSessionStateSeq = 0;
let activeSessionLoadInFlight = { key: "", promise: null };
let activeSessionRefreshInFlight = { key: "", promise: null };
let refreshBootstrapInFlight = null;
const queueSettlingKeys = new Set();
let skillModalAbortCtrl = null;
let skillModalSeq = 0;
let lastWrittenHash = "";
let prevRunningKeys = new Set();
let lastWakeProbeAt = 0;
let subscriptionsRequestId = 0;
let lastArtifactsSig = "";
let lastChatSyncReceiptSig = "";
let lastChatMobileMetaSig = "";
let lastLiveProgressSig = "";
let lastLineageSig = "";
let pendingOptimisticUser = null;
const delConfirmTimers = new Map();

function setMacOffline(offline, message = "") {
  const next = Boolean(offline);
  state.macOffline = next;
  const banner = $("macOfflineBanner");
  const txtEl = $("macOfflineText");
  if (!banner) return;
  banner.classList.toggle("hidden", !next);
  if (txtEl && message) {
    txtEl.textContent = message;
  }
}

function clearSensitiveUiAndCache() {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {}
  authenticatedUsername = "";
  authGeneration += 1;
  sessionLoadSeq += 1;
  refreshBootstrapInFlight = null;
  sessionDetailCache.clear();
  _previewPersistPending = null;
  flushPreviewPersist();
  try { clearTranscriptPreview(window.sessionStorage); } catch {}
  stopSSE();
  if (activeSessionAbortCtrl) {
    try {
      activeSessionAbortCtrl.abort();
    } catch {}
    activeSessionAbortCtrl = null;
  }
  state.sessions = [];
  state.activeSession = null;
  launchImages?.clearAll();
  followupImages?.clearAll();
  if (typeof launchVoice !== "undefined") launchVoice?.stop({ silent: true });
  if (typeof followupVoice !== "undefined") followupVoice?.stop({ silent: true });
  followupQuotes?.clearAll?.();
  selectionQuotePopover?.hide?.();
  followupQueue?.clearImages();
  pendingQueueCompletions.clear();
  clearAssistantComposerDrafts();
  state.chatDetail = null;
  state.overview = null;
  state.subscriptions = null;
  state.subscriptionsLoading = false;
  subscriptionsRequestId += 1;
  const subscriptionsRefreshButton = $("btnRefreshSubs");
  if (subscriptionsRefreshButton) {
    subscriptionsRefreshButton.disabled = false;
    subscriptionsRefreshButton.textContent = "刷新额度";
  }
  state.pendingInteractions = [];
  state.interactionRevision += 1;
  state.interactionSnapshotSeq = 0;
  state.interactionDrafts.clear();
  state.interactionSubmitting.clear();
  state.liveStream.clear();
  state.skillsData = null;
  state.kbData = null;
  state.activeRunStartedAtMs = 0;
  state.lastSseSeq = 0;
  lastRenderedRailHtml = "";
  lastArtifactsSig = "";
  lastChatSyncReceiptSig = "";
  lastChatMobileMetaSig = "";
  lastLiveProgressSig = "";
  lastLineageSig = "";
  lastInteractionDockSig = "";
  lastChatControlsSig = "";
  renderedChatState = { sessionKey: "", rows: [], hasUnseenUpdates: false };
  closeOptionPicker();
  closeMediaLightbox();
  composerAssist?.close?.();
  jumpPalette?.close?.();
  activityPopover?.close?.();
  quickCommandsCtrl?.close?.();
  diffDrawer?.close?.();
  crossHarnessCtrl?.reset?.();
  $("skillModal")?.classList.add("hidden");
  $("chatLineageStrip")?.classList.add("hidden");
  if ($("chatLineageStrip")) $("chatLineageStrip").innerHTML = "";
  $("globalInteractionBanner")?.classList.add("hidden");
  if ($("globalInteractionBanner")) $("globalInteractionBanner").innerHTML = "";
  $("interactionDock")?.classList.add("hidden");
  if ($("interactionDock")) $("interactionDock").innerHTML = "";
  lastInteractionDockSig = "";
  if ($("sessionList")) $("sessionList").innerHTML = "";
  if ($("messagesViewport")) $("messagesViewport").innerHTML = "";
  setChatHeaderExpanded(false);
  $("chatStage")?.classList.add("hidden");
  $("chatStage")?.classList.remove("retain-transcript-layout");
  $("chatStage")?.setAttribute("inert", "");
  $("chatStage")?.setAttribute("aria-hidden", "true");
  $("heroStage")?.classList.remove("hidden");
}

function setChatHeaderExpanded(expanded) {
  const header = $("chatHeader");
  const btn = $("btnChatHeaderToggle");
  const next = Boolean(expanded);
  if (header) header.classList.toggle("is-mobile-expanded", next);
  if (btn) {
    btn.setAttribute("aria-expanded", next ? "true" : "false");
    const label = next ? "收起会话详情与操作" : "展开会话详情与操作";
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label);
  }
}

const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toast(msg) {
  const stack = $("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function copyTextToClipboard(rawText) {
  const textVal = String(rawText ?? "");
  if (!textVal) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(textVal);
      return true;
    }
  } catch {}
  if (typeof document !== "undefined") {
    const previousFocus = document.activeElement;
    const ta = document.createElement("textarea");
    ta.value = textVal;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    try {
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, textVal.length);
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      ta.remove();
      previousFocus?.focus?.({ preventScroll: true });
    }
  }
  return false;
}

function fmtTime(ms) {
  if (!ms) return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const pad = (n) => String(n).padStart(2, "0");
  return sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtElapsed(startMs) {
  const origin = Number(startMs) || Date.now();
  const totalSec = Math.max(0, Math.floor((Date.now() - origin) / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

// Markdown, KaTeX math, and image rendering imported from ./rich-render.js

function readCookieValue(cookieName) {
  if (typeof document === "undefined" || !document.cookie) return "";
  for (const rawPart of document.cookie.split(";")) {
    const eq = rawPart.indexOf("=");
    if (eq <= 0) continue;
    const key = rawPart.slice(0, eq).trim();
    if (key !== cookieName) continue;
    const val = rawPart.slice(eq + 1).trim();
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  }
  return "";
}

function getCsrfToken() {
  return (
    readCookieValue("harness_hub_csrf") ||
    state.csrfToken ||
    (typeof window !== "undefined" && window.__HARNESS_CSRF_TOKEN__ ? String(window.__HARNESS_CSRF_TOKEN__) : "")
  );
}

function setCsrfToken(token) {
  if (typeof token !== "string" || !token) return;
  state.csrfToken = token;
  if (typeof window !== "undefined") {
    window.__HARNESS_CSRF_TOKEN__ = token;
  }
}

function syncAuthControlsVisibility() {
  $("btnLogout")?.classList.toggle("hidden", state.authRequired === false);
}

async function api(path, opts = {}) {
  const { headers: callerHeaders, ...restOpts } = opts;
  const method = String(restOpts.method || "GET").toUpperCase();
  const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  const csrf = isMutating ? getCsrfToken() : "";
  const generation = authGeneration;
  const useReadTimeout =
    (method === "GET" || method === "HEAD") &&
    !restOpts.signal &&
    typeof AbortController !== "undefined" &&
    !String(path || "").includes("wait=1");
  const timeoutCtrl = useReadTimeout ? new AbortController() : null;
  const timeoutId = timeoutCtrl
    ? setTimeout(() => {
        try {
          timeoutCtrl.abort(new Error("请求响应超时"));
        } catch {}
      }, 25_000)
    : null;
  try {
    const res = await fetch(path, {
      credentials: "same-origin",
      ...restOpts,
      ...(timeoutCtrl ? { signal: timeoutCtrl.signal } : {}),
      headers: {
        ...(restOpts.body ? { "Content-Type": "application/json" } : {}),
        ...(csrf ? { "X-Harness-CSRF": csrf } : {}),
        ...(callerHeaders || {}),
      },
    });
    if (res.status === 401 && !path.startsWith("/api/auth/")) {
      if (generation === authGeneration) showAuth(true);
      throw new Error("AUTH_REQUIRED");
    }
    const data = await res.json().catch(() => ({}));
    if (generation !== authGeneration && !path.startsWith("/api/auth/")) {
      throw new DOMException("Authentication changed", "AbortError");
    }
    if (data?.csrfToken) {
      setCsrfToken(data.csrfToken);
    }
    if (res.status === 503 && data?.macOffline) {
      setMacOffline(true, data.error || "统一桥接服务暂未响应，当前展示已缓存的会话与内容。");
      const err = new Error(data.error || "桥接服务暂未响应 (503)");
      err.status = res.status;
      if (data.code) err.code = data.code;
      const retryAfter = Number(data.retryAfterSec) || Number(res.headers.get("Retry-After")) || 0;
      if (retryAfter > 0) err.retryAfterSec = retryAfter;
      err.macOffline = true;
      throw err;
    }
    if (!res.ok || data.ok === false) {
      const error = new Error(data.error || "请求失败 (" + res.status + ")");
      error.status = res.status;
      if (data.code) error.code = data.code;
      const retryAfter = Number(data.retryAfterSec) || Number(res.headers.get("Retry-After")) || 0;
      if (retryAfter > 0) error.retryAfterSec = retryAfter;
      if (res.status === 409 && data.code === "COPILOT_SESSION_BUSY") {
        error.code = data.code;
        error.activeTurnId = data.activeTurnId;
      }
      throw error;
    }
    if (state.macOffline && path.startsWith("/api/")) {
      setMacOffline(false);
    }
    return data;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

function showAuth(visible) {
  syncAuthControlsVisibility();
  if (visible && state.authRequired === false) {
    state.authenticated = true;
    $("authOverlay")?.classList.add("hidden");
    return;
  }
  state.authenticated = !visible;
  if (visible) {
    clearSensitiveUiAndCache();
    setMacOffline(false);
  }
  $("authOverlay")?.classList.toggle("hidden", !visible);
  if (visible) {
    setTimeout(() => $("authPassword")?.focus(), 50);
  }
}

function setTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.colorScheme = theme === "light" ? "light" : "dark";
  $("metaThemeColor")?.setAttribute("content", theme === "light" ? "#f5f4ef" : "#090b10");
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {}
  hydrateMermaidBlocks(document, { forceTheme: true }).catch(() => {});
}

let activePickerSelect = null;
let activePickerTrigger = null;
let renderActivePickerOptions = null;
let pickerOpenedAtWidth = 0;
let detachPickerSwipe = null;

function syncSelectTrigger(sel) {
  if (!sel || !sel._uiTriggerBtn) return;
  const btn = sel._uiTriggerBtn;
  const chosen = sel.selectedOptions?.[0] || sel.options?.[0] || null;
  const labelText = (chosen?.textContent || "请选择").trim();
  const lblEl = btn.querySelector(".ui-select-label");
  if (lblEl) lblEl.textContent = labelText;
  btn.title = labelText;
  btn.disabled = Boolean(sel.disabled);
  const capWrap = sel.closest(".cap-field");
  if (capWrap) capWrap.classList.toggle("is-disabled", Boolean(sel.disabled));
  const astWrap = sel.closest(".ast-field");
  if (astWrap) astWrap.classList.toggle("is-disabled", Boolean(sel.disabled));
}

function closeOptionPicker({ keepDom = false } = {}) {
  const backdrop = $("optionPickerBackdrop");
  const sheet = $("optionPickerSheet");
  if (typeof detachPickerSwipe === "function") {
    detachPickerSwipe();
    detachPickerSwipe = null;
  }
  if (activePickerTrigger) {
    activePickerTrigger.setAttribute("aria-expanded", "false");
  }
  activePickerSelect = null;
  activePickerTrigger = null;
  renderActivePickerOptions = null;
  pickerOpenedAtWidth = 0;
  if (backdrop && backdrop.dataset.sheetOwner === "option-picker") {
    delete backdrop.dataset.sheetOwner;
  }
  if (!keepDom) {
    if (backdrop) backdrop.classList.add("hidden");
    if (sheet) {
      sheet.innerHTML = "";
      sheet.removeAttribute("style");
    }
  }
}

function openOptionPicker(sel, triggerBtn) {
  if (!sel || sel.disabled || !sel.options?.length) return;
  if (activePickerSelect === sel) {
    closeOptionPicker();
    return;
  }
  if (typeof window !== "undefined" && typeof window.__hhReleaseSharedSheet === "function") {
    window.__hhReleaseSharedSheet({ keepDom: true });
  }
  closeOptionPicker();
  const backdrop = $("optionPickerBackdrop");
  const sheet = $("optionPickerSheet");
  if (!backdrop || !sheet) return;

  backdrop.dataset.sheetOwner = "option-picker";
  activePickerSelect = sel;
  activePickerTrigger = triggerBtn;
  pickerOpenedAtWidth = window.innerWidth || 0;
  triggerBtn.setAttribute("aria-expanded", "true");

  const fieldLabel =
    sel.closest(".cap-field")?.querySelector("label")?.textContent?.trim() ||
    sel.closest(".ast-field")?.querySelector("label")?.textContent?.trim() ||
    sel.closest("label.ch-field")?.querySelector("span")?.textContent?.trim() ||
    sel.getAttribute("aria-label") ||
    "选择选项";

  const groups = [];
  let totalOptions = 0;
  for (const child of Array.from(sel.children)) {
    if (child.tagName === "OPTGROUP") {
      const items = [];
      for (const opt of Array.from(child.children)) {
        if (opt.tagName !== "OPTION") continue;
        const idx = Array.prototype.indexOf.call(sel.options, opt);
        items.push({
          index: idx,
          value: opt.value,
          text: (opt.textContent || "").trim(),
          disabled: Boolean(opt.disabled),
          selected: idx === sel.selectedIndex,
        });
        totalOptions++;
      }
      if (items.length) groups.push({ label: child.getAttribute("label") || "", items });
    } else if (child.tagName === "OPTION") {
      const idx = Array.prototype.indexOf.call(sel.options, child);
      groups.push({
        label: "",
        items: [
          {
            index: idx,
            value: child.value,
            text: (child.textContent || "").trim(),
            disabled: Boolean(child.disabled),
            selected: idx === sel.selectedIndex,
          },
        ],
      });
      totalOptions++;
    }
  }

  const showSearch = totalOptions >= 8;
  sheet.innerHTML =
    '<div class="op-sheet-handle" aria-hidden="true"></div>' +
    '<div class="op-head">' +
    '<span class="op-title">选择 · ' +
    esc(fieldLabel) +
    "</span>" +
    '<button type="button" class="op-close" aria-label="关闭选项面板">✕</button>' +
    "</div>" +
    (showSearch
      ? '<div class="op-search-wrap"><input type="search" class="op-search" placeholder="输入关键词筛选选项…" autocomplete="off" /></div>'
      : "") +
    '<div class="op-list" role="listbox"></div>';

  const listEl = sheet.querySelector(".op-list");
  const isModelSelect =
    /^(capModel|chatModel|astMasterModelSelect)$/.test(sel.id || "") ||
    sel.dataset.chOpt === "model" ||
    sel.getAttribute("name") === "model" ||
    sel.getAttribute("data-override") === "model";
  const optionText = (item) => (sel.options[item.index]?.textContent || item.text).trim();
  const renderList = (query = "") => {
    const q = query.trim().toLowerCase();
    let html = "";
    let shown = 0;
    for (const grp of groups) {
      const matched = grp.items.filter(
        (it) =>
          !q ||
          optionText(it).toLowerCase().includes(q) ||
          String(it.value).toLowerCase().includes(q) ||
          grp.label.toLowerCase().includes(q)
      );
      if (!matched.length) continue;
      if (grp.label) {
        html += '<div class="op-group-label">' + esc(grp.label) + "</div>";
      }
      for (const it of matched) {
        shown++;
        const text = optionText(it);
        const valStr = String(it.value || "").trim();
        const showSub = isModelSelect && valStr && valStr !== text && !valStr.startsWith("__");
        html +=
          '<button type="button" role="option" aria-selected="' +
          (it.selected ? "true" : "false") +
          '" class="op-item' +
          (it.selected ? " is-selected" : "") +
          '" data-opt-index="' +
          it.index +
          '"' +
          (it.disabled ? " disabled" : "") +
          (showSub ? ' title="' + esc(valStr) + '"' : "") +
          ">" +
          (showSub
            ? '<span class="op-item-body"><span class="op-item-text">' +
              esc(text) +
              '</span><span class="op-item-sub">' +
              esc(valStr) +
              "</span></span>"
            : '<span class="op-item-text">' + esc(text) + "</span>") +
          '<span class="op-item-check">' +
          (it.selected ? "✓" : "") +
          "</span></button>";
      }
    }
    if (!shown) {
      html = '<div class="op-empty">没有匹配的选项</div>';
    }
    listEl.innerHTML = html;
  };
  renderList("");

  backdrop.classList.remove("hidden");
  detachPickerSwipe = mountSheetSwipeToDismiss(sheet, { onClose: () => closeOptionPicker() });

  if (window.innerWidth > 680) {
    const anchor = sel.closest(".cap-field") || triggerBtn;
    const rect = anchor.getBoundingClientRect();
    const topbarH = Math.ceil(document.querySelector(".topbar")?.getBoundingClientRect?.().height || 56);
    const minW = Math.min(Math.max(290, Math.round(rect.width)), window.innerWidth - 24);
    sheet.style.minWidth = minW + "px";
    const sheetRect = sheet.getBoundingClientRect();
    const estW = Math.max(minW, Math.round(sheetRect.width || 320));
    let left = Math.round(rect.left);
    if (left + estW > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - estW - 12);
    }
    sheet.style.left = left + "px";
    const spaceBelow = window.innerHeight - rect.bottom - 14;
    const spaceAbove = Math.max(0, rect.top - topbarH - 8);
    if (spaceBelow >= 250 || spaceBelow >= spaceAbove) {
      sheet.style.top = Math.max(topbarH + 6, Math.round(rect.bottom + 6)) + "px";
      sheet.style.maxHeight = Math.min(430, Math.max(180, Math.floor(spaceBelow))) + "px";
    } else {
      sheet.style.bottom = Math.round(window.innerHeight - rect.top + 6) + "px";
      sheet.style.maxHeight = Math.min(430, Math.max(180, Math.floor(spaceAbove))) + "px";
    }
  }

  const activeBtn = listEl.querySelector(".op-item.is-selected");
  if (activeBtn) {
    activeBtn.scrollIntoView({ block: "nearest" });
  }

  const searchInput = sheet.querySelector(".op-search");
  renderActivePickerOptions = () => renderList(searchInput?.value || "");
  if (searchInput && shouldAutoFocusPickerSearch(window)) {
    setTimeout(() => searchInput.focus(), 20);
  }
  searchInput?.addEventListener("input", (ev) => {
    renderList(ev.target.value || "");
  });

  sheet.querySelector(".op-close")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeOptionPicker();
  });

  listEl.addEventListener("click", (ev) => {
    const itemBtn = ev.target.closest(".op-item[data-opt-index]");
    if (!itemBtn || itemBtn.disabled) return;
    const idx = Number(itemBtn.dataset.optIndex);
    if (Number.isInteger(idx) && sel.options[idx]) {
      sel.selectedIndex = idx;
      sel.value = sel.options[idx].value;
      syncSelectTrigger(sel);
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      triggerHaptic("light");
    }
    closeOptionPicker();
  });
}

function enhanceSelects(root = document) {
  if (!root || typeof root.querySelectorAll !== "function") return;
  const selects = root.querySelectorAll(
    ".cap-field select, select.select-pill, select.ast-control-select, .ast-field select, select.ch-select, select.qc-select, select.dd-mobile-select"
  );
  for (const sel of selects) {
    if (sel.dataset.enhanced === "1") {
      syncSelectTrigger(sel);
      continue;
    }
    sel.dataset.enhanced = "1";
    sel.classList.add("sr-native-select");
    sel.tabIndex = -1;

    const isPill = sel.classList.contains("select-pill");
    const isAstHeader = sel.classList.contains("ast-control-select");
    const isBlock =
      Boolean(sel.closest(".ast-field")) ||
      sel.classList.contains("ch-select") ||
      sel.classList.contains("qc-select") ||
      sel.classList.contains("dd-mobile-select");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = isPill
      ? "ui-select-trigger ui-select-pill-btn"
      : isAstHeader
      ? "ui-select-trigger ui-select-ast-btn"
      : isBlock
      ? "ui-select-trigger ui-select-block-btn"
      : "ui-select-trigger";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML =
      '<span class="ui-select-label"></span>' +
      '<svg class="ui-select-caret" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 7.5L10 12l4.5-4.5"/></svg>';
    sel.insertAdjacentElement("afterend", btn);
    sel._uiTriggerBtn = btn;

    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openOptionPicker(sel, btn);
    });

    const capWrap = sel.closest(".cap-field");
    if (capWrap && !capWrap.dataset.pickerBound) {
      capWrap.dataset.pickerBound = "1";
      capWrap.addEventListener("click", (ev) => {
        if (ev.target.closest(".ui-select-trigger") || ev.target.tagName === "INPUT") return;
        ev.preventDefault();
        openOptionPicker(sel, btn);
      });
    }

    sel.addEventListener("change", () => syncSelectTrigger(sel));
    if (typeof MutationObserver !== "undefined") {
      const mo = new MutationObserver(() => syncSelectTrigger(sel));
      mo.observe(sel, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["disabled", "selected", "value"],
      });
      sel._uiMo = mo;
    }
    syncSelectTrigger(sel);
  }
}

function isKnownOrDynamicHarness(harness) {
  const key = String(harness || "").trim();
  if (!key) return false;
  if (HARNESS_META[key] || key.startsWith("remote:")) return true;
  if (state.capabilities && Object.prototype.hasOwnProperty.call(state.capabilities, key)) return true;
  return Array.isArray(state.adapters) && state.adapters.some((a) => a?.id === key);
}

function getExtraActiveHarnesses() {
  const extra = [];
  const seen = new Set(STATIC_HARNESS_IDS);
  for (const adapter of state.adapters || []) {
    if (!adapter?.id || seen.has(adapter.id)) continue;
    if (adapter.available === false && !(adapter.id === "demo" && state.demo)) continue;
    seen.add(adapter.id);
    extra.push(adapter.id);
  }
  for (const [id, cap] of Object.entries(state.capabilities || {})) {
    if (!id || seen.has(id) || !cap) continue;
    if (cap.available === false && !(id === "demo" && state.demo)) continue;
    seen.add(id);
    extra.push(id);
  }
  return extra;
}

function syncDynamicHarnessUi() {
  const extraIds = getExtraActiveHarnesses();
  const extraSet = new Set(extraIds);
  const selector = $("harnessSelector");
  if (selector) {
    for (const staleCard of selector.querySelectorAll('.harness-card[data-dynamic-harness="1"]')) {
      if (!extraSet.has(staleCard.dataset.harness)) {
        staleCard.remove();
      }
    }
    for (const id of extraIds) {
      let card = selector.querySelector('.harness-card[data-harness="' + CSS.escape(id) + '"]');
      const meta = getHarnessMeta(id);
      const isRemote = id.startsWith("remote:");
      const iconCls = isRemote ? "remote" : id === "ollama" ? "ollama" : "demo";
      const subText = isRemote
        ? "局域网远端节点直连"
        : id === "ollama"
        ? "Ollama · 本机离线推理"
        : "内置离线演示环境";
      const descText = isRemote
        ? "通过已配对的局域网 Harness Hub 节点双向转发会话与实时流"
        : id === "ollama"
        ? "直连本机 Ollama 模型服务，零云端依赖完成代码问答与重构"
        : "无需外部凭据即可体验多步骤工具折叠、富文本渲染与交互问答";
      const tagsHtml = isRemote
        ? "<span>远端节点</span><span>实时流同步</span><span>跨机协同</span>"
        : id === "ollama"
        ? "<span>本地隐私</span><span>零额外费用</span><span>离线可用</span>"
        : "<span>免配置</span><span>流式演示</span><span>全功能预览</span>";
      if (!card) {
        card = document.createElement("button");
        card.type = "button";
        card.className = "harness-card";
        card.dataset.harness = id;
        card.dataset.dynamicHarness = "1";
        card.innerHTML =
          '<div class="hc-top">' +
          '<span class="hc-icon ' + iconCls + '">' +
          '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10l3 2-3 2M13 14h3"/></svg>' +
          "</span>" +
          '<span class="hc-status" id="probe-' + esc(id) + '">在线</span>' +
          "</div>" +
          '<div class="hc-name">' + esc(meta.label) + "</div>" +
          '<span class="hc-mobile-sub">' + esc(subText) + "</span>" +
          '<div class="hc-desc">' + esc(descText) + "</div>" +
          '<div class="hc-tags">' + tagsHtml + "</div>" +
          '<div class="hc-quota" id="quota-' + esc(id) + '"></div>';
        selector.appendChild(card);
      } else {
        const nameEl = card.querySelector(".hc-name");
        if (nameEl) nameEl.textContent = meta.label;
      }
      card.classList.toggle("is-selected", state.selectedHarness === id);
    }
  }

  const filterBar = $("railFilterBar");
  if (filterBar) {
    for (const stalePill of filterBar.querySelectorAll('.rail-filter-pill[data-dynamic-harness="1"]')) {
      if (!extraSet.has(stalePill.dataset.railFilter)) {
        if (state.railFilter === stalePill.dataset.railFilter) state.railFilter = "all";
        stalePill.remove();
      }
    }
    for (const id of extraIds) {
      let pill = filterBar.querySelector('[data-rail-filter="' + CSS.escape(id) + '"]');
      const meta = getHarnessMeta(id);
      if (!pill) {
        pill = document.createElement("button");
        pill.type = "button";
        pill.className = "rail-filter-pill";
        pill.dataset.railFilter = id;
        pill.dataset.dynamicHarness = "1";
        pill.textContent = meta.shortLabel || meta.label || id;
        filterBar.appendChild(pill);
      } else {
        pill.textContent = meta.shortLabel || meta.label || id;
      }
      pill.classList.toggle("is-active", state.railFilter === id);
    }
  }

  const claudeSub = $("sub-claude");
  if (claudeSub) {
    const claudeHost = state.capabilities?.claude?.host;
    claudeSub.textContent = claudeHost
      ? "Claude Code · " + claudeHost + " 远端直连"
      : "Claude Code CLI · 本机与远端直连";
  }

  if (state.demo && extraSet.has("demo") && !state.userPickedHarness) {
    const curAdapter = (state.adapters || []).find((a) => a.id === state.selectedHarness);
    if (!curAdapter || curAdapter.available === false) {
      setSelectedHarness("demo", { userInitiated: false });
    }
  } else if (!STATIC_HARNESS_IDS.has(state.selectedHarness) && !extraSet.has(state.selectedHarness)) {
    setSelectedHarness("codex", { userInitiated: false });
  }
}

function setSelectedHarness(harness, { userInitiated = false } = {}) {
  const target = isKnownOrDynamicHarness(harness) ? harness : "codex";
  if (userInitiated) state.userPickedHarness = true;
  state.selectedHarness = target;
  const meta = getHarnessMeta(target);
  const accent = meta.accent || (STATIC_HARNESS_IDS.has(target) || target === "ollama" ? target : "codex");
  launchImages?.update();
  composerAssist?.close();
  document.documentElement.setAttribute("data-accent", accent);
  for (const btn of document.querySelectorAll(".harness-card")) {
    btn.classList.toggle("is-selected", btn.dataset.harness === target);
  }
  if ($("composerHarnessBadge")) {
    $("composerHarnessBadge").textContent = meta.label || target;
  }
  const launchBtnSpan = $("btnLaunchSubmit")?.querySelector("span");
  if (launchBtnSpan) {
    launchBtnSpan.textContent = String(target).startsWith("remote:")
      ? "发送 · 启动远端节点会话"
      : target === "muse"
      ? "发送 · 启动 Muse 云端任务"
      : target === "gemini"
      ? "发送 · 启动并同步至 Gemini"
      : target === "claude" && state.capabilities?.claude?.host
      ? "发送 · 启动并同步至远端节点"
      : target === "ollama" || target === "demo"
      ? "发送 · 启动本地会话"
      : "发送 · 启动并同步至桌面端";
  }
  lastCapabilitiesSig = "";
  renderCapabilityBar();
  renderComposerPermissionNotice("launchpad");
  renderQuickStarters();
}

function isDefaultWorkspace(w, idx = -1) {
  if (!w) return false;
  if (w.isDefault) return true;
  if (state.defaultWorkspace && w.path === state.defaultWorkspace) return true;
  return !state.defaultWorkspace && idx === 0;
}

function buildGroupedWorkspacesHtml(workspaces, primaryKind, primaryLabel, defaultMatch) {
  if (!Array.isArray(workspaces) || !workspaces.length) {
    const fallbackPath = state.defaultWorkspace || "";
    const fallbackShort = fallbackPath ? shortenHomePath(fallbackPath) : "";
    const fallbackName = fallbackShort
      ? fallbackShort.split(/[\\/]/).filter(Boolean).pop() || fallbackShort
      : "当前工作目录";
    return '<option value="' + esc(fallbackPath) + '">' + esc(fallbackName) + "</option>";
  }
  const special = workspaces.filter((w) => w.kind !== primaryKind && w.kind !== "folder");
  const primary = workspaces.filter((w) => w.kind === primaryKind);
  const others = workspaces.filter((w) => w.kind === "folder");

  let selectedAssigned = false;
  const fmtOpt = (w, idx) => {
    const matched = !selectedAssigned && Boolean(defaultMatch ? defaultMatch(w, idx) : isDefaultWorkspace(w, idx));
    if (matched) selectedAssigned = true;
    const isSel = matched ? " selected" : "";
    const projAttr = w.projectId ? ' data-project-id="' + esc(w.projectId) + '"' : "";
    const shortened = w.path && !String(w.path).startsWith("__") ? shortenHomePath(w.path) : "";
    const shortPath = shortened && shortened !== w.name ? " (" + shortened + ")" : "";
    const prefix = w.kind === primaryKind ? "★ " : w.kind === "folder" ? "" : "💬 ";
    return (
      '<option value="' +
      esc(w.path) +
      '"' +
      projAttr +
      isSel +
      ">" +
      prefix +
      esc(w.name || shortened || w.path) +
      esc(w.kind === "folder" || w.kind === primaryKind ? shortPath : "") +
      "</option>"
    );
  };

  const chunks = [];
  for (let i = 0; i < special.length; i++) chunks.push(fmtOpt(special[i], i));
  if (primary.length) {
    chunks.push('<optgroup label="' + esc(primaryLabel) + '">' + primary.map((w, i) => fmtOpt(w, i)).join("") + "</optgroup>");
  }
  if (others.length) {
    chunks.push('<optgroup label="其它本地工程目录">' + others.map((w, i) => fmtOpt(w, i)).join("") + "</optgroup>");
  }
  return chunks.join("");
}

function populateEffortSelect(selectEl, efforts, preferredEffort, emptyLabel = "自动调度") {
  if (!selectEl) return;
  const prev = selectEl.value;
  if (!Array.isArray(efforts) || efforts.length === 0) {
    selectEl.innerHTML = '<option value="">' + esc(emptyLabel) + "</option>";
    selectEl.disabled = true;
    return;
  }
  selectEl.disabled = false;
  const chosen = efforts.includes(prev)
    ? prev
    : preferredEffort && efforts.includes(preferredEffort)
    ? preferredEffort
    : "";
  const opts = [
    '<option value=""' + (!chosen ? " selected" : "") + ">默认" + (preferredEffort ? " (" + preferredEffort + ")" : "") + "</option>",
  ];
  for (const ef of efforts) {
    const sel = chosen === ef ? " selected" : "";
    opts.push('<option value="' + esc(ef) + '"' + sel + ">" + esc(EFFORT_LABELS[ef] || ef) + "</option>");
  }
  selectEl.innerHTML = opts.join("");
}

const CLAUDE_DESKTOP_MODEL_ALIASES = {
  "claude-gm-4-carbon": "gemini-4-carbon[1m]",
  "claude-gm-4-neon": "gemini-4-neon[1m]",
  "claude-gm-4-hydrogen": "gemini-4-hydrogen[1m]",
  "claude-gm-4-argon": "gemini-4-argon[1m]",
  "claude-gm-3-8-flash": "gemini-3.8-flash[1m]",
  "claude-gk-4-7": "grok-4.7[1m]",
  "claude-oa-6-2-sol": "gpt-6.2-sol[1m]",
  "claude-oa-6-1-sol": "gpt-6.1-sol[1m]",
  "claude-oa-6-1-terra": "gpt-6.1-terra[1m]",
  "claude-oa-6-sol": "gpt-6-sol[1m]",
  "claude-oa-6-luna": "gpt-6-luna[1m]",
  "claude-oa-5-6-sol": "gpt-5.6-sol[1m]",
  "claude-oa-5-6-luna": "gpt-5.6-luna[1m]",
  "claude-cx-5-3": "gpt-5.3-codex[1m]",
};

function isConcreteSessionModel(m) {
  const s = String(m || "").trim();
  if (!s) return false;
  const low = s.toLowerCase();
  return low !== "default" && low !== "<synthetic>" && low !== "antigravity" && low !== "unknown" && low !== "none";
}

function resolveSessionModelDisplay(harness, rawModel, rawEffort, modelsCatalog = []) {
  const catalog = Array.isArray(modelsCatalog) ? modelsCatalog : [];
  let model = String(rawModel || "").trim();
  let effort = String(rawEffort || "").trim().toLowerCase();
  if (!isConcreteSessionModel(model)) {
    return { modelId: "", effort, customOption: false, displayLabel: "" };
  }
  if (harness === "antigravity") {
    const exact = catalog.find((m) => m.id === model);
    if (exact) {
      return { modelId: exact.id, effort, customOption: false, displayLabel: exact.rawLabel || exact.displayName || exact.id };
    }
    for (const m of catalog) {
      if (Array.isArray(m.efforts) && m.efforts.length && model.startsWith(m.id + "-")) {
        const suf = model.slice(m.id.length + 1).toLowerCase();
        if (m.efforts.includes(suf)) {
          return { modelId: m.id, effort: effort || suf, customOption: false, displayLabel: m.rawLabel || m.displayName || m.id };
        }
      }
    }
    const mSuffix = model.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/i);
    if (mSuffix) {
      const base = mSuffix[1];
      const suf = mSuffix[2].toLowerCase();
      const baseMatch = catalog.find((m) => m.id === base);
      if (baseMatch) {
        return { modelId: baseMatch.id, effort: effort || suf, customOption: false, displayLabel: baseMatch.rawLabel || baseMatch.displayName || baseMatch.id };
      }
    }
  } else if (harness === "claude") {
    let clean = model.replace(/^my-claude-/i, "");
    const no1m = clean.replace(/\[1m\]$/i, "");
    if (CLAUDE_DESKTOP_MODEL_ALIASES[no1m]) {
      clean = CLAUDE_DESKTOP_MODEL_ALIASES[no1m];
    }
    const exact = catalog.find((m) => m.id === clean);
    if (exact) {
      return { modelId: exact.id, effort, customOption: false, displayLabel: exact.displayName || exact.name || exact.id };
    }
    const with1m = catalog.find((m) => m.id === clean + "[1m]" || m.id === no1m + "[1m]");
    if (with1m) {
      return { modelId: with1m.id, effort, customOption: false, displayLabel: with1m.displayName || with1m.name || with1m.id };
    }
    model = clean;
  } else if (harness === "openclaw") {
    const exact = catalog.find((m) => m.id === model);
    if (exact) {
      return { modelId: exact.id, effort, customOption: false, displayLabel: exact.name || exact.shortId || exact.id };
    }
    if (!model.includes("/")) {
      const byShort = catalog.find((m) => m.shortId === model || String(m.id || "").endsWith("/" + model));
      if (byShort) {
        return { modelId: byShort.id, effort, customOption: false, displayLabel: byShort.name || byShort.shortId || byShort.id };
      }
    }
  } else {
    const exact = catalog.find((m) => m.id === model);
    if (exact) {
      return { modelId: exact.id, effort, customOption: false, displayLabel: exact.displayName || exact.name || exact.id };
    }
  }
  return { modelId: model, effort, customOption: true, displayLabel: model };
}

function renderCapabilityBar({ preserveSelection = false } = {}) {
  const h = state.selectedHarness;
  const bar = $("capabilityBar");
  if (!bar) return;
  const caps = state.capabilities || {};
  const permissionControl = getSessionPermissionControl(h);
  const permissionOptions = permissionControl
    ? renderSessionPermissionOptions(permissionControl, caps[h], "", esc)
    : "";
  const prevVals = {};
  if (preserveSelection && bar.children.length) {
    for (const sel of bar.querySelectorAll("select[id]")) {
      prevVals[sel.id] = sel.value;
    }
  }

  if (h === "codex") {
    const c = caps.codex || {};
    const models = c.models || state.models.codex || [];
    const defModelId = c.defaultModel || "gemini-4-carbon";
    const defEffort = c.defaultEffort || "ultra";
    const wsHtml = buildGroupedWorkspacesHtml(
      c.workspaces || state.workspaces || [],
      "codex_project",
      "ChatGPT.app 原生项目",
      (w, idx) => isDefaultWorkspace(w, idx)
    );
    const defCodexLabel = resolveFriendlyModelLabel(defModelId, models);
    const mOpts = [
      '<option value="">默认 (' + esc(defCodexLabel || defModelId) + ")</option>",
      ...models.map((m) => '<option value="' + esc(m.id) + '">' + esc(formatModelOptionLabel(m)) + "</option>"),
    ].join("");
    bar.innerHTML = `
      <div class="cap-field"><label>项目归属</label><select id="capCwd">${wsHtml}</select></div>
      <div class="cap-field"><label>模型</label><select id="capModel">${mOpts}</select></div>
      <div class="cap-field"><label>推理强度</label><select id="capEffort"></select></div>
      <div class="cap-field"><label>协作模式</label>
        <select id="capCollab">
          <option value="default">Default 直接推进</option>
          <option value="plan">Plan 原生规划</option>
        </select>
      </div>
      <div class="cap-field"><label>权限</label>
        <select id="capSandbox">
          ${permissionOptions}
        </select>
      </div>`;

    const syncCodexEffort = () => {
      const chosenId = $("capModel").value || defModelId;
      const mObj = models.find((m) => m.id === chosenId);
      const efforts = mObj?.efforts || [];
      populateEffortSelect($("capEffort"), efforts, mObj?.defaultEffort || defEffort);
    };
    $("capModel").addEventListener("change", syncCodexEffort);
    syncCodexEffort();
  } else if (h === "openclaw") {
    const c = caps.openclaw || {};
    const agents = c.agents || state.openclawAgents || [{ id: "main", name: "👻 Ghost 主助手 (main)", interactive: true }];
    const models = c.models || state.models.openclaw || [];
    const channels = c.channels || [{ id: "", name: "仅同步在 OpenClaw 面板" }];

    const interactiveAgents = agents.filter((a) => a.interactive !== false);
    const internalAgents = agents.filter((a) => a.interactive === false);
    const fmtAgent = (a) =>
      '<option value="' +
      esc(a.id) +
      '">' +
      esc(a.name || a.id) +
      (a.model ? " · " + esc(a.model.split("/").pop()) : "") +
      "</option>";
    const aHtml =
      '<optgroup label="主力交互 Agent (完整工具权限)">' +
      interactiveAgents.map(fmtAgent).join("") +
      "</optgroup>" +
      (internalAgents.length
        ? '<optgroup label="内部评分节点 (无工具权限)">' + internalAgents.map(fmtAgent).join("") + "</optgroup>"
        : "");

    const byProvider = new Map();
    for (const m of models) {
      const p = m.provider || "other";
      if (!byProvider.has(p)) byProvider.set(p, []);
      byProvider.get(p).push(m);
    }
    let mHtml = '<option value="">沿用所选 Agent 默认模型</option>';
    for (const [prov, list] of byProvider.entries()) {
      mHtml +=
        '<optgroup label="Provider: ' +
        esc(prov) +
        '">' +
        list.map((m) => '<option value="' + esc(m.id) + '">' + esc(formatModelOptionLabel(m)) + "</option>").join("") +
        "</optgroup>";
    }

    const chHtml = channels.map((ch) => '<option value="' + esc(ch.id) + '">' + esc(ch.name) + "</option>").join("");

    bar.innerHTML = `
      <div class="cap-field"><label>专职 Agent</label><select id="capAgent">${aHtml}</select></div>
      <div class="cap-field"><label>白名单模型</label><select id="capModel">${mHtml}</select></div>
      <div class="cap-field"><label>思考深度</label><select id="capThinking"></select></div>
      <div class="cap-field"><label>通道投递</label><select id="capDeliver">${chHtml}</select></div>
      <span class="cap-readonly" id="capOcWsBadge" title="OpenClaw 工作区由所选 Agent 专属绑定"></span>`;

    const syncOcControls = () => {
      const ag = agents.find((a) => a.id === $("capAgent").value) || agents[0];
      const wsShort = shortenHomePath(ag?.workspace || "~/.openclaw/workspace");
      $("capOcWsBadge").textContent = "绑定目录: " + wsShort;
      const effectiveModelId = $("capModel").value || ag?.model || c.defaultModel || "";
      const mObj = models.find((m) => m.id === effectiveModelId);
      const efforts = mObj?.efforts || ["off", "low", "medium", "high"];
      if (efforts.length === 1 && efforts[0] === "off") {
        $("capThinking").innerHTML = '<option value="off">非推理模型 (Off)</option>';
        $("capThinking").disabled = true;
      } else {
        populateEffortSelect($("capThinking"), efforts, ag?.thinkingDefault || "");
      }
    };
    $("capAgent").addEventListener("change", syncOcControls);
    $("capModel").addEventListener("change", syncOcControls);
    syncOcControls();
  } else if (h === "copilot") {
    const c = caps.copilot || {};
    const models = c.models || state.models.copilot || [];
    const defModel = c.defaultModel || "gpt-6.2-sol";
    const wsHtml = buildGroupedWorkspacesHtml(
      c.workspaces || [],
      "copilot_project",
      "Copilot 桌面端项目",
      (w) => w.path === "__general__"
    );
    const mHtml = models
      .map(
        (m) =>
          '<option value="' +
          esc(m.id) +
          '"' +
          (m.id === defModel ? " selected" : "") +
          ">" +
          esc(formatModelOptionLabel(m)) +
          "</option>"
      )
      .join("");
    const modes = c.modes || [
      { id: "standard", name: "Standard 标准代理" },
      { id: "fleet", name: "Fleet 多子代理并发" },
      { id: "plan", name: "Plan 交互规划" },
      { id: "autopilot", name: "Autopilot 自动规划落地" },
    ];
    const modeHtml = modes.map((md) => '<option value="' + esc(md.id) + '">' + esc(md.name) + "</option>").join("");

    bar.innerHTML = `
      <div class="cap-field"><label>会话归属</label><select id="capCwd">${wsHtml}</select></div>
      <div class="cap-field"><label>专属模型</label><select id="capModel">${mHtml}</select></div>
      <div class="cap-field"><label>推理档位</label><select id="capEffort"></select></div>
      <div class="cap-field"><label>执行引擎</label><select id="capCopilotMode">${modeHtml}</select></div>
      <div class="cap-field"><label>边界</label>
        <select id="capSandbox">
          ${permissionOptions}
        </select>
      </div>`;

    const syncCopilotEffort = () => {
      const chosenId = $("capModel").value;
      const mObj = models.find((m) => m.id === chosenId);
      populateEffortSelect($("capEffort"), mObj?.efforts || [], mObj?.defaultEffort || "", "由 Auto 自动决定");
    };
    $("capModel").addEventListener("change", syncCopilotEffort);
    syncCopilotEffort();
  } else if (h === "antigravity") {
    const c = caps.antigravity || {};
    const models = c.models || state.models.antigravity || [];
    const defModel = c.defaultModel || "gemini-pro-orchestrator-neon";
    const wsHtml = buildGroupedWorkspacesHtml(
      c.workspaces || state.workspaces || [],
      "agy_project",
      "Antigravity 已注册项目",
      (w, idx) => isDefaultWorkspace(w, idx)
    );

    const byGroup = new Map();
    for (const m of models) {
      const g = m.group || "Models";
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(m);
    }
    let mHtml = "";
    for (const [grp, list] of byGroup.entries()) {
      mHtml +=
        '<optgroup label="' +
        esc(grp) +
        '">' +
        list
          .map(
            (m) =>
              '<option value="' +
              esc(m.id) +
              '"' +
              (m.id === defModel ? " selected" : "") +
              ">" +
              esc(m.displayName || m.id) +
              "</option>"
          )
          .join("") +
        "</optgroup>";
    }

    const modes = c.modes || [
      { id: "cascade", name: "Cascade 标准模式" },
      { id: "swarm", name: "Swarm 蜂群协作 (/swarm)" },
    ];
    const modeHtml = modes.map((md) => '<option value="' + esc(md.id) + '">' + esc(md.name) + "</option>").join("");
    bar.innerHTML = `
      <div class="cap-field"><label>项目归属</label><select id="capCwd">${wsHtml}</select></div>
      <div class="cap-field"><label>专属模型与配额</label><select id="capModel">${mHtml}</select></div>
      <div class="cap-field"><label>思考档位</label><select id="capEffort"></select></div>
      <div class="cap-field"><label>协作模式</label><select id="capAgyMode">${modeHtml}</select></div>
      <div class="cap-field"><label>权限模式</label><select id="capAgyPermission">${permissionOptions}</select></div>`;

    const syncAgyEffort = () => {
      const chosenId = $("capModel").value;
      const mObj = models.find((m) => m.id === chosenId);
      populateEffortSelect($("capEffort"), mObj?.efforts || [], mObj?.defaultEffort || "", "Orchestrator 自动编排");
    };
    $("capModel").addEventListener("change", syncAgyEffort);
    syncAgyEffort();
  } else if (h === "muse") {
    const c = caps.muse || {};
    const defMode = c.defaultMode || "chat";
    const defCtx = c.defaultContextPreset || "none";
    const modes = c.modes || [
      { id: "chat", name: "Chat 深度联网研究" },
      { id: "artifact", name: "Artifact 交互式看板应用" },
      { id: "scheduled_dashboard", name: "Scheduled 自动更新看板空间" },
    ];
    const contextPresets = c.contextPresets || [
      { id: "none", name: "纯联网研究（不附带本地上下文）" },
      { id: "workspace_readme", name: "附带所选本地工程概览" },
      { id: "git_summary", name: "附带本地工程最近变更摘要" },
    ];
    const rawWs = c.workspaces?.length
      ? c.workspaces
      : state.workspaces?.length
      ? state.workspaces
      : caps.codex?.workspaces || [];
    const localFolders = rawWs.filter(
      (w) =>
        w &&
        w.path &&
        !["__none__", "__general__", "__outside__", "__projectless__"].includes(w.path) &&
        w.kind !== "cloud"
    );

    const modeHtml = modes
      .map(
        (md) =>
          '<option value="' +
          esc(md.id) +
          '"' +
          (md.id === defMode ? " selected" : "") +
          ">" +
          esc(md.name || md.label || md.id) +
          "</option>"
      )
      .join("");
    const ctxHtml = contextPresets
      .map(
        (cp) =>
          '<option value="' +
          esc(cp.id) +
          '"' +
          (cp.id === defCtx ? " selected" : "") +
          ">" +
          esc(cp.name || cp.label || cp.id) +
          "</option>"
      )
      .join("");

    bar.innerHTML = `
      <div class="cap-field"><label>任务形态</label><select id="capMuseMode">${modeHtml}</select></div>
      <div class="cap-field"><label>本地上下文</label><select id="capMuseContext">${ctxHtml}</select></div>
      <div class="cap-field"><label>参考目录</label><select id="capCwd"></select></div>
      <span class="cap-readonly" title="通过 BrowserOS neo / Muse 云端智能体空间执行并同步产物链接">云端: muse.ai</span>`;

    const syncMuseControls = () => {
      const ctxVal = $("capMuseContext").value;
      const cwdSel = $("capCwd");
      if (ctxVal === "workspace_readme" || ctxVal === "git_summary") {
        cwdSel.disabled = false;
        if (localFolders.length) {
          cwdSel.innerHTML = localFolders
            .map((w, idx) => {
              const isDef = isDefaultWorkspace(w, idx) ? " selected" : "";
              const shortened = w.path ? shortenHomePath(w.path) : "";
              const shortP = shortened && shortened !== w.name ? " (" + shortened + ")" : "";
              return '<option value="' + esc(w.path) + '"' + isDef + ">" + esc(w.name || shortened || w.path) + esc(shortP) + "</option>";
            })
            .join("");
        } else {
          const defWs = state.defaultWorkspace || "";
          const defLabel = defWs ? shortenHomePath(defWs) : "当前本地工作区";
          cwdSel.innerHTML = '<option value="' + esc(defWs) + '">' + esc(defLabel) + "</option>";
        }
      } else {
        cwdSel.innerHTML = '<option value="__none__" selected>云端空间 (muse.ai)</option>';
        cwdSel.disabled = true;
      }
    };
    $("capMuseContext").addEventListener("change", syncMuseControls);
    syncMuseControls();
  } else if (h === "claude") {
    const c = caps.claude || {};
    const models = c.models || state.models.claude || [];
    const defModel = c.defaultModel || models[0]?.id || "claude-sonnet-4-6";
    const defEffort = c.defaultEffort || "high";
    const rawWs = Array.isArray(c.workspaces) && c.workspaces.length
      ? c.workspaces
      : state.workspaces || [];
    const homeWs = rawWs.filter((w) => w.kind === "win_home");
    let wsHtml = "";
    if (homeWs.length) {
      const projWs = rawWs.filter((w) => w.kind !== "win_home");
      const fmtWinOpt = (w, idx, isHome) => {
        const sel = isHome && idx === 0 ? " selected" : "";
        const shortened = w.path ? shortenHomePath(w.path) : "";
        const suffix = !isHome && shortened ? " (" + shortened + ")" : "";
        return '<option value="' + esc(w.path) + '"' + sel + ">" + esc((isHome ? "🏠 " : "★ ") + (w.name || shortened || w.path) + suffix) + "</option>";
      };
      wsHtml += '<optgroup label="远端常用目录">' + homeWs.map((w, i) => fmtWinOpt(w, i, true)).join("") + "</optgroup>";
      if (projWs.length) {
        wsHtml += '<optgroup label="远端工程目录">' + projWs.map((w, i) => fmtWinOpt(w, i, false)).join("") + "</optgroup>";
      }
    } else {
      wsHtml = buildGroupedWorkspacesHtml(
        rawWs,
        "claude_project",
        "Claude Code 工作目录",
        (w, idx) => isDefaultWorkspace(w, idx)
      );
    }
    const defClaudeLabel = resolveFriendlyModelLabel(defModel, models);
    const mHtml = [
      '<option value="">默认' + (defClaudeLabel ? " (" + esc(defClaudeLabel) + ")" : "") + "</option>",
      ...models.map(
        (m) =>
          '<option value="' +
          esc(m.id) +
          '"' +
          (m.id === defModel ? " selected" : "") +
          ">" +
          esc(formatModelOptionLabel(m)) +
          "</option>"
      ),
    ].join("");
    const hostBadgeHtml = c.host
      ? `<span class="cap-readonly" title="直连远端 Claude Code 节点">主机: ${esc(c.host)}</span>`
      : `<span class="cap-readonly" title="直连本机 Claude Code CLI">本机: Claude CLI</span>`;
    bar.innerHTML = `
      <div class="cap-field"><label>${homeWs.length ? "远端目录" : "工作目录"}</label><select id="capCwd">${wsHtml}</select></div>
      <div class="cap-field"><label>模型</label><select id="capModel">${mHtml}</select></div>
      <div class="cap-field"><label>思考档位</label><select id="capEffort"></select></div>
      <div class="cap-field"><label>权限模式</label><select id="capClaudeMode">${permissionOptions}</select></div>
      ${hostBadgeHtml}`;

    const syncClaudeEffort = () => {
      const chosenId = $("capModel").value || defModel;
      const mObj = models.find((m) => m.id === chosenId);
      const efforts = mObj?.efforts || ["low", "medium", "high", "xhigh", "max"];
      populateEffortSelect($("capEffort"), efforts, mObj?.defaultEffort || defEffort);
    };
    $("capModel").addEventListener("change", syncClaudeEffort);
    syncClaudeEffort();
  } else if (h === "gemini") {
    const c = caps.gemini || {};
    const fallbackModels = [
      { id: "gemini-auto", displayName: "Gemini (自动/当前)" },
      { id: "gemini-fast", displayName: "Gemini 快速 (Fast)" },
      { id: "gemini-thinking", displayName: "Gemini 思考 (Thinking)" },
      { id: "gemini-pro", displayName: "Gemini Pro" },
    ];
    const models = Array.isArray(c.models) && c.models.length
      ? c.models
      : state.models.gemini?.length
      ? state.models.gemini
      : fallbackModels;
    const defModel = c.defaultModel || "gemini-auto";
    const mHtml = models
      .map(
        (m) =>
          '<option value="' +
          esc(m.id) +
          '"' +
          (m.id === defModel ? " selected" : "") +
          ">" +
          esc(m.displayName || m.name || m.id) +
          "</option>"
      )
      .join("");
    bar.innerHTML =
      '<div class="cap-field"><label>模式 / 模型</label><select id="capModel">' +
      mHtml +
      '</select></div>' +
      '<span class="cap-readonly" title="直连桌面 Gemini.app 或 Gemini CLI 实时双向同步，支持 Fast / Thinking / Pro">桌面: Gemini</span>';
  } else {
    const c = caps[h] || {};
    const models = Array.isArray(c.models) && c.models.length
      ? c.models
      : Array.isArray(state.models[h])
      ? state.models[h]
      : [];
    const defModel = c.defaultModel || models[0]?.id || "default";
    const defEffort = c.defaultEffort || "";
    const wsList = Array.isArray(c.workspaces) && c.workspaces.length ? c.workspaces : state.workspaces || [];
    const wsHtml = buildGroupedWorkspacesHtml(
      wsList,
      "project",
      "工作目录",
      (w, idx) => isDefaultWorkspace(w, idx)
    );
    const mHtml = models.length
      ? [
          '<option value="">默认 (' + esc(defModel) + ")</option>",
          ...models.map(
            (m) =>
              '<option value="' +
              esc(m.id) +
              '">' +
              esc(m.displayName || m.name || m.id) +
              "</option>"
          ),
        ].join("")
      : '<option value="">默认模型</option>';
    const hasEfforts = models.some((m) => Array.isArray(m?.efforts) && m.efforts.length > 0);
    const permFieldHtml = permissionControl
      ? `<div class="cap-field"><label>权限</label><select id="capSandbox">${permissionOptions}</select></div>`
      : "";
    const badgeLabel = String(h).startsWith("remote:")
      ? "远端节点直连"
      : h === "ollama"
      ? "本机: Ollama"
      : h === "demo"
      ? "演示沙盒"
      : getHarnessMeta(h).shortLabel;
    bar.innerHTML =
      `<div class="cap-field"><label>工作目录</label><select id="capCwd">${wsHtml}</select></div>` +
      `<div class="cap-field"><label>模型</label><select id="capModel">${mHtml}</select></div>` +
      (hasEfforts ? `<div class="cap-field"><label>推理强度</label><select id="capEffort"></select></div>` : "") +
      permFieldHtml +
      `<span class="cap-readonly">${esc(badgeLabel)}</span>`;
    if (hasEfforts) {
      const syncGenericEffort = () => {
        const chosenId = $("capModel")?.value || defModel;
        const mObj = models.find((m) => m.id === chosenId);
        populateEffortSelect($("capEffort"), mObj?.efforts || [], mObj?.defaultEffort || defEffort);
      };
      $("capModel")?.addEventListener("change", syncGenericEffort);
      syncGenericEffort();
    }
  }
  if (preserveSelection && Object.keys(prevVals).length) {
    const primaryIds = ["capAgent", "capMuseContext", "capModel"];
    for (const id of primaryIds) {
      const sel = $(id);
      if (sel && prevVals[id] !== undefined && Array.from(sel.options).some((o) => o.value === prevVals[id])) {
        sel.value = prevVals[id];
        sel.dispatchEvent(new Event("change"));
      }
    }
    for (const [id, val] of Object.entries(prevVals)) {
      if (primaryIds.includes(id)) continue;
      const sel = $(id);
      if (sel && !sel.disabled && Array.from(sel.options).some((o) => o.value === val)) {
        sel.value = val;
      }
    }
  }
  enhanceSelects(bar);
  if (h === "antigravity") renderAntigravityModelQuotaLabels();
}

function formatModelOptionLabel(m) {
  if (!m) return "";
  return String(m.displayName || m.name || m.label || m.shortId || m.id || "").trim();
}

function resolveFriendlyModelLabel(rawId, models = []) {
  const id = String(rawId || "").trim();
  if (!id) return "";
  const hit = Array.isArray(models) ? models.find((m) => m && m.id === id) : null;
  if (hit) return formatModelOptionLabel(hit);
  const has1M = /\[1m\]$/i.test(id);
  let core = id.replace(/\[1m\]$/i, "");
  let prefix = "";
  const slashIdx = core.indexOf("/");
  if (slashIdx > 0) {
    const prov = core.slice(0, slashIdx).toLowerCase();
    core = core.slice(slashIdx + 1);
    if (prov === "azure") prefix = "Azure · ";
    else if (prov === "gemini_app" || prov === "gemini-app") prefix = "Gemini App · ";
    else if (prov === "github-copilot") prefix = "Copilot · ";
    else if (prov === "ollama") prefix = "Ollama · ";
    else if (prov.startsWith("minimax")) prefix = "MiniMax · ";
    else if (prov === "gmi") prefix = "GMI · ";
  }
  core = core.replace(/^my-claude-/i, "").replace(/^gemini-app-/i, "");
  if (core.includes("/")) core = core.split("/").pop();
  if (core.includes(":")) core = core.split(":")[0];
  return prefix + core + (has1M ? " (1M)" : "");
}

function renderQuickStarters() {
  const el = $("quickStarters");
  if (!el) return;
  const starters = getHarnessMeta(state.selectedHarness)?.starters || [];
  el.innerHTML = starters
    .map((s) => '<button type="button" class="starter-chip" data-prompt="' + esc(s) + '">' + esc(s) + "</button>")
    .join("");
}

function getHarnessOnlineMap() {
  const gw = state.overview?.gateways || {};
  const probes = {
    codex: gw.codexAppServer,
    openclaw: gw.openclawGateway,
    copilot: gw.copilotApi,
    antigravity: gw.antigravityHub,
    muse: gw.museEngine || gw.muse,
    claude: gw.claudeWin || gw.claude,
    gemini: gw.geminiDesktop || gw.gemini,
  };
  const out = {};
  for (const [h, info] of Object.entries(probes)) {
    if (info) out[h] = info.online !== false && info.ok !== false;
  }
  for (const adapter of state.adapters || []) {
    if (adapter?.id && out[adapter.id] === undefined) {
      out[adapter.id] = adapter.available !== false;
    }
  }
  return out;
}

function getCopilotDesktopStatus() {
  const adapter = (state.adapters || []).find((item) => item?.id === "copilot");
  const gateway = state.overview?.gateways?.copilotApi;
  const online = typeof gateway?.desktopOnline === "boolean" ? gateway.desktopOnline
    : typeof adapter?.desktopOnline === "boolean" ? adapter.desktopOnline : null;
  const available = typeof gateway?.desktopAvailable === "boolean" ? gateway.desktopAvailable
    : typeof adapter?.desktopAvailable === "boolean" ? adapter.desktopAvailable : online !== null;
  return { available, online };
}

function renderProbeBadges() {
  const gw = state.overview?.gateways || {};
  const museProbe = gw.museEngine || gw.muse;
  const geminiProbe = gw.geminiDesktop || gw.gemini;
  const claudeProbe = gw.claudeWin || gw.claude;
  const copilotDesktop = getCopilotDesktopStatus();
  const copilotDesktopOffline = copilotDesktop.available && copilotDesktop.online === false;
  const map = [
    ["probe-codex", gw.codexAppServer, "本机在线"],
    ["probe-openclaw", gw.openclawGateway, "网关在线"],
    ["probe-copilot", gw.copilotApi, copilotDesktopOffline ? "桌面离线" : "本机在线"],
    ["probe-antigravity", gw.antigravityHub, "本机在线"],
    ["probe-muse", museProbe, "云端就绪"],
    ["probe-claude", claudeProbe, state.capabilities?.claude?.host ? "远端在线" : "在线"],
    ["probe-gemini", geminiProbe, "桌面在线"],
  ];
  let upCount = 0;
  const allSeven = [
    gw.codexAppServer,
    gw.openclawGateway,
    gw.copilotApi,
    gw.antigravityHub,
    museProbe,
    claudeProbe,
    geminiProbe,
    gw.browserosNeo,
  ];
  const presentProbes = allSeven.filter(Boolean);
  for (const item of presentProbes) {
    if (item?.online !== false && item?.ok !== false) upCount += 1;
  }
  const denom = presentProbes.length || allSeven.length;
  if ($("navHealthBadge") && presentProbes.length > 0) {
    $("navHealthBadge").textContent = upCount + "/" + denom;
  }

  for (const [elId, info, upText] of map) {
    const el = $(elId);
    if (!el || !info) continue;
    const online = info.online !== false && info.ok !== false;
    el.textContent = online ? upText : "离线";
    el.classList.toggle("down", !online || (elId === "probe-copilot" && copilotDesktopOffline));
  }
  for (const extraId of getExtraActiveHarnesses()) {
    const el = document.getElementById("probe-" + extraId);
    if (!el) continue;
    const adapter = (state.adapters || []).find((a) => a.id === extraId);
    const online = adapter ? adapter.available !== false : true;
    el.textContent = online ? (extraId.startsWith("remote:") ? "远端在线" : "在线") : "离线";
    el.classList.toggle("down", !online);
  }
  renderHarnessQuotas();
}

function updateCopilotDesktopOnline(online) {
  if (typeof online !== "boolean") return;
  const overview = state.overview || {};
  const gateways = overview.gateways || {};
  state.overview = {
    ...overview,
    gateways: { ...gateways, copilotApi: { ...gateways.copilotApi, desktopAvailable: true, desktopOnline: online } },
  };
  renderProbeBadges();
  if (state.activeView === "runtime") renderRuntimeView();
}

function renderHarnessQuotas() {
  const badges = state.subscriptions?.harnessBadges || null;
  const harnesses = ["codex", "openclaw", "copilot", "antigravity", "muse", "claude", "gemini", ...getExtraActiveHarnesses()];
  for (const h of harnesses) {
    const el = $("quota-" + h);
    if (!el) continue;
    const info = badges?.[h];
    if (!info || !info.text) {
      el.classList.remove("is-ready");
      el.innerHTML = "";
      continue;
    }
    const pct = info.pct != null && Number.isFinite(Number(info.pct)) ? Math.max(0, Math.min(100, Number(info.pct))) : null;
    const tone = info.tone || "muted";
    el.classList.add("is-ready");
    el.title = "点击顶部「运行与订阅」查看各端完整订阅与重置时间";
    el.innerHTML =
      '<div class="hc-quota-row">' +
      '<span class="hc-quota-txt ' + esc(tone) + '">' + esc(info.text) + "</span>" +
      "</div>" +
      (pct != null
        ? '<div class="hc-quota-track"><div class="hc-quota-fill ' +
          esc(tone) +
          '" style="width:' +
          pct +
          '%"></div></div>'
        : "");
  }
  renderAntigravityModelQuotaLabels();
}

function renderAntigravityModelQuotaLabels() {
  if (state.selectedHarness !== "antigravity") return;
  const select = $("capModel");
  if (!select) return;
  const models = state.capabilities?.antigravity?.models || state.models.antigravity || [];
  const agyCard = state.subscriptions?.items.find((item) => item.id === "antigravity_google");
  const modelQuotas = agyCard?.modelQuotas;
  const modelQuotaDetails = agyCard?.modelQuotaDetails || null;
  if (modelQuotas && updateAntigravityModelOptions(select.options, models, modelQuotas, modelQuotaDetails)) {
    syncSelectTrigger(select);
    if (activePickerSelect === select) renderActivePickerOptions?.();
  }
}

function formatAgyOptionQuotaLabel(pct, detail) {
  if (detail && (Number.isFinite(detail.weeklyPct) || Number.isFinite(detail.fiveHourPct) || Number.isFinite(detail.dailyPct))) {
    const parts = [];
    if (Number.isFinite(detail.weeklyPct)) parts.push("周" + detail.weeklyPct + "%");
    if (Number.isFinite(detail.dailyPct)) parts.push("日" + detail.dailyPct + "%");
    if (Number.isFinite(detail.fiveHourPct)) parts.push("5h" + detail.fiveHourPct + "%");
    if (parts.length) return " · " + parts.join("/");
  }
  return Number.isFinite(pct) ? " · " + pct + "% 配额" : "";
}

function updateAntigravityModelOptions(options, models, modelQuotas, modelQuotaDetails = null) {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  let changed = false;
  for (const option of options) {
    const model = modelsById.get(option.value);
    if (!model) continue;
    const pct = modelQuotas[model.id];
    const detail = modelQuotaDetails?.[model.id] || null;
    const name = model.rawLabel || model.id;
    const quotaLabel = formatAgyOptionQuotaLabel(pct, detail);
    const availabilityLabel = model.leavingSoon ? " · 即将下线" : "";
    const label = name + quotaLabel + availabilityLabel;
    if (option.textContent !== label) {
      option.textContent = label;
      changed = true;
    }
  }
  return changed;
}

function fmtCompactTok(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return "-";
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(Math.round(n));
}

function toneFromPct(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) return "";
  const n = Number(pct);
  if (n < 20) return "critical";
  if (n < 50) return "warn";
  return "ok";
}

function renderSubscriptionsSection() {
  const strip = $("subSummaryStrip");
  const grid = $("subCardsGrid");
  const updatedEl = $("subUpdatedLabel");
  if (!strip || !grid) return;

  const subs = state.subscriptions;
  if (!subs || !Array.isArray(subs.items)) {
    if (updatedEl) updatedEl.textContent = state.subscriptionsLoading ? "正在采集各端额度…" : "待加载";
    strip.innerHTML = "";
    grid.innerHTML = '<div class="sub-empty">正在读取 GitHub Copilot、Google AI Pro、ChatGPT/Codex 与各路由订阅配额…</div>';
    return;
  }

  if (updatedEl) {
    const ts = subs.checkedAt ? fmtTime(Date.parse(subs.checkedAt)) : "";
    updatedEl.textContent = subs.placeholder
      ? (subs.refreshing || state.subscriptionsLoading ? "正在采集各端额度…" : "待加载")
      : (ts ? "更新于 " + ts : "已更新") + (subs.cached ? " · 缓存" : " · 实时");
  }

  const s = subs.summary || {};
  const copilotItem = subs.items.find((i) => i.id === "copilot_enterprise");
  const agyItem = subs.items.find((i) => i.id === "antigravity_google");
  const codexItem = subs.items.find((i) => i.id === "codex_chatgpt");
  const azureItem = subs.items.find((i) => i.id === "azure_grant");
  const museItem = subs.items.find((i) => i.id === "muse_ai");
  const azureGrant = azureItem?.azureGrant || null;

  const kpis = [
    {
      k: "GitHub Copilot Enterprise",
      v: s.copilotRemainingPct != null ? "剩 " + s.copilotRemainingPct + "%" : copilotItem?.statusLabel || "-",
      cls: toneFromPct(s.copilotRemainingPct),
      s: copilotItem?.resetLabel || "Codex / OpenClaw / Copilot / Claude 共用",
    },
    {
      k: "Google AI Pro (反重力)",
      v:
        s.antigravityWeeklyMinPct != null && s.antigravityFiveHourMinPct != null
          ? "周" + s.antigravityWeeklyMinPct + "% · 5h" + s.antigravityFiveHourMinPct + "%"
          : s.antigravityMinPct != null
          ? (s.antigravityMinPct === 100 ? "满额 100%" : "最低 " + s.antigravityMinPct + "%")
          : agyItem?.statusLabel || "-",
      cls: toneFromPct(s.antigravityMinPct),
      s:
        (s.antigravityHasDailyWindow ? "周/日/5h 多窗口 · " : "周额度 + 5h 窗口（无日额度）· ") +
        (agyItem?.resetLabel || "按模型组重置"),
    },
    {
      k: "ChatGPT / Codex 账号",
      v: codexItem ? (codexItem.tier || "Codex") + (s.codexPrimaryRemainingPct != null ? " · " + s.codexPrimaryRemainingPct + "%" : "") : "-",
      cls: toneFromPct(s.codexPrimaryRemainingPct),
      s: codexItem?.resetLabel || "主力走 Copilot API 通道",
    },
    {
      k:
        (s.azureVmReserveUsd > 0 ? "Azure 模型可用赠金" : "Azure 赠金") +
        (s.azureMonthlyCreditUsd != null ? " ($" + Number(s.azureMonthlyCreditUsd).toFixed(0) + "/月)" : ""),
      v:
        s.azureRemainingUsd != null
          ? (s.azureStale ? "参考可用 $" : s.azureVmReserveUsd > 0 ? "可用 $" : "剩 $") + Number(s.azureRemainingUsd).toFixed(2)
          : azureItem?.statusLabel || "-",
      cls: s.azureStale ? "warn" : toneFromPct(s.azureRemainingPct),
      s:
        s.azureVmReserveUsd > 0 && s.azureGrossRemainingUsd != null
          ? (s.azureUnbilledAiEstUsd > 0
              ? "账面可用 $" +
                Number(s.azureBilledAvailableUsd ?? 0).toFixed(2) +
                " · 总剩 $" +
                Number(s.azureGrossRemainingUsd).toFixed(2) +
                " · VM待留 $" +
                Number(s.azureVmRemainingReserveUsd ?? 0).toFixed(2)
              : "总剩 $" +
                Number(s.azureGrossRemainingUsd).toFixed(2) +
                " · VM待留 $" +
                Number(s.azureVmRemainingReserveUsd ?? 0).toFixed(2) +
                (azureGrant?.latestUsageDate ? " · 至 " + azureGrant.latestUsageDate : ""))
          : s.azureUsedUsd != null
          ? "本期已入账 $" +
            Number(s.azureUsedUsd).toFixed(2) +
            (s.azureResetLabel ? " · " + s.azureResetLabel : azureGrant?.latestUsageDate ? " · 至 " + azureGrant.latestUsageDate : "")
          : azureItem?.resetLabel || "Visual Studio Enterprise",
    },
    {
      k: "近 24h / 本月网关消耗",
      v: s.gatewayMonthCostUsd != null ? "$" + Number(s.gatewayMonthCostUsd).toFixed(2) : fmtCompactTok(s.gatewayMonthRequests) + " 次",
      cls: "",
      s:
        "24h " +
        fmtCompactTok(s.gateway24hRequests) +
        " 次 (" +
        fmtCompactTok(s.gateway24hTokens) +
        " tok" +
        (s.gateway24hCostUsd != null ? " · ~$" + Number(s.gateway24hCostUsd).toFixed(2) : "") +
        ")",
    },
    {
      k: "Muse (muse.ai)",
      v: s.museRemainingPct != null ? "剩 " + s.museRemainingPct + "%" : museItem?.statusLabel || "-",
      cls: s.museRemainingPct != null ? toneFromPct(s.museRemainingPct) : "",
      s:
        (s.museTierLabel ? s.museTierLabel + " · " : "") +
        (s.museResetLabel || s.museExtraLabel || museItem?.note || "BrowserOS neo"),
    },
  ];

  strip.innerHTML = kpis
    .map(
      (k) =>
        '<div class="sub-kpi">' +
        '<div class="sub-kpi-k"><span>' + esc(k.k) + "</span></div>" +
        '<div class="sub-kpi-v ' + esc(k.cls) + '">' + esc(k.v) + "</div>" +
        '<div class="sub-kpi-s">' + esc(k.s) + "</div>" +
        "</div>"
    )
    .join("");

  grid.innerHTML = subs.items
    .map((item) => {
      const statusCls = item.status || "info";
      const sharedHtml =
        Array.isArray(item.sharedBy) && item.sharedBy.length
          ? '<div class="sub-shared-row"><span>适用端：</span>' +
            item.sharedBy.map((u) => '<span class="sub-shared-chip">' + esc(u) + "</span>").join("") +
            "</div>"
          : "";

      const barsHtml =
        Array.isArray(item.bars) && item.bars.length
          ? '<div class="sub-bars">' +
            item.bars
              .map((b) => {
                const isUnlim = Boolean(b.unlimited);
                const pct = !isUnlim && b.remainingPct != null ? Math.max(0, Math.min(100, Number(b.remainingPct))) : null;
                const tone = isUnlim ? "ok" : toneFromPct(pct);
                const fillCls = isUnlim ? "unlimited" : tone;
                const valText = isUnlim ? "无限" : pct != null ? pct + "%" : "-";
                return (
                  '<div class="sub-bar-item">' +
                  '<div class="sub-bar-top">' +
                  '<span class="sub-bar-label">' + esc(b.label) + "</span>" +
                  '<span class="sub-bar-val ' + esc(tone) + '">' + esc(valText) + "</span>" +
                  "</div>" +
                  '<div class="sub-bar-track"><div class="sub-bar-fill ' +
                  esc(fillCls) +
                  '" style="width:' +
                  (isUnlim ? 100 : pct ?? 0) +
                  '%"></div></div>' +
                  '<div class="sub-bar-meta">' +
                  "<span>" + esc(b.detail || "") + "</span>" +
                  (b.subtext ? "<span>" + esc(b.subtext) + "</span>" : "") +
                  "</div>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : "";

      const metricsHtml =
        Array.isArray(item.metrics) && item.metrics.length
          ? '<div class="sub-metrics">' +
            item.metrics
              .map(
                (m) =>
                  '<div class="sub-metric">' +
                  '<div class="sub-metric-k">' + esc(m.label) + "</div>" +
                  '<div class="sub-metric-v" title="' + esc(m.value) + '">' + esc(m.value) + "</div>" +
                  (m.sub ? '<div class="sub-metric-s">' + esc(m.sub) + "</div>" : "") +
                  "</div>"
              )
              .join("") +
            "</div>"
          : "";

      const bdHtml =
        Array.isArray(item.breakdown) && item.breakdown.length
          ? '<div class="sub-breakdown">' +
            (item.breakdownTitle ? '<div class="sub-breakdown-title">' + esc(item.breakdownTitle) + "</div>" : "") +
            item.breakdown
              .map(
                (r) =>
                  '<div class="sub-bd-row">' +
                  '<span class="sub-bd-name" title="' + esc(r.label) + '">' + esc(r.label) + "</span>" +
                  '<span class="sub-bd-right">' +
                  '<span class="sub-bd-val ' + esc(r.tone || "muted") + '">' + esc(r.value) + "</span>" +
                  (r.sub ? '<span class="sub-bd-sub">' + esc(r.sub) + "</span>" : "") +
                  "</span>" +
                  "</div>"
              )
              .join("") +
            "</div>"
          : "";

      return (
        '<article class="sub-card" data-sub-id="' + esc(item.id) + '" data-accent="' + esc(item.accent || "codex") + '">' +
        '<div class="sub-card-head">' +
        '<div class="sub-card-title-wrap">' +
        '<div class="sub-card-title"><span>' + esc(item.name) + '</span><span class="sub-tier-pill">' + esc(item.tier || "") + "</span></div>" +
        (item.account ? '<div class="sub-card-account">' + esc(item.account) + "</div>" : "") +
        "</div>" +
        '<span class="sub-status-pill ' + esc(statusCls) + '">' + esc(item.statusLabel || "") + "</span>" +
        "</div>" +
        sharedHtml +
        barsHtml +
        metricsHtml +
        bdHtml +
        '<div class="sub-card-foot">' +
        (item.note ? "<span>" + esc(item.note) + "</span>" : "") +
        (item.source ? '<span class="sub-source">来源：' + esc(item.source) + "</span>" : "") +
        "</div>" +
        "</article>"
      );
    })
    .join("");
}

function shouldApplySubscriptionSnapshot(current, data) {
  if (!Array.isArray(data?.items)) return false;
  if (current && Boolean(current.placeholder) !== Boolean(data.placeholder)) {
    return !data.placeholder;
  }
  const currentAt = Date.parse(current?.checkedAt);
  const nextAt = Date.parse(data.checkedAt);
  if (Number.isFinite(currentAt)) {
    if (!Number.isFinite(nextAt) || nextAt < currentAt) return false;
    if (nextAt === currentAt && data.cached && !current.cached) return false;
  }
  return true;
}

function updateSubscriptions(data) {
  if (!shouldApplySubscriptionSnapshot(state.subscriptions, data)) return false;
  state.subscriptions = data;
  return true;
}

async function ensureSubscriptionsLoaded({ force = false, silent = false } = {}) {
  if (state.subscriptionsLoading && !force) return state.subscriptions;
  if (!force && !state.subscriptions?.placeholder && state.subscriptions?.checkedAt) {
    const age = Date.now() - Date.parse(state.subscriptions.checkedAt);
    if (Number.isFinite(age) && age < SUBSCRIPTIONS_FRESH_MS) return state.subscriptions;
  }
  const requestId = ++subscriptionsRequestId;
  state.subscriptionsLoading = true;
  const btn = $("btnRefreshSubs");
  if (btn && force) {
    btn.disabled = true;
    btn.textContent = "刷新中…";
  }
  if (state.activeView === "runtime" && !state.subscriptions) renderSubscriptionsSection();
  try {
    const data = await api("/api/subscriptions" + (force ? "?fresh=1" : ""));
    if (requestId !== subscriptionsRequestId || !Array.isArray(data?.items)) return null;
    if (updateSubscriptions(data)) {
      renderHarnessQuotas();
      if (state.activeView === "runtime") renderSubscriptionsSection();
    }
    return state.subscriptions;
  } catch (err) {
    if (!silent && err.message !== "AUTH_REQUIRED") {
      toast("订阅额度刷新失败：" + err.message);
    }
    return null;
  } finally {
    if (requestId === subscriptionsRequestId) {
      state.subscriptionsLoading = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = "刷新额度";
      }
    }
  }
}

function getPendingInteractionsForSession(harness, sessionId) {
  if (!harness || !sessionId) return [];
  const sid = String(sessionId);
  return (state.pendingInteractions || [])
    .filter((it) => it && it.harness === harness && String(it.sessionId || "") === sid)
    .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
}

function isSessionWaitingInput(s) {
  if (!s) return false;
  if (s.status === "waiting_input" || s.waitingInput) return true;
  if (Number(s.pendingInteractionCount || 0) > 0) return true;
  return getPendingInteractionsForSession(s.harness, s.id).length > 0;
}

function isSessionBlockingForInput(s) {
  return s?.status === "waiting_input" || Boolean(s?.waitingInput) ||
    getPendingInteractionsForSession(s?.harness, s?.id).some((item) => item.isBlocking);
}

function getPendingCountForSession(s) {
  if (!s) return 0;
  const liveCount = getPendingInteractionsForSession(s.harness, s.id).length;
  const metaCount = Number(s.pendingInteractionCount || 0);
  return Math.max(liveCount, metaCount, s.status === "waiting_input" || s.waitingInput ? 1 : 0);
}

function isSessionRunning(s) {
  if (!s) return false;
  const liveSt = state.liveStream.get(s.harness + ":" + s.id)?.status;
  return s.status === "running" || liveSt === "running" || isSessionBlockingForInput(s);
}

let lastRenderedRailHtml = "";
let renderedChatState = { sessionKey: "", rows: [], hasUnseenUpdates: false };
let lastInteractionDockSig = "";
let pendingInteractionRefresh = null;

function normalizeInteraction(raw) {
  if (!raw || typeof raw !== "object") return null;
  const requestId = String(raw.requestId || raw.id || "").trim();
  const harness = String(raw.harness || "").trim();
  const sessionId = String(raw.sessionId || raw.threadId || "").trim();
  if (!requestId || !harness || !sessionId) return null;
  return {
    requestId,
    rawRequestId: raw.rawRequestId,
    harness,
    sessionId,
    runId: raw.runId ? String(raw.runId) : "",
    turnId: raw.turnId ? String(raw.turnId) : "",
    method: raw.method ? String(raw.method) : "",
    kind: String(raw.kind || "user_input"),
    title: String(raw.title || ""),
    message: String(raw.message || ""),
    questions: Array.isArray(raw.questions) ? raw.questions : [],
    schema: raw.schema && typeof raw.schema === "object" ? raw.schema : null,
    actions: Array.isArray(raw.actions) ? raw.actions : [],
    details: raw.details && typeof raw.details === "object" ? raw.details : {},
    isBlocking: raw.isBlocking !== false,
    source: raw.source ? String(raw.source) : "hub",
    createdAtMs: Number(raw.createdAtMs || Date.now()),
  };
}

function pruneStaleInteractionDrafts() {
  const activeIds = new Set((state.pendingInteractions || []).map((it) => it.requestId));
  for (const key of Array.from(state.interactionDrafts.keys())) {
    if (!activeIds.has(key)) state.interactionDrafts.delete(key);
  }
  for (const key of Array.from(state.interactionSubmitting.values())) {
    if (!activeIds.has(key)) state.interactionSubmitting.delete(key);
  }
}

function syncSessionWaitingMetadata(harness, sessionId) {
  if (!harness || !sessionId) return;
  const list = getPendingInteractionsForSession(harness, sessionId);
  const count = list.length;
  const isBlocking = list.some((item) => item.isBlocking);
  const applyTo = (sess) => {
    if (!sess) return;
    sess.waitingInput = isBlocking;
    sess.pendingInteractionCount = count;
    if (isBlocking) {
      sess.status = "waiting_input";
    } else if (sess.status === "waiting_input") {
      const liveSt = state.liveStream.get(harness + ":" + sessionId)?.status;
      sess.status = liveSt === "running" ? "running" : "idle";
    }
  };
  for (const s of state.sessions || []) {
    if (s.harness === harness && String(s.id) === String(sessionId)) applyTo(s);
  }
  if (
    state.activeSession?.harness === harness &&
    String(state.activeSession?.id) === String(sessionId) &&
    state.chatDetail?.session
  ) {
    applyTo(state.chatDetail.session);
  }
}

function replaceAllPendingInteractions(list) {
  const affected = new Map(state.pendingInteractions.map((item) => [item.harness + ":" + item.sessionId, item]));
  const map = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const norm = normalizeInteraction(item);
    if (norm) {
      map.set(norm.requestId, norm);
      affected.set(norm.harness + ":" + norm.sessionId, norm);
    }
  }
  state.pendingInteractions = Array.from(map.values()).sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  state.interactionRevision += 1;
  pruneStaleInteractionDrafts();
  for (const item of affected.values()) syncSessionWaitingMetadata(item.harness, item.sessionId);
}

function applyInteractionSnapshot(list, seq, { reset = false } = {}) {
  if (!Array.isArray(list)) return;
  const watermark = Number(seq) || 0;
  if (!reset && watermark && watermark < state.interactionSnapshotSeq) return;
  if (reset || watermark) state.interactionSnapshotSeq = watermark;
  replaceAllPendingInteractions(list);
}

function isCoveredInteractionEvent(seq) {
  const cursor = Number(seq) || 0;
  return cursor > 0 && cursor <= state.interactionSnapshotSeq;
}

function refreshPendingInteractions() {
  if (pendingInteractionRefresh) return pendingInteractionRefresh;
  const revision = state.interactionRevision;
  const task = api("/api/interactions").then((data) => {
    if (revision !== state.interactionRevision) return;
    applyInteractionSnapshot(data.interactions, data.pendingInteractionsSeq);
    renderSessionRail();
    renderGlobalInteractionBanner();
    refreshActivityUi();
    if (state.activeSession && state.chatDetail) renderActiveChat({ scrollToBottom: false });
    else renderInteractionDock();
  }).catch(() => {}).finally(() => {
    if (pendingInteractionRefresh === task) pendingInteractionRefresh = null;
  });
  pendingInteractionRefresh = task;
  return task;
}

function replaceSessionPendingInteractions(harness, sessionId, list) {
  if (!harness || !sessionId) return;
  const sid = String(sessionId);
  const kept = (state.pendingInteractions || []).filter(
    (it) => !(it.harness === harness && String(it.sessionId) === sid)
  );
  const seen = new Set(kept.map((it) => it.requestId));
  for (const item of Array.isArray(list) ? list : []) {
    const norm = normalizeInteraction(item);
    if (norm && norm.harness === harness && norm.sessionId === sid && !seen.has(norm.requestId)) {
      seen.add(norm.requestId);
      kept.push(norm);
    }
  }
  state.pendingInteractions = kept.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  state.interactionRevision += 1;
  pruneStaleInteractionDrafts();
  syncSessionWaitingMetadata(harness, sid);
}

function reconcileSessionInteractions(harness, sessionId, detail, revision) {
  if (!Array.isArray(detail.pendingInteractions)) return;
  if (revision === state.interactionRevision) {
    replaceSessionPendingInteractions(harness, sessionId, detail.pendingInteractions);
  } else if (detail.pendingInteractions.length || getPendingInteractionsForSession(harness, sessionId).length) {
    // The returned summary can predate an SSE request or resolution too.
    syncSessionWaitingMetadata(harness, sessionId);
  }
}

function upsertPendingInteraction(raw) {
  const norm = normalizeInteraction(raw);
  if (!norm) return false;
  state.interactionRevision += 1;
  const idx = state.pendingInteractions.findIndex((it) => it.requestId === norm.requestId);
  if (idx >= 0) {
    const previous = state.pendingInteractions[idx];
    state.pendingInteractions[idx] = norm;
    if (previous.harness !== norm.harness || previous.sessionId !== norm.sessionId) {
      syncSessionWaitingMetadata(previous.harness, previous.sessionId);
    }
    syncSessionWaitingMetadata(norm.harness, norm.sessionId);
    return false;
  }
  state.pendingInteractions.push(norm);
  state.pendingInteractions.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  syncSessionWaitingMetadata(norm.harness, norm.sessionId);
  return true;
}

function removePendingInteraction(requestId, fallbackHarness = "", fallbackSessionId = "") {
  const reqId = String(requestId || "").trim();
  if (!reqId) return;
  state.interactionRevision += 1;
  const existing = state.pendingInteractions.find((it) => it.requestId === reqId);
  state.pendingInteractions = state.pendingInteractions.filter((it) => it.requestId !== reqId);
  state.interactionDrafts.delete(reqId);
  state.interactionSubmitting.delete(reqId);
  const h = existing?.harness || fallbackHarness;
  const sid = existing?.sessionId || fallbackSessionId;
  if (h && sid) syncSessionWaitingMetadata(h, sid);
}

function getElicitationChoiceSpec(property) {
  if (!property || typeof property !== "object") return { choices: [], isMulti: false };
  const extractScalar = (prop) => {
    if (!prop || typeof prop !== "object") return [];
    if (Array.isArray(prop.enum)) {
      return prop.enum.map((value, index) => ({
        value,
        label: String(prop.enumNames?.[index] ?? value),
      }));
    }
    const union = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.anyOf) ? prop.anyOf : null;
    if (union) {
      return union
        .filter((entry) => entry && Object.hasOwn(entry, "const"))
        .map((entry) => ({ value: entry.const, label: String(entry.title ?? entry.label ?? entry.const) }));
    }
    return [];
  };
  if (property.type === "array" && property.items && typeof property.items === "object") {
    const itemChoices = extractScalar(property.items);
    if (itemChoices.length) return { choices: itemChoices, isMulti: true };
  }
  return { choices: extractScalar(property), isMulti: false };
}

function getElicitationChoices(property) {
  return getElicitationChoiceSpec(property).choices;
}

function normalizeQuestionOptionClient(opt) {
  if (typeof opt === "string") {
    return { label: opt, value: opt, description: "" };
  }
  const label = String(opt?.label ?? opt?.title ?? opt?.text ?? opt?.value ?? "");
  const value = typeof opt?.value === "string" && opt.value
    ? opt.value
    : String(opt?.value ?? opt?.label ?? opt?.title ?? opt?.text ?? "");
  return {
    label,
    value,
    description: String(opt?.description || ""),
  };
}

function getNormalizedQuestions(interaction) {
  const rawQs = Array.isArray(interaction?.questions) ? interaction.questions : [];
  if (rawQs.length > 0) {
    return rawQs.map((q, idx) => ({
      id: String(q.id || "q_" + idx),
      header: String(q.header || ""),
      question: String(q.question || q.prompt || q.message || q.title || ""),
      options: Array.isArray(q.options)
        ? q.options.map(normalizeQuestionOptionClient).filter((o) => o.label)
        : Array.isArray(q.choices)
        ? q.choices.map(normalizeQuestionOptionClient).filter((o) => o.label)
        : [],
      allowFreeform: q.allowFreeform === undefined ? q.isOther !== false : q.allowFreeform !== false,
      isSecret: Boolean(q.isSecret),
      multiSelect: q.multiSelect === true || q.isMultiSelect === true,
      allowEmpty: q.allowEmpty === true,
    }));
  }
  const topOpts = Array.isArray(interaction?.options)
    ? interaction.options.map(normalizeQuestionOptionClient).filter((o) => o.label)
    : [];
  return [
    {
      id: "answer",
      header: interaction?.title || "问题",
      question: interaction?.message || interaction?.prompt || "请输入你的回复",
      options: topOpts,
      allowFreeform: true,
      isSecret: false,
      multiSelect: interaction?.multiSelect === true || interaction?.isMultiSelect === true,
      allowEmpty: interaction?.allowEmpty === true,
    },
  ];
}

function selectedInteractionOptions(question, answer) {
  const selected = question.multiSelect ? answer?.selectedOptions || [] : [answer?.selectedOption];
  return selected.filter((value) => question.options.some((option) => option.value === value));
}

function getOrInitInteractionDraft(interaction) {
  const reqId = interaction.requestId;
  const previous = state.interactionDrafts.get(reqId);
  if (previous?.kind === interaction.kind) {
    return previous;
  }
  let draft;
  if (interaction.kind === "user_input") {
    const answers = Object.create(null);
    for (const q of getNormalizedQuestions(interaction)) {
      answers[q.id] = {
        selectedOption: null,
        selectedOptions: [],
        customText: "",
        mode: q.options.length > 0 ? "option" : "custom",
      };
    }
    draft = { kind: "user_input", answers };
  } else if (interaction.kind === "form_elicitation") {
    const fields = Object.create(null);
    const props = interaction.schema?.properties || {};
    for (const [k, prop] of Object.entries(props)) {
      if (!prop || typeof prop !== "object") continue;
      const { choices, isMulti } = getElicitationChoiceSpec(prop);
      if (isMulti) {
        fields[k] = Array.isArray(prop.default)
          ? prop.default.filter((v) => choices.some((c) => Object.is(c.value, v)))
          : [];
      } else if (prop.default !== undefined) {
        fields[k] = prop.default;
      } else if (choices.length) {
        fields[k] = choices[0].value;
      } else if (prop.type === "boolean") {
        fields[k] = false;
      } else {
        fields[k] = "";
      }
    }
    draft = { kind: "form_elicitation", fields };
  } else {
    draft = { kind: interaction.kind, feedback: "" };
  }
  state.interactionDrafts.set(reqId, draft);
  return draft;
}

function summarizeInteractionPrompt(interaction) {
  if (!interaction) return "等待你回复";
  if (interaction.kind === "user_input") {
    const qs = getNormalizedQuestions(interaction);
    const first = qs[0];
    if (first?.question) return toPlainSummary(first.question, 72);
  }
  if (interaction.message) return toPlainSummary(interaction.message, 72);
  if (interaction.title) return toPlainSummary(interaction.title, 72);
  return "等待你回复";
}

function formatApprovalDetails(details) {
  if (!details || typeof details !== "object") return "";
  const lines = [];
  if (details.command) {
    const cmd = Array.isArray(details.command) ? details.command.join(" ") : String(details.command);
    lines.push("$ " + cmd);
  }
  if (details.cwd) lines.push("目录: " + String(details.cwd));
  if (details.serverName) lines.push("MCP 服务: " + String(details.serverName));
  if (details.reason) lines.push("原因: " + String(details.reason));
  if (Array.isArray(details.files) && details.files.length) {
    lines.push("涉及文件:\n" + details.files.map((f) => "  • " + String(f)).join("\n"));
  }
  if (details.grantRoot) lines.push("目录授权: " + String(details.grantRoot));
  if (details.patch && typeof details.patch === "string") {
    lines.push(details.patch);
  }
  if (details.permissions && typeof details.permissions === "object") {
    try {
      lines.push("申请权限:\n" + JSON.stringify(details.permissions, null, 2));
    } catch {}
  }
  if (!lines.length) {
    const keys = Object.keys(details).filter((k) => k !== "url");
    if (keys.length) {
      try {
        return JSON.stringify(details, null, 2);
      } catch {}
    }
  }
  return lines.join("\n").trim();
}

function renderGlobalInteractionBanner() {
  const el = $("globalInteractionBanner");
  if (!el) return;
  const activeKey = state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "";
  const others = (state.pendingInteractions || []).filter((it) => {
    const k = it.harness + ":" + it.sessionId;
    if (state.activeView !== "launchpad") return true;
    return !activeKey || k !== activeKey;
  });
  if (!others.length) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  const first = others[0];
  const hLabel = getHarnessMeta(first.harness).shortLabel || first.harness;
  const matchedSess = (state.sessions || []).find(
    (s) => s.harness === first.harness && String(s.id) === String(first.sessionId)
  );
  const sessTitle = toPlainSummary(matchedSess?.title || matchedSess?.preview || first.sessionId.slice(0, 12), 42);
  const extraText = others.length > 1 ? "（共 " + others.length + " 个待回答）" : "";
  const promptPreview = summarizeInteractionPrompt(first);
  el.classList.remove("hidden");
  el.innerHTML =
    '<div class="gib-main">' +
    '<span class="gib-dot"></span>' +
    '<span class="gib-badge">' +
    esc(hLabel) +
    "</span>" +
    '<span class="gib-text"><strong>' +
    esc(sessTitle) +
    "</strong> 正在等你回答" +
    esc(extraText) +
    "：" +
    esc(promptPreview) +
    "</span>" +
    "</div>" +
    '<button type="button" class="gib-jump-btn" data-jump-harness="' +
    esc(first.harness) +
    '" data-jump-session="' +
    esc(first.sessionId) +
    '">立即前往回答 →</button>';
}

function buildInteractionCardHtml(interaction, totalCount, isSubmitting) {
  const draft = getOrInitInteractionDraft(interaction);
  const reqId = interaction.requestId;
  const hLabel = getHarnessMeta(interaction.harness).shortLabel || interaction.harness;
  const kindMeta = {
    user_input: { icon: "💬", defaultTitle: "需要你回答问题", badge: "等待回答" },
    form_elicitation: { icon: "📝", defaultTitle: "需要填写确认表单", badge: "等待填写" },
    approval: { icon: "🛡️", defaultTitle: "需要执行审批", badge: "等待审批" },
    exit_plan_mode: { icon: "🗺️", defaultTitle: "确认规划方案", badge: "规划确认" },
  }[interaction.kind] || { icon: "💬", defaultTitle: "等待你的回复", badge: "待回复" };

  const cardTitle = interaction.title || kindMeta.defaultTitle;
  const queueBadge = totalCount > 1 ? '<span class="iq-queue-pill">待处理 1 / ' + totalCount + "</span>" : "";
  const srcBadge =
    interaction.source === "observer"
      ? '<span class="iq-src-pill" title="来自引擎原生会话">原生同步</span>'
      : "";
  const disabledAttr = isSubmitting ? " disabled" : "";

  let bodyHtml = "";
  let footerHtml = "";

  if (interaction.kind === "user_input") {
    const questions = getNormalizedQuestions(interaction);
    const qBlocks = questions
      .map((q, qIdx) => {
        const qState = draft.answers[q.id] || { selectedOption: null, customText: "", mode: "option" };
        const selected = selectedInteractionOptions(q, qState);
        const numPrefix = questions.length > 1 ? '<span class="iq-q-num">' + (qIdx + 1) + "/" + questions.length + "</span>" : "";
        const headerPill = q.header ? '<span class="iq-q-header">' + esc(q.header) + "</span>" : "";
        const optionsHtml = q.options.length
          ? '<div class="iq-options">' +
            q.options
              .map((opt) => {
                const isSelected = qState.mode === "option" && selected.includes(opt.value);
                const isRec = /\(recommended\)|（推荐）/i.test(opt.label);
                const cleanLabel = opt.label.replace(/\s*\(recommended\)\s*/i, "").replace(/\s*（推荐）\s*/, "").trim() || opt.label;
                return (
                  '<button type="button" class="iq-option' +
                  (isSelected ? " is-selected" : "") +
                  '" data-iq-select-opt="1" data-req-id="' +
                  esc(reqId) +
                  '" data-qid="' +
                  esc(q.id) +
                  '" data-opt-value="' +
                  esc(opt.value) +
                  '"' +
                  ' aria-pressed="' + String(isSelected) + '"' +
                  disabledAttr +
                  ">" +
                  '<span class="iq-radio" aria-hidden="true"></span>' +
                  '<span class="iq-opt-copy">' +
                  '<span class="iq-opt-label">' +
                  esc(cleanLabel) +
                  (isRec ? '<span class="iq-rec-pill">推荐</span>' : "") +
                  "</span>" +
                  (opt.description ? '<span class="iq-opt-desc">' + esc(opt.description) + "</span>" : "") +
                  "</span>" +
                  "</button>"
                );
              })
              .join("") +
            "</div>"
          : "";
        const showFreeform = q.options.length === 0 || q.allowFreeform;
        const inputType = q.isSecret ? "password" : "text";
        const placeholder = q.options.length
          ? q.isSecret
            ? "或输入自定义敏感内容…"
            : "或输入其他 / 补充回答（可选）…"
          : q.isSecret
          ? "请输入敏感内容…"
          : "请输入你的回答…";
        const freeformHtml = showFreeform
          ? '<div class="iq-freeform-wrap">' +
            '<input type="' +
            inputType +
            '" class="iq-input' +
            (qState.mode === "custom" && qState.customText ? " is-active" : "") +
            '" data-iq-custom="1" data-req-id="' +
            esc(reqId) +
            '" data-qid="' +
            esc(q.id) +
            '" value="' +
            esc(qState.customText || "") +
            '" placeholder="' +
            esc(placeholder) +
            '" autocomplete="off"' +
            disabledAttr +
            " />" +
            "</div>"
          : "";
        return (
          '<div class="iq-question" data-iq-qwrap="' +
          esc(q.id) +
          '">' +
          '<div class="iq-q-top">' +
          numPrefix +
          headerPill +
          '<div class="iq-q-text">' +
          esc(q.question) +
          "</div>" +
          "</div>" +
          optionsHtml +
          freeformHtml +
          "</div>"
        );
      })
      .join("");
    const introMsg =
      interaction.message &&
      !questions.some((q) => q.question === interaction.message) &&
      interaction.message.trim() !== questions.map((q) => q.question).filter(Boolean).join("\n").trim()
        ? '<div class="iq-message">' + esc(interaction.message) + "</div>"
        : "";
    bodyHtml = introMsg + '<div class="iq-questions-list">' + qBlocks + "</div>";
    const submitLabel = isSubmitting
      ? "提交中…"
      : questions.length > 1
      ? "提交全部回答"
      : "提交回答";
    footerHtml =
      (interaction.details?.canDismiss === false ? "" : '<button type="button" class="iq-btn iq-btn-ghost" data-iq-action="dismiss" data-req-id="' +
      esc(reqId) +
      '"' +
      disabledAttr +
      ">跳过 / 取消</button>") +
      '<button type="button" class="iq-btn iq-btn-primary" data-iq-action="submit_user_input" data-req-id="' +
      esc(reqId) +
      '"' +
      disabledAttr +
      ">" +
      esc(submitLabel) +
      "</button>";
  } else if (interaction.kind === "form_elicitation") {
    const schema = interaction.schema || {};
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const reqFields = new Set(Array.isArray(schema.required) ? schema.required : []);
    const msgHtml = interaction.message ? '<div class="iq-message">' + esc(interaction.message) + "</div>" : "";
    const extUrl = typeof interaction.details?.url === "string" && /^https?:\/\//i.test(interaction.details.url.trim())
      ? interaction.details.url.trim()
      : "";
    const urlHtml = extUrl
      ? '<div class="iq-url-box"><a href="' +
        esc(extUrl) +
        '" target="_blank" rel="noopener noreferrer">打开授权/确认链接 ↗</a></div>'
      : "";
    const fieldsHtml = Object.entries(props)
      .map(([key, prop]) => {
        if (!prop || typeof prop !== "object") return "";
        const label = prop.title || key;
        const isReq = reqFields.has(key);
        const curVal = draft.fields[key];
        const descHtml = prop.description ? '<div class="iq-field-desc">' + esc(prop.description) + "</div>" : "";
        const { choices, isMulti } = getElicitationChoiceSpec(prop);
        let ctrlHtml = "";
        if (choices.length) {
          const curArr = isMulti && Array.isArray(curVal) ? curVal : [];
          ctrlHtml =
            '<div class="iq-enum-group">' +
            choices
              .map(({ value, label }, idx) => {
                const sel = isMulti ? curArr.some((v) => Object.is(v, value)) : Object.is(curVal, value);
                return (
                  '<button type="button" class="iq-pill-btn' +
                  (sel ? " is-selected" : "") +
                  '" data-iq-enum="1" data-req-id="' +
                  esc(reqId) +
                  '" data-field="' +
                  esc(key) +
                  '" data-opt-index="' +
                  idx +
                  '"' +
                  ' aria-pressed="' + String(sel) + '"' +
                  disabledAttr +
                  ">" +
                  esc(label) +
                  "</button>"
                );
              })
              .join("") +
            "</div>";
        } else if (prop.type === "boolean") {
          const bVal = Boolean(curVal);
          ctrlHtml =
            '<div class="iq-bool-group">' +
            '<button type="button" class="iq-pill-btn' +
            (bVal ? " is-selected" : "") +
            '" data-iq-bool="1" data-req-id="' +
            esc(reqId) +
            '" data-field="' +
            esc(key) +
            '" data-val="true"' +
            disabledAttr +
            ">是</button>" +
            '<button type="button" class="iq-pill-btn' +
            (!bVal ? " is-selected" : "") +
            '" data-iq-bool="1" data-req-id="' +
            esc(reqId) +
            '" data-field="' +
            esc(key) +
            '" data-val="false"' +
            disabledAttr +
            ">否</button>" +
            "</div>";
        } else if (prop.type === "integer" || prop.type === "number") {
          ctrlHtml =
            '<input type="number" class="iq-input" step="' +
            (prop.type === "integer" ? "1" : "any") +
            '" data-iq-field="1" data-field-type="' +
            esc(prop.type) +
            '" data-req-id="' +
            esc(reqId) +
            '" data-field="' +
            esc(key) +
            '" value="' +
            esc(curVal ?? "") +
            '" placeholder="' +
            esc(prop.description || "请输入数字…") +
            '"' +
            disabledAttr +
            " />";
        } else {
          const isSecret = /password|secret|token|key/i.test(key) || prop.format === "password";
          ctrlHtml =
            '<input type="' +
            (isSecret ? "password" : "text") +
            '" class="iq-input" data-iq-field="1" data-field-type="string" data-req-id="' +
            esc(reqId) +
            '" data-field="' +
            esc(key) +
            '" value="' +
            esc(curVal ?? "") +
            '" placeholder="' +
            esc(prop.description || "请输入…") +
            '" autocomplete="off"' +
            disabledAttr +
            " />";
        }
        return (
          '<div class="iq-form-field">' +
          '<label class="iq-field-label">' +
          esc(label) +
          (isReq ? '<span class="iq-req-star">*</span>' : "") +
          "</label>" +
          descHtml +
          ctrlHtml +
          "</div>"
        );
      })
      .join("");
    bodyHtml = msgHtml + urlHtml + (fieldsHtml ? '<div class="iq-form-grid">' + fieldsHtml + "</div>" : "");
    footerHtml =
      '<button type="button" class="iq-btn iq-btn-ghost" data-iq-action="form_cancel" data-req-id="' +
      esc(reqId) +
      '"' +
      disabledAttr +
      ">取消</button>" +
      '<button type="button" class="iq-btn iq-btn-danger" data-iq-action="form_decline" data-req-id="' +
      esc(reqId) +
      '"' +
      disabledAttr +
      ">拒绝</button>" +
      '<button type="button" class="iq-btn iq-btn-primary" data-iq-action="form_accept" data-req-id="' +
      esc(reqId) +
      '"' +
      disabledAttr +
      ">" +
      esc(isSubmitting ? "提交中…" : "确认提交") +
      "</button>";
  } else if (interaction.kind === "exit_plan_mode") {
    const msgHtml = interaction.message
      ? '<div class="iq-message markdown-body">' + renderMarkdown(interaction.message) + "</div>"
      : "";
    const actions =
      interaction.actions && interaction.actions.length
        ? interaction.actions
        : [
            { id: "interactive", label: "按规划执行", style: "primary" },
            { id: "autopilot", label: "自动推进", style: "secondary" },
            { id: "exit_only", label: "仅退出规划", style: "ghost" },
          ];
    bodyHtml =
      msgHtml +
      '<div class="iq-freeform-wrap">' +
      '<input type="text" class="iq-input" data-iq-feedback="1" data-req-id="' +
      esc(reqId) +
      '" value="' +
      esc(draft.feedback || "") +
      '" placeholder="补充修改意见（可选）…" autocomplete="off"' +
      disabledAttr +
      " />" +
      "</div>";
    footerHtml = actions
      .map((act) => {
        const st = act.style === "danger" ? "iq-btn-danger" : act.style === "primary" ? "iq-btn-primary" : "iq-btn-ghost";
        return (
          '<button type="button" class="iq-btn ' +
          st +
          '" data-iq-action="exit_plan" data-action-id="' +
          esc(act.id) +
          '" data-req-id="' +
          esc(reqId) +
          '"' +
          disabledAttr +
          ">" +
          esc(isSubmitting ? "提交中…" : act.label || act.id) +
          "</button>"
        );
      })
      .join("");
  } else {
    const msgHtml = interaction.message ? '<div class="iq-message">' + esc(interaction.message) + "</div>" : "";
    const detText = formatApprovalDetails(interaction.details);
    const detHtml = detText ? '<pre class="iq-details-pre">' + esc(detText) + "</pre>" : "";
    const actions =
      interaction.actions && interaction.actions.length
        ? interaction.actions
        : [
            { id: "decline", label: "拒绝", style: "danger" },
            { id: "acceptForSession", label: "本会话允许", style: "secondary" },
            { id: "accept", label: "允许一次", style: "primary" },
          ];
    bodyHtml = msgHtml + detHtml;
    footerHtml = actions
      .map((act) => {
        const st = act.style === "danger" ? "iq-btn-danger" : act.style === "primary" ? "iq-btn-primary" : "iq-btn-ghost";
        return (
          '<button type="button" class="iq-btn ' +
          st +
          '" data-iq-action="approval_decision" data-decision="' +
          esc(act.id) +
          '" data-scope="' +
          esc(act.scope || "") +
          '" data-req-id="' +
          esc(reqId) +
          '"' +
          disabledAttr +
          ">" +
          esc(isSubmitting ? "处理中…" : act.label || act.id) +
          "</button>"
        );
      })
      .join("");
  }

  return (
    '<div class="iq-card" data-req-id="' +
    esc(reqId) +
    '" data-kind="' +
    esc(interaction.kind) +
    '">' +
    '<div class="iq-card-head">' +
    '<div class="iq-card-head-left">' +
    '<span class="iq-wait-dot"></span>' +
    '<span class="iq-title">' +
    kindMeta.icon +
    " " +
    esc(cardTitle) +
    "</span>" +
    '<span class="iq-harness-pill">' +
    esc(hLabel) +
    " · " +
    esc(kindMeta.badge) +
    "</span>" +
    srcBadge +
    "</div>" +
    queueBadge +
    "</div>" +
    '<div class="iq-card-body">' +
    bodyHtml +
    "</div>" +
    '<div class="iq-card-footer">' +
    footerHtml +
    "</div>" +
    "</div>"
  );
}

function renderInteractionDock({ force = false } = {}) {
  const dock = $("interactionDock");
  if (!dock) return;
  if (!state.activeSession) {
    if (lastInteractionDockSig !== "") {
      lastInteractionDockSig = "";
      dock.classList.add("hidden");
      dock.innerHTML = "";
    }
    return;
  }
  const { harness, id } = state.activeSession;
  const list = getPendingInteractionsForSession(harness, id);
  if (!list.length) {
    if (lastInteractionDockSig !== "") {
      lastInteractionDockSig = "";
      dock.classList.add("hidden");
      dock.innerHTML = "";
    }
    return;
  }
  const first = list[0];
  const isSub = state.interactionSubmitting.has(first.requestId);
  const sig =
    harness +
    ":" +
    id +
    "|" +
    first.requestId +
    "|" +
    list.length +
    "|" +
    (isSub ? "1" : "0") +
    "|" +
    JSON.stringify([first.kind, first.source, first.title, first.message, first.questions, first.schema, first.actions, first.details]);
  if (!force && sig === lastInteractionDockSig && dock.innerHTML !== "") {
    dock.classList.remove("hidden");
    return;
  }
  lastInteractionDockSig = sig;
  dock.innerHTML = buildInteractionCardHtml(first, list.length, isSub);
  dock.classList.remove("hidden");
}

async function submitInteractionResponse(interaction, body, { successMsg = "已发送回答" } = {}) {
  const reqId = interaction.requestId;
  if (state.interactionSubmitting.has(reqId)) return;
  state.interactionSubmitting.add(reqId);
  renderInteractionDock({ force: true });
  try {
    const url =
      "/api/sessions/" +
      encodeURIComponent(interaction.harness) +
      "/" +
      encodeURIComponent(interaction.sessionId) +
      "/interactions/" +
      encodeURIComponent(reqId) +
      "/respond";
    const result = await api(url, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (result?.ok === false) throw new Error(result.error || "引擎未接收此回复");
    removePendingInteraction(reqId, interaction.harness, interaction.sessionId);
    toast(successMsg);
    renderSessionRail();
    renderGlobalInteractionBanner();
    refreshActivityUi();
    if (state.activeSession && state.chatDetail) {
      renderActiveChat({ scrollToBottom: false });
    } else {
      renderInteractionDock({ force: true });
    }
  } catch (err) {
    state.interactionSubmitting.delete(reqId);
    toast("提交回答失败：" + err.message);
    renderInteractionDock({ force: true });
  } finally {
    state.interactionSubmitting.delete(reqId);
  }
}

function bindInteractionContainer(container, { getInteraction, isSubmitting, onSubmit }) {
  if (!container) return;

  const trySubmitUserInput = async (interaction) => {
    const draft = getOrInitInteractionDraft(interaction);
    const questions = getNormalizedQuestions(interaction);
    const answersPayload = Object.create(null);
    for (const q of questions) {
      const qState = draft.answers[q.id] || {};
      const customVal = (q.allowFreeform || !q.options.length) ? String(qState.customText || "").trim() : "";
      const selected = selectedInteractionOptions(q, qState);
      let chosen;
      if (q.multiSelect) {
        chosen = customVal && !selected.includes(customVal) ? [...selected, customVal] : selected;
      } else {
        chosen = qState.mode === "custom" && customVal ? [customVal] : selected;
      }
      if (!chosen.length && !q.allowEmpty) {
        toast("请先回答：「" + (q.header || toPlainSummary(q.question, 22)) + "」");
        const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(q.id) : q.id;
        const qWrap = container.querySelector('[data-iq-qwrap="' + safeId + '"]');
        qWrap?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
        qWrap?.querySelector("input")?.focus?.();
        return;
      }
      answersPayload[q.id] = { answers: chosen };
    }
    await onSubmit(interaction, { action: "submit", answers: answersPayload }, { successMsg: "已发送回答" });
  };

  container.addEventListener("click", async (e) => {
    const optBtn = e.target.closest("[data-iq-select-opt]");
    if (optBtn) {
      const reqId = optBtn.dataset.reqId;
      const qid = optBtn.dataset.qid;
      const optionValue = optBtn.dataset.optValue;
      const interaction = getInteraction(reqId);
      if (!interaction || isSubmitting(reqId)) return;
      const question = getNormalizedQuestions(interaction).find((q) => q.id === qid);
      if (!question?.options.some((opt) => opt.value === optionValue)) return;
      const draft = getOrInitInteractionDraft(interaction);
      const previous = draft.answers[qid];
      const priorSelections = selectedInteractionOptions(question, previous);
      let selectedOptions = [optionValue];
      if (question.multiSelect || question.allowEmpty) {
        if (priorSelections.includes(optionValue)) {
          selectedOptions = priorSelections.filter((value) => value !== optionValue);
        } else if (question.multiSelect) {
          selectedOptions = [...priorSelections, optionValue];
        }
      }
      draft.answers[qid] = {
        ...previous,
        selectedOption: question.multiSelect ? null : selectedOptions[0] ?? null,
        selectedOptions,
        mode: "option",
      };
      const qWrap = optBtn.closest("[data-iq-qwrap]");
      if (qWrap) {
        for (const b of qWrap.querySelectorAll("[data-iq-select-opt]")) {
          const selected = selectedOptions.includes(b.dataset.optValue);
          b.classList.toggle("is-selected", selected);
          b.setAttribute("aria-pressed", String(selected));
        }
        const customInput = qWrap.querySelector("[data-iq-custom]");
        if (customInput && !question.multiSelect) customInput.classList.remove("is-active");
      }
      return;
    }

    const boolBtn = e.target.closest("[data-iq-bool]");
    if (boolBtn) {
      const reqId = boolBtn.dataset.reqId;
      const field = boolBtn.dataset.field;
      const val = boolBtn.dataset.val === "true";
      const interaction = getInteraction(reqId);
      if (!interaction || isSubmitting(reqId)) return;
      const draft = getOrInitInteractionDraft(interaction);
      draft.fields[field] = val;
      const grp = boolBtn.closest(".iq-bool-group");
      if (grp) {
        for (const b of grp.querySelectorAll("[data-iq-bool]")) {
          b.classList.toggle("is-selected", b === boolBtn);
        }
      }
      return;
    }

    const enumBtn = e.target.closest("[data-iq-enum]");
    if (enumBtn) {
      const reqId = enumBtn.dataset.reqId;
      const field = enumBtn.dataset.field;
      const interaction = getInteraction(reqId);
      if (!interaction || isSubmitting(reqId)) return;
      const { choices, isMulti } = getElicitationChoiceSpec(interaction.schema?.properties?.[field]);
      const optionIndex = Number(enumBtn.dataset.optIndex);
      if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= choices.length) return;
      const draft = getOrInitInteractionDraft(interaction);
      const pickedVal = choices[optionIndex].value;
      if (isMulti) {
        const cur = Array.isArray(draft.fields[field]) ? draft.fields[field] : [];
        const exists = cur.some((v) => Object.is(v, pickedVal));
        const next = exists ? cur.filter((v) => !Object.is(v, pickedVal)) : [...cur, pickedVal];
        draft.fields[field] = next;
        const grp = enumBtn.closest(".iq-enum-group");
        if (grp) {
          for (const b of grp.querySelectorAll("[data-iq-enum]")) {
            const idx = Number(b.dataset.optIndex);
            const optVal = choices[idx]?.value;
            const selected = idx >= 0 && idx < choices.length && next.some((v) => Object.is(v, optVal));
            b.classList.toggle("is-selected", selected);
            b.setAttribute("aria-pressed", String(selected));
          }
        }
      } else {
        draft.fields[field] = pickedVal;
        const grp = enumBtn.closest(".iq-enum-group");
        if (grp) {
          for (const b of grp.querySelectorAll("[data-iq-enum]")) {
            const selected = b === enumBtn;
            b.classList.toggle("is-selected", selected);
            b.setAttribute("aria-pressed", String(selected));
          }
        }
      }
      return;
    }

    const actBtn = e.target.closest("[data-iq-action]");
    if (!actBtn) return;
    const reqId = actBtn.dataset.reqId;
    const action = actBtn.dataset.iqAction;
    const interaction = getInteraction(reqId);
    if (!interaction || isSubmitting(reqId)) return;

    if (action === "submit_user_input") {
      await trySubmitUserInput(interaction);
    } else if (action === "dismiss") {
      if (interaction.details?.canDismiss === false) return;
      await onSubmit(interaction, { action: "dismiss", answers: {} }, { successMsg: "已跳过该问题" });
    } else if (action === "form_accept") {
      const draft = getOrInitInteractionDraft(interaction);
      const schema = interaction.schema || {};
      const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
      const reqFields = new Set(Array.isArray(schema.required) ? schema.required : []);
      const content = Object.create(null);
      for (const [k, prop] of Object.entries(props)) {
        if (!prop || typeof prop !== "object") continue;
        const raw = draft.fields[k];
        const { choices, isMulti } = getElicitationChoiceSpec(prop);
        if (choices.length && isMulti) {
          const validList = Array.isArray(raw)
            ? raw.filter((v) => choices.some(({ value }) => Object.is(value, v)))
            : [];
          if (reqFields.has(k) && !validList.length) {
            toast("请先选择：「" + (prop.title || k) + "」");
            return;
          }
          if (Number.isFinite(prop.minItems) && validList.length < prop.minItems) {
            toast("「" + (prop.title || k) + "」至少选择 " + prop.minItems + " 项");
            return;
          }
          if (Number.isFinite(prop.maxItems) && validList.length > prop.maxItems) {
            toast("「" + (prop.title || k) + "」最多选择 " + prop.maxItems + " 项");
            return;
          }
          content[k] = validList;
        } else if (choices.length) {
          if (!choices.some(({ value }) => Object.is(value, raw))) {
            toast("请先选择：「" + (prop.title || k) + "」");
            return;
          }
          content[k] = raw;
        } else if (prop.type === "boolean") {
          content[k] = Boolean(raw);
        } else if (prop.type === "integer" || prop.type === "number") {
          const trimmed = String(raw ?? "").trim();
          if (!trimmed) {
            if (reqFields.has(k)) {
              toast("请填写必填项：「" + (prop.title || k) + "」");
              return;
            }
          } else {
            const num = Number(trimmed);
            if (!Number.isFinite(num)) {
              toast("「" + (prop.title || k) + "」需要输入有效数字");
              return;
            }
            content[k] = prop.type === "integer" ? Math.trunc(num) : num;
          }
        } else {
          const str = String(raw ?? "");
          if (!str.trim() && reqFields.has(k)) {
            toast("请填写必填项：「" + (prop.title || k) + "」");
            return;
          }
          if (str.trim() || reqFields.has(k) || prop.default !== undefined) {
            content[k] = str;
          }
        }
      }
      await onSubmit(interaction, { action: "accept", content }, { successMsg: "已提交表单确认" });
    } else if (action === "form_decline") {
      await onSubmit(interaction, { action: "decline" }, { successMsg: "已拒绝该请求" });
    } else if (action === "form_cancel") {
      await onSubmit(interaction, { action: "cancel" }, { successMsg: "已取消该请求" });
    } else if (action === "approval_decision") {
      const decision = actBtn.dataset.decision || "decline";
      const scope = actBtn.dataset.scope || undefined;
      const payload = { decision };
      if (scope) payload.scope = scope;
      if (interaction.details?.permissions) payload.permissions = interaction.details.permissions;
      await onSubmit(
        interaction,
        payload,
        { successMsg: decision === "decline" || decision === "cancel" ? "已拒绝操作" : "已发送审批结果" }
      );
    } else if (action === "exit_plan") {
      const draft = getOrInitInteractionDraft(interaction);
      const actId = actBtn.dataset.actionId || "interactive";
      const fb = String(draft.feedback || "").trim();
      await onSubmit(
        interaction,
        { action: actId, ...(fb ? { feedback: fb } : {}) },
        { successMsg: "已确认规划操作" }
      );
    }
  });

  container.addEventListener("input", (e) => {
    const target = e.target;
    if (!target || !target.dataset) return;
    const reqId = target.dataset.reqId;
    const interaction = getInteraction(reqId);
    if (!interaction) return;
    const draft = getOrInitInteractionDraft(interaction);

    if (target.dataset.iqCustom) {
      const qid = target.dataset.qid;
      const val = target.value;
      const hasText = val.trim().length > 0;
      const question = getNormalizedQuestions(interaction).find((q) => q.id === qid);
      if (!question) return;
      const selected = selectedInteractionOptions(question, draft.answers[qid]);
      draft.answers[qid] = {
        ...(draft.answers[qid] || {}),
        customText: val,
        mode: question.multiSelect ? "option" : (hasText || !selected.length ? "custom" : "option"),
      };
      target.classList.toggle("is-active", hasText);
      if (!question.multiSelect) {
        const qWrap = target.closest("[data-iq-qwrap]");
        if (qWrap) {
          for (const b of qWrap.querySelectorAll("[data-iq-select-opt]")) {
            const shouldSel = !hasText && selected.includes(b.dataset.optValue);
            b.classList.toggle("is-selected", shouldSel);
            b.setAttribute("aria-pressed", String(shouldSel));
          }
        }
      }
    } else if (target.dataset.iqField) {
      draft.fields[target.dataset.field] = target.value;
    } else if (target.dataset.iqFeedback) {
      draft.feedback = target.value;
    }
  });

  container.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.repeat) return;
    const target = e.target;
    if (!target?.dataset?.reqId) return;
    const interaction = getInteraction(target.dataset.reqId);
    if (!interaction) return;
    if (interaction.kind === "user_input") {
      const qs = getNormalizedQuestions(interaction);
      if (qs.length === 1 || e.metaKey || e.ctrlKey) {
        e.preventDefault();
        await trySubmitUserInput(interaction);
      }
    } else if (interaction.kind === "form_elicitation" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      container.querySelector('[data-iq-action="form_accept"]')?.click();
    }
  });
}

function bindInteractionEvents() {
  $("globalInteractionBanner")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump-session]");
    if (!btn) return;
    const h = btn.dataset.jumpHarness;
    const sid = btn.dataset.jumpSession;
    if (!h || !sid) return;
    if (state.activeView !== "launchpad") switchToView("launchpad", { syncHash: false });
    openSession(h, sid);
  });

  const dock = $("interactionDock");
  if (!dock) return;

  bindInteractionContainer(dock, {
    getInteraction: (reqId) => state.pendingInteractions.find((it) => it.requestId === reqId) || null,
    isSubmitting: (reqId) => state.interactionSubmitting.has(reqId),
    onSubmit: submitInteractionResponse,
  });
}

const ATT_LABELS = {
  "needs-you": "需要你处理 / 等待回复",
  working: "执行中",
  "done-unread": "已完成 · 未读",
  error: "执行异常",
  idle: "空闲",
};

function getPendingInteractionKeys({ includeSessionHints = true, blockingOnly = false } = {}) {
  const keys = new Set();
  for (const it of state.pendingInteractions || []) {
    if (it?.harness && it?.sessionId && (!blockingOnly || it.isBlocking)) {
      keys.add(it.harness + ":" + it.sessionId);
    }
  }
  if (includeSessionHints) {
    for (const s of state.sessions || []) {
      if (s && (s.status === "waiting_input" || s.waitingInput || (!blockingOnly && Number(s.pendingInteractionCount || 0) > 0))) {
        keys.add(s.harness + ":" + s.id);
      }
    }
  }
  return keys;
}

function getUnreadMap() {
  if (!attentionTracker) return {};
  if (typeof attentionTracker.getUnreadMap === "function") return attentionTracker.getUnreadMap() || {};
  return attentionTracker.unreadMap || {};
}

function getSessionAttentionState(session) {
  if (!session) return "idle";
  try {
    return computeSessionAttentionState(session, {
      unreadMap: getUnreadMap(),
      pendingInteractionKeys: getPendingInteractionKeys(),
    });
  } catch {
    if (isSessionWaitingInput(session)) return "needs-you";
    if (isSessionRunning(session)) return "working";
    if (session.status === "error") return "error";
    return "idle";
  }
}

function refreshActivityUi() {
  activityPopover?.refresh?.();
  const badgeEl = $("activityBadge");
  if (badgeEl) {
    const pendingKeys = getPendingInteractionKeys();
    const unreadMap = getUnreadMap();
    const unreadKeys = new Set(Object.keys(unreadMap).filter((k) => Boolean(unreadMap[k])));
    const waitingCnt = pendingKeys.size;
    let total = waitingCnt;
    for (const k of unreadKeys) {
      if (!pendingKeys.has(k)) total += 1;
    }
    badgeEl.textContent = total > 99 ? "99+" : String(total);
    badgeEl.classList.toggle("hidden", total === 0);
    badgeEl.classList.toggle("is-waiting", waitingCnt > 0);
  }
  attentionTracker?.updateDocumentTitle?.({
    sessions: state.sessions,
    pendingInteractionKeys: getPendingInteractionKeys(),
    baseTitle: "Harness Hub · 统一指挥台",
  });
}

function syncAttentionAfterSessionsUpdate(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const nextRunning = new Set();
  const activeKey = state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "";
  const pageVisible = typeof document !== "undefined" && document.visibilityState === "visible";
  for (const s of list) {
    if (!s?.harness || !s?.id) continue;
    const k = s.harness + ":" + s.id;
    if (isSessionRunning(s)) {
      nextRunning.add(k);
    } else if (prevRunningKeys.has(k) && s.status !== "error") {
      const isViewingNow = pageVisible && state.activeView === "launchpad" && activeKey === k;
      if (!isViewingNow) {
        attentionTracker?.markUnread?.(k);
        const hLabel = getHarnessMeta(s.harness).shortLabel || s.harness;
        const sTitle = toPlainSummary(s.title || s.preview || s.id, 48);
        attentionTracker?.maybeNotify?.({
          title: hLabel + " 已完成",
          body: sTitle,
          key: k,
          onOpen: () => {
            switchToView("launchpad", { syncHash: false });
            openSession(s.harness, s.id);
          },
        });
      }
    }
  }
  prevRunningKeys = nextRunning;
  refreshActivityUi();
}

function syncHashRoute(route) {
  if (typeof window === "undefined" || !route) return;
  try {
    const nextHash = formatHashRoute(route);
    if (nextHash && window.location.hash !== nextHash) {
      lastWrittenHash = nextHash;
      window.location.hash = nextHash;
    }
  } catch {}
}

function syncAssistantHashRoute(route) {
  if (state.activeView === "assistant") syncHashRoute(route);
}

function switchToView(view, { syncHash = true } = {}) {
  const target = ["assistant", "launchpad", "runtime", "skills", "kb"].includes(view) ? view : "launchpad";
  closeOptionPicker();
  composerAssist?.close();
  crossHarnessCtrl?.close?.();
  selectionQuotePopover?.hide?.();
  $("sessionRail")?.classList.remove("is-open");
  $("drawerBackdrop")?.classList.remove("is-open");
  toggleAssistantDrawer(false);
  state.activeView = target;
  for (const t of document.querySelectorAll(".nav-tab")) {
    t.classList.toggle("is-active", t.dataset.view === target);
  }
  for (const p of document.querySelectorAll(".view-pane")) {
    p.classList.toggle("is-active", p.id === "view-" + target);
  }
  const drawerBtn = $("btnToggleDrawer");
  if (drawerBtn) {
    const hasDrawer = target === "launchpad" || target === "assistant";
    drawerBtn.hidden = !hasDrawer;
    drawerBtn.classList.toggle("no-drawer-view", !hasDrawer);
  }
  if (target === "assistant") {
    void ensureAssistantLoaded({ force: false, probe: false });
  } else if (target === "runtime") {
    renderRuntimeView();
    ensureSubscriptionsLoaded({ force: false, silent: true });
    void refreshDiscoverySilent();
    if (!state.overview) void refreshRuntimeOverview();
  } else if (target === "skills") {
    void ensureSkillsLoaded().catch((err) => {
      if (err.message !== "AUTH_REQUIRED") toast("暂未更新技能：" + err.message);
    });
  } else if (target === "kb") {
    void ensureKbLoaded().catch((err) => {
      if (err.message !== "AUTH_REQUIRED") toast("暂未更新知识库：" + err.message);
    });
  }
  if (syncHash) {
    if (target === "launchpad" && state.activeSession) {
      syncHashRoute({ view: "session", harness: state.activeSession.harness, sessionId: state.activeSession.id });
    } else {
      syncHashRoute({ view: target });
    }
  }
  renderGlobalInteractionBanner();
}

function getActiveSessionCwd() {
  if (!state.activeSession) return "";
  const { harness } = state.activeSession;
  if (harness === "muse" || harness === "gemini") return "";
  const s = state.chatDetail?.session || {};
  if (harness === "openclaw") {
    const ag = (state.openclawAgents || []).find((a) => a.id === (s.agentId || "main"));
    if (ag?.workspace && !String(ag.workspace).startsWith("__")) return ag.workspace;
  }
  const cwd = String(s.cwd || "").trim();
  if (!cwd || cwd.startsWith("__")) return "";
  return cwd;
}

function insertTextIntoActiveComposer(textToInsert, { focus = true } = {}) {
  const inChat = Boolean(state.activeSession && !$("chatStage")?.classList.contains("hidden"));
  const ta = inChat ? $("followupInput") : $("inputPrompt");
  if (!ta) return;
  const cur = ta.value || "";
  const sep = cur && !cur.endsWith("\n") ? "\n\n" : "";
  ta.value = cur + sep + String(textToInsert || "");
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  if (focus) ta.focus();
}

function collectFollowupSubmissionParams(promptText) {
  const { harness, id } = state.activeSession || {};
  const s = state.chatDetail?.session || {};
  const ov = state.followupOverrides || {};
  const overrideFields = {};
  for (const [k, v] of Object.entries(ov)) {
    if (v && v.value !== undefined) overrideFields[k] = v.value;
  }
  const cs = state.chatControlState || { dirty: {} };
  const dirty = cs.dirty || {};
  const explicitModel =
    overrideFields.model !== undefined
      ? overrideFields.model
      : dirty.model && $("chatModel")?.value
      ? $("chatModel").value
      : undefined;
  const explicitEffortVal =
    dirty.effort && $("chatEffort") && !$("chatEffort").disabled && $("chatEffort").value
      ? $("chatEffort").value
      : undefined;
  const explicitReasoningEffort =
    overrideFields.reasoningEffort !== undefined
      ? overrideFields.reasoningEffort
      : harness !== "openclaw"
      ? explicitEffortVal
      : undefined;
  const explicitThinking =
    overrideFields.thinking !== undefined
      ? overrideFields.thinking
      : harness === "openclaw"
      ? explicitEffortVal
      : undefined;
  const permissionControl = getSessionPermissionControl(harness);
  const inlinePermission = parseInlinePermissionOverride(harness, promptText);
  if (permissionControl) {
    if (inlinePermission) {
      overrideFields[permissionControl.field] = inlinePermission;
    } else if (!overrideFields[permissionControl.field]) {
      const selected = dirty.permission ? $(permissionControl.chatId)?.value : "";
      overrideFields[permissionControl.field] =
        selected ||
        cs.baselinePermission ||
        resolveSessionPermission(harness, s) ||
        $(permissionControl.chatId)?.value ||
        permissionControl.options[0].id;
    }
  }
  return {
    harness,
    id,
    sessionKey: s.sessionKey || undefined,
    agentId: s.agentId || undefined,
    cwd: s.cwd || undefined,
    museMode: s.museMode || undefined,
    contextPreset: s.contextPreset || undefined,
    overrideFields,
    explicitModel,
    explicitReasoningEffort,
    explicitThinking,
    prompt: promptText,
  };
}

function clearSentComposerDraft(key, input, sentDraft) {
  const active = state.activeSession;
  const isDisplayed = key === "launchpad" || (active && key === active.harness + ":" + active.id);
  const currentDraft = isDisplayed ? input.value : draftHistoryStore?.loadDraft?.(key) || "";
  if (currentDraft !== sentDraft) return;
  draftHistoryStore?.clearDraft?.(key);
  if (isDisplayed) {
    input.value = "";
    input.style.height = "";
    composerAssist?.closeFor(input);
    renderComposerPermissionNotice(key === "launchpad" ? "launchpad" : "followup");
  }
}

function renderComposerPermissionNotice(role) {
  const followup = role === "followup";
  const notice = $(followup ? "followupPermissionNotice" : "launchPermissionNotice");
  if (!notice) return;
  const harness = followup ? state.activeSession?.harness : state.selectedHarness;
  const prompt = $(followup ? "followupInput" : "inputPrompt")?.value;
  const permission = parseInlinePermissionOverride(harness, prompt);
  const label = getSessionPermissionControl(harness)?.options.find((row) => row.id === permission)?.name;
  const text = label
    ? "发送此条时，/ 指令将覆盖权限选择：" + label +
      (followup && harness === "codex" ? "（引导仍沿用当前轮次权限）" : "")
    : "";
  if (notice.textContent !== text) notice.textContent = text;
  notice.hidden = !text;
}

function activeFollowupSessionKey() {
  return state.activeSession?.harness && state.activeSession?.id
    ? state.activeSession.harness + ":" + state.activeSession.id
    : "";
}

function hasFollowupPayloadLock(key) {
  if (!key) return false;
  const locks = followupPayloadSendLocks.get(key);
  return Boolean(locks && locks.size > 0);
}

function syncFollowupSendDisabled(btn) {
  if (!btn) return;
  const activeSessionId = state.activeSession?.id;
  btn.disabled = !activeSessionId || state.chatDetail?.session?.id !== activeSessionId ||
    followupSubmitInFlight || hasFollowupPayloadLock(activeFollowupSessionKey());
}

async function sendFollowupPayload(params, { fromQueue = false, onAccepted } = {}) {
  if (!params?.harness || !params?.id || (!params.prompt && !params.images?.length)) return false;
  const {
    harness,
    id,
    sessionKey,
    agentId,
    cwd,
    museMode,
    contextPreset,
    overrideFields = {},
    explicitModel,
    explicitReasoningEffort,
    explicitThinking,
    prompt,
    images,
    expectedTurnId,
    steer: steerFlag,
  } = params;
  const key = harness + ":" + id;
  const copilotSteer = harness === "copilot" && Boolean(expectedTurnId);
  const claudeDesktopSteer = harness === "claude" && /^claude-desktop:/.test(expectedTurnId || "");
  const antigravitySteer = harness === "antigravity" && Boolean(steerFlag || expectedTurnId);
  const nativeSteer = copilotSteer || claudeDesktopSteer || antigravitySteer;
  if ((copilotSteer || antigravitySteer) && (!prompt || images?.length)) return false;
  // Keep the Copilot composer available while an earlier queued message is acknowledged.
  const sendBtn = fromQueue && harness === "copilot" ? null : $("btnFollowupSend");
  const steerBtn = fromQueue && harness === "copilot" ? null : $("btnFollowupSteer");
  const sendLock = Symbol();
  if (sendBtn) {
    let locks = followupPayloadSendLocks.get(key);
    if (!locks) {
      locks = new Set();
      followupPayloadSendLocks.set(key, locks);
    }
    locks.add(sendLock);
    syncFollowupSendDisabled(sendBtn);
  }
  if (steerBtn) steerBtn.disabled = true;
  let accepted = false;
  const priorUserIds = new Set(state.activeSession?.harness === harness && state.activeSession?.id === id
    ? (state.chatDetail?.messages || []).filter((message) => message.role === "user").map((message) => message.id)
    : []);
  try {
    const turnSettings = expectedTurnId ? { expectedTurnId } : steerFlag ? { steer: true } : {
      sessionKey,
      agentId,
      cwd,
      museMode,
      contextPreset,
      ...overrideFields,
      ...(explicitModel ? { model: explicitModel } : {}),
      ...(explicitReasoningEffort ? { reasoningEffort: explicitReasoningEffort } : {}),
      ...(explicitThinking ? { thinking: explicitThinking } : {}),
    };
    const res = await api("/api/sessions/" + encodeURIComponent(harness) + "/send", {
      method: "POST",
      body: JSON.stringify({
        sessionId: id,
        ...turnSettings,
        prompt,
        ...(images?.length ? { images } : {}),
      }),
    });
    const key = harness + ":" + id;
    if (nativeSteer) {
      if ((res.steered !== true && res.accepted !== true) || (expectedTurnId && res.turnId !== expectedTurnId)) {
        throw new Error("原生会话未确认收到本轮引导，请先核对会话");
      }
    }
    accepted = true;
    onAccepted?.();
    draftHistoryStore?.pushHistory?.(prompt);
    if (nativeSteer) {
      if (state.activeSession?.harness === harness && state.activeSession?.id === id) {
        void refreshActiveSessionInPlace(harness, id);
      }
      toast(claudeDesktopSteer ? (res.delivery === "held"
        ? "Claude Desktop 暂扣消息，请在桌面确认" : "已提交插话，等待 Claude Desktop 确认送达")
        : antigravitySteer ? (res.steered === true ? "已插话引导反重力当前轮次" : "已提交反重力插话，等待原生会话确认")
        : res.steered === true ? "已引导 Copilot 当前轮次" : res.delivery === "queued"
        ? "Copilot App 已将此消息排入下一轮" : "Copilot App 已接收消息，可在会话中查看送达状态");
      return true;
    }
    if (!expectedTurnId && state.activeSession?.harness === harness && state.activeSession?.id === id) {
      if (!fromQueue) state.followupOverrides = {};
      const permissionControl = getSessionPermissionControl(harness);
      const sentPermission = permissionControl
        ? parseSessionPermissionValue(
            permissionControl,
            parseInlinePermissionOverride(harness, prompt) || overrideFields[permissionControl.field] || ""
          )
        : "";
      if (state.chatControlState.sessionKey === key) {
        if (explicitModel) state.chatControlState.baselineModel = explicitModel;
        if (explicitReasoningEffort || explicitThinking) {
          state.chatControlState.baselineEffort = explicitReasoningEffort || explicitThinking;
        }
        const permissionChanged =
          Boolean(state.chatControlState.dirty.permission) ||
          Boolean(sentPermission && sentPermission !== state.chatControlState.baselinePermission);
        if (sentPermission) {
          state.chatControlState.baselinePermission = sentPermission;
          if (state.chatDetail?.session && permissionControl) {
            state.chatDetail.session[permissionControl.field] = sentPermission;
          }
        }
        if (!fromQueue) state.chatControlState.dirty = {};
        if (permissionChanged) renderChatControlsBar({ force: !fromQueue });
        else updateChatControlHint();
      }
      renderFollowupModeChips();
    }
    const nowMs = Date.now();
    const acceptedTurnId = res.turnId || res.runId || undefined;
    const currentCopilotStream = !expectedTurnId && harness === "copilot"
      ? state.liveStream.get(key)
      : null;
    const sameCopilotRun = currentCopilotStream?.runId === res.runId && Boolean(res.runId);
    const displayedTurnId = sameCopilotRun && currentCopilotStream.turnId
      ? currentCopilotStream.turnId
      : acceptedTurnId;
    const activeStream = expectedTurnId ? state.liveStream.get(key) : sameCopilotRun ? currentCopilotStream : null;
    if (!expectedTurnId) followupQueue?.bindPendingTurn(key, displayedTurnId, { replace: true });
    if (!expectedTurnId && harness === "copilot" && isTerminalCopilotStart(res, activeStream)) {
      void refreshActiveSessionInPlace(harness, id);
      return true;
    }
    const acknowledgedTurnId = expectedTurnId || displayedTurnId;
    if (pendingQueueCompletions.get(key)?.has(acknowledgedTurnId) ||
        (expectedTurnId && (
          (activeStream?.turnId === expectedTurnId && activeStream.status !== "running") ||
          (state.activeSession?.harness === harness && state.activeSession.id === id &&
            getFollowupSteeringTurn(harness, id) !== expectedTurnId)
        ))) {
      return true;
    }
    const startProgressText =
      harness === "claude"
        ? "正在连接 Claude Code 并加载上下文…"
        : harness === "gemini"
        ? "正在连接 Gemini 并发送消息…"
        : harness === "muse"
        ? "正在连接 Muse 云端并启动研究…"
        : "正在启动本轮执行并等待引擎响应…";
    const activeRunId = activeStream?.runId && activeStream.turnId === expectedTurnId ? activeStream.runId : res.runId;
    state.liveStream.set(key, {
      ...(activeStream || {}),
      runId: activeRunId,
      turnId: displayedTurnId || expectedTurnId,
      text: activeStream?.text || "",
      reasoning: activeStream?.reasoning || "",
      tools: activeStream?.tools || [],
      status: "running",
      startedAtMs: activeStream?.startedAtMs || nowMs,
      localStartedAtMs: activeStream?.localStartedAtMs || nowMs,
    });
    if (state.activeSession?.harness === harness && state.activeSession?.id === id && state.chatDetail?.messages) {
      const optId = "u-" + nowMs;
      const turnId = expectedTurnId ? acknowledgedTurnId : undefined;
      pendingOptimisticUser = { sessionKey: key, text: prompt, images: res.images || [], id: optId, priorUserIds, turnId };
      state.chatDetail.messages.push({ id: optId, role: "user", text: prompt, images: res.images || [], turnId });
      if (!expectedTurnId && displayedTurnId) state.chatDetail.activeTurnId = displayedTurnId;
      if (!expectedTurnId) applyCopilotSteeringStart(state.chatDetail, { ...res, harness, turnId: displayedTurnId });
      if (state.chatDetail.session) {
        state.chatDetail.session = {
          ...state.chatDetail.session,
          status: "running",
          activeRunId,
          startedAtMs: nowMs,
          updatedAtMs: nowMs,
          progressText: startProgressText,
        };
      }
      const railIdx = state.sessions.findIndex((x) => x.harness === harness && x.id === id);
      if (railIdx >= 0) {
        state.sessions[railIdx] = {
          ...state.sessions[railIdx],
          status: "running",
          activeRunId,
          updatedAtMs: nowMs,
          progressText: startProgressText,
        };
        scheduleRailRender();
      }
      renderActiveChat({ scrollToBottom: true });
    }
    renderActiveFollowupQueue();
    return true;
  } catch (err) {
    if (accepted) {
      console.warn("Follow-up was accepted but could not be rendered", err);
      void refreshActiveSessionInPlace(harness, id);
      return true;
    }
    const isBusy409 = !expectedTurnId && followupQueue && (
      (harness === "copilot" && err.code === "COPILOT_SESSION_BUSY") ||
      (harness === "openclaw" && err.code === "OPENCLAW_SESSION_BUSY") ||
      (err.status === 409 && /_SESSION_BUSY$/.test(String(err.code || "")))
    );
    if (isBusy409) {
      const key = harness + ":" + id;
      if (fromQueue && err.activeTurnId) followupQueue.bindPendingTurn(key, err.activeTurnId, { replace: true, clearUnknown: true });
      else if (!fromQueue && !enqueueFollowup(params, { afterTurnId: err.activeTurnId })) return false;
      if (!fromQueue) onAccepted?.();
      renderActiveFollowupQueue();
      if (!fromQueue) {
        const label = harness === "copilot" ? "Copilot" : harness === "openclaw" ? "OpenClaw" : harness;
        toast(label + " 当前轮次仍在执行，消息已排队");
      }
      void refreshActiveSessionInPlace(harness, id);
      return fromQueue ? "deferred" : true;
    }
    toast("发送失败：" + err.message);
    return false;
  } finally {
    if (sendBtn) {
      const locks = followupPayloadSendLocks.get(key);
      if (locks) {
        locks.delete(sendLock);
        if (locks.size === 0) followupPayloadSendLocks.delete(key);
      }
      syncFollowupSendDisabled(sendBtn);
    }
    if (steerBtn) steerBtn.disabled = Boolean(steerBtn.hidden);
  }
}

function isCopilotDesktopTurn(turnId) {
  return typeof turnId === "string" && turnId.startsWith("desktop:") && turnId.length > "desktop:".length;
}

function isTerminalCopilotStart(receipt, live) {
  return ["completed", "interrupted", "error"].includes(receipt.status) ||
    (live?.runId === receipt.runId && Boolean(receipt.runId) &&
      ["idle", "completed", "interrupted", "error"].includes(live.status));
}

function applyCopilotSteeringStart(detail, info) {
  if (!info || !detail) return;
  if (Object.hasOwn(info, "canSteer")) detail.canSteer = info.canSteer === true;
  if (info.harness !== "copilot") return;
  const native = info.desktopNative === true || isCopilotDesktopTurn(info.turnId);
  if (!Object.hasOwn(info, "canSteer")) detail.canSteer = native;
  if (Object.hasOwn(info, "desktopLiveBridge")) detail.desktopLiveBridge = info.desktopLiveBridge === true;
  else if (native) detail.desktopLiveBridge = true;
}

const ANTIGRAVITY_IMPLICIT_STEER_TURN = "__antigravity_active_session__";

function getFollowupSteeringTurn(harness, id) {
  if (state.activeSession?.harness !== harness || state.activeSession?.id !== id) return null;
  const detail = state.chatDetail;
  if (detail?.session?.id !== id || detail.canReply === false || detail.session.archived || !isSessionRunning(detail.session) ||
      isSessionBlockingForInput(detail.session)) return null;
  if (harness === "copilot") {
    const turnId = detail.activeTurnId || getFollowupActiveTurn(harness, id);
    const canSteer = detail.canSteer ?? (detail.desktopLiveBridge === true && isCopilotDesktopTurn(turnId));
    return canSteer === true ? turnId : null;
  }
  if (harness === "claude" && detail.canSteer === true && detail.session.nativeDesktopConnected) return detail.activeTurnId;
  if (harness === "antigravity" && detail.canSteer === true) {
    return detail.activeTurnId || ANTIGRAVITY_IMPLICIT_STEER_TURN;
  }
  return harness === "codex" ? getFollowupActiveTurn(harness, id) : null;
}

function canDirectSteerFollowup(harness, id, { hasImages = false, queueSendInFlight = false } = {}) {
  const turnId = getFollowupSteeringTurn(harness, id);
  if (!turnId) return false;
  if (harness === "antigravity" && hasImages) return false;
  if (harness === "copilot" && (hasImages || queueSendInFlight)) return false;
  if (harness === "claude" && state.chatDetail?.session?.nativeDesktopConnected && hasImages) return false;
  return true;
}

function getFollowupActiveTurn(harness, id) {
  if (state.activeSession?.harness !== harness || state.activeSession?.id !== id || state.chatDetail?.session?.id !== id) return null;
  const live = state.liveStream.get(harness + ":" + id);
  return (live?.status === "running" && (live.turnId || (harness === "copilot" && live.runId))) || state.chatDetail.activeTurnId || null;
}

function enqueueFollowup(params, { afterTurnId = getFollowupActiveTurn(params.harness, params.id), first = false } = {}) {
  const { harness, id, prompt } = params;
  return followupQueue.enqueue(harness + ":" + id, {
    prompt,
    payload: params,
    afterTurnId: afterTurnId || undefined,
  }, null, { first });
}

async function settleFollowupQueue(harness, id, turnId, { interrupted = false, transcript = false } = {}) {
  if (!followupQueue || !turnId || !id) return;
  const key = harness + ":" + id;
  if (isFollowupQueueSendLocked(key)) {
    let turns = pendingQueueCompletions.get(key);
    if (!turns) pendingQueueCompletions.set(key, turns = new Map());
    const previous = turns.get(turnId);
    turns.set(turnId, {
      interrupted: interrupted || previous?.interrupted || false,
      transcript: transcript && (!previous || previous.transcript),
    });
    return;
  }
  const next = followupQueue.peekNext(key);
  if (!next || followupQueue.isPaused(key) || (next.afterTurnId ? next.afterTurnId !== turnId : transcript)) return;
  if (!followupQueue.recordCompletion(key, turnId)) return;
  if (interrupted) {
    followupQueue.pauseOnError(key, "当前轮次已停止，队列已暂停");
    renderActiveFollowupQueue();
    if (typeof toast === "function") toast("当前轮次已停止，后续排队消息已暂停");
    return;
  }
  await dispatchNextQueuedFollowup(harness, id);
}

function isFollowupQueueSendLocked(key) {
  return followupSteeringKey === key || Boolean(followupQueue?.isSending(key));
}

async function flushQueueCompletion(harness, id) {
  const key = harness + ":" + id;
  const turns = pendingQueueCompletions.get(key);
  if (!turns || isFollowupQueueSendLocked(key)) return;
  pendingQueueCompletions.delete(key);
  const next = followupQueue?.peekNext(key);
  if (!next) return;
  const matching = next.afterTurnId
    ? [next.afterTurnId, turns.get(next.afterTurnId)]
    : Array.from(turns).find(([, completion]) => !completion.transcript);
  if (matching?.[1]) await settleFollowupQueue(harness, id, matching[0], matching[1]);
}

function reconcileNativeQueue(harness, id, detail) {
  if ((harness !== "codex" && harness !== "copilot" && harness !== "openclaw") || !id || !detail?.session) return;
  const key = harness + ":" + id;
  if (detail.session.status === "running" || detail.session.status === "waiting_input") {
    followupQueue?.bindPendingTurn(key, detail.activeTurnId);
  } else if (detail.session.status === "idle" &&
      (!detail.terminalTurnStatus || ["completed", "interrupted"].includes(detail.terminalTurnStatus))) {
    const live = state.liveStream.get(key);
    if (live?.status === "running" && live.turnId && detail.terminalTurnId && live.turnId !== detail.terminalTurnId) return;
    if (!detail.terminalTurnId) {
      if (harness === "openclaw" && followupQueue?.peekNext(key) && !followupQueue.isPaused(key) && !isFollowupQueueSendLocked(key)) {
        return dispatchNextQueuedFollowup(harness, id);
      }
      return;
    }
    const next = followupQueue?.peekNext(key);
    const openclawRunMismatch =
      harness === "openclaw" &&
      next?.afterTurnId &&
      !String(next.afterTurnId).includes(":seq:") &&
      detail.terminalTurnId &&
      live?.status !== "running";
    if (next && (!next.afterTurnId || openclawRunMismatch)) {
      const endedAt = Number(detail.terminalTurnEndedAtMs || detail.mtimeMs || 0);
      const createdAt = Number(next.createdAtMs || 0);
      if (endedAt ? endedAt + 2000 >= createdAt : harness === "codex") {
        followupQueue.bindPendingTurn(key, detail.terminalTurnId, { replace: openclawRunMismatch });
      }
    }
    return settleFollowupQueue(harness, id, detail.terminalTurnId, {
      transcript: true,
      interrupted: detail.terminalTurnStatus === "interrupted",
    });
  }
}

function renderActiveFollowupQueue() {
  const containerEl = $("followupQueueBar");
  if (!containerEl || !followupQueue) return;
  if (!state.activeSession) {
    containerEl.classList.add("hidden");
    containerEl.innerHTML = "";
    return;
  }
  const { harness, id } = state.activeSession;
  const key = harness + ":" + id;
  const queue = followupQueue.getQueue(key) || [];
  const paused = Boolean(followupQueue.isPaused(key));
  const sending = followupQueue.isSending(key);
  const s = state.chatDetail?.session || {};
  const isRunning = isSessionRunning(s);
  const firstBtn = $("btnFollowupQueueFirst");
  if (firstBtn) {
    const showFirst = queue.length > 0 && (isRunning || sending);
    firstBtn.hidden = !showFirst;
    firstBtn.disabled = !showFirst || followupSubmitInFlight;
  }
  renderFollowupQueueBar({
    containerEl,
    queue,
    paused,
    isRunning,
    canSteer: !followupSubmitInFlight && Boolean(getFollowupSteeringTurn(harness, id)),
    steerWithImages: harness !== "copilot" && harness !== "antigravity",
    steerTitle: harness === "copilot" ? "把这条消息发送到 Copilot App 当前轮次" : undefined,
    sending: sending || followupSteeringKey === key,
    pauseReason: followupQueue.getPauseReason(key),
    onDelete: (idOrIdx) => {
      followupQueue.remove(key, idOrIdx);
      renderActiveFollowupQueue();
    },
    onMoveUp: (idx) => {
      if (idx > 0) followupQueue.move(key, idx, idx - 1);
      renderActiveFollowupQueue();
    },
    onMoveDown: (idx) => {
      if (idx + 1 < queue.length) followupQueue.move(key, idx, idx + 1);
      renderActiveFollowupQueue();
    },
    onSteerNow: async (itemOrIdx) => {
      const idx = typeof itemOrIdx === "number" ? itemOrIdx : queue.findIndex((q) => q === itemOrIdx || q.id === itemOrIdx?.id);
      const item = typeof itemOrIdx === "object" && itemOrIdx ? itemOrIdx : queue[idx];
      const expectedTurnId = getFollowupSteeringTurn(harness, id);
      if (!item || !expectedTurnId || followupSubmitInFlight || isFollowupQueueSendLocked(key)) return;
      const prompt = item.prompt || item.text || "";
      if ((harness === "copilot" || harness === "antigravity") && (!prompt || item.payload?.images?.length)) return;
      await followupQueue.sendItem(key, item.id, () => sendFollowupPayload({
        harness, id, prompt, images: item.payload?.images,
        ...(expectedTurnId === ANTIGRAVITY_IMPLICIT_STEER_TURN ? { steer: true } : { expectedTurnId }),
      }, { fromQueue: true }), { onChange: renderActiveFollowupQueue });
      await flushQueueCompletion(harness, id);
    },
    onResume: async () => {
      followupQueue.resume(key);
      const curSess = state.chatDetail?.session || {};
      if (isSessionRunning(curSess)) {
        const curTurn = getFollowupActiveTurn(harness, id);
        if (curTurn) followupQueue.bindPendingTurn(key, curTurn, { replace: true });
      }
      renderActiveFollowupQueue();
      if (!isSessionRunning(curSess)) {
        await dispatchNextQueuedFollowup(harness, id);
      }
    },
    onClear: () => {
      followupQueue.clear(key);
      renderActiveFollowupQueue();
    },
  });
}

async function dispatchNextQueuedFollowup(harness, id) {
  if (!followupQueue || !harness || !id) return false;
  const key = harness + ":" + id;
  if (followupQueue.isPaused(key) || isFollowupQueueSendLocked(key)) return false;
  const next = followupQueue.peekNext(key);
  if (!next) return false;
  if (state.activeSession?.harness === harness && state.activeSession?.id === id) {
    renderActiveFollowupQueue();
  }
  const sess =
    (state.activeSession?.harness === harness && state.activeSession?.id === id ? state.chatDetail?.session : null) ||
    state.sessions.find((x) => x.harness === harness && x.id === id) ||
    {};
  const prompt = next.prompt || next.text || "";
  if (!prompt && !next.payload?.images?.length) return false;
  toast("队列自动发送下一条跟进消息");
  const payload = next.payload || {
    harness,
    id,
    sessionKey: sess.sessionKey || undefined,
    agentId: sess.agentId || undefined,
    cwd: sess.cwd || undefined,
    museMode: sess.museMode || undefined,
    contextPreset: sess.contextPreset || undefined,
    prompt,
  };
  const sent = await followupQueue.sendItem(key, next.id,
    () => sendFollowupPayload({ ...payload, harness, id, prompt, expectedTurnId: undefined }, { fromQueue: true }),
    { onChange: renderActiveFollowupQueue }
  );
  await flushQueueCompletion(harness, id);
  return sent;
}

let _railPointerPressedUntil = 0;
let _railScrollingUntil = 0;
let _railFlushTimer = null;

function isRailInteractionBusy() {
  const now = Date.now();
  const astTypingUntil = typeof getAssistantComposerTypingUntil === "function" ? getAssistantComposerTypingUntil() : 0;
  const typingBusy = (typeof _chatTypingUntil !== "undefined" && now < _chatTypingUntil) || now < astTypingUntil;
  const scrollBusy = typeof _chatScrollingUntil !== "undefined" && now < _chatScrollingUntil;
  const imeBusy =
    (typeof _activeImeComposing !== "undefined" && Boolean(_activeImeComposing)) ||
    (typeof isAssistantImeComposing === "function" && isAssistantImeComposing());
  return now < _railPointerPressedUntil || now < _railScrollingUntil || typingBusy || scrollBusy || imeBusy;
}

function scheduleDeferredRailFlush() {
  if (_railFlushTimer) return;
  const now = Date.now();
  const astTypingUntil = typeof getAssistantComposerTypingUntil === "function" ? getAssistantComposerTypingUntil() : 0;
  const typingRem = Math.max(
    typeof _chatTypingUntil !== "undefined" ? _chatTypingUntil - now : 0,
    astTypingUntil - now
  );
  const scrollRem = typeof _chatScrollingUntil !== "undefined" ? _chatScrollingUntil - now : 0;
  const imeBusy =
    (typeof _activeImeComposing !== "undefined" && Boolean(_activeImeComposing)) ||
    (typeof isAssistantImeComposing === "function" && isAssistantImeComposing());
  const waitMs = imeBusy
    ? 220
    : Math.max(16, Math.min(480, Math.max(_railPointerPressedUntil - now, _railScrollingUntil - now, typingRem, scrollRem) + 16));
  _railFlushTimer = setTimeout(() => {
    _railFlushTimer = null;
    if (isRailInteractionBusy()) {
      scheduleDeferredRailFlush();
      return;
    }
    renderSessionRail();
  }, waitMs);
}

function renderSessionRail({ deferIfBusy = false, selectionOnly = false } = {}) {
  const list = $("sessionList");
  if (!list) return;
  if (selectionOnly && list.firstElementChild) {
    syncRailSelection(list);
    return;
  }
  railGroupBySession.clear();
  if (deferIfBusy && isRailInteractionBusy()) {
    scheduleDeferredRailFlush();
    return;
  }

  const runningCount = state.sessions.filter(isSessionRunning).length;
  const waitingCount = state.sessions.filter(isSessionWaitingInput).length;
  const filterBar = $("railFilterBar");
  if (filterBar) {
    for (const pill of filterBar.querySelectorAll("[data-rail-filter]")) {
      const f = pill.dataset.railFilter;
      pill.classList.toggle("is-active", f === state.railFilter);
      if (f === "running") {
        pill.textContent =
          waitingCount > 0
            ? "运行中 (" + runningCount + " · " + waitingCount + "待回)"
            : runningCount > 0
            ? "运行中 (" + runningCount + ")"
            : "运行中";
        pill.classList.toggle("has-waiting", waitingCount > 0);
      }
    }
  }

  const groupBar = $("railGroupBar");
  if (groupBar) {
    for (const btn of groupBar.querySelectorAll("[data-group-mode]")) {
      btn.classList.toggle("is-active", btn.dataset.groupMode === state.railGroupBy);
    }
    const foldBtn = $("btnToggleFoldAll");
    if (foldBtn) {
      foldBtn.classList.toggle("hidden", state.railGroupBy === "flat");
    }
  }

  const q = state.railSearch.trim().toLowerCase();
  const filtered = state.sessions.filter((s) => {
    if (state.railFilter === "running" && !isSessionRunning(s)) return false;
    if (state.railFilter !== "all" && state.railFilter !== "running" && s.harness !== state.railFilter) {
      return false;
    }
    if (!q) return true;
    const hay = [
      s.title,
      s.preview,
      s.progressText,
      s.projectName,
      s.groupName,
      s.cwd,
      s.agentId,
      getHarnessMeta(s.harness).label,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
  filtered.sort((a, b) => {
    const waitDiff = Number(isSessionWaitingInput(b)) - Number(isSessionWaitingInput(a));
    if (waitDiff !== 0) return waitDiff;
    const timeDiff = (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
    if (timeDiff !== 0) return timeDiff;
    return zhCollator ? zhCollator.compare(a.title || "", b.title || "") : 0;
  });

  if ($("railCountLabel")) {
    $("railCountLabel").textContent =
      state.railFilter === "all" && !q
        ? `全部会话 (${state.sessions.length})`
        : `筛选结果 (${filtered.length}/${state.sessions.length})`;
  }

  if (!state.sessions.length) {
    const emptyHtml =
      '<div class="rail-empty">暂未加载到会话。<br/>点击上方「刷新」同步七端历史与运行中会话，或在右侧直接发起新会话。</div>';
    if (lastRenderedRailHtml !== emptyHtml) {
      lastRenderedRailHtml = emptyHtml;
      list.innerHTML = emptyHtml;
    }
    return;
  }
  if (!filtered.length) {
    const emptyFilteredHtml =
      '<div class="rail-empty">未匹配到符合筛选条件的会话。<br/><button type="button" class="text-action" id="btnResetRailFilter" style="margin-top:6px;color:var(--accent)">重置筛选条件</button></div>';
    if (lastRenderedRailHtml !== emptyFilteredHtml) {
      lastRenderedRailHtml = emptyFilteredHtml;
      list.innerHTML = emptyFilteredHtml;
    }
    return;
  }

  const renderSessionCard = (s, { hideGroupChip = false } = {}) => {
    const liveKey = s.harness + ":" + s.id;
    const liveSt = state.liveStream.get(liveKey)?.status;
    const pendingList = getPendingInteractionsForSession(s.harness, s.id);
    const isWait = isSessionWaitingInput(s);
    const waitCount = getPendingCountForSession(s);
    const isRun = isSessionRunning(s);
    const isErr = !isRun && (s.status === "error" || liveSt === "error");
    const attState = getSessionAttentionState(s);
    const isUnread = attState === "done-unread" || Boolean(attentionTracker?.isUnread?.(liveKey));
    const attTitle = ATT_LABELS[attState] || attState;
    const proj =
      s.projectName ||
      (s.cwd && !s.cwd.startsWith("__")
        ? s.cwd.split(/[\\/]/).filter(Boolean).pop()
        : s.agentId || (s.harness === "muse" ? "muse.ai" : s.harness === "gemini" ? "Gemini.app" : ""));
    const stepLabel = s.stepCount ? " · " + s.stepCount + "步" : "";
    const cleanTitle = toPlainSummary(s.title || s.preview || "新会话", 64);
    const waitPreview = isWait && pendingList.length ? "待回复：" + summarizeInteractionPrompt(pendingList[0]) : "";
    const cleanProg = waitPreview || (isRun && s.progressText ? toPlainSummary(s.progressText, 80) : "");
    const cleanPrev = !isRun && s.preview ? toPlainSummary(s.preview, 76) : "";
    const subLine = cleanProg
      ? '<div class="si-sub' + (isWait ? " is-waiting-sub" : "") + '">' + esc(cleanProg) + "</div>"
      : cleanPrev && cleanPrev !== cleanTitle
      ? '<div class="si-preview">' + esc(cleanPrev) + "</div>"
      : "";
    const statusHtml = isWait
      ? '<span class="si-waiting">● 待回复' + (waitCount > 1 ? " (" + waitCount + ")" : "") + "</span>"
      : isRun
      ? '<span class="si-running">● 执行中' + esc(stepLabel) + "</span>"
      : isErr
      ? '<span class="si-error">● 报错</span>'
      : "<span>" + esc(fmtTime(s.updatedAtMs)) + "</span>";
    const badgeLabel = getHarnessMeta(s.harness).shortLabel || s.harness;
    const syncTag = String(s.harness || "").startsWith("remote:")
      ? "远端节点"
      : s.harness === "muse" || s.origin === "cloud"
      ? "云端联动"
      : s.harness === "gemini"
      ? "桌面同步"
      : s.origin === "windows"
      ? "远端同步"
      : s.origin === "mac" || s.origin === "desktop"
      ? "桌面同步"
      : "本台发起";
    const canDelete = s.harness === "muse" || s.harness === "gemini" || s.origin === "hub";
    const groupChipHtml =
      !hideGroupChip && s.groupName
        ? '<span class="si-group-chip" style="--gc:' +
          esc(groupColorHex(s.groupColor)) +
          '"><i></i>' +
          esc(s.groupName) +
          "</span>"
        : "";
    const pinBtnHtml =
      '<button type="button" class="si-act-btn si-pin' +
      (s.pinned ? " is-pinned" : "") +
      '" data-pin-harness="' +
      esc(s.harness) +
      '" data-pin-id="' +
      esc(s.id) +
      '" title="' +
      (s.pinned ? "取消置顶" : "置顶会话") +
      '">' +
      (s.pinned ? "★" : "☆") +
      "</button>";
    const grpBtnHtml =
      '<button type="button" class="si-act-btn si-grp' +
      (s.groupId ? " has-group" : "") +
      '" data-grp-harness="' +
      esc(s.harness) +
      '" data-grp-id="' +
      esc(s.id) +
      '" title="' +
      (s.groupName ? "分组：" + esc(s.groupName) + "（点击切换）" : "归入自定义分组") +
      '">📁</button>';
    const delHtml = canDelete
      ? '<button type="button" class="si-act-btn si-del" data-del-harness="' +
        esc(s.harness) +
        '" data-del-id="' +
        esc(s.id) +
        '" title="' +
        (s.harness === "muse"
          ? "删除 Muse 会话"
          : s.harness === "gemini"
          ? "删除 Gemini 会话记录"
          : "移除工作台置顶记录（保留 Mac 原记录）") +
        '">✕</button>'
      : "";
    const unreadBtnHtml =
      '<button type="button" class="si-act-btn si-unread-btn' +
      (isUnread ? " is-unread" : "") +
      '" data-unread-harness="' +
      esc(s.harness) +
      '" data-unread-id="' +
      esc(s.id) +
      '" title="' +
      (isUnread ? "标为已读" : "标为未读") +
      '">' +
      (isUnread ? "●" : "○") +
      "</button>";
    return (
      '<div class="session-item' +
      (s.pinned ? " is-pinned-item" : "") +
      (isWait ? " is-waiting-input" : "") +
      (isUnread ? " is-unread" : "") +
      '" role="button" tabindex="0" data-harness="' +
      esc(s.harness) +
      '" data-id="' +
      esc(s.id) +
      '">' +
      '<div class="si-top">' +
      '<div class="si-badges-left"><span class="att-glyph is-' +
      esc(attState) +
      '" title="' +
      esc(attTitle) +
      '" aria-label="' +
      esc(attTitle) +
      '"></span><span class="si-badge ' +
      esc(s.harness) +
      '">' +
      esc(badgeLabel) +
      "</span>" +
      groupChipHtml +
      "</div>" +
      '<div class="si-actions">' +
      unreadBtnHtml +
      pinBtnHtml +
      grpBtnHtml +
      delHtml +
      "</div>" +
      "</div>" +
      '<div class="si-title">' +
      esc(cleanTitle) +
      "</div>" +
      subLine +
      '<div class="si-meta"><span>' +
      esc(proj ? proj + " · " + syncTag : syncTag) +
      "</span>" +
      statusHtml +
      "</div></div>"
    );
  };

  const sections = buildSessionGroups(filtered, {
    groupBy: state.railGroupBy,
    groups: state.groups,
    isRunningFn: isSessionRunning,
    harnessLabels: {
      codex: "Codex",
      openclaw: "OpenClaw",
      copilot: "GitHub Copilot",
      antigravity: "反重力 Antigravity",
      muse: "Muse",
      claude: "Claude Code",
      gemini: "Gemini 桌面",
    },
  });
  const searching = Boolean(q);
  const cardRow = (session, hideGroupChip = false) => ({
    key: "session:" + session.harness + ":" + session.id,
    html: renderSessionCard(session, { hideGroupChip }),
  });
  const railRows = sections.flatMap((sec) => {
    if (sec.kind === "flat") return sec.items.map((session) => cardRow(session));
    const isCollapsed = !searching && Boolean(state.collapsedGroups?.[sec.key]);
    for (const session of sec.items) railGroupBySession.set(session.harness + ":" + session.id, sec.key);
    const groupHtml =
      '<div class="rail-group' +
      (sec.kind === "running" ? " is-running-group" : "") +
      '" data-group-section="' + esc(sec.key) + '"></div>';
    const headerHtml =
      '<button type="button" class="rail-group-head" data-toggle-group="' +
      esc(sec.key) +
      '" aria-expanded="' +
      (isCollapsed ? "false" : "true") +
      '">' +
      '<span class="rg-caret">' +
      (isCollapsed ? "▸" : "▾") +
      "</span>" +
      '<span class="rg-dot" style="color:' +
      esc(sec.colorHex || "var(--text-3)") +
      '">' +
      esc(sec.icon || "•") +
      "</span>" +
      '<span class="rg-label">' +
      esc(sec.label) +
      "</span>" +
      (sec.runningCount > 0 ? '<span class="rg-live-pulse" title="组内有运行中会话"></span>' : "") +
      '<span class="rg-count">' +
      sec.items.length +
      "</span>" +
      "</button>";
    const children = [{ key: "header", html: headerHtml }];
    if (!isCollapsed) {
      children.push({
        key: "body",
        html: '<div class="rail-group-body"></div>',
        children: sec.items.length
          ? sec.items.map((session) => cardRow(session, sec.isCustomGroup))
          : [{ key: "empty", html: '<div class="rail-group-empty">暂无会话，点击任意会话上的 📁 即可归入</div>' }],
      });
    }
    return [{ key: "group:" + sec.key, html: groupHtml, collapsed: isCollapsed, children }];
  });
  lastRenderedRailHtml = "";
  patchSessionRail(list, railRows);
  syncRailSelection(list);
}

const railGroupBySession = new Map();

function syncRailSelection(list) {
  const previousCard = list.querySelector?.(".session-item.is-active");
  const previousGroup = list.querySelector?.(".rail-group.has-active");
  const current = state.activeSession;
  let card;
  let group;
  if (current && list.querySelector) {
    const { harness, id } = current;
    card = list.querySelector(`.session-item[data-harness="${CSS.escape(harness)}"][data-id="${CSS.escape(id)}"]`);
    const groupKey = railGroupBySession.get(harness + ":" + id);
    if (groupKey) group = list.querySelector(`[data-group-section="${CSS.escape(groupKey)}"]`);
  }
  if (previousCard !== card) {
    previousCard?.classList.remove("is-active");
    card?.classList.add("is-active");
  }
  if (previousGroup !== group) {
    previousGroup?.classList.remove("has-active");
    group?.classList.add("has-active");
  }
}


function extractMuseUrl(detail) {
  if (!detail) return "";
  const s = detail.session || {};
  const candidates = [s.externalUrl, s.artifactUrl];
  for (const c of candidates) {
    if (typeof c === "string" && /^https?:\/\//i.test(c.trim()) && c.trim() !== "https://muse.ai") {
      return c.trim();
    }
  }
  const artifacts = Array.isArray(detail.artifacts) ? detail.artifacts : [];
  for (const a of artifacts) {
    const direct = a?.url || a?.externalUrl || (typeof a?.path === "string" && /^https?:\/\//i.test(a.path) ? a.path : "");
    if (direct && /^https?:\/\//i.test(direct.trim())) return direct.trim();
    const inContent = String(a?.content || a?.summary || "").match(/https:\/\/(?:[a-z0-9-]+\.)?muse\.ai\/[^\s)"'<>\]]+/i);
    if (inContent) return inContent[0];
  }
  if (s.harness === "muse") {
    for (const m of detail.messages || []) {
      const found = String(m?.text || "").match(/https:\/\/(?:[a-z0-9-]+\.)?muse\.ai\/[^\s)"'<>\]]+/i);
      if (found) return found[0];
    }
    const fallback = s.externalUrl || s.artifactUrl || s.museUrl || "";
    if (typeof fallback === "string" && /^https?:\/\//i.test(fallback.trim())) return fallback.trim();
  }
  return "";
}

function updateJumpBottomButton({ markNew = false } = {}) {
  const vp = $("messagesViewport");
  const wrap = $("jumpBottomWrap");
  const btn = $("btnJumpBottom");
  if (!vp || !wrap || !btn) return;
  const distFromBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
  if (distFromBottom <= 60) {
    renderedChatState.hasUnseenUpdates = false;
    wrap.classList.add("hidden");
    btn.classList.remove("has-new");
    btn.textContent = "↓ 回到底部";
    return;
  }
  if (markNew) {
    renderedChatState.hasUnseenUpdates = true;
  }
  const shouldShow = renderedChatState.hasUnseenUpdates || distFromBottom > 180;
  wrap.classList.toggle("hidden", !shouldShow);
  btn.classList.toggle("has-new", renderedChatState.hasUnseenUpdates);
  btn.textContent = renderedChatState.hasUnseenUpdates ? "↓ 有新进展 · 跳到底部" : "↓ 回到底部";
}

function syncLiveStreamFromDetail(harness, id, detail) {
  if (!harness || !id || !detail) return;
  const key = harness + ":" + id;
  if (detail.liveRun && (detail.liveRun.status === "running" || detail.liveRun.status === "waiting_input")) {
    const prevLive = state.liveStream.get(key);
    state.liveStream.set(key, {
      runId: detail.liveRun.runId,
      turnId: detail.liveRun.turnId || detail.activeTurnId,
      text: detail.liveRun.assistantText || "",
      reasoning: detail.liveRun.reasoningText || "",
      tools: detail.liveRun.tools || [],
      status: detail.liveRun.status,
      startedAtMs: detail.liveRun.startedAtMs || detail.session?.createdAtMs || Date.now(),
      ...(prevLive?.localStartedAtMs ? { localStartedAtMs: prevLive.localStartedAtMs } : {}),
    });
    return;
  }
  const s = detail.session;
  if (s && s.status !== "running" && s.status !== "waiting_input") {
    const curLive = state.liveStream.get(key);
    const recentlyStarted = Boolean(curLive?.localStartedAtMs && Date.now() - Number(curLive.localStartedAtMs) < 5000);
    if (!recentlyStarted) {
      state.liveStream.delete(key);
      const idx = state.sessions.findIndex((x) => x.harness === harness && x.id === id);
      if (idx >= 0) {
        state.sessions[idx] = { ...state.sessions[idx], status: s.status };
      }
    }
  }
}

function isActiveJobStatus(status) {
  return status === "running" || status === "waiting_input";
}

function applyActiveSessionSummary(session, turnState = {}) {
  const active = state.activeSession;
  const current = state.chatDetail?.session;
  if (!active || current?.harness !== active.harness || current.id !== active.id) return;
  const live = state.liveStream.get(active.harness + ":" + active.id);
  if (session.status && !isActiveJobStatus(session.status) &&
      (isActiveJobStatus(current.status) || isActiveJobStatus(live?.status) ||
        (turnState.terminalTurnId && turnState.terminalTurnId !== state.chatDetail.terminalTurnId))) {
    // An idle summary can arrive before the messages for that terminal turn.
    void refreshActiveSessionInPlace(active.harness, active.id);
    return;
  }
  state.chatDetail.session = { ...current, ...session };
  if (Object.hasOwn(turnState, "activeTurnId")) state.chatDetail.activeTurnId = turnState.activeTurnId;
  if (Object.hasOwn(turnState, "canSteer")) state.chatDetail.canSteer = turnState.canSteer;
  if (Object.hasOwn(turnState, "canInterrupt")) state.chatDetail.canInterrupt = turnState.canInterrupt;
  if (Object.hasOwn(turnState, "desktopRegistered")) state.chatDetail.desktopRegistered = turnState.desktopRegistered;
  if (Object.hasOwn(turnState, "desktopLiveBridge")) state.chatDetail.desktopLiveBridge = turnState.desktopLiveBridge;
  scheduleActiveChatRender();
}

function reconcileFetchedSessionDetail(
  key,
  detail,
  { prevDetail = state.chatDetail, transcriptAdvanced = false, stateAdvanced = false, expandedFull = false } = {}
) {
  if (!detail || typeof detail !== "object") return { skip: true, detail };
  let next = detail;
  if (typeof retainObservedTranscriptTail === "function") {
    next = retainObservedTranscriptTail(prevDetail, next);
  }
  const incomingMsgs = Array.isArray(next.messages) ? next.messages : [];
  const prevMsgs = Array.isArray(prevDetail?.messages) ? prevDetail.messages : null;
  if (transcriptAdvanced && prevMsgs && prevMsgs.length > 0) {
    const mergeHint = {
      hasMoreMessages: prevDetail.hasMoreMessages !== false || incomingMsgs.length > prevMsgs.length,
    };
    const mergedMsgs =
      typeof mergeWindowedTranscriptMessages === "function"
        ? mergeWindowedTranscriptMessages(incomingMsgs, prevMsgs, mergeHint)
        : prevMsgs;
    const widerWindow = expandedFull || incomingMsgs.length >= prevMsgs.length;
    const resolvedNoMore =
      expandedFull ||
      (prevDetail.hasMoreMessages === true && next.hasMoreMessages === false && widerWindow);
    if (mergedMsgs === prevMsgs && !resolvedNoMore) {
      return { skip: true, detail: prevDetail };
    }
    const nextTotalCount =
      prevDetail.totalMessageCount != null || next.totalMessageCount != null
        ? Math.max(mergedMsgs.length, Number(prevDetail.totalMessageCount) || 0, Number(next.totalMessageCount) || 0)
        : undefined;
    const nextHasMore = expandedFull
      ? false
      : widerWindow && typeof next.hasMoreMessages === "boolean"
      ? next.hasMoreMessages
      : nextTotalCount != null && mergedMsgs.length >= nextTotalCount
      ? false
      : Boolean(prevDetail.hasMoreMessages);
    next = {
      ...next,
      ...prevDetail,
      session: {
        ...(next.session || {}),
        ...(prevDetail.session || {}),
        updatedAtMs: Math.max(Number(next.session?.updatedAtMs || 0), Number(prevDetail.session?.updatedAtMs || 0)),
      },
      messages: mergedMsgs,
      ...(nextTotalCount !== undefined ? { totalMessageCount: nextTotalCount } : {}),
      hasMoreMessages: nextHasMore,
      activeTurnId: prevDetail.activeTurnId !== undefined ? prevDetail.activeTurnId : (next.activeTurnId || null),
      artifacts: prevDetail.artifacts?.length ? prevDetail.artifacts : (next.artifacts || []),
      ...(prevDetail.links || next.links ? { links: prevDetail.links || next.links } : {}),
    };
  } else {
    if (prevMsgs && incomingMsgs.length > 0 && typeof mergeWindowedTranscriptMessages === "function") {
      const merged = mergeWindowedTranscriptMessages(prevMsgs, incomingMsgs, next);
      if (merged !== incomingMsgs) {
        next = { ...next, messages: merged };
      }
    }
    if (expandedFull) {
      next = { ...next, hasMoreMessages: false };
    }
  }

  if (
    typeof pendingOptimisticUser !== "undefined" &&
    pendingOptimisticUser &&
    pendingOptimisticUser.sessionKey === key &&
    Array.isArray(next.messages)
  ) {
    const optText = String(pendingOptimisticUser.text || "").trim();
    const optImages = Array.isArray(pendingOptimisticUser.images) ? pendingOptimisticUser.images : [];
    const alreadyPresent = next.messages.some((m) => {
      if (m?.role !== "user") return false;
      if (m.id === pendingOptimisticUser.id) return true;
      if (pendingOptimisticUser.priorUserIds?.has?.(m.id)) return false;
      if (optText && String(m.text || "").trim() === optText) return true;
      if (!optText && optImages.length && Array.isArray(m.images) && m.images.length === optImages.length) {
        return m.images.every((im, i) => im?.url && im.url === optImages[i]?.url);
      }
      return false;
    });
    if (!alreadyPresent && (optText || optImages.length)) {
      next = {
        ...next,
        messages: [
          ...next.messages,
          {
            id: pendingOptimisticUser.id,
            role: "user",
            text: optText,
            ...(optImages.length ? { images: optImages } : {}),
            turnId: pendingOptimisticUser.turnId,
            createdAtMs: Date.now(),
          },
        ],
      };
    }
  }

  const live = state.liveStream?.get?.(key);
  const isActive = (st) => st === "running" || st === "waiting_input";
  const liveActive = Boolean(live && isActive(live.status));
  const recentlyStarted = Boolean(live?.localStartedAtMs && Date.now() - Number(live.localStartedAtMs) < 5000);
  const confirmedLiveTurnEnded =
    !recentlyStarted &&
    Boolean(
      next.terminalTurnId &&
        live?.turnId &&
        next.terminalTurnId === live.turnId &&
        next.session &&
        !isActive(next.session.status)
    );
  const shouldKeepLiveActive =
    liveActive &&
    !confirmedLiveTurnEnded &&
    (stateAdvanced ||
      recentlyStarted ||
      isActive(next.session?.status) ||
      Boolean(next.terminalTurnId && live.turnId && live.turnId !== next.terminalTurnId));

  if (shouldKeepLiveActive) {
    const activeStatus =
      (stateAdvanced && prevDetail?.session?.status === "waiting_input") || live.status === "waiting_input"
        ? "waiting_input"
        : isActive(next.session?.status)
        ? next.session.status
        : live.status;
    const activeTurnId =
      (stateAdvanced && prevDetail?.activeTurnId) ||
      live.turnId ||
      next.activeTurnId ||
      prevDetail?.activeTurnId ||
      null;
    const canSteer =
      typeof live.canSteer === "boolean"
        ? live.canSteer
        : stateAdvanced && typeof prevDetail?.canSteer === "boolean"
        ? prevDetail.canSteer
        : typeof next.canSteer === "boolean"
        ? next.canSteer
        : false;
    const canInterrupt =
      stateAdvanced && typeof prevDetail?.canInterrupt === "boolean"
        ? prevDetail.canInterrupt
        : next.canInterrupt ?? true;
    const syncedLiveRun =
      next.liveRun && (!live.runId || !next.liveRun.runId || live.runId === next.liveRun.runId)
        ? {
            ...next.liveRun,
            runId: live.runId || next.liveRun.runId,
            turnId: activeTurnId || next.liveRun.turnId,
            status: activeStatus,
            ...(typeof live.canSteer === "boolean" ? { canSteer: live.canSteer } : {}),
          }
        : undefined;
    next = {
      ...next,
      session: {
        ...(next.session || {}),
        status: activeStatus,
        updatedAtMs: Math.max(Number(next.session?.updatedAtMs || 0), Number(prevDetail?.session?.updatedAtMs || 0)),
      },
      activeTurnId,
      canSteer,
      canInterrupt,
      ...(stateAdvanced && typeof prevDetail?.canReply === "boolean" ? { canReply: prevDetail.canReply } : {}),
      ...(next.liveRun ? (syncedLiveRun ? { liveRun: syncedLiveRun } : { liveRun: null }) : {}),
    };
    if (next.terminalTurnId && (!activeTurnId || next.terminalTurnId !== activeTurnId)) {
      delete next.terminalTurnId;
      delete next.terminalTurnStatus;
      delete next.terminalTurnEndedAtMs;
    }
  } else if (
    stateAdvanced &&
    !recentlyStarted &&
    live &&
    (live.status === "idle" || live.status === "error") &&
    isActive(next.session?.status) &&
    (!next.activeTurnId || !live.turnId || next.activeTurnId === live.turnId)
  ) {
    next = {
      ...next,
      session: {
        ...(next.session || {}),
        status: live.status,
        updatedAtMs: Math.max(Number(next.session?.updatedAtMs || 0), Number(prevDetail?.session?.updatedAtMs || 0)),
      },
      activeTurnId: null,
      liveRun: null,
      canSteer: false,
      canInterrupt: false,
      ...(prevDetail?.terminalTurnId && !next.terminalTurnId
        ? {
            terminalTurnId: prevDetail.terminalTurnId,
            terminalTurnStatus: prevDetail.terminalTurnStatus,
            terminalTurnEndedAtMs: prevDetail.terminalTurnEndedAtMs,
          }
        : {}),
    };
  } else if (
    stateAdvanced &&
    !liveActive &&
    prevDetail?.session &&
    !isActive(prevDetail.session.status) &&
    isActive(next.session?.status) &&
    Number(prevDetail.session.updatedAtMs || 0) >= Number(next.session?.updatedAtMs || 0)
  ) {
    next = {
      ...next,
      session: {
        ...(next.session || {}),
        ...prevDetail.session,
      },
      activeTurnId: null,
      liveRun: null,
      canSteer: false,
      canInterrupt: false,
      ...(prevDetail.terminalTurnId
        ? {
            terminalTurnId: prevDetail.terminalTurnId,
            terminalTurnStatus: prevDetail.terminalTurnStatus,
            terminalTurnEndedAtMs: prevDetail.terminalTurnEndedAtMs,
          }
        : {}),
    };
  }
  return { skip: false, detail: next };
}

function mergeWindowedTranscriptMessages(prevMsgs, nextMsgs, { hasMoreMessages } = {}) {
  if (hasMoreMessages === false || !Array.isArray(prevMsgs) || !Array.isArray(nextMsgs) || nextMsgs.length === 0) {
    return nextMsgs;
  }
  const firstNextId = nextMsgs[0]?.id;
  if (!firstNextId) return nextMsgs;
  const overlapIdx = prevMsgs.findIndex((m) => m && m.id === firstNextId);
  if (overlapIdx > 0) {
    const nextIds = new Set(nextMsgs.map((m) => m?.id).filter(Boolean));
    const prefix = prevMsgs.slice(0, overlapIdx).filter((m) => !nextIds.has(m?.id));
    return prefix.length ? prefix.concat(nextMsgs) : nextMsgs;
  }
  if (overlapIdx < 0 && hasMoreMessages === true) {
    const nextIds = new Set(nextMsgs.map((m) => m?.id).filter(Boolean));
    const nonOptPrev = prevMsgs.filter((m) => m && !m.optimistic && !nextIds.has(m.id));
    if (nonOptPrev.length > 0) {
      const lastPrevTs = Number(nonOptPrev[nonOptPrev.length - 1]?.createdAtMs || 0);
      const firstNextTs = Number(nextMsgs[0]?.createdAtMs || 0);
      if (!(lastPrevTs > 0 && firstNextTs > 0 && lastPrevTs > firstNextTs)) {
        return nonOptPrev.concat(nextMsgs);
      }
    }
  }
  if (overlapIdx === 0 && prevMsgs.length > nextMsgs.length) {
    const prevIdxById = new Map();
    for (let i = 0; i < prevMsgs.length; i++) {
      const id = prevMsgs[i]?.id;
      if (id && !prevIdxById.has(id)) prevIdxById.set(id, i);
    }
    const nextIds = new Set(nextMsgs.map((m) => m?.id).filter(Boolean));
    const merged = [];
    let lastPrevIdx = -1;
    let preservedAny = false;
    for (let i = 0; i < nextMsgs.length; i++) {
      const item = nextMsgs[i];
      const pIdx = item?.id && prevIdxById.has(item.id) ? prevIdxById.get(item.id) : -1;
      if (pIdx > lastPrevIdx && lastPrevIdx >= 0) {
        for (let k = lastPrevIdx + 1; k < pIdx; k++) {
          const mid = prevMsgs[k];
          if (mid && (mid.role === "tool" || mid.role === "reasoning") && !(mid.id && nextIds.has(mid.id))) {
            merged.push(mid);
            preservedAny = true;
          }
        }
      }
      merged.push(item);
      if (pIdx >= 0) lastPrevIdx = Math.max(lastPrevIdx, pIdx);
    }
    return preservedAny ? merged : nextMsgs;
  }
  return nextMsgs;
}

async function refreshActiveSessionInPlace(harness, id, { skipNativeQueueReconcile = false, limit = "all" } = {}) {
  const key = harness + ":" + id;
  if (activeSessionRefreshInFlight.key === key && activeSessionRefreshInFlight.promise) {
    return activeSessionRefreshInFlight.promise;
  }
  const reqSeq = sessionLoadSeq;
  const transcriptSeq = activeTranscriptSeq;
  const stateSeq = activeSessionStateSeq;
  const interactionRevision = state.interactionRevision;
  const expandedFull = String(limit) === "all";
  const task = (async () => {
    try {
      const incoming = await api("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(id) + "?limit=" + limit);
      if (reqSeq !== sessionLoadSeq || state.activeSession?.harness !== harness || state.activeSession?.id !== id) return;
      const reconciled = reconcileFetchedSessionDetail(key, incoming, {
        prevDetail: state.chatDetail,
        transcriptAdvanced: transcriptSeq !== activeTranscriptSeq,
        stateAdvanced: stateSeq !== activeSessionStateSeq,
        expandedFull,
      });
      if (reconciled.skip) return;
      const detail = reconciled.detail;
      state.chatDetail = detail;
      cacheSessionDetail(key, detail);
      reconcileSessionInteractions(harness, id, detail, interactionRevision);
      syncLiveStreamFromDetail(harness, id, detail);
      renderSessionRail({ deferIfBusy: true });
      renderGlobalInteractionBanner();
      scheduleActiveChatRender();
      renderChatControlsBar();
      if (!skipNativeQueueReconcile) void reconcileNativeQueue(harness, id, detail);
    } catch {}
  })();
  activeSessionRefreshInFlight = { key, promise: task };
  try {
    return await task;
  } finally {
    if (activeSessionRefreshInFlight.promise === task) {
      activeSessionRefreshInFlight = { key: "", promise: null };
    }
  }
}

async function openSession(harness, id, { syncHash = true } = {}) {
  const prevKey = state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "";
  const nextKey = harness + ":" + id;
  const sameSession = state.activeSession?.harness === harness && state.activeSession?.id === id;
  if (sameSession && activeSessionLoadInFlight.key === nextKey && activeSessionLoadInFlight.promise) {
    return activeSessionLoadInFlight.promise;
  }
  if (!sameSession) {
    if (typeof followupVoice !== "undefined") followupVoice?.stop({ silent: true });
    if (typeof launchVoice !== "undefined") launchVoice?.stop({ silent: true });
  }
  if (!sameSession) flushPreviewPersist();
  if (!sameSession && prevKey && $("followupInput")) {
    draftHistoryStore?.saveDraft?.(prevKey, $("followupInput").value || "");
  }
  if (!sameSession) composerAssist?.close();
  if (activeSessionAbortCtrl) {
    try {
      activeSessionAbortCtrl.abort();
    } catch {}
  }
  activeSessionAbortCtrl = new AbortController();
  const reqSeq = ++sessionLoadSeq;
  const transcriptSeq = activeTranscriptSeq;
  const stateSeq = activeSessionStateSeq;
  const interactionRevision = state.interactionRevision;
  state.activeSession = { harness, id };
  followupImages?.update();
  followupQuotes?.update?.();
  selectionQuotePopover?.hide?.();
  const markedRead = attentionTracker?.markRead?.(nextKey);
  refreshActivityUi();
  sendSseFocus();
  if (syncHash) {
    syncHashRoute({ view: "session", harness, sessionId: id });
  }
  document.documentElement.setAttribute("data-accent", harness);
  $("heroStage").classList.add("hidden");
  const chatStage = $("chatStage");
  chatStage.classList.remove("hidden", "retain-transcript-layout");
  chatStage.removeAttribute("inert");
  chatStage.removeAttribute("aria-hidden");
  $("sessionRail").classList.remove("is-open");
  $("drawerBackdrop").classList.remove("is-open");
  renderSessionRail({ selectionOnly: true });
  if (markedRead) scheduleRailRender();
  renderGlobalInteractionBanner();
  renderInteractionDock({ force: !sameSession });

  const cachedDetail = !sameSession ? sessionDetailCache.get(nextKey) : null;
  const hiddenDetail = renderedChatState.hiddenDetail;
  const reuseVisibleTranscript = Boolean(cachedDetail && renderedChatState.sessionKey === nextKey &&
    hiddenDetail === cachedDetail);
  delete renderedChatState.hiddenDetail;
  if (hiddenDetail && !reuseVisibleTranscript) {
    for (const id of ["planProgressStrip", "promptJumpRail"]) {
      const element = $(id);
      element?.classList.add("hidden");
      element?.replaceChildren();
    }
  }

  const preview = !sameSession && !cachedDetail ? loadSessionPreview(nextKey) : null;
  let previewWasScrolled = false;
  let retainedFirstPaint = null;
  if (!sameSession) {
    renderCopilotDesktopLink();
    diffDrawer?.close?.();
    crossHarnessCtrl?.close?.();
    if (!reuseVisibleTranscript) {
      renderedChatState = { sessionKey: "", rows: [], hasUnseenUpdates: false };
    }
    lastArtifactsSig = "";
    lastChatSyncReceiptSig = "";
    lastChatMobileMetaSig = "";
    lastLiveProgressSig = "";
    lastLineageSig = "";
    setChatHeaderExpanded(false);
    pendingOptimisticUser = null;
    resetFollowupHistory();
    state.followupOverrides = {};
    state.chatControlState = {
      sessionKey: harness + ":" + id,
      baselineModel: "",
      baselineEffort: "",
      baselinePermission: "",
      dirty: {},
    };
    lastChatControlsSig = "";
    renderFollowupModeChips();
    $("jumpBottomWrap")?.classList.add("hidden");
    $("artifactsDrawer")?.classList.add("hidden");
    $("chatLineageStrip")?.classList.add("hidden");
    if ($("chatLineageStrip")) $("chatLineageStrip").innerHTML = "";
    const savedDraft = draftHistoryStore?.loadDraft?.(nextKey) || "";
    if ($("followupInput")) {
      $("followupInput").value = savedDraft;
      $("followupInput").style.height = "";
    }
    renderActiveFollowupQueue();
    if (cachedDetail) {
      state.chatDetail = cachedDetail;
      reconcileSessionInteractions(harness, id, cachedDetail, interactionRevision);
      syncLiveStreamFromDetail(harness, id, cachedDetail);
      if (reuseVisibleTranscript) {
        // The mounted transcript can paint immediately. Reconcile its controls
        // and incoming data after that frame instead of doing both in the click.
        retainedFirstPaint = new Promise((resolve) => {
          const finish = () => {
            clearTimeout(fallback);
            resolve();
          };
          const fallback = setTimeout(finish, 60);
          requestAnimationFrame(() => requestAnimationFrame(finish));
        });
        void retainedFirstPaint.then(() => {
          if (reqSeq === sessionLoadSeq && state.chatDetail === cachedDetail) {
            renderActiveChat({ scrollToBottom: true });
          }
        });
      } else {
        renderActiveChat({ scrollToBottom: true });
      }
    } else {
      state.chatDetail = null;
      $("chatTitle").textContent = preview?.title ||
        state.sessions.find((item) => item.harness === harness && item.id === id)?.title || "会话";
      showSessionPreview(preview);
      if (preview) {
        const viewport = $("messagesViewport");
        const markPreviewScrolled = () => { previewWasScrolled = true; };
        for (const event of ["wheel", "touchmove", "pointerdown", "keydown"]) {
          viewport.addEventListener(event, markPreviewScrolled, { once: true, passive: true, signal: activeSessionAbortCtrl.signal });
        }
        scrollTranscriptToBottom(viewport, () => reqSeq === sessionLoadSeq && !state.chatDetail && !previewWasScrolled);
      }
    }
  }
  const loadTask = (async () => {
    try {
      const incoming = await api("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(id) + "?limit=all", {
        signal: activeSessionAbortCtrl.signal,
      });
      if (retainedFirstPaint) await retainedFirstPaint;
      if (reqSeq !== sessionLoadSeq || state.activeSession?.harness !== harness || state.activeSession?.id !== id) return;
      const transcriptAdvanced = transcriptSeq !== activeTranscriptSeq;
      const stateAdvanced = stateSeq !== activeSessionStateSeq;
      const liveNow = state.liveStream?.get?.(nextKey);
      const detailActive = Boolean(
        incoming?.liveRun || incoming?.session?.status === "running" || incoming?.session?.status === "waiting_input"
      );
      if (
        !state.chatDetail &&
        stateAdvanced &&
        !transcriptAdvanced &&
        !liveNow &&
        (!Array.isArray(incoming?.messages) || incoming.messages.length === 0) &&
        !detailActive
      ) {
        void refreshActiveSessionInPlace(harness, id);
        return;
      }
      const reconciled = reconcileFetchedSessionDetail(nextKey, incoming, {
        prevDetail: state.chatDetail,
        transcriptAdvanced,
        stateAdvanced,
        expandedFull: true,
      });
      if (reconciled.skip) return;
      const detail = reconciled.detail;
      state.chatDetail = detail;
      cacheSessionDetail(nextKey, detail);
      reconcileSessionInteractions(harness, id, detail, interactionRevision);
      syncLiveStreamFromDetail(harness, id, detail);
      scheduleRailRender();
      renderGlobalInteractionBanner();
      const viewport = $("messagesViewport");
      const preservePreviewOffset = preview && previewWasScrolled && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 96;
      const oldScrollTop = viewport.scrollTop;
      if (sameSession && deferBusyChatRender()) {
        // User is actively typing in this session; flush once typing pauses.
      } else {
        renderActiveChat({ scrollToBottom: !sameSession && !cachedDetail && !preservePreviewOffset });
        if (preservePreviewOffset) viewport.scrollTop = oldScrollTop;
      }
      void reconcileNativeQueue(harness, id, detail);
    } catch (err) {
      if (err?.name === "AbortError" || reqSeq !== sessionLoadSeq) return;
      if (state.chatDetail) return;
      if (preview && err.status !== 404 && err.status !== 403 && err.message !== "AUTH_REQUIRED") {
        const status = $("chatPreviewStatus");
        if (status) status.textContent = "暂未同步 · 显示上次读取的记录";
        return;
      }
      if (preview) {
        try { clearTranscriptPreview(window.sessionStorage); } catch {}
      }
      renderedChatState = { sessionKey: "", rows: [], hasUnseenUpdates: false };
      $("messagesViewport").innerHTML =
        '<div class="msg-row"><div class="msg-bubble">读取失败：' + esc(err.message) + "</div></div>";
    }
  })();
  activeSessionLoadInFlight = { key: nextKey, promise: loadTask };
  try {
    return await loadTask;
  } finally {
    if (activeSessionLoadInFlight.promise === loadTask) {
      activeSessionLoadInFlight = { key: "", promise: null };
    }
  }
}

const SESSION_DETAIL_CACHE_MAX = 24;
const sessionDetailCache = new Map();

const PREVIEW_PERSIST_DEBOUNCE_MS = 1500;
let _previewPersistTimer = null;
let _previewPersistPending = null;

function flushPreviewPersist() {
  if (_previewPersistTimer) {
    clearTimeout(_previewPersistTimer);
    _previewPersistTimer = null;
  }
  const pending = _previewPersistPending;
  _previewPersistPending = null;
  if (!pending) return;
  try { saveTranscriptPreview(window.sessionStorage, authenticatedUsername, pending.key, pending.detail); } catch {}
}

function schedulePreviewPersist(key, detail) {
  _previewPersistPending = { key, detail };
  if (_previewPersistTimer) clearTimeout(_previewPersistTimer);
  _previewPersistTimer = setTimeout(() => {
    _previewPersistTimer = null;
    const pending = _previewPersistPending;
    _previewPersistPending = null;
    if (!pending) return;
    try { saveTranscriptPreview(window.sessionStorage, authenticatedUsername, pending.key, pending.detail); } catch {}
  }, PREVIEW_PERSIST_DEBOUNCE_MS);
}

function loadSessionPreview(key) {
  try { return readTranscriptPreview(window.sessionStorage, authenticatedUsername, key); }
  catch { return null; }
}

function showSessionPreview(preview) {
  const viewport = $("messagesViewport");
  // History is readable immediately. Sending and interaction controls wait for live session state.
  syncFollowupSendDisabled($("btnFollowupSend"));
  const queueBtn = $("btnFollowupQueue");
  if (queueBtn) {
    queueBtn.hidden = true;
    queueBtn.disabled = true;
  }
  $("chatControlsBar")?.classList.add("hidden");
  $("liveProgressStrip")?.classList.add("hidden");
  $("chatSyncReceipt").textContent = "";
  $("chatMobileMeta").textContent = "";
  for (const id of ["btnStopRun", "btnOpenDiff", "btnOpenMuseLink", "btnArtifactsToggle"]) {
    $(id)?.classList.add("hidden");
  }
  const messages = preview?.messages.map(({ role, text, partial }) =>
    '<div class="msg-row' + (role === "user" ? " user" : "") + '"><div class="msg-bubble markdown-body">' +
      (partial ? '<p>缓存末尾 · 完整内容正在同步</p><pre>' + esc(text.slice(-2_000)) + '</pre>' :
        renderMarkdown(text, { cachePreview: true })) + "</div></div>"
  ).join("") || "";
  viewport.innerHTML = messages +
    '<div class="msg-row"><div class="msg-bubble" id="chatPreviewStatus" role="status">' +
    (preview ? "显示上次读取的记录 · 正在更新…" : "正在同步会话内容…") + "</div></div>";
  viewport.scrollTop = 0;
}

function cacheSessionDetail(key, detail) {
  if (!key || !detail || typeof detail !== "object") return;
  if (sessionDetailCache.has(key)) sessionDetailCache.delete(key);
  sessionDetailCache.set(key, detail);
  if (state.activeSession && key === state.activeSession.harness + ":" + state.activeSession.id) {
    schedulePreviewPersist(key, detail);
  }
  while (sessionDetailCache.size > SESSION_DETAIL_CACHE_MAX) {
    const oldest = sessionDetailCache.keys().next().value;
    if (oldest === undefined) break;
    sessionDetailCache.delete(oldest);
  }
}

function showHeroLaunchpad({ syncHash = true } = {}) {
  flushPreviewPersist();
  if (state.activeSession && $("followupInput")) {
    draftHistoryStore?.saveDraft?.(state.activeSession.harness + ":" + state.activeSession.id, $("followupInput").value || "");
  }
  if (activeSessionAbortCtrl) {
    try {
      activeSessionAbortCtrl.abort();
    } catch {}
    activeSessionAbortCtrl = null;
  }
  const keepTranscriptMounted = Boolean(state.chatDetail?.session && state.activeSession &&
    renderedChatState.sessionKey === state.activeSession.harness + ":" + state.activeSession.id);
  if (keepTranscriptMounted) renderedChatState.hiddenDetail = state.chatDetail;
  sessionLoadSeq += 1;
  state.activeSession = null;
  state.chatDetail = null;
  state.activeRunStartedAtMs = 0;
  state.followupOverrides = {};
  resetFollowupHistory();
  pendingOptimisticUser = null;
  lastArtifactsSig = "";
  lastChatSyncReceiptSig = "";
  lastChatMobileMetaSig = "";
  lastLiveProgressSig = "";
  lastLineageSig = "";
  setChatHeaderExpanded(false);
  sendSseFocus();
  diffDrawer?.close?.();
  crossHarnessCtrl?.close?.();
  $("chatLineageStrip")?.classList.add("hidden");
  if ($("chatLineageStrip")) $("chatLineageStrip").innerHTML = "";
  state.chatControlState = {
    sessionKey: "",
    baselineModel: "",
    baselineEffort: "",
    baselinePermission: "",
    dirty: {},
  };
  lastChatControlsSig = "";
  if ($("chatControlsBar")) {
    $("chatControlsBar").classList.add("hidden");
    $("chatControlsBar").innerHTML = "";
  }
  if (!keepTranscriptMounted) {
    $("planProgressStrip")?.classList.add("hidden");
    if ($("planProgressStrip")) $("planProgressStrip").innerHTML = "";
  }
  $("followupQueueBar")?.classList.add("hidden");
  if ($("followupQueueBar")) $("followupQueueBar").innerHTML = "";
  if (!keepTranscriptMounted) {
    $("promptJumpRail")?.classList.add("hidden");
    if ($("promptJumpRail")) $("promptJumpRail").innerHTML = "";
  }
  renderFollowupModeChips();
  composerAssist?.close();
  if (!keepTranscriptMounted) {
    renderedChatState = { sessionKey: "", rows: [], hasUnseenUpdates: false };
  }
  lastInteractionDockSig = "";
  $("interactionDock")?.classList.add("hidden");
  if ($("interactionDock")) $("interactionDock").innerHTML = "";
  lastInteractionDockSig = "";
  $("jumpBottomWrap")?.classList.add("hidden");
  document.documentElement.setAttribute("data-accent", state.selectedHarness);
  const chatStage = $("chatStage");
  chatStage.classList.toggle("retain-transcript-layout", Boolean(keepTranscriptMounted));
  chatStage.setAttribute("inert", "");
  chatStage.setAttribute("aria-hidden", "true");
  chatStage.classList.add("hidden");
  $("heroStage").classList.remove("hidden");
  if (syncHash && state.activeView === "launchpad") {
    syncHashRoute({ view: "launchpad" });
  }
  renderSessionRail({ selectionOnly: true });
  renderGlobalInteractionBanner();
}

function renderFollowupModeChips() {
  const box = $("followupModeChips");
  if (!box) return;
  const entries = Object.entries(state.followupOverrides || {});
  if (!entries.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  box.classList.remove("hidden");
  box.innerHTML = entries
    .map(
      ([k, v]) =>
        '<span class="fm-chip"><span>' +
        esc(v.label || v.value) +
        '</span><button type="button" data-clear-override="' +
        esc(k) +
        '" title="取消该项">✕</button></span>'
    )
    .join("");
}

let lastChatControlsSig = "";

function buildChatModelOptionsHtml(harness, models, selectedModelId, isCustomOption) {
  const chunks = [];
  if (!selectedModelId) {
    chunks.push('<option value="" selected>保持原会话模型</option>');
  } else if (isCustomOption) {
    const customLabel = resolveFriendlyModelLabel(selectedModelId, models) || selectedModelId;
    chunks.push('<option value="' + esc(selectedModelId) + '" selected>' + esc(customLabel) + " (当前会话)</option>");
  }
  if (harness === "antigravity") {
    const byGroup = new Map();
    for (const m of models) {
      const g = m.group || "Models";
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(m);
    }
    for (const [grp, list] of byGroup.entries()) {
      chunks.push(
        '<optgroup label="' +
          esc(grp) +
          '">' +
          list
            .map(
              (m) =>
                '<option value="' +
                esc(m.id) +
                '"' +
                (!isCustomOption && m.id === selectedModelId ? " selected" : "") +
                ">" +
                esc(m.displayName || m.rawLabel || m.id) +
                "</option>"
            )
            .join("") +
          "</optgroup>"
      );
    }
  } else if (harness === "openclaw") {
    const byProvider = new Map();
    for (const m of models) {
      const p = m.provider || "other";
      if (!byProvider.has(p)) byProvider.set(p, []);
      byProvider.get(p).push(m);
    }
    for (const [prov, list] of byProvider.entries()) {
      chunks.push(
        '<optgroup label="Provider: ' +
          esc(prov) +
          '">' +
          list
            .map(
              (m) =>
                '<option value="' +
                esc(m.id) +
                '"' +
                (!isCustomOption && m.id === selectedModelId ? " selected" : "") +
                ">" +
                esc(formatModelOptionLabel(m)) +
                "</option>"
            )
            .join("") +
          "</optgroup>"
      );
    }
  } else {
    for (const m of models) {
      chunks.push(
        '<option value="' +
          esc(m.id) +
          '"' +
          (!isCustomOption && m.id === selectedModelId ? " selected" : "") +
          ">" +
          esc(formatModelOptionLabel(m)) +
          "</option>"
      );
    }
  }
  return chunks.join("");
}

function updateChatControlHint() {
  const hint = $("chatCtrlHint");
  if (!hint) return;
  const d = state.chatControlState.dirty || {};
  const modelOrEffort = Boolean(d.model || d.effort);
  const perm = Boolean(d.permission);
  if (modelOrEffort && perm) {
    hint.textContent = "下轮将切换为所选模型/档位与权限";
  } else if (perm) {
    hint.textContent = "下轮将切换为所选权限";
  } else if (modelOrEffort) {
    hint.textContent = "下轮将切换为所选模型/档位";
  } else {
    hint.textContent = "沿用本会话模型";
  }
}

function renderChatControlsBar({ force = false } = {}) {
  const bar = $("chatControlsBar");
  if (!bar) return;
  if (!state.activeSession || !state.chatDetail) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    lastChatControlsSig = "";
    return;
  }
  const { harness, id } = state.activeSession;
  if (harness === "muse") {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    lastChatControlsSig = "";
    return;
  }
  const s = state.chatDetail.session || {};
  const sessionKey = harness + ":" + id;
  const cap = state.capabilities?.[harness] || {};
  const fallbackGeminiModels =
    harness === "gemini"
      ? [
          { id: "gemini-auto", displayName: "Gemini (自动/当前)", efforts: [] },
          { id: "gemini-fast", displayName: "Gemini 快速 (Fast)", efforts: [] },
          { id: "gemini-thinking", displayName: "Gemini 思考 (Thinking)", efforts: [] },
          { id: "gemini-pro", displayName: "Gemini Pro", efforts: [] },
        ]
      : [];
  const models = (cap.models?.length ? cap.models : state.models?.[harness]?.length ? state.models[harness] : fallbackGeminiModels) || [];
  const resolved = resolveSessionModelDisplay(harness, s.model, s.reasoningEffort || s.thinking || "", models);
  const permissionControl = getSessionPermissionControl(harness);
  const resolvedPermission = resolveSessionPermission(harness, s);

  if (state.chatControlState.sessionKey !== sessionKey) {
    state.chatControlState = {
      sessionKey,
      baselineModel: resolved.modelId,
      baselineEffort: resolved.effort,
      baselinePermission: resolvedPermission || (permissionControl ? permissionControl.options[0].id : ""),
      dirty: {},
    };
  } else {
    if (!state.chatControlState.dirty?.model && resolved.modelId) {
      state.chatControlState.baselineModel = resolved.modelId;
    }
    if (!state.chatControlState.dirty?.effort && resolved.effort) {
      state.chatControlState.baselineEffort = resolved.effort;
    }
    if (!state.chatControlState.dirty?.permission) {
      if (resolvedPermission) {
        state.chatControlState.baselinePermission = resolvedPermission;
      } else if (!state.chatControlState.baselinePermission && permissionControl) {
        state.chatControlState.baselinePermission = permissionControl.options[0].id;
      }
    }
  }

  const cs = state.chatControlState;
  const dirty = cs.dirty || {};
  // Don't rebuild while user has manually modified controls in this session unless forced
  if (!force && (dirty.model || dirty.effort || dirty.permission) && bar.children.length) {
    bar.classList.remove("hidden");
    return;
  }

  const currentModelId = cs.baselineModel || "";
  const currentEffort = cs.baselineEffort || "";
  const currentPermission = cs.baselinePermission || (permissionControl ? permissionControl.options[0].id : "");
  const isCustomOption = Boolean(currentModelId && !models.some((m) => m.id === currentModelId));
  const sig = JSON.stringify({
    sessionKey,
    currentModelId,
    currentEffort,
    currentPermission,
    modelIds: models.map((m) => m.id),
  });
  if (!force && sig === lastChatControlsSig && bar.children.length) {
    bar.classList.remove("hidden");
    return;
  }
  lastChatControlsSig = sig;

  const mHtml = buildChatModelOptionsHtml(harness, models, currentModelId, isCustomOption);
  const extraHtml = permissionControl
    ? '<div class="cap-field"><label>权限</label><select id="' + permissionControl.chatId + '">' +
      renderSessionPermissionOptions(permissionControl, cap, currentPermission, esc) + "</select></div>"
    : "";

  const effortLabel = harness === "openclaw" ? "思考" : "推理";
  bar.innerHTML = `
    <div class="cap-field"><label>模型</label><select id="chatModel">${mHtml}</select></div>
    <div class="cap-field"><label>${effortLabel}</label><select id="chatEffort"></select></div>
    ${extraHtml}
    <span class="chat-ctrl-hint" id="chatCtrlHint">沿用本会话模型</span>`;
  bar.classList.remove("hidden");

  const syncChatEffort = (preserveCurrent = false) => {
    const modelSel = $("chatModel");
    const effSel = $("chatEffort");
    if (!modelSel || !effSel) return;
    const chosenModel = modelSel.value;
    const mObj = models.find((m) => m.id === chosenModel);
    let efforts = Array.isArray(mObj?.efforts) ? [...mObj.efforts] : [];
    if (!efforts.length && harness === "claude" && chosenModel) efforts = ["low", "medium", "high", "xhigh", "max"];
    if (!efforts.length && harness === "openclaw") efforts = ["off", "low", "medium", "high"];
    const targetEffort = preserveCurrent ? effSel.value : currentEffort;
    if (!efforts.length) {
      effSel.innerHTML =
        '<option value="">' + esc(harness === "antigravity" ? "自动编排" : harness === "gemini" ? "随模式自动" :
          targetEffort ? "保持原档位 · " + (EFFORT_LABELS[targetEffort] || targetEffort) : "保持原档位") + "</option>";
      effSel.disabled = true;
      syncSelectTrigger(effSel);
      return;
    }
    effSel.disabled = false;
    let effectiveSelectedEffort = targetEffort;
    if (effectiveSelectedEffort && !efforts.includes(effectiveSelectedEffort)) {
      if (!preserveCurrent) {
        efforts.push(effectiveSelectedEffort);
      } else {
        effectiveSelectedEffort = mObj?.defaultEffort && efforts.includes(mObj.defaultEffort) ? mObj.defaultEffort : "";
      }
    }
    const opts = ['<option value=""' + (!effectiveSelectedEffort ? " selected" : "") + ">保持原档位</option>"];
    for (const ef of efforts) {
      const sel = effectiveSelectedEffort === ef ? " selected" : "";
      opts.push('<option value="' + esc(ef) + '"' + sel + ">" + esc(EFFORT_LABELS[ef] || ef) + "</option>");
    }
    effSel.innerHTML = opts.join("");
    syncSelectTrigger(effSel);
  };

  syncChatEffort(false);
  enhanceSelects(bar);
  updateChatControlHint();

  $("chatModel")?.addEventListener("change", () => {
    state.chatControlState.dirty.model = $("chatModel").value !== state.chatControlState.baselineModel;
    syncChatEffort(true);
    if ($("chatEffort") && !$("chatEffort").disabled && $("chatEffort").value !== state.chatControlState.baselineEffort) {
      state.chatControlState.dirty.effort = Boolean($("chatEffort").value);
    }
    updateChatControlHint();
  });
  $("chatEffort")?.addEventListener("change", () => {
    state.chatControlState.dirty.effort = $("chatEffort").value !== state.chatControlState.baselineEffort;
    updateChatControlHint();
  });
  if (permissionControl) {
    $(permissionControl.chatId)?.addEventListener("change", (event) => {
      const basePerm = state.chatControlState.baselinePermission || permissionControl.options[0].id;
      state.chatControlState.dirty.permission = event.target.value !== basePerm;
      if (state.followupOverrides[permissionControl.field]) {
        delete state.followupOverrides[permissionControl.field];
        renderFollowupModeChips();
      }
      updateChatControlHint();
    });
  }
}

const mediaLightboxState = { items: [], index: 0, zoomed: false, tempBlobUrl: "" };

function revokeLightboxTempBlob() {
  if (mediaLightboxState.tempBlobUrl) {
    try {
      URL.revokeObjectURL(mediaLightboxState.tempBlobUrl);
    } catch {}
    mediaLightboxState.tempBlobUrl = "";
  }
}

function renderMediaLightboxCurrent() {
  const lb = $("mediaLightbox");
  const img = $("mlbImg");
  const svgStage = $("mlbSvgStage");
  if (!lb || !img || !mediaLightboxState.items.length) return;
  const cur = mediaLightboxState.items[mediaLightboxState.index] || mediaLightboxState.items[0];
  revokeLightboxTempBlob();
  const isSvg = cur.kind === "svg";
  img.classList.toggle("hidden", isSvg);
  svgStage?.classList.toggle("hidden", !isSvg);
  if (isSvg) {
    img.removeAttribute("src");
    if (svgStage) {
      svgStage.innerHTML = cur.svgHtml || "";
      svgStage.classList.toggle("is-zoomed", mediaLightboxState.zoomed);
    }
  } else {
    if (svgStage) svgStage.innerHTML = "";
    img.src = cur.src;
    img.alt = cur.alt || "图像预览";
    img.classList.toggle("is-zoomed", mediaLightboxState.zoomed);
  }
  const titleEl = $("mlbTitle");
  if (titleEl) titleEl.textContent = cur.alt || cur.source || "图像预览";
  const counterEl = $("mlbCounter");
  if (counterEl) {
    const multi = mediaLightboxState.items.length > 1;
    counterEl.classList.toggle("hidden", !multi);
    if (multi) counterEl.textContent = (mediaLightboxState.index + 1) + " / " + mediaLightboxState.items.length;
  }
  const copyEl = $("mlbCopyPath");
  if (copyEl) {
    copyEl.classList.toggle("hidden", !cur.source);
    copyEl.dataset.source = cur.source || "";
  }
  const rawEl = $("mlbOpenRaw");
  if (rawEl) {
    if (isSvg && cur.svgHtml) {
      const blob = new Blob([cur.svgHtml], { type: "image/svg+xml;charset=utf-8" });
      const bUrl = URL.createObjectURL(blob);
      mediaLightboxState.tempBlobUrl = bUrl;
      rawEl.href = bUrl;
      rawEl.setAttribute("download", "mermaid-diagram.svg");
      rawEl.textContent = "下载 SVG";
      rawEl.classList.remove("hidden");
    } else {
      rawEl.removeAttribute("download");
      rawEl.textContent = "原图 ↗";
      rawEl.href = cur.src || "#";
      rawEl.classList.toggle("hidden", !cur.src || cur.src.startsWith("data:"));
    }
  }
  const zoomBtn = $("mlbZoomToggle");
  if (zoomBtn) zoomBtn.textContent = mediaLightboxState.zoomed ? "适应窗口" : "原尺寸";
  $("mlbPrev")?.classList.toggle("hidden", mediaLightboxState.items.length <= 1);
  $("mlbNext")?.classList.toggle("hidden", mediaLightboxState.items.length <= 1);
}

function openMediaLightboxFromElement(triggerEl) {
  const src = triggerEl?.dataset?.lightboxSrc || "";
  if (!src) return;
  const scope =
    triggerEl.closest("#messagesViewport, #astStream, #artifactsDrawer, #view-kb, #skillModal") || document.body;
  const seen = new Set();
  const items = [];
  let startIndex = 0;
  for (const el of scope.querySelectorAll("[data-lightbox-src]")) {
    if (el.classList.contains("is-error")) continue;
    const s = el.dataset.lightboxSrc || "";
    if (!s || seen.has(s)) continue;
    seen.add(s);
    const item = {
      src: s,
      alt: el.dataset.lightboxAlt || "",
      source: el.dataset.lightboxSource || "",
    };
    if (s === src) startIndex = items.length;
    items.push(item);
  }
  if (!items.length) {
    items.push({
      src,
      alt: triggerEl.dataset.lightboxAlt || "",
      source: triggerEl.dataset.lightboxSource || "",
    });
  }
  mediaLightboxState.items = items;
  mediaLightboxState.index = startIndex;
  mediaLightboxState.zoomed = false;
  $("mediaLightbox")?.classList.remove("hidden");
  renderMediaLightboxCurrent();
}

function openMediaLightboxFromSvg(svgEl, title = "Mermaid 图表") {
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true);
  clone.removeAttribute("style");
  if (!clone.getAttribute("xmlns")) {
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  mediaLightboxState.items = [{ kind: "svg", svgHtml: clone.outerHTML, alt: title, source: "" }];
  mediaLightboxState.index = 0;
  mediaLightboxState.zoomed = false;
  $("mediaLightbox")?.classList.remove("hidden");
  renderMediaLightboxCurrent();
}

function closeMediaLightbox() {
  const lb = $("mediaLightbox");
  if (!lb) return;
  lb.classList.add("hidden");
  mediaLightboxState.zoomed = false;
  revokeLightboxTempBlob();
  const img = $("mlbImg");
  if (img) {
    img.classList.remove("is-zoomed");
    img.removeAttribute("src");
  }
  const svgStage = $("mlbSvgStage");
  if (svgStage) {
    svgStage.classList.add("hidden");
    svgStage.classList.remove("is-zoomed");
    svgStage.innerHTML = "";
  }
}

function stepMediaLightbox(delta) {
  if (mediaLightboxState.items.length <= 1) return;
  const len = mediaLightboxState.items.length;
  mediaLightboxState.index = (mediaLightboxState.index + delta + len) % len;
  mediaLightboxState.zoomed = false;
  renderMediaLightboxCurrent();
}

function toggleMediaLightboxZoom() {
  mediaLightboxState.zoomed = !mediaLightboxState.zoomed;
  renderMediaLightboxCurrent();
}

function bindMediaLightboxEvents() {
  $("mlbClose")?.addEventListener("click", closeMediaLightbox);
  $("mlbPrev")?.addEventListener("click", () => stepMediaLightbox(-1));
  $("mlbNext")?.addEventListener("click", () => stepMediaLightbox(1));
  $("mlbZoomToggle")?.addEventListener("click", toggleMediaLightboxZoom);
  $("mlbCopyPath")?.addEventListener("click", async () => {
    const srcPath = $("mlbCopyPath")?.dataset?.source || "";
    if (srcPath) {
      await copyTextToClipboard(srcPath);
      toast("已复制本地路径：" + srcPath);
    }
  });
  $("mlbImg")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMediaLightboxZoom();
  });
  $("mlbSvgStage")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMediaLightboxZoom();
  });
  $("mlbStage")?.addEventListener("click", (e) => {
    if (e.target === $("mlbStage")) closeMediaLightbox();
  });
}

function buildAssistantBubbleHtml(rawText, roleLabel, timeLabel = "", opts = {}) {
  const cleanedCopy = stripRawProtocolNoise(rawText);
  const encoded = encodeURIComponent(cleanedCopy);
  const renderCtx = { cwd: opts.cwd || "", harness: opts.harness || "" };
  const mdHtml = opts.deferBody
    ? '<details class="msg-fold msg-long-reply" data-fold-id="' + esc(opts.rowKey) + '"' +
      (opts.replyOpen ? " open" : "") + '><summary><span class="fold-kind">完整回复</span>' +
      '<span class="fold-title">' + esc(toPlainSummary(String(rawText).slice(0, 1600), 180)) + '</span></summary>' +
      '<div class="fold-body fold-body-md markdown-body"' + (opts.replyOpen ? '>' + renderMarkdown(rawText, renderCtx) :
        ' data-lazy-fold="' + esc(opts.rowKey) + '">') + '</div></details>'
    : cleanedCopy ? '<div class="markdown-body">' + renderMarkdown(rawText, renderCtx) + "</div>" : "";
  const mediaHtml = renderMessageImagesHtml(opts.images || [], renderCtx);
  const kicker = roleLabel + (timeLabel ? " · " + timeLabel : "");
  const copyBtnHtml = cleanedCopy
    ? '<button type="button" class="msg-copy-btn" data-copy="' + encoded + '" title="一键复制完整回复全文">复制全文</button>'
    : "";
  const msgIdAttr = opts.rowKey ? ' data-msg-id="' + esc(opts.rowKey) + '"' : "";
  return (
    '<div class="msg-row assistant"' + msgIdAttr + '><div class="msg-bubble">' +
    '<div class="msg-bubble-tools"><span class="msg-role-kicker">' +
    esc(kicker) +
    "</span>" +
    copyBtnHtml +
    "</div>" +
    mdHtml +
    mediaHtml +
    "</div></div>"
  );
}

function renderArtifactsDrawerIfNeeded({ force = false } = {}) {
  const drawer = $("artifactsDrawer");
  const toggleBtn = $("btnArtifactsToggle");
  if (!drawer || !toggleBtn || !state.activeSession || !state.chatDetail) return;
  const s = state.chatDetail.session || {};
  const renderCtx = { cwd: s.cwd || "", harness: state.activeSession.harness };
  const artifacts = state.chatDetail.artifacts || [];
  toggleBtn.classList.toggle("hidden", !artifacts.length);
  if (!artifacts.length) {
    drawer.classList.add("hidden");
    lastArtifactsSig = "";
    return;
  }
  toggleBtn.textContent = "查看产物 (" + artifacts.length + ")";
  const isHidden = drawer.classList.contains("hidden");
  const sig =
    state.activeSession.harness +
    ":" +
    state.activeSession.id +
    "|" +
    artifacts
      .map((a) => [a.title || a.name || "", a.url || a.externalUrl || a.path || "", String(a.content || a.summary || "").length].join(":"))
      .join(";");
  if (!force && (isHidden || sig === lastArtifactsSig)) {
    return;
  }
  lastArtifactsSig = sig;
  drawer.innerHTML = artifacts
    .map((a) => {
      const label = a.title || a.name || "产物";
      const isImgArtifact = a.kind === "image" || isImageFileTarget(a.url || a.path || a.name || "");
      if (isImgArtifact) {
        const imgItem = {
          url: a.url || a.path || "",
          alt: label,
          sourcePath: typeof a.path === "string" && !/^https?:\/\//i.test(a.path) ? a.path : "",
        };
        return (
          '<details class="msg-fold" open style="margin-bottom:8px"><summary>🖼️ ' +
          esc(label) +
          '</summary><div class="fold-body">' +
          renderMessageImagesHtml([imgItem], renderCtx) +
          "</div></details>"
        );
      }
      const ref = artifactReference(a.path, renderCtx) || artifactReference(a.url, renderCtx);
      const rawExt = a.url || a.externalUrl || a.path || "";
      const extUrl = typeof rawExt === "string" && /^https?:\/\//i.test(rawExt.trim()) ? rawExt.trim() : "";
      const openLinkHtml = ref
        ? " " + artifactPreviewButton(ref, "站内预览", esc, renderCtx)
        : extUrl
        ? ' <a href="' + esc(extUrl) + '" target="_blank" rel="noopener noreferrer" style="margin-left:8px;color:var(--accent);font-size:12px">打开链接 ↗</a>'
        : "";
      return (
        '<details class="msg-fold" style="margin-bottom:8px"><summary>📄 ' +
        esc(label) +
        openLinkHtml +
        '</summary><div class="fold-body markdown-body">' +
        renderMarkdown(a.content || a.summary || extUrl || "", renderCtx) +
        "</div></details>"
      );
    })
    .join("");
  hydrateMermaidBlocks(drawer).catch(() => {});
}

function computeLineageSig(harness, id, links) {
  const inc = Array.isArray(links?.incoming) ? links.incoming : [];
  const out = Array.isArray(links?.outgoing) ? links.outgoing : [];
  if (!inc.length && !out.length) return harness + ":" + id + "|empty";
  const fmt = (l) =>
    [
      l?.id || "",
      l?.kind || "",
      l?.from?.harness || "",
      l?.from?.sessionId || "",
      l?.from?.title || "",
      l?.to?.harness || "",
      l?.to?.sessionId || "",
      l?.to?.title || "",
    ].join("~");
  return harness + ":" + id + "|I:" + inc.map(fmt).join(",") + "|O:" + out.map(fmt).join(",");
}

function renderSessionLineageIfNeeded({ force = false } = {}) {
  const el = $("chatLineageStrip");
  if (!el || !state.activeSession || !state.chatDetail) return;
  const { harness, id } = state.activeSession;
  const links = state.chatDetail.links || null;
  const sig = computeLineageSig(harness, id, links);
  if (!force && sig === lastLineageSig) return;
  lastLineageSig = sig;
  renderSessionLineageStrip({
    containerEl: el,
    links,
    onOpenSession: (h, sid) => {
      if (!h || !sid) return;
      if (state.activeView !== "launchpad") switchToView("launchpad", { syncHash: false });
      openSession(h, sid);
    },
  });
}

function eventTouchesActiveSession(evt) {
  if (!state.activeSession || !evt) return false;
  const { harness: ah, id: aid } = state.activeSession;
  const matches = (h, sid) => h === ah && String(sid || "") === String(aid);
  const lnk = evt.link;
  if (lnk?.from && matches(lnk.from.harness, lnk.from.sessionId)) return true;
  if (lnk?.to && matches(lnk.to.harness, lnk.to.sessionId)) return true;
  if (matches(evt.fromHarness, evt.fromSessionId)) return true;
  if (matches(evt.toHarness, evt.toSessionId)) return true;
  if (matches(evt.harness, evt.sessionId)) return true;
  return false;
}

function upsertActiveSessionLink(link) {
  if (!link || !state.activeSession || !state.chatDetail) return false;
  const { harness: ah, id: aid } = state.activeSession;
  const cur = state.chatDetail.links || { incoming: [], outgoing: [] };
  const incoming = Array.isArray(cur.incoming) ? [...cur.incoming] : [];
  const outgoing = Array.isArray(cur.outgoing) ? [...cur.outgoing] : [];
  const upsertArr = (arr, item) => {
    const idx = item.id ? arr.findIndex((x) => x?.id === item.id) : -1;
    if (idx >= 0) arr[idx] = { ...arr[idx], ...item };
    else arr.unshift(item);
  };
  let touched = false;
  if (link.to?.harness === ah && String(link.to?.sessionId || "") === String(aid)) {
    upsertArr(incoming, link);
    touched = true;
  }
  if (link.from?.harness === ah && String(link.from?.sessionId || "") === String(aid)) {
    upsertArr(outgoing, link);
    touched = true;
  }
  if (touched) {
    state.chatDetail.links = { incoming, outgoing };
    renderSessionLineageIfNeeded({ force: false });
  }
  return touched;
}

async function refreshActiveSessionLinks(harness, id) {
  try {
    const res = await api(
      "/api/cross-harness/links?harness=" + encodeURIComponent(harness) + "&sessionId=" + encodeURIComponent(id)
    );
    if (
      !state.activeSession ||
      state.activeSession.harness !== harness ||
      String(state.activeSession.id) !== String(id) ||
      !state.chatDetail
    ) {
      return;
    }
    if (res?.links) {
      state.chatDetail.links = res.links;
      renderSessionLineageIfNeeded({ force: false });
    }
  } catch {}
}

function renderCopilotDesktopLink(url) {
  const link = $("btnOpenCopilotApp");
  if (!link) return;
  link.classList.toggle("hidden", !url);
  if (url) link.setAttribute("href", url);
  else link.removeAttribute("href");
}

function getCopilotDesktopLink(harness, id, detail) {
  if (harness !== "copilot" || detail.session?.id !== id || !COPILOT_NATIVE_UUID.test(id)) return null;
  const url = "ghapp://sessions/" + id;
  if (Object.hasOwn(detail, "desktopOpenUrl")) {
    return detail.desktopOpenUrl === url ? url : null;
  }
  // During a web/bridge version mismatch, native JSONL user events retain their IDs.
  // The SQLite transcript fallback uses turn-* IDs and live Hub messages use user-* IDs.
  const hasNativeHistory = detail.messages?.some((message) =>
    message.role === "user" && COPILOT_NATIVE_UUID.test(message.id)
  );
  return hasNativeHistory ? url : null;
}

const expandedUserClampIds =
  typeof window !== "undefined"
    ? (window.__hhExpandedUserClamps = window.__hhExpandedUserClamps || new Set())
    : new Set();

function hasEmptyCompletedReply(detail) {
  if (detail.terminalTurnStatus !== "completed" || detail.activeTurnId) return false;
  const messages = detail.messages || [];
  const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
  if (lastUserIndex < 0) return false;
  const endedAt = Number(detail.terminalTurnEndedAtMs || 0);
  if (endedAt && Number(messages[lastUserIndex].createdAtMs || 0) > endedAt) return false;
  return !messages.slice(lastUserIndex + 1).some((message) =>
    (message.role === "assistant" &&
      (Boolean(stripRawProtocolNoise(message.text).trim()) || message.images?.length > 0)) ||
    (message.role === "system" && message.status === "error")
  );
}

function renderActiveChat({ scrollToBottom = false } = {}) {
  if (!state.activeSession || !state.chatDetail) return;
  const { harness, id } = state.activeSession;
  const s = state.chatDetail.session || {};
  const meta = getHarnessMeta(harness);
  renderCopilotDesktopLink(getCopilotDesktopLink(harness, id, state.chatDetail));
  const badgeEl = $("chatHarnessBadge");
  if (badgeEl) {
    const shortText = meta.shortLabel || meta.label;
    const badgeSig = harness + "|" + meta.label + "|" + shortText;
    if (badgeEl.dataset.badgeSig !== badgeSig) {
      badgeEl.dataset.badgeSig = badgeSig;
      badgeEl.innerHTML =
        '<span class="hb-full">' +
        esc(meta.label) +
        '</span><span class="hb-short">' +
        esc(shortText) +
        "</span>";
    }
  }
  $("chatTitle").textContent = toPlainSummary(s.title || "新开会话", 80);
  const pinBtn = $("btnChatPin");
  if (pinBtn) {
    pinBtn.classList.toggle("is-pinned", Boolean(s.pinned));
    pinBtn.textContent = s.pinned ? "★" : "☆";
    pinBtn.title = s.pinned ? "取消置顶当前会话" : "置顶当前会话";
  }
  const grpBtn = $("btnChatGroup");
  if (grpBtn) {
    grpBtn.classList.toggle("has-group", Boolean(s.groupName));
    if (s.groupName) {
      grpBtn.innerHTML =
        '<i class="gm-dot sm" style="background:' +
        esc(groupColorHex(s.groupColor)) +
        '"></i><span>' +
        esc(s.groupName) +
        "</span>";
    } else {
      grpBtn.textContent = "📁 分组";
    }
  }
  const whereInfo = s.projectName
    ? s.projectName
    : s.agentId
    ? "Agent: " + s.agentId
    : s.cwd && !s.cwd.startsWith("__")
    ? s.cwd
    : harness === "muse"
    ? "muse.ai 云端空间"
    : harness === "gemini"
    ? "Gemini.app 桌面同步"
    : "";
  const syncLabel =
    harness === "muse"
      ? "✓ 已连接"
      : harness === "gemini"
      ? "✓ 桌面同步"
      : harness === "claude"
      ? "✓ CLI 直连"
      : "✓ 已同步";
  const fullSyncTitle =
    harness === "copilot"
      ? state.chatDetail.desktopLiveBridge
        ? "✓ 已同步 · GitHub Copilot App 实时双端直连"
        : state.chatDetail.desktopRegistered
        ? "✓ 已同步 · GitHub Copilot 桌面 & CLI"
        : "本机 · Copilot CLI 会话记录"
      : syncLabel + " · " + meta.macApp;
  const shortAppLabel =
    harness === "codex"
      ? "Codex 桌面"
      : harness === "copilot"
      ? state.chatDetail.desktopRegistered || state.chatDetail.desktopLiveBridge
        ? "Copilot 桌面"
        : "Copilot CLI"
      : harness === "antigravity"
      ? "Antigravity"
      : harness === "openclaw"
      ? "OpenClaw"
      : harness === "claude"
      ? "Claude Code"
      : harness === "gemini"
      ? "Gemini.app"
      : "Muse";
  const harnessModels = state.capabilities?.[harness]?.models || state.models?.[harness] || [];
  const resolvedModelInfo = resolveSessionModelDisplay(
    harness,
    s.model,
    s.reasoningEffort || s.thinking || "",
    harnessModels
  );
  const agyPermLabel =
    harness === "antigravity"
      ? (s.agyPermission === "request_review"
          ? "逐次审批"
          : s.agyPermission === "default"
          ? "沙箱默认"
          : s.agyPermission === "auto"
          ? "智能自动"
          : "Turbo 全权")
      : "";
  const modelBadgeText = resolvedModelInfo.modelId
    ? resolvedModelInfo.modelId + (resolvedModelInfo.effort ? " · " + resolvedModelInfo.effort : "")
    : "";
  const desktopSyncLabels = {
    metadata_verified: "桌面元数据已读回，界面待确认",
    syncing: "正在核对桌面记录",
    pending: "桌面同步待处理",
    skipped: "此次未同步桌面",
    failed: "桌面同步失败",
  };
  const copilotDesktopLabel = state.chatDetail.desktopLiveBridge === true
    ? "实时双端直连"
    : state.chatDetail.desktopRegistered === true
    ? "Copilot App 已同步"
    : state.chatDetail.desktopRegistered === false && state.chatDetail.desktopOpenUrl
      ? "可在 Copilot App 打开"
      : "";
  const desktopSyncLabel = harness === "claude"
    ? s.nativeDesktopDelivery === "held" ? "Claude Desktop 暂扣消息，请在桌面确认"
      : s.nativeDesktopConnected ? "Claude Desktop 已连接" : desktopSyncLabels[s.desktopSync?.status] || ""
    :
    harness === "copilot" ? copilotDesktopLabel : "";
  const receiptHtml =
    '<span class="sync-ok" title="' +
    esc(fullSyncTitle) +
    '">' +
    esc(syncLabel + " · " + shortAppLabel) +
    "</span>" +
    (modelBadgeText ? '<span class="chat-model-badge" title="当前会话原生模型（不主动修改则续聊自动保持）">' + esc(modelBadgeText) + "</span>" : "") +
    (agyPermLabel ? '<span class="chat-model-badge" title="反重力权限预设">' + esc("权限: " + agyPermLabel) + "</span>" : "") +
    (desktopSyncLabel ? "<span>" + esc(desktopSyncLabel) + "</span>" : "") +
    (harness === "claude" && /^claude:\/\/resume\?session=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s.nativeDesktopUrl || "")
      ? '<a class="chat-id-chip" href="' + esc(s.nativeDesktopUrl) + '">在 Claude Desktop 打开</a>' : "") +
    (whereInfo ? '<span class="chat-where-info">' + esc(whereInfo) + "</span>" : "") +
    '<span class="chat-id-chip" title="会话 ID: ' +
    esc(String(id)) +
    '">#' +
    esc(String(id).slice(0, 8)) +
    "</span>";
  if (receiptHtml !== lastChatSyncReceiptSig) {
    lastChatSyncReceiptSig = receiptHtml;
    $("chatSyncReceipt").innerHTML = receiptHtml;
  }
  const mobileMetaEl = $("chatMobileMeta");
  if (mobileMetaEl) {
    const mobileSummary = [modelBadgeText, whereInfo, desktopSyncLabel].filter(Boolean).join(" · ") || meta.macApp;
    const mobileMetaHtml =
      '<span class="cmm-ok">✓</span>' +
      (s.pinned ? '<span class="cmm-pin" title="已置顶">★</span>' : "") +
      (s.groupName
        ? '<span class="cmm-group"><i class="gm-dot sm" style="background:' +
          esc(groupColorHex(s.groupColor)) +
          '"></i>' +
          esc(s.groupName) +
          "</span>"
        : "") +
      '<span class="cmm-text">' +
      esc(mobileSummary) +
      "</span>";
    if (mobileMetaHtml !== lastChatMobileMetaSig) {
      lastChatMobileMetaSig = mobileMetaHtml;
      mobileMetaEl.innerHTML = mobileMetaHtml;
    }
  }
  renderChatControlsBar();
  renderComposerPermissionNotice("followup");
  followupImages?.update?.();
  followupQuotes?.update?.();

  const diffBtn = $("btnOpenDiff");
  if (diffBtn) {
    const activeCwd = getActiveSessionCwd();
    diffBtn.classList.toggle("hidden", !activeCwd);
  }

  const museLinkBtn = $("btnOpenMuseLink");
  const rawGeminiUrl = harness === "gemini" ? String(s.externalUrl || state.chatDetail.externalUrl || "").trim() : "";
  const geminiUrl = /^https?:\/\//i.test(rawGeminiUrl) ? rawGeminiUrl : "";
  const museUrl = geminiUrl ? "" : extractMuseUrl(state.chatDetail);
  if (museLinkBtn) {
    const extTarget = geminiUrl || museUrl;
    museLinkBtn.classList.toggle("hidden", !extTarget);
    museLinkBtn.classList.toggle("is-gemini", Boolean(geminiUrl));
    if (geminiUrl) {
      museLinkBtn.href = geminiUrl;
      museLinkBtn.textContent = "🔗 在 Gemini 打开 ↗";
    } else if (museUrl) {
      museLinkBtn.href = museUrl;
      museLinkBtn.textContent = museUrl === "https://muse.ai" ? "🔗 打开 Muse 空间 ↗" : "🔗 在 Muse 打开看板 ↗";
    }
  }

  const renderCtx = { cwd: s.cwd || "", harness };
  renderSessionLineageIfNeeded({ force: false });
  renderArtifactsDrawerIfNeeded({ force: false });

  const liveKey = harness + ":" + id;
  const live = state.liveStream.get(liveKey);
  const activePending = getPendingInteractionsForSession(harness, id);
  const isWaiting = isSessionBlockingForInput(s);
  const isRunning = live?.status === "running" || s.status === "running" || isWaiting;
  $("chatHeader")?.classList.toggle("is-running", isRunning);
  $("btnStopRun").classList.toggle("hidden", !isRunning || (harness === "claude" && s.nativeDesktopConnected));
  $("btnStopRun").dataset.runId = live?.runId || state.chatDetail.liveRun?.runId || s.activeRunId || "";
  const followupBtn = $("btnFollowupSend");
  if (followupBtn) syncFollowupSendDisabled(followupBtn);
  const queueBtn = $("btnFollowupQueue");
  const steerBtn = $("btnFollowupSteer");
  const queueSendInFlight = harness === "copilot" && Boolean(followupQueue?.isSending(liveKey));
  const pendingImgCount = followupImages?.snapshot?.()?.entries?.length || 0;
  const canQueueWhenRunning = isRunning && (harness === "codex" || harness === "copilot" || !isWaiting);
  const directSteerTurn =
    !queueSendInFlight &&
    canDirectSteerFollowup(harness, id, { hasImages: pendingImgCount > 0, queueSendInFlight })
      ? getFollowupSteeringTurn(harness, id)
      : null;
  if (queueBtn) {
    const showQueueBtn = Boolean(directSteerTurn && followupQueue);
    queueBtn.hidden = !showQueueBtn;
    queueBtn.disabled = !showQueueBtn || Boolean(followupBtn?.disabled || followupSubmitInFlight);
  }
  if (steerBtn) {
    steerBtn.hidden = true;
    steerBtn.disabled = true;
    steerBtn.title = harness === "copilot"
      ? "把文字发到 Copilot 当前轮次"
      : "沿用当前 Codex 轮次的模型和权限";
  }
  if (followupBtn && !followupBtn.disabled) {
    const primaryQueues = !directSteerTurn && (queueSendInFlight || canQueueWhenRunning);
    followupBtn.textContent = directSteerTurn && harness === "antigravity" ? "插话 ↵" : primaryQueues ? "排队 ↵" : "发送 ↵";
    followupBtn.classList.toggle("is-steering", Boolean(directSteerTurn));
    followupBtn.title = directSteerTurn
      ? (harness === "copilot" ? "直接发送到 Copilot 当前运行轮次（回车发送）" : "直接发送到当前运行轮次（回车发送）")
      : primaryQueues
      ? "当前轮次执行中，发送后将加入排队队列"
      : "发送消息（Enter）";
  }

  const strip = $("liveProgressStrip");
  if (strip) {
    strip.classList.toggle("hidden", !isRunning);
    strip.classList.toggle("is-waiting", isWaiting);
    if (isRunning) {
      const startMs =
        state.chatDetail.liveRun?.startedAtMs ||
        live?.startedAtMs ||
        s.startedAtMs ||
        s.createdAtMs ||
        s.updatedAtMs ||
        Date.now();
      state.activeRunStartedAtMs = startMs;
      const stepHtml = s.stepCount ? '<span class="lp-steps">已推进 ' + esc(s.stepCount) + " 步</span>" : "";
      const rawProg =
        (isWaiting
          ? "等待你回答问题：" + summarizeInteractionPrompt(activePending[0])
          : s.progressText) ||
        (live?.tools?.length
          ? live.tools[live.tools.length - 1].title
          : harness === "muse"
          ? "Muse 正在联网研究与构建…"
          : harness === "gemini"
          ? "Gemini 正在联网思考与生成…"
          : harness === "claude"
          ? "Claude Code 正在执行…"
          : "引擎正在持续推进…");
      const progInfo = toPlainSummary(rawProg, 110);
      const timeStr = fmtTime(s.updatedAtMs || Date.now());
      const lpSig = [isWaiting ? "W" : "R", s.stepCount || 0, progInfo, timeStr].join("|");
      if (lpSig !== lastLiveProgressSig || !strip.children.length) {
        lastLiveProgressSig = lpSig;
        strip.innerHTML =
          '<span class="lp-dot"></span>' +
          '<span class="lp-timer" id="liveProgressTimer">' +
          esc(fmtElapsed(startMs)) +
          "</span>" +
          stepHtml +
          '<span class="lp-text">' +
          esc(progInfo) +
          "</span><span>" +
          esc(timeStr) +
          "</span>";
      }
    } else {
      state.activeRunStartedAtMs = 0;
      lastLiveProgressSig = "";
    }
  }

  const vp = $("messagesViewport");
  const currentSessionKey = harness + ":" + id;
  const prevSame = renderedChatState.sessionKey === currentSessionKey;
  const wasNearBottom = !prevSame || (vp.scrollHeight - vp.scrollTop - vp.clientHeight < 96);
  const openStepIds = new Set();
  if (prevSame) {
    for (const detEl of vp.querySelectorAll("details[data-fold-id][open]")) {
      if (detEl.parentElement?.closest("details:not([open])")) continue;
      openStepIds.add(detEl.dataset.foldId);
    }
  }
  const sessionFoldStore =
    typeof expandedFoldIdsBySession !== "undefined" && expandedFoldIdsBySession
      ? expandedFoldIdsBySession.get(currentSessionKey)
      : null;
  if (sessionFoldStore) {
    for (const fid of sessionFoldStore) openStepIds.add(fid);
  }

  const msgs = state.chatDetail.messages || [];
  const historyKey = JSON.stringify([
    currentSessionKey, renderCtx.cwd, meta.label, isRunning, live?.status === "running",
    [...openStepIds].sort(),
    [...expandedUserClampIds].filter((key) => key.startsWith(currentSessionKey + ":")).sort(),
  ]);
  const history = renderedChatState.history;
  const reuseHistory = history?.messages === msgs && history.length === msgs.length &&
    history.key === historyKey && history.pending === pendingOptimisticUser;
  if (!reuseHistory) {
    renderedChatState.history = {
      key: historyKey, messages: msgs, length: msgs.length,
      rows: buildHistoricalChatRows({ msgs, currentSessionKey, openStepIds, renderCtx, meta, isRunning, live }),
      pending: pendingOptimisticUser,
    };
  } else {
    lazyFoldFactories.delete("__live_commentaries__");
    lazyFoldFactories.delete("__live_reasoning__");
    lazyFoldFactories.delete("__live_tools__");
  }
  const nextRows = renderedChatState.history.rows.slice();

  if (live && live.status === "running") {
    if (Array.isArray(live.commentaries) && live.commentaries.length > 0) {
      const latestCommPreview = toPlainSummary(live.commentaries[live.commentaries.length - 1].text, 72);
      const foldId = "__live_commentaries__";
      const isOpen = openStepIds.has(foldId);
      const renderCommentaries = () => live.commentaries.map((item) =>
        '<div class="live-comm-item markdown-body">' + renderMarkdown(item.text, renderCtx) + '</div>'
      ).join('<hr class="md-hr"/>');
      if (!isOpen) lazyFoldFactories.set(foldId, renderCommentaries);
      const html =
        '<div class="msg-row msg-row-step has-fold"><details class="msg-fold is-commentary" data-fold-id="' + foldId +
        '"' + (isOpen ? " open" : "") + '><summary><span class="fold-dot is-commentary" aria-hidden="true"></span>' +
        '<span class="fold-kind">阶段进展</span><span class="fold-badge">' + live.commentaries.length +
        '</span><span class="fold-title">' + esc(latestCommPreview) + '</span></summary>' +
        '<div class="fold-body fold-body-md"' + (isOpen ? '>' + renderCommentaries() :
          ' data-lazy-fold="' + foldId + '">') + '</div></details></div>';
      nextRows.push({ key: foldId, sig: html, html });
    }
    if (live.reasoning) {
      const foldId = "__live_reasoning__";
      const manuallyCollapsed = collapsedLiveFoldIds.has(currentSessionKey + ":" + foldId);
      const isOpen = !manuallyCollapsed && (openStepIds.has(foldId) || live.reasoning.length < 4000);
      const reasoningText = live.reasoning;
      const reasoningContext = currentSessionKey + "|" + (live.runId || "") + "|" + renderCtx.cwd;
      const renderReasoning = () => {
        const previous = renderedChatState.liveReasoning;
        if (previous?.context === reasoningContext && previous.text === reasoningText) return previous.html;
        const html = renderMarkdown(reasoningText, renderCtx);
        renderedChatState.liveReasoning = { context: reasoningContext, text: reasoningText, html };
        return html;
      };
      if (!isOpen) lazyFoldFactories.set(foldId, renderReasoning);
      // Layout a short, stable heading while a long chain of reasoning is collapsed.
      const preview = isOpen ? "" : fastFoldPreview(reasoningText.slice(-500), 76);
      const reasoningBodyHtml = isOpen ? renderReasoning() : "";
      const html =
        '<div class="msg-row msg-row-step has-fold"><details class="msg-fold is-reasoning" data-fold-id="' + foldId +
        '"' + (isOpen ? " open" : "") + '><summary><span class="fold-dot is-reasoning" aria-hidden="true"></span>' +
        '<span class="fold-kind">正在思考…</span>' +
        (preview ? '<span class="fold-title">' + esc(preview) + '</span>' : "") +
        '</summary><div class="fold-body fold-body-md markdown-body"' +
        (isOpen ? "" : ' data-lazy-fold="' + foldId + '"') + '>' + reasoningBodyHtml + "</div></details></div>";
      nextRows.push({ key: foldId, sig: isOpen ? renderedChatState.liveReasoning : "live_reas|" + preview, html });
    }
    if (live.tools?.length) {
      const foldId = "__live_tools__";
      const isOpen = openStepIds.has(foldId);
      const renderTools = () => live.tools
        .map((tool) => "• " + esc(toPlainSummary(tool.title, 90)) + (tool.text ? "\n  " + esc(String(tool.text)) : ""))
        .join("\n");
      if (!isOpen) lazyFoldFactories.set(foldId, renderTools);
      const lastToolTitle = toPlainSummary(live.tools[live.tools.length - 1].title, 68);
      const html =
        '<div class="msg-row msg-row-step has-fold"><details class="msg-fold is-tool" data-fold-id="' + foldId +
        '"' + (isOpen ? " open" : "") + '><summary><span class="fold-dot is-tool" aria-hidden="true"></span>' +
        '<span class="fold-kind">正在调用工具</span><span class="fold-badge">' + live.tools.length +
        '</span><span class="fold-title">' + esc(lastToolTitle) + '</span></summary>' +
        '<div class="fold-body"' + (isOpen ? '>' + renderTools() : ' data-lazy-fold="' + foldId + '">') +
        '</div></details></div>';
      nextRows.push({ key: foldId, sig: html, html });
    }
    const activeStreamText = live.text || live.liveCommentary || "";
    const lastDiskText = msgs.length && msgs[msgs.length - 1].role === "assistant" ? msgs[msgs.length - 1].text : "";
    if (activeStreamText && activeStreamText !== lastDiskText) {
      const roleTag = live.text ? meta.label + " · 实时输出" : meta.label + " · 进展播报";
      const html = buildAssistantBubbleHtml(activeStreamText, roleTag, "", { ...renderCtx, rowKey: "__live_text__" });
      nextRows.push({ key: "__live_text__", sig: html, html });
    } else if (!live.reasoning && !(live.tools && live.tools.length) && !(live.commentaries && live.commentaries.length)) {
      const waitCopy =
        harness === "claude"
          ? "正在连接 Claude Code 并等待模型首字输出…"
          : harness === "gemini"
          ? "正在与 Gemini 同步并等待回复…"
          : harness === "muse"
          ? "Muse 正在联网检索与思考…"
          : "引擎正在执行并实时回传进展…";
      const html =
        '<div class="msg-row" data-msg-id="__live_waiting__"><div class="msg-bubble"><span style="color:var(--text-2)">⏳ ' +
        esc(waitCopy) +
        "</span></div></div>";
      nextRows.push({ key: "__live_waiting__", sig: html, html });
    }
  } else if ((live && live.status === "error" && live.error && s.status !== "idle") || (s.status === "error" && s.errorText)) {
    const errMsg = live?.error || s.errorText;
    if (!msgs.some((m) => m.status === "error")) {
      const html =
        '<div class="msg-row"><div class="msg-bubble" style="border-color:rgba(239,68,68,.4);color:#f87171">执行出错：' +
          esc(errMsg) +
          "</div></div>";
      nextRows.push({ key: "__live_error__", sig: html, html });
    }
  } else if (!isRunning && !isWaiting && s.status !== "error" && hasEmptyCompletedReply(state.chatDetail)) {
    const noticeHtml =
      '<div class="msg-row" data-msg-id="__empty_turn__"><div class="msg-empty-notice">' +
      "本轮已结束，会话记录没有文本或图片回复。" +
      "</div></div>";
    nextRows.push({ key: "__empty_turn__", sig: noticeHtml, html: noticeHtml });
  }

  if (nextRows.length === 0) {
    const emptyMsg =
      isSessionRunning(s) || isWaiting
        ? "已同步任务，等待输出…"
        : "暂无本地消息记录，可在下方继续发送消息";
    const emptyHtml = '<div class="msg-row"><div class="msg-bubble">' + esc(emptyMsg) + "</div></div>";
    nextRows.push({ key: "__empty__", sig: emptyHtml, html: emptyHtml });
  }

  const prevRows = prevSame ? renderedChatState.rows : [];
  const prevScrollTop = vp.scrollTop;

  let commonPrefix = 0;
  while (
    commonPrefix < prevRows.length &&
    commonPrefix < nextRows.length &&
    prevRows[commonPrefix].key === nextRows[commonPrefix].key &&
    prevRows[commonPrefix].sig === nextRows[commonPrefix].sig
  ) {
    commonPrefix++;
  }

  const firstChangedRow = commonPrefix;
  const changed = !prevSame || commonPrefix !== prevRows.length || nextRows.length !== prevRows.length;
  if (changed) {
    if (prevSame && vp.children.length === prevRows.length) {
      // Preserve execution summary targets while new steps arrive.
      while (
        commonPrefix < prevRows.length &&
        commonPrefix < nextRows.length &&
        prevRows[commonPrefix].key === nextRows[commonPrefix].key
      ) {
        const prevRow = prevRows[commonPrefix];
        const nextRow = nextRows[commonPrefix];
        const domRow = vp.children[commonPrefix];
        if (prevRow.sig === nextRow.sig) {
          commonPrefix += 1;
          continue;
        }
        if (patchExecutionGroupRow(domRow, prevRow, nextRow)) {
          commonPrefix += 1;
          continue;
        }
        // Patch single trailing streaming row in place without detaching the outer .msg-row.
        if (
          prevRows.length === nextRows.length &&
          commonPrefix === nextRows.length - 1 &&
          domRow &&
          typeof domRow.querySelector === "function"
        ) {
          if (nextRow.key === "__live_text__" && typeof document.createElement === "function") {
            const tplLive = document.createElement("template");
            tplLive.innerHTML = nextRow.html;
            const nextBubble = tplLive.content.firstElementChild?.querySelector?.(".msg-bubble");
            const curBubble = domRow.querySelector(".msg-bubble");
            if (nextBubble && curBubble) {
              curBubble.innerHTML = nextBubble.innerHTML;
              commonPrefix += 1;
              continue;
            }
          }
        }
        if (domRow && nextRow.key.startsWith("__live_")) {
          const tpl = document.createElement("template");
          tpl.innerHTML = nextRow.html;
          const focusedSummary = domRow.contains(document.activeElement) && document.activeElement?.tagName === "SUMMARY";
          const replacement = tpl.content.firstElementChild;
          domRow.replaceWith(replacement);
          if (focusedSummary) replacement.querySelector("summary")?.focus({ preventScroll: true });
          commonPrefix += 1;
          continue;
        }
        break;
      }
      const remainingPrev = prevRows.slice(commonPrefix);
      const remainingNext = nextRows.slice(commonPrefix);
      if (remainingPrev.length && remainingNext.length && vp.insertBefore) {
        const nextByKey = new Map(remainingNext.map((row) => [row.key, row]));
        const existingNodes = new Map();
        const existingSuffix = Array.from(vp.children).slice(commonPrefix);
        for (const [index, row] of remainingPrev.entries()) {
          const node = existingSuffix[index];
          const nextRow = nextByKey.get(row.key);
          if (nextRow && (nextRow.sig === row.sig || patchExecutionGroupRow(node, row, nextRow))) {
            existingNodes.set(row.key, node);
          } else {
            node.remove();
          }
        }
        for (const row of remainingNext) {
          const node = existingNodes.get(row.key);
          const cursor = vp.children[commonPrefix];
          if (node) {
            if (node !== cursor) vp.insertBefore(node, cursor || null);
            existingNodes.delete(row.key);
          } else {
            const tpl = document.createElement("template");
            tpl.innerHTML = row.html;
            vp.insertBefore(tpl.content, cursor || null);
          }
          commonPrefix += 1;
        }
      }
      while (vp.children.length > commonPrefix) {
        vp.lastElementChild.remove();
      }
      if (commonPrefix < nextRows.length) {
        const tpl = document.createElement("template");
        tpl.innerHTML = nextRows
          .slice(commonPrefix)
          .map((r) => r.html)
          .join("");
        vp.appendChild(tpl.content);
      }
    } else {
      vp.innerHTML = nextRows.map((r) => r.html).join("");
      if (prevSame && !scrollToBottom) {
        vp.scrollTop = prevScrollTop;
      }
    }
    renderedChatState.sessionKey = currentSessionKey;
    renderedChatState.rows = nextRows;
  }

  renderInteractionDock();
  renderGlobalInteractionBanner();
  let contentReady;
  if (changed) {
    // Rebuild transcript-derived controls only when the persisted messages change.
    if (!prevSame || renderedChatState.messages !== msgs || renderedChatState.messageCount !== msgs.length) {
      renderedChatState.messages = msgs;
      renderedChatState.messageCount = msgs.length;
      const jumpMsgs = msgs.flatMap((message, index) => {
        if (message.role !== "user" || message.systemContext) return [];
        const text = String(message.text || "");
        return [{ ...message, id: "user:" + index + ":" + text.length + ":" + text.slice(0, 24) }];
      });
      renderPromptJumpRail({ railEl: $("promptJumpRail"), viewportEl: vp, messages: jumpMsgs });
      const extractedPlan = extractActivePlanItems(msgs);
      renderPlanProgressStrip({
        containerEl: $("planProgressStrip"),
        items: Array.isArray(extractedPlan) ? extractedPlan : extractedPlan?.items || [],
      });
    }
    contentReady = hydrateMermaidBlocks(vp).catch(() => {});
  }
  renderActiveFollowupQueue();
  if (scrollToBottom || (changed && wasNearBottom)) {
    renderedChatState.hasUnseenUpdates = false;
    const renderedRows = renderedChatState.rows;
    scrollTranscriptToBottom(vp, () => renderedChatState.sessionKey === currentSessionKey &&
      renderedChatState.rows === renderedRows && state.activeView === "launchpad",
    () => updateJumpBottomButton({ markNew: false }), contentReady);
  } else {
    const maxTop = Math.max(0, vp.scrollHeight - vp.clientHeight);
    if (vp.scrollTop > maxTop) vp.scrollTop = maxTop;
    const hasNewContent = prevSame && changed && (nextRows.length > prevRows.length || firstChangedRow < nextRows.length);
    updateJumpBottomButton({ markNew: hasNewContent });
  }
}

const msgRenderCache = new Map();
const expandedFoldIdsBySession = new Map();
const lazyFoldFactories = new Map();
const collapsedLiveFoldIds = new Set();
let _rafChatId = 0;
let _rafRailId = 0;
let _railCoalesceTimer = null;
let _chatTypingUntil = 0;
let _chatScrollingUntil = 0;
let _activeImeComposing = false;
let _deferredChatRenderTimer = null;

function rememberOpenFold(sessionKey, foldId) {
  if (!sessionKey || !foldId) return;
  let set = expandedFoldIdsBySession.get(sessionKey);
  if (!set) {
    if (expandedFoldIdsBySession.size >= 40) {
      const oldestKey = expandedFoldIdsBySession.keys().next().value;
      if (oldestKey !== undefined) expandedFoldIdsBySession.delete(oldestKey);
    }
    set = new Set();
    expandedFoldIdsBySession.set(sessionKey, set);
  }
  set.add(foldId);
}

function forgetOpenFold(sessionKey, foldId) {
  if (!sessionKey || !foldId) return;
  expandedFoldIdsBySession.get(sessionKey)?.delete(foldId);
}

function fastFoldPreview(raw, maxLen = 76) {
  const s = String(raw || "");
  if (!s) return "";
  const sliced = s.length > 2048 ? s.slice(0, 2048) : s;
  return toPlainSummary(stripRawProtocolNoise(sliced), maxLen);
}

// Keep the native click target mounted from pointer-down through pointer-up.
function patchExecutionGroupRow(node, previous, next) {
  if (!previous.isStepGroup || !next.isStepGroup) return false;
  const details = node?.querySelector?.("details.msg-step-group");
  const summary = details?.querySelector(":scope > summary");
  const badge = summary?.querySelector(".fold-badge");
  const title = summary?.querySelector(".fold-title");
  const body = details?.querySelector(":scope > .msg-step-group-body");
  if (!badge || !title || !body) return false;

  if (badge.textContent !== next.summaryBadge) badge.textContent = next.summaryBadge;
  if (title.textContent !== next.summaryTitle) title.textContent = next.summaryTitle;

  if (!details.open) {
    // Reopening must hydrate the current steps even if this body was opened before.
    body.replaceChildren();
    body.setAttribute("data-lazy-fold", next.key);
    return true;
  }

  const appendOnly = !body.hasAttribute("data-lazy-fold") &&
    body.children.length === previous.stepRows.length &&
    previous.stepRows.every((row, index) =>
      next.stepRows[index]?.key === row.key && next.stepRows[index].sig === row.sig);
  const changedSteps = appendOnly ? next.stepRows.slice(previous.stepRows.length) : next.stepRows;
  if (!appendOnly) body.replaceChildren();
  body.removeAttribute("data-lazy-fold");
  if (changedSteps.length) {
    const template = document.createElement("template");
    template.innerHTML = changedSteps.map((row) => row.html).join("");
    body.appendChild(template.content);
  }
  return true;
}

function hydrateLazyDetailsFold(detailsEl) {
  if (!detailsEl || !detailsEl.open) return false;
  const foldId = detailsEl.getAttribute("data-fold-id");
  if (!foldId) return false;
  let slot = null;
  for (const child of detailsEl.children) {
    if (child.getAttribute?.("data-lazy-fold") === foldId) {
      slot = child;
      break;
    }
  }
  if (!slot) return false;
  const factory = lazyFoldFactories.get(foldId);
  if (typeof factory !== "function") return false;
  const rendered = factory();
  if (slot.classList.contains("fold-lazy-slot")) {
    slot.outerHTML = rendered;
  } else {
    slot.removeAttribute("data-lazy-fold");
    slot.innerHTML = rendered;
  }
  hydrateMermaidBlocks(detailsEl).catch(() => {});
  return true;
}


function deferBusyChatRender() {
  const now = Date.now();
  const astTypingUntil = typeof getAssistantComposerTypingUntil === "function" ? getAssistantComposerTypingUntil() : 0;
  const imeComposing = _activeImeComposing || (typeof isAssistantImeComposing === "function" && isAssistantImeComposing());
  const waitUntil = Math.max(_chatTypingUntil, _chatScrollingUntil, astTypingUntil);
  if (!imeComposing && now >= waitUntil) return false;
  if (!_deferredChatRenderTimer) {
    _deferredChatRenderTimer = setTimeout(() => {
      _deferredChatRenderTimer = null;
      scheduleActiveChatRender();
    }, imeComposing ? 220 : Math.max(20, Math.min(480, waitUntil - now + 16)));
  }
  return true;
}

function scheduleActiveChatRender({ immediate = false } = {}) {
  if (!immediate && deferBusyChatRender()) {
    return;
  }
  if (_deferredChatRenderTimer) {
    clearTimeout(_deferredChatRenderTimer);
    _deferredChatRenderTimer = null;
  }
  if (_rafChatId) return;
  _rafChatId = requestAnimationFrame(() => {
    _rafChatId = 0;
    renderActiveChat();
  });
}

function scheduleRailRender() {
  if (_railCoalesceTimer || _rafRailId) return;
  _railCoalesceTimer = setTimeout(() => {
    _railCoalesceTimer = null;
    _rafRailId = requestAnimationFrame(() => {
      _rafRailId = 0;
      renderSessionRail({ deferIfBusy: true });
    });
  }, 100);
}

function buildHistoricalChatRows({ msgs, currentSessionKey, openStepIds, renderCtx, meta, isRunning, live }) {
  const lastUserIdxInMsgs = msgs.findLastIndex((item) => item?.role === "user" && !item.systemContext);
  const promotedAssistantIndices = new Set();
  {
    let turnId;
    let turnHasPrimaryAssistant = false;
    let lastCommentaryIdxInTurn = -1;
    const finalizeTurnCheck = () => {
      if (!turnHasPrimaryAssistant && lastCommentaryIdxInTurn >= 0) {
        promotedAssistantIndices.add(lastCommentaryIdxInTurn);
      }
      turnHasPrimaryAssistant = false;
      lastCommentaryIdxInTurn = -1;
    };
    for (let i = 0; i < msgs.length; i++) {
      const item = msgs[i];
      if (!item || item.systemContext) continue;
      const itemTurnId = item.turnId;
      const sameTurn = itemTurnId && itemTurnId === turnId;
      // A steering prompt is another user row in the same native turn.
      if (!sameTurn && (item.role === "user" || (itemTurnId && turnId))) {
        finalizeTurnCheck();
        turnId = undefined;
      }
      if (itemTurnId) turnId = itemTurnId;
      if (item.role === "user") lastCommentaryIdxInTurn = -1;
      if (item.role === "assistant") {
        if (item.phase === "commentary" && !(Array.isArray(item.images) && item.images.length > 0)) {
          lastCommentaryIdxInTurn = i;
        } else if (stripRawProtocolNoise(item.text).trim() || (Array.isArray(item.images) && item.images.length > 0)) {
          turnHasPrimaryAssistant = true;
        }
      }
    }
    if (!isRunning) finalizeTurnCheck();
  }

  lazyFoldFactories.clear();
  const rawRows = msgs.map((m, idx) => {
    let rowKey = String(m.id || (m.role + "-" + idx));
    if (m.role === "user") {
      const uTxt = String(m.text || "");
      rowKey = "user:" + idx + ":" + uTxt.length + ":" + uTxt.slice(0, 24);
      if (
        pendingOptimisticUser &&
        pendingOptimisticUser.sessionKey === currentSessionKey &&
        m.id !== pendingOptimisticUser.id &&
        !pendingOptimisticUser.priorUserIds.has(m.id) &&
        (pendingOptimisticUser.text
          ? pendingOptimisticUser.text.trim() === uTxt.trim()
          : pendingOptimisticUser.images.length > 0 &&
            pendingOptimisticUser.images.length === m.images?.length &&
            pendingOptimisticUser.images.every((image, index) => image.url && image.url === m.images[index]?.url))
      ) {
        pendingOptimisticUser = null;
      }
    }
    const imgSig = Array.isArray(m.images) && m.images.length ? m.images.map((im) => im?.url || "").join(",") : "";
    if (m.role === "user") {
      if (m.systemContext) {
        const foldId = m.id || ("sysctx-" + idx);
        const isOpen = openStepIds.has(foldId);
        const preview = fastFoldPreview(m.text, 78);
        const renderSysBody = () =>
          '<div class="fold-body fold-body-md markdown-body">' +
          renderMarkdown(m.text, renderCtx) +
          "</div>";
        if (!isOpen) lazyFoldFactories.set(foldId, renderSysBody);
        const html =
          '<div class="msg-row msg-row-step"><details class="msg-fold is-system-ctx" data-fold-id="' +
          esc(foldId) +
          '"' +
          (isOpen ? " open" : "") +
          '><summary><span class="fold-dot is-group" aria-hidden="true"></span><span class="fold-kind">系统上下文</span>' +
          (preview ? '<span class="fold-title">' + esc(preview) + "</span>" : "") +
          "</summary>" +
          (isOpen ? renderSysBody() : '<div class="fold-lazy-slot" data-lazy-fold="' + esc(foldId) + '"></div>') +
          "</details></div>";
        return { key: rowKey, sig: html, html, isStep: false };
      }
      const clampId = currentSessionKey + ":" + rowKey;
      const isClampedExpanded = expandedUserClampIds.has(clampId);
      const rawUserBody = renderUserMessageContent(m.text, m.images || [], renderCtx);
      const userBody = buildClampedUserHtml(rawUserBody, m.text, clampId, isClampedExpanded);
      const html = '<div class="msg-row user" data-msg-id="' + esc(rowKey) + '"><div class="msg-bubble">' + userBody + "</div></div>";
      return { key: rowKey, sig: html, html, isStep: false };
    }
    if (m.role === "system" && m.status === "error") {
      const html =
        '<div class="msg-row" data-msg-id="' + esc(rowKey) + '"><div class="msg-bubble" style="border-color:rgba(239,68,68,.45);color:#f87171">' +
        renderMarkdown(m.text, renderCtx) +
        renderMessageImagesHtml(m.images || [], renderCtx) +
        "</div></div>";
      return { key: rowKey, sig: html, html, isStep: false };
    }
    if (m.role === "tool" && m.collapsible === false) {
      const label = m.title ? esc(toPlainSummary(m.title, 96)) : "交互问答";
      const html =
        '<div class="msg-row" data-msg-id="' + esc(rowKey) + '"><div class="msg-bubble msg-qa-history"><div class="msg-qa-title">💬 ' +
        label +
        "</div>" +
        renderMarkdown(stripRawProtocolNoise(m.text), renderCtx) +
        renderMessageImagesHtml(m.images || [], renderCtx) +
        "</div></div>";
      return { key: rowKey, sig: html, html, isStep: false };
    }
    const isCommentaryStep =
      m.role === "assistant" &&
      m.phase === "commentary" &&
      !promotedAssistantIndices.has(idx) &&
      !(Array.isArray(m.images) && m.images.length > 0);
    if (m.role === "reasoning" || m.role === "tool" || isCommentaryStep) {
      const stepRole = isCommentaryStep ? "commentary" : m.role;
      const foldKindCls =
        stepRole === "reasoning"
          ? "is-reasoning"
          : stepRole === "commentary"
          ? "is-commentary"
          : "is-tool";
      const icon =
        stepRole === "reasoning"
          ? '<span class="fold-dot is-reasoning" aria-hidden="true"></span><span class="fold-kind">思考摘要</span>'
          : stepRole === "commentary"
          ? '<span class="fold-dot is-commentary" aria-hidden="true"></span><span class="fold-kind">进展说明</span>'
          : '<span class="fold-dot is-tool" aria-hidden="true"></span><span class="fold-kind">工具执行</span>';
      const foldId = m.id || (stepRole + "-" + String(m.title || "").slice(0, 24) + "-" + String(m.text || "").length);
      const isOpen = openStepIds.has(foldId);
      const hasToolImgs = Array.isArray(m.images) && m.images.length > 0;
      const imgBadge = hasToolImgs ? '<span class="fold-badge">' + m.images.length + " 张图</span>" : "";
      const summaryText = m.title
        ? toPlainSummary(m.title, 76)
        : stepRole === "commentary" || stepRole === "reasoning"
        ? fastFoldPreview(m.text, 76)
        : "";
      const renderStepBody = () => {
        const cleanedFoldText = stripRawProtocolNoise(m.text);
        return stepRole === "reasoning" || stepRole === "commentary"
          ? '<div class="fold-body fold-body-md markdown-body">' +
            renderMarkdown(cleanedFoldText, renderCtx) +
            renderMessageImagesHtml(m.images || [], { ...renderCtx, compact: true }) +
            "</div>"
          : formatToolBodyHtml(cleanedFoldText, renderCtx);
      };
      if (!isOpen) lazyFoldFactories.set(foldId, renderStepBody);
      const toolStripHtml =
        stepRole === "tool" && hasToolImgs
          ? '<div class="tool-media-strip">' + renderMessageImagesHtml(m.images || [], { ...renderCtx, compact: true }) + "</div>"
          : "";
      const html =
        '<div class="msg-row msg-row-step"><details class="msg-fold ' +
        foldKindCls +
        '" data-fold-id="' +
        esc(foldId) +
        '"' +
        (isOpen ? " open" : "") +
        "><summary>" +
        icon +
        (summaryText ? '<span class="fold-title">' + esc(summaryText) + "</span>" : "") +
        imgBadge +
        "</summary>" +
        (isOpen ? renderStepBody() : '<div class="fold-lazy-slot" data-lazy-fold="' + esc(foldId) + '"></div>') +
        "</details>" +
        toolStripHtml +
        "</div>";
      return {
        key: rowKey,
        foldId,
        sig: html,
        html,
        isStep: !hasToolImgs,
        stepRole,
        stepPreview: summaryText || fastFoldPreview(m.text, 64),
      };
    }
    const rawTxt = String(m.text || "");
    const txtLen = rawTxt.length;
    const activeRunStartedAt = Number(live?.startedAtMs || 0);
    const messageCreatedAt = Number(m.createdAtMs || 0);
    // A merge can append cached replies after the current user entry.
    const historicalReply = idx < lastUserIdxInMsgs ||
      (isRunning && activeRunStartedAt > 0 && messageCreatedAt > 0 && messageCreatedAt < activeRunStartedAt);
    const deferBody = m.role === "assistant" && historicalReply && txtLen >= 16_000;
    const replyOpen = deferBody && openStepIds.has(rowKey);
    if (deferBody && !replyOpen) lazyFoldFactories.set(rowKey, () => renderMarkdown(rawTxt, renderCtx));
    const cacheKey = [deferBody, replyOpen, currentSessionKey, rowKey, m.role, m.status || "", renderCtx.harness, renderCtx.cwd, imgSig].join("|");
    const cached = msgRenderCache.get(cacheKey);
    let html = cached?.text === rawTxt ? cached.html : null;
    if (html) {
      msgRenderCache.delete(cacheKey);
      msgRenderCache.set(cacheKey, { text: rawTxt, html });
    } else {
      html = buildAssistantBubbleHtml(m.text, meta.label, fmtTime(m.createdAtMs), { images: m.images || [], rowKey, deferBody, replyOpen, ...renderCtx });
      if (msgRenderCache.size >= 600) {
        const oldestKey = msgRenderCache.keys().next().value;
        if (oldestKey !== undefined) msgRenderCache.delete(oldestKey);
      }
      msgRenderCache.set(cacheKey, { text: rawTxt, html });
    }
    // The disclosure already toggles in the DOM. An unrelated SSE update must
    // keep that node, including an expanded reply and keyboard focus.
    const sig = [rowKey, m.role, m.status || "", m.createdAtMs || 0, renderCtx.cwd, imgSig, deferBody, rawTxt].join("\x1f");
    return { key: rowKey, sig, html, isStep: false };
  });

  // Group >= 2 consecutive collapsible commentary/reasoning/tool steps into a native execution timeline
  const nextRows = [];
  for (let i = 0; i < rawRows.length; i++) {
    if (!rawRows[i].isStep) {
      nextRows.push(rawRows[i]);
      continue;
    }
    let j = i;
    while (j < rawRows.length && rawRows[j].isStep) j++;
    const count = j - i;
    if (count < 2) {
      for (let k = i; k < j; k++) nextRows.push(rawRows[k]);
    } else {
      const slice = rawRows.slice(i, j);
      const cCount = slice.filter((r) => r.stepRole === "commentary").length;
      const rCount = slice.filter((r) => r.stepRole === "reasoning").length;
      const tCount = slice.length - cCount - rCount;
      const breakdownParts = [];
      if (cCount > 0) breakdownParts.push(cCount + " 进展");
      if (tCount > 0) breakdownParts.push(tCount + " 工具");
      if (rCount > 0) breakdownParts.push(rCount + " 思考");
      let lastPreview = "";
      for (let p = slice.length - 1; p >= 0; p--) {
        if (slice[p].stepPreview) {
          lastPreview = slice[p].stepPreview;
          break;
        }
      }
      const titleDesc =
        breakdownParts.join(" / ") + (lastPreview ? " · " + lastPreview : "");
      let anchorKey = "head";
      for (let b = i - 1; b >= 0; b--) {
        if (!rawRows[b].isStep) {
          anchorKey = rawRows[b].key;
          break;
        }
      }
      const firstStepKey = slice[0]?.foldId || slice[0]?.key || anchorKey;
      const grpId = "grp-" + firstStepKey;
      const isTrailingGroup = j >= rawRows.length || (j === rawRows.length - 1 && !rawRows[j].isStep);
      const anyInnerOpen = slice.some((r) => r.foldId && openStepIds.has(r.foldId));
      const promotedFromLive =
        isTrailingGroup &&
        (!live || live.status !== "running") &&
        (openStepIds.has("__live_tools__") || openStepIds.has("__live_commentaries__"));
      const isGrpOpen =
        openStepIds.has(grpId) ||
        openStepIds.has("grp-" + anchorKey) ||
        anyInnerOpen ||
        promotedFromLive;
      if (isGrpOpen && typeof rememberOpenFold === "function") {
        rememberOpenFold(currentSessionKey, grpId);
        if (promotedFromLive) {
          forgetOpenFold(currentSessionKey, "__live_tools__");
          forgetOpenFold(currentSessionKey, "__live_commentaries__");
        }
      }
      const grpOpen = isGrpOpen ? " open" : "";
      const renderGroupBody = () => slice.map((r) => r.html).join("");
      lazyFoldFactories.set(grpId, renderGroupBody);
      const summaryInnerHtml =
        '<span class="fold-dot is-group" aria-hidden="true"></span><span class="fold-kind">执行过程</span><span class="fold-badge">' +
        count + ' 步</span><span class="fold-title">' + esc(titleDesc) + "</span>";
      const html =
        '<div class="msg-row msg-row-step"><details class="msg-fold msg-step-group" data-fold-id="' +
        esc(grpId) +
        '"' +
        grpOpen +
        "><summary>" + summaryInnerHtml + "</summary>" +
        (isGrpOpen
          ? '<div class="fold-body msg-step-group-body">' + renderGroupBody() + "</div>"
          : '<div class="fold-body msg-step-group-body" data-lazy-fold="' + esc(grpId) + '"></div>') +
        "</details></div>";
      nextRows.push({
        key: grpId, sig: html, html, isStepGroup: true,
        summaryBadge: count + " 步", summaryTitle: titleDesc, stepRows: slice,
      });
    }
    i = j - 1;
  }

  return nextRows;
}

let sseFocusRevision = 0;
function sendSseFocus() {
  if (!state.sseClientId) return;
  const revision = ++sseFocusRevision;
  const csrf = getCsrfToken();
  fetch("/api/events/focus", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: {
      "Content-Type": "application/json",
      ...(csrf ? { "X-Harness-CSRF": csrf } : {}),
    },
    body: JSON.stringify({
      clientId: state.sseClientId,
      harness: state.activeSession?.harness || "",
      sessionId: state.activeSession?.id || "",
      revision,
    }),
  }).catch(() => {});
}

function canConnectSSE() {
  return state.authenticated && document.visibilityState === "visible";
}

function stopSSE() {
  if (state.sseReconnectTimer) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }
  const es = state.es;
  state.es = null;
  state.sseClientId = "";
  es?.close();
}

function pauseSSE() {
  stopSSE();
  lastWakeProbeAt = 0;
}

function connectSSE() {
  stopSSE();
  if (!canConnectSSE()) return;
  const qs = "?format=console" + (state.lastSseSeq > 0 ? "&afterSeq=" + encodeURIComponent(state.lastSseSeq) : "");
  const es = new EventSource("/api/events" + qs);
  state.es = es;
  state.sseConnectStartedAt = Date.now();
  es.onopen = () => {
    if (state.es !== es) return;
    state.sseRetryAttempt = 0;
    state.lastSseEventAt = Date.now();
    setMacOffline(false);
    $("sseStatusPill")?.classList.remove("offline");
    if ($("sseStatusText")) $("sseStatusText").textContent = "实时在线";
  };
  es.onerror = () => {
    if (state.es !== es) return;
    $("sseStatusPill")?.classList.add("offline");
    if ($("sseStatusText")) $("sseStatusText").textContent = "重连中…";
    if (es.readyState === EventSource.CLOSED && canConnectSSE()) {
      const delay = Math.min(12_000, 1500 * Math.pow(2, Math.min(state.sseRetryAttempt, 3)));
      state.sseRetryAttempt += 1;
      if (state.sseReconnectTimer) clearTimeout(state.sseReconnectTimer);
      state.sseReconnectTimer = setTimeout(() => {
        state.sseReconnectTimer = null;
        if (state.authenticated && (!state.es || state.es.readyState === EventSource.CLOSED)) {
          connectSSE();
        }
      }, delay);
    }
  };
  es.onmessage = async (ev) => {
    if (state.es !== es) return;
    const now = Date.now();
    state.lastSseEventAt = now;
    let evt;
    try {
      evt = JSON.parse(ev.data);
    } catch {
      return;
    }
    const isReconnect = state.lastSseSeq > 0;
    if (evt.seq != null && Number.isFinite(Number(evt.seq)) && Number(evt.seq) > state.lastSseSeq) {
      state.lastSseSeq = Number(evt.seq);
    }
    if (evt.type === "ping") {
      return;
    }
    state.lastDataEventAt = now;
    if (
      state.activeSession &&
      (evt.harness || evt.session?.harness) === state.activeSession.harness &&
      String(evt.sessionId || evt.session?.id || "") === String(state.activeSession.id)
    ) {
      lastActiveSessionEventAt = now;
    }
    if (evt.type === "connected") {
      state.sseClientId = evt.clientId || "";
      setMacOffline(false);
      updateCopilotDesktopOnline(evt.copilotDesktopOnline);
      sendSseFocus();
      if (Array.isArray(evt.pendingInteractions)) {
        applyInteractionSnapshot(evt.pendingInteractions, evt.pendingInteractionsSeq, { reset: evt.replayReset === true });
        renderSessionRail();
        renderGlobalInteractionBanner();
        renderInteractionDock();
        refreshActivityUi();
      }
      if (evt.replayReset) {
        state.lastSseSeq = evt.seq != null && Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0;
        void refreshBootstrapSilent();
        if (state.activeView === "assistant") {
          void ensureAssistantLoaded({ force: true, probe: false });
        }
        if (state.activeView === "kb") {
          void ensureKbLoaded().catch(() => {});
        }
      }
      if ((isReconnect || evt.replayReset) && state.activeSession?.harness && state.activeSession?.id) {
        // The replay ring omits focus-scoped deltas and transcript snapshots.
        void refreshActiveSessionInPlace(state.activeSession.harness, state.activeSession.id);
      }
      return;
    }
    if (evt.type === "desktop.connection_changed" && evt.harness === "copilot") {
      updateCopilotDesktopOnline(evt.online);
      return;
    }
    if (evt.type === "interaction.requested") {
      if (isCoveredInteractionEvent(evt.seq)) return;
      const interaction = evt.interaction || evt;
      const isNew = upsertPendingInteraction(interaction);
      renderSessionRail();
      renderGlobalInteractionBanner();
      refreshActivityUi();
      if (
        state.activeSession?.harness === interaction.harness &&
        String(state.activeSession?.id) === String(interaction.sessionId) &&
        state.chatDetail
      ) {
        renderActiveChat({ scrollToBottom: false });
      } else {
        renderInteractionDock();
      }
      if (isNew) {
        const hLabel = getHarnessMeta(interaction.harness).shortLabel || interaction.harness;
        toast("💬 " + hLabel + " 弹出问题，等待你回复");
        attentionTracker?.maybeNotify?.({
          title: hLabel + " 需要你的确认",
          body: summarizeInteractionPrompt(interaction),
          key: "iq:" + interaction.requestId,
          onOpen: () => {
            switchToView("launchpad", { syncHash: false });
            openSession(interaction.harness, interaction.sessionId);
          },
        });
      }
      return;
    }
    if (evt.type === "interaction.resolved") {
      if (isCoveredInteractionEvent(evt.seq)) return;
      removePendingInteraction(evt.requestId, evt.harness || "", evt.sessionId || "");
      renderSessionRail();
      renderGlobalInteractionBanner();
      refreshActivityUi();
      if (
        state.activeSession?.harness === evt.harness &&
        String(state.activeSession?.id) === String(evt.sessionId) &&
        state.chatDetail
      ) {
        renderActiveChat({ scrollToBottom: false });
      } else {
        renderInteractionDock();
      }
      return;
    }
    if (evt.type === "meta.updated" && Array.isArray(evt.groups)) {
      state.groups = evt.groups;
      renderSessionRail();
      if (state.activeSession && state.chatDetail) renderActiveChat();
      return;
    }
    if (evt.type === "handoff.created" || evt.type === "relay.updated") {
      scheduleRailRender();
      if (eventTouchesActiveSession(evt)) {
        if (evt.link) upsertActiveSessionLink(evt.link);
        refreshActiveSessionLinks(state.activeSession.harness, state.activeSession.id);
      }
      return;
    }
    if (evt.type === "memory.updated") {
      composerAssist?.invalidateCaches?.();
      handleMemorySseEvent(evt);
      return;
    }
    if (String(evt.type || "").startsWith("assistant.")) {
      handleAssistantSseEvent(evt);
      return;
    }
    if (evt.type === "discovery.updated") {
      if (evt.discovery) state.discovery = evt.discovery;
      void refreshDiscoverySilent();
      void refreshBootstrapSilent();
      return;
    }
    if (evt.type === "sessions.sync" && Array.isArray(evt.sessions)) {
      state.sessions = smartMergeSessions(evt.sessions);
      pruneStaleLiveStreams(state.sessions);
      if (Array.isArray(evt.pendingInteractions)) {
        applyInteractionSnapshot(evt.pendingInteractions, evt.pendingInteractionsSeq ?? evt.seq);
      } else if (evt.sessions.some((session) => session?.pendingInteractionCount > 0 &&
          getPendingInteractionsForSession(session.harness, session.id).length < session.pendingInteractionCount)) {
        void refreshPendingInteractions();
      }
      syncAttentionAfterSessionsUpdate(state.sessions);
      renderSessionRail();
      renderGlobalInteractionBanner();
      syncAssistantLiveSessions();
      if (state.activeSession && state.chatDetail) {
        const matched = evt.sessions.find(
          (x) =>
            x.harness === state.activeSession.harness &&
            (x.id === state.activeSession.id ||
              (x.harness === "openclaw" && state.chatDetail.session?.sessionKey && x.sessionKey === state.chatDetail.session.sessionKey))
        );
        if (matched) {
          applyActiveSessionSummary(matched);
        }
      }
      renderInteractionDock();
      return;
    }
    if (!evt.harness || !evt.sessionId) return;
    const key = evt.harness + ":" + evt.sessionId;

    if (evt.type === "session.deleted") {
      followupImages?.clearKey?.(key);
      followupQuotes?.clearKey?.(key);
      followupQueue?.clear?.(key);
      pendingQueueCompletions.delete(key);
      draftHistoryStore?.clearDraft?.(key);
      state.liveStream.delete(key);
      state.sessions = state.sessions.filter((s) => !(s.harness === evt.harness && s.id === evt.sessionId));
      attentionTracker?.markRead?.(key);
      syncAttentionAfterSessionsUpdate(state.sessions);
      refreshActivityUi();
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
        showHeroLaunchpad({ syncHash: true });
      } else {
        renderSessionRail();
      }
      renderGlobalInteractionBanner();
      syncAssistantLiveSessions();
      return;
    }

    const findSessionIdx = (h, sid, sessObj) =>
      state.sessions.findIndex(
        (x) =>
          x.harness === h &&
          (x.id === sid || (h === "openclaw" && sessObj?.sessionKey && x.sessionKey === sessObj.sessionKey))
      );
    const sortSessionsInPlace = () => {
      state.sessions.sort((a, b) => {
        const waitDiff = Number(isSessionWaitingInput(b)) - Number(isSessionWaitingInput(a));
        if (waitDiff !== 0) return waitDiff;
        const runDiff = Number(isSessionRunning(b)) - Number(isSessionRunning(a));
        if (runDiff !== 0) return runDiff;
        const timeDiff = (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
        if (timeDiff !== 0) return timeDiff;
        return zhCollator ? zhCollator.compare(a.title || "", b.title || "") : 0;
      });
    };

    if (evt.type === "run.desktop_sync" && evt.desktopSync) {
      const session = state.sessions.find((row) => row.harness === evt.harness && row.id === evt.sessionId);
      if (session) session.desktopSync = evt.desktopSync;
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId &&
          state.chatDetail?.session) {
        state.chatDetail.session.desktopSync = evt.desktopSync;
        scheduleActiveChatRender();
      }
      return;
    }
    if (evt.type === "session.updated" && evt.harness === "copilot" && evt.desktopNative === true && isCopilotDesktopTurn(evt.turnId)) {
      const live = state.liveStream.get(key);
      if (live && (!evt.runId || live.runId === evt.runId)) {
        if (evt.previousTurnId && live.turnId === evt.previousTurnId) {
          followupQueue?.bindPendingTurn(key, evt.turnId, { replace: true });
        }
        live.turnId = evt.turnId;
      }
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId && state.chatDetail?.session) {
        activeSessionStateSeq += 1;
        state.chatDetail.activeTurnId = evt.turnId;
        applyCopilotSteeringStart(state.chatDetail, evt);
        renderActiveChat();
      }
      return;
    }
    if (evt.type === "session.snapshot" && evt.session) {
      const live = state.liveStream.get(key);
      if ((evt.harness === "codex" || evt.harness === "copilot") && evt.session.status === "idle" && evt.terminalTurnId &&
          live?.status === "running" && live.turnId && live.turnId !== evt.terminalTurnId) return;
      const isActiveSession = state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId;
      if (isActiveSession) activeSessionStateSeq += 1;
      const isActiveChat = isActiveSession && state.chatDetail;
      const idx = findSessionIdx(evt.harness, evt.sessionId, evt.session);
      if (idx >= 0) {
        state.sessions[idx] = { ...state.sessions[idx], ...evt.session };
      } else {
        state.sessions.unshift(evt.session);
      }
      sortSessionsInPlace();
      if (!isActiveChat && evt.session.status && !isActiveJobStatus(evt.session.status) && isActiveJobStatus(live?.status)) {
        live.status = evt.session.status;
      }
      syncAttentionAfterSessionsUpdate(state.sessions);
      scheduleRailRender();
      renderGlobalInteractionBanner();
      syncAssistantLiveSessions();
      if (isActiveChat) {
        applyActiveSessionSummary(evt.session, evt);
      }
      if (evt.harness === "codex" || evt.harness === "copilot") {
        void reconcileNativeQueue(evt.harness, evt.sessionId, evt);
      }
      return;
    }

    if (evt.type === "session.transcript_unavailable") {
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
        void refreshActiveSessionInPlace(evt.harness, evt.sessionId, { limit: 180 });
      }
      return;
    }

    if (evt.type === "session.transcript") {
      if (!evt.session || !Array.isArray(evt.messages)) return;
      const live = state.liveStream.get(key);
      if ((evt.harness === "codex" || evt.harness === "copilot") && evt.session?.status === "idle" && evt.terminalTurnId &&
          live?.status === "running" && live.turnId && live.turnId !== evt.terminalTurnId) return;
      const isFocused = state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId;
      const incoming = { ...evt, session: { ...evt.session, harness: evt.harness, id: evt.sessionId } };
      const observed = isFocused ? retainObservedTranscriptTail(state.chatDetail, incoming) : incoming;
      if (observed.session !== incoming.session) return;
      const idx = findSessionIdx(evt.harness, evt.sessionId, evt.session);
      if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...evt.session };
      if (evt.session.status && !isActiveJobStatus(evt.session.status)) {
        state.liveStream.delete(key);
      }
      syncAttentionAfterSessionsUpdate(state.sessions);
      scheduleRailRender();
      renderGlobalInteractionBanner();
      if (isFocused) {
        activeTranscriptSeq += 1;
        activeSessionStateSeq += 1;
        let nextMessages = mergeWindowedTranscriptMessages(state.chatDetail?.messages, observed.messages, observed);
        if (pendingOptimisticUser && pendingOptimisticUser.sessionKey === key) {
          const optText = String(pendingOptimisticUser.text || "").trim();
          const optImages = Array.isArray(pendingOptimisticUser.images) ? pendingOptimisticUser.images : [];
          const alreadyPresent = nextMessages.some((m) => {
            if (m?.role !== "user") return false;
            if (m.id === pendingOptimisticUser.id) return true;
            if (pendingOptimisticUser.priorUserIds?.has(m.id)) return false;
            if (optText && String(m.text || "").trim() === optText) return true;
            if (!optText && optImages.length && Array.isArray(m.images) && m.images.length === optImages.length) {
              return m.images.every((im, i) => im?.url && im.url === optImages[i]?.url);
            }
            return false;
          });
          if (!alreadyPresent && (optText || optImages.length)) {
            nextMessages = [
              ...nextMessages,
              {
                id: pendingOptimisticUser.id,
                role: "user",
                text: optText,
                ...(optImages.length ? { images: optImages } : {}),
                turnId: pendingOptimisticUser.turnId,
                createdAtMs: Date.now(),
              },
            ];
          }
        }
        state.chatDetail = {
          ...(state.chatDetail || {}),
          session: { ...(state.chatDetail?.session || {}), ...(evt.session || {}) },
          messages: nextMessages,
          activeTurnId: evt.activeTurnId || null,
          terminalTurnId: evt.terminalTurnId,
          terminalTurnStatus: evt.terminalTurnStatus,
          terminalTurnEndedAtMs: evt.terminalTurnEndedAtMs,
          ...(Object.hasOwn(evt, "canSteer") ? { canSteer: evt.canSteer } : {}),
          ...(Object.hasOwn(evt, "canInterrupt") ? { canInterrupt: evt.canInterrupt } : {}),
          ...(Object.hasOwn(evt, "desktopRegistered") ? { desktopRegistered: evt.desktopRegistered } : {}),
          ...(Object.hasOwn(evt, "desktopLiveBridge") ? { desktopLiveBridge: evt.desktopLiveBridge } : {}),
          artifacts: evt.artifacts || state.chatDetail?.artifacts || [],
          ...(evt.links ? { links: evt.links } : {}),
        };
        if (typeof cacheSessionDetail === "function") cacheSessionDetail(key, state.chatDetail);
        scheduleActiveChatRender();
      }
      void reconcileNativeQueue(evt.harness, evt.sessionId, evt);
      return;
    }

    if (!String(evt.type || "").startsWith("run.")) return;

    const cur = state.liveStream.get(key) || {
      runId: evt.runId,
      text: "",
      reasoning: "",
      tools: [],
      status: "running",
      startedAtMs: Date.now(),
    };
    const previousTurnId = cur.turnId;
    const matchingRun = !evt.runId || !cur.runId || evt.runId === cur.runId;
    const terminalTurnId = evt.turnId || (matchingRun ? previousTurnId : "");
    // Steering can attach another run ID to the same native turn. Other late events must not alter it.
    const matchingTurn = previousTurnId && evt.turnId ? previousTurnId === evt.turnId : matchingRun;
    if (evt.retired || (evt.type !== "run.started" && !matchingTurn) ||
        (evt.type === "run.started" && evt.steered && previousTurnId && evt.turnId && !matchingTurn)) return;
    if (evt.type === "run.started" && evt.runId && cur.runId && !matchingRun && !evt.steered) {
      cur.text = "";
      cur.reasoning = "";
      cur.tools = [];
      cur.turnId = "";
      cur.startedAtMs = Date.now();
      cur.localStartedAtMs = 0;
      cur.lastDeltaSegId = "";
      cur.lastCommentarySegId = "";
      cur.commentaries = [];
      cur.liveCommentary = "";
    }
    if (evt.runId && (matchingRun || evt.type === "run.started") && !(evt.steered && cur.runId && evt.turnId === cur.turnId)) cur.runId = evt.runId;
    if (!cur.startedAtMs) cur.startedAtMs = Date.now();
    if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
      activeSessionStateSeq += 1;
    }

    if (evt.type === "run.started") {
      cur.status = "running";
      cur.turnId = evt.turnId || cur.turnId;
      cur.commentaries = [];
      cur.liveCommentary = "";
      followupQueue?.bindPendingTurn(key, cur.turnId || evt.runId, { replace: true });
      cur.startedAtMs = cur.startedAtMs || Date.now();
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId &&
          state.chatDetail?.session?.id === evt.sessionId) {
        state.chatDetail.session.status = "running";
        if (evt.turnId || evt.runId) state.chatDetail.activeTurnId = evt.turnId || evt.runId;
        applyCopilotSteeringStart(state.chatDetail, evt);
      }
    } else if (evt.type === "run.commentary") {
      cur.status = "running";
      if (!Array.isArray(cur.commentaries)) cur.commentaries = [];
      const commTxt = String(evt.text || "").trim();
      if (commTxt && (!cur.commentaries.length || cur.commentaries[cur.commentaries.length - 1].text !== commTxt)) {
        cur.commentaries.push({ text: commTxt });
      }
      cur.liveCommentary = "";
    } else if (evt.type === "run.delta") {
      cur.status = "running";
      const segId = evt.itemId || evt.messageId || "";
      if (evt.phase === "commentary") {
        cur.liveCommentary =
          typeof evt.text === "string"
            ? evt.text
            : segId && cur.lastCommentarySegId && segId !== cur.lastCommentarySegId
            ? evt.delta || ""
            : (cur.liveCommentary || "") + (evt.delta || "");
        if (segId) cur.lastCommentarySegId = segId;
      } else {
        if (cur.liveCommentary) {
          if (!Array.isArray(cur.commentaries)) cur.commentaries = [];
          const prevC = cur.liveCommentary.trim();
          if (prevC && (!cur.commentaries.length || cur.commentaries[cur.commentaries.length - 1].text !== prevC)) {
            cur.commentaries.push({ text: prevC });
          }
          cur.liveCommentary = "";
        }
        cur.text =
          typeof evt.text === "string"
            ? evt.text
            : segId && cur.lastDeltaSegId && segId !== cur.lastDeltaSegId
            ? evt.delta || ""
            : cur.text + (evt.delta || "");
        if (segId) cur.lastDeltaSegId = segId;
      }
    } else if (evt.type === "run.message") {
      if (evt.phase === "commentary") {
        if (!Array.isArray(cur.commentaries)) cur.commentaries = [];
        const commTxt = String(evt.text || "").trim();
        if (commTxt && (!cur.commentaries.length || cur.commentaries[cur.commentaries.length - 1].text !== commTxt)) {
          cur.commentaries.push({ text: commTxt });
        }
        cur.liveCommentary = "";
      } else {
        cur.text = evt.text || cur.text;
      }
    } else if (evt.type === "run.reasoning" || evt.type === "run.reasoning_done") {
      cur.reasoning = evt.text || cur.reasoning + (evt.delta || "");
    } else if (evt.type === "run.tool") {
      cur.tools.push({ title: evt.title || evt.name || "tool" });
    } else if (evt.type === "run.completed") {
      const isInterrupted = evt.interrupted === true || evt.aborted === true || evt.status === "interrupted";
      const hasQueued = Boolean(followupQueue && (followupQueue.getQueue(key) || []).length > 0);
      if (hasQueued) queueSettlingKeys.add(key);
      if (typeof evt.text === "string" && evt.text.trim()) {
        if (!cur.text || evt.text.length >= cur.text.length || cur.text.includes("…[已截断")) {
          cur.text = evt.text;
        }
      }
      if (typeof cacheCompletedTranscriptReply === "function" && typeof sessionDetailCache !== "undefined") {
        const focused = state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId;
        const previousDetail = focused ? state.chatDetail : sessionDetailCache.get(key);
        const completedDetail = cacheCompletedTranscriptReply(previousDetail, evt, terminalTurnId, cur);
        if (completedDetail !== previousDetail) {
          cacheSessionDetail(key, completedDetail);
          if (focused) {
            state.chatDetail = completedDetail;
            scheduleActiveChatRender();
          }
        }
      }
      cur.status = "idle";
      cur.turnId = terminalTurnId || cur.turnId;
      cur.error = "";
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId &&
          state.chatDetail?.session?.id === evt.sessionId) {
        state.chatDetail.canSteer = false;
      }
      state.liveStream.set(key, cur);
      const idx = findSessionIdx(evt.harness, evt.sessionId, null);
      if (idx >= 0 && state.sessions[idx].status === "running") {
        state.sessions[idx] = { ...state.sessions[idx], status: "idle", updatedAtMs: Date.now() };
      }
      syncAttentionAfterSessionsUpdate(state.sessions);
      const settleTurnId =
        evt.harness === "codex"
          ? terminalTurnId
          : terminalTurnId || evt.runId || (isInterrupted ? "interrupted:" + Date.now() : "");
      if (isFollowupQueueSendLocked(key)) {
        void settleFollowupQueue(evt.harness, evt.sessionId, settleTurnId, { interrupted: isInterrupted });
      }
      try {
        await refreshBootstrapSilent();
        if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
          await refreshActiveSessionInPlace(evt.harness, evt.sessionId, { skipNativeQueueReconcile: hasQueued });
        }
      } finally {
        queueSettlingKeys.delete(key);
      }
      await settleFollowupQueue(evt.harness, evt.sessionId, settleTurnId, { interrupted: isInterrupted });
      return;
    } else if (evt.type === "run.error") {
      if (cur.status === "idle" && evt.runId && cur.runId === evt.runId) {
        return;
      }
      cur.status = "error";
      cur.error = evt.error || "执行异常";
      const errIdx = (state.sessions || []).findIndex((x) => x.harness === evt.harness && x.id === evt.sessionId);
      if (errIdx >= 0) {
        state.sessions[errIdx] = { ...state.sessions[errIdx], status: "error", errorText: cur.error };
      }
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId &&
          state.chatDetail?.session?.id === evt.sessionId) {
        state.chatDetail.canSteer = false;
        state.chatDetail.session = { ...state.chatDetail.session, status: "error", errorText: cur.error };
      }
      state.liveStream.set(key, cur);
      scheduleRailRender();
      if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
        scheduleActiveChatRender();
      }
      if (followupQueue && (followupQueue.getQueue(key) || []).length > 0) {
        followupQueue.pauseOnError(key, cur.error);
        if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
          renderActiveFollowupQueue();
        }
        toast("执行异常，已自动暂停后续排队消息：" + cur.error);
      } else {
        toast("执行异常：" + cur.error);
      }
      await refreshBootstrapSilent();
    }

    state.liveStream.set(key, cur);
    if (evt.type !== "run.delta" && evt.type !== "run.reasoning") {
      scheduleRailRender();
    }
    if (state.activeSession?.harness === evt.harness && state.activeSession?.id === evt.sessionId) {
      scheduleActiveChatRender();
    }
  };
}

async function refreshDiscoverySilent({ fresh = false } = {}) {
  try {
    const snap = await api("/api/discovery" + (fresh ? "?fresh=1" : ""));
    if (snap && typeof snap === "object") {
      state.discovery = snap;
      if (state.activeView === "runtime") renderLanNodesSection();
    }
    return snap;
  } catch {
    return null;
  }
}

function renderLanNodesSection() {
  const grid = $("lanNodesGrid");
  if (!grid) return;
  const disc = state.discovery || {};
  const host = disc.host || state.overview?.host || {};
  const lanUrls = Array.isArray(host.lanUrls) ? host.lanUrls : [];
  const peers = Array.isArray(disc.lanPeers) ? disc.lanPeers : [];
  const mdns = disc.mdns || {};
  const cardsHtml = [];

  const localUrlChips = lanUrls.length
    ? '<div class="lan-node-actions">' +
      lanUrls
        .map(
          (u) =>
            '<button type="button" class="lan-url-chip" data-copy-lan-url="' +
            esc(u) +
            '" title="点击复制局域网访问地址">' +
            esc(u) +
            "</button>"
        )
        .join("") +
      "</div>"
    : '<div class="ps" style="margin-top:6px">仅本机回环访问（开启 --lan 后可暴露局域网地址）</div>';
  const mdnsDesc = mdns.available
    ? "mDNS 自动广播已启用"
    : mdns.enabled === false
    ? "mDNS 已关闭"
    : "本机主控 Hub";
  cardsHtml.push(
    `<div class="probe-card">
      <div class="pk"><span>本机节点 · ${esc(host.hostname || host.instanceName || "Local Hub")}</span><span class="status-pill ok">本机 (${esc(host.mode || "hub")})</span></div>
      <div class="pv">${esc(host.platform || "local")}${host.arch ? " / " + esc(host.arch) : ""}</div>
      <div class="ps">${esc(mdnsDesc)}</div>
      ${localUrlChips}
    </div>`
  );

  for (const peer of peers) {
    const ok = peer.online !== false;
    const harnessesText = Array.isArray(peer.harnesses) && peer.harnesses.length
      ? "可用引擎: " + peer.harnesses.join(", ")
      : "尚未上报可用引擎";
    const sourceLabel = peer.source === "manual" ? "手动配对节点" : "局域网 mDNS 发现";
    const endpoint = peer.url || (peer.host ? "http://" + peer.host + ":" + (peer.port || 18788) : "");
    const actionsHtml =
      '<div class="lan-node-actions">' +
      (endpoint
        ? '<button type="button" class="lan-url-chip" data-copy-lan-url="' + esc(endpoint) + '" title="复制节点地址">' + esc(endpoint) + "</button>"
        : "") +
      (peer.connected === false && peer.host
        ? '<button type="button" class="btn-subtle" data-connect-host="' +
          esc(peer.host) +
          '" data-connect-port="' +
          esc(String(peer.port || 18788)) +
          '" data-connect-name="' +
          esc(peer.name || "") +
          '">连接节点</button>'
        : '<button type="button" class="btn-subtle" data-disconnect-node="' +
          esc(peer.nodeId) +
          '">断开移除</button>') +
      "</div>";
    cardsHtml.push(
      `<div class="probe-card">
        <div class="pk"><span>${esc(peer.name || peer.nodeId || "远端节点")}</span><span class="status-pill ${ok ? "ok" : "error"}">${ok ? "在线" : "离线"}</span></div>
        <div class="pv">${esc(peer.os || "remote")} · ${esc(sourceLabel)}</div>
        <div class="ps">${esc(harnessesText)}</div>
        ${actionsHtml}
      </div>`
    );
  }

  grid.innerHTML = cardsHtml.join("");

  const qrPanel = $("lanQrPanel");
  if (qrPanel) {
    qrPanel.classList.toggle("hidden", !state.lanQrOpen || !state.lanQrData);
    if (state.lanQrOpen && state.lanQrData) {
      const urls = Array.isArray(state.lanQrData.urls) && state.lanQrData.urls.length
        ? state.lanQrData.urls
        : state.lanQrData.url
        ? [state.lanQrData.url]
        : [];
      qrPanel.innerHTML =
        (state.lanQrData.svg ? '<div class="lan-qr-svg">' + state.lanQrData.svg + "</div>" : "") +
        '<div style="flex:1;min-width:200px">' +
        '<div style="font-weight:600;margin-bottom:4px">局域网扫码直连</div>' +
        '<div class="ps" style="margin-bottom:8px">同一局域网下的手机或平板扫码即可直接打开当前指挥台：</div>' +
        '<div class="lan-node-actions">' +
        urls
          .map(
            (u) =>
              '<button type="button" class="lan-url-chip" data-copy-lan-url="' +
              esc(u) +
              '">' +
              esc(u) +
              "</button>"
          )
          .join("") +
        "</div></div>";
    }
  }
}

function renderRuntimeView() {
  renderSubscriptionsSection();
  const ov = state.overview || {};
  const gw = ov.gateways || {};
  const museProbe = gw.museEngine || gw.muse;
  const geminiProbe = gw.geminiDesktop || gw.gemini;
  const claudeProbe = gw.claudeWin || gw.claude;
  const copilotDesktop = getCopilotDesktopStatus();
  const copilotDesc = gw.copilotApi?.detail || gw.copilotApi?.endpoint || "GitHub Copilot 桌面端 / CLI";
  const cards = [
    {
      title: "Codex App-Server",
      item: gw.codexAppServer,
      desc: gw.codexAppServer?.detail || gw.codexAppServer?.endpoint || "Codex CLI / App-Server",
    },
    {
      title: "OpenClaw Gateway",
      item: gw.openclawGateway,
      desc: gw.openclawGateway?.detail || gw.openclawGateway?.endpoint || "http://127.0.0.1:18789 · 多通道网关",
    },
    {
      title: "GitHub Copilot",
      item: gw.copilotApi,
      desc: copilotDesktop.available && typeof copilotDesktop.online === "boolean"
        ? copilotDesc + (copilotDesktop.online ? " · 桌面同步在线" : " · 桌面同步离线")
        : copilotDesc,
    },
    {
      title: "反重力 Cascade Hub",
      item: gw.antigravityHub,
      desc: gw.antigravityHub?.httpPort ? "127.0.0.1:" + gw.antigravityHub.httpPort : (gw.antigravityHub?.detail || "Antigravity.app"),
    },
    {
      title: "Muse 智能体空间",
      item: museProbe,
      desc: museProbe?.detail || museProbe?.url || "https://muse.ai · 云端深研与交互看板",
    },
    {
      title: "Claude Code",
      item: claudeProbe,
      desc: claudeProbe?.detail || claudeProbe?.endpoint || "Claude Code CLI · 本机与远端直连",
    },
    {
      title: "Gemini",
      item: geminiProbe,
      desc: geminiProbe?.statusText || geminiProbe?.detail || "Gemini.app / CLI · 实时同步",
    },
    { title: "BrowserOS neo", item: gw.browserosNeo, desc: gw.browserosNeo?.url || "专用浏览器 MCP" },
  ];
  $("gatewayCardsGrid").innerHTML = cards
    .map((c) => {
      const ok = c.item ? c.item.online !== false && c.item.ok !== false : false;
      const valText = !c.item ? "待更新" : !ok ? "离线" :
        c.item.latencyMs != null ? c.item.latencyMs + " ms" : c.item.mode || "运行正常";
      return `<div class="probe-card">
        <div class="pk"><span>${esc(c.title)}</span><span class="status-pill ${!c.item ? "" : ok ? "ok" : "error"}">${!c.item ? "待探测" : ok ? "在线" : "离线"}</span></div>
        <div class="pv">${esc(valText)}</div>
        <div class="ps">${esc(c.desc)}</div>
      </div>`;
    })
    .join("");

  const mac = ov.macResources || ov.resources || {};
  const memUsedPct = mac.memory?.totalGiB ? Math.round((mac.memory.usedGiB / mac.memory.totalGiB) * 100) : 0;
  const swapPct = mac.swap?.totalGiB ? Math.round((mac.swap.usedGiB / mac.swap.totalGiB) * 100) : 0;
  const diskPct = mac.diskRoot?.usedPct || 0;
  const cpuPct = Math.min(100, Math.round(((mac.loadAvg?.[0] || 0) / (mac.cpuCores || 8)) * 100));
  $("macResourceStrip").innerHTML = `
    <div class="res-item"><div class="rk">处理器负载 (${esc(mac.cpuModel || ov.host?.arch || "CPU")})</div><div class="rv">${(mac.loadAvg || []).map((n) => Number(n).toFixed(2)).join(" / ") || "-"}</div><div class="bar-track"><div class="bar-fill" style="width:${cpuPct}%"></div></div></div>
    <div class="res-item"><div class="rk">物理内存</div><div class="rv">${mac.memory?.usedGiB ?? "-"} / ${mac.memory?.totalGiB ?? "-"} GiB</div><div class="bar-track"><div class="bar-fill" style="width:${memUsedPct}%"></div></div></div>
    <div class="res-item"><div class="rk">Swap 交换区</div><div class="rv">${mac.swap?.usedGiB ?? "-"} / ${mac.swap?.totalGiB ?? "-"} GiB</div><div class="bar-track"><div class="bar-fill" style="width:${swapPct}%"></div></div></div>
    <div class="res-item"><div class="rk">系统根卷可用空间</div><div class="rv">${mac.diskRoot?.freeGiB ?? "-"} GiB 可用</div><div class="bar-track"><div class="bar-fill" style="width:${diskPct}%"></div></div></div>`;

  renderLanNodesSection();

  const q = ($("cronSearchInput")?.value || "").trim().toLowerCase();
  const crons = (ov.cronJobs || []).filter(
    (j) => !q || String(j.name || "").toLowerCase().includes(q) || String(j.agentId || "").toLowerCase().includes(q)
  );
  $("cronTableWrap").innerHTML =
    '<table class="data-table"><thead><tr><th>任务名称</th><th>Agent</th><th>计划周期</th><th>启用</th><th>最近状态</th><th>最近执行</th><th>耗时</th></tr></thead><tbody>' +
    crons
      .map((j) => {
        const st = j.status || "ok";
        const cls = st === "ok" ? "ok" : st === "running" ? "running" : "error";
        const dur = j.durationMs ? (j.durationMs / 1000).toFixed(1) + "s" : "-";
        return `<tr>
          <td><strong>${esc(j.name)}</strong>${j.errorText ? '<div style="color:var(--err);font-size:11.5px;margin-top:3px">' + esc(toPlainSummary(j.errorText, 120)) + "</div>" : ""}</td>
          <td>${esc(j.agentId || "-")}</td>
          <td style="font-family:var(--font-mono);font-size:12px">${esc(j.schedule || "-")}</td>
          <td>${j.enabled ? "✓" : "停用"}</td>
          <td><span class="status-pill ${cls}">${esc(st)}</span></td>
          <td>${esc(fmtTime(j.lastStartedAtMs))}</td>
          <td>${esc(dur)}</td>
        </tr>`;
      })
      .join("") +
    "</tbody></table>";
}

async function ensureSkillsLoaded() {
  if (!state.skillsData) {
    state.skillsData = await api("/api/skills");
  }
  renderSkillsView();
}

async function refreshRuntimeOverview() {
  const generation = authGeneration;
  try {
    const overview = await api("/api/overview");
    if (generation !== authGeneration || !state.authenticated) return;
    if (overview.error && !overview.gateways) return;
    state.overview = overview;
    updateSubscriptions(overview.subscriptions);
    renderProbeBadges();
    if (state.activeView === "runtime") renderRuntimeView();
  } catch {}
}

function renderSkillsView() {
  const data = state.skillsData;
  if (!data) return;
  const sum = data.summary || {};
  $("skillsSummaryBar").innerHTML = `
    <span class="stat-chip">总技能 <strong>${sum.total ?? data.skills?.length ?? 0}</strong></span>
    <span class="stat-chip">完全一致 <strong>${sum.same ?? 0}</strong></span>
    <span class="stat-chip">已分叉保护 <strong>${sum.diverged ?? 0}</strong></span>
    <span class="stat-chip">Codex/通用 <strong>${sum.byHarness?.agents ?? 0}</strong></span>
    <span class="stat-chip">OpenClaw <strong>${sum.byHarness?.openclaw ?? 0}</strong></span>
    <span class="stat-chip">Copilot <strong>${sum.byHarness?.copilot ?? 0}</strong></span>
    <span class="stat-chip">反重力 <strong>${sum.byHarness?.antigravity ?? 0}</strong></span>`;

  const statusFilter = $("skillStatusFilter").value;
  const q = ($("skillSearchInput").value || "").trim().toLowerCase();
  const filtered = (data.skills || []).filter((s) => {
    if (statusFilter !== "all" && s.status !== statusFilter) return false;
    if (
      q &&
      !String(s.folder || "").toLowerCase().includes(q) &&
      !String(s.description || "").toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  const targets = [
    ["agents", "Codex/通用"],
    ["openclaw", "OpenClaw"],
    ["copilot", "Copilot"],
    ["antigravity", "反重力"],
  ];

  $("skillsGrid").innerHTML = filtered
    .map((s) => {
      const isDiv = s.status === "diverged";
      const matrixHtml = targets
        .map(([k, lbl]) => '<span class="sk-dot ' + (s.presence?.[k]?.installed ? "on" : "") + '">' + lbl + "</span>")
        .join("");
      return `<div class="skill-card" data-skill-folder="${esc(s.folder)}">
        <div class="sk-head">
          <span class="sk-name">${esc(s.folder)}</span>
          <span class="status-pill ${isDiv ? "error" : "ok"}">${isDiv ? "已分叉" : "一致"}</span>
        </div>
        <div class="sk-desc">${esc(s.description || "无描述")}</div>
        <div class="sk-matrix">${matrixHtml}</div>
      </div>`;
    })
    .join("");

  const models = state.overview?.models || [];
  $("modelsGrid").innerHTML = models
    .map((m) => {
      const mid = m.id || m.model;
      const ctxText = m.context_window ? Math.round(m.context_window / 1024) + "K" : "支持";
      const labelText = esc(m.displayName || m.family || "多端可用");
      const quotaText =
        m.harness === "antigravity" || m.quotaPct !== undefined
          ? typeof m.quotaPct === "number"
            ? " · 剩余配额 " + m.quotaPct + "%"
            : " · 配额 暂无数据"
          : "";
      const scoreEntry =
        (m.harness ? (state.modelScores?.modelsByHarness?.[m.harness] || []).find((x) => x?.id === mid) : null) ||
        state.modelScores?.[mid] ||
        null;
      const rawScore = scoreEntry?.score ?? scoreEntry?.overall ?? m.overallScore;
      const scoreNum = typeof rawScore === "number" && Number.isFinite(rawScore) ? Math.round(rawScore * 10) / 10 : null;
      const scoreText =
        scoreNum !== null
          ? " · 能力评分 " + scoreNum + "/100" + (scoreEntry?.source === "configured" ? " (配置估分)" : "")
          : scoreEntry?.source === "unrated"
          ? " · 能力未评分"
          : "";
      const health = state.modelHealth?.models?.[String(m.harness || "").toLowerCase() + ":" + String(mid || "").toLowerCase()];
      const healthText = health?.cooldownBlocked ? " · 运行冷却" : health ? " · 最近运行异常" : "";
      return `<div class="model-card">
        <div class="mn">${esc(mid)}</div>
        <div class="mm">上下文 ${ctxText} · ${labelText}${quotaText}${scoreText}${esc(healthText)}</div>
      </div>`;
    })
    .join("");
}

async function openSkillModal(folder) {
  if (skillModalAbortCtrl) {
    try {
      skillModalAbortCtrl.abort();
    } catch {}
  }
  skillModalAbortCtrl = new AbortController();
  const reqSeq = ++skillModalSeq;
  $("skillModal").classList.remove("hidden");
  $("skillModalTitle").textContent = folder;
  $("skillModalSub").textContent = "加载中…";
  $("skillModalActions").innerHTML = "";
  $("skillModalBody").innerHTML = "";
  try {
    const d = await api("/api/skills/" + encodeURIComponent(folder), { signal: skillModalAbortCtrl.signal });
    if (reqSeq !== skillModalSeq) return;
    const sk = d.skill || {};
    $("skillModalSub").textContent = sk.description || "";
    if (sk.status === "diverged") {
      $("skillModalActions").innerHTML =
        '<span style="color:var(--warn)">⚠ 该技能存在跨端分叉版本，已按红线禁止自动覆盖合并；以下为差异对比：</span>';
    } else {
      const linkTargets = [
        ["antigravity", "挂载到反重力"],
        ["copilot", "挂载到 Copilot"],
        ["agents", "挂载到 Codex/通用"],
      ];
      $("skillModalActions").innerHTML =
        "<span>一键软链同步：</span>" +
        linkTargets
          .map(([root, label]) => {
            const installed = sk.presence?.[root]?.installed;
            return installed
              ? '<span class="stat-chip">✓ ' + label.replace("挂载到", "已在 ") + "</span>"
              : '<button type="button" class="btn-subtle" data-link-folder="' +
                  esc(folder) +
                  '" data-link-root="' +
                  root +
                  '">+ ' +
                  label +
                  "</button>";
          })
          .join("");
    }

    let bodyHtml = "";
    if (d.diff) {
      const diffLines = String(d.diff)
        .split("\n")
        .map((l) => {
          if (l.startsWith("+") && !l.startsWith("+++")) return '<span class="diff-add">' + esc(l) + "</span>";
          if (l.startsWith("-") && !l.startsWith("---")) return '<span class="diff-del">' + esc(l) + "</span>";
          return esc(l) + "\n";
        })
        .join("");
      bodyHtml += '<h4 style="margin-top:0">版本差异 (Unified Diff)</h4><pre class="diff-view">' + diffLines + "</pre>";
    }
    const firstCopy = d.copies?.[0];
    if (firstCopy?.content) {
      bodyHtml +=
        "<h4>SKILL.md (" +
        esc(firstCopy.root) +
        ')</h4><div class="markdown-body">' +
        renderMarkdown(firstCopy.content) +
        "</div>";
    }
    $("skillModalBody").innerHTML = bodyHtml || "无内容";
    hydrateMermaidBlocks($("skillModalBody")).catch(() => {});
  } catch (err) {
    if (err?.name === "AbortError" || reqSeq !== skillModalSeq) return;
    $("skillModalBody").textContent = "加载失败：" + err.message;
  }
}

async function ensureKbLoaded() {
  state.kbData = await ensureUnifiedKbLoaded();
  enhanceSelects($("view-kb"));
}

let lastCapabilitiesSig = "";

let lastServerActiveKeys = null;

function pruneStaleLiveStreams(sessions = [], activeRuns = null) {
  const activeSet = Array.isArray(activeRuns)
    ? new Set(
        activeRuns
          .filter((r) => r && r.status === "running" && r.harness && r.sessionId)
          .map((r) => r.harness + ":" + r.sessionId)
      )
    : null;
  if (activeSet) lastServerActiveKeys = activeSet;
  const sessMap = new Map();
  for (const s of sessions || []) {
    if (s?.harness && s?.id) sessMap.set(s.harness + ":" + s.id, s);
  }
  const now = Date.now();
  const active = state.activeSession;
  const activeKey = active ? active.harness + ":" + active.id : "";
  let refreshActiveTranscript = false;
  for (const [key, live] of Array.from(state.liveStream.entries())) {
    if (!isActiveJobStatus(live?.status)) continue;
    const recentlyStarted = live.localStartedAtMs && now - Number(live.localStartedAtMs) < 8000;
    if (recentlyStarted) continue;
    const sess = sessMap.get(key);
    const serverSaysInactive =
      (activeSet && !activeSet.has(key) && (!sess || !isActiveJobStatus(sess.status))) ||
      (sess && !isActiveJobStatus(sess.status));
    if (!serverSaysInactive) continue;
    if (key === activeKey && state.chatDetail?.session) {
      refreshActiveTranscript = true;
    } else {
      state.liveStream.delete(key);
    }
  }
  if (!refreshActiveTranscript && active && isActiveJobStatus(state.chatDetail?.session?.status)) {
    const curLive = state.liveStream.get(activeKey);
    const recentlyStarted = curLive?.localStartedAtMs && now - Number(curLive.localStartedAtMs) < 8000;
    const sess = sessMap.get(activeKey);
    refreshActiveTranscript = !recentlyStarted && sess && !isActiveJobStatus(sess.status) && (!activeSet || !activeSet.has(activeKey));
  }
  if (refreshActiveTranscript) {
    void refreshActiveSessionInPlace(active.harness, active.id);
  }
}

function smartMergeSessions(incoming, activeKeys = null) {
  const list = Array.isArray(incoming) ? incoming : [];
  const prevByKey = new Map();
  for (const s of state.sessions || []) {
    if (s?.harness && s?.id) prevByKey.set(s.harness + ":" + s.id, s);
  }
  const pendingKeys = getPendingInteractionKeys({ includeSessionHints: false, blockingOnly: true });
  return list.map((item) => {
    if (!item?.harness || !item?.id) return item;
    const key = item.harness + ":" + item.id;
    const prev = prevByKey.get(key);
    const live = state.liveStream.get(key);
    let merged = item;
    const recentlyStarted = Boolean(live?.localStartedAtMs && Date.now() - Number(live.localStartedAtMs) < 8000);
    const effActiveKeys = activeKeys || lastServerActiveKeys;
    const serverConfirmsRunning = effActiveKeys ? effActiveKeys.has(key) : Boolean(live && live.status === "running");
    if (
      prev &&
      (prev.updatedAtMs || 0) > (item.updatedAtMs || 0) &&
      (prev.status === "running" || (prev.status === "waiting_input" && pendingKeys.has(key))) &&
      (item.status === prev.status || serverConfirmsRunning || recentlyStarted)
    ) {
      merged = { ...item, status: prev.status, progressText: prev.progressText || item.progressText, stepCount: Math.max(Number(prev.stepCount || 0), Number(item.stepCount || 0)) };
    }
    if (pendingKeys.has(key)) {
      merged = { ...merged, status: "waiting_input", waitingInput: true };
    } else if (live?.status === "running" && merged.status === "idle" && Date.now() - (live.startedAtMs || 0) < 12_000) {
      merged = { ...merged, status: "running" };
    }
    return merged;
  });
}

async function probeHealthAndReconnect({ userInitiated = false } = {}) {
  if (!canConnectSSE()) return;
  const now = Date.now();
  if (!userInitiated && now - lastWakeProbeAt < 1400) return;
  lastWakeProbeAt = now;
  const needsAssistantSnapshot = !state.es && !state.lastSseSeq;
  state.sseRetryAttempt = 0;
  if (state.sseReconnectTimer) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch("/api/auth/status", { cache: "no-store", credentials: "same-origin", signal: ctrl.signal });
    clearTimeout(timer);
    if (!canConnectSSE()) return;
    const ct = String(res.headers.get("content-type") || "");
    if ((res.status !== 200 && res.status !== 401) || !ct.includes("application/json")) {
      setMacOffline(true, "统一桥接服务暂未响应，当前保留已加载内容，稍后自动重连。");
      if (userInitiated) toast("桥接暂未响应 (" + res.status + ")，将持续重试");
      return;
    }
    const stData = await res.json().catch(() => ({}));
    if (stData?.csrfToken) setCsrfToken(stData.csrfToken);
    if (typeof stData?.authRequired === "boolean") {
      state.authRequired = stData.authRequired;
      syncAuthControlsVisibility();
    }
    setMacOffline(false);
    if (userInitiated || !state.es || state.es.readyState !== EventSource.OPEN || Date.now() - state.lastSseEventAt > 20_000) {
      connectSSE();
    }
    const activeSession = state.activeSession;
    const sections = [refreshBootstrapSilent];
    if (activeSession) sections.push(() => activeSessionLoadInFlight.promise ||
      refreshActiveSessionInPlace(activeSession.harness, activeSession.id));
    if ((needsAssistantSnapshot || reconnected) && state.activeView === "assistant") {
      sections.push(() => ensureAssistantLoaded({ force: true, probe: false }));
    }
    await refreshSections(sections);
    if (userInitiated) toast("已重新建立实时连接");
  } catch {
    clearTimeout(timer);
    setMacOffline(true, "网络连接暂不可达或桥接服务正在重启，当前保留已加载内容。");
    if (userInitiated) toast("网络暂不可达，请稍后再试");
  }
}

function applyCurrentHashRoute() {
  if (!state.authenticated) return;
  const currentHash = window.location.hash || "";
  if (lastWrittenHash && currentHash === lastWrittenHash) {
    lastWrittenHash = "";
    return;
  }
  lastWrittenHash = "";
  let route = null;
  try {
    route = parseHashRoute(window.location.hash || "");
  } catch {
    return;
  }
  if (!route) return;
  if (route.view === "session" && route.harness && route.sessionId) {
    if (state.activeView !== "launchpad") switchToView("launchpad", { syncHash: false });
    if (state.activeSession?.harness !== route.harness || state.activeSession?.id !== route.sessionId) {
      openSession(route.harness, route.sessionId, { syncHash: false });
    }
    return;
  }
  if (route.view === "runtime" || route.view === "skills" || route.view === "kb") {
    if (state.activeView !== route.view) switchToView(route.view, { syncHash: false });
    return;
  }
  if (route.view === "assistant") {
    if (state.activeView !== "assistant") switchToView("assistant", { syncHash: false });
    const targetThreadId = route.threadId || route.id || "";
    if (targetThreadId) {
      if (targetThreadId !== getActiveAssistantThreadId()) {
        openAssistantThread(targetThreadId, { syncHash: false });
      }
    } else {
      void ensureAssistantLoaded({ force: false, probe: false });
    }
    return;
  }
  if (route.view === "launchpad") {
    if (state.activeView !== "launchpad") switchToView("launchpad", { syncHash: false });
    if (state.activeSession) showHeroLaunchpad({ syncHash: false });
  }
}

function applyBootstrap(data, { fromCache = false, preserveSessions = false, interactionRevision = state.interactionRevision } = {}) {
  if (!data) return;
  if (typeof data.config?.authRequired === "boolean") {
    state.authRequired = data.config.authRequired;
    syncAuthControlsVisibility();
  }
  state.demo = Boolean(data.demo || data.config?.demo);
  if (data.discovery) state.discovery = data.discovery;
  if (Array.isArray(data.adapters)) state.adapters = data.adapters;
  state.overview = data.overview || state.overview;
  if (data.host && state.overview && !state.overview.host) {
    state.overview.host = data.host;
  }
  const detectedMemoryDir =
    data.memoryDir ||
    data.overview?.memoryDir ||
    data.memorySummary?.memoryDir ||
    data.memorySummary?.kbRoot ||
    "";
  if (detectedMemoryDir) state.memoryDir = detectedMemoryDir;
  updateSubscriptions(data.subscriptions ?? data.overview?.subscriptions);
  if (!fromCache && interactionRevision === state.interactionRevision) {
    applyInteractionSnapshot(data.pendingInteractions, data.pendingInteractionsSeq);
  }
  const bootActiveKeys = Array.isArray(data.activeRuns)
    ? new Set(
        data.activeRuns
          .filter((r) => r && r.status === "running" && r.harness && r.sessionId)
          .map((r) => r.harness + ":" + r.sessionId)
      )
    : null;
  if (!preserveSessions && Array.isArray(data.sessions)) {
    state.sessions = smartMergeSessions(data.sessions, bootActiveKeys);
    if (!fromCache) pruneStaleLiveStreams(state.sessions, data.activeRuns || []);
    syncAttentionAfterSessionsUpdate(state.sessions);
  }
  if (Array.isArray(data.groups)) state.groups = data.groups;
  if (Array.isArray(data.groupColors) && data.groupColors.length) state.groupColors = data.groupColors;
  if (Array.isArray(data.skillsSummary)) state.skillsSummary = data.skillsSummary;
  state.capabilities = data.capabilities || state.capabilities;
  state.models = data.models || state.models;
  if (data.modelScores) state.modelScores = data.modelScores;
  if (data.modelHealth) state.modelHealth = data.modelHealth;
  state.openclawAgents = data.openclawAgents || data.openClawAgents || [];
  state.codexProjects = data.codexProjects || [];
  state.workspaces = data.workspaces || [];
  const defaultWsObj = (state.workspaces || []).find(
    (w) => w && w.path && !String(w.path).startsWith("__") && (w.isDefault || w.kind === "folder" || w.kind === "project")
  );
  state.defaultWorkspace = data.defaultWorkspace || defaultWsObj?.path || state.defaultWorkspace || "";
  syncDynamicHarnessUi();
  launchImages?.update();
  followupImages?.update();
  followupQuotes?.update?.();
  composerAssist?.invalidateCaches();
  renderProbeBadges();
  const capSig = JSON.stringify({
    h: state.selectedHarness,
    caps: state.capabilities?.[state.selectedHarness] || null,
    models: state.models?.[state.selectedHarness]?.length || 0,
  });
  const launchForm = $("launchForm");
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const typingInLaunch = Boolean(launchForm && activeEl && launchForm.contains(activeEl));
  const capBar = $("capabilityBar");
  if (!capBar?.children?.length || (capSig !== lastCapabilitiesSig && !typingInLaunch)) {
    lastCapabilitiesSig = capSig;
    renderCapabilityBar({ preserveSelection: Boolean(capBar?.children?.length) });
    renderQuickStarters();
  }
  renderSessionRail();
  renderGlobalInteractionBanner();
  if (state.activeSession && state.chatDetail) {
    renderInteractionDock();
    renderChatControlsBar();
    followupImages?.update?.();
    followupQuotes?.update?.();
  }
  if (state.activeView === "runtime") renderRuntimeView();
}

async function refreshBootstrapSilent({ preserveSessions = () => false } = {}) {
  if (refreshBootstrapInFlight) return refreshBootstrapInFlight;
  const interactionRevision = state.interactionRevision;
  const generation = authGeneration;
  const task = (async () => {
    try {
      const data = await api("/api/bootstrap");
      if (!state.authenticated || generation !== authGeneration) return;
      state.lastBootstrapSyncAt = Date.now();
      applyBootstrap(data, { interactionRevision, preserveSessions: preserveSessions() });
      ensureSubscriptionsLoaded({ silent: true });
      try {
        const { pendingInteractions, pendingInteractionsSeq, ...cached } = data;
        const sessions = state.sessions.map((session) => session.status === "waiting_input" || session.waitingInput
          ? { ...session, status: "idle", waitingInput: false, pendingInteractionCount: 0 }
          : session);
        if (authenticatedUsername) {
          localStorage.setItem(CACHE_KEY, JSON.stringify({
            ...cached, username: authenticatedUsername, sessions, subscriptions: state.subscriptions,
          }));
        }
      } catch {}
      if (!state.es || state.es.readyState === EventSource.CLOSED) connectSSE();
    } catch (err) {
      if (err.message !== "AUTH_REQUIRED") {
        console.warn("Bootstrap warning:", err);
      }
    }
  })();
  refreshBootstrapInFlight = task;
  try {
    return await task;
  } finally {
    if (refreshBootstrapInFlight === task) refreshBootstrapInFlight = null;
  }
}

function restoreAuthenticatedPage(username) {
  authenticatedUsername = String(username || "");
  showAuth(false);
  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    if (cached?.username === authenticatedUsername && authenticatedUsername) {
      applyBootstrap(cached, { fromCache: true });
    }
  } catch {}
  applyCurrentHashRoute();
}

function loadAuthenticatedSections() {
  const generation = authGeneration;
  let sessionDirectoryLoaded = false;
  return refreshSections([
    async () => {
      const data = await api("/api/sessions?limit=120");
      if (generation !== authGeneration || !state.authenticated || !Array.isArray(data.sessions)) return;
      sessionDirectoryLoaded = true;
      state.sessions = smartMergeSessions(data.sessions);
      syncAttentionAfterSessionsUpdate(state.sessions);
      renderSessionRail();
    },
    () => refreshBootstrapSilent({ preserveSessions: () => sessionDirectoryLoaded }),
  ]);
}

let httpsUpgradeInFlight = false;
let pendingHttpsVoiceDraft = null;
let configuredHttpsOrigin = "";

function applyPendingHttpsVoiceDraft() {
  if (!pendingHttpsVoiceDraft) return;
  const { composerTarget, draft } = pendingHttpsVoiceDraft;
  const targetEl =
    composerTarget === "followup"
      ? $("followupInput")
      : composerTarget === "assistant"
        ? $("astComposerInput")
        : $("inputPrompt");
  if (!targetEl) return;
  pendingHttpsVoiceDraft = null;
  if (draft && !String(targetEl.value || "").trim()) {
    targetEl.value = draft;
    targetEl.dispatchEvent(new Event("input", { bubbles: true }));
  }
  targetEl.focus?.();
}

async function upgradeToHttpsForVoice({ textarea, composerTarget = "launch" } = {}) {
  if (httpsUpgradeInFlight) return;
  httpsUpgradeInFlight = true;
  try {
    let origin = normalizeHttpsOrigin(configuredHttpsOrigin);
    if (!origin) {
      try {
        const stRes = await fetch("/api/auth/status", {
          credentials: "same-origin",
          cache: "no-store",
          signal: AbortSignal.timeout(3000),
        });
        const stData = await stRes.json().catch(() => ({}));
        origin = normalizeHttpsOrigin(stData?.httpsOrigin);
        if (origin) configuredHttpsOrigin = origin;
      } catch {}
    }
    if (!origin) {
      toast("当前为非 HTTPS 页面，浏览器禁止麦克风访问；请改用 HTTPS 安全入口或 iOS App 版 Whisper 语音输入");
      return;
    }
    if (window.location.origin === origin) {
      toast("浏览器限制了当前页面的麦克风权限，请在地址栏权限设置中开启");
      return;
    }
    toast("正在切换至 HTTPS 安全入口以启用语音输入…");
    const probeRes = await fetch(origin + "/healthz", {
      mode: "cors",
      cache: "no-store",
      signal: AbortSignal.timeout(3500),
    }).catch(() => null);
    if (!probeRes || !probeRes.ok) {
      toast("暂无法连接 HTTPS 安全入口（" + origin + "），请检查网络连接或改用 iOS App 版语音输入");
      return;
    }
    let code = "";
    if (state.authenticated) {
      try {
        const handoff = await api("/api/auth/https-handoff", {
          method: "POST",
          body: JSON.stringify({
            draft: String(textarea?.value || "").slice(0, 16000),
            composerTarget,
          }),
        });
        code = String(handoff?.code || "").trim();
      } catch {}
    }
    const targetUrl = buildHttpsVoiceHandoffUrl(origin, {
      code,
      currentHash: window.location.hash,
    });
    if (targetUrl) {
      window.location.assign(targetUrl);
    }
  } finally {
    httpsUpgradeInFlight = false;
  }
}

async function verifyAndLoadPage() {
  const generation = authGeneration;
  const handoff = parseHttpsVoiceHandoffHash(window.location.hash);
  if (handoff) {
    const cleanUrl = handoff.route
      ? "#" + handoff.route
      : window.location.pathname + window.location.search;
    try {
      window.history.replaceState(null, "", cleanUrl);
    } catch {}
    try {
      const redeemRes = await fetch("/api/auth/https-redeem", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: handoff.code }),
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      const redeemData = await redeemRes.json().catch(() => ({}));
      if (redeemRes.ok && redeemData?.ok) {
        if (redeemData.httpsOrigin) {
          configuredHttpsOrigin = normalizeHttpsOrigin(redeemData.httpsOrigin);
        }
        if (redeemData.draft) {
          pendingHttpsVoiceDraft = {
            composerTarget: String(redeemData.composerTarget || "launch"),
            draft: String(redeemData.draft),
          };
        }
        if (generation !== authGeneration || state.authenticated) return;
        syncAuthControlsVisibility();
        setMacOffline(false);
        restoreAuthenticatedPage(redeemData.username || "");
        applyPendingHttpsVoiceDraft();
        void loadAuthenticatedSections().finally(() => {
          applyPendingHttpsVoiceDraft();
        });
        toast("已切换至 HTTPS 安全连接，请点击麦克风开始语音输入");
        return;
      }
    } catch {}
  }
  try {
    const response = await fetch("/api/auth/status", {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(5000),
    });
    const data = await response.json().catch(() => ({}));
    if (data?.httpsOrigin) {
      configuredHttpsOrigin = normalizeHttpsOrigin(data.httpsOrigin);
    }
    if (generation !== authGeneration || state.authenticated) return;
    if (data.csrfToken) setCsrfToken(data.csrfToken);
    if (typeof data.authRequired === "boolean") state.authRequired = data.authRequired;
    syncAuthControlsVisibility();
    if (response.ok && (data.authenticated || data.authRequired === false)) {
      setMacOffline(false);
      restoreAuthenticatedPage(data.username || (data.authRequired === false ? "local" : ""));
      void loadAuthenticatedSections();
    } else if (response.status >= 500) {
      setMacOffline(true, "统一桥接服务暂未响应，恢复连接后会加载原页面。");
    } else {
      showAuth(true);
    }
  } catch {
    if (generation === authGeneration && !state.authenticated) {
      setMacOffline(true, "暂无法连接桥接服务，请检查网络后重试。");
    }
  }
}

function bindEvents() {
  bindArtifactPreview();
  const savedTheme = localStorage.getItem(THEME_KEY) || "dark";
  setTheme(savedTheme);

  const safeStorage = typeof localStorage !== "undefined" ? localStorage : null;
  attentionTracker = createAttentionTracker({ storage: safeStorage });
  followupQueue = createFollowupQueueModel(safeStorage);
  draftHistoryStore = createDraftAndHistoryStore({ storage: safeStorage });

  const jumpMount = $("jumpPaletteMount");
  if (jumpMount) {
    jumpPalette = createJumpPalette({
      mountEl: jumpMount,
      getSessions: () => state.sessions || [],
      getAttentionState: (s) => getSessionAttentionState(s),
      getActiveKey: () => (state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : ""),
      getPendingKeys: () => getPendingInteractionKeys(),
      getQuickActions: () => {
        const actions = [
          { id: "view_assistant", label: "统一助手 (主 Agent 智能派活)", desc: "直接对话，按难度与配额自动选引擎/模型并验收结果", icon: "✦" },
          { id: "cross_relay", label: "跨端提问其他引擎 (Ask & Return)", desc: "不离开当前对话，向其他引擎提问并带回结果", icon: "⇄" },
          { id: "new_session", label: "发起新会话", desc: "回到七端启动工作台", icon: "+" },
          { id: "view_runtime", label: "运行与订阅", desc: "查看七端在线状态、额度与 Cron", icon: "⚡" },
          { id: "view_skills", label: "技能与模型", desc: "跨端技能矩阵与模型目录", icon: "◈" },
          { id: "view_kb", label: "统一记忆 (SIM v2)", desc: "跨端演化问题、红线与复盘", icon: "🧠" },
          { id: "quick_cmds", label: "快捷指令模板", desc: "管理并插入常用提示词", icon: "✦" },
          { id: "toggle_theme", label: "切换深浅主题", desc: "Dark / Light 外观切换", icon: "◐" },
        ];
        if (state.activeSession) {
          actions.unshift({ id: "cross_handoff", label: "跨端交接当前会话 (Hand off)", desc: "打包当前会话上下文，交接给其他引擎继续执行", icon: "↗" });
        }
        if (getActiveSessionCwd()) {
          actions.unshift({ id: "open_diff", label: "查看当前项目 Git Diff", desc: "检查改动并添加行内 Diff 批注", icon: "±" });
        }
        return actions;
      },
      onSelectSession: (sess) => {
        if (!sess?.harness || !sess?.id) return;
        switchToView("launchpad", { syncHash: false });
        openSession(sess.harness, sess.id);
      },
      onRunAction: (act) => {
        const aid = typeof act === "string" ? act : act?.id;
        if (aid === "new_session") {
          switchToView("launchpad", { syncHash: false });
          showHeroLaunchpad();
          $("inputPrompt")?.focus();
        } else if (aid === "view_assistant") switchToView("assistant");
        else if (aid === "view_runtime") switchToView("runtime");
        else if (aid === "view_skills") switchToView("skills");
        else if (aid === "view_kb") switchToView("kb");
        else if (aid === "quick_cmds") quickCommandsCtrl?.open?.();
        else if (aid === "toggle_theme") $("btnThemeToggle")?.click();
        else if (aid === "open_diff") $("btnOpenDiff")?.click();
        else if (aid === "cross_handoff") crossHarnessCtrl?.open?.("handoff");
        else if (aid === "cross_relay") crossHarnessCtrl?.open?.("relay");
      },
    });
  }

  const actMount = $("activityPopoverMount");
  if (actMount) {
    activityPopover = createActivityPopover({
      mountEl: actMount,
      triggerBtn: $("btnActivityPopover"),
      badgeEl: $("activityBadge"),
      getSessions: () => state.sessions || [],
      getAttentionState: (s) => getSessionAttentionState(s),
      getInteractions: () => state.pendingInteractions || [],
      onOpenSession: (hOrSess, maybeId) => {
        const h = typeof hOrSess === "object" ? hOrSess?.harness : hOrSess;
        const sid = typeof hOrSess === "object" ? hOrSess?.id : maybeId;
        if (!h || !sid) return;
        switchToView("launchpad", { syncHash: false });
        openSession(h, sid);
      },
      onQuickApprove: async (interaction, decision = "accept") => {
        if (!interaction) return;
        const payload = { decision };
        if (interaction.details?.permissions) payload.permissions = interaction.details.permissions;
        await submitInteractionResponse(interaction, payload, {
          successMsg: decision === "decline" || decision === "cancel" ? "已拒绝操作" : "已快捷批准",
        });
        refreshActivityUi();
      },
      onMarkAllRead: () => {
        attentionTracker?.markAllRead?.(getPendingInteractionKeys());
        renderSessionRail();
        refreshActivityUi();
        toast("已将全部已完成会话标为已读");
      },
      onMarkUnread: (key) => {
        if (!key) return;
        attentionTracker?.markUnread?.(key);
        renderSessionRail();
        refreshActivityUi();
      },
    });
  }

  const qcMount = $("quickCmdModalMount");
  if (qcMount) {
    quickCommandsCtrl = createQuickCommandsController({
      api,
      mountEl: qcMount,
      toast,
      getCwd: () => getActiveSessionCwd() || ($("capCwd")?.value && !$("capCwd").value.startsWith("__") ? $("capCwd").value : ""),
      getHarness: () => state.activeSession?.harness || state.selectedHarness || "codex",
      onInsertPrompt: (promptText) => {
        insertTextIntoActiveComposer(promptText);
      },
      onSendPrompt: async (promptText) => {
        const clean = String(promptText || "").trim();
        if (!clean) return;
        if (state.activeSession && !$("chatStage")?.classList.contains("hidden")) {
          const params = collectFollowupSubmissionParams(clean);
          const s = state.chatDetail?.session || {};
          const key = params.harness + ":" + params.id;
          const busy =
            (isSessionRunning(s) && (params.harness === "codex" || params.harness === "copilot" || !isSessionWaitingInput(s))) ||
            followupSubmitInFlight ||
            isFollowupQueueSendLocked(key) ||
            queueSettlingKeys.has(key);
          if (busy && followupQueue) {
            enqueueFollowup(params);
            renderActiveFollowupQueue();
            toast("当前仍在执行，快捷指令已加入排队队列");
          } else {
            await sendFollowupPayload(params);
          }
        } else {
          insertTextIntoActiveComposer(clean);
          $("launchForm")?.requestSubmit?.();
        }
      },
    });
  }

  const diffMount = $("diffDrawer");
  if (diffMount) {
    diffDrawer = createDiffDrawer({
      mountEl: diffMount,
      api,
      toast,
      onInsertAnnotations: (promptText) => {
        if (!promptText) return;
        diffDrawer?.close?.();
        insertTextIntoActiveComposer(promptText);
        toast("Diff 批注已填入输入框");
      },
      onSendAnnotations: async (promptText) => {
        const clean = String(promptText || "").trim();
        if (!clean || !state.activeSession) return;
        diffDrawer?.close?.();
        const params = collectFollowupSubmissionParams(clean);
        const s = state.chatDetail?.session || {};
        const key = params.harness + ":" + params.id;
        const busy =
          (isSessionRunning(s) && (params.harness === "codex" || params.harness === "copilot" || !isSessionWaitingInput(s))) ||
          followupSubmitInFlight ||
          isFollowupQueueSendLocked(key) ||
          queueSettlingKeys.has(key);
        if (busy && followupQueue) {
          enqueueFollowup(params);
          renderActiveFollowupQueue();
          toast("Diff 批注已加入排队队列（本轮完成后自动发送）");
        } else {
          await sendFollowupPayload(params);
        }
      },
    });
  }

  const chMount = $("handoffModalMount");
  if (chMount) {
    crossHarnessCtrl = createCrossHarnessController({
      mountEl: chMount,
      api,
      toast,
      getActiveSession: () => state.activeSession,
      getActiveDetail: () => state.chatDetail,
      getCapabilities: () => state.capabilities,
      getModels: () => state.models,
      getOpenClawAgents: () => state.openclawAgents,
      getHarnessOnline: getHarnessOnlineMap,
      getExtraHarnesses: () => getExtraActiveHarnesses().map((id) => {
        const meta = getHarnessMeta(id);
        return { id, label: meta.label, short: meta.shortLabel, hint: meta.macApp };
      }),
      renderInteractionCardHtml: (interaction, totalCount, isSubmitting) =>
        buildInteractionCardHtml(interaction, totalCount, isSubmitting),
      bindInteractionContainer: (container, opts) => bindInteractionContainer(container, opts),
      clearInteractionDraft: (reqId) => state.interactionDrafts.delete(reqId),
      onInteractionResolved: (interaction) => {
        if (!interaction?.requestId) return;
        removePendingInteraction(interaction.requestId, interaction.harness, interaction.sessionId);
        renderSessionRail();
        renderGlobalInteractionBanner();
        refreshActivityUi();
      },
      onOpenSession: (h, id) => {
        if (!h || !id) return;
        if (state.activeView !== "launchpad") switchToView("launchpad", { syncHash: false });
        openSession(h, id);
      },
      onInsertIntoComposer: (txt) => {
        if (!txt) return;
        if (state.activeView !== "launchpad") switchToView("launchpad", { syncHash: false });
        insertTextIntoActiveComposer(txt);
      },
    });
  }

  const toggleJumpPalette = () => {
    if (activePickerSelect) closeOptionPicker();
    jumpPalette?.toggle?.();
  };
  $("btnJumpPalette")?.addEventListener("click", toggleJumpPalette);
  $("sseStatusPill")?.addEventListener("click", () => probeHealthAndReconnect({ userInitiated: true }));
  $("btnMacReconnect")?.addEventListener("click", () => state.authenticated
    ? probeHealthAndReconnect({ userInitiated: true }) : verifyAndLoadPage());
  $("btnLogout")?.addEventListener("click", async () => {
    const btn = $("btnLogout");
    if (btn) btn.disabled = true;
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {}
    if (btn) btn.disabled = false;
    showAuth(true);
    toast("已安全退出登录");
  });
  $("btnOpenDiff")?.addEventListener("click", () => {
    const cwd = getActiveSessionCwd();
    if (!cwd) {
      toast("当前会话未绑定本地 Git 工作目录");
      return;
    }
    if (diffDrawer?.isOpen?.()) {
      diffDrawer.close();
    } else {
      diffDrawer?.open?.(cwd, {
        harness: state.activeSession?.harness || "",
        sessionId: state.activeSession?.id || "",
        title: state.chatDetail?.session?.title || "",
      });
    }
  });
  $("btnHandoff")?.addEventListener("click", () => {
    if (crossHarnessCtrl?.isOpen?.()) {
      crossHarnessCtrl.close();
    } else {
      crossHarnessCtrl?.open?.("handoff");
    }
  });
  $("btnQuickCmds")?.addEventListener("click", () => {
    if (quickCommandsCtrl?.toggle) quickCommandsCtrl.toggle();
    else quickCommandsCtrl?.open?.();
  });

  $("btnThemeToggle").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    setTheme(next);
  });

  for (const tab of document.querySelectorAll(".nav-tab")) {
    tab.addEventListener("click", () => {
      switchToView(tab.dataset.view);
    });
  }

  $("btnToggleDrawer").addEventListener("click", () => {
    closeOptionPicker();
    if (state.activeView === "assistant") {
      toggleAssistantDrawer();
      return;
    }
    $("sessionRail").classList.toggle("is-open");
    $("drawerBackdrop").classList.toggle("is-open");
  });

  $("optionPickerBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("optionPickerBackdrop")) {
      closeOptionPicker();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (activePickerSelect) {
      closeOptionPicker();
      return;
    }
    if (!$("skillModal")?.classList.contains("hidden")) {
      $("skillModal")?.classList.add("hidden");
      return;
    }
    if (crossHarnessCtrl?.isOpen?.()) {
      crossHarnessCtrl.close();
    }
  });
  window.addEventListener("resize", () => {
    if (
      activePickerSelect &&
      window.innerWidth > 680 &&
      Math.abs((window.innerWidth || 0) - pickerOpenedAtWidth) > 24
    ) {
      closeOptionPicker();
    }
  });
  enhanceSelects(document);
  $("drawerBackdrop").addEventListener("click", () => {
    $("sessionRail").classList.remove("is-open");
    $("drawerBackdrop").classList.remove("is-open");
  });

  $("btnBrandHome").addEventListener("click", () => {
    switchToView("launchpad", { syncHash: false });
    showHeroLaunchpad();
  });
  $("btnBrandHome").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      switchToView("launchpad", { syncHash: false });
      showHeroLaunchpad();
    }
  });
  $("btnNewLaunch").addEventListener("click", () => {
    showHeroLaunchpad();
    $("sessionRail").classList.remove("is-open");
    $("drawerBackdrop").classList.remove("is-open");
    $("inputPrompt").focus();
  });
  $("btnBackLaunchpad").addEventListener("click", () => showHeroLaunchpad());

  $("railSearchInput")?.addEventListener("input", (e) => {
    state.railSearch = e.target.value || "";
    renderSessionRail();
  });
  $("railFilterBar")?.addEventListener("click", (e) => {
    const pill = e.target.closest("[data-rail-filter]");
    if (!pill) return;
    state.railFilter = pill.dataset.railFilter || "all";
    renderSessionRail();
  });

  $("railGroupBar")?.addEventListener("click", (e) => {
    const modeBtn = e.target.closest("[data-group-mode]");
    if (modeBtn) {
      state.railGroupBy = modeBtn.dataset.groupMode || "project";
      saveRailPrefs({ groupBy: state.railGroupBy, collapsed: state.collapsedGroups });
      renderSessionRail();
    }
  });

  $("btnManageGroups")?.addEventListener("click", () => {
    closeOptionPicker();
    openGroupManagerDialog({
      groups: state.groups,
      colors: state.groupColors,
      anchorEl: $("btnManageGroups"),
      api,
      toast,
      esc,
      onUpdated: async (nextGroups) => {
        state.groups = nextGroups || [];
        await refreshBootstrapSilent();
        renderSessionRail();
      },
    });
  });

  $("btnToggleFoldAll")?.addEventListener("click", () => {
    const sections = buildSessionGroups(state.sessions, {
      groupBy: state.railGroupBy,
      groups: state.groups,
      isRunningFn: isSessionRunning,
    }).filter((sec) => sec.kind !== "flat");
    const allCollapsed = sections.length > 0 && sections.every((sec) => Boolean(state.collapsedGroups?.[sec.key]));
    const next = { ...(state.collapsedGroups || {}) };
    for (const sec of sections) {
      next[sec.key] = !allCollapsed;
    }
    state.collapsedGroups = next;
    saveRailPrefs({ groupBy: state.railGroupBy, collapsed: state.collapsedGroups });
    renderSessionRail();
  });

  $("harnessSelector").addEventListener("click", (e) => {
    const card = e.target.closest(".harness-card");
    if (!card) return;
    setSelectedHarness(card.dataset.harness, { userInitiated: true });
  });

  $("quickStarters").addEventListener("click", (e) => {
    const chip = e.target.closest(".starter-chip");
    if (!chip) return;
    $("inputPrompt").value = chip.dataset.prompt || "";
    renderComposerPermissionNotice("launchpad");
    $("inputPrompt").focus();
  });

  launchImages = mountComposerImages({
    button: $("btnLaunchImage"),
    input: $("launchImageInput"),
    previews: $("launchImagePreviews"),
    textarea: $("inputPrompt"),
    dropTarget: $("launchForm"),
    getKey: () => state.selectedHarness,
    getSupport: () => state.capabilities?.[state.selectedHarness]?.supportsImageInput === true,
    notify: toast,
  });
  launchVoice = typeof mountComposerVoice === "function" ? mountComposerVoice({
    button: $("btnLaunchVoice"),
    statusEl: $("launchVoiceStatus"),
    textarea: $("inputPrompt"),
    transcribeAudio: (payload) => api("/api/voice/transcribe", { method: "POST", body: JSON.stringify(payload) }),
    getHttpsOrigin: () => configuredHttpsOrigin,
    onInsecureContext: ({ textarea }) => upgradeToHttpsForVoice({ textarea, composerTarget: "launch" }),
    notify: toast,
  }) : null;
  followupImages = mountComposerImages({
    button: $("btnFollowupImage"),
    input: $("followupImageInput"),
    previews: $("followupImagePreviews"),
    textarea: $("followupInput"),
    dropTarget: $("followupForm"),
    getKey: () => state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "",
    getSupport: () => {
      if (!state.activeSession) return false;
      if (state.chatDetail?.canReply === false || state.chatDetail?.session?.canReply === false || state.chatDetail?.session?.archived) {
        return false;
      }
      return state.capabilities?.[state.activeSession.harness]?.supportsImageInput === true;
    },
    unsupportedMessage: () => {
      if (state.chatDetail?.canReply === false || state.chatDetail?.session?.canReply === false || state.chatDetail?.session?.archived) {
        return "当前会话为只读或已归档，暂不支持发送图片";
      }
      return "当前引擎暂不支持发送图片";
    },
    notify: toast,
  });
  followupVoice = typeof mountComposerVoice === "function" ? mountComposerVoice({
    button: $("btnFollowupVoice"),
    statusEl: $("followupVoiceStatus"),
    textarea: $("followupInput"),
    transcribeAudio: (payload) => api("/api/voice/transcribe", { method: "POST", body: JSON.stringify(payload) }),
    getHttpsOrigin: () => configuredHttpsOrigin,
    onInsecureContext: ({ textarea }) => upgradeToHttpsForVoice({ textarea, composerTarget: "followup" }),
    notify: toast,
  }) : null;
  followupQuotes = mountComposerQuotes({
    previews: $("followupQuotePreviews"),
    textarea: $("followupInput"),
    getKey: () => (state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : ""),
    notify: toast,
  });
  selectionQuotePopover = mountSelectionQuotePopover({
    root: $("quoteSelectionPopover"),
    targets: [
      {
        id: "session",
        containerSelector: "#messagesViewport",
        itemSelector: ".msg-row",
        isActive: () =>
          state.activeView === "launchpad" &&
          Boolean(state.activeSession && !$("chatStage")?.classList.contains("hidden")) &&
          !(
            state.chatDetail?.canReply === false ||
            state.chatDetail?.session?.canReply === false ||
            state.chatDetail?.session?.archived
          ),
        canAppend: () => (followupQuotes?.count?.() || 0) > 0,
        getRoleLabel: (itemEl) => {
          if (!itemEl) return "";
          if (itemEl.classList.contains("user")) return "我的消息";
          if (itemEl.classList.contains("assistant")) return "助手回复";
          if (itemEl.classList.contains("tool")) return "工具输出";
          if (itemEl.classList.contains("system")) return "系统消息";
          return "";
        },
      },
      {
        id: "assistant",
        containerSelector: "#astViewport",
        itemSelector: ".ast-user-bubble, .ast-dispatch-card, .ast-accept-card, .ast-assistant-bubble, .ast-turn",
        isActive: () => state.activeView === "assistant",
        canAppend: () => getAssistantQuoteCount() > 0,
        getRoleLabel: (itemEl) => {
          if (!itemEl) return "";
          if (itemEl.classList.contains("ast-user-bubble")) return "我的消息";
          if (itemEl.classList.contains("ast-accept-card")) return "验收评审";
          if (itemEl.classList.contains("ast-dispatch-card")) return "子会话回复";
          if (itemEl.classList.contains("ast-assistant-bubble")) return "主助手回复";
          return "统一助手";
        },
      },
    ],
    onQuote: ({ targetId, text, roleLabel }) => {
      if (targetId === "assistant") {
        addAssistantQuote({ text, roleLabel });
      } else {
        followupQuotes?.addQuote?.({ text, roleLabel });
      }
    },
    notify: toast,
  });

  $("launchForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (typeof launchVoice !== "undefined") launchVoice?.stop({ silent: true });
    const input = $("inputPrompt");
    const draft = input.value;
    const prompt = draft.trim();
    const pending = launchImages.snapshot();
    if ((!prompt && !pending.entries.length) || $("btnLaunchSubmit").disabled) return;
    const harness = state.selectedHarness;
    const cwdSel = $("capCwd");
    const chosenOpt = cwdSel?.selectedOptions?.[0];
    const effectiveCwd = cwdSel
      ? harness === "muse" && cwdSel.disabled
        ? "__none__"
        : cwdSel.value
      : undefined;
    const payload = {
      title: $("inputTitle").value.trim() || undefined,
      prompt,
      cwd: effectiveCwd,
      projectId: chosenOpt?.dataset?.projectId || undefined,
      model: $("capModel")?.value || undefined,
      reasoningEffort: !$("capEffort")?.disabled ? $("capEffort")?.value || undefined : undefined,
      collaborationMode: $("capCollab")?.value || undefined,
      sandbox: $("capSandbox")?.value || undefined,
      agentId: $("capAgent")?.value || undefined,
      thinking: !$("capThinking")?.disabled ? $("capThinking")?.value || undefined : undefined,
      deliverChannel: $("capDeliver")?.value || undefined,
      copilotMode: $("capCopilotMode")?.value || undefined,
      agyMode: $("capAgyMode")?.value || undefined,
      agyPermission: $("capAgyPermission")?.value || undefined,
      museMode: $("capMuseMode")?.value || undefined,
      claudeMode: $("capClaudeMode")?.value || undefined,
      contextPreset: $("capMuseContext")?.value || undefined,
    };
    const inlinePermission = parseInlinePermissionOverride(harness, prompt);
    if (inlinePermission) payload[getSessionPermissionControl(harness).field] = inlinePermission;
    const btn = $("btnLaunchSubmit");
    const topBtn = $("btnTopSend");
    btn.disabled = true;
    if (topBtn) topBtn.disabled = true;
    launchImages.setBusy(true);
    try {
      if (pending.entries.length) payload.images = await launchImages.encode(pending);
      const res = await api("/api/sessions/" + harness + "/send", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      clearSentComposerDraft("launchpad", input, draft);
      launchImages.clear(pending);
      $("inputTitle").value = "";
      draftHistoryStore?.pushHistory?.(prompt);
      if (res.sessionId) {
        const key = harness + ":" + res.sessionId;
        const live = harness === "copilot" ? state.liveStream.get(key) : null;
        if (harness !== "copilot" || !isTerminalCopilotStart(res, live)) {
          const acknowledgedStream = live && live.runId === res.runId ? live : null;
          state.liveStream.set(key, {
            text: "",
            reasoning: "",
            tools: [],
            startedAtMs: Date.now(),
            ...acknowledgedStream,
            runId: res.runId,
            turnId: acknowledgedStream?.turnId || res.turnId,
            status: acknowledgedStream?.status || "running",
            localStartedAtMs: Date.now(),
          });
        }
      }
      toast(
        harness === "muse"
          ? "已启动 Muse 云端研究任务"
          : String(harness).startsWith("remote:")
          ? "已在远端节点启动 " + getHarnessMeta(harness).label + " 会话"
          : "已启动 " + getHarnessMeta(harness).label + " 新会话"
      );
      await refreshBootstrapSilent();
      if (res.sessionId) {
        await openSession(harness, res.sessionId);
      }
    } catch (err) {
      toast("启动失败：" + err.message);
    } finally {
      btn.disabled = false;
      if (topBtn) topBtn.disabled = false;
      launchImages.setBusy(false);
    }
  });

  const savedLaunchDraft = draftHistoryStore?.loadDraft?.("launchpad") || "";
  if (savedLaunchDraft && $("inputPrompt") && !$("inputPrompt").value) {
    $("inputPrompt").value = savedLaunchDraft;
  }
  const CHAT_COMPOSER_TYPING_HOLDOFF_MS = 850;
  const CHAT_COMPOSER_IME_HOLDOFF_MS = 900;
  const CHAT_COMPOSER_IME_END_HOLDOFF_MS = 480;
  const CHAT_NON_EDITING_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Escape", "Tab"]);
  let launchPromptComposing = false;
  $("inputPrompt")?.addEventListener("keydown", (e) => {
    if (e && !CHAT_NON_EDITING_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey) {
      _chatTypingUntil = Date.now() + CHAT_COMPOSER_TYPING_HOLDOFF_MS;
    }
  });
  $("inputPrompt")?.addEventListener("beforeinput", () => {
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_TYPING_HOLDOFF_MS;
  });
  $("inputPrompt")?.addEventListener("compositionstart", () => {
    launchPromptComposing = true;
    _activeImeComposing = true;
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_IME_HOLDOFF_MS;
  });
  $("inputPrompt")?.addEventListener("compositionupdate", () => {
    _activeImeComposing = true;
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_IME_HOLDOFF_MS;
  });
  $("inputPrompt")?.addEventListener("compositionend", () => {
    launchPromptComposing = false;
    _activeImeComposing = false;
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_IME_END_HOLDOFF_MS;
    draftHistoryStore?.saveDraft?.("launchpad", $("inputPrompt")?.value || "");
    renderComposerPermissionNotice("launchpad");
  });
  $("inputPrompt")?.addEventListener("compositioncancel", () => {
    launchPromptComposing = false;
    _activeImeComposing = false;
  });
  $("inputPrompt")?.addEventListener("blur", () => {
    launchPromptComposing = false;
    _activeImeComposing = false;
  });
  $("inputPrompt")?.addEventListener("input", (e) => {
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_TYPING_HOLDOFF_MS;
    if (launchPromptComposing && e?.isComposing === false && e?.inputType !== "insertCompositionText" && e?.inputType !== "deleteCompositionText") {
      launchPromptComposing = false;
      _activeImeComposing = false;
    }
    if (_activeImeComposing || e?.isComposing) return;
    draftHistoryStore?.saveDraft?.("launchpad", $("inputPrompt").value || "");
    renderComposerPermissionNotice("launchpad");
  });
  bindComposerEnter($("inputPrompt"), $("launchForm"), {
    handleKeyDown: (event) => Boolean(composerAssist?.isOpen?.() && !event.metaKey && !event.ctrlKey),
  });

  $("sessionList")?.addEventListener(
    "pointerdown",
    () => {
      _railPointerPressedUntil = Date.now() + 900;
    },
    { passive: true }
  );
  const clearRailPointerPress = () => {
    _railPointerPressedUntil = 0;
  };
  window.addEventListener("pointerup", clearRailPointerPress, { passive: true });
  window.addEventListener("pointercancel", clearRailPointerPress, { passive: true });
  $("sessionList")?.addEventListener(
    "scroll",
    () => {
      _railScrollingUntil = Date.now() + 220;
    },
    { passive: true }
  );

  $("sessionList").addEventListener("click", async (e) => {
    _railPointerPressedUntil = 0;
    const foldHead = e.target.closest("[data-toggle-group]");
    if (foldHead) {
      const key = foldHead.dataset.toggleGroup;
      state.collapsedGroups = {
        ...(state.collapsedGroups || {}),
        [key]: !state.collapsedGroups?.[key],
      };
      saveRailPrefs({ groupBy: state.railGroupBy, collapsed: state.collapsedGroups });
      renderSessionRail();
      return;
    }
    if (e.target.closest("#btnResetRailFilter")) {
      state.railFilter = "all";
      state.railSearch = "";
      if ($("railSearchInput")) $("railSearchInput").value = "";
      renderSessionRail();
      return;
    }
    const unreadBtn = e.target.closest("[data-unread-id]");
    if (unreadBtn) {
      e.stopPropagation();
      const key = unreadBtn.dataset.unreadHarness + ":" + unreadBtn.dataset.unreadId;
      if (attentionTracker?.isUnread?.(key)) {
        attentionTracker.markRead(key);
        toast("已标为已读");
      } else {
        attentionTracker?.markUnread?.(key);
        toast("已标为未读");
      }
      renderSessionRail();
      refreshActivityUi();
      return;
    }
    const pinBtn = e.target.closest("[data-pin-id]");
    if (pinBtn) {
      e.stopPropagation();
      const h = pinBtn.dataset.pinHarness;
      const id = pinBtn.dataset.pinId;
      const sess = state.sessions.find((x) => x.harness === h && x.id === id);
      const nextPinned = !sess?.pinned;
      try {
        const res = await api("/api/sessions/" + encodeURIComponent(h) + "/" + encodeURIComponent(id), {
          method: "PATCH",
          body: JSON.stringify({ pinned: nextPinned, sessionKey: sess?.sessionKey || "" }),
        });
        if (sess) sess.pinned = Boolean(res.pinned);
        if (state.activeSession?.harness === h && state.activeSession?.id === id && state.chatDetail?.session) {
          state.chatDetail.session.pinned = Boolean(res.pinned);
          renderActiveChat();
        }
        renderSessionRail();
        toast(res.pinned ? "已置顶该会话" : "已取消置顶");
      } catch (err) {
        toast("置顶操作失败：" + err.message);
      }
      return;
    }
    const grpBtn = e.target.closest("[data-grp-id]");
    if (grpBtn) {
      e.stopPropagation();
      const h = grpBtn.dataset.grpHarness;
      const id = grpBtn.dataset.grpId;
      const sess = state.sessions.find((x) => x.harness === h && x.id === id);
      if (!sess) return;
      closeOptionPicker();
      openSessionGroupDialog({
        session: sess,
        groups: state.groups,
        colors: state.groupColors,
        anchorEl: grpBtn,
        api,
        toast,
        esc,
        onUpdated: (res) => {
          if (Array.isArray(res?.groups)) state.groups = res.groups;
          sess.groupId = res?.groupId || "";
          sess.groupName = res?.groupName || "";
          sess.groupColor = res?.groupColor || "";
          sess.groupIcon = res?.groupIcon || "";
          if (state.activeSession?.harness === h && state.activeSession?.id === id && state.chatDetail?.session) {
            Object.assign(state.chatDetail.session, {
              groupId: sess.groupId,
              groupName: sess.groupName,
              groupColor: sess.groupColor,
              groupIcon: sess.groupIcon,
            });
            renderActiveChat();
          }
          renderSessionRail();
        },
      });
      return;
    }
    const delBtn = e.target.closest("[data-del-id]");
    if (delBtn) {
      e.stopPropagation();
      const h = delBtn.dataset.delHarness;
      const id = delBtn.dataset.delId;
      const key = h + ":" + id;
      if ((h === "muse" || h === "gemini") && delBtn.dataset.confirmDel !== "1") {
        delBtn.dataset.confirmDel = "1";
        delBtn.textContent = "确认?";
        toast("再次点击确认删除该 " + (getHarnessMeta(h).shortLabel || h) + " 会话");
        const oldTimer = delConfirmTimers.get(key);
        if (oldTimer) clearTimeout(oldTimer);
        delConfirmTimers.set(
          key,
          setTimeout(() => {
            delConfirmTimers.delete(key);
            if (delBtn.isConnected) {
              delete delBtn.dataset.confirmDel;
              delBtn.textContent = "✕";
            }
          }, 3500)
        );
        return;
      }
      const oldTimer = delConfirmTimers.get(key);
      if (oldTimer) {
        clearTimeout(oldTimer);
        delConfirmTimers.delete(key);
      }
      delBtn.disabled = true;
      try {
        const result = await api("/api/sessions/" + encodeURIComponent(h) + "/" + encodeURIComponent(id), { method: "DELETE" });
        followupImages?.clearKey?.(key);
        followupQuotes?.clearKey?.(key);
        followupQueue?.clear?.(key);
        pendingQueueCompletions.delete(key);
        draftHistoryStore?.clearDraft?.(key);
        if (h === "muse" || h === "gemini") {
          state.sessions = state.sessions.filter((s) => !(s.harness === h && s.id === id));
        } else {
          await refreshBootstrapSilent();
        }
        attentionTracker?.markRead?.(key);
        refreshActivityUi();
        toast(result.archived ? "已归档原生会话并移除 Hub 图片副本" : "已移除会话");
        if (state.activeSession?.harness === h && state.activeSession?.id === id) showHeroLaunchpad();
        else renderSessionRail();
      } catch (err) {
        toast("删除失败：" + err.message);
        if (delBtn.isConnected) {
          delBtn.disabled = false;
          delete delBtn.dataset.confirmDel;
          delBtn.textContent = "✕";
        }
      }
      return;
    }
    const item = e.target.closest(".session-item");
    if (item) {
      openSession(item.dataset.harness, item.dataset.id);
    }
  });

  $("sessionList")?.addEventListener("contextmenu", (e) => {
    const item = e.target.closest(".session-item");
    if (!item || !attentionTracker) return;
    e.preventDefault();
    const key = item.dataset.harness + ":" + item.dataset.id;
    if (attentionTracker.isUnread?.(key)) {
      attentionTracker.markRead(key);
      toast("已标为已读");
    } else {
      attentionTracker.markUnread?.(key);
      toast("已标为未读");
    }
    renderSessionRail();
    refreshActivityUi();
  });

  $("sessionList")?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const item = e.target.closest(".session-item");
    if (!item || e.target !== item) return;
    e.preventDefault();
    openSession(item.dataset.harness, item.dataset.id);
  });

  $("btnRefreshSessions")?.addEventListener("click", async () => {
    const btn = $("btnRefreshSessions");
    if (btn) btn.disabled = true;
    try {
      const res = await api("/api/sessions?limit=120&fresh=1");
      if (Array.isArray(res.sessions)) {
        state.sessions = smartMergeSessions(res.sessions);
        syncAttentionAfterSessionsUpdate(state.sessions);
        renderSessionRail();
      }
      toast("已同步七端最新会话 (" + state.sessions.length + ")");
    } catch (err) {
      toast("刷新失败：" + err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("followupForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (typeof followupVoice !== "undefined") followupVoice?.stop({ silent: true });
    const btn = $("btnFollowupSend");
    const queueBtn = $("btnFollowupQueue");
    const steerBtn = $("btnFollowupSteer");
    if (!state.activeSession || btn.disabled || followupSubmitInFlight) return;
    const input = $("followupInput");
    const draft = input.value;
    const prompt = draft.trim();
    const pending = followupImages.snapshot();
    const pendingQuotes = followupQuotes?.snapshot?.() || { key: "", entries: [] };
    if (!prompt && !pending.entries.length) {
      if (pendingQuotes.entries.length) {
        toast("请输入针对引用内容的追问或指令");
        input.focus();
      }
      return;
    }
    const finalPrompt =
      pendingQuotes.entries.length && followupQuotes
        ? followupQuotes.composePrompt(prompt, pendingQuotes)
        : prompt;
    const { harness, id } = state.activeSession;
    const s = state.chatDetail?.session || {};
    const key = harness + ":" + id;
    const explicitSteer = e.submitter?.id === "btnFollowupSteer";
    const queueExplicit = e.submitter?.id === "btnFollowupQueue";
    const queueFirst = e.submitter?.id === "btnFollowupQueueFirst";
    const activeTurnId = getFollowupSteeringTurn(harness, id);
    const queueSendLocked = isFollowupQueueSendLocked(key);
    if (harness !== "copilot" && followupQueue?.isSending(key) && (explicitSteer || !followupQueue)) return;
    const settlingQueue = typeof queueSettlingKeys !== "undefined" && queueSettlingKeys.has(key);
    const autoDirectSteer =
      !explicitSteer &&
      !queueExplicit &&
      !queueFirst &&
      !settlingQueue &&
      canDirectSteerFollowup(harness, id, { hasImages: pending.entries.length > 0, queueSendInFlight: queueSendLocked }) &&
      !queueSendLocked;
    const steer = explicitSteer || autoDirectSteer;
    if (explicitSteer && !activeTurnId) {
      toast("可引导的轮次已变化，请刷新后重试");
      return;
    }
    if (explicitSteer && (harness === "copilot" || harness === "antigravity") && pending.entries.length) {
      toast("当前轮次支持文字引导，带图片的消息可以排队");
      return;
    }
    if (explicitSteer && queueSendLocked) {
      toast("正在发送队列消息，请稍后再引导");
      return;
    }
    const params = steer
      ? { harness, id, prompt: finalPrompt, ...(activeTurnId === ANTIGRAVITY_IMPLICIT_STEER_TURN ? { steer: true } : { expectedTurnId: activeTurnId }) }
      : collectFollowupSubmissionParams(finalPrompt);
    followupSubmitInFlight = true;
    if (steer) followupSteeringKey = key;
    btn.disabled = true;
    if (queueBtn) queueBtn.disabled = true;
    if (steerBtn) steerBtn.disabled = true;
    followupImages.setBusy(true);
    followupQuotes?.setBusy?.(true);
    try {
      if (pending.entries.length) params.images = await followupImages.encode(pending);
      const latestSession =
        state.activeSession?.harness === harness && state.activeSession.id === id
          ? state.chatDetail?.session || s
          : state.sessions.find((session) => session.harness === harness && session.id === id) || s;
      const shouldQueue = isSessionRunning(latestSession) &&
        (harness === "codex" || harness === "copilot" || !isSessionWaitingInput(latestSession));
      if (!params.expectedTurnId && !params.steer && followupQueue &&
          (queueExplicit || queueFirst || shouldQueue || settlingQueue || followupQueue.isSending(key))) {
        if (!enqueueFollowup(params, { first: queueFirst })) return;
        clearSentComposerDraft(key, input, draft);
        if (state.activeSession?.harness === harness && state.activeSession.id === id) {
          state.followupOverrides = {};
          if (state.chatControlState?.sessionKey === key) state.chatControlState.dirty = {};
          renderFollowupModeChips();
        }
        renderActiveFollowupQueue();
        toast(queueFirst ? "已排到队首" : params.images?.length
          ? "图片消息已排队，当前轮次结束后自动发送。请保留此页面。"
          : queueExplicit
          ? "已加入排队队列（当前轮次完成后自动发送）"
          : "当前轮次仍在执行，已加入排队队列（完成后自动发送）");
        if ((queueFirst || queueExplicit) && !shouldQueue && !settlingQueue && !followupQueue.isSending(key)) {
          void dispatchNextQueuedFollowup(harness, id);
        }
      } else if (!(await sendFollowupPayload(params, { onAccepted: () => clearSentComposerDraft(key, input, draft) }))) {
        return;
      }
      followupImages.clear(pending);
      followupQuotes?.clear?.(pendingQuotes);
    } catch (err) {
      toast("发送失败：" + err.message);
    } finally {
      followupSubmitInFlight = false;
      syncFollowupSendDisabled(btn);
      if (queueBtn) queueBtn.disabled = queueBtn.hidden || btn.disabled;
      if (steerBtn) steerBtn.disabled = Boolean(steerBtn.hidden);
      followupImages.setBusy(false);
      followupQuotes?.setBusy?.(false);
      if (steer) {
        followupSteeringKey = "";
        await flushQueueCompletion(harness, id);
      }
      renderActiveChat();
    }
  });

  let historyCursor = -1;
  let historyDraftBackup = "";
  resetFollowupHistory = () => {
    historyCursor = -1;
    historyDraftBackup = "";
  };
  let followupComposing = false;
  $("followupInput").addEventListener("keydown", (e) => {
    if (e && !CHAT_NON_EDITING_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey) {
      _chatTypingUntil = Date.now() + CHAT_COMPOSER_TYPING_HOLDOFF_MS;
    }
  });
  $("followupInput").addEventListener("beforeinput", () => {
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_TYPING_HOLDOFF_MS;
  });
  $("followupInput").addEventListener("compositionstart", () => {
    followupComposing = true;
    _activeImeComposing = true;
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_IME_HOLDOFF_MS;
  });
  $("followupInput").addEventListener("compositionupdate", () => {
    _activeImeComposing = true;
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_IME_HOLDOFF_MS;
  });
  $("followupInput").addEventListener("compositionend", () => {
    followupComposing = false;
    _activeImeComposing = false;
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_IME_END_HOLDOFF_MS;
    renderComposerPermissionNotice("followup");
    if (state.activeSession) {
      draftHistoryStore?.saveDraft?.(state.activeSession.harness + ":" + state.activeSession.id, $("followupInput").value || "");
    }
  });
  $("followupInput").addEventListener("compositioncancel", () => {
    followupComposing = false;
    _activeImeComposing = false;
  });
  $("followupInput").addEventListener("blur", () => {
    followupComposing = false;
    _activeImeComposing = false;
  });
  $("followupInput").addEventListener("input", (e) => {
    _chatTypingUntil = Date.now() + CHAT_COMPOSER_TYPING_HOLDOFF_MS;
    if (followupComposing && e?.isComposing === false && e?.inputType !== "insertCompositionText" && e?.inputType !== "deleteCompositionText") {
      followupComposing = false;
      _activeImeComposing = false;
    }
    if (_activeImeComposing || e?.isComposing) return;
    historyCursor = -1;
    renderComposerPermissionNotice("followup");
    if (state.activeSession) {
      draftHistoryStore?.saveDraft?.(state.activeSession.harness + ":" + state.activeSession.id, $("followupInput").value || "");
    }
  });
  bindComposerEnter($("followupInput"), $("followupForm"), {
    handleKeyDown: (event) => Boolean(composerAssist?.isOpen?.() && !event.metaKey && !event.ctrlKey),
    getSubmitter: () => $("btnFollowupSend"),
  });
  $("followupInput").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229 || e.which === 229 || e.key === "Process") return;
    if (!composerAssist?.isOpen?.() && (e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const ta = $("followupInput");
      const histList = draftHistoryStore?.getHistory?.() || [];
      if (!histList.length) return;
      const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0;
      const isEmptyOrBrowsing = !ta.value || historyCursor >= 0;
      if (e.key === "ArrowUp" && isEmptyOrBrowsing && atStart) {
        e.preventDefault();
        if (historyCursor < 0) historyDraftBackup = ta.value || "";
        const nextIdx = Math.min(histList.length - 1, historyCursor + 1);
        historyCursor = nextIdx;
        ta.value = histList[histList.length - 1 - nextIdx] || "";
        ta.setSelectionRange(ta.value.length, ta.value.length);
        renderComposerPermissionNotice("followup");
      } else if (e.key === "ArrowDown" && historyCursor >= 0) {
        e.preventDefault();
        historyCursor -= 1;
        ta.value = historyCursor < 0 ? historyDraftBackup : histList[histList.length - 1 - historyCursor] || "";
        ta.setSelectionRange(ta.value.length, ta.value.length);
        renderComposerPermissionNotice("followup");
      }
    }
  });

  $("btnStopRun").addEventListener("click", async () => {
    const btn = $("btnStopRun");
    const runId = btn?.dataset?.runId || "";
    const active = state.activeSession;
    if (!runId && (!active?.harness || !active?.id)) {
      toast("未找到正在执行的会话");
      return;
    }
    btn.disabled = true;
    try {
      let res;
      if (runId && !runId.startsWith("desktop-live:")) {
        res = await api("/api/runs/" + encodeURIComponent(runId) + "/interrupt", { method: "POST" });
        if (res.ok === false && active?.harness && active?.id) {
          res = await api(
            "/api/sessions/" + encodeURIComponent(active.harness) + "/" + encodeURIComponent(active.id) + "/interrupt",
            {
              method: "POST",
              body: JSON.stringify({ turnId: state.chatDetail?.activeTurnId || "" }),
            }
          );
        }
      } else {
        res = await api(
          "/api/sessions/" + encodeURIComponent(active.harness) + "/" + encodeURIComponent(active.id) + "/interrupt",
          {
            method: "POST",
            body: JSON.stringify({ turnId: state.chatDetail?.activeTurnId || "" }),
          }
        );
      }
      if (res.ok === false) {
        toast("未能中断：" + (res.error || "引擎未响应"));
      } else {
        toast("已发送停止信号");
      }
    } catch (err) {
      toast("停止失败：" + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("btnArtifactsToggle").addEventListener("click", () => {
    const drawer = $("artifactsDrawer");
    const willShow = drawer.classList.contains("hidden");
    drawer.classList.toggle("hidden");
    if (willShow) {
      renderArtifactsDrawerIfNeeded({ force: true });
    }
  });

  const markViewportScrolling = () => {
    _chatScrollingUntil = Date.now() + 260;
  };
  $("messagesViewport")?.addEventListener("scroll", () => {
    markViewportScrolling();
    updateJumpBottomButton({ markNew: false });
  }, { passive: true });
  $("messagesViewport")?.addEventListener("wheel", markViewportScrolling, { passive: true });
  $("messagesViewport")?.addEventListener("touchmove", markViewportScrolling, { passive: true });
  $("messagesViewport")?.addEventListener(
    "toggle",
    (e) => {
      const det = e.target;
      if (det && det.tagName === "DETAILS" && det.isConnected) {
        const foldId = det.getAttribute("data-fold-id");
        const sKey = state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "";
        if (foldId && sKey) {
          if (foldId === "__live_reasoning__") {
            const key = sKey + ":" + foldId;
            if (det.open) collapsedLiveFoldIds.delete(key);
            else collapsedLiveFoldIds.add(key);
          }
          if (det.open) {
            rememberOpenFold(sKey, foldId);
            hydrateLazyDetailsFold(det);
          } else {
            forgetOpenFold(sKey, foldId);
            if (det.classList.contains("msg-step-group")) {
              for (const child of det.querySelectorAll("details[data-fold-id][open]")) {
                forgetOpenFold(sKey, child.dataset.foldId);
                child.open = false;
              }
            }
          }
        }
      }
    },
    true
  );
  $("btnJumpBottom")?.addEventListener("click", () => {
    const vp = $("messagesViewport");
    if (vp) {
      vp.scrollTop = vp.scrollHeight;
    }
    renderedChatState.hasUnseenUpdates = false;
    updateJumpBottomButton({ markNew: false });
  });

  const promptRenameTitle = async () => {
    if (!state.activeSession || !state.chatDetail?.session) return;
    const titleEl = $("chatTitle");
    const lineEl = titleEl?.parentElement;
    if (!titleEl || !lineEl || lineEl.querySelector(".chat-title-input")) return;
    const curTitle = state.chatDetail.session.title || titleEl.textContent || "";
    const { harness, id } = state.activeSession;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "chat-title-input";
    input.value = curTitle;
    input.maxLength = 120;
    input.setAttribute("aria-label", "修改会话标题");
    titleEl.classList.add("hidden");
    $("chatHeader")?.classList.add("is-renaming-title");
    titleEl.insertAdjacentElement("afterend", input);
    input.focus();
    input.select();
    let settled = false;
    const finish = async (save) => {
      if (settled) return;
      settled = true;
      const next = input.value.trim();
      input.remove();
      titleEl.classList.remove("hidden");
      $("chatHeader")?.classList.remove("is-renaming-title");
      if (!save || !next || next === curTitle) return;
      try {
        const res = await api("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(id), {
          method: "PATCH",
          body: JSON.stringify({ title: next }),
        });
        if (state.activeSession?.harness === harness && state.activeSession?.id === id && state.chatDetail?.session) {
          state.chatDetail.session.title = res.title;
          if (res.desktopSync) state.chatDetail.session.desktopSync = res.desktopSync;
        }
        const idx = state.sessions.findIndex((s) => s.harness === harness && s.id === id);
        if (idx >= 0) state.sessions[idx].title = res.title;
        renderSessionRail();
        renderActiveChat();
        toast(res.desktopSync && res.desktopSync.status !== "metadata_verified"
          ? "原生标题已更新；桌面同步请查看状态。" : "标题已更新");
      } catch (err) {
        toast("重命名失败：" + err.message);
      }
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
  };
  $("btnEditTitle")?.addEventListener("click", promptRenameTitle);
  $("btnChatHeaderToggle")?.addEventListener("click", () => {
    const expanded = Boolean($("chatHeader")?.classList.contains("is-mobile-expanded"));
    setChatHeaderExpanded(!expanded);
  });
  $("chatMobileMeta")?.addEventListener("click", () => {
    if (window.innerWidth <= 680) setChatHeaderExpanded(true);
  });
  $("chatTitle")?.addEventListener("click", () => {
    if (window.innerWidth <= 680 && !$("chatHeader")?.classList.contains("is-mobile-expanded")) {
      setChatHeaderExpanded(true);
      return;
    }
    promptRenameTitle();
  });
  $("chatHeader")?.querySelector(".chat-header-actions")?.addEventListener("click", (ev) => {
    if (window.innerWidth > 680) return;
    if (ev.target.closest("button:not(#btnStopRun), a")) {
      setChatHeaderExpanded(false);
    }
  });

  const toggleActiveSessionPin = async () => {
    if (!state.activeSession || !state.chatDetail?.session) return;
    const { harness, id } = state.activeSession;
    const s = state.chatDetail.session;
    const nextPinned = !s.pinned;
    try {
      const res = await api("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(id), {
        method: "PATCH",
        body: JSON.stringify({ pinned: nextPinned, sessionKey: s.sessionKey || "" }),
      });
      s.pinned = Boolean(res.pinned);
      const item = state.sessions.find((x) => x.harness === harness && x.id === id);
      if (item) item.pinned = s.pinned;
      renderActiveChat();
      renderSessionRail();
      toast(s.pinned ? "已置顶当前会话" : "已取消置顶");
    } catch (err) {
      toast("置顶操作失败：" + err.message);
    }
  };
  const openActiveSessionGroup = () => {
    if (!state.activeSession || !state.chatDetail?.session) return;
    const { harness, id } = state.activeSession;
    const s = state.chatDetail.session;
    closeOptionPicker();
    openSessionGroupDialog({
      session: s,
      groups: state.groups,
      colors: state.groupColors,
      anchorEl: $("btnChatGroup"),
      api,
      toast,
      esc,
      onUpdated: (res) => {
        if (Array.isArray(res?.groups)) state.groups = res.groups;
        Object.assign(s, {
          groupId: res?.groupId || "",
          groupName: res?.groupName || "",
          groupColor: res?.groupColor || "",
          groupIcon: res?.groupIcon || "",
        });
        const item = state.sessions.find((x) => x.harness === harness && x.id === id);
        if (item) {
          Object.assign(item, {
            groupId: s.groupId,
            groupName: s.groupName,
            groupColor: s.groupColor,
            groupIcon: s.groupIcon,
          });
        }
        renderActiveChat();
        renderSessionRail();
      },
    });
  };
  $("btnChatPin")?.addEventListener("click", toggleActiveSessionPin);
  $("btnChatGroup")?.addEventListener("click", openActiveSessionGroup);

  $("followupModeChips")?.addEventListener("click", (e) => {
    const clearBtn = e.target.closest("[data-clear-override]");
    if (!clearBtn) return;
    const key = clearBtn.dataset.clearOverride;
    if (key && state.followupOverrides[key]) {
      delete state.followupOverrides[key];
      const activeHarness = state.activeSession?.harness || "";
      const permCtrl = getSessionPermissionControl(activeHarness);
      if (permCtrl && key === permCtrl.field) {
        const basePerm = state.chatControlState.baselinePermission || permCtrl.options[0].id;
        const permSel = $(permCtrl.chatId);
        if (permSel) {
          permSel.value = basePerm;
          syncSelectTrigger(permSel);
        }
        state.chatControlState.dirty.permission = false;
        updateChatControlHint();
      }
      renderFollowupModeChips();
    }
  });

  // Smart "/" & "@" & "$" composer autocomplete
  const OPTION_SELECT_MAP = {
    collaborationMode: "capCollab",
    sandbox: "capSandbox",
    reasoningEffort: "capEffort",
    copilotMode: "capCopilotMode",
    agyMode: "capAgyMode",
    agyPermission: "capAgyPermission",
    thinking: "capThinking",
    museMode: "capMuseMode",
    claudeMode: "capClaudeMode",
    contextPreset: "capMuseContext",
  };

  composerAssist = createComposerAssist({
    api,
    esc,
    getContext: (role) => {
      if (role === "assistant") {
        return {
          harness: state.selectedHarness,
          harnessLabel: "统一助手",
          insertOnly: true,
          skills: state.skillsSummary || [],
          agents: state.openclawAgents || [],
          workspaces: state.workspaces || [],
          sessions: state.sessions || [],
        };
      }
      const memoryDir = state.memoryDir || state.overview?.memoryDir || "~/.harness-hub/memory";
      if (role === "followup" && state.activeSession) {
        const s = state.chatDetail?.session || {};
        const h = state.activeSession.harness;
        let cwd = s.cwd || "";
        if (h === "openclaw") {
          const ag = state.openclawAgents.find((a) => a.id === (s.agentId || "main"));
          if (ag?.workspace) cwd = ag.workspace;
        }
        return {
          harness: h,
          harnessLabel: getHarnessMeta(h).label || h,
          cwd,
          memoryDir,
          isChat: true,
          isRunning: isSessionRunning(s),
          skills: state.skillsSummary || [],
          agents: state.openclawAgents || [],
          workspaces: state.capabilities?.[h]?.workspaces || state.workspaces || [],
          sessions: state.sessions || [],
        };
      }
      const h = state.selectedHarness;
      let cwd = $("capCwd")?.value || "";
      if (h === "openclaw") {
        const agId = $("capAgent")?.value || "main";
        const ag = state.openclawAgents.find((a) => a.id === agId);
        cwd = ag?.workspace || "~/.openclaw/workspace";
      }
      return {
        harness: h,
        harnessLabel: getHarnessMeta(h).label || h,
        cwd,
        memoryDir,
        isChat: false,
        isRunning: false,
        skills: state.skillsSummary || [],
        agents: state.openclawAgents || [],
        workspaces: state.capabilities?.[h]?.workspaces || state.workspaces || [],
        sessions: state.sessions || [],
      };
    },
    onApplyOption: (role, action, item) => {
      if (role === "launchpad") {
        const selId = OPTION_SELECT_MAP[action.key];
        const sel = selId ? $(selId) : null;
        if (sel && !sel.disabled) {
          const hasOpt = Array.from(sel.options).some((o) => o.value === action.value);
          if (hasOpt) {
            sel.value = action.value;
            sel.dispatchEvent(new Event("change", { bubbles: true }));
            syncSelectTrigger(sel);
            toast("已切换：" + (item.label || action.chipLabel || action.value));
            return;
          }
        }
        toast("当前模型/配置不支持：" + (item.label || action.value));
      } else {
        state.followupOverrides[action.key] = {
          value: action.value,
          label: action.chipLabel || item.label || action.value,
        };
        const activeHarness = state.activeSession?.harness || "";
        const permCtrl = getSessionPermissionControl(activeHarness);
        if (permCtrl && action.key === permCtrl.field) {
          const normalizedPerm = parseSessionPermissionValue(permCtrl, action.value);
          if (normalizedPerm) {
            state.followupOverrides[action.key].value = normalizedPerm;
            const permSel = $(permCtrl.chatId);
            if (permSel) {
              permSel.value = normalizedPerm;
              syncSelectTrigger(permSel);
            }
            state.chatControlState.dirty.permission =
              normalizedPerm !== (state.chatControlState.baselinePermission || permCtrl.options[0].id);
            updateChatControlHint();
          }
        }
        renderFollowupModeChips();
        toast("本次续聊已启用：" + (action.chipLabel || item.label || action.value));
      }
    },
    onOpenPicker: (role, targetId) => {
      if (role !== "launchpad") return;
      const sel = $(targetId);
      const trig = sel?.nextElementSibling;
      if (sel && trig && !sel.disabled) {
        openOptionPicker(sel, trig);
      }
    },
    onUiAction: (role, name) => {
      if (name === "group_session") openActiveSessionGroup();
      else if (name === "toggle_pin") toggleActiveSessionPin();
      else if (name === "rename_session") promptRenameTitle();
      else if (name === "stop_run") $("btnStopRun")?.click();
      else if (name === "new_session") {
        showHeroLaunchpad();
        $("inputPrompt")?.focus();
      }
    },
  });
  composerAssist.attach($("inputPrompt"), "launchpad");
  composerAssist.attach($("followupInput"), "followup");

  document.body.addEventListener("mousedown", (e) => {
    const trigBtn = e.target.closest("[data-trigger-char]");
    if (!trigBtn) return;
    e.preventDefault();
  });
  document.body.addEventListener("click", (e) => {
    const trigBtn = e.target.closest("[data-trigger-char]");
    if (!trigBtn) return;
    e.preventDefault();
    const ch = trigBtn.dataset.triggerChar;
    const textareaByRole = { launchpad: "inputPrompt", followup: "followupInput", assistant: "astComposerInput" };
    const ta = $(textareaByRole[trigBtn.dataset.triggerRole || "launchpad"]);
    composerAssist?.triggerInsert(ta, ch);
  });

  // Cmd/Ctrl + K or J opens Jump Palette; Cmd/Ctrl/Alt + 1..6 jumps to Top-6 attention sessions
  document.addEventListener("keydown", (e) => {
    if (!state.authenticated) return;
    const keyLower = String(e.key || "").toLowerCase();
    if ((e.metaKey || e.ctrlKey) && (keyLower === "k" || keyLower === "j")) {
      e.preventDefault();
      if (jumpPalette) {
        toggleJumpPalette();
      } else {
        if (window.innerWidth <= 1080) {
          $("sessionRail")?.classList.add("is-open");
          $("drawerBackdrop")?.classList.add("is-open");
        }
        $("railSearchInput")?.focus();
        $("railSearchInput")?.select();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey || e.altKey) && !e.shiftKey && /^[1-6]$/.test(e.key) && !jumpPalette?.isOpen?.()) {
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const topSix = rankSessionsByAttention(state.sessions || [], {
        unreadMap: getUnreadMap(),
        pendingInteractionKeys: getPendingInteractionKeys(),
        activeKey: state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "",
        limit: 6,
      });
      const target = topSix[Number(e.key) - 1];
      if (target?.harness && target?.id) {
        e.preventDefault();
        switchToView("launchpad", { syncHash: false });
        openSession(target.harness, target.id);
      }
    }
  });

  let syncActiveInFlight = null;
  let lastWatchdogDetailSyncAt = 0;
  let lastWatchdogAssistantSyncAt = 0;
  const isAnyComposerBusy = (now = Date.now()) => {
    const chatTypingBusy = typeof _chatTypingUntil !== "undefined" && now < _chatTypingUntil;
    const chatImeBusy = typeof _activeImeComposing !== "undefined" && Boolean(_activeImeComposing);
    const astTypingUntil = typeof getAssistantComposerTypingUntil === "function" ? getAssistantComposerTypingUntil() : 0;
    const astImeBusy = typeof isAssistantImeComposing === "function" && Boolean(isAssistantImeComposing());
    const astTypingBusy =
      (typeof isAssistantComposerTypingBusy === "function" && Boolean(isAssistantComposerTypingBusy())) ||
      now < astTypingUntil;
    return chatTypingBusy || chatImeBusy || astImeBusy || astTypingBusy;
  };
  const syncActiveIfVisible = async ({ skipBootstrap = false, syncDetail = true, syncAssistant = true } = {}) => {
    if (syncActiveInFlight) return syncActiveInFlight;
    if (document.visibilityState !== "visible" || !state.authenticated) return;
    syncActiveInFlight = (async () => {
      if (!state.es || state.es.readyState === EventSource.CLOSED) {
        connectSSE();
      }
      if (!skipBootstrap) {
        await refreshBootstrapSilent();
      }
      if (syncDetail && state.activeSession) {
        const { harness, id } = state.activeSession;
        await refreshActiveSessionInPlace(harness, id);
      }
      if (syncAssistant && state.activeView === "assistant") {
        await ensureAssistantLoaded({ force: true, probe: false });
      }
    })().finally(() => {
      syncActiveInFlight = null;
    });
    return syncActiveInFlight;
  };
  const flushUnloadState = () => {
    if (typeof flushPendingDraftSave === "function") flushPendingDraftSave();
    if (typeof flushPreviewPersist === "function") flushPreviewPersist();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") probeHealthAndReconnect();
    else {
      flushUnloadState();
      pauseSSE();
    }
  });
  window.addEventListener("pagehide", flushUnloadState);
  window.addEventListener("pagehide", pauseSSE);
  window.addEventListener("beforeunload", flushUnloadState);
  window.addEventListener("beforeunload", pauseSSE);
  window.addEventListener("pageshow", () => probeHealthAndReconnect());
  window.addEventListener("online", () => probeHealthAndReconnect());
  window.addEventListener("focus", () => probeHealthAndReconnect({ fromFocus: true }));
  window.addEventListener("hashchange", applyCurrentHashRoute);
  window.addEventListener("popstate", applyCurrentHashRoute);

  setInterval(() => {
    if (state.activeRunStartedAtMs > 0) {
      const timerEl = $("liveProgressTimer");
      if (timerEl) timerEl.textContent = fmtElapsed(state.activeRunStartedAtMs);
    }
    if (state.activeView === "assistant" && typeof tickAssistantElapsedTimers === "function") {
      tickAssistantElapsedTimers();
    }
  }, 1000);

  setInterval(() => {
    if (document.visibilityState !== "visible" || !state.authenticated) return;
    const now = Date.now();
    if (!state.sseReconnectTimer) {
      const connectAge = now - (state.sseConnectStartedAt || 0);
      const isConnecting = state.es?.readyState === EventSource.CONNECTING;
      const isOpen = state.es?.readyState === EventSource.OPEN;
      const stalledConnecting = isConnecting && connectAge > 15_000;
      const stalledOpen =
        isOpen && (state.lastSseEventAt ? now - state.lastSseEventAt > 26_000 : true) && connectAge > 26_000;
      const disconnected = !state.es || state.es.readyState === EventSource.CLOSED;
      if (disconnected || stalledConnecting || stalledOpen) {
        probeHealthAndReconnect();
        return;
      }
    }
    if (document.documentElement?.classList?.contains("kbd-open")) return;
    const activeSess = state.activeSession;
    const activeRunning = Boolean(
      activeSess &&
        (isSessionRunning(state.chatDetail?.session) ||
          isActiveJobStatus(state.liveStream.get(activeSess.harness + ":" + activeSess.id)?.status))
    );
    const assistantRunning = typeof hasActiveAssistantTurns === "function" && hasActiveAssistantTurns();
    const anyRunning = activeRunning || assistantRunning || state.sessions.some(isSessionRunning);
    const sseOpen = state.es?.readyState === EventSource.OPEN;
    const silentThresholdMs = sseOpen ? 12_000 : 4500;
    const lastRelevantEventAt = activeRunning
      ? (typeof lastActiveSessionEventAt !== "undefined" ? lastActiveSessionEventAt : 0) ||
        state.lastDataEventAt ||
        state.lastSseEventAt
      : state.lastDataEventAt || state.lastSseEventAt;
    if (anyRunning && now - lastRelevantEventAt > silentThresholdMs) {
      if (sseOpen) {
        if (syncActiveInFlight || isAnyComposerBusy(now)) return;
        const wantBootstrap = Boolean(anyRunning && now - (state.lastBootstrapSyncAt || 0) >= 20_000);
        const wantDetail = Boolean(activeSess && activeRunning && now - lastWatchdogDetailSyncAt >= 16_000);
        const wantAssistant = Boolean(
          state.activeView === "assistant" && assistantRunning && now - lastWatchdogAssistantSyncAt >= 16_000
        );
        if (wantBootstrap || wantDetail || wantAssistant) {
          if (wantBootstrap) state.lastBootstrapSyncAt = now;
          if (wantDetail) lastWatchdogDetailSyncAt = now;
          if (wantAssistant) lastWatchdogAssistantSyncAt = now;
          syncActiveIfVisible({
            skipBootstrap: !wantBootstrap,
            syncDetail: wantDetail,
            syncAssistant: wantAssistant,
          });
        }
      } else {
        syncActiveIfVisible();
      }
    }
  }, 4000);

  setInterval(() => {
    if (document.visibilityState === "visible" && state.authenticated &&
        (state.activeView === "runtime" || (state.activeView === "launchpad" && !state.activeSession))) {
      ensureSubscriptionsLoaded({ silent: true });
    }
  }, SUBSCRIPTIONS_REFRESH_INTERVAL_MS);

  document.body.addEventListener("click", async (e) => {
    const mmdToggle = e.target.closest("[data-mermaid-toggle]");
    if (mmdToggle) {
      e.preventDefault();
      const block = mmdToggle.closest(".md-mermaid-block");
      if (block) {
        const stage = block.querySelector(".mermaid-stage");
        const srcEl = block.querySelector(".mermaid-src");
        const showSrc = block.dataset.mermaidShowSrc !== "1";
        block.dataset.mermaidShowSrc = showSrc ? "1" : "0";
        stage?.classList.toggle("hidden", showSrc);
        srcEl?.classList.toggle("hidden", !showSrc);
        mmdToggle.textContent = showSrc ? "图表" : "源码";
      }
      return;
    }
    const mmdZoom = e.target.closest("[data-mermaid-zoom]");
    if (mmdZoom) {
      e.preventDefault();
      const block = mmdZoom.closest(".md-mermaid-block");
      const svg = block?.querySelector(".mermaid-stage svg");
      if (svg) openMediaLightboxFromSvg(svg, "Mermaid 图表");
      return;
    }
    const retryBtn = e.target.closest("[data-img-retry]");
    if (retryBtn) {
      e.preventDefault();
      e.stopPropagation();
      const fig = retryBtn.closest(".md-figure, .msg-media-card, .md-inline-figure");
      const img = fig?.querySelector("img");
      if (fig && img) {
        fig.classList.remove("is-error");
        fig.querySelector(".md-img-fallback, .md-inline-img-err")?.classList.add("hidden");
        img.classList.remove("hidden");
        const baseSrc = fig.dataset.lightboxSrc || img.getAttribute("src") || "";
        if (baseSrc && !baseSrc.startsWith("data:")) {
          const sep = baseSrc.includes("?") ? "&" : "?";
          img.src = baseSrc + sep + "_r=" + Date.now();
        }
      }
      return;
    }
    const pathPill = e.target.closest("[data-copy-path]");
    if (pathPill) {
      e.stopPropagation();
      const p = pathPill.dataset.copyPath;
      if (p) {
        await copyTextToClipboard(p);
        toast("已复制本地路径：" + p);
      }
      return;
    }
    const clampBtn = e.target.closest("[data-toggle-user-clamp]");
    if (clampBtn) {
      e.preventDefault();
      const clampId = clampBtn.getAttribute("data-toggle-user-clamp") || "";
      const wrap = clampBtn.closest(".user-clamp-wrap");
      const metaText = clampBtn.getAttribute("data-clamp-meta") || "长消息";
      if (wrap) {
        const nowClamped = wrap.classList.toggle("is-clamped");
        if (nowClamped) {
          expandedUserClampIds.delete(clampId);
          clampBtn.textContent = "展开全文（" + metaText + "）▾";
        } else {
          if (clampId) expandedUserClampIds.add(clampId);
          clampBtn.textContent = "收起长消息 ▴";
        }
      }
      return;
    }
    const lbTrigger = e.target.closest("[data-lightbox-src]");
    if (lbTrigger && !e.target.closest("a, button") && !lbTrigger.classList.contains("is-error")) {
      e.preventDefault();
      openMediaLightboxFromElement(lbTrigger);
      return;
    }
    const copyBtn = e.target.closest("[data-copy], .code-copy-btn");
    if (copyBtn) {
      const origLabel = copyBtn.classList.contains("msg-copy-btn")
        ? "复制全文"
        : copyBtn.classList.contains("math-copy-btn")
        ? "LaTeX"
        : "复制";
      let rawToCopy = "";
      if (copyBtn.dataset.copy) {
        try {
          rawToCopy = decodeURIComponent(copyBtn.dataset.copy);
        } catch {
          rawToCopy = copyBtn.dataset.copy;
        }
      } else {
        rawToCopy = copyBtn.closest(".code-block")?.querySelector("pre code, pre")?.textContent || "";
      }
      if (!rawToCopy) return;
      await copyTextToClipboard(rawToCopy);
      copyBtn.textContent = "✓ 已复制";
      if (copyBtn.classList.contains("msg-copy-btn")) {
        toast("已复制完整回复");
      } else if (copyBtn.classList.contains("math-copy-btn")) {
        toast("已复制 LaTeX 公式");
      } else {
        toast("已复制代码块");
      }
      setTimeout(() => {
        copyBtn.textContent = origLabel;
      }, 1500);
    }
  });

  document.body.addEventListener("keydown", async (e) => {
    const lbEl = $("mediaLightbox");
    if (lbEl && !lbEl.classList.contains("hidden")) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMediaLightbox();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepMediaLightbox(-1);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        stepMediaLightbox(1);
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        toggleMediaLightboxZoom();
        return;
      }
    }
    if (e.key !== "Enter" && e.key !== " ") return;
    const pathPill = e.target.closest("[data-copy-path]");
    if (pathPill) {
      e.preventDefault();
      const p = pathPill.dataset.copyPath;
      if (p) {
        await copyTextToClipboard(p);
        toast("已复制本地路径：" + p);
      }
      return;
    }
    const lbTrigger = e.target.closest("[data-lightbox-src]");
    if (lbTrigger && !lbTrigger.classList.contains("is-error")) {
      e.preventDefault();
      openMediaLightboxFromElement(lbTrigger);
    }
  });

  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!img || img.tagName !== "IMG") return;
      const fig = img.closest(".md-figure, .msg-media-card, .md-inline-figure");
      if (!fig) return;
      fig.classList.add("is-error");
      img.classList.add("hidden");
      fig.querySelector(".md-img-fallback, .md-inline-img-err")?.classList.remove("hidden");
    },
    true
  );
  bindMediaLightboxEvents();

  $("btnRefreshSubs")?.addEventListener("click", async () => {
    const res = await ensureSubscriptionsLoaded({ force: true, silent: false });
    if (res) toast("各端订阅额度已更新");
  });
  $("btnRefreshOverview").addEventListener("click", async () => {
    const btn = $("btnRefreshOverview");
    const generation = authGeneration;
    if (btn) btn.disabled = true;
    try {
      const overview = await api("/api/overview?fresh=1");
      if (generation !== authGeneration || !state.authenticated) return;
      state.overview = overview;
      const snapshot = overview.subscriptions;
      updateSubscriptions(snapshot);
      renderProbeBadges();
      renderRuntimeView();
      toast(Array.isArray(snapshot?.items) && !snapshot.cached && !snapshot.placeholder
        ? "运行状态与订阅额度已刷新" : "运行状态已刷新，未取得新的额度快照");
    } catch (err) {
      if (err.message !== "AUTH_REQUIRED") toast("刷新状态失败：" + err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $("cronSearchInput").addEventListener("input", renderRuntimeView);

  $("btnShowLanQr")?.addEventListener("click", async () => {
    if (state.lanQrOpen) {
      state.lanQrOpen = false;
      renderLanNodesSection();
      return;
    }
    try {
      state.lanQrData = await api("/api/discovery/qr");
      state.lanQrOpen = true;
      renderLanNodesSection();
    } catch (err) {
      toast("获取扫码地址失败：" + err.message);
    }
  });

  $("btnRefreshDiscovery")?.addEventListener("click", async () => {
    const btn = $("btnRefreshDiscovery");
    if (btn) btn.disabled = true;
    try {
      const snap = await api("/api/discovery/refresh", { method: "POST", body: "{}" });
      if (snap && typeof snap === "object") state.discovery = snap;
      await refreshBootstrapSilent();
      renderRuntimeView();
      toast("局域网节点与远程连接已刷新");
    } catch (err) {
      toast("刷新发现失败：" + err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("lanConnectForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const urlInput = $("lanNodeUrl");
    const nameInput = $("lanNodeName");
    const tokenInput = $("lanNodeToken");
    const submitBtn = $("btnConnectLanNode");
    const rawUrl = (urlInput?.value || "").trim();
    if (!rawUrl) return;
    const payload = {
      url: rawUrl,
      name: (nameInput?.value || "").trim() || undefined,
      token: (tokenInput?.value || "").trim() || undefined,
    };
    if (submitBtn) submitBtn.disabled = true;
    try {
      try {
        await api("/api/discovery/nodes/manual", {
          method: "POST",
          body: JSON.stringify(payload),
        });
      } catch (err) {
        if (String(err.message || "").includes("404")) {
          await api("/api/nodes", {
            method: "POST",
            body: JSON.stringify(payload),
          });
        } else {
          throw err;
        }
      }
      if (urlInput) urlInput.value = "";
      if (nameInput) nameInput.value = "";
      if (tokenInput) tokenInput.value = "";
      await refreshDiscoverySilent({ fresh: true });
      await refreshBootstrapSilent();
      renderRuntimeView();
      toast("已配对并连接远程节点");
    } catch (err) {
      toast("连接远程节点失败：" + err.message);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $("lanNodesSection")?.addEventListener("click", async (e) => {
    const copyChip = e.target.closest("[data-copy-lan-url]");
    if (copyChip) {
      const urlText = copyChip.dataset.copyLanUrl || "";
      if (urlText) {
        await copyTextToClipboard(urlText);
        toast("已复制节点地址：" + urlText);
      }
      return;
    }
    const connectBtn = e.target.closest("[data-connect-host]");
    if (connectBtn) {
      connectBtn.disabled = true;
      try {
        await api("/api/discovery/nodes/connect", {
          method: "POST",
          body: JSON.stringify({
            host: connectBtn.dataset.connectHost,
            port: Number(connectBtn.dataset.connectPort) || 18788,
            name: connectBtn.dataset.connectName || undefined,
          }),
        });
        await refreshDiscoverySilent({ fresh: true });
        await refreshBootstrapSilent();
        renderRuntimeView();
        toast("已连接发现的局域网节点");
      } catch (err) {
        toast("连接节点失败：" + err.message);
        connectBtn.disabled = false;
      }
      return;
    }
    const disconnectBtn = e.target.closest("[data-disconnect-node]");
    if (disconnectBtn) {
      const nodeId = disconnectBtn.dataset.disconnectNode;
      if (!nodeId) return;
      disconnectBtn.disabled = true;
      try {
        try {
          await api("/api/discovery/nodes/" + encodeURIComponent(nodeId), { method: "DELETE" });
        } catch (err) {
          if (String(err.message || "").includes("404")) {
            await api("/api/nodes/" + encodeURIComponent(nodeId), { method: "DELETE" });
          } else {
            throw err;
          }
        }
        await refreshDiscoverySilent({ fresh: true });
        await refreshBootstrapSilent();
        renderRuntimeView();
        toast("已断开并移除远程节点");
      } catch (err) {
        toast("断开节点失败：" + err.message);
        disconnectBtn.disabled = false;
      }
    }
  });

  $("skillStatusFilter").addEventListener("change", renderSkillsView);
  $("skillSearchInput").addEventListener("input", renderSkillsView);
  $("skillsGrid").addEventListener("click", (e) => {
    const card = e.target.closest("[data-skill-folder]");
    if (card) openSkillModal(card.dataset.skillFolder);
  });
  $("btnCloseSkillModal").addEventListener("click", () => $("skillModal").classList.add("hidden"));
  $("skillModal")?.addEventListener("click", (e) => {
    if (e.target === $("skillModal")) $("skillModal").classList.add("hidden");
  });
  $("skillModalActions").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-link-folder]");
    if (!btn) return;
    btn.disabled = true;
    try {
      await api("/api/skills/" + encodeURIComponent(btn.dataset.linkFolder) + "/link", {
        method: "POST",
        body: JSON.stringify({ targetRoot: btn.dataset.linkRoot }),
      });
      toast("技能软链挂载成功");
      state.skillsData = await api("/api/skills");
      renderSkillsView();
      await openSkillModal(btn.dataset.linkFolder);
    } catch (err) {
      toast("挂载被拦截：" + err.message);
      btn.disabled = false;
    }
  });

  initMemoryConsole({
    api,
    renderMarkdown,
    hydrateMermaidBlocks,
    toast,
    esc,
    isOpen: () => state.activeView === "kb",
  });
  initUnifiedAssistant({
    api,
    renderMarkdown,
    hydrateMermaidBlocks,
    copyTextToClipboard,
    toast,
    getHttpsOrigin: () => configuredHttpsOrigin,
    upgradeToHttpsForVoice: ({ textarea } = {}) => upgradeToHttpsForVoice({ textarea, composerTarget: "assistant" }),
    openSession: (h, id) => openSession(h, id),
    switchToView: (v, opts) => switchToView(v, opts),
    syncHashRoute: syncAssistantHashRoute,
    composerAssist,
    getCapabilities: () => state.capabilities || {},
    getLiveSession: (harness, id) =>
      (state.sessions || []).find((s) => s.harness === harness && String(s.id) === String(id)) || null,
  });
  bindInteractionEvents();

  $("authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("authError").textContent = "";
    try {
      const login = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          username: $("authUsername").value.trim(),
          password: $("authPassword").value,
        }),
      });
      $("authPassword").value = "";
      restoreAuthenticatedPage(login.username || $("authUsername").value.trim());
      void loadAuthenticatedSections();
    } catch (err) {
      $("authError").textContent = err.message;
    }
  });
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.__harnessHubRenderMarkdown = renderMarkdown;
  window.__harnessHubToPlainSummary = toPlainSummary;
  window.__hhEnhanceSelects = enhanceSelects;
  window.__hhCloseOptionPicker = closeOptionPicker;
  window.__hhGetActivePickerSelect = () => activePickerSelect;

  (function boot() {
    const root = document.documentElement;
    const touchInput = window.matchMedia?.("(any-pointer: coarse)").matches || navigator.maxTouchPoints > 0;
    const standaloneIPad = detectPlatformKind(window) === "ipad" && isStandalonePwa(window);
    let restingViewport = null;
    let keyboardOpen = false;
    let touchedEditor = null;
    let sawKeyboardResize = false;
    let updateCheckInFlight = false;

    const isEditableTarget = (el) => {
      if (!el || el.readOnly || el.disabled || el.classList.contains("op-search")) return false;
      if (el.isContentEditable) return true;
      const tag = el.tagName;
      if (tag === "TEXTAREA") return true;
      if (tag === "INPUT") {
        const t = String(el.type || "text").toLowerCase();
        return !["checkbox", "radio", "button", "submit", "reset", "file", "hidden", "range", "color"].includes(t);
      }
      return false;
    };

    const isMainComposer = (el) => ["followupInput", "astComposerInput", "inputPrompt"].includes(el?.id);

    const ensureFocusedInputVisible = (el) => {
      if (!el || document.activeElement !== el) return;
      if (el.id === "followupInput" || el.id === "astComposerInput") {
        return;
      }
      const hero = $("heroStage");
      if (hero && hero.contains(el)) {
        const elRect = el.getBoundingClientRect();
        const heroRect = hero.getBoundingClientRect();
        if (elRect.bottom > heroRect.bottom - 12 || elRect.top < heroRect.top + 8) {
          const targetTop = hero.scrollTop + (elRect.top - heroRect.top) - Math.max(12, (heroRect.height - elRect.height) / 3);
          hero.scrollTop = Math.max(0, targetTop);
        }
      } else if (typeof el.scrollIntoView === "function") {
        try {
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
        } catch {}
      }
    };

    let lastWrittenAppH = "";
    let lastWrittenVvTop = "";
    const syncViewportHeight = () => {
      const vv = window.visualViewport;
      const layoutHeight = window.innerHeight;
      const width = window.innerWidth;
      const zoomed = Math.abs((vv?.scale || 1) - 1) > 0.02;
      const measuredHeight = zoomed ? layoutHeight : (vv?.height || layoutHeight);
      const active = document.activeElement;
      const editing = isEditableTarget(active);
      const sameWidth = restingViewport && Math.abs(width - restingViewport.width) < 60;
      const layoutOcclusion = layoutHeight - measuredHeight;
      // Safari only resizes the visual viewport. Some touch browsers also
      // resize their layout viewport, so compare with the last unoccluded height.
      const touchResize = touchInput && sameWidth && restingViewport.height - measuredHeight > 95;
      keyboardOpen = !zoomed && (editing || keyboardOpen) && (layoutOcclusion > 95 || touchResize);
      if (keyboardOpen && touchedEditor === active) sawKeyboardResize = true;
      // A Home Screen app can leave both viewport heights unchanged when its
      // keyboard covers the editor. Reserve room only after a touch on a composer.
      const fallback = standaloneIPad && width > layoutHeight && !zoomed && !keyboardOpen &&
        editing && touchedEditor === active && !sawKeyboardResize;
      const height = fallback ? Math.min(285, Math.round(layoutHeight * 0.34)) : measuredHeight;
      if (!zoomed && !keyboardOpen && layoutOcclusion <= 95 && (!editing || !sameWidth || measuredHeight > restingViewport.height)) {
        restingViewport = { width, height: measuredHeight };
      }

      const nextAppH = Math.round(height) + "px";
      if (height > 0 && nextAppH !== lastWrittenAppH) {
        lastWrittenAppH = nextAppH;
        root.style.setProperty("--app-h", nextAppH);
      }
      const visualOffset = Math.max(0, vv?.offsetTop || 0);
      const pageOffset = Math.max(0, vv?.pageTop || 0, (window.scrollY || 0) + visualOffset);
      const top = keyboardOpen || fallback ? Math.round(standaloneIPad ? pageOffset : visualOffset) : 0;
      const nextVvTop = top + "px";
      if (nextVvTop !== lastWrittenVvTop) {
        lastWrittenVvTop = nextVvTop;
        root.style.setProperty("--vv-top", nextVvTop);
      }
      root.classList.toggle("kbd-open", keyboardOpen || fallback);
      root.classList.toggle("kbd-standalone-fallback", fallback);
      root.classList.toggle("kbd-hero", Boolean((keyboardOpen || fallback) && editing && $("launchForm")?.contains(active)));
      if ((keyboardOpen || fallback) && editing) ensureFocusedInputVisible(active);
    };
    let vvSyncRaf = 0;
    const scheduleSyncViewportHeight = () => {
      if (vvSyncRaf) return;
      vvSyncRaf = requestAnimationFrame(() => {
        vvSyncRaf = 0;
        syncViewportHeight();
      });
    };

    document.addEventListener("focusin", (ev) => {
      if (!isEditableTarget(ev.target)) return;
      if (window.innerWidth <= 680 && !ev.target.classList.contains("chat-title-input")) setChatHeaderExpanded(false);
      scheduleSyncViewportHeight();
      // Safari can finish its focus animation after the first resize event.
      setTimeout(scheduleSyncViewportHeight, 350);
    });
    if (standaloneIPad) {
      document.addEventListener("pointerdown", ({ target, pointerType }) => {
        if (pointerType !== "touch" || !isMainComposer(target)) return;
        touchedEditor = target;
        sawKeyboardResize = false;
        scheduleSyncViewportHeight();
      }, { passive: true });
    }
    document.addEventListener("focusout", ({ target }) => {
      if (touchedEditor === target) touchedEditor = null;
      scheduleSyncViewportHeight();
    });

    const taMeasureCache = typeof WeakMap === "function" ? new WeakMap() : null;
    let followupGrowRaf = 0;
    const applyTextareaGrowNow = (ta, maxPx) => {
      if (!ta?.style) return;
      const minPx = window.innerWidth <= 680 ? 28 : 44;
      const val = String(ta.value || "");
      const prev = taMeasureCache?.get(ta) || { len: 0, newlines: 0, width: 0, maxPx: 0, heightPx: 0 };
      if (!val.trim()) {
        taMeasureCache?.set(ta, { len: 0, newlines: 0, width: prev.width || ta.clientWidth || 0, maxPx, heightPx: minPx });
        if (ta.style.height !== "") ta.style.height = "";
        return;
      }
      let newlines = 0;
      for (let i = 0; i < val.length; i++) {
        if (val.charCodeAt(i) === 10) newlines += 1;
      }
      const width = prev.width || ta.clientWidth || 300;
      const approxCols = Math.max(10, Math.floor((width - 20) / 16));
      const shrinking = val.length < prev.len;
      const atMinAndShrinking = shrinking && newlines === 0 && prev.heightPx <= minPx && prev.heightPx > 0;
      const atMaxAndGrowing = !shrinking && newlines >= prev.newlines && prev.heightPx >= maxPx && maxPx === prev.maxPx;
      if (
        atMinAndShrinking ||
        atMaxAndGrowing ||
        (prev.heightPx > 0 && !shrinking && newlines === prev.newlines && maxPx === prev.maxPx && Math.ceil(val.length / approxCols) <= Math.ceil(prev.len / approxCols))
      ) {
        taMeasureCache?.set(ta, { len: val.length, newlines, width, maxPx, heightPx: prev.heightPx });
        return;
      }
      ta.style.height = "auto";
      const nextPx = Math.min(maxPx, Math.max(minPx, Number(ta.scrollHeight) || minPx));
      taMeasureCache?.set(ta, { len: val.length, newlines, width: ta.clientWidth || width, maxPx, heightPx: nextPx });
      const next = nextPx + "px";
      if (ta.style.height !== next) ta.style.height = next;
    };
    const autoGrowTextarea = (ta, maxPx) => {
      if (!ta || followupGrowRaf) return;
      followupGrowRaf = requestAnimationFrame(() => {
        followupGrowRaf = 0;
        applyTextareaGrowNow(ta, maxPx);
      });
    };
    $("followupInput")?.addEventListener("input", (e) => {
      if (e?.isComposing) return;
      autoGrowTextarea(e.target, window.innerWidth <= 680 ? 88 : 130);
    });
    $("followupInput")?.addEventListener("compositionend", (e) => {
      autoGrowTextarea(e.target, window.innerWidth <= 680 ? 88 : 130);
    });

    syncViewportHeight();
    window.addEventListener("resize", scheduleSyncViewportHeight);
    window.addEventListener("orientationchange", () => {
      restingViewport = null;
      scheduleSyncViewportHeight();
      setTimeout(scheduleSyncViewportHeight, 350);
    });
    window.visualViewport?.addEventListener("resize", scheduleSyncViewportHeight);
    window.visualViewport?.addEventListener("scroll", scheduleSyncViewportHeight);
    if (standaloneIPad) {
      window.addEventListener("scroll", scheduleSyncViewportHeight, { passive: true });
      window.addEventListener("pageshow", scheduleSyncViewportHeight);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") scheduleSyncViewportHeight();
        else touchedEditor = null;
      });
    }
    syncStandaloneRootAttributes();
    mountTopbarHeightObserver();
    mountEdgeSwipeDrawer({
      getActiveView: () => state.activeView,
      isDrawerOpen: (view) =>
        view === "assistant" ? isAssistantDrawerOpen() : Boolean($("sessionRail")?.classList.contains("is-open")),
      setDrawerOpen: (view, open) => {
        if (view === "assistant") {
          toggleAssistantDrawer(open);
        } else {
          $("sessionRail")?.classList.toggle("is-open", Boolean(open));
          $("drawerBackdrop")?.classList.toggle("is-open", Boolean(open));
        }
      },
      isBlocked: () =>
        Boolean(
          activePickerSelect ||
            !$("optionPickerBackdrop")?.classList.contains("hidden") ||
            crossHarnessCtrl?.isOpen?.() ||
            diffDrawer?.isOpen?.() ||
            quickCommandsCtrl?.isOpen?.() ||
            !$("skillModal")?.classList.contains("hidden")
        ),
    });
    mountAppLifecycle({
      onForegroundWake: () => {
        if (!state.authenticated) return;
        if (!state.es || state.es.readyState !== EventSource.OPEN) connectSSE();
        void refreshBootstrapSilent();
        if (standaloneIPad && !updateCheckInFlight && !isEditableTarget(document.activeElement)) {
          updateCheckInFlight = true;
          void readStandaloneAssetUpdate(import.meta.url).then((available) => {
            if (available && document.visibilityState === "visible" && !isEditableTarget(document.activeElement)) {
              window.location.reload();
            }
          }).finally(() => { updateCheckInFlight = false; });
        }
        if (state.activeView === "assistant") {
          void ensureAssistantLoaded({ force: false, probe: false });
        }
      },
    });
    registerPwaServiceWorker();

    try {
      for (const oldKey of LEGACY_CACHE_KEYS) localStorage.removeItem(oldKey);
    } catch {}

    bindEvents();
    setSelectedHarness("codex");
    void verifyAndLoadPage();
  })();
}

export {
  renderMarkdown,
  toPlainSummary,
  stripRawProtocolNoise,
  extractMuseUrl,
  shouldApplySubscriptionSnapshot,
  updateAntigravityModelOptions,
};
