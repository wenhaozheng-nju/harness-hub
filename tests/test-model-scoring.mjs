import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../server/config.mjs";
import { resolveModelScoringConfig, scoreCatalogModel, scoreModel, summarizeModelScores } from "../server/lib/model-scoring.mjs";
import { buildHeuristicRoutingDecision, validateAndNormalizeRoutingDecision } from "../server/lib/unified-assistant.mjs";

test("capability scores share a scale across families and use task-specific weights", () => {
  const carbon = scoreModel("gemini", "gemini-4-carbon", "hard");
  const sol = scoreModel("codex", "gpt-6.2-sol", "hard");
  assert.ok(carbon.score > sol.score);
  assert.equal(carbon.source, "heuristic");
  assert.ok(scoreModel("gemini", "gemini-4-hydrogen", "simple").score >
    scoreModel("gemini", "gemini-4-carbon", "simple").score);
  assert.equal(scoreModel("codex", "unknown-model").score, null);
});

test("catalog retains source, dimensions, unavailable scores, and per-harness profiles", () => {
  const modelScoring = { profiles: {
    "codex:local-model": { coding: 95, reasoning: 92, longContext: 88, speed: 74 },
    "bad-input": { coding: "100", reasoning: 100, longContext: 100, speed: 100 },
  } };
  const cfg = loadConfig({ assistantModelScoring: modelScoring });
  const { version, modelsByHarness } = summarizeModelScores({
    codex: ["local-model", "bad-input", { id: "local-model" }],
    claude: ["local-model"],
  }, cfg.assistant.modelScoring);
  assert.equal(version, 1);
  assert.equal(modelsByHarness.codex.length, 2);
  assert.equal(modelsByHarness.codex[0].source, "configured");
  assert.equal(modelsByHarness.codex[0].dimensions.coding, 95);
  assert.equal(modelsByHarness.codex[1].source, "unrated");
  assert.equal(modelsByHarness.claude[0].score, null);
});

test("automatic routing uses capability after filtering for an available, capable harness", () => {
  const prompt = "Implement a fix for the concurrent integration test failure.";
  const adapters = [
    { id: "codex", available: true },
    { id: "copilot", available: true },
    { id: "claude", available: false },
  ];
  const modelsByHarness = {
    codex: [{ id: "gpt-6.2-sol" }],
    copilot: [{ id: "gemini-4-hydrogen" }, { id: "gemini-4-carbon" }],
    claude: [{ id: "configured-unavailable" }],
  };
  const modelScoring = { profiles: {
    "configured-unavailable": { coding: 100, reasoning: 100, longContext: 100, speed: 100 },
  } };
  const rawDecision = buildHeuristicRoutingDecision({ prompt, adapters, modelsByHarness, modelScoring });
  assert.equal(rawDecision.harness, "copilot");
  assert.equal(rawDecision.model, "gemini-4-carbon");
  const route = validateAndNormalizeRoutingDecision({ rawDecision, prompt, adapters, modelsByHarness, modelScoring });
  assert.equal(route.modelScore.id, route.model);
  assert.equal(route.modelScore.source, "heuristic");
});

test("automatic routing avoids depleted models while retaining unknown quota as eligible", () => {
  const prompt = "Implement a fix for the concurrent integration test failure.";
  const adapters = [{ id: "codex", available: true }, { id: "copilot", available: true }];
  const modelsByHarness = {
    codex: [{ id: "gpt-6.2-sol", quotaPct: null }],
    copilot: [{ id: "gemini-4-carbon", quotaPct: 0 }, { id: "gemini-4-neon", quotaPct: 5 }],
  };
  const rawDecision = buildHeuristicRoutingDecision({ prompt, adapters, modelsByHarness });
  assert.equal(rawDecision.harness, "codex");

  modelsByHarness.copilot[1].quotaPct = 25;
  const route = validateAndNormalizeRoutingDecision({
    rawDecision: { action: "create_session", difficulty: "hard", harness: "copilot", model: "gemini-4-carbon" },
    prompt, adapters, modelsByHarness,
  });
  assert.equal(route.model, "gemini-4-neon");
  assert.ok(route.guardrailAdjustments.some((entry) => /reported quota/.test(entry)));
});

test("routingPolicy.unroutable blocks bare models across harnesses while keeping explicit azure/ pool routable", () => {
  const policyCfg = resolveModelScoringConfig({
    useFile: false,
    overrides: { routingPolicy: { unroutable: ["gpt-6.2-astra"] } },
  });
  assert.equal(scoreCatalogModel({ harness: "codex", modelId: "gpt-6.2-astra", scoringConfig: policyCfg }).unroutable, true);
  assert.equal(scoreCatalogModel({ harness: "copilot", modelId: "gpt-6.2-astra", scoringConfig: policyCfg }).unroutable, true);
  assert.equal(scoreCatalogModel({ harness: "codex", modelId: "azure/gpt-6.2-astra", scoringConfig: policyCfg }).unroutable, false);
});
