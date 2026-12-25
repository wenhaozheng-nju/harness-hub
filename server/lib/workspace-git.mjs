import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  canonicalizeExistingPath,
  samePath,
  stripWinVerbatimPrefix,
} from "./platform.mjs";
import {
  assertPathUnderRoots,
  isBlockedSystemPath,
  isSensitiveFilename,
  sanitizeChildEnv,
} from "./security.mjs";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_FILES = 80;
const MAX_DIFF_BYTES = 300 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 32 * 1024;
const MAX_UNTRACKED_PREVIEW_FILES = 5;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

function safeRealpath(p) {
  return canonicalizeExistingPath(p);
}

function defaultAllowedRoots() {
  const candidates = [process.cwd(), os.homedir(), os.tmpdir()].filter(Boolean);
  return Array.from(new Set(candidates.map(safeRealpath)));
}

function isUnderRoot(target, root) {
  const normT = path.resolve(stripWinVerbatimPrefix(target));
  const normR = path.resolve(stripWinVerbatimPrefix(root));
  const cmpT = process.platform === "win32" ? normT.toLowerCase() : normT;
  const cmpR = process.platform === "win32" ? normR.toLowerCase() : normR;
  if (cmpT === cmpR) return true;
  const rel = path.relative(cmpR, cmpT);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function validateWorkspaceCwd(rawCwd, allowedRoots = defaultAllowedRoots()) {
  const raw = String(rawCwd || "").trim();
  if (!raw || raw.includes("\0") || raw.startsWith("__")) {
    return { ok: false, status: 400, error: "Invalid workspace directory path" };
  }
  let real;
  try {
    real = assertPathUnderRoots(raw, allowedRoots);
  } catch (err) {
    return { ok: false, status: err.statusCode || 403, error: err.message };
  }
  if (isBlockedSystemPath(real)) {
    return { ok: false, status: 403, error: "Access to sensitive system directory is blocked" };
  }
  try {
    if (!fs.statSync(real).isDirectory()) {
      return { ok: false, status: 400, error: "Workspace path is not a directory" };
    }
  } catch {
    return { ok: false, status: 400, error: "Workspace directory does not exist" };
  }
  return { ok: true, cwd: real };
}

function validateRelativeFile(rawFile, repoRoot) {
  const s = String(rawFile || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!s) return { ok: true, file: "" };
  if (s.includes("\0") || path.isAbsolute(s) || /^[a-zA-Z]:/.test(s)) {
    return { ok: false, status: 400, error: "Invalid relative file path" };
  }
  const segs = s.split("/");
  if (segs.some((seg) => seg === ".." || seg === ".")) {
    return { ok: false, status: 400, error: "Directory traversal is not allowed" };
  }
  if (isSensitiveFilename(s)) {
    return { ok: false, status: 403, error: "Sensitive file diff preview is blocked" };
  }
  const resolved = path.resolve(repoRoot, s);
  if (!isUnderRoot(resolved, repoRoot)) {
    return { ok: false, status: 403, error: "File path escapes repository root" };
  }
  const realResolved = safeRealpath(resolved);
  if (!isUnderRoot(realResolved, repoRoot)) {
    return { ok: false, status: 403, error: "File path escapes repository root" };
  }
  if (isSensitiveFilename(realResolved)) {
    return { ok: false, status: 403, error: "Sensitive file diff preview is blocked" };
  }
  return { ok: true, file: s };
}

async function runGit(args, cwd, { timeoutMs = GIT_TIMEOUT_MS, allowExitCodes = [0] } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["-c", "core.quotepath=false", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env: sanitizeChildEnv({
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          LC_ALL: "C",
        }),
      }
    );
    return { ok: true, code: 0, stdout: stdout || "", stderr: stderr || "" };
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -1;
    if (allowExitCodes.includes(code)) {
      return {
        ok: true,
        code,
        stdout: String(err?.stdout || ""),
        stderr: String(err?.stderr || ""),
      };
    }
    return {
      ok: false,
      code,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || err?.message || ""),
      timedOut: Boolean(err?.killed && err?.signal === "SIGTERM"),
    };
  }
}

