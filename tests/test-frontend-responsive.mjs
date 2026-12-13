#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  assert.ok(jsFiles.length >= 6, `Expected core web JS modules, found ${jsFiles.length}`);
  for (const file of jsFiles) {
    const res = spawnSync(process.execPath, ["--check", path.join(WEB_DIR, file)], { encoding: "utf8" });
    assert.equal(res.status, 0, `Syntax error in web/${file}: ${res.stderr}`);
  }
});

await test("index.html, manifest.json, and favicon.svg meet PWA, asset-link, and zero-CDN contracts", () => {
  const html = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  assert.match(html, /viewport-fit=cover/i, "index.html must include viewport-fit=cover");
  assert.match(html, /apple-mobile-web-app-capable|mobile-web-app-capable/i, "index.html must include mobile PWA meta");
  assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html), "index.html must not load external CDN scripts");
  assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(html), "index.html must not load external CDN stylesheets");

  // Every local script/link asset must exist in web/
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

  // Verify 4 top-level primary navigation tabs and dedicated Skills & Models view pane
  const viewTabs = [...html.matchAll(/data-view-tab=["']([^"']+)["']/g)].map((m) => m[1]);
  assert.deepEqual(
    viewTabs,
    ["assistant", "workspace", "discovery", "skills", "memory"],
    `Expected 4 top-level data-view-tab entries in order, got: ${viewTabs.join(", ")}`
  );
  assert.match(html, /id=["']viewSkills["']/, "index.html must include #viewSkills view pane");
  assert.match(html, /id=["']viewAssistant["']/, "index.html must include #viewAssistant view pane");
  assert.match(html, /href=["']\/assistant-view\.css["']/, "index.html must load /assistant-view.css");
  const discIdx = html.indexOf('id="viewDiscovery"');
  const skillsIdx = html.indexOf('id="viewSkills"');
  const memIdx = html.indexOf('id="viewMemory"');
  assert.ok(discIdx > 0 && skillsIdx > discIdx && memIdx > skillsIdx, "#viewSkills must sit between #viewDiscovery and #viewMemory");

  // Verify local KaTeX stylesheet, Media Lightbox, Activity Bell, and Orca UX hooks
  assert.match(html, /href=["']\/vendor\/katex\/katex\.min\.css["']/, "index.html must load local KaTeX CSS");
  assert.match(html, /id=["']mediaLightbox["']/, "index.html must include #mediaLightbox");
  assert.match(html, /id=["']btnActivityPopover["']/, "index.html must include #btnActivityPopover");
  assert.match(html, /id=["']followupQueueBar["']/, "index.html must include #followupQueueBar");
  assert.match(html, /id=["']promptJumpRail["']/, "index.html must include #promptJumpRail");
  assert.match(html, /id=["']navHealthBadge["']/, "index.html must include #navHealthBadge");
});

await test("skills-view.js exports createSkillsViewController and wires cleanly with app.js and memory-view.js", async () => {
  const skillsPath = path.join(WEB_DIR, "skills-view.js");
  assert.ok(fs.existsSync(skillsPath), "web/skills-view.js must exist");
  const syntaxRes = spawnSync(process.execPath, ["--check", skillsPath], { encoding: "utf8" });
  assert.equal(syntaxRes.status, 0, `Syntax error in web/skills-view.js: ${syntaxRes.stderr}`);

  const skillsMod = await import("../web/skills-view.js");
  assert.equal(typeof skillsMod.createSkillsViewController, "function", "skills-view.js must export createSkillsViewController");

  const skillsSrc = fs.readFileSync(skillsPath, "utf8");
  assert.ok(!skillsSrc.includes(":4141"), "skills-view.js must never reference any :4141 reverse proxy");
  assert.ok(skillsSrc.includes("skills-card-grid"), "skills-view.js must render skills-card-grid");
  assert.ok(skillsSrc.includes("models-card-grid"), "skills-view.js must render models-card-grid");

  const appJs = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  assert.ok(appJs.includes("createSkillsViewController"), "app.js must wire createSkillsViewController");
  assert.ok(appJs.includes('viewName === "skills"'), "app.js switchView must handle skills view");
  assert.ok(appJs.includes("palette.action.skills"), "app.js command palette must include skills view action");

  const astViewPath = path.join(WEB_DIR, "assistant-view.js");
  assert.ok(fs.existsSync(astViewPath), "web/assistant-view.js must exist");
  const astMod = await import("../web/assistant-view.js");
  assert.equal(typeof astMod.createAssistantViewController, "function", "assistant-view.js must export createAssistantViewController");
  assert.ok(appJs.includes("createAssistantViewController"), "app.js must wire createAssistantViewController");
  assert.ok(appJs.includes('viewName === "assistant"'), "app.js switchView must handle assistant view");
  assert.ok(appJs.includes("palette.action.assistant"), "app.js command palette must include assistant view action");

  const astCss = fs.readFileSync(path.join(WEB_DIR, "assistant-view.css"), "utf8");
  assert.match(astCss, /font-size\s*:\s*16px/i, "assistant-view.css must set 16px mobile input font-size");
  assert.match(astCss, /1024px/, "assistant-view.css must include tablet/iPad breakpoint");
  assert.match(astCss, /680px/, "assistant-view.css must include mobile breakpoint");
  assert.ok(!/[\u4e00-\u9fff]/.test(astCss), "assistant-view.css must not hardcode CJK strings");

  const memJs = fs.readFileSync(path.join(WEB_DIR, "memory-view.js"), "utf8");
  assert.ok(memJs.includes("data-open-skills-view"), "memory-view.js must provide clickable skills KPI shortcuts");
  assert.ok(!memJs.includes('{ id: "skills"'), "memory-view.js must not duplicate the embedded skills sub-tab");

  // Verify Orca UX, Cross-Harness Sheet, Discovery runtime telemetry & Lightbox wiring
  for (const modName of ["orca-ux.js", "cross-harness-sheet.js"]) {
    assert.ok(fs.existsSync(path.join(WEB_DIR, modName)), "web/" + modName + " must exist");
  }
  assert.ok(appJs.includes("createAttentionController"), "app.js must wire createAttentionController");
  assert.ok(appJs.includes("createFollowupQueueController"), "app.js must wire createFollowupQueueController");
  assert.ok(appJs.includes("openCrossHarnessSheet"), "app.js must wire openCrossHarnessSheet");
  assert.ok(appJs.includes("rehydrateMermaidForTheme"), "app.js must wire Mermaid theme rehydration");
  assert.ok(appJs.includes("openImageLightbox"), "app.js must wire Media Lightbox");
  const discJs = fs.readFileSync(path.join(WEB_DIR, "discovery-view.js"), "utf8");
  assert.ok(discJs.includes("renderResourcesSection"), "discovery-view.js must render Host System Resources");
  assert.ok(discJs.includes("renderCronSection"), "discovery-view.js must render OpenClaw Cron Jobs table");
  assert.ok(!discJs.includes("Apple M4") && !discJs.includes(":4141"), "discovery-view.js must not contain hardcoded hardware or reverse proxy refs");
});

await test("styles.css meets iPhone/iPad/Desktop responsive, safe-area, 44px touch, 16px input, and theme rules", () => {
  const css = fs.readFileSync(path.join(WEB_DIR, "styles.css"), "utf8");
  for (const inset of ["safe-area-inset-top", "safe-area-inset-bottom", "safe-area-inset-left", "safe-area-inset-right"]) {
    assert.ok(css.includes(inset), `styles.css must handle env(${inset})`);
  }
  assert.match(css, /font-size\s*:\s*16px/i, "styles.css must set 16px input font-size for mobile iOS anti-zoom");
  assert.match(css, /44px/, "styles.css must enforce >=44px touch targets");
  assert.match(css, /85vw/, "styles.css should constrain mobile drawer width (e.g. max-width: 85vw)");
  assert.match(css, /1024px/, "styles.css must include tablet/iPad breakpoint (1024px)");
  assert.match(css, /pointer\s*:\s*coarse/i, "styles.css must adapt for coarse touch pointers");
  assert.match(css, /data-theme=["']?light/i, "styles.css must support dark and light themes");

  // Ensure no hardcoded CJK or multi-word English labels inside CSS ::before / ::after content
  const pseudoContent = [...css.matchAll(/content\s*:\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const badPseudo = pseudoContent.filter((val) => /[\u4e00-\u9fff]/.test(val));
  assert.deepEqual(badPseudo, [], `CSS pseudo-elements must not hardcode localized copy: ${badPseudo.join(", ")}`);
});

await test("app.js adapts soft keyboard via visualViewport across phone and iPad/landscape widths", () => {
  const appJs = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  assert.ok(appJs.includes("visualViewport"), "app.js must subscribe to window.visualViewport");
  assert.match(appJs, /1024|coarse/, "visualViewport soft-keyboard adaptation should cover iPad/landscape (<=1024px or coarse pointer)");
});

await test("i18n.js provides EN and ZH dictionaries with key parity and clean lookup", async () => {
  const i18n = await import("../web/i18n.js");
  const dicts = i18n.MESSAGES || i18n.TRANSLATIONS || i18n.DICTIONARIES || i18n.STRINGS;
  assert.ok(dicts && typeof dicts === "object", "i18n.js must export EN/ZH translation dictionaries");
  const en = dicts.en || dicts["en-US"];
  const zh = dicts.zh || dicts["zh-CN"];
  assert.ok(en && zh, "i18n.js must contain both EN and ZH dictionaries");

  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zh).sort();
  assert.ok(enKeys.length >= 40, `Expected substantial i18n catalog, found ${enKeys.length} EN keys`);
  const missingInZh = enKeys.filter((k) => !(k in zh));
  const missingInEn = zhKeys.filter((k) => !(k in en));
  assert.deepEqual(missingInZh, [], `Missing ZH keys: ${missingInZh.slice(0, 10).join(", ")}`);
  assert.deepEqual(missingInEn, [], `Missing EN keys: ${missingInEn.slice(0, 10).join(", ")}`);
  for (const requiredKey of ["nav.assistant", "palette.action.assistant", "assistant.title", "assistant.welcomeTitle", "assistant.confirmDispatch", "assistant.btnEscalateSuggested", "nav.skills", "palette.action.skills", "skills.title", "skills.section.matrix", "skills.section.models", "skills.startSession"]) {
    assert.ok(requiredKey in en && requiredKey in zh, `Missing required bilingual key: ${requiredKey}`);
  }

  if (typeof i18n.t === "function") {
    if (typeof i18n.setLocale === "function") i18n.setLocale("en");
    else if (typeof i18n.setLang === "function") i18n.setLang("en");
    const sampleKey = enKeys[0];
    assert.equal(typeof i18n.t(sampleKey), "string");
  }
});

await test("rich-render.js renders Markdown cleanly and blocks XSS payloads", async () => {
  const rich = await import("../web/rich-render.js");
  const renderMd = rich.renderMarkdown || rich.renderRichText || rich.default;
  assert.equal(typeof renderMd, "function", "rich-render.js must export a Markdown render function");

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
    assert.ok(!/\bon(?:error|load|click|mouseover)\s*=/i.test(out), `Event handler survived for payload: ${payload}`);
    assert.ok(!/href\s*=\s*["']?\s*javascript:/i.test(out), `javascript: URL survived for payload: ${payload}`);
    assert.ok(!/href\s*=\s*["']?\s*data:text\/html/i.test(out), `data:text/html URL survived for payload: ${payload}`);
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Frontend & Responsive suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
