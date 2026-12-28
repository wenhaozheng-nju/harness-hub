import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  GET_ALL_CASCADE_TRAJECTORIES,
  HANDLE_CASCADE_USER_INTERACTION,
  buildCascadeUserInteractionPayload,
  connectAntigravityDesktop,
  createAntigravityDesktopCatalog,
  discoverHub,
  extractStepInteraction,
  invalidateAntigravityDaemonCache,
  isWaitingTrajectoryStep,
  readAntigravityModelCatalog,
  readCascadeTrajectorySteps,
  resetAntigravityDaemonCacheForTests,
} from "../lib/antigravity-desktop.mjs";
import { activeAntigravityWorkerIds, isAntigravityNativeIdle } from "../lib/antigravity-swarm-status.mjs";
import { expandUserPath, samePath, stripWinVerbatimPrefix } from "../lib/platform.mjs";
import { openReadOnlyDb } from "../lib/db-utils.mjs";
import { sanitizeMessageText, sanitizeToolText, toPlainPreview } from "../lib/sanitize.mjs";
import { assertPathUnderRoots, canUseFullAccess, safeSessionId, scrubSecrets } from "../lib/security.mjs";

export {
  buildCascadeUserInteractionPayload,
  discoverHub,
  extractStepInteraction,
  invalidateAntigravityDaemonCache,
  resetAntigravityDaemonCacheForTests,
};

const CONVERSATION = "/product.v1.ConversationService/";
const LANGUAGE_SERVER = "/exa.language_server_pb.LanguageServerService/";
const AGY_PERMISSION_ENUMS = Object.freeze({
  default: "AGENT_PERMISSION_PRESET_DEFAULT",
  request_review: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  auto: "AGENT_PERMISSION_PRESET_AUTO",
  turbo: "AGENT_PERMISSION_PRESET_TURBO",
});
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_STEP_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_BYTES = 256 * 1024;
const MAX_SWARM_BYTES = 256 * 1024;
const POLL_INTERVAL_MS = 1500;
const OBSERVER_POLL_MS = 5000;
const IDLE_PROBE_TAIL_STEPS = 24;
const MAX_IDLE_PROBES_PER_POLL = 4;
const TURN_WATCH_MS = 15 * 60 * 1000;
const SWARM_WATCH_MS = 45 * 60 * 1000;

function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function unconfirmedTurn(message, statusCode, nativeSessionId) {
  return Object.assign(httpError(message, statusCode), { requiresNativeReview: true, nativeSessionId });
}

function nativeConversationIsRunning(conversation, workers, hasPendingWork) {
  return conversation?.state?.runState === "RUN_STATE_RUNNING" || Boolean(workers?.size || hasPendingWork);
}

