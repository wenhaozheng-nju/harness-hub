import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizePathKey, stripWinVerbatimPrefix } from "../lib/platform.mjs";
import { normalizeDomainName } from "./config.mjs";
import {
  atomicWriteJson,
  atomicWriteText,
  readJsonIfExists,
  readTextIfExistsSync,
  scrubSecrets,
  withMemoryLock,
} from "./lock-io.mjs";
import { scanSkills } from "./skills.mjs";

const MAX_PROCESSED_KEYS = 2000;
const MAX_TRANSCRIPT_FILES_PER_SOURCE = 40;
const MAX_TRANSCRIPT_BYTES = 512 * 1024;

export const DEFAULT_FRICTION_PATTERNS = [
  {
    tag: "repeat_mistake",
    patterns: [
      /\b(again and again|same mistake|keeps? failing|broken again|regressed again|recurring (?:bug|issue|failure)|repeatedly fail(?:s|ing)?)\b/i,
      /(反反复复|又错了?|怎么又|为啥又|为什么又|又犯|老是犯|重犯|还是出错)/i,
    ],
  },
  {
    tag: "direct_correction",
    patterns: [
      /\b(that'?s wrong|not what i asked|you misunderstood|you missed|wrong file|incorrect|actually no|i already told you)\b/i,
      /(不对|不是说了|之前说过|说过了|搞错了?|弄错了?|理解错了?|写错了?|算错了?|漏了|不是这个意思)/i,
    ],
  },
  {
    tag: "not_fixed_or_stalled",
    patterns: [
      /\b(still broken|didn'?t fix|not fixed|still failing|still stuck|timed? out again|still errors?)\b/i,
      /(没修好|还是不行|还是报错|还是没|还没搞定|还在卡|又卡住?|为什么没|为啥没)/i,
    ],
  },
  {
    tag: "durable_rule_directive",
    patterns: [
      /\b(never do that again|always remember|from now on|make it a rule|add a guardrail|don'?t repeat this|enforce this)\b/i,
      /(下次不要再|别再|不要再|以后都|记住|举一反三|统一到一个规则|一律)/i,
    ],
  },
];

const WRAPPER_PATTERNS = [
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/g,
  /<environment_context>[\s\S]*?<\/environment_context>/g,
  /<skills_instructions>[\s\S]*?<\/skills_instructions>/g,
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
];

const GENERIC_DIR_SEGMENTS = new Set([
  "",
  ".",
  "..",
  ".learnings",
  ".claude",
  ".codex",
  ".openclaw",
  ".harness-hub",
  ".harness-memory",
  "workspace",
  "workspaces",
  "projects",
  "sessions",
  "state",
  "inbox",
  "tmp",
  "temp",
  "var",
  "home",
  "users",
  "appdata",
  "local",
  "roaming",
  "locallow",
]);

function compileCustomFrictionPatterns(customConfig = {}) {
  const compiled = DEFAULT_FRICTION_PATTERNS.map((g) => ({
    tag: g.tag,
    patterns: [...g.patterns],
  }));
  const extra = [
    ...(Array.isArray(customConfig?.en) ? customConfig.en : []),
    ...(Array.isArray(customConfig?.zh) ? customConfig.zh : []),
  ];
  for (const item of extra) {
    if (typeof item === "string" && item.trim()) {
      try {
        compiled.push({ tag: "custom_friction", patterns: [new RegExp(item, "i")] });
      } catch {}
    } else if (item && typeof item === "object" && typeof item.pattern === "string") {
      try {
        compiled.push({
          tag: String(item.tag || "custom_friction"),
          patterns: [new RegExp(item.pattern, "i")],
        });
      } catch {}
    }
  }
  return compiled;
}

export function cleanPromptText(raw, extraSecretPatterns = []) {
  let text = String(raw || "");
  for (const rx of WRAPPER_PATTERNS) {
    text = text.replace(rx, " ");
  }
  text = text.replace(/^#\s*AGENTS\.md instructions\s*/i, "");
  text = text.replace(/\s+/g, " ").trim();
  return scrubSecrets(text, extraSecretPatterns);
}

function compactText(raw, limit = 240, extraSecretPatterns = []) {
  const clean = scrubSecrets(String(raw || "").replace(/\s+/g, " ").trim(), extraSecretPatterns);
  return clean.length <= limit ? clean : clean.slice(0, limit - 1) + "…";
}

export function detectFrictionTags(text, customFrictionPatterns = {}) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  const groups = compileCustomFrictionPatterns(customFrictionPatterns);
  const tags = [];
  const seen = new Set();
  for (const g of groups) {
    if (g.patterns.some((rx) => rx.test(clean))) {
      if (!seen.has(g.tag)) {
        seen.add(g.tag);
        tags.push(g.tag);
      }
    }
  }
  return tags;
}

export function inferDomainFromPath(rawPath, domainCwdPatterns = {}) {
  const str = stripWinVerbatimPrefix(String(rawPath || "").trim());
  if (!str) return "general";
  const normalized = str.replace(/\\/g, "/");

  if (domainCwdPatterns && typeof domainCwdPatterns === "object") {
    for (const [pattern, domain] of Object.entries(domainCwdPatterns)) {
      if (!pattern || !domain) continue;
      try {
        if (new RegExp(pattern, "i").test(normalized)) {
          return normalizeDomainName(domain);
        }
      } catch {
        if (normalized.toLowerCase().includes(pattern.toLowerCase())) {
          return normalizeDomainName(domain);
        }
      }
    }
  }

  const candidateParts = normalized.split("/").filter(Boolean);
  if (
    candidateParts.length > 0 &&
    /\.(?:md|markdown|jsonl|json|log|txt|sqlite|db|zst)$/i.test(
      candidateParts[candidateParts.length - 1]
    )
  ) {
    candidateParts.pop();
  }

  for (let i = candidateParts.length - 1; i >= 0; i -= 1) {
    const seg = candidateParts[i];
    if (/^[a-z]:$/i.test(seg)) continue;
    if (i > 0 && /^(?:users|home)$/i.test(candidateParts[i - 1])) continue;
    if (/^(?:[a-z]--|-)?(?:users|home)-[^-]+$/i.test(seg)) continue;

    const winClaudeSlug = seg.match(/^([a-z])--users-[^-]+-(.+)$/i);
    const posixClaudeSlug = !winClaudeSlug
      ? seg.match(/^-?(?:users|home)-[^-]+-(.+)$/i)
      : null;
    if (winClaudeSlug || posixClaudeSlug) {
      let rest = winClaudeSlug ? winClaudeSlug[2] : posixClaudeSlug[1];
      const strippedGenericPrefix = rest.replace(
        /^(?:projects?|workspaces?|repos?|code|dev|src)-(.+)$/i,
        "$1"
      );
      if (strippedGenericPrefix) rest = strippedGenericPrefix;
      if (GENERIC_DIR_SEGMENTS.has(rest.toLowerCase()) || rest.startsWith(".")) {
        continue;
      }
      return normalizeDomainName(rest);
    }

    if (GENERIC_DIR_SEGMENTS.has(seg.toLowerCase())) continue;
    if (seg.startsWith(".")) continue;
    return normalizeDomainName(seg);
  }
  return "general";
}

function parseIsoToMs(raw) {
  if (!raw) return 0;
  const ts = Date.parse(String(raw).trim());
  return Number.isFinite(ts) ? ts : 0;
}

function inferLearningPatternKey(entryId, slug, area, body) {
  const mPk = body.match(/^\s*-\s*Pattern-Key:\s*([A-Za-z0-9._-]+)\s*$/im);
  if (mPk) {
    return mPk[1].trim().toLowerCase().replace(/[._]+/g, "-");
  }
  const cleanSlug = String(slug || entryId || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-|-$/g, "");
  return ((area || "general") + "-" + (cleanSlug || "item")).slice(0, 64);
}

export function parseLearningMarkdown(filePath, { domainCwdPatterns = {}, extraSecretPatterns = [] } = {}) {
  const raw = readTextIfExistsSync(filePath, 256 * 1024);
  if (!raw) return [];

  // Mask fenced code blocks so markdown examples do not trigger false entries
  const masked = raw.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, " "));
  const headingRe = /^##\s+([^\n]+)$/gm;
  const matches = Array.from(masked.matchAll(headingRe));
  const items = [];

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const hdr = m[1].trim();
    const start = m.index + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : raw.length;
    const block = raw.slice(start, end).trim();

    const idMatch = hdr.match(/^\[([A-Z]+-[0-9A-Za-z-]+)\]\s*(.*)$/);
    if (idMatch) {
      const entryId = idMatch[1].trim();
      const slug = idMatch[2].trim();
      const prioM = block.match(/\*\*Priority\*\*:\s*([A-Za-z_-]+)/i);
      const statM = block.match(/\*\*Status\*\*:\s*([A-Za-z_-]+)/i);
      const areaM = block.match(/\*\*Area\*\*:\s*([A-Za-z0-9_.-]+)/i);
      const logM = block.match(/\*\*Logged\*\*:\s*([^\n]+)/i);
      const sumM = block.match(/###\s+Summary\s+([\s\S]+?)(?=\n###\s+|$)/i);
      const fixM = block.match(/###\s+(?:Suggested Fix|Details)\s+([\s\S]+?)(?=\n###\s+|$)/i);
      const summaryRaw = (sumM ? sumM[1] : slug).replace(/<!--[\s\S]*?-->/g, "");
      const area = normalizeDomainName(areaM ? areaM[1] : inferDomainFromPath(filePath, domainCwdPatterns));
      const status = (statM ? statM[1] : "pending").toLowerCase();
      const priority = (prioM ? prioM[1] : "medium").toLowerCase();
      const loggedMs = parseIsoToMs(logM ? logM[1] : "");
      const patternKey = inferLearningPatternKey(entryId, slug, area, block);
      items.push({
        id: entryId,
        pattern_key: patternKey,
        priority,
        status,
        area,
        logged_ms: loggedMs,
        summary: compactText(summaryRaw, 220, extraSecretPatterns),
        suggested_fix: compactText(fixM ? fixM[1] : "", 220, extraSecretPatterns),
        source_file: filePath,
      });
      continue;
    }

    const datedMatch = hdr.match(/^(\d{4}-\d{2}-\d{2})\s*[—\-]+\s*(.+)$/);
    if (datedMatch) {
      const dateStr = datedMatch[1];
      const title = compactText(datedMatch[2].replace(/<!--[\s\S]*?-->/g, ""), 160, extraSecretPatterns);
      const slugKey = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
      const area = inferDomainFromPath(filePath, domainCwdPatterns);
      items.push({
        id: "LEARN-" + dateStr.replace(/-/g, "") + "-" + (slugKey.slice(0, 16) || "note"),
        pattern_key: area + "-" + (slugKey || "note"),
        priority: "medium",
        status: "pending",
        area,
        logged_ms: parseIsoToMs(dateStr),
        summary: title,
        suggested_fix: compactText(block, 220, extraSecretPatterns),
        source_file: filePath,
      });
    }
  }
  return items;
}

function collectLearningFiles({ memoryDir, workspaces = [], homeDir }) {
  const dirs = [];
  if (memoryDir) dirs.push(path.join(memoryDir, ".learnings"));
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (ws) dirs.push(path.join(path.resolve(String(ws)), ".learnings"));
  }
  if (homeDir) {
    dirs.push(path.join(homeDir, ".openclaw", "workspace", ".learnings"));
    dirs.push(path.join(homeDir, ".openclaw", ".learnings"));
  }

  const files = [];
  const seenReal = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".md") || ent.name === "FEATURE_REQUESTS.md") continue;
      const full = path.join(dir, ent.name);
      try {
        const rpKey = normalizePathKey(fs.realpathSync(full));
        if (seenReal.has(rpKey)) continue;
        seenReal.add(rpKey);
        files.push(full);
      } catch {}
    }
  }
  return files.sort();
}

