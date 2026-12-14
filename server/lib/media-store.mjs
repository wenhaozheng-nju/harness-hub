import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandUserPath, stripWinVerbatimPrefix } from "./platform.mjs";
import {
  assertPathUnderRoots,
  isBlockedSystemPath,
  isSensitiveFilename,
} from "./security.mjs";

export const IMAGE_MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
});

export const EXT_BY_IMAGE_MIME = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
});

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_CACHE_FILES = 240;
export const MAX_CACHE_BYTES = 128 * 1024 * 1024;
export const SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const BLOB_FILENAME_RE = /^([a-f0-9]{16,64})\.(png|jpg|jpeg|gif|webp|svg|bmp|avif|ico)$/i;
const IMAGE_TOOL_NAME_RE = /view_image|image|screenshot|render_pdf|capture|plot|chart|diagram|visual/i;

const writesSincePruneByDir = new Map();

export function getMediaCacheDir(dataDir = "") {
  if (dataDir && typeof dataDir === "string" && dataDir.trim()) {
    return path.resolve(dataDir.trim(), "media-cache");
  }
  if (process.env.HARNESS_HUB_MEDIA_CACHE_DIR && process.env.HARNESS_HUB_MEDIA_CACHE_DIR.trim()) {
    return path.resolve(process.env.HARNESS_HUB_MEDIA_CACHE_DIR.trim());
  }
  const baseDataDir =
    (process.env.HARNESS_HUB_DATA_DIR && process.env.HARNESS_HUB_DATA_DIR.trim()) ||
    path.join(os.homedir(), ".harness-hub");
  return path.resolve(baseDataDir, "media-cache");
}

function resolveCacheDirOption(opts = {}) {
  if (opts?.cacheDir && typeof opts.cacheDir === "string" && opts.cacheDir.trim()) {
    return path.resolve(opts.cacheDir.trim());
  }
  return getMediaCacheDir(opts?.dataDir || "");
}

export function isWindowsAbsPath(rawPath) {
  const s = String(rawPath || "").trim();
  return (
    /^[a-zA-Z]:[\\/]/.test(s) ||
    /^\\\\\?\\/.test(s) ||
    /^\\\\[^\\]+\\[^\\]+/.test(s)
  );
}

