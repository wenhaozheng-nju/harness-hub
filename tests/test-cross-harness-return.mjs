import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const playwrightPath = process.env.HARNESS_HUB_TEST_PLAYWRIGHT;
const playwright = playwrightPath
  ? await import(pathToFileURL(path.resolve(playwrightPath)))
  : await import("playwright").catch(() => null);
if (!playwright && process.env.HARNESS_HUB_REQUIRE_BROWSER === "1") {
  throw new Error("Browser acceptance requires Playwright. Set HARNESS_HUB_TEST_PLAYWRIGHT.");
}

const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const contentTypes = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".css": "text/css" };

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

test("an answered cross-harness question returns to its origin without dispatching again", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run the Chromium regression",
  timeout: 45_000,
}, async (t) => {
  const source = { harness: "codex", id: "relay-source", title: "Original Codex session", status: "idle", updatedAtMs: Date.now() };
  const unrelated = { ...source, id: "other-source", title: "Unrelated Codex session" };
  const target = { harness: "copilot", id: "relay-target", title: "Target Copilot session", status: "idle", updatedAtMs: Date.now() };
  const prompt = "Which route should we use?";
  const runId = "relay-fixture-run";
  const relayPath = "/api/cross-harness/relay";
  const extraHarnesses = ["ollama", "demo", "remote:fixture:copilot"];
  const models = { codex: [{ id: "fixture-model", name: "Fixture model" }] };
  const interaction = {
    kind: "user_input", requestId: "fixture-question", runId, harness: target.harness, sessionId: target.id,
    title: "Select a route", questions: [{ id: "route", question: "Which route should I use?", options: [
      { label: "Route A", value: "native-a" }, { label: "Route B", value: "native-b" },
    ] }],
  };
  const submittedQuestions = [];
  const submittedAnswers = [];
  const statusReads = [];
  const clients = new Set();
  let status = "idle";
  let reply = "";
  let browser;
  const pending = () => status === "waiting_input" ? [interaction] : [];
  const sessions = () => [source, unrelated, { ...target, status: status === "waiting_input" ? status : "idle" }];
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const send = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...body }));
    };
    const result = () => ({
      runId, relayId: "relay-fixture", harness: target.harness, sessionId: target.id, status, reply,
      pendingInteraction: pending()[0] || null,
    });
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap") {
      return send({
        sessions: sessions(), models, capabilities: {}, overview: {}, pendingInteractions: pending(),
        adapters: extraHarnesses.map((id) => ({ id, label: id, available: true })),
      });
    }
    if (pathname === "/api/sessions") return send({ sessions: sessions() });
    if (pathname === "/api/interactions") return send({ interactions: pending() });
    if (pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      clients.add(res);
      res.on("close", () => clients.delete(res));
      res.write(`data: ${JSON.stringify({ type: "connected", clientId: "fixture", activeRuns: [], pendingInteractions: pending() })}\n\n`);
      return;
    }
    if (pathname === relayPath && req.method === "POST") {
      submittedQuestions.push(await readJson(req));
      status = "waiting_input";
      return send(result());
    }
    if (pathname === `${relayPath}/${runId}`) {
      statusReads.push(pathname);
      return send(result());
    }
    if (pathname === `/api/sessions/${target.harness}/${target.id}/interactions/${interaction.requestId}/respond`) {
      const answer = await readJson(req);
      submittedAnswers.push(answer);
      status = "completed";
      reply = `Native adapter received ${answer.answers.route.answers[0]}`;
      return send({});
    }
    const session = sessions().find(({ harness, id }) => pathname === `/api/sessions/${harness}/${id}`);
    if (session) {
      const messages = [{ id: `${session.id}-message`, role: "assistant", text: `${session.title} transcript` }];
      if (session.id === target.id && reply) messages.push({ id: "native-reply", role: "assistant", text: reply });
      return send({ session, messages, pendingInteractions: session.id === target.id ? pending() : [], canReply: true });
    }
    if (pathname.startsWith("/api/")) return send({});
    const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!asset.startsWith(webRoot)) return res.writeHead(404).end();
    const data = await readFile(asset).catch(() => null);
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
    res.end(data);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await browser?.close();
    for (const client of clients) client.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 880 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
  const modal = page.locator("#handoffModalMount");
  await page.goto(`${origin}/#/launchpad`);
  await page.locator("#capModel + .ui-select-trigger").click();
  const picker = page.locator("#optionPickerBackdrop");
  await picker.waitFor({ state: "visible" });
  await page.keyboard.press("Control+k");
  await page.locator("#jumpPaletteMount").getByRole("option", { name: /Ask & Return/ }).click();
  assert.equal(await picker.isVisible(), false);
  for (const harness of extraHarnesses) {
    const targetOption = modal.locator(`[data-ch-target="${harness}"]`);
    await targetOption.click();
    assert.equal(await targetOption.getAttribute("aria-checked"), "true");
  }
  await modal.getByRole("button", { name: "关闭跨端面板" }).click();
  await page.goto(`${origin}/#/session/${source.harness}/${source.id}`);
  const transcript = page.locator("#messagesViewport");
  const openRelay = async () => {
    await page.locator("#btnHandoff").click();
    await modal.locator('[data-ch-tab="relay"]').click();
  };
  const openSession = async ({ harness, id, title }) => {
    await page.locator(`#sessionList .session-item[data-harness="${harness}"][data-id="${id}"]`).click();
    await transcript.getByText(`${title} transcript`, { exact: true }).waitFor();
  };
  await transcript.getByText(`${source.title} transcript`, { exact: true }).waitFor();
  await openRelay();
  await modal.locator(`[data-ch-target="${target.harness}"]`).click();
  await modal.locator("#chRelayPrompt").fill(prompt);
  await modal.locator("[data-ch-submit-relay]").click();
  await modal.getByText("对方等待确认", { exact: false }).waitFor();
  await modal.locator("[data-ch-jump-relay]").click();

  const dock = page.locator("#interactionDock");
  const option = dock.getByRole("button", { name: "Route B" });
  await option.click();
  assert.equal(await option.getAttribute("aria-pressed"), "true");
  await dock.locator('[data-iq-action="submit_user_input"]').click();
  await dock.waitFor({ state: "hidden" });
  assert.deepEqual(submittedAnswers, [{ action: "submit", answers: { route: { answers: ["native-b"] } } }]);

  await openSession(unrelated);
  await openRelay();
  assert.equal(await modal.locator(".ch-relay-result").count(), 0);
  assert.deepEqual(statusReads, []);
  await modal.getByRole("button", { name: "关闭跨端面板" }).click();

  await openSession(source);
  await openRelay();
  await modal.getByText("Native adapter received native-b", { exact: true }).waitFor();
  await modal.locator("[data-ch-insert-reply]").click();
  const inserted = await page.locator("#followupInput").inputValue();
  assert.ok(inserted.includes(prompt) && inserted.includes(reply));
  assert.deepEqual(statusReads, [`${relayPath}/${runId}`]);
  assert.deepEqual(submittedQuestions.map(({ fromHarness, fromSessionId, toHarness, prompt }) => ({
    fromHarness, fromSessionId, toHarness, prompt,
  })), [{ fromHarness: source.harness, fromSessionId: source.id, toHarness: target.harness, prompt }]);
  assert.deepEqual(errors, []);
});

