import assert from "node:assert/strict";
import test from "node:test";
import { detectRequestedModel } from "../server/lib/assistant-routing-resilience.mjs";
import { allCatalogScores, filterDispatchCatalog, isMaiModel, resolveModelQuota, resolveModelScoringConfig } from "../server/lib/model-scoring.mjs";
import { buildDefaultEscalationBackup, pickBestModelForHarness, validateAndNormalizeRoutingDecision } from "../server/lib/unified-assistant.mjs";

const scoringConfig = resolveModelScoringConfig({ useFile: false });
const sol = { id: "gpt-6.2-sol", efforts: ["medium", "high"] };
const agyModels = ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "claude-opus-5-5", "claude-sonnet-5-5"]
  .map((id) => ({ id, efforts: ["medium", "high"], quotaPct: 100 }));
const capabilities = {
  antigravity: { defaultModel: agyModels[0].id, models: agyModels },
  codex: { defaultModel: sol.id, models: [sol] },
  copilot: { defaultModel: sol.id, models: [sol] },
};
const quotas = (geminiFiveHour, claudeFiveHour) => ({
  copilotRemainingPct: 55,
  antigravityGroups: [
    { label: "Gemini models", models: ["Gemini Carbon", "Gemini Neon", "Gemini Hydrogen"], weeklyPct: 75, fiveHourPct: geminiFiveHour },
    { label: "Claude / GPT models", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"], weeklyPct: 80, fiveHourPct: claudeFiveHour },
  ],
});

test("dispatch catalogs and fallback exclude known and future MAI aliases without relying on scoring configuration", () => {
  const excluded = ["mai-code-2-flash", "github-copilot/mai-code-1.1-flash", "MAI-experimental-internal-1p[1m]",
    "azure_us/MAI-Image-4-2030-01-03[1m]", "azure/gpt-4o-audio-mai", "my-claude-mai-code-9[1m]", "new-provider/mai.next"];
  for (const id of excluded) assert.equal(isMaiModel(id), true, id);
  assert.equal(isMaiModel("openai/explain-domain"), false);
  const modelCatalog = { codex: { defaultModel: excluded[0], models: [...excluded.map((id) => ({ id })), sol] } };
  assert.deepEqual(filterDispatchCatalog(modelCatalog).codex, { defaultModel: sol.id, models: [sol] });
  assert.deepEqual(allCatalogScores({ capabilities: modelCatalog, scoringConfig }).harnesses.codex.map((model) => model.modelId), [sol.id]);
  assert.equal(pickBestModelForHarness("codex", modelCatalog, "medium", { scoringConfig }).model, sol.id);
  assert.equal(buildDefaultEscalationBackup({ currentHarness: "codex", currentModel: excluded[0], currentEffort: "low",
    capabilities: modelCatalog, scoringConfig }).model, sol.id);
  assert.equal(detectRequestedModel("使用 azure_us/MAI-Image-4-2030-01-03[1m]"), excluded[3]);
  assert.equal(detectRequestedModel("不要用 mai-code-2-flash"), "");
});

test("Antigravity prefers a lighter eligible model while preserving the hard-task tier and explicit selection", () => {
  const route = (difficulty, quotaSnapshot, overrides = {}) => validateAndNormalizeRoutingDecision({
    rawDecision: { action: "create_session", harness: "antigravity", model: agyModels[0].id, difficulty },
    prompt: "处理样例工程并汇报处理结果。", explicitHarness: "antigravity", capabilities, quotaSnapshot, scoringConfig, ...overrides,
  });
  const typical = route("medium", quotas(70, 70));
  assert.equal(typical.model, "gemini-4-hydrogen");
  assert.equal(typical.modelScore.fiveHourRemainingPct, 70);
  assert.equal(typical.modelScore.tokenPrices, null);
  const hard = route("hard", quotas(70, 70));
  assert.equal(hard.model, "gemini-4-neon");
  assert.equal(hard.modelScore.tier, "tier1");
  assert.equal(route("medium", quotas(70, 70), { explicitModel: true }).model, agyModels[0].id);
});

test("Antigravity separates the 5h groups and never selects a cheaper model behind the breaker", () => {
  const quote = quotas(0, 100);
  const exhausted = resolveModelQuota({ harness: "antigravity", modelId: "gemini-4-hydrogen",
    modelObj: { quotaPct: 100, fiveHourQuotaPct: 100 }, quotaSnapshot: quote });
  assert.equal(exhausted.fiveHourRemainingPct, 0);
  assert.equal(exhausted.quotaBlocked, true);
  const onlyNative = resolveModelQuota({ harness: "antigravity", modelId: "gemini-4-hydrogen",
    modelObj: { quotaPct: 100, fiveHourQuotaPct: 4 } });
  assert.equal(onlyNative.quotaBlocked, true);
  const chosen = pickBestModelForHarness("antigravity", capabilities, "medium", { quotaSnapshot: quote, scoringConfig });
  assert.equal(chosen.model, "claude-sonnet-5-5");
  assert.equal(chosen.breakdown.fiveHourRemainingPct, 100);
  const cross = validateAndNormalizeRoutingDecision({
    rawDecision: { action: "create_session", harness: "antigravity", model: "gemini-4-carbon", difficulty: "hard" },
    prompt: "排查样例项目并发根因并验证多个模块。", capabilities, quotaSnapshot: quotas(12, 12), scoringConfig,
  });
  assert.equal(cross.harness, "antigravity");
  assert.equal(cross.modelScore.fiveHourRemainingPct, 12);
});