export function stripPathDecorators(rawPath) {
  let clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (clean.startsWith("<") && clean.endsWith(">")) {
    clean = clean.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(clean)) {
    let converted = "";
    try {
      const parsedUrl = new URL(clean);
      const isRemoteWinDriveOnPosix =
        process.platform !== "win32" && /^\/[a-zA-Z](?:%3A|:)[\\/]/i.test(parsedUrl.pathname);
      if (!isRemoteWinDriveOnPosix) {
        const candidate = fileURLToPath(parsedUrl);
        converted =
          process.platform !== "win32" && /^\/[a-zA-Z]:[\\/]/.test(candidate)
            ? candidate.slice(1)
            : candidate;
      }
    } catch {
      converted = "";
    }
    if (!converted) {
      let rest = clean.replace(/^file:\/\//i, "");
      const qInUrl = rest.indexOf("?");
      if (qInUrl >= 0) rest = rest.slice(0, qInUrl);
      const hInUrl = rest.indexOf("#");
      if (hInUrl >= 0) rest = rest.slice(0, hInUrl);
      if (/^localhost\//i.test(rest)) {
        rest = rest.slice("localhost".length);
      }
      try {
        rest = decodeURIComponent(rest);
      } catch {}
      if (/^\/[a-zA-Z]:[\\/]/.test(rest)) {
        converted = rest.slice(1);
      } else if (!rest.startsWith("/") && /^[^/\\]+\/[^/\\]+/.test(rest)) {
        converted = "\\\\" + rest.replace(/\//g, "\\");
      } else {
        converted = rest;
      }
    }
    clean = converted;
  }
  clean = stripWinVerbatimPrefix(clean);
  const qIdx = clean.indexOf("?");
  if (qIdx > 0 && !/^(?:https?:|data:)/i.test(clean)) {
    clean = clean.slice(0, qIdx);
  }
  const hashLine = clean.match(/^(.*?)(#L\d+(?:-L?\d+)?|#[^/\\]*)$/i);
  if (hashLine) {
    clean = hashLine[1];
  }
  const colonLine = clean.match(/^(.*\.[a-zA-Z0-9]{1,8})(:\d+(?::\d+)?)$/);
  if (colonLine) {
    clean = colonLine[1];
  }
  clean = clean.trim();
  if (process.platform === "win32" && clean && !/^(?:https?:|data:|\/api\/media\/)/i.test(clean)) {
    const expanded = expandUserPath(clean);
    if (expanded !== clean) {
      clean = expanded;
    } else if ((clean === "/tmp" || clean.startsWith("/tmp/")) && !fs.existsSync(path.win32.resolve(clean))) {
      const rel = clean.slice(4).replace(/^\/+/, "");
      const tmpCand = rel ? path.join(os.tmpdir(), rel) : os.tmpdir();
      if (fs.existsSync(tmpCand)) {
        clean = tmpCand;
      }
    } else {
      const msysDrive = clean.match(/^\/([a-zA-Z])\/(.+)$/);
      if (msysDrive && !fs.existsSync(path.win32.resolve(clean))) {
        const driveCand = path.win32.join(`${msysDrive[1].toUpperCase()}:\\`, msysDrive[2]);
        if (fs.existsSync(driveCand)) {
          clean = driveCand;
        }
      }
    }
  }
  return clean;
}

export function getImageExt(rawPath) {
  const clean = stripPathDecorators(rawPath);
  if (!clean) return "";
  const base = clean.split(/[?#]/)[0];
  const ext = path.extname(base).toLowerCase();
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_BY_EXT, ext) ? ext : "";
}

export function isImageFilePath(rawPath) {
  return Boolean(getImageExt(rawPath));
}

export function mimeFromImageExt(ext) {
  const norm = String(ext || "").toLowerCase();
  const key = norm.startsWith(".") ? norm : "." + norm;
  return IMAGE_MIME_BY_EXT[key] || "";
}

export function buildFileMediaUrl(rawPath, { cwd = "", harness = "" } = {}) {
  const clean = stripPathDecorators(rawPath);
  if (!clean) return "";
  const qs = new URLSearchParams();
  qs.set("path", clean);
  if (cwd && typeof cwd === "string" && !cwd.startsWith("__") && !isWindowsAbsPath(clean)) {
    qs.set("cwd", cwd);
  }
  if (harness) {
    qs.set("harness", String(harness));
  }
  return "/api/media/file?" + qs.toString();
}

export function pruneMediaCache(
  cacheDir,
  { maxFiles = MAX_CACHE_FILES, maxBytes = MAX_CACHE_BYTES } = {}
) {
  try {
    const names = fs.readdirSync(cacheDir);
    const entries = [];
    let total = 0;
    for (const name of names) {
      if (name.endsWith(".tmp")) continue;
      const full = path.join(cacheDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        total += st.size;
        entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
    if (entries.length <= maxFiles && total <= maxBytes) return;

    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const targetFiles = Math.max(1, Math.floor(maxFiles * 0.8));
    const targetBytes = Math.max(1, Math.floor(maxBytes * 0.8));
    let count = entries.length;

    for (const entry of entries) {
      if (count <= targetFiles && total <= targetBytes) break;
      try {
        fs.unlinkSync(entry.full);
        count -= 1;
        total -= entry.size;
      } catch {}
    }
  } catch {}
}

export function registerInlineImageBuffer(buf, mimeType, opts = {}) {
  const {
    alt = "",
    caption = "",
    sourcePath = "",
    maxFiles = MAX_CACHE_FILES,
    maxBytes = MAX_CACHE_BYTES,
  } = opts || {};

  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_MEDIA_BYTES) return null;
  const normMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  const ext = EXT_BY_IMAGE_MIME[normMime];
  if (!ext) return null;

  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 24);
  const filename = hash + "." + ext;
  const cacheDir = resolveCacheDirOption(opts);
  const fullPath = path.join(cacheDir, filename);

  let tmpPath = "";
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(fullPath)) {
      tmpPath =
        fullPath +
        "." +
        process.pid +
        "." +
        Date.now() +
        "." +
        crypto.randomBytes(4).toString("hex") +
        ".tmp";
      fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
      let renameErr = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          fs.renameSync(tmpPath, fullPath);
          tmpPath = "";
          renameErr = null;
          break;
        } catch (err) {
          if (fs.existsSync(fullPath)) {
            try {
              fs.unlinkSync(tmpPath);
            } catch {}
            tmpPath = "";
            renameErr = null;
            break;
          }
          const code = err?.code;
          renameErr = err;
          if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") {
            throw err;
          }
        }
      }
      if (renameErr) {
        if (fs.existsSync(fullPath)) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
          tmpPath = "";
        } else {
          fs.copyFileSync(tmpPath, fullPath);
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
          tmpPath = "";
        }
      }

      const writes = (writesSincePruneByDir.get(cacheDir) || 0) + 1;
      const pruneEvery = Math.min(8, Math.max(1, Math.floor(maxFiles / 4)));
      if (writes >= pruneEvery || buf.length >= 2 * 1024 * 1024) {
        writesSincePruneByDir.set(cacheDir, 0);
        pruneMediaCache(cacheDir, { maxFiles, maxBytes });
      } else {
        writesSincePruneByDir.set(cacheDir, writes);
      }
    } else {
      try {
        const now = new Date();
        fs.utimesSync(fullPath, now, now);
      } catch {}
    }
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
    if (!fs.existsSync(fullPath)) {
      return null;
    }
  }

  return {
    url: "/api/media/blob/" + filename,
    mimeType: normMime,
    bytes: buf.length,
    ...(alt ? { alt: String(alt) } : {}),
    ...(caption ? { caption: String(caption) } : {}),
    ...(sourcePath ? { sourcePath: String(sourcePath) } : {}),
  };
}

