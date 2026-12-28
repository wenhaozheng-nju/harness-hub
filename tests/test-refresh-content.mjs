import assert from "node:assert/strict";
import test from "node:test";
import {
  cacheCompletedTranscriptReply,
  clearTranscriptPreview,
  readTranscriptPreview,
  refreshSections,
  retainObservedTranscriptTail,
  saveTranscriptPreview,
} from "../web/refresh-content.js";
import { renderMarkdown } from "../web/rich-render.js";

function storage() {
  const entries = new Map();
  return {
    setItem: (key, value) => entries.set(key, value),
    getItem: (key) => entries.get(key),
    removeItem: (key) => entries.delete(key),
  };
}

test("a reload restores only the authenticated tab's same-session bounded transcript", () => {
  const cache = storage();
  const time = 40_000;
  saveTranscriptPreview(cache, "test", "codex:local", {
    session: { title: "Cached session" },
    liveRun: { runId: "not-reused" },
    messages: [
      { role: "user", text: "same prompt", images: [{ url: "/api/media/a" }] },
      { role: "tool", text: "private tool output" },
      { role: "assistant", phase: "commentary", text: "live progress" },
      { role: "assistant", text: "complete reply" },
      { role: "assistant", text: "x".repeat(30_000) },
    ],
  }, time);
  const hit = readTranscriptPreview(cache, "test", "codex:local", time + 200);
  assert.equal(hit.title, "Cached session");
  assert.deepEqual(hit.messages, [{ role: "user", text: "same prompt" }, { role: "assistant", text: "complete reply" },
    { role: "assistant", text: "x".repeat(2000), partial: true }]);
  assert.equal(hit.liveRun, undefined);
  assert.equal(readTranscriptPreview(cache, "other", "codex:local", time), null);
  assert.equal(readTranscriptPreview(cache, "", "codex:local", time), null);
  assert.equal(readTranscriptPreview(cache, "test", "codex:different", time), null);
  assert.equal(readTranscriptPreview(cache, "test", "codex:local", time + 86_400_001), null);
  assert.equal(readTranscriptPreview(storage(), "test", "codex:local", time), null);
  clearTranscriptPreview(cache);
  assert.equal(readTranscriptPreview(cache, "test", "codex:local", time), null);
});

test("switching sessions preserves separate previews and reload shows the newest long message tail", () => {
  const cache = storage();
  const detail = (text) => ({ messages: [{ role: "assistant", text }] });
  saveTranscriptPreview(cache, "owner", "claude-mac:one", detail("a".repeat(30_000) + "newest Claude text"), 100);
  saveTranscriptPreview(cache, "owner", "codex:two", detail("Codex text"), 200);
  saveTranscriptPreview(cache, "owner", "claude-mac:one", { messages: [] }, 300);
  assert.match(readTranscriptPreview(cache, "owner", "claude-mac:one", 300).messages[0].text, /newest Claude text$/);
  assert.equal(readTranscriptPreview(cache, "owner", "codex:two", 300).messages[0].text, "Codex text");
  assert.equal(readTranscriptPreview(cache, "other", "claude-mac:one", 300), null);
});

test("an older native response retains already seen output without overriding newer turns or edits", () => {
  const summary = { harness: "claude-mac", id: "one", status: "running", updatedAtMs: 100 };
  const base = { id: "base", role: "assistant", text: "Started", createdAtMs: 20 };
  const suffix = { id: "next", role: "assistant", text: "New Claude output", createdAtMs: 25 };
  const previous = { session: { ...summary, updatedAtMs: 110 }, activeTurnId: "turn-a", messages: [base, suffix] };
  const incoming = { session: summary, activeTurnId: "turn-a", messages: [base] };
  assert.deepEqual(retainObservedTranscriptTail(previous, incoming).messages, [base, suffix]);
  assert.deepEqual(retainObservedTranscriptTail(previous, { ...incoming, messages: [base, { ...suffix, text: "New Claude" }] }).messages, [base, suffix]);
  const edited = { ...incoming, session: { ...summary, updatedAtMs: 120 }, messages: [base, { ...suffix, text: "Edited reply" }] };
  assert.equal(retainObservedTranscriptTail(previous, edited), edited);
  const completed = { ...incoming, session: { ...summary, updatedAtMs: 120, status: "idle" }, terminalTurnId: "turn-a" };
  assert.equal(retainObservedTranscriptTail(previous, completed), completed);
  const newTurn = { ...incoming, activeTurnId: "turn-b" };
  assert.equal(retainObservedTranscriptTail(previous, newTurn), newTurn);
});

