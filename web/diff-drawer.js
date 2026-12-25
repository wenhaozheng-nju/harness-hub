// On-demand Git Workspace Diff Drawer with Orca-style "Annotate AI Diff".
// Never polls; fetches GET /api/workspace/diff strictly on demand with AbortController.

import { buildDiffAnnotationPrompt } from "./orca-ux.js";
export { buildDiffAnnotationPrompt };

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unquoteGitPath(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s.replace(/^[ab]\//, "");
}

export function parseUnifiedDiff(rawDiff) {
  const src = String(rawDiff || "").replace(/\r\n/g, "\n");
  if (!src.trim()) return [];

  const lines = src.split("\n");
  const files = [];
  let cur = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (fallbackName = "") => {
    if (!cur) {
      cur = {
        file: fallbackName || "(diff)",
        oldFile: "",
        newFile: "",
        isBinary: false,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      files.push(cur);
    }
    return cur;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git (?:"([^"]+)"|(\S+)) (?:"([^"]+)"|(\S+))/);
      const oldP = m ? unquoteGitPath(m[1] || m[2] || "") : "";
      const newP = m ? unquoteGitPath(m[3] || m[4] || "") : "";
      cur = {
        file: newP && newP !== "/dev/null" ? newP : oldP || "(diff)",
        oldFile: oldP,
        newFile: newP,
        isBinary: false,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      files.push(cur);
      oldLine = 0;
      newLine = 0;
      continue;
    }

    if (line.startsWith("--- ")) {
      const f = ensureFile();
      const p = line.slice(4).trim();
      if (p !== "/dev/null") {
        f.oldFile = unquoteGitPath(p);
        if (!f.file || f.file === "(diff)") f.file = f.oldFile;
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const f = ensureFile();
      const p = line.slice(4).trim();
      if (p !== "/dev/null") {
        f.newFile = unquoteGitPath(p);
        f.file = f.newFile;
      } else if (f.oldFile) {
        f.file = f.oldFile;
      }
      continue;
    }

    if (
      line.startsWith("index ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ")
    ) {
      continue;
    }

    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      const f = ensureFile();
      f.isBinary = true;
      f.lines.push({
        type: "meta",
        oldLine: null,
        newLine: null,
        line: null,
        side: "meta",
        code: line,
      });
      continue;
    }

    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunkMatch) {
      const f = ensureFile();
      oldLine = Number(hunkMatch[1]) || 0;
      newLine = Number(hunkMatch[2]) || 0;
      f.lines.push({
        type: "hunk",
        oldLine: null,
        newLine: null,
        line: null,
        side: "hunk",
        code: line,
      });
      continue;
    }

    if (!cur) continue;

    if (line.startsWith("+")) {
      const ln = newLine++;
      cur.additions += 1;
      cur.lines.push({
        type: "add",
        oldLine: null,
        newLine: ln,
        line: ln,
        side: "add",
        code: line.slice(1),
      });
    } else if (line.startsWith("-")) {
      const ln = oldLine++;
      cur.deletions += 1;
      cur.lines.push({
        type: "del",
        oldLine: ln,
        newLine: null,
        line: ln,
        side: "del",
        code: line.slice(1),
      });
    } else if (line.startsWith("\\ No newline")) {
      cur.lines.push({
        type: "meta",
        oldLine: null,
        newLine: null,
        line: null,
        side: "meta",
        code: line,
      });
    } else if (line.startsWith(" ") || (line === "" && i < lines.length - 1)) {
      const oLn = oldLine++;
      const nLn = newLine++;
      cur.lines.push({
        type: "context",
        oldLine: oLn,
        newLine: nLn,
        line: nLn,
        side: "context",
        code: line.startsWith(" ") ? line.slice(1) : "",
      });
    }
  }

  return files;
}

function statusClass(status) {
  const s = String(status || "M").toUpperCase();
  if (s === "A" || s === "?") return "is-add";
  if (s === "D") return "is-del";
  if (s === "R" || s === "C") return "is-rename";
  if (s === "U") return "is-conflict";
  return "is-mod";
}

