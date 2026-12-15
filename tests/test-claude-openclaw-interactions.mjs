import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { createClaudeAdapter, createClaudeInteractionChannel } from "../server/adapters/claude.mjs";
import {
  createOpenClawAdapter,
  normalizeOpenClawAnswersPayload,
  normalizeOpenClawQuestionInteraction,
} from "../server/adapters/openclaw.mjs";
import { createRemoteNodeAdapter } from "../server/adapters/remote-node.mjs";

test("Claude routes an exact native question and preserves its labels across a retry", async () => {
  const events = [];
  const sent = [];
  const channel = createClaudeInteractionChannel({
    runId: "run-a",
    getSessionId: () => "session-a",
    emit: (event) => events.push(event),
    send: async (frame) => {
      sent.push(frame);
      if (sent.length === 1) throw new Error("transport unavailable");
    },
  });
  const raw = {
    type: "control_request",
    request_id: "native-id",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Which colors?",
            header: "Palette",
            multiSelect: true,
            options: [
              { label: "Blue", description: "Color one" },
              { label: "Green", description: "Color two" },
            ],
          },
        ],
      },
    },
  };
  assert.equal(channel.acceptFrame(raw), true);
  assert.equal(channel.acceptFrame(raw), true);
  assert.equal(events.length, 1, "repeated native frames must not duplicate a question");
  const { interaction } = events[0];
  assert.equal(interaction.questions[0].multiSelect, true);
  assert.equal(interaction.questions[0].options[0].description, "Color one");
  const { requestId } = interaction;
  const body = { action: "submit", answers: { q1: { answers: ["Blue", "Green"] } } };
  assert.equal((await channel.respond({ requestId, sessionId: "another-session", body })).notFound, true);
  assert.equal((await channel.respond({ requestId, sessionId: "session-a", body })).ok, false);
  assert.equal(events.length, 1, "transport failure must retain the browser question");
  assert.equal((await channel.respond({ requestId, sessionId: "session-a", body })).ok, true);
  assert.deepEqual(sent.at(-1), {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "native-id",
      response: {
        behavior: "allow",
        updatedInput: { ...raw.request.input, answers: { "Which colors?": ["Blue", "Green"] } },
      },
    },
  });
  assert.equal(events.at(-1).type, "interaction.resolved");
  assert.equal((await channel.respond({ requestId, sessionId: "session-a", body })).notFound, true);
});

test("Claude cancellation and finish clear pending approvals without granting permission", async () => {
  const events = [];
  const sent = [];
  const channel = createClaudeInteractionChannel({
    runId: "run-b",
    getSessionId: () => "session-b",
    emit: (event) => events.push(event),
    send: async (frame) => sent.push(frame),
  });
  const approval = (id) => ({
    type: "control_request",
    request_id: id,
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo fixture" } },
  });
  channel.acceptFrame(approval("native-cancel"));
  channel.acceptFrame({ type: "control_cancel_request", request_id: "native-cancel" });
  assert.equal(events.at(-1).reason, "cancelled_by_native");
  channel.acceptFrame(approval("native-stop"));
  channel.clear("run_ended");
  assert.equal(events.at(-1).reason, "run_ended");
  assert.equal(sent.length, 0);
  channel.acceptFrame(approval("native-deny"));
  assert.equal(
    (await channel.respond({
      requestId: "claude:run-b:native-deny",
      body: { decision: "decline" },
    })).ok,
    true
  );
  assert.equal(sent.at(-1).response.response.behavior, "deny");
});

