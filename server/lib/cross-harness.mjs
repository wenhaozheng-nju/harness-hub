import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeMessageText, toPlainPreview } from "./sanitize.mjs";
import { isLoopbackAddress, safeEqual } from "./security.mjs";

export const MAX_RELAY_DEPTH = 3;
export const MAX_CONCURRENT_RELAYS = 4;
export const MAX_LINKS = 300;
export const MAX_SESSION_MENTIONS = 3;

export const DEFAULT_RELAY_TOKEN_FILE = path.join(os.homedir(), ".harness-hub", "relay-token");
export const DEFAULT_HANDOFF_FILE = path.join(os.homedir(), ".harness-hub", "cross-harness-links.json");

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
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    const tmp = resolved + ".tmp." + process.pid + "." + Date.now();
    fs.writeFileSync(tmp, token + "\n", { mode: 0o600 });
    fs.renameSync(tmp, resolved);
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

function normalizeEndpoint(raw) {
  if (!raw || typeof raw !== "object") return { harness: "", sessionId: "", title: "" };
  return {
    harness: String(raw.harness || "").trim().toLowerCase(),
    sessionId: String(raw.sessionId || "").trim(),
    title: String(raw.title || "").trim().slice(0, 120),
  };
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
    preview: String(raw.preview || "").slice(0, 240),
    createdAtMs: Number(raw.createdAtMs) || fallbackNow,
  };
}

export function createLineageStore(filePath = DEFAULT_HANDOFF_FILE) {
  const storeFile = path.resolve(filePath);

  function loadLinks() {
    try {
      if (!fs.existsSync(storeFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.links) ? parsed.links : [];
      return raw.map((item) => normalizeLink(item)).filter(Boolean).slice(0, MAX_LINKS);
    } catch {
      return [];
    }
  }

  function saveLinks(list) {
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true, mode: 0o700 });
      const tmp = storeFile + ".tmp." + process.pid + "." + Date.now();
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, links: list.slice(0, MAX_LINKS) }, null, 2) + "\n", {
        mode: 0o600,
      });
      fs.renameSync(tmp, storeFile);
    } catch {
      // Ignore write failures in read-only test contexts.
    }
  }

  let links = loadLinks();

  function addLink(raw) {
    const record = normalizeLink(raw);
    if (!record) return null;
    links.unshift(record);
    if (links.length > MAX_LINKS) links = links.slice(0, MAX_LINKS);
    saveLinks(links);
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

  function getRecentLinks(limit = 30) {
    const cap = Math.max(1, Math.min(MAX_LINKS, Number(limit) || 30));
    return links.slice(0, cap);
  }

  function migrateLinkSessionId(harness, oldSessionId, newSessionId) {
    if (!harness || !oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
    let changed = false;
    for (const link of links) {
      if (link.from.harness === harness && link.from.sessionId === oldSessionId) {
        link.from.sessionId = newSessionId;
        changed = true;
      }
      if (link.to.harness === harness && link.to.sessionId === oldSessionId) {
        link.to.sessionId = newSessionId;
        changed = true;
      }
    }
    if (changed) saveLinks(links);
  }

  return {
    storeFile,
    loadLinks: () => links.slice(),
    addLink,
    getSessionLinks,
    getRecentLinks,
    migrateLinkSessionId,
  };
}

function clampString(str, maxChars) {
  const s = String(str || "").trim();
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…";
}

function extractChatMessages(detail) {
  const msgs = Array.isArray(detail?.messages) ? detail.messages : [];
  return msgs.filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.text || "").trim());
}

export function buildSessionSnippet({ detail, harness = "", sessionId = "", mode = "recent", maxTurns = 6 } = {}) {
  const session = detail?.session || {};
  const msgs = extractChatMessages(detail);
  const cap = Math.max(1, Math.min(20, Number(maxTurns) || 6));
  const recent = msgs.slice(-cap * 2);
  const lines = [
    "### Source Session (" + (harness || session.harness || "unknown") + ":" + (sessionId || session.id || "") + ")",
  ];
  if (session.title) lines.push("- Title: " + session.title);
  if (session.cwd) lines.push("- Workspace: " + session.cwd);
  if (session.model) lines.push("- Model: " + session.model);
  lines.push("");

  if (mode === "summary") {
    const userMsgs = recent.filter((m) => m.role === "user");
    const assistantMsgs = recent.filter((m) => m.role === "assistant");
    if (userMsgs.length > 0) {
      lines.push("**Recent User Requests:**");
      for (const m of userMsgs.slice(-3)) {
        lines.push("- " + toPlainPreview(m.text, 220));
      }
      lines.push("");
    }
    if (assistantMsgs.length > 0) {
      lines.push("**Latest Assistant Output:**");
      const last = assistantMsgs[assistantMsgs.length - 1];
      lines.push(clampString(sanitizeMessageText(last.text, { role: "assistant" }), 1800));
    }
  } else {
    for (const m of recent) {
      const label = m.role === "user" ? "User" : "Assistant";
      const clean = clampString(sanitizeMessageText(m.text, { role: m.role }), 1200);
      lines.push("**" + label + ":** " + clean);
      lines.push("");
    }
  }
  return lines.join("\n").trim();
}

