import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateStaleRunReconciliation } from "../server/lib/run-lifecycle.mjs";
import { classifyDispatchFailure } from "../server/lib/assistant-model-health.mjs";
import { observeClaudeDesktopReply } from "../server/adapters/claude-desktop-peer.mjs";

test("evaluateStaleRunReconciliation does not close live adapter-owned runs on timed-out idle probes", () => {
  const now = 200_000;
  const idleDetail = { session: { status: "idle" } };
  const timedOutOwned = evaluateStaleRunReconciliation({
    owns: true,
    exactCompletion: false,
    hasIdleProbe: true,
    idle: null,
    detail: idleDetail,
    firstObservedIdleAtMs: now - 30_000,
    quietMs: 120_000,
    now,
  });
  assert.equal(timedOutOwned.observedIdle, false);
  assert.equal(timedOutOwned.firstObservedIdleAtMs, 0);
  assert.equal(timedOutOwned.stableIdle, false);

  const confirmedUnowned = evaluateStaleRunReconciliation({
    owns: false,
    exactCompletion: false,
    hasIdleProbe: true,
    idle: true,
    detail: idleDetail,
    firstObservedIdleAtMs: now - 20_000,
    quietMs: 95_000,
    now,
  });
  assert.equal(confirmedUnowned.stableIdle, true);
  assert.equal(confirmedUnowned.allowUnconfirmedClose, true);
});

test("BRIDGE_RESTART_INTERRUPTED is classified without model cooldown penalty", () => {
  const info = classifyDispatchFailure({
    errorCode: "BRIDGE_RESTART_INTERRUPTED",
    errorText: "Bridge restarted during subprocess execution",
    status: "error",
  });
  assert.equal(info.category, "bridge_restart");
  assert.equal(info.cooldownMs, 0);
});

test("observeClaudeDesktopReply stays alive past idleStallTimeoutMs while owner/transcript progresses", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oss-claude-peer-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "session.jsonl");
  fs.writeFileSync(file, "");
  const stat = fs.statSync(file);
  const cursor = { inode: stat.ino, offset: stat.size, remainder: Buffer.alloc(0) };
  const sid = "11111111-1111-4111-8111-111111111111";
  const msgId = "22222222-2222-4222-8222-222222222222";
  const abort = new AbortController();

  fs.appendFileSync(file, JSON.stringify({
    sessionId: sid,
    uuid: "u-row-1",
    type: "user",
    entrypoint: "claude-desktop",
    origin: { kind: "peer", msg_id: msgId },
    message: { role: "user", content: "Long running task" },
  }) + "\n");

  let tick = 0;
  let ownerStatus = "busy";
  let ownerStatusAt = Date.now();
  const progressTimer = setInterval(() => {
    tick += 1;
    ownerStatusAt = Date.now();
    if (tick === 5) {
      fs.appendFileSync(file, JSON.stringify({
        sessionId: sid,
        uuid: "a-row-1",
        parentUuid: "u-row-1",
        type: "assistant",
        message: {
          model: "claude-sonnet",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Completed after steady progress." }],
        },
      }) + "\n");
      ownerStatus = "idle";
      clearInterval(progressTimer);
    }
  }, 240);
  t.after(() => clearInterval(progressTimer));

  const outcome = await observeClaudeDesktopReply({
    file,
    cursor,
    sessionId: sid,
    messageId: msgId,
    ownerPid: 4242,
    signal: abort.signal,
    readOwner: async () => ({ pid: 4242, status: ownerStatus, statusUpdatedAt: ownerStatusAt }),
    readDelivery: () => "delivered",
    idleStallTimeoutMs: 700,
    maxWallTimeoutMs: 5000,
  });

  assert.equal(outcome.text, "Completed after steady progress.");
});

