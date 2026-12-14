// Dual-Tab Cross-Harness Handoff & Ask-and-Return (Relay) Modal Sheet
// + Enhanced Lineage Strip Renderer for Harness Hub.
// Pure helpers are 100% Node-importable without DOM globals.
// Zero external dependencies; bilingual EN/ZH with graceful fallback strings.

import { getLang, t } from "./i18n.js";
import {
  bindCodeCopyHandlers,
  copyTextToClipboard,
  escapeHtml,
  renderMarkdown,
  shortenHomePath
} from "./rich-render.js";

const UNSAFE_MODE_RE = /bypass|danger|yolo|unrestricted|full[-_ ]?auto|never/i;
const DEFAULT_REASONING_EFFORTS = ["low", "medium", "high"];
const RECENT_TURN_OPTIONS = [4, 6, 8, 12, 16];
const RELAY_TIMEOUT_MS = 120_000;
const RELAY_WAIT_MORE_MS = 60_000;

const FALLBACK_I18N = {
  en: {
    "ch.tab.handoff": "Handoff (New Session)",
    "ch.tab.relay": "Ask & Return (Relay)",
    "ch.handoff.noSource": "Open an active session first to hand off context to another harness.",
    "ch.handoff.sourceLabel": "Source Session",
    "ch.handoff.safeMode": "Safe Mode",
    "ch.handoff.reasoningEffort": "Reasoning Effort",
    "ch.handoff.effortDefault": "Default",
    "ch.handoff.contextStrategy": "Context Strategy",
    "ch.handoff.strategySummary": "Summary",
    "ch.handoff.strategyRecent": "Recent Turns",
    "ch.handoff.recentTurns": "Recent Turns",
    "ch.handoff.turnsOption": "Last {count} turns",
    "ch.handoff.includeDiff": "Include Git Diff",
    "ch.handoff.customTitle": "Custom Title (optional)",
    "ch.handoff.customTitlePlaceholder": "Leave blank to auto-generate",
    "ch.handoff.refreshPreview": "Refresh Preview",
    "ch.handoff.previewEditableHint": "Editable — changes override the generated handoff prompt.",
    "ch.handoff.previewLoading": "Generating context preview...",
    "ch.handoff.charsCount": "{count} chars",
    "ch.handoff.editedBadge": "Edited",
    "ch.relay.intro": "Ask another local or LAN harness a focused question and bring the reply back without leaving this session.",
    "ch.relay.question": "Question / Task",
    "ch.relay.questionPlaceholder": "Ask the target harness to verify, review, or research something...",
    "ch.relay.includeContext": "Include current session context",
    "ch.relay.emptyPrompt": "Enter a question or task for the target harness first.",
    "ch.relay.waiting": "Waiting for {harness}...",
    "ch.relay.elapsed": "Elapsed {time}",
    "ch.relay.cancel": "Cancel",
    "ch.relay.cancelled": "Relay wait cancelled.",
    "ch.relay.resultHeading": "Relay Reply",
    "ch.relay.statusCompleted": "Completed",
    "ch.relay.statusRunning": "Still Running",
    "ch.relay.statusWaitingInput": "Waiting for Input",
    "ch.relay.statusTimeout": "Timed Out (Still Running)",
    "ch.relay.statusError": "Error",
    "ch.relay.stillRunningHint": "The target harness is still running. Continue waiting or open the target session.",
    "ch.relay.waitingInputHint": "The target harness needs approval or input. Open the target session to respond.",
    "ch.relay.waitingInputDetail": "The target harness needs approval or input: \"{prompt}\"",
    "ch.relay.timeoutHint": "The target harness is still working. Continue waiting or open the target session to watch live output.",
    "ch.relay.emptyReply": "The target harness finished without a text reply. Open the target session to inspect details.",
    "ch.relay.continueWait": "Continue Waiting (+60s)",
    "ch.relay.checkStatus": "Check Status",
    "ch.relay.insertComposer": "Insert into Composer",
    "ch.relay.inserted": "Relay reply inserted into composer.",
    "ch.relay.copyReply": "Copy Reply",
    "ch.relay.copied": "Relay reply copied to clipboard.",
    "ch.relay.copyFailed": "Copy failed.",
    "ch.relay.openTarget": "Open Target Session",
    "ch.relay.insertHeader": "[Cross-Harness Relay · {target}]",
    "ch.relay.insertQuestion": "Question",
    "ch.lineage.handoff": "Handoff",
    "ch.lineage.relay": "Relay",
    "ch.lineage.to": "to {peer}",
    "ch.lineage.from": "from {peer}",
    "ch.lanTag": "LAN"
  },
  zh: {
    "ch.tab.handoff": "交接（新建会话）",
    "ch.tab.relay": "提问并带回（接力）",
    "ch.handoff.noSource": "请先打开一个会话，再将上下文交接给其他引擎。",
    "ch.handoff.sourceLabel": "来源会话",
    "ch.handoff.safeMode": "安全模式",
    "ch.handoff.reasoningEffort": "推理强度",
    "ch.handoff.effortDefault": "默认",
    "ch.handoff.contextStrategy": "上下文策略",
    "ch.handoff.strategySummary": "智能摘要",
    "ch.handoff.strategyRecent": "最近轮次",
    "ch.handoff.recentTurns": "携带轮数",
    "ch.handoff.turnsOption": "最近 {count} 轮",
    "ch.handoff.includeDiff": "附带 Git Diff",
    "ch.handoff.customTitle": "自定义标题（可选）",
    "ch.handoff.customTitlePlaceholder": "留空则自动生成交接标题",
    "ch.handoff.refreshPreview": "重新生成预览",
    "ch.handoff.previewEditableHint": "可直接编辑 — 修改后的内容将覆盖默认生成的交接提示词。",
    "ch.handoff.previewLoading": "正在生成上下文预览...",
    "ch.handoff.charsCount": "{count} 字",
    "ch.handoff.editedBadge": "已编辑",
    "ch.relay.intro": "保持在当前会话中，向另一本地或局域网引擎提问并将结果带回输入框。",
    "ch.relay.question": "提问 / 任务内容",
    "ch.relay.questionPlaceholder": "输入想请目标引擎复核、核实或分析的问题...",
    "ch.relay.includeContext": "附带当前会话上下文",
    "ch.relay.emptyPrompt": "请先输入要发送给目标引擎的问题或任务。",
    "ch.relay.waiting": "正在等待 {harness} 回复...",
    "ch.relay.elapsed": "已用时 {time}",
    "ch.relay.cancel": "取消等待",
    "ch.relay.cancelled": "已取消等待回复。",
    "ch.relay.resultHeading": "接力回复",
    "ch.relay.statusCompleted": "已完成",
    "ch.relay.statusRunning": "仍在运行",
    "ch.relay.statusWaitingInput": "等待确认",
    "ch.relay.statusTimeout": "等待超时（仍在后台运行）",
    "ch.relay.statusError": "执行异常",
    "ch.relay.stillRunningHint": "目标引擎仍在后台运行，可继续等待或直接打开目标会话查看。",
    "ch.relay.waitingInputHint": "目标引擎需要人工审批或回答问题，请打开目标会话继续确认。",
    "ch.relay.waitingInputDetail": "目标引擎需要人工审批或回答问题：“{prompt}”",
    "ch.relay.timeoutHint": "目标引擎仍在处理中，可以继续等待 60 秒或直接打开目标会话查看实时输出。",
    "ch.relay.emptyReply": "目标引擎已完成运行，但未返回纯文本内容，可打开目标会话查看详情。",
    "ch.relay.continueWait": "继续等待 (+60s)",
    "ch.relay.checkStatus": "刷新状态",
    "ch.relay.insertComposer": "插入输入框",
    "ch.relay.inserted": "已将接力回复插入输入框。",
    "ch.relay.copyReply": "复制回复",
    "ch.relay.copied": "已复制接力回复。",
    "ch.relay.copyFailed": "复制失败。",
    "ch.relay.openTarget": "打开目标会话",
    "ch.relay.insertHeader": "[跨端接力回复 · {target}]",
    "ch.relay.insertQuestion": "提问",
    "ch.lineage.handoff": "交接",
    "ch.lineage.relay": "接力",
    "ch.lineage.to": "至 {peer}",
    "ch.lineage.from": "自 {peer}",
    "ch.lanTag": "局域网"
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

function truncateText(value, maxLen = 36) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…" : clean;
}

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins + ":" + String(secs).padStart(2, "0");
}

