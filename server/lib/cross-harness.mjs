import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomicSync } from "./platform.mjs";
import { sanitizeMessageText, toPlainPreview } from "./sanitize.mjs";
import { isLoopbackAddress, safeEqual } from "./security.mjs";

export const MAX_RELAY_DEPTH = 3;
export const MAX_CONCURRENT_RELAYS = 4;
export const MAX_LINKS = 300;
export const MAX_SESSION_MENTIONS = 3;

export const DEFAULT_RELAY_TOKEN_FILE = path.join(os.homedir(), ".harness-hub", "relay-token");
export const DEFAULT_HANDOFF_FILE = path.join(os.homedir(), ".harness-hub", "cross-harness-links.json");

export const HARNESS_LABELS = {
  codex: "Codex",
  claude: "Claude Code",
  copilot: "GitHub Copilot",
  gemini: "Gemini",
  openclaw: "OpenClaw",
  antigravity: "Antigravity",
  ollama: "Ollama",
  demo: "Demo",
};

export const HARNESS_SHORT_LABELS = {
  codex: "Codex",
  claude: "Claude",
  copilot: "Copilot",
  gemini: "Gemini",
  openclaw: "Claw",
  antigravity: "Agy",
  ollama: "Ollama",
  demo: "Demo",
};

export const SESSION_MENTION_RE =
  /@session:((?:remote:[a-z0-9._-]+:)?[a-z0-9][a-z0-9._-]{0,63}):([A-Za-z0-9._@-]{1,180})/g;

