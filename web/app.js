// Harness Hub Main Web UI Orchestrator.
// Zero-dependency ESM: responsive across iPhone, iPad, and Desktop with SSE live streaming,
// dynamic auto-discovery, direct LAN nodes, Unified Memory console, and Cmd/Ctrl+K palette.

import {
  applyDefaultLang,
  applyI18nToDom,
  formatRelativeTime,
  getLang,
  onLangChange,
  pickLocalized,
  t,
  toggleLang
} from "./i18n.js";
import {
  bindCodeCopyHandlers,
  bindRichMediaHandlers,
  copyTextToClipboard,
  escapeHtml,
  hydrateMermaidBlocks,
  rehydrateMermaidForTheme,
  renderMarkdown,
  renderMessageImagesHtml,
  renderUserMessageContent,
  sanitizeUrl,
  shortenHomePath,
  stripRawProtocolNoise
} from "./rich-render.js";
import {
  renderHarnessFilterPills,
  renderSessionRailList
} from "./session-groups.js";
import { createComposerAssistController } from "./composer-assist.js";
import { bindComposerEnter } from "./composer-enter.js";
import { mountComposerImages } from "./composer-images.js";
import { createDiffDrawerController } from "./diff-drawer.js";
import { createDiscoveryViewController } from "./discovery-view.js";
import { createSkillsViewController } from "./skills-view.js";
import { createMemoryViewController } from "./memory-view.js";
import { createAssistantViewController } from "./assistant-view.js";
import { formatModelEffort, getModelEffortOptions } from "./model-effort.js";
import {
  createAttentionController,
  createFollowupQueueController,
  createPromptHistoryController,
  createPromptJumpRailController,
  formatHashRoute,
  parseHashRoute,
  renderLiveProgressStrip,
  renderPlanProgressStrip,
  sessionKeyOf
} from "./orca-ux.js";
import {
  openCrossHarnessSheet,
  renderEnhancedLineageStrip
} from "./cross-harness-sheet.js";
import {
  formatPolicyModeLabel,
  resolveAssistOptionApplication,
  resolveAssistPickerTarget
} from "./session-policy.js";

const THEME_KEY = "harness_hub_theme";
const GROUP_MODE_KEY = "harness_hub_group_mode";
const SENSITIVE_STORAGE_KEYS = [
  "harness_hub_drafts_v1",
  "harness_hub_unread_v1",
  "harness_hub_active_session_v1",
  "harness_hub_swr_v1",
  "harness_hub_followup_queue_v1",
  "harness_hub_prompt_history_v1"
];

let sseClientId = "web_" + Math.random().toString(36).slice(2, 10);

const state = {
  auth: { authenticated: true, authRequired: false, lanMode: false, mode: "hub", username: "" },
  view: "workspace",
  host: {},
  discovery: null,
  usageSummary: null,
  resources: null,
  cron: null,
  harnessConfigs: null,
  adapters: [],
  models: {},
  modelScores: null,
  openClawAgents: [],
  sessions: [],
  groups: [],
  quickCommands: [],
  pendingInteractions: [],
  workspaces: [],
  links: [],

  railSearch: "",
  railHarnessFilter: "all",
  railGroupMode: readStorage(GROUP_MODE_KEY, "harness"),
  railFoldAll: false,
  drawerOpen: false,
  activityPopoverOpen: false,
  unseenScrollCount: 0,

  selectedLaunchHarness: "",
  activeSession: null,
  activeMessages: [],
  activeCanReply: true,
  activeRunId: null,
  activeTurnId: null,
  activeTerminalTurn: null,
  activeNativeTurnDetail: null,

  sseStatus: "connecting",
  lastEventSeq: 0
};

let eventSource = null;
let sseReconnectTimer = null;
let sseBackoffMs = 1000;
let bootstrapRefreshTimer = null;
let bootstrapRefreshInFlight = false;
let modalCleanup = null;
let launchImages = null;
let chatImages = null;
let chatSubmitInFlight = false;
let sessionSelection = 0;
let transcriptRevision = 0;
let focusedRefreshTimer;
let focusedRefreshInFlight = false;
let focusedRefreshAgain = false;
let reconcileFocusedRun = false;
let lastFocusKey = "";
let focusRequest = Promise.resolve();

function readStorage(key, fallback = "") {
  try {
    const val = localStorage.getItem(key);
    return val !== null ? val : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function loadDrafts() {
  try {
    return JSON.parse(localStorage.getItem("harness_hub_drafts_v1") || "{}") || {};
  } catch {
    return {};
  }
}

function saveDraft(key, text) {
  if (!key) return;
  const map = loadDrafts();
  if (text && text.trim()) {
    map[key] = text;
  } else {
    delete map[key];
  }
  writeStorage("harness_hub_drafts_v1", JSON.stringify(map));
}

function clearSensitiveLocalState() {
  launchImages?.clearAll();
  chatImages?.clearAll();
  lpSlashOverrides = {};
  chatSlashOverrides.clear();
  assistantView.clearComposerDrafts();
  followupQueue.clearImages();
  for (const key of SENSITIVE_STORAGE_KEYS) {
    try { localStorage.removeItem(key); } catch {}
  }
  state.sessions = [];
  state.usageSummary = null;
  state.resources = null;
  state.cron = null;
  state.harnessConfigs = null;
  state.modelScores = null;
  state.openClawAgents = [];
  state.activeSession = null;
  state.activeMessages = [];
  state.activeRunId = null;
  state.activeTurnId = null;
  state.activeTerminalTurn = null;
  state.activeNativeTurnDetail = null;
  state.lastEventSeq = 0;
  state.pendingInteractions = [];
  state.links = [];
}

function $(id) {
  return document.getElementById(id);
}

function showToast(message, tone = "info") {
  const stack = $("toastStack");
  if (!stack || !message) return;
  const el = document.createElement("div");
  el.className = "toast" + (tone === "error" ? " is-error" : "");
  el.textContent = String(message);
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3400);
}

async function apiFetch(url, options = {}) {
  const headers = {
    "X-Requested-With": "HarnessHub",
    ...(options.headers || {})
  };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers
  });

  if (resp.status === 401) {
    state.auth.authenticated = false;
    state.auth.authRequired = true;
    stopSse();
    showAuthOverlay(true);
    throw new Error(t("auth.error"));
  }

  const contentType = resp.headers.get("content-type") || "";
  const data = contentType.includes("application/json")
    ? await resp.json().catch(() => ({}))
    : await resp.text().catch(() => "");

  if (!resp.ok) {
    const errMsg = (data && typeof data === "object" && (data.error || data.message)) || ("HTTP " + resp.status);
    throw Object.assign(new Error(errMsg), { code: data?.code, activeTurnId: data?.activeTurnId });
  }
  return data;
}

/* Theme & Language */
function applyTheme(theme) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  writeStorage(THEME_KEY, next);
  const meta = $("metaThemeColor");
  if (meta) meta.setAttribute("content", next === "light" ? "#f6f8fc" : "#0b0f17");
  const icon = $("themeIcon");
  if (icon) icon.textContent = next === "light" ? "☾" : "☀";
  if (typeof document !== "undefined") {
    rehydrateMermaidForTheme(document);
  }
}

function initTheme() {
  const saved = readStorage(THEME_KEY, "");
  if (saved === "light" || saved === "dark") {
    applyTheme(saved);
    return;
  }
  const prefersLight = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
  applyTheme(prefersLight ? "light" : "dark");
}

function updateLangButton() {
  const label = getLang() === "en" ? "中文" : "EN";
  const topBtn = $("btnLangToggle");
  if (topBtn) topBtn.textContent = label;
  const authBtn = $("btnAuthLangToggle");
  if (authBtn) authBtn.textContent = label;
}

/* Modal / Bottom Sheet Controller */
function openModal({ title = "", subtitle = "", bodyHtml = "", onMount = null }) {
  const backdrop = $("modalBackdrop");
  const titleEl = $("modalTitle");
  const subEl = $("modalSubtitle");
  const bodyEl = $("modalBody");
  if (!backdrop || !titleEl || !bodyEl) return;

  if (typeof modalCleanup === "function") {
    try { modalCleanup(); } catch {}
    modalCleanup = null;
  }

  titleEl.textContent = title;
  if (subEl) {
    subEl.textContent = subtitle || "";
    subEl.hidden = !subtitle;
  }
  bodyEl.innerHTML = bodyHtml;
  backdrop.hidden = false;
  bindRichMediaHandlers(bodyEl);

  if (typeof onMount === "function") {
    const cleanup = onMount(bodyEl);
    if (typeof cleanup === "function") modalCleanup = cleanup;
  }
}

function closeModal() {
  const backdrop = $("modalBackdrop");
  if (backdrop) backdrop.hidden = true;
  if (typeof modalCleanup === "function") {
    try { modalCleanup(); } catch {}
    modalCleanup = null;
  }
}

/* Fullscreen Media Lightbox (Images + Mermaid SVG) */
const lightboxState = {
  open: false,
  mode: "image",
  items: [],
  index: 0,
  zoomed: false,
  svgMarkup: "",
  downloadName: "mermaid-diagram.svg"
};

function renderLightbox() {
  const el = $("mediaLightbox");
  if (!el) return;
  el.hidden = !lightboxState.open;
  if (!lightboxState.open) return;

  const counterEl = $("mlbCounter");
  const captionEl = $("mlbCaption");
  const imgEl = $("mlbImg");
  const svgStageEl = $("mlbSvgStage");
  const prevBtn = $("mlbPrevBtn");
  const nextBtn = $("mlbNextBtn");
  const zoomBtn = $("mlbZoomBtn");
  const copyPathBtn = $("mlbCopyPathBtn");
  const openRawBtn = $("mlbOpenRawBtn");
  const downloadSvgBtn = $("mlbDownloadSvgBtn");
  const viewportEl = $("mlbViewport");

  if (viewportEl) viewportEl.classList.toggle("is-zoomed", lightboxState.zoomed);
  if (zoomBtn) zoomBtn.textContent = lightboxState.zoomed ? t("lightbox.zoomOut") : t("lightbox.zoom");

  if (lightboxState.mode === "mermaid") {
    if (counterEl) counterEl.textContent = "Mermaid";
    if (captionEl) captionEl.textContent = lightboxState.downloadName || "Mermaid Diagram";
    if (imgEl) {
      imgEl.hidden = true;
      imgEl.removeAttribute("src");
    }
    if (svgStageEl) {
      svgStageEl.hidden = false;
      svgStageEl.innerHTML = lightboxState.svgMarkup || "";
    }
    if (prevBtn) prevBtn.hidden = true;
    if (nextBtn) nextBtn.hidden = true;
    if (copyPathBtn) copyPathBtn.hidden = true;
    if (openRawBtn) openRawBtn.hidden = true;
    if (downloadSvgBtn) downloadSvgBtn.hidden = !lightboxState.svgMarkup;
    return;
  }

  const total = lightboxState.items.length;
  const item = lightboxState.items[lightboxState.index] || null;
  if (!item) {
    closeMediaLightbox();
    return;
  }
  if (counterEl) counterEl.textContent = total > 1 ? (lightboxState.index + 1) + " / " + total : "";
  if (captionEl) captionEl.textContent = item.alt || item.source || "";
  if (svgStageEl) {
    svgStageEl.hidden = true;
    svgStageEl.innerHTML = "";
  }
  if (imgEl) {
    imgEl.hidden = false;
    imgEl.src = item.src;
    imgEl.alt = item.alt || "";
  }
  if (prevBtn) prevBtn.hidden = total <= 1;
  if (nextBtn) nextBtn.hidden = total <= 1;
  if (copyPathBtn) {
    copyPathBtn.hidden = !item.source;
    copyPathBtn.dataset.path = item.source || "";
  }
  if (openRawBtn) {
    const safeHref = sanitizeUrl(item.src, { allowImageData: true });
    openRawBtn.hidden = !safeHref;
    if (safeHref) openRawBtn.href = safeHref;
  }
  if (downloadSvgBtn) downloadSvgBtn.hidden = true;
}

function openImageLightbox(clickedEl) {
  if (!clickedEl) return;
  const scope = clickedEl.closest("#chatMessages, #viewAssistant, #viewMemory, #viewSkills, #modalBody") || document;
  const nodes = Array.from(scope.querySelectorAll("[data-lightbox-src]")).filter((n) => !n.classList.contains("is-error"));
  const items = [];
  let activeIdx = 0;
  for (const node of nodes) {
    const src = node.getAttribute("data-lightbox-src") || "";
    if (!src) continue;
    const entry = {
      src,
      alt: node.getAttribute("data-lightbox-alt") || "",
      source: node.getAttribute("data-lightbox-source") || ""
    };
    if (node === clickedEl) activeIdx = items.length;
    items.push(entry);
  }
  if (!items.length) {
    const fallbackSrc = clickedEl.getAttribute("data-lightbox-src") || "";
    if (!fallbackSrc) return;
    items.push({
      src: fallbackSrc,
      alt: clickedEl.getAttribute("data-lightbox-alt") || "",
      source: clickedEl.getAttribute("data-lightbox-source") || ""
    });
  }
  lightboxState.open = true;
  lightboxState.mode = "image";
  lightboxState.items = items;
  lightboxState.index = activeIdx;
  lightboxState.zoomed = false;
  lightboxState.svgMarkup = "";
  renderLightbox();
}

function openMermaidLightbox(blockEl) {
  if (!blockEl) return;
  const svgEl = blockEl.querySelector(".mermaid-stage svg");
  if (!svgEl) return;
  lightboxState.open = true;
  lightboxState.mode = "mermaid";
  lightboxState.items = [];
  lightboxState.index = 0;
  lightboxState.zoomed = false;
  lightboxState.svgMarkup = svgEl.outerHTML || "";
  lightboxState.downloadName = blockEl.getAttribute("data-lightbox-download") || "mermaid-diagram.svg";
  renderLightbox();
}

function closeMediaLightbox() {
  lightboxState.open = false;
  lightboxState.zoomed = false;
  renderLightbox();
}

function stepMediaLightbox(delta) {
  if (!lightboxState.open || lightboxState.mode !== "image" || lightboxState.items.length <= 1) return;
  const len = lightboxState.items.length;
  lightboxState.index = (lightboxState.index + delta + len) % len;
  lightboxState.zoomed = false;
  renderLightbox();
}

function downloadActiveLightboxSvg() {
  if (!lightboxState.svgMarkup || typeof Blob === "undefined") return;
  const blob = new Blob([lightboxState.svgMarkup], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = lightboxState.downloadName || "mermaid-diagram.svg";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* Activity Bell Popover */
function setActivityPopoverOpen(open) {
  state.activityPopoverOpen = Boolean(open);
  const pop = $("activityPopover");
  const btn = $("btnActivityPopover");
  if (pop) pop.hidden = !state.activityPopoverOpen;
  if (btn) btn.setAttribute("aria-expanded", state.activityPopoverOpen ? "true" : "false");
  if (state.activityPopoverOpen) {
    attentionCtrl.renderPopover(pop, $("activityBadge"));
  }
}

function syncAttentionUi() {
  attentionCtrl.observeSessions(state.sessions, { pendingInteractions: state.pendingInteractions });
  attentionCtrl.renderPopover(
    state.activityPopoverOpen ? $("activityPopover") : null,
    $("activityBadge")
  );
}

/* Accessible Drawer & Edge-Swipe Gestures */
function setDrawerOpen(open) {
  state.drawerOpen = Boolean(open);
  const rail = $("sessionRail");
  const backdrop = $("railBackdrop");
  const toggleBtn = $("btnToggleDrawer");
  if (rail) rail.classList.toggle("is-open", state.drawerOpen);
  if (backdrop) backdrop.classList.toggle("is-open", state.drawerOpen);
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", state.drawerOpen ? "true" : "false");
}

function initEdgeSwipeDrawer() {
  let startX = 0;
  let startY = 0;
  let tracking = false;

  window.addEventListener(
    "touchstart",
    (e) => {
      if (window.innerWidth > 1024 || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!state.drawerOpen && touch.clientX <= 26) {
        startX = touch.clientX;
        startY = touch.clientY;
        tracking = true;
      } else if (state.drawerOpen) {
        startX = touch.clientX;
        startY = touch.clientY;
        tracking = true;
      }
    },
    { passive: true }
  );

  window.addEventListener(
    "touchend",
    (e) => {
      if (!tracking || !e.changedTouches.length) return;
      tracking = false;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - startX;
      const dy = Math.abs(touch.clientY - startY);
      if (dy > 48) return;
      if (!state.drawerOpen && dx > 56) {
        setDrawerOpen(true);
      } else if (state.drawerOpen && dx < -56) {
        setDrawerOpen(false);
      }
    },
    { passive: true }
  );
}

/* visualViewport Soft-Keyboard Adaptation (Portrait Phone, Landscape Phone, AND Touch iPad <= 1024px) */
function isTouchCompactViewport() {
  const coarse = Boolean(window.matchMedia && window.matchMedia("(pointer: coarse), (hover: none)").matches);
  return (
    window.innerWidth <= 680 ||
    window.innerHeight <= 500 ||
    (coarse && window.innerWidth <= 1024)
  );
}

function syncVisualViewport() {
  const root = document.documentElement;
  const vv = window.visualViewport;
  const height = vv ? vv.height : window.innerHeight;
  const offsetTop = vv ? vv.offsetTop : 0;

  root.style.setProperty("--app-h", Math.round(height) + "px");
  root.style.setProperty("--vv-top", Math.round(offsetTop) + "px");

  const activeEl = document.activeElement;
  const isTextFocus =
    activeEl &&
    (activeEl.tagName === "TEXTAREA" ||
      (activeEl.tagName === "INPUT" && !["checkbox", "radio", "button", "submit"].includes(activeEl.type)));

  const heightDelta = window.innerHeight - height;
  const keyboardOpen = isTouchCompactViewport() && (heightDelta > 110 || (isTextFocus && height < 560));

  const wasOpen = root.classList.contains("kbd-open");
  root.classList.toggle("kbd-open", Boolean(keyboardOpen));

  if (keyboardOpen && !wasOpen && state.activeSession && state.view === "workspace") {
    requestAnimationFrame(() => scrollChatToBottom(true));
  }
}

function initVisualViewportAdaptation() {
  syncVisualViewport();
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncVisualViewport);
    window.visualViewport.addEventListener("scroll", syncVisualViewport);
  }
  window.addEventListener("resize", syncVisualViewport);
  window.addEventListener("orientationchange", () => setTimeout(syncVisualViewport, 120));
  document.addEventListener("focusin", () => setTimeout(syncVisualViewport, 60));
  document.addEventListener("focusout", () => setTimeout(syncVisualViewport, 100));
}

