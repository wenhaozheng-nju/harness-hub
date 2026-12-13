// Unified Cross-Harness Memory Console (SIM v2) + Skills Governance Matrix + Reflection Scan.

import { formatDateTime, getLang, t } from "./i18n.js";
import { bindCodeCopyHandlers, escapeHtml, renderMarkdown, shortenHomePath } from "./rich-render.js";

const DOC_NAMES = ["CURRENT.md", "INDEX.md", "SIM.md", "ROBUST.md", "TRANSFER.md", "STALE.md", "SKILLS.md"];
const FENCE = String.fromCharCode(96, 96, 96);

export function createMemoryViewController({
  containerEl,
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getAdapters
}) {
  let subTab = "problems";
  let overview = null;
  let queryResult = null;
  let skillsData = null;
  let reflectionReport = null;
  let activeDocName = "CURRENT.md";
  let activeDocContent = "";
  let busyRebuild = false;
  let busyScan = false;
  let loading = false;
  let lookbackHours = 24;

  const filters = {
    q: "",
    domain: "",
    harness: "",
    unresolvedOnly: false,
    forHarness: "",
    forModel: ""
  };

  async function loadOverview() {
    loading = true;
    render();
    try {
      const qs = new URLSearchParams();
      if (filters.q) qs.set("search", filters.q);
      if (filters.domain) qs.set("domain", filters.domain);
      if (filters.harness) qs.set("harness", filters.harness);
      if (filters.unresolvedOnly) qs.set("unresolvedOnly", "1");
      overview = await apiFetch("/api/kb" + (qs.toString() ? "?" + qs.toString() : ""));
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

  async function runQuery() {
    loading = true;
    render();
    try {
      const qs = new URLSearchParams();
      if (filters.q) qs.set("q", filters.q);
      if (filters.domain) qs.set("domain", filters.domain);
      if (filters.harness) qs.set("harness", filters.harness);
      if (filters.unresolvedOnly) qs.set("unresolvedOnly", "1");
      if (filters.forHarness) qs.set("forHarness", filters.forHarness);
      if (filters.forModel) qs.set("forModel", filters.forModel);
      queryResult = await apiFetch("/api/kb/query?" + qs.toString());
    } catch (err) {
      showToast(err?.message || String(err), "error");
    } finally {
      loading = false;
      render();
    }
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
      await loadOverview();
      if (subTab === "docs") await loadDoc(activeDocName);
      if (subTab === "skills") await loadSkills();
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
      const res = await apiFetch("/api/kb/scan", {
        method: "POST",
        body: JSON.stringify({ hours: Number(lookbackHours) || 24 })
      });
      reflectionReport = res?.report || res;
      subTab = "reflection";
      showToast(t("memory.scanned"));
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
            await loadOverview();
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
            await loadOverview();
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  async function inspectSkillModal(folder) {
    openModal({
      title: t("memory.skillsDiffTitle", { folder }),
      bodyHtml: '<div class="panel-empty">' + escapeHtml(t("common.loading")) + "</div>"
    });
    try {
      const detail = await apiFetch("/api/skills/" + encodeURIComponent(folder));
      const copies = Array.isArray(detail?.copies) ? detail.copies : [];
      const diffText = typeof detail?.diff === "string" ? detail.diff : (detail?.diff?.unified || "");
      const linkableRoots = (skillsData?.roots || []).filter((r) => r.linkable !== false);

      const copiesHtml = copies
        .map((c) => (
          '<div class="skill-copy-row">' +
            '<span class="pill">' + escapeHtml(c.rootLabel || c.rootId || c.root || "") + "</span>" +
            '<code class="chip-mono">' + escapeHtml(shortenHomePath(c.path || "")) + "</code>" +
            '<span class="meta-muted">' + escapeHtml((c.hash || c.sha256 || "").slice(0, 12)) + (c.isSymlink ? " · symlink" : "") + "</span>" +
          "</div>"
        ))
        .join("");

      const diffBlock = diffText
        ? renderMarkdown(FENCE + "diff\n" + diffText + "\n" + FENCE)
        : "";

      const linkControls = linkableRoots.length
        ? '<div class="skill-link-bar">' +
            '<select class="field-select" data-skill-link-root="1">' +
              linkableRoots.map((r) => '<option value="' + escapeHtml(r.id || r.path) + '">' + escapeHtml(r.label || r.id || shortenHomePath(r.path)) + "</option>").join("") +
            "</select>" +
            '<button type="button" class="btn btn-secondary btn-sm" data-request-skill-link="' + escapeHtml(folder) + '">' + escapeHtml(t("memory.skillsLink")) + "</button>" +
          "</div>"
        : "";

      openModal({
        title: t("memory.skillsDiffTitle", { folder }),
        bodyHtml:
          '<div class="skill-detail-stack">' +
            '<div class="skill-copies-list">' + copiesHtml + "</div>" +
            diffBlock +
            linkControls +
          "</div>",
        onMount(modalRoot) {
          bindCodeCopyHandlers(modalRoot);
          const linkBtn = modalRoot.querySelector("[data-request-skill-link]");
          if (linkBtn) {
            linkBtn.addEventListener("click", () => {
              const sel = modalRoot.querySelector("[data-skill-link-root]");
              const targetRoot = sel ? sel.value : "";
              if (!targetRoot) return;
              openSkillLinkConfirm(folder, targetRoot);
            });
          }
        }
      });
    } catch (err) {
      openModal({
        title: t("memory.skillsDiffTitle", { folder }),
        bodyHtml: '<div class="panel-empty">' + escapeHtml(err?.message || String(err)) + "</div>"
      });
    }
  }

  function openSkillLinkConfirm(folder, targetRoot) {
    openModal({
      title: t("memory.skillsLinkConfirmTitle"),
      bodyHtml:
        '<p class="modal-confirm-text">' + escapeHtml(t("memory.skillsLinkConfirmBody", { folder, root: targetRoot })) + "</p>" +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
          '<button type="button" class="btn btn-primary" data-confirm-skill-link="1">' + escapeHtml(t("common.confirm")) + "</button>" +
        "</div>",
      onMount(modalRoot) {
        const btn = modalRoot.querySelector("[data-confirm-skill-link]");
        if (!btn) return;
        btn.addEventListener("click", async () => {
          try {
            await apiFetch("/api/skills/" + encodeURIComponent(folder) + "/link", {
              method: "POST",
              body: JSON.stringify({ targetRoot, confirm: true })
            });
            closeModal();
            showToast(t("memory.skillsLinked", { root: targetRoot }));
            await loadSkills();
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  function renderEntriesList(kindFilter) {
    const rawEntries = queryResult?.results || overview?.entries || [];
    const list = rawEntries.filter((entry) => {
      if (!entry) return false;
      const k = (entry.kind || "problem").toLowerCase();
      if (kindFilter === "guardrail") return k === "guardrail";
      if (kindFilter === "problem") return k !== "guardrail";
      return true;
    });

    const domains = [...new Set((overview?.entries || []).map((e) => e.domain).filter(Boolean))].sort();
    const harnesses = [...new Set((typeof getAdapters === "function" ? getAdapters() : []).map((a) => a.id))];

    const filterBar =
      '<form class="memory-filter-bar" data-mem-filter-form="1">' +
        '<input class="field-input" type="search" name="q" value="' + escapeHtml(filters.q) + '" placeholder="' + escapeHtml(t("memory.searchPlaceholder")) + '">' +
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
        '<button type="submit" class="btn btn-primary btn-sm">' + escapeHtml(t("memory.runQuery")) + "</button>" +
      "</form>";

    const migrationBox = queryResult?.migrationReview
      ? '<div class="migration-banner">' +
          '<strong>CRSI Migration Check</strong>' +
          '<pre class="compact-pre">' + escapeHtml(typeof queryResult.migrationReview === "string" ? queryResult.migrationReview : JSON.stringify(queryResult.migrationReview, null, 2)) + "</pre>" +
        "</div>"
      : "";

    if (!list.length) {
      return filterBar + migrationBox + '<div class="panel-empty">' + escapeHtml(t("memory.emptyEntries")) + "</div>";
    }

    const cards = list
      .map((entry) => {
        const id = entry.id || entry.entryId || "";
        const state = entry.resolutionState || entry.status || "open";
        const isResolved = state === "resolved" || state === "verified";
        const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
        const latestAttempt = attempts[attempts.length - 1] || null;
        const verifiedOn = Array.isArray(entry.verifiedOn || entry.verified_on) ? (entry.verifiedOn || entry.verified_on) : [];
        const testedOn = Array.isArray(entry.testedOn || entry.tested_on) ? (entry.testedOn || entry.tested_on) : [];

        return (
          '<article class="memory-entry-card">' +
            '<div class="entity-card-head">' +
              '<div>' +
                '<div class="memory-entry-id">' + escapeHtml(id) + "</div>" +
                '<h4>' + escapeHtml(entry.title || id) + "</h4>" +
              "</div>" +
              '<span class="status-badge ' + (isResolved ? "is-good" : "is-warn") + '">' + escapeHtml(state) + "</span>" +
            "</div>" +
            '<div class="entity-meta">' +
              (entry.domain ? '<span class="chip">' + escapeHtml(entry.domain) + "</span>" : "") +
              '<span class="chip">' + escapeHtml(t("memory.attemptsCount", { count: attempts.length })) + "</span>" +
              (verifiedOn.length ? '<span class="chip chip-good">' + escapeHtml(t("memory.verifiedOn") + ": " + verifiedOn.join(", ")) + "</span>" : "") +
              (testedOn.length ? '<span class="chip">' + escapeHtml(t("memory.testedOn") + ": " + testedOn.join(", ")) + "</span>" : "") +
            "</div>" +
            (entry.summary || latestAttempt?.observedSummary || latestAttempt?.summary
              ? '<p class="entity-desc">' + escapeHtml(entry.summary || latestAttempt?.observedSummary || latestAttempt?.summary) + "</p>"
              : "") +
            (attempts.length
              ? '<details class="memory-attempts-details"><summary>' + escapeHtml(t("memory.attemptsCount", { count: attempts.length })) + "</summary>" +
                  '<div class="memory-attempts-list">' +
                    attempts
                      .map((att) => {
                        const attId = att.attemptId || att.id || "";
                        return (
                          '<div class="attempt-row">' +
                            '<div class="attempt-row-top">' +
                              '<code>' + escapeHtml(attId) + "</code>" +
                              '<span class="pill">' + escapeHtml([att.harness, att.model, att.status || att.observedStatus].filter(Boolean).join(" · ")) + "</span>" +
                              (attId
                                ? '<button type="button" class="btn btn-ghost btn-xs" data-verify-attempt="' + escapeHtml(attId) + '" data-verify-entry="' + escapeHtml(id) + '">' + escapeHtml(t("memory.verifyAttempt")) + "</button>"
                                : "") +
                            "</div>" +
                            (att.rationale ? '<div class="attempt-text">' + escapeHtml(att.rationale) + "</div>" : "") +
                            (att.summary || att.observedSummary ? '<div class="attempt-text">' + escapeHtml(att.summary || att.observedSummary) + "</div>" : "") +
                          "</div>"
                        );
                      })
                      .join("") +
                  "</div>" +
                "</details>"
              : "") +
            '<div class="entity-actions">' +
              '<button type="button" class="btn btn-secondary btn-sm" data-add-attempt-for="' + escapeHtml(id) + '" data-add-attempt-title="' + escapeHtml(entry.title || "") + '" data-add-attempt-domain="' + escapeHtml(entry.domain || "") + '" data-add-attempt-kind="' + escapeHtml(entry.kind || "problem") + '">' +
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

    return filterBar + migrationBox + '<div class="memory-entries-grid">' + cards + "</div>";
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

  function renderNativeTab() {
    const items = Array.isArray(overview?.nativeMemories) ? overview.nativeMemories : [];
    if (!items.length) {
      return '<div class="panel-empty">' + escapeHtml(t("memory.nativeEmpty")) + "</div>";
    }
    return (
      '<div class="memory-entries-grid">' +
      items
        .map((item) => (
          '<article class="memory-entry-card">' +
            '<div class="entity-card-head">' +
              '<div>' +
                '<h4>' + escapeHtml(item.label || item.name || shortenHomePath(item.path)) + "</h4>" +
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

  function renderSkillsTab() {
    const skills = Array.isArray(skillsData?.skills) ? skillsData.skills : [];
    if (!skills.length) {
      return '<div class="panel-empty">' + escapeHtml(t("memory.skillsEmpty")) + "</div>";
    }
    return (
      '<div class="card-grid">' +
      skills
        .map((sk) => {
          const folder = sk.folder || sk.name || sk.id || "";
          const status = sk.status || "same";
          const statusCls = status === "diverged" ? "is-warn" : (status === "same" ? "is-good" : "is-info");
          const copies = Array.isArray(sk.copies) ? sk.copies : [];
          return (
            '<article class="entity-card">' +
              '<div class="entity-card-head">' +
                '<div>' +
                  '<h4>' + escapeHtml(folder) + "</h4>" +
                  '<div class="entity-sub">' + escapeHtml(copies.map((c) => c.rootLabel || c.rootId || "").filter(Boolean).join(" · ")) + "</div>" +
                "</div>" +
                '<span class="status-badge ' + statusCls + '">' + escapeHtml(status) + "</span>" +
              "</div>" +
              (sk.description ? '<p class="entity-desc">' + escapeHtml(sk.description) + "</p>" : "") +
              '<div class="entity-actions">' +
                '<button type="button" class="btn btn-secondary btn-sm" data-inspect-skill="' + escapeHtml(folder) + '">' + escapeHtml(t("memory.skillsInspect")) + "</button>" +
              "</div>" +
            "</article>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderReflectionTab() {
    const controls =
      '<div class="reflection-toolbar">' +
        '<label class="inline-field">' +
          '<span>' + escapeHtml(t("memory.reflectionHours")) + "</span>" +
          '<input class="field-input field-narrow" type="number" min="1" max="720" value="' + escapeHtml(lookbackHours) + '" data-reflection-hours="1">' +
        "</label>" +
        '<button type="button" class="btn btn-primary btn-sm" data-mem-scan="1"' + (busyScan ? " disabled" : "") + ">" +
          escapeHtml(busyScan ? t("memory.scanning") : t("memory.reflectionRun")) +
        "</button>" +
      "</div>";

    if (!reflectionReport) {
      return controls + '<div class="panel-empty">' + escapeHtml(t("memory.reflectionEmpty")) + "</div>";
    }

    const candidates = Array.isArray(reflectionReport.candidates || reflectionReport.findings || reflectionReport.items)
      ? (reflectionReport.candidates || reflectionReport.findings || reflectionReport.items)
      : [];

    const summaryText = reflectionReport.summary || reflectionReport.markdown || "";
    const cardsHtml = candidates.length
      ? '<div class="memory-entries-grid">' +
          candidates
            .map((c, idx) => (
              '<article class="memory-entry-card">' +
                '<div class="entity-card-head">' +
                  '<h4>' + escapeHtml(c.title || c.pattern || c.id || ("Finding #" + (idx + 1))) + "</h4>" +
                  (c.severity || c.count ? '<span class="pill">' + escapeHtml(c.severity || ("×" + c.count)) + "</span>" : "") +
                "</div>" +
                (c.summary || c.snippet ? '<p class="entity-desc">' + escapeHtml(c.summary || c.snippet) + "</p>" : "") +
                '<div class="entity-actions">' +
                  '<button type="button" class="btn btn-secondary btn-sm" data-promote-idx="' + idx + '">' + escapeHtml(t("memory.promoteAttempt")) + "</button>" +
                "</div>" +
              "</article>"
            ))
            .join("") +
        "</div>"
      : (summaryText
          ? '<div class="doc-viewer-card">' + renderMarkdown(summaryText) + "</div>"
          : '<pre class="compact-pre">' + escapeHtml(JSON.stringify(reflectionReport, null, 2)) + "</pre>");

    return controls + cardsHtml;
  }

  function render() {
    if (!containerEl) return;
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
      { id: "skills", label: t("memory.tab.skills") },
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
    } else if (subTab === "skills") {
      tabBody = renderSkillsTab();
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
          '<div class="kpi-card"><div class="kpi-value">' + escapeHtml(skillsTotal) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.skills")) + "</div></div>" +
          '<div class="kpi-card' + (skillsDiverged > 0 ? " is-warn" : "") + '"><div class="kpi-value">' + escapeHtml(skillsDiverged) + '</div><div class="kpi-label">' + escapeHtml(t("memory.kpi.diverged")) + "</div></div>" +
        "</div>" +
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
  }

  if (containerEl) {
    containerEl.addEventListener("click", async (e) => {
      const tabBtn = e.target.closest("[data-mem-tab]");
      if (tabBtn) {
        subTab = tabBtn.getAttribute("data-mem-tab") || "problems";
        render();
        if (subTab === "docs" && !activeDocContent) await loadDoc(activeDocName);
        if (subTab === "skills" && !skillsData) await loadSkills();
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
      const skillBtn = e.target.closest("[data-inspect-skill]");
      if (skillBtn) {
        await inspectSkillModal(skillBtn.getAttribute("data-inspect-skill") || "");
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
            summary: item.summary || item.snippet || ""
          });
        }
      }
    });

    containerEl.addEventListener("input", (e) => {
      const hoursInput = e.target.closest("[data-reflection-hours]");
      if (hoursInput) {
        lookbackHours = Number(hoursInput.value) || 24;
      }
    });

    containerEl.addEventListener("submit", async (e) => {
      const form = e.target.closest("[data-mem-filter-form]");
      if (!form) return;
      e.preventDefault();
      filters.q = String(form.elements.q?.value || "").trim();
      filters.domain = String(form.elements.domain?.value || "");
      filters.harness = String(form.elements.harness?.value || "");
      filters.unresolvedOnly = Boolean(form.elements.unresolvedOnly?.checked);
      filters.forHarness = String(form.elements.forHarness?.value || "").trim();
      filters.forModel = String(form.elements.forModel?.value || "").trim();
      await runQuery();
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
