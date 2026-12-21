#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

// 1. Pure-Node mDNS packet encode / decode tests
const mdns = await import("../server/discovery/mdns.mjs");

await test("mDNS encode/decode roundtrips _harness-hub._tcp.local PTR/SRV/TXT/A records", () => {
  assert.equal(typeof mdns.encodeQueryPacket, "function");
  assert.equal(typeof mdns.encodeAnnouncementPacket, "function");
  assert.equal(typeof mdns.decodeDnsPacket, "function");
  assert.equal(typeof mdns.extractPeerFromPacket, "function");

  // Query packet roundtrip
  const queryBuf = mdns.encodeQueryPacket(mdns.SERVICE_TYPE);
  const decodedQuery = mdns.decodeDnsPacket(queryBuf);
  assert.ok(decodedQuery && !decodedQuery.isResponse);
  assert.equal(decodedQuery.questions.length, 1);
  assert.equal(decodedQuery.questions[0].name.toLowerCase(), "_harness-hub._tcp.local");

  // TXT encode/decode roundtrip
  const txtBuf = mdns.encodeTxtRecords({ nodeId: "node_abc123", name: "Dev Box", proto: "1" });
  const txtMap = mdns.decodeTxtRecords(txtBuf);
  assert.equal(txtMap.nodeId, "node_abc123");
  assert.equal(txtMap.name, "Dev Box");
  assert.equal(txtMap.proto, "1");

  // Announcement packet encode -> decode -> extractPeer roundtrip (zero PIN fields)
  const annBuf = mdns.encodeAnnouncementPacket({
    nodeId: "node_peer01",
    name: "Studio Workstation",
    mode: "node",
    os: "linux",
    port: 19444,
    proto: 1,
    host: "198.51.100.25",
    harnesses: ["codex", "claude", "ollama"],
    apps: ["muse", "gemini", "cursor"],
  });
  const decodedAnn = mdns.decodeDnsPacket(annBuf);
  assert.ok(decodedAnn && decodedAnn.isResponse);
  const peer = mdns.extractPeerFromPacket(decodedAnn, { address: "198.51.100.25" });
  assert.ok(peer, "extractPeerFromPacket must reconstruct LAN peer");
  assert.equal(peer.nodeId, "node_peer01");
  assert.equal(peer.name, "Studio Workstation");
  assert.equal(peer.mode, "node");
  assert.equal(peer.port, 19444);
  assert.equal(peer.host, "198.51.100.25");
  assert.deepEqual(peer.harnesses, ["codex", "claude", "ollama"]);
  assert.deepEqual(peer.apps, ["muse", "gemini", "cursor"]);
  assert.equal(peer.goodbye, false);
  assert.equal(Object.hasOwn(peer, "pin"), false, "mDNS peer should carry no pairing PIN metadata");

  // Goodbye packet (ttl: 0)
  const byeBuf = mdns.encodeAnnouncementPacket({ nodeId: "node_peer01", host: "198.51.100.25", port: 19444 }, { ttl: 0 });
  const byePeer = mdns.extractPeerFromPacket(mdns.decodeDnsPacket(byeBuf), { address: "198.51.100.25" });
  assert.ok(byePeer && byePeer.goodbye === true, "TTL=0 mDNS packet must signal goodbye");

  // Test decode resilience on malformed/truncated buffers
  assert.doesNotThrow(() => {
    mdns.decodeDnsPacket(Buffer.alloc(0));
    mdns.decodeDnsPacket(Buffer.from([0x00, 0x01, 0xff]));
    mdns.decodeDnsPacket(Buffer.from("not-a-dns-packet"));
  });
});

// 2. Desktop & Web Apps discovery + custom app connectors
const appsMod = await import("../server/discovery/apps.mjs");

