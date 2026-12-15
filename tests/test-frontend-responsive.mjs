#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { escapeHtml, stripRawProtocolNoise } from "../web/rich-render.js";
import { formatModelEffort, getModelEffortOptions } from "../web/model-effort.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(REPO_ROOT, "web");

function transcriptHarness() {
  const source = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const session = { id: "session", harness: "copilot", status: "running" };
  const state = {
    view: "workspace",
    activeSession: { ...session },
    sessions: [{ ...session }],
    activeMessages: [{ id: "user", role: "user", text: "Inspect the report", createdAtMs: 100, turnId: "turn" }],
    activeRunId: "run",
    activeTurnId: "turn",
    activeTerminalTurn: null,
    lastEventSeq: 10,
  };
  const timers = [];
  const requests = [];
  const completions = [];
  const context = {
    state,
    document: { visibilityState: "visible" },
    applySessionModelReadback() {},
    transcriptRevision: 0,
    sessionSelection: 1,
    focusedRefreshTimer: null,
    focusedRefreshInFlight: false,
    focusedRefreshAgain: false,
    reconcileFocusedRun: false,
    apiFetch: () => {
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    },
    setTimeout: (fn) => timers.push(fn),
    renderChatHeader() {},
    renderChatMessages() {},
    renderChatComposerState() {},
    renderRail() {},
    syncAttentionUi() {},
    scheduleBootstrapRefresh() {},
    stripRawProtocolNoise,
    assistantView: { syncLiveSessions() {} },
    attentionCtrl: { onStatusTransition() {} },
    followupQueue: {
      onTurnComplete: (event) => completions.push(event.runId),
      reconcileNativeTurn() {},
    },
    upsertSessionSummary: (patch) => Object.assign(state.sessions[0], patch),
    sessionKeyOf: (harness, id) => harness + ":" + id,
    isActiveSession: (harness, id) => state.activeSession.harness === harness && state.activeSession.id === id,
  };
  const api = runInNewContext([
    section("function hasEmptyCompletedReply(", "\nfunction renderChatMessages("),
    section("function mergeActiveTranscript(", "\nasync function steerActiveTurn("),
    section("function applyTerminalReply(", "\nfunction stopSse("),
    "({ handleSsePayload, refreshFocusedSession, hasEmptyCompletedReply });",
  ].join("\n"), context);
  return {
    ...api, state, timers, requests, completions,
    event: (event) => api.handleSsePayload({ harness: session.harness, sessionId: session.id, ...event }),
    finished: (messages) => ({
      session: { ...session, status: "idle" },
      terminalRunId: "run",
      terminalTurnId: "turn",
      terminalTurnStatus: "completed",
      terminalTurnEndedAtMs: 200,
      messages,
    }),
  };
}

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

await test("focused refresh keeps a newer terminal reply and fills missed stream messages", async () => {
  const hub = transcriptHarness();
  const user = hub.state.activeMessages[0];
  const stale = hub.refreshFocusedSession({ reconcileRun: true });
  hub.event({ type: "session.updated", seq: 11, session: { id: "session", harness: "copilot", status: "idle" } });
  assert.equal(hub.state.activeRunId, "run");
  hub.event({ type: "message.delta", seq: 12, runId: "run", messageId: "answer", text: "Partial" });
  hub.event({
    type: "turn.completed", seq: 13, runId: "run", turnId: "turn",
    assistantMessageId: "answer", reply: "The complete report", timestampMs: 200,
  });
  assert.equal(hub.state.activeMessages.at(-1).text, "The complete report");
  assert.equal(hub.state.activeMessages.at(-1).status, "completed");
  assert.equal(hub.state.activeRunId, null);
  hub.requests[0].resolve({
    session: { id: "session", harness: "copilot", status: "running" },
    activeRunId: "run",
    activeTurnId: "turn",
    messages: [user],
  });
  await stale;
  assert.equal(hub.state.activeMessages.at(-1).text, "The complete report");
  assert.equal(hub.state.activeSession.status, "idle");

  const persisted = hub.refreshFocusedSession();
  hub.requests[1].resolve(hub.finished([user]));
  await persisted;
  assert.equal(hub.state.activeMessages.at(-1).text, "The complete report", "Keep SSE reply until final persistence");
  assert.equal(hub.hasEmptyCompletedReply(hub.state.activeMessages, hub.state.activeTerminalTurn), false);
  assert.deepEqual(hub.completions, ["run"]);
});

