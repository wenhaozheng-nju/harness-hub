import Foundation

public enum NativeBridgeUserScript {
    /// JavaScript injected at `.atDocumentStart` into WKWebView when viewing the NAS Harness Hub Workbench.
    /// Delivers:
    /// 1) Partial-message selection Quote-Reply (`💬 引用回复` / `➕ 追加引用`) for both `#followupForm`
    ///    (Session Chat), `#astComposerForm` (Unified Assistant), and `#launchForm` (Launchpad),
    ///    syncing with native iOS UIMenu (`window.__harnessHubQuoteCurrentSelection`) + floating pill!
    /// 2) `window.Notification` polyfill over plain HTTP LAN/Tailscale (`192.168.*` / `100.*`) -> native iOS banner + deep-link tap.
    /// 3) Edge-swipe drawer toggle & pull-to-refresh reconnect hooks.
    public static let source: String = #"""
(function () {
  if (window.__HARNESS_HUB_IOS_INSTALLED__) return;
  window.__HARNESS_HUB_IOS_INSTALLED__ = true;

  function postNative(payload) {
    try {
      var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.harnessHub;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage(payload);
        return true;
      }
    } catch (_) {}
    return false;
  }

  window.__HARNESS_HUB_IOS__ = {
    version: "1.0.0",
    nativeShell: true,
    postNative: postNative
  };

  // 1. Native Notification shim over HTTP LAN / Tailscale origins
  var notifCallbacks = new Map();
  var notifCounter = 0;

  function NativeNotification(title, options) {
    var opts = options || {};
    var id = "hh-notif-" + (++notifCounter) + "-" + Date.now();
    this.title = String(title || "Harness Hub");
    this.body = String(opts.body || "");
    this.tag = String(opts.tag || id);
    this.onclick = null;
    this.close = function () {
      notifCallbacks.delete(id);
    };
    notifCallbacks.set(id, this);
    postNative({
      type: "notify",
      id: id,
      title: this.title,
      body: this.body,
      tag: this.tag,
      hash: String(window.location.hash || "")
    });
  }
  NativeNotification.permission = "granted";
  NativeNotification.requestPermission = function (cb) {
    if (typeof cb === "function") cb("granted");
    return Promise.resolve("granted");
  };
  if (typeof window.Notification === "undefined" || window.location.protocol === "http:") {
    window.Notification = NativeNotification;
  }

  window.__harnessHubNativeNotificationClicked = function (id, hash) {
    try {
      var inst = notifCallbacks.get(id);
      if (inst && typeof inst.onclick === "function") {
        inst.onclick();
        return true;
      }
      if (hash && window.location.hash !== hash) {
        window.location.hash = hash;
      }
    } catch (_) {}
    return false;
  };

  // 2. Partial-message Selection -> Quote-Reply Bar & Floating Pill
  var quoteStore = {
    items: [],
    lastSelection: null
  };

  function normalizeSnippet(raw) {
    var s = String(raw || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!s) return "";
    if (s.length > 2400) {
      s = s.slice(0, 2400).trim() + "\n…（已截断局部引用）";
    }
    return s;
  }

  function formatQuotesMarkdown(items, replyText) {
    var blocks = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var clean = normalizeSnippet(it.text);
      if (!clean) continue;
      var header = "> **[引用自 " + (it.source || "消息片段") + "]**";
      var body = clean.split("\n").map(function (line) {
        return line ? "> " + line : ">";
      }).join("\n");
      blocks.push(header + "\n" + body);
    }
    var trimmedReply = String(replyText || "").trim();
    if (!blocks.length) return trimmedReply;
    return trimmedReply ? (blocks.join("\n\n") + "\n\n" + trimmedReply) : blocks.join("\n\n");
  }

  function resolveSelectionContext() {
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    var text = normalizeSnippet(sel.toString());
    if (!text) return null;

    var anchor = sel.anchorNode;
    var el = anchor && anchor.nodeType === 1 ? anchor : (anchor ? anchor.parentElement : null);
    if (!el || !el.closest) return null;
    if (el.closest("textarea, input, .hh-ios-quote-strip, .hh-ios-quote-pill")) return null;

    var msgRow = el.closest("#messagesViewport .msg-row");
    if (msgRow) {
      var kickerEl = msgRow.querySelector(".msg-role-kicker");
      var rawKicker = kickerEl ? kickerEl.textContent.split("·")[0].trim() : "";
      var source = rawKicker || (msgRow.classList.contains("user") ? "你的提问" : "助手回复");
      return {
        text: text,
        source: source,
        targetFormId: "followupForm",
        targetInputId: "followupInput"
      };
    }

    var astTurn = el.closest("#astStream .ast-turn");
    if (astTurn) {
      var isUser = Boolean(el.closest(".ast-user-bubble"));
      var masterTag = astTurn.querySelector(".ast-master-tag");
      var astSource = isUser ? "你的提问" : (masterTag ? masterTag.textContent.trim() : "统一助手回复");
      return {
        text: text,
        source: astSource,
        targetFormId: "astComposerForm",
        targetInputId: "astComposerInput"
      };
    }

    var diffDrawer = el.closest("#diffDrawer");
    if (diffDrawer) {
      return {
        text: text,
        source: "Diff 代码片段",
        targetFormId: "followupForm",
        targetInputId: "followupInput"
      };
    }

    return null;
  }

