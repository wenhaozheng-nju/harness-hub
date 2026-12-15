import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHubServer } from "../server/index.mjs";

async function openEvents(hub, afterSeq, predicate, afterHello = () => {}, headers) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(hub.url + "/api/events?afterSeq=" + afterSeq, {
      headers,
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const decoder = new TextDecoder();
    const events = [];
    let pending = "";
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const frames = pending.split("\n\n");
      pending = frames.pop();
      for (const frame of frames) {
        const json = frame.split("\n").find((line) => line.startsWith("data: "));
        if (!json) continue;
        const event = JSON.parse(json.slice(6));
        events.push(event);
        if (event.type === "hello") afterHello();
        if (predicate(event)) return events;
      }
    }
    throw new Error("SSE stream ended before the expected event.");
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

function fixture(t, services = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-runtime-"));
  const hub = createHubServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    demo: true,
    discovery: {},
    memory: {},
    adapters: {},
    ...services,
  });
  t.after(async () => {
    await (await hub).stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, hub };
}

test("SSE replay coalesces snapshots and signals gaps and oversized replay batches", async (t) => {
  const setup = fixture(t);
  const hub = await setup.hub;
  const [firstHello] = await openEvents(hub, 0, (event) => event.type === "hello");
  hub.broadcastEvent({ type: "session.snapshot", session: { harness: "demo", id: "sample", title: "Old" } });
  hub.broadcastEvent({ type: "session.snapshot", harness: "demo", sessionId: "sample", session: { title: "New" } });
  const replay = await openEvents(hub, firstHello.seq, (event) => event.type === "session.snapshot");
  assert.equal(replay.length, 2);
  assert.equal(replay[1].session.title, "New");
  assert.equal(replay[0].seq, firstHello.seq);

  for (let index = 0; index < 10; index += 1) {
    hub.broadcastEvent({ type: "message.delta", text: "x".repeat(30_000) });
  }
  const [budgetReset] = await openEvents(hub, firstHello.seq, (event) => event.type === "hello");
  assert.equal(budgetReset.replayReset, true);
  hub.broadcastEvent({ type: "message.delta", text: "x".repeat(40_000) });
  const [gapReset] = await openEvents(hub, budgetReset.seq, (event) => event.type === "hello");
  assert.equal(gapReset.replayReset, true);
});

test("an EventSource retry resumes from its latest delivered id despite a stale URL", async (t) => {
  const hub = await fixture(t).hub;
  const [firstHello] = await openEvents(hub, 0, (event) => event.type === "hello");
  hub.broadcastEvent({ type: "fixture.received" });
  const [latestHello] = await openEvents(hub, 0, (event) => event.type === "hello");
  hub.broadcastEvent({ type: "fixture.missed" });
  const replay = await openEvents(hub, firstHello.seq, (event) => event.type === "fixture.missed",
    undefined, { "Last-Event-ID": String(latestHello.seq) });
  assert.deepEqual(replay.map((event) => event.type), ["hello", "fixture.missed"]);
  assert.equal(replay[0].seq, latestHello.seq, "The welcome frame must not skip undelivered events");
  assert.ok(replay[1].seq > latestHello.seq);
});