function createSubprocessAdapterFixture({ sessionId = "sess-subproc-1", isSubprocess = true, cwd = "/tmp" } = {}) {
  const turns = [];
  const interrupts = [];
  const activeDeferreds = new Map();
  let completedReply = "";
  let completedAtMs = 0;

  const adapters = {
    listHarnesses: async () => [
      { id: "copilot", name: "GitHub Copilot", installed: true, supportsTurn: true, supportsSessions: true },
      { id: "codex", name: "Codex", installed: true, supportsTurn: true, supportsSessions: true },
    ],
    listSessions: async (harness) => {
      if (harness !== "copilot") return [];
      return [
        {
          id: sessionId,
          harness: "copilot",
          title: "Bridge restart resilience test",
          cwd,
          status: activeDeferreds.size > 0 ? "running" : "idle",
          updatedAt: new Date(completedAtMs || Date.now()).toISOString(),
        },
      ];
    },
    getSessionDetail: async (harness, id) => {
      const messages = [
        { role: "user", text: "Ship the feature and run tests", createdAtMs: 1_000 },
        {
          role: "assistant",
          phase: "commentary",
          status: "completed",
          text: "Inspecting workspace before Bridge restart...",
          completedAtMs: 1_500,
        },
      ];
      if (completedReply) {
        messages.push({
          role: "assistant",
          status: "completed",
          text: completedReply,
          completedAtMs,
        });
      }
      return {
        session: {
          id,
          harness,
          title: "Bridge restart resilience test",
          cwd,
          status: activeDeferreds.size > 0 ? "running" : "idle",
          updatedAt: new Date(completedAtMs || 2_000).toISOString(),
        },
        messages,
        canReply: true,
      };
    },
    isSessionIdle: async () => activeDeferreds.size === 0,
    isSubprocessRun: (runId, harness) => harness === "copilot" && isSubprocess && activeDeferreds.has(runId),
    startTurn: async (harness, payload = {}, maybeOnEvent) => {
      const onEvent = typeof payload.onEvent === "function" ? payload.onEvent : maybeOnEvent;
      const runId = payload.runId;
      const turnNumber = turns.length + 1;
      const turnId = `turn-${turnNumber}`;
      const { onEvent: _omitOnEvent, ...cleanPayload } = payload;
      turns.push({ harness, payload: cleanPayload, turnNumber });
      const deferred = Promise.withResolvers();
      activeDeferreds.set(runId, { deferred, onEvent, harness, turnId });
      onEvent?.({
        type: "turn.started",
        runId,
        harness,
        sessionId: payload.sessionId || sessionId,
        turnId,
        model: payload.model || "gpt-test",
      });
      if (turnNumber >= 2) {
        setTimeout(() => {
          if (!activeDeferreds.has(runId)) return;
          activeDeferreds.delete(runId);
          completedAtMs = Date.now() + 50;
          completedReply = "Resumed after Hub restart and verified.";
          onEvent?.({
            type: "turn.completed",
            runId,
            harness,
            sessionId: payload.sessionId || sessionId,
            turnId,
            reply: completedReply,
          });
          deferred.resolve({
            sessionId: payload.sessionId || sessionId,
            turnId,
            reply: completedReply,
          });
        }, 30);
      }
      return deferred.promise;
    },
    interruptTurn: async (harness, opts = {}) => {
      interrupts.push({ harness, ...opts });
      const targetRunId = opts.runId || [...activeDeferreds.keys()][0];
      const active = targetRunId ? activeDeferreds.get(targetRunId) : null;
      if (active) {
        activeDeferreds.delete(targetRunId);
        // Simulate real CLI child exit emitting turn.interrupted during teardown.
        active.onEvent?.({
          type: "turn.interrupted",
          runId: targetRunId,
          harness,
          sessionId,
          turnId: active.turnId,
        });
        active.deferred.resolve({ sessionId, turnId: active.turnId, reply: "" });
      }
      return { ok: true };
    },
    stopObservers: () => {},
  };

  return { adapters, turns, interrupts, activeDeferreds };
}

