import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createHubServer } from "../server/index.mjs";

test("handoff and relay carry the source worktree within its filesystem host", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hub-cross-workspace-")));
  const worktree = path.join(root, "copilot-worktree");
  const destination = path.join(root, "destination");
  const removed = path.join(root, "removed");
  await Promise.all([fs.mkdir(worktree), fs.mkdir(destination)]);
  const remoteCwd = "C:\\work\\copilot-worktree";
  const sources = new Map([
    ["copilot/source", { cwd: "fixture/repo", projectCwd: worktree, projectId: "source-project-id" }],
    ["copilot/removed", { cwd: "fixture/removed", projectCwd: removed }],
    ["remote:node-a:copilot/source", { cwd: "fixture/repo", projectCwd: remoteCwd }],
  ]);
  const launches = [];
  const adapters = {
    getAdapter: () => ({}),
    listAdapters: () => [],
    getSessionDetail(harness, id) {
      const source = sources.get(`${harness}/${id}`);
      if (!source) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
      return { session: { ...source, id, harness, title: id }, messages: [] };
    },
    async startTurn(harness, options) {
      launches.push({ harness, ...options });
      return { sessionId: options.sessionId || `target-${launches.length}`, reply: "Fixture complete" };
    },
  };
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, demo: true, discovery: {}, adapters, memory: {}, noMdns: true,
    dataDir: path.join(root, "data"), memoryDir: path.join(root, "memory"), workspaces: [root, destination],
  });
  t.after(async () => {
    await hub.stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  const send = async (endpoint, options = {}, expectedStatus = 200) => {
    const before = launches.length;
    const res = await fetch(`${hub.url}/api/cross-harness/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({
        fromHarness: "copilot", fromSessionId: "source", toHarness: "codex", prompt: "Read fixture", wait: true,
        ...options,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    const result = await res.json();
    assert.equal(res.status, expectedStatus, result.error);
    if (endpoint.endsWith("/preview") || expectedStatus !== 200) {
      assert.equal(launches.length, before);
      return result;
    }
    assert.equal(launches.length, before + 1);
    if (endpoint === "relay") assert.equal(result.reply, "Fixture complete");
    return launches.at(-1);
  };

  const preview = await send("handoff/preview");
  assert.equal(preview.sourceCwd, worktree);
  for (const endpoint of ["handoff", "relay"]) {
    const inherited = await send(endpoint);
    assert.equal(inherited.cwd, worktree);
    assert.equal(inherited.projectId, undefined);
    assert.equal((await send(endpoint, { cwd: "fixture/repo" })).cwd, worktree);
    assert.equal((await send(endpoint, { cwd: destination })).cwd, destination);
    const explicitProject = await send(endpoint, { projectId: destination });
    assert.equal(explicitProject.cwd, destination);
    assert.equal(explicitProject.projectId, destination);
    const mismatch = await send(endpoint, { cwd: worktree, projectId: destination }, 400);
    assert.match(mismatch.error, /does not belong to the destination workspace ID/);
    const missing = await send(endpoint, { fromSessionId: "removed" }, 400);
    assert.match(missing.error, /working directory is unavailable/);
    await send(endpoint, { projectId: "source-project-id" }, 400);

    const remoteSource = { fromHarness: "remote:node-a:copilot" };
    const sameNode = await send(endpoint, { ...remoteSource, toHarness: "remote:node-a:codex" });
    assert.equal(sameNode.cwd, remoteCwd);
    const otherNode = await send(endpoint, { ...remoteSource, toHarness: "remote:node-b:codex", cwd: remoteCwd });
    assert.equal(otherNode.cwd, undefined);
    assert.equal((await send(endpoint, { ...remoteSource, cwd: remoteCwd })).cwd, root);
    assert.equal((await send(endpoint, { toHarness: "remote:node-a:codex", cwd: worktree })).cwd, undefined);
  }

  const resumed = await send("relay", { toSessionId: "existing", cwd: worktree, projectId: destination });
  assert.equal(resumed.sessionId, "existing");
  assert.equal(resumed.cwd, undefined);
  assert.equal(resumed.projectId, undefined);
});

test("Copilot Desktop detail resolves the worktree behind a chat staging directory", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hub-copilot-workspace-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const nativeId = "copilot-desktop-workspace";
  const home = path.join(root, "copilot");
  const stateDir = path.join(home, "session-state");
  const sessionDir = path.join(stateDir, nativeId);
  const chatCwd = path.join(home, "chats", nativeId);
  const worktree = path.join(root, "worktree");
  await Promise.all([sessionDir, chatCwd, worktree].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(path.join(sessionDir, "workspace.yaml"), `cwd: ${chatCwd}\n`);
  await fs.writeFile(path.join(sessionDir, "events.jsonl"), JSON.stringify({
    type: "user.message", timestamp: new Date().toISOString(), data: { cwd: chatCwd, content: "Check workspace" },
  }) + "\n");
  const db = new DatabaseSync(path.join(home, "data.db"));
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at TEXT);
      CREATE TABLE workspaces (session_id TEXT, worktree_id TEXT, source_path TEXT);
      CREATE TABLE worktrees (id TEXT, path TEXT);`);
    db.prepare("INSERT INTO sessions VALUES (?, 'Desktop worktree', ?)").run(nativeId, new Date().toISOString());
    db.prepare("INSERT INTO workspaces VALUES (?, 'worktree', ?)").run(nativeId, root);
    db.prepare("INSERT INTO worktrees VALUES ('worktree', ?)").run(worktree);
  } finally {
    db.close();
  }
  const copilot = createCopilotAdapter({ config: { dataDir: root, stateDir: root, copilotHome: home,
    copilotStateDir: stateDir, allowedRoots: [root] } });
  t.after(() => copilot.stopObserver());
  const detail = await copilot.getSessionDetail(nativeId);
  assert.equal(detail.session.cwd, chatCwd);
  assert.equal(detail.session.projectCwd, worktree);
});
