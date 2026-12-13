// "/" Command and "@" Mention Composer Autocomplete.
// Pure trigger helpers are Node-importable; UI controller preserves iOS soft-keyboard focus.

import { getLang, pickLocalized, t } from "./i18n.js";
import { escapeHtml } from "./rich-render.js";

function collectBilingualText(...values) {
  const parts = [];
  for (const val of values) {
    if (!val) continue;
    if (typeof val === "string") {
      parts.push(val);
    } else if (typeof val === "object") {
      if (typeof val.en === "string") parts.push(val.en);
      if (typeof val.zh === "string") parts.push(val.zh);
    }
  }
  return parts.join(" ").toLowerCase();
}

export function detectAssistTrigger(text, cursorPos) {
  const value = String(text || "");
  const pos = Number.isInteger(cursorPos) ? Math.max(0, Math.min(cursorPos, value.length)) : value.length;
  const before = value.slice(0, pos);

  // Slash command at start of input or after whitespace
  const slashMatch = before.match(/(?:^|\s)(\/[\w.-]*)$/);
  if (slashMatch) {
    const token = slashMatch[1];
    return {
      kind: "command",
      trigger: "/",
      query: token.slice(1),
      start: pos - token.length,
      end: pos
    };
  }

  // @ mention after start or whitespace
  const mentionMatch = before.match(/(?:^|\s)(@[^\s]*)$/);
  if (mentionMatch) {
    const token = mentionMatch[1];
    return {
      kind: "mention",
      trigger: "@",
      query: token.slice(1),
      start: pos - token.length,
      end: pos
    };
  }

  return null;
}

export function applyAssistInsertion(text, trigger, insertText) {
  const value = String(text || "");
  const start = Math.max(0, Math.min(trigger.start, value.length));
  const end = Math.max(start, Math.min(trigger.end, value.length));
  const replacement = String(insertText || "");
  const suffix = value.slice(end);
  const needsSpace = replacement && !replacement.endsWith(" ") && (!suffix || !/^\s/.test(suffix));
  const nextText = value.slice(0, start) + replacement + (needsSpace ? " " : "") + suffix;
  const nextCursor = start + replacement.length + (needsSpace ? 1 : 0);
  return { text: nextText, cursor: nextCursor };
}

