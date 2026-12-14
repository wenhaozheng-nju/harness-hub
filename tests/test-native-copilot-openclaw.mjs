import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createOpenClawAdapter } from "../server/adapters/openclaw.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-native-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const cli = path.join(root, "fixture.mjs");
  const signalFile = path.join(root, "release");
  async function writeCli(help, body) {
    await fs.writeFile(cli, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const root = ${JSON.stringify(root)};
const release = ${JSON.stringify(signalFile)};
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log(${JSON.stringify(help)}); process.exit(0); }
${body}
const finish = () => console.log(JSON.stringify({ reply: "Fixture finished" }));
if (fs.existsSync(release)) finish();
else {
  const watcher = fs.watch(root, () => {
    if (!fs.existsSync(release)) return;
    watcher.close();
    finish();
  });
  if (fs.existsSync(release)) { watcher.close(); finish(); }
}
`, { mode: 0o700 });
  }
  function readLaunch(file) {
    return new Promise((resolve, reject) => {
      const end = setTimeout(() => {
        watcher.close();
        reject(new Error("Fixture CLI did not start"));
      }, 5000);
      async function read() {
        try {
          const value = JSON.parse(await fs.readFile(file, "utf8"));
          clearTimeout(end);
          watcher.close();
          resolve(value);
        } catch { /* Wait for the CLI's atomic receipt. */ }
      }
      const watcher = watch(path.dirname(file), read);
      void read();
    });
  }
  return { root, cli, writeCli, readLaunch, release: () => fs.writeFile(signalFile, "") };
}

test("Copilot prebinds the official native UUID while the CLI owns its transcript", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const state = path.join(root, "copilot-state");
  const launchedFile = path.join(root, "launched.json");
  await writeCli("    --session-id <id>   Set the native session UUID", `
const id = args.find((item) => item.startsWith("--session-id="))?.split("=")[1];
const nativeDir = path.join(${JSON.stringify(state)}, id);
fs.mkdirSync(nativeDir, { recursive: true });
fs.writeFileSync(path.join(nativeDir, "events.jsonl"), JSON.stringify(
  { type: "user.message", data: { content: "Native prompt", cwd: root } }
) + "\\n");
console.log(JSON.stringify({ type: "session.start", data: { sessionId: id } }));
fs.writeFileSync(path.join(root, "launch.tmp"), JSON.stringify(args));
fs.renameSync(path.join(root, "launch.tmp"), ${JSON.stringify(launchedFile)});
`);
  const adapter = createCopilotAdapter({ config: { stateDir: root, copilotStateDir: state, copilotBin: cli } });
  const events = [];
  const run = adapter.startTurn({ cwd: root, prompt: "Native prompt", onEvent: (event) => events.push(event) });
  try {
    const args = await readLaunch(launchedFile);
    const started = events.find((event) => event.type === "turn.started");
    assert.match(started.nativeSessionId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.equal(started.sessionId, started.nativeSessionId);
    assert.ok(args.includes("--session-id=" + started.nativeSessionId));
    const detail = await adapter.getSessionDetail(started.nativeSessionId);
    assert.equal(detail.activeTurnId, started.turnId);
    assert.equal(detail.session.status, "running");
    assert.equal((await adapter.listSessions()).length, 1);
    await assert.rejects(adapter.startTurn({ sessionId: started.nativeSessionId, prompt: "Concurrent Hub prompt" }),
      (error) => error.statusCode === 409);
  } finally {
    await release();
    await run;
  }
});

test("OpenClaw uses one Gateway session key and reads live native input without mutating SQLite", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const openclawHome = path.join(root, "openclaw");
  const nativeDir = path.join(openclawHome, "agents", "main", "agent");
  await fs.mkdir(nativeDir, { recursive: true });
  const dbPath = path.join(nativeDir, "openclaw-agent.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE session_nodes (
      current_session_id TEXT, session_key TEXT, status TEXT, updated_at INTEGER, archived_at INTEGER
    ); CREATE TABLE transcript_events (
      session_id TEXT, seq INTEGER, event_json TEXT, message_role TEXT, created_at INTEGER
    );`);
  const launchedFile = path.join(root, "launched.json");
  await writeCli("  --session-key <key>   Target exact Gateway key", `
fs.writeFileSync(path.join(root, "launch.tmp"), JSON.stringify(args));
fs.renameSync(path.join(root, "launch.tmp"), ${JSON.stringify(launchedFile)});
`);
  const adapter = createOpenClawAdapter({ config: { stateDir: root, openclawHome, openclawBin: cli } });
  const events = [];
  const run = adapter.startTurn({ cwd: root, prompt: "Original request", onEvent: (event) => events.push(event) });
  let started;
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
  } finally {
    await release();
    await run;
    db.close();
  }
});
