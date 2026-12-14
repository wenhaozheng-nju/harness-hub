import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertPathUnderRoots, sanitizeChildEnv, scrubSecrets } from "./security.mjs";

const execFileAsync = promisify(execFile);

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const SAFE_AGENT_DIR_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const URL_LIKE_RE = /(?:https?|wss?|socks5?):\/\//i;

let sqliteModulePromise = null;

function readCpuTimesSnapshot(cpus = os.cpus()) {
  let idle = 0;
  let total = 0;
  for (const core of cpus || []) {
    const t = core?.times;
    if (!t) continue;
    const coreIdle = Number(t.idle) || 0;
    const coreTotal =
      (Number(t.user) || 0) +
      (Number(t.nice) || 0) +
      (Number(t.sys) || 0) +
      coreIdle +
      (Number(t.irq) || 0);
    idle += coreIdle;
    total += coreTotal;
  }
  return total > 0 ? { idle, total } : null;
}

let prevWinCpuSample = process.platform === "win32" ? readCpuTimesSnapshot() : null;
let lastWinCpuUsedPct = null;

function sampleWindowsCpuUsedPct(cpus) {
  if (process.platform !== "win32") return null;
  const current = readCpuTimesSnapshot(cpus);
  if (!current) return lastWinCpuUsedPct;
  if (prevWinCpuSample) {
    const deltaTotal = current.total - prevWinCpuSample.total;
    const deltaIdle = current.idle - prevWinCpuSample.idle;
    if (deltaTotal > 0) {
      const busyRatio = Math.min(1, Math.max(0, (deltaTotal - deltaIdle) / deltaTotal));
      lastWinCpuUsedPct = roundNum(busyRatio * 100, 1);
      prevWinCpuSample = current;
    }
  } else {
    prevWinCpuSample = current;
  }
  return lastWinCpuUsedPct;
}

async function loadDatabaseSync() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import("node:sqlite")
      .then((mod) => mod?.DatabaseSync || null)
      .catch(() => null);
  }
  return sqliteModulePromise;
}

function roundNum(value, decimals = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

function toSafeNonNegInt(value) {
  if (value === null || value === undefined || typeof value === "boolean") return 0;
  const num = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function toOptionalTimestampMs(value) {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  }
  const num = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
}

function sanitizeConfigScalar(value, maxLen = 120) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (URL_LIKE_RE.test(trimmed)) return null;
  const cleaned = scrubSecrets(trimmed);
  if (!cleaned || cleaned.includes("[REDACTED")) return null;
  if (/[\r\n]/.test(cleaned)) return null;
  return cleaned.slice(0, maxLen);
}

function normalizeModelId(rawModel) {
  if (!rawModel) return null;
  let candidate = "";
  if (typeof rawModel === "string") {
    candidate = rawModel;
  } else if (typeof rawModel === "object" && typeof rawModel.primary === "string") {
    candidate = rawModel.primary;
  } else if (typeof rawModel === "object" && typeof rawModel.name === "string") {
    candidate = rawModel.name;
  }
  if (!candidate) return null;
  // Strip optional account/profile suffix (e.g., "provider/model@profile")
  const withoutProfile = candidate.split("@")[0].trim();
  return sanitizeConfigScalar(withoutProfile, 140);
}

async function readMacAvailableMemBytes(totalBytes) {
  try {
    const { stdout } = await execFileAsync("/usr/bin/vm_stat", [], {
      timeout: 1500,
      maxBuffer: 64 * 1024,
      env: sanitizeChildEnv(),
    });
    const text = String(stdout || "");
    const psMatch = text.match(/page size of (\d+) bytes/i);
    const pageSize = psMatch ? Number(psMatch[1]) : 16384;
    if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

    const getPages = (label) => {
      const m = text.match(new RegExp(label + ":\\s+(\\d+)\\.", "i"));
      return m ? Number(m[1]) : 0;
    };
    const reclaimablePages =
      getPages("Pages free") + getPages("Pages inactive") + getPages("Pages speculative");
    if (reclaimablePages <= 0) return null;
    const bytes = Math.floor(reclaimablePages * pageSize);
    return Math.min(totalBytes, Math.max(0, bytes));
  } catch {
    return null;
  }
}

async function readLinuxAvailableMemBytes(totalBytes) {
  try {
    const raw = await fsp.readFile("/proc/meminfo", "utf8");
    const availMatch = raw.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (availMatch) {
      const bytes = Number(availMatch[1]) * 1024;
      if (Number.isFinite(bytes) && bytes >= 0) {
        return Math.min(totalBytes, Math.floor(bytes));
      }
    }
    const freeMatch = raw.match(/^MemFree:\s+(\d+)\s+kB/m);
    const buffersMatch = raw.match(/^Buffers:\s+(\d+)\s+kB/m);
    const cachedMatch = raw.match(/^Cached:\s+(\d+)\s+kB/m);
    if (freeMatch) {
      const kb =
        Number(freeMatch[1]) +
        (buffersMatch ? Number(buffersMatch[1]) : 0) +
        (cachedMatch ? Number(cachedMatch[1]) : 0);
      if (Number.isFinite(kb) && kb >= 0) {
        return Math.min(totalBytes, Math.floor(kb * 1024));
      }
    }
  } catch {
    // Fallback to os.freemem()
  }
  return null;
}

