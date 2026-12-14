import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandUserPath, normalizePathKey, samePath } from "../lib/platform.mjs";
import { readJsonIfExistsSync, readTextIfExistsSync, scrubSecrets } from "./lock-io.mjs";

const WORKSPACE_INSTRUCTION_CANDIDATES = [
  { file: "AGENTS.md", harness: "codex" },
  { file: "CLAUDE.md", harness: "claude-code" },
  { file: "GEMINI.md", harness: "gemini" },
  { file: ".github/copilot-instructions.md", harness: "copilot" },
  { file: ".cursorrules", harness: "cursor" },
];

function mtimeIso(filePath) {
  try {
    return fs.statSync(filePath).mtime.toISOString();
  } catch {
    return "";
  }
}

function safeExcerpt(filePath, maxChars = 3000, extraSecretPatterns = []) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  const raw = readTextIfExistsSync(filePath, maxChars * 4);
  if (!raw) return "";
  const scrubbed = scrubSecrets(raw, extraSecretPatterns);
  return scrubbed.length > maxChars ? scrubbed.slice(0, maxChars) + "\n... (truncated)" : scrubbed;
}

function countMatchingFilesBounded(rootDir, ext, { maxDepth = 3, maxFiles = 2000 } = {}) {
  if (!rootDir || !fs.existsSync(rootDir)) return 0;
  let count = 0;
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && count < maxFiles) {
    const { dir, depth } = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (count >= maxFiles) break;
      if (ent.isFile() && ent.name.endsWith(ext)) {
        count += 1;
      } else if (ent.isDirectory() && depth < maxDepth && !ent.name.startsWith(".")) {
        stack.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
      }
    }
  }
  return count;
}

async function openReadOnlySqlite(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const mod = await import("node:sqlite");
    if (!mod?.DatabaseSync) return null;
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function resolveVscodeCodeUserDir(homeDir = os.homedir(), platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Code", "User");
  }
  if (platform === "win32") {
    const isDefaultHome = samePath(homeDir, os.homedir(), "win32");
    const appData = (isDefaultHome && env?.APPDATA) || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Code", "User");
  }
  return path.join(homeDir, ".config", "Code", "User");
}

export function resolveVscodeUserPromptsDir(
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env
) {
  return path.join(resolveVscodeCodeUserDir(homeDir, platform, env), "prompts");
}

function getVscodeCopilotPitfallsPath(
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env
) {
  return path.join(
    resolveVscodeCodeUserDir(homeDir, platform, env),
    "globalStorage",
    "github.copilot-chat",
    "memory-tool",
    "memories",
    "tool-pitfalls.md"
  );
}

export function probeWorkspaceInstructions(
  workspaces = [],
  { extraSecretPatterns = [], homeDir = os.homedir(), env = process.env, platform = process.platform } = {}
) {
  const found = [];
  const seenPaths = new Set();
  for (const rawWs of Array.isArray(workspaces) ? workspaces : []) {
    if (!rawWs || !String(rawWs).trim()) continue;
    const expandedWs = expandUserPath(String(rawWs).trim(), { homeDir, env, platform });
    if (!expandedWs) continue;
    const absWs = path.resolve(expandedWs);
    if (!fs.existsSync(absWs)) continue;
    for (const cand of WORKSPACE_INSTRUCTION_CANDIDATES) {
      const fullPath = path.join(absWs, cand.file);
      const pathKey = normalizePathKey(fullPath, platform);
      if (seenPaths.has(pathKey) || !fs.existsSync(fullPath)) continue;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        seenPaths.add(pathKey);
        found.push({
          workspace: absWs,
          workspaceName: path.basename(absWs) || absWs,
          harness: cand.harness,
          relativePath: cand.file,
          path: fullPath,
          updatedAt: st.mtime.toISOString(),
          sizeBytes: st.size,
          excerpt: safeExcerpt(fullPath, 2400, extraSecretPatterns),
        });
      } catch {
        // Skip unreadable file
      }
    }
  }
  return found;
}

