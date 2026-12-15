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

function daemon({ loseAck = false, archived = false, sandboxType = "readOnly", nativeModel } = {}) {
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
  async function connectClient(_config, listener = () => {}, { passive = false } = {}) {
    clients.add(listener);
    return {
      async call(method, params = {}) {
        calls.push({ method, params, passive });
        if (method === "model/list") return { data: [{ model: "fixture-native-model", supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }, { reasoningEffort: "ultra" }] }] };
        if (method === "thread/start") {
          assert.equal(params.ephemeral, false);
          assert.equal(params.approvalPolicy, "never");
          return { thread: structuredClone(thread), model: params.model || "fixture-native-model", reasoningEffort: "medium" };
        }
        if (method === "thread/list") return { data: [structuredClone(thread)] };
        if (method === "thread/read" || method === "thread/resume") {
          assert.equal(params.threadId, threadId);
          return { thread: structuredClone(thread), ...(nativeModel ? { model: nativeModel } : {}) };
        }
        if (method === "thread/name/set") {
          assert.equal(params.threadId, threadId);
          thread.name = params.name;
          broadcast("thread/name/updated", { threadId, threadName: params.name });
          return {};
        }
        if (method === "turn/start") {
          assert.equal(params.threadId, threadId);
          assert.equal(params.sandboxPolicy.type, sandboxType);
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
    clientCount: () => clients.size,
  };
}

test("native Codex resume validates effort against its actual model before sending the turn", async () => {
  const app = daemon({ nativeModel: "fixture-native-model" });
  const checked = [];
  await assert.rejects(app.service.startTurn({
    sessionId: threadId,
    prompt: "Validate this effort",
    reasoningEffort: "max",
    validateReasoningEffort(model, effort) {
      checked.push([model, effort]);
      throw Object.assign(new Error("Unsupported by native model"), { statusCode: 400 });
    },
  }), { statusCode: 400 });
  assert.deepEqual(checked, [["fixture-native-model", "max"]]);
  assert.ok(!app.calls.some(({ method }) => method === "turn/start"));
});

test("native App Server carries advertised extra-high effort and explicitly chosen full access", async () => {
  const app = daemon({ sandboxType: "dangerFullAccess" });
  const { data } = await app.service.listModels();
  assert.deepEqual(data[0].supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort), ["xhigh", "ultra"]);
  const events = new EventEmitter();
  const starting = once(events, "started");
  const pending = app.service.startTurn({
    cwd: workspace, prompt: "Fixture policy", mode: "danger-full-access", reasoningEffort: "xhigh",
    onEvent(event) { if (event.type === "turn.started") events.emit("started", event); },
  });

  const [started] = await starting;
  assert.equal(started.session.reasoningEffort, "xhigh");
  app.finish();
  await pending;
  const thread = app.calls.find(({ method }) => method === "thread/start").params;
  const turn = app.calls.find(({ method }) => method === "turn/start").params;
  assert.equal(thread.sandbox, "danger-full-access");
  assert.deepEqual(turn.sandboxPolicy, { type: "dangerFullAccess" });
  assert.equal(turn.effort, "xhigh");
});

test("native App Server uses the thread default model in a new collaboration mode", async () => {
  const app = daemon();
  const events = new EventEmitter();
  const starting = once(events, "started");
  const pending = app.service.startTurn({
    cwd: workspace, prompt: "Plan the review", mode: "read-only", collaborationMode: "plan", networkAccess: false,
    onEvent(event) { if (event.type === "turn.started") events.emit("started"); },
  });
  await starting;
  app.finish();
  await pending;
  const { params } = app.calls.find(({ method }) => method === "turn/start");
  assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.deepEqual(params.collaborationMode, {
    mode: "plan",
    settings: { model: "fixture-native-model", reasoning_effort: "medium", developer_instructions: null },
  });
});

test("Codex refuses invalid collaboration settings and does not silently drop plan on CLI", async (t) => {
  const app = daemon();
  for (const options of [
    { collaborationMode: ["plan"] },
    { collaborationMode: "plan", model: ["fixture-native-model"] },
  ]) {
    await assert.rejects(app.service.startTurn({
      cwd: workspace, prompt: "Plan the review", mode: "read-only", ...options,
      onEvent(event) { if (event.type === "turn.started") app.finish(); },
    }), { statusCode: 400 });
  }
  assert.deepEqual(app.calls, []);

  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-cli-plan-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const cli = createCodexAdapter({ config: { codexHome: tmp, codexBin: path.join(tmp, "missing-codex") } });
  await assert.rejects(cli.startTurn({
    cwd: tmp, prompt: "Plan the review", collaborationMode: "plan", mode: "read-only",
  }), { statusCode: 415 });
});

test("Codex App Server rejects a non-isolated sandbox when tool networking must be disabled", async () => {
  const app = daemon({ sandboxType: "dangerFullAccess" });
  await assert.rejects(app.service.startTurn({
    cwd: workspace, prompt: "Review using cached data", mode: "danger-full-access", networkAccess: false,
    onEvent(event) { if (event.type === "turn.started") app.finish(); },
  }), { statusCode: 415 });
  assert.deepEqual(app.calls, []);
});