await test("a resumed stream reconciles the same run and confirms a genuinely empty reply", async () => {
  const hub = transcriptHarness();
  const user = hub.state.activeMessages[0];
  hub.event({ type: "hello", seq: 10 });
  hub.event({ type: "turn.completed", seq: 11, runId: "previous-run", turnId: "previous-turn", reply: "Old report" });
  assert.equal(hub.state.activeRunId, "run");
  assert.equal(hub.state.activeMessages.length, 1);
  assert.equal(hub.timers.length, 1);
  hub.timers.shift()();
  const tool = { id: "step", role: "tool", text: "Checked report", createdAtMs: 150 };
  hub.requests[0].resolve(hub.finished([user, tool]));
  await new Promise(setImmediate);
  const terminal = hub.state.activeTerminalTurn;
  assert.equal(hub.state.activeRunId, null);
  assert.equal(hub.state.activeSession.status, "idle");
  assert.equal(hub.hasEmptyCompletedReply([user, tool], terminal), true);
  assert.equal(hub.hasEmptyCompletedReply([user, tool], { ...terminal, transcriptConfirmed: false }), false);
  assert.equal(hub.hasEmptyCompletedReply([user, tool], { ...terminal, status: "interrupted" }), false);
  assert.equal(hub.hasEmptyCompletedReply([user, tool, { role: "assistant", images: [{ url: "/image.png" }] }], terminal), false);
  assert.equal(hub.hasEmptyCompletedReply([user, tool, { ...user, turnId: "next-turn", createdAtMs: 201 }], terminal), false);
  assert.deepEqual(hub.completions, ["run"]);
  hub.event({ type: "turn.completed", seq: 11, runId: "run", turnId: "turn", reply: "A replayed report" });
  assert.equal(hub.state.activeMessages.length, 2);
  hub.event({ type: "turn.started", seq: 12, runId: "run", turnId: "turn" });
  assert.equal(hub.state.activeRunId, null, "Older start must not reopen an HTTP-confirmed completion");
  hub.event({ type: "turn.completed", seq: 13, runId: "run", turnId: "turn", reply: "Final reply arrived" });
  assert.equal(hub.state.activeMessages.at(-1).text, "Final reply arrived");
  assert.deepEqual(hub.completions, ["run"], "Late reply must not drain the queue twice");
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
  for (const requiredKey of [
    "nav.assistant",
    "palette.action.assistant",
    "assistant.title",
    "assistant.welcomeTitle",
    "assistant.confirmDispatch",
    "assistant.btnEscalateSuggested",
    "assistant.newThreadDraftPending",
    "assistant.workerStatus.liveRunning",
    "assistant.workerStatus.liveRunningHint",
    "nav.skills",
    "palette.action.skills",
    "skills.title",
    "skills.section.matrix",
    "skills.section.models",
    "skills.startSession",
    "orca.queue.pausedDefault",
    "orca.queue.pausedInterrupted",
    "orca.queue.sending",
    "mode.read-only",
    "mode.workspace-write",
    "mode.sandbox",
    "mode.manual",
    "mode.acceptEdits",
    "mode.auto",
    "mode.request_review",
    "ch.relay.statusWaitingInput",
    "ch.relay.statusTimeout",
    "ch.relay.waitingInputHint",
    "ch.relay.continueWait"
  ]) {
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

await test("session-policy.js maps slash permission/mode keys safely and formats bilingual labels", async () => {
  const { formatPolicyModeLabel, resolveAssistOptionApplication, resolveAssistPickerTarget } = await import("../web/session-policy.js");
  const { setLang } = await import("../web/i18n.js");

  setLang("en");
  assert.match(formatPolicyModeLabel("workspace-write", "en"), /Workspace Write/);
  assert.match(formatPolicyModeLabel("read-only", "zh"), /只读/);

  // Direct dropdown match for sandbox / claudeMode / agyPermission
  const ro = resolveAssistOptionApplication(
    { kind: "set_option", key: "sandbox", value: "read-only" },
    { modeOptions: ["read-only", "workspace-write"] }
  );
  assert.equal(ro.target, "mode");
  assert.equal(ro.selectValue, "read-only");

  const claudeAuto = resolveAssistOptionApplication(
    { kind: "set_option", key: "claudeMode", value: "auto" },
    { modeOptions: ["plan", "manual", "acceptEdits", "auto"] }
  );
  assert.equal(claudeAuto.target, "mode");
  assert.equal(claudeAuto.selectValue, "auto");

  const agyReview = resolveAssistOptionApplication(
    { kind: "set_option", key: "agyPermission", value: "request_review" },
    { modeOptions: ["request_review", "default"] }
  );
  assert.equal(agyReview.target, "mode");
  assert.equal(agyReview.selectValue, "request_review");

  // Codex collaboration mode does not double as a permission setting.
  const codexPlan = resolveAssistOptionApplication(
    { kind: "set_option", key: "collaborationMode", value: "plan" },
    { modeOptions: ["read-only", "workspace-write"] }
  );
  assert.equal(codexPlan.target, "mode");
  assert.equal(codexPlan.overridePatch.collaborationMode, "plan");

  const copilotPicker = { modeOptions: ["read-only", "sandbox"] };
  for (const value of ["fleet", "plan", "autopilot", "standard", "full"]) {
    assert.equal(resolveAssistOptionApplication({ key: "copilotMode", value }, copilotPicker), null);
  }
  const copilotReadOnly = resolveAssistOptionApplication({ key: "copilotMode", value: "read-only" }, copilotPicker);
  assert.equal(copilotReadOnly.selectValue, "read-only");
  assert.equal(copilotReadOnly.overridePatch, null);

  // Reasoning effort & thinking
  const eff = resolveAssistOptionApplication(
    { kind: "set_option", key: "reasoningEffort", value: "high" },
    { effortOptions: ["low", "medium", "high"] }
  );
  assert.equal(eff.target, "effort");
  assert.equal(eff.selectValue, "high");

  const thinkOff = resolveAssistOptionApplication(
    { kind: "set_option", key: "thinking", value: "off" },
    { effortOptions: ["low", "medium", "high"] }
  );
  assert.equal(thinkOff.overridePatch.thinking, "off");

  // Open-source guardrail: privileged mode not offered in safeModes must be blocked
  const blockedBypass = resolveAssistOptionApplication(
    { kind: "set_option", key: "claudeMode", value: "bypassPermissions" },
    { modeOptions: ["plan", "manual", "acceptEdits"] }
  );
  assert.equal(blockedBypass, null);

  assert.equal(resolveAssistPickerTarget("sandbox"), "mode");
  assert.equal(resolveAssistPickerTarget("agyPermission"), "mode");
  assert.equal(resolveAssistPickerTarget("reasoningEffort"), "effort");
});

await test("orca-ux.js followup queue enforces transactional sendItem + drainingKeys lock across background sessions", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const backing = new Map();
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };

  let activeKey = "codex:active";
  const runningKeys = new Set(["codex:active"]);
  let releaseSend = null;
  let sendCalls = 0;
  let steerCalls = 0;

  const ctrl = createFollowupQueueController({
    getSessionKey: () => activeKey,
    isSessionRunning: (key) => runningKeys.has(key),
    canSteer: (key) => runningKeys.has(key),
    storage,
    onSendNext: async () => {
      sendCalls += 1;
      await new Promise((resolve) => { releaseSend = resolve; });
    },
    onSteerNow: async () => {
      steerCalls += 1;
      await new Promise((resolve) => { releaseSend = resolve; });
    },
  });

  // Enqueue two items on active session and one on background session
  const itemA = ctrl.enqueue("first prompt", null, "codex:active");
  const itemB = ctrl.enqueue("second prompt", null, "codex:active");
  ctrl.enqueue("background prompt", null, "codex:bg");

  // Steer locks drainingKeys so concurrent turn.completed / drainNext cannot double-send
  const steerPromise = ctrl.steerNow(itemA.id, "codex:active");
  assert.equal(ctrl.isSending("codex:active"), true);
  // Item remains in queue & persisted until callback succeeds
  assert.equal(ctrl.getCount("codex:active"), 2);
  // Concurrent mutations and drainNext are blocked while locked
  ctrl.remove(itemB.id, "codex:active");
  ctrl.move(itemB.id, "up", "codex:active");
  ctrl.clear("codex:active");
  assert.equal(ctrl.getCount("codex:active"), 2);
  runningKeys.delete("codex:active");
  const racedDrain = await ctrl.onTurnComplete({ sessionKey: "codex:active" });
  assert.equal(racedDrain, null);
  assert.equal(sendCalls, 0);
  assert.equal(steerCalls, 1);

  // A fallback interrupt/send must not replay completion from the old turn.
  releaseSend();
  await steerPromise;
  assert.equal(ctrl.isSending("codex:active"), false);
  assert.equal(ctrl.getCount("codex:active"), 1);
  assert.equal(ctrl.getQueue("codex:active")[0].id, itemB.id);
  assert.equal(sendCalls, 0);

  // Background session drains independently even while activeKey is codex:active
  const bgDrainPromise = ctrl.onTurnComplete("codex:bg");
  assert.equal(ctrl.isSending("codex:bg"), true);
  assert.equal(ctrl.getCount("codex:bg"), 1);
  releaseSend();
  await bgDrainPromise;
  assert.equal(ctrl.getCount("codex:bg"), 0);
  assert.equal(sendCalls, 1);

  // Failure during sendItem keeps item intact and pauses queue
  await assert.rejects(
    ctrl.sendItem(itemB.id, async () => { throw new Error("network down"); }, "codex:active"),
    /network down/
  );
  assert.equal(ctrl.getCount("codex:active"), 1);
  assert.equal(ctrl.isPaused("codex:active"), true);
  assert.equal(ctrl.getPauseReason("codex:active"), "network down");

  // Force clear works even for cleanup on session deletion
  ctrl.clear("codex:active", { force: true });
  assert.equal(ctrl.getCount("codex:active"), 0);
});

await test("follow-up queue pauses on reload during delivery and replays completion after native steer", async () => {
  const { createFollowupQueueController, FOLLOWUP_QUEUE_STORAGE_KEY } = await import("../web/orca-ux.js");
  const key = "codex:session";
  const backing = new Map();
  const storage = {
    getItem: (name) => backing.get(name),
    setItem: (name, value) => backing.set(name, value),
  };
  let finishSteer;
  let running = true;
  const sent = [];
  const ctrl = createFollowupQueueController({
    storage,
    isSessionRunning: (k) => k === key && running,
    onSteerNow: async (item) => {
      const saved = JSON.parse(backing.get(FOLLOWUP_QUEUE_STORAGE_KEY))[key];
      assert.equal(saved.inFlightId, item.id, "write the in-flight marker before sending");
      assert.equal(saved.items[0].id, item.id, "retain the unconfirmed item for manual verification");
      await new Promise((resolve) => { finishSteer = resolve; });
      return { nativeSteer: true };
    },
    onSendNext: (item) => { sent.push(item.text); },
  });
  const first = ctrl.enqueue("possibly delivered", null, key);
  ctrl.enqueue("send next", null, key);
  const steering = ctrl.steerNow(first.id, key);
  running = false;

  const reloaded = createFollowupQueueController({
    storage,
    onSendNext: (item) => { sent.push(item.text); },
  });
  assert.equal(reloaded.getQueue(key)[0].id, first.id);
  assert.equal(reloaded.isPaused(key), true);
  assert.equal(await reloaded.onTurnComplete(key), null);
  assert.deepEqual(sent, []);

  assert.equal(await ctrl.onTurnComplete(key), null);
  assert.deepEqual(sent, [], "completion must wait for the steer response");
  finishSteer();
  await steering;
  assert.deepEqual(sent, ["send next"]);
  assert.equal(ctrl.getCount(key), 0);
  assert.deepEqual(JSON.parse(backing.get(FOLLOWUP_QUEUE_STORAGE_KEY)), {});
});

await test("Copilot queue advances when the acknowledged run already completed", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const key = "copilot:fixture";
  const sent = [];
  let acknowledge;
  const ctrl = createFollowupQueueController({
    storage: { getItem() {}, setItem() {} },
    isSessionRunning: () => false,
    onSendNext(item) {
      sent.push(item.text);
      if (item.text === "first") return new Promise(resolve => { acknowledge = resolve; });
      return true;
    },
  });
  ctrl.enqueue("first", null, key);
  ctrl.enqueue("second", null, key);
  const draining = ctrl.drainNext(key);
  await ctrl.onTurnComplete({ sessionKey: key, runId: "stale" });
  assert.equal(ctrl.completedBeforeAcknowledgement(key, "accepted"), false);
  await ctrl.onTurnComplete({ sessionKey: key, runId: "accepted" });
  assert.equal(ctrl.completedBeforeAcknowledgement(key, "accepted"), true);
  assert.deepEqual(sent, ["first"]);
  acknowledge({ runId: "accepted" });
  await draining;
  assert.deepEqual(sent, ["first", "second"]);
  assert.equal(ctrl.getCount(key), 0);
});

