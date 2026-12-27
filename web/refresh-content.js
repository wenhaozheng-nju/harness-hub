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
  const matchingIndex = last?.id ? known.findLastIndex((item) => item.id === last.id && item.role === last.role) : -1;
  const incomingTime = Number(last?.createdAtMs || 0);
  const previousTime = Number(known.at(-1)?.createdAtMs || 0);
  const summaryOlder = Number(incoming.session.updatedAtMs || 0) < Number(previous.session.updatedAtMs || 0);
  const knownBusy = ["running", "waiting_input"].includes(previous.session.status);
  const incomingBusy = ["running", "waiting_input"].includes(incoming.session.status);
  const sameTurn = !previous.activeTurnId || !incoming.activeTurnId || previous.activeTurnId === incoming.activeTurnId;
  const terminal = incoming.terminalTurnId;
  const sameTerminal = Boolean(terminal && terminal === previous.terminalTurnId);
  const confirmedEnding = terminal && previous.activeTurnId === terminal &&
    known.some((item) => item.role === "assistant" && item.turnId === terminal &&
      (item.phase === "final_answer" || (item.status === "completed" && item.phase !== "commentary")));
  if (!sameTurn || (terminal && previous.terminalTurnId && !sameTerminal && !confirmedEnding) ||
      (terminal && !sameTerminal && !confirmedEnding && !summaryOlder)) return incoming;

  const extendsKnown = matchingIndex >= 0 &&
    typeof last.text === "string" && typeof known[matchingIndex].text === "string" &&
    last.text.length > 0 && known[matchingIndex].text.startsWith(last.text) && known[matchingIndex].text !== last.text;
  const sameAnchor = matchingIndex >= 0 && (extendsKnown || last.text === known[matchingIndex].text);
  const laterObservedMessage = incomingTime > 0 && previousTime >= incomingTime &&
    (incomingBusy || knownBusy || previousTime > incomingTime);
  const missingTail = matchingIndex >= 0 && matchingIndex < known.length - 1 &&
    sameAnchor && (summaryOlder || sameTerminal || confirmedEnding || laterObservedMessage);
  const emptyLagging = !incoming.messages.length && known.length > 0 &&
    (summaryOlder || sameTerminal || confirmedEnding ||
      (incomingBusy && knownBusy && previous.activeTurnId && previous.activeTurnId === incoming.activeTurnId));
  if (!extendsKnown && !missingTail && !emptyLagging) return incoming;

  const messages = emptyLagging ? known : [...incoming.messages.slice(0, -1), extendsKnown ? known[matchingIndex] : last];
  if (missingTail) {
    const seen = new Set(incoming.messages.map((item) => item.id));
    messages.push(...known.slice(matchingIndex + 1).filter((item) => !seen.has(item.id)));
  }
  const totalMessageCount = Math.max(messages.length, previous.totalMessageCount || 0, incoming.totalMessageCount || 0);
  return {
    ...incoming,
    session: summaryOlder ? { ...incoming.session, ...previous.session } : incoming.session,
    messages,
    totalMessageCount,
    hasMoreMessages: totalMessageCount > messages.length && Boolean(incoming.hasMoreMessages || previous.hasMoreMessages),
  };
}

export function clearTranscriptPreview(storage) {
  try { storage.removeItem(SNAPSHOT_KEY); } catch {}
}

// Start each pane independently and keep a failed pane from rejecting the others.
export function refreshSections(sections) {
  return Promise.allSettled(sections.map((refresh) => Promise.resolve().then(refresh)));
}