export function scanLearnings({
  memoryDir,
  workspaces = [],
  homeDir = os.homedir(),
  memoryJson = {},
  sinceMs = 0,
  processedKeys = new Set(),
  domainCwdPatterns = {},
  extraSecretPatterns = [],
} = {}) {
  const mdFiles = collectLearningFiles({ memoryDir, workspaces, homeDir });
  const parsedAll = [];
  for (const mf of mdFiles) {
    parsedAll.push(...parseLearningMarkdown(mf, { domainCwdPatterns, extraSecretPatterns }));
  }
  if (parsedAll.length === 0) return [];

  const simBlob = JSON.stringify(memoryJson || {}).toLowerCase().replace(/[_.]/g, "-");
  const grouped = new Map();
  for (const item of parsedAll) {
    if (!grouped.has(item.pattern_key)) grouped.set(item.pattern_key, []);
    grouped.get(item.pattern_key).push(item);
  }

  const prioRank = { critical: 4, high: 3, medium: 2, low: 1 };
  const promotions = [];
  for (const [pkey, entries] of grouped.entries()) {
    const activeEntries = entries.filter((e) => e.status === "pending" || e.status === "in_progress");
    if (activeEntries.length === 0) continue;
    let maxPrio = "low";
    let latestMs = 0;
    for (const e of entries) {
      if ((prioRank[e.priority] || 0) > (prioRank[maxPrio] || 0)) maxPrio = e.priority;
      if (e.logged_ms > latestMs) latestMs = e.logged_ms;
    }
    const isRecurring = entries.length >= 2;
    const isHigh = maxPrio === "high" || maxPrio === "critical";
    const isFresh = sinceMs > 0 && latestMs >= sinceMs;
    if (!isRecurring && !isHigh && !isFresh) continue;

    const ids = entries.map((e) => e.id);
    const alreadyInSim =
      simBlob.includes(pkey) ||
      ids.some((eid) => simBlob.includes(eid.toLowerCase().replace(/[_.]/g, "-")));
    if (alreadyInSim) continue;

    const dedupKey = "learn:" + pkey + ":" + entries.length;
    if (processedKeys.has(dedupKey)) continue;

    const rep = activeEntries[activeEntries.length - 1];
    promotions.push({
      pattern_key: pkey,
      dedup_key: dedupKey,
      entry_ids: ids,
      occurrence_count: entries.length,
      count: entries.length,
      priority: maxPrio,
      area: rep.area,
      summary: rep.summary,
      suggested_fix: rep.suggested_fix,
      source_files: Array.from(new Set(entries.map((e) => e.source_file))).sort(),
      reason: isRecurring ? "recurring_pattern" : (isHigh ? "high_priority_pending" : "recent_pending"),
    });
  }

  return promotions.sort(
    (a, b) =>
      b.occurrence_count - a.occurrence_count ||
      (prioRank[b.priority] || 0) - (prioRank[a.priority] || 0) ||
      a.pattern_key.localeCompare(b.pattern_key)
  );
}