export async function collectHostResources() {
  const load = os.loadavg() || [0, 0, 0];
  const load1m = roundNum(load[0] ?? 0, 2);
  const load5m = roundNum(load[1] ?? 0, 2);
  const load15m = roundNum(load[2] ?? 0, 2);

  const totalMemBytes = Math.max(0, Number(os.totalmem()) || 0);
  let freeMemBytes = Math.min(totalMemBytes, Math.max(0, Number(os.freemem()) || 0));
  let memorySource = "os";

  const homeDir = os.homedir();
  const [refinedMem, diskStat] = await Promise.all([
    process.platform === "darwin"
      ? readMacAvailableMemBytes(totalMemBytes)
      : process.platform === "linux"
        ? readLinuxAvailableMemBytes(totalMemBytes)
        : Promise.resolve(null),
    typeof fsp.statfs === "function"
      ? fsp.statfs(homeDir).catch(() => null)
      : Promise.resolve(null),
  ]);

  const cpus = os.cpus() || [];
  const cpuUsedPct = sampleWindowsCpuUsedPct(cpus);

  if (refinedMem !== null && Number.isFinite(refinedMem)) {
    freeMemBytes = refinedMem;
    memorySource = process.platform === "darwin" ? "vm_stat" : "proc_meminfo";
  }

  const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
  const memUsedPct = totalMemBytes > 0 ? roundNum((usedMemBytes / totalMemBytes) * 100, 1) : 0;

  let diskTotalBytes = 0;
  let diskFreeBytes = 0;
  let diskUsedBytes = 0;
  let diskUsedPct = 0;
  let diskAvailable = false;

  if (diskStat) {
    const blockSize = Number(diskStat.bsize || diskStat.frsize || 0);
    const totalBlocks = Number(diskStat.blocks || 0);
    const availBlocks = Number(diskStat.bavail ?? diskStat.bfree ?? 0);
    if (blockSize > 0 && totalBlocks > 0) {
      diskTotalBytes = Math.floor(blockSize * totalBlocks);
      diskFreeBytes = Math.min(diskTotalBytes, Math.max(0, Math.floor(blockSize * availBlocks)));
      diskUsedBytes = Math.max(0, diskTotalBytes - diskFreeBytes);
      diskUsedPct = diskTotalBytes > 0 ? roundNum((diskUsedBytes / diskTotalBytes) * 100, 1) : 0;
      diskAvailable = true;
    }
  }

  return {
    collectedAt: new Date().toISOString(),
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    uptimeSeconds: Math.max(0, Math.round(Number(os.uptime()) || 0)),
    cpu: {
      cores: cpus.length,
      model: String(cpus[0]?.model || "").trim(),
      loadAvg: [load1m, load5m, load15m],
      load1m,
      load5m,
      load15m,
      ...(cpuUsedPct !== null ? { usedPct: cpuUsedPct } : {}),
    },
    memory: {
      totalBytes: totalMemBytes,
      usedBytes: usedMemBytes,
      freeBytes: freeMemBytes,
      usedPct: memUsedPct,
      pct: memUsedPct,
      source: memorySource,
    },
    disk: {
      path: homeDir,
      available: diskAvailable,
      totalBytes: diskTotalBytes,
      usedBytes: diskUsedBytes,
      freeBytes: diskFreeBytes,
      usedPct: diskUsedPct,
      pct: diskUsedPct,
    },
  };
}

function formatCronSchedule(schedule, fallbackIdentity = "") {
  if (typeof schedule === "string" && schedule.trim()) {
    return scrubSecrets(schedule.trim()).slice(0, 140);
  }
  if (schedule && typeof schedule === "object") {
    if (typeof schedule.expr === "string" && schedule.expr.trim()) {
      const tz = typeof schedule.tz === "string" && schedule.tz.trim() ? ` (${schedule.tz.trim()})` : "";
      return scrubSecrets(schedule.expr.trim() + tz).slice(0, 140);
    }
    if (typeof schedule.cron === "string" && schedule.cron.trim()) {
      return scrubSecrets(schedule.cron.trim()).slice(0, 140);
    }
    if (schedule.kind === "every" && Number(schedule.everyMs) > 0) {
      const mins = Math.max(1, Math.round(Number(schedule.everyMs) / 60_000));
      if (mins >= 1440 && mins % 1440 === 0) return `every ${mins / 1440}d`;
      if (mins >= 60 && mins % 60 === 0) return `every ${mins / 60}h`;
      return `every ${mins}m`;
    }
    if (schedule.kind === "at" && schedule.atMs) {
      const ts = toOptionalTimestampMs(schedule.atMs);
      if (ts) return `at ${new Date(ts).toISOString()}`;
    }
  }
  if (typeof fallbackIdentity === "string" && fallbackIdentity.trim()) {
    return scrubSecrets(fallbackIdentity.trim()).slice(0, 140);
  }
  return "";
}