export function ensureRelayToken(filePath = DEFAULT_RELAY_TOKEN_FILE) {
  const resolved = path.resolve(filePath);
  try {
    if (fs.existsSync(resolved)) {
      const existing = fs.readFileSync(resolved, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
  } catch {
    // Regenerate below if unreadable.
  }
  const token = crypto.randomBytes(32).toString("hex");
  try {
    writeFileAtomicSync(resolved, token + "\n", {
      mode: 0o600,
      dirMode: 0o700,
      restrictAcl: true,
    });
  } catch {
    // Return generated in-memory token even if directory is read-only.
  }
  return token;
}

export function verifyRelayBearer(req, expectedToken = "") {
  if (!expectedToken) return false;
  if (!isLoopbackAddress(req.socket?.remoteAddress || "")) return false;
  const authHeader = String(req.headers?.authorization || "").trim();
  if (!authHeader.toLowerCase().startsWith("bearer ")) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  return safeEqual(provided, expectedToken);
}

// ---------- Lineage Store ----------

function normalizeEndpoint(raw) {
  if (!raw || typeof raw !== "object") return { harness: "", sessionId: "", title: "" };
  const harness = String(raw.harness || "").trim().toLowerCase();
  const sessionId = String(raw.sessionId || "").trim();
  const title = toPlainPreview(String(raw.title || ""), 120);
  return { harness, sessionId, title };
}

function normalizeLink(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const from = normalizeEndpoint(raw.from);
  const to = normalizeEndpoint(raw.to);
  if (!from.harness || !to.harness) return null;
  return {
    id: String(raw.id || "lnk_" + crypto.randomBytes(5).toString("hex")),
    kind: raw.kind === "relay" ? "relay" : "handoff",
    from,
    to,
    mode: String(raw.mode || "summary"),
    preview: String(raw.preview || raw.note || "").slice(0, 240),
    ...(raw.includeDiff !== undefined ? { includeDiff: Boolean(raw.includeDiff) } : {}),
    createdAtMs: Number(raw.createdAtMs) || fallbackNow,
  };
}

export function createLineageStore(filePath = DEFAULT_HANDOFF_FILE) {
  const storeFile = path.resolve(filePath);

  function loadFromDisk() {
    try {
      if (!fs.existsSync(storeFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.links) ? parsed.links : [];
      return raw.map((item) => normalizeLink(item)).filter(Boolean).slice(0, MAX_LINKS);
    } catch {
      return [];
    }
  }

  function saveToDisk(list) {
    try {
      writeFileAtomicSync(
        storeFile,
        JSON.stringify({ version: 1, links: list.slice(0, MAX_LINKS) }, null, 2) + "\n",
        { mode: 0o600, dirMode: 0o700 }
      );
    } catch {
      // Ignore write failures in read-only test contexts.
    }
  }

  let links = loadFromDisk();

  function addLink(raw) {
    const record = normalizeLink(raw);
    if (!record) return null;
    const existingIdx = links.findIndex((l) => l.id === record.id);
    if (existingIdx >= 0) links.splice(existingIdx, 1);
    links.unshift(record);
    if (links.length > MAX_LINKS) links = links.slice(0, MAX_LINKS);
    saveToDisk(links);
    return record;
  }

  function getSessionLinks(harness, sessionId) {
    const h = String(harness || "").trim().toLowerCase();
    const id = String(sessionId || "").trim();
    return links.filter(
      (l) =>
        (l.from.harness === h && l.from.sessionId === id) ||
        (l.to.harness === h && l.to.sessionId === id)
    );
  }

  function getSessionLinksGrouped(harness, sessionId) {
    const h = String(harness || "").trim().toLowerCase();
    const id = String(sessionId || "").trim();
    if (!h || !id) return { incoming: [], outgoing: [] };
    const incoming = [];
    const outgoing = [];
    for (const l of links) {
      if (l.to.harness === h && l.to.sessionId === id) incoming.push(l);
      if (l.from.harness === h && l.from.sessionId === id) outgoing.push(l);
    }
    return { incoming, outgoing };
  }

  function getRecentLinks(limit = 30) {
    const cap = Math.max(1, Math.min(MAX_LINKS, Number(limit) || 30));
    return links.slice(0, cap);
  }

  function migrateLinkSessionId(harness, oldSessionId, newSessionId) {
    const h = String(harness || "").trim().toLowerCase();
    const oldId = String(oldSessionId || "").trim();
    const newId = String(newSessionId || "").trim();
    if (!h || !oldId || !newId || oldId === newId) return 0;
    let changed = 0;
    for (const link of links) {
      if (link.from.harness === h && link.from.sessionId === oldId) {
        link.from = { ...link.from, sessionId: newId };
        changed++;
      }
      if (link.to.harness === h && link.to.sessionId === oldId) {
        link.to = { ...link.to, sessionId: newId };
        changed++;
      }
    }
    if (changed > 0) saveToDisk(links);
    return changed;
  }

  function updateLinkTitle(harness, sessionId, title) {
    const h = String(harness || "").trim().toLowerCase();
    const sid = String(sessionId || "").trim();
    const cleanTitle = toPlainPreview(String(title || ""), 120);
    if (!h || !sid || !cleanTitle) return 0;
    let changed = 0;
    for (const link of links) {
      if (link.from.harness === h && link.from.sessionId === sid && link.from.title !== cleanTitle) {
        link.from = { ...link.from, title: cleanTitle };
        changed++;
      }
      if (link.to.harness === h && link.to.sessionId === sid && link.to.title !== cleanTitle) {
        link.to = { ...link.to, title: cleanTitle };
        changed++;
      }
    }
    if (changed > 0) saveToDisk(links);
    return changed;
  }

  return {
    storeFile,
    loadLinks: () => links.slice(),
    load: () => {
      links = loadFromDisk();
      return links.slice();
    },
    save: (nextList) => {
      if (Array.isArray(nextList)) {
        links = nextList.map((item) => normalizeLink(item)).filter(Boolean).slice(0, MAX_LINKS);
      }
      saveToDisk(links);
    },
    addLink,
    getSessionLinks,
    getSessionLinksGrouped,
    getRecentLinks,
    migrateLinkSessionId,
    updateLinkTitle,
  };
}

let defaultLineageStore = null;
function getDefaultLineageStore() {
  const target = path.resolve(process.env.HARNESS_HUB_HANDOFF_FILE || DEFAULT_HANDOFF_FILE);
  if (!defaultLineageStore || defaultLineageStore.storeFile !== target) {
    defaultLineageStore = createLineageStore(target);
  }
  return defaultLineageStore;
}

export function migrateLinkSessionId(harness, oldSessionId, newSessionId) {
  return getDefaultLineageStore().migrateLinkSessionId(harness, oldSessionId, newSessionId);
}

// ---------- Bounded Context Packing Helpers ----------

function normalizeDisplayCwd(rawCwd) {
  const s = String(rawCwd || "").trim();
  if (!s || s.startsWith("__")) return "";
  return s;
}

function clampString(str, maxChars) {
  const s = String(str || "").trim();
  if (s.length <= maxChars) return s;
  const suffix = "…";
  return s.slice(0, Math.max(1, maxChars - suffix.length)).trimEnd() + suffix;
}

export function stripInjectedCrossRefs(text) {
  let s = String(text || "").replace(/\r\n?/g, "\n");
  if (!s) return "";
  s = s.replace(/<referenced_sessions>[\s\S]*?<\/referenced_sessions>\s*/gi, "");
  for (const marker of ["\n---\n[跨端引用上下文]", "\n---\n[Cross-Harness Referenced Context]"]) {
    const idx = s.indexOf(marker);
    if (idx >= 0) {
      s = s.slice(0, idx);
    }
  }
  return s.trim();
}

export function stripGiantCodeBlocks(text, maxCodeChars = 900) {
  if (!text) return "";
  let s = String(text || "").replace(/\r\n?/g, "\n");
  s = s.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{120,}/g, "[inline image data omitted]");

  const closedFenceRe = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^ {0,3}\1[ \t]*$/gm;
  s = s.replace(closedFenceRe, (full, fence, lang, body) => {
    if (body.length <= maxCodeChars && full.length <= maxCodeChars + 24) {
      return full;
    }
    const headBudget = Math.max(120, Math.min(320, Math.floor(maxCodeChars * 0.4)));
    const head = body.slice(0, headBudget).trimEnd();
    const omitted = Math.max(0, body.length - head.length);
    return (
      fence +
      (lang || "") +
      "\n" +
      head +
      "\n... [code block truncated, omitted " +
      omitted +
      " chars] ...\n" +
      fence
    );
  });

  const unclosedFenceRe = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n([\s\S]+)$/m;
  s = s.replace(unclosedFenceRe, (full, fence, lang, body) => {
    if (body.length <= maxCodeChars) return full;
    const headBudget = Math.max(120, Math.min(320, Math.floor(maxCodeChars * 0.4)));
    const head = body.slice(0, headBudget).trimEnd();
    const omitted = Math.max(0, body.length - head.length);
    return (
      fence +
      (lang || "") +
      "\n" +
      head +
      "\n... [unclosed code block truncated, omitted " +
      omitted +
      " chars] ...\n" +
      fence
    );
  });

  return s;
}

function cleanTurnText(rawText, { role = "assistant", maxCodeChars = 900, maxTurnChars = 1800 } = {}) {
  let s = sanitizeMessageText(String(rawText || ""), { role });
  if (!s) return "";
  s = stripInjectedCrossRefs(s);
  s = stripGiantCodeBlocks(s, maxCodeChars);
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (s.length > maxTurnChars) {
    s = clampString(s, maxTurnChars);
  }
  return s;
}

function extractChatMessages(detail) {
  const raw = Array.isArray(detail?.messages) ? detail.messages : [];
  const out = [];
  for (const m of raw) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = cleanTurnText(m.text || "", { role: m.role, maxCodeChars: 900, maxTurnChars: 2400 });
    if (text) {
      out.push({ role: m.role, text, createdAtMs: Number(m.createdAtMs) || 0 });
    } else if (m.role === "assistant" && Array.isArray(m.images) && m.images.length > 0) {
      out.push({
        role: "assistant",
        text: "[Generated " + m.images.length + " image(s)]",
        createdAtMs: Number(m.createdAtMs) || 0,
      });
    }
  }
  return out;
}

function selectRecentTurnMessages(messages, maxTurns) {
  if (!messages.length) return [];
  const maxMsgs = Math.max(2, maxTurns * 2);
  let userTurns = 0;
  let startIdx = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    startIdx = i;
    if (messages[i].role === "user") {
      userTurns++;
      if (userTurns >= maxTurns) break;
    }
    if (messages.length - startIdx >= maxMsgs) break;
  }
  return messages.slice(startIdx);
}

