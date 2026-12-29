import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { openReadOnlyDb } from "../server/lib/db-utils.mjs";
import { renderMarkdown, hydrateMermaidBlocks } from "../web/rich-render.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("rich-render fast-paths pathological unclosed HTML tags without UI freeze", () => {
  const hugeUnclosed = "<b>".repeat(2500) + "unclosed inline" + "\n<details><summary>open".repeat(400);
  const t0 = performance.now();
  const html = renderMarkdown(hugeUnclosed);
  const elapsedMs = performance.now() - t0;
  assert.ok(html.includes("unclosed inline"));
  assert.ok(elapsedMs < 150, `expected unclosed tag markdown to render quickly, took ${elapsedMs.toFixed(1)}ms`);
});

test("hydrateMermaidBlocks recovers from hung mermaid.render instead of wedging global queue", async () => {
  const makeFakeBlock = (code) => {
    const cls = { remove() {}, add() {} };
    const stage = { innerHTML: "", classList: cls, querySelector: () => null };
    return {
      isConnected: true,
      dataset: { mermaidState: "pending", mermaidCode: encodeURIComponent(code) },
      querySelector(sel) {
        if (sel === ".mermaid-stage") return stage;
        if (sel === ".mermaid-code") return { textContent: code };
        if (sel === ".mermaid-src" || sel === "[data-mermaid-zoom]") return { classList: cls };
        return null;
      },
      _stage: stage,
    };
  };

  const b1 = makeFakeBlock("graph TD; A-->B;");
  const b2 = makeFakeBlock("graph TD; C-->D;");
  const container = {
    querySelectorAll: (sel) => (sel === ".md-mermaid-block" ? [b1, b2] : []),
  };

  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevSetTimeout = globalThis.setTimeout;
  let calls = 0;
  globalThis.setTimeout = (fn, ms, ...args) => prevSetTimeout(fn, ms === 8000 ? 10 : ms, ...args);
  globalThis.window = {
    mermaid: {
      initialize() {},
      async render(_uid, code) {
        calls += 1;
        if (code.includes("A-->B")) return await new Promise(() => {});
        return { svg: "<svg>ok</svg>" };
      },
    },
  };
  globalThis.document = {
    documentElement: { getAttribute: () => "dark" },
    getElementById() { return null; },
  };
  try {
    await hydrateMermaidBlocks(container);
    assert.equal(calls, 2);
    assert.equal(b1.dataset.mermaidState, "error");
    assert.match(b1._stage.innerHTML, /超时/);
    assert.equal(b2.dataset.mermaidState, "rendered");
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("all server SQLite DatabaseSync opens are bounded via openReadOnlyDb or <=600ms write timeout", () => {
  const scratchDir = path.join(ROOT, `.scratch-freeze-db-${process.pid}-${Date.now()}`);
  fs.mkdirSync(scratchDir, { recursive: true });
  try {
    const dbPath = path.join(scratchDir, "sample.sqlite");
    const writer = new DatabaseSync(dbPath, { timeout: 600 });
    writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items (val) VALUES ('ok');");
    writer.close();

    const ro = openReadOnlyDb(dbPath);
    try {
      const busy = ro.prepare("PRAGMA busy_timeout").get();
      assert.equal(Number(busy?.timeout), 400, "openReadOnlyDb default busy_timeout must be capped at 400ms");
      const row = ro.prepare("SELECT val FROM items WHERE id = 1").get();
      assert.equal(row?.val, "ok");
    } finally {
      ro.close();
    }
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }

  const walkMjs = (dir, acc = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(full, acc);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) acc.push(full);
    }
    return acc;
  };
  const dbUtilsPath = path.join(ROOT, "server", "lib", "db-utils.mjs");
  for (const file of walkMjs(path.join(ROOT, "server"))) {
    if (file === dbUtilsPath) continue;
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROOT, file);
    for (const m of src.matchAll(/new\s+DatabaseSync\(([^)]*)\)/g)) {
      const args = m[1];
      assert.doesNotMatch(
        args,
        /readOnly:\s*true/,
        `${rel} must use openReadOnlyDb() instead of raw readOnly DatabaseSync`
      );
      const tm = args.match(/timeout:\s*(\d+)/);
      assert.ok(
        tm && Number(tm[1]) <= 600,
        `${rel} direct DatabaseSync open must specify timeout <= 600ms, got: ${args}`
      );
    }
  }

  const nginxTpl = fs.readFileSync(path.join(ROOT, "deploy", "nginx.conf.template"), "utf8");
  assert.match(nginxTpl, /server \$\{HARNESS_HUB_UPSTREAM\} max_fails=0;/);

  const appSrc = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  assert.doesNotMatch(appSrc, /await reconcileNativeQueue\(/);
  assert.match(appSrc, /let syncActiveInFlight = null;/);
  assert.match(appSrc, /function reconcileFetchedSessionDetail\(/);
  assert.match(appSrc, /function mergeWindowedTranscriptMessages\(/);

  const astSrc = fs.readFileSync(path.join(ROOT, "web", "assistant-console.js"), "utf8");
  assert.match(astSrc, /pendingLiveThreadUpdates/);
  assert.match(astSrc, /export function isAssistantComposerTypingBusy\(/);
});

test("local discovery probes coalesce concurrent cold calls and reuse SWR cache until invalidated", async () => {
  const { probeCodex, resetLocalProbeCachesForTests } = await import("../server/discovery/local.mjs");
  const scratchBinDir = path.join(ROOT, `.scratch-freeze-probe-${process.pid}-${Date.now()}`);
  fs.mkdirSync(scratchBinDir, { recursive: true });
  const counterFile = path.join(scratchBinDir, "invocations.log");
  const fakeCodexBin = path.join(scratchBinDir, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
  fs.writeFileSync(
    fakeCodexBin,
    `#!/bin/sh\necho x >> "${counterFile}"\nsleep 0.04\necho "codex-cli 0.99.0"\n`,
    { mode: 0o755 }
  );

  try {
    resetLocalProbeCachesForTests();
    const cfg = {
      codexBin: fakeCodexBin,
      codexHome: path.join(scratchBinDir, "codex-home"),
      codexAppServerUrl: "ws://127.0.0.1:9/disabled",
    };
    const [a, b, c, d] = await Promise.all([
      probeCodex(cfg),
      probeCodex(cfg),
      probeCodex(cfg),
      probeCodex(cfg),
    ]);
    assert.equal(a.available, true);
    assert.equal(a, b, "Concurrent probeCodex calls must coalesce onto the same in-flight promise result");
    assert.equal(b, c);
    assert.equal(c, d);
    const linesAfterBurst = fs.readFileSync(counterFile, "utf8").trim().split(/\n/).filter(Boolean).length;
    assert.equal(linesAfterBurst, 1, "4 concurrent cold probeCodex calls must spawn CLI only once");

    // Subsequent call within TTL hits memory cache with zero spawns
    const cached = await probeCodex(cfg);
    assert.equal(cached, a);
    const linesAfterCache = fs.readFileSync(counterFile, "utf8").trim().split(/\n/).filter(Boolean).length;
    assert.equal(linesAfterCache, 1);

    // Explicit { force: true } bypasses SWR probe cache (picks up updated config.toml immediately)
    fs.mkdirSync(cfg.codexHome, { recursive: true });
    fs.writeFileSync(path.join(cfg.codexHome, "config.toml"), 'model = "gpt-5.4-mini"\n');
    const stillCached = await probeCodex(cfg);
    assert.equal(stillCached, a, "Without force, probeCodex returns cached result");
    const forced = await probeCodex(cfg, { force: true });
    assert.ok(forced.models.includes("gpt-5.4-mini"), "{ force: true } must recompute probeCodex immediately");
  } finally {
    resetLocalProbeCachesForTests();
    fs.rmSync(scratchBinDir, { recursive: true, force: true });
  }
});

test("antigravity.discoverHub() caches within TTL when daemonDir mtime is unchanged and invalidates on mtime/force/RPC failure", async () => {
  const { discoverHub, resetAntigravityDaemonCacheForTests } = await import("../server/adapters/antigravity.mjs");
  const { connectAntigravityDesktop } = await import("../server/lib/antigravity-desktop.mjs");
  const scratchDaemon = path.join(ROOT, `.scratch-freeze-agy-${process.pid}-${Date.now()}`);
  fs.mkdirSync(scratchDaemon, { recursive: true });

  const origReaddirSync = fs.readdirSync;
  let daemonReaddirCalls = 0;
  fs.readdirSync = function patchedReaddirSync(target, ...rest) {
    if (String(target) === scratchDaemon) daemonReaddirCalls += 1;
    return origReaddirSync.call(this, target, ...rest);
  };

  try {
    resetAntigravityDaemonCacheForTests();
    const hub1Path = path.join(scratchDaemon, "ls_a1.json");
    fs.writeFileSync(
      hub1Path,
      JSON.stringify({ pid: process.pid, httpPort: 9, csrfToken: "tok-initial", lsVersion: "1.0" })
    );
    daemonReaddirCalls = 0;

    const first = discoverHub({ daemonDir: scratchDaemon });
    assert.equal(first.online, true);
    assert.equal(first.csrfToken, "tok-initial");
    assert.equal(daemonReaddirCalls, 1);

    for (let i = 0; i < 5; i++) {
      const cached = discoverHub({ daemonDir: scratchDaemon });
      assert.equal(cached.csrfToken, "tok-initial");
    }
    assert.equal(
      daemonReaddirCalls,
      1,
      "discoverHub() must reuse cached result without readdirSync when daemonDir mtime is unchanged"
    );

    // Adding a newer daemon file updates daemonDir mtime -> immediate invalidation
    const hub2Path = path.join(scratchDaemon, "ls_b2.json");
    fs.writeFileSync(
      hub2Path,
      JSON.stringify({ pid: process.pid, httpPort: 9, csrfToken: "tok-updated", lsVersion: "1.1" })
    );
    const futureSec = Math.floor(Date.now() / 1000) + 5;
    fs.utimesSync(hub2Path, futureSec, futureSec);
    fs.utimesSync(scratchDaemon, futureSec, futureSec);

    const afterDirChange = discoverHub({ daemonDir: scratchDaemon });
    assert.equal(afterDirChange.csrfToken, "tok-updated");
    assert.equal(daemonReaddirCalls, 2, "daemonDir mtime change must invalidate cache immediately");

    // Forced bypass refreshes immediately even if directory mtime is held constant
    const fixedDirStat = fs.statSync(scratchDaemon);
    fs.writeFileSync(
      hub2Path,
      JSON.stringify({ pid: process.pid, httpPort: 9, csrfToken: "tok-forced", lsVersion: "1.2" })
    );
    fs.utimesSync(hub2Path, futureSec + 5, futureSec + 5);
    fs.utimesSync(scratchDaemon, fixedDirStat.atime, fixedDirStat.mtime);

    const forced = discoverHub({ daemonDir: scratchDaemon, force: true });
    assert.equal(forced.csrfToken, "tok-forced");
    assert.equal(daemonReaddirCalls, 3, "{ force: true } must bypass cache immediately");

    // Failed LS RPC connection (port 9 ECONNREFUSED) self-heals by invalidating daemon cache
    const callRpc = await connectAntigravityDesktop(scratchDaemon);
    assert.equal(typeof callRpc, "function");
    await assert.rejects(() =>
      callRpc("/exa.language_server_pb.LanguageServerService/GetUserStatus", {}, 250)
    );
    discoverHub({ daemonDir: scratchDaemon });
    assert.ok(daemonReaddirCalls >= 4, "Failed LS RPC connection must invalidate daemon discovery cache");
  } finally {
    fs.readdirSync = origReaddirSync;
    resetAntigravityDaemonCacheForTests();
    fs.rmSync(scratchDaemon, { recursive: true, force: true });
  }
});

test("unifiedAssistant.getStateSnapshot({ probe: false }) resolves in <80ms on cold subscriptions and coalesces concurrent in-flight calls", async () => {
  const [{ createUnifiedAssistantManager }, { createHubServer }] = await Promise.all([
    import("../server/lib/unified-assistant.mjs"),
    import("../server/index.mjs"),
  ]);

  const scratchRoot = path.join(ROOT, `.scratch-freeze-ast-${process.pid}-${Date.now()}`);
  fs.mkdirSync(scratchRoot, { recursive: true });
  try {
    let ctxCalls = 0;
    const seenCtxOpts = [];
    const mgr = createUnifiedAssistantManager({
      stateFile: path.join(scratchRoot, "ast-threads-1.json"),
      getRuntimeContext: async (opts = {}) => {
        ctxCalls += 1;
        seenCtxOpts.push(opts);
        await new Promise((r) => setTimeout(r, 12));
        return {
          adapters: [{ id: "codex", name: "Codex", available: true }],
          models: { codex: [{ id: "gpt-5.4", name: "GPT-5.4" }] },
          workspaces: [],
          subscriptions: null,
        };
      },
      listSessions: async () => [],
      getSessionDetail: async () => null,
      launchSessionTurn: async () => ({}),
      prepareTurnImages: () => [],
      loadTurnImages: () => [],
      removeTurnImages: () => {},
      interruptRun: async () => ({ ok: false }),
      broadcastEvent: () => {},
    });

    const t0 = performance.now();
    const [r1, r2, r3, r4] = await Promise.all([
      mgr.getStateSnapshot({ probe: false }),
      mgr.getStateSnapshot({ probe: false }),
      mgr.getStateSnapshot({ probe: false }),
      mgr.getStateSnapshot({ probe: false }),
    ]);
    const elapsedFast = performance.now() - t0;
    assert.ok(elapsedFast < 80, `expected getStateSnapshot({ probe: false }) in <80ms, took ${elapsedFast.toFixed(1)}ms`);
    assert.equal(r1, r2, "Concurrent getStateSnapshot({ probe: false }) calls must share the same in-flight result");
    assert.equal(r2, r3);
    assert.equal(r3, r4);
    assert.equal(ctxCalls, 1, "Concurrent calls must deduplicate getRuntimeContext");
    assert.deepEqual(seenCtxOpts[0], { probe: false, fresh: false });

    await mgr.getStateSnapshot({ probe: false });
    assert.equal(ctxCalls, 2);

    // Slow cold getRuntimeContext guard still resolves in <80ms when probe=false
    let slowCalls = 0;
    const mgrSlow = createUnifiedAssistantManager({
      stateFile: path.join(scratchRoot, "ast-threads-2.json"),
      getRuntimeContext: async () => {
        slowCalls += 1;
        // Keep the mock collector alive while the production timeout is unref'ed.
        await new Promise((r) => setTimeout(r, 400));
        return { adapters: [], models: {}, workspaces: [] };
      },
      listSessions: async () => [],
      getSessionDetail: async () => null,
      launchSessionTurn: async () => ({}),
      prepareTurnImages: () => [],
      loadTurnImages: () => [],
      removeTurnImages: () => {},
      interruptRun: async () => ({ ok: false }),
      broadcastEvent: () => {},
    });
    const tSlow0 = performance.now();
    const [s1, s2, s3] = await Promise.all([
      mgrSlow.getStateSnapshot({ probe: false }),
      mgrSlow.getStateSnapshot({ probe: false }),
      mgrSlow.getStateSnapshot({ probe: false }),
    ]);
    const elapsedSlow = performance.now() - tSlow0;
    assert.ok(elapsedSlow < 80, `expected slow getRuntimeContext guard <80ms, took ${elapsedSlow.toFixed(1)}ms`);
    assert.equal(s1, s2);
    assert.equal(s2, s3);
    assert.equal(slowCalls, 1);

    // Full HTTP GET /api/assistant/state?probe=0 via createHubServer never blocks on cold getSubscriptions
    let subCalls = 0;
    let blockingSubCalls = 0;
    const dataDir = path.join(scratchRoot, "hub-data");
    fs.mkdirSync(dataDir, { recursive: true });
    const hub = await createHubServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      authRequired: false,
      mdns: false,
      discovery: {
        discoverAll: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return { localHarnesses: [], lanPeers: [], host: { hostname: "localhost" } };
        },
        start() {},
        stop() {},
      },
      adapters: {
        listAdapters: () => [{ id: "codex", name: "Codex", available: true }],
        listModels: async () => ({ codex: [{ id: "gpt-5.4", name: "GPT-5.4" }] }),
        listSessions: async () => [],
        getSessionDetail: async () => null,
        close: async () => {},
      },
      getSubscriptions: async ({ fresh = false, nonBlocking = false } = {}) => {
        subCalls += 1;
        if (nonBlocking && !fresh) return null;
        blockingSubCalls += 1;
        await new Promise((r) => {
          const t = setTimeout(r, 450);
          t.unref?.();
        });
        return { items: [] };
      },
    });
    const { port } = hub;
    try {
      await fetch(`http://127.0.0.1:${port}/api/auth/status`);

      const tHttp0 = performance.now();
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          fetch(`http://127.0.0.1:${port}/api/assistant/state?probe=0`)
        )
      );
      const bodies = await Promise.all(responses.map((r) => r.json()));
      const httpElapsed = performance.now() - tHttp0;
      assert.ok(httpElapsed < 80, `expected burst GET /api/assistant/state?probe=0 <80ms, took ${httpElapsed.toFixed(1)}ms`);
      for (const b of bodies) assert.equal(b.ok, true);
      assert.equal(blockingSubCalls, 0, "probe=0 must never block on cold subscriptions probe");
      assert.equal(subCalls, 1, "burst of 4 concurrent probe=0 requests must coalesce into 1 non-blocking check");
    } finally {
      await hub.close();
    }
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test("web/app.js 4s watchdog never polls idle activeSession every 4s while SSE is OPEN, enforces cooldowns, and defers while typing", async () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  const startIdx = appSrc.indexOf("  let syncActiveInFlight = null;");
  const endMarker = "  }, SUBSCRIPTIONS_REFRESH_INTERVAL_MS);";
  const endIdx = appSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "watchdog section markers must exist in web/app.js");
  const watchdogSnippet = appSrc.slice(startIdx, endIdx + endMarker.length);

  let nowMs = 100_000;
  let bootstrapCalls = 0;
  let detailCalls = 0;
  let assistantCalls = 0;
  let assistantRunningFlag = false;
  let chatTypingUntil = 0;
  let activeImeComposing = false;
  let astTypingBusy = false;
  const intervals = [];

  const FakeEventSource = { CONNECTING: 0, OPEN: 1, CLOSED: 2 };
  const state = {
    authenticated: true,
    es: { readyState: FakeEventSource.OPEN },
    sseReconnectTimer: null,
    sseConnectStartedAt: 95_000,
    lastSseEventAt: 99_000,
    lastDataEventAt: 80_000,
    lastBootstrapSyncAt: 0,
    activeRunStartedAtMs: 0,
    activeView: "assistant",
    activeSession: { harness: "copilot", id: "idle-sess" },
    chatDetail: { session: { harness: "copilot", id: "idle-sess", status: "idle" } },
    liveStream: new Map(),
    sessions: [
      { harness: "copilot", id: "idle-sess", status: "idle" },
      { harness: "codex", id: "unrelated-bg-running", status: "running" },
    ],
  };

  runInNewContext(watchdogSnippet, {
    Date: { now: () => nowMs },
    EventSource: FakeEventSource,
    SUBSCRIPTIONS_REFRESH_INTERVAL_MS: 120_000,
    state,
    lastActiveSessionEventAt: 80_000,
    get _chatTypingUntil() { return chatTypingUntil; },
    get _activeImeComposing() { return activeImeComposing; },
    getAssistantComposerTypingUntil: () => 0,
    isAssistantImeComposing: () => false,
    isAssistantComposerTypingBusy: () => astTypingBusy,
    document: {
      visibilityState: "visible",
      documentElement: { classList: { contains: () => false } },
      addEventListener() {},
    },
    window: {
      addEventListener() {},
    },
    $: () => null,
    fmtElapsed: () => "1s",
    connectSSE() {},
    pauseSSE() {},
    flushPreviewPersist() {},
    probeHealthAndReconnect() {},
    applyCurrentHashRoute() {},
    ensureSubscriptionsLoaded() {},
    isSessionRunning: (s) => s?.status === "running" || s?.status === "waiting_input",
    isActiveJobStatus: (st) => st === "running" || st === "waiting_input",
    hasActiveAssistantTurns: () => assistantRunningFlag,
    refreshBootstrapSilent: async () => { bootstrapCalls += 1; },
    refreshActiveSessionInPlace: async () => { detailCalls += 1; },
    ensureAssistantLoaded: async () => { assistantCalls += 1; },
    setInterval(fn, ms) {
      intervals.push({ fn, ms });
      return intervals.length;
    },
  });

  const watchdogTick = intervals.find((it) => it.ms === 4000)?.fn;
  assert.equal(typeof watchdogTick, "function", "4000ms watchdog interval must be registered");

  // Phase 1: 10 ticks (40s) with unrelated running session, idle activeSession, idle assistant, SSE OPEN
  for (let i = 0; i < 10; i++) {
    state.lastSseEventAt = nowMs - 1000;
    watchdogTick();
    await new Promise((r) => setImmediate(r));
    nowMs += 4000;
  }
  assert.equal(detailCalls, 0, "Idle activeSession must NEVER be polled every 4s while SSE is OPEN");
  assert.equal(assistantCalls, 0, "Idle assistant view must NEVER be polled every 4s while SSE is OPEN");
  assert.equal(bootstrapCalls, 2, "Bootstrap watchdog sync must enforce >=20s cooldown across 40s");

  // Phase 2: Active session & assistant turn become running, but composer is IME/typing-busy -> deferred
  state.chatDetail.session.status = "running";
  assistantRunningFlag = true;
  activeImeComposing = true;
  state.lastSseEventAt = nowMs - 1000;
  watchdogTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(detailCalls, 0, "Watchdog must defer non-essential refreshes during active IME composition");
  assert.equal(assistantCalls, 0);

  activeImeComposing = false;
  astTypingBusy = true;
  watchdogTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(detailCalls, 0, "Watchdog must defer non-essential refreshes while assistant composer is busy");

  // Phase 3: Composer idle -> fires once, then enforces >=16s cooldown on detail and assistant
  astTypingBusy = false;
  watchdogTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(detailCalls, 1);
  assert.equal(assistantCalls, 1);

  for (const delta of [4000, 4000, 4000]) {
    nowMs += delta;
    state.lastSseEventAt = nowMs - 1000;
    watchdogTick();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(detailCalls, 1, "Watchdog detail poll must respect 16s cooldown (+4s/+8s/+12s suppressed)");
  assert.equal(assistantCalls, 1, "Watchdog assistant poll must respect 16s cooldown (+4s/+8s/+12s suppressed)");

  nowMs += 4000;
  state.lastSseEventAt = nowMs - 1000;
  watchdogTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(detailCalls, 2, "Watchdog detail poll runs once >=16s cooldown elapses");
  assert.equal(assistantCalls, 2, "Watchdog assistant poll runs once >=16s cooldown elapses");

  // Phase 4: Disconnected SSE fallback (!sseOpen) still syncs idle activeSession + assistant
  state.chatDetail.session.status = "idle";
  assistantRunningFlag = false;
  state.es = { readyState: FakeEventSource.CLOSED };
  state.sseReconnectTimer = 1;
  nowMs += 6000;
  watchdogTick();
  await new Promise((r) => setImmediate(r));
  assert.equal(detailCalls, 3, "Disconnected SSE fallback must still sync activeSession");
  assert.equal(assistantCalls, 3, "Disconnected SSE fallback must still sync assistant view");
});
