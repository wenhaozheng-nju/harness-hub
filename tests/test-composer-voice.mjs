import test from "node:test";
import assert from "node:assert/strict";
import {
  detectSpeechRecognitionConstructor,
  formatVoiceError,
  joinVoiceText,
  mergeVoiceTranscript,
  mountComposerVoice,
  resolveVoiceLang,
} from "../web/composer-voice.js";

function createFakeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    value: "",
    hidden: false,
    title: "",
    className: "",
    textContent: "",
    children: [],
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.get(name);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
      return true;
    },
    click() {
      this.dispatchEvent({ type: "click" });
    },
    focus() {
      this.focused = true;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
    ownerDocument: null,
  };
  return el;
}

function createFakeDoc() {
  const doc = {
    createElement(tag) {
      const node = createFakeElement(tag);
      node.ownerDocument = doc;
      return node;
    },
  };
  return doc;
}

test("voice transcript joining handles CJK, ASCII, punctuation and newlines cleanly", () => {
  assert.equal(joinVoiceText("", "帮我排查构建"), "帮我排查构建");
  assert.equal(joinVoiceText("请帮我", "检查日志"), "请帮我检查日志");
  assert.equal(joinVoiceText("Check", "logs"), "Check logs");
  assert.equal(joinVoiceText("查看", "README.md"), "查看 README.md");
  assert.equal(joinVoiceText("Check logs", "，马上修复"), "Check logs，马上修复");
  assert.equal(joinVoiceText("第一行\n", "第二行"), "第一行\n第二行");
  assert.equal(mergeVoiceTranscript("请帮我", "排查构建", "并跑测试"), "请帮我排查构建并跑测试");
});

test("voice locale resolution and error messages match browser context", () => {
  assert.equal(resolveVoiceLang("auto", { language: "zh-CN" }), "zh-CN");
  assert.equal(resolveVoiceLang("auto", { language: "zh-HK" }), "zh-HK");
  assert.equal(resolveVoiceLang("auto", { language: "en-GB" }), "en-US");
  assert.equal(resolveVoiceLang("en-US", { language: "zh-CN" }), "en-US");

  assert.match(formatVoiceError("not-allowed", { isSecureContext: false }), /HTTPS|iOS App/);
  assert.match(formatVoiceError("not-allowed", { isSecureContext: true }), /麦克风|权限/);
  assert.equal(formatVoiceError("aborted", { isSecureContext: true }), "");
  assert.equal(detectSpeechRecognitionConstructor({}), null);
});

test("mountComposerVoice streams partial/final results, supports cancel/done and single-active exclusion", () => {
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      instances.push(this);
    }
    start() {
      this.started = true;
    }
    stop() {
      this.stopped = true;
      this.onend?.();
    }
    abort() {
      this.aborted = true;
      this.onend?.();
    }
  }

  const storage = new Map();
  const fakeWin = {
    webkitSpeechRecognition: FakeSpeechRecognition,
    isSecureContext: true,
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
  };
  const doc = createFakeDoc();
  const btn1 = doc.createElement("button");
  const status1 = doc.createElement("div");
  const ta1 = doc.createElement("textarea");
  ta1.value = "请帮我";
  let inputEvents = 0;
  ta1.addEventListener("input", () => {
    inputEvents += 1;
  });
  const toasts = [];

  const ctrl1 = mountComposerVoice({
    button: btn1,
    statusEl: status1,
    textarea: ta1,
    notify: (m) => toasts.push(m),
    win: fakeWin,
    nav: { language: "zh-CN" },
  });

  // Start dictation
  btn1.click();
  assert.equal(ctrl1.isListening(), true);
  assert.equal(btn1.classList.contains("is-listening"), true);
  assert.equal(btn1.getAttribute("aria-pressed"), "true");
  assert.equal(status1.hidden, false);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].lang, "zh-CN");

  // Stream partial + final results
  instances[0].onresult({
    results: [
      { isFinal: true, 0: { transcript: "检查测试" } },
      { isFinal: false, 0: { transcript: "并打包" } },
    ],
  });
  assert.equal(ta1.value, "请帮我检查测试并打包");
  assert.ok(inputEvents >= 1);

  // Cancel restores original draft
  ctrl1.cancel();
  assert.equal(ctrl1.isListening(), false);
  assert.equal(ta1.value, "请帮我");
  assert.equal(status1.hidden, true);

  // Start again and test mutual exclusion with second composer
  const btn2 = doc.createElement("button");
  const status2 = doc.createElement("div");
  const ta2 = doc.createElement("textarea");
  const ctrl2 = mountComposerVoice({
    button: btn2,
    statusEl: status2,
    textarea: ta2,
    notify: (m) => toasts.push(m),
    win: fakeWin,
    nav: { language: "en-US" },
  });

  btn1.click();
  instances[1].onresult({
    results: [{ isFinal: true, 0: { transcript: "打包 IPA" } }],
  });
  assert.equal(ta1.value, "请帮我打包 IPA");

  btn2.click();
  assert.equal(ctrl1.isListening(), false, "Starting composer 2 must stop composer 1");
  assert.equal(ctrl2.isListening(), true);
  assert.equal(ta1.value, "请帮我打包 IPA", "Stopping composer 1 preserves committed dictation");

  instances[2].onresult({
    results: [{ isFinal: true, 0: { transcript: "Hello world" } }],
  });
  ctrl2.stop();
  assert.equal(ctrl2.isListening(), false);
  assert.equal(ta2.value, "Hello world");
  assert.equal(toasts.length, 0);
});