export function extractKeyTakeaways(assistantMessages, maxItems = 6) {
  const list = Array.isArray(assistantMessages) ? assistantMessages.filter(Boolean) : [];
  const cap = Math.max(1, Number(maxItems) || 6);
  if (list.length <= cap) return list.slice();
  const tailCount = Math.min(3, cap);
  const headBudget = cap - tailCount;
  const earlier = list.slice(0, list.length - tailCount);
  const picked = [];
  if (headBudget > 0 && earlier.length > 0) {
    const step = earlier.length / headBudget;
    for (let i = 0; i < headBudget; i++) {
      const idx = Math.min(earlier.length - 1, Math.floor(i * step));
      picked.push(earlier[idx]);
    }
  }
  return [...picked, ...list.slice(-tailCount)];
}

export function collectArtifactLines(detail) {
  const seen = new Set();
  const lines = [];
  const pushItem = (label, target) => {
    const t = String(target || "").trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    const l = String(label || "").trim();
    lines.push("- " + (l && l !== t ? l + ": " + t : t));
  };
  const sess = detail?.session || {};
  if (sess.artifactUrl) pushItem("Artifact", sess.artifactUrl);
  if (sess.externalUrl) pushItem("External", sess.externalUrl);
  if (sess.museUrl && sess.museUrl !== sess.artifactUrl) pushItem("Muse", sess.museUrl);
  if (Array.isArray(detail?.artifacts)) {
    for (const a of detail.artifacts.slice(0, 12)) {
      if (!a) continue;
      pushItem(a.title || a.label || a.name || a.kind || "Artifact", a.url || a.externalUrl || a.path || "");
      if (lines.length >= 8) break;
    }
  }
  return lines;
}

export function buildSuggestedHandoffTitle(sourceTitle, { customTitle = "", lang = "en" } = {}) {
  const explicit = String(customTitle || "").trim();
  if (explicit) return explicit.slice(0, 100);
  const clean = toPlainPreview(String(sourceTitle || ""), 72) || (lang === "zh" ? "跨端会话" : "Session");
  if (/^(?:Handoff\s*:|交接\s*[·:：]|承接\s*[·:：])/i.test(clean)) {
    return clean.slice(0, 100);
  }
  const prefix = lang === "zh" ? "交接 · " : "Handoff: ";
  return (prefix + clean).slice(0, 100);
}