function deriveStatusCode(x, y) {
  const pair = (x || ".") + (y || ".");
  if (pair.includes("U") || pair === "AA" || pair === "DD") return "U";
  if (x === "R" || y === "R") return "R";
  if (x === "C" || y === "C") return "C";
  if (x === "A" || y === "A") return "A";
  if (x === "D" || y === "D") return "D";
  if (x === "M" || y === "M" || x === "T" || y === "T") return "M";
  return x && x !== "." ? x : y && y !== "." ? y : "M";
}

function parseStatusV2Z(raw) {
  let branch = "";
  let upstream = "";
  let ahead = 0;
  let behind = 0;
  let hasHead = true;
  const files = [];

  const tokens = String(raw || "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;

    if (tok.startsWith("# branch.oid ")) {
      if (tok.slice("# branch.oid ".length).trim() === "(initial)") {
        hasHead = false;
      }
      continue;
    }
    if (tok.startsWith("# branch.head ")) {
      branch = tok.slice("# branch.head ".length).trim();
      continue;
    }
    if (tok.startsWith("# branch.upstream ")) {
      upstream = tok.slice("# branch.upstream ".length).trim();
      continue;
    }
    if (tok.startsWith("# branch.ab ")) {
      const m = tok.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]) || 0;
        behind = Number(m[2]) || 0;
      }
      continue;
    }
    if (tok.startsWith("# ")) continue;

    if (tok.startsWith("? ")) {
      const relPath = tok.slice(2);
      if (!relPath || isSensitiveFilename(relPath)) continue;
      files.push({
        path: relPath,
        status: "?",
        staged: false,
        unstaged: true,
        untracked: true,
        additions: 0,
        deletions: 0,
      });
      continue;
    }

    if (tok.startsWith("1 ") || tok.startsWith("2 ") || tok.startsWith("u ")) {
      const kind = tok[0];
      const xy = tok.slice(2, 4);
      const x = xy[0] || ".";
      const y = xy[1] || ".";
      const fieldCount = kind === "1" ? 8 : kind === "2" ? 9 : 10;
      let pos = 0;
      for (let f = 0; f < fieldCount; f++) {
        pos = tok.indexOf(" ", pos);
        if (pos < 0) break;
        pos++;
      }
      if (pos <= 0) continue;
      const relPath = tok.slice(pos);
      let origPath = "";
      if (kind === "2") {
        origPath = tokens[i + 1] || "";
        i++;
      }
      if (!relPath || isSensitiveFilename(relPath)) continue;
      files.push({
        path: relPath,
        ...(origPath ? { origPath } : {}),
        status: deriveStatusCode(x, y),
        staged: x !== ".",
        unstaged: y !== ".",
        untracked: false,
        additions: 0,
        deletions: 0,
      });
    }
  }

  return { branch, upstream, ahead, behind, hasHead, files };
}

function parseNumstatZ(raw, statsMap) {
  const tokens = String(raw || "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const firstTab = tok.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = tok.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addStr = tok.slice(0, firstTab);
    const delStr = tok.slice(firstTab + 1, secondTab);
    let filePath = tok.slice(secondTab + 1);
    if (!filePath) {
      const newPath = tokens[i + 2] || tokens[i + 1] || "";
      i += 2;
      filePath = newPath;
    }
    if (!filePath) continue;
    const add = addStr === "-" ? 0 : Number(addStr) || 0;
    const del = delStr === "-" ? 0 : Number(delStr) || 0;
    const prev = statsMap.get(filePath) || { additions: 0, deletions: 0 };
    prev.additions += add;
    prev.deletions += del;
    statsMap.set(filePath, prev);
  }
}

