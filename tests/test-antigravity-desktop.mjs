import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAntigravityDesktopCatalog } from "../server/lib/antigravity-desktop.mjs";
import { createSkillsViewController } from "../web/skills-view.js";
import { getLang, setLang } from "../web/i18n.js";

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

  const containerEl = { innerHTML: "", addEventListener() {} };
  const view = createSkillsViewController({ containerEl, getModels: () => ({ antigravity: models }) });
  setLang("en");
  view.render();
  assert.match(containerEl.innerHTML, /0% remaining/);
  assert.match(containerEl.innerHTML, /Quota unavailable/);
  assert.doesNotMatch(containerEl.innerHTML, /data-launch-model-harness="antigravity"/);
  setLang("zh");
  view.render();
  assert.match(containerEl.innerHTML, /剩余配额 0%/);

  quotaFailure = true;
  assert.equal((await listModels())[0].quotaPct, null);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.path !== "/unexpected-redirect"));

  await fs.unlink(descriptor);
  assert.deepEqual(await listModels(), []);
  assert.equal(calls.length, 4);
});

test("the model catalog displays exact model capability estimates separately from quota", () => {
  const containerEl = { innerHTML: "", addEventListener() {} };
  const before = getLang();
  const modelId = "synthetic-model";
  const view = createSkillsViewController({
    containerEl,
    getAdapters: () => [{ id: "sample", name: "Sample", available: true }],
    getModels: () => ({ sample: [
      { id: modelId },
      { id: "synthetic-unrated" },
      { id: "synthetic-unmatched" },
    ] }),
    getModelScores: () => ({ version: 1, modelsByHarness: {
      sample: [
        { id: modelId, score: 87.25, source: "configured", dimensions: { coding: 0, reasoning: 92, longContext: 88, speed: 74 } },
        { id: "synthetic-unrated", score: null, source: "unrated" },
      ],
      elsewhere: [{ id: "synthetic-unmatched", score: 99, source: "heuristic" }],
    } }),
  });

  try {
    setLang("en");
    view.render();
    assert.match(containerEl.innerHTML, /Capability 87\.3\/100/);
    assert.match(containerEl.innerHTML, /Configured estimate/);
    assert.match(containerEl.innerHTML, /<dt>Coding<\/dt><dd>0<\/dd>/);
    assert.match(containerEl.innerHTML, /<dt>Long context<\/dt><dd>88<\/dd>/);
    assert.match(containerEl.innerHTML, /Capability unrated/);
    assert.doesNotMatch(containerEl.innerHTML, /Capability 99\/100/);
    assert.doesNotMatch(containerEl.innerHTML, /Capability 0\/100/);
    assert.doesNotMatch(containerEl.innerHTML, /% remaining/);

    setLang("zh");
    view.render();
    assert.match(containerEl.innerHTML, /能力评分 87\.3\/100/);
    assert.match(containerEl.innerHTML, /配置估分/);
    assert.match(containerEl.innerHTML, /能力未评分/);
  } finally {
    setLang(before);
  }
});
