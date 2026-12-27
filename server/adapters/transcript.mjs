import fs from "node:fs";
import path from "node:path";

export function transcriptMessageLimit(value, fallback = Infinity) {
  if (value == null || value === "" || String(value).toLowerCase() === "all") return fallback;
  const n = Number(value);
  if (n === 0 || n === Infinity) return Infinity;
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : fallback;
}

export function sliceMessagesPreservingTurns(messages, limit = Infinity) {
  const maxMessages = transcriptMessageLimit(limit);
  if (messages.length <= maxMessages) return messages;
  if (maxMessages === 1) return messages.slice(-1);

  const primaryIndices = [];
  const auxiliaryIndices = [];
  let lastUserIndex = -1;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "user") lastUserIndex = index;
    const isDialogue = message.role === "user" || (message.role === "assistant" && message.phase !== "commentary");
    (isDialogue ? primaryIndices : auxiliaryIndices).push(index);
  }
  const selected = primaryIndices.slice(-maxMessages);
  if (lastUserIndex >= 0 && lastUserIndex < selected[0]) selected[0] = lastUserIndex;
  const auxiliaryBudget = maxMessages - selected.length;
  const indices = auxiliaryBudget > 0 ? selected.concat(auxiliaryIndices.slice(-auxiliaryBudget)) : selected;
  return indices.sort((a, b) => a - b).map((index) => messages[index]);
}

function hasMessagePayload(message) {
  return Boolean(
    message &&
      (String(message.text || "").trim() ||
        (Array.isArray(message.images) && message.images.length > 0))
  );
}

export function isDialogueMessage(message) {
  return Boolean(
    message &&
      (message.role === "user" || (message.role === "assistant" && message.phase !== "commentary")) &&
      hasMessagePayload(message)
  );
}

export function countDialogueMessages(messages) {
  if (!Array.isArray(messages)) return 0;
  let count = 0;
  for (const message of messages) {
    if (isDialogueMessage(message)) count += 1;
  }
  return count;
}

function normalizedMessageSignature(message, stripUserMarkers) {
  const raw =
    message?.role === "user" && typeof stripUserMarkers === "function"
      ? stripUserMarkers(message.text)
      : message?.text;
  const text = String(raw || "").trim();
  const images =
    Array.isArray(message?.images) && message.images.length > 0
      ? message.images.map((im) => im?.url || im?.sourcePath || "").join(",")
      : "";
  return String(message?.role || "") + ":" + text + (images ? "\0" + images : "");
}

