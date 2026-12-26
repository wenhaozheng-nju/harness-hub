const HARNESS_LABELS = {
  codex: "Codex",
  openclaw: "OpenClaw",
  copilot: "Copilot",
  "claude-code": "Claude Code",
  claude: "Claude Code",
  antigravity: "反重力",
  muse: "Muse",
  gemini: "Gemini",
  ollama: "Ollama",
  demo: "Demo",
};

const DOC_TABS = [
  { key: "currentMd", docName: "current", label: "CURRENT.md · 现场快照与红线", remote: false },
  { key: "indexMd", docName: "index", label: "INDEX.md · 经验问题速查目录", remote: true },
  { key: "simMd", docName: "sim", label: "SIM.md · 演化问题与尝试全库", remote: true },
  { key: "robustMd", docName: "robust", label: "ROBUST.md · 防复发闭环规范", remote: false },
  { key: "transferMd", docName: "transfer", label: "TRANSFER.md · 跨端迁移协议", remote: false },
  { key: "staleMd", docName: "stale", label: "STALE.md · 已封禁过期口径", remote: false },
  { key: "skillsMd", docName: "skills", label: "SKILLS.md · 全量技能哈希目录", remote: false },
  { key: "cloudMd", docName: "cloud", label: "CLOUD.md · 云端安全共享策略", remote: true },
];

const DOC_PAGE_LIMIT = 400;

const kbState = {
  mounted: false,
  data: null,
  activeSubtab: "problems",
  activeDocKey: "currentMd",
  docCache: {},
  docReqSeq: 0,
  docLoadingKey: "",
  stateFilter: "all",
  expandedIds: new Set(),
  expandedGuardrailIds: new Set(),
  liveScanReport: null,
  scanHours: 26,
  searchTimer: null,
  sseRefreshTimer: null,
  loadSeq: 0,
  loadAbortController: null,
  deps: null,
};

