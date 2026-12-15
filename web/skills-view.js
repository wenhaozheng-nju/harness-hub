// Dedicated Skills & Models View:
// 1. Cross-Harness Skills Governance Matrix (SHA-256 tree comparison, LCS diff, opt-in symlink).
// 2. Unified Model Catalog aggregated directly from discovered local and LAN harnesses (zero reverse proxy).

import { getLang, t } from "./i18n.js";
import { formatModelCapability } from "./model-capability.js";
import * as richRender from "./rich-render.js";

const { bindCodeCopyHandlers, escapeHtml, renderMarkdown, shortenHomePath } = richRender;

const FENCE = String.fromCharCode(96, 96, 96);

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

function resolveSkillBadgeKind(skill, copies) {
  if (skill?.status === "diverged") return "diverged";
  if (copies.length <= 1) return "single";
  return "same";
}

function collectUniqueHashes(copies) {
  const seen = [];
  for (const c of copies) {
    const h = String(c?.tree_sha256_12 || c?.treeSha256_12 || c?.hash || c?.sha256_12 || c?.sha256 || "").trim();
    if (h && !seen.includes(h)) seen.push(h);
  }
  return seen;
}

function getCopyForRoot(skill, rootId) {
  const presenceEntry = skill?.presence?.[rootId];
  if (presenceEntry && presenceEntry.installed) {
    return {
      installed: true,
      symlink: Boolean(presenceEntry.symlink || presenceEntry.isSymlink)
    };
  }
  const copies = Array.isArray(skill?.copies) ? skill.copies : [];
  const match = copies.find((c) => (c.root || c.rootId) === rootId);
  if (!match) return { installed: false, symlink: false };
  return {
    installed: true,
    symlink: Boolean(match.symlink || match.isSymlink)
  };
}

