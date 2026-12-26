import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as timeout } from "node:timers/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createAntigravityAdapter } from "../server/adapters/antigravity.mjs";
import { createHubServer } from "../server/index.mjs";

const sessionId = "desktop-conversation-id";
const userPrompt = "Evaluate the synthetic example";
const rootReply = "The original Hub turn has finished.";
const followupPrompt = "Native user follow-up";
const followupReply = "Output from a different native turn";

function step(step_index, type, content, status = "DONE") {
  return { step_index, type, content, status, created_at: "2026-01-01T00:00:00Z" };
}

async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "harness-antigravity-test-"));
  const home = path.join(temp, "desktop");
  const daemon = path.join(home, "daemon");
  const logs = path.join(home, "brain", sessionId, ".system_generated", "logs");
  const projectsDir = path.join(temp, "desktop-projects");
  const swarmDir = path.join(path.dirname(logs), "swarm");
  const cwd = path.join(temp, "workspace");
  await Promise.all([daemon, logs, projectsDir, cwd].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(path.join(projectsDir, "example.json"), JSON.stringify({
    id: "desktop-project-id",
    projectResources: { resources: [{ folderUri: pathToFileURL(cwd).href }] },
  }));
  let created = false;
  let runState = "RUN_STATE_IDLE";
  let rejectSends = false;
  let canCancel = false;
  let trajectorySteps = null;
  let beforeNativeSend;
  const calls = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers["x-antigravity-csrf-token"], "synthetic-token");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const rpcName = req.url.split("/").at(-1);
      calls.push({ rpcName, body });
      let result = {};
      if (rpcName === "CreateConversation") {
        created = true;
        result = { conversation: { id: sessionId } };
      } else if (rpcName === "GetConversation" && created) {
        result = { id: sessionId, state: { runState } };
      } else if (rpcName === "GetAllCascadeTrajectories") {
        result = { trajectorySummaries: created ? {
          [sessionId]: { summary: "Native conversation", status: runState },
        } : {} };
      } else if (rpcName === "GetUserStatus") {
        result = { userStatus: { cascadeModelConfigData: {
          defaultOverrideModelConfig: { modelOrAlias: { model: "EXAMPLE_HIGH" } },
          clientModelConfigs: [
            { modelId: "example-high", modelOrAlias: { model: "EXAMPLE_HIGH" }, label: "Example High" },
          ],
        } } };
      } else if (rpcName === "SendUserCascadeMessage" && created && !rejectSends) {
        await beforeNativeSend?.(body);
        runState = "RUN_STATE_RUNNING";
      } else if (rpcName === "GetCascadeTrajectorySteps" && trajectorySteps) {
        result = { steps: trajectorySteps.slice(body.stepOffset || 0) };
      } else if (rpcName === "CancelCascadeInvocation" && canCancel) {
        result = {};
      } else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeFile(path.join(daemon, "hub_fixture.json"), JSON.stringify({
    pid: process.pid, httpPort: server.address().port, csrfToken: "synthetic-token",
  }));
  const pendingPolls = [];
  let releaseAll = false;
  const adapter = createAntigravityAdapter({
    config: { antigravityHome: home, antigravityProjectsDir: projectsDir },
    discovery: {
      getSnapshot: () => ({ localHarnesses: [{ id: "antigravity", available: true, running: true }] }),
    },
    wait: () => releaseAll ? Promise.resolve() : new Promise((resolve) => pendingPolls.push(resolve)),
    watchMs: 2000,
  });
  t.after(async () => {
    releaseAll = true;
    pendingPolls.splice(0).forEach((resolve) => resolve());
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    adapter,
    calls,
    cwd,
    temp,
    set created(value) { created = value; },
    set runState(value) { runState = value; },
    set rejectSends(value) { rejectSends = value; },
    set canCancel(value) { canCancel = value; },
    set trajectorySteps(value) { trajectorySteps = value; },
    set beforeNativeSend(value) { beforeNativeSend = value; },
    async saveSwarm(workerPhase) {
      await mkdir(swarmDir, { recursive: true });
      await writeFile(path.join(swarmDir, "members.json"), JSON.stringify({
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", conversation_id: sessionId },
          worker: { role: "worker", phase: workerPhase, conversation_id: "desktop-worker" },
          old: { role: "worker", phase: "KILLED", conversation_id: "finished-worker" },
        },
      }));
    },
    setPending(value, { id = sessionId, status = "RUN_STATE_IDLE", parentId = "" } = {}) {
      const db = new DatabaseSync(path.join(home, "conversation_summaries.db"));
      try {
        db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, not_fully_idle INTEGER, killed INTEGER, status TEXT, parent_conversation_id TEXT)");
        db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, 0, ?, ?)").run(id, Number(value), status, parentId);
      } finally {
        db.close();
      }
    },
    async save(steps) {
      await writeFile(path.join(logs, "transcript.jsonl"), steps.map((row) => JSON.stringify(row) + "\n").join(""));
    },
    async saveFull(steps) {
      await writeFile(path.join(logs, "transcript_full.jsonl"), steps.map((row) => JSON.stringify(row) + "\n").join(""));
    },
    async saveStepOutput(stepIndex, text) {
      const stepDir = path.join(path.dirname(logs), "steps", String(stepIndex));
      await mkdir(stepDir, { recursive: true });
      await writeFile(path.join(stepDir, "output.txt"), text);
    },
    async poll() {
      while (!pendingPolls.length) await timeout(5);
      pendingPolls.shift()();
    },
  };
}