/* View Controllers */
const diffDrawer = createDiffDrawerController({
  drawerEl: $("diffDrawer"),
  backdropEl: $("diffBackdrop"),
  apiFetch,
  showToast,
  onSendNotes(promptText) {
    if (state.activeSession) {
      const input = $("chatInput");
      if (input) {
        input.value = (input.value ? input.value + "\n\n" : "") + promptText;
        autoGrowTextarea(input);
        input.focus();
      }
    } else {
      switchView("workspace");
      const input = $("lpPromptInput");
      if (input) {
        input.value = (input.value ? input.value + "\n\n" : "") + promptText;
        input.focus();
      }
    }
  },
  async onSendDirect(promptText) {
    const clean = String(promptText || "").trim();
    if (!clean) return;
    if (state.activeSession) {
      const s = state.activeSession;
      await sendMessage({
        harness: s.harness,
        sessionId: s.id,
        cwd: s.cwd || "",
        prompt: clean,
        ...readChatTurnControls(s),
      });
    } else if (state.selectedLaunchHarness) {
      switchView("workspace");
      await sendMessage({
        harness: state.selectedLaunchHarness,
        cwd: String($("lpCwdInput")?.value || "").trim(),
        prompt: clean,
        ...readLaunchTurnControls(),
        title: String($("lpTitleInput")?.value || "").trim()
      });
    }
  }
});

const discoveryView = createDiscoveryViewController({
  containerEl: $("viewDiscovery"),
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getSnapshot: () => state.discovery,
  setSnapshot(snap) {
    state.discovery = snap;
    if (snap?.host) state.host = snap.host;
  },
  getUsageSummary: () => state.usageSummary,
  getResources: () => state.resources,
  getCron: () => state.cron,
  getHarnessConfigs: () => state.harnessConfigs,
  onOverviewLoaded(ov) {
    if (!ov || typeof ov !== "object") return;
    if (ov.resources) state.resources = ov.resources;
    if (ov.cron) state.cron = ov.cron;
    if (ov.harnessConfigs) state.harnessConfigs = ov.harnessConfigs;
    updateNavHealthBadge();
  },
  onLaunchHarness(harnessId, fallbackId) {
    const target = state.adapters.find((a) => a.id === harnessId) || state.adapters.find((a) => a.id === fallbackId);
    if (target) {
      state.selectedLaunchHarness = target.id;
    }
    state.activeSession = null;
    switchView("workspace");
    renderLaunchpad();
    const promptEl = $("lpPromptInput");
    if (promptEl) promptEl.focus();
  },
  getActiveHandoffContext(appName) {
    return buildExternalHandoffContext(appName);
  },
  async onDiscoveryChanged() {
    try {
      const boot = await apiFetch("/api/bootstrap");
      applyBootstrap(boot);
    } catch {}
  }
});

const memoryView = createMemoryViewController({
  containerEl: $("viewMemory"),
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getAdapters: () => state.adapters,
  onOpenSkills: () => switchView("skills")
});

const skillsView = createSkillsViewController({
  containerEl: $("viewSkills"),
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getAdapters: () => state.adapters,
  getModels: () => state.models,
  getModelScores: () => state.modelScores,
  onLaunchModel(harnessId, modelId) {
    const target = state.adapters.find((a) => a.id === harnessId);
    if (target) {
      state.selectedLaunchHarness = target.id;
    } else if (harnessId) {
      state.selectedLaunchHarness = harnessId;
    }
    state.activeSession = null;
    switchView("workspace");
    if (window.innerWidth <= 1024) setDrawerOpen(false);
    const modelSelect = $("lpModelSelect");
    if (modelSelect && modelId) {
      populateModelSelect(modelSelect, state.selectedLaunchHarness, modelId);
      modelSelect.value = modelId;
      populateEffortSelect(false);
    }
    const promptEl = $("lpPromptInput");
    if (promptEl) promptEl.focus();
  }
});

const assistantView = createAssistantViewController({
  containerEl: $("viewAssistant"),
  apiFetch,
  showToast,
  getAdapters: () => state.adapters,
  getModels: () => state.models,
  getWorkspaces: () => state.workspaces,
  getLiveSession: (harness, sessionId) =>
    state.sessions.find((s) => s.harness === harness && s.id === sessionId) || null,
  onOpenSession: (harness, sessionId) => {
    selectSession(harness, sessionId);
  },
  onOpenDiscovery: () => switchView("discovery"),
  syncBrowserHash: (route) => syncBrowserHash(route)
});

/* Composer Autocomplete */
async function fetchAssistCatalog(harness, opts = {}) {
  const qs = new URLSearchParams({ harness: harness || "" });
  if (opts.isChat) qs.set("isChat", "1");
  if (opts.isRunning) qs.set("isRunning", "1");
  const res = await apiFetch("/api/assist/catalog?" + qs.toString());
  return Array.isArray(res?.commands) ? res.commands : [];
}

async function fetchAssistMentions(q, cwd, opts = {}) {
  const qs = new URLSearchParams({ q: q || "" });
  if (cwd) qs.set("cwd", cwd);
  if (opts.category && opts.category !== "all") qs.set("category", opts.category);
  if (opts.harness) qs.set("harness", opts.harness);
  const res = await apiFetch("/api/assist/mentions?" + qs.toString(), opts.signal ? { signal: opts.signal } : {});
  return Array.isArray(res?.items) ? res.items : [];
}

function handleAssistUiAction(actionName) {
  const name = String(actionName || "").trim().toLowerCase();
  if (name === "open_diff" || name === "diff") {
    diffDrawer.open(state.activeSession?.cwd || state.workspaces[0] || "");
    return;
  }
  if (name === "open_memory" || name === "memory") {
    switchView("memory");
    return;
  }
  if (name === "open_skills" || name === "skills") {
    switchView("skills");
    return;
  }
  if (name === "open_discovery" || name === "discovery") {
    switchView("discovery");
    return;
  }
  if (name === "open_handoff" || name === "handoff") {
    if (state.activeSession) openHandoffModal();
    else showToast(t("handoff.noTargets"), "error");
    return;
  }
  if (name === "interrupt" || name === "stop") {
    interruptActiveRun();
    return;
  }
  if (name === "new_session" || name === "new") {
    state.activeSession = null;
    switchView("workspace");
    $("lpPromptInput")?.focus();
    return;
  }
  if (name === "pin" && state.activeSession) {
    togglePinSession(state.activeSession.harness, state.activeSession.id);
    return;
  }
  if (name === "rename" && state.activeSession) {
    openRenameSessionModal(state.activeSession.harness, state.activeSession.id);
    return;
  }
  if (name === "group" && state.activeSession) {
    openAssignGroupModal(state.activeSession.harness, state.activeSession.id);
  }
}

let lpSlashOverrides = {};
const chatSlashOverrides = new Map();

function mergeComposerSlashOverrides(isChat, patch) {
  if (!patch || typeof patch !== "object") return;
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (!entries.length) return;
  if (!isChat) {
    lpSlashOverrides = { ...lpSlashOverrides, ...Object.fromEntries(entries) };
    return;
  }
  const key = state.activeSession ? sessionKeyOf(state.activeSession) : "";
  if (!key) return;
  chatSlashOverrides.set(key, {
    ...(chatSlashOverrides.get(key) || {}),
    ...Object.fromEntries(entries)
  });
}

function clearComposerPolicyOverrides(isChat) {
  const clearKeys = (obj) => {
    if (!obj || typeof obj !== "object") return {};
    const next = { ...obj };
    delete next.mode;
    delete next.sandbox;
    delete next.claudeMode;
    delete next.agyPermission;
    return next;
  };
  if (!isChat) {
    lpSlashOverrides = clearKeys(lpSlashOverrides);
    return;
  }
  const key = state.activeSession ? sessionKeyOf(state.activeSession) : "";
  if (!key || !chatSlashOverrides.has(key)) return;
  const next = clearKeys(chatSlashOverrides.get(key));
  if (Object.keys(next).length) chatSlashOverrides.set(key, next);
  else chatSlashOverrides.delete(key);
}

function clearComposerThinkingOverride(isChat) {
  const overrides = isChat ? chatSlashOverrides.get(sessionKeyOf(state.activeSession)) : lpSlashOverrides;
  if (overrides) delete overrides.thinking;
}

function handleAssistApplyOption(action, isChat) {
  if (!action || typeof action !== "object") return;
  const modeSel = $(isChat ? "chatModeSelect" : "lpModeSelect");
  const modelSel = $(isChat ? "chatModelSelect" : "lpModelSelect");
  const effortSel = $(isChat ? "chatEffortSelect" : "lpEffortSelect");
  const applied = resolveAssistOptionApplication(action, {
    modeOptions: modeSel ? Array.from(modeSel.options).map((o) => o.value) : [],
    modelOptions: modelSel ? Array.from(modelSel.options).map((o) => o.value) : [],
    effortOptions: effortSel ? Array.from(effortSel.options).map((o) => o.value) : [],
    effortDisabled: Boolean(effortSel?.disabled)
  });
  if (!applied) {
    if (String(action.option || action.key || "").trim().toLowerCase() === "copilotmode") {
      showToast(t("assist.modeUnavailable", { mode: action.chipLabel || action.value }), "error");
    }
    return;
  }

  if (applied.target === "mode" && applied.selectValue && modeSel) {
    modeSel.value = applied.selectValue;
    modeSel.dispatchEvent(new Event("change"));
  } else if (applied.target === "model" && applied.selectValue && modelSel) {
    modelSel.value = applied.selectValue;
    modelSel.dispatchEvent(new Event("change"));
  } else if (applied.target === "effort" && applied.selectValue && effortSel) {
    effortSel.value = applied.selectValue;
    effortSel.dispatchEvent(new Event("change"));
  }

  if (applied.overridePatch && Object.keys(applied.overridePatch).length) {
    mergeComposerSlashOverrides(isChat, applied.overridePatch);
  }
  if (applied.toastText) {
    showToast(applied.toastText);
  }
}

function handleAssistOpenPicker(target, isChat) {
  const mapped = resolveAssistPickerTarget(target);
  if (mapped === "model") $(isChat ? "chatModelSelect" : "lpModelSelect")?.focus();
  else if (mapped === "mode") $(isChat ? "chatModeSelect" : "lpModeSelect")?.focus();
  else if (mapped === "effort") $(isChat ? "chatEffortSelect" : "lpEffortSelect")?.focus();
  else if (mapped === "group" && state.activeSession) openAssignGroupModal(state.activeSession.harness, state.activeSession.id);
}

const lpAssist = createComposerAssistController({
  textarea: $("lpPromptInput"),
  popoverEl: $("lpAssistPopover"),
  getContext: () => ({
    harness: state.selectedLaunchHarness,
    cwd: $("lpCwdInput")?.value || ""
  }),
  fetchCatalog: fetchAssistCatalog,
  fetchMentions: fetchAssistMentions,
  onUiAction: handleAssistUiAction,
  onApplyOption: (action) => handleAssistApplyOption(action, false),
  onOpenPicker: (target) => handleAssistOpenPicker(target, false)
});

const chatAssist = createComposerAssistController({
  textarea: $("chatInput"),
  popoverEl: $("chatAssistPopover"),
  getContext: () => ({
    harness: state.activeSession?.harness || "",
    cwd: state.activeSession?.cwd || ""
  }),
  fetchCatalog: (h) => fetchAssistCatalog(h, { isChat: true, isRunning: Boolean(state.activeRunId) }),
  fetchMentions: fetchAssistMentions,
  onUiAction: handleAssistUiAction,
  onApplyOption: (action) => handleAssistApplyOption(action, true),
  onOpenPicker: (target) => handleAssistOpenPicker(target, true)
});

