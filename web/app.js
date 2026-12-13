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
  copyTextToClipboard,
  escapeHtml,
  renderMarkdown,
  shortenHomePath
} from "./rich-render.js";
import {
  renderHarnessFilterPills,
  renderSessionRailList
} from "./session-groups.js";
import { createComposerAssistController } from "./composer-assist.js";
import { createDiffDrawerController } from "./diff-drawer.js";
import { createDiscoveryViewController } from "./discovery-view.js";
import { createMemoryViewController } from "./memory-view.js";

const THEME_KEY = "harness_hub_theme";
const GROUP_MODE_KEY = "harness_hub_group_mode";
const SENSITIVE_STORAGE_KEYS = [
  "harness_hub_drafts_v1",
  "harness_hub_unread_v1",
  "harness_hub_active_session_v1",
  "harness_hub_swr_v1"
];

let sseClientId = "web_" + Math.random().toString(36).slice(2, 10);

const state = {
  auth: { authenticated: true, authRequired: false, lanMode: false, mode: "hub", username: "" },
  view: "workspace",
  host: {},
  discovery: null,
  adapters: [],
  models: {},
  sessions: [],
  groups: [],
  quickCommands: [],
  pendingInteractions: [],
  workspaces: [],
  links: [],

  railSearch: "",
  railHarnessFilter: "all",
  railGroupMode: readStorage(GROUP_MODE_KEY, "harness"),
  drawerOpen: false,

  selectedLaunchHarness: "",
  activeSession: null,
  activeMessages: [],
  activeCanReply: true,
  activeRunId: null,
  activeTurnId: null,

  sseStatus: "connecting",
  lastEventSeq: 0
};

let eventSource = null;
let sseReconnectTimer = null;
let sseBackoffMs = 1000;
let bootstrapRefreshTimer = null;
let bootstrapRefreshInFlight = false;
let modalCleanup = null;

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
  for (const key of SENSITIVE_STORAGE_KEYS) {
    try { localStorage.removeItem(key); } catch {}
  }
  state.sessions = [];
  state.activeSession = null;
  state.activeMessages = [];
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
    throw new Error(errMsg);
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

  if (keyboardOpen && !wasOpen && state.activeSession) {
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
  getAdapters: () => state.adapters
});

/* Composer Autocomplete */
async function fetchAssistCatalog(harness, opts = {}) {
  const qs = new URLSearchParams({ harness: harness || "" });
  if (opts.isChat) qs.set("isChat", "1");
  if (opts.isRunning) qs.set("isRunning", "1");
  const res = await apiFetch("/api/assist/catalog?" + qs.toString());
  return Array.isArray(res?.commands) ? res.commands : [];
}

async function fetchAssistMentions(q, cwd) {
  const qs = new URLSearchParams({ q: q || "" });
  if (cwd) qs.set("cwd", cwd);
  const res = await apiFetch("/api/assist/mentions?" + qs.toString());
  return Array.isArray(res?.items) ? res.items : [];
}

const lpAssist = createComposerAssistController({
  textarea: $("lpPromptInput"),
  popoverEl: $("lpAssistPopover"),
  getContext: () => ({
    harness: state.selectedLaunchHarness,
    cwd: $("lpCwdInput")?.value || ""
  }),
  fetchCatalog: fetchAssistCatalog,
  fetchMentions: fetchAssistMentions
});

const chatAssist = createComposerAssistController({
  textarea: $("chatInput"),
  popoverEl: $("chatAssistPopover"),
  getContext: () => ({
    harness: state.activeSession?.harness || "",
    cwd: state.activeSession?.cwd || ""
  }),
  fetchCatalog: (h) => fetchAssistCatalog(h, { isChat: true, isRunning: Boolean(state.activeRunId) }),
  fetchMentions: fetchAssistMentions
});

