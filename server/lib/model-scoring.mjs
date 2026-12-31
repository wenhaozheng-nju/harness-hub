import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MODEL_SCORING_FILE =
  process.env.HARNESS_HUB_MODEL_SCORING_FILE ||
  path.join(os.homedir(), ".harness-hub", "model-scoring.json");

export const DEFAULT_QUOTA_BREAKER_PCT = 5;
export const COPILOT_ABUNDANT_PCT = 60;
export const ANTIGRAVITY_LOW_PCT = 40;
export const ANTIGRAVITY_RESERVE_PCT = 65;

export function isMaiModel(model) {
  return [typeof model === "object" ? model?.id : model, model?.shortId].some((id) => {
    const name = String(id || "").trim().toLowerCase().split(/[/:]/).at(-1)
      .replace(/^my-claude-/, "").replace(/\[1m\]$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
    return /^mai(?:$|[-_.\s])|[-_.\s]mai$/.test(name);
  });
}

export function assertDispatchModelAllowed(model) {
  if (isMaiModel(model)) {
    throw Object.assign(new Error("MAI 系列已设为不可派发，任务尚未提交。"), { statusCode: 422, submissionNotStarted: true });
  }
}

export function filterDispatchCatalog(capabilities) {
  if (!capabilities || typeof capabilities !== "object") return {};
  return Object.fromEntries(Object.entries(capabilities).map(([harness, cap]) => {
    if (Array.isArray(cap)) {
      return [harness, cap.filter((model) => !isMaiModel(model))];
    }
    if (!cap || typeof cap !== "object") return [harness, cap];
    return [harness, {
      ...cap,
      ...(Array.isArray(cap.models) ? { models: cap.models.filter((model) => !isMaiModel(model)) } : {}),
      ...(isMaiModel(cap.defaultModel) ? { defaultModel: cap.models?.find((model) => !isMaiModel(model))?.id || "" } : {}),
    }];
  }));
}

export const DEFAULT_TIER_THRESHOLDS = Object.freeze({
  tier1: 88,
  tier2: 77,
});

export const DEFAULT_HARNESS_COMPAT_ADJUSTMENTS = Object.freeze({
  codex: Object.freeze({
    "gemini-4-carbon": -5,
  }),
});

export const VALID_DIFFICULTIES = Object.freeze(["simple", "medium", "hard", "expert"]);
const DIMENSIONS = ["coding", "reasoning", "longContext", "speed"];
const CAPABILITY_DIMENSIONS = Object.freeze(["coding", "reasoning", "longContext", "speed"]);
const ALL_DIMENSIONS = Object.freeze(["coding", "reasoning", "longContext", "speed", "quota"]);
const QUOTA_FLOOR_PCT = 5;

export const DEFAULT_DIFFICULTY_WEIGHTS = Object.freeze({
  expert: Object.freeze({ coding: 0.34, reasoning: 0.34, longContext: 0.18, speed: 0.03, quota: 0.11 }),
  hard: Object.freeze({ coding: 0.34, reasoning: 0.30, longContext: 0.18, speed: 0.04, quota: 0.14 }),
  medium: Object.freeze({ coding: 0.30, reasoning: 0.28, longContext: 0.18, speed: 0.08, quota: 0.16 }),
  simple: Object.freeze({ coding: 0.14, reasoning: 0.14, longContext: 0.10, speed: 0.42, quota: 0.20 }),
});

export const DEFAULT_COST_WEIGHTS = Object.freeze({ simple: 0.20, medium: 0.08, hard: 0.04, expert: 0.02 });
const COST_REFERENCE = 0.0004;
const CHEAP_BLENDED_COST = 0.0003;
const ALL_HARNESSES = ["codex", "copilot", "antigravity", "openclaw", "claude", "claude-mac", "gemini", "muse", "ollama", "demo"];
const MODEL_TIE_BANDS = Object.freeze({ simple: 0.5, medium: 1.5, hard: 1, expert: 0.5 });
const QUOTA_TIE_GAP = 10;
const GEMINI_APP_UNROUTABLE_HARNESSES = Object.freeze(["copilot", "openclaw", "claude", "claude-mac"]);

export const DEFAULT_MODEL_PROFILES = Object.freeze({
  "gemini-4-carbon": Object.freeze({ family: "gemini", coding: 95, reasoning: 95, longContext: 97, speed: 78 }),
  "claude-opus-5-5": Object.freeze({ family: "claude", coding: 96, reasoning: 95, longContext: 91, speed: 74 }),
  "claude-opus-5-5-fast": Object.freeze({ family: "claude", coding: 94, reasoning: 93, longContext: 90, speed: 86 }),
  "claude-opus-5": Object.freeze({ family: "claude", coding: 93, reasoning: 92, longContext: 90, speed: 75 }),
  "gpt-6.3-astra": Object.freeze({ family: "openai", coding: 96, reasoning: 96, longContext: 92, speed: 77 }),
  "gpt-6.2-sol": Object.freeze({ family: "openai", coding: 95, reasoning: 93, longContext: 90, speed: 80 }),
  "gpt-6.2-astra": Object.freeze({ family: "openai", coding: 93, reasoning: 94, longContext: 91, speed: 76 }),
  "gemini-4-neon": Object.freeze({ family: "gemini", coding: 92, reasoning: 93, longContext: 95, speed: 75 }),
  "gemini-pro-orchestrator": Object.freeze({ family: "gemini", coding: 93, reasoning: 93, longContext: 95, speed: 74 }),
  "gemini-pro-orchestrator-neon": Object.freeze({ family: "gemini", coding: 91, reasoning: 93, longContext: 94, speed: 74 }),
  "gemini-app-neon": Object.freeze({ family: "gemini", coding: 90, reasoning: 92, longContext: 94, speed: 75, unroutableHarnesses: GEMINI_APP_UNROUTABLE_HARNESSES }),
  "grok-4.7": Object.freeze({ family: "xai", coding: 89, reasoning: 90, longContext: 88, speed: 82 }),
  "mai-code-2.1": Object.freeze({ family: "mai", coding: 93, reasoning: 93, longContext: 90, speed: 86 }),
  "mai-code-2": Object.freeze({ family: "mai", coding: 90, reasoning: 88, longContext: 86, speed: 84 }),
  "gemini-pro": Object.freeze({ family: "gemini", coding: 85, reasoning: 91, longContext: 94, speed: 78 }),
  "gemini-thinking": Object.freeze({ family: "gemini", coding: 85, reasoning: 91, longContext: 91, speed: 82 }),
  "muse-auto": Object.freeze({ family: "muse", coding: 85, reasoning: 91, longContext: 92, speed: 74 }),
  "claude-sonnet-5-5": Object.freeze({ family: "claude", coding: 88, reasoning: 87, longContext: 88, speed: 86 }),
  "claude-sonnet-5": Object.freeze({ family: "claude", coding: 86, reasoning: 85, longContext: 86, speed: 85 }),
  "gpt-6.1-sol": Object.freeze({ family: "openai", coding: 87, reasoning: 86, longContext: 86, speed: 84 }),
  "gpt-6.1-terra": Object.freeze({ family: "openai", coding: 85, reasoning: 86, longContext: 86, speed: 83 }),
  "gpt-6-astra": Object.freeze({ family: "openai", coding: 85, reasoning: 86, longContext: 85, speed: 81 }),
  "gpt-6-sol": Object.freeze({ family: "openai", coding: 84, reasoning: 83, longContext: 84, speed: 84 }),
  "gemini-helium": Object.freeze({ family: "gemini", coding: 88, reasoning: 89, longContext: 92, speed: 94 }),
  "gemini-4-helium": Object.freeze({ family: "gemini", coding: 88, reasoning: 89, longContext: 92, speed: 94 }),
  "gemini-app-helium": Object.freeze({ family: "gemini", coding: 86, reasoning: 87, longContext: 90, speed: 94, unroutableHarnesses: GEMINI_APP_UNROUTABLE_HARNESSES }),
  "gemini-4-hydrogen": Object.freeze({ family: "gemini", coding: 82, reasoning: 82, longContext: 88, speed: 95 }),
  "gemini-app-hydrogen": Object.freeze({ family: "gemini", coding: 80, reasoning: 81, longContext: 86, speed: 95, unroutableHarnesses: GEMINI_APP_UNROUTABLE_HARNESSES }),
  "grok-4.6": Object.freeze({ family: "xai", coding: 81, reasoning: 82, longContext: 83, speed: 86 }),
  "gpt-5.6-sol": Object.freeze({ family: "openai", coding: 80, reasoning: 79, longContext: 80, speed: 85 }),
  "gpt-5.6-terra": Object.freeze({ family: "openai", coding: 79, reasoning: 80, longContext: 80, speed: 83 }),
  "gpt-5.3-codex": Object.freeze({ family: "openai", coding: 80, reasoning: 78, longContext: 79, speed: 85 }),
  "gpt-5.5": Object.freeze({ family: "openai", coding: 79, reasoning: 78, longContext: 80, speed: 84 }),
  "gpt-oss-120b-medium": Object.freeze({ family: "oss", coding: 75, reasoning: 76, longContext: 78, speed: 82 }),
  "gemini-app-auto": Object.freeze({ family: "gemini", coding: 75, reasoning: 76, longContext: 80, speed: 88, unroutableHarnesses: GEMINI_APP_UNROUTABLE_HARNESSES }),
  "gemini-auto": Object.freeze({ family: "gemini", coding: 73, reasoning: 74, longContext: 78, speed: 88 }),
  auto: Object.freeze({ family: "auto", coding: 73, reasoning: 74, longContext: 78, speed: 88 }),
  "gpt-6-luna": Object.freeze({ family: "openai", coding: 72, reasoning: 72, longContext: 78, speed: 96 }),
  "gpt-5.6-sol-fast": Object.freeze({ family: "openai", coding: 73, reasoning: 71, longContext: 76, speed: 95 }),
  "gemini-pro-orchestrator-argon": Object.freeze({ family: "gemini", coding: 71, reasoning: 72, longContext: 82, speed: 94 }),
  "gemini-4-argon": Object.freeze({ family: "gemini", coding: 70, reasoning: 71, longContext: 82, speed: 95 }),
  "claude-haiku-5-5": Object.freeze({ family: "claude", coding: 71, reasoning: 70, longContext: 78, speed: 96 }),
  "gpt-5.6-luna": Object.freeze({ family: "openai", coding: 70, reasoning: 70, longContext: 76, speed: 96 }),
  "gemini-fast": Object.freeze({ family: "gemini", coding: 65, reasoning: 68, longContext: 78, speed: 96 }),
  "mai-code-2-flash": Object.freeze({ family: "mai", coding: 68, reasoning: 66, longContext: 74, speed: 97 }),
  "gemini-3.8-flash": Object.freeze({ family: "gemini", coding: 66, reasoning: 65, longContext: 76, speed: 97 }),
  "mai-code-1.1-flash": Object.freeze({ family: "mai", coding: 63, reasoning: 62, longContext: 72, speed: 97 }),
});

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
  "gemini-helium": [88, 89, 92, 94],
  "gemini-4-helium": [88, 89, 92, 94],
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

const fileOverrideCache = new Map();
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeOwnGet(obj, key) {
  if (!obj || typeof obj !== "object" || typeof key !== "string" || !key || UNSAFE_KEYS.has(key)) {
    return undefined;
  }
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function configNumber(value) {
  if (value == null || typeof value === "boolean" || (typeof value === "string" && !value.trim())) return NaN;
  return Number(value);
}

function normalizeDifficulty(difficulty) {
  const d = String(difficulty || "").toLowerCase();
  return VALID_DIFFICULTIES.includes(d) ? d : "medium";
}

function normalizeWeightRow(raw, fallback) {
  const merged = {};
  let sum = 0;
  for (const dim of ALL_DIMENSIONS) {
    const candidate = configNumber(raw?.[dim]);
    const val = Number.isFinite(candidate) && candidate >= 0 ? candidate : fallback[dim];
    merged[dim] = val;
    sum += val;
  }
  if (sum <= 0) return { ...fallback };
  const normalized = {};
  for (const dim of ALL_DIMENSIONS) {
    normalized[dim] = Number((merged[dim] / sum).toFixed(4));
  }
  return normalized;
}

export function normalizeTokenPrices(raw) {
  if (!raw || typeof raw !== "object") return null;
  const number = (values) => {
    for (const value of values) {
      if (value == null || typeof value === "boolean" || (typeof value === "string" && !value.trim())) continue;
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return null;
  };
  const input = number([raw.input, raw.input_price, raw.inputPrice]);
  const output = number([raw.output, raw.output_price, raw.outputPrice]);
  if (input == null || output == null) return null;
  return { input, output };
}

export function catalogModelMetadata(model) {
  const prices = model?.billing?.token_prices;
  const batch = prices?.batch_size == null || typeof prices.batch_size === "boolean" ? NaN : Number(prices.batch_size);
  const billingPrice = normalizeTokenPrices(prices?.default);
  const explicitPrice = normalizeTokenPrices(model?.tokenPrices || model?.cost);
  const price = Number.isFinite(batch) && batch > 0 && billingPrice
    ? { input: billingPrice.input / batch, output: billingPrice.output / batch }
    : explicitPrice;
  const toolCalls = model?.capabilities?.supports?.tool_calls ?? model?.supportsToolCalls;
  const contextWindow = model?.capabilities?.limits?.max_context_window_tokens ?? model?.contextWindow;
  const providerEfforts = model?.capabilities?.supports?.reasoning_effort ?? model?.reasoning_efforts ?? model?.providerEfforts;
  const filteredProviderEfforts = Array.isArray(providerEfforts)
    ? providerEfforts.filter((item) => typeof item === "string" && item.trim())
    : [];
  return {
    ...(typeof toolCalls === "boolean" ? { supportsToolCalls: toolCalls } : {}),
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(filteredProviderEfforts.length ? { providerEfforts: filteredProviderEfforts } : {}),
    ...(price ? { tokenPrices: price } : {}),
  };
}

function modelCost(entry) {
  const price = normalizeTokenPrices(entry?.tokenPrices);
  if (!price) return { costScore: null, costBasis: "unknown", blendedCost: null, cheap: false };
  const blendedCost = (price.input * 3 + price.output) / 4;
  return {
    costScore: round1(100 / (1 + blendedCost / COST_REFERENCE)),
    costBasis: "token_prices",
    blendedCost,
    cheap: blendedCost <= CHEAP_BLENDED_COST + Number.EPSILON,
  };
}

export function normalizeModelKey(modelId) {
  const raw = String(modelId || "").trim();
  const lower = raw.toLowerCase();
  const isAzurePool = lower.startsWith("azure/") || lower.startsWith("azure_us/");
  const isGeminiAppPool = lower.startsWith("gemini_app/") || lower.startsWith("gemini-app:") ||
    /^gemini-app-(?:neon|hydrogen|auto)(?:-|$)/.test(lower);
  const has1mContext = /\[1m\]/i.test(lower);

  let stripped = lower
    .replace(/^(?:github-copilot|azure_us|azure|gemini_app|openai|anthropic|google)\//, "")
    .replace(/^(?:gemini-app|copilot):/, "")
    .replace(/^my-claude-/, "")
    .replace(/\[1m\]$/i, "")
    .trim();

  const desktopAliasMap = {
    "claude-gm-4-carbon": "gemini-4-carbon",
    "claude-gm-4-neon": "gemini-4-neon",
    "claude-gm-4-hydrogen": "gemini-4-hydrogen",
    "claude-gk-4-7": "grok-4.7",
    "claude-oa-6-2-sol": "gpt-6.2-sol",
    "claude-oa-6-1-sol": "gpt-6.1-sol",
    "claude-oa-6-1-terra": "gpt-6.1-terra",
    "claude-oa-6-sol": "gpt-6-sol",
    "claude-oa-6-luna": "gpt-6-luna",
    "claude-oa-5-6-sol": "gpt-5.6-sol",
    "claude-oa-5-6-luna": "gpt-5.6-luna",
    "claude-cx-5-3": "gpt-5.3-codex",
  };
  if (Object.hasOwn(desktopAliasMap, stripped)) stripped = desktopAliasMap[stripped];

  let canonical = stripped;
  if (!Object.hasOwn(DEFAULT_MODEL_PROFILES, canonical)) {
    const withoutDate = canonical.replace(/-\d{4}-\d{2}-\d{2}$/, "");
    if (Object.hasOwn(DEFAULT_MODEL_PROFILES, withoutDate)) {
      canonical = withoutDate;
    } else {
      const withoutRegion = withoutDate.replace(/-(?:eu|us)$/, "");
      if (Object.hasOwn(DEFAULT_MODEL_PROFILES, withoutRegion)) {
        canonical = withoutRegion;
      } else {
        const withoutRev = withoutRegion.replace(/-\d+$/, "");
        if (Object.hasOwn(DEFAULT_MODEL_PROFILES, withoutRev)) {
          canonical = withoutRev;
        }
      }
    }
  }

  return {
    raw,
    canonical,
    has1mContext,
    isAzurePool,
    isGeminiAppPool,
  };
}

function inferFamily(canonicalId) {
  const id = String(canonicalId || "").toLowerCase();
  if (id.includes("gemini")) return "gemini";
  if (id.includes("claude") || id.includes("opus") || id.includes("sonnet") || id.includes("haiku")) return "claude";
  if (id.includes("gpt") || /^o[134](?:-|$)/.test(id)) return "openai";
  if (id.includes("grok")) return "xai";
  if (id.includes("mai-")) return "mai";
  if (id.includes("muse")) return "muse";
  return "other";
}

function inferFallbackProfile(canonicalId, harness = "") {
  const id = String(canonicalId || "").toLowerCase();
  if (!id) {
    return { family: "unknown", coding: 80, reasoning: 80, longContext: 80, speed: 80 };
  }
  if (harness === "muse" && id.includes("muse")) {
    return DEFAULT_MODEL_PROFILES["muse-auto"];
  }
  if (/(?:^|[:/\-_])free\b|(?:^|[-_])(?:7b|8b|14b|20b|30b|32b)\b/.test(id) && !/opus|carbon|neon|gpt-6\.2|sonnet/.test(id)) {
    return { family: inferFamily(id), coding: 66, reasoning: 66, longContext: 74, speed: 92 };
  }
  if (/flash|luna|argon|mini|haiku|fast|nano|lite|auto$/.test(id) && !/opus|carbon|neon|gpt-6\.2|sonnet/.test(id)) {
    return { family: inferFamily(id), coding: 68, reasoning: 68, longContext: 76, speed: 95 };
  }
  if (/opus|carbon|gpt-6\.3-astra|gpt-6\.2-sol|gpt-6\.2-astra|gemini-4-neon|orchestrator-neon/.test(id)) {
    return { family: inferFamily(id), coding: 92, reasoning: 92, longContext: 91, speed: 77 };
  }
  if (/grok-4\.7|mai-code-2|gemini-pro|gemini-thinking/.test(id)) {
    return { family: inferFamily(id), coding: 88, reasoning: 89, longContext: 88, speed: 81 };
  }
  if (/helium/.test(id)) {
    return { family: inferFamily(id), coding: 88, reasoning: 89, longContext: 92, speed: 94 };
  }
  if (/sonnet|gpt-6\.1|gpt-6|hydrogen|grok-4\.6|deepseek-v4-pro|kimi-k3/.test(id)) {
    return { family: inferFamily(id), coding: 84, reasoning: 84, longContext: 85, speed: 85 };
  }
  return { family: inferFamily(id), coding: 80, reasoning: 80, longContext: 80, speed: 82 };
}

export function sanitizeScoringOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};

  if (raw.quotaBreakerPct !== undefined) {
    const pct = configNumber(raw.quotaBreakerPct);
    if (Number.isFinite(pct)) out.quotaBreakerPct = clamp(pct, 0, 50);
  }

  if (raw.tierThresholds && typeof raw.tierThresholds === "object" && !Array.isArray(raw.tierThresholds)) {
    const t = {};
    const t1 = configNumber(raw.tierThresholds.tier1);
    const t2 = configNumber(raw.tierThresholds.tier2);
    if (Number.isFinite(t1)) t.tier1 = clamp(t1, 50, 99);
    if (Number.isFinite(t2)) t.tier2 = clamp(t2, 30, 95);
    if (Object.keys(t).length) out.tierThresholds = t;
  }

  if (raw.weights && typeof raw.weights === "object" && !Array.isArray(raw.weights)) {
    const w = {};
    for (const diff of VALID_DIFFICULTIES) {
      const row = raw.weights[diff];
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const cleanRow = {};
      for (const dim of ALL_DIMENSIONS) {
        const v = configNumber(row[dim]);
        if (Number.isFinite(v) && v >= 0 && v <= 100) cleanRow[dim] = v;
      }
      if (Object.keys(cleanRow).length) w[diff] = cleanRow;
    }
    if (Object.keys(w).length) out.weights = w;
  }

  if (raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)) {
    const profiles = Object.create(null);
    for (const [k, v] of Object.entries(raw.profiles)) {
      if (UNSAFE_KEYS.has(k) || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const key = normalizeModelKey(k).canonical;
      if (!key || UNSAFE_KEYS.has(key)) continue;
      const cleanProf = {};
      if (typeof v.family === "string" && v.family.trim()) cleanProf.family = v.family.trim().slice(0, 24);
      for (const dim of CAPABILITY_DIMENSIONS) {
        if (v[dim] == null) continue;
        const num = configNumber(v[dim]);
        if (Number.isFinite(num)) cleanProf[dim] = clamp(num, 0, 100);
      }
      if (Array.isArray(v.unroutableHarnesses)) cleanProf.unroutableHarnesses = v.unroutableHarnesses.filter((h) => ALL_HARNESSES.includes(h));
      if (Object.keys(cleanProf).length) profiles[key] = cleanProf;
    }
    if (Object.keys(profiles).length) out.profiles = profiles;
  }

  if (raw.modelAdjustments && typeof raw.modelAdjustments === "object" && !Array.isArray(raw.modelAdjustments)) {
    const adj = Object.create(null);
    for (const [k, v] of Object.entries(raw.modelAdjustments)) {
      if (UNSAFE_KEYS.has(k)) continue;
      const key = normalizeModelKey(k).canonical;
      const num = configNumber(v);
      if (key && !UNSAFE_KEYS.has(key) && Number.isFinite(num)) adj[key] = clamp(num, -25, 25);
    }
    if (Object.keys(adj).length) out.modelAdjustments = adj;
  }

  if (Array.isArray(raw.routingPolicy?.unroutable)) {
    const unroutableModels = [...new Set(
      raw.routingPolicy.unroutable
        .map((item) => String(item || "").trim().toLowerCase())
        .filter((item) => item && !UNSAFE_KEYS.has(item))
    )];
    if (unroutableModels.length) out.unroutableModels = unroutableModels;
  }

  return Object.keys(out).length ? out : null;
}

export function loadScoringFileOverrides(filePath = DEFAULT_MODEL_SCORING_FILE) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) {
      fileOverrideCache.delete(filePath);
      return null;
    }
    const stat = fs.statSync(filePath);
    const cached = fileOverrideCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    if (stat.size > 512 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const clean = sanitizeScoringOverrides(parsed);
    fileOverrideCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data: clean });
    return clean;
  } catch {
    return null;
  }
}

