#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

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

async function collectSseUntil(url, headers, predicate, timeoutMs = 10_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const events = [];
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    assert.equal(res.status, 200, `SSE stream returned ${res.status}`);
    assert.match(res.headers.get("content-type") || "", /text\/event-stream/i);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const rawBlock = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const evt = { id: null, event: "message", data: null, raw: rawBlock };
        const dataLines = [];
        for (const line of rawBlock.split(/\r?\n/)) {
          if (line.startsWith("id:")) evt.id = line.slice(3).trim();
          else if (line.startsWith("event:")) evt.event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          const joined = dataLines.join("\n");
          try {
            evt.data = JSON.parse(joined);
          } catch {
            evt.data = joined;
          }
          events.push(evt);
          if (predicate(evt, events)) {
            ctrl.abort();
            return events;
          }
        }
      }
    }
    return events;
  } catch (err) {
    if (err?.name === "AbortError") return events;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const { createHubServer } = await import("../server/index.mjs");
const { createAdapterRegistry } = await import("../server/adapters/registry.mjs");
const { samePath } = await import("../server/lib/platform.mjs");
const { createCodexAdapter } = await import("../server/adapters/codex.mjs");
const { createClaudeAdapter } = await import("../server/adapters/claude.mjs");
const { createCopilotAdapter } = await import("../server/adapters/copilot.mjs");

function createStubDiscovery(harnesses = ["codex", "claude", "copilot"]) {
  const snapshot = {
    host: { hostname: "test-host", platform: process.platform },
    localHarnesses: harnesses.map((id) => ({
      id,
      name: id,
      category: "cli",
      available: true,
      running: false,
    })),
    apps: [],
    lanPeers: [],
  };
  return {
    getSnapshot: () => snapshot,
    discoverAll: async () => snapshot,
    getConnectedNodes: () => [],
    start: async () => {},
    stop: async () => {},
    onChange: () => () => {},
  };
}

function writeMockCliScript(filePath, scriptBody) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = `#!${process.execPath}\n${scriptBody}\n`;
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function readLoggedInvocations(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeCodexStateDb(dbPath, rows) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        first_user_message TEXT,
        cwd TEXT,
        model TEXT,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        rollout_path TEXT,
        tokens_used INTEGER,
        archived INTEGER DEFAULT 0
      );
    `);
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO threads
        (id, title, first_user_message, cwd, model, created_at_ms, updated_at_ms, rollout_path, tokens_used, archived)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      stmt.run(
        r.id,
        r.title ?? null,
        r.first_user_message ?? null,
        r.cwd ?? null,
        r.model ?? null,
        r.created_at_ms ?? null,
        r.updated_at_ms ?? null,
        r.rollout_path ?? null,
        r.tokens_used ?? null,
        r.archived ?? 0
      );
    }
  } finally {
    db.close();
  }
}

function writeCodexRolloutFile(filePath, { sessionId, cwd, model = "gpt-5-codex", messages, mtimeMs }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      timestamp: new Date(messages[0]?.ts || mtimeMs || Date.now()).toISOString(),
      type: "session_meta",
      payload: { id: sessionId, cwd },
    }),
    JSON.stringify({
      timestamp: new Date(messages[0]?.ts || mtimeMs || Date.now()).toISOString(),
      type: "turn_context",
      payload: { cwd, model },
    }),
  ];
  for (const m of messages) {
    lines.push(
      JSON.stringify({
        timestamp: new Date(m.ts || mtimeMs || Date.now()).toISOString(),
        type: "response_item",
        payload: {
          type: "message",
          id: m.id,
          role: m.role,
          content: [{ type: m.role === "user" ? "input_text" : "output_text", text: m.text }],
        },
      })
    );
  }
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  if (mtimeMs) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
}

function writeClaudeJsonlFile(filePath, { sessionId, cwd, model = "sonnet", messages, mtimeMs }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = messages.map((m) =>
    JSON.stringify({
      sessionId,
      cwd,
      uuid: m.id,
      timestamp: new Date(m.ts || mtimeMs || Date.now()).toISOString(),
      type: m.role,
      message: {
        role: m.role,
        model,
        content: [{ type: "text", text: m.text }],
        ...(m.usage ? { usage: m.usage } : {}),
      },
    })
  );
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  if (mtimeMs) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
}

function writeCopilotEventsFile(filePath, { cwd, model = "claude-sonnet-4.5", messages, mtimeMs }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = messages.map((m) =>
    JSON.stringify({
      id: m.id,
      timestamp: new Date(m.ts || mtimeMs || Date.now()).toISOString(),
      type: m.role === "user" ? "user.message" : "assistant.message",
      data: {
        cwd,
        model,
        content: m.text,
      },
    })
  );
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  if (mtimeMs) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
}

await test("Copilot desktop availability and live state stay separate from CLI availability in HTTP and SSE", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-copilot-desktop-http-"));
  const dataDir = path.join(tmpDir, "data");
  const discovery = createStubDiscovery(["copilot"]);
  const registry = createAdapterRegistry({ config: { demo: true, dataDir, stateDir: dataDir }, discovery });
  let desktopAvailable = true;
  let desktopOnline = false;
  const adapters = {
    ...registry,
    startObservers: () => {},
    listAdapters: () => registry.listAdapters().map((adapter) => adapter.id === "copilot" ? {
      ...adapter, available: true, desktopAvailable,
      ...(desktopAvailable ? { desktopOnline } : {}),
    } : adapter),
  };
  const hub = await createHubServer({
    mode: "hub", host: "127.0.0.1", port: 0, demo: true, mdns: false, noMdns: true,
    dataDir, memoryDir: path.join(tmpDir, "memory"), discovery, adapters,
  });
  try {
    const overview = await (await fetch(hub.url + "/api/overview")).json();
    assert.equal(overview.gateways.copilotApi.online, true);
    assert.equal(overview.gateways.copilotApi.desktopAvailable, true);
    assert.equal(overview.gateways.copilotApi.desktopOnline, false);
    const first = await collectSseUntil(hub.url + "/api/events?format=console", {}, (evt) => evt.data?.type === "connected");
    assert.equal(first[0].data.copilotDesktopOnline, false);

    desktopOnline = true;
    const changed = collectSseUntil(hub.url + "/api/events?format=console", {}, (evt) => evt.data?.type === "desktop.connection_changed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    hub.broadcastEvent({ type: "desktop.connection_changed", harness: "copilot", online: desktopOnline });
    const events = await changed;
    assert.equal(events[0].data.copilotDesktopOnline, true);
    assert.equal(events.at(-1).data.online, true);

    desktopAvailable = false;
    const unavailable = await collectSseUntil(hub.url + "/api/events?format=console", {}, (evt) => evt.data?.type === "connected");
    assert.equal(Object.hasOwn(unavailable[0].data, "copilotDesktopOnline"), false);
  } finally {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("demo registry never exposes native sessions, models, or direct adapter access", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-demo-isolation-"));
  const dataDir = path.join(tmpDir, "data");
  const discovery = createStubDiscovery(["codex", "copilot"]);
  const registry = createAdapterRegistry({
    config: { demo: true, dataDir, stateDir: dataDir, codexHome: path.join(tmpDir, "codex"), copilotStateDir: path.join(tmpDir, "copilot") },
    discovery,
  });
  try {
    const descriptors = registry.listAdapters();
    assert.equal(descriptors.find((adapter) => adapter.id === "demo")?.available, true);
    const codex = descriptors.find((adapter) => adapter.id === "codex");
    assert.equal(codex?.available, false);
    assert.equal(Object.hasOwn(codex || {}, "workspaces"), false);
    assert.deepEqual(Object.keys(await registry.listModels()), ["demo"]);
    assert.ok((await registry.listSessions()).every((session) => session.harness === "demo"));
    assert.deepEqual(await registry.listSessions({ harness: "codex" }), []);
    assert.equal(registry.getAdapter("codex"), null);
    await assert.rejects(registry.getSessionDetail("codex", "fixture"), { statusCode: 404 });
    await assert.rejects(registry.startTurn("copilot", { prompt: "fixture" }), { statusCode: 404 });
  } finally {
    registry.stopObservers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Full Hub --demo HTTP + SSE E2E covers core routes, streaming, CRUD, git diff, cross-harness & KB", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-e2e-demo-"));
  const repoDir = path.join(tmpDir, "sample-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app.txt"), "line 1\n");
  spawnSync("git", ["init", "-q"], { cwd: repoDir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  spawnSync("git", ["add", "app.txt"], { cwd: repoDir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.txt"), "line 1\nline 2 modified\n");

  const hub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    dataDir: path.join(tmpDir, "data"),
    memoryDir: path.join(tmpDir, "memory"),
    workspaces: [repoDir],
  });

  try {
    const base = hub.url || `http://127.0.0.1:${hub.port}`;
    const jsonHeaders = { "content-type": "application/json", origin: base };

    // 1. Bootstrap & Discovery & QR
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.ok(boot.host && boot.discovery && Array.isArray(boot.adapters));
    assert.ok(Array.isArray(boot.sessions), "Bootstrap must include sessions array");
    assert.ok(boot.models && typeof boot.models === "object");
    assert.ok(boot.memorySummary);

    const disc = await (await fetch(`${base}/api/discovery?fresh=1`)).json();
    assert.ok(Array.isArray(disc.localHarnesses));
    assert.ok(Array.isArray(disc.apps));
    assert.ok(Array.isArray(disc.lanPeers));

    const qr = await (await fetch(`${base}/api/discovery/qr`)).json();
    assert.ok(typeof qr.url === "string" && qr.url.startsWith("http"));
    assert.ok(typeof qr.svg === "string" && qr.svg.includes("<svg"));
    assert.ok(typeof qr.ascii === "string" && qr.ascii.length > 0);

    // 2. Custom App CRUD
    const createdAppRes = await fetch(`${base}/api/discovery/apps`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        name: "Custom Studio",
        kind: "web",
        webUrl: "https://studio.example.org",
        connectorType: "launcher",
        description: { en: "Studio app", zh: "工作室应用" },
      }),
    });
    assert.equal(createdAppRes.status, 200);
    const createdApp = await createdAppRes.json();
    const appId = createdApp.app?.id || createdApp.id;
    assert.ok(appId, "Created custom app must return id");

    const delAppRes = await fetch(`${base}/api/discovery/apps/${encodeURIComponent(appId)}`, {
      method: "DELETE",
      headers: { origin: base },
    });
    assert.equal(delAppRes.status, 200);

    // 3. Demo sessions + streaming turn + SSE replay + focus
    const sessList = await (await fetch(`${base}/api/sessions`)).json();
    assert.ok(Array.isArray(sessList.sessions) && sessList.sessions.length > 0, "Demo mode must provide starter sessions");
    const firstSess = sessList.sessions[0];
    const detail = await (await fetch(`${base}/api/sessions/${encodeURIComponent(firstSess.harness)}/${encodeURIComponent(firstSess.id)}`)).json();
    assert.ok(detail.session && Array.isArray(detail.messages));

    // Start SSE listener before sending a demo turn
    const ssePromise = collectSseUntil(
      `${base}/api/events?afterSeq=0`,
      {},
      (evt, all) => {
        const d = evt.data;
        if (!d || typeof d !== "object") return false;
        const t = String(d.type || d.event || "");
        return /complete|done|finished|turn_end|idle/i.test(t) || all.length >= 12;
      },
      10_000
    );

    await new Promise((r) => setTimeout(r, 150));
    const sendRes = await fetch(`${base}/api/sessions/demo/send`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        prompt: "Summarize workspace health in one short bullet",
        cwd: repoDir,
      }),
    });
    assert.equal(sendRes.status, 200);
    const sent = await sendRes.json();
    assert.equal(sent.ok, true);
    assert.ok(sent.runId && sent.sessionId);

    const sseEvents = await ssePromise;
    assert.ok(sseEvents.length > 0, "Expected live SSE events during demo turn");
    const firstSeq = Number(sseEvents.find((e) => e.id)?.id || 0);
    assert.ok(firstSeq >= 1, "SSE events must carry numeric sequence IDs");

    // Verify SSE replay with afterSeq returns subsequent events
    const replayEvents = await collectSseUntil(
      `${base}/api/events?afterSeq=${firstSeq}`,
      {},
      (_evt, all) => all.length >= 1,
      3_000
    );
    assert.ok(replayEvents.length >= 1, "SSE replay must return events after given afterSeq");

    const focusRes = await fetch(`${base}/api/events/focus`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ clientId: "test-client", harness: "demo", sessionId: sent.sessionId }),
    });
    assert.equal(focusRes.status, 200);

    // Session PATCH & DELETE
    const patchRes = await fetch(`${base}/api/sessions/demo/${encodeURIComponent(sent.sessionId)}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "Renamed Demo Session", pinned: true }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.ok, true);

    // The stream fixture can still be running after its first completed message.
    const intRes = await fetch(`${base}/api/runs/${encodeURIComponent(sent.runId)}/interrupt`, {
      method: "POST",
      headers: jsonHeaders,
    });
    assert.equal(intRes.status, 200);

    // 4. Groups CRUD
    const gCreate = await (await fetch(`${base}/api/groups`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "Backend Work" }),
    })).json();
    const gid = gCreate.group?.id || gCreate.id;
    assert.ok(gid, "Group create must return id");
    assert.equal((await fetch(`${base}/api/groups`)).status, 200);
    assert.equal((await fetch(`${base}/api/groups/${encodeURIComponent(gid)}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "Backend Core" }),
    })).status, 200);
    assert.equal((await fetch(`${base}/api/groups/${encodeURIComponent(gid)}`, {
      method: "DELETE",
      headers: { origin: base },
    })).status, 200);

    // 5. Quick Commands CRUD
    const qcCreate = await (await fetch(`${base}/api/quick-commands`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ label: "Run tests", prompt: "Run npm test and summarize failures" }),
    })).json();
    const qcid = qcCreate.command?.id || qcCreate.id;
    assert.ok(qcid, "Quick command create must return id");
    assert.equal((await fetch(`${base}/api/quick-commands`)).status, 200);
    assert.equal((await fetch(`${base}/api/quick-commands/${encodeURIComponent(qcid)}`, {
      method: "DELETE",
      headers: { origin: base },
    })).status, 200);

    // 6. Interactions, Workspace Diff, Assist, Cross-Harness
    const inter = await (await fetch(`${base}/api/interactions`)).json();
    assert.ok(Array.isArray(inter.interactions));

    const diffRes = await fetch(`${base}/api/workspace/diff?cwd=${encodeURIComponent(repoDir)}`);
    assert.equal(diffRes.status, 200);
    const diff = await diffRes.json();
    assert.equal(diff.ok, true);
    assert.ok(JSON.stringify(diff).includes("app.txt"), "Git diff must report modified app.txt");

    const cat = await (await fetch(`${base}/api/assist/catalog?harness=demo`)).json();
    assert.ok(Array.isArray(cat.commands));
    const ment = await (await fetch(`${base}/api/assist/mentions?q=app&cwd=${encodeURIComponent(repoDir)}`)).json();
    assert.ok(Array.isArray(ment.items));

    const links = await (await fetch(`${base}/api/cross-harness/links`)).json();
    assert.ok(links && typeof links === "object");
    const prevRes = await fetch(`${base}/api/cross-harness/handoff/preview`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        sourceHarness: firstSess.harness,
        sourceSessionId: firstSess.id,
        targetHarness: "demo",
        note: "Continue verification",
      }),
    });
    assert.equal(prevRes.status, 200);

    const handoffRes = await fetch(`${base}/api/cross-harness/handoff`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        sourceHarness: firstSess.harness,
        sourceSessionId: firstSess.id,
        targetHarness: "demo",
        targetModel: "demo-fast",
        cwd: repoDir,
        note: "Handoff E2E check",
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoff = await handoffRes.json();
    assert.equal(handoff.ok, true);
    assert.ok(handoff.sessionId);
    // Verify targetModel from UI handoff payload was honored on the created target session
    const handoffDetail = await (await fetch(`${base}/api/sessions/demo/${encodeURIComponent(handoff.sessionId)}`)).json();
    assert.equal(handoffDetail.session?.model, "demo-fast", "Handoff must honor targetModel from frontend payload");

    const relayRes = await fetch(`${base}/api/cross-harness/relay`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        fromHarness: firstSess.harness,
        fromSessionId: firstSess.id,
        toHarness: "demo",
        prompt: "Quick relay verification",
      }),
    });
    assert.equal(relayRes.status, 200);
    const relay = await relayRes.json();
    assert.equal(relay.ok, true);
    assert.ok(typeof relay.reply === "string" && relay.reply.length > 0, "Relay must return reply text");

    for (const [options, code] of [
      [{ relayDepth: 3 }, "RELAY_DEPTH_EXCEEDED"],
      [{ relayChain: ["demo"] }, "RELAY_LOOP_DETECTED"],
    ]) {
      const blocked = await fetch(`${base}/api/cross-harness/relay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toHarness: "demo", prompt: "Must be blocked before dispatch", ...options }),
      });
      assert.equal(blocked.status, 400);
      assert.equal((await blocked.json()).code, code);
    }

    // 7. Unified Memory & Skills HTTP endpoints
    const kb = await (await fetch(`${base}/api/kb`)).json();
    assert.ok(kb.memoryDir && typeof kb.currentMd === "string");
    const docRes = await fetch(`${base}/api/kb/doc/CURRENT.md`);
    assert.equal(docRes.status, 200);
    const attRes = await fetch(`${base}/api/kb/attempts`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        entryId: "api-e2e-check",
        title: "SSE reconnect test",
        domain: "network",
        kind: "problem",
        harness: "demo",
        rationale: "Ensure replay works after disconnect",
        observedSummary: "Verified via E2E suite",
        observedStatus: "confirmed",
      }),
    });
    assert.equal(attRes.status, 200);
    const att = await attRes.json();
    assert.equal(att.ok, true);
    assert.ok(att.attemptId);

    const verifyRes = await fetch(`${base}/api/kb/attempts/${encodeURIComponent(att.attemptId)}/verify`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ harness: "claude", model: "claude-sonnet", outcome: "pass", evidence: "Verified via HTTP E2E" }),
    });
    assert.equal(verifyRes.status, 200);

    const aliasRes = await fetch(`${base}/api/kb/aliases`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ fromId: "old-sse-bug", toId: "api-e2e-check" }),
    });
    assert.equal(aliasRes.status, 200);

    assert.equal((await fetch(`${base}/api/kb/query?q=reconnect`)).status, 200);
    assert.equal((await fetch(`${base}/api/kb/refresh`, { method: "POST", headers: jsonHeaders })).status, 200);
    assert.equal((await fetch(`${base}/api/kb/scan`, { method: "POST", headers: jsonHeaders, body: "{}" })).status, 200);
    assert.equal((await fetch(`${base}/api/skills`)).status, 200);
    // Opt-in skill link without confirm=true must be rejected with 400
    const linkDeny = await fetch(`${base}/api/skills/nonexistent-skill/link`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ targetRoot: "codex", confirm: false }),
    });
    assert.equal(linkDeny.status, 400);

    // 8. bin/hub-ask.mjs CLI E2E against live loopback Hub (async so in-process Hub stays responsive)
    const hubAskPath = path.join(REPO_ROOT, "bin", "hub-ask.mjs");
    const hubAskHelp = spawnSync(process.execPath, [hubAskPath, "--help"], { encoding: "utf8" });
    assert.equal(hubAskHelp.status, 0, `hub-ask --help failed: ${hubAskHelp.stderr}`);
    const hubAskList = await execFileAsync(process.execPath, [hubAskPath, "list", "--json"], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        HARNESS_HUB_URL: base,
        HARNESS_HUB_RELAY_TOKEN_FILE: path.join(tmpDir, "data", "relay-token"),
      },
    });
    const hubAskParsed = JSON.parse(hubAskList.stdout.trim());
    assert.ok(Array.isArray(hubAskParsed.sessions) && hubAskParsed.sessions.length > 0, "hub-ask list must return demo sessions");

    // Delete demo session cleanly
    const delSess = await fetch(`${base}/api/sessions/demo/${encodeURIComponent(sent.sessionId)}`, {
      method: "DELETE",
      headers: { origin: base },
    });
    assert.equal(delSess.status, 200);
  } finally {
    if (hub?.close) await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Zero-PIN --mode node direct connection + optional HARNESS_HUB_NODE_TOKEN + Hub remote proxy E2E", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-e2e-node-"));
  const openNode = await createHubServer({
    mode: "node",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    instanceName: "Worker Node Open",
    dataDir: path.join(tmpDir, "node-open"),
    memoryDir: path.join(tmpDir, "mem-open"),
  });
  const tokenNode = await createHubServer({
    mode: "node",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    instanceName: "Worker Node Token",
    nodeToken: "optional-lan-shared-secret",
    dataDir: path.join(tmpDir, "node-tok"),
    memoryDir: path.join(tmpDir, "mem-tok"),
  });
  const hub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    instanceName: "Main Hub",
    dataDir: path.join(tmpDir, "hub-data"),
    memoryDir: path.join(tmpDir, "hub-mem"),
  });

  try {
    // 1. Open node works directly with ZERO PIN / ZERO token
    const nodeDemo = openNode.adapters.getAdapter("demo");
    const originalModels = nodeDemo.listModels;
    nodeDemo.listModels = async () => (await originalModels()).map((model) => model.id === "demo-balanced"
      ? { ...model, reasoningEfforts: ["low", "xhigh"], defaultReasoningEffort: "xhigh", privateMetadata: "fixture" }
      : model);
    const openInfoRes = await fetch(`${openNode.url}/api/node/info`);
    assert.equal(openInfoRes.status, 200, "Open node /api/node/info must allow direct LAN access");
    const openInfo = await openInfoRes.json();
    assert.ok(openInfo.host || openInfo.nodeId);
    assert.equal(openInfo.models, undefined, "discovery does not probe model catalogs");
    const nodeModels = await fetch(`${openNode.url}/api/node/info?models=1`).then((res) => res.json());
    const balanced = nodeModels.models.demo.find((model) => model.id === "demo-balanced");
    assert.equal(balanced.default, true);
    assert.deepEqual(balanced.efforts, ["low", "xhigh"]);
    assert.equal(balanced.defaultEffort, "xhigh");
    assert.equal(balanced.privateMetadata, undefined);

    const openSessRes = await fetch(`${openNode.url}/api/node/sessions`);
    assert.equal(openSessRes.status, 200);

    // 2. Token-protected node rejects unauthenticated and accepts Bearer token
    const tokDeny = await fetch(`${tokenNode.url}/api/node/info`);
    assert.equal(tokDeny.status, 401, "Token-protected node must reject missing Bearer token");
    const tokAllow = await fetch(`${tokenNode.url}/api/node/info`, {
      headers: { authorization: "Bearer optional-lan-shared-secret" },
    });
    assert.equal(tokAllow.status, 200, "Token-protected node must accept valid Bearer token");

    // 3. Hub connects directly to open node via POST /api/discovery/nodes/manual
    const addOpen = await fetch(`${hub.url}/api/discovery/nodes/manual`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ url: openNode.url, name: "Open Worker" }),
    });
    assert.equal(addOpen.status, 200);
    const addedOpen = await addOpen.json();
    assert.equal(addedOpen.ok, true);
    const openNodeId = addedOpen.node.nodeId;
    assert.ok(openNodeId);

    // 5. Hub connects to token node via optional token
    const addTok = await fetch(`${hub.url}/api/discovery/nodes/manual`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ url: tokenNode.url, name: "Token Worker", token: "optional-lan-shared-secret" }),
    });
    assert.equal(addTok.status, 200);
    const addedTok = await addTok.json();
    assert.equal(addedTok.ok, true);

    // Verify Hub discovery & sessions include remote node
    const hubDisc = await (await fetch(`${hub.url}/api/discovery`)).json();
    assert.ok(hubDisc.lanPeers.some((p) => p.nodeId === openNodeId), "Hub discovery must list connected LAN node");

    // Verify Hub exposes remote adapter and proxies live turn + SSE streaming end-to-end
    const hubBoot = await (await fetch(`${hub.url}/api/bootstrap`)).json();
    const remoteHarnessId = `remote:${openNodeId}:demo`;
    assert.ok(
      hubBoot.adapters.some((a) => a.id === remoteHarnessId),
      `Expected Hub adapters to include ${remoteHarnessId}, got: ${hubBoot.adapters.map((a) => a.id).join(", ")}`
    );
    assert.deepEqual(hubBoot.models[remoteHarnessId], nodeModels.models.demo, "LAN adapter reads the node's catalog");

    const remoteSsePromise = collectSseUntil(
      `${hub.url}/api/events?afterSeq=0`,
      {},
      (evt) => evt.data?.harness === remoteHarnessId && /turn\.completed/i.test(String(evt.data?.type || "")),
      10_000
    );
    await new Promise((r) => setTimeout(r, 150));
    const remoteSendRes = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(remoteHarnessId)}/send`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ prompt: "Hello remote LAN node via Hub proxy" }),
    });
    assert.equal(remoteSendRes.status, 200, "Remote node turn via Hub proxy must return 200");
    const remoteSent = await remoteSendRes.json();
    assert.equal(remoteSent.ok, true);
    assert.ok(remoteSent.sessionId);

    const remoteEvents = await remoteSsePromise;
    assert.ok(
      remoteEvents.some((e) => e.data?.harness === remoteHarnessId && e.data?.type === "turn.completed"),
      "Hub SSE stream must receive turn.completed from proxied remote LAN node"
    );

    const remoteDetailRes = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(remoteHarnessId)}/${encodeURIComponent(remoteSent.sessionId)}`);
    assert.equal(remoteDetailRes.status, 200);
    const remoteDetail = await remoteDetailRes.json();
    assert.ok(Array.isArray(remoteDetail.messages) && remoteDetail.messages.length >= 2, "Remote session transcript must be readable through Hub");

    const remoteQuestion = "Ask the discovered remote harness";
    const remoteRelayRes = await fetch(`${hub.url}/api/cross-harness/relay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toHarness: remoteHarnessId, prompt: remoteQuestion, wait: true }),
    });
    assert.equal(remoteRelayRes.status, 200);
    const remoteRelay = await remoteRelayRes.json();
    assert.equal(remoteRelay.harness, remoteHarnessId);
    assert.equal(remoteRelay.status, "completed");
    assert.ok(remoteRelay.reply);
    const remoteRelayDetail = await (await fetch(`${hub.url}/api/sessions/${encodeURIComponent(remoteHarnessId)}/${encodeURIComponent(remoteRelay.sessionId)}`)).json();
    assert.ok(remoteRelayDetail.messages.some((m) => m.role === "user" && m.text === remoteQuestion));
    assert.ok(remoteRelayDetail.messages.some((m) => m.role === "assistant" && m.text === remoteRelay.reply));

    // Remove node cleanly
    const delNode = await fetch(`${hub.url}/api/discovery/nodes/${encodeURIComponent(openNodeId)}`, {
      method: "DELETE",
      headers: { origin: hub.url },
    });
    assert.equal(delNode.status, 200);
  } finally {
    if (hub?.close) await hub.close();
    if (openNode?.close) await openNode.close();
    if (tokenNode?.close) await tokenNode.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("CLI bin/harness-hub.mjs supports --help, discover --json, init, and --demo startup", async () => {
  const cliPath = path.join(REPO_ROOT, "bin", "harness-hub.mjs");
  assert.ok(fs.existsSync(cliPath), "bin/harness-hub.mjs must exist");

  const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, `--help failed: ${help.stderr}`);
  assert.match(help.stdout, /--demo/);
  assert.match(help.stdout, /--lan/);
  assert.match(help.stdout, /--mode/);
  assert.match(help.stdout, /discover/);

  const disc = spawnSync(process.execPath, [cliPath, "discover", "--json", "--timeout", "400"], {
    encoding: "utf8",
    env: { ...process.env, HARNESS_HUB_NO_MDNS: "1", HARNESS_HUB_MDNS: "0" },
  });
  assert.equal(disc.status, 0, `discover --json failed: ${disc.stderr}`);
  const snap = JSON.parse(disc.stdout.trim());
  assert.ok(Array.isArray(snap.localHarnesses) && Array.isArray(snap.apps));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-cli-run-"));
  try {
    const init = spawnSync(process.execPath, [cliPath, "init", "--with-examples"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HARNESS_HUB_DATA_DIR: path.join(tmpDir, "data"),
        HARNESS_HUB_MEMORY_DIR: path.join(tmpDir, "memory"),
        HARNESS_HUB_CONFIG: path.join(tmpDir, "config.json"),
        HARNESS_HUB_CONFIG_PATH: path.join(tmpDir, "config.json"),
      },
    });
    assert.equal(init.status, 0, `init failed: ${init.stderr}`);

    // Demo server startup and graceful SIGTERM shutdown
    const child = spawn(process.execPath, [cliPath, "--demo", "--port", "0", "--no-mdns"], {
      env: {
        ...process.env,
        HARNESS_HUB_DATA_DIR: path.join(tmpDir, "run-data"),
        HARNESS_HUB_MEMORY_DIR: path.join(tmpDir, "run-mem"),
      },
    });
    let output = "";
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`CLI --demo startup timed out. Output:\n${output}`));
      }, 10_000);
      const checkReady = (chunk) => {
        output += chunk.toString("utf8");
        if (/http:\/\/127\.0\.0\.1:\d+/.test(output)) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", checkReady);
      child.stderr.on("data", checkReady);
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI --demo exited prematurely with code ${code}:\n${output}`));
      });
    });
    child.kill("SIGTERM");
    const exitCode = await new Promise((resolve) => child.on("close", (code) => resolve(code)));
    assert.ok(exitCode === 0 || exitCode === null, `Expected clean SIGTERM exit, got ${exitCode}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("GET /api/bootstrap reports real local Codex SQLite and Claude JSONL tokensUsed with zero fabrication", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-usage-real-"));
  const workDir = path.join(tmpDir, "workspace");
  const codexHome = path.join(tmpDir, "codex-home");
  const claudeHome = path.join(tmpDir, "claude-home");
  const copilotStateDir = path.join(tmpDir, "copilot-state");
  const dataDir = path.join(tmpDir, "data");
  const memoryDir = path.join(tmpDir, "memory");
  fs.mkdirSync(workDir, { recursive: true });

  const now = Date.now();
  const rollout1Path = path.join(codexHome, "sessions", "2026", "12", "13", "rollout-codex-tok-1.jsonl");
  writeCodexRolloutFile(rollout1Path, {
    sessionId: "codex-tok-1",
    cwd: workDir,
    messages: [
      { id: "c1", role: "user", text: "Audit SQLite tokens", ts: now - 5000 },
      { id: "c2", role: "assistant", text: "Checked real tokens", ts: now - 4000 },
    ],
    mtimeMs: now - 4000,
  });
  writeCodexStateDb(path.join(codexHome, "state_5.sqlite"), [
    {
      id: "codex-tok-1",
      title: "Codex token session 1",
      first_user_message: "Audit SQLite tokens",
      cwd: workDir,
      model: "gpt-5-codex",
      created_at_ms: now - 5000,
      updated_at_ms: now - 4000,
      rollout_path: rollout1Path,
      tokens_used: 12500,
    },
    {
      id: "codex-tok-2",
      title: "Codex SQLite-only token session",
      first_user_message: "Check db only row",
      cwd: workDir,
      model: "gpt-5-codex",
      created_at_ms: now - 3000,
      updated_at_ms: now - 2500,
      rollout_path: "",
      tokens_used: 7500,
    },
    {
      id: "codex-notok-3",
      title: "Codex zero token row",
      first_user_message: "No recorded tokens yet",
      cwd: workDir,
      model: "gpt-5-codex",
      created_at_ms: now - 2000,
      updated_at_ms: now - 1500,
      rollout_path: "",
      tokens_used: 0,
    },
  ]);

  writeClaudeJsonlFile(path.join(claudeHome, "projects", "sample-proj", "claude-tok-1.jsonl"), {
    sessionId: "claude-tok-1",
    cwd: workDir,
    messages: [
      { id: "cl1", role: "user", text: "Measure Claude usage", ts: now - 3500 },
      {
        id: "cl2",
        role: "assistant",
        text: "Turn 1 complete",
        ts: now - 3200,
        usage: {
          input_tokens: 1000,
          output_tokens: 250,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 150,
        },
      },
      {
        id: "cl3",
        role: "assistant",
        text: "Turn 2 complete",
        ts: now - 3000,
        usage: {
          input_tokens: 800,
          output_tokens: 300,
        },
      },
    ],
    mtimeMs: now - 3000,
  });
  writeClaudeJsonlFile(path.join(claudeHome, "projects", "sample-proj", "claude-notok-2.jsonl"), {
    sessionId: "claude-notok-2",
    cwd: workDir,
    messages: [
      { id: "cln1", role: "user", text: "Session with no usage field", ts: now - 2800 },
      { id: "cln2", role: "assistant", text: "No telemetry attached", ts: now - 2600 },
    ],
    mtimeMs: now - 2600,
  });

  writeCopilotEventsFile(path.join(copilotStateDir, "copilot-native-notok", "events.jsonl"), {
    cwd: workDir,
    messages: [
      { id: "cp1", role: "user", text: "Copilot session without token telemetry", ts: now - 1800 },
      { id: "cp2", role: "assistant", text: "Copilot answer", ts: now - 1700 },
    ],
    mtimeMs: now - 1700,
  });

  const discovery = createStubDiscovery(["codex", "claude", "copilot"]);
  const emptyOpenclawHome = path.join(tmpDir, "empty-openclaw");
  const adapters = createAdapterRegistry({
    config: {
      demo: false,
      dataDir,
      stateDir: dataDir,
      codexHome,
      claudeHome,
      copilotStateDir,
      openclawHome: emptyOpenclawHome,
      workspaces: [workDir],
    },
    discovery,
  });

  const hub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: false,
    mdns: false,
    noMdns: true,
    dataDir,
    memoryDir,
    codexHome,
    openclawHome: emptyOpenclawHome,
    workspaces: [workDir],
    discovery,
    adapters,
  });

  // Second isolated server containing ONLY sessions without token telemetry
  const noTokDataDir = path.join(tmpDir, "notok-data");
  const noTokCodexHome = path.join(tmpDir, "notok-codex");
  const noTokClaudeHome = path.join(tmpDir, "notok-claude");
  const noTokCopilotDir = path.join(tmpDir, "notok-copilot");
  const noTokOpenclawHome = path.join(tmpDir, "notok-openclaw");
  writeCopilotEventsFile(path.join(noTokCopilotDir, "copilot-only-notok", "events.jsonl"), {
    cwd: workDir,
    messages: [
      { id: "nt1", role: "user", text: "No token source here", ts: now - 1000 },
      { id: "nt2", role: "assistant", text: "Still no tokens", ts: now - 900 },
    ],
    mtimeMs: now - 900,
  });
  const noTokDiscovery = createStubDiscovery(["codex", "claude", "copilot"]);
  const noTokAdapters = createAdapterRegistry({
    config: {
      demo: false,
      dataDir: noTokDataDir,
      stateDir: noTokDataDir,
      codexHome: noTokCodexHome,
      claudeHome: noTokClaudeHome,
      copilotStateDir: noTokCopilotDir,
      openclawHome: noTokOpenclawHome,
      workspaces: [workDir],
    },
    discovery: noTokDiscovery,
  });
  const noTokHub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: false,
    mdns: false,
    noMdns: true,
    dataDir: noTokDataDir,
    memoryDir: path.join(tmpDir, "notok-memory"),
    codexHome: noTokCodexHome,
    openclawHome: noTokOpenclawHome,
    workspaces: [workDir],
    discovery: noTokDiscovery,
    adapters: noTokAdapters,
  });

  try {
    const boot = await (await fetch(`${hub.url}/api/bootstrap`)).json();
    assert.ok(boot.usageSummary, "Bootstrap must include usageSummary");
    assert.equal(boot.usageSummary.recordedTokens, 23000, "Total recordedTokens must sum exact Codex SQLite (20000) + Claude JSONL (3000)");

    const byId = new Map(boot.usageSummary.byHarness.map((h) => [h.id, h]));
    assert.equal(byId.get("codex")?.recordedTokens, 20000, "Codex harness recordedTokens must equal 12500 + 7500");
    assert.equal(byId.get("claude")?.recordedTokens, 3000, "Claude harness recordedTokens must equal 1900 + 1100");
    assert.equal(byId.get("copilot")?.recordedTokens, null, "Copilot without real telemetry must report recordedTokens: null");

    const sessById = new Map(boot.sessions.map((s) => [s.id, s]));
    assert.equal(sessById.get("codex-tok-1")?.tokensUsed, 12500);
    assert.equal(sessById.get("codex-tok-2")?.tokensUsed, 7500);
    assert.equal(sessById.get("codex-notok-3")?.tokensUsed, undefined);
    assert.equal(sessById.get("claude-tok-1")?.tokensUsed, 3000);
    assert.equal(sessById.get("claude-notok-2")?.tokensUsed, undefined);
    assert.equal(sessById.get("copilot-native-notok")?.tokensUsed, undefined);

    const noTokBoot = await (await fetch(`${noTokHub.url}/api/bootstrap`)).json();
    assert.equal(noTokBoot.usageSummary.totalSessions, 1);
    assert.equal(noTokBoot.usageSummary.recordedTokens, null, "When no session has real local token telemetry, recordedTokens must be null");
  } finally {
    if (hub?.close) await hub.close();
    if (noTokHub?.close) await noTokHub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Session continuation (resume) passes exact native CLI resume flags for Hub and native sessions across Codex, Claude, and Copilot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-resume-cli-"));
  const workDir = path.join(tmpDir, "workspace");
  const codexHome = path.join(tmpDir, "codex-home");
  const claudeHome = path.join(tmpDir, "claude-home");
  const copilotStateDir = path.join(tmpDir, "copilot-state");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(workDir, { recursive: true });

  const codexLog = path.join(tmpDir, "logs", "codex.jsonl");
  const claudeLog = path.join(tmpDir, "logs", "claude.jsonl");
  const copilotLog = path.join(tmpDir, "logs", "copilot.jsonl");
  fs.mkdirSync(path.dirname(codexLog), { recursive: true });

  const mockCodexBin = writeMockCliScript(
    path.join(tmpDir, "bin", "mock-codex"),
    `
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ argv, cwd: process.cwd(), codexHome: process.env.CODEX_HOME }) + "\\n");
const sepIdx = argv.indexOf("--");
const isResume = argv[0] === "exec" && argv[1] === "resume";
const threadId = isResume && sepIdx >= 0 && argv[sepIdx + 1] ? argv[sepIdx + 1] : "codex-native-captured-01";
const prompt = sepIdx >= 0 ? argv[argv.length - 1] : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex ack: " + prompt } }));
if (prompt === "Fail after partial output") {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "Provider rejected the turn" } }));
  process.exitCode = 1;
}
`
  );

  const mockClaudeBin = writeMockCliScript(
    path.join(tmpDir, "bin", "mock-claude"),
    `
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--help")) process.exit(0);
fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const resumeIdx = argv.indexOf("--resume");
const sid = resumeIdx >= 0 && argv[resumeIdx + 1] ? argv[resumeIdx + 1] : "claude-native-captured-01";
const prompt = argv[argv.length - 1] || "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
console.log(JSON.stringify({ type: "assistant", session_id: sid, message: { role: "assistant", content: [{ type: "text", text: "Claude ack: " + prompt }] } }));
`
  );

  const mockCopilotBin = writeMockCliScript(
    path.join(tmpDir, "bin", "mock-copilot"),
    `
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--help")) process.exit(0);
fs.appendFileSync(${JSON.stringify(copilotLog)}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const resumeArg = argv.find((a) => a.startsWith("--resume="));
const sid = resumeArg ? resumeArg.slice("--resume=".length) : "copilot-native-captured-01";
const pIdx = argv.indexOf("-p");
const prompt = pIdx >= 0 && argv[pIdx + 1] ? argv[pIdx + 1] : "";
console.log(JSON.stringify({ type: "session.start", data: { sessionId: sid } }));
console.log(JSON.stringify({ type: "assistant.message_delta", sessionId: sid, data: { deltaContent: "Copilot ack: " + prompt } }));
`
  );

  const now = Date.now();
  // Seed existing native sessions (not in hubStoreDir)
  writeCodexRolloutFile(path.join(codexHome, "sessions", "2026", "12", "13", "rollout-native-existing.jsonl"), {
    sessionId: "codex-native-rollout-99",
    cwd: workDir,
    messages: [
      { id: "nr1", role: "user", text: "Existing native Codex question", ts: now - 5000 },
      { id: "nr2", role: "assistant", text: "Existing native Codex answer", ts: now - 4500 },
    ],
    mtimeMs: now - 4500,
  });
  writeClaudeJsonlFile(path.join(claudeHome, "projects", "demo-proj", "claude-native-jsonl-99.jsonl"), {
    sessionId: "claude-native-jsonl-99",
    cwd: workDir,
    messages: [
      { id: "nc1", role: "user", text: "Existing native Claude question", ts: now - 5000 },
      { id: "nc2", role: "assistant", text: "Existing native Claude answer", ts: now - 4500 },
    ],
    mtimeMs: now - 4500,
  });
  writeCopilotEventsFile(path.join(copilotStateDir, "copilot-native-events-99", "events.jsonl"), {
    cwd: workDir,
    messages: [
      { id: "np1", role: "user", text: "Existing native Copilot question", ts: now - 5000 },
      { id: "np2", role: "assistant", text: "Existing native Copilot answer", ts: now - 4500 },
    ],
    mtimeMs: now - 4500,
  });

  const discovery = createStubDiscovery(["codex", "claude", "copilot"]);
  const codex = createCodexAdapter({
    config: { stateDir: dataDir, codexHome, codexBin: mockCodexBin },
    discovery,
  });
  const claude = createClaudeAdapter({
    config: { stateDir: dataDir, claudeHome, claudeBin: mockClaudeBin },
    discovery,
  });
  const copilot = createCopilotAdapter({
    config: { stateDir: dataDir, copilotStateDir, copilotBin: mockCopilotBin },
    discovery,
  });

  try {
    // 1. Codex: brand-new Hub turn -> follow-up Hub turn -> native rollout continuation
    const cxTurn1 = await codex.startTurn({ cwd: workDir, prompt: "First Codex turn", model: "gpt-5-codex", mode: "read-only" });
    const cxTurn2 = await codex.startTurn({ sessionId: cxTurn1.sessionId, prompt: "Second Codex turn", reasoningEffort: "high", mode: "read-only" });
    assert.equal(cxTurn2.sessionId, cxTurn1.sessionId);
    const cxNativeTurn = await codex.startTurn({ sessionId: "codex-native-rollout-99", cwd: workDir, prompt: "Continue native rollout", model: "o3", mode: "workspace-write" });
    assert.equal(cxNativeTurn.sessionId, "codex-native-rollout-99");

    const cxCalls = readLoggedInvocations(codexLog);
    assert.equal(cxCalls.length, 3);
    assert.deepEqual(cxCalls[0].argv, ["exec", "--json", "-s", "read-only", "--cd", workDir, "-m", "gpt-5-codex", "--", "First Codex turn"]);
    assert.deepEqual(cxCalls[1].argv, ["exec", "resume", "--json", "-c", 'sandbox_mode="read-only"', "-m", "gpt-5-codex", "-c", 'model_reasoning_effort="high"', "--", "codex-native-captured-01", "Second Codex turn"]);
    assert.ok(
      samePath(cxCalls[1].cwd, fs.realpathSync(workDir)),
      `Expected Codex resume cwd ${cxCalls[1].cwd} to match ${fs.realpathSync(workDir)}`
    );
    assert.equal(cxCalls[1].codexHome, codexHome);
    assert.deepEqual(cxCalls[2].argv, ["exec", "resume", "--json", "-c", 'sandbox_mode="workspace-write"', "-m", "o3", "--", "codex-native-rollout-99", "Continue native rollout"]);
    const cxNativeDetail = await codex.getSessionDetail("codex-native-rollout-99");
    assert.equal(cxNativeDetail.messages.length, 4, "Resuming native Codex rollout must preserve prior 2 messages and append 2 new messages");
    assert.equal(cxNativeDetail.messages[0].text, "Existing native Codex question");
    assert.equal(cxNativeDetail.messages[3].text, "Codex ack: Continue native rollout");

    // Codex can archive a thread externally while the Hub's copy remains active.
    writeCodexStateDb(path.join(codexHome, "state_5.sqlite"), [
      { id: "codex-native-captured-01", archived: 1 },
      { id: "codex-native-rollout-99", archived: 1 },
    ]);
    assert.deepEqual(await codex.listSessions(), []);
    const archivedDetail = await codex.getSessionDetail(cxTurn1.sessionId);
    assert.equal(archivedDetail.session.status, "archived");
    assert.equal(archivedDetail.canReply, false);
    for (const sessionId of [cxTurn1.sessionId, "codex-native-captured-01", "codex-native-rollout-99"]) {
      await assert.rejects(codex.startTurn({ sessionId, prompt: "Do not send this" }), { statusCode: 409 });
    }
    await assert.rejects(codex.startTurn({ sessionId: "missing", prompt: "Do not create a new session" }), { statusCode: 404 });
    assert.equal(readLoggedInvocations(codexLog).length, 3);

    const failureEvents = [];
    await assert.rejects(codex.startTurn({
      cwd: workDir,
      prompt: "Fail after partial output",
      onEvent: (evt) => failureEvents.push(evt.type),
    }), /Provider rejected the turn/);
    assert.deepEqual(failureEvents.filter((type) => type.startsWith("turn.")), ["turn.started", "turn.error"]);

    // 2. Claude: brand-new Hub turn -> follow-up Hub turn -> native JSONL continuation
    const clTurn1 = await claude.startTurn({ cwd: workDir, prompt: "First Claude turn", model: "sonnet", mode: "plan" });
    const clTurn2 = await claude.startTurn({ sessionId: clTurn1.sessionId, cwd: workDir, prompt: "Second Claude turn", model: "sonnet", mode: "plan" });
    assert.equal(clTurn2.sessionId, clTurn1.sessionId);
    const clNativeTurn = await claude.startTurn({ sessionId: "claude-native-jsonl-99", cwd: workDir, prompt: "Continue native claude", model: "opus", mode: "default" });
    assert.equal(clNativeTurn.sessionId, "claude-native-jsonl-99");

    const clCalls = readLoggedInvocations(claudeLog);
    assert.equal(clCalls.length, 3);
    assert.equal(clCalls[0].argv.includes("--resume"), false, "Brand-new Claude turn must not pass --resume");
    assert.deepEqual(clCalls[1].argv, ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan", "--model", "sonnet", "--resume", "claude-native-captured-01", "--", "Second Claude turn"]);
    assert.deepEqual(clCalls[2].argv, ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "default", "--model", "opus", "--resume", "claude-native-jsonl-99", "--", "Continue native claude"]);
    const clNativeDetail = await claude.getSessionDetail("claude-native-jsonl-99");
    assert.equal(clNativeDetail.messages.length, 4, "Resuming native Claude JSONL must preserve prior 2 messages and append 2 new messages");
    assert.equal(clNativeDetail.messages[0].text, "Existing native Claude question");
    assert.equal(clNativeDetail.messages[3].text, "Claude ack: Continue native claude");

    // 3. Copilot: brand-new Hub turn -> follow-up Hub turn -> native events.jsonl continuation
    const cpTurn1 = await copilot.startTurn({ cwd: workDir, prompt: "First Copilot turn", model: "claude-sonnet-4.5" });
    const cpTurn2 = await copilot.startTurn({ sessionId: cpTurn1.sessionId, cwd: workDir, prompt: "Second Copilot turn", model: "claude-sonnet-4.5" });
    assert.equal(cpTurn2.sessionId, cpTurn1.sessionId);
    const cpNativeTurn = await copilot.startTurn({ sessionId: "copilot-native-events-99", cwd: workDir, prompt: "Continue native copilot", model: "gpt-5" });
    assert.equal(cpNativeTurn.sessionId, "copilot-native-events-99");

    const cpCalls = readLoggedInvocations(copilotLog);
    assert.equal(cpCalls.length, 3);
    assert.equal(cpCalls[0].argv.some((a) => a.startsWith("--resume")), false, "Brand-new Copilot turn must not pass --resume");
    assert.deepEqual(cpCalls[1].argv, ["-p", "Second Copilot turn", "--output-format", "json", "--stream", "on", "--model", "claude-sonnet-4.5", "--resume=copilot-native-captured-01"]);
    assert.deepEqual(cpCalls[2].argv, ["-p", "Continue native copilot", "--output-format", "json", "--stream", "on", "--model", "gpt-5", "--resume=copilot-native-events-99"]);
    const cpNativeDetail = await copilot.getSessionDetail("copilot-native-events-99");
    assert.equal(cpNativeDetail.messages.length, 4, "Resuming native Copilot events.jsonl must preserve prior 2 messages and append 2 new messages");
    assert.equal(cpNativeDetail.messages[0].text, "Existing native Copilot question");
    assert.equal(cpNativeDetail.messages[3].text, "Copilot ack: Continue native copilot");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Bidirectional session sync deduplicates Hub + native sessions and syncs newer native updates across Codex, Claude, and Copilot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-bidir-sync-"));
  const workDir = path.join(tmpDir, "workspace");
  const codexHome = path.join(tmpDir, "codex-home");
  const claudeHome = path.join(tmpDir, "claude-home");
  const copilotStateDir = path.join(tmpDir, "copilot-state");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(workDir, { recursive: true });

  const codexLog = path.join(tmpDir, "logs", "codex.jsonl");
  const claudeLog = path.join(tmpDir, "logs", "claude.jsonl");
  const copilotLog = path.join(tmpDir, "logs", "copilot.jsonl");
  fs.mkdirSync(path.dirname(codexLog), { recursive: true });

  const mockCodexBin = writeMockCliScript(
    path.join(tmpDir, "bin", "mock-codex"),
    `
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ argv }) + "\\n");
const sepIdx = argv.indexOf("--");
const isResume = argv[0] === "exec" && argv[1] === "resume";
const threadId = isResume && sepIdx >= 0 && argv[sepIdx + 1] ? argv[sepIdx + 1] : "codex-bidir-nat-1";
const prompt = sepIdx >= 0 ? argv[argv.length - 1] : "";
console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Codex Hub reply: " + prompt } }));
`
  );
  const mockClaudeBin = writeMockCliScript(
    path.join(tmpDir, "bin", "mock-claude"),
    `
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--help")) process.exit(0);
fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify({ argv }) + "\\n");
const resumeIdx = argv.indexOf("--resume");
const sid = resumeIdx >= 0 && argv[resumeIdx + 1] ? argv[resumeIdx + 1] : "claude-bidir-nat-1";
const prompt = argv[argv.length - 1] || "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
console.log(JSON.stringify({ type: "assistant", session_id: sid, message: { role: "assistant", content: [{ type: "text", text: "Claude Hub reply: " + prompt }] } }));
`
  );
  const mockCopilotBin = writeMockCliScript(
    path.join(tmpDir, "bin", "mock-copilot"),
    `
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--help")) process.exit(0);
fs.appendFileSync(${JSON.stringify(copilotLog)}, JSON.stringify({ argv }) + "\\n");
const resumeArg = argv.find((a) => a.startsWith("--resume="));
const sid = resumeArg ? resumeArg.slice("--resume=".length) : "copilot-bidir-nat-1";
const pIdx = argv.indexOf("-p");
const prompt = pIdx >= 0 && argv[pIdx + 1] ? argv[pIdx + 1] : "";
console.log(JSON.stringify({ type: "session.start", data: { sessionId: sid } }));
console.log(JSON.stringify({ type: "assistant.message_delta", sessionId: sid, data: { deltaContent: "Copilot Hub reply: " + prompt } }));
`
  );

  const discovery = createStubDiscovery(["codex", "claude", "copilot"]);
  const codex = createCodexAdapter({ config: { stateDir: dataDir, codexHome, codexBin: mockCodexBin }, discovery });
  const claude = createClaudeAdapter({ config: { stateDir: dataDir, claudeHome, claudeBin: mockClaudeBin }, discovery });
  const copilot = createCopilotAdapter({ config: { stateDir: dataDir, copilotStateDir, copilotBin: mockCopilotBin }, discovery });

  try {
    // Step 1: Start a fresh Hub turn in each harness (Hub -> Native captures cliSessionId)
    const cxT1 = await codex.startTurn({ cwd: workDir, prompt: "Turn 1 from Hub (Codex)" });
    const clT1 = await claude.startTurn({ cwd: workDir, prompt: "Turn 1 from Hub (Claude)" });
    const cpT1 = await copilot.startTurn({ cwd: workDir, prompt: "Turn 1 from Hub (Copilot)" });

    // Step 2: Simulate native CLI continuing each session on disk AFTER Hub Turn 1
    const newerMs = Date.now() + 5000;
    const cxRolloutPath = path.join(codexHome, "sessions", "2026", "12", "13", "rollout-bidir-nat-1.jsonl");
    writeCodexRolloutFile(cxRolloutPath, {
      sessionId: "codex-bidir-nat-1",
      cwd: workDir,
      messages: [
        { id: "m1", role: "user", text: "Turn 1 from Hub (Codex)", ts: newerMs - 4000 },
        { id: "m2", role: "assistant", text: "Codex Hub reply: Turn 1 from Hub (Codex)", ts: newerMs - 3000 },
        { id: "m3", role: "user", text: "Turn 2 added natively in Codex CLI", ts: newerMs - 1000 },
        { id: "m4", role: "assistant", text: "Native Codex Turn 2 response", ts: newerMs },
      ],
      mtimeMs: newerMs,
    });
    writeCodexStateDb(path.join(codexHome, "state_5.sqlite"), [
      {
        id: "codex-bidir-nat-1",
        title: "Codex Native Title",
        first_user_message: "Turn 1 from Hub (Codex)",
        cwd: workDir,
        model: "gpt-5-codex",
        created_at_ms: newerMs - 4000,
        updated_at_ms: newerMs,
        rollout_path: cxRolloutPath,
        tokens_used: 4321,
      },
    ]);

    writeClaudeJsonlFile(path.join(claudeHome, "projects", "bidir-proj", "claude-bidir-nat-1.jsonl"), {
      sessionId: "claude-bidir-nat-1",
      cwd: workDir,
      messages: [
        { id: "m1", role: "user", text: "Turn 1 from Hub (Claude)", ts: newerMs - 4000 },
        { id: "m2", role: "assistant", text: "Claude Hub reply: Turn 1 from Hub (Claude)", ts: newerMs - 3000, usage: { input_tokens: 500, output_tokens: 200 } },
        { id: "m3", role: "user", text: "Turn 2 added natively in Claude CLI", ts: newerMs - 1000 },
        { id: "m4", role: "assistant", text: "Native Claude Turn 2 response", ts: newerMs, usage: { input_tokens: 1000, output_tokens: 400 } },
      ],
      mtimeMs: newerMs,
    });

    writeCopilotEventsFile(path.join(copilotStateDir, "copilot-bidir-nat-1", "events.jsonl"), {
      cwd: workDir,
      messages: [
        { id: "m1", role: "user", text: "Turn 1 from Hub (Copilot)", ts: newerMs - 4000 },
        { id: "m2", role: "assistant", text: "Copilot Hub reply: Turn 1 from Hub (Copilot)", ts: newerMs - 3000 },
        { id: "m3", role: "user", text: "Turn 2 added natively in Copilot CLI", ts: newerMs - 1000 },
        { id: "m4", role: "assistant", text: "Native Copilot Turn 2 response", ts: newerMs },
      ],
      mtimeMs: newerMs,
    });

    // Step 3: listSessions() MUST return ONE deduplicated session with updated metadata & real tokensUsed
    const cxList = await codex.listSessions();
    assert.equal(cxList.length, 1, "Codex listSessions must deduplicate Hub + native rollout into 1 session");
    assert.equal(cxList[0].id, cxT1.sessionId, "Codex canonical session id must remain Hub session id");
    assert.equal(cxList[0].updatedAtMs, newerMs);
    assert.equal(cxList[0].preview, "Native Codex Turn 2 response");
    assert.equal(cxList[0].tokensUsed, 4321);

    const clList = await claude.listSessions();
    assert.equal(clList.length, 1, "Claude listSessions must deduplicate Hub + native JSONL into 1 session");
    assert.equal(clList[0].id, clT1.sessionId, "Claude canonical session id must remain Hub session id");
    assert.equal(clList[0].updatedAtMs, newerMs);
    assert.equal(clList[0].preview, "Native Claude Turn 2 response");
    assert.equal(clList[0].tokensUsed, 2100);

    const cpList = await copilot.listSessions();
    assert.equal(cpList.length, 1, "Copilot listSessions must deduplicate Hub + native events.jsonl into 1 session");
    assert.equal(cpList[0].id, cpT1.sessionId, "Copilot canonical session id must remain Hub session id");
    assert.equal(cpList[0].updatedAtMs, newerMs);
    assert.equal(cpList[0].preview, "Native Copilot Turn 2 response");
    assert.equal(cpList[0].tokensUsed, undefined);

    // Step 4: getSessionDetail() returns all 4 messages seamlessly (via Hub ID and via native alias)
    const cxDetail = await codex.getSessionDetail(cxT1.sessionId);
    assert.equal(cxDetail.messages.length, 4);
    assert.equal(cxDetail.messages[2].text, "Turn 2 added natively in Codex CLI");
    assert.equal(cxDetail.messages[3].text, "Native Codex Turn 2 response");
    const cxAliasDetail = await codex.getSessionDetail("codex-bidir-nat-1");
    assert.equal(cxAliasDetail.session.id, cxT1.sessionId);
    assert.equal(cxAliasDetail.messages.length, 4);

    const clDetail = await claude.getSessionDetail(clT1.sessionId);
    assert.equal(clDetail.messages.length, 4);
    assert.equal(clDetail.messages[3].text, "Native Claude Turn 2 response");
    const clAliasDetail = await claude.getSessionDetail("claude-bidir-nat-1");
    assert.equal(clAliasDetail.session.id, clT1.sessionId);
    assert.equal(clAliasDetail.messages.length, 4);

    const cpDetail = await copilot.getSessionDetail(cpT1.sessionId);
    assert.equal(cpDetail.messages.length, 4);
    assert.equal(cpDetail.messages[3].text, "Native Copilot Turn 2 response");
    const cpAliasDetail = await copilot.getSessionDetail("copilot-bidir-nat-1");
    assert.equal(cpAliasDetail.session.id, cpT1.sessionId);
    assert.equal(cpAliasDetail.messages.length, 4);

    // Step 5: Hub Turn 3 resumes native CLI and preserves native Turn 2 (6 messages total, still 1 deduplicated entry)
    await codex.startTurn({ sessionId: cxT1.sessionId, cwd: workDir, prompt: "Turn 3 from Hub (Codex)" });
    await claude.startTurn({ sessionId: clT1.sessionId, cwd: workDir, prompt: "Turn 3 from Hub (Claude)" });
    await copilot.startTurn({ sessionId: cpT1.sessionId, cwd: workDir, prompt: "Turn 3 from Hub (Copilot)" });

    assert.equal((await codex.listSessions()).length, 1);
    assert.equal((await claude.listSessions()).length, 1);
    assert.equal((await copilot.listSessions()).length, 1);

    const cxAfterT3 = await codex.getSessionDetail(cxT1.sessionId);
    assert.equal(cxAfterT3.messages.length, 6, "Codex Turn 3 must retain native Turn 2 messages");
    assert.equal(cxAfterT3.messages[5].text, "Codex Hub reply: Turn 3 from Hub (Codex)");
    const cxInv = readLoggedInvocations(codexLog);
    assert.equal(cxInv[1].argv[0], "exec");
    assert.equal(cxInv[1].argv[1], "resume");
    assert.ok(cxInv[1].argv.includes("codex-bidir-nat-1"));

    const clAfterT3 = await claude.getSessionDetail(clT1.sessionId);
    assert.equal(clAfterT3.messages.length, 6, "Claude Turn 3 must retain native Turn 2 messages");
    assert.equal(clAfterT3.messages[5].text, "Claude Hub reply: Turn 3 from Hub (Claude)");
    const clInv = readLoggedInvocations(claudeLog);
    assert.ok(clInv[1].argv.includes("--resume") && clInv[1].argv.includes("claude-bidir-nat-1"));

    const cpAfterT3 = await copilot.getSessionDetail(cpT1.sessionId);
    assert.equal(cpAfterT3.messages.length, 6, "Copilot Turn 3 must retain native Turn 2 messages");
    assert.equal(cpAfterT3.messages[5].text, "Copilot Hub reply: Turn 3 from Hub (Copilot)");
    const cpInv = readLoggedInvocations(copilotLog);
    assert.ok(cpInv[1].argv.includes("--resume=copilot-bidir-nat-1"));

    // Step 6: Active running Hub session must NOT be overwritten by a newer native file
    const runningHubId = "codex_running_guard";
    const runningHubFile = path.join(dataDir, "sessions", "codex", `${runningHubId}.json`);
    fs.mkdirSync(path.dirname(runningHubFile), { recursive: true });
    fs.writeFileSync(
      runningHubFile,
      JSON.stringify({
        session: {
          id: runningHubId,
          harness: "codex",
          title: "Streaming session",
          preview: "In-flight Hub preview",
          cwd: workDir,
          model: "gpt-5-codex",
          status: "running",
          createdAtMs: newerMs,
          updatedAtMs: newerMs,
        },
        messages: [
          { id: "r1", role: "user", text: "Live prompt", status: "completed", createdAtMs: newerMs },
          { id: "r2", role: "assistant", text: "Streaming partial...", status: "running", createdAtMs: newerMs },
        ],
        cliSessionId: "codex-running-nat-1",
      }),
      "utf8"
    );
    writeCodexRolloutFile(path.join(codexHome, "sessions", "2026", "12", "13", "rollout-running-nat-1.jsonl"), {
      sessionId: "codex-running-nat-1",
      cwd: workDir,
      messages: [
        { id: "rn1", role: "user", text: "Live prompt", ts: newerMs + 1000 },
        { id: "rn2", role: "assistant", text: "Older partial on disk", ts: newerMs + 2000 },
        { id: "rn3", role: "assistant", text: "Extra disk event", ts: newerMs + 3000 },
      ],
      mtimeMs: newerMs + 3000,
    });
    const runningDetail = await codex.getSessionDetail(runningHubId);
    assert.equal(runningDetail.session.status, "running");
    assert.equal(runningDetail.messages.length, 2, "Active running Hub session must keep its in-flight transcript");
    assert.equal(runningDetail.messages[1].text, "Streaming partial...");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Server parity routes: /api/overview, /api/health-metrics, /api/media/* confinement, /api/cross-harness/snippet, scoped interactions, and /api/kb/* params", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-parity-routes-"));
  const workDir = path.join(tmpDir, "workspace");
  const outsideDir = path.join(tmpDir, "outside");
  const dataDir = path.join(tmpDir, "data");
  const memDir = path.join(tmpDir, "memory");
  const openclawHome = path.join(tmpDir, "openclaw");
  const codexHome = path.join(tmpDir, "codex");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(path.join(openclawHome, "cron"), { recursive: true });

  const pngBuf = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  const insidePng = path.join(workDir, "preview.png");
  const outsidePng = path.join(outsideDir, "secret.png");
  fs.writeFileSync(insidePng, pngBuf);
  fs.writeFileSync(outsidePng, pngBuf);

  fs.writeFileSync(
    path.join(openclawHome, "cron", "jobs.json"),
    JSON.stringify({
      jobs: [
        {
          id: "job-check",
          name: "Health Sweep",
          agentId: "main",
          enabled: true,
          schedule: "*/15 * * * *",
          lastStatus: "ok",
        },
      ],
    }),
    "utf8"
  );

  const hub = await createHubServer({
    mode: "hub",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    dataDir,
    memoryDir: memDir,
    openclawHome,
    codexHome,
    workspaces: [workDir],
  });
  const base = hub.url;

  try {
    const boot = await (await fetch(base + "/api/bootstrap")).json();
    assert.ok(boot.resources && typeof boot.resources.cpu?.cores === "number" && boot.resources.cpu.cores > 0);
    assert.ok(boot.cron && Array.isArray(boot.cron.jobs));
    assert.ok(boot.cron.jobs.some((j) => j.name === "Health Sweep"));

    const overviewRes = await fetch(base + "/api/overview");
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.equal(overview.ok, true);
    assert.ok(overview.resources && overview.health && overview.cron);
    assert.equal(overview.cron.jobs.length, 1);

    const healthRes = await fetch(base + "/api/health-metrics");
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.ok(typeof health.uptimeSeconds === "number" && health.rss > 0);

    const reg = hub.mediaStore.registerInlineImageBuffer(pngBuf, "image/png");
    assert.ok(reg && typeof reg.url === "string" && reg.url.startsWith("/api/media/blob/"));
    const blobRes = await fetch(base + reg.url);
    assert.equal(blobRes.status, 200);
    assert.equal(blobRes.headers.get("content-type"), "image/png");
    assert.equal(blobRes.headers.get("x-content-type-options"), "nosniff");
    const etag = blobRes.headers.get("etag");
    assert.ok(etag, "Blob response must include ETag");

    const blob304 = await fetch(base + reg.url, { headers: { "if-none-match": etag } });
    assert.equal(blob304.status, 304);

    const blobHead = await fetch(base + reg.url, { method: "HEAD" });
    assert.equal(blobHead.status, 200);

    const allowedFileRes = await fetch(base + "/api/media/file?path=" + encodeURIComponent(insidePng));
    assert.equal(allowedFileRes.status, 200);
    assert.equal(allowedFileRes.headers.get("content-type"), "image/png");

    const outsideFileRes = await fetch(base + "/api/media/file?path=" + encodeURIComponent(outsidePng));
    assert.equal(outsideFileRes.status, 403, "Media file outside explicit workspace must be rejected");

    const traversalRes = await fetch(base + "/api/media/file?path=" + encodeURIComponent("../outside/secret.png") + "&cwd=" + encodeURIComponent(workDir));
    assert.equal(traversalRes.status, 403, "Path traversal in /api/media/file must be rejected");

    const sendRes = await fetch(base + "/api/sessions/demo/send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        prompt: "/readonly Summarize architecture status",
        cwd: workDir,
        title: "Custom Parity Title",
      }),
    });
    assert.equal(sendRes.status, 200);
    const sent = await sendRes.json();
    assert.ok(sent.sessionId);

    await new Promise((r) => setTimeout(r, 350));

    const snippetRes = await fetch(base + "/api/cross-harness/snippet?harness=demo&sessionId=" + encodeURIComponent(sent.sessionId) + "&mode=recent&maxTurns=4");
    assert.equal(snippetRes.status, 200);
    const snippet = await snippetRes.json();
    assert.equal(snippet.ok, true);
    assert.ok(typeof snippet.snippet === "string" && snippet.snippet.includes(sent.sessionId));

    const chSessionsRes = await fetch(base + "/api/cross-harness/sessions?limit=20");
    assert.equal(chSessionsRes.status, 200);
    const chSessions = await chSessionsRes.json();
    assert.equal(chSessions.ok, true);
    assert.ok(chSessions.sessions.some((s) => s.id === sent.sessionId && s.title === "Custom Parity Title"));

    const customOverride = "Custom edited handoff prompt override for target harness.";
    const handoffRes = await fetch(base + "/api/cross-harness/handoff", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        sourceHarness: "demo",
        sourceSessionId: sent.sessionId,
        targetHarness: "demo",
        cwd: workDir,
        promptOverride: customOverride,
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffData = await handoffRes.json();
    assert.equal(handoffData.prompt, customOverride);

    const relayStartRes = await fetch(base + "/api/cross-harness/relay", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        fromHarness: "demo",
        fromSessionId: sent.sessionId,
        toHarness: "demo",
        cwd: workDir,
        prompt: "Quick relay ping",
        wait: false,
      }),
    });
    assert.equal(relayStartRes.status, 200);
    const relayStart = await relayStartRes.json();
    assert.ok(relayStart.relayId);

    const relayWaitRes = await fetch(base + "/api/cross-harness/relay/" + encodeURIComponent(relayStart.relayId) + "?wait=1&timeoutMs=5000");
    assert.equal(relayWaitRes.status, 200);
    const relayWaited = await relayWaitRes.json();
    assert.equal(relayWaited.ok, true);
    assert.equal(relayWaited.relay.status, "completed");

    hub.interactions.upsert({
      requestId: "req_scoped_1",
      harness: "demo",
      sessionId: sent.sessionId,
      kind: "approval",
      title: "Approve read-only scan",
      details: { command: "git status", cwd: workDir },
    });
    const wrongScopeRes = await fetch(base + "/api/sessions/demo/other_session/interactions/req_scoped_1/respond", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(wrongScopeRes.status, 404, "Mismatched session scope must reject interaction response");

    const rightScopeRes = await fetch(base + "/api/sessions/demo/" + encodeURIComponent(sent.sessionId) + "/interactions/req_scoped_1/respond", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ decision: "approve" }),
    });
    assert.equal(rightScopeRes.status, 200);
    const rightScope = await rightScopeRes.json();
    assert.equal(rightScope.ok, true);

    const curRes = await fetch(base + "/api/kb/current");
    assert.equal(curRes.status, 200);
    const curDoc = await curRes.json();
    assert.equal(curDoc.ok, true);
    assert.equal(curDoc.name, "CURRENT.md");
    assert.ok(typeof curDoc.content === "string");

    const kbQueryRes = await fetch(base + "/api/kb/query?stateFilter=resolved&offset=0&limit=5&includeNative=0");
    assert.equal(kbQueryRes.status, 200);
    const kbQuery = await kbQueryRes.json();
    assert.ok(Array.isArray(kbQuery.results));

    const scanDryRes = await fetch(base + "/api/kb/scan", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ hours: 24, dryRun: true }),
    });
    assert.equal(scanDryRes.status, 200);
    const scanDry = await scanDryRes.json();
    assert.equal(scanDry.ok, true);
    assert.equal(scanDry.dryRun, true);
  } finally {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Adapters & API suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
