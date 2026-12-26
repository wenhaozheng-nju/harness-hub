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