async function probeCodex(homeDir, extraSecretPatterns) {
  const codexDir = path.join(homeDir, ".codex");
  const agentsMd = path.join(codexDir, "AGENTS.md");
  const v1Summary = path.join(codexDir, "memories", "memory_summary.md");
  const v2Summary = path.join(codexDir, "memories_v2", "memory_summary.md");
  const v1RolloutsDir = path.join(codexDir, "memories", "rollout_summaries");
  const v2RolloutsDir = path.join(codexDir, "memories_v2", "rollout_summaries");

  let notesDir = path.join(codexDir, "memories", "extensions", "ad_hoc", "notes");
  if (!fs.existsSync(notesDir)) {
    notesDir = path.join(codexDir, "memories_v2", "extensions", "ad_hoc", "notes");
  }
  const notes = [];
  if (fs.existsSync(notesDir)) {
    try {
      const files = fs.readdirSync(notesDir).filter((f) => f.endsWith(".md")).sort().reverse().slice(0, 8);
      for (const name of files) {
        const full = path.join(notesDir, name);
        notes.push({
          name,
          updatedAt: mtimeIso(full),
          excerpt: safeExcerpt(full, 1200, extraSecretPatterns),
        });
      }
    } catch {
      // Ignore unreadable notes
    }
  }

  const v1RolloutCount = countMatchingFilesBounded(v1RolloutsDir, ".md", { maxDepth: 1 });
  const v2RolloutCount = countMatchingFilesBounded(v2RolloutsDir, ".md", { maxDepth: 1 });
  const instructions = safeExcerpt(agentsMd, 2400, extraSecretPatterns);
  const v1Excerpt = safeExcerpt(v1Summary, 2400, extraSecretPatterns);
  const v2Excerpt = safeExcerpt(v2Summary, 2400, extraSecretPatterns);
  const detected = Boolean(fs.existsSync(codexDir) && (instructions || v1Excerpt || v2Excerpt || v1RolloutCount || v2RolloutCount || notes.length));

  return {
    detected,
    instructionsPath: fs.existsSync(agentsMd) ? agentsMd : "",
    instructionsUpdatedAt: mtimeIso(agentsMd),
    instructions,
    v1UpdatedAt: mtimeIso(v1Summary),
    v2UpdatedAt: mtimeIso(v2Summary),
    v1RolloutCount,
    v2RolloutCount,
    notesCount: notes.length,
    notes,
    v1SummaryExcerpt: v1Excerpt,
    v2SummaryExcerpt: v2Excerpt,
  };
}

async function probeClaudeCode(homeDir, extraSecretPatterns) {
  const claudeDir = path.join(homeDir, ".claude");
  const claudeMd = path.join(claudeDir, "CLAUDE.md");
  const projectsDir = path.join(claudeDir, "projects");
  const sessionFileCount = countMatchingFilesBounded(projectsDir, ".jsonl", { maxDepth: 3 });
  const instructions = safeExcerpt(claudeMd, 2400, extraSecretPatterns);
  const detected = Boolean(fs.existsSync(claudeDir) && (instructions || sessionFileCount > 0));

  return {
    detected,
    instructionsPath: fs.existsSync(claudeMd) ? claudeMd : "",
    instructionsUpdatedAt: mtimeIso(claudeMd),
    instructions,
    sessionFileCount,
  };
}

async function probeGemini(homeDir, extraSecretPatterns) {
  const geminiDir = path.join(homeDir, ".gemini");
  const geminiMd = path.join(geminiDir, "GEMINI.md");
  const agyDbPath = path.join(geminiDir, "antigravity", "conversation_summaries.db");
  const instructions = safeExcerpt(geminiMd, 2400, extraSecretPatterns);
  let conversationCount = 0;
  const recentConversations = [];

  const db = await openReadOnlySqlite(agyDbPath);
  if (db) {
    try {
      const countRow = db.prepare(
        "SELECT COUNT(*) AS cnt FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0"
      ).get();
      conversationCount = Number(countRow?.cnt || 0);
      const rows = db.prepare(
        "SELECT conversation_id, title, last_modified_time, status FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 ORDER BY last_modified_time DESC LIMIT 8"
      ).all();
      for (const r of rows) {
        recentConversations.push({
          id: String(r.conversation_id || ""),
          title: scrubSecrets(String(r.title || ""), extraSecretPatterns).slice(0, 140),
          updatedAt: String(r.last_modified_time || ""),
          status: String(r.status || ""),
        });
      }
    } catch {
      // Schema mismatch or unreadable SQLite table; degrade gracefully
    } finally {
      try { db.close(); } catch {}
    }
  }

  const detected = Boolean(fs.existsSync(geminiDir) && (instructions || conversationCount > 0));
  return {
    detected,
    instructionsPath: fs.existsSync(geminiMd) ? geminiMd : "",
    instructionsUpdatedAt: mtimeIso(geminiMd),
    instructions,
    conversationCount,
    recentConversations,
  };
}

