const DEFAULT_HAPTIC_GAP_MS = 45;
let lastHapticAtMs = 0;

export function getDisplayMode(win = typeof window !== "undefined" ? window : null) {
  if (!win) return "browser";
  try {
    if (win.matchMedia?.("(display-mode: window-controls-overlay)")?.matches) {
      return "window-controls-overlay";
    }
    if (win.matchMedia?.("(display-mode: fullscreen)")?.matches) {
      return "fullscreen";
    }
    if (win.matchMedia?.("(display-mode: standalone)")?.matches || win.navigator?.standalone === true) {
      return "standalone";
    }
    if (win.matchMedia?.("(display-mode: minimal-ui)")?.matches) {
      return "minimal-ui";
    }
  } catch {}
  return "browser";
}

export function isStandalonePwa(win = typeof window !== "undefined" ? window : null) {
  const mode = getDisplayMode(win);
  return mode === "standalone" || mode === "window-controls-overlay" || mode === "fullscreen";
}

export function detectPlatformKind(win = typeof window !== "undefined" ? window : null) {
  const nav = win?.navigator;
  const ua = String(nav?.userAgent || "");
  const platform = String(nav?.platform || "");
  const maxTouch = Number(nav?.maxTouchPoints || 0);
  if (/iPhone|iPod/i.test(ua)) return "ios";
  if (/iPad/i.test(ua) || (platform === "MacIntel" && maxTouch > 1)) return "ipad";
  if (/Mac/i.test(platform) || /Macintosh/i.test(ua)) return "macos";
  if (/Android/i.test(ua)) return "android";
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return "windows";
  return "other";
}

export function isCoarseOrTouchDevice(win = typeof window !== "undefined" ? window : null) {
  if (!win) return false;
  const maxTouch = Number(win.navigator?.maxTouchPoints || 0);
  if (maxTouch > 0) return true;
  try {
    if (win.matchMedia?.("(pointer: coarse)")?.matches) return true;
    if (win.matchMedia?.("(hover: none)")?.matches) return true;
  } catch {}
  return false;
}

export function shouldAutoFocusPickerSearch(win = typeof window !== "undefined" ? window : null) {
  if (!win) return false;
  if ((win.innerWidth || 0) <= 900) return false;
  if (isCoarseOrTouchDevice(win)) return false;
  try {
    return Boolean(
      win.matchMedia?.("(pointer: fine)")?.matches &&
      win.matchMedia?.("(hover: hover)")?.matches
    );
  } catch {
    return false;
  }
}

export function triggerHaptic(style = "light", win = typeof window !== "undefined" ? window : null) {
  const nav = win?.navigator;
  if (!nav || typeof nav.vibrate !== "function") return false;
  const now = Date.now();
  if (now - lastHapticAtMs < DEFAULT_HAPTIC_GAP_MS) return false;
  lastHapticAtMs = now;
  const duration = style === "medium" ? 14 : style === "heavy" ? 22 : 8;
  try {
    return Boolean(nav.vibrate(duration));
  } catch {
    return false;
  }
}

export function syncStandaloneRootAttributes({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
} = {}) {
  const root = doc?.documentElement;
  if (!root || !win) return { standalone: false, mode: "browser", platform: "other" };
  const mode = getDisplayMode(win);
  const standalone = mode === "standalone" || mode === "window-controls-overlay" || mode === "fullscreen";
  const platform = detectPlatformKind(win);
  const touch = isCoarseOrTouchDevice(win);
  root.dataset.displayMode = mode;
  root.dataset.standalone = standalone ? "1" : "0";
  root.dataset.platform = platform;
  root.dataset.touch = touch ? "1" : "0";
  const wcoVisible = Boolean(win.navigator?.windowControlsOverlay?.visible);
  root.dataset.wco = wcoVisible ? "1" : "0";
  return { standalone, mode, platform, touch, wcoVisible };
}

export function mountTopbarHeightObserver({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
  onHeightChange = null,
} = {}) {
  if (!doc || !win) return () => {};
  let lastPx = 0;
  const sync = () => {
    const tb = doc.querySelector(".topbar");
    if (!tb) return 0;
    const rectH = typeof tb.getBoundingClientRect === "function" ? tb.getBoundingClientRect().height : 0;
    const h = Math.ceil(rectH || tb.offsetHeight || 0);
    if (h > 0 && h !== lastPx) {
      lastPx = h;
      doc.documentElement?.style?.setProperty("--topbar-actual-h", h + "px");
      onHeightChange?.(h);
    }
    return h;
  };
  sync();
  let ro = null;
  const tb = doc.querySelector(".topbar");
  if (tb && typeof win.ResizeObserver === "function") {
    ro = new win.ResizeObserver(() => sync());
    ro.observe(tb);
  }
  const onDisplayChange = () => {
    syncStandaloneRootAttributes({ doc, win });
    sync();
  };
  const mqls = [];
  for (const q of [
    "(display-mode: standalone)",
    "(display-mode: window-controls-overlay)",
    "(display-mode: fullscreen)",
  ]) {
    try {
      const mql = win.matchMedia?.(q);
      if (mql?.addEventListener) {
        mql.addEventListener("change", onDisplayChange);
        mqls.push(mql);
      }
    } catch {}
  }
  try {
    win.navigator?.windowControlsOverlay?.addEventListener?.("geometrychange", onDisplayChange);
  } catch {}
  try {
    doc.fonts?.ready?.then?.(() => sync());
  } catch {}
  win.addEventListener?.("orientationchange", onDisplayChange);
  syncStandaloneRootAttributes({ doc, win });

  return () => {
    ro?.disconnect?.();
    for (const mql of mqls) {
      try {
        mql.removeEventListener("change", onDisplayChange);
      } catch {}
    }
    try {
      win.navigator?.windowControlsOverlay?.removeEventListener?.("geometrychange", onDisplayChange);
    } catch {}
    win.removeEventListener?.("orientationchange", onDisplayChange);
  };
}