function normalizeCronJobRecord(raw, receipt = null) {
  const id = String(raw?.id || raw?.job_id || raw?.jobId || "").trim();
  if (!id) return null;
  const state = raw?.state && typeof raw.state === "object" ? raw.state : {};

  const lastStartedAtMs =
    toOptionalTimestampMs(receipt?.startedAtMs ?? receipt?.started_at_ms) ??
    toOptionalTimestampMs(raw?.lastStartedAtMs ?? state?.lastRunAtMs ?? state?.lastStartedAtMs);

  const lastFinishedAtMs =
    toOptionalTimestampMs(receipt?.finishedAtMs ?? receipt?.finished_at_ms) ??
    toOptionalTimestampMs(raw?.lastFinishedAtMs ?? state?.lastFinishedAtMs);

  let lastDurationMs = null;
  if (
    lastStartedAtMs !== null &&
    lastFinishedAtMs !== null &&
    lastFinishedAtMs >= lastStartedAtMs
  ) {
    lastDurationMs = lastFinishedAtMs - lastStartedAtMs;
  } else {
    const rawDur = Number(
      receipt?.durationMs ??
        receipt?.duration_ms ??
        raw?.lastDurationMs ??
        state?.lastDurationMs ??
        NaN
    );
    if (Number.isFinite(rawDur) && rawDur >= 0) {
      lastDurationMs = Math.floor(rawDur);
    }
  }

  const rawStatus =
    receipt?.status ??
    raw?.lastStatus ??
    state?.lastStatus ??
    state?.lastRunStatus ??
    "never";
  const lastStatus = String(rawStatus || "never").trim() || "never";

  const rawErr =
    receipt?.errorText ??
    receipt?.error_text ??
    receipt?.error ??
    raw?.errorText ??
    state?.lastError ??
    state?.error ??
    "";
  const errorText = rawErr ? scrubSecrets(String(rawErr)).slice(0, 400) : "";

  const description = raw?.description
    ? scrubSecrets(String(raw.description)).slice(0, 300)
    : "";

  const name = scrubSecrets(String(raw?.name || id)).slice(0, 160);
  const agentId = String(raw?.agentId || raw?.agent_id || "main").trim() || "main";
  const enabled = raw?.enabled !== undefined ? Boolean(raw.enabled) : true;
  const schedule = formatCronSchedule(
    raw?.schedule ?? (raw?.cron ? { cron: raw.cron } : null),
    raw?.schedule_identity || ""
  );

  return {
    id,
    name,
    description,
    agentId,
    enabled,
    schedule,
    lastStatus,
    lastStartedAtMs,
    lastDurationMs,
    errorText,
  };
}

async function readJsonReceiptsForCron(cronDir, allowedRoots) {
  const receiptMap = new Map();
  const ingestReceipt = (item, fallbackJobId = "") => {
    if (!item || typeof item !== "object") return;
    const jobId = String(item.jobId || item.job_id || item.id || fallbackJobId || "").trim();
    if (!jobId) return;
    const ts =
      toOptionalTimestampMs(item.startedAtMs ?? item.started_at_ms ?? item.ts ?? item.timestamp) ?? 0;
    const prev = receiptMap.get(jobId);
    if (!prev || ts >= prev._ts) {
      receiptMap.set(jobId, { ...item, _ts: ts });
    }
  };

  for (const filename of ["receipts.json", "runs.json"]) {
    const filePath = path.join(cronDir, filename);
    try {
      const confined = assertPathUnderRoots(filePath, allowedRoots);
      const raw = await fsp.readFile(confined, "utf8");
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.receipts)
          ? parsed.receipts
          : Array.isArray(parsed?.runs)
            ? parsed.runs
            : [];
      for (const item of list) ingestReceipt(item);
    } catch {
      // Optional receipt files may not exist
    }
  }

  const runsDir = path.join(cronDir, "runs");
  try {
    const confinedRunsDir = assertPathUnderRoots(runsDir, allowedRoots);
    const entries = await fsp.readdir(confinedRunsDir, { withFileTypes: true });
    for (const ent of entries.slice(0, 100)) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const jobId = ent.name.slice(0, -".jsonl".length);
      try {
        const full = assertPathUnderRoots(path.join(confinedRunsDir, ent.name), allowedRoots);
        const content = await fsp.readFile(full, "utf8");
        const lines = content.split(/\r?\n/).filter((l) => l.trim());
        if (lines.length === 0) continue;
        const last = JSON.parse(lines[lines.length - 1]);
        ingestReceipt(last, jobId);
      } catch {
        // Ignore malformed receipt lines
      }
    }
  } catch {
    // Optional runs directory may not exist
  }

  return receiptMap;
}

