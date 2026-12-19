import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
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
  apply("hook.start", { hookType: "agentStop" }, 1100);
  assert.equal(resolveCopilotDesktopRunning({ nativeRunning: true, turn }), false);
  apply("session.model_change", { newModel: "next" }, 1200);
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
