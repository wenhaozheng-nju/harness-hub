import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPathUnderRoots, isBlockedSystemPath, isSensitiveFilename } from "./security.mjs";

const MAX_SCAN_FILES = 1500;
const MAX_SCAN_DEPTH = 6;
const CACHE_TTL_MS = 15_000;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "coverage",
]);

const scanCache = new Map();

function defaultRoots() {
  return Array.from(new Set([process.cwd(), os.homedir(), os.tmpdir()].filter(Boolean)));
}

export function isSafeBrowseDir(rawDir, allowedRoots = defaultRoots()) {
  if (typeof rawDir !== "string" || !rawDir.trim()) return false;
  try {
    const real = assertPathUnderRoots(rawDir, allowedRoots);
    if (isBlockedSystemPath(real)) return false;
    return fs.statSync(real).isDirectory();
  } catch {
    return false;
  }
}

function walkWorkspaceSync(rootDir) {
  const files = [];
  const dirs = [];
  const stack = [{ dir: rootDir, rel: "", depth: 0 }];

  while (stack.length > 0 && files.length < MAX_SCAN_FILES) {
    const { dir, rel, depth } = stack.pop();
    if (depth > MAX_SCAN_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) break;
      const name = entry.name;
      if (!name || name === "." || name === "..") continue;
      const relPath = rel ? rel + "/" + name : name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        if (name.startsWith(".") && name !== ".github") continue;
        dirs.push(relPath);
        stack.push({ dir: path.join(dir, name), rel: relPath, depth: depth + 1 });
      } else if (entry.isFile()) {
        if (isSensitiveFilename(relPath)) continue;
        files.push(relPath);
      }
    }
  }
  files.sort();
  dirs.sort();
  return { files, dirs };
}

export function scanWorkspaceFiles(rawCwd, allowedRoots = defaultRoots()) {
  if (!isSafeBrowseDir(rawCwd, allowedRoots)) {
    return { files: [], dirs: [] };
  }
  const resolved = assertPathUnderRoots(rawCwd, allowedRoots);
  const cached = scanCache.get(resolved);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { files: cached.files, dirs: cached.dirs };
  }
  const result = walkWorkspaceSync(resolved);
  scanCache.set(resolved, { ts: Date.now(), ...result });
  if (scanCache.size > 32) {
    const oldestKey = scanCache.keys().next().value;
    if (oldestKey) scanCache.delete(oldestKey);
  }
  return result;
}

export async function scanWorkspaceFilesAsync(rawCwd, allowedRoots = defaultRoots()) {
  return scanWorkspaceFiles(rawCwd, allowedRoots);
}

export function scoreMatch(query, primary, secondary = "") {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 10;
  const p = String(primary || "").toLowerCase();
  const s = String(secondary || "").toLowerCase();
  if (p === q) return 1000;
  if (p.startsWith(q)) return 750 - Math.min(200, p.length);
  const base = p.split("/").pop() || p;
  if (base === q) return 900;
  if (base.startsWith(q)) return 680 - Math.min(180, base.length);
  const pIdx = p.indexOf(q);
  if (pIdx >= 0) return 500 - Math.min(200, pIdx);
  const sIdx = s.indexOf(q);
  if (sIdx >= 0) return 260 - Math.min(120, sIdx);

  let qi = 0;
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) qi++;
  }
  if (qi === q.length) return 120;
  return 0;
}

export function getSlashCatalog({
  harness = "all",
  skills = [],
  quickCommands = [],
  isChat = false,
  isRunning = false,
} = {}) {
  const commands = [
    {
      id: "diff",
      command: "/diff",
      label: "/diff",
      category: "workspace",
      description: "Open or summarize current workspace git diff",
      descriptionI18n: {
        en: "Open or summarize current workspace git diff",
        zh: "打开或汇总当前工作区的 Git 变更差异",
      },
      insertText: "/diff ",
      action: "open_diff",
    },
    {
      id: "memory",
      command: "/memory",
      label: "/memory",
      category: "memory",
      description: "Query Unified Cross-Harness Memory (SIM v2)",
      descriptionI18n: {
        en: "Query Unified Cross-Harness Memory (SIM v2)",
        zh: "查询跨 Harness 统一记忆库（SIM v2）",
      },
      insertText: "/memory ",
      action: "open_memory",
    },
    {
      id: "handoff",
      command: "/handoff",
      label: "/handoff",
      category: "cross-harness",
      description: "Hand off current session context to another harness",
      descriptionI18n: {
        en: "Hand off current session context to another harness",
        zh: "将当前会话上下文交接给另一个 Harness",
      },
      insertText: "/handoff ",
      action: "open_handoff",
    },
    {
      id: "model",
      command: "/model",
      label: "/model <name>",
      category: "directive",
      description: "Override model for this turn",
      descriptionI18n: {
        en: "Override model for this turn",
        zh: "为本轮对话临时指定模型",
      },
      insertText: "/model ",
    },
    {
      id: "mode",
      command: "/mode",
      label: "/mode <safe-mode>",
      category: "directive",
      description: "Switch harness execution mode (safe defaults enforced)",
      descriptionI18n: {
        en: "Switch harness execution mode (safe defaults enforced)",
        zh: "切换 Harness 执行模式（默认保持安全权限）",
      },
      insertText: "/mode ",
    },
    {
      id: "help",
      command: "/help",
      label: "/help",
      category: "general",
      description: "Show available commands and shortcuts",
      descriptionI18n: {
        en: "Show available commands and shortcuts",
        zh: "查看可用斜杠命令与快捷键",
      },
      insertText: "/help",
    },
  ];

  if (isChat && isRunning) {
    commands.unshift({
      id: "stop",
      command: "/stop",
      label: "/stop",
      category: "session",
      description: "Interrupt the active run",
      descriptionI18n: {
        en: "Interrupt the active run",
        zh: "中断当前正在进行的回复",
      },
      insertText: "/stop",
      action: "interrupt",
    });
  }

  for (const qc of Array.isArray(quickCommands) ? quickCommands.slice(0, 20) : []) {
    if (!qc?.id || !qc?.label) continue;
    if (qc.harness && harness && harness !== "all" && qc.harness !== harness) continue;
    const descriptionI18n =
      qc.promptI18n && typeof qc.promptI18n === "object"
        ? {
            ...(qc.promptI18n.en ? { en: String(qc.promptI18n.en).slice(0, 90) } : {}),
            ...(qc.promptI18n.zh ? { zh: String(qc.promptI18n.zh).slice(0, 90) } : {}),
          }
        : undefined;
    commands.push({
      id: "qc:" + qc.id,
      command: "/" + qc.id,
      label: qc.label,
      ...(qc.labelI18n ? { labelI18n: qc.labelI18n } : {}),
      category: "quick-command",
      description: String(qc.prompt || "").slice(0, 90),
      ...(descriptionI18n && Object.keys(descriptionI18n).length > 0 ? { descriptionI18n } : {}),
      insertText: qc.prompt || "",
      ...(qc.promptI18n ? { insertTextI18n: qc.promptI18n } : {}),
    });
  }

  for (const sk of Array.isArray(skills) ? skills.slice(0, 40) : []) {
    const folder = typeof sk === "string" ? sk : sk?.folder || sk?.name || "";
    if (!folder) continue;
    commands.push({
      id: "skill:" + folder,
      command: "$" + folder,
      label: "$" + folder,
      category: "skill",
      description:
        typeof sk === "object" && sk?.description
          ? String(sk.description).slice(0, 90)
          : "Invoke skill " + folder,
      insertText: "$" + folder + " ",
    });
  }

  return { commands };
}

