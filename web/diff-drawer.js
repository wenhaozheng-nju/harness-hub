// On-demand Workspace Git Diff Drawer with inline line-anchored code review annotations.
// Pure unified-diff parser & prompt builder are Node-importable.

import { getLang, t } from "./i18n.js";
import { escapeHtml, shortenHomePath } from "./rich-render.js";

function interpolate(template, vars) {
  if (!vars || typeof vars !== "object") return String(template || "");
  return String(template || "").replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
  );
}

function tr(key, fallbackEn, fallbackZh, vars = null, lang = getLang()) {
  const activeLang = lang === "zh" ? "zh" : "en";
  const translated = t(key, vars, activeLang);
  if (translated && translated !== key) return translated;
  return interpolate(activeLang === "zh" ? fallbackZh : fallbackEn, vars);
}

function decodeGitOctalEscapes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      const next = str[i + 1];
      if (/[0-7]/.test(next) && i + 3 < str.length && /[0-7]{3}/.test(str.slice(i + 1, i + 4))) {
        bytes.push(parseInt(str.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escMap = { n: 10, r: 13, t: 9, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
      if (Object.prototype.hasOwnProperty.call(escMap, next)) {
        bytes.push(escMap[next]);
        i += 1;
        continue;
      }
    }
    const encoded = new TextEncoder().encode(ch);
    for (const b of encoded) bytes.push(b);
  }
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
  } catch {
    return str;
  }
}

export function unquoteGitPath(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = decodeGitOctalEscapes(s.slice(1, -1));
  }
  return s.replace(/^[ab]\//, "");
}

function parseDiffGitHeader(line) {
  const quoted = line.match(/^diff --git (?:"((?:\\.|[^"\\])+)"|(\S+)) (?:"((?:\\.|[^"\\])+)"|(\S+))$/);
  if (quoted) {
    const oldRaw = quoted[1] ? '"' + quoted[1] + '"' : quoted[2] || "";
    const newRaw = quoted[3] ? '"' + quoted[3] + '"' : quoted[4] || "";
    return {
      oldPath: unquoteGitPath(oldRaw),
      newPath: unquoteGitPath(newRaw),
    };
  }
  const spaced = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (spaced) {
    return {
      oldPath: unquoteGitPath(spaced[1]),
      newPath: unquoteGitPath(spaced[2]),
    };
  }
  const rest = unquoteGitPath(line.slice(11).trim());
  return { oldPath: rest, newPath: rest };
}

export function parseUnifiedDiff(diffText) {
  const src = String(diffText || "").replace(/\r\n?/g, "\n");
  if (!src.trim()) return [];

  const lines = src.split("\n");
  const files = [];
  let current = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (fallbackName = "") => {
    if (!current) {
      const name = fallbackName || "patch";
      current = {
        path: name,
        file: name,
        oldPath: "",
        oldFile: "",
        newFile: "",
        isBinary: false,
        added: 0,
        additions: 0,
        removed: 0,
        deletions: 0,
        lines: [],
      };
      files.push(current);
    }
    return current;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      const { oldPath, newPath } = parseDiffGitHeader(line);
      const displayPath = newPath && newPath !== "/dev/null" ? newPath : oldPath || "patch";
      current = {
        path: displayPath,
        file: displayPath,
        oldPath,
        oldFile: oldPath,
        newFile: newPath,
        isBinary: false,
        added: 0,
        additions: 0,
        removed: 0,
        deletions: 0,
        lines: [],
      };
      files.push(current);
      oldLine = 0;
      newLine = 0;
      continue;
    }

    if (line.startsWith("--- ")) {
      const f = ensureFile();
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        const clean = unquoteGitPath(raw);
        f.oldPath = clean;
        f.oldFile = clean;
        if (!f.path || f.path === "patch") {
          f.path = clean;
          f.file = clean;
        }
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const f = ensureFile();
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        const clean = unquoteGitPath(raw);
        f.newFile = clean;
        f.path = clean;
        f.file = clean;
      } else if (f.oldPath) {
        f.path = f.oldPath;
        f.file = f.oldPath;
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
      line.startsWith("dissimilarity index ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ")
    ) {
      continue;
    }

    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      const f = ensureFile();
      f.isBinary = true;
      f.lines.push({
        kind: "meta",
        type: "meta",
        text: line,
        code: line,
        oldLine: null,
        newLine: null,
        line: null,
        side: "meta",
      });
      continue;
    }

    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      const f = ensureFile();
      oldLine = Number(hunk[1]) || 0;
      newLine = Number(hunk[2]) || 0;
      f.lines.push({
        kind: "hunk",
        type: "hunk",
        text: line,
        code: line,
        oldLine: null,
        newLine: null,
        line: null,
        side: "hunk",
      });
      continue;
    }

    if (!current) continue;

    if (line.startsWith("+")) {
      const ln = newLine++;
      const code = line.slice(1);
      current.added += 1;
      current.additions += 1;
      current.lines.push({
        kind: "add",
        type: "add",
        text: code,
        code,
        oldLine: null,
        newLine: ln,
        line: ln,
        side: "add",
      });
      continue;
    }

    if (line.startsWith("-")) {
      const ln = oldLine++;
      const code = line.slice(1);
      current.removed += 1;
      current.deletions += 1;
      current.lines.push({
        kind: "del",
        type: "del",
        text: code,
        code,
        oldLine: ln,
        newLine: null,
        line: ln,
        side: "del",
      });
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      current.lines.push({
        kind: "meta",
        type: "meta",
        text: line,
        code: line,
        oldLine: null,
        newLine: null,
        line: null,
        side: "meta",
      });
      continue;
    }

    if (line.startsWith(" ") || (line === "" && i < lines.length - 1)) {
      const oLn = oldLine++;
      const nLn = newLine++;
      const code = line.startsWith(" ") ? line.slice(1) : "";
      current.lines.push({
        kind: "ctx",
        type: "context",
        text: code,
        code,
        oldLine: oLn,
        newLine: nLn,
        line: nLn,
        side: "context",
      });
    }
  }

  return files;
}