function collectRecentJsonlFiles(rootDir, sinceMs, maxFiles = MAX_TRANSCRIPT_FILES_PER_SOURCE) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const found = [];
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && found.length < maxFiles * 4) {
    const { dir, depth } = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= sinceMs) {
            found.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch {}
      } else if (ent.isDirectory() && depth < 4 && !ent.name.startsWith(".")) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles).map((f) => f.path);
}

function extractTextFromMessageContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && (part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
          return String(part.text || "");
        }
        return "";
      })
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function scanJsonlTranscriptFile(filePath, defaultHarness, {
  sinceMs,
  domainCwdPatterns,
  customFrictionPatterns,
  extraSecretPatterns,
}) {
  const raw = readTextIfExistsSync(filePath, MAX_TRANSCRIPT_BYTES);
  if (!raw) return null;

  const lines = raw.split(/\r?\n/);
  const matchedUserMessages = [];
  const frictionTagSet = new Set();
  let latestAssistant = "";
  let detectedCwd = "";
  let harness = defaultHarness;
  let threadId = path.basename(filePath, ".jsonl");
  let firstUserTitle = "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    if (obj.cwd && !detectedCwd) detectedCwd = String(obj.cwd);
    if (obj.payload?.cwd && !detectedCwd) detectedCwd = String(obj.payload.cwd);
    if (obj.harness) harness = String(obj.harness);
    if (obj.sessionId) threadId = String(obj.sessionId);
    if (obj.thread_id) threadId = String(obj.thread_id);
    if (obj.type === "session_meta" && obj.payload?.id) threadId = String(obj.payload.id);

    let role = "";
    let msgText = "";
    let tsMs = 0;

    if (obj.role && (obj.text !== undefined || obj.content !== undefined)) {
      role = String(obj.role).toLowerCase();
      msgText = obj.text !== undefined ? String(obj.text) : extractTextFromMessageContent(obj.content);
      tsMs = parseIsoToMs(obj.timestamp || obj.at || obj.created_at) || Number(obj.ts_ms || 0);
    } else if (obj.type === "user" || obj.type === "assistant") {
      role = obj.type;
      msgText = extractTextFromMessageContent(obj.message?.content ?? obj.content ?? obj.text);
      tsMs = parseIsoToMs(obj.timestamp || obj.created_at);
    } else if (obj.type === "response_item" && obj.payload?.type === "message") {
      role = String(obj.payload.role || "").toLowerCase();
      msgText = extractTextFromMessageContent(obj.payload.content);
      tsMs = parseIsoToMs(obj.timestamp);
    }

    if (!msgText) continue;
    if (role === "user") {
      const cleaned = cleanPromptText(msgText, extraSecretPatterns);
      if (!cleaned) continue;
      if (!firstUserTitle) firstUserTitle = compactText(cleaned, 90, extraSecretPatterns);
      if (tsMs && sinceMs && tsMs < sinceMs) continue;
      const tags = detectFrictionTags(cleaned, customFrictionPatterns);
      if (tags.length > 0) {
        for (const t of tags) frictionTagSet.add(t);
        matchedUserMessages.push({
          at: tsMs ? new Date(tsMs).toISOString() : "",
          text: compactText(cleaned, 240, extraSecretPatterns),
          tags,
        });
      }
    } else if (role === "assistant") {
      latestAssistant = compactText(msgText, 260, extraSecretPatterns);
    }
  }

  if (matchedUserMessages.length === 0) return null;
  return {
    harness,
    thread_id: threadId,
    title: firstUserTitle || threadId,
    domain: inferDomainFromPath(detectedCwd || filePath, domainCwdPatterns),
    friction_tags: Array.from(frictionTagSet).sort(),
    matched_user_messages: matchedUserMessages.slice(-6),
    latest_agent_resolution: latestAssistant,
  };
}

