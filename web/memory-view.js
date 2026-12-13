// Unified Cross-Harness Memory Console (SIM v2) + Reflection Scan.

import { formatDateTime, getLang, t } from "./i18n.js";
import * as richRender from "./rich-render.js";

const { bindCodeCopyHandlers, escapeHtml, renderMarkdown, shortenHomePath } = richRender;

const DOC_NAMES = ["CURRENT.md", "INDEX.md", "SIM.md", "ROBUST.md", "TRANSFER.md", "STALE.md", "SKILLS.md"];
const REFLECTION_PRESETS = [24, 72, 168];
const SEARCH_DEBOUNCE_MS = 250;

function interpolate(template, vars) {
  if (!vars || typeof vars !== "object") return String(template ?? "");
  return String(template ?? "").replace(/\{(\w+)\}/g, (_, k) =>
    Object.prototype.hasOwnProperty.call(vars, k) && vars[k] !== undefined && vars[k] !== null
      ? String(vars[k])
      : ""
  );
}

function tr(key, enFallback, zhFallback, vars = null) {
  const translated = t(key, vars);
  if (translated && translated !== key) return translated;
  const lang = typeof getLang === "function" ? getLang() : "en";
  const base = lang === "zh" ? (zhFallback || enFallback) : enFallback;
  return interpolate(base, vars);
}

function safeHydrateMermaid(rootEl) {
  if (!rootEl) return;
  if (typeof richRender.hydrateMermaidBlocks === "function") {
    try {
      const res = richRender.hydrateMermaidBlocks(rootEl);
      if (res && typeof res.catch === "function") {
        res.catch(() => {});
      }
    } catch {}
  }
}

function getEntryResolutionState(entry) {
  if (entry?.resolutionState) return entry.resolutionState;
  const st = String(entry?.latestStatus || entry?.status || "").toLowerCase();
  if (st === "resolved" || st === "confirmed" || st === "verified") return "resolved";
  if (st === "partial") return "observing";
  return "action_needed";
}

function formatStateLabel(state) {
  if (state === "resolved") return tr("memory.state.resolved", "Resolved", "已解决");
  if (state === "observing") return tr("memory.state.observing", "Observing", "观察中");
  if (state === "action_needed") return tr("memory.state.actionNeeded", "Action Needed", "待处理");
  if (state === "guardrail_active") return tr("memory.state.guardrailActive", "Guardrail Active", "护栏生效中");
  return String(state || "open");
}

function resolveGuardrailBadge(entry) {
  const lang = typeof getLang === "function" ? getLang() : "en";
  const gm = entry?.guardrailMeta;
  if (gm && typeof gm === "object") {
    const variant = String(gm.variant || "shared").toLowerCase();
    const cls = variant === "paper" ? "is-info" : (variant === "scoped" ? "is-warn" : "is-good");
    const label =
      (gm.label && typeof gm.label === "object" ? (gm.label[lang] || gm.label.en || gm.label.zh) : gm.label) ||
      (variant === "paper"
        ? tr("memory.guardrail.paper", "Paper Reference", "论文参考")
        : variant === "scoped"
          ? tr("memory.guardrail.scoped", "Scoped Boundary", "限定边界")
          : tr("memory.guardrail.shared", "Shared Guardrail", "跨端护栏"));
    return { variant, cls, label: String(label) };
  }
  const scope = String(entry?.scope || "shared").toLowerCase();
  const latest = String(entry?.latestStatus || entry?.status || "").toLowerCase();
  if (latest === "paper-only") {
    return { variant: "paper", cls: "is-info", label: tr("memory.guardrail.paper", "Paper Reference", "论文参考") };
  }
  if (scope && scope !== "shared") {
    return {
      variant: "scoped",
      cls: "is-warn",
      label: tr("memory.guardrail.scopedWith", "{scope} Boundary", "{scope} 专属边界", { scope })
    };
  }
  return { variant: "shared", cls: "is-good", label: tr("memory.guardrail.shared", "Shared Guardrail", "跨端护栏") };
}

function formatHarnessLabel(h) {
  const v = String(h || "").trim();
  if (v === "claude-code" || v === "claude_code") return "Claude Code";
  if (v === "codex") return "Codex";
  if (v === "copilot") return "Copilot";
  if (v === "gemini") return "Gemini";
  if (v === "openclaw") return "OpenClaw";
  return v;
}

function extractHarnessList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const h = item.harness || item.id || "";
        const m = item.model && item.model !== "unspecified" ? ("/" + item.model) : "";
        return h ? (h + m) : "";
      }
      return "";
    })
    .filter(Boolean);
}