test("generated titles reach session details and SSE without replacing manual or native titles", async (t) => {
  const prompt = "Please investigate the checkout queue? See https://example.test/task?sig=fixture";
  const rawTitle = prompt.slice(0, 64);
  const sessions = new Map([
    ["legacy", { id: "legacy", title: rawTitle }],
    ["native", { id: "native", title: "Native title", nativeTitle: "Native title" }],
  ]);
  const sessionDetail = (id) => ({
    session: { ...sessions.get(id), harness: "demo", status: "idle" },
    messages: [{ role: "user", text: prompt }],
  });
  let nextId = 0;
  const { promise: generatorStarted, resolve: onGeneratorStart } = Promise.withResolvers();
  const { promise: generate, resolve: finishGeneration } = Promise.withResolvers();
  const model = { id: "fixture", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture" };
  const { hub: pendingHub } = fixture(t, {
    assistantAutoSessionTitles: true,
    discoverMasterProviders: async () => ({ models: [model], publicModels: [], health: {} }),
    callMasterLlm: async ({ messages }) => {
      assert.match(messages[0].content, /single concise title/);
      assert.doesNotMatch(messages[1].content, /example\.test|sig=fixture/);
      onGeneratorStart();
      await generate;
      return { text: "Checkout queue diagnosis" };
    },
    adapters: {
      async startTurn(_harness, { title, onEvent }) {
        const sessionId = "new-" + ++nextId;
        const turnId = "turn-" + nextId;
        sessions.set(sessionId, { id: sessionId, title: title || rawTitle });
        onEvent({ type: "turn.started", sessionId, turnId });
        return { sessionId, turnId, reply: "The queue is no longer blocked." };
      },
      async getSessionDetail(_harness, id) { return sessionDetail(id); },
      async listSessions() { return Array.from(sessions, ([id]) => sessionDetail(id).session); },
    },
  });
  t.after(() => finishGeneration());
  const hub = await pendingHub;
  const write = (route, body, method = "POST") => fetch(hub.url + route, {
    method,
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify(body),
  });
  const read = async (id) => (await fetch(hub.url + "/api/sessions/demo/" + id)).json();
  const initialTitle = "investigate the checkout queue";
  let send;
  const updated = await openEvents(hub, 0,
    (event) => event.type === "session.updated" && event.meta?.title === initialTitle,
    () => { send = write("/api/sessions/demo/send", { prompt }); });
  const started = await (await send).json();
  assert.equal(started.title, initialTitle);
  assert.equal(updated.at(-1).sessionId, started.sessionId);
  assert.equal((await read(started.sessionId)).session.title, initialTitle);
  assert.equal((await read("legacy")).session.title, initialTitle);
  assert.equal((await read("native")).session.title, "Native title");
  await Promise.race([generatorStarted, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("Title generation did not start")), 3000);
    t.after(() => clearTimeout(timer));
  })]);
  await write("/api/sessions/demo/" + started.sessionId, { title: "Manual title" }, "PATCH");
  finishGeneration();
  let nextSend;
  const refined = await openEvents(hub, 0,
    (event) => event.type === "session.updated" && event.meta?.title === "Checkout queue diagnosis",
    () => { nextSend = write("/api/sessions/demo/send", { prompt }); });
  assert.equal((await nextSend).status, 200);
  const next = refined.at(-1).sessionId;
  assert.equal((await read(started.sessionId)).session.title, "Manual title");
  assert.equal((await read(next)).session.title, "Checkout queue diagnosis");
  const list = await (await fetch(hub.url + "/api/sessions")).json();
  assert.equal(list.sessions.find(({ id }) => id === next).title, "Checkout queue diagnosis");
});

test("send exposes the adapter's canonical session and turn IDs while the turn is still active", async (t) => {
  let release;
  const active = new Promise((resolve) => { release = resolve; });
  const session = {
    id: "native-id", harness: "demo", status: "running",
    nativeSessionId: "native-id", nativeClient: "codex", nativeResumeMode: "shared",
  };
  const { hub: pendingHub } = fixture(t, { adapters: {
    async startTurn(_harness, { sessionId, onEvent }) {
      assert.equal(sessionId, "existing-alias");
      onEvent({
        type: "turn.started", sessionId: session.id, turnId: "turn-native",
        model: "fixture-model", reasoningEffort: "xhigh",
      });
      await active;
      return { sessionId: session.id, turnId: "turn-native", reply: "Complete." };
    },
    async getSessionDetail(_harness, id) {
      assert.equal(id, session.id);
      return { session, messages: [], activeTurnId: "turn-native" };
    },
  } });
  const hub = await pendingHub;
  try {
    const response = await fetch(hub.url + "/api/sessions/demo/send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ sessionId: "existing-alias", prompt: "Continue the sample" }),
    });
    assert.equal(response.status, 200);
    const started = await response.json();
    assert.equal(started.sessionId, session.id);
    assert.equal(started.turnId, "turn-native");
    assert.equal(started.model, "fixture-model");
    assert.equal(started.reasoningEffort, "xhigh");
    const detail = await (await fetch(hub.url + "/api/sessions/demo/native-id")).json();
    assert.equal(detail.session.nativeSessionId, session.id);
    assert.equal(detail.activeTurnId, started.turnId);
    assert.equal(detail.activeRunId, started.runId);
  } finally {
    release();
  }
});

