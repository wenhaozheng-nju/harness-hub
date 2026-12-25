import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { advanceCopilotDesktopTurn, resolveCopilotDesktopRunning } from "../server/lib/copilot-session-status.mjs";

const event = (type, data = {}, timestamp = 1000) => ({ type, data, timestamp: new Date(timestamp).toISOString() });

test("Copilot Fusion state changes steering eligibility without ending the active turn", () => {
  let turn = advanceCopilotDesktopTurn(null, event("user.message", { interactionId: "fusion" }), 1000);
  turn = advanceCopilotDesktopTurn(turn, event("session.fusion_resolved", {}, 1010), 1010);
  assert.equal(turn.fusionActive, true);
  assert.equal(turn.id, "desktop:fusion");
  assert.equal(turn.settledAtMs, 0);
  turn = advanceCopilotDesktopTurn(turn, event("session.fusion_completed", {}, 1020), 1020);
  assert.equal(turn.fusionActive, false);
  turn = advanceCopilotDesktopTurn(turn, event("session.fusion_resolved", {}, 1030), 1030);
  turn = advanceCopilotDesktopTurn(turn, event("abort", {}, 1040), 1040);
  assert.equal(turn.fusionActive, false);
  turn = advanceCopilotDesktopTurn(turn, event("session.fusion_resolved", {}, 1050), 1050);
  turn = advanceCopilotDesktopTurn(turn, event("user.message", { interactionId: "next" }, 1060), 1060);
  assert.equal(turn.id, "desktop:next");
  assert.equal(turn.fusionActive, false);
});

test("Copilot only settles a final answer or an explicit stop, not commentary or tool boundaries", () => {
  let turn = null;
  const apply = (type, data, ts) => { turn = advanceCopilotDesktopTurn(turn, event(type, data, ts), ts); };
  apply("user.message", { interactionId: "first" }, 1000);
  apply("assistant.turn_start", { interactionId: "first", turnId: "0" }, 1010);
  apply("assistant.message", { phase: "commentary", content: "Working", turnId: "0" }, 1020);
  apply("assistant.turn_end", { turnId: "0" }, 1030);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), true);
  apply("assistant.turn_start", { interactionId: "first", turnId: "1" }, 1040);
  apply("assistant.message", { content: "", toolRequests: [{ toolCallId: "tool" }], turnId: "1" }, 1050);
  apply("assistant.turn_end", { turnId: "1" }, 1060);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), true);
  apply("assistant.turn_start", { interactionId: "first", turnId: "2" }, 1070);
  apply("assistant.message", { content: [{ type: "text", text: "Finished" }], toolRequests: [], turnId: "2" }, 1080);
  apply("assistant.turn_end", { turnId: "2" }, 1090);
  assert.equal(turn.id, "desktop:first");
  assert.equal(turn.settledAtMs, 1090);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, activity: { running: true, updatedAtMs: 1080 }, turn }), false);
  apply("user.message", { delivery: "steering", content: "Keep going" }, 1095);
  apply("assistant.turn_end", { turnId: "2" }, 1096);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), true);
  apply("assistant.message", { content: "Finished again", turnId: "2" }, 1097);
  apply("assistant.turn_end", { turnId: "2" }, 1098);
  apply("hook.start", { hookType: "agentStop" }, 1100);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);
  apply("session.model_change", { newModel: "next" }, 1200);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);
  apply("assistant.turn_start", { turnId: "3" }, 1250);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), true);
  assert.equal(turn.id, "desktop:first");
  apply("hook.start", { hookType: "agentStop" }, 1260);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);
  assert.equal(resolveCopilotDesktopRunning({
    nativeRunning: false, activity: { running: false, updatedAtMs: 500 }, turn, nowMs: 200_000,
  }), false);
  apply("user.message", { interactionId: "second" }, 1300);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, activity: { running: false, updatedAtMs: 1200 }, turn }), true);
  apply("assistant.turn_start", { interactionId: "second", turnId: "0" }, 1310);
  apply("user_input.requested", { requestId: "question" }, 1320);
  apply("hook.start", { hookType: "agentStop" }, 1330);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), true);
  apply("user_input.completed", { requestId: "question" }, 1340);
  apply("hook.start", { hookType: "agentStop" }, 1350);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);
  apply("assistant.turn_start", { interactionId: "nested", source: "agent-child" }, 1360);
  assert.equal(turn.id, "desktop:second");
});