async function readOpenClawCronFromJobsJson(openclawHome) {
  const cronDir = path.join(openclawHome, "cron");
  const jobsPath = path.join(cronDir, "jobs.json");
  let confinedJobsPath;
  try {
    confinedJobsPath = assertPathUnderRoots(jobsPath, [openclawHome]);
    await fsp.access(confinedJobsPath);
  } catch {
    return null;
  }

  try {
    const raw = await fsp.readFile(confinedJobsPath, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.jobs)
        ? parsed.jobs
        : null;
    if (!list) return null;

    const receipts = await readJsonReceiptsForCron(cronDir, [openclawHome]);
    const jobs = [];
    for (const item of list) {
      const id = String(item?.id || item?.jobId || item?.job_id || "").trim();
      const rec = id ? receipts.get(id) || null : null;
      const normalized = normalizeCronJobRecord(item, rec);
      if (normalized) jobs.push(normalized);
    }
    return jobs;
  } catch {
    return null;
  }
}

async function readOpenClawCronFromSqlite(openclawHome) {
  const dbPath = path.join(openclawHome, "state", "openclaw.sqlite");
  let confinedDbPath;
  try {
    confinedDbPath = assertPathUnderRoots(dbPath, [openclawHome]);
    await fsp.access(confinedDbPath);
  } catch {
    return null;
  }

  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return null;

  let db = null;
  try {
    db = new DatabaseSync(confinedDbPath, { readOnly: true, timeout: 1500 });
    const jobColsRaw = db.prepare("PRAGMA table_info(cron_jobs)").all();
    if (!Array.isArray(jobColsRaw) || jobColsRaw.length === 0) {
      return null;
    }
    const jobCols = new Set(jobColsRaw.map((c) => String(c?.name || "").toLowerCase()));
    const idCol = jobCols.has("job_id") ? "job_id" : jobCols.has("id") ? "id" : null;
    if (!idCol) return null;

    const selectCols = [idCol];
    for (const col of [
      "store_key",
      "name",
      "description",
      "enabled",
      "agent_id",
      "schedule_identity",
      "job_json",
      "state_json",
      "sort_order",
      "updated_at",
    ]) {
      if (jobCols.has(col)) selectCols.push(col);
    }

    const orderParts = [];
    if (jobCols.has("enabled")) orderParts.push("enabled DESC");
    if (jobCols.has("sort_order")) orderParts.push("sort_order ASC");
    if (jobCols.has("updated_at")) orderParts.push("updated_at DESC");
    const orderClause = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(", ")}` : "";

    const rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM cron_jobs${orderClause}`).all();

    const receiptColsRaw = db.prepare("PRAGMA table_info(cron_run_receipts)").all();
    const receiptCols = new Set(
      Array.isArray(receiptColsRaw)
        ? receiptColsRaw.map((c) => String(c?.name || "").toLowerCase())
        : []
    );

    let receiptStmt = null;
    const hasStoreKeyJoin = jobCols.has("store_key") && receiptCols.has("store_key");
    if (receiptCols.has("job_id")) {
      const rSelect = [];
      for (const col of ["status", "started_at_ms", "finished_at_ms", "error_text"]) {
        if (receiptCols.has(col)) rSelect.push(col);
      }
      if (rSelect.length > 0) {
        const where = hasStoreKeyJoin ? "WHERE store_key = ? AND job_id = ?" : "WHERE job_id = ?";
        const order = receiptCols.has("started_at_ms") ? "ORDER BY started_at_ms DESC" : "ORDER BY rowid DESC";
        receiptStmt = db.prepare(`SELECT ${rSelect.join(", ")} FROM cron_run_receipts ${where} ${order} LIMIT 1`);
      }
    }

    const jobs = [];
    for (const row of rows) {
      let parsedJob = {};
      let parsedState = {};
      if (typeof row.job_json === "string" && row.job_json.trim()) {
        try {
          parsedJob = JSON.parse(row.job_json);
        } catch {
          // ignore
        }
      }
      if (typeof row.state_json === "string" && row.state_json.trim()) {
        try {
          parsedState = JSON.parse(row.state_json);
        } catch {
          // ignore
        }
      }

      const jobId = String(row[idCol] || "").trim();
      let latest = null;
      if (receiptStmt && jobId) {
        try {
          latest = hasStoreKeyJoin
            ? receiptStmt.get(row.store_key, jobId) || null
            : receiptStmt.get(jobId) || null;
        } catch {
          latest = null;
        }
      }

      const normalized = normalizeCronJobRecord(
        {
          id: jobId,
          name: row.name || parsedJob.name || jobId,
          description: row.description || parsedJob.description || "",
          enabled: row.enabled !== undefined ? Boolean(row.enabled) : parsedJob.enabled !== false,
          agentId: row.agent_id || parsedJob.agentId || "main",
          schedule: parsedJob.schedule ?? (parsedJob.cron ? { cron: parsedJob.cron } : null),
          schedule_identity: row.schedule_identity || "",
          state: parsedState,
        },
        latest
      );
      if (normalized) jobs.push(normalized);
    }

    return jobs;
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