test("a cross-harness question can be selected and submitted directly inside the modal", {
  skip: !playwright && "Set HARNESS_HUB_TEST_PLAYWRIGHT to run the Chromium regression",
  timeout: 45_000,
}, async (t) => {
  const source = { harness: "codex", id: "relay-src-inline", title: "Source Codex", status: "idle", updatedAtMs: Date.now() };
  const target = { harness: "antigravity", id: "relay-tgt-inline", title: "Target Antigravity", status: "idle", updatedAtMs: Date.now() };
  const runId = "relay-inline-run";
  const interaction = {
    kind: "user_input",
    requestId: "antigravity:relay-tgt-inline:traj:5",
    runId,
    harness: target.harness,
    sessionId: target.id,
    title: "Select targets",
    questions: [{
      id: "q1",
      question: "Which platforms?",
      isMultiSelect: true,
      options: [
        { id: "opt-web", label: "Web UI", value: "opt-web" },
        { id: "opt-ios", label: "iOS App", value: "opt-ios" },
      ],
    }],
  };
  let status = "idle";
  let reply = "";
  const submittedAnswers = [];
  const clients = new Set();
  let browser;
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const send = (body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...body }));
    };
    const pending = () => status === "waiting_input" ? [interaction] : [];
    const result = () => ({
      runId, relayId: "relay-inline", harness: target.harness, sessionId: target.id, status, reply,
      pendingInteraction: pending()[0] || null,
    });
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap") {
      return send({ sessions: [source, target], models: {}, capabilities: {}, overview: {}, pendingInteractions: pending() });
    }
    if (pathname === "/api/sessions") return send({ sessions: [source, target] });
    if (pathname === "/api/interactions") return send({ interactions: pending() });
    if (pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      clients.add(res);
      res.on("close", () => clients.delete(res));
      res.write(`data: ${JSON.stringify({ type: "connected", clientId: "fixture", activeRuns: [], pendingInteractions: pending() })}\n\n`);
      return;
    }
    if (pathname === "/api/cross-harness/relay" && req.method === "POST") {
      await readJson(req);
      status = "waiting_input";
      return send(result());
    }
    if (pathname === `/api/cross-harness/relay/${runId}`) {
      return send(result());
    }
    if (pathname === `/api/sessions/${target.harness}/${target.id}/interactions/${encodeURIComponent(interaction.requestId)}/respond`) {
      const answer = await readJson(req);
      submittedAnswers.push(answer);
      status = "completed";
      reply = `Inline selected ${answer.answers.q1.answers.join(",")}`;
      return send({});
    }
    if (pathname === `/api/sessions/${source.harness}/${source.id}`) {
      return send({ session: source, messages: [{ id: "m1", role: "assistant", text: "Source transcript" }], pendingInteractions: [], canReply: true });
    }
    if (pathname.startsWith("/api/")) return send({});
    const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!asset.startsWith(webRoot)) return res.writeHead(404).end();
    const data = await readFile(asset).catch(() => null);
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
    res.end(data);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await browser?.close();
    for (const client of clients) client.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 1280, height: 880 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
  await page.goto(`${origin}/#/session/${source.harness}/${source.id}`);
  await page.locator("#messagesViewport").getByText("Source transcript", { exact: true }).waitFor();
  await page.locator("#btnHandoff").click();
  const modal = page.locator("#handoffModalMount");
  await modal.locator('[data-ch-tab="relay"]').click();
  await modal.locator(`[data-ch-target="${target.harness}"]`).click();
  await modal.locator("#chRelayPrompt").fill("Pick platforms");
  await modal.locator("[data-ch-submit-relay]").click();
  const inline = modal.locator(".ch-relay-interaction");
  await inline.waitFor({ state: "visible" });
  const optWeb = inline.getByRole("button", { name: "Web UI" });
  const optIos = inline.getByRole("button", { name: "iOS App" });
  await optWeb.click();
  await optIos.click();
  assert.equal(await optWeb.getAttribute("aria-pressed"), "true");
  assert.equal(await optIos.getAttribute("aria-pressed"), "true");
  await inline.locator('[data-iq-action="submit_user_input"]').click();
  await modal.getByText("Inline selected opt-web,opt-ios", { exact: true }).waitFor();
  assert.deepEqual(submittedAnswers, [{ action: "submit", answers: { q1: { answers: ["opt-web", "opt-ios"] } } }]);
  assert.deepEqual(errors, []);
});
