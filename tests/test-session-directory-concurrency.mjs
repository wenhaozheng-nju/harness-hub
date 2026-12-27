import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubServer } from "../server/index.mjs";

test("concurrent bootstrap and directory share one read, and a session update retires that read", { timeout: 8000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-directory-"));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const session = { id: "history", harness: "codex", title: "Original native title", status: "idle", updatedAtMs: 1 };
  let scans = 0;
  const queries = [];
  const snapshot = { localHarnesses: [], lanPeers: [] };
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, demo: true, noMdns: true, localOnly: true,
    dataDir: path.join(root, "data"), memoryDir: path.join(root, "memory"),
    workspaces: [root],
    discovery: { discoverAll: async () => snapshot },
    memory: { getOverview: async () => ({ stats: {} }) },
    getSubscriptions: async () => ({}),
    adapters: {
      getAdapter: () => null,
      listAdapters: () => [],
      listModels: async () => ({}),
      listSessions: async (query) => {
        queries.push(query);
        const rows = [{ ...session }];
        if (++scans === 1) {
          entered.resolve();
          await release.promise;
        }
        return rows;
      },
    },
  });
  t.after(async () => {
    release.resolve();
    await hub.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const get = (route) => fetch(hub.url + route, { signal: AbortSignal.timeout(3000) });
  const json = async (route) => {
    const response = await get(route);
    assert.equal(response.status, 200);
    return response.json();
  };
  const bootstrap = json("/api/bootstrap");
  void bootstrap.catch(() => {});
  await entered.promise;
  const peersEntered = Promise.withResolvers();
  let remainingPeers = 5;
  hub.server.on("request", (request) => {
    if (request.url === "/api/sessions" && --remainingPeers === 0) peersEntered.resolve();
  });
  const peers = Promise.all(Array.from({ length: 5 }, () => json("/api/sessions")));
  void peers.catch(() => {});
  await peersEntered.promise;
  const stream = await get("/api/events?format=console");
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  try {
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /"type":"connected"/);
  } finally {
    await reader.cancel();
  }
  assert.equal(scans, 1, "bootstrap and directory must share a pending native scan");

  session.title = "Fresh native title";
  assert.equal((await json("/api/sessions?fresh=1")).sessions[0].title, session.title);
  assert.equal(queries.at(-1).fresh, true);
  session.title = "Updated native title";
  hub.broadcastEvent({ type: "session.updated", session });
  const after = await json("/api/bootstrap");
  assert.equal(after.sessions[0].title, session.title);
  assert.equal(scans, 3);
  release.resolve();
  assert.equal((await bootstrap).sessions[0].title, "Original native title");
  for (const result of await peers) assert.equal(result.sessions[0].title, "Original native title");
  assert.equal((await json("/api/bootstrap")).sessions[0].title, session.title);
  assert.equal(scans, 3, "a late read cannot overwrite the new bootstrap cache");
});