test("turn completion keeps a delivered assistant message when the adapter closes with empty text", async (t) => {
  const sessionId = "sample";
  const turnId = "sample-turn";
  let nativeMessages = [];
  const { hub: pendingHub } = fixture(t, { adapters: {
    async startTurn(_harness, { onEvent }) {
      onEvent({ type: "turn.started", sessionId, turnId });
      onEvent({
        type: "message.completed", sessionId, turnId,
        message: { id: "sample-answer", role: "assistant", status: "completed", text: "Final answer." },
      });
      onEvent({ type: "turn.completed", sessionId, turnId, reply: "" });
      return { sessionId, turnId, reply: "" };
    },
    async getSessionDetail() {
      return { session: { id: sessionId, harness: "demo", status: "idle" }, messages: nativeMessages };
    },
  } });
  const hub = await pendingHub;
  let send;
  const events = await openEvents(hub, 0, (event) => event.type === "turn.completed", () => {
    send = fetch(hub.url + "/api/sessions/demo/send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ prompt: "Run the fixture" }),
    });
  });
  const response = await send;
  assert.equal(response.status, 200);
  const started = await response.json();
  assert.equal(events.at(-1).reply, "Final answer.");
  const detailUrl = hub.url + "/api/sessions/demo/" + sessionId;
  const completed = await fetch(detailUrl).then((response) => response.json());
  assert.equal(completed.terminalRunId, started.runId);
  assert.equal(completed.terminalTurnId, turnId);
  assert.equal(completed.terminalTurnStatus, "completed");
  nativeMessages = [{ id: "next-prompt", role: "user", createdAtMs: completed.terminalTurnEndedAtMs + 1 }];
  const later = await fetch(detailUrl).then((response) => response.json());
  assert.equal(later.terminalRunId, undefined, "A later native prompt supersedes the old Hub receipt");
});