export function resolveModelScoringConfig({
  overrides = null,
  preferenceOverrides = null,
  configFile = DEFAULT_MODEL_SCORING_FILE,
  useFile = true,
} = {}) {
  const fileOv = useFile ? loadScoringFileOverrides(configFile) : null;
  const prefOv = sanitizeScoringOverrides(preferenceOverrides);
  const directOv = sanitizeScoringOverrides(overrides);

  const layers = [fileOv, prefOv, directOv].filter(Boolean);

  let quotaBreakerPct = DEFAULT_QUOTA_BREAKER_PCT;
  let tier1 = DEFAULT_TIER_THRESHOLDS.tier1;
  let tier2 = DEFAULT_TIER_THRESHOLDS.tier2;

  const weights = {};
  for (const diff of VALID_DIFFICULTIES) {
    weights[diff] = { ...DEFAULT_DIFFICULTY_WEIGHTS[diff] };
  }

  const profiles = Object.create(null);
  for (const [k, v] of Object.entries(DEFAULT_MODEL_PROFILES)) {
    profiles[k] = { ...v };
  }

  const modelAdjustments = Object.create(null);
  const unroutableModels = new Set();

  for (const layer of layers) {
    if (typeof layer.quotaBreakerPct === "number") {
      quotaBreakerPct = layer.quotaBreakerPct;
    }
    if (layer.tierThresholds) {
      if (typeof layer.tierThresholds.tier1 === "number") tier1 = layer.tierThresholds.tier1;
      if (typeof layer.tierThresholds.tier2 === "number") tier2 = layer.tierThresholds.tier2;
    }
    if (layer.weights) {
      for (const diff of VALID_DIFFICULTIES) {
        if (layer.weights[diff]) {
          weights[diff] = normalizeWeightRow(layer.weights[diff], weights[diff]);
        }
      }
    }
    if (layer.profiles) {
      for (const [k, patch] of Object.entries(layer.profiles)) {
        if (UNSAFE_KEYS.has(k)) continue;
        const base = safeOwnGet(profiles, k) || inferFallbackProfile(k);
        profiles[k] = { ...base, ...patch };
      }
    }
    if (layer.modelAdjustments) {
      for (const [k, v] of Object.entries(layer.modelAdjustments)) {
        if (UNSAFE_KEYS.has(k)) continue;
        modelAdjustments[k] = v;
      }
    }
    if (Array.isArray(layer.unroutableModels)) {
      for (const m of layer.unroutableModels) {
        if (m && !UNSAFE_KEYS.has(m)) unroutableModels.add(String(m).trim().toLowerCase());
      }
    }
  }

  if (tier2 >= tier1) tier2 = Math.max(30, tier1 - 10);

  return {
    quotaBreakerPct,
    tierThresholds: { tier1, tier2 },
    weights,
    profiles,
    modelAdjustments,
    unroutableModels: [...unroutableModels],
    source: {
      configFile: useFile ? configFile : "",
      fileLoaded: Boolean(fileOv),
      hasPreferenceOverrides: Boolean(prefOv),
      hasDirectOverrides: Boolean(directOv),
    },
  };
}

