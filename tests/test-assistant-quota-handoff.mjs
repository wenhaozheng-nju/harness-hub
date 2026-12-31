import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUnifiedAssistantManager } from "../server/lib/unified-assistant.mjs";

test("assistant uses the subscription summary to start hourly and hands a quota failure to monthly in the same workspace", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "hub-quota-routing-"));
  t.after(() => fs.rm(cwd, { force: true, recursive: true }));
  const backend = { id: "stub", provider: "openai-compat", baseUrl: "http://127.0.0.1:19999", model: "stub" };
  const models = {
    antigravity: [{ id: "gemini-4-neon", efforts: ["medium", "high"] }],
    copilot: [{ id: "gpt-6.2-sol", efforts: ["medium", "high"] }],
  };
  const launches = [];
  const prompt = "Run both stages of the sample workflow in the working directory and report the verification results.";
  const manager = createUnifiedAssistantManager({
    stateFile: path.join(cwd, "assistant.json"),
    getRuntimeContext: async () => ({
      adapters: Object.keys(models).map((id) => ({ id, available: true, remote: false })),
      workspaces: [cwd],
      models,
      subscriptions: { summary: { copilotPremiumRemainingPct: 90, antigravityWindows: [
        { groupName: "Gemini Neon", fiveHourPct: 18, weeklyPct: 90, effectivePct: 18 },
      ] } },
    }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [backend], publicModels: [backend], health: {} }),
    getSessionDetail: async () => ({ session: { cwd, status: "idle" }, messages: [] }),
    callMasterLlm: async ({ messages }) => ({
      modelUsed: "stub",
      text: JSON.stringify(messages[0].content.includes("Outcome Acceptance Reviewer")
        ? { verdict: "passed", summary: "Both stages completed.", unmetGaps: [] }
        : { action: "create_session", harness: "copilot", model: "gpt-6.2-sol", difficulty: "medium", projectCwd: cwd }),
    }),
    launchSessionTurn: async (harness, body) => {
      launches.push({ harness, body });
      return {
        started: { runId: "run-" + harness, sessionId: "session-" + harness, harness },
        runRecord: harness === "antigravity"
          ? { status: "error", error: "Individual quota reached", turnId: "turn-" + harness }
          : { status: "completed", reply: "Both stages completed and their results were verified.", turnId: "turn-" + harness },
      };
    },
  });
  const { turn, done } = manager.submitUserMessage("", { prompt, masterModel: "stub", dispatchMode: "auto" });
  await done;
  assert.equal(turn.routing?.harness, "antigravity", turn.errorText);
  assert.deepEqual(launches.map(({ harness, body }) => [harness, body.cwd]),
    [["antigravity", cwd], ["copilot", cwd]]);
  assert.equal(turn.dispatches[1].infraRecoveryReason, "hourly_quota_exhausted");
  assert.equal(turn.dispatches[1].quotaPeriod, "monthly");
  assert.match(launches[1].body.prompt, /Run both stages of the sample workflow/);
  assert.equal(turn.dispatches[1].acceptance.verdict, "passed");
});

test("assistant never hijacks non-explicit Codex routing or post-429 recovery onto gemini_app web relay when geminiAppQuota 5h is abundant", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "hub-gemini-app-guard-"));
  t.after(() => fs.rm(cwd, { force: true, recursive: true }));
  const backend = { id: "stub", provider: "openai-compat", baseUrl: "http://127.0.0.1:19999", model: "stub" };
  let claudeFiveHour = 18;
  const models = {
    antigravity: [
      { id: "claude-sonnet-5-5", efforts: ["medium", "high"], supportsToolCalls: true },
      { id: "gemini-4-neon", efforts: ["medium", "high"], supportsToolCalls: true },
    ],
    codex: [
      { id: "gemini-4-neon", efforts: ["medium", "high", "xhigh"], supportsToolCalls: true },
      { id: "gpt-6.2-sol", efforts: ["medium", "high", "xhigh"], supportsToolCalls: true },
      { id: "gemini_app/gemini-app-neon", efforts: ["low", "medium", "high", "ultra"], supportsToolCalls: true },
    ],
  };
  const launches = [];
  const prompt = "Draft a creator campaign reward comparison summary.";
  const manager = createUnifiedAssistantManager({
    stateFile: path.join(cwd, "assistant.json"),
    getRuntimeContext: async () => ({
      adapters: Object.keys(models).map((id) => ({ id, available: true, remote: false })),
      workspaces: [cwd],
      models,
      subscriptions: {
        summary: {
          copilotPremiumRemainingPct: 44.1,
          geminiAppQuota: {
            remainingPct: 99,
            windows: { fiveHour: { remainingPct: 99 }, daily: { remainingPct: 99 } },
          },
          antigravityWindows: [
            { groupName: "Claude", fiveHourPct: claudeFiveHour, weeklyPct: 80, effectivePct: Math.min(80, claudeFiveHour) },
            { groupName: "Gemini Neon", fiveHourPct: 90, weeklyPct: 2.4, effectivePct: 2.4 },
          ],
        },
      },
    }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [backend], publicModels: [backend], health: {} }),
    getSessionDetail: async () => ({ session: { cwd, status: "idle" }, messages: [] }),
    callMasterLlm: async ({ messages }) => ({
      modelUsed: "stub",
      text: JSON.stringify(
        messages[0].content.includes("Outcome Acceptance Reviewer")
          ? { verdict: "passed", summary: "Campaign list verified.", unmetGaps: [] }
          : { action: "create_session", harness: "codex", model: "gemini-4-neon", difficulty: "medium", projectCwd: cwd }
      ),
    }),
    launchSessionTurn: async (harness, body) => {
      launches.push({ harness, body });
      if (harness === "antigravity") {
        claudeFiveHour = 0;
        return {
          started: { runId: "run-agy", sessionId: "session-agy", harness },
          runRecord: { status: "error", error: "Individual quota reached", turnId: "turn-agy" },
        };
      }
      return {
        started: { runId: "run-codex", sessionId: "session-codex", harness },
        runRecord: { status: "completed", reply: "Verified 3 active reward campaigns via native tools.", turnId: "turn-codex" },
      };
    },
  });
  const { turn, done } = manager.submitUserMessage("", { prompt, masterModel: "stub", dispatchMode: "auto" });
  await done;
  assert.ok(turn.dispatches.length >= 2, turn.errorText + " | " + JSON.stringify(turn));
  assert.equal(turn.dispatches[0].harness, "antigravity");
  assert.equal(turn.dispatches[1].harness, "codex");
  assert.ok(!turn.dispatches[1].model.startsWith("gemini_app/"), "post-429 recovery must not select gemini_app/*: " + turn.dispatches[1].model);
  assert.ok(["gpt-6.2-sol", "gemini-4-neon"].includes(turn.dispatches[1].model));

  const second = manager.submitUserMessage("", { prompt, masterModel: "stub", dispatchMode: "auto" });
  await second.done;
  assert.equal(second.turn.dispatches[0].harness, "codex");
  assert.ok(!second.turn.dispatches[0].model.startsWith("gemini_app/"), "initial dispatch must not select gemini_app/*: " + second.turn.dispatches[0].model);
  assert.ok(["gpt-6.2-sol", "gemini-4-neon"].includes(second.turn.dispatches[0].model));
});
