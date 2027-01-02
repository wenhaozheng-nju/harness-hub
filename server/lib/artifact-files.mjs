import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { IMAGE_MIME_BY_EXT } from "./media-store.mjs";
import { isBlockedSystemPath, isSensitiveFilename } from "./security.mjs";

const INLINE_TYPES = {
  ...IMAGE_MIME_BY_EXT,
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
};
const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".xml",
  ".log", ".rtf", ".vtt", ".srt", ".toml", ".py", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".css",
  ".sh", ".sql", ".swift", ".go", ".rs", ".java", ".c", ".cpp", ".h",
]);
const DOWNLOAD_EXTENSIONS = new Set([
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp",
  ".zip", ".gz", ".tar", ".7z", ".epub", ".mkv", ".avi", ".heic", ".parquet",
]);

export function artifactRoots(defaults) {
  const extra = (process.env.HARNESS_HUB_ARTIFACT_ROOTS || "").split(path.delimiter);
  return [...new Set([...defaults, ...extra].filter((root) => root && path.isAbsolute(root)))];
}

function mediaType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return "text/plain; charset=utf-8";
  if (DOWNLOAD_EXTENSIONS.has(ext)) return "application/octet-stream";
  return Object.hasOwn(INLINE_TYPES, ext) ? INLINE_TYPES[ext] : "";
}

function localArtifactPath(reference) {
  if (/^file:/i.test(reference)) {
    const url = new URL(reference);
    if ((url.hostname && url.hostname !== "localhost") || url.search || url.hash) return "";
    return fileURLToPath(url);
  }
  if (/^sandbox:\/mnt\/data\//i.test(reference)) return reference.slice("sandbox:".length);
  return reference;
}

function relativeUnder(root, target) {
  const relative = path.relative(root, target);
  return relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
    ? relative : "";
}

function isReadableArtifactPath(root, target) {
  const relative = relativeUnder(root, target);
  if (!relative || isSensitiveFilename(target) || isBlockedSystemPath(target)) return false;
  return !relative.split(path.sep).some((part) =>
    part.startsWith(".") || /^(?:auth|credentials?|secrets?|tokens?|service[-_ ]?account)(?:[-_ .]|$)/i.test(part)
  );
}

function error(status, message) {
  return { status, error: message };
}

async function realDirectory(root) {
  try {
    const real = await fs.promises.realpath(root);
    return (await fs.promises.stat(real)).isDirectory() ? real : "";
  } catch {
    return "";
  }
}

async function openArtifact(reference, cwd, roots, excludedRoots) {
  let raw;
  try {
    raw = localArtifactPath(reference);
  } catch {
    return error(400, "无效的产物路径");
  }
  if (!raw || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw) || /^[/\\]{2}/.test(raw) ||
      /(^|[/\\])\.\.([/\\]|$)/.test(raw) ||
      (/^[a-z][a-z\d+.-]*:/i.test(raw) && !(process.platform === "win32" && /^[a-z]:[/\\]/i.test(raw)))) {
    return error(400, "无效的产物路径");
  }
  const normalizedRoots = (await Promise.all(roots.map(async (root) => [root, await realDirectory(root)])))
    .filter(([, real]) => real);
  const excludes = (await Promise.all(excludedRoots.map(realDirectory))).filter(Boolean);
  const permitted = (target) => !excludes.some((root) => target === root || relativeUnder(root, target));

  // Markdown links may encode spaces and Unicode. Try the literal filename first.
  let decoded = raw;
  if (!/^file:/i.test(reference)) {
    try { decoded = decodeURIComponent(raw); } catch {}
  }
  let failure = error(404, "未找到产物");
  for (const candidate of new Set([raw, decoded])) {
    if (/[\x00-\x1f\x7f]/.test(candidate) || /^[/\\]{2}/.test(candidate) ||
        /(^|[/\\])\.\.([/\\]|$)/.test(candidate) ||
        (process.platform === "win32" ? candidate.replace(/^[a-z]:/i, "").includes(":") : candidate.includes(":"))) {
      return error(400, "无效的产物路径");
    }
    const expanded = candidate.startsWith("~/") ? path.join(os.homedir(), candidate.slice(2)) : candidate;
    if (!path.isAbsolute(expanded) && !path.isAbsolute(cwd)) {
      return error(400, "相对路径需要有效的工作目录");
    }
    const target = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
    const targetRoots = normalizedRoots.filter(([root, real]) =>
      isReadableArtifactPath(root, target) || isReadableArtifactPath(real, target));
    if (!targetRoots.length || !permitted(target)) {
      failure = error(403, "产物路径不在允许访问的目录范围内");
      continue;
    }
    let handle;
    try {
      const real = await fs.promises.realpath(target);
      if (!targetRoots.some(([, root]) => isReadableArtifactPath(root, real)) || !permitted(real)) {
        return error(403, "产物链接指向受限位置");
      }
      const type = mediaType(real);
      if (!type || type !== mediaType(target)) return error(415, "不支持此产物格式");

      const before = await fs.promises.stat(real);
      if (!before.isFile()) return error(404, "产物不是普通文件");
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      handle = await fs.promises.open(real, flags);
      const opened = await handle.stat();
      const resolvedAgain = await fs.promises.realpath(real);
      const after = await fs.promises.stat(resolvedAgain);
      if (resolvedAgain !== real || !opened.isFile() ||
          opened.dev !== before.dev || opened.ino !== before.ino ||
          opened.dev !== after.dev || opened.ino !== after.ino) {
        return error(403, "产物路径已变化");
      }
      const artifact = { handle, size: opened.size, type, filename: path.basename(target) };
      handle = null;
      return artifact;
    } catch (err) {
      if (err?.code === "EACCES" || err?.code === "EPERM") return error(403, "没有权限读取产物");
      if (err?.code === "ELOOP") return error(403, "产物路径已变化");
    } finally {
      if (handle) await handle.close();
    }
  }
  return failure;
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || "").trim());
  // Ignore unknown range units and requests for multiple ranges.
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : { unsatisfiable: true };
}

