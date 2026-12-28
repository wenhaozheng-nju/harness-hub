import { execFile } from "node:child_process";
import fsSync, { constants } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  findAntigravityModelQuota,
  findAntigravityModelQuotaDetail,
  readAntigravityQuotaDetails,
} from "./antigravity-quota.mjs";
import { normalizeInteraction } from "./interactions.mjs";
import { expandUserPath, samePath } from "./platform.mjs";
import { toPlainPreview } from "./sanitize.mjs";
import { sanitizeChildEnv } from "./security.mjs";

const execFileAsync = promisify(execFile);

const DAEMON_FILE = /^(?:hub|ls)_.*\.json$/i;
const GET_USER_STATUS = "/exa.language_server_pb.LanguageServerService/GetUserStatus";
export const GET_ALL_CASCADE_TRAJECTORIES = "/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories";
export const GET_CASCADE_TRAJECTORY_STEPS = "/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps";
export const HANDLE_CASCADE_USER_INTERACTION = "/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction";
const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MODEL_ID = /^[a-z0-9][a-z0-9_.:/-]{0,95}$/i;
const DEFAULT_DAEMON_DIR = path.join(os.homedir(), ".gemini", "antigravity", "daemon");
const DAEMON_DISCOVERY_TTL_MS = 3_000;

const asyncDaemonCache = new Map();
const syncHubCache = new Map();

export function invalidateAntigravityDaemonCache(daemonDir) {
  if (!daemonDir) {
    asyncDaemonCache.clear();
    syncHubCache.clear();
    return;
  }
  const targetDir = expandUserPath(String(daemonDir)) || DEFAULT_DAEMON_DIR;
  asyncDaemonCache.delete(targetDir);
  syncHubCache.delete(targetDir);
}

export function resetAntigravityDaemonCacheForTests() {
  asyncDaemonCache.clear();
  syncHubCache.clear();
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function readDaemonDescriptor(file) {
  let handle;
  try {
    const lst = await fs.lstat(file);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_DESCRIPTOR_BYTES) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    const buffer = Buffer.alloc(MAX_DESCRIPTOR_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_DESCRIPTOR_BYTES) return null;
    const data = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    const pid = Number(data?.pid);
    const port = Number(data?.httpPort || data?.port);
    const token = data?.csrfToken;
    if (!Number.isInteger(pid) || pid < 1 || !isPidAlive(pid)) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,512}$/.test(token)) return null;
    return { pid, port, token, file, mtime: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function discoverDaemon(daemonDir) {
  const entries = await fs.readdir(daemonDir, { withFileTypes: true }).catch(() => []);
  const descriptors = await Promise.all(entries
    .filter((entry) => entry.isFile() && DAEMON_FILE.test(entry.name))
    .map((entry) => readDaemonDescriptor(path.join(daemonDir, entry.name))));
  return descriptors.filter(Boolean).sort((a, b) => b.mtime - a.mtime)[0];
}

async function readRpcResponse(response) {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    const error = new Error("Antigravity desktop RPC returned HTTP " + response.statusCode);
    error.statusCode = response.statusCode;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error("Antigravity desktop response is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function callDesktopRpc(daemon, rpcPath, body, timeoutMs, { onConnectionError } = {}) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const fail = (err) => {
      if (!err?.statusCode && typeof onConnectionError === "function") {
        onConnectionError(err);
      }
      reject(err);
    };
    const request = http.request({
      hostname: "127.0.0.1",
      port: daemon.port,
      path: rpcPath,
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "connect-protocol-version": "1",
        "x-codeium-csrf-token": daemon.token,
        "x-antigravity-csrf-token": daemon.token,
      },
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => readRpcResponse(response).then(resolve, reject));
    request.on("error", fail);
    request.end(payload);
  });
}

function parseAntigravityModelCatalog(status) {
  const catalog = (status?.userStatus ?? status)?.cascadeModelConfigData;
  return {
    configs: (Array.isArray(catalog?.clientModelConfigs) ? catalog.clientModelConfigs : []).filter((config) =>
      typeof config?.modelId === "string" && MODEL_ID.test(config.modelId)
    ),
    defaultModel: catalog?.defaultOverrideModelConfig?.modelOrAlias?.model,
  };
}

