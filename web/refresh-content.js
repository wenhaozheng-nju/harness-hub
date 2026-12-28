const SNAPSHOT_KEY = "harness_hub_transcript_preview_v1";
const MAX_AGE = 24 * 60 * 60 * 1000;
const MAX_BYTES = 160_000;
const MAX_PREVIEWS = 6;

function storedPreviews(storage, username, now) {
  const cached = JSON.parse(storage.getItem(SNAPSHOT_KEY) || "null");
  if (!cached || cached.username !== username) return [];
  return (Array.isArray(cached.entries) ? cached.entries : [cached]).filter((entry) =>
    Number.isFinite(entry.savedAt) && entry.savedAt <= now && now - entry.savedAt <= MAX_AGE && Array.isArray(entry.messages));
}

export function readTranscriptPreview(storage, username, key, now = Date.now()) {
  if (!username || !key) return null;
  try {
    return storedPreviews(storage, username, now).find((entry) => entry.key === key) || null;
  } catch {
    return null;
  }
}

export function saveTranscriptPreview(storage, username, key, detail, now = Date.now()) {
  if (!username || !key || !Array.isArray(detail?.messages)) return;
  const messages = [];
  let length = 0;
  for (const item of detail.messages.slice(-100).reverse()) {
    if (!["user", "assistant"].includes(item?.role) || item.systemContext ||
        item.phase === "commentary" || typeof item.text !== "string" || !item.text.trim()) continue;
    const partial = item.text.length > 24_000;
    const text = partial ? item.text.slice(-2_000) : item.text;
    length += text.length;
    if (length > MAX_BYTES) break;
    messages.unshift({ role: item.role, text, ...(partial ? { partial } : {}) });
    if (messages.length === 24) break;
  }
  try {
    if (!messages.length) return;
    const previous = storedPreviews(storage, username, now).filter((entry) => entry.key !== key);
    const snapshot = { key, savedAt: now, title: String(detail.session?.title || "").slice(0, 160), messages };
    storage.setItem(SNAPSHOT_KEY, JSON.stringify({ username, entries: [snapshot, ...previous].slice(0, MAX_PREVIEWS) }));
  } catch {}
}

