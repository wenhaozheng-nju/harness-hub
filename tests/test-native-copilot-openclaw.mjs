import { mergeHubAndNativeMessages } from "../server/adapters/transcript.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { watch } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createOpenClawAdapter } from "../server/adapters/openclaw.mjs";
import { createAdapterRegistry } from "../server/adapters/registry.mjs";
import { createHubServer } from "../server/index.mjs";
import { createCopilotDesktopSteerer } from "../server/lib/copilot-desktop-steering.mjs";

const PLATFORM_MOD_URL = new URL("../server/lib/platform.mjs", import.meta.url).href;

test("Copilot Desktop steering binds to the same native UUID and turn without retrying", async () => {
  const sessionId = "531ea791-9d4c-42ea-b96a-c873cc56f0b3";
  const turnId = "desktop:fixture-turn";
  const request = { sessionId, expectedTurnId: turnId, prompt: "Continue the original turn." };
  const calls = [];
  let release;
  const steer = createCopilotDesktopSteerer({
    copilotHome: "/fixture",
    available: () => true,
    getActiveTurn: async (id) => id === sessionId ? turnId : null,
    async dispatch(params) {
      calls.push(params);
      await new Promise((resolve) => { release = resolve; });
      return { ok: true, delivery: "steering" };
    },
  });
  await assert.rejects(steer({ ...request, expectedTurnId: "desktop:stale" }), { code: "COPILOT_DESKTOP_TURN_CHANGED" });
  await assert.rejects(steer({ ...request, inputImages: [{}] }), { statusCode: 415 });
  const sending = steer(request);
  await assert.rejects(steer(request), { code: "COPILOT_DESKTOP_STEER_BUSY" });
  release();
  assert.deepEqual(await sending, { sessionId, turnId, steered: true });
  assert.deepEqual(calls, [{ sessionId, turnId, prompt: request.prompt, copilotHome: "/fixture" }]);
});

test("Copilot Desktop ACK preserves queued and unconfirmed native delivery", async () => {
  const sessionId = "531ea791-9d4c-42ea-b96a-c873cc56f0b3";
  const turnId = "desktop:fixture-turn";
  for (const delivery of ["queued", "idle", undefined]) {
    const steer = createCopilotDesktopSteerer({
      available: () => true,
      getActiveTurn: () => turnId,
      dispatch: async () => ({ ok: true, delivery }),
    });
    assert.deepEqual(await steer({ sessionId, expectedTurnId: turnId, prompt: "Continue" }), {
      sessionId, turnId, steered: false, accepted: true, delivery: delivery || "pending",
    });
  }
});