/* Navigation */
function switchView(viewName) {
  state.view = viewName;
  for (const btn of document.querySelectorAll("[data-view-tab]")) {
    const active = btn.getAttribute("data-view-tab") === viewName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  const ws = $("viewWorkspace");
  const disc = $("viewDiscovery");
  const mem = $("viewMemory");
  if (ws) ws.hidden = viewName !== "workspace";
  if (disc) disc.hidden = viewName !== "discovery";
  if (mem) mem.hidden = viewName !== "memory";

  if (viewName === "discovery") {
    discoveryView.render();
  } else if (viewName === "memory") {
    memoryView.activate();
  } else {
    renderWorkspaceStage();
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

function populateModelSelect(selectEl, harnessId, currentModel = "") {
  if (!selectEl) return;
  const list = getAdapterModels(harnessId);
  const options = ['<option value="">' + escapeHtml(t("launchpad.modelDefault")) + "</option>"];
  for (const m of list) {
    const id = typeof m === "string" ? m : m.id;
    const label = typeof m === "string" ? m : (m.label || m.id);
    const selected = currentModel ? id === currentModel : Boolean(m?.default);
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
  const selectedMode = currentMode || adapter?.defaultMode || modes[0];
  selectEl.innerHTML = modes
    .map((m) => '<option value="' + escapeHtml(m) + '"' + (m === selectedMode ? " selected" : "") + ">" + escapeHtml(m) + "</option>")
    .join("");
}

function buildExternalHandoffContext(appName) {
  if (!state.activeSession) {
    const draft = String($("lpPromptInput")?.value || "").trim();
    return {
      hasSession: Boolean(draft),
      text: draft || ("# Context Handoff -> " + appName + "\n\nWorkspace: " + (state.workspaces[0] || ".") + "\n\nTask:\n")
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
    s.cwd ? "- Workspace: " + s.cwd : "",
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
  state.adapters = Array.isArray(data.adapters) ? data.adapters : [];
  state.models = data.models && typeof data.models === "object" ? data.models : {};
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
  renderInteractionsBanner();
  renderRail();
  if (!preserveChatDom || !state.activeSession) {
    renderWorkspaceStage();
  }
  if (state.view === "discovery") discoveryView.render();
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
  renderHarnessFilterPills($("railHarnessPills"), {
    adapters: state.adapters,
    sessions: state.sessions,
    selected: state.railHarnessFilter,
    lang: getLang()
  });
  const activeKey = state.activeSession ? state.activeSession.harness + ":" + state.activeSession.id : "";
  renderSessionRailList($("railSessionList"), {
    sessions: state.sessions,
    adapters: state.adapters,
    groups: state.groups,
    activeKey,
    mode: state.railGroupMode,
    harnessFilter: state.railHarnessFilter,
    searchQuery: state.railSearch,
    lang: getLang()
  });
}

function renderWorkspaceStage() {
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

function renderLaunchpad() {
  const grid = $("launchpadAdapters");
  const empty = $("launchpadEmpty");
  const form = $("launchpadForm");
  if (!grid) return;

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

  populateModelSelect($("lpModelSelect"), state.selectedLaunchHarness);
  populateModeSelect($("lpModeSelect"), state.selectedLaunchHarness);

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
      (s.cwd ? '<span class="pill chip-mono">' + escapeHtml(shortenHomePath(s.cwd)) + "</span>" : "");
  }

  populateModelSelect($("chatModelSelect"), s.harness, s.model || "");
  populateModeSelect($("chatModeSelect"), s.harness);
}

function renderChatLineage() {
  const strip = $("chatLineageStrip");
  if (!strip || !state.activeSession) return;
  const s = state.activeSession;
  const matched = state.links.filter(
    (l) =>
      (l.from?.harness === s.harness && l.from?.sessionId === s.id) ||
      (l.to?.harness === s.harness && l.to?.sessionId === s.id)
  );
  if (!matched.length) {
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }
  strip.hidden = false;
  strip.innerHTML =
    '<span class="meta-muted">' + escapeHtml(t("chat.lineage")) + ":</span>" +
    matched
      .slice(0, 6)
      .map((link) => {
        const isSource = link.from?.harness === s.harness && link.from?.sessionId === s.id;
        const peer = isSource ? link.to : link.from;
        const arrow = isSource ? "→" : "←";
        const label = arrow + " " + (peer?.harness || "") + ": " + (peer?.title || peer?.sessionId || "");
        return '<button type="button" class="chip-btn" data-jump-session-harness="' + escapeHtml(peer?.harness || "") + '" data-jump-session-id="' + escapeHtml(peer?.sessionId || "") + '">' + escapeHtml(label) + "</button>";
      })
      .join("");
}

function renderSingleMessage(msg) {
  const role = msg.role || "assistant";
  const isCollapsible = Boolean(msg.collapsible || role === "reasoning" || role === "tool");
  const timeStr = formatRelativeTime(msg.createdAtMs, getLang());

  if (isCollapsible) {
    const roleLabel = role === "reasoning" ? t("chat.role.reasoning") : t("chat.role.tool");
    const stepTitle = msg.title || roleLabel;
    const statusCls = msg.status === "running" ? "is-info" : (msg.status === "error" ? "is-error" : "is-good");
    const bodyHtml = role === "tool"
      ? renderMarkdown(String.fromCharCode(96, 96, 96) + "\n" + (msg.text || "") + "\n" + String.fromCharCode(96, 96, 96))
      : renderMarkdown(msg.text || "");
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
      "</div>"
    );
  }

  const roleLabel = t("chat.role." + role);
  const cls = "msg-row is-" + role + (msg.status === "error" ? " is-error" : "");
  const contentHtml = role === "user"
    ? '<div class="md-body"><p class="md-p">' + escapeHtml(msg.text || "").replace(/\n/g, "<br>") + "</p></div>"
    : renderMarkdown(msg.text || "");

  return (
    '<article class="' + cls + '" data-msg-id="' + escapeHtml(msg.id || "") + '">' +
      '<div class="msg-meta">' +
        '<span>' + escapeHtml(roleLabel) + "</span>" +
        (timeStr ? '<span>' + escapeHtml(timeStr) + "</span>" : "") +
      "</div>" +
      '<div class="msg-bubble">' + contentHtml + "</div>" +
    "</article>"
  );
}

function scrollChatToBottom(force = false) {
  const el = $("chatMessages");
  if (!el) return;
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  if (force || nearBottom) {
    el.scrollTop = el.scrollHeight;
  }
}

function renderChatMessages() {
  const el = $("chatMessages");
  if (!el) return;
  if (!state.activeMessages.length) {
    el.innerHTML = '<div class="panel-empty">' + escapeHtml(t("chat.emptyMessages")) + "</div>";
    return;
  }
  const running = state.activeSession?.status === "running" || Boolean(state.activeRunId);
  el.innerHTML =
    state.activeMessages.map(renderSingleMessage).join("") +
    (running ? '<div class="streaming-indicator"><span class="status-dot is-running"></span><span>' + escapeHtml(t("chat.streaming")) + "</span></div>" : "");
  bindCodeCopyHandlers(el);
  scrollChatToBottom(false);
}

function renderChatComposerState() {
  const input = $("chatInput");
  const sendBtn = $("btnChatSend");
  const stopBtn = $("btnChatStop");
  const s = state.activeSession;
  if (!s) return;

  const adapter = getAdapter(s.harness);
  if (input) {
    input.placeholder = state.activeCanReply
      ? t("chat.composerPlaceholder", { harness: adapter ? adapter.name : s.harness })
      : t("chat.readOnly");
    input.disabled = !state.activeCanReply;
  }
  const isRunning = Boolean(state.activeRunId) || s.status === "running";
  if (stopBtn) stopBtn.hidden = !isRunning;
  if (sendBtn) sendBtn.disabled = !state.activeCanReply;
}

/* Pending Interaction Approval Dock (Always displays full command/diff before approval) */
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
  dock.innerHTML = list
    .map((item) => {
      const payloadLines = [];
      if (item.prompt) payloadLines.push(item.prompt);
      if (item.command) payloadLines.push("$ " + item.command);
      if (item.cwd) payloadLines.push("cwd: " + item.cwd);
      if (item.diff) payloadLines.push("\n" + item.diff);
      const fullPayload = payloadLines.join("\n");
      const questions = Array.isArray(item.questions) ? item.questions : [];
      const questionsHtml = questions
        .map((q) => (
          '<label class="form-field">' +
            '<span>' + escapeHtml(q.header ? q.header + " — " + q.question : q.question) + "</span>" +
            (Array.isArray(q.options) && q.options.length
              ? '<select class="field-select" name="q_' + escapeHtml(q.id) + '">' +
                  q.options.map((o) => '<option value="' + escapeHtml(o.label) + '">' + escapeHtml(o.label + (o.description ? " — " + o.description : "")) + "</option>").join("") +
                "</select>"
              : '<input class="field-input" type="' + (q.isSecret ? "password" : "text") + '" name="q_' + escapeHtml(q.id) + '" placeholder="' + escapeHtml(t("interaction.answerPlaceholder")) + '">') +
          "</label>"
        ))
        .join("");

      return (
        '<form class="interaction-card" data-interaction-form="' + escapeHtml(item.requestId) + '">' +
          '<div class="interaction-head">' +
            '<strong>' + escapeHtml(item.title || t("interaction.title")) + "</strong>" +
            '<span class="pill">' + escapeHtml(item.kind || "approval") + "</span>" +
          "</div>" +
          '<p class="interaction-notice">' + escapeHtml(t("interaction.reviewNotice")) + "</p>" +
          (fullPayload ? '<pre class="interaction-payload">' + escapeHtml(fullPayload) + "</pre>" : "") +
          questionsHtml +
          '<input class="field-input" type="text" name="note" placeholder="' + escapeHtml(t("interaction.notePlaceholder")) + '">' +
          '<div class="interaction-actions">' +
            (questions.length
              ? '<button type="submit" class="btn btn-primary btn-sm" data-decision="approve">' + escapeHtml(t("interaction.submit")) + "</button>"
              : '<button type="button" class="btn btn-primary btn-sm" data-interaction-decision="approve">' + escapeHtml(t("interaction.approve")) + "</button>") +
            '<button type="button" class="btn btn-danger btn-sm" data-interaction-decision="deny">' + escapeHtml(t("interaction.deny")) + "</button>" +
          "</div>" +
        "</form>"
      );
    })
    .join("");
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
async function selectSession(harness, sessionId) {
  if (!harness || !sessionId) return;
  if (window.innerWidth <= 1024) setDrawerOpen(false);
  switchView("workspace");

  const existing = state.sessions.find((s) => s.harness === harness && s.id === sessionId);
  state.activeSession = existing || { harness, id: sessionId, title: sessionId, status: "idle" };
  state.activeMessages = [];
  state.activeRunId = null;
  renderRail();
  renderWorkspaceStage();

  try {
    const [detail, linksRes] = await Promise.all([
      apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId)),
      apiFetch("/api/cross-harness/links").catch(() => ({ links: [] }))
    ]);
    state.activeSession = detail?.session || state.activeSession;
    state.activeMessages = Array.isArray(detail?.messages) ? detail.messages : [];
    state.activeCanReply = detail?.canReply !== false;
    state.activeTurnId = detail?.activeTurnId || null;
    if (Array.isArray(linksRes?.links)) state.links = linksRes.links;

    const draft = loadDrafts()[harness + ":" + sessionId] || "";
    const input = $("chatInput");
    if (input) {
      input.value = draft;
      autoGrowTextarea(input);
    }

    reportFocus(harness, sessionId);
    renderRail();
    renderWorkspaceStage();
    scrollChatToBottom(true);
  } catch (err) {
    showToast(err?.message || String(err), "error");
  }
}

async function reportFocus(harness, sessionId) {
  try {
    await apiFetch("/api/events/focus", {
      method: "POST",
      body: JSON.stringify({ clientId: sseClientId, harness: harness || "", sessionId: sessionId || "" })
    });
  } catch {}
}

async function sendMessage({ harness, sessionId = "", cwd = "", prompt, model = "", mode = "" }) {
  const cleanPrompt = String(prompt || "").trim();
  if (!cleanPrompt || !harness) return;
  try {
    const res = await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/send", {
      method: "POST",
      body: JSON.stringify({
        sessionId: sessionId || undefined,
        cwd: cwd || undefined,
        prompt: cleanPrompt,
        model: model || undefined,
        mode: mode || undefined
      })
    });
    const nextSessionId = res?.sessionId || sessionId;
    state.activeRunId = res?.runId || null;

    if (!state.activeSession || state.activeSession.id !== nextSessionId || state.activeSession.harness !== harness) {
      const summary = {
        id: nextSessionId,
        harness,
        title: cleanPrompt.slice(0, 64),
        preview: cleanPrompt.slice(0, 120),
        cwd,
        model,
        status: "running",
        updatedAtMs: Date.now(),
        createdAtMs: Date.now()
      };
      upsertSessionSummary(summary);
      await selectSession(harness, nextSessionId);
      state.activeRunId = res?.runId || state.activeRunId;
      renderChatComposerState();
    } else {
      state.activeSession.status = "running";
      upsertSessionSummary({ ...state.activeSession, status: "running", updatedAtMs: Date.now() });
      renderRail();
      renderChatHeader();
      renderChatComposerState();
    }
  } catch (err) {
    showToast(t("chat.sendFailed", { error: err?.message || String(err) }), "error");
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
          await apiFetch("/api/sessions/" + encodeURIComponent(harness) + "/" + encodeURIComponent(sessionId), {
            method: "PATCH",
            body: JSON.stringify({ title })
          });
          s.title = title;
          if (state.activeSession && state.activeSession.harness === harness && state.activeSession.id === sessionId) {
            state.activeSession.title = title;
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
          state.sessions = state.sessions.filter((item) => !(item.harness === harness && item.id === sessionId));
          if (state.activeSession && state.activeSession.harness === harness && state.activeSession.id === sessionId) {
            state.activeSession = null;
            state.activeMessages = [];
          }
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
  const targets = state.adapters.filter((a) => a.available);
  if (!targets.length) {
    showToast(t("handoff.noTargets"), "error");
    return;
  }
  const defaultTarget = targets.find((a) => a.id !== s.harness) || targets[0];

  openModal({
    title: t("handoff.title"),
    subtitle: t("handoff.subtitle"),
    bodyHtml:
      '<form class="modal-form" data-handoff-form="1">' +
        '<div class="form-row-2">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("handoff.mode")) + "</span>" +
            '<select class="field-select" name="flow">' +
              '<option value="handoff">' + escapeHtml(t("handoff.modeHandoff")) + "</option>" +
              '<option value="relay">' + escapeHtml(t("handoff.modeRelay")) + "</option>" +
            "</select>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("handoff.targetHarness")) + "</span>" +
            '<select class="field-select" name="targetHarness">' +
              targets.map((a) => '<option value="' + escapeHtml(a.id) + '"' + (a.id === defaultTarget.id ? " selected" : "") + ">" + escapeHtml(a.name || a.id) + (a.remote ? " (" + (a.nodeName || "LAN") + ")" : "") + "</option>").join("") +
            "</select>" +
          "</label>" +
        "</div>" +
        '<label class="form-field">' +
          '<span>' + escapeHtml(t("handoff.targetModel")) + "</span>" +
          '<select class="field-select" name="targetModel" id="handoffModelSelect"></select>' +
        "</label>" +
        '<label class="form-field">' +
          '<span>' + escapeHtml(t("handoff.instructions")) + "</span>" +
          '<textarea class="field-textarea" rows="3" name="note" placeholder="' + escapeHtml(t("handoff.instructionsPlaceholder")) + '"></textarea>' +
        "</label>" +
        '<div id="handoffPreviewBox" hidden></div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-secondary" data-handoff-preview="1">' + escapeHtml(t("handoff.preview")) + "</button>" +
          '<button type="submit" class="btn btn-primary" data-handoff-submit="1">' + escapeHtml(t("handoff.execute")) + "</button>" +
        "</div>" +
      "</form>",
    onMount(root) {
      const form = root.querySelector("[data-handoff-form]");
      const targetSel = form?.elements?.targetHarness;
      const modelSel = root.querySelector("#handoffModelSelect");
      const flowSel = form?.elements?.flow;
      const submitBtn = root.querySelector("[data-handoff-submit]");

      populateModelSelect(modelSel, defaultTarget.id);
      targetSel?.addEventListener("change", () => populateModelSelect(modelSel, targetSel.value));
      flowSel?.addEventListener("change", () => {
        if (submitBtn) submitBtn.textContent = flowSel.value === "relay" ? t("handoff.executeRelay") : t("handoff.execute");
      });

      root.querySelector("[data-handoff-preview]")?.addEventListener("click", async () => {
        const box = root.querySelector("#handoffPreviewBox");
        if (!box) return;
        try {
          const res = await apiFetch("/api/cross-harness/handoff/preview", {
            method: "POST",
            body: JSON.stringify({
              sourceHarness: s.harness,
              sourceSessionId: s.id,
              targetHarness: targetSel.value,
              note: form.elements.note?.value || ""
            })
          });
          box.hidden = false;
          box.innerHTML =
            '<div class="section-eyebrow" style="margin-bottom:6px">' + escapeHtml(t("handoff.previewHeading")) + "</div>" +
            '<pre class="compact-pre">' + escapeHtml(res?.prompt || "") + "</pre>";
        } catch (err) {
          showToast(err?.message || String(err), "error");
        }
      });

      form?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const flow = flowSel.value;
        const targetHarness = targetSel.value;
        const targetModel = modelSel?.value || undefined;
        const note = String(form.elements.note?.value || "").trim();
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = t("handoff.running");
        }
        try {
          if (flow === "relay") {
            const res = await apiFetch("/api/cross-harness/relay", {
              method: "POST",
              body: JSON.stringify({
                fromHarness: s.harness,
                fromSessionId: s.id,
                toHarness: targetHarness,
                model: targetModel,
                prompt: note || t("handoff.defaultRelayPrompt")
              })
            });
            closeModal();
            showToast(t("handoff.relaySuccess"));
            if (res?.reply) {
              const input = $("chatInput");
              if (input) {
                input.value = (input.value ? input.value + "\n\n" : "") + "[Relay from " + targetHarness + "]\n" + res.reply;
                autoGrowTextarea(input);
              }
            }
          } else {
            const res = await apiFetch("/api/cross-harness/handoff", {
              method: "POST",
              body: JSON.stringify({
                sourceHarness: s.harness,
                sourceSessionId: s.id,
                targetHarness,
                model: targetModel,
                targetModel,
                note
              })
            });
            closeModal();
            showToast(t("handoff.success"));
            const targetSid = res?.sessionId || res?.targetSessionId;
            if (targetSid) {
              await selectSession(targetHarness, targetSid);
            }
          }
        } catch (err) {
          showToast(err?.message || String(err), "error");
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = flow === "relay" ? t("handoff.executeRelay") : t("handoff.execute");
          }
        }
      });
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
      { section: t("palette.section.actions"), title: t("palette.action.newChat"), sub: "", run: () => { state.activeSession = null; switchView("workspace"); } },
      { section: t("palette.section.actions"), title: t("palette.action.discovery"), sub: "", run: () => switchView("discovery") },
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
function handleSsePayload(evt) {
  if (!evt || typeof evt !== "object") return;
  if (Number.isFinite(Number(evt.seq)) && Number(evt.seq) > state.lastEventSeq) {
    state.lastEventSeq = Number(evt.seq);
  }

  const type = evt.type || "";

  if (type === "hello") {
    if (evt.clientId) {
      sseClientId = String(evt.clientId);
      if (state.activeSession) {
        reportFocus(state.activeSession.harness, state.activeSession.id);
      }
    }
    return;
  }

  const isCurrentSession =
    state.activeSession &&
    evt.harness === state.activeSession.harness &&
    evt.sessionId === state.activeSession.id;

  if (type === "turn.started") {
    upsertSessionSummary({
      id: evt.sessionId,
      harness: evt.harness,
      status: "running",
      model: evt.model || undefined,
      updatedAtMs: evt.timestampMs || Date.now()
    });
    if (isCurrentSession) {
      state.activeSession.status = "running";
      state.activeRunId = evt.runId || state.activeRunId;
      state.activeTurnId = evt.turnId || state.activeTurnId;
      renderChatHeader();
      renderChatComposerState();
    }
    renderRail();
    return;
  }

  if (type === "message.created" && evt.message) {
    if (isCurrentSession) {
      const idx = state.activeMessages.findIndex((m) => m.id === evt.message.id);
      if (idx >= 0) {
        state.activeMessages[idx] = { ...state.activeMessages[idx], ...evt.message };
      } else {
        state.activeMessages.push(evt.message);
      }
      renderChatMessages();
    }
    return;
  }

  if (type === "message.delta") {
    if (isCurrentSession) {
      const msgId = evt.messageId || evt.message?.id || "";
      let target = msgId ? state.activeMessages.find((m) => m.id === msgId) : null;
      if (!target) {
        target = {
          id: msgId || ("stream_" + Date.now()),
          role: evt.role || "assistant",
          text: "",
          status: "running",
          createdAtMs: Date.now()
        };
        state.activeMessages.push(target);
      }
      if (typeof evt.text === "string") {
        target.text = evt.text;
      } else if (typeof evt.delta === "string") {
        target.text = String(target.text || "") + evt.delta;
      }
      renderChatMessages();
    }
    return;
  }

  if (type === "message.completed" && (evt.message || evt.messageId)) {
    if (isCurrentSession) {
      const msgId = evt.message?.id || evt.messageId;
      const idx = state.activeMessages.findIndex((m) => m.id === msgId);
      if (idx >= 0) {
        state.activeMessages[idx] = {
          ...state.activeMessages[idx],
          ...(evt.message || {}),
          status: evt.message?.status || "completed"
        };
      } else if (evt.message) {
        state.activeMessages.push(evt.message);
      }
      renderChatMessages();
    }
    return;
  }

  if (type === "turn.completed" || type === "turn.error" || type === "turn.interrupted") {
    const nextStatus = type === "turn.error" || evt.status === "error" ? "error" : "idle";
    upsertSessionSummary({
      id: evt.sessionId,
      harness: evt.harness,
      status: nextStatus,
      updatedAtMs: Date.now(),
      unread: !isCurrentSession
    });
    if (isCurrentSession) {
      state.activeSession.status = nextStatus;
      state.activeRunId = null;
      state.activeTurnId = null;
      renderChatHeader();
      renderChatMessages();
      renderChatComposerState();
    }
    renderRail();
    return;
  }

  if (type === "interaction.created" && evt.interaction) {
    const item = evt.interaction;
    state.pendingInteractions = [
      ...state.pendingInteractions.filter((i) => i.requestId !== item.requestId),
      item
    ];
    upsertSessionSummary({ id: item.sessionId, harness: item.harness, status: "waiting_input" });
    renderInteractionsBanner();
    renderRail();
    renderInteractionDock();
    return;
  }

  if (type === "interaction.resolved") {
    const reqId = evt.requestId || evt.interaction?.requestId;
    if (reqId) {
      state.pendingInteractions = state.pendingInteractions.filter((i) => i.requestId !== reqId);
    }
    renderInteractionsBanner();
    renderInteractionDock();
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
    if (isCurrentSession && evt.meta?.title) {
      state.activeSession.title = evt.meta.title;
      renderChatHeader();
    }
    renderRail();
    return;
  }

  if (type === "session.deleted" && evt.harness && evt.sessionId) {
    state.sessions = state.sessions.filter(
      (item) => !(item.harness === evt.harness && item.id === evt.sessionId)
    );
    if (isCurrentSession) {
      state.activeSession = null;
      state.activeMessages = [];
      renderWorkspaceStage();
    }
    renderRail();
    return;
  }

  if (type === "memory.updated" && state.view === "memory") {
    memoryView.loadOverview();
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
    sseBackoffMs = 1000;
    state.sseStatus = "live";
    renderSseStatus();
    if (state.activeSession) {
      reportFocus(state.activeSession.harness, state.activeSession.id);
    }
  };

  es.onmessage = (e) => {
    if (e.lastEventId) {
      const seq = Number(e.lastEventId);
      if (Number.isFinite(seq) && seq > state.lastEventSeq) state.lastEventSeq = seq;
    }
    if (!e.data) return;
    try {
      handleSsePayload(JSON.parse(e.data));
    } catch {}
  };

  es.onerror = () => {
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
  } catch (err) {
    showToast(err?.message || String(err), "error");
  }
}

/* Event Wiring */
function bindEvents() {
  // Topbar & navigation
  $("btnToggleDrawer")?.addEventListener("click", () => setDrawerOpen(!state.drawerOpen));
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
    renderLaunchpad();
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

  $("lpPromptInput")?.addEventListener("keydown", (e) => {
    if (lpAssist.handleKeyDown(e)) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $("launchpadForm")?.requestSubmit();
    }
  });

  $("launchpadForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const promptEl = $("lpPromptInput");
    const prompt = String(promptEl?.value || "").trim();
    if (!prompt || !state.selectedLaunchHarness) return;
    const cwd = String($("lpCwdInput")?.value || "").trim();
    const model = $("lpModelSelect")?.value || "";
    const mode = $("lpModeSelect")?.value || "";
    promptEl.value = "";
    await sendMessage({ harness: state.selectedLaunchHarness, cwd, prompt, model, mode });
  });

  // Chat Stage
  $("btnBackLaunchpad")?.addEventListener("click", () => {
    state.activeSession = null;
    reportFocus("", "");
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

  $("chatLineageStrip")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump-session-id]");
    if (!btn) return;
    selectSession(btn.getAttribute("data-jump-session-harness"), btn.getAttribute("data-jump-session-id"));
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
  $("btnChatStop")?.addEventListener("click", () => interruptActiveRun());

  $("chatInput")?.addEventListener("input", (e) => {
    autoGrowTextarea(e.target);
    if (state.activeSession) {
      saveDraft(state.activeSession.harness + ":" + state.activeSession.id, e.target.value);
    }
  });

  $("chatInput")?.addEventListener("keydown", (e) => {
    if (chatAssist.handleKeyDown(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouchCompactViewport()) {
      e.preventDefault();
      $("chatComposerForm")?.requestSubmit();
    }
  });

  $("chatComposerForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const s = state.activeSession;
    const input = $("chatInput");
    if (!s || !input) return;
    const prompt = String(input.value || "").trim();
    if (!prompt) return;
    input.value = "";
    autoGrowTextarea(input);
    saveDraft(s.harness + ":" + s.id, "");
    await sendMessage({
      harness: s.harness,
      sessionId: s.id,
      cwd: s.cwd || "",
      prompt,
      model: $("chatModelSelect")?.value || s.model || "",
      mode: $("chatModeSelect")?.value || ""
    });
  });

  // Modal close handlers
  $("modalBackdrop")?.addEventListener("click", (e) => {
    if (e.target === $("modalBackdrop") || e.target.closest("[data-close-modal]")) {
      closeModal();
    }
  });

  // Global keyboard shortcuts (Cmd/Ctrl+K, Escape)
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (e.key === "Escape") {
      if (!$("modalBackdrop")?.hidden) {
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
    renderSseStatus();
    renderInteractionsBanner();
    renderRail();
    renderWorkspaceStage();
    if (state.view === "discovery") discoveryView.render();
    if (state.view === "memory") memoryView.render();
    if (diffDrawer.isOpen()) diffDrawer.render();
    if (lpAssist.isOpen()) lpAssist.render();
    if (chatAssist.isOpen()) chatAssist.render();
  });
}

async function submitInteractionForm(form, decision) {
  const reqId = form.getAttribute("data-interaction-form");
  if (!reqId) return;
  const answers = {};
  for (const el of form.elements) {
    if (el.name && el.name.startsWith("q_")) {
      answers[el.name.slice(2)] = el.value;
    }
  }
  const note = String(form.elements.note?.value || "").trim();
  try {
    await apiFetch("/api/interactions/" + encodeURIComponent(reqId) + "/respond", {
      method: "POST",
      body: JSON.stringify({
        decision,
        answers: Object.keys(answers).length ? answers : undefined,
        note: note || undefined
      })
    });
    state.pendingInteractions = state.pendingInteractions.filter((i) => i.requestId !== reqId);
    renderInteractionsBanner();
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