test("Claude adapter completes end-to-end interactive turn over stdio --permission-prompt-tool", { timeout: 10000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hub-claude-stdio-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const claudeBin = path.join(tmp, "claude-stdio-fixture");
  const workDir = path.join(tmp, "work");
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(
    claudeBin,
    `#!${process.execPath}
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("  --input-format <format>\\n  --permission-mode <mode>\\n  --permission-prompt-tool <tool>");
  process.exit(0);
}
if (!args.includes("--permission-prompt-tool") || !args.includes("stdio")) {
  process.stderr.write("missing stdio permission-prompt-tool\\n");
  process.exit(2);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
    send({ type: "system", subtype: "init", session_id: "11111111-2222-4333-8444-555555555555" });
    return;
  }
  if (msg.type === "user") {
    send({
      type: "control_request",
      request_id: "req-plan-1",
      request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan: "1. Inspect\\n2. Apply" } }
    });
    return;
  }
  if (msg.type === "control_response" && msg.response?.request_id === "req-plan-1") {
    const decision = msg.response?.response?.behavior;
    send({
      type: "assistant",
      message: { content: [{ type: "text", text: "Plan behavior: " + decision }] }
    });
    send({
      type: "result",
      session_id: "11111111-2222-4333-8444-555555555555",
      result: "Plan behavior: " + decision
    });
  }
});
`,
    { mode: 0o700 }
  );

  const bus = new EventEmitter();
  const storeEvents = [];
  const adapter = createClaudeAdapter({
    config: {
      claudeBin,
      claudeHome: path.join(tmp, "claude-home"),
      stateDir: path.join(tmp, "hub-state"),
    },
    interactions: { emit: (evt) => storeEvents.push(evt) },
  });

  const requestedPromise = once(bus, "interaction.requested");
  const turnPromise = adapter.startTurn({
    runId: "run-claude-e2e",
    cwd: workDir,
    prompt: "Propose a plan",
    claudeMode: "plan",
    onEvent: (evt) => bus.emit(evt.type, evt),
  });

  try {
    const [reqEvt] = await requestedPromise;
    assert.equal(reqEvt.interaction.kind, "exit_plan_mode");
    assert.match(reqEvt.interaction.plan, /1\. Inspect/);
    assert.equal(await adapter.isSessionIdle(reqEvt.sessionId), false);

    const replyRes = await adapter.respondToInteraction({
      sessionId: reqEvt.sessionId,
      runId: "run-claude-e2e",
      requestId: reqEvt.interaction.requestId,
      body: { decision: "approve" },
    });
    assert.equal(replyRes.ok, true);

    const result = await turnPromise;
    assert.equal(result.reply, "Plan behavior: allow");
    assert.equal(storeEvents.some((e) => e.type === "interaction.requested"), true);
    assert.equal(storeEvents.some((e) => e.type === "interaction.resolved"), true);
    assert.equal(await adapter.isSessionIdle(result.sessionId), true);
  } finally {
    await adapter.interruptTurn({ runId: "run-claude-e2e" }).catch(() => {});
  }
});