await test("Copilot Desktop composer inserts directly at the front and drains on its matching completion", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const app = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const formStart = app.indexOf('  $("chatComposerForm")?.addEventListener("submit",');
  const formEnd = app.indexOf("\n  // Modal close handlers", formStart);
  const session = { harness: "copilot", id: "desktop-fixture", status: "running" };
  const key = "copilot:desktop-fixture";
  const nativeTurn = { externalTurn: true, activeTurnId: "desktop:prompt-1", session };
  const state = { activeSession: session, activeNativeTurnDetail: nativeTurn, activeCanReply: true, sessions: [session] };
  const input = { value: "" };
  const sent = [];
  const steering = [];
  const storage = new Map();
  let busyReply;
  let deferred;
  let canSteer = false;
  let steerError;
  let attachments = [];
  let refreshes = 0;
  let controls = { model: "selected-model", effort: "high" };
  const queue = createFollowupQueueController({
    isSessionRunning: (k) => k === key && state.activeSession.status === "running",
    storage: { getItem: name => storage.get(name), setItem: (name, value) => storage.set(name, value) },
    onSendNext: (item) => {
      if (deferred) return { deferred: true, activeTurnId: deferred };
      sent.push({ text: item.text, overrides: item.overrides });
    },
  });
  let submit;
  const form = { addEventListener(_type, fn) { submit = fn; } };
  let savedDraft;
  runInNewContext(app.slice(formStart, formEnd), {
    $: (id) => id === "chatComposerForm" ? form : input,
    state,
    chatSubmitInFlight: false,
    chatImages: { snapshot: () => ({ entries: attachments }), encode: async () => attachments, setBusy() {}, clear() {} },
    activeSteeringTurn: () => canSteer ? nativeTurn.activeTurnId : null,
    sessionKeyOf: ({ harness, id }) => harness + ":" + id,
    readChatTurnControls: () => ({ ...controls }),
    hasModelOrEffortOverride: (controls) => Boolean(controls.model || controls.effort || controls.thinking),
    renderChatComposerState() {},
    sendMessage: async () => {
      if (busyReply) throw Object.assign(new Error("Desktop busy"), { code: "COPILOT_DESKTOP_BUSY", activeTurnId: busyReply });
      assert.fail("running Copilot prompt was sent directly");
    },
    steerActiveTurn: async (target, turnId, text, images) => {
      if (steerError) throw steerError;
      steering.push({ target, turnId, text, images });
    },
    isActiveSession: () => true,
    scheduleFocusedRefresh: () => { refreshes++; },
    followupQueue: queue,
    chatSlashOverrides: new Map(),
    chatPromptHistory: [],
    autoGrowTextarea() {},
    saveDraft: (_key, value) => { savedDraft = value; },
    showToast() {},
    t: (key) => key,
  });
  async function enqueue(text, button) {
    input.value = text;
    await submit({ preventDefault() {}, submitter: { id: button } });
    assert.equal(input.value, "");
    assert.equal(savedDraft, "");
  }
  canSteer = true;
  await enqueue("original follow-up", "btnChatSend");
  await enqueue("urgent follow-up", "btnChatQueueFirst");
  assert.deepEqual(queue.getQueue(key).map(item => item.text), ["urgent follow-up", "original follow-up"]);
  assert.deepEqual(sent, []);
  assert.deepEqual(steering, []);

  input.value = "Do not silently ignore the selected effort";
  await submit({ preventDefault() {}, submitter: { id: "btnChatSteer" } });
  assert.equal(input.value, "Do not silently ignore the selected effort");
  assert.deepEqual(steering, []);
  controls = {};
  input.value = "Keep this draft";
  steerError = new Error("Desktop did not confirm");
  await submit({ preventDefault() {}, submitter: { id: "btnChatSteer" } });
  assert.equal(input.value, "Keep this draft");
  steerError = null;
  attachments = [{ name: "fixture.png" }];
  await submit({ preventDefault() {}, submitter: { id: "btnChatSteer" } });
  assert.equal(input.value, "Keep this draft");
  assert.deepEqual(steering, []);
  attachments = [];
  await enqueue("Guide the same native turn", "btnChatSteer");
  assert.equal(steering[0].target, session);
  assert.equal(steering[0].turnId, nativeTurn.activeTurnId);
  assert.equal(steering[0].text, "Guide the same native turn");
  assert.equal(steering[0].images.length, 0);
  assert.deepEqual(queue.getQueue(key).map(item => item.text), ["urgent follow-up", "original follow-up"]);
  session.status = "idle";
  const end = { session, terminalTurnStatus: "completed", terminalTurnEndedAtMs: Date.now() };
  await queue.reconcileNativeTurn(key, { ...end, terminalTurnId: "desktop:previous" });
  assert.deepEqual(sent, []);
  const match = { ...end, terminalTurnId: nativeTurn.activeTurnId };
  await Promise.all([queue.reconcileNativeTurn(key, match), queue.reconcileNativeTurn(key, match)]);
  await queue.reconcileNativeTurn(key, match);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "urgent follow-up");
  assert.equal(sent[0].overrides.model, "selected-model");
  assert.equal(sent[0].overrides.effort, "high");
  assert.deepEqual(queue.getQueue(key).map(item => item.text), ["original follow-up"]);
  await queue.onTurnComplete({ sessionKey: key });
  assert.deepEqual(sent.map(item => item.text), ["urgent follow-up", "original follow-up"]);

  const pending = { text: "after interruption", waitForNative: true, afterTurnId: "desktop:next" };
  queue.enqueue(pending, null, key);
  await queue.reconcileNativeTurn(key, { ...end, terminalTurnId: pending.afterTurnId, terminalTurnStatus: "interrupted" });
  assert.equal(queue.isPaused(key), true);
  assert.deepEqual(queue.getQueue(key).map(item => item.text), [pending.text]);

  queue.clear(key);
  state.activeNativeTurnDetail = null;
  busyReply = "desktop:race";
  await enqueue("stale view follow-up", "btnChatSend");
  assert.equal(refreshes, 1);
  assert.equal(queue.getQueue(key)[0].afterTurnId, busyReply);
  deferred = "desktop:newer";
  await queue.reconcileNativeTurn(key, { ...end, terminalTurnId: busyReply });
  assert.equal(queue.getQueue(key)[0].afterTurnId, deferred);
  assert.equal(queue.isPaused(key), false);
  const resolved = { ...end, terminalTurnId: deferred };
  deferred = null;
  await queue.reconcileNativeTurn(key, resolved);
  assert.equal(sent.at(-1).text, "stale view follow-up");
  assert.equal(queue.getCount(key), 0);
});