function normalizeSnippetArgs(detailOrOpts, maybeOpts) {
  const hasTwoArgs = maybeOpts !== undefined;
  const looksLikeCombinedOpts =
    !hasTwoArgs &&
    detailOrOpts &&
    typeof detailOrOpts === "object" &&
    ("detail" in detailOrOpts ||
      (!("messages" in detailOrOpts) && !("session" in detailOrOpts) && ("harness" in detailOrOpts || "mode" in detailOrOpts || "maxTurns" in detailOrOpts || "turns" in detailOrOpts)));

  if (looksLikeCombinedOpts) {
    return {
      detail: detailOrOpts.detail || null,
      harness: detailOrOpts.harness || "",
      sessionId: detailOrOpts.sessionId || "",
      mode: detailOrOpts.mode || "recent",
      maxTurns: detailOrOpts.turns ?? detailOrOpts.maxTurns ?? 6,
      maxChars: detailOrOpts.maxChars ?? 3200,
    };
  }
  const opts = maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {};
  return {
    detail: detailOrOpts || opts.detail || null,
    harness: opts.harness || "",
    sessionId: opts.sessionId || "",
    mode: opts.mode || "recent",
    maxTurns: opts.turns ?? opts.maxTurns ?? 6,
    maxChars: opts.maxChars ?? 3200,
  };
}

export function buildSessionSnippetDetail(detailOrOpts = {}, maybeOpts) {
  const { detail, harness, sessionId, mode, maxTurns, maxChars } = normalizeSnippetArgs(detailOrOpts, maybeOpts);
  const session = detail?.session || {};
  const resolvedHarness = String(harness || session.harness || "unknown");
  const resolvedId = String(sessionId || session.id || "");
  const title = toPlainPreview(String(session.title || session.explicitName || ""), 100) || resolvedId;
  const cwd = normalizeDisplayCwd(session.projectCwd ?? session.cwd);
  const capTurns = Math.max(1, Math.min(20, Number(maxTurns) || 6));
  const capChars = Math.max(300, Math.min(8000, Number(maxChars) || 3200));

  const msgs = extractChatMessages(detail);
  const recent = selectRecentTurnMessages(msgs, capTurns);

  const headerLines = [
    "### Source Session (" + resolvedHarness + ":" + resolvedId + ")",
  ];
  if (title) headerLines.push("- Title: " + title);
  if (cwd) headerLines.push("- Workspace: " + cwd);
  if (session.model) headerLines.push("- Model: " + session.model);

  const headerBlock = headerLines.join("\n");
  const bodyBudget = Math.max(200, capChars - headerBlock.length - 4);
  let bodyLines = [];
  let turnCount = 0;

  if (recent.length === 0) {
    const fallback = toPlainPreview(session.preview || session.progressText || "", Math.min(400, bodyBudget));
    if (fallback) {
      bodyLines.push(fallback);
      turnCount = 1;
    }
  } else if (mode === "summary") {
    const userMsgs = recent.filter((m) => m.role === "user");
    const assistantMsgs = recent.filter((m) => m.role === "assistant");
    if (userMsgs.length > 0) {
      bodyLines.push("**Recent User Requests:**");
      for (const m of userMsgs.slice(-3)) {
        bodyLines.push("- " + toPlainPreview(m.text, 220));
        turnCount++;
      }
      bodyLines.push("");
    }
    const takeaways = extractKeyTakeaways(assistantMsgs, 3);
    if (takeaways.length > 0) {
      bodyLines.push("**Key Assistant Outputs:**");
      const perItem = Math.max(180, Math.min(800, Math.floor((bodyBudget * 0.65) / takeaways.length)));
      for (const m of takeaways) {
        bodyLines.push("- " + cleanTurnText(m.text, { role: "assistant", maxCodeChars: 600, maxTurnChars: perItem }));
        turnCount++;
      }
    }
  } else {
    const perTurnCap = Math.max(240, Math.min(1200, Math.floor(bodyBudget / Math.max(2, Math.min(recent.length, 6)))));
    const packedRev = [];
    let used = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const label = m.role === "user" ? "User" : "Assistant";
      const clean = cleanTurnText(m.text, { role: m.role, maxCodeChars: 700, maxTurnChars: perTurnCap });
      const block = "**" + label + ":** " + clean;
      const sepCost = packedRev.length > 0 ? 2 : 0;
      if (used + sepCost + block.length > bodyBudget) {
        const rem = bodyBudget - used - sepCost;
        if (packedRev.length === 0 && rem > 60) {
          packedRev.push(clampString(block, rem));
        }
        break;
      }
      packedRev.push(block);
      used += sepCost + block.length;
    }
    const ordered = packedRev.reverse();
    turnCount = ordered.length;
    bodyLines = ordered;
  }

  const bodyBlock = clampString(bodyLines.join("\n\n").trim(), bodyBudget);
  const snippet = clampString(bodyBlock ? headerBlock + "\n\n" + bodyBlock : headerBlock, capChars);

  return {
    snippet,
    turnCount,
    charCount: snippet.length,
    harness: resolvedHarness,
    sessionId: resolvedId,
    title,
    cwd,
  };
}

export function buildSessionSnippet(detailOrOpts = {}, maybeOpts) {
  return buildSessionSnippetDetail(detailOrOpts, maybeOpts).snippet;
}