export function ensureResolvedScoringConfig(scoringConfig = null) {
  if (
    scoringConfig &&
    typeof scoringConfig === "object" &&
    scoringConfig.weights &&
    scoringConfig.profiles &&
    scoringConfig.tierThresholds &&
    scoringConfig.source
  ) {
    return scoringConfig;
  }
  return resolveModelScoringConfig({ overrides: scoringConfig });
}

function mapRemainingPctToQuotaScore(remainingPct, quotaBreakerPct = DEFAULT_QUOTA_BREAKER_PCT) {
  if (typeof remainingPct !== "number" || !Number.isFinite(remainingPct)) {
    return { quotaScore: 80, quotaBlocked: false };
  }
  const pct = clamp(remainingPct, 0, 100);
  if (pct <= quotaBreakerPct) {
    return { quotaScore: 0, quotaBlocked: true };
  }
  if (quotaBreakerPct >= 15 && pct <= 40) {
    const span = Math.max(1, 40 - quotaBreakerPct);
    return { quotaScore: 15 + ((pct - quotaBreakerPct) / span) * 65, quotaBlocked: false };
  }
  if (pct <= 15) {
    const span = Math.max(1, 15 - quotaBreakerPct);
    return { quotaScore: 15 + ((pct - quotaBreakerPct) / span) * 30, quotaBlocked: false };
  }
  if (pct <= 40) {
    return { quotaScore: 45 + ((pct - 15) / 25) * 35, quotaBlocked: false };
  }
  return { quotaScore: 80 + ((pct - 40) / 60) * 20, quotaBlocked: false };
}

