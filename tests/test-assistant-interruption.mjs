import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUnifiedAssistantManager } from "../server/lib/unified-assistant.mjs";

function fixture(t, interruptRun) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-stop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "assistant.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    threads: [{
      id: "assistant-thread",
      title: "Test",
      linkedSessions: [],
      turns: [{
        id: "assistant-turn",
        userPrompt: "Fix the sample report",
        status: "worker_running",
        dispatches: [{
          attempt: 1,
          harness: "codex",
          sessionId: "native-session",
          runId: "active-run",
          status: "running",
          startedAtMs: Date.now(),
          replyPreview: "Started checking the report.",
        }],
      }],
    }],
  }));
  let lookups = 0;
  const lookup = () => {
    lookups += 1;
    return new Promise(() => {});
  };
  const assistant = createUnifiedAssistantManager({
    stateFile,
    recoverableRunIds: new Set(["active-run"]),
    getSessionDetail: lookup,
    getRuntimeContext: lookup,
    discoverProviders: lookup,
    launchSessionTurn: lookup,
    callMasterLlm: lookup,
    interruptRun,
  });
  return {
    stop: () => assistant.stopTurnDispatch("assistant-thread", "assistant-turn"),
    recoverStop: () => assistant.settleRecoveredRun("active-run", { status: "interrupted", sessionId: "native-session" }),
    read: () => JSON.parse(fs.readFileSync(stateFile, "utf8")).threads[0].turns[0],
    lookupCount: () => lookups,
  };
}

for (const mode of ["requested", "recovered"]) {
  test("a " + mode + " stop persists without transcript or provider requests", async (t) => {
    const flow = fixture(t, async (runId) => {
      assert.equal(runId, "active-run");
      return { ok: true };
    });
    if (mode === "requested") {
      const { turn } = await flow.stop();
      assert.equal(turn.status, "interrupted");
    } else {
      flow.recoverStop();
    }
    const { status, dispatches: [dispatch] } = flow.read();
    assert.equal(status, "interrupted");
    assert.equal(dispatch.status, "interrupted");
    assert.equal(dispatch.replyPreview, "Started checking the report.");
    assert.equal(dispatch.acceptance.verifierModel, "deterministic");
    assert.equal(dispatch.acceptance.shouldEscalate, false);
    assert.equal(flow.lookupCount(), 0);
  });
}

test("a rejected adapter stop remains active and surfaces the adapter error", async (t) => {
  const flow = fixture(t, async () => ({ ok: false, error: "Adapter is unavailable" }));
  await assert.rejects(flow.stop(), { message: "Adapter is unavailable", statusCode: 409 });
  assert.equal(flow.read().status, "worker_running");
  assert.equal(flow.lookupCount(), 0);
});

test("re-verifying or reloading an interrupted verifying turn settles turn status back to interrupted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-stop-reverify-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "assistant.json");
  fs.writeFileSync(stateFile, JSON.stringify({
    threads: [{
      id: "assistant-thread",
      title: "Interrupted verify recovery",
      linkedSessions: [],
      turns: [{
        id: "assistant-turn",
        userPrompt: "Fix the sample report",
        status: "verifying",
        dispatches: [{
          attempt: 1,
          harness: "codex",
          sessionId: "native-session",
          runId: "stopped-run",
          status: "interrupted",
          startedAtMs: 100,
          finishedAtMs: 200,
          replyPreview: "Stopped partway.",
          acceptance: {
            verdict: "failed",
            checkedAtMs: 200,
            verifierModel: "deterministic",
            summary: "Worker turn was stopped before completion.",
            unmetGaps: ["Turn interrupted"],
            shouldEscalate: false,
            escalationPlan: null,
          },
        }],
      }],
    }],
  }));
  const assistant = createUnifiedAssistantManager({
    stateFile,
    getSessionDetail: async () => null,
    getRuntimeContext: async () => ({ adapters: [], models: {}, workspaces: [] }),
    discoverProviders: async () => ({}),
  });
  await assistant.reverifyTurn("assistant-thread", "assistant-turn", { allowAutoEscalate: false });
  assert.equal(assistant.getThread("assistant-thread").turns[0].status, "interrupted");
  assert.equal(assistant.listThreads()[0].status, "interrupted");
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).threads[0].turns[0].status, "interrupted");
});
