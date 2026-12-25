import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getDisplayMode,
  isStandalonePwa,
  detectPlatformKind,
  isCoarseOrTouchDevice,
  shouldAutoFocusPickerSearch,
  syncStandaloneRootAttributes,
} from "../web/pwa-experience.js";
import {
  normalizeQuoteText,
  formatQuotedPrompt,
  computeSelectionPopoverPosition,
  mountComposerQuotes,
} from "../web/quote-reply.js";
import {
  parseLeadingUserQuotes,
  renderUserMessageContent,
} from "../web/rich-render.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function makeWin({
  width = 1280,
  height = 800,
  ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  platform = "MacIntel",
  maxTouchPoints = 0,
  standalone = false,
  matches = {},
} = {}) {
  return {
    innerWidth: width,
    innerHeight: height,
    navigator: {
      userAgent: ua,
      platform,
      maxTouchPoints,
      standalone,
      vibrate: () => true,
    },
    matchMedia: (q) => ({ matches: Boolean(matches[q]) }),
  };
}

test("pwa-experience detects display modes, platforms, and disables picker search auto-focus on touch/iPad", () => {
  const iosStandalone = makeWin({
    width: 393,
    height: 852,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: true,
    matches: { "(display-mode: standalone)": true, "(pointer: coarse)": true },
  });
  assert.equal(getDisplayMode(iosStandalone), "standalone");
  assert.equal(isStandalonePwa(iosStandalone), true);
  assert.equal(detectPlatformKind(iosStandalone), "ios");
  assert.equal(isCoarseOrTouchDevice(iosStandalone), true);
  assert.equal(shouldAutoFocusPickerSearch(iosStandalone), false);

  const ipadTouch = makeWin({
    width: 1024,
    height: 1366,
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    platform: "MacIntel",
    maxTouchPoints: 5,
    matches: { "(display-mode: standalone)": true, "(pointer: coarse)": true },
  });
  assert.equal(detectPlatformKind(ipadTouch), "ipad");
  assert.equal(shouldAutoFocusPickerSearch(ipadTouch), false);

  const desktopFine = makeWin({
    width: 1440,
    height: 900,
    maxTouchPoints: 0,
    matches: { "(pointer: fine)": true, "(hover: hover)": true },
  });
  assert.equal(detectPlatformKind(desktopFine), "macos");
  assert.equal(isCoarseOrTouchDevice(desktopFine), false);
  assert.equal(shouldAutoFocusPickerSearch(desktopFine), true);

  const fakeDoc = { documentElement: { dataset: {} } };
  const attrs = syncStandaloneRootAttributes({ doc: fakeDoc, win: iosStandalone });
  assert.equal(attrs.standalone, true);
  assert.equal(fakeDoc.documentElement.dataset.standalone, "1");
  assert.equal(fakeDoc.documentElement.dataset.platform, "ios");
  assert.equal(fakeDoc.documentElement.dataset.touch, "1");
});

test("quote-reply formats, normalizes, and positions selection popover safely for touch vs desktop", () => {
  assert.equal(normalizeQuoteText("  a\r\n\r\n\r\n\r\nb  "), "a\n\nb");
  assert.equal(normalizeQuoteText("x".repeat(20), 10), "xxxxxxxxx…");

  const formatted = formatQuotedPrompt("帮我改成方案 B", [
    { roleLabel: "助手回复", text: "第一行\n第二行" },
    { roleLabel: "", text: "补充说明" },
  ]);
  assert.equal(
    formatted,
    "> 引用（助手回复）：\n> 第一行\n> 第二行\n\n> 补充说明\n\n帮我改成方案 B"
  );

  // Touch devices place popover below selection to avoid iOS native callout collision
  const touchPos = computeSelectionPopoverPosition({
    rect: { left: 100, right: 260, top: 220, bottom: 250 },
    viewportWidth: 390,
    viewportHeight: 844,
    topbarHeight: 88,
    bottomInset: 100,
    isTouch: true,
    popoverWidth: 180,
    popoverHeight: 40,
  });
  assert.equal(touchPos.placement, "below");
  assert.ok(touchPos.top >= 256);
  assert.ok(touchPos.left >= 10 && touchPos.left + 180 <= 380);

  // Desktop prefers above selection unless near topbar
  const deskPos = computeSelectionPopoverPosition({
    rect: { left: 400, right: 620, top: 300, bottom: 325 },
    viewportWidth: 1280,
    viewportHeight: 800,
    topbarHeight: 56,
    bottomInset: 24,
    isTouch: false,
    popoverWidth: 180,
    popoverHeight: 40,
  });
  assert.equal(deskPos.placement, "above");
  assert.ok(deskPos.top <= 290);

  const nearTopPos = computeSelectionPopoverPosition({
    rect: { left: 400, right: 620, top: 68, bottom: 92 },
    viewportWidth: 1280,
    viewportHeight: 800,
    topbarHeight: 56,
    bottomInset: 24,
    isTouch: false,
    popoverWidth: 180,
    popoverHeight: 40,
  });
  assert.equal(nearTopPos.placement, "below");
});

