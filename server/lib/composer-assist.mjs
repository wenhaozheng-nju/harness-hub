import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execCliFile, normalizePathKey } from "./platform.mjs";
import {
  assertPathUnderRoots,
  isBlockedSystemPath,
  isSensitiveFilename,
  sanitizeChildEnv,
} from "./security.mjs";

const MAX_SCAN_FILES = 2500;
const MAX_SCAN_DIRS = 350;
const MAX_SCAN_DEPTH = 6;
const CACHE_TTL_MS = 15_000;
const MAX_CACHED_CWDS = 32;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".venv",
  "venv",
  "target",
  "coverage",
  ".idea",
  ".vscode",
  "Pods",
  "DerivedData",
  ".Trash",
  "$Recycle.Bin",
  "System Volume Information",
]);
const SKIP_DIRS_LOWER = new Set(Array.from(SKIP_DIRS, (d) => d.toLowerCase()));

function isSkippedDir(name) {
  if (!name) return false;
  return process.platform === "win32"
    ? SKIP_DIRS_LOWER.has(name.toLowerCase())
    : SKIP_DIRS.has(name);
}

const RG_FILES_ARGS = [
  "--files",
  "--max-depth",
  String(MAX_SCAN_DEPTH),
  "--glob",
  "!.git/**",
  "--glob",
  "!node_modules/**",
  "--glob",
  "!__pycache__/**",
  "--glob",
  "!.venv/**",
  "--glob",
  "!venv/**",
  "--glob",
  "!dist/**",
  "--glob",
  "!build/**",
  "--glob",
  "!target/**",
  "--glob",
  "!coverage/**",
  "--glob",
  "!.DS_Store",
  "--glob",
  "!.env*",
];

// Bypass directives & permission modes explicitly excluded from safe open-source defaults.
const BLOCKED_BYPASS_COMMANDS = new Set(["full", "allow-all", "turbo", "bypass"]);
const BLOCKED_BYPASS_MODES = new Set([
  "danger-full-access",
  "allow-all",
  "bypasspermissions",
  "bypass",
  "turbo",
  "full",
]);

const SAFE_EFFORT_LEVELS = new Set(["none", "minimal", "low", "medium", "high", "persistent", "xhigh", "max", "ultra"]);
const SAFE_THINK_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
const SAFE_SANDBOX_VALUES = new Set(["sandbox", "read-only", "workspace-write"]);

const TEMPLATE_PROMPTS = {
  review: {
    en: "Please perform a systematic code review focusing on edge-case bugs, concurrency/race risks, performance bottlenecks, and actionable fixes:",
    zh: "请对相关代码做一次系统化审查，重点核查边界 bug、并发竞态风险、性能瓶颈并给出可落地的修复建议：",
  },
  fix: {
    en: "Please identify the root cause from concrete runtime evidence first, then implement a complete fix and verify end-to-end:",
    zh: "请先查明根因与真实运行证据，再实施彻底修复并完成端到端验收：",
  },
  summary: {
    en: "Please summarize completed items, concrete verification evidence, remaining risks, and next steps.",
    zh: "请总结目前已完成项、关键实测证据、潜在风险以及下一步建议。",
  },
  verify: {
    en: "Please run end-to-end consumer-visible verification checking actual API responses, UI behavior, and regression tests.",
    zh: "请从最终消费者可见结果出发做完整验收，核对实际接口返回、前端交互与回归测试。",
  },
};

const HARNESS_DISPLAY_META = {
  codex: { label: "Codex", short: "Codex" },
  claude: { label: "Claude Code", short: "Claude" },
  copilot: { label: "GitHub Copilot", short: "Copilot" },
  gemini: { label: "Gemini", short: "Gemini" },
  openclaw: { label: "OpenClaw", short: "Claw" },
  antigravity: { label: "Antigravity", short: "Agy" },
  ollama: { label: "Ollama", short: "Ollama" },
  demo: { label: "Demo", short: "Demo" },
};

const scanCache = new Map();
const scanInFlight = new Map();

function defaultRoots() {
  return Array.from(new Set([process.cwd(), os.homedir(), os.tmpdir()].filter(Boolean)));
}

export function isSafeBrowseDir(rawDir, allowedRoots = defaultRoots()) {
  if (typeof rawDir !== "string" || !rawDir.trim() || rawDir.trim().startsWith("__")) return false;
  try {
    const real = assertPathUnderRoots(rawDir, allowedRoots);
    if (isBlockedSystemPath(real)) return false;
    return fs.statSync(real).isDirectory();
  } catch {
    return false;
  }
}

function isSafeRelativeEntry(rel) {
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const normalized = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized === "..") return false;
  if (isSensitiveFilename(normalized)) return false;
  const parts = normalized.split("/");
  for (const seg of parts) {
    if (!seg || seg === "." || seg === ".." || isSkippedDir(seg)) return false;
  }
  return true;
}

function sortPathsShallowFirst(list) {
  return list.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

function cacheWorkspaceScan(resolved, files, dirs) {
  const key = normalizePathKey(resolved) || resolved;
  if (scanCache.size >= MAX_CACHED_CWDS && !scanCache.has(key)) {
    const oldestKey = scanCache.keys().next().value;
    if (oldestKey) scanCache.delete(oldestKey);
  }
  scanCache.set(key, { ts: Date.now(), files, dirs });
}

function parseRgFileLines(stdout) {
  const files = [];
  const dirsSet = new Set();
  const lines = String(stdout || "").split(/\r?\n/).filter(Boolean);
  for (const rawLine of lines) {
    if (files.length >= MAX_SCAN_FILES) break;
    const rel = rawLine.replace(/^\.\//, "").replace(/\\/g, "/");
    if (!isSafeRelativeEntry(rel)) continue;
    files.push(rel);
    const parts = rel.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? acc + "/" + parts[i] : parts[i];
      if (dirsSet.size < MAX_SCAN_DIRS) dirsSet.add(acc + "/");
    }
  }
  sortPathsShallowFirst(files);
  const dirs = sortPathsShallowFirst(Array.from(dirsSet));
  return { files, dirs };
}

function walkWorkspaceSync(rootDir) {
  const files = [];
  const dirsSet = new Set();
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
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) break;
      const name = entry.name;
      if (!name || name === "." || name === ".." || name === ".DS_Store") continue;
      if (isSkippedDir(name)) continue;
      const relPath = rel ? rel + "/" + name : name;
      if (entry.isDirectory()) {
        if (name.startsWith(".") && name !== ".github" && depth > 0) continue;
        if (dirsSet.size < MAX_SCAN_DIRS) dirsSet.add(relPath + "/");
        stack.push({ dir: path.join(dir, name), rel: relPath, depth: depth + 1 });
      } else if (entry.isFile()) {
        if (isSafeRelativeEntry(relPath)) {
          files.push(relPath);
        }
      }
    }
  }
  sortPathsShallowFirst(files);
  const dirs = sortPathsShallowFirst(Array.from(dirsSet));
  return { files, dirs };
}

async function walkWorkspaceFallbackAsync(rootDir) {
  const files = [];
  const dirsSet = new Set();

  async function walk(absDir, relPrefix, depth) {
    if (depth > MAX_SCAN_DEPTH || files.length >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES) break;
      const name = entry.name;
      if (!name || name === "." || name === ".." || name === ".DS_Store") continue;
      if (isSkippedDir(name)) continue;
      const relPath = relPrefix ? relPrefix + "/" + name : name;
      if (entry.isDirectory()) {
        if (name.startsWith(".") && name !== ".github" && depth > 0) continue;
        if (dirsSet.size < MAX_SCAN_DIRS) dirsSet.add(relPath + "/");
        await walk(path.join(absDir, name), relPath, depth + 1);
      } else if (entry.isFile()) {
        if (isSafeRelativeEntry(relPath)) {
          files.push(relPath);
        }
      }
    }
  }

  await walk(rootDir, "", 0);
  sortPathsShallowFirst(files);
  const dirs = sortPathsShallowFirst(Array.from(dirsSet));
  return { files, dirs };
}