await test("apps discovery includes Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama", async () => {
  const detectApps = appsMod.discoverApps || appsMod.detectApps || appsMod.listBuiltInApps;
  assert.equal(typeof detectApps, "function", "apps.mjs must export app discovery function");
  const apps = await detectApps({});
  assert.ok(Array.isArray(apps), "Apps list must be an array");
  const ids = new Set(apps.map((a) => String(a.id || a.name || "").toLowerCase()));
  for (const expected of ["muse", "gemini", "claude", "chatgpt", "cursor", "ollama"]) {
    const found = [...ids].some((id) => id.includes(expected));
    assert.ok(found, `Expected app catalog to cover "${expected}", got: ${[...ids].join(", ")}`);
  }
  for (const app of apps) {
    assert.ok(typeof app.id === "string" && app.id.length > 0);
    assert.ok(typeof app.name === "string" && app.name.length > 0);
    assert.ok(["desktop", "web", "hybrid"].includes(app.kind), `Unexpected app.kind: ${app.kind}`);
    assert.ok(app.description && typeof app.description.en === "string" && typeof app.description.zh === "string");
  }

  // Validate URL and deep-link guards reject unsafe javascript:/data: schemes
  if (typeof appsMod.validateWebUrl === "function") {
    assert.throws(() => appsMod.validateWebUrl("javascript:alert(1)"));
    assert.throws(() => appsMod.validateWebUrl("file:///etc/passwd"));
    assert.equal(appsMod.validateWebUrl("https://example.org/app"), "https://example.org/app");
  }
  if (typeof appsMod.buildContextHandoff === "function") {
    const museApp = apps.find((a) => a.id.toLowerCase().includes("muse")) || apps[0];
    const handoff = appsMod.buildContextHandoff(museApp, {
      title: "Architecture review",
      summary: "Compare LAN discovery options",
    });
    assert.ok(handoff && typeof handoff === "object");
  }
});

// 3. Discovery service contract (zero-PIN direct LAN discovery + custom apps + optional node token)
const { createDiscoveryService } = await import("../server/discovery/index.mjs");