async function probeCopilot(homeDir, platform, env, extraSecretPatterns) {
  const copilotDir = path.join(homeDir, ".copilot");
  const instructionsMd = path.join(copilotDir, "copilot-instructions.md");
  const pitfallsPath = getVscodeCopilotPitfallsPath(homeDir, platform, env);
  const dbPath = path.join(copilotDir, "session-store.db");

  const instructions = safeExcerpt(instructionsMd, 2400, extraSecretPatterns);
  const toolPitfalls = safeExcerpt(pitfallsPath, 2400, extraSecretPatterns);
  let sessionCount = 0;
  const recentCheckpoints = [];

  const db = await openReadOnlySqlite(dbPath);
  if (db) {
    try {
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM sessions").get();
      sessionCount = Number(countRow?.cnt || 0);
      const rows = db.prepare(
        "SELECT id, title, overview, work_done, created_at FROM checkpoints ORDER BY id DESC LIMIT 8"
      ).all();
      for (const r of rows) {
        recentCheckpoints.push({
          id: Number(r.id || 0),
          title: scrubSecrets(String(r.title || ""), extraSecretPatterns).slice(0, 140),
          summary: scrubSecrets(String(r.work_done || r.overview || ""), extraSecretPatterns).slice(0, 320),
          createdAt: String(r.created_at || ""),
        });
      }
    } catch {
      // Degrade gracefully on differing schema or busy DB
    } finally {
      try { db.close(); } catch {}
    }
  }

  const detected = Boolean(instructions || toolPitfalls || sessionCount > 0 || recentCheckpoints.length > 0);
  return {
    detected,
    instructionsPath: fs.existsSync(instructionsMd) ? instructionsMd : "",
    instructionsUpdatedAt: mtimeIso(instructionsMd),
    instructions,
    sessionCount,
    checkpointCount: recentCheckpoints.length,
    recentCheckpoints,
    toolPitfalls,
  };
}