export function registerInlineImageBase64(base64Str, mimeType, meta = {}) {
  if (!base64Str || typeof base64Str !== "string") return null;
  const cleanB64 = base64Str.replace(/\s+/g, "");
  if (!cleanB64 || cleanB64.length > Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 16) return null;
  let buf;
  try {
    buf = Buffer.from(cleanB64, "base64");
  } catch {
    return null;
  }
  return registerInlineImageBuffer(buf, mimeType, meta);
}

export function registerInlineImageDataUrl(dataUrl, meta = {}) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const trimmed = dataUrl.trim();
  const b64Match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+)(?:;charset=[^;,]*)?;base64,([\s\S]+)$/i);
  if (b64Match) {
    return registerInlineImageBase64(b64Match[2], b64Match[1], meta);
  }
  const svgUtf8Match = trimmed.match(/^data:(image\/svg\+xml)(?:;charset=[^;,]*)?,([\s\S]+)$/i);
  if (svgUtf8Match) {
    try {
      const decoded = decodeURIComponent(svgUtf8Match[2]);
      return registerInlineImageBuffer(Buffer.from(decoded, "utf8"), "image/svg+xml", meta);
    } catch {
      return null;
    }
  }
  return null;
}

export function readBlob(filename, opts = {}) {
  const clean = String(filename || "").trim();
  const match = clean.match(BLOB_FILENAME_RE);
  if (!match) return null;

  const hash = match[1].toLowerCase();
  const ext = "." + match[2].toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) return null;

  const cacheDir = resolveCacheDirOption(opts);
  let confinedPath;
  try {
    confinedPath = assertPathUnderRoots(path.join(cacheDir, hash + ext), [cacheDir]);
  } catch {
    return null;
  }

  try {
    const real = fs.realpathSync(confinedPath);
    assertPathUnderRoots(real, [cacheDir]);
    const st = fs.statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MEDIA_BYTES) return null;
    const buffer = fs.readFileSync(real);
    if (buffer.length <= 0 || buffer.length > MAX_MEDIA_BYTES) return null;

    if (Date.now() - st.mtimeMs > 60_000) {
      try {
        const now = new Date();
        fs.utimesSync(real, now, now);
      } catch {}
    }

    return {
      buffer,
      mimeType,
      ext,
      size: buffer.length,
      etag: '"' + hash + '"',
      mtimeMs: st.mtimeMs,
      cacheControl: "private, max-age=86400, immutable",
    };
  } catch {
    return null;
  }
}

