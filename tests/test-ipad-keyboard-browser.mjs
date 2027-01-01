import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";


const playwrightPath = process.env.HARNESS_HUB_TEST_PLAYWRIGHT;
const playwright = playwrightPath
  ? await import(pathToFileURL(path.resolve(playwrightPath)))
  : await import("playwright").catch(() => null);
if (!playwright && process.env.HARNESS_HUB_REQUIRE_BROWSER === "1") {
  throw new Error("iPad browser acceptance requires Playwright. Set HARNESS_HUB_TEST_PLAYWRIGHT.");
}

const WIDTH = 1180;
const HEIGHT = 820;
const STALE_KEYBOARD_TOP = 410;
const INPUT = "iPad 横屏输入检查\n第二行和光标都可见\n第三行也可以编辑";
const REPLY = "iPad keyboard fixture reply";
const SESSION_ID = "ipad-keyboard-fixture";

async function installStandaloneViewport(context) {
  await context.addInitScript(({ width, height }) => {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
    const viewport = Object.assign(new EventTarget(), {
      width, height, scale: 1, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0,
    });
    Object.defineProperty(window, "visualViewport", { value: viewport, configurable: true });
    window.setFixtureViewport = ({ nextHeight, offsetTop, pageScroll, event }) => {
      document.documentElement.style.overflowY = pageScroll ? "auto" : "hidden";
      let scrollRange = document.getElementById("fixture-scroll-range");
      if (!scrollRange) {
        scrollRange = document.createElement("div");
        scrollRange.id = "fixture-scroll-range";
        scrollRange.style.cssText = "position:absolute;top:200vh;width:1px;height:1px;pointer-events:none";
        document.documentElement.append(scrollRange);
      }
      window.scrollTo(0, pageScroll);
      Object.assign(viewport, { height: nextHeight, offsetTop, pageTop: window.scrollY + offsetTop });
      viewport.dispatchEvent(new Event(event));
    };
  }, { width: WIDTH, height: HEIGHT });
}

async function layout(page) {
  return page.evaluate(() => {
    const box = (id) => {
      const el = document.getElementById(id);
      const { top, bottom, left, width, height } = el.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return { top, bottom, left, width, height, hit: hit === el || el.contains(hit) };
    };
    const root = document.documentElement;
    const input = document.getElementById("followupInput");
    return {
      editor: box("followupInput"), send: box("btnFollowupSend"), rail: box("sessionRail"),
      followup: box("followupForm"),
      focused: document.activeElement === input,
      value: input.value,
      caret: input.selectionStart,
      visibleTextHeight: input.clientHeight,
      textScrollHeight: input.scrollHeight,
      textOverflowY: getComputedStyle(input).overflowY,
      keyboard: root.classList.contains("kbd-open"),
      fallback: root.classList.contains("kbd-standalone-fallback"),
      platform: root.dataset.platform,
      mode: root.dataset.displayMode,
      viewport: { height: visualViewport.height, top: visualViewport.offsetTop, pageTop: visualViewport.pageTop, scrollY: window.scrollY },
    };
  });
}

function assertInViewport(snapshot, top, bottom) {
  for (const part of [snapshot.editor, snapshot.send]) {
    assert.ok(part.height > 0 && part.top >= top - 1 && part.bottom <= bottom + 1 && part.hit,
      JSON.stringify({ expectedTop: top, expectedBottom: bottom, part }));
  }
}

