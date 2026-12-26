import assert from "node:assert/strict";
import { once } from "node:events";
import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const playwrightPath = process.env.HARNESS_HUB_TEST_PLAYWRIGHT;
const playwright = playwrightPath
  ? await import(pathToFileURL(path.resolve(playwrightPath)))
  : await import("playwright").catch(() => null);
const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const contentTypes = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" };

test("a running local Claude session updates without replacing other session cards", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run the Chromium regression",
  timeout: 45_000,
}, async (t) => {
  const sessions = Array.from({ length: 120 }, (_, index) => ({
    id: `fixture-${index}`,
    harness: "codex",
    title: `Codex fixture ${index}`,
    cwd: `/workspace/project-${index % 6}`,
    status: "idle",
    updatedAtMs: Date.now() - index,
  }));
  const claude = {
    ...sessions[0], harness: "claude", title: "Running local Claude", status: "running", stepCount: 1,
  };
  sessions[0] = claude;
  const longReply = Array.from({ length: 600 }, (_, index) =>
    `## Historical section ${index}\n\nReview these notes with **formatting** and \`inline code\`.`,
  ).join("\n\n") + "\n\nHistorical reply final line";
  const longReasoning = Array.from({ length: 180 }, (_, index) =>
    `## Reasoning section ${index}\n\nAn extended explanation that stays available when expanded.`,
  ).join("\n\n") + "\n\nReasoning final line";
  const messages = [
    { id: "request", role: "user", text: "Inspect the repository" },
    { id: "history", role: "assistant", text: longReply },
    { id: "current-request", role: "user", text: "Continue the investigation" },
    ...Array.from({ length: 110 }, (_, index) => ({
      id: `step-${index}`, role: "tool", title: `Tool ${index}`, text: `Tool output ${index}\n`.repeat(400),
    })),
    { id: "summary", role: "assistant", text: "Claude initial output\n\n" + "Current turn paragraph.\n\n".repeat(35) },
  ];
  const liveRun = {
    runId: "fixture-run",
    turnId: "fixture-turn",
    status: "running",
    startedAtMs: claude.updatedAtMs - 1_000,
    assistantText: "Claude streaming reply",
    reasoningText: longReasoning,
    tools: [{ title: "Live fixture tool", text: "Live tool full output" }],
  };
  const clients = new Set();
  const focusRequests = [];
  let seq = 0;
  const sendEvent = (target, data) => target.write(`data: ${JSON.stringify({ ...data, seq: ++seq })}\n\n`);
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const send = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...body }));
    };
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap") return send({ sessions, models: {}, capabilities: {}, overview: {}, pendingInteractions: [] });
    if (pathname === "/api/sessions") return send({ sessions });
    if (pathname === "/api/sessions/claude/fixture-0") return send({ session: claude, messages, liveRun });
    if (pathname === "/api/sessions/codex/fixture-1") {
      return send({ session: sessions[1], messages: [{ id: "codex-answer", role: "assistant", text: "Codex still opens" }] });
    }
    if (pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      clients.add(res);
      res.on("close", () => clients.delete(res));
      sendEvent(res, { type: "connected", clientId: "fixture", activeRuns: [], pendingInteractions: [] });
      return;
    }
    if (pathname === "/api/events/focus") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      focusRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
      return send({});
    }
    if (pathname.startsWith("/api/")) return send({});
    const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!asset.startsWith(webRoot) || !existsSync(asset)) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
    createReadStream(asset).pipe(res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const client of clients) client.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text) => { window.copiedTranscript = text; } },
    });
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await page.route("**/*", (route) => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
  await page.goto(origin);
  const rail = page.locator("#sessionList");
  const claudeCard = rail.locator('[data-harness="claude"][data-id="fixture-0"]');
  await claudeCard.click();
  await page.waitForFunction(() => document.querySelector("#messagesViewport")?.textContent.includes("Claude initial output"));
  await page.waitForFunction(() => {
    const viewport = document.querySelector("#messagesViewport");
    return viewport.scrollTop > 0 && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 8;
  });
  assert.equal(await rail.locator(".session-item").count(), 120);
  const viewport = page.locator("#messagesViewport");
  const history = viewport.locator('[data-fold-id="history"]');
  const reasoning = viewport.locator('[data-fold-id="__live_reasoning__"]');
  const liveTools = viewport.locator('[data-fold-id="__live_tools__"]');
  assert.equal(await history.getAttribute("open"), null);
  assert.equal(await reasoning.getAttribute("open"), null);
  assert.equal(await liveTools.getAttribute("open"), null);
  const initialNodeCount = await viewport.locator("*").count();
  assert.ok(initialNodeCount < 120, "Collapsed content stays out of the initial transcript DOM");
  t.diagnostic("Initial transcript element count: " + initialNodeCount);
  await viewport.locator('[data-msg-id="history"] .msg-copy-btn').click();
  assert.equal(await page.evaluate(() => window.copiedTranscript), longReply);
  await history.locator("summary").click();
  await history.getByText("Historical reply final line", { exact: true }).waitFor();
  assert.equal(await history.locator("h2").count(), 600);
  await history.locator("summary").click();
  const group = viewport.locator(".msg-step-group");
  assert.equal(await group.locator(".msg-row").count(), 0);
  await group.locator(":scope > summary").click();
  const lastTool = group.locator('[data-fold-id="step-109"]');
  await lastTool.locator("summary").click();
  await lastTool.locator(".fold-body").filter({ hasText: "Tool output 109" }).waitFor();
  assert.equal(await lastTool.locator(".fold-body").textContent(), "Tool output 109\n".repeat(400).trim());
  await group.locator(":scope > summary").click();
  const liveEvent = (type, data) => {
    for (const client of clients) {
      sendEvent(client, { type, harness: claude.harness, sessionId: claude.id, runId: liveRun.runId, turnId: liveRun.turnId, ...data });
    }
  };
  await page.evaluate(() => {
    window.historyBeforeDelta = document.querySelector('[data-msg-id="history"]');
    window.toolsBeforeDelta = document.querySelector('[data-fold-id="__live_tools__"]');
  });
  liveEvent("run.reasoning", { delta: "\n\nLater reasoning" });
  liveEvent("run.delta", { delta: " plus a live delta" });
  await viewport.getByText("Claude streaming reply plus a live delta", { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => window.historyBeforeDelta.isConnected && window.toolsBeforeDelta.isConnected),
    "A live delta leaves previously rendered history and unchanged tool nodes in place");
  await reasoning.locator("summary").click();
  await reasoning.getByText("Later reasoning", { exact: true }).waitFor();
  assert.equal(await reasoning.locator("h2").count(), 180);
  await reasoning.locator("summary").click();
  await liveTools.locator("summary").click();
  await liveTools.getByText("Live tool full output", { exact: false }).waitFor();
  await liveTools.locator("summary").click();
  const pin = claudeCard.locator(".si-pin");
  await pin.focus();
  await page.evaluate(() => {
    const rail = document.querySelector("#sessionList");
    window.railProbe = {
      unaffected: Array.from(rail.querySelectorAll('.session-item[data-harness="codex"]')),
      runningGroup: rail.querySelector('[data-group-section="sys:running"]'),
    };
  });
  for (let step = 2; step <= 5; step += 1) {
    claude.stepCount = step;
    claude.progressText = `Claude native step ${step}`;
    claude.updatedAtMs = Date.now();
    for (const client of clients) {
      sendEvent(client, { type: "session.snapshot", harness: claude.harness, sessionId: claude.id, session: claude });
    }
    await page.waitForFunction((step) => document.querySelector('.session-item[data-harness="claude"] .si-sub')?.textContent.includes(`step ${step}`), step);
  }
  assert.ok(await pin.evaluate((node) => node === document.activeElement), "Focus stays on the changing card's pin control");
  await page.locator("#messagesViewport").evaluate((node) => { node.scrollTop = 0; });
  for (const client of clients) {
    sendEvent(client, {
      type: "session.transcript", harness: "claude", sessionId: claude.id, session: claude,
      activeTurnId: liveRun.turnId,
      messages: [...messages, { id: "live", role: "assistant", text: "Claude live transcript update", createdAtMs: Date.now() }],
    });
  }
  const observedOutput = viewport.getByText("Claude live transcript update", { exact: true });
  await observedOutput.waitFor();
  assert.equal(await page.locator("#messagesViewport").evaluate((node) => node.scrollTop), 0);
  assert.deepEqual(await page.evaluate(() => ({
    retained: railProbe.unaffected.filter((node) => node.isConnected).length,
    sameRunningGroup: railProbe.runningGroup?.isConnected,
    active: document.querySelector("#sessionList .session-item.is-active")?.dataset.harness,
  })), { retained: 119, sameRunningGroup: true, active: "claude" });
  assert.ok(focusRequests.some(({ harness, sessionId }) => harness === "claude" && sessionId === claude.id));

  // A delayed native read can arrive after the event stream already delivered its tail.
  for (const client of clients) {
    sendEvent(client, {
      type: "session.transcript", harness: claude.harness, sessionId: claude.id,
      session: { ...claude, updatedAtMs: claude.updatedAtMs - 1 },
      activeTurnId: liveRun.turnId,
      messages,
    });
    sendEvent(client, { type: "run.delta", harness: claude.harness, sessionId: claude.id,
      runId: liveRun.runId, turnId: liveRun.turnId, delta: " and after stale refresh" });
  }
  await viewport.getByText("Claude streaming reply plus a live delta and after stale refresh", { exact: true }).waitFor();
  assert.equal(await observedOutput.count(), 1, "A late snapshot cannot erase output already shown in the transcript");

  // Editing an earlier message must not replace a later reply the user is reading.
  await history.locator("summary").click();
  await history.getByText("Historical reply final line", { exact: true }).waitFor();
  await history.locator("summary").focus();
  await history.locator("summary").evaluate((node) => { window.focusedHistorySummary = node; });
  liveEvent("session.transcript", {
    session: { ...claude, updatedAtMs: claude.updatedAtMs + 1 },
    activeTurnId: liveRun.turnId,
    messages: [{ ...messages[0], text: "Updated earlier prompt" }, ...messages.slice(1),
      { id: "live", role: "assistant", text: "Claude live transcript update", createdAtMs: Date.now() }],
  });
  await viewport.getByText("Updated earlier prompt", { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => window.focusedHistorySummary.isConnected &&
    window.focusedHistorySummary === document.activeElement), "Earlier updates preserve an unchanged expanded reply and its focus");
  assert.equal(await history.locator("h2").count(), 600);
  await history.locator("summary").click();

  Object.assign(claude, { status: "waiting_input", pendingInteractionCount: 1 });
  for (const client of clients) {
    sendEvent(client, { type: "session.snapshot", harness: claude.harness, sessionId: claude.id, session: claude });
  }
  await claudeCard.locator(".si-waiting").waitFor();
  const runningHeader = rail.locator('[data-toggle-group="sys:running"]');
  await runningHeader.focus();
  await page.keyboard.press("Enter");
  await claudeCard.waitFor({ state: "detached" });
  assert.equal(await runningHeader.getAttribute("aria-expanded"), "false");
  assert.ok(await runningHeader.evaluate((node) => node === document.activeElement), "Collapse keeps the group header focused");
  assert.ok(await rail.locator('[data-group-section="sys:running"]').evaluate((node) => node.classList.contains("has-active")));
  await page.keyboard.press("Enter");
  await claudeCard.locator(".si-waiting").waitFor();
  assert.equal(await runningHeader.getAttribute("aria-expanded"), "true");

  await rail.locator('.session-item[data-id="fixture-1"]').click();
  await page.waitForFunction(() => document.querySelector("#messagesViewport")?.textContent.includes("Codex still opens"));

  // Navigation flushed Claude's cached preview. Delay its fresh detail on reload
  // to reproduce a layout change or a deliberate scroll before the live handoff.
  for (const intentional of [false, true]) {
    let releaseDetail;
    const detailGate = new Promise((resolve) => { releaseDetail = resolve; });
    const routePattern = "**/api/sessions/claude/fixture-0?*";
    const delay = async (route) => {
      await detailGate;
      await route.fallback();
    };
    await page.route(routePattern, delay);
    await page.goto("about:blank");
    await page.goto(`${origin}/#/session/claude/fixture-0`);
    try {
      await page.locator("#chatPreviewStatus").waitFor();
      await page.waitForFunction(() => {
        const view = document.querySelector("#messagesViewport");
        return view.scrollHeight - view.clientHeight > 96;
      });
      await viewport.evaluate((node, intentional) => {
        if (intentional) node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
        node.scrollTop = 0;
      }, intentional);
    } finally {
      releaseDetail();
    }
    await page.locator("#chatPreviewStatus").waitFor({ state: "detached" });
    if (intentional) {
      assert.equal(await viewport.evaluate((node) => node.scrollTop), 0, "Preserve the preview position after user scroll");
    } else {
      await page.waitForFunction(() => {
        const view = document.querySelector("#messagesViewport");
        return view.scrollTop > 0 && view.scrollHeight - view.scrollTop - view.clientHeight < 8;
      }, undefined, { timeout: 3_000 });
    }
    await page.unroute(routePattern, delay);
    await rail.locator('.session-item[data-id="fixture-1"]').click();
    await viewport.getByText("Codex still opens", { exact: true }).waitFor();
  }
  assert.deepEqual(errors, []);
});
