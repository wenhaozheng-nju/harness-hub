const DIMENSIONS = ["coding", "reasoning", "longContext", "speed"];
const QUOTA_FLOOR_PCT = 5;

const WEIGHTS = {
  simple: [0.18, 0.18, 0.12, 0.52],
  medium: [0.32, 0.28, 0.18, 0.22],
  hard: [0.37, 0.34, 0.20, 0.09],
  expert: [0.38, 0.38, 0.20, 0.04],
};

// Advisory routing defaults. They are not measurements of an installed provider.
const PROFILES = {
  "gpt-6.2-sol": [95, 93, 90, 80],
  "gemini-4-carbon": [95, 95, 97, 78],
  "gemini-4-neon": [92, 93, 95, 75],
  "gemini-4-hydrogen": [82, 82, 88, 95],
  "gpt-5-codex": [94, 91, 88, 76],
  "gpt-5": [92, 92, 88, 76],
  "gpt-4.1": [89, 86, 92, 79],
  "claude-opus-5-5": [96, 95, 91, 74],
  "claude-sonnet-5-5": [88, 87, 88, 86],
  "gpt-6.2-astra": [93, 94, 91, 76],
  "grok-4.7": [89, 90, 88, 82],
  "mai-code-2.1": [93, 93, 90, 86],
  "mai-code-2": [90, 88, 86, 84],
  "gemini-2.5-pro": [91, 94, 96, 73],
  "gemini-2.5-flash": [76, 78, 85, 96],
};

function modelKey(id) {
  return String(id || "").trim().toLowerCase()
    .replace(/^(?:openai|anthropic|google|github-copilot|copilot|azure)[/:]/, "")
    .replace(/\[1m\]$/, "")
    .replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

function inferProfile(key) {
  if (Object.hasOwn(PROFILES, key)) return PROFILES[key];
  if (/^(?:claude-(?:[\d.]+-)?)?opus(?:-|$)/.test(key)) return [94, 94, 89, 72];
  if (/^(?:claude-(?:[\d.]+-)?)?sonnet(?:-|$)/.test(key)) return [87, 86, 86, 83];
  if (/^(?:claude-(?:[\d.]+-)?)?haiku(?:-|$)/.test(key)) return [67, 67, 73, 97];
  if (/^(?:gpt-[456]|o[134])(?:[-.]|$)/.test(key)) {
    return /(?:mini|nano|luna)(?:-|$)/.test(key) ? [70, 71, 78, 95] : [89, 90, 89, 79];
  }
  if (/^gemini-(?:\d|pro|flash)/.test(key)) {
    if (/(?:flash|argon|lite)(?:-|$)/.test(key)) return [72, 74, 82, 96];
    if (/pro(?:-|$)/.test(key)) return [90, 93, 95, 75];
  }
  if (/^(?:deepseek-r1|qwen3-coder)(?::|-|$)/.test(key)) return [90, 91, 88, 76];
  return null;
}

function configuredProfile(config, harness, id, key) {
  const profiles = config?.profiles;
  if (!profiles || typeof profiles !== "object") return null;
  for (const name of [harness + ":" + id, harness + ":" + key, id, key]) {
    if (!Object.hasOwn(profiles, name)) continue;
    const row = profiles[name];
    const values = DIMENSIONS.map((dimension) => row?.[dimension]);
    if (values.every((value) => Number.isFinite(value) && value >= 0 && value <= 100)) return values;
  }
  return null;
}

export function scoreModel(harness, modelId, difficulty = "hard", config = null) {
  const id = String(modelId || "").trim();
  const key = modelKey(id);
  const configured = configuredProfile(config, harness, id, key);
  const values = configured || inferProfile(key);
  if (!values) return { id, score: null, source: "unrated", rating: null, dimensions: null };
  const weights = Object.hasOwn(WEIGHTS, difficulty) ? WEIGHTS[difficulty] : WEIGHTS.hard;
  const score = Math.round(values.reduce((sum, value, index) => sum + value * weights[index], 0) * 10) / 10;
  const intrinsic = values.reduce((sum, value, index) => sum + value * WEIGHTS.expert[index], 0);
  return {
    id,
    score,
    source: configured ? "configured" : "heuristic",
    rating: intrinsic >= 88 ? "tier1" : intrinsic >= 77 ? "tier2" : "tier3",
    dimensions: Object.fromEntries(DIMENSIONS.map((dimension, index) => [dimension, values[index]])),
  };
}

export function rankModelsByCapability(harness, models, difficulty, config) {
  return models.map((model) => ({ model, modelScore: scoreModel(harness, model.id, difficulty, config) }))
    .sort((a, b) => (b.modelScore.score ?? -1) - (a.modelScore.score ?? -1));
}

export function isModelQuotaExhausted(model) {
  const remaining = model?.quotaPct;
  return Number.isFinite(remaining) && remaining >= 0 && remaining <= QUOTA_FLOOR_PCT;
}

export function summarizeModelScores(modelsByHarness, config) {
  const entries = Object.entries(modelsByHarness || {}).filter(([, models]) => Array.isArray(models));
  return {
    version: 1,
    modelsByHarness: Object.fromEntries(entries.map(([harness, models]) => {
      const ids = new Set(models.map((model) => typeof model === "string" ? model : model?.id).filter(Boolean));
      return [harness, rankModelsByCapability(harness, [...ids].map((id) => ({ id })), "hard", config)
        .map(({ modelScore }) => modelScore)];
    })),
  };
}