function extractCsrfTokenFromCommandLine(cmdLine) {
  const match = String(cmdLine || "").match(
    /--csrf_token(?:\s+|=)(?:"([^"\s]+)"|'([^'\s]+)'|([^\s"']+))/i
  );
  const token = match ? (match[1] || match[2] || match[3] || "") : "";
  return /^[\x21-\x7e]{1,512}$/.test(token) ? token : "";
}

async function runPowerShellJson(script, timeoutMs = 3500) {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: sanitizeChildEnv(),
        windowsHide: true,
      }
    );
    const trimmed = String(stdout || "").trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  } catch {
    return [];
  }
}

async function discoverWindowsProcessDaemon() {
  const procs = await runPowerShellJson(
    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server_windows%.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
  );
  for (const proc of procs) {
    const pid = Number(proc?.ProcessId);
    const token = extractCsrfTokenFromCommandLine(proc?.CommandLine);
    if (!Number.isInteger(pid) || pid < 1 || !token) continue;

    const conns = await runPowerShellJson(
      `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress`
    );
    const ports = [];
    const seenPorts = new Set();
    for (const conn of conns) {
      const addr = String(conn?.LocalAddress || "").trim();
      if (addr !== "127.0.0.1" && addr !== "0.0.0.0") continue;
      const port = Number(conn?.LocalPort);
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && !seenPorts.has(port)) {
        seenPorts.add(port);
        if (addr === "127.0.0.1") ports.unshift(port);
        else ports.push(port);
      }
    }

    for (const port of ports) {
      const candidate = { port, token };
      const status = await callDesktopRpc(candidate, GET_USER_STATUS, {}, 1200).catch(() => null);
      if (status && typeof status === "object" && (status.userStatus || status.cascadeModelConfigData)) {
        return { port, token, prefetchedStatus: status };
      }
    }
  }
  return null;
}

