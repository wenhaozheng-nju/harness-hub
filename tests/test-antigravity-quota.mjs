import assert from "node:assert/strict";
import {
  findAntigravityModelQuota,
  findAntigravityModelQuotaDetail,
  readAntigravityModelQuotas,
  readAntigravityQuotaDetails,
} from "harness-hub/antigravity-quota";

const shortReset = "2026-12-14T04:00:00Z";
const weeklyReset = "2026-12-20T04:00:00Z";
const claudeGroup = {
  description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
  buckets: [
    { bucketId: "3p-weekly", remainingFraction: 0.5, resetTime: weeklyReset },
    { bucketId: "3p-5h", remainingFraction: 0, resetTime: shortReset },
  ],
};
const geminiGroup = {
  description: "Models within this group: Gemini 4 Neon, Orchestrator (Neon)",
  buckets: [
    { remainingFraction: 0.7, resetTime: weeklyReset },
    { remainingFraction: 0.78, resetTime: shortReset },
  ],
};

const quotas = await readAntigravityModelQuotas(async (method, body) => {
  assert.equal(method, "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary");
  assert.equal(body.metadata.locale, "en");
  return { response: { groups: [claudeGroup, geminiGroup] } };
});

assert.deepEqual(findAntigravityModelQuota(quotas, "Claude Opus 5.5 (High)"), {
  remainingFraction: 0, resetTime: shortReset,
});
assert.deepEqual(findAntigravityModelQuota(quotas, "", "claude-sonnet-5-5-medium"), {
  remainingFraction: 0, resetTime: shortReset,
});
assert.deepEqual(findAntigravityModelQuota(quotas, "Orchestrator (Neon)"), {
  remainingFraction: 0.7, resetTime: weeklyReset,
});
assert.equal(findAntigravityModelQuota(quotas, "Claude Opus 5.6"), null);

const missingFraction = { ...claudeGroup, buckets: [claudeGroup.buckets[0], { resetTime: shortReset }] };
const incomplete = await readAntigravityModelQuotas(async () => ({ response: { groups: [missingFraction] } }));
assert.equal(findAntigravityModelQuota(incomplete, "Claude Opus 5.5"), null);

const tiedWindows = {
  ...claudeGroup,
  buckets: claudeGroup.buckets.map((bucket) => ({ ...bucket, remainingFraction: 0 })),
};
const tied = await readAntigravityModelQuotas(async () => ({ response: { groups: [tiedWindows] } }));
assert.equal(findAntigravityModelQuota(tied, "Claude Opus 5.5").resetTime, weeklyReset);

const dual = await readAntigravityQuotaDetails(async () => ({
  response: {
    groups: [{
      displayName: "Gemini Models",
      description: "Models within this group: Gemini Neon, Orchestrator (Neon)",
      buckets: [
        { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.6, resetTime: weeklyReset },
        { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1, resetTime: shortReset },
      ],
    }],
  },
}));
assert.equal(dual.hasDailyWindow, false);
const geminiDetail = findAntigravityModelQuotaDetail(dual, "Gemini Neon (High)");
assert.equal(geminiDetail.limitingWindow, "weekly");
assert.equal(geminiDetail.weekly.remainingFraction, 0.6);
assert.equal(geminiDetail.fiveHour.remainingFraction, 1);

console.log("PASS test-antigravity-quota.mjs");
