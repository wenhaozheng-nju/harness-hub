#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  escapeHtml,
  stripRawProtocolNoise,
  renderMarkdown,
  renderMessageImagesHtml,
} from "../web/rich-render.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(REPO_ROOT, "web");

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

await test("all web/*.js files pass node --check syntax validation", () => {
  assert.ok(fs.existsSync(WEB_DIR), "web/ directory must exist");
  const jsFiles = fs.readdirSync(WEB_DIR).filter((f) => f.endsWith(".js"));
  assert.ok(jsFiles.length >= 12, `Expected full Private-baseline web JS module set, found ${jsFiles.length}`);
  for (const file of jsFiles) {
    const res = spawnSync(process.execPath, ["--check", path.join(WEB_DIR, file)], { encoding: "utf8" });
    assert.equal(res.status, 0, `Syntax error in web/${file}: ${res.stderr}`);
  }
});

await test("index.html, manifest.json, and favicon.svg meet PWA, asset-link, zero-CDN, and 5-tab console contracts", () => {
  const html = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  assert.match(html, /viewport-fit=cover/i, "index.html must include viewport-fit=cover");
  assert.match(html, /apple-mobile-web-app-capable|mobile-web-app-capable/i, "index.html must include mobile PWA meta");
  assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html), "index.html must not load external CDN scripts");
  assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(html), "index.html must not load external CDN stylesheets");

  for (const match of html.matchAll(/(?:src|href)=["'](\/?[^"'#?]+\.(?:js|css|json|svg|png|ico))["']/gi)) {
    const raw = match[1].replace(/^\//, "");
    const abs = path.join(WEB_DIR, raw);
    assert.ok(fs.existsSync(abs), `Asset referenced in index.html does not exist: ${raw}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(WEB_DIR, "manifest.json"), "utf8"));
  assert.ok(manifest.name && manifest.short_name);
  assert.equal(manifest.display, "standalone");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);

  const favicon = fs.readFileSync(path.join(WEB_DIR, "favicon.svg"), "utf8");
  assert.match(favicon, /<svg\b/i);

  const viewTabs = [...html.matchAll(/class=["'][^"']*nav-tab[^"']*["'][^>]*data-view=["']([^"']+)["']/g)].map((m) => m[1]);
  assert.deepEqual(
    viewTabs,
    ["assistant", "launchpad", "runtime", "skills", "kb"],
    `Expected 5 top-level data-view tabs in order, got: ${viewTabs.join(", ")}`
  );
  for (const viewId of ["view-assistant", "view-launchpad", "view-runtime", "view-skills", "view-kb"]) {
    assert.match(html, new RegExp(`id=["']${viewId}["']`), `index.html must include #${viewId} pane`);
  }

  assert.match(html, /href=["']\/vendor\/katex\/katex\.min\.css["']/, "index.html must load local KaTeX CSS");
  assert.match(html, /href=["']\/orca-ux\.css["']/, "index.html must load /orca-ux.css");
  assert.match(html, /href=["']\/kb-console\.css["']/, "index.html must load /kb-console.css");
  assert.match(html, /id=["']mediaLightbox["']/, "index.html must include #mediaLightbox");
  assert.match(html, /id=["']btnActivityPopover["']/, "index.html must include #btnActivityPopover");
  assert.match(html, /id=["']followupQueueBar["']/, "index.html must include #followupQueueBar");
  assert.match(html, /id=["']promptJumpRail["']/, "index.html must include #promptJumpRail");
  assert.match(html, /id=["']globalInteractionBanner["']/, "index.html must include #globalInteractionBanner");
});

await test("Workbench reply bubbles, execution step folds, and zero-lag refresh hooks match Private baseline", () => {
  const appJs = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const start = appJs.indexOf("function buildAssistantBubbleHtml(");
  const end = appJs.indexOf("\nfunction renderArtifactsDrawerIfNeeded(", start);
  assert.ok(start > 0 && end > start, "Expected buildAssistantBubbleHtml in web/app.js");

  const { buildAssistantBubbleHtml } = runInNewContext(
    appJs.slice(start, end) + "\n({ buildAssistantBubbleHtml });",
    {
      stripRawProtocolNoise,
      renderMarkdown,
      renderMessageImagesHtml,
      esc: escapeHtml,
    }
  );
  const bubbleHtml = buildAssistantBubbleHtml("## Summary\n\nAll checks green.", "Codex", "14:20", {
    rowKey: "msg-1",
    harness: "codex",
  });
  assert.match(bubbleHtml, /class="msg-row assistant" data-msg-id="msg-1"/);
  assert.match(bubbleHtml, /<div class="msg-bubble">/);
  assert.match(bubbleHtml, /<div class="msg-bubble-tools"><span class="msg-role-kicker">Codex · 14:20<\/span>/);
  assert.match(bubbleHtml, /class="msg-copy-btn"[^>]*>复制全文<\/button>/);
  assert.match(bubbleHtml, /<div class="markdown-body">[\s\S]*<h2\b/i);

  assert.ok(appJs.includes("msg-fold msg-step-group"), "app.js must group consecutive steps into .msg-fold.msg-step-group");
  assert.ok(appJs.includes("fold-dot is-reasoning") && appJs.includes("fold-dot is-commentary") && appJs.includes("fold-dot is-tool"));
  assert.ok(appJs.includes('window.addEventListener("pagehide", pauseSSE)'), "app.js must pause SSE on pagehide");
  assert.ok(appJs.includes('window.addEventListener("beforeunload", pauseSSE)'), "app.js must pause SSE on beforeunload");
  assert.ok(appJs.includes('/api/events') && appJs.includes('?format=console'), "app.js must connect to console SSE format");
});

await test("local Claude workbench grouping uses the platform-independent adapter label", () => {
  const source = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  assert.match(source, /harnessLabels: \{[\s\S]*?claude: "Claude Code",/);
  assert.doesNotMatch(source, /claude: "Claude Code \(Win\)"/);
});

await test("core console modules wire cleanly without personal paths, IPs, or hardcoded proxy ports", async () => {
  for (const modName of [
    "assistant-console.js",
    "assistant-status.js",
    "kb-console.js",
    "cross-harness.js",
    "diff-drawer.js",
    "session-groups.js",
    "session-permissions.js",
    "composer-assist.js",
    "composer-enter.js",
    "composer-images.js",
    "orca-ux.js",
    "rich-render.js",
  ]) {
    const abs = path.join(WEB_DIR, modName);
    assert.ok(fs.existsSync(abs), `web/${modName} must exist`);
    const src = fs.readFileSync(abs, "utf8");
    assert.ok(!src.includes(":4141"), `web/${modName} must never reference :4141`);
    assert.ok(!/\/Users\/[A-Za-z0-9_-]+/.test(src), `web/${modName} must not contain personal /Users/ paths`);
    assert.ok(!/192\.168\.\d+\.\d+/.test(src), `web/${modName} must not contain private LAN IPs`);
  }

  const astMod = await import("../web/assistant-console.js");
  assert.equal(typeof astMod.initUnifiedAssistant, "function");
  assert.equal(typeof astMod.ensureAssistantLoaded, "function");
  assert.equal(typeof astMod.handleAssistantSseEvent, "function");

  const kbMod = await import("../web/kb-console.js");
  assert.equal(typeof kbMod.initMemoryConsole, "function");

  const appJs = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  assert.ok(appJs.includes("initUnifiedAssistant"), "app.js must wire initUnifiedAssistant");
  assert.ok(appJs.includes("initMemoryConsole"), "app.js must wire initMemoryConsole");
  assert.ok(appJs.includes("createCrossHarnessController"), "app.js must wire createCrossHarnessController");
  assert.ok(appJs.includes("createDiffDrawer"), "app.js must wire createDiffDrawer");
  assert.ok(appJs.includes("createFollowupQueueModel"), "app.js must wire createFollowupQueueModel");
  assert.ok(appJs.includes("renderFollowupQueueBar"), "app.js must wire renderFollowupQueueBar");
  assert.ok(appJs.includes("hydrateMermaidBlocks"), "app.js must wire Mermaid hydration");
});

await test("stylesheets meet iPhone/iPad/Desktop responsive, safe-area, 16px input, coarse-pointer, and theme rules", () => {
  const stylesCss = fs.readFileSync(path.join(WEB_DIR, "styles.css"), "utf8");
  const orcaCss = fs.readFileSync(path.join(WEB_DIR, "orca-ux.css"), "utf8");
  const astCss = fs.readFileSync(path.join(WEB_DIR, "assistant-console.css"), "utf8");
  const combinedCss = stylesCss + "\n" + orcaCss + "\n" + astCss;

  assert.ok(combinedCss.includes("safe-area-inset-top"), "CSS must handle env(safe-area-inset-top)");
  assert.ok(combinedCss.includes("safe-area-inset-bottom"), "CSS must handle env(safe-area-inset-bottom)");
  assert.match(combinedCss, /font-size\s*:\s*16px/i, "CSS must set 16px mobile input font-size for iOS anti-zoom");
  assert.match(combinedCss, /44px/, "CSS must enforce >=44px touch targets");
  assert.match(combinedCss, /1024px/, "CSS must include tablet/iPad breakpoint (1024px)");
  assert.match(combinedCss, /pointer\s*:\s*coarse/i, "CSS must adapt for coarse touch pointers");
  assert.match(stylesCss, /data-theme=["']?light/i, "styles.css must support dark and light themes");
  assert.match(astCss, /data-theme=["']?light/i, "assistant-console.css must support dark and light themes");
});

await test("app.js adapts soft keyboard via visualViewport across mobile and tablet viewports", () => {
  const appJs = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  assert.ok(appJs.includes("visualViewport"), "app.js must subscribe to window.visualViewport");
});

await test("incomplete Markdown labels do not block transcript rendering", () => {
  const malformed = "[".repeat(120_000) + "\n[A link](https://example.com/doc)";
  const start = performance.now();
  assert.match(renderMarkdown(malformed), /href="https:\/\/example\.com\/doc"/);
  assert.ok(performance.now() - start < 1400);
  assert.match(fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8"), /renderSessionRail\(\{ selectionOnly: true \}\)/);
});

await test("rich-render.js renders Markdown cleanly and blocks XSS payloads", async () => {
  const rich = await import("../web/rich-render.js");
  const renderMd = rich.renderMarkdown;
  assert.equal(typeof renderMd, "function", "rich-render.js must export renderMarkdown");

  const safeMd = [
    "# Heading One",
    "",
    "**Bold** and `inline()` and [Safe Link](https://example.com).",
    "",
    "```js",
    "const x = 1 < 2;",
    "```",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n");
  const safeHtml = renderMd(safeMd);
  assert.match(safeHtml, /<h1\b/i);
  assert.match(safeHtml, /<strong\b/i);
  assert.match(safeHtml, /<table\b/i);
  assert.match(safeHtml, /https:\/\/example\.com/);

  const xssPayloads = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<svg onload=alert(1)></svg>",
    "[click me](javascript:alert(1))",
    "[data link](data:text/html,<script>alert(1)</script>)",
    "<a href=\"https://example.com\" onclick=\"alert(1)\">link</a>",
  ];
  for (const payload of xssPayloads) {
    const out = renderMd(payload);
    assert.ok(!/<script\b/i.test(out), `XSS <script> survived for payload: ${payload}`);
    assert.ok(!/<[^>]*\bon(?:error|load|click|mouseover)\s*=/i.test(out), `Event handler survived inside HTML tag for payload: ${payload}`);
    assert.ok(!/href\s*=\s*["']?\s*javascript:/i.test(out), `javascript: URL survived for payload: ${payload}`);
    assert.ok(!/href\s*=\s*["']?\s*data:text\/html/i.test(out), `data:text/html URL survived for payload: ${payload}`);
  }
});

await test("session-permissions.js parses session permissions, aliases, and inline slash overrides safely", async () => {
  const {
    getSessionPermissionControl,
    parseSessionPermissionValue,
    resolveSessionPermission,
    parseInlinePermissionOverride,
    renderSessionPermissionOptions,
  } = await import("../web/session-permissions.js");

  assert.equal(getSessionPermissionControl("codex")?.field, "sandbox");
  assert.equal(getSessionPermissionControl("antigravity")?.field, "agyPermission");
  assert.equal(getSessionPermissionControl("claude")?.field, "claudeMode");
  assert.equal(getSessionPermissionControl("unknown"), undefined);

  assert.equal(parseSessionPermissionValue("codex", "read-only"), "read-only");
  assert.equal(parseSessionPermissionValue("antigravity", "agent_permission_preset_vetted"), "default");
  assert.equal(parseSessionPermissionValue("antigravity", "review"), "request_review");
  assert.equal(parseSessionPermissionValue("claude", "default"), "manual");

  assert.equal(resolveSessionPermission("copilot", { copilotPermission: "sandbox" }), "sandbox");
  assert.equal(resolveSessionPermission("claude", { permissionMode: "acceptEdits" }), "acceptEdits");

  assert.equal(parseInlinePermissionOverride("codex", "/plan /effort high /readonly inspect code"), "read-only");
  assert.equal(parseInlinePermissionOverride("copilot", "/fleet /sandbox check build"), "sandbox");
  assert.equal(parseInlinePermissionOverride("antigravity", "/swarm /review audit"), "request_review");
  assert.equal(parseInlinePermissionOverride("claude", "/effort max /plan design"), "plan");

  const optsHtml = renderSessionPermissionOptions(
    getSessionPermissionControl("codex"),
    { sandboxes: [{ id: "read-only", name: "Read Only <Safe>" }] },
    "read-only",
    escapeHtml
  );
  assert.match(optsHtml, /value="read-only" selected>Read Only &lt;Safe&gt;<\/option>/);
});

await test("orca-ux.js followup queue enforces transactional sendItem + drainingKeys lock across background sessions", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const backing = new Map();
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };

  let activeKey = "codex:active";
  const runningKeys = new Set(["codex:active"]);
  let releaseSend = null;
  let sendCalls = 0;
  let steerCalls = 0;

  const ctrl = createFollowupQueueController({
    getSessionKey: () => activeKey,
    isSessionRunning: (key) => runningKeys.has(key),
    canSteer: (key) => runningKeys.has(key),
    storage,
    onSendNext: async () => {
      sendCalls += 1;
      await new Promise((resolve) => { releaseSend = resolve; });
    },
    onSteerNow: async () => {
      steerCalls += 1;
      await new Promise((resolve) => { releaseSend = resolve; });
    },
  });

  const itemA = ctrl.enqueue("first prompt", null, "codex:active");
  const itemB = ctrl.enqueue("second prompt", null, "codex:active");
  ctrl.enqueue("background prompt", null, "codex:bg");

  const steerPromise = ctrl.steerNow(itemA.id, "codex:active");
  assert.equal(ctrl.isSending("codex:active"), true);
  assert.equal(ctrl.getCount("codex:active"), 2);
  ctrl.remove(itemB.id, "codex:active");
  ctrl.move(itemB.id, "up", "codex:active");
  ctrl.clear("codex:active");
  assert.equal(ctrl.getCount("codex:active"), 2);
  runningKeys.delete("codex:active");
  const racedDrain = await ctrl.onTurnComplete({ sessionKey: "codex:active" });
  assert.equal(racedDrain, null);
  assert.equal(sendCalls, 0);
  assert.equal(steerCalls, 1);

  releaseSend();
  await steerPromise;
  assert.equal(ctrl.isSending("codex:active"), false);
  assert.equal(ctrl.getCount("codex:active"), 1);
  assert.equal(ctrl.getQueue("codex:active")[0].id, itemB.id);
  assert.equal(sendCalls, 0);

  const bgDrainPromise = ctrl.onTurnComplete("codex:bg");
  assert.equal(ctrl.isSending("codex:bg"), true);
  assert.equal(ctrl.getCount("codex:bg"), 1);
  releaseSend();
  await bgDrainPromise;
  assert.equal(ctrl.getCount("codex:bg"), 0);
  assert.equal(sendCalls, 1);

  await assert.rejects(
    ctrl.sendItem(itemB.id, async () => { throw new Error("network down"); }, "codex:active"),
    /network down/
  );
  assert.equal(ctrl.getCount("codex:active"), 1);
  assert.equal(ctrl.isPaused("codex:active"), true);
  assert.equal(ctrl.getPauseReason("codex:active"), "network down");

  ctrl.clear("codex:active", { force: true });
  assert.equal(ctrl.getCount("codex:active"), 0);
});

await test("follow-up queue pauses on reload during delivery and replays completion after native steer", async () => {
  const { createFollowupQueueController, FOLLOWUP_QUEUE_STORAGE_KEY } = await import("../web/orca-ux.js");
  const key = "codex:session";
  const backing = new Map();
  const storage = {
    getItem: (name) => backing.get(name),
    setItem: (name, value) => backing.set(name, value),
  };
  let finishSteer;
  let running = true;
  const sent = [];
  const ctrl = createFollowupQueueController({
    storage,
    isSessionRunning: (k) => k === key && running,
    onSteerNow: async (item) => {
      const saved = JSON.parse(backing.get(FOLLOWUP_QUEUE_STORAGE_KEY))[key];
      assert.equal(saved.inFlightId, item.id, "write the in-flight marker before sending");
      assert.equal(saved.items[0].id, item.id, "retain the unconfirmed item for manual verification");
      await new Promise((resolve) => { finishSteer = resolve; });
      return { nativeSteer: true };
    },
    onSendNext: (item) => { sent.push(item.text); },
  });
  const first = ctrl.enqueue("possibly delivered", null, key);
  ctrl.enqueue("send next", null, key);
  const steering = ctrl.steerNow(first.id, key);
  running = false;

  const reloaded = createFollowupQueueController({
    storage,
    onSendNext: (item) => { sent.push(item.text); },
  });
  assert.equal(reloaded.getQueue(key)[0].id, first.id);
  assert.equal(reloaded.isPaused(key), true);
  assert.equal(await reloaded.onTurnComplete(key), null);
  assert.deepEqual(sent, []);

  assert.equal(await ctrl.onTurnComplete(key), null);
  assert.deepEqual(sent, [], "completion must wait for the steer response");
  finishSteer();
  await steering;
  assert.deepEqual(sent, ["send next"]);
  assert.equal(ctrl.getCount(key), 0);
  assert.deepEqual(JSON.parse(backing.get(FOLLOWUP_QUEUE_STORAGE_KEY)), {});
});

await test("Copilot queue advances when the acknowledged run already completed", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const key = "copilot:fixture";
  const sent = [];
  let acknowledge;
  const ctrl = createFollowupQueueController({
    storage: { getItem() {}, setItem() {} },
    isSessionRunning: () => false,
    onSendNext(item) {
      sent.push(item.text);
      if (item.text === "first") return new Promise((resolve) => { acknowledge = resolve; });
      return true;
    },
  });
  ctrl.enqueue("first", null, key);
  ctrl.enqueue("second", null, key);
  const draining = ctrl.drainNext(key);
  await ctrl.onTurnComplete({ sessionKey: key, runId: "stale" });
  assert.equal(ctrl.completedBeforeAcknowledgement(key, "accepted"), false);
  await ctrl.onTurnComplete({ sessionKey: key, runId: "accepted" });
  assert.equal(ctrl.completedBeforeAcknowledgement(key, "accepted"), true);
  assert.deepEqual(sent, ["first"]);
  acknowledge({ runId: "accepted" });
  await draining;
  assert.deepEqual(sent, ["first", "second"]);
  assert.equal(ctrl.getCount(key), 0);
});

await test("Copilot Desktop retains native completion while a queued message is steering", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const key = "copilot:fixture";
  const turn = "desktop:fixture-turn";
  const sent = [];
  let acknowledge;
  let running = true;
  const queue = createFollowupQueueController({
    storage: { getItem() {}, setItem() {} },
    isSessionRunning: (candidate) => candidate === key && running,
    onSteerNow: () => new Promise((resolve) => { acknowledge = resolve; }),
    onSendNext: (item) => { sent.push(item.text); return true; },
  });
  for (const text of ["apply now", "next turn"]) queue.enqueue({ text, waitForNative: true, afterTurnId: turn }, null, key);
  const steering = queue.steerNow(0, key);
  running = false;
  await queue.reconcileNativeTurn(key, { session: { status: "idle" }, terminalTurnId: turn, terminalTurnStatus: "completed" });
  assert.deepEqual(sent, []);
  acknowledge({ nativeSteer: true, desktopTurnId: turn });
  await steering;
  assert.deepEqual(sent, ["next turn"]);
  assert.equal(queue.getCount(key), 0);
});

await test("composer-images.js normalizes image/jpg to image/jpeg", async () => {
  const { mimeTypeFor, normalizeImageMimeType } = await import("../web/composer-images.js");
  assert.equal(normalizeImageMimeType("image/jpg"), "image/jpeg");
  assert.equal(normalizeImageMimeType("IMAGE/JPG; charset=binary"), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "image/jpg", name: "photo.jpg" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "IMAGE/JPG", name: "scan" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "application/octet-stream", name: "camera.JPG" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "image/png", name: "ui.png" }), "image/png");
});

await test("populateEffortSelect and Assistant live dispatch isolation preserve model/effort choices and Workspace route", async () => {
  const app = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const effStart = app.indexOf("function populateEffortSelect(");
  const effEnd = app.indexOf("\nconst CLAUDE_DESKTOP_MODEL_ALIASES =", effStart);
  const { populateEffortSelect } = runInNewContext(app.slice(effStart, effEnd) + "\n({ populateEffortSelect });", {
    esc: escapeHtml,
    EFFORT_LABELS: { low: "低 (Low)", high: "高 (High)", xhigh: "超高 (XHigh)", max: "最大 (Max)" },
  });
  const sel = { value: "xhigh", disabled: false, innerHTML: "" };
  populateEffortSelect(sel, ["low", "high", "xhigh"], "high");
  assert.equal(sel.disabled, false);
  assert.match(sel.innerHTML, /value="xhigh" selected/);
  populateEffortSelect(sel, [], "");
  assert.equal(sel.disabled, true);

  const {
    initUnifiedAssistant,
    ensureAssistantLoaded,
    getActiveAssistantThreadId,
    syncAssistantLiveSessions,
    handleAssistantSseEvent,
  } = await import("../web/assistant-console.js");

  const turn = (id, status, startedAtMs) => ({
    id,
    status: status === "completed" ? status : "worker_running",
    dispatches: [{ attempt: 1, harness: "codex", sessionId: "shared", runId: id, status, startedAtMs, progressText: id + " saved" }],
  });
  const thread = {
    id: "thread",
    turns: [
      turn("finished", "completed", 1),
      turn("older", "running", 2),
      turn("latest", "running", 3),
      { id: "confirm", status: "awaiting_confirm", routing: { harness: "codex", model: "sample-deep", reasoningEffort: "medium" } },
    ],
  };
  const hashes = [];
  let stateThread = thread;
  let live = { status: "waiting_input", progressText: "Live status" };
  const listeners = {};
  const noop = () => {};
  const makeNode = (initialHidden = false) => {
    const classes = new Set(initialHidden ? ["hidden"] : []);
    return {
      dataset: {},
      style: {},
      value: "",
      innerHTML: "",
      textContent: "",
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      addEventListener: noop,
      setAttribute: noop,
      replaceChildren: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  };
  const ids = [
    "view-assistant", "navAssistantBadge", "astDrawerBackdrop", "astSidebar", "astBtnMobileDrawer",
    "astBtnNewThread", "astQuotaPulse", "astThreadCount", "astThreadList", "astHeaderTitle",
    "astMasterHealth", "astMasterModelSelect", "astBtnAutoEscalate", "astBtnRefresh", "astViewport",
    "astStream", "astComposerForm", "astImagePreviews", "astImageInput", "astBtnImage",
    "astComposerInput", "astBtnSend", "astComposerHint",
  ];
  const nodes = new Map(ids.map((id) => [id, makeNode(id === "navAssistantBadge")]));
  const stream = nodes.get("astStream");
  stream.addEventListener = (type, cb) => { listeners[type] = cb; };
  let mounted = false;
  const viewPane = nodes.get("view-assistant");
  Object.defineProperty(viewPane, "innerHTML", {
    get() { return this._html || ""; },
    set(val) { this._html = val; mounted = true; },
  });

  const priorDocument = globalThis.document;
  const priorSelect = globalThis.HTMLSelectElement;
  globalThis.document = {
    head: { appendChild: noop },
    createElement: () => makeNode(),
    getElementById: (id) => {
      if (id === "view-assistant" || id === "navAssistantBadge") return nodes.get(id);
      return mounted ? nodes.get(id) || null : null;
    },
    querySelector: () => ({}),
    querySelectorAll: () => [],
    activeElement: null,
    getSelection: () => null,
    addEventListener: noop,
  };
  globalThis.HTMLSelectElement = class {};
  try {
    initUnifiedAssistant({
      api: async () => ({ ok: true, activeThread: structuredClone(stateThread) }),
      getCapabilities: () => ({
        codex: { models: [{ id: "sample-deep", efforts: ["medium", "xhigh", "max"] }, { id: "sample-plain", efforts: [] }] },
        ollama: { models: [{ id: "sample-local", default: true, efforts: [] }] },
      }),
      toast: (message) => assert.fail(message),
      getLiveSession: (harness, id) => (harness === "codex" && id === "shared" ? live : null),
      syncHashRoute: (route) => hashes.push(route),
    });
    await ensureAssistantLoaded({ force: true, probe: false });
    const article = (id) => stream.innerHTML.match(new RegExp(`<article class="ast-turn" data-turn-id="${id}">.*?</article>`, "s"))?.[0] || "";
    assert.match(article("finished"), /finished saved/);
    assert.match(article("older"), /older saved/);
    assert.match(article("latest"), /Live status/);
    assert.match(article("confirm"), /value="medium" selected/);
    assert.match(article("confirm"), /value="xhigh"/);
    assert.doesNotMatch(article("confirm"), /value="low"/);

    const effort = Object.assign(new HTMLSelectElement(), { value: "max", dataset: { overrideField: "effort" }, disabled: false });
    const model = Object.assign(new HTMLSelectElement(), { value: "sample-deep", dataset: { overrideField: "model" } });
    const fields = {
      '[data-override-field="harness"]': { value: "codex" },
      '[data-override-field="project"]': { value: "" },
      '[data-override-field="model"]': model,
      '[data-override-field="effort"]': effort,
      "[data-ast-action][data-turn-id]": { dataset: { turnId: "confirm", astAction: "confirm-dispatch" } },
    };
    const form = { querySelector: (selector) => fields[selector] };
    effort.closest = model.closest = (s) => (s === ".ast-override-form" ? form : null);
    listeners.change({ target: effort });

    live = { status: "waiting_input", progressText: "Unrelated session activity", activeRunId: "another-run" };
    syncAssistantLiveSessions();
    assert.doesNotMatch(stream.innerHTML, /Unrelated session activity/);
    assert.match(article("confirm"), /value="max" selected/);

    live = { status: "running", progressText: "Matched run", activeRunId: "older" };
    syncAssistantLiveSessions();
    assert.match(article("older"), /Matched run/);
    assert.doesNotMatch(article("latest"), /Matched run/);
    assert.match(article("confirm"), /value="max" selected/);

    model.value = "sample-plain";
    listeners.change({ target: model });
    assert.equal(effort.disabled, true);
    assert.doesNotMatch(effort.innerHTML, /value="max"/);

    const deleteEvent = (threadId) => handleAssistantSseEvent({ type: "assistant.thread.deleted", threadId });
    assert.equal(getActiveAssistantThreadId(), thread.id);
    viewPane.classList.add("hidden");
    await deleteEvent(thread.id);
    assert.equal(getActiveAssistantThreadId(), "");
    assert.deepEqual(hashes, [], "a hidden Assistant must not change the Workspace route");

    viewPane.classList.remove("hidden");
    await ensureAssistantLoaded({ force: true, probe: false });
    assert.equal(getActiveAssistantThreadId(), "", "a stale state snapshot must not reopen a deleted thread");
    assert.equal(article("finished"), "", "the deleted transcript must remain removed");
    await deleteEvent(thread.id);
    assert.deepEqual(hashes, [], "replaying a hidden deletion must not redirect the visible Assistant");

    stateThread = { id: "visible-thread", turns: [] };
    await ensureAssistantLoaded({ force: true, probe: false });
    assert.equal(getActiveAssistantThreadId(), stateThread.id);
    await deleteEvent(stateThread.id);
    assert.equal(getActiveAssistantThreadId(), "");
    assert.deepEqual(hashes, [{ view: "assistant" }]);
    await deleteEvent(stateThread.id);
    assert.deepEqual(hashes, [{ view: "assistant" }]);
  } finally {
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
    if (priorSelect === undefined) delete globalThis.HTMLSelectElement;
    else globalThis.HTMLSelectElement = priorSelect;
  }
});

await test("kb-console.js renders Anti-Recurrence 5-Gate Strip, Hotspots subtab, file path filter, proposed badge, and parent jump chips with zero PII", async () => {
  const kbSrc = fs.readFileSync(path.join(WEB_DIR, "kb-console.js"), "utf8");
  const kbCss = fs.readFileSync(path.join(WEB_DIR, "kb-console.css"), "utf8");
  for (const src of [kbSrc, kbCss]) {
    assert.ok(!src.includes(":4141"), "KB console must not hardcode legacy :4141 port");
    assert.ok(!/\/(?:Users|home)\/[A-Za-z0-9_-]+/.test(src), "KB console must not leak personal home paths");
    assert.ok(!/(?:192\.168|10\.\d+)\.\d+\.\d+/.test(src), "KB console must not leak private LAN IPs");
  }
  assert.match(kbCss, /\.kb-gates-strip\b/);
  assert.match(kbCss, /\.kb-hotspot-row\b/);
  assert.match(kbCss, /\.kb-status-badge\.proposed\b/);

  const { initMemoryConsole, ensureKbLoaded, handleMemorySseEvent } = await import("../web/kb-console.js");
  assert.equal(typeof handleMemorySseEvent, "function");

  const listeners = new Map();
  const makeEl = (id = "") => {
    const classes = new Set(id === "view-kb" ? ["is-active"] : []);
    return {
      id,
      value: id === "kbDomainFilter" || id === "kbHarnessFilter" || id === "kbStateFilter" ? "all" : "",
      innerHTML: "",
      textContent: "",
      scrollTop: 0,
      dataset: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      addEventListener: (evt, cb) => {
        if (!listeners.has(id)) listeners.set(id, {});
        listeners.get(id)[evt] = cb;
      },
    };
  };

  const trackedIds = [
    "view-kb", "kbHeaderMeta", "kbGatesStrip", "kbKpiGrid", "kbSubtabs",
    "kbCountProblems", "kbCountHotspots", "kbCountGuardrails", "kbCountDocs", "kbCountReflection",
    "kbSearchInput", "kbFileFilterInput", "kbDomainFilter", "kbStateFilter", "kbHarnessFilter",
    "kbActiveFileBanner", "kbStatePills", "kbResultSummary", "kbEntriesList",
    "kbHotspotSearch", "kbHotspotsList", "kbGuardrailsList", "kbGuardrailCurrentMd",
    "kbNativeGrid", "kbDocPills", "kbDocBody", "kbDocMoreWrap",
    "kbReflBanner", "kbLiveScanContainer", "kbLatestReportBody",
    "btnRefreshSim", "btnKbScanPreview",
  ];
  const domNodes = new Map(trackedIds.map((id) => [id, makeEl(id)]));
  const apiUrls = [];

  const priorDoc = globalThis.document;
  globalThis.document = {
    head: { appendChild: () => {} },
    createElement: () => makeEl(),
    getElementById: (id) => domNodes.get(id) || null,
    querySelector: (sel) => (sel.includes("kb-console.css") ? {} : null),
    querySelectorAll: () => [],
  };

  try {
    initMemoryConsole({
      isOpen: () => true,
      esc: escapeHtml,
      renderMarkdown,
      toast: () => {},
      api: async (url) => {
        apiUrls.push(url);
        return {
          ok: true,
          memoryDir: "~/.harness-hub/memory",
          builtAt: "2026-12-26T10:00:00Z",
          proposedCount: 1,
          stats: {
            problemCount: 2,
            resolvedCount: 1,
            actionNeededCount: 1,
            observingCount: 0,
            guardrailCount: 1,
            proposedCount: 1,
            proposedAttemptCount: 1,
            fileIndexCount: 3,
            hotspotCount: 1,
            parentLinkedCount: 1,
            leakedMissedTargets: 0,
          },
          antiRecurrenceGates: {
            preEditHookConfigured: true,
            fileIndexCount: 3,
            hotspotCount: 1,
            proposedEntryCount: 1,
            proposedAttemptCount: 1,
            parentLinkedCount: 1,
            mcpConfigured: true,
            leakedMissedTargets: 0,
          },
          hotspotFiles: [
            {
              file: "server/index.mjs",
              count: 2,
              problemCount: 1,
              guardrailCount: 1,
              unresolvedCount: 1,
              domains: ["http"],
              entryIds: ["prob-child", "guard-1"],
            },
          ],
          guardrails: [
            {
              id: "guard-1",
              entry_kind: "guardrail",
              domain: "http",
              problem: "Always forward file query param",
              canonicalFiles: ["server/index.mjs"],
              attempts: [],
            },
          ],
          entries: [
            {
              id: "prob-child",
              entry_kind: "problem",
              domain: "http",
              parentId: "prob-parent",
              problem: "Hotspot regression check",
              resolutionState: "action_needed",
              latestStatus: "unmeasured",
              latestInstallState: "proposed",
              hasProposed: true,
              unresolved: true,
              canonicalFiles: ["server/index.mjs", "web/kb-console.js"],
              attempts: [
                {
                  id: "att-1",
                  action: "add",
                  install_state: "proposed",
                  artifact: { kind: "script", ref: "server/index.mjs" },
                  files: ["server/index.mjs"],
                  observed: { status: "unmeasured", summary: "Pending live check" },
                  provenance: { harness: ["claude-code"], model: "sonnet", date: "2026-12-26" },
                },
              ],
            },
          ],
        };
      },
    });

    assert.match(domNodes.get("view-kb").innerHTML, /id="kbGatesStrip"/);
    assert.match(domNodes.get("view-kb").innerHTML, /data-kb-tab="hotspots"/);
    assert.match(domNodes.get("view-kb").innerHTML, /id="kbFileFilterInput"/);
    assert.match(domNodes.get("view-kb").innerHTML, /id="kbHotspotSearch"/);

    await ensureKbLoaded({ silent: true });
    assert.match(domNodes.get("kbHeaderMeta").innerHTML, /~\/\.harness-hub\/memory/, "Home path in header meta must be collapsed to ~");
    assert.match(domNodes.get("kbGatesStrip").innerHTML, /防复发五道机械门禁/);
    assert.match(domNodes.get("kbGatesStrip").innerHTML, /data-gate-tab="hotspots"/);
    assert.match(domNodes.get("kbGatesStrip").innerHTML, /data-gate-state="proposed"/);
    assert.match(domNodes.get("kbHotspotsList").innerHTML, /data-filter-file="server\/index\.mjs"/);
    assert.match(domNodes.get("kbStatePills").innerHTML, /data-state-filter="proposed"/);
    assert.match(domNodes.get("kbEntriesList").innerHTML, /data-jump-entry="prob-parent"/);
    assert.match(domNodes.get("kbEntriesList").innerHTML, /\[proposed\]/);
    assert.match(domNodes.get("kbEntriesList").innerHTML, /data-filter-file="web\/kb-console\.js"/);

    // Clicking a hotspot file triggers GET /api/kb?kind=problem&file=server%2Findex.mjs and renders active file banner
    listeners.get("kbHotspotsList").click({
      target: {
        closest: (sel) => (sel === "[data-filter-file]" ? { dataset: { filterFile: "server/index.mjs" } } : null),
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      apiUrls.some((u) => u.includes("file=server%2Findex.mjs")),
      `Expected /api/kb?file=server%2Findex.mjs request, got: ${apiUrls.join(", ")}`
    );
    assert.match(domNodes.get("kbActiveFileBanner").innerHTML, /data-clear-file-filter="1"/);
    assert.match(domNodes.get("kbActiveFileBanner").innerHTML, /#guard-1/);
  } finally {
    if (priorDoc === undefined) delete globalThis.document;
    else globalThis.document = priorDoc;
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Frontend & Responsive suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