export function discoverHub({ daemonDir = DEFAULT_DAEMON_DIR } = {}) {
  const targetDir = expandUserPath(String(daemonDir || DEFAULT_DAEMON_DIR)) || DEFAULT_DAEMON_DIR;
  try {
    let dirStat = null;
    try {
      dirStat = fsSync.statSync(targetDir);
    } catch {
      syncHubCache.set(targetDir, {
        dirMtimeMs: -1,
        checkedAtMs: Date.now(),
        file: "",
        fileMtimeMs: 0,
        result: { online: false, reason: "daemon_dir_missing" },
      });
      return { online: false, reason: "daemon_dir_missing" };
    }
    if (!dirStat.isDirectory()) {
      return { online: false, reason: "daemon_dir_missing" };
    }
    const now = Date.now();
    const cached = syncHubCache.get(targetDir);
    if (
      cached &&
      cached.dirMtimeMs === dirStat.mtimeMs &&
      now - cached.checkedAtMs < DAEMON_DISCOVERY_TTL_MS
    ) {
      if (!cached.result.online) return { ...cached.result };
      let fileMatches = true;
      if (cached.file) {
        try {
          const fst = fsSync.lstatSync(cached.file);
          fileMatches = fst.isFile() && !fst.isSymbolicLink() && fst.mtimeMs === cached.fileMtimeMs;
        } catch {
          fileMatches = false;
        }
      }
      if (fileMatches && isPidAlive(cached.result.pid)) {
        return { ...cached.result };
      }
    }

    const entries = fsSync
      .readdirSync(targetDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && DAEMON_FILE.test(entry.name))
      .map((entry) => {
        const full = path.join(targetDir, entry.name);
        try {
          const lst = fsSync.lstatSync(full);
          if (!lst.isFile() || lst.isSymbolicLink() || lst.size > MAX_DESCRIPTOR_BYTES) return null;
          if (typeof process.getuid === "function" && lst.uid !== process.getuid()) return null;
          return { full, mtimeMs: lst.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const item of entries) {
      try {
        const data = JSON.parse(fsSync.readFileSync(item.full, "utf8"));
        const pid = Number(data?.pid);
        const httpPort = Number(data?.httpPort || data?.port);
        const token = data?.csrfToken;
        if (
          Number.isInteger(pid) &&
          pid > 0 &&
          isPidAlive(pid) &&
          Number.isInteger(httpPort) &&
          httpPort > 0 &&
          httpPort <= 65535 &&
          typeof token === "string" &&
          /^[\x21-\x7e]{1,512}$/.test(token)
        ) {
          const result = {
            online: true,
            pid,
            httpPort,
            httpsPort: Number(data?.httpsPort || 0),
            lsVersion: String(data?.lsVersion || ""),
            csrfToken: token,
            address: "127.0.0.1:" + httpPort,
          };
          syncHubCache.set(targetDir, {
            dirMtimeMs: dirStat.mtimeMs,
            checkedAtMs: Date.now(),
            file: item.full,
            fileMtimeMs: item.mtimeMs,
            result,
          });
          return { ...result };
        }
      } catch {}
    }

    const offline = { online: false, reason: "no_live_hub" };
    syncHubCache.set(targetDir, {
      dirMtimeMs: dirStat.mtimeMs,
      checkedAtMs: Date.now(),
      file: "",
      fileMtimeMs: 0,
      result: offline,
    });
    return { ...offline };
  } catch (err) {
    return { online: false, reason: err.message };
  }
}

async function resolveDaemon(daemonDir = DEFAULT_DAEMON_DIR) {
  const targetDir = expandUserPath(String(daemonDir || DEFAULT_DAEMON_DIR)) || DEFAULT_DAEMON_DIR;
  const dirStat = await fs.stat(targetDir).catch(() => null);
  const dirMtimeMs = dirStat?.isDirectory() ? dirStat.mtimeMs : -1;
  const now = Date.now();
  const cached = asyncDaemonCache.get(targetDir);

  if (cached && cached.dirMtimeMs === dirMtimeMs) {
    if (cached.inFlight) return cached.inFlight;
    if (cached.daemon !== undefined && now - cached.checkedAtMs < DAEMON_DISCOVERY_TTL_MS) {
      if (!cached.daemon) return null;
      const pidOk = !cached.daemon.pid || isPidAlive(cached.daemon.pid);
      let fileOk = true;
      if (cached.daemon.file) {
        const fst = await fs.lstat(cached.daemon.file).catch(() => null);
        fileOk = Boolean(fst && fst.isFile() && !fst.isSymbolicLink() && fst.mtimeMs === cached.daemon.mtime);
      }
      if (pidOk && fileOk) return cached.daemon;
    }
  }

  const inFlight = (async () => {
    let daemon = dirMtimeMs >= 0 ? await discoverDaemon(targetDir) : null;
    if (!daemon && process.platform === "win32" && samePath(targetDir, DEFAULT_DAEMON_DIR)) {
      daemon = await discoverWindowsProcessDaemon();
    }
    asyncDaemonCache.set(targetDir, {
      dirMtimeMs,
      checkedAtMs: Date.now(),
      daemon: daemon || null,
      inFlight: null,
    });
    return daemon || null;
  })();

  asyncDaemonCache.set(targetDir, {
    dirMtimeMs,
    checkedAtMs: now,
    daemon: cached?.daemon,
    inFlight,
  });

  try {
    return await inFlight;
  } catch (err) {
    if (asyncDaemonCache.get(targetDir)?.inFlight === inFlight) {
      asyncDaemonCache.delete(targetDir);
    }
    throw err;
  }
}

export async function connectAntigravityDesktop(daemonDir = DEFAULT_DAEMON_DIR) {
  const targetDir = expandUserPath(String(daemonDir || DEFAULT_DAEMON_DIR)) || DEFAULT_DAEMON_DIR;
  const daemon = await resolveDaemon(targetDir);
  if (!daemon) return null;
  return (rpcPath, body, timeoutMs = 3000) =>
    callDesktopRpc(daemon, rpcPath, body, timeoutMs, {
      onConnectionError: () => invalidateAntigravityDaemonCache(targetDir),
    });
}

export async function readAntigravityModelCatalog(callRpc) {
  const status = await callRpc(GET_USER_STATUS, {});
  return parseAntigravityModelCatalog(status);
}

function modelsFromStatus(configs, quotaDetails) {
  const quotas = quotaDetails?.quotas || quotaDetails || new Map();
  const models = new Map();
  const pct = (b) => (b && Number.isFinite(b.remainingFraction) ? Math.round(b.remainingFraction * 100) : null);
  for (const config of configs) {
    const id = config?.modelId;
    const rawLabel = typeof config.label === "string" ? config.label.trim() : "";
    const label = rawLabel && rawLabel.length <= 100 && /^[\p{L}\p{N} ._()+-]+$/u.test(rawLabel) ? rawLabel : id;
    const quota = findAntigravityModelQuota(quotas, label, id);
    const detail = findAntigravityModelQuotaDetail(quotaDetails, label, id);
    const hasWindowMeta = Boolean(detail && (detail.weekly || detail.fiveHour || detail.daily));
    models.set(id, {
      id,
      label,
      provider: "antigravity",
      quotaPct: quota ? Math.round(quota.remainingFraction * 100) : null,
      ...(hasWindowMeta ? {
        weeklyQuotaPct: pct(detail.weekly),
        fiveHourQuotaPct: pct(detail.fiveHour),
        dailyQuotaPct: pct(detail.daily),
        limitingWindow: detail.limitingWindow || null,
        quotaGroupName: detail.groupName || "",
      } : {}),
    });
  }
  return Array.from(models.values());
}

export function createAntigravityDesktopCatalog({
  daemonDir = DEFAULT_DAEMON_DIR,
  includeQuota = true,
} = {}) {
  let inFlight;
  const targetDir = expandUserPath(String(daemonDir || DEFAULT_DAEMON_DIR)) || DEFAULT_DAEMON_DIR;
  async function collect() {
    const daemon = await resolveDaemon(targetDir);
    if (!daemon) return [];
    const callRpc = (rpcPath, body, timeoutMs = 3000) =>
      callDesktopRpc(daemon, rpcPath, body, timeoutMs, {
        onConnectionError: () => invalidateAntigravityDaemonCache(targetDir),
      });
    const empty = { quotas: new Map(), modelDetails: new Map(), groups: [], hasDailyWindow: false, windows: [] };
    const [status, quotaDetails] = await Promise.all([
      daemon.prefetchedStatus
        ? Promise.resolve(parseAntigravityModelCatalog(daemon.prefetchedStatus))
        : readAntigravityModelCatalog(callRpc).catch(() => ({ configs: [] })),
      includeQuota ? readAntigravityQuotaDetails(callRpc).catch(() => empty) : Promise.resolve(empty),
    ]);
    return modelsFromStatus(status.configs, quotaDetails);
  }
  return function listAntigravityModels() {
    if (!inFlight) inFlight = collect().finally(() => { inFlight = null; });
    return inFlight;
  };
}

function parseStepTimeMs(raw, fallback = Date.now()) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function isWaitingTrajectoryStep(step) {
  const status = String(step?.status || "").replace(/^CORTEX_STEP_STATUS_/, "");
  return (
    status === "WAITING" ||
    ((status === "RUNNING" || status === "PENDING") &&
      step?.requestedInteraction &&
      typeof step.requestedInteraction === "object" &&
      Object.keys(step.requestedInteraction).length > 0)
  );
}

export async function readCascadeTrajectorySteps(callRpc, cascadeId, stepOffset = 0, timeoutMs = 4000) {
  const response = await callRpc(
    GET_CASCADE_TRAJECTORY_STEPS,
    { cascadeId, ...(stepOffset > 0 ? { stepOffset } : {}) },
    timeoutMs
  );
  if (!Array.isArray(response?.steps)) {
    throw new Error("Antigravity did not return a trajectory snapshot");
  }
  return response.steps;
}

const CONFIRM_INTERACTION_VARIANTS = Object.freeze([
  "runCommand",
  "deploy",
  "openBrowserUrl",
  "runExtensionCode",
  "executeBrowserJavascript",
  "captureBrowserScreenshot",
  "clickBrowserPixel",
  "browserAction",
  "openBrowserSetup",
  "confirmBrowserSetup",
  "sendCommandInput",
]);

export function extractStepInteraction(
  conversationId,
  trajectoryId,
  stepIndex,
  step,
  { runId = "", turnId = "", source = "observer" } = {}
) {
  const nativeStep = step?.metadata?.sourceTrajectoryStepInfo;
  trajectoryId = String(nativeStep?.trajectoryId || trajectoryId || "");
  const nativeIndex = Number(nativeStep?.stepIndex);
  if (nativeStep?.stepIndex != null && Number.isSafeInteger(nativeIndex) && nativeIndex >= 0) {
    stepIndex = nativeIndex;
  }
  const nativeRequest = step?.requestedInteraction;
  const req =
    nativeRequest && typeof nativeRequest === "object" && Object.keys(nativeRequest).length > 0
      ? nativeRequest
      : isWaitingTrajectoryStep(step) && !step?.completedInteractions?.length
      ? step?.askQuestion
        ? { askQuestion: step.askQuestion }
        : step?.elicitation
        ? { elicitation: step.elicitation }
        : step?.runCommand
        ? { runCommand: step.runCommand }
        : null
      : null;
  if (!req || typeof req !== "object") return null;

  const executionId = String(step?.metadata?.executionId || "");
  const requestId =
    "antigravity:" +
    conversationId +
    ":" +
    encodeURIComponent(trajectoryId) +
    ":" +
    String(stepIndex) +
    (executionId ? ":" + encodeURIComponent(executionId) : "");
  const createdAtMs = parseStepTimeMs(step?.metadata?.createdAt || step?.metadata?.startedAt, Date.now());
  const effectiveTurnId = turnId || runId;

  if (req.askQuestion && typeof req.askQuestion === "object") {
    const rawQs = Array.isArray(req.askQuestion.questions) ? req.askQuestion.questions : [];
    const rawQuestions = rawQs.map((q, idx) => {
      const multiSelect = Boolean(q?.isMultiSelect || q?.multiSelect);
      const options = Array.isArray(q?.options)
        ? q.options
            .map((o, optionIndex) => {
              const id = String(typeof o === "object" ? o?.id ?? o?.value ?? optionIndex : optionIndex);
              const label = String(typeof o === "string" ? o : o?.text || o?.label || "").trim();
              return {
                id,
                value: id,
                label,
                description: String(typeof o === "object" ? o?.description || "" : ""),
              };
            })
            .filter((o) => o.label)
        : [];
      return {
        id: "q" + (idx + 1),
        header: rawQs.length > 1 ? "Question " + (idx + 1) : "Antigravity Question",
        question: String(q?.question || q?.title || ""),
        options,
        multiSelect,
        isMultiSelect: multiSelect,
        allowFreeform: true,
        isOther: true,
        isSecret: false,
      };
    });

    const normalized = normalizeInteraction({
      requestId,
      rawRequestId: stepIndex,
      harness: "antigravity",
      sessionId: conversationId,
      runId,
      turnId: effectiveTurnId,
      method: "requestedInteraction.askQuestion",
      kind: "user_input",
      title: "Antigravity Question",
      message: rawQuestions.map((q) => q.question).filter(Boolean).join("\n"),
      questions: rawQuestions,
      schema: null,
      actions: [
        { id: "submit", label: "Submit", style: "primary" },
        { id: "cancel", label: "Cancel", style: "secondary" },
      ],
      details: { trajectoryId, stepIndex },
      isBlocking: true,
      source,
      createdAtMs,
    });

    normalized.questions = normalized.questions.map((q, qIdx) => {
      const srcQ = rawQuestions[qIdx];
      return {
        ...q,
        isMultiSelect: Boolean(q.multiSelect || srcQ?.isMultiSelect),
        options: q.options.map((opt, optIdx) => ({
          ...opt,
          id: String(srcQ?.options?.[optIdx]?.id ?? opt.value ?? optIdx),
        })),
      };
    });

    return {
      interaction: normalized,
      meta: {
        variant: "askQuestion",
        conversationId,
        trajectoryId,
        stepIndex,
        spec: req.askQuestion,
      },
    };
  }

  if (req.elicitation && typeof req.elicitation === "object") {
    const spec = req.elicitation;
    let schema = null;
    if (spec.requestedSchemaJson || spec.requestedSchema) {
      try {
        schema =
          spec.requestedSchema && typeof spec.requestedSchema === "object"
            ? spec.requestedSchema
            : JSON.parse(String(spec.requestedSchemaJson));
      } catch {}
    }
    if (!schema || typeof schema !== "object" || !schema.properties) {
      schema = {
        type: "object",
        properties: { answer: { type: "string", title: "Your response" } },
        required: ["answer"],
      };
    }
    return {
      interaction: normalizeInteraction({
        requestId,
        rawRequestId: stepIndex,
        harness: "antigravity",
        sessionId: conversationId,
        runId,
        turnId: effectiveTurnId,
        method: "requestedInteraction.elicitation",
        kind: "form_elicitation",
        title: spec.serverName ? `Antigravity Form · ${spec.serverName}` : "Antigravity Form",
        message: String(spec.message || "Provide the requested information to continue."),
        questions: [],
        schema,
        actions: [
          { id: "accept", label: "Submit", style: "primary" },
          { id: "decline", label: "Decline", style: "danger" },
          { id: "cancel", label: "Cancel", style: "secondary" },
        ],
        details: {
          trajectoryId,
          stepIndex,
          serverName: spec.serverName || "",
          mode: spec.mode || "form",
          url: spec.url || "",
        },
        isBlocking: true,
        source,
        createdAtMs,
      }),
      meta: {
        variant: "elicitation",
        conversationId,
        trajectoryId,
        stepIndex,
        spec,
      },
    };
  }

  if (req.permission && typeof req.permission === "object") {
    const spec = req.permission;
    const resObj = spec.resource || {};
    const actionName = String(resObj.action || "action");
    const target = String(resObj.target || "");
    const desc = String(spec.actionDescription || "").trim();
    const labelSummary = toPlainPreview(desc || actionName, 64) || "Permission";
    return {
      interaction: normalizeInteraction({
        requestId,
        rawRequestId: stepIndex,
        harness: "antigravity",
        sessionId: conversationId,
        runId,
        turnId: effectiveTurnId,
        method: "requestedInteraction.permission",
        kind: "approval",
        title: `Antigravity Permission · ${labelSummary}`,
        message: desc || `${actionName}${target ? `: ${target}` : ""}`,
        questions: [],
        schema: null,
        actions: [
          { id: "accept", label: "Allow Once", style: "primary" },
          { id: "acceptForSession", label: "Allow for Conversation", style: "secondary" },
          { id: "acceptGlobal", label: "Allow Globally", style: "secondary" },
          { id: "decline", label: "Decline", style: "danger" },
        ],
        details: {
          trajectoryId,
          stepIndex,
          action: actionName,
          command: target,
          shellName: spec.shellName || "",
          suggestedPersistPattern: spec.suggestedPersistPattern || "",
        },
        isBlocking: true,
        source,
        createdAtMs,
      }),
      meta: {
        variant: "permission",
        conversationId,
        trajectoryId,
        stepIndex,
        spec,
      },
    };
  }

  if (req.filePermission && typeof req.filePermission === "object") {
    const spec = req.filePermission;
    const absolutePathUri = String(spec.absolutePathUri || "").trim();
    let displayPath = absolutePathUri;
    if (displayPath.startsWith("file://")) {
      try {
        displayPath = decodeURIComponent(displayPath.slice(7));
      } catch {
        displayPath = displayPath.slice(7);
      }
    }
    const blockReason = String(spec.blockReason || "").trim();
    const isDirectory = Boolean(spec.isDirectory);
    const pathLabel = toPlainPreview(displayPath || (isDirectory ? "directory access" : "file access"), 64);
    return {
      interaction: normalizeInteraction({
        requestId,
        rawRequestId: stepIndex,
        harness: "antigravity",
        sessionId: conversationId,
        runId,
        turnId: effectiveTurnId,
        method: "requestedInteraction.filePermission",
        kind: "approval",
        title: `Antigravity File Permission · ${pathLabel}`,
        message: displayPath
          ? blockReason
            ? `${displayPath} (${blockReason})`
            : displayPath
          : blockReason || "Requested access outside workspace.",
        questions: [],
        schema: null,
        actions: [
          { id: "accept", label: "Allow Once", style: "primary" },
          { id: "acceptForSession", label: "Allow for Conversation", style: "secondary" },
          { id: "acceptGlobal", label: "Allow Globally", style: "secondary" },
          { id: "decline", label: "Decline", style: "danger" },
        ],
        details: {
          trajectoryId,
          stepIndex,
          absolutePathUri,
          path: displayPath,
          isDirectory,
          blockReason,
        },
        isBlocking: true,
        source,
        createdAtMs,
      }),
      meta: {
        variant: "filePermission",
        conversationId,
        trajectoryId,
        stepIndex,
        spec,
        absolutePathUri,
      },
    };
  }

  const matchedKey = CONFIRM_INTERACTION_VARIANTS.find((k) => req[k] && typeof req[k] === "object");
  if (!matchedKey) return null;
  const spec = req[matchedKey] || {};
  const cmdLine =
    spec.proposedCommandLine ||
    spec.commandLine ||
    step?.generic?.args?.CommandLine ||
    step?.runCommand?.commandLine ||
    spec.url ||
    "";
  const summary =
    step?.generic?.args?.toolSummary ||
    spec.description ||
    spec.message ||
    cmdLine ||
    matchedKey;
  return {
    interaction: normalizeInteraction({
      requestId,
      rawRequestId: stepIndex,
      harness: "antigravity",
      sessionId: conversationId,
      runId,
      turnId: effectiveTurnId,
      method: `requestedInteraction.${matchedKey}`,
      kind: "approval",
      title: `Antigravity Action · ${toPlainPreview(summary, 64) || matchedKey}`,
      message: String(summary),
      questions: [],
      schema: null,
      actions: [
        { id: "accept", label: "Allow", style: "primary" },
        { id: "decline", label: "Decline", style: "danger" },
      ],
      details: {
        trajectoryId,
        stepIndex,
        variant: matchedKey,
        command: String(cmdLine || ""),
      },
      isBlocking: true,
      source,
      createdAtMs,
    }),
    meta: {
      variant: matchedKey,
      conversationId,
      trajectoryId,
      stepIndex,
      spec,
      proposedCommandLine: String(cmdLine || ""),
    },
  };
}

function extractAnswerListForQuestion(rawAnswers, questionId, idx) {
  if (!rawAnswers) return [];
  const entry =
    typeof rawAnswers === "object" && !Array.isArray(rawAnswers)
      ? rawAnswers[questionId] ?? rawAnswers["q" + (idx + 1)] ?? rawAnswers[String(idx)]
      : idx === 0
      ? rawAnswers
      : null;
  if (entry == null) return [];
  if (Array.isArray(entry)) return entry.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (typeof entry === "object" && Array.isArray(entry.answers)) {
    return entry.answers.map((x) => String(x ?? "").trim()).filter(Boolean);
  }
  const s = typeof entry === "string" || typeof entry === "number" ? String(entry).trim() : "";
  return s ? [s] : [];
}

export function buildCascadeUserInteractionPayload(meta, interaction, body = {}) {
  const cascadeInteraction = {
    trajectoryId: meta?.trajectoryId || "",
    stepIndex: meta?.stepIndex,
  };

  if (meta?.variant === "permission") {
    const decision = String(body?.decision || body?.action || "accept").trim();
    const action = meta.spec?.resource?.action || "";
    const pat = meta.spec?.suggestedPersistPattern || meta.spec?.resource?.target || "";
    const persistGrants = action && pat ? { allow: [`${action}(${pat})`] } : null;
    if (decision === "decline" || decision === "cancel" || decision === "deny" || decision === "reject") {
      cascadeInteraction.permission = {
        allow: false,
        scope: "PERMISSION_SCOPE_ONCE",
      };
    } else if (decision === "acceptGlobal" || decision === "allow_global") {
      cascadeInteraction.permission = {
        allow: true,
        scope: "PERMISSION_SCOPE_GLOBAL",
        ...(persistGrants ? { persistGrants } : {}),
      };
    } else if (decision === "acceptForSession" || decision === "allow_always") {
      cascadeInteraction.permission = {
        allow: true,
        scope: "PERMISSION_SCOPE_CONVERSATION",
        ...(persistGrants ? { persistGrants } : {}),
      };
    } else {
      cascadeInteraction.permission = {
        allow: true,
        scope: "PERMISSION_SCOPE_ONCE",
      };
    }
  } else if (meta?.variant === "filePermission") {
    const decision = String(body?.decision || body?.action || "accept").trim();
    const absolutePathUri = String(
      body?.absolutePathUri || meta.absolutePathUri || meta.spec?.absolutePathUri || ""
    ).trim();
    const denied =
      decision === "decline" || decision === "cancel" || decision === "deny" || decision === "reject";
    const scope = denied
      ? "PERMISSION_SCOPE_ONCE"
      : decision === "acceptGlobal" || decision === "allow_global"
      ? "PERMISSION_SCOPE_GLOBAL"
      : decision === "acceptForSession" || decision === "allow_always"
      ? "PERMISSION_SCOPE_CONVERSATION"
      : "PERMISSION_SCOPE_ONCE";
    cascadeInteraction.filePermission = {
      allow: !denied,
      scope,
      ...(absolutePathUri ? { absolutePathUri } : {}),
    };
  } else if (meta?.variant === "askQuestion") {
    const act = String(body?.action || "submit").toLowerCase();
    if (act === "cancel" || act === "dismiss") {
      cascadeInteraction.askQuestion = { cancelled: true, responses: [] };
    } else {
      const rawAnswers = body?.answers !== undefined ? body.answers : body?.answer;
      const rawQs = Array.isArray(meta.spec?.questions) ? meta.spec.questions : [];
      const responses = rawQs.map((q, idx) => {
        const qId = interaction?.questions?.[idx]?.id || `q${idx + 1}`;
        const ansList = [...new Set(extractAnswerListForQuestion(rawAnswers, qId, idx))];
        const multiSelect = Boolean(q?.isMultiSelect || q?.multiSelect);
        if (!multiSelect && ansList.length > 1) {
          throw Object.assign(
            new Error("Only one option or freeform response can be submitted for this question."),
            { statusCode: 400 }
          );
        }
        const opts = Array.isArray(q?.options) ? q.options : [];
        const selectedOptionIds = [];
        const writeIns = [];
        for (const a of ansList) {
          const byId = opts.findIndex((o, optionIndex) => String(typeof o === "object" ? o?.id ?? optionIndex : optionIndex) === a);
          const matchedIdx =
            byId >= 0
              ? byId
              : opts.findIndex((o) => String(typeof o === "string" ? o : o?.text || o?.label || "") === a);
          if (matchedIdx >= 0) {
            const matchedOpt = opts[matchedIdx];
            selectedOptionIds.push(String(typeof matchedOpt === "object" ? matchedOpt?.id ?? matchedIdx : matchedIdx));
          } else {
            writeIns.push(a);
          }
        }
        return {
          question: String(q?.question || ""),
          options: opts,
          isMultiSelect: multiSelect,
          selectedOptionIds: [...new Set(selectedOptionIds)],
          writeInResponse: writeIns.join("\n"),
          skipped: ansList.length === 0,
        };
      });
      cascadeInteraction.askQuestion = { responses, cancelled: false };
    }
  } else if (meta?.variant === "elicitation") {
    const act = String(body?.action || body?.decision || "accept").toLowerCase();
    const mappedAction =
      act === "decline" || act === "deny" || act === "reject"
        ? "decline"
        : act === "cancel" || act === "dismiss"
        ? "cancel"
        : "accept";
    const rawContent =
      body?.content !== undefined
        ? body.content
        : body?.values !== undefined
        ? body.values
        : body?.formValues !== undefined
        ? body.formValues
        : {};
    if (mappedAction === "accept" && (rawContent === null || typeof rawContent !== "object" || Array.isArray(rawContent))) {
      throw Object.assign(new Error("Antigravity elicitation content must be an object."), { statusCode: 400 });
    }
    cascadeInteraction.elicitation = {
      action: mappedAction,
      ...(mappedAction === "accept" ? { contentJson: JSON.stringify(rawContent) } : {}),
    };
  } else {
    const decision = String(body?.decision || body?.action || "accept").trim();
    const confirm =
      decision !== "decline" &&
      decision !== "cancel" &&
      decision !== "deny" &&
      decision !== "reject";
    const variantKey = String(meta?.variant || "runCommand");
    cascadeInteraction[variantKey] = {
      confirm,
      ...(variantKey === "runCommand" && meta?.proposedCommandLine
        ? { proposedCommandLine: meta.proposedCommandLine, submittedCommandLine: meta.proposedCommandLine }
        : {}),
    };
  }

  return cascadeInteraction;
}

