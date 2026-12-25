import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createAdapterRegistry } from "../server/adapters/registry.mjs";
import { createHubServer } from "../server/index.mjs";
import { openLocalWsClient } from "../server/lib/copilot-desktop-sync.mjs";
import {
  backfillRecentSessionsToDesktopDb,
  createCopilotDesktopSyncBridge,
  syncSessionToDesktopDb,
} from "../server/lib/copilot-desktop-sync.mjs";

function initDesktopDbFixture(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        container_kind TEXT NOT NULL DEFAULT 'repository'
          CHECK (container_kind IN ('folder', 'repository', 'collection')),
        main_repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL DEFAULT 'main',
        show_in_sidebar INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
      );
      CREATE TABLE project_checkouts (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        host_id TEXT NOT NULL,
        root_resource_uri TEXT NOT NULL,
        PRIMARY KEY (project_id, host_id)
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT,
        session_type TEXT NOT NULL DEFAULT 'workspace',
        model TEXT,
        reasoning_effort TEXT,
        is_running INTEGER NOT NULL DEFAULT 0,
        was_interrupted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        auto_approve INTEGER NOT NULL DEFAULT 1,
        execution_location TEXT NOT NULL DEFAULT 'local',
        title_source TEXT NOT NULL DEFAULT 'auto'
          CHECK (title_source IN ('auto', 'agent', 'user')),
        archived_at TEXT
      );
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        worktree_id TEXT,
        workspace_type TEXT NOT NULL CHECK (workspace_type IN ('worktree', 'branch', 'folder', 'cloud')),
        branch TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        session_id TEXT,
        source_path TEXT,
        host_id TEXT NOT NULL DEFAULT 'local',
        name_source TEXT NOT NULL DEFAULT 'auto'
          CHECK (name_source IN ('auto', 'agent', 'user')),
        is_initialized INTEGER NOT NULL DEFAULT 1
      );
    `);
  } finally {
    db.close();
  }
}

test('Copilot App WebSocket rejects an invalid handshake accept key', async () => {
  const server = http.createServer();
  server.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 101 Switching Protocols' + String.fromCharCode(13, 10) + 'Sec-WebSocket-Accept: invalid' + String.fromCharCode(13, 10, 13, 10)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const closed = await new Promise((resolve) => {
      openLocalWsClient({ port: server.address().port, onOpen: () => resolve('opened'), onClose: (event) => resolve(event.reason) });
    });
    assert.equal(closed, 'handshake_rejected');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Copilot App native detail preserves over 5000 events, steering IDs and terminal errors through HTTP', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-copilot-full-'));
  const home = path.join(root, 'copilot');
  const sid = '11111111-2222-4333-8444-555555555555';
  const dir = path.join(home, 'session-state', sid);
  fs.mkdirSync(dir, { recursive: true });
  const events = [];
  for (let i = 0; i < 5100; i++) events.push(JSON.stringify({ type: 'user.message', id: 'u-' + i, timestamp: new Date(1700000000000 + i).toISOString(), data: { interactionId: 'turn-' + i, content: 'fixture-' + i } }));
  events.push(JSON.stringify({ type: 'user.message', id: 'steer', timestamp: new Date(1700000052000).toISOString(), data: { delivery: 'steering', content: 'mid-turn fixture' } }));
  events.push(JSON.stringify({ type: 'assistant.reasoning', id: 'reason', timestamp: new Date(1700000052050).toISOString(), data: { content: 'fixture reasoning' } }));
  events.push(JSON.stringify({ type: 'assistant.message', id: 'answer', timestamp: new Date(1700000052100).toISOString(), data: { interactionId: 'turn-5099', messageId: 'answer', reasoningText: 'fixture reasoning', content: [{ type: 'text', text: 'final fixture' }] } }));
  events.push(JSON.stringify({ type: 'assistant.message', id: 'answer-repeat', timestamp: new Date(1700000052150).toISOString(), data: { interactionId: 'turn-5099', messageId: 'answer', content: 'final fixture' } }));
  events.push(JSON.stringify({ type: 'session.error', timestamp: new Date(1700000052200).toISOString(), data: { interactionId: 'turn-5099', message: 'fixture terminal failure' } }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.join(String.fromCharCode(10)));
  const config = { copilotHome: home, copilotStateDir: path.join(home, 'session-state'), stateDir: path.join(root, 'hub') };
  let hub;
  try {
    hub = await createHubServer({ host: '127.0.0.1', port: 0, noMdns: true, localOnly: true, dataDir: path.join(root, 'data'), memoryDir: path.join(root, 'memory'), workspaces: [root], memory: {}, discovery: {}, adapters: createAdapterRegistry({ config, discovery: {} }) });
    const response = await fetch(hub.url + '/api/sessions/copilot/' + sid + '?limit=all');
    assert.equal(response.status, 200);
    const detail = await response.json();
    assert.equal(detail.messages.length, 5103);
    assert.equal(detail.messages[0].text, 'fixture-0');
    assert.equal(detail.messages[5100].delivery, 'steering');
    assert.equal(detail.messages[5100].turnId, 'desktop:turn-5099');
    assert.equal(detail.messages[5101].role, 'reasoning');
    assert.equal(detail.messages[5101].text, 'fixture reasoning');
    assert.equal(detail.messages[5102].text, 'final fixture');
    assert.equal(detail.messages[5102].turnId, 'desktop:turn-5099');
    assert.equal(detail.terminalTurnStatus, 'error');
    assert.equal(detail.terminalError, 'fixture terminal failure');
    for (const sessionId of [undefined, sid, crypto.randomUUID()]) {
      const steerResponse = await fetch(hub.url + '/api/sessions/copilot/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, steer: true, prompt: '   ' }),
      });
      assert.equal(steerResponse.status, 409, 'an unmatched explicit steer never starts a new turn');
      assert.equal((await steerResponse.json()).code, 'COPILOT_ACTIVE_TURN_UNAVAILABLE');
    }
  } finally {
    if (hub) await hub.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Copilot Desktop disk watcher emits metadata changes for workspace.yaml without a transcript change', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-copilot-metadata-'));
  const home = path.join(root, 'copilot');
  const sid = '11111111-2222-4333-8444-555555555555';
  const stateDir = path.join(home, 'session-state');
  const sessionDir = path.join(stateDir, sid);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), 'name: initial\n');
  fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), '');
  const events = [];
  const bridge = createCopilotDesktopSyncBridge({ copilotHome: home, copilotStateDir: stateDir, onEvent: (event) => events.push(event) });
  try {
    bridge.start();
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), 'name: updated metadata\n');
    const deadline = Date.now() + 2500;
    while (!events.some((event) => event.type === 'desktop.metadata_changed' && event.sessionId === sid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const metadata = events.filter((event) => event.type === 'desktop.metadata_changed' && event.sessionId === sid);
    assert.equal(metadata.length, 1);
    assert.equal(metadata[0].source, 'disk_watch');
    assert.equal(events.some((event) => event.type === 'desktop.turn_activity' && event.sessionId === sid), false);
    fs.unlinkSync(path.join(sessionDir, 'workspace.yaml'));
    const deletedDeadline = Date.now() + 2500;
    while (events.filter((event) => event.type === 'desktop.metadata_changed' && event.sessionId === sid).length < 2 && Date.now() < deletedDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(events.filter((event) => event.type === 'desktop.metadata_changed' && event.sessionId === sid).length, 2);
  } finally {
    bridge.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function initSessionStoreFixture(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT,
        repository TEXT,
        branch TEXT,
        summary TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE turns (
        session_id TEXT,
        turn_index INTEGER,
        user_message TEXT,
        assistant_response TEXT,
        timestamp TEXT
      );
    `);
  } finally {
    db.close();
  }
}

function encodeServerWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 6 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let len = buffer[offset + 1] & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (offset + 8 > buffer.length) break;
      len = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    }
    const maskOffset = offset + headerLen;
    const dataOffset = maskOffset + (masked ? 4 : 0);
    if (dataOffset + len > buffer.length) break;
    const payload = Buffer.from(buffer.subarray(dataOffset, dataOffset + len));
    if (masked) {
      const mask = buffer.subarray(maskOffset, maskOffset + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    offset = dataOffset + len;
    if (opcode === 0x1) {
      messages.push(JSON.parse(payload.toString("utf8")));
    }
  }
  return { messages, rest: buffer.subarray(offset) };
}

test("syncSessionToDesktopDb and backfillRecentSessionsToDesktopDb register folder, git, and general_chat sessions while respecting CHECK constraints", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hh-copilot-sync-"));
  try {
    const dataDbPath = path.join(tmpHome, "data.db");
    const sessionStorePath = path.join(tmpHome, "session-store.db");
    initDesktopDbFixture(dataDbPath);
    initSessionStoreFixture(sessionStorePath);

    const folderDir = path.join(tmpHome, "Folder space project");
    fs.mkdirSync(folderDir, { recursive: true });
    const gitRepoDir = path.join(tmpHome, "git-repo");
    fs.mkdirSync(path.join(gitRepoDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(gitRepoDir, ".git", "HEAD"), "ref: refs/heads/feat/live-sync\n");
    const chatDir = path.join(tmpHome, "chats", "2026-12-15", "hub-demo");
    fs.mkdirSync(chatDir, { recursive: true });

    const folderSessionId = "1d5b4358-ef76-45b6-b373-b4471379b8d5";
    const legacyCliSessionId = "bbbbbbbb-1111-4222-8333-cccccccccccc";
    const gitSessionId = "2a6c5469-1111-4222-8333-c5582480c9e6";
    const chatSessionId = "589078b9-668e-4d2a-832c-da515e85cd7f";
    const probeSessionId = "77777777-8888-4999-aaaa-bbbbbbbbbbbb";
    const archivedSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const folderRes = syncSessionToDesktopDb({
      copilotHome: tmpHome,
      sessionId: folderSessionId,
      workDir: folderDir,
      title: "Folder workspace sync",
      model: "gpt-5",
      reasoningEffort: "high",
      isRunning: true,
      ensureStateDir: true,
      publishToDesktop: true,
    });
    assert.equal(folderRes.synced, true);
    assert.equal(folderRes.sessionType, "project");
    assert.equal(folderRes.containerKind, "folder");
    assert.equal(folderRes.isNewProject, true);

    // Follow-up turn without explicit title must preserve initial title
    const followUpRes = syncSessionToDesktopDb({
      copilotHome: tmpHome,
      sessionId: folderSessionId,
      workDir: folderDir,
      title: "",
      prompt: "Follow-up prompt on turn 2",
      isRunning: false,
      publishToDesktop: true,
    });
    assert.equal(followUpRes.synced, true);
    assert.equal(followUpRes.title, "Folder workspace sync");
    assert.equal(followUpRes.isNewProject, false);

    const gitRes = syncSessionToDesktopDb({
      copilotHome: tmpHome,
      sessionId: gitSessionId,
      workDir: gitRepoDir,
      title: "Git branch workspace sync",
      titleSource: "user",
      isRunning: false,
      ensureStateDir: true,
      publishToDesktop: true,
    });
    assert.equal(gitRes.synced, true);
    assert.equal(gitRes.sessionType, "project");

    const db = new DatabaseSync(dataDbPath);
    const nowSeed = new Date().toISOString();
    db.prepare(
      "INSERT INTO sessions (id, title, session_type, is_running, created_at, updated_at, archived_at) VALUES (?, ?, 'general_chat', 0, ?, ?, ?)"
    ).run(archivedSessionId, "Old archived", nowSeed, nowSeed, nowSeed);
    db.prepare(
      "INSERT INTO sessions (id, title, session_type, is_running, created_at, updated_at) VALUES (?, ?, 'cli_session', 0, ?, ?)"
    ).run(legacyCliSessionId, "Legacy CLI workspace", nowSeed, nowSeed);
    db.prepare(
      "INSERT INTO workspaces (id, project_id, workspace_type, branch, name, created_at, updated_at, session_id, source_path, host_id) VALUES (?, ?, 'folder', '', ?, ?, ?, ?, ?, 'local')"
    ).run(legacyCliSessionId, folderRes.projectId, "Legacy CLI workspace", nowSeed, nowSeed, legacyCliSessionId, fs.realpathSync(folderDir));
    db.close();

    for (const [sid, cwd, text] of [
      [chatSessionId, chatDir, "Hello from general chat"],
      [probeSessionId, chatDir, "Respond with exactly COPILOT_OK"],
      [archivedSessionId, chatDir, "Archived prompt"],
    ]) {
      const sdir = path.join(tmpHome, "session-state", sid);
      fs.mkdirSync(sdir, { recursive: true });
      fs.writeFileSync(path.join(sdir, "workspace.yaml"), `id: ${sid}\ncwd: ${cwd}\nclient_name: github/cli\n`);
      fs.writeFileSync(path.join(sdir, "events.jsonl"), JSON.stringify({ type: "user.message", data: { content: text } }) + "\n");
    }
    const sdb = new DatabaseSync(sessionStorePath);
    const nowIso = new Date().toISOString();
    sdb.prepare("INSERT INTO sessions (id, cwd, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(chatSessionId, chatDir, "General chat session", nowIso, nowIso);
    sdb.prepare("INSERT INTO sessions (id, cwd, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(probeSessionId, chatDir, "", nowIso, nowIso);
    sdb.prepare("INSERT INTO turns VALUES (?, 1, ?, 'COPILOT_OK', ?)")
      .run(probeSessionId, "Respond with exactly COPILOT_OK", nowIso);
    sdb.prepare("INSERT INTO sessions (id, cwd, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(archivedSessionId, chatDir, "Archived session", nowIso, nowIso);
    sdb.close();

    const storeBytesBefore = fs.readFileSync(sessionStorePath);
    const bf = backfillRecentSessionsToDesktopDb({ copilotHome: tmpHome });
    assert.equal(bf.syncedCount, 1);
    assert.ok(bf.repairedCount >= 1);
    assert.deepEqual(fs.readFileSync(sessionStorePath), storeBytesBefore, "session-store.db must remain untouched");

    const checkDb = new DatabaseSync(dataDbPath, { readOnly: true });
    const folderProject = checkDb.prepare("SELECT * FROM projects WHERE main_repo_path = ?").get(fs.realpathSync(folderDir));
    assert.equal(folderProject.container_kind, "folder");
    const folderCheckout = checkDb.prepare("SELECT * FROM project_checkouts WHERE project_id = ? AND host_id = 'local'").get(folderProject.id);
    assert.ok(folderCheckout?.root_resource_uri?.startsWith("file:///"));
    assert.ok(folderCheckout.root_resource_uri.includes("Folder%20space%20project"));
    const folderWs = checkDb.prepare("SELECT * FROM workspaces WHERE session_id = ?").get(folderSessionId);
    assert.equal(folderWs.workspace_type, "folder");
    assert.equal(folderWs.name, "Folder workspace sync");
    const legacyRow = checkDb.prepare("SELECT session_type FROM sessions WHERE id = ?").get(legacyCliSessionId);
    assert.equal(legacyRow.session_type, "project", "legacy cli_session workspace must be upgraded to project");

    const gitProject = checkDb.prepare("SELECT * FROM projects WHERE main_repo_path = ?").get(fs.realpathSync(gitRepoDir));
    assert.equal(gitProject.container_kind, "repository");
    const gitCheckout = checkDb.prepare("SELECT * FROM project_checkouts WHERE project_id = ? AND host_id = 'local'").get(gitProject.id);
    assert.ok(gitCheckout?.root_resource_uri?.startsWith("file:///"));
    const gitWs = checkDb.prepare("SELECT * FROM workspaces WHERE session_id = ?").get(gitSessionId);
    assert.equal(gitWs.workspace_type, "branch");
    assert.equal(gitWs.branch, "feat/live-sync");
    const gitSession = checkDb.prepare("SELECT title_source, session_type FROM sessions WHERE id = ?").get(gitSessionId);
    assert.equal(gitSession.title_source, "user");
    assert.equal(gitSession.session_type, "project");

    const chatRow = checkDb.prepare("SELECT * FROM sessions WHERE id = ?").get(chatSessionId);
    assert.equal(chatRow.session_type, "general_chat");
    assert.equal(checkDb.prepare("SELECT * FROM workspaces WHERE session_id = ?").get(chatSessionId), undefined);
    assert.equal(checkDb.prepare("SELECT * FROM sessions WHERE id = ?").get(probeSessionId), undefined);
    assert.ok(checkDb.prepare("SELECT archived_at FROM sessions WHERE id = ?").get(archivedSessionId).archived_at);
    checkDb.close();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Copilot adapter + Hub server deliver >260 steps (>2MB events.jsonl) intact and sync live Desktop WS events + abort_session", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hh-copilot-e2e-"));
  const tmpHome = path.join(tmpRoot, "copilot-home");
  const hubDataDir = path.join(tmpRoot, "hub-data");
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(hubDataDir, { recursive: true });
  initDesktopDbFixture(path.join(tmpHome, "data.db"));

  const sockets = new Set();
  const receivedClientMsgs = [];
  const token = "fixture-ws-token-98765";
  const wsServer = http.createServer();
  const upgradeUrls = [];

  wsServer.on("upgrade", (req, socket) => {
    upgradeUrls.push(req.url);
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodeMaskedClientFrames(buf);
      buf = decoded.rest;
      receivedClientMsgs.push(...decoded.messages);
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
  const wsPort = wsServer.address().port;
  fs.mkdirSync(path.join(tmpHome, "run"), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, "run", "ws.port"), `${wsPort}\n${process.pid}\n`);
  fs.writeFileSync(path.join(tmpHome, "run", "ws.token"), `${token}\n${process.pid}\n`);

  const longSessionId = "9975a073-ba99-4b81-97ba-bd2d3bc66438";
  const sessionDir = path.join(tmpHome, "session-state", longSessionId);
  fs.mkdirSync(sessionDir, { recursive: true });

  // Build a >2.1MB events.jsonl with 280 tool steps + reasoning + initial session.start metadata
  const pad = "x".repeat(8000);
  const baseMs = Date.parse("2026-12-15T10:00:00.000Z");
  const lines = [
    JSON.stringify({
      type: "session.start",
      timestamp: new Date(baseMs).toISOString(),
      data: { sessionId: longSessionId, cwd: tmpRoot, selectedModel: "gpt-5.4", reasoningEffort: "high" },
    }),
    JSON.stringify({
      type: "user.message",
      id: "u-initial",
      timestamp: new Date(baseMs + 100).toISOString(),
      data: { interactionId: "turn-long-1", content: "Run 280 verification steps end to end" },
    }),
  ];
  for (let i = 1; i <= 280; i += 1) {
    const tcId = `call_${i}`;
    lines.push(JSON.stringify({
      type: "assistant.message",
      id: `a-${i}`,
      timestamp: new Date(baseMs + i * 1000).toISOString(),
      data: {
        reasoningText: i % 20 === 0 ? `Checking batch ${i}` : "",
        content: i % 40 === 0 ? `Completed milestone ${i}` : "",
        toolRequests: [{ toolCallId: tcId, name: "bash", arguments: { step: i, payload: pad } }],
      },
    }));
    lines.push(JSON.stringify({
      type: "tool.execution_complete",
      id: `tc-${i}`,
      timestamp: new Date(baseMs + i * 1000 + 400).toISOString(),
      data: { toolCallId: tcId, success: true, result: { content: `step-${i}-ok` } },
    }));
  }
  lines.push(JSON.stringify({
    type: "assistant.message",
    id: "a-final",
    timestamp: new Date(baseMs + 300_000).toISOString(),
    data: { content: "All 280 steps completed without truncation.", toolRequests: [] },
  }));
  const evFile = path.join(sessionDir, "events.jsonl");
  fs.writeFileSync(evFile, lines.join("\n") + "\n");
  let hub = null;
  const adapter = createCopilotAdapter({
    config: {
      copilotHome: tmpHome,
      copilotStateDir: path.join(tmpHome, "session-state"),
      stateDir: hubDataDir,
      copilotObserverPollMs: 500,
    },
  });
  const observedEvents = [];

  try {
    assert.ok(fs.statSync(evFile).size > 2_000_000, "fixture events.jsonl must exceed legacy 1.5MB cap");
    const config = {
      copilotHome: tmpHome,
      copilotStateDir: path.join(tmpHome, "session-state"),
      stateDir: hubDataDir,
      copilotObserverPollMs: 500,
    };
    hub = await createHubServer({
      host: "127.0.0.1",
      port: 0,
      noMdns: true,
      localOnly: true,
      dataDir: hubDataDir,
      workspaces: [tmpRoot],
      memory: {},
      discovery: {},
      adapters: createAdapterRegistry({ config, discovery: {} }),
    });
    adapter.startObserver({
      shouldPoll: () => true,
      onEvent: (evt) => observedEvents.push(evt),
    });

    const deadline = Date.now() + 3000;
    while (sockets.size === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(sockets.size >= 1, "observer should connect to local Copilot App WebSocket");
    assert.ok(upgradeUrls[0].includes("observer=1"));
    const connectedDeadline = Date.now() + 1500;
    while (!observedEvents.some((e) => e.type === "desktop.connection_changed" && e.online) && Date.now() < connectedDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(adapter.getDescriptor().desktopOnline, true);
    assert.equal(adapter.getDescriptor().desktopAvailable, true);

    // Verify >160/200 steps and >1.5MB head+tail metadata preserved via HTTP API
    const detailRes = await fetch(`${hub.url}/api/sessions/copilot/${longSessionId}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.session.model, "gpt-5.4", "head session.start model must not be lost past 1.5MB");
    assert.equal(detail.session.reasoningEffort, "high");
    assert.ok(detail.messages.length > 280, `expected >280 messages, got ${detail.messages.length}`);
    assert.equal(detail.session.stepCount, detail.messages.length);
    assert.equal(detail.messages[0].text, "Run 280 verification steps end to end");
    assert.equal(detail.messages.at(-1).text, "All 280 steps completed without truncation.");
    assert.ok(detail.messages.some((m) => m.role === "tool" && m.title === "bash" && m.text.includes("step-280-ok")));
    assert.ok(detail.messages.some((m) => m.role === "reasoning" && m.text.includes("Checking batch 20")));

    // Broadcast live running activity from mock Copilot Desktop App over WS
    for (const sock of sockets) {
      sock.write(encodeServerWsTextFrame(JSON.stringify({
        type: "session_activity",
        session_id: longSessionId,
        activity: { phase: "running", activeSubagentCount: 1 },
      })));
    }
    const evDeadline = Date.now() + 2500;
    while (
      !observedEvents.some((e) => e.type === "session.updated" && e.sessionId === longSessionId && e.session?.status === "running") &&
      Date.now() < evDeadline
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(
      observedEvents.some((e) => e.type === "session.updated" && e.sessionId === longSessionId && e.session?.status === "running"),
      "Copilot App WS activity must emit live session.updated running state"
    );
    assert.ok(
      observedEvents.some((e) => e.type === "session.native.updated" && e.sessionId === longSessionId),
      "Copilot App WS activity must emit session.native.updated"
    );

    const runningDetail = await adapter.getSessionDetail(longSessionId, { limit: 5 });
    assert.equal(runningDetail.externalTurn, true);
    assert.equal(runningDetail.canInterrupt, true);
    const retiredEvents = observedEvents.length;
    for (const sock of sockets) {
      sock.write(encodeServerWsTextFrame(JSON.stringify({ type: 'session_runtime_retired', session_id: longSessionId })));
    }
    const retiredDeadline = Date.now() + 2000;
    while (!observedEvents.slice(retiredEvents).some((event) => event.type === 'session.updated' && event.sessionId === longSessionId && event.session?.status === 'idle') && Date.now() < retiredDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(observedEvents.slice(retiredEvents).some((event) => event.type === 'session.updated' && event.sessionId === longSessionId && event.session?.status === 'idle'));
    assert.notEqual((await adapter.getSessionDetail(longSessionId, { limit: 5 })).externalTurn, true);
    for (const sock of sockets) {
      sock.write(encodeServerWsTextFrame(JSON.stringify({ type: 'session_activity', session_id: longSessionId, activity: { phase: 'running' } })));
    }
    const resumedDeadline = Date.now() + 2000;
    while (!(await adapter.getSessionDetail(longSessionId, { limit: 5 })).externalTurn && Date.now() < resumedDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal((await adapter.getSessionDetail(longSessionId, { limit: 5 })).externalTurn, true);

    // Interrupt external Desktop session via native App WS fallback (without extension socket)
    const abortRes = await adapter.interruptTurn({ sessionId: longSessionId });
    assert.equal(abortRes.ok, true);
    const msgDeadline = Date.now() + 2000;
    while (!receivedClientMsgs.some((m) => m.type === "abort_session" && m.session_id === longSessionId) && Date.now() < msgDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(receivedClientMsgs.some((m) => m.type === "abort_session" && m.session_id === longSessionId));

    // Mock Copilot Desktop App acknowledges abort by broadcasting settled activity
    for (const sock of sockets) {
      sock.write(encodeServerWsTextFrame(JSON.stringify({
        type: "session_activity",
        session_id: longSessionId,
        activity: { phase: "settled", activeSubagentCount: 0 },
      })));
    }
    const settleDeadline = Date.now() + 2000;
    while (
      (await adapter.getSessionDetail(longSessionId, { limit: 5 })).externalTurn === true &&
      Date.now() < settleDeadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // Rename triggers live broadcast refresh over WS and updates data.db
    syncSessionToDesktopDb({
      copilotHome: tmpHome,
      sessionId: longSessionId,
      workDir: tmpRoot,
      title: "Initial title",
      publishToDesktop: true,
    });
    const renameRes = await adapter.renameSession(longSessionId, "Renamed across Desktop & Hub");
    assert.equal(renameRes.ok, true);
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(
      receivedClientMsgs.some(
        (m) => m.type === "create_repository_from_folder" && m.open_session === false
      ),
      "workspace refresh must broadcast create_repository_from_folder with open_session: false"
    );
    assert.ok(
      receivedClientMsgs.some(
        (m) => m.type === "rename_workspace" && m.name === "Renamed across Desktop & Hub"
      ),
      "workspace rename must broadcast rename_workspace"
    );

    const deleteRes = await adapter.deleteSession(longSessionId);
    assert.equal(deleteRes.ok, true);
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(
      receivedClientMsgs.some(
        (m) => m.type === "archive_workspace" && m.workspace_id === longSessionId
      ),
      "workspace delete must broadcast archive_workspace"
    );

    // Verify web/app.js requests limit=all and preserves open <details class="step-details">
    const appSrc = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    assert.ok(appSrc.includes('"?limit=all"'));
    assert.ok(appSrc.includes("openStepIds"));
    adapter.stopObserver();
    assert.equal(adapter.getDescriptor().desktopOnline, false);
    assert.ok(observedEvents.some((e) => e.type === "desktop.connection_changed" && e.online === false));
  } finally {
    adapter.stopObserver();
    if (hub) await hub.stop();
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => wsServer.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("copilot-desktop-sync supports camelCase msg.sessionId for session WS events", () => {
  const src = fs.readFileSync(new URL("../server/lib/copilot-desktop-sync.mjs", import.meta.url), "utf8");
  assert.match(src, /const sid = String\(msg\.session_id \|\| msg\.sessionId \|\| msg\.session\?\.id \|\| ""\)\.toLowerCase\(\);/);
});