function buildCompactDiffSection(diffResult, maxDiffChars = 3500) {
  if (!diffResult || !diffResult.ok || !diffResult.isGitRepo) {
    return { text: "", hasDiff: false };
  }
  const files = Array.isArray(diffResult.files) ? diffResult.files : [];
  const rawDiff = String(diffResult.diff || "").trim();
  if (!files.length && !rawDiff) {
    return { text: "", hasDiff: false };
  }

  const branch = diffResult.branch || "HEAD";
  const headerLines = ["### Workspace Git Diff (" + branch + ")"];
  if (files.length > 0) {
    const fileSummary = files.slice(0, 25).map((f) => {
      const p = typeof f === "string" ? f : f.path || f.file || "";
      const st = typeof f === "object" && f.status ? f.status : "M";
      const add = typeof f === "object" ? Number(f.additions ?? f.added ?? 0) : 0;
      const del = typeof f === "object" ? Number(f.deletions ?? f.removed ?? 0) : 0;
      const stat = add || del ? " (+" + add + "/-" + del + ")" : "";
      return "- [" + st + "] " + p + stat;
    });
    if (files.length > 25) {
      fileSummary.push("- ... " + (diffResult.totalFiles || files.length) + " changed files total");
    }
    headerLines.push(...fileSummary);
  }
  const headerPart = headerLines.join("\n");
  if (!rawDiff) {
    return { text: clampString(headerPart, maxDiffChars), hasDiff: true };
  }

  const fenceOverhead = 24;
  const remaining = maxDiffChars - headerPart.length - fenceOverhead;
  if (remaining < 120) {
    return { text: clampString(headerPart, maxDiffChars), hasDiff: true };
  }
  let excerpt = rawDiff;
  if (excerpt.length > remaining) {
    excerpt = excerpt.slice(0, remaining - 24);
    const lastNl = excerpt.lastIndexOf("\n");
    if (lastNl > excerpt.length * 0.65) excerpt = excerpt.slice(0, lastNl);
    excerpt = excerpt.trimEnd() + "\n... [diff truncated]";
  }
  const full = headerPart + "\n\n```diff\n" + excerpt + "\n```";
  return { text: clampString(full, maxDiffChars), hasDiff: true };
}