/* Orca Workspace UX Controllers */
const attentionCtrl = createAttentionController({
  getSessions: () => state.sessions,
  getPendingInteractions: () => state.pendingInteractions,
  getActiveSessionKey: () => (state.activeSession ? sessionKeyOf(state.activeSession) : ""),
  onJumpSession(harness, sessionId) {
    setActivityPopoverOpen(false);
    selectSession(harness, sessionId);
  },
  onOpenApprovals(harness, sessionId) {
    // Security rule: NEVER blind-approve from popover; open full inspection dock in the session.
    setActivityPopoverOpen(false);
    selectSession(harness, sessionId).then(() => {
      requestAnimationFrame(() => {
        $("interactionDock")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    });
  }
});

async function sendQueuedMessage(item, key, steer = false) {
  const active = state.activeSession;
  const session = active && sessionKeyOf(active) === key
    ? active
    : state.sessions.find((entry) => sessionKeyOf(entry) === key);
  if (!session) throw new Error(t("chat.readOnly"));
  if (steer && session.harness === "copilot") {
    const turnId = session === active ? activeSteeringTurn() : null;
    if (!turnId) throw new Error(t("chat.steerChanged"));
    if (item.images?.length) throw new Error(t("chat.steerTextOnly"));
    await steerActiveTurn(session, turnId, item.text, []);
    return { nativeSteer: true, desktopTurnId: turnId };
  }

  if (steer && getAdapter(session.harness)?.supportsTurnSteering) {
    const steerTurnId = (session === active ? state.activeTurnId : "") || session.activeTurnId || "";
    if (steerTurnId) {
      await steerActiveTurn(session, steerTurnId, item.text, item.images || []);
      return { nativeSteer: true };
    }
  }

  if (steer && session === active && state.activeRunId) await interruptActiveRun();
  const overrides = item.overrides && typeof item.overrides === "object" ? item.overrides : {};
  const sent = await sendMessage({
    harness: session.harness,
    sessionId: session.id,
    cwd: session.cwd || "",
    prompt: item.text,
    images: item.images,
    model: overrides.model ?? "",
    mode: overrides.mode ?? (session === active ? $("chatModeSelect")?.value || "" : ""),
    effort: overrides.effort ?? "",
    collaborationMode: overrides.collaborationMode || "",
    agyMode: overrides.agyMode || "",
    thinking: overrides.thinking || "",
    sandbox: overrides.sandbox || "",
    claudeMode: overrides.claudeMode || "",
    agyPermission: overrides.agyPermission || "",
    keepFocus: true,
    deferDesktopBusy: true,
  }).catch((error) => {
    if (error.code !== "COPILOT_DESKTOP_BUSY") throw error;
    if (isActiveSession(session.harness, session.id)) scheduleFocusedRefresh();
    return { deferred: true, activeTurnId: error.activeTurnId };
  });
  if (!sent) throw new Error(t("chat.sendFailed", { error: t("orca.queue.pausedDefault") }));
  return sent;
}

function isSessionRunningByKey(key) {
  const k = key || (state.activeSession ? sessionKeyOf(state.activeSession) : "");
  if (!k) return false;
  if (state.activeSession && sessionKeyOf(state.activeSession) === k) {
    return Boolean(state.activeRunId || state.activeSession.status === "running");
  }
  return state.sessions.some((s) => sessionKeyOf(s) === k && s.status === "running");
}

const followupQueue = createFollowupQueueController({
  containerEl: $("followupQueueBar"),
  getSessionKey: () => (state.activeSession ? sessionKeyOf(state.activeSession) : ""),
  isSessionRunning: (key) => isSessionRunningByKey(key),
  canSteer: (key, item) => {
    if (hasModelOrEffortOverride(item?.overrides)) return false;
    if (state.activeSession?.harness !== "copilot") return isSessionRunningByKey(key);
    return !chatSubmitInFlight && key === sessionKeyOf(state.activeSession) &&
      !item?.images?.length && Boolean(activeSteeringTurn());
  },
  onRender({ key, count, sending }) {
    const first = $("btnChatQueueFirst");
    if (!first) return;
    first.hidden = state.activeSession?.harness !== "copilot" || !count || !(sending || isSessionRunningByKey(key));
    first.disabled = !state.activeCanReply || chatSubmitInFlight;
  },
  onSendNext: (item, key) => sendQueuedMessage(item, key, false),
  onSteerNow: (item, key) => sendQueuedMessage(item, key, true)
});

const lpPromptHistory = createPromptHistoryController({ storageKey: "harness_hub_prompt_history_lp_v1" });
const chatPromptHistory = createPromptHistoryController({ storageKey: "harness_hub_prompt_history_v1" });
const promptJumpRail = createPromptJumpRailController({
  railEl: $("promptJumpRail"),
  viewportEl: $("chatMessages")
});

/* Navigation */
let suppressHashSync = false;

function syncBrowserHash(route) {
  if (suppressHashSync || typeof window === "undefined" || !window.history?.replaceState) return;
  const nextHash = formatHashRoute(route);
  if (window.location.hash !== nextHash) {
    try {
      window.history.replaceState(null, "", nextHash);
    } catch {}
  }
}

function switchView(viewName, { syncHash = true } = {}) {
  state.view = viewName;
  reportFocus();
  document.body?.classList?.toggle("view-assistant-active", viewName === "assistant");
  for (const btn of document.querySelectorAll("[data-view-tab]")) {
    const active = btn.getAttribute("data-view-tab") === viewName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  const astEl = $("viewAssistant");
  const ws = $("viewWorkspace");
  const disc = $("viewDiscovery");
  const skills = $("viewSkills");
  const mem = $("viewMemory");
  if (astEl) astEl.hidden = viewName !== "assistant";
  if (ws) ws.hidden = viewName !== "workspace";
  if (disc) disc.hidden = viewName !== "discovery";
  if (skills) skills.hidden = viewName !== "skills";
  if (mem) mem.hidden = viewName !== "memory";

  if (syncHash) {
    if (viewName === "workspace" && state.activeSession) {
      syncBrowserHash({ view: "workspace", harness: state.activeSession.harness, sessionId: state.activeSession.id });
    } else {
      syncBrowserHash({ view: viewName });
    }
  }

  if (viewName === "assistant") {
    assistantView.activate({ force: false, probe: true });
  } else if (viewName === "discovery") {
    discoveryView.render();
    if (!state.resources) discoveryView.refreshOverview();
  } else if (viewName === "skills") {
    skillsView.activate();
  } else if (viewName === "memory") {
    memoryView.activate();
  } else {
    renderWorkspaceStage();
  }
}

async function applyHashRoute(hashStr) {
  const parsed = parseHashRoute(hashStr);
  suppressHashSync = true;
  try {
    if (parsed.harness && parsed.sessionId) {
      const same = state.activeSession && state.activeSession.harness === parsed.harness && state.activeSession.id === parsed.sessionId;
      if (!same) {
        await selectSession(parsed.harness, parsed.sessionId, { syncHash: false });
      } else {
        switchView("workspace", { syncHash: false });
      }
    } else if (parsed.view === "assistant") {
      switchView("assistant", { syncHash: false });
      if (parsed.threadId || parsed.id) {
        await assistantView.openThread(parsed.threadId || parsed.id, { syncHash: false });
      }
    } else if (parsed.view) {
      switchView(parsed.view, { syncHash: false });
    }
  } finally {
    suppressHashSync = false;
  }
}

function updateNavHealthBadge() {
  const badge = $("navHealthBadge");
  if (!badge) return;
  const usage = state.usageSummary;
  let ready = Number(usage?.readyHarnesses);
  let total = Number(usage?.totalHarnesses);
  if (!Number.isFinite(total) || total <= 0) {
    const locals = Array.isArray(state.discovery?.localHarnesses) ? state.discovery.localHarnesses : [];
    total = locals.length;
    ready = locals.filter((h) => h.available || h.running).length;
  }
  if (total > 0) {
    badge.textContent = ready + "/" + total;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

/* Helpers */
function autoGrowTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(200, Math.max(42, el.scrollHeight)) + "px";
}

function getAdapter(id) {
  return state.adapters.find((a) => a.id === id) || null;
}

function getAdapterModels(harnessId) {
  const list = state.models?.[harnessId];
  return Array.isArray(list) ? list : [];
}

function populateModelSelect(selectEl, harnessId, currentModel) {
  if (!selectEl) return;
  const list = getAdapterModels(harnessId);
  const options = ['<option value="">' + escapeHtml(t("launchpad.modelDefault")) + "</option>"];
  for (const m of list) {
    const id = typeof m === "string" ? m : m.id;
    const label = typeof m === "string" ? m : (m.label || m.id);
    const selected = currentModel === undefined ? Boolean(m?.default) : id === currentModel;
    options.push('<option value="' + escapeHtml(id) + '"' + (selected ? " selected" : "") + ">" + escapeHtml(label) + "</option>");
  }
  if (currentModel && !list.some((m) => (typeof m === "string" ? m : m.id) === currentModel)) {
    options.push('<option value="' + escapeHtml(currentModel) + '" selected>' + escapeHtml(currentModel) + "</option>");
  }
  selectEl.innerHTML = options.join("");
}

function populateModeSelect(selectEl, harnessId, currentMode = "") {
  if (!selectEl) return;
  const adapter = getAdapter(harnessId);
  const modes = Array.isArray(adapter?.safeModes) && adapter.safeModes.length
    ? adapter.safeModes
    : [adapter?.defaultMode || "workspace-write"];
  const selectedMode = modes.includes(currentMode) ? currentMode : adapter?.defaultMode || modes[0];
  selectEl.innerHTML = modes
    .map((m) => '<option value="' + escapeHtml(m) + '"' + (m === selectedMode ? " selected" : "") + ">" + escapeHtml(formatPolicyModeLabel(m)) + "</option>")
    .join("");
}

function populateEffortSelect(isChat, selectedEffort = "") {
  const select = $(isChat ? "chatEffortSelect" : "lpEffortSelect");
  if (!select) return;
  const session = isChat ? state.activeSession : null;
  const harness = isChat ? session?.harness : state.selectedLaunchHarness;
  const modelId = $(isChat ? "chatModelSelect" : "lpModelSelect")?.value;
  const selectedAgent = !isChat && harness === "openclaw" && !modelId
    ? state.openClawAgents.find((agent) => agent.id === $("lpAgentSelect")?.value)
    : null;
  const { efforts, defaultEffort } = getModelEffortOptions(
    getAdapterModels(harness), modelId || session?.model || selectedAgent?.model, getAdapter(harness)
  );
  const nativeEffort = session && (!modelId || session.model === modelId)
    ? session.reasoningEffort || session.thinking
    : "";
  const defaultLabel = formatModelEffort(nativeEffort || selectedAgent?.thinkingDefault || defaultEffort);
  const fallbackLabel = t(nativeEffort ? "launchpad.effortKeepCurrent" : "launchpad.effortDefault") +
    (defaultLabel ? " · " + defaultLabel : "");
  select.innerHTML = '<option value="">' + escapeHtml(fallbackLabel) + "</option>" + efforts
    .map((effort) => '<option value="' + escapeHtml(effort) + '">' + escapeHtml(formatModelEffort(effort)) + "</option>")
    .join("");
  select.value = efforts.includes(selectedEffort) ? selectedEffort : "";
  select.disabled = efforts.length === 0;
  if (isChat) select.hidden = efforts.length === 0 && !defaultLabel;
}

function readTurnControls(isChat, session) {
  const prefix = isChat ? "chat" : "lp";
  const model = $(prefix + "ModelSelect")?.value || "";
  const effort = $(prefix + "EffortSelect");
  const slash = isChat ? chatSlashOverrides.get(sessionKeyOf(session)) || {} : lpSlashOverrides;
  return {
    model: isChat && model === session.model ? "" : model,
    mode: slash.mode || $(prefix + "ModeSelect")?.value || "",
    effort: effort?.disabled ? "" : effort?.value || "",
    ...(slash.collaborationMode ? { collaborationMode: slash.collaborationMode } : {}),
    ...(slash.agyMode ? { agyMode: slash.agyMode } : {}),
    ...(slash.thinking ? { thinking: slash.thinking } : {}),
    ...(slash.sandbox ? { sandbox: slash.sandbox } : {}),
    ...(slash.claudeMode ? { claudeMode: slash.claudeMode } : {}),
    ...(slash.agyPermission ? { agyPermission: slash.agyPermission } : {}),
  };
}

function readChatTurnControls(session) {
  return readTurnControls(true, session);
}

function readLaunchTurnControls() {
  const agentId = state.selectedLaunchHarness === "openclaw" ? $("lpAgentSelect")?.value : "";
  return {
    ...readTurnControls(false),
    ...(agentId && state.openClawAgents.some((agent) => agent.id === agentId) ? { agentId } : {}),
  };
}

function hasModelOrEffortOverride(controls) {
  return Boolean(controls?.model || controls?.effort || controls?.thinking);
}

function buildExternalHandoffContext(appName) {
  if (!state.activeSession) {
    const draft = String($("lpPromptInput")?.value || "").trim();
    return {
      hasSession: Boolean(draft),
      text:
        draft ||
        "# Context Handoff -> " +
          appName +
          "\n\nWorkspace: " +
          (shortenHomePath(state.workspaces[0]) || ".") +
          "\n\nTask:\n"
    };
  }
  const s = state.activeSession;
  const recent = state.activeMessages
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.text)
    .slice(-6)
    .map((m) => "**" + (m.role === "user" ? "User" : "Assistant") + ":**\n" + String(m.text).slice(0, 1400))
    .join("\n\n");
  const text = [
    "# Harness Hub Context Handoff -> " + appName,
    "- Session: " + (s.title || s.id) + " (" + s.harness + ")",
    s.cwd ? "- Workspace: " + shortenHomePath(s.cwd) : "",
    s.model ? "- Model: " + s.model : "",
    "",
    recent
  ]
    .filter((line) => line !== "")
    .join("\n");
  return { hasSession: true, text };
}

/* Bootstrap & Rendering */
function applyBootstrap(data, { preserveChatDom = false } = {}) {
  if (!data || typeof data !== "object") return;
  state.host = data.host || state.host;
  state.discovery = data.discovery || state.discovery;
  state.usageSummary = data.usageSummary || null;
  if (data.resources) state.resources = data.resources;
  if (data.cron) state.cron = data.cron;
  if (data.harnessConfigs) state.harnessConfigs = data.harnessConfigs;
  state.adapters = Array.isArray(data.adapters) ? data.adapters : [];
  state.models = data.models && typeof data.models === "object" ? data.models : {};
  state.modelScores = data.modelScores?.version === 1 ? data.modelScores : null;
  state.openClawAgents = Array.isArray(data.openClawAgents) ? data.openClawAgents : [];
  state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
  state.groups = Array.isArray(data.groups) ? data.groups : [];
  state.quickCommands = Array.isArray(data.quickCommands) ? data.quickCommands : [];
  state.pendingInteractions = Array.isArray(data.pendingInteractions) ? data.pendingInteractions : [];
  state.workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];

  const available = state.adapters.filter((a) => a.available);
  if (!state.selectedLaunchHarness || !state.adapters.some((a) => a.id === state.selectedLaunchHarness && a.available)) {
    state.selectedLaunchHarness = available[0]?.id || state.adapters[0]?.id || "";
  }

  const wsList = $("workspaceList");
  if (wsList) {
    wsList.innerHTML = state.workspaces
      .map((w) => '<option value="' + escapeHtml(w) + '"></option>')
      .join("");
  }
  const cwdInput = $("lpCwdInput");
  if (cwdInput && !cwdInput.value && state.workspaces[0]) {
    cwdInput.value = state.workspaces[0];
  }

  updateModeBadge();
  updateNavHealthBadge();
  renderInteractionsBanner();
  syncAttentionUi();
  renderRail();
  if (!preserveChatDom || !state.activeSession) {
    renderWorkspaceStage();
  }
  if (state.view === "discovery") discoveryView.render();
  if (state.view === "skills") skillsView.render();
  assistantView.syncLiveSessions();
}

function scheduleBootstrapRefresh(delayMs = 250) {
  clearTimeout(bootstrapRefreshTimer);
  bootstrapRefreshTimer = setTimeout(async () => {
    if (bootstrapRefreshInFlight || !state.auth.authenticated) return;
    bootstrapRefreshInFlight = true;
    try {
      const boot = await apiFetch("/api/bootstrap");
      applyBootstrap(boot, { preserveChatDom: true });
    } catch {
      // Ignore transient refresh errors; next event or manual rescan will retry.
    } finally {
      bootstrapRefreshInFlight = false;
    }
  }, delayMs);
}

function updateModeBadge() {
  const badge = $("modeBadge");
  if (!badge) return;
  const hasDemo = state.adapters.some((a) => a.id === "demo" && a.available);
  if (state.host?.mode === "node") {
    badge.textContent = t("status.nodeMode");
    badge.hidden = false;
  } else if (hasDemo) {
    badge.textContent = t("status.demo");
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function renderSseStatus() {
  const pill = $("sseStatusPill");
  const label = $("sseStatusLabel");
  if (!pill || !label) return;
  pill.classList.remove("is-live", "is-connecting", "is-offline");
  if (state.sseStatus === "live") {
    pill.classList.add("is-live");
    label.textContent = t("status.live");
  } else if (state.sseStatus === "offline") {
    pill.classList.add("is-offline");
    label.textContent = t("status.offline");
  } else {
    pill.classList.add("is-connecting");
    label.textContent = t("status.connecting");
  }
}

function renderInteractionsBanner() {
  const btn = $("btnInteractionsBanner");
  if (!btn) return;
  const count = state.pendingInteractions.length;
  btn.hidden = count === 0;
  if (count > 0) {
    btn.textContent = t("interaction.banner", { count });
  }
}

function renderRail() {
  const groupSelect = $("railGroupMode");
  if (groupSelect && groupSelect.value !== state.railGroupMode) {
    groupSelect.value = state.railGroupMode;
  }
  const pillsEl = $("railHarnessPills");
  renderHarnessFilterPills(pillsEl, {
    adapters: state.adapters,
    sessions: state.sessions,
    selected: state.railHarnessFilter === "__running" ? "" : state.railHarnessFilter,
    lang: getLang()
  });
  if (pillsEl) {
    const runningCount = state.sessions.filter((s) => s.status === "running" || s.status === "waiting_input").length;
    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "filter-pill" + (state.railHarnessFilter === "__running" ? " is-active" : "");
    runBtn.setAttribute("data-harness-filter", "__running");
    runBtn.textContent = t("rail.runningFilter") + (runningCount > 0 ? " (" + runningCount + ")" : "");
    const firstPill = pillsEl.firstElementChild;
    if (firstPill && firstPill.nextSibling) {
      pillsEl.insertBefore(runBtn, firstPill.nextSibling);
    } else {
      pillsEl.appendChild(runBtn);
    }
  }
  const activeKey = state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "";
  const baseSessions = state.railHarnessFilter === "__running"
    ? state.sessions.filter((s) => s.status === "running" || s.status === "waiting_input")
    : state.sessions;
  const railListEl = $("railSessionList");
  renderSessionRailList(railListEl, {
    sessions: baseSessions,
    adapters: state.adapters,
    groups: state.groups,
    activeKey,
    mode: state.railGroupMode,
    harnessFilter: state.railHarnessFilter === "__running" ? "all" : state.railHarnessFilter,
    searchQuery: state.railSearch,
    lang: getLang()
  });
  if (railListEl && state.railFoldAll) {
    for (const sec of railListEl.querySelectorAll(".rail-section")) {
      sec.classList.add("is-collapsed");
    }
  }
}

function renderWorkspaceStage() {
  reportFocus();
  const lp = $("launchpadStage");
  const chat = $("chatStage");
  if (!lp || !chat) return;
  if (state.activeSession) {
    lp.hidden = true;
    chat.hidden = false;
    renderChatHeader();
    renderChatLineage();
    renderChatMessages();
    renderInteractionDock();
    renderChatComposerState();
  } else {
    lp.hidden = false;
    chat.hidden = true;
    renderLaunchpad();
  }
}

function renderLaunchAgentSelect() {
  const field = $("lpAgentField");
  const select = $("lpAgentSelect");
  if (!field || !select) return;
  const agents = state.selectedLaunchHarness === "openclaw" ? state.openClawAgents : [];
  const previous = select.value;
  field.hidden = !agents.length;
  const options = ['<option value="">' + escapeHtml(t("launchpad.agentDefault")) + "</option>"];
  for (const { id, name } of agents) {
    const label = name && name !== id ? name + " (" + id + ")" : id;
    options.push('<option value="' + escapeHtml(id) + '">' + escapeHtml(label) + "</option>");
  }
  select.innerHTML = options.join("");
  select.value = agents.some((agent) => agent.id === previous) ? previous : "";
}

function renderLaunchpad() {
  const grid = $("launchpadAdapters");
  const empty = $("launchpadEmpty");
  const form = $("launchpadForm");
  if (!grid) return;
  launchImages?.update();
  renderLaunchAgentSelect();

  const available = state.adapters.filter((a) => a.available);
  if (empty) empty.hidden = available.length > 0;
  if (form) form.hidden = available.length === 0;

  grid.innerHTML = state.adapters
    .map((a) => {
      const selected = a.id === state.selectedLaunchHarness;
      const badgeCls = a.running ? "is-good" : (a.available ? "is-info" : "is-muted");
      const badgeLabel = a.running ? t("status.running") : (a.available ? t("status.available") : t("status.unavailable"));
      return (
        '<button type="button" class="adapter-card' + (selected ? " is-selected" : "") + '" data-select-adapter="' + escapeHtml(a.id) + '"' + (a.available ? "" : " disabled") + ">" +
          '<div class="adapter-card-top">' +
            '<span class="adapter-name">' + escapeHtml(a.name || a.id) + "</span>" +
            '<span class="status-badge ' + badgeCls + '">' + escapeHtml(badgeLabel) + "</span>" +
          "</div>" +
          '<div class="adapter-meta">' +
            '<span>' + escapeHtml(a.remote ? (a.nodeName || t("status.remote")) : t("status.local")) + "</span>" +
            (a.defaultMode ? '<span>· ' + escapeHtml(a.defaultMode) + "</span>" : "") +
          "</div>" +
        "</button>"
      );
    })
    .join("");

  const lpModeSelect = $("lpModeSelect");
  const sameHarness = lpModeSelect?.dataset.harness === state.selectedLaunchHarness;
  const prevLpMode = sameHarness ? lpModeSelect.value : "";
  const lpModelSelect = $("lpModelSelect");
  const prevLpModel = sameHarness ? lpModelSelect?.value : state.selectedLaunchHarness === "openclaw" ? "" : undefined;
  const prevLpEffort = sameHarness ? $("lpEffortSelect")?.value : "";
  populateModelSelect(lpModelSelect, state.selectedLaunchHarness, prevLpModel);
  populateModeSelect(lpModeSelect, state.selectedLaunchHarness, prevLpMode);
  if (lpModeSelect) lpModeSelect.dataset.harness = state.selectedLaunchHarness;
  populateEffortSelect(false, prevLpEffort);

  const startersEl = $("lpStarters");
  if (startersEl) {
    const starterKeys = ["review", "tests", "diff", "debug"];
    startersEl.innerHTML = starterKeys
      .map((k) => {
        const title = t("launchpad.starter." + k + ".title");
        const prompt = t("launchpad.starter." + k + ".prompt");
        return (
          '<button type="button" class="starter-card" data-use-starter="' + escapeHtml(prompt) + '">' +
            '<span class="starter-title">' + escapeHtml(title) + "</span>" +
            '<span class="starter-desc">' + escapeHtml(prompt) + "</span>" +
          "</button>"
        );
      })
      .join("");
  }

  const qcEl = $("lpQuickCommands");
  if (qcEl) {
    const lang = getLang();
    qcEl.innerHTML = state.quickCommands
      .map((qc) => {
        const label = pickLocalized(qc.labelI18n || qc.label, lang);
        const prompt = pickLocalized(qc.promptI18n || qc.prompt, lang);
        return (
          '<button type="button" class="chip-btn" data-use-quick-cmd="' + escapeHtml(prompt) + '">' +
            escapeHtml(label) +
          "</button>"
        );
      })
      .join("");
  }
}

/* Chat Stage Rendering */
function applySessionModelReadback(session, detail) {
  if (detail.model && detail.model !== session.model) {
    session.model = detail.model;
    delete session.reasoningEffort;
    delete session.thinking;
  }
  if (Object.hasOwn(detail, "reasoningEffort") || Object.hasOwn(detail, "thinking")) {
    for (const field of ["reasoningEffort", "thinking"]) {
      if (Object.hasOwn(detail, field)) session[field] = detail[field];
      else delete session[field];
    }
  }
}

function renderChatHeader() {
  const s = state.activeSession;
  if (!s) return;
  const titleEl = $("chatTitle");
  if (titleEl) titleEl.textContent = s.title || s.id;

  const statusEl = $("chatStatusPill");
  if (statusEl) {
    statusEl.className = "status-badge " + (
      s.status === "running"
        ? "is-good"
        : (s.status === "waiting_input" ? "is-warn" : (s.status === "error" ? "is-error" : "is-muted"))
    );
    statusEl.textContent = s.status === "running"
      ? t("status.running")
      : (s.status === "waiting_input" ? t("status.waiting") : (s.status === "error" ? t("status.error") : t("status.idle")));
  }

  const chipsEl = $("chatMetaChips");
  if (chipsEl) {
    const adapter = getAdapter(s.harness);
    chipsEl.innerHTML =
      '<span class="pill pill-accent">' + escapeHtml(adapter ? adapter.name : s.harness) + "</span>" +
      (s.nodeName ? '<span class="pill">' + escapeHtml(s.nodeName) + "</span>" : "") +
      (s.agentId ? '<span class="pill">' + escapeHtml(
        s.agentName || state.openClawAgents.find((agent) => agent.id === s.agentId)?.name || s.agentId
      ) + "</span>" : "") +
      (s.cwd ? '<span class="pill chip-mono">' + escapeHtml(shortenHomePath(s.cwd)) + "</span>" : "") +
      (s.model ? '<span class="pill chip-mono">' + escapeHtml(s.model +
        (s.reasoningEffort || s.thinking ? " · " + formatModelEffort(s.reasoningEffort || s.thinking) : "")) + "</span>" : "") +
      (s.nativeSessionId && s.nativeClient
        ? '<button type="button" class="chip-btn" data-native-session>' + escapeHtml(t("chat.nativeSession")) + "</button>"
        : "");
  }

  const modelSelect = $("chatModelSelect");
  const modeSelect = $("chatModeSelect");
  const key = sessionKeyOf(s);
  const isSameSession = modelSelect?.dataset.sessionKey === key;
  const chosenModel = isSameSession ? modelSelect.dataset.override : "";
  const chosenEffort = isSameSession ? $("chatEffortSelect")?.value : "";
  const chosenMode = isSameSession
    ? modeSelect?.value
    : (s.mode || s.claudeMode || s.agyPermission || s.sandbox || "");
  const selectedModel = chosenModel || s.model || "";
  const previousModel = modelSelect?.value;
  populateModelSelect(modelSelect, s.harness, selectedModel);
  if (modelSelect) {
    modelSelect.dataset.sessionKey = key;
    modelSelect.dataset.override = chosenModel || "";
  }
  populateModeSelect(modeSelect, s.harness, chosenMode);
  populateEffortSelect(true, previousModel === selectedModel ? chosenEffort : "");
}

function renderChatLineage() {
  const strip = $("chatLineageStrip");
  if (!strip) return;
  renderEnhancedLineageStrip(strip, {
    activeSession: state.activeSession,
    links: state.links,
    adapters: state.adapters,
    onJumpSession: (harness, sid) => selectSession(harness, sid)
  });
}

function renderSingleMessage(msg) {
  const role = msg.role || "assistant";
  const isCollapsible = Boolean(msg.collapsible || role === "reasoning" || role === "tool");
  const timeStr = formatRelativeTime(msg.createdAtMs, getLang());
  const renderCtx = {
    cwd: state.activeSession?.cwd || "",
    harness: state.activeSession?.harness || "",
    streaming: msg.status === "running",
    lang: getLang()
  };
  const imagesHtml = Array.isArray(msg.images) && msg.images.length
    ? renderMessageImagesHtml(msg.images, { compact: isCollapsible, cwd: renderCtx.cwd, harness: renderCtx.harness, lang: renderCtx.lang })
    : "";

  if (isCollapsible) {
    const roleLabel = role === "reasoning" ? t("chat.role.reasoning") : t("chat.role.tool");
    const stepTitle = msg.title || roleLabel;
    const statusCls = msg.status === "running" ? "is-info" : (msg.status === "error" ? "is-error" : "is-good");
    const bodyHtml = role === "tool"
      ? renderMarkdown(String.fromCharCode(96, 96, 96) + "\n" + (msg.text || "") + "\n" + String.fromCharCode(96, 96, 96), renderCtx)
      : renderMarkdown(msg.text || "", renderCtx);
    return (
      '<div class="msg-row is-step" data-msg-id="' + escapeHtml(msg.id || "") + '">' +
        '<details class="step-details"' + (msg.status === "running" ? " open" : "") + ">" +
          '<summary>' +
            '<span class="step-summary-left">' +
              '<span class="status-badge ' + statusCls + '">' + escapeHtml(roleLabel) + "</span>" +
              '<span>' + escapeHtml(stepTitle) + "</span>" +
            "</span>" +
            '<span class="meta-muted">' + escapeHtml(timeStr) + "</span>" +
          "</summary>" +
          '<div class="step-body">' + bodyHtml + "</div>" +
        "</details>" +
        imagesHtml +
      "</div>"
    );
  }

  const roleLabel = t("chat.role." + role);
  const cls = "msg-row is-" + role + (msg.status === "error" ? " is-error" : "");
  const contentHtml = role === "user"
    ? renderUserMessageContent(msg.text || "", msg.images || [], renderCtx)
    : renderMarkdown(msg.text || "", renderCtx) + imagesHtml;
  const copyReplyBtn = role === "assistant" && msg.text
    ? '<button type="button" class="msg-copy-reply-btn" data-copy-msg-reply="' + escapeHtml(msg.id || "") + '" title="' + escapeHtml(t("chat.copyReply")) + '">' + escapeHtml(t("chat.copyReply")) + "</button>"
    : "";

  return (
    '<article class="' + cls + '" data-msg-id="' + escapeHtml(msg.id || "") + '" data-msg-role="' + escapeHtml(role) + '">' +
      '<div class="msg-meta">' +
        '<span>' + escapeHtml(roleLabel) + "</span>" +
        (timeStr ? '<span>' + escapeHtml(timeStr) + "</span>" : "") +
        copyReplyBtn +
      "</div>" +
      '<div class="msg-bubble">' + contentHtml + "</div>" +
    "</article>"
  );
}

function updateScrollBottomButton() {
  const el = $("chatMessages");
  const btn = $("btnScrollBottom");
  const badge = $("scrollBottomBadge");
  if (!el || !btn) return;
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
  const farUp = dist > 160;
  btn.hidden = !farUp;
  if (!farUp) {
    state.unseenScrollCount = 0;
  }
  if (badge) {
    badge.hidden = state.unseenScrollCount <= 0;
    badge.textContent = state.unseenScrollCount > 99 ? "99+" : String(state.unseenScrollCount);
  }
}

function scrollChatToBottom(force = false) {
  const el = $("chatMessages");
  if (!el) return;
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  if (force || nearBottom) {
    el.scrollTop = el.scrollHeight;
    state.unseenScrollCount = 0;
  } else {
    state.unseenScrollCount += 1;
  }
  updateScrollBottomButton();
}

function hasEmptyCompletedReply(messages, terminalTurn) {
  if (!terminalTurn?.transcriptConfirmed || terminalTurn.status !== "completed") return false;
  const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
  if (lastUserIndex < 0) return false;
  const user = messages[lastUserIndex];
  if (user.turnId && terminalTurn.id && user.turnId !== terminalTurn.id) return false;
  if (terminalTurn.endedAtMs && Number(user.createdAtMs || 0) > terminalTurn.endedAtMs) return false;
  return !messages.slice(lastUserIndex + 1).some((message) =>
    (message.role === "assistant" && (stripRawProtocolNoise(message.text) || message.images?.length)) ||
    (message.role === "system" && message.status === "error")
  );
}

function renderChatMessages() {
  const el = $("chatMessages");
  if (!el) return;
  if (!state.activeMessages.length) {
    el.innerHTML = '<div class="panel-empty">' + escapeHtml(t("chat.emptyMessages")) + "</div>";
    renderLiveProgressStrip($("liveProgressStrip"), [], false);
    renderPlanProgressStrip($("planProgressStrip"), []);
    promptJumpRail.update([]);
    updateScrollBottomButton();
    return;
  }
  const running = state.activeSession?.status === "running" || Boolean(state.activeRunId);
  const emptyReply = !running && state.activeSession?.status === "idle" && !state.activeTurnId &&
    hasEmptyCompletedReply(state.activeMessages, state.activeTerminalTurn);
  el.innerHTML =
    state.activeMessages.map(renderSingleMessage).join("") +
    (running ? '<div class="streaming-indicator"><span class="status-dot is-running"></span><span>' + escapeHtml(t("chat.streaming")) + "</span></div>" : "") +
    (emptyReply ? '<div class="panel-empty">' + escapeHtml(t("chat.emptyCompletedReply")) + "</div>" : "");
  bindRichMediaHandlers(el);
  hydrateMermaidBlocks(el).catch(() => {});
  renderLiveProgressStrip($("liveProgressStrip"), state.activeMessages, running);
  renderPlanProgressStrip($("planProgressStrip"), state.activeMessages);
  promptJumpRail.update(state.activeMessages);
  scrollChatToBottom(false);
}

function renderChatComposerState() {
  const input = $("chatInput");
  const sendBtn = $("btnChatSend");
  const steerBtn = $("btnChatSteer");
  const stopBtn = $("btnChatStop");
  const s = state.activeSession;
  if (!s) return;
  chatImages?.update();

  const adapter = getAdapter(s.harness);
  if (input) {
    input.placeholder = state.activeCanReply
      ? t("chat.composerPlaceholder", { harness: adapter ? adapter.name : s.harness })
      : t("chat.readOnly");
    input.disabled = !state.activeCanReply;
  }
  const isRunning = Boolean(state.activeRunId) || s.status === "running";
  const canSteer = Boolean(activeSteeringTurn());
  const changesTurnSettings = hasModelOrEffortOverride(readChatTurnControls(s));
  if (stopBtn) stopBtn.hidden = !state.activeRunId;
  if (steerBtn) {
    steerBtn.hidden = s.harness !== "copilot" || !canSteer;
    steerBtn.disabled = chatSubmitInFlight || changesTurnSettings || followupQueue.isSending(sessionKeyOf(s));
  }
  if (sendBtn) {
    sendBtn.disabled = !state.activeCanReply || chatSubmitInFlight;
    const willSteer = canSteer && s.harness !== "copilot" && !changesTurnSettings;
    sendBtn.textContent = willSteer ? t("chat.steerActiveTurn") : isRunning ? t("chat.enqueuedBtn") : t("chat.send");
  }
  followupQueue.render();
}

/* Pending Interaction Approval Dock — All 4 Normalized Kinds (approval, user_input, form_elicitation, exit_plan_mode) */
function renderInteractionDock() {
  const dock = $("interactionDock");
  if (!dock) return;
  const s = state.activeSession;
  const list = s
    ? state.pendingInteractions.filter((item) => item.harness === s.harness && item.sessionId === s.id)
    : [];

  if (!list.length) {
    dock.hidden = true;
    dock.innerHTML = "";
    return;
  }

  dock.hidden = false;
  const total = list.length;
  dock.innerHTML = list
    .map((item, idx) => {
      const kind = item.kind || "approval";
      const details = item.details && typeof item.details === "object" ? item.details : {};
      const payloadLines = [];
      if (item.prompt) payloadLines.push(item.prompt);
      const cmdStr = item.command || details.command || "";
      const cwdStr = item.cwd || details.cwd || "";
      const mcpStr = details.mcpServer || "";
      const toolStr = details.toolName || "";
      const reasonStr = details.reason || "";
      const grantRootStr = details.grantRoot || "";
      const filesArr = Array.isArray(details.files) ? details.files : [];
      const patchStr = item.diff || details.patch || details.diff || "";

      if (toolStr) payloadLines.push("tool: " + toolStr);
      if (mcpStr) payloadLines.push("mcp: " + mcpStr);
      if (cmdStr) payloadLines.push("$ " + cmdStr);
      if (cwdStr) payloadLines.push("cwd: " + cwdStr);
      if (grantRootStr) payloadLines.push("grantRoot: " + grantRootStr);
      if (reasonStr) payloadLines.push("reason: " + reasonStr);
      if (filesArr.length) payloadLines.push("files:\n  - " + filesArr.join("\n  - "));
      if (patchStr) payloadLines.push("\n" + patchStr);
      const fullPayload = payloadLines.join("\n");

      let bodyExtraHtml = "";

      if (kind === "exit_plan_mode") {
        const planMd = item.planMarkdown || item.plan || item.prompt || "";
        bodyExtraHtml +=
          '<div class="interaction-plan-box">' +
            '<div class="section-eyebrow">' + escapeHtml(t("interaction.planHeading")) + "</div>" +
            '<div class="interaction-plan-md">' + renderMarkdown(planMd) + "</div>" +
          "</div>" +
          '<textarea class="field-textarea" rows="2" name="feedback" placeholder="' + escapeHtml(t("interaction.feedbackPlaceholder")) + '"></textarea>';
      } else if (kind === "form_elicitation") {
        const schemaFields = Array.isArray(item.formSchema?.fields)
          ? item.formSchema.fields
          : (Array.isArray(item.fields) ? item.fields : []);
        const safeAuthUrl = sanitizeUrl(item.authUrl || "");
        if (safeAuthUrl) {
          bodyExtraHtml +=
            '<div class="interaction-auth-row">' +
              '<a class="btn btn-secondary btn-sm" href="' + escapeHtml(safeAuthUrl) + '" target="_blank" rel="noopener noreferrer">' +
                escapeHtml(t("interaction.openAuth")) + " ↗</a>" +
            "</div>";
        }
        bodyExtraHtml += schemaFields
          .map((f) => {
            const fname = "f_" + f.name;
            const reqMark = f.required ? ' <span class="is-danger-text">*</span>' : "";
            const desc = f.description ? '<span class="meta-muted">' + escapeHtml(f.description) + "</span>" : "";
            if (f.type === "boolean") {
              return (
                '<label class="ch-checkbox-row">' +
                  '<input type="checkbox" name="' + escapeHtml(fname) + '"' + (f.default ? " checked" : "") + ">" +
                  '<span>' + escapeHtml(f.title || f.name) + reqMark + "</span>" +
                  desc +
                "</label>"
              );
            }
            if (Array.isArray(f.enum) && f.enum.length) {
              return (
                '<label class="form-field">' +
                  '<span>' + escapeHtml(f.title || f.name) + reqMark + "</span>" +
                  desc +
                  '<select class="field-select" name="' + escapeHtml(fname) + '"' + (f.required ? " required" : "") + ">" +
                    f.enum.map((v) => '<option value="' + escapeHtml(v) + '"' + (v === f.default ? " selected" : "") + ">" + escapeHtml(v) + "</option>").join("") +
                  "</select>" +
                "</label>"
              );
            }
            const inputType = f.secret ? "password" : (f.type === "number" || f.type === "integer" ? "number" : "text");
            return (
              '<label class="form-field">' +
                '<span>' + escapeHtml(f.title || f.name) + reqMark + "</span>" +
                desc +
                '<input class="field-input" type="' + inputType + '" name="' + escapeHtml(fname) + '" value="' + escapeHtml(f.default ?? "") + '"' +
                  (f.required ? " required" : "") +
                  (f.placeholder ? ' placeholder="' + escapeHtml(f.placeholder) + '"' : "") + ">" +
              "</label>"
            );
          })
          .join("");
      } else {
        const questions = Array.isArray(item.questions) ? item.questions : [];
        if (questions.length) {
          bodyExtraHtml += questions
            .map((q) => {
              const opts = Array.isArray(q.options) ? q.options : [];
              if (opts.length) {
                const radioCards = opts
                  .map((o, oIdx) => (
                    '<label class="interaction-radio-card">' +
                      '<input type="radio" name="q_' + escapeHtml(q.id) + '" value="' + escapeHtml(o.label) + '"' + (o.recommended || oIdx === 0 ? " checked" : "") + ">" +
                      '<span class="interaction-radio-body">' +
                        '<span class="interaction-radio-title">' + escapeHtml(o.label) +
                          (o.recommended ? ' <span class="pill pill-accent">' + escapeHtml(t("interaction.recommended")) + "</span>" : "") +
                        "</span>" +
                        (o.description ? '<span class="meta-muted">' + escapeHtml(o.description) + "</span>" : "") +
                      "</span>" +
                    "</label>"
                  ))
                  .join("");
                const freeform = q.allowFreeform
                  ? '<input class="field-input" type="' + (q.isSecret ? "password" : "text") + '" name="qother_' + escapeHtml(q.id) + '" placeholder="' + escapeHtml(t("interaction.otherPlaceholder")) + '">'
                  : "";
                return (
                  '<div class="interaction-question-block">' +
                    '<div class="interaction-question-title">' + escapeHtml(q.header ? q.header + " — " + q.question : q.question) + "</div>" +
                    '<div class="interaction-radio-list">' + radioCards + "</div>" +
                    freeform +
                  "</div>"
                );
              }
              return (
                '<label class="form-field">' +
                  '<span>' + escapeHtml(q.header ? q.header + " — " + q.question : q.question) + "</span>" +
                  '<input class="field-input" type="' + (q.isSecret ? "password" : "text") + '" name="q_' + escapeHtml(q.id) + '" placeholder="' + escapeHtml(t("interaction.answerPlaceholder")) + '">' +
                "</label>"
              );
            })
            .join("");
        }
      }

      const actions = Array.isArray(item.actions) && item.actions.length ? item.actions : null;
      let actionsHtml = "";
      if (kind === "user_input" || kind === "form_elicitation") {
        actionsHtml =
          '<button type="submit" class="btn btn-primary btn-sm" data-decision="approve">' + escapeHtml(t("interaction.submit")) + "</button>" +
          '<button type="button" class="btn btn-danger btn-sm" data-interaction-decision="deny">' + escapeHtml(t("interaction.deny")) + "</button>";
      } else if (actions) {
        actionsHtml = actions
          .map((act) => {
            const cls = act.style === "primary" ? "btn-primary" : (act.style === "danger" ? "btn-danger" : "btn-secondary");
            return '<button type="button" class="btn ' + cls + ' btn-sm" data-interaction-decision="' + escapeHtml(act.id) + '">' + escapeHtml(act.label || act.id) + "</button>";
          })
          .join("");
      } else {
        actionsHtml =
          '<button type="button" class="btn btn-primary btn-sm" data-interaction-decision="approve">' + escapeHtml(t("interaction.approve")) + "</button>" +
          '<button type="button" class="btn btn-danger btn-sm" data-interaction-decision="deny">' + escapeHtml(t("interaction.deny")) + "</button>";
      }

      return (
        '<form class="interaction-card" data-interaction-form="' + escapeHtml(item.requestId) + '" data-interaction-kind="' + escapeHtml(kind) + '" data-interaction-harness="' + escapeHtml(item.harness || "") + '" data-interaction-session="' + escapeHtml(item.sessionId || "") + '">' +
          '<div class="interaction-head">' +
            '<strong>' + escapeHtml(item.title || t("interaction.title")) + "</strong>" +
            '<div class="interaction-head-pills">' +
              (total > 1 ? '<span class="pill pill-accent">' + escapeHtml(t("interaction.queueCounter", { current: idx + 1, total })) + "</span>" : "") +
              '<span class="pill">' + escapeHtml(kind) + "</span>" +
            "</div>" +
          "</div>" +
          '<p class="interaction-notice">' + escapeHtml(t("interaction.reviewNotice")) + "</p>" +
          (fullPayload ? '<pre class="interaction-payload">' + escapeHtml(fullPayload) + "</pre>" : "") +
          bodyExtraHtml +
          (kind !== "exit_plan_mode"
            ? '<input class="field-input" type="text" name="note" placeholder="' + escapeHtml(t("interaction.notePlaceholder")) + '">'
            : "") +
          '<div class="interaction-actions">' + actionsHtml + "</div>" +
        "</form>"
      );
    })
    .join("");
  bindRichMediaHandlers(dock);
}

function openGlobalInteractionsModal() {
  const list = state.pendingInteractions;
  if (!list.length) return;
  const bodyHtml = list
    .map((item) => (
      '<div class="entity-card" style="margin-bottom:10px">' +
        '<div class="entity-card-head">' +
          '<div><h4>' + escapeHtml(item.title || t("interaction.title")) + '</h4><div class="entity-sub">' + escapeHtml(item.harness + " · " + item.sessionId) + "</div></div>" +
          '<span class="status-badge is-warn">' + escapeHtml(item.kind || "approval") + "</span>" +
        "</div>" +
        (item.command ? '<pre class="interaction-payload">' + escapeHtml(item.command) + "</pre>" : "") +
        '<div class="entity-actions">' +
          '<button type="button" class="btn btn-primary btn-sm" data-open-int-harness="' + escapeHtml(item.harness) + '" data-open-int-session="' + escapeHtml(item.sessionId) + '">' + escapeHtml(t("interaction.viewSession")) + "</button>" +
        "</div>" +
      "</div>"
    ))
    .join("");

  openModal({
    title: t("interaction.title"),
    subtitle: t("interaction.reviewNotice"),
    bodyHtml,
    onMount(root) {
      root.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-open-int-session]");
        if (!btn) return;
        closeModal();
        selectSession(btn.getAttribute("data-open-int-harness"), btn.getAttribute("data-open-int-session"));
      });
    }
  });
}

/* Session Operations */
async function selectSession(harness, sessionId, { syncHash = true } = {}) {
  if (!harness || !sessionId) return;
  const selection = ++sessionSelection;
  if (window.innerWidth <= 1024) setDrawerOpen(false);
  switchView("workspace", { syncHash: false });

  const existing = state.sessions.find((s) => s.harness === harness && s.id === sessionId);
  state.activeSession = existing || { harness, id: sessionId, title: sessionId, status: "idle" };
  state.activeMessages = [];
  state.activeRunId = null;
  state.activeTurnId = null;
  state.activeTerminalTurn = null;
  state.activeNativeTurnDetail = null;
  state.activeCanReply = false;
  state.unseenScrollCount = 0;
  attentionCtrl.markRead(sessionKeyOf(harness, sessionId));
  if (syncHash) {
    syncBrowserHash({ view: "workspace", harness, sessionId });
  }
  renderRail();
  syncAttentionUi();
  renderWorkspaceStage();

  const revision = transcriptRevision;
  try {
    const [detail, linksRes] = await Promise.all([
      apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId)),
      apiFetch("/api/cross-harness/links").catch(() => ({ links: [] }))
    ]);
    if (selection !== sessionSelection || !isActiveSession(harness, sessionId)) return;
    if (revision === transcriptRevision) {
      applyFocusedDetail(detail);
    } else {
      // Load the earlier history while keeping messages already delivered by the stream.
      state.activeMessages = mergeActiveTranscript(detail?.messages, state.activeMessages);
      state.activeCanReply = detail?.canReply !== false;
      scheduleFocusedRefresh();
    }
    if (Array.isArray(linksRes?.links)) state.links = linksRes.links;

    const draft = loadDrafts()[harness + ":" + sessionId] || "";
    const input = $("chatInput");
    if (input) {
      input.value = draft;
      autoGrowTextarea(input);
    }

    renderRail();
    renderWorkspaceStage();
    scrollChatToBottom(true);
    if (harness === "copilot" && detail === state.activeNativeTurnDetail) {
      void followupQueue.reconcileNativeTurn(sessionKeyOf(harness, sessionId), detail);
    }
  } catch (err) {
    if (selection === sessionSelection && isActiveSession(harness, sessionId)) {
      showToast(err?.message || String(err), "error");
    }
  }
}