export async function serveArtifactFile(req, res, url, { roots, excludedRoots = [] }) {
  const artifact = await openArtifact(
    url.searchParams.get("path") || "", url.searchParams.get("cwd") || "", roots, excludedRoots
  );
  if (!artifact.handle) return artifact;

  const { handle, size, type, filename } = artifact;
  try {
    if (res.destroyed || res.writableEnded || res.closed) return;
    const range = req.method === "GET" && !req.headers["if-range"] ? byteRange(req.headers.range, size) : null;
    const download = url.searchParams.get("download") === "1" || type === "application/octet-stream";
    const encodedName = encodeURIComponent(filename.toWellFormed()).replace(/['()*]/g, (c) =>
      "%" + c.charCodeAt(0).toString(16).toUpperCase());
    const headers = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "Content-Type": download ? "application/octet-stream" : type,
      "Content-Disposition": (download ? "attachment" : "inline") + "; filename*=UTF-8''" + encodedName,
    };
    if (type.startsWith("text/html") || type === "image/svg+xml") {
      headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
    }
    if (range?.unsatisfiable) {
      res.writeHead(416, { ...headers, "Content-Range": "bytes */" + size, "Content-Length": "0" });
      res.end();
      return;
    }
    const length = range ? range.end - range.start + 1 : size;
    headers["Content-Length"] = String(length);
    if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === "HEAD" || !length) {
      res.end();
      return;
    }
    if (res.destroyed || res.writableEnded || res.closed) return;
    await pipeline(handle.createReadStream({
      start: range?.start ?? 0, end: range?.end ?? size - 1, autoClose: false,
    }), res);
  } catch (err) {
    if (err?.code === "ERR_STREAM_PREMATURE_CLOSE") return;
    if (err?.code === "ERR_STREAM_UNABLE_TO_PIPE" && (res.destroyed || res.writableEnded || res.closed)) return;
    throw err;
  } finally {
    await handle.close();
  }
}
