import assert from "node:assert/strict";
import test from "node:test";
import {
  clearTranscriptPreview,
  readTranscriptPreview,
  refreshSections,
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
  assert.deepEqual(hit.messages, [{ role: "user", text: "same prompt" }, { role: "assistant", text: "complete reply" }]);
  assert.equal(hit.liveRun, undefined);
  assert.equal(readTranscriptPreview(cache, "other", "codex:local", time), null);
  assert.equal(readTranscriptPreview(cache, "", "codex:local", time), null);
  assert.equal(readTranscriptPreview(cache, "test", "codex:different", time), null);
  assert.equal(readTranscriptPreview(cache, "test", "codex:local", time + 86_400_001), null);
  assert.equal(readTranscriptPreview(storage(), "test", "codex:local", time), null);
  clearTranscriptPreview(cache);
  assert.equal(readTranscriptPreview(cache, "test", "codex:local", time), null);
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
