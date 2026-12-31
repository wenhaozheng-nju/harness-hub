import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

export const MAX_VOICE_REQUEST_BYTES = 16 * 1024 * 1024;
export const MAX_VOICE_AUDIO_BYTES = 12 * 1024 * 1024;

const MAX_CONCURRENT_TRANSCRIPTIONS = 2;
let activeTranscriptions = 0;

const AUDIO_EXT_BY_MIME = new Map([
  ["audio/mp4", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/aac", "aac"],
  ["audio/wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/flac", "flac"],
  ["audio/x-caf", "caf"],
  ["audio/caf", "caf"],
]);

const DEFAULT_PROMPT_ZH =
  "嗯，帮我在 Harness Hub 里排查一下 Codex、Copilot API、Antigravity、OpenClaw、Claude 和 Gemini 的 bug，看一下最新 git diff 和报错日志，测试语音输入功能的准确率，然后把 iOS 的 IPA 同步到 iCloud 和 NAS Bridge 服务。";

const DEFAULT_PROMPT_EN =
  "Developer voice prompt: Please check the latest git diff, Copilot API logs, Codex, Antigravity, OpenClaw, Claude, Gemini, Whisper, iOS IPA, iCloud, and NAS Bridge in Harness Hub.";

const DEFAULT_PROMPT_YUE =
  "唔該幫我喺 Harness Hub 入面檢查一下 Codex、Copilot API、Antigravity、OpenClaw、Claude 同 Gemini 嘅 bug，睇下最新 git diff 同日誌，再將 iOS 嘅 IPA 同步去 iCloud 同 NAS Bridge。";

const DEFAULT_REMOTE_HOTWORDS =
  "Harness Hub, Codex, Copilot API, Antigravity, OpenClaw, Claude, Gemini, Whisper, Qwen, git diff, PR, CI, Playwright, SSE, nginx, iOS, IPA, iCloud, NAS Bridge, Windows, Mac";

const REMOTE_HEALTH_TTL_OK_MS = 10_000;
const REMOTE_HEALTH_TTL_FAIL_MS = 15_000;
const REMOTE_HEALTH_TIMEOUT_MS = 2_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 35_000;

const remoteHealthCache = new Map();

const WATERMARK_HALLUCINATION_GLOBAL_RE =
  /(?:请不吝点赞订阅转发打赏支持明镜与点点栏目|請不吝點贊訂閱轉發打賞支持明鏡與點點欄目|优优独播剧场[—\-–\s]*YoYo Television Series Exclusive|字幕由\s*Amara\.org[^\n。！？.!?]*|Subtitles by the Amara\.org community\.?|Thank you for watching[.!]*|Thanks for watching[.!]*|MBC\s*뉴스[^\n.!?]*|ご視聴ありがとうございました。?)/gi;

const SILENCE_HALLUCINATION_RE =
  /^(?:谢谢观看|謝謝觀看|感谢观看|感謝觀看|感谢收看|感謝收看|谢谢收看|謝謝收看|谢谢大家|謝謝大家|请不吝点赞订阅转发打赏支持明镜与点点栏目|請不吝點贊訂閱轉發打賞支持明鏡與點點欄目|字幕由\s*Amara\.org.*|Subtitles by .*|Thank you for watching\.?|Thanks for watching\.?|Please subscribe\.?|MBC 뉴스 .*|ご視聴ありがとうございました。?)$/i;

const BARE_OUTRO_HALLUCINATION_RE =
  /^(?:thank\s+you(?:\s+(?:very|so)\s+much)?|thanks(?:\s+a\s+lot)?|bye(?:-?bye)?|goodbye|see\s+you(?:\s+next\s+time)?|you)[.!?。！？]*$/i;

const TRAILING_OUTRO_SUFFIX_RE =
  /(?<=[\u3400-\u9FFF。！？!?])\s*(?:thank\s+you(?:\s+(?:very|so)\s+much)?|thanks(?:\s+a\s+lot)?|谢谢观看|謝謝觀看|感谢观看|感謝觀看|感谢收看|感謝收看)[.!?。！？]*$/i;

const VAD_FILENAME_RE = /(?:^|[-_.])(silero|vad)(?:[-_.]|$)/i;

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findExecutable(candidates = []) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes(path.sep)) {
      if (isExecutable(candidate)) return candidate;
      continue;
    }
    const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      const full = path.join(dir, candidate);
      if (isExecutable(full)) return full;
    }
  }
  return "";
}

function quantizationBonus(lowerName) {
  if (lowerName.includes("q4_")) return 1;
  if (lowerName.includes("q5_0")) return 2;
  if (lowerName.includes("q5_1") || lowerName.includes("q6_")) return 3;
  if (lowerName.includes("q8_")) return 4;
  if (lowerName.includes("f16") || lowerName.includes("fp16") || !/q[2-8]_/i.test(lowerName)) return 5;
  return 0;
}

