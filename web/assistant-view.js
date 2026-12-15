import { formatRelativeTime, getLang, t } from "./i18n.js";
import { getAssistantDispatchOutcome, getAssistantThreadStatus, isActiveDispatch } from "./assistant-status.js";
import { bindComposerEnter } from "./composer-enter.js";
import { mountComposerImages } from "./composer-images.js";
import { formatModelEffort, getModelEffortOptions } from "./model-effort.js";
import { formatModelCapability } from "./model-capability.js";
import { bindRichMediaHandlers, copyTextToClipboard, escapeHtml, hydrateMermaidBlocks, renderMarkdown, renderMessageImagesHtml, shortenHomePath } from "./rich-render.js";

function fmtElapsed(startMs, endMs) {
  const s = Number(startMs || 0);
  if (!s) return "";
  const e = Number(endMs || 0) || Date.now();
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60);
  return m + "m " + (sec % 60) + "s";
}

function fmtCompactTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(1) + "M";
  if (num >= 1_000) return (num / 1_000).toFixed(1) + "k";
  return String(Math.round(num));
}

function isNearBottom(el, threshold = 110) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

function scrollToBottom(el) {
  if (!el) return;
  requestAnimationFrame(() => {
    el.scrollTop = el.scrollHeight;
  });
}

export function resolveEffectiveDispatchStatus(d, allowLive, liveSess = null) {
  const outstanding = isActiveDispatch(d);
  if (!allowLive || !outstanding || (liveSess?.activeRunId && liveSess.activeRunId !== d.runId) ||
      !["running", "waiting_input"].includes(liveSess?.status)) liveSess = null;
  const liveSt = liveSess?.status || (allowLive && outstanding ? d?.liveSessionStatus || "" : "");
  if (d?.status === "waiting_input" || liveSt === "waiting_input") {
    return {
      status: "waiting_input",
      isLiveOverride: d?.status !== "waiting_input",
      liveProgress: liveSess?.progressText || "",
    };
  }
  if (d?.status === "running" || liveSt === "running") {
    return {
      status: "running",
      isLiveOverride: d?.status !== "running",
      liveProgress: liveSess?.progressText || "",
    };
  }
  return { status: d?.status || "", isLiveOverride: false, liveProgress: "" };
}

function getThreadLiveDispatches(turns, getLiveSession) {
  const latest = new Map();
  const liveSessions = new Map();
  for (const turn of turns) {
    const dispatch = turn.dispatches?.at(-1);
    if (!dispatch?.harness || !dispatch.sessionId) continue;
    const key = JSON.stringify([dispatch.harness, dispatch.sessionId]);
    if (!liveSessions.has(key)) liveSessions.set(key, getLiveSession?.(dispatch.harness, dispatch.sessionId));
    const live = liveSessions.get(key);
    if (!live || (live.activeRunId && live.activeRunId !== dispatch.runId)) continue;
    const prev = latest.get(key)?.dispatch;
    if (!prev || Number(dispatch.startedAtMs || 0) >= Number(prev.startedAtMs || 0)) {
      latest.set(key, { dispatch, live });
    }
  }
  return new Map([...latest.values()].map(({ dispatch, live }) => [dispatch, live]));
}