function getSafeModesForAdapter(adapter) {
  const rawList = Array.isArray(adapter?.safeModes) ? adapter.safeModes : [];
  const filtered = rawList
    .map((m) => String(m || "").trim())
    .filter((m) => m && !UNSAFE_MODE_RE.test(m));
  if (filtered.length) return filtered;
  const rawDefault = String(adapter?.defaultMode || "").trim();
  if (rawDefault && !UNSAFE_MODE_RE.test(rawDefault)) return [rawDefault];
  return ["default"];
}

function pickDefaultSafeMode(adapter) {
  const modes = getSafeModesForAdapter(adapter);
  const def = String(adapter?.defaultMode || "").trim();
  return def && modes.includes(def) ? def : modes[0];
}

function getModelsForHarness(modelsMap, harnessId) {
  if (!modelsMap || typeof modelsMap !== "object" || !harnessId) return [];
  const list = modelsMap[harnessId];
  return Array.isArray(list) ? list : [];
}

function getReasoningEfforts(modelsMap, harnessId, modelId, adapter) {
  const modelList = getModelsForHarness(modelsMap, harnessId);
  const foundModel = modelList.find((m) => (typeof m === "string" ? m : m?.id) === modelId);
  const candidate =
    (foundModel && typeof foundModel === "object" && (foundModel.reasoningEfforts || foundModel.efforts)) ||
    adapter?.reasoningEfforts ||
    DEFAULT_REASONING_EFFORTS;
  const list = Array.isArray(candidate)
    ? candidate.map((e) => (typeof e === "string" ? e.trim() : String(e?.id || e?.value || "").trim())).filter(Boolean)
    : [];
  return list.length ? list : DEFAULT_REASONING_EFFORTS;
}

function formatAdapterDisplayName(adapter, fallbackId, lang) {
  if (!adapter) return String(fallbackId || "");
  const base = adapter.name || adapter.label || adapter.id || fallbackId || "";
  if (adapter.remote) {
    const node = adapter.nodeName || tr("ch.lanTag", null, lang);
    return base + " (" + node + ")";
  }
  return base;
}

function buildCompactSessionContext(activeSession, activeMessages) {
  if (!activeSession) return "";
  const lines = [
    "<source_session_context>",
    "Harness: " + String(activeSession.harness || ""),
    "Session: " + String(activeSession.title || activeSession.id || "")
  ];
  if (activeSession.cwd) {
    lines.push("Workspace: " + shortenHomePath(activeSession.cwd));
  }
  const chatMsgs = (Array.isArray(activeMessages) ? activeMessages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.text || m.content || "").trim())
    .slice(-6);
  if (chatMsgs.length) {
    lines.push("");
    for (const msg of chatMsgs) {
      const label = msg.role === "user" ? "User" : "Assistant";
      const body = String(msg.text || msg.content || "").replace(/\r\n?/g, "\n").trim();
      const clamped = body.length > 900 ? body.slice(0, 899).trimEnd() + "…" : body;
      lines.push(label + ": " + clamped);
    }
  }
  lines.push("</source_session_context>");
  return lines.join("\n");
}

// ============================================================================
// 1. PURE HELPER (Node-importable without DOM)
// ============================================================================

export function buildRelayInsertText({
  targetHarness = "",
  targetModel = "",
  toHarness = "",
  toHarnessLabel = "",
  sessionTitle = "",
  prompt = "",
  reply = "",
  lang = getLang()
} = {}) {
  const cleanReply = String(reply ?? "").replace(/\r\n?/g, "\n").trim();
  if (!cleanReply) return "";

  const harnessName = String(toHarnessLabel || targetHarness || toHarness || "peer").trim();
  const cleanModel = String(targetModel || "").trim();
  const cleanTitle = truncateText(sessionTitle, 48);
  const targetDescriptor = [
    harnessName + (cleanModel ? " (" + cleanModel + ")" : ""),
    cleanTitle
  ]
    .filter(Boolean)
    .join(" · ");

  const lines = [tr("ch.relay.insertHeader", { target: targetDescriptor }, lang)];
  const cleanPrompt = truncateText(prompt, 140);
  if (cleanPrompt) {
    lines.push("> **" + tr("ch.relay.insertQuestion", null, lang) + ":** " + cleanPrompt);
    lines.push(">");
  }
  for (const line of cleanReply.split("\n")) {
    lines.push(line ? "> " + line : ">");
  }
  return lines.join("\n") + "\n\n";
}

// ============================================================================
// 2. ENHANCED LINEAGE STRIP RENDERER
// ============================================================================

const lineageHandlersMap = new WeakMap();

function normalizeLineageEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = String(raw.kind || "handoff").trim().toLowerCase() === "relay" ? "relay" : "handoff";
  const fromRaw = raw.from && typeof raw.from === "object" ? raw.from : {};
  const toRaw = raw.to && typeof raw.to === "object" ? raw.to : {};
  return {
    id: String(raw.id || "").trim(),
    kind,
    from: {
      harness: String(fromRaw.harness || "").trim(),
      sessionId: String(fromRaw.sessionId ?? fromRaw.id ?? "").trim(),
      title: String(fromRaw.title || "").trim()
    },
    to: {
      harness: String(toRaw.harness || "").trim(),
      sessionId: String(toRaw.sessionId ?? toRaw.id ?? "").trim(),
      title: String(toRaw.title || "").trim()
    },
    preview: String(raw.preview || raw.note || "").trim(),
    createdAtMs: Number(raw.createdAtMs) || 0
  };
}