test("refused operations retain session metadata and do not claim deletion or interruption", async (t) => {
  const sessionId = "sample";
  const session = { id: sessionId, harness: "demo", status: "running" };
  const { promise: finish, resolve: finishTurn } = Promise.withResolvers();
  const { hub: pendingHub } = fixture(t, { adapters: {
    async startTurn(_harness, { onEvent }) {
      onEvent({ type: "turn.started", sessionId, turnId: "turn" });
      await finish;
      return { sessionId, turnId: "turn", reply: "Done." };
    },
    async getSessionDetail() { return { session, messages: [] }; },
    async deleteSession() { return { ok: false }; },
    async interruptTurn() { return { ok: false }; },
  } });
  const hub = await pendingHub;
  const request = (route, method, body) => fetch(hub.url + route, {
    method,
    headers: { origin: hub.url, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    const detail = "/api/sessions/demo/" + sessionId;
    assert.equal((await request(detail, "PATCH", { pinned: true })).status, 200);
    const [hello] = await openEvents(hub, 0, (event) => event.type === "hello");
    assert.equal((await request(detail, "DELETE")).status, 409);
    const [afterDelete] = await openEvents(hub, 0, (event) => event.type === "hello");
    assert.equal(afterDelete.seq, hello.seq, "A refused delete must not broadcast a deletion");
    assert.equal((await request(detail, "GET").then((response) => response.json())).session.pinned, true);
    const sent = await request("/api/sessions/demo/send", "POST", { sessionId, prompt: "Fixture" }).then((r) => r.json());
    assert.equal((await request("/api/runs/" + sent.runId + "/interrupt", "POST")).status, 409);
    assert.equal((await request("/api/runs/unknown/interrupt", "POST")).status, 404);
    const health = () => request("/api/health-metrics", "GET").then((r) => r.json());
    assert.equal((await health()).activeRuns, 1);
    await openEvents(hub, 0, (event) => event.type === "turn.completed", finishTurn);
    assert.equal((await health()).activeRuns, 0);
    assert.equal((await request("/api/runs/" + sent.runId + "/interrupt", "POST")).status, 409);
  } finally {
    finishTurn();
  }
});

test("restart replays only outcome evidence tied to the saved assistant message", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-receipts-"));
  const receiptsFile = path.join(dataDir, "turn-receipts.json");
  fs.writeFileSync(receiptsFile, JSON.stringify([{
    runId: "run_0123456789ab",
    harness: "demo",
    sessionId: "sample",
    turnId: "previous",
    status: "running",
    assistantMessageId: "exact-message",
  }]), { mode: 0o600 });
  const assistantFile = path.join(dataDir, "assistant-threads.json");
  fs.writeFileSync(assistantFile, JSON.stringify({ threads: [{
    id: "sample-thread",
    turns: [
      { id: "recovered", status: "worker_running", dispatches: [
        { runId: "run_0123456789ab", sessionId: "sample", status: "running" },
      ] },
      { id: "unknown", status: "worker_running", dispatches: [
        { runId: "run_0123456789ac", sessionId: "sample", status: "running" },
      ] },
    ],
  }] }), { mode: 0o600 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const hub = await createHubServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    demo: true,
    adapters: {
      async getSessionDetail(harness, sessionId) {
        assert.equal(harness, "demo");
        assert.equal(sessionId, "sample");
        await gate;
        return {
          messages: [
            { id: "exact-message", role: "assistant", status: "completed", text: "Matched response." },
            { id: "later-message", role: "assistant", status: "completed", text: "Another response." },
          ],
        };
      },
    },
    discovery: {},
    memory: {},
  });
  t.after(async () => {
    await hub.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const events = await openEvents(hub, 0, (event) => event.type === "turn.completed", release);
  const completed = events.at(-1);
  assert.equal(completed.reply, "Matched response.");
  assert.equal(completed.runId, "run_0123456789ab");
  assert.equal(completed.recovered, true);
  assert.equal(fs.readFileSync(receiptsFile, "utf8"), "[]");
  const [recovered, unknown] = JSON.parse(fs.readFileSync(assistantFile, "utf8")).threads[0].turns;
  assert.equal(recovered.status, "needs_escalation");
  assert.equal(recovered.dispatches[0].status, "completed");
  assert.equal(recovered.dispatches[0].replyPreview, "Matched response.");
  assert.equal(unknown.status, "needs_escalation");
  assert.equal(unknown.dispatches[0].status, "error");
  assert.equal(unknown.dispatches[0].replyPreview, "");
});

test("shutdown interrupts owned turns and journals only their identifiers", async (t) => {
  let finishTurn;
  let emitTurnEvent;
  let ownedRunId;
  const { dataDir, hub: pendingHub } = fixture(t, {
    adapters: {
      async startTurn(harness, { runId, onEvent }) {
        assert.equal(harness, "demo");
        ownedRunId = runId;
        emitTurnEvent = onEvent;
        onEvent({ type: "turn.started", sessionId: "sample", turnId: "active" });
        onEvent({
          type: "message.created",
          sessionId: "sample",
          message: { role: "assistant", id: "partial", text: "Private sample response." },
        });
        return new Promise((resolve) => { finishTurn = resolve; });
      },
      async interruptTurn(harness, { runId, sessionId, turnId }) {
        assert.equal(harness, "demo");
        assert.equal(runId, ownedRunId);
        assert.equal(sessionId, undefined);
        assert.equal(turnId, "active");
        emitTurnEvent({ type: "turn.interrupted", sessionId: "sample", turnId });
        finishTurn({ sessionId: "sample", turnId, reply: "Private sample response." });
        return { ok: true };
      },
    },
  });
  const hub = await pendingHub;
  const response = await fetch(hub.url + "/api/sessions/demo/send", {
    method: "POST",
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify({ prompt: "Visit https://example.test/item?query=sample." }),
  });
  assert.equal(response.status, 200);
  await hub.stop();

  const receiptsFile = path.join(dataDir, "turn-receipts.json");
  assert.equal(fs.existsSync(receiptsFile), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(receiptsFile, "utf8")), [{
    runId: ownedRunId,
    harness: "demo",
    sessionId: "sample",
    turnId: "active",
    assistantMessageId: "partial",
    status: "interrupted",
  }]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(receiptsFile).mode & 0o777, 0o600);
  }
});