function matchAntigravityGroups(canonicalId, groups) {
  if (!Array.isArray(groups) || !groups.length) return [];
  const id = String(canonicalId || "").toLowerCase();
  const wantsOrchestrator = /orchestrator/.test(id);
  const wantsClaude = /claude|opus|sonnet|haiku/.test(id);
  const wantsGemini = /gemini/.test(id);
  const groupHay = (g) => [
    g?.label || "",
    g?.groupName || "",
    Array.isArray(g?.models) ? g.models.join(" ") : "",
  ].join(" ").toLowerCase();
  const withQuota = (rows) => rows.filter((g) => [g?.remainingPct, g?.weeklyPct, g?.fiveHourPct, g?.dailyPct].some(Number.isFinite));
  if (wantsOrchestrator) {
    for (const variant of ["neon", "carbon", "argon"]) {
      if (!id.includes(variant)) continue;
      const exact = withQuota(groups.filter((g) => {
        const label = groupHay(g);
        return /orchestrator/.test(label) && label.includes(variant);
      }));
      if (exact.length) return exact;
    }
    return groups.filter((g) => /orchestrator/.test(groupHay(g)));
  }
  if (wantsClaude) {
    for (const variant of ["opus", "sonnet", "haiku"]) {
      if (!id.includes(variant)) continue;
      const exact = withQuota(groups.filter((g) => groupHay(g).includes(variant)));
      if (exact.length) return exact;
    }
    return groups.filter((g) => /claude|opus|sonnet|haiku/.test(groupHay(g)));
  }
  if (wantsGemini) {
    const variants = ["carbon", "neon", "helium", "hydrogen", "argon", "flash"];
    for (const variant of variants) {
      if (!id.includes(variant)) continue;
      const exact = withQuota(groups.filter((g) => {
        const hay = groupHay(g);
        return hay.includes(variant) && !/claude/.test(hay);
      }));
      if (exact.length) return exact;
    }
    return groups.filter((g) => /gemini/.test(groupHay(g)) && !/orchestrator/.test(String(g?.label || "").toLowerCase()));
  }
  return [];
}