test("Copilot Desktop steering advertises and uses the exact session's private socket", { skip: process.platform === "win32" }, async (t) => {
  const root = await fs.mkdtemp("/tmp/hh-steer-");
  let hub;
  const sessionId = "531ea791-9d4c-42ea-b96a-c873cc56f0b3";
  const otherId = "f1a19036-5259-4c7f-b652-d054b1e06dd8";
  const turn = "desktop:fixture-turn";
  const socketDir = path.join(root, ".hub-steer");
  const stateDir = path.join(root, "session-state");
  const received = [];
  const socketServer = net.createServer((socket) => {
    let request = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      request += chunk;
      if (!request.includes("\n")) return;
      received.push(JSON.parse(request.split("\n", 1)[0]));
      socket.end('{"ok":true,"messageId":"fixture-message","delivery":"steering"}\n');
    });
  });
  t.after(async () => {
    await hub?.stop();
    await new Promise((resolve) => socketServer.close(resolve));
    await fs.rm(root, { force: true, recursive: true });
  });
  await fs.mkdir(socketDir, { mode: 0o700 });
  const desktop = new DatabaseSync(path.join(root, "data.db"));
  desktop.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, is_running INT, was_interrupted INT, updated_at TEXT)");
  try {
    for (const id of [sessionId, otherId]) {
      const folder = path.join(stateDir, id);
      await fs.mkdir(folder, { recursive: true });
      const timestamp = new Date(Date.now() - 1500).toISOString();
      await fs.writeFile(path.join(folder, "events.jsonl"), JSON.stringify({
        type: "user.message", data: { interactionId: "fixture-turn", content: "Native work" }, timestamp,
      }) + "\n");
      desktop.prepare("INSERT INTO sessions VALUES (?, 1, 0, ?)").run(id, timestamp);
    }
  } finally {
    desktop.close();
  }
  await new Promise((resolve, reject) => {
    socketServer.once("error", reject);
    socketServer.listen(path.join(socketDir, sessionId + "." + process.pid + ".sock"), resolve);
  });
  const config = { stateDir: root, copilotStateDir: stateDir };
  hub = await createHubServer({
    host: "127.0.0.1", port: 0, noMdns: true, localOnly: true, dataDir: path.join(root, "hub"), workspaces: [root],
    memory: {}, discovery: {}, adapters: createAdapterRegistry({ config, discovery: {} }),
  });
  const sessionUrl = (id) => hub.url + "/api/sessions/copilot/" + id;
  assert.equal((await fetch(sessionUrl(sessionId)).then((res) => res.json())).canSteer, true);
  assert.equal((await fetch(sessionUrl(otherId)).then((res) => res.json())).canSteer, false);
  const steer = (id, expectedTurnId) => fetch(sessionUrl(id) + "/steer", {
    method: "POST",
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify({ expectedTurnId, prompt: "Continue the original turn." }),
  });
  assert.equal((await steer(otherId, turn)).status, 503);
  assert.equal((await steer(sessionId, "desktop:old-turn")).status, 409);
  const accepted = await steer(sessionId, turn);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true, sessionId, turnId: turn, steered: true });

  const alias = "fixture-hub-session";
  const hubSessions = path.join(root, "sessions", "copilot");
  await fs.mkdir(hubSessions, { recursive: true });
  await fs.writeFile(path.join(hubSessions, alias + ".json"), JSON.stringify({
    cliSessionId: sessionId,
    session: { id: alias, harness: "copilot", title: "Hub alias", cwd: root, status: "idle" },
    messages: [],
  }));
  assert.equal((await fetch(sessionUrl(alias)).then((res) => res.json())).canSteer, true);
  const acceptedAlias = await steer(alias, turn);
  assert.equal(acceptedAlias.status, 200);
  assert.deepEqual(await acceptedAlias.json(), { ok: true, sessionId: alias, turnId: turn, steered: true });
  const expected = { sessionId, turnId: turn, prompt: "Continue the original turn." };
  assert.deepEqual(received, [expected, expected]);
});

