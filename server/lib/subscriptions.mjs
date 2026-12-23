import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  findAntigravityModelQuota,
  findAntigravityModelQuotaDetail,
  indexAntigravityQuotaDetails,
  readAntigravityAiCredits,
} from "./antigravity-quota.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_TTL_MS = 45_000;
const PROBE_TIMEOUT_MS = 1_500;
const AZURE_COST_CACHE_TTL_MS = 30 * 60 * 1000;
const DAEMON_FILE_RE = /^(?:hub|ls)_.*\.json$/i;

export function maskEmail(raw) {
  const s = String(raw || "").trim();
  if (!s || !s.includes("@")) return s;
  const [user, domain] = s.split("@");
  if (!user || !domain) return s;
  if (user.length <= 2) return `${user[0] || "*"}***@${domain}`;
  return `${user.slice(0, 2)}***@${domain}`;
}

function maskAccountIdentifier(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.includes("@")) return maskEmail(s);
  if (s.length <= 2) return `${s[0] || "*"}***`;
  if (s.length <= 4) return `${s.slice(0, 1)}***${s.slice(-1)}`;
  return `${s.slice(0, 2)}***${s.slice(-1)}`;
}

export function formatCompactNumber(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "—";
  const abs = Math.abs(num);
  if (abs >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
  return String(Math.round(num));
}

export function formatWindowDuration(minutes, lang = "zh") {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return "";
  const zh = lang !== "en";
  if (m % 1440 === 0) {
    const days = m / 1440;
    return zh ? `${days} 天窗口` : `${days}d window`;
  }
  if (m % 60 === 0) {
    const hours = m / 60;
    return zh ? `${hours} 小时窗口` : `${hours}h window`;
  }
  return zh ? `${m} 分钟窗口` : `${m}m window`;
}

export function formatResetLabel(resetInput, nowMs = Date.now(), lang = "zh") {
  if (resetInput == null || resetInput === "") return "";
  let tsMs = NaN;
  if (typeof resetInput === "number") {
    tsMs = resetInput > 1e12 ? resetInput : resetInput * 1000;
  } else if (typeof resetInput === "string") {
    const trimmed = resetInput.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      tsMs = n > 1e12 ? n : n * 1000;
    } else {
      tsMs = Date.parse(trimmed);
    }
  }
  if (!Number.isFinite(tsMs)) return "";
  const zh = lang !== "en";
  const diffMs = tsMs - nowMs;
  if (diffMs <= 0) return zh ? "即将重置" : "Resetting soon";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return zh ? `${mins} 分钟后重置` : `Resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 48) {
    return zh
      ? `${hours}h${remMins > 0 ? ` ${remMins}m` : ""} 后重置`
      : `Resets in ${hours}h${remMins > 0 ? ` ${remMins}m` : ""}`;
  }
  const days = Math.floor(hours / 24);
  const d = new Date(tsMs);
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return zh ? `${ymd} 重置 (${days} 天后)` : `Resets ${ymd} (${days}d)`;
}

export function toneFromRemainingPct(pct) {
  if (!Number.isFinite(pct)) return "muted";
  if (pct <= 15) return "critical";
  if (pct <= 40) return "warn";
  return "ok";
}

function clampPct(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num * 10) / 10));
}

function safeReadJsonSync(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function fetchJsonWithTimeout(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = PROBE_TIMEOUT_MS, rejectUnauthorized = true } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.request(
      parsed,
      {
        method,
        headers: {
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
          ...headers,
        },
        timeout: timeoutMs,
        ...(parsed.protocol === "https:" ? { rejectUnauthorized } : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode || 500) < 200 || (res.statusCode || 500) >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 180)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function normalizeAntigravityModelKey(label) {
  return String(label || "")
    .replace(/\s*\((High|Low|Medium|XHigh|Thinking)\)\s*$/i, "")
    .trim();
}

function classifyAntigravityBucket(cleanLabel) {
  if (/^Gemini\s+4/i.test(cleanLabel)) return { id: "gemini4", groupTitle: "Gemini 4 Pool" };
  if (/^Gemini\s+3/i.test(cleanLabel)) return { id: "gemini3", groupTitle: "Gemini 3 Pool" };
  if (/^Claude/i.test(cleanLabel)) return { id: "claude", groupTitle: "Claude Pool" };
  if (/^GPT/i.test(cleanLabel)) return { id: "gpt", groupTitle: "GPT-OSS Pool" };
  return { id: `other:${cleanLabel}`, groupTitle: cleanLabel };
}

export function groupAntigravityModels(configs, nowMs = Date.now(), lang = "zh") {
  if (!Array.isArray(configs) || configs.length === 0) {
    return { bars: [], minPct: null, limitingLabel: "", limitingReset: "", modelQuotas: {} };
  }
  const zh = lang !== "en";
  const byModel = new Map();
  const modelQuotas = {};

  for (const cfg of configs) {
    const rawLabel = String(cfg?.label || cfg?.displayName || cfg?.name || cfg?.id || "").trim();
    if (!rawLabel) continue;
    const clean = normalizeAntigravityModelKey(rawLabel);
    const q = cfg?.quotaInfo || {};
    const remFrac =
      typeof q.remainingFraction === "number"
        ? q.remainingFraction
        : Number.isFinite(cfg?.quotaPct)
        ? Number(cfg.quotaPct) / 100
        : q.resetTime
        ? 0
        : null;
    if (remFrac == null) continue;
    const remPct = clampPct(remFrac * 100);
    const resetTime = String(q.resetTime || "");
    if (cfg?.id && remPct != null) {
      modelQuotas[String(cfg.id)] = Math.round(remPct);
    }
    const existing = byModel.get(clean);
    if (!existing || (remPct != null && (existing.remPct == null || remPct < existing.remPct))) {
      byModel.set(clean, { clean, remPct, resetTime });
    }
  }

  const bucketSubgroups = new Map();
  for (const entry of byModel.values()) {
    const bucket = classifyAntigravityBucket(entry.clean);
    const resetMinuteKey = entry.resetTime ? entry.resetTime.slice(0, 16) : "";
    const subKey = `${bucket.id}|${entry.remPct}|${resetMinuteKey}`;
    const cur = bucketSubgroups.get(subKey);
    if (!cur) {
      bucketSubgroups.set(subKey, {
        bucketId: bucket.id,
        groupTitle: bucket.groupTitle,
        remPct: entry.remPct,
        resetTime: entry.resetTime,
        models: [entry.clean],
      });
    } else {
      cur.models.push(entry.clean);
    }
  }

  const bars = [];
  let minPct = null;
  let limitingLabel = "";
  let limitingReset = "";

  for (const sg of bucketSubgroups.values()) {
    let label = sg.models[0];
    if (sg.models.length > 1) {
      if (sg.bucketId === "gemini4") label = `Gemini 4 (${sg.models.map((m) => m.replace(/^Gemini\s+4\s+/i, "")).join(" / ")})`;
      else if (sg.bucketId === "gemini3") label = `Gemini 3 (${sg.models.map((m) => m.replace(/^Gemini\s+3(\.\d+)?\s*/i, "")).join(" / ")})`;
      else if (sg.bucketId === "claude") label = `Claude (${sg.models.map((m) => m.replace(/^Claude\s+/i, "")).join(" / ")})`;
      else label = `${sg.groupTitle} (${sg.models.length})`;
    }
    const usedPct = sg.remPct == null ? null : clampPct(100 - sg.remPct);
    bars.push({
      label,
      remainingPct: sg.remPct,
      usedPct,
      detail: sg.remPct == null ? "—" : zh ? `剩余 ${sg.remPct}%` : `${sg.remPct}% left`,
      subtext: formatResetLabel(sg.resetTime, nowMs, lang),
      tone: toneFromRemainingPct(sg.remPct),
    });
    if (sg.remPct != null && (minPct == null || sg.remPct < minPct)) {
      minPct = sg.remPct;
      limitingLabel = label;
      limitingReset = sg.resetTime;
    }
  }

  return { bars, minPct, limitingLabel, limitingReset, modelQuotas };
}

function formatAgyGroupLabel(rawName, zh) {
  const name = String(rawName || "").trim();
  if (!zh) return name || "Antigravity";
  if (/^gemini models$/i.test(name)) return "Gemini 模型";
  if (/^claude and gpt models$/i.test(name)) return "Claude / GPT 模型";
  return name || "Antigravity";
}

function agyWindowLabel(win, zh) {
  if (win === "weekly") return zh ? "周额度" : "Weekly";
  if (win === "5h") return zh ? "5h 滚动窗口" : "5h Window";
  if (win === "daily") return zh ? "日额度" : "Daily";
  return win || (zh ? "限额窗口" : "Window");
}

export function buildAntigravityWindowBars(quotaDetails, nowMs = Date.now(), lang = "zh") {
  const zh = lang !== "en";
  const groups = Array.isArray(quotaDetails?.groups) ? quotaDetails.groups : [];
  if (!groups.length) return null;

  const bars = [];
  const windows = [];
  let minPct = null;
  let weeklyMinPct = null;
  let fiveHourMinPct = null;
  let dailyMinPct = null;
  let limitingReset = "";

  const pctOf = (b) =>
    b && Number.isFinite(b.remainingFraction) ? Math.max(0, Math.min(100, Math.round(b.remainingFraction * 100))) : null;

  for (const g of groups) {
    const displayName = formatAgyGroupLabel(g.groupName, zh);
    const weeklyPct = pctOf(g.weekly);
    const fiveHourPct = pctOf(g.fiveHour);
    const dailyPct = pctOf(g.daily);
    const effectivePct = pctOf(g.effective);
    const modelSummary = Array.isArray(g.models) ? g.models.join(" / ") : "";

    windows.push({
      groupName: g.groupName,
      displayName,
      models: g.models || [],
      effectivePct,
      limitingWindow: g.limitingWindow || null,
      weeklyPct,
      weeklyResetAt: g.weekly?.resetTime || null,
      fiveHourPct,
      fiveHourResetAt: g.fiveHour?.resetTime || null,
      dailyPct,
      dailyResetAt: g.daily?.resetTime || null,
    });

    if (weeklyPct != null && (weeklyMinPct == null || weeklyPct < weeklyMinPct)) weeklyMinPct = weeklyPct;
    if (fiveHourPct != null && (fiveHourMinPct == null || fiveHourPct < fiveHourMinPct)) fiveHourMinPct = fiveHourPct;
    if (dailyPct != null && (dailyMinPct == null || dailyPct < dailyMinPct)) dailyMinPct = dailyPct;
    if (effectivePct != null && (minPct == null || effectivePct < minPct)) {
      minPct = effectivePct;
      limitingReset = g.effective?.resetTime || "";
    } else if (effectivePct != null && effectivePct === minPct && g.effective?.resetTime &&
        (!limitingReset || Date.parse(g.effective.resetTime) > Date.parse(limitingReset))) {
      limitingReset = g.effective.resetTime;
    }

    const orderedBuckets = [];
    if (g.weekly) orderedBuckets.push({ ...g.weekly, window: "weekly" });
    if (g.daily) orderedBuckets.push({ ...g.daily, window: "daily" });
    if (g.fiveHour) orderedBuckets.push({ ...g.fiveHour, window: "5h" });
    for (const b of g.buckets || []) {
      if (!["weekly", "daily", "5h"].includes(b.window)) orderedBuckets.push(b);
    }

    for (const b of orderedBuckets) {
      const pct = pctOf(b);
      if (pct == null) continue;
      const winLabel = agyWindowLabel(b.window, zh);
      const isLimiting = Boolean(g.limitingWindow && b.window === g.limitingWindow && pct === effectivePct);
      const subtext = b.resetTime
        ? formatResetLabel(b.resetTime, nowMs, lang)
        : pct === 100
        ? (zh ? "满额未触发重置" : "Full / unstarted")
        : "";
      bars.push({
        label: `${displayName} · ${winLabel}`,
        remainingPct: pct,
        usedPct: clampPct(100 - pct),
        detail: `${zh ? "剩余 " + pct + "%" : pct + "% left"}${isLimiting ? (zh ? "（当前瓶颈）" : " (limiting)") : ""}${modelSummary ? " · " + modelSummary : ""}`,
        subtext,
        resetAt: b.resetTime || null,
        window: b.window || null,
        groupName: g.groupName,
        models: g.models || [],
        weeklyPct,
        fiveHourPct,
        dailyPct,
        limitingWindow: g.limitingWindow || null,
        tone: toneFromRemainingPct(pct),
      });
    }
  }

  if (!bars.length) return null;
  return {
    bars,
    windows,
    minPct,
    weeklyMinPct,
    fiveHourMinPct,
    dailyMinPct,
    hasDailyWindow: Boolean(quotaDetails?.hasDailyWindow),
    limitingReset,
  };
}

function resolveHomes(config = {}, opts = {}) {
  const homeDir = config?.homeDir || opts?.homeDir || os.homedir();
  const stateDir = config?.stateDir || config?.dataDir || path.join(homeDir, ".harness-hub");
  const codexHome = config?.codexHome || opts?.codexHome || process.env.CODEX_HOME || path.join(homeDir, ".codex");
  const copilotHome = config?.copilotHome || opts?.copilotHome || process.env.COPILOT_HOME || path.join(homeDir, ".copilot");
  const claudeHome = config?.claudeHome || opts?.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude");
  const openclawHome = config?.openclawHome || opts?.openclawHome || process.env.OPENCLAW_HOME || path.join(homeDir, ".openclaw");
  const geminiHome = config?.geminiHome || opts?.geminiHome || path.join(homeDir, ".gemini");
  const azureHome = config?.azureHome || opts?.azureHome || process.env.AZURE_CONFIG_DIR || path.join(homeDir, ".azure");
  const browserOsRuntimeFile =
    config?.museBrowserosRuntimeFile ||
    opts?.museBrowserosRuntimeFile ||
    path.join(homeDir, ".browserclaw", "runtime.json");
  return {
    homeDir,
    stateDir,
    codexHome,
    copilotHome,
    claudeHome,
    openclawHome,
    geminiHome,
    azureHome,
    browserOsRuntimeFile,
  };
}

function readCopilotUsageUrl(config = {}, homes) {
  if (process.env.HARNESS_HUB_COPILOT_USAGE_URL) {
    return process.env.HARNESS_HUB_COPILOT_USAGE_URL;
  }
  if (config?.copilotUsageUrl) {
    return String(config.copilotUsageUrl);
  }
  try {
    const toml = fs.readFileSync(path.join(homes.codexHome, "config.toml"), "utf8");
    const m = toml.match(/base_url\s*=\s*"(https?:\/\/127\.0\.0\.1:\d+|https?:\/\/localhost:\d+)/i);
    if (m) return `${m[1].replace(/\/+$/, "")}/usage`;
  } catch {}
  return "";
}

async function fetchCopilotUsageViaGhCli(homes) {
  const defaultCopilotHome = path.join(os.homedir(), ".copilot");
  if (path.resolve(homes.copilotHome) !== path.resolve(defaultCopilotHome)) return null;
  try {
    const { stdout } = await execFileAsync("gh", ["api", "/copilot_internal/user"], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function formatCopilotPlanLabel(plan, sku, zh) {
  const raw = String(sku || plan || "").trim();
  if (!raw) return zh ? "GitHub Copilot" : "GitHub Copilot";
  if (/enterprise/i.test(raw)) return "Copilot Enterprise";
  if (/business/i.test(raw)) return "Copilot Business";
  if (/pro|individual/i.test(raw)) return "Copilot Pro";
  return raw.replace(/_/g, " ");
}

async function collectCopilotSubscription({ config, homes, nowMs, lang }) {
  const zh = lang !== "en";
  const usageUrl = readCopilotUsageUrl(config, homes);
  try {
    let usage = null;
    let userData = null;
    if (usageUrl) {
      usage = await fetchJsonWithTimeout(usageUrl, { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
      if (usage) {
        const baseOrigin = new URL(usageUrl).origin;
        userData = await fetchJsonWithTimeout(`${baseOrigin}/user`, { timeoutMs: 1_000 }).catch(() => null);
      }
    }
    if (!usage) {
      usage = await fetchCopilotUsageViaGhCli(homes);
    }
    if (!usage) throw new Error("copilot_usage_unavailable");
    const snap = usage?.quota_snapshots || {};
    const prem = snap.premium_interactions || {};
    const chat = snap.chat || {};
    const comp = snap.completions || {};

    const premUnlimited = Boolean(prem.unlimited);
    const premRemPct = premUnlimited ? 100 : clampPct(prem.percent_remaining);
    const premEntitlement = Number(prem.entitlement);
    const premRemaining = Number(prem.remaining);
    const premUsed =
      Number.isFinite(premEntitlement) && Number.isFinite(premRemaining)
        ? Math.max(0, Math.round((premEntitlement - premRemaining) * 10) / 10)
        : null;

    const resetIso = usage?.quota_reset_date_utc || usage?.quota_reset_date || "";
    const resetText = formatResetLabel(resetIso, nowMs, lang);
    const planLabel = formatCopilotPlanLabel(usage?.copilot_plan, usage?.access_type_sku, zh);

    const bars = [];
    if (premUnlimited) {
      bars.push({
        label: "Premium Requests",
        remainingPct: 100,
        usedPct: 0,
        detail: zh ? "无限制" : "Unlimited",
        subtext: resetText,
        tone: "ok",
      });
    } else if (premRemPct != null) {
      bars.push({
        label: "Premium Requests",
        remainingPct: premRemPct,
        usedPct: clampPct(100 - premRemPct),
        detail:
          premUsed != null && Number.isFinite(premEntitlement)
            ? `${premUsed} / ${premEntitlement} (${zh ? "剩余" : "left"} ${Math.round(premRemaining)})`
            : zh
            ? `剩余 ${premRemPct}%`
            : `${premRemPct}% left`,
        subtext: resetText,
        tone: toneFromRemainingPct(premRemPct),
      });
    }

    if (chat && (chat.unlimited || Number.isFinite(chat.percent_remaining))) {
      const chatPct = chat.unlimited ? 100 : clampPct(chat.percent_remaining);
      bars.push({
        label: "Chat & Completions",
        remainingPct: chatPct,
        usedPct: chatPct == null ? null : clampPct(100 - chatPct),
        detail: chat.unlimited && comp?.unlimited ? (zh ? "无限额度" : "Unlimited") : `${zh ? "剩余" : "left"} ${chatPct ?? "—"}%`,
        subtext: usage?.copilot_plan ? `Plan: ${usage.copilot_plan}` : "",
        tone: "ok",
      });
    }

    const rawLogin = userData?.login || userData?.email || "";
    const maskedLogin = rawLogin ? maskAccountIdentifier(rawLogin) : "";

    return {
      id: "copilot_enterprise",
      harness: "copilot",
      providerKey: "github_copilot",
      name: "GitHub Copilot",
      plan: planLabel,
      account: maskedLogin ? `@${maskedLogin}` : zh ? "本地 Copilot API" : "Local Copilot API",
      status: toneFromRemainingPct(premRemPct),
      statusLabel: premUnlimited ? (zh ? "无限制" : "Unlimited") : premRemPct != null ? `${zh ? "剩余" : "Left"} ${premRemPct}%` : zh ? "在线" : "Online",
      accent: "copilot",
      primaryPct: premRemPct,
      resetText,
      bars,
      metrics: [
        {
          label: zh ? "Premium 已用" : "Premium Used",
          value: premUsed != null && Number.isFinite(premEntitlement) ? `${premUsed} / ${premEntitlement}` : "—",
        },
        {
          label: zh ? "重置日期" : "Reset Date",
          value: resetIso ? String(resetIso).slice(0, 10) : "—",
        },
      ],
      note: "",
    };
  } catch {
    const hasCopilotState = fs.existsSync(path.join(homes.copilotHome, "config.json")) || fs.existsSync(path.join(homes.copilotHome, "session-store.db"));
    return {
      id: "copilot_enterprise",
      harness: "copilot",
      providerKey: "github_copilot",
      name: "GitHub Copilot",
      plan: "GitHub Copilot",
      account: hasCopilotState ? (zh ? "本地 CLI 已配置" : "Local CLI configured") : "—",
      status: "offline",
      statusLabel: zh ? "配额服务离线" : "Usage API offline",
      accent: "copilot",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: zh ? "本地 Copilot 配额端点未响应，无法读取实时 Premium 配额。" : "Local Copilot usage endpoint did not respond.",
    };
  }
}

function findLiveAntigravityDaemon(geminiHome) {
  const daemonDir = path.join(geminiHome, "antigravity", "daemon");
  let entries = [];
  try {
    entries = fs.readdirSync(daemonDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || !DAEMON_FILE_RE.test(entry.name)) continue;
    const full = path.join(daemonDir, entry.name);
    try {
      const lst = fs.lstatSync(full);
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size > 65_536) continue;
      if (typeof process.getuid === "function" && lst.uid !== process.getuid()) continue;
      const parsed = safeReadJsonSync(full);
      const pid = Number(parsed?.pid);
      const port = Number(parsed?.httpPort || parsed?.port);
      const token = parsed?.csrfToken;
      if (!Number.isInteger(pid) || pid < 1 || !isPidAlive(pid)) continue;
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (typeof token !== "string" || !token.trim()) continue;
      candidates.push({ port, token: token.trim(), mtimeMs: lst.mtimeMs || 0 });
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0] || null;
}

async function callAntigravityDaemonRpc(daemon, rpcPath, body, timeoutMs = PROBE_TIMEOUT_MS) {
  const payload = JSON.stringify(body);
  return fetchJsonWithTimeout(`http://127.0.0.1:${daemon.port}${rpcPath}`, {
    method: "POST",
    headers: {
      "Connect-Protocol-Version": "1",
      "x-codeium-csrf-token": daemon.token,
    },
    body: payload,
    timeoutMs,
  });
}

