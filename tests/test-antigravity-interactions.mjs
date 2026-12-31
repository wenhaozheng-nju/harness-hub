import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { createAntigravityAdapter } from "../server/adapters/antigravity.mjs";
import { createAdapterRegistry } from "../server/adapters/registry.mjs";
import { createHubServer } from "../server/index.mjs";
import { createInteractionStore } from "../server/lib/interactions.mjs";

test("Antigravity observes parked desktop requests, handles permissions, and replies to the exact native step", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-antigravity-interactions-"));
  const oldDisabled = process.env.HARNESS_HUB_DISABLE_AGY_OBSERVER;
  delete process.env.HARNESS_HUB_DISABLE_AGY_OBSERVER;
  t.after(() => {
    if (oldDisabled === undefined) delete process.env.HARNESS_HUB_DISABLE_AGY_OBSERVER;
    else process.env.HARNESS_HUB_DISABLE_AGY_OBSERVER = oldDisabled;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const agyHome = path.join(tmp, ".gemini", "antigravity");
  const projectsDir = path.join(tmp, ".gemini", "config", "projects");
  const daemonDir = path.join(agyHome, "daemon");
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });

  const sessionId = "fixture-conversation";
  const trajectoryId = "fixture-trajectory";
  const askQuestion = {
    questions: [
      {
        question: "Which outputs should be included?",
      multiSelect: true,
        options: [
        { id: "summary-id", value: "summary-wire", text: "Summary" },
        { value: "table-id", title: "Table" },
        ],
      },
    ],
  };
  const elicitation = {
    serverName: "fixture-mcp",
    message: "Provide output label",
    requestedSchemaJson: JSON.stringify({
      type: "object",
      properties: { label: { type: "string" } },
      required: ["label"],
    }),
  };
  const step = (stepIndex, request) => ({
    status: "CORTEX_STEP_STATUS_WAITING",
    metadata: { sourceTrajectoryStepInfo: { trajectoryId, stepIndex } },
    ...request,
  });
  const earlier = Array.from({ length: 25 }, () => ({ status: "CORTEX_STEP_STATUS_DONE" }));
  let steps = [
    ...earlier,
    step(61, { askQuestion }),
    step(62, {
      status: "CORTEX_STEP_STATUS_RUNNING",
      requestedInteraction: { elicitation },
    }),
  ];
  const offsets = [];
  const replies = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const method = req.url.split("/").at(-1);
    let response = {};
    if (method === "GetAllCascadeTrajectories") {
      response = {
        trajectorySummaries: {
          [sessionId]: {
            trajectoryId,
            status: "CASCADE_RUN_STATUS_IDLE",
            stepCount: steps.length,
          },
        },
      };
    } else if (method === "GetCascadeTrajectorySteps") {
      assert.equal(body.cascadeId, sessionId);
      offsets.push(body.stepOffset || 0);
      response = { steps: steps.slice(body.stepOffset || 0) };
    } else if (method === "HandleCascadeUserInteraction") {
      replies.push(body);
    } else if (method === "GetUserStatus") {
      response = { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(response));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  fs.writeFileSync(
    path.join(daemonDir, "hub_fixture.json"),
    JSON.stringify({
      pid: process.pid,
      httpPort: server.address().port,
      csrfToken: "fixture-csrf-token",
    })
  );

  const interactions = createInteractionStore();
  const events = [];
  let markObserved;
  const observed = new Promise((resolve) => {
    markObserved = resolve;
  });
  const unsub = interactions.subscribe((event) => {
    events.push(event);
    if (events.filter((item) => item.type === "interaction.requested").length === 2) {
      markObserved();
    }
  });
  t.after(unsub);

  const adapter = createAntigravityAdapter({
    config: { antigravityHome: agyHome, antigravityProjectsDir: projectsDir },
    interactions,
  });
  t.after(() => adapter.stopObserver());

  adapter.startObserver();
  await Promise.race([
    observed,
    new Promise((_, reject) => {
      AbortSignal.timeout(4000).addEventListener(
        "abort",
        () => reject(new Error("Desktop requests were not observed")),
        { once: true }
      );
    }),
  ]);

  assert.deepEqual(
    offsets.slice(0, 2),
    [3, 0],
    "an idle desktop trajectory is probed at tail offset first, then read authoritatively"
  );

  const [question, form] = adapter.listPendingInteractions();
  assert.equal(question.kind, "user_input");
  assert.equal(question.questions[0].isMultiSelect, true);
  assert.equal(question.questions[0].options[0].value, "summary-id");
  assert.equal(question.questions[0].options[1].id, "table-id");
  assert.equal(form.kind, "form_elicitation");
  assert.deepEqual(form.schema.properties.label, { type: "string" });
  assert.equal(adapter.isSessionIdle(sessionId), false);

  await adapter.ensureObservingThread(sessionId);
  assert.equal(events.length, 2, "a repeat observation does not re-open the same prompts");

  const invalid = await adapter.respondToInteraction({
    requestId: "unknown",
    sessionId,
    body: { answers: { q1: ["Table"] } },
  });
  assert.equal(invalid.notFound, true);
  assert.equal(replies.length, 0, "an unknown request must not be sent to a different prompt");

  const response = await adapter.respondToInteraction({
    requestId: question.requestId,
    sessionId,
    body: { answers: { q1: ["summary-wire", "Table"] } },
  });
  assert.equal(response.ok, true);
  assert.equal(replies[0].interaction.trajectoryId, trajectoryId);
  assert.equal(
    replies[0].interaction.stepIndex,
    61,
    "the native index can differ from the returned array offset"
  );
  assert.deepEqual(replies[0].interaction.askQuestion.responses[0].selectedOptionIds, [
    "summary-id",
    "table-id",
  ]);
  assert.equal(replies[0].interaction.askQuestion.responses[0].isMultiSelect, true);
  assert.equal(replies[0].interaction.askQuestion.responses[0].writeInResponse, "");

  await adapter.ensureObservingThread(sessionId);
  assert.deepEqual(
    adapter.listPendingInteractions().map((entry) => entry.requestId),
    [form.requestId],
    "native propagation delay must not make an answered question appear again"
  );

  const result = await adapter.respondToInteraction({
    requestId: form.requestId,
    sessionId,
    body: { action: "accept", content: { label: "fixture-answer" } },
  });
  assert.equal(result.ok, true);
  assert.equal(replies[1].interaction.stepIndex, 62);
  assert.deepEqual(replies[1].interaction.elicitation, {
    action: "accept",
    contentJson: '{"label":"fixture-answer"}',
  });
  assert.equal(adapter.listPendingInteractions().length, 0);
  assert.equal(events.filter((event) => event.type === "interaction.resolved").length, 2);

  // Verify idle check turns true once steps are marked done
  steps = [...earlier];
  await adapter.ensureObservingThread(sessionId);
  assert.equal(adapter.isSessionIdle(sessionId), true);

  // Verify anti-stale-trajectory protection when a step is replaced by a different trajectory
  steps = [...earlier, step(63, { requestedInteraction: { askQuestion } })];
  const [stale] = await adapter.ensureObservingThread(sessionId);
  assert.ok(stale?.requestId);
  steps = [
    ...earlier,
    step(63, {
      requestedInteraction: { askQuestion },
      metadata: {
        sourceTrajectoryStepInfo: { trajectoryId: "replacement-trajectory", stepIndex: 63 },
      },
    }),
  ];
  const rejected = await adapter.respondToInteraction({
    requestId: stale.requestId,
    sessionId,
    body: { action: "cancel" },
  });
  assert.equal(rejected.notFound, true);
  assert.equal(
    replies.length,
    2,
    "a stale prompt cannot target a replacement trajectory at the same index"
  );

  // Verify file permission & runCommand confirmation payloads
  steps = [
    ...earlier,
    step(64, {
      requestedInteraction: {
        filePermission: {
          absolutePathUri: "file:///workspace/project/config.json",
          blockReason: "OUTSIDE_WORKSPACE",
        },
      },
    }),
    step(65, {
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      runCommand: {
        commandLine: "npm test",
        cwd: "/workspace/project",
      },
    }),
  ];
  const [filePerm, cmdPerm] = await adapter.ensureObservingThread(sessionId);
  assert.equal(filePerm.kind, "approval");
  assert.equal(cmdPerm.kind, "approval");

  const filePermRes = await adapter.respondToInteraction({
    requestId: filePerm.requestId,
    sessionId,
    body: { decision: "acceptForSession" },
  });
  assert.equal(filePermRes.ok, true);
  assert.deepEqual(replies[2].interaction.filePermission, {
    allow: true,
    scope: "PERMISSION_SCOPE_CONVERSATION",
    absolutePathUri: "file:///workspace/project/config.json",
  });

  const cmdPermRes = await adapter.respondToInteraction({
    requestId: cmdPerm.requestId,
    sessionId,
    body: { decision: "accept" },
  });
  assert.equal(cmdPermRes.ok, true);
  assert.deepEqual(replies[3].interaction.runCommand, {
    confirm: true,
    proposedCommandLine: "npm test",
    submittedCommandLine: "npm test",
  });

  adapter.stopObserver();

  // End-to-end Hub server SSE and session-scoped workbench response route.
  steps = [...earlier, step(66, { requestedInteraction: { askQuestion } })];
  const hubStateDir = path.join(tmp, "hub-state");
  fs.mkdirSync(hubStateDir, { recursive: true });
  const prevCodexObserver = process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;
  process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER = "1";
  const hubInteractions = createInteractionStore();
  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    noMdns: true,
    localOnly: true,
    dataDir: hubStateDir,
    workspaces: [tmp],
    interactions: hubInteractions,
    memory: {},
    discovery: {},
    adapters: createAdapterRegistry({
      config: {
        stateDir: hubStateDir,
        antigravityNative: true,
        antigravityObserverPollMs: 120,
        antigravityHome: agyHome,
        antigravityProjectsDir: projectsDir,
      },
      discovery: {},
      interactions: hubInteractions,
    }),
  });
  t.after(async () => {
    if (prevCodexObserver === undefined) delete process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER;
    else process.env.HARNESS_HUB_DISABLE_CODEX_OBSERVER = prevCodexObserver;
    await hub.stop?.();
  });

  const base = hub.url;
  const streamAbort = new AbortController();
  try {
    const sseResp = await fetch(`${base}/api/events`, {
      signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(8000)]),
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readSseEvent = async (targetType) => {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) {
          const part = await reader.read();
          assert.equal(part.done, false, `SSE ended before ${targetType}`);
          buffer += decoder.decode(part.value, { stream: true });
          continue;
        }
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const line = frame.split("\n").find((value) => value.startsWith("data: "));
        if (!line) continue;
        const parsed = JSON.parse(line.slice(6));
        if (parsed.type === targetType) return parsed;
      }
    };

    const reqEvent = await readSseEvent("interaction.requested");
    assert.equal(reqEvent.interaction.sessionId, sessionId);

    const pendingResp = await fetch(`${base}/api/interactions?harness=antigravity`).then((r) =>
      r.json()
    );
    assert.equal(pendingResp.interactions[0].requestId, reqEvent.interaction.requestId);

    const answers = pendingResp.interactions[0].questions[0].options.map((option) => option.value);
    const answerResp = await fetch(
      `${base}/api/sessions/antigravity/${sessionId}/interactions/${encodeURIComponent(reqEvent.interaction.requestId)}/respond`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ answers: { q1: { answers } } }),
      }
    );
    assert.equal(answerResp.status, 200, await answerResp.clone().text());
    const resolvedEvent = await readSseEvent("interaction.resolved");
    assert.equal(resolvedEvent.requestId, reqEvent.interaction.requestId);
    assert.equal(replies.at(-1).interaction.stepIndex, 66);
    assert.deepEqual(replies.at(-1).interaction.askQuestion.responses[0].selectedOptionIds, [
      "summary-id",
      "table-id",
    ]);

    const afterResp = await fetch(`${base}/api/interactions?harness=antigravity`).then((r) =>
      r.json()
    );
    assert.deepEqual(afterResp.interactions, []);
  } finally {
    streamAbort.abort();
  }
});