export function mountSheetSwipeToDismiss(
  sheet,
  {
    onClose,
    win = typeof window !== "undefined" ? window : null,
  } = {}
) {
  if (!sheet || typeof sheet.addEventListener !== "function") return () => {};
  let tracking = false;
  let startY = 0;
  let startX = 0;
  let startAt = 0;
  let deltaY = 0;

  const canDragFromTarget = (target) => {
    if (!win || (win.innerWidth || 0) > 680) return false;
    if (!target || typeof target.closest !== "function") return false;
    if (target.closest("input, textarea, button.op-close")) return false;
    if (target.closest(".op-sheet-handle, .op-head")) return true;
    const listEl = target.closest(".op-list");
    if (listEl && listEl.scrollTop <= 0) return true;
    return false;
  };

  const onTouchStart = (ev) => {
    if (ev.touches?.length !== 1) return;
    if (!canDragFromTarget(ev.target)) return;
    tracking = true;
    startY = ev.touches[0].clientY;
    startX = ev.touches[0].clientX;
    startAt = Date.now();
    deltaY = 0;
    sheet.style.transition = "none";
  };

  const onTouchMove = (ev) => {
    if (!tracking || ev.touches?.length !== 1) return;
    const dy = ev.touches[0].clientY - startY;
    const dx = ev.touches[0].clientX - startX;
    if (dy < 0) {
      deltaY = 0;
      sheet.style.transform = "";
      return;
    }
    if (Math.abs(dx) > dy * 1.25 && dy < 18) {
      tracking = false;
      sheet.style.transition = "";
      sheet.style.transform = "";
      return;
    }
    const listEl = ev.target?.closest?.(".op-list");
    if (listEl && listEl.scrollTop > 0) {
      tracking = false;
      sheet.style.transition = "";
      sheet.style.transform = "";
      return;
    }
    deltaY = dy;
    if (dy > 6 && ev.cancelable) {
      ev.preventDefault();
    }
    sheet.style.transform = `translateY(${Math.round(dy)}px)`;
  };

  const finishGesture = () => {
    if (!tracking) return;
    tracking = false;
    const elapsed = Math.max(1, Date.now() - startAt);
    const velocity = deltaY / elapsed;
    if (deltaY > 78 || (deltaY > 34 && velocity > 0.58)) {
      triggerHaptic("light", win);
      sheet.style.transition = "transform 0.16s ease-out";
      sheet.style.transform = "translateY(100%)";
      setTimeout(() => {
        sheet.style.transition = "";
        sheet.style.transform = "";
        onClose?.();
      }, 150);
    } else {
      sheet.style.transition = "transform 0.18s cubic-bezier(0.2, 0.9, 0.2, 1)";
      sheet.style.transform = "";
      setTimeout(() => {
        if (sheet) sheet.style.transition = "";
      }, 190);
    }
    deltaY = 0;
  };

  sheet.addEventListener("touchstart", onTouchStart, { passive: true });
  sheet.addEventListener("touchmove", onTouchMove, { passive: false });
  sheet.addEventListener("touchend", finishGesture, { passive: true });
  sheet.addEventListener("touchcancel", finishGesture, { passive: true });

  return () => {
    sheet.removeEventListener("touchstart", onTouchStart);
    sheet.removeEventListener("touchmove", onTouchMove);
    sheet.removeEventListener("touchend", finishGesture);
    sheet.removeEventListener("touchcancel", finishGesture);
  };
}

