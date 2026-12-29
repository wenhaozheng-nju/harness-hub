import assert from "node:assert/strict";
import test from "node:test";
import { buildMemoryRecall, memoryRecallEvidence, planMemoryRecall } from "../server/lib/memory-recall.mjs";
import { sanitizeMessageText } from "../server/lib/sanitize.mjs";

const problemId = "harness-hub-manual-verification-scope";
const file = "server/lib/assistant-manual-verification.mjs";
const title = "人工确认的额外复测判为阻断验收时，派发器会错误重跑任务。";
const attempt = (id, install_state, status, summary, { files, fixed_targets, missed_targets } = {}) => ({
  id, install_state, files, observed: { status, summary, fixed_targets, missed_targets },
});
const record = {
  id: problemId, problem: title, scope: "shared", canonical_files: ["harness-hub/" + file],
  attempts: [
    attempt("first-trial", "active", "partial", "Earlier result", { missed_targets: ["local-build", "physical-device"] }),
    attempt("verified-repair", "active", "partial", "Build and normal entry replay verified", { files: ["harness-hub/" + file], fixed_targets: ["local-build"] }),
    attempt("proposal", "proposed", "unmeasured", "Unmeasured suggestion", { files: ["server/proposal-only.mjs"] }),
    attempt("old-trial", "superseded", "regressed", "Superseded result"),
  ],
};
const memory = { aliases: { "legacy-manual-check": problemId }, entries: [record] };
const recall = (prompt, cwd = "/work/harness-hub", data = memory) =>
  buildMemoryRecall(planMemoryRecall(prompt), data, { harness: "codex", cwd });

test("a plain recurrence recalls the verified predecessor and preserves pending targets", () => {
  const result = recall("怎么又把人工确认的额外复测判为阻断验收了？");
  assert.deepEqual(result.matches, [{ problemId, attemptId: "verified-repair", status: "partial" }]);
  assert.match(result.context, /Build and normal entry replay verified/);
  assert.match(result.context, /physical-device/);
  assert.doesNotMatch(result.context, /local-build|Unmeasured suggestion|Superseded result/);
});

test("file recall respects workspace and measured paths, and resolves aliases", () => {
  assert.equal(recall(`Please audit ${file}.`).status, "matched");
  assert.equal(recall(`Please audit ${file}.`, "/work/a-different-repo").status, "no-match");
  assert.equal(recall("Please audit server/proposal-only.mjs.").status, "no-match");
  assert.equal(recall("This regression resembles legacy-manual-check.").matches[0].problemId, problemId);
  assert.equal(recall("Please audit https://example.test/server/lib/assistant-manual-verification.mjs"), null);
});

test("mixed Chinese/English reports match the engine and symptom in older English records", () => {
  const entries = [
    { ...record, id: "copilot-midturn-steering", problem: "Copilot mid-turn steering sent to the wrong owner" },
    { ...record, id: "claude-desktop-duplex", problem: "Claude Desktop workspace locked for idle sessions" },
  ];
  const cases = [
    ["Copilot 插话怎么又送不到当前测试轮次了？", "copilot-midturn-steering"],
    ["Claude 的双向同步为什么又没生效？", "claude-desktop-duplex"],
  ];
  for (const [prompt, id] of cases) assert.deepEqual(recall(prompt, "/work", { entries }).matches.map((match) => match.problemId), [id]);

  const hubEntries = [
    { ...record, id: "harness-hub-intermittent-freeze", domain: "harness-hub", problem: "Harness Hub intermittent UI freeze and stall" },
  ];
  assert.deepEqual(
    recall("为啥 harness hub 反复修还是卡住？", "/work", { entries: hubEntries }).matches.map((m) => m.problemId),
    ["harness-hub-intermittent-freeze"]
  );
});

test("recall respects explicit references, verbatim output, opt-out, and unrelated requests", () => {
  for (const prompt of [
    `Investigate this regression with @kb:${problemId}`, `Check ${file}. Reply only OK.`,
    "Please investigate this regression. Do not consult the knowledge base.", "Draft a short welcome note",
  ]) assert.equal(recall(prompt), null, prompt);
  assert.equal(recall("同一个问题又有了", "/work", null).status, "unavailable");
  const unmatched = recall("同一个问题又有了");
  assert.equal(unmatched.status, "no-match");
  assert.match(unmatched.context, /暂无高置信匹配/);
});