test("OpenClaw preserves native option values, question cardinality, and gateway observer closed-loop", async (t) => {
  const native = normalizeOpenClawQuestionInteraction({
    id: "fixture-choice",
    status: "pending",
    sessionKey: "agent:main:dashboard:fixture",
    runId: "native-run-unrelated-to-hub",
    message: "Choose colors.",
    questions: [
      {
        questionId: "palette",
        question: "Which colors?",
        isOther: false,
        multiSelect: true,
        options: [
          { label: "Blue", value: "blue-id" },
          { label: "Green", value: "green-id" },
        ],
      },
      { questionId: "note", question: "Any note?", allowEmpty: true },
    ],
  });
  const { interaction } = native;
  assert.equal(interaction.sessionId, "main__fixture");
  assert.equal(interaction.runId, "");
  assert.equal(interaction.source, "observer");
  assert.equal(interaction.message, "Choose colors.");
  assert.equal(interaction.questions[0].multiSelect, true);
  assert.equal(interaction.questions[0].options[0].value, "blue-id");
  assert.deepEqual(
    normalizeOpenClawAnswersPayload(
      {
        palette: { answers: ["blue-id", "Green"] },
        note: { answers: [] },
        unknown: "discard",
      },
      interaction.questions
    ),
    { palette: ["blue-id", "green-id"], note: [] }
  );
  assert.throws(
    () => normalizeOpenClawAnswersPayload({ palette: "Chartreuse" }, interaction.questions),
    /Invalid option value/
  );

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hub-openclaw-int-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, "gateway-state.json");
  const openclawBin = path.join(tmp, "openclaw-fixture");
  await fs.writeFile(
    stateFile,
    JSON.stringify({
      questions: [
        {
          id: "q-live-1",
          status: "pending",
          sessionKey: "agent:main:dashboard:sess1",
          message: "Pick deployment target",
          questions: [
            {
              questionId: "env",
              question: "Which target?",
              isOther: false,
              options: [
                { label: "Staging", value: "stg" },
                { label: "Production", value: "prod" },
              ],
            },
          ],
        },
      ],
      approvals: [
        {
          id: "app-live-1",
          kind: "exec",
          sessionKey: "agent:main:dashboard:sess1",
          summary: "echo safe-check",
        },
      ],
      resolvedQuestions: [],
      resolvedApprovals: [],
    })
  );

  await fs.writeFile(
    openclawBin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] === "gateway" && args[1] === "call" && args[2] === "question.list") {
  process.stdout.write(JSON.stringify({ questions: state.questions }));
  process.exit(0);
}
if (args[0] === "approvals" && args[1] === "pending") {
  process.stdout.write(JSON.stringify({ approvals: state.approvals }));
  process.exit(0);
}
if (args[0] === "gateway" && args[1] === "call" && args[2] === "question.resolve") {
  const idx = args.indexOf("--params");
  const params = JSON.parse(args[idx + 1]);
  state.questions = state.questions.filter((q) => q.id !== params.id);
  state.resolvedQuestions.push(params);
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ status: params.cancel ? "cancelled" : "answered" }));
  process.exit(0);
}
if (args[0] === "approvals" && args[1] === "resolve") {
  const [, , id, decision] = args;
  state.approvals = state.approvals.filter((a) => a.id !== id);
  state.resolvedApprovals.push({ id, decision });
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ approval: { id, decision } }));
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o700 }
  );

  const emitted = [];
  const ocAdapter = createOpenClawAdapter({
    config: {
      openclawBin,
      openclawHome: path.join(tmp, "oc-home"),
      stateDir: path.join(tmp, "hub-state"),
    },
    interactions: { emit: (evt) => emitted.push(evt) },
  });

  const pending = await ocAdapter.pollPendingInteractions();
  assert.equal(pending.length, 2);
  assert.equal(await ocAdapter.isSessionIdle("main__sess1"), false);

  const qItem = pending.find((i) => i.kind === "user_input");
  const aItem = pending.find((i) => i.kind === "approval");
  assert.ok(qItem && aItem);

  const badChoice = await ocAdapter.respondToInteraction({
    sessionId: "main__sess1",
    requestId: qItem.requestId,
    body: { answers: { env: "UnknownEnv" } },
  });
  assert.equal(badChoice.ok, false);
  assert.equal(badChoice.statusCode, 400);

  const goodChoice = await ocAdapter.respondToInteraction({
    sessionId: "main__sess1",
    requestId: qItem.requestId,
    body: { answers: { env: "Staging" } },
  });
  assert.equal(goodChoice.ok, true);

  const goodApproval = await ocAdapter.respondToInteraction({
    sessionId: "main__sess1",
    requestId: aItem.requestId,
    body: { decision: "accept" },
  });
  assert.equal(goodApproval.ok, true);

  const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
  assert.deepEqual(saved.resolvedQuestions[0].answers, { answers: { env: ["stg"] } });
  assert.deepEqual(saved.resolvedApprovals[0], { id: "app-live-1", decision: "allow-once" });
  assert.equal(await ocAdapter.isSessionIdle("main__sess1"), true);
  assert.equal(emitted.filter((e) => e.type === "interaction.resolved").length, 2);
});