test("native swarm activity converges across list, detail and idle checks", async (t) => {
  const state = await fixture(t);
  const { adapter } = state;
  const worker = { id: "desktop-worker", parentId: sessionId };
  state.created = true;
  await state.save([step(1, "USER_INPUT", userPrompt)]);
  await state.saveSwarm("RUNNING");
  state.setPending(false, worker);
  assert.equal((await adapter.listSessions())[0].status, "idle");
  assert.equal((await adapter.getSessionDetail(sessionId)).session.status, "idle");
  assert.equal(await adapter.isSessionActuallyIdle(sessionId), true);

  state.setPending(true, worker);
  assert.equal((await adapter.listSessions())[0].status, "running");
  assert.equal((await adapter.getSessionDetail(sessionId)).session.status, "running");
  assert.equal(await adapter.isSessionActuallyIdle(sessionId), false);
  state.setPending(false, worker);
  await state.saveSwarm("QUEUED");
  assert.equal(await adapter.isSessionActuallyIdle(sessionId), false);
  await state.saveSwarm("RUNNING");
  assert.equal(await adapter.isSessionActuallyIdle(sessionId), true);
});

test("native ID is available while running and a desktop reply stays on the same thread", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  const { adapter, calls, cwd } = state;
  assert.equal(adapter.getDescriptor().available, true);
  let onStarted;
  const started = new Promise((resolve) => { onStarted = resolve; });
  const emitted = [];
  const running = adapter.startTurn({
    cwd, prompt: userPrompt, title: "Synthetic title", model: "example-high",
    onEvent(event) {
      emitted.push(event);
      if (event.type === "turn.started") onStarted(event);
    },
  });
  const event = await Promise.race([started, running]);
  assert.equal(event.sessionId, sessionId);
  assert.deepEqual(calls.map((entry) => entry.rpcName), ["GetUserStatus", "CreateConversation", "SendUserCascadeMessage"]);
  assert.deepEqual(calls[1].body, { projectId: "desktop-project-id", title: "Synthetic title", model: "example-high" });
  assert.deepEqual(calls[2].body, {
    cascadeId: sessionId,
    items: [{ text: userPrompt }],
    cascadeConfig: { plannerConfig: { requestedModel: { model: "EXAMPLE_HIGH" } } },
  });

  await state.save([step(0, "USER_INPUT", userPrompt)]);
  const active = await adapter.getSessionDetail(sessionId);
  assert.equal(active.session.id, sessionId);
  assert.equal(active.session.nativeClient, "antigravity");
  assert.equal(active.session.nativeResumeMode, "shared");
  assert.equal(active.session.status, "running");
  assert.equal(active.activeTurnId, event.turnId);
  assert.deepEqual(active.messages.map((item) => item.text), [userPrompt]);
  assert.equal((await adapter.listSessions())[0].id, sessionId);
  await assert.rejects(adapter.startTurn({ sessionId, prompt: "Duplicate Hub launch" }), { statusCode: 409 });

  // Simulate the native desktop adding a reply while the Hub still observes the original work.
  await state.save([
    step(0, "USER_INPUT", userPrompt),
    step(1, "PLANNER_RESPONSE", rootReply),
    step(2, "USER_INPUT", followupPrompt),
    step(3, "PLANNER_RESPONSE", followupReply, "RUNNING"),
  ]);
  assert.equal((await adapter.interruptTurn({ runId: event.runId })).ok, false);
  await state.poll();
  const result = await running;
  assert.equal(result.reply, rootReply);
  assert.equal(result.sessionId, sessionId);
  const both = await adapter.getSessionDetail(sessionId);
  assert.equal(both.session.status, "running");
  assert.deepEqual(both.messages.map((item) => item.text), [userPrompt, rootReply, followupPrompt, followupReply]);
  assert.equal(both.activeTurnId, null);
  assert.equal(calls.filter((entry) => entry.rpcName === "SendUserCascadeMessage").length, 1);
  assert.equal(emitted.some((item) => item.message?.text === followupReply), false);
  await assert.rejects(adapter.startTurn({ sessionId, prompt: "Do not replace native work" }), { statusCode: 409 });
});

