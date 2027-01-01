import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createClaudeAdapter } from "../server/adapters/claude.mjs";
import { createAdapterRegistry } from "../server/adapters/registry.mjs";
import { createHubServer } from "../server/index.mjs";
import { createInteractionStore } from "../server/lib/interactions.mjs";
import { writeFileAtomic } from "../server/lib/platform.mjs";

const attachId = "e38e6c45";
const nativeId = attachId + "-43ca-483a-ae82-8a50da6bb042";

async function fixture(t, { attach = false, config = {}, streamReply = false, terminalResult = { result: "Synthetic response." }, interactions } = {}) {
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
  if (process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS !== "1") process.exit(13);
  if (args.includes("--input-format")) fs.writeFileSync(${JSON.stringify(imageInputFile)}, fs.readFileSync(0));
  const chosen = args[args.indexOf("--session-id") + 1];
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: chosen }));
  const interval = setInterval(() => {
    if (!fs.existsSync(release)) return;
    clearInterval(interval);
    if (${JSON.stringify(streamReply)}) {
      const write = (event) => console.log(JSON.stringify({ session_id: chosen, ...event }));
      const messageId = "fixture-message";
      const stream = (event) => write({ type: "stream_event", api_message_id: messageId, event });
      stream({ type: "message_start", message: { id: messageId, content: [] } });
      stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
      stream({ type: "content_block_stop", index: 0 });
      stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Synthetic " } });
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "response." } });
      write({ type: "assistant", message: { id: messageId, content: [{ type: "text", text: "Synthetic response." }] } });
      stream({ type: "content_block_stop", index: 1 });
      stream({ type: "message_stop" });
    }
    console.log(JSON.stringify({ type: "result", session_id: chosen, ...${JSON.stringify(terminalResult)} }));
  }, 20);
}
`, { mode: 0o700 });
  const adapter = createClaudeAdapter({ interactions, config: {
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

test("Claude print mode emits one reply when a streamed text block arrives again as a singleton", async (t) => {
  const { adapter, workDir, releaseFile } = await fixture(t, { streamReply: true });
  const run = waitForStart(adapter, { cwd: workDir, prompt: "Say hello" });
  await run.started;
  await fs.writeFile(releaseFile, "");
  await run.done;
  const deltas = run.events.filter((event) => event.type === "message.delta" && event.role === "assistant");
  assert.deepEqual(deltas.map((event) => event.delta), ["Synthetic ", "response."]);
  assert.equal(deltas.at(-1).text, "Synthetic response.");
});

test("Claude print mode reports an empty native result as a failed turn even when the CLI exits normally", async (t) => {
  const diagnostic = "[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=tool_use";
  const { adapter, workDir, releaseFile } = await fixture(t, {
    terminalResult: { subtype: "error_during_execution", is_error: true, errors: [diagnostic] },
  });
  const run = waitForStart(adapter, { cwd: workDir, prompt: "Say hello" });
  await run.started;
  await fs.writeFile(releaseFile, "");
  await assert.rejects(run.done, /received no model reply/);
  const failures = run.events.filter((event) => event.type === "turn.error");
  assert.equal(failures.length, 1);
  assert.ok(failures[0].error.includes(diagnostic));
  assert.equal(run.events.some((event) => event.type === "turn.completed"), false);
});

test("Claude print mode requires visible output for a native success", async (t) => {
  const { adapter, workDir, releaseFile } = await fixture(t, {
    terminalResult: { subtype: "success", is_error: false, result: " " },
  });
  const run = waitForStart(adapter, { cwd: workDir, prompt: "Run the next step" });
  await run.started;
  await fs.writeFile(releaseFile, "");
  await assert.rejects(run.done, /received no model reply/);
  assert.equal(run.events.filter((event) => event.type === "turn.error").length, 1);
  assert.equal(run.events.some((event) => event.type === "turn.completed"), false);
});

test("Claude workbench history keeps native user messages through a long trace", async (t) => {
  const f = await fixture(t);
  const realUser = (uuid, content, extra = {}) => ({ type: "user", uuid, message: { role: "user", content }, ...extra });
  const rows = [
    realUser("first-user", "Start the conversation"),
    { type: "assistant", uuid: "first-answer", message: { role: "assistant", content: "Initial response" } },
    realUser("compact", "Internal recap", { isCompactSummary: true }),
    realUser("meta", "Internal metadata", { isMeta: true }),
    realUser("task-status", "Background task result", { origin: { kind: "task-notification" } }),
    realUser("latest-user", "Run the next step"),
    ...Array.from({ length: 181 }, (_, i) => ({
      type: "assistant", uuid: `trace-${i}`, message: { role: "assistant", content: [
        { type: "thinking", thinking: `Thought ${i} ${"x".repeat(8600)}` },
      ] },
    })),
  ];
  await fs.writeFile(f.transcript, rows.map((row) => JSON.stringify({
    ...row, sessionId: nativeId, cwd: f.workDir,
  })).join("\n") + "\n");
  assert.ok((await fs.stat(f.transcript)).size > 1_500_000);
  const dataDir = path.join(f.workDir, "hub");
  const snapshot = { localHarnesses: [], apps: [], lanPeers: [] };
  const discovery = {
    getSnapshot: () => snapshot, discoverAll: async () => snapshot,
    getConnectedNodes: () => [], onChange: () => () => {},
    start: async () => {}, stop: async () => {},
  };
  const adapters = createAdapterRegistry({ config: { stateDir: dataDir, claudeHome: f.claudeHome }, discovery });
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, mdns: false, noMdns: true, dataDir, discovery, adapters,
  });
  t.after(() => hub.close());
  for (const limit of [80, 160, 180, "all"]) {
    const response = await fetch(`${hub.url}/api/sessions/claude/${nativeId}?limit=${limit}`);
    assert.equal(response.status, 200);
    const { messages, hasMoreMessages, totalMessageCount } = await response.json();
    assert.deepEqual(messages.filter(({ role }) => role === "user").map(({ id }) => id), ["first-user", "latest-user"]);
    assert.equal(messages.length, limit === "all" ? 184 : limit);
    assert.equal(totalMessageCount, 184);
    assert.equal(hasMoreMessages, limit !== "all");
  }
});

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
  assert.equal(input.uuid, started.nativeInputId);
  assert.equal(input.uuid, detail.messages.find(({ role }) => role === "user").id);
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

test("The local Claude adapter continues and steers a verified Claude Desktop session", {
  skip: process.platform !== "darwin", timeout: 12000,
}, async (t) => {
  const interactions = createInteractionStore();
  const f = await fixture(t, { interactions });
  const registry = path.join(f.claudeHome, "sessions");
  await fs.mkdir(registry, { mode: 0o700 });
  const socketDir = await fs.mkdtemp("/tmp/hh-ccd-");
  const inboxDir = path.join(socketDir, "cc-socks");
  await fs.mkdir(inboxDir, { mode: 0o700 });
  const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(worker, "spawn");
  const socketPath = path.join(inboxDir, worker.pid + ".sock");
  const procStart = execFileSync("/bin/ps", ["-ww", "-p", String(worker.pid), "-o", "lstart="], {
    encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
  }).trim();
  const hostSessionId = "local_" + randomUUID();
  const register = (status, promptedAt) => writeFileAtomic(path.join(registry, worker.pid + ".json"), JSON.stringify({
    sessionId: nativeId, pid: worker.pid, procStart, pidDomain: process.platform, kind: "interactive",
    hostSessionId, entrypoint: "claude-desktop-3p", messagingSocketPath: socketPath, peerProtocol: 1,
    status, promptedAt, startedAt: 1, statusUpdatedAt: Date.now(),
  }), { mode: 0o600 });
  const append = (row) => fs.appendFile(f.transcript, JSON.stringify({
    sessionId: nativeId, cwd: f.workDir, entrypoint: "claude-desktop-3p", timestamp: new Date().toISOString(), ...row,
  }) + "\n");
  const key = "4".repeat(32);
  await fs.writeFile(path.join(registry, worker.pid + "." + createHash("sha256").update(socketPath).digest("hex") + ".key"),
    JSON.stringify({ peerToken: key, procStart, pidDomain: process.platform }), { mode: 0o600 });
  const input = "Prompt from Hub";
  const observed = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let data = "";
    socket.on("data", (buffer) => { data += buffer; });
    socket.on("end", async () => {
      socket.end();
      if (!data.trim()) return;
      const [auth, message] = data.trim().split("\n").map(JSON.parse);
      assert.deepEqual(auth, { type: "auth", token: key });
      assert.equal(message.session_id, nativeId);
      observed.push(message);
      if (message.message.content === input) {
        const id = randomUUID();
        await register("busy", Date.now());
        await append({ type: "user", uuid: id, isMeta: true, origin: { kind: "peer", msg_id: message.msg_id },
          message: { role: "user", content: input } });
        await append({ type: "assistant", uuid: randomUUID(), parentUuid: id, message: {
          role: "assistant", model: "sonnet", stop_reason: "end_turn",
          content: [{ type: "text", text: "Desktop answered" }],
        } });
        await register("idle");
      }
    });
  });
  t.after(async () => {
    f.adapter.stopObserver();
    await new Promise(resolve => server.close(resolve));
    const exited = once(worker, "exit");
    worker.kill("SIGTERM");
    await exited;
    await fs.rm(socketDir, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, "listening");
  await fs.chmod(socketPath, 0o600);
  await append({ type: "user", uuid: randomUUID(), permissionMode: "auto", message: { role: "user", content: "Desktop prompt" } });
  await register("idle");
  const idle = await f.adapter.getSessionDetail(nativeId);
  assert.equal(idle.canReply, true);
  assert.equal(idle.session.nativeDesktopUrl, "claude://resume?session=" + nativeId);
  assert.equal(idle.session.nativeDesktopConnected, true);
  assert.equal(idle.messages[0].text, "Desktop prompt");
  await assert.rejects(f.adapter.startTurn({ sessionId: nativeId, prompt: "Plan this", claudeMode: "plan" }), { statusCode: 409 });

  const run = waitForStart(f.adapter, { sessionId: nativeId, prompt: input });
  await run.started;
  assert.equal((await run.done).reply, "Desktop answered");
  const synced = await f.adapter.getSessionDetail(nativeId);
  assert.deepEqual(synced.messages.map(row => row.text), ["Desktop prompt", input, "Desktop answered"]);
  await register("busy", Date.now());
  const active = await f.adapter.getSessionDetail(nativeId);
  assert.equal(active.canSteer, true);
  await assert.rejects(f.adapter.steerTurn({
    sessionId: nativeId, expectedTurnId: active.activeTurnId + "-stale", prompt: "Stale"
  }), { statusCode: 409 });
  const result = await f.adapter.steerTurn({ sessionId: nativeId, expectedTurnId: active.activeTurnId, prompt: "Insert text" });
  assert.equal(result.delivery, "pending");
  assert.deepEqual(observed.map(frame => frame.message.content), [input, "Insert text"]);

  const questionsSocket = path.join(socketDir, "questions.sock");
  const previous = process.env.HARNESS_HUB_CLAUDE_QUESTIONS_SOCKET;
  process.env.HARNESS_HUB_CLAUDE_QUESTIONS_SOCKET = questionsSocket;
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_HUB_CLAUDE_QUESTIONS_SOCKET;
    else process.env.HARNESS_HUB_CLAUDE_QUESTIONS_SOCKET = previous;
  });
  f.adapter.startObserver({ hasSessionViewer: (harness, id) => harness === "claude" && id === synced.session.id });
  const events = [];
  const requested = new Promise((resolve) => interactions.subscribe((event) => {
    events.push(event);
    if (event.type === "interaction.requested") resolve(event.interaction);
  }));
  const hook = spawn(process.execPath, [new URL("../scripts/claude-desktop-question-hook.mjs", import.meta.url).pathname, questionsSocket]);
  const finished = once(hook, "close");
  let hookReply = "";
  hook.stdout.on("data", (data) => { hookReply += data; });
  const questionInput = { questions: [{ question: "Pick one", options: [{ label: "Cobalt", value: "cobalt-id" }] }] };
  hook.stdin.end(JSON.stringify({ session_id: nativeId, tool_use_id: "public-question",
    hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: questionInput }));
  const card = await requested;
  assert.equal(card.sessionId, synced.session.id);
  assert.equal(card.runId, "");
  const options = { requestId: card.requestId, body: { answers: { q1: { answers: ["cobalt-id"] } } } };
  assert.equal((await f.adapter.respondToInteraction({ ...options, sessionId: randomUUID() })).notFound, true);
  assert.equal((await f.adapter.respondToInteraction({ ...options, sessionId: card.sessionId })).ok, true);
  assert.deepEqual(await finished, [0, null]);
  assert.deepEqual(JSON.parse(hookReply).hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "allow",
    updatedInput: { ...questionInput, answers: { "Pick one": "cobalt-id" } } });
  assert.equal(events.at(-1).type, "interaction.resolved");
});

test("Claude mergeHubWithNative preserves newer Hub replies over longer older native transcripts", async (t) => {
  const f = await fixture(t);
  const claudeProjectsDir = path.join(f.claudeHome, "projects", "sample-workspace");
  const hubStoreDir = path.join(path.dirname(f.claudeHome), "state", "sessions", "claude");
  await fs.mkdir(claudeProjectsDir, { recursive: true });
  await fs.mkdir(hubStoreDir, { recursive: true });

  const sid = "claude_reopen_merge";
  const t1 = Date.now() - 10_000;
  const t2 = Date.now() - 1_000;
  await fs.writeFile(
    f.transcript,
    [
      JSON.stringify({
        type: "user",
        uuid: "u-nat-1",
        sessionId: nativeId,
        cwd: f.workDir,
        timestamp: new Date(t1).toISOString(),
        message: { role: "user", content: "Turn 1 prompt" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-nat-1",
        sessionId: nativeId,
        cwd: f.workDir,
        timestamp: new Date(t1 + 400).toISOString(),
        message: {
          role: "assistant",
          model: "sonnet",
          content: [
            { type: "thinking", thinking: "Turn 1 reasoning" },
            { type: "tool_use", id: "tool_1", name: "Bash", input: { cmd: "ls" } },
            { type: "tool_use", id: "tool_2", name: "Read", input: { file: "a.txt" } },
            { type: "text", text: "Turn 1 reply" },
          ],
        },
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  await fs.utimes(f.transcript, new Date(t1), new Date(t1));
  await fs.writeFile(
    path.join(hubStoreDir, sid + ".json"),
    JSON.stringify({
      session: {
        id: sid,
        harness: "claude",
        title: "Turn 1 prompt",
        preview: "Turn 2 latest reply",
        cwd: f.workDir,
        model: "sonnet",
        status: "idle",
        createdAtMs: t1,
        updatedAtMs: t2,
      },
      cliSessionId: nativeId,
      messages: [
        { id: "u-hub-1", role: "user", text: "Turn 1 prompt", status: "completed", createdAtMs: t1 },
        { id: "a-hub-1", role: "assistant", text: "Turn 1 reply", status: "completed", createdAtMs: t1 + 400 },
        { id: "u-hub-2", role: "user", text: "Turn 2 prompt", status: "completed", createdAtMs: t2 - 300 },
        { id: "a-hub-2", role: "assistant", text: "Turn 2 latest reply", status: "completed", createdAtMs: t2 },
      ],
    }),
    "utf8"
  );

  const detail = await f.adapter.getSessionDetail(sid, { limit: "all" });
  assert.equal(detail.session.preview, "Turn 2 latest reply");
  assert.equal(detail.session.updatedAtMs, t2);
  assert.deepEqual(
    detail.messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => [m.role, m.text]),
    [
      ["user", "Turn 1 prompt"],
      ["assistant", "Turn 1 reply"],
      ["user", "Turn 2 prompt"],
      ["assistant", "Turn 2 latest reply"],
    ]
  );
  assert.equal(detail.messages.filter((m) => m.role === "tool" || m.role === "reasoning").length, 3);

  // Even if native flushes only Turn 2's user line later (bumping mtimeMs), Hub's Turn 2 reply stays intact.
  await fs.appendFile(
    f.transcript,
    JSON.stringify({
      type: "user",
      uuid: "u-nat-2",
      sessionId: nativeId,
      cwd: f.workDir,
      timestamp: new Date(t2 + 50).toISOString(),
      message: { role: "user", content: "Turn 2 prompt" },
    }) + "\n",
    "utf8"
  );
  const detailAfterUserFlush = await f.adapter.getSessionDetail(sid, { limit: "all" });
  assert.equal(detailAfterUserFlush.session.preview, "Turn 2 latest reply");
  assert.equal(detailAfterUserFlush.messages.at(-1).text, "Turn 2 latest reply");
  assert.equal(detailAfterUserFlush.messages.filter((m) => m.text === "Turn 2 prompt").length, 1);
});
