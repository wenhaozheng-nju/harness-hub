import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCodexAdapter } from "../server/adapters/codex.mjs";
import { createCodexAppServer } from "../server/lib/codex-app-server.mjs";
import { parseInlineSlashDirectives } from "../server/lib/composer-assist.mjs";
import { createInteractionStore } from "../server/lib/interactions.mjs";

const workspace = process.cwd();
const threadId = "fixture-native-thread";
const turnId = "fixture-native-turn";

function daemon({ loseAck = false, loseTransportBeforeAck = false, archived = false, foreignWriter = false, sandboxType = "readOnly", nativeModel, nativeReasoningEffort, nativeSandbox, turns = [] } = {}) {
  const thread = { id: threadId, cwd: workspace, status: { type: turns.at(-1)?.status === "inProgress" ? "active" : "idle" }, turns: structuredClone(turns) };
  const clients = new Set();
  const calls = [];
  const events = new EventEmitter();
  let dropTurnSocket;
  const disconnectError = () => Object.assign(new Error("Connection lost"), { statusCode: 503, codexTransportClosed: true });
  function broadcast(method, params) {
    for (const listener of clients) listener(method, params);
  }
  function finish(status = "completed", error) {
    const turn = thread.turns.at(-1);
    turn.status = status;
    if (error) turn.error = error;
    thread.status = { type: "idle" };
    broadcast("turn/completed", { threadId, turn: structuredClone(turn) });
  }
  async function connectClient(_config, listener = () => {}, { passive = false } = {}) {
    clients.add(listener);
    let closeUnexpectedly;
    let asyncReplyTurn;
    const unexpectedClose = new Promise((resolve) => { closeUnexpectedly = resolve; });
    function disconnect() {
      clients.delete(listener);
      if (asyncReplyTurn?.status === "inProgress") finish("interrupted");
      closeUnexpectedly(disconnectError());
    }
    return {
      async call(method, params = {}) {
        calls.push({ method, params, passive });
        if (method === "model/list") return { data: [{ model: "fixture-native-model", supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }, { reasoningEffort: "ultra" }] }] };
        if (method === "thread/start") {
          assert.equal(params.ephemeral, false);
          assert.equal(params.approvalPolicy, "never");
          assert.equal(params.config?.thread_unload_delay_secs, 0);
          return { thread: structuredClone(thread), model: params.model || "fixture-native-model", reasoningEffort: "medium" };
        }
        if (method === "thread/list") return { data: [structuredClone(thread)] };
        if (method === "thread/turns/list") {
          const data = structuredClone(thread.turns);
          events.emit("readback");
          return { data: params.sortDirection === "desc" ? data.reverse().slice(0, params.limit) : data };
        }
        if (method === "thread/items/read") {
          assert.equal(params.threadId, threadId);
          const turn = thread.turns.find(({ id }) => id === params.turnId);
          return { data: (turn?.items || []).filter(({ id }) => params.itemIds.includes(id))
            .map((item) => ({ turnId: turn.id, item: structuredClone(item) })) };
        }
        if (method === "thread/read" || method === "thread/resume") {
          assert.equal(params.threadId, threadId);
          if (method === "thread/resume") {
            assert.equal(params.config?.thread_unload_delay_secs, 0);
            if (foreignWriter) throw Object.assign(new Error("thread already has a live local writer"), { rpcRejection: true });
          }
          return {
            thread: structuredClone(thread),
            ...(nativeModel ? { model: nativeModel } : {}),
            ...(nativeReasoningEffort ? { reasoningEffort: nativeReasoningEffort } : {}),
            ...(nativeSandbox ? { sandbox: nativeSandbox } : {}),
          };
        }
        if (method === "thread/unsubscribe") {
          assert.equal(params.threadId, threadId);
          events.emit("unsubscribed");
          return { status: "unsubscribed" };
        }
        if (method === "thread/name/set") {
          assert.equal(params.threadId, threadId);
          thread.name = params.name;
          broadcast("thread/name/updated", { threadId, threadName: params.name });
          return {};
        }
        if (method === "turn/start") {
          assert.equal(params.threadId, threadId);
          const isAsyncAnswer = params.turnTrigger === "send_user_message_async_question";
          if (!isAsyncAnswer) {
            assert.equal(params.sandboxPolicy.type, sandboxType);
            assert.equal(params.approvalPolicy, "never");
          }
          const id = isAsyncAnswer ? "fixture-answer-turn" : turnId;
          const turn = { id, status: "inProgress", items: [{
            id: "fixture-user", type: "userMessage", clientId: params.clientUserMessageId, content: params.input,
          }] };
          if (isAsyncAnswer) asyncReplyTurn = turn;
          thread.turns.push(turn);
          thread.status = { type: "active" };
          broadcast("thread/status/changed", { threadId, status: thread.status });
          // Notifications can arrive before the acknowledgment.
          broadcast("item/completed", { threadId, turnId: id, item: turn.items[0] });
          dropTurnSocket = disconnect;
          if (loseAck) throw Object.assign(new Error("Response lost"), { statusCode: 504 });
          if (loseTransportBeforeAck) {
            disconnect();
            throw disconnectError();
          }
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
      close: disconnect,
      isOpen: () => clients.has(listener),
      unexpectedClose,
    };
  }
  return {
    service: createCodexAppServer({
      config: { allowedRoots: [workspace] }, connectClient,
      resolveNativeId: async (id) => id,
      readArchived: async () => archived,
    }),
    connectClient, finish, broadcast, calls, events, thread,
    dropTurnSocket: () => dropTurnSocket(),
    addAssistantReply: (text) => thread.turns.at(-1).items.push({ id: "fixture-final", phase: "final_answer", type: "agentMessage", text }),
    addCommentary: (text) => {
      const item = { id: "fixture-progress", phase: "commentary", type: "agentMessage", text };
      thread.turns.at(-1).items.push(item);
      broadcast("item/started", { threadId, turnId, item: { ...item, text: "" } });
      broadcast("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: text });
      broadcast("item/completed", { threadId, turnId, item });
    },
    clientCount: () => clients.size,
  };
}

const asyncQuestionsItem = {
  type: "agentMessage", id: "fixture-async-item", text: "", delivery: "async",
  questions: [
    { title: "Pick a colour", options: ["Blue", "Green"] },
    { title: "Pick a size", options: ["Small", "Large"] },
  ],
};

function nativeAnswer(index, answer) {
  return {
    type: "userMessage", id: `fixture-answer-${index}`,
    content: [{ type: "text", text: `<send_user_message_question_reply>\n${JSON.stringify([{
      questionItemId: JSON.stringify(["request_user_input_async", asyncQuestionsItem.id, index]),
      question: asyncQuestionsItem.questions[index].title, answer,
    }])}\n</send_user_message_question_reply>` }],
  };
}

function asyncQuestionAdapter(t, app, config = {}) {
  const interactions = createInteractionStore();
  interactions.subscribe((event) => {
    if (event.type === "interaction.requested") interactions.upsert(event.interaction);
    else interactions.resolve(event.requestId, event);
  });
  const adapter = createCodexAdapter({
    config: { codexAppServerUrl: "ws://127.0.0.1:1", allowedRoots: [workspace], ...config },
    connectAppServerClient: app.connectClient,
    interactions,
  });
  t.after(() => adapter.stopObserver());
  return { adapter, interactions };
}

test("Codex reopens a completed async question and sends it to the original native session", async (t) => {
  const app = daemon({ turns: [
    { id: "fixture-old-turn", status: "completed", items: [{ ...asyncQuestionsItem, id: "fixture-superseded" }] },
    { id: turnId, status: "completed", items: [asyncQuestionsItem, nativeAnswer(0, "Blue")] },
    { id: "fixture-followup", status: "completed", items: [{ type: "agentMessage", id: "fixture-final", text: "Ordinary follow-up" }] },
  ] });
  const { adapter, interactions } = asyncQuestionAdapter(t, app);
  const detail = await adapter.getSessionDetail(threadId);
  const [pending] = interactions.list({ harness: "codex", sessionId: threadId });
  assert.equal(pending.turnId, turnId);
  assert.equal(pending.isBlocking, false);
  assert.deepEqual(pending.questions.map(({ id, options }) => [id, options.map(({ label }) => label)]), [["1", ["Small", "Large"]]]);
  assert.equal(interactions.decorateSession(detail.session).status, "idle");
  assert.equal(interactions.decorateSession(detail.session).pendingInteractionCount, 1);
  assert.deepEqual(interactions.resolveBySession("codex", threadId, { turnId, reason: "completed" }), []);
  assert.match(detail.messages.find(({ id }) => id === asyncQuestionsItem.id).text, /Answer: Blue/);
  assert.ok(!detail.messages.some(({ id }) => id === "fixture-answer-0"));

  const submission = { sessionId: threadId, requestId: pending.requestId, body: { answers: { 1: { answers: ["Large"] } } } };
  const result = await adapter.respondToInteraction(submission);
  assert.deepEqual(result.response, { turnId: "fixture-answer-turn" });
  assert.deepEqual(app.calls.filter(({ method }) => method === "thread/items/read").map(({ params }) => params), [
    { threadId, turnId, itemIds: [asyncQuestionsItem.id] },
  ]);
  const writes = app.calls.filter(({ method }) => /^turn\/(?:start|steer)$/.test(method));
  assert.deepEqual(writes.map(({ method }) => method), ["turn/start"]);
  assert.deepEqual(writes[0].params.input[0].text, nativeAnswer(1, "Large").content[0].text);
  assert.equal(writes[0].params.threadId, threadId);
  assert.equal(interactions.list().length, 0);
  assert.equal((await adapter.respondToInteraction(submission)).notFound, true);
  assert.equal(app.thread.turns.at(-1).status, "inProgress", "Closing the answer socket would interrupt its turn");
  assert.equal(app.clientCount(), 1);
  assert.equal(adapter.isSessionIdle(threadId), false);
  app.broadcast("turn/completed", { threadId, turn: { id: "fixture-unrelated", status: "completed" } });
  assert.equal(app.clientCount(), 1, "A late completion from another turn must not close the answer socket");
  app.finish();
  assert.equal(app.clientCount(), 0, "The exact turn's completion releases its native connection");
  const reread = await adapter.getSessionDetail(threadId);
  assert.match(reread.messages.find(({ id }) => id === asyncQuestionsItem.id).text, /Answer: Large/);
  assert.equal(interactions.list().length, 0);
});

test("Codex async responses steer only the question's active turn and expire on replacement", async (t) => {
  const app = daemon({ turns: [{ id: turnId, status: "inProgress", items: [asyncQuestionsItem] }] });
  const { adapter, interactions } = asyncQuestionAdapter(t, app);
  await adapter.getSessionDetail(threadId);
  const [pending] = interactions.list();
  const submission = { sessionId: threadId, requestId: pending.requestId, body: { answers: { 0: "Blue", 1: "Large" } } };
  const { response } = await adapter.respondToInteraction(submission);
  assert.equal(response.turnId, turnId);
  assert.deepEqual(app.calls.filter(({ method }) => method.startsWith("turn/")).map(({ method, params }) => [method, params.expectedTurnId]), [["turn/steer", turnId]]);
  app.thread.turns.at(-1).items.push({ ...asyncQuestionsItem, id: "fixture-replacement" });
  await adapter.getSessionDetail(threadId);
  const [replacement] = interactions.list();
  assert.notEqual(replacement.requestId, pending.requestId);
  app.finish();
  app.thread.turns.push({ id: "fixture-unrelated", status: "inProgress", items: [] });
  app.thread.status = { type: "active" };
  assert.equal((await adapter.respondToInteraction({ ...submission, requestId: replacement.requestId })).notFound, true);
  assert.equal(interactions.list().length, 0);
  assert.equal(app.calls.filter(({ method }) => method === "turn/steer").length, 1);
});

test("a live Hub native question remains answerable across the turn's normal completion", async (t) => {
  const app = daemon();
  const { adapter, interactions } = asyncQuestionAdapter(t, app);
  const started = new EventEmitter();
  const ready = once(started, "turn.started");
  const turn = adapter.startTurn({ runId: "fixture-async-live", sessionId: threadId, mode: "read-only",
    prompt: "Ask about the fixture.", onEvent: (event) => started.emit(event.type) });
  await ready;
  app.thread.turns.at(-1).items.push(asyncQuestionsItem);
  app.broadcast("item/completed", { threadId, turnId, item: asyncQuestionsItem });
  const [pending] = interactions.list();
  assert.equal(pending?.details.itemId, asyncQuestionsItem.id);
  app.finish();
  assert.equal((await turn).reply, "", "A question must not count as the final assistant reply");
  assert.equal(interactions.list()[0].requestId, pending.requestId);
  const result = await adapter.respondToInteraction({ sessionId: threadId, requestId: pending.requestId,
    body: { answers: { 0: "Blue", 1: "Large" } } });
  assert.equal(result.ok, true);
  assert.equal(result.response.turnId, "fixture-answer-turn");
  assert.equal(interactions.list().length, 0);
});

test("a completed async question respects the Hub's existing Codex full-access setting", async (t) => {
  const app = daemon({ nativeSandbox: { type: "dangerFullAccess" },
    turns: [{ id: turnId, status: "completed", items: [asyncQuestionsItem] }] });
  const { adapter, interactions } = asyncQuestionAdapter(t, app, { codexAllowFullAccess: false });
  await adapter.getSessionDetail(threadId);
  const [pending] = interactions.list();
  await assert.rejects(adapter.respondToInteraction({ sessionId: threadId, requestId: pending.requestId,
    body: { answers: { 0: "Blue", 1: "Large" } } }), { statusCode: 403 });
  assert.equal(app.calls.some(({ method }) => method === "turn/start"), false);
  assert.equal(interactions.list()[0].requestId, pending.requestId);
});

test("native Codex retains progress, same-turn steering, and the final reply in order", async () => {
  const app = daemon();
  const events = [];
  const started = new EventEmitter();
  const ready = once(started, "turn.started");
  const resultPromise = app.service.startTurn({
    sessionId: threadId,
    prompt: "Check the fixture",
    mode: "read-only",
    onEvent(event) {
      events.push(event);
      if (event.type === "turn.started") started.emit(event.type);
    },
  });
  await ready;
  app.addCommentary("Checking the fixture");
  await app.service.steerTurn({ sessionId: threadId, expectedTurnId: turnId, prompt: "Check one more condition" });
  app.addAssistantReply("Finished checking the fixture");
  app.finish();
  const result = await resultPromise;
  assert.equal(result.reply, "Finished checking the fixture");
  assert.equal(events.find((event) => event.type === "message.delta")?.phase, "commentary");
  const detail = await app.service.getSessionDetail(threadId);
  assert.deepEqual(detail.messages.map(({ role, text, phase, turnId }) => [role, text, phase, turnId]), [
    ["user", "Check the fixture", undefined, turnId],
    ["assistant", "Checking the fixture", "commentary", turnId],
    ["user", "Check one more condition", undefined, turnId],
    ["assistant", "Finished checking the fixture", "final_answer", turnId],
  ]);
});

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

test("native detail returns a persisted failure only for the requested turn", async () => {
  const app = daemon();
  const events = new EventEmitter();
  const starting = once(events, "started");
  const pending = app.service.startTurn({
    cwd: workspace, prompt: "Read a fixture", mode: "read-only",
    onEvent(event) { if (event.type === "turn.started") events.emit("started"); },
  });
  await starting;
  app.finish("failed", { message: "Codex context window exceeded" });
  await assert.rejects(pending, /context window exceeded/);
  const detail = await app.service.getSessionDetail(threadId, { nativeTurnId: turnId });
  assert.equal(detail.terminalTurnId, turnId);
  assert.equal(detail.terminalTurnStatus, "error");
  assert.equal(detail.terminalError, "Codex context window exceeded");
  assert.equal((await app.service.getSessionDetail(threadId, { nativeTurnId: "unrelated-turn" })).terminalTurnStatus, undefined);
});

test("native Codex reads the exact turn after transport loss without submitting another turn", async (t) => {
  for (const loseTransportBeforeAck of [false, true]) {
    await t.test(loseTransportBeforeAck ? "lost acknowledgement" : "lost live stream", { timeout: 9000 }, async () => {
      const app = daemon({ loseTransportBeforeAck });
      const readback = once(app.events, "readback");
      const seen = [];
      const pending = app.service.startTurn({
        cwd: workspace, prompt: "Read a fixture", mode: "read-only",
        onEvent(event) {
          seen.push(event.type);
          if (event.type === "turn.started" && !loseTransportBeforeAck) app.dropTurnSocket();
        },
      });
      await readback;
      app.addAssistantReply("Verified reply after reconnect");
      app.finish();
      assert.deepEqual(await pending, { sessionId: threadId, turnId, reply: "Verified reply after reconnect" });
      assert.equal(app.calls.filter(({ method }) => method === "turn/start").length, 1);
      assert.ok(app.calls.some(({ method, passive }) => method === "thread/turns/list" && passive));
      assert.equal(seen.filter((type) => type === "turn.completed").length, 1);
      assert.equal(app.clientCount(), 0);
    });
  }
});

test("native Codex resume drops stale model reasoning effort when switching models in collaboration mode", async () => {
  const app = daemon({ nativeModel: "gpt-5-codex", nativeReasoningEffort: "xhigh" });
  const events = new EventEmitter();
  const starting = once(events, "started");
  const pending = app.service.startTurn({
    sessionId: threadId,
    prompt: "Switch to Gemini in plan mode",
    model: "gemini-4-carbon",
    mode: "read-only",
    collaborationMode: "plan",
    validateReasoningEffort(model, effort) {
      if (model === "gemini-4-carbon" && effort === "xhigh") {
        throw Object.assign(new Error("Unsupported effort"), { statusCode: 400 });
      }
    },
    onEvent(event) { if (event.type === "turn.started") events.emit("started", event); },
  });
  const [started] = await starting;
  assert.equal(started.session.model, "gemini-4-carbon");
  assert.equal(started.session.reasoningEffort, undefined);
  app.finish();
  await pending;
  const turn = app.calls.find(({ method }) => method === "turn/start").params;
  assert.equal(turn.model, "gemini-4-carbon");
  assert.equal(turn.collaborationMode.settings.model, "gemini-4-carbon");
  assert.equal(turn.collaborationMode.settings.reasoning_effort, null);

  const parsedPersistent = parseInlineSlashDirectives("/effort persistent summarize changes", { harness: "codex" });
  assert.equal(parsedPersistent.overrides.reasoningEffort, "persistent");
  assert.equal(parsedPersistent.cleanedPrompt, "summarize changes");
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
    assert.ok(!app.calls.some(({ method }) => method === "thread/resume"), "idle focus must not claim the writer");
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
    const detached = once(app.events, "unsubscribed", { signal: deadline });
    app.finish();
    await detached;
    assert.equal((await app.service.getSessionDetail(threadId)).activeTurnId, null);
    assert.deepEqual(app.calls.filter(({ method }) => method === "turn/steer").map(({ params, passive }) => [params.expectedTurnId, passive]), [[turnId, true]]);
    assert.equal(app.calls.filter(({ method }) => method === "turn/start").length, 1);
    assert.ok(app.calls.some(({ method, passive }) => method === "thread/resume" && passive));
    dispose();
    const reopened = await app.service.getSessionDetail(threadId);
    assert.equal(reopened.messages.filter((item) => item.id === "native-live").length, 1,
      "reopening retains the last observed native reply while thread/read catches up");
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
  assert.deepEqual(offline.calls.map(({ method }) => method), ["thread/start", "turn/start", "thread/unsubscribe"]);
  await assert.rejects(offline.service.startTurn({ sessionId: threadId, prompt: "Try a follow-up" }), { statusCode: 409 });
  assert.equal(offline.calls.filter(({ method }) => method === "turn/start").length, 1);

  const archived = daemon({ archived: true });
  await assert.rejects(archived.service.startTurn({ sessionId: threadId, prompt: "Do not run" }), { statusCode: 409 });
  assert.equal(archived.calls.length, 0);
});

test("native Codex reports a foreign writer without starting another turn", async () => {
  const app = daemon({ foreignWriter: true });
  await assert.rejects(app.service.startTurn({ sessionId: threadId, prompt: "Continue after handoff" }), {
    statusCode: 409, code: "CODEX_THREAD_WRITER_BUSY", submissionNotStarted: true,
  });
  assert.deepEqual(app.calls.map(({ method }) => method), ["thread/read", "thread/resume"]);
  assert.equal(app.clientCount(), 0);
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

function startMockWsJsonRpcServer(onConnection) {
  const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(String(key || "") + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n")
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    const sendJson = (obj) => {
      if (socket.destroyed) return;
      const payload = Buffer.from(JSON.stringify(obj), "utf8");
      let header;
      if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length]);
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      socket.write(Buffer.concat([header, payload]));
    };

    const peer = new EventEmitter();
    peer.send = sendJson;
    peer.close = () => socket.end();

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = Boolean(buf[1] & 0x80);
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskBytes = masked ? 4 : 0;
        if (buf.length < offset + maskBytes + len) return;
        let payload = buf.subarray(offset + maskBytes, offset + maskBytes + len);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i % 4];
          payload = unmasked;
        }
        buf = buf.subarray(offset + maskBytes + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(Buffer.from([0x8a, 0x00]));
          continue;
        }
        if (opcode === 0x1) {
          peer.emit("message", JSON.parse(payload.toString("utf8")));
        }
      }
    });
    socket.on("close", () => peer.emit("close"));
    onConnection(peer);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        url: `ws://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

test("Codex App Server handles live user_input, typed elicitation, approvals, and serverRequest/resolved", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-codex-rpc-interactions-"));
  const oldDisabled = process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;
  process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER = "1";
  const initializeCaps = [];
  const serverResponses = [];
  const peers = [];

  const wsServer = await startMockWsJsonRpcServer((peer) => {
    peers.push(peer);
    peer.on("message", (msg) => {
      if (msg.method === "initialize") {
        initializeCaps.push(msg.params?.capabilities);
        peer.send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
        return;
      }
      if (msg.method === "initialized") return;
      if (msg.method === "thread/start") {
        peer.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            thread: { id: "live-rpc-thread", cwd: tmp, status: { type: "idle" }, turns: [] },
            model: "gpt-5.4",
            reasoningEffort: "medium",
          },
        });
        return;
      }
      if (msg.method === "turn/start") {
        peer.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { turn: { id: "live-rpc-turn", status: "inProgress", items: [] } },
        });
        // Push server-to-client interactive JSON-RPC requests on the active turn connection
        setImmediate(() => {
          peer.send({
            jsonrpc: "2.0",
            id: 101,
            method: "item/tool/requestUserInput",
            params: {
              threadId: "live-rpc-thread",
              turnId: "live-rpc-turn",
              itemId: "item-q1",
              questions: [
                {
                  id: "target_mode",
                  header: "Mode",
                  question: "Select deployment mode",
                  options: [
                    { label: "Canary", description: "Gradual rollout" },
                    { label: "Full", description: "Immediate rollout" },
                  ],
                },
              ],
            },
          });
          peer.send({
            jsonrpc: "2.0",
            id: 102,
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "live-rpc-thread",
              turnId: "live-rpc-turn",
              serverName: "deploy-mcp",
              mode: "form",
              message: "Configure replicas and dry-run flag",
              requestedSchema: {
                type: "object",
                properties: {
                  replicas: { type: "integer" },
                  ratio: { type: "number" },
                  dryRun: { type: "boolean" },
                },
                required: ["replicas"],
              },
            },
          });
          peer.send({
            jsonrpc: "2.0",
            id: 103,
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "live-rpc-thread",
              turnId: "live-rpc-turn",
              itemId: "cmd-1",
              command: "kubectl apply -f deploy.yaml",
              cwd: tmp,
              proposedExecpolicyAmendment: ["kubectl", "apply"],
            },
          });
          peer.send({
            jsonrpc: "2.0",
            id: 104,
            method: "item/permissions/requestApproval",
            params: {
              threadId: "live-rpc-thread",
              turnId: "live-rpc-turn",
              reason: "Grant temporary network write permission",
              permissions: { network: { enabled: true } },
            },
          });
        });
        return;
      }
      if (msg.id !== undefined && msg.result !== undefined) {
        serverResponses.push({ id: msg.id, result: msg.result });
        if (serverResponses.length === 3) {
          // Resolve request 104 natively via serverRequest/resolved notification, then finish turn
          peer.send({
            jsonrpc: "2.0",
            method: "serverRequest/resolved",
            params: { threadId: "live-rpc-thread", requestId: 104 },
          });
          peer.send({
            jsonrpc: "2.0",
            method: "item/agentMessage/delta",
            params: {
              threadId: "live-rpc-thread",
              turnId: "live-rpc-turn",
              itemId: "final-msg",
              delta: "Interactive deployment configured.",
            },
          });
          peer.send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              threadId: "live-rpc-thread",
              turn: { id: "live-rpc-turn", status: "completed", items: [] },
            },
          });
        }
      }
    });
  });

  t.after(async () => {
    if (oldDisabled === undefined) delete process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;
    else process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER = oldDisabled;
    await wsServer.close();
    await rm(tmp, { recursive: true, force: true });
  });

  const interactions = createInteractionStore();
  const storeEvents = [];
  let fourRequested;
  const waitFourRequested = new Promise((resolve) => {
    fourRequested = resolve;
  });
  interactions.subscribe((evt) => {
    storeEvents.push(evt);
    if (evt.type === "interaction.requested") {
      interactions.upsert(evt.interaction);
      if (interactions.list().length === 4) fourRequested();
    } else if (evt.type === "interaction.resolved") {
      interactions.resolve(evt.requestId, { reason: evt.reason });
    }
  });

  const adapter = createCodexAdapter({
    config: {
      codexAppServerUrl: wsServer.url,
      codexHome: tmp,
      stateDir: tmp,
      allowedRoots: [tmp],
    },
    interactions,
  });

  const turnEvents = [];
  const turnPromise = adapter.startTurn({
    runId: "run-live-codex",
    cwd: tmp,
    prompt: "Deploy interactive service",
    onEvent: (evt) => turnEvents.push(evt),
  });

  await Promise.race([
    waitFourRequested,
    delay(4000).then(() => {
      throw new Error("Did not receive all 4 Codex interactive requests");
    }),
  ]);

  assert.deepEqual(initializeCaps[0], {
    experimentalApi: true,
    mcpServerOpenaiFormElicitation: true,
  });
  assert.equal(adapter.isSessionIdle("live-rpc-thread"), false);

  const pending = adapter.listPendingInteractions({ sessionId: "live-rpc-thread" });
  assert.equal(pending.length, 4);

  const qReq = pending.find((item) => item.rawRequestId === 101);
  const elicitReq = pending.find((item) => item.rawRequestId === 102);
  const cmdReq = pending.find((item) => item.rawRequestId === 103);
  const permReq = pending.find((item) => item.rawRequestId === 104);
  assert.ok(qReq && elicitReq && cmdReq && permReq);

  const r1 = await adapter.respondToInteraction({
    sessionId: "live-rpc-thread",
    requestId: qReq.requestId,
    body: { answers: { target_mode: ["Canary"] } },
  });
  assert.equal(r1.ok, true);

  const r2 = await adapter.respondToInteraction({
    sessionId: "live-rpc-thread",
    requestId: elicitReq.requestId,
    body: {
      action: "accept",
      content: { replicas: "3", ratio: "0.25", dryRun: "true" },
    },
  });
  assert.equal(r2.ok, true);

  const r3 = await adapter.respondToInteraction({
    sessionId: "live-rpc-thread",
    requestId: cmdReq.requestId,
    body: {
      decision: "acceptWithExecpolicyAmendment",
      execpolicyAmendment: ["kubectl", "apply"],
    },
  });
  assert.equal(r3.ok, true);

  const completed = await turnPromise;
  assert.equal(completed.reply, "Interactive deployment configured.");
  assert.equal(adapter.listPendingInteractions().length, 0);
  assert.equal(adapter.isSessionIdle("live-rpc-thread"), true);

  assert.deepEqual(serverResponses, [
    {
      id: 101,
      result: { answers: { target_mode: { answers: ["Canary"] } } },
    },
    {
      id: 102,
      result: { action: "accept", content: { replicas: 3, ratio: 0.25, dryRun: true } },
    },
    {
      id: 103,
      result: {
        decision: {
          acceptWithExecpolicyAmendment: { execpolicy_amendment: ["kubectl", "apply"] },
        },
      },
    },
  ]);

  assert.ok(
    storeEvents.some(
      (evt) => evt.type === "interaction.resolved" && evt.requestId === permReq.requestId
    ),
    "serverRequest/resolved clears pending interaction and emits interaction.resolved"
  );
  assert.ok(
    turnEvents.some((evt) => evt.type === "interaction.requested"),
    "active startTurn also receives interaction.requested via onEvent"
  );
});

test("Codex persistent observer discovers older thread/loaded/list session waiting on user input outside thread/list", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-codex-observer-loaded-"));
  const oldDisabled = process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;
  delete process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;

  const olderWaitingThreadId = "older-waiting-desktop-thread";
  const loadedIds = [
    ...Array.from({ length: 6 }, (_, i) => `idle-loaded-${i + 1}`),
    olderWaitingThreadId,
  ];
  const rpcLog = [];
  const observerReplies = [];
  let rejectExcludeTurnsOnce = true;

  const wsServer = await startMockWsJsonRpcServer((peer) => {
    peer.on("message", (msg) => {
      if (msg.method) {
        rpcLog.push({ method: msg.method, params: msg.params });
      }
      if (msg.method === "initialize") {
        peer.send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
        return;
      }
      if (msg.method === "initialized") return;
      if (msg.method === "thread/list") {
        // Older desktop thread is NOT in recent thread/list page
        peer.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            data: [
              { id: "recent-idle-thread", cwd: tmp, status: { type: "idle" }, turns: [] },
            ],
          },
        });
        return;
      }
      if (msg.method === "thread/loaded/list") {
        peer.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { data: loadedIds },
        });
        return;
      }
      if (msg.method === "thread/read") {
        const tid = msg.params?.threadId;
        const isWaiting = tid === olderWaitingThreadId && observerReplies.length === 0;
        peer.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            thread: {
              id: tid,
              cwd: tmp,
              preview: tid === olderWaitingThreadId ? "Desktop session waiting on answer" : "Idle",
              status: isWaiting
                ? { type: "active", activeFlags: ["waitingOnUserInput"] }
                : { type: "idle" },
              turns: [],
            },
          },
        });
        return;
      }
      if (msg.method === "thread/resume") {
        if (msg.params?.excludeTurns && rejectExcludeTurnsOnce) {
          rejectExcludeTurnsOnce = false;
          peer.send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "unknown field `excludeTurns`" },
          });
          return;
        }
        peer.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            thread: {
              id: msg.params.threadId,
              cwd: tmp,
              status: { type: "active", activeFlags: ["waitingOnUserInput"] },
              turns: [],
            },
          },
        });
        if (msg.params?.threadId === olderWaitingThreadId) {
          setImmediate(() => {
            peer.send({
              jsonrpc: "2.0",
              id: "desktop-req-77",
              method: "item/tool/requestUserInput",
              params: {
                threadId: olderWaitingThreadId,
                turnId: "desktop-turn-9",
                itemId: "ask-item-9",
                questions: [
                  {
                    id: "branch_choice",
                    question: "Which branch should be merged?",
                    options: [{ label: "main" }, { label: "release" }],
                  },
                ],
              },
            });
          });
        }
        return;
      }
      if (msg.id === "desktop-req-77" && msg.result) {
        observerReplies.push(msg);
      }
    });
  });

  const interactions = createInteractionStore();
  let gotObserverPrompt;
  const waitObserverPrompt = new Promise((resolve) => {
    gotObserverPrompt = resolve;
  });
  interactions.subscribe((evt) => {
    if (evt.type === "interaction.requested" && evt.sessionId === olderWaitingThreadId) {
      gotObserverPrompt(evt.interaction);
    }
  });

  const adapter = createCodexAdapter({
    config: {
      codexAppServerUrl: wsServer.url,
      codexHome: tmp,
      stateDir: tmp,
      allowedRoots: [tmp],
    },
    interactions,
  });

  t.after(async () => {
    adapter.stopObserver();
    if (oldDisabled === undefined) delete process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;
    else process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER = oldDisabled;
    await wsServer.close();
    await rm(tmp, { recursive: true, force: true });
  });

  adapter.startObserver();
  const observedInteraction = await Promise.race([
    waitObserverPrompt,
    delay(5000).then(() => {
      throw new Error("Observer did not discover older waiting thread from thread/loaded/list");
    }),
  ]);

  assert.equal(observedInteraction.kind, "user_input");
  assert.equal(observedInteraction.sessionId, olderWaitingThreadId);
  assert.equal(observedInteraction.source, "observer");
  assert.equal(adapter.isSessionIdle(olderWaitingThreadId), false);

  // Verify thread/loaded/list and bounded thread/read(includeTurns: false) were used, plus thread/resume fallback
  assert.ok(rpcLog.some((entry) => entry.method === "thread/loaded/list"));
  assert.ok(
    rpcLog.some(
      (entry) =>
        entry.method === "thread/read" &&
        entry.params?.threadId === olderWaitingThreadId &&
        entry.params?.includeTurns === false
    )
  );
  const resumeCalls = rpcLog.filter(
    (entry) => entry.method === "thread/resume" && entry.params?.threadId === olderWaitingThreadId
  );
  assert.equal(resumeCalls.length, 2, "retried thread/resume without excludeTurns after -32602");

  // Also verify older observed active session surfaces in listSessions()
  const sessions = await adapter.listSessions();
  assert.ok(sessions.some((s) => s.id === olderWaitingThreadId));

  // Reply to the desktop interaction over the observer WebSocket
  const replyOutcome = await adapter.respondToInteraction({
    sessionId: olderWaitingThreadId,
    requestId: observedInteraction.requestId,
    body: { answers: { branch_choice: ["release"] } },
  });
  assert.equal(replyOutcome.ok, true);

  await delay(50);
  assert.equal(observerReplies.length, 1);
  assert.deepEqual(observerReplies[0], {
    id: "desktop-req-77",
    result: { answers: { branch_choice: { answers: ["release"] } } },
  });
});

test("Codex App Server retries once on the same thread when a turn stops after reasoning with zero reply and zero tools", async () => {
  let turnCount = 0;
  const turnStarts = [];
  const clients = new Set();
  const service = createCodexAppServer({
    config: { allowedRoots: [workspace] },
    resolveNativeId: async (id) => id,
    readArchived: async () => false,
    connectClient: async (_cfg, listener = () => {}) => {
      clients.add(listener);
      return {
        async call(method, params = {}) {
          if (method === "thread/start") {
            return {
              thread: { id: "reasoning-retry-thread", cwd: workspace, status: { type: "idle" }, turns: [] },
              model: "gemini-4-carbon",
              reasoningEffort: "high",
            };
          }
          if (method === "thread/unsubscribe") {
            assert.equal(params.threadId, "reasoning-retry-thread");
            return { status: "unsubscribed" };
          }
          if (method === "turn/start") {
            turnStarts.push(params);
            const currentIdx = ++turnCount;
            const tid = "turn-r-" + currentIdx;
            setTimeout(() => {
              for (const fn of clients) {
                fn("item/completed", {
                  threadId: "reasoning-retry-thread",
                  turnId: tid,
                  item: { id: "rs-" + currentIdx, type: "reasoning", summary: [{ text: "thinking..." }] },
                });
                if (currentIdx === 2) {
                  fn("item/completed", {
                    threadId: "reasoning-retry-thread",
                    turnId: tid,
                    item: { id: "msg-2", type: "agentMessage", text: "Recovered answer on automatic continuation." },
                  });
                }
                fn("turn/completed", {
                  threadId: "reasoning-retry-thread",
                  turn: { id: tid, status: "completed", items: [] },
                });
              }
            }, 10);
            return { turn: { id: tid, status: "inProgress", items: [] } };
          }
          throw new Error("Unexpected RPC " + method);
        },
        close: () => clients.delete(listener),
        unexpectedClose: new Promise(() => {}),
      };
    },
  });

  const out = await service.startTurn({
    runId: "run-reasoning-retry",
    cwd: workspace,
    prompt: "Investigate why dispatch stopped",
    model: "gemini-4-carbon",
    mode: "workspace-write",
    reasoningEffort: "high",
  });
  assert.equal(turnStarts.length, 2, "must automatically issue exactly one continuation turn/start");
  assert.equal(out.sessionId, "reasoning-retry-thread");
  assert.equal(out.reply, "Recovered answer on automatic continuation.");
});

test("Codex CLI mergeHubWithNative preserves newer Hub replies over longer older native rollouts", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-codex-reopen-merge-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, "state");
  const codexHome = path.join(tmp, "codex-home");
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "28");
  const hubDir = path.join(stateDir, "sessions", "codex");
  await mkdir(rolloutDir, { recursive: true });
  await mkdir(hubDir, { recursive: true });

  const nativeId = "33333333-3333-4333-8333-333333333333";
  const sid = "codex_reopen_merge";
  const t1 = Date.now() - 10_000;
  const t2 = Date.now() - 1_000;
  await writeFile(
    path.join(rolloutDir, "rollout-" + nativeId + ".jsonl"),
    [
      { type: "session_meta", timestamp: new Date(t1).toISOString(), payload: { id: nativeId, cwd: tmp } },
      { type: "response_item", timestamp: new Date(t1 + 10).toISOString(), payload: { id: "u1", type: "message", role: "user", content: [{ type: "input_text", text: "Turn 1 prompt" }] } },
      { type: "response_item", timestamp: new Date(t1 + 20).toISOString(), payload: { id: "r1", type: "reasoning", summary: [{ text: "Turn 1 reasoning" }] } },
      { type: "response_item", timestamp: new Date(t1 + 30).toISOString(), payload: { call_id: "c1", type: "function_call", name: "shell", arguments: "{}" } },
      { type: "response_item", timestamp: new Date(t1 + 40).toISOString(), payload: { call_id: "c2", type: "function_call", name: "shell", arguments: "{}" } },
      { type: "response_item", timestamp: new Date(t1 + 100).toISOString(), payload: { id: "a1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Turn 1 reply" }] } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(hubDir, sid + ".json"),
    JSON.stringify({
      session: {
        id: sid,
        harness: "codex",
        title: "Turn 1 prompt",
        preview: "Turn 2 latest reply",
        cwd: tmp,
        model: "gpt-5-codex",
        status: "idle",
        createdAtMs: t1,
        updatedAtMs: t2,
      },
      cliSessionId: nativeId,
      messages: [
        { id: "msg_u1", role: "user", text: "Turn 1 prompt", status: "completed", createdAtMs: t1 },
        { id: "msg_a1", role: "assistant", text: "Turn 1 reply", status: "completed", createdAtMs: t1 + 100 },
        { id: "msg_u2", role: "user", text: "Turn 2 prompt", status: "completed", createdAtMs: t2 - 300 },
        { id: "msg_a2", role: "assistant", text: "Turn 2 latest reply", status: "completed", createdAtMs: t2 },
      ],
    }),
    "utf8"
  );

  const adapter = createCodexAdapter({ config: { stateDir, codexHome, allowedRoots: [tmp] } });
  const listedFirst = await adapter.listSessions();
  assert.equal(listedFirst[0].preview, "Turn 2 latest reply");
  const listedCached = await adapter.listSessions();
  assert.equal(listedCached[0].preview, "Turn 2 latest reply");
  const detail = await adapter.getSessionDetail(sid, { limit: "all" });
  assert.equal(detail.session.preview, "Turn 2 latest reply");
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
});