function normalizeRootsAndOpts(allowedRootsOrOpts, maybeOpts = {}) {
  if (Array.isArray(allowedRootsOrOpts)) {
    return {
      allowedRoots: allowedRootsOrOpts,
      cwd: maybeOpts?.cwd || "",
    };
  }
  if (allowedRootsOrOpts && typeof allowedRootsOrOpts === "object") {
    return {
      allowedRoots: Array.isArray(allowedRootsOrOpts.allowedRoots)
        ? allowedRootsOrOpts.allowedRoots
        : [],
      cwd: allowedRootsOrOpts.cwd || maybeOpts?.cwd || "",
    };
  }
  return { allowedRoots: [], cwd: maybeOpts?.cwd || "" };
}

export function resolveAllowedMediaFile(requestedPath, allowedRootsOrOpts, maybeOpts = {}) {
  const { allowedRoots, cwd } = normalizeRootsAndOpts(allowedRootsOrOpts, maybeOpts);

  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return { ok: false, status: 403, error: "No allowed root directories configured" };
  }

  const stripped = stripPathDecorators(requestedPath);
  if (!stripped || stripped.includes("\0")) {
    return { ok: false, status: 400, error: "Invalid image path" };
  }
  if (process.platform !== "win32" && isWindowsAbsPath(stripped)) {
    return { ok: false, status: 400, error: "Unsupported remote Windows filesystem path" };
  }

  const ext = getImageExt(stripped);
  if (!ext) {
    return {
      ok: false,
      status: 403,
      error: "Only supported image files are allowed (png, jpg, gif, webp, svg, bmp, avif, ico)",
    };
  }

  let validatedCwd = "";
  if (cwd && typeof cwd === "string" && cwd.trim() && !cwd.startsWith("__")) {
    try {
      const safeCwd = assertPathUnderRoots(cwd.trim(), allowedRoots);
      if (!isBlockedSystemPath(safeCwd)) {
        validatedCwd = safeCwd;
      }
    } catch {
      validatedCwd = "";
    }
  }

  const candidates = [];
  const expandOne = (raw) => {
    let target = raw;
    if (target.startsWith("~/") || target.startsWith("~\\")) {
      target = path.join(os.homedir(), target.slice(2));
    } else if (!path.isAbsolute(target)) {
      if (!validatedCwd) return "";
      target = path.resolve(validatedCwd, target);
    } else {
      target = path.resolve(target);
    }
    return target;
  };

  const primary = expandOne(stripped);
  if (primary) candidates.push(primary);
  if (stripped.includes("%")) {
    try {
      const decoded = decodeURIComponent(stripped);
      if (decoded !== stripped && !decoded.includes("\0")) {
        const alt = expandOne(decoded);
        if (alt && !candidates.includes(alt)) candidates.push(alt);
      }
    } catch {}
  }

  if (candidates.length === 0) {
    return { ok: false, status: 403, error: "Relative image path requires an allowed workspace directory" };
  }

  let sawForbidden = null;
  for (const cand of candidates) {
    let confined;
    try {
      confined = assertPathUnderRoots(cand, allowedRoots);
    } catch (err) {
      sawForbidden = {
        ok: false,
        status: err?.statusCode || 403,
        error: err?.message || "Image path is outside allowed root directories",
      };
      continue;
    }

    if (isBlockedSystemPath(confined) || isSensitiveFilename(confined)) {
      return { ok: false, status: 403, error: "Access to blocked or sensitive path is forbidden" };
    }

    let real;
    try {
      real = fs.realpathSync(confined);
    } catch {
      continue;
    }

    try {
      assertPathUnderRoots(real, allowedRoots);
    } catch (err) {
      return {
        ok: false,
        status: err?.statusCode || 403,
        error: err?.message || "Resolved image path is outside allowed root directories",
      };
    }

    if (isBlockedSystemPath(real) || isSensitiveFilename(real)) {
      return { ok: false, status: 403, error: "Resolved image target is forbidden" };
    }

    const realExt = getImageExt(real);
    if (!realExt) {
      return { ok: false, status: 403, error: "Symlink target is not a supported image file" };
    }

    let st;
    try {
      st = fs.statSync(real);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size <= 0) {
      return { ok: false, status: 404, error: "Image file is empty" };
    }
    if (st.size > MAX_MEDIA_BYTES) {
      return { ok: false, status: 413, error: "Image file exceeds 25 MB limit" };
    }

    return {
      ok: true,
      filePath: real,
      ext: realExt,
      mimeType: IMAGE_MIME_BY_EXT[realExt],
      size: st.size,
      mtimeMs: st.mtimeMs,
      etag: 'W/"' + st.size + "-" + Math.floor(st.mtimeMs) + '"',
      cacheControl: "private, max-age=300",
    };
  }

  if (sawForbidden) return sawForbidden;
  return { ok: false, status: 404, error: "Image file not found" };
}

