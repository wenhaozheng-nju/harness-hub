const MODEL_LIST_PREFIX = /^Models within this group:\s*/i;
const EFFORT_SUFFIX = /(?:\s*\((?:low|medium|high|xhigh|thinking)\)|-(?:low|medium|high|xhigh))$/i;

export async function readAntigravityModelQuotas(callRpc) {
  const payload = await callRpc("/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary", {
    metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" },
  }, 3000);
  return indexAntigravityModelQuotas(payload);
}

function modelKey(label) {
  return String(label ?? "").trim().replace(EFFORT_SUFFIX, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
}

// The desktop summary describes group membership and all active windows.
// A model can use only the quota remaining in its most restrictive window.
export function indexAntigravityModelQuotas(payload) {
  const quotas = new Map();
  const groups = payload?.response?.groups;
  if (!Array.isArray(groups)) return quotas;

  for (const group of groups) {
    const description = group?.description;
    if (typeof description !== "string" || !MODEL_LIST_PREFIX.test(description)) continue;
    if (!Array.isArray(group.buckets) || !group.buckets.length) continue;

    let quota = null;
    let complete = true;
    for (const bucket of group.buckets) {
      const fraction = bucket?.remainingFraction;
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        complete = false;
        continue;
      }
      const resetTime = typeof bucket.resetTime === "string" && Number.isFinite(Date.parse(bucket.resetTime))
        ? bucket.resetTime : null;
      const sameFractionResetsLater = quota && fraction === quota.remainingFraction && resetTime &&
        (!quota.resetTime || Date.parse(resetTime) > Date.parse(quota.resetTime));
      if (!quota || fraction < quota.remainingFraction || sameFractionResetsLater) {
        quota = { remainingFraction: fraction, resetTime };
      }
    }
    if (!quota || (!complete && quota.remainingFraction !== 0)) continue;

    for (const name of description.replace(MODEL_LIST_PREFIX, "").split(",")) {
      const key = modelKey(name);
      if (key) quotas.set(key, quota);
    }
  }
  return quotas;
}

export function findAntigravityModelQuota(quotas, label, modelId) {
  return quotas.get(modelKey(label)) ?? quotas.get(modelKey(modelId)) ?? null;
}
