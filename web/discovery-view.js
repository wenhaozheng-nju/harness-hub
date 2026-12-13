// Discovery, Direct LAN Nodes (mDNS + manual URL), QR Onboarding, and Desktop/Web Apps Launcher.
// LAN nodes auto-discover over mDNS and connect directly with their available harnesses and apps.

import { formatDateTime, formatRelativeTime, getLang, pickLocalized, t } from "./i18n.js";
import { copyTextToClipboard, escapeHtml, sanitizeUrl } from "./rich-render.js";

function renderChipList(items, cls = "chip") {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return "";
  return list.map((item) => '<span class="' + cls + '">' + escapeHtml(item) + "</span>").join("");
}

export function formatCompactNumber(value) {
  if (value === null || value === undefined || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return (n / 1_000_000_000).toFixed(1).replace(/\.0$/, "") + "B";
  if (abs >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (abs >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(Math.round(n));
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n >= 1024 ** 4) return (n / (1024 ** 4)).toFixed(1) + " TB";
  if (n >= 1024 ** 3) return (n / (1024 ** 3)).toFixed(1) + " GB";
  if (n >= 1024 ** 2) return (n / (1024 ** 2)).toFixed(0) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
  return Math.round(n) + " B";
}

function formatUptime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(days + "d");
  if (hours > 0 || days > 0) parts.push(hours + "h");
  parts.push(mins + "m");
  return parts.join(" ");
}

function formatDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1000) return Math.round(n) + "ms";
  if (n < 60_000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "s";
  const m = Math.floor(n / 60_000);
  const sec = Math.round((n % 60_000) / 1000);
  return m + "m " + sec + "s";
}

function resourceToneClass(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return "";
  if (n >= 90) return " is-danger";
  if (n >= 75) return " is-warn";
  return " is-good";
}

function renderResourcesSection(resources, lang) {
  if (!resources || typeof resources !== "object") return "";
  const cpu = resources.cpu || {};
  const mem = resources.memory || {};
  const disk = resources.disk || {};
  const cores = Math.max(1, Number(cpu.cores) || 1);
  const load1m = Number(cpu.load1m ?? (Array.isArray(cpu.loadAvg) ? cpu.loadAvg[0] : 0)) || 0;
  const load5m = Number(cpu.load5m ?? (Array.isArray(cpu.loadAvg) ? cpu.loadAvg[1] : 0)) || 0;
  const load15m = Number(cpu.load15m ?? (Array.isArray(cpu.loadAvg) ? cpu.loadAvg[2] : 0)) || 0;
  const cpuPct = Math.max(0, Math.min(100, Math.round((load1m / cores) * 100)));

  const memPct = Number.isFinite(Number(mem.usedPct ?? mem.pct))
    ? Math.max(0, Math.min(100, Math.round(Number(mem.usedPct ?? mem.pct))))
    : 0;
  const memDetail = Number.isFinite(Number(mem.totalBytes)) && Number(mem.totalBytes) > 0
    ? formatBytes(mem.usedBytes) + " / " + formatBytes(mem.totalBytes)
    : t("discovery.resources.unavailable", null, lang);

  const diskAvail = disk.available !== false && Number(disk.totalBytes) > 0;
  const diskPct = diskAvail && Number.isFinite(Number(disk.usedPct ?? disk.pct))
    ? Math.max(0, Math.min(100, Math.round(Number(disk.usedPct ?? disk.pct))))
    : 0;
  const diskDetail = diskAvail
    ? formatBytes(disk.usedBytes) + " / " + formatBytes(disk.totalBytes)
    : t("discovery.resources.unavailable", null, lang);

  const uptimeLabel = formatUptime(resources.uptimeSeconds);
  const hostMeta = [resources.platform, resources.arch, resources.nodeVersion].filter(Boolean).join(" · ");

  return (
    '<section class="page-section resources-section">' +
      '<div class="section-head">' +
        '<div class="section-head-left">' +
          '<h2>' + escapeHtml(t("discovery.section.resources", null, lang)) + "</h2>" +
        "</div>" +
        (cpu.cores ? '<span class="pill">' + escapeHtml(t("discovery.resources.cores", { cores }, lang)) + "</span>" : "") +
      "</div>" +
      '<div class="resource-strip-grid">' +
        '<div class="resource-card">' +
          '<div class="resource-card-top">' +
            '<span class="resource-label">' + escapeHtml(t("discovery.resources.cpu", null, lang)) + "</span>" +
            '<span class="resource-val">' + escapeHtml(load1m.toFixed(2)) + "</span>" +
          "</div>" +
          '<div class="resource-bar-track"><div class="resource-bar-fill' + resourceToneClass(cpuPct) + '" style="width:' + cpuPct + '%"></div></div>' +
          '<div class="resource-sub">' + escapeHtml(load1m.toFixed(2) + " / " + load5m.toFixed(2) + " / " + load15m.toFixed(2)) + "</div>" +
        "</div>" +
        '<div class="resource-card">' +
          '<div class="resource-card-top">' +
            '<span class="resource-label">' + escapeHtml(t("discovery.resources.memory", null, lang)) + "</span>" +
            '<span class="resource-val">' + escapeHtml(memPct + "%") + "</span>" +
          "</div>" +
          '<div class="resource-bar-track"><div class="resource-bar-fill' + resourceToneClass(memPct) + '" style="width:' + memPct + '%"></div></div>' +
          '<div class="resource-sub">' + escapeHtml(memDetail) + "</div>" +
        "</div>" +
        '<div class="resource-card">' +
          '<div class="resource-card-top">' +
            '<span class="resource-label">' + escapeHtml(t("discovery.resources.disk", null, lang)) + "</span>" +
            '<span class="resource-val">' + escapeHtml(diskAvail ? (diskPct + "%") : "—") + "</span>" +
          "</div>" +
          '<div class="resource-bar-track"><div class="resource-bar-fill' + resourceToneClass(diskAvail ? diskPct : 0) + '" style="width:' + (diskAvail ? diskPct : 0) + '%"></div></div>' +
          '<div class="resource-sub">' + escapeHtml(diskDetail) + "</div>" +
        "</div>" +
        '<div class="resource-card">' +
          '<div class="resource-card-top">' +
            '<span class="resource-label">' + escapeHtml(t("discovery.resources.uptime", null, lang)) + "</span>" +
            '<span class="resource-val">' + escapeHtml(uptimeLabel) + "</span>" +
          "</div>" +
          '<div class="resource-bar-track"><div class="resource-bar-fill is-good" style="width:100%"></div></div>' +
          '<div class="resource-sub">' + escapeHtml(hostMeta || resources.hostname || "—") + "</div>" +
        "</div>" +
      "</div>" +
    "</section>"
  );
}

