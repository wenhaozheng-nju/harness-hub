import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCodexAdapter } from "../server/adapters/codex.mjs";
import { createCodexAppServer } from "../server/lib/codex-app-server.mjs";

const workspace = process.cwd();
const threadId = "fixture-native-thread";
const turnId = "fixture-native-turn";

function daemon({ loseAck = false, archived = false } = {}) {
  const thread = { id: threadId, cwd: workspace, status: { type: "idle" }, turns: [] };
  const clients = new Set();
  const calls = [];
  function broadcast(method, params) {
    for (const listener of clients) listener(method, params);
  }
  function finish(status = "completed") {
    const turn = thread.turns.at(-1);
    turn.status = status;
    thread.status = { type: "idle" };
    broadcast("turn/completed", { threadId, turn: structuredClone(turn) });
  }
  async function connectClient(_config, listener = () => {}) {
    clients.add(listener);
    return {
      async call(method, params = {}) {
        calls.push({ method, params });
        if (method === "thread/start") {
          assert.equal(params.ephemeral, false);
          assert.equal(params.approvalPolicy, "never");
          return { thread: structuredClone(thread) };
        }
        if (method === "thread/list") return { data: [structuredClone(thread)] };
        if (method === "thread/read" || method === "thread/resume") {
          assert.equal(params.threadId, threadId);
          return { thread: structuredClone(thread) };
        }
        if (method === "turn/start") {
          assert.equal(params.threadId, threadId);
          assert.equal(params.sandboxPolicy.type, "readOnly");
          assert.equal(params.approvalPolicy, "never");
          const turn = { id: turnId, status: "inProgress", items: [{
            id: "fixture-user", type: "userMessage", content: params.input,
          }] };
          thread.turns.push(turn);
          thread.status = { type: "active" };
          // Notifications can arrive before the acknowledgment.
          broadcast("item/completed", { threadId, turnId, item: turn.items[0] });
          if (loseAck) throw Object.assign(new Error("Response lost"), { statusCode: 504 });
          return { turn: structuredClone(turn) };
        }
        if (method === "turn/steer") {
          assert.equal(params.threadId, threadId);
          assert.equal(params.expectedTurnId, turnId);
          const turn = thread.turns.at(-1);
          const item = { id: "fixture-steer", type: "userMessage", content: params.input };
          turn.items.push(item);
          broadcast("item/completed", { threadId, turnId, item });
          return { turnId };
        }
        if (method === "turn/interrupt") {
          assert.deepEqual(params, { threadId, turnId });
          finish("interrupted");
          return {};
        }
        throw new Error("Unrecognized fixture method " + method);
      },
      close: () => clients.delete(listener),
      unexpectedClose: new Promise(() => {}),
    };
  }
  return {
    service: createCodexAppServer({
      config: { allowedRoots: [workspace] }, connectClient,
      resolveNativeId: async (id) => id,
      readArchived: async () => archived,
    }),
    connectClient, finish, broadcast, calls,
  };
}

test("a native client reads and steers the Hub's active Codex turn and no second turn is launched", async () => {
  const app = daemon();
  const native = await app.connectClient();
  const events = new EventEmitter();
  const seen = [];
  const started = once(events, "started");
  const pending = app.service.startTurn({
    runId: "fixture-run", cwd: workspace, prompt: "Start the fixture job.", mode: "read-only",
    inputImages: [{ filePath: path.join(workspace, "synthetic.png") }],
    onEvent(event) {
      seen.push(event);
      if (event.type === "turn.started") events.emit("started", event);
    },
  });
  const [kickoff] = await started;
  assert.equal(kickoff.session.nativeSessionId, threadId);
  assert.equal(kickoff.session.nativeResumeMode, "shared");
  assert.equal((await app.service.listSessions())[0].id, threadId);
  const read = await native.call("thread/read", { threadId, includeTurns: true });
  assert.equal(read.thread.turns.at(-1).id, turnId);
  assert.deepEqual(read.thread.turns[0].items[0].content, [
    { type: "text", text: "Start the fixture job.", text_elements: [] },
    { type: "localImage", path: path.join(workspace, "synthetic.png") },
  ]);
  await assert.rejects(app.service.startTurn({ runId: "other-hub-run", sessionId: threadId, prompt: "Second turn" }),
    { statusCode: 409 });
  await assert.rejects(app.service.startTurn({ runId: "native-id-reuse", sessionId: threadId, prompt: "Another turn" }),
    { statusCode: 409 });
  await native.call("turn/steer", { threadId, expectedTurnId: turnId,
    input: [{ type: "text", text: "Follow-up from the native client." }] });
  app.broadcast("item/agentMessage/delta", { threadId, turnId: "old-turn", itemId: "wrong", delta: "Stale" });
  app.broadcast("item/agentMessage/delta", { threadId, turnId, itemId: "reply", delta: "Synthetic answer" });
  const live = await app.service.getSessionDetail(threadId);
  assert.equal(live.session.status, "running");
  assert.equal(live.activeTurnId, turnId);
  assert.equal(live.messages.find(({ id }) => id === "fixture-steer")?.text, "Follow-up from the native client.");
  assert.equal(live.messages.find(({ id }) => id === "reply")?.text, "Synthetic answer");
  assert.ok(!live.messages.some(({ id }) => id === "wrong"));
  app.finish();
  assert.deepEqual(await pending, { sessionId: threadId, turnId, reply: "Synthetic answer" });
  assert.equal(seen.at(-1).type, "turn.completed");
  assert.equal(app.calls.filter(({ method }) => method === "turn/start").length, 1);
  native.close();
});