  function ensureQuoteStyles() {
    if (document.getElementById("hh-ios-quote-styles")) return;
    var style = document.createElement("style");
    style.id = "hh-ios-quote-styles";
    style.textContent = [
      ".hh-ios-quote-pill {",
      "  position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 78px);",
      "  transform: translateX(-50%); z-index: 9999; display: flex; align-items: center; gap: 8px;",
      "  padding: 8px 14px; border-radius: 999px; background: rgba(18, 23, 35, 0.96);",
      "  border: 1px solid rgba(99, 179, 237, 0.45); box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);",
      "  backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); color: #F3F6FC; font-size: 13px;",
      "}",
      ".hh-ios-quote-pill[hidden] { display: none !important; }",
      ".hh-ios-quote-pill button {",
      "  appearance: none; border: none; background: rgba(56, 189, 248, 0.18); color: #7DD3FC;",
      "  font-weight: 600; font-size: 12.5px; padding: 5px 11px; border-radius: 999px; cursor: pointer;",
      "}",
      ".hh-ios-quote-pill button.secondary { background: rgba(255,255,255,0.08); color: #CBD5E1; font-weight: 500; }",
      ".hh-ios-quote-strip {",
      "  display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; margin: 0 0 8px 0;",
      "  border-radius: 12px; background: rgba(15, 23, 42, 0.78); border: 1px solid rgba(56, 189, 248, 0.28);",
      "}",
      ".hh-ios-quote-strip[hidden] { display: none !important; }",
      ".hh-ios-quote-card {",
      "  display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;",
      "  padding: 6px 9px; border-left: 3px solid #38BDF8; background: rgba(255, 255, 255, 0.04); border-radius: 6px;",
      "}",
      ".hh-ios-quote-meta { font-size: 11px; font-weight: 600; color: #7DD3FC; margin-bottom: 2px; }",
      ".hh-ios-quote-snippet {",
      "  font-size: 12px; color: #E2E8F0; line-height: 1.35; display: -webkit-box;",
      "  -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word;",
      "}",
      ".hh-ios-quote-remove {",
      "  appearance: none; border: none; background: transparent; color: #94A3B8;",
      "  font-size: 14px; line-height: 1; padding: 2px 4px; cursor: pointer; flex-shrink: 0;",
      "}"
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);
  }

  function activeTargetIds() {
    var astView = document.getElementById("assistantView");
    if (astView && !astView.classList.contains("hidden")) {
      return { formId: "astComposerForm", inputId: "astComposerInput" };
    }
    var chatStage = document.getElementById("chatStage");
    if (chatStage && !chatStage.classList.contains("hidden")) {
      return { formId: "followupForm", inputId: "followupInput" };
    }
    return { formId: "launchForm", inputId: "inputPrompt" };
  }

  function renderQuoteStrip() {
    ensureQuoteStyles();
    var forms = ["followupForm", "astComposerForm", "launchForm"];
    var active = activeTargetIds();
    for (var i = 0; i < forms.length; i++) {
      var f = document.getElementById(forms[i]);
      if (!f) continue;
      var strip = f.querySelector(".hh-ios-quote-strip");
      if (forms[i] !== active.formId || !quoteStore.items.length) {
        if (strip) strip.hidden = true;
        continue;
      }
      if (!strip) {
        strip = document.createElement("div");
        strip.className = "hh-ios-quote-strip";
        f.insertBefore(strip, f.firstChild);
      }
      strip.hidden = false;
      strip.innerHTML = "";
      quoteStore.items.forEach(function (item) {
        var card = document.createElement("div");
        card.className = "hh-ios-quote-card";
        var bodyWrap = document.createElement("div");
        bodyWrap.style.minWidth = "0";
        bodyWrap.style.flex = "1";
        var meta = document.createElement("div");
        meta.className = "hh-ios-quote-meta";
        meta.textContent = "引用自 " + item.source;
        var snip = document.createElement("div");
        snip.className = "hh-ios-quote-snippet";
        snip.textContent = item.text.replace(/\s+/g, " ");
        bodyWrap.appendChild(meta);
        bodyWrap.appendChild(snip);

        var rm = document.createElement("button");
        rm.type = "button";
        rm.className = "hh-ios-quote-remove";
        rm.textContent = "✕";
        rm.title = "移除此条引用";
        rm.addEventListener("click", function () {
          quoteStore.items = quoteStore.items.filter(function (x) { return x.id !== item.id; });
          renderQuoteStrip();
        });

        card.appendChild(bodyWrap);
        card.appendChild(rm);
        strip.appendChild(card);
      });
    }
  }

