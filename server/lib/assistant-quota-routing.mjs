import { compareModelScores, isCodexTranslationRelay, rankModelsForHarness } from "./model-scoring.mjs";

export function hasExhaustedSubscriptionQuota({ errorCode, errorText }) {
  return /^(?:QUOTA_EXHAUSTED|INSUFFICIENT_QUOTA|USAGE_LIMIT_REACHED|QUOTA_LIMIT_REACHED)$/i.test(errorCode || "") ||
    /\b(?:quota_exhausted|insufficient_quota|individual quota reached|third-party (?:quota|usage limit)|(?:usage|quota) limit (?:reached|exceeded)|quota (?:has been )?exhausted|(?:5\s*(?:h|hours?)|hourly) (?:usage |rate )?limit (?:reached|exceeded))\b|(?:配额|(?:小时|周)额度)(?:已)?(?:用尽|耗尽|达到上限)/i.test(errorText || "");
}

export function pickWorkerForQuotaPeriod({
  period, catalogs, harnesses, difficulty, quotaSnapshot, scoringConfig, modelHealth, routingHistory,
  needsTools, effort, baseline, excludeModels,
}) {
  const candidates = harnesses.flatMap((harness) => rankModelsForHarness({
    harness, models: catalogs[harness]?.models || catalogs[harness] || [], difficulty, quotaSnapshot,
    scoringConfig, modelHealth, routingHistory, excludeModels,
  }).filter((entry) => {
    if (entry.quotaPeriod !== period || entry.unroutable || entry.quotaBlocked || entry.healthBlocked ||
        entry.modelObj?.healthBlocked || entry.modelObj?.leavingSoon) return false;
    if (!Number.isFinite(period === "hourly" ? entry.fiveHourRemainingPct : entry.remainingPct)) return false;
    // gemini_app/* on worker harnesses is a plain-text web XML translation relay whose upstream blocks
    // <codex_tool_call> local execution; never promote it ahead of native tool-capable worker pools.
    if (entry.quotaPool === "gemini_app" || isCodexTranslationRelay(entry)) return false;
    if (needsTools && entry.modelObj?.supportsToolCalls === false) return false;
    if (effort && effort !== "highest" && !entry.modelObj?.efforts?.includes(effort)) return false;
    if ((difficulty === "hard" || difficulty === "expert") && entry.tier !== "tier1") return false;
    return !needsTools || entry.tier !== "tier3" || baseline?.tier === "tier3";
  }));
  return candidates.sort((a, b) => compareModelScores(a, b, { routingHistory, crossHarness: true, difficulty }))[0] || null;
}
