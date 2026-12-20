import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import {
  formatAssistantAcceptance,
  getAssistantDispatchOutcome,
  getAssistantThreadStatus,
  isActiveDispatch,
} from "../web/assistant-status.js";
import {
  createUnifiedAssistantManager,
  createUnifiedAssistantService,
} from "../server/lib/unified-assistant.mjs";
import {
  initUnifiedAssistant,
  ensureAssistantLoaded,
  renderRepairEvidenceHtml,
} from "../web/assistant-console.js";

import {
  extractRepairEvidenceFromReply, matchRepairEvidence, sanitizeRepairEvidence,
} from "../server/lib/assistant-repair-evidence.mjs";

async function withFixtureDir(t, fn) {
  const dir = path.join(import.meta.dirname, ".assistant-status-fixture-" + randomUUID());
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return fn(dir);
}

test("getAssistantDispatchOutcome classifies passed, partial, interrupted, unverified/fallback, and failed outcomes", () => {
  assert.equal(getAssistantDispatchOutcome(null), "");
  assert.equal(getAssistantDispatchOutcome({ status: "running" }), "");
  assert.equal(getAssistantDispatchOutcome({ status: "error" }), "failed");
  assert.equal(isActiveDispatch({ status: "running" }), true);
  assert.equal(isActiveDispatch({ status: "waiting_input" }), true);
  assert.equal(
    isActiveDispatch({ status: "running", acceptance: { verdict: "passed" } }),
    false
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: { verdict: "passed" },
    }),
    "completed"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: { verdict: "partial", shouldEscalate: false, escalationPlan: null },
    }),
    "partial"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "interrupted",
      acceptance: {
        verdict: "failed",
        shouldEscalate: true,
        escalationPlan: { harness: "codex", model: "gpt-5-codex" },
      },
    }),
    "interrupted"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: { verdict: "unverified", verifierModel: "stub" },
    }),
    "needs_review"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: { verdict: "failed", verifierModel: "fallback" },
    }),
    "needs_review"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: {
        verdict: "failed",
        shouldEscalate: true,
        escalationPlan: { harness: "claude", model: "claude-opus-4" },
      },
    }),
    "needs_escalation"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: {
        verdict: "failed",
        shouldEscalate: false,
        escalationPlan: { harness: "claude", model: "claude-opus-4" },
      },
    }),
    "failed"
  );

  assert.equal(
    getAssistantDispatchOutcome({
      status: "completed",
      acceptance: {
        verdict: "failed",
        shouldEscalate: true,
        escalationPlan: null,
      },
    }),
    "failed"
  );
});

test("getAssistantThreadStatus derives terminal state from latest turn only while preserving active priority", () => {
  const olderEscalation = {
    id: "turn-1",
    status: "needs_escalation",
    dispatches: [
      {
        status: "completed",
        acceptance: {
          verdict: "failed",
          shouldEscalate: true,
          escalationPlan: { harness: "claude", model: "claude-opus-4" },
        },
      },
    ],
  };
  const completedTurn = {
    id: "turn-2",
    status: "completed",
    dispatches: [
      {
        status: "completed",
        acceptance: { verdict: "passed" },
      },
    ],
  };
  const partialTurn = {
    id: "turn-3",
    status: "partial",
    dispatches: [
      {
        status: "completed",
        acceptance: { verdict: "partial", shouldEscalate: false },
      },
    ],
  };

  assert.equal(getAssistantThreadStatus([]), "idle");
  assert.equal(getAssistantThreadStatus([olderEscalation]), "needs_escalation");
  assert.equal(getAssistantThreadStatus([olderEscalation, completedTurn]), "completed");
  assert.equal(getAssistantThreadStatus([olderEscalation, partialTurn]), "partial");

  assert.equal(
    getAssistantThreadStatus([
      completedTurn,
      {
        id: "turn-wait",
        status: "worker_running",
        dispatches: [{ status: "waiting_input" }],
      },
    ]),
    "waiting_input"
  );

  assert.equal(
    getAssistantThreadStatus([
      {
        id: "turn-run",
        status: "worker_running",
        dispatches: [{ status: "running" }],
      },
      completedTurn,
    ]),
    "running"
  );

  assert.equal(
    getAssistantThreadStatus([
      olderEscalation,
      {
        id: "turn-native",
        status: "completed",
        dispatches: [
          {
            status: "completed",
            liveSessionStatus: "running",
            acceptance: { verdict: "passed" },
          },
        ],
      },
    ]),
    "native_running"
  );
});

