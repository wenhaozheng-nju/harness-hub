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

export function detectMediaRecorderSupport(
  win = typeof window !== "undefined" ? window : null,
  nav = typeof navigator !== "undefined" ? navigator : null
) {
  return Boolean(
    win &&
      typeof win.MediaRecorder === "function" &&
      nav?.mediaDevices &&
      typeof nav.mediaDevices.getUserMedia === "function"
  );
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

export function normalizeHttpsOrigin(rawOrigin) {
  const text = String(rawOrigin || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:" || !parsed.host) return "";
    return `https://${parsed.host}`;
  } catch {
    return "";
  }
}

export function parseHttpsVoiceHandoffHash(rawHash) {
  const stripped = String(rawHash || "").replace(/^#+/, "").trim();
  if (!stripped.startsWith("hh_handoff=")) return null;
  const params = new URLSearchParams(stripped);
  const code = String(params.get("hh_handoff") || "").trim();
  if (!code) return null;
  const route = String(params.get("route") || "").replace(/^#+/, "").trim();
  return { code, route };
}

export function buildHttpsVoiceHandoffUrl(rawOrigin, { code = "", currentHash = "" } = {}) {
  const origin = normalizeHttpsOrigin(rawOrigin);
  if (!origin) return "";
  const existingHandoff = parseHttpsVoiceHandoffHash(currentHash);
  const cleanRoute = existingHandoff
    ? existingHandoff.route
    : String(currentHash || "").replace(/^#+/, "").trim();
  const trimmedCode = String(code || "").trim();
  if (!trimmedCode) {
    return cleanRoute ? `${origin}/#${cleanRoute}` : `${origin}/`;
  }
  const params = new URLSearchParams();
  params.set("hh_handoff", trimmedCode);
  if (cleanRoute) params.set("route", cleanRoute);
  return `${origin}/#${params.toString()}`;
}

export function formatVoiceError(errorCode, { isSecureContext = true, httpsOrigin = "" } = {}) {
  const cleanOrigin = normalizeHttpsOrigin(httpsOrigin);
  switch (String(errorCode || "").toLowerCase()) {
    case "not-allowed":
    case "service-not-allowed":
    case "notallowederror":
      if (!isSecureContext) {
        return cleanOrigin
          ? `当前为非 HTTPS 页面，浏览器禁止麦克风访问；请改用安全入口 ${cleanOrigin} 或 iOS App 版 Whisper 语音输入`
          : "当前为非 HTTPS 页面，浏览器禁止麦克风访问；请改用 HTTPS 入口或 iOS App 版 Whisper 语音输入";
      }
      return "麦克风或语音识别权限已被拒绝，请在浏览器地址栏权限设置中开启";
    case "audio-capture":
    case "notfounderror":
      return "未检测到可用麦克风设备，请检查系统音频输入设置";
    case "no-speech":
      return "未检测到语音输入，请靠近麦克风重试";
    case "network":
      return "浏览器语音识别服务网络不可达，请检查网络或使用 iOS App 版 Whisper 语音输入";
    case "aborted":
      return "";
    default:
      if (!isSecureContext) {
        return cleanOrigin
          ? `网页语音输入需要 HTTPS 安全上下文，请访问 ${cleanOrigin} 或使用 iOS App 版 Whisper 语音输入`
          : "网页语音输入需要 HTTPS 或 localhost 安全上下文，也可直接使用 iOS App 版 Whisper 语音输入";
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

function pickRecorderMimeType(MediaRecorderCtor) {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  if (typeof MediaRecorderCtor?.isTypeSupported !== "function") return "";
  for (const mime of candidates) {
    if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
  }
  return "";
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const comma = dataUrl.indexOf(",");
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
    };
    reader.onerror = () => reject(reader.error || new Error("读取录音失败"));
    reader.readAsDataURL(blob);
  });
}

export function mountComposerVoice({
  button,
  statusEl,
  textarea,
  transcribeAudio,
  notify,
  onInput,
  onStateChange,
  httpsOrigin = "",
  getHttpsOrigin = null,
  onInsecureContext = null,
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
  let mediaRecorder = null;
  let mediaStream = null;
  let mediaChunks = [];
  let mediaMimeType = "audio/webm";
  let listening = false;
  let transcribing = false;
  let activeMode = "";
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

  function releaseMediaStream() {
    if (mediaStream) {
      for (const track of mediaStream.getTracks?.() || []) {
        try {
          track.stop();
        } catch {}
      }
      mediaStream = null;
    }
  }

  function renderStatus() {
    button.classList.toggle("is-listening", listening);
    button.setAttribute("aria-pressed", String(listening));
    button.disabled = transcribing;
    const title = transcribing ? "高精度语音识别中…" : listening ? "停止并完成语音输入" : "语音输入";
    button.title = title;
    button.setAttribute("aria-label", title);

    if (!statusEl) return;
    const visible = listening || transcribing;
    statusEl.hidden = !visible;
    if (!visible) {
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
    if (transcribing) {
      label.textContent = "高精度语音识别中…";
    } else if (activeMode === "whisper") {
      label.textContent = "高精度语音录音中，说完点「完成」转写…";
    } else {
      label.textContent = interimText ? `识别中：${interimText}` : "正在聆听，请开始说话…";
    }
    indicator.append(dot, label);

    const actions = doc.createElement("span");
    actions.className = "composer-voice-actions";

    if (!transcribing) {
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
        if (listening && activeMode === "speech") {
          const snapshot = textarea.value;
          stop({ silent: true });
          textarea.value = snapshot;
          start();
        } else {
          renderStatus();
        }
      });
      actions.append(langBtn);
    }

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "composer-voice-chip";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => cancel());
    actions.append(cancelBtn);

    if (!transcribing) {
      const doneBtn = doc.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "composer-voice-chip is-primary";
      doneBtn.textContent = "完成";
      doneBtn.addEventListener("click", () => stop());
      actions.append(doneBtn);
    }

    row.append(indicator, actions);
    statusEl.replaceChildren(row);
  }

  function finishSession() {
    listening = false;
    transcribing = false;
    activeMode = "";
    recognition = null;
    mediaRecorder = null;
    mediaChunks = [];
    releaseMediaStream();
    if (activeVoiceController === controller) {
      activeVoiceController = null;
    }
    renderStatus();
    onStateChange?.(false);
  }

  async function acquireVoiceMediaStream() {
    const preferredConstraints = {
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 16000,
      },
    };
    try {
      return await nav.mediaDevices.getUserMedia(preferredConstraints);
    } catch (err) {
      const name = String(err?.name || "").toLowerCase();
      if (name.includes("notallowed") || name.includes("permission") || name.includes("notfound")) {
        throw err;
      }
      return await nav.mediaDevices.getUserMedia({ audio: true });
    }
  }

  function createHighClarityRecorder(stream, mime) {
    if (mime) {
      try {
        return new win.MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 64000 });
      } catch {}
      return new win.MediaRecorder(stream, { mimeType: mime });
    }
    return new win.MediaRecorder(stream);
  }

  async function startWhisperRecording() {
    const isSecure = win?.isSecureContext !== false;
    try {
      const stream = await acquireVoiceMediaStream();
      const mime = pickRecorderMimeType(win.MediaRecorder);
      const recorder = createHighClarityRecorder(stream, mime);

      mediaStream = stream;
      mediaRecorder = recorder;
      mediaChunks = [];
      mediaMimeType = (recorder.mimeType || mime || "audio/webm").split(";", 1)[0];
      baseText = String(textarea.value || "");
      committedText = "";
      interimText = "";
      cancelRequested = false;
      activeMode = "whisper";
      listening = true;
      activeVoiceController = controller;

      recorder.ondataavailable = (ev) => {
        if (ev?.data && ev.data.size > 0) mediaChunks.push(ev.data);
      };

      recorder.onstop = async () => {
        const wasCancelled = cancelRequested;
        const chunks = [...mediaChunks];
        const mimeToSend = mediaMimeType;
        releaseMediaStream();
        mediaRecorder = null;
        mediaChunks = [];
        listening = false;

        if (wasCancelled) {
          applyTextareaValue(baseText);
          finishSession();
          return;
        }
        if (!chunks.length) {
          notify?.("录音时间太短，未捕获到语音");
          finishSession();
          return;
        }

        transcribing = true;
        renderStatus();
        try {
          const blob = new Blob(chunks, { type: mimeToSend });
          const audioBase64 = await blobToBase64(blob);
          if (cancelRequested) {
            applyTextareaValue(baseText);
            finishSession();
            return;
          }
          const result = await transcribeAudio({
            audioBase64,
            mimeType: mimeToSend,
            locale: localeId,
            preferredLang: String(nav?.language || ""),
          });
          if (cancelRequested) {
            applyTextareaValue(baseText);
            finishSession();
            return;
          }
          const text = String(result?.text || "").trim();
          if (!text) {
            notify?.("未识别到清晰语音，请靠近麦克风重试");
          } else {
            applyTextareaValue(joinVoiceText(baseText, text));
          }
        } catch (err) {
          notify?.(`Whisper 转写失败：${err?.message || err}`);
        } finally {
          finishSession();
        }
      };

      renderStatus();
      onStateChange?.(true);
      recorder.start(250);
      textarea.focus?.();
      return true;
    } catch (err) {
      finishSession();
      const msg = formatVoiceError(err?.name || err?.message, {
        isSecureContext: isSecure,
        httpsOrigin: resolveHttpsOrigin(),
      });
      notify?.(msg || `无法启动麦克风：${err?.message || err}`);
      return false;
    }
  }

  function resolveHttpsOrigin() {
    return normalizeHttpsOrigin(typeof getHttpsOrigin === "function" ? getHttpsOrigin() : httpsOrigin);
  }

  function startSpeechRecognition() {
    const SpeechRecognitionCtor = detectSpeechRecognitionConstructor(win);
    const isSecure = win?.isSecureContext !== false;
    const configuredHttpsOrigin = resolveHttpsOrigin();
    if (!SpeechRecognitionCtor) {
      notify?.(
        isSecure
          ? "当前浏览器不支持语音输入，建议使用 Chrome / Safari 或 iOS App 版 Whisper 语音输入"
          : configuredHttpsOrigin
            ? formatVoiceError("not-allowed", { isSecureContext: false, httpsOrigin: configuredHttpsOrigin })
            : "非 HTTPS 页面下浏览器禁止麦克风访问，请改用 HTTPS 入口或 iOS App 版 Whisper 语音输入"
      );
      return false;
    }
    if (!isSecure) {
      notify?.("非 HTTPS 页面下浏览器可能拦截麦克风权限，若无法识别请改用 HTTPS 入口或 iOS App 版");
    }

    const instance = new SpeechRecognitionCtor();
    instance.continuous = true;
    instance.interimResults = true;
    instance.lang = resolveVoiceLang(localeId, nav);

    baseText = String(textarea.value || "");
    committedText = "";
    interimText = "";
    cancelRequested = false;
    activeMode = "speech";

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
      const msg = formatVoiceError(event?.error, {
        isSecureContext: isSecure,
        httpsOrigin: resolveHttpsOrigin(),
      });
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

  function start() {
    if (listening || transcribing) return true;
    if (activeVoiceController && activeVoiceController !== controller) {
      activeVoiceController.stop({ silent: true });
    }
    if (win && win.isSecureContext === false && typeof onInsecureContext === "function") {
      Promise.resolve(
        onInsecureContext({
          textarea,
          localeId,
          httpsOrigin: resolveHttpsOrigin(),
        })
      ).catch((err) => {
        const msg = formatVoiceError(err?.name || "", {
          isSecureContext: false,
          httpsOrigin: resolveHttpsOrigin(),
        });
        if (msg) notify?.(msg);
      });
      return false;
    }
    if (typeof transcribeAudio === "function" && detectMediaRecorderSupport(win, nav)) {
      startWhisperRecording();
      return true;
    }
    return startSpeechRecognition();
  }

  function stop({ silent = false } = {}) {
    if (!listening) return;
    if (activeMode === "whisper" && mediaRecorder) {
      cancelRequested = Boolean(silent);
      try {
        if (mediaRecorder.state !== "inactive") mediaRecorder.stop();
        else finishSession();
      } catch (err) {
        finishSession();
        if (!silent) notify?.(`停止录音失败：${err?.message || err}`);
      }
      return;
    }
    if (!recognition) return;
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
    if (!listening && !transcribing) return;
    cancelRequested = true;
    if (activeMode === "whisper") {
      const rec = mediaRecorder;
      applyTextareaValue(baseText);
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          finishSession();
        }
      } else {
        finishSession();
      }
      return;
    }
    const active = recognition;
    applyTextareaValue(baseText);
    finishSession();
    try {
      active?.abort ? active.abort() : active?.stop?.();
    } catch {}
  }

  button.addEventListener("click", () => {
    if (transcribing) return;
    if (listening) stop();
    else start();
  });

  const controller = {
    isListening: () => listening,
    isTranscribing: () => transcribing,
    start,
    stop,
    cancel,
    update: renderStatus,
  };

  renderStatus();
  return controller;
}
