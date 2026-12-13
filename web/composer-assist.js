// "/", "@", and "$" Composer Autocomplete Controller.
// Pure trigger, insertion, and highlight helpers are Node-importable;
// UI controller preserves iOS/iPad soft-keyboard focus and handles IME composition safely.

import { getLang, pickLocalized, t } from "./i18n.js";
import { escapeHtml } from "./rich-render.js";

const TWO_WORD_SLASH_PREFIXES = new Set(["effort", "think", "model", "mode", "sandbox"]);
const BOUNDARY_RE = /[\s,，。、：；！？()（）【】「」\[\]"'<>]/;
const SLASH_BOUNDARY_RE = /\s/;

const SLASH_CATEGORIES = [
  { id: "all", key: "assist.cat.all", en: "All", zh: "全部" },
  { id: "mode", key: "assist.cat.mode", en: "Mode", zh: "模式" },
  { id: "template", key: "assist.cat.template", en: "Templates", zh: "模板" },
  { id: "skill", key: "assist.cat.skill", en: "Skills", zh: "技能" },
  { id: "action", key: "assist.cat.action", en: "Actions", zh: "操作" },
];

const MENTION_CATEGORIES = [
  { id: "all", key: "assist.cat.all", en: "All", zh: "全部" },
  { id: "file", key: "assist.cat.file", en: "Files", zh: "文件" },
  { id: "session", key: "assist.cat.session", en: "Sessions", zh: "会话" },
  { id: "skill", key: "assist.cat.skill", en: "Skills", zh: "技能" },
  { id: "memory", key: "assist.cat.memory", en: "Memory", zh: "记忆" },
  { id: "workspace", key: "assist.cat.workspace", en: "Workspaces", zh: "项目" },
  { id: "agent", key: "assist.cat.agent", en: "Agents", zh: "Agent" },
];

function tr(key, fallbackEn, fallbackZh, lang = getLang()) {
  const activeLang = lang === "zh" ? "zh" : "en";
  const translated = t(key, null, activeLang);
  if (translated && translated !== key) return translated;
  return activeLang === "zh" ? fallbackZh : fallbackEn;
}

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
  const value = String(text ?? "");
  const pos = Number.isInteger(cursorPos)
    ? Math.max(0, Math.min(cursorPos, value.length))
    : value.length;
  const lineStart = value.lastIndexOf("\n", pos - 1) + 1;
  const before = value.slice(lineStart, pos);
  if (!before) return null;

  const maxLookback = Math.min(before.length, 96);
  for (let offset = 1; offset <= maxLookback; offset++) {
    const idxInBefore = before.length - offset;
    const ch = before[idxInBefore];
    if (ch !== "/" && ch !== "@" && ch !== "$") continue;

    const absStart = lineStart + idxInBefore;
    const prevChar = absStart > 0 ? value[absStart - 1] : "";
    const query = before.slice(idxInBefore + 1);

    if (ch === "/") {
      if (prevChar && !SLASH_BOUNDARY_RE.test(prevChar)) continue;
      if (query.includes("/") || query.includes(":")) continue;
      if (/\s/.test(query)) {
        const parts = query.split(/\s+/);
        if (parts.length > 2) continue;
        if (!TWO_WORD_SLASH_PREFIXES.has(parts[0].toLowerCase())) continue;
      }
      return {
        kind: "command",
        trigger: "/",
        query,
        start: absStart,
        end: pos,
      };
    }

    if (ch === "@") {
      if (/\s/.test(query)) return null;
      if (prevChar && !BOUNDARY_RE.test(prevChar)) continue;
      return {
        kind: "mention",
        trigger: "@",
        query,
        start: absStart,
        end: pos,
      };
    }

    if (ch === "$") {
      if (/\s/.test(query)) return null;
      if (prevChar && !BOUNDARY_RE.test(prevChar)) continue;
      return {
        kind: "skill",
        trigger: "$",
        query,
        start: absStart,
        end: pos,
      };
    }
  }

  return null;
}

export const detectComposerTrigger = detectAssistTrigger;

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

export function highlightMatchHtml(rawText, query) {
  const text = String(rawText ?? "");
  const q = String(query || "").trim();
  if (!q) return escapeHtml(text);
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return escapeHtml(text);
  return (
    escapeHtml(text.slice(0, idx)) +
    '<mark class="assist-mark" style="background:rgba(99,102,241,0.28);color:inherit;border-radius:3px;padding:0 2px;">' +
    escapeHtml(text.slice(idx, idx + q.length)) +
    "</mark>" +
    escapeHtml(text.slice(idx + q.length))
  );
}

