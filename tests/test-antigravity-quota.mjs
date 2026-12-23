import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  findAntigravityModelQuota,
  findAntigravityModelQuotaDetail,
  readAntigravityModelQuotas,
  readAntigravityQuotaDetails,
} from "harness-hub/antigravity-quota";
import { createSubscriptionsCollector } from "../server/lib/subscriptions.mjs";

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

const home = await fs.mkdtemp(path.join(os.tmpdir(), "harness-hub-antigravity-credits-"));
const googleCredit = { creditType: "GOOGLE_ONE_AI", minimumCreditAmountForUsage: "50" };
const userStatus = {
  planStatus: { availablePromptCredits: 500, availableFlowCredits: 100 },
  userTier: { availableCredits: [googleCredit] },
};
const server = http.createServer((req, res) => {
  const method = req.url.split("/").at(-1);
  const body = method === "GetUserStatus"
    ? { userStatus }
    : method === "RetrieveUserQuotaSummary"
    ? { response: { groups: [claudeGroup] } }
    : {};
  res.end(JSON.stringify(body));
});
server.listen(0, "127.0.0.1");
try {
  await once(server, "listening");
  const port = server.address().port;
  const geminiHome = path.join(home, ".gemini");
  const daemonDir = path.join(geminiHome, "antigravity", "daemon");
  await fs.mkdir(daemonDir, { recursive: true });
  await fs.writeFile(path.join(daemonDir, "hub_fixture.json"), JSON.stringify({
    pid: process.pid, httpPort: port, csrfToken: "fixture",
  }));
  const { getSnapshot, getCachedSnapshot } = createSubscriptionsCollector({
    config: {
      homeDir: home,
      geminiHome,
      codexHome: path.join(home, ".codex"),
      copilotHome: path.join(home, ".copilot"),
      claudeHome: path.join(home, ".claude"),
      openclawHome: path.join(home, ".openclaw"),
      azureHome: path.join(home, ".azure"),
      copilotUsageUrl: "http://127.0.0.1:" + port + "/usage",
    },
  });
  const cardFrom = (snapshot) => snapshot.items.find((item) => item.id === "antigravity_google");
  const balanceFrom = (card, label = "Google AI 积分") =>
    card.metrics.find((metric) => metric.label === label)?.value;
  const zero = cardFrom(await getSnapshot());
  assert.equal(balanceFrom(zero), "0");
  assert.equal(balanceFrom(cardFrom(await getCachedSnapshot())), "0");
  assert.equal(zero.primaryPct, 0);
  assert.equal(zero.quotaSummary.weeklyMinPct, 50);
  assert.equal(zero.quotaSummary.fiveHourMinPct, 0);

  userStatus.userTier.availableCredits = [{ ...googleCredit, creditAmount: "1250" }];
  const positive = cardFrom(await getSnapshot({ config: { lang: "en" } }));
  assert.equal(balanceFrom(positive, "Google AI credits"), "1,250");

  for (const availableCredits of [undefined, [{ ...googleCredit, creditAmount: "" }]]) {
    userStatus.userTier.availableCredits = availableCredits;
    const unknown = cardFrom(await getSnapshot());
    assert.equal(balanceFrom(unknown), undefined);
    assert.ok(unknown.metrics.every(({ value }) => value !== "500" && value !== "100"));
    assert.equal(unknown.quotaSummary.weeklyMinPct, 50);
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(home, { recursive: true, force: true });
}

console.log("PASS test-antigravity-quota.mjs");