async function collectAntigravitySubscription({ homes, models, nowMs, lang }) {
  const zh = lang !== "en";
  const catalogModels = Array.isArray(models?.antigravity) ? models.antigravity : [];
  const daemon = findLiveAntigravityDaemon(homes.geminiHome);

  if (daemon) {
    try {
      const [statusRes, quotaSummaryRes] = await Promise.all([
        callAntigravityDaemonRpc(
          daemon,
          "/exa.language_server_pb.LanguageServerService/GetUserStatus",
          { metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } },
          PROBE_TIMEOUT_MS
        ).catch(() => null),
        callAntigravityDaemonRpc(
          daemon,
          "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary",
          { metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } },
          PROBE_TIMEOUT_MS
        ).catch(() => null),
      ]);

      const us = statusRes?.userStatus || {};
      const planInfo = us.planStatus?.planInfo || {};
      const tierName = us.userTier?.name || planInfo.planName || "Google AI";
      const rawConfigs = us.cascadeModelConfigData?.clientModelConfigs || [];
      const quotaDetails = indexAntigravityQuotaDetails(quotaSummaryRes);
      const indexedQuotas = quotaDetails.quotas;
      const pctOf = (b) => (b && Number.isFinite(b.remainingFraction) ? Math.round(b.remainingFraction * 100) : null);

      const enrichedConfigs = rawConfigs.length
        ? rawConfigs.map((cfg) => {
            const matched = findAntigravityModelQuota(indexedQuotas, cfg?.label, cfg?.modelOrAlias?.model);
            return matched ? { ...cfg, id: cfg?.modelOrAlias?.model, quotaInfo: matched } : { ...cfg, id: cfg?.modelOrAlias?.model };
          })
        : catalogModels.map((m) => {
            const matched = findAntigravityModelQuota(indexedQuotas, m.label || m.name, m.id);
            return {
              id: m.id,
              label: m.displayName || m.label || m.name || m.id,
              quotaPct: m.quotaPct,
              ...(matched ? { quotaInfo: matched } : {}),
            };
          });

      const grouped = groupAntigravityModels(enrichedConfigs, nowMs, lang);
      const modelQuotaDetails = {};
      for (const m of catalogModels) {
        if (!m?.id) continue;
        const matched = findAntigravityModelQuota(indexedQuotas, m.label || m.name, m.id);
        const detail = findAntigravityModelQuotaDetail(quotaDetails, m.label || m.name, m.id);
        if (matched && Number.isFinite(matched.remainingFraction)) {
          grouped.modelQuotas[m.id] = Math.round(matched.remainingFraction * 100);
        } else if (Number.isFinite(m.quotaPct) && grouped.modelQuotas[m.id] === undefined) {
          grouped.modelQuotas[m.id] = Math.round(m.quotaPct);
        }
        if (detail) {
          modelQuotaDetails[m.id] = {
            effectivePct: Math.round(detail.remainingFraction * 100),
            weeklyPct: pctOf(detail.weekly),
            weeklyResetAt: detail.weekly?.resetTime || null,
            fiveHourPct: pctOf(detail.fiveHour),
            fiveHourResetAt: detail.fiveHour?.resetTime || null,
            dailyPct: pctOf(detail.daily),
            dailyResetAt: detail.daily?.resetTime || null,
            limitingWindow: detail.limitingWindow || null,
            groupName: detail.groupName || "",
          };
        }
      }

      const windowSummary = buildAntigravityWindowBars(quotaDetails, nowMs, lang);
      const effectiveMinPct = windowSummary?.minPct ?? grouped.minPct;
      const effectiveReset = windowSummary?.limitingReset || grouped.limitingReset;
      const resetText = formatResetLabel(effectiveReset, nowMs, lang);
      const hasDailyWindow = Boolean(windowSummary?.hasDailyWindow);
      const aiCredits = readAntigravityAiCredits(us);
      return {
        id: "antigravity_google",
        harness: "antigravity",
        providerKey: "google_ai",
        name: "Google Antigravity",
        plan: tierName,
        account: maskEmail(us.email) || (zh ? "Antigravity 桌面端" : "Antigravity Desktop"),
        status: toneFromRemainingPct(effectiveMinPct),
        statusLabel:
          windowSummary && windowSummary.weeklyMinPct != null && windowSummary.fiveHourMinPct != null
            ? (zh
                ? `周${windowSummary.weeklyMinPct}% · 5h${windowSummary.fiveHourMinPct}%`
                : `W ${windowSummary.weeklyMinPct}% · 5h ${windowSummary.fiveHourMinPct}%`)
            : effectiveMinPct != null
            ? `${zh ? "最低池" : "Min pool"} ${effectiveMinPct}%`
            : zh
            ? "在线"
            : "Online",
        accent: "antigravity",
        primaryPct: effectiveMinPct,
        resetText,
        modelQuotas: grouped.modelQuotas,
        modelQuotaDetails,
        quotaSummary: windowSummary
          ? {
              hasDailyWindow,
              windows: quotaDetails.windows || [],
              weeklyMinPct: windowSummary.weeklyMinPct,
              fiveHourMinPct: windowSummary.fiveHourMinPct,
              dailyMinPct: windowSummary.dailyMinPct,
              groups: windowSummary.windows,
            }
          : null,
        bars: windowSummary?.bars || grouped.bars,
        metrics: [
          { label: zh ? "订阅等级" : "Tier", value: tierName },
          ...(aiCredits != null ? [{
            label: zh ? "Google AI 积分" : "Google AI credits",
            value: aiCredits.toLocaleString("en-US"),
            sub: zh ? "可用余额" : "Available balance",
          }] : []),
          ...(windowSummary
            ? [{
                label: zh ? "限额机制" : "Windows",
                value: hasDailyWindow ? (zh ? "周 / 日 / 5h" : "Weekly / Daily / 5h") : (zh ? "周额度 + 5h 窗口（无日额度）" : "Weekly + 5h (no daily)"),
              }]
            : []),
          { label: zh ? "模型数" : "Models", value: String(rawConfigs.length || catalogModels.length || 0) },
        ],
        note: windowSummary
          ? (hasDailyWindow
              ? (zh ? "同组模型共享多窗口额度，可用余量取各窗口最低值。" : "Models in a group share multiple quota windows.")
              : (zh ? "反重力采用双窗口共享限额：周额度与 5h 滚动窗口（无单独日额度），有效余量取两窗口最低值。" : "Antigravity enforces shared weekly and 5-hour rolling windows (no separate daily bucket)."))
          : "",
      };
    } catch {
      // Fall through to catalog fallback
    }
  }

  const available = catalogModels.filter((m) => Number.isFinite(m?.quotaPct) && m.quotaPct >= 0 && m.quotaPct <= 100);
  if (available.length > 0) {
    const grouped = groupAntigravityModels(
      available.map((m) => ({
        id: m.id,
        label: m.displayName || m.label || m.name || m.id,
        quotaPct: m.quotaPct,
      })),
      nowMs,
      lang
    );
    return {
      id: "antigravity_google",
      harness: "antigravity",
      providerKey: "google_ai",
      name: "Google Antigravity",
      plan: "Google AI",
      account: zh ? "Antigravity 本地目录" : "Antigravity Catalog",
      status: toneFromRemainingPct(grouped.minPct),
      statusLabel: grouped.minPct != null ? `${zh ? "最低池" : "Min pool"} ${grouped.minPct}%` : zh ? "在线" : "Online",
      accent: "antigravity",
      primaryPct: grouped.minPct,
      resetText: "",
      modelQuotas: grouped.modelQuotas,
      bars: grouped.bars,
      metrics: [{ label: zh ? "模型数" : "Models", value: String(available.length) }],
      note: "",
    };
  }

  return {
    id: "antigravity_google",
    harness: "antigravity",
    providerKey: "google_ai",
    name: "Google Antigravity",
    plan: "Google AI",
    account: "—",
    status: "offline",
    statusLabel: zh ? "应用未运行" : "Offline",
    accent: "antigravity",
    primaryPct: null,
    resetText: "",
    modelQuotas: {},
    bars: [],
    metrics: [],
    note: zh ? "Antigravity 本地守护进程未运行，启动桌面端后自动同步配额。" : "Antigravity local daemon is not running.",
  };
}