test("unknown acknowledgement is reported without duplicate submission", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  state.rejectSends = true;
  await assert.rejects(state.adapter.startTurn({ prompt: userPrompt }), {
    statusCode: 502, requiresNativeReview: true, nativeSessionId: sessionId,
  });
  assert.deepEqual(state.calls.map(({ rpcName }) => rpcName), ["GetUserStatus", "CreateConversation", "SendUserCascadeMessage"]);
  assert.equal(state.calls[1].body.projectId, undefined);
  assert.equal(state.calls[1].body.model, "example-high");
});

test("an acknowledged Antigravity insertion keeps its Hub turn open until the corrected reply", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  const { adapter, calls } = state;
  const { promise: started, resolve } = Promise.withResolvers();
  const events = [];
  const running = adapter.startTurn({ prompt: userPrompt, onEvent(event) {
    events.push(event);
    if (event.type === "turn.started") resolve(event);
  } });
  const { turnId } = await Promise.race([started, running]);
  const corrected = "Output adjusted by the inserted message";
  await state.save([step(0, "USER_INPUT", userPrompt), step(1, "PLANNER_RESPONSE", rootReply)]);
  const detail = await adapter.getSessionDetail(sessionId);
  assert.equal(detail.canSteer, true);
  assert.equal(detail.supportsSteer, true);
  assert.equal(detail.activeTurnId, turnId);
  assert.equal(adapter.getDescriptor().supportsSteer, true);

  const request = { sessionId, expectedTurnId: turnId, prompt: userPrompt };
  await assert.rejects(adapter.steerTurn({ ...request, expectedTurnId: "stale-id" }), { statusCode: 409, code: "ANTIGRAVITY_TURN_CHANGED" });
  await assert.rejects(adapter.steerTurn({ ...request, inputImages: [{}] }), { statusCode: 415 });
  const { promise: sending, resolve: onSend } = Promise.withResolvers();
  const { promise: releaseSend, resolve: finishSend } = Promise.withResolvers();
  state.beforeNativeSend = async (body) => {
    assert.equal(body.deliveryStrategy, "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION");
    onSend();
    await releaseSend;
  };
  const insertion = adapter.steerTurn(request);
  await sending;
  try {
    await assert.rejects(adapter.steerTurn(request), { statusCode: 409 });
  } finally {
    finishSend();
  }
  const receipt = await insertion;
  assert.deepEqual(receipt, { sessionId, turnId, steered: true, delivery: "steering", clientMessageId: receipt.clientMessageId });
  const sends = calls.filter(({ rpcName }) => rpcName === "SendUserCascadeMessage");
  assert.equal(sends.length, 2);
  assert.equal(sends[1].body.clientMessageId, receipt.clientMessageId);

  const sameTurnInput = { status: "CORTEX_STEP_STATUS_DONE",
    userInput: { clientMessageId: receipt.clientMessageId }, metadata: { isInterruptingStep: true } };
  state.trajectorySteps = [{}, {}, sameTurnInput];
  const steps = [step(0, "USER_INPUT", userPrompt), step(1, "PLANNER_RESPONSE", rootReply), step(2, "USER_INPUT", userPrompt)];
  await state.save(steps);
  await state.poll();
  await state.poll();
  assert.equal(events.some((event) => event.type === "turn.completed"), false);
  assert.equal((await adapter.getSessionDetail(sessionId)).activeTurnId, turnId);

  await state.save([...steps, step(3, "PLANNER_RESPONSE", corrected), step(4, "USER_INPUT", followupPrompt),
    step(5, "PLANNER_RESPONSE", followupReply, "RUNNING")]);
  await state.poll();
  assert.deepEqual(await running, { sessionId, turnId, reply: corrected });
  assert.equal(events.some((event) => event.message?.text === followupReply), false);
  const persisted = await adapter.getSessionDetail(sessionId);
  assert.equal(persisted.messages.filter((row) => row.role === "user" && row.text === userPrompt).length, 2);
  assert.equal(persisted.messages.filter((row) => row.steering && row.delivery === "steering").length, 1);
  assert.equal(persisted.activeTurnId, null);
});

