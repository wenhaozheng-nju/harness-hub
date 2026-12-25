import { isCoarseOrTouchDevice, triggerHaptic } from "./pwa-experience.js";

const DEFAULT_MAX_QUOTE_CHARS = 600;
const DEFAULT_MAX_QUOTES = 5;
const SVG_NS = "http://www.w3.org/2000/svg";
const EXCLUDED_SELECTION_SELECTOR =
  "input, textarea, select, button, .composer-quote-previews, .quote-selection-popover";

const DEFAULT_LABELS = {
  fallbackRole: "引用",
  duplicate: "该段内容已在引用列表中",
  limit: (max) => `每条消息最多添加 ${max} 条引用`,
  remove: "移除此条引用",
  clearAll: (count) => `清空 ${count} 条引用`,
  quoteAction: "引用回复",
  appendAction: "追加引用",
  copyAction: "复制",
  copied: "已复制选中内容",
  copyFailed: "复制失败，请手动复制",
};

function cleanQuoteLines(raw) {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function normalizeQuoteText(raw, maxChars = DEFAULT_MAX_QUOTE_CHARS) {
  const cleaned = cleanQuoteLines(raw);
  if (!cleaned) return "";
  if (!Number.isFinite(maxChars) || maxChars <= 0 || cleaned.length <= maxChars) {
    return cleaned;
  }
  if (maxChars === 1) return "…";
  let cut = cleaned.slice(0, maxChars - 1);
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut.trimEnd() + "…";
}

export function formatQuotedPrompt(prompt, quotes) {
  const trimmedPrompt = String(prompt ?? "").trim();
  const list = Array.isArray(quotes) ? quotes : [];
  const blocks = [];

  for (const item of list) {
    const qText = cleanQuoteLines(item?.text ?? "");
    if (!qText) continue;
    const roleLabel = String(item?.roleLabel ?? "").trim();
    const quotedLines = qText.split("\n").map((line) => (line ? `> ${line}` : ">"));
    if (roleLabel) {
      blocks.push(`> 引用（${roleLabel}）：\n${quotedLines.join("\n")}`);
    } else {
      blocks.push(quotedLines.join("\n"));
    }
  }

  if (blocks.length === 0) return trimmedPrompt;
  const joinedBlocks = blocks.join("\n\n");
  return trimmedPrompt ? `${joinedBlocks}\n\n${trimmedPrompt}` : joinedBlocks;
}

export function computeSelectionPopoverPosition({
  rect,
  viewportWidth,
  viewportHeight,
  topbarHeight = 56,
  bottomInset = 16,
  isTouch = false,
  popoverWidth = 176,
  popoverHeight = 40,
}) {
  const leftEdge = Number(rect?.left ?? 0);
  const rightEdge = Number(rect?.right ?? leftEdge + Number(rect?.width ?? 0));
  const topEdge = Number(rect?.top ?? 0);
  const bottomEdge = Number(rect?.bottom ?? topEdge + Number(rect?.height ?? 0));

  const vw = Math.max(1, Number(viewportWidth) || 0);
  const vh = Math.max(1, Number(viewportHeight) || 0);
  const tbH = Math.max(0, Number(topbarHeight) || 0);
  const bInset = Math.max(0, Number(bottomInset) || 0);
  const popW = Math.max(1, Number(popoverWidth) || 176);
  const popH = Math.max(1, Number(popoverHeight) || 40);

  const gap = 10;
  const belowTop = bottomEdge + gap;
  const aboveTop = topEdge - popH - gap;
  const minTop = tbH + 6;
  const maxTop = Math.max(minTop, vh - popH - bInset - 6);

  let placement;
  let rawTop;
  if (isTouch) {
    // Prefer below selection on touch devices to avoid iOS WebKit's native Copy | Look Up callout above.
    const fitsBelow = belowTop + popH <= vh - bInset - 8;
    const fitsAbove = aboveTop >= tbH + 8;
    if (!fitsBelow && fitsAbove) {
      placement = "above";
      rawTop = aboveTop;
    } else {
      placement = "below";
      rawTop = belowTop;
    }
  } else {
    if (aboveTop < tbH + 8) {
      placement = "below";
      rawTop = belowTop;
    } else {
      placement = "above";
      rawTop = aboveTop;
    }
  }

  const centerX = (leftEdge + rightEdge) / 2;
  const minLeft = 10;
  const maxLeft = Math.max(10, vw - popW - 10);
  const left = Math.round(Math.min(Math.max(centerX - popW / 2, minLeft), maxLeft));
  const top = Math.round(Math.min(Math.max(rawTop, minTop), maxTop));

  return { left, top, placement };
}

export function mountComposerQuotes({
  previews,
  textarea,
  getKey,
  notify,
  labels,
  maxQuotes = DEFAULT_MAX_QUOTES,
} = {}) {
  const lbl = { ...DEFAULT_LABELS, ...(labels || {}) };
  const drafts = new Map();
  const doc = previews?.ownerDocument || textarea?.ownerDocument || (typeof document !== "undefined" ? document : null);
  const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
  const emitNotify = typeof notify === "function" ? notify : () => {};
  const resolveKey = typeof getKey === "function" ? () => String(getKey() ?? "__default__") : () => "__default__";

  let nextId = 1;
  let busy = false;
  let renderedEntries = [];
  let renderedBusy = false;

  function focusComposer() {
    if (!textarea || typeof textarea.focus !== "function") return;
    try {
      textarea.focus({ preventScroll: false });
    } catch {
      textarea.focus();
    }
  }

  function formatLimitMessage() {
    return typeof lbl.limit === "function" ? lbl.limit(maxQuotes) : String(lbl.limit || "");
  }

  function formatClearAllMessage(count) {
    return typeof lbl.clearAll === "function" ? lbl.clearAll(count) : String(lbl.clearAll || "");
  }

  function update() {
    if (!previews) return;
    const key = resolveKey();
    const entries = drafts.get(key) || [];
    previews.hidden = entries.length === 0;
    if (
      renderedBusy === busy &&
      entries.length === renderedEntries.length &&
      entries.every((entry, idx) => entry === renderedEntries[idx])
    ) {
      return;
    }
    renderedEntries = [...entries];
    renderedBusy = busy;

    if (entries.length === 0) {
      previews.replaceChildren();
      return;
    }
    if (!doc) return;

    const nodes = [];
    if (entries.length > 1) {
      const head = doc.createElement("div");
      head.className = "composer-quote-head";

      const countEl = doc.createElement("span");
      countEl.className = "composer-quote-count";
      countEl.textContent = `已选 ${entries.length} 条引用`;

      const clearBtn = doc.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "composer-quote-clear";
      clearBtn.disabled = busy;
      clearBtn.textContent = formatClearAllMessage(entries.length);
      clearBtn.addEventListener("click", () => {
        clearKey(resolveKey());
        focusComposer();
      });

      head.append(countEl, clearBtn);
      nodes.push(head);
    }

    for (const entry of entries) {
      const card = doc.createElement("div");
      card.className = "composer-quote-card";
      card.dataset.quoteId = entry.id;

      const bar = doc.createElement("span");
      bar.className = "composer-quote-bar";
      bar.setAttribute("aria-hidden", "true");

      const body = doc.createElement("div");
      body.className = "composer-quote-body";

      const meta = doc.createElement("div");
      meta.className = "composer-quote-meta";
      meta.textContent = entry.roleLabel || lbl.fallbackRole;

      const textEl = doc.createElement("div");
      textEl.className = "composer-quote-text";
      textEl.textContent = entry.text;
      textEl.title = entry.text;

      body.append(meta, textEl);

      const removeBtn = doc.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "composer-quote-remove";
      removeBtn.disabled = busy;
      removeBtn.textContent = "×";
      removeBtn.title = lbl.remove;
      removeBtn.setAttribute("aria-label", lbl.remove);
      removeBtn.addEventListener("click", () => {
        removeQuote(entry.id);
        const nextBtn = previews.querySelector(".composer-quote-remove");
        if (nextBtn && typeof nextBtn.focus === "function") nextBtn.focus();
        else focusComposer();
      });

      card.append(bar, body, removeBtn);
      nodes.push(card);
    }

    previews.replaceChildren(...nodes);
  }

  function addQuote({ text, roleLabel = "" } = {}) {
    if (busy) return false;
    const normalized = normalizeQuoteText(text);
    if (!normalized) return false;

    const key = resolveKey();
    const entries = drafts.get(key) ? [...drafts.get(key)] : [];
    if (entries.some((entry) => entry.text === normalized)) {
      emitNotify(lbl.duplicate);
      return false;
    }
    if (entries.length >= maxQuotes) {
      emitNotify(formatLimitMessage());
      return false;
    }

    entries.push({
      id: "q-" + String(nextId++),
      text: normalized,
      roleLabel: String(roleLabel || "").trim(),
    });
    drafts.set(key, entries);
    update();
    triggerHaptic("light", win);
    focusComposer();
    return true;
  }

  function removeQuote(id) {
    if (!id) return false;
    const activeKey = resolveKey();
    const activeEntries = drafts.get(activeKey);
    if (activeEntries && activeEntries.some((entry) => entry.id === id)) {
      const remaining = activeEntries.filter((entry) => entry.id !== id);
      if (remaining.length) drafts.set(activeKey, remaining);
      else drafts.delete(activeKey);
      update();
      return true;
    }
    for (const [key, list] of drafts.entries()) {
      if (list.some((entry) => entry.id === id)) {
        const remaining = list.filter((entry) => entry.id !== id);
        if (remaining.length) drafts.set(key, remaining);
        else drafts.delete(key);
        if (resolveKey() === key) update();
        return true;
      }
    }
    return false;
  }

  function clear({ key, entries } = {}) {
    const targetKey = key === undefined ? resolveKey() : String(key);
    const current = drafts.get(targetKey) || [];
    if (!current.length) {
      if (resolveKey() === targetKey) update();
      return;
    }
    if (!Array.isArray(entries)) {
      drafts.delete(targetKey);
    } else {
      const idSet = new Set(entries.map((entry) => entry?.id).filter(Boolean));
      const remaining = current.filter(
        (entry) => !entries.includes(entry) && !idSet.has(entry.id)
      );
      if (remaining.length) drafts.set(targetKey, remaining);
      else drafts.delete(targetKey);
    }
    if (resolveKey() === targetKey) update();
  }

  function clearKey(key) {
    const targetKey = key === undefined ? resolveKey() : String(key);
    drafts.delete(targetKey);
    if (resolveKey() === targetKey) update();
  }

  function clearAll() {
    drafts.clear();
    update();
  }

  function snapshot() {
    const key = resolveKey();
    return { key, entries: [...(drafts.get(key) || [])] };
  }

  function count() {
    return (drafts.get(resolveKey()) || []).length;
  }

  function composePrompt(prompt, pending) {
    const entries = Array.isArray(pending?.entries)
      ? pending.entries
      : Array.isArray(pending)
        ? pending
        : snapshot().entries;
    return formatQuotedPrompt(prompt, entries);
  }

  function setBusy(value) {
    busy = Boolean(value);
    update();
  }

  update();
  return {
    addQuote,
    removeQuote,
    clear,
    clearKey,
    clearAll,
    snapshot,
    count,
    composePrompt,
    setBusy,
    update,
  };
}

function createSvgIcon(doc, paths) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const def of paths) {
    const el = doc.createElementNS(SVG_NS, def.tag);
    for (const [k, v] of Object.entries(def.attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

function toElement(node) {
  if (!node) return null;
  if (node.nodeType === 1) return node;
  return node.parentElement || null;
}

function getSelectionRect(range) {
  if (!range) return null;
  const raw = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  if (raw && (raw.width > 0 || raw.height > 0)) {
    return {
      left: raw.left,
      right: raw.right,
      top: raw.top,
      bottom: raw.bottom,
      width: raw.width,
      height: raw.height,
    };
  }
  const list = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
  const valid = list.filter((r) => r && (r.width > 0 || r.height > 0));
  if (!valid.length) return null;
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const r of valid) {
    if (r.left < left) left = r.left;
    if (r.right > right) right = r.right;
    if (r.top < top) top = r.top;
    if (r.bottom > bottom) bottom = r.bottom;
  }
  return {
    left,
    right,
    top,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function measureTopbarHeight(doc, win) {
  try {
    const rawVar = doc?.documentElement?.style?.getPropertyValue?.("--topbar-actual-h");
    const parsedVar = parseFloat(rawVar);
    if (Number.isFinite(parsedVar) && parsedVar > 0) return parsedVar;
    const tb = doc?.querySelector?.(".topbar");
    const rectH = tb && typeof tb.getBoundingClientRect === "function" ? tb.getBoundingClientRect().height : 0;
    if (rectH > 0) return Math.ceil(rectH);
    const computed = win?.getComputedStyle?.(doc.documentElement)?.getPropertyValue?.("--topbar-h");
    const parsedCss = parseFloat(computed);
    if (Number.isFinite(parsedCss) && parsedCss > 0) return parsedCss;
  } catch {}
  return 56;
}

async function copyTextToClipboard(text, win, doc) {
  if (win?.navigator?.clipboard?.writeText) {
    try {
      await win.navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below.
    }
  }
  if (!doc?.createElement || !doc?.body) return false;
  const ta = doc.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-9999px";
  ta.style.left = "-9999px";
  ta.style.opacity = "0";
  doc.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = Boolean(doc.execCommand?.("copy"));
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function mountSelectionQuotePopover({
  root,
  targets = [],
  onQuote,
  notify,
  win = typeof window !== "undefined" ? window : null,
  doc = root?.ownerDocument || (typeof document !== "undefined" ? document : null),
} = {}) {
  if (!root || !win || !doc) {
    return { hide() {}, refresh() {}, destroy() {} };
  }

  const emitNotify = typeof notify === "function" ? notify : () => {};
  let cached = null;
  let interactingWithPopover = false;
  let interactResetTimer = null;
  let refreshTimer = null;
  let destroyed = false;

  // Build popover controls once (pure DOM, CSP-safe).
  const quoteBtn = doc.createElement("button");
  quoteBtn.type = "button";
  quoteBtn.className = "quote-pop-btn is-primary";
  quoteBtn.dataset.quoteAction = "quote";
  quoteBtn.appendChild(
    createSvgIcon(doc, [
      { tag: "path", attrs: { d: "M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5" } },
      { tag: "path", attrs: { d: "M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5" } },
    ])
  );
  const quoteLabelEl = doc.createElement("span");
  quoteLabelEl.className = "quote-pop-label";
  quoteLabelEl.textContent = DEFAULT_LABELS.quoteAction;
  quoteBtn.appendChild(quoteLabelEl);

  const sep = doc.createElement("span");
  sep.className = "quote-pop-sep";
  sep.setAttribute("aria-hidden", "true");

  const copyBtn = doc.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "quote-pop-btn";
  copyBtn.dataset.quoteAction = "copy";
  copyBtn.appendChild(
    createSvgIcon(doc, [
      { tag: "rect", attrs: { x: "9", y: "9", width: "13", height: "13", rx: "2", ry: "2" } },
      { tag: "path", attrs: { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" } },
    ])
  );
  const copyLabelEl = doc.createElement("span");
  copyLabelEl.className = "quote-pop-label";
  copyLabelEl.textContent = DEFAULT_LABELS.copyAction;
  copyBtn.appendChild(copyLabelEl);

  root.replaceChildren(quoteBtn, sep, copyBtn);
  root.hidden = true;

  function clearTimers() {
    if (refreshTimer !== null) {
      win.clearTimeout?.(refreshTimer);
      refreshTimer = null;
    }
    if (interactResetTimer !== null) {
      win.clearTimeout?.(interactResetTimer);
      interactResetTimer = null;
    }
  }

  function clearDomSelection() {
    try {
      win.getSelection?.()?.removeAllRanges?.();
    } catch {}
  }

  function hide() {
    clearTimers();
    cached = null;
    interactingWithPopover = false;
    root.hidden = true;
    delete root.dataset.placement;
  }

  function inspectSelection() {
    const sel = win.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = normalizeQuoteText(sel.toString?.() || "");
    if (!text) return null;

    let range;
    try {
      range = sel.getRangeAt(0);
    } catch {
      return null;
    }
    if (!range) return null;

    const anchorEl = toElement(sel.anchorNode);
    const focusEl = toElement(sel.focusNode);
    const startEl = toElement(range.startContainer);
    const endEl = toElement(range.endContainer);
    const commonEl = toElement(range.commonAncestorContainer);

    const endpoints = [anchorEl, focusEl, startEl, endEl, commonEl].filter(Boolean);
    if (!endpoints.length) return null;
    if (endpoints.some((el) => el.closest?.(EXCLUDED_SELECTION_SELECTOR))) {
      return null;
    }

    for (const target of targets) {
      if (!target || !target.containerSelector) continue;
      if (typeof target.isActive === "function" && !target.isActive()) continue;

      const cStart = (anchorEl || startEl)?.closest?.(target.containerSelector) || null;
      const cEnd = (focusEl || endEl)?.closest?.(target.containerSelector) || null;
      const cCommon = commonEl?.closest?.(target.containerSelector) || null;
      const container =
        cStart && cEnd && cStart === cEnd
          ? cStart
          : cCommon && (!cStart || cStart === cCommon) && (!cEnd || cEnd === cCommon)
            ? cCommon
            : null;
      if (!container) continue;

      const itemEl = target.itemSelector
        ? commonEl?.closest?.(target.itemSelector) ||
          startEl?.closest?.(target.itemSelector) ||
          endEl?.closest?.(target.itemSelector) ||
          anchorEl?.closest?.(target.itemSelector) ||
          null
        : null;

      let roleLabel = "";
      if (typeof target.getRoleLabel === "function") {
        try {
          roleLabel = String(target.getRoleLabel(itemEl, range) || "").trim();
        } catch {}
      }

      const rect = getSelectionRect(range);
      if (!rect) return null;
      const vh = win.innerHeight || 768;
      if (rect.bottom < 0 || rect.top > vh) return null;

      return {
        target,
        targetId: target.id,
        text,
        roleLabel,
        rect,
        updatedAtMs: Date.now(),
      };
    }
    return null;
  }

  function showFor(entry) {
    cached = entry;
    const canAppend = Boolean(entry.target?.canAppend?.());
    const labelText = canAppend ? DEFAULT_LABELS.appendAction : DEFAULT_LABELS.quoteAction;
    quoteLabelEl.textContent = labelText;
    quoteBtn.setAttribute("aria-label", labelText);

    root.hidden = false;
    const popoverWidth = Math.ceil(root.offsetWidth || root.getBoundingClientRect?.().width || 176);
    const popoverHeight = Math.ceil(root.offsetHeight || root.getBoundingClientRect?.().height || 40);

    const layoutWidth = win.innerWidth || 1024;
    const layoutHeight = win.innerHeight || 768;
    const vv = win.visualViewport;
    const viewportWidth = vv?.width ? Math.min(layoutWidth, vv.width) : layoutWidth;
    const keyboardInset =
      vv && layoutHeight - ((vv.offsetTop || 0) + vv.height) > 60
        ? Math.max(0, layoutHeight - ((vv.offsetTop || 0) + vv.height))
        : 0;
    const topbarHeight = measureTopbarHeight(doc, win);
    const touch = isCoarseOrTouchDevice(win);

    const pos = computeSelectionPopoverPosition({
      rect: entry.rect,
      viewportWidth,
      viewportHeight: layoutHeight,
      topbarHeight,
      bottomInset: 16 + keyboardInset,
      isTouch: touch,
      popoverWidth,
      popoverHeight,
    });

    root.style.left = pos.left + "px";
    root.style.top = pos.top + "px";
    root.dataset.placement = pos.placement;
  }

  function refresh() {
    if (destroyed) return;
    if (refreshTimer !== null) {
      win.clearTimeout?.(refreshTimer);
      refreshTimer = null;
    }
    const found = inspectSelection();
    if (found) {
      showFor(found);
    } else if (!interactingWithPopover) {
      hide();
    }
  }

  function scheduleRefresh(delayMs) {
    if (destroyed) return;
    if (refreshTimer !== null) {
      win.clearTimeout?.(refreshTimer);
      refreshTimer = null;
    }
    refreshTimer = win.setTimeout?.(() => {
      refreshTimer = null;
      refresh();
    }, delayMs);
  }

  function markInteracting() {
    interactingWithPopover = true;
    if (interactResetTimer !== null) {
      win.clearTimeout?.(interactResetTimer);
    }
    interactResetTimer = win.setTimeout?.(() => {
      interactResetTimer = null;
      interactingWithPopover = false;
    }, 650);
  }

  const onRootPointerDown = () => {
    markInteracting();
  };

  const onRootTouchStart = () => {
    markInteracting();
  };

  const onRootMouseDown = (ev) => {
    markInteracting();
    // Prevent desktop browsers from collapsing selection before click runs.
    if (ev.cancelable) ev.preventDefault();
  };

  const onRootClick = (ev) => {
    const btn = ev.target?.closest?.("[data-quote-action]");
    if (!btn) return;
    const action = btn.dataset.quoteAction;
    const active = cached || inspectSelection();
    interactingWithPopover = false;
    if (!active) {
      hide();
      return;
    }

    if (action === "quote") {
      const payload = {
        targetId: active.targetId,
        text: active.text,
        roleLabel: active.roleLabel,
      };
      hide();
      clearDomSelection();
      onQuote?.(payload);
    } else if (action === "copy") {
      const textToCopy = active.text;
      hide();
      copyTextToClipboard(textToCopy, win, doc).then((ok) => {
        if (ok) {
          triggerHaptic("light", win);
          emitNotify(DEFAULT_LABELS.copied);
        } else {
          emitNotify(DEFAULT_LABELS.copyFailed);
        }
      });
    }
  };

  const onSelectionChange = () => {
    if (destroyed || interactingWithPopover) return;
    const sel = win.getSelection?.();
    if (!sel || sel.isCollapsed) {
      if (!root.hidden) hide();
      return;
    }
    const delay = isCoarseOrTouchDevice(win) ? 110 : 65;
    scheduleRefresh(delay);
  };

  const onMouseUp = (ev) => {
    if (destroyed || root.contains?.(ev.target)) return;
    const sel = win.getSelection?.();
    if (!sel || sel.isCollapsed) {
      if (!root.hidden) hide();
      return;
    }
    scheduleRefresh(10);
  };

  const onTouchEnd = (ev) => {
    if (destroyed || root.contains?.(ev.target)) return;
    const sel = win.getSelection?.();
    if ((!sel || sel.isCollapsed) && root.hidden) return;
    scheduleRefresh(60);
  };

  const onKeyUp = (ev) => {
    if (destroyed) return;
    if (ev.key === "Escape") {
      hide();
      return;
    }
    if (ev.shiftKey || ev.key === "a" || ev.key === "A") {
      scheduleRefresh(20);
    }
  };

  const onKeyDown = (ev) => {
    if (destroyed) return;
    if (ev.key === "Escape" && !root.hidden) {
      hide();
    }
  };

  const onScroll = (ev) => {
    if (destroyed || root.hidden) return;
    if (ev?.target && root.contains?.(ev.target)) return;
    hide();
  };

  const onDocPointerDown = (ev) => {
    if (destroyed) return;
    if (root.contains?.(ev.target)) return;
    interactingWithPopover = false;
    if (!root.hidden) {
      scheduleRefresh(0);
    }
  };

  root.addEventListener("pointerdown", onRootPointerDown);
  root.addEventListener("touchstart", onRootTouchStart, { passive: true });
  root.addEventListener("mousedown", onRootMouseDown);
  root.addEventListener("click", onRootClick);

  doc.addEventListener("selectionchange", onSelectionChange);
  doc.addEventListener("mouseup", onMouseUp);
  doc.addEventListener("touchend", onTouchEnd, { passive: true });
  doc.addEventListener("keyup", onKeyUp);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  doc.addEventListener("pointerdown", onDocPointerDown, true);
  win.addEventListener("resize", onScroll, { passive: true });

  return {
    hide,
    refresh,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      hide();
      root.removeEventListener("pointerdown", onRootPointerDown);
      root.removeEventListener("touchstart", onRootTouchStart);
      root.removeEventListener("mousedown", onRootMouseDown);
      root.removeEventListener("click", onRootClick);
      doc.removeEventListener("selectionchange", onSelectionChange);
      doc.removeEventListener("mouseup", onMouseUp);
      doc.removeEventListener("touchend", onTouchEnd);
      doc.removeEventListener("keyup", onKeyUp);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("scroll", onScroll, true);
      doc.removeEventListener("pointerdown", onDocPointerDown, true);
      win.removeEventListener("resize", onScroll);
    },
  };
}