function readLatestCodexRateLimitFromRollouts(codexHome) {
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;

  const candidates = [];
  try {
    const years = fs.readdirSync(sessionsRoot).filter((d) => /^\d{4}$/.test(d)).sort().reverse().slice(0, 2);
    for (const y of years) {
      const yDir = path.join(sessionsRoot, y);
      const months = fs.readdirSync(yDir).filter((d) => /^\d{2}$/.test(d)).sort().reverse().slice(0, 2);
      for (const m of months) {
        const mDir = path.join(yDir, m);
        const days = fs.readdirSync(mDir).filter((d) => /^\d{2}$/.test(d)).sort().reverse().slice(0, 4);
        for (const d of days) {
          const dDir = path.join(mDir, d);
          for (const f of fs.readdirSync(dDir)) {
            if (!f.endsWith(".jsonl")) continue;
            const full = path.join(dDir, f);
            try {
              const st = fs.statSync(full);
              candidates.push({ full, mtimeMs: st.mtimeMs, size: st.size });
            } catch {}
          }
        }
      }
    }
  } catch {}

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of candidates.slice(0, 12)) {
    let fd = null;
    try {
      const readLen = Math.min(item.size, 262_144);
      if (readLen <= 0) continue;
      fd = fs.openSync(item.full, "r");
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, item.size - readLen));
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes('"token_count"')) continue;
        try {
          const parsed = JSON.parse(line);
          const rl = parsed?.payload?.rate_limits;
          if (rl && (rl.primary || rl.secondary)) {
            return {
              timestamp: parsed.timestamp || new Date(item.mtimeMs).toISOString(),
              rateLimits: rl,
              tokenUsage: parsed?.payload?.info?.total_token_usage || null,
            };
          }
        } catch {}
      }
    } catch {
    } finally {
      if (fd != null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  return null;
}

function readCodexSqliteStats(codexHome, nowMs) {
  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  if (!fs.existsSync(sqlitePath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true, timeout: 500 });
    const sevenDaysAgoSec = Math.floor((nowMs - 7 * 86400_000) / 1000);
    const thirtyDaysAgoSec = Math.floor((nowMs - 30 * 86400_000) / 1000);
    const r7 = db
      .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens_used), 0) AS tok FROM threads WHERE updated_at >= ?")
      .get(sevenDaysAgoSec);
    const r30 = db
      .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens_used), 0) AS tok FROM threads WHERE updated_at >= ?")
      .get(thirtyDaysAgoSec);
    const rAll = db.prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens_used), 0) AS tok FROM threads").get();
    return {
      threads7d: Number(r7?.cnt || 0),
      tokens7d: Number(r7?.tok || 0),
      threads30d: Number(r30?.cnt || 0),
      tokens30d: Number(r30?.tok || 0),
      threadsAll: Number(rAll?.cnt || 0),
      tokensAll: Number(rAll?.tok || 0),
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function readCodexAuthSummary(codexHome) {
  const auth = safeReadJsonSync(path.join(codexHome, "auth.json"));
  if (!auth) return null;
  let email = "";
  let planType = "";
  const idToken = auth?.tokens?.id_token;
  if (typeof idToken === "string" && idToken.split(".").length >= 2) {
    try {
      const payload = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
      email = payload?.email || "";
      planType = payload?.["https://api.openai.com/auth"]?.chatgpt_plan_type || "";
    } catch {}
  }
  let modelProvider = "";
  let defaultModel = "";
  try {
    const toml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    modelProvider = (toml.match(/^model_provider\s*=\s*"([^"]+)"/m) || [])[1] || "";
    defaultModel = (toml.match(/^model\s*=\s*"([^"]+)"/m) || [])[1] || "";
  } catch {}
  return {
    authMode: auth.auth_mode || "chatgpt",
    email: maskEmail(email),
    planType: planType ? planType.toUpperCase() : "ChatGPT",
    lastRefresh: auth.last_refresh || "",
    modelProvider,
    defaultModel,
  };
}

async function collectCodexSubscription({ homes, nowMs, lang }) {
  const zh = lang !== "en";
  const authInfo = readCodexAuthSummary(homes.codexHome);
  const rolloutRl = readLatestCodexRateLimitFromRollouts(homes.codexHome);
  const dbStats = readCodexSqliteStats(homes.codexHome, nowMs);

  if (!authInfo && !rolloutRl && !dbStats) {
    return {
      id: "codex_chatgpt",
      harness: "codex",
      providerKey: "chatgpt_codex",
      name: "OpenAI Codex",
      plan: "—",
      account: "—",
      status: "offline",
      statusLabel: zh ? "未配置" : "Not configured",
      accent: "codex",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: zh ? "未检测到 Codex 本地认证信息或会话数据库。" : "No local Codex auth or session database detected.",
    };
  }

  const bars = [];
  let primaryPct = null;
  let resetText = "";

  const rl = rolloutRl?.rateLimits;
  if (rl?.primary && Number.isFinite(rl.primary.used_percent)) {
    const rem = clampPct(100 - Number(rl.primary.used_percent));
    primaryPct = rem;
    resetText = formatResetLabel(rl.primary.resets_at, nowMs, lang);
    bars.push({
      label: formatWindowDuration(rl.primary.window_minutes, lang) || "Primary Window",
      remainingPct: rem,
      usedPct: clampPct(rl.primary.used_percent),
      detail: zh ? `剩余 ${rem}% · 已用 ${clampPct(rl.primary.used_percent)}%` : `${rem}% left`,
      subtext: resetText,
      tone: toneFromRemainingPct(rem),
    });
  }
  if (rl?.secondary && Number.isFinite(rl.secondary.used_percent)) {
    const rem2 = clampPct(100 - Number(rl.secondary.used_percent));
    bars.push({
      label: formatWindowDuration(rl.secondary.window_minutes, lang) || "Secondary Window",
      remainingPct: rem2,
      usedPct: clampPct(rl.secondary.used_percent),
      detail: zh ? `剩余 ${rem2}% · 已用 ${clampPct(rl.secondary.used_percent)}%` : `${rem2}% left`,
      subtext: formatResetLabel(rl.secondary.resets_at, nowMs, lang),
      tone: toneFromRemainingPct(rem2),
    });
    if (primaryPct == null || (rem2 != null && rem2 < primaryPct)) {
      primaryPct = rem2;
    }
  }

  const routedViaProxy = authInfo?.modelProvider && authInfo.modelProvider !== "openai";
  const planName = authInfo?.planType ? `ChatGPT ${authInfo.planType}` : "ChatGPT / Codex";

  return {
    id: "codex_chatgpt",
    harness: "codex",
    providerKey: "chatgpt_codex",
    name: "OpenAI Codex",
    plan: routedViaProxy ? `${planName} + ${authInfo.modelProvider}` : planName,
    account: authInfo?.email || authInfo?.authMode || "Local CLI",
    status: primaryPct != null ? toneFromRemainingPct(primaryPct) : "ok",
    statusLabel: primaryPct != null ? `${zh ? "剩余" : "Left"} ${primaryPct}%` : zh ? "已登录" : "Signed in",
    accent: "codex",
    primaryPct,
    resetText,
    bars,
    metrics: [
      { label: zh ? "近 7 天 Tokens" : "7d Tokens", value: dbStats ? formatCompactNumber(dbStats.tokens7d) : "—" },
      { label: zh ? "近 7 天会话" : "7d Threads", value: dbStats ? `${dbStats.threads7d}` : "—" },
      { label: zh ? "累计 Tokens" : "Total Tokens", value: dbStats ? formatCompactNumber(dbStats.tokensAll) : "—" },
      { label: zh ? "默认模型" : "Default Model", value: authInfo?.defaultModel || "—" },
    ],
    note: "",
  };
}

async function collectOpenClawSubscription({ config, homes, nowMs, lang }) {
  const zh = lang !== "en";
  const cfg = safeReadJsonSync(path.join(homes.openclawHome, "openclaw.json"));
  const sessionsJson = safeReadJsonSync(path.join(homes.openclawHome, "agents", "main", "sessions", "sessions.json"));

  const gwPort = Number(config?.openclawPort || cfg?.gateway?.port || 18789);
  const rawGwUrl = config?.openclawGatewayUrl || config?.openclawUrl || `http://127.0.0.1:${gwPort}/health`;
  const gwUrl = String(rawGwUrl).replace(/\/+$/, "");
  const probeUrl = gwUrl.endsWith("/health") ? gwUrl : `${gwUrl}/health`;
  const gwHealth = await fetchJsonWithTimeout(probeUrl, { timeoutMs: 1_200 }).catch(() => null);
  const gwOnline = Boolean(gwHealth?.ok || gwHealth?.status === "live");

  const providers = cfg?.models?.providers ? Object.keys(cfg.models.providers) : [];
  const primaryModel = cfg?.agents?.defaults?.model?.primary || "—";

  let sessionCount = 0;
  let recent7dTokens = 0;
  let totalTokens = 0;
  if (sessionsJson && typeof sessionsJson === "object") {
    for (const val of Object.values(sessionsJson)) {
      if (!val || typeof val !== "object") continue;
      sessionCount += 1;
      const tok = Number(val.totalTokens || 0);
      if (Number.isFinite(tok)) {
        totalTokens += tok;
        if (Number(val.updatedAt || 0) >= nowMs - 7 * 86400_000) {
          recent7dTokens += tok;
        }
      }
    }
  }

  if (!cfg && !gwOnline) {
    return {
      id: "openclaw_gateway",
      harness: "openclaw",
      providerKey: "openclaw",
      name: "OpenClaw Gateway",
      plan: "—",
      account: "—",
      status: "offline",
      statusLabel: zh ? "网关离线" : "Gateway offline",
      accent: "openclaw",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: zh ? "未检测到本地 OpenClaw 配置或网关服务。" : "Local OpenClaw gateway is not running.",
    };
  }

  return {
    id: "openclaw_gateway",
    harness: "openclaw",
    providerKey: "openclaw",
    name: "OpenClaw Multi-Provider",
    plan: `${providers.length} Providers`,
    account: gwOnline ? `Gateway :${gwPort} (${zh ? "在线" : "Online"})` : `Gateway :${gwPort} (${zh ? "离线" : "Offline"})`,
    status: gwOnline ? "ok" : "warn",
    statusLabel: gwOnline ? `${providers.length} ${zh ? "通道在线" : "Providers"}` : zh ? "网关未运行" : "Stopped",
    accent: "openclaw",
    primaryPct: null,
    resetText: "",
    bars: [],
    metrics: [
      { label: zh ? "主模型" : "Primary Model", value: String(primaryModel).replace(/^github-copilot\//, "") },
      { label: zh ? "已接入提供商" : "Providers", value: providers.slice(0, 4).join(", ") || "—" },
      { label: zh ? "近 7 天会话 Tokens" : "7d Tokens", value: formatCompactNumber(recent7dTokens) },
      { label: zh ? "活跃会话槽" : "Sessions", value: `${sessionCount}` },
    ],
    note: "",
  };
}

function readClaudeRecentUsage(claudeHome, nowMs) {
  const projectsDir = path.join(claudeHome, "projects");
  if (!fs.existsSync(projectsDir)) return { filesCount: 0, messages7d: 0, tokens7d: 0 };
  let filesCount = 0;
  let messages7d = 0;
  let tokens7d = 0;
  const cutoffMs = nowMs - 7 * 86400_000;
  try {
    for (const proj of fs.readdirSync(projectsDir).slice(0, 40)) {
      const pDir = path.join(projectsDir, proj);
      let entries;
      try {
        entries = fs.readdirSync(pDir);
      } catch {
        continue;
      }
      for (const f of entries) {
        if (!f.endsWith(".jsonl")) continue;
        filesCount += 1;
        const full = path.join(pDir, f);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.mtimeMs < cutoffMs || st.size > 8 * 1024 * 1024) continue;
        try {
          for (const line of fs.readFileSync(full, "utf8").split("\n")) {
            if (!line || !line.includes('"usage"')) continue;
            const obj = JSON.parse(line);
            const u = obj?.message?.usage;
            if (u) {
              messages7d += 1;
              tokens7d +=
                Number(u.input_tokens || 0) +
                Number(u.output_tokens || 0) +
                Number(u.cache_read_input_tokens || 0) +
                Number(u.cache_creation_input_tokens || 0);
            }
          }
        } catch {}
      }
    }
  } catch {}
  return { filesCount, messages7d, tokens7d };
}

async function collectClaudeSubscription({ homes, nowMs, lang }) {
  const zh = lang !== "en";
  const settings = safeReadJsonSync(path.join(homes.claudeHome, "settings.json"));
  const claudeRoot = safeReadJsonSync(path.join(homes.homeDir, ".claude.json"));
  const usage = readClaudeRecentUsage(homes.claudeHome, nowMs);

  const envCfg = settings?.env || {};
  const rawBaseUrl = String(envCfg.ANTHROPIC_BASE_URL || "").trim();
  const model = envCfg.ANTHROPIC_MODEL || settings?.model || "sonnet";
  const hasOauth = Boolean(claudeRoot?.oauthAccount?.emailAddress);

  let endpointLabel = "Anthropic Official";
  if (rawBaseUrl) {
    try {
      const u = new URL(rawBaseUrl);
      const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
      endpointLabel = isLoopback ? `Local Proxy (${u.port ? `:${u.port}` : "loopback"})` : "Custom Gateway";
    } catch {
      endpointLabel = "Custom Gateway";
    }
  }

  if (!settings && !claudeRoot && usage.filesCount === 0) {
    return {
      id: "claude_code",
      harness: "claude-code",
      providerKey: "claude_code",
      name: "Claude Code",
      plan: "—",
      account: "—",
      status: "offline",
      statusLabel: zh ? "未配置" : "Not configured",
      accent: "claude",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: zh ? "未检测到 Claude Code 本地配置。" : "No local Claude Code configuration detected.",
    };
  }

  return {
    id: "claude_code",
    harness: "claude-code",
    providerKey: "claude_code",
    name: "Claude Code",
    plan: hasOauth ? "Claude OAuth" : rawBaseUrl ? (zh ? "API 网关路由" : "API Gateway") : "API Key",
    account: hasOauth ? maskEmail(claudeRoot.oauthAccount.emailAddress) : endpointLabel,
    status: "ok",
    statusLabel: hasOauth ? (zh ? "OAuth 已登录" : "OAuth Active") : zh ? "网关就绪" : "Gateway Ready",
    accent: "claude",
    primaryPct: null,
    resetText: "",
    bars: [],
    metrics: [
      { label: zh ? "默认模型" : "Default Model", value: String(model) },
      { label: zh ? "近 7 天 Tokens" : "7d Tokens", value: formatCompactNumber(usage.tokens7d) },
      { label: zh ? "近 7 天响应数" : "7d Replies", value: `${usage.messages7d}` },
      { label: zh ? "本地会话文件" : "Transcripts", value: `${usage.filesCount}` },
    ],
    note: "",
  };
}

async function probeBrowserOsRuntime(runtimeFile) {
  const runtime = safeReadJsonSync(runtimeFile);
  if (!runtime || typeof runtime !== "object") {
    return { configured: false, online: false, runtimeUrl: "" };
  }
  const rawUrl = String(runtime.url || runtime.mcpUrl || "").trim();
  const pid = Number(runtime.pid || 0);
  const pidRunning = Number.isInteger(pid) && pid > 0 ? isPidAlive(pid) : false;
  if (!rawUrl) {
    return { configured: true, online: pidRunning, runtimeUrl: "" };
  }
  try {
    const parsed = new URL(rawUrl);
    const reachable = await new Promise((resolve) => {
      const client = parsed.protocol === "https:" ? https : http;
      const req = client.request(
        parsed,
        { method: "GET", timeout: 900 },
        (res) => {
          res.resume();
          resolve((res.statusCode || 500) < 500);
        }
      );
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.on("error", () => resolve(false));
      req.end();
    });
    return { configured: true, online: reachable || pidRunning, runtimeUrl: `${parsed.protocol}//${parsed.host}` };
  } catch {
    return { configured: true, online: pidRunning, runtimeUrl: "" };
  }
}

async function collectMuseSubscription({ homes, adapters, museProbeOverride = null, nowMs, lang }) {
  const zh = lang !== "en";
  let probe = museProbeOverride;
  if (!probe && adapters && typeof adapters.getAdapter === "function") {
    const museAdapter = adapters.getAdapter("muse");
    if (museAdapter && typeof museAdapter.probe === "function") {
      probe = await Promise.resolve(museAdapter.probe()).catch(() => null);
    }
  }
  if (!probe) {
    const rt = await probeBrowserOsRuntime(homes.browserOsRuntimeFile);
    probe = {
      online: rt.online,
      browserOsNeoOnline: rt.online,
      browserOsLoggedIn: rt.online,
      browserOsCookieReady: rt.configured,
      mode: rt.online ? "browseros-neo" : rt.configured ? "browseros-offline" : "unconfigured",
      detail: rt.online
        ? zh
          ? "BrowserOS MCP 在线，可同步 muse.ai 研究会话"
          : "BrowserOS MCP online"
        : rt.configured
        ? zh
          ? "BrowserOS 运行时配置存在，但服务未运行"
          : "BrowserOS runtime configured, service offline"
        : zh
        ? "未检测到 BrowserOS MCP 运行时配置"
        : "BrowserOS MCP runtime not configured",
    };
  }

  const online = Boolean(probe?.online || probe?.browserOsLoggedIn);
  const serviceOfflineWithConfig = !online && Boolean(probe?.browserOsCookieReady) && probe?.browserOsNeoOnline === false;
  const quota = probe?.quota || null;
  const hasRealQuota = quota && typeof quota.remainingPercent === "number" && Number.isFinite(quota.remainingPercent);

  const primaryPct = hasRealQuota ? clampPct(quota.remainingPercent) : null;
  const resetText = quota?.resetSubtext || "";
  const bars = [];

  if (hasRealQuota) {
    bars.push({
      label: quota.planLabel ? `${quota.planLabel} (${zh ? "周期配额" : "Cycle Quota"})` : zh ? "周期使用配额" : "Cycle Quota",
      remainingPct: primaryPct,
      usedPct: clampPct(quota.usedPercent),
      detail: `${zh ? "剩余" : "Left"} ${primaryPct}% · ${zh ? "已用" : "Used"} ${clampPct(quota.usedPercent)}%`,
      subtext: resetText,
      tone: toneFromRemainingPct(primaryPct),
    });
  }

  let status = "warn";
  if (online) {
    status = hasRealQuota ? toneFromRemainingPct(primaryPct) : "ok";
  } else if (serviceOfflineWithConfig || probe?.mode === "unconfigured") {
    status = "offline";
  }

  const statusLabel = online
    ? hasRealQuota
      ? `${zh ? "剩余" : "Left"} ${primaryPct}%`
      : zh
      ? "已就绪"
      : "Ready"
    : serviceOfflineWithConfig
    ? zh
      ? "服务离线"
      : "Service offline"
    : zh
    ? "离线"
    : "Offline";

  return {
    id: "muse_ai",
    harness: "muse",
    providerKey: "muse",
    name: "Muse (muse.ai)",
    plan: quota?.planLabel || "Web Deep Research",
    account: online
      ? "BrowserOS MCP"
      : serviceOfflineWithConfig
      ? zh
        ? "BrowserOS neo 未运行"
        : "BrowserOS not running"
      : zh
      ? "等待 BrowserOS MCP"
      : "Awaiting BrowserOS MCP",
    status,
    statusLabel,
    accent: "muse",
    primaryPct,
    resetText,
    bars,
    metrics: [
      { label: zh ? "接入通道" : "Transport", value: online ? "BrowserOS MCP" : zh ? "离线队列" : "Offline" },
      { label: zh ? "认证状态" : "Status", value: online ? (zh ? "在线" : "Online") : zh ? "未连接" : "Disconnected" },
    ],
    note: probe?.detail || "",
  };
}

async function collectGeminiCliSubscription({ homes, lang }) {
  const zh = lang !== "en";
  const settings = safeReadJsonSync(path.join(homes.geminiHome, "settings.json"));
  const accounts = safeReadJsonSync(path.join(homes.geminiHome, "google_accounts.json"));
  const hasOauthFile = fs.existsSync(path.join(homes.geminiHome, "oauth_creds.json"));

  let sessionFilesCount = 0;
  const tmpDir = path.join(homes.geminiHome, "tmp");
  if (fs.existsSync(tmpDir)) {
    try {
      for (const proj of fs.readdirSync(tmpDir).slice(0, 40)) {
        const chatsDir = path.join(tmpDir, proj, "chats");
        if (!fs.existsSync(chatsDir)) continue;
        sessionFilesCount += fs.readdirSync(chatsDir).filter((f) => f.endsWith(".json")).length;
      }
    } catch {}
  }

  const activeEmail = maskEmail(accounts?.active || "");
  const authType = settings?.security?.auth?.selectedType || (hasOauthFile ? "oauth-personal" : "");

  if (!settings && !hasOauthFile && !activeEmail && sessionFilesCount === 0) {
    return {
      id: "gemini_cli",
      harness: "gemini",
      providerKey: "gemini",
      name: "Google Gemini CLI",
      plan: "—",
      account: "—",
      status: "offline",
      statusLabel: zh ? "未登录" : "Signed out",
      accent: "gemini",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: zh ? "未检测到本地 Gemini CLI 登录凭证。" : "No local Gemini CLI credentials detected.",
    };
  }

  return {
    id: "gemini_cli",
    harness: "gemini",
    providerKey: "gemini",
    name: "Google Gemini CLI",
    plan: authType === "oauth-personal" ? "Google OAuth" : authType || "Gemini CLI",
    account: activeEmail || (hasOauthFile ? "Google OAuth" : "Local CLI"),
    status: hasOauthFile || activeEmail ? "ok" : "warn",
    statusLabel: hasOauthFile || activeEmail ? (zh ? "OAuth 已授权" : "Authorized") : zh ? "待授权" : "Pending",
    accent: "gemini",
    primaryPct: null,
    resetText: "",
    bars: [],
    metrics: [
      { label: zh ? "认证模式" : "Auth Mode", value: authType || "—" },
      { label: zh ? "本地会话数" : "Sessions", value: `${sessionFilesCount}` },
    ],
    note: "",
  };
}

export function inferAzureMonthlyCreditUsd({ offerId = "", subscriptionName = "", envOverride = "" } = {}) {
  const override = Number(envOverride);
  if (Number.isFinite(override) && override > 0) return override;
  const offer = String(offerId || "").toUpperCase();
  const name = String(subscriptionName || "");
  if (offer === "MS-AZR-0063P" || /Visual Studio Enterprise/i.test(name)) return 150;
  if (offer === "MS-AZR-0064P") return 100;
  if (offer === "MS-AZR-0059P" || offer === "MS-AZR-0062P" || /Visual Studio Professional/i.test(name)) return 50;
  if (offer === "MS-AZR-0044P" || offer === "MS-AZR-0136P") return 100;
  return null;
}

const DEFAULT_AZURE_PER_VM_MONTHLY_USD = 35;

function utcDaysInclusive(startStr, endStr) {
  const sm = String(startStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  const em = String(endStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!sm || !em) return 0;
  const sMs = Date.UTC(Number(sm[1]), Number(sm[2]) - 1, Number(sm[3]));
  const eMs = Date.UTC(Number(em[1]), Number(em[2]) - 1, Number(em[3]));
  if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || eMs < sMs) return 0;
  return Math.round((eMs - sMs) / 86400_000) + 1;
}

function classifyAzureConsumedCategory(consumedService, resourceGroup) {
  const svc = String(consumedService || "").toLowerCase();
  const rg = String(resourceGroup || "").toLowerCase();
  if (
    svc.includes("cognitiveservices") ||
    svc.includes("openai") ||
    svc.includes("machinelearning") ||
    svc.includes("bing") ||
    rg.includes("foundry") ||
    rg.includes("openai")
  ) {
    return "ai";
  }
  if (svc.includes("compute") || svc.includes("network") || svc.includes("storage") || rg.includes("vm")) {
    return "infra";
  }
  return "other";
}

function resolveAzureVmReserveConfig({ reservedVmCount, reservedVmMonthlyUsd, detectedVmGroupCount = 0 } = {}) {
  const envCount = process.env.HARNESS_HUB_AZURE_VM_COUNT;
  const envReserve = process.env.HARNESS_HUB_AZURE_VM_RESERVE_USD;
  const envPerVm = process.env.HARNESS_HUB_AZURE_PER_VM_RESERVE_USD;

  let vmCount = Math.max(0, Math.floor(Number(detectedVmGroupCount) || 0));
  if (reservedVmCount != null && Number.isFinite(Number(reservedVmCount))) {
    vmCount = Math.max(0, Math.floor(Number(reservedVmCount)));
  } else if (envCount != null && String(envCount).trim() !== "" && Number.isFinite(Number(envCount))) {
    vmCount = Math.max(0, Math.floor(Number(envCount)));
  }

  const perVmUsd =
    envPerVm != null && String(envPerVm).trim() !== "" && Number.isFinite(Number(envPerVm))
      ? Math.max(0, Number(envPerVm))
      : DEFAULT_AZURE_PER_VM_MONTHLY_USD;

  let baseReserveUsd = vmCount * perVmUsd;
  if (reservedVmMonthlyUsd != null && Number.isFinite(Number(reservedVmMonthlyUsd))) {
    baseReserveUsd = Math.max(0, Number(reservedVmMonthlyUsd));
  } else if (envReserve != null && String(envReserve).trim() !== "" && Number.isFinite(Number(envReserve))) {
    baseReserveUsd = Math.max(0, Number(envReserve));
  }

  return {
    reservedVmCount: vmCount,
    configuredVmReserveUsd: Math.round(baseReserveUsd * 100) / 100,
  };
}

function isAzureNonFoundryAiRow(p) {
  const haystack = [
    p?.consumedService,
    p?.product,
    p?.meterCategory,
    p?.meterName,
    p?.meterDetails?.meterCategory,
    p?.meterDetails?.meterName,
  ]
    .filter(Boolean)
    .join(" ");
  return /bing|web\s*iq/i.test(haystack);
}

function extractAzurePartialDayHours(p) {
  const svc = String(p?.consumedService || "").toLowerCase();
  const prod = String(p?.product || p?.meterDetails?.meterName || "").toLowerCase();
  const isHourlyInfra =
    (svc.includes("compute") && prod.includes("virtual machines")) ||
    (svc.includes("network") && (prod.includes("ip addresses") || prod.includes("static public ip")));
  if (!isHourlyInfra) return null;
  const qty = Number(p?.quantity);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 24) return null;
  return qty;
}

export function summarizeAzureUsageDetails(
  items,
  {
    periodStart = "",
    periodEnd = "",
    subscriptionName = "",
    reservedVmCount = null,
    reservedVmMonthlyUsd = null,
    nowMs = Date.now(),
    lang = "zh",
  } = {}
) {
  const list = Array.isArray(items) ? items : [];
  let totalCost = 0;
  let infraCost = 0;
  let aiCost = 0;
  let currency = "USD";
  let offerId = "";
  let latestUsageDate = "";

  const byGroup = new Map();
  const aiByDay = new Map();
  const foundryAiByDay = new Map();
  const maxHoursByDay = new Map();
  const computeGroups = new Set();
  const recent7dCutoffMs = nowMs - 7 * 86400_000;
  let recent7dCost = 0;
  const recent7dDates = new Set();

  for (const row of list) {
    const p = row?.properties || row || {};
    const cost = Number(p.cost ?? p.pretaxCost ?? 0);
    if (!Number.isFinite(cost)) continue;
    totalCost += cost;
    const category = classifyAzureConsumedCategory(p.consumedService, p.resourceGroup);
    if (category === "infra") infraCost += cost;
    else if (category === "ai") aiCost += cost;

    if (p.billingCurrency && typeof p.billingCurrency === "string") currency = p.billingCurrency;
    if (p.offerId && typeof p.offerId === "string" && !offerId) offerId = p.offerId;

    const rawDate = typeof p.date === "string" ? p.date.slice(0, 10) : "";
    if (rawDate && rawDate > latestUsageDate) latestUsageDate = rawDate;
    if (rawDate) {
      if (category === "ai" && cost > 0) {
        aiByDay.set(rawDate, (aiByDay.get(rawDate) || 0) + cost);
        if (!isAzureNonFoundryAiRow(p)) {
          foundryAiByDay.set(rawDate, (foundryAiByDay.get(rawDate) || 0) + cost);
        }
      }
      const hrs = extractAzurePartialDayHours(p);
      if (hrs != null) {
        maxHoursByDay.set(rawDate, Math.max(maxHoursByDay.get(rawDate) || 0, hrs));
      }
      const dMs = Date.parse(`${rawDate}T00:00:00Z`);
      if (Number.isFinite(dMs) && dMs >= recent7dCutoffMs) {
        recent7dCost += cost;
        recent7dDates.add(rawDate);
      }
    }

    const rgRaw = String(p.resourceGroup || "").trim();
    const svc = String(p.consumedService || "").replace(/^Microsoft\./i, "");
    if (/^compute$/i.test(svc) && cost > 0) {
      computeGroups.add(rgRaw ? rgRaw.toLowerCase() : "default-compute");
    }
    const key = rgRaw ? rgRaw.toLowerCase() : svc ? `svc:${svc.toLowerCase()}` : "other";
    const prev = byGroup.get(key) || { label: rgRaw ? rgRaw.toLowerCase() : svc || "Other", cost: 0, services: new Set() };
    prev.cost += cost;
    if (svc) prev.services.add(svc);
    byGroup.set(key, prev);
  }

  const monthlyCreditUsd = inferAzureMonthlyCreditUsd({
    offerId,
    subscriptionName,
    envOverride: process.env.HARNESS_HUB_AZURE_CREDIT_USD || "",
  });

  const usedUsd = Math.round(totalCost * 100) / 100;
  const infraUsedUsd = Math.round(infraCost * 100) / 100;
  const aiUsedUsd = Math.round(aiCost * 100) / 100;
  const grossRemainingUsd =
    monthlyCreditUsd != null ? Math.max(0, Math.round((monthlyCreditUsd - usedUsd) * 100) / 100) : null;
  const grossRemainingPct =
    monthlyCreditUsd != null && monthlyCreditUsd > 0 ? clampPct((grossRemainingUsd / monthlyCreditUsd) * 100) : null;

  const { reservedVmCount: vmCount, configuredVmReserveUsd } = resolveAzureVmReserveConfig({
    reservedVmCount,
    reservedVmMonthlyUsd,
    detectedVmGroupCount: computeGroups.size,
  });

  let projectedInfraCycleUsd = 0;
  const cycleDays = utcDaysInclusive(periodStart, periodEnd);
  const rawElapsedDays = latestUsageDate ? utcDaysInclusive(periodStart, latestUsageDate) : 0;
  const latestDayHours = latestUsageDate ? maxHoursByDay.get(latestUsageDate) : null;
  const partialDayFraction =
    latestDayHours != null ? Math.max(0.1, Math.min(1, latestDayHours / 24)) : 1;
  const elapsedDays = rawElapsedDays > 0 ? Math.max(1, rawElapsedDays - 1 + partialDayFraction) : 0;
  if ((vmCount > 0 || configuredVmReserveUsd > 0) && cycleDays > 0 && elapsedDays >= 3 && infraCost > 0) {
    const remainingDays = Math.max(0, cycleDays - elapsedDays);
    projectedInfraCycleUsd = infraCost + remainingDays * (infraCost / elapsedDays);
  }

  const vmCycleReserveUsd =
    monthlyCreditUsd != null
      ? Math.round(
          Math.min(
            monthlyCreditUsd,
            Math.max(configuredVmReserveUsd, vmCount > 0 ? infraUsedUsd : 0, projectedInfraCycleUsd)
          ) * 100
        ) / 100
      : Math.round(Math.max(configuredVmReserveUsd, projectedInfraCycleUsd) * 100) / 100;
  const vmRemainingReserveUsd = Math.max(0, Math.round((vmCycleReserveUsd - infraUsedUsd) * 100) / 100);
  const modelCycleBudgetUsd =
    monthlyCreditUsd != null ? Math.max(0, Math.round((monthlyCreditUsd - vmCycleReserveUsd) * 100) / 100) : null;

  const remainingUsd =
    grossRemainingUsd != null ? Math.max(0, Math.round((grossRemainingUsd - vmRemainingReserveUsd) * 100) / 100) : null;
  const remainingPct =
    remainingUsd != null && monthlyCreditUsd != null && monthlyCreditUsd > 0
      ? vmCycleReserveUsd > 0
        ? modelCycleBudgetUsd > 0
          ? clampPct((remainingUsd / modelCycleBudgetUsd) * 100)
          : 0
        : clampPct((remainingUsd / monthlyCreditUsd) * 100)
      : null;
  const usedPct = remainingPct != null ? clampPct(100 - remainingPct) : null;

  let nextResetIso = "";
  if (periodEnd && /^\d{4}-\d{2}-\d{2}$/.test(periodEnd)) {
    const endMs = Date.parse(`${periodEnd}T00:00:00Z`);
    if (Number.isFinite(endMs)) {
      nextResetIso = new Date(endMs + 86400_000).toISOString();
    }
  }

  const sym = currency === "USD" ? "$" : `${currency} `;
  const breakdown = Array.from(byGroup.values())
    .filter((g) => g.cost >= 0.01)
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 4)
    .map((g) => {
      const svcs = Array.from(g.services).slice(0, 2).join("/");
      return {
        label: g.label,
        sublabel: svcs,
        value: `${sym}${g.cost.toFixed(2)}`,
      };
    });

  const avgDaily7d = recent7dDates.size > 0 ? Math.round((recent7dCost / recent7dDates.size) * 100) / 100 : null;

  const billedAiByDay = {};
  for (const [d, v] of Array.from(aiByDay.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    billedAiByDay[d] = Number(v.toFixed(4));
  }
  const billedFoundryAiByDay = {};
  for (const [d, v] of Array.from(foundryAiByDay.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    billedFoundryAiByDay[d] = Number(v.toFixed(4));
  }

  return {
    currency,
    offerId,
    monthlyCreditUsd,
    usedUsd,
    infraUsedUsd,
    aiUsedUsd,
    billedAiByDay,
    billedFoundryAiByDay,
    elapsedDays: Number(elapsedDays.toFixed(2)),
    projectedInfraCycleUsd: Number(projectedInfraCycleUsd.toFixed(2)),
    grossRemainingUsd,
    grossRemainingPct,
    reservedVmCount: vmCount,
    vmCycleReserveUsd,
    vmRemainingReserveUsd,
    modelCycleBudgetUsd,
    billedAvailableUsd: remainingUsd,
    remainingUsd,
    remainingPct,
    usedPct,
    periodStart,
    periodEnd,
    latestUsageDate,
    nextResetAt: nextResetIso,
    resetText: formatResetLabel(nextResetIso, nowMs, lang),
    recent7dAvgUsd: avgDaily7d,
    breakdown,
  };
}

export function readUnbilledLocalAstraUsage({
  latestUsageDate = "",
  periodStart = "",
  periodEnd = "",
  billedAiByDay = null,
  billedFoundryAiByDay = null,
  monitorAiByDay = null,
  settlementWindowHours = Number(process.env.HARNESS_HUB_AZURE_SETTLEMENT_HOURS) || 744,
  auditPathOverride = "",
  homes = [],
  nowMs = Date.now(),
} = {}) {
  if (process.env.HARNESS_HUB_AZURE_DISABLE_UNBILLED_EST === "1") {
    return { reqCount: 0, grossEstUsd: 0, auditGrossEstUsd: 0, monitorGrossEstUsd: 0, estUsd: 0, unbilledSource: "none", cutoffIso: "" };
  }
  const baseHome = Array.isArray(homes) && homes[0] ? homes[0] : os.homedir();
  const auditPath =
    auditPathOverride ||
    process.env.ASTRA_LIMITER_AUDIT_PATH ||
    path.join(baseHome, ".local", "state", "azure-astra-limiter", "requests.jsonl");
  const dailyBilledLedger =
    billedFoundryAiByDay && typeof billedFoundryAiByDay === "object"
      ? billedFoundryAiByDay
      : billedAiByDay && typeof billedAiByDay === "object"
      ? billedAiByDay
      : null;
  const hasDailyAiLedger = Boolean(dailyBilledLedger);
  const hasMonitorLedger = Boolean(monitorAiByDay && typeof monitorAiByDay === "object" && Object.keys(monitorAiByDay).length > 0);
  let cutoffIso = "";
  if (hasDailyAiLedger || hasMonitorLedger) {
    const rollingIso = new Date(nowMs - Math.max(1, Number(settlementWindowHours) || 744) * 3600_000).toISOString();
    const periodIso =
      periodStart && /^\d{4}-\d{2}-\d{2}$/.test(periodStart) ? `${periodStart}T00:00:00.000Z` : "";
    cutoffIso = periodIso && periodIso > rollingIso ? periodIso : rollingIso;
  } else {
    cutoffIso =
      latestUsageDate && /^\d{4}-\d{2}-\d{2}$/.test(latestUsageDate)
        ? `${latestUsageDate}T23:59:59.999Z`
        : periodStart && /^\d{4}-\d{2}-\d{2}$/.test(periodStart)
        ? `${periodStart}T00:00:00.000Z`
        : "";
  }
  if (!cutoffIso) {
    return { reqCount: 0, grossEstUsd: 0, auditGrossEstUsd: 0, monitorGrossEstUsd: 0, estUsd: 0, unbilledSource: "none", cutoffIso: "" };
  }
  try {
    const hasFile = fs.existsSync(auditPath);
    const lines = hasFile ? fs.readFileSync(auditPath, "utf8").split("\n") : [];
    let reqCount = 0;
    let auditGrossUsd = 0;
    const byDayAuditUsd = new Map();
    for (const line of lines) {
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.status !== 200) continue;
      const ts = String(rec.ts || "");
      if (!ts || ts <= cutoffIso) continue;
      const rawActualInput = Number(rec.actualInputTokens);
      const inputTok =
        Number.isFinite(rawActualInput) && rawActualInput > 0
          ? rawActualInput
          : rec.clientAbortedMidStream
          ? Math.max(0, Number(rec.estInputTokens) || 0)
          : 0;
      if (!Number.isFinite(inputTok) || inputTok <= 0) continue;
      const cachedTok = Math.max(0, Math.min(inputTok, Number(rec.cachedTokens ?? rec.actualCachedTokens) || 0));
      const nonCachedTok = Math.max(0, inputTok - cachedTok);
      const outputTok = Math.max(0, Number(rec.actualOutputTokens) || 0);
      const pool = String(rec.routedPool || "").toLowerCase();
      const dep = String(rec.deployment || "").toLowerCase();
      const isDataZone = pool.includes("eu") || pool.includes("eus") || pool.includes("dz") || dep.includes("-eu");
      const isLongCtx = inputTok > 272_000 && inputTok <= 400_000;
      const inMult = isLongCtx ? 2 : 1;
      const cachedRate = isDataZone ? 0.44 : 0.4;
      const writeRate = isDataZone ? 11.0 : 10.0;
      const outRate = isLongCtx ? (isDataZone ? 66.0 : 60.0) : isDataZone ? 44.0 : 40.0;
      const usd = (cachedTok * cachedRate * inMult + nonCachedTok * writeRate * inMult + outputTok * outRate) / 1_000_000;
      if (usd <= 0) continue;
      auditGrossUsd += usd;
      reqCount += 1;
      const day = ts.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        byDayAuditUsd.set(day, (byDayAuditUsd.get(day) || 0) + usd);
      }
    }
    let monitorGrossUsd = 0;
    const byDayMonitorUsd = new Map();
    if (hasMonitorLedger) {
      for (const [day, rawVal] of Object.entries(monitorAiByDay)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
        if (periodStart && day < periodStart) continue;
        if (periodEnd && day > periodEnd) continue;
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val <= 0) continue;
        byDayMonitorUsd.set(day, val);
        monitorGrossUsd += val;
      }
    }
    const allDays = new Set([...byDayAuditUsd.keys(), ...byDayMonitorUsd.keys()]);
    let grossEstUsd = auditGrossUsd;
    let netEstUsd = auditGrossUsd;
    if (allDays.size > 0 && (hasDailyAiLedger || byDayMonitorUsd.size > 0)) {
      grossEstUsd = 0;
      netEstUsd = 0;
      for (const day of allDays) {
        const dayExpected = Math.max(byDayAuditUsd.get(day) || 0, byDayMonitorUsd.get(day) || 0);
        grossEstUsd += dayExpected;
        const billedAi = hasDailyAiLedger ? Math.max(0, Number(dailyBilledLedger[day]) || 0) : 0;
        netEstUsd += Math.max(0, dayExpected - billedAi);
      }
    }
    const unbilledSource =
      auditGrossUsd > 0 && monitorGrossUsd > 0
        ? "audit+azure_monitor"
        : monitorGrossUsd > 0
        ? "azure_monitor"
        : auditGrossUsd > 0
        ? "audit"
        : "none";
    return {
      reqCount,
      grossEstUsd: Number(grossEstUsd.toFixed(2)),
      auditGrossEstUsd: Number(auditGrossUsd.toFixed(2)),
      monitorGrossEstUsd: Number(monitorGrossUsd.toFixed(2)),
      estUsd: Number(netEstUsd.toFixed(2)),
      unbilledSource,
      cutoffIso,
    };
  } catch {
    return { reqCount: 0, grossEstUsd: 0, auditGrossEstUsd: 0, monitorGrossEstUsd: 0, estUsd: 0, unbilledSource: "none", cutoffIso };
  }
}