export function readAllowedMediaFile(requestedPath, allowedRootsOrOpts, maybeOpts = {}) {
  const resolved = resolveAllowedMediaFile(requestedPath, allowedRootsOrOpts, maybeOpts);
  if (!resolved.ok) return resolved;

  try {
    const buffer = fs.readFileSync(resolved.filePath);
    if (buffer.length <= 0) {
      return { ok: false, status: 404, error: "Image file is empty" };
    }
    if (buffer.length > MAX_MEDIA_BYTES) {
      return { ok: false, status: 413, error: "Image file exceeds 25 MB limit" };
    }
    return {
      ...resolved,
      size: buffer.length,
      buffer,
    };
  } catch {
    return { ok: false, status: 404, error: "Unable to read image file" };
  }
}

function etagMatches(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === "*" || raw === etag) return true;
  return raw
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === etag);
}

export function sendMediaResponse(req, res, mediaInfo) {
  const info = mediaInfo || {};
  const buffer = Buffer.isBuffer(info.buffer) ? info.buffer : Buffer.alloc(0);
  const mimeType = String(info.mimeType || "application/octet-stream");
  const ext = String(info.ext || "").toLowerCase();
  const etag = String(info.etag || "");
  const cacheControl = String(info.cacheControl || "private, max-age=300");
  const isSvg = ext === ".svg" || mimeType.toLowerCase() === "image/svg+xml";

  if (etag && etagMatches(req?.headers?.["if-none-match"], etag)) {
    const notModifiedHeaders = {
      "Cache-Control": cacheControl,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    };
    if (isSvg) {
      notModifiedHeaders["Content-Security-Policy"] = SVG_SANDBOX_CSP;
    }
    res.writeHead(304, notModifiedHeaders);
    res.end();
    return;
  }

  const headers = {
    "Content-Type": mimeType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(buffer.length),
  };
  if (etag) headers.ETag = etag;
  if (isSvg) {
    headers["Content-Security-Policy"] = SVG_SANDBOX_CSP;
  }

  res.writeHead(200, headers);
  if (req?.method === "HEAD") {
    res.end();
  } else {
    res.end(buffer);
  }
}

export function normalizeImageReference(ref, opts = {}) {
  const { cwd = "", harness = "", alt = "", caption = "" } = opts || {};
  const s = String(ref || "").trim();
  if (!s) return null;

  if (/^data:image\//i.test(s)) {
    return registerInlineImageDataUrl(s, { ...opts, alt, caption });
  }
  if (/^\/api\/media\//i.test(s)) {
    return {
      url: s,
      ...(alt ? { alt: String(alt) } : {}),
      ...(caption ? { caption: String(caption) } : {}),
    };
  }
  if (/^https?:\/\//i.test(s)) {
    return {
      url: s,
      ...(alt ? { alt: String(alt) } : {}),
      ...(caption ? { caption: String(caption) } : {}),
    };
  }

  const clean = stripPathDecorators(s);
  if (isImageFilePath(clean)) {
    const inferredAlt = alt || path.basename(clean.replace(/\\/g, "/"));
    return {
      url: buildFileMediaUrl(clean, { cwd, harness }),
      sourcePath: clean,
      alt: inferredAlt,
      ...(caption ? { caption: String(caption) } : {}),
    };
  }
  return null;
}

export function dedupeImages(images) {
  if (!Array.isArray(images) || images.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const img of images) {
    if (!img || typeof img !== "object" || !img.url) continue;
    if (seen.has(img.url)) continue;
    seen.add(img.url);
    out.push(img);
  }
  return out;
}