await test("Copilot Desktop retains native completion while a queued message is steering", async () => {
  const { createFollowupQueueController } = await import("../web/orca-ux.js");
  const key = "copilot:fixture";
  const turn = "desktop:fixture-turn";
  const sent = [];
  let acknowledge;
  let running = true;
  const queue = createFollowupQueueController({
    storage: { getItem() {}, setItem() {} },
    isSessionRunning: (candidate) => candidate === key && running,
    onSteerNow: () => new Promise(resolve => { acknowledge = resolve; }),
    onSendNext: (item) => { sent.push(item.text); return true; },
  });
  for (const text of ["apply now", "next turn"]) queue.enqueue({ text, waitForNative: true, afterTurnId: turn }, null, key);
  const steering = queue.steerNow(0, key);
  running = false;
  await queue.reconcileNativeTurn(key, { session: { status: "idle" }, terminalTurnId: turn, terminalTurnStatus: "completed" });
  assert.deepEqual(sent, []);
  acknowledge({ nativeSteer: true, desktopTurnId: turn });
  await steering;
  assert.deepEqual(sent, ["next turn"]);
  assert.equal(queue.getCount(key), 0);
});

await test("composer-images.js normalizes image/jpg to image/jpeg", async () => {
  const { mimeTypeFor, normalizeImageMimeType } = await import("../web/composer-images.js");
  assert.equal(normalizeImageMimeType("image/jpg"), "image/jpeg");
  assert.equal(normalizeImageMimeType("IMAGE/JPG; charset=binary"), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "image/jpg", name: "photo.jpg" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "IMAGE/JPG", name: "scan" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "application/octet-stream", name: "camera.JPG" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "image/png", name: "ui.png" }), "image/png");
});

