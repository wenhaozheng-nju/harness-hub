#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createHubServer } from "../server/index.mjs";
import {
  createInteractionStore,
  normalizeInteraction,
  normalizeUserInputAnswers
} from "../server/lib/interactions.mjs";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  [ok] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
}

async function waitFor(predicate, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for " + label);
}

function connectSseFrames(url, signal) {
  const frames = [];
  const ready = (async () => {
    const res = await fetch(url, { signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    (async () => {
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop() || "";
          for (const frame of parts) {
            for (const line of frame.split("\n")) {
              if (line.startsWith("data: ")) {
                try {
                  frames.push(JSON.parse(line.slice(6)));
                } catch {}
              }
            }
          }
        }
      } catch {}
    })();
  })();
  return { frames, ready };
}

await test("Interaction store preserves option values, upgrades observer->hub, guards cross-session collisions, and scopes resolve", async () => {
  const store = createInteractionStore();
  const n1 = normalizeInteraction({
    requestId: "codex:t1:10",
    rawRequestId: 10,
    harness: "codex",
    sessionId: "t1",
    kind: "user_input",
    questions: [
      {
        id: "q1",
        header: "Scope",
        question: "Pick targets",
        multiSelect: true,
        allowEmpty: true,
        options: [{ label: "Option A", value: "choice-a", description: "desc A" }]
      }
    ],
    source: "observer"
  });
  assert.equal(n1.source, "observer");
  assert.equal(n1.isBlocking, true);
  assert.equal(n1.questions[0].options[0].label, "Option A");
  assert.equal(n1.questions[0].options[0].value, "choice-a");
  assert.equal(n1.questions[0].multiSelect, true);
  assert.equal(n1.questions[0].allowEmpty, true);

  const r1 = store.upsert(n1);
  assert.equal(r1.created, true);
  assert.equal(r1.changed, true);

  const r2 = store.upsert({ ...n1, source: "hub", runId: "run-1" });
  assert.equal(r2.created, false);
  assert.equal(r2.changed, true);
  assert.equal(r2.interaction.source, "hub");
  assert.equal(store.upsert({ ...n1, source: "hub", runId: "run-1" }).changed, false);

  assert.throws(() => store.upsert({ ...n1, sessionId: "other-thread" }), /another session/);
  assert.equal(store.resolve(n1.requestId, { harness: "copilot" }), null);

  store.upsert({ ...n1, requestId: "codex:t1:11" });
  assert.deepEqual(store.resolveBySession("codex", "t1", { runId: "other-run" }), []);

  const dec = store.decorateSession({ id: "t1", harness: "codex", status: "running" });
  assert.equal(dec.status, "waiting_input");
  assert.equal(dec.waitingInput, true);
  assert.equal(dec.pendingInteractionCount, 2);

  assert.deepEqual(normalizeUserInputAnswers({ q1: "A", q2: ["X", "Y"], q3: { answers: ["Z"] } }), {
    q1: { answers: ["A"] },
    q2: { answers: ["X", "Y"] },
    q3: { answers: ["Z"] }
  });

  store.resolve("codex:t1:10");
  assert.equal(store.list().length, 1);
  store.resolve("codex:t1:11");
  assert.equal(store.list().length, 0);
});

