const VOICE_LOCALE_STORAGE_KEY = "harness_hub_voice_locale";

const VOICE_LOCALES = [
  { id: "auto", label: "自动", lang: "" },
  { id: "zh-CN", label: "中文", lang: "zh-CN" },
  { id: "en-US", label: "EN", lang: "en-US" },
  { id: "zh-HK", label: "粤语", lang: "zh-HK" },
];

let activeVoiceController = null;

function isASCIIWordChar(ch) {
  return /^[0-9A-Za-z]$/.test(ch);
}

function isASCIITrailingPunctuation(ch) {
  return /^[,.;:!?]$/.test(ch);
}

function isLeadingPunctuation(ch) {
  return /^[,.;:!?)\]}、。，；：！？）》」】]$/.test(ch);
}

function isCJKChar(ch) {
  return /^[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]$/.test(ch);
}

export function joinVoiceText(base, spoken) {
  const rawBase = String(base ?? "");
  const cleanSpoken = String(spoken ?? "").trim();
  if (!cleanSpoken) return rawBase;
  if (!rawBase.trim()) return cleanSpoken;

  const lastChar = rawBase.slice(-1);
  const firstChar = cleanSpoken.slice(0, 1);

  if (/\s/.test(lastChar) || isLeadingPunctuation(firstChar)) {
    return rawBase + cleanSpoken;
  }
  const needsSpace =
    (isASCIIWordChar(lastChar) && isASCIIWordChar(firstChar)) ||
    (isASCIITrailingPunctuation(lastChar) && (isASCIIWordChar(firstChar) || isCJKChar(firstChar))) ||
    (isASCIIWordChar(lastChar) && isCJKChar(firstChar)) ||
    (isCJKChar(lastChar) && isASCIIWordChar(firstChar));

  return needsSpace ? `${rawBase} ${cleanSpoken}` : rawBase + cleanSpoken;
}

export function mergeVoiceTranscript(baseText, committedText, interimText) {
  const spoken = joinVoiceText(committedText, interimText);
  return joinVoiceText(baseText, spoken);
}

export function detectSpeechRecognitionConstructor(win = typeof window !== "undefined" ? window : null) {
  if (!win) return null;
  const ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
  return typeof ctor === "function" ? ctor : null;
}

export function resolveVoiceLang(preferredLocaleId, nav = typeof navigator !== "undefined" ? navigator : null) {
  const id = String(preferredLocaleId || "auto").trim();
  const matched = VOICE_LOCALES.find((item) => item.id === id);
  if (matched && matched.lang) return matched.lang;
  const navLang = String(nav?.language || "").trim();
  if (!navLang) return "zh-CN";
  const lower = navLang.toLowerCase();
  if (lower.startsWith("zh-hk") || lower.startsWith("yue")) return "zh-HK";
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hant")) return "zh-TW";
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("en")) return "en-US";
  return navLang;
}

export function formatVoiceError(errorCode, { isSecureContext = true } = {}) {
  switch (String(errorCode || "").toLowerCase()) {
    case "not-allowed":
    case "service-not-allowed":
      if (!isSecureContext) {
        return "当前为非 HTTPS 页面，浏览器禁止麦克风语音识别；请改用 HTTPS 入口或 iOS App 版语音输入";
      }
      return "麦克风或语音识别权限已被拒绝，请在浏览器地址栏权限设置中开启";
    case "audio-capture":
      return "未检测到可用麦克风设备，请检查系统音频输入设置";
    case "no-speech":
      return "未检测到语音输入，请靠近麦克风重试";
    case "network":
      return "浏览器语音识别服务网络不可达，请检查网络或使用 iOS App 版原生语音输入";
    case "aborted":
      return "";
    default:
      if (!isSecureContext) {
        return "网页语音输入需要 HTTPS 或 localhost 安全上下文，也可直接使用 iOS App 版语音输入";
      }
      return errorCode ? `语音识别出错（${errorCode}）` : "语音识别暂不可用";
  }
}

function readSavedLocale(win) {
  try {
    const val = win?.localStorage?.getItem?.(VOICE_LOCALE_STORAGE_KEY);
    if (val && VOICE_LOCALES.some((item) => item.id === val)) return val;
  } catch {}
  return "auto";
}

function saveLocale(win, localeId) {
  try {
    win?.localStorage?.setItem?.(VOICE_LOCALE_STORAGE_KEY, localeId);
  } catch {}
}