test("the Hub steering HTTP route accepts an external Antigravity turn without a Hub ID", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  state.created = true;
  state.runState = "RUN_STATE_RUNNING";
  await state.save([step(0, "USER_INPUT", userPrompt)]);
  const { adapter, calls, temp } = state;
  const adapters = {
    getAdapter: (id) => id === "antigravity" ? adapter : null,
    getSessionDetail: (_harness, id, options) => adapter.getSessionDetail(id, options),
    async steerTurn(harness, params) {
      assert.equal(harness, "antigravity");
      return adapter.steerTurn(params);
    },
    async startTurn() { assert.fail("A steering request must not start another turn"); },
  };
  const hub = await createHubServer({ host: "127.0.0.1", port: 0, dataDir: path.join(temp, "data"),
    memoryDir: path.join(temp, "memory"), noMdns: true, localOnly: true, discovery: {}, memory: {}, adapters });
  t.after(() => hub.stop());
  const detailRoute = "/api/sessions/antigravity/" + sessionId;
  const read = async () => (await fetch(hub.url + detailRoute)).json();
  const post = (overrides = {}, origin = hub.url) => fetch(hub.url + "/api/sessions/antigravity/send", {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ sessionId, steer: true, prompt: followupPrompt, ...overrides }),
  });
  const before = await read();
  assert.equal(before.canSteer, true);
  assert.equal(before.activeTurnId, null);
  assert.equal((await post({}, "https://example.invalid")).status, 403);
  assert.equal((await post({ expectedTurnId: "stale-hub-id" })).status, 409);
  const response = await post();
  assert.equal(response.status, 200);
  const accepted = await response.json();
  assert.equal(accepted.steered, true);
  assert.equal(accepted.delivery, "steering");
  assert.equal(accepted.sessionId, sessionId);
  assert.equal(accepted.turnId, undefined);
  const sends = () => calls.filter(({ rpcName }) => rpcName === "SendUserCascadeMessage");
  assert.deepEqual(sends().map(({ body }) => body), [{ cascadeId: sessionId, items: [{ text: followupPrompt }],
    deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION", clientMessageId: accepted.clientMessageId }]);

  state.rejectSends = true;
  assert.equal((await post({ prompt: "ambiguous send" })).status, 502);
  assert.equal(sends().length, 2, "an uncertain reply must not trigger a second native send");
  await state.save([step(0, "USER_INPUT", userPrompt), step(1, "USER_INPUT", followupPrompt), step(2, "PLANNER_RESPONSE", followupReply)]);
  state.runState = "RUN_STATE_IDLE";
  assert.equal((await post({ prompt: "idle session" })).status, 409);
  assert.equal(sends().length, 2);
  const after = await read();
  assert.equal(after.canSteer, false);
  assert.equal(after.messages.filter((row) => row.role === "user" && row.text === followupPrompt).length, 1);
});

test("two intentional identical prompts remain separate at the same native timestamp", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  let session;
  const rows = [];
  for (let index = 0; index < 2; index++) {
    const { promise: started, resolve } = Promise.withResolvers();
    const running = state.adapter.startTurn({ ...(session ? { sessionId: session } : {}), prompt: userPrompt,
      onEvent(event) { if (event.type === "turn.started") resolve(event); },
    });
    session = (await Promise.race([started, running])).sessionId;
    rows.push(step(index * 2, "USER_INPUT", userPrompt), step(index * 2 + 1, "PLANNER_RESPONSE", rootReply));
    await state.save(rows);
    state.runState = "RUN_STATE_IDLE";
    await state.poll();
    assert.equal((await running).reply, rootReply);
    const { messages } = await state.adapter.getSessionDetail(session);
    assert.deepEqual(messages.filter((item) => item.role === "user").map((item) => item.id),
      index === 0 ? ["antigravity-0"] : ["antigravity-0", "antigravity-2"]);
    assert.equal(state.calls.filter(({ rpcName }) => rpcName === "SendUserCascadeMessage").length, index + 1);
  }
});