export function mountEdgeSwipeDrawer({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
  getActiveView,
  isDrawerOpen,
  setDrawerOpen,
  isBlocked,
} = {}) {
  if (!doc || !win || typeof doc.addEventListener !== "function") return () => {};
  let gesture = null;

  const isHorizontalScrollable = (target) => {
    if (!target || typeof target.closest !== "function") return false;
    return Boolean(
      target.closest(
        "input, textarea, select, pre, code, table, .md-table-wrap, .capability-bar, .chat-controls-bar, .quick-starters, .ch-lineage-scroll, .rail-filter-bar, .kb-subtabs"
      )
    );
  };

  const onTouchStart = (ev) => {
    if ((win.innerWidth || 0) > 1080) return;
    if (ev.touches?.length !== 1) return;
    if (isBlocked?.()) return;
    const view = getActiveView?.();
    if (view !== "launchpad" && view !== "assistant") return;
    const open = Boolean(isDrawerOpen?.(view));
    const x = ev.touches[0].clientX;
    const y = ev.touches[0].clientY;
    if (!open) {
      if (x > 24 || isHorizontalScrollable(ev.target)) return;
      gesture = { mode: "open", view, startX: x, startY: y };
    } else {
      gesture = { mode: "close", view, startX: x, startY: y };
    }
  };

  const onTouchEnd = (ev) => {
    if (!gesture) return;
    const cur = gesture;
    gesture = null;
    const touch = ev.changedTouches?.[0];
    if (!touch) return;
    const dx = touch.clientX - cur.startX;
    const dy = touch.clientY - cur.startY;
    if (Math.abs(dx) < 54 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
    if (cur.mode === "open" && dx > 54) {
      triggerHaptic("light", win);
      setDrawerOpen?.(cur.view, true);
    } else if (cur.mode === "close" && dx < -54) {
      triggerHaptic("light", win);
      setDrawerOpen?.(cur.view, false);
    }
  };

  const onTouchCancel = () => {
    gesture = null;
  };

  doc.addEventListener("touchstart", onTouchStart, { passive: true });
  doc.addEventListener("touchend", onTouchEnd, { passive: true });
  doc.addEventListener("touchcancel", onTouchCancel, { passive: true });
  return () => {
    doc.removeEventListener("touchstart", onTouchStart);
    doc.removeEventListener("touchend", onTouchEnd);
    doc.removeEventListener("touchcancel", onTouchCancel);
  };
}

export function mountAppLifecycle({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
  onForegroundWake,
} = {}) {
  if (!doc || !win) return () => {};
  let hiddenSinceMs = 0;
  let lastWakeAtMs = 0;

  const maybeWake = (reason, force = false) => {
    const now = Date.now();
    if (now - lastWakeAtMs < 1200) return;
    const idleMs = hiddenSinceMs > 0 ? Math.max(0, now - hiddenSinceMs) : 0;
    if (!force && idleMs < 2500) return;
    lastWakeAtMs = now;
    hiddenSinceMs = 0;
    onForegroundWake?.({ reason, idleMs });
  };

  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") {
      hiddenSinceMs = Date.now();
    } else if (doc.visibilityState === "visible") {
      maybeWake("visibilitychange", false);
    }
  };
  const onPageShow = (ev) => {
    if (ev?.persisted) {
      maybeWake("pageshow", true);
    }
  };
  const onOnline = () => maybeWake("online", true);
  const onFocus = () => {
    if (hiddenSinceMs > 0) maybeWake("focus", false);
  };

  doc.addEventListener?.("visibilitychange", onVisibilityChange);
  win.addEventListener?.("pageshow", onPageShow);
  win.addEventListener?.("online", onOnline);
  win.addEventListener?.("focus", onFocus);

  return () => {
    doc.removeEventListener?.("visibilitychange", onVisibilityChange);
    win.removeEventListener?.("pageshow", onPageShow);
    win.removeEventListener?.("online", onOnline);
    win.removeEventListener?.("focus", onFocus);
  };
}

export function registerPwaServiceWorker({
  win = typeof window !== "undefined" ? window : null,
} = {}) {
  if (!win || !win.isSecureContext) return;
  const sw = win.navigator?.serviceWorker;
  if (!sw || typeof sw.register !== "function") return;
  const start = () => {
    sw.register("/sw.js", { scope: "/" })
      .then((reg) => {
        reg.addEventListener?.("updatefound", () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            if (worker.state === "installed" && sw.controller) {
              worker.postMessage({ type: "SKIP_WAITING" });
            }
          });
        });
      })
      .catch(() => {});
  };
  if (win.document?.readyState === "complete") {
    start();
  } else {
    win.addEventListener?.("load", start, { once: true });
  }
}

export async function readStandaloneAssetUpdate(moduleUrl, win = typeof window !== "undefined" ? window : null) {
  if (!win || !isStandalonePwa(win)) return false;
  const running = new URL(moduleUrl);
  const current = running.searchParams.get("v");
  if (!current) return false;
  try {
    const response = await win.fetch("/", { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!response.ok) return false;
    const html = new win.DOMParser().parseFromString(await response.text(), "text/html");
    const path = [...html.querySelectorAll('script[type="module"][src]')]
      .map((script) => new URL(script.getAttribute("src"), running))
      .find((url) => url.origin === running.origin && url.pathname === running.pathname);
    const latest = path?.searchParams.get("v");
    return Boolean(latest && latest !== current);
  } catch {
    return false;
  }
}
