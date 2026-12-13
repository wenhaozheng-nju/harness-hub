// On-demand Workspace Git Diff Drawer with inline annotations.
// Pure unified-diff parser & prompt builder are Node-importable.

import { getLang, t } from "./i18n.js";
import { escapeHtml, shortenHomePath } from "./rich-render.js";

export function parseUnifiedDiff(diffText) {
  const text = String(diffText || "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return [];

  const lines = text.split("\n");
  const files = [];
  let current = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = {
        path: m ? m[2] : line.slice(11).trim(),
        oldPath: m ? m[1] : "",
        added: 0,
        removed: 0,
        lines: []
      };
      files.push(current);
      continue;
    }
    if (!current) {
      if (line.startsWith("--- ") || line.startsWith("+++ ")) {
        const clean = line.slice(4).replace(/^[ab]\//, "").trim();
        current = { path: clean || "patch", oldPath: clean || "", added: 0, removed: 0, lines: [] };
        files.push(current);
      } else {
        continue;
      }
    }
    if (line.startsWith("+++ b/")) {
      current.path = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("index ") || line.startsWith("new file") || line.startsWith("deleted file")) {
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      current.lines.push({ kind: "hunk", text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith("+")) {
      current.added += 1;
      current.lines.push({ kind: "add", text: line.slice(1), oldLine: null, newLine: newLine++ });
      continue;
    }
    if (line.startsWith("-")) {
      current.removed += 1;
      current.lines.push({ kind: "del", text: line.slice(1), oldLine: oldLine++, newLine: null });
      continue;
    }
    if (line.startsWith(" ") || line === "") {
      current.lines.push({ kind: "ctx", text: line.startsWith(" ") ? line.slice(1) : "", oldLine: oldLine++, newLine: newLine++ });
    }
  }

  return files;
}

export function buildDiffAnnotationPrompt(annotations, lang = getLang()) {
  const list = Array.isArray(annotations) ? annotations.filter((a) => a && a.text && a.text.trim()) : [];
  if (!list.length) return "";
  const header = t("diff.notesPromptHeader", null, lang);
  const body = list
    .map((item, idx) => {
      const loc = item.line
        ? item.file + ":" + item.line
        : item.file;
      return (idx + 1) + ". [" + loc + "] " + item.text.trim();
    })
    .join("\n");
  return header + "\n\n" + body;
}

export function createDiffDrawerController({
  drawerEl,
  backdropEl,
  apiFetch,
  onSendNotes,
  showToast
}) {
  let isOpen = false;
  let currentCwd = "";
  let loading = false;
  let diffData = null;
  let parsedFiles = [];
  let selectedPath = "";
  let annotations = [];
  let activeDraftTarget = null;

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

  function close() {
    activeDraftTarget = null;
    setDrawerVisible(false);
  }

  async function loadDiff(cwd) {
    currentCwd = cwd || currentCwd || "";
    loading = true;
    render();
    try {
      const qs = currentCwd ? "?cwd=" + encodeURIComponent(currentCwd) : "";
      const data = await apiFetch("/api/workspace/diff" + qs);
      diffData = data || {};
      const parsed = parseUnifiedDiff(diffData.diff || "");
      if (parsed.length) {
        parsedFiles = parsed;
      } else if (Array.isArray(diffData.files) && diffData.files.length) {
        parsedFiles = diffData.files.map((f) => ({
          path: typeof f === "string" ? f : (f.path || f.file || "file"),
          added: Number(f?.added || f?.insertions || 0),
          removed: Number(f?.removed || f?.deletions || 0),
          lines: []
        }));
      } else {
        parsedFiles = [];
      }
      if (!parsedFiles.some((f) => f.path === selectedPath)) {
        selectedPath = parsedFiles[0]?.path || "";
      }
    } catch (err) {
      diffData = { ok: false, error: err?.message || String(err) };
      parsedFiles = [];
      selectedPath = "";
    } finally {
      loading = false;
      render();
    }
  }

  async function open(cwd = "") {
    setDrawerVisible(true);
    await loadDiff(cwd);
  }

  function render() {
    if (!drawerEl) return;
    const branch = diffData?.branch || "";
    const worktrees = Array.isArray(diffData?.worktrees) ? diffData.worktrees : [];
    const currentFile = parsedFiles.find((f) => f.path === selectedPath) || parsedFiles[0] || null;

    const worktreeHtml = worktrees.length > 1
      ? '<div class="diff-worktrees">' +
          '<span class="diff-meta-label">' + escapeHtml(t("diff.worktrees")) + "</span>" +
          worktrees
            .map((wt) => {
              const wtPath = typeof wt === "string" ? wt : (wt.path || wt.cwd || "");
              const wtLabel = typeof wt === "string" ? shortenHomePath(wt) : (wt.branch || shortenHomePath(wtPath));
              const active = wtPath && wtPath === currentCwd;
              return '<button type="button" class="chip-btn' + (active ? " is-active" : "") + '" data-diff-worktree="' + escapeHtml(wtPath) + '">' + escapeHtml(wtLabel) + "</button>";
            })
            .join("") +
        "</div>"
      : "";

    let bodyHtml = "";
    if (loading) {
      bodyHtml = '<div class="panel-empty">' + escapeHtml(t("diff.loading")) + "</div>";
    } else if (!parsedFiles.length) {
      const msg = diffData?.error || t("diff.empty");
      bodyHtml = '<div class="panel-empty">' + escapeHtml(msg) + "</div>";
    } else {
      const fileListHtml = parsedFiles
        .map((f) => {
          const active = currentFile && f.path === currentFile.path;
          const noteCount = annotations.filter((a) => a.file === f.path).length;
          return (
            '<button type="button" class="diff-file-btn' + (active ? " is-active" : "") + '" data-diff-file="' + escapeHtml(f.path) + '">' +
              '<span class="diff-file-name">' + escapeHtml(f.path) + "</span>" +
              '<span class="diff-file-stats">' +
                (f.added ? '<span class="stat-add">+' + f.added + "</span>" : "") +
                (f.removed ? '<span class="stat-del">-' + f.removed + "</span>" : "") +
                (noteCount ? '<span class="stat-note">' + noteCount + "</span>" : "") +
              "</span>" +
            "</button>"
          );
        })
        .join("");

      const mobileSelectHtml =
        '<div class="diff-mobile-picker">' +
          '<label class="sr-only" for="diffFileSelect">' + escapeHtml(t("diff.selectFile")) + "</label>" +
          '<select id="diffFileSelect" class="field-select" data-diff-file-select="1">' +
            parsedFiles
              .map((f) => {
                const selected = currentFile && f.path === currentFile.path ? " selected" : "";
                return '<option value="' + escapeHtml(f.path) + '"' + selected + ">" + escapeHtml(f.path) + " (+" + f.added + "/-" + f.removed + ")</option>";
              })
              .join("") +
          "</select>" +
        "</div>";

      const linesHtml = currentFile && currentFile.lines.length
        ? '<div class="diff-code-table">' +
            currentFile.lines
              .map((ln) => {
                const lineNum = ln.newLine ?? ln.oldLine ?? "";
                const prefix = ln.kind === "add" ? "+" : (ln.kind === "del" ? "-" : (ln.kind === "hunk" ? "" : " "));
                const clickable = ln.kind !== "hunk" && lineNum !== "";
                return (
                  '<div class="diff-line is-' + ln.kind + '">' +
                    '<span class="diff-ln">' + escapeHtml(ln.oldLine ?? "") + "</span>" +
                    '<span class="diff-ln">' + escapeHtml(ln.newLine ?? "") + "</span>" +
                    '<span class="diff-code-text">' + escapeHtml(prefix + ln.text) + "</span>" +
                    (clickable
                      ? '<button type="button" class="diff-annotate-btn" data-annotate-file="' + escapeHtml(currentFile.path) + '" data-annotate-line="' + escapeHtml(lineNum) + '" title="' + escapeHtml(t("diff.addNote")) + '">+</button>'
                      : '<span class="diff-annotate-spacer"></span>') +
                  "</div>"
                );
              })
              .join("") +
          "</div>"
        : '<div class="panel-empty">' + escapeHtml(currentFile ? currentFile.path : t("diff.empty")) + "</div>";

      const draftBoxHtml = activeDraftTarget
        ? '<form class="diff-note-form" data-diff-note-form="1">' +
            '<div class="diff-note-target">' +
              escapeHtml(activeDraftTarget.file) +
              (activeDraftTarget.line ? " · " + escapeHtml(t("diff.lineLabel", { line: activeDraftTarget.line })) : " · " + escapeHtml(t("diff.fileNoteLabel"))) +
            "</div>" +
            '<textarea class="field-textarea" rows="2" name="note" required placeholder="' + escapeHtml(t("diff.notePlaceholder")) + '"></textarea>' +
            '<div class="diff-note-form-actions">' +
              '<button type="button" class="btn btn-ghost btn-sm" data-cancel-note="1">' + escapeHtml(t("common.cancel")) + "</button>" +
              '<button type="submit" class="btn btn-primary btn-sm">' + escapeHtml(t("diff.saveNote")) + "</button>" +
            "</div>" +
          "</form>"
        : "";

      const fileNotes = currentFile ? annotations.filter((a) => a.file === currentFile.path) : [];
      const notesListHtml = fileNotes.length
        ? '<div class="diff-notes-list">' +
            fileNotes
              .map((note) => (
                '<div class="diff-note-card">' +
                  '<div class="diff-note-head">' +
                    '<span>' + escapeHtml(note.line ? t("diff.lineLabel", { line: note.line }) : t("diff.fileNoteLabel")) + "</span>" +
                    '<button type="button" class="icon-mini-btn" data-remove-note="' + escapeHtml(note.id) + '" aria-label="' + escapeHtml(t("common.delete")) + '">✕</button>' +
                  "</div>" +
                  '<div class="diff-note-body">' + escapeHtml(note.text) + "</div>" +
                "</div>"
              ))
              .join("") +
          "</div>"
        : "";

      bodyHtml =
        mobileSelectHtml +
        '<div class="diff-split">' +
          '<aside class="diff-files-col">' +
            '<div class="diff-col-title">' + escapeHtml(t("diff.files")) + " (" + parsedFiles.length + ")</div>" +
            '<div class="diff-file-list">' + fileListHtml + "</div>" +
          "</aside>" +
          '<div class="diff-patch-col">' +
            (currentFile
              ? '<div class="diff-patch-head">' +
                  '<span class="diff-patch-path">' + escapeHtml(currentFile.path) + "</span>" +
                  '<button type="button" class="btn btn-ghost btn-sm" data-annotate-file="' + escapeHtml(currentFile.path) + '" data-annotate-line="">+ ' + escapeHtml(t("diff.addNote")) + "</button>" +
                "</div>"
              : "") +
            draftBoxHtml +
            notesListHtml +
            linesHtml +
          "</div>" +
        "</div>";
    }

    const footerHtml = annotations.length
      ? '<footer class="diff-footer">' +
          '<button type="button" class="btn btn-ghost" data-clear-notes="1">' + escapeHtml(t("diff.clearNotes")) + "</button>" +
          '<button type="button" class="btn btn-primary" data-send-notes="1">' + escapeHtml(t("diff.sendNotes", { count: annotations.length })) + "</button>" +
        "</footer>"
      : "";

    drawerEl.innerHTML =
      '<header class="diff-header">' +
        '<div class="diff-header-main">' +
          '<h2>' + escapeHtml(t("diff.title")) + "</h2>" +
          '<div class="diff-header-meta">' +
            (branch ? '<span class="pill pill-accent">' + escapeHtml(t("diff.branch") + ": " + branch) + "</span>" : "") +
            (currentCwd ? '<span class="pill">' + escapeHtml(shortenHomePath(currentCwd)) + "</span>" : "") +
          "</div>" +
        "</div>" +
        '<div class="diff-header-actions">' +
          '<button type="button" class="btn btn-ghost btn-sm" data-diff-refresh="1">' + escapeHtml(t("diff.refresh")) + "</button>" +
          '<button type="button" class="icon-btn" data-diff-close="1" aria-label="' + escapeHtml(t("diff.close")) + '">✕</button>' +
        "</div>" +
      "</header>" +
      worktreeHtml +
      '<div class="diff-body">' + bodyHtml + "</div>" +
      footerHtml;
  }

  if (drawerEl) {
    drawerEl.addEventListener("click", (e) => {
      if (e.target.closest("[data-diff-close]")) {
        close();
        return;
      }
      if (e.target.closest("[data-diff-refresh]")) {
        loadDiff(currentCwd);
        return;
      }
      const wtBtn = e.target.closest("[data-diff-worktree]");
      if (wtBtn) {
        loadDiff(wtBtn.getAttribute("data-diff-worktree") || "");
        return;
      }
      const fileBtn = e.target.closest("[data-diff-file]");
      if (fileBtn) {
        selectedPath = fileBtn.getAttribute("data-diff-file") || "";
        activeDraftTarget = null;
        render();
        return;
      }
      const annBtn = e.target.closest("[data-annotate-file]");
      if (annBtn) {
        const lineAttr = annBtn.getAttribute("data-annotate-line");
        activeDraftTarget = {
          file: annBtn.getAttribute("data-annotate-file") || "",
          line: lineAttr ? Number(lineAttr) : null
        };
        render();
        const ta = drawerEl.querySelector('textarea[name="note"]');
        if (ta) ta.focus();
        return;
      }
      if (e.target.closest("[data-cancel-note]")) {
        activeDraftTarget = null;
        render();
        return;
      }
      const remBtn = e.target.closest("[data-remove-note]");
      if (remBtn) {
        const id = remBtn.getAttribute("data-remove-note");
        annotations = annotations.filter((a) => a.id !== id);
        render();
        return;
      }
      if (e.target.closest("[data-clear-notes]")) {
        annotations = [];
        render();
        return;
      }
      if (e.target.closest("[data-send-notes]")) {
        const prompt = buildDiffAnnotationPrompt(annotations, getLang());
        if (prompt && typeof onSendNotes === "function") {
          onSendNotes(prompt);
          annotations = [];
          close();
          if (typeof showToast === "function") showToast(t("diff.notesSent"));
        }
      }
    });

    drawerEl.addEventListener("change", (e) => {
      const sel = e.target.closest("[data-diff-file-select]");
      if (sel) {
        selectedPath = sel.value;
        activeDraftTarget = null;
        render();
      }
    });

    drawerEl.addEventListener("submit", (e) => {
      const form = e.target.closest("[data-diff-note-form]");
      if (!form || !activeDraftTarget) return;
      e.preventDefault();
      const noteText = String(form.elements.note?.value || "").trim();
      if (!noteText) return;
      annotations.push({
        id: "n-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
        file: activeDraftTarget.file,
        line: activeDraftTarget.line,
        text: noteText
      });
      activeDraftTarget = null;
      render();
    });
  }

  if (backdropEl) {
    backdropEl.addEventListener("click", close);
  }

  return {
    open,
    close,
    refresh: () => loadDiff(currentCwd),
    render,
    isOpen: () => isOpen
  };
}