function normalizeDiffSideLabel(side, lang) {
  const s = String(side || "").toLowerCase();
  if (s === "add" || s === "+" || s === "new" || s === "right") {
    return tr("diff.side.add", "+ added", "+ 新增行", null, lang);
  }
  if (s === "del" || s === "-" || s === "old" || s === "left") {
    return tr("diff.side.del", "- removed", "- 删除行", null, lang);
  }
  if (s === "context" || s === "ctx" || s === " ") {
    return tr("diff.side.context", "context", "上下文", null, lang);
  }
  return "";
}

function formatInlineSnippet(code) {
  const clean = String(code ?? "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return "";
  const single = clean.replace(/\s+/g, " ").slice(0, 140);
  const fence = single.includes("`") ? "``" : "`";
  return fence + (fence === "``" ? " " + single + " " : single) + fence;
}

export function buildDiffAnnotationPrompt(inputOrAnnotations, langArg = getLang()) {
  let rawList = [];
  let cwd = "";
  let branch = "";
  let lang = langArg;

  if (Array.isArray(inputOrAnnotations)) {
    rawList = inputOrAnnotations;
  } else if (inputOrAnnotations && typeof inputOrAnnotations === "object") {
    rawList = Array.isArray(inputOrAnnotations.annotations) ? inputOrAnnotations.annotations : [];
    cwd = String(inputOrAnnotations.cwd || "").trim();
    branch = String(inputOrAnnotations.branch || "").trim();
    if (inputOrAnnotations.lang) lang = inputOrAnnotations.lang;
  }

  const valid = rawList
    .filter((a) => a && typeof a === "object" && String(a.text ?? a.comment ?? "").trim())
    .map((a) => ({
      file: String(a.file || tr("diff.unspecifiedFile", "(unspecified file)", "(未指定文件)", null, lang)).trim(),
      line: a.line !== undefined && a.line !== null && String(a.line).trim() !== "" ? Number(a.line) : null,
      side: String(a.side || "").trim(),
      code: String(a.code || ""),
      text: String(a.text ?? a.comment ?? "").trim(),
    }));

  if (!valid.length) return "";

  const byFile = new Map();
  for (const item of valid) {
    if (!byFile.has(item.file)) byFile.set(item.file, []);
    byFile.get(item.file).push(item);
  }

  const header = tr(
    "diff.notesPromptHeader",
    "Please review and address the following code diff comments:",
    "请核查并处理以下代码变更批注：",
    { count: valid.length, files: byFile.size },
    lang
  );

  const lines = [header];
  const metaParts = [];
  if (cwd) {
    metaParts.push(
      tr("diff.metaWorkspace", "Workspace", "工作区", null, lang) + " `" + shortenHomePath(cwd) + "`"
    );
  }
  if (branch) {
    metaParts.push(tr("diff.branch", "Branch", "分支", null, lang) + " `" + branch + "`");
  }
  if (metaParts.length) {
    lines.push("> " + metaParts.join(" · "));
  }
  lines.push("");

  for (const [file, items] of byFile.entries()) {
    const sorted = items.slice().sort((a, b) => {
      const la = Number.isFinite(a.line) ? a.line : Number.MAX_SAFE_INTEGER;
      const lb = Number.isFinite(b.line) ? b.line : Number.MAX_SAFE_INTEGER;
      return la - lb;
    });
    lines.push("### `" + file + "`");
    for (const item of sorted) {
      const sideLabel = normalizeDiffSideLabel(item.side, lang);
      const anchor = Number.isFinite(item.line)
        ? "**L" + item.line + "**" + (sideLabel ? " (" + sideLabel + ")" : "")
        : "**" + tr("diff.fileNoteLabel", "File note", "文件批注", null, lang) + "**" + (sideLabel ? " (" + sideLabel + ")" : "");
      const snippet = formatInlineSnippet(item.code);
      if (snippet) {
        lines.push("- " + anchor + " " + snippet);
        lines.push(
          "  - " +
            tr("diff.noteRequirement", "Comment:", "修改要求：", null, lang) +
            " " +
            item.text.replace(/\n+/g, "\n    ")
        );
      } else {
        lines.push("- " + anchor + " — " + item.text.replace(/\n+/g, "\n  "));
      }
    }
    lines.push("");
  }

  lines.push(
    tr(
      "diff.notesPromptFooter",
      "Please locate each file and line above, apply the requested changes, and summarize your edits and verification.",
      "请逐条定位上述文件与行号完成修改，并在完成后简要说明每处变更与验证结果。",
      null,
      lang
    )
  );
  return lines.join("\n").trim();
}

function statusMeta(status) {
  const code = String(status || "M").toUpperCase();
  if (code === "A" || code === "?") {
    return { code, cls: "is-add", style: "color:var(--good-text,#4ade80);border-color:rgba(74,222,128,0.4);background:rgba(34,197,94,0.14);" };
  }
  if (code === "D") {
    return { code, cls: "is-del", style: "color:var(--danger-text,#f87171);border-color:rgba(248,113,113,0.4);background:rgba(239,68,68,0.14);" };
  }
  if (code === "R" || code === "C") {
    return { code, cls: "is-rename", style: "color:#38bdf8;border-color:rgba(56,189,248,0.4);background:rgba(56,189,248,0.14);" };
  }
  if (code === "U") {
    return { code, cls: "is-conflict", style: "color:#fbbf24;border-color:rgba(251,191,36,0.45);background:rgba(245,158,11,0.16);" };
  }
  return { code, cls: "is-mod", style: "color:var(--accent-text,#a5b4fc);border-color:rgba(99,102,241,0.4);background:rgba(99,102,241,0.14);" };
}

function renderStatusBadgeHtml(status) {
  const m = statusMeta(status);
  return (
    '<span class="diff-status-badge ' +
    m.cls +
    '" style="display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;border-radius:5px;border:1px solid;font-family:var(--font-mono);font-size:10px;font-weight:700;flex-shrink:0;' +
    m.style +
    '">' +
    escapeHtml(m.code) +
    "</span>"
  );
}

function annotationAnchorKey(file, line, side) {
  return String(file || "") + "::" + String(line ?? "file") + "::" + String(side || "");
}

function normalizeUiPath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .replace(/^[A-Za-z]:/, (m) => m.toLowerCase());
}