test("Copilot Desktop native start ACK and detail use a steerable ID and remap only its provisional alias", { skip: process.platform === "win32" }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hh-native-steer-"));
  const nativeId = "b63b19a8-3d49-4e77-8eb9-4ffda0847b24";
  const canonical = "desktop:8bc75d63-1a78-4c0d-83de-cbb607f82bd9";
  const stateDir = path.join(root, "session-state");
  const nativeDir = path.join(stateDir, nativeId);
  await fs.mkdir(nativeDir, { recursive: true });
  await fs.writeFile(path.join(nativeDir, "workspace.yaml"), "cwd: " + root + "\nclient_name: github/cli\n");
  await fs.writeFile(path.join(nativeDir, "events.jsonl"), JSON.stringify({
    type: "user.message", data: { interactionId: "previous", content: "Earlier prompt" }, timestamp: new Date(Date.now() - 10000).toISOString(),
  }) + "\n");
  const socketDir = path.join(root, ".hub-steer");
  await fs.mkdir(socketDir, { mode: 0o700 });
  const subscribers = new Set();
  const sockets = new Set();
  const requests = [];
  let currentTurn = null;
  let provisional = null;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => { sockets.delete(socket); subscribers.delete(socket); });
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.split("\n", 1)[0]);
      buffer = "";
      if (request.operation === "subscribe") {
        subscribers.add(socket);
        socket.write(JSON.stringify({ ok: true, type: "subscribed", sessionId: nativeId, activeTurnId: currentTurn, turnActive: Boolean(currentTurn) }) + "\n");
      } else if (request.operation === "startTurn") {
        provisional = "desktop:" + request.clientTurnId;
        currentTurn = provisional;
        requests.push(request);
        socket.end(JSON.stringify({ ok: true, sessionId: nativeId, messageId: "native-message", clientTurnId: request.clientTurnId, activeTurnId: currentTurn }) + "\n");
      } else if (request.operation === "listInteractions") {
        socket.end(JSON.stringify({ ok: true, elicitation: [], userInput: [], permissions: [], exitPlanMode: [] }) + "\n");
      } else if (request.operation) {
        socket.end(JSON.stringify({ ok: true }) + "\n");
      } else {
        requests.push(request);
        socket.end(JSON.stringify(request.turnId === currentTurn
          ? { ok: true, messageId: "steered-message", delivery: "steering" }
          : { ok: false, statusCode: 409, code: "COPILOT_DESKTOP_TURN_CHANGED" }) + "\n");
      }
    });
  });
  const emit = (type, data = {}) => {
    const packet = { type: "session.event", sessionId: nativeId, activeTurnId: currentTurn, event: { type, data, timestamp: new Date().toISOString() } };
    for (const socket of subscribers) socket.write(JSON.stringify(packet) + "\n");
  };
  await new Promise((resolve, reject) => server.once("error", reject).listen(path.join(socketDir, nativeId + "." + process.pid + ".sock"), resolve));
  const registry = createAdapterRegistry({ config: { stateDir: root, copilotStateDir: stateDir }, discovery: {} });
  const adapter = registry.getAdapter("copilot");
  const startTurn = adapter.startTurn;
  const events = [];
  adapter.startTurn = (options) => startTurn({
    ...options,
    onEvent: (event) => { events.push(event); options.onEvent?.(event); },
  });
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, noMdns: true, localOnly: true, dataDir: path.join(root, "hub"), workspaces: [root],
    memory: {}, discovery: {}, adapters: registry,
  });
  t.after(async () => {
    emit("session.shutdown");
    await hub.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  const sessionUrl = hub.url + "/api/sessions/copilot/" + nativeId;
  const response = await fetch(hub.url + "/api/sessions/copilot/send", {
    method: "POST", headers: { origin: hub.url, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: nativeId, cwd: root, prompt: "Native start" }),
  });
  assert.equal(response.status, 200);
  const started = await response.json();
  assert.equal(started.turnId, provisional);
  assert.equal(started.canSteer, true);
  assert.equal(events.find((event) => event.type === "turn.started")?.canSteer, true);
  const initial = await fetch(sessionUrl).then((res) => res.json());
  assert.equal(initial.activeTurnId, provisional);
  assert.equal(initial.canSteer, true);

  currentTurn = canonical;
  emit("user.message", { interactionId: canonical.slice("desktop:".length), clientTurnId: provisional.slice("desktop:".length), delivery: "idle", content: "Native start" });
  emit("assistant.turn_start", { interactionId: canonical.slice("desktop:".length), turnId: "0" });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const detail = await fetch(sessionUrl).then((res) => res.json());
  assert.equal(detail.activeTurnId, canonical);
  assert.equal(detail.canSteer, true);
  assert.ok(events.some((event) => event.type === "session.updated" && event.turnId === canonical && event.canSteer === true));

  const steer = (expectedTurnId, prompt) => fetch(sessionUrl + "/steer", {
    method: "POST", headers: { origin: hub.url, "content-type": "application/json" },
    body: JSON.stringify({ expectedTurnId, prompt }),
  });
  const stale = await steer("desktop:stale", "Wrong");
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "COPILOT_DESKTOP_TURN_CHANGED");
  assert.equal(requests.filter((req) => req.prompt === "Wrong").length, 0);
  const alias = await steer(provisional, "Provisional");
  assert.equal(alias.status, 200);
  assert.deepEqual(await alias.json(), { ok: true, sessionId: nativeId, turnId: provisional, steered: true });
  const native = await steer(canonical, "Canonical");
  assert.equal(native.status, 200);
  assert.deepEqual(await native.json(), { ok: true, sessionId: nativeId, turnId: canonical, steered: true });
  assert.deepEqual(requests.filter((req) => !req.operation).map((req) => [req.turnId, req.prompt]), [
    [canonical, "Provisional"], [canonical, "Canonical"],
  ]);
  emit("session.fusion_resolved", { syntheticModel: "hydrafusion" });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await fetch(sessionUrl).then((res) => res.json())).canSteer, false);
  const queued = await steer(canonical, "Queue during fusion");
  assert.equal(queued.status, 409);
  assert.equal((await queued.json()).code, "COPILOT_DESKTOP_STEER_REQUIRES_QUEUE");
  assert.equal(requests.filter((req) => req.prompt === "Queue during fusion").length, 0);
  emit("session.fusion_completed");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await fetch(sessionUrl).then((res) => res.json())).canSteer, true);
  emit("session.shutdown");
  await new Promise((resolve) => setTimeout(resolve, 25));
  const finished = await steer(provisional, "After completion");
  assert.equal(finished.status, 409);
  assert.equal((await finished.json()).code, "COPILOT_DESKTOP_TURN_CHANGED");
});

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

