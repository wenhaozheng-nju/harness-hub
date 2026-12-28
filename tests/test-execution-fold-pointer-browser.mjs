import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const localModule = process.env.HARNESS_HUB_TEST_PLAYWRIGHT;
const playwright = localModule
  ? await import(pathToFileURL(path.resolve(localModule)))
  : await import("playwright").catch(() => null);
if (!playwright && process.env.HARNESS_HUB_REQUIRE_BROWSER === "1") {
  throw new Error("Execution fold acceptance requires Playwright");
}
const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const contentTypes = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" };

function serveAsset(pathname, response) {
  const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
  if (!asset.startsWith(webRoot) || !fs.existsSync(asset)) return response.writeHead(404).end();
  response.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
  fs.createReadStream(asset).pipe(response);
}

test("one pointer click opens and closes the execution fold during native transcript updates", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run Chromium",
  timeout: 30_000,
}, async (t) => {
  const now = Date.now();
  const session = { id: "history", harness: "codex", title: "Session fixture", status: "idle", updatedAtMs: now };
  const prompt = { id: "prompt", role: "user", text: "Inspect the fixture", createdAtMs: now - 20 };
  const step = (number) => ({ id: "step-" + number, role: "tool",
    title: "Tool " + number, text: "Output " + number, createdAtMs: now + number });
  const clients = new Set();
  let seq = 0;
  let messages = [prompt, step(1), step(2)];
  const detail = () => ({
    session: { ...session }, messages, canReply: true, hasMoreMessages: false, totalMessageCount: messages.length,
  });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const send = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...body }));
    };
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap") return send({ sessions: [session], models: {}, capabilities: {}, overview: {}, pendingInteractions: [] });
    if (pathname === "/api/sessions") return send({ sessions: [session] });
    if (pathname === "/api/sessions/codex/history") return send(detail());
    if (pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      clients.add(res);
      res.on("close", () => clients.delete(res));
      res.write('data: {"type":"connected","clientId":"fixture-sse","activeRuns":[],"pendingInteractions":[]}\n\n');
      return;
    }
    if (pathname.startsWith("/api/")) return send({});
    serveAsset(pathname, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  t.after(async () => {
    await browser.close();
    for (const client of clients) client.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 880 } });
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const origin = "http://127.0.0.1:" + server.address().port;
  await page.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin);
  await page.locator('#sessionList .session-item[data-id="history"]').click();
  await page.locator("#sseStatusText").filter({ hasText: "实时在线" }).waitFor();
  const group = page.locator("#messagesViewport details.msg-step-group");
  const badge = group.locator(":scope > summary .fold-badge");
  const label = group.locator(":scope > summary .fold-kind");
  await badge.getByText("2 步").waitFor({ state: "attached" });
  assert.equal(await group.getAttribute("open"), null);
  await label.evaluate((node) => { window.executionFoldLabel = node; });

  const update = async (number, nextMessages) => {
    messages = nextMessages;
    const frame = { type: "session.transcript", harness: session.harness, sessionId: session.id,
      ...detail(), seq: ++seq, ts: now + number };
    for (const client of clients) client.write("data: " + JSON.stringify(frame) + "\n\n");
    await badge.getByText(number + " 步").waitFor({ state: "attached" });
  };
  const clickAcrossUpdate = async (number, nextMessages) => {
    await label.scrollIntoViewIfNeeded();
    const box = await label.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    try {
      await update(number, nextMessages);
    } finally {
      await page.mouse.up();
    }
  };

  await clickAcrossUpdate(3, [prompt, step(1), step(2), step(3)]);
  assert.notEqual(await group.getAttribute("open"), null, "one press opens the group while an SSE update changes its badge");
  assert.equal(await label.evaluate((node) => node === window.executionFoldLabel), true);
  const body = group.locator(":scope > .msg-step-group-body");
  await body.locator(":scope > .msg-row").last().waitFor({ state: "visible" });
  assert.equal(await body.locator(":scope > .msg-row").count(), 3);
  const expandedStep = body.locator("details").first();
  await expandedStep.locator(":scope > summary").press("Enter");
  assert.notEqual(await expandedStep.getAttribute("open"), null);

  // The changed leading message sends the same execution group through the keyed suffix patch.
  await clickAcrossUpdate(4, [{ ...prompt, text: "Revised fixture prompt" }, step(1), step(2), step(3), step(4)]);
  assert.equal(await group.getAttribute("open"), null, "the next press closes the group during a keyed-suffix update");
  assert.equal(await label.evaluate((node) => node === window.executionFoldLabel), true);
  await body.locator("details[open]").first().waitFor({ state: "detached" });
  await update(5, [...messages, step(5)]);
  assert.equal(await group.getAttribute("open"), null, "new SSE steps cannot reopen a group closed by the user");

  await group.locator(":scope > summary").press("Enter");
  assert.notEqual(await group.getAttribute("open"), null, "keyboard activation still works");
  await body.locator(":scope > .msg-row").last().waitFor({ state: "visible" });
  assert.equal(await body.locator(":scope > .msg-row").count(), 5);
  assert.deepEqual(errors, []);
});

