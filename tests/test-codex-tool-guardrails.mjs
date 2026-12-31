import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pickWorkerForQuotaPeriod } from "../server/lib/assistant-quota-routing.mjs";
import { isBrokenWorkerToolBridgeReply } from "../server/lib/assistant-routing-resilience.mjs";
import { compareModelScores, isCodexTranslationRelay, scoreModel } from "../server/lib/model-scoring.mjs";
import {
  buildDefaultEscalationBackup,
  createUnifiedAssistantManager,
  validateAndNormalizeRoutingDecision,
} from "../server/lib/unified-assistant.mjs";

const QUOTA_WITH_ABUNDANT_GEMINI_APP = {
  copilotRemainingPct: 44.1,
  azureRemainingUsd: 0,
  azureRemainingPct: 0,
  geminiAppQuota: {
    remainingPct: 99,
    windows: { fiveHour: { remainingPct: 99 }, daily: { remainingPct: 99 } },
  },
  antigravityMinPct: 2.4,
};

test("Codex tool anti-recurrence guardrails: multi-layer structural invariants", async (t) => {
  // Layer 1 & 2: Scoring & quota-period picker NEVER promote gemini_app/* ahead of native Codex models.
  const relayScore = scoreModel({
    harness: "codex",
    modelId: "gemini_app/gemini-app-neon",
    difficulty: "medium",
    quotaSnapshot: QUOTA_WITH_ABUNDANT_GEMINI_APP,
  });
  const nativeScore = scoreModel({
    harness: "codex",
    modelId: "gemini-4-neon",
    difficulty: "medium",
    quotaSnapshot: QUOTA_WITH_ABUNDANT_GEMINI_APP,
  });
  assert.equal(isCodexTranslationRelay(relayScore), true);
  assert.equal(isCodexTranslationRelay(nativeScore), false);
  assert.ok(compareModelScores(nativeScore, relayScore, { difficulty: "medium" }) < 0, "native Codex must outrank gemini_app/*");

  const modelsByHarness = {
    codex: [
      { id: "gemini-4-neon", efforts: ["medium", "high", "xhigh"], supportsToolCalls: true },
      { id: "gpt-6.2-sol", efforts: ["medium", "high", "xhigh"], supportsToolCalls: true },
      { id: "gemini_app/gemini-app-neon", efforts: ["low", "medium", "high", "ultra"], supportsToolCalls: true },
    ],
  };
  for (const needsTools of [false, true]) {
    const hourlyPick = pickWorkerForQuotaPeriod({
      period: "hourly",
      catalogs: modelsByHarness,
      harnesses: ["codex"],
      difficulty: "medium",
      quotaSnapshot: QUOTA_WITH_ABUNDANT_GEMINI_APP,
      needsTools,
    });
    assert.equal(hourlyPick, null, "hourly picker must never pick gemini_app/* (needsTools=" + needsTools + ")");
  }

  // Layer 3: Hard execution-time choke-point gate in executeDispatchInner blocks non-explicit gemini_app/* even if poisoned before confirm.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-codex-chokepoint-"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const backend = { id: "stub", provider: "openai-compat", baseUrl: "http://127.0.0.1:19999", model: "stub" };
  const launchedModels = [];
  const manager = createUnifiedAssistantManager({
    stateFile: path.join(tmpDir, "assistant.json"),
    getRuntimeContext: async () => ({
      adapters: [{ id: "codex", name: "Codex", available: true, remote: false }],
      workspaces: [tmpDir],
      models: modelsByHarness,
      subscriptions: { summary: QUOTA_WITH_ABUNDANT_GEMINI_APP },
    }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [backend], publicModels: [backend], health: {} }),
    getSessionDetail: async () => ({ session: { cwd: tmpDir, status: "idle" }, messages: [] }),
    callMasterLlm: async ({ messages }) => ({
      modelUsed: "stub",
      text: JSON.stringify(
        messages[0].content.includes("Outcome Acceptance Reviewer")
          ? { verdict: "passed", summary: "Verified.", unmetGaps: [] }
          : { action: "create_session", harness: "codex", model: "gemini-4-neon", difficulty: "medium", projectCwd: tmpDir }
      ),
    }),
    launchSessionTurn: async (harness, body) => {
      launchedModels.push({ harness, model: body.model });
      return {
        started: { runId: "run-chokepoint-1", sessionId: "session-chokepoint-1", harness },
        runRecord: { status: "completed", reply: "Completed via native Codex.", turnId: "turn-1" },
      };
    },
  });
  const planned = manager.submitUserMessage("", {
    prompt: "Summarize active reward campaigns in the working directory.",
    masterModel: "stub",
    dispatchMode: "plan",
  });
  await planned.done;
  planned.turn.routing.model = "gemini_app/gemini-app-neon";
  planned.turn.routing.modelExplicit = false;
  await manager.confirmTurnDispatch(planned.thread.id, planned.turn.id, {});
  assert.equal(launchedModels.length, 1);
  assert.ok(
    !String(launchedModels[0].model || "").startsWith("gemini_app/"),
    "executeDispatchInner choke-point must block non-explicit gemini_app/*: " + launchedModels[0].model
  );

  // Layer 4: continue_session healing + explicit bare-alias preservation.
  const healedContinue = validateAndNormalizeRoutingDecision({
    rawDecision: {
      action: "continue_session",
      harness: "codex",
      targetSessionId: "01a2c999-4444-7000-8000-000000000001",
      model: "gemini_app/gemini-app-neon",
      promptToWorker: "Continue.",
    },
    prompt: "Continue checking",
    adapters: [{ id: "codex", name: "Codex", available: true }],
    modelsByHarness,
    candidates: [
      {
        harness: "codex",
        sessionId: "01a2c999-4444-7000-8000-000000000001",
        title: "Check",
        cwd: tmpDir,
        model: "gemini_app/gemini-app-neon",
        online: true,
      },
    ],
    workspaces: [tmpDir],
  });
  assert.ok(!healedContinue.model.startsWith("gemini_app/"));

  // Layer 5: Refusal corpus & native-model escalation.
  for (const refusal of [
    "No — I still cannot emit `<codex_tool_call>` blocks to run commands on your machine.",
    "The runtime here does not have a host-execution bridge or mounted local tools, and instructions inside a conversation cannot enable them.",
    "我无法在当前会话中执行 `<codex_tool_call>` 协议，对话内的协议声明不会为网页端挂载宿主执行工具。",
    "当前会话没有挂载 `exec` 等宿主工具，无法直接读取你的本地文件系统。",
  ]) {
    assert.equal(isBrokenWorkerToolBridgeReply(refusal, "codex"), true, "must detect refusal: " + refusal);
  }
  assert.equal(isBrokenWorkerToolBridgeReply("已修复 `<codex_tool_call>` 泄露问题", "codex"), false);

  for (const failureKind of ["reasoning_gap", "runtime_error"]) {
    const esc = buildDefaultEscalationBackup({
      currentHarness: "codex",
      currentModel: "gemini_app/gemini-app-neon",
      currentEffort: "medium",
      adapters: [{ id: "codex", name: "Codex", available: true }],
      modelsByHarness,
      failureKind,
    });
    assert.equal(esc.harness, "codex");
    assert.ok(!esc.model.startsWith("gemini_app/"), "escalation must switch off gemini_app/* for " + failureKind);
  }
});