test("native models and workspace permission settings are inherited on continuation", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  state.rejectSends = true;
  await assert.rejects(state.adapter.startTurn({ prompt: userPrompt }), { statusCode: 502 });
  state.rejectSends = false;
  let onStarted;
  const started = new Promise((resolve) => { onStarted = resolve; });
  const pending = state.adapter.startTurn({
    sessionId, prompt: followupPrompt,
    onEvent(evt) { if (evt.type === "turn.started") onStarted(); },
  });
  await Promise.race([started, pending]);
  assert.deepEqual(state.calls.at(-1), {
    rpcName: "SendUserCascadeMessage", body: { cascadeId: sessionId, items: [{ text: followupPrompt }] },
  });
  await state.save([step(0, "USER_INPUT", followupPrompt), step(1, "PLANNER_RESPONSE", followupReply)]);
  state.runState = "RUN_STATE_IDLE";
  await state.poll();
  assert.equal((await pending).reply, followupReply);
  const names = state.calls.map((entry) => entry.rpcName);
  assert.equal(names.every((name) => !/permission|annotation|setting/i.test(name)), true);
});

test("native reply during generation leaves an ambiguous Hub result unclaimed", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  let onStarted;
  const started = new Promise((resolve) => { onStarted = resolve; });
  const pending = state.adapter.startTurn({
    prompt: userPrompt,
    onEvent(evt) { if (evt.type === "turn.started") onStarted(); },
  });
  const rejection = assert.rejects(pending, { statusCode: 409, requiresNativeReview: true, nativeSessionId: sessionId });
  await Promise.race([started, pending]);
  await state.save([
    step(0, "USER_INPUT", userPrompt),
    step(1, "PLANNER_RESPONSE", "Incomplete answer", "RUNNING"),
    step(2, "USER_INPUT", followupPrompt),
  ]);
  await state.poll();
  await rejection;
  const detail = await state.adapter.getSessionDetail(sessionId);
  assert.equal(detail.session.status, "running");
  assert.equal(detail.messages.at(-1).text, followupPrompt);
  assert.ok(state.calls.every((call) => call.rpcName !== "CancelCascadeInvocation"));
});

