import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizePathKey, samePath } from "../lib/platform.mjs";
import { normalizeHarnessName } from "./config.mjs";
import { scrubSecrets } from "./lock-io.mjs";
import { makeHttpError } from "./schema.mjs";

const EXCLUDED_NAMES = new Set([
  "__pycache__",
  ".DS_Store",
  ".kb-sandbox-mirror",
  ".git",
  "node_modules",
]);

const HARNESS_ROOT_ORDER = {
  codex: ["codex", "agents"],
  "claude-code": ["claude", "agents"],
  copilot: ["copilot", "agents"],
  gemini: ["gemini", "antigravity", "agents"],
  antigravity: ["antigravity", "gemini", "agents"],
  openclaw: ["openclaw", "agents"],
};

export function validateSkillFolderName(folder) {
  const clean = String(folder || "").trim();
  if (
    !clean ||
    clean.length > 160 ||
    clean.includes("/") ||
    clean.includes("\\") ||
    clean.includes("..") ||
    clean.startsWith(".") ||
    /[\x00-\x1f]/.test(clean)
  ) {
    throw makeHttpError("Invalid skill folder name", 400);
  }
  return clean;
}

function isPathStrictlyInside(parentDir, candidatePath) {
  const parentKey = normalizePathKey(path.resolve(parentDir));
  const targetKey = normalizePathKey(path.resolve(candidatePath));
  if (!parentKey || !targetKey || parentKey === targetKey) return false;
  const prefix = parentKey.endsWith("/") ? parentKey : parentKey + "/";
  return targetKey.startsWith(prefix);
}

const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function stripLeadingBomAndNormalizeEol(text) {
  const s = String(text ?? "");
  const noBom = s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  return noBom.replace(/\r\n/g, "\n");
}

function normalizeSkillFileBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.includes(0)) {
    return buf;
  }
  try {
    const decoded = FATAL_UTF8_DECODER.decode(buf);
    const normalized = stripLeadingBomAndNormalizeEol(decoded);
    return Buffer.from(normalized, "utf8");
  } catch {
    return buf;
  }
}

