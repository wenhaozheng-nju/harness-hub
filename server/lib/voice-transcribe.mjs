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
  "以下是简体中文与英文技术术语混合的语音指令。常用术语：Harness Hub, Codex, Copilot, Antigravity, OpenClaw, Claude, Gemini, Muse, Whisper, iOS, IPA, iCloud, NAS, Mac, Windows, Git, Docker, Swift, Python, Node, API, Diff, SSE。";

const DEFAULT_PROMPT_EN =
  "Developer voice prompt with technical terms: Harness Hub, Codex, Copilot, Antigravity, OpenClaw, Claude, Gemini, Muse, Whisper, iOS, IPA, iCloud, NAS, Mac, Windows, Git, Docker, Swift, Python, Node, API, Diff, SSE.";

const DEFAULT_PROMPT_YUE =
  "以下係粵語同英文技術術語混合嘅語音指令。常用詞：Harness Hub, Codex, Copilot, Antigravity, OpenClaw, Claude, Gemini, Muse, Whisper, iOS, IPA, iCloud, NAS, Git, Docker, Swift, API。";

const SILENCE_HALLUCINATION_RE = /^(?:谢谢观看|謝謝觀看|感谢观看|感謝觀看|感谢收看|請不吝點贊訂閱轉發打賞支持明鏡與點點欄目|请不吝点赞订阅转发打赏支持明镜与点点栏目|字幕由\s*Amara\.org.*|Thank you for watching\.?|Thanks for watching\.?|Subtitles by .*|MBC 뉴스 .*|ご視聴ありがとうございました。?)$/i;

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

function modelQualityRank(fileName) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.includes("large-v3-turbo")) return 100;
  if (lower.includes("large-v3")) return 95;
  if (lower.includes("large-v2")) return 90;
  if (lower.includes("large")) return 85;
  if (lower.includes("medium")) return 70;
  if (lower.includes("small")) return 50;
  if (lower.includes("base")) return 30;
  if (lower.includes("tiny")) return 10;
  return 20;
}

export function discoverWhisperModel(env = process.env) {
  const explicit = String(env.HARNESS_HUB_WHISPER_MODEL || "").trim();
  if (explicit && fs.existsSync(explicit) && fs.statSync(explicit).isFile()) {
    return explicit;
  }
  const home = env.HOME || os.homedir();
  const dirs = [
    path.join(home, ".local", "share", "harness-hub", "models"),
    path.join(home, ".local", "share", "tv-gemini", "models"),
    path.join(home, ".cache", "whisper"),
    "/opt/homebrew/share/whisper-cpp",
    "/usr/local/share/whisper-cpp",
  ];
  const found = [];
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!/^ggml-.*\.bin$/i.test(entry)) continue;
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

