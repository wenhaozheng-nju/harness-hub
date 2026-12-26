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
  const messages = [
    { id: "request", role: "user", text: "Inspect the repository" },
    {
      id: "history", role: "assistant",
      text: Array.from({ length: 65 }, (_, index) => `## Historical section ${index}\n\nReview these notes.`).join("\n\n"),
    },
    ...Array.from({ length: 110 }, (_, index) => ({
      id: `step-${index}`, role: "tool", title: `Tool ${index}`, text: `Tool output ${index}\n`.repeat(400),
    })),
    { id: "summary", role: "assistant", text: "Claude initial output" },
  ];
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
    if (pathname === "/api/sessions/claude/fixture-0") return send({ session: claude, messages });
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
      messages: [...messages, { id: "live", role: "assistant", text: "Claude live transcript update" }],
    });
  }
  await page.waitForFunction(() => document.querySelector("#messagesViewport")?.textContent.includes("Claude live transcript update"));
  assert.equal(await page.locator("#messagesViewport").evaluate((node) => node.scrollTop), 0);
  assert.deepEqual(await page.evaluate(() => ({
    retained: railProbe.unaffected.filter((node) => node.isConnected).length,
    sameRunningGroup: railProbe.runningGroup?.isConnected,
    active: document.querySelector("#sessionList .session-item.is-active")?.dataset.harness,
  })), { retained: 119, sameRunningGroup: true, active: "claude" });
  assert.ok(focusRequests.some(({ harness, sessionId }) => harness === "claude" && sessionId === claude.id));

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
  assert.deepEqual(errors, []);
});