export function mountComposerVoice({
  button,
  statusEl,
  textarea,
  notify,
  onInput,
  onStateChange,
  win = typeof window !== "undefined" ? window : null,
  nav = typeof navigator !== "undefined" ? navigator : null,
} = {}) {
  if (!button || !textarea) {
    return {
      isListening: () => false,
      stop() {},
      cancel() {},
      update() {},
    };
  }

  const doc = button.ownerDocument || (typeof document !== "undefined" ? document : null);
  let recognition = null;
  let listening = false;
  let cancelRequested = false;
  let baseText = "";
  let committedText = "";
  let interimText = "";
  let localeId = readSavedLocale(win);

  function applyTextareaValue(nextValue) {
    if (textarea.value === nextValue) return;
    textarea.value = nextValue;
    if (typeof Event === "function" && typeof textarea.dispatchEvent === "function") {
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    onInput?.(nextValue);
  }

  function renderStatus() {
    button.classList.toggle("is-listening", listening);
    button.setAttribute("aria-pressed", String(listening));
    const title = listening ? "停止并完成语音输入" : "语音输入";
    button.title = title;
    button.setAttribute("aria-label", title);

    if (!statusEl) return;
    statusEl.hidden = !listening;
    if (!listening) {
      statusEl.replaceChildren?.();
      return;
    }

    if (!doc || typeof doc.createElement !== "function") return;
    const row = doc.createElement("div");
    row.className = "composer-voice-bar";

    const indicator = doc.createElement("span");
    indicator.className = "composer-voice-indicator";
    const dot = doc.createElement("span");
    dot.className = "composer-voice-dot";
    const label = doc.createElement("span");
    label.className = "composer-voice-label";
    label.textContent = interimText ? `识别中：${interimText}` : "正在聆听，请开始说话…";
    indicator.append(dot, label);

    const actions = doc.createElement("span");
    actions.className = "composer-voice-actions";

    const langBtn = doc.createElement("button");
    langBtn.type = "button";
    langBtn.className = "composer-voice-chip";
    const currentLoc = VOICE_LOCALES.find((item) => item.id === localeId) || VOICE_LOCALES[0];
    langBtn.textContent = currentLoc.label;
    langBtn.title = "切换语音识别语言";
    langBtn.addEventListener("click", () => {
      const idx = VOICE_LOCALES.findIndex((item) => item.id === localeId);
      const next = VOICE_LOCALES[(idx + 1) % VOICE_LOCALES.length];
      localeId = next.id;
      saveLocale(win, localeId);
      if (listening) {
        const snapshot = textarea.value;
        stop({ silent: true });
        textarea.value = snapshot;
        start();
      } else {
        renderStatus();
      }
    });

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "composer-voice-chip";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => cancel());

    const doneBtn = doc.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "composer-voice-chip is-primary";
    doneBtn.textContent = "完成";
    doneBtn.addEventListener("click", () => stop());

    actions.append(langBtn, cancelBtn, doneBtn);
    row.append(indicator, actions);
    statusEl.replaceChildren(row);
  }

  function finishSession() {
    listening = false;
    recognition = null;
    if (activeVoiceController === controller) {
      activeVoiceController = null;
    }
    renderStatus();
    onStateChange?.(false);
  }

  function start() {
    if (listening) return true;
    const SpeechRecognitionCtor = detectSpeechRecognitionConstructor(win);
    const isSecure = win?.isSecureContext !== false;
    if (!SpeechRecognitionCtor) {
      notify?.(
        isSecure
          ? "当前浏览器不支持 Web 语音识别，建议使用 Chrome / Safari 或 iOS App 版语音输入"
          : "当前浏览器或非 HTTPS 页面不支持网页语音识别，请改用 HTTPS 入口或 iOS App 版语音输入"
      );
      return false;
    }
    if (!isSecure) {
      notify?.("非 HTTPS 页面下浏览器可能拦截麦克风权限，若无法识别请改用 HTTPS 入口或 iOS App 版");
    }

    if (activeVoiceController && activeVoiceController !== controller) {
      activeVoiceController.stop();
    }

    const instance = new SpeechRecognitionCtor();
    instance.continuous = true;
    instance.interimResults = true;
    instance.lang = resolveVoiceLang(localeId, nav);

    baseText = String(textarea.value || "");
    committedText = "";
    interimText = "";
    cancelRequested = false;

    instance.onresult = (event) => {
      if (recognition !== instance || cancelRequested) return;
      let nextCommitted = "";
      let nextInterim = "";
      const results = event?.results || [];
      for (let i = 0; i < results.length; i += 1) {
        const alt = results[i]?.[0];
        const piece = String(alt?.transcript || "").trim();
        if (!piece) continue;
        if (results[i]?.isFinal) {
          nextCommitted = joinVoiceText(nextCommitted, piece);
        } else {
          nextInterim = joinVoiceText(nextInterim, piece);
        }
      }
      committedText = nextCommitted;
      interimText = nextInterim;
      const merged = mergeVoiceTranscript(baseText, committedText, interimText);
      applyTextareaValue(merged);
      renderStatus();
    };

    instance.onerror = (event) => {
      if (recognition !== instance) return;
      const msg = formatVoiceError(event?.error, { isSecureContext: isSecure });
      if (msg && !cancelRequested) {
        notify?.(msg);
      }
      finishSession();
    };

    instance.onend = () => {
      if (recognition !== instance) return;
      if (cancelRequested) {
        applyTextareaValue(baseText);
      } else {
        const merged = mergeVoiceTranscript(baseText, committedText, interimText);
        if (merged !== textarea.value) applyTextareaValue(merged);
      }
      finishSession();
    };

    try {
      recognition = instance;
      listening = true;
      activeVoiceController = controller;
      renderStatus();
      onStateChange?.(true);
      instance.start();
      textarea.focus?.();
      return true;
    } catch (err) {
      finishSession();
      notify?.(`无法启动语音输入：${err?.message || err}`);
      return false;
    }
  }

  function stop({ silent = false } = {}) {
    if (!listening || !recognition) return;
    cancelRequested = false;
    const active = recognition;
    const finalMerged = mergeVoiceTranscript(baseText, committedText, interimText);
    applyTextareaValue(finalMerged);
    finishSession();
    try {
      active.stop();
    } catch (err) {
      if (!silent) notify?.(`停止语音输入失败：${err?.message || err}`);
    }
  }

  function cancel() {
    if (!listening || !recognition) return;
    cancelRequested = true;
    const active = recognition;
    applyTextareaValue(baseText);
    finishSession();
    try {
      active.abort ? active.abort() : active.stop();
    } catch {}
  }

  button.addEventListener("click", () => {
    if (listening) stop();
    else start();
  });

  const controller = {
    isListening: () => listening,
    start,
    stop,
    cancel,
    update: renderStatus,
  };

  renderStatus();
  return controller;
}