test("an idle snapshot retains an observed terminal tail with the same turn identity", () => {
  const session = { harness: "codex", id: "one", status: "idle", updatedAtMs: 120 };
  const prompt = { id: "prompt", role: "user", text: "Inspect the fixture", createdAtMs: 100 };
  const reply = { id: "reply", role: "assistant", phase: "final_answer", turnId: "turn-a", text: "Complete answer", createdAtMs: 110 };
  const previous = { session, terminalTurnId: "turn-a", messages: [prompt, reply] };
  const lagging = { session: { ...session, updatedAtMs: 125 }, terminalTurnId: "turn-a", messages: [prompt] };
  assert.deepEqual(retainObservedTranscriptTail(previous, lagging).messages, [prompt, reply]);
  assert.deepEqual(retainObservedTranscriptTail(previous, { ...lagging, messages: [] }).messages, [prompt, reply]);
  const previouslyActive = { ...previous, terminalTurnId: undefined, activeTurnId: "turn-a" };
  assert.deepEqual(retainObservedTranscriptTail(previouslyActive, lagging).messages, [prompt, reply]);
  const differentTurn = { ...lagging, terminalTurnId: "turn-b" };
  assert.equal(retainObservedTranscriptTail(previous, differentTurn), differentTurn);
  const olderTurn = { ...differentTurn, session: { ...session, updatedAtMs: 115 } };
  assert.equal(retainObservedTranscriptTail(previous, olderTurn).terminalTurnId, "turn-a");
  assert.deepEqual(retainObservedTranscriptTail(previous, olderTurn).messages, [prompt, reply]);
  const unlabeled = { ...previouslyActive, messages: [prompt, { ...reply, turnId: undefined }] };
  assert.equal(retainObservedTranscriptTail(unlabeled, lagging).messages.length, 2);
  const differentNativeId = { ...lagging, messages: [{ ...prompt, id: "native-prompt" }] };
  assert.deepEqual(retainObservedTranscriptTail(previous, differentNativeId).messages.map((item) => item.id),
    ["native-prompt", "reply"]);
  const settledWithoutTurn = { ...previous, terminalTurnId: undefined, messages: [prompt, { ...reply, turnId: undefined }] };
  assert.equal(retainObservedTranscriptTail(settledWithoutTurn, lagging).messages.length, 2);
  const corrected = { ...lagging, messages: [prompt, { ...reply, text: "Corrected answer" }] };
  assert.equal(retainObservedTranscriptTail(previous, corrected), corrected);
  const staleCachedReply = { ...reply, id: "old-cached-reply", createdAtMs: 90 };
  assert.equal(retainObservedTranscriptTail({ ...previous, messages: [prompt, reply, staleCachedReply] }, previous), previous);
});

test("a terminal event can promote the buffered reply from the exact same run", () => {
  const detail = { activeTurnId: "provisional", messages: [] };
  const event = { runId: "run", turnId: "native" };
  const live = { runId: "run", turnId: "provisional", text: "Latest stream text" };
  assert.equal(cacheCompletedTranscriptReply(detail, event, "native", live).messages[0].text, live.text);
  assert.equal(cacheCompletedTranscriptReply(detail, event, "native", { ...live, runId: "other" }), detail);
});

test("a blocked auxiliary request does not hold the session or directory", async () => {
  let finishOverview;
  const slowOverview = new Promise((resolve) => { finishOverview = resolve; });
  const published = [];
  const refresh = refreshSections([
    () => slowOverview,
    async () => { published.push("directory"); },
    async () => { published.push("session"); },
    () => { throw Error("skills are unavailable"); },
  ]);
  await Promise.resolve();
  assert.deepEqual(published, ["directory", "session"]);
  finishOverview("overview");
  const results = await refresh;
  assert.deepEqual(results.map((item) => item.status), ["fulfilled", "fulfilled", "fulfilled", "rejected"]);
});

test("cached Markdown is readable without starting attachment downloads", () => {
  const preview = renderMarkdown("**Title**\n\n![remote](https://example.com/image.png)\n\n![local](/api/media/test.png)", {
    cachePreview: true,
  });
  assert.match(preview, /<strong>Title<\/strong>/);
  assert.doesNotMatch(preview, /<img\b/);
});