function antigravityGlobalQuota(groups, remainingPct, quotaBreakerPct) {
  if (!Number.isFinite(remainingPct)) return null;
  if (!Array.isArray(groups) || !groups.length) return remainingPct;
  const general = groups.find((group) => /^(?:google ai pro|antigravity|all models|all|总(?:配额|额度))$/i.test(String(group?.label || "").trim()) &&
    Number.isFinite(group.remainingPct));
  return general?.remainingPct ?? (remainingPct <= quotaBreakerPct ? remainingPct : null);
}

function geminiAppModeCooldown(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") return null;
  const remaining = Number(entry.remainingMs);
  const until = Date.parse(entry.until || "");
  const ms = Number.isFinite(until) ? until - now : Number.isFinite(remaining) ? remaining : 0;
  return ms > 0 ? { ...entry, remainingMs: ms } : null;
}

function normalizeGeminiAppQuota(input = {}, now = Date.now()) {
  const value = input && typeof input === "object" ? input : {};
  const rawQuota = value.quota && typeof value.quota === "object" ? value.quota : {};
  const rawPct = value.remainingPct ?? value.primaryPct ?? rawQuota.remainingPct ?? rawQuota.primaryPct;
  const parsedPct = (typeof rawPct === "number" || (typeof rawPct === "string" && rawPct.trim())) ? Number(rawPct) : NaN;
  const remainingPct = Number.isFinite(parsedPct) && parsedPct >= 0 && parsedPct <= 100 ? round1(parsedPct) : null;
  const windows = Object.fromEntries(["fiveHour", "weekly", "daily"].flatMap((key) => {
    const win = (rawQuota.windows ?? value.windows)?.[key];
    const wRaw = win?.remainingPct;
    const wNum = (typeof wRaw === "number" || (typeof wRaw === "string" && wRaw.trim())) ? Number(wRaw) : NaN;
    const pct = Number.isFinite(wNum) && wNum >= 0 && wNum <= 100 ? round1(wNum) : null;
    return pct == null ? [] : [[key, { remainingPct: pct, resetLabel: String(win?.resetLabel || "") }]];
  }));
  const modesRaw = value.modeCooldowns ?? value.cooldowns ?? rawQuota.modeCooldowns ?? rawQuota.cooldowns;
  const modeCooldowns = modesRaw && typeof modesRaw === "object" && !Array.isArray(modesRaw)
    ? Object.fromEntries(Object.entries(modesRaw).flatMap(([name, entry]) => {
        const cd = geminiAppModeCooldown(entry, now);
        return cd ? [[name, cd]] : [];
      }))
    : {};
  const knownStatus = ["available", "cooldown", "captcha", "offline", "unknown"].includes(value.status) ? value.status : "";
  const explicitlyAvailable = value.ok === true || value.available === true || knownStatus === "available";
  const explicitlyUnavailable = value.ok === false || (value.available === false && knownStatus !== "unknown" && knownStatus !== "cooldown") || knownStatus === "offline";
  const captcha = value.captchaBlocked === true || knownStatus === "captcha" ||
    /google\.[^/]+\/sorry(?:\/|$|\?)/i.test(String(value.error || value.lastError || ""));
  const signedOut = value.signedIn === false;
  const status = captcha ? "captcha" : signedOut || explicitlyUnavailable ? "offline" :
    remainingPct === 0 || knownStatus === "cooldown" || Object.keys(modeCooldowns).length ? "cooldown" :
    explicitlyAvailable || remainingPct != null ? "available" : "unknown";
  return { status, remainingPct, windows, modeCooldowns };
}