test("rich-render parses leading user quotes into structured quote cards and preserves XSS safety", () => {
  const prompt = formatQuotedPrompt("请把这里的 **超时** 改短", [
    { roleLabel: "助手回复", text: "const x = <script>alert(1)</script>;" },
  ]);
  const parsed = parseLeadingUserQuotes(prompt);
  assert.equal(parsed.quotes.length, 1);
  assert.equal(parsed.quotes[0].roleLabel, "助手回复");
  assert.equal(parsed.quotes[0].text, "const x = <script>alert(1)</script>;");
  assert.equal(parsed.body, "请把这里的 **超时** 改短");

  const html = renderUserMessageContent(prompt, [], {});
  assert.match(html, /class="user-quote-list"/);
  assert.match(html, /class="user-quote-card"/);
  assert.match(html, /助手回复/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<strong>超时<\/strong>/);

  // Quote-only message with no trailing reply stays regular markdown
  const quoteOnly = parseLeadingUserQuotes("> 只有引用行");
  assert.equal(quoteOnly.quotes.length, 0);
  assert.equal(quoteOnly.body, "> 只有引用行");
});

test("mountComposerQuotes isolates drafts per key, deduplicates, enforces max limit, and composes prompts", () => {
  function makeNode(tag) {
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      className: "",
      hidden: false,
      disabled: false,
      textContent: "",
      title: "",
      dataset: {},
      attributes: {},
      children: [],
      listeners: {},
      focused: false,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      focus() { this.focused = true; },
      querySelector() { return null; },
    };
    return el;
  }

  const fakeDoc = {
    createElement: (tag) => makeNode(tag),
  };
  const previews = makeNode("div");
  previews.ownerDocument = fakeDoc;
  const textarea = makeNode("textarea");
  textarea.ownerDocument = fakeDoc;

  let currentKey = "codex:s1";
  const notices = [];
  const ctrl = mountComposerQuotes({
    previews,
    textarea,
    getKey: () => currentKey,
    notify: (m) => notices.push(m),
    maxQuotes: 2,
  });

  assert.equal(previews.hidden, true);
  assert.equal(ctrl.addQuote({ text: "第一段关键结论", roleLabel: "助手回复" }), true);
  assert.equal(ctrl.count(), 1);
  assert.equal(previews.hidden, false);
  assert.equal(textarea.focused, true);

  // Duplicate rejected
  assert.equal(ctrl.addQuote({ text: "第一段关键结论", roleLabel: "助手回复" }), false);
  assert.equal(ctrl.count(), 1);
  assert.ok(notices.some((m) => m.includes("已在引用列表")));

  // Second quote allowed, third hits maxQuotes=2
  assert.equal(ctrl.addQuote({ text: "第二段结论", roleLabel: "工具输出" }), true);
  assert.equal(ctrl.addQuote({ text: "第三段超限", roleLabel: "助手回复" }), false);
  assert.equal(ctrl.count(), 2);

  // Per-key isolation
  currentKey = "copilot:s2";
  ctrl.update();
  assert.equal(ctrl.count(), 0);
  assert.equal(previews.hidden, true);

  currentKey = "codex:s1";
  ctrl.update();
  assert.equal(ctrl.count(), 2);
  const snap = ctrl.snapshot();
  const composed = ctrl.composePrompt("按这两段直接修改", snap);
  assert.match(composed, /> 引用（助手回复）：/);
  assert.match(composed, /> 第一段关键结论/);
  assert.match(composed, /> 第二段结论/);
  assert.match(composed, /按这两段直接修改$/);

  ctrl.clear(snap);
  assert.equal(ctrl.count(), 0);
  assert.equal(previews.hidden, true);
});