test("proposal-only, other-harness and setting-specific memories are excluded", () => {
  const scopes = {
    entries: [
      { ...record, id: "claude-only", scope: "claude-code" },
      { ...record, id: "setting-only", transfer_mode: "setting-specific" },
      { ...record, id: "proposal-only", attempts: [record.attempts[2]] },
    ],
  };
  assert.equal(recall(`Please audit ${file}.`, "/work/claude-code", scopes).status, "no-match");
});

test("transcript hides injected fallback but preserves literal examples", () => {
  const prompt = "同一个问题又有了";
  const result = recall(prompt);
  assert.equal(sanitizeMessageText(prompt + "\n\n" + result.context, { role: "user" }), prompt);
  const literal = "```xml\n<hub-memory-recall>\n```\nKeep this paragraph.";
  assert.equal(sanitizeMessageText(literal, { role: "user" }), literal);
});

test("malformed records are bypassed and a regressed trial stays visible as a regression", () => {
  const regressed = { ...record, attempts: [...record.attempts, attempt("rolled-back", "reverted", "regressed", "Caused a regression", { missed_targets: ["readback"] })] };
  const data = { entries: [null, { id: "malformed", attempts: {} }, regressed] };
  const result = recall("This regression resembles " + problemId, "/work/harness-hub", data);
  assert.deepEqual(result.matches, [{ problemId, attemptId: "rolled-back", status: "regressed" }]);
  assert.match(result.context, /Caused a regression.*readback/);
});

test("acceptance evidence distinguishes delivery and citation without including KB identifiers", () => {
  const result = recall("Same issue: " + problemId);
  const observed = memoryRecallEvidence(result, `${problemId} verified-repair partial`);
  assert.deepEqual(JSON.parse(observed), {
    status: "matched", recordsAttached: 1, replyContainsFirstRecordIds: true, firstRecordHistoricalStatus: "partial",
  });
  assert.doesNotMatch(observed, /verified-repair|harness-hub-manual-verification-scope/);
  assert.equal(JSON.parse(memoryRecallEvidence(result, "NO_RECALL")).replyContainsFirstRecordIds, false);
  assert.equal(JSON.parse(memoryRecallEvidence(recall("同一个问题又有了"), "NO_RECALL")).recordsAttached, 0);
});

test("organic fix prompts recall local/macos/domain problems without literal file paths and warn on prior regressions", () => {
  const entries = [
    {
      ...record,
      id: "harness-hub-claude-mac-reply-duplicate-stream",
      domain: "harness-hub",
      scope: "local",
      problem: "Mac Claude 同轮终稿在 Harness Hub 工作台重复出现，原生记录仅一份",
      attempts: [
        attempt("old-bad", "reverted", "regressed", "Deduplicating by raw text dropped identical follow-up turns"),
        attempt("fixed-block", "active", "confirmed", "Normalized stream and result merge keeps one reply"),
      ],
    },
    {
      ...record,
      id: "unified-memory-anti-recurrence-gates",
      domain: "harness-memory",
      scope: "shared",
      problem: "统一记忆防复发门禁与召回机制不完整导致问题反复出现",
      attempts: [attempt("gates-v2", "active", "confirmed", "Mechanical gates verified")],
    },
  ];
  const dup = recall("修复 Mac Claude 重复回复的问题", "/work/harness-hub", { entries });
  assert.equal(dup.status, "matched");
  assert.equal(dup.matches[0].problemId, "harness-hub-claude-mac-reply-duplicate-stream");
  assert.match(dup.context, /"avoid":"old-bad:/);

  const toolflow = recall("我咋感觉好多问题反反复复犯，反反复复修，是我的整体工具流有问题吗？你理一下并解决", "/work", { entries });
  assert.equal(toolflow.status, "matched");
  assert.equal(toolflow.matches[0].problemId, "unified-memory-anti-recurrence-gates");
});