await test("Hub HTTP + SSE interaction watermarks, refusal retention, notFound expiration, and secret redaction E2E", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-interactions-hub-"));
  const workDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const hub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    dataDir: path.join(tmpDir, "data"),
    memoryDir: path.join(tmpDir, "memory"),
    workspaces: [workDir]
  });
  const sseAbort = new AbortController();

  try {
    const base = hub.url;
    const jsonHeaders = { "content-type": "application/json", origin: base };
    const { frames, ready } = connectSseFrames(base + "/api/events", sseAbort.signal);
    await ready;

    const hello = await waitFor(() => frames.find((f) => f.type === "hello"), 3000, "SSE hello");
    assert.ok(Array.isArray(hello.pendingInteractions));
    assert.ok(Number.isSafeInteger(hello.pendingInteractionsSeq));

    const sentRes = await fetch(base + "/api/sessions/demo/send", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: "Check status", cwd: workDir })
    });
    assert.equal(sentRes.status, 200);
    const sent = await sentRes.json();

    // 1. Adapter refusal retains card; subsequent success resolves and redacts secret answers
    let shouldRefuse = true;
    hub.interactions.emit({
      type: "interaction.requested",
      interaction: {
        requestId: "demo:secret/req:1",
        harness: "demo",
        sessionId: sent.sessionId,
        kind: "user_input",
        title: "API Key Check",
        questions: [{ id: "api_key", question: "Enter temporary token", isSecret: true }],
        onRespond: async () => {
          if (shouldRefuse) return { ok: false, error: "Adapter busy, retry" };
          return { ok: true };
        }
      }
    });

    const reqEvt = await waitFor(
      () => frames.find((f) => f.type === "interaction.requested" && f.interaction?.requestId === "demo:secret/req:1"),
      3000,
      "SSE interaction.requested"
    );
    assert.ok(reqEvt.seq > hello.pendingInteractionsSeq);

    const listJson = await (await fetch(base + "/api/interactions?harness=demo")).json();
    assert.equal(listJson.interactions.length, 1);
    assert.ok(listJson.pendingInteractionsSeq >= reqEvt.seq);

    const refusedRes = await fetch(
      base +
        "/api/sessions/demo/" +
        encodeURIComponent(sent.sessionId) +
        "/interactions/" +
        encodeURIComponent("demo:secret/req:1") +
        "/respond",
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ action: "submit", answers: { api_key: { answers: ["super-secret-value"] } } })
      }
    );
    assert.equal(refusedRes.status, 409);
    assert.equal(hub.interactions.list().length, 1, "Refused response must retain pending interaction");

    shouldRefuse = false;
    const okRes = await fetch(
      base +
        "/api/sessions/demo/" +
        encodeURIComponent(sent.sessionId) +
        "/interactions/" +
        encodeURIComponent("demo:secret/req:1") +
        "/respond",
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ action: "submit", answers: { api_key: { answers: ["super-secret-value"] } } })
      }
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.ok(okJson.pendingInteractionsSeq > listJson.pendingInteractionsSeq);
    assert.equal(JSON.stringify(okJson).includes("super-secret-value"), false, "Secret answer must not be echoed in HTTP response");

    const resolvedEvt = await waitFor(
      () => frames.find((f) => f.type === "interaction.resolved" && f.requestId === "demo:secret/req:1"),
      3000,
      "SSE interaction.resolved"
    );
    assert.equal(JSON.stringify(resolvedEvt).includes("super-secret-value"), false, "Secret answer must be redacted");

    // 2. Stale native request returning notFound expires card cleanly with 410
    hub.interactions.emit({
      type: "interaction.requested",
      interaction: {
        requestId: "demo:stale:2",
        harness: "demo",
        sessionId: sent.sessionId,
        kind: "approval",
        title: "Stale request",
        onRespond: async () => ({ ok: false, notFound: true, error: "Native request already closed" })
      }
    });
    const staleRes = await fetch(base + "/api/interactions/" + encodeURIComponent("demo:stale:2") + "/respond", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ decision: "accept" })
    });
    assert.equal(staleRes.status, 410);
    assert.equal(hub.interactions.list().length, 0);
  } finally {
    sseAbort.abort();
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("LAN Remote Node (--mode node -> --mode hub) forwards interactive questions and responses end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-interactions-lan-"));
  const workDir = path.join(tmpDir, "node-work");
  fs.mkdirSync(workDir, { recursive: true });

  const workerNode = await createHubServer({
    mode: "node",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    instanceName: "Test Worker Node",
    nodeToken: "shared-lan-test-token",
    dataDir: path.join(tmpDir, "node-data"),
    memoryDir: path.join(tmpDir, "node-mem"),
    workspaces: [workDir]
  });
  const mainHub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    instanceName: "Test Main Hub",
    dataDir: path.join(tmpDir, "hub-data"),
    memoryDir: path.join(tmpDir, "hub-mem"),
    workspaces: [workDir]
  });

  try {
    const hubBase = mainHub.url;
    const hubHeaders = { "content-type": "application/json", origin: hubBase };

    // Pair worker node to main hub
    const addPeerRes = await fetch(hubBase + "/api/discovery/nodes/manual", {
      method: "POST",
      headers: hubHeaders,
      body: JSON.stringify({
        url: workerNode.url,
        name: "Test Worker Node",
        token: "shared-lan-test-token"
      })
    });
    assert.equal(addPeerRes.status, 200);
    const peerData = await addPeerRes.json();
    const nodeId = peerData.node?.nodeId;
    assert.ok(nodeId, "Expected paired peer nodeId");
    const remoteHarness = `remote:${nodeId}:demo`;

    // Start session on worker node via main hub
    const sendRes = await fetch(`${hubBase}/api/sessions/${encodeURIComponent(remoteHarness)}/send`, {
      method: "POST",
      headers: hubHeaders,
      body: JSON.stringify({ prompt: "Run remote task", cwd: workDir })
    });
    assert.equal(sendRes.status, 200);
    const sent = await sendRes.json();

    // Worker node emits an interactive question
    let workerReceivedPayload = null;
    workerNode.interactions.emit({
      type: "interaction.requested",
      interaction: {
        requestId: "demo:node-q:42",
        harness: "demo",
        sessionId: sent.sessionId,
        kind: "user_input",
        title: "Select Deployment Target",
        questions: [
          {
            id: "env",
            question: "Which environment?",
            options: [{ label: "Staging", value: "env/staging" }]
          }
        ],
        onRespond: async (payload) => {
          workerReceivedPayload = payload;
          return { ok: true };
        }
      }
    });

    // Main Hub discovers/receives the remote interaction with remote:<nodeId>: namespace
    const remoteInteraction = await waitFor(async () => {
      const res = await fetch(`${hubBase}/api/interactions?harness=${encodeURIComponent(remoteHarness)}`);
      const json = await res.json();
      return json.interactions?.find((it) => it.sessionId === sent.sessionId) || null;
    }, 5000, "Main Hub remote interaction");

    assert.equal(remoteInteraction.requestId, `remote:${nodeId}:demo:node-q:42`);
    assert.equal(remoteInteraction.questions[0].options[0].value, "env/staging");

    // Respond through Main Hub scoped session endpoint -> forwarded to Worker Node
    const replyRes = await fetch(
      `${hubBase}/api/sessions/${encodeURIComponent(remoteHarness)}/${encodeURIComponent(sent.sessionId)}/interactions/${encodeURIComponent(remoteInteraction.requestId)}/respond`,
      {
        method: "POST",
        headers: hubHeaders,
        body: JSON.stringify({ action: "submit", answers: { env: { answers: ["env/staging"] } } })
      }
    );
    assert.equal(replyRes.status, 200);
    assert.deepEqual(workerReceivedPayload?.answers, { env: { answers: ["env/staging"] } });
    assert.equal(workerNode.interactions.list().length, 0);
    await waitFor(() => mainHub.interactions.list().length === 0, 3000, "Main Hub interaction cleared");
  } finally {
    await mainHub.close();
    await workerNode.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length} test(s) failed in test-interactions.mjs`);
  process.exit(1);
}
console.log(`\nAll ${results.length} test(s) passed in test-interactions.mjs`);