export function createMemoryViewController({
  containerEl,
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getAdapters,
  onOpenSkills
}) {
  let subTab = "problems";
  let overview = null;
  let queryResult = null;
  let queryResultStateScoped = false;
  let skillsData = null;
  let reflectionReport = null;
  let lastReflectionWasDryRun = false;
  let activeDocName = "CURRENT.md";
  let activeDocContent = "";
  let busyRebuild = false;
  let busyScan = false;
  let loading = false;
  let querying = false;
  let lookbackHours = 24;
  let reflectionDryRun = false;

  let searchDebounceTimer = null;
  let queryAbortController = null;
  let activeQuerySeq = 0;

  const filters = {
    q: "",
    domain: "",
    harness: "",
    stateFilter: "all",
    unresolvedOnly: false,
    forHarness: "",
    forModel: ""
  };

  function hasActiveServerFilters(forTab = subTab) {
    return Boolean(
      filters.q.trim() ||
      filters.domain ||
      filters.harness ||
      filters.forHarness.trim() ||
      filters.forModel.trim() ||
      (forTab === "problems" && (filters.stateFilter !== "all" || filters.unresolvedOnly))
    );
  }

  async function loadOverview() {
    loading = true;
    render();
    try {
      overview = await apiFetch("/api/kb");
      if (!activeDocContent && overview?.currentMd) {
        activeDocContent = overview.currentMd;
      }
    } catch (err) {
      showToast(err?.message || String(err), "error");
    } finally {
      loading = false;
      render();
    }
  }

  async function runQuery({ force = false } = {}) {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }

    if (queryAbortController) {
      try { queryAbortController.abort(); } catch {}
      queryAbortController = null;
    }

    const activeFilters = hasActiveServerFilters(subTab);
    if (!force && !activeFilters) {
      queryResult = null;
      queryResultStateScoped = false;
      querying = false;
      render();
      return;
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    queryAbortController = controller;
    const reqSeq = ++activeQuerySeq;
    querying = true;
    const submitBtn = containerEl?.querySelector("[data-mem-filter-form] button[type='submit']");
    if (submitBtn) submitBtn.setAttribute("aria-busy", "true");

    try {
      const qs = new URLSearchParams();
      const qTrim = filters.q.trim();
      if (qTrim) qs.set("q", qTrim);
      if (filters.domain) qs.set("domain", filters.domain);
      if (filters.harness) qs.set("harness", filters.harness);
      const sendProblemState = subTab === "problems";
      if (sendProblemState && filters.stateFilter !== "all") {
        qs.set("stateFilter", filters.stateFilter);
      }
      if (sendProblemState && filters.unresolvedOnly) {
        qs.set("unresolvedOnly", "1");
      }
      if (filters.forHarness.trim()) qs.set("forHarness", filters.forHarness.trim());
      if (filters.forModel.trim()) qs.set("forModel", filters.forModel.trim());

      const fetchOpts = controller ? { signal: controller.signal } : {};
      const res = await apiFetch("/api/kb/query?" + qs.toString(), fetchOpts);
      if (reqSeq !== activeQuerySeq) return;
      queryResult = res;
      queryResultStateScoped = Boolean(sendProblemState && (filters.stateFilter !== "all" || filters.unresolvedOnly));
    } catch (err) {
      if (err?.name === "AbortError" || controller?.signal?.aborted) {
        return;
      }
      if (reqSeq === activeQuerySeq) {
        showToast(err?.message || String(err), "error");
      }
    } finally {
      if (reqSeq === activeQuerySeq) {
        querying = false;
        if (queryAbortController === controller) {
          queryAbortController = null;
        }
        render();
      }
    }
  }

  function scheduleDebouncedQuery() {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      runQuery();
    }, SEARCH_DEBOUNCE_MS);
  }

  async function loadDoc(name) {
    activeDocName = name;
    activeDocContent = "";
    render();
    try {
      const res = await apiFetch("/api/kb/doc/" + encodeURIComponent(name));
      activeDocContent = res?.content || "";
    } catch (err) {
      activeDocContent = "> " + (err?.message || String(err));
    }
    render();
  }

  async function loadSkills() {
    try {
      skillsData = await apiFetch("/api/skills");
    } catch (err) {
      showToast(err?.message || String(err), "error");
    }
    render();
  }

  async function rebuildMemory() {
    busyRebuild = true;
    render();
    try {
      await apiFetch("/api/kb/refresh", { method: "POST" });
      showToast(t("memory.rebuilt"));
      await Promise.all([loadOverview(), loadSkills()]);
      if (hasActiveServerFilters(subTab)) {
        await runQuery();
      }
      if (subTab === "docs") await loadDoc(activeDocName);
    } catch (err) {
      showToast(err?.message || String(err), "error");
    } finally {
      busyRebuild = false;
      render();
    }
  }

  async function runReflection() {
    busyScan = true;
    render();
    try {
      const dryRunFlag = Boolean(reflectionDryRun);
      const res = await apiFetch("/api/kb/scan", {
        method: "POST",
        body: JSON.stringify({
          hours: Number(lookbackHours) || 24,
          dryRun: dryRunFlag
        })
      });
      reflectionReport = res?.report || res;
      lastReflectionWasDryRun = Boolean(res?.dryRun ?? dryRunFlag);
      subTab = "reflection";
      showToast(
        lastReflectionWasDryRun
          ? tr("memory.scannedDryRun", "Reflection dry-run preview complete (watermark unchanged).", "反思预演完成（水位未推进）。")
          : t("memory.scanned")
      );
      if (!lastReflectionWasDryRun) {
        await loadOverview();
      }
    } catch (err) {
      showToast(err?.message || String(err), "error");
    } finally {
      busyScan = false;
      render();
    }
  }

  function openAttemptModal(prefill = {}) {
    const adapterOptions = (typeof getAdapters === "function" ? getAdapters() : [])
      .map((a) => '<option value="' + escapeHtml(a.id) + '">' + escapeHtml(a.name || a.id) + "</option>")
      .join("");

    openModal({
      title: t("attemptModal.title"),
      bodyHtml:
        '<form class="modal-form" data-attempt-form="1">' +
          '<div class="form-row-2">' +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("attemptModal.entryId")) + "</span>" +
              '<input class="field-input" type="text" name="entryId" required value="' + escapeHtml(prefill.entryId || "") + '" placeholder="' + escapeHtml(t("attemptModal.entryIdPlaceholder")) + '">' +
            "</label>" +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("attemptModal.kind")) + "</span>" +
              '<select class="field-select" name="kind">' +
                '<option value="problem"' + (prefill.kind === "guardrail" ? "" : " selected") + ">" + escapeHtml(t("attemptModal.kindProblem")) + "</option>" +
                '<option value="guardrail"' + (prefill.kind === "guardrail" ? " selected" : "") + ">" + escapeHtml(t("attemptModal.kindGuardrail")) + "</option>" +
              "</select>" +
            "</label>" +
          "</div>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("attemptModal.titleField")) + "</span>" +
            '<input class="field-input" type="text" name="title" required value="' + escapeHtml(prefill.title || "") + '" placeholder="' + escapeHtml(t("attemptModal.titlePlaceholder")) + '">' +
          "</label>" +
          '<div class="form-row-2">' +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("attemptModal.domain")) + "</span>" +
              '<input class="field-input" type="text" name="domain" value="' + escapeHtml(prefill.domain || "general") + '" placeholder="' + escapeHtml(t("attemptModal.domainPlaceholder")) + '">' +
            "</label>" +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("attemptModal.status")) + "</span>" +
              '<select class="field-select" name="status">' +
                '<option value="resolved">' + escapeHtml(t("attemptModal.statusResolved")) + "</option>" +
                '<option value="partial">' + escapeHtml(t("attemptModal.statusPartial")) + "</option>" +
                '<option value="failed">' + escapeHtml(t("attemptModal.statusFailed")) + "</option>" +
                '<option value="open">' + escapeHtml(t("attemptModal.statusOpen")) + "</option>" +
              "</select>" +
            "</label>" +
          "</div>" +
          '<div class="form-row-2">' +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("attemptModal.harness")) + "</span>" +
              '<input class="field-input" list="memHarnessList" name="harness" value="' + escapeHtml(prefill.harness || "") + '" placeholder="codex / claude / gemini">' +
              '<datalist id="memHarnessList">' + adapterOptions + "</datalist>" +
            "</label>" +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("attemptModal.model")) + "</span>" +
              '<input class="field-input" type="text" name="model" value="' + escapeHtml(prefill.model || "") + '">' +
            "</label>" +
          "</div>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("attemptModal.rationale")) + "</span>" +
            '<textarea class="field-textarea" rows="2" name="rationale">' + escapeHtml(prefill.rationale || "") + "</textarea>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("attemptModal.summary")) + "</span>" +
            '<textarea class="field-textarea" rows="3" name="summary" required>' + escapeHtml(prefill.summary || "") + "</textarea>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("attemptModal.evidence")) + "</span>" +
            '<textarea class="field-textarea" rows="2" name="evidence">' + escapeHtml(prefill.evidence || "") + "</textarea>" +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("attemptModal.submit")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-attempt-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const entryId = String(form.elements.entryId?.value || "").trim();
          const summary = String(form.elements.summary?.value || "").trim();
          const status = form.elements.status?.value || "resolved";
          const payload = {
            entryId,
            problemId: entryId,
            title: String(form.elements.title?.value || "").trim(),
            kind: form.elements.kind?.value || "problem",
            domain: String(form.elements.domain?.value || "general").trim(),
            status,
            observedStatus: status,
            harness: String(form.elements.harness?.value || "").trim() || "generic",
            model: String(form.elements.model?.value || "").trim() || undefined,
            rationale: String(form.elements.rationale?.value || "").trim(),
            summary,
            observedSummary: summary,
            evidence: String(form.elements.evidence?.value || "").trim()
          };
          try {
            await apiFetch("/api/kb/attempts", {
              method: "POST",
              body: JSON.stringify(payload)
            });
            closeModal();
            showToast(t("attemptModal.saved"));
            queryResult = null;
            await loadOverview();
            if (hasActiveServerFilters(subTab)) await runQuery();
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  function openVerifyModal(attemptId, entryId) {
    openModal({
      title: t("verifyModal.title"),
      subtitle: entryId + " · " + attemptId,
      bodyHtml:
        '<form class="modal-form" data-verify-form="1">' +
          '<div class="form-row-2">' +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("verifyModal.harness")) + "</span>" +
              '<input class="field-input" type="text" name="harness" required placeholder="codex / claude / gemini">' +
            "</label>" +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("verifyModal.model")) + "</span>" +
              '<input class="field-input" type="text" name="model">' +
            "</label>" +
          "</div>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("verifyModal.outcome")) + "</span>" +
            '<select class="field-select" name="outcome">' +
              '<option value="pass">' + escapeHtml(t("verifyModal.outcomePass")) + "</option>" +
              '<option value="partial">' + escapeHtml(t("verifyModal.outcomePartial")) + "</option>" +
              '<option value="fail">' + escapeHtml(t("verifyModal.outcomeFail")) + "</option>" +
            "</select>" +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("verifyModal.evidence")) + "</span>" +
            '<textarea class="field-textarea" rows="3" name="evidence" required></textarea>' +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("verifyModal.submit")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-verify-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const outcome = form.elements.outcome?.value || "pass";
          const payload = {
            harness: String(form.elements.harness?.value || "").trim(),
            model: String(form.elements.model?.value || "").trim() || undefined,
            outcome,
            status: outcome,
            evidence: String(form.elements.evidence?.value || "").trim()
          };
          try {
            await apiFetch("/api/kb/attempts/" + encodeURIComponent(attemptId) + "/verify", {
              method: "POST",
              body: JSON.stringify(payload)
            });
            closeModal();
            showToast(t("verifyModal.saved"));
            queryResult = null;
            await loadOverview();
            if (hasActiveServerFilters(subTab)) await runQuery();
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  function openAliasModal(defaultFromId = "") {
    openModal({
      title: t("aliasModal.title"),
      bodyHtml:
        '<form class="modal-form" data-alias-form="1">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("aliasModal.fromId")) + "</span>" +
            '<input class="field-input" type="text" name="fromId" required value="' + escapeHtml(defaultFromId) + '">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("aliasModal.toId")) + "</span>" +
            '<input class="field-input" type="text" name="toId" required>' +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("aliasModal.submit")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-alias-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          try {
            await apiFetch("/api/kb/aliases", {
              method: "POST",
              body: JSON.stringify({
                fromId: String(form.elements.fromId?.value || "").trim(),
                toId: String(form.elements.toId?.value || "").trim()
              })
            });
            closeModal();
            showToast(t("aliasModal.saved"));
            queryResult = null;
            await loadOverview();
            if (hasActiveServerFilters(subTab)) await runQuery();
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  function renderMigrationBanner(migrationReview) {
    if (!migrationReview) return "";
    if (typeof migrationReview === "string") {
      return (
        '<div class="migration-banner">' +
          "<strong>" + escapeHtml(tr("memory.migrationTitle", "CRSI Migration Check", "CRSI 跨端迁移检查")) + "</strong>" +
          '<pre class="compact-pre">' + escapeHtml(migrationReview) + "</pre>" +
        "</div>"
      );
    }
    const targetLabel = [migrationReview.targetHarness, migrationReview.targetModel].filter(Boolean).join(" · ");
    const summary = migrationReview.summary || {};
    const items = Array.isArray(migrationReview.items) ? migrationReview.items : [];
    const summaryChips = [
      { key: "reuse", label: tr("memory.migration.reuse", "Reuse", "直接复用"), cls: "is-good" },
      { key: "verify", label: tr("memory.migration.verify", "Verify", "需验证"), cls: "is-warn" },
      { key: "recalibrate", label: tr("memory.migration.recalibrate", "Recalibrate", "重标定"), cls: "is-info" },
      { key: "extend", label: tr("memory.migration.extend", "Extend", "需扩展"), cls: "is-info" },
      { key: "skip", label: tr("memory.migration.skip", "Skip", "跳过"), cls: "is-muted" }
    ]
      .filter((item) => Number(summary[item.key] || 0) > 0)
      .map((item) => '<span class="status-badge ' + item.cls + '">' + escapeHtml(item.label + ": " + summary[item.key]) + "</span>")
      .join("");

    const actionBadgeCls = (action) => {
      if (action === "reuse") return "is-good";
      if (action === "verify") return "is-warn";
      if (action === "skip") return "is-muted";
      return "is-info";
    };

    const itemsHtml = items.length
      ? '<details class="memory-attempts-details" style="margin-top:8px" open><summary>' +
          escapeHtml(tr("memory.migrationItems", "{count} entry recommendation(s)", "共 {count} 条迁移建议", { count: items.length })) +
        "</summary>" +
          '<div class="memory-attempts-list">' +
            items.slice(0, 20).map((it) => (
              '<div class="attempt-row">' +
                '<div class="attempt-row-top">' +
                  '<span class="status-badge ' + actionBadgeCls(it.action) + '">' + escapeHtml(it.action || "verify") + "</span>" +
                  "<code>" + escapeHtml(it.entryId || "") + "</code>" +
                  (it.transferMode ? '<span class="chip">' + escapeHtml(it.transferMode) + "</span>" : "") +
                "</div>" +
                (Array.isArray(it.reasons) && it.reasons.length
                  ? '<div class="attempt-text">' + escapeHtml(it.reasons.join(" ")) + "</div>"
                  : "") +
              "</div>"
            )).join("") +
          "</div>" +
        "</details>"
      : "";

    return (
      '<div class="migration-banner">' +
        '<div class="attempt-row-top" style="justify-content:space-between">' +
          "<strong>" + escapeHtml(tr("memory.migrationTitle", "CRSI Migration Check", "CRSI 跨端迁移检查") + (targetLabel ? " · " + targetLabel : "")) + "</strong>" +
          '<div class="entity-meta">' + summaryChips + "</div>" +
        "</div>" +
        itemsHtml +
      "</div>"
    );
  }

  function renderAttemptRow(att, entryId) {
    const attId = att.attemptId || att.id || "";
    const status = att.status || att.observedStatus || att.observed?.status || "unmeasured";
    const installState = String(att.install_state || att.installState || "active").toLowerCase();
    const supersededBy = String(att.superseded_by || att.supersededBy || "").trim();
    const isSuperseded = Boolean(supersededBy || installState === "superseded" || installState === "reverted");
    const dateStr = att.provenance?.date || att.date || "";
    const harnessStr = att.harness || (Array.isArray(att.provenance?.harness) ? att.provenance.harness.join(", ") : "");
    const modelStr = att.model && att.model !== "unspecified"
      ? att.model
      : (att.provenance?.model && att.provenance.model !== "unspecified" ? att.provenance.model : "");
    const predicted = String(att.predicted || "").trim();
    const rationale = String(att.rationale || "").trim();
    const observedSummary = String(att.summary || att.observedSummary || att.observed?.summary || "").trim();
    const evidence = String(att.observed?.evidence || att.evidence || "").trim();
    const files = Array.isArray(att.files) ? att.files.filter(Boolean) : [];
    const fixedTargets = Array.isArray(att.observed?.fixed_targets || att.fixed_targets)
      ? (att.observed?.fixed_targets || att.fixed_targets).filter(Boolean)
      : [];
    const missedTargets = Array.isArray(att.observed?.missed_targets || att.missed_targets)
      ? (att.observed?.missed_targets || att.missed_targets).filter(Boolean)
      : [];

    const statusCls =
      status === "confirmed" || status === "resolved"
        ? "is-good"
        : status === "regressed" || status === "failed"
          ? "is-error"
          : status === "partial" || status === "paper-only"
            ? "is-info"
            : "is-warn";

    return (
      '<div class="attempt-row' + (isSuperseded ? " is-superseded" : "") + '"' +
        (isSuperseded ? ' style="opacity:0.68;border-style:dashed"' : "") +
      ">" +
        '<div class="attempt-row-top">' +
          "<code>" + escapeHtml(attId) + "</code>" +
          '<span class="status-badge ' + statusCls + '">' + escapeHtml(status) + "</span>" +
          (harnessStr || modelStr
            ? '<span class="pill">' + escapeHtml([harnessStr, modelStr].filter(Boolean).join(" · ")) + "</span>"
            : "") +
          (att.action ? '<span class="chip">' + escapeHtml(att.action) + "</span>" : "") +
          (dateStr ? '<span class="meta-muted">' + escapeHtml(dateStr) + "</span>" : "") +
          (supersededBy
            ? '<span class="status-badge is-muted">' + escapeHtml(tr("memory.supersededBy", "Superseded by {id}", "已被 {id} 替代", { id: supersededBy })) + "</span>"
            : (isSuperseded ? '<span class="status-badge is-muted">' + escapeHtml(installState) + "</span>" : "")) +
          (attId
            ? '<button type="button" class="btn btn-ghost btn-xs" data-verify-attempt="' + escapeHtml(attId) + '" data-verify-entry="' + escapeHtml(entryId) + '">' + escapeHtml(t("memory.verifyAttempt")) + "</button>"
            : "") +
        "</div>" +
        (rationale
          ? '<div class="attempt-text"><strong>' + escapeHtml(tr("memory.attempt.rationale", "Rationale", "原因")) + "</strong> · " + escapeHtml(rationale) + "</div>"
          : "") +
        (predicted && predicted !== rationale
          ? '<div class="attempt-text"><strong>' + escapeHtml(tr("memory.attempt.predicted", "Predicted", "预期")) + "</strong> · " + escapeHtml(predicted) + "</div>"
          : "") +
        (observedSummary
          ? '<div class="attempt-text"><strong>' + escapeHtml(tr("memory.attempt.observed", "Observed", "实测")) + "</strong> · " + escapeHtml(observedSummary) + "</div>"
          : "") +
        (evidence
          ? '<div class="attempt-text"><strong>' + escapeHtml(tr("memory.attempt.evidence", "Evidence", "证据")) + '</strong> · <code class="chip-mono">' + escapeHtml(evidence) + "</code></div>"
          : "") +
        (files.length
          ? '<div class="entity-meta" style="margin-top:6px">' +
              '<span class="meta-muted">' + escapeHtml(tr("memory.attempt.files", "Files", "涉及文件")) + "</span>" +
              files.map((f) => '<span class="chip chip-mono">' + escapeHtml(shortenHomePath(f)) + "</span>").join("") +
            "</div>"
          : "") +
        (fixedTargets.length || missedTargets.length
          ? '<div class="entity-meta" style="margin-top:6px">' +
              fixedTargets.map((ft) => '<span class="status-badge is-good">✓ ' + escapeHtml(ft) + "</span>").join("") +
              missedTargets.map((mt) => '<span class="status-badge is-warn">! ' + escapeHtml(mt) + "</span>").join("") +
            "</div>"
          : "") +
      "</div>"
    );
  }

  function renderEntriesList(kindFilter) {
    const useQuery = Boolean(queryResult && !(kindFilter === "guardrail" && queryResultStateScoped));
    const rawEntries = useQuery ? (queryResult.results || []) : (overview?.entries || []);
    const qLower = !useQuery ? filters.q.trim().toLowerCase() : "";

    const list = rawEntries.filter((entry) => {
      if (!entry) return false;
      const k = String(entry.entry_kind || entry.kind || "problem").toLowerCase();
      if (kindFilter === "guardrail" && k !== "guardrail") return false;
      if (kindFilter === "problem" && k === "guardrail") return false;

      if (kindFilter === "problem") {
        const resState = getEntryResolutionState(entry);
        if (filters.stateFilter !== "all" && resState !== filters.stateFilter) return false;
        if (filters.unresolvedOnly && (!entry.unresolved && resState === "resolved")) return false;
      }

      if (!useQuery) {
        if (filters.domain && String(entry.domain || "").toLowerCase() !== filters.domain.toLowerCase()) return false;
        if (qLower) {
          const blob = [
            entry.id,
            entry.title,
            entry.problem,
            entry.domain,
            entry.summary,
            entry.latestSummary,
            ...(Array.isArray(entry.aliasesList) ? entry.aliasesList : [])
          ].filter(Boolean).join(" ").toLowerCase();
          if (!blob.includes(qLower)) return false;
        }
      }
      return true;
    });

    const stats = overview?.stats || {};
    const domains = [...new Set((overview?.entries || []).map((e) => e.domain).filter(Boolean))].sort();
    const adapterHarnesses = (typeof getAdapters === "function" ? getAdapters() : []).map((a) => a.id);
    const coverageHarnesses = Object.keys(stats.harnessCoverage || {});
    const harnesses = [...new Set([...adapterHarnesses, ...coverageHarnesses])].filter(Boolean).sort();

    let statePillsHtml = "";
    if (kindFilter === "problem") {
      const problemCount = stats.problemCount ?? stats.problems ?? 0;
      const actionNeededCount = stats.actionNeededCount ?? 0;
      const observingCount = stats.observingCount ?? 0;
      const resolvedCount = stats.resolvedCount ?? 0;
      const stateOptions = [
        { id: "all", label: tr("memory.state.all", "All", "全部"), count: problemCount },
        { id: "action_needed", label: tr("memory.state.actionNeeded", "Action Needed", "待处理"), count: actionNeededCount },
        { id: "observing", label: tr("memory.state.observing", "Observing", "观察中"), count: observingCount },
        { id: "resolved", label: tr("memory.state.resolved", "Resolved", "已解决"), count: resolvedCount }
      ];
      statePillsHtml =
        '<div class="models-harness-pills" style="margin-bottom:10px" role="group" aria-label="' + escapeHtml(tr("memory.stateFilterLabel", "Resolution state filter", "按解决状态筛选")) + '">' +
          stateOptions
            .map((opt) => {
              const active = filters.stateFilter === opt.id;
              return (
                '<button type="button" class="filter-pill' + (active ? " is-active" : "") + '" data-mem-state-filter="' + opt.id + '" aria-pressed="' + (active ? "true" : "false") + '">' +
                  escapeHtml(opt.label + " (" + opt.count + ")") +
                "</button>"
              );
            })
            .join("") +
        "</div>";
    }

    const filterBar =
      statePillsHtml +
      '<form class="memory-filter-bar" data-mem-filter-form="1">' +
        '<input class="field-input" type="search" name="q" data-mem-search-input="1" autocomplete="off" value="' + escapeHtml(filters.q) + '" placeholder="' + escapeHtml(t("memory.searchPlaceholder")) + '">' +
        '<select class="field-select" name="domain">' +
          '<option value="">' + escapeHtml(t("memory.filterDomain")) + "</option>" +
          domains.map((d) => '<option value="' + escapeHtml(d) + '"' + (filters.domain === d ? " selected" : "") + ">" + escapeHtml(d) + "</option>").join("") +
        "</select>" +
        '<select class="field-select" name="harness">' +
          '<option value="">' + escapeHtml(t("memory.filterHarness")) + "</option>" +
          harnesses.map((h) => '<option value="' + escapeHtml(h) + '"' + (filters.harness === h ? " selected" : "") + ">" + escapeHtml(h) + "</option>").join("") +
        "</select>" +
        (kindFilter === "problem"
          ? '<label class="checkbox-pill"><input type="checkbox" name="unresolvedOnly"' + (filters.unresolvedOnly ? " checked" : "") + "><span>" + escapeHtml(t("memory.unresolvedOnly")) + "</span></label>"
          : "") +
        '<input class="field-input field-compact" type="text" name="forHarness" value="' + escapeHtml(filters.forHarness) + '" placeholder="' + escapeHtml(t("memory.migrationHarness")) + '">' +
        '<input class="field-input field-compact" type="text" name="forModel" value="' + escapeHtml(filters.forModel) + '" placeholder="' + escapeHtml(t("memory.migrationModel")) + '">' +
        '<button type="submit" class="btn btn-primary btn-sm"' + (querying ? ' aria-busy="true"' : "") + ">" + escapeHtml(t("memory.runQuery")) + "</button>" +
      "</form>";

    const migrationBox = renderMigrationBanner(queryResult?.migrationReview);

    const currentSnapshotHtml =
      kindFilter === "guardrail" && overview?.currentMd
        ? '<details class="doc-viewer-card" style="margin-top:14px" open>' +
            '<summary style="cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:700">' +
              "<span>" + escapeHtml(tr("memory.currentSnapshotTitle", "CURRENT.md Live Snapshot", "CURRENT.md 实时快照")) + "</span>" +
              '<button type="button" class="btn btn-ghost btn-xs" data-open-doc-current="1">' + escapeHtml(tr("memory.openInDocs", "Open in Docs", "在文档页查看")) + "</button>" +
            "</summary>" +
            '<div class="doc-viewer-inline">' + renderMarkdown(overview.currentMd) + "</div>" +
          "</details>"
        : "";

    if (!list.length) {
      return filterBar + migrationBox + '<div class="panel-empty">' + escapeHtml(t("memory.emptyEntries")) + "</div>" + currentSnapshotHtml;
    }

    const cards = list
      .map((entry) => {
        const id = entry.id || entry.entryId || "";
        const isGuardrail = String(entry.entry_kind || entry.kind || "").toLowerCase() === "guardrail";
        const resState = getEntryResolutionState(entry);
        const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
        const latestAttempt = attempts[attempts.length - 1] || null;
        const verifiedHarnesses = Array.isArray(entry.verifiedHarnesses)
          ? entry.verifiedHarnesses
          : extractHarnessList(entry.verifiedOn || entry.verified_on);
        const partialHarnesses = Array.isArray(entry.partialHarnesses) ? entry.partialHarnesses : [];
        const regressedHarnesses = Array.isArray(entry.regressedHarnesses) ? entry.regressedHarnesses : [];
        const aliasesList = Array.isArray(entry.aliasesList) ? entry.aliasesList : [];
        const unresolvedTargets = Array.isArray(entry.unresolvedTargets) ? entry.unresolvedTargets : [];
        const transferMode = String(entry.transfer_mode || entry.transferMode || "").trim();
        const scope = String(entry.scope || "").trim();

        let statusBadgeHtml = "";
        if (isGuardrail) {
          const gb = resolveGuardrailBadge(entry);
          statusBadgeHtml = '<span class="status-badge ' + gb.cls + '" data-guardrail-variant="' + escapeHtml(gb.variant) + '">' + escapeHtml(gb.label) + "</span>";
        } else {
          const stCls =
            resState === "resolved"
              ? "is-good"
              : resState === "observing"
                ? "is-info"
                : entry.latestStatus === "regressed"
                  ? "is-error"
                  : "is-warn";
          statusBadgeHtml = '<span class="status-badge ' + stCls + '">' + escapeHtml(formatStateLabel(resState)) + "</span>";
        }

        const unresolvedStripHtml = unresolvedTargets.length
          ? '<div class="skill-notice is-warn" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px">' +
              "<strong>" + escapeHtml(tr("memory.pendingTargets", "Pending targets", "待验证目标")) + "</strong>" +
              unresolvedTargets.map((tgt) => '<span class="chip chip-mono">' + escapeHtml(tgt) + "</span>").join("") +
            "</div>"
          : "";

        return (
          '<article class="memory-entry-card">' +
            '<div class="entity-card-head">' +
              "<div>" +
                '<div class="memory-entry-id">' + escapeHtml(id) + "</div>" +
                "<h4>" + escapeHtml(entry.title || entry.problem || id) + "</h4>" +
              "</div>" +
              statusBadgeHtml +
            "</div>" +
            '<div class="entity-meta">' +
              (entry.domain ? '<span class="chip">' + escapeHtml(entry.domain) + "</span>" : "") +
              (scope ? '<span class="chip">' + escapeHtml(tr("memory.scopeChip", "scope: {scope}", "范围：{scope}", { scope })) + "</span>" : "") +
              (transferMode ? '<span class="chip">' + escapeHtml(tr("memory.transferChip", "transfer: {mode}", "迁移：{mode}", { mode: transferMode })) + "</span>" : "") +
              '<span class="chip">' + escapeHtml(t("memory.attemptsCount", { count: attempts.length })) + "</span>" +
              (verifiedHarnesses.length
                ? '<span class="chip chip-good">' + escapeHtml(t("memory.verifiedOn") + ": " + verifiedHarnesses.join(", ")) + "</span>"
                : "") +
              (partialHarnesses.length
                ? '<span class="status-badge is-info">' + escapeHtml(tr("memory.partialOn", "Partial: {list}", "部分验证：{list}", { list: partialHarnesses.join(", ") })) + "</span>"
                : "") +
              (regressedHarnesses.length
                ? '<span class="status-badge is-error">' + escapeHtml(tr("memory.regressedOn", "Regressed: {list}", "已回退：{list}", { list: regressedHarnesses.join(", ") })) + "</span>"
                : "") +
              (aliasesList.length
                ? '<span class="chip chip-mono">' + escapeHtml(tr("memory.aliasesList", "Aliases: {list}", "别名：{list}", { list: aliasesList.join(", ") })) + "</span>"
                : "") +
            "</div>" +
            unresolvedStripHtml +
            (entry.summary || entry.latestSummary || latestAttempt?.observedSummary || latestAttempt?.summary
              ? '<p class="entity-desc">' + escapeHtml(entry.summary || entry.latestSummary || latestAttempt?.observedSummary || latestAttempt?.summary) + "</p>"
              : "") +
            (attempts.length
              ? '<details class="memory-attempts-details"><summary>' + escapeHtml(t("memory.attemptsCount", { count: attempts.length })) + "</summary>" +
                  '<div class="memory-attempts-list">' +
                    attempts.map((att) => renderAttemptRow(att, id)).join("") +
                  "</div>" +
                "</details>"
              : "") +
            '<div class="entity-actions">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-add-attempt-for="' + escapeHtml(id) + '" data-add-attempt-title="' + escapeHtml(entry.title || entry.problem || "") + '" data-add-attempt-domain="' + escapeHtml(entry.domain || "") + '" data-add-attempt-kind="' + escapeHtml(entry.entry_kind || entry.kind || "problem") + '">' +
                escapeHtml(t("memory.addAttempt")) +
              "</button>" +
              '<button type="button" class="btn btn-ghost btn-sm" data-add-alias-for="' + escapeHtml(id) + '">' +
                escapeHtml(t("memory.addAlias")) +
              "</button>" +
            "</div>" +
          "</article>"
        );
      })
      .join("");

    return filterBar + migrationBox + '<div class="memory-entries-grid">' + cards + "</div>" + currentSnapshotHtml;
  }

  function renderDocsTab() {
    const availableDocs = overview?.docs && typeof overview.docs === "object"
      ? [...new Set([...DOC_NAMES, ...Object.keys(overview.docs)])]
      : DOC_NAMES;

    const pills = availableDocs
      .map((name) => (
        '<button type="button" class="chip-btn' + (activeDocName === name ? " is-active" : "") + '" data-mem-doc="' + escapeHtml(name) + '">' +
          escapeHtml(name) +
        "</button>"
      ))
      .join("");

    const body = activeDocContent
      ? '<div class="doc-viewer-card">' + renderMarkdown(activeDocContent) + "</div>"
      : '<div class="panel-empty">' + escapeHtml(t("memory.docsEmpty")) + "</div>";

    return '<div class="doc-pill-bar">' + pills + "</div>" + body;
  }

  function renderNativeExcerptBlock(label, content, updatedAt = "") {
    if (!content) return "";
    const meta = updatedAt ? (" · " + formatDateTime(updatedAt, getLang())) : "";
    return (
      '<details class="memory-attempts-details"><summary>' +
        escapeHtml(label + " (" + content.length + " chars)" + meta) +
      "</summary>" +
        '<div class="doc-viewer-inline">' + renderMarkdown(content) + "</div>" +
      "</details>"
    );
  }

  function renderNativeTab() {
    const detailed = overview?.nativeDetailed;
    const flatItems = Array.isArray(overview?.nativeMemories) ? overview.nativeMemories : [];

    if (!detailed) {
      if (!flatItems.length) {
        return '<div class="panel-empty">' + escapeHtml(t("memory.nativeEmpty")) + "</div>";
      }
      return (
        '<div class="memory-entries-grid">' +
        flatItems
          .map((item) => (
            '<article class="memory-entry-card">' +
              '<div class="entity-card-head">' +
                "<div>" +
                  "<h4>" + escapeHtml(item.label || item.name || shortenHomePath(item.path)) + "</h4>" +
                  '<div class="entity-sub">' + escapeHtml(shortenHomePath(item.path || "")) + "</div>" +
                "</div>" +
                (item.harness ? '<span class="pill">' + escapeHtml(item.harness) + "</span>" : "") +
              "</div>" +
              (item.preview || item.content
                ? '<details class="memory-attempts-details"><summary>' + escapeHtml((item.bytes || item.size || (item.content || "").length) + " chars") + "</summary>" +
                    '<div class="doc-viewer-inline">' + renderMarkdown(item.content || item.preview) + "</div>" +
                  "</details>"
                : "") +
            "</article>"
          ))
          .join("") +
        "</div>"
      );
    }

    const sections = [];
    const wsList = Array.isArray(detailed.workspaceInstructions) ? detailed.workspaceInstructions : [];
    const detected = Array.isArray(detailed.detectedHarnesses) ? detailed.detectedHarnesses : [];

    if (detected.length || detailed.scannedAt) {
      sections.push(
        '<div class="skills-roots-strip" style="margin-bottom:12px">' +
          '<span class="meta-muted">' + escapeHtml(tr("memory.nativeDetected", "Detected local harnesses", "已检测到的本机引擎")) + "</span>" +
          (detected.length
            ? detected.map((h) => '<span class="pill pill-accent">' + escapeHtml(formatHarnessLabel(h)) + "</span>").join("")
            : '<span class="chip">' + escapeHtml(tr("memory.none", "None", "无")) + "</span>") +
          (detailed.scannedAt ? '<span class="meta-muted">' + escapeHtml(formatDateTime(detailed.scannedAt, getLang())) + "</span>" : "") +
        "</div>"
      );
    }

    if (wsList.length) {
      sections.push(
        '<section class="page-section" style="margin-bottom:16px">' +
          '<div class="section-head"><div class="section-head-left">' +
            "<h3>" + escapeHtml(tr("memory.native.workspaceSection", "Workspace Instruction Files", "工作区指令文件")) + "</h3>" +
            '<span class="section-count">' + escapeHtml(wsList.length) + "</span>" +
          "</div></div>" +
          '<div class="memory-entries-grid">' +
            wsList.map((ws) => (
              '<article class="memory-entry-card">' +
                '<div class="entity-card-head">' +
                  "<div>" +
                    "<h4>" + escapeHtml((ws.workspaceName ? ws.workspaceName + " · " : "") + (ws.relativePath || "")) + "</h4>" +
                    '<div class="entity-sub">' + escapeHtml(shortenHomePath(ws.path || "")) + "</div>" +
                  "</div>" +
                  (ws.harness ? '<span class="pill">' + escapeHtml(formatHarnessLabel(ws.harness)) + "</span>" : "") +
                "</div>" +
                renderNativeExcerptBlock(ws.relativePath || "Instructions", ws.excerpt || "", ws.updatedAt) +
              "</article>"
            )).join("") +
          "</div>" +
        "</section>"
      );
    }

    const harnessCards = [];

    const codex = detailed.codex;
    if (codex && codex.detected) {
      const notes = Array.isArray(codex.notes) ? codex.notes : [];
      harnessCards.push(
        '<article class="memory-entry-card">' +
          '<div class="entity-card-head">' +
            "<div>" +
              "<h4>Codex</h4>" +
              (codex.instructionsPath ? '<div class="entity-sub">' + escapeHtml(shortenHomePath(codex.instructionsPath)) + "</div>" : "") +
            "</div>" +
            '<span class="pill pill-accent">codex</span>' +
          "</div>" +
          '<div class="entity-meta">' +
            '<span class="chip">' + escapeHtml(tr("memory.native.v2Rollouts", "v2 rollouts: {count}", "v2 摘要：{count}", { count: codex.v2RolloutCount || 0 })) + "</span>" +
            '<span class="chip">' + escapeHtml(tr("memory.native.v1Rollouts", "v1 rollouts: {count}", "v1 摘要：{count}", { count: codex.v1RolloutCount || 0 })) + "</span>" +
            '<span class="chip">' + escapeHtml(tr("memory.native.notesCount", "ad-hoc notes: {count}", "自定义笔记：{count}", { count: codex.notesCount || notes.length })) + "</span>" +
          "</div>" +
          renderNativeExcerptBlock("AGENTS.md", codex.instructions, codex.instructionsUpdatedAt) +
          renderNativeExcerptBlock("memories_v2/memory_summary.md", codex.v2SummaryExcerpt, codex.v2UpdatedAt) +
          renderNativeExcerptBlock("memories/memory_summary.md", codex.v1SummaryExcerpt, codex.v1UpdatedAt) +
          (notes.length
            ? '<details class="memory-attempts-details"><summary>' +
                escapeHtml(tr("memory.native.codexNotes", "Ad-hoc Notes ({count})", "自定义记忆笔记（{count}）", { count: notes.length })) +
              "</summary>" +
                '<div class="memory-attempts-list">' +
                  notes.map((n) => (
                    '<div class="attempt-row">' +
                      '<div class="attempt-row-top">' +
                        "<code>" + escapeHtml(n.name || "") + "</code>" +
                        (n.updatedAt ? '<span class="meta-muted">' + escapeHtml(formatDateTime(n.updatedAt, getLang())) + "</span>" : "") +
                      "</div>" +
                      (n.excerpt ? '<div class="doc-viewer-inline">' + renderMarkdown(n.excerpt) + "</div>" : "") +
                    "</div>"
                  )).join("") +
                "</div>" +
              "</details>"
            : "") +
        "</article>"
      );
    }

    const openclaw = detailed.openclaw;
    if (openclaw && openclaw.detected) {
      const agentMemories = Array.isArray(openclaw.agentMemories) ? openclaw.agentMemories : [];
      harnessCards.push(
        '<article class="memory-entry-card">' +
          '<div class="entity-card-head">' +
            "<div>" +
              "<h4>OpenClaw</h4>" +
              (openclaw.workspaceMemoryPath ? '<div class="entity-sub">' + escapeHtml(shortenHomePath(openclaw.workspaceMemoryPath)) + "</div>" : "") +
            "</div>" +
            '<span class="pill pill-accent">openclaw</span>' +
          "</div>" +
          '<div class="entity-meta">' +
            '<span class="chip">' + escapeHtml(tr("memory.native.agentMemories", "Agent memories: {count}", "子代理记忆：{count}", { count: openclaw.agentMemoryCount || agentMemories.length })) + "</span>" +
          "</div>" +
          renderNativeExcerptBlock("workspace/MEMORY.md", openclaw.workspaceMemoryExcerpt, openclaw.workspaceMemoryUpdatedAt) +
          (agentMemories.length
            ? '<details class="memory-attempts-details"><summary>' +
                escapeHtml(tr("memory.native.openclawAgents", "Agent Memories ({count})", "各 Agent MEMORY.md（{count}）", { count: agentMemories.length })) +
              "</summary>" +
                '<div class="memory-attempts-list">' +
                  agentMemories.map((am) => (
                    '<div class="attempt-row">' +
                      '<div class="attempt-row-top">' +
                        '<span class="pill">' + escapeHtml(am.agent || "") + "</span>" +
                        '<code class="chip-mono">' + escapeHtml(shortenHomePath(am.path || "")) + "</code>" +
                        (am.updatedAt ? '<span class="meta-muted">' + escapeHtml(formatDateTime(am.updatedAt, getLang())) + "</span>" : "") +
                      "</div>" +
                      (am.excerpt ? '<div class="doc-viewer-inline">' + renderMarkdown(am.excerpt) + "</div>" : "") +
                    "</div>"
                  )).join("") +
                "</div>" +
              "</details>"
            : "") +
        "</article>"
      );
    }

    const copilot = detailed.copilot;
    if (copilot && copilot.detected) {
      const checkpoints = Array.isArray(copilot.recentCheckpoints) ? copilot.recentCheckpoints : [];
      harnessCards.push(
        '<article class="memory-entry-card">' +
          '<div class="entity-card-head">' +
            "<div>" +
              "<h4>Copilot</h4>" +
              (copilot.instructionsPath ? '<div class="entity-sub">' + escapeHtml(shortenHomePath(copilot.instructionsPath)) + "</div>" : "") +
            "</div>" +
            '<span class="pill pill-accent">copilot</span>' +
          "</div>" +
          '<div class="entity-meta">' +
            '<span class="chip">' + escapeHtml(tr("memory.native.sessions", "Sessions: {count}", "会话：{count}", { count: copilot.sessionCount || 0 })) + "</span>" +
            '<span class="chip">' + escapeHtml(tr("memory.native.checkpoints", "Recent checkpoints: {count}", "最近检查点：{count}", { count: copilot.checkpointCount || checkpoints.length })) + "</span>" +
          "</div>" +
          renderNativeExcerptBlock("copilot-instructions.md", copilot.instructions, copilot.instructionsUpdatedAt) +
          renderNativeExcerptBlock("tool-pitfalls.md", copilot.toolPitfalls) +
          (checkpoints.length
            ? '<details class="memory-attempts-details"><summary>' +
                escapeHtml(tr("memory.native.copilotCheckpoints", "Recent Checkpoints ({count})", "最近检查点（{count}）", { count: checkpoints.length })) +
              "</summary>" +
                '<div class="memory-attempts-list">' +
                  checkpoints.map((cp) => (
                    '<div class="attempt-row">' +
                      '<div class="attempt-row-top">' +
                        "<code>#" + escapeHtml(cp.id) + "</code>" +
                        "<strong>" + escapeHtml(cp.title || tr("memory.native.untitledCheckpoint", "Checkpoint", "检查点")) + "</strong>" +
                        (cp.createdAt ? '<span class="meta-muted">' + escapeHtml(formatDateTime(cp.createdAt, getLang())) + "</span>" : "") +
                      "</div>" +
                      (cp.summary ? '<div class="attempt-text">' + escapeHtml(cp.summary) + "</div>" : "") +
                    "</div>"
                  )).join("") +
                "</div>" +
              "</details>"
            : "") +
        "</article>"
      );
    }

    const gemini = detailed.gemini;
    if (gemini && gemini.detected) {
      const convs = Array.isArray(gemini.recentConversations) ? gemini.recentConversations : [];
      harnessCards.push(
        '<article class="memory-entry-card">' +
          '<div class="entity-card-head">' +
            "<div>" +
              "<h4>Gemini / Antigravity</h4>" +
              (gemini.instructionsPath ? '<div class="entity-sub">' + escapeHtml(shortenHomePath(gemini.instructionsPath)) + "</div>" : "") +
            "</div>" +
            '<span class="pill pill-accent">gemini</span>' +
          "</div>" +
          '<div class="entity-meta">' +
            '<span class="chip">' + escapeHtml(tr("memory.native.conversations", "Conversations: {count}", "对话数：{count}", { count: gemini.conversationCount || convs.length })) + "</span>" +
          "</div>" +
          renderNativeExcerptBlock("GEMINI.md", gemini.instructions, gemini.instructionsUpdatedAt) +
          (convs.length
            ? '<details class="memory-attempts-details"><summary>' +
                escapeHtml(tr("memory.native.geminiConversations", "Recent Conversations ({count})", "最近对话摘要（{count}）", { count: convs.length })) +
              "</summary>" +
                '<div class="memory-attempts-list">' +
                  convs.map((cv) => (
                    '<div class="attempt-row">' +
                      '<div class="attempt-row-top">' +
                        "<strong>" + escapeHtml(cv.title || cv.id || "") + "</strong>" +
                        (cv.status ? '<span class="chip">' + escapeHtml(cv.status) + "</span>" : "") +
                        (cv.updatedAt ? '<span class="meta-muted">' + escapeHtml(formatDateTime(cv.updatedAt, getLang())) + "</span>" : "") +
                      "</div>" +
                    "</div>"
                  )).join("") +
                "</div>" +
              "</details>"
            : "") +
        "</article>"
      );
    }

    const claude = detailed.claude_code;
    if (claude && claude.detected) {
      harnessCards.push(
        '<article class="memory-entry-card">' +
          '<div class="entity-card-head">' +
            "<div>" +
              "<h4>Claude Code</h4>" +
              (claude.instructionsPath ? '<div class="entity-sub">' + escapeHtml(shortenHomePath(claude.instructionsPath)) + "</div>" : "") +
            "</div>" +
            '<span class="pill pill-accent">claude-code</span>' +
          "</div>" +
          '<div class="entity-meta">' +
            '<span class="chip">' + escapeHtml(tr("memory.native.sessionFiles", "Session files: {count}", "会话记录文件：{count}", { count: claude.sessionFileCount || 0 })) + "</span>" +
          "</div>" +
          renderNativeExcerptBlock("CLAUDE.md", claude.instructions, claude.instructionsUpdatedAt) +
        "</article>"
      );
    }

    if (harnessCards.length) {
      sections.push(
        '<section class="page-section">' +
          '<div class="section-head"><div class="section-head-left">' +
            "<h3>" + escapeHtml(tr("memory.native.harnessSection", "Harness Native Memories", "各引擎原生记忆")) + "</h3>" +
            '<span class="section-count">' + escapeHtml(harnessCards.length) + "</span>" +
          "</div></div>" +
          '<div class="memory-entries-grid">' + harnessCards.join("") + "</div>" +
        "</section>"
      );
    }

    if (!wsList.length && !harnessCards.length) {
      return '<div class="panel-empty">' + escapeHtml(t("memory.nativeEmpty")) + "</div>";
    }
    return sections.join("");
  }

  function renderReflectionTab() {
    const reflState = overview?.reflectionState || overview?.nativeDetailed?.reflection || {};
    const presetButtons = REFLECTION_PRESETS.map((hrs) => {
      const active = Number(lookbackHours) === hrs;
      return (
        '<button type="button" class="filter-pill' + (active ? " is-active" : "") + '" data-reflection-preset="' + hrs + '" aria-pressed="' + (active ? "true" : "false") + '">' +
          escapeHtml(hrs + "h") +
        "</button>"
      );
    }).join("");

    const controls =
      '<div class="reflection-toolbar">' +
        '<div class="models-harness-pills" role="group" aria-label="' + escapeHtml(tr("memory.reflectionPresets", "Lookback presets", "回溯窗口预设")) + '">' +
          presetButtons +
        "</div>" +
        '<label class="inline-field">' +
          "<span>" + escapeHtml(t("memory.reflectionHours")) + "</span>" +
          '<input class="field-input field-narrow" type="number" min="1" max="720" value="' + escapeHtml(lookbackHours) + '" data-reflection-hours="1">' +
        "</label>" +
        '<label class="checkbox-pill">' +
          '<input type="checkbox" data-reflection-dry-run="1"' + (reflectionDryRun ? " checked" : "") + ">" +
          "<span>" + escapeHtml(tr("memory.reflectionDryRun", "Dry-run preview", "预演模式（不推进水位）")) + "</span>" +
        "</label>" +
        '<button type="button" class="btn btn-primary btn-sm" data-mem-scan="1"' + (busyScan ? " disabled" : "") + ">" +
          escapeHtml(busyScan ? t("memory.scanning") : t("memory.reflectionRun")) +
        "</button>" +
      "</div>";

    const watermarkBar =
      '<div class="skills-roots-strip" style="margin-bottom:12px">' +
        '<span class="chip">' +
          escapeHtml(
            tr("memory.reflectionWatermark", "Last scan watermark: {time}", "上次扫描水位：{time}", {
              time: reflState.lastRunAt
                ? formatDateTime(reflState.lastRunAt, getLang())
                : tr("memory.reflectionNever", "Never run", "尚未运行")
            })
          ) +
        "</span>" +
        (reflState.latestReportName
          ? '<span class="chip chip-mono">' + escapeHtml(tr("memory.reflectionLatestArchive", "Latest archive: {name}", "最新归档：{name}", { name: reflState.latestReportName })) + "</span>"
          : "") +
        (reflectionReport && lastReflectionWasDryRun
          ? '<span class="pill pill-accent">' + escapeHtml(tr("memory.reflectionDryRunBadge", "Dry-run preview · watermark unchanged", "预演预览 · 水位未推进")) + "</span>"
          : "") +
      "</div>";

    if (!reflectionReport) {
      if (reflState.latestReportMd) {
        return (
          controls +
          watermarkBar +
          '<div class="doc-viewer-card">' +
            '<div class="entity-group-label" style="margin-bottom:8px">' +
              escapeHtml(tr("memory.reflectionArchivedHeading", "Latest Archived Reflection Report ({name})", "最新历史反思报告（{name}）", { name: reflState.latestReportName || "archive" })) +
            "</div>" +
            renderMarkdown(reflState.latestReportMd) +
          "</div>"
        );
      }
      return controls + watermarkBar + '<div class="panel-empty">' + escapeHtml(t("memory.reflectionEmpty")) + "</div>";
    }

    const escalations = Array.isArray(reflectionReport.hard_gate_escalations) ? reflectionReport.hard_gate_escalations : [];
    const kbDrift = reflectionReport.kb_drift && typeof reflectionReport.kb_drift === "object" ? reflectionReport.kb_drift : null;
    const threadsCount = Array.isArray(reflectionReport.correction_threads) ? reflectionReport.correction_threads.length : 0;
    const promosCount = Array.isArray(reflectionReport.learning_promotions) ? reflectionReport.learning_promotions.length : 0;
    const unresolvedDrift = Array.isArray(kbDrift?.unresolved_entries) ? kbDrift.unresolved_entries.length : 0;
    const newlyDivergedCount = Array.isArray(kbDrift?.newly_diverged_skills) ? kbDrift.newly_diverged_skills.length : 0;
    const unlinkedCopiesCount = Array.isArray(kbDrift?.unlinked_copy_skills) ? kbDrift.unlinked_copy_skills.length : 0;
    const escLevel = String(reflectionReport.escalation_level || "none").toLowerCase();
    const escBadgeCls = escLevel === "high" ? "is-error" : (escLevel === "normal" ? "is-warn" : "is-good");

    const countersHtml =
      '<div class="kpi-grid" style="margin-bottom:12px">' +
        '<div class="kpi-card' + (escalations.length > 0 ? " is-warn" : "") + '">' +
          '<div class="kpi-value">' + escapeHtml(escalations.length) + "</div>" +
          '<div class="kpi-label">' + escapeHtml(tr("memory.reflection.escalations", "Hard-Gate Escalations", "硬门禁告警")) + ' <span class="status-badge ' + escBadgeCls + '">' + escapeHtml(escLevel) + "</span></div>" +
        "</div>" +
        '<div class="kpi-card">' +
          '<div class="kpi-value">' + escapeHtml(threadsCount) + "</div>" +
          '<div class="kpi-label">' + escapeHtml(tr("memory.reflection.frictionThreads", "Friction Threads", "摩擦纠错会话")) + "</div>" +
        "</div>" +
        '<div class="kpi-card">' +
          '<div class="kpi-value">' + escapeHtml(promosCount) + "</div>" +
          '<div class="kpi-label">' + escapeHtml(tr("memory.reflection.learnings", "Learning Promotions", "待晋升经验")) + "</div>" +
        "</div>" +
        '<div class="kpi-card' + (unresolvedDrift > 0 ? " is-warn" : "") + '">' +
          '<div class="kpi-value">' + escapeHtml(unresolvedDrift) + "</div>" +
          '<div class="kpi-label">' + escapeHtml(tr("memory.reflection.kbUnresolved", "KB Unresolved Drift", "未闭环知识条目")) + "</div>" +
        "</div>" +
        '<div class="kpi-card' + (newlyDivergedCount > 0 ? " is-warn" : "") + '">' +
          '<div class="kpi-value">' + escapeHtml(newlyDivergedCount) + "</div>" +
          '<div class="kpi-label">' + escapeHtml(tr("memory.reflection.newlyDiverged", "Newly Diverged Skills", "新增分叉技能")) + "</div>" +
        "</div>" +
        '<div class="kpi-card">' +
          '<div class="kpi-value">' + escapeHtml(unlinkedCopiesCount) + "</div>" +
          '<div class="kpi-label">' + escapeHtml(tr("memory.reflection.unlinkedCopies", "Unlinked Copies", "未软链副本")) + "</div>" +
        "</div>" +
      "</div>";

    const escalationsHtml = escalations.length
      ? '<div class="skill-notice is-warn" style="margin-bottom:12px">' +
          '<div class="entity-group-label" style="margin-bottom:6px">' + escapeHtml(tr("memory.reflection.escalationsHeading", "Hard-Gate Escalations", "硬门禁升级提醒")) + "</div>" +
          '<div class="memory-attempts-list">' +
            escalations.map((g) => (
              '<div class="attempt-row">' +
                '<div class="attempt-row-top">' +
                  '<span class="status-badge ' + (g.severity === "high" ? "is-error" : "is-warn") + '">' + escapeHtml(g.severity || "normal") + "</span>" +
                  "<code>" + escapeHtml(g.gate_id || g.kind || "") + "</code>" +
                  (g.domain ? '<span class="chip">' + escapeHtml(g.domain) + "</span>" : "") +
                "</div>" +
                (g.reason ? '<div class="attempt-text">' + escapeHtml(g.reason) + "</div>" : "") +
                (Array.isArray(g.targets) && g.targets.length
                  ? '<div class="entity-meta" style="margin-top:4px">' + g.targets.map((tg) => '<span class="chip chip-mono">' + escapeHtml(tg) + "</span>").join("") + "</div>"
                  : "") +
              "</div>"
            )).join("") +
          "</div>" +
        "</div>"
      : "";

    const candidates = Array.isArray(reflectionReport.candidates || reflectionReport.findings || reflectionReport.items)
      ? (reflectionReport.candidates || reflectionReport.findings || reflectionReport.items)
      : [];

    const summaryText = reflectionReport.summary_md || reflectionReport.summary || reflectionReport.markdown || "";
    const cardsHtml = candidates.length
      ? '<div class="memory-entries-grid">' +
          candidates
            .map((c, idx) => (
              '<article class="memory-entry-card">' +
                '<div class="entity-card-head">' +
                  "<h4>" + escapeHtml(c.title || c.pattern || c.id || ("Finding #" + (idx + 1))) + "</h4>" +
                  (c.severity || c.count ? '<span class="pill">' + escapeHtml([c.severity, c.count ? ("×" + c.count) : ""].filter(Boolean).join(" · ")) + "</span>" : "") +
                "</div>" +
                (c.domain || c.source
                  ? '<div class="entity-meta">' +
                      (c.domain ? '<span class="chip">' + escapeHtml(c.domain) + "</span>" : "") +
                      (c.source ? '<span class="chip">' + escapeHtml(c.source) + "</span>" : "") +
                    "</div>"
                  : "") +
                (c.summary || c.snippet ? '<p class="entity-desc">' + escapeHtml(c.summary || c.snippet) + "</p>" : "") +
                '<div class="entity-actions">' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-promote-idx="' + idx + '">' + escapeHtml(t("memory.promoteAttempt")) + "</button>" +
                "</div>" +
              "</article>"
            ))
            .join("") +
        "</div>" +
        (summaryText
          ? '<details class="doc-viewer-card" style="margin-top:12px"><summary style="cursor:pointer;font-weight:600">' +
              escapeHtml(tr("memory.reflectionFullReport", "Full Reflection Markdown Report", "完整反思报告 Markdown")) +
            "</summary><div class='doc-viewer-inline'>" + renderMarkdown(summaryText) + "</div></details>"
          : "")
      : (summaryText
          ? '<div class="doc-viewer-card">' + renderMarkdown(summaryText) + "</div>"
          : '<pre class="compact-pre">' + escapeHtml(JSON.stringify(reflectionReport, null, 2)) + "</pre>");

    return controls + watermarkBar + countersHtml + escalationsHtml + cardsHtml;
  }

  function renderHarnessCoverageStrip(stats) {
    const coverage = stats?.harnessCoverage;
    if (!coverage || typeof coverage !== "object") return "";
    const keys = Object.keys(coverage).sort();
    if (!keys.length) return "";

    return (
      '<div class="skills-roots-strip" style="margin-top:8px;margin-bottom:4px" aria-label="' + escapeHtml(tr("memory.harnessCoverage", "Per-harness verification coverage", "各引擎验证覆盖度")) + '">' +
        '<span class="meta-muted">' + escapeHtml(tr("memory.harnessCoverageShort", "Verification:", "跨端验证：")) + "</span>" +
        keys.map((h) => {
          const item = coverage[h] || {};
          const confirmed = Number(item.confirmed || 0);
          const partial = Number(item.partial || 0);
          const regressed = Number(item.regressed || 0);
          const total = Number(item.total || (confirmed + partial + regressed));
          const active = filters.harness === h;
          const countBits = [confirmed + "/" + total];
          if (partial > 0) countBits.push("~" + partial);
          if (regressed > 0) countBits.push("!" + regressed);
          const tooltip = tr(
            "memory.harnessCoverageTip",
            "{harness}: {confirmed} confirmed, {partial} partial, {regressed} regressed (click to filter)",
            "{harness}：{confirmed} 已确认、{partial} 部分验证、{regressed} 回退（点击筛选）",
            { harness: formatHarnessLabel(h), confirmed, partial, regressed }
          );
          return (
            '<button type="button" class="skills-root-chip' + (confirmed > 0 ? " is-exists" : "") + (active ? " is-active" : "") + '" data-mem-coverage-harness="' + escapeHtml(h) + '" aria-pressed="' + (active ? "true" : "false") + '" title="' + escapeHtml(tooltip) + '">' +
              '<span class="skills-root-dot" aria-hidden="true"></span>' +
              '<span class="skills-root-name">' + escapeHtml(formatHarnessLabel(h)) + "</span>" +
              '<span class="skills-root-count">' + escapeHtml(countBits.join(" · ")) + "</span>" +
            "</button>"
          );
        }).join("") +
      "</div>"
    );
  }

  function render() {
    if (!containerEl) return;

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    let restoreSelector = "";
    let selStart = null;
    let selEnd = null;
    if (activeEl && containerEl.contains(activeEl)) {
      if (activeEl.matches && activeEl.matches("[data-mem-search-input]")) {
        restoreSelector = "[data-mem-search-input]";
      } else if (activeEl.matches && activeEl.matches("[data-mem-filter-form] input[name='forHarness']")) {
        restoreSelector = "[data-mem-filter-form] input[name='forHarness']";
      } else if (activeEl.matches && activeEl.matches("[data-mem-filter-form] input[name='forModel']")) {
        restoreSelector = "[data-mem-filter-form] input[name='forModel']";
      } else if (activeEl.matches && activeEl.matches("[data-reflection-hours]")) {
        restoreSelector = "[data-reflection-hours]";
      }
      if (restoreSelector) {
        try {
          selStart = activeEl.selectionStart;
          selEnd = activeEl.selectionEnd;
        } catch {}
      }
    }

    const stats = overview?.stats || {};
    const skillSummary = skillsData?.summary || {};
    const entriesTotal = stats.totalEntries ?? stats.total ?? (overview?.entries?.length || 0);
    const problemsCount = stats.problems ?? stats.problemCount ?? 0;
    const guardrailsCount = stats.guardrails ?? stats.guardrailCount ?? 0;
    const unresolvedCount = stats.unresolved ?? stats.unresolvedCount ?? 0;
    const skillsTotal = skillSummary.total ?? stats.skillsTotal ?? (skillsData?.skills?.length || 0);
    const skillsDiverged = skillSummary.diverged ?? stats.skillsDiverged ?? 0;

    const tabs = [
      { id: "problems", label: t("memory.tab.problems") },
      { id: "guardrails", label: t("memory.tab.guardrails") },
      { id: "docs", label: t("memory.tab.docs") },
      { id: "native", label: t("memory.tab.native") },
      { id: "reflection", label: t("memory.tab.reflection") }
    ];

    let tabBody = "";
    if (loading && !overview) {
      tabBody = '<div class="panel-empty">' + escapeHtml(t("common.loading")) + "</div>";
    } else if (subTab === "problems") {
      tabBody = renderEntriesList("problem");
    } else if (subTab === "guardrails") {
      tabBody = renderEntriesList("guardrail");
    } else if (subTab === "docs") {
      tabBody = renderDocsTab();
    } else if (subTab === "native") {
      tabBody = renderNativeTab();
    } else {
      tabBody = renderReflectionTab();
    }

    containerEl.innerHTML =
      '<div class="page-shell">' +
        '<header class="page-header">' +
          '<div>' +
            '<h1>' + escapeHtml(t("memory.title")) + "</h1>" +
            '<p class="page-subtitle">' + escapeHtml(t("memory.subtitle")) + "</p>" +
            (overview?.memoryDir ? '<div class="meta-muted">' + escapeHtml(shortenHomePath(overview.memoryDir)) + (overview?.freshness?.refreshedAt ? " · " + escapeHtml(formatDateTime(overview.freshness.refreshedAt, getLang())) : "") + "</div>" : "") +
          "</div>" +
          '<div class="view-header-actions">' +
            '<button type="button" class="btn btn-secondary btn-sm" data-mem-rebuild="1"' + (busyRebuild ? " disabled" : "") + ">" +
              escapeHtml(busyRebuild ? t("memory.rebuilding") : t("memory.refresh")) +
            "</button>" +
            '<button type="button" class="btn btn-secondary btn-sm" data-mem-scan="1"' + (busyScan ? " disabled" : "") + ">" +
              escapeHtml(busyScan ? t("memory.scanning") : t("memory.scan")) +
            "</button>" +
            '<button type="button" class="btn btn-primary btn-sm" data-mem-add-attempt="1">+ ' + escapeHtml(t("memory.addAttempt")) + "</button>" +
          "</div>" +
        "</header>" +
        '<div class="kpi-grid">' +
          '<div class="kpi-card"><div class="kpi-value">' + escapeHtml(entriesTotal) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.entries")) + "</div></div>" +
          '<div class="kpi-card"><div class="kpi-value">' + escapeHtml(problemsCount) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.problems")) + "</div></div>" +
          '<div class="kpi-card"><div class="kpi-value">' + escapeHtml(guardrailsCount) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.guardrails")) + "</div></div>" +
          '<div class="kpi-card' + (unresolvedCount > 0 ? " is-warn" : "") + '"><div class="kpi-value">' + escapeHtml(unresolvedCount) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.unresolved")) + "</div></div>" +
          '<button type="button" class="kpi-card kpi-card-btn" data-open-skills-view="1" title="' + escapeHtml(t("skills.openSkillsViewHint")) + '"><div class="kpi-value">' + escapeHtml(skillsTotal) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.skills")) + ' <span class="kpi-link-arrow" aria-hidden="true">↗</span></div></button>' +
          '<button type="button" class="kpi-card kpi-card-btn' + (skillsDiverged > 0 ? " is-warn" : "") + '" data-open-skills-view="1" title="' + escapeHtml(t("skills.openSkillsViewHint")) + '"><div class="kpi-value">' + escapeHtml(skillsDiverged) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.diverged")) + ' <span class="kpi-link-arrow" aria-hidden="true">↗</span></div></button>' +
        "</div>" +
        renderHarnessCoverageStrip(stats) +
        '<div class="subtab-bar" role="tablist">' +
          tabs
            .map((tab) => (
              '<button type="button" role="tab" aria-selected="' + (subTab === tab.id ? "true" : "false") + '" class="subtab-btn' + (subTab === tab.id ? " is-active" : "") + '" data-mem-tab="' + tab.id + '">' +
                escapeHtml(tab.label) +
              "</button>"
            ))
            .join("") +
        "</div>" +
        '<div class="memory-tab-panel">' + tabBody + "</div>" +
      "</div>";

    bindCodeCopyHandlers(containerEl);
    safeHydrateMermaid(containerEl);

    if (restoreSelector) {
      const el = containerEl.querySelector(restoreSelector);
      if (el) {
        el.focus();
        if (selStart !== null && typeof el.setSelectionRange === "function") {
          try { el.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
        }
      }
    }
  }

  if (containerEl) {
    containerEl.addEventListener("click", async (e) => {
      const tabBtn = e.target.closest("[data-mem-tab]");
      if (tabBtn) {
        subTab = tabBtn.getAttribute("data-mem-tab") || "problems";
        render();
        if (subTab === "docs" && !activeDocContent) {
          await loadDoc(activeDocName);
        } else if ((subTab === "problems" || subTab === "guardrails") && hasActiveServerFilters(subTab)) {
          await runQuery();
        }
        return;
      }
      if (e.target.closest("[data-open-doc-current]")) {
        e.preventDefault();
        e.stopPropagation();
        subTab = "docs";
        await loadDoc("CURRENT.md");
        return;
      }
      if (e.target.closest("[data-open-skills-view]")) {
        if (typeof onOpenSkills === "function") onOpenSkills();
        return;
      }
      const stateBtn = e.target.closest("[data-mem-state-filter]");
      if (stateBtn) {
        const nextState = stateBtn.getAttribute("data-mem-state-filter") || "all";
        filters.stateFilter = nextState;
        if (nextState !== "all") {
          filters.unresolvedOnly = false;
        }
        render();
        await runQuery();
        return;
      }
      const covBtn = e.target.closest("[data-mem-coverage-harness]");
      if (covBtn) {
        const targetHarness = covBtn.getAttribute("data-mem-coverage-harness") || "";
        filters.harness = filters.harness === targetHarness ? "" : targetHarness;
        if (subTab !== "problems" && subTab !== "guardrails") {
          subTab = "problems";
        }
        render();
        await runQuery();
        return;
      }
      const presetBtn = e.target.closest("[data-reflection-preset]");
      if (presetBtn) {
        lookbackHours = Number(presetBtn.getAttribute("data-reflection-preset")) || 24;
        render();
        return;
      }
      const docBtn = e.target.closest("[data-mem-doc]");
      if (docBtn) {
        await loadDoc(docBtn.getAttribute("data-mem-doc") || "CURRENT.md");
        return;
      }
      if (e.target.closest("[data-mem-rebuild]")) {
        await rebuildMemory();
        return;
      }
      if (e.target.closest("[data-mem-scan]")) {
        await runReflection();
        return;
      }
      if (e.target.closest("[data-mem-add-attempt]")) {
        openAttemptModal({});
        return;
      }
      const addForBtn = e.target.closest("[data-add-attempt-for]");
      if (addForBtn) {
        openAttemptModal({
          entryId: addForBtn.getAttribute("data-add-attempt-for") || "",
          title: addForBtn.getAttribute("data-add-attempt-title") || "",
          domain: addForBtn.getAttribute("data-add-attempt-domain") || "",
          kind: addForBtn.getAttribute("data-add-attempt-kind") || "problem"
        });
        return;
      }
      const verifyBtn = e.target.closest("[data-verify-attempt]");
      if (verifyBtn) {
        openVerifyModal(
          verifyBtn.getAttribute("data-verify-attempt") || "",
          verifyBtn.getAttribute("data-verify-entry") || ""
        );
        return;
      }
      const aliasBtn = e.target.closest("[data-add-alias-for]");
      if (aliasBtn) {
        openAliasModal(aliasBtn.getAttribute("data-add-alias-for") || "");
        return;
      }
      const promoteBtn = e.target.closest("[data-promote-idx]");
      if (promoteBtn && reflectionReport) {
        const idx = Number(promoteBtn.getAttribute("data-promote-idx"));
        const list = reflectionReport.candidates || reflectionReport.findings || reflectionReport.items || [];
        const item = list[idx];
        if (item) {
          openAttemptModal({
            entryId: item.id || item.entryId || "",
            title: item.title || item.pattern || "",
            domain: item.domain || "general",
            rationale: item.suggestedFix || item.pattern || "",
            summary: item.summary || item.snippet || ""
          });
        }
      }
    });

    containerEl.addEventListener("input", (e) => {
      const searchInput = e.target.closest("[data-mem-search-input]");
      if (searchInput) {
        filters.q = String(searchInput.value || "");
        scheduleDebouncedQuery();
        return;
      }
      const hoursInput = e.target.closest("[data-reflection-hours]");
      if (hoursInput) {
        lookbackHours = Number(hoursInput.value) || 24;
      }
    });

    containerEl.addEventListener("change", async (e) => {
      const dryRunBox = e.target.closest("[data-reflection-dry-run]");
      if (dryRunBox) {
        reflectionDryRun = Boolean(dryRunBox.checked);
        return;
      }
      const form = e.target.closest("[data-mem-filter-form]");
      if (!form) return;
      const targetName = e.target?.name || "";
      if (targetName === "domain" || targetName === "harness" || targetName === "unresolvedOnly") {
        filters.domain = String(form.elements.domain?.value || "");
        filters.harness = String(form.elements.harness?.value || "");
        if (targetName === "unresolvedOnly") {
          filters.unresolvedOnly = Boolean(form.elements.unresolvedOnly?.checked);
          if (filters.unresolvedOnly && filters.stateFilter === "resolved") {
            filters.stateFilter = "all";
          }
        }
        await runQuery();
      }
    });

    containerEl.addEventListener("submit", async (e) => {
      const form = e.target.closest("[data-mem-filter-form]");
      if (!form) return;
      e.preventDefault();
      filters.q = String(form.elements.q?.value || "");
      filters.domain = String(form.elements.domain?.value || "");
      filters.harness = String(form.elements.harness?.value || "");
      filters.unresolvedOnly = Boolean(form.elements.unresolvedOnly?.checked);
      if (filters.unresolvedOnly && filters.stateFilter === "resolved") {
        filters.stateFilter = "all";
      }
      filters.forHarness = String(form.elements.forHarness?.value || "").trim();
      filters.forModel = String(form.elements.forModel?.value || "").trim();
      await runQuery({ force: true });
    });
  }

  return {
    async activate() {
      if (!overview) {
        await Promise.all([loadOverview(), loadSkills()]);
      } else {
        render();
      }
    },
    render,
    rebuildMemory,
    loadOverview
  };
}