await test("Assistant guards thread switch races and preserves unsent composer drafts", () => {
  const astSrc = fs.readFileSync(path.join(WEB_DIR, "assistant-view.js"), "utf8");
  assert.ok(astSrc.includes("ast.activeThreadId === threadId"), "assistant-view.js must guard async action writes with activeThreadId check");
  assert.ok(astSrc.includes('hasComposerDraft("new")'), "assistant-view.js must guard New Thread button against unsent drafts");
  assert.ok(astSrc.includes("selection !== ast.threadSelection"), "assistant-view.js must guard New Thread response against concurrent selection");
  assert.ok(astSrc.includes("await openThread(fallbackThreadId"), "assistant-view.js activate must load fallback threads[0] via openThread");
});

await test("reasoning choices follow model metadata and the native session readback", () => {
  const models = [
    { id: "sample-balanced", default: true, efforts: ["low", "high"], defaultEffort: "low" },
    { id: "sample-deep", reasoningEfforts: ["xhigh", "max"], defaultReasoningEffort: "max" },
    { id: "sample-plain", efforts: [] },
    { id: "sample-generic" },
  ];
  const adapter = { reasoningEfforts: ["minimal", "medium", "default"] };
  assert.deepEqual(getModelEffortOptions(models, "", adapter), { efforts: ["low", "high"], defaultEffort: "low" });
  assert.deepEqual(getModelEffortOptions(models, "sample-deep", adapter), { efforts: ["xhigh", "max"], defaultEffort: "max" });
  assert.deepEqual(getModelEffortOptions(models, "sample-plain", adapter).efforts, []);
  assert.deepEqual(getModelEffortOptions(models, "sample-generic", adapter).efforts, ["minimal", "medium"]);
  assert.deepEqual(getModelEffortOptions(models, "unlisted", adapter).efforts, []);
  assert.equal(formatModelEffort("xhigh", "en"), "Extra high");
  assert.equal(formatModelEffort("off", "zh"), "关闭 (Off)");

  const app = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const selectStart = app.indexOf("function populateEffortSelect(");
  const selectEnd = app.indexOf("function buildExternalHandoffContext(", selectStart);
  const readbackStart = app.indexOf("function applySessionModelReadback(");
  const readbackEnd = app.indexOf("function renderChatHeader(", readbackStart);
  const session = { id: "sample", harness: "fixture", model: "sample-deep", reasoningEffort: "xhigh" };
  const fields = {
    chatEffortSelect: { value: "" }, chatModelSelect: { value: "sample-deep" },
    lpEffortSelect: { value: "" }, lpModelSelect: { value: "sample-balanced" },
  };
  const controls = runInNewContext(app.slice(selectStart, selectEnd) + app.slice(readbackStart, readbackEnd) +
    "({ populateEffortSelect, readChatTurnControls, readLaunchTurnControls, applySessionModelReadback })", {
    $: (id) => fields[id], getAdapterModels: () => models, getAdapter: () => adapter,
    getModelEffortOptions, formatModelEffort: (effort) => formatModelEffort(effort, "en"),
    state: { activeSession: session, selectedLaunchHarness: "fixture" },
    chatSlashOverrides: new Map(), lpSlashOverrides: {}, sessionKeyOf: () => "fixture:sample",
    escapeHtml: (value) => value, t: (key) => key.endsWith("KeepCurrent") ? "Keep current" : "Default",
  });
  controls.populateEffortSelect(true, "max");
  assert.match(fields.chatEffortSelect.innerHTML, /Keep current · Extra high/);
  assert.doesNotMatch(fields.chatEffortSelect.innerHTML, /value="medium"/);
  assert.equal(controls.readChatTurnControls(session).effort, "max");
  assert.equal(controls.readChatTurnControls(session).model, "", "the native model is left in place");
  fields.chatModelSelect.value = "";
  controls.populateEffortSelect(true, "max");
  assert.equal(controls.readChatTurnControls(session).effort, "max", "default selection uses the resumed model's catalog");
  fields.chatModelSelect.value = "sample-plain";
  controls.populateEffortSelect(true, "max");
  assert.equal(fields.chatEffortSelect.disabled, true);
  assert.equal(controls.readChatTurnControls(session).effort, "");
  assert.equal(controls.readChatTurnControls(session).model, "sample-plain");
  controls.applySessionModelReadback(session, { model: "sample-balanced" });
  assert.equal(session.reasoningEffort, undefined, "native model change clears the old model's recorded effort");
  controls.applySessionModelReadback(session, { reasoningEffort: "high" });
  assert.equal(session.reasoningEffort, "high");
  controls.applySessionModelReadback(session, { thinking: "off" });
  assert.equal(session.reasoningEffort, undefined);
  assert.equal(session.thinking, "off");
  controls.populateEffortSelect(false, "high");
  assert.equal(controls.readLaunchTurnControls().effort, "high");
});