export function scanWorkspaceFiles(rawCwd, allowedRoots = defaultRoots()) {
  if (!isSafeBrowseDir(rawCwd, allowedRoots)) {
    return { ok: false, cwd: "", files: [], dirs: [] };
  }
  const resolved = assertPathUnderRoots(rawCwd, allowedRoots);
  const cacheKey = normalizePathKey(resolved) || resolved;
  const cached = scanCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { ok: true, cwd: resolved, files: cached.files, dirs: cached.dirs };
  }
  const result = walkWorkspaceSync(resolved);
  cacheWorkspaceScan(resolved, result.files, result.dirs);
  return { ok: true, cwd: resolved, files: result.files, dirs: result.dirs };
}

export async function scanWorkspaceFilesAsync(rawCwd, allowedRoots = defaultRoots()) {
  if (!isSafeBrowseDir(rawCwd, allowedRoots)) {
    return { ok: false, cwd: "", files: [], dirs: [] };
  }
  const resolved = assertPathUnderRoots(rawCwd, allowedRoots);
  const cacheKey = normalizePathKey(resolved) || resolved;
  const cached = scanCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { ok: true, cwd: resolved, files: cached.files, dirs: cached.dirs };
  }
  const active = scanInFlight.get(cacheKey);
  if (active) return active;

  const job = (async () => {
    let files = [];
    let dirs = [];
    try {
      const { stdout } = await execCliFile("rg", RG_FILES_ARGS, {
        cwd: resolved,
        encoding: "utf8",
        timeout: 1800,
        maxBuffer: 2 * 1024 * 1024,
        env: sanitizeChildEnv(),
        windowsHide: true,
      });
      const parsed = parseRgFileLines(stdout);
      files = parsed.files;
      dirs = parsed.dirs;
    } catch {
      const fb = await walkWorkspaceFallbackAsync(resolved);
      files = fb.files;
      dirs = fb.dirs;
    }
    cacheWorkspaceScan(resolved, files, dirs);
    return { ok: true, cwd: resolved, files, dirs };
  })().finally(() => {
    if (scanInFlight.get(cacheKey) === job) {
      scanInFlight.delete(cacheKey);
    }
  });

  scanInFlight.set(cacheKey, job);
  return job;
}

export function scoreMatch(query, primary, secondary = "") {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 10;
  const p = String(primary || "").toLowerCase();
  const s = String(secondary || "").toLowerCase();
  const base = p.split("/").filter(Boolean).pop() || p;

  if (p === q || base === q) return 1000;
  if (base.startsWith(q)) return 820 - Math.min(180, base.length);
  if (p.startsWith(q)) return 750 - Math.min(200, p.length);
  const baseIdx = base.indexOf(q);
  if (baseIdx >= 0) return 620 - Math.min(180, baseIdx);
  const pIdx = p.indexOf(q);
  if (pIdx >= 0) return 500 - Math.min(200, pIdx);
  const sIdx = s.indexOf(q);
  if (sIdx >= 0) return 260 - Math.min(120, sIdx);

  let qi = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) {
      qi++;
      consecutive++;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 0;
    }
  }
  if (qi === q.length) {
    return 120 + Math.min(60, maxConsecutive * 10);
  }
  return 0;
}

function makeSlashItem({
  id,
  command,
  labelEn,
  labelZh,
  descEn,
  descZh,
  category,
  badgeEn,
  badgeZh,
  insertText,
  insertTextI18n,
  action,
  launchpadOnly = false,
}) {
  return {
    id,
    command,
    cmd: command,
    label: labelEn || command,
    ...(labelEn || labelZh ? { labelI18n: { en: labelEn || command, zh: labelZh || labelEn || command } } : {}),
    category,
    badge: badgeEn || category,
    ...(badgeEn || badgeZh ? { badgeI18n: { en: badgeEn || category, zh: badgeZh || badgeEn || category } } : {}),
    description: descEn || "",
    desc: descEn || "",
    ...(descEn || descZh ? { descriptionI18n: { en: descEn || "", zh: descZh || descEn || "" } } : {}),
    insertText: insertText !== undefined ? insertText : command + " ",
    ...(insertTextI18n ? { insertTextI18n } : {}),
    ...(action ? { action } : {}),
    ...(launchpadOnly ? { launchpadOnly: true } : {}),
  };
}