function modelQualityRank(fileName) {
  const lower = String(fileName || "").toLowerCase();
  const qBonus = quantizationBonus(lower);
  if (lower.includes("large-v3-turbo")) return 100 + qBonus;
  if (lower.includes("large-v3")) return 95 + qBonus;
  if (lower.includes("large-v2")) return 88 + qBonus;
  if (lower.includes("large")) return 82 + qBonus;
  if (lower.includes("medium")) return 70 + qBonus;
  if (lower.includes("small")) return 50 + qBonus;
  if (lower.includes("base")) return 30 + qBonus;
  if (lower.includes("tiny")) return 10 + qBonus;
  return 20;
}

function candidateModelDirs(env = process.env) {
  const home = env.HOME || os.homedir();
  return [
    path.join(home, ".local", "share", "harness-hub", "models"),
    path.join(home, ".local", "share", "tv-gemini", "models"),
    path.join(home, ".cache", "whisper"),
    "/opt/homebrew/share/whisper-cpp",
    "/usr/local/share/whisper-cpp",
  ];
}

export function discoverWhisperModel(env = process.env) {
  const explicit = String(env.HARNESS_HUB_WHISPER_MODEL || "").trim();
  if (explicit && fs.existsSync(explicit) && fs.statSync(explicit).isFile()) {
    return explicit;
  }
  const found = [];
  for (const dir of candidateModelDirs(env)) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!/^ggml-.*\.bin$/i.test(entry)) continue;
        if (VAD_FILENAME_RE.test(entry)) continue;
        const full = path.join(dir, entry);
        const st = fs.statSync(full);
        if (!st.isFile() || st.size < 1024 * 1024) continue;
        found.push({ path: full, name: entry, rank: modelQualityRank(entry), size: st.size });
      }
    } catch {
      // Ignore inaccessible candidate directory
    }
  }
  found.sort((a, b) => b.rank - a.rank || b.size - a.size);
  return found[0]?.path || "";
}

export function discoverWhisperVadModel(env = process.env) {
  const explicit = String(env.HARNESS_HUB_WHISPER_VAD_MODEL || "").trim();
  if (explicit && fs.existsSync(explicit) && fs.statSync(explicit).isFile()) {
    return explicit;
  }
  const found = [];
  for (const dir of candidateModelDirs(env)) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!/^ggml-.*(?:silero|vad).*\.bin$/i.test(entry)) continue;
        const full = path.join(dir, entry);
        const st = fs.statSync(full);
        if (!st.isFile() || st.size < 64 * 1024) continue;
        found.push({ path: full, name: entry, size: st.size });
      }
    } catch {
      // Ignore inaccessible candidate directory
    }
  }
  found.sort((a, b) => b.name.localeCompare(a.name) || b.size - a.size);
  return found[0]?.path || "";
}

