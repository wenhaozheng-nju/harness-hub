import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { detectComposerTrigger } from "../web/composer-assist.js";
import { scrollTranscriptToBottom } from "../web/transcript-scroll.js";

test("composer triggers accept Chinese punctuation and full-width input without matching paths or email", () => {
  for (const [prefix, trigger, query] of [
    ["", "@", "session:"],
    ["请帮我看", "＠", "文档"],
    ["请帮我看", "@", "readme"],
    ["下一步：", "／", "plan"],
    ["\n", "/", "effort high"],
  ]) {
    const text = prefix + trigger + query;
    assert.deepEqual(detectComposerTrigger(text, text.length), {
      trigger: trigger.normalize("NFKC"), start: prefix.length, end: text.length, query,
    });
  }
  for (const text of ["dev@example.org", "dev＠example.org", "https:/", "https://host/path", "/project/file"]) {
    assert.equal(detectComposerTrigger(text, text.length), null, text);
  }
});

test("acknowledging a draft clears only the submitted text, even after changing sessions", () => {
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = app.indexOf("function clearSentComposerDraft(");
  const end = app.indexOf("\nfunction renderComposerPermissionNotice(", start);
  assert.ok(start >= 0 && end > start);
  const state = { activeSession: { harness: "codex", id: "another" } };
  const stored = new Map([["codex:sent", "submitted text"], ["codex:another", "another draft"]]);
  const notices = [];
  const input = { value: "another draft", style: { height: "64px" } };
  const clearSentComposerDraft = runInNewContext(app.slice(start, end) + "\nclearSentComposerDraft;", {
    state,
    draftHistoryStore: {
      loadDraft: (key) => stored.get(key),
      clearDraft: (key) => stored.delete(key),
    },
    renderComposerPermissionNotice: (role) => notices.push(role),
    composerAssist: { closeFor(element) { assert.equal(element, input); } },
  });

  clearSentComposerDraft("codex:sent", input, "submitted text");
  assert.equal(stored.has("codex:sent"), false);
  assert.equal(input.value, "another draft");

  clearSentComposerDraft("codex:another", input, "outdated draft");
  assert.equal(stored.get("codex:another"), "another draft");
  assert.equal(input.value, "another draft");
  clearSentComposerDraft("codex:another", input, "another draft");
  assert.equal(stored.has("codex:another"), false);
  assert.equal(input.value, "");
  assert.equal(input.style.height, "");
  assert.deepEqual(notices, ["followup"]);
});

test("the actual send path distinguishes a transport failure from a confirmed send", async () => {
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = app.indexOf("async function sendFollowupPayload(");
  const end = app.indexOf("\nfunction isCopilotDesktopTurn(", start);
  assert.ok(start >= 0 && end > start);
  const events = [];
  let reject = false;
  const send = runInNewContext(app.slice(start, end) + "\nsendFollowupPayload;", {
    $: () => null,
    api: async () => {
      if (reject) throw new Error("offline");
      return { runId: "fixture-run", turnId: "fixture-turn" };
    },
    state: { activeSession: null, liveStream: new Map() },
    draftHistoryStore: { pushHistory: () => {} },
    followupQueue: null,
    pendingQueueCompletions: new Map(),
    renderActiveFollowupQueue: () => { throw new Error("render failure"); },
    refreshActiveSessionInPlace: () => events.push("refreshed"),
    toast: () => events.push("failed"),
    console: { warn: () => {} },
  });
  const params = { harness: "demo", id: "fixture", prompt: "submitted text" };
  assert.equal(await send(params, { onAccepted: () => events.push("accepted") }), true);
  reject = true;
  assert.equal(await send(params, { onAccepted: () => events.push("accepted") }), false);
  assert.deepEqual(events, ["accepted", "refreshed", "failed"]);
});

test("a bounded transcript update preserves already loaded user rows and merges each ID once", () => {
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = app.indexOf("function mergeWindowedTranscriptMessages(");
  const end = app.indexOf("\nasync function refreshActiveSessionInPlace(", start);
  assert.ok(start >= 0 && end > start);
  const merge = runInNewContext(app.slice(start, end) + "\nmergeWindowedTranscriptMessages;");
  const first = { id: "user-1", role: "user", text: "Continue" };
  const latest = { id: "user-2", role: "user", text: "Continue" };
  const progress = { id: "tool-1", role: "tool" };
  const reply = { id: "reply", role: "assistant" };
  const incoming = [progress, latest, reply];
  assert.deepEqual(Array.from(merge([first, progress, latest], incoming, { hasMoreMessages: true })), [first, ...incoming]);
  assert.equal(merge([first, progress, latest], incoming, { hasMoreMessages: false }), incoming);
});

test("latest transcript aligns after layout and respects a user scroll or session switch", (t) => {
  const frames = [];
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  t.after(() => { delete globalThis.requestAnimationFrame; });
  const viewport = { scrollHeight: 1800, clientHeight: 400, scrollTop: 0 };
  let current = true;
  const isCurrent = () => current;

  scrollTranscriptToBottom(viewport, isCurrent);
  assert.equal(viewport.scrollTop, 1400);
  viewport.clientHeight = 320;
  frames.shift()();
  assert.equal(viewport.scrollTop, 1480);

  scrollTranscriptToBottom(viewport, isCurrent);
  viewport.scrollTop = 850;
  frames.shift()();
  assert.equal(viewport.scrollTop, 850);

  scrollTranscriptToBottom(viewport, isCurrent);
  current = false;
  viewport.scrollTop = 10;
  frames.shift()();
  assert.equal(viewport.scrollTop, 10);
});

test("deferred rich transcript rendering aligns the bottom without overriding manual scroll", async () => {
  const viewport = { scrollHeight: 900, clientHeight: 300, scrollTop: 0 };
  let complete;
  let contentReady = new Promise((resolve) => { complete = resolve; });
  scrollTranscriptToBottom(viewport, () => true, undefined, contentReady);
  assert.equal(viewport.scrollTop, 600);
  viewport.scrollHeight += 420;
  complete();
  await contentReady;
  assert.equal(viewport.scrollTop, 1020);

  contentReady = new Promise((resolve) => { complete = resolve; });
  scrollTranscriptToBottom(viewport, () => true, undefined, contentReady);
  viewport.scrollTop = 500;
  viewport.scrollHeight += 420;
  complete();
  await contentReady;
  assert.equal(viewport.scrollTop, 500);
});
