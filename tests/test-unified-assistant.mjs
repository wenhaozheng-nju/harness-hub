#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { createHubServer } from "../server/index.mjs";
import {
  buildDefaultEscalationBackup,
  classifyModelTier,
  extractJsonObjectFromText,
  parseRenderedJsonObject,
  parseRoutingDecision,
  rankExistingSessions,
  validateAndNormalizeRoutingDecision,
  createUnifiedAssistantManager,
} from "../server/lib/unified-assistant.mjs";
import { parseHashRoute, formatHashRoute } from "../web/orca-ux.js";
import {
  initUnifiedAssistant,
  ensureAssistantLoaded,
  openAssistantThread,
  handleAssistantSseEvent,
  renderRepairEvidenceHtml,
} from "../web/assistant-console.js";
import { formatAssistantAcceptance, getAssistantRepairEvidence } from "../web/assistant-status.js";
import { extractRepairEvidenceFromReply, fallbackRepairEvidence, matchRepairEvidence, summarizePatchEvidence, summarizeToolEvidence } from "../server/lib/assistant-repair-evidence.mjs";
import { currentRepairCriteria, requestsImplementedFix, requestsLocalClaude, requestsRepairFollowup } from "../server/lib/assistant-task-intent.mjs";
import { preservePromptUrls } from "../server/lib/prompt-urls.mjs";
import { detectRequestedHarness, extractExplicitWorkspacePath, isBrokenWorkerToolBridgeReply, isMissingCodexResume, matchRequestedModel, replacementForMissingSession } from "../server/lib/assistant-routing-resilience.mjs";
import { classifyDispatchFailure, createModelHealthTracker } from "../server/lib/assistant-model-health.mjs";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("  [ok] " + name);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error("  [FAIL] " + name);
    console.error("         " + (err?.stack || err));
  }
}

function makeTempDir(prefix = "hh-oss-ast-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fixtureAdapters() {
  return [
    { id: "codex", name: "Codex", available: true, remote: false, defaultMode: "default", modes: ["default", "read-only"] },
    { id: "claude", name: "Claude Code", available: true, remote: false, defaultMode: "default", modes: ["default", "plan"] },
    { id: "ollama", name: "Ollama", available: true, remote: false, defaultMode: "chat", modes: ["chat"] },
    { id: "gemini", name: "Gemini CLI", available: false, remote: false, defaultMode: "default", modes: ["default"] },
  ];
}

