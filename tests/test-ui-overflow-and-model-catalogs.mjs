import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { createHubServer } from "../server/index.mjs";
import { createClaudeAdapter } from "../server/adapters/claude.mjs";
import { createCodexAdapter } from "../server/adapters/codex.mjs";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createOpenClawAdapter } from "../server/adapters/openclaw.mjs";
import { MASTER_MODELS } from "../server/lib/unified-assistant.mjs";
import { filterDispatchCatalog, isMaiModel } from "../server/lib/model-scoring.mjs";
import {
  formatHumanModelName,
  isNonChatGatewayModel,
  shouldCollapseSnapshotDuplicate,
  stripContextTag,
} from "../server/lib/model-catalog-utils.mjs";

const execFileAsync = promisify(execFile);

const ARTIFACT_BASE = path.join(
  os.homedir(),
  ".local",
  "share",
  "codex",
  "task-artifacts",
  "2026-04-20"
);

async function makeWorkDir(prefix) {
  await fs.mkdir(ARTIFACT_BASE, { recursive: true });
  return fs.mkdtemp(path.join(ARTIFACT_BASE, prefix));
}

test("model catalogs expose full non-MAI chat sets with clean labels across OSS adapters", async (t) => {
  assert.equal(MASTER_MODELS.length, 12, "MASTER_MODELS should expose 12 curated non-MAI Master candidates");
  for (const spec of MASTER_MODELS) {
    assert.equal(isMaiModel(spec.model), false, `MASTER_MODELS must exclude MAI: ${spec.id}`);
    assert.equal(isMaiModel(spec.id), false);
  }

  assert.equal(isMaiModel("mai-code-2"), true);
  assert.equal(isMaiModel("my-claude-mai-2-flash[1m]"), true);
  assert.equal(isMaiModel("azure/mai-experimental-internal"), true);

  const mockGatewayModels = [
    { id: "gpt-6.2-sol", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "gpt-6.1-terra", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "gemini-4-carbon", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "gemini-4-neon", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "grok-4.7", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "mai-code-2", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "mai-code-2-flash", capabilities: { type: "chat", supports: { tool_calls: true } } },
    { id: "gpt-6-luna-decisions", capabilities: { type: "decisions" } },
    { id: "microsoft-decision-router", capabilities: { type: "chat" } },
    { id: "gemini_app/gemini-app-neon", capabilities: { type: "chat" } },
    { id: "azure/claude-opus-5-6", capabilities: { chat_completion: true, inference: true } },
    { id: "azure/claude-opus-5-6-2026-02-01", capabilities: { chat_completion: true, inference: true } },
    { id: "azure/gpt-6.3-astra", capabilities: { chat_completion: true, inference: true } },
    { id: "azure/gpt-6.3-astra-20260401", capabilities: { chat_completion: true, inference: true } },
    { id: "azure/gpt-6.3-astra-ev3", capabilities: { chat_completion: true, inference: true } },
    { id: "azure/dall-e-3-3.0", capabilities: { inference: true } },
    { id: "azure/tts-001", capabilities: { inference: true } },
    { id: "azure/whisper-001", capabilities: { inference: true } },
    { id: "azure/sora-2", capabilities: { inference: true } },
    { id: "azure/babbage", capabilities: { chat_completion: false, inference: true } },
    { id: "azure/text-embedding-3-large", capabilities: { embeddings: true } },
    { id: "azure/gpt-4o-realtime-preview", capabilities: { inference: true } },
    { id: "azure/computer-use-preview", capabilities: { inference: true } },
  ];

  const gwServer = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: mockGatewayModels }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => gwServer.listen(0, "127.0.0.1", resolve));
  t.after(() => gwServer.close());
  const gwPort = gwServer.address().port;

  const chatCandidates = mockGatewayModels.filter((m) => !isMaiModel(m) && !isNonChatGatewayModel(m));
  const canonicalSet = new Set(chatCandidates.map((m) => stripContextTag(m.id).core.toLowerCase()));
  const chatOnly = chatCandidates.filter((m) => !shouldCollapseSnapshotDuplicate(m.id, canonicalSet));
  const chatIds = chatOnly.map((m) => m.id);
  assert.ok(chatIds.includes("azure/claude-opus-5-6"));
  assert.ok(chatIds.includes("azure/gpt-6.3-astra"));
  for (const banned of [
    "mai-code-2",
    "mai-code-2-flash",
    "gpt-6-luna-decisions",
    "microsoft-decision-router",
    "azure/dall-e-3-3.0",
    "azure/tts-001",
    "azure/whisper-001",
    "azure/sora-2",
    "azure/babbage",
    "azure/text-embedding-3-large",
    "azure/gpt-4o-realtime-preview",
    "azure/computer-use-preview",
    "azure/claude-opus-5-6-2026-02-01",
    "azure/gpt-6.3-astra-20260401",
    "azure/gpt-6.3-astra-ev3",
  ]) {
    assert.ok(!chatIds.includes(banned), `Expected non-chat/MAI/snapshot model ${banned} to be excluded`);
  }

  const workDir = await makeWorkDir("oss-catalog-");
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));

  const claudeHome = path.join(workDir, ".claude");
  await fs.mkdir(path.join(claudeHome, "projects"), { recursive: true });
  await fs.writeFile(
    path.join(claudeHome, "settings.json"),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${gwPort}`,
        ANTHROPIC_MODEL: "my-claude-gemini-4-hydrogen[1m]",
      },
      modelPicker: {
        options: [
          { value: "my-claude-gemini-4-carbon[1m]", label: "gemini-4-carbon (github-copilot) [1M]" },
          { value: "my-claude-gemini-4-hydrogen[1m]", label: "gemini-4-hydrogen (github-copilot) [1M]" },
          { value: "my-claude-mai-code-2[1m]", label: "mai-code-2 (github-copilot) [1M]" },
        ],
      },
    }),
    "utf8"
  );

  const codexHome = path.join(workDir, ".codex");
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(
    path.join(codexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", supported_reasoning_levels: ["low", "medium", "high"] },
        { slug: "gpt-6.2-sol-2026-04-01", display_name: "GPT-6.2 Sol Snapshot" },
        { slug: "mai-code-2", display_name: "MAI Code 2" },
        { slug: "text-embedding-3-large", display_name: "Embedding" },
      ],
    }),
    "utf8"
  );

  const copilotHome = path.join(workDir, ".copilot");
  await fs.mkdir(copilotHome, { recursive: true });

  const openclawHome = path.join(workDir, ".openclaw");
  await fs.mkdir(openclawHome, { recursive: true });
  await fs.writeFile(
    path.join(openclawHome, "openclaw.json"),
    JSON.stringify({
      agents: { defaults: { model: "github-copilot/gpt-6.2-sol" } },
      models: {
        providers: {
          "github-copilot": {
            models: [
              { id: "gpt-6.2-sol", name: "github-copilot/gpt-6.2-sol" },
              { id: "gpt-6.2-sol-2026-04-01", name: "github-copilot/gpt-6.2-sol-2026-04-01" },
              { id: "mai-code-2", name: "github-copilot/mai-code-2" },
            ],
          },
        },
      },
    }),
    "utf8"
  );

  const stateDir = path.join(workDir, "hub-state");
  const claudeAdapter = createClaudeAdapter({ config: { claudeHome, stateDir } });
  const codexAdapter = createCodexAdapter({ config: { codexHome, stateDir } });
  const copilotAdapter = createCopilotAdapter({
    config: { copilotHome, stateDir, copilotModelsUrl: `http://127.0.0.1:${gwPort}/v1/models` },
  });
  const openclawAdapter = createOpenClawAdapter({ config: { openclawHome, stateDir } });

  const [claudeModels, codexModels, copilotModels, openclawModels] = await Promise.all([
    claudeAdapter.listModels(),
    codexAdapter.listModels(),
    copilotAdapter.listModels(),
    openclawAdapter.listModels(),
  ]);

  assert.ok(claudeModels.some((m) => m.id === "my-claude-gemini-4-carbon[1m]" && m.displayName === "Gemini 4 Carbon (1M)"));
  assert.ok(claudeModels.some((m) => m.id === "azure/claude-opus-5-6" && m.displayName === "Azure · Claude Opus 5.6"));
  assert.ok(!claudeModels.some((m) => isMaiModel(m) || isNonChatGatewayModel(m)));

  assert.deepEqual(codexModels.map((m) => m.id), ["gpt-6.2-sol"]);
  assert.equal(codexModels[0].displayName, "GPT-6.2 Sol");

  assert.ok(copilotModels.some((m) => m.id === "gpt-6.2-sol"));
  assert.ok(!filterDispatchCatalog({ copilot: { models: copilotModels } }).copilot.models.some((m) => isMaiModel(m)));

  assert.deepEqual(openclawModels.map((m) => m.id), ["github-copilot/gpt-6.2-sol"]);
  assert.ok(openclawModels[0].displayName && !openclawModels[0].displayName.startsWith("github-copilot/"));
  assert.ok(
    formatHumanModelName("ollama/orcarouter/Qwen3.8-27B-Uncensored:iq4_xs").startsWith("Ollama · Qwen3.8-27B-Uncensored")
  );
});