export async function readOpenClawCronJobs({ openclawHome } = {}) {
  const resolvedHome =
    openclawHome || process.env.OPENCLAW_HOME || path.join(os.homedir(), ".openclaw");

  const [jsonJobs, sqliteJobs] = await Promise.all([
    readOpenClawCronFromJobsJson(resolvedHome),
    readOpenClawCronFromSqlite(resolvedHome),
  ]);

  if (jsonJobs === null && sqliteJobs === null) {
    return { available: false, source: "none", jobs: [] };
  }

  if (jsonJobs !== null && (sqliteJobs === null || (jsonJobs.length > 0 && sqliteJobs.length === 0))) {
    return { available: true, source: "jobs.json", jobs: jsonJobs };
  }

  if (sqliteJobs !== null && (jsonJobs === null || jsonJobs.length === 0)) {
    return { available: true, source: "sqlite", jobs: sqliteJobs };
  }

  // Both sources exist with jobs: merge by id, preferring fresher receipt metadata.
  const merged = new Map();
  for (const job of sqliteJobs) {
    merged.set(job.id, job);
  }
  for (const job of jsonJobs) {
    const existing = merged.get(job.id);
    if (!existing) {
      merged.set(job.id, job);
    } else {
      const existingTs = existing.lastStartedAtMs || 0;
      const incomingTs = job.lastStartedAtMs || 0;
      merged.set(job.id, incomingTs >= existingTs ? job : { ...job, ...existing });
    }
  }

  return {
    available: true,
    source: "jobs.json+sqlite",
    jobs: Array.from(merged.values()),
  };
}

