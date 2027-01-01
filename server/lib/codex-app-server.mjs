import crypto from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  canonicalizeExistingPath,
  expandUserPath,
  samePath,
  stripWinVerbatimPrefix,
} from "./platform.mjs";
import { sanitizeMessageText, toPlainPreview } from "./sanitize.mjs";
import { assertPathUnderRoots, safeSessionId, scrubSecrets } from "./security.mjs";
import { NATIVE_INPUT_IMAGE_PATHS } from "./input-images.mjs";
import {
  codexAsyncQuestion,
  codexAsyncQuestionInput,
  createCodexAsyncQuestions,
  readCodexAsyncQuestionReplies,
  sendCodexAsyncQuestionReply,
} from "./codex-async-questions.mjs";

const RPC_TIMEOUT_MS = 15_000;
const MAX_TURN_MS = 60 * 60 * 1000;
const MAX_PRE_START_EVENTS = 512;
const MAX_PRE_START_BYTES = 1024 * 1024;
const MAX_STREAM_TEXT = 256 * 1024;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_WATCHED_THREADS = 16;
const MAX_WATCH_MESSAGES = 40;
const MAX_RECENT_WATCH_THREADS = 8;
const RECENT_WATCH_TTL_MS = 2 * 60_000;
const MAX_WATCH_MESSAGE_TEXT = 64 * 1024;
const WATCH_RECONNECT_DELAYS = [1000, 5000, 20_000, 60_000];
export const CODEX_HANDOFF_CONFIG = Object.freeze({ thread_unload_delay_secs: 0 });

function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function unsubscribeThread(client, threadId) {
  return client.call("thread/unsubscribe", { threadId }, 2000).catch(() => null);
}

export function normalizeCodexCollaborationMode(value) {
  if (value === undefined) return "";
  const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!["plan", "default"].includes(mode)) throw httpError("Invalid Codex collaboration mode", 400);
  return mode;
}

function endpointFor(value) {
  const url = URL.parse(value);
  if (!url || url.protocol !== "ws:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.port || url.username || url.password || url.search || url.hash) {
    throw httpError("Codex App Server must be a loopback WebSocket URL with an explicit port", 503);
  }
  return url.href;
}

export const CODEX_INTERACTION_CAPABILITIES = Object.freeze({
  experimentalApi: true,
  mcpServerOpenaiFormElicitation: true,
});

async function connect(
  config,
  onNotification = () => {},
  {
    passive = false,
    onServerRequest = null,
    clientName = "harness-hub",
    clientTitle = "Harness Hub",
  } = {}
) {
  const endpoint = endpointFor(config.codexAppServerUrl);
  const headers = {};
  if (config.codexAppServerTokenFile) {
    let token;
    try {
      const tokenPath = expandUserPath(config.codexAppServerTokenFile);
      const file = await fs.open(tokenPath,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 4096 ||
          (process.platform !== "win32" && (stat.mode & 0o077))) throw new Error();
        const data = Buffer.alloc(4097);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        if (bytesRead > 4096) throw new Error();
        token = data.toString("utf8", 0, bytesRead).trim();
      } finally {
        await file.close();
      }
    } catch {
      throw httpError("Cannot read the private Codex App Server token file", 503);
    }
    if (!/^[\x21-\x7e]{1,2048}$/.test(token)) throw httpError("Invalid Codex App Server token file", 503);
    headers.Authorization = "Bearer " + token;
  }

  const ws = new WebSocket(endpoint, { headers });
  let nextId = 0;
  let closed = false;
  let notifyClose;
  const unexpectedClose = new Promise((resolve) => { notifyClose = resolve; });
  const pending = new Map();
  function isOpen() {
    return !closed && ws.readyState === WebSocket.OPEN;
  }
  function disconnect() {
    if (closed) return;
    closed = true;
    const err = Object.assign(httpError("Connection to Codex App Server closed", 503), { codexTransportClosed: true });
    notifyClose(err);
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
    ws.close();
  }
  function call(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    if (!isOpen()) {
      return Promise.reject(httpError("Codex App Server is unavailable", 503));
    }
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(httpError("Codex App Server request timed out: " + method, 504));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch {
        disconnect();
      }
    });
  }
  function sendResponse(id, result) {
    if (!isOpen()) return false;
    try {
      ws.send(JSON.stringify({ id, result }));
      return true;
    } catch {
      disconnect();
      return false;
    }
  }
  function sendError(id, code = -32601, message = "This Hub connection cannot answer interactive Codex requests.") {
    if (!isOpen()) return false;
    try {
      ws.send(JSON.stringify({ id, error: { code, message } }));
      return true;
    } catch {
      disconnect();
      return false;
    }
  }

  ws.addEventListener("close", disconnect);
  ws.addEventListener("error", disconnect);
  ws.addEventListener("message", ({ data }) => {
    if (typeof data !== "string" || data.length > MAX_MESSAGE_BYTES) return;
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message?.id !== undefined && message?.id !== null && typeof message.method === "string") {
      if (typeof onServerRequest === "function") {
        Promise.resolve()
          .then(() => onServerRequest(message, sendResponse, sendError))
          .then((handled) => {
            if (handled === false && !passive) {
              sendError(message.id, -32601, "This Hub connection cannot answer interactive Codex requests.");
            }
          })
          .catch(() => {
            if (!passive) {
              sendError(message.id, -32603, "Failed to process interactive Codex request.");
            }
          });
        return;
      }
      if (passive) return;
      // The daemon may ask even with the non-interactive approval policy. Fail the
      // request explicitly. Never grant permissions or invent a user response.
      sendError(message.id, -32601, "This Hub connection cannot answer interactive Codex requests.");
      return;
    }
    if (message?.id != null) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        const text = scrubSecrets(String(message.error.message || "Codex App Server rejected the request").slice(0, 1000));
        const status = /archived|active turn|already.*(active|running)|in progress/i.test(text) ? 409 :
          /not found|unknown thread|no rollout found|not loaded/i.test(text) ? 404 : 502;
        request.reject(Object.assign(httpError(text, status), { rpcCode: message.error.code, rpcRejection: true }));
      } else {
        request.resolve(message.result);
      }
    } else if (typeof message?.method === "string") {
      onNotification(message.method, message.params || {});
    }
  });

  let connectTimer;
  try {
    await Promise.race([
      new Promise((resolve) => ws.addEventListener("open", resolve, { once: true })),
      unexpectedClose.then((err) => { throw err; }),
      new Promise((_, reject) => {
        connectTimer = setTimeout(() => reject(httpError("Codex App Server connection timed out", 503)), 4000);
      }),
    ]);
    await call("initialize", {
      clientInfo: { name: clientName, title: clientTitle, version: "1.0.0" },
      capabilities: { ...CODEX_INTERACTION_CAPABILITIES },
    });
    ws.send(JSON.stringify({ method: "initialized" }));
    return { call, sendResponse, sendError, isOpen, close: disconnect, unexpectedClose };
  } catch (error) {
    disconnect();
    throw error;
  } finally {
    clearTimeout(connectTimer);
  }
}

