import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";

test("large Copilot transcripts preserve the bounded directory and full detail off the main thread", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hh-copilot-events-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const id = "10000000-0000-4000-8000-000000000001";
  const copilotHome = path.join(root, "copilot");
  const directory = path.join(copilotHome, "session-state", id);
  const filename = path.join(directory, "events.jsonl");
  const when = Date.now() - 3_600_000;
  const event = (type, id, data, offset = 0) => JSON.stringify({
    type, id, data, timestamp: new Date(when + offset).toISOString(),
  }) + "\n";
  const padding = event("fixture.padding", "padding", { content: "snapshot ".repeat(10) });
  const chunk = padding.repeat(Math.ceil(1024 * 1024 / padding.length));
  await fs.mkdir(directory, { recursive: true });
  const file = await fs.open(filename, "w");
  try {
    await file.write(event("user.message", "head", { content: "Original question" }));
    for (let i = 0; i < 10; i++) await file.write(chunk);
    await file.write(event("assistant.message", "middle", { content: "Middle answer" }, 100));
    for (let i = 0; i < 39; i++) await file.write(chunk);
    await file.write(event("assistant.message", "tail", { content: "Latest answer" }, 200));
  } finally {
    await file.close();
  }

  const adapter = createCopilotAdapter({ config: { copilotHome, stateDir: path.join(root, "hub") } });
  const resolvedFilename = await fs.realpath(filename);
  const realOpen = fs.open;
  let eventOpensOnMainThread = 0;
  t.mock.method(fs, "open", (candidate, ...options) => {
    if (candidate === filename || candidate === resolvedFilename) eventOpensOnMainThread++;
    return realOpen(candidate, ...options);
  });
  let longestTick = 0;
  let tickAt = performance.now();
  const monitor = setInterval(() => {
    const now = performance.now();
    longestTick = Math.max(longestTick, now - tickAt);
    tickAt = now;
  }, 5);
  t.after(() => clearInterval(monitor));
  const [directoryRows, detail, concurrentDetail] = await Promise.all([
    adapter.listSessions({ limit: 10 }),
    adapter.getSessionDetail(id),
    adapter.getSessionDetail(id),
  ]);
  assert.equal(directoryRows.find((row) => row.id === id)?.stepCount, 2);
  assert.deepEqual(detail.messages.map((message) => message.id), ["head", "middle", "tail"]);
  assert.deepEqual(concurrentDetail, detail);

  await fs.appendFile(filename, event("assistant.message", "new", { content: "New answer after reopen" }, 300));
  const updatedDirectory = await adapter.listSessions({ limit: 10 });
  const reopened = await adapter.getSessionDetail(id);
  await new Promise((resolve) => setTimeout(resolve, 10));
  t.diagnostic(`Main-thread event file opens: ${eventOpensOnMainThread}; longest 5ms timer interval: ${longestTick.toFixed(1)} ms`);
  assert.equal(updatedDirectory.find((row) => row.id === id)?.preview, "New answer after reopen");
  assert.equal(reopened.messages.at(-1)?.text, "New answer after reopen");
  assert.equal(eventOpensOnMainThread, 0);
});