await test("Assistant isolates live dispatches and keeps confirmation edits and the Workspace hash", async () => {
  const { createAssistantViewController } = await import("../web/assistant-view.js");
  const turn = (id, status, startedAtMs) => ({
    id,
    status: status === "completed" ? status : "worker_running",
    dispatches: [{ harness: "codex", sessionId: "shared", runId: id, status, startedAtMs, progressText: id + " saved" }],
  });
  const thread = {
    id: "thread",
    turns: [
      turn("finished", "completed", 1),
      turn("older", "running", 2),
      turn("latest", "running", 3),
      { id: "confirm", status: "awaiting_confirm", routing: { harness: "codex", model: "sample-deep", reasoningEffort: "medium" } },
    ],
  };
  const hashes = [];
  let live = { status: "waiting_input", progressText: "Live status" };
  const listeners = {};
  const noop = () => {};
  const node = () => ({
    dataset: {}, style: {}, value: "", addEventListener: noop, setAttribute: noop, replaceChildren: noop,
    querySelector: () => null, querySelectorAll: () => [],
  });
  const stream = { ...node(), addEventListener: (type, cb) => { listeners[type] = cb; } };
  const nodes = new Map(["astBtnImage", "astImageInput", "astImagePreviews", "astComposerInput", "astComposerForm"]
    .map((id) => ["#" + id, node()]));
  nodes.set("#astStream", stream);
  const container = { querySelector: (id) => nodes.get(id), querySelectorAll: () => [], hidden: false };
  const priorDocument = globalThis.document;
  const priorSelect = globalThis.HTMLSelectElement;
  globalThis.document = { getElementById: () => null, addEventListener: noop };
  globalThis.HTMLSelectElement = class {};
  try {
    const ctrl = createAssistantViewController({
      containerEl: container,
      apiFetch: async () => ({ ok: true, activeThread: structuredClone(thread) }),
      getAdapters: () => [{ id: "codex", available: true }, { id: "ollama", available: true }],
      getModels: () => ({
        codex: [{ id: "sample-deep", efforts: ["medium", "xhigh", "max"] }, { id: "sample-plain", efforts: [] }],
        ollama: [{ id: "sample-local", default: true, efforts: [] }],
      }),
      showToast: (message) => assert.fail(message),
      getLiveSession: (harness, id) => harness === "codex" && id === "shared" ? live : null,
      syncBrowserHash: (route) => hashes.push(route),
    });
    await ctrl.activate();
    const article = (id) => stream.innerHTML.match(new RegExp(`<article class="ast-turn" data-turn-id="${id}">.*?</article>`, "s"))?.[0] || "";
    assert.match(article("finished"), /finished saved/);
    assert.match(article("older"), /older saved/);
    assert.match(article("latest"), /Live status/);
    assert.match(article("confirm"), /value="medium" selected/);
    assert.match(article("confirm"), /value="xhigh"/);
    assert.doesNotMatch(article("confirm"), /value="low"/);

    const effort = Object.assign(new HTMLSelectElement(), { value: "max", dataset: { overrideField: "effort" } });
    const model = Object.assign(new HTMLSelectElement(), { value: "sample-deep", dataset: { overrideField: "model" } });
    const fields = {
      '[data-override-field="harness"]': { value: "codex" },
      '[data-override-field="model"]': model,
      '[data-override-field="effort"]': effort,
      "[data-ast-action]": { dataset: { turnId: "confirm", astAction: "confirm-dispatch" } },
    };
    effort.closest = model.closest = () => ({ querySelector: (selector) => fields[selector] });
    listeners.change({ target: effort });
    live = { status: "waiting_input", progressText: "Unrelated session activity", activeRunId: "another-run" };
    ctrl.syncLiveSessions();
    assert.doesNotMatch(stream.innerHTML, /Unrelated session activity/);
    assert.match(article("confirm"), /value="max" selected/);
    live = { status: "running", progressText: "Matched run", activeRunId: "older" };
    ctrl.syncLiveSessions();
    assert.match(article("older"), /Matched run/);
    assert.doesNotMatch(article("latest"), /Matched run/);
    assert.match(article("confirm"), /value="max" selected/);
    model.value = "sample-plain";
    listeners.change({ target: model });
    assert.equal(effort.disabled, true);
    assert.doesNotMatch(effort.innerHTML, /value="max"/);

    container.hidden = true;
    ctrl.handleSseEvent({ type: "assistant.thread.deleted", threadId: thread.id });
    assert.deepEqual(hashes, [], "a hidden Assistant must not change the Workspace route");
    container.hidden = false;
    await ctrl.activate({ force: true });
    ctrl.handleSseEvent({ type: "assistant.thread.deleted", threadId: thread.id });
    assert.deepEqual(hashes, [{ view: "assistant" }]);
  } finally {
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
    if (priorSelect === undefined) delete globalThis.HTMLSelectElement;
    else globalThis.HTMLSelectElement = priorSelect;
  }
});