function parseEpochMs(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function itemTimestampMs(item, turn, fallbackMs) {
  return (
    parseEpochMs(item?.createdAtMs ?? item?.createdAt ?? item?.created_at ?? item?.timestamp ?? item?.updatedAt) ||
    parseEpochMs(turn?.createdAtMs ?? turn?.createdAt ?? turn?.created_at ?? turn?.startedAt ?? turn?.completedAt ?? turn?.updatedAt) ||
    fallbackMs
  );
}

function isAsyncQuestionItem(item) {
  return item?.type === "agentMessage" && Boolean(item.id) && Array.isArray(item.questions) && item.questions.length > 0;
}

function itemAsyncReplies(item) {
  const content = item.type === "userMessage" ? item.content
    : item.type === "steeringUserMessage" && item.status === "accepted" ? item.input : null;
  const text = Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text).join("\n") : "";
  return readCodexAsyncQuestionReplies(text);
}

function asyncQuestionAnswers(turns) {
  const items = turns.flatMap((turn) => turn.items || []);
  const byItem = new Map(items.filter(isAsyncQuestionItem).map(({ id }) => [id, new Map()]));
  const replyIds = new Set();
  if (!byItem.size) return { byItem, replyIds };
  for (const item of items) {
    for (const { itemId, index, answer } of itemAsyncReplies(item)) {
      const answers = byItem.get(itemId);
      if (!answers) continue;
      answers.set(index, answer);
      replyIds.add(item.id);
    }
  }
  return { byItem, replyIds };
}

function messageFromItem(item, createdAtMs, status = "completed", answers = null) {
  let role;
  let rawText;
  let localImagePaths;
  if (item.type === "userMessage") {
    role = "user";
    rawText = Array.isArray(item.content)
      ? item.content.filter((part) => part?.type === "text").map((part) => part.text).join("\n") : "";
    if (Array.isArray(item.content)) {
      const paths = item.content
        .filter((part) => part?.type === "localImage" && typeof part.path === "string" && part.path)
        .map((part) => part.path);
      if (paths.length) localImagePaths = paths;
    }
  } else if (item.type === "agentMessage") {
    role = "assistant";
    rawText = item.text;
    if (isAsyncQuestionItem(item)) {
      const rows = item.questions.flatMap((question, index) => [
        `${index + 1}. ${question.title || question.question || ""}`,
        ...(Array.isArray(question.options) ? question.options : []).map((option) => `   - **${option}**`),
        ...(answers?.has(index) ? [`   - Answer: ${answers.get(index)}`] : []),
      ]);
      return { id: item.id, role, phase: "interaction", isInteractionPrompt: true,
        text: sanitizeMessageText(["**Interactive Question**", ...rows].join("\n"), { role }), status, createdAtMs };
    }
  } else if (item.type === "commandExecution" || item.type === "mcpToolCall" || item.type === "fileChange") {
    role = "tool";
    rawText = item.command || item.tool || item.type;
  } else {
    return null;
  }
  if (typeof item.id !== "string" || typeof rawText !== "string") return null;
  const msg = { id: item.id, role, text: sanitizeMessageText(rawText, { role }), status, createdAtMs };
  if (role === "assistant" && (item.phase === "commentary" || item.phase === "final_answer")) msg.phase = item.phase;
  if (localImagePaths) msg[NATIVE_INPUT_IMAGE_PATHS] = localImagePaths;
  return msg;
}

function nativeStatus(thread) {
  const latest = thread.turns?.at(-1);
  if (latest?.status === "inProgress") return "running";
  if (thread.status?.type === "active" || thread.activeTurnId) return "running";
  if (latest?.status === "failed" || thread.status?.type === "systemError") return "error";
  return thread.archived ? "archived" : "idle";
}

function nativeActiveTurnId(thread) {
  return thread.activeTurnId || thread.turns?.findLast((turn) => turn.status === "inProgress")?.id || null;
}

function codexInput(prompt, inputImages) {
  const input = prompt ? [{ type: "text", text: prompt, text_elements: [] }] : [];
  for (const { filePath } of inputImages) input.push({ type: "localImage", path: filePath });
  return input;
}

function sessionFromThread(thread, previous = {}) {
  const id = safeSessionId(thread.id);
  return {
    ...previous,
    id,
    harness: "codex",
    title: toPlainPreview(thread.name || previous.title || thread.preview, 80) || "Codex " + id.slice(0, 12),
    nativeTitle: toPlainPreview(thread.name, 80),
    preview: toPlainPreview(thread.preview || previous.preview, 140),
    cwd: stripWinVerbatimPrefix(thread.cwd || previous.cwd || ""),
    model: thread.model || previous.model || "",
    ...(thread.reasoningEffort || previous.reasoningEffort
      ? { reasoningEffort: thread.reasoningEffort || previous.reasoningEffort } : {}),
    status: nativeStatus(thread),
    createdAtMs: Number(thread.createdAt) * 1000 || previous.createdAtMs || Date.now(),
    updatedAtMs: Number(thread.updatedAt) * 1000 || previous.updatedAtMs || Date.now(),
    nativeSessionId: id,
    nativeClient: "codex",
    nativeResumeMode: "shared",
    ...(thread.archived ? { archived: true } : {}),
  };
}

export function sessionFromCodexThread(thread, previous = {}) {
  return sessionFromThread(thread, previous);
}