function renderHarnessConfigsSection(configs, lang) {
  if (!configs || typeof configs !== "object") return "";
  const items = [];
  if (configs.codex?.available) {
    const bits = [configs.codex.model, configs.codex.modelReasoningEffort, configs.codex.sandboxMode].filter(Boolean);
    if (bits.length) items.push({ name: "Codex", chips: bits });
  }
  if (configs.openclaw?.available) {
    const bits = [];
    if (configs.openclaw.primaryModel) bits.push(configs.openclaw.primaryModel);
    if (configs.openclaw.agentCount > 0) bits.push(t("discovery.configs.agents", { count: configs.openclaw.agentCount }, lang));
    if (Array.isArray(configs.openclaw.fallbacks) && configs.openclaw.fallbacks.length) {
      bits.push(t("discovery.configs.fallbacks", { count: configs.openclaw.fallbacks.length }, lang));
    }
    if (bits.length) items.push({ name: "OpenClaw", chips: bits });
  }
  if (configs.copilot?.available) {
    const bits = [];
    if (configs.copilot.model) bits.push(configs.copilot.model);
    if (configs.copilot.enabledPluginCount > 0) {
      bits.push(t("discovery.configs.plugins", { count: configs.copilot.enabledPluginCount }, lang));
    }
    if (bits.length) items.push({ name: "Copilot CLI", chips: bits });
  }
  if (configs.gemini?.available) {
    const bits = [];
    if (configs.gemini.model) bits.push(configs.gemini.model);
    if (configs.gemini.sandbox === true) bits.push(t("discovery.configs.sandboxOn", null, lang));
    if (bits.length) items.push({ name: "Gemini", chips: bits });
  }
  if (!items.length) return "";

  return (
    '<section class="page-section config-summary-section">' +
      '<div class="section-head">' +
        '<div class="section-head-left">' +
          '<h2>' + escapeHtml(t("discovery.section.configs", null, lang)) + "</h2>" +
        "</div>" +
        '<span class="pill">' + escapeHtml(t("discovery.configs.badge", null, lang)) + "</span>" +
      "</div>" +
      '<div class="config-summary-strip">' +
        items
          .map((item) => (
            '<div class="config-summary-card">' +
              '<span class="config-summary-name">' + escapeHtml(item.name) + "</span>" +
              '<div class="config-summary-chips">' + renderChipList(item.chips, "chip chip-mono") + "</div>" +
            "</div>"
          ))
          .join("") +
      "</div>" +
    "</section>"
  );
}