test("iPad Home Screen landscape keeps the conversation composer usable when keyboard viewport metrics are stale", {
  skip: !playwright && "Playwright is not installed; set HARNESS_HUB_TEST_PLAYWRIGHT",
  timeout: 60_000,
}, async (t) => {
  const session = { id: SESSION_ID, harness: "codex", title: "iPad keyboard fixture", status: "idle", updatedAtMs: Date.now() };
  const messages = [
    { id: "initial-prompt", turnId: "initial", role: "user", text: "Earlier conversation" },
    { id: "initial-reply", turnId: "initial", role: "assistant", phase: "final_answer", text: "Earlier reply" },
  ];
  const received = [];
  let browser;
  const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
  const contentTypes = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" };
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const send = (body = {}) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...body }));
    };
    if (pathname === "/api/auth/status") return send({ authenticated: true, username: "fixture" });
    if (pathname === "/api/bootstrap" || pathname === "/api/sessions") {
      return send({ sessions: [session], models: {}, capabilities: {}, overview: {}, pendingInteractions: [] });
    }
    if (pathname === "/api/sessions/codex/" + SESSION_ID) return send({ session, messages, canReply: true });
    if (pathname === "/api/sessions/codex/send" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { prompt } = JSON.parse(Buffer.concat(chunks).toString());
      const turnId = "keyboard-followup";
      received.push(prompt);
      messages.push({ id: "keyboard-input", turnId, role: "user", text: prompt },
        { id: "keyboard-reply", turnId, role: "assistant", phase: "final_answer", text: REPLY });
      return send({ sessionId: SESSION_ID, turnId, status: "completed", reply: REPLY });
    }
    if (pathname.startsWith("/api/")) return send();
    const asset = path.resolve(webRoot, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!asset.startsWith(webRoot)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(asset);
      res.writeHead(200, { "Content-Type": contentTypes[path.extname(asset)] || "application/octet-stream" });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await browser?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  const context = await browser.newContext({
    viewport: { width: WIDTH, height: HEIGHT }, hasTouch: true, serviceWorkers: "block",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Safari/605.1.15",
  });
  await context.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await installStandaloneViewport(context);
  assert.equal((await context.request.post(origin + "/api/auth/login", { data: { password: "fixture" } })).status(), 200);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/?source=pwa#/session/codex/" + SESSION_ID);
  const input = page.locator("#followupInput");
  const send = page.locator("#btnFollowupSend");
  await page.locator("#messagesViewport").getByText("Earlier reply", { exact: true }).waitFor();
  const initial = await layout(page);
  assert.equal(initial.mode, "standalone");
  assert.equal(initial.platform, "ipad");
  assert.ok(initial.rail.width > 200);
  assert.ok(initial.send.bottom > STALE_KEYBOARD_TOP, "the ordinary composer is at the bottom before editing");

  await input.focus();
  assert.equal((await layout(page)).fallback, false, "programmatic or hardware focus alone does not move the composer");
  await input.blur();
  await input.tap();
  await page.locator("html.kbd-standalone-fallback").waitFor({ state: "attached", timeout: 4_000 });
  await page.keyboard.insertText(INPUT);
  const stale = await layout(page);
  assert.equal(stale.viewport.height, HEIGHT, "WebKit has not reported a shorter viewport");
  assert.equal(stale.focused, true);
  assert.equal(stale.value, INPUT);
  assert.equal(stale.caret, INPUT.length);
  assert.ok(stale.visibleTextHeight >= stale.textScrollHeight, "all three typed lines fit above the keyboard");
  assert.equal(stale.textOverflowY, "auto", "longer drafts remain scrollable inside the editor");
  assert.equal(stale.rail.width, initial.rail.width);
  assertInViewport(stale, 0, STALE_KEYBOARD_TOP);

  const measuredTop = 310;
  const measuredHeight = 290;
  await page.evaluate(({ nextHeight, offsetTop }) => window.setFixtureViewport({ nextHeight, offsetTop, pageScroll: 120, event: "scroll" }),
    { nextHeight: measuredHeight, offsetTop: measuredTop });
  await page.waitForFunction(() => document.documentElement.classList.contains("kbd-open") &&
    !document.documentElement.classList.contains("kbd-standalone-fallback"));
  const measured = await layout(page);
  assert.equal(measured.viewport.scrollY, 120);
  assert.equal(measured.viewport.pageTop, measuredTop + 120);
  assert.equal(measured.focused, true);
  assert.equal(measured.value, INPUT);
  assertInViewport(measured, measuredTop, measuredTop + measuredHeight);

  await page.evaluate((nextHeight) => window.setFixtureViewport({ nextHeight, offsetTop: 0, pageScroll: 0, event: "resize" }), HEIGHT);
  await page.waitForFunction(() => !document.documentElement.classList.contains("kbd-open") &&
    !document.documentElement.classList.contains("kbd-standalone-fallback"));
  const restored = await layout(page);
  assert.equal(restored.focused, true, "iPad can close its keyboard while the textarea remains focused");
  assert.equal(restored.rail.width, initial.rail.width);
  assert.equal(restored.value, INPUT, "closing the keyboard retains the draft");
  assert.ok(Math.abs(restored.send.bottom - initial.send.bottom) <= 2, JSON.stringify(restored));

  await input.tap();
  await page.locator("html.kbd-standalone-fallback").waitFor({ state: "attached", timeout: 4_000 });
  assertInViewport(await layout(page), 0, STALE_KEYBOARD_TOP);
  const responsePromise = page.waitForResponse((response) => response.url().endsWith("/api/sessions/codex/send") &&
    response.request().method() === "POST");
  await send.tap();
  const response = await responsePromise;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).sessionId, SESSION_ID);
  assert.deepEqual(received, [INPUT]);
  await page.reload();
  await page.locator("#messagesViewport").getByText(REPLY, { exact: true }).waitFor();
  await page.waitForFunction(() => document.getElementById("followupInput").value === "");
  const detail = await context.request.get(origin + "/api/sessions/codex/" + SESSION_ID);
  assert.equal(detail.status(), 200);
  const { messages: resultMessages } = await detail.json();
  assert.ok(resultMessages.some((row) => row.id === "keyboard-input" && row.role === "user" && row.text === INPUT));
  assert.ok(resultMessages.some((row) => row.id === "keyboard-reply" && row.role === "assistant" && row.text === REPLY));
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({
    stale: { keyboardTop: STALE_KEYBOARD_TOP, editorBottom: stale.editor.bottom, sendBottom: stale.send.bottom },
    measured: { ...measured.viewport, editorBottom: measured.editor.bottom, sendBottom: measured.send.bottom },
    restored: { editorFocused: restored.focused, railWidth: restored.rail.width },
    sent: received.length, replyReadBack: true,
  }));
});