test("startup migration repairs legacy needs_escalation turns and persists migrated statuses", async (t) => {
  await withFixtureDir(t, async (dir) => {
    const stateFile = path.join(dir, "assistant-threads.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        preferences: {},
        threads: [
          {
            id: "legacy-thread",
            title: "Legacy Migration Thread",
            turns: [
              {
                id: "legacy-partial",
                status: "needs_escalation",
                dispatches: [
                  {
                    attempt: 1,
                    status: "completed",
                    acceptance: { verdict: "partial", shouldEscalate: false },
                  },
                ],
              },
              {
                id: "legacy-interrupted",
                status: "needs_escalation",
                dispatches: [
                  {
                    attempt: 1,
                    status: "interrupted",
                    acceptance: { verdict: "failed", shouldEscalate: false },
                  },
                ],
              },
              {
                id: "legacy-fallback",
                status: "needs_escalation",
                dispatches: [
                  {
                    attempt: 1,
                    status: "completed",
                    acceptance: { verdict: "failed", verifierModel: "fallback", shouldEscalate: false },
                  },
                ],
              },
              {
                id: "legacy-failed-no-plan",
                status: "needs_escalation",
                dispatches: [
                  {
                    attempt: 1,
                    status: "completed",
                    acceptance: { verdict: "failed", shouldEscalate: false, escalationPlan: null },
                  },
                ],
              },
              {
                id: "genuine-escalation",
                status: "needs_escalation",
                dispatches: [
                  {
                    attempt: 1,
                    status: "completed",
                    acceptance: {
                      verdict: "failed",
                      shouldEscalate: true,
                      escalationPlan: { harness: "codex", model: "gpt-5-codex" },
                    },
                  },
                ],
              },
            ],
          },
        ],
      })
    );

    const service = createUnifiedAssistantService({
      stateFile,
      getRuntimeContext: async () => ({ adapters: [], models: {}, workspaces: [] }),
      discoverProviders: async () => ({ models: [], publicModels: [], health: {} }),
    });

    const thread = service.getThread("legacy-thread");
    assert.deepEqual(
      thread.turns.map((turn) => turn.status),
      ["partial", "interrupted", "needs_review", "failed", "needs_escalation"]
    );
    assert.equal(service.listThreads()[0].status, "needs_escalation");

    const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(
      persisted.threads[0].turns.map((turn) => turn.status),
      ["partial", "interrupted", "needs_review", "failed", "needs_escalation"]
    );
  });
});