function isActiveSession(harness, sessionId) {
  return state.activeSession?.harness === harness && state.activeSession?.id === sessionId;
}

function activeSteeringTurn() {
  const session = state.activeSession;
  if (session?.status !== "running" || !state.activeCanReply) return null;
  if (session.harness === "copilot") {
    const detail = state.activeNativeTurnDetail;
    return detail?.canSteer && detail.session?.id === session.id && detail.activeTurnId?.startsWith("desktop:")
      ? detail.activeTurnId : null;
  }
  if (!getAdapter(session.harness)?.supportsTurnSteering) return null;
  return state.activeTurnId;
}

function reportFocus() {
  if (!state.auth.authenticated || !sseClientId.startsWith("sse_")) return;
  const session = state.view === "workspace" && document.visibilityState !== "hidden" ? state.activeSession : null;
  const focus = { clientId: sseClientId, harness: session?.harness || "", sessionId: session?.id || "" };
  const key = JSON.stringify(focus);
  if (lastFocusKey === key) return;
  lastFocusKey = key;
  focusRequest = focusRequest.then(() => apiFetch("/api/events/focus", {
    method: "POST",
    body: key,
  })).catch(() => {
    if (lastFocusKey === key) lastFocusKey = "";
  });
}

function mergeActiveTranscript(messages, liveMessages) {
  const merged = new Map((messages || []).map((message) => [message.id, message]));
  for (const message of liveMessages) {
    const saved = merged.get(message.id);
    if (!saved || message.status === "completed" ||
        (saved.status !== "completed" && String(message.text || "").length >= String(saved.text || "").length)) {
      merged.set(message.id, message);
    }
  }
  return [...merged.values()];
}

