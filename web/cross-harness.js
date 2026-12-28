// Cross-Harness Handoff, Ask & Return (Relay) Sheet, and Lineage Strip for Harness Hub.
// Pure helpers are 100% Node-importable without DOM globals.
// Zero setInterval pollers; all network calls and timers are strictly on-demand.

import { getSessionPermissionControl, renderSessionPermissionOptions } from "./session-permissions.js";

export const HARNESS_ORDER = [
  "codex",
  "openclaw",
  "copilot",
  "antigravity",
  "muse",
  "claude",
  "gemini",
];

export const CROSS_HARNESS_META = {
  codex: { id: "codex", label: "Codex", short: "Codex", hint: "主力深度编码" },
  openclaw: { id: "openclaw", label: "OpenClaw", short: "Claw", hint: "多 Agent 编排" },
  copilot: { id: "copilot", label: "Copilot", short: "Copilot", hint: "GitHub 代理" },
  antigravity: { id: "antigravity", label: "反重力", short: "反重力", hint: "IDE / Swarm" },
  muse: { id: "muse", label: "Muse", short: "Muse", hint: "云端联网研究" },
  claude: { id: "claude", label: "Claude Code", short: "Claude", hint: "本机 / 远端 CLI" },
  gemini: { id: "gemini", label: "Gemini", short: "Gemini", hint: "桌面实时对话" },
  ollama: { id: "ollama", label: "Ollama", short: "Ollama", hint: "本地开源模型" },
  demo: { id: "demo", label: "Demo", short: "Demo", hint: "演示沙盒" },
};

const DEFAULT_TARGET_MAP = {
  codex: "claude",
  claude: "codex",
  gemini: "codex",
  openclaw: "codex",
  copilot: "codex",
  antigravity: "codex",
  muse: "codex",
};

const SENTINEL_CWDS = new Set([
  "",
  "__none__",
  "__general__",
  "__outside__",
  "__projectless__",
]);

const FALLBACK_GEMINI_MODELS = [
  { id: "gemini-auto", displayName: "Gemini (自动/当前)" },
  { id: "gemini-fast", displayName: "Gemini 快速 (Fast)" },
  { id: "gemini-thinking", displayName: "Gemini 思考 (Thinking)" },
  { id: "gemini-pro", displayName: "Gemini Pro" },
];

const FALLBACK_COPILOT_MODES = [
  { id: "standard", name: "Standard 标准代理" },
  { id: "fleet", name: "Fleet 多子代理并发" },
  { id: "plan", name: "Plan 交互规划" },
  { id: "autopilot", name: "Autopilot 自动落地" },
];

const FALLBACK_MUSE_MODES = [
  { id: "chat", name: "Chat 深度联网研究" },
  { id: "artifact", name: "Artifact 交互式看板" },
  { id: "scheduled_dashboard", name: "Scheduled 自动更新看板" },
];

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getHarnessMeta(harness) {
  const key = String(harness || "").trim().toLowerCase();
  if (Object.hasOwn(CROSS_HARNESS_META, key)) return CROSS_HARNESS_META[key];
  const fallback = String(harness || "未知引擎").trim() || "未知引擎";
  return { id: key || "unknown", label: fallback, short: fallback, hint: "" };
}

function getHarnessType(id) {
  return id.startsWith("remote:") ? id.split(":")[2] : id;
}

function truncateText(text, maxLen = 28) {
  const s = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, Math.max(1, maxLen - 1)) + "…" : s;
}

function normalizeRealCwd(raw) {
  const s = String(raw || "").trim();
  if (!s || SENTINEL_CWDS.has(s)) return "";
  return s;
}

function shortHomePath(raw) {
  const s = normalizeRealCwd(raw);
  if (!s) return "";
  return s
    .replace(/^\/(?:Users|home)\/[^/]+(?=(\/|$))/, "~")
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~");
}

function resolveCompatibleCwd(sourceCwd, toHarness, targetCap = null) {
  const clean = normalizeRealCwd(sourceCwd);
  if (!clean) return "";
  const h = String(toHarness || "").toLowerCase();
  if (h === "muse" || h === "gemini") return "";
  const isWin = /^[a-zA-Z]:[\\/]/.test(clean);
  const isPosix = clean.startsWith("/");
  if (targetCap?.workspaces?.some((w) => w.kind === "win_home")) {
    return isWin ? clean : "";
  }
  return isPosix || isWin ? clean : "";
}

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins + ":" + String(secs).padStart(2, "0");
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return Math.round(n) + "ms";
  const sec = n / 1000;
  if (sec < 60) return sec.toFixed(sec < 10 ? 1 : 0) + "s";
  return formatElapsed(n);
}

function renderInlineMarkdown(escapedLine) {
  let out = escapedLine;
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return out;
}

function renderReplyMarkdown(rawText) {
  const src = String(rawText ?? "").replace(/\r\n/g, "\n").trim();
  if (!src) return "";
  const parts = [];
  const fenceRe = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;

  const pushTextBlock = (chunk) => {
    const trimmed = chunk.trim();
    if (!trimmed) return;
    const lines = trimmed.split("\n");
    let html = "";
    let inList = false;
    let inQuote = false;

    const closeBlocks = () => {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      if (inQuote) {
        html += "</blockquote>";
        inQuote = false;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line.trim()) {
        closeBlocks();
        continue;
      }
      const listMatch = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.+)$/);
      if (listMatch) {
        if (inQuote) {
          html += "</blockquote>";
          inQuote = false;
        }
        if (!inList) {
          html += "<ul>";
          inList = true;
        }
        html += "<li>" + renderInlineMarkdown(escHtml(listMatch[1])) + "</li>";
        continue;
      }
      const quoteMatch = line.match(/^>\s?(.*)$/);
      if (quoteMatch) {
        if (inList) {
          html += "</ul>";
          inList = false;
        }
        if (!inQuote) {
          html += "<blockquote>";
          inQuote = true;
        }
        html += "<p>" + renderInlineMarkdown(escHtml(quoteMatch[1])) + "</p>";
        continue;
      }
      closeBlocks();
      const headMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (headMatch) {
        html += '<div class="ch-md-h">' + renderInlineMarkdown(escHtml(headMatch[2])) + "</div>";
      } else {
        html += "<p>" + renderInlineMarkdown(escHtml(line)) + "</p>";
      }
    }
    closeBlocks();
    parts.push(html);
  };

  while ((match = fenceRe.exec(src)) !== null) {
    if (match.index > lastIndex) {
      pushTextBlock(src.slice(lastIndex, match.index));
    }
    const lang = escHtml(match[1] || "");
    const code = escHtml(match[2].replace(/\n$/, ""));
    parts.push(
      '<pre class="ch-md-pre">' +
        (lang ? '<span class="ch-md-lang">' + lang + "</span>" : "") +
        "<code>" +
        code +
        "</code></pre>"
    );
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < src.length) {
    pushTextBlock(src.slice(lastIndex));
  }
  return parts.join("");
}

