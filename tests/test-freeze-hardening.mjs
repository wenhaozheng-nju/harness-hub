import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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

test("passive SQLite busy_timeout values and web/app.js freeze guards stay bounded", () => {
  for (const rel of [
    "server/adapters/codex.mjs",
    "server/adapters/openclaw.mjs",
    "server/adapters/copilot.mjs",
    "server/lib/runtime-telemetry.mjs",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.doesNotMatch(src, /new DatabaseSync\([^\n]*readOnly:\s*true,\s*timeout:\s*(?:1\d{3}|2\d{3})/);
  }
  const appSrc = fs.readFileSync(path.join(ROOT, "web/app.js"), "utf8");
  assert.doesNotMatch(appSrc, /await reconcileNativeQueue\(/);
  assert.match(appSrc, /let syncActiveInFlight = null;/);
});