export function mergeHubAndNativeMessages({
  hubMsgs = [],
  nativeMsgs = [],
  hubUpdated = 0,
  nativeUpdated = 0,
  nativeDialogueCount = undefined,
  isRunning = false,
  stripUserMarkers = null,
} = {}) {
  const hub = Array.isArray(hubMsgs) ? hubMsgs : [];
  const native = Array.isArray(nativeMsgs) ? nativeMsgs : [];
  const hubDialogues = countDialogueMessages(hub);
  const nativeDialogues = Number.isFinite(nativeDialogueCount)
    ? nativeDialogueCount
    : countDialogueMessages(native);
  const nativeFresherByTime =
    !isRunning &&
    (nativeUpdated > hubUpdated || (nativeUpdated === hubUpdated && nativeDialogues > hubDialogues));

  if (isRunning) {
    return { messages: hub.slice(), nativeIsFresher: false, usedNative: false };
  }
  if (native.length === 0) {
    const hubHasMoreDialogues = Number.isFinite(nativeDialogueCount) && hubDialogues > nativeDialogueCount;
    return {
      messages: hub.slice(),
      nativeIsFresher: !hubHasMoreDialogues && nativeFresherByTime,
      usedNative: false,
    };
  }
  if (hub.length === 0) {
    return { messages: native.slice(), nativeIsFresher: true, usedNative: true };
  }

  const nativeIndexById = new Map();
  const nativeIndexBySig = new Map();
  for (let i = 0; i < native.length; i++) {
    const item = native[i];
    if (!item) continue;
    if (item.id) nativeIndexById.set(String(item.role || "") + ":" + String(item.id), i);
    if (hasMessagePayload(item)) {
      const signature = normalizedMessageSignature(item, stripUserMarkers);
      const matches = nativeIndexBySig.get(signature) || [];
      matches.push(i);
      nativeIndexBySig.set(signature, matches);
    }
  }

  let anchorHubIdx = -1;
  let anchorNativeIdx = -1;
  for (let i = hub.length - 1; i >= 0; i--) {
    const item = hub[i];
    if (!hasMessagePayload(item)) continue;
    const byId = item.id ? nativeIndexById.get(String(item.role || "") + ":" + String(item.id)) : undefined;
    if (byId !== undefined) {
      anchorHubIdx = i;
      anchorNativeIdx = byId;
      break;
    }
    const timestamp = Number(item.createdAtMs || 0);
    const compatible = (nativeIndexBySig.get(normalizedMessageSignature(item, stripUserMarkers)) || []).filter((index) => {
      const candidate = native[index];
      if (item.turnId && candidate.turnId) return item.turnId === candidate.turnId;
      const nativeTimestamp = Number(candidate.createdAtMs || 0);
      return timestamp > 0 && nativeTimestamp > 0 && Math.abs(timestamp - nativeTimestamp) <= 2_000;
    });
    if (compatible.length === 1) {
      anchorHubIdx = i;
      anchorNativeIdx = compatible[0];
      break;
    }
  }

  if (anchorHubIdx < 0) {
    return nativeFresherByTime
      ? { messages: native.slice(), nativeIsFresher: true, usedNative: true }
      : { messages: hub.slice(), nativeIsFresher: false, usedNative: false };
  }

  const hubTail = hub.slice(anchorHubIdx + 1).filter(hasMessagePayload);
  if (hubTail.length === 0) {
    return { messages: native.slice(), nativeIsFresher: nativeFresherByTime, usedNative: true };
  }

  const nativeAfter = native.slice(anchorNativeIdx + 1);
  const nativeHasDialogueAfterAnchor = nativeAfter.some(isDialogueMessage);
  if (!nativeHasDialogueAfterAnchor) {
    const merged = native.slice();
    const seenIds = new Set(merged.filter((m) => m?.id).map((m) => String(m.role || "") + ":" + String(m.id)));
    for (const item of hubTail) {
      const idKey = item.id ? String(item.role || "") + ":" + String(item.id) : "";
      if (idKey && seenIds.has(idKey)) continue;
      if (idKey) seenIds.add(idKey);
      merged.push({ ...item });
    }
    return { messages: merged, nativeIsFresher: false, usedNative: true };
  }

  return nativeFresherByTime
    ? { messages: native.slice(), nativeIsFresher: true, usedNative: true }
    : { messages: hub.slice(), nativeIsFresher: false, usedNative: false };
}

export function mergeAssistantText(previous, incoming) {
  const a = String(previous || "");
  const b = String(incoming || "");
  if (!a || a === b) return b;
  if (!b || a.includes(b)) return a;
  if (b.includes(a)) return b;
  const maxOverlap = Math.min(a.length, b.length);
  const pattern = b.slice(0, maxOverlap);
  const table = new Uint32Array(pattern.length);
  for (let i = 1, j = 0; i < pattern.length; i++) {
    while (j && pattern[i] !== pattern[j]) j = table[j - 1];
    if (pattern[i] === pattern[j]) j++;
    table[i] = j;
  }
  let matched = 0;
  for (let i = a.length - maxOverlap; i < a.length; i++) {
    while (matched && a[i] !== pattern[matched]) matched = table[matched - 1];
    if (a[i] === pattern[matched]) matched++;
  }
  return matched ? a + b.slice(matched) : a + "\n\n" + b;
}