async function copyPlainText(text) {
  const value = String(text ?? "");
  if (!value) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {}
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

/* ============================================================================
   Pure Node-Importable Helpers (Shared Interface Contract)
   ============================================================================ */

export function getDefaultTargetHarness(fromHarness) {
  const key = String(fromHarness || "").trim().toLowerCase();
  return DEFAULT_TARGET_MAP[key] || "codex";
}

function normalizeOneLink(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = String(raw.kind || "handoff").trim().toLowerCase() === "relay" ? "relay" : "handoff";
  const fromRaw = raw.from && typeof raw.from === "object" ? raw.from : {};
  const toRaw = raw.to && typeof raw.to === "object" ? raw.to : {};
  const from = {
    harness: String(fromRaw.harness || "").trim().toLowerCase(),
    sessionId: String(fromRaw.sessionId || fromRaw.id || "").trim(),
    title: String(fromRaw.title || "").trim(),
  };
  const to = {
    harness: String(toRaw.harness || "").trim().toLowerCase(),
    sessionId: String(toRaw.sessionId || toRaw.id || "").trim(),
    title: String(toRaw.title || "").trim(),
  };
  return {
    id: String(raw.id || "").trim(),
    kind,
    from,
    to,
    mode: String(raw.mode || "").trim(),
    includeDiff: Boolean(raw.includeDiff),
    note: String(raw.note || "").trim(),
    createdAtMs: Number(raw.createdAtMs) || 0,
  };
}

function dedupeAndSortLinks(list, direction) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const norm = normalizeOneLink(item);
    if (!norm) continue;
    const peer = direction === "incoming" ? norm.from : norm.to;
    if (!peer.harness || !peer.sessionId) continue;
    const dedupeKey =
      norm.id ||
      [
        norm.kind,
        norm.from.harness,
        norm.from.sessionId,
        "->",
        norm.to.harness,
        norm.to.sessionId,
      ].join(":");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(norm);
  }
  out.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
  return out;
}

export function normalizeSessionLinks(links) {
  if (!links || typeof links !== "object") {
    return { incoming: [], outgoing: [] };
  }
  const src = links.links && typeof links.links === "object" ? links.links : links;
  return {
    incoming: dedupeAndSortLinks(src.incoming, "incoming"),
    outgoing: dedupeAndSortLinks(src.outgoing, "outgoing"),
  };
}

export function formatLineageLabel(link, direction = "outgoing") {
  const norm = normalizeOneLink(link);
  const dir = String(direction || "outgoing").trim().toLowerCase() === "incoming" ? "incoming" : "outgoing";
  const isRelay = norm?.kind === "relay";
  const peer = dir === "incoming" ? norm?.from : norm?.to;
  const harnessLabel = getHarnessMeta(peer?.harness).label;
  const title = truncateText(peer?.title || peer?.sessionId || "", 26);

  let prefix;
  if (dir === "incoming") {
    prefix = isRelay ? "⇄ 委派自 " : "↳ 承接自 ";
  } else {
    prefix = isRelay ? "⇄ 提问至 " : "↗ 交接至 ";
  }
  return prefix + harnessLabel + (title ? " · " + title : "");
}

export function buildRelayInsertText({
  toHarnessLabel = "",
  toHarness = "",
  sessionTitle = "",
  prompt = "",
  reply = "",
} = {}) {
  const cleanReply = String(reply ?? "").replace(/\r\n/g, "\n").trim();
  if (!cleanReply) return "";

  const engineLabel =
    String(toHarnessLabel || "").trim() ||
    (toHarness ? getHarnessMeta(toHarness).label : "其他引擎");
  const cleanTitle = truncateText(sessionTitle, 48);
  const cleanPrompt = truncateText(prompt, 120);

  const header =
    "[跨端回复 · " +
    engineLabel +
    (cleanTitle ? " · " + cleanTitle : "") +
    "]";

  const lines = [header];
  if (cleanPrompt) {
    lines.push("> **提问**：" + cleanPrompt);
    lines.push(">");
  }
  for (const line of cleanReply.split("\n")) {
    lines.push(line ? "> " + line : ">");
  }
  return lines.join("\n") + "\n\n";
}

/* ============================================================================
   Session Lineage Strip (#chatLineageStrip)
   ============================================================================ */

function buildLineageSignature(normalized) {
  const fmt = (arr, dir) =>
    arr
      .map((l) => {
        const peer = dir === "incoming" ? l.from : l.to;
        return [dir, l.id, l.kind, peer.harness, peer.sessionId, peer.title].join("|");
      })
      .join(";");
  return fmt(normalized.incoming, "in") + "##" + fmt(normalized.outgoing, "out");
}

export function renderSessionLineageStrip({ containerEl, links, onOpenSession } = {}) {
  if (!containerEl || typeof document === "undefined") return;
  const norm = normalizeSessionLinks(links);
  const total = norm.incoming.length + norm.outgoing.length;

  if (total === 0) {
    containerEl.classList.add("hidden");
    if (containerEl.dataset.lineageSig !== "") {
      containerEl.dataset.lineageSig = "";
      containerEl.innerHTML = "";
    }
    containerEl.onclick = null;
    return;
  }

  const sig = buildLineageSignature(norm);
  containerEl.classList.remove("hidden");
  containerEl.onclick = (e) => {
    const pill = e.target?.closest?.("[data-ch-link-harness][data-ch-link-id]");
    if (!pill) return;
    const h = pill.dataset.chLinkHarness;
    const sid = pill.dataset.chLinkId;
    if (h && sid) onOpenSession?.(h, sid);
  };

  if (containerEl.dataset.lineageSig === sig) return;
  containerEl.dataset.lineageSig = sig;

  const renderPill = (link, direction) => {
    const isIncoming = direction === "incoming";
    const isRelay = link.kind === "relay";
    const peer = isIncoming ? link.from : link.to;
    const hm = getHarnessMeta(peer.harness);
    const arrow = isRelay ? "⇄" : isIncoming ? "↳" : "↗";
    const verb = isIncoming
      ? isRelay
        ? "委派自"
        : "承接自"
      : isRelay
        ? "提问至"
        : "交接至";
    const shortTitle = truncateText(peer.title || peer.sessionId, 24);
    const fullLabel = formatLineageLabel(link, direction);
    const tooltip = link.note ? fullLabel + "\n备注：" + link.note : fullLabel;

    return (
      '<button type="button" class="ch-lineage-pill ' +
      (isIncoming ? "is-incoming" : "is-outgoing") +
      (isRelay ? " is-relay" : " is-handoff") +
      '" data-ch-link-harness="' +
      escHtml(peer.harness) +
      '" data-ch-link-id="' +
      escHtml(peer.sessionId) +
      '" title="' +
      escHtml(tooltip) +
      '">' +
      '<span class="ch-lineage-arrow" aria-hidden="true">' +
      escHtml(arrow) +
      "</span>" +
      '<span class="ch-lineage-verb">' +
      escHtml(verb) +
      "</span>" +
      '<span class="orca-h-badge ch-lineage-badge" data-harness="' +
      escHtml(peer.harness) +
      '">' +
      escHtml(hm.short) +
      "</span>" +
      (shortTitle
        ? '<span class="ch-lineage-title">' + escHtml(shortTitle) + "</span>"
        : "") +
      "</button>"
    );
  };

  const pillsHtml = [
    ...norm.incoming.map((l) => renderPill(l, "incoming")),
    ...norm.outgoing.map((l) => renderPill(l, "outgoing")),
  ].join("");

  containerEl.innerHTML =
    '<span class="ch-lineage-label" aria-hidden="true">跨端</span>' +
    '<div class="ch-lineage-scroll">' +
    pillsHtml +
    "</div>";
}

/* ============================================================================
   Cross-Harness Modal / Bottom Sheet Controller (#handoffModalMount)
   ============================================================================ */

