import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  connectAntigravityDesktop,
  createAntigravityDesktopCatalog,
  readAntigravityModelCatalog,
} from "../lib/antigravity-desktop.mjs";
import { expandUserPath, samePath, stripWinVerbatimPrefix } from "../lib/platform.mjs";
import { sanitizeMessageText, sanitizeToolText, toPlainPreview } from "../lib/sanitize.mjs";
import { assertPathUnderRoots, canUseFullAccess, safeSessionId } from "../lib/security.mjs";

const CONVERSATION = "/product.v1.ConversationService/";
const LANGUAGE_SERVER = "/exa.language_server_pb.LanguageServerService/";
const AGY_PERMISSION_ENUMS = Object.freeze({
  default: "AGENT_PERMISSION_PRESET_DEFAULT",
  request_review: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  auto: "AGENT_PERMISSION_PRESET_AUTO",
  turbo: "AGENT_PERMISSION_PRESET_TURBO",
});
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_PROJECT_BYTES = 256 * 1024;
const MAX_SWARM_BYTES = 256 * 1024;
const POLL_INTERVAL_MS = 1500;
const TURN_WATCH_MS = 15 * 60 * 1000;
const SWARM_WATCH_MS = 45 * 60 * 1000;

function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function unconfirmedTurn(message, statusCode, nativeSessionId) {
  return Object.assign(httpError(message, statusCode), { requiresNativeReview: true, nativeSessionId });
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

function messageFromStep(step) {
  const role = { USER_INPUT: "user", PLANNER_RESPONSE: "assistant", GENERIC: "tool" }[step.type];
  if (!role || typeof step.content !== "string") return null;
  const text = role === "tool" ? sanitizeToolText(step.content) : sanitizeMessageText(step.content, { role });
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
  let snapshotRequest;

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

  async function readTranscript(id) {
    const brain = path.join(home, "brain");
    const file = path.join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    const text = await readFileTail(file, brain, MAX_TRANSCRIPT_BYTES, true);
    const steps = new Map();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const step = JSON.parse(line);
        if (Number.isSafeInteger(step.step_index) && step.step_index >= 0) steps.set(step.step_index, step);
      } catch {
        // The desktop may be in the middle of appending one line.
      }
    }
    return [...steps.values()].sort((a, b) => a.step_index - b.step_index);
  }

  async function readSwarm(id) {
    const brain = path.join(home, "brain");
    const file = path.join(brain, id, ".system_generated", "swarm", "members.json");
    const raw = await readFileTail(file, brain, MAX_SWARM_BYTES);
    if (!raw) return null;
    try {
      const { members } = JSON.parse(raw);
      if (!members || typeof members !== "object") return null;
      const activeWorkers = new Set();
      for (const member of Object.values(members)) {
        if (member?.role !== "worker" || member.killed || member.desired_state === "KILLED" ||
            (member.phase || member.desired_state) !== "RUNNING") continue;
        try {
          const workerId = safeSessionId(member.conversation_id);
          if (workerId !== id) activeWorkers.add(workerId);
        } catch { /* Skip invalid desktop member IDs. */ }
      }
      return activeWorkers;
    } catch {
      return null; // The desktop may be in the middle of updating the manifest.
    }
  }

  async function hasPendingNativeWork(id) {
    const file = path.join(home, "conversation_summaries.db");
    let db;
    try {
      const confined = assertPathUnderRoots(file, [home]);
      const stat = await fs.lstat(confined);
      if (!stat.isFile() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) return false;
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(confined, { readOnly: true });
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
    const running = [...watchers.values()].some((watcher) => watcher.sessionId === id) || (native.status
      ? !["CASCADE_RUN_STATUS_IDLE", "RUN_STATE_IDLE"].includes(native.status)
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
        .then((callRpc) => callRpc(LANGUAGE_SERVER + "GetAllCascadeTrajectories", {}))
        .then((response) => response?.trajectorySummaries || {})
        .catch(() => ({}))
        .finally(() => { snapshotRequest = null; });
    }
    return snapshotRequest;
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
    return [...merged.values()]
      .filter((session) => !query || [session.id, session.title, session.preview].some((value) => value.toLowerCase().includes(query)))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, Math.min(300, Math.max(1, Number(limit) || 80)));
  }

  async function getSessionDetail(id, { limit = 160 } = {}) {
    id = safeSessionId(id);
    const [native, steps, swarm, pending] = await Promise.all([
      getConnection().then((callRpc) => readConversation(callRpc, id)).catch(() => null),
      readTranscript(id),
      readSwarm(id),
      hasPendingNativeWork(id),
    ]);
    if (!native && !steps.length && !sessions.has(id)) throw httpError("Antigravity conversation not found", 404);
    const summary = buildSummary(id, {
      status: swarm?.size || pending ? "RUN_STATE_RUNNING" : native?.state?.runState,
      summary: native?.state?.summary,
      title: native?.title || native?.metadata?.title,
      lastModifiedTime: native?.state?.updateTime,
      createdTime: native?.metadata?.createTime,
    }, steps);
    const active = [...watchers.values()].find((watcher) => watcher.sessionId === id);
    return {
      session: summary,
      messages: steps.map(messageFromStep).filter(Boolean).slice(-Math.min(500, Math.max(1, Number(limit) || 160))),
      artifacts: [],
      canReply: Boolean(native),
      activeTurnId: active?.turnId || null,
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
    if (id && busyIds.has(id)) throw unconfirmedTurn("This Antigravity conversation already has a Hub turn", 409, id);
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
        if (busyIds.has(id)) {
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
        if (current.state?.runState !== "RUN_STATE_IDLE" || swarm?.size || pending) {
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
      const watcherEntry = { sessionId: id, turnId, controller, cancelled: false };
      watchers.set(runId, watcherEntry);
      const emit = (event) => onEvent?.({ ...event, harness: "antigravity", runId, sessionId: id, turnId });
      let deadline = Date.now() + watchMs;
      const swarmDeadline = Math.max(deadline, Date.now() + SWARM_WATCH_MS);
      const emitted = new Map();
      let lastAssistantText = "";
      try {
        emit({ type: "turn.started" });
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
            readConversation(callRpc, id).catch(() => null), readTranscript(id), readSwarm(id),
          ]);
          if (swarm) deadline = swarmDeadline;
          const steps = rows.filter((step) => step.step_index > baseline);
          const promptSteps = steps.filter(
            (step) =>
              step.type === "USER_INPUT" &&
              (String(step.content || "").trim() === text ||
                normalizeUserStepContent(step.content) === text)
          );
          if (promptSteps.length > 1) throw unconfirmedTurn("Identical native prompts make the Hub outcome ambiguous", 409, id);
          let anchor = promptSteps[0]?.step_index;
          if (anchor === undefined) {
            const wrappedSteps = steps.filter(
              (step) => step.type === "USER_INPUT" && normalizeUserStepContent(step.content).includes(text)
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
            step.type === "USER_INPUT" || (step.type === "USER_INPUT_REENTRY" && !swarm)
          );
          const pending = current?.state?.runState === "RUN_STATE_IDLE" &&
            (swarm?.size || await hasPendingNativeWork(id));
          const ownMessages = after
            .filter((step) => !nextUser || step.step_index < nextUser.step_index)
            .map(messageFromStep)
            .filter((msg) => msg?.role === "assistant");
          for (const message of ownMessages) {
            lastAssistantText = message.text || lastAssistantText;
            if (emitted.get(message.id) === message.text + message.status) continue;
            emitted.set(message.id, message.text + message.status);
            emit({ type: message.status === "running" ? "message.created" : "message.completed", message });
          }
          const latest = ownMessages.at(-1);
          if (latest?.status === "error") throw httpError("Antigravity reported an error for this response", 502);
          if (swarm && !nextUser) {
            const lastWake = after.findLast((step) => step.type === "USER_INPUT_REENTRY" ||
              (step.type === "SYSTEM_MESSAGE" && /^\[(?:board|Message)\]/m.test(step.content || "")));
            const latestStep = after.findLast((step) => step.type === "PLANNER_RESPONSE" && step.content);
            if (lastWake && (!latestStep || latestStep.step_index < lastWake.step_index)) continue;
          }
          if (nextUser || (current?.state?.runState === "RUN_STATE_IDLE" && !pending)) {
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
          sessions.set(id, { ...cached, status: "idle", updatedAtMs: Date.now() });
        }
      }
    } finally {
      if (id) busyIds.delete(id);
    }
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
    };
  }

  return {
    id: "antigravity",
    getDescriptor,
    listModels: listDesktopModels,
    listSessions,
    getSessionDetail,
    startTurn,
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