export function createDiffDrawerController({
  drawerEl,
  backdropEl,
  apiFetch,
  onSendNotes,
  onInsertPrompt,
  onSendDirect,
  showToast,
}) {
  let isOpen = false;
  let currentCwd = "";
  let loading = false;
  let errorMsg = "";
  let diffData = null;
  let parsedFiles = [];
  let selectedFile = "";
  let wrapLines = false;
  let sidebarCollapsed = false;
  let annotations = [];
  let activeDraftTarget = null;
  let reqSeq = 0;
  let abortCtrl = null;

  const insertHandler = typeof onInsertPrompt === "function" ? onInsertPrompt : onSendNotes;
  const directHandler = typeof onSendDirect === "function" ? onSendDirect : null;

  function setDrawerVisible(visible) {
    isOpen = visible;
    if (drawerEl) {
      drawerEl.classList.toggle("is-open", visible);
      drawerEl.setAttribute("aria-hidden", visible ? "false" : "true");
    }
    if (backdropEl) {
      backdropEl.classList.toggle("is-open", visible);
    }
  }

  function abortInFlight() {
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
      abortCtrl = null;
    }
  }

  function close() {
    activeDraftTarget = null;
    abortInFlight();
    setDrawerVisible(false);
  }

  async function loadDiff(cwd, { file = selectedFile } = {}) {
    const nextCwd = String(cwd || currentCwd || "").trim();
    if (nextCwd && normalizeUiPath(nextCwd) !== normalizeUiPath(currentCwd)) {
      currentCwd = nextCwd;
      selectedFile = file ? String(file) : "";
      annotations = [];
      activeDraftTarget = null;
      diffData = null;
      parsedFiles = [];
    } else {
      selectedFile = String(file || "");
    }

    const mySeq = ++reqSeq;
    abortInFlight();
    abortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    loading = true;
    errorMsg = "";
    render();

    try {
      const qs = new URLSearchParams();
      if (currentCwd) qs.set("cwd", currentCwd);
      if (selectedFile) qs.set("file", selectedFile);
      const queryStr = qs.toString();
      const data = await apiFetch(
        "/api/workspace/diff" + (queryStr ? "?" + queryStr : ""),
        abortCtrl ? { signal: abortCtrl.signal } : {}
      );
      if (mySeq !== reqSeq) return;
      diffData = data || {};
      if (diffData.ok === false && diffData.error) {
        errorMsg = String(diffData.error);
        parsedFiles = [];
      } else {
        parsedFiles = parseUnifiedDiff(diffData.diff || "");
      }
    } catch (err) {
      if (mySeq !== reqSeq || err?.name === "AbortError") return;
      errorMsg = err?.message || tr("diff.loadFailed", "Failed to load workspace diff", "读取工作区 Diff 失败");
      diffData = { ok: false, error: errorMsg };
      parsedFiles = [];
    } finally {
      if (mySeq === reqSeq) {
        loading = false;
        render();
      }
    }
  }

  async function open(cwd = "") {
    setDrawerVisible(true);
    await loadDiff(cwd, {
      file: cwd && normalizeUiPath(cwd) !== normalizeUiPath(currentCwd) ? "" : selectedFile,
    });
  }

  function getNormalizedFilesList() {
    const raw = Array.isArray(diffData?.files) ? diffData.files : [];
    if (raw.length > 0) {
      return raw.map((f) =>
        typeof f === "string"
          ? { path: f, status: "M", additions: 0, deletions: 0, untracked: false }
          : {
              path: f.path || f.file || "file",
              status: f.status || (f.untracked ? "?" : "M"),
              additions: Number(f.additions ?? f.added ?? f.insertions ?? 0),
              deletions: Number(f.deletions ?? f.removed ?? 0),
              untracked: Boolean(f.untracked || f.status === "?"),
            }
      );
    }
    return parsedFiles.map((pf) => ({
      path: pf.path,
      status: "M",
      additions: pf.added || 0,
      deletions: pf.removed || 0,
      untracked: false,
    }));
  }

  function getAnnotationsForAnchor(file, line, side) {
    const key = annotationAnchorKey(file, line, side);
    return annotations.filter((a) => annotationAnchorKey(a.file, a.line, a.side) === key);
  }

  function countAnnotationsForFile(file) {
    return annotations.filter((a) => a.file === file).length;
  }

  function saveDraftAnnotation(rawText) {
    const clean = String(rawText || "").trim();
    if (!clean || !activeDraftTarget) return;
    if (activeDraftTarget.editId) {
      const existing = annotations.find((a) => a.id === activeDraftTarget.editId);
      if (existing) {
        existing.text = clean;
        existing.comment = clean;
      }
    } else {
      annotations.push({
        id: "n-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
        file: activeDraftTarget.file,
        line: activeDraftTarget.line,
        side: activeDraftTarget.side || (activeDraftTarget.line ? "context" : "file"),
        code: activeDraftTarget.code || "",
        text: clean,
        comment: clean,
      });
    }
    activeDraftTarget = null;
    render();
  }

  function renderInlineComposerHtml(target) {
    const existing = target.editId ? annotations.find((a) => a.id === target.editId) : null;
    const locLabel = Number.isFinite(target.line)
      ? tr("diff.lineLabel", "Line {line}", "第 {line} 行", { line: target.line })
      : tr("diff.fileNoteLabel", "File note", "文件批注");
    const placeholder = tr(
      "diff.notePlaceholderShortcut",
      "Add a review note for this line or file... (Cmd/Ctrl+Enter to save, Esc to cancel)",
      "输入针对该文件或代码行的审查批注…（⌘/Ctrl+Enter 保存，Esc 取消）"
    );
    return (
      '<form class="diff-note-form diff-inline-composer" data-diff-note-form="1" style="margin:6px 8px;">' +
        '<div class="diff-note-target">' +
          "<span>" +
            escapeHtml(target.file) +
            " · " +
            escapeHtml(locLabel) +
          "</span>" +
        "</div>" +
        '<textarea class="field-textarea" id="diffAnnotateInput" rows="2" name="note" required placeholder="' +
          escapeHtml(placeholder) +
        '">' +
          escapeHtml(existing ? existing.text : "") +
        "</textarea>" +
        '<div class="diff-note-form-actions">' +
          '<button type="button" class="btn btn-ghost btn-sm" data-cancel-note="1">' +
            escapeHtml(tr("common.cancel", "Cancel", "取消")) +
          "</button>" +
          '<button type="submit" class="btn btn-primary btn-sm">' +
            escapeHtml(
              existing
                ? tr("diff.updateNote", "Update Note", "更新批注")
                : tr("diff.saveNote", "Add Note", "添加批注")
            ) +
          "</button>" +
        "</div>" +
      "</form>"
    );
  }

  function renderNoteCardsHtml(notes) {
    if (!notes.length) return "";
    return notes
      .map(
        (note) =>
          '<div class="diff-note-card" data-note-id="' +
            escapeHtml(note.id) +
            '" style="margin:6px 8px;">' +
            '<div class="diff-note-head">' +
              "<span>" +
                escapeHtml(
                  Number.isFinite(note.line)
                    ? tr("diff.lineLabel", "Line {line}", "第 {line} 行", { line: note.line })
                    : tr("diff.fileNoteLabel", "File note", "文件批注")
                ) +
              "</span>" +
              '<span style="display:inline-flex;align-items:center;gap:4px;">' +
                '<button type="button" class="icon-mini-btn" data-edit-note="' +
                  escapeHtml(note.id) +
                  '" title="' +
                  escapeHtml(tr("diff.editNote", "Edit note", "编辑批注")) +
                  '" aria-label="' +
                  escapeHtml(tr("diff.editNote", "Edit note", "编辑批注")) +
                  '">✎</button>' +
                '<button type="button" class="icon-mini-btn" data-remove-note="' +
                  escapeHtml(note.id) +
                  '" title="' +
                  escapeHtml(tr("common.delete", "Delete", "删除")) +
                  '" aria-label="' +
                  escapeHtml(tr("common.delete", "Delete", "删除")) +
                  '">✕</button>' +
              "</span>" +
            "</div>" +
            '<div class="diff-note-body" style="white-space:pre-wrap;">' +
              escapeHtml(note.text) +
            "</div>" +
          "</div>"
      )
      .join("");
  }

  function renderPatchContentHtml(filesList) {
    if (loading) {
      return '<div class="panel-empty">' + escapeHtml(tr("diff.loading", "Loading workspace diff...", "正在读取工作区变更...")) + "</div>";
    }
    if (errorMsg) {
      return (
        '<div class="panel-empty">' +
          '<div style="margin-bottom:10px;">' + escapeHtml(errorMsg) + "</div>" +
          '<button type="button" class="btn btn-primary btn-sm" data-diff-refresh="1">' +
            escapeHtml(tr("diff.retry", "Retry", "重试")) +
          "</button>" +
        "</div>"
      );
    }
    if (diffData && diffData.isGitRepo === false) {
      return (
        '<div class="panel-empty">' +
          "<div>" + escapeHtml(tr("diff.notGitRepo", "Current workspace is not a Git repository.", "当前目录不是 Git 仓库。")) + "</div>" +
          (diffData.cwd ? '<div style="margin-top:6px;opacity:0.75;font-family:var(--font-mono);font-size:12px;">' + escapeHtml(shortenHomePath(diffData.cwd)) + "</div>" : "") +
        "</div>"
      );
    }
    if (!filesList.length && !parsedFiles.length) {
      return '<div class="panel-empty">' + escapeHtml(tr("diff.empty", "Working tree is clean or not a Git repository.", "当前工作区无未提交变更，或不是 Git 仓库。")) + "</div>";
    }

    const fileMetaMap = new Map(filesList.map((f) => [f.path, f]));
    const totalFiles = Number(diffData?.totalFiles ?? filesList.length);

    if (!parsedFiles.length) {
      const targetFile = selectedFile || filesList[0]?.path || "";
      const fileNotes = targetFile ? getAnnotationsForAnchor(targetFile, null, "file") : [];
      const isFileComposing =
        activeDraftTarget &&
        activeDraftTarget.file === targetFile &&
        activeDraftTarget.line === null &&
        activeDraftTarget.side === "file";
      return (
        '<div class="panel-empty">' +
          '<div style="margin-bottom:10px;">' +
            escapeHtml(
              selectedFile
                ? tr(
                    "diff.noTextDiff",
                    "No displayable text diff for this file (it may be binary, empty, or over size limit).",
                    "该文件暂无可展示的文本 Diff（可能为二进制、空文件或超过体积上限）。"
                  )
                : tr(
                    "diff.selectFileToInspect",
                    "Changed files detected. Select a file from the list to inspect its full diff.",
                    "检测到变更文件，点击左侧文件可单独下钻查看完整 Diff。"
                  )
            ) +
          "</div>" +
          (selectedFile
            ? '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">' +
                '<button type="button" class="btn btn-ghost btn-sm" data-annotate-file="' + escapeHtml(selectedFile) + '" data-annotate-line="">+ ' +
                  escapeHtml(tr("diff.addFileNote", "Add file note", "添加文件批注")) +
                "</button>" +
                '<button type="button" class="btn btn-ghost btn-sm" data-diff-select-file="">' +
                  escapeHtml(tr("diff.allChanges", "All changes", "全部变更")) +
                "</button>" +
              "</div>"
            : "") +
          (fileNotes.length ? renderNoteCardsHtml(fileNotes) : "") +
          (isFileComposing ? renderInlineComposerHtml(activeDraftTarget) : "") +
        "</div>"
      );
    }

    const truncBannerHtml = diffData?.truncated
      ? '<div class="diff-trunc-banner" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;margin-bottom:10px;border-radius:var(--radius-sm);border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.12);font-size:12px;">' +
          "<span>" +
            escapeHtml(
              totalFiles > filesList.length
                ? tr(
                    "diff.truncatedWithCount",
                    "Diff output was truncated ({shown} of {total} files listed). Click a file to load its full diff.",
                    "Diff 体积较大已截断（共 {total} 个文件，已列出前 {shown} 个）。点击文件可单独下钻查看完整 Diff。",
                    { shown: filesList.length, total: totalFiles }
                  )
                : tr(
                    "diff.truncated",
                    "Diff output was truncated due to size. Click a file to load its full diff.",
                    "Diff 体积较大已截断。点击文件可单独下钻查看完整 Diff。"
                  )
            ) +
          "</span>" +
          (selectedFile
            ? '<button type="button" class="btn btn-ghost btn-sm" data-diff-select-file="">' +
                escapeHtml(tr("diff.backToAll", "All changes", "返回全部视图")) +
              "</button>"
            : "") +
        "</div>"
      : "";

    const codeWrapStyle = wrapLines
      ? "white-space:pre-wrap;word-break:break-word;"
      : "white-space:pre;";

    const sectionsHtml = parsedFiles
      .map((pf, fileIdx) => {
        const meta = fileMetaMap.get(pf.path) || {};
        const status = meta.status || "M";
        const addCnt = meta.additions || pf.added || 0;
        const delCnt = meta.deletions || pf.removed || 0;
        const noteCnt = countAnnotationsForFile(pf.path);
        const fileNotes = getAnnotationsForAnchor(pf.path, null, "file");
        const isFileComposing =
          activeDraftTarget &&
          activeDraftTarget.file === pf.path &&
          activeDraftTarget.line === null &&
          activeDraftTarget.side === "file";

        const linesHtml = pf.lines
          .map((ln, lineIdx) => {
            if (ln.kind === "hunk") {
              return (
                '<div class="diff-line is-hunk">' +
                  '<span class="diff-ln"></span>' +
                  '<span class="diff-ln"></span>' +
                  '<span class="diff-code-text" style="' + codeWrapStyle + '">' + escapeHtml(ln.text) + "</span>" +
                  '<span class="diff-annotate-spacer"></span>' +
                "</div>"
              );
            }
            if (ln.kind === "meta") {
              return (
                '<div class="diff-line is-meta" style="background:rgba(148,163,184,0.12);color:#94a3b8;font-style:italic;">' +
                  '<span class="diff-ln"></span>' +
                  '<span class="diff-ln"></span>' +
                  '<span class="diff-code-text" style="' + codeWrapStyle + '">' + escapeHtml(ln.text) + "</span>" +
                  '<span class="diff-annotate-spacer"></span>' +
                "</div>"
              );
            }

            const lineNum = ln.line ?? ln.newLine ?? ln.oldLine ?? null;
            const prefix = ln.kind === "add" ? "+" : ln.kind === "del" ? "-" : " ";
            const clickable = lineNum !== null;
            const rowNotes = clickable ? getAnnotationsForAnchor(pf.path, lineNum, ln.side) : [];
            const isComposingHere =
              clickable &&
              activeDraftTarget &&
              activeDraftTarget.file === pf.path &&
              activeDraftTarget.line === lineNum &&
              activeDraftTarget.side === ln.side;

            return (
              '<div class="diff-line is-' +
                ln.kind +
                (rowNotes.length ? " has-note" : "") +
                '"' +
                (clickable
                  ? ' data-annotate-pos="' + fileIdx + ":" + lineIdx + '" style="cursor:pointer;"'
                  : "") +
                ">" +
                '<span class="diff-ln">' + escapeHtml(ln.oldLine ?? "") + "</span>" +
                '<span class="diff-ln">' + escapeHtml(ln.newLine ?? "") + "</span>" +
                '<span class="diff-code-text" style="' + codeWrapStyle + '">' + escapeHtml(prefix + ln.text) + "</span>" +
                (clickable
                  ? '<button type="button" class="diff-annotate-btn" data-annotate-pos="' +
                      fileIdx + ":" + lineIdx +
                      '" title="' +
                      escapeHtml(tr("diff.addNote", "Annotate", "批注")) +
                      '" aria-label="' +
                      escapeHtml(tr("diff.lineLabel", "Line {line}", "第 {line} 行", { line: lineNum })) +
                      '">+</button>'
                  : '<span class="diff-annotate-spacer"></span>') +
              "</div>" +
              (rowNotes.length ? renderNoteCardsHtml(rowNotes) : "") +
              (isComposingHere ? renderInlineComposerHtml(activeDraftTarget) : "")
            );
          })
          .join("");

        return (
          '<section class="diff-file-section" data-diff-file-anchor="' + escapeHtml(pf.path) + '" style="margin-bottom:14px;">' +
            '<div class="diff-patch-head">' +
              '<div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;">' +
                renderStatusBadgeHtml(status) +
                '<span class="diff-patch-path">' + escapeHtml(pf.path) + "</span>" +
                '<span class="diff-file-stats">' +
                  (addCnt ? '<span class="stat-add">+' + addCnt + "</span>" : "") +
                  (delCnt ? '<span class="stat-del">-' + delCnt + "</span>" : "") +
                  (noteCnt ? '<span class="stat-note">' + noteCnt + "</span>" : "") +
                "</span>" +
              "</div>" +
              '<div style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0;">' +
                '<button type="button" class="btn btn-ghost btn-sm" data-annotate-file="' + escapeHtml(pf.path) + '" data-annotate-line="">+ ' +
                  escapeHtml(tr("diff.addNote", "Annotate", "批注")) +
                "</button>" +
                (selectedFile !== pf.path
                  ? '<button type="button" class="btn btn-ghost btn-sm" data-diff-select-file="' + escapeHtml(pf.path) + '">' +
                      escapeHtml(tr("diff.singleFile", "Focus file", "单文件")) +
                    "</button>"
                  : '<button type="button" class="btn btn-ghost btn-sm" data-diff-select-file="">' +
                      escapeHtml(tr("diff.allChanges", "All changes", "全部文件")) +
                    "</button>") +
              "</div>" +
            "</div>" +
            (fileNotes.length ? renderNoteCardsHtml(fileNotes) : "") +
            (isFileComposing ? renderInlineComposerHtml(activeDraftTarget) : "") +
            '<div class="diff-code-table' + (wrapLines ? " is-wrap" : "") + '">' +
              linesHtml +
            "</div>" +
          "</section>"
        );
      })
      .join("");

    return truncBannerHtml + sectionsHtml;
  }

  function render() {
    if (!drawerEl) return;
    const branch = diffData?.branch || "";
    const ahead = Number(diffData?.ahead || 0);
    const behind = Number(diffData?.behind || 0);
    const worktrees = Array.isArray(diffData?.worktrees) ? diffData.worktrees : [];
    const filesList = getNormalizedFilesList();
    const totalFiles = Number(diffData?.totalFiles ?? filesList.length);
    const noteFileCount = new Set(annotations.map((a) => a.file)).size;

    const worktreeHtml =
      worktrees.length > 1
        ? '<div class="diff-worktrees">' +
            '<span class="diff-meta-label">' + escapeHtml(tr("diff.worktrees", "Worktrees", "工作树")) + "</span>" +
            worktrees
              .map((wt) => {
                const wtPath = typeof wt === "string" ? wt : wt.path || wt.cwd || "";
                const wtLabel = typeof wt === "string" ? shortenHomePath(wt) : wt.branch || shortenHomePath(wtPath);
                const active =
                  Boolean(wt?.isCurrent) ||
                  Boolean(wtPath && normalizeUiPath(wtPath) === normalizeUiPath(currentCwd));
                return (
                  '<button type="button" class="chip-btn' +
                  (active ? " is-active" : "") +
                  '" data-diff-worktree="' +
                  escapeHtml(wtPath) +
                  '" title="' +
                  escapeHtml(wtPath) +
                  '">' +
                  escapeHtml(wtLabel) +
                  "</button>"
                );
              })
              .join("") +
          "</div>"
        : "";

    const sidebarHtml = filesList.length
      ? '<button type="button" class="diff-file-btn' +
          (!selectedFile ? " is-active" : "") +
          '" data-diff-select-file="">' +
          '<span class="diff-file-name">' +
            escapeHtml(tr("diff.allChangesCount", "All changes ({count})", "全部变更 ({count})", { count: totalFiles })) +
          "</span>" +
        "</button>" +
        filesList
          .map((f) => {
            const active = selectedFile === f.path;
            const noteCount = countAnnotationsForFile(f.path);
            return (
              '<button type="button" class="diff-file-btn' +
                (active ? " is-active" : "") +
                '" data-diff-jump-or-select="' +
                escapeHtml(f.path) +
                '" title="' +
                escapeHtml(f.path) +
                '">' +
                '<span style="display:flex;align-items:center;gap:6px;min-width:0;">' +
                  renderStatusBadgeHtml(f.status) +
                  '<span class="diff-file-name">' + escapeHtml(f.path) + "</span>" +
                "</span>" +
                '<span class="diff-file-stats">' +
                  (f.additions ? '<span class="stat-add">+' + f.additions + "</span>" : "") +
                  (f.deletions ? '<span class="stat-del">-' + f.deletions + "</span>" : "") +
                  (noteCount ? '<span class="stat-note">' + noteCount + "</span>" : "") +
                "</span>" +
              "</button>"
            );
          })
          .join("")
      : '<div class="panel-empty" style="padding:12px;">' + escapeHtml(tr("diff.noFiles", "No changed files", "暂无变更文件")) + "</div>";

    const mobileSelectHtml = filesList.length
      ? '<div class="diff-mobile-picker">' +
          '<label class="sr-only" for="diffFileSelect">' + escapeHtml(tr("diff.selectFile", "Select file", "选择文件")) + "</label>" +
          '<select id="diffFileSelect" class="field-select" data-diff-file-select="1">' +
            '<option value=""' + (!selectedFile ? " selected" : "") + ">" +
              escapeHtml(tr("diff.allChangesCount", "All changes ({count})", "全部变更 ({count})", { count: totalFiles })) +
            "</option>" +
            filesList
              .map((f) => {
                const selected = selectedFile === f.path ? " selected" : "";
                return (
                  '<option value="' +
                  escapeHtml(f.path) +
                  '"' +
                  selected +
                  ">[" +
                  escapeHtml(f.status || "M") +
                  "] " +
                  escapeHtml(f.path) +
                  " (+" +
                  f.additions +
                  "/-" +
                  f.deletions +
                  ")</option>"
                );
              })
              .join("") +
          "</select>" +
        "</div>"
      : "";

    const bodyHtml =
      mobileSelectHtml +
      '<div class="diff-split' + (sidebarCollapsed ? " is-sidebar-collapsed" : "") + '">' +
        '<aside class="diff-files-col"' + (sidebarCollapsed ? ' style="display:none;"' : "") + ">" +
          '<div class="diff-col-title">' +
            escapeHtml(tr("diff.files", "Changed Files", "变更文件")) +
            " (" + totalFiles + ")" +
          "</div>" +
          '<div class="diff-file-list">' + sidebarHtml + "</div>" +
        "</aside>" +
        '<div class="diff-patch-col">' +
          renderPatchContentHtml(filesList) +
        "</div>" +
      "</div>";

    const footerHtml = annotations.length
      ? '<footer class="diff-footer" style="justify-content:space-between;flex-wrap:wrap;">' +
          '<div class="diff-footer-meta" style="font-size:12px;color:var(--text-muted);">' +
            escapeHtml(
              tr(
                "diff.notesSummary",
                "{count} note(s) across {files} file(s)",
                "已标注 {count} 处（涉及 {files} 个文件）",
                { count: annotations.length, files: noteFileCount }
              )
            ) +
          "</div>" +
          '<div class="diff-footer-actions" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<button type="button" class="btn btn-ghost btn-sm" data-clear-notes="1">' +
              escapeHtml(tr("diff.clearNotes", "Clear Notes", "清空批注")) +
            "</button>" +
            '<button type="button" class="btn ' + (directHandler ? "btn-ghost" : "btn-primary") + ' btn-sm" data-insert-notes="1" data-send-notes="1">' +
              escapeHtml(
                directHandler
                  ? tr("diff.insertNotes", "Insert into composer", "填入输入框")
                  : tr("diff.sendNotes", "Send {count} Note(s) to Chat", "将 {count} 条批注发送到对话", { count: annotations.length })
              ) +
            "</button>" +
            (directHandler
              ? '<button type="button" class="btn btn-primary btn-sm" data-send-direct="1">' +
                  escapeHtml(tr("diff.sendDirect", "Send directly to Agent", "直接发送给 Agent")) +
                "</button>"
              : "") +
          "</div>" +
        "</footer>"
      : "";

    drawerEl.innerHTML =
      '<header class="diff-header">' +
        '<div class="diff-header-main">' +
          "<h2>" + escapeHtml(tr("diff.title", "Workspace Git Diff", "工作区 Git 变更")) + "</h2>" +
          '<div class="diff-header-meta">' +
            (branch ? '<span class="pill pill-accent">' + escapeHtml(tr("diff.branch", "Branch", "分支") + ": " + branch) + "</span>" : "") +
            (ahead > 0
              ? '<span class="pill diff-sync-pill is-ahead" style="color:var(--good-text,#4ade80);border-color:rgba(74,222,128,0.4);">↑' + ahead + "</span>"
              : "") +
            (behind > 0
              ? '<span class="pill diff-sync-pill is-behind" style="color:var(--danger-text,#f87171);border-color:rgba(248,113,113,0.4);">↓' + behind + "</span>"
              : "") +
            (totalFiles > 0
              ? '<span class="pill">' + escapeHtml(tr("diff.fileCount", "{count} files", "{count} 文件", { count: totalFiles })) + "</span>"
              : "") +
            (currentCwd ? '<span class="pill">' + escapeHtml(shortenHomePath(currentCwd)) + "</span>" : "") +
          "</div>" +
        "</div>" +
        '<div class="diff-header-actions">' +
          '<button type="button" class="btn btn-ghost btn-sm" data-diff-toggle-sidebar="1">' +
            escapeHtml(
              sidebarCollapsed
                ? tr("diff.showSidebar", "Show files", "显示文件栏")
                : tr("diff.hideSidebar", "Hide files", "收起文件栏")
            ) +
          "</button>" +
          '<button type="button" class="btn btn-ghost btn-sm' + (wrapLines ? " is-active" : "") + '" data-diff-toggle-wrap="1">' +
            escapeHtml(tr("diff.wrapLines", "Wrap", "换行")) +
          "</button>" +
          '<button type="button" class="btn btn-ghost btn-sm" data-diff-refresh="1">' +
            escapeHtml(tr("diff.refresh", "Refresh", "刷新")) +
          "</button>" +
          '<button type="button" class="icon-btn" data-diff-close="1" aria-label="' +
            escapeHtml(tr("diff.close", "Close", "关闭")) +
          '">✕</button>' +
        "</div>" +
      "</header>" +
      worktreeHtml +
      '<div class="diff-body">' + bodyHtml + "</div>" +
      footerHtml;

    if (activeDraftTarget) {
      const ta = drawerEl.querySelector("#diffAnnotateInput");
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

  function buildPromptPayload() {
    return buildDiffAnnotationPrompt(
      {
        cwd: diffData?.repoRoot || currentCwd,
        branch: diffData?.branch || "",
        annotations,
        lang: getLang(),
      },
      getLang()
    );
  }

  if (drawerEl) {
    drawerEl.addEventListener("click", async (e) => {
      if (e.target.closest("[data-diff-close]")) {
        close();
        return;
      }
      if (e.target.closest("[data-diff-refresh]")) {
        loadDiff(currentCwd, { file: selectedFile });
        return;
      }
      if (e.target.closest("[data-diff-toggle-wrap]")) {
        wrapLines = !wrapLines;
        render();
        return;
      }
      if (e.target.closest("[data-diff-toggle-sidebar]")) {
        sidebarCollapsed = !sidebarCollapsed;
        render();
        return;
      }
      const wtBtn = e.target.closest("[data-diff-worktree]");
      if (wtBtn) {
        loadDiff(wtBtn.getAttribute("data-diff-worktree") || "", { file: "" });
        return;
      }
      const selectFileBtn = e.target.closest("[data-diff-select-file]");
      if (selectFileBtn) {
        const nextFile = selectFileBtn.getAttribute("data-diff-select-file") || "";
        activeDraftTarget = null;
        loadDiff(currentCwd, { file: nextFile });
        return;
      }
      const jumpBtn = e.target.closest("[data-diff-jump-or-select]");
      if (jumpBtn) {
        const targetPath = jumpBtn.getAttribute("data-diff-jump-or-select") || "";
        if (!targetPath) return;
        const alreadyLoaded = !selectedFile && !diffData?.truncated && parsedFiles.some((pf) => pf.path === targetPath);
        if (alreadyLoaded) {
          const escaped =
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(targetPath)
              : targetPath.replace(/"/g, '\\"');
          const sec = drawerEl.querySelector('[data-diff-file-anchor="' + escaped + '"]');
          if (sec && typeof sec.scrollIntoView === "function") {
            sec.scrollIntoView({ behavior: "smooth", block: "start" });
            return;
          }
        }
        activeDraftTarget = null;
        loadDiff(currentCwd, { file: targetPath });
        return;
      }
      const posEl = e.target.closest("[data-annotate-pos]");
      if (posEl) {
        const [fStr, lStr] = String(posEl.getAttribute("data-annotate-pos") || "").split(":");
        const pf = parsedFiles[Number(fStr)];
        const ln = pf?.lines?.[Number(lStr)];
        if (pf && ln) {
          const lineNum = ln.line ?? ln.newLine ?? ln.oldLine ?? null;
          if (lineNum !== null) {
            activeDraftTarget = {
              file: pf.path,
              line: lineNum,
              side: ln.side || (ln.kind === "add" ? "add" : ln.kind === "del" ? "del" : "context"),
              code: ln.code ?? ln.text ?? "",
            };
            render();
            return;
          }
        }
      }
      const annBtn = e.target.closest("[data-annotate-file]");
      if (annBtn) {
        const lineAttr = annBtn.getAttribute("data-annotate-line");
        activeDraftTarget = {
          file: annBtn.getAttribute("data-annotate-file") || "",
          line: lineAttr ? Number(lineAttr) : null,
          side: lineAttr ? "context" : "file",
          code: "",
        };
        render();
        return;
      }
      if (e.target.closest("[data-cancel-note]")) {
        activeDraftTarget = null;
        render();
        return;
      }
      const editBtn = e.target.closest("[data-edit-note]");
      if (editBtn) {
        const id = editBtn.getAttribute("data-edit-note");
        const note = annotations.find((a) => a.id === id);
        if (note) {
          activeDraftTarget = {
            file: note.file,
            line: note.line,
            side: note.side || (note.line ? "context" : "file"),
            code: note.code || "",
            editId: note.id,
          };
          render();
        }
        return;
      }
      const remBtn = e.target.closest("[data-remove-note]");
      if (remBtn) {
        const id = remBtn.getAttribute("data-remove-note");
        annotations = annotations.filter((a) => a.id !== id);
        if (activeDraftTarget?.editId === id) activeDraftTarget = null;
        render();
        return;
      }
      if (e.target.closest("[data-clear-notes]")) {
        annotations = [];
        activeDraftTarget = null;
        render();
        return;
      }
      if (e.target.closest("[data-send-direct]")) {
        const prompt = buildPromptPayload();
        if (prompt && directHandler) {
          const snapshot = annotations.slice();
          annotations = [];
          activeDraftTarget = null;
          close();
          await directHandler(prompt, snapshot);
          if (typeof showToast === "function") {
            showToast(tr("diff.notesSentDirect", "Sent diff review comments to Agent.", "已将代码变更批注直接发送给 Agent。"));
          }
        }
        return;
      }
      if (e.target.closest("[data-insert-notes]") || e.target.closest("[data-send-notes]")) {
        const prompt = buildPromptPayload();
        if (prompt && typeof insertHandler === "function") {
          const snapshot = annotations.slice();
          insertHandler(prompt, snapshot);
          annotations = [];
          activeDraftTarget = null;
          close();
          if (typeof showToast === "function") {
            showToast(tr("diff.notesSent", "Inserted diff review comments into composer.", "已将代码变更批注填入输入框。"));
          }
        }
      }
    });

    drawerEl.addEventListener("change", (e) => {
      const sel = e.target.closest("[data-diff-file-select]");
      if (sel) {
        activeDraftTarget = null;
        loadDiff(currentCwd, { file: sel.value || "" });
      }
    });

    drawerEl.addEventListener("keydown", (e) => {
      const ta = e.target.closest?.("#diffAnnotateInput");
      if (!ta) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        activeDraftTarget = null;
        render();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        saveDraftAnnotation(ta.value || "");
      }
    });

    drawerEl.addEventListener("submit", (e) => {
      const form = e.target.closest("[data-diff-note-form]");
      if (!form || !activeDraftTarget) return;
      e.preventDefault();
      saveDraftAnnotation(form.elements.note?.value || "");
    });
  }

  if (backdropEl) {
    backdropEl.addEventListener("click", close);
  }

  return {
    open,
    close,
    refresh: () => loadDiff(currentCwd, { file: selectedFile }),
    render,
    isOpen: () => isOpen,
    destroy: close,
  };
}