function renderCronTableInner(jobs, query, lang) {
  const q = String(query || "").trim().toLowerCase();
  const filtered = (Array.isArray(jobs) ? jobs : []).filter((job) => {
    if (!q) return true;
    const hay = [job.name, job.id, job.agentId, job.schedule, job.lastStatus, job.errorText]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
  if (!filtered.length) {
    return '<div class="panel-empty">' + escapeHtml(t("discovery.cron.empty", null, lang)) + "</div>";
  }

  const rowsHtml = filtered
    .map((job) => {
      const rawStatus = String(job.lastStatus || "idle").toLowerCase();
      const statusCls = rawStatus === "ok" || rawStatus === "success" || rawStatus === "completed"
        ? "is-good"
        : (rawStatus === "running" ? "is-info" : (rawStatus === "error" || rawStatus === "failed" ? "is-error" : "is-muted"));
      const lastRun = job.lastStartedAtMs ? formatRelativeTime(job.lastStartedAtMs, lang) : "—";
      const dur = job.lastDurationMs !== null && job.lastDurationMs !== undefined ? formatDurationMs(job.lastDurationMs) : "—";
      return (
        "<tr>" +
          "<td>" +
            '<div class="cron-job-name">' + escapeHtml(job.name || job.id || "—") + "</div>" +
            (job.errorText ? '<div class="cron-job-error">' + escapeHtml(String(job.errorText).slice(0, 140)) + "</div>" : "") +
          "</td>" +
          '<td><span class="chip chip-mono">' + escapeHtml(job.agentId || "default") + "</span></td>" +
          '<td class="cron-mono-cell">' + escapeHtml(job.schedule || "—") + "</td>" +
          "<td>" +
            '<div class="cron-status-cell">' +
              '<span class="status-badge ' + statusCls + '">' + escapeHtml(rawStatus) + "</span>" +
              '<span class="chip">' + escapeHtml(job.enabled === false ? t("discovery.cron.disabled", null, lang) : t("discovery.cron.enabled", null, lang)) + "</span>" +
            "</div>" +
          "</td>" +
          '<td class="cron-mono-cell">' + escapeHtml(lastRun) + "</td>" +
          '<td class="cron-mono-cell">' + escapeHtml(dur) + "</td>" +
        "</tr>"
      );
    })
    .join("");

  return (
    '<div class="cron-table-scroll">' +
      '<table class="cron-table">' +
        "<thead><tr>" +
          "<th>" + escapeHtml(t("discovery.cron.colJob", null, lang)) + "</th>" +
          "<th>" + escapeHtml(t("discovery.cron.colAgent", null, lang)) + "</th>" +
          "<th>" + escapeHtml(t("discovery.cron.colSchedule", null, lang)) + "</th>" +
          "<th>" + escapeHtml(t("discovery.cron.colStatus", null, lang)) + "</th>" +
          "<th>" + escapeHtml(t("discovery.cron.colLastRun", null, lang)) + "</th>" +
          "<th>" + escapeHtml(t("discovery.cron.colDuration", null, lang)) + "</th>" +
        "</tr></thead>" +
        "<tbody>" + rowsHtml + "</tbody>" +
      "</table>" +
    "</div>"
  );
}

function renderCronSection(cron, query, lang) {
  const jobs = Array.isArray(cron?.jobs) ? cron.jobs : [];
  if (!cron || (!cron.available && jobs.length === 0)) return "";
  return (
    '<section class="page-section cron-section">' +
      '<div class="section-head">' +
        '<div class="section-head-left">' +
          '<h2>' + escapeHtml(t("discovery.section.cron", null, lang)) + "</h2>" +
          '<span class="section-count">' + jobs.length + "</span>" +
        "</div>" +
        '<div class="cron-head-right">' +
          '<span class="pill">' + escapeHtml(t("discovery.cron.badge", null, lang)) + "</span>" +
          '<input type="search" class="field-input field-input-sm cron-search-input" data-cron-search="1" value="' + escapeHtml(query) + '" placeholder="' + escapeHtml(t("discovery.cron.searchPlaceholder", null, lang)) + '">' +
        "</div>" +
      "</div>" +
      '<div class="cron-table-wrap" data-cron-table-wrap="1">' +
        renderCronTableInner(jobs, query, lang) +
      "</div>" +
    "</section>"
  );
}

function renderUsageSection(usage, lang) {
  if (!usage || typeof usage !== "object") return "";
  const windowDays = Number(usage.windowDays) > 0 ? Number(usage.windowDays) : 7;
  const totalSessions = Number(usage.totalSessions) || 0;
  const activeLast7d = Number(usage.activeLast7d) || 0;
  const readyHarnesses = Number(usage.readyHarnesses) || 0;
  const totalHarnesses = Number(usage.totalHarnesses) || 0;
  const hasRecordedTokens = usage.recordedTokens !== null && usage.recordedTokens !== undefined && Number.isFinite(Number(usage.recordedTokens));
  const recordedTokensLabel = hasRecordedTokens ? formatCompactNumber(Number(usage.recordedTokens)) : "—";
  const byHarness = Array.isArray(usage.byHarness) ? usage.byHarness : [];

  const kpiHtml =
    '<div class="usage-kpi-grid">' +
      '<div class="kpi-card">' +
        '<div class="kpi-value">' + escapeHtml(readyHarnesses + " / " + totalHarnesses) + "</div>" +
        '<div class="kpi-label">' + escapeHtml(t("discovery.usage.readyHarnesses", null, lang)) + "</div>" +
      "</div>" +
      '<div class="kpi-card">' +
        '<div class="kpi-value">' + escapeHtml(formatCompactNumber(totalSessions)) + "</div>" +
        '<div class="kpi-label">' + escapeHtml(t("discovery.usage.totalSessions", null, lang)) + "</div>" +
      "</div>" +
      '<div class="kpi-card">' +
        '<div class="kpi-value">' + escapeHtml(formatCompactNumber(activeLast7d)) + "</div>" +
        '<div class="kpi-label">' + escapeHtml(t("discovery.usage.activeWindow", { days: windowDays }, lang)) + "</div>" +
      "</div>" +
      '<div class="kpi-card">' +
        '<div class="kpi-value">' + escapeHtml(recordedTokensLabel) + "</div>" +
        '<div class="kpi-label">' + escapeHtml(t("discovery.usage.recordedTokens", null, lang)) + "</div>" +
      "</div>" +
    "</div>";

  const rowsHtml = totalSessions === 0 || !byHarness.length
    ? '<div class="panel-empty">' + escapeHtml(t("discovery.usage.empty", null, lang)) + "</div>"
    : '<div class="usage-rows">' +
        byHarness
          .map((row) => {
            const sessions = Number(row?.sessions) || 0;
            const active7d = Number(row?.active7d) || 0;
            const rawShare = Number(row?.sharePct);
            const sharePct = Number.isFinite(rawShare) ? Math.max(0, Math.min(100, rawShare)) : 0;
            const rowTokens = row?.recordedTokens !== null && row?.recordedTokens !== undefined ? Number(row.recordedTokens) : 0;
            const dotCls = row?.running ? "is-running" : (row?.available ? "is-ready" : "is-idle");
            const topModel = String(row?.topModel || "").trim();
            return (
              '<div class="usage-row">' +
                '<div class="usage-row-top">' +
                  '<div class="usage-row-left">' +
                    '<span class="status-dot ' + dotCls + '" aria-hidden="true"></span>' +
                    '<span class="usage-row-name">' + escapeHtml(row?.name || row?.id || "") + "</span>" +
                    (topModel ? '<span class="chip chip-mono usage-model-chip">' + escapeHtml(topModel) + "</span>" : "") +
                  "</div>" +
                  '<div class="usage-row-right">' +
                    '<span class="usage-stat-text">' + escapeHtml(t("discovery.usage.sessionsCount", { count: sessions }, lang)) + "</span>" +
                    '<span class="meta-muted">· ' + escapeHtml(t("discovery.usage.activeCount", { count: active7d }, lang)) + "</span>" +
                    (Number.isFinite(rowTokens) && rowTokens > 0
                      ? '<span class="chip chip-mono">' + escapeHtml(t("discovery.usage.tokensChip", { tokens: formatCompactNumber(rowTokens) }, lang)) + "</span>"
                      : "") +
                    '<span class="usage-share-pct">' + escapeHtml(Math.round(sharePct) + "%") + "</span>" +
                  "</div>" +
                "</div>" +
                '<div class="usage-bar-track" aria-hidden="true">' +
                  '<div class="usage-bar-fill' + (row?.running ? " is-running" : "") + '" style="width:' + sharePct.toFixed(1) + '%"></div>' +
                "</div>" +
              "</div>"
            );
          })
          .join("") +
      "</div>";

  return (
    '<section class="page-section usage-section">' +
      '<div class="section-head">' +
        '<div class="section-head-left">' +
          '<h2>' + escapeHtml(t("discovery.section.usage", null, lang)) + "</h2>" +
        "</div>" +
        '<span class="pill">' + escapeHtml(t("discovery.usageWindow", { days: windowDays }, lang)) + "</span>" +
      "</div>" +
      kpiHtml +
      rowsHtml +
    "</section>"
  );
}

export function createDiscoveryViewController({
  containerEl,
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getSnapshot,
  setSnapshot,
  getUsageSummary,
  getResources,
  getCron,
  getHarnessConfigs,
  onOverviewLoaded,
  onLaunchHarness,
  getActiveHandoffContext,
  onDiscoveryChanged
}) {
  let scanning = false;
  let cronQuery = "";

  async function refreshOverview() {
    try {
      const ov = await apiFetch("/api/overview");
      if (ov && typeof onOverviewLoaded === "function") onOverviewLoaded(ov);
      render();
    } catch {
      // Optional endpoint; ignore silently if unavailable
    }
  }

  async function rescan(fresh = true) {
    scanning = true;
    render();
    try {
      const [data, ov] = await Promise.all([
        apiFetch("/api/discovery?fresh=" + (fresh ? "1" : "0")),
        apiFetch("/api/overview").catch(() => null)
      ]);
      setSnapshot(data);
      if (ov && typeof onOverviewLoaded === "function") onOverviewLoaded(ov);
      if (typeof onDiscoveryChanged === "function") await onDiscoveryChanged(data);
    } catch (err) {
      showToast(err?.message || String(err), "error");
    } finally {
      scanning = false;
      render();
    }
  }

  async function openQrModal() {
    openModal({
      title: t("qr.title"),
      subtitle: t("qr.subtitle"),
      bodyHtml: '<div class="panel-empty">' + escapeHtml(t("common.loading")) + "</div>"
    });
    try {
      const data = await apiFetch("/api/discovery/qr");
      const url = data?.url || "";
      const safeSvg = typeof data?.svg === "string" && data.svg.trim().startsWith("<svg") ? data.svg : "";
      const bodyHtml = url
        ? '<div class="qr-card">' +
            (safeSvg
              ? '<div class="qr-svg-wrap">' + safeSvg + "</div>"
              : (data?.ascii ? '<pre class="qr-ascii">' + escapeHtml(data.ascii) + "</pre>" : "")) +
            '<div class="qr-url-row">' +
              '<code class="qr-url-code">' + escapeHtml(url) + "</code>" +
              '<button type="button" class="btn btn-primary btn-sm" data-copy-qr-url="' + escapeHtml(url) + '">' + escapeHtml(t("qr.copyUrl")) + "</button>" +
            "</div>" +
          "</div>"
        : '<div class="panel-empty">' + escapeHtml(t("qr.unavailable")) + "</div>";

      openModal({
        title: t("qr.title"),
        subtitle: t("qr.subtitle"),
        bodyHtml,
        onMount(modalRoot) {
          const btn = modalRoot.querySelector("[data-copy-qr-url]");
          if (btn) {
            btn.addEventListener("click", async () => {
              const ok = await copyTextToClipboard(btn.getAttribute("data-copy-qr-url") || "");
              showToast(ok ? t("chat.copied") : t("chat.copyFailed"), ok ? "info" : "error");
            });
          }
        }
      });
    } catch (err) {
      openModal({
        title: t("qr.title"),
        subtitle: t("qr.subtitle"),
        bodyHtml: '<div class="panel-empty">' + escapeHtml(err?.message || t("qr.unavailable")) + "</div>"
      });
    }
  }

  function openMuseSyncModal() {
    const lang = getLang();
    const l = (en, zh) => lang === "zh" ? zh : en;
    const messages = {
      browseros_offline: l("BrowserOS is offline or its runtime file is unavailable.", "BrowserOS 离线或运行配置不可读。"),
      login_required: l("Sign in to Muse in BrowserOS, then retry.", "请先在 BrowserOS 登录 Muse，再重试。"),
      no_muse_tab: l("Open the target Muse conversation in BrowserOS.", "请在 BrowserOS 打开目标 Muse 会话。"),
      ambiguous_tab: l("More than one Muse tab is open. Enter its tab ID or close the others.", "有多个 Muse 标签页，请输入标签页 ID 或关闭其他页面。"),
      ambiguous_prompt: l("The prompt appears more than once. Use a unique message.", "该消息重复出现，请选择一条唯一消息。"),
      not_found: l("No matching reply was found. Check the conversation and the exact message.", "未找到对应回复，请核对会话和完整原消息。"),
      still_running: l("Muse is still generating a reply. Retry when it finishes.", "Muse 仍在生成回复，完成后可重试。"),
      reply_changed: l("The reply changed during sync. Retry when it finishes.", "同步时回复发生变化，请在生成结束后重试。"),
      busy: l("Another Muse sync is running.", "另有一个 Muse 同步正在运行。"),
      invalid_input: l("Enter a valid message and optional numeric tab ID.", "请输入原消息，标签页 ID 仅可填数字。"),
      reply_too_large: l("The reply exceeds the sync size limit.", "回复超过同步大小上限。"),
    };
    openModal({
      title: l("Sync a Muse reply", "同步 Muse 回复"),
      subtitle: l("Read a reply from an open Muse tab in BrowserOS.", "从 BrowserOS 中已打开的 Muse 标签页读取回复。"),
      bodyHtml: '<form data-muse-sync-form>' +
        '<label class="form-field">' + l("Exact user message", "完整原始消息") +
        '<textarea name="prompt" rows="4" maxlength="24000" required></textarea></label>' +
        '<label class="form-field">' + l("BrowserOS tab ID (optional)", "BrowserOS 标签页 ID（可选）") +
        '<input name="pageId" inputmode="numeric" pattern="[0-9]{1,12}"></label>' +
        '<div class="modal-actions"><button type="submit" class="btn btn-primary">' +
        l("Sync reply", "同步回复") + '</button></div></form>' +
        '<p data-muse-sync-status role="status"></p><div data-muse-sync-result></div>',
      onMount(root) {
        const form = root.querySelector("[data-muse-sync-form]");
        const status = root.querySelector("[data-muse-sync-status]");
        const result = root.querySelector("[data-muse-sync-result]");
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          const button = form.querySelector("button");
          if (button.disabled) return;
          button.disabled = true;
          result.replaceChildren();
          status.textContent = l("Reading Muse reply…", "正在读取 Muse 回复…");
          try {
            const data = new FormData(form);
            const pageId = data.get("pageId");
            const response = await apiFetch("/api/discovery/apps/muse/sync", {
              method: "POST",
              body: JSON.stringify({ prompt: data.get("prompt"), ...(pageId ? { pageId } : {}) }),
            });
            if (response.status !== "synced") {
              const ids = response.status === "ambiguous_tab" && Array.isArray(response.pageIds)
                ? " " + response.pageIds.join(", ") : "";
              status.textContent = (messages[response.status] || l("Could not read the Muse reply.", "暂时无法读取 Muse 回复。")) + ids;
              return;
            }
            status.textContent = l("Muse reply synced", "Muse 回复已同步");
            const preview = document.createElement("textarea");
            preview.readOnly = true;
            preview.rows = 9;
            preview.className = "composer-textarea";
            preview.setAttribute("aria-label", l("Muse reply", "Muse 回复"));
            preview.value = response.replyText;
            result.append(preview);
            for (const url of response.artifactUrls || []) {
              if (!/^https:\/\/muse\.ai\/library\/artifacts\/[a-z0-9-]+$/i.test(url)) continue;
              const link = document.createElement("a");
              link.className = "btn btn-secondary btn-sm";
              link.href = url;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.textContent = l("Open artifact", "打开产物");
              result.append(link);
            }
          } catch (error) {
            status.textContent = error?.message || l("Muse sync failed.", "Muse 同步失败。");
          } finally {
            button.disabled = false;
          }
        });
      },
    });
  }

  function openManualNodeModal() {
    openModal({
      title: t("manualNode.title"),
      subtitle: t("manualNode.subtitle"),
      bodyHtml:
        '<form class="modal-form" data-manual-node-form="1">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("manualNode.url")) + "</span>" +
            '<input class="field-input" type="url" name="url" required placeholder="' + escapeHtml(t("manualNode.urlPlaceholder")) + '">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("manualNode.name")) + "</span>" +
            '<input class="field-input" type="text" name="name" placeholder="' + escapeHtml(t("manualNode.namePlaceholder")) + '">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("manualNode.token")) + "</span>" +
            '<input class="field-input" type="password" name="token" autocomplete="off" placeholder="' + escapeHtml(t("manualNode.tokenPlaceholder")) + '">' +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("manualNode.submit")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-manual-node-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const url = String(form.elements.url?.value || "").trim();
          const name = String(form.elements.name?.value || "").trim();
          const token = String(form.elements.token?.value || "").trim();
          if (!/^https?:\/\//i.test(url)) {
            showToast(t("manualNode.invalidUrl"), "error");
            return;
          }
          const submitBtn = form.querySelector('button[type="submit"]');
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = t("manualNode.connecting");
          }
          try {
            const payload = { url };
            if (name) payload.name = name;
            if (token) payload.token = token;
            const res = await apiFetch("/api/discovery/nodes/manual", {
              method: "POST",
              body: JSON.stringify(payload)
            });
            closeModal();
            showToast(t("manualNode.success", { name: res?.node?.name || name || url }));
            await rescan(true);
          } catch (err) {
            showToast(err?.message || String(err), "error");
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = t("manualNode.submit");
            }
          }
        });
      }
    });
  }

  function openCustomAppModal() {
    openModal({
      title: t("customApp.title"),
      bodyHtml:
        '<form class="modal-form" data-custom-app-form="1">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.name")) + "</span>" +
            '<input class="field-input" type="text" name="name" required placeholder="' + escapeHtml(t("customApp.namePlaceholder")) + '">' +
          "</label>" +
          '<div class="form-row-2">' +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("customApp.kind")) + "</span>" +
              '<select class="field-select" name="kind">' +
                '<option value="web">' + escapeHtml(t("customApp.kindWeb")) + "</option>" +
                '<option value="desktop">' + escapeHtml(t("customApp.kindDesktop")) + "</option>" +
                '<option value="hybrid">' + escapeHtml(t("customApp.kindHybrid")) + "</option>" +
              "</select>" +
            "</label>" +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("customApp.connectorType")) + "</span>" +
              '<select class="field-select" name="connectorType">' +
                '<option value="launcher">launcher</option>' +
                '<option value="official-api">official-api</option>' +
                '<option value="mcp">mcp</option>' +
                '<option value="webhook">webhook</option>' +
              "</select>" +
            "</label>" +
          "</div>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.webUrl")) + "</span>" +
            '<input class="field-input" type="url" name="webUrl" placeholder="https://example.com">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.deepLink")) + "</span>" +
            '<input class="field-input" type="text" name="deepLink" placeholder="cursor://">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.descEn")) + "</span>" +
            '<input class="field-input" type="text" name="descEn">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.descZh")) + "</span>" +
            '<input class="field-input" type="text" name="descZh">' +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("customApp.save")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-custom-app-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const name = String(form.elements.name?.value || "").trim();
          if (!name) return;
          const descEn = String(form.elements.descEn?.value || "").trim() || name;
          const descZh = String(form.elements.descZh?.value || "").trim() || descEn;
          const payload = {
            name,
            kind: form.elements.kind?.value || "web",
            connectorType: form.elements.connectorType?.value || "launcher",
            webUrl: String(form.elements.webUrl?.value || "").trim() || undefined,
            deepLink: String(form.elements.deepLink?.value || "").trim() || undefined,
            description: { en: descEn, zh: descZh },
            capabilities: ["context-handoff"],
            custom: true
          };
          try {
            await apiFetch("/api/discovery/apps", {
              method: "POST",
              body: JSON.stringify(payload)
            });
            closeModal();
            showToast(t("discovery.appSaved"));
            await rescan(true);
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  function render() {
    if (!containerEl) return;
    const lang = getLang();
    const snap = getSnapshot() || {};
    const usageSummary = typeof getUsageSummary === "function" ? getUsageSummary() : null;
    const resources = typeof getResources === "function" ? getResources() : null;
    const cron = typeof getCron === "function" ? getCron() : null;
    const harnessConfigs = typeof getHarnessConfigs === "function" ? getHarnessConfigs() : null;
    const host = snap.host || {};
    const localHarnesses = Array.isArray(snap.localHarnesses) ? snap.localHarnesses : [];
    const lanPeers = Array.isArray(snap.lanPeers) ? snap.lanPeers : [];
    const apps = Array.isArray(snap.apps) ? snap.apps : [];
    const lanUrls = Array.isArray(host.lanUrls) ? host.lanUrls : [];

    const hostCardHtml =
      '<section class="host-summary-card">' +
        '<div class="host-summary-top">' +
          '<div>' +
            '<div class="section-eyebrow">' + escapeHtml(t("discovery.hostCardTitle")) + "</div>" +
            '<h3>' + escapeHtml(host.instanceName || host.hostname || t("app.name")) + "</h3>" +
            '<div class="host-meta-row">' +
              (host.platform ? '<span class="pill">' + escapeHtml(host.platform + (host.arch ? "/" + host.arch : "")) + "</span>" : "") +
              (host.nodeVersion ? '<span class="pill">Node ' + escapeHtml(host.nodeVersion) + "</span>" : "") +
              '<span class="pill pill-accent">' + escapeHtml(host.mode === "node" ? t("status.nodeMode") : t("status.hubMode")) + "</span>" +
              (snap.scannedAt ? '<span class="meta-muted">' + escapeHtml(t("discovery.scannedAt", { time: formatDateTime(snap.scannedAt, lang) })) + "</span>" : "") +
            "</div>" +
          "</div>" +
          '<div class="view-header-actions">' +
            '<button type="button" class="btn btn-secondary" data-disc-rescan="1"' + (scanning ? " disabled" : "") + ">" +
              escapeHtml(scanning ? t("discovery.scanning") : t("discovery.rescan")) +
            "</button>" +
            '<button type="button" class="btn btn-primary" data-disc-qr="1">' + escapeHtml(t("discovery.qrButton")) + "</button>" +
          "</div>" +
        "</div>" +
        '<div class="host-lan-urls">' +
          '<span class="meta-muted">' + escapeHtml(t("discovery.lanUrls")) + ":</span> " +
          (lanUrls.length
            ? lanUrls.map((u) => '<code class="inline-url">' + escapeHtml(u) + "</code>").join(" ")
            : '<span class="meta-muted">' + escapeHtml(t("discovery.noLanUrls")) + "</span>") +
        "</div>" +
      "</section>";

    const localCardsHtml = localHarnesses.length
      ? localHarnesses
          .map((h) => {
            const avail = Boolean(h.available);
            const running = Boolean(h.running);
            const modelsCount = Array.isArray(h.models) ? h.models.length : 0;
            const noteText = pickLocalized(h.noteI18n || h.note, lang);
            return (
              '<article class="entity-card' + (avail ? " is-ready" : " is-muted") + '">' +
                '<div class="entity-card-head">' +
                  '<div>' +
                    '<h4>' + escapeHtml(h.name || h.id) + "</h4>" +
                    '<div class="entity-sub">' + escapeHtml([h.category, h.version].filter(Boolean).join(" · ")) + "</div>" +
                  "</div>" +
                  '<span class="status-badge ' + (running ? "is-good" : (avail ? "is-info" : "is-muted")) + '">' +
                    escapeHtml(running ? t("status.running") : (avail ? t("status.available") : t("status.unavailable"))) +
                  "</span>" +
                "</div>" +
                '<div class="entity-meta">' +
                  (h.safeDefaultMode ? '<span class="chip">' + escapeHtml(h.safeDefaultMode) + "</span>" : "") +
                  (modelsCount ? '<span class="chip">' + escapeHtml(t("discovery.modelsCount", { count: modelsCount }, lang)) + "</span>" : "") +
                  (Number.isFinite(Number(h.latencyMs)) ? '<span class="chip chip-mono is-latency">' + escapeHtml(t("discovery.latency", { ms: Math.round(Number(h.latencyMs)) }, lang)) + "</span>" : "") +
                  (h.endpoint ? '<span class="chip chip-mono">' + escapeHtml(h.endpoint) + "</span>" : "") +
                "</div>" +
                (noteText ? '<p class="entity-desc">' + escapeHtml(noteText) + "</p>" : "") +
                '<div class="entity-actions">' +
                  '<button type="button" class="btn btn-sm ' + (avail ? "btn-primary" : "btn-ghost") + '" data-launch-harness="' + escapeHtml(h.id) + '"' + (avail ? "" : " disabled") + ">" +
                    escapeHtml(t("discovery.launch")) +
                  "</button>" +
                "</div>" +
              "</article>"
            );
          })
          .join("")
      : '<div class="panel-empty">' + escapeHtml(t("launchpad.noHarnesses")) + "</div>";

    const lanCardsHtml = lanPeers.length
      ? lanPeers
          .map((peer) => {
            const online = peer.online !== false;
            const peerHarnesses = Array.isArray(peer.harnesses) ? peer.harnesses : [];
            const peerApps = Array.isArray(peer.apps) ? peer.apps : [];
            const peerName = peer.name || peer.host || peer.nodeId;
            const addr = peer.host ? peer.host + (peer.port ? ":" + peer.port : "") : (peer.url || "");
            return (
              '<article class="entity-card is-ready">' +
                '<div class="entity-card-head">' +
                  '<div>' +
                    '<h4>' + escapeHtml(peerName) + "</h4>" +
                    '<div class="entity-sub">' + escapeHtml([addr, peer.os, peer.source].filter(Boolean).join(" · ")) + "</div>" +
                  "</div>" +
                  '<span class="status-badge ' + (online ? "is-good" : "is-muted") + '">' +
                    escapeHtml(online ? t("status.connected") : t("status.offline")) +
                  "</span>" +
                "</div>" +
                (peerHarnesses.length
                  ? '<div class="entity-group-row">' +
                      '<span class="entity-group-label">' + escapeHtml(t("discovery.harnessesLabel")) + "</span>" +
                      '<div class="entity-meta">' +
                        peerHarnesses
                          .map((hid) => {
                            const remoteId = "remote:" + peer.nodeId + ":" + hid;
                            return '<button type="button" class="chip-btn" data-launch-harness="' + escapeHtml(remoteId) + '" data-fallback-harness="' + escapeHtml(hid) + '">' + escapeHtml(hid) + " ↗</button>";
                          })
                          .join("") +
                      "</div>" +
                    "</div>"
                  : "") +
                (peerApps.length
                  ? '<div class="entity-group-row">' +
                      '<span class="entity-group-label">' + escapeHtml(t("discovery.appsLabel")) + "</span>" +
                      '<div class="entity-meta">' + renderChipList(peerApps, "chip") + "</div>" +
                    "</div>"
                  : "") +
                '<div class="entity-actions">' +
                  '<button type="button" class="btn btn-ghost btn-sm is-danger-text" data-remove-node="' + escapeHtml(peer.nodeId) + '" data-remove-node-name="' + escapeHtml(peerName) + '">' +
                    escapeHtml(t("discovery.removeNode")) +
                  "</button>" +
                "</div>" +
              "</article>"
            );
          })
          .join("")
      : '<div class="panel-empty">' + escapeHtml(t("discovery.noLanPeers")) + "</div>";

    const appCardsHtml = apps
      .map((app) => {
        const desc = pickLocalized(app.description, lang);
        const safeWeb = sanitizeUrl(app.webUrl || "");
        const safeDeep = app.deepLink && /^[a-z][a-z0-9+.-]*:\/\//i.test(app.deepLink) ? app.deepLink : "";
        const launchTarget = (app.installed && safeDeep) ? safeDeep : safeWeb;
        const statusText = app.running
          ? t("status.running")
          : (app.installed ? t("status.installed") : t("status.webOnly"));
        const statusCls = app.running ? "is-good" : (app.installed ? "is-info" : "is-muted");

        return (
          '<article class="entity-card">' +
            '<div class="entity-card-head">' +
              '<div>' +
                '<h4>' + escapeHtml(app.name || app.id) + "</h4>" +
                '<div class="entity-sub">' + escapeHtml([app.kind, app.connectorType].filter(Boolean).join(" · ")) + "</div>" +
              "</div>" +
              '<span class="status-badge ' + statusCls + '">' + escapeHtml(statusText) + "</span>" +
            "</div>" +
            (desc ? '<p class="entity-desc">' + escapeHtml(desc) + "</p>" : "") +
            '<div class="entity-meta">' + renderChipList(app.capabilities, "chip") + "</div>" +
            '<div class="entity-actions">' +
              (launchTarget
                ? '<a class="btn btn-primary btn-sm" href="' + escapeHtml(launchTarget) + '"' +
                    (/^https?:\/\//i.test(launchTarget) ? ' target="_blank" rel="noopener noreferrer"' : "") + ">" +
                    escapeHtml(t("discovery.openApp")) + " ↗</a>"
                : "") +
              '<button type="button" class="btn btn-secondary btn-sm" data-copy-app-handoff="' + escapeHtml(app.name || app.id) + '">' +
                escapeHtml(t("discovery.copyHandoff")) +
              "</button>" +
              (app.id === "muse" && snap.museSyncEnabled
                ? '<button type="button" class="btn btn-secondary btn-sm" data-muse-sync>' +
                  (lang === "zh" ? "同步回复" : "Sync reply") + "</button>"
                : "") +
              (app.custom
                ? '<button type="button" class="btn btn-ghost btn-sm is-danger-text" data-remove-app="' + escapeHtml(app.id) + '" data-remove-app-name="' + escapeHtml(app.name || app.id) + '">' +
                    escapeHtml(t("discovery.removeApp")) +
                  "</button>"
                : "") +
            "</div>" +
          "</article>"
        );
      })
      .join("");

    containerEl.innerHTML =
      '<div class="page-shell">' +
        '<header class="page-header">' +
          '<div>' +
            '<h1>' + escapeHtml(t("discovery.title")) + "</h1>" +
            '<p class="page-subtitle">' + escapeHtml(t("discovery.subtitle")) + "</p>" +
          "</div>" +
        "</header>" +
        hostCardHtml +
        renderResourcesSection(resources, lang) +
        renderUsageSection(usageSummary, lang) +
        '<section class="page-section">' +
          '<div class="section-head">' +
            '<h2>' + escapeHtml(t("discovery.section.localHarnesses")) + "</h2>" +
            '<span class="section-count">' + localHarnesses.length + "</span>" +
          "</div>" +
          '<div class="card-grid">' + localCardsHtml + "</div>" +
        "</section>" +
        renderHarnessConfigsSection(harnessConfigs, lang) +
        renderCronSection(cron, cronQuery, lang) +
        '<section class="page-section">' +
          '<div class="section-head">' +
            '<div class="section-head-left">' +
              '<h2>' + escapeHtml(t("discovery.section.lanPeers")) + "</h2>" +
              '<span class="section-count">' + lanPeers.length + "</span>" +
            "</div>" +
            '<button type="button" class="btn btn-secondary btn-sm" data-open-manual-node="1">' +
              escapeHtml(t("discovery.addManualNode")) +
            "</button>" +
          "</div>" +
          '<div class="card-grid">' + lanCardsHtml + "</div>" +
        "</section>" +
        '<section class="page-section">' +
          '<div class="section-head">' +
            '<div class="section-head-left">' +
              '<h2>' + escapeHtml(t("discovery.section.apps")) + "</h2>" +
              '<span class="section-count">' + apps.length + "</span>" +
            "</div>" +
            '<button type="button" class="btn btn-secondary btn-sm" data-open-custom-app="1">' +
              escapeHtml(t("discovery.addCustomApp")) +
            "</button>" +
          "</div>" +
          '<div class="card-grid">' + appCardsHtml + "</div>" +
        "</section>" +
      "</div>";
  }

  if (containerEl) {
    containerEl.addEventListener("input", (e) => {
      const searchEl = e.target.closest("[data-cron-search]");
      if (!searchEl) return;
      cronQuery = searchEl.value || "";
      const wrap = containerEl.querySelector("[data-cron-table-wrap]");
      const cron = typeof getCron === "function" ? getCron() : null;
      if (wrap) {
        wrap.innerHTML = renderCronTableInner(cron?.jobs || [], cronQuery, getLang());
      }
    });

    containerEl.addEventListener("click", async (e) => {
      if (e.target.closest("[data-muse-sync]")) {
        openMuseSyncModal();
        return;
      }
      if (e.target.closest("[data-disc-rescan]")) {
        await rescan(true);
        return;
      }
      if (e.target.closest("[data-disc-qr]")) {
        await openQrModal();
        return;
      }
      if (e.target.closest("[data-open-manual-node]")) {
        openManualNodeModal();
        return;
      }
      if (e.target.closest("[data-open-custom-app]")) {
        openCustomAppModal();
        return;
      }
      const launchBtn = e.target.closest("[data-launch-harness]");
      if (launchBtn) {
        const id = launchBtn.getAttribute("data-launch-harness") || "";
        const fallback = launchBtn.getAttribute("data-fallback-harness") || "";
        if (typeof onLaunchHarness === "function") onLaunchHarness(id, fallback);
        return;
      }
      const remNodeBtn = e.target.closest("[data-remove-node]");
      if (remNodeBtn) {
        const nodeId = remNodeBtn.getAttribute("data-remove-node") || "";
        const nodeName = remNodeBtn.getAttribute("data-remove-node-name") || nodeId;
        openModal({
          title: t("discovery.removeNode"),
          bodyHtml:
            '<p class="modal-confirm-text">' + escapeHtml(t("discovery.confirmRemoveNode", { name: nodeName })) + "</p>" +
            '<div class="modal-actions">' +
              '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
              '<button type="button" class="btn btn-danger" data-confirm-remove-node="1">' + escapeHtml(t("common.confirm")) + "</button>" +
            "</div>",
          onMount(modalRoot) {
            const btn = modalRoot.querySelector("[data-confirm-remove-node]");
            if (btn) {
              btn.addEventListener("click", async () => {
                try {
                  await apiFetch("/api/discovery/nodes/" + encodeURIComponent(nodeId), { method: "DELETE" });
                  closeModal();
                  showToast(t("discovery.nodeRemoved"));
                  await rescan(true);
                } catch (err) {
                  showToast(err?.message || String(err), "error");
                }
              });
            }
          }
        });
        return;
      }
      const copyBtn = e.target.closest("[data-copy-app-handoff]");
      if (copyBtn) {
        const appName = copyBtn.getAttribute("data-copy-app-handoff") || "App";
        const ctx = typeof getActiveHandoffContext === "function" ? getActiveHandoffContext(appName) : { text: "", hasSession: false };
        const ok = await copyTextToClipboard(ctx.text);
        if (!ok) {
          showToast(t("chat.copyFailed"), "error");
        } else {
          showToast(t(ctx.hasSession ? "discovery.handoffCopied" : "discovery.handoffEmpty", { app: appName }));
        }
        return;
      }
      const remAppBtn = e.target.closest("[data-remove-app]");
      if (remAppBtn) {
        const appId = remAppBtn.getAttribute("data-remove-app") || "";
        const appName = remAppBtn.getAttribute("data-remove-app-name") || appId;
        openModal({
          title: t("discovery.removeApp"),
          bodyHtml:
            '<p class="modal-confirm-text">' + escapeHtml(t("discovery.confirmRemoveApp", { name: appName })) + "</p>" +
            '<div class="modal-actions">' +
              '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
              '<button type="button" class="btn btn-danger" data-confirm-remove-app="1">' + escapeHtml(t("common.delete")) + "</button>" +
            "</div>",
          onMount(modalRoot) {
            const btn = modalRoot.querySelector("[data-confirm-remove-app]");
            if (btn) {
              btn.addEventListener("click", async () => {
                try {
                  await apiFetch("/api/discovery/apps/" + encodeURIComponent(appId), { method: "DELETE" });
                  closeModal();
                  showToast(t("discovery.appRemoved"));
                  await rescan(true);
                } catch (err) {
                  showToast(err?.message || String(err), "error");
                }
              });
            }
          }
        });
      }
    });
  }

  return {
    render,
    rescan,
    refreshOverview,
    openQrModal,
    openManualNodeModal
  };
}