function collectMatchedLineage(activeSession, links) {
  if (!activeSession || !activeSession.harness || !(activeSession.id || activeSession.sessionId)) {
    return [];
  }
  const activeHarness = String(activeSession.harness).trim().toLowerCase();
  const activeId = String(activeSession.id || activeSession.sessionId).trim();

  const rawList = Array.isArray(links)
    ? links
    : (links && typeof links === "object"
      ? [
          ...(Array.isArray(links.incoming) ? links.incoming : []),
          ...(Array.isArray(links.outgoing) ? links.outgoing : [])
        ]
      : []);

  const matched = [];
  const seen = new Set();

  for (const item of rawList) {
    const link = normalizeLineageEntry(item);
    if (!link) continue;

    const fromMatch =
      link.from.harness.toLowerCase() === activeHarness && link.from.sessionId === activeId;
    const toMatch =
      link.to.harness.toLowerCase() === activeHarness && link.to.sessionId === activeId;

    if (!fromMatch && !toMatch) continue;

    const direction = fromMatch ? "outgoing" : "incoming";
    const peer = fromMatch ? link.to : link.from;
    if (!peer.harness || !peer.sessionId) continue;

    const dedupeKey = [
      direction,
      link.kind,
      peer.harness.toLowerCase(),
      peer.sessionId,
      link.id || ""
    ].join("|");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    matched.push({ link, direction, peer });
  }

  matched.sort((a, b) => (b.link.createdAtMs || 0) - (a.link.createdAtMs || 0));
  return matched;
}

export function renderEnhancedLineageStrip(stripEl, { activeSession, links, onJumpSession, adapters } = {}) {
  if (!stripEl || typeof document === "undefined") return;
  const matched = collectMatchedLineage(activeSession, links);

  if (!matched.length) {
    stripEl.hidden = true;
    stripEl.innerHTML = "";
    const prev = lineageHandlersMap.get(stripEl);
    if (prev) {
      stripEl.removeEventListener("click", prev);
      lineageHandlersMap.delete(stripEl);
    }
    return;
  }

  const lang = getLang();
  const adapterList = Array.isArray(adapters) ? adapters : [];
  const resolveHarnessLabel = (harnessId) => {
    const found = adapterList.find((a) => a && a.id === harnessId);
    return found ? (found.name || found.id) : harnessId;
  };

  stripEl.hidden = false;
  stripEl.innerHTML =
    '<span class="meta-muted ch-lineage-heading">' + escapeHtml(tr("chat.lineage", null, lang)) + ":</span>" +
    matched
      .slice(0, 8)
      .map((entry, idx) => {
        const isOutgoing = entry.direction === "outgoing";
        const isRelay = entry.link.kind === "relay";
        const arrow = isOutgoing ? "→" : "←";
        const kindLabel = tr(isRelay ? "ch.lineage.relay" : "ch.lineage.handoff", null, lang);
        const peerHarnessLabel = resolveHarnessLabel(entry.peer.harness);
        const peerTitle = truncateText(entry.peer.title || entry.peer.sessionId, 26);
        const tooltip = [
          kindLabel + " " + arrow + " " + peerHarnessLabel + (peerTitle ? " · " + peerTitle : ""),
          entry.link.preview ? entry.link.preview : ""
        ]
          .filter(Boolean)
          .join("\n");

        return (
          '<button type="button" class="chip-btn ch-lineage-pill ' +
            (isOutgoing ? "is-outgoing" : "is-incoming") + " " +
            (isRelay ? "is-relay" : "is-handoff") +
            '" data-ch-jump-idx="' + idx +
            '" data-jump-session-harness="' + escapeHtml(entry.peer.harness) +
            '" data-jump-session-id="' + escapeHtml(entry.peer.sessionId) +
            '" title="' + escapeHtml(tooltip) + '">' +
            '<span class="ch-lineage-kind ' + (isRelay ? "is-relay" : "is-handoff") + '">' + escapeHtml(kindLabel) + "</span>" +
            '<span class="ch-lineage-arrow" aria-hidden="true">' + arrow + "</span>" +
            '<span class="ch-lineage-peer">' + escapeHtml(peerHarnessLabel) + (peerTitle ? " · " + escapeHtml(peerTitle) : "") + "</span>" +
          "</button>"
        );
      })
      .join("");

  const prev = lineageHandlersMap.get(stripEl);
  if (prev) stripEl.removeEventListener("click", prev);

  const onClick = (event) => {
    const btn = event.target?.closest?.("[data-ch-jump-idx]");
    if (!btn) return;
    const idx = Number(btn.getAttribute("data-ch-jump-idx"));
    const entry = matched[idx];
    if (!entry) return;
    onJumpSession?.(entry.peer.harness, entry.peer.sessionId, entry.link);
  };

  lineageHandlersMap.set(stripEl, onClick);
  stripEl.addEventListener("click", onClick);
}

// ============================================================================
// 3. DUAL-TAB CROSS-HARNESS MODAL SHEET (HANDOFF + ASK & RETURN RELAY)
// ============================================================================