const HARNESS_SAFE_COMMANDS = {
  codex: [
    makeSlashItem({
      id: "cmd:/plan",
      command: "/plan",
      labelEn: "/plan — Structured planning mode",
      labelZh: "/plan — 原生规划模式",
      descEn: "Draft a structured implementation plan before editing",
      descZh: "先制定结构化实施计划再动手，减少大改动偏差",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "collaborationMode", value: "plan", chipLabel: "Plan" },
    }),
    makeSlashItem({
      id: "cmd:/default",
      command: "/default",
      labelEn: "/default — Direct execution mode",
      labelZh: "/default — 直接推进模式",
      descEn: "Analyze, implement, and verify directly with safe workspace permissions",
      descZh: "直接分析、修改并验证，保持安全工作区权限",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "collaborationMode", value: "default", chipLabel: "Default" },
    }),
    makeSlashItem({
      id: "cmd:/readonly",
      command: "/readonly",
      labelEn: "/readonly — Read-only inspection",
      labelZh: "/readonly — 只读安全排查",
      descEn: "Run inside a read-only sandbox without modifying files",
      descZh: "以 read-only 沙箱运行，仅排查诊断不改动文件",
      category: "mode",
      badgeEn: "Sandbox",
      badgeZh: "安全边界",
      action: { kind: "set_option", key: "sandbox", value: "read-only", chipLabel: "Read-only" },
    }),
    makeSlashItem({
      id: "cmd:/effort high",
      command: "/effort high",
      labelEn: "/effort high — Deep reasoning",
      labelZh: "/effort high — 深度推理",
      descEn: "Use high reasoning effort for complex debugging and reviews",
      descZh: "高强度推理，适合复杂排障与深度审查",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "推理强度",
      action: { kind: "set_option", key: "reasoningEffort", value: "high", chipLabel: "Effort: High" },
    }),
    makeSlashItem({
      id: "cmd:/effort medium",
      command: "/effort medium",
      labelEn: "/effort medium — Balanced reasoning",
      labelZh: "/effort medium — 均衡推理",
      descEn: "Balanced speed and reasoning depth",
      descZh: "响应速度与思考深度均衡",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "推理强度",
      action: { kind: "set_option", key: "reasoningEffort", value: "medium", chipLabel: "Effort: Medium" },
    }),
    makeSlashItem({
      id: "cmd:/effort low",
      command: "/effort low",
      labelEn: "/effort low — Fast reasoning",
      labelZh: "/effort low — 轻量推理",
      descEn: "Quick answers and small targeted edits",
      descZh: "快速问答与小幅修改",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "推理强度",
      action: { kind: "set_option", key: "reasoningEffort", value: "low", chipLabel: "Effort: Low" },
    }),
  ],
  copilot: [
    makeSlashItem({
      id: "cmd:/fleet",
      command: "/fleet",
      labelEn: "/fleet — Parallel sub-agent delegation",
      labelZh: "/fleet — 多子代理并发",
      descEn: "Split independent subtasks across parallel Copilot agents",
      descZh: "自动拆分独立子任务并行执行 (--fleet)",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "copilotMode", value: "fleet", chipLabel: "Fleet" },
    }),
    makeSlashItem({
      id: "cmd:/plan",
      command: "/plan",
      labelEn: "/plan — Interactive planning mode",
      labelZh: "/plan — 交互规划模式",
      descEn: "Enable Copilot planning mode before applying edits",
      descZh: "启用 Copilot 原生规划模式 (--plan)",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "copilotMode", value: "plan", chipLabel: "Plan" },
    }),
    makeSlashItem({
      id: "cmd:/autopilot",
      command: "/autopilot",
      labelEn: "/autopilot — Autonomous delivery",
      labelZh: "/autopilot — 自动落地推进",
      descEn: "Plan and execute end-to-end inside safe sandbox rules",
      descZh: "在安全边界内自动端到端推进实施",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "copilotMode", value: "autopilot", chipLabel: "Autopilot" },
    }),
    makeSlashItem({
      id: "cmd:/standard",
      command: "/standard",
      labelEn: "/standard — Standard agent mode",
      labelZh: "/standard — 标准代理模式",
      descEn: "Return to standard Copilot execution mode",
      descZh: "切回常规 Copilot 标准执行模式",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "copilotMode", value: "standard", chipLabel: "Standard" },
    }),
    makeSlashItem({
      id: "cmd:/sandbox",
      command: "/sandbox",
      labelEn: "/sandbox — System sandbox isolation",
      labelZh: "/sandbox — 系统沙箱隔离",
      descEn: "Enforce OS sandbox isolation (--sandbox)",
      descZh: "在系统沙箱隔离环境下安全运行 (--sandbox)",
      category: "mode",
      badgeEn: "Sandbox",
      badgeZh: "安全边界",
      action: { kind: "set_option", key: "sandbox", value: "sandbox", chipLabel: "Sandbox" },
    }),
  ],
  claude: [
    makeSlashItem({
      id: "cmd:/plan",
      command: "/plan",
      labelEn: "/plan — Read-only planning mode",
      labelZh: "/plan — 只读规划模式",
      descEn: "Research and propose a plan without editing files",
      descZh: "仅调研与制定方案，不改动工作区文件",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "权限模式",
      action: { kind: "set_option", key: "claudeMode", value: "plan", chipLabel: "Plan" },
    }),
    makeSlashItem({
      id: "cmd:/edits",
      command: "/edits",
      labelEn: "/edits — Accept file edits (acceptEdits)",
      labelZh: "/edits — 自动接受编辑 (acceptEdits)",
      descEn: "Auto-accept workspace file edits while confirming shell actions",
      descZh: "自动放行文件编辑操作，保留命令审批",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "权限模式",
      action: { kind: "set_option", key: "claudeMode", value: "acceptEdits", chipLabel: "AcceptEdits" },
    }),
    makeSlashItem({
      id: "cmd:/auto",
      command: "/auto",
      labelEn: "/auto — Safe classifier mode",
      labelZh: "/auto — 智能自动模式",
      descEn: "Let Claude evaluate safe actions automatically",
      descZh: "由 Claude 分类器自动判断是否安全放行",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "权限模式",
      action: { kind: "set_option", key: "claudeMode", value: "auto", chipLabel: "Auto" },
    }),
    makeSlashItem({
      id: "cmd:/effort max",
      command: "/effort max",
      labelEn: "/effort max — Maximum reasoning",
      labelZh: "/effort max — 最高思考深度",
      descEn: "Set Claude reasoning effort to max",
      descZh: "将本次 Claude 思考档位设为 max",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "思考档位",
      action: { kind: "set_option", key: "reasoningEffort", value: "max", chipLabel: "Effort: Max" },
    }),
    makeSlashItem({
      id: "cmd:/effort high",
      command: "/effort high",
      labelEn: "/effort high — High reasoning",
      labelZh: "/effort high — 深度思考",
      descEn: "Set Claude reasoning effort to high",
      descZh: "将本次 Claude 思考档位设为 high",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "思考档位",
      action: { kind: "set_option", key: "reasoningEffort", value: "high", chipLabel: "Effort: High" },
    }),
    makeSlashItem({
      id: "cmd:/effort medium",
      command: "/effort medium",
      labelEn: "/effort medium — Balanced reasoning",
      labelZh: "/effort medium — 均衡思考",
      descEn: "Set Claude reasoning effort to medium",
      descZh: "将本次 Claude 思考档位设为 medium",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "思考档位",
      action: { kind: "set_option", key: "reasoningEffort", value: "medium", chipLabel: "Effort: Medium" },
    }),
    makeSlashItem({
      id: "cmd:/effort low",
      command: "/effort low",
      labelEn: "/effort low — Fast reasoning",
      labelZh: "/effort low — 轻量思考",
      descEn: "Set Claude reasoning effort to low",
      descZh: "将本次 Claude 思考档位设为 low",
      category: "mode",
      badgeEn: "Effort",
      badgeZh: "思考档位",
      action: { kind: "set_option", key: "reasoningEffort", value: "low", chipLabel: "Effort: Low" },
    }),
  ],
  openclaw: [
    makeSlashItem({
      id: "cmd:/agent",
      command: "/agent",
      labelEn: "/agent — Switch OpenClaw agent",
      labelZh: "/agent — 切换专职 Agent",
      descEn: "Choose a specialized OpenClaw agent for this session",
      descZh: "从 OpenClaw 专职 Agent 列表中切换执行主体",
      category: "mode",
      badgeEn: "Picker",
      badgeZh: "选择器",
      launchpadOnly: true,
      action: { kind: "open_picker", target: "capAgent" },
    }),
    makeSlashItem({
      id: "cmd:/think high",
      command: "/think high",
      labelEn: "/think high — Deep thinking",
      labelZh: "/think high — 深度思考",
      descEn: "Set OpenClaw thinking depth to high",
      descZh: "将本次 OpenClaw 思考深度设为 high",
      category: "mode",
      badgeEn: "Thinking",
      badgeZh: "思考深度",
      action: { kind: "set_option", key: "thinking", value: "high", chipLabel: "Think: High" },
    }),
    makeSlashItem({
      id: "cmd:/think medium",
      command: "/think medium",
      labelEn: "/think medium — Balanced thinking",
      labelZh: "/think medium — 均衡思考",
      descEn: "Set OpenClaw thinking depth to medium",
      descZh: "将本次 OpenClaw 思考深度设为 medium",
      category: "mode",
      badgeEn: "Thinking",
      badgeZh: "思考深度",
      action: { kind: "set_option", key: "thinking", value: "medium", chipLabel: "Think: Medium" },
    }),
    makeSlashItem({
      id: "cmd:/think low",
      command: "/think low",
      labelEn: "/think low — Light thinking",
      labelZh: "/think low — 轻量思考",
      descEn: "Set OpenClaw thinking depth to low",
      descZh: "将本次 OpenClaw 思考深度设为 low",
      category: "mode",
      badgeEn: "Thinking",
      badgeZh: "思考深度",
      action: { kind: "set_option", key: "thinking", value: "low", chipLabel: "Think: Low" },
    }),
    makeSlashItem({
      id: "cmd:/think off",
      command: "/think off",
      labelEn: "/think off — Direct answer",
      labelZh: "/think off — 关闭思考",
      descEn: "Respond directly without extended thinking",
      descZh: "直接输出结果，不展开推理链",
      category: "mode",
      badgeEn: "Thinking",
      badgeZh: "思考深度",
      action: { kind: "set_option", key: "thinking", value: "off", chipLabel: "Think: Off" },
    }),
  ],
  gemini: [
    makeSlashItem({
      id: "cmd:/auto",
      command: "/auto",
      labelEn: "/auto — Gemini Auto",
      labelZh: "/auto — Gemini 自动",
      descEn: "Use default Gemini model selection",
      descZh: "保持 Gemini 默认模型模式",
      category: "mode",
      badgeEn: "Model",
      badgeZh: "模型切换",
      action: { kind: "set_option", key: "model", value: "gemini-auto", chipLabel: "Gemini Auto" },
    }),
    makeSlashItem({
      id: "cmd:/fast",
      command: "/fast",
      labelEn: "/fast — Gemini Fast",
      labelZh: "/fast — Gemini 快速",
      descEn: "Switch to lower-latency Gemini model",
      descZh: "切换至快速响应模式",
      category: "mode",
      badgeEn: "Model",
      badgeZh: "模型切换",
      action: { kind: "set_option", key: "model", value: "gemini-fast", chipLabel: "Gemini Fast" },
    }),
    makeSlashItem({
      id: "cmd:/thinking",
      command: "/thinking",
      labelEn: "/thinking — Gemini Thinking",
      labelZh: "/thinking — Gemini 思考",
      descEn: "Enable deeper Gemini reasoning mode",
      descZh: "切换至 Gemini 深度思考模式",
      category: "mode",
      badgeEn: "Model",
      badgeZh: "模型切换",
      action: { kind: "set_option", key: "model", value: "gemini-thinking", chipLabel: "Gemini Thinking" },
    }),
    makeSlashItem({
      id: "cmd:/pro",
      command: "/pro",
      labelEn: "/pro — Gemini Pro",
      labelZh: "/pro — Gemini Pro",
      descEn: "Use Gemini Pro for complex coding and analysis",
      descZh: "切换至 Gemini Pro 处理复杂代码与分析任务",
      category: "mode",
      badgeEn: "Model",
      badgeZh: "模型切换",
      action: { kind: "set_option", key: "model", value: "gemini-pro", chipLabel: "Gemini Pro" },
    }),
  ],
  antigravity: [
    makeSlashItem({
      id: "cmd:/swarm",
      command: "/swarm",
      labelEn: "/swarm — Swarm multi-agent mode",
      labelZh: "/swarm — 蜂群协作模式",
      descEn: "Enable multi-agent Swarm orchestration",
      descZh: "启用原生蜂群多代理编排",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "agyMode", value: "swarm", chipLabel: "Swarm" },
    }),
    makeSlashItem({
      id: "cmd:/cascade",
      command: "/cascade",
      labelEn: "/cascade — Standard Cascade mode",
      labelZh: "/cascade — 标准 Cascade 模式",
      descEn: "Return to standard Cascade workflow",
      descZh: "切回标准 Cascade 编排流程",
      category: "mode",
      badgeEn: "Mode",
      badgeZh: "切换模式",
      action: { kind: "set_option", key: "agyMode", value: "cascade", chipLabel: "Cascade" },
    }),
    makeSlashItem({
      id: "cmd:/review",
      command: "/review",
      labelEn: "/review — Request review policy",
      labelZh: "/review — 逐次人工审批",
      descEn: "Pause for explicit approval before sensitive tool calls",
      descZh: "执行敏感操作前暂停等待人工确认",
      category: "mode",
      badgeEn: "Safety",
      badgeZh: "权限策略",
      action: { kind: "set_option", key: "agyPermission", value: "request_review", chipLabel: "Review" },
    }),
  ],
};