function localScore(query, primary, secondary = "") {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 10;
  const p = String(primary || "").toLowerCase();
  const s = String(secondary || "").toLowerCase();
  const cleanP = p.replace(/^[/\$@]/, "");
  if (cleanP === q || p === q) return 120;
  if (cleanP.startsWith(q) || p.startsWith(q)) return 95;
  const idx = cleanP.indexOf(q);
  if (idx >= 0) return 75 - Math.min(20, idx);
  if (s.includes(q)) return 45;
  let qi = 0;
  for (let i = 0; i < cleanP.length && qi < q.length; i++) {
    if (cleanP[i] === q[qi]) qi++;
  }
  return qi === q.length ? 26 : 0;
}

function normalizeSlashCategory(item) {
  const cat = String(item?.category || "").toLowerCase();
  if (cat === "mode" || cat === "directive") return "mode";
  if (cat === "template" || cat === "quick-command") return "template";
  if (cat === "skill") return "skill";
  return "action";
}

function normalizeMentionCategory(item) {
  const cat = String(item?.category || item?.type || item?.kind || "").toLowerCase();
  if (cat === "file" || cat === "dir") return "file";
  if (cat === "session") return "session";
  if (cat === "skill") return "skill";
  if (cat === "memory" || cat === "kb") return "memory";
  if (cat === "workspace") return "workspace";
  if (cat === "agent") return "agent";
  return "file";
}

function categoryIcon(item, triggerKind) {
  if (triggerKind === "skill") return "⚡";
  const kind = String(item?.kind || item?.type || item?.category || "").toLowerCase();
  if (kind === "dir") return "📁";
  if (kind === "file") return "📄";
  if (kind === "session") return "⇄";
  if (kind === "skill") return "⚡";
  if (kind === "memory" || kind === "kb") return "🧠";
  if (kind === "workspace") return "⌘";
  if (kind === "agent") return "🤖";
  if (kind === "mode" || kind === "directive") return "🎛";
  if (kind === "template" || kind === "quick-command") return "✦";
  if (kind === "action") return "⚙";
  return "•";
}

