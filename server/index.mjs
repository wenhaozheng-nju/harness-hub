import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { consoleCatalog, consoleEvent, consoleKbOverview, consoleOverview, consoleRun, summarizeSkills } from "./lib/console-protocol.mjs";
import { loadConfig, REPO_ROOT } from "./config.mjs";
import { createMuseSync } from "./adapters/muse.mjs";
import { transcriptMessageLimit } from "./adapters/transcript.mjs";
import { parseRemoteHarnessId } from "./adapters/remote-node.mjs";
import { createAuthManager } from "./lib/auth.mjs";
import { createInFlightRequests } from "./lib/in-flight-requests.mjs";
import { createInFlightRunJournal } from "./lib/in-flight-runs.mjs";
import {
  expandUserPath,
  isDirectModuleRun,
  writeFileAtomicSync,
} from "./lib/platform.mjs";
import { matchesSessionWorkspace, sameSessionWorkspace } from "./lib/session-workspace.mjs";
import {
  getSlashCatalog,
  parseInlineSlashDirectives,
  searchMentionsAsync,
} from "./lib/composer-assist.mjs";
import {
  buildHandoffPrompt,
  buildSessionSnippetDetail,
  createLineageStore,
  createRelayRegistry,
  ensureRelayToken,
  expandSessionMentions,
  validateRelayRequest,
  verifyRelayBearer,
} from "./lib/cross-harness.mjs";
import { createInteractionStore } from "./lib/interactions.mjs";
import { HUB_CHOICE_INSTRUCTION, buildHubChoiceFollowup, parseHubChoiceQuestions } from "./lib/hub-choice-questions.mjs";
import { createMediaStore } from "./lib/media-store.mjs";
import { artifactRoots, serveArtifactFile } from "./lib/artifact-files.mjs";
import {
  acceptsInputImages,
  COPILOT_IMAGE_ONLY_PROMPT,
  createInputImageStore,
  decodeInputImages,
  INPUT_IMAGE_ROUTE,
  MAX_IMAGE_REQUEST_BYTES,
} from "./lib/input-images.mjs";
import { generateQr } from "./lib/qr.mjs";
import { createQuickCommandsStore } from "./lib/quick-commands.mjs";
import { assertDispatchModelAllowed } from "./lib/model-scoring.mjs";
import { createSubscriptionsCollector } from "./lib/subscriptions.mjs";
import {
  collectHostResources,
  getHubHealthMetrics,
  readHarnessConfigSummaries,
  readLocalSqliteUsageRollups,
  readOpenClawCronJobs,
} from "./lib/runtime-telemetry.mjs";
import {
  sanitizeMessageText,
  sanitizeToolText,
  toPlainPreview,
} from "./lib/sanitize.mjs";
import {
  applySecurityHeaders,
  assertPathUnderRoots,
  isLoopbackAddress,
  safeHarnessId,
  safeSessionId,
  scrubSecrets,
} from "./lib/security.mjs";
import { createSessionMetaStore, GROUP_COLORS } from "./lib/session-meta.mjs";
import { buildSessionTitle, isPromptDerivedTitle } from "./lib/session-titles.mjs";
import { getWorkspaceDiff } from "./lib/workspace-git.mjs";
import { summarizeModelScores } from "./lib/model-scoring.mjs";
import { createUnifiedAssistantManager } from "./lib/unified-assistant.mjs";
import { createMaintenanceGate, isDirectLoopbackRequest } from "./lib/maintenance-gate.mjs";
import { versionWebCodeUrls } from "./lib/web-code-urls.mjs";
import {
  MAX_VOICE_REQUEST_BYTES,
  probeVoiceRuntime,
  transcribeVoiceAudio,
} from "./lib/voice-transcribe.mjs";

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_BUFFER = 500;
const SSE_HEARTBEAT_MS = 20_000;
const MAX_REPLAY_BYTES = 256 * 1024;
const MAX_REPLAY_EVENT_BYTES = 32 * 1024;
const MAX_EVENT_BUFFER_BYTES = 1024 * 1024;
const MAX_SSE_CLIENT_BYTES = 2 * 1024 * 1024;
const SSE_RUNAWAY_BACKPRESSURE_BYTES = 8 * 1024 * 1024;
const SSE_TRANSCRIPT_MAX_BYTES = 256 * 1024;
const SSE_TRANSCRIPT_LIMIT = 80;
const HUB_CHOICE_METHOD = "harness-hub/choice";
const MAX_RUN_RECEIPTS = 200;
const MAX_RUN_JOURNAL_BYTES = 256 * 1024;
const RECOVERY_CHECK_MS = 30_000;
const MAX_RECOVERY_ATTEMPTS = 3;
const TERMINAL_TURN_STATES = new Map([
  ["turn.completed", "completed"],
  ["turn_completed", "completed"],
  ["turn.error", "error"],
  ["turn_error", "error"],
  ["turn.interrupted", "interrupted"],
  ["turn_interrupted", "interrupted"],
]);

function getReplayDedupeKey(payload) {
  const { type, threadId, turnId, turn, attempt, harness, sessionId, session } = payload;
  if (type === "assistant.turn.updated" && threadId && turn?.id) {
    return JSON.stringify([type, threadId, turn.id]);
  }
  if (type === "assistant.dispatch.progress" && threadId && turnId && attempt != null) {
    return JSON.stringify([type, threadId, turnId, attempt]);
  }
  if (type === "session.snapshot" && (harness || session?.harness) && (sessionId || session?.id)) {
    return JSON.stringify([type, harness || session.harness, sessionId || session.id]);
  }
  if (type === "sessions.sync") return JSON.stringify([type, harness || ""]);
  return "";
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};
const SW_VERSION_PLACEHOLDER = "__HH_ASSET_VERSION__";

function computeWebAssetVersion(rootDir) {
  try {
    const files = [];
    const walk = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          files.push({
            full,
            rel: path.relative(rootDir, full).split(path.sep).join("/"),
          });
        }
      }
    };
    walk(rootDir);
    files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const hasher = crypto.createHash("sha256");
    for (const item of files) {
      hasher.update(item.rel, "utf8");
      hasher.update("\0");
      hasher.update(fs.readFileSync(item.full));
    }
    return hasher.digest("hex").slice(0, 10);
  } catch {
    return crypto.randomBytes(5).toString("hex");
  }
}

function makeHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function nodeModelMetadata(model, adapter) {
  const rawId = typeof model === "string" ? model : model?.id;
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id || id.length > 200 || scrubSecrets(id) !== id || /:\/\//.test(id)) return null;
  const advertised = [model?.efforts, model?.reasoningEfforts, model?.supportedReasoningEfforts]
    .find(Array.isArray) ?? (model?.reasoning === false ? [] : adapter.reasoningEfforts);
  const efforts = Array.isArray(advertised) ? [...new Set(advertised.map((entry) =>
    String(typeof entry === "string" ? entry : entry?.id || entry?.value || entry?.reasoningEffort || "")
      .trim().toLowerCase()).filter((value) => /^[a-z][a-z0-9-]{0,20}$/.test(value)))] : undefined;
  const defaultEffort = model?.defaultEffort ?? model?.defaultReasoningEffort;
  return {
    id,
    label: scrubSecrets(String(model?.label || model?.displayName || model?.name || id)).slice(0, 120),
    ...(model?.default === true ? { default: true } : {}),
    ...(efforts ? { efforts } : {}),
    ...(efforts?.includes(defaultEffort) ? { defaultEffort } : {}),
  };
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  applySecurityHeaders(res);
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES, deadlineMs = 0) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    const fail = (error) => {
      if (aborted) return;
      aborted = true;
      clearTimeout(deadline);
      chunks.length = 0;
      reject(error);
    };
    const deadline = deadlineMs
      ? setTimeout(() => fail(makeHttpError("Upload timed out / 图片上传超时", 408)), deadlineMs)
      : null;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(makeHttpError("Request body exceeds the allowed size / 请求体超过大小限制", 413));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      clearTimeout(deadline);
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          resolve(parsed);
        } else {
          resolve({ value: parsed });
        }
      } catch {
        reject(makeHttpError("Invalid JSON request body", 400));
      }
    });

    req.on("error", fail);
  });
}

function safeDecodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw makeHttpError("Malformed URI component", 400);
  }
}

function isSafeSimpleName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 128 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    !name.includes("\0") &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

function formatLocalBaseUrl(host, port) {
  const h = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const bracketed = h.includes(":") && !h.startsWith("[") ? "[" + h + "]" : h;
  return "http://" + bracketed + ":" + port;
}

const USAGE_WINDOW_DAYS = 7;
const USAGE_WINDOW_MS = USAGE_WINDOW_DAYS * 86_400_000;

function pickTopModel(modelCounts) {
  let bestModel = "";
  let bestCount = 0;
  for (const [model, count] of modelCounts.entries()) {
    if (count > bestCount || (count === bestCount && bestModel && model.localeCompare(bestModel) < 0)) {
      bestModel = model;
      bestCount = count;
    }
  }
  return bestModel;
}

function buildUsageSummary({ rawSessions = [], localHarnesses = [], lanPeers = [], adapters = [] } = {}) {
  const now = Date.now();
  const cutoffMs = now - USAGE_WINDOW_MS;
  const adapterById = new Map();
  for (const a of Array.isArray(adapters) ? adapters : []) {
    if (a?.id) adapterById.set(String(a.id), a);
  }

  const harnessMap = new Map();
  const ensureBucket = (id, defaults = {}) => {
    let rec = harnessMap.get(id);
    if (!rec) {
      const desc = adapterById.get(id);
      rec = {
        id,
        name: String(defaults.name || desc?.name || id),
        sessions: 0,
        active7d: 0,
        recordedTokensSum: 0,
        hasRecordedTokens: false,
        modelCounts: new Map(),
        running: Boolean(defaults.running ?? desc?.running ?? false),
        available: Boolean(defaults.available ?? desc?.available ?? false),
      };
      harnessMap.set(id, rec);
    }
    return rec;
  };

  let totalHarnesses = 0;
  let readyHarnesses = 0;
  const countedHarnessIds = new Set();

  for (const h of Array.isArray(localHarnesses) ? localHarnesses : []) {
    if (!h?.id) continue;
    const id = String(h.id);
    const rec = ensureBucket(id, {
      name: h.name || id,
      running: Boolean(h.running),
      available: Boolean(h.available),
    });
    if (!countedHarnessIds.has(id)) {
      countedHarnessIds.add(id);
      totalHarnesses += 1;
      if (rec.available || rec.running) readyHarnesses += 1;
    }
  }

  for (const peer of Array.isArray(lanPeers) ? lanPeers : []) {
    if (!peer?.nodeId || !Array.isArray(peer.harnesses)) continue;
    const peerOnline = Boolean(peer.online);
    for (const hid of peer.harnesses) {
      const cleanHid = String(hid || "").trim();
      if (!cleanHid) continue;
      const remoteId = "remote:" + peer.nodeId + ":" + cleanHid;
      const rec = ensureBucket(remoteId, {
        name: (peer.name || peer.nodeId) + " · " + cleanHid,
        running: peerOnline,
        available: peerOnline,
      });
      if (!countedHarnessIds.has(remoteId)) {
        countedHarnessIds.add(remoteId);
        totalHarnesses += 1;
        if (rec.available || rec.running) readyHarnesses += 1;
      }
    }
  }

  const sessionsList = Array.isArray(rawSessions) ? rawSessions : [];
  const totalSessions = sessionsList.length;
  let activeLast7d = 0;
  let totalRecordedTokens = 0;
  let anyRecordedTokens = false;

  for (const s of sessionsList) {
    if (!s || typeof s !== "object") continue;
    const hid = String(s.harness || "").trim();
    const rec = hid ? ensureBucket(hid) : null;
    if (rec) rec.sessions += 1;

    const updatedMs = Number(s.updatedAtMs);
    if (Number.isFinite(updatedMs) && updatedMs >= cutoffMs) {
      activeLast7d += 1;
      if (rec) rec.active7d += 1;
    }

    const tok = Number(s.tokensUsed);
    if (Number.isFinite(tok) && tok > 0) {
      const intTok = Math.trunc(tok);
      if (intTok > 0) {
        totalRecordedTokens += intTok;
        anyRecordedTokens = true;
        if (rec) {
          rec.recordedTokensSum += intTok;
          rec.hasRecordedTokens = true;
        }
      }
    }

    const model = typeof s.model === "string" ? s.model.trim() : "";
    if (rec && model) {
      rec.modelCounts.set(model, (rec.modelCounts.get(model) || 0) + 1);
    }
  }

  const byHarness = Array.from(harnessMap.values())
    .map((rec) => ({
      id: rec.id,
      name: rec.name,
      sessions: rec.sessions,
      active7d: rec.active7d,
      recordedTokens: rec.hasRecordedTokens && rec.recordedTokensSum > 0 ? rec.recordedTokensSum : null,
      sharePct: totalSessions > 0 ? Math.round((rec.sessions / totalSessions) * 100) : 0,
      topModel: pickTopModel(rec.modelCounts),
      running: rec.running,
      available: rec.available,
    }))
    .sort((a, b) => {
      if (b.sessions !== a.sessions) return b.sessions - a.sessions;
      const aReady = a.available || a.running ? 1 : 0;
      const bReady = b.available || b.running ? 1 : 0;
      if (bReady !== aReady) return bReady - aReady;
      return a.id.localeCompare(b.id);
    });

  return {
    windowDays: USAGE_WINDOW_DAYS,
    totalSessions,
    activeLast7d,
    readyHarnesses,
    totalHarnesses,
    recordedTokens: anyRecordedTokens && totalRecordedTokens > 0 ? totalRecordedTokens : null,
    byHarness,
  };
}

async function loadDefaultServiceFactories() {
  const [discMod, adapterMod, memoryMod] = await Promise.all([
    import("./discovery/index.mjs"),
    import("./adapters/registry.mjs"),
    import("./memory/index.mjs"),
  ]);
  return {
    createDiscoveryService: discMod.createDiscoveryService,
    createAdapterRegistry: adapterMod.createAdapterRegistry,
    createMemoryService: memoryMod.createMemoryService,
  };
}

