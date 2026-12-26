import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandUserPath, normalizePathKey } from "../lib/platform.mjs";
import { atomicWriteJson, readJsonIfExists } from "./lock-io.mjs";

export const SIM_SCHEMA = "sim.v2";

export const DOC_FILES = Object.freeze({
  current: "CURRENT.md",
  index: "INDEX.md",
  sim: "SIM.md",
  robust: "ROBUST.md",
  transfer: "TRANSFER.md",
  stale: "STALE.md",
  skills: "SKILLS.md",
  cloud: "CLOUD.md",
});

export const ALLOWED_ACTIONS = new Set(["add", "retain", "revise", "replace", "remove"]);
export const ALLOWED_ARTIFACT_KINDS = new Set(["skill", "rule", "memory", "script", "paper", "catalog"]);
export const ALLOWED_OBSERVED_STATUSES = new Set([
  "unmeasured",
  "confirmed",
  "partial",
  "regressed",
  "paper-only",
]);
export const ALLOWED_ENTRY_KINDS = new Set(["problem", "guardrail"]);
export const ALLOWED_TRANSFER_MODES = new Set(["direct", "recalibrate", "extend", "setting-specific"]);
export const ALLOWED_INSTALL_STATES = new Set(["proposed", "active", "superseded", "reverted", "reference"]);
export const INSTALL_STATES = ALLOWED_INSTALL_STATES;
export const SAFE_SLUG_RE = /^[A-Za-z0-9._:@/-]{1,160}$/;

export const KNOWN_HARNESSES = [
  "codex",
  "claude-code",
  "copilot",
  "gemini",
  "openclaw",
  "antigravity",
  "ollama",
];

export const HARNESS_SCOPES = new Set([...KNOWN_HARNESSES, "cursor", "muse"]);

export const HARNESS_ALIASES = Object.freeze({
  claude: "claude-code",
  claude_code: "claude-code",
  "claude-cli": "claude-code",
  "claude-mac": "claude-code",
  "claude-windows": "claude-code",
  "mac-claude-code": "claude-code",
  agy: "antigravity",
  "github-copilot": "copilot",
  copilot_cli: "copilot",
  "copilot-cli": "copilot",
  claw: "openclaw",
  gemini_cli: "gemini",
  "gemini-cli": "gemini",
  "gemini-app": "gemini",
  "gemini-desktop": "gemini",
});

export const HARNESS_DISPLAY = Object.freeze({
  codex: "Codex",
  "claude-code": "Claude Code",
  copilot: "GitHub Copilot",
  gemini: "Gemini",
  openclaw: "OpenClaw",
  antigravity: "Antigravity",
  ollama: "Ollama",
  cursor: "Cursor",
  muse: "Muse",
});

export const DEFAULT_MEMORY_CONFIG = Object.freeze({
  schema: SIM_SCHEMA,
  version: 1,
  language: "en",
  harnesses: ["codex", "claude-code", "copilot", "gemini", "openclaw", "antigravity"],
  guardrails: [
    "Read CURRENT.md first for routine tasks; load INDEX.md, SIM.md, or run harness-memory query only for recurring failures, skill/rule updates, or cross-harness transfers.",
    "Never store credentials, API keys, OAuth tokens, or personal private data inside shared memory files.",
    "Declare concrete predicted targets before applying a fix and backfill observed results with verify instead of mutating historical attempts.",
    "Treat diverged skills across harnesses as intentional variants unless explicitly reconciled; never blindly overwrite another harness copy.",
  ],
  domainCwdPatterns: {},
  healthPorts: [],
  skillRoots: [],
  customSecretPatterns: [],
  frictionPatterns: {
    en: [],
    zh: [],
  },
});

export function normalizeHarnessName(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  return HARNESS_ALIASES[clean] || clean;
}

export function normalizeDomainName(raw) {
  const cleaned = String(raw || "general")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fff.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "general";
}