export function createComposerAssistController({
  textarea,
  popoverEl,
  getContext,
  fetchCatalog,
  fetchMentions,
  onSelect
}) {
  let activeTrigger = null;
  let items = [];
  let activeIndex = 0;
  let fetchSeq = 0;
  let debounceTimer = null;

  function close() {
    activeTrigger = null;
    items = [];
    activeIndex = 0;
    if (popoverEl) {
      popoverEl.hidden = true;
      popoverEl.innerHTML = "";
    }
  }

  function positionPopover() {
    if (!popoverEl || popoverEl.hidden || !textarea) return;
    if (typeof window === "undefined") return;
    const rect = textarea.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewportHeight = vv ? vv.height : window.innerHeight;
    const spaceAbove = rect.top - (vv ? vv.offsetTop : 0);
    const maxHeight = Math.max(140, Math.min(280, spaceAbove - 16, viewportHeight * 0.45));
    popoverEl.style.maxHeight = Math.round(maxHeight) + "px";
  }

  function render() {
    if (!popoverEl || !activeTrigger) return;
    const lang = getLang();
    const headerLabel = activeTrigger.kind === "command" ? t("assist.commands") : t("assist.mentions");
    if (!items.length) {
      popoverEl.innerHTML =
        '<div class="assist-head">' + escapeHtml(headerLabel) + "</div>" +
        '<div class="assist-empty">' + escapeHtml(t("assist.empty")) + "</div>";
      popoverEl.hidden = false;
      positionPopover();
      return;
    }

    const rows = items
      .map((item, idx) => {
        const label =
          pickLocalized(item.labelI18n || item.label, lang) ||
          item.name ||
          item.command ||
          pickLocalized(item.insertTextI18n || item.insertText, lang) ||
          "";
        const desc =
          pickLocalized(item.descriptionI18n || item.description, lang) ||
          item.detail ||
          item.path ||
          "";
        const badge = item.kind || item.category || "";
        return (
          '<button type="button" class="assist-item' + (idx === activeIndex ? " is-active" : "") + '" data-assist-idx="' + idx + '">' +
            '<div class="assist-item-main">' +
              '<span class="assist-item-label">' + escapeHtml(label) + "</span>" +
              (badge ? '<span class="assist-item-badge">' + escapeHtml(badge) + "</span>" : "") +
            "</div>" +
            (desc ? '<div class="assist-item-desc">' + escapeHtml(desc) + "</div>" : "") +
          "</button>"
        );
      })
      .join("");

    popoverEl.innerHTML =
      '<div class="assist-head">' + escapeHtml(headerLabel) + "</div>" +
      '<div class="assist-list">' + rows + "</div>";
    popoverEl.hidden = false;
    positionPopover();
  }

  function choose(index) {
    const item = items[index];
    if (!item || !activeTrigger || !textarea) return;
    const lang = getLang();
    const rawInsert = String(
      pickLocalized(item.insertTextI18n || item.insertText, lang) ||
      item.command ||
      item.value ||
      pickLocalized(item.labelI18n || item.label, lang) ||
      ""
    ).trimEnd();
    const hasPrefix = rawInsert.startsWith("/") || rawInsert.startsWith("@") || rawInsert.startsWith("$");
    const insertion = activeTrigger.kind === "command" && !rawInsert.startsWith("/")
      ? "/" + rawInsert
      : (activeTrigger.kind === "mention" && !hasPrefix ? "@" + rawInsert : rawInsert);

    const applied = applyAssistInsertion(textarea.value, activeTrigger, insertion);
    textarea.value = applied.text;
    try {
      textarea.setSelectionRange(applied.cursor, applied.cursor);
    } catch {}
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    if (typeof onSelect === "function") onSelect(item);
    close();
    textarea.focus();
  }

  async function refresh() {
    if (!textarea) return;
    const trigger = detectAssistTrigger(textarea.value, textarea.selectionStart);
    if (!trigger) {
      close();
      return;
    }
    activeTrigger = trigger;
    const seq = ++fetchSeq;
    const ctx = typeof getContext === "function" ? getContext() : {};
    try {
      let list = [];
      if (trigger.kind === "command") {
        const raw = await fetchCatalog(ctx.harness || "");
        const q = trigger.query.toLowerCase();
        list = (Array.isArray(raw) ? raw : []).filter((c) => {
          const hay = collectBilingualText(
            c.command,
            c.label,
            c.labelI18n,
            c.description,
            c.descriptionI18n,
            c.insertText,
            c.insertTextI18n
          );
          return !q || hay.includes(q);
        });
      } else {
        const raw = await fetchMentions(trigger.query, ctx.cwd || "");
        list = Array.isArray(raw) ? raw : [];
      }
      if (seq !== fetchSeq) return;
      items = list.slice(0, 12);
      activeIndex = 0;
      render();
    } catch {
      if (seq !== fetchSeq) return;
      items = [];
      render();
    }
  }

  function scheduleRefresh() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(refresh, 70);
  }

  function handleKeyDown(event) {
    if (!activeTrigger || !popoverEl || popoverEl.hidden) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length) {
        activeIndex = (activeIndex + 1) % items.length;
        render();
      }
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length) {
        activeIndex = (activeIndex - 1 + items.length) % items.length;
        render();
      }
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && items.length) {
      event.preventDefault();
      choose(activeIndex);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return true;
    }
    return false;
  }

  function insertTriggerChar(ch) {
    if (!textarea) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const prefix = textarea.value.slice(0, start);
    const needsSpace = prefix.length > 0 && !/\s$/.test(prefix);
    const insert = (needsSpace ? " " : "") + ch;
    textarea.value = prefix + insert + textarea.value.slice(end);
    const nextPos = start + insert.length;
    textarea.focus();
    try {
      textarea.setSelectionRange(nextPos, nextPos);
    } catch {}
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    refresh();
  }

  if (textarea) {
    textarea.addEventListener("input", scheduleRefresh);
    textarea.addEventListener("click", scheduleRefresh);
    textarea.addEventListener("blur", () => {
      setTimeout(() => {
        if (typeof document !== "undefined" && popoverEl && !popoverEl.contains(document.activeElement)) {
          close();
        }
      }, 140);
    });
  }

  if (popoverEl) {
    // Prevent blur on desktop & iOS Safari so tapping an autocomplete option preserves soft keyboard focus.
    popoverEl.addEventListener("mousedown", (e) => e.preventDefault());
    popoverEl.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") e.preventDefault();
    });
    popoverEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-assist-idx]");
      if (!btn) return;
      e.preventDefault();
      choose(Number(btn.getAttribute("data-assist-idx")));
    });
  }

  if (typeof window !== "undefined" && window.visualViewport) {
    window.visualViewport.addEventListener("resize", positionPopover);
  }

  return {
    refresh,
    render,
    close,
    handleKeyDown,
    insertTriggerChar,
    isOpen: () => Boolean(activeTrigger && popoverEl && !popoverEl.hidden)
  };
}