test("PWA manifest, Service Worker, HTML, CSS, JS wiring, and server headers satisfy contract", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "web/manifest.json"), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.icons.some((i) => i.src === "/icons/icon-192.png" && i.type === "image/png"));
  assert.ok(manifest.icons.some((i) => i.src === "/icons/icon-maskable-512.png" && i.purpose === "maskable"));
  assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 3);

  for (const icon of ["apple-touch-icon.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png"]) {
    const p = path.join(ROOT, "web/icons", icon);
    assert.equal(fs.existsSync(p), true, `missing ${icon}`);
    assert.ok(fs.statSync(p).size > 1000, `icon too small: ${icon}`);
  }

  const sw = fs.readFileSync(path.join(ROOT, "web/sw.js"), "utf8");
  assert.match(sw, /__HH_ASSET_VERSION__/);
  assert.match(sw, /url\.pathname\.startsWith\("\/api\/"\)/);

  const html = fs.readFileSync(path.join(ROOT, "web/index.html"), "utf8");
  assert.match(html, /id="followupQuotePreviews"/);
  assert.match(html, /id="quoteSelectionPopover"/);
  assert.match(html, /apple-touch-icon/);
  assert.match(html, /manifest\.json/);

  const css = fs.readFileSync(path.join(ROOT, "web/styles.css"), "utf8");
  assert.match(css, /--safe-top:\s*env\(safe-area-inset-top/);
  assert.match(css, /z-index:\s*52/);
  assert.match(css, /-webkit-app-region:\s*no-drag/);
  assert.match(css, /\.quote-selection-popover/);
  assert.match(css, /\.composer-quote-card/);
  assert.match(css, /\.user-quote-card/);

  const appJs = fs.readFileSync(path.join(ROOT, "web/app.js"), "utf8");
  assert.match(appJs, /shouldAutoFocusPickerSearch/);
  assert.match(appJs, /pickerOpenedAtWidth/);
  assert.match(appJs, /select\.ast-control-select/);
  assert.match(appJs, /mountSelectionQuotePopover/);
  assert.match(appJs, /registerPwaServiceWorker/);
  assert.match(appJs, /__hhEnhanceSelects/);

  const astJs = fs.readFileSync(path.join(ROOT, "web/assistant-console.js"), "utf8");
  assert.match(astJs, /astQuotePreviews/);
  assert.match(astJs, /mountComposerQuotes/);
  assert.match(astJs, /addAssistantQuote/);

  const serverJs = fs.readFileSync(path.join(ROOT, "server/index.mjs"), "utf8");
  assert.match(serverJs, /Service-Worker-Allowed/);
  assert.match(serverJs, /application\/manifest\+json/);
  assert.match(serverJs, /__HH_ASSET_VERSION__/);
  assert.match(serverJs, /no-store, no-cache, must-revalidate/);

  const securityJs = fs.readFileSync(path.join(ROOT, "server/lib/security.mjs"), "utf8");
  assert.match(securityJs, /manifest-src 'self'/);
  assert.match(securityJs, /worker-src 'self'/);
});

test("Hub server serves /sw.js, /manifest.json, /icons/*.png, and index CSP headers cleanly over HTTP", async () => {
  const { createHubServer } = await import("../server/index.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-pwa-http-"));
  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    demo: true,
    mdns: false,
    noMdns: true,
    dataDir: path.join(tmpDir, "data"),
    memoryDir: path.join(tmpDir, "memory"),
  });
  try {
    const base = hub.url || `http://127.0.0.1:${hub.port}`;

    const idxRes = await fetch(`${base}/`);
    assert.equal(idxRes.status, 200);
    const csp = idxRes.headers.get("content-security-policy") || "";
    assert.match(csp, /manifest-src 'self'/);
    assert.match(csp, /worker-src 'self'/);
    const shell = await idxRes.text();
    const assetVersion = shell.match(/src="\/app\.js\?v=([a-f0-9]{10})"/)?.[1];
    assert.ok(assetVersion, "The PWA shell must use the current code-asset version");
    assert.ok(shell.includes(`href="/styles.css?v=${assetVersion}"`));
    const app = await fetch(`${base}/app.js?v=${assetVersion}`);
    assert.equal(app.status, 200);
    assert.ok((await app.text()).includes(`from "./composer-assist.js?v=${assetVersion}"`));

    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get("content-type") || "", /application\/javascript/);
    assert.match(swRes.headers.get("cache-control") || "", /no-store/);
    assert.equal(swRes.headers.get("service-worker-allowed"), "/");
    const swBody = await swRes.text();
    assert.doesNotMatch(swBody, /__HH_ASSET_VERSION__/);
    assert.match(swBody, /const ASSET_VERSION = "[0-9a-f]{10}";/);
    assert.ok(swBody.includes(`const ASSET_VERSION = "${assetVersion}"`));

    const mfRes = await fetch(`${base}/manifest.json`);
    assert.equal(mfRes.status, 200);
    assert.match(mfRes.headers.get("content-type") || "", /application\/manifest\+json/);
    const mfJson = await mfRes.json();
    assert.equal(mfJson.display, "standalone");
    assert.equal(mfJson.start_url, "/?source=pwa");

    const iconRes = await fetch(`${base}/icons/icon-192.png`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get("content-type"), "image/png");
    const iconBytes = new Uint8Array(await iconRes.arrayBuffer());
    assert.deepEqual(Array.from(iconBytes.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    const travRes = await fetch(`${base}/icons/%2e%2e/%2e%2e/package.json`);
    assert.ok(travRes.status === 403 || travRes.status === 404, `expected traversal blocked, got ${travRes.status}`);
  } finally {
    if (hub?.close) await hub.close();
    else if (hub?.stop) await hub.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