function ensureStylesheet() {
  if (typeof document === "undefined") return;
  if (document.querySelector('link[href^="/kb-console.css"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/kb-console.css";
  document.head.appendChild(link);
}

function fmtShortIso(iso) {
  if (!iso) return "未知";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultEsc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function mountScaffold() {
  if (kbState.mounted) return;
  const pane = document.getElementById("view-kb");
  if (!pane) return;
  ensureStylesheet();

  pane.innerHTML = `
    <div class="page-container">
      <div class="kb-console-wrap">
        <div class="kb-header-bar">
          <div class="kb-header-copy">
            <h2>跨端统一记忆中心 · SIM v2</h2>
            <div class="kb-header-meta" id="kbHeaderMeta">
              <span>多端唯一权威源 (~/.harness-hub/memory)</span>
            </div>
          </div>
          <div class="kb-header-actions">
            <button class="kb-btn-primary" id="btnKbScanPreview" type="button">立即扫描错题预览</button>
            <button class="btn-subtle" id="btnRefreshSim" type="button">刷新统一知识库</button>
          </div>
        </div>

        <div class="kb-kpi-grid" id="kbKpiGrid"></div>

        <div class="kb-subtabs" id="kbSubtabs" role="tablist" aria-label="统一记忆视图切换">
          <button class="kb-subtab is-active" data-kb-tab="problems" type="button">
            <span>演化问题库</span>
            <span class="kb-subtab-count" id="kbCountProblems">0</span>
          </button>
          <button class="kb-subtab" data-kb-tab="guardrails" type="button">
            <span>常驻跨端红线</span>
            <span class="kb-subtab-count" id="kbCountGuardrails">0</span>
          </button>
          <button class="kb-subtab" data-kb-tab="native" type="button">
            <span>五端原生记忆</span>
            <span class="kb-subtab-count">5</span>
          </button>
          <button class="kb-subtab" data-kb-tab="docs" type="button">
            <span>跨端规范文档</span>
            <span class="kb-subtab-count" id="kbCountDocs">${DOC_TABS.length}</span>
          </button>
          <button class="kb-subtab" data-kb-tab="reflection" type="button">
            <span>每日错题复盘</span>
            <span class="kb-subtab-count" id="kbCountReflection">23:30</span>
          </button>
        </div>

        <div class="kb-subview is-active" id="kb-subview-problems">
          <div class="kb-filter-toolbar">
            <input type="search" id="kbSearchInput" class="filter-input kb-filter-search" placeholder="检索演化问题、别名、关键词、领域或脚本路径…" />
            <select id="kbDomainFilter" class="select-pill" aria-label="按领域筛选">
              <option value="all">全部领域</option>
            </select>
            <select id="kbStateFilter" class="select-pill" aria-label="按闭环状态筛选">
              <option value="all">全部状态</option>
              <option value="action_needed">待修复 (需补代码/实测)</option>
              <option value="observing">代码就绪 · 待观测</option>
              <option value="unresolved">全部未闭环 (待修复+待观测)</option>
              <option value="resolved">已闭环 ✓</option>
            </select>
            <select id="kbHarnessFilter" class="select-pill" aria-label="按适用端筛选">
              <option value="all">全部五端</option>
              <option value="codex">Codex</option>
              <option value="openclaw">OpenClaw</option>
              <option value="copilot">GitHub Copilot</option>
              <option value="claude-code">Claude Code</option>
              <option value="antigravity">反重力 Antigravity</option>
            </select>
          </div>
          <div class="kb-state-pills" id="kbStatePills"></div>
          <div class="kb-result-summary" id="kbResultSummary"></div>
          <div class="kb-cards-stack" id="kbEntriesList"></div>
        </div>

        <div class="kb-subview" id="kb-subview-guardrails">
          <div class="kb-guardrail-banner">
            <div>
              <strong>常驻跨端红线（Task Policy &amp; Transfer Guardrails）</strong>
              <div class="kb-entry-foot">
                <span>永久生效的跨会话安全边界与防呆铁律（并非待修复故障工单）；日常任务自动读取下方 CURRENT.md，跨端迁移按作用域执行。</span>
              </div>
            </div>
            <span class="kb-status-badge guardrail-ok">全部生效中 ✓</span>
          </div>
          <div class="kb-guardrail-grid" id="kbGuardrailsList"></div>
          <div class="kb-guardrail-current-head">CURRENT.md · 实时现场快照与常驻红线全文</div>
          <div class="kb-doc-card markdown-body" id="kbGuardrailCurrentMd">加载中…</div>
        </div>

        <div class="kb-subview" id="kb-subview-native">
          <div class="kb-native-grid" id="kbNativeGrid"></div>
        </div>

        <div class="kb-subview" id="kb-subview-docs">
          <div class="kb-doc-pills" id="kbDocPills"></div>
          <div class="kb-doc-card markdown-body" id="kbDocBody">加载中…</div>
          <div class="kb-doc-more-wrap" id="kbDocMoreWrap"></div>
        </div>

        <div class="kb-subview" id="kb-subview-reflection">
          <div class="kb-refl-banner" id="kbReflBanner"></div>
          <div id="kbLiveScanContainer"></div>
          <div class="kb-doc-card markdown-body" id="kbLatestReportBody"></div>
        </div>
      </div>
    </div>
  `;

  bindKbEvents();
  kbState.mounted = true;
}

function setSubtab(tabKey) {
  kbState.activeSubtab = tabKey;
  for (const btn of document.querySelectorAll("#kbSubtabs .kb-subtab")) {
    btn.classList.toggle("is-active", btn.dataset.kbTab === tabKey);
  }
  for (const view of document.querySelectorAll("#view-kb .kb-subview")) {
    view.classList.toggle("is-active", view.id === "kb-subview-" + tabKey);
  }
  if (tabKey === "docs") {
    renderDocsView();
  }
}

function bindKbEvents() {
  const subtabs = document.getElementById("kbSubtabs");
  subtabs?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-kb-tab]");
    if (!btn) return;
    setSubtab(btn.dataset.kbTab);
  });

  const searchEl = document.getElementById("kbSearchInput");
  searchEl?.addEventListener("input", () => {
    clearTimeout(kbState.searchTimer);
    kbState.searchTimer = setTimeout(() => {
      ensureKbLoaded({ silent: true });
    }, 170);
  });

  for (const id of ["kbDomainFilter", "kbHarnessFilter"]) {
    document.getElementById(id)?.addEventListener("change", () => {
      ensureKbLoaded({ silent: true });
    });
  }

  const stateFilterEl = document.getElementById("kbStateFilter");
  stateFilterEl?.addEventListener("change", () => {
    kbState.stateFilter = stateFilterEl.value || "all";
    renderProblemsView();
  });

  document.getElementById("kbStatePills")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-state-filter]");
    if (!btn) return;
    kbState.stateFilter = btn.dataset.stateFilter || "all";
    const sel = document.getElementById("kbStateFilter");
    if (sel) sel.value = kbState.stateFilter;
    renderProblemsView();
  });

  document.getElementById("kbEntriesList")?.addEventListener("click", (e) => {
    if (e.target.closest("a, button, input")) return;
    const summary = e.target.closest("[data-entry-toggle]");
    if (!summary) return;
    const id = summary.dataset.entryToggle;
    const card = summary.closest(".kb-entry-card");
    if (!card || !id) return;
    const willOpen = !card.classList.contains("is-open");
    card.classList.toggle("is-open", willOpen);
    if (willOpen) kbState.expandedIds.add(id);
    else kbState.expandedIds.delete(id);
  });

  document.getElementById("kbGuardrailsList")?.addEventListener("click", (e) => {
    if (e.target.closest("a, button, input")) return;
    const summary = e.target.closest("[data-guardrail-toggle]");
    if (!summary) return;
    const id = summary.dataset.guardrailToggle;
    const card = summary.closest(".kb-guardrail-card");
    if (!card || !id) return;
    const willOpen = !card.classList.contains("is-open");
    card.classList.toggle("is-open", willOpen);
    if (willOpen) kbState.expandedGuardrailIds.add(id);
    else kbState.expandedGuardrailIds.delete(id);
  });

  document.getElementById("kbDocPills")?.addEventListener("click", (e) => {
    const pill = e.target.closest("[data-doc-key]");
    if (!pill) return;
    kbState.activeDocKey = pill.dataset.docKey;
    renderDocsView();
  });

  document.getElementById("kbDocMoreWrap")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-doc-load-more]");
    if (!btn) return;
    const tab = DOC_TABS.find((d) => d.key === btn.dataset.docLoadMore);
    if (tab) {
      void fetchDocPage(tab, { append: true });
    }
  });

  document.getElementById("btnRefreshSim")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const { api, toast } = kbState.deps;
    btn.disabled = true;
    try {
      toast("正在刷新统一知识库 (build_sim.py)…");
      const res = await api("/api/kb/refresh", {
        method: "POST",
        body: JSON.stringify({ target: "sim" }),
      });
      await ensureKbLoaded({ silent: true });
      toast("统一知识库已刷新" + (res.output ? " · " + res.output.split("\n")[0] : ""));
    } catch (err) {
      toast("刷新失败：" + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  const triggerLiveScan = async (hours = 26) => {
    const btn = document.getElementById("btnKbScanPreview");
    const { api, toast } = kbState.deps;
    if (btn) btn.disabled = true;
    try {
      kbState.scanHours = hours;
      toast(`正在只读扫描最近 ${hours} 小时五端错题与漂移…`);
      const res = await api("/api/kb/scan", {
        method: "POST",
        body: JSON.stringify({ hours, dryRun: true }),
      });
      kbState.liveScanReport = res.report || res || null;
      setSubtab("reflection");
      renderReflectionView();
      const cnt =
        (res.report?.correction_threads?.length || 0) +
        (res.report?.failed_memory_extractions?.length || 0) +
        (res.report?.openclaw_failures?.length || 0);
      toast(res.report?.action_required ? `扫描完成：发现 ${cnt} 项待关注信号` : "扫描完成：五端状态干净，无新增未结异常");
    } catch (err) {
      toast("扫描失败：" + err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  document.getElementById("btnKbScanPreview")?.addEventListener("click", () => triggerLiveScan(26));
  document.getElementById("kbReflBanner")?.addEventListener("click", (e) => {
    const scanBtn = e.target.closest("[data-scan-hours]");
    if (scanBtn) triggerLiveScan(Number(scanBtn.dataset.scanHours) || 26);
  });
}

function populateDomainOptions(domains = []) {
  const sel = document.getElementById("kbDomainFilter");
  if (!sel) return;
  if (!Array.isArray(domains)) domains = domains && typeof domains === "object"
    ? Object.entries(domains).map(([domain, count]) => ({ domain, count })) : [];
  const esc = kbState.deps?.esc || defaultEsc;
  const current = sel.value || "all";
  const opts = ['<option value="all">全部领域</option>'];
  for (const item of domains) {
    const dom = String(item.domain || "");
    if (!dom) continue;
    const selected = dom === current ? " selected" : "";
    opts.push(`<option value="${esc(dom)}"${selected}>${esc(dom)} (${Number(item.count || 0)})</option>`);
  }
  sel.innerHTML = opts.join("");
}

function resolveNativeMemories(data) {
  if (!data || typeof data !== "object") return {};
  if (data.nativeMemoriesMap && typeof data.nativeMemoriesMap === "object") {
    return data.nativeMemoriesMap;
  }
  if (data.nativeMemories && !Array.isArray(data.nativeMemories) && typeof data.nativeMemories === "object") {
    return data.nativeMemories;
  }
  return {};
}

function renderHeaderAndKpis() {
  const esc = kbState.deps?.esc || defaultEsc;
  const data = kbState.data || {};
  const stats = data.stats || {};
  const fresh = data.freshness || {};
  const nm = resolveNativeMemories(data);
  const skillStats = stats.skillStats || stats.skills || {};
  const cov = stats.harnessCoverage || {};

  const metaEl = document.getElementById("kbHeaderMeta");
  if (metaEl) {
    const rawRoot = String(data.memoryDir || data.kbRoot || "").trim();
    const shortRoot = rawRoot
      ? rawRoot
          .replace(/^\/(?:Users|home)\/[^/]+(?=(\/|$))/, "~")
          .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~")
      : "";
    const chips = [
      ...(shortRoot ? [`<span class="kb-meta-chip" title="${esc(rawRoot)}">📂 ${esc(shortRoot)}</span>`] : []),
      `<span class="kb-meta-chip">刷新 ${esc(fmtShortIso(data.builtAt || fresh.checked_at))}</span>`,
    ];
    if (fresh.disk_avail_gib !== undefined) {
      chips.push(`<span class="kb-meta-chip">根卷余量 ${esc(fresh.disk_avail_gib)} GiB</span>`);
    }
    if (Number(skillStats.unlinkedDuplicates ?? 0) === 0) {
      chips.push(`<span class="kb-meta-chip ok">0 重复物理技能</span>`);
    }
    metaEl.innerHTML = chips.join("");
  }

  const harnessPills = ["codex", "openclaw", "copilot", "claude-code", "antigravity"]
    .map((h) => {
      const item = cov[h] || { confirmed: 0, partial: 0, regressed: 0 };
      const cls = item.regressed > 0 ? "regressed" : item.confirmed > 0 ? "confirmed" : "";
      const regSuffix = item.regressed ? " ✕" + item.regressed : "";
      return `<span class="kb-h-badge ${cls}" data-h="${h}" title="${esc(HARNESS_LABELS[h] || h)}: confirmed=${item.confirmed || 0}, partial=${item.partial || 0}, regressed=${item.regressed || 0}"><i></i>${esc(HARNESS_LABELS[h] || h)} ${item.confirmed || 0}${item.partial ? "+" + item.partial : ""}${regSuffix}</span>`;
    })
    .join("");

  const codexMem = nm.codex || {};
  const refl = nm.daily_reflection || {};

  const kpiEl = document.getElementById("kbKpiGrid");
  if (kpiEl) {
    const probTotal = Number(stats.problemCount ?? data.problemCount ?? 0);
    const resolvedCnt = Number(stats.resolvedCount ?? data.resolvedCount ?? 0);
    const actionCnt = Number(stats.actionNeededCount ?? data.actionNeededCount ?? 0);
    const obsCnt = Number(stats.observingCount ?? data.observingCount ?? 0);
    const guardCnt = Number(stats.guardrailCount ?? data.guardrailCount ?? 0);
    let probSub = "全部演化问题均已闭环 ✓";
    if (actionCnt > 0 || obsCnt > 0) {
      probSub = `${actionCnt} 待修复 · ${obsCnt} 代码就绪待观测`;
    }
    kpiEl.innerHTML = `
      <div class="kb-kpi-card">
        <div class="kb-kpi-label">演化问题闭环进度</div>
        <div class="kb-kpi-value">${resolvedCnt} / ${probTotal}</div>
        <div class="kb-kpi-sub">${probSub}</div>
      </div>
      <div class="kb-kpi-card">
        <div class="kb-kpi-label">常驻跨端红线</div>
        <div class="kb-kpi-value">${guardCnt} 条生效中</div>
        <div class="kb-kpi-sub">永久防呆铁律 · 归并 ${Number(stats.aliasCount ?? 0)} 组同源项</div>
      </div>
      <div class="kb-kpi-card">
        <div class="kb-kpi-label">五端实测矩阵 (已确认+部分)</div>
        <div class="kb-harness-mini-row">${harnessPills}</div>
      </div>
      <div class="kb-kpi-card">
        <div class="kb-kpi-label">跨端技能树对齐</div>
        <div class="kb-kpi-value">${Number(skillStats.total || 0)} 技能</div>
        <div class="kb-kpi-sub">${Number(skillStats.unlinkedDuplicates || 0)} 重复副本 · ${Number(skillStats.diverged || 0)} 按端分叉</div>
      </div>
      <div class="kb-kpi-card">
        <div class="kb-kpi-label">Codex 双轨记忆同源</div>
        <div class="kb-kpi-value">${Number(codexMem.notes_count || 0)} 偏好笔记</div>
        <div class="kb-kpi-sub">v1(${Number(codexMem.v1_rollout_count || 0)}) + v2(${Number(codexMem.v2_rollout_count || 0)}) 归档 · 软链 ${codexMem.notes_symlinked ? "✓" : "—"}</div>
      </div>
      <div class="kb-kpi-card">
        <div class="kb-kpi-label">每日 23:30 五端复盘</div>
        <div class="kb-kpi-value">${esc(refl.latest_report_name ? refl.latest_report_name.replace(".md", "") : "待运行")}</div>
        <div class="kb-kpi-sub">水位 ${esc(fmtShortIso(refl.last_run_at))}</div>
      </div>
    `;
  }

  const countEl = document.getElementById("kbCountProblems");
  if (countEl) {
    const probEntries = (data.entries || []).filter((e) => (e.entry_kind || "problem") === "problem");
    countEl.textContent = String(probEntries.length);
  }
  const guardCountEl = document.getElementById("kbCountGuardrails");
  if (guardCountEl) {
    const gLen = Array.isArray(data.guardrails)
      ? data.guardrails.length
      : Number(stats.guardrailCount ?? 0);
    guardCountEl.textContent = String(gLen);
  }
}

function renderAttemptItem(att) {
  const esc = kbState.deps?.esc || defaultEsc;
  const state = att.install_state || "active";
  const isSup = state === "superseded" || state === "reverted";
  const obs = att.observed || {};
  const prov = att.provenance || {};
  const fixed = Array.isArray(obs.fixed_targets) ? obs.fixed_targets : [];
  const missed = Array.isArray(obs.missed_targets) ? obs.missed_targets : [];
  const files = Array.isArray(att.files) ? att.files : [];
  const harnesses = Array.isArray(prov.harness) ? prov.harness.join(", ") : "";

  const targetHtml =
    fixed.length || missed.length
      ? `<div class="kb-target-chips">
          ${fixed.map((t) => `<span class="kb-target-chip fixed">✓ ${esc(t)}</span>`).join("")}
          ${missed.map((t) => `<span class="kb-target-chip missed">! ${esc(t)}</span>`).join("")}
        </div>`
      : "";

  const filesHtml = files.length
    ? `<div class="kb-target-chips">${files.slice(0, 6).map((f) => `<span class="kb-target-chip file">${esc(f)}</span>`).join("")}</div>`
    : "";

  return `
    <div class="kb-attempt-item ${isSup ? "is-superseded" : ""}">
      <div class="kb-attempt-top">
        <span><strong>${esc(att.id)}</strong> · ${esc(att.action || "add")} · ${esc((att.artifact?.kind || "") + ":" + (att.artifact?.ref || ""))}</span>
        <span>[${esc(state)}${att.superseded_by ? " → " + esc(att.superseded_by) : ""}] · 实测=${esc(obs.status || "unmeasured")}</span>
      </div>
      ${att.rationale ? `<div class="kb-attempt-row"><strong>改动理由：</strong>${esc(att.rationale)}</div>` : ""}
      ${att.predicted ? `<div class="kb-attempt-row"><strong>预期效果：</strong>${esc(att.predicted)}</div>` : ""}
      ${obs.summary ? `<div class="kb-attempt-row"><strong>实测结论：</strong>${esc(obs.summary)}</div>` : ""}
      ${targetHtml}
      ${obs.evidence ? `<div class="kb-attempt-row"><strong>核验依据：</strong><code>${esc(obs.evidence)}</code></div>` : ""}
      ${filesHtml}
      <div class="kb-entry-foot">
        <span>出处端：${esc(harnesses || "-")}</span>
        <span>模型：${esc(prov.model || "unspecified")}</span>
        <span>日期：${esc(prov.date || "-")}</span>
      </div>
    </div>
  `;
}

function renderProblemsView() {
  const esc = kbState.deps?.esc || defaultEsc;
  const allProblems = (kbState.data?.entries || []).filter(
    (e) => (e.entry_kind || "problem") === "problem"
  );
  const totalProblems = Number(kbState.data?.stats?.problemCount ?? kbState.data?.problemCount ?? allProblems.length);

  let cntResolved = 0;
  let cntObserving = 0;
  let cntAction = 0;
  for (const p of allProblems) {
    const st = p.resolutionState || (p.unresolved ? (p.latestStatus === "unmeasured" || p.latestStatus === "regressed" ? "action_needed" : "observing") : "resolved");
    if (st === "resolved") cntResolved++;
    else if (st === "action_needed") cntAction++;
    else cntObserving++;
  }

  const pillsEl = document.getElementById("kbStatePills");
  if (pillsEl) {
    const cur = kbState.stateFilter || "all";
    const pills = [
      { key: "all", label: `全部问题 (${allProblems.length})`, cls: "" },
      { key: "resolved", label: `已闭环 ✓ (${cntResolved})`, cls: "resolved" },
      { key: "observing", label: `代码就绪 · 待观测 (${cntObserving})`, cls: "observing", tip: "代码、单测与同步已落地，仅待开盘跑批、用户重启窗口或多日长跑观测" },
      { key: "action_needed", label: `待修复 (${cntAction})`, cls: "action-needed", tip: "尚有未实现门禁、未测项或回归需补齐" },
    ];
    pillsEl.innerHTML = pills
      .map(
        (p) => `<button type="button" class="kb-state-pill ${p.cls} ${cur === p.key ? "is-active" : ""}" data-state-filter="${p.key}" ${p.tip ? `title="${esc(p.tip)}"` : ""}>${esc(p.label)}</button>`
      )
      .join("");
  }

  const sf = kbState.stateFilter || "all";
  const entries = allProblems.filter((e) => {
    const st = e.resolutionState || (e.unresolved ? "observing" : "resolved");
    if (sf === "all") return true;
    if (sf === "unresolved") return Boolean(e.unresolved);
    return st === sf;
  });

  const summaryEl = document.getElementById("kbResultSummary");
  if (summaryEl) {
    summaryEl.innerHTML = `
      <span>当前显示 <strong>${entries.length}</strong> / ${totalProblems} 条演化问题（常驻红线已独立至「常驻跨端红线」页签；点击任意卡片可展开完整 SIM v2 演化链）</span>
    `;
  }

  const listEl = document.getElementById("kbEntriesList");
  if (!listEl) return;

  if (!entries.length) {
    listEl.innerHTML = `<div class="kb-empty-state">当前筛选下没有演化问题（可切换上方状态胶囊查看其他状态条目）。</div>`;
    return;
  }

  listEl.innerHTML = entries
    .map((e) => {
      const isOpen = kbState.expandedIds.has(e.id);
      const tm = e.transfer_mode || "direct";
      const resState = e.resolutionState || (e.unresolved ? (e.latestStatus === "unmeasured" || e.latestStatus === "regressed" ? "action_needed" : "observing") : "resolved");
      const statusBadge = resState === "resolved"
        ? `<span class="kb-status-badge resolved">已闭环 ✓</span>`
        : resState === "action_needed"
        ? `<span class="kb-status-badge action-needed">待修复 (${esc(e.latestStatus)})</span>`
        : `<span class="kb-status-badge observing" title="代码与回归校验已落地，等待实盘跑批窗口或长跑观测确认">代码就绪 · 待观测</span>`;

      const hChips = [
        ...(e.verifiedHarnesses || []).map(
          (h) => `<span class="kb-h-badge confirmed" data-h="${esc(h)}"><i></i>${esc(HARNESS_LABELS[h] || h)} ✓</span>`
        ),
        ...(e.partialHarnesses || []).map(
          (h) => `<span class="kb-h-badge" data-h="${esc(h)}"><i></i>${esc(HARNESS_LABELS[h] || h)} ◐</span>`
        ),
        ...(e.regressedHarnesses || []).map(
          (h) => `<span class="kb-h-badge regressed" data-h="${esc(h)}"><i></i>${esc(HARNESS_LABELS[h] || h)} ✕</span>`
        ),
      ].join("");

      const targets = Array.isArray(e.unresolvedTargets) ? e.unresolvedTargets : [];
      let pendingStripHtml = "";
      if (resState !== "resolved") {
        const prefixLabel = resState === "action_needed" ? "⚠️ 待修复/补测项：" : "⏳ 待观测核验项：";
        const chipsBody = targets.length
          ? targets.map((t) => `<span class="kb-pending-chip">${esc(t)}</span>`).join("")
          : `<span class="kb-pending-note">${esc((e.latestSummary || "等待下一轮运行或独立会话实测回填").slice(0, 110))}</span>`;
        pendingStripHtml = `<div class="kb-pending-strip ${resState === "action_needed" ? "is-urgent" : ""}"><span class="kb-pending-label">${prefixLabel}</span>${chipsBody}</div>`;
      }
      const aliasHint =
        Array.isArray(e.aliasesList) && e.aliasesList.length
          ? `<span>合并别名：${esc(e.aliasesList.join(", "))}</span>`
          : "";

      const attempts = Array.isArray(e.attempts) ? [...e.attempts].reverse() : [];
      const timelineHtml = attempts.length
        ? `<div class="kb-timeline">${attempts.map(renderAttemptItem).join("")}</div>`
        : `<div class="kb-attempt-row">本条为跨端常驻守护红线（适用范围：<code>${esc(e.scope || "shared")}</code>，迁移策略：<code>${esc(tm)}</code>）。</div>`;

      return `
        <div class="kb-entry-card ${isOpen ? "is-open" : ""}">
          <div class="kb-entry-summary" data-entry-toggle="${esc(e.id)}">
            <div class="kb-entry-head">
              <div class="kb-entry-tags">
                <span class="kb-entry-id">#${esc(e.id)}</span>
                <span class="kb-pill domain">${esc(e.domain || "shared")}</span>
                <span class="kb-pill tm-${esc(tm)}">transfer:${esc(tm)}</span>
                ${e.scope && e.scope !== "shared" ? `<span class="kb-pill">scope:${esc(e.scope)}</span>` : ""}
                ${hChips}
              </div>
              <div class="kb-entry-tags">
                ${statusBadge}
                <span class="kb-chevron">▾</span>
              </div>
            </div>
            <div class="kb-entry-problem">${esc(e.problem)}</div>
            ${pendingStripHtml}
            <div class="kb-entry-foot">
              <span>${Number(e.attemptCount || 0)} 次演化记录</span>
              ${e.latestDate ? `<span>最近更新：${esc(e.latestDate)}</span>` : ""}
              ${aliasHint}
            </div>
          </div>
          <div class="kb-entry-detail">
            ${timelineHtml}
          </div>
        </div>
      `;
    })
    .join("");
}

function renderGuardrailsView() {
  const listEl = document.getElementById("kbGuardrailsList");
  const curMdEl = document.getElementById("kbGuardrailCurrentMd");
  if (!listEl || !curMdEl) return;
  const esc = kbState.deps?.esc || defaultEsc;
  const renderMarkdown = kbState.deps?.renderMarkdown || ((s) => esc(s));
  const rawGuardrails = Array.isArray(kbState.data?.guardrails)
    ? kbState.data.guardrails
    : (kbState.data?.entries || []).filter((e) => e.entry_kind === "guardrail");

  if (!rawGuardrails.length) {
    listEl.innerHTML = `<div class="kb-empty-state">暂无结构化常驻红线条目。</div>`;
  } else {
    listEl.innerHTML = rawGuardrails
      .map((g) => {
        const isOpen = kbState.expandedGuardrailIds.has(g.id);
        const tm = g.transfer_mode || "direct";
        const meta = g.guardrailMeta || {
          variant: g.scope && g.scope !== "shared" ? "scoped" : "shared",
          label: g.scope && g.scope !== "shared" ? `${g.scope} 专属边界 · 生效中` : "五端通用铁律 · 生效中",
        };
        const metaLabel =
          typeof meta.label === "object" && meta.label
            ? meta.label.zh || meta.label.en || "常驻红线"
            : meta.label || "常驻红线";
        const attempts = Array.isArray(g.attempts) ? [...g.attempts].reverse() : [];
        const detailBody = attempts.length
          ? `<div class="kb-timeline">${attempts.map(renderAttemptItem).join("")}</div>`
          : `<div class="kb-attempt-row">适用范围：<code>${esc(g.scope || "shared")}</code> · 迁移模式：<code>${esc(tm)}</code></div>`;
        return `
          <div class="kb-guardrail-card ${isOpen ? "is-open" : ""}">
            <div class="kb-entry-summary" data-guardrail-toggle="${esc(g.id)}">
              <div class="kb-entry-head">
                <div class="kb-entry-tags">
                  <span class="kb-entry-id">#${esc(g.id)}</span>
                  <span class="kb-pill domain">${esc(g.domain || "shared")}</span>
                  <span class="kb-pill tm-${esc(tm)}">transfer:${esc(tm)}</span>
                </div>
                <div class="kb-entry-tags">
                  <span class="kb-status-badge guardrail-${esc(meta.variant)}">${esc(metaLabel)}</span>
                  <span class="kb-chevron">▾</span>
                </div>
              </div>
              <div class="kb-entry-problem">${esc(g.problem)}</div>
              ${g.latestSummary ? `<div class="kb-guardrail-summary">${esc(g.latestSummary)}</div>` : ""}
              <div class="kb-entry-foot">
                ${g.latestArtifactRef ? `<span>规则载体：${esc(g.latestArtifactRef)}</span>` : ""}
                ${g.latestDate ? `<span>确认日期：${esc(g.latestDate)}</span>` : ""}
              </div>
            </div>
            <div class="kb-entry-detail">${detailBody}</div>
          </div>
        `;
      })
      .join("");
  }

  const currentMd = kbState.data?.docs?.currentMd || kbState.data?.currentMd || "";
  curMdEl.innerHTML = currentMd ? renderMarkdown(currentMd) : "<p>暂无 CURRENT.md 内容。</p>";
  kbState.deps?.hydrateMermaidBlocks?.(curMdEl)?.catch?.(() => {});
}

function renderNativeMemoriesView() {
  const grid = document.getElementById("kbNativeGrid");
  if (!grid) return;
  const esc = kbState.deps?.esc || defaultEsc;
  const renderMarkdown = kbState.deps?.renderMarkdown || ((s) => esc(s));
  const nm = resolveNativeMemories(kbState.data);

  const codex = nm.codex || {};
  const oc = nm.openclaw || {};
  const cp = nm.copilot || {};
  const agy = nm.antigravity || {};
  const claude = nm.claude_code || {};

  const codexNotesHtml = (codex.notes || [])
    .map(
      (n) => `
      <details class="kb-native-fold">
        <summary><span>📌 ${esc(n.name)}</span><span class="kb-pill">${esc(fmtShortIso(n.updated_at))}</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(n.content || "")}</div>
      </details>`
    )
    .join("");

  const ocAgentsHtml = (oc.agent_memories || [])
    .map(
      (a) => `
      <details class="kb-native-fold">
        <summary><span>🤖 ${esc(a.agent)}</span><span class="kb-pill">${esc(fmtShortIso(a.updated_at))}</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(a.excerpt || "")}</div>
      </details>`
    )
    .join("");

  const cpCheckpointsHtml = (cp.recent_checkpoints || [])
    .map(
      (c) => `
      <div class="kb-checkpoint-item">
        <div class="cp-top"><span>#${Number(c.id)} · ${esc(c.title)}</span><span>${esc(String(c.created_at || "").slice(0, 16))}</span></div>
        <div>${esc(c.summary || "")}</div>
      </div>`
    )
    .join("");

  const agyConvHtml = (agy.recent_conversations || [])
    .map(
      (c) => `
      <div class="kb-checkpoint-item">
        <div class="cp-top"><span>${esc(c.title || c.id)}</span><span>${esc(String(c.updated_at || "").slice(0, 16))}</span></div>
        <div class="kb-entry-foot"><span>ID: ${esc(String(c.id).slice(0, 8))}</span><span>状态: ${esc(c.status || "idle")}</span></div>
      </div>`
    )
    .join("");

  grid.innerHTML = `
    <div class="kb-native-card">
      <div class="kb-native-head">
        <div class="kb-native-title"><span class="kb-h-badge confirmed" data-h="codex"><i></i>Codex</span> 双轨记忆与显式笔记</div>
        <span class="kb-pill">ad_hoc 软链同源: ${codex.notes_symlinked ? "已打通 ✓" : "独立"}</span>
      </div>
      <div class="kb-entry-foot">
        <span>v1 归档: ${Number(codex.v1_rollout_count || 0)} 篇 (${esc(fmtShortIso(codex.v1_updated_at))})</span>
        <span>v2 归档: ${Number(codex.v2_rollout_count || 0)} 篇 (${esc(fmtShortIso(codex.v2_updated_at))})</span>
      </div>
      ${codexNotesHtml || '<div class="kb-attempt-row">暂无显式全局偏好笔记</div>'}
      <details class="kb-native-fold">
        <summary><span>查看 Codex 主会话注入摘要 (v1 memory_summary.md)</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(codex.v1_summary_excerpt || "")}</div>
      </details>
      <details class="kb-native-fold">
        <summary><span>查看 Codex v2 扩展记忆摘要 (memories_v2)</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(codex.v2_summary_excerpt || "")}</div>
      </details>
    </div>

    <div class="kb-native-card">
      <div class="kb-native-head">
        <div class="kb-native-title"><span class="kb-h-badge confirmed" data-h="openclaw"><i></i>OpenClaw</span> 多专职 Agent 记忆库</div>
        <span class="kb-pill">${Number(oc.agent_memory_count || 0)} 个专职记忆库</span>
      </div>
      <details class="kb-native-fold" open>
        <summary><span>主工作区路由记忆 (workspace/MEMORY.md)</span><span class="kb-pill">${esc(fmtShortIso(oc.workspace_memory_updated_at))}</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(oc.workspace_memory_excerpt || "")}</div>
      </details>
      ${ocAgentsHtml}
    </div>

    <div class="kb-native-card">
      <div class="kb-native-head">
        <div class="kb-native-title"><span class="kb-h-badge confirmed" data-h="copilot"><i></i>GitHub Copilot</span> 会话库与结构化检查点</div>
        <span class="kb-pill">${Number(cp.session_count || 0)} 个历史会话</span>
      </div>
      <div class="kb-checkpoint-list">${cpCheckpointsHtml || '<div class="kb-attempt-row">暂无检查点</div>'}</div>
      ${
        cp.tool_pitfalls
          ? `<details class="kb-native-fold">
              <summary><span>VS Code Copilot 记忆规则 (tool-pitfalls.md)</span></summary>
              <div class="kb-fold-body markdown-body">${renderMarkdown(cp.tool_pitfalls)}</div>
            </details>`
          : ""
      }
    </div>

    <div class="kb-native-card">
      <div class="kb-native-head">
        <div class="kb-native-title">
          <span class="kb-h-badge confirmed" data-h="antigravity"><i></i>反重力</span>
          <span class="kb-h-badge confirmed" data-h="claude-code"><i></i>Claude</span>
          全局规则与近期会话
        </div>
        <span class="kb-pill">反重力 ${Number(agy.conversation_count || 0)} 顶层会话</span>
      </div>
      <div class="kb-checkpoint-list">${agyConvHtml || '<div class="kb-attempt-row">暂无反重力会话摘要</div>'}</div>
      <details class="kb-native-fold">
        <summary><span>反重力全局指令 (~/.gemini/GEMINI.md)</span><span class="kb-pill">${esc(fmtShortIso(agy.instructions_updated_at))}</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(agy.instructions || "")}</div>
      </details>
      <details class="kb-native-fold">
        <summary><span>Claude Code 全局指令 (~/.claude/CLAUDE.md)</span><span class="kb-pill">${esc(fmtShortIso(claude.instructions_updated_at))}</span></summary>
        <div class="kb-fold-body markdown-body">${renderMarkdown(claude.instructions || "")}</div>
      </details>
    </div>
  `;
}

async function fetchDocPage(tab, { append = false } = {}) {
  if (!tab || !kbState.deps?.api) return;
  const existing = kbState.docCache[tab.key];
  const offset = append && existing ? existing.loadedLines : 0;
  const reqId = ++kbState.docReqSeq;
  kbState.docLoadingKey = tab.key;
  renderDocsView({ skipAutoFetch: true });

  try {
    const qs = new URLSearchParams({
      offset: String(offset),
      limit: String(DOC_PAGE_LIMIT),
    });
    const page = await kbState.deps.api("/api/kb/doc/" + encodeURIComponent(tab.docName) + "?" + qs.toString());
    if (reqId !== kbState.docReqSeq) return;
    const returned = Number(page?.returnedLines ?? (page?.content ? String(page.content).split(/\r?\n/).length : 0));
    const total = Number(page?.totalLines ?? returned);
    if (append && existing) {
      kbState.docCache[tab.key] = {
        file: page?.file || existing.file || tab.docName,
        content: existing.content
          ? existing.content + (page?.content ? "\n" + page.content : "")
          : String(page?.content || ""),
        loadedLines: existing.loadedLines + returned,
        totalLines: Math.max(existing.totalLines, total),
        truncated: Boolean(page?.truncated),
      };
    } else {
      kbState.docCache[tab.key] = {
        file: page?.file || tab.docName,
        content: String(page?.content || ""),
        loadedLines: returned,
        totalLines: total,
        truncated: Boolean(page?.truncated),
      };
    }
  } catch (err) {
    if (reqId !== kbState.docReqSeq) return;
    if (err?.message !== "AUTH_REQUIRED") {
      kbState.deps.toast?.("加载规范文档失败：" + (err?.message || String(err)));
    }
  } finally {
    if (reqId === kbState.docReqSeq) {
      kbState.docLoadingKey = "";
      renderDocsView({ skipAutoFetch: true });
    }
  }
}

function renderDocsView({ skipAutoFetch = false } = {}) {
  const pillsEl = document.getElementById("kbDocPills");
  const bodyEl = document.getElementById("kbDocBody");
  const moreEl = document.getElementById("kbDocMoreWrap");
  if (!pillsEl || !bodyEl) return;
  const esc = kbState.deps?.esc || defaultEsc;
  const renderMarkdown = kbState.deps?.renderMarkdown || ((s) => esc(s));
  const docs = kbState.data?.docs || { currentMd: kbState.data?.currentMd || "" };

  pillsEl.innerHTML = DOC_TABS.map(
    (d) =>
      `<button type="button" class="kb-doc-pill ${kbState.activeDocKey === d.key ? "is-active" : ""}" data-doc-key="${d.key}">${esc(d.label)}</button>`
  ).join("");

  const activeTab = DOC_TABS.find((d) => d.key === kbState.activeDocKey) || DOC_TABS[0];
  const cachedPage = kbState.docCache[activeTab.key];

  if (
    !skipAutoFetch &&
    activeTab.remote &&
    !cachedPage &&
    kbState.docLoadingKey !== activeTab.key &&
    kbState.activeSubtab === "docs"
  ) {
    void fetchDocPage(activeTab, { append: false });
  }

  let md = "";
  if (cachedPage) {
    md = cachedPage.content || "暂无文档内容";
  } else if (kbState.docLoadingKey === activeTab.key && !docs[activeTab.key]) {
    md = "正在按页加载文档…";
  } else {
    md = docs[activeTab.key] || "暂无文档内容";
  }

  bodyEl.innerHTML = renderMarkdown(md);
  kbState.deps?.hydrateMermaidBlocks?.(bodyEl)?.catch?.(() => {});

  if (moreEl) {
    if (cachedPage?.truncated) {
      const busy = kbState.docLoadingKey === activeTab.key;
      const rem = Math.max(0, cachedPage.totalLines - cachedPage.loadedLines);
      moreEl.innerHTML = `<button type="button" class="btn-subtle kb-doc-load-more" data-doc-load-more="${esc(activeTab.key)}" ${busy ? "disabled" : ""}>${busy ? "正在加载…" : `加载更多行（已显示 ${cachedPage.loadedLines}/${cachedPage.totalLines} 行，剩余 ${rem} 行）`}</button>`;
    } else {
      moreEl.innerHTML = "";
    }
  }
}

function renderReflectionView() {
  const bannerEl = document.getElementById("kbReflBanner");
  const liveEl = document.getElementById("kbLiveScanContainer");
  const reportEl = document.getElementById("kbLatestReportBody");
  if (!bannerEl || !liveEl || !reportEl) return;

  const esc = kbState.deps?.esc || defaultEsc;
  const renderMarkdown = kbState.deps?.renderMarkdown || ((s) => esc(s));
  const refl = resolveNativeMemories(kbState.data).daily_reflection || {};

  bannerEl.innerHTML = `
    <div>
      <strong>每日 23:30 五端错题与记忆漏提自动巡检 (automation-2)</strong>
      <div class="kb-entry-foot">
        <span>覆盖：Codex · 反重力 Antigravity · OpenClaw · GitHub Copilot · Claude Code</span>
        <span>上次水位：${esc(refl.last_run_at || "未记录")}</span>
      </div>
    </div>
    <div class="kb-header-actions">
      <button type="button" class="btn-subtle" data-scan-hours="26">只读扫描近 26h</button>
      <button type="button" class="btn-subtle" data-scan-hours="72">只读扫描近 72h</button>
    </div>
  `;

  if (kbState.liveScanReport) {
    const rep = kbState.liveScanReport;
    const corr = rep.correction_threads || [];
    const fmem = rep.failed_memory_extractions || [];
    const ocf = rep.openclaw_failures || [];
    const drift = rep.kb_drift || {};
    const promos = rep.learning_promotions || [];
    const escalations = rep.hard_gate_escalations || [];
    const newlyDiv = drift.newly_diverged_skills || [];
    const unlinked = drift.unlinked_copy_skills || [];

    liveEl.innerHTML = `
      <div class="kb-scan-box">
        <div class="kb-entry-head">
          <strong>实时只读扫描预览（窗口：${esc(rep.window_start || "")} → ${esc(rep.generated_at || "")}，不推进线上水位）</strong>
          <span class="kb-status-badge ${rep.action_required ? "observing" : "resolved"}">
            ${rep.action_required ? "发现待复盘信号" : "无新增未结异常 ✓"}
          </span>
        </div>
        <div class="kb-entry-foot">
          <span>纠错/报错会话：${corr.length}</span>
          <span>记忆漏提会话：${fmem.length}</span>
          <span>OpenClaw 任务异常组：${ocf.length}</span>
          <span>经验晋升候选：${promos.length}</span>
          <span>新增分叉技能：${newlyDiv.length}</span>
          <span>未软链重复技能：${unlinked.length}</span>
        </div>
        ${escalations
          .map(
            (escItem) => `
          <div class="kb-escalation-item">
            <strong>⚠️ 硬门禁升级 (${esc(escItem.kind || escItem.level || "high")})：</strong>${esc(escItem.reason || escItem.summary || JSON.stringify(escItem))}
          </div>`
          )
          .join("")}
        ${promos
          .map(
            (pr) => `
          <div class="kb-checkpoint-item">
            <div class="cp-top"><span>[经验晋升候选] ${esc(pr.pattern_key || pr.area || pr.id || "pattern")}</span><span>出现 ${Number(pr.count || 1)} 次</span></div>
            <div>${esc(pr.summary || pr.title || "")}</div>
          </div>`
          )
          .join("")}
        ${corr
          .map(
            (t) => `
          <div class="kb-checkpoint-item">
            <div class="cp-top"><span>[${esc(t.harness || "codex")}] ${esc(t.title)} (${esc(t.domain || "general")})</span><span>${esc(t.updated_at || "")}</span></div>
            <div>标签：${esc((t.friction_tags || []).join(", ") || "turn_error")} · 轮次报错：${Number(t.failed_turn_count || 0)}</div>
          </div>`
          )
          .join("")}
        ${fmem
          .map(
            (fm) => `
          <div class="kb-checkpoint-item">
            <div class="cp-top"><span>[记忆超限抢救] ${esc(fm.title || fm.thread_id)}</span><span>tokens=${Number(fm.tokens_used || 0)}</span></div>
            <div>原因：${esc(fm.error || "")}</div>
            ${fm.budgeted_rescue_digest ? `<details class="kb-native-fold"><summary><span>查看预算化抢救摘要</span></summary><div class="kb-fold-body markdown-body">${renderMarkdown(fm.budgeted_rescue_digest)}</div></details>` : ""}
          </div>`
          )
          .join("")}
        ${ocf
          .map(
            (o) => {
              const recLabel = o.business_lineage_verified
                ? "业务与消费者血缘已核实 ✓"
                : o.recovered_after_failure
                ? "仅外层调度回执恢复 · 待核业务产物"
                : "尚未见恢复 !";
              return `
          <div class="kb-checkpoint-item">
            <div class="cp-top"><span>[OpenClaw] ${esc(o.name)} (失败 ${Number(o.count || 0)} 次)</span><span>${esc(recLabel)}</span></div>
            <div>${esc(o.latest_error || "")}</div>
            ${o.business_evidence ? `<div class="kb-entry-foot"><span>业务凭证：${esc(o.business_evidence)}</span></div>` : ""}
          </div>`;
            }
          )
          .join("")}
      </div>
    `;
  } else {
    liveEl.innerHTML = "";
  }

  reportEl.innerHTML = refl.latest_report_md
    ? renderMarkdown(refl.latest_report_md)
    : "<p>暂无历史复盘归档报告。</p>";
  kbState.deps?.hydrateMermaidBlocks?.(reportEl)?.catch?.(() => {});
}

function isKbConsoleOpen() {
  if (typeof kbState.deps?.isOpen === "function") {
    return Boolean(kbState.deps.isOpen());
  }
  if (typeof document === "undefined") return false;
  const pane = document.getElementById("view-kb");
  return Boolean(pane && pane.classList.contains("is-active"));
}

export function handleMemorySseEvent(evt) {
  if (!evt || evt.type !== "memory.updated") return false;
  kbState.docCache = {};
  if (!isKbConsoleOpen()) return false;
  clearTimeout(kbState.sseRefreshTimer);
  kbState.sseRefreshTimer = setTimeout(() => {
    kbState.sseRefreshTimer = null;
    if (isKbConsoleOpen()) {
      void ensureKbLoaded({ silent: true });
    }
  }, 150);
  return true;
}

export function initMemoryConsole(deps) {
  kbState.deps = deps;
  mountScaffold();
}

export async function ensureKbLoaded({ silent = false } = {}) {
  if (!kbState.deps) return null;
  mountScaffold();
  const { api, toast } = kbState.deps;

  const search = (document.getElementById("kbSearchInput")?.value || "").trim();
  const domain = document.getElementById("kbDomainFilter")?.value || "all";
  const harness = document.getElementById("kbHarnessFilter")?.value || "all";

  const qs = new URLSearchParams();
  qs.set("kind", "problem");
  if (search) qs.set("search", search);
  if (domain && domain !== "all") qs.set("domain", domain);
  if (harness && harness !== "all") qs.set("harness", harness);

  const reqId = ++kbState.loadSeq;
  if (kbState.loadAbortController) {
    try {
      kbState.loadAbortController.abort();
    } catch {}
  }
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  kbState.loadAbortController = controller;

  try {
    const data = await api(
      "/api/kb" + (qs.toString() ? "?" + qs.toString() : ""),
      controller ? { signal: controller.signal } : {}
    );
    if (reqId !== kbState.loadSeq) return kbState.data;
    kbState.data = data;
    kbState.docCache = {};
    populateDomainOptions(data.stats?.problemDomains || data.stats?.domains || []);
    renderHeaderAndKpis();
    renderProblemsView();
    renderGuardrailsView();
    renderNativeMemoriesView();
    renderDocsView();
    renderReflectionView();
    return data;
  } catch (err) {
    if (reqId !== kbState.loadSeq || err?.name === "AbortError" || controller?.signal?.aborted) {
      return kbState.data;
    }
    if (!silent && err.message !== "AUTH_REQUIRED") {
      toast?.("加载统一记忆失败：" + err.message);
    }
    return kbState.data;
  } finally {
    if (kbState.loadAbortController === controller) {
      kbState.loadAbortController = null;
    }
  }
}