export function extractImagesFromContentBlocks(blocks, opts = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const out = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    const type = String(b.type || "").toLowerCase();
    const alt = String(b.alt || b.title || b.name || b.filename || "").trim();
    const caption = String(b.caption || "").trim();
    const meta = { ...opts, alt, caption };

    if (type === "input_image" || type === "output_image" || type === "image_url") {
      const rawUrl =
        typeof b.image_url === "string"
          ? b.image_url
          : typeof b.image_url?.url === "string"
          ? b.image_url.url
          : typeof b.url === "string"
          ? b.url
          : typeof b.path === "string"
          ? b.path
          : "";
      const norm = normalizeImageReference(rawUrl, meta);
      if (norm) out.push(norm);
      continue;
    }

    if (type === "local_image") {
      const norm = normalizeImageReference(b.path || b.file_path || "", meta);
      if (norm) out.push(norm);
      continue;
    }

    if (type === "image") {
      if (b.source && typeof b.source === "object") {
        if (b.source.type === "base64" && b.source.data) {
          const norm = registerInlineImageBase64(
            b.source.data,
            b.source.media_type || b.source.mime_type || "image/png",
            meta
          );
          if (norm) out.push(norm);
          continue;
        }
        if (b.source.type === "url" && b.source.url) {
          const norm = normalizeImageReference(b.source.url, meta);
          if (norm) out.push(norm);
          continue;
        }
      }
      if (typeof b.data === "string" && b.data) {
        const mime = b.mimeType || b.mime_type || b.media_type || "image/png";
        const norm = b.data.startsWith("data:image/")
          ? registerInlineImageDataUrl(b.data, meta)
          : registerInlineImageBase64(b.data, mime, meta);
        if (norm) out.push(norm);
        continue;
      }
      const rawRef = b.url || b.image_url?.url || b.image_url || b.path || b.file_path || "";
      const norm = normalizeImageReference(rawRef, meta);
      if (norm) out.push(norm);
      continue;
    }

    if ((type === "file" || type === "attachment" || type === "resource_link") && (b.path || b.url || b.uri)) {
      const ref = b.path || b.url || b.uri;
      if (isImageFilePath(ref) || /^image\//i.test(String(b.mimeType || b.mime_type || ""))) {
        const norm = normalizeImageReference(ref, meta);
        if (norm) out.push(norm);
      }
    }
  }
  return dedupeImages(out);
}

export function extractImagesFromToolOutput(rawOutput, opts = {}) {
  const { toolName = "" } = opts || {};
  const out = [];
  const isImageTool = IMAGE_TOOL_NAME_RE.test(String(toolName || ""));

  const visit = (val, depth = 0) => {
    if (!val || depth > 4) return;
    if (Array.isArray(val)) {
      out.push(...extractImagesFromContentBlocks(val, opts));
      for (const item of val) {
        if (typeof item === "string") {
          visit(item, depth + 1);
        } else if (
          item &&
          typeof item === "object" &&
          (item.type === "input_text" || item.type === "text") &&
          typeof item.text === "string"
        ) {
          visit(item.text, depth + 1);
        }
      }
      return;
    }

    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return;
      if (/^data:image\//i.test(trimmed)) {
        const norm = registerInlineImageDataUrl(trimmed, opts);
        if (norm) out.push(norm);
        return;
      }
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          const parsed = JSON.parse(trimmed);
          visit(parsed, depth + 1);
          return;
        } catch {}
      }
      const dataUrlMatches = trimmed.match(
        /data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|svg\+xml);base64,[A-Za-z0-9+/=]{32,}/gi
      );
      if (dataUrlMatches) {
        for (const match of dataUrlMatches.slice(0, 6)) {
          const norm = registerInlineImageDataUrl(match, opts);
          if (norm) out.push(norm);
        }
      }
      return;
    }

    if (typeof val === "object") {
      if (typeof val.image_url === "string") {
        const norm = normalizeImageReference(val.image_url, {
          ...opts,
          alt: val.alt || val.name || "",
        });
        if (norm) out.push(norm);
      } else if (val.image_url && typeof val.image_url.url === "string") {
        const norm = normalizeImageReference(val.image_url.url, {
          ...opts,
          alt: val.alt || val.name || "",
        });
        if (norm) out.push(norm);
      }

      for (const key of ["image_path", "screenshot_path", "saved_image_path", "output_image_path"]) {
        if (typeof val[key] === "string" && isImageFilePath(val[key])) {
          const norm = normalizeImageReference(val[key], opts);
          if (norm) out.push(norm);
        }
      }

      if (isImageTool) {
        for (const key of ["path", "file_path", "saved_path", "output_path", "filePath"]) {
          if (typeof val[key] === "string" && isImageFilePath(val[key])) {
            const norm = normalizeImageReference(val[key], opts);
            if (norm) out.push(norm);
          }
        }
      }

      if (Array.isArray(val.content)) visit(val.content, depth + 1);
      if (Array.isArray(val.contents)) visit(val.contents, depth + 1);
      if (Array.isArray(val.images)) {
        for (const im of val.images) {
          if (typeof im === "string") {
            const norm = normalizeImageReference(im, opts);
            if (norm) out.push(norm);
          } else {
            visit(im, depth + 1);
          }
        }
      }
      if (val.structuredContent && typeof val.structuredContent === "object") {
        visit(val.structuredContent, depth + 1);
      }
    }
  };

  visit(rawOutput, 0);
  return dedupeImages(out);
}

