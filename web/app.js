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
  interactionRevision: 0,
  interactionSnapshotSeq: 0,
  interactionDrafts: new Map(),
  interactionSubmitting: new Set(),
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
let lastInteractionDockSig = "";
let pendingInteractionRefresh = null;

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
  state.interactionRevision += 1;
  state.interactionSnapshotSeq = 0;
  state.interactionDrafts.clear();
  state.interactionSubmitting.clear();
  lastInteractionDockSig = "";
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
function applyBootstrap(data, { preserveChatDom = false, interactionRevision = state.interactionRevision } = {}) {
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
  if (interactionRevision === state.interactionRevision && Array.isArray(data.pendingInteractions)) {
    applyInteractionSnapshot(data.pendingInteractions, data.pendingInteractionsSeq);
  }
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
    const interactionRevision = state.interactionRevision;
    try {
      const boot = await apiFetch("/api/bootstrap");
      applyBootstrap(boot, { preserveChatDom: true, interactionRevision });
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
  const isCollapsible = msg.collapsible !== undefined ? Boolean(msg.collapsible) : (role === "reasoning" || role === "tool");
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
  const openStepIds = new Set();
  for (const row of el.querySelectorAll(".msg-row.is-step[data-msg-id]")) {
    if (row.querySelector("details.step-details")?.open) {
      openStepIds.add(row.getAttribute("data-msg-id"));
    }
  }
  el.innerHTML =
    state.activeMessages.map(renderSingleMessage).join("") +
    (running ? '<div class="streaming-indicator"><span class="status-dot is-running"></span><span>' + escapeHtml(t("chat.streaming")) + "</span></div>" : "") +
    (emptyReply ? '<div class="panel-empty">' + escapeHtml(t("chat.emptyCompletedReply")) + "</div>" : "");
  if (openStepIds.size > 0) {
    for (const row of el.querySelectorAll(".msg-row.is-step[data-msg-id]")) {
      if (openStepIds.has(row.getAttribute("data-msg-id"))) {
        const details = row.querySelector("details.step-details");
        if (details) details.open = true;
      }
    }
  }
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
  const canInterruptExternal = Boolean(state.activeCanInterrupt && s.status === "running");
  const changesTurnSettings = hasModelOrEffortOverride(readChatTurnControls(s));
  if (stopBtn) stopBtn.hidden = !(state.activeRunId || canInterruptExternal);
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
function convertLegacyFieldsToSchema(fields) {
  if (!Array.isArray(fields) || !fields.length) return null;
  const properties = {};
  const required = [];
  for (const f of fields) {
    if (!f || !f.name) continue;
    properties[f.name] = {
      type: f.type || "string",
      title: f.title || f.name,
      description: f.description || "",
      ...(f.default !== undefined ? { default: f.default } : {}),
      ...(Array.isArray(f.enum) ? { enum: f.enum } : {}),
      ...(Array.isArray(f.oneOf) ? { oneOf: f.oneOf } : {}),
      ...(f.secret ? { format: "password" } : {})
    };
    if (f.required) required.push(f.name);
  }
  return { type: "object", properties, required };
}

function normalizeInteraction(raw) {
  if (!raw || typeof raw !== "object") return null;
  const requestId = String(raw.requestId || raw.id || "").trim();
  const harness = String(raw.harness || "").trim();
  const sessionId = String(raw.sessionId || raw.threadId || "").trim();
  if (!requestId || !harness || !sessionId) return null;
  const rawSchema = raw.schema && typeof raw.schema === "object"
    ? raw.schema
    : convertLegacyFieldsToSchema(Array.isArray(raw.formSchema?.fields) ? raw.formSchema.fields : raw.fields);
  const baseDetails = raw.details && typeof raw.details === "object" ? { ...raw.details } : {};
  if (raw.command && !baseDetails.command) baseDetails.command = raw.command;
  if (raw.cwd && !baseDetails.cwd) baseDetails.cwd = raw.cwd;
  if (raw.diff && !baseDetails.patch) baseDetails.patch = raw.diff;
  if (raw.authUrl && !baseDetails.url) baseDetails.url = raw.authUrl;
  return {
    requestId,
    rawRequestId: raw.rawRequestId,
    harness,
    sessionId,
    runId: raw.runId ? String(raw.runId) : "",
    turnId: raw.turnId ? String(raw.turnId) : "",
    method: raw.method ? String(raw.method) : "",
    kind: String(raw.kind || "approval"),
    title: String(raw.title || ""),
    message: String(raw.message ?? raw.planMarkdown ?? raw.plan ?? raw.prompt ?? ""),
    questions: Array.isArray(raw.questions) ? raw.questions : [],
    schema: rawSchema,
    actions: Array.isArray(raw.actions) ? raw.actions : [],
    details: baseDetails,
    isBlocking: raw.isBlocking !== false,
    source: raw.source ? String(raw.source) : "hub",
    createdAtMs: Number(raw.createdAtMs || Date.now())
  };
}

function getPendingInteractionsForSession(harness, sessionId) {
  if (!harness || !sessionId) return [];
  const sid = String(sessionId);
  return (state.pendingInteractions || []).filter(
    (item) => item.harness === harness && String(item.sessionId) === sid
  );
}

function pruneStaleInteractionDrafts() {
  if (!state.interactionDrafts || !state.interactionSubmitting) return;
  const activeIds = new Set((state.pendingInteractions || []).map((it) => it.requestId));
  for (const key of Array.from(state.interactionDrafts.keys())) {
    if (!activeIds.has(key)) state.interactionDrafts.delete(key);
  }
  for (const key of Array.from(state.interactionSubmitting.values())) {
    if (!activeIds.has(key)) state.interactionSubmitting.delete(key);
  }
}

function summarizeInteractionPrompt(interaction) {
  if (!interaction) return t("interaction.title");
  if (interaction.kind === "user_input") {
    const qs = getNormalizedQuestions(interaction);
    const first = qs[0];
    if (first?.question) return String(first.question).slice(0, 72);
  }
  if (interaction.message) return String(interaction.message).slice(0, 72);
  if (interaction.title) return String(interaction.title).slice(0, 72);
  return t("interaction.title");
}

function syncSessionWaitingMetadata(harness, sessionId) {
  if (!harness || !sessionId) return;
  const list = getPendingInteractionsForSession(harness, sessionId);
  const count = list.length;
  const isActive = state.activeSession?.harness === harness && String(state.activeSession?.id) === String(sessionId);
  const applyTo = (sess) => {
    if (!sess) return;
    sess.waitingInput = count > 0;
    sess.pendingInteractionCount = count;
    if (count > 0) {
      if (sess.status !== "waiting_input") sess._preWaitingStatus = sess.status;
      sess.status = "waiting_input";
      sess.progressText = summarizeInteractionPrompt(list[0]);
    } else if (sess.status === "waiting_input") {
      const hasActiveRun = Boolean(
        (isActive && (state.activeRunId || state.activeTurnId)) ||
        sess.activeRunId ||
        sess.activeTurnId ||
        sess._preWaitingStatus === "running"
      );
      sess.status = hasActiveRun ? "running" : "idle";
      sess.progressText = "";
      delete sess._preWaitingStatus;
    }
  };
  for (const s of state.sessions || []) {
    if (s.harness === harness && String(s.id) === String(sessionId)) applyTo(s);
  }
  if (isActive && state.activeSession) {
    applyTo(state.activeSession);
  }
}

function replaceAllPendingInteractions(list) {
  state.interactionRevision = (state.interactionRevision || 0) + 1;
  const affected = new Map((state.pendingInteractions || []).map((item) => [item.harness + ":" + item.sessionId, item]));
  const map = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const norm = normalizeInteraction(item);
    if (norm) {
      map.set(norm.requestId, norm);
      affected.set(norm.harness + ":" + norm.sessionId, norm);
    }
  }
  state.pendingInteractions = Array.from(map.values()).sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  pruneStaleInteractionDrafts();
  for (const item of affected.values()) syncSessionWaitingMetadata(item.harness, item.sessionId);
}

function applyInteractionSnapshot(list, seq, { reset = false } = {}) {
  if (!Array.isArray(list)) return;
  const watermark = Number(seq) || 0;
  if (!reset && watermark && watermark < (state.interactionSnapshotSeq || 0)) return;
  if (reset || watermark) state.interactionSnapshotSeq = watermark;
  replaceAllPendingInteractions(list);
}

function isCoveredInteractionEvent(seq) {
  const cursor = Number(seq) || 0;
  return cursor > 0 && cursor <= (state.interactionSnapshotSeq || 0);
}

function refreshPendingInteractions() {
  if (pendingInteractionRefresh) return pendingInteractionRefresh;
  const revision = state.interactionRevision || 0;
  const task = apiFetch("/api/interactions").then((data) => {
    if (revision !== (state.interactionRevision || 0)) return;
    applyInteractionSnapshot(data.interactions, data.pendingInteractionsSeq);
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderInteractionDock();
    assistantView.syncLiveSessions();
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
    if (norm && norm.harness === harness && String(norm.sessionId) === sid && !seen.has(norm.requestId)) {
      seen.add(norm.requestId);
      kept.push(norm);
    }
  }
  state.pendingInteractions = kept.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  state.interactionRevision = (state.interactionRevision || 0) + 1;
  pruneStaleInteractionDrafts();
  syncSessionWaitingMetadata(harness, sid);
}

function reconcileSessionInteractions(harness, sessionId, detail, revision) {
  if (!detail || !Array.isArray(detail.pendingInteractions)) return;
  const detailSeq = Number(detail.pendingInteractionsSeq) || 0;
  if (revision === (state.interactionRevision || 0) && (!detailSeq || detailSeq >= (state.interactionSnapshotSeq || 0))) {
    replaceSessionPendingInteractions(harness, sessionId, detail.pendingInteractions);
  } else if (detail.pendingInteractions.length || getPendingInteractionsForSession(harness, sessionId).length) {
    syncSessionWaitingMetadata(harness, sessionId);
  }
}

function upsertPendingInteraction(raw) {
  const norm = normalizeInteraction(raw);
  if (!norm) return false;
  state.interactionRevision = (state.interactionRevision || 0) + 1;
  const idx = (state.pendingInteractions || []).findIndex((it) => it.requestId === norm.requestId);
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
  state.interactionRevision = (state.interactionRevision || 0) + 1;
  const existing = (state.pendingInteractions || []).find((it) => it.requestId === reqId);
  state.pendingInteractions = (state.pendingInteractions || []).filter((it) => it.requestId !== reqId);
  state.interactionDrafts?.delete(reqId);
  state.interactionSubmitting?.delete(reqId);
  const h = existing?.harness || fallbackHarness;
  const sid = existing?.sessionId || fallbackSessionId;
  if (h && sid) syncSessionWaitingMetadata(h, sid);
}

function getElicitationChoices(property) {
  if (Array.isArray(property?.enum)) {
    return property.enum.map((value, index) => ({
      value,
      label: String(property.enumNames?.[index] ?? value)
    }));
  }
  const variants = Array.isArray(property?.oneOf)
    ? property.oneOf
    : Array.isArray(property?.anyOf)
      ? property.anyOf
      : null;
  if (variants) {
    return variants
      .filter((entry) => entry && Object.hasOwn(entry, "const"))
      .map((entry) => ({ value: entry.const, label: String(entry.title ?? entry.const) }));
  }
  return [];
}

function getNormalizedQuestions(interaction) {
  const rawQs = Array.isArray(interaction?.questions) ? interaction.questions : [];
  if (rawQs.length > 0) {
    return rawQs.map((q, idx) => ({
      id: String(q.id || "q" + (idx + 1)),
      header: String(q.header || ""),
      question: String(q.question || q.prompt || q.message || ""),
      options: Array.isArray(q.options)
        ? q.options
            .map((opt) =>
              typeof opt === "string"
                ? { label: opt, value: opt, description: "", recommended: false }
                : {
                    label: String(opt?.label ?? opt?.title ?? opt?.value ?? ""),
                    value: String(opt?.value ?? opt?.label ?? opt?.title ?? ""),
                    description: String(opt?.description || ""),
                    recommended: Boolean(opt?.recommended)
                  }
            )
            .filter((o) => o.label)
        : [],
      allowFreeform: q.allowFreeform === undefined ? q.isOther !== false : q.allowFreeform !== false,
      isSecret: Boolean(q.isSecret),
      multiSelect: q.multiSelect === true,
      allowEmpty: q.allowEmpty === true || q.required === false
    }));
  }
  return [
    {
      id: "answer",
      header: interaction?.title || "",
      question: interaction?.message || t("interaction.answerPlaceholder"),
      options: [],
      allowFreeform: true,
      isSecret: false,
      multiSelect: false,
      allowEmpty: false
    }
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
    if (interaction.kind === "user_input") {
      for (const q of getNormalizedQuestions(interaction)) {
        if (!previous.answers[q.id]) {
          previous.answers[q.id] = {
            selectedOption: null,
            selectedOptions: [],
            customText: "",
            mode: q.options.length > 0 ? "option" : "custom"
          };
        }
      }
    }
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
        mode: q.options.length > 0 ? "option" : "custom"
      };
    }
    draft = { kind: "user_input", answers };
  } else if (interaction.kind === "form_elicitation") {
    const fields = Object.create(null);
    const props = interaction.schema?.properties || {};
    for (const [k, prop] of Object.entries(props)) {
      if (!prop || typeof prop !== "object") continue;
      const choices = getElicitationChoices(prop);
      if (prop.default !== undefined) {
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
    draft = { kind: interaction.kind, feedback: "", note: "" };
  }
  state.interactionDrafts.set(reqId, draft);
  return draft;
}

function formatApprovalDetails(details) {
  if (!details || typeof details !== "object") return "";
  const lines = [];
  if (details.toolName) lines.push("tool: " + String(details.toolName));
  if (details.mcpServer || details.serverName) lines.push("mcp: " + String(details.mcpServer || details.serverName));
  if (details.command) {
    const cmd = Array.isArray(details.command) ? details.command.join(" ") : String(details.command);
    lines.push("$ " + cmd);
  }
  if (details.cwd) lines.push("cwd: " + String(details.cwd));
  if (details.grantRoot) lines.push("grantRoot: " + String(details.grantRoot));
  if (details.reason) lines.push("reason: " + String(details.reason));
  if (Array.isArray(details.files) && details.files.length) {
    lines.push("files:\n" + details.files.slice(0, 12).map((f) => "  - " + String(f)).join("\n"));
  }
  if (details.patch && typeof details.patch === "string") {
    lines.push(details.patch.slice(0, 1200));
  }
  if (details.permissions && typeof details.permissions === "object") {
    try {
      lines.push("permissions:\n" + JSON.stringify(details.permissions, null, 2).slice(0, 800));
    } catch {}
  }
  if (!lines.length) {
    const keys = Object.keys(details).filter((k) => k !== "url" && k !== "canDismiss");
    if (keys.length) {
      try {
        return JSON.stringify(details, null, 2).slice(0, 900);
      } catch {}
    }
  }
  return lines.join("\n").trim();
}

function buildInteractionCardHtml(interaction, totalCount, isSubmitting) {
  const draft = getOrInitInteractionDraft(interaction);
  const reqId = interaction.requestId;
  const hLabel = harnessDisplayName(interaction.harness);
  const cardTitle = interaction.title || t("interaction.title");
  const queueBadge = totalCount > 1
    ? '<span class="pill pill-accent">' + escapeHtml(t("interaction.queueCounter", { current: 1, total: totalCount })) + "</span>"
    : "";
  const disabledAttr = isSubmitting ? " disabled" : "";

  let bodyHtml = "";
  let footerHtml = "";

  if (interaction.kind === "user_input") {
    const questions = getNormalizedQuestions(interaction);
    const qBlocks = questions
      .map((q, qIdx) => {
        const qState = draft.answers[q.id] || { selectedOption: null, selectedOptions: [], customText: "", mode: "option" };
        const selected = selectedInteractionOptions(q, qState);
        const numPrefix = questions.length > 1 ? '<span class="iq-q-num">' + (qIdx + 1) + "/" + questions.length + "</span>" : "";
        const headerPill = q.header ? '<span class="iq-q-header">' + escapeHtml(q.header) + "</span>" : "";
        const optionsHtml = q.options.length
          ? '<div class="iq-options">' +
            q.options
              .map((opt) => {
                const isSelected = qState.mode === "option" && selected.includes(opt.value);
                const isRec = opt.recommended || /\(recommended\)|（推荐）/i.test(opt.label);
                const cleanLabel = opt.label.replace(/\s*\(recommended\)\s*/i, "").replace(/\s*（推荐）\s*/, "").trim() || opt.label;
                return (
                  '<button type="button" class="iq-option' +
                  (isSelected ? " is-selected" : "") +
                  (q.multiSelect ? " is-multi" : "") +
                  '" data-iq-select-opt="1" data-req-id="' +
                  escapeHtml(reqId) +
                  '" data-qid="' +
                  escapeHtml(q.id) +
                  '" data-opt-value="' +
                  escapeHtml(opt.value) +
                  '" aria-pressed="' + String(isSelected) + '"' +
                  disabledAttr +
                  ">" +
                  '<span class="iq-radio" aria-hidden="true"></span>' +
                  '<span class="iq-opt-copy">' +
                  '<span class="iq-opt-label">' +
                  escapeHtml(cleanLabel) +
                  (isRec ? ' <span class="pill pill-accent">' + escapeHtml(t("interaction.recommended")) + "</span>" : "") +
                  "</span>" +
                  (opt.description ? '<span class="iq-opt-desc">' + escapeHtml(opt.description) + "</span>" : "") +
                  "</span>" +
                  "</button>"
                );
              })
              .join("") +
            "</div>"
          : "";
        const showFreeform = q.options.length === 0 || q.allowFreeform;
        const inputType = q.isSecret ? "password" : "text";
        const placeholder = q.options.length ? t("interaction.otherPlaceholder") : t("interaction.answerPlaceholder");
        const freeformHtml = showFreeform
          ? '<div class="iq-freeform-wrap">' +
            '<input type="' +
            inputType +
            '" class="field-input iq-input' +
            (qState.mode === "custom" && qState.customText ? " is-active" : "") +
            '" data-iq-custom="1" data-req-id="' +
            escapeHtml(reqId) +
            '" data-qid="' +
            escapeHtml(q.id) +
            '" value="' +
            escapeHtml(qState.customText || "") +
            '" placeholder="' +
            escapeHtml(placeholder) +
            '" autocomplete="off"' +
            disabledAttr +
            " />" +
            "</div>"
          : "";
        return (
          '<div class="iq-question" data-iq-qwrap="' +
          escapeHtml(q.id) +
          '">' +
          '<div class="iq-q-top">' +
          numPrefix +
          headerPill +
          '<div class="iq-q-text">' +
          escapeHtml(q.question) +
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
        ? '<div class="iq-message">' + escapeHtml(interaction.message) + "</div>"
        : "";
    bodyHtml = introMsg + '<div class="iq-questions-list">' + qBlocks + "</div>";
    footerHtml =
      (interaction.details?.canDismiss === false
        ? ""
        : '<button type="button" class="btn btn-secondary btn-sm" data-iq-action="dismiss" data-req-id="' +
          escapeHtml(reqId) +
          '"' +
          disabledAttr +
          ">" +
          escapeHtml(t("interaction.deny")) +
          "</button>") +
      '<button type="button" class="btn btn-primary btn-sm" data-iq-action="submit_user_input" data-req-id="' +
      escapeHtml(reqId) +
      '"' +
      disabledAttr +
      ">" +
      escapeHtml(t("interaction.submit")) +
      "</button>";
  } else if (interaction.kind === "form_elicitation") {
    const schema = interaction.schema || {};
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const reqFields = new Set(Array.isArray(schema.required) ? schema.required : []);
    const msgHtml = interaction.message ? '<div class="iq-message">' + escapeHtml(interaction.message) + "</div>" : "";
    const extUrl = sanitizeUrl(typeof interaction.details?.url === "string" ? interaction.details.url.trim() : "");
    const urlHtml = extUrl
      ? '<div class="interaction-auth-row"><a class="btn btn-secondary btn-sm" href="' +
        escapeHtml(extUrl) +
        '" target="_blank" rel="noopener noreferrer">' +
        escapeHtml(t("interaction.openAuth")) +
        " ↗</a></div>"
      : "";
    const fieldsHtml = Object.entries(props)
      .map(([key, prop]) => {
        if (!prop || typeof prop !== "object") return "";
        const label = prop.title || key;
        const isReq = reqFields.has(key);
        const curVal = draft.fields[key];
        const descHtml = prop.description ? '<div class="iq-field-desc">' + escapeHtml(prop.description) + "</div>" : "";
        const choices = getElicitationChoices(prop);
        let ctrlHtml = "";
        if (choices.length) {
          ctrlHtml =
            '<div class="iq-enum-group">' +
            choices
              .map(({ value, label: choiceLabel }, idx) => {
                const sel = Object.is(curVal, value);
                return (
                  '<button type="button" class="iq-pill-btn' +
                  (sel ? " is-selected" : "") +
                  '" data-iq-enum="1" data-req-id="' +
                  escapeHtml(reqId) +
                  '" data-field="' +
                  escapeHtml(key) +
                  '" data-opt-index="' +
                  idx +
                  '" aria-pressed="' + String(sel) + '"' +
                  disabledAttr +
                  ">" +
                  escapeHtml(choiceLabel) +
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
            escapeHtml(reqId) +
            '" data-field="' +
            escapeHtml(key) +
            '" data-val="true"' +
            disabledAttr +
            ">" + escapeHtml(t("interaction.approve")) + "</button>" +
            '<button type="button" class="iq-pill-btn' +
            (!bVal ? " is-selected" : "") +
            '" data-iq-bool="1" data-req-id="' +
            escapeHtml(reqId) +
            '" data-field="' +
            escapeHtml(key) +
            '" data-val="false"' +
            disabledAttr +
            ">" + escapeHtml(t("interaction.deny")) + "</button>" +
            "</div>";
        } else if (prop.type === "integer" || prop.type === "number") {
          ctrlHtml =
            '<input type="number" class="field-input iq-input" step="' +
            (prop.type === "integer" ? "1" : "any") +
            '" data-iq-field="1" data-field-type="' +
            escapeHtml(prop.type) +
            '" data-req-id="' +
            escapeHtml(reqId) +
            '" data-field="' +
            escapeHtml(key) +
            '" value="' +
            escapeHtml(curVal ?? "") +
            '" placeholder="' +
            escapeHtml(prop.description || "") +
            '"' +
            disabledAttr +
            " />";
        } else {
          const isSecret = /password|secret|token|key/i.test(key) || prop.format === "password";
          ctrlHtml =
            '<input type="' +
            (isSecret ? "password" : "text") +
            '" class="field-input iq-input" data-iq-field="1" data-field-type="string" data-req-id="' +
            escapeHtml(reqId) +
            '" data-field="' +
            escapeHtml(key) +
            '" value="' +
            escapeHtml(curVal ?? "") +
            '" placeholder="' +
            escapeHtml(prop.description || t("interaction.answerPlaceholder")) +
            '" autocomplete="off"' +
            disabledAttr +
            " />";
        }
        return (
          '<div class="iq-form-field">' +
          '<label class="iq-field-label">' +
          escapeHtml(label) +
          (isReq ? '<span class="is-danger-text">*</span>' : "") +
          "</label>" +
          descHtml +
          ctrlHtml +
          "</div>"
        );
      })
      .join("");
    bodyHtml = msgHtml + urlHtml + (fieldsHtml ? '<div class="iq-form-grid">' + fieldsHtml + "</div>" : "");
    footerHtml =
      '<button type="button" class="btn btn-secondary btn-sm" data-iq-action="form_cancel" data-req-id="' +
      escapeHtml(reqId) +
      '"' +
      disabledAttr +
      ">Cancel</button>" +
      '<button type="button" class="btn btn-danger btn-sm" data-iq-action="form_decline" data-req-id="' +
      escapeHtml(reqId) +
      '"' +
      disabledAttr +
      ">" +
      escapeHtml(t("interaction.deny")) +
      "</button>" +
      '<button type="button" class="btn btn-primary btn-sm" data-iq-action="form_accept" data-req-id="' +
      escapeHtml(reqId) +
      '"' +
      disabledAttr +
      ">" +
      escapeHtml(t("interaction.submit")) +
      "</button>";
  } else if (interaction.kind === "exit_plan_mode") {
    const msgHtml = interaction.message
      ? '<div class="interaction-plan-box"><div class="section-eyebrow">' +
        escapeHtml(t("interaction.planHeading")) +
        '</div><div class="interaction-plan-md">' +
        renderMarkdown(interaction.message) +
        "</div></div>"
      : "";
    const actions =
      Array.isArray(interaction.actions) && interaction.actions.length
        ? interaction.actions
        : [
            { id: "interactive", label: t("interaction.approve"), style: "primary" },
            { id: "autopilot", label: "Autopilot", style: "secondary" },
            { id: "exit_only", label: t("interaction.deny"), style: "danger" }
          ];
    bodyHtml =
      msgHtml +
      '<div class="iq-freeform-wrap">' +
      '<input type="text" class="field-input iq-input" data-iq-feedback="1" data-req-id="' +
      escapeHtml(reqId) +
      '" value="' +
      escapeHtml(draft.feedback || "") +
      '" placeholder="' +
      escapeHtml(t("interaction.feedbackPlaceholder")) +
      '" autocomplete="off"' +
      disabledAttr +
      " />" +
      "</div>";
    footerHtml = actions
      .map((act) => {
        const cls = act.style === "danger" ? "btn-danger" : act.style === "primary" ? "btn-primary" : "btn-secondary";
        return (
          '<button type="button" class="btn ' +
          cls +
          ' btn-sm" data-iq-action="exit_plan" data-action-id="' +
          escapeHtml(act.id) +
          '" data-req-id="' +
          escapeHtml(reqId) +
          '"' +
          disabledAttr +
          ">" +
          escapeHtml(act.label || act.id) +
          "</button>"
        );
      })
      .join("");
  } else {
    const msgHtml = interaction.message ? '<p class="interaction-notice">' + escapeHtml(interaction.message) + "</p>" : '<p class="interaction-notice">' + escapeHtml(t("interaction.reviewNotice")) + "</p>";
    const detText = formatApprovalDetails(interaction.details);
    const detHtml = detText ? '<pre class="interaction-payload">' + escapeHtml(detText) + "</pre>" : "";
    const actions =
      Array.isArray(interaction.actions) && interaction.actions.length
        ? interaction.actions
        : [
            { id: "decline", label: t("interaction.deny"), style: "danger" },
            { id: "accept", label: t("interaction.approve"), style: "primary" }
          ];
    bodyHtml =
      msgHtml +
      detHtml +
      '<input type="text" class="field-input iq-input" data-iq-note="1" data-req-id="' +
      escapeHtml(reqId) +
      '" value="' +
      escapeHtml(draft.note || "") +
      '" placeholder="' +
      escapeHtml(t("interaction.notePlaceholder")) +
      '" autocomplete="off"' +
      disabledAttr +
      " />";
    footerHtml = actions
      .map((act) => {
        const cls = act.style === "danger" ? "btn-danger" : act.style === "primary" ? "btn-primary" : "btn-secondary";
        return (
          '<button type="button" class="btn ' +
          cls +
          ' btn-sm" data-iq-action="approval_decision" data-decision="' +
          escapeHtml(act.id) +
          '" data-scope="' +
          escapeHtml(act.scope || "") +
          '" data-req-id="' +
          escapeHtml(reqId) +
          '"' +
          disabledAttr +
          ">" +
          escapeHtml(act.label || act.id) +
          "</button>"
        );
      })
      .join("");
  }

  return (
    '<div class="interaction-card iq-card" data-req-id="' +
    escapeHtml(reqId) +
    '" data-kind="' +
    escapeHtml(interaction.kind) +
    '">' +
    '<div class="interaction-head">' +
    '<strong>' +
    escapeHtml(cardTitle) +
    "</strong>" +
    '<div class="interaction-head-pills">' +
    queueBadge +
    '<span class="pill">' +
    escapeHtml(hLabel + " · " + interaction.kind) +
    "</span>" +
    "</div>" +
    "</div>" +
    '<div class="iq-card-body">' +
    bodyHtml +
    "</div>" +
    '<div class="interaction-actions">' +
    footerHtml +
    "</div>" +
    "</div>"
  );
}

function renderInteractionDock({ force = false } = {}) {
  const dock = $("interactionDock");
  if (!dock) return;
  const s = state.activeSession;
  if (!s) {
    if (lastInteractionDockSig !== "") {
      lastInteractionDockSig = "";
      dock.hidden = true;
      dock.classList?.add?.("hidden");
      dock.innerHTML = "";
    }
    return;
  }
  const list = getPendingInteractionsForSession(s.harness, s.id);
  if (!list.length) {
    if (lastInteractionDockSig !== "") {
      lastInteractionDockSig = "";
      dock.hidden = true;
      dock.classList?.add?.("hidden");
      dock.innerHTML = "";
    }
    return;
  }
  const first = normalizeInteraction(list[0]) || list[0];
  const isSub = Boolean(state.interactionSubmitting?.has(first.requestId));
  const sig =
    s.harness +
    ":" +
    s.id +
    "|" +
    first.requestId +
    "|" +
    list.length +
    "|" +
    (isSub ? "1" : "0") +
    "|" +
    JSON.stringify([first.kind, first.source, first.title, first.message, first.questions, first.schema, first.actions, first.details]);
  if (!force && sig === lastInteractionDockSig) {
    dock.hidden = false;
    dock.classList?.remove?.("hidden");
    return;
  }
  lastInteractionDockSig = sig;
  dock.innerHTML = buildInteractionCardHtml(first, list.length, isSub);
  dock.hidden = false;
  dock.classList?.remove?.("hidden");
  bindRichMediaHandlers(dock);
}

async function submitInteractionResponse(interaction, body) {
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
    const result = await apiFetch(url, {
      method: "POST",
      body: JSON.stringify(body)
    });
    if (result?.ok === false) throw new Error(result.error || "Interaction response rejected");
    removePendingInteraction(reqId, interaction.harness, interaction.sessionId);
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderInteractionDock({ force: true });
    assistantView.syncLiveSessions();
    showToast(t("interaction.sent"));
  } catch (err) {
    state.interactionSubmitting.delete(reqId);
    showToast(err?.message || String(err), "error");
    renderInteractionDock({ force: true });
  }
}

function bindInteractionDockEvents() {
  const dock = $("interactionDock");
  if (!dock) return;

  const findInteraction = (reqId) => {
    const found = (state.pendingInteractions || []).find((it) => it.requestId === reqId);
    return found ? normalizeInteraction(found) || found : null;
  };

  const trySubmitUserInput = async (interaction) => {
    const draft = getOrInitInteractionDraft(interaction);
    const questions = getNormalizedQuestions(interaction);
    const answersPayload = Object.create(null);
    for (const q of questions) {
      const qState = draft.answers[q.id] || {};
      const customVal = q.allowFreeform || !q.options.length ? String(qState.customText || "").trim() : "";
      const selected = selectedInteractionOptions(q, qState);
      const chosen = qState.mode === "custom" && customVal ? [customVal] : selected;
      if (!chosen.length && !q.allowEmpty) {
        showToast(t("interaction.requiredField", { field: q.header || q.question || q.id }), "error");
        const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(q.id) : q.id;
        const qWrap = dock.querySelector?.('[data-iq-qwrap="' + safeId + '"]');
        qWrap?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
        qWrap?.querySelector?.("input")?.focus?.();
        return;
      }
      answersPayload[q.id] = { answers: chosen };
    }
    await submitInteractionResponse(interaction, { action: "submit", answers: answersPayload });
  };

  dock.addEventListener("click", async (e) => {
    const optBtn = e.target.closest("[data-iq-select-opt]");
    if (optBtn) {
      const reqId = optBtn.dataset.reqId;
      const qid = optBtn.dataset.qid;
      const optionValue = optBtn.dataset.optValue;
      const interaction = findInteraction(reqId);
      if (!interaction || state.interactionSubmitting.has(reqId)) return;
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
        mode: "option"
      };
      const qWrap = optBtn.closest("[data-iq-qwrap]");
      if (qWrap) {
        for (const b of qWrap.querySelectorAll("[data-iq-select-opt]")) {
          const selected = selectedOptions.includes(b.dataset.optValue);
          b.classList.toggle("is-selected", selected);
          b.setAttribute("aria-pressed", String(selected));
        }
        const customInput = qWrap.querySelector("[data-iq-custom]");
        if (customInput) customInput.classList.remove("is-active");
      }
      return;
    }

    const boolBtn = e.target.closest("[data-iq-bool]");
    if (boolBtn) {
      const reqId = boolBtn.dataset.reqId;
      const field = boolBtn.dataset.field;
      const val = boolBtn.dataset.val === "true";
      const interaction = findInteraction(reqId);
      if (!interaction || state.interactionSubmitting.has(reqId)) return;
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
      const interaction = findInteraction(reqId);
      if (!interaction || state.interactionSubmitting.has(reqId)) return;
      const choices = getElicitationChoices(interaction.schema?.properties?.[field]);
      const optionIndex = Number(enumBtn.dataset.optIndex);
      if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= choices.length) return;
      const draft = getOrInitInteractionDraft(interaction);
      draft.fields[field] = choices[optionIndex].value;
      const grp = enumBtn.closest(".iq-enum-group");
      if (grp) {
        for (const b of grp.querySelectorAll("[data-iq-enum]")) {
          const selected = b === enumBtn;
          b.classList.toggle("is-selected", selected);
          b.setAttribute("aria-pressed", String(selected));
        }
      }
      return;
    }

    const actBtn = e.target.closest("[data-iq-action]");
    if (!actBtn) return;
    const reqId = actBtn.dataset.reqId;
    const action = actBtn.dataset.iqAction;
    const interaction = findInteraction(reqId);
    if (!interaction || state.interactionSubmitting.has(reqId)) return;

    if (action === "submit_user_input") {
      await trySubmitUserInput(interaction);
    } else if (action === "dismiss") {
      if (interaction.details?.canDismiss === false) return;
      await submitInteractionResponse(interaction, { action: "dismiss", answers: {} });
    } else if (action === "form_accept") {
      const draft = getOrInitInteractionDraft(interaction);
      const schema = interaction.schema || {};
      const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
      const reqFields = new Set(Array.isArray(schema.required) ? schema.required : []);
      const content = Object.create(null);
      for (const [k, prop] of Object.entries(props)) {
        if (!prop || typeof prop !== "object") continue;
        const raw = draft.fields[k];
        const choices = getElicitationChoices(prop);
        if (choices.length) {
          if (!choices.some(({ value }) => Object.is(value, raw))) {
            showToast(t("interaction.requiredField", { field: prop.title || k }), "error");
            return;
          }
          content[k] = raw;
        } else if (prop.type === "boolean") {
          content[k] = Boolean(raw);
        } else if (prop.type === "integer" || prop.type === "number") {
          const trimmed = String(raw ?? "").trim();
          if (!trimmed) {
            if (reqFields.has(k)) {
              showToast(t("interaction.requiredField", { field: prop.title || k }), "error");
              return;
            }
          } else {
            const num = Number(trimmed);
            if (!Number.isFinite(num)) {
              showToast(t("interaction.requiredField", { field: prop.title || k }), "error");
              return;
            }
            content[k] = prop.type === "integer" ? Math.trunc(num) : num;
          }
        } else {
          const str = String(raw ?? "");
          if (!str.trim() && reqFields.has(k)) {
            showToast(t("interaction.requiredField", { field: prop.title || k }), "error");
            return;
          }
          if (str.trim() || reqFields.has(k) || prop.default !== undefined) {
            content[k] = str;
          }
        }
      }
      await submitInteractionResponse(interaction, { action: "accept", content });
    } else if (action === "form_decline") {
      await submitInteractionResponse(interaction, { action: "decline" });
    } else if (action === "form_cancel") {
      await submitInteractionResponse(interaction, { action: "cancel" });
    } else if (action === "approval_decision") {
      const draft = getOrInitInteractionDraft(interaction);
      const decision = actBtn.dataset.decision || "decline";
      const scope = actBtn.dataset.scope || undefined;
      const note = String(draft.note || "").trim();
      const payload = { decision };
      if (scope) payload.scope = scope;
      if (note) payload.note = note;
      if (interaction.details?.permissions) payload.permissions = interaction.details.permissions;
      await submitInteractionResponse(interaction, payload);
    } else if (action === "exit_plan") {
      const draft = getOrInitInteractionDraft(interaction);
      const actId = actBtn.dataset.actionId || "interactive";
      const fb = String(draft.feedback || "").trim();
      await submitInteractionResponse(interaction, { action: actId, ...(fb ? { feedback: fb } : {}) });
    }
  });

  dock.addEventListener("input", (e) => {
    const target = e.target;
    if (!target || !target.dataset) return;
    const reqId = target.dataset.reqId;
    const interaction = findInteraction(reqId);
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
        mode: hasText || !selected.length ? "custom" : "option"
      };
      target.classList.toggle("is-active", hasText);
      const qWrap = target.closest("[data-iq-qwrap]");
      if (qWrap) {
        for (const b of qWrap.querySelectorAll("[data-iq-select-opt]")) {
          const shouldSel = !hasText && selected.includes(b.dataset.optValue);
          b.classList.toggle("is-selected", shouldSel);
          b.setAttribute("aria-pressed", String(shouldSel));
        }
      }
    } else if (target.dataset.iqField) {
      draft.fields[target.dataset.field] = target.value;
    } else if (target.dataset.iqFeedback) {
      draft.feedback = target.value;
    } else if (target.dataset.iqNote) {
      draft.note = target.value;
    }
  });

  dock.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.repeat) return;
    const target = e.target;
    if (!target?.dataset?.reqId) return;
    const interaction = findInteraction(target.dataset.reqId);
    if (!interaction) return;
    if (interaction.kind === "user_input") {
      const qs = getNormalizedQuestions(interaction);
      if (qs.length === 1 || e.metaKey || e.ctrlKey) {
        e.preventDefault?.();
        await trySubmitUserInput(interaction);
      }
    } else if (interaction.kind === "form_elicitation" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault?.();
      dock.querySelector?.('[data-iq-action="form_accept"]')?.click?.();
    }
  });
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
  const interactionRevision = state.interactionRevision || 0;
  try {
    const [detail, linksRes] = await Promise.all([
      apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId) + "?limit=2000"),
      apiFetch("/api/cross-harness/links").catch(() => ({ links: [] }))
    ]);
    if (selection !== sessionSelection || !isActiveSession(harness, sessionId)) return;
    reconcileSessionInteractions(harness, sessionId, detail, interactionRevision);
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

    renderInteractionsBanner();
    syncAttentionUi();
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
    return detail?.canSteer && detail.session?.id === session.id && detail.activeTurnId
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
  state.activeCanInterrupt = detail.canInterrupt === true;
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
  const interactionRevision = state.interactionRevision || 0;
  const { harness, id } = active;
  focusedRefreshInFlight = true;
  try {
    const detail = await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(id) + "?limit=2000");
    if (!detail?.session || selection !== sessionSelection || revision !== transcriptRevision || !isActiveSession(harness, id)) return;
    if (runId && runId !== detail.activeRunId && runId !== detail.terminalRunId &&
        !(turnId && (turnId === detail.activeTurnId || turnId === detail.terminalTurnId))) return;
    const wasRunning = state.activeSession.status === "running";
    applyFocusedDetail(detail, { mergeLive: Boolean(runId && detail.session.status === "running") });
    upsertSessionSummary(detail.session);
    if (Array.isArray(detail.pendingInteractions) && typeof reconcileSessionInteractions === "function") {
      reconcileSessionInteractions(harness, id, detail, interactionRevision);
      renderInteractionsBanner();
      syncAttentionUi();
      renderInteractionDock();
    }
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
        COPILOT_ACP_TURN_CHANGED: "chat.steerChanged",
        COPILOT_DESKTOP_STEER_TEXT_ONLY: "chat.steerTextOnly",
        COPILOT_ACP_STEER_TEXT_ONLY: "chat.steerTextOnly",
        COPILOT_DESKTOP_STEER_UNAVAILABLE: "chat.steerUnavailable",
        COPILOT_ACP_STEER_UNAVAILABLE: "chat.acpSteerUnavailable",
        COPILOT_DESKTOP_STEER_UNCONFIRMED: "chat.steerUnconfirmed",
        COPILOT_ACP_STEER_UNCONFIRMED: "chat.acpSteerUnconfirmed",
        COPILOT_DESKTOP_STEER_BUSY: "chat.steerBusy",
        COPILOT_ACP_STEER_BUSY: "chat.steerBusy",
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
      if (harness === "copilot" && res?.canSteer === true && (res.turnId || state.activeTurnId)) {
        state.activeNativeTurnDetail = {
          session: { id: nextSessionId, harness: "copilot" },
          canSteer: true,
          canInterrupt: true,
          activeTurnId: res.turnId || state.activeTurnId,
        };
      }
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
  const s = state.activeSession;
  const isDesktopLiveRun = String(state.activeRunId || "").startsWith("desktop_live_");
  if (!state.activeRunId && !(s && state.activeCanInterrupt)) return;
  try {
    if (state.activeRunId && !isDesktopLiveRun) {
      await apiFetch("/api/runs/" + encodeURIComponent(state.activeRunId) + "/interrupt", { method: "POST" });
    } else if (s?.harness && s?.id) {
      await apiFetch(
        "/api/sessions/" + encodeURIComponent(s.harness) + "/" + encodeURIComponent(s.id) + "/interrupt",
        { method: "POST" }
      );
    }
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

  if (type === "hello" || type === "connected") {
    if (Array.isArray(evt.pendingInteractions) && typeof applyInteractionSnapshot === "function") {
      applyInteractionSnapshot(evt.pendingInteractions, evt.pendingInteractionsSeq, { reset: evt.replayReset === true });
      renderInteractionsBanner();
      syncAttentionUi();
      renderRail();
      renderInteractionDock();
      assistantView.syncLiveSessions();
    }
    if (evt.replayReset) {
      state.lastEventSeq = Number(evt.seq) || 0;
      scheduleBootstrapRefresh(0);
      if (state.view === "assistant") void assistantView.activate({ force: true }).catch(() => {});
    }
    if ((reconnect || evt.replayReset) && state.activeSession && state.view === "workspace") {
      // Unsequenced native updates are not replayed. Refresh without clearing chat.
      scheduleFocusedRefresh({ reconcileRun: true });
    }
    if (evt.clientId && typeof sseClientId !== "undefined") {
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
      state.activeCanInterrupt = evt.canInterrupt === true || Boolean(state.activeRunId);
      state.activeTerminalTurn = null;
      state.activeNativeTurnDetail = evt.externalTurn || (evt.harness === "copilot" && evt.canSteer === true)
        ? {
            session: { id: evt.sessionId, harness: evt.harness },
            ...(evt.externalTurn ? { externalTurn: true } : {}),
            canSteer: evt.canSteer === true,
            canInterrupt: evt.canInterrupt === true || Boolean(state.activeRunId),
            activeTurnId: evt.turnId || null,
          }
        : null;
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
      state.activeCanInterrupt = false;
      state.activeNativeTurnDetail = null;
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

  if ((type === "interaction.requested" || type === "interaction.created") && (evt.interaction || evt.requestId)) {
    if (typeof isCoveredInteractionEvent === "function" && isCoveredInteractionEvent(evt.seq)) return;
    const item = evt.interaction || evt;
    upsertPendingInteraction(item);
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderInteractionDock();
    assistantView.syncLiveSessions();
    return;
  }

  if (type === "interaction.resolved") {
    if (typeof isCoveredInteractionEvent === "function" && isCoveredInteractionEvent(evt.seq)) return;
    const reqId = evt.requestId || evt.interaction?.requestId;
    removePendingInteraction(reqId, evt.harness || evt.interaction?.harness || "", evt.sessionId || evt.interaction?.sessionId || "");
    renderInteractionsBanner();
    syncAttentionUi();
    renderRail();
    renderInteractionDock();
    assistantView.syncLiveSessions();
    return;
  }

  if (type === "sessions.sync" && Array.isArray(evt.sessions)) {
    state.sessions = evt.sessions;
    if (Array.isArray(evt.pendingInteractions)) {
      applyInteractionSnapshot(evt.pendingInteractions, evt.pendingInteractionsSeq ?? evt.seq);
    } else if (
      evt.sessions.some(
        (s) =>
          Number(s?.pendingInteractionCount || 0) > 0 &&
          getPendingInteractionsForSession(s.harness, s.id).length < Number(s.pendingInteractionCount || 0)
      )
    ) {
      void refreshPendingInteractions();
    } else {
      for (const item of state.pendingInteractions || []) {
        syncSessionWaitingMetadata(item.harness, item.sessionId);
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
    if (isCurrentSession && !state.activeRunId && evt.session) {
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
  bindInteractionDockEvents();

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

/* Init */
initTheme();
applyI18nToDom(document);
updateLangButton();
initVisualViewportAdaptation();
initEdgeSwipeDrawer();
bindEvents();
bootApp();
