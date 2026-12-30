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
  throw new Error("Session reopen acceptance requires Playwright");
}
const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const contentTypes = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" };

test("a completed reply survives back to launchpad and reopening before native history catches up", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run Chromium",
  timeout: 30_000,
}, async (t) => {
  const now = Date.now();
  const session = { id: "history", harness: "codex", title: "Session fixture", status: "idle", updatedAtMs: now };
  const prompt = { id: "prompt", role: "user", text: "Inspect the fixture", createdAtMs: now - 20 };
  const reply = { id: "reply", role: "assistant", text: "Latest native final reply", phase: "final_answer",
    status: "completed", turnId: "turn-a", createdAtMs: now - 10 };
  const correction = { ...reply, id: "authoritative-reply", text: "Authoritative reply for the new turn", turnId: "turn-b", createdAtMs: now + 20 };
  let messages = [prompt];
  let terminalTurnId = "turn-a";
  const clients = new Set();
  let seq = 0;
  const detail = () => ({
    session: { ...session }, messages, canReply: true, terminalTurnId, terminalTurnStatus: "completed",
    hasMoreMessages: false, totalMessageCount: messages.length,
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
    const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!asset.startsWith(webRoot) || !fs.existsSync(asset)) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
    fs.createReadStream(asset).pipe(res);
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
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const origin = "http://127.0.0.1:" + server.address().port;
  await page.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin);
  const card = page.locator('#sessionList .session-item[data-id="history"]');
  const transcript = page.locator("#messagesViewport");
  const final = transcript.getByText(reply.text, { exact: true });
  await card.click();
  await transcript.getByText(prompt.text, { exact: true }).waitFor();
  await page.locator("#sseStatusText").filter({ hasText: "实时在线" }).waitFor();
  const emit = (event) => {
    const frame = { harness: session.harness, sessionId: session.id, ...event, seq: ++seq, ts: Date.now() };
    for (const client of clients) client.write("data: " + JSON.stringify(frame) + "\n\n");
  };
  emit({ type: "session.transcript", ...detail(), messages: [prompt, reply], totalMessageCount: 2 });
  await final.waitFor();

  const reopen = async (title) => {
    session.title = title;
    const hero = page.locator("#heroStage");
    if (!await hero.isVisible()) await page.locator("#btnBrandHome").click();
    await hero.waitFor({ state: "visible" });
    const read = page.waitForResponse((res) => res.url().includes("/api/sessions/codex/history") && res.ok());
    await card.click();
    const payload = await (await read).json();
    await page.waitForFunction((title) => document.querySelector("#chatTitle")?.textContent === title, title);
    return payload;
  };
  const mountedFinal = await final.elementHandle();
  await page.locator("#btnBrandHome").click();
  await page.locator("#heroStage").waitFor({ state: "visible" });
  const retainedLayout = await mountedFinal.evaluate((node) => {
    const stage = node.closest("#chatStage");
    return { laidOut: node.getBoundingClientRect().width > 0, hidden: getComputedStyle(node).visibility === "hidden",
      inert: stage.inert, ariaHidden: stage.getAttribute("aria-hidden") };
  });
  assert.deepEqual(retainedLayout, { laidOut: true, hidden: true, inert: true, ariaHidden: "true" });
  assert.deepEqual((await reopen("Lagging history received")).messages.map(({ id }) => id), ["prompt"]);
  assert.equal(await final.count(), 1, "the completed reply remains visible after the stale read settles");
  assert.ok(await mountedFinal.evaluate((node) => node.isConnected),
    "reopening the same saved transcript retains the existing reply DOM node");
  assert.match(await final.innerText(), /Latest native final reply/);

  messages = [prompt, reply];
  assert.equal((await reopen("Native history received")).messages.length, 2);
  assert.equal(await final.count(), 1, "native readback must not duplicate the retained reply");

  messages = [prompt, correction];
  terminalTurnId = "turn-b";
  await reopen("New terminal turn received");
  await transcript.getByText(correction.text, { exact: true }).waitFor();
  assert.equal(await final.count(), 0, "an authoritative different turn replaces the old snapshot");

  const streamedText = "Turn completed while the session was closed";
  const currentPrompt = { ...prompt, id: "prompt-c", text: "Another request", createdAtMs: now + 30 };
  messages = [...messages, currentPrompt];
  emit({ type: "session.transcript", ...detail(), session: { ...session, status: "running" }, activeTurnId: "turn-c" });
  await transcript.getByText(currentPrompt.text, { exact: true }).waitFor();
  emit({ type: "run.started", runId: "run-c", turnId: "turn-c" });
  emit({ type: "run.delta", runId: "run-c", turnId: "turn-c", text: streamedText });
  const streamed = transcript.getByText(streamedText, { exact: true });
  await streamed.waitFor();
  const runningPrompt = await transcript.getByText(currentPrompt.text, { exact: true }).elementHandle();
  await page.locator("#btnBrandHome").click();
  assert.ok(await runningPrompt.evaluate((node) => node.isConnected && node.getBoundingClientRect().width > 0),
    "a running transcript keeps its layout while the launchpad is visible");
  await card.click();
  await streamed.waitFor({ state: "visible" });
  assert.ok(await runningPrompt.evaluate((node) => node.isConnected),
    "returning to the running session preserves its existing message node");
  await page.locator("#btnBrandHome").click();
  await page.locator("#heroStage").waitFor({ state: "visible" });
  emit({ type: "run.completed", runId: "run-c", turnId: "turn-c", text: streamedText });
  terminalTurnId = "turn-c";
  assert.deepEqual((await reopen("History still waiting for the new final")).messages.map(({ id }) => id),
    ["prompt", "authoritative-reply", "prompt-c"]);
  assert.equal(await streamed.count(), 1, "the completed stream remains visible until native history catches up");

  messages = [...messages, { ...reply, id: "native-reply-c", text: streamedText, turnId: "turn-c" }];
  await reopen("Native completion received");
  assert.equal(await streamed.count(), 1, "native completion replaces the temporary row without duplicating it");
  assert.deepEqual(errors, []);
});
