import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createOpenClawAdapter } from "../server/adapters/openclaw.mjs";
import { createAdapterRegistry } from "../server/adapters/registry.mjs";
import { createHubServer } from "../server/index.mjs";

const PLATFORM_MOD_URL = new URL("../server/lib/platform.mjs", import.meta.url).href;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-native-"));
  const cli = path.join(root, "fixture.mjs");
  const signalFile = path.join(root, "release");
  t.after(async () => {
    await fs.writeFile(signalFile, "").catch(() => {});
    await fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
  });
  async function writeCli(help, body) {
    await fs.writeFile(cli, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from ${JSON.stringify(PLATFORM_MOD_URL)};
const root = ${JSON.stringify(root)};
const release = ${JSON.stringify(signalFile)};
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log(${JSON.stringify(help)}); process.exit(0); }
${body}
let finished = false;
let poll;
const finish = (watcher) => {
  if (finished) return;
  finished = true;
  if (poll) clearInterval(poll);
  if (watcher) watcher.close();
  console.log(JSON.stringify({ reply: "Fixture finished" }));
};
if (fs.existsSync(release)) finish();
else {
  const watcher = fs.watch(root, () => {
    if (fs.existsSync(release)) finish(watcher);
  });
  poll = setInterval(() => {
    if (fs.existsSync(release)) finish(watcher);
  }, 25);
  if (fs.existsSync(release)) finish(watcher);
}
`, { mode: 0o700 });
  }
  function readLaunch(file) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(end);
        clearInterval(poll);
        watcher.close();
      };
      const end = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Fixture CLI did not start"));
      }, 5000);
      async function read() {
        if (settled) return;
        try {
          const value = JSON.parse(await fs.readFile(file, "utf8"));
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        } catch { /* Wait for the CLI's atomic receipt. */ }
      }
      const watcher = watch(path.dirname(file), read);
      const poll = setInterval(read, 50);
      void read();
    });
  }
  return { root, cli, writeCli, readLaunch, release: () => fs.writeFile(signalFile, "") };
}

test("Copilot Desktop reports an external turn until the native database clears it", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const nativeId = "fixture-copilot-desktop";
  const stateDir = path.join(root, "session-state");
  const nativeDir = path.join(stateDir, nativeId);
  await fs.mkdir(nativeDir, { recursive: true });
  const eventsFile = path.join(nativeDir, "events.jsonl");
  const started = Date.now() - 1500;
  const updated = new Date(started).toISOString();
  const event = (type, data, at = started) => JSON.stringify({ type, data, timestamp: new Date(at).toISOString() }) + "\n";
  await fs.writeFile(eventsFile, event("user.message", { interactionId: "prompt-1", content: "Native prompt" }) +
    event("assistant.turn_start", { interactionId: "prompt-1" }) + event("assistant.turn_end", {}));
  const desktop = new DatabaseSync(path.join(root, "data.db"));
  t.after(() => desktop.close());
  desktop.exec("PRAGMA journal_mode = WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, is_running INT, was_interrupted INT, updated_at TEXT)");
  desktop.prepare("INSERT INTO sessions VALUES (?, 1, 0, ?)").run(nativeId, updated);
  const launchedFile = path.join(root, "launched.json");
  await writeCli("Copilot fixture", `writeFileAtomicSync(${JSON.stringify(launchedFile)}, JSON.stringify(args));`);

  const config = { stateDir: root, copilotStateDir: stateDir, copilotBin: cli };
  const adapter = createCopilotAdapter({ config });
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, noMdns: true, localOnly: true, dataDir: path.join(root, "hub"), workspaces: [root],
    memory: {}, discovery: {}, adapters: createAdapterRegistry({ config, discovery: {} }),
  });
  t.after(() => hub.stop());
  const detailUrl = `${hub.url}/api/sessions/copilot/${nativeId}`;
  const detail = await adapter.getSessionDetail(nativeId);
  assert.equal(detail.session.status, "running");
  assert.equal(detail.externalTurn, true);
  assert.equal(detail.activeTurnId, "desktop:prompt-1");
  assert.equal(detail.terminalTurnId, undefined, "intermediate tool turn_end cannot release the queue");
  assert.equal((await adapter.listSessions({})).find(({ id }) => id === nativeId).status, "running");
  const exposed = await fetch(detailUrl).then(res => res.json());
  assert.equal(exposed.externalTurn, true);
  assert.equal(exposed.activeTurnId, detail.activeTurnId);
  const declined = await fetch(`${hub.url}/api/sessions/copilot/send`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify({ sessionId: nativeId, cwd: root, prompt: "Queue first" }),
  });
  assert.equal(declined.status, 409);
  assert.deepEqual(await declined.json(), {
    ok: false, code: "COPILOT_DESKTOP_BUSY", activeTurnId: detail.activeTurnId, error: "Copilot Desktop is still running this turn.",
  });
  await assert.rejects(fs.stat(launchedFile), { code: "ENOENT" });

  let wake;
  const nextChange = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Desktop change did not reach focused watcher")), 4000);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  const ready = nextChange();
  const stop = adapter.watchSession(nativeId, () => wake());
  t.after(stop);
  await ready;
  const change = nextChange();
  desktop.prepare("UPDATE sessions SET is_running = 0, was_interrupted = 1 WHERE id = ?").run(nativeId);
  await change;
  const interrupted = await adapter.getSessionDetail(nativeId);
  assert.equal(interrupted.terminalTurnId, "desktop:prompt-1");
  assert.equal(interrupted.terminalTurnStatus, "interrupted");

  const ended = Date.now();
  await fs.appendFile(eventsFile, event("assistant.turn_end", {}, ended));
  desktop.prepare("UPDATE sessions SET was_interrupted = 0 WHERE id = ?").run(nativeId);
  const completed = await adapter.getSessionDetail(nativeId);
  assert.equal(completed.session.status, "idle");
  assert.equal(completed.terminalTurnId, "desktop:prompt-1");
  assert.equal(completed.terminalTurnStatus, "completed");
  assert.equal(completed.terminalTurnEndedAtMs, ended);
  const terminal = await fetch(detailUrl).then(res => res.json());
  assert.equal(terminal.terminalTurnId, detail.activeTurnId);
  assert.equal(terminal.terminalTurnEndedAtMs, ended);

  desktop.prepare("UPDATE sessions SET is_running = 1, updated_at = ? WHERE id = ?")
    .run(new Date(ended + 1).toISOString(), nativeId);
  const starting = await fetch(detailUrl).then(res => res.json());
  assert.equal(starting.externalTurn, true);
  assert.equal(starting.activeTurnId, null, "app bootstrapping must not reuse the previous prompt ID");
  desktop.prepare("UPDATE sessions SET is_running = 0 WHERE id = ?").run(nativeId);

  const run = adapter.startTurn({ sessionId: nativeId, cwd: root, prompt: "Queue first" });
  try {
    const args = await readLaunch(launchedFile);
    assert.ok(args.includes(`--resume=${nativeId}`));
    assert.deepEqual(args.slice(0, 2), ["-p", "Queue first"]);
  } finally {
    await release();
    await run;
  }
});

test("Copilot prebinds the official native UUID while the CLI owns its transcript", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const state = path.join(root, "copilot-state");
  const launchedFile = path.join(root, "launched.json");
  const inputImages = ["first.png", "second.jpg"].map(name => ({ filePath: path.join(root, name) }));
  await writeCli("    --session-id <id>   Set the native session UUID\n    --attachment <path>", `
const id = args.find((item) => item.startsWith("--session-id="))?.split("=")[1];
const nativeDir = path.join(${JSON.stringify(state)}, id);
fs.mkdirSync(nativeDir, { recursive: true });
fs.writeFileSync(path.join(nativeDir, "events.jsonl"), JSON.stringify(
  { type: "user.message", data: { content: "Native prompt", cwd: root } }
) + "\\n");
console.log(JSON.stringify({ type: "session.start", data: { sessionId: id } }));
console.log(JSON.stringify({ type: "user.message", data: { content: "Echoed input" } }));
writeFileAtomicSync(${JSON.stringify(launchedFile)}, JSON.stringify(args));
`);
  const adapter = createCopilotAdapter({ config: { stateDir: root, copilotStateDir: state, copilotBin: cli } });
  const events = [];
  const run = adapter.startTurn({ cwd: root, inputImages, onEvent: (event) => events.push(event) });
  try {
    const args = await readLaunch(launchedFile);
    const started = events.find((event) => event.type === "turn.started");
    assert.match(started.nativeSessionId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.equal(started.sessionId, started.nativeSessionId);
    assert.ok(args.includes("--session-id=" + started.nativeSessionId));
    assert.deepEqual(args.slice(-2), inputImages.map(({ filePath }) => `--attachment=${filePath}`));
    assert.deepEqual(args.slice(0, 2), ["-p", "Please describe the attached images."]);
    const detail = await adapter.getSessionDetail(started.nativeSessionId);
    assert.equal(detail.activeTurnId, started.turnId);
    assert.equal(detail.session.status, "running");
    assert.equal((await adapter.listSessions()).length, 1);
    await assert.rejects(adapter.startTurn({ sessionId: started.nativeSessionId, prompt: "Concurrent Hub prompt" }),
      (error) => error.statusCode === 409);
  } finally {
    await release();
    assert.ok(!(await run).reply.includes("Echoed input"));
  }
});

test("Copilot rejects images before launching a CLI without noninteractive attachments", async (t) => {
  const { root, cli, writeCli } = await fixture(t);
  const receipt = path.join(root, "receipt");
  await writeCli("    --session-id <id>", `fs.writeFileSync(${JSON.stringify(receipt)}, "unexpected");`);
  const adapter = createCopilotAdapter({ config: { stateDir: root, copilotBin: cli } });
  await assert.rejects(adapter.startTurn({ cwd: root, inputImages: [{ filePath: path.join(root, "synthetic.png") }] }),
    { statusCode: 415 });
  await assert.rejects(fs.stat(receipt), { code: "ENOENT" });
});

test("Copilot uses read-only SQLite summaries with targeted native resume and explicit permissions", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const state = path.join(root, "session-state");
  const report = path.join(root, "launch.json");
  const indexedId = "4561248a-64de-4801-8c80-55cab8fab880";
  const dbPath = path.join(root, "session-store.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);`);
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)").run(indexedId, root, "fixture", "SQLite native session", "2025-01-01T04:35:00Z", "2025-01-01T04:35:01Z");
    db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?)").run(indexedId, 1, "Native input", "Native answer", "2025-01-01T04:35:01Z");
  } finally { db.close(); }
  const dbBefore = await fs.readFile(dbPath);
  const recentJsonl = path.join(state, "jsonl-only", "events.jsonl");
  await fs.mkdir(path.dirname(recentJsonl), { recursive: true });
  await fs.writeFile(recentJsonl, JSON.stringify({ type: "user.message", data: { content: "Still visible before indexing" } }) + "\n");
  await writeCli("  --session-id <id>\n  --sandbox\n  --deny-tool <tools>\n  --name <name>", `
writeFileAtomicSync(${JSON.stringify(report)}, JSON.stringify(args));
`);
  const adapter = createCopilotAdapter({ config: { stateDir: root, copilotStateDir: state, copilotBin: cli } });
  assert.equal(adapter.getDescriptor().defaultMode, "sandbox");
  assert.ok(adapter.getDescriptor().safeModes.includes("full"));
  const listed = await adapter.listSessions({ search: "SQLite native" });
  assert.equal(listed[0].nativeSessionId, indexedId);
  assert.equal(listed[0].preview, "Native answer");
  assert.ok((await adapter.listSessions()).some((row) => row.id === "jsonl-only"));
  assert.deepEqual((await adapter.getSessionDetail(indexedId)).messages.map(({ text }) => text), ["Native input", "Native answer"]);
  await assert.rejects(adapter.startTurn({ cwd: root, prompt: "Invalid effort", reasoningEffort: "maximum" }), { statusCode: 400 });
  await release();
  const resumed = await adapter.startTurn({ sessionId: indexedId, prompt: "Native follow-up", mode: "full", reasoningEffort: "xhigh" });
  assert.equal(resumed.sessionId, indexedId);
  const full = await readLaunch(report);
  assert.ok(full.includes("--resume=" + indexedId));
  assert.ok(full.includes("--allow-all"));
  assert.ok(!full.includes("--sandbox"));
  assert.equal(full[full.indexOf("--reasoning-effort") + 1], "xhigh");
  await adapter.startTurn({ cwd: root, prompt: "Default session", title: "Native fixture title" });
  const normal = await readLaunch(report);
  assert.ok(normal.includes("--sandbox"));
  assert.ok(!normal.includes("--allow-all"));
  assert.ok(normal.includes("--name=Native fixture title"));
  await adapter.startTurn({ cwd: root, prompt: "Read-only session", mode: "read-only" });
  const readOnly = await readLaunch(report);
  assert.ok(readOnly.includes("--sandbox"));
  assert.ok(readOnly.includes("--deny-tool=write"));
  assert.ok(readOnly.includes("--deny-tool=shell"));
  assert.deepEqual(await fs.readFile(dbPath), dbBefore);
});

