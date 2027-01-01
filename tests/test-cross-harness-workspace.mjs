import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createHubServer } from "../server/index.mjs";
import { rankExistingSessions, validateAndNormalizeRoutingDecision } from "../server/lib/unified-assistant.mjs";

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
    listSessions: async () => [
      { id: "source", harness: "copilot", ...sources.get("copilot/source") },
      { id: "neighbor", harness: "claude", cwd: worktree + "-sibling" },
    ],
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
  const listed = await fetch(`${hub.url}/api/sessions?${new URLSearchParams({ cwd: worktree, limit: "1" })}`);
  assert.equal(listed.status, 200);
  const { sessions } = await listed.json();
  assert.deepEqual(sessions.map(({ id, projectCwd, projectName }) => ({ id, projectCwd, projectName })), [
    { id: "source", projectCwd: worktree, projectName: path.basename(worktree) },
  ]);
  const continueCopilot = (cwd) => fetch(`${hub.url}/api/sessions/copilot/send`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify({ sessionId: "source", cwd, prompt: "Read fixture" }),
  });
  const direct = await continueCopilot("fixture/repo");
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).cwd, worktree);
  assert.equal(launches.at(-1).cwd, worktree);
  const beforeConflict = launches.length;
  assert.equal((await continueCopilot(destination)).status, 409);
  assert.equal(launches.length, beforeConflict);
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

test("Copilot uses its Desktop worktree for directory, detail and native continuation", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hub-copilot-workspace-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const nativeId = "copilot-desktop-workspace";
  const home = path.join(root, "copilot");
  const stateDir = path.join(home, "session-state");
  const sessionDir = path.join(stateDir, nativeId);
  const chatCwd = path.join(home, "chats", nativeId);
  const worktree = path.join(root, "worktree");
  const hubSessions = path.join(root, "sessions", "copilot");
  const copilotBin = path.join(root, "copilot-fixture");
  await Promise.all([sessionDir, chatCwd, worktree, hubSessions].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(path.join(sessionDir, "workspace.yaml"), `cwd: ${chatCwd}\n`);
  await fs.writeFile(path.join(sessionDir, "events.jsonl"), JSON.stringify({
    type: "user.message", timestamp: new Date().toISOString(), data: { cwd: chatCwd, content: "Check workspace" },
  }) + "\n");
  await fs.writeFile(copilotBin, `#!${process.execPath}
const readline = require("node:readline");
if (!process.argv.includes("--acp")) process.exit(0);
let loaded;
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (method === "session/load") loaded = params;
  if (method === "session/prompt") {
    send({ method: "session/update", params: { update: {
      sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify({ cwd: process.cwd(), loaded }) }
    } } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ id, result: {} });
});
`, { mode: 0o700 });
  const db = new DatabaseSync(path.join(home, "data.db"));
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at TEXT, archived_at TEXT);
      CREATE TABLE workspaces (session_id TEXT, worktree_id TEXT, source_path TEXT);
      CREATE TABLE worktrees (id TEXT, path TEXT);`);
  db.prepare("INSERT INTO sessions VALUES (?, 'Desktop worktree', ?, NULL)").run(nativeId, new Date().toISOString());
  db.prepare("INSERT INTO workspaces VALUES (?, 'worktree', ?)").run(nativeId, root);
  db.prepare("INSERT INTO worktrees VALUES ('worktree', ?)").run(worktree);
  const copilot = createCopilotAdapter({ config: { dataDir: root, stateDir: root, copilotHome: home,
    copilotStateDir: stateDir, copilotBin, copilotPreferAcp: true, allowedRoots: [root] } });
  t.after(() => copilot.stopObserver());
  const detail = await copilot.getSessionDetail(nativeId);
  assert.equal(detail.session.cwd, chatCwd);
  assert.equal(detail.session.projectCwd, worktree);
  assert.equal((await copilot.listSessions({ search: worktree }))[0]?.projectCwd, worktree);

  const resumed = await copilot.startTurn({ sessionId: nativeId, prompt: "Report fixture workspace" });
  const receipt = JSON.parse(resumed.reply);
  assert.equal(resumed.sessionId, nativeId);
  assert.equal(receipt.loaded.sessionId, nativeId);
  assert.equal(receipt.loaded.cwd, worktree);
  assert.equal(receipt.cwd, worktree);
  await assert.rejects(copilot.startTurn({ sessionId: nativeId, cwd: root, prompt: "Report fixture workspace" }), { statusCode: 409 });

  const alias = "old-hub-id";
  await fs.writeFile(path.join(hubSessions, `${alias}.json`), JSON.stringify({
    cliSessionId: nativeId, session: { ...detail.session, id: alias }, messages: [],
  }));
  db.prepare("UPDATE sessions SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), nativeId);
  assert.equal((await copilot.listSessions()).some((session) => [alias, nativeId].includes(session.id)), false);
  const archived = await copilot.getSessionDetail(alias);
  assert.equal(archived.session.archived, true);
  assert.equal(archived.canReply, false);
  await assert.rejects(copilot.startTurn({ sessionId: alias, prompt: "Report fixture workspace" }), { statusCode: 409 });
});

test("assistant rejects cross-workspace reuse and retains exact native sessions", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hub-assistant-workspace-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requested = path.join(root, "target-project");
  const different = path.join(root, "other", "target-project");
  const alias = path.join(root, "worktree-link");
  await Promise.all([requested, different].map((cwd) => fs.mkdir(cwd, { recursive: true })));
  await fs.symlink(requested, alias, "junction");
  const matching = { id: "wanted", harness: "copilot", title: "Check queue", cwd: path.join(root, "staging"), projectCwd: alias };
  const wrong = { ...matching, id: "wrong", title: "Fix queue in target-project", projectCwd: different, updatedAtMs: Date.now() };
  const candidates = rankExistingSessions({
    prompt: "Fix queue in target-project", workspaceCwd: requested,
    sessions: [wrong, matching, { ...matching, id: "archived", archived: true }],
  });
  assert.deepEqual(candidates.map((session) => session.sessionId), [matching.id]);

  const route = ({ prompt, target = wrong, workspaces = [requested] }) => validateAndNormalizeRoutingDecision({
    prompt,
    workspaces,
    rawDecision: { action: "continue_session", harness: "copilot", targetSessionId: target.id },
    adapters: [{ id: "copilot", name: "Copilot", available: true }],
    candidates: [{ sessionId: target.id, harness: target.harness, cwd: target.projectCwd }],
  });
  for (const prompt of ["Fix queue in target-project", `Fix queue in workspace: ${requested}`]) {
    const fresh = route({ prompt });
    assert.equal(fresh.action, "create_session");
    assert.equal(fresh.projectCwd, requested);
    const continued = route({ prompt, target: matching });
    assert.equal(continued.action, "continue_session");
    assert.equal(continued.targetSessionId, matching.id);
  }
  const removed = path.join(root, "deleted");
  assert.throws(() => route({ prompt: `Fix queue in workspace: ${removed}` }), { statusCode: 422 });
});