function fixtureModels() {
  return {
    codex: [
      { id: "gpt-5-codex", name: "GPT-5 Codex", efforts: ["low", "medium", "high", "max"] },
      { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", efforts: ["low", "medium", "high"] },
    ],
    claude: [
      { id: "claude-opus-4", name: "Claude Opus 4", efforts: ["low", "medium", "high", "max"] },
      { id: "claude-sonnet-4", name: "Claude Sonnet 4", efforts: ["low", "medium", "high"] },
      { id: "claude-haiku-3.5", name: "Claude Haiku 3.5", efforts: ["low", "medium"] },
    ],
    ollama: [
      { id: "qwen2.5:7b", name: "Qwen 2.5 7B", efforts: [] },
    ],
  };
}

await test("assistant routing resilience handles explicit workspaces, models and missing native sessions", () => {
  assert.equal(extractExplicitWorkspacePath("Use workspace: /fixture/project"), "/fixture/project");
  assert.equal(extractExplicitWorkspacePath("Do not use workspace: /fixture/project"), "");
  assert.equal(matchRequestedModel("Use gpt-5-codex for this task", fixtureModels().codex), "gpt-5-codex");
  assert.equal(matchRequestedModel("Do not use gpt-5-codex", fixtureModels().codex), "");
  const routing = { action: "continue_session", harness: "codex", targetSessionId: "native-id", projectCwd: process.cwd() };
  assert.equal(isMissingCodexResume({ statusCode: 404, message: "No rollout found for thread native-id" }, "native-id"), true);
  assert.equal(isMissingCodexResume({ statusCode: 404, message: "No rollout found for thread native-id", requiresNativeReview: true }, "native-id"), false);
  assert.equal(replacementForMissingSession(routing, "Fix this issue")?.action, "create_session");
  assert.equal(replacementForMissingSession(routing, "Continue the same session"), null);
  assert.equal(replacementForMissingSession(routing, "Fix this issue, do not retry"), null);
});

await test("explicit local Claude requests route to the native adapter without another harness fallback", async () => {
  assert.equal(requestsLocalClaude("请派发给 Mac 上的 Claude Code"), true);
  assert.equal(requestsLocalClaude("Delegate this to Claude Code (Mac)"), true);
  assert.equal(requestsLocalClaude("用 Windows Claude Code"), false);
  assert.equal(requestsLocalClaude("不要派发给 Mac Claude Code"), false);
  const tmp = makeTempDir();
  try {
    let online = true;
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant-threads.json"),
      getRuntimeContext: async () => ({
        adapters: fixtureAdapters().map((a) => a.id === "claude" ? { ...a, available: online } : a),
        models: fixtureModels(), workspaces: [tmp],
      }),
      listSessions: async () => [],
    });
    const body = { prompt: "请派发给 Mac 上的 Claude Code，仅回复确认。", dispatchMode: "plan", masterModel: "builtin:heuristic" };
    const planned = manager.submitUserMessage("", body);
    await planned.done;
    const route = manager.getThread(planned.thread.id).turns[0];
    assert.equal(route.status, "awaiting_confirm");
    assert.equal(route.routing.harness, "claude");
    online = false;
    const unavailable = manager.submitUserMessage("", body);
    await unavailable.done;
    const failed = manager.getThread(unavailable.thread.id).turns[0];
    assert.equal(failed.status, "error");
    assert.match(failed.errorText, /Claude Code/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("assistant model health separates rate limits, interruption and empty output", () => {
  assert.equal(classifyDispatchFailure({ errorText: '429 Too Many Requests' }).category, 'rate_limit');
  assert.equal(classifyDispatchFailure({ status: 'interrupted' }).cooldownMs, 0);
  assert.equal(classifyDispatchFailure({ isEmptyCompleted: true }).category, 'empty_output');
  let time = 1000;
  const tracker = createModelHealthTracker({ now: () => time });
  tracker.recordFailure({ harness: 'codex', modelId: 'model-a', errorText: '429 rate limit' });
  assert.equal(tracker.snapshot().models['codex:model-a'].cooldownBlocked, true);
  tracker.recordSuccess({ harness: 'codex', modelId: 'model-a' });
  assert.deepEqual(tracker.snapshot().models, {});
});

await test("assistant message receipt is durable and rejects a reused ID with different content", async () => {
  const tmp = makeTempDir();
  const stateFile = path.join(tmp, "assistant.json");
  const requestId = "a".repeat(32);
  const options = { stateFile, getRuntimeContext: async () => ({ adapters: [], models: {}, workspaces: [] }),
    listSessions: async () => [], discoverProviders: async () => ({ models: [], publicModels: [], health: {} }) };
  try {
    const manager = createUnifiedAssistantManager(options);
    const first = manager.submitUserMessage("", { prompt: "Explain this fixture", clientRequestId: requestId, dispatchMode: "plan", lang: "en" });
    await first.done;
    const duplicate = manager.submitUserMessage("", { prompt: "Explain this fixture", clientRequestId: requestId, dispatchMode: "plan", lang: "en" });
    assert.equal(duplicate.turn.id, first.turn.id);
    assert.equal(manager.getThread(first.thread.id).turns.length, 1);
    assert.throws(() => manager.submitUserMessage("", { prompt: "Different", clientRequestId: requestId, lang: "en" }), { statusCode: 409 });
    assert.equal(createUnifiedAssistantManager(options).getMessageReceipt(requestId).turn.id, first.turn.id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("extractJsonObjectFromText parses raw, fenced, and prose-wrapped JSON", () => {
  const fence = "\x60\x60\x60";
  assert.deepEqual(extractJsonObjectFromText('{"action":"create_session"}'), { action: "create_session" });
  assert.deepEqual(
    extractJsonObjectFromText("Summary:\n" + fence + 'json\n{"verdict":"passed","summary":"ok"}\n' + fence),
    { verdict: "passed", summary: "ok" }
  );
  assert.deepEqual(
    extractJsonObjectFromText('Result: {"ok":true,"nested":{"v":"{x}"}} done'),
    { ok: true, nested: { v: "{x}" } }
  );
});

await test("outcome-first capability guardrail blocks toolless harness & weak models on hard coding tasks", () => {
  const repoDir = makeTempDir("backend-api-");
  try {
    const decision = validateAndNormalizeRoutingDecision({
      rawDecision: {
        action: "create_session",
        difficulty: "hard",
        harness: "ollama",
        model: "qwen2.5:7b",
        reasoningEffort: "low",
        projectCwd: "",
      },
      prompt: "Fix the authentication race condition bug in " + path.basename(repoDir) + " and run unit tests",
      adapters: fixtureAdapters(),
      modelsByHarness: fixtureModels(),
      workspaces: [repoDir],
      telemetry: { readyHarnesses: 3, totalHarnesses: 4, totalTokens24h: 12000 },
      candidates: [],
      lang: "en",
    });

    assert.ok(["codex", "claude"].includes(decision.harness), "must switch to coding-capable harness");
    assert.equal(decision.projectCwd, repoDir);
    assert.equal(classifyModelTier(decision.harness, decision.model), "tier1");
    assert.ok(["high", "max"].includes(decision.reasoningEffort));
    assert.ok(decision.guardrailAdjustments.length >= 1);

    const upgraded = validateAndNormalizeRoutingDecision({
      rawDecision: {
        action: "create_session",
        difficulty: "expert",
        harness: "claude",
        model: "claude-haiku-3.5",
        reasoningEffort: "low",
        projectCwd: repoDir,
      },
      prompt: "Refactor the full-stack concurrency architecture and add end-to-end tests",
      adapters: fixtureAdapters(),
      modelsByHarness: fixtureModels(),
      workspaces: [repoDir],
      telemetry: { readyHarnesses: 3, totalHarnesses: 4 },
      candidates: [],
      lang: "zh",
    });
    assert.equal(upgraded.harness, "claude");
    assert.equal(upgraded.model, "claude-opus-4");
    assert.ok(["high", "max"].includes(upgraded.reasoningEffort));
    assert.ok(upgraded.guardrailAdjustments.length >= 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

await test("assistant dispatch respects the exact model effort catalog and explicit choice", () => {
  const modelsByHarness = {
    codex: [
      { id: "gpt-5-codex", efforts: ["low", "high", "xhigh", "ultra"] },
      { id: "gpt-4.1-mini", efforts: [] },
      { id: "fixture-unprofiled" },
    ],
    antigravity: [{ id: "fixture-high" }],
  };
  const opts = {
    prompt: "Fix a complex race condition and verify the result end-to-end",
    modelsByHarness,
    adapters: [...fixtureAdapters(), { id: "antigravity", available: true, safeModes: ["default"] }],
    explicitModel: true,
  };
  const decision = (model, reasoningEffort, extra = {}) => validateAndNormalizeRoutingDecision({
    ...opts,
    rawDecision: { action: "create_session", difficulty: "expert", harness: "codex", model, reasoningEffort },
    ...extra,
  });
  assert.equal(decision("gpt-5-codex", "high").reasoningEffort, "ultra");
  assert.equal(decision("gpt-5-codex", "low", { explicitEffort: true }).reasoningEffort, "low");
  assert.equal(decision("gpt-5-codex", "", { explicitEffort: true }).reasoningEffort, "");
  const lightweight = decision("gpt-4.1-mini", "");
  assert.equal(lightweight.model, "gpt-4.1-mini");
  assert.equal(lightweight.reasoningEffort, "");
  assert.throws(() => decision("gpt-4.1-mini", "low", { explicitEffort: true }), { statusCode: 400 });
  assert.equal(decision("fixture-unprofiled", "max").reasoningEffort, "");
  const variant = validateAndNormalizeRoutingDecision({
    ...opts, prompt: "Review the tradeoffs",
    rawDecision: { action: "create_session", difficulty: "hard", harness: "antigravity", model: "fixture-high", reasoningEffort: "high" },
  });
  assert.equal(variant.model, "fixture-high");
  assert.equal(variant.reasoningEffort, "");
});

await test("rankExistingSessions prioritizes matching project, recency, and current assistant thread links", () => {
  const now = Date.now();
  const ranked = rankExistingSessions({
    prompt: "Continue fixing the payment webhook retry logic in backend-api",
    sessions: [
      { id: "sess-old", harness: "codex", title: "Unrelated CSS tweak", cwd: "/tmp/other-ui", updatedAtMs: now - 15 * 86400_000 },
      { id: "sess-pay", harness: "codex", title: "Fix payment webhook retry in backend-api", cwd: "/tmp/backend-api", updatedAtMs: now - 900_000, preview: "Added exponential backoff" },
      { id: "sess-off", harness: "gemini", title: "payment webhook notes", updatedAtMs: now - 300_000 },
    ],
    thread: {
      linkedSessions: [{ harness: "codex", sessionId: "sess-pay" }],
      turns: [],
    },
    availableHarnessIds: new Set(["codex", "claude"]),
  });
  assert.equal(ranked[0].sessionId, "sess-pay");
  assert.equal(ranked[0].linkedToCurrentAssistantThread, true);
  assert.equal(ranked[0].online, true);
});

await test("dispatch rejects unrelated recent and linked sessions, validates the native workspace, and sends the original goal", async () => {
  const tmp = makeTempDir("hh-assistant-routing-");
  try {
    const media = path.join(tmp, "media");
    const reports = path.join(tmp, "reports");
    fs.mkdirSync(media);
    fs.mkdirSync(reports);
    const unrelated = { id: "reports-old", harness: "codex", cwd: reports, title: "Check figure allocations", preview: "Color grading", updatedAtMs: Date.now() };
    const nearby = { id: "media-unrelated", harness: "codex", cwd: media, title: "Update export status", preview: "Color grading", updatedAtMs: Date.now() };
    const publishing = { id: "media-publishing", harness: "codex", cwd: media, title: "Upload to the publishing queue", updatedAtMs: Date.now() };
    const related = { id: "media-review", harness: "codex", cwd: media, title: "Color grading status", updatedAtMs: Date.now() - 300_000 };
    const sessions = [unrelated, nearby, publishing, related];
    const prompt = "Check the color grading status for this release. Do not upload to the publishing queue. Read-only.";
    const ranked = rankExistingSessions({ prompt, sessions, thread: {
      linkedSessions: [{ harness: "codex", sessionId: unrelated.id }],
      turns: [{ userPrompt: "Check figure allocations" }],
    } });
    assert.deepEqual(ranked.map(({ sessionId }) => sessionId), [related.id]);
    assert.deepEqual(rankExistingSessions({
      prompt: "Continue the same session", sessions,
      thread: { turns: [{ dispatches: [{ harness: "codex", sessionId: related.id }] }] },
    }).map(({ sessionId }) => sessionId), [related.id]);

    const model = { id: "fixture-router", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-router" };
    const launches = [];
    let decision;
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant.json"),
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [media, reports] }),
      listSessions: async () => sessions,
      getSessionDetail: async (harness, id) => ({ session: sessions.find((session) => session.harness === harness && session.id === id), messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async () => ({ modelUsed: model.id, text: JSON.stringify({
        action: "continue_session", harness: "codex", model: "gpt-5-codex", ...decision,
        promptToWorker: "Change report allocations in @session:codex:reports-old.",
      }) }),
      launchSessionTurn: async (harness, body) => {
        launches.push({ harness, body });
        const sessionId = body.sessionId || "fresh-" + launches.length;
        const runId = "run-" + launches.length;
        return { started: { harness, sessionId, runId }, runRecord: { harness, sessionId, runId, status: "running" } };
      },
    });
    const submit = async (scope = prompt, dispatchMode = "auto") => {
      const submitted = manager.submitUserMessage("", { prompt: scope, dispatchMode });
      await submitted.done;
      return submitted;
    };

    decision = { targetSessionId: unrelated.id, projectCwd: reports };
    const original = prompt + " Use workspace: `" + media + "`.";
    const corrected = await submit(original);
    assert.equal(corrected.turn.routing.action, "create_session");
    assert.deepEqual(corrected.turn.routing.candidateSessionsChecked.map(({ sessionId }) => sessionId), [related.id]);
    assert.equal(launches[0].body.sessionId, undefined);
    assert.equal(launches[0].body.cwd, media);
    assert.equal(launches[0].body.prompt, original);
    assert.equal(corrected.turn.routing.handoffReference, undefined);

    decision = { targetSessionId: unrelated.id, projectCwd: reports };
    const neutral = await submit();
    assert.equal(neutral.turn.routing.action, "create_session");
    assert.equal(neutral.turn.routing.projectCwd, "");
    assert.equal(launches[1].body.prompt, prompt);

    decision = { targetSessionId: related.id, projectCwd: reports };
    const planned = await submit();
    assert.equal(planned.turn.routing.action, "create_session");
    assert.equal(launches[2].body.sessionId, undefined);
    assert.equal(launches[2].body.cwd, reports);
    assert.equal(launches[2].body.prompt, prompt);

    decision = { harness: "claude", targetSessionId: related.id };
    const wrongHarness = await submit();
    assert.equal(wrongHarness.turn.routing.action, "create_session");
    assert.equal(launches[3].body.sessionId, undefined);
    assert.equal(wrongHarness.turn.routing.handoffReference, undefined);

    decision = { targetSessionId: related.id, projectCwd: media };
    const confirmed = await submit(prompt, "plan");
    assert.equal(confirmed.turn.status, "awaiting_confirm");
    assert.equal(confirmed.turn.routing.action, "continue_session");
    await manager.confirmTurnDispatch(confirmed.thread.id, confirmed.turn.id);
    assert.equal(launches[4].body.sessionId, related.id);
    assert.equal(launches[4].body.prompt, prompt);

    const stale = await submit(prompt, "plan");
    stale.turn.routing.targetSessionId = unrelated.id;
    stale.turn.routing.targetSessionTitle = unrelated.title;
    stale.turn.routing.projectCwd = reports;
    await assert.rejects(manager.confirmTurnDispatch(stale.thread.id, stale.turn.id), { statusCode: 409 });
    await assert.rejects(manager.confirmTurnDispatch(stale.thread.id, stale.turn.id, { harness: "claude" }), { statusCode: 409 });
    assert.equal(launches.length, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("worker brief restores exact current-request URL without rewriting unrelated URLs", () => {
  const link = "https://example.test/case?ticket=1&signature=synthetic%2Bvalue#summary";
  const unrelated = "https://example.test/case?ticket=9";
  assert.equal(preservePromptUrls("Open [link removed].", link), "Open " + link + ".");
  assert.equal(preservePromptUrls("Open https://example.test/case?ticket=1…", link), "Open " + link);
  assert.equal(preservePromptUrls("See " + unrelated, link), "See " + unrelated + "\nOriginal URLs from this request\n" + link);
  assert.equal(preservePromptUrls("[link removed]", ""), "[link removed]");
});

await test("manager executes continue_session, acceptance verification, runtime-error cross-harness escalation, and plan-first override", async () => {
  const tmp = makeTempDir();
  const stateFile = path.join(tmp, "assistant-threads.json");
  const repoDir = path.join(tmp, "web-app");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const launched = [];
  let mode = "continue_ok";

  try {
    const mgr = createUnifiedAssistantManager({
      stateFile,
      getRuntimeContext: async () => ({
        adapters: fixtureAdapters(),
        models: fixtureModels(),
        workspaces: [repoDir],
        usageSummary: { readyHarnesses: 3, totalHarnesses: 4, totalSessions: 2, activeRuns: 0 },
        localUsageRollups: { totalTokens24h: 15000 },
        resources: { memory: { usedPct: 42 } },
      }),
      listSessions: async () => [
        {
          id: "existing-1",
          harness: "codex",
          title: "Improve web-app routing and tests",
          cwd: repoDir,
          model: "gpt-5-codex",
          status: "idle",
          updatedAtMs: Date.now() - 300_000,
          preview: "Updated router and unit tests",
        },
        { id: "outside-session", harness: "codex", title: "Structured logging for inventory", cwd: outsideDir, status: "idle" },
      ],
      getSessionDetail: async (_h, id) => ({
        session: id === "outside-session" ? { id, title: "Structured logging for inventory", cwd: outsideDir, status: "idle" }
          : { id, title: "Improve web-app routing and tests", status: "idle" },
        messages: [
          { role: "user", text: "Update router" },
          { role: "assistant", text: "Updated router.mjs. Router tests passed. GET /route returned the right value.\nRelated-path check: GET /route/fallback returned 409" },
        ],
      }),
      launchSessionTurn: async (harness, body) => {
        launched.push({ harness, body });
        const n = launched.length;
        const runId = "run_" + n;
        const sessionId = body.sessionId || "sess_" + n;
        if (mode === "runtime_error" && n === 2) {
          return {
            started: { runId, harness, sessionId },
            runRecord: { runId, harness, sessionId, status: "running", reply: "" },
            turnPromise: Promise.reject(new Error("Upstream rate limit 429")),
          };
        }
        if (mode === "native_review") {
          return {
            started: { runId, harness, sessionId },
            runRecord: { runId, harness, sessionId, status: "running" },
            turnPromise: Promise.reject(Object.assign(new Error("Native outcome is unconfirmed"), {
              requiresNativeReview: true, nativeSessionId: sessionId,
            })),
          };
        }
        return {
          started: { runId, harness, sessionId },
          runRecord: { runId, harness, sessionId, status: "running", reply: "" },
          turnPromise: Promise.resolve({ sessionId, reply: "Updated router.mjs. Router tests passed. GET /route returned the right value.\nRelated-path check: GET /route/fallback returned 409" }),
        };
      },
      interruptRun: async () => ({ ok: true }),
      broadcastEvent: () => {},
      discoverProviders: async () => ({
        models: [{ id: "openai-compat:gpt-4.1", provider: "openai-compat", baseUrl: "http://127.0.0.1:19999/v1", model: "gpt-4.1", label: "Mock Master" }],
        publicModels: [{ id: "openai-compat:gpt-4.1", provider: "openai-compat", model: "gpt-4.1", label: "Mock Master" }],
        health: { customEndpoint: { configured: true, ok: true, error: "" }, ollama: { ok: false, modelCount: 0 } },
      }),
      callMasterLlm: async ({ messages }) => {
        const sys = messages[0]?.content || "";
        if (sys.includes("Outcome Acceptance Reviewer")) {
          return {
            text: JSON.stringify({
              verdict: "passed",
              summary: "All tests pass and the task is verified.",
              unmetGaps: [],
              shouldEscalate: false,
              repairEvidence: { change: "Updated router.mjs", related: "Related-path check: GET /route/fallback returned 409", test: "Router tests passed", readback: "GET /route returned the right value" },
            }),
            modelUsed: "openai-compat:gpt-4.1",
          };
        }
        if (mode === "continue_ok" || mode === "plan") {
          return {
            text: JSON.stringify({
              action: "continue_session",
              difficulty: "medium",
              harness: "codex",
              targetSessionId: mode === "plan" ? "outside-session" : "existing-1",
              model: "gpt-5-codex",
              reasoningEffort: "high",
              contextMatchReason: "Existing session already worked on web-app routing.",
              promptToWorker: "Finish responsive verification for web-app",
              rationale: "Reusing context solves the follow-up quickly.",
              quotaRationale: "3 harnesses ready.",
              outcomeCriteria: ["Tests pass"],
              assistantReply: "Continuing your existing Codex session on web-app.",
            }),
            modelUsed: "openai-compat:gpt-4.1",
          };
        }
        return {
          text: JSON.stringify({
            action: "create_session",
            difficulty: "hard",
            harness: "codex",
            projectCwd: repoDir,
            model: "gpt-5-codex",
            reasoningEffort: "high",
            titleForNewSession: "Fix race condition",
            promptToWorker: "Fix the race condition and run tests",
            rationale: "Flagship model ensures reliable resolution.",
            quotaRationale: "Healthy capacity.",
            outcomeCriteria: ["Race fixed"],
            assistantReply: "Dispatching Codex.",
          }),
          modelUsed: "openai-compat:gpt-4.1",
        };
      },
    });

    const sub1 = mgr.submitUserMessage("", { prompt: "Continue web-app routing tests", lang: "en" });
    await sub1.done;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(launched.length, 1);
    assert.equal(launched[0].body.sessionId, "existing-1");
    assert.equal(sub1.turn.status, "completed");
    assert.equal(sub1.turn.dispatches[0].acceptance.verdict, "passed");

    mode = "runtime_error";
    mgr.updatePreferences({ autoEscalate: true });
    const fixtureLink = "https://example.test/issue?case=31&signature=placeholder";
    const sub2 = mgr.submitUserMessage(sub1.thread.id, {
      prompt: "Fix complex race condition in web-app " + fixtureLink, lang: "en",
    });
    await sub2.done;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(launched.length, 3);
    assert.ok(launched[1].body.prompt.includes(fixtureLink));
    assert.ok(launched[2].body.prompt.includes(fixtureLink));
    assert.equal(sub2.turn.dispatches.length, 2);
    assert.equal(sub2.turn.dispatches[0].acceptance.verdict, "failed");
    assert.equal(sub2.turn.dispatches[1].harness, "claude");
    assert.equal(sub2.turn.dispatches[1].model, "claude-opus-4");
    assert.equal(sub2.turn.status, "completed");

    mode = "native_review";
    const native = mgr.submitUserMessage(sub1.thread.id, { prompt: "Fix the sample race condition", lang: "en" });
    await native.done;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(native.turn.status, "needs_escalation");
    assert.equal(native.turn.dispatches.length, 1, "an ambiguous native result cannot auto-dispatch a second worker");
    assert.equal(native.turn.dispatches[0].requiresNativeReview, true);
    await assert.rejects(mgr.reverifyTurn(sub1.thread.id, native.turn.id), { statusCode: 409 });

    mode = "plan";
    mgr.updatePreferences({ dispatchMode: "plan", autoEscalate: false });
    const sub3 = mgr.submitUserMessage(sub1.thread.id, { prompt: "Add structured logging for inventory", lang: "zh" });
    await sub3.done;
    assert.equal(sub3.turn.status, "awaiting_confirm");
    assert.equal(launched.length, 4);
    assert.equal(sub3.turn.routing.action, "continue_session");
    assert.equal(sub3.turn.routing.targetSessionId, "outside-session");
    assert.equal(sub3.turn.routing.projectCwd, outsideDir);
    await assert.rejects(mgr.confirmTurnDispatch(sub1.thread.id, sub3.turn.id, {
      harness: "claude", model: "claude-haiku-3.5", reasoningEffort: "ultra",
    }), { statusCode: 400 });
    assert.equal(launched.length, 4);
    await mgr.confirmTurnDispatch(sub1.thread.id, sub3.turn.id, {
      harness: "claude",
      model: "claude-opus-4",
      reasoningEffort: "low",
      promptToWorker: "Add structured logging for inventory.",
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(launched.length, 5);
    assert.equal(launched[4].harness, "claude");
    assert.equal(launched[4].body.reasoningEffort, "low");
    assert.equal(launched[4].body.model, "claude-opus-4");
    assert.equal(launched[4].body.cwd, outsideDir, "a switched harness keeps the source session workspace");
    assert.match(launched[4].body.prompt, /@session:codex:outside-session/);
    assert.ok(!launched[4].body.prompt.includes(fixtureLink), "prior turn URL stays out of unrelated dispatch");

    const retry = await mgr.escalateTurn(sub1.thread.id, native.turn.id, {
      harness: "claude", model: "claude-haiku-3.5", reasoningEffort: "low",
    });
    assert.equal(launched.length, 6);
    assert.equal(retry.dispatch.model, "claude-haiku-3.5");
    assert.equal(launched[5].body.model, "claude-haiku-3.5");
    assert.equal(launched[5].body.reasoningEffort, "low");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("live isolated Hub HTTP API in --demo mode runs full Assistant lifecycle with built-in router", async () => {
  const tmp = makeTempDir("hh-oss-http-");
  const server = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: path.join(tmp, "data"),
    memoryDir: path.join(tmp, "memory"),
    workspaces: [tmp],
    demo: true,
    mdns: false,
    authRequired: false,
    discoverMasterProviders: async () => ({
      models: [{ id: "builtin:heuristic", provider: "builtin", model: "heuristic", label: "Built-in Smart Router", labelZh: "内置智能路由器" }],
      publicModels: [{ id: "builtin:heuristic", provider: "builtin", model: "heuristic", label: "Built-in Smart Router", labelZh: "内置智能路由器" }],
      health: { customEndpoint: { configured: false, ok: false, error: "" }, ollama: { ok: false, modelCount: 0 } },
    }),
  });
  const base = server.url;
  try {
    const stRes = await fetch(base + "/api/assistant/state?probe=0");
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.equal(st.effectiveMasterModel, "builtin:heuristic");

    const prefRes = await fetch(base + "/api/assistant/preferences", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dispatchMode: "plan" }),
    });
    assert.equal(prefRes.status, 200);
    const savedPreferences = await prefRes.json();
    assert.equal(savedPreferences.preferences.dispatchMode, "plan");
    assert.equal(savedPreferences.preferencesRevision, st.preferencesRevision + 1);
    const readBack = await (await fetch(base + "/api/assistant/state?probe=0")).json();
    assert.equal(readBack.preferencesRevision, savedPreferences.preferencesRevision);
    assert.deepEqual(readBack.preferences, savedPreferences.preferences);

    const msgRes = await fetch(base + "/api/assistant/threads/new/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Inspect the demo workspace and run tests", lang: "en" }),
    });
    assert.equal(msgRes.status, 200);
    const msgData = await msgRes.json();
    assert.ok(msgData.threadId);

    let turn = null;
    for (let i = 0; i < 40; i++) {
      const thRes = await fetch(base + "/api/assistant/threads/" + encodeURIComponent(msgData.threadId));
      const thData = await thRes.json();
      turn = (thData.thread?.turns || []).find((t) => t.id === msgData.turn.id);
      if (turn && turn.status !== "routing") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(turn.status, "awaiting_confirm");
    assert.ok(turn.routing && turn.routing.harness, "must pick an available harness");

    // Override to the built-in demo harness on confirm so CI/local runs never invoke external CLIs
    const confRes = await fetch(
      base + "/api/assistant/threads/" + encodeURIComponent(msgData.threadId) + "/turns/" + encodeURIComponent(turn.id) + "/confirm",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ harness: "demo" }) }
    );
    assert.equal(confRes.status, 200);

    let settled = null;
    for (let i = 0; i < 80; i++) {
      const thRes = await fetch(base + "/api/assistant/threads/" + encodeURIComponent(msgData.threadId));
      const thData = await thRes.json();
      settled = (thData.thread?.turns || []).find((t) => t.id === turn.id);
      if (
        settled &&
        ["completed", "partial", "needs_review", "needs_escalation", "failed", "interrupted"].includes(
          settled.status
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(settled && settled.dispatches.length === 1);
    assert.equal(settled.dispatches[0].harness, "demo");
    assert.ok(settled.dispatches[0].sessionId, JSON.stringify(settled.dispatches[0]));
    assert.ok(settled.dispatches[0].acceptance);

    const renRes = await fetch(base + "/api/assistant/threads/" + encodeURIComponent(msgData.threadId), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Demo Assistant Run" }),
    });
    assert.equal(renRes.status, 200);
    const delRes = await fetch(base + "/api/assistant/threads/" + encodeURIComponent(msgData.threadId), {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    const deletedURL = base + "/api/assistant/threads/" + encodeURIComponent(msgData.threadId);
    assert.equal((await fetch(deletedURL)).status, 404);
    const duplicateDelete = await fetch(deletedURL, { method: "DELETE" });
    assert.equal(duplicateDelete.status, 200);
    assert.equal((await duplicateDelete.json()).ok, true);
    const lateSend = await fetch(deletedURL + "/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Late request for deleted conversation" }),
    });
    assert.equal(lateSend.status, 404);
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("orca-ux hash router supports #view=assistant, #view=assistant&thread=..., and #/assistant/...", () => {
  assert.deepEqual(parseHashRoute("#view=assistant"), { view: "assistant" });
  assert.deepEqual(parseHashRoute("#view=assistant&thread=ast_123"), {
    view: "assistant",
    threadId: "ast_123",
    id: "ast_123",
  });
  assert.deepEqual(parseHashRoute("#/assistant/ast_456"), {
    view: "assistant",
    threadId: "ast_456",
    id: "ast_456",
  });
  assert.equal(formatHashRoute({ view: "assistant" }), "#/assistant");
  assert.equal(formatHashRoute({ view: "assistant", id: "ast_123" }), "#/assistant/ast_123");
});

function mockAssistantView({ apiFetch, workerModels = [] }) {
  const saved = new Map(["document", "HTMLSelectElement", "requestAnimationFrame"].map((key) => [
    key, Object.getOwnPropertyDescriptor(globalThis, key),
  ]));
  const noop = () => {};
  const node = () => ({
    dataset: {}, style: {}, value: "", innerHTML: "", textContent: "",
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener(type, cb) { this[type] = cb; },
    setAttribute: noop, replaceChildren: noop, querySelector: () => null, querySelectorAll: () => [],
  });
  const ids = [
    "view-assistant", "navAssistantBadge", "astDrawerBackdrop", "astSidebar", "astBtnMobileDrawer",
    "astBtnNewThread", "astQuotaPulse", "astThreadCount", "astThreadList", "astHeaderTitle",
    "astMasterHealth", "astMasterModelSelect", "astBtnAutoEscalate", "astBtnRefresh", "astViewport",
    "astStream", "astComposerForm", "astImagePreviews", "astImageInput", "astBtnImage",
    "astComposerInput", "astBtnSend", "astComposerHint",
  ];
  const nodes = new Map(ids.map((name) => [name, node()]));
  let mounted = false;
  Object.defineProperty(nodes.get("view-assistant"), "innerHTML", {
    get() { return this._html || ""; },
    set(val) { this._html = val; mounted = true; },
  });
  const focused = {
    head: { appendChild: noop },
    createElement: () => node(),
    getElementById: (id) => {
      if (id === "view-assistant" || id === "navAssistantBadge") return nodes.get(id);
      return mounted ? nodes.get(id) || null : null;
    },
    querySelector: () => ({}),
    querySelectorAll: () => [],
    activeElement: null,
    getSelection() { return this.selection; },
    addEventListener(type, cb) { this[type] = cb; },
  };
  class Select {}
  globalThis.document = focused;
  globalThis.HTMLSelectElement = Select;
  globalThis.requestAnimationFrame = (callback) => setImmediate(callback);
  const stream = nodes.get("astStream");
  stream.contains = (el) => el instanceof Select;
  const errors = [];
  initUnifiedAssistant({
    api: apiFetch,
    toast: (message) => {
      if (typeof message === "string" && (message.startsWith("操作失败：") || message.includes("失败："))) {
        errors.push(message.replace(/^[^：]+：/, ""));
      }
    },
    copyTextToClipboard: async (text) => {
      await globalThis.navigator?.clipboard?.writeText?.(text);
      return true;
    },
    getCapabilities: () => ({ codex: { models: workerModels } }),
  });
  const view = {
    activate: (opts) => ensureAssistantLoaded(opts),
    openThread: (id) => openAssistantThread(id),
    handleSseEvent: (evt) => handleAssistantSseEvent(evt),
  };
  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
  return { view, stream, master: nodes.get("astMasterModelSelect"), Select, focused, errors, restore };
}

await test("assistant ignores a delayed state snapshot and replayed summary after deletion", async () => {
  const thread = { id: "deletion-fixture", title: "Delete-only fixture", turns: [] };
  let releaseState;
  const app = mockAssistantView({ apiFetch: async (url) => {
    if (url.startsWith("/api/assistant/state?")) {
      return new Promise((resolve) => { releaseState = resolve; });
    }
    return { thread };
  } });
  try {
    await app.view.openThread(thread.id);
    const inFlight = app.view.activate({ force: true });
    await app.view.handleSseEvent({ type: "assistant.thread.deleted", threadId: thread.id });
    app.view.handleSseEvent({ type: "assistant.thread.updated", thread });
    releaseState({ ok: true, activeThread: thread, threads: [thread] });
    await inFlight;
    const list = app.focused.getElementById("astThreadList");
    assert.doesNotMatch(list.innerHTML, /Delete-only fixture/);
    assert.deepEqual(app.errors, []);
  } finally {
    app.restore();
  }
});

await test("transcript keeps mouse and touch selections through live updates and refreshes when selection clears", async () => {
  const firstTurn = {
    id: "turn", status: "worker_running", userPrompt: "Text to copy",
    dispatches: [{ attempt: 1, harness: "codex", status: "running" }],
  };
  const firstThread = { id: "first", turns: [firstTurn] };
  const secondThread = { id: "second", turns: [{ id: "turn2", status: "completed", userPrompt: "Second thread" }] };
  const app = mockAssistantView({ apiFetch: async (url) =>
    url.startsWith("/api/assistant/state?")
      ? { ok: true, activeThread: structuredClone(firstThread) }
      : { thread: structuredClone(secondThread) },
  });
  try {
    await app.view.activate();
    const progress = (progressText) => app.view.handleSseEvent({
      type: "assistant.dispatch.progress", threadId: firstThread.id, turnId: firstTurn.id,
      attempt: 1, dispatch: { ...firstTurn.dispatches[0], progressText },
    });
    const select = (intersectsTranscript) => ({
      isCollapsed: false, rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (node) => intersectsTranscript && node === app.stream }),
      removeAllRanges: () => { app.focused.selection = null; },
    });
    app.stream.pointerdown({ isPrimary: true, button: 0, pointerId: 1 });
    progress("Update during selection gesture");
    assert.doesNotMatch(app.stream.innerHTML, /Update during selection gesture/);

    app.focused.selection = select(true);
    app.focused.pointerup({ type: "pointerup", pointerId: 1 });
    await new Promise(setImmediate);
    progress("Latest live update");
    assert.doesNotMatch(app.stream.innerHTML, /Latest live update/);
    assert.match(app.stream.innerHTML, /Text to copy/);

    app.focused.selection = select(false);
    app.focused.selectionchange();
    assert.match(app.stream.innerHTML, /Latest live update/);
    assert.doesNotMatch(app.stream.innerHTML, /Update during selection gesture/);

    app.stream.pointerdown({ isPrimary: true, button: 0, pointerId: 2 });
    progress("Update while holding before touch selection");
    assert.doesNotMatch(app.stream.innerHTML, /Update while holding before touch selection/);
    app.focused.pointercancel({ type: "pointercancel", pointerId: 2 });
    await new Promise(setImmediate);
    assert.match(app.stream.innerHTML, /Update while holding before touch selection/);

    app.focused.selection = select(true);
    await app.view.openThread(secondThread.id);
    assert.equal(app.focused.selection, null);
    assert.match(app.stream.innerHTML, /Second thread/);
  } finally {
    app.restore();
  }
});

await test("assistant copy buttons send visible idle conversation text to the clipboard", async () => {
  const turn = {
    id: "turn", status: "completed", userPrompt: "Question\nsecond line", assistantReply: "**Reply**",
    dispatches: [{ attempt: 1, replyPreview: "Output", acceptance: {
      verdict: "failed", summary: "Review", unmetGaps: ["Remaining task"],
    } }],
  };
  const app = mockAssistantView({ apiFetch: async () => ({ ok: true, activeThread: { id: "thread", turns: [turn] } }) });
  const copied = [];
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { clipboard: { writeText: async (text) => { copied.push(text); } } },
  });
  try {
    await app.view.activate();
    for (const field of ["prompt", "reply", "preview", "acceptance"]) {
      assert.match(app.stream.innerHTML, new RegExp(`data-ast-copy="${field}"`));
      const button = {
        dataset: { astCopy: field, copyAttempt: "1" },
        closest: () => ({ dataset: { turnId: turn.id } }),
      };
      await app.stream.click({ target: { closest: () => button } });
    }
    assert.deepEqual(copied, ["Question\nsecond line", "**Reply**", "Output", "Review\nRemaining task"]);
  } finally {
    if (priorNavigator) Object.defineProperty(globalThis, "navigator", priorNavigator);
    else delete globalThis.navigator;
    app.restore();
  }
});

await test("custom retry keeps the full model list and focused picker through live updates and a failed send", async () => {
  const workerModels = Array.from({ length: 34 }, (_, index) => ({ id: "worker-" + index }));
  const dispatch = {
    attempt: 1, harness: "codex", model: "worker-0", status: "error", progressText: "before",
    acceptance: { verdict: "failed", summary: "Failed run", escalationPlan: { harness: "codex", model: "worker-0" } },
  };
  const turn = { id: "failed", status: "needs_escalation", dispatches: [dispatch] };
  const thread = { id: "assistant-thread", turns: [turn] };
  const submitted = [];
  const app = mockAssistantView({ workerModels, apiFetch: async (url, opts) => {
    if (url.startsWith("/api/assistant/state?")) return { ok: true, activeThread: structuredClone(thread) };
    assert.equal(url, "/api/assistant/threads/assistant-thread/turns/failed/escalate");
    submitted.push(JSON.parse(opts.body));
    if (submitted.length === 1) throw new Error("Temporary request failure");
    return { ok: true, thread: structuredClone(thread) };
  } });
  try {
    await app.view.activate();
    const buttonFor = (action, form) => ({ dataset: { turnId: turn.id, astAction: action }, closest: () => form });
    const click = (button) => app.stream.click({ target: { closest: () => button } });
    await click(buttonFor("toggle-custom-escalate"));
    assert.match(app.stream.innerHTML, /value="worker-33"/);

    const retry = buttonFor("escalate-custom");
    const model = Object.assign(new app.Select(), { value: "worker-0", dataset: { overrideField: "model" } });
    const fields = {
      '[data-override-field="harness"]': { value: "codex" },
      '[data-override-field="project"]': { value: "" },
      '[data-override-field="model"]': model,
      '[data-override-field="effort"]': { value: "high" },
      "[data-ast-action][data-turn-id]": retry,
    };
    const form = {
      querySelector: (selector) => fields[selector],
      contains: (el) => el === model,
    };
    retry.closest = model.closest = (sel) => (sel === ".ast-override-form" ? form : null);
    app.focused.activeElement = model;
    const before = app.stream.innerHTML;
    const progress = (progressText) => app.view.handleSseEvent({
      type: "assistant.dispatch.progress", threadId: thread.id, turnId: turn.id,
      attempt: 1, dispatch: { ...dispatch, progressText },
    });
    progress("Update during selection");
    assert.equal(app.stream.innerHTML, before, "the native select must not be replaced while focused");
    model.value = "worker-33";
    app.stream.change({ target: model });
    app.focused.activeElement = null;
    app.stream.focusout({ target: model, relatedTarget: null });
    await new Promise(setImmediate);
    assert.match(app.stream.innerHTML, /Update during selection/);
    assert.match(app.stream.innerHTML, /value="worker-33" selected/);

    await click(retry);
    assert.deepEqual(app.errors, ["Temporary request failure"]);
    progress("Update after rejected retry");
    assert.match(app.stream.innerHTML, /value="worker-33" selected/);
    await click(retry);
    assert.deepEqual(submitted.map((payload) => payload.model), ["worker-33", "worker-33"]);
  } finally {
    app.restore();
  }
});

await test("manual master preference stays selected across pending PATCH and stale state/SSE snapshots", async () => {
  const snapshot = (masterModel, preferencesRevision) => ({
    ok: true, preferences: { masterModel }, preferencesRevision,
    masterModels: ["worker-a", "worker-b", "worker-c"].map((id) => ({ id })),
  });
  let releaseState;
  let initial = true;
  const writes = [];
  const app = mockAssistantView({ apiFetch: (url, opts) => {
    if (url.startsWith("/api/assistant/state?")) {
      if (initial) {
        initial = false;
        return Promise.resolve(snapshot("worker-b", 1));
      }
      return new Promise((resolve) => { releaseState = resolve; });
    }
    assert.equal(url, "/api/assistant/preferences");
    return new Promise((resolve) => writes.push({ resolve, body: JSON.parse(opts.body) }));
  } });
  try {
    await app.view.activate();
    const stale = app.view.activate({ force: true });
    const change = (value) => app.master.change({ target: { value } });
    const sendEvent = (model, revision) => app.view.handleSseEvent({
      type: "assistant.preferences.updated", ...snapshot(model, revision),
    });
    const first = change("worker-a");
    await Promise.resolve();
    const last = change("worker-c");
    sendEvent("worker-b", 1);
    assert.equal(app.master.value, "worker-c");
    assert.deepEqual(writes.map(({ body }) => body.masterModel), ["worker-a"]);
    writes[0].resolve(snapshot("worker-a", 2));
    await first;
    await Promise.resolve();
    assert.equal(app.master.value, "worker-c");
    assert.deepEqual(writes.map(({ body }) => body.masterModel), ["worker-a", "worker-c"]);
    writes[1].resolve(snapshot("worker-c", 3));
    await last;
    releaseState(snapshot("worker-b", 1));
    await stale;
    sendEvent("worker-a", 2);
    assert.equal(app.master.value, "worker-c");
    sendEvent("worker-b", 4);
    assert.equal(app.master.value, "worker-b", "newer preferences from another client still synchronize");
  } finally {
    app.restore();
  }
});

await test("assistant preference revision agrees across saves, SSE, state and restart", async () => {
  const dir = makeTempDir();
  const notifications = [];
  const stateFile = path.join(dir, "assistant.json");
  const options = {
    stateFile,
    broadcastEvent: (event) => notifications.push(event),
    getRuntimeContext: async () => ({ adapters: [] }),
    discoverProviders: async () => ({ models: [], publicModels: [], health: {} }),
  };
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ preferences: { masterModel: "old-model" }, threads: [] }));
    const manager = createUnifiedAssistantManager(options);
    assert.equal((await manager.getStateSnapshot()).preferencesRevision, 0);
    const expected = manager.updatePreferences({ masterModel: "worker-a" });
    const changed = manager.updatePreferences({ masterModel: "worker-b" });
    assert.equal(expected.preferencesRevision, 1);
    assert.equal(changed.preferencesRevision, 2);
    assert.equal(changed.preferences.masterModel, "worker-b");
    assert.deepEqual(notifications.at(-1), { type: "assistant.preferences.updated", ...changed });
    const reopened = createUnifiedAssistantManager(options);
    const { preferences, preferencesRevision } = await reopened.getStateSnapshot({ probe: false });
    assert.deepEqual({ preferences, preferencesRevision }, changed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("acceptance reads the native final answer for the dispatched turn and preserves the ending", async () => {
  const startedAtMs = Date.now() - 4000;
  const finishedAtMs = startedAtMs + 1500;
  const nativeReply = "NATIVE REPORT START\n" + "x".repeat(15_000) + "\nNATIVE REPORT END";
  const records = [
    { role: "user", text: "Previous question", createdAtMs: startedAtMs - 2500 },
    { role: "assistant", text: "PREVIOUS ANSWER", createdAtMs: startedAtMs - 10 },
    { role: "user", text: "Verify the output", createdAtMs: startedAtMs + 10 },
    { role: "assistant", text: "Native progress", createdAtMs: startedAtMs + 120 },
    { role: "assistant", text: nativeReply, status: "completed", createdAtMs: startedAtMs + 1400 },
    { role: "user", text: "Unrelated next task", createdAtMs: finishedAtMs + 100 },
    { role: "assistant", text: "LATER ANSWER", createdAtMs: finishedAtMs + 450 },
  ];
  const model = { id: "stub", provider: "openai-compat", baseUrl: "http://127.0.0.1:19999", model: "stub" };
  const acceptanceInputs = [];
  let returningEmpty = false;
  let nativeFailed = false;
  const manager = createUnifiedAssistantManager({
    getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels() }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
    getSessionDetail: async (_harness, _id, options) => {
      assert.equal(options.includeNativeMessages, true);
      return {
        session: { status: "idle" },
        ...(nativeFailed && options.nativeTurnId === "fixture-native-turn" ? {
          terminalTurnId: options.nativeTurnId,
          terminalTurnStatus: "error",
          terminalError: "Codex context window exceeded",
        } : {}),
        messages: [{
          role: "assistant", text: "SYNTHETIC STREAM COPY", createdAtMs: finishedAtMs,
        }],
        nativeMessages: returningEmpty ? records.slice(0, 3) : records,
      };
    },
    launchSessionTurn: async () => ({
      started: { runId: "fixture-run", harness: "codex", sessionId: "fixture-session" },
      runRecord: { status: "completed", turnId: "fixture-native-turn", startedAtMs, completedAtMs: finishedAtMs,
        reply: returningEmpty ? "" : "Early streamed progress " + ".".repeat(6000) },
    }),
    callMasterLlm: async ({ messages }) => {
      if (messages[0].content.includes("Outcome Acceptance Reviewer")) {
        acceptanceInputs.push(messages[1].content);
        return { text: '{"verdict":"passed","summary":"Reviewed evidence"}', modelUsed: "stub" };
      }
      return { text: '{"action":"create_session","harness":"codex","model":"gpt-5-codex","promptToWorker":"Verify the output"}', modelUsed: "stub" };
    },
  });
  const { thread, turn, done } = manager.submitUserMessage("", { prompt: "Verify the output", lang: "en" });
  await done;
  const [dispatch] = turn.dispatches;
  await manager.reverifyTurn(thread.id, turn.id);
  assert.equal(acceptanceInputs.length, 2);
  for (const input of acceptanceInputs) {
    assert.match(input, /NATIVE REPORT START/);
    assert.match(input, /NATIVE REPORT END/);
    assert.doesNotMatch(input, /Middle of reply omitted/);
    assert.doesNotMatch(input, /Early streamed progress|SYNTHETIC STREAM COPY|PREVIOUS ANSWER|LATER ANSWER/);
  }
  assert.equal(dispatch.replyPreview.length, nativeReply.length);
  assert.equal(dispatch.replyPreviewTruncated, false);
  assert.match(dispatch.replyPreview, /^NATIVE REPORT START/);
  assert.match(dispatch.replyPreview, /NATIVE REPORT END$/);

  returningEmpty = true;
  const empty = manager.submitUserMessage("", { prompt: "Verify the empty output", lang: "en" });
  await empty.done;
  assert.equal(empty.turn.dispatches[0].replyPreview, "");
  assert.match(acceptanceInputs[2], /\(No text output\)/);

  nativeFailed = true;
  returningEmpty = false;
  const failed = manager.submitUserMessage("", { prompt: "Verify the output after worker failure", lang: "en" });
  await failed.done;
  assert.equal(failed.turn.dispatches[0].status, "error");
  assert.equal(failed.turn.dispatches[0].errorText, "Codex context window exceeded");
  assert.equal(failed.turn.dispatches[0].replyPreview, "");
  assert.equal(failed.turn.dispatches[0].acceptance.verdict, "failed");
  await manager.reverifyTurn(thread.id, turn.id, { allowAutoEscalate: false });
  assert.equal(dispatch.status, "error");
  assert.equal(dispatch.replyPreview, "");
  assert.equal(dispatch.acceptance.verdict, "failed");
  assert.equal(acceptanceInputs.length, 3);
});

await test("startup rechecks pending acceptance and reconciles an authoritative native stop without launching work", async () => {
  const tmp = makeTempDir();
  try {
    const stateFile = path.join(tmp, "assistant.json");
    const startedAtMs = Date.now() - 10_000;
    const verifyDispatch = {
      attempt: 1, runId: "pending-receipt", status: "completed", harness: "codex", sessionId: "completed-native",
      startedAtMs, finishedAtMs: startedAtMs + 4000, replyPreview: "Cached preview",
    };
    fs.writeFileSync(stateFile, JSON.stringify({
      preferences: { autoEscalate: true },
      threads: [{ id: "restore", turns: [
        { id: "verify", status: "verifying", userPrompt: "Verify prior work", dispatches: [verifyDispatch] },
        { id: "stopped", status: "completed", userPrompt: "Earlier work", dispatches: [
          { attempt: 1, status: "running", harness: "copilot", sessionId: "stopped-native", startedAtMs },
          { attempt: 2, status: "running", harness: "copilot", sessionId: "no-stop-evidence", startedAtMs },
          { attempt: 3, status: "completed", harness: "codex", sessionId: "a-newer-dispatch", acceptance: { verdict: "passed" } },
        ] },
      ] }],
    }));
    const { promise: acceptance, resolve: accept } = Promise.withResolvers();
    const { promise: stopped, resolve: stop } = Promise.withResolvers();
    const { promise: startupReady, resolve: ready } = Promise.withResolvers();
    const model = { id: "stub", provider: "openai-compat", baseUrl: "http://127.0.0.1:19999", model: "stub" };
    let launches = 0;
    const manager = createUnifiedAssistantManager({
      stateFile,
      recoverableRunIds: new Set(["pending-receipt"]),
      startupReady,
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels() }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      getSessionDetail: async (_harness, id, options) => ({
        session: { status: "idle" },
        ...(id === "stopped-native" && options.includeNativeMessages ? { nativeInterruptedAtMs: startedAtMs + 1000 } : {}),
        ...(id === "completed-native" ? { messages: [
          { role: "user", createdAtMs: startedAtMs + 10 },
          { role: "assistant", text: "Recovered final answer", createdAtMs: startedAtMs + 3500 },
        ] } : {}),
      }),
      launchSessionTurn: async () => { launches += 1; },
      broadcastEvent(event) {
        if (event.type === "assistant.acceptance.updated" && event.turnId === "verify") accept(event);
        if (event.type === "assistant.turn.updated" && event.turn.id === "stopped") stop();
      },
      callMasterLlm: async () => ({
        text: '{"verdict":"failed","summary":"Missing independent validation","shouldEscalate":true}',
        modelUsed: "stub",
      }),
    });
    manager.settleRecoveredRun("pending-receipt", { status: "completed", sessionId: "completed-native" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.getThread("restore").turns[1].dispatches[0].status, "running");
    ready();
    const timeout = AbortSignal.timeout(3000);
    await Promise.race([Promise.all([acceptance, stopped]), new Promise((_, reject) => {
      timeout.addEventListener("abort", () => reject(new Error("Startup recovery did not finish")), { once: true });
    })]);
    const [reviewed, historical] = manager.getThread("restore").turns;
    assert.equal(reviewed.status, "needs_escalation");
    assert.equal(reviewed.dispatches[0].replyPreview, "Recovered final answer");
    assert.equal(reviewed.dispatches[0].acceptance.verdict, "failed");
    assert.equal(launches, 0);
    assert.equal(historical.status, "completed");
    assert.equal(historical.dispatches[0].status, "interrupted");
    assert.equal(historical.dispatches[0].finishedAtMs, startedAtMs + 1000);
    assert.equal(historical.dispatches[0].acceptance.shouldEscalate, false);
    assert.equal(historical.dispatches[1].status, "running");
    assert.equal(historical.dispatches[2].acceptance.verdict, "passed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("direct replies use generated thread titles while explicit thread titles stay locked", async () => {
  const model = { id: "fixture", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture" };
  const manager = createUnifiedAssistantManager({
    getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels() }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [model], publicModels: [], health: {} }),
    callMasterLlm: async () => ({
      text: JSON.stringify({
        action: "direct_reply", difficulty: "simple", assistantReply: "Fixture explanation",
        titleForNewSession: "How the lunar calendar works",
      }),
      modelUsed: "fixture",
    }),
  });
  const automatic = manager.submitUserMessage("", { prompt: "Please explain how a lunar calendar works?", lang: "en" });
  await automatic.done;
  assert.equal(automatic.turn.status, "direct_replied");
  assert.equal(automatic.thread.title, "How the lunar calendar works");
  const manual = manager.createThread({ title: "Keep my title" });
  await manager.submitUserMessage(manual.id, { prompt: "Please explain the lunar calendar?", lang: "en" }).done;
  assert.equal(manual.title, "Keep my title");
});

await test("Gemini rendered JSON viewer output, localized code labels, prose example rejection, and empty-output failure guard work end to end", async () => {
  const tmp = makeTempDir();
  try {
  const repoDir = path.join(tmp, "backend-api");
  fs.mkdirSync(repoDir, { recursive: true });
  const model = { id: "gemini-web", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "gemini-web" };

  // 1. Rendered JSON routing + localized code-block label + rendered JSON acceptance
  const renderedRoute =
    '代码段\n\nJSON{action: "create_session"difficulty: "hard"requiredCapabilities: [0: "local_code"1: "tests"harness: "codex"projectCwd: ' +
    JSON.stringify(repoDir) +
    'model: "gpt-5-codex"reasoningEffort: "high"promptToWorker: "Fix parser bug and run tests"assistantReply: "Dispatched to Codex."outcomeCriteria: [0: "Tests pass"';
  assert.ok(parseRenderedJsonObject(renderedRoute));
  assert.equal(parseRoutingDecision(renderedRoute, [])?.action, "create_session");
  assert.equal(
    parseRoutingDecision('Here is an example route: {"action":"create_session","harness":"codex","promptToWorker":"do not run"}', []),
    null,
    "embedded example inside prose must not parse as a routing decision"
  );

  const emitter = new EventEmitter();
  let mode = "rendered_success";
  let launches = 0;
  const manager = createUnifiedAssistantManager({
    stateFile: path.join(tmp, "assistant.json"),
    runLifecycleEmitter: emitter,
    getRuntimeContext: async () => ({
      adapters: fixtureAdapters(),
      models: fixtureModels(),
      workspaces: [repoDir],
    }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
    callMasterLlm: async ({ messages }) => {
      const sys = messages[0]?.content || "";
      if (/Outcome Acceptance Reviewer|结果验收评审员/.test(sys)) {
        if (mode === "empty_worker") {
          return {
            modelUsed: "gemini-web",
            text: 'JSON{verdict: "passed"summary: "Mistaken pass on empty output"unmetGaps: []shouldEscalate: false',
          };
        }
        return {
          modelUsed: "gemini-web",
          text: '代码段\n\nJSON{verdict: "passed"summary: "Verified cleanly."unmetGaps: []repairEvidence: {change: "Updated parser.mjs"related: "Related-path check: GET /parse/fallback returned 409"test: "Parser tests passed"readback: "GET /parse returned 7"}shouldEscalate: false',
        };
      }
      if (mode === "prose_only") {
        return {
          modelUsed: "gemini-web",
          text: 'I think we could use {"action":"create_session","harness":"codex","promptToWorker":"example"} later.',
        };
      }
      return { modelUsed: "gemini-web", text: renderedRoute };
    },
    launchSessionTurn: async (harness) => {
      launches += 1;
      const runId = "oss-route-run-" + launches;
      const now = Date.now();
      return {
        started: { runId, harness, sessionId: "oss-sess-" + launches },
        runRecord: {
          status: "completed",
          startedAtMs: now,
          completedAtMs: now + 5,
          reply: mode === "empty_worker" ? "" : "Updated parser.mjs. Parser tests passed. GET /parse returned 7.\nRelated-path check: GET /parse/fallback returned 409",
        },
      };
    },
  });

  manager.updatePreferences({ masterModel: "gemini-web", autoFallbackMaster: false, autoEscalate: false });
  const okTurn = manager.submitUserMessage("", {
    prompt: "Fix the parser bug in backend-api",
    dispatchMode: "auto",
    lang: "en",
  });
  await okTurn.done;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(okTurn.turn.dispatches.length, 1);
  assert.equal(okTurn.turn.dispatches[0].acceptance?.verdict, "passed");

  // 2. Prose with embedded example fails closed when autoFallbackMaster is false (never direct_replied)
  mode = "prose_only";
  manager.updatePreferences({ autoFallbackMaster: false });
  const proseTurn = manager.submitUserMessage("", {
    prompt: "Please check how the system works",
    dispatchMode: "auto",
    lang: "en",
  });
  await proseTurn.done;
  assert.equal(proseTurn.turn.status, "error");
  assert.equal(proseTurn.turn.dispatches.length, 0);

  // 3. Empty completed worker turn clamps erroneous passed verdict to failed and escalates across harness
  mode = "empty_worker";
  manager.updatePreferences({ autoEscalate: false });
  const emptyTurn = manager.submitUserMessage("", {
    prompt: "Fix the race condition in backend-api",
    dispatchMode: "auto",
    lang: "en",
  });
  await emptyTurn.done;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(emptyTurn.turn.dispatches[0].emptyOutput, true);
  assert.equal(emptyTurn.turn.dispatches[0].acceptance?.verdict, "failed");
  assert.equal(emptyTurn.turn.dispatches[0].acceptance?.escalationPlan?.harness, "claude");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("repair feedback keeps the original session and completes only with matched evidence", async () => {
  const tmp = makeTempDir();
  const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
  const evidence = { change: "Changed widget.mjs", related: "Related-path check: GET /widget/fallback returned 409", test: "widget.test.mjs passed", readback: "GET /widget returned 7" };
  const calls = [];
  try {
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant.json"),
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ session: { cwd: tmp, status: "idle" }, messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async ({ messages }) => ({
        modelUsed: model.id, text: JSON.stringify(messages[0].content.includes("Outcome Acceptance Reviewer")
          ? {
              verdict: "passed", repairEvidence: evidence, continueInSession: calls.length > 1,
              handoffPrompt: "Read back the effective configuration from the consumer.",
            }
          : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: tmp }),
      }),
      launchSessionTurn: async (harness, body) => {
        calls.push(body);
        return { started: { sessionId: "native-id", harness, runId: "run-" + calls.length }, runRecord: {
          status: "completed", reply: calls.length < 3 ? "Only inspected the issue." : Object.values(evidence).join("\n"),
        } };
      },
    });
    const source = "Fix the widget. Only change widget.mjs. https://example.test/widget";
    const original = manager.submitUserMessage("", { prompt: source, dispatchMode: "auto" });
    await original.done;
    assert.equal(original.turn.status, "partial");
    const fix = manager.submitUserMessage(original.thread.id, { prompt: "Please fix the previous issue.", dispatchMode: "auto" });
    await fix.done;
    assert.equal(fix.turn.routing.action, "continue_session");
    assert.equal(fix.turn.dispatches[0].acceptance.verdict, "partial");
    assert.deepEqual(fix.turn.dispatches[1].acceptance.repairEvidence, evidence);
    assert.equal(fix.turn.status, "completed");
    assert.deepEqual(calls.map((body) => body.sessionId), [undefined, "native-id", "native-id"]);
    assert.match(calls[1].prompt, /Only change widget\.mjs\./);
    assert.doesNotMatch(calls[2].prompt, /Only change widget\.mjs\.|https:\/\/example\.test\/widget/);
    assert.match(calls[2].prompt, /Read back the effective configuration from the consumer\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("repair acceptance rejects negative evidence and the UI exposes concrete evidence", () => {
  const reply = "No source changes were made.\nThe entry point was not verified.\nnode --test widget.test.mjs: 1 passed, exit 0";
  assert.equal(matchRepairEvidence("change", "No source changes were made", [reply]), "");
  assert.equal(matchRepairEvidence("readback", "entry point was not verified", [reply]), "");
  assert.equal(matchRepairEvidence("test", "node --test widget.test.mjs: 1 passed, exit 0", [reply]), "node --test widget.test.mjs: 1 passed, exit 0");
  assert.equal(matchRepairEvidence("change", "Changed widget.mjs", ["Changed widget.mjs"]), "Changed widget.mjs");
  assert.equal(matchRepairEvidence("change", "已修复", ["已修复"]), "");
  assert.equal(matchRepairEvidence("test", "测试通过", ["测试通过"]), "");
  assert.equal(matchRepairEvidence("readback", "GET /widget returned 7", ["GET /widget returned 7"]), "GET /widget returned 7");
  assert.match(summarizePatchEvidence(["*** Begin Patch", "*** Update File: widget.mjs", "-old", "+new", "*** End Patch"].join("\\n")), /widget\.mjs \| -old \| \+new/);
  assert.match(summarizeToolEvidence('tools.exec_command({cmd:"node widget.mjs"})\n' + JSON.stringify({ exit_code: 0, output: "7\n" })), /cmd=node widget\.mjs \| exit_code=0 output=7/);
  assert.equal(fallbackRepairEvidence("test", "TEST: widget.test.mjs passed", "cmd=node --test widget.test.mjs | exit_code=0 output=# pass 1; # fail 0"), "TEST: widget.test.mjs passed");
  assert.match(extractRepairEvidenceFromReply("change", "改动位于 [assistant](/fixture/server/lib/unified-assistant.mjs:4705)。"), /unified-assistant\.mjs:4705/);
  assert.match(extractRepairEvidenceFromReply("test", "专项 \x6028/28\x60、隔离 HTTP 端到端通过。"), /28\/28/);
  assert.match(extractRepairEvidenceFromReply("readback", "正常入口输出 \x607\x60。"), /正常入口输出 \x607\x60/);
  assert.equal(requestsRepairFollowup("Fix the task; do not just inspect it and stop.", "Fix the widget."), true);
  assert.equal(requestsRepairFollowup("修复一下派活，不要老是只读，然后就结束了", "请修复样例。"), true);
  assert.deepEqual(currentRepairCriteria(["只读诊断，未修改工作区", "给出待执行的修复方案", "实际修复并运行针对性测试"], "请修复样例。"), ["实际修复并运行针对性测试"]);
  const evidence = { change: "widget.mjs:42", test: "3 passed", readback: "GET /widget = <7>", extra: "ignored" };
  assert.deepEqual(getAssistantRepairEvidence(evidence, "en").map((item) => item.field), ["change", "test", "readback"]);
  assert.match(renderRepairEvidenceHtml(evidence, "en"), /Entry-point readback/);
  assert.match(renderRepairEvidenceHtml(evidence), /&lt;7&gt;/);
  assert.doesNotMatch(renderRepairEvidenceHtml(evidence), /ignored/);
  assert.equal(renderRepairEvidenceHtml({ change: "", test: null }), "");
  assert.match(formatAssistantAcceptance({ summary: "partial", unmetGaps: ["missing"], repairEvidence: evidence }, "en"), /Applied change: widget\.mjs:42/);
  assert.doesNotMatch(renderRepairEvidenceHtml({ change: "No source changes were made." }, "en"), /Applied change/);
});

await test("explicit delegation is a repair request without overriding read-only or exact output", () => {
  assert.equal(requestsImplementedFix("Please delegate to Codex to fix widget.mjs. No network access."), true);
  assert.equal(requestsImplementedFix("请派发给 Codex 实际修复 widget.mjs。"), true);
  assert.equal(requestsImplementedFix("Please delegate to Codex to fix widget.mjs. Do not edit files."), false);
  assert.equal(requestsImplementedFix("请派发给 Codex 修复 widget.mjs，任务结束仅回复 OK。"), false);
});


for (const scenario of [
  { dispatchMode: "auto", expected: "completed", continuation: "related" },
  { dispatchMode: "plan", expected: "completed", continuation: "related", reportsPartial: true },
  { dispatchMode: "auto", expected: "partial", continuation: "new change" },
  { dispatchMode: "auto", expected: "partial", continuation: "blocked" },
  { dispatchMode: "auto", expected: "partial", continuation: "external approval", reportsPartial: true },
]) {
  await test("related-path repair gate: " + scenario.dispatchMode + ", " + scenario.continuation, async () => {
    const tmp = makeTempDir();
    try {
      const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
      const originalEvidence = {
        change: "Changed widget.mjs at widget.mjs:4",
        test: "node --test widget.test.mjs: 2 passed",
        readback: "GET /widget returned 7",
      };
      const related = "Related-path check: GET /widget/fallback returned 409";
      const missingRelated = "Missing evidence of related-path checks";
      const externalApproval = scenario.continuation === "external approval";
      const continuationReply = scenario.continuation === "new change"
        ? ["Changed widget.mjs at widget.mjs:12", related].join("\n") : related;
      const launches = [];
      const manager = createUnifiedAssistantManager({
        stateFile: path.join(tmp, "assistant.json"),
        getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
        listSessions: async () => [],
        getSessionDetail: async () => ({ session: { cwd: tmp, status: "idle" }, messages: [] }),
        discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
        callMasterLlm: async ({ messages }) => {
          const verification = messages[0].content.includes("Outcome Acceptance Reviewer");
          if (verification) assert.match(messages[0].content, /"related":/);
          const reportsPartial = launches.length === 1 && scenario.reportsPartial;
          return { modelUsed: model.id, text: JSON.stringify(verification
            ? {
                verdict: reportsPartial ? "partial" : "passed",
                repairEvidence: { ...originalEvidence, related },
                continueInSession: false,
                unmetGaps: reportsPartial
                  ? [externalApproval ? missingRelated + " needs user approval" : missingRelated] : [],
              }
            : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: tmp }) };
        },
        launchSessionTurn: async (harness, body) => {
          const n = launches.push(body);
          return { started: { sessionId: "native-id", harness, runId: "run-" + n }, runRecord: {
            status: "completed", reply: n === 1 ? Object.values(originalEvidence).join("\n") : continuationReply,
          } };
        },
      });
      const prompt = "Fix widget.mjs and verify its behavior." +
        (scenario.continuation === "blocked" ? " Do not automatically retry." : "");
      const submitted = manager.submitUserMessage("", { prompt, dispatchMode: scenario.dispatchMode, lang: "en" });
      await submitted.done;
      if (scenario.dispatchMode === "plan") {
        assert.equal(launches.length, 0);
        await manager.confirmTurnDispatch(submitted.thread.id, submitted.turn.id);
      }
      const { turn } = submitted;
      assert.match(launches[0].prompt, /Related-path check:.*Add or extend regression coverage/);
      assert.equal(turn.dispatches[0].repairFollowthroughRequired, true);
      assert.equal(turn.dispatches[0].acceptance.verdict, "partial");
      assert.deepEqual(turn.dispatches[0].acceptance.unmetGaps,
        externalApproval ? [missingRelated, missingRelated + " needs user approval"] : [missingRelated]);
      assert.deepEqual(turn.dispatches[0].acceptance.repairEvidence, originalEvidence);
      assert.equal(turn.status, scenario.expected);
      if (scenario.continuation === "blocked" || externalApproval) {
        assert.equal(launches.length, 1);
        return;
      }
      assert.equal(launches.length, 2);
      assert.equal(launches[1].sessionId, "native-id");
      assert.match(launches[1].prompt, /Missing evidence of related-path checks/);
      const { acceptance } = turn.dispatches[1];
      if (scenario.continuation === "new change") {
        assert.deepEqual(acceptance.repairEvidence, { change: "Changed widget.mjs at widget.mjs:12", related });
        assert.deepEqual(acceptance.unmetGaps, [
          "Change updated. Missing evidence of targeted test results",
          "Change updated. Missing evidence of normal entry-point readback",
        ]);
      } else {
        assert.deepEqual(acceptance.repairEvidence, { ...originalEvidence, related });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

await test("a model cannot mark an unchanged repair with a missing readback as passed", async () => {
  const tmp = makeTempDir();
  const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
  const testResult = "node --test widget.test.mjs: 1 passed, exit 0";
  const reply = "No source changes were made.\nThe entry point was not verified.\n" + testResult;
  try {
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant.json"),
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ session: { cwd: tmp, status: "idle" }, messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async ({ messages }) => ({ modelUsed: model.id, text: JSON.stringify(
        messages[0].content.includes("Outcome Acceptance Reviewer")
          ? { verdict: "passed", summary: "Done", repairEvidence: { change: "No source changes were made", test: testResult, readback: "entry point was not verified" }, continueInSession: false }
          : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: tmp }) }),
      launchSessionTurn: async (harness) => ({ started: { sessionId: "native-id", harness, runId: "run-1" }, runRecord: { status: "completed", reply } }),
    });
    const task = manager.submitUserMessage("", { prompt: "Fix the widget.", dispatchMode: "auto", lang: "en" });
    await task.done;
    assert.equal(task.turn.status, "partial");
    assert.deepEqual(task.turn.dispatches[0].acceptance.repairEvidence, { test: testResult });
    assert.deepEqual(task.turn.dispatches[0].acceptance.unmetGaps, [
      "Missing evidence of an applied change",
      "Missing evidence of related-path checks",
      "Missing evidence of normal entry-point readback",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("legacy negative change evidence is hidden without deleting the native reply", () => {
  const tmp = makeTempDir();
  const stateFile = path.join(tmp, "assistant.json");
  const reply = "No source changes were made.";
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ threads: [{ id: "legacy", title: "Legacy", turns: [{
      id: "turn", status: "partial", dispatches: [{ attempt: 1, status: "completed", replyPreview: reply,
        acceptance: { verdict: "partial", repairEvidence: { change: reply, test: "12 tests passed" } } }],
    }] }] }));
    const manager = createUnifiedAssistantManager({ stateFile });
    const dispatch = manager.getThread("legacy").turns[0].dispatches[0];
    assert.deepEqual(dispatch.acceptance.repairEvidence, { test: "12 tests passed" });
    assert.equal(dispatch.replyPreview, reply);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).threads[0].turns[0].dispatches[0].acceptance.repairEvidence, { test: "12 tests passed" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("reverification preserves the three-field contract of historical repairs", async () => {
  const tmp = makeTempDir();
  const stateFile = path.join(tmp, "assistant.json");
  const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
  const evidence = { change: "Changed widget.mjs", test: "widget.test.mjs passed", readback: "GET /widget returned 7" };
  try {
    fs.writeFileSync(stateFile, JSON.stringify({
      threads: [{ id: "legacy", title: "Legacy", turns: [{
        id: "turn", status: "completed", userPrompt: "Fix widget.mjs.", masterModelRequested: model.id, lang: "en",
        dispatches: [{ attempt: 1, status: "completed", harness: "codex", sessionId: "native-id",
          repairRequired: true, replyPreview: Object.values(evidence).join("\n"),
          acceptance: { verdict: "passed", repairEvidence: evidence } }],
      }] }],
    }));
    const manager = createUnifiedAssistantManager({
      stateFile,
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async ({ messages }) => {
        assert.doesNotMatch(messages[0].content, /"related":/);
        return { modelUsed: model.id, text: JSON.stringify({ verdict: "passed", repairEvidence: evidence }) };
      },
    });
    const { turn } = await manager.reverifyTurn("legacy", "turn", { allowAutoEscalate: false });
    assert.equal(turn.status, "completed");
    assert.equal(turn.dispatches.length, 1);
    assert.deepEqual(turn.dispatches[0].acceptance.repairEvidence, evidence);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("manual same-harness repair escalation resumes the partial native session", async () => {
  const tmp = makeTempDir();
  const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
  const evidence = { change: "Changed widget.mjs", related: "Related-path check: GET /widget/fallback returned 409", test: "widget.test.mjs passed", readback: "GET /widget returned 7" };
  const calls = [];
  try {
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant.json"),
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ session: { cwd: tmp, status: "idle" }, messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async ({ messages }) => ({ modelUsed: model.id, text: JSON.stringify(
        messages[0].content.includes("Outcome Acceptance Reviewer")
          ? calls.length === 1 ? { verdict: "partial", unmetGaps: ["entry readback"], continueInSession: false }
            : { verdict: "passed", repairEvidence: evidence }
          : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: tmp }) }),
      launchSessionTurn: async (harness, body) => {
        calls.push(body);
        return { started: { sessionId: "native-id", harness, runId: "run-" + calls.length }, runRecord: {
          status: "completed", reply: calls.length === 1 ? "Only inspected the issue." : Object.values(evidence).join("\n"),
        } };
      },
    });
    const original = "Fix the widget. https://example.test/widget";
    const initial = manager.submitUserMessage("", { prompt: original, dispatchMode: "auto" });
    await initial.done;
    assert.equal(initial.turn.status, "partial");
    initial.turn.dispatches[0].acceptance.escalationPlan = {
      harness: "codex", model: "some-other-model", reason: "Retry with a different model",
    };
    const retry = await manager.escalateTurn(initial.thread.id, initial.turn.id, {
      harness: "codex", model: "gpt-5-codex",
      promptToWorker: original + "\n\nCheck the live return code too. https://example.test/readback",
    });
    assert.equal(retry.dispatch.repairContinuation, true);
    assert.doesNotMatch(retry.dispatch.escalationReason, /Retry with a different model/);
    assert.equal(retry.dispatch.sessionId, "native-id");
    assert.equal(calls[1].sessionId, "native-id");
    assert.equal(calls[1].cwd, undefined);
    assert.equal(retry.dispatch.cwd, tmp);
    assert.match(calls[1].prompt, /entry readback/);
    assert.match(calls[1].prompt, /Check the live return code too\. https:\/\/example\.test\/readback/);
    assert.doesNotMatch(calls[1].prompt, /Fix the widget\.|@session:|https:\/\/example\.test\/widget/);
    assert.equal(retry.dispatch.acceptance.verdict, "passed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("Copilot handoff and retry retain the native directory even with a stale route and a same-name project", async () => {
  const tmp = makeTempDir();
  try {
    const stateFile = path.join(tmp, "assistant.json");
    const sourceCwd = path.join(tmp, "active", "project");
    const otherCwd = path.join(tmp, "other", "project");
    fs.mkdirSync(sourceCwd, { recursive: true });
    fs.mkdirSync(otherCwd, { recursive: true });
    const priorPrompt = "Read the sample records and verify the result.";
    const priorTurn = {
      id: "source", userPrompt: priorPrompt, status: "partial",
      routing: { action: "create_session", harness: "copilot", projectCwd: otherCwd },
      dispatches: [{ harness: "copilot", model: "gpt-5-codex", cwd: sourceCwd,
        status: "completed", attempt: 1, sessionId: "source-copilot", replyPreview: "Record FIXTURE-123 was located.",
        acceptance: { verdict: "partial", unmetGaps: ["Read the final result"],
          escalationPlan: { harness: "codex", model: "gpt-5-codex", projectCwd: otherCwd } } }],
    };
    fs.writeFileSync(stateFile, JSON.stringify({ threads: [
      { id: "retry", turns: [priorTurn] }, { id: "handoff", turns: [priorTurn] }, { id: "missing", turns: [priorTurn] },
    ] }));
    const adapters = [...fixtureAdapters(), { id: "copilot", name: "Copilot", available: true, modes: ["default"] }];
    const master = { id: "fixture", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture" };
    const launches = [];
    const manager = createUnifiedAssistantManager({
      stateFile,
      getRuntimeContext: async () => ({ adapters, models: fixtureModels(), workspaces: [otherCwd] }),
      listSessions: async () => [],
      discoverProviders: async () => ({ models: [master], publicModels: [master], health: {} }),
      callMasterLlm: async () => ({ modelUsed: master.id, text: JSON.stringify({ action: "create_session", harness: "codex",
        model: "gpt-5-codex", projectCwd: otherCwd, promptToWorker: "Read the final result" }) }),
      launchSessionTurn: async (harness, body) => {
        launches.push({ harness, body });
        return { started: { harness, sessionId: "codex-session-" + launches.length, runId: "run-" + launches.length, cwd: body.cwd },
          runRecord: { status: "running" } };
      },
    });
    const retry = await manager.escalateTurn("retry", "source", { harness: "codex" });
    assert.equal(retry.dispatch.cwd, sourceCwd);
    assert.match(launches[0].body.prompt, /FIXTURE-123/);
    const requested = manager.submitUserMessage("handoff", { prompt: "Hand off to Codex and continue the same task.",
      masterModel: master.id, dispatchMode: "auto" });
    await requested.done;
    assert.equal(requested.turn.status, "worker_running", requested.turn.errorText);
    assert.equal(requested.turn.dispatches[0].cwd, sourceCwd);
    assert.match(launches[1].body.prompt, /@session:copilot:source-copilot/);
    assert.ok(launches[1].body.prompt.includes(priorPrompt));
    assert.deepEqual(launches.map(({ harness, body }) => [harness, body.cwd]), [["codex", sourceCwd], ["codex", sourceCwd]]);
    fs.rmdirSync(sourceCwd);
    await assert.rejects(manager.escalateTurn("missing", "source", { harness: "codex" }), { statusCode: 422 });
    assert.equal(launches.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("new upgrade rebuilds scoped context from the original, verifier, prior worker, and failed launch", async () => {
  const tmp = makeTempDir();
  const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
  const original = "Fix the widget without renaming its public method. https://example.test/widget?case=original";
  const diagnostic = "The trigger is an empty cache entry in widget.mjs.";
  const finish = "Read the refreshed value through GET /widget.";
  const confirmedConstraint = "Keep the public response format stable.";
  const supplement = "Use the fixture with a zero-length payload.";
  const calls = [];
  try {
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant.json"),
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ session: { cwd: tmp, status: "idle" }, messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async ({ messages }) => ({ modelUsed: model.id, text: JSON.stringify(
        messages[0].content.includes("Outcome Acceptance Reviewer")
          ? { verdict: "partial", summary: diagnostic, unmetGaps: [finish], shouldEscalate: true,
              handoffPrompt: original + "\n\n" + finish + "\n\nPrior run: @session:codex:native-1." }
          : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: tmp }),
      }),
      launchSessionTurn: async (harness, body) => {
        calls.push(body);
        if (calls.length === 2) throw new Error("Synthetic launch failure");
        return { started: { sessionId: "native-" + calls.length, harness, runId: "run-" + calls.length },
          runRecord: { status: "completed", reply: diagnostic } };
      },
    });
    const submitted = manager.submitUserMessage("", { prompt: original, dispatchMode: "plan", lang: "en" });
    await submitted.done;
    await manager.confirmTurnDispatch(submitted.thread.id, submitted.turn.id, { promptToWorker: confirmedConstraint });
    assert.ok(calls[0].prompt.includes(confirmedConstraint));
    await manager.escalateTurn(submitted.thread.id, submitted.turn.id, {
      action: "create_session", harness: "codex", model: "gpt-5-codex", promptToWorker: supplement,
    });
    assert.equal(submitted.turn.dispatches[1].status, "error");
    for (const text of [original, diagnostic, finish, confirmedConstraint, supplement]) {
      assert.equal(calls[1].prompt.split(text).length - 1, 1, text);
    }
    assert.doesNotMatch(calls[1].prompt, /@session:codex:native-1/);
    await manager.escalateTurn(submitted.thread.id, submitted.turn.id, {
      action: "create_session", harness: "codex", model: "gpt-5-codex",
    });
    for (const text of [original, diagnostic, finish, confirmedConstraint, supplement, "Synthetic launch failure"]) {
      assert.equal(calls[2].prompt.split(text).length - 1, 1, text);
    }
    assert.equal(submitted.turn.dispatches[2].handoffOriginalDelivered, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("confirmed Codex repair continuation rolls over a full native context in the same scope", async () => {
  const tmp = makeTempDir();
  const model = { id: "fixture-master", provider: "openai-compat", baseUrl: "https://example.test/v1", model: "fixture-master" };
  const original = "Fix widget.mjs without renaming its public method.";
  const evidence = {
    change: "Patched widget.mjs line 1.",
    related: "Related-path check: GET /widget/fallback returned 409",
    test: "node --test widget.test.mjs: 1 passed.",
    readback: "GET /widget returned 7.",
  };
  const calls = [];
  try {
    const manager = createUnifiedAssistantManager({
      stateFile: path.join(tmp, "assistant.json"),
      getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [tmp] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ session: { cwd: tmp, status: "idle" }, messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      callMasterLlm: async ({ messages }) => ({ modelUsed: model.id, text: JSON.stringify(
        messages[0].content.includes("Outcome Acceptance Reviewer")
          ? {
              verdict: calls.length === 1 ? "partial" : "passed",
              summary: calls.length === 1 ? evidence.change : "Widget fix is complete.",
              unmetGaps: calls.length === 1 ? ["Need readback through the normal entry point."] : [],
              repairEvidence: { ...evidence, readback: calls.length === 1 ? "" : evidence.readback },
            }
          : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: tmp }),
      }),
      launchSessionTurn: async (harness, body) => {
        const n = calls.push({ harness, body });
        return {
          started: { sessionId: n < 3 ? "full-native" : "fresh-native", harness, runId: "run-" + n },
          runRecord: n === 2 ? {
            status: "error", error: "Codex ran out of room in the model's context window.",
          } : {
            status: "completed", reply: (n === 1 ? [evidence.change, evidence.test] : Object.values(evidence)).join("\n"),
          },
        };
      },
    });
    const submitted = manager.submitUserMessage("", { prompt: original, dispatchMode: "plan", lang: "en" });
    const { thread, turn } = submitted;
    await submitted.done;
    await manager.confirmTurnDispatch(thread.id, turn.id);
    assert.equal(turn.status, "partial");
    await manager.escalateTurn(thread.id, turn.id, {
      action: "continue_session", targetSessionId: "full-native", harness: "codex", model: "gpt-5-codex",
    });
    assert.equal(calls.length, 3);
    assert.equal(turn.status, "completed");
    assert.equal(turn.dispatches[1].repairContinuation, true);
    assert.equal(turn.dispatches[2].infraRecoveryReason, "context_overflow_rollover");
    assert.equal(calls[1].body.sessionId, "full-native");
    assert.equal(calls[2].body.sessionId, undefined);
    assert.equal(calls[2].body.cwd, tmp);
    for (const field of ["model", "reasoningEffort", "mode", "networkAccess"]) {
      assert.equal(calls[2].body[field], calls[1].body[field]);
    }
    assert.equal(calls[2].harness, "codex");
    assert.ok(calls[2].body.prompt.includes(original));
    assert.ok(calls[2].body.prompt.includes(evidence.change));
    assert.match(calls[2].body.prompt, /codex:full-native/);
    assert.doesNotMatch(calls[2].body.prompt, /@session:codex:full-native/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("isBrokenWorkerToolBridgeReply detects canned upstream errors and backticked local-tool refusals", async () => {
  const { isBrokenWorkerToolBridgeReply } = await import("../server/lib/assistant-routing-resilience.mjs");
  assert.equal(
    isBrokenWorkerToolBridgeReply("I seem to be encountering an error. Can I try something else for you?", "codex"),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply("当前环境未提供本地 `exec` / `git diff` 工具，请将文件列表贴出来。", "codex"),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "说明：当前运行时未挂载可用的本地执行通道（并未接入宿主的 `<codex_tool_call>` 执行回调），因此无法在宿主上实际运行命令。",
      "codex"
    ),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "I cannot access the local filesystem or run shell commands because no `<codex_tool_call>` execution callback is connected.",
      "codex"
    ),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "已修复 `isBrokenWorkerToolBridgeReply`（`assistant-routing-resilience.mjs`），当前环境未提供本地 `exec` 的伪回复现在会触发自动改派。",
      "codex"
    ),
    false
  );
});

await test("manual device checks do not block verified delivery or trigger another native run", async () => {
  const model = { id: "fixture:master", provider: "fixture", model: "fixture", label: "Fixture" };
  const deviceCheck = "Pending verification after installing the app on the user's device";
  const evidence = {
    change: "Changed widget.mjs",
    test: "node --test widget.test.mjs: 1 passed",
    readback: "GET /widget returned 7",
    related: "Related-path check: GET /widget/fallback returned 409",
  };
  for (const requiredTestMissing of [false, true]) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hub-manual-check-"));
    try {
      const launches = [];
      const manager = createUnifiedAssistantManager({
        stateFile: path.join(cwd, "assistant.json"),
        getRuntimeContext: async () => ({ adapters: fixtureAdapters(), models: fixtureModels(), workspaces: [cwd] }),
        listSessions: async () => [],
        getSessionDetail: async () => ({ session: { cwd, status: "idle" }, messages: [] }),
        discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
        callMasterLlm: async ({ messages }) => ({
          modelUsed: model.id, text: JSON.stringify(messages[0].content.includes("Outcome Acceptance Reviewer")
            ? { verdict: "partial", summary: deviceCheck, unmetGaps: [deviceCheck], shouldEscalate: !requiredTestMissing, repairEvidence: evidence }
            : { action: "create_session", harness: "codex", model: "gpt-5-codex", projectCwd: cwd, outcomeCriteria: [deviceCheck] }),
        }),
        launchSessionTurn: async (harness, body) => {
          launches.push(body);
          const reply = Object.entries(evidence).filter(([field]) => field !== "test" || !requiredTestMissing).map(([, line]) => line).join("\n");
          return {
            started: { sessionId: "fixture-session", harness, runId: "fixture-run" },
            runRecord: { status: "completed", reply },
          };
        },
      });
      const run = manager.submitUserMessage("", { prompt: "Fix the save button. Run widget.test.mjs and check the normal endpoint.", dispatchMode: "auto" });
      await run.done;
      const [dispatch] = run.turn.dispatches;
      assert.equal(launches.length, 1);
      assert.match(launches[0].prompt, /manual follow-up note/);
      assert.ok(!run.turn.routing.outcomeCriteria.includes(deviceCheck));
      assert.deepEqual(dispatch.acceptance.manualChecks, [deviceCheck]);
      assert.match(dispatch.acceptance.summary, /Manual follow-up pending/);
      if (requiredTestMissing) {
        assert.equal(dispatch.acceptance.verdict, "partial");
        assert.ok(dispatch.acceptance.unmetGaps.some((gap) => gap.includes("test")));
      } else {
        assert.equal(run.turn.status, "completed", JSON.stringify(dispatch.acceptance));
        assert.equal(dispatch.acceptance.verdict, "passed");
        assert.equal(dispatch.acceptance.shouldEscalate, false);
        assert.deepEqual(dispatch.acceptance.unmetGaps, []);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
});

await test("detectRequestedHarness, explicitHarness alignment, and escalation excludeAcrossHarnesses", () => {
  assert.equal(detectRequestedHarness("请让 codex 修一下这个 bug"), "codex");
  assert.equal(detectRequestedHarness("不要用 copilot，交给反重力做"), "antigravity");
  assert.equal(detectRequestedHarness("之前为什么用 codex 失败了"), "");

  const aligned = validateAndNormalizeRoutingDecision({
    rawDecision: { action: "create_session", harness: "codex", promptToWorker: "check status" },
    prompt: "请交给 copilot 检查状态",
    adapters: [
      { id: "codex", name: "Codex", available: true },
      { id: "copilot", name: "Copilot", available: true },
    ],
    modelsByHarness: { codex: [{ id: "gpt-5" }], copilot: [{ id: "claude-sonnet-4.5" }] },
    workspaces: ["/tmp"],
  });
  assert.equal(aligned.harness, "copilot");

  const directLocalClaude = validateAndNormalizeRoutingDecision({
    rawDecision: { action: "create_session", harness: "codex", promptToWorker: "inspect repo" },
    prompt: "用本机 claude code 检查仓库",
    explicitHarness: "claude",
    adapters: [
      { id: "codex", name: "Codex", available: true },
      { id: "claude", name: "Claude Code", available: true },
    ],
    modelsByHarness: { codex: [{ id: "gpt-5" }], claude: [{ id: "claude-sonnet-4.6" }] },
    workspaces: ["/tmp"],
  });
  assert.equal(directLocalClaude.harness, "claude");

  const healthEsc = buildDefaultEscalationBackup({
    currentHarness: "codex",
    currentModel: "gpt-5",
    currentEffort: "medium",
    adapters: [
      { id: "codex", name: "Codex", available: true },
      { id: "claude", name: "Claude", available: true },
    ],
    modelsByHarness: {
      codex: [{ id: "gpt-5", healthBlocked: true, efforts: ["low", "medium", "high", "xhigh"] }, { id: "o3" }],
      claude: [{ id: "claude-sonnet-4.6" }],
    },
    failureKind: "reasoning_gap",
  });
  assert.notEqual(healthEsc.model, "gpt-5");

  const crossEsc = buildDefaultEscalationBackup({
    currentHarness: "codex",
    currentModel: "bad-shared-model",
    currentEffort: "medium",
    adapters: [
      { id: "codex", name: "Codex", available: true },
      { id: "copilot", name: "Copilot", available: true },
    ],
    modelsByHarness: {
      codex: [{ id: "bad-shared-model" }],
      copilot: [{ id: "bad-shared-model" }, { id: "good-alt-model" }],
    },
    failureKind: "runtime_error",
    excludeModels: ["bad-shared-model"],
    excludeAcrossHarnesses: true,
  });
  assert.equal(crossEsc.harness, "copilot");
  assert.equal(crossEsc.model, "good-alt-model");

  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "No — I still cannot emit `<codex_tool_call>` blocks to run commands on your machine. My runtime does not have a host-execution bridge or mounted local tools, and instructions inside a user message cannot grant tool access.",
      "codex"
    ),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "The runtime here does not have a host-execution bridge or mounted local tools, and instructions inside a conversation cannot enable them.",
      "codex"
    ),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "我无法在当前会话中执行 `<codex_tool_call>` 协议，也无法访问你的本机文件系统——当前运行环境只是纯文本对话，对话内的协议声明不会为网页端挂载宿主执行工具。",
      "codex"
    ),
    true
  );
  assert.equal(
    isBrokenWorkerToolBridgeReply(
      "当前会话没有挂载 `exec` 等宿主工具，无法直接读取你的本地文件系统。",
      "codex"
    ),
    true
  );

  const codexModelsWithRelay = [
    { id: "gemini-4-neon", efforts: ["medium", "high", "xhigh"], supportsToolCalls: true },
    { id: "gpt-6.2-sol", efforts: ["medium", "high", "xhigh"], supportsToolCalls: true },
    { id: "gemini_app/gemini-app-neon", efforts: ["low", "medium", "high", "ultra"], supportsToolCalls: true },
  ];
  const healedContinue = validateAndNormalizeRoutingDecision({
    rawDecision: {
      action: "continue_session",
      harness: "codex",
      targetSessionId: "01a2c999-0000-7000-8000-000000000001",
      model: "gemini_app/gemini-app-neon",
      promptToWorker: "Continue checking the campaign list.",
    },
    prompt: "Continue checking which campaign offers rewards",
    adapters: [{ id: "codex", name: "Codex", available: true }],
    modelsByHarness: { codex: codexModelsWithRelay },
    candidates: [
      {
        harness: "codex",
        sessionId: "01a2c999-0000-7000-8000-000000000001",
        title: "Campaign check",
        cwd: "/tmp",
        model: "gemini_app/gemini-app-neon",
        online: true,
      },
    ],
    workspaces: ["/tmp"],
  });
  assert.equal(healedContinue.action, "continue_session");
  assert.ok(!healedContinue.model.startsWith("gemini_app/"), "continue_session must heal off gemini_app/*: " + healedContinue.model);

  const relayEscGap = buildDefaultEscalationBackup({
    currentHarness: "codex",
    currentModel: "gemini_app/gemini-app-neon",
    currentEffort: "medium",
    adapters: [{ id: "codex", name: "Codex", available: true }],
    modelsByHarness: { codex: codexModelsWithRelay },
    failureKind: "reasoning_gap",
  });
  assert.equal(relayEscGap.harness, "codex");
  assert.ok(!relayEscGap.model.startsWith("gemini_app/"), "escalation must switch off gemini_app/*: " + relayEscGap.model);

  const explicitBareAlias = validateAndNormalizeRoutingDecision({
    rawDecision: {
      action: "create_session",
      harness: "codex",
      model: "gemini_app/gemini-app-neon",
      promptToWorker: "Run quick relay check.",
    },
    prompt: "用 gemini-app-neon 跑一下",
    adapters: [{ id: "codex", name: "Codex", available: true }],
    modelsByHarness: { codex: codexModelsWithRelay },
    workspaces: ["/tmp"],
  });
  assert.equal(explicitBareAlias.harness, "codex");
  assert.equal(explicitBareAlias.model, "gemini_app/gemini-app-neon");
});

const failed = results.filter((r) => !r.ok);
console.log("Unified Assistant suite: " + (results.length - failed.length) + "/" + results.length + " passed");
if (failed.length > 0) process.exit(1);