test("OpenClaw uses one Gateway session key and reads live native input without mutating SQLite", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const openclawHome = path.join(root, "openclaw");
  const nativeDir = path.join(openclawHome, "agents", "main", "agent");
  await fs.mkdir(nativeDir, { recursive: true });
  const dbPath = path.join(nativeDir, "openclaw-agent.sqlite");
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    try { db.close(); } catch {}
  });
  db.exec(`CREATE TABLE session_nodes (
      current_session_id TEXT, session_key TEXT, status TEXT, updated_at INTEGER, archived_at INTEGER
    ); CREATE TABLE transcript_events (
      session_id TEXT, seq INTEGER, event_json TEXT, message_role TEXT, created_at INTEGER
    );`);
  const launchedFile = path.join(root, "launched.json");
  await writeCli("  --session-key <key>   Target exact Gateway key", `
writeFileAtomicSync(${JSON.stringify(launchedFile)}, JSON.stringify(args));
`);
  const adapter = createOpenClawAdapter({ config: { stateDir: root, openclawHome, openclawBin: cli } });
  const events = [];
  const run = adapter.startTurn({ cwd: root, prompt: "Original request", onEvent: (event) => events.push(event) });
  let started;
  let testError;
  try {
    const args = await readLaunch(launchedFile);
    started = events.find((event) => event.type === "turn.started");
    assert.match(started.sessionKey, /^agent:main:dashboard:[0-9a-f-]+$/);
    assert.equal(args[args.indexOf("--session-key") + 1], started.sessionKey);
    assert.ok(!args.includes("--local"));
    assert.equal((await adapter.getSessionDetail(started.sessionId)).activeTurnId, started.turnId);
    const now = Date.now();
    db.prepare("INSERT INTO session_nodes VALUES (?, ?, ?, ?, NULL)").run("gateway-thread", started.sessionKey, "running", now);
    const put = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)");
    for (const [index, content] of ["Original request", "User replied in the native client"].entries()) {
      put.run("gateway-thread", index + 1, JSON.stringify({ message: { role: "user", content } }), "user", now + index);
    }
    const detail = await adapter.getSessionDetail(started.sessionId);
    assert.equal(detail.activeTurnId, started.turnId);
    assert.equal(detail.session.nativeSessionId, "gateway-thread");
    assert.equal(detail.messages.at(-1).text, "User replied in the native client");
    assert.equal((await adapter.getSessionDetail("main__gateway-thread")).session.id, started.sessionId);
    await assert.rejects(adapter.startTurn({ sessionId: "main__gateway-thread", prompt: "Another Hub turn" }),
      (error) => error.statusCode === 409);
    assert.equal((await adapter.listSessions()).length, 1);
  } catch (err) {
    testError = err;
  } finally {
    await release().catch(() => {});
    try {
      await run;
    } catch (runErr) {
      if (!testError) testError = runErr;
    }
    try {
      db.close();
    } catch {}
  }
  if (testError) throw testError;
});