test("Codex same-turn steering keeps progress in execution folds and preserves separate replies", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run Chromium",
  timeout: 30_000,
}, async (t) => {
  const session = { id: "history", harness: "codex", title: "Steered history", status: "idle", updatedAtMs: Date.now() };
  const active = { ...session, id: "active", title: "Active steering", status: "running" };
  const interrupted = { ...session, id: "interrupted", title: "Interrupted after steering" };
  const sessions = [session, active, interrupted];
  const row = (id, role, text, turnId, phase) => ({ id, role, text, turnId, phase });
  const steered = [
    row("prompt", "user", "Initial request", "first"),
    row("step", "tool", "Tool output", "first"),
    row("progress", "assistant", "Progress before steering", "first", "commentary"),
    row("steer", "user", "Steering input", "first"),
    row("later-progress", "assistant", "Progress after steering", "first", "commentary"),
  ];
  const history = [
    ...steered,
    row("final", "assistant", "The final response", "first", "final_answer"),
    row("second-prompt", "user", "New request", "second"),
    row("fallback", "assistant", "Separate turn fallback", "second", "commentary"),
    row("legacy-prompt", "user", "Older session format"),
    row("legacy-reply", "assistant", "Legacy fallback", undefined, "commentary"),
  ];
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    const send = (body) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true, ...body }));
    };
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap") return send({ sessions, models: {}, capabilities: {}, overview: {}, pendingInteractions: [] });
    if (pathname === "/api/sessions") return send({ sessions });
    if (pathname === "/api/sessions/codex/history") return send({ session, messages: history, canReply: true });
    if (pathname === "/api/sessions/codex/active") return send({ session: active, messages: steered, canReply: true, activeTurnId: "first" });
    if (pathname === "/api/sessions/codex/interrupted") return send({ session: interrupted, messages: steered.slice(0, -1), canReply: true });
    if (pathname.startsWith("/api/")) return send({});
    serveAsset(pathname, response);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(5_000);
  const origin = "http://127.0.0.1:" + server.address().port;
  await page.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin);
  await page.locator('#sessionList .session-item[data-id="history"]').click();
  const viewport = page.locator("#messagesViewport");
  const replies = viewport.locator(":scope > .msg-row.assistant");
  await replies.getByText("The final response", { exact: true }).waitFor();
  assert.deepEqual(await replies.evaluateAll((rows) => rows.map((row) => row.dataset.msgId)), ["final", "fallback", "legacy-reply"]);
  const users = viewport.locator(":scope > .msg-row.user");
  assert.match(await users.nth(1).innerText(), /Steering input/);
  const group = viewport.locator("details.msg-step-group[data-fold-id='grp-step']");
  await group.locator(":scope > summary").click();
  const progress = group.locator("details.is-commentary[data-fold-id='progress']");
  await progress.locator(":scope > summary").click();
  await progress.getByText("Progress before steering", { exact: true }).last().waitFor({ state: "visible" });

  await page.locator('#sessionList .session-item[data-id="active"]').click();
  await viewport.locator("details.is-commentary[data-fold-id='later-progress']").waitFor();
  assert.equal(await replies.count(), 0);

  await page.locator('#sessionList .session-item[data-id="interrupted"]').click();
  await viewport.locator(".msg-row.user").getByText("Steering input", { exact: true }).waitFor();
  await viewport.locator("details.is-commentary[data-fold-id='later-progress']").waitFor({ state: "detached" });
  assert.equal(await replies.count(), 0, "A stopped turn cannot use progress from before the steer as its reply");
});