export function createAssistantViewController({
  containerEl,
  apiFetch,
  showToast,
  getAdapters,
  getModels,
  getWorkspaces,
  getLiveSession,
  onOpenSession,
  onOpenDiscovery,
  syncBrowserHash,
}) {
  const ast = {
    mounted: false,
    loaded: false,
    loading: false,
    sending: false,
    drawerOpen: false,
    preferences: {
      masterModel: "auto",
      dispatchMode: "auto",
      autoEscalate: false,
      autoFallbackMaster: true,
    },
    savedPreferences: {},
    preferencesRevision: -1,
    pendingPreferences: new Map(),
    preferencesSave: Promise.resolve(),
    effectiveMasterModel: "builtin:heuristic",
    masterModels: [],
    masterHealth: null,
    telemetry: null,
    adapters: [],
    threads: [],
    activeThreadId: "",
    activeThread: null,
    threadSelection: 0,
    composerImages: null,
    composerDrafts: new Map(),
    composerGeneration: 0,
    expandedCustomEscalate: new Set(),
    overrideDrafts: new Map(),
    conversationHtml: null,
    renderedThreadId: "",
    pendingConversationRender: null,
    transcriptPointerId: null,
  };

  function getEl(id) {
    return containerEl?.querySelector("#" + id) || document.getElementById(id);
  }

  function composerKey() {
    return ast.activeThreadId || "new";
  }

  function hasComposerDraft(key = composerKey()) {
    const ta = getEl("astComposerInput");
    const text = key === composerKey()
      ? String(ta?.value || "")
      : String(ast.composerDrafts.get(key) || "");
    const hasImages = key === composerKey()
      ? Boolean(ast.composerImages?.snapshot?.()?.entries?.length)
      : false;
    return Boolean(text.trim() || hasImages);
  }

  function syncAssistantHash(route) {
    if (!containerEl?.hidden) syncBrowserHash?.(route);
  }

  function resizeComposer(input) {
    input.style.height = "auto";
    input.style.height = Math.min(160, Math.max(28, input.scrollHeight)) + "px";
  }

  function renderComposerDraft() {
    const input = getEl("astComposerInput");
    const draft = ast.composerDrafts.get(composerKey()) || "";
    if (input && input.value !== draft) {
      input.value = draft;
      resizeComposer(input);
    }
    ast.composerImages?.update();
  }

  function selectThread(threadId, thread) {
    ast.activeThread = thread;
    if (ast.activeThreadId === threadId) return;
    ast.activeThreadId = threadId;
    ast.threadSelection += 1;
    renderComposerDraft();
  }

  function clearComposerDrafts() {
    ast.composerGeneration += 1;
    ast.composerDrafts.clear();
    ast.overrideDrafts.clear();
    ast.composerImages?.clearAll();
    renderComposerDraft();
  }

  function updateTopbarBadge() {
    const badge = document.getElementById("navAssistantBadge");
    if (!badge) return;
    const activeCount = (ast.threads || []).filter((th) =>
      ["running", "native_running", "waiting_input", "awaiting_confirm", "needs_escalation"].includes(
        th.status
      )
    ).length;
    if (activeCount > 0) {
      badge.textContent = String(activeCount);
      badge.hidden = false;
    } else {
      badge.textContent = "";
      badge.hidden = true;
    }
  }

  function setDrawerOpen(open) {
    ast.drawerOpen = Boolean(open);
    getEl("astSidebar")?.classList.toggle("is-open", ast.drawerOpen);
    getEl("astDrawerBackdrop")?.classList.toggle("is-open", ast.drawerOpen);
  }

  function toggleDrawer(force) {
    if (typeof force === "boolean") setDrawerOpen(force);
    else setDrawerOpen(!ast.drawerOpen);
  }

  function modelDisplayName(spec) {
    if (!spec) return t("assistant.masterAuto");
    if (getLang() === "zh" && spec.labelZh) return spec.labelZh;
    return spec.label || spec.id;
  }

  function modelBadgeText(spec) {
    if (!spec) return "";
    return getLang() === "zh" ? spec.badgeZh || spec.badgeEn || "" : spec.badgeEn || spec.badgeZh || "";
  }

  function findMasterSpec(id) {
    return (ast.masterModels || []).find((m) => m.id === id) || null;
  }

  function syncThreadLiveStates(turns) {
    if (!Array.isArray(turns) || typeof getLiveSession !== "function") return turns;
    for (const turn of turns) {
      const list = turn.dispatches || [];
      for (let i = 0; i < list.length - 1; i += 1) {
        if (list[i]?.liveSessionStatus) delete list[i].liveSessionStatus;
      }
      const lastD = list.at(-1);
      if (!lastD?.harness || !lastD.sessionId) continue;
      const live = getLiveSession(lastD.harness, lastD.sessionId);
      if (
        (turn === turns.at(-1) || isActiveDispatch(lastD)) &&
        (live?.status === "running" || live?.status === "waiting_input")
      ) {
        lastD.liveSessionStatus = live.status;
      } else if (lastD.liveSessionStatus) {
        delete lastD.liveSessionStatus;
      }
    }
    return turns;
  }

  function upsertThreadSummary(th) {
    if (!th?.id) return;
    const turns = Array.isArray(th.turns) ? syncThreadLiveStates(th.turns) : [];
    const lastTurn = turns[turns.length - 1] || null;
    const summary =
      th.turnCount != null
        ? th
        : {
            id: th.id,
            title: th.title || t("assistant.newThread"),
            createdAtMs: th.createdAtMs,
            updatedAtMs: th.updatedAtMs,
            turnCount: turns.length,
            linkedSessionCount: (th.linkedSessions || []).length,
            preview: lastTurn ? String(lastTurn.userPrompt || (lastTurn.images?.length ? t("composer.imageMessage") : "")).slice(0, 80) : "",
            status: getAssistantThreadStatus(turns),
          };
    const idx = ast.threads.findIndex((x) => x.id === summary.id);
    if (idx >= 0) ast.threads[idx] = { ...ast.threads[idx], ...summary };
    else ast.threads.unshift(summary);
    ast.threads.sort((a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0));
    updateTopbarBadge();
  }

  function mountScaffold() {
    if (ast.mounted || !containerEl) return;
    containerEl.innerHTML = [
      '<div class="ast-drawer-backdrop" id="astDrawerBackdrop"></div>',
      '<aside class="ast-sidebar" id="astSidebar">',
      '  <div class="ast-sidebar-top">',
      '    <button type="button" class="ast-new-btn" id="astBtnNewThread">',
      '      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 5v14M5 12h14"/></svg>',
      '      <span id="astNewThreadLabel"></span>',
      "    </button>",
      '    <div class="ast-pulse-grid" id="astPulseGrid"></div>',
      "  </div>",
      '  <div class="ast-sidebar-head">',
      '    <span id="astThreadsHeading"></span>',
      '    <span id="astThreadCount">0</span>',
      "  </div>",
      '  <div class="ast-thread-list" id="astThreadList"></div>',
      "</aside>",
      '<div class="ast-main">',
      '  <div class="ast-header">',
      '    <div class="ast-header-left">',
      '      <button type="button" class="ast-mobile-drawer-btn" id="astBtnMobileDrawer"></button>',
      '      <h2 class="ast-header-title" id="astHeaderTitle"></h2>',
      '      <span class="ast-master-health" id="astMasterHealth"><span class="ast-dot"></span><span></span></span>',
      "    </div>",
      '    <div class="ast-header-controls">',
      '      <select class="ast-control-select" id="astMasterModelSelect"></select>',
      '      <div class="ast-seg" role="group">',
      '        <button type="button" class="ast-seg-btn is-active" data-dispatch-mode="auto" id="astModeAutoBtn"></button>',
      '        <button type="button" class="ast-seg-btn" data-dispatch-mode="plan" id="astModePlanBtn"></button>',
      "      </div>",
      '      <button type="button" class="ast-toggle-chip" id="astBtnAutoEscalate"></button>',
      '      <button type="button" class="ast-icon-action" id="astBtnRefresh"></button>',
      "    </div>",
      "  </div>",
      '  <div class="ast-viewport" id="astViewport">',
      '    <div class="ast-stream" id="astStream"></div>',
      "  </div>",
      '  <div class="ast-composer-wrap">',
      '    <form class="ast-composer-form" id="astComposerForm">',
      '      <div class="composer-image-previews" id="astImagePreviews" hidden></div>',
      '      <input type="file" id="astImageInput" multiple hidden>',
      '      <div class="ast-composer-box">',
      '        <button type="button" class="ast-image-btn composer-image-button" id="astBtnImage">',
      '          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1"/><path d="m3 17 5-4 3 2 4-5 6 6"/></svg>',
      '        </button>',
      '        <textarea class="ast-composer-input" id="astComposerInput" rows="1" enterkeyhint="send"></textarea>',
      '        <button type="submit" class="ast-send-btn" id="astBtnSend"></button>',
      "      </div>",
      '      <div class="ast-composer-foot">',
      '        <span id="astComposerHint"></span>',
      '        <span id="astComposerKeys"></span>',
      "      </div>",
      "    </form>",
      "  </div>",
      "</div>",
    ].join("\n");

    bindStaticEvents();
    ast.mounted = true;
  }

  function applyPreferences({ preferences, preferencesRevision = 0 } = {}) {
    if (preferences && preferencesRevision >= ast.preferencesRevision) {
      ast.savedPreferences = { ...ast.savedPreferences, ...preferences };
      ast.preferencesRevision = preferencesRevision;
    }
    Object.assign(ast.preferences, ast.savedPreferences);
    for (const [name, draft] of ast.pendingPreferences) ast.preferences[name] = draft.value;
  }

  function savePreference(name, value) {
    const draft = { value };
    ast.pendingPreferences.set(name, draft);
    ast.preferences[name] = value;
    renderHeaderControls();
    ast.preferencesSave = ast.preferencesSave.then(async () => {
      if (ast.pendingPreferences.get(name) !== draft) return false;
      try {
        const snapshot = await apiFetch("/api/assistant/preferences", {
          method: "PATCH",
          body: JSON.stringify({ [name]: value }),
        });
        if (ast.pendingPreferences.get(name) === draft) ast.pendingPreferences.delete(name);
        applyPreferences(snapshot);
        renderHeaderControls();
        return true;
      } catch (err) {
        if (ast.pendingPreferences.get(name) === draft) showToast?.(err?.message || String(err), "error");
        return false;
      }
    });
    return ast.preferencesSave;
  }

  function flushConversationRender() {
    if (ast.pendingConversationRender) renderConversation(ast.pendingConversationRender);
  }

  function bindStaticEvents() {
    getEl("astDrawerBackdrop")?.addEventListener("click", () => setDrawerOpen(false));
    getEl("astBtnMobileDrawer")?.addEventListener("click", () => toggleDrawer());

    getEl("astBtnNewThread")?.addEventListener("click", async () => {
      setDrawerOpen(false);
      if (!ast.activeThreadId && hasComposerDraft("new")) {
        showToast?.(t("assistant.newThreadDraftPending"));
        getEl("astComposerInput")?.focus();
        return;
      }
      const selection = ast.threadSelection;
      try {
        const res = await apiFetch("/api/assistant/threads", {
          method: "POST",
          body: JSON.stringify({}),
        });
        if (res?.thread) {
          upsertThreadSummary(res.thread);
          if (selection !== ast.threadSelection) {
            renderThreadList();
            return;
          }
          selectThread(res.thread.id, res.thread);
          renderAll({ scrollBottom: true });
          syncAssistantHash({ view: "assistant", id: res.thread.id });
          getEl("astComposerInput")?.focus();
        }
      } catch (err) {
        showToast?.(err?.message || String(err), "error");
      }
    });

    getEl("astMasterModelSelect")?.addEventListener("change", (e) => savePreference("masterModel", e.target.value));

    containerEl.querySelectorAll("[data-dispatch-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-dispatch-mode");
        if (!mode || mode === ast.preferences.dispatchMode) return;
        return savePreference("dispatchMode", mode);
      });
    });

    getEl("astBtnAutoEscalate")?.addEventListener("click", async () => {
      const next = !ast.preferences.autoEscalate;
      if (await savePreference("autoEscalate", next)) {
        showToast?.(
          next ? t("assistant.autoEscalateEnabledToast") : t("assistant.autoEscalateDisabledToast")
        );
      }
    });

    getEl("astBtnRefresh")?.addEventListener("click", async () => {
      await activate({ force: true, probe: true });
      showToast?.(t("assistant.refreshed"));
    });

    const ta = getEl("astComposerInput");
    const form = getEl("astComposerForm");
    ast.composerImages = mountComposerImages({
      button: getEl("astBtnImage"),
      input: getEl("astImageInput"),
      previews: getEl("astImagePreviews"),
      textarea: ta,
      dropTarget: form,
      getKey: composerKey,
      getSupport: () => !ast.loaded || getKnownAdapters().some(isImageAdapter),
      unsupportedMessage: () => t("assistant.imagesUnsupported"),
      notify: (message) => showToast?.(message, "error"),
    });
    ta?.addEventListener("input", () => {
      resizeComposer(ta);
      if (ta.value) ast.composerDrafts.set(composerKey(), ta.value);
      else ast.composerDrafts.delete(composerKey());
    });
    bindComposerEnter(ta, form);
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      await submitPrompt();
    });

    const stream = getEl("astStream");
    bindRichMediaHandlers(stream);
    stream?.addEventListener("click", onStreamClick);
    stream?.addEventListener("change", onStreamChange);
    stream?.addEventListener("focusout", (e) => {
      const form = e.target.closest(".ast-override-form");
      if (!ast.pendingConversationRender || !form || form.contains(e.relatedTarget)) return;
      requestAnimationFrame(flushConversationRender);
    });
    if (stream) {
      stream.addEventListener("pointerdown", (e) => {
        if (e.isPrimary && e.button === 0) ast.transcriptPointerId = e.pointerId;
      });
      const releasePointer = (e) => {
        if (ast.transcriptPointerId === null || (e.type !== "blur" && e.pointerId !== ast.transcriptPointerId)) return;
        ast.transcriptPointerId = null;
        if (ast.pendingConversationRender) requestAnimationFrame(flushConversationRender);
      };
      document.addEventListener("pointerup", releasePointer);
      document.addEventListener("pointercancel", releasePointer);
      document.defaultView?.addEventListener("blur", releasePointer);
      document.addEventListener("selectionchange", flushConversationRender);
    }
  }

  async function submitPrompt(overrideText = "") {
    const ta = getEl("astComposerInput");
    const draft = ta?.value || "";
    const prompt = (overrideText || draft).trim();
    const pending = ast.composerImages.snapshot();
    if (ast.sending) return;
    if (overrideText && (draft.trim() || pending.entries.length)) {
      showToast?.(t("assistant.composerDraftPending"));
      ta?.focus();
      return;
    }
    if (!prompt && !pending.entries.length) return;
    if (pending.entries.length && ast.loaded && !getKnownAdapters().some(isImageAdapter)) {
      showToast?.(t("assistant.imagesUnsupported"), "error");
      return;
    }
    const selection = ast.threadSelection;
    const generation = ast.composerGeneration;
    const { masterModel, dispatchMode, autoEscalate } = ast.preferences;
    const lang = getLang();
    ast.sending = true;
    const sendBtn = getEl("astBtnSend");
    if (sendBtn) sendBtn.disabled = true;
    ast.composerImages.setBusy(true);
    try {
      const images = pending.entries.length ? await ast.composerImages.encode(pending) : [];
      if (generation !== ast.composerGeneration) return;
      const res = await apiFetch("/api/assistant/threads/" + encodeURIComponent(pending.key) + "/messages", {
        method: "POST",
        body: JSON.stringify({
          prompt,
          masterModel,
          dispatchMode,
          autoEscalate,
          lang,
          ...(images.length ? { images } : {}),
        }),
      });
      if (generation !== ast.composerGeneration) return;
      if (!overrideText) {
        ast.composerImages.clear(pending);
        if ((ast.composerDrafts.get(pending.key) || "") === draft) ast.composerDrafts.delete(pending.key);
      }
      renderComposerDraft();
      if (res?.thread) {
        upsertThreadSummary(res.thread);
        if (selection !== ast.threadSelection && res.thread.id !== ast.activeThreadId) {
          renderThreadList();
          return;
        }
        if (res.thread.id !== pending.key && ast.composerDrafts.has(pending.key)) {
          ast.composerDrafts.set(res.thread.id, ast.composerDrafts.get(pending.key));
          ast.composerDrafts.delete(pending.key);
        }
        selectThread(res.thread.id, res.thread);
        renderComposerDraft();
        syncAssistantHash({ view: "assistant", id: res.thread.id });
        renderAll({ scrollBottom: true });
      }
    } catch (err) {
      if (generation === ast.composerGeneration) showToast?.(err?.message || String(err), "error");
    } finally {
      ast.sending = false;
      if (sendBtn) sendBtn.disabled = false;
      ast.composerImages.setBusy(false);
    }
  }

  function getKnownAdapters() {
    const live = getAdapters?.() || [];
    return live.length ? live : ast.adapters || [];
  }

  function isImageAdapter(adapter) {
    return adapter.available && adapter.supportsImageInput === true;
  }

  function buildHarnessOptionsHtml(selected, list = getKnownAdapters()) {
    if (!list.length) {
      return '<option value="' + escapeHtml(selected || "demo") + '">' + escapeHtml(selected || "demo") + "</option>";
    }
    return list
      .map(
        (a) =>
          '<option value="' +
          escapeHtml(a.id) +
          '"' +
          (a.id === selected ? " selected" : "") +
          ">" +
          escapeHtml(a.name || a.id) +
          "</option>"
      )
      .join("");
  }

  function normalizeWorkspacePathKey(p) {
    const clean = String(p || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:/.test(clean) ? clean.toLowerCase() : clean;
  }

  function buildWorkspaceOptionsHtml(selectedCwd) {
    const rawList = getWorkspaces?.() || [];
    const list = [];
    const seenKeys = new Set();
    for (const rawW of rawList) {
      const key = normalizeWorkspacePathKey(rawW);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      list.push(rawW);
    }
    const selectedKey = normalizeWorkspacePathKey(selectedCwd);
    const opts = [];
    if (selectedCwd && !seenKeys.has(selectedKey)) {
      opts.push(
        '<option value="' +
          escapeHtml(selectedCwd) +
          '" selected>' +
          escapeHtml(shortenHomePath(selectedCwd)) +
          "</option>"
      );
    }
    if (!list.length && !selectedCwd) {
      opts.push('<option value="">' + escapeHtml(t("rail.noProject")) + "</option>");
    }
    for (const w of list) {
      const isSelected = Boolean(selectedKey && normalizeWorkspacePathKey(w) === selectedKey);
      opts.push(
        '<option value="' +
          escapeHtml(w) +
          '"' +
          (isSelected ? " selected" : "") +
          ">" +
          escapeHtml(shortenHomePath(w)) +
          "</option>"
      );
    }
    return opts.join("");
  }

  function buildModelOptionsHtml(harness, selectedModel) {
    const modelsMap = getModels?.() || {};
    const list = Array.isArray(modelsMap[harness]) ? modelsMap[harness] : [];
    const opts = ['<option value="">' + escapeHtml(t("launchpad.modelDefault")) + "</option>"];
    const normalized = list
      .map((m) => (typeof m === "string" ? { id: m, name: m } : m))
      .filter((m) => m && m.id);
    if (selectedModel && !normalized.some((m) => m.id === selectedModel)) {
      opts.push('<option value="' + escapeHtml(selectedModel) + '" selected>' + escapeHtml(selectedModel) + "</option>");
    }
    for (const m of normalized) {
      opts.push(
        '<option value="' +
          escapeHtml(m.id) +
          '"' +
          (m.id === selectedModel ? " selected" : "") +
          ">" +
          escapeHtml(m.displayName || m.name || m.id) +
          "</option>"
      );
    }
    return opts.join("");
  }

  function getEffortOptions(harness, model) {
    return getModelEffortOptions(getModels?.()?.[harness], model, getKnownAdapters().find((item) => item.id === harness));
  }

  function buildEffortOptionsHtml(harness, model, selectedEffort) {
    const { efforts, defaultEffort } = getEffortOptions(harness, model);
    const levels = ["", ...efforts];
    const selected = efforts.includes(selectedEffort) ? selectedEffort : "";
    const autoLabel = t("assistant.effortAuto") + (defaultEffort ? " · " + formatModelEffort(defaultEffort) : "");
    return levels
      .map(
        (lv) =>
          '<option value="' +
          escapeHtml(lv) +
          '"' +
          (lv === selected ? " selected" : "") +
          ">" +
          escapeHtml(lv ? formatModelEffort(lv) : autoLabel) +
          "</option>"
      )
      .join("");
  }

  function overrideDraftKey(turnId, action) {
    return JSON.stringify([turnId, action]);
  }

  function readOverrideForm(formBox) {
    const value = (name) => formBox?.querySelector(`[data-override-field="${name}"]`)?.value;
    return { harness: value("harness"), projectCwd: value("workspace"), model: value("model"), effort: value("effort") };
  }

  function onStreamChange(e) {
    const sel = e.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const formBox = sel.closest(".ast-override-form");
    if (!formBox) return;
    const field = sel.dataset.overrideField;
    if (field === "harness" || field === "model") {
      const modelSelect = formBox.querySelector('[data-override-field="model"]');
      const effortSelect = formBox.querySelector('[data-override-field="effort"]');
      const harness = formBox.querySelector('[data-override-field="harness"]')?.value || "";
      if (field === "harness" && modelSelect) modelSelect.innerHTML = buildModelOptionsHtml(harness, "");
      if (effortSelect) {
        const model = modelSelect?.value || "";
        const effort = field === "model" ? effortSelect.value : "";
        effortSelect.innerHTML = buildEffortOptionsHtml(harness, model, effort);
        effortSelect.disabled = getEffortOptions(harness, model).efforts.length === 0;
      }
    }
    const button = formBox.querySelector("[data-ast-action]");
    if (!button) return;
    if (!ast.overrideDrafts.has(ast.activeThreadId)) ast.overrideDrafts.set(ast.activeThreadId, new Map());
    ast.overrideDrafts.get(ast.activeThreadId).set(
      overrideDraftKey(button.dataset.turnId, button.dataset.astAction), readOverrideForm(formBox)
    );
  }

  async function onStreamClick(e) {
    const btn = e.target.closest("button");
    if (!btn) return;

    const copyField = btn.dataset.astCopy;
    if (copyField) {
      const turnId = btn.closest(".ast-turn")?.dataset.turnId;
      const turn = ast.activeThread?.turns?.find((item) => item.id === turnId);
      const dispatch = turn?.dispatches?.find((item) => String(item.attempt) === btn.dataset.copyAttempt);
      const text = copyField === "prompt" ? turn?.userPrompt :
        copyField === "reply" ? turn?.assistantReply :
        copyField === "preview" ? dispatch?.replyPreview :
        [dispatch?.acceptance?.summary, ...(dispatch?.acceptance?.unmetGaps || [])].filter(Boolean).join("\n");
      const copied = text && await copyTextToClipboard(text);
      showToast?.(t(copied ? "chat.copied" : "chat.copyFailed"));
      return;
    }

    const starterText = btn.dataset.starterPrompt;
    if (starterText) {
      await submitPrompt(starterText);
      return;
    }

    const openHarness = btn.dataset.openHarness;
    const openSessionId = btn.dataset.openSessionId;
    if (openHarness && openSessionId) {
      onOpenSession?.(openHarness, openSessionId);
      return;
    }

    const turnId = btn.dataset.turnId;
    const threadId = ast.activeThreadId;
    const action = btn.dataset.astAction;
    if (!turnId || !threadId || !action) return;
    const draftKey = overrideDraftKey(turnId, action);

    if (action === "toggle-custom-escalate") {
      if (ast.expandedCustomEscalate.has(turnId)) ast.expandedCustomEscalate.delete(turnId);
      else ast.expandedCustomEscalate.add(turnId);
      renderConversation({ preserveScroll: true });
      return;
    }

    btn.disabled = true;
    try {
      const readOverrides = () => {
        const { harness, projectCwd, model, effort } = readOverrideForm(btn.closest(".ast-override-form"));
        const payload = {};
        if (harness) payload.harness = harness;
        if (projectCwd !== undefined) payload.projectCwd = projectCwd;
        if (model !== undefined) payload.model = model;
        if (effort !== undefined) payload.reasoningEffort = effort;
        return payload;
      };

      const base =
        "/api/assistant/threads/" +
        encodeURIComponent(threadId) +
        "/turns/" +
        encodeURIComponent(turnId);

      const applyActionThreadResult = (thread, { scrollBottom = false } = {}) => {
        if (!thread) return;
        upsertThreadSummary(thread);
        if (ast.activeThreadId === threadId) {
          ast.activeThread = thread;
          renderAll(scrollBottom ? { scrollBottom: true } : { preserveScroll: true });
        } else {
          renderThreadList();
        }
      };

      if (action === "confirm-dispatch") {
        const res = await apiFetch(base + "/confirm", {
          method: "POST",
          body: JSON.stringify(readOverrides()),
        });
        ast.overrideDrafts.get(threadId)?.delete(draftKey);
        applyActionThreadResult(res?.thread);
        showToast?.(t("assistant.confirmedToast"));
      } else if (action === "escalate-suggested") {
        const res = await apiFetch(base + "/escalate", {
          method: "POST",
          body: JSON.stringify({}),
        });
        applyActionThreadResult(res?.thread, { scrollBottom: true });
        showToast?.(t("assistant.escalatedToast"));
      } else if (action === "escalate-custom") {
        const res = await apiFetch(base + "/escalate", {
          method: "POST",
          body: JSON.stringify(readOverrides()),
        });
        ast.expandedCustomEscalate.delete(turnId);
        ast.overrideDrafts.get(threadId)?.delete(draftKey);
        applyActionThreadResult(res?.thread, { scrollBottom: true });
        showToast?.(t("assistant.escalatedToast"));
      } else if (action === "reverify") {
        const res = await apiFetch(base + "/reverify", {
          method: "POST",
          body: JSON.stringify({}),
        });
        applyActionThreadResult(res?.thread);
        showToast?.(t("assistant.reverifiedToast"));
      } else if (action === "stop-worker") {
        const res = await apiFetch(base + "/stop", {
          method: "POST",
          body: JSON.stringify({}),
        });
        applyActionThreadResult(res?.thread);
        showToast?.(t("assistant.stoppedToast"));
      }
    } catch (err) {
      showToast?.(err?.message || String(err), "error");
    } finally {
      btn.disabled = false;
    }
  }

  function renderPulseGrid() {
    const el = getEl("astPulseGrid");
    if (!el) return;
    const tel = ast.telemetry || {};
    const ready = tel.readyHarnesses ?? getKnownAdapters().filter((a) => a.available).length;
    const total = tel.totalHarnesses ?? getKnownAdapters().length;
    const memPct = tel.memUsedPct != null ? Math.round(tel.memUsedPct) + "%" : "--";
    const effSpec = findMasterSpec(ast.effectiveMasterModel);
    const items = [
      {
        label: t("assistant.pulseHarnesses"),
        val: ready + "/" + total,
        cls: ready > 0 ? "tone-good" : "tone-warn",
      },
      {
        label: t("assistant.pulseTokens24h"),
        val: fmtCompactTokens(tel.totalTokens24h || 0),
        cls: "",
      },
      {
        label: t("assistant.pulseMemory"),
        val: memPct,
        cls: tel.memUsedPct >= 88 ? "tone-warn" : "tone-good",
      },
      {
        label: t("assistant.pulseMaster"),
        val: effSpec?.provider === "builtin" ? t("assistant.healthBuiltin") : t("assistant.healthReady"),
        cls: "tone-good",
      },
    ];
    el.innerHTML = items
      .map(
        (it) =>
          '<button type="button" class="ast-pulse-card" data-jump-discovery="1">' +
          '<span class="ast-pulse-label">' +
          escapeHtml(it.label) +
          "</span>" +
          '<span class="ast-pulse-val ' +
          it.cls +
          '">' +
          escapeHtml(it.val) +
          "</span>" +
          "</button>"
      )
      .join("");
    el.querySelectorAll("[data-jump-discovery]").forEach((b) => {
      b.addEventListener("click", () => {
        setDrawerOpen(false);
        onOpenDiscovery?.();
      });
    });
  }

  function renderThreadList() {
    const lbl = getEl("astNewThreadLabel");
    if (lbl) lbl.textContent = t("assistant.newThread");
    const head = getEl("astThreadsHeading");
    if (head) head.textContent = t("assistant.threadsTitle");
    const countEl = getEl("astThreadCount");
    if (countEl) countEl.textContent = String(ast.threads.length);

    const listEl = getEl("astThreadList");
    if (!listEl) return;

    if (!ast.threads.length) {
      listEl.innerHTML =
        '<div style="padding:18px 10px;text-align:center;font-size:12px;color:var(--text-muted)">' +
        escapeHtml(t("assistant.threadsEmpty")) +
        "</div>";
      return;
    }

    const statusMeta = (st) => {
      if (st === "running") return { cls: "is-running", label: t("assistant.status.running") };
      if (st === "native_running") return { cls: "is-running", label: t("assistant.status.nativeRunning") };
      if (st === "waiting_input") return { cls: "is-waiting", label: t("assistant.status.waitingInput") };
      if (st === "awaiting_confirm") return { cls: "is-waiting", label: t("assistant.status.awaitingConfirm") };
      if (st === "needs_escalation") return { cls: "is-danger", label: t("assistant.status.needsEscalation") };
      if (st === "needs_review") return { cls: "is-waiting", label: t("assistant.status.needsReview") };
      if (st === "partial") return { cls: "is-waiting", label: t("assistant.status.partial") };
      if (st === "failed") return { cls: "is-danger", label: t("assistant.status.failed") };
      if (st === "interrupted") return { cls: "is-muted", label: t("assistant.status.interrupted") };
      if (st === "completed") return { cls: "is-good", label: t("assistant.status.completed") };
      return { cls: "is-muted", label: t("assistant.status.idle") };
    };

    listEl.innerHTML = ast.threads
      .map((th) => {
        const active = th.id === ast.activeThreadId;
        const sm = statusMeta(th.status);
        return (
          '<div class="ast-thread-item' +
          (active ? " is-active" : "") +
          '" data-thread-id="' +
          escapeHtml(th.id) +
          '" role="button" tabindex="0">' +
          '  <div class="ast-thread-row">' +
          '    <span class="ast-thread-title">' +
          escapeHtml(th.title || t("assistant.newThread")) +
          "</span>" +
          '    <button type="button" class="ast-thread-del" data-del-thread="' +
          escapeHtml(th.id) +
          '" title="' +
          escapeHtml(t("assistant.deleteThread")) +
          '">✕</button>' +
          "  </div>" +
          (th.preview ? '<div class="ast-thread-preview">' + escapeHtml(th.preview) + "</div>" : "") +
          '  <div class="ast-thread-meta">' +
          '    <span class="ast-status-chip ' +
          sm.cls +
          '">' +
          escapeHtml(sm.label) +
          "</span>" +
          "    <span>" +
          escapeHtml(formatRelativeTime(th.updatedAtMs)) +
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
          try {
            await apiFetch("/api/assistant/threads/" + encodeURIComponent(delId), {
              method: "DELETE",
            });
            ast.composerDrafts.delete(delId);
            ast.overrideDrafts.delete(delId);
            ast.composerImages.clearKey(delId);
            ast.threads = ast.threads.filter((x) => x.id !== delId);
            if (ast.activeThreadId === delId) {
              selectThread("", null);
              if (ast.threads[0]?.id) {
                await openThread(ast.threads[0].id, { syncHash: true });
              } else {
                syncAssistantHash({ view: "assistant" });
                renderAll();
              }
            } else {
              renderThreadList();
            }
            updateTopbarBadge();
          } catch (err) {
            showToast?.(err?.message || String(err), "error");
          }
          return;
        }
        const tid = item.getAttribute("data-thread-id");
        if (tid) {
          setDrawerOpen(false);
          await openThread(tid, { syncHash: true });
        }
      });
    });
  }

  function renderHeaderControls() {
    const mobileBtn = getEl("astBtnMobileDrawer");
    if (mobileBtn) mobileBtn.textContent = "☰ " + t("assistant.mobileThreads");
    const titleEl = getEl("astHeaderTitle");
    if (titleEl) titleEl.textContent = ast.activeThread?.title || t("assistant.title");

    const sel = getEl("astMasterModelSelect");
    if (sel) {
      sel.setAttribute("aria-label", t("assistant.masterModelAria"));
      const opts = [
        '<option value="auto">' +
          escapeHtml(t("assistant.masterAuto")) +
          "</option>",
      ];
      for (const m of ast.masterModels || []) {
        opts.push(
          '<option value="' +
            escapeHtml(m.id) +
            '">' +
            escapeHtml(modelDisplayName(m)) +
            "</option>"
        );
      }
      const nextHtml = opts.join("");
      if (sel.innerHTML !== nextHtml) sel.innerHTML = nextHtml;
      if (sel.value !== ast.preferences.masterModel) sel.value = ast.preferences.masterModel;
    }

    const autoBtn = getEl("astModeAutoBtn");
    const planBtn = getEl("astModePlanBtn");
    if (autoBtn) {
      autoBtn.textContent = t("assistant.modeAuto");
      autoBtn.classList.toggle("is-active", ast.preferences.dispatchMode === "auto");
    }
    if (planBtn) {
      planBtn.textContent = t("assistant.modePlan");
      planBtn.classList.toggle("is-active", ast.preferences.dispatchMode === "plan");
    }

    const escBtn = getEl("astBtnAutoEscalate");
    if (escBtn) {
      escBtn.title = t("assistant.autoEscalateHint");
      escBtn.classList.toggle("is-on", Boolean(ast.preferences.autoEscalate));
      escBtn.textContent =
        "⚡ " + (ast.preferences.autoEscalate ? t("assistant.autoEscalateOn") : t("assistant.autoEscalateOff"));
    }

    const refBtn = getEl("astBtnRefresh");
    if (refBtn) refBtn.textContent = t("assistant.refresh");

    const healthEl = getEl("astMasterHealth");
    if (healthEl) {
      const effSpec = findMasterSpec(ast.effectiveMasterModel);
      let dotCls = "good";
      let label = t("assistant.healthBuiltin");
      if (effSpec && effSpec.provider === "openai-compat") {
        const ok = ast.masterHealth?.customEndpoint?.ok !== false;
        dotCls = ok ? "good" : ast.preferences.autoFallbackMaster ? "warn" : "danger";
        label = ok
          ? t("assistant.healthReady")
          : ast.preferences.autoFallbackMaster
          ? t("assistant.healthFallback")
          : t("assistant.healthOffline");
      } else if (effSpec && effSpec.provider === "ollama") {
        dotCls = ast.masterHealth?.ollama?.ok ? "good" : "warn";
        label = ast.masterHealth?.ollama?.ok ? t("assistant.healthReady") : t("assistant.healthFallback");
      }
      healthEl.innerHTML = '<span class="ast-dot ' + dotCls + '"></span><span>' + escapeHtml(label) + "</span>";
    }

    const ta = getEl("astComposerInput");
    if (ta) ta.placeholder = t("assistant.composerPlaceholder");
    const sendBtn = getEl("astBtnSend");
    if (sendBtn) sendBtn.textContent = t("assistant.composerSend") + " ↵";

    const hintEl = getEl("astComposerHint");
    if (hintEl) {
      const effSpec = findMasterSpec(
        ast.preferences.masterModel === "auto" ? ast.effectiveMasterModel : ast.preferences.masterModel
      );
      const badge = modelBadgeText(effSpec);
      const mText = modelDisplayName(effSpec) + (badge ? " (" + badge + ")" : "");
      hintEl.textContent = t("assistant.composerHint", {
        model: mText,
        mode: ast.preferences.dispatchMode === "auto" ? t("assistant.modeAuto") : t("assistant.modePlan"),
      });
    }
    const keysEl = getEl("astComposerKeys");
    if (keysEl) keysEl.textContent = t("assistant.composerKeys");
    ast.composerImages?.update();
  }

  function renderOverrideFormHtml({ turnId, actionName, buttonLabel, harness, projectCwd, model, effort, hasImages }) {
    const draft = ast.overrideDrafts.get(ast.activeThreadId)?.get(overrideDraftKey(turnId, actionName));
    if (draft) ({ harness, projectCwd, model, effort } = draft);
    const adapters = getKnownAdapters();
    const choices = hasImages ? adapters.filter(isImageAdapter) : adapters;
    if (hasImages && !choices.length) {
      return '<div class="ast-error-box">' + escapeHtml(t("assistant.imagesUnsupported")) + "</div>";
    }
    if (hasImages && !choices.some((adapter) => adapter.id === harness)) {
      harness = choices[0].id;
      model = "";
      effort = "";
    }
    return (
      '<div class="ast-override-form">' +
      '  <div class="ast-override-grid">' +
      '    <div class="ast-field"><label>' +
      escapeHtml(t("assistant.fieldHarness")) +
      '</label><select data-override-field="harness">' +
      buildHarnessOptionsHtml(harness, choices) +
      "</select></div>" +
      '    <div class="ast-field"><label>' +
      escapeHtml(t("assistant.fieldWorkspace")) +
      '</label><select data-override-field="workspace">' +
      buildWorkspaceOptionsHtml(projectCwd) +
      "</select></div>" +
      '    <div class="ast-field"><label>' +
      escapeHtml(t("assistant.fieldModel")) +
      '</label><select data-override-field="model">' +
      buildModelOptionsHtml(harness, model) +
      "</select></div>" +
      '    <div class="ast-field"><label>' +
      escapeHtml(t("assistant.fieldEffort")) +
      '</label><select data-override-field="effort"' +
      (getEffortOptions(harness, model).efforts.length ? "" : " disabled") + ">" +
      buildEffortOptionsHtml(harness, model, effort) +
      "</select></div>" +
      "  </div>" +
      '  <div class="ast-override-actions">' +
      '    <button type="button" class="ast-btn-sm primary" data-ast-action="' +
      escapeHtml(actionName) +
      '" data-turn-id="' +
      escapeHtml(turnId) +
      '">' +
      escapeHtml(buttonLabel) +
      "</button>" +
      "  </div>" +
      "</div>"
    );
  }

  function renderCopyButton(field, label, attempt) {
    return '<div class="ast-copy-actions"><button type="button" class="ast-btn-sm ast-copy-text" data-ast-copy="' + field + '"' +
      (attempt == null ? "" : ' data-copy-attempt="' + escapeHtml(attempt) + '"') + ">" + escapeHtml(t(label)) + "</button></div>";
  }

  function renderTurnHtml(turn, liveDispatches) {
    const spec = findMasterSpec(turn.masterModelUsed || turn.masterModelRequested);
    const masterLabel = spec ? modelDisplayName(spec) : turn.masterModelUsed || t("assistant.title");
    const parts = [];
    const hasImages = Boolean(turn.images?.length);

    if (turn.status === "routing") {
      parts.push(
        '<div class="ast-routing-busy"><span class="ast-dot pulse"></span><span>' +
          escapeHtml(t("assistant.routingBusy", { model: masterLabel })) +
          "</span></div>"
      );
    }

    if (turn.errorText) {
      parts.push(
        '<div class="ast-error-box">' +
          escapeHtml(t("assistant.dispatchError", { error: turn.errorText })) +
          "</div>"
      );
    }

    if (turn.assistantReply) {
      parts.push('<div class="ast-master-reply markdown-body">' + renderMarkdown(turn.assistantReply) +
        renderCopyButton("reply", "chat.copyReply") + "</div>");
    }

    const r = turn.routing;
    if (r) {
      const actionBadge =
        r.action === "continue_session"
          ? { cls: "action-cont", text: t("assistant.action.continue") }
          : r.action === "direct_reply"
          ? { cls: "action-direct", text: t("assistant.action.direct") }
          : { cls: "action-new", text: t("assistant.action.create") };
      const diffKey = ["simple", "medium", "hard", "expert"].includes(r.difficulty) ? r.difficulty : "medium";
      const diffLabel = t("assistant.diff.label", { level: t("assistant.diff." + diffKey) });

      const inner = [];
      if (r.action === "continue_session" && r.targetSessionId) {
        inner.push(
          '<div class="ast-context-hit">' +
            "<div><strong>" +
            escapeHtml(t("assistant.contextHit")) +
            "</strong> " +
            escapeHtml(r.targetSessionTitle || r.targetSessionId) +
            (r.contextMatchReason ? " · " + escapeHtml(r.contextMatchReason) : "") +
            "</div>" +
            '<button type="button" class="ast-btn-sm" data-open-harness="' +
            escapeHtml(r.harness) +
            '" data-open-session-id="' +
            escapeHtml(r.targetSessionId) +
            '">' +
            escapeHtml(t("assistant.openSession")) +
            " ↗</button></div>"
        );
      }

      inner.push(
        '<div class="ast-kv-grid">' +
          '  <div class="ast-kv-box"><div class="ast-kv-label">' +
          escapeHtml(t("assistant.rationaleTitle")) +
          "</div><div>" +
          escapeHtml(r.rationale) +
          "</div></div>" +
          '  <div class="ast-kv-box"><div class="ast-kv-label">' +
          escapeHtml(t("assistant.quotaTitle")) +
          "</div><div>" +
          escapeHtml(r.quotaRationale) +
          "</div></div>" +
          "</div>"
      );

      if (Array.isArray(r.outcomeCriteria) && r.outcomeCriteria.length) {
        inner.push(
          '<div class="ast-kv-box"><div class="ast-kv-label">' +
            escapeHtml(t("assistant.criteriaTitle")) +
            '</div><ul class="ast-criteria-list">' +
            r.outcomeCriteria.map((c) => "<li>" + escapeHtml(c) + "</li>").join("") +
            "</ul></div>"
        );
      }

      if (Array.isArray(r.guardrailAdjustments) && r.guardrailAdjustments.length) {
        inner.push(
          '<div class="ast-guardrail-box"><strong>' +
            escapeHtml(t("assistant.guardrailTitle")) +
            "</strong> " +
            escapeHtml(r.guardrailAdjustments.join(" · ")) +
            "</div>"
        );
      }

      const confirmForm =
        turn.status === "awaiting_confirm"
          ? renderOverrideFormHtml({
              turnId: turn.id,
              actionName: "confirm-dispatch",
              buttonLabel: t("assistant.confirmDispatch") + " ↵",
              harness: r.harness || "demo",
              projectCwd: r.projectCwd || "",
              model: r.model || "",
              effort: r.reasoningEffort || "",
              hasImages,
            })
          : "";

      const capability = formatModelCapability(r.modelScore);
      const capabilityHint = capability && [
        capability.source, ...capability.dimensions.map(({ label, score }) => label + " " + score),
      ].filter(Boolean).join(" · ");
      parts.push(
        '<div class="ast-route-card">' +
          '  <div class="ast-route-head"><div class="ast-pill-group">' +
          '    <span class="ast-pill ' +
          actionBadge.cls +
          '">' +
          escapeHtml(actionBadge.text) +
          "</span>" +
          '    <span class="ast-pill diff-' +
          diffKey +
          '">' +
          escapeHtml(diffLabel) +
          "</span>" +
          (r.harness ? '<span class="ast-pill">' + escapeHtml(r.harness) + "</span>" : "") +
          (r.projectName ? '<span class="ast-pill">' + escapeHtml(r.projectName) + "</span>" : "") +
          (r.model ? '<span class="ast-pill">' + escapeHtml(r.model) + "</span>" : "") +
          (r.reasoningEffort
            ? '<span class="ast-pill">' +
              escapeHtml(t("assistant.effortLabel", { effort: r.reasoningEffort })) +
              "</span>"
            : "") +
          (capability
            ? '<span class="ast-pill" title="' + escapeHtml(capabilityHint) + '">' +
              escapeHtml(capability.label) + "</span>"
            : "") +
          "  </div></div>" +
          '  <div class="ast-route-body">' +
          inner.join("") +
          "</div>" +
          confirmForm +
          "</div>"
      );
    }

    for (const d of turn.dispatches || []) {
      const eff = resolveEffectiveDispatchStatus(d, liveDispatches.has(d), liveDispatches.get(d));
      const isRunning = eff.status === "running";
      const isWaiting = eff.status === "waiting_input";
      const chip = isRunning
        ? {
            cls: "is-running",
            text: eff.isLiveOverride
              ? t("assistant.workerStatus.liveRunning")
              : t("assistant.workerStatus.running", { elapsed: fmtElapsed(d.startedAtMs) }),
          }
        : isWaiting
        ? { cls: "is-waiting", text: t("assistant.workerStatus.waiting") }
        : d.status === "completed"
        ? { cls: "is-good", text: t("assistant.workerStatus.completed", { elapsed: fmtElapsed(d.startedAtMs, d.finishedAtMs) }) }
        : d.status === "interrupted"
        ? { cls: "is-muted", text: t("assistant.workerStatus.interrupted") }
        : { cls: "is-danger", text: t("assistant.workerStatus.error") };

      const openBtn = d.sessionId
        ? '<button type="button" class="ast-btn-sm ' +
          (isWaiting ? "warn" : "") +
          '" data-open-harness="' +
          escapeHtml(d.harness) +
          '" data-open-session-id="' +
          escapeHtml(d.sessionId) +
          '">' +
          escapeHtml(isWaiting ? t("assistant.replyInput") : t("assistant.openSession")) +
          " ↗</button>"
        : "";

      const stopBtn =
        d.status === "running" || d.status === "waiting_input"
          ? '<button type="button" class="ast-btn-sm danger" data-ast-action="stop-worker" data-turn-id="' +
            escapeHtml(turn.id) +
            '">' +
            escapeHtml(t("assistant.stopWorker")) +
            "</button>"
          : "";

      const replyDetails = d.replyPreview
        ? '<details class="ast-reply-details"' +
          (!d.acceptance || d.acceptance.verdict !== "passed" ? " open" : "") +
          "><summary>" +
          escapeHtml(t("assistant.workerOutput")) +
          "</summary>" +
          '<div class="ast-reply-preview markdown-body">' +
          renderMarkdown(d.replyPreview) +
          renderCopyButton("preview", "assistant.copyOutput", d.attempt) +
          "</div></details>"
        : "";

      let acceptHtml = "";
      if (d.acceptance) {
        const a = d.acceptance;
        const outcome = getAssistantDispatchOutcome(d);
        const vKey =
          outcome === "completed"
            ? "assistant.verdict.passed"
            : outcome === "partial"
            ? "assistant.verdict.partial"
            : outcome === "interrupted"
            ? "assistant.verdict.interrupted"
            : outcome === "needs_review"
            ? "assistant.verdict.needsReview"
            : outcome === "needs_escalation"
            ? "assistant.verdict.needsEscalation"
            : "assistant.verdict.failed";
        const cardCls =
          outcome === "interrupted"
            ? "outcome-interrupted"
            : outcome === "needs_review"
            ? "verdict-unverified"
            : "verdict-" + escapeHtml(a.verdict || "unverified");
        const gapsHtml =
          Array.isArray(a.unmetGaps) && a.unmetGaps.length
            ? '<ul class="ast-gaps-list">' +
              a.unmetGaps.map((g) => "<li>" + escapeHtml(g) + "</li>").join("") +
              "</ul>"
            : "";
        const isLast = d === turn.dispatches[turn.dispatches.length - 1];
        const plan =
          a.shouldEscalate !== false &&
          a.escalationPlan &&
          outcome !== "interrupted" &&
          outcome !== "needs_review"
            ? a.escalationPlan
            : null;
        let escHtml = "";
        if (isLast && outcome !== "completed") {
          const planInfoHtml = plan
            ? '<div class="ast-escalate-info"><strong>' +
              escapeHtml(t("assistant.suggestedEscalation")) +
              "</strong> " +
              escapeHtml(plan.harness) +
              (plan.projectName ? " · " + escapeHtml(plan.projectName) : "") +
              (plan.model ? " · " + escapeHtml(plan.model) : "") +
              (plan.reasoningEffort ? " (" + escapeHtml(plan.reasoningEffort) + ")" : "") +
              "<br/><span>" +
              escapeHtml(plan.reason || "") +
              "</span></div>"
            : "";
          escHtml =
            '<div class="ast-escalate-box">' +
            planInfoHtml +
            '  <div class="ast-dispatch-actions">' +
            (plan
              ? '<button type="button" class="ast-btn-sm primary" data-ast-action="escalate-suggested" data-turn-id="' +
                escapeHtml(turn.id) +
                '">⚡ ' +
                escapeHtml(t("assistant.btnEscalateSuggested")) +
                "</button>"
              : "") +
            '    <button type="button" class="ast-btn-sm" data-ast-action="toggle-custom-escalate" data-turn-id="' +
            escapeHtml(turn.id) +
            '">' +
            escapeHtml(t("assistant.btnCustomEscalate")) +
            "</button>" +
            '    <button type="button" class="ast-btn-sm" data-ast-action="reverify" data-turn-id="' +
            escapeHtml(turn.id) +
            '">' +
            escapeHtml(t("assistant.btnReverify")) +
            "</button>" +
            "  </div>" +
            "</div>";
          if (ast.expandedCustomEscalate.has(turn.id)) {
            escHtml += renderOverrideFormHtml({
              turnId: turn.id,
              actionName: "escalate-custom",
              buttonLabel: t("assistant.btnDispatchCustom") + " ↵",
              harness: plan?.harness || d.harness || "demo",
              projectCwd: plan?.projectCwd || d.cwd || "",
              model: plan?.model || d.model || "",
              effort: plan?.reasoningEffort || "",
              hasImages,
            });
          }
        } else if (isLast) {
          escHtml =
            '<div class="ast-dispatch-actions">' +
            '  <button type="button" class="ast-btn-sm" data-ast-action="reverify" data-turn-id="' +
            escapeHtml(turn.id) +
            '">' +
            escapeHtml(t("assistant.btnReverify")) +
            "</button>" +
            '  <button type="button" class="ast-btn-sm" data-ast-action="toggle-custom-escalate" data-turn-id="' +
            escapeHtml(turn.id) +
            '">' +
            escapeHtml(t("assistant.btnRetryStronger")) +
            "</button>" +
            "</div>" +
            (ast.expandedCustomEscalate.has(turn.id)
              ? renderOverrideFormHtml({
                  turnId: turn.id,
                  actionName: "escalate-custom",
                  buttonLabel: t("assistant.btnDispatchCustom") + " ↵",
                  harness: d.harness || "demo",
                  projectCwd: d.cwd || "",
                  model: d.model || "",
                  effort: "",
                  hasImages,
                })
              : "");
        }

        acceptHtml =
          '<div class="ast-accept-card ' +
          cardCls +
          '">' +
          '  <div class="ast-accept-head">' +
          '    <span class="ast-accept-verdict">' +
          escapeHtml(t(vKey)) +
          "</span>" +
          '    <span class="ast-pill">' +
          escapeHtml(t("assistant.verifierTag", { model: a.verifierModel || "master" })) +
          "</span>" +
          "  </div>" +
          '  <div class="ast-accept-summary">' +
          escapeHtml(a.summary) +
          "</div>" +
          gapsHtml +
          renderCopyButton("acceptance", "assistant.copyReview", d.attempt) +
          escHtml +
          "</div>";
      } else if (turn.status === "verifying" && d === turn.dispatches[turn.dispatches.length - 1]) {
        acceptHtml =
          '<div class="ast-progress-line"><span class="ast-dot pulse"></span><span>' +
          escapeHtml(t("assistant.verifyingBusy")) +
          "</span></div>";
      }

      const tagLabel = d.escalatedFromAttempt
        ? "⚡ " + t("assistant.escalatedTag", { n: d.attempt })
        : t("assistant.attemptTag", { n: d.attempt });

      parts.push(
        '<div class="ast-dispatch-card">' +
          '  <div class="ast-dispatch-head">' +
          '    <div class="ast-dispatch-title-group">' +
          '      <span class="ast-pill">' +
          escapeHtml(tagLabel + " · " + d.harness) +
          "</span>" +
          '      <span class="ast-dispatch-title">' +
          escapeHtml(d.sessionTitle || d.sessionId || d.harness) +
          "</span>" +
          '      <span class="ast-status-chip ' +
          chip.cls +
          '">' +
          escapeHtml(chip.text) +
          "</span>" +
          "    </div>" +
          '    <div class="ast-dispatch-actions">' +
          openBtn +
          stopBtn +
          "</div>" +
          "  </div>" +
          '  <div class="ast-dispatch-body">' +
          '    <div class="ast-pill-group">' +
          (d.projectName ? '<span class="ast-pill">' + escapeHtml(d.projectName) + "</span>" : "") +
          (d.model ? '<span class="ast-pill">' + escapeHtml(d.model) + "</span>" : "") +
          (d.reasoningEffort
            ? '<span class="ast-pill">' +
              escapeHtml(t("assistant.effortLabel", { effort: d.reasoningEffort })) +
              "</span>"
            : "") +
          (d.escalationReason
            ? '<span class="ast-pill">' +
              escapeHtml(t("assistant.escalationReason", { reason: d.escalationReason })) +
              "</span>"
            : "") +
          "    </div>" +
          '    <div class="ast-progress-line">' +
          (isRunning ? '<span class="ast-dot pulse"></span>' : "") +
          "<span>" +
          escapeHtml(
            eff.liveProgress ||
              d.progressText ||
              (isRunning ? t("assistant.workerStatus.liveRunningHint") : "")
          ) +
          "</span></div>" +
          replyDetails +
          acceptHtml +
          "  </div>" +
          "</div>"
      );
    }

    return (
      '<article class="ast-turn" data-turn-id="' +
      escapeHtml(turn.id) +
      '">' +
      '  <div class="ast-user-row"><div class="ast-user-bubble">' +
      (turn.userPrompt ? "<div>" + escapeHtml(turn.userPrompt) + "</div>" +
        renderCopyButton("prompt", "assistant.copyPrompt") : "") +
      renderMessageImagesHtml(turn.images || [], { lang: getLang() }) +
      "</div></div>" +
      '  <div class="ast-assistant-block">' +
      '    <div class="ast-master-head">' +
      '      <span class="ast-master-tag">' +
      escapeHtml(t("assistant.masterTag", { model: masterLabel })) +
      "</span>" +
      (turn.masterFallbackUsed
        ? '<span class="ast-fallback-note">' + escapeHtml(t("assistant.fallbackNote")) + "</span>"
        : "") +
      "      <span>" +
      escapeHtml(formatRelativeTime(turn.createdAtMs)) +
      "</span>" +
      "    </div>" +
      parts.join("") +
      "  </div>" +
      "</article>"
    );
  }

  function renderWelcomeHtml() {
    const adapters = getKnownAdapters();
    const pills = adapters
      .map(
        (a) =>
          '<span class="ast-engine-pill"><span class="ast-dot ' +
          (a.available ? "good" : "danger") +
          '"></span>' +
          escapeHtml(a.name || a.id) +
          "</span>"
      )
      .join("");

    const starters = [
      { tag: t("assistant.starter.codeTag"), prompt: t("assistant.starter.codePrompt") },
      { tag: t("assistant.starter.continueTag"), prompt: t("assistant.starter.continuePrompt") },
      { tag: t("assistant.starter.reviewTag"), prompt: t("assistant.starter.reviewPrompt") },
      { tag: t("assistant.starter.quickTag"), prompt: t("assistant.starter.quickPrompt") },
    ];

    return (
      '<div class="ast-welcome">' +
      '  <div class="ast-welcome-hero">' +
      "    <h2>" +
      escapeHtml(t("assistant.welcomeTitle")) +
      "</h2>" +
      "    <p>" +
      escapeHtml(t("assistant.welcomeBody")) +
      "</p>" +
      '    <div class="ast-engine-pills">' +
      pills +
      "</div>" +
      "  </div>" +
      '  <div class="ast-starters-grid">' +
      starters
        .map(
          (s) =>
            '<button type="button" class="ast-starter-card" data-starter-prompt="' +
            escapeHtml(s.prompt) +
            '">' +
            '<span class="ast-starter-tag">' +
            escapeHtml(s.tag) +
            "</span>" +
            '<span class="ast-starter-text">' +
            escapeHtml(s.prompt) +
            "</span>" +
            "</button>"
        )
        .join("") +
      "  </div>" +
      "</div>"
    );
  }

  function renderConversation({ scrollBottom = false, preserveScroll = false } = {}) {
    const vp = getEl("astViewport");
    const stream = getEl("astStream");
    if (!stream) return;

    const selection = document.getSelection?.();
    const selectingText = selection && !selection.isCollapsed && selection.rangeCount > 0 &&
      selection.getRangeAt(0).intersectsNode(stream);
    if (ast.renderedThreadId !== ast.activeThreadId) {
      ast.transcriptPointerId = null;
      if (selectingText) selection.removeAllRanges();
    } else {
      const focused = document.activeElement;
      const editingOverride = focused instanceof HTMLSelectElement &&
        focused.closest(".ast-override-form") && stream.contains(focused);
      // Replacing transcript nodes cancels browser text selections and native selectors.
      if (ast.transcriptPointerId !== null || selectingText || editingOverride) {
        ast.pendingConversationRender = { scrollBottom, preserveScroll };
        return;
      }
    }
    const wasBottom = isNearBottom(vp);
    const prevTop = vp ? vp.scrollTop : 0;
    const turns = ast.activeThread?.turns || [];
    const liveDispatches = getThreadLiveDispatches(turns, getLiveSession);
    const html = turns.length ? turns.map((turn) => renderTurnHtml(turn, liveDispatches)).join("") : renderWelcomeHtml();
    ast.pendingConversationRender = null;
    ast.renderedThreadId = ast.activeThreadId;
    if (html !== ast.conversationHtml) {
      ast.conversationHtml = html;
      stream.innerHTML = html;
      if (turns.length) hydrateMermaidBlocks?.(stream);
      else if (vp) vp.scrollTop = 0;
    }
    if (!turns.length) return;

    if (scrollBottom || (wasBottom && !preserveScroll)) {
      scrollToBottom(vp);
    } else if (vp && preserveScroll) {
      vp.scrollTop = prevTop;
    }
  }

  function renderAll({ scrollBottom = false, preserveScroll = false } = {}) {
    if (!ast.mounted) mountScaffold();
    renderPulseGrid();
    renderThreadList();
    renderHeaderControls();
    renderConversation({ scrollBottom, preserveScroll });
    updateTopbarBadge();
  }

  async function openThread(threadId, { syncHash = false } = {}) {
    if (!threadId) return;
    mountScaffold();
    if (ast.activeThreadId !== threadId) {
      selectThread(threadId, null);
      renderAll();
    }
    const selection = ast.threadSelection;
    if (syncHash) syncAssistantHash({ view: "assistant", id: threadId });
    try {
      const res = await apiFetch("/api/assistant/threads/" + encodeURIComponent(threadId));
      if (res?.thread) {
        upsertThreadSummary(res.thread);
        if (selection === ast.threadSelection) {
          selectThread(threadId, res.thread);
          renderAll({ scrollBottom: true });
        }
      }
    } catch (err) {
      showToast?.(err?.message || String(err), "error");
    }
  }

  async function activate({ force = false, probe = true, threadId = "" } = {}) {
    mountScaffold();
    if (ast.loading && !force) return;
    if (ast.loaded && !force && !threadId) {
      renderAll({ preserveScroll: true });
      return;
    }
    ast.loading = true;
    const selection = ast.threadSelection;
    try {
      const q = new URLSearchParams();
      if (threadId || ast.activeThreadId) q.set("threadId", threadId || ast.activeThreadId);
      q.set("probe", probe ? "1" : "0");
      const res = await apiFetch("/api/assistant/state?" + q.toString());
      if (res?.ok) {
        applyPreferences(res);
        if (res.effectiveMasterModel) ast.effectiveMasterModel = res.effectiveMasterModel;
        if (Array.isArray(res.masterModels)) ast.masterModels = res.masterModels;
        if (res.masterHealth) ast.masterHealth = res.masterHealth;
        if (res.telemetry) ast.telemetry = res.telemetry;
        if (Array.isArray(res.adapters)) ast.adapters = res.adapters;
        if (Array.isArray(res.threads)) ast.threads = res.threads;
        let fallbackThreadId = "";
        if (selection === ast.threadSelection) {
          if (res.activeThread) selectThread(res.activeThread.id, res.activeThread);
          else if (!ast.activeThreadId && ast.threads[0]?.id) fallbackThreadId = ast.threads[0].id;
        }
        ast.loaded = true;
        renderAll({ scrollBottom: !force });
        if (fallbackThreadId && !ast.activeThreadId && selection === ast.threadSelection) {
          await openThread(fallbackThreadId, { syncHash: false });
        }
      }
    } catch (err) {
      showToast?.(err?.message || String(err), "error");
    } finally {
      ast.loading = false;
    }
  }

  function handleSseEvent(evt) {
    if (!evt || !String(evt.type || "").startsWith("assistant.")) return;
    if (evt.type === "assistant.preferences.updated" && evt.preferences) {
      applyPreferences(evt);
      if (ast.mounted) renderHeaderControls();
      return;
    }
    if (evt.type === "assistant.thread.updated" && evt.thread) {
      upsertThreadSummary(evt.thread);
      if (ast.mounted) {
        renderThreadList();
        if (ast.activeThread && ast.activeThread.id === evt.thread.id && evt.thread.title) {
          ast.activeThread.title = evt.thread.title;
          renderHeaderControls();
        }
      }
      return;
    }
    if (evt.type === "assistant.thread.deleted" && evt.threadId) {
      ast.threads = ast.threads.filter((x) => x.id !== evt.threadId);
      ast.composerDrafts.delete(evt.threadId);
      ast.overrideDrafts.delete(evt.threadId);
      ast.composerImages?.clearKey(evt.threadId);
      updateTopbarBadge();
      if (ast.mounted) {
        if (ast.activeThreadId === evt.threadId) {
          selectThread("", null);
          if (ast.threads[0]?.id) {
            void openThread(ast.threads[0].id, { syncHash: true });
          } else {
            syncAssistantHash({ view: "assistant" });
          }
        }
        renderAll({ preserveScroll: true });
      }
      return;
    }
    if (
      (evt.type === "assistant.turn.updated" || evt.type === "assistant.acceptance.updated") &&
      evt.threadId &&
      evt.turn
    ) {
      if (ast.activeThread && ast.activeThread.id === evt.threadId) {
        const turns = ast.activeThread.turns || [];
        const idx = turns.findIndex((x) => x.id === evt.turn.id);
        if (idx >= 0) turns[idx] = evt.turn;
        else turns.push(evt.turn);
        ast.activeThread.turns = turns;
        upsertThreadSummary(ast.activeThread);
        if (ast.mounted) renderAll({ preserveScroll: false });
      }
      return;
    }
    if (evt.type === "assistant.dispatch.progress" && evt.threadId && evt.turnId && evt.dispatch) {
      if (ast.activeThread && ast.activeThread.id === evt.threadId) {
        const turn = (ast.activeThread.turns || []).find((x) => x.id === evt.turnId);
        if (turn) {
          const idx = (turn.dispatches || []).findIndex((d) => d.attempt === evt.attempt);
          if (idx >= 0) turn.dispatches[idx] = evt.dispatch;
          if (ast.mounted) renderConversation({ preserveScroll: true });
        }
      }
    }
  }

  function syncLiveSessions() {
    if (ast.activeThread) {
      upsertThreadSummary(ast.activeThread);
    }
    if (!ast.mounted) {
      updateTopbarBadge();
      return;
    }
    renderThreadList();
    renderConversation({ preserveScroll: true });
    updateTopbarBadge();
  }

  return {
    activate,
    openThread,
    render: () => renderAll({ preserveScroll: true }),
    handleSseEvent,
    syncLiveSessions,
    toggleDrawer,
    clearComposerDrafts,
  };
}