export function scanLocalTranscripts({
  memoryDir,
  homeDir = os.homedir(),
  sinceMs = 0,
  processedKeys = new Set(),
  domainCwdPatterns = {},
  customFrictionPatterns = {},
  extraSecretPatterns = [],
} = {}) {
  const sources = [];
  if (memoryDir) {
    sources.push({ dir: path.join(memoryDir, "state", "inbox"), harness: "inbox" });
  }
  if (homeDir) {
    sources.push({ dir: path.join(homeDir, ".claude", "projects"), harness: "claude-code" });
    sources.push({ dir: path.join(homeDir, ".codex", "sessions"), harness: "codex" });
  }

  const threads = [];
  const seenThreadIds = new Set();
  for (const src of sources) {
    const files = collectRecentJsonlFiles(src.dir, sinceMs);
    for (const file of files) {
      const hit = scanJsonlTranscriptFile(file, src.harness, {
        sinceMs,
        domainCwdPatterns,
        customFrictionPatterns,
        extraSecretPatterns,
      });
      if (!hit) continue;
      const dedupKey = "thread:" + hit.harness + ":" + hit.thread_id + ":" + hit.matched_user_messages.length;
      if (processedKeys.has(dedupKey) || seenThreadIds.has(hit.thread_id)) continue;
      seenThreadIds.add(hit.thread_id);
      threads.push({ ...hit, dedup_key: dedupKey });
    }
  }
  return threads;
}