export function buildHandoffPrompt({
  sourceHarness,
  sourceSessionId,
  sourceDetail,
  targetHarness,
  mode = "summary",
  maxTurns = 6,
  includeDiff = false,
  diffResult = null,
  note = "",
  customTitle = "",
} = {}) {
  const snippet = buildSessionSnippet({
    detail: sourceDetail,
    harness: sourceHarness,
    sessionId: sourceSessionId,
    mode,
    maxTurns,
  });
  const sections = [
    "## Cross-Harness Context Handoff",
    "Continuing work from " + sourceHarness + ":" + sourceSessionId + " in " + targetHarness + ".",
    "",
    snippet,
  ];

  if (includeDiff && diffResult?.ok && diffResult.isGitRepo && diffResult.diff) {
    sections.push("", "### Workspace Git Diff (" + (diffResult.branch || "HEAD") + ")");
    sections.push("```diff", clampString(diffResult.diff, 3500), "```");
  }

  if (note && String(note).trim()) {
    sections.push("", "### Handoff Instructions", String(note).trim());
  } else {
    sections.push("", "### Handoff Instructions", "Review the context above and continue from the current state.");
  }

  const sourceTitle = sourceDetail?.session?.title || sourceSessionId || "Session";
  const suggestedTitle = String(customTitle || "").trim() || ("Handoff: " + sourceTitle).slice(0, 100);
  const prompt = sections.join("\n").trim();
  return {
    prompt,
    suggestedTitle,
    stats: {
      chars: prompt.length,
      messageCount: extractChatMessages(sourceDetail).length,
      includedDiff: Boolean(includeDiff && diffResult?.diff),
    },
  };
}

export function parseSessionMentionTokens(prompt) {
  const text = String(prompt || "");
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

export async function expandSessionMentions(prompt, { fetchSessionDetail, maxMentions = MAX_SESSION_MENTIONS } = {}) {
  const tokens = parseSessionMentionTokens(prompt).slice(0, maxMentions);
  if (tokens.length === 0 || typeof fetchSessionDetail !== "function") {
    return { prompt: String(prompt || ""), expanded: [] };
  }
  const blocks = [];
  const expanded = [];
  for (const ref of tokens) {
    try {
      const detail = await fetchSessionDetail(ref.harness, ref.sessionId);
      if (!detail) continue;
      blocks.push(
        buildSessionSnippet({
          detail,
          harness: ref.harness,
          sessionId: ref.sessionId,
          mode: "summary",
          maxTurns: 4,
        })
      );
      expanded.push(ref);
    } catch {
      // Skip unavailable referenced sessions gracefully.
    }
  }
  if (blocks.length === 0) {
    return { prompt: String(prompt || ""), expanded: [] };
  }
  const combined =
    "<referenced_sessions>\n" +
    blocks.join("\n\n---\n\n") +
    "\n</referenced_sessions>\n\n" +
    String(prompt || "");
  return { prompt: combined, expanded };
}

export function validateRelayRequest({
  fromHarness = "",
  fromSessionId = "",
  toHarness = "",
  toSessionId = "",
  depth = 0,
  chain = [],
  activeRelays = 0,
} = {}) {
  const cleanTo = String(toHarness || "").trim().toLowerCase();
  if (!cleanTo) {
    return { ok: false, status: 400, error: "Target harness is required" };
  }
  const numDepth = Number(depth) || 0;
  if (numDepth >= MAX_RELAY_DEPTH) {
    return {
      ok: false,
      status: 400,
      error: "Maximum cross-harness relay depth (" + MAX_RELAY_DEPTH + ") exceeded",
    };
  }
  if (Number(activeRelays) >= MAX_CONCURRENT_RELAYS) {
    return {
      ok: false,
      status: 429,
      error: "Too many concurrent relay runs (limit " + MAX_CONCURRENT_RELAYS + ")",
    };
  }
  const normChain = Array.isArray(chain)
    ? chain.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean)
    : String(chain || "")
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
  const targetKey = toSessionId ? cleanTo + ":" + toSessionId : cleanTo;
  if (
    (fromHarness && fromSessionId && toSessionId && fromHarness === cleanTo && fromSessionId === toSessionId) ||
    normChain.includes(targetKey)
  ) {
    return {
      ok: false,
      status: 400,
      error: "Cross-harness relay cycle detected for " + targetKey,
    };
  }
  return {
    ok: true,
    nextDepth: numDepth + 1,
    nextChain: [...normChain, fromHarness && fromSessionId ? fromHarness + ":" + fromSessionId : cleanTo],
  };
}

export function createRelayRegistry({ maxEntries = 100 } = {}) {
  const relays = new Map();
  const waiters = new Map();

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
    const rec = {
      relayId,
      runId: String(entry.runId || ""),
      fromHarness: String(entry.fromHarness || ""),
      fromSessionId: String(entry.fromSessionId || ""),
      toHarness: String(entry.toHarness || ""),
      toSessionId: String(entry.toSessionId || ""),
      status: "running",
      reply: "",
      error: "",
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    relays.set(relayId, rec);
    if (relays.size > maxEntries) {
      const oldest = relays.keys().next().value;
      if (oldest && relays.get(oldest)?.status !== "running") {
        relays.delete(oldest);
      }
    }
    return rec;
  }

  function update(relayId, patch) {
    const rec = relays.get(relayId);
    if (!rec) return null;
    Object.assign(rec, patch, { updatedAtMs: Date.now() });
    if (rec.status !== "running") {
      notify(relayId, rec);
    }
    return rec;
  }

  function get(relayId) {
    return relays.get(relayId) || null;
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

  function waitFor(relayId, timeoutMs = 60_000) {
    const rec = relays.get(relayId);
    if (!rec || rec.status !== "running") return Promise.resolve(rec || null);
    return new Promise((resolve) => {
      let set = waiters.get(relayId);
      if (!set) {
        set = new Set();
        waiters.set(relayId, set);
      }
      const done = (val) => {
        clearTimeout(timer);
        set.delete(done);
        resolve(val);
      };
      const timer = setTimeout(() => {
        set.delete(done);
        resolve(relays.get(relayId) || null);
      }, Math.max(50, Number(timeoutMs) || 60_000));
      timer.unref?.();
      set.add(done);
    });
  }

  return { register, update, get, list, activeCount, waitFor };
}