export function buildHandoffPrompt(opts = {}) {
  const sourceHarness = String(opts.sourceHarness ?? opts.fromHarness ?? "").trim();
  const sourceSessionId = String(opts.sourceSessionId ?? opts.fromSessionId ?? "").trim();
  const sourceDetail = opts.sourceDetail ?? opts.detail ?? null;
  const targetHarness = String(opts.targetHarness ?? opts.toHarness ?? "").trim();
  const normalizedMode = opts.mode === "recent" ? "recent" : "summary";
  const clampedTurns = Math.min(20, Math.max(2, Number(opts.maxTurns ?? opts.recentTurns ?? 6) || 6));
  const includeDiff = opts.includeDiff !== undefined ? Boolean(opts.includeDiff) : Boolean(opts.diffResult);
  const diffResult = opts.diffResult || null;
  const cleanNote = String(opts.note || "").trim().slice(0, 1500);
  const customTitle = String(opts.customTitle ?? opts.title ?? "").trim();

  const totalCap = normalizedMode === "recent" ? 14_000 : 6_000;
  const sess = sourceDetail?.session || {};
  const sourceTitle =
    toPlainPreview(String(sess.title || sess.explicitName || ""), 100) ||
    sourceSessionId ||
    "Session";
  const sourceCwd = normalizeDisplayCwd(sess.projectCwd ?? sess.cwd);
  const suggestedTitle = buildSuggestedHandoffTitle(sourceTitle, { customTitle });

  const fromLabel = HARNESS_LABELS[sourceHarness] || sourceHarness || "source";
  const toLabel = HARNESS_LABELS[targetHarness] || targetHarness || "target";

  const headerLines = [
    "## Cross-Harness Context Handoff",
    "Continuing work from " + sourceHarness + ":" + sourceSessionId + " (" + fromLabel + ") in " + targetHarness + " (" + toLabel + ").",
    "- Source Title: " + sourceTitle,
  ];
  if (sourceCwd) headerLines.push("- Workspace: " + sourceCwd);
  if (sess.model) headerLines.push("- Source Model: " + sess.model);
  headerLines.push(
    "- Handoff Mode: " + (normalizedMode === "recent" ? "recent (" + clampedTurns + " turns)" : "summary")
  );
  const headerBlock = headerLines.join("\n");

  const footerBlock =
    "### Handoff Instructions\n" +
    (cleanNote || "Review the context above and continue from the current state.");

  const diffBudget = Math.min(3500, Math.max(0, totalCap - headerBlock.length - footerBlock.length - 1200));
  const { text: diffBlock, hasDiff } =
    includeDiff && diffBudget >= 240
      ? buildCompactDiffSection(diffResult, diffBudget)
      : { text: "", hasDiff: false };

  const fixedOverhead =
    headerBlock.length + footerBlock.length + (diffBlock ? diffBlock.length + 2 : 0) + 6;
  const bodyBudget = Math.max(400, totalCap - fixedOverhead);

  const allMessages = extractChatMessages(sourceDetail);
  let bodyBlock = "";
  let turnCount = 0;

  if (normalizedMode === "recent") {
    const selected = selectRecentTurnMessages(allMessages, clampedTurns);
    if (selected.length === 0) {
      const fb = toPlainPreview(sess.preview || sess.progressText || "", Math.min(600, bodyBudget));
      bodyBlock = "### Recent Conversation\n" + (fb || "(No extractable messages from source session)");
      turnCount = fb ? 1 : 0;
    } else {
      const prefix = "### Recent Conversation (" + selected.length + " messages)\n";
      const avail = Math.max(200, bodyBudget - prefix.length);
      const perMsgCap = Math.max(280, Math.min(2000, Math.floor(avail / Math.max(2, Math.min(selected.length, 8)))));
      const packedRev = [];
      let used = 0;
      for (let i = selected.length - 1; i >= 0; i--) {
        const m = selected[i];
        const roleTag = m.role === "user" ? "**User**" : "**Assistant**";
        const content = cleanTurnText(m.text, { role: m.role, maxCodeChars: 900, maxTurnChars: perMsgCap });
        const item = roleTag + ":\n" + content;
        const sep = packedRev.length > 0 ? 2 : 0;
        if (used + sep + item.length > avail) {
          const rem = avail - used - sep;
          if (packedRev.length === 0 && rem > 60) packedRev.push(clampString(item, rem));
          break;
        }
        packedRev.push(item);
        used += sep + item.length;
      }
      const ordered = packedRev.reverse();
      turnCount = ordered.length;
      bodyBlock = prefix + ordered.join("\n\n");
    }
  } else {
    const userMsgs = allMessages.filter((m) => m.role === "user");
    const asstMsgs = allMessages.filter((m) => m.role === "assistant");
    const parts = [];

    if (userMsgs.length > 0) {
      const firstGoal = cleanTurnText(userMsgs[0].text, { role: "user", maxCodeChars: 500, maxTurnChars: 520 });
      parts.push("### Initial Goal\n" + firstGoal);
      turnCount++;
    }

    const takeaways = extractKeyTakeaways(asstMsgs, 6);
    if (takeaways.length > 0) {
      const perTakeaway = Math.max(160, Math.min(480, Math.floor((bodyBudget * 0.55) / takeaways.length)));
      const lines = takeaways.map((m, idx) => {
        const text = cleanTurnText(m.text, { role: "assistant", maxCodeChars: 450, maxTurnChars: perTakeaway });
        return (idx + 1) + ". " + text.replace(/\n+/g, " ");
      });
      parts.push("### Key Progress & Takeaways\n" + lines.join("\n"));
      turnCount += takeaways.length;
    }

    if (userMsgs.length > 1) {
      const lastUser = userMsgs[userMsgs.length - 1];
      if (lastUser.text !== userMsgs[0].text) {
        const latestAsk = cleanTurnText(lastUser.text, { role: "user", maxCodeChars: 500, maxTurnChars: 520 });
        parts.push("### Latest User Request\n" + latestAsk);
        turnCount++;
      }
    }

    const artifactLines = collectArtifactLines(sourceDetail);
    if (artifactLines.length > 0) {
      parts.push("### Related Artifacts & Links\n" + artifactLines.join("\n"));
    }

    if (parts.length === 0) {
      const fb = toPlainPreview(sess.preview || sess.progressText || "", Math.min(500, bodyBudget));
      parts.push("### Session Summary\n" + (fb || "(No extractable messages from source session)"));
      if (fb) turnCount = 1;
    }

    bodyBlock = clampString(parts.join("\n\n"), bodyBudget);
  }

  const sections = [headerBlock, bodyBlock];
  if (diffBlock) sections.push(diffBlock);
  sections.push(footerBlock);

  let prompt = sections.filter(Boolean).join("\n\n").trim();
  if (prompt.length > totalCap) {
    const keepTail = (diffBlock ? diffBlock + "\n\n" : "") + footerBlock;
    const availBody = Math.max(120, totalCap - headerBlock.length - keepTail.length - 6);
    prompt = [headerBlock, clampString(bodyBlock, availBody), keepTail].join("\n\n").trim();
    if (prompt.length > totalCap) {
      prompt = clampString(prompt, totalCap);
    }
  }

  return {
    prompt,
    suggestedTitle,
    charCount: prompt.length,
    turnCount,
    hasDiff,
    sourceCwd,
    sourceTitle,
    stats: {
      chars: prompt.length,
      messageCount: allMessages.length,
      turnCount,
      includedDiff: hasDiff,
    },
  };
}

// ---------- @session Mention Expansion ----------

export function parseSessionMentionTokens(prompt) {
  const text = String(prompt || "");
  if (!text || !text.includes("@session:")) return [];
  const matches = [];
  const seen = new Set();
  for (const m of text.matchAll(SESSION_MENTION_RE)) {
    const harness = m[1];
    const sessionId = m[2];
    const key = harness + ":" + sessionId;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({ token: m[0], harness, sessionId });
    if (matches.length >= MAX_SESSION_MENTIONS) break;
  }
  return matches;
}