export function mergeTranscriptMessages(previous, incoming) {
  const old = Array.isArray(previous) ? previous : [];
  const next = Array.isArray(incoming) ? incoming : [];
  if (!old.length) return next;
  if (!next.length) return old;
  const merged = old.map((m) => ({ ...m }));
  for (const msg of next) {
    const sameId = msg.id ? merged.find((m) => m.id === msg.id) : undefined;
    if (sameId && sameId.role === msg.role) {
      if (sameId.role === "assistant") sameId.text = mergeAssistantText(sameId.text, msg.text);
      else if (String(msg.text || "").length >= String(sameId.text || "").length) sameId.text = msg.text;
      if (msg.images?.length) sameId.images = msg.images;
      continue;
    }
    const lastSameRole = [...merged].reverse().find((m) => m.role === msg.role);
    if (
      lastSameRole &&
      lastSameRole.text === msg.text &&
      (!msg.id || !lastSameRole.id || msg.id === lastSameRole.id)
    ) {
      continue;
    }
    merged.push({ ...msg });
  }
  return merged;
}

export function parseBrowserEvalResult(ev, { readFileImpl = fs.readFileSync, allowedDir = "" } = {}) {
  if (!ev || typeof ev !== "object") return null;
  const textOf = (obj) => {
    const list = Array.isArray(obj?.content) ? obj.content : [];
    return (list.find((c) => c?.type === "text" && typeof c.text === "string") || list[0] || {}).text;
  };
  const parse = (value) => {
    if (value && typeof value === "object") return value;
    if (typeof value !== "string") return null;
    const body = value.replace(/^\s*\[UNTRUSTED_PAGE_CONTENT[^\]]*\][^\n]*\n?/i, "")
      .replace(/\n?\[END_UNTRUSTED_PAGE_CONTENT[^\]]*\][\s\S]*$/i, "")
      .replace(/\n*(?:Evaluate result|Content) truncated at[\s\S]*$/i, "").trim();
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed === "string") {
        try { return JSON.parse(parsed); } catch {}
      }
      return parsed;
    } catch {}
    const a = body.indexOf("{"), b = body.lastIndexOf("}");
    if (a >= 0 && b > a) {
      try { return JSON.parse(body.slice(a, b + 1)); } catch {}
    }
    return null;
  };
  const sc = ev.structuredContent && typeof ev.structuredContent === "object" ? ev.structuredContent : {};
  const rawText = sc.value ?? textOf(ev);
  let filePath = sc.path || sc.filePath || sc.file || ev.path || ev.filePath || "";
  if (!filePath && typeof rawText === "string") {
    const savedMatch = rawText.match(/\[Saved output:\s*([^\]]+)\]/i);
    if (savedMatch?.[1]) filePath = savedMatch[1].trim();
  }
  if (filePath && allowedDir) {
    const resolvedAllowed = path.resolve(allowedDir);
    const resolved = path.resolve(String(filePath));
    if (resolved.startsWith(resolvedAllowed + path.sep)) {
      try {
        const realAllowed = fs.realpathSync(resolvedAllowed);
        const realResolved = fs.realpathSync(resolved);
        if (!realResolved.startsWith(realAllowed + path.sep)) {
          throw new Error("Path escapes allowedDir via symlink");
        }
        const fileText = String(readFileImpl(realResolved, "utf8"));
        const fileObj = parse(fileText);
        const fileValue = fileObj?.structuredContent?.value ?? (fileObj?.content ? textOf(fileObj) : fileObj);
        const parsed = parse(fileValue);
        if (parsed && typeof parsed === "object") return parsed;
      } catch {}
    }
  }
  if (sc.writtenToFile || sc.truncated || ev.truncated) return null;
  if (typeof rawText === "string" && /(?:Evaluate result|Content) truncated at\s+\d+/i.test(rawText)) {
    const hasClosedEnvelope =
      /^\s*\[UNTRUSTED_PAGE_CONTENT[^\]]*\]/i.test(rawText) &&
      /\[END_UNTRUSTED_PAGE_CONTENT[^\]]*\]/i.test(rawText);
    if (!hasClosedEnvelope) return null;
  }
  return parse(rawText);
}