test("mountComposerVoice notifies gracefully when browser lacks SpeechRecognition", () => {
  const doc = createFakeDoc();
  const btn = doc.createElement("button");
  const status = doc.createElement("div");
  const ta = doc.createElement("textarea");
  const toasts = [];
  const ctrl = mountComposerVoice({
    button: btn,
    statusEl: status,
    textarea: ta,
    notify: (m) => toasts.push(m),
    win: { isSecureContext: false },
  });
  btn.click();
  assert.equal(ctrl.isListening(), false);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /HTTPS|iOS App/);
});

test("mountComposerVoice Whisper MediaRecorder mode requests voice audio constraints and forwards preferredLang", async () => {
  let capturedConstraints = null;
  let capturedRecorderOpts = null;
  let capturedPayload = null;

  class FakeFileReader {
    readAsDataURL() {
      this.result = "data:audio/webm;base64,UklGRg==";
      this.onload?.();
    }
  }
  const prevFileReader = globalThis.FileReader;
  globalThis.FileReader = FakeFileReader;

  try {
    class FakeMediaRecorder {
      static isTypeSupported(mime) {
        return mime === "audio/webm;codecs=opus";
      }
      constructor(stream, opts) {
        this.stream = stream;
        this.mimeType = opts?.mimeType || "audio/webm";
        this.state = "inactive";
        capturedRecorderOpts = opts;
      }
      start() {
        this.state = "recording";
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }) });
      }
      stop() {
        this.state = "inactive";
        return this.onstop?.();
      }
    }

    const doc = createFakeDoc();
    const btn = doc.createElement("button");
    const status = doc.createElement("div");
    const ta = doc.createElement("textarea");
    ta.value = "先看一下";
    let stoppedTracks = 0;

    const ctrl = mountComposerVoice({
      button: btn,
      statusEl: status,
      textarea: ta,
      transcribeAudio: async (payload) => {
        capturedPayload = payload;
        return { ok: true, text: "语音功能的修复结果" };
      },
      win: {
        isSecureContext: true,
        MediaRecorder: FakeMediaRecorder,
        localStorage: { getItem: () => null, setItem: () => {} },
      },
      nav: {
        language: "zh-CN",
        mediaDevices: {
          async getUserMedia(constraints) {
            capturedConstraints = constraints;
            return {
              getTracks: () => [{ stop: () => { stoppedTracks += 1; } }],
            };
          },
        },
      },
    });

    btn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.isListening(), true);
    assert.equal(capturedConstraints?.audio?.noiseSuppression, true);
    assert.equal(capturedConstraints?.audio?.autoGainControl, true);
    assert.equal(capturedRecorderOpts?.audioBitsPerSecond, 64000);

    ctrl.stop();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.isListening(), false);
    assert.equal(stoppedTracks, 1);
    assert.equal(capturedPayload?.preferredLang, "zh-CN");
    assert.equal(capturedPayload?.locale, "auto");
    assert.equal(ta.value, "先看一下语音功能的修复结果");
  } finally {
    globalThis.FileReader = prevFileReader;
  }
});