function applyFocusedDetail(detail, { mergeLive = false } = {}) {
  if (!detail?.session) return;
  const messages = Array.isArray(detail.messages) ? detail.messages : [];
  let terminalTurn = null;
  if (detail.terminalTurnId || detail.terminalRunId) {
    terminalTurn = {
      id: detail.terminalTurnId,
      runId: detail.terminalRunId,
      status: detail.terminalTurnStatus,
      endedAtMs: detail.terminalTurnEndedAtMs,
      transcriptConfirmed: true,
    };
  }
  const previous = state.activeTerminalTurn;
  const sameTerminalTurn = Boolean(terminalTurn && (
    (previous?.id && terminalTurn.id === previous.id) ||
    (previous?.runId && terminalTurn.runId === previous.runId)
  ));
  if (sameTerminalTurn &&
      hasEmptyCompletedReply(messages, terminalTurn) &&
      !hasEmptyCompletedReply(state.activeMessages, terminalTurn)) {
    // The terminal SSE event may carry the reply before the adapter persists it.
    mergeLive = true;
  }
  state.activeSession = detail.session;
  state.activeMessages = mergeLive ? mergeActiveTranscript(messages, state.activeMessages) : messages;
  state.activeCanReply = detail.canReply !== false;
  state.activeRunId = detail.activeRunId || (mergeLive && detail.session.status === "running" ? state.activeRunId : null);
  state.activeTurnId = detail.activeTurnId || null;
  state.activeTerminalTurn = terminalTurn;
  if (detail.session.harness === "copilot") state.activeNativeTurnDetail = detail;
  transcriptRevision += 1;
}

function scheduleFocusedRefresh({ reconcileRun = false } = {}) {
  reconcileFocusedRun ||= reconcileRun;
  if (focusedRefreshInFlight) {
    focusedRefreshAgain = true;
    return;
  }
  if (focusedRefreshTimer) return;
  focusedRefreshTimer = setTimeout(() => {
    focusedRefreshTimer = null;
    const reconcileRun = reconcileFocusedRun;
    reconcileFocusedRun = false;
    void refreshFocusedSession({ reconcileRun });
  }, 450);
}

async function refreshFocusedSession({ reconcileRun = false } = {}) {
  const active = state.activeSession;
  if (!active || state.view !== "workspace" || document.visibilityState === "hidden") return;
  const runId = state.activeRunId;
  if (runId && !reconcileRun) return;
  const turnId = state.activeTurnId;
  const selection = sessionSelection;
  const revision = transcriptRevision;
  const { harness, id } = active;
  focusedRefreshInFlight = true;
  try {
    const detail = await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(id));
    if (!detail?.session || selection !== sessionSelection || revision !== transcriptRevision || !isActiveSession(harness, id)) return;
    if (runId && runId !== detail.activeRunId && runId !== detail.terminalRunId &&
        !(turnId && (turnId === detail.activeTurnId || turnId === detail.terminalTurnId))) return;
    const wasRunning = state.activeSession.status === "running";
    applyFocusedDetail(detail, { mergeLive: Boolean(runId && detail.session.status === "running") });
    upsertSessionSummary(detail.session);
    renderChatHeader();
    renderChatMessages();
    renderChatComposerState();
    renderRail();
    assistantView.syncLiveSessions();
    const focusedKey = sessionKeyOf(harness, id);
    if (wasRunning && runId && !state.activeRunId && detail.terminalRunId === runId) {
      if (detail.terminalTurnStatus === "completed") {
        void followupQueue.onTurnComplete({ sessionKey: focusedKey, runId });
      } else if (detail.terminalTurnStatus === "interrupted" || detail.terminalTurnStatus === "error") {
        followupQueue.pauseOnError(t(detail.terminalTurnStatus === "error" ? "status.error" : "orca.queue.pausedInterrupted"), focusedKey);
      }
    } else if (harness === "copilot") {
      void followupQueue.reconcileNativeTurn(focusedKey, detail);
    } else if (wasRunning && detail.session.status === "idle") {
      void followupQueue.onTurnComplete({ sessionKey: focusedKey });
    } else if (wasRunning && detail.session.status === "error") {
      followupQueue.pauseOnError(t("status.error"), focusedKey);
    }
  } catch { /* The next focused event or reconnect can refresh the session. */ }
  finally {
    focusedRefreshInFlight = false;
    if (focusedRefreshAgain) {
      focusedRefreshAgain = false;
      scheduleFocusedRefresh();
    }
  }
}

async function steerActiveTurn(session, expectedTurnId, prompt, images) {
  const result = await apiFetch("/api/sessions/" + encodeURIComponent(session.harness) + "/" + encodeURIComponent(session.id) + "/steer", {
    method: "POST",
    body: JSON.stringify({ expectedTurnId, prompt, ...(images.length ? { images } : {}) }),
  }).catch((error) => {
    if (session.harness === "copilot") {
      const messageKey = {
        COPILOT_DESKTOP_TURN_CHANGED: "chat.steerChanged",
        COPILOT_DESKTOP_STEER_TEXT_ONLY: "chat.steerTextOnly",
        COPILOT_DESKTOP_STEER_UNAVAILABLE: "chat.steerUnavailable",
        COPILOT_DESKTOP_STEER_UNCONFIRMED: "chat.steerUnconfirmed",
        COPILOT_DESKTOP_STEER_BUSY: "chat.steerBusy",
      }[error.code];
      if (messageKey) error.message = t(messageKey);
    }
    throw error;
  });
  if (session.harness === "copilot" && (result?.steered !== true || result.turnId !== expectedTurnId)) {
    throw new Error(t("chat.steerUnconfirmed"));
  }
  if (!isActiveSession(session.harness, session.id)) return;
  const uploaded = result?.images || [];
  const alreadyShown = uploaded.length && state.activeMessages.some((message) =>
    message.images?.some((image) => uploaded.some((input) => input.url === image.url)));
  if (uploaded.length && !alreadyShown) {
    transcriptRevision += 1;
    state.activeMessages.push({
      id: "steered-image-" + Date.now(),
      role: "user", text: prompt, turnId: expectedTurnId, images: uploaded,
      createdAtMs: Date.now(),
    });
    renderChatMessages();
  }
  scheduleFocusedRefresh();
  if (session.harness === "copilot") showToast(t("chat.steeredFeedback"));
}

async function sendMessage({
  harness,
  sessionId = "",
  cwd = "",
  prompt,
  model = "",
  mode = "",
  effort = "",
  collaborationMode = "",
  agyMode = "",
  thinking = "",
  sandbox = "",
  claudeMode = "",
  agyPermission = "",
  agentId = "",
  title = "",
  images,
  keepFocus = false,
  deferDesktopBusy = false,
}) {
  const cleanPrompt = String(prompt || "").trim();
  if ((!cleanPrompt && !images?.length) || !harness) return false;
  try {
    const res = await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/send", {
      method: "POST",
      body: JSON.stringify({
        sessionId: sessionId || undefined,
        cwd: cwd || undefined,
        prompt: cleanPrompt,
        model: model || undefined,
        mode: mode || undefined,
        reasoningEffort: effort || undefined,
        collaborationMode: collaborationMode || undefined,
        agyMode: agyMode || undefined,
        thinking: thinking || undefined,
        sandbox: sandbox || undefined,
        claudeMode: claudeMode || undefined,
        agyPermission: agyPermission || undefined,
        agentId: agentId || undefined,
        title: title || undefined,
        ...(images?.length ? { images } : {})
      })
    });
    const nextSessionId = res?.sessionId || sessionId;
    const queuedRun = harness === "copilot" && deferDesktopBusy && res?.runId ? { runId: res.runId } : null;
    if (queuedRun && followupQueue.completedBeforeAcknowledgement(sessionKeyOf(harness, nextSessionId), queuedRun.runId)) {
      return queuedRun;
    }
    const activeMatches = state.activeSession?.id === nextSessionId && state.activeSession?.harness === harness;
    if (keepFocus && !activeMatches) {
      upsertSessionSummary({ id: nextSessionId, harness, status: "running", updatedAtMs: Date.now() });
      renderRail();
      return queuedRun ?? true;
    }
    if (!activeMatches) {
      const summaryText = cleanPrompt || t("composer.imageMessage");
      const summary = {
        id: nextSessionId,
        harness,
        title: title || summaryText.slice(0, 64),
        preview: summaryText.slice(0, 120),
        cwd,
        model: res?.model || model,
        ...(res?.reasoningEffort ? { reasoningEffort: res.reasoningEffort } : {}),
        status: "running",
        updatedAtMs: Date.now(),
        createdAtMs: Date.now()
      };
      upsertSessionSummary(summary);
      await selectSession(harness, nextSessionId);
    }
    if (isActiveSession(harness, nextSessionId) &&
        (!res?.runId || state.activeTerminalTurn?.runId !== res.runId) &&
        (!state.activeRunId || !res?.runId || state.activeRunId === res.runId)) {
      transcriptRevision += 1;
      state.activeRunId = res?.runId || state.activeRunId;
      state.activeTurnId = res?.turnId || state.activeTurnId;
      state.activeTerminalTurn = null;
      if (res) applySessionModelReadback(state.activeSession, res);
      state.activeSession.status = "running";
      upsertSessionSummary({ ...state.activeSession, status: "running", updatedAtMs: Date.now() });
      renderRail();
      renderChatHeader();
      renderChatComposerState();
    }
    if (state.activeSession?.id === nextSessionId && state.activeSession?.harness === harness && res?.images?.length) {
      const sentUrls = res.images.map((image) => image.url);
      const exists = state.activeMessages.some((message) =>
        message.role === "user" && message.images?.some((image) => sentUrls.includes(image.url))
      );
      if (!exists) {
        transcriptRevision += 1;
        state.activeMessages.push({
          id: "image-message-" + (res.runId || Date.now()),
          role: "user",
          text: cleanPrompt,
          images: res.images,
          createdAtMs: Date.now()
        });
        renderChatMessages();
      }
    }
    return queuedRun ?? true;
  } catch (err) {
    if (deferDesktopBusy && err.code === "COPILOT_DESKTOP_BUSY") throw err;
    showToast(t("chat.sendFailed", { error: err?.message || String(err) }), "error");
    return false;
  }
}

async function interruptActiveRun() {
  if (!state.activeRunId) return;
  try {
    await apiFetch("/api/runs/" + encodeURIComponent(state.activeRunId) + "/interrupt", { method: "POST" });
    showToast(t("chat.interrupted"));
  } catch (err) {
    showToast(err?.message || String(err), "error");
  }
}

function upsertSessionSummary(patch) {
  if (!patch || !patch.harness || !patch.id) return;
  const idx = state.sessions.findIndex((s) => s.harness === patch.harness && s.id === patch.id);
  if (idx >= 0) {
    state.sessions[idx] = { ...state.sessions[idx], ...patch };
  } else {
    state.sessions.unshift(patch);
  }
}

async function togglePinSession(harness, sessionId) {
  const s = state.sessions.find((item) => item.harness === harness && item.id === sessionId);
  if (!s) return;
  try {
    await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId), {
      method: "PATCH",
      body: JSON.stringify({ pinned: !s.pinned })
    });
    s.pinned = !s.pinned;
    if (state.activeSession && state.activeSession.harness === harness && state.activeSession.id === sessionId) {
      state.activeSession.pinned = s.pinned;
    }
    renderRail();
  } catch (err) {
    showToast(err?.message || String(err), "error");
  }
}

function openRenameSessionModal(harness, sessionId) {
  const s = state.sessions.find((item) => item.harness === harness && item.id === sessionId) || state.activeSession;
  if (!s) return;
  openModal({
    title: t("rail.renamePrompt"),
    bodyHtml:
      '<form class="modal-form" data-rename-form="1">' +
        '<input class="field-input" type="text" name="title" required maxlength="120" value="' + escapeHtml(s.title || "") + '">' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
          '<button type="submit" class="btn btn-primary">' + escapeHtml(t("common.save")) + "</button>" +
        "</div>" +
      "</form>",
    onMount(root) {
      const form = root.querySelector("[data-rename-form]");
      const input = form?.elements?.title;
      if (input) input.focus();
      form?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const title = String(input?.value || "").trim();
        if (!title) return;
        try {
          const res = await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId), {
            method: "PATCH",
            body: JSON.stringify({ title })
          });
          const confirmedTitle = res?.session?.title || res?.meta?.title || res?.title || title;
          s.title = confirmedTitle;
          upsertSessionSummary({ harness, id: sessionId, title: confirmedTitle });
          if (state.activeSession && state.activeSession.harness === harness && state.activeSession.id === sessionId) {
            state.activeSession.title = confirmedTitle;
            renderChatHeader();
          }
          renderRail();
          closeModal();
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });
    }
  });
}

