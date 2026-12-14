import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGeminiAdapter } from "../server/adapters/gemini.mjs";
import { samePath } from "../server/lib/platform.mjs";

const NATIVE_ID = "01234567-89ab-4cde-8123-456789abcdef";
const OTHER_ID = "01234567-89ab-4cde-8123-456789abcdee";

test("Gemini binds the CLI UUID early, serializes Hub writes, and resumes in the original workspace", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hub-gemini-native-"));
  const cwd = path.join(tmp, "workspace");
  const alternate = path.join(tmp, "other");
  const bin = path.join(tmp, "fixture-gemini");
  const previousKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  let running;
  try {
    await Promise.all([fs.mkdir(cwd), fs.mkdir(alternate)]);
    await fs.writeFile(bin, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1];
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
fs.appendFileSync("invocations.jsonl", JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
const id = prompt === "Mismatch fixture" ? ${JSON.stringify(OTHER_ID)} : ${JSON.stringify(NATIVE_ID)};
if (prompt === "Wait fixture") {
  let finished = false;
  let poll;
  const finish = () => {
    if (finished || !fs.existsSync("release")) return;
    finished = true;
    clearInterval(poll);
    watcher.close();
    emit({ type: "message", role: "assistant", delta: true, content: "First " });
    emit({ type: "message", role: "assistant", delta: true, content: "result" });
    emit({ type: "result", status: "success" });
  };
  const watcher = fs.watch(".", finish);
  poll = setInterval(finish, 25);
  emit({ type: "init", session_id: id, model: "fixture-model" });
  finish();
} else if (prompt === "Unbound fixture") {
  process.stdout.write("Plain output from obsolete CLI\\n");
} else {
  emit({ type: "init", session_id: id, model: "fixture-model" });
  emit({ type: "message", role: "assistant", content: "Resumed result" });
  emit({ type: "result", status: "success" });
}
`, { mode: 0o700 });
    const config = { dataDir: tmp, geminiBin: bin, workspaces: [alternate], allowedRoots: [tmp] };
    const adapter = createGeminiAdapter({ config });
    let resolveStarted;
    const started = new Promise((resolve) => { resolveStarted = resolve; });
    running = adapter.startTurn({
      runId: "fixture-run", prompt: "Wait fixture", cwd, model: "fixture-model",
      onEvent: (event) => { if (event.type === "turn.started") resolveStarted(event); },
    });
    const first = await Promise.race([
      started,
      running.then(() => assert.fail("CLI should bind its ID before process exit")),
    ]);
    assert.equal(first.nativeSessionId, NATIVE_ID);
    assert.equal(first.nativeResumeMode, "after-turn");
    const detail = await adapter.getSessionDetail(first.sessionId);
    assert.equal(detail.session.nativeSessionId, NATIVE_ID);
    assert.equal(detail.session.nativeClient, "gemini-cli");
    assert.equal(detail.session.status, "running");
    assert.equal(detail.activeTurnId, first.turnId);
    assert.equal((await adapter.listSessions())[0].id, first.sessionId);
    const stored = JSON.parse(await fs.readFile(path.join(tmp, "sessions", "gemini", first.sessionId + ".json")));
    assert.equal(stored.session.nativeSessionId, NATIVE_ID);
    await assert.rejects(adapter.startTurn({ sessionId: first.sessionId, prompt: "Duplicate fixture" }), { statusCode: 409 });
    await assert.rejects(adapter.deleteSession(first.sessionId), { statusCode: 409 });
    assert.equal((await adapter.interruptTurn({ runId: "stale-run", sessionId: first.sessionId })).ok, false);

    await fs.writeFile(path.join(cwd, "release"), "");
    assert.equal((await running).reply, "First result");
    config.geminiApiKey = "fixture-key";
    await assert.rejects(adapter.startTurn({ sessionId: first.sessionId, cwd: alternate, prompt: "Wrong folder" }), { statusCode: 409 });
    assert.equal((await adapter.startTurn({ sessionId: first.sessionId, prompt: "Resume fixture" })).reply, "Resumed result");
    const events = [];
    await assert.rejects(adapter.startTurn({
      sessionId: first.sessionId, prompt: "Mismatch fixture", onEvent: (event) => events.push(event),
    }), { statusCode: 409 });
    assert.deepEqual(events, []);
    assert.equal((await adapter.getSessionDetail(first.sessionId)).session.nativeSessionId, NATIVE_ID);

    delete config.geminiApiKey;
    await assert.rejects(adapter.startTurn({ cwd, prompt: "Unbound fixture", onEvent: (event) => events.push(event) }), { statusCode: 502 });
    assert.deepEqual(events, []);
    assert.equal((await adapter.listSessions()).length, 1);
    const calls = (await fs.readFile(path.join(cwd, "invocations.jsonl"), "utf8"))
      .trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(calls.length, 4);
    assert.ok(calls[0].args.includes("stream-json"));
    assert.ok(!calls[0].args.includes("--resume"));
    assert.deepEqual(calls[1].args.slice(0, 2), ["--resume", NATIVE_ID]);
    assert.ok(samePath(calls[1].cwd, await fs.realpath(cwd)));
  } finally {
    if (previousKey !== undefined) process.env.GEMINI_API_KEY = previousKey;
    await fs.writeFile(path.join(cwd, "release"), "").catch(() => {});
    await running?.catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