export function resolveVoiceRuntime(env = process.env) {
  const whisperServerUrl = String(env.HARNESS_HUB_WHISPER_SERVER_URL || "").trim().replace(/\/+$/, "");
  const whisperBin = findExecutable([
    String(env.HARNESS_HUB_WHISPER_BIN || "").trim(),
    "/opt/homebrew/bin/whisper-cli",
    "/usr/local/bin/whisper-cli",
    "whisper-cli",
  ]);
  const modelPath = discoverWhisperModel(env);
  const ffmpegBin = findExecutable([
    String(env.HARNESS_HUB_FFMPEG_BIN || "").trim(),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "ffmpeg",
  ]);

  if (whisperServerUrl) {
    return {
      available: true,
      backend: "whisper-server",
      whisperServerUrl,
      whisperBin,
      modelPath,
      modelName: modelPath ? path.basename(modelPath) : "whisper-server",
      ffmpegBin,
      reason: "",
    };
  }
  if (whisperBin && modelPath) {
    return {
      available: true,
      backend: "whisper-cli",
      whisperServerUrl: "",
      whisperBin,
      modelPath,
      modelName: path.basename(modelPath),
      ffmpegBin,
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
    whisperBin,
    modelPath,
    modelName: "",
    ffmpegBin,
    reason: `服务端未检测到 ${missing.join(" 与 ")}，请在 Mac 安装 whisper-cpp 并放置 ggml 模型（或配置 HARNESS_HUB_WHISPER_MODEL）`,
  };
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

export function buildWhisperPrompt(locale, customPrompt = "") {
  const lang = mapVoiceLocaleToWhisperLang(locale);
  const base = lang === "en" ? DEFAULT_PROMPT_EN : lang === "yue" ? DEFAULT_PROMPT_YUE : DEFAULT_PROMPT_ZH;
  const extra = String(customPrompt || "").replace(/\s+/g, " ").trim().slice(0, 240);
  return extra ? `${base} ${extra}` : base;
}

export function cleanWhisperTranscript(rawText) {
  const stripped = String(rawText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\[(?:BLANK_AUDIO|Silence|Music|Applause|Laughter|音乐|掌声|笑声|静音|空白音频)\]/gi, " ")
    .replace(/\((?:音乐|掌声|笑声|Music|Silence|字幕[^)]*)\)/gi, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (!stripped) return "";
  if (SILENCE_HALLUCINATION_RE.test(stripped)) return "";
  return stripped;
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

export async function transcribeVoiceAudio(
  { audioBase64, mimeType = "audio/mp4", locale = "auto", prompt = "" } = {},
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
    if (runtime.ffmpegBin) {
      await execRunner(
        runtime.ffmpegBin,
        ["-y", "-loglevel", "error", "-i", inputPath, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
        20_000
      );
      audioForWhisper = wavPath;
    } else if (inputExt !== "wav") {
      throw Object.assign(new Error("服务端缺少 ffmpeg，无法解码非 WAV 音频"), { statusCode: 503 });
    }

    const wavStat = fs.statSync(audioForWhisper);
    if (wavStat.size <= 44) {
      return {
        ok: true,
        text: "",
        engine: runtime.backend,
        model: runtime.modelName,
        language: mapVoiceLocaleToWhisperLang(locale),
        elapsedMs: Date.now() - startedAt,
      };
    }

    const lang = mapVoiceLocaleToWhisperLang(locale);
    const whisperPrompt = buildWhisperPrompt(locale, prompt);

    if (runtime.backend === "whisper-server" && runtime.whisperServerUrl && typeof fetchImpl === "function") {
      const form = new FormData();
      const wavData = fs.readFileSync(audioForWhisper);
      form.append("file", new Blob([wavData], { type: "audio/wav" }), "audio.wav");
      form.append("language", lang);
      form.append("prompt", whisperPrompt);
      form.append("response_format", "json");
      const resp = await fetchImpl(`${runtime.whisperServerUrl}/inference`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(45_000),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw Object.assign(new Error(`whisper-server HTTP ${resp.status}: ${errBody.slice(0, 160)}`), { statusCode: 502 });
      }
      const json = await resp.json();
      const text = cleanWhisperTranscript(json?.text || "");
      return {
        ok: true,
        text,
        engine: "whisper-server",
        model: runtime.modelName,
        language: lang,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const outPrefix = path.join(tempDir, "transcript");
    const args = [
      "-m", runtime.modelPath,
      "-f", audioForWhisper,
      "-l", lang,
      "--no-timestamps",
      "-np",
      "-sns",
      "-otxt",
      "-of", outPrefix,
      "--prompt", whisperPrompt,
    ];
    const result = await execRunner(runtime.whisperBin, args, 60_000);
    const txtPath = `${outPrefix}.txt`;
    const rawOut = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, "utf8") : result.stdout;
    const text = cleanWhisperTranscript(rawOut);

    return {
      ok: true,
      text,
      engine: "whisper-cli",
      model: runtime.modelName,
      language: lang,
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
