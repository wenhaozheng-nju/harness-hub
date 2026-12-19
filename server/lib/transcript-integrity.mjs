function messageText(message, stripInputImageMarkers = (text) => text) {
  return message?.role === "user"
    ? stripInputImageMarkers(message.text)
    : message?.text;
}

function normalizedText(message, stripInputImageMarkers) {
  return String(messageText(message, stripInputImageMarkers) || "").trim();
}

function signature(message, stripInputImageMarkers) {
  return String(message?.role || "") + ":" + normalizedText(message, stripInputImageMarkers);
}

function isTextExtension(first, second) {
  if (!first || !second || first === second) return false;
  return first.length > second.length ? first.startsWith(second) || first.endsWith(second)
    : second.startsWith(first) || second.endsWith(first);
}

export function assistantTurnInvalidation(event) {
  const turnId = event?.turn?.id || event?.turnId;
  if (!["assistant.turn.updated", "assistant.acceptance.updated", "assistant.dispatch.progress"].includes(event?.type) ||
      !event.threadId || !turnId) return null;
  return { type: "assistant.turn.unavailable", threadId: event.threadId, turnId, reason: "oversized" };
}

export function assistantEventForSse(event, maxBytes) {
  const invalidation = assistantTurnInvalidation(event);
  return invalidation && Buffer.byteLength(JSON.stringify(event), "utf8") > maxBytes ? invalidation : event;
}

export function mergeTranscriptMessages(diskMsgs, cachedMsgs, { stripInputImageMarkers } = {}) {
  const disk = Array.isArray(diskMsgs) ? diskMsgs : [];
  const cached = Array.isArray(cachedMsgs) ? cachedMsgs : [];
  if (cached.length === 0) return disk;
  if (disk.length === 0) return cached;
  const merged = disk.slice();
  const existingIds = new Map(disk.flatMap((message, index) => message?.id ? [[message.id, index]] : []));
  const existingSignatures = new Set(disk.map((message) => signature(message, stripInputImageMarkers)));
  const lastDiskTs = disk.reduce((latest, message) => Math.max(latest, Number(message?.createdAtMs || 0)), 0);
  for (const message of cached) {
    if (!message) continue;
    const text = normalizedText(message, stripInputImageMarkers);
    const index = message.id ? existingIds.get(message.id) : undefined;
    if (index !== undefined) {
      const diskMessage = merged[index];
      const diskText = normalizedText(diskMessage, stripInputImageMarkers);
      if (diskMessage?.role === message.role && text && (!diskText || (text.length > diskText.length && isTextExtension(text, diskText)))) {
        const defined = Object.fromEntries(Object.entries(message).filter(([, v]) => v !== undefined));
        merged[index] = { ...diskMessage, ...defined };
        existingSignatures.add(signature(merged[index], stripInputImageMarkers));
      }
      continue;
    }
    const key = signature(message, stripInputImageMarkers);
    if (existingSignatures.has(key)) continue;
    const isHubErrorNote = message.role === "system" && String(message.id || "").startsWith("err-");
    const timestamp = Number(message.createdAtMs || 0);
    if (!isHubErrorNote && timestamp > 0 && lastDiskTs > 0 && timestamp < lastDiskTs - 5000 && message.role !== "assistant") continue;
    const matchingExtension = text.length >= 40 && merged.slice(-80).some((item) => {
      const diskText = normalizedText(item, stripInputImageMarkers);
      return item?.role === message.role && diskText.length > text.length && isTextExtension(text, diskText);
    });
    if (matchingExtension) continue;
    if (message.id) existingIds.set(message.id, merged.length);
    merged.push(message);
    existingSignatures.add(key);
  }
  return merged;
}