test("stop({ bridgeRestart: true }) preserves in-flight journal against child-exit race, surfaces error before resume, and auto-resumes Workbench session", async (t) => {
  const { createHubServer } = await import("../server/index.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oss-bridge-restart-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const fx1 = createSubprocessAdapterFixture({ cwd: dataDir });
  const hub1 = await createHubServer({
    dataDir,
    workspaces: [dataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: false,
    discovery: {},
    memory: {},
    adapters: fx1.adapters,
  });
  t.after(() => hub1.stop());

  const startRes = await fetch(`${hub1.url}/api/sessions/copilot/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "sess-subproc-1",
      cwd: dataDir,
      model: "gpt-test",
      prompt: "Ship the feature and run tests",
    }),
  });
  assert.equal(startRes.status, 200);
  const started = await startRes.json();
  assert.equal(started.ok, true);

  const journalPath = path.join(dataDir, "in-flight-runs.json");
  assert.equal(fs.existsSync(journalPath), true, "turn-start journal written immediately");

  await hub1.stop({ bridgeRestart: true });

  const afterStopRuns = Object.values(JSON.parse(fs.readFileSync(journalPath, "utf8")).runs || {});
  assert.equal(afterStopRuns.length, 1, "child turn.interrupted during bridgeRestart must not wipe journal");
  assert.ok(afterStopRuns[0].bridgeRestartInterruptedAtMs > 0);

  // Boot with autoResume disabled first to verify pre-restart commentary does NOT falsely heal status to idle.
  const hubInspect = await createHubServer({
    dataDir,
    workspaces: [dataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: false,
    discovery: {},
    memory: {},
    adapters: fx1.adapters,
  });
  t.after(() => hubInspect.stop());
  const detailBefore = await (await fetch(`${hubInspect.url}/api/sessions/copilot/sess-subproc-1`)).json();
  assert.equal(detailBefore.session.status, "error");
  assert.equal(detailBefore.session.bridgeRestartInterrupted, true);
  await hubInspect.stop();

  // Boot with autoResume enabled and verify automatic continuation + healing.
  let nativeBusy = true;
  let observedBusy;
  const checkedBusy = new Promise((resolve) => { observedBusy = resolve; });
  const isSessionIdle = fx1.adapters.isSessionIdle;
  fx1.adapters.isSessionIdle = async () => {
    if (!nativeBusy) return isSessionIdle();
    observedBusy();
    return false;
  };
  const hub2 = await createHubServer({
    dataDir,
    workspaces: [dataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: true,
    startupRecoveryDelayMs: 20,
    discovery: {},
    memory: {},
    adapters: fx1.adapters,
  });
  t.after(() => hub2.stop());

  await checkedBusy;
  assert.equal(fx1.turns.length, 1, "recovery must not send while the native session is busy");
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(journalPath, "utf8")).runs).length, 1);
  nativeBusy = false;
  const deadline = Date.now() + 7000;
  let detailAfter = null;
  while (Date.now() < deadline) {
    detailAfter = await (await fetch(`${hub2.url}/api/sessions/copilot/sess-subproc-1`)).json();
    if (fx1.turns.length >= 2 && detailAfter?.session?.status === "idle" && !detailAfter.session.bridgeRestartInterrupted) {
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.equal(fx1.turns.length, 2, "Hub should auto-dispatch continuation turn on startup");
  assert.match(fx1.turns[1].payload.prompt, /Bridge Restart Auto-Resume|桥接重启自动续跑/);
  assert.equal(detailAfter.session.status, "idle");
  assert.equal(Boolean(detailAfter.session.bridgeRestartInterrupted), false);
  const clearedRuns = Object.values(JSON.parse(fs.readFileSync(journalPath, "utf8")).runs || {});
  assert.equal(clearedRuns.length, 0, "journal cleared once resumed turn finishes");
});

test("ungraceful SIGKILL crash (no stop hook) still auto-resumes from atomic turn-start journal, while manual interrupt never auto-resumes", async (t) => {
  const { createHubServer } = await import("../server/index.mjs");
  const crashDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oss-sigkill-"));
  const manualDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oss-manual-stop-"));
  t.after(() => {
    fs.rmSync(crashDataDir, { recursive: true, force: true });
    fs.rmSync(manualDataDir, { recursive: true, force: true });
  });

  // 1. Simulate SIGKILL -9: snapshot in-flight-runs.json while turn is running, before hub teardown.
  const fxCrash = createSubprocessAdapterFixture({ sessionId: "sess-sigkill-1", cwd: crashDataDir });
  const hubCrash1 = await createHubServer({
    dataDir: crashDataDir,
    workspaces: [crashDataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: false,
    discovery: {},
    memory: {},
    adapters: fxCrash.adapters,
  });
  t.after(() => hubCrash1.stop());
  const res1 = await fetch(`${hubCrash1.url}/api/sessions/copilot/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "sess-sigkill-1",
      cwd: crashDataDir,
      prompt: "Run full benchmark suite",
    }),
  });
  assert.equal(res1.status, 200);
  const journalSnapshot = fs.readFileSync(path.join(crashDataDir, "in-flight-runs.json"), "utf8");
  await hubCrash1.stop(); // normal test teardown clears journal, so restore exact mid-flight snapshot to emulate SIGKILL -9
  fs.writeFileSync(path.join(crashDataDir, "in-flight-runs.json"), journalSnapshot);

  const hubCrash2 = await createHubServer({
    dataDir: crashDataDir,
    workspaces: [crashDataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: true,
    startupRecoveryDelayMs: 20,
    discovery: {},
    memory: {},
    adapters: fxCrash.adapters,
  });
  t.after(() => hubCrash2.stop());

  const waitUntil = Date.now() + 3000;
  while (Date.now() < waitUntil && fxCrash.turns.length < 2) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(fxCrash.turns.length, 2, "SIGKILL-interrupted turn auto-resumed from turn-start journal");

  // 2. Manual user interrupt must delete journal entry and NEVER auto-resume on subsequent restart.
  const fxManual = createSubprocessAdapterFixture({ sessionId: "sess-manual-1", cwd: manualDataDir });
  const hubManual1 = await createHubServer({
    dataDir: manualDataDir,
    workspaces: [manualDataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: false,
    discovery: {},
    memory: {},
    adapters: fxManual.adapters,
  });
  t.after(() => hubManual1.stop());
  await fetch(`${hubManual1.url}/api/sessions/copilot/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "sess-manual-1",
      cwd: manualDataDir,
      prompt: "Stop me manually",
    }),
  });
  const stopRes = await fetch(`${hubManual1.url}/api/sessions/copilot/sess-manual-1/interrupt`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: hubManual1.url },
    body: "{}",
  });
  assert.equal(stopRes.status, 200);
  const manualRuns = Object.values(JSON.parse(fs.readFileSync(path.join(manualDataDir, "in-flight-runs.json"), "utf8")).runs || {});
  assert.equal(manualRuns.length, 0, "manual interrupt removes session from in-flight journal");
  await hubManual1.stop({ bridgeRestart: true });

  const hubManual2 = await createHubServer({
    dataDir: manualDataDir,
    workspaces: [manualDataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: true,
    startupRecoveryDelayMs: 20,
    discovery: {},
    memory: {},
    adapters: fxManual.adapters,
  });
  t.after(() => hubManual2.stop());
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fxManual.turns.length, 1, "manually interrupted session must never auto-resume");
});

test("non-subprocess external turns (e.g. desktop daemon) are excluded from bridgeRestart kill and journal", async (t) => {
  const { createHubServer } = await import("../server/index.mjs");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oss-desktop-daemon-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const fxDesktop = createSubprocessAdapterFixture({ sessionId: "sess-desktop-1", isSubprocess: false, cwd: dataDir });
  const hub = await createHubServer({
    dataDir,
    workspaces: [dataDir],
    host: "127.0.0.1",
    port: 0,
    demo: true,
    autoResumeInterruptedSessions: false,
    discovery: {},
    memory: {},
    adapters: fxDesktop.adapters,
  });
  t.after(() => hub.stop());

  const startRes = await fetch(`${hub.url}/api/sessions/copilot/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId: "sess-desktop-1",
      cwd: dataDir,
      prompt: "Desktop-managed run",
    }),
  });
  assert.equal(startRes.status, 200);

  const desktopRuns = Object.values(JSON.parse(fs.readFileSync(path.join(dataDir, "in-flight-runs.json"), "utf8")).runs || {});
  assert.equal(desktopRuns.length, 0, "non-subprocess desktop run removed from subprocess journal on turn.started");

  await hub.stop({ bridgeRestart: true });
  assert.equal(fxDesktop.interrupts.length, 0, "bridgeRestart must not send interruptTurn to external desktop daemon");
  for (const active of fxDesktop.activeDeferreds.values()) {
    active.deferred.resolve({ sessionId: "sess-desktop-1", turnId: active.turnId, reply: "done" });
  }
});