export function resolveVoiceRuntime(env = process.env) {
  const rawServerUrls = String(
    env.HARNESS_HUB_VOICE_SERVER_URL || env.HARNESS_HUB_WHISPER_SERVER_URL || ""
  ).trim();
  const remoteServerUrls = Array.from(
    new Set(
      rawServerUrls
        .split(",")
        .map((item) => item.trim().replace(/\/+$/, ""))
        .filter((item) => /^https?:\/\//i.test(item))
    )
  );
  const whisperServerUrl = remoteServerUrls[0] || "";
  const remoteModelHint = String(env.HARNESS_HUB_VOICE_SERVER_MODEL || "").trim();
  const whisperBin = findExecutable([
    String(env.HARNESS_HUB_WHISPER_BIN || "").trim(),
    "/opt/homebrew/bin/whisper-cli",
    "/usr/local/bin/whisper-cli",
    "whisper-cli",
  ]);
  const modelPath = discoverWhisperModel(env);
  const vadModelPath = discoverWhisperVadModel(env);
  const vadModelName = vadModelPath ? path.basename(vadModelPath) : "";
  const ffmpegBin = findExecutable([
    String(env.HARNESS_HUB_FFMPEG_BIN || "").trim(),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "ffmpeg",
  ]);
  const afconvertBin = findExecutable([
    String(env.HARNESS_HUB_AFCONVERT_BIN || "").trim(),
    "/usr/bin/afconvert",
  ]);
  const hasLocalFallback = Boolean(whisperBin && modelPath);
  const fallbackModelName = hasLocalFallback ? path.basename(modelPath) : "";

  if (whisperServerUrl) {
    return {
      available: true,
      backend: "remote-asr",
      whisperServerUrl,
      remoteServerUrls,
      remoteModelHint,
      hasLocalFallback,
      fallbackModelName,
      whisperBin,
      modelPath,
      modelName: remoteModelHint || "remote-asr",
      vadModelPath,
      vadModelName,
      ffmpegBin,
      afconvertBin,
      reason: "",
    };
  }
  if (hasLocalFallback) {
    return {
      available: true,
      backend: "whisper-cli",
      whisperServerUrl: "",
      remoteServerUrls: [],
      remoteModelHint: "",
      hasLocalFallback: true,
      fallbackModelName,
      whisperBin,
      modelPath,
      modelName: path.basename(modelPath),
      vadModelPath,
      vadModelName,
      ffmpegBin,
      afconvertBin,
      reason: "",
    };
  }
  const missing = [];
  if (!whisperBin) missing.push("whisper-cli");
  if (!modelPath) missing.push("ggml Whisper 模型");
  return {
    available: false,
    backend: "none",
    whisperServerUrl: "",
    remoteServerUrls: [],
    remoteModelHint: "",
    hasLocalFallback: false,
    fallbackModelName: "",
    whisperBin,
    modelPath,
    modelName: "",
    vadModelPath,
    vadModelName,
    ffmpegBin,
    afconvertBin,
    reason: `服务端未检测到 ${missing.join(" 与 ")}，请配置远程语音服务（HARNESS_HUB_VOICE_SERVER_URL）或在本机安装 whisper-cpp 并放置 ggml 模型`,
  };
}

export function clearVoiceProbeCache() {
  remoteHealthCache.clear();
}

async function probeRemoteServerList(
  urls,
  { fetchImpl = globalThis.fetch, forceRefresh = false, timeoutMs = REMOTE_HEALTH_TIMEOUT_MS } = {}
) {
  if (!urls.length || typeof fetchImpl !== "function") {
    return { healthy: false, url: "", engine: "", model: "", device: "", reason: "no_remote_server" };
  }
  const useCache = fetchImpl === globalThis.fetch;
  const cacheKey = urls.join(",");
  const now = Date.now();
  if (useCache && !forceRefresh) {
    const cached = remoteHealthCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  let lastReason = "remote_unreachable";
  for (const url of urls) {
    try {
      const resp = await fetchImpl(`${url}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        if (data && data.ok === false) {
          lastReason = String(data.status || data.error || "remote_not_ready");
          continue;
        }
        const result = {
          healthy: true,
          url,
          engine: String(data?.engine || "remote-asr").trim() || "remote-asr",
          model: String(data?.model || "").trim(),
          device: String(data?.device || "").trim(),
          reason: "",
        };
        if (useCache) {
          remoteHealthCache.set(cacheKey, { result, expiresAt: now + REMOTE_HEALTH_TTL_OK_MS });
        }
        return result;
      }
      if (resp.status === 404) {
        const result = {
          healthy: true,
          url,
          engine: "whisper-server",
          model: "",
          device: "",
          reason: "",
        };
        if (useCache) {
          remoteHealthCache.set(cacheKey, { result, expiresAt: now + REMOTE_HEALTH_TTL_OK_MS });
        }
        return result;
      }
      lastReason = `HTTP ${resp.status}`;
    } catch (err) {
      lastReason = String(err?.message || err || "remote_unreachable").slice(0, 140);
    }
  }

  const failed = { healthy: false, url: "", engine: "", model: "", device: "", reason: lastReason };
  if (useCache) {
    remoteHealthCache.set(cacheKey, { result: failed, expiresAt: now + REMOTE_HEALTH_TTL_FAIL_MS });
  }
  return failed;
}

export async function probeVoiceRuntime({
  env = process.env,
  fetchImpl = globalThis.fetch,
  forceRefresh = false,
} = {}) {
  const rt = resolveVoiceRuntime(env);
  if (!rt.remoteServerUrls.length) {
    return {
      ...rt,
      remoteHealthy: false,
      fallbackActive: false,
      fallbackAvailable: rt.hasLocalFallback,
      device: "",
    };
  }
  const health = await probeRemoteServerList(rt.remoteServerUrls, { fetchImpl, forceRefresh });
  if (health.healthy) {
    return {
      ...rt,
      available: true,
      backend: health.engine || "remote-asr",
      whisperServerUrl: health.url || rt.whisperServerUrl,
      modelName: health.model || rt.remoteModelHint || rt.modelName,
      device: health.device || "",
      remoteHealthy: true,
      fallbackActive: false,
      fallbackAvailable: rt.hasLocalFallback,
      reason: "",
    };
  }
  if (rt.hasLocalFallback) {
    return {
      ...rt,
      available: true,
      backend: "whisper-cli",
      modelName: rt.fallbackModelName,
      device: "",
      remoteHealthy: false,
      fallbackActive: true,
      fallbackAvailable: true,
      reason: `远程高精度语音服务暂不可达（${health.reason}），已自动回退本机 ${rt.fallbackModelName}`,
    };
  }
  return {
    ...rt,
    available: false,
    device: "",
    remoteHealthy: false,
    fallbackActive: false,
    fallbackAvailable: false,
    reason: `远程高精度语音服务不可达（${health.reason}），且本机未配置本地 Whisper 回退模型`,
  };
}

export function buildVoiceHotwordContext(customPrompt = "", env = process.env) {
  const envExtra = String(env.HARNESS_HUB_VOICE_HOTWORDS || "").replace(/\s+/g, " ").trim();
  const userExtra = String(customPrompt || "").replace(/\s+/g, " ").trim();
  const parts = [DEFAULT_REMOTE_HOTWORDS];
  if (envExtra) parts.push(envExtra);
  if (userExtra) parts.push(userExtra);
  return parts.join(", ").slice(0, 560);
}

export function mapVoiceLocaleToWhisperLang(locale) {
  const raw = String(locale || "").trim().toLowerCase().replace(/_/g, "-");
  if (!raw || raw === "auto") return "auto";
  if (raw.startsWith("zh-hk") || raw.startsWith("yue")) return "yue";
  if (raw.startsWith("zh")) return "zh";
  if (raw.startsWith("en")) return "en";
  const primary = raw.split("-")[0];
  return /^[a-z]{2,3}$/.test(primary) ? primary : "auto";
}

export function buildWhisperPrompt(locale, customPrompt = "", { preferredLang = "" } = {}) {
  const explicitLang = mapVoiceLocaleToWhisperLang(locale);
  const hintLang = explicitLang === "auto" ? mapVoiceLocaleToWhisperLang(preferredLang) : explicitLang;
  const base =
    hintLang === "en"
      ? DEFAULT_PROMPT_EN
      : hintLang === "yue"
        ? DEFAULT_PROMPT_YUE
        : DEFAULT_PROMPT_ZH;
  const extra = String(customPrompt || "").replace(/\s+/g, " ").trim().slice(0, 240);
  return extra ? `${base} ${extra}` : base;
}

function percentile(sortedValues, p) {
  if (!sortedValues.length) return -96;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.floor((sortedValues.length - 1) * p))
  );
  return sortedValues[idx];
}

function writeMonoPcm16Wav(filePath, samples, sampleRate) {
  const dataBytes = samples.length * 2;
  const out = Buffer.allocUnsafe(44 + dataBytes);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // Mono
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, out);
}

/**
 * Parses a 16-bit mono RIFF WAV file, rejects pure silence / ambient hum / short button-tap clicks
 * before Whisper can hallucinate ("Thank you.", "好", "嗯", "。"), trims dead air, normalizes speech
 * peak toward -3 dBFS (up to +20 dB boost for quiet mics), and adds clean zero-padding at edges.
 */
export function analyzeAndPrepareSpeechWav(wavPath) {
  let buf;
  try {
    buf = fs.readFileSync(wavPath);
  } catch {
    return { validWav: false, hasSpeech: false, reason: "unreadable" };
  }
  if (buf.length <= 44) {
    return { validWav: false, hasSpeech: false, reason: "empty" };
  }
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    // Non-RIFF synthetic test stub buffer: allow mock test runners to proceed unchanged.
    return { validWav: false, hasSpeech: true, reason: "non_riff_passthrough" };
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(bodyStart);
      numChannels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4) || 16000;
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buf.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || audioFormat !== 1 || bitsPerSample !== 16 || numChannels !== 1) {
    return { validWav: false, hasSpeech: true, reason: "unsupported_wav_layout" };
  }

  const sampleCount = Math.floor(dataSize / 2);
  const frameLen = Math.max(160, Math.round(sampleRate * 0.02)); // 20 ms frames
  const nFrames = Math.floor(sampleCount / frameLen);
  if (nFrames < 6) {
    return { validWav: true, hasSpeech: false, reason: "too_short", voicedFrames: 0 };
  }

  const pcm = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    pcm[i] = buf.readInt16LE(dataOffset + i * 2) / 32768.0;
  }

  const frameDb = new Float64Array(nFrames);
  for (let f = 0; f < nFrames; f += 1) {
    const base = f * frameLen;
    let sumSq = 0;
    for (let j = 0; j < frameLen; j += 1) {
      const s = pcm[base + j];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameLen + 1e-12);
    frameDb[f] = 20 * Math.log10(rms);
  }

  const allSorted = Array.from(frameDb).sort((a, b) => a - b);
  const coreSlice = nFrames > 10 ? Array.from(frameDb.subarray(3, nFrames - 3)) : Array.from(frameDb);
  coreSlice.sort((a, b) => a - b);

  const noiseFloorDb = percentile(allSorted, 0.2);
  const corePeakDb = percentile(coreSlice, 0.95);
  const threshDb = Math.max(-45.0, noiseFloorDb + 8.0);

  const rawVoiced = new Uint8Array(nFrames);
  for (let f = 0; f < nFrames; f += 1) {
    if (frameDb[f] > threshDb) rawVoiced[f] = 1;
  }

  // 5-frame majority smoothing rejects isolated 20-40ms finger-tap clicks on start/stop buttons.
  const smoothVoiced = new Uint8Array(nFrames);
  let voicedFrames = 0;
  let firstVoiced = -1;
  let lastVoiced = -1;
  for (let f = 0; f < nFrames; f += 1) {
    const lo = Math.max(0, f - 2);
    const hi = Math.min(nFrames, f + 3);
    let count = 0;
    for (let k = lo; k < hi; k += 1) count += rawVoiced[k];
    if (count >= 3) {
      smoothVoiced[f] = 1;
      voicedFrames += 1;
      if (firstVoiced < 0) firstVoiced = f;
      lastVoiced = f;
    }
  }

  if (voicedFrames < 6 || corePeakDb < -44.0 || firstVoiced < 0) {
    return {
      validWav: true,
      hasSpeech: false,
      reason: "silence_or_noise",
      voicedFrames,
      corePeakDb,
      noiseFloorDb,
    };
  }

  const startSample = Math.max(0, (firstVoiced - 10) * frameLen);
  const endSample = Math.min(sampleCount, (lastVoiced + 14) * frameLen);
  const trimmedLen = Math.max(0, endSample - startSample);
  if (trimmedLen < frameLen * 4) {
    return { validWav: true, hasSpeech: false, reason: "too_short_after_trim", voicedFrames };
  }

  let peakAbs = 0;
  for (let i = startSample; i < endSample; i += 1) {
    const a = Math.abs(pcm[i]);
    if (a > peakAbs) peakAbs = a;
  }
  const gain = peakAbs > 1e-4 ? Math.min(10.0, Math.max(0.85, 0.707 / peakAbs)) : 1.0;

  const leadPad = Math.round(sampleRate * 0.14);
  const tailPad = Math.round(sampleRate * 0.20);
  const normalized = new Float32Array(leadPad + trimmedLen + tailPad);
  for (let i = 0; i < trimmedLen; i += 1) {
    normalized[leadPad + i] = Math.max(-0.98, Math.min(0.98, pcm[startSample + i] * gain));
  }

  writeMonoPcm16Wav(wavPath, normalized, sampleRate);
  return {
    validWav: true,
    hasSpeech: true,
    voicedFrames,
    corePeakDb,
    noiseFloorDb,
    gainDb: 20 * Math.log10(gain),
    durationSec: normalized.length / sampleRate,
  };
}

function isPromptEchoHallucination(text) {
  const compact = text.replace(/[\s,，、。！？.!?]/g, "").toLowerCase();
  if (compact.length < 18) return false;
  for (const candidate of [DEFAULT_PROMPT_ZH, DEFAULT_PROMPT_EN, DEFAULT_PROMPT_YUE]) {
    const ref = candidate.replace(/[\s,，、。！？.!?]/g, "").toLowerCase();
    if (compact === ref || (compact.length >= 28 && ref.includes(compact))) {
      return true;
    }
  }
  return false;
}

function collapseRepetitionLoops(text) {
  // Collapse pathological >=5x consecutive identical short token/clause loops from Whisper decoding.
  return text.replace(/(.{1,16}?)(?:\s*\1){4,}/gi, "$1");
}

function polishDeveloperTermsAndPunctuation(text) {
  let out = text
    .replace(/\bCo-?Pilots?\b/gi, "Copilot")
    .replace(/\bA[、.\s]+P[、.\s]+I\b/g, "API")
    .replace(/\bHarness\s+hub\b/gi, "Harness Hub")
    .replace(/\bOpen\s*claw\b/gi, "OpenClaw")
    .replace(/\bAnti-?gravity\b/gi, "Antigravity")
    .replace(/\bi\s*cloud\b/gi, "iCloud");

  // Normalize ASCII commas wedged inside Chinese clauses into full-width Chinese commas.
  out = out.replace(/([\u3400-\u9FFF]),\s*(?=[\u3400-\u9FFFA-Za-z0-9])/g, "$1，");
  // Strip dangling trailing commas at the very end of an utterance.
  out = out.replace(/[，,]+$/g, "").trim();
  return out;
}

export function cleanWhisperTranscript(rawText, { locale = "auto", preferredLang = "", noSpeechProb = 0 } = {}) {
  let stripped = String(rawText || "")
    .replace(/\uFFFD+/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/♪[^♪]*♪/g, " ")
    .replace(/\[(?:BLANK_AUDIO|Silence|Music|Applause|Laughter|音乐|音樂|掌声|掌聲|笑声|笑聲|静音|靜音|空白音频)\]/gi, " ")
    .replace(/\((?:音乐|音樂|掌声|掌聲|笑声|笑聲|Music|Silence|Applause|Laughter|字幕[^)]*)\)/gi, " ")
    .replace(WATERMARK_HALLUCINATION_GLOBAL_RE, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (!stripped) return "";
  if (!/[\p{L}\p{N}]/u.test(stripped)) return "";
  if (SILENCE_HALLUCINATION_RE.test(stripped)) return "";

  const effectiveLang = mapVoiceLocaleToWhisperLang(locale);
  const hintLang = effectiveLang === "auto" ? mapVoiceLocaleToWhisperLang(preferredLang) : effectiveLang;
  if (BARE_OUTRO_HALLUCINATION_RE.test(stripped)) {
    if (effectiveLang !== "en" || hintLang !== "en" || Number(noSpeechProb) >= 0.2) {
      return "";
    }
  }

  stripped = stripped.replace(TRAILING_OUTRO_SUFFIX_RE, "").trim();
  if (!stripped || !/[\p{L}\p{N}]/u.test(stripped)) return "";
  if (SILENCE_HALLUCINATION_RE.test(stripped)) return "";
  if (isPromptEchoHallucination(stripped)) return "";

  stripped = collapseRepetitionLoops(stripped);
  stripped = polishDeveloperTermsAndPunctuation(stripped);
  if (!stripped || !/[\p{L}\p{N}]/u.test(stripped)) return "";
  return stripped;
}

export function extractWhisperJsonTranscript(payload, { locale = "auto", preferredLang = "" } = {}) {
  if (!payload || typeof payload !== "object") return "";
  const rawSegments = Array.isArray(payload.segments)
    ? payload.segments
    : Array.isArray(payload.transcription)
      ? payload.transcription
      : null;

  if (!rawSegments || rawSegments.length === 0) {
    return cleanWhisperTranscript(payload.text || "", { locale, preferredLang });
  }

  const kept = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    const segText = String(seg?.text ?? "").replace(/\uFFFD+/g, "").trim();
    if (!segText) continue;
    const noSpeechProb = Number(seg?.no_speech_prob ?? 0);
    const avgLogprob = Number(seg?.avg_logprob ?? 0);
    if (Number.isFinite(noSpeechProb) && noSpeechProb >= 0.68) continue;
    if (
      BARE_OUTRO_HALLUCINATION_RE.test(segText) &&
      (kept.length > 0 || noSpeechProb >= 0.15 || avgLogprob <= -0.55 || mapVoiceLocaleToWhisperLang(locale) !== "en")
    ) {
      continue;
    }
    const cleanedSeg = cleanWhisperTranscript(segText, { locale, preferredLang, noSpeechProb });
    if (cleanedSeg) kept.push(cleanedSeg);
  }

  if (kept.length > 1 && BARE_OUTRO_HALLUCINATION_RE.test(kept[kept.length - 1])) {
    kept.pop();
  }
  return cleanWhisperTranscript(kept.join(" "), { locale, preferredLang });
}

function runExecFile(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || err).trim();
        reject(Object.assign(new Error(msg || `${path.basename(bin)} failed`), { code: err.code, stderr }));
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function normalizeAudioMimeType(raw) {
  return String(raw || "audio/mp4").trim().toLowerCase().split(";", 1)[0];
}

function isRiffWaveBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 44 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE"
  );
}

function optimalWhisperThreads() {
  const cpuCount = typeof os.cpus === "function" ? os.cpus().length : 4;
  return String(Math.min(8, Math.max(4, Math.floor(cpuCount * 0.6))));
}

export async function transcribeVoiceAudio(
  { audioBase64, mimeType = "audio/mp4", locale = "auto", preferredLang = "", prompt = "" } = {},
  { env = process.env, execRunner = runExecFile, fetchImpl = globalThis.fetch } = {}
) {
  const runtime = resolveVoiceRuntime(env);
  if (!runtime.available) {
    throw Object.assign(new Error(runtime.reason), { statusCode: 503 });
  }

  const cleanB64 = String(audioBase64 || "").replace(/\s+/g, "");
  if (!cleanB64) {
    throw Object.assign(new Error("缺少音频数据（audioBase64）"), { statusCode: 400 });
  }
  const approxBytes = Math.floor((cleanB64.length * 3) / 4);
  if (approxBytes > MAX_VOICE_AUDIO_BYTES) {
    throw Object.assign(new Error("录音文件超过 12 MiB 限制，请分段录音"), { statusCode: 413 });
  }
  const audioBuffer = Buffer.from(cleanB64, "base64");
  if (!audioBuffer.length || audioBuffer.length > MAX_VOICE_AUDIO_BYTES) {
    throw Object.assign(new Error("音频内容为空或超过 12 MiB 限制"), { statusCode: 400 });
  }

  if (activeTranscriptions >= MAX_CONCURRENT_TRANSCRIPTIONS) {
    throw Object.assign(new Error("语音转写繁忙，请稍后重试"), { statusCode: 429 });
  }

  activeTranscriptions += 1;
  const startedAt = Date.now();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-"));

  try {
    const normalizedMime = normalizeAudioMimeType(mimeType);
    const inputExt = AUDIO_EXT_BY_MIME.get(normalizedMime) || "m4a";
    const inputPath = path.join(tempDir, `input.${inputExt}`);
    const wavPath = path.join(tempDir, "normalized.wav");
    fs.writeFileSync(inputPath, audioBuffer);

    let audioForWhisper = inputPath;
    const inputIsValidWav = isRiffWaveBuffer(audioBuffer);
    let audioIsWav = inputIsValidWav || inputExt === "wav";
    let uploadFileName = audioIsWav ? "audio.wav" : `audio.${inputExt}`;
    let uploadMimeType = audioIsWav ? "audio/wav" : normalizedMime;
    let localDecodeError = null;
    let normalizedToWav = false;

    if (runtime.ffmpegBin) {
      try {
        await execRunner(
          runtime.ffmpegBin,
          [
            "-y",
            "-loglevel",
            "error",
            "-i",
            inputPath,
            "-vn",
            "-af",
            "highpass=f=70,lowpass=f=7600",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            wavPath,
          ],
          20_000
        );
        audioForWhisper = wavPath;
        audioIsWav = true;
        uploadFileName = "audio.wav";
        uploadMimeType = "audio/wav";
        normalizedToWav = true;
      } catch (err) {
        localDecodeError = err;
      }
    }

    if (!normalizedToWav && runtime.afconvertBin) {
      try {
        await execRunner(
          runtime.afconvertBin,
          ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", inputPath, wavPath],
          20_000
        );
        if (fs.existsSync(wavPath) && fs.statSync(wavPath).size > 44) {
          audioForWhisper = wavPath;
          audioIsWav = true;
          uploadFileName = "audio.wav";
          uploadMimeType = "audio/wav";
          normalizedToWav = true;
          localDecodeError = null;
        }
      } catch (err) {
        if (!localDecodeError) localDecodeError = err;
      }
    }

    if (!normalizedToWav) {
      if (inputIsValidWav) {
        audioForWhisper = inputPath;
        audioIsWav = true;
        uploadFileName = "audio.wav";
        uploadMimeType = "audio/wav";
      } else if (runtime.remoteServerUrls.length > 0 && typeof fetchImpl === "function") {
        // Remote GPU ASR decodes WebM/Opus/M4A/OGG/MP3 natively when local ffmpeg/afconvert are unavailable.
        audioForWhisper = inputPath;
        audioIsWav = false;
        uploadFileName = `audio.${inputExt}`;
        uploadMimeType = normalizedMime;
      } else if (localDecodeError) {
        throw Object.assign(
          new Error(`本机音频转码失败：${String(localDecodeError?.message || localDecodeError).slice(0, 240)}`),
          { statusCode: 503 }
        );
      } else if (inputExt !== "wav") {
        throw Object.assign(new Error("服务端缺少 ffmpeg，无法解码非 WAV 音频"), { statusCode: 503 });
      }
    }

    const wavStat = fs.statSync(audioForWhisper);
    if (wavStat.size === 0 || (audioIsWav && wavStat.size <= 44)) {
      return {
        ok: true,
        text: "",
        engine: runtime.backend,
        model: runtime.modelName,
        language: mapVoiceLocaleToWhisperLang(locale),
        elapsedMs: Date.now() - startedAt,
      };
    }

    const vadCheck = analyzeAndPrepareSpeechWav(audioForWhisper);
    if (vadCheck.validWav && !vadCheck.hasSpeech) {
      return {
        ok: true,
        text: "",
        engine: runtime.backend,
        model: runtime.modelName,
        language: mapVoiceLocaleToWhisperLang(locale),
        vadRejected: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const lang = mapVoiceLocaleToWhisperLang(locale);
    const whisperPrompt = buildWhisperPrompt(locale, prompt, { preferredLang });
    const hotwordContext = buildVoiceHotwordContext(prompt, env);
    let fallbackReason = "";

    if (runtime.remoteServerUrls.length > 0 && typeof fetchImpl === "function") {
      const remoteTimeoutRaw = Number(env.HARNESS_HUB_VOICE_SERVER_TIMEOUT_MS);
      const remoteTimeoutMs =
        Number.isFinite(remoteTimeoutRaw) && remoteTimeoutRaw >= 3_000
          ? Math.min(120_000, Math.round(remoteTimeoutRaw))
          : DEFAULT_REMOTE_TIMEOUT_MS;

      const probe = await probeRemoteServerList(runtime.remoteServerUrls, { fetchImpl });
      const targetUrls = probe.healthy && probe.url
        ? [probe.url, ...runtime.remoteServerUrls.filter((u) => u !== probe.url)]
        : runtime.hasLocalFallback
          ? []
          : runtime.remoteServerUrls;

      if (!targetUrls.length) {
        fallbackReason = probe.reason || "remote_unreachable";
      } else {
        const uploadData = fs.readFileSync(audioForWhisper);
        let lastRemoteError = null;
        for (const targetUrl of targetUrls) {
          try {
            const form = new FormData();
            form.append("file", new Blob([uploadData], { type: uploadMimeType }), uploadFileName);
            form.append("language", lang);
            form.append("prompt", hotwordContext);
            form.append("context", hotwordContext);
            form.append("temperature", "0.0");
            form.append("temperature_inc", "0.2");
            form.append("response_format", "verbose_json");
            const resp = await fetchImpl(`${targetUrl}/inference`, {
              method: "POST",
              body: form,
              signal: AbortSignal.timeout(remoteTimeoutMs),
            });
            if (!resp.ok) {
              const errBody = await resp.text().catch(() => "");
              throw Object.assign(
                new Error(`remote-asr HTTP ${resp.status}: ${errBody.slice(0, 160)}`),
                { statusCode: 502 }
              );
            }
            const json = await resp.json();
            const text = extractWhisperJsonTranscript(json, { locale, preferredLang });
            const remoteEngine = String(json?.engine || probe.engine || "remote-asr").trim() || "remote-asr";
            const remoteModel = String(json?.model || probe.model || runtime.modelName || "remote-asr").trim();
            const remoteDevice = String(json?.device || probe.device || "").trim();
            return {
              ok: true,
              text,
              engine: remoteEngine,
              model: remoteModel,
              ...(remoteDevice ? { device: remoteDevice } : {}),
              remote: true,
              language: lang,
              elapsedMs: Date.now() - startedAt,
            };
          } catch (err) {
            lastRemoteError = err;
          }
        }
        if (fetchImpl === globalThis.fetch) {
          remoteHealthCache.set(runtime.remoteServerUrls.join(","), {
            result: {
              healthy: false,
              url: "",
              engine: "",
              model: "",
              device: "",
              reason: String(lastRemoteError?.message || "remote_failed").slice(0, 140),
            },
            expiresAt: Date.now() + REMOTE_HEALTH_TTL_FAIL_MS,
          });
        }
        if (!runtime.hasLocalFallback) {
          throw Object.assign(
            new Error(lastRemoteError?.message || "远程高精度语音服务转写失败"),
            { statusCode: Number.isInteger(lastRemoteError?.statusCode) ? lastRemoteError.statusCode : 502 }
          );
        }
        fallbackReason = String(lastRemoteError?.message || "remote_failed").slice(0, 140);
      }
    }

    if (!runtime.hasLocalFallback) {
      throw Object.assign(new Error("语音转写后端不可用"), { statusCode: 503 });
    }
    if (!audioIsWav && !["wav", "flac", "mp3", "ogg"].includes(inputExt)) {
      const detail = localDecodeError ? `（${String(localDecodeError.message || localDecodeError).slice(0, 160)}）` : "";
      throw Object.assign(new Error(`本机音频解码不可用且远程服务未响应，无法本地回退解码 ${inputExt} 音频${detail}`), {
        statusCode: 503,
      });
    }

    const outPrefix = path.join(tempDir, "transcript");
    const args = [
      "-m", runtime.modelPath,
      "-f", audioForWhisper,
      "-l", lang,
      "-t", optimalWhisperThreads(),
      "-bs", "5",
      "-bo", "5",
      "-tp", "0.0",
      "-tpi", "0.2",
      "-nth", "0.50",
      "-lpt", "-0.85",
      "-et", "2.40",
      "--no-timestamps",
      "-np",
      "-sns",
      "-oj",
      "-otxt",
      "-of", outPrefix,
      "--prompt", whisperPrompt,
    ];
    if (runtime.vadModelPath) {
      args.push("--vad", "-vm", runtime.vadModelPath, "-vt", "0.45", "-vp", "140", "-vsd", "250");
    }

    const result = await execRunner(runtime.whisperBin, args, 60_000);
    const jsonPath = `${outPrefix}.json`;
    const txtPath = `${outPrefix}.txt`;
    let text = "";
    if (fs.existsSync(jsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
        text = extractWhisperJsonTranscript(parsed, { locale, preferredLang });
      } catch {
        text = "";
      }
    }
    if (!text && fs.existsSync(txtPath)) {
      text = cleanWhisperTranscript(fs.readFileSync(txtPath, "utf8"), { locale, preferredLang });
    } else if (!text && !fs.existsSync(jsonPath) && result.stdout) {
      text = cleanWhisperTranscript(result.stdout, { locale, preferredLang });
    }

    return {
      ok: true,
      text,
      engine: "whisper-cli",
      model: runtime.fallbackModelName || path.basename(runtime.modelPath),
      language: lang,
      ...(fallbackReason ? { fallbackFrom: "remote-asr", fallbackReason } : {}),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    activeTranscriptions = Math.max(0, activeTranscriptions - 1);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}