test("swarm keeps a parked coordinator live until the resumed final reply", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  let onStarted;
  const started = new Promise((resolve) => { onStarted = resolve; });
  const emitted = [];
  const pending = state.adapter.startTurn({
    prompt: userPrompt,
    onEvent(evt) {
      emitted.push(evt);
      if (evt.type === "turn.started") onStarted();
    },
  });
  await Promise.race([started, pending]);
  const partial = [
    step(0, "USER_INPUT", userPrompt),
    step(1, "PLANNER_RESPONSE", "Waiting for worker"),
  ];
  await state.save(partial);
  await state.saveSwarm("RUNNING");
  state.runState = "RUN_STATE_IDLE";
  await state.poll();
  assert.equal((await state.adapter.getSessionDetail(sessionId)).session.status, "running");

  const resumed = [...partial, step(2, "USER_INPUT_REENTRY", "Swarm board notification")];
  await state.save(resumed);
  await state.saveSwarm("KILLED");
  state.setPending(true);
  await state.poll();
  assert.equal((await state.adapter.getSessionDetail(sessionId)).session.status, "running");
  assert.equal(emitted.some((event) => event.type === "turn.completed"), false);

  await state.save([...resumed, step(3, "PLANNER_RESPONSE", rootReply)]);
  state.setPending(false);
  await state.poll();
  assert.equal((await pending).reply, rootReply);
  assert.equal(emitted.filter((event) => event.type === "turn.completed").length, 1);
});

test("desktop resume and explicit stop respect the active swarm members", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  state.rejectSends = true;
  await assert.rejects(state.adapter.startTurn({ prompt: userPrompt }), { statusCode: 502 });
  state.rejectSends = false;
  state.canCancel = true;
  await state.saveSwarm("RUNNING");
  const worker = { id: "desktop-worker", parentId: sessionId };
  state.setPending(true, worker);
  const sendsBefore = state.calls.filter(({ rpcName }) => rpcName === "SendUserCascadeMessage").length;
  await assert.rejects(state.adapter.startTurn({ sessionId, prompt: followupPrompt }), { statusCode: 409 });
  assert.equal(state.calls.filter(({ rpcName }) => rpcName === "SendUserCascadeMessage").length, sendsBefore);
  assert.deepEqual(await state.adapter.interruptTurn({ sessionId }), { ok: true });
  assert.deepEqual(state.calls.filter(({ rpcName }) => rpcName === "CancelCascadeInvocation")
    .map(({ body }) => body.cascadeId).sort(), [sessionId, "desktop-worker"]);
  state.setPending(false, worker);
  assert.deepEqual(await state.adapter.interruptTurn({ sessionId }), { ok: true });
  assert.deepEqual(state.calls.filter(({ rpcName }) => rpcName === "CancelCascadeInvocation")
    .slice(2).map(({ body }) => body.cascadeId), [sessionId]);
});

test("transcript_full.jsonl and steps/<idx>/output.txt prevent 4KB diagnostic truncation", { timeout: 5000 }, async (t) => {
  const state = await fixture(t);
  const fullReply = "Opening analysis.\n\n" + "Detailed middle evidence.".repeat(220) + "\n\nFinal conclusion END_FULL";
  const truncatedReply = fullReply.slice(0, 800) + "<truncated 2525 bytes>" + fullReply.slice(-800);
  const fullToolOutput = "Command exited with code 0.\nOutput:\n" + "full-tool-line\n".repeat(600) + "TOOL_END_OK";
  await state.save([
    step(0, "USER_INPUT", userPrompt),
    step(1, "GENERIC", "Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:01Z\n\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/output.txt.\nHere is a preview with the middle of the output truncated:\n\nCommand exited with code 0.\n<truncated 8000 of 12000 bytes from the middle of the output>"),
    step(2, "PLANNER_RESPONSE", truncatedReply),
  ]);
  await state.saveFull([
    step(0, "USER_INPUT", userPrompt),
    step(1, "GENERIC", "Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:01Z\n\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/output.txt.\nHere is a preview with the middle of the output truncated:\n\nCommand exited with code 0.\n<truncated 8000 of 12000 bytes from the middle of the output>"),
    step(2, "PLANNER_RESPONSE", fullReply),
  ]);
  await state.saveStepOutput(1, fullToolOutput);

  const detail = await state.adapter.getSessionDetail(sessionId);
  const toolMsg = detail.messages.find((m) => m.id === "antigravity-1");
  const assistantMsg = detail.messages.find((m) => m.id === "antigravity-2");
  assert.equal(assistantMsg.text, fullReply);
  assert.ok(!assistantMsg.text.includes("已截断"));
  assert.ok(toolMsg.text.includes("TOOL_END_OK") && toolMsg.text.length > 9000);
});