export function resolveModelQuota({
  harness,
  modelId,
  modelObj = null,
  quotaSnapshot = {},
  preferSeparateQuota = false,
  quotaBreakerPct = DEFAULT_QUOTA_BREAKER_PCT,
}) {
  const key = normalizeModelKey(modelId);
  const q = quotaSnapshot || {};
  const copilotPct = Number.isFinite(q.copilotRemainingPct) ? q.copilotRemainingPct : null;

  if (key.isAzurePool) {
    let remainingPct = null;
    if (Number.isFinite(q.azureRemainingPct)) {
      remainingPct = q.azureRemainingPct;
    } else if (Number.isFinite(q.azureRemainingUsd)) {
      remainingPct = clamp((q.azureRemainingUsd / 150) * 100, 0, 100);
    }
    const lowUsd = Number.isFinite(q.azureRemainingUsd) && q.azureRemainingUsd <= 1;
    const mapped = mapRemainingPctToQuotaScore(remainingPct, quotaBreakerPct);
    const quotaBlocked = mapped.quotaBlocked || lowUsd;
    let quotaScore = quotaBlocked ? 0 : mapped.quotaScore;
    const copilotTight = preferSeparateQuota || (copilotPct != null && copilotPct <= 20);
    if (!quotaBlocked) {
      if (copilotTight) {
        quotaScore = clamp(quotaScore + 8, 0, 100);
      } else {
        quotaScore = Math.min(quotaScore, 82);
      }
    }
    return {
      remainingPct: remainingPct != null ? round1(remainingPct) : null,
      quotaScore: round1(quotaScore),
      quotaPool: "azure_credit",
      quotaPeriod: "monthly",
      independentPool: true,
      quotaBlocked,
    };
  }

  if (key.isGeminiAppPool) {
    const modeKey = key.canonical.startsWith("gemini-app-")
      ? key.canonical.slice("gemini-app-".length)
      : "";
    const gemini = normalizeGeminiAppQuota(q.geminiAppQuota || {
      ...(q.geminiAppOk != null ? { ok: q.geminiAppOk } : {}),
      ...(q.geminiAppModeCooldowns ? { modeCooldowns: q.geminiAppModeCooldowns } : {}),
    });
    const modeCoolingDown = Boolean(modeKey && geminiAppModeCooldown(gemini.modeCooldowns[modeKey]));
    const unavailable = gemini.status === "offline" || gemini.status === "captcha" || q.geminiAppOk === false;
    const mapped = mapRemainingPctToQuotaScore(gemini.remainingPct, quotaBreakerPct);
    const blocked = unavailable || modeCoolingDown || mapped.quotaBlocked;
    return {
      remainingPct: blocked && gemini.remainingPct == null ? 0 : gemini.remainingPct,
      quotaScore: blocked ? 0 : gemini.remainingPct == null ? 88 : mapped.quotaScore,
      quotaPool: "gemini_app",
      quotaPeriod: "hourly",
      fiveHourRemainingPct: gemini.windows?.fiveHour?.remainingPct ?? null,
      independentPool: true,
      quotaBlocked: blocked,
    };
  }

  if (harness === "antigravity") {
    const quotaGroups = q.antigravityGroups?.length ? q.antigravityGroups :
      (q.antigravityWindows || []).map((group) => ({ ...group, remainingPct: group.effectivePct }));
    const groups = matchAntigravityGroups(key.canonical, quotaGroups);
    const shortWindow = [modelObj?.fiveHourQuotaPct, ...groups.map((g) =>
      g.fiveHourPct ?? (g.window === "5h" ? g.remainingPct : null))].filter(Number.isFinite);
    const fiveHourRemainingPct = shortWindow.length ? round1(Math.min(...shortWindow)) : null;
    const known = [modelObj?.quotaPct, modelObj?.weeklyQuotaPct, ...shortWindow,
      ...groups.flatMap((g) => [g.remainingPct, g.weeklyPct, g.dailyPct])].filter(Number.isFinite);
    if (!known.length) {
      const globalPct = antigravityGlobalQuota(quotaGroups, q.antigravityMinPct, quotaBreakerPct);
      if (globalPct != null) known.push(globalPct);
    }
    const remainingPct = known.length ? Math.min(...known) : null;
    const mapped = mapRemainingPctToQuotaScore(remainingPct, quotaBreakerPct);
    let quotaScore = mapped.quotaScore;
    if (!mapped.quotaBlocked && typeof copilotPct === "number" && copilotPct <= 30) {
      quotaScore = clamp(quotaScore + 4, 0, 100);
    } else if (!mapped.quotaBlocked && Number.isFinite(remainingPct) && Number.isFinite(copilotPct) &&
        copilotPct >= COPILOT_ABUNDANT_PCT && remainingPct < copilotPct) {
      if (remainingPct < ANTIGRAVITY_LOW_PCT) quotaScore = clamp(quotaScore - 8, 0, 100);
      else if (remainingPct < ANTIGRAVITY_RESERVE_PCT) quotaScore = clamp(quotaScore - 3, 0, 100);
    }
    return {
      remainingPct: remainingPct != null ? round1(remainingPct) : null,
      quotaScore: round1(quotaScore),
      quotaPool: "google_ai_pro",
      quotaPeriod: "hourly",
      fiveHourRemainingPct,
      independentPool: true,
      quotaBlocked: mapped.quotaBlocked,
    };
  }

  if (harness === "gemini") {
    const offline = q.geminiDesktopOnline === false;
    return {
      remainingPct: null,
      quotaScore: offline ? 40 : 95,
      quotaPool: "gemini_consumer",
      independentPool: true,
      quotaBlocked: false,
    };
  }

  if (harness === "muse") {
    const remainingPct = Number.isFinite(q.museRemainingPct) ? q.museRemainingPct : null;
    const mapped = mapRemainingPctToQuotaScore(remainingPct, quotaBreakerPct);
    return {
      remainingPct: remainingPct != null ? round1(remainingPct) : null,
      quotaScore: round1(mapped.quotaScore),
      quotaPool: "muse_cloud",
      independentPool: true,
      quotaBlocked: mapped.quotaBlocked,
    };
  }

  if (harness === "openclaw") {
    const providerMatch = key.raw.toLowerCase().match(/^([a-z0-9_-]+)\//);
    if (providerMatch && providerMatch[1] !== "github-copilot") {
      return {
        remainingPct: null,
        quotaScore: 80,
        quotaPool: "openclaw_" + providerMatch[1],
        independentPool: true,
        quotaBlocked: false,
      };
    }
  }

  if ((harness === "claude" || harness === "claude-mac") && modelObj?.quotaPool !== "copilot_enterprise" && !key.raw.toLowerCase().startsWith("my-claude-")) {
    return {
      remainingPct: Number.isFinite(modelObj?.quotaPct) ? round1(modelObj.quotaPct) : null,
      quotaScore: Number.isFinite(modelObj?.quotaPct)
        ? round1(mapRemainingPctToQuotaScore(modelObj.quotaPct, quotaBreakerPct).quotaScore)
        : 80,
      quotaPool: "claude_local",
      independentPool: true,
      quotaBlocked: Number.isFinite(modelObj?.quotaPct) && modelObj.quotaPct <= quotaBreakerPct,
    };
  }

  const effectivePct = Number.isFinite(modelObj?.quotaPct) ? modelObj.quotaPct : copilotPct;
  const mapped = mapRemainingPctToQuotaScore(effectivePct, quotaBreakerPct);
  return {
    remainingPct: effectivePct != null ? round1(effectivePct) : null,
    quotaScore: round1(mapped.quotaScore),
    quotaPool: "copilot_enterprise",
    quotaPeriod: ["codex", "copilot", "claude", "claude-mac", "openclaw"].includes(harness) ? "monthly" : null,
    independentPool: false,
    quotaBlocked: mapped.quotaBlocked,
  };
}

function computeCapabilityWeighted(dims, weightRow) {
  let capWeightSum = 0;
  let weighted = 0;
  for (const dim of CAPABILITY_DIMENSIONS) {
    const w = weightRow[dim] || 0;
    capWeightSum += w;
    weighted += dims[dim] * w;
  }
  return capWeightSum > 0 ? weighted / capWeightSum : 80;
}

function resolveModelHealthEntry(modelHealth, harness, canonicalId) {
  if (!modelHealth || typeof modelHealth !== "object") return null;
  const models = modelHealth.models && typeof modelHealth.models === "object"
    ? modelHealth.models
    : modelHealth;
  const h = String(harness || "").trim().toLowerCase();
  const c = String(canonicalId || "").trim().toLowerCase();
  if (!c) return null;
  const captured = Number(modelHealth.capturedAtMs);
  const refNow = Number.isFinite(captured) && captured > 0 ? captured : Date.now();
  const activeEntry = (key) => {
    const entry = safeOwnGet(models, key);
    if (!entry || typeof entry !== "object") return null;
    const until = Number(entry.cooldownUntilMs || 0);
    if (Number.isFinite(until) && until > 0 && refNow >= until) return null;
    return entry;
  };
  return (h && activeEntry(h + ":" + c)) || activeEntry(c) || null;
}

export function scoreCatalogModel({
  harness = "",
  modelId = "",
  modelObj = null,
  difficulty = "hard",
  quotaSnapshot = {},
  preferSeparateQuota = false,
  scoringConfig = null,
  modelHealth = null,
}) {
  const cfg = ensureResolvedScoringConfig(scoringConfig);
  const diff = normalizeDifficulty(difficulty);
  const weightRow = cfg.weights[diff] || DEFAULT_DIFFICULTY_WEIGHTS.hard;
  const expertWeightRow = cfg.weights.expert || DEFAULT_DIFFICULTY_WEIGHTS.expert;

  const key = normalizeModelKey(modelId || modelObj?.id || "");
  const configuredHit = safeOwnGet(cfg.profiles, key.canonical);
  const profileKnown = Boolean(configuredHit);
  const base = configuredHit || inferFallbackProfile(key.canonical, harness);
  const harnessLower = String(harness || "").trim().toLowerCase();
  const effectiveUnroutableHarnesses = Array.isArray(base.unroutableHarnesses)
    ? base.unroutableHarnesses
    : key.isGeminiAppPool
    ? GEMINI_APP_UNROUTABLE_HARNESSES
    : null;
  const rawLower = key.raw.toLowerCase();
  const policyUnroutable = Array.isArray(cfg.unroutableModels) && cfg.unroutableModels.some((entry) => {
    if (entry.includes("/")) return rawLower === entry;
    return !key.isAzurePool && (rawLower === entry || key.canonical === normalizeModelKey(entry).canonical);
  });
  const unroutable = isMaiModel(key.raw) || isMaiModel(modelObj) || policyUnroutable || (Array.isArray(effectiveUnroutableHarnesses) &&
    effectiveUnroutableHarnesses.some((h) => String(h || "").trim().toLowerCase() === harnessLower));

  const dims = {
    coding: clamp(Number(base.coding ?? 80), 0, 100),
    reasoning: clamp(Number(base.reasoning ?? 80), 0, 100),
    longContext: clamp(Number(base.longContext ?? 80) + (key.has1mContext ? 1 : 0), 0, 100),
    speed: clamp(Number(base.speed ?? 80), 0, 100),
  };

  const quotaInfo = resolveModelQuota({
    harness,
    modelId: key.raw,
    modelObj,
    quotaSnapshot,
    preferSeparateQuota,
    quotaBreakerPct: cfg.quotaBreakerPct,
  });

  const leavingSoonPenalty = modelObj?.leavingSoon ? -2 : 0;
  const harnessCompat = safeOwnGet(DEFAULT_HARNESS_COMPAT_ADJUSTMENTS, String(harness || "").toLowerCase());
  const compatPenalty = Number(safeOwnGet(harnessCompat, key.canonical) || 0);
  const userAdjRaw = Number(safeOwnGet(cfg.modelAdjustments, key.canonical) || 0);
  const userAdj = (Number.isFinite(userAdjRaw) ? userAdjRaw : 0) + leavingSoonPenalty + (Number.isFinite(compatPenalty) ? compatPenalty : 0);
  const healthEntry = resolveModelHealthEntry(modelHealth, harness, key.canonical);
  const rawHealthPenalty = Number(healthEntry?.penalty ?? 0);
  const healthPenalty = Number.isFinite(rawHealthPenalty) ? rawHealthPenalty : 0;
  const healthBlocked = Boolean(healthEntry?.cooldownBlocked || modelObj?.healthBlocked);
  const cost = modelCost(modelObj);
  const costWeight = DEFAULT_COST_WEIGHTS[diff];

  const rawCapabilityScore = clamp(computeCapabilityWeighted(dims, weightRow) + userAdj, 0, 100);
  const rawIntrinsicScore = clamp(computeCapabilityWeighted(dims, expertWeightRow) + userAdj, 0, 100);

  const baseTotal = clamp(
    dims.coding * weightRow.coding +
      dims.reasoning * weightRow.reasoning +
      dims.longContext * weightRow.longContext +
      dims.speed * weightRow.speed +
      quotaInfo.quotaScore * weightRow.quota +
      userAdj +
      healthPenalty,
    0,
    100
  );
  const rawTotal = cost.costScore == null ? baseTotal : clamp(baseTotal + (cost.costScore - 50) * costWeight, 0, 100);

  const tier =
    rawIntrinsicScore >= cfg.tierThresholds.tier1
      ? "tier1"
      : rawIntrinsicScore >= cfg.tierThresholds.tier2
      ? "tier2"
      : "tier3";

  return {
    harness,
    modelId: key.raw,
    canonicalId: key.canonical,
    family: base.family || inferFamily(key.canonical),
    difficulty: diff,
    total: round1(rawTotal),
    capabilityScore: round1(rawCapabilityScore),
    intrinsicScore: round1(rawIntrinsicScore),
    quotaScore: quotaInfo.quotaScore,
    tier,
    quotaPool: quotaInfo.quotaPool,
    quotaPeriod: quotaInfo.quotaPeriod ?? null,
    independentPool: quotaInfo.independentPool,
    remainingPct: quotaInfo.remainingPct,
    fiveHourRemainingPct: quotaInfo.fiveHourRemainingPct ?? null,
    quotaBlocked: quotaInfo.quotaBlocked,
    unroutable,
    profileSource: profileKnown ? "configured" : "fallback",
    ...cost,
    costWeight,
    healthBlocked,
    healthPenalty: round1(healthPenalty),
    healthReason: healthEntry ? String(healthEntry.lastCategory || "") : "",
    adjustment: round1(userAdj),
    dimensions: {
      coding: dims.coding,
      reasoning: dims.reasoning,
      longContext: dims.longContext,
      speed: dims.speed,
      quota: quotaInfo.quotaScore,
      cost: cost.costScore,
    },
    weights: weightRow,
  };
}

function routingUses(routingHistory, entry, crossHarness) {
  if (!Array.isArray(routingHistory)) return 0;
  const canonical = entry.canonicalId || normalizeModelKey(entry.modelId).canonical;
  return routingHistory.slice(-20).reduce((count, item) => {
    if (!item || typeof item !== "object") return count;
    if (crossHarness && item.harness === entry.harness) return count + 1;
    if (!crossHarness && normalizeModelKey(item.canonicalId || item.modelId || item.model).canonical === canonical) return count + 1;
    return count;
  }, 0);
}

function compareText(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareQuotaTie(a, b) {
  if (!Number.isFinite(a.remainingPct) || !Number.isFinite(b.remainingPct)) return 0;
  if (a.quotaPool === b.quotaPool && a.harness !== "antigravity") return 0;
  if (a.quotaPool === "azure_credit" || b.quotaPool === "azure_credit") return 0;
  if ((a.quotaPool === "google_ai_pro" && b.quotaPool === "copilot_enterprise") ||
      (b.quotaPool === "google_ai_pro" && a.quotaPool === "copilot_enterprise")) {
    const shared = a.quotaPool === "copilot_enterprise" ? a.remainingPct : b.remainingPct;
    const antigravity = a.quotaPool === "google_ai_pro" ? a.remainingPct : b.remainingPct;
    if (shared >= COPILOT_ABUNDANT_PCT && antigravity < ANTIGRAVITY_RESERVE_PCT && shared > antigravity) return b.remainingPct - a.remainingPct;
  }
  if (Math.abs(a.remainingPct - b.remainingPct) < QUOTA_TIE_GAP) return 0;
  return b.remainingPct - a.remainingPct;
}

export function isCodexTranslationRelay(entry) {
  return Boolean(entry && entry.harness === "codex" && entry.quotaPool === "gemini_app");
}

export function compareModelScores(a, b, { routingHistory = [], crossHarness = false, difficulty = "hard" } = {}) {
  if (a.unroutable !== b.unroutable) return a.unroutable ? 1 : -1;
  if (a.quotaBlocked !== b.quotaBlocked) return a.quotaBlocked ? 1 : -1;
  if (a.healthBlocked !== b.healthBlocked) return a.healthBlocked ? 1 : -1;
  const aRelay = isCodexTranslationRelay(a);
  const bRelay = isCodexTranslationRelay(b);
  if (aRelay !== bRelay) return aRelay ? 1 : -1;
  const scoreGap = Math.abs(a.total - b.total);
  const capabilityGap = b.capabilityScore - a.capabilityScore;
  const band = MODEL_TIE_BANDS[normalizeDifficulty(difficulty)] || 0.5;
  if (scoreGap <= band && a.tier === b.tier && a.tier !== "tier3") {
    const quota = compareQuotaTie(a, b);
    if (quota) return quota;
    if (Math.abs(capabilityGap) > 2) return capabilityGap;
    const history = routingUses(routingHistory, a, crossHarness) - routingUses(routingHistory, b, crossHarness);
    if (history) return history;
    if (capabilityGap) return capabilityGap;
    if (b.intrinsicScore !== a.intrinsicScore) return b.intrinsicScore - a.intrinsicScore;
    if (Boolean(a.costScore == null) !== Boolean(b.costScore == null)) return a.costScore == null ? 1 : -1;
  } else {
    if (b.total !== a.total) return b.total - a.total;
    if (capabilityGap) return capabilityGap;
    if (b.intrinsicScore !== a.intrinsicScore) return b.intrinsicScore - a.intrinsicScore;
  }
  if (b.total !== a.total) return b.total - a.total;
  if (crossHarness && a.canonicalId === b.canonicalId && a.harness !== b.harness) {
    return compareText(a.harness, b.harness);
  }
  return compareText(a.canonicalId || a.modelId, b?.canonicalId || b?.modelId) ||
    compareText(a.harness, b.harness) || compareText(a.modelId, b.modelId) ||
    (a.catalogIndex ?? 0) - (b.catalogIndex ?? 0);
}

export function comparableModelScores(a, b, difficulty = "hard") {
  if (!a || !b || a.tier !== b.tier || a.tier === "tier3") return false;
  if (isCodexTranslationRelay(a) !== isCodexTranslationRelay(b)) return false;
  return Math.abs(a.total - b.total) <= (MODEL_TIE_BANDS[normalizeDifficulty(difficulty)] || 0.5) &&
    Math.abs(a.capabilityScore - b.capabilityScore) <= 2;
}

export function rankModelsForHarness({
  harness,
  models = [],
  difficulty = "hard",
  quotaSnapshot = {},
  preferSeparateQuota = false,
  scoringConfig = null,
  excludeModels = null,
  modelHealth = null,
  routingHistory = [],
}) {
  const cfg = ensureResolvedScoringConfig(scoringConfig);
  const excludeSet =
    excludeModels instanceof Set
      ? excludeModels
      : Array.isArray(excludeModels)
      ? new Set(excludeModels.map((x) => String(x || "").toLowerCase()))
      : null;

  const list = Array.isArray(models) ? models : [];
  const scored = [];
  for (let idx = 0; idx < list.length; idx += 1) {
    const rawItem = list[idx];
    const modelObj = typeof rawItem === "string" ? { id: rawItem } : rawItem;
    const id = String(modelObj?.id || "").trim();
    if (!id) continue;
    if (excludeSet && excludeSet.has(id.toLowerCase())) continue;
    const entry = scoreCatalogModel({
      harness,
      modelId: id,
      modelObj,
      difficulty,
      quotaSnapshot,
      preferSeparateQuota,
      scoringConfig: cfg,
      modelHealth,
    });
    scored.push({ ...entry, modelObj, catalogIndex: idx });
  }

  scored.sort((a, b) => compareModelScores(a, b, { routingHistory, difficulty }));
  return scored;
}

export function allCatalogScores({ capabilities = {}, harnessOnline = {}, quotaSnapshot = {}, scoringConfig = null, modelHealth = null, routingHistory = [] } = {}) {
  const cfg = ensureResolvedScoringConfig(scoringConfig);
  const q = quotaSnapshot || {};
  const byHarness = {};
  const harnessList = [...new Set([...ALL_HARNESSES, ...Object.keys(capabilities || {})])];
  for (const harness of harnessList) {
    const rawCap = capabilities?.[harness];
    const cap = Array.isArray(rawCap) ? { models: rawCap } : rawCap || {};
    const online = harnessOnline?.[harness] !== false && cap.online !== false;
    const models = Array.isArray(cap.models) ? cap.models : [];
    const scored = models.map((rawModel) => {
      const modelObj = typeof rawModel === "string" ? { id: rawModel } : rawModel;
      if (!modelObj?.id || isMaiModel(modelObj)) return null;
      const opts = {
        harness,
        modelId: modelObj.id,
        modelObj,
        quotaSnapshot: q,
        scoringConfig: cfg,
        modelHealth,
        preferSeparateQuota: harness === "codex" && Number.isFinite(q.copilotRemainingPct) && q.copilotRemainingPct <= 15 &&
          Number.isFinite(q.azureRemainingUsd) && q.azureRemainingUsd >= 10,
      };
      const results = Object.fromEntries(VALID_DIFFICULTIES.map((difficulty) => [difficulty, scoreCatalogModel({ ...opts, difficulty })]));
      const primary = results.hard;
      return {
        harness,
        modelId: modelObj.id,
        displayName: modelObj.displayName || modelObj.name || modelObj.label || modelObj.id,
        canonicalId: primary.canonicalId,
        tier: primary.tier,
        profileSource: primary.profileSource,
        unroutable: primary.unroutable,
        online,
        quotaPool: primary.quotaPool,
        remainingPct: primary.remainingPct,
        quotaBlocked: primary.quotaBlocked,
        fiveHourRemainingPct: primary.fiveHourRemainingPct,
        healthBlocked: primary.healthBlocked,
        healthReason: primary.healthReason,
        costBasis: primary.costBasis,
        costScore: primary.costScore,
        tokenPrices: normalizeTokenPrices(modelObj.tokenPrices),
        contextWindow: modelObj.contextWindow || null,
        supportsToolCalls: typeof modelObj.supportsToolCalls === "boolean" ? modelObj.supportsToolCalls : null,
        efforts: Array.isArray(modelObj.efforts) ? modelObj.efforts : [],
        providerEfforts: modelObj.providerEfforts || [],
        cheap: primary.cheap,
        dimensions: primary.dimensions,
        intrinsicScore: primary.intrinsicScore,
        capabilityScore: primary.capabilityScore,
        quotaScore: primary.quotaScore,
        scores: Object.fromEntries(VALID_DIFFICULTIES.map((difficulty) => [difficulty, results[difficulty].total])),
        ...(primary.unroutable ? { unavailableReason: "配置标记不可路由" } : {}),
      };
    }).filter(Boolean);
    scored.sort((a, b) => compareModelScores({ ...a, total: a.scores.hard }, { ...b, total: b.scores.hard },
      { routingHistory, difficulty: "hard" }));
    if (scored.length || Object.hasOwn(capabilities || {}, harness)) {
      byHarness[harness] = scored;
    }
  }
  return { generatedAtMs: Date.now(), harnesses: byHarness, total: Object.values(byHarness).reduce((count, rows) => count + rows.length, 0) };
}

function modelKey(id) {
  return String(id || "").trim().toLowerCase()
    .replace(/^(?:openai|anthropic|google|github-copilot|copilot|azure|azure_us|gemini_app)[/:]/, "")
    .replace(/^my-claude-/, "")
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
  if (harness && typeof harness === "object" && !Array.isArray(harness)) {
    return scoreCatalogModel(harness);
  }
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