export async function expandSessionMentions(
  prompt,
  { fetchSessionDetail, maxMentions = MAX_SESSION_MENTIONS, maxPerRefChars = 1900, maxTotalChars = 6000 } = {}
) {
  const tokens = parseSessionMentionTokens(prompt).slice(0, maxMentions);
  if (tokens.length === 0 || typeof fetchSessionDetail !== "function") {
    return { prompt: String(prompt || ""), expanded: [], cited: [] };
  }
  const blocks = [];
  const expanded = [];
  let accChars = 0;

  for (const ref of tokens) {
    try {
      const detail = await fetchSessionDetail(ref.harness, ref.sessionId);
      if (!detail) continue;
      const snippetRes = buildSessionSnippetDetail(detail, {
        harness: ref.harness,
        sessionId: ref.sessionId,
        mode: "summary",
        turns: 4,
        maxChars: maxPerRefChars,
      });
      if (!snippetRes.snippet) continue;
      const block = snippetRes.snippet;
      if (accChars + block.length > maxTotalChars) {
        const rem = maxTotalChars - accChars;
        if (rem < 160) break;
        blocks.push(clampString(block, rem));
        expanded.push({ ...ref, title: snippetRes.title, turnCount: snippetRes.turnCount });
        break;
      }
      blocks.push(block);
      expanded.push({ ...ref, title: snippetRes.title, turnCount: snippetRes.turnCount });
      accChars += block.length + 6;
    } catch {
      // Skip unavailable referenced sessions gracefully.
    }
  }
  if (blocks.length === 0) {
    return { prompt: String(prompt || ""), expanded: [], cited: [] };
  }
  const combined =
    "<referenced_sessions>\n" +
    blocks.join("\n\n---\n\n") +
    "\n</referenced_sessions>\n\n" +
    String(prompt || "");
  return { prompt: combined, expanded, cited: expanded };
}

// ---------- Relay Validation & Registry ----------

export function validateRelayRequest({
  fromHarness = "",
  fromSessionId = "",
  toHarness = "",
  toSessionId = "",
  depth,
  relayDepth,
  chain,
  relayChain,
  activeRelays,
  activeRelayCount,
} = {}) {
  const cleanTo = String(toHarness || "").trim().toLowerCase();
  const cleanFrom = String(fromHarness || "").trim().toLowerCase();
  const cleanFromId = String(fromSessionId || "").trim();
  const cleanToId = String(toSessionId || "").trim();

  if (!cleanTo) {
    return { ok: false, status: 400, code: "INVALID_TARGET_HARNESS", error: "Target harness is required" };
  }
  const numDepth = Number(depth ?? relayDepth ?? 0);
  if (!Number.isFinite(numDepth) || numDepth < 0) {
    return { ok: false, status: 400, code: "INVALID_RELAY_DEPTH", error: "Invalid relay depth" };
  }
  if (numDepth >= MAX_RELAY_DEPTH) {
    return {
      ok: false,
      status: 400,
      code: "RELAY_DEPTH_EXCEEDED",
      error: "Maximum cross-harness relay depth (" + MAX_RELAY_DEPTH + ") exceeded",
    };
  }
  const activeCount = Number(activeRelays ?? activeRelayCount ?? 0) || 0;
  if (activeCount >= MAX_CONCURRENT_RELAYS) {
    return {
      ok: false,
      status: 429,
      code: "RELAY_CONCURRENCY_LIMIT",
      error: "Too many concurrent relay runs (limit " + MAX_CONCURRENT_RELAYS + ")",
    };
  }
  const rawChain = chain !== undefined ? chain : relayChain;
  const normChain = Array.isArray(rawChain)
    ? rawChain.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)
    : String(rawChain || "")
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
  const targetKey = cleanToId ? cleanTo + ":" + cleanToId.toLowerCase() : cleanTo;
  if (
    (cleanFrom && cleanFromId && cleanToId && cleanFrom === cleanTo && cleanFromId === cleanToId) ||
    normChain.includes(targetKey) ||
    normChain.includes(cleanTo) ||
    (!cleanToId && normChain.some((entry) => entry.startsWith(cleanTo + ":")))
  ) {
    return {
      ok: false,
      status: 400,
      code: "RELAY_LOOP_DETECTED",
      error: "Cross-harness relay cycle detected for " + targetKey,
    };
  }
  const sourceKey = cleanFrom && cleanFromId
    ? cleanFrom + ":" + cleanFromId.toLowerCase()
    : cleanFrom;
  const nextChainSet = new Set(normChain);
  if (sourceKey) nextChainSet.add(sourceKey);
  if (targetKey) nextChainSet.add(targetKey);
  return {
    ok: true,
    nextDepth: numDepth + 1,
    nextChain: Array.from(nextChainSet),
  };
}