export function resolveDefaultUserMemoryDir({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (env?.HARNESS_HUB_MEMORY_DIR && String(env.HARNESS_HUB_MEMORY_DIR).trim()) {
    return path.resolve(
      expandUserPath(String(env.HARNESS_HUB_MEMORY_DIR).trim(), { homeDir, env, platform })
    );
  }
  if (env?.HARNESS_MEMORY_DIR && String(env.HARNESS_MEMORY_DIR).trim()) {
    return path.resolve(
      expandUserPath(String(env.HARNESS_MEMORY_DIR).trim(), { homeDir, env, platform })
    );
  }
  if (env?.HARNESS_KB_DIR && String(env.HARNESS_KB_DIR).trim()) {
    return path.resolve(
      expandUserPath(String(env.HARNESS_KB_DIR).trim(), { homeDir, env, platform })
    );
  }
  const dotHomeMem = path.join(homeDir, ".harness-hub", "memory");
  if (fs.existsSync(dotHomeMem)) {
    return dotHomeMem;
  }
  if (platform === "win32" && env?.LOCALAPPDATA && String(env.LOCALAPPDATA).trim()) {
    const winLocalMem = path.join(String(env.LOCALAPPDATA).trim(), "harness-hub", "memory");
    if (fs.existsSync(winLocalMem)) {
      return winLocalMem;
    }
  }
  if (platform !== "win32" && env?.XDG_DATA_HOME && String(env.XDG_DATA_HOME).trim()) {
    const xdgMem = path.join(String(env.XDG_DATA_HOME).trim(), "harness-hub", "memory");
    if (fs.existsSync(xdgMem)) {
      return xdgMem;
    }
  }
  return dotHomeMem;
}

export function resolveMemoryDir({
  memoryDir,
  workspaces = [],
  cwd = "",
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (memoryDir && String(memoryDir).trim()) {
    return path.resolve(expandUserPath(String(memoryDir).trim(), { homeDir, env, platform }));
  }
  if (env?.HARNESS_HUB_MEMORY_DIR && String(env.HARNESS_HUB_MEMORY_DIR).trim()) {
    return path.resolve(
      expandUserPath(String(env.HARNESS_HUB_MEMORY_DIR).trim(), { homeDir, env, platform })
    );
  }
  if (env?.HARNESS_MEMORY_DIR && String(env.HARNESS_MEMORY_DIR).trim()) {
    return path.resolve(
      expandUserPath(String(env.HARNESS_MEMORY_DIR).trim(), { homeDir, env, platform })
    );
  }
  if (env?.HARNESS_KB_DIR && String(env.HARNESS_KB_DIR).trim()) {
    return path.resolve(
      expandUserPath(String(env.HARNESS_KB_DIR).trim(), { homeDir, env, platform })
    );
  }
  const candidates = [];
  if (cwd) {
    const expandedCwd = expandUserPath(String(cwd).trim(), { homeDir, env, platform });
    if (expandedCwd) candidates.push(path.join(path.resolve(expandedCwd), ".harness-memory"));
  }
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (ws && String(ws).trim()) {
      const expandedWs = expandUserPath(String(ws).trim(), { homeDir, env, platform });
      if (expandedWs) {
        candidates.push(path.join(path.resolve(expandedWs), ".harness-memory"));
      }
    }
  }
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        return cand;
      }
    } catch {
      // Ignore unreadable candidate
    }
  }
  return resolveDefaultUserMemoryDir({ homeDir, env, platform });
}

export function getDefaultSkillRoots({
  homeDir = os.homedir(),
  workspaces = [],
  env = process.env,
  platform = process.platform,
} = {}) {
  const expandedHome = expandUserPath(homeDir, { homeDir, env, platform }) || homeDir;
  const roots = [
    { id: "agents", label: "Shared Agents Skills", path: path.join(expandedHome, ".agents", "skills"), linkable: true },
    { id: "codex", label: "Codex Skills", path: path.join(expandedHome, ".codex", "skills"), linkable: true },
    { id: "claude", label: "Claude Code Skills", path: path.join(expandedHome, ".claude", "skills"), linkable: true },
    { id: "copilot", label: "GitHub Copilot Skills", path: path.join(expandedHome, ".copilot", "skills"), linkable: true },
    { id: "gemini", label: "Gemini Skills", path: path.join(expandedHome, ".gemini", "skills"), linkable: true },
    { id: "antigravity", label: "Antigravity Skills", path: path.join(expandedHome, ".gemini", "config", "skills"), linkable: true },
    { id: "openclaw", label: "OpenClaw Workspace Skills", path: path.join(expandedHome, ".openclaw", "workspace", "skills"), linkable: false },
  ];

  const seenPaths = new Set(roots.map((r) => normalizePathKey(path.resolve(r.path), platform)));
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || !String(ws).trim()) continue;
    const expandedWs = expandUserPath(String(ws).trim(), { homeDir: expandedHome, env, platform });
    if (!expandedWs) continue;
    const absWs = path.resolve(expandedWs);
    const wsName = path.basename(absWs) || "workspace";
    for (const [sub, suffix] of [[".agents/skills", "agents"], [".claude/skills", "claude"]]) {
      const candidate = path.join(absWs, sub);
      const resolved = path.resolve(candidate);
      const pathKey = normalizePathKey(resolved, platform);
      if (seenPaths.has(pathKey)) continue;
      if (fs.existsSync(resolved)) {
        seenPaths.add(pathKey);
        roots.push({
          id: `workspace:${wsName}:${suffix}`,
          label: `Workspace ${wsName} (${suffix})`,
          path: resolved,
          linkable: true,
        });
      }
    }
  }

  return roots;
}