test("Codex CLI reads only advertised levels and does not expose a LAN full mode without opt-in", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-cli-models-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await writeFile(path.join(tmp, "config.toml"), 'model = "fixture-codex"\nmodel_reasoning_effort = "ultra"\n');
  await writeFile(path.join(tmp, "models_cache.json"), JSON.stringify({ models: [
    { slug: "fixture-codex", supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }, { effort: "ultra" }] },
    { slug: "fixture-limited", supported_reasoning_levels: [{ effort: "low" }] },
    { slug: "fixture-hidden", visibility: "hide" },
  ] }));
  await writeFile(path.join(tmp, "model_catalog.compat.json"), JSON.stringify({ models: [
    { slug: "fixture-compat", supported_reasoning_levels: [{ effort: "ultra" }] },
  ] }));
  const local = createCodexAdapter({ config: { codexHome: tmp, host: "127.0.0.1" } });
  assert.equal(local.getDescriptor().defaultMode, "workspace-write");
  assert.ok(local.getDescriptor().safeModes.includes("danger-full-access"));
  assert.deepEqual((await local.listModels()).map(({ id, efforts, defaultEffort }) => [id, efforts, defaultEffort]), [
    ["fixture-codex", ["low", "xhigh", "ultra"], "ultra"], ["fixture-limited", ["low"], undefined],
    ["fixture-compat", ["ultra"], undefined],
  ]);
  const lan = createCodexAdapter({ config: { codexHome: tmp, host: "0.0.0.0", codexAllowFullAccess: false } });
  assert.ok(!lan.getDescriptor().safeModes.includes("danger-full-access"));
  await assert.rejects(lan.startTurn({ mode: "danger-full-access", prompt: "Fixture blocked" }), { statusCode: 403 });
});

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

test("focused Codex clients follow a native turn, steer its exact ID, and see native rename", async () => {
  const app = daemon();
  const native = await app.connectClient();
  const watched = new EventEmitter();
  const dispose = app.service.watchSession(threadId, () => watched.emit("change"));
  const deadline = AbortSignal.timeout(2500);
  const initialNotice = once(watched, "change", { signal: deadline });
  const keepAlive = setTimeout(() => {}, 2500);
  try {
    await initialNotice;
    await native.call("turn/start", {
      threadId, approvalPolicy: "never", sandboxPolicy: { type: "readOnly" },
      input: [{ type: "text", text: "Externally started" }],
    });
    const notice = once(watched, "change", { signal: deadline });
    app.broadcast("item/agentMessage/delta", { threadId, turnId, itemId: "native-live", delta: "External reply" });
    app.broadcast("item/agentMessage/delta", { threadId: "other-thread", turnId, itemId: "leak", delta: "Hidden" });
    await notice;
    const active = await app.service.getSessionDetail(threadId);
    assert.equal(active.activeTurnId, turnId);
    assert.equal(active.messages.find((item) => item.id === "native-live")?.text, "External reply");
    assert.equal(active.messages.some((item) => item.id === "leak"), false);
    await assert.rejects(app.service.steerTurn({ sessionId: threadId, expectedTurnId: "wrong-turn", prompt: "Ignore" }), { statusCode: 409 });
    assert.deepEqual(await app.service.steerTurn({
      sessionId: threadId, expectedTurnId: turnId, prompt: "Refine the external turn",
    }), { sessionId: threadId, turnId });
    assert.deepEqual(await app.service.renameSession(threadId, "Renamed from Hub"), { ok: true, title: "Renamed from Hub" });
    assert.equal((await native.call("thread/read", { threadId })).thread.name, "Renamed from Hub");
    await native.call("thread/name/set", { threadId, name: "Renamed from native client" });
    assert.equal((await app.service.getSessionDetail(threadId)).session.title, "Renamed from native client");
    app.finish();
    assert.equal((await app.service.getSessionDetail(threadId)).activeTurnId, null);
    assert.deepEqual(app.calls.filter(({ method }) => method === "turn/steer").map(({ params, passive }) => [params.expectedTurnId, passive]), [[turnId, true]]);
    assert.equal(app.calls.filter(({ method }) => method === "turn/start").length, 1);
    assert.ok(app.calls.some(({ method, passive }) => method === "thread/resume" && passive));
  } finally {
    clearTimeout(keepAlive);
    dispose();
    native.close();
  }
  assert.equal(app.clientCount(), 0);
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
    pending = adapter.startTurn({ runId: "local-cli-run", cwd: tmp, reasoningEffort: "ultra", inputImages: [{ filePath }], onEvent(event) {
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
    assert.equal((await adapter.startTurn({ sessionId: started.sessionId, cwd: tmp, prompt: "Resume", mode: "danger-full-access", inputImages: [{ filePath }] })).reply,
      "CLI fixture complete.");
    const [createArgs, resumeArgs] = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(createArgs.slice(-4), ["--image", filePath, "--", "Please describe the attached images."]);
    assert.deepEqual(createArgs.slice(0, 4), ["exec", "--json", "-s", "workspace-write"]);
    assert.ok(createArgs.includes('model_reasoning_effort="ultra"'));
    assert.deepEqual(resumeArgs.slice(0, 2), ["exec", "resume"]);
    assert.ok(resumeArgs.includes('sandbox_mode="danger-full-access"'));
    assert.ok(resumeArgs.includes('model_reasoning_effort="ultra"'));
    assert.deepEqual(resumeArgs.slice(-5), ["--image", filePath, "--", key, "Resume"]);
  } finally {
    await adapter.interruptTurn({ runId: "local-cli-run" });
    await pending?.catch(() => {});
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