export function extractMediaDirectivesFromText(rawText, opts = {}) {
  if (!rawText || typeof rawText !== "string" || !rawText.includes("MEDIA:")) {
    return { text: rawText || "", images: [] };
  }
  const images = [];
  const keptLines = [];
  for (const line of rawText.split(/\r?\n/)) {
    const match = line.match(/^\s*MEDIA:\s*(\S.+?)\s*$/);
    if (match) {
      const target = match[1].replace(/^["']|["']$/g, "").trim();
      const norm = normalizeImageReference(target, opts);
      if (norm) {
        images.push(norm);
        continue;
      }
    }
    keptLines.push(line);
  }
  return {
    text: keptLines.join("\n").trim(),
    images: dedupeImages(images),
  };
}

export function createMediaStore({
  dataDir = "",
  cacheDir = "",
  allowedRoots = [],
  maxFiles = MAX_CACHE_FILES,
  maxBytes = MAX_CACHE_BYTES,
} = {}) {
  const resolvedCacheDir = cacheDir ? path.resolve(cacheDir) : getMediaCacheDir(dataDir);
  const storeOpts = { cacheDir: resolvedCacheDir, maxFiles, maxBytes };

  return {
    cacheDir: resolvedCacheDir,
    allowedRoots,
    registerInlineImageBuffer(buf, mimeType, meta = {}) {
      return registerInlineImageBuffer(buf, mimeType, { ...storeOpts, ...meta });
    },
    registerInlineImageBase64(base64Str, mimeType, meta = {}) {
      return registerInlineImageBase64(base64Str, mimeType, { ...storeOpts, ...meta });
    },
    registerInlineImageDataUrl(dataUrl, meta = {}) {
      return registerInlineImageDataUrl(dataUrl, { ...storeOpts, ...meta });
    },
    readBlob(filename) {
      return readBlob(filename, storeOpts);
    },
    pruneCache() {
      return pruneMediaCache(resolvedCacheDir, { maxFiles, maxBytes });
    },
    resolveAllowedMediaFile(requestedPath, opts = {}) {
      const roots =
        Array.isArray(opts.allowedRoots) && opts.allowedRoots.length > 0
          ? opts.allowedRoots
          : allowedRoots;
      return resolveAllowedMediaFile(requestedPath, roots, opts);
    },
    readAllowedMediaFile(requestedPath, opts = {}) {
      const roots =
        Array.isArray(opts.allowedRoots) && opts.allowedRoots.length > 0
          ? opts.allowedRoots
          : allowedRoots;
      return readAllowedMediaFile(requestedPath, roots, opts);
    },
    normalizeImageReference(ref, opts = {}) {
      return normalizeImageReference(ref, { ...storeOpts, ...opts });
    },
    extractImagesFromContentBlocks(blocks, opts = {}) {
      return extractImagesFromContentBlocks(blocks, { ...storeOpts, ...opts });
    },
    extractImagesFromToolOutput(rawOutput, opts = {}) {
      return extractImagesFromToolOutput(rawOutput, { ...storeOpts, ...opts });
    },
    extractMediaDirectivesFromText(rawText, opts = {}) {
      return extractMediaDirectivesFromText(rawText, { ...storeOpts, ...opts });
    },
    sendMediaResponse(req, res, mediaInfo) {
      return sendMediaResponse(req, res, mediaInfo);
    },
  };
}

