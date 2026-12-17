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

export function createRemoteNodeAdapter({ node, remoteHarness, discovery, interactions, turnTimeoutMs } = {}) {
  const MAX_BUFFERED_EVENTS = 500;
  const effectiveTimeoutMs = Math.max(100, Number(turnTimeoutMs ?? node?.turnTimeoutMs) || 120_000);
  const nodeId = node.nodeId;
  const cleanNodeId = String(nodeId || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  const cleanRemoteHarness = String(remoteHarness || "").trim().toLowerCase();
  const localId = formatRemoteHarnessId(nodeId, remoteHarness);
  const requestIdPrefix = `remote:${cleanNodeId}:`;
  const activeRuns = new Map();
  const pendingInteractions = new Map();
  let observerTimer = null;
  let pollInFlight = null;

  const namespaceRequestId = (rawReqId) => {
    const raw = String(rawReqId || "").trim();
    if (!raw) return "";
    const combined = raw.startsWith(requestIdPrefix) ? raw : `${requestIdPrefix}${raw}`;
    return combined.replace(/[^A-Za-z0-9._:@-]/g, "_").slice(0, 179);
  };

  const extractRawRemoteRequestId = (requestId, interactionObj = null) => {
    const fromDetails = String(interactionObj?.details?.remoteRequestId || "").trim();
    if (fromDetails) return fromDetails;
    const fromRawField = String(interactionObj?.rawRequestId || "").trim();
    if (fromRawField && !fromRawField.startsWith(requestIdPrefix)) return fromRawField;
    const candidate = String(requestId || interactionObj?.requestId || interactionObj?.id || "").trim();
    if (!candidate) return "";
    return candidate.startsWith(requestIdPrefix)
      ? candidate.slice(requestIdPrefix.length)
      : candidate;
  };

  const findLocalRunKey = (remoteRunId, sessionId) => {
    for (const [localKey, state] of activeRuns.entries()) {
      if (remoteRunId && state.remoteRunId === remoteRunId) return localKey;
      if (!remoteRunId && sessionId && state.sessionId === sessionId) return localKey;
    }
    return "";
  };

  const rewriteRemoteInteraction = (raw, { localRunId = "", peerName = "" } = {}) => {
    if (!raw || typeof raw !== "object") return null;
    const rawRequestId = extractRawRemoteRequestId(raw.requestId || raw.id, raw);
    if (!rawRequestId) return null;
    const localReqId = namespaceRequestId(rawRequestId);
    const resolvedLocalRunId = localRunId || findLocalRunKey(raw.runId, raw.sessionId) || "";
    const prevDetails =
      raw.details && typeof raw.details === "object" && !Array.isArray(raw.details)
        ? raw.details
        : {};
    return {
      ...raw,
      requestId: localReqId,
      rawRequestId,
      harness: localId,
      runId: resolvedLocalRunId,
      nodeId,
      ...(peerName || node?.name ? { nodeName: peerName || node.name } : {}),
      details: {
        ...prevDetails,
        remoteRequestId: rawRequestId,
        nodeId,
        remoteHarness: cleanRemoteHarness || remoteHarness,
      },
    };
  };

  const emitStoreInteraction = (evt) => {
    try {
      interactions?.emit?.(evt);
    } catch {}
  };

  const resolvePeer = () => {
    const secret = discovery ? discovery.getLanNodeSecret?.(nodeId) : node;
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

  let modelsCache = { at: 0, data: null };
  let sessionsCache = { at: 0, limit: 0, data: null };
  let unreachableUntilMs = 0;

  const isTemporarilyUnreachable = () => Date.now() < unreachableUntilMs;
  const markUnreachable = () => {
    unreachableUntilMs = Date.now() + 10_000;
  };
  const clearUnreachable = () => {
    unreachableUntilMs = 0;
  };

  const listModels = async () => {
    const now = Date.now();
    if (modelsCache.data && now - modelsCache.at < 15_000) {
      return modelsCache.data;
    }
    if (isTemporarilyUnreachable()) {
      return modelsCache.data || [];
    }
    try {
      const peer = resolvePeer();
      const res = await fetch(`${peer.baseUrl}/api/node/info?models=1`, {
        headers: buildHeaders(peer),
        signal: AbortSignal.timeout(1500)
      });
      if (!res.ok) return modelsCache.data || [];
      clearUnreachable();
      const info = await res.json();
      const fromMap = info?.models?.[remoteHarness];
      if (Array.isArray(fromMap) && fromMap.length > 0) {
        modelsCache = { at: Date.now(), data: fromMap };
        return fromMap;
      }
      const harnessInfo = Array.isArray(info?.localHarnesses)
        ? info.localHarnesses.find((h) => h.id === remoteHarness)
        : null;
      const mapped = (harnessInfo?.models || []).map((id, idx) => ({
        id,
        label: `${id} (${peer.name})`,
        provider: `lan:${nodeId}`,
        ...(idx === 0 ? { default: true } : {})
      }));
      modelsCache = { at: Date.now(), data: mapped };
      return mapped;
    } catch {
      markUnreachable();
      return modelsCache.data || [];
    }
  };

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    const cleanSearch = String(search || "").trim();
    const numericLimit = Number(limit) || 80;
    const now = Date.now();
    if (!cleanSearch && sessionsCache.data && sessionsCache.limit >= numericLimit && now - sessionsCache.at < 10_000) {
      return sessionsCache.data.slice(0, numericLimit);
    }
    if (isTemporarilyUnreachable()) {
      return sessionsCache.data ? sessionsCache.data.slice(0, numericLimit) : [];
    }
    try {
      const peer = resolvePeer();
      const qs = new URLSearchParams({
        harness: remoteHarness,
        search: cleanSearch,
        limit: String(numericLimit)
      });
      const res = await fetch(`${peer.baseUrl}/api/node/sessions?${qs.toString()}`, {
        headers: buildHeaders(peer),
        signal: AbortSignal.timeout(1800)
      });
      if (!res.ok) return sessionsCache.data ? sessionsCache.data.slice(0, numericLimit) : [];
      clearUnreachable();
      const data = await res.json();
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      const mapped = list.map((s) => ({
        ...s,
        harness: localId,
        nodeId,
        nodeName: peer.name
      }));
      if (!cleanSearch) {
        sessionsCache = { at: Date.now(), limit: numericLimit, data: mapped };
      }
      return mapped;
    } catch {
      markUnreachable();
      return sessionsCache.data ? sessionsCache.data.slice(0, numericLimit) : [];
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

  const startTurn = async ({ runId, sessionId, cwd, prompt, inputImages, model, mode, sandbox, copilotMode, claudeMode, agyPermission, collaborationMode, networkAccess, reasoningEffort, thinking, title, agentId, onEvent } = {}) => {
    sessionsCache = { at: 0, limit: 0, data: null };
    clearUnreachable();
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const peer = resolvePeer();
    const controller = new AbortController();
    const activeKey = runId || `remote_run_${Date.now().toString(36)}`;
    const runState = { controller, remoteRunId: null, sessionId: sessionId || null, resetTimeout: null };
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
    let timeoutTimer = null;

    const armTurnTimeout = (sendTurnId = null) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (finished) return;
      timeoutTimer = setTimeout(() => {
        if (finished) return;
        const timeoutMsg = "Remote LAN node turn timed out without a terminal event";
        emit({
          type: "turn.error",
          runId: activeKey,
          harness: localId,
          sessionId: resolvedSessionId,
          turnId: sendTurnId,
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
    };

    const finishTurn = (result, error = null) => {
      if (finished) return;
      finished = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      for (const [reqId, item] of Array.from(pendingInteractions.entries())) {
        if (item.runId !== activeKey) continue;
        pendingInteractions.delete(reqId);
        const resolvedEvt = {
          type: "interaction.resolved",
          harness: localId,
          sessionId: item.sessionId || resolvedSessionId || "",
          runId: activeKey,
          requestId: reqId,
          reason: error ? "run_failed" : "run_ended",
          nodeId,
          nodeName: peer.name,
        };
        emitStoreInteraction(resolvedEvt);
        emit(resolvedEvt);
      }
      controller.abort();
      if (error) rejectTurn(error);
      else resolveTurn(result);
    };

    const dispatchRemoteEvent = (evt) => {
      if (!evt || typeof evt !== "object") return;
      if (evt.type === "hello") return;
      const isInteractionRequest =
        evt.type === "interaction.requested" ||
        evt.type === "interaction.created" ||
        evt.type === "interaction.updated";
      const isInteractionResolve = evt.type === "interaction.resolved";
      const evtHarness = evt.harness || evt.interaction?.harness || "";
      if (evtHarness && evtHarness !== remoteHarness) return;
      const hasEvtRunId = typeof evt.runId === "string" && evt.runId.length > 0;
      const matchesRun = Boolean(resolvedRemoteRunId && hasEvtRunId && evt.runId === resolvedRemoteRunId);
      const evtSessionId = evt.sessionId || evt.interaction?.sessionId || "";
      const matchesSession = Boolean(
        resolvedSessionId &&
          evtSessionId === resolvedSessionId &&
          (!hasEvtRunId || isInteractionRequest || isInteractionResolve) &&
          (!evtHarness || evtHarness === remoteHarness)
      );
      if (!matchesRun && !matchesSession) return;

      if (isInteractionRequest) {
        const rewritten = rewriteRemoteInteraction(evt.interaction || evt, {
          localRunId: activeKey,
          peerName: peer.name,
        });
        if (!rewritten) return;
        if (!rewritten.sessionId && resolvedSessionId) {
          rewritten.sessionId = resolvedSessionId;
        }
        pendingInteractions.set(rewritten.requestId, rewritten);
        const outEvt = {
          type: "interaction.requested",
          harness: localId,
          sessionId: rewritten.sessionId || resolvedSessionId || "",
          runId: activeKey,
          interaction: rewritten,
          nodeId,
          nodeName: peer.name,
        };
        runState.resetTimeout?.();
        emitStoreInteraction(outEvt);
        emit(outEvt);
        return;
      }

      if (isInteractionResolve) {
        const rawReqId = extractRawRemoteRequestId(
          evt.requestId || evt.interaction?.requestId,
          evt.interaction || evt
        );
        if (!rawReqId) return;
        const localReqId = namespaceRequestId(rawReqId);
        const prev = pendingInteractions.get(localReqId);
        pendingInteractions.delete(localReqId);
        const outEvt = {
          type: "interaction.resolved",
          harness: localId,
          sessionId: evtSessionId || prev?.sessionId || resolvedSessionId || "",
          runId: activeKey,
          requestId: localReqId,
          reason: evt.reason || "resolved",
          nodeId,
          nodeName: peer.name,
        };
        runState.resetTimeout?.();
        emitStoreInteraction(outEvt);
        emit(outEvt);
        return;
      }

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
            ...(Array.isArray(inputImages) && inputImages.length ? { inputImages } : {}),
            ...(sandbox ? { sandbox } : {}),
            ...(copilotMode ? { copilotMode } : {}),
            ...(claudeMode ? { claudeMode } : {}),
            ...(agyPermission ? { agyPermission } : {}),
            ...(collaborationMode ? { collaborationMode } : {}),
            ...(networkAccess === true ? { networkAccess: true } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(thinking ? { thinking } : {}),
            ...(title ? { title } : {}),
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
      runState.resetTimeout = () => armTurnTimeout(sendData.turnId || null);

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
      armTurnTimeout(sendData.turnId || null);

      try {
        const result = await turnDone;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        return result;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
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

  const pollPendingInteractions = async () => {
    if (pollInFlight) return pollInFlight;
    pollInFlight = (async () => {
      try {
        const current = discovery?.getConnectedNodes?.()?.find((p) => p.nodeId === nodeId) || node;
        if (current && current.online === false) return;
        const peer = resolvePeer();
        const qs = new URLSearchParams({ harness: remoteHarness });
        const res = await fetch(`${peer.baseUrl}/api/node/interactions?${qs.toString()}`, {
          headers: buildHeaders(peer),
          signal: AbortSignal.timeout(4500),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data?.interactions)) return;

        const nextMap = new Map();
        for (const item of data.interactions) {
          if (item?.harness && item.harness !== remoteHarness) continue;
          const rewritten = rewriteRemoteInteraction(item, { peerName: peer.name });
          if (rewritten) nextMap.set(rewritten.requestId, rewritten);
        }

        for (const [reqId, nextItem] of nextMap.entries()) {
          const prev = pendingInteractions.get(reqId);
          pendingInteractions.set(reqId, nextItem);
          if (!prev || JSON.stringify(prev) !== JSON.stringify(nextItem)) {
            emitStoreInteraction({
              type: "interaction.requested",
              harness: localId,
              sessionId: nextItem.sessionId || "",
              runId: nextItem.runId || "",
              interaction: nextItem,
            });
          }
        }

        for (const [reqId, prevItem] of Array.from(pendingInteractions.entries())) {
          if (!nextMap.has(reqId)) {
            pendingInteractions.delete(reqId);
            emitStoreInteraction({
              type: "interaction.resolved",
              harness: localId,
              sessionId: prevItem.sessionId || "",
              runId: prevItem.runId || "",
              requestId: reqId,
              reason: "resolved",
            });
          }
        }
      } catch {
        // Ignore transient LAN poll errors
      } finally {
        pollInFlight = null;
      }
    })();
    return pollInFlight;
  };

  const listPendingInteractions = () => Array.from(pendingInteractions.values());

  const respondToInteraction = async ({ sessionId = "", runId = "", requestId = "", interaction = null, body = {} } = {}) => {
    const tracked = requestId ? pendingInteractions.get(requestId) : null;
    const rawRequestId = extractRawRemoteRequestId(requestId, interaction || tracked);
    if (!rawRequestId) {
      return { ok: false, statusCode: 400, error: "Missing remote interaction requestId" };
    }
    const localReqId = requestId || namespaceRequestId(rawRequestId);
    const targetSessionId = sessionId || interaction?.sessionId || tracked?.sessionId || "";

    let peer;
    try {
      peer = resolvePeer();
    } catch (err) {
      return {
        ok: false,
        statusCode: err?.statusCode || 503,
        error: scrubSecrets(err?.message || "LAN node is offline"),
      };
    }

    const payload = {
      ...(body && typeof body === "object" ? body : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
    };

    try {
      const res = await fetch(
        `${peer.baseUrl}/api/node/interactions/${encodeURIComponent(rawRequestId)}/respond`,
        {
          method: "POST",
          headers: buildHeaders(peer, { "Content-Type": "application/json" }),
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        const isNotFound = res.status === 404 || Boolean(data?.notFound);
        if (isNotFound) {
          const prev = pendingInteractions.get(localReqId);
          pendingInteractions.delete(localReqId);
          emitStoreInteraction({
            type: "interaction.resolved",
            harness: localId,
            sessionId: targetSessionId || prev?.sessionId || "",
            runId: runId || prev?.runId || "",
            requestId: localReqId,
            reason: "expired",
          });
        }
        return {
          ok: false,
          statusCode: isNotFound ? 404 : res.status >= 400 ? res.status : 400,
          ...(isNotFound ? { notFound: true } : {}),
          error: scrubSecrets(data?.error || `Remote node interaction reply failed (HTTP ${res.status})`),
        };
      }

      const prev = pendingInteractions.get(localReqId);
      pendingInteractions.delete(localReqId);
      const ownerRunKey = runId || prev?.runId || findLocalRunKey("", targetSessionId);
      if (ownerRunKey) {
        activeRuns.get(ownerRunKey)?.resetTimeout?.();
      }
      const rawDecision = String(body?.action || body?.decision || "").toLowerCase();
      const reason = ["cancel", "decline", "dismiss", "deny", "reject"].includes(rawDecision)
        ? "dismissed"
        : "answered";
      emitStoreInteraction({
        type: "interaction.resolved",
        harness: localId,
        sessionId: targetSessionId || prev?.sessionId || "",
        runId: ownerRunKey || "",
        requestId: localReqId,
        reason,
      });
      return {
        ok: true,
        requestId: localReqId,
        harness: localId,
        sessionId: targetSessionId || prev?.sessionId || "",
        ...(data?.response !== undefined ? { response: data.response } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 502,
        error: scrubSecrets(err?.message || "Failed to reach remote LAN node interaction endpoint"),
      };
    }
  };

  const isSessionIdle = async (sessionId) => {
    let cleanId;
    try {
      cleanId = safeSessionId(sessionId);
    } catch {
      return true;
    }
    for (const state of activeRuns.values()) {
      if (state.sessionId === cleanId) return false;
    }
    for (const item of pendingInteractions.values()) {
      if (item.sessionId === cleanId) return false;
    }
    return true;
  };

  const startObserver = ({ shouldPoll } = {}) => {
    if (observerTimer) return;
    const pollMs = Math.max(500, Number(node?.observerPollMs) || 3000);
    const tick = () => {
      if (typeof shouldPoll === "function" && shouldPoll() === false) return;
      void pollPendingInteractions();
    };
    tick();
    observerTimer = setInterval(tick, pollMs);
    observerTimer.unref?.();
  };

  const stopObserver = () => {
    if (observerTimer) {
      clearInterval(observerTimer);
      observerTimer = null;
    }
    for (const [reqId, item] of Array.from(pendingInteractions.entries())) {
      pendingInteractions.delete(reqId);
      emitStoreInteraction({
        type: "interaction.resolved",
        harness: localId,
        sessionId: item.sessionId || "",
        runId: item.runId || "",
        requestId: reqId,
        reason: "observer_stopped",
      });
    }
  };

  const deleteSession = async () => ({ ok: false });

  return {
    id: localId,
    nodeId,
    remoteHarness,
    supportsImageInput: true,
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    respondToInteraction,
    listPendingInteractions,
    pollPendingInteractions,
    isSessionIdle,
    startObserver,
    stopObserver,
    deleteSession
  };
}