const COMMON_SAFE_TEMPLATES = [
  makeSlashItem({
    id: "tpl:/review",
    command: "/review",
    labelEn: "/review — Systematic code & risk review",
    labelZh: "/review — 全面代码与风险审查",
    descEn: "Inspect edge-case bugs, race conditions, bottlenecks, and regressions",
    descZh: "审查改动边界、性能瓶颈、并发安全与回归风险",
    category: "template",
    badgeEn: "Template",
    badgeZh: "快捷模板",
    insertText: TEMPLATE_PROMPTS.review.en + " ",
    insertTextI18n: { en: TEMPLATE_PROMPTS.review.en + " ", zh: TEMPLATE_PROMPTS.review.zh },
    action: {
      kind: "insert_text",
      text: TEMPLATE_PROMPTS.review.en + " ",
      textI18n: { en: TEMPLATE_PROMPTS.review.en + " ", zh: TEMPLATE_PROMPTS.review.zh },
    },
  }),
  makeSlashItem({
    id: "tpl:/fix",
    command: "/fix",
    labelEn: "/fix — Root-cause diagnosis & fix",
    labelZh: "/fix — 定位根因并彻底修复",
    descEn: "Gather concrete evidence, fix root cause, and run end-to-end checks",
    descZh: "先查真实证据定因，再实施修复并端到端验收",
    category: "template",
    badgeEn: "Template",
    badgeZh: "快捷模板",
    insertText: TEMPLATE_PROMPTS.fix.en + " ",
    insertTextI18n: { en: TEMPLATE_PROMPTS.fix.en + " ", zh: TEMPLATE_PROMPTS.fix.zh },
    action: {
      kind: "insert_text",
      text: TEMPLATE_PROMPTS.fix.en + " ",
      textI18n: { en: TEMPLATE_PROMPTS.fix.en + " ", zh: TEMPLATE_PROMPTS.fix.zh },
    },
  }),
  makeSlashItem({
    id: "tpl:/summary",
    command: "/summary",
    labelEn: "/summary — Progress, evidence & next steps",
    labelZh: "/summary — 总结进展、证据与下一步",
    descEn: "Summarize completed work, verified evidence, risks, and follow-ups",
    descZh: "汇总已完成项、实测证据、遗留风险与后续行动",
    category: "template",
    badgeEn: "Template",
    badgeZh: "快捷模板",
    insertText: TEMPLATE_PROMPTS.summary.en,
    insertTextI18n: TEMPLATE_PROMPTS.summary,
    action: {
      kind: "insert_text",
      text: TEMPLATE_PROMPTS.summary.en,
      textI18n: TEMPLATE_PROMPTS.summary,
    },
  }),
  makeSlashItem({
    id: "tpl:/verify",
    command: "/verify",
    labelEn: "/verify — Consumer-visible E2E verification",
    labelZh: "/verify — 消费者视角端到端验收",
    descEn: "Validate actual API output, UI behavior, and regression tests",
    descZh: "按实际接口、页面表现与回归测试做真实验收",
    category: "template",
    badgeEn: "Template",
    badgeZh: "快捷模板",
    insertText: TEMPLATE_PROMPTS.verify.en,
    insertTextI18n: TEMPLATE_PROMPTS.verify,
    action: {
      kind: "insert_text",
      text: TEMPLATE_PROMPTS.verify.en,
      textI18n: TEMPLATE_PROMPTS.verify,
    },
  }),
];

