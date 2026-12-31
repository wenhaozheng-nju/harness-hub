import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  analyzeAndPrepareSpeechWav,
  buildVoiceHotwordContext,
  buildWhisperPrompt,
  cleanWhisperTranscript,
  clearVoiceProbeCache,
  discoverWhisperModel,
  discoverWhisperVadModel,
  extractWhisperJsonTranscript,
  mapVoiceLocaleToWhisperLang,
  probeVoiceRuntime,
  resolveVoiceRuntime,
  transcribeVoiceAudio,
} from "../server/lib/voice-transcribe.mjs";

function writeSyntheticWav(filePath, samplesInt16, sampleRate = 16000) {
  const dataBytes = samplesInt16.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samplesInt16.length; i += 1) {
    buf.writeInt16LE(samplesInt16[i], 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

test("voice-transcribe locale mapping, domain prompts, and hallucination filtering", () => {
  assert.equal(mapVoiceLocaleToWhisperLang("auto"), "auto");
  assert.equal(mapVoiceLocaleToWhisperLang("zh-CN"), "zh");
  assert.equal(mapVoiceLocaleToWhisperLang("en-US"), "en");
  assert.equal(mapVoiceLocaleToWhisperLang("zh-HK"), "yue");

  assert.match(buildWhisperPrompt("auto"), /Harness Hub/);
  assert.match(buildWhisperPrompt("en-US"), /Developer voice prompt/);
  assert.match(buildWhisperPrompt("auto", "", { preferredLang: "en-US" }), /Developer voice prompt/);
  assert.match(buildWhisperPrompt("zh-CN", "补充上下文"), /补充上下文/);

  assert.equal(cleanWhisperTranscript("  [BLANK_AUDIO]  "), "");
  assert.equal(cleanWhisperTranscript("谢谢观看"), "");
  assert.equal(cleanWhisperTranscript("Thank you."), "");
  assert.equal(cleanWhisperTranscript("Thank you!"), "");
  assert.equal(cleanWhisperTranscript("Thank you very much."), "");
  assert.equal(cleanWhisperTranscript("Thanks."), "");
  assert.equal(cleanWhisperTranscript("Bye-bye."), "");
  assert.equal(cleanWhisperTranscript("。"), "");
  assert.equal(cleanWhisperTranscript("请不吝点赞订阅转发打赏支持明镜与点点栏目"), "");
  assert.equal(
    cleanWhisperTranscript("帮我重启一下 Bridge 服务。 Thank you."),
    "帮我重启一下 Bridge 服务。"
  );
  assert.equal(
    cleanWhisperTranscript("语音输入还经常出现 thank you 啥的,简直 bug 太多。"),
    "语音输入还经常出现 thank you 啥的，简直 bug 太多。"
  );
  assert.equal(
    cleanWhisperTranscript("嗯，Harness Hub 的语音功能实在太垃圾了，准确率太差了，能不能修复\uFFFD,"),
    "嗯，Harness Hub 的语音功能实在太垃圾了，准确率太差了，能不能修复"
  );
  assert.equal(
    cleanWhisperTranscript("检查一下 Open claw 和 Co-Pilots A、P、I 为什么报 429 超时"),
    "检查一下 OpenClaw 和 Copilot API 为什么报 429 超时"
  );
  assert.equal(
    cleanWhisperTranscript("  [音乐] 帮我排查 Harness Hub 的 Codex 报错 \n (笑声)  "),
    "帮我排查 Harness Hub 的 Codex 报错"
  );

  // Segment-level JSON extraction strips trailing/low-confidence "Thank you." while keeping real speech
  const jsonPayload = {
    segments: [
      { text: "帮我看一下 Codex 的最新 diff。", no_speech_prob: 0.02, avg_logprob: -0.11 },
      { text: "Thank you.", no_speech_prob: 0.45, avg_logprob: -0.68 },
    ],
  };
  assert.equal(extractWhisperJsonTranscript(jsonPayload, { locale: "auto" }), "帮我看一下 Codex 的最新 diff。");
});

test("discoverWhisperModel ranks q8_0 above q5_0 and excludes Silero VAD models", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-models-"));
  try {
    const modelsDir = path.join(tmpHome, ".local", "share", "harness-hub", "models");
    fs.mkdirSync(modelsDir, { recursive: true });
    const q5 = path.join(modelsDir, "ggml-large-v3-turbo-q5_0.bin");
    const q8 = path.join(modelsDir, "ggml-large-v3-turbo-q8_0.bin");
    const vad = path.join(modelsDir, "ggml-silero-v6.2.0.bin");
    fs.writeFileSync(q5, Buffer.alloc(1024 * 1024 + 128, 1));
    fs.writeFileSync(q8, Buffer.alloc(1024 * 1024 + 64, 1));
    fs.writeFileSync(vad, Buffer.alloc(2 * 1024 * 1024, 1));

    const env = { HOME: tmpHome, HARNESS_HUB_WHISPER_MODEL: "", HARNESS_HUB_WHISPER_VAD_MODEL: "" };
    assert.equal(discoverWhisperModel(env), q8);
    assert.equal(discoverWhisperVadModel(env), vad);

    fs.unlinkSync(q5);
    fs.unlinkSync(q8);
    assert.equal(discoverWhisperModel(env), "", "VAD model must never be selected as Whisper ASR model");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("analyzeAndPrepareSpeechWav rejects silence/tap noise and normalizes quiet speech", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-vad-"));
  try {
    const sr = 16000;
    // 1. 2.0s room floor + sharp 25ms button tap spikes at start and end -> must reject
    const tapSamples = new Int16Array(sr * 2);
    for (let i = 0; i < tapSamples.length; i += 1) {
      let v = Math.round(Math.sin(i * 0.13) * 28);
      if (i >= 400 && i < 800) v += Math.round(4500 * Math.sin(i * 0.3));
      if (i >= 31000 && i < 31400) v += Math.round(4200 * Math.sin(i * 0.27));
      tapSamples[i] = Math.max(-32767, Math.min(32767, v));
    }
    const tapWav = path.join(tmpDir, "tap.wav");
    writeSyntheticWav(tapWav, tapSamples, sr);
    const tapRes = analyzeAndPrepareSpeechWav(tapWav);
    assert.equal(tapRes.validWav, true);
    assert.equal(tapRes.hasSpeech, false);

    // 2. Quiet voiced speech (-28 dBFS, amplitude ~1300) for 0.8s surrounded by 1s silence -> must accept & boost
    const speechSamples = new Int16Array(sr * 3);
    for (let i = 0; i < speechSamples.length; i += 1) {
      if (i >= sr && i < Math.floor(sr * 1.8)) {
        speechSamples[i] = Math.round(1300 * Math.sin((2 * Math.PI * 220 * i) / sr));
      } else {
        speechSamples[i] = Math.round(20 * Math.sin(i * 0.07));
      }
    }
    const quietWav = path.join(tmpDir, "quiet.wav");
    writeSyntheticWav(quietWav, speechSamples, sr);
    const speechRes = analyzeAndPrepareSpeechWav(quietWav);
    assert.equal(speechRes.validWav, true);
    assert.equal(speechRes.hasSpeech, true);
    assert.ok(speechRes.gainDb > 10, `expected >10dB boost for quiet speech, got ${speechRes.gainDb}`);
    assert.ok(speechRes.durationSec < 2.2, "excess leading/trailing silence trimmed cleanly");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("transcribeVoiceAudio validates input, invokes ffmpeg + whisper-cli with VAD, and cleans temp files", async () => {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-unit-"));
  try {
    const fakeModel = path.join(fakeDir, "ggml-large-v3-turbo-q8_0.bin");
    const fakeVad = path.join(fakeDir, "ggml-silero-v6.2.0.bin");
    const fakeWhisper = path.join(fakeDir, "whisper-cli");
    const fakeFfmpeg = path.join(fakeDir, "ffmpeg");
    fs.writeFileSync(fakeModel, Buffer.alloc(16, 1));
    fs.writeFileSync(fakeVad, Buffer.alloc(16, 1));
    fs.writeFileSync(fakeWhisper, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeFfmpeg, "#!/bin/sh\n", { mode: 0o755 });

    const env = {
      ...process.env,
      HARNESS_HUB_WHISPER_BIN: fakeWhisper,
      HARNESS_HUB_WHISPER_MODEL: fakeModel,
      HARNESS_HUB_WHISPER_VAD_MODEL: fakeVad,
      HARNESS_HUB_FFMPEG_BIN: fakeFfmpeg,
    };

    const calls = [];
    const execRunner = async (bin, args) => {
      calls.push({ bin, args });
      if (bin === fakeFfmpeg) {
        const outWav = args[args.length - 1];
        fs.writeFileSync(outWav, Buffer.alloc(512, 0));
      } else if (bin === fakeWhisper) {
        const ofIdx = args.indexOf("-of");
        const prefix = args[ofIdx + 1];
        fs.writeFileSync(`${prefix}.txt`, "帮我在 Harness Hub 中查看 Codex 日志\n");
      }
      return { stdout: "", stderr: "" };
    };

    const res = await transcribeVoiceAudio(
      {
        audioBase64: Buffer.from("mock-m4a-bytes").toString("base64"),
        mimeType: "audio/mp4",
        locale: "zh-CN",
      },
      { env, execRunner }
    );

    assert.equal(res.ok, true);
    assert.equal(res.engine, "whisper-cli");
    assert.equal(res.model, "ggml-large-v3-turbo-q8_0.bin");
    assert.equal(res.language, "zh");
    assert.equal(res.text, "帮我在 Harness Hub 中查看 Codex 日志");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].bin, fakeFfmpeg);
    assert.equal(calls[1].bin, fakeWhisper);
    assert.ok(calls[1].args.includes("-sns"));
    assert.ok(calls[1].args.includes("--vad"));
    assert.ok(calls[1].args.includes(fakeVad));
    assert.ok(calls[1].args.includes("-otxt"));

    await assert.rejects(
      () => transcribeVoiceAudio({ audioBase64: "" }, { env, execRunner }),
      (err) => err.statusCode === 400
    );
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("remote ASR runtime probing, hotword context, inference, and automatic local fallback", async () => {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-remote-"));
  try {
    clearVoiceProbeCache();
    const fakeModel = path.join(fakeDir, "ggml-large-v3-turbo-q8_0.bin");
    const fakeVad = path.join(fakeDir, "ggml-silero-v6.2.0.bin");
    const fakeWhisper = path.join(fakeDir, "whisper-cli");
    const fakeFfmpeg = path.join(fakeDir, "ffmpeg");
    fs.writeFileSync(fakeModel, Buffer.alloc(16, 1));
    fs.writeFileSync(fakeVad, Buffer.alloc(16, 1));
    fs.writeFileSync(fakeWhisper, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeFfmpeg, "#!/bin/sh\n", { mode: 0o755 });

    const env = {
      ...process.env,
      HARNESS_HUB_VOICE_SERVER_URL: "http://10.0.0.5:18795/, http://asr.local:18795",
      HARNESS_HUB_VOICE_HOTWORDS: "Dockerfile, Kubernetes",
      HARNESS_HUB_WHISPER_BIN: fakeWhisper,
      HARNESS_HUB_WHISPER_MODEL: fakeModel,
      HARNESS_HUB_WHISPER_VAD_MODEL: fakeVad,
      HARNESS_HUB_FFMPEG_BIN: fakeFfmpeg,
    };

    const rt = resolveVoiceRuntime(env);
    assert.equal(rt.available, true);
    assert.equal(rt.backend, "remote-asr");
    assert.deepEqual(rt.remoteServerUrls, ["http://10.0.0.5:18795", "http://asr.local:18795"]);
    assert.equal(rt.hasLocalFallback, true);

    const ctx = buildVoiceHotwordContext("自定义热词", env);
    assert.match(ctx, /Harness Hub/);
    assert.match(ctx, /Dockerfile/);
    assert.match(ctx, /自定义热词/);

    // 1. Healthy remote GPU ASR (primary URL fails health, secondary succeeds)
    const seenCalls = [];
    const healthyFetch = async (url, init = {}) => {
      seenCalls.push({ url, method: init.method || "GET" });
      if (url === "http://10.0.0.5:18795/health") {
        throw new Error("connect ETIMEDOUT");
      }
      if (url === "http://asr.local:18795/health") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            engine: "qwen3-asr",
            model: "Qwen/Qwen3-ASR-1.7B",
            device: "AMD Radeon RX 7900 XT",
          }),
        };
      }
      if (url === "http://asr.local:18795/inference") {
        assert.equal(init.method, "POST");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            engine: "qwen3-asr",
            model: "Qwen/Qwen3-ASR-1.7B",
            device: "AMD Radeon RX 7900 XT",
            text: "排查 Open Claw 和 Dockerfile 的问题",
            segments: [{ text: "排查 Open Claw 和 Dockerfile 的问题", no_speech_prob: 0.0 }],
          }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const probedOk = await probeVoiceRuntime({ env, fetchImpl: healthyFetch });
    assert.equal(probedOk.available, true);
    assert.equal(probedOk.backend, "qwen3-asr");
    assert.equal(probedOk.modelName, "Qwen/Qwen3-ASR-1.7B");
    assert.equal(probedOk.device, "AMD Radeon RX 7900 XT");
    assert.equal(probedOk.remoteHealthy, true);
    assert.equal(probedOk.fallbackActive, false);

    const execCalls = [];
    const execRunner = async (bin, args) => {
      execCalls.push({ bin, args });
      if (bin === fakeFfmpeg) {
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(512, 0));
      } else if (bin === fakeWhisper) {
        const prefix = args[args.indexOf("-of") + 1];
        fs.writeFileSync(`${prefix}.txt`, "本地回退转写成功\n");
      }
      return { stdout: "", stderr: "" };
    };

    const remoteRes = await transcribeVoiceAudio(
      { audioBase64: Buffer.from("mock-wav").toString("base64"), mimeType: "audio/wav", locale: "zh-CN" },
      { env, execRunner, fetchImpl: healthyFetch }
    );
    assert.equal(remoteRes.ok, true);
    assert.equal(remoteRes.remote, true);
    assert.equal(remoteRes.engine, "qwen3-asr");
    assert.equal(remoteRes.model, "Qwen/Qwen3-ASR-1.7B");
    assert.equal(remoteRes.device, "AMD Radeon RX 7900 XT");
    assert.equal(remoteRes.text, "排查 OpenClaw 和 Dockerfile 的问题");
    assert.equal(execCalls.filter((c) => c.bin === fakeWhisper).length, 0);

    // 2. Remote unreachable -> probe reports fallbackActive, transcribe seamlessly falls back to local whisper-cli
    const offlineFetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const probedFallback = await probeVoiceRuntime({ env, fetchImpl: offlineFetch });
    assert.equal(probedFallback.available, true);
    assert.equal(probedFallback.backend, "whisper-cli");
    assert.equal(probedFallback.modelName, "ggml-large-v3-turbo-q8_0.bin");
    assert.equal(probedFallback.remoteHealthy, false);
    assert.equal(probedFallback.fallbackActive, true);

    const fallbackRes = await transcribeVoiceAudio(
      { audioBase64: Buffer.from("mock-wav").toString("base64"), mimeType: "audio/wav", locale: "zh-CN" },
      { env, execRunner, fetchImpl: offlineFetch }
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.engine, "whisper-cli");
    assert.equal(fallbackRes.model, "ggml-large-v3-turbo-q8_0.bin");
    assert.equal(fallbackRes.fallbackFrom, "remote-asr");
    assert.equal(fallbackRes.text, "本地回退转写成功");
    assert.equal(execCalls.filter((c) => c.bin === fakeWhisper).length, 1);

    // 3. Remote /health succeeds, then /inference returns HTTP 502 -> falls back cleanly to local whisper-cli
    const flakyFetch = async (url) => {
      if (url.endsWith("/health")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, engine: "qwen3-asr", model: "Qwen/Qwen3-ASR-1.7B" }) };
      }
      return { ok: false, status: 502, text: async () => "GPU busy" };
    };
    const flakyRes = await transcribeVoiceAudio(
      { audioBase64: Buffer.from("mock-wav").toString("base64"), mimeType: "audio/wav", locale: "zh-CN" },
      { env, execRunner, fetchImpl: flakyFetch }
    );
    assert.equal(flakyRes.ok, true);
    assert.equal(flakyRes.engine, "whisper-cli");
    assert.equal(flakyRes.fallbackFrom, "remote-asr");
    assert.match(flakyRes.fallbackReason || "", /502/);
  } finally {
    clearVoiceProbeCache();
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("transcribeVoiceAudio survives broken ffmpeg dylib via afconvert, WAV passthrough, and remote raw audio passthrough", async () => {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-ffmpeg-fallback-"));
  try {
    clearVoiceProbeCache();
    const fakeModel = path.join(fakeDir, "ggml-large-v3-turbo-q8_0.bin");
    const fakeWhisper = path.join(fakeDir, "whisper-cli");
    const fakeFfmpeg = path.join(fakeDir, "ffmpeg");
    const fakeAfconvert = path.join(fakeDir, "afconvert");
    fs.writeFileSync(fakeModel, Buffer.alloc(16, 1));
    fs.writeFileSync(fakeWhisper, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeFfmpeg, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeAfconvert, "#!/bin/sh\n", { mode: 0o755 });

    const dyldErr = new Error("dyld: Library not loaded: /opt/homebrew/opt/x265/lib/libx265.217.dylib");

    // 1. M4A input with broken ffmpeg -> falls back cleanly to afconvert + local whisper-cli
    const m4aCalls = [];
    const afconvertExec = async (bin, args) => {
      m4aCalls.push(bin);
      if (bin === fakeFfmpeg) throw dyldErr;
      if (bin === fakeAfconvert) {
        const outWav = args[args.length - 1];
        fs.writeFileSync(outWav, Buffer.alloc(512, 0));
      } else if (bin === fakeWhisper) {
        const prefix = args[args.indexOf("-of") + 1];
        fs.writeFileSync(`${prefix}.txt`, "afconvert 兜底转写成功\n");
      }
      return { stdout: "", stderr: "" };
    };
    const m4aRes = await transcribeVoiceAudio(
      { audioBase64: Buffer.from("mock-m4a").toString("base64"), mimeType: "audio/mp4", locale: "zh-CN" },
      {
        env: {
          ...process.env,
          HARNESS_HUB_VOICE_SERVER_URL: "",
          HARNESS_HUB_WHISPER_SERVER_URL: "",
          HARNESS_HUB_WHISPER_BIN: fakeWhisper,
          HARNESS_HUB_WHISPER_MODEL: fakeModel,
          HARNESS_HUB_FFMPEG_BIN: fakeFfmpeg,
          HARNESS_HUB_AFCONVERT_BIN: fakeAfconvert,
        },
        execRunner: afconvertExec,
      }
    );
    assert.equal(m4aRes.ok, true);
    assert.equal(m4aRes.text, "afconvert 兜底转写成功");
    assert.deepEqual(m4aCalls, [fakeFfmpeg, fakeAfconvert, fakeWhisper]);

    // 2. Valid 16kHz PCM WAV with broken ffmpeg and unavailable afconvert -> passes WAV directly to whisper-cli
    const wavPath = path.join(fakeDir, "voiced.wav");
    const sr = 16000;
    const samples = new Int16Array(Math.floor(sr * 1.6));
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] =
        i >= Math.floor(sr * 0.4) && i < Math.floor(sr * 1.2)
          ? Math.round(9000 * Math.sin((2 * Math.PI * 240 * i) / sr))
          : Math.round(20 * Math.sin(i * 0.07));
    }
    writeSyntheticWav(wavPath, samples, sr);
    const wavRes = await transcribeVoiceAudio(
      { audioBase64: fs.readFileSync(wavPath).toString("base64"), mimeType: "audio/wav", locale: "zh-CN" },
      {
        env: {
          ...process.env,
          HARNESS_HUB_VOICE_SERVER_URL: "",
          HARNESS_HUB_WHISPER_SERVER_URL: "",
          HARNESS_HUB_WHISPER_BIN: fakeWhisper,
          HARNESS_HUB_WHISPER_MODEL: fakeModel,
          HARNESS_HUB_FFMPEG_BIN: fakeFfmpeg,
          HARNESS_HUB_AFCONVERT_BIN: fakeAfconvert,
        },
        execRunner: async (bin, args) => {
          if (bin === fakeFfmpeg || bin === fakeAfconvert) throw dyldErr;
          const prefix = args[args.indexOf("-of") + 1];
          fs.writeFileSync(`${prefix}.txt`, "WAV 直通转写成功\n");
          return { stdout: "", stderr: "" };
        },
      }
    );
    assert.equal(wavRes.ok, true);
    assert.equal(wavRes.text, "WAV 直通转写成功");

    // 3. WebM input with both ffmpeg and afconvert failing -> passes raw audio/webm directly to remote GPU ASR
    let uploadedFile = null;
    const remoteRes = await transcribeVoiceAudio(
      { audioBase64: Buffer.from("mock-webm-opus-bytes").toString("base64"), mimeType: "audio/webm", locale: "auto" },
      {
        env: {
          ...process.env,
          HARNESS_HUB_VOICE_SERVER_URL: "http://10.0.0.5:18795",
          HARNESS_HUB_WHISPER_BIN: fakeWhisper,
          HARNESS_HUB_WHISPER_MODEL: fakeModel,
          HARNESS_HUB_FFMPEG_BIN: fakeFfmpeg,
          HARNESS_HUB_AFCONVERT_BIN: fakeAfconvert,
        },
        execRunner: async (bin) => {
          if (bin === fakeFfmpeg || bin === fakeAfconvert) throw dyldErr;
          throw new Error("should not invoke local whisper-cli when remote succeeds");
        },
        fetchImpl: async (url, init = {}) => {
          if (url.endsWith("/health")) {
            return { ok: true, status: 200, json: async () => ({ ok: true, engine: "qwen3-asr", model: "Qwen/Qwen3-ASR-1.7B" }) };
          }
          uploadedFile = init.body.get("file");
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, engine: "qwen3-asr", model: "Qwen/Qwen3-ASR-1.7B", text: "WebM 远程直通成功" }),
          };
        },
      }
    );
    assert.equal(remoteRes.ok, true);
    assert.equal(remoteRes.remote, true);
    assert.equal(remoteRes.text, "WebM 远程直通成功");
    assert.equal(uploadedFile?.name, "audio.webm");
    assert.equal(uploadedFile?.type, "audio/webm");
  } finally {
    clearVoiceProbeCache();
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("real local Whisper Large v3 Turbo end-to-end accuracy and anti-hallucination on macOS", async (t) => {
  const runtime = resolveVoiceRuntime();
  if (!runtime.available || runtime.backend !== "whisper-cli" || !runtime.ffmpegBin || process.platform !== "darwin") {
    t.skip("Local whisper-cli + model + ffmpeg not available in this environment");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-real-"));
  try {
    // 1. Ambient low-level room noise must NOT hallucinate "Thank you."
    const silenceWav = path.join(tmpDir, "ambient.wav");
    const ambient = new Int16Array(16000 * 2);
    for (let i = 0; i < ambient.length; i += 1) {
      ambient[i] = Math.round(18 * Math.sin(i * 0.19));
    }
    writeSyntheticWav(silenceWav, ambient, 16000);
    const silenceRes = await transcribeVoiceAudio({
      audioBase64: fs.readFileSync(silenceWav).toString("base64"),
      mimeType: "audio/wav",
      locale: "auto",
    });
    assert.equal(silenceRes.ok, true);
    assert.equal(silenceRes.text, "", "Ambient silence must never hallucinate Thank you or stray punctuation");

    // 2. Real mixed Mandarin + English developer speech with quiet gain & trailing silence
    const aiffPath = path.join(tmpDir, "speech.aiff");
    const wavPath = path.join(tmpDir, "speech.wav");
    execFileSync(
      "say",
      ["-v", "Tingting", "-o", aiffPath, "嗯，帮我看一下 Harness Hub 和 Codex 的语音功能准确率，不要再出现 thank you 的 bug。"],
      { stdio: "pipe", timeout: 15_000 }
    );
    execFileSync(
      runtime.ffmpegBin,
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        aiffPath,
        "-i",
        silenceWav,
        "-filter_complex",
        "[0:a]volume=0.25[a0];[a0][1:a]concat=n=2:v=0:a=1[out]",
        "-map",
        "[out]",
        "-ar",
        "16000",
        "-ac",
        "1",
        wavPath,
      ],
      { stdio: "pipe", timeout: 15_000 }
    );
    const audioBase64 = fs.readFileSync(wavPath).toString("base64");
    const res = await transcribeVoiceAudio({
      audioBase64,
      mimeType: "audio/wav",
      locale: "auto",
      preferredLang: "zh-CN",
    });
    assert.equal(res.ok, true);
    assert.match(res.text, /Harness Hub/i);
    assert.match(res.text, /Codex/i);
    assert.match(res.text, /语音/);
    assert.match(res.text, /准确率/);
    assert.match(res.text, /thank you/i);
    assert.match(res.text, /bug/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