export function createRelayRegistry({ maxEntries = 100 } = {}) {
  const relays = new Map();
  const byRunId = new Map();
  const waiters = new Map();

  function lookup(id) {
    const key = String(id || "").trim();
    if (!key) return null;
    if (relays.has(key)) return relays.get(key);
    const mappedRelayId = byRunId.get(key);
    if (mappedRelayId && relays.has(mappedRelayId)) return relays.get(mappedRelayId);
    return null;
  }

  function notify(relayId, rec) {
    const set = waiters.get(relayId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(rec);
      } catch {
        // Ignore waiter errors.
      }
    }
    waiters.delete(relayId);
  }

  function register(entry) {
    const relayId = String(entry.relayId || "rly_" + crypto.randomBytes(5).toString("hex"));
    const runId = String(entry.runId || "");
    const toHarness = String(entry.toHarness || entry.harness || "");
    const toSessionId = String(entry.toSessionId || entry.sessionId || "");
    const now = Date.now();
    const rec = {
      relayId,
      runId,
      fromHarness: String(entry.fromHarness || ""),
      fromSessionId: String(entry.fromSessionId || ""),
      toHarness,
      harness: toHarness,
      toSessionId,
      sessionId: toSessionId,
      status: "running",
      reply: "",
      error: "",
      pendingInteraction: null,
      link: entry.link || null,
      createdAtMs: now,
      startedAtMs: now,
      updatedAtMs: now,
      finishedAtMs: 0,
    };
    relays.set(relayId, rec);
    if (runId) byRunId.set(runId, relayId);

    if (relays.size > maxEntries) {
      for (const [oldId, oldRec] of relays.entries()) {
        if (relays.size <= maxEntries) break;
        if (oldRec && oldRec.status !== "running") {
          relays.delete(oldId);
          if (oldRec.runId) byRunId.delete(oldRec.runId);
          waiters.delete(oldId);
        }
      }
    }
    return rec;
  }

  function update(id, patch) {
    const rec = lookup(id);
    if (!rec) return null;
    Object.assign(rec, patch, { updatedAtMs: Date.now() });
    if (patch?.toSessionId) rec.sessionId = patch.toSessionId;
    if (patch?.sessionId) rec.toSessionId = patch.sessionId;
    if (rec.status !== "running") {
      if (!rec.finishedAtMs) rec.finishedAtMs = Date.now();
      notify(rec.relayId, rec);
    }
    return rec;
  }

  function get(id) {
    return lookup(id);
  }

  function list() {
    return Array.from(relays.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  function activeCount() {
    let count = 0;
    for (const r of relays.values()) {
      if (r.status === "running") count++;
    }
    return count;
  }

  function findRunningBySession(harness, sessionId) {
    if (!harness || !sessionId) return null;
    for (const r of relays.values()) {
      if (r.status === "running" && r.toHarness === harness && r.toSessionId === sessionId) {
        return r;
      }
    }
    return null;
  }

  function formatResponse(rec, { timedOut = false } = {}) {
    if (!rec) return null;
    const now = Date.now();
    const durationMs = rec.finishedAtMs
      ? Math.max(0, rec.finishedAtMs - rec.startedAtMs)
      : Math.max(0, now - rec.startedAtMs);
    return {
      ok: rec.status !== "error",
      relayId: rec.relayId,
      runId: rec.runId,
      harness: rec.toHarness,
      sessionId: rec.toSessionId || "",
      status: timedOut ? "timeout" : rec.status,
      reply: rec.reply || "",
      ...(rec.error ? { error: rec.error } : {}),
      pendingInteraction: rec.pendingInteraction || null,
      durationMs,
      link: rec.link || null,
    };
  }

  function waitFor(id, timeoutMs = 60_000) {
    const rec = lookup(id);
    if (!rec || rec.status !== "running") return Promise.resolve(rec || null);
    return new Promise((resolve) => {
      let set = waiters.get(rec.relayId);
      if (!set) {
        set = new Set();
        waiters.set(rec.relayId, set);
      }
      const done = (val) => {
        clearTimeout(timer);
        set.delete(done);
        resolve(val);
      };
      const timer = setTimeout(() => {
        set.delete(done);
        resolve(lookup(rec.relayId) || null);
      }, Math.max(50, Number(timeoutMs) || 60_000));
      timer.unref?.();
      set.add(done);
    });
  }

  async function waitForRelay(id, timeoutMs = 60_000) {
    const rec = await waitFor(id, timeoutMs);
    if (!rec) return null;
    return formatResponse(rec, { timedOut: rec.status === "running" });
  }

  return {
    register,
    update,
    get,
    list,
    activeCount,
    getActiveCount: activeCount,
    findRunningBySession,
    markCompleted: (id, { reply, sessionId } = {}) =>
      update(id, {
        status: "completed",
        pendingInteraction: null,
        ...(typeof reply === "string" && reply.length > 0 ? { reply } : {}),
        ...(sessionId ? { toSessionId: sessionId, sessionId } : {}),
      }),
    markError: (id, { error, sessionId } = {}) =>
      update(id, {
        status: "error",
        pendingInteraction: null,
        error: String(error || "Relay turn failed"),
        ...(sessionId ? { toSessionId: sessionId, sessionId } : {}),
      }),
    markWaitingInput: (id, { interaction, sessionId } = {}) =>
      update(id, {
        status: "waiting_input",
        pendingInteraction: interaction || null,
        ...(sessionId ? { toSessionId: sessionId, sessionId } : {}),
      }),
    markInteractionResolved: (id) => {
      const rec = get(id);
      if (!rec || rec.status !== "waiting_input") return null;
      rec.status = "running";
      rec.pendingInteraction = null;
      return rec;
    },
    waitFor,
    waitForRelay,
    formatResponse,
  };
}
