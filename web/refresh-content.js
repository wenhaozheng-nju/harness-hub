const SNAPSHOT_KEY = "harness_hub_transcript_preview_v1";
const MAX_AGE = 24 * 60 * 60 * 1000;
const MAX_BYTES = 160_000;

export function readTranscriptPreview(storage, username, key, now = Date.now()) {
  if (!username || !key) return null;
  try {
    const cached = JSON.parse(storage.getItem(SNAPSHOT_KEY) || "null");
    if (cached?.username !== username || cached.key !== key ||
        !Number.isFinite(cached.savedAt) || cached.savedAt > now ||
        now - cached.savedAt > MAX_AGE || !Array.isArray(cached.messages)) return null;
    return cached;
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
    if (item.text.length > 24_000) continue;
    length += item.text.length;
    if (length > MAX_BYTES) break;
    messages.unshift({ role: item.role, text: item.text });
    if (messages.length === 24) break;
  }
  try {
    if (!messages.length) {
      clearTranscriptPreview(storage);
    } else {
      storage.setItem(SNAPSHOT_KEY, JSON.stringify({
        username, key, savedAt: now, title: String(detail.session?.title || "").slice(0, 160), messages,
      }));
    }
  } catch {}
}

export function clearTranscriptPreview(storage) {
  try { storage.removeItem(SNAPSHOT_KEY); } catch {}
}

// Start each pane independently and keep a failed pane from rejecting the others.
export function refreshSections(sections) {
  return Promise.allSettled(sections.map((refresh) => Promise.resolve().then(refresh)));
}