test("Codex does not retry an uncertain accepted turn or dispatch to an archived session", async () => {
  const offline = daemon({ loseAck: true });
  await assert.rejects(offline.service.startTurn({ cwd: workspace, prompt: "Send only once", mode: "read-only" }),
    { statusCode: 504 });
  assert.deepEqual(offline.calls.map(({ method }) => method), ["thread/start", "turn/start"]);
  await assert.rejects(offline.service.startTurn({ sessionId: threadId, prompt: "Try a follow-up" }), { statusCode: 409 });
  assert.equal(offline.calls.filter(({ method }) => method === "turn/start").length, 1);

  const archived = daemon({ archived: true });
  await assert.rejects(archived.service.startTurn({ sessionId: threadId, prompt: "Do not run" }), { statusCode: 409 });
  assert.equal(archived.calls.length, 0);
});

test("Hub shutdown detaches from a native Codex turn without interrupting the shared thread", async () => {
  const app = daemon();
  const events = new EventEmitter();
  const started = once(events, "started");
  const active = app.service.startTurn({
    runId: "detach-fixture", cwd: workspace, prompt: "Keep running", mode: "read-only",
    onEvent(event) { if (event.type === "turn.started") events.emit("started"); },
  });
  await started;
  assert.deepEqual(await app.service.interruptTurn({ runId: "detach-fixture", reason: "shutdown" }),
    { ok: false, detached: true });
  assert.equal((await active).detached, true);
  assert.equal(app.calls.filter(({ method }) => method === "turn/interrupt").length, 0);
  assert.equal((await app.service.getSessionDetail(threadId)).activeTurnId, turnId);
});

test("a configured public Codex adapter rejects non-local App Server endpoints before trying a CLI", async () => {
  const adapter = createCodexAdapter({
    config: { codexAppServerUrl: "ws://example.test:18700", codexBin: "/missing-codex-fixture" },
  });
  assert.equal(adapter.getDescriptor().name, "Codex App Server");
  await assert.rejects(adapter.startTurn({ prompt: "Should not leave the host" }), {
    statusCode: 503,
    message: /loopback/,
  });
});

test("Codex CLI publishes the real session ID before exit and prevents an overlapping Hub writer", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-cli-binding-"));
  const script = path.join(tmp, "codex-fixture");
  const marker = path.join(tmp, "continue");
  const trace = path.join(tmp, "args.jsonl");
  const filePath = path.join(tmp, "synthetic.png");
  const key = "cli-binding-fixture";
  await writeFile(script, `#!${process.execPath}
const fs = require("node:fs");
const directory = ${JSON.stringify(tmp)};
const marker = ${JSON.stringify(marker)};
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + "\\n");
let finished = false;
let poll;
const finish = () => {
  if (finished || !fs.existsSync(marker)) return;
  finished = true;
  clearInterval(poll);
  watcher.close();
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "CLI fixture complete." } }));
};
const watcher = fs.watch(directory, finish);
poll = setInterval(finish, 25);
console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(key)} }));
console.log(JSON.stringify({ type: "turn.started" }));
finish();
`, { mode: 0o700 });
  let pending;
  const adapter = createCodexAdapter({ config: { codexBin: script, codexHome: tmp, dataDir: tmp, allowedRoots: [tmp] } });
  try {
    const events = new EventEmitter();
    const start = once(events, "started");
    pending = adapter.startTurn({ runId: "local-cli-run", cwd: tmp, inputImages: [{ filePath }], onEvent(event) {
      if (event.type === "turn.started") events.emit("started", event);
    } });
    const [started] = await Promise.race([start, pending.then(() => { throw new Error("CLI fixture exited before start"); })]);
    assert.equal((await adapter.getSessionDetail(started.sessionId)).session.nativeSessionId, key);
    const native = await adapter.getSessionDetail(key);
    assert.equal(native.activeTurnId, started.turnId);
    assert.equal(native.session.nativeResumeMode, "after-turn");
    await assert.rejects(adapter.startTurn({ sessionId: started.sessionId, cwd: tmp, prompt: "Do not overlap" }),
      { statusCode: 409 });
    await writeFile(marker, "done");
    assert.equal((await pending).reply, "CLI fixture complete.");
    assert.equal((await adapter.startTurn({ sessionId: started.sessionId, cwd: tmp, prompt: "Resume", inputImages: [{ filePath }] })).reply,
      "CLI fixture complete.");
    const [createArgs, resumeArgs] = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(createArgs.slice(-4), ["--image", filePath, "--", ""]);
    assert.deepEqual(resumeArgs.slice(0, 2), ["exec", "resume"]);
    assert.deepEqual(resumeArgs.slice(-5), ["--image", filePath, "--", key, "Resume"]);
  } finally {
    await adapter.interruptTurn({ runId: "local-cli-run" });
    await pending?.catch(() => {});
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