export function createCodexAppServer({
  config,
  resolveNativeId,
  readArchived,
  connectClient = connect,
  onServerRequest = null,
  onServerNotification = null,
  onClientClosed = null,
  getObservedSessions = null,
  onInteraction = () => {},
  allowFullAccess = false,
}) {
  const activeByThread = new Map();
  const activeByRun = new Map();
  const pendingThreads = new Set();
  const watchedThreads = new Map();
  const recentWatchTails = new Map();
  const answerTurns = new Map();
  const asyncQuestions = createCodexAsyncQuestions(onInteraction);

  function publishAsyncQuestion(threadId, turnId, item, answers, createdAtMs) {
    const existing = asyncQuestions.get(threadId);
    const firstSeenAtMs = existing?.turnId === turnId && existing.details.itemId === item.id
      ? existing.createdAtMs : createdAtMs;
    return asyncQuestions.sync(threadId, codexAsyncQuestion({ sessionId: threadId, turnId,
      itemId: item.id, questions: item.questions, answered: answers, createdAtMs: firstSeenAtMs }));
  }

  function reconcileAsyncQuestion(thread, answers, live = null) {
    if (thread.archived) return asyncQuestions.sync(thread.id, null);
    const activeTurnId = live?.turnId || nativeActiveTurnId(thread);
    if (live?.asyncQuestion && !live.recovering && live.turnId === activeTurnId) {
      const { item, createdAtMs } = live.asyncQuestion;
      return publishAsyncQuestion(thread.id, activeTurnId, item, answers.get(item.id) || new Map(), createdAtMs);
    }
    const turn = thread.turns?.findLast((entry) => entry.items?.some(isAsyncQuestionItem));
    if (!turn || (activeTurnId ? turn.id !== activeTurnId
      : thread.status?.type === "active" || turn.status !== "completed")) {
      return asyncQuestions.sync(thread.id, null);
    }
    const item = turn.items.findLast(isAsyncQuestionItem);
    return publishAsyncQuestion(thread.id, turn.id, item, answers.get(item.id) || new Map(),
      itemTimestampMs(item, turn, Number(thread.createdAt) * 1000 || 1));
  }

  async function respondToAsyncQuestion({ sessionId, requestId, body }) {
    const expired = { ok: false, notFound: true, statusCode: 404, error: "Codex question was already answered or changed." };
    const threadId = await resolveNativeId(sessionId);
    const previous = asyncQuestions.get(threadId);
    if (previous?.requestId !== requestId || await readArchived(threadId)) return expired;
    let client;
    let resumeAttempted = false;
    let admittedTurnId = "";
    let earlyTerminalTurnId = "";
    let retentionTimer;
    let closed = false;
    const release = (reason = "turn_ended") => {
      if (closed) return;
      closed = true;
      clearTimeout(retentionTimer);
      if (answerTurns.get(threadId) === release) answerTurns.delete(threadId);
      try { onClientClosed?.(client, { threadId, turnId: admittedTurnId, reason }); }
      finally { client.close(); }
    };
    client = await connectClient(config, (method, params) => {
      if (!resumeAttempted || (params.threadId && params.threadId !== threadId)) return;
      if (method === "turn/completed") {
        const terminalTurnId = params.turn?.id;
        if (terminalTurnId === admittedTurnId || !admittedTurnId) earlyTerminalTurnId = terminalTurnId;
        if (terminalTurnId && terminalTurnId === admittedTurnId) {
          onServerNotification?.(method, params, { threadId, turnId: admittedTurnId });
          if (params.turn.status !== "completed" && asyncQuestions.get(threadId)?.turnId === admittedTurnId) {
            asyncQuestions.sync(threadId, null);
          }
          release();
        }
      } else if (method === "serverRequest/resolved") {
        onServerNotification?.(method, params, { threadId, turnId: admittedTurnId });
      } else if (method === "item/completed" && params.turnId && (!admittedTurnId || params.turnId === admittedTurnId) &&
          isAsyncQuestionItem(params.item)) {
        publishAsyncQuestion(threadId, params.turnId, params.item, new Map(), itemTimestampMs(params.item, null, Date.now()));
      }
    }, {
      passive: true,
      onServerRequest: onServerRequest ? (message, sendResponse, sendError) => {
        const requestThreadId = message.params?.threadId;
        if (!resumeAttempted || (requestThreadId && requestThreadId !== threadId)) return false;
        return onServerRequest(message, sendResponse, { client, fallbackThreadId: threadId,
          turnId: admittedTurnId, source: "observer", sendError });
      } : undefined,
    });
    try {
      const thread = await readThread(client, threadId);
      const { byItem } = asyncQuestionAnswers(thread.turns || []);
      const interaction = reconcileAsyncQuestion(thread, byItem, activeByThread.get(threadId));
      if (interaction?.requestId !== requestId) return expired;
      if (interaction !== previous) return { ok: false, statusCode: 409, error: "Review the updated Codex question before replying." };
      const input = codexAsyncQuestionInput(interaction, body || {});
      if (!input) return { ok: false, statusCode: 400, error: "Answer each pending Codex question." };
      const turnId = await sendCodexAsyncQuestionReply(client.call, interaction, input, async (id) => {
        resumeAttempted = true;
        const resumed = await client.call("thread/resume", { threadId: id, excludeTurns: true, config: CODEX_HANDOFF_CONFIG });
        if (resumed?.sandbox?.type === "dangerFullAccess" && !allowFullAccess) {
          throw httpError("Codex full access is disabled for this Hub connection.", 403);
        }
        return resumed;
      });
      if (!turnId) return { ok: false, statusCode: 409, error: "Codex's active turn changed. Refresh and retry." };
      if (resumeAttempted && turnId !== earlyTerminalTurnId) {
        // The App Server interrupts a new round when its writer disconnects before completion.
        admittedTurnId = turnId;
        answerTurns.set(threadId, release);
        retentionTimer = setTimeout(() => release("turn_timeout"), MAX_TURN_MS);
        retentionTimer.unref?.();
        void client.unexpectedClose.then(() => release("socket_closed"));
      }
      asyncQuestions.markAccepted(interaction);
      return { ok: true, requestId, sessionId: threadId, response: { turnId } };
    } finally {
      if (!admittedTurnId) release();
    }
  }

  function closeAnswerTurns() {
    for (const release of answerTurns.values()) release("shutdown");
  }

  function requireWorkspace(cwd) {
    const cleaned = stripWinVerbatimPrefix(expandUserPath(typeof cwd === "string" ? cwd : ""));
    if (!cleaned || !path.isAbsolute(cleaned)) throw httpError("Codex session has no valid workspace", 409);
    return config.allowedRoots?.length ? assertPathUnderRoots(cleaned, config.allowedRoots) : canonicalizeExistingPath(cleaned);
  }

  function isWorkspaceAllowed(cwd) {
    if (!cwd) return !config.allowedRoots?.length;
    try {
      requireWorkspace(cwd);
      return true;
    } catch {
      return false;
    }
  }

  function hasActiveTurn(threadId) {
    return Boolean(threadId && (pendingThreads.has(threadId) || activeByThread.has(threadId) || answerTurns.has(threadId)));
  }

  function connectObserver({ onNotification, onServerRequest: handleRequest } = {}) {
    return connectClient(config, onNotification, {
      passive: true,
      onServerRequest: handleRequest,
      clientName: "harness-hub-observer",
      clientTitle: "Harness Hub Observer",
    });
  }

  async function readThread(client, threadId, includeTurns = true) {
    let result;
    let pageTurns = false;
    try {
      result = await client.call("thread/read", { threadId, includeTurns });
    } catch (error) {
      if (!includeTurns || ![-32601, -32602].includes(error.rpcCode) || !/list.turns|turns.list/i.test(error.message)) throw error;
      result = await client.call("thread/read", { threadId, includeTurns: false });
      pageTurns = true;
    }
    const thread = result?.thread;
    if (thread?.id !== threadId) throw httpError("Codex session not found", 404);
    requireWorkspace(thread.cwd);
    if (pageTurns) {
      const page = await client.call("thread/turns/list", { threadId, limit: 200, itemsView: "full" });
      return { ...thread, turns: Array.isArray(page?.data) ? [...page.data].reverse() : [] };
    }
    return thread;
  }

  function watchSession(id, notify) {
    let disposable = null;
    let stopped = false;
    void Promise.resolve().then(() => resolveNativeId(id)).then((threadId) => {
      if (stopped) return;
      let watch = watchedThreads.get(threadId);
      if (!watch && watchedThreads.size >= MAX_WATCHED_THREADS) return;
      if (!watch) {
        watch = {
          threadId,
          listeners: new Set(),
          messages: new Map(),
          turnId: null,
          client: null,
          stopped: false,
          ready: false,
        };
        watchedThreads.set(threadId, watch);
        void runWatch(watch);
      }
      const listener = () => notify();
      watch.listeners.add(listener);
      disposable = () => {
        watch.listeners.delete(listener);
        if (watch.listeners.size) return;
        watch.stopped = true;
        clearTimeout(watch.notifyTimer);
        clearTimeout(watch.reconnectTimer);
        watch.client?.close();
        watchedThreads.delete(threadId);
        if (watch.turnId && watch.messages.size) {
          recentWatchTails.delete(threadId);
          recentWatchTails.set(threadId, {
            turnId: watch.turnId, messages: watch.messages, expiresAt: Date.now() + RECENT_WATCH_TTL_MS,
          });
          if (recentWatchTails.size > MAX_RECENT_WATCH_THREADS) {
            recentWatchTails.delete(recentWatchTails.keys().next().value);
          }
        }
      };
    }).catch(() => {});
    return () => {
      stopped = true;
      disposable?.();
    };
  }

  function scheduleWatchNotice(watch) {
    if (watch.stopped || watch.notifyTimer) return;
    watch.notifyTimer = setTimeout(() => {
      watch.notifyTimer = null;
      for (const listener of watch.listeners) {
        try { listener(); } catch { /* An SSE client may have closed. */ }
      }
    }, 350);
    watch.notifyTimer.unref?.();
  }

  function recordWatchEvent(watch, method, params) {
    if (watch.stopped || !watch.ready || params.threadId !== watch.threadId) return;
    const turnId = params.turnId || params.turn?.id;
    if (method === "turn/started" && turnId) {
      if (watch.turnId !== turnId) watch.messages.clear();
      watch.turnId = turnId;
    } else if (method === "turn/completed" && turnId === watch.turnId) {
      for (const message of watch.messages.values()) message.status = "completed";
    } else if (["item/started", "item/completed", "item/agentMessage/delta"].includes(method)) {
      if (!turnId || (watch.turnId && turnId !== watch.turnId)) return;
      watch.turnId = turnId;
      let message;
      if (method === "item/agentMessage/delta" && typeof params.delta === "string" && typeof params.itemId === "string") {
        const previous = watch.messages.get(params.itemId);
        message = {
          id: params.itemId, role: "assistant", status: "running",
          text: ((previous?.text || "") + params.delta).slice(0, MAX_WATCH_MESSAGE_TEXT),
          createdAtMs: previous?.createdAtMs || Date.now(),
          ...(previous?.phase ? { phase: previous.phase } : {}),
        };
      } else if (params.item) {
        message = messageFromItem(params.item, Date.now(), method === "item/started" ? "running" : "completed");
        if (message) {
          const previous = watch.messages.get(message.id);
          message.text = (message.text || previous?.text || "").slice(0, MAX_WATCH_MESSAGE_TEXT);
          if (!message.phase && previous?.phase) message.phase = previous.phase;
        }
      }
      if (message) {
        watch.messages.set(message.id, message);
        while (watch.messages.size > MAX_WATCH_MESSAGES) watch.messages.delete(watch.messages.keys().next().value);
      }
    } else if (!["thread/status/changed", "thread/name/updated", "thread/settings/updated", "turn/completed"].includes(method)) {
      return;
    }
    scheduleWatchNotice(watch);
  }

  async function runWatch(watch, attempt = 0) {
    let client;
    let subscribed = false;
    let shouldSubscribe = false;
    let subscription = Promise.resolve();
    const followTurn = (active) => {
      if (active === shouldSubscribe) return subscription;
      shouldSubscribe = active;
      subscription = subscription.then(async () => {
        if (watch.stopped || !client || client.isOpen?.() === false) return;
        if (shouldSubscribe && !subscribed) {
          const params = { threadId: watch.threadId, config: CODEX_HANDOFF_CONFIG };
          const resumed = await client.call("thread/resume", { ...params, excludeTurns: true }).catch((err) => {
            if (err?.rpcCode === -32602 || /unknown field.*excludeTurns/i.test(err?.message || "")) {
              return client.call("thread/resume", params);
            }
            throw err;
          });
          subscribed = true;
          if (resumed?.thread?.status?.type === "idle") shouldSubscribe = false;
        }
        if (!shouldSubscribe && subscribed) {
          subscribed = false;
          await unsubscribeThread(client, watch.threadId);
        }
      }).catch(() => null);
      return subscription;
    };
    try {
      client = await connectClient(config, (method, params) => {
        recordWatchEvent(watch, method, params);
        if (!watch.ready || watch.stopped || params.threadId !== watch.threadId) return;
        if (method === "thread/status/changed") void followTurn(params.status?.type === "active");
        else if (method === "turn/started") void followTurn(true);
        else if (method === "turn/completed") void followTurn(false);
      }, { passive: true });
      if (watch.stopped) return;
      watch.client = client;
      if (await readArchived(watch.threadId)) return;
      const thread = await readThread(client, watch.threadId);
      if (watch.stopped) return;
      const currentTurn = nativeActiveTurnId(thread);
      if (currentTurn && watch.turnId !== currentTurn) watch.messages.clear();
      watch.turnId = currentTurn || watch.turnId;
      watch.ready = true;
      await followTurn(nativeStatus(thread) === "running");
      scheduleWatchNotice(watch);
      await client.unexpectedClose;
    } catch { /* An observation never retries a mutation. */ }
    finally {
      watch.ready = false;
      client?.close();
      watch.client = null;
    }
    if (watch.stopped || attempt >= WATCH_RECONNECT_DELAYS.length) return;
    scheduleWatchNotice(watch);
    watch.reconnectTimer = setTimeout(() => void runWatch(watch, attempt + 1), WATCH_RECONNECT_DELAYS[attempt]);
    watch.reconnectTimer.unref?.();
  }

  async function listSessions({ search = "", limit = 80 } = {}) {
    const client = await connectClient(config);
    try {
      const result = await client.call("thread/list", {
        limit: Math.min(200, Math.max(1, Number(limit) || 80)),
        archived: false,
        ...(search.trim() ? { searchTerm: search.trim().slice(0, 200) } : {}),
      });
      const sessions = new Map();
      for (const thread of Array.isArray(result?.data) ? result.data : []) {
        try {
          requireWorkspace(thread.cwd);
          const live = activeByThread.get(thread.id);
          const session = sessionFromThread(thread, live?.session);
          sessions.set(session.id, live ? { ...session, status: "running" } : session);
        } catch { /* Skip malformed or out-of-scope daemon records. */ }
      }
      const term = search.trim().toLowerCase();
      for (const { session } of activeByThread.values()) {
        if (!sessions.has(session.id) && (!term || [session.title, session.preview, session.cwd]
          .some((value) => String(value || "").toLowerCase().includes(term)))) sessions.set(session.id, { ...session });
      }
      for (const observed of getObservedSessions?.() || []) {
        if (!observed?.id || sessions.has(observed.id)) continue;
        if (!term || [observed.title, observed.preview, observed.cwd]
          .some((value) => String(value || "").toLowerCase().includes(term))) {
          sessions.set(observed.id, { ...observed });
        }
      }
      return [...sessions.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, limit);
    } finally { client.close(); }
  }

  async function getSessionDetail(id, { limit = 200, nativeTurnId } = {}) {
    const threadId = await resolveNativeId(id);
    const client = await connectClient(config);
    try {
      const thread = await readThread(client, threadId);
      const live = activeByThread.get(threadId);
      const watched = watchedThreads.get(threadId);
      const session = sessionFromThread(thread, live?.session);
      if (await readArchived(threadId)) {
        session.status = "archived";
        session.archived = true;
      } else if (live) {
        session.status = "running";
      }
      const { byItem: answers, replyIds } = asyncQuestionAnswers(thread.turns || []);
      if (session.archived) asyncQuestions.sync(threadId, null);
      else reconcileAsyncQuestion(thread, answers, live);
      const messages = new Map();
      const lastTurns = (thread.turns || []).slice(-Math.max(1, Math.min(200, Number(limit) || 200)));
      const totalItems = lastTurns.reduce(
        (sum, turn) => sum + (Array.isArray(turn.items) ? turn.items.length : 0),
        0
      );
      const baseFallbackMs =
        Number(session.createdAtMs || 0) ||
        Math.max(1, Number(session.updatedAtMs || Date.now()) - totalItems * 10);
      let seqIdx = 0;
      let lastTs = 0;
      for (const turn of lastTurns) {
        for (const item of turn.items || []) {
          const rawTs = itemTimestampMs(item, turn, baseFallbackMs + seqIdx * 10);
          const ts = rawTs > lastTs ? rawTs : lastTs + 1;
          lastTs = ts;
          seqIdx++;
          const message = replyIds.has(item.id) ? null : messageFromItem(item, ts, "completed", answers.get(item.id));
          if (message) messages.set(message.id, { ...message, turnId: turn.id });
        }
      }
      const recent = recentWatchTails.get(threadId);
      const activeTurnId = live?.turnId || nativeActiveTurnId(thread);
      const currentTurnId = activeTurnId || lastTurns.at(-1)?.id;
      const recentMatches = recent && !session.archived && Date.now() < recent.expiresAt && recent.turnId === currentTurnId;
      if (recent && !recentMatches) recentWatchTails.delete(threadId);
      const stream = live || (watched?.messages.size ? watched : null) || (recentMatches ? recent : null);
      for (const message of stream?.messages.values() || []) {
        const history = messages.get(message.id);
        if (!history || history.text.length <= message.text.length) {
          messages.set(message.id, { ...history, ...message, turnId: stream.turnId });
        }
      }
      const failedTurn = nativeTurnId && thread.turns?.find((turn) =>
        turn.id === nativeTurnId && (turn.status === "failed" || Boolean(turn.error?.message))
      );
      return {
        session,
        messages: [...messages.values()].slice(-Math.max(1, Math.min(200, Number(limit) || 200))),
        artifacts: [],
        canReply: !session.archived,
        activeTurnId: session.archived ? null : activeTurnId,
        ...(failedTurn ? {
          terminalTurnId: failedTurn.id,
          terminalTurnStatus: "error",
          terminalError: scrubSecrets(failedTurn.error?.message || "Codex turn failed"),
        } : {}),
      };
    } finally { client.close(); }
  }

  async function steerTurn({ sessionId, expectedTurnId, prompt, inputImages = [] }) {
    const threadId = await resolveNativeId(sessionId);
    const exactTurnId = safeSessionId(expectedTurnId);
    const input = codexInput(String(prompt || "").trim(), inputImages);
    if (!input.length) throw httpError("Prompt is required", 400);
    if (await readArchived(threadId)) throw httpError("Codex session is archived", 409);
    const client = await connectClient(config, undefined, { passive: true });
    try {
      const thread = await readThread(client, threadId);
      const activeTurn = nativeActiveTurnId(thread) || activeByThread.get(threadId)?.turnId;
      if (activeTurn !== exactTurnId) throw httpError("Codex active turn changed. Refresh and retry.", 409);
      const result = await client.call("turn/steer", { threadId, expectedTurnId: exactTurnId, input });
      if (result?.turnId !== exactTurnId) throw httpError("Codex returned an unverified steer result", 502);
      return { sessionId: threadId, turnId: exactTurnId };
    } finally { client.close(); }
  }

  async function renameSession(id, title) {
    const threadId = await resolveNativeId(id);
    const clean = String(title || "").trim().slice(0, 80);
    if (!clean) throw httpError("Codex session title is required", 400);
    const client = await connectClient(config, undefined, { passive: true });
    try {
      await readThread(client, threadId, false);
      await client.call("thread/name/set", { threadId, name: clean });
      const thread = await readThread(client, threadId, false);
      if (thread.name !== clean) throw httpError("Codex did not read back the requested title", 502);
      return { ok: true, title: clean };
    } finally { client.close(); }
  }

  async function archiveThread(id) {
    const threadId = await resolveNativeId(id);
    const client = await connectClient(config, undefined, { passive: true });
    try {
      await client.call("thread/archive", { threadId });
      asyncQuestions.sync(threadId, null, "session_deleted");
      return { ok: true, threadId };
    } finally {
      client.close();
    }
  }

  async function listModels() {
    const client = await connectClient(config);
    try { return await client.call("model/list", {}); }
    finally { client.close(); }
  }

  async function recoverDisconnectedTurn(threadId, run, userMessageId = "") {
    run.recovering = true;
    const deadline = Date.now() + MAX_TURN_MS;
    let idleSince = 0;
    let waitMs = 2500;
    while (!run.detached && !run.finished && Date.now() < deadline) {
      let readback;
      try {
        readback = await connectClient(config, undefined, { passive: true });
        const page = await readback.call("thread/turns/list", { threadId, limit: 3, itemsView: "full" }).catch(() => null);
        const snapshot = Array.isArray(page?.data) ? null : await readThread(readback, threadId);
        const turn = (page?.data || snapshot?.turns)?.find((candidate) => run.turnId
          ? candidate.id === run.turnId
          : userMessageId && candidate.items?.some((item) => item.type === "userMessage" &&
            (item.clientId === userMessageId || item.id === userMessageId)));
        if (turn?.id) {
          run.turnId = safeSessionId(turn.id);
          if (["completed", "interrupted", "failed"].includes(turn.status)) return turn;
          idleSince = 0;
        } else {
          const thread = snapshot || await readThread(readback, threadId, false);
          if (thread.status?.type === "idle") {
            idleSince ||= Date.now();
            if (Date.now() - idleSince >= 5000) break;
          } else {
            idleSince = 0;
          }
        }
      } catch {
        idleSince = 0;
      } finally {
        readback?.close();
      }
      if (!run.detached && !run.finished) await delay(waitMs);
      waitMs = Math.min(waitMs * 2, 10_000);
    }
    if (run.detached || run.finished) return null;
    throw httpError("The Hub lost its connection to Codex and could not confirm this turn. Check the session history before resending.", 503);
  }

  async function startTurn({ runId, sessionId, cwd, prompt, inputImages = [], model, mode, reasoningEffort, collaborationMode, networkAccess, onEvent, validateReasoningEffort }) {
    const emitEvent = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt && !inputImages.length) throw httpError("Prompt is required", 400);
    const effort = String(reasoningEffort || "").trim().toLowerCase();
    if (effort && !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) throw httpError("Invalid Codex reasoning effort", 400);
    if (model != null && typeof model !== "string") throw httpError("Invalid Codex model", 400);
    const requestedModel = model?.trim() || "";
    if (requestedModel && effort) await validateReasoningEffort?.(requestedModel, effort);
    const requestedCollabMode = normalizeCodexCollaborationMode(collaborationMode);
    const safeMode = ["read-only", "danger-full-access"].includes(mode) ? mode : "workspace-write";
    if (networkAccess === false && safeMode === "danger-full-access") {
      throw httpError("Codex full access cannot disable tool networking. Choose a restricted sandbox.", 415);
    }
    const sandboxPolicy = safeMode === "danger-full-access" ? { type: "dangerFullAccess" }
      : { type: safeMode === "read-only" ? "readOnly" : "workspaceWrite", networkAccess: networkAccess === true };
    const key = runId || crypto.randomUUID();
    let threadId = sessionId ? await resolveNativeId(sessionId) : "";
    const lockedThread = threadId;
    if (hasActiveTurn(threadId)) {
      throw httpError("Codex session already has an active turn", 409);
    }
    if (threadId) pendingThreads.add(threadId);
    let client;
    let run;
    let turnTimer;
    let settleTurn;
    let reply = "";
    let hadReasoningItem = false;
    let hadToolItem = false;
    let requestSent = false;
    let responseConfirmed = false;
    let subscribedThreadId = "";
    let queuedBytes = 0;
    let queuedTerminal;
    const queued = [];
    const done = new Promise((resolve) => { settleTurn = resolve; });
    const emit = (event) => emitEvent({ runId: key, harness: "codex", sessionId: threadId, turnId: run?.turnId, ...event });

    function onNotification(method, params) {
      if (method === "serverRequest/resolved") {
        if (!params.threadId || !threadId || params.threadId === threadId) {
          onServerNotification?.(method, params, {
            threadId: params.threadId || threadId,
            runId: key,
            turnId: run?.turnId || "",
            onEvent: emit,
          });
        }
        return;
      }
      if (!requestSent || params.threadId !== threadId) return;
      if (!run?.turnId) {
        if (method === "turn/completed") {
          queuedTerminal = [method, params];
        } else if (queued.length < MAX_PRE_START_EVENTS && queuedBytes < MAX_PRE_START_BYTES &&
          ["item/started", "item/completed", "item/agentMessage/delta"].includes(method)) {
          queuedBytes += Buffer.byteLength(JSON.stringify(params));
          if (queuedBytes <= MAX_PRE_START_BYTES) queued.push([method, params]);
        }
        return;
      }
      if ((params.turnId || params.turn?.id) !== run.turnId) return;
      if (method === "item/agentMessage/delta" && typeof params.delta === "string" && typeof params.itemId === "string") {
        const current = run.messages.get(params.itemId) || {
          id: params.itemId, role: "assistant", text: "", status: "running", createdAtMs: Date.now(),
        };
        if (!run.messages.has(current.id)) emit({ type: "message.created", message: { ...current } });
        const delta = params.delta.slice(0, Math.max(0, MAX_STREAM_TEXT - current.text.length));
        if (!delta) return;
        current.text += delta;
        run.messages.set(current.id, current);
        emit({ type: "message.delta", messageId: current.id, role: "assistant",
          ...(current.phase ? { phase: current.phase } : {}), delta, text: current.text });
      } else if ((method === "item/started" || method === "item/completed") && params.item) {
        const rawItemType = String(params.item?.type || "");
        if (rawItemType === "reasoning" || rawItemType === "Reasoning") {
          hadReasoningItem = true;
        } else if (
          rawItemType &&
          !["agentMessage", "AgentMessage", "userMessage", "UserMessage"].includes(rawItemType)
        ) {
          hadToolItem = true;
        }
        if (method === "item/completed" && isAsyncQuestionItem(params.item)) {
          hadToolItem = true;
          const createdAtMs = itemTimestampMs(params.item, null, Date.now());
          run.asyncQuestion = { item: params.item, createdAtMs };
          publishAsyncQuestion(threadId, run.turnId, params.item, new Map(), createdAtMs);
        }
        if (itemAsyncReplies(params.item).length) return;
        const message = messageFromItem(params.item, Date.now(), method === "item/started" ? "running" : "completed");
        if (!message) return;
        const previous = run.messages.get(message.id);
        if (previous) {
          if (!message.text) message.text = previous.text;
          if (!message.phase && previous.phase) message.phase = previous.phase;
        }
        run.messages.set(message.id, message);
        if (message.role === "assistant" && !message.isInteractionPrompt && message.phase !== "commentary" && method === "item/completed") reply = message.text;
        emit({ type: method === "item/started" ? "message.created" : "message.completed", message });
      } else if (method === "turn/completed") {
        if (params.turn?.status !== "completed" && asyncQuestions.get(threadId)?.turnId === run.turnId) {
          asyncQuestions.sync(threadId, null);
        }
        onServerNotification?.(method, params, {
          threadId,
          runId: key,
          turnId: run.turnId,
          onEvent: emit,
        });
        settleTurn(params.turn);
      }
    }

    try {
      client = await connectClient(config, onNotification, {
        onServerRequest: onServerRequest
          ? (message, sendResponse, sendError) =>
              onServerRequest(message, sendResponse, {
                client,
                fallbackThreadId: threadId,
                runId: key,
                turnId: run?.turnId || "",
                source: "hub",
                onEvent: emit,
                sendError,
              })
          : undefined,
      });
      let workingDir;
      let threadResponse;
      if (threadId) {
        if (await readArchived(threadId)) throw httpError("Codex session is archived. Unarchive it before continuing.", 409);
        const snapshot = (await client.call("thread/read", { threadId, includeTurns: false }))?.thread;
        if (snapshot?.id !== threadId) throw httpError("Codex session not found", 404);
        workingDir = requireWorkspace(snapshot.cwd);
        if (cwd && !samePath(requireWorkspace(cwd), workingDir)) {
          throw httpError("A shared Codex thread must use its original workspace", 409);
        }
        if (!(await fs.stat(workingDir).catch(() => null))?.isDirectory()) {
          throw httpError("Codex working directory does not exist or is not a directory", 400);
        }
        if (nativeStatus(snapshot) === "running") throw httpError("Codex already has an active turn in this session", 409);
        for (let resumeAttempt = 0; ; resumeAttempt += 1) {
          try {
            threadResponse = await client.call("thread/resume", { threadId, excludeTurns: true, config: CODEX_HANDOFF_CONFIG });
            break;
          } catch (error) {
            if (
              resumeAttempt < 4 &&
              /is closing;\s*retry thread\/resume after the thread is closed/i.test(String(error?.message || ""))
            ) {
              await delay(250 * (resumeAttempt + 1));
              continue;
            }
            if (error.rpcRejection && /already has (?:an active|a live local) writer/i.test(error.message)) {
              throw Object.assign(httpError("Another native client still holds this Codex session. Continue here once it releases the session.", 409), {
                code: "CODEX_THREAD_WRITER_BUSY",
                submissionNotStarted: true,
              });
            }
            throw error;
          }
        }
        subscribedThreadId = threadId;
      } else {
        workingDir = requireWorkspace(String(cwd || config.workspaces?.[0] || process.cwd()));
        const stat = await fs.stat(workingDir).catch(() => null);
        if (!stat?.isDirectory()) throw httpError("Codex working directory does not exist or is not a directory", 400);
        threadResponse = await client.call("thread/start", {
          cwd: workingDir,
          ephemeral: false,
          threadSource: "user",
          sandbox: safeMode,
          approvalPolicy: "never",
          config: CODEX_HANDOFF_CONFIG,
          ...(requestedModel ? { model: requestedModel } : {}),
        });
        threadId = safeSessionId(threadResponse?.thread?.id);
        subscribedThreadId = threadId;
      }
      const thread = threadResponse?.thread;
      if (thread?.id !== threadId) throw httpError("Codex App Server returned an unexpected thread", 502);
      if (!samePath(requireWorkspace(thread.cwd || workingDir), workingDir)) {
        throw httpError("Codex App Server changed the thread workspace", 409);
      }
      if (nativeStatus(thread) === "running") throw httpError("Codex already has an active turn in this session", 409);
      const nativeModel = [threadResponse.model, thread.model]
        .find((value) => typeof value === "string" && value.trim())?.trim() || "";
      let healedResumeModel = "";
      if (!requestedModel && sessionId && nativeModel.toLowerCase().startsWith("gemini_app/")) {
        const listed = await client.call("model/list", {}).catch(() => null);
        const items = Array.isArray(listed?.data) ? listed.data : Array.isArray(listed?.models) ? listed.models : [];
        healedResumeModel =
          items.find((m) => m?.isDefault && m?.id && !String(m.id).toLowerCase().startsWith("gemini_app/"))?.id ||
          items.find((m) => m?.id && !String(m.id).toLowerCase().startsWith("gemini_app/"))?.id ||
          "";
      }
      const effectiveModel = requestedModel || healedResumeModel || (sessionId ? nativeModel : "");
      const modelChanged = Boolean(effectiveModel && nativeModel && effectiveModel !== nativeModel);
      const inheritedEffort = modelChanged
        ? ""
        : ([threadResponse.reasoningEffort, thread.reasoningEffort]
            .find((value) => typeof value === "string" && value.trim())?.trim() || "");
      if (!requestedModel && effort) await validateReasoningEffort?.(effectiveModel || nativeModel, effort);
      let collaboration;
      if (requestedCollabMode) {
        const collaborationModel = effectiveModel || nativeModel;
        if (!collaborationModel) throw httpError("Codex App Server did not return a model for collaboration mode", 502);
        let collabEffort = effort || inheritedEffort || null;
        if (!effort && collabEffort && validateReasoningEffort) {
          try {
            await validateReasoningEffort(collaborationModel, collabEffort);
          } catch {
            collabEffort = null;
          }
        }
        collaboration = {
          mode: requestedCollabMode,
          settings: {
            model: collaborationModel,
            reasoning_effort: collabEffort,
            developer_instructions: null,
          },
        };
      }
      const session = sessionFromThread(thread, {
        cwd: workingDir, model: effectiveModel || nativeModel, title: toPlainPreview(cleanPrompt, 80), preview: toPlainPreview(cleanPrompt, 140),
      });
      session.status = "running";
      run = { client, session, turnId: "", messages: new Map(), detach: () => settleTurn(null) };
      activeByThread.set(threadId, run);
      activeByRun.set(key, run);
      requestSent = true;
      const input = codexInput(cleanPrompt, inputImages);
      const clientUserMessageId = crypto.randomUUID();
      const result = await client.call("turn/start", {
        threadId,
        clientUserMessageId,
        input,
        cwd: workingDir,
        approvalPolicy: "never",
        sandboxPolicy,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effort ? { effort } : {}),
        ...(collaboration ? { collaborationMode: collaboration } : {}),
      }).catch(async (error) => {
        if (!error.codexTransportClosed) throw error;
        return { turn: await recoverDisconnectedTurn(threadId, run, clientUserMessageId) };
      });
      if (run.detached) return { sessionId: threadId, turnId: run.turnId, detached: true };
      run.turnId = safeSessionId(result?.turn?.id);
      if (asyncQuestions.get(threadId)?.turnId !== run.turnId) asyncQuestions.sync(threadId, null);
      if (effectiveModel) session.model = effectiveModel;
      const effectiveEffort = result?.turn?.reasoningEffort || result?.turn?.effort ||
        collaboration?.settings.reasoning_effort || effort || inheritedEffort;
      if (effectiveEffort) session.reasoningEffort = effectiveEffort;
      emit({ type: "turn.started", session, model: session.model, mode: safeMode });
      emit({ type: "session.updated", session });
      for (const [method, params] of queued) onNotification(method, params);
      if (queuedTerminal) onNotification(...queuedTerminal);
      const waitForOutcome = async (turnReply, streamedOutcome) => {
        if (["completed", "interrupted", "failed"].includes(turnReply?.status)) return turnReply;
        let waitingForStream = true;
        try {
          return await Promise.race([
            streamedOutcome,
            client.unexpectedClose.then(() => waitingForStream ? recoverDisconnectedTurn(threadId, run) : null),
            new Promise((_, reject) => {
              turnTimer = setTimeout(() => reject(httpError("Codex turn is still unverified in the App Server", 504)), MAX_TURN_MS);
            }),
          ]);
        } finally {
          waitingForStream = false;
          clearTimeout(turnTimer);
        }
      };
      let final = await waitForOutcome(result?.turn, done);
      const readAssistantReply = (turnObj) =>
        (turnObj?.items || []).filter((item) => item.phase !== "commentary").map((item) => messageFromItem(item, Date.now()))
          .filter((message) => message?.role === "assistant" && !message.isInteractionPrompt).at(-1)?.text ||
        [...run.messages.values()].filter((message) => message.role === "assistant" && !message.isInteractionPrompt && message.phase !== "commentary").at(-1)?.text || "";
      const turnItems = Array.isArray(final?.items) ? final.items : [];
      const hasFinalReasoning = hadReasoningItem || turnItems.some((item) => /^(?:reasoning|Reasoning)$/.test(String(item?.type || "")));
      const hasFinalTools = hadToolItem || turnItems.some((item) => {
        const t = String(item?.type || "");
        return Boolean(t) && !["agentMessage", "AgentMessage", "userMessage", "UserMessage", "reasoning", "Reasoning"].includes(t);
      });
      if (final?.status === "completed" && !reply && !readAssistantReply(final) && hasFinalReasoning && !hasFinalTools && !run.detached && client.isOpen?.() !== false) {
        clearTimeout(turnTimer);
        hadReasoningItem = false;
        const retryDone = new Promise((resolve) => { settleTurn = resolve; });
        const retryResult = await client.call("turn/start", {
          threadId,
          clientUserMessageId: crypto.randomUUID(),
          input: codexInput(
            "The previous turn stopped after reasoning without emitting a reply or tool call. Continue directly and provide the complete response.",
            []
          ),
          cwd: workingDir,
          approvalPolicy: "never",
          sandboxPolicy,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effort ? { effort } : {}),
          ...(collaboration ? { collaborationMode: collaboration } : {}),
        }).catch(() => null);
        if (retryResult?.turn?.id) {
          run.turnId = safeSessionId(retryResult.turn.id);
          final = await waitForOutcome(retryResult.turn, retryDone);
        }
      }
      if (final?.status === "failed") {
        responseConfirmed = true;
        throw httpError(scrubSecrets(final.error?.message || "Codex turn failed"), 502);
      }
      if (!["completed", "interrupted"].includes(final?.status)) {
        throw httpError("Codex App Server returned an unknown turn state", 502);
      }
      if (run.recovering || !reply) {
        reply = readAssistantReply(final) || reply;
      }
      emit({ type: final.status === "interrupted" ? "turn.interrupted" : "turn.completed", reply });
      return { sessionId: threadId, turnId: run.turnId, reply };
    } catch (error) {
      if (run?.detached) return { sessionId: threadId, turnId: run.turnId, detached: true };
      if ((requestSent && !responseConfirmed && !error.rpcRejection) || (sessionId && error.statusCode === 409)) {
        error.requiresNativeReview = true;
        error.nativeSessionId = threadId;
      }
      throw error;
    } finally {
      clearTimeout(turnTimer);
      if (run) run.finished = true;
      if (lockedThread) pendingThreads.delete(lockedThread);
      if (run && activeByThread.get(threadId) === run) activeByThread.delete(threadId);
      activeByRun.delete(key);
      if (client) {
        if (subscribedThreadId && client.isOpen?.() !== false) await unsubscribeThread(client, subscribedThreadId);
        onClientClosed?.(client, {
          threadId,
          runId: key,
          turnId: run?.turnId || "",
          onEvent: emit,
          reason: run?.detached ? "detached" : "turn_ended",
        });
      }
      client?.close();
    }
  }

  async function interruptTurn({ runId, sessionId, reason } = {}) {
    let run = runId ? activeByRun.get(runId) : null;
    if (!run && sessionId) {
      run = activeByThread.get(sessionId) || null;
      if (!run) {
        const nativeId = await resolveNativeId(sessionId).catch(() => "");
        if (nativeId) run = activeByThread.get(nativeId) || null;
      }
    }
    if (run && reason === "shutdown") {
      run.detached = true;
      run.detach();
      run.client.close();
      return { ok: false, detached: true };
    }
    if (!run?.turnId) return { ok: false };
    const client = run.client.isOpen?.() === false ? await connectClient(config, undefined, { passive: true }) : run.client;
    try {
      await client.call("turn/interrupt", { threadId: run.session.id, turnId: run.turnId });
      return { ok: true };
    } finally {
      if (client !== run.client) client.close();
    }
  }

  async function checkThreadIdle(id) {
    const threadId = await resolveNativeId(id);
    if (hasActiveTurn(threadId)) return false;
    const client = await connectClient(config, undefined, { passive: true });
    try {
      const thread = await readThread(client, threadId, false);
      return nativeStatus(thread) !== "running";
    } finally {
      client.close();
    }
  }

  return {
    listModels,
    listSessions,
    getSessionDetail,
    respondToAsyncQuestion,
    closeAnswerTurns,
    watchSession,
    steerTurn,
    renameSession,
    archiveThread,
    startTurn,
    interruptTurn,
    connectObserver,
    isWorkspaceAllowed,
    hasActiveTurn,
    checkThreadIdle,
  };
}