async function probeOpenClaw(homeDir, extraSecretPatterns) {
  const openclawDir = path.join(homeDir, ".openclaw");
  const wsMem = path.join(openclawDir, "workspace", "MEMORY.md");
  const agentsDir = path.join(openclawDir, "agents");
  const agentMemories = [];

  if (fs.existsSync(agentsDir)) {
    try {
      const dirs = fs.readdirSync(agentsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 16);
      for (const d of dirs) {
        let cand = path.join(agentsDir, d.name, "agent", "MEMORY.md");
        if (!fs.existsSync(cand)) {
          cand = path.join(agentsDir, d.name, "workspace", "MEMORY.md");
        }
        if (fs.existsSync(cand)) {
          const excerpt = safeExcerpt(cand, 1200, extraSecretPatterns);
          if (excerpt) {
            agentMemories.push({
              agent: d.name,
              path: cand,
              updatedAt: mtimeIso(cand),
              excerpt,
            });
          }
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  const workspaceMemoryExcerpt = safeExcerpt(wsMem, 2400, extraSecretPatterns);
  const detected = Boolean(fs.existsSync(openclawDir) && (workspaceMemoryExcerpt || agentMemories.length > 0));
  return {
    detected,
    workspaceMemoryPath: fs.existsSync(wsMem) ? wsMem : "",
    workspaceMemoryUpdatedAt: mtimeIso(wsMem),
    workspaceMemoryExcerpt,
    agentMemoryCount: agentMemories.length,
    agentMemories,
  };
}

function probeReflectionState(memoryDir, extraSecretPatterns) {
  const stateDir = path.join(memoryDir, "state");
  const statePath = path.join(stateDir, "reflection-state.json");
  const reportsDir = path.join(stateDir, "reports");
  const state = readJsonIfExistsSync(statePath, {}) || {};
  let latestReportName = "";
  let latestReportMd = "";
  if (fs.existsSync(reportsDir)) {
    try {
      const reports = fs.readdirSync(reportsDir).filter((f) => f.endsWith(".md")).sort().reverse();
      if (reports.length > 0) {
        latestReportName = reports[0];
        latestReportMd = safeExcerpt(path.join(reportsDir, reports[0]), 4000, extraSecretPatterns);
      }
    } catch {
      // Ignore unreadable reports directory
    }
  }
  return {
    lastRunAt: String(state.last_run_at || ""),
    lastWatermarkMs: Number(state.last_watermark_ms || 0),
    latestReportName,
    latestReportMd,
  };
}

export async function collectNativeMemoriesDetailed({
  memoryDir = "",
  homeDir = os.homedir(),
  workspaces = [],
  platform = process.platform,
  env = process.env,
  extraSecretPatterns = [],
} = {}) {
  const [codex, claude_code, gemini, copilot, openclaw] = await Promise.all([
    probeCodex(homeDir, extraSecretPatterns),
    probeClaudeCode(homeDir, extraSecretPatterns),
    probeGemini(homeDir, extraSecretPatterns),
    probeCopilot(homeDir, platform, env, extraSecretPatterns),
    probeOpenClaw(homeDir, extraSecretPatterns),
  ]);

  const workspaceInstructions = probeWorkspaceInstructions(workspaces, {
    extraSecretPatterns,
    homeDir,
    env,
    platform,
  });
  const reflection = memoryDir ? probeReflectionState(memoryDir, extraSecretPatterns) : {
    lastRunAt: "",
    lastWatermarkMs: 0,
    latestReportName: "",
    latestReportMd: "",
  };

  const detectedHarnesses = [];
  if (codex.detected) detectedHarnesses.push("codex");
  if (claude_code.detected) detectedHarnesses.push("claude-code");
  if (gemini.detected) detectedHarnesses.push("gemini");
  if (copilot.detected) detectedHarnesses.push("copilot");
  if (openclaw.detected) detectedHarnesses.push("openclaw");

  return {
    scannedAt: new Date().toISOString(),
    detectedHarnesses,
    workspaceInstructions,
    codex,
    claude_code,
    gemini,
    copilot,
    openclaw,
    reflection,
  };
}

export async function collectNativeMemories(opts = {}) {
  const detailed = await collectNativeMemoriesDetailed(opts);
  const items = [];

  for (const ws of detailed.workspaceInstructions || []) {
    items.push({
      id: "workspace:" + ws.workspaceName + ":" + ws.relativePath,
      label: ws.workspaceName + " · " + ws.relativePath,
      name: ws.relativePath,
      harness: ws.harness,
      scope: "workspace",
      path: ws.path,
      updatedAt: ws.updatedAt,
      bytes: ws.sizeBytes,
      size: ws.sizeBytes,
      preview: ws.excerpt,
      content: ws.excerpt,
    });
  }

  const pushUserItem = (id, label, harness, filePath, content, updatedAt, meta = {}) => {
    if (!content && !filePath) return;
    const text = String(content || "");
    items.push({
      id,
      label,
      name: path.basename(filePath || label),
      harness,
      scope: "user",
      path: filePath || "",
      updatedAt: updatedAt || "",
      bytes: Buffer.byteLength(text, "utf8"),
      size: text.length,
      preview: text.slice(0, 600),
      content: text,
      meta,
    });
  };

  if (detailed.codex?.instructions) {
    pushUserItem(
      "user:codex:agents",
      "Codex AGENTS.md",
      "codex",
      detailed.codex.instructionsPath,
      detailed.codex.instructions,
      detailed.codex.instructionsUpdatedAt
    );
  }
  if (detailed.codex?.v1SummaryExcerpt || detailed.codex?.v2SummaryExcerpt) {
    const sum = detailed.codex.v2SummaryExcerpt || detailed.codex.v1SummaryExcerpt;
    pushUserItem(
      "user:codex:summary",
      "Codex Memory Summary",
      "codex",
      path.join(opts.homeDir || os.homedir(), ".codex", detailed.codex.v2SummaryExcerpt ? "memories_v2" : "memories", "memory_summary.md"),
      sum,
      detailed.codex.v2UpdatedAt || detailed.codex.v1UpdatedAt,
      {
        v1RolloutCount: detailed.codex.v1RolloutCount,
        v2RolloutCount: detailed.codex.v2RolloutCount,
        notesCount: detailed.codex.notesCount,
      }
    );
  }
  if (detailed.claude_code?.instructions) {
    pushUserItem(
      "user:claude:instructions",
      "Claude Code CLAUDE.md",
      "claude-code",
      detailed.claude_code.instructionsPath,
      detailed.claude_code.instructions,
      detailed.claude_code.instructionsUpdatedAt,
      { sessionFileCount: detailed.claude_code.sessionFileCount }
    );
  }
  if (detailed.gemini?.instructions) {
    pushUserItem(
      "user:gemini:instructions",
      "Gemini GEMINI.md",
      "gemini",
      detailed.gemini.instructionsPath,
      detailed.gemini.instructions,
      detailed.gemini.instructionsUpdatedAt,
      { conversationCount: detailed.gemini.conversationCount }
    );
  }
  if (detailed.copilot?.instructions) {
    pushUserItem(
      "user:copilot:instructions",
      "Copilot Instructions",
      "copilot",
      detailed.copilot.instructionsPath,
      detailed.copilot.instructions,
      detailed.copilot.instructionsUpdatedAt,
      { sessionCount: detailed.copilot.sessionCount, checkpointCount: detailed.copilot.checkpointCount }
    );
  }
  if (detailed.copilot?.toolPitfalls) {
    pushUserItem(
      "user:copilot:pitfalls",
      "VS Code Copilot Tool Pitfalls",
      "copilot",
      getVscodeCopilotPitfallsPath(
        opts.homeDir || os.homedir(),
        opts.platform || process.platform,
        opts.env || process.env
      ),
      detailed.copilot.toolPitfalls,
      ""
    );
  }
  if (detailed.openclaw?.workspaceMemoryExcerpt) {
    pushUserItem(
      "user:openclaw:workspace",
      "OpenClaw Workspace MEMORY.md",
      "openclaw",
      detailed.openclaw.workspaceMemoryPath,
      detailed.openclaw.workspaceMemoryExcerpt,
      detailed.openclaw.workspaceMemoryUpdatedAt,
      { agentMemoryCount: detailed.openclaw.agentMemoryCount }
    );
  }
  return items;
}
