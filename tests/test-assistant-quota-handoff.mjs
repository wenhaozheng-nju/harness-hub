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
