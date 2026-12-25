const MENTION_CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "file", label: "文件" },
  { id: "skill", label: "技能" },
  { id: "workspace", label: "项目" },
  { id: "agent", label: "Agent" },
  { id: "kb", label: "记忆" },
  { id: "session", label: "会话" },
];

const SLASH_CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "mode", label: "模式" },
  { id: "skill", label: "技能" },
  { id: "template", label: "模板" },
  { id: "action", label: "操作" },
];

const TWO_WORD_SLASH_PREFIXES = new Set(["effort", "think"]);
const AT_BOUNDARY_RE = /[\s,，。、：；！？()（）【】「」\[\]"'<>]/;
const SLASH_BOUNDARY_RE = /[\s，。、：；！？（【「]/;
const CJK_MENTION_BOUNDARY_RE = /\p{Script=Han}/u;
const TRIGGER_CHARACTERS = { "@": "@", "＠": "@", "/": "/", "／": "/", "$": "$", "＄": "$" };

export function detectComposerTrigger(text, cursorPos) {
  const str = String(text ?? "");
  const pos = Math.max(0, Math.min(Number(cursorPos ?? str.length), str.length));
  const scanStart = Math.max(0, pos - 88);
  const tail = str.slice(scanStart, pos);
  const lineOffset = tail.lastIndexOf("\n") + 1;
  const lineStart = scanStart + lineOffset;
  const before = tail.slice(lineOffset);
  if (!before) return null;

  // Scan backwards for the closest valid trigger (@, /, or $)
  for (let offset = 1; offset <= before.length; offset++) {
    const idxInBefore = before.length - offset;
    const ch = TRIGGER_CHARACTERS[before[idxInBefore]];
    if (!ch) continue;

    const absStart = lineStart + idxInBefore;
    const prevChar = absStart > 0 ? str[absStart - 1] : "";
    const query = before.slice(idxInBefore + 1);

    if (ch === "/") {
      if (prevChar && !SLASH_BOUNDARY_RE.test(prevChar)) continue;
      // Avoid matching URLs or file paths
      if (/[/／:]/.test(query)) continue;
      if (/\s/.test(query)) {
        const parts = query.split(/\s+/);
        if (parts.length > 2) continue;
        if (!TWO_WORD_SLASH_PREFIXES.has(parts[0].toLowerCase())) continue;
      }
      return { trigger: "/", start: absStart, end: pos, query };
    }

    if (ch === "@") {
      if (/\s/.test(query)) return null;
      if (prevChar && !AT_BOUNDARY_RE.test(prevChar) && !CJK_MENTION_BOUNDARY_RE.test(prevChar)) continue;
      return { trigger: "@", start: absStart, end: pos, query };
    }

    if (ch === "$") {
      if (/\s/.test(query)) return null;
      if (prevChar && !AT_BOUNDARY_RE.test(prevChar)) continue;
      return { trigger: "$", start: absStart, end: pos, query };
    }
  }
  return null;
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

function highlightEsc(text, query, esc) {
  const raw = String(text ?? "");
  const q = String(query || "").trim();
  if (!q) return esc(raw);
  const idx = raw.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return esc(raw);
  return (
    esc(raw.slice(0, idx)) +
    "<mark>" +
    esc(raw.slice(idx, idx + q.length)) +
    "</mark>" +
    esc(raw.slice(idx + q.length))
  );
}

import { shortenHomePath } from "./rich-render.js";

const SESSION_HARNESS_META = {
  codex: { label: "Codex", short: "Codex" },
  openclaw: { label: "OpenClaw", short: "Claw" },
  copilot: { label: "Copilot", short: "Copilot" },
  antigravity: { label: "反重力", short: "反重力" },
  muse: { label: "Muse", short: "Muse" },
  claude: { label: "Claude Code", short: "Claude" },
  gemini: { label: "Gemini", short: "Gemini" },
  ollama: { label: "Ollama", short: "Ollama" },
  demo: { label: "Demo", short: "Demo" },
};

function isSessionMention(item) {
  return Boolean(item && (item.kind === "session" || item.category === "session"));
}

function resolveSessionHarness(item) {
  const direct = String(item?.harness || "").trim().toLowerCase();
  if (direct) return direct;
  const fromInsert = String(item?.insertText || "").match(/^@session:([a-z0-9_-]+):/i);
  if (fromInsert) return fromInsert[1].toLowerCase();
  const fromId = String(item?.id || "").match(/^(?:session|sess):([a-z0-9_-]+):/i);
  if (fromId) return fromId[1].toLowerCase();
  return "";
}

function categoryIcon(item) {
  if (isSessionMention(item)) return "⇄";
  const cat = item?.category || item?.kind || "";
  if (cat === "file") return item.kind === "dir" ? "📁" : "📄";
  if (cat === "skill") return "⚡";
  if (cat === "workspace") return "⌘";
  if (cat === "agent") return "🤖";
  if (cat === "kb") return "🧠";
  if (cat === "mode") return "🎛";
  if (cat === "template") return "✦";
  if (cat === "action") return "⚙";
  return "•";
}

function shortHome(p) {
  const s = String(p || "");
  if (!s || s.startsWith("__")) return "";
  return shortenHomePath(s);
}

export function createComposerAssist({ api, esc, getContext, onApplyOption, onOpenPicker, onUiAction }) {
  let popoverEl = null;
  let activeTextarea = null;
  let activeRole = "launchpad"; // "launchpad" | "followup"
  let activeTrigger = null; // { trigger, start, end, query }
  let activeCategory = "all";
  let currentItems = [];
  let selectedIdx = 0;
  let remoteLoading = false;
  let debounceTimer = null;
  let abortCtrl = null;
  let remoteCwdLabel = "";
  let suggestionRevision = 0;

  const catalogCache = new Map();
  const mentionCache = new Map();

  function ensurePopover() {
    if (popoverEl && document.body.contains(popoverEl)) return popoverEl;
    popoverEl = document.createElement("div");
    popoverEl.id = "composerAssistPopover";
    popoverEl.className = "composer-assist-popover hidden";
    popoverEl.setAttribute("role", "listbox");
    document.body.appendChild(popoverEl);

    popoverEl.addEventListener("mousedown", (e) => {
      // Keep textarea focused and mobile soft-keyboard open when tapping popup controls
      e.preventDefault();
    });
    popoverEl.addEventListener("click", (e) => {
      const catBtn = e.target.closest("[data-assist-cat]");
      if (catBtn) {
        activeCategory = catBtn.dataset.assistCat || "all";
        selectedIdx = 0;
        refreshSuggestions({ immediateRemote: true });
        return;
      }
      const closeBtn = e.target.closest("[data-assist-close]");
      if (closeBtn) {
        close();
        return;
      }
      const row = e.target.closest("[data-assist-idx]");
      if (row) {
        const idx = Number(row.dataset.assistIdx);
        if (Number.isFinite(idx) && currentItems[idx]) {
          acceptItem(currentItems[idx]);
        }
      }
    });
    return popoverEl;
  }

  function isOpen() {
    return Boolean(popoverEl && !popoverEl.classList.contains("hidden") && activeTrigger);
  }

  function close() {
    suggestionRevision += 1;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {}
      abortCtrl = null;
    }
    activeTrigger = null;
    currentItems = [];
    selectedIdx = 0;
    remoteLoading = false;
    if (popoverEl) {
      popoverEl.classList.add("hidden");
      popoverEl.innerHTML = "";
    }
  }

  function positionPopover() {
    if (!popoverEl || !activeTextarea || popoverEl.classList.contains("hidden")) return;
    const anchorEl = activeTextarea.closest(".followup-input-row, .ast-composer-box") || activeTextarea;
    const rect = anchorEl.getBoundingClientRect();
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvTop = vv ? vv.offsetTop : 0;
    const isMobile = window.innerWidth <= 680;
    const margin = isMobile ? 8 : 12;
    const gap = 6;
    const minLeft = vvLeft + margin;
    const minTop = vvTop + margin;
    const maxBottom = vvTop + vh - margin;
    const width = Math.max(0, Math.min(vw - margin * 2, isMobile ? vw : Math.min(560, Math.max(300, rect.width + 16))));
    const left = isMobile ? minLeft : Math.max(minLeft, Math.min(rect.left, vvLeft + vw - width - margin));
    const spaceAbove = rect.top - minTop - gap;
    const spaceBelow = maxBottom - rect.bottom - gap;
    const anchorNearBottom = activeRole !== "launchpad" || document.documentElement.classList.contains("kbd-open");
    const preferAbove = (anchorNearBottom && spaceAbove >= 132) || (spaceBelow < 210 && spaceAbove > spaceBelow);
    const maxH = Math.max(0, Math.min(340, maxBottom - minTop, preferAbove ? spaceAbove : spaceBelow));
    popoverEl.style.width = Math.round(width) + "px";
    popoverEl.style.left = Math.round(left) + "px";
    popoverEl.style.maxHeight = Math.round(maxH) + "px";
    // Fixed coordinates use the layout viewport even when the keyboard shrinks visualViewport.
    const height = popoverEl.offsetHeight;
    const top = preferAbove ? rect.top - height - gap : rect.bottom + gap;
    popoverEl.style.top = Math.round(Math.max(minTop, Math.min(top, maxBottom - height))) + "px";
  }

  function buildLocalMentionCandidates(ctx, q, category) {
    const out = [];
    const want = (c) => category === "all" || category === c;
    const h = ctx.harness || "codex";

    if (want("skill")) {
      for (const sk of ctx.skills || []) {
        if (!sk?.folder) continue;
        const installedHere =
          Array.isArray(sk.harnesses) &&
          (sk.harnesses.includes(h) || (h === "codex" && sk.harnesses.includes("agents")));
        const sc = localScore(q, sk.folder, (sk.name || "") + " " + (sk.description || ""));
        if (sc > 0) {
          out.push({
            id: "skill:" + sk.folder,
            category: "skill",
            label: "$" + sk.folder,
            sublabel: (sk.description || sk.name || "跨端技能").slice(0, 70),
            insertText: "$" + sk.folder + " ",
            badge: installedHere ? "技能 · 已装" : "技能",
            _score: sc + (installedHere ? 5 : 0),
          });
        }
      }
    }

    if (want("agent")) {
      for (const ag of ctx.agents || []) {
        if (!ag?.id) continue;
        const sc = localScore(q, ag.id, (ag.name || "") + " " + (ag.workspace || ""));
        if (sc > 0) {
          out.push({
            id: "agent:" + ag.id,
            category: "agent",
            label: "@" + ag.id,
            sublabel: [ag.name || ag.id, shortHome(ag.workspace)].filter(Boolean).join(" · "),
            insertText: "@" + ag.id + " ",
            badge: "Agent",
            _score: sc + (h === "openclaw" ? 8 : -2),
          });
        }
      }
    }

    if (want("workspace")) {
      const seen = new Set();
      for (const ws of ctx.workspaces || []) {
        if (!ws?.path || String(ws.path).startsWith("__") || seen.has(ws.path)) continue;
        seen.add(ws.path);
        const sc = localScore(q, ws.name || ws.path, shortHome(ws.path));
        if (sc > 0) {
          out.push({
            id: "ws:" + ws.path,
            category: "workspace",
            label: ws.name || ws.path.split("/").pop(),
            sublabel: shortHome(ws.path),
            insertText: "@" + ws.path + " ",
            badge: "项目",
            _score: sc + 1,
          });
        }
      }
    }

    if (want("kb")) {
      const sc = localScore(q, "CURRENT.md", "统一记忆 红线 memory");
      if (sc > 0) {
        const memDir = String(ctx.memoryDir || "~/.harness-hub/memory").replace(/[\\/]+$/, "");
        const currentMdPath = memDir + "/CURRENT.md";
        out.push({
          id: "kb:CURRENT.md",
          category: "kb",
          label: "CURRENT.md",
          sublabel: "跨端统一记忆常驻红线 (" + shortHome(currentMdPath) + ")",
          insertText: "@" + currentMdPath + " ",
          badge: "记忆红线",
          _score: sc + 4,
        });
      }
    }

    if (want("session")) {
      const cleanQ = String(q || "").trim().toLowerCase();
      const sessionPrefixMatch = cleanQ.match(/^session(?::(.*))?$/);
      const effectiveQ = sessionPrefixMatch ? String(sessionPrefixMatch[1] || "").trim() : cleanQ;
      for (const s of (ctx.sessions || []).slice(0, 30)) {
        if (!s?.id || !s?.title) continue;
        const hKey = String(s.harness || "").trim().toLowerCase();
        const hMeta = SESSION_HARNESS_META[hKey] || { label: s.harness || "会话", short: s.harness || "会话" };
        const token = "session:" + hKey + ":" + s.id;
        const preview = String(s.preview || s.projectName || s.id.slice(0, 12))
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 56);
        const secondarySearch = [hKey, hMeta.label, hMeta.short, s.projectName || "", preview, token].join(" ");
        const sc = sessionPrefixMatch && !effectiveQ
          ? 90
          : Math.max(
              localScore(effectiveQ, s.title, secondarySearch),
              localScore(cleanQ, token, hMeta.label + " " + s.title)
            );
        if (sc > 0) {
          out.push({
            kind: "session",
            category: "session",
            id: token,
            harness: hKey,
            sessionId: s.id,
            label: String(s.title).slice(0, 48),
            sublabel: [hMeta.label, preview].filter(Boolean).join(" · "),
            insertText: "@" + token + " ",
            badge: hMeta.short,
            _score: sc + (sessionPrefixMatch ? 18 : -3),
          });
        }
      }
    }

    out.sort((a, b) => b._score - a._score || a.label.localeCompare(b.label));
    return out.slice(0, 24);
  }

  function buildFallbackSlashItems(ctx) {
    const h = ctx.harness || "codex";
    const items = [];
    for (const sk of ctx.skills || []) {
      if (!sk?.folder) continue;
      const installedHere =
        Array.isArray(sk.harnesses) &&
        (sk.harnesses.includes(h) || (h === "codex" && sk.harnesses.includes("agents")));
      items.push({
        id: "skill:" + sk.folder,
        cmd: "/" + sk.folder,
        label: sk.name || sk.folder,
        desc: sk.description || "调用技能 " + sk.folder,
        category: "skill",
        badge: installedHere ? "已装配" : "跨端技能",
        installedHere,
        action: { kind: "insert_text", text: "$" + sk.folder + " " },
      });
    }
    return items;
  }

  async function ensureSlashCatalog(ctx) {
    const key = [ctx.harness, ctx.isChat ? 1 : 0, ctx.isRunning ? 1 : 0].join(":");
    const cached = catalogCache.get(key);
    if (cached && Date.now() - cached.at < 30_000) {
      return cached.commands;
    }
    try {
      const qs = new URLSearchParams({
        harness: ctx.harness || "codex",
        isChat: ctx.isChat ? "1" : "0",
        isRunning: ctx.isRunning ? "1" : "0",
      });
      const res = await api("/api/assist/catalog?" + qs.toString());
      if (Array.isArray(res?.commands)) {
        catalogCache.set(key, { at: Date.now(), commands: res.commands });
        return res.commands;
      }
    } catch {}
    return cached?.commands || buildFallbackSlashItems(ctx);
  }

  function filterSlashItems(allItems, q, category, triggerChar) {
    const cleanQ = String(q || "").trim().toLowerCase();
    const list = [];
    for (const item of allItems) {
      if (triggerChar === "$" && item.category !== "skill") continue;
      if (triggerChar === "/" && category !== "all" && item.category !== category) continue;
      const sc = Math.max(
        localScore(cleanQ, item.cmd || "", item.label || ""),
        localScore(cleanQ, item.label || "", item.desc || "")
      );
      if (sc > 0) {
        list.push({
          ...item,
          displayPrimary: triggerChar === "$" ? "$" + String(item.cmd || "").replace(/^\//, "") : item.cmd,
          displaySecondary: item.label && item.label !== item.cmd ? item.label + " · " + (item.desc || "") : item.desc || "",
          _score: sc + (item.category === "mode" ? 6 : item.installedHere ? 3 : 0),
        });
      }
    }
    list.sort((a, b) => b._score - a._score || (a.cmd || "").localeCompare(b.cmd || ""));
    return list.slice(0, 26);
  }

  function renderPopover(ctx) {
    const el = ensurePopover();
    if (!activeTrigger) {
      el.classList.add("hidden");
      return;
    }
    const trig = activeTrigger.trigger;
    const q = activeTrigger.query;
    const cats = trig === "@" ? MENTION_CATEGORIES
      : trig === "/" ? SLASH_CATEGORIES.filter((category) => !ctx.insertOnly || !["mode", "action"].includes(category.id))
      : [];
    const headerTitle =
      trig === "/" ? "/ 指令与技能" : trig === "$" ? "$ 技能快捷调用" : "@ 引用上下文";
    const cwdShort = shortHome(remoteCwdLabel || ctx.cwd || "");
    const harnessLabel = ctx.harnessLabel || ctx.harness || "Codex";

    const tabsHtml = cats.length
      ? '<div class="ca-tabs">' +
        cats
          .map(
            (c) =>
              '<button type="button" class="ca-tab' +
              (c.id === activeCategory ? " is-active" : "") +
              '" data-assist-cat="' +
              esc(c.id) +
              '">' +
              esc(c.label) +
              "</button>"
          )
          .join("") +
        "</div>"
      : "";

    let listHtml = "";
    if (!currentItems.length) {
      listHtml =
        '<div class="ca-empty">' +
        (remoteLoading ? "正在检索当前工作区文件与记忆…" : "未找到匹配项，可继续输入关键字或切换分类") +
        "</div>";
    } else {
      if (selectedIdx >= currentItems.length) selectedIdx = 0;
      if (selectedIdx < 0) selectedIdx = 0;
      listHtml = currentItems
        .map((item, idx) => {
          const primary = item.displayPrimary || item.label || item.cmd || "";
          const secondary = item.displaySecondary || item.sublabel || item.desc || "";
          const sessionItem = isSessionMention(item);
          const sessionHarness = sessionItem ? resolveSessionHarness(item) : "";
          const hMeta = sessionHarness ? SESSION_HARNESS_META[sessionHarness] : null;
          const badge = item.badge || (sessionItem ? hMeta?.short || sessionHarness || "会话" : "");
          const itemCat = item.category || (sessionItem ? "session" : "");
          const highlightQ = sessionItem
            ? String(q || "").replace(/^session:(?:[a-z0-9_-]+:)?/i, "")
            : q;
          const badgeHtml = badge
            ? sessionItem
              ? '<span class="ca-item-badge ca-session-badge"' +
                (sessionHarness ? ' data-harness="' + esc(sessionHarness) + '"' : "") +
                ">" +
                esc(badge) +
                "</span>"
              : '<span class="ca-item-badge ' + esc(itemCat) + '">' + esc(badge) + "</span>"
            : "";
          return (
            '<button type="button" class="ca-item' +
            (sessionItem ? " is-session" : "") +
            (idx === selectedIdx ? " is-active" : "") +
            '" data-assist-idx="' +
            idx +
            '" role="option" aria-selected="' +
            (idx === selectedIdx ? "true" : "false") +
            '">' +
            '<span class="ca-item-ico">' +
            esc(categoryIcon(item)) +
            "</span>" +
            '<span class="ca-item-body">' +
            '<span class="ca-item-main">' +
            highlightEsc(primary, highlightQ, esc) +
            "</span>" +
            (secondary ? '<span class="ca-item-sub">' + esc(secondary) + "</span>" : "") +
            "</span>" +
            badgeHtml +
            "</button>"
          );
        })
        .join("");
    }

    el.innerHTML =
      '<div class="ca-head">' +
      '<div class="ca-head-left">' +
      '<span class="ca-title">' +
      esc(headerTitle) +
      "</span>" +
      '<span class="ca-ctx-pill">' +
      esc(harnessLabel) +
      (trig === "@" && cwdShort ? " · " + esc(cwdShort) : "") +
      "</span>" +
      (remoteLoading ? '<span class="ca-loading">同步文件…</span>' : "") +
      "</div>" +
      '<button type="button" class="ca-close" data-assist-close="1" title="关闭 (Esc)">✕</button>' +
      "</div>" +
      tabsHtml +
      '<div class="ca-list" id="caList">' +
      listHtml +
      "</div>" +
      '<div class="ca-foot"><span>↑↓ 选择</span><span>Enter / Tab 确认</span><span>Esc 关闭</span></div>';

    el.classList.remove("hidden");
    positionPopover();
    const list = el.querySelector(".ca-list");
    const activeRow = el.querySelector(".ca-item.is-active");
    if (activeRow && list) {
      const rowRect = activeRow.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      if (rowRect.top < listRect.top) list.scrollTop -= listRect.top - rowRect.top;
      else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom;
    }
  }

  function refreshSuggestions({ immediateRemote = false } = {}) {
    if (!activeTextarea || !activeTrigger) {
      close();
      return;
    }
    const ctx = getContext(activeRole);
    const trig = activeTrigger.trigger;
    const q = activeTrigger.query;
    const revision = ++suggestionRevision;
    clearTimeout(debounceTimer);
    debounceTimer = null;
    abortCtrl?.abort();
    abortCtrl = null;

    if (trig === "/" || trig === "$") {
      const key = [ctx.harness, ctx.isChat ? 1 : 0, ctx.isRunning ? 1 : 0].join(":");
      const cached = catalogCache.get(key);
      const filter = (commands) => filterSlashItems(
        ctx.insertOnly ? commands.filter((item) => item.action?.kind === "insert_text") : commands,
        q, activeCategory, trig
      );
      currentItems = filter(cached?.commands || buildFallbackSlashItems(ctx));
      remoteLoading = !cached || Date.now() - cached.at >= 30_000;
      renderPopover(ctx);
      if (remoteLoading) {
        ensureSlashCatalog(ctx).then((commands) => {
          if (revision !== suggestionRevision) return;
          currentItems = filter(commands);
          remoteLoading = false;
          selectedIdx = Math.min(selectedIdx, Math.max(0, currentItems.length - 1));
          renderPopover(ctx);
        });
      }
      return;
    }

    // "@" mention flow: show instant local items, then hydrate with remote files + KB entries
    const cacheKey = [ctx.harness, ctx.cwd || "", activeCategory, q.toLowerCase()].join("|");
    const cachedRemote = mentionCache.get(cacheKey);
    if (cachedRemote && Date.now() - cachedRemote.at < 10_000) {
      remoteCwdLabel = cachedRemote.cwd || ctx.cwd || "";
      currentItems = cachedRemote.items;
      remoteLoading = false;
      renderPopover(ctx);
      return;
    }

    currentItems = buildLocalMentionCandidates(ctx, q, activeCategory);
    remoteCwdLabel = ctx.cwd || "";
    remoteLoading = true;
    renderPopover(ctx);

    const runFetch = async () => {
      if (revision !== suggestionRevision) return;
      debounceTimer = null;
      abortCtrl = new AbortController();
      try {
        const qs = new URLSearchParams({
          harness: ctx.harness || "codex",
          cwd: ctx.cwd || "",
          q,
          category: activeCategory,
          limit: "28",
        });
        const res = await api("/api/assist/mentions?" + qs.toString(), { signal: abortCtrl.signal });
        if (revision !== suggestionRevision) return;
        const items = (Array.isArray(res?.items) ? res.items : []).map((it) =>
          it && it.kind === "session" && !it.category
            ? { ...it, category: "session" }
            : it
        );
        remoteCwdLabel = res?.cwd || ctx.cwd || "";
        mentionCache.set(cacheKey, { at: Date.now(), items, cwd: remoteCwdLabel });
        if (mentionCache.size > 40) {
          const firstKey = mentionCache.keys().next().value;
          if (firstKey) mentionCache.delete(firstKey);
        }
        currentItems = items;
        remoteLoading = false;
        selectedIdx = Math.min(selectedIdx, Math.max(0, currentItems.length - 1));
        renderPopover(ctx);
      } catch (err) {
        if (err?.name === "AbortError" || revision !== suggestionRevision) return;
        remoteLoading = false;
        renderPopover(ctx);
      }
    };
    if (immediateRemote) runFetch();
    else debounceTimer = setTimeout(runFetch, 85);
  }

  function replaceTriggerRange(textarea, trig, replacement) {
    const val = textarea.value;
    const before = val.slice(0, trig.start);
    const after = val.slice(trig.end);
    const nextVal = before + replacement + after;
    const nextCursor = before.length + replacement.length;
    textarea.value = nextVal;
    try {
      textarea.setSelectionRange(nextCursor, nextCursor);
    } catch {}
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.focus();
  }

  function acceptItem(item) {
    if (!item || !activeTextarea || !activeTrigger) return;
    const ta = activeTextarea;
    const role = activeRole;
    const trig = { ...activeTrigger };
    close();

    if (item.action) {
      if (item.action.kind === "set_option") {
        replaceTriggerRange(ta, trig, "");
        onApplyOption?.(role, item.action, item);
        return;
      }
      if (item.action.kind === "open_picker") {
        replaceTriggerRange(ta, trig, "");
        onOpenPicker?.(role, item.action.target, item);
        return;
      }
      if (item.action.kind === "ui_action") {
        replaceTriggerRange(ta, trig, "");
        onUiAction?.(role, item.action.name, item);
        return;
      }
      if (item.action.kind === "insert_text") {
        replaceTriggerRange(ta, trig, item.action.text || "");
        return;
      }
    }
    if (typeof item.insertText === "string") {
      const rawInsert = item.insertText;
      const replacement =
        isSessionMention(item) && rawInsert && !/\s$/.test(rawInsert)
          ? rawInsert + " "
          : rawInsert;
      replaceTriggerRange(ta, trig, replacement);
    }
  }

  function handleTextareaInput(ta, role) {
    const pos = ta.selectionStart ?? ta.value.length;
    const detected = detectComposerTrigger(ta.value, pos);
    if (!detected) {
      if (activeTextarea === ta) close();
      return;
    }
    const triggerChanged =
      !activeTrigger || activeTrigger.trigger !== detected.trigger || activeTextarea !== ta;
    activeTextarea = ta;
    activeRole = role;
    activeTrigger = detected;
    if (triggerChanged) {
      activeCategory = "all";
      selectedIdx = 0;
    }
    refreshSuggestions({ immediateRemote: triggerChanged && !detected.query });
  }

  function attach(textarea, role) {
    if (!textarea) return;
    let composing = false;
    textarea.addEventListener("compositionstart", () => {
      composing = true;
    });
    textarea.addEventListener("compositionend", () => {
      composing = false;
      handleTextareaInput(textarea, role);
    });
    textarea.addEventListener("compositioncancel", () => {
      composing = false;
    });
    textarea.addEventListener("input", (event) => {
      if (composing && event.isComposing === false && event.inputType !== "insertCompositionText" && event.inputType !== "deleteCompositionText") {
        composing = false;
      }
      if (composing || event.isComposing) {
        if (isOpen() && activeTextarea === textarea && !textarea.value) close();
        return;
      }
      handleTextareaInput(textarea, role);
    });
    textarea.addEventListener("click", () => {
      if (activeTextarea === textarea) handleTextareaInput(textarea, role);
    });
    textarea.addEventListener("keydown", (e) => {
      if (!isOpen() || activeTextarea !== textarea) return;
      if (composing || e.isComposing || e.keyCode === 229 || e.which === 229 || e.key === "Process") return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (currentItems.length) {
          selectedIdx = (selectedIdx + 1) % currentItems.length;
          renderPopover(getContext(activeRole));
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (currentItems.length) {
          selectedIdx = (selectedIdx - 1 + currentItems.length) % currentItems.length;
          renderPopover(getContext(activeRole));
        }
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        if (currentItems[selectedIdx]) {
          e.preventDefault();
          e.stopPropagation();
          acceptItem(currentItems[selectedIdx]);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    });
    textarea.addEventListener("blur", () => {
      setTimeout(() => {
        if (activeTextarea === textarea && document.activeElement !== textarea) {
          close();
        }
      }, 140);
    });
  }

  function triggerInsert(textarea, ch) {
    if (!textarea) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const val = textarea.value;
    const before = val.slice(0, start);
    const after = val.slice(end);
    const needSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = (needSpace ? " " : "") + ch;
    textarea.value = before + inserted + after;
    const nextPos = before.length + inserted.length;
    textarea.focus();
    try {
      textarea.setSelectionRange(nextPos, nextPos);
    } catch {}
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: inserted }));
  }

  if (typeof window !== "undefined") {
    window.addEventListener("resize", positionPopover);
    window.visualViewport?.addEventListener("resize", positionPopover);
    window.visualViewport?.addEventListener("scroll", positionPopover);
    document.addEventListener("mousedown", (e) => {
      if (!isOpen()) return;
      if (popoverEl?.contains(e.target) || activeTextarea?.contains(e.target)) return;
      if (e.target.closest?.("[data-trigger-char]")) return;
      close();
    });
  }

  return {
    attach,
    triggerInsert,
    close,
    closeFor(textarea) {
      if (activeTextarea === textarea) close();
    },
    isOpen,
    invalidateCaches() {
      catalogCache.clear();
      mentionCache.clear();
    },
  };
}