await test("createDiscoveryService produces DiscoverySnapshot with zero PIN fields", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-disc-"));
  const svc = createDiscoveryService({
    mode: "hub",
    host: "127.0.0.1",
    port: 18788,
    instanceName: "Test Hub",
    mdns: false,
    noMdns: true,
    dataDir: tmpDir,
    demo: true,
  });

  try {
    assert.equal(svc.getNodePairingPin, undefined, "getNodePairingPin must be removed");
    assert.equal(svc.verifyPairingPin, undefined, "verifyPairingPin must be removed");
    assert.equal(typeof svc.connectLanNode, "function", "connectLanNode must be exported");
    assert.equal(typeof svc.connectLanNode, "function");
    assert.equal(typeof svc.removeLanNode, "function");
    assert.equal(typeof svc.addManualNode, "function");
    assert.equal(typeof svc.verifyNodeAccess, "function");

    let notified = 0;
    const unsub = svc.onChange(() => { notified += 1; });

    await svc.start();
    const snap = await svc.discoverAll({ fresh: true });
    assert.ok(typeof snap.scannedAt === "string");
    assert.ok(snap.host && typeof snap.host.nodeId === "string");
    assert.equal(snap.host.mode, "hub");
    assert.ok(Array.isArray(snap.localHarnesses));
    assert.ok(Array.isArray(snap.apps));
    assert.ok(Array.isArray(snap.lanPeers));
    for (const peer of snap.lanPeers) {
      assert.equal(typeof peer.online, "boolean", "LAN peer must expose online state");
    }

    // Custom app CRUD
    const saved = await svc.saveCustomApp({
      name: "Team Docs",
      kind: "web",
      webUrl: "https://docs.example.org",
      connectorType: "launcher",
      description: { en: "Internal docs launcher", zh: "文档启动器" },
    });
    assert.ok(saved.id && saved.custom === true);
    assert.ok(svc.getCustomApps().some((a) => a.id === saved.id));

    const del = await svc.deleteCustomApp(saved.id);
    assert.equal(del.ok, true);
    assert.ok(!svc.getCustomApps().some((a) => a.id === saved.id));

    unsub();
    assert.ok(notified >= 0);
  } finally {
    await svc.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("verifyNodeAccess allows open trusted-LAN by default and enforces optional HARNESS_HUB_NODE_TOKEN", async () => {
  const tmpOpen = fs.mkdtempSync(path.join(os.tmpdir(), "hh-disc-open-"));
  const openSvc = createDiscoveryService({
    mode: "node",
    host: "127.0.0.1",
    port: 18789,
    mdns: false,
    noMdns: true,
    dataDir: tmpOpen,
  });
  try {
    assert.equal(openSvc.verifyNodeAccess({ headers: {} }), true, "Open node mode must allow requests with no token");
  } finally {
    await openSvc.stop();
    fs.rmSync(tmpOpen, { recursive: true, force: true });
  }

  const tmpTok = fs.mkdtempSync(path.join(os.tmpdir(), "hh-disc-tok-"));
  const tokSvc = createDiscoveryService({
    mode: "node",
    host: "127.0.0.1",
    port: 18790,
    mdns: false,
    noMdns: true,
    dataDir: tmpTok,
    nodeToken: "trusted-lan-secret-token-xyz",
  });
  try {
    assert.equal(tokSvc.verifyNodeAccess({ headers: {} }), false, "Token-protected node must reject missing Bearer");
    assert.equal(
      tokSvc.verifyNodeAccess({ headers: { authorization: "Bearer wrong-token" } }),
      false,
      "Token-protected node must reject wrong Bearer"
    );
    assert.equal(
      tokSvc.verifyNodeAccess({ headers: { authorization: "Bearer trusted-lan-secret-token-xyz" } }),
      true,
      "Token-protected node must accept matching Bearer"
    );
  } finally {
    await tokSvc.stop();
    fs.rmSync(tmpTok, { recursive: true, force: true });
  }
});

// 4. Direct zero-PIN LAN Node connection (both open trusted-LAN and optional token mode)
const { createHubServer } = await import("../server/index.mjs");

await test("Direct LAN node connection works with zero PIN (open LAN + optional token)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-lan-direct-"));
  const openNode = await createHubServer({
    mode: "node",
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    instanceName: "Open LAN Node",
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
    instanceName: "Token LAN Node",
    nodeToken: "lan-shared-secret-99",
    dataDir: path.join(tmpDir, "node-tok"),
    memoryDir: path.join(tmpDir, "mem-tok"),
  });
  const hubSvc = createDiscoveryService({
    mode: "hub",
    host: "127.0.0.1",
    port: 18788,
    mdns: false,
    noMdns: true,
    dataDir: path.join(tmpDir, "hub-data"),
  });

  try {
    await hubSvc.start();

    // Direct connect without any PIN or token to open LAN node
    const conn1 = await hubSvc.addManualNode({ url: openNode.url, name: "Lab Linux Box" });
    assert.equal(conn1.ok, true, `Expected direct open LAN node connect to succeed: ${conn1.error}`);
    assert.ok(conn1.node && conn1.node.nodeId);
    assert.equal(conn1.node.online, true);

    // Token-protected node fails without token, succeeds with matching token
    const connBad = await hubSvc.addManualNode({ url: tokenNode.url, name: "Strict Box" });
    assert.equal(connBad.ok, false, "Token-protected node must reject missing token");

    const conn2 = await hubSvc.addManualNode({
      url: tokenNode.url,
      name: "Strict Box",
      token: "lan-shared-secret-99",
    });
    assert.equal(conn2.ok, true, `Expected token LAN node connect to succeed: ${conn2.error}`);

    // Remove node cleanly
    const rem = await hubSvc.removeLanNode(conn1.node.nodeId);
    assert.equal(rem.ok, true);
  } finally {
    await hubSvc.stop();
    if (openNode?.close) await openNode.close();
    if (tokenNode?.close) await tokenNode.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Unreachable LAN node circuit-breaker + bootstrapFastCache prevent refresh stalls", async () => {
  const net = await import("node:net");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-lan-stall-"));
  // Create a blackhole TCP listener that accepts connections and never replies (simulating firewalled/stalled LAN peer)
  const sockets = new Set();
  const blackhole = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  await new Promise((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
  const blackholePort = blackhole.address().port;

  // Seed lan-nodes.json with an online node pointing to the blackhole port
  const hubDataDir = path.join(tmpDir, "hub-data");
  fs.mkdirSync(hubDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDataDir, "lan-nodes.json"),
    JSON.stringify({
      version: 2,
      nodes: [
        {
          nodeId: "node_stalled_peer",
          name: "Stalled Peer",
          host: "127.0.0.1",
          port: blackholePort,
          url: `http://127.0.0.1:${blackholePort}`,
          mode: "node",
          platform: "win32",
          online: true,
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
    noAuth: true,
    mdns: false,
    noMdns: true,
    dataDir: hubDataDir,
    memoryDir: path.join(tmpDir, "hub-mem"),
  });

  try {
    // First bootstrap trips the remote-node circuit breaker once (~1.8s max, not 4s+)
    const t0 = performance.now();
    const res1 = await fetch(`${hub.url}/api/bootstrap`);
    assert.equal(res1.status, 200);
    const coldMs = performance.now() - t0;
    assert.ok(coldMs < 3000, `Expected cold bootstrap with stalled LAN peer < 3000ms, got ${coldMs.toFixed(1)}ms`);

    // Subsequent page refreshes must hit bootstrapFastCache + circuit breaker (< 100ms)
    const t1 = performance.now();
    const res2 = await fetch(`${hub.url}/api/bootstrap`);
    assert.equal(res2.status, 200);
    const warmMs = performance.now() - t1;
    assert.ok(warmMs < 100, `Expected warm bootstrap refresh < 100ms, got ${warmMs.toFixed(1)}ms`);
  } finally {
    await hub.close();
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("demo registry and HTTP only expose fake sessions even when a real native fixture exists", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-demo-isolation-"));
  const dataDir = path.join(root, "data");
  const nativeDir = path.join(dataDir, "sessions", "codex");
  const codexHome = path.join(root, "codex");
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  const nativeId = "native-private";
  fs.writeFileSync(path.join(nativeDir, nativeId + ".json"), JSON.stringify({
    session: { id: nativeId, harness: "codex", title: "Native fixture", preview: "Native fixture", cwd: root, status: "idle", updatedAtMs: Date.now() },
    messages: [{ id: "native-message", role: "assistant", text: "Native fixture transcript", status: "completed" }],
  }));
  let remoteCalls = 0;
  const discovery = {
    getSnapshot: () => ({ localHarnesses: [] }),
    getConnectedNodes: () => { remoteCalls += 1; return [{ nodeId: "fixture", mode: "node", harnesses: ["codex"] }]; },
  };
  const config = { dataDir, stateDir: dataDir, codexHome, allowedRoots: [root] };
  const { createAdapterRegistry } = await import("../server/adapters/registry.mjs");
  const real = createAdapterRegistry({ config: { ...config, demo: false }, discovery });
  assert.ok((await real.listSessions({ harness: "codex" })).some((session) => session.id === nativeId));
  assert.equal((await real.getSessionDetail("codex", nativeId)).messages[0].text, "Native fixture transcript");

  remoteCalls = 0;
  const demo = createAdapterRegistry({ config: { ...config, demo: true }, discovery });
  assert.equal(demo.getAdapter("codex"), null);
  assert.deepEqual(await demo.listSessions({ harness: "codex" }), []);
  const all = await demo.listSessions({ limit: 150 });
  assert.ok(all.length > 0);
  assert.ok(all.every((session) => session.harness === "demo"));
  assert.ok(!all.some((session) => session.id === nativeId));
  assert.deepEqual(Object.keys(await demo.listModels()), ["demo"]);
  assert.equal(demo.listAdapters().find((adapter) => adapter.id === "codex").available, false);
  assert.ok(remoteCalls > 0, "demo may discover fake-only remote peers");
  assert.equal(demo.getAdapter("remote:fixture:codex"), null);
  assert.equal(demo.listAdapters().some((adapter) => adapter.id === "remote:fixture:codex"), false);
  await assert.rejects(demo.getSessionDetail("codex", nativeId), { statusCode: 404 });
  assert.equal((await demo.getSessionDetail("demo", "demo-welcome-en")).session.harness, "demo");

  const { createHubServer } = await import("../server/index.mjs");
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, noMdns: true, localOnly: true, demo: true,
    dataDir, memoryDir: path.join(root, "memory"), workspaces: [root], discovery, adapters: demo,
  });
  try {
    const listed = await (await fetch(hub.url + "/api/sessions?limit=150")).json();
    assert.ok(listed.sessions.length > 0 && listed.sessions.every((session) => session.harness === "demo"));
    assert.deepEqual((await (await fetch(hub.url + "/api/sessions?harness=codex")).json()).sessions, []);
    assert.equal((await fetch(hub.url + "/api/sessions/codex/" + nativeId)).status, 404);
    const skills = await (await fetch(hub.url + "/api/skills")).json();
    assert.deepEqual(skills.skills, []);
    const kb = await (await fetch(hub.url + "/api/kb")).json();
    assert.deepEqual(kb.nativeMemories, []);
    assert.ok(!JSON.stringify(kb).includes(nativeId));
  } finally {
    await hub.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test("demo discovery masks host and never scans native harnesses or LAN peers", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-demo-discovery-"));
  const svc = createDiscoveryService({ demo: true, dataDir: root, mdns: false });
  try {
    await svc.start();
    const snapshot = svc.getSnapshot();
    assert.equal(snapshot.host.hostname, "studio-hub");
    assert.equal(snapshot.host.instanceName, "studio-hub");
    assert.deepEqual(snapshot.lanPeers, []);
    assert.deepEqual(snapshot.localHarnesses.map((entry) => entry.id), ["demo"]);
    assert.deepEqual(snapshot.apps, []);
  } finally {
    await svc.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Discovery suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