export function createSkillsViewController({
  containerEl,
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getAdapters,
  getModels,
  getModelScores,
  onLaunchModel
}) {
  let skillsData = null;
  let loadingSkills = false;
  let statusFilter = "all";
  let rootFilter = "";
  let skillSearch = "";
  let modelHarnessFilter = "all";
  let modelSearch = "";

  async function loadSkills({ silent = false } = {}) {
    const shouldShowBusy = !silent || !skillsData;
    if (shouldShowBusy) {
      loadingSkills = true;
      render();
    }
    try {
      skillsData = await apiFetch("/api/skills");
    } catch (err) {
      if (!silent && typeof showToast === "function") {
        showToast(err?.message || String(err), "error");
      }
    } finally {
      loadingSkills = false;
      render();
    }
  }

  function getRoots() {
    const roots = Array.isArray(skillsData?.roots) ? skillsData.roots : [];
    if (roots.length) return roots;
    const fallback = new Map();
    for (const sk of Array.isArray(skillsData?.skills) ? skillsData.skills : []) {
      for (const c of Array.isArray(sk?.copies) ? sk.copies : []) {
        const id = c.root || c.rootId;
        if (id && !fallback.has(id)) {
          fallback.set(id, { id, label: c.rootLabel || id, path: "", linkable: true, exists: true });
        }
      }
    }
    return Array.from(fallback.values());
  }

  function getFilteredSkills() {
    const all = Array.isArray(skillsData?.skills) ? skillsData.skills : [];
    const q = skillSearch.trim().toLowerCase();
    return all.filter((sk) => {
      if (statusFilter === "diverged" && sk.status !== "diverged") return false;
      if (statusFilter === "same" && sk.status !== "same") return false;
      if (statusFilter === "duplicates" && !sk.physicalDuplicate) return false;
      if (rootFilter && !getCopyForRoot(sk, rootFilter).installed) return false;
      if (q) {
        const copies = Array.isArray(sk.copies) ? sk.copies : [];
        const rootTokens = copies
          .map((c) => [c.root, c.rootId, c.rootLabel].filter(Boolean).join(" "))
          .join(" ");
        const haystack = [sk.folder, sk.name, sk.description, rootTokens]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }

  function renderSkillCard(sk, roots) {
    const folder = sk.folder || sk.name || sk.id || "";
    const displayName = sk.name && sk.name !== folder ? sk.name : folder;
    const copies = Array.isArray(sk.copies) ? sk.copies : [];
    const badgeKind = resolveSkillBadgeKind(sk, copies);
    const badgeCls = badgeKind === "diverged" ? "is-warn" : (badgeKind === "same" ? "is-good" : "is-info");
    const badgeLabel = t("skills.status." + badgeKind);
    const uniqueHashes = collectUniqueHashes(copies);
    const primaryHash = uniqueHashes[0] || "";

    const presenceChips = roots
      .map((r) => {
        const info = getCopyForRoot(sk, r.id);
        const cls = "skill-presence-chip " + (info.installed ? "is-present" : "is-absent") + (info.symlink ? " is-symlink" : "");
        const titleParts = [r.label || r.id];
        if (info.symlink) titleParts.push(t("skills.badge.symlink"));
        return (
          '<span class="' + cls + '" title="' + escapeHtml(titleParts.join(" · ")) + '">' +
            '<span class="skill-presence-dot" aria-hidden="true"></span>' +
            "<span>" + escapeHtml(r.id) + "</span>" +
            (info.symlink ? '<span class="skill-symlink-tag" aria-label="' + escapeHtml(t("skills.badge.symlink")) + '">↗</span>' : "") +
          "</span>"
        );
      })
      .join("");

    return (
      '<article class="entity-card skill-card">' +
        '<div class="entity-card-head">' +
          '<div class="skill-card-title-wrap">' +
            "<h4>" + escapeHtml(displayName) + "</h4>" +
            (sk.name && sk.name !== folder
              ? '<div class="entity-sub chip-mono">' + escapeHtml(folder) + "</div>"
              : "") +
          "</div>" +
          '<span class="status-badge ' + badgeCls + '">' + escapeHtml(badgeLabel) + "</span>" +
        "</div>" +
        (sk.description ? '<p class="entity-desc">' + escapeHtml(sk.description) + "</p>" : "") +
        (presenceChips ? '<div class="skill-presence-matrix">' + presenceChips + "</div>" : "") +
        '<div class="entity-meta">' +
          (primaryHash
            ? '<span class="chip chip-mono">#' + escapeHtml(primaryHash.slice(0, 8)) + "</span>"
            : "") +
          (uniqueHashes.length > 1
            ? '<span class="status-badge is-warn">' + escapeHtml(t("skills.hashCount", { count: uniqueHashes.length })) + "</span>"
            : "") +
          (sk.physicalDuplicate
            ? '<span class="status-badge is-info">' + escapeHtml(t("skills.badge.duplicate")) + "</span>"
            : "") +
        "</div>" +
        '<div class="entity-actions">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-inspect-skill="' + escapeHtml(folder) + '">' +
            escapeHtml(t("skills.inspectDiff")) +
          "</button>" +
        "</div>" +
      "</article>"
    );
  }

  function renderSkillsGridHtml() {
    if (loadingSkills && !skillsData) {
      return '<div class="panel-empty">' + escapeHtml(t("common.loading")) + "</div>";
    }
    const all = Array.isArray(skillsData?.skills) ? skillsData.skills : [];
    if (!all.length) {
      return '<div class="panel-empty">' + escapeHtml(t("skills.empty")) + "</div>";
    }
    const filtered = getFilteredSkills();
    if (!filtered.length) {
      return '<div class="panel-empty">' + escapeHtml(t("skills.emptyFiltered")) + "</div>";
    }
    const roots = getRoots();
    return '<div class="skills-card-grid">' + filtered.map((sk) => renderSkillCard(sk, roots)).join("") + "</div>";
  }

  function collectModels() {
    const adapters = typeof getAdapters === "function" ? (getAdapters() || []) : [];
    const modelsMap = typeof getModels === "function" ? (getModels() || {}) : {};
    const scoresByHarness = getModelScores?.()?.modelsByHarness || {};
    const adapterById = new Map();
    const orderedIds = [];

    for (const a of adapters) {
      if (!a || !a.id) continue;
      adapterById.set(a.id, a);
      if (!orderedIds.includes(a.id)) orderedIds.push(a.id);
    }
    for (const key of Object.keys(modelsMap)) {
      if (!orderedIds.includes(key)) orderedIds.push(key);
    }

    const harnessBuckets = [];
    const allItems = [];

    for (const harnessId of orderedIds) {
      const rawList = Array.isArray(modelsMap[harnessId]) ? modelsMap[harnessId] : [];
      if (!rawList.length) continue;
      const scores = Array.isArray(scoresByHarness[harnessId]) ? scoresByHarness[harnessId] : [];
      const scoreById = new Map(scores.filter((row) => row?.id).map((row) => [row.id, row]));
      const readOnly = harnessId === "antigravity" && !adapterById.has(harnessId);
      const adapter = adapterById.get(harnessId) || {
        id: harnessId,
        name: readOnly ? "Antigravity" : harnessId,
        available: readOnly,
        running: false,
        remote: false,
        defaultMode: ""
      };
      const defaultMode = adapter.defaultMode || (Array.isArray(adapter.safeModes) ? adapter.safeModes[0] : "") || "";
      const harnessName = adapter.name || harnessId;
      let count = 0;

      for (const raw of rawList) {
        const modelId = typeof raw === "string" ? raw.trim() : String(raw?.id || "").trim();
        if (!modelId) continue;
        const label = typeof raw === "string" ? modelId : String(raw?.label || modelId);
        const provider = typeof raw === "string"
          ? (adapter.remote ? ("lan:" + (adapter.nodeId || "node")) : harnessId)
          : String(raw?.provider || harnessId);
        allItems.push({
          harnessId,
          harnessName,
          available: Boolean(adapter.available),
          running: Boolean(adapter.running),
          remote: Boolean(adapter.remote),
          nodeName: adapter.nodeName || "",
          defaultMode,
          modelId,
          label,
          provider,
          readOnly,
          capability: scoreById.get(modelId),
          quotaPct: Number.isInteger(raw?.quotaPct) && raw.quotaPct >= 0 && raw.quotaPct <= 100
            ? raw.quotaPct
            : null,
          isDefault: Boolean(typeof raw === "object" && raw?.default)
        });
        count += 1;
      }

      if (count > 0) {
        harnessBuckets.push({
          id: harnessId,
          name: harnessName,
          available: Boolean(adapter.available),
          running: Boolean(adapter.running),
          remote: Boolean(adapter.remote),
          count
        });
      }
    }

    return { harnessBuckets, allItems };
  }

  function getFilteredModels(allItems) {
    const q = modelSearch.trim().toLowerCase();
    return allItems.filter((item) => {
      if (modelHarnessFilter !== "all" && item.harnessId !== modelHarnessFilter) return false;
      if (q) {
        const haystack = [
          item.label,
          item.modelId,
          item.provider,
          item.harnessName,
          item.harnessId,
          item.nodeName,
          item.defaultMode
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }

  function renderModelCard(item) {
    const dotCls = item.running ? "is-running" : (item.available ? "is-ready" : "");
    const statusLabel = item.running
      ? t("status.running")
      : (item.available ? t("status.available") : t("status.offline"));
    const capability = formatModelCapability(item.capability);
    const capabilityHtml = !capability ? "" : (
      '<div class="model-capability">' +
        '<div class="model-capability-heading">' +
          "<strong>" + escapeHtml(capability.label) + "</strong>" +
          (capability.source ? '<span class="entity-sub">' + escapeHtml(capability.source) + "</span>" : "") +
        "</div>" +
        (capability.dimensions.length ? '<dl class="model-capability-dimensions">' +
          capability.dimensions.map(({ label, score }) => (
            '<div><dt>' + escapeHtml(label) + "</dt><dd>" + escapeHtml(score) + "</dd></div>"
          )).join("") + "</dl>" : "") +
      "</div>"
    );

    return (
      '<article class="entity-card model-card' + (item.available ? "" : " is-muted") + '">' +
        '<div class="entity-card-head">' +
          '<div class="model-card-title-wrap">' +
            "<h4>" + escapeHtml(item.label) + "</h4>" +
            '<div class="model-card-id"><code class="chip-mono">' + escapeHtml(item.modelId) + "</code></div>" +
          "</div>" +
          (item.isDefault
            ? '<span class="pill pill-accent">' + escapeHtml(t("skills.modelDefault")) + "</span>"
            : "") +
        "</div>" +
        '<div class="entity-meta">' +
          '<span class="pill model-harness-pill" title="' + escapeHtml(statusLabel) + '">' +
            '<span class="status-dot ' + dotCls + '" aria-hidden="true"></span>' +
            "<span>" + escapeHtml(item.harnessName) + "</span>" +
          "</span>" +
          (item.remote
            ? '<span class="chip">' + escapeHtml(item.nodeName || t("status.remote")) + "</span>"
            : "") +
          (item.provider
            ? '<span class="chip">' + escapeHtml(item.provider) + "</span>"
            : "") +
          (item.defaultMode
            ? '<span class="chip chip-mono">' + escapeHtml(t("skills.modelPolicy", { mode: item.defaultMode })) + "</span>"
            : "") +
          (item.harnessId === "antigravity" && (item.readOnly || item.quotaPct !== null)
            ? '<span class="chip">' + escapeHtml(item.quotaPct === null
              ? t("skills.modelQuotaUnknown")
              : t("skills.modelQuota", { percent: item.quotaPct })) + "</span>"
            : "") +
        "</div>" +
        capabilityHtml +
        (item.readOnly ? "" : '<div class="entity-actions">' +
          '<button type="button" class="btn btn-primary btn-sm" data-launch-model-harness="' + escapeHtml(item.harnessId) + '" data-launch-model-id="' + escapeHtml(item.modelId) + '"' + (item.available ? "" : " disabled") + ">" +
            escapeHtml(t("skills.startSession")) +
          "</button>" +
          (!item.available
            ? '<span class="status-badge is-muted">' + escapeHtml(t("status.offline")) + "</span>"
            : "") +
        "</div>") +
      "</article>"
    );
  }

  function renderModelsGridHtml(allItems) {
    if (!allItems.length) {
      return '<div class="panel-empty">' + escapeHtml(t("skills.modelsEmpty")) + "</div>";
    }
    const filtered = getFilteredModels(allItems);
    if (!filtered.length) {
      return '<div class="panel-empty">' + escapeHtml(t("skills.modelsEmptyFiltered")) + "</div>";
    }
    return '<div class="models-card-grid">' + filtered.map(renderModelCard).join("") + "</div>";
  }

  async function inspectSkillModal(folder) {
    openModal({
      title: t("skills.diffTitle", { folder }),
      bodyHtml: '<div class="panel-empty">' + escapeHtml(t("common.loading")) + "</div>"
    });
    try {
      const detail = await apiFetch("/api/skills/" + encodeURIComponent(folder));
      const skill = detail?.skill || {};
      const copies = Array.isArray(detail?.copies) ? detail.copies : [];
      const diffText = typeof detail?.diff === "string" ? detail.diff : (detail?.diff?.unified || "");
      const uniqueDetailHashes = collectUniqueHashes(copies);
      const isDiverged =
        String(skill.status || "").toLowerCase() === "diverged" ||
        uniqueDetailHashes.length > 1;
      const installedRootIds = new Set(copies.map((c) => c.root || c.rootId).filter(Boolean));
      const linkableRoots = getRoots()
        .filter((r) => r.linkable !== false)
        .sort((a, b) => Number(installedRootIds.has(a.id)) - Number(installedRootIds.has(b.id)));

      const copiesHtml = copies
        .map((c) => {
          const hashShort = String(c.treeSha256_12 || c.hash || c.sha256_12 || c.sha256 || "").slice(0, 12);
          const isSym = Boolean(c.isSymlink || c.symlink);
          const metaBits = [
            hashShort,
            c.fileCount ? t("skills.filesCount", { count: c.fileCount }) : "",
            isSym ? t("skills.badge.symlink") : ""
          ].filter(Boolean);
          return (
            '<div class="skill-copy-row">' +
              '<span class="pill">' + escapeHtml(c.rootLabel || c.rootId || c.root || "") + "</span>" +
              '<code class="chip-mono">' + escapeHtml(shortenHomePath(c.path || "")) + "</code>" +
              (metaBits.length ? '<span class="meta-muted">' + escapeHtml(metaBits.join(" · ")) + "</span>" : "") +
            "</div>"
          );
        })
        .join("");

      let diffSection = "";
      if (diffText) {
        diffSection =
          '<div class="skill-modal-section">' +
            '<div class="entity-group-label">' + escapeHtml(t("skills.diffHeading")) + "</div>" +
            renderMarkdown(FENCE + "diff\n" + diffText + "\n" + FENCE) +
          "</div>";
      } else if (copies.length <= 1) {
        diffSection = '<div class="meta-muted">' + escapeHtml(t("skills.diffSingleCopy")) + "</div>";
      } else if (skill.divergeReason === "supporting_files_only") {
        diffSection = '<div class="skill-notice is-warn">' + escapeHtml(t("skills.diffSupportingOnly")) + "</div>";
      } else {
        diffSection = '<div class="meta-muted">' + escapeHtml(t("skills.diffIdentical")) + "</div>";
      }

      const primaryCopy =
        copies[0] && typeof copies[0].content === "string" && copies[0].content.trim()
          ? copies[0]
          : copies.find((c) => typeof c?.content === "string" && c.content.trim()) || null;
      const previewContent = String(primaryCopy?.content || "").trim();
      const previewRootLabel = primaryCopy
        ? (primaryCopy.rootLabel || primaryCopy.rootId || primaryCopy.root || "")
        : "";
      const previewSection = previewContent
        ? '<div class="skill-modal-section">' +
            '<div class="entity-group-label">' +
              escapeHtml(
                previewRootLabel
                  ? tr("skills.previewHeadingWithRoot", "SKILL.md Preview ({root})", "SKILL.md 内容预览（{root}）", { root: previewRootLabel })
                  : tr("skills.previewHeading", "SKILL.md Preview", "SKILL.md 内容预览")
              ) +
            "</div>" +
            '<div class="doc-viewer-card" style="max-height:360px;overflow:auto">' +
              renderMarkdown(previewContent) +
            "</div>" +
          "</div>"
        : "";

      let linkControls = "";
      if (isDiverged) {
        linkControls =
          '<div class="skill-notice is-warn" role="alert" data-diverged-warning="1">' +
            "<strong>" + escapeHtml(tr("skills.linkBlockedTitle", "Automatic Symlink Disabled (Diverged Copies)", "已禁用自动软链（多端副本已分叉）")) + "</strong>" +
            '<div style="margin-top:4px">' + escapeHtml(t("skills.linkBlockedDiverged")) + "</div>" +
          "</div>";
      } else if (linkableRoots.length) {
        linkControls =
          '<div class="skill-modal-section">' +
            '<div class="entity-group-label">' + escapeHtml(t("skills.linkHeading")) + "</div>" +
            '<div class="skill-link-bar">' +
              '<select class="field-select" data-skill-link-root="1">' +
                linkableRoots
                  .map((r) => {
                    const baseLabel = r.label || r.id || shortenHomePath(r.path);
                    const optionLabel = installedRootIds.has(r.id)
                      ? t("skills.linkTargetInstalled", { label: baseLabel })
                      : baseLabel;
                    return '<option value="' + escapeHtml(r.id || r.path) + '">' + escapeHtml(optionLabel) + "</option>";
                  })
                  .join("") +
              "</select>" +
              '<button type="button" class="btn btn-secondary btn-sm" data-request-skill-link="' + escapeHtml(folder) + '">' +
                escapeHtml(t("skills.linkAction")) +
              "</button>" +
            "</div>" +
          "</div>";
      }

      openModal({
        title: t("skills.diffTitle", { folder }),
        subtitle: skill.description || "",
        bodyHtml:
          '<div class="skill-detail-stack">' +
            '<div class="skill-modal-section">' +
              '<div class="entity-group-label">' + escapeHtml(t("skills.copiesHeading")) + "</div>" +
              '<div class="skill-copies-list">' + copiesHtml + "</div>" +
            "</div>" +
            diffSection +
            previewSection +
            linkControls +
          "</div>",
        onMount(modalRoot) {
          bindCodeCopyHandlers(modalRoot);
          safeHydrateMermaid(modalRoot);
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
        title: t("skills.diffTitle", { folder }),
        bodyHtml: '<div class="panel-empty">' + escapeHtml(err?.message || String(err)) + "</div>"
      });
    }
  }

  function openSkillLinkConfirm(folder, targetRoot) {
    openModal({
      title: t("skills.linkConfirmTitle"),
      bodyHtml:
        '<p class="modal-confirm-text">' + escapeHtml(t("skills.linkConfirmBody", { folder, root: targetRoot })) + "</p>" +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
          '<button type="button" class="btn btn-primary" data-confirm-skill-link="1">' + escapeHtml(t("common.confirm")) + "</button>" +
        "</div>",
      onMount(modalRoot) {
        const btn = modalRoot.querySelector("[data-confirm-skill-link]");
        if (!btn) return;
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            await apiFetch("/api/skills/" + encodeURIComponent(folder) + "/link", {
              method: "POST",
              body: JSON.stringify({ targetRoot, confirm: true })
            });
            closeModal();
            if (typeof showToast === "function") {
              showToast(t("skills.linked", { root: targetRoot }));
            }
            await loadSkills();
          } catch (err) {
            btn.disabled = false;
            if (typeof showToast === "function") {
              showToast(err?.message || String(err), "error");
            }
          }
        });
      }
    });
  }

  function updateSkillsListDom() {
    if (!containerEl) return;
    const host = containerEl.querySelector("[data-skills-grid-host]");
    if (host) host.innerHTML = renderSkillsGridHtml();
    const countEl = containerEl.querySelector("[data-skills-count]");
    if (countEl) {
      const total = Array.isArray(skillsData?.skills) ? skillsData.skills.length : 0;
      const shown = getFilteredSkills().length;
      countEl.textContent = shown === total ? String(total) : (shown + " / " + total);
    }
    for (const chip of containerEl.querySelectorAll("[data-skill-root-filter]")) {
      const active = chip.getAttribute("data-skill-root-filter") === rootFilter;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function updateModelsListDom() {
    if (!containerEl) return;
    const { allItems } = collectModels();
    const host = containerEl.querySelector("[data-models-grid-host]");
    if (host) host.innerHTML = renderModelsGridHtml(allItems);
    const countEl = containerEl.querySelector("[data-models-count]");
    if (countEl) {
      const shown = getFilteredModels(allItems).length;
      countEl.textContent = shown === allItems.length ? String(allItems.length) : (shown + " / " + allItems.length);
    }
    for (const pill of containerEl.querySelectorAll("[data-model-harness]")) {
      const active = pill.getAttribute("data-model-harness") === modelHarnessFilter;
      pill.classList.toggle("is-active", active);
      pill.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function render() {
    if (!containerEl) return;

    // Preserve active search focus & cursor across live re-renders (SSE / bootstrap)
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    let restoreFocusAttr = "";
    let selStart = null;
    let selEnd = null;
    if (activeEl && containerEl.contains(activeEl)) {
      if (activeEl.hasAttribute("data-skills-search")) restoreFocusAttr = "[data-skills-search]";
      else if (activeEl.hasAttribute("data-models-search")) restoreFocusAttr = "[data-models-search]";
      if (restoreFocusAttr) {
        selStart = activeEl.selectionStart;
        selEnd = activeEl.selectionEnd;
      }
    }

    const roots = getRoots();
    const allSkills = Array.isArray(skillsData?.skills) ? skillsData.skills : [];
    const summary = skillsData?.summary || {};
    const totalSkills = summary.total ?? allSkills.length;
    const sameSkills = summary.same ?? allSkills.filter((s) => s.status === "same").length;
    const divergedSkills = summary.diverged ?? allSkills.filter((s) => s.status === "diverged").length;
    const existingRootsCount = roots.filter((r) => r.exists).length;
    const byHarness = summary.byHarness || {};
    if (rootFilter && !roots.some((r) => r.id === rootFilter)) rootFilter = "";

    const filteredSkills = getFilteredSkills();
    const skillsCountLabel = filteredSkills.length === totalSkills
      ? String(totalSkills)
      : (filteredSkills.length + " / " + totalSkills);

    const rootsStripHtml = roots.length
      ? '<div class="skills-roots-strip" aria-label="' + escapeHtml(t("skills.rootsCoverage")) + '">' +
          roots
            .map((r) => {
              const count = Number(byHarness[r.id] || 0);
              const active = rootFilter === r.id;
              const titleBits = [r.label || r.id, r.path ? shortenHomePath(r.path) : ""];
              if (!r.exists) titleBits.push(t("skills.rootMissing"));
              if (r.linkable === false) titleBits.push(t("skills.rootSandboxed"));
              return (
                '<button type="button" class="skills-root-chip' + (r.exists ? " is-exists" : " is-missing") + (active ? " is-active" : "") + '" data-skill-root-filter="' + escapeHtml(r.id) + '" aria-pressed="' + (active ? "true" : "false") + '" title="' + escapeHtml(titleBits.filter(Boolean).join(" · ")) + '">' +
                  '<span class="skills-root-dot" aria-hidden="true"></span>' +
                  '<span class="skills-root-name">' + escapeHtml(r.label || r.id) + "</span>" +
                  '<span class="skills-root-count">' + escapeHtml(count) + "</span>" +
                "</button>"
              );
            })
            .join("") +
        "</div>"
      : "";

    const { harnessBuckets, allItems } = collectModels();
    if (modelHarnessFilter !== "all" && !harnessBuckets.some((b) => b.id === modelHarnessFilter)) {
      modelHarnessFilter = "all";
    }
    const filteredModels = getFilteredModels(allItems);
    const modelsCountLabel = filteredModels.length === allItems.length
      ? String(allItems.length)
      : (filteredModels.length + " / " + allItems.length);

    const harnessPillsHtml =
      '<div class="models-harness-pills">' +
        '<button type="button" class="filter-pill' + (modelHarnessFilter === "all" ? " is-active" : "") + '" data-model-harness="all" aria-pressed="' + (modelHarnessFilter === "all" ? "true" : "false") + '">' +
          escapeHtml(t("skills.modelsAllHarnesses") + " (" + allItems.length + ")") +
        "</button>" +
        harnessBuckets
          .map((b) => {
            const active = modelHarnessFilter === b.id;
            const dotCls = b.running ? "is-running" : (b.available ? "is-ready" : "");
            return (
              '<button type="button" class="filter-pill model-filter-pill' + (active ? " is-active" : "") + '" data-model-harness="' + escapeHtml(b.id) + '" aria-pressed="' + (active ? "true" : "false") + '">' +
                '<span class="status-dot ' + dotCls + '" aria-hidden="true"></span>' +
                "<span>" + escapeHtml(b.name + " (" + b.count + ")") + "</span>" +
              "</button>"
            );
          })
          .join("") +
      "</div>";

    containerEl.innerHTML =
      '<div class="page-shell">' +
        '<header class="page-header">' +
          "<div>" +
            "<h1>" + escapeHtml(t("skills.title")) + "</h1>" +
            '<p class="page-subtitle">' + escapeHtml(t("skills.subtitle")) + "</p>" +
          "</div>" +
          '<div class="view-header-actions">' +
            '<button type="button" class="btn btn-secondary btn-sm" data-skills-refresh="1"' + (loadingSkills ? " disabled" : "") + ">" +
              escapeHtml(loadingSkills ? t("skills.refreshing") : t("skills.refresh")) +
            "</button>" +
          "</div>" +
        "</header>" +

        '<section class="page-section skills-matrix-section">' +
          '<div class="section-head">' +
            '<div class="section-head-left">' +
              "<h2>" + escapeHtml(t("skills.section.matrix")) + "</h2>" +
              '<span class="section-count" data-skills-count="1">' + escapeHtml(skillsCountLabel) + "</span>" +
            "</div>" +
          "</div>" +

          '<div class="skills-kpi-grid">' +
            '<div class="kpi-card">' +
              '<div class="kpi-value">' + escapeHtml(totalSkills) + "</div>" +
              '<div class="kpi-label">' + escapeHtml(t("skills.kpi.total")) + "</div>" +
            "</div>" +
            '<div class="kpi-card">' +
              '<div class="kpi-value">' + escapeHtml(sameSkills) + "</div>" +
              '<div class="kpi-label">' + escapeHtml(t("skills.kpi.same")) + "</div>" +
            "</div>" +
            '<div class="kpi-card' + (divergedSkills > 0 ? " is-warn" : "") + '">' +
              '<div class="kpi-value">' + escapeHtml(divergedSkills) + "</div>" +
              '<div class="kpi-label">' + escapeHtml(t("skills.kpi.diverged")) + "</div>" +
            "</div>" +
            '<div class="kpi-card">' +
              '<div class="kpi-value">' + escapeHtml(existingRootsCount + " / " + roots.length) + "</div>" +
              '<div class="kpi-label">' + escapeHtml(t("skills.kpi.roots")) + "</div>" +
            "</div>" +
          "</div>" +

          rootsStripHtml +

          '<div class="skills-filter-bar">' +
            '<select class="field-select skills-status-select" data-skills-status-filter="1" aria-label="' + escapeHtml(t("skills.filter.all")) + '">' +
              '<option value="all"' + (statusFilter === "all" ? " selected" : "") + ">" + escapeHtml(t("skills.filter.all")) + "</option>" +
              '<option value="diverged"' + (statusFilter === "diverged" ? " selected" : "") + ">" + escapeHtml(t("skills.filter.diverged")) + "</option>" +
              '<option value="same"' + (statusFilter === "same" ? " selected" : "") + ">" + escapeHtml(t("skills.filter.same")) + "</option>" +
              '<option value="duplicates"' + (statusFilter === "duplicates" ? " selected" : "") + ">" + escapeHtml(t("skills.filter.duplicates")) + "</option>" +
            "</select>" +
            '<input type="search" class="field-input skills-search-input" data-skills-search="1" autocomplete="off" value="' + escapeHtml(skillSearch) + '" placeholder="' + escapeHtml(t("skills.searchPlaceholder")) + '">' +
          "</div>" +

          '<div data-skills-grid-host="1">' + renderSkillsGridHtml() + "</div>" +
        "</section>" +

        '<section class="page-section models-catalog-section">' +
          '<div class="section-head">' +
            '<div class="section-head-left">' +
              "<h2>" + escapeHtml(t("skills.section.models")) + "</h2>" +
              '<span class="section-count" data-models-count="1">' + escapeHtml(modelsCountLabel) + "</span>" +
            "</div>" +
            '<span class="pill pill-accent">' + escapeHtml(t("skills.modelsBadge")) + "</span>" +
          "</div>" +
          '<p class="page-subtitle">' + escapeHtml(t("skills.modelsSubtitle")) + "</p>" +

          '<div class="models-toolbar">' +
            harnessPillsHtml +
            '<input type="search" class="field-input models-search-input" data-models-search="1" autocomplete="off" value="' + escapeHtml(modelSearch) + '" placeholder="' + escapeHtml(t("skills.modelsSearchPlaceholder")) + '">' +
          "</div>" +

          '<div data-models-grid-host="1">' + renderModelsGridHtml(allItems) + "</div>" +
        "</section>" +
      "</div>";

    if (restoreFocusAttr) {
      const el = containerEl.querySelector(restoreFocusAttr);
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
      if (e.target.closest("[data-skills-refresh]")) {
        await loadSkills();
        return;
      }
      const rootBtn = e.target.closest("[data-skill-root-filter]");
      if (rootBtn) {
        const nextRoot = rootBtn.getAttribute("data-skill-root-filter") || "";
        rootFilter = rootFilter === nextRoot ? "" : nextRoot;
        updateSkillsListDom();
        return;
      }
      const inspectBtn = e.target.closest("[data-inspect-skill]");
      if (inspectBtn) {
        await inspectSkillModal(inspectBtn.getAttribute("data-inspect-skill") || "");
        return;
      }
      const harnessPill = e.target.closest("[data-model-harness]");
      if (harnessPill) {
        modelHarnessFilter = harnessPill.getAttribute("data-model-harness") || "all";
        updateModelsListDom();
        return;
      }
      const launchBtn = e.target.closest("[data-launch-model-harness]");
      if (launchBtn && !launchBtn.disabled) {
        const harnessId = launchBtn.getAttribute("data-launch-model-harness") || "";
        const modelId = launchBtn.getAttribute("data-launch-model-id") || "";
        if (typeof onLaunchModel === "function" && harnessId) {
          onLaunchModel(harnessId, modelId);
        }
      }
    });

    containerEl.addEventListener("change", (e) => {
      const statusSel = e.target.closest("[data-skills-status-filter]");
      if (statusSel) {
        statusFilter = statusSel.value || "all";
        updateSkillsListDom();
      }
    });

    containerEl.addEventListener("input", (e) => {
      const skillInput = e.target.closest("[data-skills-search]");
      if (skillInput) {
        skillSearch = skillInput.value || "";
        updateSkillsListDom();
        return;
      }
      const modelInput = e.target.closest("[data-models-search]");
      if (modelInput) {
        modelSearch = modelInput.value || "";
        updateModelsListDom();
      }
    });
  }

  return {
    async activate() {
      if (!skillsData && !loadingSkills) {
        await loadSkills();
      } else {
        render();
      }
    },
    loadSkills,
    render
  };
}