export function scanKbAndSkillDrift({
  memoryJson = {},
  prevCatalog = [],
  skillRoots = [],
  activeDomains = new Set(),
  extraSecretPatterns = [],
} = {}) {
  const unresolvedEntries = [];
  for (const entry of Array.isArray(memoryJson?.entries) ? memoryJson.entries : []) {
    if (entry.entry_kind === "guardrail") continue;
    const activeAttempts = (entry.attempts || []).filter(
      (a) => a.install_state !== "superseded" && a.install_state !== "reverted"
    );
    const latest = activeAttempts.length > 0 ? activeAttempts[activeAttempts.length - 1] : null;
    const status = latest?.observed?.status || "unmeasured";
    const missed = Array.isArray(latest?.observed?.missed_targets) ? latest.observed.missed_targets : [];
    if (["unmeasured", "partial", "regressed"].includes(status) || missed.length > 0) {
      const dom = normalizeDomainName(entry.domain || "general");
      unresolvedEntries.push({
        id: entry.id,
        domain: dom,
        status,
        missed_targets: missed,
        touched_today: activeDomains.has(dom),
      });
    }
  }

  const prevDiverged = new Set(
    (Array.isArray(prevCatalog) ? prevCatalog : [])
      .filter((c) => c?.status === "diverged")
      .map((c) => c.folder)
  );

  const liveMatrix = scanSkills(skillRoots, { extraSecretPatterns });
  const liveDiverged = liveMatrix.catalog.filter((c) => c.status === "diverged").map((c) => c.folder).sort();
  const newlyDiverged = liveDiverged.filter((f) => !prevDiverged.has(f));
  const unlinkedCopies = liveMatrix.catalog.filter((c) => c.physical_duplicate).map((c) => c.folder).sort();

  return {
    unresolved_entries: unresolvedEntries,
    diverged_skills: liveDiverged,
    newly_diverged_skills: newlyDiverged,
    unlinked_copy_skills: unlinkedCopies,
  };
}

