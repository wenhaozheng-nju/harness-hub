import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildWhisperPrompt,
  cleanWhisperTranscript,
  mapVoiceLocaleToWhisperLang,
  resolveVoiceRuntime,
  transcribeVoiceAudio,
} from "../server/lib/voice-transcribe.mjs";

test("voice-transcribe locale mapping, domain prompts, and hallucination filtering", () => {
  assert.equal(mapVoiceLocaleToWhisperLang("auto"), "auto");
  assert.equal(mapVoiceLocaleToWhisperLang("zh-CN"), "zh");
  assert.equal(mapVoiceLocaleToWhisperLang("en-US"), "en");
  assert.equal(mapVoiceLocaleToWhisperLang("zh-HK"), "yue");

  assert.match(buildWhisperPrompt("auto"), /Harness Hub/);
  assert.match(buildWhisperPrompt("en-US"), /Developer voice prompt/);
  assert.match(buildWhisperPrompt("zh-CN", "补充上下文"), /补充上下文/);

  assert.equal(cleanWhisperTranscript("  [BLANK_AUDIO]  "), "");
  assert.equal(cleanWhisperTranscript("谢谢观看"), "");
  assert.equal(cleanWhisperTranscript("请不吝点赞订阅转发打赏支持明镜与点点栏目"), "");
  assert.equal(
    cleanWhisperTranscript("  [音乐] 帮我排查 Harness Hub 的 Codex 报错 \n (笑声)  "),
    "帮我排查 Harness Hub 的 Codex 报错"
  );
});

test("transcribeVoiceAudio validates input, invokes ffmpeg + whisper-cli, and cleans temp files", async () => {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-unit-"));
  try {
    const fakeModel = path.join(fakeDir, "ggml-large-v3-turbo-q5_0.bin");
    const fakeWhisper = path.join(fakeDir, "whisper-cli");
    const fakeFfmpeg = path.join(fakeDir, "ffmpeg");
    fs.writeFileSync(fakeModel, Buffer.alloc(16, 1));
    fs.writeFileSync(fakeWhisper, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(fakeFfmpeg, "#!/bin/sh\n", { mode: 0o755 });

    const env = {
      ...process.env,
      HARNESS_HUB_WHISPER_BIN: fakeWhisper,
      HARNESS_HUB_WHISPER_MODEL: fakeModel,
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
    assert.equal(res.model, "ggml-large-v3-turbo-q5_0.bin");
    assert.equal(res.language, "zh");
    assert.equal(res.text, "帮我在 Harness Hub 中查看 Codex 日志");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].bin, fakeFfmpeg);
    assert.equal(calls[1].bin, fakeWhisper);
    assert.ok(calls[1].args.includes("-sns"));
    assert.ok(calls[1].args.includes("-otxt"));

    await assert.rejects(
      () => transcribeVoiceAudio({ audioBase64: "" }, { env, execRunner }),
      (err) => err.statusCode === 400
    );
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }
});

test("real local Whisper Large v3 Turbo end-to-end transcription on macOS", async (t) => {
  const runtime = resolveVoiceRuntime();
  if (!runtime.available || runtime.backend !== "whisper-cli" || !runtime.ffmpegBin || process.platform !== "darwin") {
    t.skip("Local whisper-cli + model + ffmpeg not available in this environment");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-voice-real-"));
  try {
    const aiffPath = path.join(tmpDir, "speech.aiff");
    const m4aPath = path.join(tmpDir, "speech.m4a");
    execFileSync("say", ["-v", "Tingting", "-o", aiffPath, "帮我在 Harness Hub 里排查一下 Codex 的报错"], {
      stdio: "pipe",
      timeout: 15_000,
    });
    execFileSync(runtime.ffmpegBin, ["-y", "-loglevel", "error", "-i", aiffPath, "-c:a", "aac", "-ar", "16000", "-ac", "1", m4aPath], {
      stdio: "pipe",
      timeout: 15_000,
    });
    const audioBase64 = fs.readFileSync(m4aPath).toString("base64");
    const res = await transcribeVoiceAudio({
      audioBase64,
      mimeType: "audio/mp4",
      locale: "auto",
    });
    assert.equal(res.ok, true);
    assert.match(res.text, /Harness Hub/i);
    assert.match(res.text, /Codex/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