export function computeSkillMdSha256(skillMdPath) {
  const raw = fs.readFileSync(skillMdPath);
  const normalized = normalizeSkillFileBuffer(raw);
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

export function parseSkillFrontmatter(skillMdPath, extraSecretPatterns = []) {
  let text = "";
  try {
    text = stripLeadingBomAndNormalizeEol(fs.readFileSync(skillMdPath, "utf8"));
  } catch {
    return { declaredName: path.basename(path.dirname(skillMdPath)), description: "" };
  }
  const fallbackName = path.basename(path.dirname(skillMdPath));
  if (!text.startsWith("---")) {
    return { declaredName: fallbackName, description: "" };
  }
  const endIdx = text.indexOf("\n---", 3);
  const block = endIdx !== -1 ? text.slice(3, endIdx) : text.slice(0, 800);
  let declaredName = fallbackName;
  let description = "";
  const nameMatch = block.match(/^name:\s*["']?(.+?)["']?\s*$/m);
  if (nameMatch) declaredName = nameMatch[1].trim();
  const descMatch = block.match(/^description:\s*(.+)$/m);
  if (descMatch) description = descMatch[1].trim().replace(/^["']|["']$/g, "");
  return {
    declaredName: scrubSecrets(declaredName, extraSecretPatterns),
    description: scrubSecrets(description, extraSecretPatterns).slice(0, 240),
  };
}

function collectFilesSorted(rootRealDir) {
  const files = [];
  const visitedDirs = new Set();

  function walk(curDir, relPrefix) {
    let realCur;
    try {
      realCur = fs.realpathSync(curDir);
    } catch {
      return;
    }
    const realKey = normalizePathKey(realCur);
    if (visitedDirs.has(realKey)) return;
    visitedDirs.add(realKey);

    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (EXCLUDED_NAMES.has(ent.name) || ent.name.endsWith(".pyc")) continue;
      const fullPath = path.join(curDir, ent.name);
      const relPath = relPrefix ? relPrefix + "/" + ent.name : ent.name;
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(fullPath, relPath);
      } else if (st.isFile()) {
        files.push({ relPath, fullPath });
      }
    }
  }

  walk(rootRealDir, "");
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

export function computeTreeSha256(skillDir) {
  const realDir = fs.realpathSync(skillDir);
  const files = collectFilesSorted(realDir);
  const treeHash = crypto.createHash("sha256");
  for (const f of files) {
    treeHash.update(f.relPath + "|", "utf8");
    const content = normalizeSkillFileBuffer(fs.readFileSync(f.fullPath));
    const fileDigest = crypto.createHash("sha256").update(content).digest();
    treeHash.update(fileDigest);
  }
  return {
    treeSha256_12: treeHash.digest("hex").slice(0, 12),
    fileCount: files.length,
  };
}

function findSkillMd(skillDir) {
  const direct = path.join(skillDir, "SKILL.md");
  if (fs.existsSync(direct)) return direct;
  try {
    const resolved = path.join(fs.realpathSync(skillDir), "SKILL.md");
    if (fs.existsSync(resolved)) return resolved;
  } catch {
    return null;
  }
  return null;
}

export function scanSkills(skillRoots = [], { extraSecretPatterns = [] } = {}) {
  const roots = Array.isArray(skillRoots) ? skillRoots : [];
  const grouped = new Map();

  for (const rootObj of roots) {
    const rootId = rootObj.id;
    const rootPath = rootObj.path;
    if (!rootPath || !fs.existsSync(rootPath)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(rootPath, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const entryPath = path.join(rootPath, ent.name);
      let lstat;
      let stat;
      let realPath;
      try {
        lstat = fs.lstatSync(entryPath);
        stat = fs.statSync(entryPath);
        if (!stat.isDirectory()) continue;
        realPath = fs.realpathSync(entryPath);
      } catch {
        continue;
      }
      const skillMd = findSkillMd(entryPath);
      if (!skillMd) continue;

      let mdDigest = "";
      let treeDigest = "";
      let fileCount = 0;
      try {
        mdDigest = computeSkillMdSha256(skillMd);
        const treeInfo = computeTreeSha256(entryPath);
        treeDigest = treeInfo.treeSha256_12;
        fileCount = treeInfo.fileCount;
      } catch {
        continue;
      }

      const { declaredName, description } = parseSkillFrontmatter(skillMd, extraSecretPatterns);
      if (!grouped.has(ent.name)) grouped.set(ent.name, []);
      grouped.get(ent.name).push({
        root: rootId,
        rootLabel: rootObj.label || rootId,
        entry_path: entryPath,
        path: realPath,
        sha256_12: mdDigest,
        tree_sha256_12: treeDigest,
        file_count: fileCount,
        symlink: lstat.isSymbolicLink(),
        declared_name: declaredName,
        description,
      });
    }
  }

  const catalog = [];
  const skills = [];
  const folderNames = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b));

  for (const folder of folderNames) {
    const copies = grouped.get(folder);
    const mdHashes = new Set(copies.map((c) => c.sha256_12));
    const treeHashes = new Set(copies.map((c) => c.tree_sha256_12));
    const realPaths = new Set(
      copies
        .filter((c) => !fs.existsSync(path.join(c.path, ".kb-sandbox-mirror")))
        .map((c) => normalizePathKey(c.path))
    );

    let status = "same";
    let divergeReason = null;
    if (treeHashes.size > 1) {
      status = "diverged";
      divergeReason = mdHashes.size > 1 ? "skill_md_and_files" : "supporting_files_only";
    }

    const canonicalCopy =
      copies.find((c) => !c.symlink && !fs.existsSync(path.join(c.path, ".kb-sandbox-mirror"))) ||
      copies.find((c) => !c.symlink) ||
      copies[0];
    const canonicalPath = status === "same" ? canonicalCopy.path : null;
    const physicalDuplicate = status === "same" && realPaths.size > 1;

    const pathsByRoot = {};
    const presence = {};
    for (const r of roots) {
      presence[r.id] = { installed: false };
    }
    for (const c of copies) {
      pathsByRoot[c.root] = c.path;
      presence[c.root] = {
        installed: true,
        symlink: c.symlink,
        entryPath: c.entry_path,
        realPath: c.path,
        sha256_12: c.sha256_12,
        treeSha256_12: c.tree_sha256_12,
      };
    }

    const cleanCopies = copies.map((c) => ({
      root: c.root,
      rootId: c.root,
      rootLabel: c.rootLabel || c.root,
      entry_path: c.entry_path,
      path: c.path,
      sha256_12: c.sha256_12,
      sha256: c.sha256_12,
      tree_sha256_12: c.tree_sha256_12,
      hash: c.tree_sha256_12,
      file_count: c.file_count,
      symlink: c.symlink,
      isSymlink: Boolean(c.symlink),
    }));

    catalog.push({
      folder,
      declared_name: canonicalCopy.declared_name,
      description: canonicalCopy.description,
      status,
      diverge_reason: divergeReason,
      physical_duplicate: physicalDuplicate,
      canonical_path: canonicalPath,
      paths_by_root: pathsByRoot,
      copies: cleanCopies,
    });

    skills.push({
      folder,
      name: canonicalCopy.declared_name || folder,
      description: canonicalCopy.description || "",
      status,
      divergeReason,
      physicalDuplicate,
      canonicalPath: canonicalPath || "",
      copies: cleanCopies,
      presence,
    });
  }

  const byHarness = {};
  for (const r of roots) {
    byHarness[r.id] = skills.filter((s) => s.presence[r.id]?.installed).length;
  }

  return {
    catalog,
    skills,
    summary: {
      total: skills.length,
      same: skills.filter((s) => s.status === "same").length,
      diverged: skills.filter((s) => s.status === "diverged").length,
      unlinkedDuplicates: skills.filter((s) => s.physicalDuplicate).length,
      byHarness,
    },
    roots: roots.map((r) => ({
      id: r.id,
      label: r.label,
      path: r.path,
      linkable: Boolean(r.linkable),
      exists: fs.existsSync(r.path),
    })),
  };
}

export function computeUnifiedLineDiff(labelA, textA, labelB, textB, maxLines = 450) {
  const a = String(textA || "").replace(/\r\n/g, "\n").split("\n");
  const b = String(textB || "").replace(/\r\n/g, "\n").split("\n");
  if (a.join("\n") === b.join("\n")) return "";

  const aSlice = a.slice(0, maxLines);
  const bSlice = b.slice(0, maxLines);
  const m = aSlice.length;
  const n = bSlice.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = aSlice[i] === bSlice[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out = ["--- " + labelA, "+++ " + labelB];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aSlice[i] === bSlice[j]) {
      out.push("  " + aSlice[i]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push("- " + aSlice[i]);
      i += 1;
    } else {
      out.push("+ " + bSlice[j]);
      j += 1;
    }
  }
  while (i < m) out.push("- " + aSlice[i++]);
  while (j < n) out.push("+ " + bSlice[j++]);
  if (a.length > maxLines || b.length > maxLines) {
    out.push("... (diff truncated at " + maxLines + " lines)");
  }
  return out.join("\n");
}

export function getSkillDetail(folder, skillRoots = [], { extraSecretPatterns = [] } = {}) {
  const cleanFolder = validateSkillFolderName(folder);
  const matrix = scanSkills(skillRoots, { extraSecretPatterns });
  const skill = matrix.skills.find((s) => s.folder === cleanFolder);
  if (!skill) {
    throw makeHttpError("Skill not found: " + cleanFolder, 404);
  }

  const copies = [];
  for (const copy of skill.copies) {
    const mdPath = path.join(copy.path, "SKILL.md");
    let content = "";
    try {
      if (fs.existsSync(mdPath)) {
        const rawText = stripLeadingBomAndNormalizeEol(fs.readFileSync(mdPath, "utf8"));
        content = scrubSecrets(rawText, extraSecretPatterns);
      }
    } catch {
      content = "";
    }
    copies.push({
      root: copy.root,
      rootId: copy.root,
      rootLabel: copy.rootLabel || copy.root,
      entryPath: copy.entry_path || copy.path,
      path: copy.path,
      realPath: copy.path,
      symlink: Boolean(copy.symlink),
      isSymlink: Boolean(copy.symlink),
      sha256_12: copy.sha256_12 || "",
      sha256: copy.sha256_12 || "",
      treeSha256_12: copy.tree_sha256_12 || "",
      hash: copy.tree_sha256_12 || "",
      fileCount: Number(copy.file_count || 0),
      content,
    });
  }

  let diff = "";
  const distinct = [];
  const seenContent = new Set();
  for (const c of copies) {
    if (!seenContent.has(c.content)) {
      seenContent.add(c.content);
      distinct.push(c);
    }
  }
  if (distinct.length >= 2) {
    diff = computeUnifiedLineDiff(
      distinct[0].root + ":" + distinct[0].realPath,
      distinct[0].content,
      distinct[1].root + ":" + distinct[1].realPath,
      distinct[1].content
    );
  }

  return { skill, copies, diff };
}

export function linkSkill({
  folder,
  targetRoot,
  confirm = false,
  skillRoots = [],
  platform = process.platform,
  symlinkImpl = fs.symlinkSync,
} = {}) {
  if (confirm !== true) {
    return {
      ok: false,
      error: "Explicit opt-in confirmation (confirm: true) is required before creating a skill symlink.",
    };
  }

  let cleanFolder;
  try {
    cleanFolder = validateSkillFolderName(folder);
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const rootKey = String(targetRoot || "").trim();
  const roots = Array.isArray(skillRoots) ? skillRoots : [];
  const targetRootObj = roots.find((r) => r.id === rootKey);
  if (!targetRootObj) {
    return { ok: false, error: "Unknown targetRoot: " + rootKey };
  }
  if (!targetRootObj.linkable) {
    return { ok: false, error: "Target root is not linkable (sandboxed or read-only): " + rootKey };
  }

  const matrix = scanSkills(roots);
  const skill = matrix.skills.find((s) => s.folder === cleanFolder);
  if (!skill) {
    return { ok: false, error: "Skill not found: " + cleanFolder };
  }
  if (skill.status === "diverged") {
    return {
      ok: false,
      error: "Skill is diverged across roots; automatic symlink linking is blocked to prevent overwriting variants.",
    };
  }

  const sourcePath = skill.canonicalPath || skill.copies[0]?.path;
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return { ok: false, error: "Canonical skill source directory does not exist." };
  }
  const realSource = fs.realpathSync(sourcePath);

  // Verify source is contained inside one of the known roots
  const sourceContained = roots.some((r) => {
    if (!r.path || !fs.existsSync(r.path)) return false;
    try {
      const realRoot = fs.realpathSync(r.path);
      return isPathStrictlyInside(realRoot, realSource);
    } catch {
      return false;
    }
  });
  if (!sourceContained) {
    return { ok: false, error: "Skill source path is outside configured skill roots." };
  }

  const destDir = path.resolve(targetRootObj.path);
  const targetPath = path.resolve(destDir, cleanFolder);
  if (!isPathStrictlyInside(destDir, targetPath) || !samePath(path.dirname(targetPath), destDir)) {
    return { ok: false, error: "Path containment check failed for target skill link." };
  }

  fs.mkdirSync(destDir, { recursive: true });
  const realDestDir = fs.realpathSync(destDir);
  const realTargetParent = path.dirname(path.join(realDestDir, cleanFolder));
  if (!samePath(realTargetParent, realDestDir)) {
    return { ok: false, error: "Resolved target directory failed containment verification." };
  }

  try {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink()) {
      const existingReal = fs.realpathSync(targetPath);
      const matchesKnownCopy = (skill.copies || []).some((inst) =>
        samePath(inst.path || inst.realPath, existingReal)
      );
      if (samePath(existingReal, realSource) || matchesKnownCopy) {
        return { ok: true, targetPath, sourcePath: realSource, alreadyLinked: true };
      }
      return { ok: false, error: "Target symlink already points elsewhere: " + existingReal };
    }
    return { ok: false, error: "Target already exists as a physical directory or file; refusing to overwrite." };
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return { ok: false, error: err?.message || "Failed to inspect target path" };
    }
  }

  const linkType = platform === "win32" ? "junction" : "dir";
  try {
    symlinkImpl(realSource, targetPath, linkType);
    return { ok: true, targetPath, sourcePath: realSource, alreadyLinked: false };
  } catch (err) {
    if (
      platform === "win32" &&
      (err?.code === "EPERM" ||
        err?.code === "EACCES" ||
        err?.code === "EINVAL" ||
        err?.code === "ENOSYS" ||
        err?.code === "EXDEV")
    ) {
      fs.cpSync(realSource, targetPath, { recursive: true });
      return {
        ok: true,
        targetPath,
        sourcePath: realSource,
        alreadyLinked: false,
        fallback: "copied",
      };
    }
    throw err;
  }
}

export function resolveSkillForHarness(item, harnessId) {
  const hNorm = normalizeHarnessName(harnessId);
  const copies = Array.isArray(item?.copies) ? item.copies : [];
  if (copies.length === 0) {
    return { path: item?.canonical_path || item?.canonicalPath || null, root: null, isFallback: true };
  }
  const preferred = HARNESS_ROOT_ORDER[hNorm] || [hNorm, "agents"];
  for (let i = 0; i < preferred.length; i += 1) {
    const rootId = preferred[i];
    const match = copies.find((c) => c.root === rootId);
    if (match) {
      return { path: match.path, root: match.root, isFallback: i > 0 && rootId !== hNorm };
    }
  }
  return { path: copies[0].path, root: copies[0].root, isFallback: true };
}