export function buildHardGateEscalations({ correctionThreads = [], kbDrift = {}, learningPromotions = [] } = {}) {
  const gates = [];
  const domainFrictionCounts = new Map();
  const repeatThreads = [];

  for (const t of correctionThreads) {
    const dom = String(t.domain || "general");
    const count = Math.max(1, (t.matched_user_messages || []).length);
    domainFrictionCounts.set(dom, (domainFrictionCounts.get(dom) || 0) + count);
    if ((t.friction_tags || []).includes("repeat_mistake")) {
      repeatThreads.push((t.harness || "local") + ":" + t.thread_id);
    }
  }

  if (repeatThreads.length > 0) {
    gates.push({
      gate_id: "repeat_mistake_detected",
      kind: "repeat_mistake_detected",
      severity: "high",
      level: "high",
      domain: "cross-harness",
      reason: "Repeated mistake detected in user feedback; inspect existing SIM attempts and harden deterministic checks.",
      targets: repeatThreads,
    });
  }

  const hotDomains = Array.from(domainFrictionCounts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([d, cnt]) => d + "(" + cnt + ")");
  if (hotDomains.length > 0) {
    gates.push({
      gate_id: "multi_friction_domain",
      kind: "multi_friction_domain",
      severity: "high",
      level: "high",
      domain: hotDomains.join(","),
      reason: "Multiple friction signals occurred in the same domain within the scan window; consolidate a durable rule.",
      targets: hotDomains,
    });
  }

  if (Array.isArray(kbDrift.newly_diverged_skills) && kbDrift.newly_diverged_skills.length > 0) {
    gates.push({
      gate_id: "newly_diverged_skill_detected",
      kind: "newly_diverged_skill_detected",
      severity: "high",
      level: "high",
      domain: "skills",
      reason: "Newly diverged skill copies detected across harness roots; inspect diffs before reconciling.",
      targets: [...kbDrift.newly_diverged_skills],
    });
  }

  if (learningPromotions.length > 0) {
    gates.push({
      gate_id: "recurring_learning_promotion_pending",
      kind: "recurring_learning_promotion_pending",
      severity: "normal",
      level: "normal",
      domain: "memory-hygiene",
      reason: "Pending recurring or high-priority patterns in .learnings are ready for promotion into SIM.",
      targets: learningPromotions.map((p) => p.pattern_key),
    });
  }

  return gates;
}