function openAssignGroupModal(harness, sessionId) {
  const s = state.sessions.find((item) => item.harness === harness && item.id === sessionId);
  if (!s) return;
  const options =
    '<option value="">' + escapeHtml(t("groups.none")) + "</option>" +
    state.groups
      .map((g) => '<option value="' + escapeHtml(g.id) + '"' + (s.groupId === g.id ? " selected" : "") + ">" + escapeHtml(g.name) + "</option>")
      .join("");

  openModal({
    title: t("groups.assignTitle"),
    bodyHtml:
      '<form class="modal-form" data-assign-group-form="1">' +
        '<select class="field-select" name="groupId">' + options + "</select>" +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
          '<button type="submit" class="btn btn-primary">' + escapeHtml(t("common.save")) + "</button>" +
        "</div>" +
      "</form>",
    onMount(root) {
      root.querySelector("[data-assign-group-form]")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const groupId = e.target.elements.groupId?.value || null;
        try {
          await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId), {
            method: "PATCH",
            body: JSON.stringify({ groupId })
          });
          s.groupId = groupId;
          renderRail();
          closeModal();
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });
    }
  });
}

function cleanupDeletedSessionLocalState(harness, sessionId) {
  const key = sessionKeyOf(harness, sessionId);
  if (key) {
    chatImages?.clearKey(key);
    followupQueue.clear(key, { force: true });
    chatSlashOverrides.delete(key);
    saveDraft(key, "");
  }
  state.pendingInteractions = state.pendingInteractions.filter(
    (item) => !(item.harness === harness && item.sessionId === sessionId)
  );
  state.sessions = state.sessions.filter(
    (item) => !(item.harness === harness && item.id === sessionId)
  );
  const wasCurrent = Boolean(
    state.activeSession &&
    state.activeSession.harness === harness &&
    state.activeSession.id === sessionId
  );
  if (wasCurrent) {
    state.activeSession = null;
    state.activeMessages = [];
    state.activeRunId = null;
    state.activeTurnId = null;
    state.activeTerminalTurn = null;
    state.activeNativeTurnDetail = null;
    state.activeCanReply = false;
    if (state.view === "workspace") {
      syncBrowserHash({ view: "workspace" });
    }
  }
  renderInteractionsBanner();
  syncAttentionUi();
  assistantView.syncLiveSessions();
  return wasCurrent;
}

function openDeleteSessionConfirm(harness, sessionId) {
  const s = state.sessions.find((item) => item.harness === harness && item.id === sessionId) || state.activeSession;
  const title = s?.title || sessionId;
  openModal({
    title: t("rail.action.delete"),
    bodyHtml:
      '<p class="modal-confirm-text">' + escapeHtml(t("rail.confirmDelete", { title })) + "</p>" +
      '<div class="modal-actions">' +
        '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
        '<button type="button" class="btn btn-danger" data-confirm-del-session="1">' + escapeHtml(t("common.delete")) + "</button>" +
      "</div>",
    onMount(root) {
      root.querySelector("[data-confirm-del-session]")?.addEventListener("click", async () => {
        try {
          await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId), {
            method: "DELETE"
          });
          cleanupDeletedSessionLocalState(harness, sessionId);
          closeModal();
          showToast(t("rail.deleted"));
          renderRail();
          renderWorkspaceStage();
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });
    }
  });
}

/* Groups & Quick Commands CRUD Modals */
function openManageGroupsModal() {
  const renderList = () => {
    if (!state.groups.length) return '<div class="panel-empty">' + escapeHtml(t("groups.empty")) + "</div>";
    return state.groups
      .map((g) => (
        '<div class="entity-card-head" style="padding:8px 0;border-bottom:1px solid var(--border)">' +
          '<span>' + escapeHtml((g.icon ? g.icon + " " : "") + g.name) + ' <span class="meta-muted">(' + (g.memberCount || 0) + ")</span></span>" +
          '<button type="button" class="btn btn-ghost btn-xs is-danger-text" data-del-group="' + escapeHtml(g.id) + '">' + escapeHtml(t("groups.delete")) + "</button>" +
        "</div>"
      ))
      .join("");
  };

  openModal({
    title: t("groups.title"),
    bodyHtml:
      '<form class="modal-form" data-add-group-form="1">' +
        '<div class="composer-input-row">' +
          '<input class="field-input" type="text" name="name" required maxlength="32" placeholder="' + escapeHtml(t("groups.namePlaceholder")) + '">' +
          '<button type="submit" class="btn btn-primary">' + escapeHtml(t("groups.add")) + "</button>" +
        "</div>" +
      "</form>" +
      '<div id="groupsModalList" style="margin-top:14px">' + renderList() + "</div>",
    onMount(root) {
      root.querySelector("[data-add-group-form]")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const name = String(e.target.elements.name?.value || "").trim();
        if (!name) return;
        try {
          const res = await apiFetch("/api/groups", { method: "POST", body: JSON.stringify({ name }) });
          state.groups = Array.isArray(res?.groups) ? res.groups : [...state.groups, res.group || res].filter(Boolean);
          e.target.reset();
          const listEl = root.querySelector("#groupsModalList");
          if (listEl) listEl.innerHTML = renderList();
          renderRail();
          showToast(t("groups.saved"));
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });

      root.addEventListener("click", async (e) => {
        const delBtn = e.target.closest("[data-del-group]");
        if (!delBtn) return;
        const id = delBtn.getAttribute("data-del-group");
        try {
          await apiFetch("/api/groups/" + encodeURIComponent(id), { method: "DELETE" });
          state.groups = state.groups.filter((g) => g.id !== id);
          const listEl = root.querySelector("#groupsModalList");
          if (listEl) listEl.innerHTML = renderList();
          renderRail();
          showToast(t("groups.removed"));
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });
    }
  });
}

function openQuickCommandsModal() {
  const renderList = () => {
    if (!state.quickCommands.length) return '<div class="panel-empty">' + escapeHtml(t("quickCmd.empty")) + "</div>";
    const lang = getLang();
    return state.quickCommands
      .map((qc) => {
        const label = pickLocalized(qc.labelI18n || qc.label, lang);
        const prompt = pickLocalized(qc.promptI18n || qc.prompt, lang);
        return (
          '<div class="entity-card" style="margin-bottom:8px">' +
            '<div class="entity-card-head">' +
              '<strong>' + escapeHtml(label) + "</strong>" +
              '<div class="view-header-actions">' +
                '<button type="button" class="btn btn-secondary btn-xs" data-qc-use="' + escapeHtml(prompt) + '">' + escapeHtml(t("quickCmd.insert")) + "</button>" +
                '<button type="button" class="btn btn-ghost btn-xs is-danger-text" data-qc-del="' + escapeHtml(qc.id) + '">' + escapeHtml(t("common.delete")) + "</button>" +
              "</div>" +
            "</div>" +
            '<p class="entity-desc">' + escapeHtml(prompt) + "</p>" +
          "</div>"
        );
      })
      .join("");
  };

  openModal({
    title: t("quickCmd.title"),
    bodyHtml:
      '<form class="modal-form" data-qc-form="1">' +
        '<input class="field-input" type="text" name="label" required placeholder="' + escapeHtml(t("quickCmd.labelPlaceholder")) + '">' +
        '<textarea class="field-textarea" rows="2" name="prompt" required placeholder="' + escapeHtml(t("quickCmd.promptPlaceholder")) + '"></textarea>' +
        '<div class="modal-actions"><button type="submit" class="btn btn-primary btn-sm">' + escapeHtml(t("quickCmd.add")) + "</button></div>" +
      "</form>" +
      '<div id="qcModalList" style="margin-top:14px">' + renderList() + "</div>",
    onMount(root) {
      root.querySelector("[data-qc-form]")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const label = String(e.target.elements.label?.value || "").trim();
        const prompt = String(e.target.elements.prompt?.value || "").trim();
        if (!label || !prompt) return;
        try {
          const res = await apiFetch("/api/quick-commands", { method: "POST", body: JSON.stringify({ label, prompt }) });
          if (Array.isArray(res?.commands)) state.quickCommands = res.commands;
          e.target.reset();
          const listEl = root.querySelector("#qcModalList");
          if (listEl) listEl.innerHTML = renderList();
          renderLaunchpad();
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });

      root.addEventListener("click", async (e) => {
        const useBtn = e.target.closest("[data-qc-use]");
        if (useBtn) {
          const text = useBtn.getAttribute("data-qc-use") || "";
          closeModal();
          const targetInput = state.activeSession ? $("chatInput") : $("lpPromptInput");
          if (targetInput) {
            targetInput.value = text;
            targetInput.focus();
          }
          return;
        }
        const delBtn = e.target.closest("[data-qc-del]");
        if (delBtn) {
          const id = delBtn.getAttribute("data-qc-del");
          try {
            const res = await apiFetch("/api/quick-commands/" + encodeURIComponent(id), { method: "DELETE" });
            state.quickCommands = Array.isArray(res?.commands) ? res.commands : state.quickCommands.filter((c) => c.id !== id);
            const listEl = root.querySelector("#qcModalList");
            if (listEl) listEl.innerHTML = renderList();
            renderLaunchpad();
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        }
      });
    }
  });
}

/* Cross-Harness Handoff & Relay Modal */
function openHandoffModal() {
  const s = state.activeSession;
  if (!s) return;
  openCrossHarnessSheet({
    activeSession: s,
    activeMessages: state.activeMessages,
    adapters: state.adapters,
    models: state.models,
    apiFetch,
    openModal,
    closeModal,
    showToast,
    onInsertPrompt(text) {
      const input = $("chatInput");
      if (input && text) {
        input.value = (input.value ? input.value + "\n\n" : "") + text;
        autoGrowTextarea(input);
        input.focus();
      }
    },
    async onOpenSession(harness, sessionId) {
      await selectSession(harness, sessionId);
    },
    async onLinksUpdated() {
      try {
        const linksRes = await apiFetch("/api/cross-harness/links");
        if (Array.isArray(linksRes?.links)) {
          state.links = linksRes.links;
          renderChatLineage();
        }
      } catch {}
    }
  });
}

/* Cmd/Ctrl+K Command Palette */
function openCommandPalette() {
  let query = "";
  let activeIdx = 0;
  let flatEntries = [];

  function buildItems() {
    const q = query.trim().toLowerCase();
    const actions = [
      { section: t("palette.section.actions"), title: t("palette.action.assistant"), sub: "", run: () => switchView("assistant") },
      { section: t("palette.section.actions"), title: t("palette.action.newChat"), sub: "", run: () => { state.activeSession = null; switchView("workspace"); } },
      { section: t("palette.section.actions"), title: t("palette.action.discovery"), sub: "", run: () => switchView("discovery") },
      { section: t("palette.section.actions"), title: t("palette.action.skills"), sub: "", run: () => switchView("skills") },
      { section: t("palette.section.actions"), title: t("palette.action.memory"), sub: "", run: () => switchView("memory") },
      { section: t("palette.section.actions"), title: t("palette.action.diff"), sub: "", run: () => diffDrawer.open(state.activeSession?.cwd || state.workspaces[0] || "") },
      { section: t("palette.section.actions"), title: t("palette.action.qr"), sub: "", run: () => discoveryView.openQrModal() },
      { section: t("palette.section.actions"), title: t("palette.action.rescan"), sub: "", run: () => { switchView("discovery"); discoveryView.rescan(true); } },
      { section: t("palette.section.actions"), title: t("palette.action.rebuildMemory"), sub: "", run: () => { switchView("memory"); memoryView.rebuildMemory(); } },
      { section: t("palette.section.actions"), title: t("palette.action.toggleTheme"), sub: "", run: () => applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light") },
      { section: t("palette.section.actions"), title: t("palette.action.toggleLang"), sub: "", run: () => toggleLang() }
    ];

    const sessionItems = state.sessions.slice(0, 20).map((s) => ({
      section: t("palette.section.sessions"),
      title: s.title || s.id,
      sub: s.harness + (s.cwd ? " · " + shortenHomePath(s.cwd) : ""),
      run: () => selectSession(s.harness, s.id)
    }));

    const harnessItems = state.adapters.filter((a) => a.available).map((a) => ({
      section: t("palette.section.harnesses"),
      title: a.name || a.id,
      sub: a.remote ? (a.nodeName || t("status.remote")) : t("status.local"),
      run: () => {
        state.selectedLaunchHarness = a.id;
        state.activeSession = null;
        switchView("workspace");
        renderLaunchpad();
      }
    }));

    const lang = getLang();
    const quickItems = state.quickCommands.map((qc) => {
      const label = pickLocalized(qc.labelI18n || qc.label, lang);
      const prompt = pickLocalized(qc.promptI18n || qc.prompt, lang);
      return {
        section: t("palette.section.commands"),
        title: label,
        sub: prompt.slice(0, 80),
        run: () => {
          switchView("workspace");
          const targetInput = state.activeSession ? $("chatInput") : $("lpPromptInput");
          if (targetInput) {
            targetInput.value = prompt;
            if (state.activeSession) autoGrowTextarea(targetInput);
            targetInput.focus();
          }
        }
      };
    });

    const all = [...actions, ...sessionItems, ...harnessItems, ...quickItems];
    return q
      ? all.filter((item) => (item.title + " " + item.sub).toLowerCase().includes(q))
      : all;
  }

  openModal({
    title: t("nav.commandPalette"),
    bodyHtml:
      '<div class="palette-wrap">' +
        '<input class="field-input" type="search" id="paletteInput" autocomplete="off" placeholder="' + escapeHtml(t("palette.placeholder")) + '">' +
        '<div class="palette-list" id="paletteList"></div>' +
      "</div>",
    onMount(root) {
      const input = root.querySelector("#paletteInput");
      const listEl = root.querySelector("#paletteList");

      const draw = () => {
        flatEntries = buildItems();
        if (activeIdx >= flatEntries.length) activeIdx = 0;
        if (!flatEntries.length) {
          listEl.innerHTML = '<div class="panel-empty">' + escapeHtml(t("palette.empty")) + "</div>";
          return;
        }
        let lastSection = "";
        listEl.innerHTML = flatEntries
          .map((item, idx) => {
            const heading = item.section !== lastSection
              ? '<div class="palette-section-label">' + escapeHtml(item.section) + "</div>"
              : "";
            lastSection = item.section;
            return (
              heading +
              '<button type="button" class="palette-item' + (idx === activeIdx ? " is-active" : "") + '" data-palette-idx="' + idx + '">' +
                '<span class="palette-item-title">' + escapeHtml(item.title) + "</span>" +
                (item.sub ? '<span class="palette-item-sub">' + escapeHtml(item.sub) + "</span>" : "") +
              "</button>"
            );
          })
          .join("");
      };

      const execute = (idx) => {
        const entry = flatEntries[idx];
        if (!entry) return;
        closeModal();
        entry.run();
      };

      draw();
      input?.focus();

      input?.addEventListener("input", () => {
        query = input.value;
        activeIdx = 0;
        draw();
      });

      input?.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          if (flatEntries.length) {
            activeIdx = (activeIdx + 1) % flatEntries.length;
            draw();
          }
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          if (flatEntries.length) {
            activeIdx = (activeIdx - 1 + flatEntries.length) % flatEntries.length;
            draw();
          }
        } else if (e.key === "Enter" && flatEntries.length) {
          e.preventDefault();
          execute(activeIdx);
        }
      });

      listEl?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-palette-idx]");
        if (!btn) return;
        execute(Number(btn.getAttribute("data-palette-idx")));
      });
    }
  });
}

/* SSE Live Streaming with afterSeq Replay */
function applyTerminalReply(evt) {
  const reply = stripRawProtocolNoise(evt.reply);
  const lastUserIndex = state.activeMessages.findLastIndex((message) => message.role === "user");
  const messages = state.activeMessages.slice(lastUserIndex + 1).filter((message) => message.role === "assistant");
  const identified = evt.assistantMessageId && messages.find((message) => message.id === evt.assistantMessageId);
  const existing = identified || messages.findLast((message) => (
    (evt.runId && message.runId === evt.runId) ||
    (evt.turnId && message.turnId === evt.turnId)
  ));
  if (existing) {
    if (reply) existing.text = reply;
    if (existing.status === "running" || reply) existing.status = evt.type === "turn.error" ? "error" : "completed";
  } else if (reply && !messages.some((message) => stripRawProtocolNoise(message.text) === reply)) {
    state.activeMessages.push({
      id: evt.assistantMessageId || "terminal_" + (evt.runId || evt.turnId || evt.seq || Date.now()),
      role: "assistant",
      text: reply,
      status: "completed",
      runId: evt.runId,
      turnId: evt.turnId,
      createdAtMs: evt.timestampMs || Date.now(),
    });
  }
}

