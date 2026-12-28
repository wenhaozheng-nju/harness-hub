import { DatabaseSync } from "node:sqlite";
import { openReadOnlyDb } from "./db-utils.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizePathKey, stripWinVerbatimPrefix, writeFileAtomicSync } from "./platform.mjs";
import { toPlainPreview } from "./sanitize.mjs";
import { safeSessionId } from "./security.mjs";

function formatYamlQuoted(str) {
  return JSON.stringify(String(str ?? ""));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function detectGitWorkspaceInfo(workDir) {
  const startDir = stripWinVerbatimPrefix(String(workDir || "").trim());
  if (!startDir || startDir.startsWith("__") || !path.isAbsolute(startDir)) {
    return { isGit: false, gitRoot: "", branch: "" };
  }
  let cur = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(cur, ".git");
    try {
      const st = fs.statSync(dotGit);
      let gitDir = "";
      if (st.isDirectory()) {
        gitDir = dotGit;
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8").trim();
        const m = /^gitdir:\s*(.+)$/i.exec(raw);
        if (m) {
          gitDir = path.resolve(cur, m[1].trim());
        }
      }
      if (gitDir) {
        let branch = "";
        try {
          const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
          const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
          if (refMatch) branch = refMatch[1].trim();
        } catch {}
        return { isGit: true, gitRoot: cur, branch };
      }
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { isGit: false, gitRoot: "", branch: "" };
}

export function isGeneralChatWorkDir(workDir, copilotHome = "") {
  const raw = stripWinVerbatimPrefix(String(workDir || "").trim());
  if (!raw || raw === "__general__") return true;
  const normalized = normalizePathKey(raw);
  if (normalized.includes("/.copilot/chats/") || normalized.endsWith("/.copilot/chats")) return true;
  if (copilotHome) {
    const prefixes = new Set([normalizePathKey(path.resolve(copilotHome)) + "/chats/"]);
    try {
      prefixes.add(normalizePathKey(fs.realpathSync(copilotHome)) + "/chats/");
    } catch {}
    let realWork = normalized;
    try {
      realWork = normalizePathKey(fs.realpathSync(raw));
    } catch {}
    for (const prefix of prefixes) {
      if (normalized.startsWith(prefix) || realWork.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function ensureWorkspaceYamlMetadata({
  copilotHome,
  copilotStateDir = "",
  sessionId,
  workDir = "",
  title = "",
  summary = "",
  publishToDesktop = true,
  userNamed = false,
  ensureDir = false,
  nowIso = new Date().toISOString(),
} = {}) {
  if ((!copilotHome && !copilotStateDir) || !sessionId) return false;
  let cleanSid;
  try {
    cleanSid = safeSessionId(sessionId);
  } catch {
    return false;
  }
  const stateRoot = copilotStateDir || path.join(copilotHome, "session-state");
  const sessionDir = path.join(stateRoot, cleanSid);
  if (!ensureDir && !fs.existsSync(sessionDir)) return false;
  const wsPath = path.join(sessionDir, "workspace.yaml");
  try {
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const cleanWorkDir = stripWinVerbatimPrefix(String(workDir || "").trim());
    const gitInfo = !isGeneralChatWorkDir(cleanWorkDir, copilotHome)
      ? detectGitWorkspaceInfo(cleanWorkDir)
      : { isGit: false, gitRoot: "", branch: "" };
    const existingRaw = fs.existsSync(wsPath) ? fs.readFileSync(wsPath, "utf8") : "";
    const lines = existingRaw ? existingRaw.split(/\r?\n/) : [];
    const seen = new Set();
    const nextLines = [];

    const desired = new Map();
    desired.set("id", cleanSid);
    if (cleanWorkDir && cleanWorkDir !== "__general__") {
      desired.set("cwd", formatYamlQuoted(path.resolve(cleanWorkDir)));
    }
    if (publishToDesktop) desired.set("client_name", formatYamlQuoted("github/cli"));
    if (gitInfo.isGit && gitInfo.gitRoot) desired.set("git_root", formatYamlQuoted(gitInfo.gitRoot));
    if (gitInfo.isGit && gitInfo.branch) desired.set("branch", formatYamlQuoted(gitInfo.branch));
    if (summary) desired.set("summary", formatYamlQuoted(summary));
    if (title && userNamed) {
      desired.set("name", formatYamlQuoted(title));
      desired.set("user_named", "true");
    }
    desired.set("updated_at", formatYamlQuoted(nowIso));

    for (const line of lines) {
      if (!line.trim()) continue;
      const m = /^([a-z_]+):\s*(.*)$/.exec(line);
      if (!m) {
        nextLines.push(line);
        continue;
      }
      const key = m[1];
      seen.add(key);
      if (key === "client_name" && !publishToDesktop) {
        nextLines.push(line);
        continue;
      }
      if ((key === "name" || key === "user_named") && !userNamed) {
        nextLines.push(line);
        continue;
      }
      if (key === "summary" && !summary) {
        nextLines.push(line);
        continue;
      }
      if (desired.has(key)) {
        nextLines.push(`${key}: ${desired.get(key)}`);
      } else {
        nextLines.push(line);
      }
    }

    if (!seen.has("created_at")) {
      nextLines.push(`created_at: ${formatYamlQuoted(nowIso)}`);
    }
    for (const [key, val] of desired.entries()) {
      if (!seen.has(key)) {
        nextLines.push(`${key}: ${val}`);
      }
    }

    writeFileAtomicSync(wsPath, nextLines.join("\n") + "\n", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function readTableColumns(db, tableName) {
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    if (!exists) return null;
    return new Set(
      db.prepare(`PRAGMA table_info(${tableName})`).all().map((r) => String(r.name || ""))
    );
  } catch {
    return null;
  }
}

function insertRowByColumns(db, tableName, cols, valuesMap) {
  const entries = Object.entries(valuesMap).filter(([k, v]) => cols.has(k) && v !== undefined);
  if (entries.length === 0) return false;
  const names = entries.map(([k]) => k);
  const placeholders = names.map(() => "?");
  const params = entries.map(([, v]) => v);
  db.prepare(`INSERT INTO ${tableName} (${names.join(", ")}) VALUES (${placeholders.join(", ")})`).run(...params);
  return true;
}

function ensureProjectCheckoutRow(db, projectId, projectRoot) {
  if (!projectId || !projectRoot) return false;
  const checkoutCols = readTableColumns(db, "project_checkouts");
  if (
    !checkoutCols ||
    !checkoutCols.has("project_id") ||
    !checkoutCols.has("host_id") ||
    !checkoutCols.has("root_resource_uri")
  ) {
    return false;
  }
  try {
    const rootUri = pathToFileURL(path.resolve(projectRoot)).href;
    db.prepare(
      "INSERT OR IGNORE INTO project_checkouts (project_id, host_id, root_resource_uri) VALUES (?, 'local', ?)"
    ).run(projectId, rootUri);
    return true;
  } catch {
    return false;
  }
}

export function syncSessionToDesktopDb({
  copilotHome,
  copilotStateDir = "",
  sessionId,
  workDir = "",
  title = "",
  prompt = "",
  model = "auto",
  reasoningEffort = "",
  isRunning,
  createdAtIso = "",
  updatedAtIso = "",
  titleSource = "",
  publishToDesktop = true,
  ensureStateDir = false,
} = {}) {
  if (!copilotHome || !sessionId || publishToDesktop === false) {
    return { synced: false, reason: "disabled_or_missing_id" };
  }
  let cleanSid;
  try {
    cleanSid = safeSessionId(sessionId);
  } catch {
    return { synced: false, reason: "invalid_session_id" };
  }
  const nowIso = updatedAtIso || new Date().toISOString();
  const effectiveCreatedIso = createdAtIso || nowIso;
  const explicitTitle = toPlainPreview(String(title || "").trim(), 96).replace(/\s+/g, " ").trim();
  const cleanTitle = toPlainPreview(
    explicitTitle || String(prompt || "").trim() || `Copilot ${cleanSid.slice(0, 8)}`,
    96
  ).replace(/\s+/g, " ").trim();

  const desktopDbPath = path.join(copilotHome, "data.db");
  const hasDesktopDb = fs.existsSync(desktopDbPath);

  ensureWorkspaceYamlMetadata({
    copilotHome,
    copilotStateDir,
    sessionId: cleanSid,
    workDir,
    title: titleSource === "user" ? cleanTitle : "",
    summary: cleanTitle,
    publishToDesktop: true,
    userNamed: titleSource === "user",
    ensureDir: Boolean(ensureStateDir),
    nowIso,
  });

  if (!hasDesktopDb) {
    return { synced: false, reason: "no_desktop_db" };
  }

  const isGeneralChat = isGeneralChatWorkDir(workDir, copilotHome);
  const cleanWorkDir = stripWinVerbatimPrefix(String(workDir || "").trim());
  const resolvedWorkDir =
    !isGeneralChat && cleanWorkDir
      ? (() => {
          try {
            return stripWinVerbatimPrefix(fs.realpathSync(cleanWorkDir));
          } catch {
            return path.resolve(cleanWorkDir);
          }
        })()
      : "";
  const gitInfo = resolvedWorkDir
    ? detectGitWorkspaceInfo(resolvedWorkDir)
    : { isGit: false, gitRoot: "", branch: "" };

  let db;
  try {
    db = new DatabaseSync(desktopDbPath, { timeout: 600 });
    const sessionCols = readTableColumns(db, "sessions");
    // Require full Copilot Desktop schema (`session_type`) so minimal test stubs are untouched.
    if (!sessionCols || !sessionCols.has("id") || !sessionCols.has("session_type")) {
      return { synced: false, reason: "incompatible_desktop_schema" };
    }

    const existingSession = db
      .prepare(
        `SELECT id${sessionCols.has("title") ? ", title" : ""}${sessionCols.has("title_source") ? ", title_source" : ""}${sessionCols.has("session_type") ? ", session_type" : ""}${sessionCols.has("archived_at") ? ", archived_at" : ""} FROM sessions WHERE id = ?`
      )
      .get(cleanSid);

    // Native GitHub Copilot.app workspace sessions use session_type = 'project'.
    // Using 'cli_session' hides workspaces whenever sessions.cli.daysToShow defaults to 0.
    let effectiveSessionType = isGeneralChat ? "general_chat" : "project";
    let effectiveTitle = cleanTitle;

    if (!existingSession) {
      const baseValues = {
        id: cleanSid,
        title: cleanTitle,
        session_type: effectiveSessionType,
        model: model || "auto",
        reasoning_effort: reasoningEffort || null,
        is_running: typeof isRunning === "boolean" ? (isRunning ? 1 : 0) : 0,
        was_interrupted: 0,
        created_at: effectiveCreatedIso,
        updated_at: nowIso,
        execution_location: "local",
        auto_approve: 1,
        permission_mode: "on",
        title_source: titleSource === "user" ? "user" : "auto",
      };
      try {
        insertRowByColumns(db, "sessions", sessionCols, baseValues);
      } catch (insertErr) {
        if (!isGeneralChat && /CHECK constraint/i.test(String(insertErr?.message || ""))) {
          effectiveSessionType = "cli_session";
          insertRowByColumns(db, "sessions", sessionCols, {
            ...baseValues,
            session_type: effectiveSessionType,
          });
        } else {
          throw insertErr;
        }
      }
    } else {
      effectiveTitle = String(existingSession.title || "").trim() || cleanTitle;
      const sets = [];
      const params = [];
      if (sessionCols.has("updated_at")) {
        sets.push("updated_at = ?");
        params.push(nowIso);
      }
      if (typeof isRunning === "boolean" && sessionCols.has("is_running")) {
        sets.push("is_running = ?");
        params.push(isRunning ? 1 : 0);
        if (isRunning && sessionCols.has("archived_at") && existingSession.archived_at) {
          sets.push("archived_at = NULL");
        }
      }
      if (model && model !== "auto" && sessionCols.has("model")) {
        sets.push("model = ?");
        params.push(model);
      }
      if (reasoningEffort && sessionCols.has("reasoning_effort")) {
        sets.push("reasoning_effort = ?");
        params.push(reasoningEffort);
      }
      const userLocked = existingSession.title_source === "user";
      if (
        cleanTitle &&
        sessionCols.has("title") &&
        (titleSource === "user" || (!userLocked && (!existingSession.title || Boolean(explicitTitle))))
      ) {
        sets.push("title = ?");
        params.push(cleanTitle);
        effectiveTitle = cleanTitle;
        if (titleSource === "user" && sessionCols.has("title_source")) {
          sets.push("title_source = 'user'");
        }
      }
      if (sets.length > 0) {
        params.push(cleanSid);
        db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params);
      }
      if (!isGeneralChat && sessionCols.has("session_type") && existingSession.session_type === "cli_session") {
        try {
          db.prepare("UPDATE sessions SET session_type = 'project' WHERE id = ?").run(cleanSid);
        } catch {
          effectiveSessionType = "cli_session";
        }
      }
    }

    let workspaceId = null;
    let projectId = null;
    let projectPath = "";
    let containerKind = "";
    let isNewProject = false;
    if (!isGeneralChat && resolvedWorkDir) {
      const projectCols = readTableColumns(db, "projects");
      const workspaceCols = readTableColumns(db, "workspaces");
      if (
        projectCols &&
        workspaceCols &&
        projectCols.has("id") &&
        projectCols.has("main_repo_path") &&
        workspaceCols.has("session_id")
      ) {
        const candidatePaths = [resolvedWorkDir];
        if (gitInfo.isGit && gitInfo.gitRoot && gitInfo.gitRoot !== resolvedWorkDir) {
          candidatePaths.push(gitInfo.gitRoot);
        }
        let projRow = null;
        for (const p of candidatePaths) {
          projRow = db
            .prepare("SELECT id, container_kind, main_repo_path, default_branch FROM projects WHERE main_repo_path = ? LIMIT 1")
            .get(p);
          if (projRow) break;
        }
        if (!projRow) {
          const projectRoot = gitInfo.isGit && gitInfo.gitRoot ? gitInfo.gitRoot : resolvedWorkDir;
          projectId = crypto.randomUUID();
          projectPath = projectRoot;
          containerKind = gitInfo.isGit ? "repository" : "folder";
          isNewProject = true;
          insertRowByColumns(db, "projects", projectCols, {
            id: projectId,
            name: path.basename(projectRoot) || projectRoot,
            container_kind: containerKind,
            main_repo_path: projectRoot,
            default_branch: gitInfo.isGit ? (gitInfo.branch || "main") : "",
            show_in_sidebar: 1,
            created_at: effectiveCreatedIso,
            last_opened_at: nowIso,
          });
        } else {
          projectId = projRow.id;
          projectPath = String(projRow.main_repo_path || resolvedWorkDir);
          containerKind = String(projRow.container_kind || (gitInfo.isGit ? "repository" : "folder"));
          if (projectCols.has("show_in_sidebar")) {
            db.prepare("UPDATE projects SET show_in_sidebar = 1 WHERE id = ? AND show_in_sidebar = 0").run(projectId);
          }
        }
        ensureProjectCheckoutRow(db, projectId, projectPath);

        const existingWs = db
          .prepare(
            `SELECT id${workspaceCols.has("name") ? ", name" : ""}${workspaceCols.has("name_source") ? ", name_source" : ""}${workspaceCols.has("archived_at") ? ", archived_at" : ""} FROM workspaces WHERE session_id = ? LIMIT 1`
          )
          .get(cleanSid);

        if (!existingWs) {
          workspaceId = cleanSid;
          try {
            const clash = db.prepare("SELECT 1 FROM workspaces WHERE id = ? LIMIT 1").get(workspaceId);
            if (clash) workspaceId = crypto.randomUUID();
          } catch {
            workspaceId = crypto.randomUUID();
          }
          const useGitBranch = Boolean(
            gitInfo.isGit && containerKind === "repository"
          );
          insertRowByColumns(db, "workspaces", workspaceCols, {
            id: workspaceId,
            project_id: projectId,
            worktree_id: null,
            workspace_type: useGitBranch ? "branch" : "folder",
            branch: useGitBranch ? (gitInfo.branch || projRow?.default_branch || "main") : "",
            name: effectiveTitle,
            name_source: titleSource === "user" ? "user" : "auto",
            session_id: cleanSid,
            source_path: resolvedWorkDir,
            host_id: "local",
            is_initialized: 1,
            created_at: effectiveCreatedIso,
            updated_at: nowIso,
          });
        } else {
          workspaceId = existingWs.id;
          const wsSets = [];
          const wsParams = [];
          if (workspaceCols.has("updated_at")) {
            wsSets.push("updated_at = ?");
            wsParams.push(nowIso);
          }
          if (isRunning === true && workspaceCols.has("archived_at") && existingWs.archived_at) {
            wsSets.push("archived_at = NULL");
          }
          const wsUserLocked = existingWs.name_source === "user";
          if (
            effectiveTitle &&
            workspaceCols.has("name") &&
            (titleSource === "user" || (!wsUserLocked && (!existingWs.name || Boolean(explicitTitle))))
          ) {
            wsSets.push("name = ?");
            wsParams.push(effectiveTitle);
            if (titleSource === "user" && workspaceCols.has("name_source")) {
              wsSets.push("name_source = 'user'");
            }
          }
          if (wsSets.length > 0) {
            wsParams.push(workspaceId);
            db.prepare(`UPDATE workspaces SET ${wsSets.join(", ")} WHERE id = ?`).run(...wsParams);
          }
        }
      }
    }

    return {
      synced: true,
      sessionId: cleanSid,
      sessionType: effectiveSessionType,
      projectId,
      projectPath,
      containerKind,
      isNewProject,
      workspaceId,
      title: effectiveTitle,
      titleSource: titleSource === "user" ? "user" : "auto",
    };
  } catch (err) {
    return { synced: false, reason: err?.message || String(err) };
  } finally {
    db?.close();
  }
}

export function backfillRecentSessionsToDesktopDb({
  copilotHome,
  copilotStateDir = "",
  maxAgeMs = 7 * 24 * 3600_000,
  limit = 40,
} = {}) {
  if (!copilotHome) return { syncedCount: 0, repairedCount: 0, refreshHints: [] };
  const sessionDbPath = path.join(copilotHome, "session-store.db");
  const desktopDbPath = path.join(copilotHome, "data.db");
  if (!fs.existsSync(sessionDbPath) || !fs.existsSync(desktopDbPath)) {
    return { syncedCount: 0, repairedCount: 0, refreshHints: [] };
  }
  const stateRoot = copilotStateDir || path.join(copilotHome, "session-state");

  let rows = [];
  let sdb;
  try {
    sdb = openReadOnlyDb(sessionDbPath, { timeout: 400 });
    if (!sdb) return { syncedCount: 0, repairedCount: 0, refreshHints: [] };
    rows = sdb
      .prepare(
        [
          "SELECT s.id, s.cwd, s.summary, s.created_at, s.updated_at,",
          "  (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turn_count,",
          "  (SELECT t.user_message FROM turns t WHERE t.session_id = s.id AND t.user_message IS NOT NULL AND t.user_message != '' ORDER BY t.turn_index ASC LIMIT 1) AS first_user_msg",
          "FROM sessions s",
          "ORDER BY s.updated_at DESC",
          "LIMIT ?",
        ].join("\n")
      )
      .all(limit);
  } catch {
    return { syncedCount: 0, repairedCount: 0, refreshHints: [] };
  } finally {
    sdb?.close();
  }

  const existingDesktop = new Map();
  const existingWsBySession = new Set();
  let repairedCount = 0;
  const refreshHints = [];
  let ddb;
  try {
    ddb = new DatabaseSync(desktopDbPath, { timeout: 600 });
    const sessionCols = readTableColumns(ddb, "sessions");
    if (!sessionCols || !sessionCols.has("session_type")) {
      return { syncedCount: 0, repairedCount: 0, refreshHints };
    }
    const wsCols = readTableColumns(ddb, "workspaces");
    const projectCols = readTableColumns(ddb, "projects");

    // Upgrade previously synced workspace sessions that used session_type = 'cli_session'
    // (hidden by GitHub Copilot.app when sessions.cli.daysToShow defaults to 0).
    if (wsCols?.has("session_id")) {
      try {
        const upgraded = ddb
          .prepare(
            "UPDATE sessions SET session_type = 'project' WHERE session_type = 'cli_session' AND id IN (SELECT session_id FROM workspaces WHERE session_id IS NOT NULL)"
          )
          .run();
        repairedCount += Number(upgraded?.changes || 0);
      } catch {}
    }

    // Backfill missing project_checkouts rows for existing projects.
    if (projectCols?.has("id") && projectCols?.has("main_repo_path")) {
      const checkoutCols = readTableColumns(ddb, "project_checkouts");
      if (checkoutCols?.has("project_id") && checkoutCols?.has("host_id") && checkoutCols?.has("root_resource_uri")) {
        const missingProjects = ddb
          .prepare(
            `SELECT p.id, p.main_repo_path${projectCols.has("container_kind") ? ", p.container_kind" : ""}
             FROM projects p
             LEFT JOIN project_checkouts pc ON pc.project_id = p.id AND pc.host_id = 'local'
             WHERE pc.project_id IS NULL`
          )
          .all();
        for (const proj of missingProjects) {
          const pPath = stripWinVerbatimPrefix(String(proj.main_repo_path || "").trim());
          if (!pPath || !fs.existsSync(pPath)) continue;
          if (ensureProjectCheckoutRow(ddb, String(proj.id), pPath)) {
            repairedCount += 1;
            refreshHints.push({
              projectPath: pPath,
              containerKind: String(proj.container_kind || "folder"),
            });
          }
        }
      }
    }

    for (const r of ddb.prepare(`SELECT id${sessionCols.has("archived_at") ? ", archived_at" : ""} FROM sessions`).all()) {
      existingDesktop.set(String(r.id), r);
    }
    if (wsCols?.has("session_id")) {
      for (const r of ddb.prepare("SELECT session_id FROM workspaces WHERE session_id IS NOT NULL").all()) {
        existingWsBySession.add(String(r.session_id));
      }
    }
  } catch {
    return { syncedCount: 0, repairedCount, refreshHints };
  } finally {
    ddb?.close();
  }

  const cutoffMs = Date.now() - maxAgeMs;
  let syncedCount = 0;
  for (const row of rows) {
    const sid = String(row.id || "");
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sid)) continue;
    const updatedMs = Date.parse(String(row.updated_at || row.created_at || "")) || 0;
    if (updatedMs > 0 && updatedMs < cutoffMs) continue;
    const dRow = existingDesktop.get(sid);
    if (dRow?.archived_at) continue;
    const rawCwd = stripWinVerbatimPrefix(String(row.cwd || "").trim());
    const isGeneral = isGeneralChatWorkDir(rawCwd, copilotHome);
    if (dRow && (isGeneral || existingWsBySession.has(sid))) continue;

    let firstPrompt = String(row.first_user_msg || row.summary || "").trim();
    if (Number(row.turn_count || 0) === 0 && !firstPrompt) {
      const evPath = path.join(stateRoot, sid, "events.jsonl");
      try {
        if (!fs.existsSync(evPath) || fs.statSync(evPath).size < 256) continue;
        const head = fs.readFileSync(evPath, "utf8").slice(0, 16384);
        if (!head.includes('"user.message"')) continue;
        for (const line of head.split(/\r?\n/)) {
          if (!line.includes('"user.message"')) continue;
          const evt = JSON.parse(line);
          if (evt?.type === "user.message" && evt?.data?.content) {
            firstPrompt = String(evt.data.content).trim();
            break;
          }
        }
      } catch {
        continue;
      }
    }
    if (!firstPrompt) continue;
    if (/^Respond with exactly [A-Z0-9_]+\b/i.test(firstPrompt)) continue;
    if (!isGeneral && rawCwd && !fs.existsSync(rawCwd)) continue;

    const res = syncSessionToDesktopDb({
      copilotHome,
      copilotStateDir: stateRoot,
      sessionId: sid,
      workDir: rawCwd,
      title: row.summary || "",
      prompt: firstPrompt,
      createdAtIso: row.created_at || new Date().toISOString(),
      updatedAtIso: row.updated_at || new Date().toISOString(),
      publishToDesktop: true,
    });
    if (res.synced) {
      syncedCount += 1;
      refreshHints.push(res);
    }
  }
  return { syncedCount, repairedCount, refreshHints };
}

export function readCopilotAppWsEndpoint(copilotHome) {
  if (!copilotHome) return null;
  const runDir = path.join(copilotHome, "run");
  for (const [portName, tokenName] of [
    ["ws.port", "ws.token"],
    ["ws.release.port", "ws.release.token"],
  ]) {
    const portFile = path.join(runDir, portName);
    const tokenFile = path.join(runDir, tokenName);
    try {
      if (!fs.existsSync(portFile) || !fs.existsSync(tokenFile)) continue;
      const portTokens = fs.readFileSync(portFile, "utf8").trim().split(/\s+/);
      const tokenTokens = fs.readFileSync(tokenFile, "utf8").trim().split(/\s+/);
      const port = Number(portTokens[0]);
      const ownerPid = portTokens[1] ? Number(portTokens[1]) : 0;
      const token = tokenTokens[0] || "";
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) continue;
      if (ownerPid > 0 && !isProcessAlive(ownerPid)) continue;
      return { port, token, ownerPid };
    } catch {}
  }
  return null;
}

function encodeWsFrame(opcode, payloadBuf) {
  const maskKey = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2 + 4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4 + 4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(10 + 4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, masked]);
}

export function openLocalWsClient({
  host = "127.0.0.1",
  port,
  pathWithQuery = "/",
  onOpen,
  onMessage,
  onClose,
}) {
  let closed = false;
  let upgraded = false;
  let recvBuf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];
  let expectedAccept = '';

  const socket = net.createConnection({ host, port });
  socket.setNoDelay(true);

  const closeCleanly = (reason = "closed") => {
    if (closed) return;
    closed = true;
    try {
      if (upgraded && !socket.destroyed) {
        socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
      }
    } catch {}
    try {
      socket.destroy();
    } catch {}
    onClose?.({ reason });
  };

  const drainFrames = () => {
    while (!closed && recvBuf.length >= 2) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (recvBuf.length < 4) return;
        payloadLen = recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuf.length < 10) return;
        const bigLen = recvBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(32 * 1024 * 1024)) {
          closeCleanly("frame_too_large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (recvBuf.length < totalFrameLen) return;

      let payload = recvBuf.subarray(offset + maskBytes, totalFrameLen);
      if (masked) {
        const mKey = recvBuf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mKey[i & 3];
        }
        payload = unmasked;
      }
      recvBuf = recvBuf.subarray(totalFrameLen);

      if (opcode === 0x8) {
        closeCleanly("server_close");
        return;
      }
      if (opcode === 0x9) {
        try {
          if (!socket.destroyed) socket.write(encodeWsFrame(0x0a, payload));
        } catch {}
        continue;
      }
      if (opcode === 0x0a) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) onMessage?.(payload.toString("utf8"));
        } else {
          fragOpcode = opcode;
          fragChunks = [Buffer.from(payload)];
        }
      } else if (opcode === 0x0 && fragOpcode) {
        fragChunks.push(Buffer.from(payload));
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          if (op === 0x1) onMessage?.(full.toString("utf8"));
        }
      }
    }
  };

  socket.once("connect", () => {
    const wsKey = crypto.randomBytes(16).toString("base64");
    expectedAccept = crypto.createHash("sha1")
      .update(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    const reqLines = [
      `GET ${pathWithQuery} HTTP/1.1`,
      `Host: ${host}:${port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${wsKey}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ];
    socket.write(reqLines.join("\r\n"));
  });

  socket.on("data", (chunk) => {
    if (closed) return;
    recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
    if (!upgraded) {
      const headerEnd = recvBuf.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (recvBuf.length > 16384) closeCleanly("invalid_handshake");
        return;
      }
      const statusLine = recvBuf.subarray(0, headerEnd).toString("utf8").split("\r\n")[0] || "";
      if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
        closeCleanly("handshake_rejected");
        return;
      }
      const headers = recvBuf.subarray(0, headerEnd).toString('utf8').split(String.fromCharCode(13, 10)).slice(1);
      const accept = headers.find((line) => line.toLowerCase().startsWith('sec-websocket-accept:'))?.split(':', 2)[1]?.trim();
      if (!expectedAccept || accept !== expectedAccept) {
        closeCleanly('handshake_rejected');
        return;
      }
      upgraded = true;
      socket.unref?.();
      recvBuf = recvBuf.subarray(headerEnd + 4);
      onOpen?.();
    }
    drainFrames();
  });

  socket.once("error", () => closeCleanly("socket_error"));
  socket.once("close", () => closeCleanly("socket_close"));

  return {
    isOpen: () => upgraded && !closed && !socket.destroyed,
    sendJson: (obj) => {
      if (!upgraded || closed || socket.destroyed) return false;
      try {
        const buf = Buffer.from(JSON.stringify(obj), "utf8");
        socket.write(encodeWsFrame(0x1, buf));
        return true;
      } catch {
        return false;
      }
    },
    close: () => closeCleanly("client_close"),
  };
}

const RELEVANT_WS_CATALOG_EVENTS = new Set([
  "workspace_created",
  "workspace_changed",
  "workspaces_changed",
  "workspace_activity_updated",
  "workspace_archived",
  "workspace_deleted",
  "workspace_restored",
  "general_chat_sessions_changed",
  "general_chat_session_created",
  "chat_sessions_archived",
  "chat_sessions_restored",
  "session_deletion_succeeded",
  "cli_session_visibility_changed",
]);

const RELEVANT_WS_SESSION_EVENTS = new Set([
  "session_activity",
  "session_message_sent",
  "session_metadata_updated",
  "session_title_changed",
  "session_title_updated",
  "session_resumed",
  "session_interrupted",
  "session_runtime_bound",
  "session_runtime_retired",
]);

export function createCopilotDesktopSyncBridge({
  copilotHome,
  copilotStateDir = "",
  shouldPoll = () => true,
  onEvent,
} = {}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const stateDir = copilotStateDir || (copilotHome ? path.join(copilotHome, "session-state") : "");
  const liveActivityBySession = new Map();
  let wsClient = null;
  let wsEndpointKey = "";
  let wsConnected = false;
  let started = false;
  let diskTimer = null;
  let refreshTimer = null;
  let sweepTimer = null;
  let fsWatchers = [];
  let diskSweepScheduled = false;
  const sessionWorkspaceSigMap = new Map();
  let selfRefreshIgnoreUntilMs = 0;

  const fileSigMap = new Map();
  const sessionEventsSigMap = new Map();
  let knownSessionDirNames = new Set();

  const statSig = (filePath) => {
    try {
      const st = fs.statSync(filePath, { bigint: true });
      return `${st.size}:${st.mtimeNs}`;
    } catch {
      return "";
    }
  };

  const primeDiskBaseline = () => {
    if (copilotHome) {
      for (const rel of ["data.db", "data.db-wal", "session-store.db", "session-store.db-wal"]) {
        fileSigMap.set(rel, statSig(path.join(copilotHome, rel)));
      }
    }
    try {
      if (stateDir && fs.existsSync(stateDir)) {
        const entries = fs.readdirSync(stateDir, { withFileTypes: true });
        knownSessionDirNames = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
        for (const name of knownSessionDirNames) {
          const evSig = statSig(path.join(stateDir, name, "events.jsonl"));
          if (evSig) sessionEventsSigMap.set(name, evSig);
          const wsSig = statSig(path.join(stateDir, name, "workspace.yaml"));
          if (wsSig) sessionWorkspaceSigMap.set(name, wsSig);
        }
      }
    } catch {}
  };

  const sweepDiskChanges = () => {
    diskSweepScheduled = false;
    sweepTimer = null;
    if (!started) return;

    let dbChanged = false;
    if (copilotHome) {
      for (const rel of ["data.db", "data.db-wal", "session-store.db", "session-store.db-wal"]) {
        const next = statSig(path.join(copilotHome, rel));
        if (next !== (fileSigMap.get(rel) || "")) {
          fileSigMap.set(rel, next);
          dbChanged = true;
        }
      }
    }

    const touchedSessions = [];
    const touchedMetadata = [];
    let newDirDetected = false;
    try {
      if (stateDir && fs.existsSync(stateDir)) {
        const entries = fs.readdirSync(stateDir, { withFileTypes: true });
        const nextDirs = new Set();
        const now = Date.now();
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const sid = ent.name;
          nextDirs.add(sid);
          if (!knownSessionDirNames.has(sid)) {
            newDirDetected = true;
            touchedSessions.push(sid);
          }
          const evPath = path.join(stateDir, sid, "events.jsonl");
          const wsSig = statSig(path.join(stateDir, sid, "workspace.yaml"));
          const prevWsSig = sessionWorkspaceSigMap.get(sid) || "";
          if (wsSig !== prevWsSig) {
            if (wsSig) sessionWorkspaceSigMap.set(sid, wsSig);
            else sessionWorkspaceSigMap.delete(sid);
            if (wsSig || prevWsSig) touchedMetadata.push(sid);
          }
          let st = null;
          try {
            st = fs.statSync(evPath);
          } catch {}
          const nextEvSig = st ? statSig(evPath) : "";
          const prevEvSig = sessionEventsSigMap.get(sid) || "";
          if (nextEvSig !== prevEvSig) {
            if (nextEvSig) sessionEventsSigMap.set(sid, nextEvSig);
            else sessionEventsSigMap.delete(sid);
            if (st && now - st.mtimeMs < 10 * 60_000) {
              touchedSessions.push(sid);
            }
          }
        }
        knownSessionDirNames = nextDirs;
      }
    } catch {}

    for (const sid of new Set(touchedSessions)) {
      emit({
        type: "desktop.turn_activity",
        harness: "copilot",
        sessionId: sid,
        source: "disk_watch",
        createdAtMs: Date.now(),
      });
    }
    for (const sid of new Set(touchedMetadata)) {
      emit({ type: "desktop.metadata_changed", harness: "copilot", sessionId: sid, source: "disk_watch", createdAtMs: Date.now() });
    }
    if (dbChanged || newDirDetected) {
      emit({
        type: "desktop.catalog_changed",
        harness: "copilot",
        sessionId: touchedSessions[0] || "",
        source: "disk_watch",
        createdAtMs: Date.now(),
      });
    }
  };

  const scheduleDiskSweep = (delayMs = 120) => {
    if (!started || diskSweepScheduled) return;
    diskSweepScheduled = true;
    sweepTimer = setTimeout(sweepDiskChanges, delayMs);
    sweepTimer.unref?.();
  };

  const handleWsMessage = (rawText) => {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    if (msg.type === "session_activity" && (msg.session_id || msg.sessionId)) {
      const sid = String(msg.session_id || msg.sessionId).toLowerCase();
      const phase = String(msg.activity?.phase || "");
      const bw = msg.activity?.background_work || {};
      const hasBackgroundWork = Boolean(bw.agents || bw.attached_shells || bw.compacting);
      const isRunning =
        hasBackgroundWork ||
        (typeof msg.isRunning === "boolean"
          ? msg.isRunning
          : Boolean(phase && phase !== "settled" && phase !== "idle"));
      const prev = liveActivityBySession.get(sid);
      liveActivityBySession.set(sid, { running: isRunning, hasBackgroundWork, updatedAtMs: Date.now(), phase });
      if ((prev && prev.running !== isRunning) || (!prev && isRunning)) {
        emit({
          type: isRunning ? "desktop.turn_activity" : "desktop.turn_completed",
          harness: "copilot",
          sessionId: sid,
          source: "app_ws",
          createdAtMs: Date.now(),
        });
      }
      return;
    }

    if (RELEVANT_WS_SESSION_EVENTS.has(msg.type)) {
      const sid = String(msg.session_id || msg.sessionId || msg.session?.id || "").toLowerCase();
      if (msg.type === "session_interrupted" && sid) {
        liveActivityBySession.set(sid, { running: false, hasBackgroundWork: false, updatedAtMs: Date.now(), phase: "interrupted" });
      } else if (msg.type === "session_runtime_retired" && sid) {
        liveActivityBySession.set(sid, { running: false, hasBackgroundWork: false, updatedAtMs: Date.now(), phase: "retired" });
      }
      emit({
        type: msg.type === "session_interrupted" ? "desktop.turn_completed" : "desktop.metadata_changed",
        harness: "copilot",
        sessionId: sid,
        source: "app_ws",
        createdAtMs: Date.now(),
      });
      return;
    }

    if (RELEVANT_WS_CATALOG_EVENTS.has(msg.type)) {
      if (Date.now() < selfRefreshIgnoreUntilMs && msg.type === "workspace_activity_updated") {
        return;
      }
      const sid = String(
        msg.session_id ||
        msg.sessionId ||
        msg.workspace?.session?.sessionId ||
        msg.workspace?.sessionId ||
        msg.workspace?.session_id ||
        ""
      );
      emit({
        type: "desktop.catalog_changed",
        harness: "copilot",
        sessionId: sid,
        eventType: msg.type,
        source: "app_ws",
        createdAtMs: Date.now(),
      });
    }
  };

  const clearLiveActivities = () => {
    const active = [...liveActivityBySession].filter(([, info]) => info.running);
    liveActivityBySession.clear();
    for (const [sessionId] of active) {
      emit({ type: "desktop.metadata_changed", harness: "copilot", sessionId, source: "app_ws", createdAtMs: Date.now() });
    }
  };

  const emitConnectionChanged = (online) => {
    if (wsConnected === online) return;
    wsConnected = online;
    emit({ type: "desktop.connection_changed", harness: "copilot", online });
  };

  const ensureWsConnected = () => {
    if (!started || !copilotHome) return;
    const ep = readCopilotAppWsEndpoint(copilotHome);
    if (!ep) {
      if (wsClient) {
        const wasOnline = wsClient.isOpen();
        const old = wsClient;
        wsClient = null;
        wsEndpointKey = "";
        old.close();
        if (wasOnline) emitConnectionChanged(false);
      }
      clearLiveActivities();
      return;
    }
    const nextKey = `${ep.port}:${ep.token}`;
    if (wsClient && wsClient.isOpen() && wsEndpointKey === nextKey) return;
    if (wsClient) {
      const old = wsClient;
      wsClient = null;
      try { old.close(); } catch {}
      emitConnectionChanged(false);
    }
    wsEndpointKey = nextKey;
    const client = openLocalWsClient({
      host: "127.0.0.1",
      port: ep.port,
      pathWithQuery: `/?token=${encodeURIComponent(ep.token)}&observer=1`,
      onOpen: () => { if (wsClient === client) emitConnectionChanged(true); },
      onMessage: handleWsMessage,
      onClose: () => {
        if (wsClient === client) {
          wsClient = null;
          wsEndpointKey = "";
          clearLiveActivities();
          emitConnectionChanged(false);
        }
      },
    });
    wsClient = client;
  };

  let pendingRefreshHints = [];

  const readFallbackRefreshHintsFromDb = () => {
    const hints = [];
    if (!copilotHome) return hints;
    const desktopDbPath = path.join(copilotHome, "data.db");
    if (!fs.existsSync(desktopDbPath)) return hints;
    let db;
    try {
      db = openReadOnlyDb(desktopDbPath, { timeout: 400 });
      if (!db) return hints;
      const projectCols = readTableColumns(db, "projects");
      if (projectCols?.has("main_repo_path")) {
        const orderClause = projectCols.has("last_opened_at") ? "ORDER BY last_opened_at DESC" : "";
        const projects = db
          .prepare(
            `SELECT main_repo_path${projectCols.has("container_kind") ? ", container_kind" : ""} FROM projects ${orderClause} LIMIT 5`
          )
          .all();
        for (const p of projects) {
          const pPath = stripWinVerbatimPrefix(String(p.main_repo_path || "").trim());
          if (pPath && fs.existsSync(pPath)) {
            hints.push({
              projectPath: pPath,
              containerKind: String(p.container_kind || "folder"),
            });
            break;
          }
        }
      }
      const sessionCols = readTableColumns(db, "sessions");
      if (sessionCols?.has("id") && sessionCols?.has("session_type")) {
        const whereArchived = sessionCols.has("archived_at") ? "AND archived_at IS NULL" : "";
        const orderBy = sessionCols.has("updated_at") ? "ORDER BY updated_at DESC" : "";
        const gRow = db
          .prepare(`SELECT id FROM sessions WHERE session_type = 'general_chat' ${whereArchived} ${orderBy} LIMIT 1`)
          .get();
        if (gRow?.id) {
          hints.push({ sessionId: String(gRow.id), sessionType: "general_chat" });
        }
      }
    } catch {} finally {
      db?.close();
    }
    return hints;
  };

  const buildSidebarBroadcastPayloads = (hints) => {
    const effectiveHints = hints.length > 0 ? hints : readFallbackRefreshHintsFromDb();
    const payloads = [];
    const seenKeys = new Set();
    const pushUnique = (dedupeKey, payload) => {
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      payloads.push(payload);
    };

    for (const h of effectiveHints) {
      if (!h || typeof h !== "object") continue;
      const action = String(h.action || "");
      const sessionId = String(h.sessionId || "").trim();
      const workspaceId = String(h.workspaceId || "").trim();
      const sessionType = String(h.sessionType || "").trim();
      const projectPath = stripWinVerbatimPrefix(String(h.projectPath || "").trim());
      const containerKind = String(h.containerKind || "").trim();
      const title = String(h.title || "").trim();
      const userTitled = h.titleSource === "user";

      if (action === "archive") {
        if (workspaceId) {
          pushUnique(`arch_ws:${workspaceId}`, {
            type: "archive_workspace",
            workspace_id: workspaceId,
            request_id: `hub-arch-${crypto.randomUUID().slice(0, 8)}`,
          });
        } else if (sessionId) {
          pushUnique(`arch_sess:${sessionId}`, {
            type: "archive_session",
            session_id: sessionId,
          });
        }
        continue;
      }

      const isGeneral =
        sessionType === "general_chat" || (!projectPath && !workspaceId && Boolean(sessionId));

      if (isGeneral) {
        if (sessionId && title && userTitled) {
          pushUnique(`ren_sess:${sessionId}:${title}`, {
            type: "rename_session",
            session_id: sessionId,
            title,
          });
        }
        if (sessionId) {
          // Triggers `general_chat_sessions_changed` broadcast to all open Tauri WebViews.
          pushUnique(`rest_sess:${sessionId}`, {
            type: "restore_session",
            session_id: sessionId,
          });
        }
        continue;
      }

      if (projectPath) {
        const msgType =
          containerKind === "folder" ? "create_repository_from_folder" : "create_repository_from_path";
        // Broadcasts `repository_created` with `open_session: false`, adding new projects to sidebar
        // and triggering `sendListWorkspaces()` inside every open Tauri WebView with its own request_id
        // (unlike external `list_workspaces`, whose response open WebViews drop due to mismatched request_id).
        pushUnique(`repo:${msgType}:${projectPath}:${h.isNewProject ? 1 : 0}`, {
          type: msgType,
          path: projectPath,
          open_session: false,
          ...(h.isNewProject ? {} : { request_id: `hub-sync-${crypto.randomUUID().slice(0, 8)}` }),
        });
      }

      if (workspaceId && title && userTitled) {
        pushUnique(`ren_ws:${workspaceId}:${title}`, {
          type: "rename_workspace",
          workspace_id: workspaceId,
          name: title,
        });
      }
    }

    if (payloads.length === 0) {
      payloads.push({ type: "list_repositories" });
      payloads.push({ type: "list_workspaces" });
      payloads.push({ type: "list_general_chat_sessions" });
    }
    return payloads;
  };

  const requestDesktopSidebarRefresh = (options = {}) => {
    if (!copilotHome) return;
    const immediate = Boolean(options?.immediate);
    if (Array.isArray(options?.hints)) {
      for (const item of options.hints) {
        if (item && typeof item === "object") pendingRefreshHints.push(item);
      }
    } else if (
      options &&
      typeof options === "object" &&
      (options.sessionId || options.workspaceId || options.projectPath || options.action)
    ) {
      pendingRefreshHints.push(options);
    }

    if (refreshTimer) clearTimeout(refreshTimer);
    const runRefresh = () => {
      refreshTimer = null;
      const batchHints = pendingRefreshHints;
      pendingRefreshHints = [];
      const payloads = buildSidebarBroadcastPayloads(batchHints);
      if (started) ensureWsConnected();
      const sendRefresh = (client) => {
        selfRefreshIgnoreUntilMs = Date.now() + 1500;
        for (const p of payloads) {
          client.sendJson(p);
        }
      };
      if (wsClient?.isOpen()) {
        sendRefresh(wsClient);
        return;
      }
      const ep = readCopilotAppWsEndpoint(copilotHome);
      if (!ep) return;
      const oneShot = openLocalWsClient({
        host: "127.0.0.1",
        port: ep.port,
        pathWithQuery: `/?token=${encodeURIComponent(ep.token)}&observer=1`,
        onOpen: () => {
          sendRefresh(oneShot);
          setTimeout(() => oneShot.close(), 250).unref?.();
        },
      });
      setTimeout(() => oneShot.close(), 1500).unref?.();
    };
    if (immediate) {
      runRefresh();
      return;
    }
    refreshTimer = setTimeout(runRefresh, 120);
    refreshTimer.unref?.();
  };

  const sendAbortSessionViaWs = async (sessionId) => {
    let cleanSid;
    try {
      cleanSid = safeSessionId(sessionId);
    } catch {
      return false;
    }
    if (wsClient?.isOpen()) {
      return wsClient.sendJson({ type: "abort_session", session_id: cleanSid });
    }
    const ep = readCopilotAppWsEndpoint(copilotHome);
    if (!ep) return false;
    return await new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        resolve(ok);
      };
      const oneShot = openLocalWsClient({
        host: "127.0.0.1",
        port: ep.port,
        pathWithQuery: `/?token=${encodeURIComponent(ep.token)}&observer=1`,
        onOpen: () => {
          const sent = oneShot.sendJson({ type: "abort_session", session_id: cleanSid });
          setTimeout(() => {
            oneShot.close();
            finish(sent);
          }, 120).unref?.();
        },
        onClose: () => finish(false),
      });
      setTimeout(() => {
        oneShot.close();
        finish(false);
      }, 1500).unref?.();
    });
  };

  const start = () => {
    if (started) return;
    started = true;
    primeDiskBaseline();
    ensureWsConnected();

    const watchTargets = [];
    if (copilotHome) watchTargets.push([copilotHome, false]);
    if (stateDir) {
      watchTargets.push([stateDir, process.platform === "darwin" || process.platform === "win32"]);
    }
    for (const [dir, recursive] of watchTargets) {
      try {
        if (!fs.existsSync(dir)) continue;
        const w = fs.watch(dir, { persistent: false, recursive }, (_eventType, filename) => {
          const name = String(filename || "").replace(/\\/g, "/");
          if (
            !name ||
            name.startsWith("data.db") ||
            name.startsWith("session-store.db") ||
            name.endsWith("/events.jsonl") ||
            name.endsWith("/workspace.yaml") ||
            /^[0-9a-f]{8}-/i.test(name)
          ) {
            scheduleDiskSweep(90);
          }
        });
        w.on("error", () => {});
        w.unref?.();
        fsWatchers.push(w);
      } catch {}
    }

    diskTimer = setInterval(() => {
      ensureWsConnected();
      if (shouldPoll() !== false) {
        sweepDiskChanges();
      }
    }, 1500);
    diskTimer.unref?.();
  };

  const stop = () => {
    started = false;
    if (diskTimer) {
      clearInterval(diskTimer);
      diskTimer = null;
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (sweepTimer) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
    diskSweepScheduled = false;
    for (const w of fsWatchers) {
      try { w.close(); } catch {}
    }
    fsWatchers = [];
    if (wsClient) {
      const old = wsClient;
      wsClient = null;
      try { old.close(); } catch {}
    }
    clearLiveActivities();
    emitConnectionChanged(false);
  };

  return {
    start,
    stop,
    requestDesktopSidebarRefresh,
    sendAbortSessionViaWs,
    hasWsEndpoint: () => Boolean(wsClient?.isOpen() || readCopilotAppWsEndpoint(copilotHome)),
    isWsConnected: () => Boolean(wsClient?.isOpen()),
    isWsSessionRunning: (sessionId) => Boolean(liveActivityBySession.get(String(sessionId || "").toLowerCase())?.running),
    getWsSessionActivity: (sessionId) => liveActivityBySession.get(String(sessionId || "").toLowerCase()) || null,
  };
}
