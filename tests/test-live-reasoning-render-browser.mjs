import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
  throw new Error("Live reasoning acceptance requires Playwright");
}

const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const contentTypes = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" };
const reasoningMarker = "Fixture reasoning start";

test("answer deltas do not reparse expanded reasoning and changed reasoning still renders", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run Chromium",
  timeout: 30_000,
}, async (t) => {
  const startedAtMs = Date.now();
  const session = { id: "history", harness: "codex", title: "Long reasoning fixture", status: "running", updatedAtMs: startedAtMs };
  const initialReasoning = reasoningMarker + "\n\n" + Array.from({ length: 240 }, (_, index) =>
    "Reasoning note " + index + " with **emphasis** and `inline code`.").join("\n\n") + "\n\nOriginal reasoning end";
  const changedReasoning = initialReasoning.replace("Original reasoning end", "Revised! reasoning end");
  assert.equal(changedReasoning.length, initialReasoning.length);
  const liveRun = {
    runId: "fixture-run", turnId: "fixture-turn", status: "running", startedAtMs,
    assistantText: "Initial live reply", reasoningText: initialReasoning,
  };
  const messages = [{ id: "prompt", role: "user", text: "Inspect the fixture", createdAtMs: startedAtMs - 20 }];
  const clients = new Set();
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const send = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...body }));
    };
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap") return send({ sessions: [session], models: {}, capabilities: {}, overview: {}, pendingInteractions: [] });
    if (pathname === "/api/sessions") return send({ sessions: [session] });
    if (pathname === "/api/sessions/codex/history") return send({ session, messages, liveRun, activeTurnId: liveRun.turnId, canReply: true });
    if (pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      clients.add(res);
      res.on("close", () => clients.delete(res));
      res.write('data: {"type":"connected","clientId":"fixture-sse","activeRuns":[],"pendingInteractions":[]}\n\n');
      return;
    }
    if (pathname.startsWith("/api/")) return send({});
    const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!asset.startsWith(webRoot)) return res.writeHead(404).end();
    try {
      const body = await fs.readFile(asset);
      res.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
      return res.end(body);
    } catch {
      return res.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  let browser;
  t.after(async () => {
    await browser?.close();
    for (const stream of clients) stream.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 880 } });
  await page.addInitScript(() => { window.reasoningRenderCount = 0; });
  const origin = "http://127.0.0.1:" + server.address().port;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname !== "/rich-render.js") return route.continue();
    const response = await route.fetch();
    const source = await response.text();
    // Count at the shared renderer boundary to detect repeated work even when no DOM node changes.
    const entry = "export function renderMarkdown(md, ctx = {}) {";
    assert.ok(source.includes(entry), "reasoning render probe must attach to the shared Markdown renderer");
    const probe = "\n  if (typeof md === 'string' && md.startsWith(" + JSON.stringify(reasoningMarker) +
      ")) globalThis.reasoningRenderCount += 1;";
    await route.fulfill({ response, body: source.replace(entry, entry + probe) });
  });
  const emit = (event) => {
    const frame = {
      harness: session.harness, sessionId: session.id, runId: liveRun.runId, turnId: liveRun.turnId,
      seq: ++seq, ts: Date.now(), ...event,
    };
    for (const client of clients) client.write("data: " + JSON.stringify(frame) + "\n\n");
  };

  await page.goto(origin);
  await page.locator('#sessionList .session-item[data-id="history"]').click();
  await page.locator("#sseStatusText").filter({ hasText: "实时在线" }).waitFor();
  const reasoning = page.locator('[data-fold-id="__live_reasoning__"]');
  await reasoning.locator(":scope > summary").click();
  await reasoning.getByText("Original reasoning end", { exact: true }).waitFor();

  for (let index = 0; index < 8; index += 1) {
    const text = "Reply delta " + index;
    emit({ type: "run.delta", text });
    await page.getByText(text, { exact: true }).waitFor();
  }
  const unchangedRenderCount = await page.evaluate(() => window.reasoningRenderCount);
  assert.equal(unchangedRenderCount, 1,
    "one parse hydrates the open fold, and answer-only updates must reuse it");

  emit({ type: "run.reasoning", text: changedReasoning });
  await reasoning.getByText("Revised! reasoning end", { exact: true }).waitFor();
  assert.equal(await reasoning.getByText("Original reasoning end", { exact: true }).count(), 0);
  const changedRenderCount = await page.evaluate(() => window.reasoningRenderCount);
  assert.equal(changedRenderCount, 2, "an actual change, including equal-length text, must trigger one fresh render");
  assert.deepEqual(errors, []);
  t.diagnostic("Markdown calls after 8 answer deltas: " + unchangedRenderCount +
    ", after equal-length reasoning edit: " + changedRenderCount);
});
