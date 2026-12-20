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

const TRUNCATION_MARKER_SOURCE =
  "(?:…\\[已截断\\s+\\d+(?:\\s*\\/\\s*\\d+)?\\s+bytes\\]…|…\\[已省略约\\s+\\d+\\s+tokens\\]…|［中间内容已省略］|…\\[中间内容已省略\\]…|<truncated\\b[^>]*>|The tool's output was truncated due to being too long[^\\n]*(?:\\nHere is a preview[^\\n]*)?)";
const TRUNCATION_MARKER_RE = new RegExp(TRUNCATION_MARKER_SOURCE, "i");

export function hasTruncationMarker(text) {
  return typeof text === "string" && TRUNCATION_MARKER_RE.test(text);
}

export function isUntruncatedExpansion(fullText, maybeTruncatedText) {
  if (typeof fullText !== "string" || typeof maybeTruncatedText !== "string") return false;
  if (!hasTruncationMarker(maybeTruncatedText) || hasTruncationMarker(fullText)) return false;
  const normFull = fullText.trim();
  const parts = maybeTruncatedText.split(new RegExp(TRUNCATION_MARKER_SOURCE, "gi"));
  if (parts.length < 2) return false;
  const rawHead = (parts[0] || "").trim();
  const rawTail = (parts[parts.length - 1] || "").trim();
  const headAnchor = rawHead.slice(0, Math.min(rawHead.length, 96));
  const tailAnchor = rawTail.slice(Math.max(0, rawTail.length - 96));
  if (headAnchor.length + tailAnchor.length < 24) return false;
  if (normFull.length <= rawHead.length + rawTail.length) return false;
  return (!headAnchor || normFull.startsWith(headAnchor)) && (!tailAnchor || normFull.endsWith(tailAnchor));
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
      const canUpgradeDisk = !diskText || (!hasTruncationMarker(text) && (
        (text.length > diskText.length && isTextExtension(text, diskText)) ||
        isUntruncatedExpansion(text, diskText)
      ));
      if (diskMessage?.role === message.role && text && canUpgradeDisk) {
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
    const windowStart = Math.max(0, merged.length - 80);
    let upgradedTruncatedDisk = false;
    if (text.length >= 24 && !hasTruncationMarker(text)) {
      for (let i = merged.length - 1; i >= windowStart; i--) {
        const item = merged[i];
        if (!item || item.role !== message.role) continue;
        const diskText = normalizedText(item, stripInputImageMarkers);
        if (isUntruncatedExpansion(text, diskText)) {
          merged[i] = { ...item, text: message.text };
          existingSignatures.add(signature(merged[i], stripInputImageMarkers));
          upgradedTruncatedDisk = true;
          break;
        }
      }
    }
    if (upgradedTruncatedDisk) continue;
    const matchingExtension = text.length >= 24 && merged.slice(windowStart).some((item) => {
      const diskText = normalizedText(item, stripInputImageMarkers);
      return item?.role === message.role && (
        (diskText.length > text.length && isTextExtension(text, diskText)) ||
        isUntruncatedExpansion(diskText, text)
      );
    });
    if (matchingExtension) continue;
    if (message.id) existingIds.set(message.id, merged.length);
    merged.push(message);
    existingSignatures.add(key);
  }
  return merged;
}