export function parseInlineSlashDirectives(harness, rawPrompt) {
  const input = String(rawPrompt || "");
  const lines = input.split("\n");
  const directives = {};
  const remaining = [];
  let scanning = true;

  for (const line of lines) {
    if (scanning) {
      const trimmed = line.trim();
      const modelMatch = trimmed.match(/^\/model\s+(\S+)$/i);
      if (modelMatch) {
        directives.model = modelMatch[1];
        continue;
      }
      const modeMatch = trimmed.match(/^\/mode\s+(\S+)$/i);
      if (modeMatch) {
        directives.mode = modeMatch[1];
        continue;
      }
      if (trimmed === "") {
        continue;
      }
      scanning = false;
    }
    remaining.push(line);
  }

  return {
    harness,
    directives,
    prompt: remaining.join("\n").trim() || input.trim(),
  };
}

export async function searchMentionsAsync({
  q = "",
  cwd = "",
  allowedRoots = defaultRoots(),
  sessions = [],
  skills = [],
  memoryDocs = ["CURRENT.md", "INDEX.md", "SIM.md", "ROBUST.md", "TRANSFER.md"],
  workspaces = [],
  limit = 25,
} = {}) {
  const query = String(q || "").trim();
  const cap = Math.max(1, Math.min(80, Number(limit) || 25));
  const candidates = [];

  for (const sess of Array.isArray(sessions) ? sessions.slice(0, 60) : []) {
    if (!sess?.harness || !sess?.id) continue;
    const token = "@session:" + sess.harness + ":" + sess.id;
    const score = scoreMatch(query, sess.title || sess.id, token + " " + (sess.harness || ""));
    if (score > 0) {
      candidates.push({
        type: "session",
        id: token,
        label: sess.title || sess.id,
        detail: sess.harness + " · " + sess.id,
        insertText: token + " ",
        score: score + (query.startsWith("session:") ? 200 : 0),
      });
    }
  }

  for (const doc of Array.isArray(memoryDocs) ? memoryDocs : []) {
    const name = String(doc || "").trim();
    if (!name) continue;
    const score = scoreMatch(query, name, "memory kb " + name);
    if (score > 0) {
      candidates.push({
        type: "memory",
        id: "memory:" + name,
        label: name,
        detail: "Unified Memory",
        insertText: "@memory:" + name + " ",
        score,
      });
    }
  }

  for (const sk of Array.isArray(skills) ? skills.slice(0, 60) : []) {
    const folder = typeof sk === "string" ? sk : sk?.folder || sk?.name || "";
    if (!folder) continue;
    const score = scoreMatch(query, folder, typeof sk === "object" ? sk.description || "" : "");
    if (score > 0) {
      candidates.push({
        type: "skill",
        id: "skill:" + folder,
        label: "$" + folder,
        detail: "Skill",
        insertText: "$" + folder + " ",
        score,
      });
    }
  }

  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    const base = path.basename(ws) || ws;
    const score = scoreMatch(query, base, ws);
    if (score > 0) {
      candidates.push({
        type: "workspace",
        id: "ws:" + ws,
        label: base,
        detail: ws,
        insertText: "@" + ws + " ",
        score: score - 20,
      });
    }
  }

  if (cwd && isSafeBrowseDir(cwd, allowedRoots)) {
    const { files } = await scanWorkspaceFilesAsync(cwd, allowedRoots);
    for (const relPath of files) {
      const score = scoreMatch(query, relPath);
      if (score > 0) {
        candidates.push({
          type: "file",
          id: "file:" + relPath,
          label: path.basename(relPath),
          detail: relPath,
          insertText: "@" + relPath + " ",
          score: score + 30,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const items = candidates.slice(0, cap).map(({ score: _score, ...rest }) => rest);
  return { items };
}