test("Remote LAN node adapter namespaces requestIds and forwards SSE + observer interactions", { timeout: 10000 }, async (t) => {
  const sseClients = new Set();
  const broadcastSse = (evt) => {
    const chunk = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of sseClients) res.write(chunk);
  };

  let remotePending = [
    {
      requestId: "claude:obs:poll-1",
      harness: "claude",
      sessionId: "win-sess-1",
      kind: "approval",
      title: "Approve file write on remote node",
      actions: [{ id: "accept", label: "Approve", style: "primary" }],
    },
  ];
  const receivedReplies = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/node/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`data: ${JSON.stringify({ type: "hello" })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/node/interactions") {
      const h = url.searchParams.get("harness");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          interactions: remotePending.filter((item) => !h || item.harness === h),
        })
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/node/sessions/claude/send") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, runId: "remote-run-9", sessionId: "win-sess-9", turnId: "t-9" }));
      setTimeout(() => {
        broadcastSse({
          type: "interaction.requested",
          harness: "claude",
          sessionId: "win-sess-9",
          runId: "remote-run-9",
          interaction: {
            requestId: "claude:remote-run-9:tool-7",
            harness: "claude",
            sessionId: "win-sess-9",
            runId: "remote-run-9",
            kind: "approval",
            title: "Run PowerShell test",
            actions: [{ id: "accept", label: "Allow", style: "primary" }],
          },
        });
      }, 30);
      return;
    }
    const respondMatch = url.pathname.match(/^\/api\/node\/interactions\/([^/]+)\/respond$/);
    if (req.method === "POST" && respondMatch) {
      const rawReqId = decodeURIComponent(respondMatch[1]);
      let rawBody = "";
      for await (const chunk of req) rawBody += chunk;
      const body = JSON.parse(rawBody || "{}");
      receivedReplies.push({ rawReqId, body });
      remotePending = remotePending.filter((item) => item.requestId !== rawReqId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, response: { forwarded: true } }));
      if (rawReqId === "claude:remote-run-9:tool-7") {
        setTimeout(() => {
          broadcastSse({
            type: "interaction.resolved",
            harness: "claude",
            sessionId: "win-sess-9",
            runId: "remote-run-9",
            requestId: rawReqId,
            reason: "answered",
          });
          broadcastSse({
            type: "turn.completed",
            harness: "claude",
            sessionId: "win-sess-9",
            runId: "remote-run-9",
            turnId: "t-9",
            reply: "Remote Windows Claude completed.",
          });
        }, 20);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const c of sseClients) c.end();
    server.close();
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const storeEvents = [];
  const discovery = {
    getLanNodeSecret: (id) =>
      id === "winbox" ? { nodeId: "winbox", name: "Win Workstation", baseUrl, token: "fixture-lan-token" } : null,
    getConnectedNodes: () => [{ nodeId: "winbox", name: "Win Workstation", online: true }],
  };
  const remoteAdapter = createRemoteNodeAdapter({
    node: { nodeId: "winbox", name: "Win Workstation", online: true },
    remoteHarness: "claude",
    discovery,
    interactions: { emit: (evt) => storeEvents.push(evt) },
  });
  t.after(() => remoteAdapter.stopObserver());

  await remoteAdapter.pollPendingInteractions();
  const polled = remoteAdapter.listPendingInteractions();
  assert.equal(polled.length, 1);
  assert.equal(polled[0].requestId, "remote:winbox:claude:obs:poll-1");
  assert.equal(polled[0].harness, "remote:winbox:claude");
  assert.equal(polled[0].details.remoteRequestId, "claude:obs:poll-1");
  assert.equal(await remoteAdapter.isSessionIdle("win-sess-1"), false);

  const pollReply = await remoteAdapter.respondToInteraction({
    sessionId: "win-sess-1",
    requestId: polled[0].requestId,
    body: { decision: "accept" },
  });
  assert.equal(pollReply.ok, true);
  assert.equal(receivedReplies[0].rawReqId, "claude:obs:poll-1");
  assert.equal(await remoteAdapter.isSessionIdle("win-sess-1"), true);

  const turnBus = new EventEmitter();
  const sseReqPromise = once(turnBus, "interaction.requested");
  const turnDone = remoteAdapter.startTurn({
    runId: "local-run-9",
    sessionId: "win-sess-9",
    prompt: "Run checks",
    onEvent: (evt) => turnBus.emit(evt.type, evt),
  });

  const [sseReqEvt] = await sseReqPromise;
  assert.equal(sseReqEvt.harness, "remote:winbox:claude");
  assert.equal(sseReqEvt.runId, "local-run-9");
  assert.equal(sseReqEvt.interaction.requestId, "remote:winbox:claude:remote-run-9:tool-7");
  assert.equal(sseReqEvt.interaction.details.remoteRequestId, "claude:remote-run-9:tool-7");

  const sseReply = await remoteAdapter.respondToInteraction({
    sessionId: "win-sess-9",
    runId: "local-run-9",
    requestId: sseReqEvt.interaction.requestId,
    body: { decision: "accept" },
  });
  assert.equal(sseReply.ok, true);

  const turnResult = await turnDone;
  assert.equal(turnResult.reply, "Remote Windows Claude completed.");
  assert.equal(receivedReplies[1].rawReqId, "claude:remote-run-9:tool-7");
  assert.equal(storeEvents.some((e) => e.type === "interaction.requested" && e.harness === "remote:winbox:claude"), true);
  assert.equal(storeEvents.some((e) => e.type === "interaction.resolved" && e.harness === "remote:winbox:claude"), true);
});