test("verifier discipline separates partial, needs_review fallback, failed without escalation, and genuine escalation", async (t) => {
  await withFixtureDir(t, async (dir) => {
    const stateFile = path.join(dir, "assistant-verify.json");
    const model = {
      id: "stub-master",
      provider: "openai-compat",
      baseUrl: "http://127.0.0.1:19999/v1",
      model: "stub-master",
    };
    const adapters = [
      { id: "codex", name: "Codex", available: true, safeModes: ["workspace-write"] },
      { id: "claude", name: "Claude", available: true, safeModes: ["default"] },
    ];
    const models = {
      codex: [{ id: "gpt-5-codex", efforts: ["medium", "high"] }],
      claude: [{ id: "claude-opus-4", efforts: ["medium", "high"] }],
    };

    let verifierBehavior = "partial";
    let workerStatus = "completed";
    let seq = 0;

    const mgr = createUnifiedAssistantManager({
      stateFile,
      getRuntimeContext: async () => ({ adapters, models, workspaces: [dir] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ session: { status: "idle" }, messages: [] }),
      discoverProviders: async () => ({ models: [model], publicModels: [model], health: {} }),
      launchSessionTurn: async (harness) => {
        seq += 1;
        const runId = "run-" + seq;
        const sessionId = "ses-" + seq;
        if (workerStatus === "interrupted") {
          return {
            started: { runId, harness, sessionId },
            runRecord: { runId, harness, sessionId, status: "interrupted", reply: "" },
          };
        }
        return {
          started: { runId, harness, sessionId },
          runRecord: {
            runId,
            harness,
            sessionId,
            status: "completed",
            reply: "Implemented changes and summarized test output.",
          },
        };
      },
      callMasterLlm: async ({ messages }) => {
        if (!messages[0].content.includes("Outcome Acceptance Reviewer")) {
          return {
            modelUsed: "stub-master",
            text: JSON.stringify({
              action: "create_session",
              harness: "codex",
              model: "gpt-5-codex",
              promptToWorker: "Run task",
            }),
          };
        }
        if (verifierBehavior === "partial") {
          return {
            modelUsed: "stub-master",
            text: JSON.stringify({ verdict: "partial", summary: "Core fix done; minor doc left" }),
          };
        }
        if (verifierBehavior === "throw") {
          throw new Error("Verifier endpoint timed out");
        }
        if (verifierBehavior === "failed_no_escalate") {
          return {
            modelUsed: "stub-master",
            text: JSON.stringify({
              verdict: "failed",
              summary: "Blocked by missing external input",
              shouldEscalate: false,
            }),
          };
        }
        return {
          modelUsed: "stub-master",
          text: JSON.stringify({
            verdict: "failed",
            summary: "Tests failed; stronger model needed",
            shouldEscalate: true,
          }),
        };
      },
    });

    const p1 = mgr.submitUserMessage("", { prompt: "Task 1", lang: "en" });
    await p1.done;
    assert.equal(p1.turn.status, "partial");
    assert.equal(p1.turn.dispatches[0].acceptance.shouldEscalate, false);
    assert.equal(p1.turn.dispatches[0].acceptance.escalationPlan, null);
    assert.equal(mgr.listThreads()[0].status, "partial");

    verifierBehavior = "throw";
    const p2 = mgr.submitUserMessage(p1.thread.id, { prompt: "Task 2", lang: "en" });
    await p2.done;
    assert.equal(p2.turn.status, "needs_review");
    assert.equal(p2.turn.dispatches[0].acceptance.verdict, "unverified");
    assert.equal(p2.turn.dispatches[0].acceptance.verifierModel, "fallback");
    assert.equal(p2.turn.dispatches[0].acceptance.shouldEscalate, false);
    assert.equal(p2.turn.dispatches[0].acceptance.escalationPlan, null);
    assert.equal(mgr.listThreads()[0].status, "needs_review");

    verifierBehavior = "failed_no_escalate";
    const p3 = mgr.submitUserMessage(p1.thread.id, { prompt: "Task 3", lang: "en" });
    await p3.done;
    assert.equal(p3.turn.status, "failed");
    assert.equal(p3.turn.dispatches[0].acceptance.shouldEscalate, false);
    assert.equal(p3.turn.dispatches[0].acceptance.escalationPlan, null);
    assert.equal(mgr.listThreads()[0].status, "failed");

    verifierBehavior = "failed_escalate";
    const p4 = mgr.submitUserMessage(p1.thread.id, { prompt: "Task 4", lang: "en" });
    await p4.done;
    assert.equal(p4.turn.status, "needs_escalation");
    assert.equal(p4.turn.dispatches[0].acceptance.shouldEscalate, true);
    assert.ok(p4.turn.dispatches[0].acceptance.escalationPlan);
    assert.equal(mgr.listThreads()[0].status, "needs_escalation");

    workerStatus = "interrupted";
    const p5 = mgr.submitUserMessage(p1.thread.id, { prompt: "Task 5", lang: "en" });
    await p5.done;
    assert.equal(p5.turn.status, "interrupted");
    assert.equal(p5.turn.dispatches[0].acceptance.shouldEscalate, false);
    assert.equal(p5.turn.dispatches[0].acceptance.escalationPlan, null);
    assert.equal(mgr.listThreads()[0].status, "interrupted");
  });
});

