#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

    // Interrupt endpoint responds cleanly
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
    const openInfoRes = await fetch(`${openNode.url}/api/node/info`);
    assert.equal(openInfoRes.status, 200, "Open node /api/node/info must allow direct LAN access");
    const openInfo = await openInfoRes.json();
    assert.ok(openInfo.host || openInfo.nodeId);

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

const failed = results.filter((r) => !r.ok);
console.log(`Adapters & API suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