export function renderReflectionMarkdown(report) {
  const lines = [
    "# Reflection Scan (" + report.generated_at + ")",
    "",
    "- Window: " + report.window_start + " -> " + report.generated_at + " (" + report.window_hours + "h)",
    "- Action required: " + String(Boolean(report.action_required)),
    "- Escalation level: " + (report.escalation_level || "none"),
    "- Friction threads: " + (report.correction_threads?.length || 0),
    "- Pending .learnings promotions: " + (report.learning_promotions?.length || 0),
    "- Newly diverged skills: " + (report.kb_drift?.newly_diverged_skills?.length || 0),
    "",
  ];

  if (report.hard_gate_escalations?.length) {
    lines.push("## Escalations", "");
    for (const g of report.hard_gate_escalations) {
      lines.push("- **[" + g.severity.toUpperCase() + "] " + g.gate_id + "** (" + g.domain + "): " + g.reason + " -> " + g.targets.join(", "));
    }
    lines.push("");
  }

  if (report.correction_threads?.length) {
    lines.push("## Friction Threads", "");
    for (const t of report.correction_threads) {
      lines.push("- **[" + t.harness + "] " + t.title + "** (" + t.thread_id + ", domain=" + t.domain + ", tags=" + t.friction_tags.join(",") + ")");
      for (const m of t.matched_user_messages || []) {
        lines.push("  - " + (m.at ? "[" + m.at + "] " : "") + m.text);
      }
    }
    lines.push("");
  }

  if (report.learning_promotions?.length) {
    lines.push("## Pending .learnings Promotions", "");
    for (const p of report.learning_promotions) {
      lines.push("- **" + p.pattern_key + "** (count=" + p.occurrence_count + ", priority=" + p.priority + ", area=" + p.area + "): " + p.summary);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export async function runReflectionScan({
  memoryDir,
  homeDir = os.homedir(),
  workspaces = [],
  skillRoots = [],
  config = {},
  hours = 24,
  dryRun = false,
} = {}) {
  const nowMs = Date.now();
  const cleanHours = Number.isFinite(Number(hours)) ? Math.min(168, Math.max(1, Number(hours))) : 24;
  const stateDir = path.join(memoryDir, "state");
  const statePath = path.join(stateDir, "reflection-state.json");
  const prevState = (await readJsonIfExists(statePath, {})) || {};
  const watermarkMs = Number(prevState.last_watermark_ms || 0);
  const windowFloorMs = nowMs - cleanHours * 3600 * 1000;
  const sinceMs = watermarkMs > windowFloorMs && !dryRun ? watermarkMs : windowFloorMs;
  const processedKeys = new Set(Array.isArray(prevState.processed_keys) ? prevState.processed_keys : []);

  const dataDir = path.join(memoryDir, "data");
  const memoryJson = (await readJsonIfExists(path.join(dataDir, "memory.json"), { entries: [] })) || { entries: [] };
  const prevCatalog = (await readJsonIfExists(path.join(dataDir, "skill-catalog.json"), [])) || [];
  const extraSecretPatterns = Array.isArray(config.customSecretPatterns) ? config.customSecretPatterns : [];
  const domainCwdPatterns = config.domainCwdPatterns || {};

  const correctionThreads = scanLocalTranscripts({
    memoryDir,
    homeDir,
    sinceMs,
    processedKeys,
    domainCwdPatterns,
    customFrictionPatterns: config.frictionPatterns,
    extraSecretPatterns,
  });

  const learningPromotions = scanLearnings({
    memoryDir,
    workspaces,
    homeDir,
    memoryJson,
    sinceMs,
    processedKeys,
    domainCwdPatterns,
    extraSecretPatterns,
  });

  const activeDomains = new Set([
    ...correctionThreads.map((t) => t.domain),
    ...learningPromotions.map((p) => p.area),
  ]);

  const kbDrift = scanKbAndSkillDrift({
    memoryJson,
    prevCatalog,
    skillRoots,
    activeDomains,
    extraSecretPatterns,
  });

  const hardGateEscalations = buildHardGateEscalations({
    correctionThreads,
    kbDrift,
    learningPromotions,
  });

  const escalationLevel = hardGateEscalations.some((g) => g.severity === "high")
    ? "high"
    : (hardGateEscalations.length > 0 ? "normal" : "none");
  const actionRequired = Boolean(
    hardGateEscalations.length > 0 ||
    correctionThreads.length > 0 ||
    learningPromotions.length > 0 ||
    kbDrift.newly_diverged_skills.length > 0
  );

  const generatedAt = new Date(nowMs).toISOString();
  const candidates = [
    ...learningPromotions.map((p) => ({
      id: p.pattern_key,
      title: p.pattern_key,
      pattern: p.pattern_key,
      severity: p.priority,
      count: p.occurrence_count,
      domain: p.area || "general",
      summary: p.summary,
      suggestedFix: p.suggested_fix || "",
      source: "learnings",
    })),
    ...correctionThreads.map((t) => ({
      id: t.thread_id,
      title: t.title || t.thread_id,
      pattern: (t.friction_tags || []).join(", ") || "friction",
      severity: (t.friction_tags || []).includes("repeat_mistake") ? "high" : "medium",
      count: (t.matched_user_messages || []).length,
      domain: t.domain || "general",
      summary: (t.matched_user_messages || []).map((m) => m.text).join(" | ").slice(0, 260),
      source: t.harness || "transcript",
    })),
    ...(kbDrift.newly_diverged_skills || []).map((folder) => ({
      id: "skill-drift-" + folder,
      title: "Diverged skill: " + folder,
      pattern: "newly_diverged_skill",
      severity: "high",
      count: 1,
      domain: "skills",
      summary: "Skill folder " + folder + " diverged across harness roots; inspect diffs before linking.",
      source: "skills",
    })),
  ];
  const report = {
    generated_at: generatedAt,
    window_hours: cleanHours,
    window_start: new Date(sinceMs).toISOString(),
    action_required: actionRequired,
    escalation_level: escalationLevel,
    correction_threads: correctionThreads,
    learning_promotions: learningPromotions,
    kb_drift: kbDrift,
    hard_gate_escalations: hardGateEscalations,
    candidates,
  };
  report.summary_md = renderReflectionMarkdown(report);
  report.markdown = report.summary_md;
  report.summary = report.summary_md;

  if (!dryRun) {
    const nextKeys = Array.from(processedKeys);
    for (const t of correctionThreads) {
      if (t.dedup_key) nextKeys.push(t.dedup_key);
    }
    for (const p of learningPromotions) {
      if (p.dedup_key) nextKeys.push(p.dedup_key);
    }
    const boundedKeys = Array.from(new Set(nextKeys)).slice(-MAX_PROCESSED_KEYS);
    await withMemoryLock(dataDir, async () => {
      await atomicWriteJson(statePath, {
        last_run_at: generatedAt,
        last_watermark_ms: nowMs,
        processed_keys: boundedKeys,
      });
      const reportFile = path.join(stateDir, "reports", generatedAt.slice(0, 10) + ".md");
      await atomicWriteText(reportFile, report.summary_md);
    });
  }

  return report;
}