export function getSlashCatalog({
  harness = "all",
  skills = [],
  quickCommands = [],
  isChat = false,
  isRunning = false,
} = {}) {
  const h = String(harness || "all").trim().toLowerCase();
  const baseHarness = h.startsWith("remote:") ? h.split(":").pop() || "all" : h;
  const commands = [];
  const seenCmds = new Set();

  const pushUnique = (item) => {
    if (!item || !item.command) return;
    const cmdName = item.command.replace(/^\//, "").split(/\s+/)[0].toLowerCase();
    if (BLOCKED_BYPASS_COMMANDS.has(cmdName)) return;
    const dedupeKey = item.id || item.command;
    if (seenCmds.has(dedupeKey)) return;
    seenCmds.add(dedupeKey);
    commands.push(item);
  };

  // 1. Stop action at top when actively running in chat
  if (isChat && isRunning) {
    pushUnique(
      makeSlashItem({
        id: "act:/stop",
        command: "/stop",
        labelEn: "/stop — Stop active run",
        labelZh: "/stop — 停止当前运行任务",
        descEn: "Interrupt the active run immediately",
        descZh: "中断当前正在进行的回复",
        category: "action",
        badgeEn: "Action",
        badgeZh: "会话操作",
        insertText: "/stop",
        action: { kind: "ui_action", name: "stop_run" },
      })
    );
  }

  // 2. Safe harness-specific mode/option commands
  const harnessCmds = HARNESS_SAFE_COMMANDS[baseHarness] || [
    HARNESS_SAFE_COMMANDS.codex[0],
    HARNESS_SAFE_COMMANDS.codex[2],
    HARNESS_SAFE_COMMANDS.codex[3],
    HARNESS_SAFE_COMMANDS.codex[4],
    HARNESS_SAFE_COMMANDS.codex[5],
  ];
  for (const item of harnessCmds) {
    if (item.launchpadOnly && isChat) continue;
    pushUnique({ ...item });
  }

  // 3. Universal workspace / memory / cross-harness / directive commands
  pushUnique(
    makeSlashItem({
      id: "diff",
      command: "/diff",
      labelEn: "/diff — Workspace Git diff",
      labelZh: "/diff — 查看工作区 Git 变更",
      descEn: "Open or summarize current workspace git diff",
      descZh: "打开或汇总当前工作区的 Git 变更差异",
      category: "action",
      badgeEn: "Workspace",
      badgeZh: "工作区",
      insertText: "/diff ",
      action: { kind: "ui_action", name: "open_diff" },
    })
  );
  pushUnique(
    makeSlashItem({
      id: "memory",
      command: "/memory",
      labelEn: "/memory — Unified Memory (SIM v2)",
      labelZh: "/memory — 查询统一记忆库",
      descEn: "Query Unified Cross-Harness Memory (SIM v2)",
      descZh: "查询跨 Harness 统一记忆库（SIM v2）",
      category: "action",
      badgeEn: "Memory",
      badgeZh: "记忆库",
      insertText: "/memory ",
      action: { kind: "ui_action", name: "open_memory" },
    })
  );
  pushUnique(
    makeSlashItem({
      id: "handoff",
      command: "/handoff",
      labelEn: "/handoff — Cross-harness handoff",
      labelZh: "/handoff — 跨端会话交接",
      descEn: "Hand off current session context to another harness",
      descZh: "将当前会话上下文交接给另一个 Harness",
      category: "action",
      badgeEn: "Handoff",
      badgeZh: "跨端交接",
      insertText: "/handoff ",
      action: { kind: "ui_action", name: "open_handoff" },
    })
  );
  pushUnique(
    makeSlashItem({
      id: "model",
      command: "/model",
      labelEn: "/model <name>",
      labelZh: "/model <模型名>",
      descEn: "Override or pick model for this turn",
      descZh: "为本轮对话临时指定或选择模型",
      category: "mode",
      badgeEn: "Directive",
      badgeZh: "模型",
      insertText: "/model ",
      action: !isChat ? { kind: "open_picker", target: "capModel" } : undefined,
    })
  );
  pushUnique(
    makeSlashItem({
      id: "mode",
      command: "/mode",
      labelEn: "/mode <safe-mode>",
      labelZh: "/mode <安全模式>",
      descEn: "Switch harness execution mode (safe defaults enforced)",
      descZh: "切换 Harness 执行模式（默认保持安全权限）",
      category: "mode",
      badgeEn: "Directive",
      badgeZh: "模式",
      insertText: "/mode ",
    })
  );
  if (!isChat) {
    pushUnique(
      makeSlashItem({
        id: "cmd:/cwd",
        command: "/cwd",
        labelEn: "/cwd — Switch workspace",
        labelZh: "/cwd — 切换项目工作区",
        descEn: "Choose a workspace directory for the new session",
        descZh: "打开项目工作区目录选择器",
        category: "mode",
        badgeEn: "Picker",
        badgeZh: "选择器",
        insertText: "/cwd ",
        action: { kind: "open_picker", target: "capCwd" },
      })
    );
  }

  // 4. Session actions in chat view
  if (isChat) {
    pushUnique(
      makeSlashItem({
        id: "act:/pin",
        command: "/pin",
        labelEn: "/pin — Pin / unpin session",
        labelZh: "/pin — 置顶 / 取消置顶会话",
        descEn: "Toggle pin status for the active session",
        descZh: "在左侧栏顶部固定或取消固定该会话",
        category: "action",
        badgeEn: "Session",
        badgeZh: "会话操作",
        insertText: "/pin",
        action: { kind: "ui_action", name: "toggle_pin" },
      })
    );
    pushUnique(
      makeSlashItem({
        id: "act:/rename",
        command: "/rename",
        labelEn: "/rename — Rename session",
        labelZh: "/rename — 重命名当前会话",
        descEn: "Edit the title of the active session",
        descZh: "修改当前会话标题",
        category: "action",
        badgeEn: "Session",
        badgeZh: "会话操作",
        insertText: "/rename ",
        action: { kind: "ui_action", name: "rename_session" },
      })
    );
    pushUnique(
      makeSlashItem({
        id: "act:/group",
        command: "/group",
        labelEn: "/group — Assign session group",
        labelZh: "/group — 设置会话分组",
        descEn: "Move the current session into a custom group",
        descZh: "把当前会话加入已有分组或新建分组",
        category: "action",
        badgeEn: "Session",
        badgeZh: "会话操作",
        insertText: "/group",
        action: { kind: "ui_action", name: "group_session" },
      })
    );
    pushUnique(
      makeSlashItem({
        id: "act:/new",
        command: "/new",
        labelEn: "/new — New session launchpad",
        labelZh: "/new — 返回新开工作台",
        descEn: "Return to the launchpad to start a fresh session",
        descZh: "切换回工作台发起一个全新会话",
        category: "action",
        badgeEn: "Navigate",
        badgeZh: "导航",
        insertText: "/new",
        action: { kind: "ui_action", name: "new_session" },
      })
    );
  }

  // 5. Common safe prompt templates
  for (const tpl of COMMON_SAFE_TEMPLATES) {
    if (baseHarness === "antigravity" && tpl.command === "/review") continue;
    pushUnique({ ...tpl });
  }

  pushUnique(
    makeSlashItem({
      id: "help",
      command: "/help",
      labelEn: "/help — Available commands",
      labelZh: "/help — 查看可用命令",
      descEn: "Show available slash commands and keyboard shortcuts",
      descZh: "查看可用斜杠命令与快捷键",
      category: "action",
      badgeEn: "Help",
      badgeZh: "帮助",
      insertText: "/help",
    })
  );

  // 6. User-defined Quick Commands
  for (const qc of Array.isArray(quickCommands) ? quickCommands.slice(0, 24) : []) {
    if (!qc?.id || !qc?.label) continue;
    if (qc.harness && harness && harness !== "all" && qc.harness !== harness) continue;
    const descriptionI18n =
      qc.promptI18n && typeof qc.promptI18n === "object"
        ? {
            ...(qc.promptI18n.en ? { en: String(qc.promptI18n.en).slice(0, 90) } : {}),
            ...(qc.promptI18n.zh ? { zh: String(qc.promptI18n.zh).slice(0, 90) } : {}),
          }
        : undefined;
    pushUnique({
      id: "qc:" + qc.id,
      command: "/" + qc.id,
      cmd: "/" + qc.id,
      label: qc.label,
      ...(qc.labelI18n ? { labelI18n: qc.labelI18n } : {}),
      category: "template",
      subCategory: "quick-command",
      badge: "Quick",
      badgeI18n: { en: "Quick", zh: "快捷指令" },
      description: String(qc.prompt || "").slice(0, 90),
      desc: String(qc.prompt || "").slice(0, 90),
      ...(descriptionI18n && Object.keys(descriptionI18n).length > 0 ? { descriptionI18n } : {}),
      insertText: qc.prompt || "",
      ...(qc.promptI18n ? { insertTextI18n: qc.promptI18n } : {}),
      action: {
        kind: "insert_text",
        text: qc.prompt || "",
        ...(qc.promptI18n ? { textI18n: qc.promptI18n } : {}),
      },
    });
  }

  // 7. Installed skills (prioritize skills installed on active harness)
  if (Array.isArray(skills) && skills.length > 0) {
    const normalizedSkills = skills
      .map((sk) => {
        const folder = typeof sk === "string" ? sk : sk?.folder || sk?.name || "";
        if (!folder) return null;
        const harnesses = typeof sk === "object" && Array.isArray(sk.harnesses) ? sk.harnesses : [];
        const installedHere =
          harnesses.includes(baseHarness) || (baseHarness === "codex" && harnesses.includes("agents"));
        const desc =
          typeof sk === "object" && sk?.description
            ? String(sk.description).slice(0, 90)
            : "Invoke skill " + folder;
        return {
          id: "skill:" + folder,
          command: "$" + folder,
          cmd: "/" + folder,
          altTrigger: "$" + folder,
          label: "$" + folder,
          name: typeof sk === "object" && sk?.name ? sk.name : folder,
          category: "skill",
          badge: installedHere ? "Installed" : "Skill",
          badgeI18n: installedHere ? { en: "Installed", zh: "已装配" } : { en: "Skill", zh: "跨端技能" },
          installedHere,
          description: desc,
          desc,
          insertText: "$" + folder + " ",
          action: { kind: "insert_text", text: "$" + folder + " " },
        };
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.installedHere) - Number(a.installedHere) || a.command.localeCompare(b.command));

    for (const sk of normalizedSkills.slice(0, 60)) {
      pushUnique(sk);
    }
  }

  return { commands };
}

export const buildAssistCatalog = getSlashCatalog;

export function parseInlineSlashDirectives(firstArg, secondArg) {
  let harness = "codex";
  let rawPrompt = "";

  if (typeof secondArg === "string") {
    // Backward-compatible signature: parseInlineSlashDirectives(harness, rawPrompt)
    harness = String(firstArg || "codex").trim().toLowerCase() || "codex";
    rawPrompt = secondArg;
  } else if (secondArg && typeof secondArg === "object") {
    // Signature: parseInlineSlashDirectives(prompt, { harness } = {})
    rawPrompt = String(firstArg || "");
    harness = String(secondArg.harness || "codex").trim().toLowerCase() || "codex";
  } else {
    rawPrompt = String(firstArg || "");
  }

  const baseHarness = harness.startsWith("remote:") ? harness.split(":").pop() || harness : harness;
  const original = String(rawPrompt || "");
  let rest = original.trimStart();
  const directives = {};
  const appliedDirectives = [];
  const templatePrefixes = [];
  const maxSteps = 5;

  const consumeToken = () => {
    const m1 = rest.match(/^\/[a-zA-Z0-9_-]+(?:\s+([\s\S]*))?$/);
    rest = (m1?.[1] || "").trimStart();
  };

  const consumeTokenAndInlineArg = () => {
    const m2 = rest.match(/^\/[a-zA-Z0-9_-]+[ \t]+\S+(?:\s+([\s\S]*))?$/);
    rest = (m2?.[1] || "").trimStart();
  };

  for (let step = 0; step < maxSteps; step++) {
    if (!rest.startsWith("/")) break;
    const head = rest.match(/^\/([a-zA-Z0-9_-]+)(?:[ \t]+(\S+))?/);
    if (!head) break;
    const cmd = head[1].toLowerCase();
    const rawArg = head[2] || "";
    const arg = rawArg.toLowerCase();

    // Never recognize or execute permission-bypass slash directives
    if (BLOCKED_BYPASS_COMMANDS.has(cmd)) {
      break;
    }

    let matched = false;

    if (cmd === "model" && rawArg) {
      directives.model = rawArg;
      appliedDirectives.push("/model " + rawArg);
      consumeTokenAndInlineArg();
      matched = true;
    } else if (cmd === "mode" && rawArg) {
      if (BLOCKED_BYPASS_MODES.has(arg)) {
        break;
      }
      directives.mode = rawArg;
      appliedDirectives.push("/mode " + rawArg);
      consumeTokenAndInlineArg();
      matched = true;
    } else if (cmd === "plan") {
      if (baseHarness !== "codex") directives.mode = "plan";
      if (baseHarness === "copilot") directives.copilotMode = "plan";
      else if (baseHarness === "claude") directives.claudeMode = "plan";
      else directives.collaborationMode = "plan";
      appliedDirectives.push("/plan");
      consumeToken();
      matched = true;
    } else if (cmd === "default") {
      directives.collaborationMode = "default";
      if (baseHarness !== "codex") directives.mode = "default";
      appliedDirectives.push("/default");
      consumeToken();
      matched = true;
    } else if (cmd === "readonly") {
      directives.sandbox = "read-only";
      directives.mode = "read-only";
      appliedDirectives.push("/readonly");
      consumeToken();
      matched = true;
    } else if (cmd === "sandbox") {
      if (arg && SAFE_SANDBOX_VALUES.has(arg)) {
        directives.sandbox = arg;
        directives.mode = arg;
        appliedDirectives.push("/sandbox " + arg);
        consumeTokenAndInlineArg();
      } else if (arg && BLOCKED_BYPASS_MODES.has(arg)) {
        break;
      } else {
        directives.sandbox = "sandbox";
        directives.mode = "sandbox";
        appliedDirectives.push("/sandbox");
        consumeToken();
      }
      matched = true;
    } else if (cmd === "effort" && SAFE_EFFORT_LEVELS.has(arg)) {
      directives.reasoningEffort = arg;
      directives.effort = arg;
      appliedDirectives.push("/effort " + arg);
      consumeTokenAndInlineArg();
      matched = true;
    } else if (cmd === "think" && SAFE_THINK_LEVELS.has(arg)) {
      directives.thinking = arg;
      appliedDirectives.push("/think " + arg);
      consumeTokenAndInlineArg();
      matched = true;
    } else if (cmd === "fleet") {
      directives.copilotMode = "fleet";
      directives.mode = "fleet";
      appliedDirectives.push("/fleet");
      consumeToken();
      matched = true;
    } else if (cmd === "autopilot") {
      directives.copilotMode = "autopilot";
      directives.mode = "autopilot";
      appliedDirectives.push("/autopilot");
      consumeToken();
      matched = true;
    } else if (cmd === "standard") {
      directives.copilotMode = "standard";
      directives.mode = "standard";
      appliedDirectives.push("/standard");
      consumeToken();
      matched = true;
    } else if (cmd === "edits") {
      directives.claudeMode = "acceptEdits";
      directives.mode = "acceptEdits";
      appliedDirectives.push("/edits");
      consumeToken();
      matched = true;
    } else if (cmd === "auto") {
      if (baseHarness === "gemini") {
        directives.model = "gemini-auto";
      } else if (baseHarness === "claude") {
        directives.claudeMode = "auto";
        directives.mode = "auto";
      } else {
        directives.mode = "auto";
      }
      appliedDirectives.push("/auto");
      consumeToken();
      matched = true;
    } else if (cmd === "fast" && baseHarness === "gemini") {
      directives.model = "gemini-fast";
      appliedDirectives.push("/fast");
      consumeToken();
      matched = true;
    } else if (cmd === "thinking" && baseHarness === "gemini") {
      directives.model = "gemini-thinking";
      appliedDirectives.push("/thinking");
      consumeToken();
      matched = true;
    } else if (cmd === "pro" && baseHarness === "gemini") {
      directives.model = "gemini-pro";
      appliedDirectives.push("/pro");
      consumeToken();
      matched = true;
    } else if (cmd === "cascade") {
      directives.agyMode = "cascade";
      directives.mode = "cascade";
      appliedDirectives.push("/cascade");
      consumeToken();
      matched = true;
    } else if (cmd === "swarm") {
      directives.agyMode = "swarm";
      directives.mode = "swarm";
      appliedDirectives.push("/swarm");
      consumeToken();
      matched = true;
    } else if (cmd === "review") {
      if (baseHarness === "antigravity") {
        directives.agyPermission = "request_review";
        directives.mode = "request_review";
      } else {
        directives.template = "review";
        templatePrefixes.push(TEMPLATE_PROMPTS.review.en);
      }
      appliedDirectives.push("/review");
      consumeToken();
      matched = true;
    } else if (cmd === "fix" || cmd === "summary" || cmd === "verify") {
      directives.template = cmd;
      templatePrefixes.push(TEMPLATE_PROMPTS[cmd].en);
      appliedDirectives.push("/" + cmd);
      consumeToken();
      matched = true;
    } else if (cmd === "pin") {
      directives.uiAction = "toggle_pin";
      appliedDirectives.push("/pin");
      consumeToken();
      matched = true;
    } else if (cmd === "rename") {
      directives.uiAction = "rename_session";
      appliedDirectives.push("/rename");
      consumeToken();
      matched = true;
    } else if (cmd === "group") {
      directives.uiAction = "group_session";
      appliedDirectives.push("/group");
      consumeToken();
      matched = true;
    } else if (cmd === "stop") {
      directives.uiAction = "stop_run";
      appliedDirectives.push("/stop");
      consumeToken();
      matched = true;
    } else if (cmd === "new") {
      directives.uiAction = "new_session";
      appliedDirectives.push("/new");
      consumeToken();
      matched = true;
    }

    if (!matched) break;
  }

  let bodyPrompt = rest.trim();
  if (templatePrefixes.length > 0) {
    const prefix = templatePrefixes.join("\n");
    bodyPrompt = bodyPrompt ? prefix + "\n\n" + bodyPrompt : prefix;
  }
  const finalPrompt = bodyPrompt || original.trim();

  return {
    harness,
    directives,
    overrides: directives,
    prompt: finalPrompt,
    cleanedPrompt: finalPrompt,
    appliedDirectives,
  };
}

function scoreSessionMention(queryLower, harnessId, sessionId, title, preview, recencyBonus) {
  const baseH = harnessId.startsWith("remote:") ? harnessId.split(":").pop() || harnessId : harnessId;
  const hMeta = HARNESS_DISPLAY_META[baseH] || { label: harnessId, short: harnessId };
  const secondary = [harnessId, baseH, hMeta.label, hMeta.short, preview, sessionId].join(" ");
  const isSessionPrefix = queryLower.startsWith("session:");
  const isSessionWord = queryLower === "会话" || (queryLower.length >= 3 && "session".startsWith(queryLower));

  if (!queryLower) {
    return 10 + recencyBonus;
  }
  if (isSessionPrefix) {
    const afterPrefix = queryLower.slice("session:".length);
    if (!afterPrefix) {
      return 950 + recencyBonus;
    }
    // Support both "@session:codex:id" and "@session:remote:node:codex:id"
    const remotePrefix = afterPrefix.startsWith("remote:") ? afterPrefix.match(/^(remote:[^:]+:[^:]+):(.*)$/) : null;
    if (remotePrefix) {
      const hPart = remotePrefix[1];
      const idPart = remotePrefix[2];
      if (!harnessId.startsWith(hPart)) return 0;
      if (!idPart) return 960 + recencyBonus;
      const inner = Math.max(scoreMatch(idPart, sessionId, title), scoreMatch(idPart, title, preview));
      return inner > 0 ? inner + 320 + recencyBonus : 0;
    }
    const colonIdx = afterPrefix.indexOf(":");
    if (colonIdx >= 0 && !afterPrefix.startsWith("remote:")) {
      const hPart = afterPrefix.slice(0, colonIdx);
      const idPart = afterPrefix.slice(colonIdx + 1);
      if (hPart && !harnessId.startsWith(hPart) && !baseH.startsWith(hPart)) return 0;
      if (!idPart) return 960 + recencyBonus;
      const inner = Math.max(scoreMatch(idPart, sessionId, title), scoreMatch(idPart, title, preview));
      return inner > 0 ? inner + 320 + recencyBonus : 0;
    }
    const hMatch = scoreMatch(afterPrefix, harnessId, hMeta.label + " " + hMeta.short);
    const tMatch = scoreMatch(afterPrefix, title, secondary);
    const best = Math.max(hMatch, tMatch);
    return best > 0 ? best + 280 + recencyBonus : 0;
  }
  if (isSessionWord) {
    return 720 + recencyBonus;
  }
  const hMatch = scoreMatch(queryLower, harnessId, hMeta.label + " " + hMeta.short);
  const tMatch = scoreMatch(queryLower, title, secondary);
  if (hMatch >= 700) return hMatch + 40 + recencyBonus;
  if (tMatch > 0 || hMatch > 0) return Math.max(tMatch, hMatch) - 10 + recencyBonus;
  return 0;
}

function buildMentionResults({
  scan = null,
  q = "",
  category = "all",
  harness = "all",
  sessions = [],
  skills = [],
  agents = [],
  memoryDocs = ["CURRENT.md", "INDEX.md", "ROBUST.md", "TRANSFER.md", "STALE.md", "SKILLS.md", "CLOUD.md"],
  kbEntries = [],
  workspaces = [],
  limit = 28,
} = {}) {
  const query = String(q || "").trim();
  const ql = query.toLowerCase();
  const cat = String(category || "all").toLowerCase();
  const cap = Math.max(1, Math.min(80, Number(limit) || 28));
  const want = (c) => cat === "all" || cat === c || (cat === "kb" && c === "memory") || (cat === "memory" && c === "kb");
  const candidates = [];

  let scannedCwd = "";
  let hasFiles = false;

  // 1. Workspace directories & files
  if (want("file") && scan && scan.ok) {
    scannedCwd = scan.cwd || "";
    hasFiles = scan.files.length > 0 || scan.dirs.length > 0;
    const baseName = scannedCwd ? path.basename(scannedCwd) : "workspace";
    const dirCap = query ? 120 : 10;
    const fileCap = query ? 180 : 14;

    let dCount = 0;
    for (const dirRel of scan.dirs) {
      const score = scoreMatch(query, dirRel, "dir folder directory");
      if (score > 0) {
        candidates.push({
          type: "dir",
          kind: "dir",
          category: "file",
          id: "dir:" + dirRel,
          label: dirRel,
          detail: baseName + " · dir",
          sublabel: baseName + " · dir",
          badge: "Dir",
          badgeI18n: { en: "Dir", zh: "目录" },
          insertText: "@" + dirRel + " ",
          score: score + (query ? 20 : 40),
        });
        dCount++;
        if (!query && dCount >= dirCap) break;
      }
    }

    let fCount = 0;
    for (const relPath of scan.files) {
      const score = scoreMatch(query, relPath, path.basename(relPath));
      if (score > 0) {
        candidates.push({
          type: "file",
          kind: "file",
          category: "file",
          id: "file:" + relPath,
          label: path.basename(relPath),
          detail: relPath,
          sublabel: relPath,
          badge: "File",
          badgeI18n: { en: "File", zh: "文件" },
          insertText: "@" + relPath + " ",
          score: score + 30,
        });
        fCount++;
        if (!query && fCount >= fileCap) break;
      }
    }
  }

  // 2. Sessions with progressive @session:<harness>:<id> completion
  if (want("session") && Array.isArray(sessions)) {
    const list = sessions.slice(0, 60);
    for (let idx = 0; idx < list.length; idx++) {
      const sess = list[idx];
      const h = String(sess?.harness || "").trim().toLowerCase();
      const sid = String(sess?.id || "").trim();
      if (!h || !sid) continue;
      const title = String(sess.title || sid).trim();
      const preview = String(sess.preview || sess.projectName || "").replace(/\s+/g, " ").trim().slice(0, 56);
      const recencyBonus = Math.max(0, 24 - idx * 0.4);
      const score = scoreSessionMention(ql, h, sid, title, preview, recencyBonus);
      if (score > 0) {
        const baseH = h.startsWith("remote:") ? h.split(":").pop() || h : h;
        const hMeta = HARNESS_DISPLAY_META[baseH] || { label: h, short: h };
        const token = "@session:" + h + ":" + sid;
        candidates.push({
          type: "session",
          kind: "session",
          category: "session",
          id: token,
          harness: h,
          sessionId: sid,
          label: title.slice(0, 60),
          detail: hMeta.label + " · " + (preview || sid),
          sublabel: hMeta.label + " · " + (preview || sid),
          badge: hMeta.short,
          insertText: token + " ",
          score,
        });
      }
    }
  }

  // 3. Skills
  if (want("skill") && Array.isArray(skills)) {
    const activeH = String(harness || "").toLowerCase();
    for (const sk of skills.slice(0, 60)) {
      const folder = typeof sk === "string" ? sk : sk?.folder || sk?.name || "";
      if (!folder) continue;
      const desc = typeof sk === "object" ? String(sk.description || "") : "";
      const installedHere =
        typeof sk === "object" &&
        Array.isArray(sk.harnesses) &&
        (sk.harnesses.includes(activeH) || (activeH === "codex" && sk.harnesses.includes("agents")));
      const score = scoreMatch(query, folder, desc);
      if (score > 0) {
        candidates.push({
          type: "skill",
          kind: "skill",
          category: "skill",
          id: "skill:" + folder,
          label: "$" + folder,
          detail: desc ? desc.slice(0, 72) : "Skill",
          sublabel: desc ? desc.slice(0, 72) : "Skill",
          badge: installedHere ? "Skill · Active" : "Skill",
          badgeI18n: installedHere ? { en: "Skill", zh: "技能 · 已装" } : { en: "Skill", zh: "技能" },
          insertText: "$" + folder + " ",
          score: score + (installedHere ? 25 : 0),
        });
      }
    }
  }

  // 4. Unified Memory docs & KB entries
  if (want("memory")) {
    const rawH = String(harness || "all").trim().toLowerCase();
    const baseH = rawH.startsWith("remote:") ? rawH.split(":").pop() || rawH : rawH;
    const isCloudHarness = baseH === "gemini" || baseH === "muse";
    const isKbPrefix = ql.startsWith("kb:");
    const isMemPrefix = ql.startsWith("memory:");
    const kbSubQuery = isKbPrefix ? query.slice(3).trim() : query;
    const memSubQuery = isMemPrefix ? query.slice(7).trim() : query;

    const cloudPolicyScore = isMemPrefix
      ? 0
      : isKbPrefix
        ? (kbSubQuery ? scoreMatch(kbSubQuery, "cloud-policy", "CLOUD.md cloud policy") : 940)
        : scoreMatch(query, "cloud-policy", "CLOUD.md cloud policy memory kb");
    if (cloudPolicyScore > 0) {
      candidates.push({
        type: "memory",
        kind: "memory",
        category: "memory",
        id: "kb:cloud-policy",
        label: "cloud-policy · CLOUD.md",
        detail: "Cloud-Shareable Policy",
        sublabel: "Cloud-Shareable Policy",
        badge: "Cloud KB",
        badgeI18n: { en: "Cloud KB", zh: "云端策略" },
        insertText: "@kb:cloud-policy ",
        score: cloudPolicyScore + (isCloudHarness ? 40 : 10) + (isKbPrefix ? 260 : 0),
      });
    }

    if (!isCloudHarness) {
      if (!isKbPrefix) {
        for (const doc of Array.isArray(memoryDocs) ? memoryDocs : []) {
          const name = String(doc || "").trim();
          if (!name || name.toUpperCase() === "SIM.MD") continue;
          const score = isMemPrefix
            ? (memSubQuery ? scoreMatch(memSubQuery, name, "memory " + name) : 920)
            : scoreMatch(query, name, "memory kb " + name);
          if (score > 0) {
            candidates.push({
              type: "memory",
              kind: "memory",
              category: "memory",
              id: "memory:" + name,
              label: name,
              detail: "Unified Memory",
              sublabel: "Unified Memory",
              badge: "Memory",
              badgeI18n: { en: "Memory", zh: "统一记忆" },
              insertText: "@memory:" + name + " ",
              score: score + (isMemPrefix ? 260 : 0),
            });
          }
        }
      }
      if (!isMemPrefix) {
        const seenKbIds = new Set();
        for (const entry of Array.isArray(kbEntries) ? kbEntries : []) {
          const id = String(entry?.id || entry?.problem_id || "").trim();
          const title = String(entry?.title || entry?.problem || entry?.summary || "").trim();
          if (!id && !title) continue;
          const dedupeKey = (id || title).toLowerCase();
          if (seenKbIds.has(dedupeKey)) continue;
          seenKbIds.add(dedupeKey);
          const latestStatus = String(entry?.latestStatus || entry?.status || "unmeasured").trim();
          const entryKind = String(entry?.entry_kind || entry?.kind || "problem");
          const aliasesText = Array.isArray(entry?.aliases)
            ? entry.aliases.join(" ")
            : Array.isArray(entry?.aliasesList)
              ? entry.aliasesList.join(" ")
              : "";
          const secondaryText = [title, entry?.domain || "", latestStatus, aliasesText].filter(Boolean).join(" ");
          const score = isKbPrefix
            ? (kbSubQuery
                ? scoreMatch(kbSubQuery, id || title, secondaryText)
                : 900)
            : scoreMatch(query, id || title, secondaryText);
          if (score > 0) {
            const metaLabel = [entry?.domain || "SIM", latestStatus].filter(Boolean).join(" · ");
            candidates.push({
              type: "memory",
              kind: "memory",
              category: "memory",
              id: "kb:" + (id || title.slice(0, 24)),
              entryKind,
              latestStatus,
              label: id ? id + " · " + title.slice(0, 36) : title.slice(0, 48),
              detail: metaLabel,
              sublabel: metaLabel,
              badge: entryKind === "guardrail" ? "Guardrail" : "KB",
              badgeI18n:
                entryKind === "guardrail"
                  ? { en: "Guardrail", zh: "常驻红线" }
                  : { en: "KB", zh: "记忆条目" },
              insertText: id ? "@kb:" + id + " " : "@memory:CURRENT.md ",
              score: score + (isKbPrefix ? 260 : 0),
            });
          }
        }
      }
    }
  }

  // 5. Agents (e.g., OpenClaw specialized agents)
  if (want("agent") && Array.isArray(agents)) {
    const activeH = String(harness || "").toLowerCase();
    for (const ag of agents) {
      if (!ag?.id) continue;
      const score = scoreMatch(query, ag.id, (ag.name || "") + " " + (ag.workspace || ""));
      if (score > 0) {
        candidates.push({
          type: "agent",
          kind: "agent",
          category: "agent",
          id: "agent:" + ag.id,
          label: "@" + ag.id,
          detail: [ag.name || ag.id, ag.workspace || ""].filter(Boolean).join(" · "),
          sublabel: [ag.name || ag.id, ag.workspace || ""].filter(Boolean).join(" · "),
          badge: "Agent",
          insertText: "@" + ag.id + " ",
          score: score + (activeH === "openclaw" ? 30 : -10),
        });
      }
    }
  }

  // 6. Workspaces / projects
  if (want("workspace") && Array.isArray(workspaces)) {
    const seen = new Set();
    for (const rawWs of workspaces) {
      const wsPath = typeof rawWs === "string" ? rawWs : rawWs?.path || "";
      const wsName = typeof rawWs === "object" && rawWs?.name ? rawWs.name : path.basename(wsPath) || wsPath;
      const wsKey = normalizePathKey(wsPath);
      if (!wsPath || wsPath.startsWith("__") || !wsKey || seen.has(wsKey)) continue;
      seen.add(wsKey);
      const score = scoreMatch(query, wsName, wsPath);
      if (score > 0) {
        const wsToken = /\s/.test(wsPath) ? `@"${wsPath}" ` : `@${wsPath} `;
        candidates.push({
          type: "workspace",
          kind: "workspace",
          category: "workspace",
          id: "ws:" + wsPath,
          label: wsName,
          detail: wsPath,
          sublabel: wsPath,
          badge: "Workspace",
          badgeI18n: { en: "Workspace", zh: "项目" },
          insertText: wsToken,
          score: score - 20,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

  let picked;
  if (!query && cat === "all") {
    picked = [];
    const quotas = { file: 10, session: 5, skill: 5, memory: 4, workspace: 4, agent: 3 };
    const counts = {};
    for (const item of candidates) {
      const c = item.category || item.type || "file";
      const qMax = quotas[c] ?? 4;
      if ((counts[c] || 0) >= qMax) continue;
      counts[c] = (counts[c] || 0) + 1;
      picked.push(item);
      if (picked.length >= cap) break;
    }
  } else {
    picked = candidates.slice(0, cap);
  }

  const items = picked.map(({ score: _score, ...rest }) => rest);
  return { ok: true, cwd: scannedCwd, hasFiles, items };
}

export function searchMentions(opts = {}) {
  const { cwd = "", category = "all", allowedRoots = defaultRoots() } = opts;
  const cat = String(category || "all").toLowerCase();
  const wantFile = cat === "all" || cat === "file";
  const scan = wantFile && cwd && isSafeBrowseDir(cwd, allowedRoots)
    ? scanWorkspaceFiles(cwd, allowedRoots)
    : null;
  return buildMentionResults({ ...opts, scan });
}

export async function searchMentionsAsync(opts = {}) {
  const { cwd = "", category = "all", allowedRoots = defaultRoots() } = opts;
  const cat = String(category || "all").toLowerCase();
  const wantFile = cat === "all" || cat === "file";
  const scan = wantFile && cwd && isSafeBrowseDir(cwd, allowedRoots)
    ? await scanWorkspaceFilesAsync(cwd, allowedRoots)
    : null;
  return buildMentionResults({ ...opts, scan });
}

export const searchWorkspaceMentions = searchMentionsAsync;