export async function createHubServer(opts = {}) {
  const config = loadConfig(opts);
  const startedAtMs = Date.now();
  const museRuntimeFile = config.museBrowserosRuntimeFile
    ? expandUserPath(String(config.museBrowserosRuntimeFile))
    : "";
  const museSyncEnabled = config.mode === "hub" && Boolean(museRuntimeFile);
  const museSync = createMuseSync({ runtimeFile: museRuntimeFile });

  const auth = createAuthManager({
    authFile: config.authFile,
    username: config.username,
    password: config.password,
    authRequired: config.authRequired,
    lanMode: config.lan,
    mode: config.mode,
    cookieSecure: config.cookieSecure,
    trustProxy: config.trustProxy,
  });

  const interactions = opts.interactions || createInteractionStore();
  const sessionMeta = createSessionMetaStore(config.metaFile);
  const quickCommands = createQuickCommandsStore(config.quickCommandsFile);
  const lineage = createLineageStore(config.handoffFile);
  const relays = createRelayRegistry();
  const relayToken = ensureRelayToken(config.relayTokenFile);
  const maintenanceGate = createMaintenanceGate({ rootDir: opts.bundleRoot || REPO_ROOT });
  const mediaStore = createMediaStore({
    dataDir: config.dataDir,
    allowedRoots: config.allowedRoots,
  });
  const artifactFileRoots = artifactRoots([
    ...config.workspaces, path.join(config.dataDir, "assistant-workspace"),
  ]);
  const userImagesRoot = path.join(config.dataDir, "user-images");
  const inputImageStore = createInputImageStore(userImagesRoot);
  function isUnderUserImagesRoot(candidatePath) {
    if (!candidatePath || typeof candidatePath !== "string") return false;
    let realRoot;
    try {
      realRoot = fs.realpathSync(userImagesRoot);
    } catch {
      realRoot = path.resolve(userImagesRoot);
    }
    const normCand = process.platform === "win32"
      ? path.resolve(candidatePath).toLowerCase()
      : path.resolve(candidatePath);
    const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    if (normCand === normRoot) return true;
    const rel = path.relative(normRoot, normCand);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }
  let activeImageRequests = 0;
  async function withImageTurnBody(req, handle) {
    const isJson = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() === "application/json";
    const contentLength = Number(req.headers["content-length"]);
    const largeRequest = isJson && (!Number.isFinite(contentLength) || contentLength > MAX_JSON_BODY_BYTES);
    if (largeRequest && activeImageRequests >= 4) {
      throw makeHttpError("Too many concurrent send requests / 发送请求较多，请稍后重试", 429);
    }
    let body;
    let decodedImages;
    if (largeRequest) activeImageRequests++;
    try {
      body = await readJsonBody(req, largeRequest ? MAX_IMAGE_REQUEST_BYTES : undefined, largeRequest ? 60_000 : 0);
      if (body.images !== undefined && (!isJson || !auth.verifySameOrigin(req).ok)) {
        throw makeHttpError("Upload images from the current Hub / 请从当前工作台上传图片", 403);
      }
      decodedImages = decodeInputImages(body.images);
    } finally {
      if (largeRequest) activeImageRequests--;
    }
    return await handle(body, decodedImages);
  }

  const subscriptionsCollector = createSubscriptionsCollector({ config });

  async function getSubscriptions(models, fresh = false, { nonBlocking = false } = {}) {
    if (opts.getSubscriptions) {
      const p = Promise.resolve().then(() =>
        opts.getSubscriptions({ models, fresh, nonBlocking, probe: !nonBlocking })
      );
      if (!nonBlocking || fresh) return p;
      let timer = null;
      return Promise.race([
        p,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), 50);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
    if (config.demo || config.mode === "node") {
      const available = (models.antigravity || []).filter((m) =>
        Number.isFinite(m.quotaPct) && m.quotaPct >= 0 && m.quotaPct <= 100);
      const modelQuotas = Object.fromEntries(available.map((m) => [m.id, m.quotaPct]));
      const pct = available.length ? Math.min(...Object.values(modelQuotas)) : null;
      const tone = pct == null ? "muted" : pct < 20 ? "critical" : pct < 50 ? "warn" : "ok";
      const text = pct == null ? (config.lang === "zh" ? "暂无数据" : "Unavailable") : pct + "%";
      return {
        checkedAt: new Date().toISOString(),
        summary: { antigravityMinPct: pct },
        items: [{
          id: "antigravity_google", accent: "antigravity", name: "Google Antigravity",
          status: tone, statusLabel: text, modelQuotas,
          bars: available.map((m) => ({ label: m.displayName || m.name || m.id, remainingPct: m.quotaPct })),
        }],
        harnessBadges: { antigravity: { pct, text, tone } },
      };
    }
    const allowWarmup = !closed && !opts.adapters;
    return subscriptionsCollector.getCachedSnapshot({
      config,
      discovery,
      adapters,
      models,
      fresh,
      background: Boolean(nonBlocking && allowWarmup),
      ...(nonBlocking ? { triggerWarmup: allowWarmup } : {}),
      ...getTelemetryHomes(),
    });
  }

  function getTelemetryHomes() {
    return {
      ...(opts.codexHome || config.codexHome ? { codexHome: opts.codexHome || config.codexHome } : {}),
      ...(opts.copilotHome || config.copilotHome ? { copilotHome: opts.copilotHome || config.copilotHome } : {}),
      ...(opts.openclawHome || config.openclawHome ? { openclawHome: opts.openclawHome || config.openclawHome } : {}),
      ...(opts.geminiHome || config.geminiHome ? { geminiHome: opts.geminiHome || config.geminiHome } : {}),
    };
  }

  const BOOTSTRAP_AUX_TTL_MS = 15_000;
  const BOOTSTRAP_FAST_TTL_MS = 2_500;
  const CAPABILITIES_SWR_MAX_MS = 180_000;
  let bootstrapAuxCache = null;
  let bootstrapAuxPromise = null;
  let bootstrapFastCache = null;
  let bootstrapFastPromise = null;
  let bootstrapPayloadPromise = null;
  let allCapabilitiesCache = null;
  let allCapabilitiesPromise = null;
  let kbMentionCache = null;

  function invalidateBootstrapAux() {
    bootstrapAuxCache = null;
    bootstrapFastCache = null;
    bootstrapPayloadPromise = null;
    allCapabilitiesCache = null;
    kbMentionCache = null;
  }

  async function getKbMentionEntries(searchQuery = "") {
    const cleanQ = String(searchQuery || "")
      .trim()
      .replace(/^@?(?:kb|memory):/i, "")
      .trim();
    const now = Date.now();
    if (!cleanQ && kbMentionCache && now - kbMentionCache.at < BOOTSTRAP_AUX_TTL_MS) {
      return kbMentionCache.entries;
    }
    const queried = await (memory.queryEntries?.({ q: cleanQ, limit: 100, includeNative: false }) ||
      Promise.resolve(null)).catch(() => null);
    const rawList = Array.isArray(queried?.results)
      ? queried.results
      : Array.isArray(queried?.entries)
        ? queried.entries
        : [];
    const deduped = [];
    const seenIds = new Set();
    for (const item of rawList) {
      const id = String(item?.id || item?.problem_id || "").trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const latestStatus = String(item?.latestStatus || item?.status || "unmeasured");
      deduped.push({
        ...item,
        id,
        latestStatus,
        status: latestStatus,
      });
    }
    if (!cleanQ) {
      kbMentionCache = { at: Date.now(), entries: deduped };
    }
    return deduped;
  }

  const sessionDirectoryRequests = createInFlightRequests();

  function listSessionDirectory({ harness = "all", search = "", cwd = "", fresh = false, limit = 80 } = {}) {
    const key = JSON.stringify([harness, search, cwd, fresh, limit]);
    return sessionDirectoryRequests.run(key, () => adapters.listSessions({ harness, search, cwd, fresh, limit }));
  }

  function invalidateBootstrapFast() {
    bootstrapFastCache = null;
    bootstrapFastPromise = null;
    bootstrapPayloadPromise = null;
    sessionDirectoryRequests.clear();
  }

  async function getBootstrapFast({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && bootstrapFastCache && now - bootstrapFastCache.at < BOOTSTRAP_FAST_TTL_MS) {
      return bootstrapFastCache.value;
    }
    if (!fresh && bootstrapFastPromise) return bootstrapFastPromise;
    const request = Promise.all([
      adapters.listModels(),
      listSessionDirectory({ limit: 120, fresh }),
    ])
      .then(([models, rawSessions]) => {
        const value = { models, rawSessions };
        if (bootstrapFastPromise === request || fresh) bootstrapFastCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (bootstrapFastPromise === request) bootstrapFastPromise = null;
      });
    if (!fresh) bootstrapFastPromise = request;
    return request;
  }

  async function getAllCapabilities({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && allCapabilitiesCache) {
      const age = now - allCapabilitiesCache.at;
      if (age < BOOTSTRAP_AUX_TTL_MS) return allCapabilitiesCache.value;
      if (age < CAPABILITIES_SWR_MAX_MS) {
        if (!allCapabilitiesPromise) {
          void getAllCapabilities({ fresh: true }).catch(() => {});
        }
        return allCapabilitiesCache.value;
      }
    }
    if (!fresh && allCapabilitiesPromise) return allCapabilitiesPromise;
    const request = Promise.all([
      discovery.discoverAll({ fresh }),
      adapters.listModels(),
    ])
      .then(([discSnap, models]) => {
        const adaptersList = adapters.listAdapters();
        const value = { discSnap, models, adaptersList };
        allCapabilitiesCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (allCapabilitiesPromise === request) allCapabilitiesPromise = null;
      });
    allCapabilitiesPromise = request;
    return request;
  }

  async function getBootstrapAux({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && bootstrapAuxCache && now - bootstrapAuxCache.at < BOOTSTRAP_AUX_TTL_MS) {
      return bootstrapAuxCache.value;
    }
    if (!fresh && bootstrapAuxPromise) return bootstrapAuxPromise;
    const telemetryHomes = getTelemetryHomes();
    const request = Promise.all([
      memory.getOverview().catch(() => ({
        memoryDir: config.memoryDir,
        stats: { totalEntries: 0, problems: 0, guardrails: 0, unresolved: 0 },
        freshness: {},
      })),
      collectHostResources().catch(() => null),
      readOpenClawCronJobs(telemetryHomes).catch(() => null),
      readHarnessConfigSummaries(telemetryHomes).catch(() => null),
      memory.getSkillsMatrix?.().catch(() => null),
      !config.demo
        ? Promise.resolve(adapters.getAdapter?.("openclaw")?.listAgents?.()).catch(() => [])
        : Promise.resolve([]),
    ])
      .then(([memOverview, resources, cron, harnessConfigs, skillsMatrix, rawOpenClawAgents]) => {
        const value = {
          memorySummary: {
            memoryDir: memOverview.memoryDir || config.memoryDir,
            stats: memOverview.stats || {},
            freshness: memOverview.freshness || {},
          },
          resources,
          cron,
          harnessConfigs,
          skillsSummary: summarizeSkills(skillsMatrix),
          openClawAgents: Array.isArray(rawOpenClawAgents) ? rawOpenClawAgents : [],
        };
        bootstrapAuxCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (bootstrapAuxPromise === request) bootstrapAuxPromise = null;
      });
    if (!fresh) bootstrapAuxPromise = request;
    return request;
  }

  function sanitizeMessagesForResponse(messages) {
    if (!Array.isArray(messages)) return [];
    return messages.map((m) => {
      if (!m || typeof m !== "object") return m;
      if (typeof m.text !== "string") return m;
      const role = String(m.role || "assistant");
      const cleanText =
        role === "tool"
          ? sanitizeToolText(m.text)
          : role === "user" || role === "assistant"
            ? sanitizeMessageText(m.text, { role })
            : m.text;
      return cleanText === m.text ? m : { ...m, text: cleanText };
    });
  }

  function sanitizeSessionPreview(session) {
    if (!session || typeof session !== "object") return session;
    if (typeof session.preview !== "string" || !session.preview) return session;
    const cleaned = toPlainPreview(session.preview, 140);
    return cleaned === session.preview ? session : { ...session, preview: cleaned };
  }

  // SSE event bus with bounded replay ring buffer
  let eventSeq = Date.now() * 1024;
  let replayFloor = eventSeq;
  let eventBufferBytes = 0;
  const eventBuffer = [];
  const sseClients = new Map(); // clientId -> { res, nodeScope, focus, heartbeat }
  const activeRuns = new Map(); // runId -> { runId, harness, sessionId, turnId, status, startedAtMs }
  const countActiveRuns = () => {
    const now = Date.now();
    let count = 0;
    for (const run of activeRuns.values()) {
      if (!run || run.status !== "running") continue;
      if (
        typeof adapters?.hasActiveRun === "function" &&
        !adapters.hasActiveRun(run.runId) &&
        now - Number(run.startedAtMs || 0) > 20_000
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  };
  const openSockets = new Set();
  const runJournalFile = path.join(config.dataDir, "turn-receipts.json");
  const inFlightRunsFile =
    opts.inFlightRunsFile !== undefined
      ? opts.inFlightRunsFile
        ? path.resolve(opts.inFlightRunsFile)
        : ""
      : path.join(config.dataDir, "in-flight-runs.json");
  const inFlightRunJournal = createInFlightRunJournal({ filePath: inFlightRunsFile });
  const startupDetectedAtMs = Date.now();
  const startupInterruptedRuns = inFlightRunJournal
    .getStartupEntries()
    .filter((entry) => entry && entry.isSubprocess !== false);
  const startupRunIds = new Set(startupInterruptedRuns.map((entry) => entry.runId));
  const autoResumeInterruptedSessions =
    opts.autoResumeInterruptedSessions !== undefined
      ? Boolean(opts.autoResumeInterruptedSessions)
      : !config.demo;
  const startupRecoveryDelayMs =
    opts.startupRecoveryDelayMs !== undefined ? Math.max(0, Number(opts.startupRecoveryDelayMs) || 0) : 250;
  const MAX_WORKBENCH_BRIDGE_AUTO_RESUMES = 6;
  const WORKBENCH_RECOVERY_RECHECK_MS = 5000;
  let shuttingDownForBridgeRestart = false;
  let startupRecoveryTimer = null;
  const runReceipts = new Map();
  const recoveryRuns = new Map();
  const titleUpdates = new Map();
  let recoveryTimer;
  let runReceiptsSaveTimer = null;
  let runReceiptsSaveDirty = false;
  let stopping;

  try {
    if (fs.statSync(runJournalFile).size <= MAX_RUN_JOURNAL_BYTES) {
      const stored = JSON.parse(fs.readFileSync(runJournalFile, "utf8"));
      for (const receipt of Array.isArray(stored) ? stored.slice(-MAX_RUN_RECEIPTS) : []) {
        if (!receipt || !/^run_[a-f0-9]{12}$/.test(receipt.runId)) continue;
        if (!["running", "completed", "interrupted", "error"].includes(receipt.status)) continue;
        for (const field of ["harness", "sessionId", "turnId", "assistantMessageId"]) {
          if (typeof receipt[field] !== "string" || receipt[field].length > 250) {
            receipt[field] = "";
          }
        }
        if (!receipt.harness || !receipt.sessionId) continue;
        try {
          const bridgeInterruptedAtMs = Number(receipt.bridgeRestartInterruptedAtMs || 0);
          const record = {
            runId: receipt.runId,
            harness: safeHarnessId(receipt.harness),
            sessionId: safeSessionId(receipt.sessionId),
            turnId: receipt.turnId,
            assistantMessageId: receipt.assistantMessageId,
            status: receipt.status,
            ...(receipt.bridgeRestartInterrupted || bridgeInterruptedAtMs > 0
              ? {
                  bridgeRestartInterrupted: true,
                  bridgeRestartInterruptedAtMs: bridgeInterruptedAtMs || startupDetectedAtMs,
                }
              : {}),
          };
          runReceipts.set(record.runId, record);
          recoveryRuns.set(record.runId, { ...record, attempts: 0 });
        } catch {
          // An invalid receipt need not prevent recovery of the remaining runs.
        }
      }
    }
  } catch {
    // The journal is optional on first run or when no valid receipts are available.
  }

  for (const entry of startupInterruptedRuns) {
    if (!entry?.runId || !entry.harness || !entry.sessionId || String(entry.sessionId).startsWith("pending")) continue;
    try {
      const cleanHarness = safeHarnessId(entry.harness);
      const cleanSid = safeSessionId(entry.sessionId);
      const interruptedAtMs = Number(entry.bridgeRestartInterruptedAtMs || entry.updatedAtMs || startupDetectedAtMs);
      const existingRecovery = recoveryRuns.get(entry.runId);
      if (existingRecovery) {
        existingRecovery.status = "running";
        existingRecovery.bridgeRestartInterrupted = true;
        existingRecovery.bridgeRestartInterruptedAtMs = interruptedAtMs;
      } else {
        const synth = {
          runId: entry.runId,
          harness: cleanHarness,
          sessionId: cleanSid,
          turnId: String(entry.turnId || ""),
          assistantMessageId: "",
          status: "running",
          bridgeRestartInterrupted: true,
          bridgeRestartInterruptedAtMs: interruptedAtMs,
        };
        recoveryRuns.set(entry.runId, { ...synth, attempts: 0 });
      }
    } catch {
      // Ignore invalid journal entry.
    }
  }

  function flushRunReceiptsSave() {
    if (runReceiptsSaveTimer) {
      clearTimeout(runReceiptsSaveTimer);
      runReceiptsSaveTimer = null;
    }
    if (!runReceiptsSaveDirty) return;
    runReceiptsSaveDirty = false;
    try {
      writeFileAtomicSync(runJournalFile, JSON.stringify([...runReceipts.values()]), { mode: 0o600 });
    } catch {
      // Best-effort receipt persistence
    }
  }

  function saveRunReceipts({ immediate = true } = {}) {
    runReceiptsSaveDirty = true;
    if (immediate || closed) {
      flushRunReceiptsSave();
      return;
    }
    if (!runReceiptsSaveTimer) {
      runReceiptsSaveTimer = setTimeout(() => {
        runReceiptsSaveTimer = null;
        flushRunReceiptsSave();
      }, 250);
      runReceiptsSaveTimer.unref?.();
    }
  }

  function persistRunReceipt(run, { immediate = true } = {}) {
    if (!run.sessionId) return;
    const receipt = {
      runId: run.runId,
      harness: run.harness,
      sessionId: run.sessionId,
      turnId: run.turnId || "",
      assistantMessageId: run.assistantMessageId || "",
      status: run.status,
      ...(run.bridgeRestartInterrupted
        ? {
            bridgeRestartInterrupted: true,
            bridgeRestartInterruptedAtMs: Number(run.bridgeRestartInterruptedAtMs || Date.now()),
          }
        : {}),
    };
    const existing = runReceipts.get(receipt.runId);
    if (existing && Object.keys(receipt).every((key) => receipt[key] === existing[key])) return;
    runReceipts.delete(receipt.runId);
    runReceipts.set(receipt.runId, receipt);
    while (runReceipts.size > MAX_RUN_RECEIPTS) {
      const oldestTerminal = [...runReceipts.values()].find((record) => record.status !== "running");
      runReceipts.delete(oldestTerminal?.runId || runReceipts.keys().next().value);
    }
    saveRunReceipts({ immediate });
  }

  function hasPostBridgeRestartAssistantReply(messages, interruptedAtMs) {
    const cutoff = Number(interruptedAtMs || 0);
    if (!cutoff || !Array.isArray(messages)) return false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.role !== "assistant") continue;
      if (
        msg.phase === "commentary" ||
        msg.status === "running" ||
        msg.status === "streaming" ||
        msg.status === "error"
      ) {
        continue;
      }
      const ts = Number(msg.completedAtMs || msg.updatedAtMs || msg.createdAtMs || 0);
      if (ts > cutoff && String(msg.text || "").trim()) return true;
    }
    return false;
  }

  function isSubprocessBackedRun(run) {
    if (!run || isRemoteHarness(run.harness)) return false;
    if (run.bridgeRestartInterrupted || run.isSubprocess === true) return true;
    if (run.isSubprocess === false) return false;
    if (typeof adapters?.isSubprocessRun === "function") {
      return Boolean(adapters.isSubprocessRun(run.runId, run.harness));
    }
    const adapter = adapters?.getAdapter?.(run.harness);
    if (typeof adapter?.isSubprocessRun === "function") {
      return Boolean(adapter.isSubprocessRun(run.runId));
    }
    return !["codex", "antigravity"].includes(run.harness);
  }

  function buildWorkbenchBridgeRestartPrompt(lang, originalPrompt = "") {
    const isZh = String(lang || "").toLowerCase().startsWith("zh");
    const cleanOrig = String(originalPrompt || "").trim();
    if (isZh) {
      return [
        "【桥接重启自动续跑】上一轮执行因桥接服务重启导致本地子进程中断（非用户手动停止）。请先核对当前工作区与会话已有进度，接着未完成的步骤继续执行并完成验收，避免重复已完成的副作用。",
        cleanOrig ? `原始请求摘要：${toPlainPreview(cleanOrig, 360)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    return [
      "[Bridge Restart Auto-Resume] The previous subprocess turn was interrupted by a Hub restart (not stopped by user). Check current workspace and session progress first, then continue the unfinished steps and complete verification without repeating completed side effects.",
      cleanOrig ? `Original request summary: ${toPlainPreview(cleanOrig, 360)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async function withDeadline(work, timeoutMs) {
    let timeout;
    try {
      return await Promise.race([
        Promise.resolve().then(work),
        new Promise((resolve) => { timeout = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  let discovery = opts.discovery || null;
  let adapters = opts.adapters || null;
  let memory = opts.memory || null;
  let unsubscribeDiscovery = null;
  let actualPort = config.port;
  let localUrl = formatLocalBaseUrl(config.host, actualPort);
  let closed = false;

  function broadcastEvent(rawEvent) {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const rawType = String(rawEvent.type || "");
    if (rawType === "session.native.updated") {
      const sourceHarness = String(rawEvent.harness || "");
      const unseqPayload = {
        type: "session.native.updated",
        harness: sourceHarness,
        sessionId: String(rawEvent.sessionId || ""),
        timestampMs: Number(rawEvent.timestampMs) || Date.now(),
      };
      const unseqFrame = "event: message\ndata: " + JSON.stringify(unseqPayload) + "\n\n";
      const unseqBytes = Buffer.byteLength(unseqFrame);
      for (const [cid, client] of sseClients) {
        if (client.nodeScope && sourceHarness.startsWith("remote:")) continue;
        if (client.consoleFormat) {
          if (client.focus?.harness === sourceHarness && client.focus?.sessionId === unseqPayload.sessionId) {
            refreshFocusedTranscript(cid, client.focus);
          }
        } else writeSseFrame(cid, unseqFrame, unseqBytes);
      }
      return;
    }
    const seq = ++eventSeq;
    const payload = {
      ...rawEvent,
      ...(rawType === "sessions.sync" && rawEvent.pendingInteractions === undefined
        ? {
            pendingInteractions: interactions.list(),
            pendingInteractionsSeq: seq,
          }
        : {}),
      seq,
      timestampMs: Number(rawEvent.timestampMs) || Date.now(),
    };
    if (typeof payload.reply === "string" && payload.reply) {
      payload.reply = sanitizeMessageText(payload.reply, { role: "assistant" });
    }
    if (payload.message && typeof payload.message === "object" && typeof payload.message.text === "string") {
      const msgRole = String(payload.message.role || "assistant");
      if (msgRole === "tool") {
        payload.message = { ...payload.message, text: sanitizeToolText(payload.message.text) };
      } else if (msgRole === "user" || msgRole === "assistant") {
        payload.message = { ...payload.message, text: sanitizeMessageText(payload.message.text, { role: msgRole }) };
      }
    }
    if (payload.session && typeof payload.session === "object") {
      const title = sessionMeta.getSessionTitleState(payload.session.harness, payload.session.id);
      payload.session = sanitizeSessionPreview({
        ...payload.session,
        ...(title.title ? { title: title.source === "auto" && payload.session.nativeTitle ? payload.session.nativeTitle : title.title } : {}),
      });
    }
    const frame = "event: message\nid: " + seq + "\ndata: " + JSON.stringify(payload) + "\n\n";
    const bytes = Buffer.byteLength(frame);
    let consoleFrame;
    const sourceHarness = String(payload.harness || payload.session?.harness || "");
    if (bytes <= MAX_REPLAY_EVENT_BYTES) {
      eventBuffer.push({ seq, sourceHarness, frame, bytes, key: getReplayDedupeKey(payload) });
      eventBufferBytes += bytes;
      while (eventBuffer.length > MAX_EVENT_BUFFER || eventBufferBytes > MAX_EVENT_BUFFER_BYTES) {
        const discarded = eventBuffer.shift();
        eventBufferBytes -= discarded.bytes;
        replayFloor = Math.max(replayFloor, discarded.seq);
      }
    } else {
      replayFloor = seq;
    }
    for (const [cid, client] of sseClients) {
      if (client.nodeScope && sourceHarness.startsWith("remote:")) continue;
      if (client.consoleFormat) {
        consoleFrame ??= formatConsoleFrame(payload);
        writeSseFrame(cid, consoleFrame);
      } else writeSseFrame(cid, frame, bytes);
    }
    const evtType = String(payload.type || "");
    if (
      evtType.startsWith("turn.") ||
      evtType.startsWith("session.") ||
      evtType.startsWith("sessions.") ||
      evtType.startsWith("discovery.")
    ) {
      invalidateBootstrapFast();
    }
    if (evtType && !evtType.startsWith("assistant.") && unifiedAssistant) {
      try {
        unifiedAssistant.handleWorkerBroadcastEvent(payload);
      } catch {}
    }
  }

  function formatConsoleFrame(payload) {
    return "event: message\nid: " + payload.seq + "\ndata: " + JSON.stringify(consoleEvent(payload)) + "\n\n";
  }

  function writeSseFrame(clientId, frame, bytes = Buffer.byteLength(frame)) {
    const client = sseClients.get(clientId);
    const res = client?.res;
    if (!client || !res || res.writableEnded || res.destroyed || res.writableFinished || res.socket?.destroyed) {
      cleanupSseClient(clientId);
      return;
    }
    const preBuf = res.writableLength || 0;
    if (
      (res.writableNeedDrain && preBuf > SSE_RUNAWAY_BACKPRESSURE_BYTES) ||
      preBuf > SSE_RUNAWAY_BACKPRESSURE_BYTES ||
      preBuf + bytes > MAX_SSE_CLIENT_BYTES
    ) {
      cleanupSseClient(clientId, { destroy: true });
      return;
    }
    try {
      const ok = res.write(frame);
      if (!ok) {
        const postBuf = res.writableLength || 0;
        if ((res.writableNeedDrain && postBuf > SSE_RUNAWAY_BACKPRESSURE_BYTES) || postBuf > SSE_RUNAWAY_BACKPRESSURE_BYTES) {
          cleanupSseClient(clientId, { destroy: true });
        }
      }
    } catch {
      cleanupSseClient(clientId, { destroy: true });
    }
  }

  function cleanupSseClient(clientId, { destroy = false } = {}) {
    const client = sseClients.get(clientId);
    if (!client) return;
    sseClients.delete(clientId);
    client.stopWatching?.();
    if (client.heartbeat) clearInterval(client.heartbeat);
    try {
      if (destroy) client.res.destroy();
      else if (!client.res.writableEnded) client.res.end();
    } catch {
      // Ignore close errors.
    }
  }

  function openSseStream(req, res, url, { nodeScope = false } = {}) {
    const parseCursor = (value) => {
      const text = String(value ?? "").trim();
      if (!/^\d+$/.test(text)) return null;
      const cursor = Number(text);
      return Number.isSafeInteger(cursor) ? cursor : null;
    };
    // An automatic EventSource retry keeps the original query but supplies a newer delivered id.
    const afterSeq = parseCursor(req.headers["last-event-id"]) ?? parseCursor(url.searchParams.get("afterSeq")) ?? 0;
    const clientId = "sse_" + crypto.randomBytes(6).toString("hex");

    applySecurityHeaders(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    const replayFrames = [];
    let replayReset = afterSeq > 0 && (afterSeq < replayFloor || afterSeq > eventSeq);
    if (afterSeq > 0 && !replayReset) {
      const seen = new Set();
      let replayBytes = 0;
      for (let i = eventBuffer.length - 1; i >= 0; i -= 1) {
        const item = eventBuffer[i];
        if (item.seq <= afterSeq) break;
        if (nodeScope && item.sourceHarness.startsWith("remote:")) continue;
        if (item.key && seen.has(item.key)) continue;
        if (item.key) seen.add(item.key);
        replayBytes += item.bytes;
        if (replayBytes > MAX_REPLAY_BYTES) {
          replayReset = true;
          break;
        }
        replayFrames.push(item);
      }
    }

    const helloSeq = replayFrames.length > 0 && !replayReset ? afterSeq : eventSeq;
    const visibleInteractions = nodeScope
      ? interactions.list().filter((i) => !isRemoteHarness(i.harness))
      : interactions.list();
    const consoleFormat = !nodeScope && url.searchParams.get("format") === "console";
    const copilotDescriptor = !nodeScope && consoleFormat
      ? adapters.listAdapters?.().find((adapter) => adapter.id === "copilot")
      : null;
    const helloPayload = {
      type: consoleFormat ? "connected" : "hello",
      seq: helloSeq,
      clientId,
      mode: config.mode,
      serverTimeMs: Date.now(),
      pendingInteractions: visibleInteractions,
      pendingInteractionsSeq: eventSeq,
      ...(typeof copilotDescriptor?.desktopOnline === "boolean" ? { copilotDesktopOnline: copilotDescriptor.desktopOnline } : {}),
      ...(replayReset ? { replayReset: true } : {}),
    };
    const keepAlive = consoleFormat ? 'event: message\ndata: {"type":"ping"}\n\n' : ": keepalive\n\n";
    const heartbeat = setInterval(() => writeSseFrame(clientId, keepAlive), SSE_HEARTBEAT_MS);
    heartbeat.unref?.();
    sseClients.set(clientId, { res, nodeScope, consoleFormat, focus: null, heartbeat });
    const detach = () => cleanupSseClient(clientId);
    res.once("close", detach);
    res.once("error", () => cleanupSseClient(clientId, { destroy: true }));
    req.once("close", detach);

    writeSseFrame(clientId, "event: message\nid: " + helloSeq + "\ndata: " + JSON.stringify(helloPayload) + "\n\n");
    if (!replayReset) {
      for (const item of replayFrames.reverse()) {
        if (consoleFormat) writeSseFrame(clientId, formatConsoleFrame(JSON.parse(item.frame.split("\ndata: ")[1])));
        else writeSseFrame(clientId, item.frame, item.bytes);
      }
    }
  }

  function decorateSessionList(list) {
    return (list || []).map((session) => decorateSingleSession(session));
  }

  function activeConsoleRuns() {
    return [...activeRuns.values()].map(consoleRun).filter(Boolean);
  }

  let staleReconcileInFlight = null;

  async function reconcileStaleActiveRuns() {
    if (closed) return;
    if (staleReconcileInFlight) return staleReconcileInFlight;
    staleReconcileInFlight = (async () => {
      const now = Date.now();
      const candidates = [...activeRuns.values()].filter((r) => r && r.status === "running" && r.sessionId);
      await Promise.allSettled(
        candidates.map(async (run) => {
          if (run.status !== "running" || !run.sessionId) return;
          if (interactions.list({ harness: run.harness, sessionId: run.sessionId }).length > 0) return;
          const owns = typeof adapters?.hasActiveRun === "function" ? adapters.hasActiveRun(run.runId) : null;
          const minAgeMs = owns === false ? 5_000 : 20_000;
          if (now - Number(run.startedAtMs || 0) < minAgeMs) return;
          const idle = await withDeadline(
            () => Promise.resolve(adapters?.isSessionIdle?.(run.harness, run.sessionId)),
            1500
          ).catch(() => null);
          if (closed || idle !== true || run.status !== "running") return;
          inFlightRunJournal.remove(run.runId);
          startupRunIds.delete(run.runId);
          run.terminalEmitted = true;
          run.status = "completed";
          run.completedAtMs = Date.now();
          persistRunReceipt(run, { immediate: true });
          clearRunInteractions(run.runId, "completed", {
            harness: run.harness,
            sessionId: run.sessionId,
            turnId: run.turnId,
          });
          broadcastEvent({
            type: "turn.completed",
            runId: run.runId,
            harness: run.harness,
            sessionId: run.sessionId,
            turnId: run.turnId || null,
            ...(run.reply ? { reply: run.reply } : {}),
            healed: true,
          });
        })
      );
    })().finally(() => {
      staleReconcileInFlight = null;
    });
    return staleReconcileInFlight;
  }

  async function readSession(harness, sid, limit) {
    const detail = await adapters.getSessionDetail(harness, sid, { limit });
    repairPromptDerivedTitle(harness, sid, detail);
    const resolvedSid = detail.session?.id || sid;
    if (
      detail.session?.status === "idle" &&
      [...activeRuns.values()].some(
        (r) => r && r.status === "running" && r.harness === harness && (r.sessionId === sid || r.sessionId === resolvedSid)
      )
    ) {
      await withDeadline(() => reconcileStaleActiveRuns(), 2000).catch(() => {});
    }
    const state = getSessionRunState(harness, sid, detail);
    const run = activeRuns.get(state.activeRunId);
    return {
      ok: true, ...detail, ...state,
      session: decorateSingleSession(detail.session, detail.messages),
      liveRun: run ? { ...consoleRun(run), assistantText: sanitizeMessageText(run.reply || "", { role: "assistant" }) } : null,
      links: lineage.getSessionLinksGrouped(harness, resolvedSid),
      messages: sanitizeMessagesForResponse(inputImageStore.merge(harness, sid, detail.messages, limit)),
      pendingInteractions: interactions.list({ harness, sessionId: resolvedSid }),
      pendingInteractionsSeq: eventSeq,
    };
  }

  // Coalesce native file events and never deliver a stale read after a tab switches focus.
  async function refreshFocusedTranscript(clientId, focus) {
    if (focus.reading) {
      focus.dirty = true;
      return;
    }
    focus.reading = true;
    const { harness, sessionId } = focus;
    try {
      do {
        focus.dirty = false;
        const detail = await readSession(harness, sessionId, SSE_TRANSCRIPT_LIMIT);
        if (sseClients.get(clientId)?.focus !== focus) return;
        const payload = { ...detail, type: "session.transcript", harness, sessionId };
        const frame = "event: message\ndata: " + JSON.stringify(payload) + "\n\n";
        if (Buffer.byteLength(frame) <= SSE_TRANSCRIPT_MAX_BYTES) writeSseFrame(clientId, frame);
        else writeSseFrame(clientId, "event: message\ndata: " +
          JSON.stringify({ type: "session.transcript_unavailable", harness, sessionId }) + "\n\n");
      } while (focus.dirty);
    } catch {
      // A session may disappear while it is being watched.
    } finally {
      focus.reading = false;
    }
  }

  function decorateSingleSession(session, detailMessages = null) {
    if (!session) return session;
    const run = [...activeRuns.values()].findLast((r) =>
      r.harness === session.harness && r.sessionId === session.id && r.status === "running");
    const journalEntry = !run ? inFlightRunJournal.findBySession(session.harness, session.id) : null;
    let bridgeInterruptedAtMs = 0;
    if (journalEntry && startupRunIds.has(journalEntry.runId) && journalEntry.isSubprocess !== false) {
      const cutoff = Number(journalEntry.bridgeRestartInterruptedAtMs || journalEntry.updatedAtMs || startupDetectedAtMs);
      if (detailMessages && hasPostBridgeRestartAssistantReply(detailMessages, cutoff)) {
        inFlightRunJournal.consumeStartupEntry(journalEntry.runId);
        startupRunIds.delete(journalEntry.runId);
      } else {
        bridgeInterruptedAtMs = cutoff;
      }
    }
    const decorated = sessionMeta.decorateSession(session);
    return interactions.decorateSession(sanitizeSessionPreview({
      ...decorated,
      projectName: decorated.projectName || path.basename(decorated.projectCwd ?? decorated.cwd ?? ""),
      ...(bridgeInterruptedAtMs > 0
        ? {
            status: "error",
            bridgeRestartInterrupted: true,
            bridgeRestartInterruptedAtMs: bridgeInterruptedAtMs,
          }
        : {}),
      ...(run ? { status: session.status === "waiting_input" ? "waiting_input" : "running",
        activeRunId: run.runId, activeTurnId: run.turnId || session.activeTurnId } : {}),
    }));
  }

  function withSessionTitleUpdate(harness, sessionId, update) {
    const key = harness + ":" + sessionId;
    const next = (titleUpdates.get(key) || Promise.resolve()).catch(() => {}).then(update);
    titleUpdates.set(key, next);
    return next.finally(() => {
      if (titleUpdates.get(key) === next) titleUpdates.delete(key);
    });
  }

  function publishSessionTitle(harness, sessionId, meta) {
    if (meta.title) {
      lineage.updateLinkTitle(harness, sessionId, meta.title);
      unifiedAssistant.updateLinkedSessionTitle(harness, sessionId, meta.title);
    }
    broadcastEvent({ type: "session.updated", harness, sessionId, meta });
  }

  function seedSessionTitle(harness, sessionId, { prompt, providedTitle, fromAssistant, existingSession }) {
    if (!sessionId) return "";
    const current = sessionMeta.getSessionTitleState(harness, sessionId);
    if (current.source === "manual" || current.source === "native" || (existingSession && !providedTitle)) return current.title;
    if (isRemoteHarness(harness) && !providedTitle) return "";
    const source = providedTitle && !fromAssistant ? undefined : "auto";
    const title = providedTitle || buildSessionTitle(prompt, config.lang);
    const meta = sessionMeta.setSessionOrg(harness, sessionId, { title, titleSource: source });
    publishSessionTitle(harness, sessionId, meta);
    return title;
  }

  async function refineSessionTitle(harness, sessionId, prompt, reply) {
    const current = sessionMeta.getSessionTitleState(harness, sessionId);
    if (current.source !== "auto" || current.refined || isRemoteHarness(harness)) return;
    const native = await adapters.getSessionDetail?.(harness, sessionId, { limit: 1 });
    if (closed || !native?.session || native.session.nativeTitle ||
        (!isPromptDerivedTitle(native.session.title, prompt, sessionId) && native.session.title !== current.title)) return;
    const generated = config.assistant.autoSessionTitles
      ? await unifiedAssistant.suggestConversationTitle(prompt, reply, config.lang).catch(() => "")
      : "";
    await withSessionTitleUpdate(harness, sessionId, async () => {
      const latest = sessionMeta.getSessionTitleState(harness, sessionId);
      if (closed || latest.source !== "auto" || latest.refined || latest.title !== current.title) return;
      const title = generated || current.title;
      if (adapters.getAdapter?.(harness)?.renameSession) {
        const currentNative = await adapters.getSessionDetail(harness, sessionId, { limit: 1 });
        if (closed || !currentNative?.session || currentNative.session.nativeTitle ||
            currentNative.session.title !== native.session.title) return;
        await adapters.renameSession(harness, sessionId, title).catch(() => null);
      }
      if (closed) return;
      const meta = sessionMeta.setSessionOrg(harness, sessionId, { title, titleSource: "auto", titleRefined: true });
      publishSessionTitle(harness, sessionId, meta);
    });
  }

  function repairPromptDerivedTitle(harness, sessionId, detail) {
    if (!detail.session || isRemoteHarness(harness) || detail.session.nativeTitle ||
        sessionMeta.getSessionTitleState(harness, sessionId).source) return;
    const prompt = detail.messages?.find((message) => message.role === "user")?.text;
    if (!prompt || !isPromptDerivedTitle(detail.session.title, prompt)) return;
    const title = buildSessionTitle(prompt, config.lang);
    if (title === detail.session.title) return;
    const meta = sessionMeta.setSessionOrg(harness, sessionId, { title, titleSource: "auto" });
    publishSessionTitle(harness, sessionId, meta);
  }

  function getSessionRunState(harness, sessionId, detail) {
    const run = [...activeRuns.values()].findLast((record) =>
      record.harness === harness && (record.sessionId === sessionId || record.sessionId === detail.session?.id));
    if (!run) return {};
    if (run.status === "running") {
      if (detail.activeTurnId && detail.activeTurnId !== run.turnId) return {};
      return { activeRunId: run.runId, ...(run.turnId ? { activeTurnId: run.turnId } : {}) };
    }
    if (!run.completedAtMs || detail.activeTurnId || detail.session?.status === "running" ||
      Number(detail.terminalTurnEndedAtMs || 0) > run.completedAtMs ||
      detail.messages?.some((message) => message.role === "user" && Number(message.createdAtMs || 0) > run.completedAtMs)) {
      return {};
    }
    return {
      terminalRunId: run.runId,
      ...(run.turnId ? { terminalTurnId: run.turnId } : {}),
      terminalTurnStatus: run.status,
      terminalTurnEndedAtMs: run.completedAtMs,
    };
  }

  function isRemoteHarness(harnessId) {
    const raw = String(harnessId || "").trim().toLowerCase();
    if (!raw) return false;
    if (raw.startsWith("remote:") || raw.startsWith("remote--") || Boolean(parseRemoteHarnessId(raw))) {
      return true;
    }
    const adapter = adapters?.getAdapter?.(raw);
    return Boolean(adapter?.getDescriptor?.()?.remote);
  }

  async function resolveCrossTargetWorkspace(sourceHarness, targetHarness, sourceSession, body) {
    const displayedCwd = String(sourceSession?.cwd || "").trim();
    const sourceCwd = String(sourceSession?.projectCwd ?? displayedCwd).trim();
    const requestedCwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    const remoteTarget = isRemoteHarness(targetHarness);
    const sourceNode = parseRemoteHarnessId(sourceHarness)?.nodeId?.toLowerCase();
    const targetNode = parseRemoteHarnessId(targetHarness)?.nodeId?.toLowerCase();
    const sameHost = remoteTarget ? sourceNode && sourceNode === targetNode : !isRemoteHarness(sourceHarness);
    const targetBase = parseRemoteHarnessId(targetHarness)?.remoteHarness || targetHarness;
    const inheritCwd = sameHost && targetBase !== "muse" &&
      (remoteTarget ? path.posix.isAbsolute(sourceCwd) || path.win32.isAbsolute(sourceCwd) : path.isAbsolute(sourceCwd));
    // Older clients send the source's display path as a target cwd.
    const explicitCwd = requestedCwd && requestedCwd !== displayedCwd && requestedCwd !== sourceCwd ? requestedCwd : "";
    let cwd = explicitCwd || (inheritCwd ? sourceCwd : undefined);
    const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
    if (projectId && targetBase === "codex") {
      const registeredWorkspaces = adapters.getAdapter?.(targetHarness)?.getDescriptor?.()?.workspaces || [];
      const projectCwd = registeredWorkspaces.find((entry) => entry.id === projectId)?.path ||
        (!remoteTarget && config.workspaces.includes(projectId) ? projectId : "");
      if (!projectCwd) throw makeHttpError("Unknown destination workspace ID", 400);
      if (!cwd || !requestedCwd) cwd = projectCwd;
      if (!remoteTarget) {
        const allowedProjectRoot = assertPathUnderRoots(projectCwd, config.allowedRoots);
        try {
          cwd = assertPathUnderRoots(cwd, [allowedProjectRoot]);
        } catch {
          throw makeHttpError("Handoff working directory does not belong to the destination workspace ID", 400);
        }
      }
    }
    if (cwd && !remoteTarget && !(targetBase === "copilot" && cwd === "__general__")) {
      cwd = assertPathUnderRoots(cwd, config.allowedRoots);
      if (!(await fs.promises.stat(cwd).catch(() => null))?.isDirectory()) {
        throw makeHttpError("Handoff working directory is unavailable. Select an existing destination workspace.", 400);
      }
    }
    return { cwd, ...(projectId && targetBase === "codex" ? { projectId } : {}) };
  }

  const interactionReplies = new Set();

  function clearRunInteractions(runId, reason = "run_ended", { harness = "", sessionId = "", turnId = "" } = {}) {
    if (!runId && !sessionId) return;
    const clearedByRun = runId ? interactions.clearForRun(runId, { reason }) : [];
    const clearedByTurn =
      harness && sessionId
        ? interactions.resolveBySession(harness, sessionId, { reason, runId, turnId })
        : [];
    const seen = new Set();
    for (const item of [...clearedByRun, ...clearedByTurn]) {
      if (!item || seen.has(item.requestId)) continue;
      seen.add(item.requestId);
      broadcastEvent({
        type: "interaction.resolved",
        requestId: item.requestId,
        harness: item.harness,
        sessionId: item.sessionId,
        runId: item.runId || runId,
        reason,
      });
    }
  }

  function handleAdapterInteractionEvent(evt) {
    if (!evt || typeof evt !== "object" || closed) return;
    const evtType = String(evt.type || "");
    if (
      evtType === "interaction.requested" ||
      evtType === "interaction.request" ||
      evtType === "interaction_request" ||
      evtType === "interaction.created"
    ) {
      const raw =
        evt.interaction && typeof evt.interaction === "object"
          ? {
              ...evt.interaction,
              harness: evt.interaction.harness || evt.harness || "",
              sessionId: evt.interaction.sessionId || evt.sessionId || "",
              runId: evt.interaction.runId || evt.runId || "",
              ...(typeof evt.onRespond === "function" && !evt.interaction.onRespond ? { onRespond: evt.onRespond } : {}),
            }
          : evt;
      let upserted;
      try {
        upserted = interactions.upsert(raw);
      } catch {
        return;
      }
      if (!upserted || (!upserted.created && !upserted.changed)) return;
      const item = upserted.item;
      if (item.runId) relays.markWaitingInput(item.runId, { interaction: item, sessionId: item.sessionId });
      broadcastEvent({
        type: "interaction.requested",
        interaction: item,
        harness: item.harness,
        sessionId: item.sessionId,
        runId: item.runId || "",
      });
      return;
    }

    if (evtType === "interaction.resolved") {
      const removed = interactions.resolve(evt.requestId, {
        reason: evt.reason || "resolved",
        harness: evt.harness || "",
        sessionId: evt.sessionId || "",
      });
      if (!removed) return;
      const resolvedRelay =
        (removed.runId ? relays.get(removed.runId) : null) ||
        (evt.runId ? relays.get(evt.runId) : null) ||
        relays.findRunningBySession(removed.harness, removed.sessionId);
      if (resolvedRelay && !interactions.hasForSession(removed.harness, removed.sessionId)) {
        const resumed = relays.markInteractionResolved?.(resolvedRelay.runId);
        if (resumed) {
          broadcastEvent({
            type: "relay.updated",
            harness: removed.harness,
            sessionId: removed.sessionId,
            status: resumed.status,
            runId: resumed.runId,
            link: resumed.link,
          });
        }
      }
      broadcastEvent({
        type: "interaction.resolved",
        requestId: removed.requestId,
        harness: removed.harness,
        sessionId: removed.sessionId,
        runId: removed.runId || evt.runId || "",
        reason: removed.resolvedReason || evt.reason || "resolved",
      });
    }
  }

  const unsubscribeInteractions = interactions.subscribe(handleAdapterInteractionEvent);

  async function respondToPendingInteraction(
    res,
    rawRequestId,
    req,
    { expectedHarness = "", expectedSessionId = "", nodeScope = false } = {}
  ) {
    const requestId = String(rawRequestId || "").trim();
    if (!requestId || requestId.length > 512 || /[\0\r\n]/.test(requestId)) {
      sendJson(res, 400, { ok: false, error: "Invalid interaction requestId" });
      return;
    }
    const existing = interactions.get(requestId);
    if (!existing) {
      sendJson(res, 404, { ok: false, error: "Interaction not found or already resolved" });
      return;
    }
    if (nodeScope && isRemoteHarness(existing.harness)) {
      sendJson(res, 403, { ok: false, error: "Remote proxy chaining is disabled" });
      return;
    }
    if (
      (expectedHarness && existing.harness && existing.harness !== expectedHarness) ||
      (expectedSessionId && existing.sessionId && existing.sessionId !== expectedSessionId)
    ) {
      sendJson(res, 404, { ok: false, error: "Interaction does not belong to this session" });
      return;
    }
    const body = (await readJsonBody(req)) || {};
    if (interactions.get(requestId) !== existing) {
      sendJson(res, 409, { ok: false, error: "Interaction was updated; please review the current card" });
      return;
    }
    if (interactionReplies.has(requestId)) {
      sendJson(res, 409, { ok: false, error: "Interaction response is already in progress" });
      return;
    }

    const hasSecretQuestion = Array.isArray(existing.questions) && existing.questions.some((q) => q?.isSecret);
    const redactResolvedInteraction = (item) => {
      if (!item || typeof item !== "object" || !hasSecretQuestion) return item;
      const copy = { ...item };
      delete copy.answers;
      delete copy.normalizedAnswers;
      return copy;
    };

    interactionReplies.add(requestId);
    try {
      if (existing.method === HUB_CHOICE_METHOD) {
        const { harness, sessionId } = existing;
        if (body.action !== "dismiss") {
          const prompt = buildHubChoiceFollowup(existing.questions, body);
          if (!prompt) throw makeHttpError("Choose a valid option for each question", 400);
          if ([...activeRuns.values()].some((run) => run.harness === harness && run.sessionId === sessionId && run.status === "running")) {
            throw makeHttpError("This conversation already has a newer turn", 409);
          }
          const admission = maintenanceGate.admit({ method: "POST", pathname: `/api/sessions/${harness}/send` });
          if (!admission.allowed) throw makeHttpError(admission.payload.error, admission.status);
          try {
            const originRun = activeRuns.get(requestId.slice("hub-choice:".length));
            await runAdapterTurn(harness, { sessionId, prompt, model: originRun?.model,
              reasoningEffort: originRun?.reasoningEffort }, {
              allowTextQuestions: true, fromHubChoice: true, skipMemoryMentions: true, memoryPrompt: "",
            });
          } finally {
            admission.release?.();
          }
        }
        handleAdapterInteractionEvent({ ...existing, type: "interaction.resolved", reason: "responded" });
        sendJson(res, 200, { ok: true, requestId, harness, sessionId, pendingInteractionsSeq: eventSeq });
        return;
      }
      if (interactions.hasResponder(requestId)) {
        let resolved;
        try {
          resolved = await interactions.respond(requestId, body);
        } catch (err) {
          if (err?.notFound) {
            broadcastEvent({
              type: "interaction.resolved",
              requestId: existing.requestId,
              harness: existing.harness,
              sessionId: existing.sessionId,
              runId: existing.runId,
              reason: "expired",
            });
          }
          sendJson(res, Number(err?.statusCode) || 409, {
            ok: false,
            error: err?.message || "Failed to respond to interaction",
          });
          return;
        }
        broadcastEvent({
          type: "interaction.resolved",
          requestId: resolved.requestId,
          harness: resolved.harness,
          sessionId: resolved.sessionId,
          runId: resolved.runId,
          decision: resolved.decision,
          reason: "responded",
        });
        sendJson(res, 200, {
          ok: true,
          interaction: redactResolvedInteraction(resolved),
          requestId: resolved.requestId,
          harness: resolved.harness,
          sessionId: resolved.sessionId,
          pendingInteractionsSeq: eventSeq,
        });
        return;
      }

      const adapter = adapters?.getAdapter?.(existing.harness);
      if (typeof adapter?.respondToInteraction === "function" || typeof adapters?.respondToInteraction === "function") {
        const result = typeof adapter?.respondToInteraction === "function"
          ? await adapter.respondToInteraction({
              sessionId: existing.sessionId,
              requestId: existing.requestId,
              interaction: existing,
              body,
            })
          : await adapters.respondToInteraction(existing.harness, {
              sessionId: existing.sessionId,
              requestId: existing.requestId,
              interaction: existing,
              body,
            });
        if (result?.ok !== true) {
          if (result?.notFound) {
            handleAdapterInteractionEvent({
              type: "interaction.resolved",
              requestId: existing.requestId,
              harness: existing.harness,
              sessionId: existing.sessionId,
              runId: existing.runId,
              reason: "expired",
            });
          }
          sendJson(res, result?.statusCode || (result?.notFound ? 410 : 409), {
            ok: false,
            error: result?.error || "Failed to respond to interaction",
          });
          return;
        }
        const removed = interactions.resolve(existing.requestId, {
          reason: "responded",
          harness: existing.harness,
          sessionId: existing.sessionId,
        });
        broadcastEvent({
          type: "interaction.resolved",
          requestId: existing.requestId,
          harness: existing.harness,
          sessionId: existing.sessionId,
          runId: existing.runId,
          decision: String(body.decision || body.action || "approve"),
          reason: "responded",
        });
        sendJson(res, 200, {
          ok: true,
          interaction: redactResolvedInteraction(removed || { ...existing, resolvedReason: "responded" }),
          requestId: existing.requestId,
          harness: existing.harness,
          sessionId: existing.sessionId,
          pendingInteractionsSeq: eventSeq,
          ...(result.response !== undefined && !hasSecretQuestion
            ? { response: result.response }
            : {}),
        });
        return;
      }

      const resolved = await interactions.respond(requestId, body);
      broadcastEvent({
        type: "interaction.resolved",
        requestId: resolved.requestId,
        harness: resolved.harness,
        sessionId: resolved.sessionId,
        runId: resolved.runId,
        decision: resolved.decision,
        reason: "responded",
      });
      sendJson(res, 200, {
        ok: true,
        interaction: redactResolvedInteraction(resolved),
        requestId: resolved.requestId,
        harness: resolved.harness,
        sessionId: resolved.sessionId,
        pendingInteractionsSeq: eventSeq,
      });
    } finally {
      interactionReplies.delete(requestId);
    }
  }

  function assertTurnImageSupport(harness, decodedImages, imagesDisabled) {
    if (!decodedImages.length) return;
    const adapter = adapters.getAdapter?.(harness);
    if (imagesDisabled || !acceptsInputImages(adapter)) {
      const label = adapter?.getDescriptor?.()?.label || harness;
      throw makeHttpError(
        label + ": image input is unavailable through this connection. Remove the images or switch harnesses. / 当前连接暂不支持图片，请移除图片或切换引擎。",
        415
      );
    }
  }

  async function runAdapterTurn(
    harness,
    body,
    { localOnly = false, fromAssistant = false, skipMemoryMentions = false, decodedImages = [], memoryPrompt, expectedWorkspaceCwd = "",
      allowTextQuestions = false, fromHubChoice = false, autoResumeCount = 0 } = {}
  ) {
    const cleanHarness = safeHarnessId(harness);
    const baseHarness = parseRemoteHarnessId(cleanHarness)?.remoteHarness || cleanHarness;
    const remoteTarget = isRemoteHarness(cleanHarness);
    if (closed) throw makeHttpError("Hub is shutting down", 503);
    if ((localOnly || config.localOnly) && remoteTarget) {
      throw makeHttpError("Remote harness forwarding is disabled on node endpoints", 403);
    }

    assertTurnImageSupport(cleanHarness, decodedImages, remoteTarget || localOnly);
    const rawPrompt = String(body.prompt || "").trim();
    if (!rawPrompt && !decodedImages.length) throw makeHttpError("Prompt is required", 400);

    // Assistant and forwarded node turns already have structured options, not composer commands.
    const parsedDirectives = fromAssistant || localOnly || fromHubChoice
      ? { prompt: rawPrompt }
      : parseInlineSlashDirectives(baseHarness, rawPrompt);
    let effectivePrompt = parsedDirectives.prompt;
    const dir = parsedDirectives.directives || {};
    const isCopilot = baseHarness === "copilot";
    const supportedCopilotMode = (mode) => ["read-only", "sandbox", "full", "allow-all"].includes(mode) ? mode : undefined;
    const effectiveModel = dir.model || body.model || undefined;
    const restrictDispatchModel = Boolean(fromAssistant || body.restrictDispatchModel);
    if (restrictDispatchModel && effectiveModel) {
      assertDispatchModelAllowed(effectiveModel);
    }
    const effectiveSandbox = !isCopilot && (dir.sandbox || body.sandbox);
    const effectiveClaudeMode = dir.claudeMode || body.claudeMode || undefined;
    const effectiveAgyPermission = dir.agyPermission || body.agyPermission || undefined;
    const agentMode = dir.copilotMode || body.copilotMode;
    const effectiveCopilotMode = isCopilot && ["fleet", "plan", "standard", "autopilot"].includes(agentMode)
      ? agentMode : undefined;
    const effectiveCollaborationMode =
      dir.collaborationMode || body.collaborationMode || undefined;
    const effectiveMode = isCopilot
      ? supportedCopilotMode(dir.sandbox) ||
        supportedCopilotMode(dir.copilotMode) ||
        supportedCopilotMode(dir.mode) ||
        supportedCopilotMode(body.sandbox) ||
        supportedCopilotMode(body.copilotMode) ||
        supportedCopilotMode(body.mode)
      : dir.sandbox ||
        dir.claudeMode ||
        dir.agyPermission ||
        dir.copilotMode ||
        dir.mode ||
        body.sandbox ||
        body.claudeMode ||
        body.agyPermission ||
        body.copilotMode ||
        body.mode ||
        undefined;
    const effectiveReasoningEffort =
      dir.reasoningEffort || dir.effort || body.reasoningEffort || body.effort || undefined;
    const effectiveThinking = dir.thinking || body.thinking || undefined;
    const effectiveAgentId = dir.agentId || body.agentId || undefined;
    const cleanSessionId = body.sessionId ? safeSessionId(String(body.sessionId)) : undefined;
    const providedTitle = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";

    let effectiveCwd = body.cwd && !(baseHarness === "muse" && body.cwd === "__none__")
      ? String(body.cwd).trim() : undefined;
    const usesNativeWorkspace = ["codex", "copilot", "claude"].includes(baseHarness);
    if (cleanSessionId && (expectedWorkspaceCwd || (!remoteTarget && usesNativeWorkspace)) && adapters.getSessionDetail) {
      const detail = await Promise.resolve().then(() => adapters.getSessionDetail(cleanHarness, cleanSessionId, { limit: 1 }))
        .catch(() => null);
      const session = detail?.session;
      if (session?.archived || session?.status === "archived") {
        throw makeHttpError("The native session is archived", 409);
      }
      const nativeCwd = session?.projectCwd ?? session?.cwd;
      if (expectedWorkspaceCwd && nativeCwd && !sameSessionWorkspace(nativeCwd, expectedWorkspaceCwd)) {
        throw makeHttpError("The planned workspace does not match the native session", 409);
      }
      if (!remoteTarget && usesNativeWorkspace && nativeCwd && path.isAbsolute(nativeCwd)) {
        if (effectiveCwd && effectiveCwd !== "__general__" &&
            !sameSessionWorkspace(nativeCwd, effectiveCwd) && !sameSessionWorkspace(session.cwd, effectiveCwd)) {
          throw makeHttpError("The requested workspace does not match the native session", 409);
        }
        effectiveCwd = nativeCwd;
      }
    }
    if (!remoteTarget) {
      if (effectiveCwd && !(isCopilot && effectiveCwd === "__general__")) {
        effectiveCwd = assertPathUnderRoots(effectiveCwd, config.allowedRoots);
      } else if (!effectiveCwd && !cleanSessionId && fromAssistant) {
        effectiveCwd = path.join(config.dataDir, "assistant-workspace");
        fs.mkdirSync(effectiveCwd, { recursive: true, mode: 0o700 });
      } else if (!effectiveCwd && !cleanSessionId && baseHarness !== "muse" && config.workspaces.length > 0) {
        effectiveCwd = config.workspaces[0];
      }
      if (usesNativeWorkspace && effectiveCwd && effectiveCwd !== "__general__" &&
          !(await fs.promises.stat(effectiveCwd).catch(() => null))?.isDirectory()) {
        throw makeHttpError("The working directory does not exist or is unavailable", 400);
      }
    }

    // Expand @kb:<id>, @memory:<DOC>, and @kb:cloud-policy inline references before session snippets
    if (!localOnly && !skipMemoryMentions && typeof memory.expandMentions === "function") {
      const memExpanded = await memory.expandMentions(effectivePrompt, { harness: baseHarness });
      effectivePrompt = memExpanded.prompt;
    }

    // Expand @session:<harness>:<id> inline references if present
    const expanded = fromHubChoice ? { prompt: effectivePrompt, cited: [] } : await expandSessionMentions(effectivePrompt, {
      fetchSessionDetail: async (refHarness, refId) =>
        adapters.getSessionDetail(safeHarnessId(refHarness), safeSessionId(refId), { limit: 30 }),
    });
    effectivePrompt = expanded.prompt;
    const recall = !localOnly && !remoteTarget
      ? await memory.recallForTurn?.(memoryPrompt ?? parsedDirectives.prompt, { harness: baseHarness, cwd: effectiveCwd })
      : null;
    const { context: recallContext, ...memoryRecall } = recall || {};
    if (recallContext) effectivePrompt += "\n\n" + recallContext;
    const textQuestions = allowTextQuestions && !remoteTarget && (baseHarness === "gemini" || baseHarness === "ollama" ||
      (baseHarness === "muse" && (body.museMode || body.mode || "chat") === "chat"));
    if (textQuestions) effectivePrompt += "\n\n" + HUB_CHOICE_INSTRUCTION;
    const earlierChoices = cleanSessionId ? interactions.list({ harness: cleanHarness, sessionId: cleanSessionId })
      .filter(({ method }) => method === HUB_CHOICE_METHOD) : [];
    if (closed) throw makeHttpError("Hub is shutting down", 503);

    const runId = "run_" + crypto.randomBytes(6).toString("hex");
    const upload = inputImageStore.stage(decodedImages);
    const runRecord = {
      runId,
      harness: cleanHarness,
      sessionId: cleanSessionId || "",
      turnId: "",
      status: "running",
      startedAtMs: Date.now(),
      reply: "",
      terminalEmitted: false,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
      ...(recall ? { memoryRecall } : {}),
    };
    activeRuns.set(runId, runRecord);
    if (!remoteTarget && baseHarness !== "codex" && baseHarness !== "antigravity") {
      if (cleanSessionId) startupRunIds.delete(inFlightRunJournal.findBySession(cleanHarness, cleanSessionId)?.runId || "");
      inFlightRunJournal.upsert({
        runId,
        harness: cleanHarness,
        sessionId: cleanSessionId || "",
        sessionKey: body.sessionKey ? String(body.sessionKey) : "",
        cwd: effectiveCwd || "",
        projectId: body.projectId ? String(body.projectId) : "",
        model: effectiveModel || "",
        mode: effectiveMode || "",
        sandbox: effectiveSandbox || "",
        claudeMode: effectiveClaudeMode || "",
        copilotMode: effectiveCopilotMode || "",
        agyMode: body.agyMode ? String(body.agyMode) : "",
        agyPermission: effectiveAgyPermission || "",
        collaborationMode: effectiveCollaborationMode || "",
        ...(typeof body.networkAccess === "boolean" ? { networkAccess: body.networkAccess } : {}),
        reasoningEffort: effectiveReasoningEffort || "",
        thinking: effectiveThinking || "",
        agentId: effectiveAgentId || "",
        allowTextQuestions: Boolean(allowTextQuestions),
        fromAssistant: Boolean(fromAssistant),
        userPrompt: rawPrompt,
        originalUserPrompt: String(body.originalUserPrompt || rawPrompt),
        autoResumeCount: Number(autoResumeCount || 0),
        isSubprocess: true,
        startedAtMs: runRecord.startedAtMs,
        bridgeRestartInterruptedAtMs: 0,
      });
    }
    if (activeRuns.size > 200) {
      for (const [k, rec] of activeRuns.entries()) {
        if (rec.status !== "running") {
          activeRuns.delete(k);
          if (activeRuns.size <= 150) break;
        }
      }
    }

    let resolveStarted;
    let rejectStarted;
    let startedSettled = false;
    const startedPromise = new Promise((resolve, reject) => {
      resolveStarted = (val) => {
        if (startedSettled) return;
        startedSettled = true;
        resolve(val);
      };
      rejectStarted = (err) => {
        if (startedSettled) return;
        startedSettled = true;
        reject(err);
      };
    });

    const recordInputImages = () => {
      if (!upload || !runRecord.sessionId) return;
      upload.commit({
        harness: cleanHarness,
        sessionId: runRecord.sessionId,
        turnId: runRecord.turnId,
        messageId: runRecord.nativeInputId || "user-" + runId,
        text: rawPrompt,
        nativeText: !rawPrompt && (cleanHarness === "copilot" || cleanHarness === "codex") ? COPILOT_IMAGE_ONLY_PROMPT : undefined,
        createdAtMs: runRecord.startedAtMs,
      });
    };
    const offerTextQuestion = () => {
      if (!textQuestions || !runRecord.sessionId) return;
      const question = parseHubChoiceQuestions(runRecord.reply);
      if (!question) return;
      handleAdapterInteractionEvent({ type: "interaction.requested", interaction: {
        requestId: "hub-choice:" + runId, harness: cleanHarness, sessionId: runRecord.sessionId,
        method: HUB_CHOICE_METHOD, kind: "user_input", title: "Choose options to continue",
        questions: question.questions, source: "hub",
      } });
    };
    const onEvent = (evt) => {
      if (!evt || typeof evt !== "object") return;
      const evtType = String(evt.type || "");
      const terminalStatus = TERMINAL_TURN_STATES.get(evtType);
      if (terminalStatus && runRecord.terminalEmitted) return;
      if (shuttingDownForBridgeRestart && terminalStatus && isSubprocessBackedRun(runRecord)) {
        return;
      }
      if (evt.sessionId && (!runRecord.sessionId || evtType === "turn.started")) {
        runRecord.sessionId = String(evt.sessionId);
      }
      if (evtType === "turn.started" && evt.session?.nativeTitle) {
        runRecord.nativeTitle = evt.session.nativeTitle;
      }
      if (evt.turnId && (!runRecord.turnId ||
          (evtType === "session.updated" && cleanHarness === "copilot" && evt.desktopNative === true))) {
        runRecord.turnId = String(evt.turnId);
      }
      if (evtType === "turn.started" || evtType === "session.updated") {
        const model = evt.session?.model ?? evt.model;
        const effort = evt.session?.reasoningEffort ?? evt.reasoningEffort ?? evt.session?.thinking ?? evt.thinking;
        if (typeof model === "string" && model) runRecord.model = model;
        if (typeof effort === "string") runRecord.reasoningEffort = effort;
      }
      if (typeof evt.reply === "string" && evt.reply) {
        runRecord.reply = evt.reply;
      } else if (evt.type === "message.delta" && evt.phase !== "commentary" && typeof evt.text === "string") {
        runRecord.reply = evt.text;
      } else if (evt.type === "message.completed" && evt.message?.role === "assistant" &&
                 evt.message.phase !== "commentary" && evt.message.text) {
        runRecord.reply = evt.message.text;
      }

      if (terminalStatus) {
        inFlightRunJournal.remove(runId);
        startupRunIds.delete(runId);
        runRecord.terminalEmitted = true;
        runRecord.status = terminalStatus;
        runRecord.completedAtMs = Date.now();
        if (terminalStatus === "error") runRecord.error = evt.error || "Turn execution failed";
        clearRunInteractions(runId, terminalStatus, {
          harness: cleanHarness,
          sessionId: evt.sessionId || runRecord.sessionId,
          turnId: evt.turnId || runRecord.turnId,
        });
      }
      if (evt.message?.role === "assistant" && evt.message.phase !== "commentary" && evt.message.id) {
        runRecord.assistantMessageId = String(evt.message.id);
      }
      if (evtType === "turn.started" || evt.message?.role === "assistant" || terminalStatus) {
        persistRunReceipt(runRecord, { immediate: evtType === "turn.started" || Boolean(terminalStatus) });
      }

      if (
        evtType === "interaction.requested" ||
        evtType === "interaction.request" ||
        evtType === "interaction_request" ||
        evtType === "interaction.created" ||
        evtType === "interaction.resolved"
      ) {
        handleAdapterInteractionEvent({
          ...evt,
          harness: cleanHarness,
          sessionId: evt.sessionId || runRecord.sessionId,
          runId: evt.runId || runId,
        });
        return;
      }

      broadcastEvent({
        ...evt,
        ...(terminalStatus === "completed" ? { reply: runRecord.reply } : {}),
        runId,
        harness: cleanHarness,
        sessionId: evt.sessionId || runRecord.sessionId,
      });
      if (terminalStatus === "completed") offerTextQuestion();

      if (evtType === "turn.started" && runRecord.sessionId) {
        const subprocessBacked = isSubprocessBackedRun(runRecord);
        runRecord.isSubprocess = subprocessBacked;
        if (subprocessBacked) {
          inFlightRunJournal.patch(runId, {
            sessionId: runRecord.sessionId,
            turnId: runRecord.turnId || "",
            ...(typeof evt.sessionKey === "string" ? { sessionKey: evt.sessionKey } : {}),
            ...(runRecord.model ? { model: runRecord.model } : {}),
            ...(runRecord.reasoningEffort !== undefined ? { reasoningEffort: runRecord.reasoningEffort } : {}),
            isSubprocess: true,
          });
        } else {
          inFlightRunJournal.remove(runId);
          startupRunIds.delete(runId);
        }
        if (typeof evt.nativeInputId === "string") runRecord.nativeInputId = evt.nativeInputId;
        recordInputImages();
        resolveStarted({
          runId,
          harness: cleanHarness,
          sessionId: runRecord.sessionId,
          turnId: runRecord.turnId || null,
          cwd: evt.session?.projectCwd || evt.session?.cwd || effectiveCwd,
          ...Object.fromEntries(["sessionKey", "projectName", "artifactUrl", "museUrl", "externalUrl", "museMode", "contextPreset"]
            .map((key) => [key, evt[key] ?? evt.session?.[key]]).filter(([, value]) => typeof value === "string")),
          ...(typeof evt.canSteer === "boolean" ? { canSteer: evt.canSteer } : {}),
          ...(runRecord.model ? { model: runRecord.model } : {}),
          ...(runRecord.reasoningEffort !== undefined ? { reasoningEffort: runRecord.reasoningEffort } : {}),
        });
      }
    };

    const turnPromise = Promise.resolve().then(() =>
      adapters.startTurn(cleanHarness, {
        runId,
        sessionId: cleanSessionId,
        cwd: effectiveCwd,
        prompt: effectivePrompt,
        ...(upload ? { inputImages: upload.inputImages } : {}),
        ...(providedTitle ? { title: providedTitle } : {}),
        model: effectiveModel,
        ...(restrictDispatchModel ? { restrictDispatchModel: true } : {}),
        mode: effectiveMode,
        ...(effectiveSandbox ? { sandbox: effectiveSandbox } : {}),
        ...(effectiveClaudeMode ? { claudeMode: effectiveClaudeMode } : {}),
        ...(effectiveAgyPermission ? { agyPermission: effectiveAgyPermission } : {}),
        ...(effectiveCopilotMode && effectiveMode !== "read-only" ? {
          copilotMode: effectiveCopilotMode, sandbox: effectiveMode || "sandbox",
        } : {}),
        ...(baseHarness === "openclaw" ? { sessionKey: body.sessionKey, deliverChannel: body.deliverChannel } : {}),
        ...(baseHarness === "antigravity" ? { agyMode: dir.agyMode || body.agyMode } : {}),
        ...(baseHarness === "muse" ? { museMode: body.museMode, contextPreset: body.contextPreset } : {}),
        ...(body.projectId ? { projectId: body.projectId } : {}),
        ...(cleanHarness === "codex" && typeof body.networkAccess === "boolean" ? { networkAccess: body.networkAccess } : {}),
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
        ...(effectiveCollaborationMode ? { collaborationMode: effectiveCollaborationMode } : {}),
        ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
        ...(body.relayDepth !== undefined ? { relayDepth: body.relayDepth } : {}),
        ...(body.relayChain !== undefined ? { relayChain: body.relayChain } : {}),
        onEvent,
      })
    );

    runRecord.turnPromise = turnPromise;
    turnPromise.then(
      (result) => {
        if (shuttingDownForBridgeRestart && isSubprocessBackedRun(runRecord)) {
          return;
        }
        inFlightRunJournal.remove(runId);
        startupRunIds.delete(runId);
        if (result?.detached) {
          upload?.discard();
          const error = makeHttpError("Hub stopped observing the native turn", 503);
          rejectStarted(error);
          return;
        }
        const finalSessionId = String(result?.sessionId || runRecord.sessionId || cleanSessionId || "");
        const finalTurnId = String(result?.turnId || runRecord.turnId || "");
        const finalReply = typeof result?.reply === "string" && result.reply.trim() ? result.reply : runRecord.reply;
        runRecord.sessionId = finalSessionId;
        runRecord.turnId = finalTurnId;
        if (finalSessionId) recordInputImages();
        else upload?.discard();
        runRecord.reply = finalReply;
        if (!runRecord.terminalEmitted) runRecord.status = "completed";
        runRecord.completedAtMs = Date.now();
        persistRunReceipt(runRecord);

        resolveStarted({
          runId,
          harness: cleanHarness,
          sessionId: finalSessionId,
          turnId: finalTurnId || null,
          cwd: result?.cwd || effectiveCwd,
          ...(runRecord.model ? { model: runRecord.model } : {}),
          ...(runRecord.reasoningEffort !== undefined ? { reasoningEffort: runRecord.reasoningEffort } : {}),
        });

        if (!runRecord.terminalEmitted) {
          runRecord.terminalEmitted = true;
          clearRunInteractions(runId, "completed");
          broadcastEvent({
            type: "turn.completed",
            runId,
            harness: cleanHarness,
            sessionId: finalSessionId,
            turnId: finalTurnId || null,
            reply: finalReply,
          });
          offerTextQuestion();
        }
      },
      (err) => {
        if (shuttingDownForBridgeRestart && isSubprocessBackedRun(runRecord)) {
          return;
        }
        inFlightRunJournal.remove(runId);
        startupRunIds.delete(runId);
        upload?.discard();
        if (err?.code === "COPILOT_DESKTOP_BUSY") {
          activeRuns.delete(runId);
          rejectStarted(err);
          return;
        }
        if (!runRecord.terminalEmitted) runRecord.status = "error";
        if (err?.requiresNativeReview) runRecord.requiresNativeReview = true;
        if (runRecord.status === "error") runRecord.error = err?.message || "Turn execution failed";
        runRecord.completedAtMs = Date.now();
        persistRunReceipt(runRecord);
        rejectStarted(err);
        if (!runRecord.terminalEmitted) {
          runRecord.terminalEmitted = true;
          clearRunInteractions(runId, "error");
          broadcastEvent({
            type: "turn.error",
            runId,
            harness: cleanHarness,
            sessionId: runRecord.sessionId,
            error: runRecord.error,
          });
        }
      }
    );

    const started = await startedPromise;
    for (const choice of earlierChoices) {
      handleAdapterInteractionEvent({ ...choice, type: "interaction.resolved", reason: "continued" });
    }
    const sessionTitle = runRecord.nativeTitle && !providedTitle
      ? runRecord.nativeTitle
      : seedSessionTitle(cleanHarness, started.sessionId, {
          prompt: rawPrompt, providedTitle, fromAssistant, existingSession: Boolean(cleanSessionId),
        });
    if (started.sessionId && !cleanSessionId && (!providedTitle || fromAssistant)) {
      turnPromise.then((result) => {
        if (runRecord.status === "completed" && (result?.reply || runRecord.reply)) {
          return refineSessionTitle(cleanHarness, started.sessionId, rawPrompt, result?.reply || runRecord.reply);
        }
      }).catch(() => {});
    }
    return { started: { ...started, ...(expanded.cited.length ? { citedSessions: expanded.cited } : {}), ...(sessionTitle ? { title: sessionTitle } : {}), ...(recall ? { memoryRecall } : {}) }, turnPromise, runRecord, ...(upload ? { images: upload.display } : {}) };
  }

  async function interruptActiveRunById(runId, reason) {
    const run = activeRuns.get(runId);
    if (!run) return { ok: false, error: "Active run not found" };
    if (run.terminalEmitted || run.status !== "running") {
      return { ok: false, error: "Run is no longer active" };
    }
    const preserveForBridgeRestart = reason === "bridge_restart";
    // Pass the run identity alone. An adapter's session fallback can select another
    // concurrent turn when this run has just exited.
    const result = await adapters.interruptTurn(run.harness, { runId, turnId: run.turnId, ...(reason ? { reason } : {}) });
    if (!preserveForBridgeRestart && result?.ok !== false) {
      inFlightRunJournal.remove(runId);
      startupRunIds.delete(runId);
      if (run.sessionId) inFlightRunJournal.removeBySession(run.harness, run.sessionId);
    }
    if (run.status !== "running") {
      return { ok: true, alreadyTerminal: true, status: run.status, sessionId: run.sessionId };
    }
    if (result?.ok !== false) {
      clearRunInteractions(runId, reason || "interrupted");
    }
    return result;
  }

  async function respondToInterrupt(res, runId, { nodeScope = false } = {}) {
    const run = activeRuns.get(runId);
    if (!run || (nodeScope && isRemoteHarness(run.harness))) {
      sendJson(res, 404, { ok: false, error: "Active run not found / 未找到运行回合" });
      return;
    }
    if (run.status === "interrupted") {
      sendJson(res, 200, { ok: true, alreadyInterrupted: true });
      return;
    }
    const result = await interruptActiveRunById(runId);
    if (result?.ok === false) {
      sendJson(res, 409, { ok: false, error: result.error || "The harness did not accept the stop request / 引擎未接受停止请求" });
      return;
    }
    sendJson(res, 200, { ok: true });
  }

  let localUsageRollupsCache = null;
  let localUsageRollupsPromise = null;
  let overviewCache = null;
  let overviewPromise = null;
  const OVERVIEW_TTL_MS = 8_000;

  function getCachedLocalUsageRollups({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && localUsageRollupsCache && now - localUsageRollupsCache.at < BOOTSTRAP_AUX_TTL_MS) {
      return Promise.resolve(localUsageRollupsCache.value);
    }
    if (!fresh && localUsageRollupsPromise) return localUsageRollupsPromise;
    const telemetryHomes = getTelemetryHomes();
    const run = readLocalSqliteUsageRollups(telemetryHomes)
      .then((value) => {
        localUsageRollupsCache = { at: Date.now(), value };
        return value;
      })
      .catch(() => null)
      .finally(() => {
        if (localUsageRollupsPromise === run) localUsageRollupsPromise = null;
      });
    if (!fresh) localUsageRollupsPromise = run;
    return run;
  }

  const { promise: startupReady, resolve: markStartupReady } = Promise.withResolvers();
  const unifiedAssistant = createUnifiedAssistantManager({
    stateFile: config.assistantFile,
    recoverableRunIds: new Set(recoveryRuns.keys()),
    bridgeRestartRunIds: new Set(startupInterruptedRuns.map((entry) => entry.runId)),
    startupReady,
    assistantConfig: config.assistant || {},
    getRuntimeContext: async ({ probe = true, fresh = false } = {}) => {
      const wantFresh = Boolean(fresh);
      const nonBlocking = probe === false && !wantFresh;
      const [capBundle, fast, aux, localUsageRollups] = await Promise.all([
        getAllCapabilities({ fresh: wantFresh }).catch(() => ({
          discSnap: { localHarnesses: [], lanPeers: [] },
          models: {},
          adaptersList: adapters.listAdapters(),
        })),
        getBootstrapFast({ fresh: wantFresh }).catch(() => ({ models: {}, rawSessions: [] })),
        nonBlocking
          ? Promise.resolve(bootstrapAuxCache ? bootstrapAuxCache.value : { resources: null })
          : getBootstrapAux({ fresh: wantFresh }).catch(() => ({ resources: null })),
        nonBlocking
          ? Promise.resolve(localUsageRollupsCache ? localUsageRollupsCache.value : null)
          : getCachedLocalUsageRollups({ fresh: wantFresh }),
      ]);
      if (nonBlocking) {
        if (!bootstrapAuxCache && !closed && !opts.adapters) {
          void getBootstrapAux({ fresh: false }).catch(() => {});
        }
        if (!localUsageRollupsCache && !closed && !opts.adapters) {
          void getCachedLocalUsageRollups({ fresh: false }).catch(() => {});
        }
      }
      const discSnap = capBundle.discSnap || { localHarnesses: [], lanPeers: [] };
      const adaptersList = capBundle.adaptersList || adapters.listAdapters();
      const models = fast.models || capBundle.models || {};
      const rawSessions = fast.rawSessions || [];
      const resources = aux?.resources ?? null;
      const usageSummary = buildUsageSummary({
        rawSessions,
        localHarnesses: discSnap.localHarnesses,
        lanPeers: discSnap.lanPeers,
        adapters: adaptersList,
      });
      return {
        adapters: adaptersList,
        models,
        subscriptions: await getSubscriptions(models, wantFresh, { nonBlocking }).catch(() => null),
        workspaces: config.workspaces,
        usageSummary,
        localUsageRollups,
        resources,
      };
    },
    listSessions: async (q) => decorateSessionList(await listSessionDirectory(q || { limit: 150 })),
    getSessionDetail: async (harness, id, q) => adapters.getSessionDetail(harness, id, q),
    isShuttingDown: () => shuttingDownForBridgeRestart,
    launchSessionTurn: async (harness, body, { memoryPrompt, expectedWorkspaceCwd } = {}) =>
      runAdapterTurn(harness, body, { fromAssistant: true, memoryPrompt, expectedWorkspaceCwd, decodedImages: decodeInputImages(body.images) }),
    prepareTurnImages: (images, { threadId, turnId, text, createdAtMs }) => {
      const upload = inputImageStore.stage(decodeInputImages(images));
      if (!upload) return [];
      try {
        upload.commit({
          harness: "assistant", sessionId: threadId, turnId, messageId: turnId,
          text, createdAtMs, requirePersistence: true,
        });
        return upload.display;
      } catch (error) {
        upload.discard();
        throw error;
      }
    },
    loadTurnImages: (refs, { threadId, turnId }) =>
      inputImageStore.loadTurnImages(refs, { harness: "assistant", sessionId: threadId, turnId }),
    removeTurnImages: (_refs, { threadId, turnId }) =>
      inputImageStore.removeSession("assistant", threadId, turnId),
    interruptRun: async (runId) => interruptActiveRunById(runId),
    getLiveSessionStatus: (harness, sessionId) => {
      if (!harness || !sessionId) return { status: "unknown", activeRunId: "", progressText: "" };
      const pending = interactions.list({ harness, sessionId });
      if (pending.length > 0) {
        return {
          status: "waiting_input",
          activeRunId: pending[0]?.runId || "",
          progressText: pending[0]?.title || pending[0]?.message || "",
        };
      }
      const activeRun = [...activeRuns.values()].findLast(
        (r) => r.status === "running" && r.harness === harness && r.sessionId === sessionId
      );
      if (activeRun) {
        return { status: "running", activeRunId: activeRun.runId, progressText: "" };
      }
      return { status: "unknown", activeRunId: "", progressText: "" };
    },
    broadcastEvent: (evt) => broadcastEvent(evt),
    ...(typeof opts.callMasterLlm === "function" ? { callMasterLlm: opts.callMasterLlm } : {}),
    ...(typeof opts.discoverMasterProviders === "function"
      ? { discoverProviders: opts.discoverMasterProviders }
      : {}),
  });


  async function reconcileRunReceipts() {
    if (closed || !recoveryRuns.size) return;
    // Distinguish prior receipts from runs launched by the current Hub process.
    const batch = [...recoveryRuns.values()].slice(0, 12);
    let receiptsChanged = false;
    await Promise.allSettled(batch.map(async (receipt) => {
      const { runId, harness, sessionId, turnId, assistantMessageId } = receipt;
      try {
        receipt.attempts += 1;
        const detail = await withDeadline(
          () => adapters.getSessionDetail(harness, sessionId, { limit: 32 }),
          1500
        ).catch(() => null);
        if (closed) return;
        const message = detail?.messages?.find(
          (item) => item.role === "assistant" && item.id === assistantMessageId
        );
        let status = receipt.status;
        let error = "";
        if (status === "running") {
          const isBridgeInterrupted = Boolean(receipt.bridgeRestartInterrupted || startupRunIds.has(runId));
          if (message?.status === "error") {
            status = "error";
            error = "The recovered worker response records an error.";
          } else if (turnId && detail?.activeTurnId === turnId) {
            // This is the same turn, not merely another turn on the same session.
            return;
          } else if (message?.status === "completed") {
            status = "completed";
          } else if (isBridgeInterrupted) {
            const settledByAssistant = unifiedAssistant.settleRecoveredRun(runId, {
              status: "error",
              errorCode: "BRIDGE_RESTART_INTERRUPTED",
              bridgeRestartInterrupted: true,
              bridgeRestartInterruptedAtMs: Number(receipt.bridgeRestartInterruptedAtMs || startupDetectedAtMs),
              sessionId,
              reply: "",
              error: "Hub restarted while subprocess turn was in flight.",
              recovered: true,
            });
            if (settledByAssistant) {
              inFlightRunJournal.consumeStartupEntry(runId);
              startupRunIds.delete(runId);
            }
            recoveryRuns.delete(runId);
            runReceipts.delete(runId);
            receiptsChanged = true;
            return;
          } else if (receipt.attempts < MAX_RECOVERY_ATTEMPTS) {
            return;
          } else {
            status = "error";
            error = "Hub restarted before the worker outcome could be verified. Check the worker session.";
          }
        }
        const reply = status === "completed" && message?.status === "completed"
          ? sanitizeMessageText(message.text || "", { role: "assistant" })
          : "";
        if (status === "error" && !error) error = "The worker recorded an error before the Hub restarted.";
        const result = { status, sessionId, reply, error, recovered: true };
        unifiedAssistant.settleRecoveredRun(runId, result);
        if (closed) return;
        broadcastEvent({
          type: "turn." + status,
          runId,
          harness,
          sessionId,
          turnId: turnId || null,
          ...(reply ? { reply } : {}),
          ...(error ? { error } : {}),
          recovered: true,
        });
        recoveryRuns.delete(runId);
        runReceipts.delete(runId);
        receiptsChanged = true;
      } finally {
        // Rotate unresolved items so one live turn cannot block later receipts.
        if (recoveryRuns.has(runId)) {
          recoveryRuns.delete(runId);
          recoveryRuns.set(runId, receipt);
        }
      }
    }));
    if (receiptsChanged) saveRunReceipts();
    if (!closed && recoveryRuns.size) {
      recoveryTimer = setTimeout(() => { void reconcileRunReceipts(); }, RECOVERY_CHECK_MS);
      recoveryTimer.unref?.();
    }
  }

  const STATIC_COMPRESSIBLE_EXTS = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".webmanifest"]);
  const staticAssetCache = new Map();
  const WEB_ASSET_VERSION = computeWebAssetVersion(config.webDir);

  function serveStaticAsset(req, res, pathname) {
    if (pathname.includes("\0") || pathname.includes("\\")) {
      sendJson(res, 403, { ok: false, error: "Forbidden path" });
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed request path" });
      return;
    }
    if (decoded.includes("\0") || decoded.includes("\\")) {
      sendJson(res, 403, { ok: false, error: "Forbidden path" });
      return;
    }

    const rawRel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const segments = rawRel.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((seg) => seg === "." || seg === ".." || seg.startsWith("."))
    ) {
      sendJson(res, 403, { ok: false, error: "Forbidden path" });
      return;
    }

    let resolved;
    try {
      resolved = assertPathUnderRoots(path.join(config.webDir, ...segments), [config.webDir]);
    } catch {
      sendJson(res, 403, { ok: false, error: "Forbidden path" });
      return;
    }

    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const normalizedRel = segments.join("/");
    const isManifest = normalizedRel === "manifest.json";
    const isServiceWorker = normalizedRel === "sw.js";
    const contentType = isManifest
      ? "application/manifest+json; charset=utf-8"
      : isServiceWorker
      ? "application/javascript; charset=utf-8"
      : MIME_TYPES[ext] || "application/octet-stream";
    const isHtml = ext === ".html";
    const isVendor = segments[0] === "vendor";
    const versionCodeUrls = isHtml || ((ext === ".js" || ext === ".mjs") && !isVendor);
    const cacheControl = isServiceWorker
      ? "no-store, no-cache, must-revalidate"
      : isManifest
      ? "no-cache"
      : isHtml
      ? "no-store"
      : isVendor
      ? "public, max-age=86400, stale-while-revalidate=604800"
      : "no-cache";
    const mtimeKey = Math.trunc(stat.mtimeMs);
    const etag = isServiceWorker || versionCodeUrls
      ? `W/"${stat.size.toString(16)}-${mtimeKey.toString(16)}-${WEB_ASSET_VERSION}"`
      : `W/"${stat.size.toString(16)}-${mtimeKey.toString(16)}"`;

    applySecurityHeaders(res, { isHtml });

    if (!isHtml && !isServiceWorker) {
      const inm = String(req.headers["if-none-match"] || "");
      if (inm && inm.split(",").some((part) => part.trim() === etag)) {
        res.writeHead(304, {
          ETag: etag,
          "Cache-Control": cacheControl,
          Vary: "Accept-Encoding",
        });
        res.end();
        return;
      }
    }

    let entry = staticAssetCache.get(resolved);
    if (!entry || entry.mtimeKey !== mtimeKey || entry.size !== stat.size || (isServiceWorker && entry.version !== WEB_ASSET_VERSION)) {
      const rawFile = fs.readFileSync(resolved);
      const raw = isServiceWorker
        ? Buffer.from(rawFile.toString("utf8").replaceAll(SW_VERSION_PLACEHOLDER, WEB_ASSET_VERSION), "utf8")
        : versionCodeUrls
          ? Buffer.from(versionWebCodeUrls(rawFile.toString("utf8"), WEB_ASSET_VERSION, { html: isHtml }), "utf8")
          : rawFile;
      const gzip =
        STATIC_COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024 ? zlib.gzipSync(raw, { level: 6 }) : null;
      entry = { mtimeKey, size: stat.size, version: isServiceWorker ? WEB_ASSET_VERSION : "", raw, gzip };
      if (staticAssetCache.size >= 96) {
        const oldestKey = staticAssetCache.keys().next().value;
        if (oldestKey) staticAssetCache.delete(oldestKey);
      }
      staticAssetCache.set(resolved, entry);
    }

    const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
    const useGzip = Boolean(acceptsGzip && entry.gzip && entry.gzip.length < entry.raw.length);
    const body = useGzip ? entry.gzip : entry.raw;
    const headers = {
      "Content-Type": contentType,
      "Content-Length": String(body.length),
      "Cache-Control": cacheControl,
      ...(isServiceWorker ? { "Service-Worker-Allowed": "/" } : {}),
      ...(isHtml || isServiceWorker ? {} : { ETag: etag }),
      ...(entry.gzip ? { Vary: "Accept-Encoding" } : {}),
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
    };
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
  }

  async function handleRequest(req, res) {
    let releaseAdmission;
    try {
      const method = String(req.method || "GET").toUpperCase();
      const hostHeader = req.headers.host || "127.0.0.1:" + actualPort;
      let url;
      try {
        url = new URL(req.url || "/", "http://" + hostHeader);
      } catch {
        sendJson(res, 400, { ok: false, error: "Malformed request URL" });
        return;
      }
      const pathname = url.pathname;
      if (config.localOnly && (!isLoopbackAddress(url.hostname) ||
          req.headers["x-forwarded-for"] || req.headers.forwarded)) {
        sendJson(res, 403, { ok: false, error: "This Hub is running in local-only mode" });
        return;
      }

      // 1. Public API routes
      if (method === "GET" && (pathname === "/healthz" || pathname === "/api/bridge-health")) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        sendJson(res, 200, {
          ok: true,
          mode: config.mode,
          version: config.version,
          demo: config.demo,
          lanMode: config.lan,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/discovery/beacon") {
        const beacon = discovery.getBeacon
          ? discovery.getBeacon()
          : (() => {
              const snap = discovery.getSnapshot();
              return {
                nodeId: snap.host.nodeId,
                name: snap.host.instanceName,
                mode: snap.host.mode,
                os: snap.host.platform,
                proto: 1,
                harnesses: (snap.localHarnesses || []).filter((h) => h.available).map((h) => h.id),
                apps: (snap.apps || []).filter((a) => a.installed || a.running).map((a) => a.id),
              };
            })();
        sendJson(res, 200, beacon);
        return;
      }

      if (method === "GET" && pathname === "/api/auth/status") {
        sendJson(res, 200, {
          ...auth.getStatus(req),
          ...(config.httpsOrigin ? { httpsOrigin: config.httpsOrigin } : {}),
          defaultLang: config.explicitLang || config.lang,
          explicitLang: config.explicitLang,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/auth/https-handoff") {
        const originCheck = auth.verifySameOrigin(req);
        if (!originCheck.ok) {
          sendJson(res, 403, { ok: false, error: originCheck.error });
          return;
        }
        const body = await readJsonBody(req);
        const result = auth.createHttpsHandoff(req, body);
        sendJson(res, result.status, {
          ...result,
          ...(result.ok && config.httpsOrigin ? { httpsOrigin: config.httpsOrigin } : {}),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/auth/https-redeem") {
        const originCheck = auth.verifySameOrigin(req);
        if (!originCheck.ok) {
          sendJson(res, 403, { ok: false, error: originCheck.error });
          return;
        }
        const body = await readJsonBody(req);
        const result = auth.redeemHttpsHandoff(req, res, body);
        if (result.retryAfterSec) {
          res.setHeader("Retry-After", String(result.retryAfterSec));
        }
        sendJson(res, result.status, {
          ...result,
          ...(result.ok && config.httpsOrigin ? { httpsOrigin: config.httpsOrigin } : {}),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/auth/login") {
        const originCheck = auth.verifySameOrigin(req);
        if (!originCheck.ok) {
          sendJson(res, 403, { ok: false, error: originCheck.error });
          return;
        }
        const body = await readJsonBody(req);
        const result = auth.login(req, res, body);
        if (result.retryAfterSec) {
          res.setHeader("Retry-After", String(result.retryAfterSec));
        }
        sendJson(res, result.status, result);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/logout") {
        const originCheck = auth.verifySameOrigin(req);
        if (!originCheck.ok) {
          sendJson(res, 403, { ok: false, error: originCheck.error });
          return;
        }
        sendJson(res, 200, auth.logout(req, res));
        return;
      }

      // 2. Static web UI assets (non-/api routes)
      if (!pathname.startsWith("/api/")) {
        if (method === "GET" || method === "HEAD") {
          serveStaticAsset(req, res, pathname);
          return;
        }
        sendJson(res, 405, { ok: false, error: "Method not allowed" });
        return;
      }

      // 3. Node-mode direct LAN endpoints (/api/node/*)
      if (pathname.startsWith("/api/node/")) {
        if (config.mode !== "node") {
          sendJson(res, 404, {
            ok: false,
            error: "Node endpoints are only enabled in --mode node",
          });
          return;
        }
        const nodeAllowed = discovery.verifyNodeAccess ? discovery.verifyNodeAccess(req) : true;
        if (!nodeAllowed) {
          sendJson(res, 401, {
            ok: false,
            error: "Unauthorized: valid HARNESS_HUB_NODE_TOKEN Bearer token required",
          });
          return;
        }

        if (method === "GET" && pathname === "/api/node/info") {
          const snap = discovery.getSnapshot();
          const includeModels = url.searchParams.get("models") === "1";
          let models;
          if (includeModels) {
            const localAdapters = (adapters.listAdapters?.() || []).filter((adapter) =>
              adapter.available && !adapter.remote && !isRemoteHarness(adapter.id));
            const catalogs = await Promise.all(localAdapters.map(async (adapter) => {
              const catalog = await withDeadline(() => adapters.listModels(adapter.id), 1500).catch(() => null);
              const rows = catalog?.[adapter.id];
              return [adapter.id, Array.isArray(rows)
                ? rows.slice(0, 150).map((model) => nodeModelMetadata(model, adapter)).filter(Boolean)
                : []];
            }));
            models = Object.fromEntries(catalogs);
          }
          sendJson(res, 200, {
            ok: true,
            nodeId: snap.host.nodeId,
            name: snap.host.instanceName,
            mode: config.mode,
            os: snap.host.platform,
            host: snap.host,
            localHarnesses: snap.localHarnesses,
            harnesses: (snap.localHarnesses || []).filter((h) => h.available).map((h) => h.id),
            apps: snap.apps,
            ...(includeModels ? { models } : {}),
          });
          return;
        }

        if (method === "GET" && pathname === "/api/node/sessions") {
          const harness = url.searchParams.get("harness") || "all";
          const search = url.searchParams.get("search") || "";
          const limit = Number(url.searchParams.get("limit")) || 80;
          const all = await listSessionDirectory({ harness, search, limit });
          const localOnly = all.filter((s) => !isRemoteHarness(s.harness));
          sendJson(res, 200, { sessions: decorateSessionList(localOnly) });
          return;
        }

        if (method === "GET" && pathname === "/api/node/events") {
          openSseStream(req, res, url, { nodeScope: true });
          return;
        }

        if (method === "GET" && pathname === "/api/node/interactions") {
          const harness = url.searchParams.get("harness") || "";
          const sessionId = url.searchParams.get("sessionId") || "";
          const items = interactions
            .list({ harness, sessionId })
            .filter((item) => !isRemoteHarness(item.harness));
          sendJson(res, 200, {
            ok: true,
            interactions: items,
            pendingInteractionsSeq: eventSeq,
          });
          return;
        }

        const nodeInterRespondMatch = pathname.match(/^\/api\/node\/interactions\/([^/]+)\/respond$/);
        if (method === "POST" && nodeInterRespondMatch) {
          const requestId = safeDecodeSegment(nodeInterRespondMatch[1]);
          await respondToPendingInteraction(res, requestId, req, { nodeScope: true });
          return;
        }

        const nodeSendMatch = pathname.match(/^\/api\/node\/sessions\/([^/]+)\/send$/);
        if (method === "POST" && nodeSendMatch) {
          const admission = maintenanceGate.admit({ method, pathname });
          if (!admission.allowed) {
            res.setHeader("Retry-After", String(admission.retryAfterSec));
            sendJson(res, admission.status, admission.payload);
            return;
          }
          releaseAdmission = admission.release;
          const harness = safeDecodeSegment(nodeSendMatch[1]);
          const body = await readJsonBody(req);
          const { started } = await runAdapterTurn(harness, body, {
            localOnly: true,
            decodedImages: decodeInputImages(body.images),
          });
          sendJson(res, 200, {
            ok: true,
            runId: started.runId,
            sessionId: started.sessionId,
            turnId: started.turnId,
            harness: started.harness,
            ...(started.model ? { model: started.model } : {}),
            ...(started.reasoningEffort ? { reasoningEffort: started.reasoningEffort } : {}),
          });
          return;
        }

        const nodeSessMatch = pathname.match(/^\/api\/node\/sessions\/([^/]+)\/([^/]+)$/);
        if (method === "GET" && nodeSessMatch) {
          const harness = safeHarnessId(safeDecodeSegment(nodeSessMatch[1]));
          if (isRemoteHarness(harness)) {
            sendJson(res, 403, { ok: false, error: "Remote proxy chaining is disabled" });
            return;
          }
          const sid = safeSessionId(safeDecodeSegment(nodeSessMatch[2]));
          const limit = transcriptMessageLimit(url.searchParams.get("limit"), Infinity);
          const detail = await adapters.getSessionDetail(harness, sid, { limit });
          const resolvedSid = detail.session?.id || sid;
          sendJson(res, 200, {
            ...detail,
            session: decorateSingleSession(detail.session, detail.messages),
            messages: sanitizeMessagesForResponse(detail.messages),
            pendingInteractions: interactions.list({ harness, sessionId: resolvedSid }),
            pendingInteractionsSeq: eventSeq,
          });
          return;
        }

        const nodeIntMatch = pathname.match(/^\/api\/node\/runs\/([^/]+)\/interrupt$/);
        if (method === "POST" && nodeIntMatch) {
          const runId = safeSessionId(safeDecodeSegment(nodeIntMatch[1]));
          await respondToInterrupt(res, runId, { nodeScope: true });
          return;
        }

        sendJson(res, 404, { ok: false, error: "Node endpoint not found" });
        return;
      }

      // 4. Hub API Authentication & Same-Origin CSRF Guard
      const isRelayCli = verifyRelayBearer(req, relayToken);
      if (!isRelayCli) {
        if (config.authRequired && !auth.getCookieSession(req)) {
          sendJson(res, 401, { ok: false, error: "Authentication required" });
          return;
        }
        const originCheck = auth.verifySameOrigin(req);
        if (!originCheck.ok) {
          sendJson(res, 403, { ok: false, error: originCheck.error });
          return;
        }
      }

      // 5. Authenticated Hub Routes
      if (method !== "GET" && method !== "HEAD" && (pathname.startsWith("/api/sessions") || pathname.startsWith("/api/discovery"))) {
        invalidateBootstrapFast();
      }

      if (method === "GET" && pathname === "/api/bootstrap") {
        const fresh = url.searchParams.get("fresh") === "1" || url.searchParams.get("fresh") === "true";
        const computeBootstrap = async () => {
          const [capBundle, fast, aux] = await Promise.all([
            getAllCapabilities({ fresh }),
            getBootstrapFast({ fresh }),
            getBootstrapAux({ fresh }),
          ]);
          const { discSnap, adaptersList } = capBundle;
          const { models, rawSessions } = fast;
          const { memorySummary, resources, cron, harnessConfigs, skillsSummary } = aux;
          const openClawAgents = !config.demo && adaptersList.some((adapter) => adapter.id === "openclaw" && adapter.available)
            ? aux.openClawAgents || []
            : [];
          const usageSummary = buildUsageSummary({
            rawSessions,
            localHarnesses: discSnap.localHarnesses,
            lanPeers: discSnap.lanPeers,
            adapters: adaptersList,
          });
          const subscriptions = await getSubscriptions(models, false, { nonBlocking: true });
          return {
            subscriptions,
            overview: consoleOverview({ adapters: adaptersList, models, resources, cron, subscriptions, activeRuns: activeConsoleRuns() }),
            host: {
              ...(discSnap.host || {}),
              lang: config.lang,
            },
            ok: true,
            ...consoleCatalog({ adapters: adaptersList, models, workspaces: config.workspaces, openclawAgents: openClawAgents }),
            skillsSummary,
            activeRuns: activeConsoleRuns(),
            groupColors: GROUP_COLORS,
            defaultLang: config.explicitLang || config.lang,
            explicitLang: config.explicitLang,
            discovery: { ...discSnap, museSyncEnabled },
            adapters: adaptersList,
            models,
            modelScores: summarizeModelScores(models, config.assistant?.modelScoring),
            modelHealth: unifiedAssistant.getModelHealthSnapshot(),
            openClawAgents: openClawAgents.filter((agent) => agent.interactive).map(({ id, name, model, thinkingDefault }) => ({
              id, name, model, thinkingDefault,
            })),
            sessions: decorateSessionList(rawSessions),
            groups: sessionMeta.listGroups(),
            quickCommands: quickCommands.list(),
            pendingInteractions: interactions.list(),
            pendingInteractionsSeq: eventSeq,
            memorySummary,
            usageSummary,
            resources,
            cron,
            harnessConfigs,
            workspaces: config.workspaces,
            config: {
              version: config.version,
              mode: config.mode,
              demo: config.demo,
              lanMode: config.lan,
              authRequired: config.authRequired,
              instanceName: config.instanceName,
              lang: config.lang,
              explicitLang: config.explicitLang,
            },
          };
        };
        let payload;
        if (!fresh) {
          if (!bootstrapPayloadPromise) {
            const pending = computeBootstrap().finally(() => {
              if (bootstrapPayloadPromise === pending) {
                bootstrapPayloadPromise = null;
              }
            });
            bootstrapPayloadPromise = pending;
          }
          payload = await bootstrapPayloadPromise;
        } else {
          payload = await computeBootstrap();
        }
        sendJson(res, 200, payload);
        return;
      }

      if (method === "GET" && pathname === "/api/subscriptions") {
        const snapshot = await getSubscriptions(await adapters.listModels(), url.searchParams.get("fresh") === "1");
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }

      // Runtime Telemetry & Diagnostics routes
      if (method === "GET" && pathname === "/api/overview") {
        const fresh = url.searchParams.get("fresh") === "1" || url.searchParams.get("fresh") === "true";
        if (!fresh && overviewCache && Date.now() - overviewCache.at < OVERVIEW_TTL_MS) {
          sendJson(res, 200, {
            ...overviewCache.value,
            health: getHubHealthMetrics({
              startedAtMs,
              sseClients: sseClients.size,
              activeRuns: countActiveRuns(),
            }),
          });
          return;
        }
        const computeOverview = async () => {
          const telemetryHomes = getTelemetryHomes();
          const [discSnap, resources, cron, localUsageRollups, harnessConfigs, models] = await Promise.all([
            discovery.discoverAll({ fresh }),
            collectHostResources().catch(() => null),
            readOpenClawCronJobs(telemetryHomes).catch(() => null),
            getCachedLocalUsageRollups({ fresh }),
            readHarnessConfigSummaries(telemetryHomes).catch(() => null),
            adapters.listModels?.() || {},
          ]);
          const subscriptions = await getSubscriptions(models, fresh, { nonBlocking: !fresh });
          const baseValue = {
            ok: true,
            ...consoleOverview({
              adapters: adapters.listAdapters?.() || [],
              models,
              resources,
              cron,
              subscriptions,
              activeRuns: activeConsoleRuns(),
            }),
            host: {
              ...(discSnap.host || {}),
              lang: config.lang,
            },
            resources,
            cron,
            localUsageRollups,
            harnessConfigs,
          };
          overviewCache = { at: Date.now(), value: baseValue };
          return baseValue;
        };
        let basePayload;
        if (!fresh) {
          if (!overviewPromise) {
            overviewPromise = computeOverview().finally(() => {
              overviewPromise = null;
            });
          }
          basePayload = await overviewPromise;
        } else {
          basePayload = await computeOverview();
        }
        sendJson(res, 200, {
          ...basePayload,
          health: getHubHealthMetrics({
            startedAtMs,
            sseClients: sseClients.size,
            activeRuns: countActiveRuns(),
          }),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/health-metrics") {
        const maint = maintenanceGate.status();
        sendJson(res, 200, {
          ok: true,
          ...getHubHealthMetrics({
            startedAtMs,
            sseClients: sseClients.size,
            activeRuns: countActiveRuns(),
          }),
          draining: maint.draining,
          pendingAdmissions: maint.pendingAdmissions,
          bootDigest: maint.bootDigest,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/maintenance") {
        sendJson(res, 200, maintenanceGate.status({ includeDiskDigest: true }));
        return;
      }

      if (method === "POST" && pathname === "/api/maintenance") {
        if (!isDirectLoopbackRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            code: "MAINTENANCE_LOOPBACK_ONLY",
            error: "Maintenance drain state can only be modified from a direct loopback connection",
          });
          return;
        }
        const body = await readJsonBody(req);
        const updated = maintenanceGate.configure(body || {});
        sendJson(res, updated.ok ? 200 : updated.status || 400, updated);
        return;
      }

      if (method === "POST" && !/^\/api\/sessions\/[^/]+\/send$/.test(pathname)) {
        const admission = maintenanceGate.admit({ method, pathname });
        if (!admission.allowed) {
          res.setHeader("Retry-After", String(admission.retryAfterSec));
          sendJson(res, admission.status, admission.payload);
          return;
        }
        releaseAdmission = admission.release;
      }

      const inputImageMatch = pathname.match(INPUT_IMAGE_ROUTE);
      if ((method === "GET" || method === "HEAD") && inputImageMatch) {
        const image = inputImageStore.read(inputImageMatch[1], inputImageMatch[2]);
        if (!image) {
          sendJson(res, 404, { ok: false, error: "Uploaded image not found" });
          return;
        }
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        mediaStore.sendMediaResponse(req, res, { ...image, cacheControl: "private, no-store" });
        return;
      }

      // Safe local media routes (strictly authenticated and confined to allowedRoots)
      const mediaBlobMatch = pathname.match(/^\/api\/media\/blob\/([^/]+)$/);
      if ((method === "GET" || method === "HEAD") && mediaBlobMatch) {
        const filename = safeDecodeSegment(mediaBlobMatch[1]);
        const blob = mediaStore.readBlob(filename);
        if (!blob) {
          sendJson(res, 404, { ok: false, error: "Media blob not found" });
          return;
        }
        mediaStore.sendMediaResponse(req, res, blob);
        return;
      }

      if (method === "GET" && pathname === "/api/voice/status") {
        const rt = await probeVoiceRuntime();
        sendJson(res, 200, {
          ok: true,
          available: rt.available,
          backend: rt.backend,
          model: rt.modelName,
          device: rt.device || undefined,
          remoteHealthy: rt.remoteServerUrls?.length ? Boolean(rt.remoteHealthy) : undefined,
          fallbackAvailable: Boolean(rt.fallbackAvailable),
          fallbackActive: rt.fallbackActive ? true : undefined,
          vad: Boolean(rt.vadModelPath),
          vadModel: rt.vadModelName || undefined,
          reason: rt.reason || undefined,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/voice/transcribe") {
        try {
          const body = await readJsonBody(req, MAX_VOICE_REQUEST_BYTES, 60_000);
          const acceptLang = String(req.headers["accept-language"] || "").split(",")[0].trim();
          const result = await transcribeVoiceAudio({
            audioBase64: body.audioBase64 || body.audio || "",
            mimeType: body.mimeType || "audio/mp4",
            locale: body.locale || "auto",
            preferredLang: body.preferredLang || acceptLang || "",
            prompt: body.prompt || "",
          });
          sendJson(res, 200, result);
        } catch (err) {
          const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
          sendJson(res, status, {
            ok: false,
            error: err?.message || "语音转写失败",
          });
        }
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/api/media/artifact") {
        const result = await serveArtifactFile(req, res, url, {
          roots: artifactFileRoots, excludedRoots: [userImagesRoot],
        });
        if (result) sendJson(res, result.status, { ok: false, error: result.error });
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/api/media/file") {
        const reqPath = url.searchParams.get("path") || "";
        const reqCwd = url.searchParams.get("cwd") || "";
        const mediaInfo = mediaStore.readAllowedMediaFile(reqPath, { cwd: reqCwd });
        if (!mediaInfo || !mediaInfo.ok) {
          sendJson(res, mediaInfo?.status || 403, {
            ok: false,
            error: mediaInfo?.error || "Forbidden media path",
          });
          return;
        }
        if (isUnderUserImagesRoot(mediaInfo.filePath)) {
          sendJson(res, 403, {
            ok: false,
            error: "Uploaded images must be accessed through /api/media/input",
          });
          return;
        }
        mediaStore.sendMediaResponse(req, res, mediaInfo);
        return;
      }

      // Discovery routes
      if (method === "GET" && pathname === "/api/discovery") {
        const fresh = url.searchParams.get("fresh") === "1" || url.searchParams.get("fresh") === "true";
        const snapshot = await discovery.discoverAll({ fresh });
        sendJson(res, 200, { ...snapshot, museSyncEnabled });
        return;
      }

      if (method === "POST" && pathname === "/api/discovery/refresh") {
        const snapshot = await discovery.discoverAll({ fresh: true });
        broadcastEvent({ type: "discovery.updated" });
        sendJson(res, 200, { ok: true, ...snapshot, museSyncEnabled });
        return;
      }

      if (method === "POST" && pathname === "/api/discovery/apps/muse/sync") {
        if (!museSyncEnabled) throw makeHttpError("Muse synchronization is disabled", 404);
        const localOrigin = URL.parse("http://" + (req.headers.host || ""))?.hostname;
        if (isRelayCli || (!config.authRequired &&
            (!isLoopbackAddress(config.host) || !isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackAddress(localOrigin)))) {
          throw makeHttpError("Muse synchronization requires a local or authenticated Hub connection", 403);
        }
        if (!auth.verifySameOrigin(req).ok || !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
          throw makeHttpError("Muse synchronization requires a same-origin JSON request", 403);
        }
        const body = await readJsonBody(req);
        sendJson(res, 200, await museSync.syncSession({ prompt: body?.prompt, pageId: body?.pageId }));
        return;
      }

      if (method === "GET" && pathname === "/api/discovery/qr") {
        const lanUrls = config.getLanUrls(actualPort);
        const allowedUrls = Array.from(new Set([...lanUrls, localUrl]));
        const requestedUrl = url.searchParams.get("url") || "";
        const targetUrl = requestedUrl && allowedUrls.includes(requestedUrl)
          ? requestedUrl
          : lanUrls[0] || localUrl;
        const qr = generateQr(targetUrl);
        sendJson(res, 200, {
          url: targetUrl,
          urls: allowedUrls,
          svg: qr.svg,
          ascii: qr.ascii,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/discovery/nodes/manual") {
        const body = await readJsonBody(req);
        const result = await discovery.addManualNode({
          url: body.url,
          name: body.name,
          token: body.token,
        });
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        broadcastEvent({ type: "discovery.updated", discovery: discovery.getSnapshot() });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/discovery/nodes/connect") {
        const body = await readJsonBody(req);
        const result = await discovery.connectLanNode({
          host: body.host,
          port: body.port,
          scheme: body.scheme,
          name: body.name,
          token: body.token,
        });
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        broadcastEvent({ type: "discovery.updated", discovery: discovery.getSnapshot() });
        sendJson(res, 200, result);
        return;
      }

      const delNodeMatch = pathname.match(/^\/api\/discovery\/nodes\/([^/]+)$/);
      if (method === "DELETE" && delNodeMatch) {
        const nodeId = safeSessionId(safeDecodeSegment(delNodeMatch[1]));
        const result = await discovery.removeLanNode(nodeId);
        broadcastEvent({ type: "discovery.updated", discovery: discovery.getSnapshot() });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/discovery/apps") {
        sendJson(res, 200, { apps: discovery.getSnapshot().apps || [] });
        return;
      }

      if (method === "POST" && pathname === "/api/discovery/apps") {
        const body = await readJsonBody(req);
        const saved = await discovery.saveCustomApp(body);
        broadcastEvent({ type: "discovery.updated", discovery: discovery.getSnapshot() });
        sendJson(res, 200, { ok: true, app: saved, apps: discovery.getSnapshot().apps || [] });
        return;
      }

      const appHandoffMatch = pathname.match(/^\/api\/discovery\/apps\/([^/]+)\/handoff$/);
      if (method === "POST" && appHandoffMatch) {
        const appId = safeSessionId(safeDecodeSegment(appHandoffMatch[1]));
        const body = await readJsonBody(req);
        const handoff = discovery.buildAppHandoff
          ? discovery.buildAppHandoff(appId, body)
          : { ok: false, error: "App handoff unavailable" };
        sendJson(res, handoff?.ok === false ? 404 : 200, handoff);
        return;
      }

      const delAppMatch = pathname.match(/^\/api\/discovery\/apps\/([^/]+)$/);
      if (method === "DELETE" && delAppMatch) {
        const appId = safeSessionId(safeDecodeSegment(delAppMatch[1]));
        const result = await discovery.deleteCustomApp(appId);
        broadcastEvent({ type: "discovery.updated", discovery: discovery.getSnapshot() });
        sendJson(res, 200, result);
        return;
      }

      // Sessions routes
      if (method === "GET" && pathname === "/api/sessions") {
        const harness = url.searchParams.get("harness") || "all";
        const search = url.searchParams.get("search") || "";
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 120));
        const cwd = url.searchParams.get("cwd") || "";
        const fresh = url.searchParams.get("fresh") === "1";
        const raw = await listSessionDirectory({ harness, search, cwd, fresh, limit: cwd ? 500 : limit });
        const matched = cwd ? raw.filter((session) => matchesSessionWorkspace(session, cwd)).slice(0, limit) : raw;
        sendJson(res, 200, { ok: true, sessions: decorateSessionList(matched) });
        return;
      }

      const sendMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/send$/);
      const steerMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/steer$/);
      if (method === "POST" && (sendMatch || steerMatch)) {
        const harness = safeHarnessId(safeDecodeSegment((sendMatch || steerMatch)[1]));
        const result = await withImageTurnBody(req, async (body, decodedImages) => {
          const resolveCopilotSteering = harness === "copilot" && body.steer === true && body.expectedTurnId === undefined;
          const implicitAntigravitySteering = harness === "antigravity" && (steerMatch || body.steer === true) && body.expectedTurnId === undefined;
          if (!steerMatch && body.expectedTurnId === undefined && !resolveCopilotSteering && !implicitAntigravitySteering) {
            const admission = maintenanceGate.admit({ method, pathname });
            if (!admission.allowed) {
              throw Object.assign(makeHttpError(admission.payload.error, admission.status), {
                code: admission.payload.code,
                retryAfterSec: admission.retryAfterSec,
              });
            }
            releaseAdmission = admission.release;
            const { started, images } = await runAdapterTurn(harness, body, { decodedImages, allowTextQuestions: !isRelayCli });
            return { ok: true, ...started, ...(images ? { images } : {}) };
          }
          if (harness === "copilot" || harness === "claude" || harness === "antigravity") {
            const isJson = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() === "application/json";
            if (!isJson || isRelayCli || !auth.verifySameOrigin(req).ok) {
              throw makeHttpError("Desktop steering requires a same-origin JSON request", 403);
            }
          }
          const requestedSessionId = steerMatch ? safeDecodeSegment(steerMatch[2]) : String(body.sessionId || "");
          let turnId = body.expectedTurnId;
          if (resolveCopilotSteering) {
            const detail = requestedSessionId
              ? await adapters.getSessionDetail(harness, safeSessionId(requestedSessionId), { limit: 1 }).catch((error) => {
                if (error?.statusCode === 404) return null;
                throw error;
              })
              : null;
            turnId = detail?.activeTurnId;
            if (!turnId) {
              throw Object.assign(makeHttpError("No active Copilot turn to steer. Refresh the session and try again.", 409), {
                code: "COPILOT_ACTIVE_TURN_UNAVAILABLE",
              });
            }
          }
          const expectedTurnId = implicitAntigravitySteering ? undefined : safeSessionId(String(turnId || ""));
          const prompt = String(body.prompt || "").trim();
          assertTurnImageSupport(harness, decodedImages, isRemoteHarness(harness));
          const sessionId = safeSessionId(requestedSessionId);
          if (!prompt && !decodedImages.length) throw makeHttpError("Prompt is required", 400);
          if (!adapters.steerTurn) throw makeHttpError("This harness cannot steer an active turn", 409);
          if (harness === "copilot" && decodedImages.length) {
            throw Object.assign(makeHttpError("Copilot Desktop steering accepts text only", 415), { code: "COPILOT_DESKTOP_STEER_TEXT_ONLY" });
          }
          const upload = inputImageStore.stage(decodedImages);
          try {
            const recall = !isRemoteHarness(harness) ? await memory.recallForTurn?.(prompt, { harness }) : null;
            const { context, ...memoryRecall } = recall || {};
            const steered = await adapters.steerTurn(harness, {
              sessionId, expectedTurnId, prompt: context ? prompt + "\n\n" + context : prompt,
              ...(upload ? { inputImages: upload.inputImages } : {}),
            });
            upload?.commit({
              harness,
              sessionId: steered.sessionId || sessionId,
              turnId: steered.turnId || expectedTurnId,
              messageId: "steer-" + crypto.randomUUID(),
              requireExactMessageMatch: true,
              text: prompt,
              createdAtMs: Date.now(),
            });
            return { ok: true, ...(sendMatch ? { harness } : {}), ...steered, ...(upload ? { images: upload.display } : {}), ...(recall ? { memoryRecall } : {}) };
          } catch (error) {
            upload?.discard();
            throw error;
          }
        });
        sendJson(res, 200, result);
        return;
      }

      const sessIntMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/interrupt$/);
      if (method === "POST" && sessIntMatch) {
        const harness = safeHarnessId(safeDecodeSegment(sessIntMatch[1]));
        const sid = safeSessionId(safeDecodeSegment(sessIntMatch[2]));
        for (const [runId, run] of activeRuns.entries()) {
          if (run.harness === harness && run.sessionId === sid && run.status === "running") {
            await respondToInterrupt(res, runId);
            return;
          }
        }
        const result = await adapters.interruptTurn(harness, { sessionId: sid });
        if (result?.ok === false) {
          sendJson(res, 409, {
            ok: false,
            error: result.error || "The harness did not accept the stop request / 引擎未接受停止请求",
          });
          return;
        }
        inFlightRunJournal.removeBySession(harness, sid);
        sendJson(res, 200, { ok: true, sessionId: sid });
        return;
      }

      const sessMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)$/);
      if (sessMatch) {
        const harness = safeHarnessId(safeDecodeSegment(sessMatch[1]));
        const sid = safeSessionId(safeDecodeSegment(sessMatch[2]));

        if (method === "GET") {
          const limit = transcriptMessageLimit(url.searchParams.get("limit"), Infinity);
          sendJson(res, 200, await readSession(harness, sid, limit));
          return;
        }

        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const title = typeof body.title === "string" ? body.title.trim().slice(0, 80) : body.title;
          const result = await withSessionTitleUpdate(harness, sid, async () => {
            let native;
            if (typeof title === "string" && title) native = await adapters.renameSession?.(harness, sid, title);
            const meta = sessionMeta.setSessionOrg(harness, sid, {
              title: native?.ok ? "" : title,
              ...(native?.ok ? { titleSource: "native" } : {}),
              pinned: body.pinned,
              groupId: body.groupId,
            });
            const updatedMeta = native?.ok ? { ...meta, title: native.title || title } : meta;
            publishSessionTitle(harness, sid, updatedMeta);
            return { ok: true, ...updatedMeta, meta: updatedMeta, ...(native?.desktopSync ? { desktopSync: native.desktopSync } : {}), ...(native ? { nativeSynced: native.ok === true } : {}) };
          });
          sendJson(res, 200, result);
          return;
        }

        if (method === "DELETE") {
          for (const run of activeRuns.values()) {
            if (run.harness === harness && run.sessionId === sid && run.status === "running") {
              throw Object.assign(
                makeHttpError("Stop the active run before deleting this session / 该会话仍有运行中的任务，请先停止后再删除。", 409),
                { code: "ACTIVE_RUN_PRESENT" }
              );
            }
          }
          await withSessionTitleUpdate(harness, sid, async () => {
            const result = await adapters.deleteSession(harness, sid);
            if (result?.ok === false) {
              throw makeHttpError(result.error || "The harness did not remove this session / 引擎未删除该会话", 409);
            }
            inputImageStore.removeSession(harness, sid);
            sessionMeta.removeSessionOrg(harness, sid);
          });
          const removedInteractions = interactions.resolveBySession(harness, sid, { reason: "session_deleted" });
          for (const rem of removedInteractions) {
            broadcastEvent({
              type: "interaction.resolved",
              requestId: rem.requestId,
              harness,
              sessionId: sid,
              reason: "session_deleted",
            });
          }
          broadcastEvent({ type: "session.deleted", harness, sessionId: sid });
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      const runIntMatch = pathname.match(/^\/api\/runs\/([^/]+)\/interrupt$/);
      if (method === "POST" && runIntMatch) {
        const runId = safeSessionId(safeDecodeSegment(runIntMatch[1]));
        await respondToInterrupt(res, runId);
        return;
      }

      // SSE & Focus routes
      if (method === "GET" && pathname === "/api/events") {
        openSseStream(req, res, url, { nodeScope: false });
        return;
      }

      if (method === "POST" && pathname === "/api/events/focus") {
        const body = await readJsonBody(req);
        const clientId = String(body.clientId || "").trim();
        const client = clientId ? sseClients.get(clientId) : null;
        const revision = body.revision;
        if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
          sendJson(res, 400, { ok: false, error: "Invalid focus revision" });
          return;
        }
        const currentFocus = client?.focus;
        if (!client || client.nodeScope ||
            (client.focusRevision !== undefined && !(revision > client.focusRevision))) {
          const focusKey = currentFocus?.harness && currentFocus.sessionId
            ? `${currentFocus.harness}:${currentFocus.sessionId}` : "";
          sendJson(res, 200, { ok: true, updated: false, focusKey });
          return;
        }

        const harness = body.harness ? safeHarnessId(String(body.harness)) : "";
        const sessionId = body.sessionId ? safeSessionId(String(body.sessionId)) : "";
        client.focusRevision = revision;
        if (harness !== currentFocus?.harness || sessionId !== currentFocus?.sessionId) {
          client.stopWatching?.();
          client.focus = { harness, sessionId, updatedAtMs: Date.now() };
          const focus = client.focus;
          client.stopWatching = harness && sessionId
            ? adapters.watchSession?.(harness, sessionId, () => {
              if (sseClients.get(clientId)?.focus !== focus) return;
              if (client.consoleFormat) return refreshFocusedTranscript(clientId, focus);
              const payload = JSON.stringify({ type: "session.native.updated", harness, sessionId });
              writeSseFrame(clientId, "event: message\ndata: " + payload + "\n\n");
            })
            : null;
        }
        const focusKey = harness && sessionId ? `${harness}:${sessionId}` : "";
        sendJson(res, 200, { ok: true, updated: true, focusKey });
        return;
      }

      // Interactions routes
      if (method === "GET" && pathname === "/api/interactions") {
        const harness = url.searchParams.get("harness") || "";
        const sessionId = url.searchParams.get("sessionId") || "";
        if (sseClients.size === 0 && (!harness || isRemoteHarness(harness))) {
          await adapters?.pollRemoteInteractions?.(harness);
        }
        sendJson(res, 200, {
          ok: true,
          interactions: interactions.list({ harness, sessionId }),
          pendingInteractionsSeq: eventSeq,
        });
        return;
      }

      const interRespondMatch = pathname.match(/^\/api\/interactions\/([^/]+)\/respond$/);
      if (method === "POST" && interRespondMatch) {
        const requestId = safeDecodeSegment(interRespondMatch[1]);
        await respondToPendingInteraction(res, requestId, req);
        return;
      }

      const scopedInterRespondMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/interactions\/([^/]+)\/respond$/);
      if (method === "POST" && scopedInterRespondMatch) {
        const harness = safeHarnessId(safeDecodeSegment(scopedInterRespondMatch[1]));
        const sid = safeSessionId(safeDecodeSegment(scopedInterRespondMatch[2]));
        const requestId = safeDecodeSegment(scopedInterRespondMatch[3]);
        await respondToPendingInteraction(res, requestId, req, {
          expectedHarness: harness,
          expectedSessionId: sid,
        });
        return;
      }

      // Groups CRUD
      if (method === "GET" && pathname === "/api/groups") {
        sendJson(res, 200, { ok: true, groups: sessionMeta.listGroups(), colors: GROUP_COLORS });
        return;
      }

      if (method === "POST" && pathname === "/api/groups") {
        const body = await readJsonBody(req);
        const group = sessionMeta.createGroup(body);
        broadcastEvent({ type: "meta.updated", groups: sessionMeta.listGroups() });
        sendJson(res, 200, { ok: true, group, groups: sessionMeta.listGroups() });
        return;
      }

      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (groupMatch) {
        const gid = safeSessionId(safeDecodeSegment(groupMatch[1]));
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const group = sessionMeta.updateGroup(gid, body);
          broadcastEvent({ type: "meta.updated", groups: sessionMeta.listGroups() });
          sendJson(res, 200, { ok: true, group, groups: sessionMeta.listGroups() });
          return;
        }
        if (method === "DELETE") {
          const result = sessionMeta.deleteGroup(gid);
          broadcastEvent({ type: "meta.updated", groups: sessionMeta.listGroups() });
          sendJson(res, 200, { ...result, groups: sessionMeta.listGroups() });
          return;
        }
      }

      // Quick Commands CRUD
      if (method === "GET" && pathname === "/api/quick-commands") {
        const cwd = url.searchParams.get("cwd") || "";
        const harness = url.searchParams.get("harness") || "";
        sendJson(res, 200, { commands: quickCommands.list({ cwd, harness }) });
        return;
      }

      if (method === "POST" && pathname === "/api/quick-commands") {
        const body = await readJsonBody(req);
        const result = quickCommands.upsert(body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const qcMatch = pathname.match(/^\/api\/quick-commands\/([^/]+)$/);
      if (method === "DELETE" && qcMatch) {
        const qcid = safeSessionId(safeDecodeSegment(qcMatch[1]));
        sendJson(res, 200, quickCommands.remove(qcid));
        return;
      }

      // Unified Assistant Master Orchestrator routes
      if (method === "GET" && pathname === "/api/assistant/state") {
        const threadId = url.searchParams.get("threadId") || "";
        const probe = url.searchParams.get("probe") !== "0";
        const fresh =
          url.searchParams.get("fresh") === "1" || url.searchParams.get("fresh") === "true";
        const snap = await unifiedAssistant.getStateSnapshot({ threadId, probe, fresh });
        sendJson(res, 200, { ok: true, ...snap });
        return;
      }

      if (method === "GET" && pathname === "/api/assistant/model-scores") {
        const scores = await unifiedAssistant.getModelScores();
        sendJson(res, 200, { ok: true, ...scores });
        return;
      }

      if ((method === "PATCH" || method === "POST") && pathname === "/api/assistant/preferences") {
        const body = await readJsonBody(req);
        const snapshot = unifiedAssistant.updatePreferences(body || {});
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }

      if (method === "POST" && pathname === "/api/assistant/threads") {
        const body = await readJsonBody(req);
        const thread = unifiedAssistant.createThread({ title: body?.title || "" });
        sendJson(res, 200, { ok: true, thread });
        return;
      }

      const astReceiptMatch = pathname.match(/^\/api\/assistant\/receipts\/([a-f0-9]{32})$/i);
      if (method === "GET" && astReceiptMatch) {
        const receipt = unifiedAssistant.getMessageReceipt(astReceiptMatch[1]);
        sendJson(res, 200, receipt
          ? { ok: true, accepted: true, threadId: receipt.thread.id, ...receipt }
          : { ok: true, accepted: false });
        return;
      }

      const astMsgMatch = pathname.match(/^\/api\/assistant\/threads\/([^/]+)\/messages$/);
      if (method === "POST" && astMsgMatch) {
        const rawTid = safeDecodeSegment(astMsgMatch[1]);
        const tid = rawTid === "new" ? "" : safeSessionId(rawTid);
        const { thread, turn } = await withImageTurnBody(req, (body) =>
          unifiedAssistant.submitUserMessage(tid, { ...body, lang: body.lang || config.lang })
        );
        sendJson(res, 200, { ok: true, threadId: thread.id, thread, turn });
        return;
      }

      const astTurnActionMatch = pathname.match(
        /^\/api\/assistant\/threads\/([^/]+)\/turns\/([^/]+)\/(confirm|escalate|reverify|stop)$/
      );
      if (method === "POST" && astTurnActionMatch) {
        const tid = safeSessionId(safeDecodeSegment(astTurnActionMatch[1]));
        const turnId = safeSessionId(safeDecodeSegment(astTurnActionMatch[2]));
        const action = astTurnActionMatch[3];
        const body = await readJsonBody(req);
        if (action === "confirm") {
          const out = await unifiedAssistant.confirmTurnDispatch(tid, turnId, body || {});
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        if (action === "escalate") {
          const out = await unifiedAssistant.escalateTurn(tid, turnId, body || {});
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        if (action === "reverify") {
          const out = await unifiedAssistant.reverifyTurn(tid, turnId, {
            allowAutoEscalate: body?.allowAutoEscalate !== false,
          });
          sendJson(res, 200, { ok: true, ...out });
          return;
        }
        if (action === "stop") {
          const out = await unifiedAssistant.stopTurnDispatch(tid, turnId);
          sendJson(res, 200, out);
          return;
        }
      }

      const astThreadMatch = pathname.match(/^\/api\/assistant\/threads\/([^/]+)$/);
      if (astThreadMatch) {
        const tid = safeSessionId(safeDecodeSegment(astThreadMatch[1]));
        if (method === "GET") {
          const thread = unifiedAssistant.getThread(tid);
          if (!thread) {
            sendJson(res, 404, { ok: false, error: "Assistant thread not found" });
            return;
          }
          sendJson(res, 200, { ok: true, thread });
          return;
        }
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const thread = unifiedAssistant.renameThread(tid, body?.title || "");
          if (!thread) {
            sendJson(res, 404, { ok: false, error: "Assistant thread not found" });
            return;
          }
          sendJson(res, 200, { ok: true, thread });
          return;
        }
        if (method === "DELETE") {
          unifiedAssistant.deleteThread(tid);
          sendJson(res, 200, { ok: true, threadId: tid });
          return;
        }
      }

      // Workspace Git Diff
      if (method === "GET" && pathname === "/api/workspace/diff") {
        const cwd = url.searchParams.get("cwd") || config.workspaces[0] || process.cwd();
        const file = url.searchParams.get("file") || "";
        const result = await getWorkspaceDiff({
          cwd,
          file,
          allowedRoots: config.allowedRoots,
        });
        sendJson(res, result.ok ? 200 : result.status || 400, result);
        return;
      }

      // Composer Assist routes
      if (method === "GET" && pathname === "/api/assist/catalog") {
        const harness = url.searchParams.get("harness") || "all";
        const isChat = url.searchParams.get("isChat") === "1";
        const isRunning = url.searchParams.get("isRunning") === "1";
        const skillsData = await memory.getSkillsMatrix().catch(() => ({ skills: [] }));
        sendJson(
          res,
          200,
          getSlashCatalog({
            harness,
            skills: summarizeSkills(skillsData),
            quickCommands: quickCommands.list({ harness }),
            isChat,
            isRunning,
          })
        );
        return;
      }

      if (method === "GET" && pathname === "/api/assist/mentions") {
        const q = url.searchParams.get("q") || "";
        const cwd = url.searchParams.get("cwd") || config.workspaces[0] || "";
        const category = url.searchParams.get("category") || "all";
        const harness = url.searchParams.get("harness") || "all";
        const limit = Number(url.searchParams.get("limit")) || 28;
        const need = (name) => category === "all" || category === name;
        const [sessions, skillsData, kbEntries, agents] = await Promise.all([
          need("session") ? listSessionDirectory({ limit: 50 }).catch(() => []) : [],
          need("skill") ? memory.getSkillsMatrix().catch(() => null) : null,
          need("kb") || need("memory") ? getKbMentionEntries(q) : [],
          need("agent") && !config.demo ? adapters.getAdapter?.("openclaw")?.listAgents?.().catch(() => []) : [],
        ]);
        const result = await searchMentionsAsync({
          q, cwd, category, harness, limit, agents,
          allowedRoots: config.allowedRoots,
          sessions: decorateSessionList(sessions),
          skills: summarizeSkills(skillsData),
          kbEntries,
          workspaces: config.workspaces,
        });
        sendJson(res, 200, result);
        return;
      }

      // Cross-Harness routes
      if (method === "GET" && pathname === "/api/cross-harness/snippet") {
        const harnessParam = url.searchParams.get("harness") || "";
        const sessionIdParam = url.searchParams.get("sessionId") || url.searchParams.get("id") || "";
        if (!harnessParam || !sessionIdParam) {
          sendJson(res, 400, { ok: false, error: "harness and sessionId query parameters are required" });
          return;
        }
        const cleanHarness = safeHarnessId(harnessParam);
        const cleanSid = safeSessionId(sessionIdParam);
        const mode = url.searchParams.get("mode") || "recent";
        const maxTurns = Number(url.searchParams.get("maxTurns")) || 6;
        const maxChars = Number(url.searchParams.get("maxChars")) || 3200;
        const detail = await adapters.getSessionDetail(cleanHarness, cleanSid, { limit: 60 });
        const snippetDetail = buildSessionSnippetDetail({
          detail,
          harness: cleanHarness,
          sessionId: cleanSid,
          mode,
          maxTurns,
          maxChars,
        });
        sendJson(res, 200, { ok: true, ...snippetDetail });
        return;
      }

      if (method === "GET" && pathname === "/api/cross-harness/sessions") {
        const harness = url.searchParams.get("harness") || "all";
        const search = url.searchParams.get("search") || url.searchParams.get("q") || "";
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50));
        const raw = await listSessionDirectory({ harness, search, limit });
        const decorated = decorateSessionList(raw).map((s) => ({
          id: s.id,
          harness: s.harness,
          title: s.title || s.id,
          preview: s.preview || "",
          cwd: s.cwd || "",
          model: s.model || "",
          status: s.status || "idle",
          updatedAtMs: s.updatedAtMs || 0,
        }));
        sendJson(res, 200, { ok: true, sessions: decorated });
        return;
      }

      if (method === "GET" && pathname === "/api/cross-harness/links") {
        const harness = url.searchParams.get("harness") || "";
        const sessionId = url.searchParams.get("sessionId") || "";
        const limit = Number(url.searchParams.get("limit")) || 30;
        const links =
          harness && sessionId
            ? lineage.getSessionLinksGrouped(safeHarnessId(harness), safeSessionId(sessionId))
            : lineage.getRecentLinks(limit);
        sendJson(res, 200, { ok: true, links });
        return;
      }

      if (method === "POST" && pathname === "/api/cross-harness/handoff/preview") {
        const body = await readJsonBody(req);
        const sourceHarness = safeHarnessId(String(body.sourceHarness || body.fromHarness || ""));
        const sourceSessionId = safeSessionId(String(body.sourceSessionId || body.fromSessionId || ""));
        const targetHarness = safeHarnessId(String(body.targetHarness || body.toHarness || "demo"));
        const sourceIsRemote = isRemoteHarness(sourceHarness);
        const sourceDetail = await adapters.getSessionDetail(sourceHarness, sourceSessionId, { limit: 60 });
        let diffResult = null;
        const previewDiffCwd = !sourceIsRemote
          ? (sourceDetail?.session?.projectCwd ?? sourceDetail?.session?.cwd)
          : undefined;
        if (body.includeDiff && previewDiffCwd && path.isAbsolute(previewDiffCwd)) {
          diffResult = await getWorkspaceDiff({
            cwd: previewDiffCwd,
            allowedRoots: config.allowedRoots,
          });
        }
        const rawPreviewNote = String(body.note || "");
        const previewTargetBase = parseRemoteHarnessId(targetHarness)?.remoteHarness || targetHarness;
        const previewNoteMentions =
          rawPreviewNote && typeof memory.expandMentions === "function"
            ? await memory.expandMentions(rawPreviewNote, { harness: previewTargetBase })
            : { prompt: rawPreviewNote, expanded: [], appendedBlock: "" };
        const preview = buildHandoffPrompt({
          sourceHarness,
          sourceSessionId,
          sourceDetail,
          targetHarness,
          mode: body.mode || "summary",
          maxTurns: body.maxTurns || body.recentTurns || 6,
          includeDiff: Boolean(body.includeDiff),
          diffResult,
          note: rawPreviewNote,
          customTitle: body.title || "",
        });
        if (previewNoteMentions.appendedBlock) {
          preview.prompt = preview.prompt + "\n\n" + previewNoteMentions.appendedBlock;
        }
        sendJson(res, 200, { ok: true, ...preview });
        return;
      }

      if (method === "POST" && pathname === "/api/cross-harness/handoff") {
        const body = await readJsonBody(req);
        const sourceHarness = safeHarnessId(String(body.sourceHarness || body.fromHarness || ""));
        const sourceSessionId = safeSessionId(String(body.sourceSessionId || body.fromSessionId || ""));
        const targetHarness = safeHarnessId(String(body.targetHarness || body.toHarness || ""));
        const sourceIsRemote = isRemoteHarness(sourceHarness);
        const sourceDetail = await adapters.getSessionDetail(sourceHarness, sourceSessionId, { limit: 60 });
        const targetParsed = parseRemoteHarnessId(targetHarness);
        const targetWorkspace = await resolveCrossTargetWorkspace(sourceHarness, targetHarness, sourceDetail?.session, body);
        let diffResult = null;
        const diffCwd = sourceDetail?.session?.projectCwd ?? sourceDetail?.session?.cwd;
        if (body.includeDiff && !sourceIsRemote && diffCwd && path.isAbsolute(diffCwd)) {
          diffResult = await getWorkspaceDiff({
            cwd: diffCwd,
            allowedRoots: config.allowedRoots,
          });
        }
        const rawHandoffNote = String(body.note || "");
        const targetBaseHarness = targetParsed?.remoteHarness || targetHarness;
        const handoffNoteMentions =
          rawHandoffNote && typeof memory.expandMentions === "function"
            ? await memory.expandMentions(rawHandoffNote, { harness: targetBaseHarness })
            : { prompt: rawHandoffNote, expanded: [], appendedBlock: "" };
        const built = buildHandoffPrompt({
          sourceHarness,
          sourceSessionId,
          sourceDetail,
          targetHarness,
          mode: body.mode || "summary",
          maxTurns: body.maxTurns || body.recentTurns || 6,
          includeDiff: Boolean(body.includeDiff),
          diffResult,
          note: rawHandoffNote,
          customTitle: body.title || "",
        });
        if (handoffNoteMentions.appendedBlock) {
          built.prompt = built.prompt + "\n\n" + handoffNoteMentions.appendedBlock;
        }
        const handoffExecMode =
          body.targetMode ||
          (body.mode && body.mode !== "summary" && body.mode !== "recent" ? body.mode : undefined);
        const effectiveHandoffPrompt =
          typeof body.promptOverride === "string" && body.promptOverride.trim()
            ? body.promptOverride.trim()
            : built.prompt;
        const { started } = await runAdapterTurn(
          targetHarness,
          {
            prompt: effectiveHandoffPrompt,
            ...targetWorkspace,
            model: body.model || body.targetModel || undefined,
            mode: handoffExecMode,
            reasoningEffort: body.reasoningEffort || undefined,
            thinking: body.thinking || undefined,
            agentId: body.agentId || undefined,
            sandbox: body.sandbox,
            claudeMode: body.claudeMode,
            agyPermission: body.agyPermission,
            copilotMode: body.copilotMode,
            museMode: body.museMode,
          },
          { skipMemoryMentions: true, memoryPrompt: rawHandoffNote }
        );
        if (built.suggestedTitle && started.sessionId) {
          sessionMeta.setSessionOrg(targetHarness, started.sessionId, {
            title: built.suggestedTitle,
          });
        }
        const link = lineage.addLink({
          kind: "handoff",
          from: {
            harness: sourceHarness,
            sessionId: sourceSessionId,
            title: sourceDetail?.session?.title || sourceSessionId,
          },
          to: {
            harness: targetHarness,
            sessionId: started.sessionId,
            title: built.suggestedTitle,
          },
          mode: body.mode || "summary",
          preview: String(body.note || built.suggestedTitle).slice(0, 200),
        });
        broadcastEvent({ type: "handoff.created", harness: targetHarness, sessionId: started.sessionId, link });
        sendJson(res, 200, {
          ok: true,
          link,
          runId: started.runId,
          sessionId: started.sessionId,
          harness: targetHarness,
          prompt: effectiveHandoffPrompt,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/cross-harness/relay") {
        const body = await readJsonBody(req);
        const check = validateRelayRequest({
          fromHarness: body.fromHarness,
          fromSessionId: body.fromSessionId,
          toHarness: body.toHarness,
          toSessionId: body.toSessionId,
          depth: body.depth ?? body.relayDepth,
          chain: body.chain ?? body.relayChain,
          activeRelays: relays.activeCount(),
        });
        if (!check.ok) {
          sendJson(res, check.status || 400, check);
          return;
        }
        const targetHarness = safeHarnessId(String(body.toHarness));
        const rawRelayPrompt = String(body.prompt || "").trim();
        let relayPrompt = rawRelayPrompt;
        if (!relayPrompt) throw makeHttpError("Relay prompt is required");
        if (typeof memory.expandMentions === "function") {
          const relayTargetBase = parseRemoteHarnessId(targetHarness)?.remoteHarness || targetHarness;
          const expandedRelay = await memory.expandMentions(relayPrompt, { harness: relayTargetBase });
          relayPrompt = expandedRelay.prompt;
        }
        let sourceHarness = "";
        let sourceSession;
        if (body.fromHarness && body.fromSessionId && (body.includeSourceContext || !body.toSessionId)) {
          sourceHarness = safeHarnessId(String(body.fromHarness));
          const sid = safeSessionId(String(body.fromSessionId));
          const detail = await adapters.getSessionDetail(sourceHarness, sid, { limit: body.includeSourceContext ? 60 : 1 });
          sourceSession = detail?.session;
          if (body.includeSourceContext) {
            const { snippet } = buildSessionSnippetDetail({
              detail, harness: sourceHarness, sessionId: sid, mode: body.mode || "summary", maxChars: 3200,
            });
            relayPrompt += "\n\n<referenced_sessions>\n" + snippet + "\n</referenced_sessions>";
          }
        }
        const targetWorkspace = body.toSessionId ? {} :
          await resolveCrossTargetWorkspace(sourceHarness, targetHarness, sourceSession, body);
        const { started, turnPromise, runRecord } = await runAdapterTurn(
          targetHarness,
          {
            sessionId: body.toSessionId,
            ...targetWorkspace,
            prompt: relayPrompt,
            model: body.model || body.targetModel || undefined,
            mode: body.targetMode || (["summary", "recent"].includes(body.mode) ? undefined : body.mode),
            reasoningEffort: body.reasoningEffort || undefined,
            thinking: body.thinking || undefined,
            agentId: body.agentId || undefined,
            sandbox: body.sandbox,
            claudeMode: body.claudeMode,
            agyPermission: body.agyPermission,
            copilotMode: body.copilotMode,
            museMode: body.museMode,
            relayDepth: check.nextDepth,
            relayChain: check.nextChain,
          },
          { skipMemoryMentions: true, memoryPrompt: rawRelayPrompt }
        );

        const relay = relays.register({
          runId: started.runId,
          fromHarness: body.fromHarness || "",
          fromSessionId: body.fromSessionId || "",
          toHarness: targetHarness,
          toSessionId: started.sessionId,
          depth: check.nextDepth,
          chain: check.nextChain,
        });

        if (body.fromHarness) {
          relay.link = lineage.addLink({
            kind: "relay",
            from: { harness: body.fromHarness, sessionId: body.fromSessionId || "" },
            to: { harness: targetHarness, sessionId: started.sessionId },
            mode: "relay",
            preview: String(body.prompt || "").slice(0, 200),
          });
        }

        const notifyRelay = () => broadcastEvent({
          type: "relay.updated", harness: targetHarness, sessionId: relay.toSessionId,
          status: relay.status, runId: relay.runId, link: relay.link,
        });
        const pending = interactions.list({ harness: targetHarness, sessionId: started.sessionId })
          .find((item) => item.runId === started.runId);
        if (pending) relays.markWaitingInput(relay.relayId, { interaction: pending });
        notifyRelay();
        turnPromise.then(
          (result) => {
            if (result?.status === "interrupted" || result?.interrupted || runRecord.status === "interrupted") {
              relays.markError(relay.relayId, {
                error: result?.error || runRecord.error || "Relay turn interrupted",
                sessionId: result?.sessionId || started.sessionId,
              });
            } else if (result?.status === "retired" || runRecord.status === "retired") {
              relays.markError(relay.relayId, {
                error: result?.error || runRecord.error || "Relay turn retired",
                sessionId: result?.sessionId || started.sessionId,
              });
            } else {
              relays.markCompleted(relay.relayId, {
                sessionId: result?.sessionId || started.sessionId,
                reply: typeof result?.reply === "string" ? result.reply : "",
              });
            }
            notifyRelay();
          },
          (err) => {
            relays.markError(relay.relayId, { error: err?.message || "Relay turn failed" });
            notifyRelay();
          }
        );

        if (body.wait !== false) {
          const timeoutMs = Math.max(100, Math.min(180_000, Number(body.timeoutMs) || 60_000));
          const finalRec = await relays.waitFor(relay.relayId, timeoutMs);
          sendJson(res, 200, {
            ok: finalRec?.status !== "error",
            relayId: relay.relayId,
            runId: started.runId,
            sessionId: finalRec?.toSessionId || started.sessionId,
            harness: targetHarness,
            depth: check.nextDepth,
            chain: check.nextChain,
            ...relays.formatResponse(finalRec, { timedOut: finalRec?.status === "running" }),
            reply: finalRec?.reply || "",
            ...(finalRec?.error ? { error: finalRec.error } : {}),
          });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          relayId: relay.relayId,
          runId: started.runId,
          sessionId: started.sessionId,
          harness: targetHarness,
          depth: check.nextDepth,
          chain: check.nextChain,
          status: "running",
        });
        return;
      }

      const relayStatusMatch = pathname.match(/^\/api\/cross-harness\/relays?\/([^/]+)$/);
      if (method === "GET" && relayStatusMatch) {
        const relayId = safeSessionId(safeDecodeSegment(relayStatusMatch[1]));
        let rec = relays.get(relayId);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: "Relay run not found" });
          return;
        }
        const waitFlag = url.searchParams.get("wait");
        const shouldWait = waitFlag === "1" || waitFlag === "true";
        if (shouldWait && rec.status === "running") {
          const timeoutMs = Math.max(100, Math.min(180_000, Number(url.searchParams.get("timeoutMs")) || 30_000));
          rec = (await relays.waitFor(rec.relayId || relayId, timeoutMs)) || rec;
        }
        sendJson(res, 200, { ...relays.formatResponse(rec, { timedOut: shouldWait && rec.status === "running" }), relay: rec });
        return;
      }

      // Unified Memory (SIM v2) & Skills Matrix routes
      if (method === "GET" && pathname === "/api/kb") {
        const includeNativeParam = url.searchParams.get("includeNative");
        const kindParam = url.searchParams.get("kind") || "";
        const [overview, extraGuardrailsRes] = await Promise.all([
          memory.getOverview({
            search: url.searchParams.get("search") ?? url.searchParams.get("q") ?? "",
            file: url.searchParams.get("file") || "",
            domain: url.searchParams.get("domain") || "",
            kind: kindParam,
            harness: url.searchParams.get("harness") || "",
            stateFilter: url.searchParams.get("stateFilter") || "",
            includeNative:
              includeNativeParam === null
                ? true
                : includeNativeParam !== "0" && includeNativeParam !== "false",
            unresolvedOnly:
              url.searchParams.get("unresolvedOnly") === "1" ||
              url.searchParams.get("unresolvedOnly") === "true",
          }),
          kindParam && kindParam !== "guardrail" && typeof memory.queryEntries === "function"
            ? memory.queryEntries({ kind: "guardrail", includeNative: false, limit: 200 }).catch(() => null)
            : Promise.resolve(null),
        ]);
        const extraGuardrails = Array.isArray(extraGuardrailsRes?.results)
          ? extraGuardrailsRes.results
          : (Array.isArray(extraGuardrailsRes?.entries) ? extraGuardrailsRes.entries : null);
        sendJson(res, 200, consoleKbOverview(overview, extraGuardrails));
        return;
      }

      if (method === "GET" && pathname === "/api/kb/current") {
        const doc = await memory.getDoc("CURRENT.md");
        sendJson(res, 200, { ok: true, ...doc });
        return;
      }

      const kbDocMatch = pathname.match(/^\/api\/kb\/doc\/([^/]+)$/);
      if (method === "GET" && kbDocMatch) {
        const docName = safeDecodeSegment(kbDocMatch[1]);
        if (!isSafeSimpleName(docName)) {
          sendJson(res, 400, { ok: false, error: "Invalid document name" });
          return;
        }
        const offsetParam = url.searchParams.get("offset");
        const limitParam = url.searchParams.get("limit");
        const doc = await memory.getDoc(docName, {
          ...(offsetParam !== null && offsetParam !== "" ? { offset: Number(offsetParam) } : {}),
          ...(limitParam !== null && limitParam !== "" ? { limit: Number(limitParam) } : {}),
        });
        sendJson(res, 200, doc);
        return;
      }

      if (method === "GET" && pathname === "/api/kb/query") {
        const includeNativeParam = url.searchParams.get("includeNative");
        const offsetParam = url.searchParams.get("offset");
        const limitParam = url.searchParams.get("limit");
        const queryFn = typeof memory.queryEntries === "function" ? memory.queryEntries : memory.query;
        const result = await queryFn({
          q: url.searchParams.get("q") ?? url.searchParams.get("problem") ?? url.searchParams.get("search") ?? "",
          file: url.searchParams.get("file") || "",
          domain: url.searchParams.get("domain") || "",
          kind: url.searchParams.get("kind") || "",
          harness: url.searchParams.get("harness") || "",
          stateFilter: url.searchParams.get("stateFilter") || "",
          skill: url.searchParams.get("skill") || "",
          catalog:
            url.searchParams.get("catalog") === "1" ||
            url.searchParams.get("catalog") === "true",
          includeNative:
            includeNativeParam === null
              ? undefined
              : includeNativeParam !== "0" && includeNativeParam !== "false",
          ...(offsetParam !== null && offsetParam !== "" ? { offset: Number(offsetParam) } : {}),
          ...(limitParam !== null && limitParam !== "" ? { limit: Number(limitParam) } : {}),
          unresolvedOnly:
            url.searchParams.get("unresolvedOnly") === "1" ||
            url.searchParams.get("unresolvedOnly") === "true" ||
            url.searchParams.get("unresolved") === "1" ||
            url.searchParams.get("unresolved") === "true",
          forHarness: url.searchParams.get("forHarness") ?? url.searchParams.get("for_harness") ?? "",
          forModel: url.searchParams.get("forModel") ?? url.searchParams.get("for_model") ?? "",
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/kb/attempts") {
        const body = await readJsonBody(req);
        const result = await memory.appendAttempt(body);
        invalidateBootstrapAux();
        broadcastEvent({ type: "memory.updated", action: "attempt", entryId: result.entryId });
        sendJson(res, 200, result);
        return;
      }

      const kbVerifyMatch = pathname.match(/^\/api\/kb\/attempts\/([^/]+)\/verify$/);
      if (method === "POST" && kbVerifyMatch) {
        const attemptId = safeSessionId(safeDecodeSegment(kbVerifyMatch[1]));
        const body = await readJsonBody(req);
        const result = await memory.verifyAttempt(attemptId, body);
        invalidateBootstrapAux();
        broadcastEvent({ type: "memory.updated", action: "verify", attemptId });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/kb/aliases") {
        const body = await readJsonBody(req);
        const fromId = body.fromId ?? body.from_id ?? body.alias ?? body.addAlias ?? body.add_alias;
        const toId = body.toId ?? body.to_id ?? body.alias_target ?? body.aliasTarget ?? body.target;
        const supersede = body.supersede ?? body.supersedes;
        const supersededBy = body.supersededBy ?? body.superseded_by;
        const result = await memory.addAlias(fromId, toId, {
          ...(supersede !== undefined ? { supersede } : {}),
          ...(supersededBy !== undefined ? { supersededBy } : {}),
        });
        invalidateBootstrapAux();
        broadcastEvent({ type: "memory.updated", action: "alias", fromId: result.fromId, toId: result.toId });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/kb/refresh") {
        const result = await memory.rebuild();
        invalidateBootstrapAux();
        broadcastEvent({ type: "memory.updated", action: "refresh" });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/kb/scan") {
        const body = await readJsonBody(req);
        const dryRun = body.dryRun === true || body.dryRun === "1" || body.dryRun === "true";
        const result = await memory.runReflection({ hours: body.hours, dryRun });
        if (!dryRun) {
          invalidateBootstrapAux();
          broadcastEvent({ type: "memory.updated", action: "scan" });
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/skills") {
        const matrix = await memory.getSkillsMatrix();
        sendJson(res, 200, matrix);
        return;
      }

      const skillLinkMatch = pathname.match(/^\/api\/skills\/([^/]+)\/link$/);
      if (method === "POST" && skillLinkMatch) {
        const folder = safeDecodeSegment(skillLinkMatch[1]);
        if (!isSafeSimpleName(folder)) {
          sendJson(res, 400, { ok: false, error: "Invalid skill folder name" });
          return;
        }
        const body = await readJsonBody(req);
        if (body.confirm !== true) {
          sendJson(res, 400, {
            ok: false,
            error: "Explicit confirm: true is required before creating a skill symlink",
          });
          return;
        }
        const result = await memory.linkSkill({
          folder,
          targetRoot: body.targetRoot,
          confirm: true,
        });
        invalidateBootstrapAux();
        sendJson(res, result?.ok ? 200 : 400, result);
        return;
      }

      const skillDetailMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
      if (method === "GET" && skillDetailMatch) {
        const folder = safeDecodeSegment(skillDetailMatch[1]);
        if (!isSafeSimpleName(folder)) {
          sendJson(res, 400, { ok: false, error: "Invalid skill folder name" });
          return;
        }
        const detail = await memory.getSkillDetail(folder);
        sendJson(res, 200, detail);
        return;
      }

      sendJson(res, 404, { ok: false, error: "API route not found" });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (err?.retryAfterSec) {
        res.setHeader("Retry-After", String(err.retryAfterSec));
      }
      sendJson(res, status, {
        ok: false,
        error: status >= 500 ? err?.message || "Internal server error" : err?.message || "Request failed",
        ...(/_SESSION_BUSY$/.test(String(err?.code || ""))
          ? {
              code: err.code,
              ...(err.activeTurnId !== undefined
                ? { activeTurnId: err.activeTurnId || null }
                : err.code === "COPILOT_SESSION_BUSY"
                ? { activeTurnId: null }
                : {}),
            }
          : err?.code === "COPILOT_DESKTOP_BUSY"
          ? { code: err.code, activeTurnId: err.activeTurnId }
          : {}),
        ...(err?.code === "MAINTENANCE_DRAINING" ? { code: err.code, retryAfterSec: err.retryAfterSec } : {}),
        ...(String(err?.code || "").startsWith("COPILOT_DESKTOP_STEER_") ||
          String(err?.code || "").startsWith("COPILOT_ACP_") ||
          String(err?.code || "").startsWith("ANTIGRAVITY_TURN_") ||
          err?.code === "COPILOT_DESKTOP_TURN_CHANGED" ||
          err?.code === "COPILOT_ACTIVE_TURN_UNAVAILABLE"
          ? { code: err.code }
          : {}),
      });
    } finally {
      releaseAdmission?.();
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: err?.message || "Internal server error" });
      }
    });
  });

  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  async function recoverInterruptedWorkbenchSessionsOnStartup() {
    if (closed) return;
    let needsRetry = false;
    for (const startupEntry of startupInterruptedRuns) {
      if (closed) return;
      const entry = inFlightRunJournal.get(startupEntry.runId);
      if (!entry || entry.isSubprocess === false) continue;
      if (!entry.sessionId || String(entry.sessionId).startsWith("pending")) {
        inFlightRunJournal.consumeStartupEntry(entry.runId);
        startupRunIds.delete(entry.runId);
        continue;
      }
      if (entry.fromAssistant || unifiedAssistant.willRecoverSession(entry.harness, entry.sessionId, entry.runId)) {
        inFlightRunJournal.consumeStartupEntry(entry.runId);
        startupRunIds.delete(entry.runId);
        continue;
      }
      if (!autoResumeInterruptedSessions) {
        continue;
      }
      if (Number(entry.autoResumeCount || 0) >= MAX_WORKBENCH_BRIDGE_AUTO_RESUMES) {
        inFlightRunJournal.consumeStartupEntry(entry.runId);
        startupRunIds.delete(entry.runId);
        continue;
      }
      if (typeof adapters?.isSessionIdle === "function") {
        const idle = await withDeadline(() => adapters.isSessionIdle(entry.harness, entry.sessionId), 1500).catch(() => null);
        if (idle !== true) {
          needsRetry = true;
          continue;
        }
      }
      if (closed) return;
      const detail = await withDeadline(
        () => adapters.getSessionDetail(entry.harness, entry.sessionId, { limit: 16 }),
        1500
      ).catch(() => null);
      if (closed) return;
      if (!inFlightRunJournal.get(entry.runId)) continue;
      if (!detail?.session || ["running", "waiting_input"].includes(detail.session.status) || detail.activeTurnId) {
        needsRetry = true;
        continue;
      }
      if (detail.session.archived || detail.canReply === false) {
        inFlightRunJournal.consumeStartupEntry(entry.runId);
        startupRunIds.delete(entry.runId);
        continue;
      }
      const cutoff = Number(entry.bridgeRestartInterruptedAtMs || entry.updatedAtMs || startupDetectedAtMs);
      if (hasPostBridgeRestartAssistantReply(detail.messages, cutoff)) {
        inFlightRunJournal.consumeStartupEntry(entry.runId);
        startupRunIds.delete(entry.runId);
        continue;
      }
      const alreadyRunning = [...activeRuns.values()].some(
        (r) => r.status === "running" && r.harness === entry.harness && r.sessionId === entry.sessionId
      );
      if (alreadyRunning) {
        inFlightRunJournal.consumeStartupEntry(entry.runId);
        startupRunIds.delete(entry.runId);
        continue;
      }
      try {
        await runAdapterTurn(
          entry.harness,
          {
            sessionId: entry.sessionId,
            ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
            ...(entry.cwd ? { cwd: entry.cwd } : {}),
            ...(entry.projectId ? { projectId: entry.projectId } : {}),
            ...(entry.model ? { model: entry.model } : {}),
            ...(entry.mode ? { mode: entry.mode } : {}),
            ...(entry.sandbox ? { sandbox: entry.sandbox } : {}),
            ...(entry.claudeMode ? { claudeMode: entry.claudeMode } : {}),
            ...(entry.copilotMode ? { copilotMode: entry.copilotMode } : {}),
            ...(entry.agyMode ? { agyMode: entry.agyMode } : {}),
            ...(entry.agyPermission ? { agyPermission: entry.agyPermission } : {}),
            ...(entry.collaborationMode ? { collaborationMode: entry.collaborationMode } : {}),
            ...(typeof entry.networkAccess === "boolean" ? { networkAccess: entry.networkAccess } : {}),
            ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
            ...(entry.thinking ? { thinking: entry.thinking } : {}),
            ...(entry.agentId ? { agentId: entry.agentId } : {}),
            originalUserPrompt: entry.originalUserPrompt || entry.userPrompt || "",
            prompt: buildWorkbenchBridgeRestartPrompt(config.lang, entry.originalUserPrompt || entry.userPrompt || ""),
          },
          {
            allowTextQuestions: Boolean(entry.allowTextQuestions),
            skipMemoryMentions: true,
            autoResumeCount: Number(entry.autoResumeCount || 0) + 1,
          }
        );
      } catch (error) {
        if (closed) return;
        if (error?.code === "COPILOT_DESKTOP_BUSY") {
          inFlightRunJournal.upsert(entry);
          needsRetry = true;
          continue;
        }
      }
      inFlightRunJournal.consumeStartupEntry(entry.runId);
      startupRunIds.delete(entry.runId);
    }
    if (needsRetry && !startupRecoveryTimer && !closed) {
      startupRecoveryTimer = setTimeout(() => {
        startupRecoveryTimer = null;
        void recoverInterruptedWorkbenchSessionsOnStartup();
      }, WORKBENCH_RECOVERY_RECHECK_MS);
      startupRecoveryTimer.unref?.();
    }
  }

  function stop(stopOpts = {}) {
    if (stopping) return stopping;
    const isBridgeRestart = Boolean(stopOpts?.bridgeRestart);
    if (isBridgeRestart) {
      shuttingDownForBridgeRestart = true;
    }
    closed = true;
    clearTimeout(recoveryTimer);
    if (startupRecoveryTimer) {
      clearTimeout(startupRecoveryTimer);
      startupRecoveryTimer = null;
    }
    if (isBridgeRestart) {
      const shutdownAtMs = Date.now();
      const subprocessRuns = [...activeRuns.values()].filter(
        (run) => run.status === "running" && !run.terminalEmitted && isSubprocessBackedRun(run)
      );
      if (subprocessRuns.length > 0) {
        inFlightRunJournal.markBridgeRestart(
          subprocessRuns.map((r) => r.runId),
          shutdownAtMs,
          subprocessRuns
            .filter((r) => r.sessionId)
            .map((r) => ({
              runId: r.runId,
              harness: r.harness,
              sessionId: r.sessionId,
              turnId: r.turnId || "",
              ...(r.model ? { model: r.model } : {}),
              ...(r.reasoningEffort !== undefined ? { reasoningEffort: r.reasoningEffort } : {}),
              isSubprocess: true,
              startedAtMs: r.startedAtMs,
            }))
        );
        for (const run of subprocessRuns) {
          run.bridgeRestartInterrupted = true;
          run.bridgeRestartInterruptedAtMs = shutdownAtMs;
          persistRunReceipt(run, { immediate: false });
        }
        saveRunReceipts({ immediate: true });
        unifiedAssistant.markBridgeRestartRuns(
          subprocessRuns.map((r) => ({ runId: r.runId, harness: r.harness, sessionId: r.sessionId })),
          shutdownAtMs
        );
      }
    }
    flushRunReceiptsSave();
    stopping = (async () => {
      try { unsubscribeInteractions?.(); } catch {}
      try { adapters?.stopObservers?.(); } catch {}
      for (const cid of sseClients.keys()) cleanupSseClient(cid);
      if (typeof unsubscribeDiscovery === "function") {
        try { unsubscribeDiscovery(); } catch {}
        unsubscribeDiscovery = null;
      }
      const serverClosed = new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await withDeadline(() => Promise.allSettled([
        Promise.resolve().then(() => discovery?.stop?.()),
        ...[...activeRuns.values()]
          .filter(
            (run) =>
              run.status === "running" &&
              !run.terminalEmitted &&
              (!isBridgeRestart || isSubprocessBackedRun(run))
          )
          .map(async (run) => {
            const result = await interruptActiveRunById(
              run.runId,
              isBridgeRestart ? "bridge_restart" : "shutdown"
            );
            if (result?.ok) await run.turnPromise;
          }),
      ]), 1500);
      for (const socket of openSockets) socket.destroy();
      await withDeadline(() => serverClosed, 1000);
    })();
    return stopping;
  }

  // Bind HTTP socket first so ephemeral port 0 resolves before discovery/mDNS announce
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : config.port;
  config.port = actualPort;
  localUrl = formatLocalBaseUrl(config.host, actualPort);

  if (!discovery || !adapters || !memory) {
    const factories = await loadDefaultServiceFactories();
    if (!discovery) discovery = factories.createDiscoveryService(config);
    if (!adapters) adapters = factories.createAdapterRegistry({ config, discovery, interactions });
    if (!memory) {
      memory = factories.createMemoryService({
        memoryDir: config.memoryDir,
        workspaces: config.workspaces,
        demo: config.demo,
      });
    }
  }

  try {
    await Promise.all([
      discovery.start ? discovery.start() : Promise.resolve(),
      memory.ensureInitialized ? memory.ensureInitialized() : Promise.resolve(),
    ]);
  } catch (err) {
    await stop();
    throw err;
  }

  if (typeof discovery.onChange === "function") {
    unsubscribeDiscovery = discovery.onChange((snapshot) => {
      try {
        adapters?.syncRemoteObservers?.();
      } catch {}
      broadcastEvent({ type: "discovery.updated", discovery: snapshot });
    });
  }

  if (typeof adapters?.startObservers === "function") {
    try {
      adapters.startObservers({
        shouldPoll: () => sseClients.size > 0 || countActiveRuns() > 0 || interactions.list().length > 0,
        hasSessionViewer: (harness, id) => [...sseClients.values()].some(
          (client) => client.focus?.harness === harness && client.focus.sessionId === id),
        onEvent: broadcastEvent,
      });
    } catch {}
  }

  markStartupReady();
  if (recoveryRuns.size) void reconcileRunReceipts();
  if (startupInterruptedRuns.length > 0) {
    startupRecoveryTimer = setTimeout(() => {
      startupRecoveryTimer = null;
      void recoverInterruptedWorkbenchSessionsOnStartup();
    }, startupRecoveryDelayMs);
    startupRecoveryTimer.unref?.();
  }

  const lanUrls = config.getLanUrls(actualPort);

  return {
    server,
    config,
    auth,
    discovery,
    adapters,
    memory,
    interactions,
    sessionMeta,
    quickCommands,
    lineage,
    relays,
    relayToken,
    mediaStore,
    host: config.host,
    port: actualPort,
    url: localUrl,
    lanUrls,
    generatedPassword: auth.generatedPassword,
    broadcastEvent,
    stop,
    close: stop,
  };
}

export const startHubServer = createHubServer;

if (isDirectModuleRun(import.meta.url)) {
  const hub = await createHubServer({ defaultAntigravity: true });
  console.log("Harness Hub listening on " + hub.url + " (mode=" + hub.config.mode + ")");
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await hub.stop({ bridgeRestart: true });
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGHUP", shutdown);
  if (process.platform === "win32") process.once("SIGBREAK", shutdown);
}