export function createCrossHarnessController({
  mountEl,
  api,
  toast,
  getActiveSession,
  getActiveDetail,
  getCapabilities,
  getModels,
  getOpenClawAgents,
  getHarnessOnline,
  getExtraHarnesses,
  renderInteractionCardHtml,
  bindInteractionContainer,
  clearInteractionDraft,
  onInteractionResolved,
  onOpenSession,
  onInsertIntoComposer,
} = {}) {
  const REASONING_EFFORT_HARNESSES = new Set(["codex", "copilot", "antigravity", "claude"]);
  let openState = false;
  let activeTab = "handoff"; // "handoff" | "relay"

  let sourceCtx = {
    hasSource: false,
    harness: "",
    sessionId: "",
    title: "",
    cwd: "",
  };

  let targetHarness = "claude";
  let targetOpts = {
    model: "",
    reasoningEffort: "",
    thinking: "",
    agentId: "",
    copilotMode: "",
    museMode: "",
  };

  // Tab 1: Handoff state
  let handoffMode = "summary"; // "summary" | "recent"
  let recentTurns = 8;
  let includeDiff = false;
  let handoffNote = "";
  let customTitle = "";
  let previewOpen = false;
  let previewLoading = false;
  let previewError = "";
  let previewData = null;
  let previewPrompt = "";
  let previewEdited = false;
  let handoffSubmitting = false;
  let handoffError = "";
  let previewAbort = null;
  let handoffAbort = null;

  // Tab 2: Ask & Return (Relay) state
  let relayIncludeContext = true;
  let relayPrompt = "";
  let relayInFlight = false;
  let relayStartedAt = 0;
  let relayElapsedTimer = null;
  let relayAbort = null;
  let relayError = "";
  let relayResult = null;
  let relayPromptSent = "";
  let relayTargetSent = "";
  let answeredRelayInteractionId = "";
  let inlineInteractionSubmitting = false;
  const pendingRelaysBySource = new Map();

  function relaySourceKey() {
    return JSON.stringify([sourceCtx.harness, sourceCtx.sessionId]);
  }

  function getScopedPendingInteraction(res) {
    const item = res?.pendingInteraction;
    if (!item || typeof item !== "object" || !item.requestId) return null;
    if (String(res.status || "").toLowerCase() !== "waiting_input") return null;
    if (!res.runId || !res.harness || !res.sessionId) return null;
    if (item.harness !== res.harness || String(item.sessionId || "") !== String(res.sessionId)) return null;
    if (item.runId && item.runId !== res.runId) return null;
    if (answeredRelayInteractionId && item.requestId === answeredRelayInteractionId) return null;
    return item;
  }

  function canResumeRelay(result) {
    return Boolean(result?.runId && ["waiting_input", "timeout", "running"].includes(result.status));
  }

  function stopRelayTimer() {
    if (relayElapsedTimer) {
      clearTimeout(relayElapsedTimer);
      relayElapsedTimer = null;
    }
  }

  function startRelayTimer() {
    stopRelayTimer();
    const tick = () => {
      if (!openState || !relayInFlight) {
        relayElapsedTimer = null;
        return;
      }
      const el = mountEl?.querySelector?.("[data-ch-elapsed]");
      if (el) {
        el.textContent = formatElapsed(Date.now() - relayStartedAt);
      }
      relayElapsedTimer = setTimeout(tick, 1000);
    };
    relayElapsedTimer = setTimeout(tick, 1000);
  }

  function abortPendingRequests() {
    stopRelayTimer();
    for (const ctrl of [previewAbort, handoffAbort, relayAbort]) {
      if (ctrl) {
        try {
          ctrl.abort();
        } catch {}
      }
    }
    previewAbort = null;
    handoffAbort = null;
    relayAbort = null;
    previewLoading = false;
    handoffSubmitting = false;
    relayInFlight = false;
  }

  function refreshSourceSnapshot() {
    const active = getActiveSession?.() || null;
    const detail = getActiveDetail?.()?.session;
    const ds = !active || (detail && detail.id === active.id && (!detail.harness || detail.harness === active.harness))
      ? detail : null;
    const harness = String(active?.harness || ds?.harness || "").trim().toLowerCase();
    const sessionId = String(active?.id || ds?.id || "").trim();
    const title = String(ds?.title || active?.title || sessionId || "").trim();
    const cwd = normalizeRealCwd(ds?.cwd || active?.cwd || "");
    sourceCtx = {
      hasSource: Boolean(harness && sessionId),
      harness,
      sessionId,
      title: title || "当前会话",
      cwd,
    };
  }

  function getTargetCapabilities(h) {
    const caps = getCapabilities?.() || {};
    return caps[h] && typeof caps[h] === "object" ? caps[h] : {};
  }

  function getEngineMeta(h) {
    return getExtraHarnesses?.().find((meta) => meta.id === h) || getHarnessMeta(h);
  }

  function isHarnessOnline(h) {
    const map = typeof getHarnessOnline === "function" ? getHarnessOnline() : null;
    if (map && Object.hasOwn(map, h)) return map[h] !== false;
    const cap = getTargetCapabilities(h);
    if (cap.online === false || cap.available === false) return false;
    return true;
  }

  function getTargetModels(h) {
    const cap = getTargetCapabilities(h);
    if (Array.isArray(cap.models) && cap.models.length) return cap.models;
    const all = getModels?.() || {};
    if (Array.isArray(all[h]) && all[h].length) return all[h];
    if (getHarnessType(h) === "gemini") return FALLBACK_GEMINI_MODELS;
    return [];
  }

  function getAgentsList(h) {
    const cap = getTargetCapabilities(h);
    const localAgents = h === "openclaw" ? getOpenClawAgents?.() : null;
    const list =
      (Array.isArray(cap.agents) && cap.agents.length ? cap.agents : null) ||
      (Array.isArray(localAgents) && localAgents.length ? localAgents : null) ||
      [{ id: "main", name: "Ghost 主助手 (main)", interactive: true }];
    return list;
  }

  function resetTargetOptionsFor(h) {
    targetOpts = {
      model: "",
      reasoningEffort: "",
      thinking: "",
      agentId: "",
      copilotMode: "",
      museMode: "",
    };
    if (getHarnessType(h) === "openclaw") {
      const agents = getAgentsList(h);
      const primary = agents.find((a) => a.id === "main") || agents.find((a) => a.interactive !== false) || agents[0];
      targetOpts.agentId = primary?.id || "main";
    }
  }

  function buildTargetOptionsPayload() {
    const payload = {};
    const harnessType = getHarnessType(targetHarness);
    if (targetOpts.model) payload.model = targetOpts.model;
    if (REASONING_EFFORT_HARNESSES.has(harnessType)) {
      if (targetOpts.reasoningEffort) payload.reasoningEffort = targetOpts.reasoningEffort;
    }
    if (harnessType === "openclaw") {
      if (targetOpts.agentId) payload.agentId = targetOpts.agentId;
      if (targetOpts.thinking) payload.thinking = targetOpts.thinking;
    }
    const permission = getSessionPermissionControl(harnessType);
    if (permission) payload[permission.field] = targetOpts[permission.field] || permission.options[0].id;
    if (harnessType === "copilot" && targetOpts.copilotMode) payload.copilotMode = targetOpts.copilotMode;
    if (harnessType === "muse" && targetOpts.museMode) payload.museMode = targetOpts.museMode;
    if (!sourceCtx.harness.startsWith("remote:") && !targetHarness.startsWith("remote:")) {
      const compatCwd = resolveCompatibleCwd(sourceCtx.cwd, harnessType, getTargetCapabilities(targetHarness));
      if (compatCwd) payload.cwd = compatCwd;
    }
    return payload;
  }

  function renderModelOptionsHtml(models, defaultLabel, selectedValue, groupByField = "") {
    let html = '<option value="">' + escHtml(defaultLabel) + "</option>";
    if (!models.length) return html;
    if (groupByField) {
      const groups = new Map();
      for (const m of models) {
        const g = m?.[groupByField] || "其他";
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(m);
      }
      if (groups.size > 1) {
        for (const [grp, list] of groups.entries()) {
          html +=
            '<optgroup label="' +
            escHtml(grp) +
            '">' +
            list
              .map(
                (m) =>
                  '<option value="' +
                  escHtml(m.id) +
                  '"' +
                  (m.id === selectedValue ? " selected" : "") +
                  ">" +
                  escHtml(m.displayName || m.name || m.label || m.id) +
                  "</option>"
              )
              .join("") +
            "</optgroup>";
        }
        return html;
      }
    }
    html += models
      .map(
        (m) =>
          '<option value="' +
          escHtml(m.id) +
          '"' +
          (m.id === selectedValue ? " selected" : "") +
          ">" +
          escHtml(m.displayName || m.name || m.label || m.id) +
          "</option>"
      )
      .join("");
    return html;
  }

  function renderTargetOptionsHtml() {
    const h = getHarnessType(targetHarness);
    const cap = getTargetCapabilities(targetHarness);
    const models = getTargetModels(targetHarness);
    const fields = [];

    if (h === "openclaw") {
      const agents = getAgentsList(targetHarness);
      const interactive = agents.filter((a) => a.interactive !== false);
      const internal = agents.filter((a) => a.interactive === false);
      const fmtAg = (a) =>
        '<option value="' +
        escHtml(a.id) +
        '"' +
        (a.id === targetOpts.agentId ? " selected" : "") +
        ">" +
        escHtml(a.name || a.id) +
        (a.model ? " · " + escHtml(String(a.model).split("/").pop()) : "") +
        "</option>";
      const agHtml =
        (interactive.length
          ? '<optgroup label="主力交互 Agent">' + interactive.map(fmtAg).join("") + "</optgroup>"
          : "") +
        (internal.length
          ? '<optgroup label="内部节点">' + internal.map(fmtAg).join("") + "</optgroup>"
          : "");
      fields.push(
        '<label class="ch-field"><span>目标 Agent</span>' +
          '<select class="ch-select" data-ch-opt="agentId">' +
          (agHtml || agents.map(fmtAg).join("")) +
          "</select></label>"
      );
      if (models.length) {
        fields.push(
          '<label class="ch-field"><span>覆盖模型（可选）</span>' +
            '<select class="ch-select" data-ch-opt="model">' +
            renderModelOptionsHtml(models, "跟随 Agent 默认", targetOpts.model, "provider") +
            "</select></label>"
        );
      }
      const thinkingLevels = ["low", "medium", "high", "xhigh", "off"];
      fields.push(
        '<label class="ch-field"><span>思考档位</span>' +
          '<select class="ch-select" data-ch-opt="thinking">' +
          '<option value="">默认</option>' +
          thinkingLevels
            .map(
              (lv) =>
                '<option value="' +
                lv +
                '"' +
                (targetOpts.thinking === lv ? " selected" : "") +
                ">" +
                lv +
                "</option>"
            )
            .join("") +
          "</select></label>"
      );
    } else if (h === "gemini") {
      const defId = cap.defaultModel || "gemini-auto";
      fields.push(
        '<label class="ch-field"><span>Gemini 模式 / 模型</span>' +
          '<select class="ch-select" data-ch-opt="model">' +
          renderModelOptionsHtml(models, "默认 (" + defId + ")", targetOpts.model) +
          "</select></label>"
      );
    } else if (h === "muse") {
      const modes = Array.isArray(cap.modes) && cap.modes.length ? cap.modes : FALLBACK_MUSE_MODES;
      fields.push(
        '<label class="ch-field"><span>Muse 任务形态</span>' +
          '<select class="ch-select" data-ch-opt="museMode">' +
          '<option value="">默认 (' + escHtml(cap.defaultMode || "chat") + ")</option>" +
          modes
            .map(
              (md) =>
                '<option value="' +
                escHtml(md.id) +
                '"' +
                (targetOpts.museMode === md.id ? " selected" : "") +
                ">" +
                escHtml(md.name || md.label || md.id) +
                "</option>"
            )
            .join("") +
          "</select></label>"
      );
    } else {
      const defModel = cap.defaultModel || "";
      const defObj = models.find((m) => m.id === defModel);
      const defFriendly = defObj ? (defObj.displayName || defObj.name || defObj.label || defModel) : defModel;
      const modelLabel = defFriendly ? "默认 (" + defFriendly + ")" : "使用引擎默认模型";
      if (models.length) {
        fields.push(
          '<label class="ch-field"><span>模型（可选）</span>' +
            '<select class="ch-select" data-ch-opt="model">' +
            renderModelOptionsHtml(models, modelLabel, targetOpts.model, h === "antigravity" ? "group" : "") +
            "</select></label>"
        );
      }

      const permissionControl = getSessionPermissionControl(h);
      if (permissionControl) {
        fields.push(
          '<label class="ch-field"><span>权限</span>' +
            '<select class="ch-select" data-ch-opt="' + permissionControl.field + '">' +
            renderSessionPermissionOptions(permissionControl, cap, targetOpts[permissionControl.field], escHtml) +
            "</select></label>"
        );
      }

      if (h === "copilot") {
        const modes = Array.isArray(cap.modes) && cap.modes.length ? cap.modes : FALLBACK_COPILOT_MODES;
        fields.push(
          '<label class="ch-field"><span>执行模式</span>' +
            '<select class="ch-select" data-ch-opt="copilotMode">' +
            '<option value="">默认 (standard)</option>' +
            modes
              .map(
                (md) =>
                  '<option value="' +
                  escHtml(md.id) +
                  '"' +
                  (targetOpts.copilotMode === md.id ? " selected" : "") +
                  ">" +
                  escHtml(md.name || md.id) +
                  "</option>"
              )
              .join("") +
            "</select></label>"
        );
      }

      if (REASONING_EFFORT_HARNESSES.has(h)) {
        const chosenModelObj = models.find((m) => m.id === (targetOpts.model || defModel));
        let efforts =
          Array.isArray(chosenModelObj?.efforts) && chosenModelObj.efforts.length
            ? chosenModelObj.efforts
            : [];
        if (!efforts.length) {
          if (h === "codex") efforts = ["low", "medium", "high", "ultra"];
          else if (h === "claude") efforts = ["low", "medium", "high", "xhigh", "max"];
          else if (Array.isArray(cap.efforts) && cap.efforts.length) efforts = cap.efforts;
        }
        if (efforts.length) {
          fields.push(
            '<label class="ch-field"><span>推理强度</span>' +
              '<select class="ch-select" data-ch-opt="reasoningEffort">' +
              '<option value="">默认 (' + escHtml(chosenModelObj?.defaultEffort || cap.defaultEffort || "auto") + ")</option>" +
              efforts
                .map(
                  (ef) =>
                    '<option value="' +
                    escHtml(ef) +
                    '"' +
                    (targetOpts.reasoningEffort === ef ? " selected" : "") +
                    ">" +
                    escHtml(ef) +
                    "</option>"
                )
                .join("") +
              "</select></label>"
          );
        }
      }
    }

    if (!fields.length) return "";
    return '<div class="ch-options-grid">' + fields.join("") + "</div>";
  }

  function renderEngineGridHtml() {
    const harnesses = [...new Set([...HARNESS_ORDER, ...(getExtraHarnesses?.() || []).map(({ id }) => id)])];
    return (
      '<div class="ch-section">' +
      '<div class="ch-section-label">选择目标引擎</div>' +
      '<div class="ch-engine-grid" role="radiogroup" aria-label="目标引擎">' +
      harnesses.map((id) => {
        const meta = getEngineMeta(id);
        const isSelected = targetHarness === id;
        const isSame = sourceCtx.hasSource && sourceCtx.harness === id;
        const online = isHarnessOnline(id);
        const hintText = !online
          ? "离线 · 暂不可达"
          : isSame && activeTab === "handoff"
          ? "同端新开分支"
          : meta.hint;
        return (
          '<button type="button" class="ch-engine-pill' +
          (isSelected ? " is-selected" : "") +
          (!online ? " is-offline" : "") +
          '" data-ch-target="' +
          escHtml(id) +
          '" data-harness="' +
          escHtml(getHarnessType(id)) +
          '" data-online="' +
          (online ? "true" : "false") +
          '" role="radio" aria-checked="' +
          (isSelected ? "true" : "false") +
          '">' +
          '<span class="ch-engine-dot" aria-hidden="true"></span>' +
          '<span class="ch-engine-text">' +
          '<span class="ch-engine-name">' +
          escHtml(meta.label) +
          (!online ? '<span class="ch-engine-offline-badge">离线</span>' : "") +
          "</span>" +
          '<span class="ch-engine-hint">' +
          escHtml(hintText) +
          "</span>" +
          "</span>" +
          "</button>"
        );
      }).join("") +
      "</div>" +
      "</div>"
    );
  }

  function renderHandoffTabHtml() {
    if (!sourceCtx.hasSource) {
      return (
        '<div class="ch-empty-notice">' +
        '<div class="ch-empty-title">当前未打开具体会话</div>' +
        '<p>「跨端交接」需要将当前对话上下文打包转移到目标引擎。请先在左侧打开任意会话，或直接切换到「跨端提问」向其他引擎发起咨询。</p>' +
        '<button type="button" class="ch-btn ch-btn-primary" data-ch-tab="relay">切换到「跨端提问 (Ask &amp; Return)」</button>' +
        "</div>"
      );
    }

    const srcMeta = getEngineMeta(sourceCtx.harness);
    const shortCwd = shortHomePath(sourceCtx.cwd);
    const charBadge = previewData ? "约 " + Number(previewData.charCount || previewPrompt.length) + " 字" : "";
    const turnBadge = previewData?.turnCount ? previewData.turnCount + " 轮" : "";

    return (
      '<div class="ch-source-banner">' +
      '<div class="ch-source-top">' +
      '<span class="ch-source-kicker">来源会话</span>' +
      '<span class="orca-h-badge" data-harness="' +
      escHtml(sourceCtx.harness) +
      '">' +
      escHtml(srcMeta.label) +
      "</span>" +
      (shortCwd
        ? '<span class="ch-source-cwd" title="' + escHtml(sourceCtx.cwd) + '">' + escHtml(shortCwd) + "</span>"
        : "") +
      "</div>" +
      '<div class="ch-source-title">' +
      escHtml(sourceCtx.title) +
      "</div>" +
      "</div>" +
      renderEngineGridHtml() +
      renderTargetOptionsHtml() +
      '<div class="ch-section">' +
      '<div class="ch-section-label">上下文打包策略</div>' +
      '<div class="ch-mode-row">' +
      '<button type="button" class="ch-mode-pill' +
      (handoffMode === "summary" ? " is-active" : "") +
      '" data-ch-mode="summary">精简要点摘要 (推荐)</button>' +
      '<button type="button" class="ch-mode-pill' +
      (handoffMode === "recent" ? " is-active" : "") +
      '" data-ch-mode="recent">携带最近 N 轮原文</button>' +
      "</div>" +
      (handoffMode === "recent"
        ? '<div class="ch-turns-row">' +
          '<span class="ch-turns-label">保留轮数</span>' +
          [4, 8, 12]
            .map(
              (n) =>
                '<button type="button" class="ch-turn-chip' +
                (recentTurns === n ? " is-active" : "") +
                '" data-ch-turns="' +
                n +
                '">最近 ' +
                n +
                " 轮</button>"
            )
            .join("") +
          "</div>"
        : "") +
      (sourceCtx.cwd
        ? '<label class="ch-check-row">' +
          '<input type="checkbox" id="chIncludeDiff"' +
          (includeDiff ? " checked" : "") +
          " />" +
          "<span>附带当前未提交 Git Diff</span>" +
          '<span class="ch-check-sub">' +
          escHtml(shortCwd) +
          "</span>" +
          "</label>"
        : "") +
      "</div>" +
      '<div class="ch-section">' +
      '<label class="ch-section-label" for="chHandoffNote">补充指令（可选）</label>' +
      '<textarea class="ch-textarea" id="chHandoffNote" rows="2" placeholder="补充给目标引擎的指令（可选），如：请从安全与边界角度复核并继续完成剩余改造…">' +
      escHtml(handoffNote) +
      "</textarea>" +
      "</div>" +
      '<div class="ch-section">' +
      '<div class="ch-preview-toggle-row">' +
      '<button type="button" class="ch-btn ch-btn-ghost" data-ch-toggle-preview="1">' +
      (previewOpen ? "▾ 收起交接上下文预览" : "▸ 预览 / 编辑交接上下文") +
      "</button>" +
      (previewOpen
        ? '<button type="button" class="ch-btn ch-btn-mini" data-ch-refresh-preview="1"' +
          (previewLoading ? " disabled" : "") +
          ">↻ 重新生成</button>"
        : "") +
      "</div>" +
      (previewOpen
        ? '<div class="ch-preview-box">' +
          (previewLoading
            ? '<div class="ch-preview-loading"><span class="ch-spinner" aria-hidden="true"></span>正在生成交接上下文预览…</div>'
            : previewError
              ? '<div class="ch-inline-err">' + escHtml(previewError) + "</div>"
              : '<div class="ch-preview-meta">' +
                (charBadge ? '<span class="ch-meta-chip" data-ch-char-count="1">' + escHtml(charBadge) + "</span>" : "") +
                (turnBadge ? '<span class="ch-meta-chip">' + escHtml(turnBadge) + "</span>" : "") +
                (previewData?.hasDiff ? '<span class="ch-meta-chip is-ok">含 Git Diff</span>' : "") +
                (previewEdited ? '<span class="ch-meta-chip is-warn">已手动编辑</span>' : "") +
                "</div>" +
                '<label class="ch-field ch-title-field"><span>新会话标题（可选）</span>' +
                '<input type="text" class="ch-input" id="chCustomTitle" maxlength="100" value="' +
                escHtml(customTitle) +
                '" placeholder="' +
                escHtml(previewData?.suggestedTitle || "默认沿用来源标题") +
                '" /></label>' +
                '<textarea class="ch-textarea ch-preview-textarea" id="chPreviewPrompt" rows="7">' +
                escHtml(previewPrompt) +
                "</textarea>") +
          "</div>"
        : "") +
      "</div>" +
      (handoffError ? '<div class="ch-inline-err">' + escHtml(handoffError) + "</div>" : "")
    );
  }

  function renderRelayResultHtml() {
    if (relayInFlight) {
      const tm = getEngineMeta(relayTargetSent || targetHarness);
      return (
        '<div class="ch-relay-status" role="status" aria-live="polite">' +
        '<div class="ch-relay-status-main">' +
        '<span class="ch-spinner" aria-hidden="true"></span>' +
        '<div class="ch-relay-status-text">' +
        "<strong>正在等待 " +
        escHtml(tm.label) +
        " 回复…</strong>" +
        '<span>已耗时 <em data-ch-elapsed="1">' +
        escHtml(formatElapsed(Date.now() - relayStartedAt)) +
        "</em> · 当前对话保持不动</span>" +
        "</div>" +
        "</div>" +
        '<button type="button" class="ch-btn ch-btn-mini" data-ch-cancel-relay="1">取消等待</button>' +
        "</div>"
      );
    }

    if (relayError && !relayResult) {
      return '<div class="ch-inline-err">' + escHtml(relayError) + "</div>";
    }

    if (!relayResult) return "";

    const res = relayResult;
    const status = String(res.status || "completed").toLowerCase();
    const resHarness = res.harness || relayTargetSent || targetHarness;
    const tm = getEngineMeta(resHarness);
    const dur = formatDuration(res.durationMs);
    const replyText = String(res.reply || "").trim();

    const statusMeta =
      status === "completed"
        ? { cls: "is-ok", text: "✓ 已返回回复" }
        : status === "waiting_input"
          ? { cls: "is-warn", text: "⏳ 对方等待确认" }
          : status === "timeout"
            ? { cls: "is-warn", text: "⏱ 等待超时（仍在后台运行）" }
            : status === "error"
              ? { cls: "is-err", text: "✕ 执行异常" }
              : { cls: "is-warn", text: "◐ 运行中" };

    const pendingPrompt =
      res.pendingInteraction?.title ||
      res.pendingInteraction?.prompt ||
      res.pendingInteraction?.message ||
      "";

    const inlineInteraction = getScopedPendingInteraction(res);
    const inlineInteractionHtml =
      inlineInteraction && typeof renderInteractionCardHtml === "function"
        ? '<div class="ch-relay-interaction">' +
          renderInteractionCardHtml(inlineInteraction, 1, inlineInteractionSubmitting) +
          "</div>"
        : "";

    return (
      '<div class="ch-relay-result ' +
      statusMeta.cls +
      '">' +
      '<div class="ch-relay-res-head">' +
      '<div class="ch-relay-res-badges">' +
      '<span class="orca-h-badge" data-harness="' +
      escHtml(resHarness) +
      '">' +
      escHtml(tm.label) +
      "</span>" +
      '<span class="ch-status-pill ' +
      statusMeta.cls +
      '">' +
      escHtml(statusMeta.text) +
      "</span>" +
      (dur ? '<span class="ch-meta-chip">' + escHtml(dur) + "</span>" : "") +
      "</div>" +
      "</div>" +
      (inlineInteractionHtml
        ? inlineInteractionHtml
        : status === "waiting_input"
        ? '<div class="ch-relay-note">目标引擎需要人工审批或回答问题' +
          (pendingPrompt ? "：「" + escHtml(truncateText(pendingPrompt, 120)) + "」" : "，请跳转到对方会话继续确认。") +
          "</div>"
        : "") +
      (status === "timeout"
        ? '<div class="ch-relay-note">目标引擎仍在处理中，你可以继续等待 60 秒或直接跳转到对方会话查看实时输出。</div>'
        : "") +
      (relayError || res.error
        ? '<div class="ch-inline-err">' + escHtml(relayError || res.error) + "</div>"
        : "") +
      (replyText
        ? '<div class="ch-relay-reply-body">' + renderReplyMarkdown(replyText) + "</div>"
        : status === "completed"
          ? '<div class="ch-relay-note">对方已完成本轮执行，但未返回纯文本回复，可跳转到对方会话查看详情。</div>'
          : "") +
      '<div class="ch-relay-actions">' +
      (replyText && typeof onInsertIntoComposer === "function"
        ? '<button type="button" class="ch-btn ch-btn-primary" data-ch-insert-reply="1">插入当前对话输入框</button>'
        : "") +
      (replyText
        ? '<button type="button" class="ch-btn" data-ch-copy-reply="1">复制回复</button>'
        : "") +
      ((status === "timeout" || status === "running") && res.runId
        ? '<button type="button" class="ch-btn" data-ch-continue-wait="1">继续等待 (+60s)</button>'
        : "") +
      (status === "waiting_input" && res.runId
        ? '<button type="button" class="ch-btn" data-ch-refresh-relay="1">刷新回复</button>'
        : "") +
      (res.sessionId
        ? '<button type="button" class="ch-btn' +
          (!replyText ? " ch-btn-primary" : "") +
          '" data-ch-jump-relay="1">跳转到对方会话 ↗</button>'
        : "") +
      "</div>" +
      "</div>"
    );
  }

  function renderRelayTabHtml() {
    return (
      '<div class="ch-relay-intro">保持当前会话不离开，临时向另一引擎提问并把结果带回当前输入框（如向 Gemini 联网核实，或请 Claude Code / 反重力复核方案）。</div>' +
      renderEngineGridHtml() +
      renderTargetOptionsHtml() +
      (sourceCtx.hasSource
        ? '<label class="ch-check-row">' +
          '<input type="checkbox" id="chRelayIncludeCtx"' +
          (relayIncludeContext ? " checked" : "") +
          " />" +
          "<span>附带当前会话摘要作为背景</span>" +
          '<span class="ch-check-sub">' +
          escHtml(truncateText(sourceCtx.title, 26)) +
          "</span>" +
          "</label>"
        : "") +
      '<div class="ch-section">' +
      '<label class="ch-section-label" for="chRelayPrompt">要问目标引擎的问题</label>' +
      '<textarea class="ch-textarea" id="chRelayPrompt" rows="4" placeholder="输入想请教的问题…（也支持在正文中写 @session:引擎:ID 引用其他会话）"' +
      (relayInFlight ? " disabled" : "") +
      ">" +
      escHtml(relayPrompt) +
      "</textarea>" +
      "</div>" +
      renderRelayResultHtml()
    );
  }

  function renderFooterHtml() {
    if (activeTab === "handoff") {
      const tm = getEngineMeta(targetHarness);
      const disabled = !sourceCtx.hasSource || handoffSubmitting;
      return (
        '<button type="button" class="ch-btn" data-ch-close="1">取消</button>' +
        '<button type="button" class="ch-btn ch-btn-primary" data-ch-submit-handoff="1"' +
        (disabled ? " disabled" : "") +
        ">" +
        (handoffSubmitting
          ? "正在交接至 " + escHtml(tm.short) + "…"
          : "立即交接并打开新会话 →") +
        "</button>"
      );
    }
    const tm = getEngineMeta(targetHarness);
    return (
      '<button type="button" class="ch-btn" data-ch-close="1">关闭</button>' +
      '<button type="button" class="ch-btn ch-btn-primary" data-ch-submit-relay="1"' +
      (relayInFlight ? " disabled" : "") +
      ">" +
      (relayInFlight
        ? "等待 " + escHtml(tm.short) + " 回复中…"
        : "发给对方并等待回复") +
      "</button>"
    );
  }

  async function fetchHandoffPreview() {
    if (!sourceCtx.hasSource || typeof api !== "function") return;
    if (previewAbort) {
      try {
        previewAbort.abort();
      } catch {}
    }
    previewAbort = new AbortController();
    const signal = previewAbort.signal;
    previewLoading = true;
    previewError = "";
    render();
    try {
      const res = await api("/api/cross-harness/handoff/preview", {
        method: "POST",
        signal,
        body: JSON.stringify({
          fromHarness: sourceCtx.harness,
          fromSessionId: sourceCtx.sessionId,
          toHarness: targetHarness,
          mode: handoffMode,
          recentTurns,
          includeDiff: Boolean(sourceCtx.cwd && includeDiff),
          note: handoffNote,
        }),
      });
      if (!openState || signal.aborted) return;
      previewData = res;
      previewPrompt = String(res?.prompt || "");
      previewEdited = false;
      if (!customTitle && res?.suggestedTitle) {
        customTitle = String(res.suggestedTitle);
      }
      previewLoading = false;
      render();
    } catch (err) {
      if (err?.name === "AbortError" || signal.aborted) return;
      previewLoading = false;
      previewError = "生成交接预览失败：" + (err?.message || err);
      render();
    }
  }

  async function submitHandoff() {
    if (!sourceCtx.hasSource || handoffSubmitting || typeof api !== "function") return;
    handoffSubmitting = true;
    handoffError = "";
    if (handoffAbort) {
      try {
        handoffAbort.abort();
      } catch {}
    }
    handoffAbort = new AbortController();
    const signal = handoffAbort.signal;
    render();

    const payload = {
      fromHarness: sourceCtx.harness,
      fromSessionId: sourceCtx.sessionId,
      toHarness: targetHarness,
      mode: handoffMode,
      recentTurns,
      includeDiff: Boolean(sourceCtx.cwd && includeDiff),
      note: handoffNote,
      ...buildTargetOptionsPayload(),
    };
    if (previewEdited && previewPrompt.trim()) {
      payload.promptOverride = previewPrompt;
    }
    if (customTitle.trim()) {
      payload.title = customTitle.trim();
    }

    try {
      const res = await api("/api/cross-harness/handoff", {
        method: "POST",
        signal,
        body: JSON.stringify(payload),
      });
      if (signal.aborted) return;
      const destHarness = res?.harness || targetHarness;
      const destId = res?.sessionId || "";
      const destLabel = getEngineMeta(destHarness).label;
      close();
      toast?.(destHarness === "copilot"
        ? "已交接至 Copilot CLI，正在 Hub 打开会话"
        : "已交接至 " + destLabel + "，正在打开新会话");
      if (destHarness && destId) {
        onOpenSession?.(destHarness, destId);
      }
    } catch (err) {
      if (err?.name === "AbortError" || signal.aborted) return;
      handoffSubmitting = false;
      handoffError = "交接失败：" + (err?.message || err);
      toast?.(handoffError);
      render();
    }
  }

  async function submitRelay() {
    if (relayInFlight || typeof api !== "function") return;
    const cleanPrompt = String(relayPrompt || "").trim();
    if (!cleanPrompt) {
      toast?.("请先输入要向目标引擎提问的内容");
      mountEl?.querySelector?.("#chRelayPrompt")?.focus?.();
      return;
    }

    if (relayAbort) {
      try {
        relayAbort.abort();
      } catch {}
    }
    relayAbort = new AbortController();
    const signal = relayAbort.signal;
    relayInFlight = true;
    relayStartedAt = Date.now();
    relayError = "";
    relayResult = null;
    answeredRelayInteractionId = "";
    inlineInteractionSubmitting = false;
    pendingRelaysBySource.delete(relaySourceKey());
    relayPromptSent = cleanPrompt;
    relayTargetSent = targetHarness;
    render();
    startRelayTimer();

    const payload = {
      toHarness: targetHarness,
      prompt: cleanPrompt,
      includeSourceContext: sourceCtx.hasSource ? Boolean(relayIncludeContext) : false,
      mode: "summary",
      wait: true,
      timeoutMs: 120000,
      ...buildTargetOptionsPayload(),
    };
    if (sourceCtx.hasSource) {
      payload.fromHarness = sourceCtx.harness;
      payload.fromSessionId = sourceCtx.sessionId;
    }

    try {
      const res = await api("/api/cross-harness/relay", {
        method: "POST",
        signal,
        body: JSON.stringify(payload),
      });
      if (!openState || signal.aborted) return;
      relayInFlight = false;
      stopRelayTimer();
      relayResult = res;
      render();
      const resBox = mountEl?.querySelector?.(".ch-relay-result");
      resBox?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    } catch (err) {
      if (err?.name === "AbortError" || signal.aborted) return;
      relayInFlight = false;
      stopRelayTimer();
      relayError = "跨端提问失败：" + (err?.message || err);
      toast?.(relayError);
      render();
    }
  }

  async function refreshRelay({ wait = false } = {}) {
    const runId = relayResult?.runId;
    if (!runId || relayInFlight || typeof api !== "function") return;
    if (relayAbort) {
      try {
        relayAbort.abort();
      } catch {}
    }
    relayAbort = new AbortController();
    const signal = relayAbort.signal;
    relayInFlight = true;
    relayStartedAt = Date.now();
    relayError = "";
    render();
    startRelayTimer();
    try {
      const res = await api(
        "/api/cross-harness/relay/" + encodeURIComponent(runId) + (wait ? "?wait=1&timeoutMs=60000" : ""),
        { signal }
      );
      if (!openState || signal.aborted) return;
      relayInFlight = false;
      stopRelayTimer();
      relayResult = res;
      if (!canResumeRelay(res)) pendingRelaysBySource.delete(relaySourceKey());
      render();
    } catch (err) {
      if (err?.name === "AbortError" || signal.aborted) return;
      relayInFlight = false;
      stopRelayTimer();
      relayError = "读取跨端回复失败：" + (err?.message || err);
      render();
    }
  }

  function bindEvents() {
    if (!mountEl) return;
    const backdrop = mountEl.querySelector("[data-ch-backdrop]");
    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });

    mountEl.querySelectorAll("[data-ch-close]").forEach((btn) => {
      btn.addEventListener("click", close);
    });

    mountEl.querySelectorAll("[data-ch-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextTab = btn.dataset.chTab === "relay" ? "relay" : "handoff";
        if (nextTab === activeTab) return;
        activeTab = nextTab;
        render();
        if (activeTab === "relay") {
          if (canResumeRelay(relayResult)) refreshRelay();
          else mountEl.querySelector("#chRelayPrompt")?.focus?.();
        }
      });
    });

    mountEl.querySelectorAll("[data-ch-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextH = btn.dataset.chTarget;
        if (!nextH || nextH === targetHarness) return;
        targetHarness = nextH;
        resetTargetOptionsFor(nextH);
        render();
        if (activeTab === "handoff" && previewOpen && !previewEdited) {
          fetchHandoffPreview();
        }
      });
    });

    mountEl.querySelectorAll("[data-ch-opt]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const key = sel.dataset.chOpt;
        if (!key) return;
        targetOpts[key] = sel.value || "";
        if (key === "model" && REASONING_EFFORT_HARNESSES.has(getHarnessType(targetHarness))) {
          targetOpts.reasoningEffort = "";
          render();
        }
      });
    });

    mountEl.querySelectorAll("[data-ch-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = btn.dataset.chMode === "recent" ? "recent" : "summary";
        if (m === handoffMode) return;
        handoffMode = m;
        render();
        if (previewOpen && !previewEdited) fetchHandoffPreview();
      });
    });

    mountEl.querySelectorAll("[data-ch-turns]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const n = Number(btn.dataset.chTurns) || 8;
        if (n === recentTurns) return;
        recentTurns = n;
        render();
        if (previewOpen && !previewEdited) fetchHandoffPreview();
      });
    });

    const diffChk = mountEl.querySelector("#chIncludeDiff");
    diffChk?.addEventListener("change", () => {
      includeDiff = Boolean(diffChk.checked);
      if (previewOpen && !previewEdited) fetchHandoffPreview();
    });

    const noteEl = mountEl.querySelector("#chHandoffNote");
    noteEl?.addEventListener("input", () => {
      handoffNote = noteEl.value || "";
    });
    noteEl?.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        submitHandoff();
      }
    });

    const titleEl = mountEl.querySelector("#chCustomTitle");
    titleEl?.addEventListener("input", () => {
      customTitle = titleEl.value || "";
    });

    const previewTa = mountEl.querySelector("#chPreviewPrompt");
    previewTa?.addEventListener("input", () => {
      previewPrompt = previewTa.value || "";
      previewEdited = true;
      const charEl = mountEl.querySelector("[data-ch-char-count]");
      if (charEl) charEl.textContent = "约 " + previewPrompt.length + " 字";
    });

    mountEl.querySelector("[data-ch-toggle-preview]")?.addEventListener("click", () => {
      previewOpen = !previewOpen;
      if (previewOpen && !previewData && !previewLoading) {
        fetchHandoffPreview();
      } else {
        render();
      }
    });

    mountEl.querySelector("[data-ch-refresh-preview]")?.addEventListener("click", () => {
      previewEdited = false;
      fetchHandoffPreview();
    });

    mountEl.querySelector("[data-ch-submit-handoff]")?.addEventListener("click", submitHandoff);

    const relayCtxChk = mountEl.querySelector("#chRelayIncludeCtx");
    relayCtxChk?.addEventListener("change", () => {
      relayIncludeContext = Boolean(relayCtxChk.checked);
    });

    const relayTa = mountEl.querySelector("#chRelayPrompt");
    relayTa?.addEventListener("input", () => {
      relayPrompt = relayTa.value || "";
    });
    relayTa?.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        submitRelay();
      }
    });

    mountEl.querySelector("[data-ch-submit-relay]")?.addEventListener("click", submitRelay);

    mountEl.querySelector("[data-ch-cancel-relay]")?.addEventListener("click", () => {
      if (relayAbort) {
        try {
          relayAbort.abort();
        } catch {}
        relayAbort = null;
      }
      relayInFlight = false;
      stopRelayTimer();
      toast?.("已取消等待回复（后台运行不受影响）");
      render();
    });

    mountEl.querySelector("[data-ch-continue-wait]")?.addEventListener("click", () => refreshRelay({ wait: true }));
    mountEl.querySelector("[data-ch-refresh-relay]")?.addEventListener("click", () => refreshRelay());

    mountEl.querySelector("[data-ch-insert-reply]")?.addEventListener("click", () => {
      if (!relayResult?.reply) return;
      const resH = relayResult.harness || relayTargetSent || targetHarness;
      const formatted = buildRelayInsertText({
        toHarnessLabel: getEngineMeta(resH).label,
        sessionTitle: relayResult.title || relayResult.link?.to?.title || "",
        prompt: relayPromptSent || relayPrompt,
        reply: relayResult.reply,
      });
      if (!formatted) return;
      close();
      onInsertIntoComposer?.(formatted);
      toast?.("已将跨端回复插入当前输入框");
    });

    mountEl.querySelector("[data-ch-copy-reply]")?.addEventListener("click", async () => {
      if (!relayResult?.reply) return;
      const ok = await copyPlainText(relayResult.reply);
      toast?.(ok ? "已复制对方回复" : "复制失败，请手动选中复制");
    });

    mountEl.querySelector("[data-ch-jump-relay]")?.addEventListener("click", () => {
      const destH = relayResult?.harness || relayTargetSent || targetHarness;
      const destId = relayResult?.sessionId;
      if (!destH || !destId) return;
      close();
      onOpenSession?.(destH, destId);
    });

    const inlineWrap = mountEl.querySelector(".ch-relay-interaction");
    if (inlineWrap && typeof bindInteractionContainer === "function") {
      bindInteractionContainer(inlineWrap, {
        getInteraction: (reqId) => {
          const item = getScopedPendingInteraction(relayResult);
          return item && item.requestId === reqId ? item : null;
        },
        isSubmitting: () => inlineInteractionSubmitting,
        onSubmit: async (interaction, body, { successMsg = "已发送回答" } = {}) => {
          if (inlineInteractionSubmitting || typeof api !== "function") return;
          inlineInteractionSubmitting = true;
          render();
          try {
            const url =
              "/api/sessions/" +
              encodeURIComponent(interaction.harness) +
              "/" +
              encodeURIComponent(interaction.sessionId) +
              "/interactions/" +
              encodeURIComponent(interaction.requestId) +
              "/respond";
            const result = await api(url, {
              method: "POST",
              body: JSON.stringify(body),
            });
            if (result?.ok === false) throw new Error(result.error || "引擎未接收此回复");
            inlineInteractionSubmitting = false;
            answeredRelayInteractionId = interaction.requestId;
            clearInteractionDraft?.(interaction.requestId);
            onInteractionResolved?.(interaction);
            toast?.(successMsg);
            if (relayResult && relayResult.runId === (interaction.runId || relayResult.runId)) {
              relayResult = {
                ...relayResult,
                status: "running",
                pendingInteraction: null,
                pendingInteractionTitle: "",
              };
            }
            if (openState && relayResult?.runId) {
              void refreshRelay({ wait: true });
            } else {
              render();
            }
          } catch (err) {
            inlineInteractionSubmitting = false;
            toast?.("提交回答失败：" + (err?.message || err));
            render();
          }
        },
      });
    }
  }

  function render() {
    if (!mountEl || typeof document === "undefined") return;
    if (!openState) {
      mountEl.innerHTML = "";
      return;
    }
    const prevScroll = mountEl.querySelector(".ch-body")?.scrollTop || 0;

    mountEl.innerHTML =
      '<div class="ch-backdrop" data-ch-backdrop="1">' +
      '<div class="ch-sheet" role="dialog" aria-modal="true" aria-label="跨端协同">' +
      '<div class="ch-sheet-handle" aria-hidden="true"></div>' +
      '<div class="ch-head">' +
      '<div class="ch-head-main">' +
      "<h3>⇄ 跨端协同</h3>" +
      '<span class="ch-head-sub">无缝交接或原地提问其他引擎</span>' +
      "</div>" +
      '<button type="button" class="orca-close-btn" data-ch-close="1" aria-label="关闭跨端面板">✕</button>' +
      "</div>" +
      '<div class="ch-tabs" role="tablist">' +
      '<button type="button" class="ch-tab' +
      (activeTab === "handoff" ? " is-active" : "") +
      '" role="tab" aria-selected="' +
      (activeTab === "handoff" ? "true" : "false") +
      '" data-ch-tab="handoff">交接给其他引擎 <span class="ch-tab-en">Hand off</span></button>' +
      '<button type="button" class="ch-tab' +
      (activeTab === "relay" ? " is-active" : "") +
      '" role="tab" aria-selected="' +
      (activeTab === "relay" ? "true" : "false") +
      '" data-ch-tab="relay">跨端提问并带回 <span class="ch-tab-en">Ask &amp; Return</span></button>' +
      "</div>" +
      '<div class="ch-body">' +
      (activeTab === "handoff" ? renderHandoffTabHtml() : renderRelayTabHtml()) +
      "</div>" +
      '<div class="ch-foot">' +
      renderFooterHtml() +
      "</div>" +
      "</div>" +
      "</div>";

    const bodyEl = mountEl.querySelector(".ch-body");
    if (bodyEl && prevScroll > 0) bodyEl.scrollTop = prevScroll;
    bindEvents();
    if (typeof window !== "undefined") window.__hhEnhanceSelects?.(mountEl);
  }

  function onKeydown(e) {
    if (!openState) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  function open(initialTab = "handoff") {
    if (typeof document === "undefined" || !mountEl) return;
    abortPendingRequests();
    refreshSourceSnapshot();

    const requested = String(initialTab || "handoff").trim().toLowerCase();
    activeTab = requested === "relay" || requested === "ask" ? "relay" : "handoff";
    const pending = pendingRelaysBySource.get(relaySourceKey());
    targetHarness = pending?.result.harness || getDefaultTargetHarness(sourceCtx.harness);
    resetTargetOptionsFor(targetHarness);

    handoffMode = "summary";
    recentTurns = 8;
    includeDiff = false;
    handoffNote = "";
    customTitle = "";
    previewOpen = false;
    previewLoading = false;
    previewError = "";
    previewData = null;
    previewPrompt = "";
    previewEdited = false;
    handoffSubmitting = false;
    handoffError = "";

    relayIncludeContext = sourceCtx.hasSource;
    relayPrompt = pending?.prompt || "";
    relayInFlight = false;
    relayStartedAt = 0;
    relayError = "";
    relayResult = pending?.result || null;
    relayPromptSent = pending?.prompt || "";
    relayTargetSent = pending?.result.harness || "";
    answeredRelayInteractionId = "";
    inlineInteractionSubmitting = false;

    openState = true;
    render();
    document.addEventListener("keydown", onKeydown);

    if (activeTab === "relay") {
      if (pending) refreshRelay();
      else setTimeout(() => mountEl.querySelector("#chRelayPrompt")?.focus?.(), 30);
    }
  }

  function close() {
    if (!openState) return;
    if (canResumeRelay(relayResult)) {
      pendingRelaysBySource.set(relaySourceKey(), { result: relayResult, prompt: relayPromptSent });
    }
    openState = false;
    abortPendingRequests();
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onKeydown);
    }
    if (typeof window !== "undefined") window.__hhCloseOptionPicker?.();
    if (mountEl) mountEl.innerHTML = "";
  }

  return {
    open,
    close,
    isOpen: () => openState,
    reset: () => {
      close();
      pendingRelaysBySource.clear();
    },
    destroy: close,
  };
}