function handleSsePayload(evt) {
  if (!evt || typeof evt !== "object") return;
  const type = evt.type || "";
  const reconnect = state.lastEventSeq > 0;
  const seq = Number(evt.seq);
  if (seq > 0 && Number.isSafeInteger(seq)) {
    if (type !== "hello" && seq <= state.lastEventSeq) return;
    state.lastEventSeq = Math.max(state.lastEventSeq, seq);
  }

  if (type === "hello") {
    if (evt.replayReset) {
      state.lastEventSeq = Number(evt.seq) || 0;
      scheduleBootstrapRefresh(0);
      if (state.view === "assistant") void assistantView.activate({ force: true }).catch(() => {});
    }
    if ((reconnect || evt.replayReset) && state.activeSession && state.view === "workspace") {
      // Unsequenced native updates are not replayed. Refresh without clearing chat.
      scheduleFocusedRefresh({ reconcileRun: true });
    }
    if (evt.clientId) {
      sseClientId = String(evt.clientId);
      reportFocus();
    }
    return;
  }

  if (type.startsWith("assistant.")) {
    assistantView.handleSseEvent(evt);
    return;
  }

  const isCurrentSession =
    state.activeSession &&
    evt.harness === state.activeSession.harness &&
    evt.sessionId === state.activeSession.id;

  if (type === "session.native.updated") {
    if (isCurrentSession) scheduleFocusedRefresh();
    return;
  }

  if (type === "turn.started") {
    if (isCurrentSession && evt.runId && state.activeTerminalTurn?.runId === evt.runId) return;
    upsertSessionSummary({
      id: evt.sessionId,
      harness: evt.harness,
      status: "running",
      activeTurnId: evt.turnId || undefined,
      activeRunId: evt.runId || undefined,
      progressText: evt.progressText || "",
      model: evt.model || undefined,
      updatedAtMs: evt.timestampMs || Date.now()
    });
    syncAttentionUi();
    if (isCurrentSession) {
      transcriptRevision += 1;
      applySessionModelReadback(state.activeSession, evt);
      state.activeSession.status = "running";
      state.activeRunId = evt.runId || state.activeRunId;
      state.activeTurnId = evt.turnId || state.activeTurnId;
      state.activeTerminalTurn = null;
      state.activeNativeTurnDetail = null;
      renderChatHeader();
      renderChatComposerState();
    }
    renderRail();
    assistantView.syncLiveSessions();
    return;
  }

  const isCurrentRun = isCurrentSession && (!evt.runId || !state.activeRunId || evt.runId === state.activeRunId);
  if (type === "message.created" && evt.message) {
    if (isCurrentRun) {
      transcriptRevision += 1;
      const idx = state.activeMessages.findIndex((m) => m.id === evt.message.id);
      const message = { ...evt.message, ...(evt.runId ? { runId: evt.runId } : {}) };
      if (idx >= 0) {
        state.activeMessages[idx] = { ...state.activeMessages[idx], ...message };
      } else {
        state.activeMessages.push(message);
      }
      renderChatMessages();
    }
    return;
  }

  if (type === "message.delta") {
    if (isCurrentRun) {
      transcriptRevision += 1;
      const msgId = evt.messageId || evt.message?.id || "";
      let target = msgId ? state.activeMessages.find((m) => m.id === msgId) : null;
      if (!target) {
        target = {
          id: msgId || ("stream_" + Date.now()),
          role: evt.role || "assistant",
          text: "",
          status: "running",
          runId: evt.runId,
          createdAtMs: Date.now()
        };
        state.activeMessages.push(target);
      }
      if (typeof evt.text === "string") {
        target.text = evt.text;
      } else if (typeof evt.delta === "string") {
        target.text = String(target.text || "") + evt.delta;
      }
      if (evt.runId) target.runId = evt.runId;
      renderChatMessages();
    }
    return;
  }

  if (type === "message.completed" && (evt.message || evt.messageId)) {
    if (isCurrentRun) {
      transcriptRevision += 1;
      const msgId = evt.message?.id || evt.messageId;
      const idx = state.activeMessages.findIndex((m) => m.id === msgId);
      const message = { ...evt.message, ...(evt.runId ? { runId: evt.runId } : {}) };
      if (idx >= 0) {
        state.activeMessages[idx] = {
          ...state.activeMessages[idx],
          ...message,
          status: evt.message?.status || "completed"
        };
      } else if (evt.message) {
        state.activeMessages.push(message);
      }
      renderChatMessages();
    }
    return;
  }

  if (type === "turn.completed" || type === "turn.error" || type === "turn.interrupted") {
    const nextStatus = type === "turn.error" || evt.status === "error" ? "error" : "idle";
    const eventSessionKey = evt.harness && evt.sessionId ? sessionKeyOf(evt.harness, evt.sessionId) : "";
    const prevSession = state.sessions.find((s) => s.harness === evt.harness && s.id === evt.sessionId);
    const activeRunId = isCurrentSession ? state.activeRunId : prevSession?.activeRunId;
    if (evt.runId && activeRunId && evt.runId !== activeRunId) return;
    if (isCurrentSession && evt.runId && state.activeTerminalTurn?.runId === evt.runId) {
      if (evt.reply) {
        transcriptRevision += 1;
        applyTerminalReply(evt);
        renderChatMessages();
      }
      return;
    }
    upsertSessionSummary({
      id: evt.sessionId,
      harness: evt.harness,
      status: nextStatus,
      activeTurnId: null,
      activeRunId: null,
      progressText: "",
      updatedAtMs: Date.now(),
      unread: !isCurrentSession
    });
    attentionCtrl.onStatusTransition(
      { ...(prevSession || { harness: evt.harness, id: evt.sessionId }), status: nextStatus },
      prevSession?.status || "running",
      nextStatus
    );
    syncAttentionUi();
    if (isCurrentSession) {
      transcriptRevision += 1;
      applyTerminalReply(evt);
      state.activeSession.status = nextStatus;
      state.activeRunId = null;
      state.activeTurnId = null;
      state.activeTerminalTurn = {
        id: evt.turnId,
        runId: evt.runId,
        status: type.slice("turn.".length),
        endedAtMs: evt.timestampMs,
        transcriptConfirmed: false,
      };
      renderChatHeader();
      renderChatMessages();
      renderChatComposerState();
      if (type === "turn.completed") scheduleFocusedRefresh();
    }
    if (eventSessionKey) {
      if (type === "turn.error") {
        followupQueue.pauseOnError(evt.error || t("status.error"), eventSessionKey);
      } else if (type === "turn.interrupted") {
        if (!followupQueue.isSending(eventSessionKey)) {
          followupQueue.pauseOnError(evt.error || t("orca.queue.pausedInterrupted"), eventSessionKey);
        }
      } else if (type === "turn.completed") {
        void followupQueue.onTurnComplete({ sessionKey: eventSessionKey, runId: evt.runId });
      }
    }
    renderRail();
    assistantView.syncLiveSessions();
    return;
  }

  if (type === "interaction.created" && evt.interaction) {
    const item = evt.interaction;
    state.pendingInteractions = [
      ...state.pendingInteractions.filter((i) => i.requestId !== item.requestId),
      item
    ];
    upsertSessionSummary({
      id: item.sessionId,
      harness: item.harness,
      status: "waiting_input",
      ...(evt.runId ? { activeRunId: evt.runId } : {}),
      progressText: item.title || item.summary || ""
    });
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderInteractionDock();
    assistantView.syncLiveSessions();
    return;
  }

  if (type === "interaction.resolved") {
    const reqId = evt.requestId || evt.interaction?.requestId;
    const prevItem = reqId ? state.pendingInteractions.find((i) => i.requestId === reqId) : null;
    if (reqId) {
      state.pendingInteractions = state.pendingInteractions.filter((i) => i.requestId !== reqId);
    }
    const targetHarness = evt.harness || evt.interaction?.harness || prevItem?.harness || "";
    const targetSessionId = evt.sessionId || evt.interaction?.sessionId || prevItem?.sessionId || "";
    if (targetHarness && targetSessionId) {
      const stillPending = state.pendingInteractions.some(
        (i) => i.harness === targetHarness && i.sessionId === targetSessionId
      );
      const sess = state.sessions.find((s) => s.harness === targetHarness && s.id === targetSessionId);
      if (!stillPending && sess?.status === "waiting_input") {
        upsertSessionSummary({ id: targetSessionId, harness: targetHarness, status: "running", progressText: "" });
      }
    }
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderInteractionDock();
    assistantView.syncLiveSessions();
    return;
  }

  if (type === "discovery.updated" && evt.discovery) {
    state.discovery = evt.discovery;
    if (state.view === "discovery") discoveryView.render();
    scheduleBootstrapRefresh(250);
    return;
  }

  if (type === "session.updated") {
    if (evt.session) {
      upsertSessionSummary(evt.session);
    } else if (evt.harness && evt.sessionId && evt.meta) {
      upsertSessionSummary({
        harness: evt.harness,
        id: evt.sessionId,
        ...(evt.meta.title ? { title: evt.meta.title } : {}),
        ...(evt.meta.pinned !== undefined ? { pinned: Boolean(evt.meta.pinned) } : {}),
        ...(evt.meta.groupId !== undefined ? { groupId: evt.meta.groupId } : {})
      });
    }
    if (isCurrentSession && (evt.session || evt.meta?.title)) {
      if (evt.session?.nativeSessionId) {
        const { nativeSessionId, nativeClient, nativeResumeMode, nativeAttachId, nativeDesktopCommand } = evt.session;
        Object.assign(state.activeSession, { nativeSessionId, nativeClient, nativeResumeMode, nativeAttachId, nativeDesktopCommand });
      }
      if (evt.session) applySessionModelReadback(state.activeSession, evt.session);
      if (evt.session?.title || evt.meta?.title) state.activeSession.title = evt.session?.title || evt.meta.title;
      renderChatHeader();
    }
    if (isCurrentSession && evt.session?.status === "idle" && !state.activeRunId) {
      scheduleFocusedRefresh();
    }
    renderRail();
    assistantView.syncLiveSessions();
    return;
  }

  if (type === "session.deleted" && evt.harness && evt.sessionId) {
    const wasCurrent = cleanupDeletedSessionLocalState(evt.harness, evt.sessionId);
    if (wasCurrent) {
      renderWorkspaceStage();
    }
    renderRail();
    return;
  }

  if (type === "memory.updated") {
    if (state.view === "memory") memoryView.loadOverview();
    skillsView.loadSkills({ silent: state.view !== "skills" });
  }
}

function stopSse() {
  clearTimeout(sseReconnectTimer);
  clearTimeout(bootstrapRefreshTimer);
  if (eventSource) {
    try { eventSource.close(); } catch {}
    eventSource = null;
  }
}

function connectSse() {
  stopSse();
  if (typeof EventSource === "undefined") return;
  state.sseStatus = "connecting";
  renderSseStatus();

  const url = "/api/events?afterSeq=" + encodeURIComponent(String(state.lastEventSeq || 0));
  const es = new EventSource(url);
  eventSource = es;

  es.onopen = () => {
    if (eventSource !== es) return;
    sseBackoffMs = 1000;
    state.sseStatus = "live";
    renderSseStatus();
  };

  es.onmessage = (e) => {
    if (eventSource !== es || !e.data) return;
    try {
      handleSsePayload(JSON.parse(e.data));
    } catch {}
  };

  es.onerror = () => {
    if (eventSource !== es) return;
    state.sseStatus = navigator.onLine === false ? "offline" : "connecting";
    renderSseStatus();
    try { es.close(); } catch {}
    eventSource = null;
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = setTimeout(() => {
      sseBackoffMs = Math.min(15000, Math.round(sseBackoffMs * 1.6));
      connectSse();
    }, sseBackoffMs);
  };
}

/* Auth Flow */
function showAuthOverlay(visible) {
  const overlay = $("authOverlay");
  if (overlay) overlay.hidden = !visible;
  if (visible) {
    const input = $("authUsername");
    if (input) input.focus();
  }
}

async function bootApp() {
  try {
    const authStatus = await apiFetch("/api/auth/status");
    if (authStatus?.defaultLang) {
      applyDefaultLang(authStatus.defaultLang);
      updateLangButton();
    }
    state.auth = { ...state.auth, ...authStatus };
    const logoutBtn = $("btnLogout");
    if (logoutBtn) logoutBtn.hidden = !state.auth.authRequired;

    if (state.auth.authRequired && !state.auth.authenticated) {
      showAuthOverlay(true);
      return;
    }
    showAuthOverlay(false);
    const boot = await apiFetch("/api/bootstrap");
    const serverDefaultLang = boot?.defaultLang || boot?.config?.defaultLang;
    if (serverDefaultLang) {
      applyDefaultLang(serverDefaultLang);
      updateLangButton();
    }
    applyBootstrap(boot);
    connectSse();
    if (window.location.hash && window.location.hash.length > 1) {
      await applyHashRoute(window.location.hash);
    }
  } catch (err) {
    showToast(err?.message || String(err), "error");
  }
}