await test("app.js and cross-harness-sheet.js wire session cleanup, background queue SSE, and relay waiting_input / ?wait=1", () => {
  const appJs = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  assert.ok(appJs.includes("cleanupDeletedSessionLocalState"), "app.js must clean up local session state on deletion");
  assert.ok(appJs.includes("chatImages?.clearKey(key)"), "app.js must clear unsent image drafts on session deletion");
  assert.ok(appJs.includes("followupQueue.clear(key, { force: true })"), "app.js must clear session followup queue on deletion");
  assert.ok(appJs.includes('syncBrowserHash({ view: "workspace" })'), "app.js must reset hash when deleting active session");
  assert.ok(appJs.includes('type === "turn.interrupted"'), "app.js must pause queue on turn.interrupted");
  assert.ok(appJs.includes("followupQueue.onTurnComplete({ sessionKey: eventSessionKey, runId: evt.runId })"), "app.js must pass the session and run IDs when draining background queues");
  assert.ok(appJs.includes("steerActiveTurn(session, steerTurnId"), "app.js sendQueuedMessage must prefer backend /steer when supported");
  assert.ok(appJs.includes("assistantView.syncLiveSessions()"), "app.js must sync live sessions into assistant view");

  const chJs = fs.readFileSync(path.join(WEB_DIR, "cross-harness-sheet.js"), "utf8");
  assert.ok(chJs.includes('status === "waiting_input"'), "cross-harness-sheet.js must render waiting_input relay status");
  assert.ok(chJs.includes("?wait=1&timeoutMs="), "cross-harness-sheet.js must support ?wait=1 continue waiting");
  assert.ok(chJs.includes('data-ch-act="wait-relay"'), "cross-harness-sheet.js must provide Continue Waiting button");
});