async function readCodexUsageRollup(codexHome, nowMs) {
  const dbPath = path.join(codexHome, "state_5.sqlite");
  let confinedDbPath;
  try {
    confinedDbPath = assertPathUnderRoots(dbPath, [codexHome]);
    await fsp.access(confinedDbPath);
  } catch {
    return null;
  }

  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return null;

  let db = null;
  try {
    db = new DatabaseSync(confinedDbPath, { readOnly: true, timeout: 1500 });
    const colsRaw = db.prepare("PRAGMA table_info(threads)").all();
    if (!Array.isArray(colsRaw) || colsRaw.length === 0) return null;
    const cols = new Set(colsRaw.map((c) => String(c?.name || "").toLowerCase()));

    const tsParts = [];
    if (cols.has("updated_at_ms")) {
      tsParts.push("WHEN updated_at_ms IS NOT NULL AND updated_at_ms > 0 THEN updated_at_ms");
    }
    if (cols.has("updated_at")) {
      tsParts.push(
        "WHEN updated_at IS NOT NULL AND updated_at >= 1000000000000 THEN updated_at",
        "WHEN updated_at IS NOT NULL AND updated_at > 0 THEN updated_at * 1000"
      );
    }
    if (cols.has("created_at_ms")) {
      tsParts.push("WHEN created_at_ms IS NOT NULL AND created_at_ms > 0 THEN created_at_ms");
    }
    if (cols.has("created_at")) {
      tsParts.push(
        "WHEN created_at IS NOT NULL AND created_at >= 1000000000000 THEN created_at",
        "WHEN created_at IS NOT NULL AND created_at > 0 THEN created_at * 1000"
      );
    }
    if (tsParts.length === 0) return null;

    const tsExpr = `CASE ${tsParts.join(" ")} ELSE 0 END`;
    const tokExpr = cols.has("tokens_used") ? "MAX(0, COALESCE(tokens_used, 0))" : "0";
    const cutoff24h = nowMs - DAY_MS;
    const cutoff7d = nowMs - WEEK_MS;

    const row = db
      .prepare(
        `SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(${tokExpr}), 0) AS total_tokens,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN 1 ELSE 0 END), 0) AS count_24h,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${tokExpr} ELSE 0 END), 0) AS tokens_24h,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN 1 ELSE 0 END), 0) AS count_7d,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${tokExpr} ELSE 0 END), 0) AS tokens_7d
        FROM threads`
      )
      .get(cutoff24h, cutoff24h, cutoff7d, cutoff7d);

    const count24h = toSafeNonNegInt(row?.count_24h);
    const tokens24h = toSafeNonNegInt(row?.tokens_24h);
    const count7d = toSafeNonNegInt(row?.count_7d);
    const tokens7d = toSafeNonNegInt(row?.tokens_7d);
    const totalCount = toSafeNonNegInt(row?.total_count);
    const totalTokens = toSafeNonNegInt(row?.total_tokens);

    return {
      available: true,
      source: "sqlite",
      last24h: { threads: count24h, count: count24h, tokens: tokens24h },
      last7d: { threads: count7d, count: count7d, tokens: tokens7d },
      total: { threads: totalCount, count: totalCount, tokens: totalTokens },
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

async function readCopilotUsageRollup(copilotHome, nowMs) {
  const dbPath = path.join(copilotHome, "session-store.db");
  let confinedDbPath;
  try {
    confinedDbPath = assertPathUnderRoots(dbPath, [copilotHome]);
    await fsp.access(confinedDbPath);
  } catch {
    return null;
  }

  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return null;

  let db = null;
  try {
    db = new DatabaseSync(confinedDbPath, { readOnly: true, timeout: 1500 });
    const colsRaw = db.prepare("PRAGMA table_info(assistant_usage_events)").all();
    if (!Array.isArray(colsRaw) || colsRaw.length === 0) return null;
    const cols = new Set(colsRaw.map((c) => String(c?.name || "").toLowerCase()));
    if (!cols.has("created_at")) return null;

    const tsExpr = `CASE
      WHEN typeof(created_at) IN ('integer', 'real') THEN
        CASE WHEN created_at >= 1000000000000 THEN CAST(created_at AS INTEGER) ELSE CAST(created_at * 1000 AS INTEGER) END
      WHEN typeof(created_at) = 'text' THEN COALESCE(unixepoch(created_at) * 1000, 0)
      ELSE 0
    END`;

    const inExpr = cols.has("input_tokens") ? "MAX(0, COALESCE(input_tokens, 0))" : "0";
    const outExpr = cols.has("output_tokens") ? "MAX(0, COALESCE(output_tokens, 0))" : "0";
    const totalExpr = cols.has("total_tokens")
      ? `CASE WHEN total_tokens IS NOT NULL AND total_tokens > 0 THEN total_tokens ELSE (${inExpr} + ${outExpr}) END`
      : `(${inExpr} + ${outExpr})`;

    const cutoff24h = nowMs - DAY_MS;
    const cutoff7d = nowMs - WEEK_MS;

    const row = db
      .prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN 1 ELSE 0 END), 0) AS count_24h,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${totalExpr} ELSE 0 END), 0) AS tokens_24h,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${inExpr} ELSE 0 END), 0) AS in_24h,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${outExpr} ELSE 0 END), 0) AS out_24h,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN 1 ELSE 0 END), 0) AS count_7d,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${totalExpr} ELSE 0 END), 0) AS tokens_7d,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${inExpr} ELSE 0 END), 0) AS in_7d,
          COALESCE(SUM(CASE WHEN (${tsExpr}) >= ? THEN ${outExpr} ELSE 0 END), 0) AS out_7d
        FROM assistant_usage_events`
      )
      .get(
        cutoff24h,
        cutoff24h,
        cutoff24h,
        cutoff24h,
        cutoff7d,
        cutoff7d,
        cutoff7d,
        cutoff7d
      );

    const count24h = toSafeNonNegInt(row?.count_24h);
    const tokens24h = toSafeNonNegInt(row?.tokens_24h);
    const in24h = toSafeNonNegInt(row?.in_24h);
    const out24h = toSafeNonNegInt(row?.out_24h);
    const count7d = toSafeNonNegInt(row?.count_7d);
    const tokens7d = toSafeNonNegInt(row?.tokens_7d);
    const in7d = toSafeNonNegInt(row?.in_7d);
    const out7d = toSafeNonNegInt(row?.out_7d);

    return {
      available: true,
      source: "sqlite",
      last24h: {
        requests: count24h,
        count: count24h,
        tokens: tokens24h,
        inputTokens: in24h,
        outputTokens: out24h,
      },
      last7d: {
        requests: count7d,
        count: count7d,
        tokens: tokens7d,
        inputTokens: in7d,
        outputTokens: out7d,
      },
    };
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function extractOpenClawNodeTokens(row) {
  const directTotal = toSafeNonNegInt(row?.total_tokens ?? row?.tokens_used);
  if (directTotal > 0) return directTotal;
  const directSplit = toSafeNonNegInt(row?.input_tokens) + toSafeNonNegInt(row?.output_tokens);
  if (directSplit > 0) return directSplit;
  if (typeof row?.entry_json === "string" && row.entry_json.trim()) {
    try {
      const parsed = JSON.parse(row.entry_json);
      const total = toSafeNonNegInt(parsed?.totalTokens ?? parsed?.tokensUsed);
      if (total > 0) return total;
      const split = toSafeNonNegInt(parsed?.inputTokens) + toSafeNonNegInt(parsed?.outputTokens);
      if (split > 0) return split;
    } catch {
      // ignore malformed JSON
    }
  }
  return 0;
}

async function readOpenClawUsageRollup(openclawHome, nowMs) {
  const agentsDir = path.join(openclawHome, "agents");
  let entries;
  try {
    const confinedAgentsDir = assertPathUnderRoots(agentsDir, [openclawHome]);
    entries = await fsp.readdir(confinedAgentsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) return null;

  const cutoff24h = nowMs - DAY_MS;
  const cutoff7d = nowMs - WEEK_MS;
  let dbsScanned = 0;
  let count24h = 0;
  let tokens24h = 0;
  let count7d = 0;
  let tokens7d = 0;

  for (const ent of entries) {
    if (!ent.isDirectory() || !SAFE_AGENT_DIR_RE.test(ent.name)) continue;
    const dbPath = path.join(agentsDir, ent.name, "agent", "openclaw-agent.sqlite");
    let confinedDbPath;
    try {
      confinedDbPath = assertPathUnderRoots(dbPath, [openclawHome]);
      await fsp.access(confinedDbPath);
    } catch {
      continue;
    }

    let db = null;
    try {
      db = new DatabaseSync(confinedDbPath, { readOnly: true, timeout: 1500 });
      const colsRaw = db.prepare("PRAGMA table_info(session_nodes)").all();
      if (!Array.isArray(colsRaw) || colsRaw.length === 0) continue;
      const cols = new Set(colsRaw.map((c) => String(c?.name || "").toLowerCase()));

      const tsParts = [];
      for (const col of ["last_activity_at", "updated_at", "created_at"]) {
        if (!cols.has(col)) continue;
        tsParts.push(
          `WHEN ${col} IS NOT NULL AND ${col} >= 1000000000000 THEN ${col}`,
          `WHEN ${col} IS NOT NULL AND ${col} > 0 THEN ${col} * 1000`
        );
      }
      if (tsParts.length === 0) continue;

      dbsScanned += 1;
      const tsExpr = `CASE ${tsParts.join(" ")} ELSE 0 END`;
      const selectCols = [`(${tsExpr}) AS ts_ms`];
      for (const col of ["entry_json", "total_tokens", "tokens_used", "input_tokens", "output_tokens"]) {
        if (cols.has(col)) selectCols.push(col);
      }

      const rows = db
        .prepare(`SELECT ${selectCols.join(", ")} FROM session_nodes WHERE (${tsExpr}) >= ?`)
        .all(cutoff7d);

      for (const row of rows) {
        const tsMs = toSafeNonNegInt(row?.ts_ms);
        const tokens = extractOpenClawNodeTokens(row);
        count7d += 1;
        tokens7d += tokens;
        if (tsMs >= cutoff24h) {
          count24h += 1;
          tokens24h += tokens;
        }
      }
    } catch {
      // Skip unreadable agent DB
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  if (dbsScanned === 0) return null;

  return {
    available: true,
    source: "sqlite",
    agentsScanned: dbsScanned,
    last24h: { sessions: count24h, count: count24h, tokens: tokens24h },
    last7d: { sessions: count7d, count: count7d, tokens: tokens7d },
  };
}

export async function readLocalSqliteUsageRollups({
  codexHome,
  copilotHome,
  openclawHome,
  nowMs = Date.now(),
} = {}) {
  const home = os.homedir();
  const resolvedCodexHome = codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const resolvedCopilotHome = copilotHome || process.env.COPILOT_HOME || path.join(home, ".copilot");
  const resolvedOpenClawHome =
    openclawHome || process.env.OPENCLAW_HOME || path.join(home, ".openclaw");

  const resolvedNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();

  const [codex, copilot, openclaw] = await Promise.all([
    readCodexUsageRollup(resolvedCodexHome, resolvedNow),
    readCopilotUsageRollup(resolvedCopilotHome, resolvedNow),
    readOpenClawUsageRollup(resolvedOpenClawHome, resolvedNow),
  ]);

  return {
    collectedAt: new Date(resolvedNow).toISOString(),
    codex,
    copilot,
    openclaw,
  };
}

function parseTopLevelTomlScalars(tomlText) {
  const scalars = {};
  for (const rawLine of String(tomlText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Stop at first TOML table header so provider URLs/secrets in subsections are never read
    if (line.startsWith("[")) break;
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!match) continue;
    const key = match[1].trim();
    let val = match[2].trim();
    const quoted = val.match(/^"([^"\\]*)"/) || val.match(/^'([^']*)'/);
    if (quoted) {
      scalars[key] = quoted[1];
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
      scalars[key] = val;
    }
  }
  return scalars;
}

async function readCodexConfigSummary(codexHome) {
  const cfgPath = path.join(codexHome, "config.toml");
  try {
    const confined = assertPathUnderRoots(cfgPath, [codexHome]);
    const raw = await fsp.readFile(confined, "utf8");
    const scalars = parseTopLevelTomlScalars(raw);
    const model = sanitizeConfigScalar(scalars.model, 120);
    const modelReasoningEffort = sanitizeConfigScalar(scalars.model_reasoning_effort, 40);
    const sandboxMode = sanitizeConfigScalar(scalars.sandbox_mode, 40);
    return {
      available: true,
      model,
      modelReasoningEffort,
      ...(sandboxMode ? { sandboxMode } : {}),
    };
  } catch {
    return {
      available: false,
      model: null,
      modelReasoningEffort: null,
    };
  }
}

async function readOpenClawConfigSummary(openclawHome) {
  const cfgPath = path.join(openclawHome, "openclaw.json");
  const agentsDir = path.join(openclawHome, "agents");

  let parsed = null;
  try {
    const confined = assertPathUnderRoots(cfgPath, [openclawHome]);
    parsed = JSON.parse(await fsp.readFile(confined, "utf8"));
  } catch {
    parsed = null;
  }

  let agentDirCount = 0;
  try {
    const confinedAgentsDir = assertPathUnderRoots(agentsDir, [openclawHome]);
    const ents = await fsp.readdir(confinedAgentsDir, { withFileTypes: true });
    agentDirCount = ents.filter((e) => e.isDirectory() && SAFE_AGENT_DIR_RE.test(e.name)).length;
  } catch {
    agentDirCount = 0;
  }

  if (!parsed && agentDirCount === 0) {
    return {
      available: false,
      primaryModel: null,
      fallbacks: [],
      agentCount: 0,
    };
  }

  const modelDef = parsed?.agents?.defaults?.model;
  const primaryModel = normalizeModelId(modelDef);
  const rawFallbacks = Array.isArray(modelDef?.fallbacks) ? modelDef.fallbacks : [];
  const fallbacks = rawFallbacks
    .map((f) => normalizeModelId(f))
    .filter(Boolean);

  const entryIds =
    parsed?.agents?.entries && typeof parsed.agents.entries === "object"
      ? Object.keys(parsed.agents.entries).filter((id) => SAFE_AGENT_DIR_RE.test(id))
      : Array.isArray(parsed?.agents?.list)
        ? parsed.agents.list
            .map((a) => String(a?.id || "").trim())
            .filter((id) => SAFE_AGENT_DIR_RE.test(id))
        : [];

  const agentCount = entryIds.length > 0 ? entryIds.length : agentDirCount;
  const thinkingDefault = sanitizeConfigScalar(parsed?.agents?.defaults?.thinkingDefault, 40);

  return {
    available: true,
    primaryModel,
    fallbacks,
    agentCount,
    ...(thinkingDefault ? { thinkingDefault } : {}),
  };
}

function stripJsonComments(text) {
  let out = "";
  let inStr = false;
  let escaped = false;
  const s = String(text || "");
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const next = s[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < s.length && s[i] !== "\n" && s[i] !== "\r") {
        i += 1;
      }
      if (i < s.length) out += s[i];
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) {
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsonWithCommentFallback(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    return JSON.parse(stripJsonComments(rawText));
  }
}

async function readCopilotConfigSummary(copilotHome) {
  const settingsPath = path.join(copilotHome, "settings.json");
  try {
    const confined = assertPathUnderRoots(settingsPath, [copilotHome]);
    const raw = await fsp.readFile(confined, "utf8");
    const parsed = parseJsonWithCommentFallback(raw);
    const model = sanitizeConfigScalar(parsed?.model, 120);
    const enabledPlugins =
      parsed?.enabledPlugins && typeof parsed.enabledPlugins === "object"
        ? Object.entries(parsed.enabledPlugins)
            .filter(([, enabled]) => Boolean(enabled))
            .map(([name]) => sanitizeConfigScalar(name, 100))
            .filter(Boolean)
        : [];
    return {
      available: true,
      model,
      enabledPluginCount: enabledPlugins.length,
    };
  } catch {
    return {
      available: false,
      model: null,
      enabledPluginCount: 0,
    };
  }
}

async function readGeminiConfigSummary(geminiHome) {
  const settingsPath = path.join(geminiHome, "settings.json");
  try {
    const confined = assertPathUnderRoots(settingsPath, [geminiHome]);
    const parsed = JSON.parse(await fsp.readFile(confined, "utf8"));
    const model = normalizeModelId(parsed?.model);
    const sandbox = typeof parsed?.sandbox === "boolean" ? parsed.sandbox : null;
    return {
      available: true,
      model,
      ...(sandbox !== null ? { sandbox } : {}),
    };
  } catch {
    return {
      available: false,
      model: null,
    };
  }
}

export async function readHarnessConfigSummaries({
  codexHome,
  openclawHome,
  copilotHome,
  geminiHome,
} = {}) {
  const home = os.homedir();
  const resolvedCodexHome = codexHome || process.env.CODEX_HOME || path.join(home, ".codex");
  const resolvedOpenClawHome =
    openclawHome || process.env.OPENCLAW_HOME || path.join(home, ".openclaw");
  const resolvedCopilotHome = copilotHome || process.env.COPILOT_HOME || path.join(home, ".copilot");
  const resolvedGeminiHome = geminiHome || process.env.GEMINI_HOME || path.join(home, ".gemini");

  const [codex, openclaw, copilot, gemini] = await Promise.all([
    readCodexConfigSummary(resolvedCodexHome),
    readOpenClawConfigSummary(resolvedOpenClawHome),
    readCopilotConfigSummary(resolvedCopilotHome),
    readGeminiConfigSummary(resolvedGeminiHome),
  ]);

  return {
    codex,
    openclaw,
    copilot,
    gemini,
  };
}

function resolveCount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (value && typeof value.size === "number") return Math.max(0, Math.floor(value.size));
  if (Array.isArray(value)) return value.length;
  return 0;
}

export function getHubHealthMetrics({ startedAtMs, sseClients = 0, activeRuns = 0 } = {}) {
  const mem = process.memoryUsage();
  const now = Date.now();
  const parsedStart = Number(startedAtMs);
  const validStart = Number.isFinite(parsedStart) && parsedStart > 0 ? Math.floor(parsedStart) : null;
  const uptimeSeconds = validStart !== null
    ? Math.max(0, Math.floor((now - validStart) / 1000))
    : Math.max(0, Math.floor(process.uptime()));

  return {
    status: "ok",
    pid: process.pid,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    uptimeSeconds,
    startedAtMs: validStart ?? Math.max(0, now - uptimeSeconds * 1000),
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    memory: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      external: mem.external,
    },
    sseClients: resolveCount(sseClients),
    activeRuns: resolveCount(activeRuns),
  };
}