export function resolveSkillRoots({
  homeDir = os.homedir(),
  workspaces = [],
  configuredRoots = [],
  overrideRoots = null,
  env = process.env,
  platform = process.platform,
} = {}) {
  const baseList = Array.isArray(overrideRoots)
    ? overrideRoots
    : [
        ...getDefaultSkillRoots({ homeDir, workspaces, env, platform }),
        ...(Array.isArray(configuredRoots) ? configuredRoots : []),
      ];

  const out = [];
  const seenIds = new Set();
  const seenPaths = new Set();
  for (const item of baseList) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim();
    const rawPath = String(item.path || "").trim();
    if (!id || !rawPath || seenIds.has(id)) continue;
    const expanded = expandUserPath(rawPath, { homeDir, env, platform });
    if (!expanded) continue;
    const absPath = path.resolve(expanded);
    const pathKey = normalizePathKey(absPath, platform);
    if (seenPaths.has(pathKey)) continue;
    seenIds.add(id);
    seenPaths.add(pathKey);
    out.push({
      id,
      label: String(item.label || id),
      path: absPath,
      linkable: item.linkable !== false,
      exists: fs.existsSync(absPath),
    });
  }
  return out;
}

export function mergeMemoryConfig(rawConfig = null) {
  const raw = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const language = raw.language === "zh" ? "zh" : "en";
  const harnesses = Array.isArray(raw.harnesses) && raw.harnesses.length > 0
    ? Array.from(new Set(raw.harnesses.map(normalizeHarnessName).filter(Boolean)))
    : [...DEFAULT_MEMORY_CONFIG.harnesses];
  const guardrails = Array.isArray(raw.guardrails)
    ? raw.guardrails.map((g) => String(g || "").trim()).filter(Boolean)
    : [...DEFAULT_MEMORY_CONFIG.guardrails];
  const healthPorts = Array.isArray(raw.healthPorts)
    ? raw.healthPorts
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
    : [];
  const domainCwdPatterns =
    raw.domainCwdPatterns && typeof raw.domainCwdPatterns === "object" && !Array.isArray(raw.domainCwdPatterns)
      ? { ...raw.domainCwdPatterns }
      : {};
  const skillRoots = Array.isArray(raw.skillRoots) ? raw.skillRoots : [];
  const customSecretPatterns = Array.isArray(raw.customSecretPatterns) ? raw.customSecretPatterns : [];
  const frictionPatterns = {
    en: Array.isArray(raw.frictionPatterns?.en) ? raw.frictionPatterns.en : [],
    zh: Array.isArray(raw.frictionPatterns?.zh) ? raw.frictionPatterns.zh : [],
  };

  return {
    schema: SIM_SCHEMA,
    version: Number(raw.version) || 1,
    language,
    harnesses,
    guardrails,
    domainCwdPatterns,
    healthPorts,
    skillRoots,
    customSecretPatterns,
    frictionPatterns,
  };
}

export async function loadMemoryConfig(memoryDir) {
  const cfgPath = path.join(memoryDir, "memory.config.json");
  const raw = await readJsonIfExists(cfgPath, null);
  return mergeMemoryConfig(raw);
}

export async function saveMemoryConfig(memoryDir, config) {
  const cfgPath = path.join(memoryDir, "memory.config.json");
  const normalized = mergeMemoryConfig(config);
  await atomicWriteJson(cfgPath, normalized);
  return normalized;
}

