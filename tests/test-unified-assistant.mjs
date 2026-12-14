#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createHubServer } from "../server/index.mjs";
import {
  classifyModelTier,
  extractJsonObjectFromText,
  rankExistingSessions,
  validateAndNormalizeRoutingDecision,
  createUnifiedAssistantManager,
} from "../server/lib/unified-assistant.mjs";
import { parseHashRoute, formatHashRoute } from "../web/orca-ux.js";
import { preservePromptUrls } from "../server/lib/prompt-urls.mjs";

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
  const tmp = makeTempDir("hh-ws-");
  const repoDir = path.join(tmp, "backend-api");
  fs.mkdirSync(repoDir, { recursive: true });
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
      prompt: "Fix the authentication race condition bug in backend-api and run unit tests",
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
  fs.mkdirSync(repoDir, { recursive: true });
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
      ],
      getSessionDetail: async (_h, id) => ({
        session: { id, title: "Improve web-app routing and tests", status: "idle" },
        messages: [
          { role: "user", text: "Update router" },
          { role: "assistant", text: "Router updated and all unit tests pass." },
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
          turnPromise: Promise.resolve({ sessionId, reply: "Completed cleanly and verified tests." }),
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
            }),
            modelUsed: "openai-compat:gpt-4.1",
          };
        }
        if (mode === "continue_ok") {
          return {
            text: JSON.stringify({
              action: "continue_session",
              difficulty: "medium",
              harness: "codex",
              targetSessionId: "existing-1",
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
    const sub3 = mgr.submitUserMessage(sub1.thread.id, { prompt: "Add structured logging to web-app", lang: "zh" });
    await sub3.done;
    assert.equal(sub3.turn.status, "awaiting_confirm");
    assert.equal(launched.length, 4);
    await mgr.confirmTurnDispatch(sub1.thread.id, sub3.turn.id, {
      harness: "claude",
      model: "claude-opus-4",
      reasoningEffort: "max",
      promptToWorker: "Add structured logging to web-app.",
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(launched.length, 5);
    assert.equal(launched[4].harness, "claude");
    assert.equal(launched[4].body.model, "claude-opus-4");
    assert.ok(!launched[4].body.prompt.includes(fixtureLink), "prior turn URL stays out of unrelated dispatch");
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
      if (settled && (settled.status === "completed" || settled.status === "needs_escalation")) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(settled && settled.dispatches.length === 1);
    assert.equal(settled.dispatches[0].harness, "demo");
    assert.ok(settled.dispatches[0].sessionId);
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
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("orca-ux hash router supports #view=assistant, #view=assistant&thread=..., and #/assistant/...", () => {
  assert.deepEqual(parseHashRoute("#view=assistant"), { view: "assistant", harness: "", sessionId: "" });
  assert.deepEqual(parseHashRoute("#view=assistant&thread=ast_123"), {
    view: "assistant",
    harness: "",
    sessionId: "",
    threadId: "ast_123",
    id: "ast_123",
  });
  assert.deepEqual(parseHashRoute("#/assistant/ast_456"), {
    view: "assistant",
    harness: "",
    sessionId: "",
    threadId: "ast_456",
    id: "ast_456",
  });
  assert.equal(formatHashRoute({ view: "assistant" }), "#view=assistant");
  assert.equal(formatHashRoute({ view: "assistant", id: "ast_123" }), "#view=assistant&thread=ast_123");
});

const failed = results.filter((r) => !r.ok);
console.log("Unified Assistant suite: " + (results.length - failed.length) + "/" + results.length + " passed");
if (failed.length > 0) process.exit(1);