test("Copilot native list/detail/watch and Hub idle check ignore a stale SQLite running flag after terminal disk events", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-copilot-status-"));
  const home = path.join(root, "copilot");
  const id = "18a12111-1ab2-4aab-9a8a-111111111111";
  const dir = path.join(home, "session-state", id);
  fs.mkdirSync(dir, { recursive: true });
  const evPath = path.join(dir, "events.jsonl");
  const base = Date.now() - 10_000;
  const ev = (type, data = {}, offset = 0) => ({
    type, data, id: randomUUID(), timestamp: new Date(base + offset).toISOString(),
  });
  const write = (events) => fs.appendFileSync(evPath, events.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  write([
    ev("user.message", { interactionId: "fixture-turn", content: "Do the work" }),
    ev("assistant.turn_start", { interactionId: "fixture-turn", turnId: "0" }, 100),
  ]);
  const db = new DatabaseSync(path.join(home, "data.db"));
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT, title_source TEXT, model TEXT, reasoning_effort TEXT,
    is_running INTEGER, was_interrupted INTEGER, created_at TEXT, updated_at TEXT, archived_at TEXT
  )`);
  db.prepare("INSERT INTO sessions VALUES (?, 'Fixture', 'user', 'mai-code-2.1', 'high', 1, 0, ?, ?, NULL)")
    .run(id, new Date(base).toISOString(), new Date(base + 100).toISOString());
  const prevHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = home;
  const imported = await import("../server/adapters/copilot.mjs?status-fixture");
  if (prevHome === undefined) delete process.env.COPILOT_HOME;
  else process.env.COPILOT_HOME = prevHome;
  const adapter = typeof imported.createCopilotAdapter === "function"
    ? imported.createCopilotAdapter({ config: { copilotHome: home, stateDir: path.join(root, "hub"), demo: false } })
    : imported;
  t.after(() => { adapter.stopObserver?.(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  assert.equal((await adapter.getSessionDetail(id)).session.status, "running");
  assert.equal((await adapter.listSessions({ limit: 10 })).find((s) => s.id === id)?.status, "running");
  write([
    ev("assistant.message", { interactionId: "fixture-turn", turnId: "0", phase: "commentary", content: "Checking" }, 200),
    ev("assistant.message", { interactionId: "fixture-turn", turnId: "0", content: "", toolRequests: [{ toolCallId: "tool" }] }, 300),
    ev("assistant.turn_end", { turnId: "0" }, 400),
    ev("assistant.turn_start", { interactionId: "fixture-turn", turnId: "1" }, 500),
  ]);
  assert.equal((await adapter.getSessionDetail(id)).session.status, "running");
  write([
    ev("assistant.message", { interactionId: "fixture-turn", turnId: "1", content: "Final answer", toolRequests: [] }, 600),
    ev("assistant.turn_end", { turnId: "1" }, 700),
    ev("hook.start", { hookType: "agentStop" }, 800),
    ev("session.usage_checkpoint", {}, 900),
  ]);
  const detail = await adapter.getSessionDetail(id);
  assert.equal(detail.session.status, "idle");
  assert.equal(detail.terminalTurnId, "desktop:fixture-turn");
  assert.equal(detail.terminalTurnEndedAtMs, base + 900);
  assert.notEqual(detail.canInterrupt, true);
  assert.equal((await adapter.listSessions({ limit: 10 })).find((s) => s.id === id)?.status, "idle");
  assert.equal(await (adapter.isSessionActuallyIdle || adapter.isSessionIdle)(id), true);
  if (adapter.getWatchMeta) {
    assert.equal(adapter.getWatchMeta(id).running, false);
    assert.ok(adapter.getWatchMeta(id).fingerprint.includes(String(base + 900)));
  }
  write([
    ev("user.message", { interactionId: "new-turn", content: "Another request" }, 1100),
    ev("assistant.turn_start", { interactionId: "new-turn", turnId: "0" }, 1200),
  ]);
  const newDetail = await adapter.getSessionDetail(id);
  assert.equal(newDetail.session.status, "running");
  assert.equal(newDetail.activeTurnId, "desktop:new-turn");
  assert.equal((await adapter.listSessions({ limit: 10 })).find((s) => s.id === id)?.status, "running");
});

test("Copilot keeps running during background subagents, attached shells, awaiting_idle WS activity, and ignores post-abort trailing turn_start", () => {
  let turn = null;
  const apply = (type, data = {}, ts = 1000, extra = {}) => {
    turn = advanceCopilotDesktopTurn(turn, { ...event(type, data, ts), ...extra }, ts);
  };
  apply("user.message", { interactionId: "bg-turn" }, 1000);
  apply("assistant.turn_start", { interactionId: "bg-turn", turnId: "0" }, 1010);
  apply("subagent.started", { toolCallId: "call-1", agentName: "worker" }, 1020, { agentId: "sub-1" });
  apply("assistant.message", { content: "Subagent launched", toolRequests: [], turnId: "0" }, 1030);
  apply("assistant.turn_end", { turnId: "0" }, 1040);
  apply("hook.start", { hookType: "agentStop" }, 1050);
  apply("session.usage_checkpoint", {}, 1060);
  apply("assistant.idle", {}, 1070);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: false, turn }), true, "background subagent must keep session running");

  apply("subagent.completed", { toolCallId: "call-1" }, 1080, { agentId: "sub-1" });
  apply("hook.start", { hookType: "agentStop" }, 1090);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: false, turn }), false);
  // Live WS awaiting_idle with background_work overrides stale disk settle.
  assert.equal(resolveCopilotDesktopRunning({
    nativeRunning: false,
    activity: { running: true, phase: "awaiting_idle", hasBackgroundWork: true, updatedAtMs: 1100 },
    turn,
  }), true);

  // Attached async shell keeps session running until shell_completed.
  apply("user.message", { interactionId: "shell-turn" }, 2000);
  apply("tool.execution_start", { toolCallId: "sh-tool", toolName: "bash", arguments: { mode: "async" } }, 2010);
  apply("tool.execution_complete", { toolCallId: "sh-tool", toolName: "bash", arguments: { mode: "async" }, result: { content: "Started shellId: 781 in background" } }, 2020);
  apply("assistant.message", { content: "Waiting for shell", toolRequests: [], turnId: "1" }, 2030);
  apply("assistant.turn_end", { turnId: "1" }, 2040);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: false, turn }), true);
  apply("system.notification", { kind: { type: "shell_completed", shellId: "781" } }, 2050);
  apply("assistant.turn_end", { turnId: "1" }, 2060);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: false, turn }), false);

  // Multi-chunk assistant message is not final until last chunk.
  apply("user.message", { interactionId: "chunk-turn" }, 3000);
  apply("assistant.message", { content: "Halfway", toolRequests: [], chunkIndex: 0, chunkCount: 2, turnId: "2" }, 3010);
  apply("assistant.turn_end", { turnId: "2" }, 3020);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), true);
  assert.equal(turn.settledAtMs, 0);

  // Post-abort trailing assistant.turn_start for the same interaction must not resurrect it.
  apply("abort", { interactionId: "chunk-turn" }, 3030);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);
  apply("assistant.turn_start", { interactionId: "chunk-turn", turnId: "3" }, 3032);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);

  // Multiple concurrent permission requests keep waitingInput true until all finish.
  apply("user.message", { interactionId: "perm-turn" }, 4000);
  apply("permission.requested", { requestId: "p1" }, 4010);
  apply("permission.requested", { requestId: "p2" }, 4020);
  apply("permission.completed", { requestId: "p1" }, 4030);
  apply("hook.start", { hookType: "agentStop" }, 4040);
  assert.equal(turn.waitingInput, true);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: false, turn }), true);
  apply("permission.completed", { requestId: "p2" }, 4050);
  apply("hook.start", { hookType: "agentStop" }, 4060);
  assert.equal(turn.waitingInput, false);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: false, turn }), false);
});

test("Copilot resolves post-shutdown zombie WS activity using live .hub-steer status and native updated_at without hiding legitimate new turns", () => {
  let turn = null;
  const apply = (type, data = {}, ts = 1000) => {
    turn = advanceCopilotDesktopTurn(turn, event(type, data, ts), ts);
  };
  apply("user.message", { interactionId: "shutdown-turn", content: "Work" }, 1000);
  apply("assistant.turn_start", { interactionId: "shutdown-turn", turnId: "0" }, 1010);
  apply("assistant.turn_end", { turnId: "0" }, 1500);
  apply("session.shutdown", {}, 1510);
  // Resuming the shutdown session emits resume/permission/info events without starting a new turn.
  apply("session.resume", {}, 2000);
  apply("permission.requested", { requestId: "ext-perm" }, 2010);
  apply("permission.completed", { requestId: "ext-perm" }, 2020);
  apply("session.info", { message: "Read-only remote session" }, 2030);
  assert.equal(turn.shutdownConfirmed, true);
  assert.equal(turn.settledAtMs, 1510);

  const staleWsActivity = {
    running: true,
    phase: "running",
    hasBackgroundWork: false,
    updatedAtMs: 5000,
  };

  // 1. Stale WS session_activity after session.shutdown with live .hub-steer turnActive: false -> false.
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 2500,
      activity: staleWsActivity,
      liveStream: { connected: true, turnActive: false, hasBackgroundWork: false, updatedAtMs: 5000 },
      turn,
    }),
    false
  );

  // 2. Stale WS session_activity after session.shutdown with stale nativeUpdatedAtMs <= settled -> false.
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 1200,
      activity: staleWsActivity,
      liveStream: null,
      turn,
    }),
    false
  );
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 1510,
      activity: staleWsActivity,
      liveStream: null,
      turn,
    }),
    false
  );

  // 3. Legitimate new turn after session.shutdown when liveStream.turnActive === true -> true.
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 1200,
      activity: staleWsActivity,
      liveStream: { connected: true, turnActive: true, hasBackgroundWork: false, updatedAtMs: 5000, turnId: "desktop:new-turn" },
      turn,
    }),
    true
  );
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: false,
      activity: null,
      liveStream: { connected: true, turnActive: true, hasBackgroundWork: false, updatedAtMs: 5000 },
      turn,
    }),
    true
  );

  // 4. Legitimate new turn after session.shutdown when nativeUpdatedAtMs > settled (no live idle override) -> true.
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 2500,
      activity: staleWsActivity,
      liveStream: null,
      turn,
    }),
    true
  );
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 2500,
      activity: staleWsActivity,
      liveStream: { connected: false, turnActive: false, hasBackgroundWork: false, updatedAtMs: 5000 },
      turn,
    }),
    true
  );

  // 5. Real awaiting_idle / background work WS activity without live idle confirmation stays running.
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 1200,
      activity: { running: true, phase: "awaiting_idle", hasBackgroundWork: true, updatedAtMs: 5000 },
      liveStream: null,
      turn,
    }),
    true
  );

  // 6. Live stream snapshot older than settled does not override shutdown settle.
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: true,
      nativeUpdatedAtMs: 1200,
      activity: staleWsActivity,
      liveStream: { connected: true, turnActive: true, hasBackgroundWork: false, updatedAtMs: 1400 },
      turn,
    }),
    false
  );
});

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

test("Copilot adapter tracks live .hub-steer stream status against stale WS session_activity and clears is_running on ACP stopObserver", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-cp-zombie-"));
  const home = path.join(root, "copilot");
  const hubDir = path.join(root, "hub");
  const sid = "e073e441-859b-4efc-9509-3d55b0806e1c";
  const sessionDir = path.join(home, "session-state", sid);
  const runDir = path.join(home, "run");
  const steerDir = path.join(home, ".hub-steer");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(steerDir, { mode: 0o700 });
  fs.mkdirSync(hubDir, { recursive: true });

  const baseTs = Date.now() - 30_000;
  const ev = (type, data = {}, offset = 0) => ({
    type,
    data,
    id: randomUUID(),
    timestamp: new Date(baseTs + offset).toISOString(),
  });
  fs.writeFileSync(path.join(sessionDir, "workspace.yaml"), "cwd: " + home + "\n");
  fs.writeFileSync(
    path.join(sessionDir, "events.jsonl"),
    [
      ev("user.message", { interactionId: "old-turn", content: "Initial task" }, 100),
      ev("assistant.turn_start", { interactionId: "old-turn", turnId: "0" }, 150),
      ev("assistant.turn_end", { turnId: "0" }, 900),
      ev("session.shutdown", {}, 910),
      ev("session.resume", {}, 2000),
      ev("session.info", { message: "Read-only remote session" }, 2050),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n"
  );

  const db = new DatabaseSync(path.join(home, "data.db"));
  db.exec([
    "CREATE TABLE sessions (",
    "  id TEXT PRIMARY KEY,",
    "  title TEXT,",
    "  title_source TEXT,",
    "  session_type TEXT,",
    "  model TEXT,",
    "  reasoning_effort TEXT,",
    "  is_running INTEGER,",
    "  was_interrupted INTEGER,",
    "  created_at TEXT,",
    "  updated_at TEXT,",
    "  archived_at TEXT",
    ")",
  ].join("\n"));
  db.prepare(
    "INSERT INTO sessions VALUES (?, 'Zombie Fixture', 'user', 'project', 'claude-sonnet-4.5', 'high', 1, 0, ?, ?, NULL)"
  ).run(sid, new Date(baseTs).toISOString(), new Date(baseTs + 100).toISOString());

  // Fake Desktop App WebSocket server broadcasting stale session_activity (running: true, phase: "running").
  const wsSockets = new Set();
  const wsServer = http.createServer();
  wsServer.on("upgrade", (req, socket) => {
    const accept = crypto
      .createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Accept: " + accept,
        "",
        "",
      ].join("\r\n")
    );
    wsSockets.add(socket);
    socket.on("close", () => wsSockets.delete(socket));
    socket.write(
      encodeWsTextFrame(
        JSON.stringify({
          type: "session_activity",
          session_id: sid,
          isRunning: true,
          activity: {
            phase: "running",
            background_work: { agents: false, attached_shells: false, compacting: false },
          },
        })
      )
    );
  });
  await new Promise((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
  const wsPort = wsServer.address().port;
  fs.writeFileSync(path.join(runDir, "ws.port"), String(wsPort) + "\n" + String(process.pid) + "\n");
  fs.writeFileSync(path.join(runDir, "ws.token"), "zombie-token\n" + String(process.pid) + "\n");

  // Fake .hub-steer extension socket reporting turnActive: false initially, then a real new turn.
  const steerSubscribers = new Set();
  const steerSockets = new Set();
  const steeringRequests = [];
  let subscribedTurnId = null;
  const steerServer = net.createServer((socket) => {
    steerSockets.add(socket);
    socket.once("close", () => {
      steerSockets.delete(socket);
      steerSubscribers.delete(socket);
    });
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk;
      if (!buf.includes("\n")) return;
      const req = JSON.parse(buf.split("\n", 1)[0]);
      buf = "";
      if (req.operation === "subscribe") {
        steerSubscribers.add(socket);
        socket.write(
          JSON.stringify({
            ok: true,
            type: "subscribed",
            sessionId: sid,
            activeTurnId: subscribedTurnId,
            turnActive: Boolean(subscribedTurnId),
            canSteer: Boolean(subscribedTurnId),
            hasBackgroundWork: false,
          }) + "\n"
        );
      } else if (req.prompt) {
        steeringRequests.push([req.turnId, req.prompt]);
        socket.end(JSON.stringify({ ok: true, delivery: "steering" }) + "\n");
      } else {
        socket.end(JSON.stringify({ ok: true }) + "\n");
      }
    });
  });
  const sockPath = path.join(steerDir, sid + "." + process.pid + ".sock");
  await new Promise((resolve, reject) =>
    steerServer.once("error", reject).listen(sockPath, resolve)
  );

  // Fake Copilot ACP binary that holds an in-flight turn until terminated by stopObserver().
  const acpSid = randomUUID();
  const fakeCli = path.join(root, "fake-copilot-acp");
  fs.writeFileSync(
    fakeCli,
    [
      "#!/usr/bin/env node",
      'if (process.argv.includes("--help")) { console.log("Usage: copilot --acp"); process.exit(0); }',
      'const readline = require("node:readline");',
      "const sid = " + JSON.stringify(acpSid) + ";",
      'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
      'process.on("SIGTERM", () => process.exit(0));',
      'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      "    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });",
      '  } else if (msg.method === "session/new") {',
      "    send({ id: msg.id, result: { sessionId: sid } });",
      '  } else if (msg.method === "session/prompt") {',
      "    // Hold prompt open until SIGTERM / stdin close.",
      "  } else if (msg.id !== undefined) {",
      "    send({ id: msg.id, result: {} });",
      "  }",
      "});",
    ].join("\n") + "\n",
    { mode: 0o755 }
  );

  const imported = await import("../server/adapters/copilot.mjs?zombie-fix-" + Date.now());
  const adapter = imported.createCopilotAdapter({
    config: {
      copilotHome: home,
      copilotBin: fakeCli,
      copilotObserverPollMs: 500,
      stateDir: hubDir,
      workspaces: [home],
      demo: false,
    },
  });

  t.after(async () => {
    adapter.stopObserver?.();
    adapter.setLiveEventHandler?.(null);
    for (const sock of steerSockets) sock.destroy();
    for (const sock of wsSockets) sock.destroy();
    await new Promise((resolve) => steerServer.close(resolve));
    await new Promise((resolve) => wsServer.close(resolve));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const liveEvents = [];
  adapter.setLiveEventHandler((event) => liveEvents.push(event));
  adapter.startObserver({ shouldPoll: () => true });
  for (let i = 0; i < 60 && (wsSockets.size === 0 || steerSubscribers.size === 0); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(wsSockets.size > 0, "expected WS bridge connected");
  assert.ok(steerSubscribers.size > 0, "expected .hub-steer passive subscription");

  // Even with stale is_running=1 in data.db AND live WS session_activity(running: true), session is idle.
  assert.equal(await adapter.isSessionIdle(sid), true);
  assert.equal((await adapter.getSessionDetail(sid)).session.status, "idle");
  assert.equal((await adapter.listSessions({ limit: 10 })).find((s) => s.id === sid)?.status, "idle");

  // Even if data.db updated_at advances past settled (e.g. rename), live .hub-steer turnActive=false keeps it idle.
  db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(new Date(baseTs + 5000).toISOString(), sid);
  assert.equal(await adapter.isSessionIdle(sid), true);
  assert.equal((await adapter.getSessionDetail(sid)).session.status, "idle");

  // When a real new turn starts on .hub-steer, adapter immediately reports running even before events.jsonl flushes.
  const emitSteerEvent = (evtType, data = {}, activeTurnId = null) => {
    const line =
      JSON.stringify({
        type: "session.event",
        sessionId: sid,
        activeTurnId,
        canSteer: Boolean(activeTurnId),
        hasBackgroundWork: false,
        event: { type: evtType, data, timestamp: new Date().toISOString() },
      }) + "\n";
    for (const sock of steerSubscribers) sock.write(line);
  };
  emitSteerEvent("user.message", { interactionId: "fresh-turn", content: "Start real turn" }, "desktop:fresh-turn");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await adapter.isSessionIdle(sid), false);
  const active = await adapter.getSessionDetail(sid);
  assert.equal(active.session.status, "running");
  assert.equal(active.canSteer, true);

  subscribedTurnId = "desktop:fresh-turn";
  for (const socket of steerSubscribers) socket.destroy();
  await new Promise((r) => setTimeout(r, 50));
  const disconnected = await adapter.getSessionDetail(sid);
  assert.equal(disconnected.desktopLiveBridge, false);
  assert.notEqual(disconnected.canSteer, true);
  assert.ok(liveEvents.some((event) => event.turnId === subscribedTurnId && event.canSteer === false && event.desktopLiveBridge === false));
  assert.equal(liveEvents.some((event) => event.type === "turn.completed" && event.turnId === subscribedTurnId), false);

  for (let i = 0; i < 80 && !liveEvents.some((event) => event.turnId === subscribedTurnId && event.desktopLiveBridge === true); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const reconnected = await adapter.getSessionDetail(sid);
  assert.equal(reconnected.activeTurnId, subscribedTurnId);
  assert.equal(reconnected.canSteer, true);
  await assert.rejects(adapter.steerTurn({ sessionId: sid, expectedTurnId: "desktop:stale", prompt: "wrong turn" }), {
    code: "COPILOT_DESKTOP_TURN_CHANGED",
  });
  assert.deepEqual(await adapter.steerTurn({ sessionId: sid, expectedTurnId: subscribedTurnId, prompt: "same turn" }), {
    sessionId: sid, turnId: subscribedTurnId, steered: true,
  });
  assert.deepEqual(steeringRequests, [[subscribedTurnId, "same turn"]]);

  // Once the real turn finishes with session.idle, adapter returns to idle.
  subscribedTurnId = null;
  emitSteerEvent("session.idle", {}, null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await adapter.isSessionIdle(sid), true);
  assert.equal((await adapter.getSessionDetail(sid)).session.status, "idle");

  // Bridge-owned ACP run: stopObserver() must clear is_running=0 in data.db immediately.
  let resolveStarted;
  const startedPromise = new Promise((r) => { resolveStarted = r; });
  const acpEvents = [];
  const turnPromise = adapter.startTurn({
    runId: "acp-shutdown-run",
    cwd: home,
    prompt: "Hold open until shutdown",
    onEvent: (evt) => {
      acpEvents.push(evt);
      if (evt?.type === "turn.started") resolveStarted();
    },
  });
  await startedPromise;
  const rowBeforeStop = db.prepare("SELECT is_running FROM sessions WHERE id = ?").get(acpSid);
  assert.equal(rowBeforeStop?.is_running, 1, "expected ACP startTurn to mark is_running = 1 in data.db");

  adapter.stopObserver();
  const rowAfterStop = db.prepare("SELECT is_running FROM sessions WHERE id = ?").get(acpSid);
  assert.equal(rowAfterStop?.is_running, 0, "expected stopObserver() to clear is_running = 0 in data.db");
  await turnPromise;
  assert.ok(acpEvents.some((e) => e?.type === "turn.interrupted"), "expected interrupted event after stopObserver()");
});

test("assistant.turn_start resets activeRootTools on new interactionId and liveConfirmedIdle overrides stale subagents/shells", () => {
  let turn = null;
  const apply = (type, data, ts, extra = {}) => {
    turn = advanceCopilotDesktopTurn(turn, { type, data, ...extra }, ts);
  };
  apply("assistant.turn_start", { interactionId: "t-1" }, 1000);
  apply("tool.execution_start", { toolCallId: "stuck-tool", toolName: "bash" }, 1010);
  assert.deepEqual(turn.activeRootTools, ["stuck-tool"]);

  apply("assistant.turn_start", { interactionId: "t-2" }, 2000);
  assert.deepEqual(turn.activeRootTools, [], "new turn interactionId must clear stale activeRootTools");

  apply("subagent.started", { toolCallId: "sub-call-1", agentName: "worker" }, 2050, { agentId: "sub-1" });
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: false,
      turn,
      liveStream: { connected: true, turnActive: false, hasBackgroundWork: false, updatedAtMs: 2040 },
    }),
    true,
    "older live idle must not override newer activeSubagents"
  );
  assert.equal(
    resolveCopilotDesktopRunning({
      nativeRunning: false,
      turn,
      liveStream: { connected: true, turnActive: false, hasBackgroundWork: false, updatedAtMs: 2100 },
    }),
    false,
    "newer liveConfirmedIdle must override stale activeSubagents"
  );
});