export function createComposerAssistController({
  textarea,
  popoverEl,
  getContext,
  fetchCatalog,
  fetchMentions,
  onSelect,
  onApplyOption,
  onOpenPicker,
  onUiAction,
}) {
  let activeTrigger = null;
  let activeCategory = "all";
  let rawItems = [];
  let items = [];
  let activeIndex = 0;
  let fetchSeq = 0;
  let debounceTimer = null;
  let abortCtrl = null;
  let isComposing = false;

  const catalogCache = new Map();

  function abortInFlight() {
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
      abortCtrl = null;
    }
  }

  function close() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    abortInFlight();
    catalogCache.clear();
    activeTrigger = null;
    activeCategory = "all";
    rawItems = [];
    items = [];
    activeIndex = 0;
    if (popoverEl) {
      popoverEl.hidden = true;
      popoverEl.innerHTML = "";
    }
  }

  function invalidateCaches() {
    catalogCache.clear();
  }

  function positionPopover() {
    if (!popoverEl || popoverEl.hidden || !textarea) return;
    if (typeof window === "undefined") return;
    const rect = textarea.getBoundingClientRect();
    const vv = window.visualViewport;
    const vvHeight = vv ? vv.height : window.innerHeight;
    const vvTop = vv ? vv.offsetTop : 0;
    const margin = window.innerWidth <= 680 ? 8 : 12;

    const spaceAbove = rect.top - vvTop - margin;
    const spaceBelow = vvTop + vvHeight - rect.bottom - margin;
    const flipBelow = spaceAbove < 150 && spaceBelow > spaceAbove + 36;
    const avail = flipBelow ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(120, Math.min(320, Math.floor(avail - 10), Math.floor(vvHeight * 0.48)));

    popoverEl.style.maxHeight = Math.round(maxHeight) + "px";
    if (flipBelow) {
      popoverEl.style.bottom = "auto";
      popoverEl.style.top = "calc(100% + 8px)";
    } else {
      popoverEl.style.top = "auto";
      popoverEl.style.bottom = "calc(100% + 8px)";
    }
  }

  function applyCategoryFilter() {
    if (!activeTrigger) {
      items = [];
      return;
    }
    const lang = getLang();
    const q = activeTrigger.query.trim().toLowerCase();

    if (activeTrigger.kind === "skill") {
      const scored = [];
      for (const item of rawItems) {
        if (normalizeSlashCategory(item) !== "skill" && normalizeMentionCategory(item) !== "skill") continue;
        const primary = String(item.altTrigger || item.command || item.label || "").replace(/^\//, "$");
        const hay = collectBilingualText(
          primary,
          item.name,
          item.label,
          item.labelI18n,
          item.description,
          item.descriptionI18n,
          item.detail
        );
        const sc = localScore(q, primary, hay);
        if (sc > 0) {
          scored.push({
            ...item,
            _displayPrimary: primary.startsWith("$") ? primary : "$" + primary,
            _score: sc + (item.installedHere ? 12 : 0),
          });
        }
      }
      scored.sort((a, b) => b._score - a._score || a._displayPrimary.localeCompare(b._displayPrimary));
      items = scored.slice(0, 16);
      activeIndex = Math.min(activeIndex, Math.max(0, items.length - 1));
      return;
    }

    if (activeTrigger.kind === "command") {
      const scored = [];
      for (const item of rawItems) {
        const normCat = normalizeSlashCategory(item);
        if (activeCategory !== "all" && normCat !== activeCategory) continue;
        const primary =
          pickLocalized(item.labelI18n || item.label, lang) ||
          item.command ||
          item.cmd ||
          "";
        const hay = collectBilingualText(
          item.command,
          item.cmd,
          item.altTrigger,
          item.label,
          item.labelI18n,
          item.description,
          item.descriptionI18n,
          item.desc,
          item.insertText,
          item.insertTextI18n
        );
        const sc = Math.max(localScore(q, item.command || item.cmd || primary, hay), localScore(q, primary, hay));
        if (!q || sc > 0) {
          scored.push({
            ...item,
            _score: sc + (normCat === "mode" ? 8 : item.installedHere ? 4 : 0),
          });
        }
      }
      scored.sort((a, b) => b._score - a._score || String(a.command || a.label || "").localeCompare(String(b.command || b.label || "")));
      items = scored.slice(0, 16);
      activeIndex = Math.min(activeIndex, Math.max(0, items.length - 1));
      return;
    }

    // Mention items
    const filtered = rawItems.filter((item) => {
      if (activeCategory === "all") return true;
      return normalizeMentionCategory(item) === activeCategory;
    });
    items = filtered.slice(0, 18);
    activeIndex = Math.min(activeIndex, Math.max(0, items.length - 1));
  }

  function render() {
    if (!popoverEl || !activeTrigger) return;
    const lang = getLang();
    const headerLabel =
      activeTrigger.kind === "command"
        ? tr("assist.commands", "Commands", "斜杠命令", lang)
        : activeTrigger.kind === "skill"
        ? tr("assist.skills", "Skills ($)", "$ 技能快捷调用", lang)
        : tr("assist.mentions", "Mentions", "引用补全", lang);

    const tabs =
      activeTrigger.kind === "command"
        ? SLASH_CATEGORIES
        : activeTrigger.kind === "mention"
        ? MENTION_CATEGORIES
        : [];

    const tabsHtml = tabs.length
      ? '<div class="assist-tabs" style="display:flex;align-items:center;gap:4px;padding:6px 8px;border-bottom:1px solid var(--border);overflow-x:auto;">' +
          tabs
            .map((tab) => {
              const active = tab.id === activeCategory;
              return (
                '<button type="button" class="assist-tab' +
                (active ? " is-active" : "") +
                '" data-assist-cat="' +
                escapeHtml(tab.id) +
                '" style="border:1px solid ' +
                (active ? "rgba(99,102,241,0.5)" : "transparent") +
                ";background:" +
                (active ? "var(--accent-soft)" : "transparent") +
                ";color:" +
                (active ? "var(--accent-text)" : "var(--text-muted)") +
                ';border-radius:999px;padding:3px 9px;font-size:11px;font-weight:600;white-space:nowrap;cursor:pointer;">' +
                escapeHtml(tr(tab.key, tab.en, tab.zh, lang)) +
                "</button>"
              );
            })
            .join("") +
        "</div>"
      : "";

    if (!items.length) {
      popoverEl.innerHTML =
        '<div class="assist-head">' + escapeHtml(headerLabel) + "</div>" +
        tabsHtml +
        '<div class="assist-empty">' + escapeHtml(tr("assist.empty", "No suggestions", "无匹配建议", lang)) + "</div>";
      popoverEl.hidden = false;
      positionPopover();
      return;
    }

    const q = activeTrigger.query;
    const rows = items
      .map((item, idx) => {
        const label =
          item._displayPrimary ||
          pickLocalized(item.labelI18n || item.label, lang) ||
          item.name ||
          item.command ||
          pickLocalized(item.insertTextI18n || item.insertText, lang) ||
          "";
        const desc =
          pickLocalized(item.descriptionI18n || item.description, lang) ||
          item.sublabel ||
          item.detail ||
          item.path ||
          "";
        const badge =
          pickLocalized(item.badgeI18n || item.badge, lang) ||
          item.kind ||
          item.type ||
          item.category ||
          "";
        const isSession = normalizeMentionCategory(item) === "session";
        const highlightQ = isSession
          ? String(q || "").replace(/^session:(?:remote:[^:]+:[^:]+:|[^:]+:)?/i, "")
          : q;
        const icon = categoryIcon(item, activeTrigger.kind);

        return (
          '<button type="button" class="assist-item' +
            (idx === activeIndex ? " is-active" : "") +
            '" data-assist-idx="' +
            idx +
            '" role="option" aria-selected="' +
            (idx === activeIndex ? "true" : "false") +
            '">' +
            '<div class="assist-item-main">' +
              '<span class="assist-item-label">' +
                '<span style="opacity:0.75;margin-right:5px;">' + escapeHtml(icon) + "</span>" +
                highlightMatchHtml(label, highlightQ) +
              "</span>" +
              (badge ? '<span class="assist-item-badge">' + escapeHtml(badge) + "</span>" : "") +
            "</div>" +
            (desc ? '<div class="assist-item-desc">' + escapeHtml(desc) + "</div>" : "") +
          "</button>"
        );
      })
      .join("");

    popoverEl.innerHTML =
      '<div class="assist-head">' + escapeHtml(headerLabel) + "</div>" +
      tabsHtml +
      '<div class="assist-list">' + rows + "</div>";
    popoverEl.hidden = false;
    positionPopover();

    const activeRow = popoverEl.querySelector(".assist-item.is-active");
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "nearest" });
    }
  }

  function stripTriggerFromTextarea(trig) {
    const val = textarea.value;
    const start = Math.max(0, Math.min(trig.start, val.length));
    const end = Math.max(start, Math.min(trig.end, val.length));
    textarea.value = val.slice(0, start) + val.slice(end);
    try {
      textarea.setSelectionRange(start, start);
    } catch {}
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.focus();
  }

  function insertTextAtTrigger(trig, textToInsert) {
    const applied = applyAssistInsertion(textarea.value, trig, textToInsert);
    textarea.value = applied.text;
    try {
      textarea.setSelectionRange(applied.cursor, applied.cursor);
    } catch {}
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.focus();
  }

  function choose(index) {
    const item = items[index];
    if (!item || !activeTrigger || !textarea) return;
    const lang = getLang();
    const trig = { ...activeTrigger };
    close();

    // Handle structured actions when callbacks are wired
    if (item.action && typeof item.action === "object") {
      if (item.action.kind === "set_option" && typeof onApplyOption === "function") {
        stripTriggerFromTextarea(trig);
        onApplyOption(item.action, item);
        if (typeof onSelect === "function") onSelect(item);
        return;
      }
      if (item.action.kind === "open_picker" && typeof onOpenPicker === "function") {
        stripTriggerFromTextarea(trig);
        onOpenPicker(item.action.target, item);
        if (typeof onSelect === "function") onSelect(item);
        return;
      }
      if (item.action.kind === "ui_action" && typeof onUiAction === "function") {
        stripTriggerFromTextarea(trig);
        onUiAction(item.action.name, item);
        if (typeof onSelect === "function") onSelect(item);
        return;
      }
      if (item.action.kind === "insert_text") {
        const textVal = String(
          pickLocalized(item.action.textI18n || item.insertTextI18n || item.action.text || item.insertText, lang) || ""
        ).trimEnd();
        insertTextAtTrigger(trig, textVal);
        if (typeof onSelect === "function") onSelect(item);
        return;
      }
    }

    // Legacy string action support (e.g. "open_diff", "open_memory", "open_handoff", "interrupt")
    if (typeof item.action === "string" && item.action && typeof onUiAction === "function") {
      stripTriggerFromTextarea(trig);
      onUiAction(item.action, item);
      if (typeof onSelect === "function") onSelect(item);
      return;
    }

    const rawInsert = String(
      pickLocalized(item.insertTextI18n || item.insertText, lang) ||
      item.command ||
      item.cmd ||
      item.value ||
      pickLocalized(item.labelI18n || item.label, lang) ||
      ""
    ).trimEnd();
    const hasPrefix = rawInsert.startsWith("/") || rawInsert.startsWith("@") || rawInsert.startsWith("$");

    let insertion = rawInsert;
    if (trig.kind === "skill") {
      insertion = rawInsert.startsWith("$") ? rawInsert : "$" + rawInsert.replace(/^[/\$]/, "");
    } else if (trig.kind === "command" && !hasPrefix) {
      insertion = "/" + rawInsert;
    } else if (trig.kind === "mention" && !hasPrefix) {
      insertion = "@" + rawInsert;
    }

    insertTextAtTrigger(trig, insertion);
    if (typeof onSelect === "function") onSelect(item);
  }

  async function refresh() {
    if (!textarea) return;
    const trigger = detectAssistTrigger(textarea.value, textarea.selectionStart);
    if (!trigger) {
      close();
      return;
    }
    const triggerKindChanged = !activeTrigger || activeTrigger.kind !== trigger.kind;
    activeTrigger = trigger;
    if (triggerKindChanged) {
      activeCategory = "all";
      activeIndex = 0;
    }

    const seq = ++fetchSeq;
    abortInFlight();
    abortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const ctx = typeof getContext === "function" ? getContext() : {};

    try {
      let list = [];
      if (trigger.kind === "command" || trigger.kind === "skill") {
        const cacheKey = String(ctx.harness || "all");
        const cached = catalogCache.get(cacheKey);
        if (cached && Date.now() - cached.at < 15_000) {
          list = cached.commands;
        } else {
          const raw = await fetchCatalog(ctx.harness || "");
          list = Array.isArray(raw) ? raw : Array.isArray(raw?.commands) ? raw.commands : [];
          catalogCache.set(cacheKey, { at: Date.now(), commands: list });
        }
      } else {
        const raw = await fetchMentions(trigger.query, ctx.cwd || "", {
          category: activeCategory,
          harness: ctx.harness || "",
          signal: abortCtrl?.signal,
        });
        list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
      }
      if (seq !== fetchSeq) return;
      rawItems = list;
      applyCategoryFilter();
      activeIndex = 0;
      render();
    } catch (err) {
      if (seq !== fetchSeq || err?.name === "AbortError") return;
      rawItems = [];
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
    if (
      (event.key === "Enter" || event.key === "Tab") &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !isComposing &&
      !event.isComposing &&
      event.keyCode !== 229 &&
      items.length
    ) {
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
    textarea.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    textarea.addEventListener("compositionend", () => {
      isComposing = false;
      scheduleRefresh();
    });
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
    // Preserve desktop & iOS/iPad soft-keyboard focus when tapping tabs or options.
    popoverEl.addEventListener("mousedown", (e) => e.preventDefault());
    popoverEl.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") e.preventDefault();
    });
    popoverEl.addEventListener("click", (e) => {
      const catBtn = e.target.closest("[data-assist-cat]");
      if (catBtn) {
        e.preventDefault();
        activeCategory = catBtn.getAttribute("data-assist-cat") || "all";
        activeIndex = 0;
        if (activeTrigger?.kind === "mention") {
          refresh();
        } else {
          applyCategoryFilter();
          render();
        }
        return;
      }
      const btn = e.target.closest("[data-assist-idx]");
      if (!btn) return;
      e.preventDefault();
      choose(Number(btn.getAttribute("data-assist-idx")));
    });
  }

  if (typeof window !== "undefined") {
    window.addEventListener("resize", positionPopover);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", positionPopover);
      window.visualViewport.addEventListener("scroll", positionPopover);
    }
  }

  return {
    refresh,
    render,
    close,
    handleKeyDown,
    insertTriggerChar,
    invalidateCaches,
    isOpen: () => Boolean(activeTrigger && popoverEl && !popoverEl.hidden),
  };
}