function parseWorktrees(raw, currentRepoRootReal) {
  const blocks = String(raw || "").trim().split(/(?:\r?\n){2,}/).filter(Boolean);
  const out = [];
  for (const block of blocks) {
    let wtPath = "";
    let head = "";
    let branch = "";
    let detached = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim().slice(0, 12);
      } else if (line.startsWith("branch ")) {
        branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      } else if (line === "detached") {
        detached = true;
      }
    }
    if (!wtPath) continue;
    const wtReal = safeRealpath(wtPath);
    out.push({
      path: wtReal,
      branch: branch || (detached ? "(detached)" : ""),
      head,
      isCurrent: samePath(wtReal, currentRepoRootReal),
    });
  }
  return out;
}

function unquoteGitPath(rawPath) {
  const s = String(rawPath || "");
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function stripDiffPrefix(p, prefix) {
  return prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

function parseDiffGitHeaderPaths(headerLine) {
  const rest = headerLine.slice("diff --git ".length).replace(/\r?\n$/, "");
  const quotedMatch = /^("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (quotedMatch) {
    return [
      stripDiffPrefix(unquoteGitPath(quotedMatch[1]), "a/"),
      stripDiffPrefix(unquoteGitPath(quotedMatch[2]), "b/"),
    ];
  }
  if (rest.startsWith("a/")) {
    let idx = rest.indexOf(" b/", 2);
    while (idx >= 0) {
      const left = rest.slice(2, idx);
      const right = rest.slice(idx + 3);
      if (left && left === right) return [left];
      idx = rest.indexOf(" b/", idx + 1);
    }
  }
  return [];
}

function parseBinaryDiffPaths(line) {
  const m = /^Binary files (.+) and (.+) differ\r?\n?$/.exec(line);
  if (!m) return [];
  const out = [];
  for (const [raw, prefix] of [[m[1], "a/"], [m[2], "b/"]]) {
    if (raw === "/dev/null" || raw === NULL_DEVICE) continue;
    const unq = unquoteGitPath(raw);
    if (unq.startsWith(prefix)) out.push(unq.slice(prefix.length));
  }
  return out;
}

function shouldSkipDiffSection(sectionLines) {
  const candidatePaths = parseDiffGitHeaderPaths(sectionLines[0] || "");
  for (let i = 1; i < sectionLines.length; i += 1) {
    const line = sectionLines[i];
    if (line.startsWith("@@ ") || line.startsWith("GIT binary patch")) break;
    if (line.startsWith("Binary files ")) {
      candidatePaths.push(...parseBinaryDiffPaths(line));
      break;
    }
    const clean = line.replace(/\r?\n$/, "");
    if (clean.startsWith("rename from ")) {
      candidatePaths.push(unquoteGitPath(clean.slice("rename from ".length)));
    } else if (clean.startsWith("rename to ")) {
      candidatePaths.push(unquoteGitPath(clean.slice("rename to ".length)));
    } else if (clean.startsWith("copy from ")) {
      candidatePaths.push(unquoteGitPath(clean.slice("copy from ".length)));
    } else if (clean.startsWith("copy to ")) {
      candidatePaths.push(unquoteGitPath(clean.slice("copy to ".length)));
    } else if (clean.startsWith("--- ")) {
      const raw = clean.slice(4);
      if (raw !== "/dev/null" && raw !== NULL_DEVICE) {
        candidatePaths.push(stripDiffPrefix(unquoteGitPath(raw), "a/"));
      }
    } else if (clean.startsWith("+++ ")) {
      const raw = clean.slice(4);
      if (raw !== "/dev/null" && raw !== NULL_DEVICE) {
        candidatePaths.push(stripDiffPrefix(unquoteGitPath(raw), "b/"));
      }
    }
  }
  // Fail closed when a diff header cannot be parsed into at least one path.
  if (candidatePaths.length === 0) return true;
  return candidatePaths.some((p) => !p || isSensitiveFilename(p));
}

export function stripSensitiveDiffSections(rawDiff) {
  if (!rawDiff || typeof rawDiff !== "string") return "";
  const lines = rawDiff.split(/(?<=\n)/);
  const out = [];
  let section = null;
  const flush = () => {
    if (!section) return;
    if (!shouldSkipDiffSection(section)) {
      out.push(...section);
    }
    section = null;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      section = [line];
    } else if (section) {
      section.push(line);
    } else {
      out.push(line);
    }
  }
  flush();
  return out.join("");
}

function truncateUtf8Diff(text, maxBytes = MAX_DIFF_BYTES) {
  const raw = String(text || "");
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    return { text: raw, truncated: false };
  }
  const buf = Buffer.from(raw, "utf8").subarray(0, maxBytes);
  let sliced = buf.toString("utf8").replace(/\uFFFD+$/, "");
  const lastNl = sliced.lastIndexOf("\n");
  if (lastNl > sliced.length * 0.7) {
    sliced = sliced.slice(0, lastNl + 1);
  }
  return { text: sliced, truncated: true };
}