test("overlayLiveSessionStates isolates completed historical dispatches when a later turn runs on the same linked session", async (t) => {
  await withFixtureDir(t, async (dir) => {
    const stateFile = path.join(dir, "assistant-overlay.json");
    let liveStatus = "running";
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        threads: [
          {
            id: "thread-shared-session",
            title: "Shared Session Thread",
            turns: [
              {
                id: "turn-1",
                status: "completed",
                dispatches: [
                  {
                    attempt: 1,
                    harness: "codex",
                    sessionId: "shared-ses",
                    status: "completed",
                    liveSessionStatus: "running",
                    acceptance: { verdict: "passed", summary: "First turn done" },
                  },
                ],
              },
              {
                id: "turn-2",
                status: "worker_running",
                dispatches: [
                  {
                    attempt: 1,
                    harness: "codex",
                    sessionId: "shared-ses",
                    status: "running",
                  },
                ],
              },
            ],
          },
        ],
      })
    );

    const service = createUnifiedAssistantService({
      stateFile,
      getRuntimeContext: async () => ({ adapters: [], models: {}, workspaces: [] }),
      discoverProviders: async () => ({ models: [], publicModels: [], health: {} }),
      getLiveSessionStatus: (harness, sessionId) =>
        harness === "codex" && sessionId === "shared-ses"
          ? { status: liveStatus, progressText: "Running second turn" }
          : null,
    });

    const runningView = service.getThread("thread-shared-session");
    assert.equal(runningView.turns[0].dispatches[0].liveSessionStatus, undefined);
    assert.equal(runningView.turns[1].dispatches[0].liveSessionStatus, "running");
    assert.equal(service.listThreads()[0].status, "running");

    // Once turn-2 finishes and a native follow-up runs on shared-ses, only turn-2 (latest) reflects native_running
    runningView.turns[1].status = "completed";
    runningView.turns[1].dispatches[0].status = "completed";
    runningView.turns[1].dispatches[0].acceptance = { verdict: "passed", summary: "Second turn done" };

    const nativeView = service.getThread("thread-shared-session");
    assert.equal(nativeView.turns[0].dispatches[0].liveSessionStatus, undefined);
    assert.equal(nativeView.turns[1].dispatches[0].liveSessionStatus, "running");
    assert.equal(service.listThreads()[0].status, "native_running");

    liveStatus = "idle";
    const idleView = service.getThread("thread-shared-session");
    assert.equal(idleView.turns[0].dispatches[0].liveSessionStatus, undefined);
    assert.equal(idleView.turns[1].dispatches[0].liveSessionStatus, undefined);
    assert.equal(service.listThreads()[0].status, "completed");
  });
});