test("Copilot exposes bounded native evidence internally and confirms abort only with shutdown", async (t) => {
  const { root } = await fixture(t);
  const nativeId = "sample-native";
  const hubId = "sample-hub";
  const stateDir = path.join(root, "session-state");
  const nativeDir = path.join(stateDir, nativeId);
  const hubDir = path.join(root, "sessions", "copilot");
  await fs.mkdir(nativeDir, { recursive: true });
  await fs.mkdir(hubDir, { recursive: true });
  const events = path.join(nativeDir, "events.jsonl");
  const startedAtMs = Date.now() - 3000;
  const event = (type, data, offset) =>
    JSON.stringify({ type, data, timestamp: new Date(startedAtMs + offset).toISOString() }) + "\n";
  await fs.writeFile(events, event("user.message", { interactionId: "first", content: "Synthetic prompt" }, 0) +
    event("assistant.message", { content: "Native answer." }, 500) +
    event("abort", { reason: "interrupted" }, 1000));
  await fs.writeFile(path.join(hubDir, hubId + ".json"), JSON.stringify({
    cliSessionId: nativeId,
    session: { id: hubId, harness: "copilot", title: "Fixture", cwd: root, status: "idle", updatedAtMs: Date.now() + 2000 },
    messages: [{ id: "hub-assistant", role: "assistant", text: "Hub progress text", status: "completed" }],
  }));
  const registry = createAdapterRegistry({ config: { stateDir: root, copilotStateDir: stateDir }, discovery: {} });
  const getDetail = () => registry.getSessionDetail("copilot", hubId, { limit: 1, includeNativeMessages: true });
  assert.equal((await getDetail()).nativeInterruptedAtMs, undefined);
  await fs.appendFile(events, event("session.shutdown", {}, 1500));
  const stopped = await getDetail();
  assert.equal(stopped.nativeInterruptedAtMs, startedAtMs + 1000);
  assert.deepEqual(stopped.nativeMessages.map((m) => m.text), ["Native answer."]);
  const regular = await registry.getSessionDetail("copilot", hubId);
  assert.equal(regular.nativeMessages, undefined);
  assert.equal(regular.nativeInterruptedAtMs, undefined);
  await fs.appendFile(events, event("user.message", { interactionId: "second", content: "Next prompt" }, 2000));
  assert.equal((await getDetail()).nativeInterruptedAtMs, undefined);
  await fs.appendFile(events,
    event("session.model_change", { newModel: "model-with-effort", reasoningEffort: "xhigh" }, 2100) +
    event("session.model_change", { source: "agent", newModel: "subagent-model", reasoningEffort: "low" }, 2200));
  const configured = (await getDetail()).session;
  assert.equal(configured.model, "model-with-effort");
  assert.equal(configured.reasoningEffort, "xhigh");
  await fs.appendFile(events, event("session.model_change", { newModel: "native-default" }, 2300));
  const switched = (await getDetail()).session;
  assert.equal(switched.model, "native-default");
  assert.equal(switched.reasoningEffort, "");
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

test("Workspace lists interactive OpenClaw agents and binds the selected agent to the session", async (t) => {
  const { root, cli, writeCli, readLaunch, release } = await fixture(t);
  const openclawHome = path.join(root, "openclaw");
  await fs.mkdir(openclawHome);
  await fs.writeFile(path.join(openclawHome, "openclaw.json"), JSON.stringify({
    agents: {
      defaults: { systemAgent: { agentId: "main" } },
      entries: {
        main: { name: "Primary" },
        research: { name: "Research", model: "fixture/research-model", thinkingDefault: "medium" },
        background: { name: "Background", tools: { deny: ["*"] } },
      },
    },
  }));
  const report = path.join(root, "launched.json");
  await writeCli("  --session-key <key>  Target exact Gateway key",
    `writeFileAtomicSync(${JSON.stringify(report)}, JSON.stringify(args));`);
  const config = { stateDir: root, openclawHome, openclawBin: cli };
  const snapshot = { localHarnesses: [{ id: "openclaw", available: true }], lanPeers: [] };
  const discovery = { getSnapshot: () => snapshot, discoverAll: async () => snapshot };
  const registry = createAdapterRegistry({ config, discovery });
  let launched;
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, noMdns: true, localOnly: true, dataDir: path.join(root, "hub"), workspaces: [root],
    discovery,
    memory: { getOverview: async () => ({}) },
    adapters: {
      ...registry,
      startTurn(harness, options) {
        launched = registry.startTurn(harness, options);
        return launched;
      },
    },
  });
  t.after(() => hub.stop());
  const boot = await fetch(hub.url + "/api/bootstrap").then((response) => response.json());
  assert.deepEqual(boot.openClawAgents, [
    { id: "main", name: "Primary", model: "default", thinkingDefault: "" },
    { id: "research", name: "Research", model: "fixture/research-model", thinkingDefault: "medium" },
  ]);
  const send = (payload) => fetch(hub.url + "/api/sessions/openclaw/send", {
    method: "POST",
    headers: { origin: hub.url, "content-type": "application/json" },
    body: JSON.stringify({ cwd: root, prompt: "Fixture prompt", ...payload }),
  });
  assert.equal((await send({ agentId: "../invalid" })).status, 400);
  const initial = await send({ agentId: "research" });
  assert.equal(initial.status, 200);
  const { sessionId } = await initial.json();
  const args = await readLaunch(report);
  assert.equal(args[args.indexOf("--agent") + 1], "research");
  assert.match(args[args.indexOf("--session-key") + 1], /^agent:research:dashboard:/);
  assert.ok(!args.includes("--model"), "An unselected model must leave the agent default in charge");
  await release();
  await launched;
  const detail = await fetch(hub.url + "/api/sessions/openclaw/" + sessionId).then((response) => response.json());
  assert.equal(detail.session.agentId, "research");
  assert.equal(detail.messages.at(-1).text, "Fixture finished");
  assert.equal((await send({ sessionId, agentId: "main" })).status, 409);

  await fs.unlink(report);
  const continuation = await send({ sessionId });
  assert.equal(continuation.status, 200);
  assert.equal((await continuation.json()).sessionId, sessionId);
  assert.equal((await readLaunch(report))[args.indexOf("--agent") + 1], "research");
  await launched;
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
    for (let index = 3; index <= 180; index++) {
      put.run("gateway-thread", index, JSON.stringify({ message: { role: "assistant", content: [
        { type: "thinking", thinking: `Native reasoning ${index}` },
      ] } }), "assistant", now + index);
    }
    const bounded = await adapter.getSessionDetail(started.sessionId, { limit: 80 });
    assert.deepEqual(bounded.messages.filter(({ role }) => role === "user").map(({ text }) => text),
      ["Original request", "User replied in the native client"]);
    assert.equal(bounded.messages.length, 80);
    assert.equal(bounded.totalMessageCount, 180);
    assert.equal(bounded.hasMoreMessages, true);
    const full = await adapter.getSessionDetail(started.sessionId, { limit: "all" });
    assert.equal(full.messages.length, 180);
    assert.equal(full.hasMoreMessages, false);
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

test("Copilot ACP turns advertise steering and inject mid-turn text over /steer", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hh-copilot-acp-steer-"));
  let hub;
  t.after(async () => {
    await hub?.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const cli = path.join(root, "copilot");
  const stateDir = path.join(root, "session-state");
  const nativeId = "8b8c9d10-1111-4222-8333-444455556666";
  await fs.writeFile(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("  --acp  Start Agent Client Protocol server");
  process.exit(0);
}
const sid = ${JSON.stringify(nativeId)};
const dir = path.join(${JSON.stringify(stateDir)}, sid);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "workspace.yaml"), "cwd: " + process.cwd() + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
let emittedFirstChunk = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } }, _meta: { steering: { supported: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
  } else if (msg.method === "session/set_mode" || msg.method === "session/set_config_option" || msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First part." } } } });
    emittedFirstChunk = true;
  } else if (msg.method === "_session/steering") {
    const steered = msg.params?.prompt?.[0]?.text || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { outcome: "injected" } });
    if (steered === "Awaiting native confirmation") return;
    const delivery = steered === "Queued by native runtime" ? "queued" : "steering";
    send({ jsonrpc: "2.0", method: "github.com/copilot/sessionEvent", params: {
      type: "user.message", data: { interactionId: delivery === "queued" ? "later-turn" : "current-turn", content: steered, delivery },
    } });
    if (delivery === "queued") return;
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Handled steer: " + steered } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }, 30);
  }
});
`,
    { mode: 0o755 }
  );

  const config = { stateDir: root, copilotStateDir: stateDir, copilotBin: cli };
  const snapshot = { localHarnesses: [{ id: "copilot", available: true }], lanPeers: [] };
  const discovery = { getSnapshot: () => snapshot, discoverAll: async () => snapshot };
  hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    noMdns: true,
    localOnly: true,
    dataDir: path.join(root, "hub"),
    workspaces: [root],
    discovery,
    memory: { getOverview: async () => ({}) },
    adapters: createAdapterRegistry({ config, discovery }),
  });

  const sendRes = await fetch(hub.url + "/api/sessions/copilot/send", {
    method: "POST",
    headers: { origin: hub.url, "content-type": "application/json" },
    body: JSON.stringify({ cwd: root, prompt: "Initial ACP prompt" }),
  });
  assert.equal(sendRes.status, 200);
  const started = await sendRes.json();
  assert.equal(started.canSteer, true);
  assert.ok(started.turnId);

  for (let i = 0; i < 40; i++) {
    const detail = await fetch(hub.url + "/api/sessions/copilot/" + started.sessionId).then((r) => r.json());
    if (detail.messages?.some((m) => m.role === "assistant" && m.text.includes("First part."))) {
      assert.equal(detail.canSteer, true);
      assert.equal(detail.activeTurnId, started.turnId);
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }

  for (const staleTurnId of ["wrong-turn", "desktop:wrong-turn"]) {
    const staleRes = await fetch(hub.url + "/api/sessions/copilot/" + started.sessionId + "/steer", {
      method: "POST",
      headers: { origin: hub.url, "content-type": "application/json" },
      body: JSON.stringify({ expectedTurnId: staleTurnId, prompt: "Should reject" }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json()).code, "COPILOT_ACP_TURN_CHANGED");
  }

  const steer = (prompt) => fetch(hub.url + "/api/sessions/copilot/" + started.sessionId + "/steer", {
    method: "POST",
    headers: { origin: hub.url, "content-type": "application/json" },
    body: JSON.stringify({ expectedTurnId: started.turnId, prompt }),
  });
  for (const [prompt, delivery] of [["Awaiting native confirmation", "pending"], ["Queued by native runtime", "queued"]]) {
    const receipt = await steer(prompt);
    assert.equal(receipt.status, 200);
    assert.deepEqual(await receipt.json(), { ok: true, sessionId: started.sessionId,
      turnId: started.turnId, steered: false, accepted: true, delivery });
  }
  const steerRes = await steer("Mid-turn addition");
  assert.equal(steerRes.status, 200);
  assert.deepEqual(await steerRes.json(), {
    ok: true,
    sessionId: started.sessionId,
    turnId: started.turnId,
    steered: true,
    accepted: true,
    delivery: "steering",
  });

  let finalDetail = null;
  for (let i = 0; i < 60; i++) {
    const d = await fetch(hub.url + "/api/sessions/copilot/" + started.sessionId).then((r) => r.json());
    if (d.session?.status === "idle") {
      finalDetail = d;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(finalDetail, "ACP turn should finish after steering");
  assert.deepEqual(
    finalDetail.messages.map((m) => [m.role, m.text]),
    [
      ["user", "Initial ACP prompt"],
      ["assistant", "First part."],
      ["user", "Queued by native runtime"],
      ["user", "Mid-turn addition"],
      ["assistant", "Handled steer: Mid-turn addition"],
    ]
  );
});

test("Copilot and OpenClaw preserve persisted newer Hub replies over longer or lagging native history", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-cp-oc-reopen-merge-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const stateDir = path.join(root, "state");
  const copilotStateDir = path.join(root, "copilot-state");
  const copilotNativeId = "22222222-2222-4222-8222-222222222222";
  const copilotNativeDir = path.join(copilotStateDir, copilotNativeId);
  const copilotHubDir = path.join(stateDir, "sessions", "copilot");
  await fs.mkdir(copilotNativeDir, { recursive: true });
  await fs.mkdir(copilotHubDir, { recursive: true });

  const t1 = Date.now() - 10_000;
  const t2 = Date.now() - 1_000;
  const cpEventsPath = path.join(copilotNativeDir, "events.jsonl");
  await fs.writeFile(
    cpEventsPath,
    [
      { type: "session.start", timestamp: new Date(t1).toISOString(), data: { cwd: root, selectedModel: "claude-sonnet-4.5" } },
      { type: "user.message", id: "u-cp-1", timestamp: new Date(t1 + 10).toISOString(), data: { content: "Turn 1 prompt" } },
      { type: "assistant.reasoning", id: "r-cp-1", timestamp: new Date(t1 + 20).toISOString(), data: { content: "Thinking" } },
      { type: "tool.execution_start", id: "t-cp-1", timestamp: new Date(t1 + 30).toISOString(), data: { toolCallId: "tc1", toolName: "bash", arguments: { cmd: "pwd" } } },
      { type: "tool.execution_start", id: "t-cp-2", timestamp: new Date(t1 + 40).toISOString(), data: { toolCallId: "tc2", toolName: "read", arguments: { path: "x" } } },
      { type: "assistant.message", id: "a-cp-1", timestamp: new Date(t1 + 100).toISOString(), data: { content: "Turn 1 reply" } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
    "utf8"
  );
  const cpSid = "copilot_reopen_merge";
  await fs.writeFile(
    path.join(copilotHubDir, cpSid + ".json"),
    JSON.stringify({
      session: {
        id: cpSid,
        harness: "copilot",
        title: "Turn 1 prompt",
        preview: "Turn 2 latest reply",
        cwd: root,
        model: "claude-sonnet-4.5",
        status: "idle",
        createdAtMs: t1,
        updatedAtMs: t2,
      },
      cliSessionId: copilotNativeId,
      messages: [
        { id: "msg_u1", role: "user", text: "Turn 1 prompt", status: "completed", createdAtMs: t1 },
        { id: "msg_a1", role: "assistant", text: "Turn 1 reply", status: "completed", createdAtMs: t1 + 100 },
        { id: "msg_u2", role: "user", text: "Turn 2 prompt", status: "completed", createdAtMs: t2 - 300 },
        { id: "msg_a2", role: "assistant", text: "Turn 2 latest reply", status: "completed", createdAtMs: t2 },
      ],
    }),
    "utf8"
  );

  const cpAdapter = createCopilotAdapter({ config: { stateDir, copilotStateDir, allowedRoots: [root] } });
  const cpDetail = await cpAdapter.getSessionDetail(cpSid, { limit: "all" });
  assert.equal(cpDetail.session.preview, "Turn 2 latest reply");
  assert.deepEqual(
    cpDetail.messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => [m.role, m.text]),
    [
      ["user", "Turn 1 prompt"],
      ["assistant", "Turn 1 reply"],
      ["user", "Turn 2 prompt"],
      ["assistant", "Turn 2 latest reply"],
    ]
  );
  assert.equal(cpDetail.messages.filter((m) => m.role === "tool" || m.role === "reasoning").length, 3);

  await fs.appendFile(
    cpEventsPath,
    JSON.stringify({ type: "user.message", id: "u-cp-2", timestamp: new Date(t2 + 50).toISOString(), data: { content: "Turn 2 prompt" } }) + "\n",
    "utf8"
  );
  const cpDetailAfterUserFlush = await cpAdapter.getSessionDetail(cpSid, { limit: "all" });
  assert.equal(cpDetailAfterUserFlush.session.preview, "Turn 2 latest reply");
  assert.equal(cpDetailAfterUserFlush.messages.at(-1).text, "Turn 2 latest reply");
  assert.equal(cpDetailAfterUserFlush.messages.filter((m) => m.text === "Turn 2 prompt").length, 1);

  const openclawHome = path.join(root, "openclaw");
  const ocAgentDir = path.join(openclawHome, "agents", "main", "agent");
  const ocHubDir = path.join(stateDir, "sessions", "openclaw");
  const ocWorkspace = path.join(root, "agent-workspace");
  await fs.mkdir(ocAgentDir, { recursive: true });
  await fs.mkdir(ocHubDir, { recursive: true });
  await fs.mkdir(ocWorkspace);
  await fs.writeFile(path.join(openclawHome, "openclaw.json"), JSON.stringify({
    agents: { entries: { main: { workspace: ocWorkspace } } },
  }));

  const ocRawSid = "44444444-4444-4444-8444-444444444444";
  const ocSessionKey = "agent:main:dashboard:" + ocRawSid;
  const ocSid = "main--" + ocRawSid;
  const db = new DatabaseSync(path.join(ocAgentDir, "openclaw-agent.sqlite"));
  t.after(() => {
    try { db.close(); } catch {}
  });
  db.exec("CREATE TABLE session_nodes (session_key TEXT, current_session_id TEXT, display_name TEXT, status TEXT, updated_at INTEGER, created_at INTEGER); CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, message_role TEXT, event_json TEXT, created_at INTEGER);");
  db.prepare("INSERT INTO session_nodes VALUES (?, ?, ?, ?, ?, ?)").run(ocSessionKey, ocRawSid, "OC Reopen Test", "idle", t1, t1);
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)").run(
    ocRawSid, 1, "user", JSON.stringify({ id: "oc-u1", message: { role: "user", content: [{ type: "text", text: "Turn 1 prompt" }] } }), t1
  );
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)").run(
    ocRawSid, 2, "assistant", JSON.stringify({ id: "oc-a1", message: { role: "assistant", content: [{ type: "thinking", thinking: "OC Turn 1 thinking" }, { type: "text", text: "Turn 1 reply" }] } }), t1 + 100
  );
  await fs.writeFile(
    path.join(ocHubDir, ocSid + ".json"),
    JSON.stringify({
      session: {
        id: ocSid,
        rawSessionId: ocRawSid,
        sessionKey: ocSessionKey,
        agentId: "main",
        harness: "openclaw",
        title: "OC Reopen Test",
        preview: "Turn 2 latest reply",
        cwd: openclawHome,
        status: "idle",
        createdAtMs: t1,
        updatedAtMs: t2,
      },
      messages: [
        { id: "msg_u1", role: "user", text: "Turn 1 prompt", status: "completed", createdAtMs: t1 },
        { id: "msg_a1", role: "assistant", text: "Turn 1 reply", status: "completed", createdAtMs: t1 + 100 },
        { id: "msg_u2", role: "user", text: "Turn 2 prompt", status: "completed", createdAtMs: t2 - 300 },
        { id: "msg_a2", role: "assistant", text: "Turn 2 latest reply", status: "completed", createdAtMs: t2 },
      ],
    }),
    "utf8"
  );

  const ocAdapter = createOpenClawAdapter({ config: { stateDir, openclawHome, allowedRoots: [root] } });
  const ocList = await ocAdapter.listSessions();
  assert.equal(ocList[0].preview, "Turn 2 latest reply");
  assert.equal(ocList[0].updatedAtMs, t2);
  const ocDetail = await ocAdapter.getSessionDetail(ocSid, { limit: "all" });
  assert.equal(ocDetail.session.projectCwd, ocWorkspace);
  assert.equal(ocDetail.session.preview, "Turn 2 latest reply");
  assert.equal(ocDetail.session.updatedAtMs, t2);
  assert.deepEqual(
    ocDetail.messages.map((m) => [m.role, m.text]),
    [
      ["user", "Turn 1 prompt"],
      ["reasoning", "OC Turn 1 thinking"],
      ["assistant", "Turn 1 reply"],
      ["user", "Turn 2 prompt"],
      ["assistant", "Turn 2 latest reply"],
    ]
  );
  const ocBounded = await ocAdapter.getSessionDetail(ocSid, { limit: 2 });
  assert.equal(ocBounded.hasMoreMessages, true);
  assert.equal(ocBounded.totalMessageCount, 5);
  assert.equal(ocBounded.messages.at(-1).text, "Turn 2 latest reply");
});

test("identical prompts and replies in two turns each retain their own chronological occurrence", () => {
  const pair = (id, at) => [
    { id: id + "-u", role: "user", text: "Check the same thing", createdAtMs: at },
    { id: id + "-a", role: "assistant", text: "OK", createdAtMs: at + 100 },
  ];
  const hub = [...pair("hub-old", 10_000), ...pair("hub-last", 20_000)];
  const native = pair("native-old", 10_010);
  const merged = mergeHubAndNativeMessages({ hubMsgs: hub, nativeMsgs: native, hubUpdated: 20_100, nativeUpdated: 10_110 });
  assert.deepEqual(merged.messages.map((item) => item.id), ["native-old-u", "native-old-a", "hub-last-u", "hub-last-a"]);
  const caughtUp = mergeHubAndNativeMessages({
    hubMsgs: hub, nativeMsgs: [...native, ...pair("native-last", 20_010)], hubUpdated: 20_100, nativeUpdated: 20_110,
  });
  assert.deepEqual(caughtUp.messages.map((item) => item.id), ["native-old-u", "native-old-a", "native-last-u", "native-last-a"]);
});