async function fetchAzureMonitorAstraByDay({ baseMgmt, periodStart, periodEnd, authHeaders, nowMs }) {
  try {
    const acctsRes = await fetchJsonWithTimeout(
      `${baseMgmt}/resources?$filter=${encodeURIComponent("resourceType eq 'Microsoft.CognitiveServices/accounts'")}&api-version=2021-04-01`,
      { headers: authHeaders, timeoutMs: PROBE_TIMEOUT_MS }
    );
    if (!Array.isArray(acctsRes?.value)) return {};
    const endCapMs = Date.parse(`${periodEnd}T23:59:59Z`);
    const timespanEndMs = Number.isFinite(endCapMs) ? Math.min(nowMs + 3600_000, endCapMs + 1000) : nowMs;
    const timespan = `${periodStart}T00:00:00Z/${new Date(timespanEndMs).toISOString().replace(/\.\d{3}Z$/, "Z")}`;
    const metricNames = [
      "ProcessedPromptTokens",
      "GeneratedTokens",
      "AzureOpenAIContextTokensCached",
      "AzureOpenAIContextTokensCachedWrite",
      "AzureOpenAILongContextContextTokens",
      "AzureOpenAILongContextGeneratedTokens",
      "AzureOpenAILongContextContextCachedTokens",
      "AzureOpenAILongContextContextCacheWriteTokens",
    ].join(",");

    const dailyUsd = new Map();
    for (const acct of acctsRes.value) {
      const rid = String(acct?.id || "");
      if (!rid.startsWith("/")) continue;
      const depRes = await fetchJsonWithTimeout(
        `https://management.azure.com${rid}/deployments?api-version=2024-10-01`,
        { headers: authHeaders, timeoutMs: PROBE_TIMEOUT_MS }
      ).catch(() => null);
      const skuByDep = new Map();
      for (const d of Array.isArray(depRes?.value) ? depRes.value : []) {
        const depName = String(d?.name || "");
        const modelName = String(d?.properties?.model?.name || "");
        if (/gpt-6\.3-astra/i.test(modelName) || /gpt-6\.3-astra/i.test(depName)) {
          skuByDep.set(depName, String(d?.sku?.name || "").toLowerCase().includes("datazone"));
        }
      }
      if (skuByDep.size === 0) continue;

      const mUrl =
        `https://management.azure.com${rid}/providers/Microsoft.Insights/metrics` +
        `?api-version=2023-10-01&timespan=${encodeURIComponent(timespan)}&interval=P1D` +
        `&metricnames=${encodeURIComponent(metricNames)}&aggregation=Total` +
        `&$filter=${encodeURIComponent("ModelDeploymentName eq '*'")}`;
      const mRes = await fetchJsonWithTimeout(mUrl, { headers: authHeaders, timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
      if (!Array.isArray(mRes?.value)) continue;

      const bucket = new Map();
      for (const metric of mRes.value) {
        const mName = String(metric?.name?.value || "");
        for (const ts of Array.isArray(metric?.timeseries) ? metric.timeseries : []) {
          const depName = String(ts?.metadatavalues?.[0]?.value || "");
          if (!skuByDep.has(depName)) continue;
          for (const pt of Array.isArray(ts?.data) ? ts.data : []) {
            const val = Number(pt?.total || 0);
            if (!Number.isFinite(val) || val <= 0) continue;
            const day = String(pt?.timeStamp || "").slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
            const key = `${day}|${depName}`;
            let row = bucket.get(key);
            if (!row) {
              row = { day, depName, isDataZone: skuByDep.get(depName) };
              bucket.set(key, row);
            }
            row[mName] = (row[mName] || 0) + val;
          }
        }
      }

      for (const row of bucket.values()) {
        const dz = Boolean(row.isDataZone);
        const rUc = dz ? 8.8 : 8.0;
        const rCw = dz ? 11.0 : 10.0;
        const rCa = dz ? 0.44 : 0.4;
        const rOut = dz ? 44.0 : 40.0;
        const prompt = Number(row.ProcessedPromptTokens || 0);
        const ca = Number(row.AzureOpenAIContextTokensCached || 0);
        const cw = Number(row.AzureOpenAIContextTokensCachedWrite || 0);
        const rem = Math.max(0, prompt - ca - cw);
        const out = Number(row.GeneratedTokens || 0);
        const lPrompt = Number(row.AzureOpenAILongContextContextTokens || 0);
        const lCa = Number(row.AzureOpenAILongContextContextCachedTokens || 0);
        const lCw = Number(row.AzureOpenAILongContextContextCacheWriteTokens || 0);
        const lRem = Math.max(0, lPrompt - lCa - lCw);
        const lOut = Number(row.AzureOpenAILongContextGeneratedTokens || 0);
        const usd =
          (ca * rCa + cw * rCw + rem * rUc + out * rOut + lCa * rCa * 2 + lCw * rCw * 2 + lRem * rUc * 2 + lOut * rOut * 1.5) /
          1_000_000;
        if (usd > 0) {
          dailyUsd.set(row.day, (dailyUsd.get(row.day) || 0) + usd);
        }
      }
    }
    const result = {};
    for (const [day, val] of Array.from(dailyUsd.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      result[day] = Number(val.toFixed(4));
    }
    return result;
  } catch {
    return {};
  }
}

function readLocalAzureProfile(azureHome) {
  const rawBuf = (() => {
    try {
      return fs.readFileSync(path.join(azureHome, "azureProfile.json"));
    } catch {
      return null;
    }
  })();
  if (!rawBuf && !process.env.HARNESS_HUB_AZURE_SUBSCRIPTION_ID) return null;

  let parsed = null;
  if (rawBuf) {
    try {
      const text = rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf ? rawBuf.subarray(3).toString("utf8") : rawBuf.toString("utf8");
      parsed = JSON.parse(text);
    } catch {}
  }

  const subs = Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [];
  const envSubId = String(process.env.HARNESS_HUB_AZURE_SUBSCRIPTION_ID || "").trim();
  const chosen =
    (envSubId && subs.find((s) => String(s?.id || "").toLowerCase() === envSubId.toLowerCase())) ||
    subs.find((s) => s?.isDefault && String(s?.state || "").toLowerCase() === "enabled") ||
    subs.find((s) => String(s?.state || "").toLowerCase() === "enabled") ||
    subs[0] ||
    (envSubId ? { id: envSubId, name: "Azure Subscription", state: "Enabled", user: {} } : null);

  if (!chosen?.id) return null;
  return {
    subscriptionId: String(chosen.id),
    subscriptionName: String(chosen.name || "Azure Subscription"),
    state: String(chosen.state || "Enabled"),
    userEmail: maskEmail(chosen.user?.name || ""),
  };
}

async function collectOptionalAzureSubscription({ homes, azureCostCache, nowMs, lang }) {
  const profile = readLocalAzureProfile(homes.azureHome);
  if (!profile) return null;

  const zh = lang !== "en";
  if (azureCostCache.card && nowMs - azureCostCache.at < AZURE_COST_CACHE_TTL_MS) {
    return { ...azureCostCache.card };
  }

  let token = "";
  if (process.env.HARNESS_HUB_ENABLE_AZURE_LIVE_PROBE === "1") {
    try {
      const { stdout } = await execFileAsync(
        "az",
        ["account", "get-access-token", "--subscription", profile.subscriptionId, "--only-show-errors", "--output", "json"],
        {
          timeout: PROBE_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
          env: {
            ...process.env,
            AZURE_CORE_NO_COLOR: "1",
            AZURE_CORE_ONLY_SHOW_ERRORS: "1",
            AZURE_CORE_LOGIN_EXPERIENCE_V2: "off",
          },
        }
      );
      const tokJson = JSON.parse(stdout);
      token = String(tokJson?.accessToken || "");
    } catch {
      token = "";
    }
  }

  if (token) {
    try {
      const baseMgmt = `https://management.azure.com/subscriptions/${encodeURIComponent(profile.subscriptionId)}`;
      const authHeaders = { Authorization: `Bearer ${token}` };
      const periodsJson = await fetchJsonWithTimeout(
        `${baseMgmt}/providers/Microsoft.Billing/billingPeriods?api-version=2018-03-01-preview&$top=3`,
        { headers: authHeaders, timeoutMs: PROBE_TIMEOUT_MS }
      );
      const periods = Array.isArray(periodsJson?.value) ? periodsJson.value : [];
      const todayYmd = new Date(nowMs).toISOString().slice(0, 10);
      const activePeriod =
        periods.find((bp) => {
          const s = bp?.properties?.billingPeriodStartDate || "";
          const e = bp?.properties?.billingPeriodEndDate || "";
          return s && e && s <= todayYmd && todayYmd <= e;
        }) || periods[0];

      if (activePeriod?.name) {
        const usageJson = await fetchJsonWithTimeout(
          `${baseMgmt}/providers/Microsoft.Billing/billingPeriods/${encodeURIComponent(activePeriod.name)}/providers/Microsoft.Consumption/usageDetails?api-version=2023-05-01&$top=500`,
          { headers: authHeaders, timeoutMs: PROBE_TIMEOUT_MS }
        );
        const sum = summarizeAzureUsageDetails(usageJson?.value || [], {
          periodStart: activePeriod.properties?.billingPeriodStartDate || "",
          periodEnd: activePeriod.properties?.billingPeriodEndDate || "",
          subscriptionName: profile.subscriptionName,
          nowMs,
          lang,
        });
        const monitorAiByDay = await fetchAzureMonitorAstraByDay({
          baseMgmt,
          periodStart: sum.periodStart,
          periodEnd: sum.periodEnd,
          authHeaders,
          nowMs,
        });
        const sym = sum.currency === "USD" ? "$" : `${sum.currency} `;
        const hasCap = sum.monthlyCreditUsd != null;
        const unbilledLocal = hasCap
          ? readUnbilledLocalAstraUsage({
              latestUsageDate: sum.latestUsageDate,
              periodStart: sum.periodStart,
              periodEnd: sum.periodEnd,
              billedAiByDay: sum.billedAiByDay || null,
              billedFoundryAiByDay: sum.billedFoundryAiByDay || null,
              monitorAiByDay,
              homes,
              nowMs,
            })
          : { reqCount: 0, grossEstUsd: 0, auditGrossEstUsd: 0, monitorGrossEstUsd: 0, estUsd: 0, unbilledSource: "none", cutoffIso: "" };
        const effectiveRemainingUsd =
          hasCap && sum.remainingUsd != null
            ? Math.max(0, Math.round((sum.remainingUsd - unbilledLocal.estUsd) * 100) / 100)
            : sum.remainingUsd;
        const effectiveRemainingPct =
          hasCap && effectiveRemainingUsd != null && sum.monthlyCreditUsd > 0
            ? sum.vmCycleReserveUsd > 0
              ? sum.modelCycleBudgetUsd > 0
                ? clampPct((effectiveRemainingUsd / sum.modelCycleBudgetUsd) * 100)
                : 0
              : clampPct((effectiveRemainingUsd / sum.monthlyCreditUsd) * 100)
            : sum.remainingPct;
        const effectiveUsedPct = effectiveRemainingPct != null ? clampPct(100 - effectiveRemainingPct) : sum.usedPct;
        const hasVmReserve = hasCap && sum.vmCycleReserveUsd > 0;
        const bars = hasCap
          ? hasVmReserve
            ? [
                {
                  label: zh
                    ? `模型可用额度 (已预留 ${sum.reservedVmCount || 1} 台 VM)`
                    : `Available Model Credit (${sum.reservedVmCount || 1} VM Reserved)`,
                  remainingPct: effectiveRemainingPct,
                  usedPct: effectiveUsedPct,
                  detail: `${zh ? "可用" : "Avail"} ${sym}${effectiveRemainingUsd.toFixed(2)} / ${sym}${sum.modelCycleBudgetUsd}${
                    unbilledLocal.estUsd > 0
                      ? zh
                        ? ` · 账面 ${sym}${sum.remainingUsd.toFixed(2)} - 本期未入账 ~${sym}${unbilledLocal.estUsd.toFixed(2)}`
                        : ` · Billed ${sym}${sum.remainingUsd.toFixed(2)} - Pending ~${sym}${unbilledLocal.estUsd.toFixed(2)}`
                      : ` (${effectiveRemainingPct}%)`
                  }`,
                  subtext: [
                    zh
                      ? `总剩 ${sym}${sum.grossRemainingUsd.toFixed(2)} / ${sym}${sum.monthlyCreditUsd}`
                      : `Gross ${sym}${sum.grossRemainingUsd.toFixed(2)} / ${sym}${sum.monthlyCreditUsd}`,
                    zh
                      ? `预留 VM ${sym}${sum.vmCycleReserveUsd.toFixed(0)} (待付 ${sym}${sum.vmRemainingReserveUsd.toFixed(2)})`
                      : `VM reserve ${sym}${sum.vmCycleReserveUsd.toFixed(0)} (held ${sym}${sum.vmRemainingReserveUsd.toFixed(2)})`,
                    sum.resetText,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  tone: toneFromRemainingPct(effectiveRemainingPct),
                },
              ]
            : [
                {
                  label: zh ? `月度额度 (${sum.periodStart} ~ ${sum.periodEnd})` : `Monthly Credit (${sum.periodStart} ~ ${sum.periodEnd})`,
                  remainingPct: effectiveRemainingPct,
                  usedPct: effectiveUsedPct,
                  detail: `${zh ? "剩余" : "Left"} ${sym}${effectiveRemainingUsd.toFixed(2)} / ${sym}${sum.monthlyCreditUsd} (${effectiveRemainingPct}%)`,
                  subtext: sum.resetText,
                  tone: toneFromRemainingPct(effectiveRemainingPct),
                },
              ]
          : [];
        const card = {
          id: "azure_grant",
          harness: "azure",
          providerKey: "azure_grant",
          name: "Microsoft Azure",
          plan: hasCap ? `${profile.subscriptionName} (${sym}${sum.monthlyCreditUsd}/mo)` : profile.subscriptionName,
          account: profile.userEmail || "Azure CLI",
          status: hasCap ? toneFromRemainingPct(effectiveRemainingPct) : "ok",
          statusLabel: hasCap
            ? `${hasVmReserve ? (zh ? "可用" : "Avail") : zh ? "剩余" : "Left"} ${sym}${effectiveRemainingUsd.toFixed(2)}`
            : `${zh ? "已用" : "Used"} ${sym}${sum.usedUsd.toFixed(2)}`,
          accent: "azure",
          primaryPct: effectiveRemainingPct,
          resetText: sum.resetText,
          bars,
          metrics: hasVmReserve
            ? [
                { label: zh ? "模型可用" : "Model Avail", value: `${sym}${effectiveRemainingUsd.toFixed(2)}` },
                { label: zh ? "VM 待付预留" : "VM Reserve", value: `${sym}${sum.vmRemainingReserveUsd.toFixed(2)}` },
                { label: zh ? "账单总剩余" : "Gross Left", value: `${sym}${sum.grossRemainingUsd.toFixed(2)}` },
              ]
            : [
                { label: zh ? "本期已用" : "Used", value: `${sym}${sum.usedUsd.toFixed(2)}` },
                { label: zh ? "本期剩余" : "Remaining", value: hasCap ? `${sym}${effectiveRemainingUsd.toFixed(2)}` : "—" },
              ],
          breakdown: sum.breakdown,
          azureRemainingUsd: effectiveRemainingUsd,
          azureBilledAvailableUsd: sum.remainingUsd,
          azureUnbilledAiEstUsd: unbilledLocal.estUsd,
          azureRemainingPct: effectiveRemainingPct,
          azureUsedUsd: sum.usedUsd,
          azureGrossRemainingUsd: sum.grossRemainingUsd,
          azureVmReserveUsd: sum.vmCycleReserveUsd,
          azureVmRemainingReserveUsd: sum.vmRemainingReserveUsd,
          azureMonthlyCreditUsd: sum.monthlyCreditUsd,
          note: "",
        };
        azureCostCache.at = nowMs;
        azureCostCache.card = card;
        return { ...card };
      }
    } catch {
      // Fall through to local profile summary without interactive prompts
    }
  }

  const inferredCap = inferAzureMonthlyCreditUsd({
    subscriptionName: profile.subscriptionName,
    envOverride: process.env.HARNESS_HUB_AZURE_CREDIT_USD || "",
  });
  const card = {
    id: "azure_grant",
    harness: "azure",
    providerKey: "azure_grant",
    name: "Microsoft Azure",
    plan: inferredCap ? `${profile.subscriptionName} ($${inferredCap}/mo)` : profile.subscriptionName,
    account: profile.userEmail || "Azure Profile",
    status: String(profile.state).toLowerCase() === "enabled" ? "ok" : "muted",
    statusLabel: zh ? "本地已配置" : "Configured",
    accent: "azure",
    primaryPct: null,
    resetText: "",
    bars: [],
    metrics: [
      { label: zh ? "订阅状态" : "State", value: profile.state },
      { label: zh ? "月度额度" : "Credit Cap", value: inferredCap ? `$${inferredCap}` : "—" },
    ],
    breakdown: [],
    azureRemainingUsd: null,
    azureMonthlyCreditUsd: inferredCap,
    note: zh ? "已读取本地 Azure 配置文件（静默模式，不触发交互式 MFA）。" : "Loaded from local Azure profile without interactive login.",
  };
  azureCostCache.at = nowMs;
  azureCostCache.card = card;
  return { ...card };
}

function buildSnapshotPayload({ items, nowMs, startedMs, cached = false, lang = "zh" }) {
  const zh = lang !== "en";
  const copilot = items.find((i) => i.id === "copilot_enterprise");
  const antigravity = items.find((i) => i.id === "antigravity_google");
  const codex = items.find((i) => i.id === "codex_chatgpt");
  const openclaw = items.find((i) => i.id === "openclaw_gateway");
  const claude = items.find((i) => i.id === "claude_code");
  const muse = items.find((i) => i.id === "muse_ai");
  const gemini = items.find((i) => i.id === "gemini_cli");
  const azure = items.find((i) => i.id === "azure_grant");

  const activeCount = items.filter((i) => i.status !== "offline").length;
  const quotaPcts = items.map((i) => i.primaryPct).filter((v) => Number.isFinite(v));
  const lowestPct = quotaPcts.length > 0 ? Math.min(...quotaPcts) : null;
  const warningCount = items.filter((i) => i.status === "warn" || i.status === "critical").length;

  const parseMetricNum = (card, matchRe) => {
    const m = card?.metrics?.find((x) => matchRe.test(String(x?.label || "")));
    if (!m) return 0;
    const raw = String(m.value || "");
    const num = parseFloat(raw);
    if (!Number.isFinite(num)) return 0;
    if (raw.endsWith("B")) return Math.round(num * 1e9);
    if (raw.endsWith("M")) return Math.round(num * 1e6);
    if (raw.endsWith("K")) return Math.round(num * 1e3);
    return Math.round(num);
  };

  const harnessBadges = {
    copilot: {
      pct: copilot?.primaryPct ?? null,
      text: copilot?.primaryPct != null ? `${Math.round(copilot.primaryPct)}%` : copilot?.status === "ok" ? "∞" : "—",
      tone: copilot?.status || "muted",
    },
    antigravity: {
      pct: antigravity?.primaryPct ?? null,
      text: antigravity?.primaryPct != null ? `${Math.round(antigravity.primaryPct)}%` : "—",
      tone: antigravity?.status || "muted",
    },
    codex: {
      pct: codex?.primaryPct ?? null,
      text: codex?.primaryPct != null ? `${Math.round(codex.primaryPct)}%` : codex?.status === "ok" ? (zh ? "已登录" : "Active") : "—",
      tone: codex?.status || "muted",
    },
    openclaw: {
      pct: null,
      text: openclaw?.status === "ok" ? (zh ? "在线" : "Online") : "—",
      tone: openclaw?.status || "muted",
    },
    "claude-code": {
      pct: null,
      text: claude?.status === "ok" ? (zh ? "就绪" : "Ready") : "—",
      tone: claude?.status || "muted",
    },
    claude_code: {
      pct: null,
      text: claude?.status === "ok" ? (zh ? "就绪" : "Ready") : "—",
      tone: claude?.status || "muted",
    },
    muse: {
      pct: muse?.primaryPct ?? null,
      text: muse?.primaryPct != null ? `${Math.round(muse.primaryPct)}%` : muse?.status === "ok" ? (zh ? "已就绪" : "Ready") : "—",
      tone: muse?.status || "muted",
    },
    gemini: {
      pct: null,
      text: gemini?.status === "ok" ? "OAuth" : "—",
      tone: gemini?.status || "muted",
    },
  };

  const checkedAt = new Date(nowMs).toISOString();
  const summary = {
    total: items.length,
    totalCount: items.length,
    activeCount,
    liveQuotaCount: quotaPcts.length,
    warningCount,
    lowestPct,
    copilotPremiumRemainingPct: copilot?.primaryPct ?? null,
    antigravityMinPct: antigravity?.primaryPct ?? null,
    antigravityWeeklyMinPct: antigravity?.quotaSummary?.weeklyMinPct ?? null,
    antigravityFiveHourMinPct: antigravity?.quotaSummary?.fiveHourMinPct ?? null,
    antigravityDailyMinPct: antigravity?.quotaSummary?.dailyMinPct ?? null,
    antigravityHasDailyWindow: Boolean(antigravity?.quotaSummary?.hasDailyWindow),
    antigravityWindows: antigravity?.quotaSummary?.groups || [],
    codexPrimaryRemainingPct: codex?.primaryPct ?? null,
    museRemainingPct: muse?.primaryPct ?? null,
    codexTokens7d: parseMetricNum(codex, /7\s*天\s*Tokens|7d\s*Tokens/i),
    claudeTokens7d: parseMetricNum(claude, /7\s*天\s*Tokens|7d\s*Tokens/i),
    geminiSessionsCount: parseMetricNum(gemini, /会话数|Sessions/i),
    ...(azure
       ? {
           azureRemainingUsd: azure.azureRemainingUsd ?? null,
           azureBilledAvailableUsd: azure.azureBilledAvailableUsd ?? null,
           azureUnbilledAiEstUsd: azure.azureUnbilledAiEstUsd ?? null,
           azureRemainingPct: azure.azureRemainingPct ?? null,
           azureUsedUsd: azure.azureUsedUsd ?? null,
           azureGrossRemainingUsd: azure.azureGrossRemainingUsd ?? null,
           azureVmReserveUsd: azure.azureVmReserveUsd ?? null,
           azureVmRemainingReserveUsd: azure.azureVmRemainingReserveUsd ?? null,
           azureMonthlyCreditUsd: azure.azureMonthlyCreditUsd ?? null,
         }
       : {}),
  };

  return {
    checkedAt,
    updatedAt: checkedAt,
    cached,
    durationMs: Math.max(0, Date.now() - startedMs),
    summary,
    harnessBadges,
    items,
  };
}

function buildSkeletonSnapshot({ config = {}, models = null, nowMs = Date.now() } = {}) {
  const lang = config?.lang || "zh";
  const zh = lang !== "en";
  const available = Array.isArray(models?.antigravity)
    ? models.antigravity.filter((m) => Number.isFinite(m?.quotaPct) && m.quotaPct >= 0 && m.quotaPct <= 100)
    : [];
  const grouped = groupAntigravityModels(
    available.map((m) => ({
      id: m.id,
      label: m.displayName || m.label || m.name || m.id,
      quotaPct: m.quotaPct,
    })),
    nowMs,
    lang
  );
  const items = [
    {
      id: "copilot_enterprise",
      harness: "copilot",
      providerKey: "github_copilot",
      name: "GitHub Copilot",
      plan: "GitHub Copilot",
      account: "—",
      status: "muted",
      statusLabel: zh ? "采集中…" : "Loading…",
      accent: "copilot",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: "",
    },
    {
      id: "antigravity_google",
      harness: "antigravity",
      providerKey: "google_ai",
      name: "Google Antigravity",
      plan: "Google AI",
      account: "—",
      status: grouped.minPct != null ? toneFromRemainingPct(grouped.minPct) : "muted",
      statusLabel: grouped.minPct != null ? `${zh ? "最低池" : "Min pool"} ${grouped.minPct}%` : zh ? "采集中…" : "Loading…",
      accent: "antigravity",
      primaryPct: grouped.minPct,
      resetText: "",
      modelQuotas: grouped.modelQuotas,
      bars: grouped.bars,
      metrics: [],
      note: "",
    },
    {
      id: "codex_chatgpt",
      harness: "codex",
      providerKey: "chatgpt_codex",
      name: "OpenAI Codex",
      plan: "ChatGPT / Codex",
      account: "—",
      status: "muted",
      statusLabel: zh ? "采集中…" : "Loading…",
      accent: "codex",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: "",
    },
    {
      id: "openclaw_gateway",
      harness: "openclaw",
      providerKey: "openclaw",
      name: "OpenClaw Multi-Provider",
      plan: "OpenClaw",
      account: "—",
      status: "muted",
      statusLabel: zh ? "采集中…" : "Loading…",
      accent: "openclaw",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: "",
    },
    {
      id: "claude_code",
      harness: "claude-code",
      providerKey: "claude_code",
      name: "Claude Code",
      plan: "Claude Code",
      account: "—",
      status: "muted",
      statusLabel: zh ? "采集中…" : "Loading…",
      accent: "claude",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: "",
    },
    {
      id: "muse_ai",
      harness: "muse",
      providerKey: "muse",
      name: "Muse (muse.ai)",
      plan: "Web Deep Research",
      account: "—",
      status: "muted",
      statusLabel: zh ? "采集中…" : "Loading…",
      accent: "muse",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: "",
    },
    {
      id: "gemini_cli",
      harness: "gemini",
      providerKey: "gemini",
      name: "Google Gemini CLI",
      plan: "Gemini CLI",
      account: "—",
      status: "muted",
      statusLabel: zh ? "采集中…" : "Loading…",
      accent: "gemini",
      primaryPct: null,
      resetText: "",
      bars: [],
      metrics: [],
      note: "",
    },
  ];
  return buildSnapshotPayload({ items, nowMs, startedMs: nowMs, cached: false, lang });
}

export function createSubscriptionsCollector({ config = {}, discovery = null, adapters = null } = {}) {
  let cachedSnapshot = null;
  let cachedAtMs = 0;
  let inFlightPromise = null;
  const azureCostCache = { at: 0, card: null };

  const collect = async (opts = {}) => {
    const mergedConfig = opts?.config ? { ...config, ...opts.config } : config;
    const lang = mergedConfig?.lang || "zh";
    const nowMs = Number.isFinite(opts?.nowMs) ? opts.nowMs : Date.now();
    const startedMs = Date.now();
    const homes = resolveHomes(mergedConfig, opts);
    const activeAdapters = opts?.adapters || adapters;
    const models =
      opts?.models ||
      (activeAdapters && typeof activeAdapters.listModels === "function"
        ? await Promise.resolve(activeAdapters.listModels()).catch(() => null)
        : null);

    const results = await Promise.all([
      collectCopilotSubscription({ config: mergedConfig, homes, nowMs, lang }),
      collectAntigravitySubscription({ homes, models, nowMs, lang }),
      collectCodexSubscription({ homes, nowMs, lang }),
      collectOpenClawSubscription({ config: mergedConfig, homes, nowMs, lang }),
      collectClaudeSubscription({ homes, nowMs, lang }),
      collectMuseSubscription({ homes, adapters: activeAdapters, museProbeOverride: opts?.museProbe || null, nowMs, lang }),
      collectGeminiCliSubscription({ homes, lang }),
      collectOptionalAzureSubscription({ homes, azureCostCache, nowMs, lang }),
    ]);

    const items = results.filter(Boolean);
    const payload = buildSnapshotPayload({ items, nowMs, startedMs, cached: false, lang });
    if (!opts?.museProbe) {
      cachedSnapshot = payload;
      cachedAtMs = Date.now();
    }
    return payload;
  };

  const triggerBackgroundRefresh = (opts = {}, { defer = false } = {}) => {
    if (inFlightPromise) return inFlightPromise;
    const start = () => collect(opts);
    inFlightPromise = (
      defer
        ? new Promise((resolve, reject) => {
            setImmediate(() => {
              start().then(resolve, reject);
            });
          })
        : start()
    ).finally(() => {
      inFlightPromise = null;
    });
    inFlightPromise.catch(() => {});
    return inFlightPromise;
  };

  const getCachedSnapshot = async ({
    maxAgeMs = DEFAULT_CACHE_TTL_MS,
    background = true,
    fresh = false,
    force = false,
    ...opts
  } = {}) => {
    if (fresh || force || opts?.museProbe) {
      if (inFlightPromise && !opts?.museProbe) return inFlightPromise;
      return triggerBackgroundRefresh(opts, { defer: false });
    }
    const ageMs = Date.now() - cachedAtMs;
    if (cachedSnapshot && ageMs >= 0 && ageMs <= maxAgeMs) {
      return { ...cachedSnapshot, cached: true };
    }
    if (background) {
      triggerBackgroundRefresh(opts, { defer: true });
      if (cachedSnapshot) {
        return { ...cachedSnapshot, cached: true, stale: true, refreshing: true };
      }
      const mergedConfig = opts?.config ? { ...config, ...opts.config } : config;
      return {
        ...buildSkeletonSnapshot({ config: mergedConfig, models: opts?.models || null }),
        cached: false,
        refreshing: true,
      };
    }
    return triggerBackgroundRefresh(opts, { defer: false });
  };

  const getSnapshot = async (opts = {}) => {
    if (opts?.fresh === false) {
      return getCachedSnapshot({ ...opts, fresh: false });
    }
    return getCachedSnapshot({ ...opts, fresh: true, background: false });
  };

  const resetCache = () => {
    cachedSnapshot = null;
    cachedAtMs = 0;
    inFlightPromise = null;
    azureCostCache.at = 0;
    azureCostCache.card = null;
  };

  return {
    collect,
    getSnapshot,
    getCachedSnapshot,
    resetCache,
    discovery,
  };
}

const defaultCollector = createSubscriptionsCollector();

export async function getSubscriptionsSnapshot(opts = {}) {
  return defaultCollector.getSnapshot(opts);
}

export async function getCachedSubscriptionsSnapshot(opts = {}) {
  return defaultCollector.getCachedSnapshot(opts);
}

export async function getSubscriptionsUsage({ force = false, ...opts } = {}) {
  return defaultCollector.getCachedSnapshot({
    ...opts,
    fresh: Boolean(force || opts.fresh),
    background: false,
  });
}

export function resetSubscriptionsCacheForTests() {
  defaultCollector.resetCache();
}
