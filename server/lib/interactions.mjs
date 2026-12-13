// Live pending-interaction store for approvals, plan questions, and tool confirmations.

function normalizeQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((q) => q && typeof q === "object")
    .map((q, idx) => ({
      id: String(q.id || "q_" + (idx + 1)),
      header: String(q.header || ""),
      question: String(q.question || q.prompt || ""),
      isOther: Boolean(q.isOther),
      isSecret: Boolean(q.isSecret),
      options: Array.isArray(q.options)
        ? q.options
            .filter((o) => o && typeof o === "object")
            .map((o) => ({
              label: String(o.label || o.value || ""),
              description: String(o.description || ""),
            }))
            .filter((o) => o.label)
        : [],
    }))
    .filter((q) => q.question);
}

export function createInteractionStore() {
  const byRequestId = new Map();
  const responders = new Map();

  function upsert(raw) {
    if (!raw || typeof raw !== "object") return null;
    const requestId = String(raw.requestId || raw.id || "").trim();
    if (!requestId) return null;
    const existing = byRequestId.get(requestId);
    const now = Date.now();
    const item = {
      requestId,
      harness: String(raw.harness || existing?.harness || "").trim(),
      sessionId: String(raw.sessionId || existing?.sessionId || "").trim(),
      runId: String(raw.runId || existing?.runId || "").trim(),
      kind: String(raw.kind || existing?.kind || "approval").trim(),
      title: String(raw.title || existing?.title || "Action confirmation required").trim(),
      prompt: String(raw.prompt || raw.message || existing?.prompt || "").trim(),
      command: String(raw.command || existing?.command || "").trim(),
      cwd: String(raw.cwd || existing?.cwd || "").trim(),
      diff: String(raw.diff || existing?.diff || ""),
      questions:
        raw.questions !== undefined
          ? normalizeQuestions(raw.questions)
          : existing?.questions || [],
      options: Array.isArray(raw.options)
        ? raw.options.map((o) => (typeof o === "string" ? o : String(o?.label || o?.id || ""))).filter(Boolean)
        : existing?.options || ["approve", "deny"],
      createdAtMs: Number(raw.createdAtMs || existing?.createdAtMs) || now,
      updatedAtMs: now,
    };
    byRequestId.set(requestId, item);
    if (typeof raw.onRespond === "function") {
      responders.set(requestId, raw.onRespond);
    }
    return { item, isNew: !existing };
  }

  function registerResponder(requestId, fn) {
    const key = String(requestId || "").trim();
    if (key && typeof fn === "function") {
      responders.set(key, fn);
    }
  }

  async function respond(requestId, payload = {}) {
    const key = String(requestId || "").trim();
    const item = byRequestId.get(key);
    if (!item) {
      const err = new Error("Interaction not found or already resolved");
      err.statusCode = 404;
      throw err;
    }
    const handler = responders.get(key);
    byRequestId.delete(key);
    responders.delete(key);
    const resolution = {
      ...item,
      decision: String(payload.decision || "approve"),
      answers: payload.answers && typeof payload.answers === "object" ? payload.answers : undefined,
      note: typeof payload.note === "string" ? payload.note : "",
      resolvedAtMs: Date.now(),
      resolvedReason: String(payload.resolvedReason || "user_response"),
    };
    if (typeof handler === "function") {
      await handler(resolution);
    }
    return resolution;
  }

  function resolve(requestId, { reason = "resolved" } = {}) {
    const key = String(requestId || "").trim();
    const item = byRequestId.get(key);
    if (!item) return null;
    byRequestId.delete(key);
    responders.delete(key);
    return { ...item, resolvedReason: reason, resolvedAtMs: Date.now() };
  }

  function resolveBySession(harness, sessionId, { reason = "session_ended", runId = "" } = {}) {
    const removed = [];
    for (const [key, item] of byRequestId.entries()) {
      if (harness && item.harness !== harness) continue;
      if (sessionId && item.sessionId !== sessionId) continue;
      if (runId && item.runId && item.runId !== runId) continue;
      byRequestId.delete(key);
      responders.delete(key);
      removed.push({ ...item, resolvedReason: reason, resolvedAtMs: Date.now() });
    }
    return removed;
  }

  function get(requestId) {
    return byRequestId.get(String(requestId || "").trim()) || null;
  }

  function list({ harness = "", sessionId = "" } = {}) {
    const items = [];
    for (const item of byRequestId.values()) {
      if (harness && item.harness !== harness) continue;
      if (sessionId && item.sessionId !== sessionId) continue;
      items.push(item);
    }
    items.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
    return items;
  }

  function countForSession(harness, sessionId) {
    if (!harness || !sessionId) return 0;
    let count = 0;
    for (const item of byRequestId.values()) {
      if (item.harness === harness && item.sessionId === sessionId) count++;
    }
    return count;
  }

  function hasForSession(harness, sessionId) {
    return countForSession(harness, sessionId) > 0;
  }

  function decorateSession(session) {
    if (!session || typeof session !== "object") return session;
    const count = countForSession(session.harness, session.id);
    if (count > 0) {
      return {
        ...session,
        waitingInput: true,
        pendingInteractionCount: count,
        status: "waiting_input",
      };
    }
    return {
      ...session,
      waitingInput: false,
      pendingInteractionCount: 0,
    };
  }

  function clear() {
    byRequestId.clear();
    responders.clear();
  }

  return {
    upsert,
    registerResponder,
    respond,
    resolve,
    resolveBySession,
    get,
    list,
    countForSession,
    hasForSession,
    decorateSession,
    clear,
  };
}