export function buildStarterSeed({ withExamples = false } = {}) {
  const base = {
    schema: SIM_SCHEMA,
    paper: {
      title: "Self-Improvement Memory for Coding Agents (SIM)",
      arxiv: "2611.18856",
      adaptation:
        "Separates lightweight routine Task Policy reads (CURRENT.md) from full Optimizer and Transfer history (INDEX.md, SIM.md, ROBUST.md, TRANSFER.md).",
    },
    aliases: {},
    entries: [],
  };

  if (!withExamples) {
    return base;
  }

  const today = new Date().toISOString().slice(0, 10);
  base.entries = [
    {
      id: "atomic-json-state-writes",
      entry_kind: "problem",
      domain: "runtime-reliability",
      problem: "Concurrent state updates can truncate JSON config files when written directly in place",
      scope: "shared",
      transfer_mode: "direct",
      recheck_on: [],
      decision: "retain",
      parent_id: null,
      related_ids: [],
      attempts: [
        {
          id: "atomic-json-state-writes-v1",
          action: "revise",
          artifact: { kind: "script", ref: "server/memory/lock-io.mjs" },
          files: ["server/memory/lock-io.mjs"],
          rationale: "Write to a temporary file in the same directory, fsync, and atomically rename under an exclusive lockfile.",
          predicted: "State files remain valid JSON across concurrent writes and abrupt process termination.",
          predicted_targets: ["concurrent-write-integrity", "crash-safe-rename"],
          observed: {
            status: "confirmed",
            summary: "Verified atomic temp-write + fsync + rename preserves valid JSON under concurrent load.",
            evidence: "Unit and concurrency smoke tests pass across POSIX and Windows file semantics.",
            fixed_targets: ["concurrent-write-integrity", "crash-safe-rename"],
            missed_targets: [],
          },
          provenance: {
            harness: ["codex", "claude-code"],
            model: "example-seed",
            domain: "runtime-reliability",
            date: today,
            source: "starter-example",
          },
          install_state: "active",
          superseded_by: null,
          backfilled: false,
        },
      ],
    },
    {
      id: "ci-timeout-recalibration",
      entry_kind: "problem",
      domain: "testing",
      problem: "Long-running integration suites intermittently time out after switching models or CI runners",
      scope: "shared",
      transfer_mode: "recalibrate",
      recheck_on: ["model_change", "env_change"],
      decision: "review",
      parent_id: null,
      related_ids: [],
      attempts: [
        {
          id: "ci-timeout-recalibration-v1",
          action: "revise",
          artifact: { kind: "rule", ref: "docs/testing-timeouts.md" },
          files: ["docs/testing-timeouts.md"],
          rationale: "Separate startup readiness checks from end-to-end execution budgets and avoid short high-frequency polling.",
          predicted: "Eliminate spurious timeout flakes while keeping feedback bounded.",
          predicted_targets: ["startup-readiness-check", "slow-runner-budget"],
          observed: {
            status: "partial",
            summary: "Startup readiness checks stabilized local runs; slower CI runner budgets still need verification.",
            evidence: "Local test suite passed; awaiting verification on constrained CI environment.",
            fixed_targets: ["startup-readiness-check"],
            missed_targets: ["slow-runner-budget"],
          },
          provenance: {
            harness: ["codex"],
            model: "example-seed",
            domain: "testing",
            date: today,
            source: "starter-example",
          },
          install_state: "active",
          superseded_by: null,
          backfilled: false,
        },
      ],
    },
    {
      id: "preserve-diverged-skill-variants",
      entry_kind: "guardrail",
      domain: "skills-governance",
      problem: "Never overwrite a diverged skill copy in another harness root without explicit human diff review",
      scope: "shared",
      transfer_mode: "direct",
      recheck_on: ["harness_change"],
      decision: "retain",
      parent_id: null,
      related_ids: [],
      attempts: [
        {
          id: "preserve-diverged-skill-variants-rule",
          action: "add",
          artifact: { kind: "rule", ref: "SKILLS.md" },
          files: ["SKILLS.md"],
          rationale: "Different coding harnesses may intentionally customize skill scripts or prompt wrappers.",
          predicted: "Prevent silent loss of harness-specific instructions during skill sync.",
          predicted_targets: ["block-blind-overwrite"],
          observed: {
            status: "confirmed",
            summary: "Skill governance blocks symlink linking whenever tree SHA-256 hashes diverge.",
            evidence: "Enforced by skills.mjs linkSkill() divergence guard and explicit confirm flag.",
            fixed_targets: ["block-blind-overwrite"],
            missed_targets: [],
          },
          provenance: {
            harness: ["codex", "claude-code", "copilot"],
            model: "example-seed",
            domain: "skills-governance",
            date: today,
            source: "user-rule",
          },
          install_state: "active",
          superseded_by: null,
          backfilled: false,
        },
      ],
    },
  ];
  return base;
}

