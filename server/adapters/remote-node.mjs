import { safeSessionId, scrubSecrets } from "../lib/security.mjs";

export function formatRemoteHarnessId(nodeId, remoteHarness) {
  const cleanNode = String(nodeId || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  const cleanHarness = String(remoteHarness || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  return `remote:${cleanNode}:${cleanHarness}`;
}

export function parseRemoteHarnessId(harnessId) {
  const raw = String(harnessId || "").trim();
  const dashMatch = raw.match(/^remote--([a-z0-9._-]+)--([a-z0-9._-]+)$/i);
  if (dashMatch) {
    return { nodeId: dashMatch[1], remoteHarness: dashMatch[2].toLowerCase() };
  }
  const colonMatch = raw.match(/^remote:([a-z0-9._-]+):([a-z0-9._-]+)$/i);
  if (colonMatch) {
    return { nodeId: colonMatch[1], remoteHarness: colonMatch[2].toLowerCase() };
  }
  return null;
}

export function createRemoteNodeAdapter({ node, remoteHarness, discovery, turnTimeoutMs } = {}) {
  const MAX_BUFFERED_EVENTS = 500;
  const effectiveTimeoutMs = Math.max(100, Number(turnTimeoutMs ?? node?.turnTimeoutMs) || 120_000);
  const nodeId = node.nodeId;
  const localId = formatRemoteHarnessId(nodeId, remoteHarness);
  const activeRuns = new Map();

  const resolvePeer = () => {
    const secret = discovery?.getLanNodeSecret?.(nodeId);
    if (!secret || !secret.baseUrl) {
      const err = new Error(`LAN node is no longer connected: ${nodeId}`);
      err.statusCode = 503;
      throw err;
    }
    return secret;
  };

  const buildHeaders = (peer, extra = {}) => {
    const headers = { Accept: "application/json", ...extra };
    if (peer.token) {
      headers.Authorization = `Bearer ${peer.token}`;
    }
    return headers;
  };

  const getDescriptor = () => {
    const current = discovery?.getConnectedNodes?.()?.find((p) => p.nodeId === nodeId) || node;
    return {
      id: localId,
      name: `${remoteHarness} (${current.name || nodeId})`,
      category: "remote",
      available: Boolean(current.online),
      running: Boolean(current.online),
      remote: true,
      nodeId,
      nodeName: current.name || nodeId,
      safeModes: ["default"],
      defaultMode: "default",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "network"
    };
  };

  const listModels = async () => {
    try {
      const peer = resolvePeer();
      const res = await fetch(`${peer.baseUrl}/api/node/info?models=1`, {
        headers: buildHeaders(peer),
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) return [];
      const info = await res.json();
      const fromMap = info?.models?.[remoteHarness];
      if (Array.isArray(fromMap) && fromMap.length > 0) {
        return fromMap;
      }
      const harnessInfo = Array.isArray(info?.localHarnesses)
        ? info.localHarnesses.find((h) => h.id === remoteHarness)
        : null;
      return (harnessInfo?.models || []).map((id, idx) => ({
        id,
        label: `${id} (${peer.name})`,
        provider: `lan:${nodeId}`,
        ...(idx === 0 ? { default: true } : {})
      }));
    } catch {
      return [];
    }
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    try {
      const peer = resolvePeer();
      const qs = new URLSearchParams({
        harness: remoteHarness,
        search: String(search || ""),
        limit: String(limit || 80)
      });
      const res = await fetch(`${peer.baseUrl}/api/node/sessions?${qs.toString()}`, {
        headers: buildHeaders(peer),
        signal: AbortSignal.timeout(4000)
      });
      if (!res.ok) return [];
      const data = await res.json();
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      return list.map((s) => ({
        ...s,
        harness: localId,
        nodeId,
        nodeName: peer.name
      }));
    } catch {
      return [];
    }
  };

  const getSessionDetail = async (sessionId, { limit = 200 } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const peer = resolvePeer();
    const qs = new URLSearchParams({ limit: String(limit || 200) });
    const res = await fetch(
      `${peer.baseUrl}/api/node/sessions/${encodeURIComponent(remoteHarness)}/${encodeURIComponent(cleanId)}?${qs.toString()}`,
      {
        headers: buildHeaders(peer),
        signal: AbortSignal.timeout(5000)
      }
    );
    if (!res.ok) {
      const err = new Error(`Remote session request failed (HTTP ${res.status})`);
      err.statusCode = res.status;
      throw err;
    }
    const detail = await res.json();
    return {
      ...detail,
      session: detail?.session
        ? { ...detail.session, harness: localId, nodeId, nodeName: peer.name }
        : detail?.session
    };
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, model, mode, sandbox, claudeMode, agyPermission, collaborationMode, networkAccess, reasoningEffort, thinking, agentId, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const peer = resolvePeer();
    const controller = new AbortController();
    const activeKey = runId || `remote_run_${Date.now().toString(36)}`;
    const runState = { controller, remoteRunId: null, sessionId: sessionId || null };
    activeRuns.set(activeKey, runState);

    let sseReader = null;
    let sseConnected = false;

    // Open remote SSE stream before triggering /send so zero deltas are missed
    let ssePromise = null;
    let resolveTurn = null;
    let rejectTurn = null;
    const turnDone = new Promise((res, rej) => {
      resolveTurn = res;
      rejectTurn = rej;
    });

    const bufferedEvents = [];
    let resolvedRemoteRunId = null;
    let resolvedSessionId = sessionId || null;
    let latestReply = "";
    let finished = false;

    const finishTurn = (result, error = null) => {
      if (finished) return;
      finished = true;
      controller.abort();
      if (error) rejectTurn(error);
      else resolveTurn(result);
    };

    const dispatchRemoteEvent = (evt) => {
      if (!evt || typeof evt !== "object") return;
      if (evt.type === "hello") return;
      const hasEvtRunId = typeof evt.runId === "string" && evt.runId.length > 0;
      const matchesRun = Boolean(resolvedRemoteRunId && hasEvtRunId && evt.runId === resolvedRemoteRunId);
      const matchesSession = Boolean(
        !hasEvtRunId && resolvedSessionId && evt.sessionId === resolvedSessionId && evt.harness === remoteHarness
      );
      if (!matchesRun && !matchesSession) return;

      const retagged = {
        ...evt,
        harness: localId,
        runId: activeKey,
        nodeId,
        nodeName: peer.name
      };
      if (evt.type === "message.delta" && typeof evt.text === "string") {
        latestReply = evt.text;
      } else if (evt.type === "message.completed" && evt.message?.role === "assistant") {
        latestReply = evt.message.text || latestReply;
      }

      emit(retagged);

      if (evt.type === "turn.completed") {
        finishTurn({
          sessionId: evt.sessionId || resolvedSessionId,
          turnId: evt.turnId || null,
          reply: evt.reply ?? latestReply
        });
      } else if (evt.type === "turn.interrupted") {
        finishTurn({
          sessionId: evt.sessionId || resolvedSessionId,
          turnId: evt.turnId || null,
          reply: latestReply
        });
      } else if (evt.type === "turn.error") {
        finishTurn(null, new Error(scrubSecrets(evt.error || "Remote LAN node turn failed")));
      }
    };

    try {
      const sseRes = await fetch(`${peer.baseUrl}/api/node/events`, {
        method: "GET",
        headers: buildHeaders(peer, { Accept: "text/event-stream" }),
        signal: controller.signal
      }).catch(() => null);

      if (sseRes && sseRes.ok && sseRes.body) {
        sseConnected = true;
        sseReader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        ssePromise = (async () => {
          let buf = "";
          try {
            while (!finished) {
              const { done, value } = await sseReader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const blocks = buf.split(/\r?\n\r?\n/);
              buf = blocks.pop() || "";
              for (const block of blocks) {
                const dataLines = block
                  .split(/\r?\n/)
                  .filter((l) => l.startsWith("data:"))
                  .map((l) => l.slice(5).trim());
                if (dataLines.length === 0) continue;
                try {
                  const parsed = JSON.parse(dataLines.join("\n"));
                  if (!resolvedRemoteRunId) {
                    if (bufferedEvents.length >= MAX_BUFFERED_EVENTS) {
                      bufferedEvents.shift();
                    }
                    bufferedEvents.push(parsed);
                  } else {
                    dispatchRemoteEvent(parsed);
                  }
                } catch {
                  // ignore keepalive comments / malformed frames
                }
              }
            }
          } catch {
            // Stream aborted on completion or disconnect
          }
        })();
      }

      const sendRes = await fetch(
        `${peer.baseUrl}/api/node/sessions/${encodeURIComponent(remoteHarness)}/send`,
        {
          method: "POST",
          headers: buildHeaders(peer, { "Content-Type": "application/json" }),
          body: JSON.stringify({
            sessionId,
            cwd,
            prompt,
            model,
            mode,
            ...(sandbox ? { sandbox } : {}),
            ...(claudeMode ? { claudeMode } : {}),
            ...(agyPermission ? { agyPermission } : {}),
            ...(collaborationMode ? { collaborationMode } : {}),
            ...(networkAccess === true ? { networkAccess: true } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(thinking ? { thinking } : {}),
            ...(agentId ? { agentId } : {})
          }),
          signal: AbortSignal.timeout(15_000)
        }
      );

      if (!sendRes.ok) {
        const errBody = await sendRes.text().catch(() => "");
        throw new Error(scrubSecrets(`Remote node /send failed (HTTP ${sendRes.status}): ${errBody.slice(0, 200)}`));
      }

      const sendData = await sendRes.json();
      resolvedRemoteRunId = sendData.runId || null;
      resolvedSessionId = sendData.sessionId || sessionId || null;
      runState.remoteRunId = resolvedRemoteRunId;
      runState.sessionId = resolvedSessionId;

      if (typeof sendData.reply === "string") {
        finishTurn({
          sessionId: resolvedSessionId,
          turnId: sendData.turnId || null,
          reply: sendData.reply
        });
      } else {
        for (const buffered of bufferedEvents) {
          dispatchRemoteEvent(buffered);
        }
        bufferedEvents.length = 0;

        if (!sseConnected) {
          finishTurn({
            sessionId: resolvedSessionId,
            turnId: sendData.turnId || null,
            reply: ""
          });
        }
      }

      // Safety timeout so broken remote streams never hang forever or silently resolve as success
      const timeoutTimer = setTimeout(() => {
        if (finished) return;
        const timeoutMsg = "Remote LAN node turn timed out without a terminal event";
        emit({
          type: "turn.error",
          runId: activeKey,
          harness: localId,
          sessionId: resolvedSessionId,
          turnId: sendData.turnId || null,
          error: timeoutMsg,
          nodeId,
          nodeName: peer.name,
          timestampMs: Date.now()
        });
        const err = new Error(timeoutMsg);
        err.statusCode = 504;
        finishTurn(null, err);
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      try {
        const result = await turnDone;
        clearTimeout(timeoutTimer);
        return result;
      } finally {
        clearTimeout(timeoutTimer);
        if (ssePromise) await ssePromise.catch(() => {});
      }
    } finally {
      controller.abort();
      activeRuns.delete(activeKey);
    }
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    const peer = resolvePeer();
    let entry = runId ? activeRuns.get(runId) : null;
    if (!entry && sessionId) {
      for (const candidate of activeRuns.values()) {
        if (candidate.sessionId === sessionId) {
          entry = candidate;
          break;
        }
      }
    }
    const targetRunId = entry?.remoteRunId || runId;
    if (!targetRunId) return { ok: false };
    try {
      const res = await fetch(
        `${peer.baseUrl}/api/node/runs/${encodeURIComponent(targetRunId)}/interrupt`,
        {
          method: "POST",
          headers: buildHeaders(peer),
          signal: AbortSignal.timeout(4000)
        }
      );
      entry?.controller?.abort();
      if (!res.ok) return { ok: false };
      const body = await res.json().catch(() => ({ ok: true }));
      return { ok: Boolean(body?.ok ?? true) };
    } catch {
      return { ok: false };
    }
  };

  const deleteSession = async () => ({ ok: false });

  return {
    id: localId,
    nodeId,
    remoteHarness,
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    deleteSession
  };
}

