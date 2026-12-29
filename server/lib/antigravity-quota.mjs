const MODEL_LIST_PREFIX = /^Models within this group:\s*/i;
const EFFORT_SUFFIX = /(?:\s*\((?:low|medium|high|xhigh|thinking)\)|-(?:low|medium|high|xhigh))$/i;

export function readAntigravityAiCredits(userStatus) {
  const credits = userStatus?.userTier?.availableCredits;
  if (!Array.isArray(credits)) return null;
  const records = credits.filter((credit) => credit?.creditType === "GOOGLE_ONE_AI");
  if (records.length !== 1) return null;

  // Proto3 omits a zero creditAmount on an existing balance record.
  const { creditAmount } = records[0];
  if (creditAmount === undefined) return 0;
  if (typeof creditAmount !== "number" &&
      !(typeof creditAmount === "string" && /^\d+$/.test(creditAmount))) return null;
  const amount = Number(creditAmount);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

export async function readAntigravityModelQuotas(callRpc) {
  const details = await readAntigravityQuotaDetails(callRpc);
  return details.quotas;
}

export async function readAntigravityQuotaDetails(callRpc) {
  const payload = await callRpc("/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary", {
    metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" },
  }, 3000);
  return indexAntigravityQuotaDetails(payload);
}

function modelKey(label) {
  return String(label ?? "").trim().replace(EFFORT_SUFFIX, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
}

export function normalizeQuotaWindow(bucket = {}) {
  const win = String(bucket?.window || "").trim().toLowerCase();
  const id = String(bucket?.bucketId || "").trim().toLowerCase();
  const name = String(bucket?.displayName || "").trim().toLowerCase();
  if (win === "weekly" || win === "week" || win === "7d" || id.includes("weekly") || name.includes("weekly")) {
    return "weekly";
  }
  if (win === "5h" || win === "five_hour" || id.includes("5h") || name.includes("five hour") || name.includes("5-hour") || name.includes("5 hour")) {
    return "5h";
  }
  if (win === "daily" || win === "day" || win === "24h" || id.includes("daily") || id.includes("24h") || name.includes("daily") || name.includes("24 hour")) {
    return "daily";
  }
  return win || "";
}

function validResetTime(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function pickMoreRestrictive(current, candidate) {
  if (!candidate) return current;
  if (!current) return candidate;
  if (candidate.remainingFraction < current.remainingFraction) return candidate;
  if (candidate.remainingFraction === current.remainingFraction && candidate.resetTime &&
      (!current.resetTime || Date.parse(candidate.resetTime) > Date.parse(current.resetTime))) {
    return candidate;
  }
  return current;
}

export function antigravityRemainingPercent(fraction) {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return null;
  return fraction === 1 ? 100 : Math.min(99.9, Math.round(fraction * 1000) / 10);
}

export function formatAntigravityReset(bucket, nowMs = Date.now(), lang = "zh") {
  const zh = lang !== "en";
  const full = bucket.remainingFraction === 1;
  const resetMs = Date.parse(bucket.resetTime || "");
  if (!Number.isFinite(resetMs)) {
    if (full) return zh ? "已满额，无需等待" : "Full, no wait";
    return zh ? "重置时间暂未返回" : "Reset time unavailable";
  }

  const parts = new Intl.DateTimeFormat("en-GB", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "shortOffset",
  }).formatToParts(resetMs);
  const { year, month, day, hour, minute, timeZoneName } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const time = `${year}-${month}-${day} ${hour}:${minute} ${timeZoneName.replace("GMT", "UTC")}`;

  if (full) {
    return zh ? `已满额，无需等待 · 上游重置时间 ${time}` : `Full, no wait · Reported reset ${time}`;
  }
  if (resetMs <= nowMs) {
    return zh ? `上游重置时间 ${time} 已过 · 等待额度同步` : `Reported reset ${time} has passed · Awaiting updated quota`;
  }
  const totalMinutes = Math.ceil((resetMs - nowMs) / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  const remaining = [days && (zh ? `${days} 天` : `${days}d`), hours && (zh ? `${hours} 小时` : `${hours}h`),
    minutes && (zh ? `${minutes} 分钟` : `${minutes}m`)].filter(Boolean).join(" ");
  return zh ? `预计重置 ${time}（约 ${remaining}后）` : `Expected reset ${time} (in ${remaining})`;
}

// The desktop summary describes group membership and all active windows.
// A model can use only the quota remaining in its most restrictive window.
export function indexAntigravityQuotaDetails(payload) {
  const quotas = new Map();
  const modelDetails = new Map();
  const groupSummaries = [];
  const rawGroups = payload?.response?.groups;
  if (!Array.isArray(rawGroups)) {
    return {
      quotas,
      modelDetails,
      groups: groupSummaries,
      hasDailyWindow: false,
      windows: [],
      description: String(payload?.response?.description || ""),
    };
  }

  const seenWindows = new Set();
  for (const group of rawGroups) {
    const description = group?.description;
    if (typeof description !== "string" || !MODEL_LIST_PREFIX.test(description)) continue;
    if (!Array.isArray(group.buckets) || !group.buckets.length) continue;

    const groupName = String(group?.displayName || "").trim() || "Antigravity";
    const models = description
      .replace(MODEL_LIST_PREFIX, "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const buckets = [];
    let weekly = null;
    let fiveHour = null;
    let daily = null;
    let effective = null;
    let limitingWindow = null;
    let complete = true;

    for (const bucket of group.buckets) {
      const fraction = bucket?.remainingFraction;
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        complete = false;
        continue;
      }
      const window = normalizeQuotaWindow(bucket);
      if (window) seenWindows.add(window);
      const resetTime = validResetTime(bucket?.resetTime);
      const entry = {
        bucketId: String(bucket?.bucketId || "").trim(),
        displayName: String(bucket?.displayName || "").trim(),
        description: String(bucket?.description || "").trim(),
        window: window || null,
        remainingFraction: fraction,
        resetTime,
      };
      buckets.push(entry);
      if (window === "weekly") weekly = pickMoreRestrictive(weekly, entry);
      else if (window === "5h") fiveHour = pickMoreRestrictive(fiveHour, entry);
      else if (window === "daily") daily = pickMoreRestrictive(daily, entry);

      const nextEffective = pickMoreRestrictive(effective, entry);
      if (nextEffective !== effective) {
        effective = nextEffective;
        limitingWindow = entry.window;
      }
    }
    if (!effective || (!complete && effective.remainingFraction !== 0)) continue;
    if (effective.remainingFraction === 1) limitingWindow = null;

    const quota = { remainingFraction: effective.remainingFraction, resetTime: effective.resetTime };
    groupSummaries.push({
      groupName,
      description,
      models,
      buckets,
      weekly,
      fiveHour,
      daily,
      effective: quota,
      limitingWindow,
    });

    const detail = {
      remainingFraction: effective.remainingFraction,
      resetTime: effective.resetTime,
      limitingWindow,
      groupName,
      models,
      weekly,
      fiveHour,
      daily,
      buckets,
    };

    for (const name of models) {
      const key = modelKey(name);
      if (!key) continue;
      if (pickMoreRestrictive(quotas.get(key), quota) !== quota) continue;
      quotas.set(key, quota);
      modelDetails.set(key, detail);
    }
  }

  return {
    quotas,
    modelDetails,
    groups: groupSummaries,
    hasDailyWindow: seenWindows.has("daily"),
    windows: Array.from(seenWindows),
    description: String(payload?.response?.description || ""),
  };
}

export function indexAntigravityModelQuotas(payload) {
  return indexAntigravityQuotaDetails(payload).quotas;
}

export function findAntigravityModelQuota(quotas, label, modelId) {
  if (!quotas || typeof quotas.get !== "function") return null;
  return quotas.get(modelKey(label)) ?? quotas.get(modelKey(modelId)) ?? null;
}

export function findAntigravityModelQuotaDetail(detailsOrMap, label, modelId) {
  const map = detailsOrMap?.modelDetails && typeof detailsOrMap.modelDetails.get === "function"
    ? detailsOrMap.modelDetails
    : detailsOrMap;
  if (!map || typeof map.get !== "function") return null;
  return map.get(modelKey(label)) ?? map.get(modelKey(modelId)) ?? null;
}