await test("Workspace agent menu preserves the selected OpenClaw agent and never sends it to another harness", () => {
  const source = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const functionText = (name) => {
    const start = source.indexOf("function " + name + "(");
    return source.slice(start, source.indexOf("\n}", start) + 2);
  };
  const state = {
    selectedLaunchHarness: "openclaw",
    openClawAgents: [{ id: "research", name: "Research <team>" }],
  };
  const fields = { lpAgentField: { hidden: true }, lpAgentSelect: { value: "" } };
  const { populate, read } = runInNewContext([
    functionText("renderLaunchAgentSelect"),
    functionText("readLaunchTurnControls"),
    "({ populate: renderLaunchAgentSelect, read: readLaunchTurnControls })",
  ].join("\n"), {
    state, $: (id) => fields[id], escapeHtml, t: (key) => key,
    readTurnControls: () => ({ model: "" }),
  });
  populate();
  assert.equal(fields.lpAgentField.hidden, false);
  assert.match(fields.lpAgentSelect.innerHTML, /Research &lt;team&gt;/);
  assert.equal(read().agentId, undefined);
  fields.lpAgentSelect.value = "research";
  populate();
  assert.equal(read().agentId, "research");
  assert.equal(read().model, "");
  state.selectedLaunchHarness = "codex";
  assert.equal(read().agentId, undefined);
  populate();
  assert.equal(fields.lpAgentField.hidden, true);
});

const failed = results.filter((r) => !r.ok);
console.log(`Frontend & Responsive suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