/* Event Wiring */
function bindEvents() {
  $("chatMetaChips")?.addEventListener("click", (event) => {
    if (!event.target.closest("[data-native-session]")) return;
    const session = state.activeSession;
    if (!session?.nativeSessionId || !session.nativeClient) return;
    const clients = { codex: "Codex", antigravity: "Antigravity", "claude-code": "Claude Code",
      copilot: "GitHub Copilot CLI", openclaw: "OpenClaw", "gemini-cli": "Gemini CLI" };
    const client = clients[session.nativeClient] || session.nativeClient;
    const showId = (session.nativeClient === "openclaw" && session.sessionKey) || session.nativeSessionId;
    const hasAttachCommand = session.nativeClient === "claude-code" && /^[a-f0-9]{8}$/i.test(session.nativeAttachId || "");
    const isUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(showId);
    const desktopCommand = isUuid && session.nativeClient === "claude-code" && session.nativeDesktopCommand
      ? "claude --desktop --resume " + showId : "";
    const copilotCommand = isUuid && session.nativeClient === "copilot" ? "copilot --resume=" + showId : "";
    const copyValue = hasAttachCommand ? "claude attach " + session.nativeAttachId : desktopCommand || copilotCommand || showId;
    openModal({
      title: t("chat.nativeSession"),
      subtitle: t(session.nativeResumeMode === "shared" ? "chat.nativeShared" : "chat.nativeAfterTurn", { client }),
      bodyHtml: '<p><code class="inline-url">' + escapeHtml(copyValue) + "</code></p>" +
        '<button type="button" class="btn btn-primary" data-copy-native-session>' +
        escapeHtml(t(copyValue === showId ? "chat.copyNativeId" : "chat.copyAttachCommand")) + "</button>",
      onMount(root) {
        root.querySelector("[data-copy-native-session]")?.addEventListener("click", async () => {
          const ok = await copyTextToClipboard(copyValue);
          showToast(ok ? t("chat.copied") : t("chat.copyFailed"), ok ? "info" : "error");
        });
      }
    });
  });
  // Topbar & navigation
  $("btnToggleDrawer")?.addEventListener("click", () => {
    if (state.view === "assistant") {
      assistantView.toggleDrawer();
      return;
    }
    setDrawerOpen(!state.drawerOpen);
  });
  $("btnCloseDrawer")?.addEventListener("click", () => setDrawerOpen(false));
  $("railBackdrop")?.addEventListener("click", () => setDrawerOpen(false));
  $("btnBrandHome")?.addEventListener("click", () => {
    state.activeSession = null;
    switchView("workspace");
  });

  for (const tabBtn of document.querySelectorAll("[data-view-tab]")) {
    tabBtn.addEventListener("click", () => switchView(tabBtn.getAttribute("data-view-tab") || "workspace"));
  }

  $("btnTopbarQr")?.addEventListener("click", () => discoveryView.openQrModal());
  $("btnCommandPalette")?.addEventListener("click", () => openCommandPalette());
  $("btnInteractionsBanner")?.addEventListener("click", () => openGlobalInteractionsModal());
  $("sseStatusPill")?.addEventListener("click", () => {
    if (state.auth.authenticated) connectSse();
  });
  $("btnActivityPopover")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setActivityPopoverOpen(!state.activityPopoverOpen);
  });
  document.addEventListener("click", (e) => {
    if (state.activityPopoverOpen && !e.target.closest("#activityBellWrap")) {
      setActivityPopoverOpen(false);
    }
  });
  $("btnLangToggle")?.addEventListener("click", () => toggleLang());
  $("btnAuthLangToggle")?.addEventListener("click", () => toggleLang());
  $("btnThemeToggle")?.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  });

  $("btnLogout")?.addEventListener("click", async () => {
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch {}
    stopSse();
    clearSensitiveLocalState();
    renderRail();
    renderWorkspaceStage();
    showAuthOverlay(true);
    showToast(t("auth.loggedOut"));
  });

  // Auth form
  $("authForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const errBox = $("authError");
    const submitBtn = $("authSubmitBtn");
    if (errBox) errBox.hidden = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = t("auth.signingIn");
    }
    try {
      await apiFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          username: String(form.elements.username?.value || "").trim(),
          password: String(form.elements.password?.value || "")
        })
      });
      form.reset();
      showAuthOverlay(false);
      await bootApp();
    } catch (err) {
      if (errBox) {
        errBox.textContent = err?.message || t("auth.error");
        errBox.hidden = false;
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = t("auth.submit");
      }
    }
  });

  // Session rail controls
  $("btnRefreshSessions")?.addEventListener("click", async () => {
    try {
      const boot = await apiFetch("/api/bootstrap");
      applyBootstrap(boot, { preserveChatDom: true });
    } catch (err) {
      showToast(err?.message || String(err), "error");
    }
  });
  $("btnToggleFoldAll")?.addEventListener("click", () => {
    state.railFoldAll = !state.railFoldAll;
    const btn = $("btnToggleFoldAll");
    if (btn) btn.setAttribute("aria-pressed", state.railFoldAll ? "true" : "false");
    const railListEl = $("railSessionList");
    if (railListEl) {
      for (const sec of railListEl.querySelectorAll(".rail-section")) {
        sec.classList.toggle("is-collapsed", state.railFoldAll);
      }
    }
  });
  $("btnNewSession")?.addEventListener("click", () => {
    state.activeSession = null;
    switchView("workspace");
    if (window.innerWidth <= 1024) setDrawerOpen(false);
    $("lpPromptInput")?.focus();
  });

  $("railSearchInput")?.addEventListener("input", (e) => {
    state.railSearch = e.target.value;
    renderRail();
  });

  $("railHarnessPills")?.addEventListener("click", (e) => {
    const pill = e.target.closest("[data-harness-filter]");
    if (!pill) return;
    state.railHarnessFilter = pill.getAttribute("data-harness-filter") || "all";
    renderRail();
  });

  $("railGroupMode")?.addEventListener("change", (e) => {
    state.railGroupMode = e.target.value;
    writeStorage(GROUP_MODE_KEY, state.railGroupMode);
    renderRail();
  });

  $("btnManageGroups")?.addEventListener("click", () => openManageGroupsModal());

  $("railSessionList")?.addEventListener("click", (e) => {
    const secHead = e.target.closest(".rail-section-head");
    if (secHead) {
      secHead.closest(".rail-section")?.classList.toggle("is-collapsed");
      return;
    }
    const itemEl = e.target.closest("[data-session-id]");
    if (!itemEl) return;
    const harness = itemEl.getAttribute("data-session-harness");
    const sid = itemEl.getAttribute("data-session-id");
    const actBtn = e.target.closest("[data-session-action]");
    if (actBtn) {
      const action = actBtn.getAttribute("data-session-action");
      if (action === "pin") togglePinSession(harness, sid);
      if (action === "rename") openRenameSessionModal(harness, sid);
      if (action === "group") openAssignGroupModal(harness, sid);
      if (action === "delete") openDeleteSessionConfirm(harness, sid);
      return;
    }
    if (e.target.closest("[data-select-session]")) {
      selectSession(harness, sid);
    }
  });

  // Launchpad
  $("btnLaunchpadOpenDiscovery")?.addEventListener("click", () => switchView("discovery"));
  $("btnManageQuickCommands")?.addEventListener("click", () => openQuickCommandsModal());

  $("launchpadAdapters")?.addEventListener("click", (e) => {
    const card = e.target.closest("[data-select-adapter]");
    if (!card || card.disabled) return;
    state.selectedLaunchHarness = card.getAttribute("data-select-adapter") || "";
    lpSlashOverrides = {};
    renderLaunchpad();
  });
  $("lpModeSelect")?.addEventListener("change", () => clearComposerPolicyOverrides(false));
  $("chatModeSelect")?.addEventListener("change", () => clearComposerPolicyOverrides(true));
  $("lpModelSelect")?.addEventListener("change", () => {
    clearComposerThinkingOverride(false);
    populateEffortSelect(false);
  });
  $("lpAgentSelect")?.addEventListener("change", () => {
    if ($("lpModelSelect")?.value) return;
    clearComposerThinkingOverride(false);
    populateEffortSelect(false);
  });
  $("chatModelSelect")?.addEventListener("change", (event) => {
    event.target.dataset.override = event.target.value;
    clearComposerThinkingOverride(true);
    populateEffortSelect(true);
    renderChatComposerState();
  });
  $("lpEffortSelect")?.addEventListener("change", () => clearComposerThinkingOverride(false));
  $("chatEffortSelect")?.addEventListener("change", () => {
    clearComposerThinkingOverride(true);
    renderChatComposerState();
  });

  $("lpStarters")?.addEventListener("click", (e) => {
    const card = e.target.closest("[data-use-starter]");
    if (!card) return;
    const input = $("lpPromptInput");
    if (input) {
      input.value = card.getAttribute("data-use-starter") || "";
      input.focus();
    }
  });

  $("lpQuickCommands")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-use-quick-cmd]");
    if (!btn) return;
    const input = $("lpPromptInput");
    if (input) {
      input.value = btn.getAttribute("data-use-quick-cmd") || "";
      input.focus();
    }
  });

  $("lpSlashBtn")?.addEventListener("click", () => lpAssist.insertTriggerChar("/"));
  $("lpAtBtn")?.addEventListener("click", () => lpAssist.insertTriggerChar("@"));
  $("lpSkillBtn")?.addEventListener("click", () => lpAssist.insertTriggerChar("$"));

  lpPromptHistory.attach($("lpPromptInput"), { isSuspended: () => lpAssist.isOpen() });
  chatPromptHistory.attach($("chatInput"), { isSuspended: () => chatAssist.isOpen() });

  bindComposerEnter($("lpPromptInput"), $("launchpadForm"), { handleKeyDown: lpAssist.handleKeyDown });

  launchImages = mountComposerImages({
    button: $("lpImageBtn"),
    input: $("lpImageInput"),
    previews: $("lpImagePreviews"),
    textarea: $("lpPromptInput"),
    dropTarget: $("launchpadForm"),
    getKey: () => state.selectedLaunchHarness,
    getSupport: () => getAdapter(state.selectedLaunchHarness)?.supportsImageInput === true,
    notify: showToast
  });
  chatImages = mountComposerImages({
    button: $("chatImageBtn"),
    input: $("chatImageInput"),
    previews: $("chatImagePreviews"),
    textarea: $("chatInput"),
    dropTarget: $("chatComposerForm"),
    getKey: () => state.activeSession ? sessionKeyOf(state.activeSession) : "",
    getSupport: () => state.activeCanReply && getAdapter(state.activeSession?.harness)?.supportsImageInput === true,
    notify: showToast
  });

  $("launchpadForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const promptEl = $("lpPromptInput");
    const sendBtn = $("lpSendBtn");
    const draft = promptEl.value;
    const prompt = draft.trim();
    const pending = launchImages.snapshot();
    const harness = state.selectedLaunchHarness;
    if ((!prompt && !pending.entries.length) || !harness || sendBtn.disabled) return;
    const cwd = String($("lpCwdInput")?.value || "").trim();
    const controls = readLaunchTurnControls();
    const titleEl = $("lpTitleInput");
    const titleDraft = titleEl.value;
    sendBtn.disabled = true;
    launchImages.setBusy(true);
    try {
      const images = await launchImages.encode(pending);
      const sent = await sendMessage({
        harness,
        cwd,
        prompt,
        ...controls,
        title: titleDraft.trim(),
        images
      });
      if (!sent) return;
      lpSlashOverrides = {};
      launchImages.clear(pending);
      if (prompt) lpPromptHistory.push(prompt);
      if (promptEl.value === draft) promptEl.value = "";
      if (titleEl.value === titleDraft) titleEl.value = "";
    } catch (err) {
      showToast(t("chat.sendFailed", { error: err.message }), "error");
    } finally {
      sendBtn.disabled = false;
      launchImages.setBusy(false);
    }
  });

  // Chat Stage
  $("btnBackLaunchpad")?.addEventListener("click", () => {
    state.activeSession = null;
    syncBrowserHash({ view: "workspace" });
    renderRail();
    renderWorkspaceStage();
  });

  $("btnChatDetailsToggle")?.addEventListener("click", () => {
    const header = $("chatHeader");
    const btn = $("btnChatDetailsToggle");
    if (!header || !btn) return;
    const next = !header.classList.contains("is-expanded");
    header.classList.toggle("is-expanded", next);
    btn.setAttribute("aria-expanded", next ? "true" : "false");
  });

  $("btnChatHandoff")?.addEventListener("click", () => openHandoffModal());
  $("btnChatDiff")?.addEventListener("click", () => {
    diffDrawer.open(state.activeSession?.cwd || state.workspaces[0] || "");
  });
  $("btnChatCopyContext")?.addEventListener("click", async () => {
    const ctx = buildExternalHandoffContext("Clipboard");
    const ok = await copyTextToClipboard(ctx.text);
    showToast(ok ? t("chat.contextCopied") : t("chat.copyFailed"), ok ? "info" : "error");
  });
  $("btnChatRename")?.addEventListener("click", () => {
    if (state.activeSession) openRenameSessionModal(state.activeSession.harness, state.activeSession.id);
  });
  $("btnChatDelete")?.addEventListener("click", () => {
    if (state.activeSession) openDeleteSessionConfirm(state.activeSession.harness, state.activeSession.id);
  });

  $("chatHeader")?.addEventListener("click", (e) => {
    const proxy = e.target.closest("[data-proxy-click]");
    if (!proxy) return;
    const targetId = proxy.getAttribute("data-proxy-click");
    if (targetId) $(targetId)?.click();
  });

  // Pending interaction dock response
  $("interactionDock")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-interaction-decision]");
    if (!btn) return;
    const form = btn.closest("[data-interaction-form]");
    if (!form) return;
    await submitInteractionForm(form, btn.getAttribute("data-interaction-decision"));
  });

  $("interactionDock")?.addEventListener("submit", async (e) => {
    const form = e.target.closest("[data-interaction-form]");
    if (!form) return;
    e.preventDefault();
    await submitInteractionForm(form, "approve");
  });

  // Chat composer
  $("chatSlashBtn")?.addEventListener("click", () => chatAssist.insertTriggerChar("/"));
  $("chatAtBtn")?.addEventListener("click", () => chatAssist.insertTriggerChar("@"));
  $("chatSkillBtn")?.addEventListener("click", () => chatAssist.insertTriggerChar("$"));
  $("btnChatStop")?.addEventListener("click", () => interruptActiveRun());
  $("btnScrollBottom")?.addEventListener("click", () => {
    const el = $("chatMessages");
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    state.unseenScrollCount = 0;
    updateScrollBottomButton();
  });
  $("chatMessages")?.addEventListener("scroll", () => updateScrollBottomButton(), { passive: true });

  // Copy full assistant reply + Lightbox triggers inside chat/memory/skills/modal
  document.addEventListener("click", async (e) => {
    const copyReplyBtn = e.target.closest("[data-copy-msg-reply]");
    if (copyReplyBtn) {
      const mid = copyReplyBtn.getAttribute("data-copy-msg-reply") || "";
      const msg = state.activeMessages.find((m) => String(m.id || "") === mid);
      if (msg?.text) {
        const ok = await copyTextToClipboard(msg.text);
        showToast(ok ? t("chat.copied") : t("chat.copyFailed"), ok ? "info" : "error");
      }
      return;
    }
    if (e.target.closest("button") && !e.target.closest("[data-mermaid-zoom]")) return;
    const mmdZoom = e.target.closest("[data-mermaid-zoom]");
    if (mmdZoom) {
      e.preventDefault();
      openMermaidLightbox(mmdZoom.closest(".md-mermaid-block"));
      return;
    }
    const imgTrig = e.target.closest("[data-lightbox-src]");
    if (imgTrig && !imgTrig.classList.contains("is-error")) {
      e.preventDefault();
      openImageLightbox(imgTrig);
    }
  });

  // Media Lightbox controls
  $("mlbCloseBtn")?.addEventListener("click", () => closeMediaLightbox());
  $("mlbPrevBtn")?.addEventListener("click", () => stepMediaLightbox(-1));
  $("mlbNextBtn")?.addEventListener("click", () => stepMediaLightbox(1));
  $("mlbZoomBtn")?.addEventListener("click", () => {
    lightboxState.zoomed = !lightboxState.zoomed;
    renderLightbox();
  });
  $("mlbViewport")?.addEventListener("click", (e) => {
    if (e.target === $("mlbViewport")) {
      closeMediaLightbox();
      return;
    }
    if (e.target === $("mlbImg") || e.target.closest("#mlbSvgStage")) {
      lightboxState.zoomed = !lightboxState.zoomed;
      renderLightbox();
    }
  });
  $("mlbCopyPathBtn")?.addEventListener("click", async (e) => {
    const p = e.currentTarget.dataset.path || "";
    if (!p) return;
    const ok = await copyTextToClipboard(p);
    showToast(ok ? t("chat.copied") : t("chat.copyFailed"), ok ? "info" : "error");
  });
  $("mlbDownloadSvgBtn")?.addEventListener("click", () => downloadActiveLightboxSvg());

  window.addEventListener("hashchange", () => {
    applyHashRoute(window.location.hash);
  });

  $("chatInput")?.addEventListener("input", (e) => {
    autoGrowTextarea(e.target);
    if (state.activeSession) {
      saveDraft(state.activeSession.harness + ":" + state.activeSession.id, e.target.value);
    }
  });

  bindComposerEnter($("chatInput"), $("chatComposerForm"), { handleKeyDown: chatAssist.handleKeyDown });

  $("chatComposerForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const s = state.activeSession;
    const input = $("chatInput");
    if (!s || !input || !state.activeCanReply || chatSubmitInFlight) return;
    const draft = input.value;
    const prompt = draft.trim();
    const pending = chatImages.snapshot();
    if (!prompt && !pending.entries.length) return;
    const key = sessionKeyOf(s);
    const queueFirst = s.harness === "copilot" && e.submitter?.id === "btnChatQueueFirst";
    const desktopSteer = s.harness === "copilot" && e.submitter?.id === "btnChatSteer";
    const before = state.activeNativeTurnDetail;
    const controls = readChatTurnControls(s);
    const steerTurnId = (desktopSteer || s.harness !== "copilot") && !hasModelOrEffortOverride(controls)
      ? activeSteeringTurn() : null;
    if (desktopSteer && (!steerTurnId || pending.entries.length || followupQueue.isSending(key))) {
      showToast(t(pending.entries.length ? "chat.steerTextOnly" : "chat.steerChanged"), "error");
      return;
    }
    chatSubmitInFlight = true;
    chatImages.setBusy(true);
    renderChatComposerState();
    try {
      const images = await chatImages.encode(pending);
      const stillActive = state.activeSession && sessionKeyOf(state.activeSession) === key;
      const isRunning = stillActive ? Boolean(state.activeRunId) || state.activeSession.status === "running" :
        state.sessions.some((session) => sessionKeyOf(session) === key && session.status === "running");
      if (steerTurnId) {
        await steerActiveTurn(s, steerTurnId, prompt, images);
      } else if (isRunning || queueFirst || (s.harness === "copilot" && followupQueue.isSending(key))) {
        const latest = stillActive ? state.activeNativeTurnDetail : null;
        const native = latest?.externalTurn ? latest : before?.externalTurn ? before : null;
        followupQueue.enqueue({ text: prompt, images, overrides: controls, ...(native ? {
          waitForNative: true, afterTurnId: native.activeTurnId || null,
        } : {}) }, null, key, { first: queueFirst });
        showToast(t(queueFirst ? "chat.queuedFirstFeedback" : images.length ? "composer.imagesQueuedFeedback" : "chat.queuedFeedback"));
        if (native && latest) void followupQueue.reconcileNativeTurn(key, latest);
        else if (!isRunning && !followupQueue.isSending(key)) void followupQueue.drainNext(key);
      } else {
        const sent = await sendMessage({ harness: s.harness, sessionId: s.id, cwd: s.cwd || "", prompt, ...controls, images, keepFocus: true, deferDesktopBusy: true }).catch((error) => {
          if (error.code !== "COPILOT_DESKTOP_BUSY") throw error;
          followupQueue.enqueue({ text: prompt, images, overrides: controls, waitForNative: true, afterTurnId: error.activeTurnId }, null, key);
          showToast(t(images.length ? "composer.imagesQueuedFeedback" : "chat.queuedFeedback"));
          if (isActiveSession(s.harness, s.id)) scheduleFocusedRefresh();
          return true;
        });
        if (!sent) return;
      }
      chatImages.clear(pending);
      chatSlashOverrides.delete(key);
      if (prompt) chatPromptHistory.push(prompt);
      if (state.activeSession && sessionKeyOf(state.activeSession) === key && input.value === draft) {
        input.value = "";
        autoGrowTextarea(input);
        saveDraft(key, "");
      }
    } catch (err) {
      showToast(t("chat.sendFailed", { error: err.message }), "error");
    } finally {
      chatSubmitInFlight = false;
      chatImages.setBusy(false);
      renderChatComposerState();
    }
  });

  // Modal close handlers
  $("modalBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("modalBackdrop") || e.target.closest("[data-close-modal]")) {
      closeModal();
    }
  });

  // Global keyboard shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+J, Lightbox arrows/Space, Escape)
  window.addEventListener("keydown", (e) => {
    if (lightboxState.open) {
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
        lightboxState.zoomed = !lightboxState.zoomed;
        renderLightbox();
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === "k" || e.key.toLowerCase() === "j")) {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (e.key === "Escape") {
      if (state.activityPopoverOpen) {
        setActivityPopoverOpen(false);
      } else if (!$("modalBackdrop")?.hidden) {
        closeModal();
      } else if (diffDrawer.isOpen()) {
        diffDrawer.close();
      } else if (state.drawerOpen) {
        setDrawerOpen(false);
      }
    }
  });

  // Wake / visibility / online SSE recovery (critical for iOS Safari / PWA resume)
  document.addEventListener("visibilitychange", () => {
    reportFocus();
    if (document.visibilityState === "visible" && state.auth.authenticated && !eventSource) {
      connectSse();
    }
  });
  window.addEventListener("online", () => {
    if (state.auth.authenticated) connectSse();
  });

  // Live language re-render across all views
  onLangChange(() => {
    updateLangButton();
    updateModeBadge();
    updateNavHealthBadge();
    renderSseStatus();
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderWorkspaceStage();
    if (lightboxState.open) renderLightbox();
    if (state.view === "discovery") discoveryView.render();
    if (state.view === "skills") skillsView.render();
    if (state.view === "memory") memoryView.render();
    if (state.view === "assistant") assistantView.render();
    if (diffDrawer.isOpen()) diffDrawer.render();
    if (lpAssist.isOpen()) lpAssist.render();
    if (chatAssist.isOpen()) chatAssist.render();
  });
}

async function submitInteractionForm(form, decision) {
  const reqId = form.getAttribute("data-interaction-form");
  if (!reqId) return;
  const kind = form.getAttribute("data-interaction-kind") || "approval";
  const intHarness = form.getAttribute("data-interaction-harness") || state.activeSession?.harness || "";
  const intSession = form.getAttribute("data-interaction-session") || state.activeSession?.id || "";
  const answers = {};
  const formValues = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.name.startsWith("q_")) {
      if (el.type === "radio" && !el.checked) continue;
      answers[el.name.slice(2)] = el.value;
    } else if (el.name.startsWith("qother_")) {
      const customVal = String(el.value || "").trim();
      if (customVal) answers[el.name.slice(7)] = customVal;
    } else if (el.name.startsWith("f_")) {
      const key = el.name.slice(2);
      if (el.type === "checkbox") {
        formValues[key] = Boolean(el.checked);
      } else {
        const val = el.type === "number" && el.value !== "" ? Number(el.value) : el.value;
        if (el.required && (val === "" || val === null || Number.isNaN(val))) {
          showToast(t("interaction.requiredField", { field: key }), "error");
          el.focus();
          return;
        }
        formValues[key] = val;
      }
    }
  }
  const feedback = String(form.elements.feedback?.value || "").trim();
  const note = String(form.elements.note?.value || feedback || "").trim();
  const payload = {
    decision,
    action: decision,
    answers: Object.keys(answers).length ? answers : undefined,
    content: kind === "form_elicitation" ? formValues : undefined,
    feedback: feedback || undefined,
    note: note || undefined
  };
  const scopedUrl = intHarness && intSession
    ? "/api/sessions/" + encodeURIComponent(intHarness) + "/" + encodeURIComponent(intSession) + "/interactions/" + encodeURIComponent(reqId) + "/respond"
    : "/api/interactions/" + encodeURIComponent(reqId) + "/respond";
  try {
    try {
      await apiFetch(scopedUrl, { method: "POST", body: JSON.stringify(payload) });
    } catch {
      await apiFetch("/api/interactions/" + encodeURIComponent(reqId) + "/respond", {
        method: "POST",
        body: JSON.stringify(payload)
      });
    }
    state.pendingInteractions = state.pendingInteractions.filter((i) => i.requestId !== reqId);
    renderInteractionsBanner();
    syncAttentionUi();
    renderInteractionDock();
    showToast(t("interaction.sent"));
  } catch (err) {
    showToast(err?.message || String(err), "error");
  }
}

/* Init */
initTheme();
applyI18nToDom(document);
updateLangButton();
initVisualViewportAdaptation();
initEdgeSwipeDrawer();
bindEvents();
bootApp();