async function readFileTail(filePath, root, limit, tail = false) {
  let handle;
  try {
    const confined = assertPathUnderRoots(filePath, [root]);
    handle = await fs.open(confined, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    const { size, uid } = stat;
    if (!stat.isFile() || (typeof process.getuid === "function" && uid !== process.getuid())) return "";
    if (!tail && size > limit) return "";
    const start = Math.max(0, size - limit);
    const buffer = Buffer.alloc(Math.min(limit, size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8", 0, bytesRead);
    if (!start) return text;
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

function workspaceFromSummary(summary) {
  const uri = summary?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
  if (typeof uri !== "string" || !uri.startsWith("file:")) return "";
  try {
    return stripWinVerbatimPrefix(fileURLToPath(uri));
  } catch {
    return "";
  }
}

function hasRawStepTruncation(raw) {
  if (typeof raw !== "string" || !raw) return false;
  return raw.includes("<truncated ") || raw.includes("The tool's output was truncated due to being too long");
}

function cleanAgyToolStepText(raw) {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^Created At:\s/i.test(line) &&
        !/^Completed At:\s/i.test(line) &&
        !/^The tool's output was truncated due to being too long\b/i.test(line) &&
        !/^Here is a preview with the middle of the output truncated:\s*$/i.test(line)
    );
  return sanitizeToolText(lines.join("\n"));
}

function messageFromStep(step) {
  const role = { USER_INPUT: "user", PLANNER_RESPONSE: "assistant", GENERIC: "tool" }[step.type];
  if (!role || typeof step.content !== "string") return null;
  const text = role === "tool" ? cleanAgyToolStepText(step.content) : sanitizeMessageText(step.content, { role });
  if (!text) return null;
  return {
    id: "antigravity-" + step.step_index,
    role,
    text,
    status: step.status === "ERROR" ? "error" : step.status && step.status !== "DONE" ? "running" : "completed",
    createdAtMs: Date.parse(step.created_at) || 0,
  };
}

function normalizeUserStepContent(content) {
  const raw = String(content || "").trim();
  const unwrapped = raw
    .replace(/^<USER_REQUEST>\s*/i, "")
    .replace(/\s*<\/USER_REQUEST>$/i, "")
    .trim();
  return sanitizeMessageText(unwrapped, { role: "user" }).trim() || unwrapped;
}

function publicTitle(text, fallback) {
  const cleaned = String(text || "").replace(/https?:\/\/[^\s<>"']+/gi, "[link]");
  return toPlainPreview(cleaned, 96) || fallback;
}

export function createAntigravityAdapter({
  config = {},
  discovery,
  interactions,
  home = expandUserPath(config.antigravityHome || "") || path.join(os.homedir(), ".gemini", "antigravity"),
  projectsDir = expandUserPath(config.antigravityProjectsDir || "") || path.join(path.dirname(home), "config", "projects"),
  connect = () => connectAntigravityDesktop(path.join(home, "daemon")),
  listDesktopModels = createAntigravityDesktopCatalog({
    daemonDir: path.join(home, "daemon"), includeQuota: Boolean(config.antigravityQuota),
  }),
  wait = delay,
  watchMs = TURN_WATCH_MS,
} = {}) {
  const sessions = new Map();
  const watchers = new Map();
  const busyIds = new Set();
  const steeringIds = new Set();
  const inputDelivery = new Map();
  const pendingInteractions = new Map();
  const resolvedStepSuppressions = new Set();
  const autoApprovedAttempts = new Map();
  const cascadeInteractionOperations = new Map();
  const observedIdleTrajectories = new Map();
  const observedRunningCascades = new Set();
  const trajectoryStepsUnsupportedIds = new Set();
  let snapshotRequest;
  let observerTimer = null;
  let observerInFlight = false;
  let observerShouldPoll = null;
  let observerDirectHandler = null;

  const emitInteraction = (event, turnEmit = null) => {
    try {
      interactions?.emit?.(event);
    } catch {}
    if (typeof observerDirectHandler === "function") {
      try {
        observerDirectHandler(event);
      } catch {}
    }
    if (typeof turnEmit === "function") {
      try {
        turnEmit(event);
      } catch {}
    }
  };

  function hasPendingInteractionForConversation(conversationId) {
    if (!conversationId) return false;
    for (const entry of pendingInteractions.values()) {
      if (entry.interaction.sessionId === conversationId) return true;
    }
    return false;
  }

  function watcherForConversation(id) {
    return [...watchers.values()].find((watcher) => watcher.sessionId === id);
  }

  function canSteerConversation(id, native, workers, hasPendingWork, watcher = watcherForConversation(id)) {
    return Boolean(native && nativeConversationIsRunning(native, workers, hasPendingWork) &&
      (!busyIds.has(id) || watcher) && !hasPendingInteractionForConversation(id) &&
      !interactions?.hasForSession?.("antigravity", id) && !interactions?.hasPendingForSession?.("antigravity", id));
  }

  async function readInputDelivery(id, steps) {
    const cache = inputDelivery.get(id) || new Map();
    const firstUnknown = steps.find((step) => step.type === "USER_INPUT" && step.step_index > 0 && !cache.has(step.step_index));
    if (!firstUnknown) return cache;
    const offset = firstUnknown.step_index;
    const nativeSteps = await getConnection().then((rpc) => readCascadeTrajectorySteps(rpc, id, offset, 2500)).catch(() => []);
    for (const [index, step] of nativeSteps.entries()) {
      if (step.userInput && step.status === "CORTEX_STEP_STATUS_DONE") {
        cache.set(offset + index, step.metadata?.isInterruptingStep === true);
      } else if (step && step.status === "CORTEX_STEP_STATUS_DONE" && !cache.has(offset + index)) {
        cache.set(offset + index, false);
      }
    }
    if (cache.size) {
      if (!inputDelivery.has(id) && inputDelivery.size >= 128) inputDelivery.delete(inputDelivery.keys().next().value);
      inputDelivery.set(id, cache);
    }
    return cache;
  }

  function hasOutstandingCascadeInteraction(conversationId) {
    if (!conversationId) return false;
    const prefix = `antigravity:${conversationId}:`;
    for (const reqId of pendingInteractions.keys()) {
      if (reqId.startsWith(prefix)) return true;
    }
    for (const reqId of resolvedStepSuppressions) {
      if (reqId.startsWith(prefix)) return true;
    }
    return false;
  }

  function rememberResolvedStepSuppression(requestId) {
    resolvedStepSuppressions.add(requestId);
    if (resolvedStepSuppressions.size > 300) {
      resolvedStepSuppressions.delete(resolvedStepSuppressions.values().next().value);
    }
  }

  function withCascadeInteractionOperation(conversationId, perform) {
    const operation = (cascadeInteractionOperations.get(conversationId) || Promise.resolve())
      .catch(() => {})
      .then(perform);
    cascadeInteractionOperations.set(conversationId, operation);
    return operation.finally(() => {
      if (cascadeInteractionOperations.get(conversationId) === operation) {
        cascadeInteractionOperations.delete(conversationId);
      }
    });
  }

  const allowFullAccess = () =>
    canUseFullAccess(config, {
      adapterOptIn:
        config.antigravityAllowFullAccess !== undefined
          ? config.antigravityAllowFullAccess === true
          : undefined,
    });

  function resolveRequestedPermission(rawMode, rawPermission) {
    const raw = String(rawPermission || rawMode || "").trim().toLowerCase();
    if (!raw || raw === "cascade" || raw === "swarm") return "";
    if (raw === "review") return "request_review";
    if (raw === "turbo") {
      if (!allowFullAccess()) {
        throw httpError("Antigravity turbo mode requires a loopback Hub or explicit host opt-in", 403);
      }
      return "turbo";
    }
    return Object.hasOwn(AGY_PERMISSION_ENUMS, raw) ? raw : "";
  }

  async function getConnection() {
    const callRpc = await connect();
    if (!callRpc) throw httpError("Antigravity desktop daemon is offline", 503);
    return callRpc;
  }

  async function readConversation(callRpc, id) {
    try {
      const result = await callRpc(CONVERSATION + "GetConversation", { conversationId: id });
      const conversation = result?.conversation || result;
      if (conversation?.id !== id) throw httpError("Antigravity conversation not found", 404);
      return conversation;
    } catch (error) {
      if (error?.statusCode === 404) throw httpError("Antigravity conversation not found", 404);
      throw httpError("Could not verify the native Antigravity conversation", 502);
    }
  }

  function chooseRicherStep(primary, secondary) {
    const pContent = String(primary?.content || "");
    const sContent = String(secondary?.content || "");
    const pTrunc = hasRawStepTruncation(pContent);
    const sTrunc = hasRawStepTruncation(sContent);
    if (pTrunc && !sTrunc) return secondary;
    if (!pTrunc && sTrunc) return primary;
    return sContent.length > pContent.length ? secondary : primary;
  }

  const agyTranscriptParseCache = new Map();
  const AGY_TRANSCRIPT_CACHE_MAX = 24;
  const agyRpcStepOverrideCache = new Map();
  const AGY_RPC_OVERRIDE_CACHE_MAX = 32;

  async function getAgyTranscriptStatSignature(logsDir) {
    const statPart = async (fp) => {
      try {
        const st = await fs.stat(fp);
        return st.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}` : "0";
      } catch {
        return "0";
      }
    };
    const [shortSig, fullSig] = await Promise.all([
      statPart(path.join(logsDir, "transcript.jsonl")),
      statPart(path.join(logsDir, "transcript_full.jsonl")),
    ]);
    if (shortSig === "0" && fullSig === "0") return "";
    return `${logsDir}|${shortSig}|${fullSig}`;
  }

  async function readTranscript(id) {
    const brain = path.join(home, "brain");
    const sysGen = path.join(brain, id, ".system_generated");
    const logsDir = path.join(sysGen, "logs");
    const statSig = await getAgyTranscriptStatSignature(logsDir);
    if (statSig) {
      const cached = agyTranscriptParseCache.get(statSig);
      if (cached) {
        agyTranscriptParseCache.delete(statSig);
        agyTranscriptParseCache.set(statSig, cached);
        return structuredClone(cached);
      }
    }
    const [fullText, shortText] = await Promise.all([
      readFileTail(path.join(logsDir, "transcript_full.jsonl"), brain, MAX_TRANSCRIPT_BYTES, true),
      readFileTail(path.join(logsDir, "transcript.jsonl"), brain, MAX_TRANSCRIPT_BYTES, true),
    ]);
    const steps = new Map();
    for (const text of [fullText, shortText]) {
      if (!text) continue;
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const step = JSON.parse(line);
          if (Number.isSafeInteger(step.step_index) && step.step_index >= 0) {
            const existing = steps.get(step.step_index);
            steps.set(step.step_index, existing ? chooseRicherStep(existing, step) : step);
          }
        } catch {
          // The desktop may be in the middle of appending one line.
        }
      }
    }
    const ordered = [...steps.values()].sort((a, b) => a.step_index - b.step_index);
    await Promise.all(
      ordered.map(async (step) => {
        if (step.type !== "GENERIC" || !hasRawStepTruncation(step.content)) return;
        const outputFile = path.join(sysGen, "steps", String(step.step_index), "output.txt");
        const fullToolOut = await readFileTail(outputFile, brain, MAX_STEP_OUTPUT_BYTES, true);
        if (fullToolOut.trim()) step.content = fullToolOut;
      })
    );
    if (statSig) {
      if (agyTranscriptParseCache.size >= AGY_TRANSCRIPT_CACHE_MAX) {
        const oldest = agyTranscriptParseCache.keys().next().value;
        if (oldest !== undefined) agyTranscriptParseCache.delete(oldest);
      }
      agyTranscriptParseCache.set(statSig, structuredClone(ordered));
    }
    return ordered;
  }

  async function readSwarm(id) {
    const brain = path.join(home, "brain");
    const file = path.join(brain, id, ".system_generated", "swarm", "members.json");
    const raw = await readFileTail(file, brain, MAX_SWARM_BYTES);
    let members;
    try { members = raw ? JSON.parse(raw)?.members : null; } catch { /* The manifest may be mid-write. */ }
    const db = await openNativeSummaryDb();
    try {
      const workers = activeAntigravityWorkerIds(db, id, members, safeSessionId, hasPendingInteractionForConversation);
      return workers.size || (members && typeof members === "object") ? workers : null;
    } finally {
      db?.close();
    }
  }

  async function openNativeSummaryDb() {
    const file = path.join(home, "conversation_summaries.db");
    try {
      const confined = assertPathUnderRoots(file, [home]);
      const stat = await fs.lstat(confined);
      if (!stat.isFile() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) return null;
      return openReadOnlyDb(confined, { timeout: 400 });
    } catch {
      return null;
    }
  }

  async function hasPendingNativeWork(id) {
    const db = await openNativeSummaryDb();
    if (!db) return false;
    try {
      const row = db.prepare(
        "SELECT not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?"
      ).get(id);
      return Boolean(row?.not_fully_idle && !row.killed);
    } catch {
      return false; // Older desktop versions may only expose the RPC and transcript.
    } finally {
      db?.close();
    }
  }

  function buildSummary(id, native = {}, steps = []) {
    const prior = sessions.get(id);
    const running =
      [...watchers.values()].some((watcher) => watcher.sessionId === id) ||
      hasPendingInteractionForConversation(id) ||
      (native.status
        ? !isAntigravityNativeIdle(native.status)
        : Boolean(prior?.status === "running"));
    const raw = steps.at(-1)?.content || native.summary || prior?.preview;
    return {
      id,
      nativeSessionId: id,
      nativeClient: "antigravity",
      nativeResumeMode: "shared",
      harness: "antigravity",
      title: publicTitle(native.title || prior?.title || native.summary, "Antigravity conversation"),
      preview: toPlainPreview(raw, 140),
      cwd: prior?.cwd || workspaceFromSummary(native),
      status: running ? "running" : "idle",
      model: [...steps].reverse().find((step) => typeof step.model === "string")?.model || prior?.model || "",
      createdAtMs: Date.parse(native.createdTime) || prior?.createdAtMs || 0,
      updatedAtMs: Date.parse(native.lastModifiedTime) || prior?.updatedAtMs || 0,
    };
  }

  async function listNativeConversations() {
    if (!snapshotRequest) {
      snapshotRequest = getConnection()
        .then((callRpc) => callRpc(GET_ALL_CASCADE_TRAJECTORIES, {}))
        .then((response) => response?.trajectorySummaries || {})
        .catch(() => ({}))
        .finally(() => { snapshotRequest = null; });
    }
    return snapshotRequest;
  }

  function listPendingInteractions({ sessionId = "" } = {}) {
    const cleanFilter = sessionId ? String(sessionId).trim() : "";
    const out = [];
    for (const entry of pendingInteractions.values()) {
      if (cleanFilter && entry.interaction.sessionId !== cleanFilter) continue;
      out.push(entry.interaction);
    }
    out.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
    return out;
  }

  function isConversationTurbo(liveSummary, explicitTurbo = false) {
    if (explicitTurbo) return true;
    const preset = String(
      liveSummary?.annotations?.permissionPreset || liveSummary?.permissionPreset || ""
    );
    return preset === AGY_PERMISSION_ENUMS.turbo;
  }

  async function readCascadeInteractions(
    callRpc,
    conversationId,
    {
      trajectoryId = "",
      runId = "",
      turnId = "",
      source = "observer",
      onEvent = null,
      liveSummary = null,
      stepOffset = 0,
      turboMode = false,
    } = {}
  ) {
    const preservePending = () => listPendingInteractions({ sessionId: conversationId });
    let steps;
    try {
      steps = await readCascadeTrajectorySteps(callRpc, conversationId, stepOffset);
    } catch (err) {
      if (err?.statusCode === 404) {
        trajectoryStepsUnsupportedIds.add(conversationId);
      }
      return preservePending();
    }

    if (stepOffset > 0) {
      if (!steps.some(isWaitingTrajectoryStep)) return preservePending();
      try {
        steps = await readCascadeTrajectorySteps(callRpc, conversationId, 0);
      } catch {
        return preservePending();
      }
    }

    const activeIds = new Set();
    const waitingIds = new Set();
    const currentList = [];
    const effectiveTurbo = allowFullAccess() && isConversationTurbo(liveSummary, turboMode);

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!isWaitingTrajectoryStep(step)) continue;
      if (!trajectoryId && !step?.metadata?.sourceTrajectoryStepInfo?.trajectoryId) {
        const summaries = await listNativeConversations();
        trajectoryId = String(summaries?.[conversationId]?.trajectoryId || "");
      }
      const built = extractStepInteraction(conversationId, trajectoryId, i, step, {
        runId,
        turnId,
        source,
      });
      if (!built) continue;
      const reqId = built.interaction.requestId;
      waitingIds.add(reqId);
      if (resolvedStepSuppressions.has(reqId)) continue;

      if (
        effectiveTurbo &&
        built.interaction.kind === "approval" &&
        built.meta?.variant !== "askQuestion" &&
        built.meta?.variant !== "elicitation"
      ) {
        const prevAttempt = autoApprovedAttempts.get(reqId) || { count: 0, lastAtMs: 0 };
        if (prevAttempt.count < 2) {
          const nextCount = prevAttempt.count + 1;
          autoApprovedAttempts.set(reqId, { count: nextCount, lastAtMs: Date.now() });
          try {
            const autoPayload = buildCascadeUserInteractionPayload(built.meta, built.interaction, {
              decision: "acceptForSession",
            });
            await callRpc(
              HANDLE_CASCADE_USER_INTERACTION,
              {
                cascadeId: conversationId,
                interaction: autoPayload,
              },
              5000
            );
            rememberResolvedStepSuppression(reqId);
            continue;
          } catch {
            if (nextCount < 2) continue;
          }
        }
      }

      activeIds.add(reqId);
      const prev = pendingInteractions.get(reqId);
      const interaction = prev
        ? {
            ...built.interaction,
            source: prev.interaction.source === "hub" || source === "hub" ? "hub" : "observer",
            runId: runId || prev.interaction.runId || "",
            turnId: turnId || runId || prev.interaction.turnId || "",
            createdAtMs: prev.interaction.createdAtMs,
            updatedAtMs: prev.interaction.updatedAtMs,
          }
        : built.interaction;
      const comparablePrev = prev ? { ...prev.interaction, updatedAtMs: 0 } : null;
      const comparableNext = { ...interaction, updatedAtMs: 0 };
      const changed = !prev || JSON.stringify(comparablePrev) !== JSON.stringify(comparableNext);
      if (changed && prev) interaction.updatedAtMs = Date.now();
      currentList.push(interaction);
      pendingInteractions.set(reqId, {
        interaction,
        meta: built.meta,
        onEvent: onEvent || prev?.onEvent || null,
        sending: prev?.sending || false,
      });
      if (changed) {
        emitInteraction(
          {
            type: "interaction.requested",
            harness: "antigravity",
            sessionId: conversationId,
            runId: interaction.runId,
            turnId: interaction.turnId,
            interaction,
          },
          onEvent
        );
      }
    }

    const attemptPrefix = `antigravity:${conversationId}:`;
    for (const key of Array.from(resolvedStepSuppressions)) {
      if (key.startsWith(attemptPrefix) && !waitingIds.has(key)) {
        resolvedStepSuppressions.delete(key);
      }
    }
    for (const key of Array.from(autoApprovedAttempts.keys())) {
      if (key.startsWith(attemptPrefix) && !waitingIds.has(key)) {
        autoApprovedAttempts.delete(key);
      }
    }
    if (autoApprovedAttempts.size > 300) {
      const cutoff = Date.now() - 10 * 60_000;
      for (const [key, val] of Array.from(autoApprovedAttempts.entries())) {
        if ((val?.lastAtMs || 0) < cutoff) autoApprovedAttempts.delete(key);
      }
    }

    for (const [reqId, entry] of Array.from(pendingInteractions.entries())) {
      if (entry.interaction.sessionId !== conversationId) continue;
      if (activeIds.has(reqId)) continue;
      pendingInteractions.delete(reqId);
      emitInteraction(
        {
          type: "interaction.resolved",
          harness: "antigravity",
          sessionId: conversationId,
          runId: entry.interaction.runId || runId,
          requestId: reqId,
          reason: "resolved",
        },
        onEvent || entry.onEvent
      );
    }

    return currentList;
  }

  function syncCascadeInteractions(callRpc, conversationId, options = {}) {
    if (!callRpc || !conversationId) return Promise.resolve([]);
    return withCascadeInteractionOperation(conversationId, () =>
      readCascadeInteractions(callRpc, conversationId, options)
    );
  }

  async function pollAllActiveAgyInteractions() {
    if (observerInFlight) return;
    observerInFlight = true;
    try {
      const callRpc = await connect();
      if (!callRpc) {
        observedRunningCascades.clear();
        return;
      }
      const allResp = await callRpc(GET_ALL_CASCADE_TRAJECTORIES, {}, 4000).catch(() => null);
      const summaries =
        allResp?.trajectorySummaries && typeof allResp.trajectorySummaries === "object"
          ? allResp.trajectorySummaries
          : {};

      const active = [];
      const idle = [];
      const nextRunning = new Set();

      for (const [rawCid, info] of Object.entries(summaries)) {
        let cid;
        try {
          cid = safeSessionId(rawCid);
        } catch {
          continue;
        }
        const status = String(info?.status || "");
        const isIdleStatus = !status || isAntigravityNativeIdle(status);
        if (!isIdleStatus) nextRunning.add(cid);
        if (hasOutstandingCascadeInteraction(cid) || !isIdleStatus) {
          active.push([cid, info]);
        } else if (info && !info.killed) {
          idle.push([cid, info]);
        }
      }
      observedRunningCascades.clear();
      for (const cid of nextRunning) observedRunningCascades.add(cid);

      idle.sort(
        (a, b) =>
          (Date.parse(b[1]?.lastModifiedTime) || 0) - (Date.parse(a[1]?.lastModifiedTime) || 0)
      );
      const now = Date.now();
      const idleProbes = idle
        .filter(([cid, info]) => {
          const fingerprint = JSON.stringify([
            info?.trajectoryId,
            info?.stepCount,
            info?.lastModifiedTime,
          ]);
          const prior = observedIdleTrajectories.get(cid);
          return prior?.fingerprint !== fingerprint || now - prior.at >= 90_000;
        })
        .slice(0, MAX_IDLE_PROBES_PER_POLL);

      for (const [cid, info] of idleProbes) {
        observedIdleTrajectories.set(cid, {
          fingerprint: JSON.stringify([
            info?.trajectoryId,
            info?.stepCount,
            info?.lastModifiedTime,
          ]),
          at: now,
        });
      }
      for (const cid of Array.from(observedIdleTrajectories.keys())) {
        if (!summaries[cid]) observedIdleTrajectories.delete(cid);
      }

      const targets = [
        ...active.map(([cid, info]) => [
          cid,
          info,
          hasOutstandingCascadeInteraction(cid) ? 0 : Math.max(0, (Number(info?.stepCount) || 0) - 32),
        ]),
        ...idleProbes.map(([cid, info]) => [
          cid,
          info,
          Math.max(0, (Number(info?.stepCount) || 0) - IDLE_PROBE_TAIL_STEPS),
        ]),
      ];

      for (let i = 0; i < targets.length; i += 4) {
        await Promise.allSettled(
          targets.slice(i, i + 4).map(([cid, info, stepOffset]) =>
            syncCascadeInteractions(callRpc, cid, {
              trajectoryId: String(info?.trajectoryId || ""),
              source: "observer",
              liveSummary: info,
              stepOffset,
            })
          )
        );
      }
    } catch {
      // Ignore transient desktop daemon unavailability.
    } finally {
      observerInFlight = false;
    }
  }

  async function listSessions({ search = "", limit = 80 } = {}) {
    const native = await listNativeConversations();
    const merged = new Map(sessions);
    for (const [id, summary] of Object.entries(native)) {
      try {
        safeSessionId(id);
        merged.set(id, buildSummary(id, summary));
      } catch {}
    }
    const query = String(search).trim().toLowerCase();
    const visible = [...merged.values()]
      .filter((session) => !query || [session.id, session.title, session.preview].some((value) => value.toLowerCase().includes(query)))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, Math.min(300, Math.max(1, Number(limit) || 80)));
    return Promise.all(visible.map(async (session) => {
      if (session.status === "running") return session;
      const workers = await readSwarm(session.id);
      return workers?.size ? { ...session, status: "running" } : session;
    }));
  }

  async function getSessionDetail(id, { limit = 2000 } = {}) {
    id = safeSessionId(id);
    const [native, steps, swarm, pending] = await Promise.all([
      getConnection().then((callRpc) => readConversation(callRpc, id)).catch(() => null),
      readTranscript(id),
      readSwarm(id),
      hasPendingNativeWork(id),
    ]);
    if (!native && !steps.length && !sessions.has(id)) throw httpError("Antigravity conversation not found", 404);
    let rpcCheckedAllTruncated = false;
    if (native && steps.length) {
      const liveTrajId = String(native?.trajectoryId || native?.metadata?.trajectoryId || "");
      let rpcCache = agyRpcStepOverrideCache.get(id);
      if (!rpcCache || (liveTrajId && rpcCache.trajectoryId && rpcCache.trajectoryId !== liveTrajId)) {
        rpcCache = { trajectoryId: liveTrajId, checkedStepIndices: new Set(), contentByStepIndex: new Map() };
        if (agyRpcStepOverrideCache.size >= AGY_RPC_OVERRIDE_CACHE_MAX && !agyRpcStepOverrideCache.has(id)) {
          const oldest = agyRpcStepOverrideCache.keys().next().value;
          if (oldest !== undefined) agyRpcStepOverrideCache.delete(oldest);
        }
        agyRpcStepOverrideCache.set(id, rpcCache);
      } else if (liveTrajId && !rpcCache.trajectoryId) {
        rpcCache.trajectoryId = liveTrajId;
      }
      if (rpcCache.contentByStepIndex.size > 0) {
        for (const step of steps) {
          const cachedContent = rpcCache.contentByStepIndex.get(step.step_index);
          if (cachedContent && (hasRawStepTruncation(step.content) || cachedContent.length > String(step.content || "").length)) {
            step.content = cachedContent;
          }
        }
      }
      let firstUncheckedTruncatedIdx = null;
      for (const step of steps) {
        if ((step.type === "USER_INPUT" || step.type === "PLANNER_RESPONSE") && hasRawStepTruncation(step.content)) {
          if (!rpcCache.checkedStepIndices.has(step.step_index)) {
            if (firstUncheckedTruncatedIdx === null || step.step_index < firstUncheckedTruncatedIdx) {
              firstUncheckedTruncatedIdx = step.step_index;
            }
          }
        }
      }
      if (firstUncheckedTruncatedIdx !== null) {
        const rpcOffset = Math.max(0, firstUncheckedTruncatedIdx);
        const rpcSteps = await getConnection()
          .then((callRpc) => readCascadeTrajectorySteps(callRpc, id, rpcOffset, 3000))
          .catch(() => []);
        if (rpcSteps.length > 0) {
          const byIdx = new Map(steps.map((s) => [s.step_index, s]));
          for (let i = 0; i < rpcSteps.length; i++) {
            const idx = rpcOffset + i;
            rpcCache.checkedStepIndices.add(idx);
            const rpcStep = rpcSteps[i];
            const target = byIdx.get(idx);
            if (!target || !hasRawStepTruncation(target.content)) continue;
            const rpcText = target.type === "USER_INPUT"
              ? String(rpcStep?.userInput?.items?.map((it) => it?.text || "").join("\n") || rpcStep?.userInput?.text || "").trim()
              : String(rpcStep?.plannerResponse?.modifiedResponse || rpcStep?.plannerResponse?.response || "").trim();
            if (rpcText && !hasRawStepTruncation(rpcText)) {
              target.content = rpcText;
              rpcCache.contentByStepIndex.set(idx, rpcText);
            }
          }
        }
      }
      rpcCheckedAllTruncated = !steps.some(
        (step) =>
          (step.type === "USER_INPUT" || step.type === "PLANNER_RESPONSE") &&
          hasRawStepTruncation(step.content) &&
          !rpcCache.checkedStepIndices.has(step.step_index)
      );
    }
    const summary = buildSummary(id, {
      status: swarm?.size || pending ? "RUN_STATE_RUNNING" : native?.state?.runState,
      summary: native?.state?.summary,
      title: native?.title || native?.metadata?.title,
      lastModifiedTime: native?.state?.updateTime,
      createdTime: native?.metadata?.createTime,
    }, steps);
    const active = watcherForConversation(id);
    const delivery = await readInputDelivery(id, steps);
    const allMessages = steps.map((step) => {
      const message = messageFromStep(step);
      return message?.role === "user" && delivery.get(step.step_index)
        ? { ...message, steering: true, delivery: "steering" } : message;
    }).filter(Boolean);
    const maxLimit = limit === Infinity || limit === 0 ? Infinity : Math.min(5000, Math.max(1, Number(limit) || 2000));
    return {
      session: {
        ...summary,
        stepCount: allMessages.length,
        totalMessageCount: allMessages.length,
      },
      messages: maxLimit === Infinity ? allMessages : allMessages.slice(-maxLimit),
      artifacts: [],
      canReply: Boolean(native),
      canSteer: canSteerConversation(id, native, swarm, pending, active),
      supportsSteer: true,
      activeTurnId: active?.turnId || null,
      ...(rpcCheckedAllTruncated ? { rpcCheckedAllTruncated: true } : {}),
    };
  }

  async function registeredProject(cwd) {
    if (!cwd) return "";
    const expandedCwd = expandUserPath(cwd);
    const resolved = expandedCwd ? stripWinVerbatimPrefix(await fs.realpath(expandedCwd).catch(() => "")) : "";
    if (!resolved) throw httpError("Antigravity workspace does not exist", 400);
    const files = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      try {
        const project = JSON.parse(await readFileTail(path.join(projectsDir, file.name), projectsDir, MAX_PROJECT_BYTES));
        if (project?.sidecar || !project?.id) continue;
        const resources = project.projectResources?.resources || [];
        for (const resource of resources) {
          const uri = resource?.gitFolder?.folderUri || resource?.folderUri;
          if (uri?.startsWith("file:")) {
            const resourceReal = stripWinVerbatimPrefix(await fs.realpath(fileURLToPath(uri)).catch(() => ""));
            if (resourceReal && samePath(resourceReal, resolved)) {
              return safeSessionId(project.id);
            }
          }
        }
      } catch {}
    }
    throw httpError("Register this workspace in Antigravity desktop before launching a Hub turn", 409);
  }

  async function selectModel(callRpc, model, reasoningEffort, creating) {
    const useDefault = !model || model === "default" || model === "auto";
    if (useDefault) {
      if (reasoningEffort) throw httpError("Choose an Antigravity model variant to set its reasoning level", 400);
      if (!creating) return null;
    }
    const catalog = await readAntigravityModelCatalog(callRpc).catch(() => ({ configs: [] }));
    if (useDefault) {
      const state = await readFileTail(path.join(home, "antigravity_state.pbtxt"), home, MAX_PROJECT_BYTES);
      const recent = state.match(/last_selected_agent_model:\s*([A-Za-z0-9_.-]+)/)?.[1];
      const desktopDefault = (name) => name && catalog.configs.find((entry) => entry.modelOrAlias?.model === name);
      return desktopDefault(recent) || desktopDefault(catalog.defaultModel) || null;
    }
    const requested = reasoningEffort ? model + "-" + reasoningEffort : model;
    const match = catalog.configs.find((entry) => entry.modelId === requested);
    if (!match?.modelOrAlias || typeof match.modelOrAlias !== "object") {
      throw httpError("Antigravity desktop did not advertise that model variant", 400);
    }
    return match;
  }

  async function startTurn({ runId = randomUUID(), sessionId, cwd, title, prompt, model, mode, agyPermission, reasoningEffort, onEvent } = {}) {
    const text = String(prompt || "").trim();
    if (!text) throw httpError("Prompt is required", 400);
    const requestedPermission = resolveRequestedPermission(mode, agyPermission);
    const callRpc = await getConnection();
    let id = sessionId ? safeSessionId(sessionId) : "";
    if (id && (busyIds.has(id) || steeringIds.has(id))) throw unconfirmedTurn("This Antigravity conversation already has a Hub turn", 409, id);
    if (id) busyIds.add(id);
    try {
      const selected = await selectModel(callRpc, model, reasoningEffort, !sessionId);
      const effectiveTitle = publicTitle(title || text, "Antigravity conversation");
      if (!id) {
        const projectId = await registeredProject(cwd);
        const response = await callRpc(CONVERSATION + "CreateConversation", {
          title: effectiveTitle,
          ...(selected ? { model: selected.modelId } : {}),
          ...(projectId ? { projectId } : {}),
        }, 12_000).catch(() => null);
        const nativeId = response?.conversation?.id || response?.id;
        if (!nativeId) throw httpError("Antigravity desktop did not confirm the new conversation", 502);
        id = safeSessionId(nativeId);
        if (busyIds.has(id) || steeringIds.has(id)) {
          // A duplicate ID must never release the other run's lock.
          id = "";
          throw httpError("Antigravity returned a conversation ID already in use", 409);
        }
        busyIds.add(id);
      }
      const baseline = (await readTranscript(id)).at(-1)?.step_index ?? -1;
      if (sessionId) {
        const [current, swarm, pending] = await Promise.all([
          readConversation(callRpc, id), readSwarm(id), hasPendingNativeWork(id),
        ]);
        if (
          current.state?.runState !== "RUN_STATE_IDLE" ||
          swarm?.size ||
          pending ||
          hasPendingInteractionForConversation(id)
        ) {
          throw unconfirmedTurn("This Antigravity conversation is active in the desktop app", 409, id);
        }
      }
      if (requestedPermission) {
        await callRpc(
          LANGUAGE_SERVER + "UpdateConversationAnnotations",
          {
            cascadeIds: [id],
            annotations: { permissionPreset: AGY_PERMISSION_ENUMS[requestedPermission] },
            mergeAnnotations: true,
          },
          5000
        );
      }
      const send = {
        cascadeId: id,
        items: [{ text }],
        ...(selected ? { cascadeConfig: { plannerConfig: { requestedModel: selected.modelOrAlias } } } : {}),
      };
      try {
        const accepted = await callRpc(LANGUAGE_SERVER + "SendUserCascadeMessage", send, 15_000);
        if (accepted?.error) throw new Error("Send failed");
      } catch {
        throw unconfirmedTurn("Antigravity desktop did not confirm the send. Check the native conversation before retrying.", 502, id);
      }
      const seenAt = Date.now();
      const session = {
        ...buildSummary(id),
        title: sessions.get(id)?.title || effectiveTitle,
        cwd: sessionId ? sessions.get(id)?.cwd || "" : stripWinVerbatimPrefix(cwd || ""),
        model: selected?.modelId || sessions.get(id)?.model || "",
        status: "running",
        createdAtMs: sessions.get(id)?.createdAtMs || seenAt,
        updatedAtMs: seenAt,
      };
      sessions.set(id, session);
      const turnId = "antigravity-" + randomUUID();
      const controller = new AbortController();
      const watcherEntry = { sessionId: id, turnId, controller, cancelled: false,
        steeringMessageIds: new Set(), steeringSteps: new Set() };
      watchers.set(runId, watcherEntry);
      const emit = (event) => onEvent?.({ ...event, harness: "antigravity", runId, sessionId: id, turnId });
      let deadline = Date.now() + watchMs;
      const swarmDeadline = Math.max(deadline, Date.now() + SWARM_WATCH_MS);
      const emitted = new Map();
      let lastAssistantText = "";
      try {
        emit({ type: "turn.started", canSteer: !hasPendingInteractionForConversation(id) });
        emit({ type: "session.updated", session });
        while (Date.now() < deadline) {
          await wait(POLL_INTERVAL_MS, undefined, { signal: controller.signal, ref: false }).catch((error) => {
            if (!controller.signal.aborted) throw error;
          });
          if (controller.signal.aborted) {
            if (watcherEntry.cancelled) {
              emit({ type: "turn.interrupted", reply: lastAssistantText });
              return { sessionId: id, turnId, reply: lastAssistantText, interrupted: true };
            }
            return { sessionId: id, turnId, detached: true };
          }
          const [current, rows, swarm] = await Promise.all([
            readConversation(callRpc, id).catch(() => null),
            readTranscript(id),
            readSwarm(id),
            trajectoryStepsUnsupportedIds.has(id)
              ? Promise.resolve([])
              : syncCascadeInteractions(callRpc, id, {
                  runId,
                  turnId,
                  source: "hub",
                  onEvent: emit,
                  turboMode: requestedPermission === "turbo",
                }),
          ]);
          const waitingOnInteraction = hasPendingInteractionForConversation(id);
          if (swarm) deadline = swarmDeadline;
          if (waitingOnInteraction) deadline = Math.max(deadline, Date.now() + watchMs);
          const steps = rows.filter((step) => step.step_index > baseline);
          if (steeringIds.has(id)) continue;
          const firstInput = steps.find((step) => step.type === "USER_INPUT");
          const firstUnclassifiedInput = steps.find((step) => step.type === "USER_INPUT" &&
            step !== firstInput && !watcherEntry.steeringSteps.has(step.step_index));
          if (watcherEntry.steeringMessageIds.size && firstUnclassifiedInput) {
            const offset = firstUnclassifiedInput.step_index;
            const nativeSteps = await readCascadeTrajectorySteps(callRpc, id, offset).catch(() => null);
            if (!nativeSteps?.length || steeringIds.has(id)) continue;
            for (const [index, step] of nativeSteps.entries()) {
              if (step.metadata?.isInterruptingStep === true &&
                  watcherEntry.steeringMessageIds.delete(step.userInput?.clientMessageId)) {
                watcherEntry.steeringSteps.add(offset + index);
              }
            }
          }
          const promptSteps = steps.filter(
            (step) =>
              step.type === "USER_INPUT" && !watcherEntry.steeringSteps.has(step.step_index) &&
              (String(step.content || "").trim() === text ||
                normalizeUserStepContent(step.content) === text)
          );
          if (promptSteps.length > 1) throw unconfirmedTurn("Identical native prompts make the Hub outcome ambiguous", 409, id);
          let anchor = promptSteps[0]?.step_index;
          if (anchor === undefined) {
            const wrappedSteps = steps.filter(
              (step) => step.type === "USER_INPUT" && !watcherEntry.steeringSteps.has(step.step_index) &&
                normalizeUserStepContent(step.content).includes(text)
            );
            if (wrappedSteps.length === 1) {
              anchor = wrappedSteps[0].step_index;
            } else if (
              steps.some((step) => step.type === "PLANNER_RESPONSE") &&
              !steps.some((step) => step.type === "USER_INPUT")
            ) {
              anchor = baseline;
            }
          }
          if (anchor === undefined) continue;
          const after = steps.filter((step) => step.step_index > anchor);
          const nextUser = after.find((step) =>
            (step.type === "USER_INPUT" && !watcherEntry.steeringSteps.has(step.step_index)) ||
            (step.type === "USER_INPUT_REENTRY" && !swarm)
          );
          const pending =
            current?.state?.runState === "RUN_STATE_IDLE" &&
            (waitingOnInteraction || swarm?.size || (await hasPendingNativeWork(id)));
          let latest;
          for (const step of after) {
            if (nextUser && step.step_index >= nextUser.step_index) break;
            if (watcherEntry.steeringSteps.has(step.step_index)) {
              latest = undefined;
              lastAssistantText = "";
            }
            if (step.type !== "PLANNER_RESPONSE") continue;
            const message = messageFromStep(step);
            if (message?.role !== "assistant") continue;
            latest = message;
            lastAssistantText = latest.text || lastAssistantText;
            if (emitted.get(message.id) === message.text + message.status) continue;
            emitted.set(message.id, message.text + message.status);
            emit({ type: message.status === "running" ? "message.created" : "message.completed", message });
          }
          if (latest?.status === "error") throw httpError("Antigravity reported an error for this response", 502);
          if (swarm && !nextUser) {
            const lastWake = after.findLast((step) => step.type === "USER_INPUT_REENTRY" ||
              (step.type === "SYSTEM_MESSAGE" && /^\[(?:board|Message)\]/m.test(step.content || "")));
            const latestStep = after.findLast((step) => step.type === "PLANNER_RESPONSE" && step.content);
            if (lastWake && (!latestStep || latestStep.step_index < lastWake.step_index)) continue;
          }
          if (nextUser || (current?.state?.runState === "RUN_STATE_IDLE" && !pending && !waitingOnInteraction)) {
            if (latest?.status !== "completed") {
              if (nextUser) throw unconfirmedTurn("Native input continued before the Hub result could be confirmed", 409, id);
              continue;
            }
            emit({ type: "turn.completed", reply: latest.text });
            return { sessionId: id, turnId, reply: latest.text };
          }
        }
        throw unconfirmedTurn("Antigravity outcome is unconfirmed. Follow the active conversation in desktop.", 504, id);
      } finally {
        watchers.delete(runId);
        const cached = sessions.get(id);
        if (cached) {
          sessions.set(id, {
            ...cached,
            status: hasPendingInteractionForConversation(id) ? "running" : "idle",
            updatedAtMs: Date.now(),
          });
        }
      }
    } finally {
      if (id) busyIds.delete(id);
    }
  }

  async function steerTurn({ sessionId, expectedTurnId, prompt, inputImages = [] } = {}) {
    const id = safeSessionId(sessionId);
    const text = String(prompt || "").trim();
    if (inputImages.length) throw httpError("Antigravity steering accepts text only", 415);
    if (!text) throw httpError("Prompt is required", 400);
    if (steeringIds.has(id)) throw httpError("Another steering message is being sent to this Antigravity session", 409);
    steeringIds.add(id);
    try {
      const watcher = watcherForConversation(id);
      if (expectedTurnId !== undefined && safeSessionId(expectedTurnId) !== watcher?.turnId) {
        throw Object.assign(httpError("The active Antigravity turn changed. Refresh the session and try again.", 409), {
          code: "ANTIGRAVITY_TURN_CHANGED",
        });
      }
      const callRpc = await getConnection();
      const [native, workers, pending] = await Promise.all([
        readConversation(callRpc, id), readSwarm(id), hasPendingNativeWork(id),
      ]);
      if (watcher !== watcherForConversation(id) || !canSteerConversation(id, native, workers, pending, watcher)) {
        throw Object.assign(httpError("No active Antigravity turn is available for steering", 409), {
          code: "ANTIGRAVITY_TURN_NOT_ACTIVE",
        });
      }
      const clientMessageId = randomUUID();
      watcher?.steeringMessageIds.add(clientMessageId);
      try {
        const accepted = await callRpc(LANGUAGE_SERVER + "SendUserCascadeMessage", {
          cascadeId: id,
          items: [{ text }],
          deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
          clientMessageId,
        }, 25_000);
        if (accepted?.error) throw new Error("Send failed");
      } catch (error) {
        throw unconfirmedTurn("Antigravity did not confirm the steering message. Check the native conversation before retrying.",
          error?.statusCode === 504 ? 504 : 502, id);
      }
      return { sessionId: id, ...(watcher ? { turnId: watcher.turnId } : {}), steered: true, delivery: "steering", clientMessageId };
    } finally {
      steeringIds.delete(id);
    }
  }

  async function respondToInteraction({ sessionId, requestId, interaction, body = {} } = {}) {
    const key = String(requestId || interaction?.requestId || "").trim();
    if (!key) {
      return { ok: false, statusCode: 400, error: "requestId is required." };
    }
    const entrySnapshot = pendingInteractions.get(key);
    const targetConversationId = String(
      entrySnapshot?.interaction?.sessionId || sessionId || interaction?.sessionId || ""
    ).trim();
    if (!entrySnapshot || !targetConversationId) {
      return {
        ok: false,
        statusCode: 404,
        notFound: true,
        error: "This interaction is no longer pending or was already resolved.",
      };
    }

    return withCascadeInteractionOperation(targetConversationId, async () => {
      const current = pendingInteractions.get(key);
      if (!current) {
        return {
          ok: false,
          statusCode: 404,
          notFound: true,
          error: "This interaction is no longer pending or was already resolved.",
        };
      }
      if (sessionId && String(sessionId).trim() !== current.interaction.sessionId) {
        return {
          ok: false,
          statusCode: 400,
          error: "Interaction does not belong to the requested session.",
        };
      }
      if (current.sending) {
        return {
          ok: false,
          statusCode: 409,
          error: "Interaction response is already in flight.",
        };
      }

      let payload;
      try {
        payload = buildCascadeUserInteractionPayload(current.meta, current.interaction, body);
      } catch (err) {
        return {
          ok: false,
          statusCode: err?.statusCode || 400,
          error: scrubSecrets(err?.message || String(err)),
        };
      }

      current.sending = true;
      try {
        const callRpc = await connect();
        if (!callRpc) {
          return {
            ok: false,
            statusCode: 503,
            error: "Antigravity desktop daemon is not reachable.",
          };
        }

        let steps;
        try {
          steps = await readCascadeTrajectorySteps(callRpc, current.interaction.sessionId, 0);
        } catch (err) {
          return {
            ok: false,
            statusCode: 502,
            error: `Failed to verify live Antigravity trajectory step: ${scrubSecrets(err?.message || String(err))}`,
          };
        }

        const matchingEntries = [];
        for (let idx = 0; idx < steps.length; idx++) {
          const item = steps[idx];
          const rawNativeIdx = item?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
          const effectiveIdx =
            rawNativeIdx != null && Number.isSafeInteger(Number(rawNativeIdx)) && Number(rawNativeIdx) >= 0
              ? Number(rawNativeIdx)
              : idx;
          if (effectiveIdx === current.meta.stepIndex) {
            matchingEntries.push({ step: item, arrayIndex: idx });
          }
        }
        const matched =
          matchingEntries.find(
            (entry) =>
              String(entry.step?.metadata?.sourceTrajectoryStepInfo?.trajectoryId || "") ===
              current.meta.trajectoryId
          ) || matchingEntries[0] || null;
        const step = matched?.step;
        if (!isWaitingTrajectoryStep(step)) {
          pendingInteractions.delete(key);
          emitInteraction(
            {
              type: "interaction.resolved",
              harness: "antigravity",
              sessionId: current.interaction.sessionId,
              runId: current.interaction.runId,
              requestId: key,
              reason: "resolved",
            },
            current.onEvent
          );
          return {
            ok: false,
            statusCode: 404,
            notFound: true,
            error: "This interaction was already resolved in Antigravity.",
          };
        }

        let fallbackTrajectoryId = current.meta.trajectoryId;
        if (!step?.metadata?.sourceTrajectoryStepInfo?.trajectoryId) {
          const allResp = await callRpc(GET_ALL_CASCADE_TRAJECTORIES, {}, 4000).catch(() => null);
          const liveTid = String(
            allResp?.trajectorySummaries?.[current.interaction.sessionId]?.trajectoryId || ""
          ).trim();
          if (liveTid) fallbackTrajectoryId = liveTid;
        }

        const candidate = extractStepInteraction(
          current.interaction.sessionId,
          fallbackTrajectoryId,
          matched.arrayIndex,
          step,
          {
            runId: current.interaction.runId,
            turnId: current.interaction.turnId,
            source: current.interaction.source,
          }
        );
        if (
          !candidate ||
          candidate.interaction.requestId !== key ||
          candidate.meta.variant !== current.meta.variant
        ) {
          pendingInteractions.delete(key);
          emitInteraction(
            {
              type: "interaction.resolved",
              harness: "antigravity",
              sessionId: current.interaction.sessionId,
              runId: current.interaction.runId,
              requestId: key,
              reason: "superseded",
            },
            current.onEvent
          );
          return {
            ok: false,
            statusCode: 404,
            notFound: true,
            error: "Antigravity changed the active step prompt; refresh before responding.",
          };
        }

        try {
          payload = buildCascadeUserInteractionPayload(candidate.meta, candidate.interaction, body);
        } catch (err) {
          return {
            ok: false,
            statusCode: err?.statusCode || 400,
            error: scrubSecrets(err?.message || String(err)),
          };
        }

        await callRpc(
          HANDLE_CASCADE_USER_INTERACTION,
          {
            cascadeId: current.interaction.sessionId,
            interaction: payload,
          },
          10_000
        );

        rememberResolvedStepSuppression(key);
        pendingInteractions.delete(key);
        emitInteraction(
          {
            type: "interaction.resolved",
            harness: "antigravity",
            sessionId: current.interaction.sessionId,
            runId: current.interaction.runId,
            requestId: key,
            reason: "responded",
          },
          current.onEvent
        );
        return { ok: true, response: payload };
      } catch (err) {
        return {
          ok: false,
          statusCode: err?.statusCode || 502,
          error: scrubSecrets(err?.message || String(err)),
        };
      } finally {
        const latest = pendingInteractions.get(key);
        if (latest) latest.sending = false;
      }
    });
  }

  function startObserver(optionsOrHandler = {}) {
    if (process.env.HARNESS_HUB_DISABLE_AGY_OBSERVER === "1") return;
    if (typeof optionsOrHandler === "function") {
      observerDirectHandler = optionsOrHandler;
    } else if (optionsOrHandler && typeof optionsOrHandler === "object") {
      if (typeof optionsOrHandler.shouldPoll === "function") {
        observerShouldPoll = optionsOrHandler.shouldPoll;
      }
      if (typeof optionsOrHandler.onInteraction === "function") {
        observerDirectHandler = optionsOrHandler.onInteraction;
      }
    }
    if (observerTimer) return;
    const poll = () => {
      if (typeof observerShouldPoll === "function" && !observerShouldPoll()) return;
      void pollAllActiveAgyInteractions();
    };
    const intervalMs = Math.max(100, Number(config.antigravityObserverPollMs) || OBSERVER_POLL_MS);
    observerTimer = setInterval(poll, intervalMs);
    observerTimer.unref?.();
    poll();
  }

  function stopObserver() {
    if (observerTimer) {
      clearInterval(observerTimer);
      observerTimer = null;
    }
    observerDirectHandler = null;
    observerShouldPoll = null;
  }

  async function ensureObservingThread(sessionId) {
    if (!sessionId) return [];
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return [];
    }
    try {
      const callRpc = await connect();
      if (!callRpc) return [];
      const summaries = await listNativeConversations();
      const info = summaries?.[cleanId];
      return await syncCascadeInteractions(callRpc, cleanId, {
        trajectoryId: String(info?.trajectoryId || ""),
        source: "observer",
        liveSummary: info || null,
      });
    } catch {
      return [];
    }
  }

  function isSessionIdle(sessionId) {
    if (!sessionId) return true;
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return true;
    }
    if (busyIds.has(cleanId) || steeringIds.has(cleanId)) return false;
    if ([...watchers.values()].some((watcher) => watcher.sessionId === cleanId)) return false;
    if (hasPendingInteractionForConversation(cleanId)) return false;
    if (interactions?.hasPendingForSession?.("antigravity", cleanId)) return false;
    if (observedRunningCascades.has(cleanId)) return false;
    const cached = sessions.get(cleanId);
    if (cached?.status === "running") return false;
    return true;
  }

  async function isSessionActuallyIdle(sessionId) {
    if (!isSessionIdle(sessionId)) return false;
    let id;
    try { id = safeSessionId(sessionId); } catch { return true; }
    const [workers, pending] = await Promise.all([readSwarm(id), hasPendingNativeWork(id)]);
    return !workers?.size && !pending;
  }

  function getDescriptor() {
    const detected = discovery?.getSnapshot?.()?.localHarnesses?.find((item) => item.id === "antigravity");
    return {
      id: "antigravity",
      name: "Antigravity",
      category: "desktop",
      available: Boolean(detected?.available),
      running: Boolean(detected?.running),
      remote: false,
      safeModes: ["default", "request_review", "auto", ...(allowFullAccess() ? ["turbo"] : [])],
      defaultMode: "default",
      supportsStreaming: true,
      supportsSessions: true,
      supportsSteer: true,
    };
  }

  return {
    id: "antigravity",
    getDescriptor,
    hasActiveRun: (runId) => Boolean(runId && watchers.has(runId)),
    listModels: listDesktopModels,
    listSessions,
    getSessionDetail,
    startTurn,
    steerTurn,
    listPendingInteractions,
    respondToInteraction,
    startObserver,
    stopObserver,
    ensureObservingThread,
    isSessionIdle,
    isSessionActuallyIdle,
    async interruptTurn({ runId, sessionId, reason } = {}) {
      let watcher = runId ? watchers.get(runId) : null;
      if (!watcher && sessionId) {
        watcher = [...watchers.values()].find((entry) => entry.sessionId === sessionId) || null;
      }
      if (reason === "shutdown" && watcher) {
        watcher.controller.abort();
        return { ok: false, detached: true };
      }
      const targetSessionId = watcher?.sessionId || (sessionId ? safeSessionId(sessionId) : "");
      if (targetSessionId) {
        try {
          const callRpc = await getConnection();
          const workers = await readSwarm(targetSessionId);
          const results = await Promise.allSettled([targetSessionId, ...(workers || [])].map((cascadeId) =>
            callRpc(LANGUAGE_SERVER + "CancelCascadeInvocation", { cascadeId }, 4000)
          ));
          if (results.some((result) => result.status === "rejected")) {
            return { ok: false, error: "Could not stop all active Antigravity work. Check Antigravity desktop." };
          }
          if (watcher) {
            watcher.cancelled = true;
            watcher.controller.abort();
          }
          return { ok: true };
        } catch {
          // Daemon may not expose CancelCascadeInvocation; fall through safely.
        }
      }
      return { ok: false, error: "Stop this turn in Antigravity desktop." };
    },
    async deleteSession() {
      return { ok: false, error: "Delete the conversation in Antigravity desktop." };
    },
  };
}