export function openCrossHarnessSheet({
  activeSession = null,
  activeMessages = [],
  adapters = [],
  models = {},
  apiFetch,
  openModal,
  closeModal,
  showToast,
  onInsertPrompt,
  onOpenSession,
  onLinksUpdated,
  initialTab = "handoff"
} = {}) {
  if (typeof openModal !== "function") return;

  const lang = getLang();
  const availableTargets = (Array.isArray(adapters) ? adapters : []).filter(
    (a) => a && a.id && a.available !== false
  );
  if (!availableTargets.length) {
    showToast?.(tr("handoff.noTargets", null, lang), "error");
    return;
  }

  const getAdapterById = (id) => availableTargets.find((a) => a.id === id) || availableTargets[0];
  const defaultTargetObj =
    availableTargets.find((a) => !activeSession || a.id !== activeSession.harness) || availableTargets[0];

  const hasSource = Boolean(activeSession && activeSession.harness && (activeSession.id || activeSession.sessionId));
  const sourceHarness = hasSource ? String(activeSession.harness) : "";
  const sourceSessionId = hasSource ? String(activeSession.id || activeSession.sessionId) : "";
  const sourceCwd = hasSource ? String(activeSession.cwd || "").trim() : "";

  const pickDefaultModel = (harnessId) => {
    const list = getModelsForHarness(models, harnessId);
    const def = list.find((m) => m && typeof m === "object" && m.default);
    return def ? String(def.id || "") : "";
  };

  let activeTab = String(initialTab || "").toLowerCase() === "relay" ? "relay" : "handoff";

  // Handoff tab state
  let handoffTarget = defaultTargetObj.id;
  let handoffModel = pickDefaultModel(handoffTarget);
  let handoffSafeMode = pickDefaultSafeMode(defaultTargetObj);
  let handoffReasoningEffort = "";
  let contextStrategy = "summary";
  let recentTurns = 6;
  let includeDiff = false;
  let customTitle = "";
  let handoffInstructions = "";
  let previewOpen = false;
  let previewLoading = false;
  let previewError = "";
  let previewPrompt = "";
  let previewEdited = false;
  let handoffSubmitting = false;
  let handoffError = "";

  // Relay tab state
  let relayTarget = defaultTargetObj.id;
  let relayModel = pickDefaultModel(relayTarget);
  let relayPrompt = "";
  let relayIncludeContext = hasSource;
  let relayInFlight = false;
  let relayStartedAt = 0;
  let relayElapsedMs = 0;
  let relayError = "";
  let relayResult = null;
  let relayLastQuestion = "";
  let relayLastTarget = "";
  let relayLastModel = "";

  // Lifecycle & request guards
  let mounted = true;
  let rootEl = null;
  let previewAbort = null;
  let handoffAbort = null;
  let relayAbort = null;
  let relayTimer = null;

  function stopRelayTimer() {
    if (relayTimer !== null) {
      clearInterval(relayTimer);
      relayTimer = null;
    }
  }

  function startRelayTimer() {
    stopRelayTimer();
    relayTimer = setInterval(() => {
      if (!mounted || !relayInFlight) {
        stopRelayTimer();
        return;
      }
      relayElapsedMs = Date.now() - relayStartedAt;
      const timerNode = rootEl?.querySelector?.("[data-ch-relay-timer]");
      if (timerNode) {
        timerNode.textContent = tr("ch.relay.elapsed", { time: formatElapsed(relayElapsedMs) }, getLang());
      }
    }, 1000);
  }

  function abortAll() {
    stopRelayTimer();
    for (const ctrl of [previewAbort, handoffAbort, relayAbort]) {
      if (ctrl) {
        try { ctrl.abort(); } catch {}
      }
    }
    previewAbort = null;
    handoffAbort = null;
    relayAbort = null;
  }

  function renderHarnessOptions(selectedId, currentLang) {
    return availableTargets
      .map((adapter) => {
        const label = formatAdapterDisplayName(adapter, adapter.id, currentLang);
        return (
          '<option value="' + escapeHtml(adapter.id) + '"' + (adapter.id === selectedId ? " selected" : "") + ">" +
            escapeHtml(label) +
          "</option>"
        );
      })
      .join("");
  }

  function renderModelOptions(harnessId, selectedModel, currentLang) {
    const list = getModelsForHarness(models, harnessId);
    const opts = ['<option value="">' + escapeHtml(tr("launchpad.modelDefault", null, currentLang)) + "</option>"];
    for (const m of list) {
      const id = typeof m === "string" ? m : String(m?.id || "");
      if (!id) continue;
      const label = typeof m === "string" ? m : String(m?.label || m?.displayName || m?.id);
      opts.push(
        '<option value="' + escapeHtml(id) + '"' + (id === selectedModel ? " selected" : "") + ">" +
          escapeHtml(label) +
        "</option>"
      );
    }
    if (selectedModel && !list.some((m) => (typeof m === "string" ? m : m?.id) === selectedModel)) {
      opts.push('<option value="' + escapeHtml(selectedModel) + '" selected>' + escapeHtml(selectedModel) + "</option>");
    }
    return opts.join("");
  }

  function renderSafeModeOptions(harnessId, selectedMode, currentLang) {
    const adapter = getAdapterById(harnessId);
    const modes = getSafeModesForAdapter(adapter);
    const chosen = modes.includes(selectedMode) ? selectedMode : modes[0];
    return modes
      .map((mode) => {
        const key = "mode." + mode;
        const localized = t(key, null, currentLang);
        const label = localized && localized !== key ? localized : mode;
        return (
          '<option value="' + escapeHtml(mode) + '"' + (mode === chosen ? " selected" : "") + ">" +
            escapeHtml(label) +
          "</option>"
        );
      })
      .join("");
  }

  function renderEffortOptions(harnessId, selectedModel, selectedEffort, currentLang) {
    const adapter = getAdapterById(harnessId);
    const efforts = getReasoningEfforts(models, harnessId, selectedModel, adapter);
    const opts = ['<option value="">' + escapeHtml(tr("ch.handoff.effortDefault", null, currentLang)) + "</option>"];
    for (const effort of efforts) {
      opts.push(
        '<option value="' + escapeHtml(effort) + '"' + (effort === selectedEffort ? " selected" : "") + ">" +
          escapeHtml(effort) +
        "</option>"
      );
    }
    return opts.join("");
  }

  function renderHandoffTab(currentLang) {
    if (!hasSource) {
      return '<div class="ch-notice meta-muted">' + escapeHtml(tr("ch.handoff.noSource", null, currentLang)) + "</div>";
    }

    const previewSectionHtml = previewOpen
      ? (
        '<div class="ch-preview-box">' +
          '<div class="ch-preview-head">' +
            '<span class="section-eyebrow">' + escapeHtml(tr("handoff.previewHeading", null, currentLang)) + "</span>" +
            '<div class="ch-preview-meta">' +
              (previewEdited ? '<span class="pill pill-accent">' + escapeHtml(tr("ch.handoff.editedBadge", null, currentLang)) + "</span>" : "") +
              '<span class="meta-muted" data-ch-preview-chars="1">' + escapeHtml(tr("ch.handoff.charsCount", { count: previewPrompt.length }, currentLang)) + "</span>" +
              '<button type="button" class="btn btn-ghost btn-xs" data-ch-act="refresh-preview"' + (previewLoading ? " disabled" : "") + ">" +
                escapeHtml(tr("ch.handoff.refreshPreview", null, currentLang)) +
              "</button>" +
            "</div>" +
          "</div>" +
          (previewError ? '<div class="ch-inline-error">' + escapeHtml(previewError) + "</div>" : "") +
          (previewLoading
            ? '<div class="meta-muted">' + escapeHtml(tr("ch.handoff.previewLoading", null, currentLang)) + "</div>"
            : (
              '<textarea class="field-textarea ch-preview-textarea" rows="7" data-ch-field="previewPrompt">' +
                escapeHtml(previewPrompt) +
              "</textarea>" +
              '<div class="meta-muted ch-preview-hint">' + escapeHtml(tr("ch.handoff.previewEditableHint", null, currentLang)) + "</div>"
            )) +
        "</div>"
      )
      : "";

    return (
      '<form class="modal-form ch-form" data-ch-handoff-form="1">' +
        '<div class="ch-source-banner">' +
          '<span class="meta-muted">' + escapeHtml(tr("ch.handoff.sourceLabel", null, currentLang)) + ":</span>" +
          '<span class="pill pill-accent">' + escapeHtml(sourceHarness) + "</span>" +
          '<span class="ch-source-title">' + escapeHtml(truncateText(activeSession.title || sourceSessionId, 44)) + "</span>" +
        "</div>" +

        '<div class="form-row-2">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("handoff.targetHarness", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="handoffTarget"' + (handoffSubmitting ? " disabled" : "") + ">" +
              renderHarnessOptions(handoffTarget, currentLang) +
            "</select>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("handoff.targetModel", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="handoffModel"' + (handoffSubmitting ? " disabled" : "") + ">" +
              renderModelOptions(handoffTarget, handoffModel, currentLang) +
            "</select>" +
          "</label>" +
        "</div>" +

        '<div class="form-row-2">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("ch.handoff.safeMode", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="handoffSafeMode"' + (handoffSubmitting ? " disabled" : "") + ">" +
              renderSafeModeOptions(handoffTarget, handoffSafeMode, currentLang) +
            "</select>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("ch.handoff.reasoningEffort", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="handoffReasoningEffort"' + (handoffSubmitting ? " disabled" : "") + ">" +
              renderEffortOptions(handoffTarget, handoffModel, handoffReasoningEffort, currentLang) +
            "</select>" +
          "</label>" +
        "</div>" +

        '<div class="form-row-2">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("ch.handoff.contextStrategy", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="contextStrategy"' + (handoffSubmitting ? " disabled" : "") + ">" +
              '<option value="summary"' + (contextStrategy === "summary" ? " selected" : "") + ">" + escapeHtml(tr("ch.handoff.strategySummary", null, currentLang)) + "</option>" +
              '<option value="recent"' + (contextStrategy === "recent" ? " selected" : "") + ">" + escapeHtml(tr("ch.handoff.strategyRecent", null, currentLang)) + "</option>" +
            "</select>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("ch.handoff.recentTurns", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="recentTurns"' + (handoffSubmitting || contextStrategy !== "recent" ? " disabled" : "") + ">" +
              RECENT_TURN_OPTIONS.map((n) =>
                '<option value="' + n + '"' + (n === recentTurns ? " selected" : "") + ">" +
                  escapeHtml(tr("ch.handoff.turnsOption", { count: n }, currentLang)) +
                "</option>"
              ).join("") +
            "</select>" +
          "</label>" +
        "</div>" +

        (sourceCwd
          ? (
            '<label class="ch-checkbox-row">' +
              '<input type="checkbox" data-ch-field="includeDiff"' + (includeDiff ? " checked" : "") + (handoffSubmitting ? " disabled" : "") + ">" +
              '<span>' + escapeHtml(tr("ch.handoff.includeDiff", null, currentLang)) + "</span>" +
              '<span class="pill chip-mono">' + escapeHtml(shortenHomePath(sourceCwd)) + "</span>" +
            "</label>"
          )
          : "") +

        '<label class="form-field">' +
          '<span>' + escapeHtml(tr("ch.handoff.customTitle", null, currentLang)) + "</span>" +
          '<input type="text" class="field-input" data-ch-field="customTitle" value="' + escapeHtml(customTitle) + '" placeholder="' + escapeHtml(tr("ch.handoff.customTitlePlaceholder", null, currentLang)) + '"' + (handoffSubmitting ? " disabled" : "") + ">" +
        "</label>" +

        '<label class="form-field">' +
          '<span>' + escapeHtml(tr("handoff.instructions", null, currentLang)) + "</span>" +
          '<textarea class="field-textarea" rows="3" data-ch-field="handoffInstructions" placeholder="' + escapeHtml(tr("handoff.instructionsPlaceholder", null, currentLang)) + '"' + (handoffSubmitting ? " disabled" : "") + ">" +
            escapeHtml(handoffInstructions) +
          "</textarea>" +
        "</label>" +

        previewSectionHtml +
        (handoffError ? '<div class="ch-inline-error">' + escapeHtml(handoffError) + "</div>" : "") +

        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-secondary" data-ch-act="preview-context"' + (handoffSubmitting || previewLoading ? " disabled" : "") + ">" +
            escapeHtml(tr("handoff.preview", null, currentLang)) +
          "</button>" +
          '<button type="submit" class="btn btn-primary" data-ch-act="submit-handoff"' + (handoffSubmitting ? " disabled" : "") + ">" +
            escapeHtml(handoffSubmitting ? tr("handoff.running", null, currentLang) : tr("handoff.execute", null, currentLang)) +
          "</button>" +
        "</div>" +
      "</form>"
    );
  }

  function renderRelayResult(currentLang) {
    if (relayInFlight) {
      const targetName = formatAdapterDisplayName(getAdapterById(relayLastTarget || relayTarget), relayLastTarget || relayTarget, currentLang);
      return (
        '<div class="ch-relay-running" role="status" aria-live="polite">' +
          '<div class="ch-relay-running-info">' +
            '<span class="status-dot is-running" aria-hidden="true"></span>' +
            '<span>' + escapeHtml(tr("ch.relay.waiting", { harness: targetName }, currentLang)) + "</span>" +
            '<span class="pill chip-mono" data-ch-relay-timer="1">' + escapeHtml(tr("ch.relay.elapsed", { time: formatElapsed(relayElapsedMs) }, currentLang)) + "</span>" +
          "</div>" +
          '<button type="button" class="btn btn-danger btn-sm" data-ch-act="cancel-relay">' +
            escapeHtml(tr("ch.relay.cancel", null, currentLang)) +
          "</button>" +
        "</div>"
      );
    }

    if (relayError && !relayResult) {
      return '<div class="ch-inline-error">' + escapeHtml(relayError) + "</div>";
    }

    if (!relayResult) return "";

    const resHarness = relayResult.harness || relayLastTarget || relayTarget;
    const resSessionId = relayResult.sessionId || relayResult.toSessionId || "";
    const relayLookupId = relayResult.relayId || relayResult.runId || "";
    const status = String(relayResult.status || (relayResult.ok === false ? "error" : "completed")).toLowerCase();
    const replyText = String(relayResult.reply || "").trim();
    const badgeCls = status === "error"
      ? "is-error"
      : (status === "running" || status === "waiting_input" || status === "timeout" ? "is-warn" : "is-good");
    const statusLabel = status === "error"
      ? tr("ch.relay.statusError", null, currentLang)
      : status === "waiting_input"
      ? tr("ch.relay.statusWaitingInput", null, currentLang)
      : status === "timeout"
      ? tr("ch.relay.statusTimeout", null, currentLang)
      : status === "running"
      ? tr("ch.relay.statusRunning", null, currentLang)
      : tr("ch.relay.statusCompleted", null, currentLang);
    const pendingPrompt = String(
      relayResult.pendingInteraction?.title ||
      relayResult.pendingInteraction?.prompt ||
      relayResult.pendingInteraction?.message ||
      ""
    ).trim();
    const canWaitMore = Boolean(relayLookupId && (status === "running" || status === "timeout"));
    const canCheckStatus = Boolean(relayLookupId && (status === "running" || status === "timeout" || status === "waiting_input"));

    return (
      '<div class="ch-relay-result">' +
        '<div class="ch-relay-result-head">' +
          '<div class="ch-relay-result-meta">' +
            '<strong>' + escapeHtml(tr("ch.relay.resultHeading", null, currentLang)) + "</strong>" +
            '<span class="pill pill-accent">' + escapeHtml(formatAdapterDisplayName(getAdapterById(resHarness), resHarness, currentLang)) + "</span>" +
            (relayLastModel ? '<span class="pill chip-mono">' + escapeHtml(relayLastModel) + "</span>" : "") +
            '<span class="status-badge ' + badgeCls + '">' + escapeHtml(statusLabel) + "</span>" +
          "</div>" +
          '<span class="meta-muted">' + escapeHtml(tr("ch.relay.elapsed", { time: formatElapsed(relayElapsedMs) }, currentLang)) + "</span>" +
        "</div>" +
        (relayResult.error || relayError
          ? '<div class="ch-inline-error">' + escapeHtml(relayResult.error || relayError) + "</div>"
          : "") +
        (status === "waiting_input"
          ? '<div class="meta-muted ch-relay-note">' +
              escapeHtml(
                pendingPrompt
                  ? tr("ch.relay.waitingInputDetail", { prompt: truncateText(pendingPrompt, 120) }, currentLang)
                  : tr("ch.relay.waitingInputHint", null, currentLang)
              ) +
            "</div>"
          : "") +
        (status === "timeout"
          ? '<div class="meta-muted ch-relay-note">' + escapeHtml(tr("ch.relay.timeoutHint", null, currentLang)) + "</div>"
          : "") +
        (status === "running"
          ? '<div class="meta-muted ch-relay-note">' + escapeHtml(tr("ch.relay.stillRunningHint", null, currentLang)) + "</div>"
          : "") +
        (replyText
          ? '<div class="ch-relay-markdown" data-ch-relay-md="1">' + renderMarkdown(replyText, { lang: currentLang }) + "</div>"
          : (status === "completed"
            ? '<div class="meta-muted ch-relay-note">' + escapeHtml(tr("ch.relay.emptyReply", null, currentLang)) + "</div>"
            : "")) +
        '<div class="ch-relay-actions">' +
          (replyText && typeof onInsertPrompt === "function"
            ? '<button type="button" class="btn btn-primary btn-sm" data-ch-act="insert-relay">' +
                escapeHtml(tr("ch.relay.insertComposer", null, currentLang)) +
              "</button>"
            : "") +
          (replyText
            ? '<button type="button" class="btn btn-secondary btn-sm" data-ch-act="copy-relay">' +
                escapeHtml(tr("ch.relay.copyReply", null, currentLang)) +
              "</button>"
            : "") +
          (canWaitMore
            ? '<button type="button" class="btn btn-secondary btn-sm" data-ch-act="wait-relay">' +
                escapeHtml(tr("ch.relay.continueWait", null, currentLang)) +
              "</button>"
            : "") +
          (canCheckStatus
            ? '<button type="button" class="btn btn-ghost btn-sm" data-ch-act="poll-relay">' +
                escapeHtml(tr("ch.relay.checkStatus", null, currentLang)) +
              "</button>"
            : "") +
          (resSessionId && typeof onOpenSession === "function"
            ? '<button type="button" class="btn ' + (status === "waiting_input" || !replyText ? "btn-primary" : "btn-ghost") + ' btn-sm" data-ch-act="open-relay-session">' +
                escapeHtml(tr("ch.relay.openTarget", null, currentLang)) +
              "</button>"
            : "") +
        "</div>" +
      "</div>"
    );
  }

  function renderRelayTab(currentLang) {
    return (
      '<form class="modal-form ch-form" data-ch-relay-form="1">' +
        '<p class="meta-muted ch-relay-intro">' + escapeHtml(tr("ch.relay.intro", null, currentLang)) + "</p>" +
        '<div class="form-row-2">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("handoff.targetHarness", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="relayTarget"' + (relayInFlight ? " disabled" : "") + ">" +
              renderHarnessOptions(relayTarget, currentLang) +
            "</select>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(tr("handoff.targetModel", null, currentLang)) + "</span>" +
            '<select class="field-select" data-ch-field="relayModel"' + (relayInFlight ? " disabled" : "") + ">" +
              renderModelOptions(relayTarget, relayModel, currentLang) +
            "</select>" +
          "</label>" +
        "</div>" +

        (hasSource
          ? (
            '<label class="ch-checkbox-row">' +
              '<input type="checkbox" data-ch-field="relayIncludeContext"' + (relayIncludeContext ? " checked" : "") + (relayInFlight ? " disabled" : "") + ">" +
              '<span>' + escapeHtml(tr("ch.relay.includeContext", null, currentLang)) + "</span>" +
              '<span class="meta-muted">' + escapeHtml(truncateText(activeSession.title || sourceSessionId, 30)) + "</span>" +
            "</label>"
          )
          : "") +

        '<label class="form-field">' +
          '<span>' + escapeHtml(tr("ch.relay.question", null, currentLang)) + "</span>" +
          '<textarea class="field-textarea" rows="4" data-ch-field="relayPrompt" placeholder="' + escapeHtml(tr("ch.relay.questionPlaceholder", null, currentLang)) + '"' + (relayInFlight ? " disabled" : "") + ">" +
            escapeHtml(relayPrompt) +
          "</textarea>" +
        "</label>" +

        '<div class="modal-actions">' +
          '<button type="submit" class="btn btn-primary" data-ch-act="submit-relay"' + (relayInFlight ? " disabled" : "") + ">" +
            escapeHtml(tr("handoff.executeRelay", null, currentLang)) +
          "</button>" +
        "</div>" +

        renderRelayResult(currentLang) +
      "</form>"
    );
  }

  function renderSheetBody() {
    if (!rootEl || !mounted) return;
    const currentLang = getLang();
    rootEl.innerHTML =
      '<div class="ch-sheet-wrap">' +
        '<div class="ch-sheet-tabs" role="tablist">' +
          '<button type="button" role="tab" class="tab-btn' + (activeTab === "handoff" ? " is-active" : "") + '" aria-selected="' + (activeTab === "handoff" ? "true" : "false") + '" data-ch-tab="handoff">' +
            escapeHtml(tr("ch.tab.handoff", null, currentLang)) +
          "</button>" +
          '<button type="button" role="tab" class="tab-btn' + (activeTab === "relay" ? " is-active" : "") + '" aria-selected="' + (activeTab === "relay" ? "true" : "false") + '" data-ch-tab="relay">' +
            escapeHtml(tr("ch.tab.relay", null, currentLang)) +
          "</button>" +
        "</div>" +
        '<div class="ch-sheet-panel">' +
          (activeTab === "handoff" ? renderHandoffTab(currentLang) : renderRelayTab(currentLang)) +
        "</div>" +
      "</div>";

    const relayMd = rootEl.querySelector("[data-ch-relay-md]");
    if (relayMd) {
      bindCodeCopyHandlers(relayMd);
    }
  }

  async function fetchPreview() {
    if (!hasSource || typeof apiFetch !== "function") return;
    if (previewAbort) {
      try { previewAbort.abort(); } catch {}
    }
    previewAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    const signal = previewAbort?.signal;
    previewOpen = true;
    previewLoading = true;
    previewError = "";
    renderSheetBody();

    try {
      const res = await apiFetch("/api/cross-harness/handoff/preview", {
        method: "POST",
        signal,
        body: JSON.stringify({
          sourceHarness,
          sourceSessionId,
          targetHarness: handoffTarget,
          mode: contextStrategy,
          maxTurns: recentTurns,
          recentTurns,
          includeDiff: Boolean(sourceCwd && includeDiff),
          cwd: sourceCwd || undefined,
          note: handoffInstructions,
          title: customTitle.trim() || undefined
        })
      });
      if (!mounted || signal?.aborted) return;
      previewPrompt = String(res?.prompt || "");
      previewEdited = false;
      if (!customTitle && res?.suggestedTitle) {
        customTitle = String(res.suggestedTitle);
      }
      previewLoading = false;
      renderSheetBody();
    } catch (err) {
      if (!mounted || err?.name === "AbortError" || signal?.aborted) return;
      previewLoading = false;
      previewError = err?.message || String(err);
      showToast?.(previewError, "error");
      renderSheetBody();
    }
  }

  async function submitHandoff() {
    if (!hasSource || handoffSubmitting || typeof apiFetch !== "function") return;
    if (handoffAbort) {
      try { handoffAbort.abort(); } catch {}
    }
    handoffAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    const signal = handoffAbort?.signal;
    handoffSubmitting = true;
    handoffError = "";
    renderSheetBody();

    const payload = {
      sourceHarness,
      sourceSessionId,
      targetHarness: handoffTarget,
      model: handoffModel || undefined,
      targetModel: handoffModel || undefined,
      targetMode: handoffSafeMode || undefined,
      reasoningEffort: handoffReasoningEffort || undefined,
      mode: contextStrategy,
      maxTurns: recentTurns,
      recentTurns,
      includeDiff: Boolean(sourceCwd && includeDiff),
      cwd: sourceCwd || undefined,
      title: customTitle.trim() || undefined,
      note: handoffInstructions.trim()
    };
    if (previewEdited && previewPrompt.trim()) {
      payload.promptOverride = previewPrompt;
    }

    try {
      const res = await apiFetch("/api/cross-harness/handoff", {
        method: "POST",
        signal,
        body: JSON.stringify(payload)
      });
      if (!mounted || signal?.aborted) return;
      const destHarness = res?.harness || handoffTarget;
      const destSessionId = res?.sessionId || res?.targetSessionId || "";
      onLinksUpdated?.(res?.link || null);
      closeModal?.();
      showToast?.(tr("handoff.success", null, getLang()));
      if (destHarness && destSessionId) {
        onOpenSession?.(destHarness, destSessionId);
      }
    } catch (err) {
      if (!mounted || err?.name === "AbortError" || signal?.aborted) return;
      handoffSubmitting = false;
      handoffError = err?.message || String(err);
      showToast?.(handoffError, "error");
      renderSheetBody();
    }
  }

  async function submitRelay() {
    if (relayInFlight || typeof apiFetch !== "function") return;
    const cleanQuestion = String(relayPrompt || "").trim();
    if (!cleanQuestion) {
      showToast?.(tr("ch.relay.emptyPrompt", null, getLang()), "error");
      rootEl?.querySelector?.('[data-ch-field="relayPrompt"]')?.focus?.();
      return;
    }

    if (relayAbort) {
      try { relayAbort.abort(); } catch {}
    }
    relayAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
    const signal = relayAbort?.signal;
    relayInFlight = true;
    relayStartedAt = Date.now();
    relayElapsedMs = 0;
    relayError = "";
    relayResult = null;
    relayLastQuestion = cleanQuestion;
    relayLastTarget = relayTarget;
    relayLastModel = relayModel;
    renderSheetBody();
    startRelayTimer();

    const includeCtx = Boolean(hasSource && relayIncludeContext);
    const contextBlock = includeCtx ? buildCompactSessionContext(activeSession, activeMessages) : "";
    const composedPrompt = contextBlock ? contextBlock + "\n\n" + cleanQuestion : cleanQuestion;

    const payload = {
      toHarness: relayTarget,
      model: relayModel || undefined,
      targetModel: relayModel || undefined,
      prompt: composedPrompt,
      includeSourceContext: includeCtx,
      wait: true,
      timeoutMs: RELAY_TIMEOUT_MS
    };
    if (hasSource) {
      payload.fromHarness = sourceHarness;
      payload.fromSessionId = sourceSessionId;
      if (sourceCwd) payload.cwd = sourceCwd;
    }

    try {
      const res = await apiFetch("/api/cross-harness/relay", {
        method: "POST",
        signal,
        body: JSON.stringify(payload)
      });
      if (!mounted || signal?.aborted) return;
      relayInFlight = false;
      relayElapsedMs = Date.now() - relayStartedAt;
      stopRelayTimer();
      relayResult = res || {};
      if (res?.ok === false || res?.status === "error") {
        relayError = res?.error || tr("ch.relay.statusError", null, getLang());
      } else if (res?.reply) {
        showToast?.(tr("handoff.relaySuccess", null, getLang()));
      }
      onLinksUpdated?.(res?.link || null);
      renderSheetBody();
    } catch (err) {
      if (!mounted || err?.name === "AbortError" || signal?.aborted) return;
      relayInFlight = false;
      relayElapsedMs = Date.now() - relayStartedAt;
      stopRelayTimer();
      relayError = err?.message || String(err);
      showToast?.(relayError, "error");
      renderSheetBody();
    }
  }

  async function pollRelayStatus({ wait = false } = {}) {
    const relayId = relayResult?.relayId || relayResult?.runId;
    if (!relayId || relayInFlight || typeof apiFetch !== "function") return;
    let signal;
    if (wait) {
      if (relayAbort) {
        try { relayAbort.abort(); } catch {}
      }
      relayAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
      signal = relayAbort?.signal;
      relayInFlight = true;
      relayStartedAt = Date.now();
      relayElapsedMs = 0;
      relayError = "";
      renderSheetBody();
      startRelayTimer();
    }
    const qs = wait ? "?wait=1&timeoutMs=" + encodeURIComponent(String(RELAY_WAIT_MORE_MS)) : "";
    try {
      const res = await apiFetch(
        "/api/cross-harness/relays/" + encodeURIComponent(relayId) + qs,
        signal ? { signal } : undefined
      );
      if (!mounted || signal?.aborted) return;
      if (wait) {
        relayInFlight = false;
        relayElapsedMs = Date.now() - relayStartedAt;
        stopRelayTimer();
      }
      const rec = res?.relay || res;
      if (rec) {
        relayResult = {
          ...relayResult,
          relayId: rec.relayId || relayResult.relayId,
          runId: rec.runId || relayResult.runId,
          status: rec.status || relayResult.status,
          reply: typeof rec.reply === "string" ? rec.reply : relayResult.reply,
          sessionId: rec.toSessionId || rec.sessionId || relayResult.sessionId,
          pendingInteraction: rec.pendingInteraction || null,
          error: rec.error || ""
        };
        relayError = rec.error || "";
        if (relayResult.status === "completed" && relayResult.reply) {
          showToast?.(tr("handoff.relaySuccess", null, getLang()));
        }
        renderSheetBody();
      }
    } catch (err) {
      if (!mounted || err?.name === "AbortError" || signal?.aborted) return;
      if (wait) {
        relayInFlight = false;
        relayElapsedMs = Date.now() - relayStartedAt;
        stopRelayTimer();
      }
      const msg = err?.message || String(err);
      if (wait) relayError = msg;
      showToast?.(msg, "error");
      if (wait) renderSheetBody();
    }
  }

  openModal({
    title: tr("handoff.title", null, lang),
    subtitle: tr("handoff.subtitle", null, lang),
    bodyHtml: '<div class="ch-sheet-mount"></div>',
    onMount(bodyEl) {
      rootEl = bodyEl;
      renderSheetBody();

      const onInput = (event) => {
        const el = event.target;
        const field = el?.getAttribute?.("data-ch-field");
        if (!field) return;

        if (field === "customTitle") customTitle = el.value || "";
        else if (field === "handoffInstructions") handoffInstructions = el.value || "";
        else if (field === "relayPrompt") relayPrompt = el.value || "";
        else if (field === "previewPrompt") {
          previewPrompt = el.value || "";
          previewEdited = true;
          const counter = rootEl.querySelector("[data-ch-preview-chars]");
          if (counter) {
            counter.textContent = tr("ch.handoff.charsCount", { count: previewPrompt.length }, getLang());
          }
        }
      };

      const onChange = (event) => {
        const el = event.target;
        const field = el?.getAttribute?.("data-ch-field");
        if (!field) return;

        if (field === "handoffTarget") {
          handoffTarget = el.value;
          handoffModel = pickDefaultModel(handoffTarget);
          handoffSafeMode = pickDefaultSafeMode(getAdapterById(handoffTarget));
          handoffReasoningEffort = "";
          renderSheetBody();
          if (previewOpen && !previewEdited) void fetchPreview();
        } else if (field === "handoffModel") {
          handoffModel = el.value || "";
          handoffReasoningEffort = "";
          renderSheetBody();
        } else if (field === "handoffSafeMode") {
          handoffSafeMode = el.value || pickDefaultSafeMode(getAdapterById(handoffTarget));
        } else if (field === "handoffReasoningEffort") {
          handoffReasoningEffort = el.value || "";
        } else if (field === "contextStrategy") {
          contextStrategy = el.value === "recent" ? "recent" : "summary";
          renderSheetBody();
          if (previewOpen && !previewEdited) void fetchPreview();
        } else if (field === "recentTurns") {
          recentTurns = Number(el.value) || 6;
          if (previewOpen && !previewEdited) void fetchPreview();
        } else if (field === "includeDiff") {
          includeDiff = Boolean(el.checked);
          if (previewOpen && !previewEdited) void fetchPreview();
        } else if (field === "relayTarget") {
          relayTarget = el.value;
          relayModel = pickDefaultModel(relayTarget);
          renderSheetBody();
        } else if (field === "relayModel") {
          relayModel = el.value || "";
        } else if (field === "relayIncludeContext") {
          relayIncludeContext = Boolean(el.checked);
        }
      };

      const onKeydown = (event) => {
        if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
        const field = event.target?.getAttribute?.("data-ch-field");
        if (field === "handoffInstructions" || field === "previewPrompt") {
          event.preventDefault();
          void submitHandoff();
        } else if (field === "relayPrompt") {
          event.preventDefault();
          void submitRelay();
        }
      };

      const onSubmit = (event) => {
        const form = event.target;
        if (!form) return;
        if (form.hasAttribute("data-ch-handoff-form")) {
          event.preventDefault();
          void submitHandoff();
        } else if (form.hasAttribute("data-ch-relay-form")) {
          event.preventDefault();
          void submitRelay();
        }
      };

      const onClick = async (event) => {
        const tabBtn = event.target?.closest?.("[data-ch-tab]");
        if (tabBtn) {
          const nextTab = tabBtn.getAttribute("data-ch-tab") === "relay" ? "relay" : "handoff";
          if (nextTab !== activeTab) {
            activeTab = nextTab;
            renderSheetBody();
          }
          return;
        }

        const actBtn = event.target?.closest?.("[data-ch-act]");
        if (!actBtn || actBtn.disabled) return;
        const act = actBtn.getAttribute("data-ch-act");

        if (act === "preview-context" || act === "refresh-preview") {
          previewEdited = false;
          void fetchPreview();
          return;
        }

        if (act === "cancel-relay") {
          if (relayAbort) {
            try { relayAbort.abort(); } catch {}
            relayAbort = null;
          }
          relayInFlight = false;
          stopRelayTimer();
          showToast?.(tr("ch.relay.cancelled", null, getLang()));
          renderSheetBody();
          return;
        }

        if (act === "wait-relay") {
          void pollRelayStatus({ wait: true });
          return;
        }

        if (act === "poll-relay") {
          void pollRelayStatus({ wait: false });
          return;
        }

        if (act === "insert-relay") {
          const reply = String(relayResult?.reply || "").trim();
          if (!reply) return;
          const resHarness = relayResult?.harness || relayLastTarget || relayTarget;
          const formatted = buildRelayInsertText({
            targetHarness: formatAdapterDisplayName(getAdapterById(resHarness), resHarness, getLang()),
            targetModel: relayLastModel,
            prompt: relayLastQuestion,
            reply,
            lang: getLang()
          });
          if (!formatted) return;
          closeModal?.();
          onInsertPrompt?.(formatted);
          showToast?.(tr("ch.relay.inserted", null, getLang()));
          return;
        }

        if (act === "copy-relay") {
          const reply = String(relayResult?.reply || "").trim();
          if (!reply) return;
          const ok = await copyTextToClipboard(reply);
          showToast?.(
            ok ? tr("ch.relay.copied", null, getLang()) : tr("ch.relay.copyFailed", null, getLang()),
            ok ? "info" : "error"
          );
          return;
        }

        if (act === "open-relay-session") {
          const resHarness = relayResult?.harness || relayLastTarget || relayTarget;
          const resSessionId = relayResult?.sessionId || relayResult?.toSessionId || "";
          if (!resHarness || !resSessionId) return;
          closeModal?.();
          onOpenSession?.(resHarness, resSessionId);
        }
      };

      rootEl.addEventListener("input", onInput);
      rootEl.addEventListener("change", onChange);
      rootEl.addEventListener("keydown", onKeydown);
      rootEl.addEventListener("submit", onSubmit);
      rootEl.addEventListener("click", onClick);

      return () => {
        mounted = false;
        abortAll();
        rootEl.removeEventListener("input", onInput);
        rootEl.removeEventListener("change", onChange);
        rootEl.removeEventListener("keydown", onKeydown);
        rootEl.removeEventListener("submit", onSubmit);
        rootEl.removeEventListener("click", onClick);
        rootEl = null;
      };
    }
  });
}