async function diffUntrackedFile(repoRoot, relPath) {
  if (isSensitiveFilename(relPath)) return "";
  const absPath = path.resolve(repoRoot, relPath);
  if (!isUnderRoot(absPath, repoRoot)) return "";
  const realAbs = safeRealpath(absPath);
  if (!isUnderRoot(realAbs, repoRoot) || isSensitiveFilename(realAbs)) return "";
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_DIFF_BYTES) return "";
  } catch {
    return "";
  }
  const res = await runGit(["diff", "--no-index", "--no-color", "--", NULL_DEVICE, relPath], repoRoot, {
    allowExitCodes: [0, 1],
  });
  return res.ok ? res.stdout : "";
}

export async function getWorkspaceDiff({ cwd = "", file = "", allowedRoots = defaultAllowedRoots() } = {}) {
  const fetchedAtMs = Date.now();
  const check = validateWorkspaceCwd(cwd, allowedRoots);
  if (!check.ok) return check;
  const realCwd = check.cwd;

  const topRes = await runGit(["rev-parse", "--show-toplevel"], realCwd);
  if (!topRes.ok || !topRes.stdout.trim()) {
    return {
      ok: true,
      isGitRepo: false,
      cwd: realCwd,
      repoRoot: "",
      branch: "",
      upstream: "",
      ahead: 0,
      behind: 0,
      clean: true,
      worktrees: [],
      files: [],
      diff: "",
      truncated: false,
      totalFiles: 0,
      selectedFile: "",
      fetchedAtMs,
    };
  }

  const repoRoot = topRes.stdout.trim();
  const repoRootReal = safeRealpath(repoRoot);

  const fileCheck = validateRelativeFile(file, repoRootReal);
  if (!fileCheck.ok) return fileCheck;
  const selectedFile = fileCheck.file;

  const [statusRes, wtRes, unstagedNumRes, stagedNumRes] = await Promise.all([
    runGit(["status", "--porcelain=v2", "--branch", "-z", "-uall"], repoRootReal),
    runGit(["worktree", "list", "--porcelain"], repoRootReal),
    runGit(["diff", "--numstat", "-z"], repoRootReal),
    runGit(["diff", "--cached", "--numstat", "-z"], repoRootReal),
  ]);

  const parsedStatus = parseStatusV2Z(statusRes.ok ? statusRes.stdout : "");
  const statsMap = new Map();
  if (unstagedNumRes.ok) parseNumstatZ(unstagedNumRes.stdout, statsMap);
  if (stagedNumRes.ok) parseNumstatZ(stagedNumRes.stdout, statsMap);

  for (const f of parsedStatus.files) {
    const st = statsMap.get(f.path);
    if (st) {
      f.additions = st.additions;
      f.deletions = st.deletions;
    }
  }

  const worktrees = wtRes.ok ? parseWorktrees(wtRes.stdout, repoRootReal) : [];
  const totalFiles = parsedStatus.files.length;
  const files = parsedStatus.files.slice(0, MAX_FILES);
  let truncated = totalFiles > MAX_FILES;

  let rawDiff = "";
  if (selectedFile) {
    const matched = parsedStatus.files.find((f) => f.path === selectedFile);
    if (matched?.untracked) {
      rawDiff = await diffUntrackedFile(repoRootReal, selectedFile);
    } else if (parsedStatus.hasHead) {
      const dRes = await runGit(["diff", "--no-color", "HEAD", "--", selectedFile], repoRootReal);
      rawDiff = dRes.ok ? dRes.stdout : "";
    } else {
      const [dStaged, dUnstaged] = await Promise.all([
        runGit(["diff", "--no-color", "--cached", "--", selectedFile], repoRootReal),
        runGit(["diff", "--no-color", "--", selectedFile], repoRootReal),
      ]);
      rawDiff = [dStaged.ok ? dStaged.stdout : "", dUnstaged.ok ? dUnstaged.stdout : ""]
        .filter(Boolean)
        .join("\n");
    }
  } else if (totalFiles > 0) {
    const safeTrackedPaths = [];
    const seenTracked = new Set();
    for (const f of files) {
      if (f.untracked) continue;
      if (isSensitiveFilename(f.path)) continue;
      if (f.origPath && isSensitiveFilename(f.origPath)) continue;
      const check = validateRelativeFile(f.path, repoRootReal);
      if (!check.ok || !check.file) continue;
      if (!seenTracked.has(check.file)) {
        seenTracked.add(check.file);
        safeTrackedPaths.push(check.file);
      }
      if (f.origPath && !seenTracked.has(f.origPath)) {
        const origCheck = validateRelativeFile(f.origPath, repoRootReal);
        if (origCheck.ok && origCheck.file) {
          seenTracked.add(origCheck.file);
          safeTrackedPaths.push(origCheck.file);
        }
      }
    }
    if (safeTrackedPaths.length > 0) {
      if (parsedStatus.hasHead) {
        const dRes = await runGit(["diff", "--no-color", "HEAD", "--", ...safeTrackedPaths], repoRootReal);
        rawDiff = dRes.ok ? dRes.stdout : "";
      } else {
        const [dStaged, dUnstaged] = await Promise.all([
          runGit(["diff", "--no-color", "--cached", "--", ...safeTrackedPaths], repoRootReal),
          runGit(["diff", "--no-color", "--", ...safeTrackedPaths], repoRootReal),
        ]);
        rawDiff = [dStaged.ok ? dStaged.stdout : "", dUnstaged.ok ? dUnstaged.stdout : ""]
          .filter(Boolean)
          .join("\n");
      }
      rawDiff = stripSensitiveDiffSections(rawDiff);
    }
    if (!rawDiff.trim()) {
      const untrackedFiles = files.filter((f) => f.untracked).slice(0, MAX_UNTRACKED_PREVIEW_FILES);
      const parts = [];
      let accBytes = 0;
      for (const uf of untrackedFiles) {
        const absPath = path.resolve(repoRootReal, uf.path);
        try {
          const st = fs.statSync(absPath);
          if (!st.isFile() || st.size > MAX_UNTRACKED_PREVIEW_BYTES) continue;
        } catch {
          continue;
        }
        const chunk = await diffUntrackedFile(repoRootReal, uf.path);
        if (chunk) {
          parts.push(chunk);
          accBytes += Buffer.byteLength(chunk, "utf8");
          if (accBytes >= MAX_DIFF_BYTES) break;
        }
      }
      rawDiff = parts.join("\n");
    }
  }

  const capped = truncateUtf8Diff(rawDiff, MAX_DIFF_BYTES);
  if (capped.truncated) truncated = true;

  return {
    ok: true,
    isGitRepo: true,
    cwd: realCwd,
    repoRoot: repoRootReal,
    branch: parsedStatus.branch || "(detached)",
    upstream: parsedStatus.upstream,
    ahead: parsedStatus.ahead,
    behind: parsedStatus.behind,
    clean: totalFiles === 0,
    worktrees,
    files,
    diff: capped.text,
    truncated,
    totalFiles,
    selectedFile,
    fetchedAtMs: Date.now(),
  };
}