test("Web UI has zero horizontal overflow or card-border text clipping at 375x812, 390x844, and 1280x880", {
  timeout: 90_000,
}, async (t) => {
  const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  try {
    await fs.access(chromePath);
  } catch {
    t.skip("Local Google Chrome binary not present; skipping headless Playwright layout audit");
    return;
  }

  const workDir = await makeWorkDir("ui-overflow-web-");
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));
  const stateDir = path.join(workDir, "state");
  const filesDir = path.join(workDir, "sample-project");
  await fs.mkdir(filesDir, { recursive: true });

  const now = Date.now();
  const longModelId = "provider_gateway/my-claude-gemini-long-context-preview[1m]";
  const ultraLongOllamaId = "ollama/orcarouter/Qwen3.8-27B-Uncensored-LongContext-Preview:iq4_xs";
  const mockClaudeModels = [
    {
      id: longModelId,
      name: "Provider Gateway · Gemini Preview (1M)",
      displayName: "Provider Gateway · Gemini Preview (1M)",
      label: "Provider Gateway · Gemini Preview (1M)",
      efforts: ["low", "medium", "high", "max"],
      defaultEffort: "high",
      default: true,
    },
    {
      id: "azure/claude-opus-5-6[1m]",
      name: "Azure · Claude Opus 5.6 (1M)",
      displayName: "Azure · Claude Opus 5.6 (1M)",
      label: "Azure · Claude Opus 5.6 (1M)",
      efforts: ["low", "medium", "high", "max"],
      defaultEffort: "high",
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: `my-claude-gpt-6.${idx}-extra-long-identifier[1m]`,
      name: `GPT-6.${idx} Extra (1M)`,
      displayName: `GPT-6.${idx} Extra (1M)`,
      label: `GPT-6.${idx} Extra (1M)`,
      efforts: ["low", "medium", "high", "max"],
      defaultEffort: "high",
    })),
  ];

  const sessionFixture = {
    id: "overflow-check-session",
    harness: "claude",
    title: "排查超长模型名称 provider_gateway/my-claude-gemini-long-context-preview[1m] 与窄屏卡片边框溢出回归验收",
    status: "completed",
    model: longModelId,
    reasoningEffort: "high",
    cwd: filesDir,
    projectName: "harness-hub-extremely-long-project-workspace-identifier",
    createdAtMs: now - 60_000,
    updatedAtMs: now,
  };

  const sessionDetailFixture = {
    session: sessionFixture,
    messages: [
      { id: "m1", role: "user", text: "请检查所有卡片边框与下拉模型名称是否超出圆角容器", createdAtMs: now - 30_000 },
      { id: "m2", role: "assistant", text: "已完成全部模型列表补齐与 CSS 边界收敛校验。", createdAtMs: now - 10_000 },
    ],
    artifacts: [],
    canReply: true,
  };

  const claudeDescriptor = {
    id: "claude",
    name: "Claude Code",
    category: "cli",
    available: true,
    running: true,
    remote: false,
    safeModes: ["plan", "default"],
    defaultMode: "default",
    reasoningEfforts: ["low", "medium", "high", "max"],
    supportsStreaming: true,
    supportsSessions: true,
  };

  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    authRequired: false,
    mdns: false,
    noMdns: true,
    localOnly: true,
    dataDir: stateDir,
    memoryDir: path.join(workDir, "memory"),
    workspaces: [filesDir],
    discovery: {
      discoverAll: async () => ({
        localHarnesses: [{ id: "claude", available: true, running: true }],
        lanPeers: [],
        host: { hostname: "localhost" },
      }),
      start() {},
      stop() {},
    },
    adapters: {
      getAdapter: (id) => (id === "claude" ? { getDescriptor: () => claudeDescriptor } : null),
      listAdapters: () => [claudeDescriptor],
      listModels: async () => ({ claude: mockClaudeModels }),
      listSessions: async () => [sessionFixture],
      getSessionDetail: async (harness, sid) =>
        harness === "claude" && sid === sessionFixture.id ? sessionDetailFixture : null,
    },
  });
  t.after(() => hub.close?.() || hub.stop?.());
  const baseUrl = hub.url;

  const pyScript = `
import json, sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
files_dir = sys.argv[2]
long_model_id = sys.argv[3]
ultra_long_ollama_id = sys.argv[4]
chrome_path = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

MOCK_ASSISTANT_THREAD = {
  "id": "ast-overflow-thread",
  "title": "验证超长路由胶囊与自定义派发下拉框不越界",
  "createdAtMs": 1710000000000,
  "updatedAtMs": 1710000050000,
  "linkedSessions": [],
  "turns": [
    {
      "id": "turn-1",
      "status": "awaiting_confirmation",
      "userText": "帮我检查所有页面的模型选择器和窄屏卡片文字溢出",
      "createdAtMs": 1710000010000,
      "routing": {
        "action": "new_session",
        "difficulty": "expert",
        "harness": "claude",
        "projectName": "very-long-project-directory-name-sample-workspace-harness-hub",
        "cwd": files_dir,
        "model": long_model_id,
        "reasoningEffort": "max",
        "reason": "测试超长模型 ID 胶囊在 375px 与 390px 下自动省略不撑破卡片",
      },
      "pendingPlan": {
        "harness": "claude",
        "cwd": files_dir,
        "model": long_model_id,
        "reasoningEffort": "high",
        "summary": "核查全部五个主标签页的盒模型边界",
      },
      "dispatches": [
        {
          "attempt": 1,
          "status": "completed",
          "harness": "openclaw",
          "sessionId": "oc-1",
          "projectName": "openclaw-long-agent-workspace",
          "model": ultra_long_ollama_id,
          "reasoningEffort": "high",
          "escalationReason": "超长升级原因文本用于验证胶囊省略号截断不会撑出边框之外",
          "summary": "已完成初轮核对",
        }
      ],
      "masterReply": "请确认派发方案或展开模型评分表检查排版。"
    }
  ]
}

BOUNDING_AUDIT_JS = """
() => {
  const issues = [];
  const docW = document.documentElement.scrollWidth;
  const winW = window.innerWidth;
  if (docW > winW + 1) {
    issues.push({ kind: "page-horizontal-overflow", scrollWidth: docW, innerWidth: winW });
  }
  const pairs = [
    [".composer-studio", ".composer-title-row, .active-harness-pill, .capability-bar, .composer-footer, .quick-starters"],
    [".capability-bar", ".cap-field"],
    [".cap-field", ".ui-select-trigger, .ui-select-label"],
    [".quick-starters", ".starter-chip"],
    [".followup-bar", ".chat-controls-bar, .followup-input-row"],
    [".ast-header", ".ast-header-left, #astMasterHealth"],
    [".ast-route-card", ".ast-pill, .ast-field, .ast-field .ui-select-block-btn"],
    [".ast-composer-wrap", ".ast-composer-box, #astComposerInput, #astBtnSend"],
    [".model-card", ".mn, .mm"],
    [".skill-card", ".sk-name, .status-pill"],
    [".sub-card", ".sub-card-account, .sub-status-pill"],
    [".probe-card", ".pv, .ps"],
    [".kb-entry-card", ".kb-pill, .kb-status-badge"],
  ];
  const isScrollableX = (el) => {
    const st = getComputedStyle(el);
    return st.overflowX === "auto" || st.overflowX === "scroll";
  };
  const hasScrollableAncestor = (el) => {
    let anc = el.parentElement;
    while (anc && anc !== document.body && anc !== document.documentElement) {
      if (isScrollableX(anc)) return true;
      anc = anc.parentElement;
    }
    return false;
  };
  for (const [parentSel, childSel] of pairs) {
    for (const parent of document.querySelectorAll(parentSel)) {
      const pr = parent.getBoundingClientRect();
      if (pr.width === 0 || pr.height === 0) continue;
      if (!hasScrollableAncestor(parent) && (pr.right > winW + 1.5 || pr.left < -1.5)) {
        issues.push({
          kind: "container-outside-viewport",
          selector: parentSel,
          left: Math.round(pr.left * 10) / 10,
          right: Math.round(pr.right * 10) / 10,
          winW,
        });
      }
      if (isScrollableX(parent)) continue;
      for (const child of parent.querySelectorAll(childSel)) {
        const cr = child.getBoundingClientRect();
        if (cr.width === 0 || cr.height === 0) continue;
        let anc = child.parentElement;
        let insideScroller = false;
        while (anc && anc !== parent) {
          if (isScrollableX(anc)) { insideScroller = true; break; }
          anc = anc.parentElement;
        }
        if (insideScroller) continue;
        if (cr.right > pr.right + 1.5 || cr.left < pr.left - 1.5) {
          issues.push({
            kind: "child-overflows-parent",
            parent: parentSel,
            child: child.tagName.toLowerCase() + (child.id ? "#" + child.id : "") + "." + Array.from(child.classList).join("."),
            childRect: [Math.round(cr.left * 10) / 10, Math.round(cr.right * 10) / 10],
            parentRect: [Math.round(pr.left * 10) / 10, Math.round(pr.right * 10) / 10],
          });
        }
      }
    }
  }
  return issues;
}
"""

results = []
with sync_playwright() as p:
  browser = p.chromium.launch(executable_path=chrome_path, headless=True)
  for (vw, vh) in [(375, 812), (390, 844), (1280, 880)]:
    ctx = browser.new_context(viewport={"width": vw, "height": vh}, service_workers="block")
    page = ctx.new_page()

    def intercept_assistant(route):
      url = route.request.url
      if "/api/assistant/state" in url:
        body = route.fetch().json()
        body["threads"] = [{
          "id": MOCK_ASSISTANT_THREAD["id"],
          "title": MOCK_ASSISTANT_THREAD["title"],
          "updatedAtMs": MOCK_ASSISTANT_THREAD["updatedAtMs"],
          "turnCount": 1,
          "lastStatus": "awaiting_confirmation",
        }]
        body["activeThread"] = MOCK_ASSISTANT_THREAD
        route.fulfill(json=body)
        return
      if "/api/overview" in url:
        body = route.fetch().json()
        models = body.get("models") or []
        models.insert(0, {
          "id": ultra_long_ollama_id,
          "displayName": "Ollama · Qwen3.8-27B-Uncensored",
          "context_window": 131072,
        })
        body["models"] = models
        route.fulfill(json=body)
        return
      route.continue_()

    page.route("**/*", intercept_assistant)

    # 1. Launchpad + claude selected + option-picker open
    page.goto(base_url + "/#/launchpad", wait_until="domcontentloaded")
    page.wait_for_selector(".composer-studio")
    page.wait_for_selector('.harness-card[data-harness="claude"]', timeout=8000)
    page.locator('.harness-card[data-harness="claude"]').first.click()
    page.wait_for_function("() => document.querySelectorAll('#capModel option').length > 2", timeout=5000)

    cap_model_label = page.locator("#capModel + .ui-select-trigger .ui-select-label").inner_text()
    assert "provider_gateway/my-claude-" not in cap_model_label, f"Raw model ID leaked into #capModel trigger: {cap_model_label}"

    page.locator("#capModel + .ui-select-trigger").click()
    page.wait_for_selector("#optionPickerSheet .op-item")
    sheet_rect = page.evaluate("() => { const r = document.getElementById('optionPickerSheet').getBoundingClientRect(); return { left: r.left, right: r.right, winW: window.innerWidth }; }")
    assert sheet_rect["left"] >= -1 and sheet_rect["right"] <= sheet_rect["winW"] + 1, f"Option picker overflow: {sheet_rect}"
    sub_count = page.locator("#optionPickerSheet .op-item-sub").count()
    assert sub_count >= 1, "Expected model picker items to show raw model ID subtitle"
    page.keyboard.press("Escape")
    page.wait_for_timeout(80)

    issues = page.evaluate(BOUNDING_AUDIT_JS)
    assert not issues, f"[{vw}x{vh} launchpad] overflow issues: {issues}"

    # 2. Open active session with long model ID
    page.goto(base_url + "/#/session/claude/overflow-check-session", wait_until="domcontentloaded")
    page.wait_for_selector("#followupForm #chatControlsBar .cap-field", timeout=8000)
    chat_model_label = page.locator("#chatModel + .ui-select-trigger .ui-select-label").inner_text()
    assert "provider_gateway/my-claude-" not in chat_model_label, f"Raw model ID leaked into #chatModel trigger: {chat_model_label}"
    issues = page.evaluate(BOUNDING_AUDIT_JS)
    assert not issues, f"[{vw}x{vh} session] overflow issues: {issues}"

    # 3. Unified Assistant + Override Form + Model Scores Panel open
    page.locator('.nav-tab[data-view="assistant"]').click()
    page.wait_for_selector("#astComposerInput", timeout=8000)
    page.wait_for_selector(".ast-route-card", timeout=8000)
    if vw <= 680:
      ta_box = page.locator("#astComposerInput").bounding_box()
      assert ta_box["width"] >= vw - 60, f"[{vw}x{vh}] #astComposerInput too narrow on mobile: {ta_box}"
      assert ta_box["height"] >= 28, f"[{vw}x{vh}] #astComposerInput vertically sliced on mobile: {ta_box}"

    page.locator("#astBtnModelScores").click()
    page.wait_for_selector("#astModelScoresPanel:not([hidden]) .ast-score-table", timeout=10000)
    panel_vs_vp = page.evaluate("""() => {
      const p = document.getElementById('astModelScoresPanel').getBoundingClientRect();
      const v = document.getElementById('astViewport').getBoundingClientRect();
      const ths = Array.from(document.querySelectorAll('.ast-score-table th')).map((th) => ({
        text: th.innerText.trim(),
        whiteSpace: getComputedStyle(th).whiteSpace,
      }));
      return { panelBottom: p.bottom, viewportTop: v.top, ths };
    }""")
    assert panel_vs_vp["panelBottom"] <= panel_vs_vp["viewportTop"] + 1.5, f"Score panel overlaps viewport: {panel_vs_vp}"
    for th in panel_vs_vp["ths"]:
      assert th["whiteSpace"] == "nowrap", f"Expected nowrap on score table header: {th}"
    issues = page.evaluate(BOUNDING_AUDIT_JS)
    assert not issues, f"[{vw}x{vh} assistant+scores] overflow issues: {issues}"

    # 4. Runtime / Subscriptions, Skills / Models, KB tabs
    for tab_name in ["runtime", "skills", "kb"]:
      page.locator(f'.nav-tab[data-view="{tab_name}"]').click()
      page.wait_for_timeout(200)
      issues = page.evaluate(BOUNDING_AUDIT_JS)
      assert not issues, f"[{vw}x{vh} {tab_name}] overflow issues: {issues}"

    results.append(f"{vw}x{vh}:ok")
    ctx.close()
  browser.close()

print(json.dumps({"ok": True, "checked": results}))
`;

  let stdout = "";
  try {
    const res = await execFileAsync(
      "python3",
      ["-c", pyScript, baseUrl, filesDir, longModelId, ultraLongOllamaId],
      {
        encoding: "utf8",
        timeout: 80_000,
        env: {
          ...process.env,
          NO_PROXY: "localhost,127.0.0.1,[::1],::1",
          no_proxy: "localhost,127.0.0.1,[::1],::1",
        },
      }
    );
    stdout = res.stdout;
  } catch (err) {
    assert.fail(
      `Playwright bounding-box check failed:\nSTDOUT:\n${err.stdout || ""}\nSTDERR:\n${err.stderr || err.message || ""}`
    );
  }
  const parsed = JSON.parse(stdout.trim().split("\n").pop());
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.checked, ["375x812:ok", "390x844:ok", "1280x880:ok"]);
});