function annotationAnchorKey(file, line, side) {
  return String(file || "") + "::" + String(line ?? "file") + "::" + String(side || "");
}

export function createDiffDrawer(opts = {}) {
  const {
    mountEl,
    api,
    onSendAnnotations,
    onInsertAnnotations,
    toast,
  } = opts;

  let openState = false;
  let currentCwd = "";
  let currentMeta = {};
  let selectedFile = "";
  let payload = null;
  let parsedFiles = [];
  let loading = false;
  let errorMsg = "";
  let wrapLines = false;
  let sidebarCollapsed = false;
  let annotations = [];
  let activeComposer = null; // { file, line, side, code, editId? }
  let reqSeq = 0;
  let abortCtrl = null;

  async function fetchDiff({ file = selectedFile } = {}) {
    if (!currentCwd || typeof api !== "function") return;
    const mySeq = ++reqSeq;
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
    }
    abortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    selectedFile = String(file || "");
    loading = true;
    errorMsg = "";
    render();

    const qs = new URLSearchParams();
    qs.set("cwd", currentCwd);
    if (selectedFile) qs.set("file", selectedFile);

    try {
      const res = await api(
        "/api/workspace/diff?" + qs.toString(),
        abortCtrl ? { signal: abortCtrl.signal } : {}
      );
      if (mySeq !== reqSeq) return;
      payload = res;
      parsedFiles = parseUnifiedDiff(res?.diff || "");
      loading = false;
      render();
    } catch (err) {
      if (mySeq !== reqSeq || err?.name === "AbortError") return;
      loading = false;
      errorMsg = err?.message || "读取工作区 Diff 失败";
      render();
    }
  }

  function getAnnotationsForAnchor(file, line, side) {
    const key = annotationAnchorKey(file, line, side);
    return annotations.filter((a) => annotationAnchorKey(a.file, a.line, a.side) === key);
  }

  function countAnnotationsForFile(file) {
    return annotations.filter((a) => a.file === file).length;
  }

  function saveAnnotation(comment) {
    const clean = String(comment || "").trim();
    if (!clean || !activeComposer) return;
    if (activeComposer.editId) {
      const existing = annotations.find((a) => a.id === activeComposer.editId);
      if (existing) existing.comment = clean;
    } else {
      annotations.push({
        id: "ann_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
        file: activeComposer.file,
        line: activeComposer.line,
        side: activeComposer.side,
        code: activeComposer.code || "",
        comment: clean,
      });
    }
    activeComposer = null;
    render();
  }

  function removeAnnotation(id) {
    annotations = annotations.filter((a) => a.id !== id);
    if (activeComposer?.editId === id) activeComposer = null;
    render();
  }

  function renderInlineComposerHtml(target) {
    const existing = target.editId ? annotations.find((a) => a.id === target.editId) : null;
    const lineLabel = Number.isFinite(target.line) ? "L" + target.line : "文件批注";
    return (
      '<div class="dd-inline-composer" data-dd-composer="1">' +
      '<div class="dd-composer-head">' +
      '<span>批注 · <code>' +
      escHtml(target.file) +
      "</code> " +
      escHtml(lineLabel) +
      "</span>" +
      "</div>" +
      '<textarea class="dd-composer-ta" id="ddAnnotateInput" rows="2" placeholder="输入你希望 Agent 修改的具体要求…（⌘↵ 保存）">' +
      escHtml(existing ? existing.comment : "") +
      "</textarea>" +
      '<div class="dd-composer-actions">' +
      '<button type="button" class="dd-btn" data-dd-cancel-note="1">取消</button>' +
      '<button type="button" class="dd-btn dd-btn-primary" data-dd-save-note="1">保存批注</button>' +
      "</div>" +
      "</div>"
    );
  }

  function renderNoteCardsHtml(notes) {
    if (!notes.length) return "";
    return notes
      .map(
        (n) =>
          '<div class="dd-note-card" data-dd-note-id="' +
          escHtml(n.id) +
          '">' +
          '<div class="dd-note-body">' +
          '<span class="dd-note-badge">' +
          (Number.isFinite(n.line) ? "L" + n.line : "文件") +
          "</span>" +
          '<span class="dd-note-text">' +
          escHtml(n.comment) +
          "</span>" +
          "</div>" +
          '<div class="dd-note-actions">' +
          '<button type="button" class="dd-mini-btn" data-dd-edit-note="' +
          escHtml(n.id) +
          '" title="编辑批注">✎</button>' +
          '<button type="button" class="dd-mini-btn is-danger" data-dd-del-note="' +
          escHtml(n.id) +
          '" title="删除批注">✕</button>' +
          "</div>" +
          "</div>"
      )
      .join("");
  }

  function renderDiffFilesHtml() {
    if (loading) {
      return '<div class="dd-state-box">正在实时读取 Git 工作区改动…</div>';
    }
    if (errorMsg) {
      return (
        '<div class="dd-state-box is-err">' +
        "<div>" +
        escHtml(errorMsg) +
        "</div>" +
        '<button type="button" class="dd-btn dd-btn-primary" data-dd-refresh="1">重试</button>' +
        "</div>"
      );
    }
    if (!payload) {
      return '<div class="dd-state-box">等待加载工作区状态…</div>';
    }
    if (!payload.isGitRepo) {
      return (
        '<div class="dd-state-box">' +
        "<div>当前目录不是 Git 仓库</div>" +
        '<div class="dd-state-sub">' +
        escHtml(payload.cwd || currentCwd) +
        "</div>" +
        "</div>"
      );
    }
    if (payload.clean) {
      return (
        '<div class="dd-state-box is-ok">' +
        "<div>✓ 工作区干净，暂无未提交改动</div>" +
        '<div class="dd-state-sub">分支 ' +
        escHtml(payload.branch || "HEAD") +
        "</div>" +
        "</div>"
      );
    }

    const filesList = Array.isArray(payload.files) ? payload.files : [];
    const fileMetaMap = new Map(filesList.map((f) => [f.path, f]));

    if (!parsedFiles.length) {
      const targetInfo = selectedFile ? fileMetaMap.get(selectedFile) : null;
      return (
        '<div class="dd-state-box">' +
        "<div>" +
        (selectedFile
          ? "该文件暂无可展示的文本 Diff（可能为二进制、大文件或空文件）"
          : "已有变更文件，请点击左侧或上方文件列表查看单文件详情") +
        "</div>" +
        (selectedFile
          ? '<button type="button" class="dd-btn" data-dd-file-note="' +
            escHtml(selectedFile) +
            '">+ 添加文件级批注</button>'
          : "") +
        (targetInfo && selectedFile
          ? renderNoteCardsHtml(getAnnotationsForAnchor(selectedFile, null, "file"))
          : "") +
        "</div>"
      );
    }

    const truncBanner = payload.truncated
      ? '<div class="dd-trunc-banner">' +
        "<span>Diff 体积较大已截断" +
        (payload.totalFiles > filesList.length
          ? "（共 " + payload.totalFiles + " 个文件，仅列出前 " + filesList.length + " 个）"
          : "") +
        "。点击文件可单独下钻查看完整 Diff。</span>" +
        (selectedFile
          ? '<button type="button" class="dd-btn" data-dd-select-file="">返回全部视图</button>'
          : "") +
        "</div>"
      : "";

    const blocksHtml = parsedFiles
      .map((pf, fileIdx) => {
        const meta = fileMetaMap.get(pf.file) || {};
        const st = meta.status || "M";
        const addCnt = meta.additions || pf.additions || 0;
        const delCnt = meta.deletions || pf.deletions || 0;
        const noteCnt = countAnnotationsForFile(pf.file);
        const fileNotes = getAnnotationsForAnchor(pf.file, null, "file");
        const isFileComposing =
          activeComposer &&
          activeComposer.file === pf.file &&
          activeComposer.line === null &&
          activeComposer.side === "file";

        const rowsHtml = pf.lines
          .map((ln, lineIdx) => {
            if (ln.type === "hunk") {
              return (
                '<div class="dd-row is-hunk">' +
                '<span class="dd-ln"></span><span class="dd-ln"></span>' +
                '<span class="dd-code">' +
                escHtml(ln.code) +
                "</span>" +
                "</div>"
              );
            }
            if (ln.type === "meta") {
              return (
                '<div class="dd-row is-meta">' +
                '<span class="dd-ln"></span><span class="dd-ln"></span>' +
                '<span class="dd-code">' +
                escHtml(ln.code) +
                "</span>" +
                "</div>"
              );
            }

            const sign = ln.type === "add" ? "+" : ln.type === "del" ? "-" : " ";
            const rowNotes = getAnnotationsForAnchor(pf.file, ln.line, ln.side);
            const isComposingHere =
              activeComposer &&
              activeComposer.file === pf.file &&
              activeComposer.line === ln.line &&
              activeComposer.side === ln.side;

            return (
              '<div class="dd-row is-' +
              ln.type +
              (rowNotes.length ? " has-note" : "") +
              '">' +
              '<button type="button" class="dd-add-note-btn" data-dd-annotate="' +
              fileIdx +
              ":" +
              lineIdx +
              '" title="批注第 ' +
              escHtml(ln.line) +
              ' 行" aria-label="批注第 ' +
              escHtml(ln.line) +
              ' 行">+</button>' +
              '<span class="dd-ln dd-ln-old" data-dd-annotate="' +
              fileIdx +
              ":" +
              lineIdx +
              '">' +
              (ln.oldLine ?? "") +
              "</span>" +
              '<span class="dd-ln dd-ln-new" data-dd-annotate="' +
              fileIdx +
              ":" +
              lineIdx +
              '">' +
              (ln.newLine ?? "") +
              "</span>" +
              '<span class="dd-sign">' +
              sign +
              "</span>" +
              '<span class="dd-code">' +
              escHtml(ln.code) +
              "</span>" +
              "</div>" +
              (rowNotes.length ? renderNoteCardsHtml(rowNotes) : "") +
              (isComposingHere ? renderInlineComposerHtml(activeComposer) : "")
            );
          })
          .join("");

        return (
          '<section class="dd-file-section" data-dd-file-anchor="' +
          escHtml(pf.file) +
          '">' +
          '<div class="dd-file-head">' +
          '<div class="dd-file-head-left">' +
          '<span class="dd-status-badge ' +
          statusClass(st) +
          '">' +
          escHtml(st) +
          "</span>" +
          '<span class="dd-file-path" title="' +
          escHtml(pf.file) +
          '">' +
          escHtml(pf.file) +
          "</span>" +
          '<span class="dd-file-stat"><i class="is-add">+' +
          addCnt +
          '</i> <i class="is-del">-' +
          delCnt +
          "</i></span>" +
          (noteCnt ? '<span class="dd-note-pill">💬 ' + noteCnt + "</span>" : "") +
          "</div>" +
          '<div class="dd-file-head-actions">' +
          '<button type="button" class="dd-mini-btn" data-dd-file-note="' +
          escHtml(pf.file) +
          '">+ 批注</button>' +
          (selectedFile !== pf.file
            ? '<button type="button" class="dd-mini-btn" data-dd-select-file="' +
              escHtml(pf.file) +
              '">单文件</button>'
            : '<button type="button" class="dd-mini-btn" data-dd-select-file="">全部文件</button>') +
          "</div>" +
          "</div>" +
          (fileNotes.length ? renderNoteCardsHtml(fileNotes) : "") +
          (isFileComposing ? renderInlineComposerHtml(activeComposer) : "") +
          '<div class="dd-code-table' +
          (wrapLines ? " is-wrap" : "") +
          '">' +
          rowsHtml +
          "</div>" +
          "</section>"
        );
      })
      .join("");

    return truncBanner + blocksHtml;
  }

  function render() {
    if (!mountEl) return;
    if (!openState) {
      if (typeof window !== "undefined") window.__hhCloseOptionPicker?.();
      mountEl.classList.add("hidden");
      mountEl.innerHTML = "";
      return;
    }

    mountEl.classList.remove("hidden");
    const filesList = Array.isArray(payload?.files) ? payload.files : [];
    const worktrees = Array.isArray(payload?.worktrees) ? payload.worktrees : [];
    const branch = payload?.branch || currentMeta?.branch || "";
    const ahead = Number(payload?.ahead || 0);
    const behind = Number(payload?.behind || 0);
    const totalFiles = Number(payload?.totalFiles ?? filesList.length);
    const noteFileCount = new Set(annotations.map((a) => a.file)).size;

    const worktreePillsHtml =
      worktrees.length > 1
        ? '<div class="dd-worktrees">' +
          '<span class="dd-wt-label">Worktrees:</span>' +
          worktrees
            .map((wt) => {
              const leaf = String(wt.path || "").split(/[\\/]/).pop() || wt.path;
              return (
                '<span class="dd-wt-pill' +
                (wt.isCurrent ? " is-current" : "") +
                '" title="' +
                escHtml(wt.path) +
                '">' +
                escHtml(wt.branch || leaf) +
                (wt.isCurrent ? " · 当前" : "") +
                "</span>"
              );
            })
            .join("") +
          "</div>"
        : "";

    const sidebarFilesHtml = filesList.length
      ? '<button type="button" class="dd-file-item' +
        (!selectedFile ? " is-active" : "") +
        '" data-dd-select-file="">' +
        '<span class="dd-file-item-name">全部变更 (' +
        totalFiles +
        ")</span>" +
        "</button>" +
        filesList
          .map((f) => {
            const noteCnt = countAnnotationsForFile(f.path);
            return (
              '<button type="button" class="dd-file-item' +
              (selectedFile === f.path ? " is-active" : "") +
              '" data-dd-jump-or-select="' +
              escHtml(f.path) +
              '" title="' +
              escHtml(f.path) +
              '">' +
              '<span class="dd-status-badge ' +
              statusClass(f.status) +
              '">' +
              escHtml(f.status || "M") +
              "</span>" +
              '<span class="dd-file-item-name">' +
              escHtml(f.path) +
              "</span>" +
              '<span class="dd-file-item-meta">' +
              (f.additions ? '<i class="is-add">+' + f.additions + "</i>" : "") +
              (f.deletions ? ' <i class="is-del">-' + f.deletions + "</i>" : "") +
              (noteCnt ? ' <b class="dd-note-dot">' + noteCnt + "</b>" : "") +
              "</span>" +
              "</button>"
            );
          })
          .join("")
      : '<div class="dd-sidebar-empty">暂无变更文件</div>';

    const mobileSelectHtml = filesList.length
      ? '<div class="dd-mobile-filebar">' +
        '<select class="dd-mobile-select" id="ddMobileFileSelect" aria-label="选择变更文件">' +
        '<option value=""' +
        (!selectedFile ? " selected" : "") +
        ">全部变更文件 (" +
        totalFiles +
        ")</option>" +
        filesList
          .map(
            (f) =>
              '<option value="' +
              escHtml(f.path) +
              '"' +
              (selectedFile === f.path ? " selected" : "") +
              ">[" +
              escHtml(f.status || "M") +
              "] " +
              escHtml(f.path) +
              " (+" +
              Number(f.additions || 0) +
              "/-" +
              Number(f.deletions || 0) +
              ")</option>"
          )
          .join("") +
        "</select>" +
        "</div>"
      : "";

    const footerHtml = annotations.length
      ? '<div class="dd-sticky-footer">' +
        '<div class="dd-footer-meta">' +
        '<strong>已标注 ' +
        annotations.length +
        " 处</strong>" +
        "<span>（涉及 " +
        noteFileCount +
        " 个文件）</span>" +
        "</div>" +
        '<div class="dd-footer-actions">' +
        '<button type="button" class="dd-btn" data-dd-clear-notes="1">清空</button>' +
        '<button type="button" class="dd-btn" data-dd-insert-notes="1">填入输入框</button>' +
        '<button type="button" class="dd-btn dd-btn-primary" data-dd-send-notes="1">打包发送给 Agent</button>' +
        "</div>" +
        "</div>"
      : "";

    mountEl.innerHTML =
      '<div class="dd-shell">' +
      '<div class="dd-header">' +
      '<div class="dd-header-main">' +
      '<span class="dd-title">Diff 审查</span>' +
      (branch ? '<span class="dd-branch-badge">⎇ ' + escHtml(branch) + "</span>" : "") +
      (ahead > 0 ? '<span class="dd-sync-pill is-ahead">↑' + ahead + "</span>" : "") +
      (behind > 0 ? '<span class="dd-sync-pill is-behind">↓' + behind + "</span>" : "") +
      '<span class="dd-count-pill">' +
      totalFiles +
      " 文件</span>" +
      "</div>" +
      '<div class="dd-header-actions">' +
      '<button type="button" class="dd-btn dd-desktop-only" data-dd-toggle-sidebar="1">' +
      (sidebarCollapsed ? "显示文件栏" : "收起文件栏") +
      "</button>" +
      '<button type="button" class="dd-btn' +
      (wrapLines ? " is-active" : "") +
      '" data-dd-toggle-wrap="1">换行</button>' +
      '<button type="button" class="dd-btn" data-dd-refresh="1" aria-label="刷新 Diff">↻ 刷新</button>' +
      '<button type="button" class="orca-close-btn" data-dd-close="1" aria-label="关闭 Diff 抽屉">✕</button>' +
      "</div>" +
      "</div>" +
      worktreePillsHtml +
      mobileSelectHtml +
      '<div class="dd-body' +
      (sidebarCollapsed ? " is-sidebar-collapsed" : "") +
      '">' +
      '<aside class="dd-sidebar" aria-label="变更文件列表">' +
      sidebarFilesHtml +
      "</aside>" +
      '<div class="dd-viewer" id="ddViewer">' +
      renderDiffFilesHtml() +
      "</div>" +
      "</div>" +
      footerHtml +
      "</div>";

    bindEvents();
    if (typeof window !== "undefined") window.__hhEnhanceSelects?.(mountEl);

    if (activeComposer) {
      const ta = mountEl.querySelector("#ddAnnotateInput");
      if (ta) {
        setTimeout(() => {
          ta.focus();
          try {
            ta.setSelectionRange(ta.value.length, ta.value.length);
          } catch {}
        }, 15);
      }
    }
  }

  function bindEvents() {
    if (!mountEl) return;

    mountEl.querySelector("[data-dd-close]")?.addEventListener("click", close);
    mountEl.querySelector("[data-dd-refresh]")?.addEventListener("click", () => fetchDiff({ file: selectedFile }));
    mountEl.querySelector("[data-dd-toggle-wrap]")?.addEventListener("click", () => {
      wrapLines = !wrapLines;
      render();
    });
    mountEl.querySelector("[data-dd-toggle-sidebar]")?.addEventListener("click", () => {
      sidebarCollapsed = !sidebarCollapsed;
      render();
    });

    const mobileSel = mountEl.querySelector("#ddMobileFileSelect");
    mobileSel?.addEventListener("change", () => {
      fetchDiff({ file: mobileSel.value || "" });
    });

    mountEl.querySelectorAll("[data-dd-select-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        fetchDiff({ file: btn.dataset.ddSelectFile || "" });
      });
    });

    mountEl.querySelectorAll("[data-dd-jump-or-select]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetPath = btn.dataset.ddJumpOrSelect || "";
        if (!targetPath) return;
        const alreadyLoaded = !selectedFile && !payload?.truncated && parsedFiles.some((pf) => pf.file === targetPath);
        if (alreadyLoaded) {
          const escaped =
            typeof CSS !== "undefined" && CSS.escape
              ? CSS.escape(targetPath)
              : targetPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const sec = mountEl.querySelector('[data-dd-file-anchor="' + escaped + '"]');
          if (sec) {
            sec.scrollIntoView({ behavior: "smooth", block: "start" });
            return;
          }
        }
        fetchDiff({ file: targetPath });
      });
    });

    mountEl.querySelectorAll("[data-dd-annotate]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const [fIdxStr, lIdxStr] = String(el.dataset.ddAnnotate || "").split(":");
        const pf = parsedFiles[Number(fIdxStr)];
        const ln = pf?.lines?.[Number(lIdxStr)];
        if (!pf || !ln) return;
        activeComposer = {
          file: pf.file,
          line: ln.line,
          side: ln.side,
          code: ln.code,
        };
        render();
      });
    });

    mountEl.querySelectorAll("[data-dd-file-note]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const file = btn.dataset.ddFileNote || "";
        if (!file) return;
        activeComposer = { file, line: null, side: "file", code: "" };
        render();
      });
    });

    mountEl.querySelector("[data-dd-cancel-note]")?.addEventListener("click", () => {
      activeComposer = null;
      render();
    });

    mountEl.querySelector("[data-dd-save-note]")?.addEventListener("click", () => {
      const ta = mountEl.querySelector("#ddAnnotateInput");
      saveAnnotation(ta?.value || "");
    });

    mountEl.querySelector("#ddAnnotateInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        activeComposer = null;
        render();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        saveAnnotation(e.currentTarget.value || "");
      }
    });

    mountEl.querySelectorAll("[data-dd-edit-note]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const note = annotations.find((a) => a.id === btn.dataset.ddEditNote);
        if (!note) return;
        activeComposer = {
          file: note.file,
          line: note.line,
          side: note.side,
          code: note.code,
          editId: note.id,
        };
        render();
      });
    });

    mountEl.querySelectorAll("[data-dd-del-note]").forEach((btn) => {
      btn.addEventListener("click", () => {
        removeAnnotation(btn.dataset.ddDelNote);
      });
    });

    mountEl.querySelector("[data-dd-clear-notes]")?.addEventListener("click", () => {
      annotations = [];
      activeComposer = null;
      render();
    });

    mountEl.querySelector("[data-dd-insert-notes]")?.addEventListener("click", () => {
      const prompt = buildDiffAnnotationPrompt({
        cwd: payload?.repoRoot || currentCwd,
        branch: payload?.branch || "",
        annotations,
      });
      if (!prompt) return;
      onInsertAnnotations?.(prompt, annotations.slice());
      toast?.("已将 " + annotations.length + " 条 Diff 批注填入输入框");
      close();
    });

    mountEl.querySelector("[data-dd-send-notes]")?.addEventListener("click", async () => {
      const prompt = buildDiffAnnotationPrompt({
        cwd: payload?.repoRoot || currentCwd,
        branch: payload?.branch || "",
        annotations,
      });
      if (!prompt) return;
      const snapshot = annotations.slice();
      const sentCwd = currentCwd;
      const sentIds = new Set(snapshot.map((a) => a.id));
      try {
        const sent = await onSendAnnotations?.(prompt, snapshot);
        if (sent === false) return;
        if (currentCwd !== sentCwd) return;
        annotations = annotations.filter((a) => !sentIds.has(a.id));
        if (activeComposer?.editId && sentIds.has(activeComposer.editId)) activeComposer = null;
        if (!annotations.length) close();
        else render();
      } catch (err) {
        toast?.("发送批注失败：" + (err?.message || err));
      }
    });
  }

  function onKeydown(e) {
    if (!openState) return;
    if (e.key === "Escape") {
      if (activeComposer) {
        e.preventDefault();
        activeComposer = null;
        render();
        return;
      }
      e.preventDefault();
      close();
    }
  }

  function open(cwd, meta = {}) {
    const cleanCwd = String(cwd || "").trim();
    if (!cleanCwd || cleanCwd.startsWith("__")) {
      toast?.("当前会话未关联本地项目目录，无法查看 Diff");
      return;
    }
    if (cleanCwd !== currentCwd) {
      currentCwd = cleanCwd;
      selectedFile = "";
      annotations = [];
      activeComposer = null;
      payload = null;
      parsedFiles = [];
    }
    currentMeta = meta || {};
    openState = true;
    if (typeof document !== "undefined") {
      document.addEventListener("keydown", onKeydown);
    }
    fetchDiff({ file: selectedFile });
  }

  function close() {
    if (!openState) return;
    openState = false;
    activeComposer = null;
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
      abortCtrl = null;
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", onKeydown);
    }
    render();
  }

  function refresh() {
    if (!openState || !currentCwd) return;
    fetchDiff({ file: selectedFile });
  }

  return {
    open,
    close,
    isOpen: () => openState,
    refresh,
    destroy: close,
  };
}
