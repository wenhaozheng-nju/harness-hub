import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createAntigravityDesktopCatalog } from "../server/lib/antigravity-desktop.mjs";
import { consoleOverview } from "../server/lib/console-protocol.mjs";

const appSource = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const skillsFnStart = appSource.indexOf("function renderSkillsView()");
const skillsFnEnd = appSource.indexOf("\nasync function openSkillModal(", skillsFnStart);

function renderModelsGrid({ modelsByHarness, modelScores = null }) {
  const overview = consoleOverview({
    adapters: [],
    models: modelsByHarness,
    resources: null,
    cron: null,
    subscriptions: null,
    activeRuns: [],
  });
  const els = {
    skillsSummaryBar: { innerHTML: "" },
    skillStatusFilter: { value: "all" },
    skillSearchInput: { value: "" },
    skillsGrid: { innerHTML: "" },
    modelsGrid: { innerHTML: "" },
  };
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  runInNewContext(appSource.slice(skillsFnStart, skillsFnEnd) + "\nrenderSkillsView();", {
    state: {
      skillsData: { summary: {}, skills: [] },
      overview,
      modelScores,
    },
    $: (id) => els[id],
    esc,
  });
  return els.modelsGrid.innerHTML;
}

test("Antigravity desktop catalog uses effective quota and never returns local credentials", async (t) => {
  const daemonDir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-hub-antigravity-"));
  t.after(() => fs.rm(daemonDir, { recursive: true, force: true }));
  let quotaFailure = false;
  const calls = [];
  const server = http.createServer((request, response) => {
    request.resume();
    calls.push({ path: request.url, method: request.method, token: request.headers["x-codeium-csrf-token"] });
    if (request.url.endsWith("/GetUserStatus")) {
      response.end(JSON.stringify({ userStatus: {
        email: "fixture@example.invalid",
        cascadeModelConfigData: { clientModelConfigs: [
          { modelId: "claude-example-high", label: "Claude Example (High)", privateField: "fixture-token" },
          { modelId: "other-example", label: "Other Example", quotaInfo: { remainingFraction: 1 } },
        ] },
      } }));
      return;
    }
    if (request.url.endsWith("/RetrieveUserQuotaSummary")) {
      if (quotaFailure) {
        response.writeHead(307, { Location: "/unexpected-redirect" });
        response.end();
        return;
      }
      response.end(JSON.stringify({ response: { groups: [{
        description: "Models within this group: Claude Example",
        buckets: [{ remainingFraction: 1 }, { remainingFraction: 0 }],
      }] } }));
      return;
    }
    response.writeHead(404).end();
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const descriptor = path.join(daemonDir, "hub_fixture.json");
  await fs.writeFile(descriptor, JSON.stringify({
    pid: process.pid,
    httpPort: server.address().port,
    csrfToken: "fixture-token",
    address: "http://example.invalid",
  }));
  const listModels = createAntigravityDesktopCatalog({ daemonDir });

  const [models, duplicate] = await Promise.all([listModels(), listModels()]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.method === "POST" && call.token === "fixture-token"));
  assert.deepEqual(models, [
    { id: "claude-example-high", label: "Claude Example (High)", provider: "antigravity", quotaPct: 0 },
    { id: "other-example", label: "Other Example", provider: "antigravity", quotaPct: null },
  ]);
  assert.deepEqual(duplicate, models);
  assert.ok(!JSON.stringify(models).includes("fixture-token"));
  assert.ok(!JSON.stringify(models).includes("fixture@example.invalid"));

  const html = renderModelsGrid({ modelsByHarness: { antigravity: models } });
  assert.match(html, /剩余配额 0%/);
  assert.match(html, /配额 暂无数据/);
  assert.doesNotMatch(html, /data-launch-model-harness="antigravity"/);

  quotaFailure = true;
  assert.equal((await listModels())[0].quotaPct, null);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.path !== "/unexpected-redirect"));

  await fs.unlink(descriptor);
  assert.deepEqual(await listModels(), []);
  assert.equal(calls.length, 4);
});

test("the model catalog displays exact model capability estimates separately from quota", () => {
  const modelId = "synthetic-model";
  const html = renderModelsGrid({
    modelsByHarness: {
      sample: [
        { id: modelId },
        { id: "synthetic-unrated" },
        { id: "synthetic-unmatched" },
      ],
    },
    modelScores: {
      version: 1,
      modelsByHarness: {
        sample: [
          { id: modelId, score: 87.25, source: "configured", dimensions: { coding: 0, reasoning: 92, longContext: 88, speed: 74 } },
          { id: "synthetic-unrated", score: null, source: "unrated" },
        ],
        elsewhere: [{ id: "synthetic-unmatched", score: 99, source: "heuristic" }],
      },
    },
  });

  assert.match(html, /能力评分 87\.3\/100 \(配置估分\)/);
  assert.match(html, /能力未评分/);
  assert.doesNotMatch(html, /能力评分 99\/100/);
  assert.doesNotMatch(html, /能力评分 0\/100/);
  assert.doesNotMatch(html, /剩余配额/);
});