  function attachQuoteSelection(ctx, replaceExisting) {
    var target = ctx || quoteStore.lastSelection || resolveSelectionContext();
    if (!target || !target.text) return false;
    if (replaceExisting) {
      quoteStore.items = [];
    }
    var exists = quoteStore.items.some(function (x) { return x.text === target.text; });
    if (!exists) {
      quoteStore.items.push({
        id: "q-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        source: target.source || "消息片段",
        text: target.text
      });
    }
    try {
      var sel = window.getSelection && window.getSelection();
      if (sel) sel.removeAllRanges();
    } catch (_) {}
    hideFloatingPill();
    renderQuoteStrip();
    postNative({ type: "haptic", style: "medium" });

    var ids = activeTargetIds();
    var input = document.getElementById(target.targetInputId || ids.inputId);
    if (input) {
      input.focus();
    }
    return true;
  }

  function ensureFloatingPill() {
    ensureQuoteStyles();
    var pill = document.getElementById("hh-ios-quote-pill");
    if (pill) return pill;
    pill = document.createElement("div");
    pill.id = "hh-ios-quote-pill";
    pill.className = "hh-ios-quote-pill";
    pill.hidden = true;

    var btnReply = document.createElement("button");
    btnReply.type = "button";
    btnReply.textContent = "💬 引用回复";
    btnReply.addEventListener("pointerdown", function (e) {
      e.preventDefault();
      attachQuoteSelection(null, false);
    });

    var btnCopy = document.createElement("button");
    btnCopy.type = "button";
    btnCopy.className = "secondary";
    btnCopy.textContent = "复制片段";
    btnCopy.addEventListener("pointerdown", function (e) {
      e.preventDefault();
      var snap = quoteStore.lastSelection || resolveSelectionContext();
      if (snap && snap.text && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(snap.text).catch(function () {});
      }
      postNative({ type: "copyText", text: snap ? snap.text : "" });
      hideFloatingPill();
    });

    pill.appendChild(btnReply);
    pill.appendChild(btnCopy);
    (document.body || document.documentElement).appendChild(pill);
    return pill;
  }

  function hideFloatingPill() {
    var pill = document.getElementById("hh-ios-quote-pill");
    if (pill) pill.hidden = true;
  }

  function bindSubmitInterceptor() {
    document.addEventListener("submit", function (e) {
      if (!quoteStore.items.length) return;
      var form = e.target;
      if (!form || !form.id) return;
      var inputId = form.id === "followupForm" ? "followupInput"
        : form.id === "astComposerForm" ? "astComposerInput"
        : form.id === "launchForm" ? "inputPrompt" : "";
      if (!inputId) return;
      var input = document.getElementById(inputId);
      if (!input) return;
      input.value = formatQuotesMarkdown(quoteStore.items, input.value);
      quoteStore.items = [];
      renderQuoteStrip();
      postNative({ type: "haptic", style: "light" });
    }, true);

    document.addEventListener("keydown", function (e) {
      if (!quoteStore.items.length) return;
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      var t = e.target;
      if (!t || (t.id !== "followupInput" && t.id !== "astComposerInput" && t.id !== "inputPrompt")) return;
      t.value = formatQuotesMarkdown(quoteStore.items, t.value);
      quoteStore.items = [];
      renderQuoteStrip();
    }, true);
  }

  var selTimer = null;
  document.addEventListener("selectionchange", function () {
    if (selTimer) clearTimeout(selTimer);
    selTimer = setTimeout(function () {
      var ctx = resolveSelectionContext();
      if (ctx) {
        quoteStore.lastSelection = ctx;
        var pill = ensureFloatingPill();
        pill.hidden = false;
        postNative({ type: "selectionChanged", hasSelection: true, source: ctx.source, preview: ctx.text.slice(0, 120) });
      } else {
        hideFloatingPill();
        postNative({ type: "selectionChanged", hasSelection: false });
      }
    }, 90);
  });

  // Invoked by QuoteEnabledWKWebView native iOS edit menu ("引用回复")
  window.__harnessHubQuoteCurrentSelection = function () {
    return attachQuoteSelection(null, false);
  };

  window.__harnessHubFormatQuotesForTest = formatQuotesMarkdown;

  // 3. Native Edge-Gesture & Pull-to-Refresh commands
  window.__harnessHubNativeCommand = function (cmd) {
    if (cmd === "toggleDrawer") {
      var btn = document.getElementById("btnToggleDrawer");
      if (btn && !btn.hidden) {
        btn.click();
        return true;
      }
      return false;
    }
    if (cmd === "refreshReconnect") {
      window.dispatchEvent(new Event("online"));
      return true;
    }
    return false;
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindSubmitInterceptor, { once: true });
  } else {
    bindSubmitInterceptor();
  }
})();
"""#
}