// Session status can settle before native history contains the final message.
// Use message overlap and turn identity to detect that lag.
export function retainObservedTranscriptTail(previous, incoming) {
  if (!previous?.session || !incoming?.session || previous.session.id !== incoming.session.id ||
      previous.session.harness !== incoming.session.harness ||
      !Array.isArray(previous.messages) || !Array.isArray(incoming.messages)) return incoming;

  const last = incoming.messages.at(-1);
  const known = previous.messages;
  let matchingIndex = last?.id ? known.findLastIndex((item) => item.id === last.id && item.role === last.role) : -1;
  const incomingTime = Number(last?.createdAtMs || 0);
  const previousTime = Number(known.at(-1)?.createdAtMs || 0);
  const summaryOlder = Number(incoming.session.updatedAtMs || 0) < Number(previous.session.updatedAtMs || 0);
  const knownBusy = ["running", "waiting_input"].includes(previous.session.status);
  const incomingBusy = ["running", "waiting_input"].includes(incoming.session.status);
  const sameTurn = !previous.activeTurnId || !incoming.activeTurnId || previous.activeTurnId === incoming.activeTurnId;
  const terminal = incoming.terminalTurnId;
  const sameTerminal = Boolean(terminal && terminal === previous.terminalTurnId);
  if (sameTerminal && matchingIndex < 0 && incomingTime > 0 && last.text?.trim()) {
    const isAnchor = (item) => item.role === last.role && Number(item.createdAtMs) === incomingTime && item.text === last.text;
    if (known.filter(isAnchor).length === 1) matchingIndex = known.findIndex(isAnchor);
  }
  const knownAfterAnchor = matchingIndex >= 0 ? known.slice(matchingIndex + 1).filter((item) => {
    const time = Number(item.createdAtMs || 0);
    return !incomingTime || !time || time >= incomingTime;
  }) : [];
  const confirmedEnding = terminal && (previous.activeTurnId === terminal || (!previous.activeTurnId && !knownBusy)) &&
    knownAfterAnchor.some((item) => item.role === "assistant" && (!item.turnId || item.turnId === terminal) &&
      (item.phase === "final_answer" || (item.status === "completed" && item.phase !== "commentary")) &&
      typeof item.text === "string" && item.text.trim() &&
      (item.turnId === terminal || previous.activeTurnId === terminal ||
        (incomingTime > 0 && Number(item.createdAtMs) > incomingTime)));
  if (!sameTurn || (terminal && previous.terminalTurnId && !sameTerminal && !confirmedEnding && !summaryOlder) ||
      (terminal && !sameTerminal && !confirmedEnding && !summaryOlder)) return incoming;

  const extendsKnown = matchingIndex >= 0 &&
    typeof last.text === "string" && typeof known[matchingIndex].text === "string" &&
    last.text.length > 0 && known[matchingIndex].text.startsWith(last.text) && known[matchingIndex].text !== last.text;
  const sameAnchor = matchingIndex >= 0 && (extendsKnown || last.text === known[matchingIndex].text);
  const laterObservedMessage = incomingTime > 0 && previousTime >= incomingTime &&
    (incomingBusy || knownBusy || previousTime > incomingTime);
  const missingTail = knownAfterAnchor.length > 0 &&
    sameAnchor && (summaryOlder || sameTerminal || confirmedEnding || laterObservedMessage);
  const emptyLagging = !incoming.messages.length && known.length > 0 &&
    (summaryOlder || sameTerminal || confirmedEnding ||
      (incomingBusy && knownBusy && previous.activeTurnId && previous.activeTurnId === incoming.activeTurnId));
  if (!extendsKnown && !missingTail && !emptyLagging) return incoming;

  const messages = emptyLagging ? known : [...incoming.messages.slice(0, -1), extendsKnown ? known[matchingIndex] : last];
  if (missingTail) {
    const seen = new Set(incoming.messages.map((item) => item.id));
    messages.push(...knownAfterAnchor.filter((item) => !seen.has(item.id)));
  }
  const totalMessageCount = Math.max(messages.length, previous.totalMessageCount || 0, incoming.totalMessageCount || 0);
  return {
    ...incoming,
    session: summaryOlder ? { ...incoming.session, ...previous.session } : incoming.session,
    ...(summaryOlder && previous.terminalTurnId ? {
      terminalTurnId: previous.terminalTurnId,
      terminalTurnStatus: previous.terminalTurnStatus,
      terminalTurnEndedAtMs: previous.terminalTurnEndedAtMs,
    } : {}),
    messages,
    totalMessageCount,
    hasMoreMessages: totalMessageCount > messages.length && Boolean(incoming.hasMoreMessages || previous.hasMoreMessages),
  };
}

// Bridge completion can precede the native transcript write, including while the
// user is on another screen. Keep the explicitly completed reply in that session.
export function cacheCompletedTranscriptReply(detail, event, turnId, live) {
  const sameRun = Boolean(event.runId && live?.runId === event.runId);
  const text = String(event.text || event.reply || (sameRun ? live.text : "") || "").trim();
  const runId = event.runId || turnId;
  if (!detail || !Array.isArray(detail.messages) || !text || !runId ||
      event.replayed || event.interrupted || event.aborted || event.retired || event.stillRunning ||
      event.status === "interrupted" || event.phase === "commentary" ||
      (detail.activeTurnId && turnId && detail.activeTurnId !== turnId &&
        !(sameRun && live.turnId === detail.activeTurnId))) return detail;
  const anchor = detail.messages.findLastIndex((item) => item.role === "user");
  const alreadySaved = detail.messages.slice(anchor + 1).some((item) =>
    item.role === "assistant" && item.phase !== "commentary" && item.text?.trim() === text);
  if (alreadySaved) return detail;
  const messages = [...detail.messages, {
    id: "hub-final-" + runId, role: "assistant", phase: "final_answer", status: "completed",
    text, turnId, createdAtMs: Number(event.ts || event.timestampMs || Date.now()),
  }];
  return {
    ...detail, messages, totalMessageCount: Math.max(messages.length, (detail.totalMessageCount || 0) + 1),
    ...(turnId ? { terminalTurnId: turnId } : {}),
    activeTurnId: null, liveRun: null,
  };
}

export function clearTranscriptPreview(storage) {
  try { storage.removeItem(SNAPSHOT_KEY); } catch {}
}

// Start each pane independently and keep a failed pane from rejecting the others.
export function refreshSections(sections) {
  return Promise.allSettled(sections.map((refresh) => Promise.resolve().then(refresh)));
}
