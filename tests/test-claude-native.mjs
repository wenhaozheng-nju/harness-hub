import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createClaudeAdapter } from "../server/adapters/claude.mjs";
import { writeFileAtomic } from "../server/lib/platform.mjs";

const attachId = "e38e6c45";
const nativeId = attachId + "-43ca-483a-ae82-8a50da6bb042";

async function fixture(t, { attach = false, config = {} } = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hub-claude-native-"));
  const claudeHome = path.join(tmp, "claude");
  const workDir = path.join(tmp, "work");
  const cli = path.join(tmp, "claude-fixture");
  const transcript = path.join(claudeHome, "projects", "sample-workspace", nativeId + ".jsonl");
  const agentState = path.join(tmp, "agent.json");
  const invocationFile = path.join(tmp, "invocations.jsonl");
  const imageInputFile = path.join(tmp, "image-input.jsonl");
  const releaseFile = path.join(tmp, "release");
  t.after(async () => {
    await fs.writeFile(releaseFile, "").catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await fs.mkdir(workDir);
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(cli, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const trace = ${JSON.stringify(invocationFile)};
const state = ${JSON.stringify(agentState)};
const release = ${JSON.stringify(releaseFile)};
const sessionId = ${JSON.stringify(nativeId)};
const shortId = ${JSON.stringify(attachId)};
const transcript = ${JSON.stringify(transcript)};
if (args.includes("--help")) { console.log("    --input-format <format>"); process.exit(0); }
fs.appendFileSync(trace, JSON.stringify(args) + "\\n");
if (args[0] === "agents") {
  process.stdout.write(fs.existsSync(state) ? fs.readFileSync(state, "utf8") : "[]");
} else if (args[0] === "--bg") {
  fs.writeFileSync(state, JSON.stringify([{ id: shortId, sessionId, state: "working", kind: "background" }]));
  fs.writeFileSync(transcript, JSON.stringify({
    uuid: "initial-user", sessionId, cwd: process.cwd(), type: "user", message: { role: "user", content: args.at(-1) }
  }) + "\\n");
  console.log("backgrounded · " + shortId + "\\n  claude attach " + shortId);
} else {
  if (args.includes("--input-format")) fs.writeFileSync(${JSON.stringify(imageInputFile)}, fs.readFileSync(0));
  const chosen = args[args.indexOf("--session-id") + 1];
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: chosen }));
  const interval = setInterval(() => {
    if (!fs.existsSync(release)) return;
    clearInterval(interval);
    console.log(JSON.stringify({ type: "result", session_id: chosen, result: "Synthetic response." }));
  }, 20);
}
`, { mode: 0o700 });
  const adapter = createClaudeAdapter({ config: {
    stateDir: path.join(tmp, "state"), claudeHome, claudeBin: cli,
    claudeNativeAttach: attach, claudeNativePollMs: 20, ...config,
  } });
  return { adapter, claudeHome, workDir, transcript, agentState, invocationFile, imageInputFile, releaseFile };
}

function waitForStart(adapter, params) {
  let resolveStarted;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  const events = [];
  const done = adapter.startTurn({ ...params, onEvent(event) {
    events.push(event);
    if (event.type === "turn.started") resolveStarted(event);
  } });
  return { started: Promise.race([
    started,
    done.then(() => { throw new Error("Claude run ended before emitting turn.started"); }),
  ]), done, events };
}

test("Claude print mode passes image-only content as a user message on stdin", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(f.releaseFile, "");
  const inputImages = [{ mimeType: "image/png", data: "c3ludGhldGlj" }];
  const run = waitForStart(f.adapter, { cwd: f.workDir, inputImages });
  const started = await run.started;
  assert.equal((await run.done).reply, "Synthetic response.");
  const input = JSON.parse(await fs.readFile(f.imageInputFile, "utf8"));
  const detail = await f.adapter.getSessionDetail(started.sessionId);
  assert.equal(input.session_id, detail.session.nativeSessionId);
  assert.deepEqual(input.message, { role: "user", content: [{
    type: "image", source: { type: "base64", media_type: "image/png", data: "c3ludGhldGlj" },
  }] });
  const args = JSON.parse(await fs.readFile(f.invocationFile, "utf8"));
  assert.ok(args.includes("stream-json"));
  assert.ok(!args.includes(inputImages[0].data));
});

test("Claude background mode rejects new image turns before spawning", async (t) => {
  const f = await fixture(t, { attach: true });
  await assert.rejects(f.adapter.startTurn({ cwd: f.workDir, inputImages: [{ mimeType: "image/png", data: "c3ludGhldGlj" }] }),
    { statusCode: 415, message: /background sessions/ });
  await assert.rejects(fs.stat(f.invocationFile), { code: "ENOENT" });
});

test("Claude background start binds the daemon UUID before emitting turn.started", async (t) => {
  const f = await fixture(t, { attach: true });
  const run = waitForStart(f.adapter, { cwd: f.workDir, prompt: "Start the synthetic task", reasoningEffort: "high" });
  const start = await run.started;
  const detail = await f.adapter.getSessionDetail(nativeId);
  assert.equal(detail.session.id, start.sessionId);
  assert.equal(detail.session.nativeSessionId, nativeId);
  assert.equal(detail.session.nativeAttachId, attachId);
  assert.equal(detail.session.nativeResumeMode, "shared");
  assert.equal(detail.session.nativeDesktopCommand, undefined);
  assert.equal(detail.activeTurnId, start.turnId);
  assert.equal(detail.canReply, false);
  await assert.rejects(f.adapter.startTurn({ sessionId: nativeId, prompt: "Competing Hub resume" }), { statusCode: 409 });
  // The attached daemon owns the transcript and can receive another native reply.
  await fs.appendFile(f.transcript, [
    { type: "assistant", uuid: "a1", message: { role: "assistant", content: "Synthetic original response." } },
    { type: "user", uuid: "u2", message: { role: "user", content: "Native follow-up" } },
    { type: "assistant", uuid: "a2", message: { role: "assistant", content: "Native answer." } },
  ].map((row) => JSON.stringify({ ...row, sessionId: nativeId, cwd: f.workDir }) + "\n").join(""));
  await writeFileAtomic(
    f.agentState,
    JSON.stringify([{ id: attachId, sessionId: nativeId, state: "done", kind: "background" }])
  );
  assert.equal((await run.done).reply, "Synthetic original response.");
  assert.equal((await f.adapter.getSessionDetail(start.sessionId)).messages.at(-1).text, "Native answer.");
  assert.equal((await f.adapter.listSessions()).length, 1);
  const invocations = (await fs.readFile(f.invocationFile, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(invocations.filter((args) => args[0] === "--bg").length, 1);
  const background = invocations.find((args) => args[0] === "--bg");
  assert.equal(background[background.indexOf("--permission-mode") + 1], "default");
  assert.equal(background[background.indexOf("--effort") + 1], "high");
  assert.equal(invocations.some((args) => args.includes("--resume")), false);
});

test("print mode binds the intended native UUID and refuses concurrent Hub resumes", async (t) => {
  const f = await fixture(t);
  const run = waitForStart(f.adapter, { cwd: f.workDir, prompt: "Synthetic task" });
  const start = await run.started;
  const before = await f.adapter.getSessionDetail(start.sessionId);
  assert.match(before.session.nativeSessionId, /^[a-f0-9-]{36}$/);
  assert.equal(before.session.nativeResumeMode, "after-turn");
  assert.equal(before.session.nativeDesktopCommand, "claude --desktop --resume " + before.session.nativeSessionId);
  await assert.rejects(f.adapter.startTurn({ sessionId: before.session.nativeSessionId, prompt: "Concurrent" }), { statusCode: 409 });
  await fs.writeFile(f.releaseFile, "");
  assert.equal((await run.done).reply, "Synthetic response.");
  const first = JSON.parse((await fs.readFile(f.invocationFile, "utf8")).trim().split(/\r?\n/)[0]);
  assert.equal(first[first.indexOf("--session-id") + 1], before.session.nativeSessionId);
  assert.equal(first[first.indexOf("--permission-mode") + 1], "default");
});

test("Claude print mode passes explicit bypassPermissions and reasoning effort without changing the default", async (t) => {
  const f = await fixture(t);
  assert.equal(f.adapter.getDescriptor().defaultMode, "default");
  assert.ok(f.adapter.getDescriptor().safeModes.includes("bypassPermissions"));
  await assert.rejects(f.adapter.startTurn({ cwd: f.workDir, prompt: "Invalid effort", reasoningEffort: "maximum" }), { statusCode: 400 });
  await fs.writeFile(f.releaseFile, "");
  const result = await f.adapter.startTurn({ cwd: f.workDir, prompt: "Synthetic task", title: "Synthetic title", mode: "bypassPermissions", reasoningEffort: "xhigh" });
  const args = JSON.parse(await fs.readFile(f.invocationFile, "utf8"));
  assert.equal(args[args.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.equal(args[args.indexOf("--effort") + 1], "xhigh");
  assert.equal(args[args.indexOf("--name") + 1], "Synthetic title");
  assert.equal((await f.adapter.getSessionDetail(result.sessionId)).session.reasoningEffort, "xhigh");
});

test("an explicit host full-access opt-in becomes the Claude default and explicit plan wins", async (t) => {
  const f = await fixture(t, { config: { claudeAllowFullAccess: true } });
  assert.equal(f.adapter.getDescriptor().defaultMode, "bypassPermissions");
  await fs.writeFile(f.releaseFile, "");
  await f.adapter.startTurn({ cwd: f.workDir, prompt: "Synthetic default work" });
  await f.adapter.startTurn({ cwd: f.workDir, prompt: "Synthetic plan", mode: "plan" });
  const invocations = (await fs.readFile(f.invocationFile, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(invocations.map((argv) => argv[argv.indexOf("--permission-mode") + 1]), ["bypassPermissions", "plan"]);
});

test("a live native Claude session is never resumed in another CLI process", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(f.transcript, JSON.stringify({ type: "user", sessionId: nativeId, cwd: f.workDir,
    message: { role: "user", content: "Synthetic native prompt" } }) + "\n");
  const sessions = path.join(f.claudeHome, "sessions");
  await fs.mkdir(sessions);
  await fs.writeFile(path.join(sessions, process.pid + ".json"), JSON.stringify({ sessionId: nativeId, pid: process.pid }));
  await assert.rejects(f.adapter.startTurn({ sessionId: nativeId, prompt: "Concurrent resume" }), { statusCode: 409 });
  await assert.rejects(fs.stat(f.invocationFile), { code: "ENOENT" });
});

test("Hub shutdown detaches its monitor without stopping the native agent", async (t) => {
  const f = await fixture(t, { attach: true });
  const run = waitForStart(f.adapter, { cwd: f.workDir, runId: "detach-fixture", prompt: "Synthetic shutdown task" });
  const start = await run.started;
  assert.deepEqual(await f.adapter.interruptTurn({ runId: "detach-fixture", reason: "shutdown" }),
    { ok: false, detached: true });
  assert.deepEqual(await run.done, { sessionId: start.sessionId, turnId: start.turnId, detached: true });
  assert.equal((await f.adapter.getSessionDetail(nativeId)).session.nativeAttachId, attachId);
  assert.equal(run.events.some((event) => ["turn.completed", "turn.interrupted", "turn.error"].includes(event.type)), false);
  const invocations = (await fs.readFile(f.invocationFile, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(invocations.some((args) => args[0] === "stop"), false);
});