test("assistant-console renders statuses, gates escalation banner, and counts only actionable threads in nav badge", async () => {
  const saved = new Map(
    ["document", "HTMLSelectElement", "requestAnimationFrame"].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ])
  );
  const noop = () => {};
  const makeNode = () => {
    const classes = new Set(["hidden"]);
    return {
      dataset: {},
      style: {},
      value: "",
      innerHTML: "",
      textContent: "",
      hidden: true,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      addEventListener: noop,
      setAttribute: noop,
      replaceChildren: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  };
  const ids = [
    "view-assistant",
    "navAssistantBadge",
    "astDrawerBackdrop",
    "astSidebar",
    "astBtnMobileDrawer",
    "astBtnNewThread",
    "astQuotaPulse",
    "astThreadCount",
    "astThreadList",
    "astHeaderTitle",
    "astMasterHealth",
    "astMasterModelSelect",
    "astBtnAutoEscalate",
    "astBtnRefresh",
    "astViewport",
    "astStream",
    "astComposerForm",
    "astImagePreviews",
    "astImageInput",
    "astBtnImage",
    "astComposerInput",
    "astBtnSend",
    "astComposerHint",
  ];
  const nodes = new Map(ids.map((id) => [id, makeNode()]));
  let mounted = false;
  Object.defineProperty(nodes.get("view-assistant"), "innerHTML", {
    get() { return this._html || ""; },
    set(val) { this._html = val; mounted = true; },
  });
  globalThis.document = {
    head: { appendChild: noop },
    createElement: () => makeNode(),
    getElementById: (id) => {
      if (id === "view-assistant" || id === "navAssistantBadge") return nodes.get(id);
      return mounted ? nodes.get(id) || null : null;
    },
    querySelector: () => ({}),
    querySelectorAll: () => [],
    activeElement: null,
    getSelection: () => null,
    addEventListener: noop,
  };
  globalThis.HTMLSelectElement = class Select {};
  globalThis.requestAnimationFrame = (cb) => cb();

  const activeThread = {
    id: "th-resolved",
    title: "Resolved Thread",
    turns: [
      {
        id: "t-old-esc",
        status: "needs_escalation",
        userPrompt: "Old failed prompt",
        dispatches: [
          {
            attempt: 1,
            harness: "codex",
            sessionId: "s-shared",
            status: "completed",
            acceptance: {
              verdict: "failed",
              summary: "Old failure",
              shouldEscalate: true,
              escalationPlan: { harness: "claude", model: "claude-opus-4", reason: "Upgrade" },
            },
          },
        ],
      },
      {
        id: "t-partial",
        status: "partial",
        userPrompt: "Follow-up prompt",
        dispatches: [
          {
            attempt: 1,
            harness: "codex",
            sessionId: "s-shared",
            status: "completed",
            acceptance: {
              verdict: "partial",
              summary: "Mostly done",
              shouldEscalate: false,
              escalationPlan: null,
            },
          },
        ],
      },
      {
        id: "t-interrupted",
        status: "interrupted",
        userPrompt: "Stopped prompt",
        dispatches: [
          {
            attempt: 1,
            harness: "codex",
            sessionId: "s-shared",
            status: "interrupted",
            acceptance: {
              verdict: "failed",
              summary: "Stopped by user",
              shouldEscalate: true,
              escalationPlan: { harness: "claude", model: "claude-opus-4", reason: "Stale plan" },
            },
          },
        ],
      },
      {
        id: "t-review",
        status: "needs_review",
        userPrompt: "Unverified prompt",
        dispatches: [
          {
            attempt: 1,
            harness: "codex",
            sessionId: "s-shared",
            status: "completed",
            acceptance: {
              verdict: "unverified",
              verifierModel: "fallback",
              summary: "Verifier offline",
              shouldEscalate: true,
              escalationPlan: { harness: "claude", model: "claude-opus-4", reason: "Stale plan" },
            },
          },
        ],
      },
    ],
  };

  const threadsSummary = [
    { id: "th-resolved", title: "Resolved Thread", status: "needs_review", updatedAtMs: 500 },
    { id: "th-partial", title: "Partial Thread", status: "partial", updatedAtMs: 450 },
    { id: "th-stopped", title: "Stopped Thread", status: "interrupted", updatedAtMs: 400 },
    { id: "th-review", title: "Review Thread", status: "needs_review", updatedAtMs: 300 },
    { id: "th-failed", title: "Failed Thread", status: "failed", updatedAtMs: 200 },
    { id: "th-done", title: "Done Thread", status: "completed", updatedAtMs: 150 },
    { id: "th-esc", title: "Escalate Thread", status: "needs_escalation", updatedAtMs: 100 },
    { id: "th-native", title: "Native Running Thread", status: "native_running", updatedAtMs: 90 },
    { id: "th-wait", title: "Waiting Thread", status: "waiting_input", updatedAtMs: 80 },
  ];

  try {
    initUnifiedAssistant({
      api: async () => ({
        ok: true,
        threads: structuredClone(threadsSummary),
        activeThread: structuredClone(activeThread),
      }),
      getCapabilities: () => ({ codex: { models: [{ id: "gpt-5-codex" }] } }),
      getLiveSession: () => null,
    });

    await ensureAssistantLoaded({ force: true, probe: false });

    const navBadge = nodes.get("navAssistantBadge");
    assert.equal(navBadge.classList.contains("hidden"), false);
    assert.equal(navBadge.textContent, "3");

    const listZh = nodes.get("astThreadList").innerHTML;
    assert.match(listZh, /部分完成/);
    assert.match(listZh, /已停止/);
    assert.match(listZh, /待复核/);
    assert.match(listZh, /未达成/);
    assert.match(listZh, /已完成/);
    assert.match(listZh, /建议升级/);
    assert.match(listZh, /原会话执行中/);
    assert.match(listZh, /待回复/);

    const streamHtml = nodes.get("astStream").innerHTML;
    const extractArticle = (turnId) => {
      const marker = `<article class="ast-turn" data-turn-id="${turnId}">`;
      const start = streamHtml.indexOf(marker);
      assert.ok(start >= 0, `expected article for ${turnId}`);
      const end = streamHtml.indexOf("</article>", start);
      return streamHtml.slice(start, end + "</article>".length);
    };

    const oldEscHtml = extractArticle("t-old-esc");
    assert.match(oldEscHtml, /建议升级方案：/);
    assert.match(oldEscHtml, /data-ast-action="escalate-suggested"/);

    for (const [turnId, expectedVerdict] of [
      ["t-partial", /部分完成/],
      ["t-interrupted", /已停止/],
      ["t-review", /未能自动验收/],
    ]) {
      const articleHtml = extractArticle(turnId);
      assert.match(articleHtml, expectedVerdict);
      assert.doesNotMatch(articleHtml, /建议升级方案：/);
      assert.doesNotMatch(articleHtml, /data-ast-action="escalate-suggested"/);
    }
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("applied change table rows preserve the file citation alongside the implementation", () => {
  const rows = [
    "| [runner.mjs](/fixture/runner.mjs:45) | 新增稳定的验收入口 |",
    "| [router.mjs](./router.mjs#L23) | 接入正常执行链路 |",
    "| [verify.mjs](/fixture/verify.mjs:8) | 补充入口读回验证 |",
    "| [widget.js](./widget.js#L12) | Added focused validation for empty input |",
  ];
  const report = "改动如下。\n\n| 文件 | 实际改动 |\n| --- | --- |\n" + rows.join("\n") +
    "\n\n专项回归 4/4 通过。\n" + "Additional details about the fixture. ".repeat(6);
  assert.ok(report.length > 400);
  for (const row of rows) {
    const file = row.match(/\[([\w.]+)\]/u)[1];
    assert.equal(matchRepairEvidence("change", file, [report]), row);
    assert.deepEqual(sanitizeRepairEvidence({ change: row }), { change: row });
  }
  assert.equal(extractRepairEvidenceFromReply("change", report), rows[0]);
});

test("change tables distinguish applied changes from plans, negations, and diagnosis", () => {
  const rows = [
    "| [runner.mjs](/fixture/runner.mjs:45) | 未新增稳定的验收入口 |",
    "| [runner.mjs](/fixture/runner.mjs:45) | 计划新增稳定的验收入口 |",
    "| [runner.mjs](/fixture/runner.mjs:45) | 诊断出修复点 |",
    "| [runner.mjs](/fixture/runner.mjs:45) | Not integrated into the command path |",
    "| [runner.mjs](/fixture/runner.mjs:45) | Planned to add trace information |",
  ];
  for (const row of rows) {
    assert.equal(matchRepairEvidence("change", "runner.mjs", [row]), "", row);
    assert.equal(extractRepairEvidenceFromReply("change", row), "", row);
    assert.deepEqual(sanitizeRepairEvidence({ change: row }), {}, row);
  }
});

test("a diagnostic row does not hide a distinct applied change for the same file", () => {
  const diagnosis = "| [runner.mjs](/fixture/runner.mjs:45) | 诊断出修复点 |";
  const change = "| [runner.mjs](/fixture/runner.mjs:47) | 新增输入校验 |";
  const report = diagnosis + "\n" + change;
  assert.equal(matchRepairEvidence("change", "runner.mjs", [report]), change);
  assert.equal(extractRepairEvidenceFromReply("change", report), change);
});

test("URLs and Markdown links alone do not provide an observed readback result", () => {
  const links = [
    "GET https://example.test/api?build=123",
    "Mac [targeted tests](https://example.test/tests?run=123) and NAS [commit](https://example.test/commit/abc123)",
  ];
  for (const quote of links) {
    assert.equal(matchRepairEvidence("readback", quote, [quote]), "");
    assert.equal(extractRepairEvidenceFromReply("readback", quote), "");
    assert.deepEqual(sanitizeRepairEvidence({ readback: quote }), {});
  }
});

test("readback evidence retains endpoint results and a digest observed across two origins", () => {
  const results = [
    "GET https://example.test/api?build=123 returned 7",
    "Mac 和 NAS 的 [入口资源](https://example.test/assets/index.js) 摘要均为 `abc123d4`。",
  ];
  for (const quote of results) {
    assert.equal(matchRepairEvidence("readback", quote, [quote]), quote);
    assert.equal(extractRepairEvidenceFromReply("readback", quote), quote.replace(/。$/, ""));
    assert.deepEqual(sanitizeRepairEvidence({ readback: quote }), { readback: quote });
  }
});

test("stored test evidence retains explicit passing counts without accepting command exits as tests", () => {
  for (const quote of ["3 passed", "12 passed, 0 failed."]) {
    assert.deepEqual(sanitizeRepairEvidence({ test: quote }), { test: quote });
    assert.equal(matchRepairEvidence("test", quote, [quote]), "");
  }
  const named = "node --test widget.test.mjs: 3 passed, 0 failed.";
  assert.equal(matchRepairEvidence("test", named, [named]), named);
  assert.deepEqual(sanitizeRepairEvidence({ test: named }), { test: named });
  for (const quote of ["node runner.mjs: exit code 0", "npm run migrate: exit code 0", "0 passed", "3 passed, 1 failed"]) {
    assert.equal(matchRepairEvidence("test", quote, [quote]), "");
    assert.equal(extractRepairEvidenceFromReply("test", quote), "");
    assert.deepEqual(sanitizeRepairEvidence({ test: quote }), {});
  }
});

test("related-path evidence records a named direct observation or a supported single entry", () => {
  const related = "同类路径排查：GET /widget/fallback 返回 409";
  const target = "GET /widget/fallback";
  const reply = "本轮修复 widget.mjs。\n- " + related + "\n回归测试通过。";
  assert.equal(matchRepairEvidence("related", target, [reply]), related);
  assert.equal(extractRepairEvidenceFromReply("related", reply), related);
  assert.deepEqual(sanitizeRepairEvidence({ related }), { related });
  const result = "**Related-path check:** `resumeWidget()` returned `duplicate_rejected`";
  assert.equal(extractRepairEvidenceFromReply("related", result), result);
  const relatedTest = "Related-path check: test `emptyFallback` passed";
  assert.equal(extractRepairEvidenceFromReply("related", relatedTest), relatedTest);
  const singleton = "Related-path check: rg -n 'handleWidget' server.mjs found only GET /widget";
  assert.equal(extractRepairEvidenceFromReply("related", singleton), singleton);
  const singletonZh = "同类路径排查：路由表 routes.mjs 仅命中 GET /widget";
  assert.equal(extractRepairEvidenceFromReply("related", singletonZh), singletonZh);
  assert.equal(matchRepairEvidence("related", singleton, [reply]), "");
});

test("related-path evidence rejects general claims, unsupported scope and pending work", () => {
  for (const related of [
    "",
    "同类路径排查：已覆盖全部，全部通过",
    "同类路径排查：已核查 server.mjs",
    "同类路径排查：GET /widget/fallback 全部通过",
    "同类路径排查：GET /widget/fallback 返回 `全部通过`",
    "同类路径排查：仅命中 GET /widget",
    "同类路径排查：返回 `duplicate_rejected`",
    "同类路径排查：预计 GET /widget/fallback 返回 409",
    "同类路径排查：计划核查 GET /widget/fallback 返回 409",
    "Related-path check: GET /widget/fallback returned `<result>`",
    "Related-path check: GET /widget/fallback should return 409",
    "Related-path check: test `emptyFallback` failed",
    "Related-path check: GET /widget/fallback returned 409; GET /widget/bulk not checked",
  ]) {
    assert.equal(matchRepairEvidence("related", related, [related]), "", related);
    assert.equal(extractRepairEvidenceFromReply("related", related), "", related);
    assert.deepEqual(sanitizeRepairEvidence({ related }), {}, related);
  }
  assert.equal(matchRepairEvidence("related", "GET /widget/fallback returned 409", [
    "Related-path check: GET /widget/fallback returned 409; coverage pending",
  ]), "");
});

test("the assistant UI and copy show localized related-path evidence", () => {
  const related = "同类路径排查：GET /widget/fallback 返回 409";
  const evidence = { related };
  assert.match(renderRepairEvidenceHtml(evidence), /data-repair-field="related"/);
  assert.match(renderRepairEvidenceHtml(evidence), /同类路径排查/);
  assert.match(renderRepairEvidenceHtml(evidence, "en"), /Related-path check/);
  assert.match(formatAssistantAcceptance({ repairEvidence: evidence }, "en"), /Related-path check: .*返回 409/);
  assert.equal(renderRepairEvidenceHtml({ related: "同类路径都通过" }), "");
});

test("related-path evidence does not double as original readback or regression", () => {
  const related = "同类路径排查：GET /widget/fallback 返回 409；GET /widget/bulk 返回 410";
  assert.equal(matchRepairEvidence("readback", "GET /widget/bulk 返回 410", [related]), "");
  assert.equal(extractRepairEvidenceFromReply("readback", related), "");
  assert.deepEqual(sanitizeRepairEvidence({ related, readback: related }), { related });
  assert.equal(extractRepairEvidenceFromReply("test", "Related-path check: test `emptyFallback` passed"), "");
  assert.equal(extractRepairEvidenceFromReply("readback", related + "\nGET /widget 返回 200"), "GET /widget 返回 200");
});
