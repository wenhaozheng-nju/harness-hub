import { artifactFilename, artifactPreviewButton, artifactReference } from "./artifact-preview.js";
import katex from "./vendor/katex/katex.js";

const MATH_CACHE_MAX = 600;
const mathRenderCache = new Map();
const MERMAID_SCRIPT_URL = "/vendor/mermaid/mermaid.min.js";
const MERMAID_CACHE_MAX = 120;
const mermaidSvgCache = new Map();
let mermaidLoadPromise = null;
let mermaidInitTheme = "";
let mermaidRenderSeq = 0;
let mermaidRenderQueue = Promise.resolve();

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;
// Only allow raster base64 data URLs inline; SVG files are served via sandboxed /api/media/* routes.
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
const MATH_ENV_RE =
  /\\begin\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|cases|dcases|rcases|split|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|array|eqnarray\*?|flalign\*?|alignat\*?|subequations)\}[\s\S]*?\\end\{\1\}/g;

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const escHtml = escapeHtml;

export function shortenHomePath(rawPath) {
  const value = String(rawPath ?? "").trim();
  if (!value) return "";
  return value
    .replace(/^\/(?:Users|home)\/[^/]+(?=(\/|$))/, "~")
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~");
}

// Strict URL sanitizer: allows only http(s), mailto, fragment #, and safe root/relative paths.
// Explicitly blocks javascript:, vbscript:, file:, data:text/html, data:image/svg+xml, etc.
export function sanitizeUrl(rawUrl, { allowImageData = false } = {}) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  const compact = raw.replace(/[\u0000-\u0020]+/g, "");
  const lower = compact.toLowerCase();

  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("file:") || compact.startsWith("//")) {
    return "";
  }
  if (lower.startsWith("data:")) {
    if (allowImageData && SAFE_DATA_IMAGE_RE.test(compact)) {
      return raw;
    }
    return "";
  }
  if (
    lower.startsWith("https://") ||
    lower.startsWith("http://") ||
    lower.startsWith("mailto:") ||
    raw.startsWith("#") ||
    (raw.startsWith("/") && !raw.startsWith("//"))
  ) {
    return raw;
  }
  if (/^[a-z0-9][a-z0-9+.-]*:/i.test(compact)) {
    return "";
  }
  return raw;
}

export function stripRawProtocolNoise(raw) {
  let s = String(raw ?? "").replace(/\r\n/g, "\n");
  if (!s) return "";
  // Protect fenced code blocks and inline code spans so literal protocol tags in code/docs are preserved.
  const codeSlots = [];
  const stashCode = (m) => {
    const idx = codeSlots.length;
    codeSlots.push(m);
    return "\u0000RAWCODE_" + idx + "\u0000";
  };
  s = s.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g, stashCode);
  s = s.replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "");
  s = s.replace(/<skills_instructions>[\s\S]*?<\/skills_instructions>/gi, "");
  s = s.replace(/<available_skills>[\s\S]*?<\/available_skills>/gi, "");
  s = s.replace(/<skill-context>[\s\S]*?<\/skill-context>/gi, "");
  s = s.replace(/<skill(?:\s[^>]*)?>[\s\S]*?<\/skill>/gi, "");
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "");
  s = s.replace(/<subagent_model_preferences>[\s\S]*?<\/subagent_model_preferences>/gi, "");
  s = s.replace(/<app-context>[\s\S]*?<\/app-context>/gi, "");
  s = s.replace(/<codex_apps_client_time_context>[\s\S]*?<\/codex_apps_client_time_context>/gi, "");
  s = s.replace(/<system[-_]reminder>[\s\S]*?<\/system[-_]reminder>/gi, "");
  s = s.replace(/<system_notification>[\s\S]*?<\/system_notification>/gi, "");
  s = s.replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, "");
  // Strip truncated/dangling system blocks outside code blocks at end of text
  s = s.replace(/<(?:system[-_]reminder|system_notification|available_skills|skills_instructions|environment_context|subagent_model_preferences)(?:\s[^>]*)?>[\s\S]*$/gi, "");
  s = s.replace(/<\/?prompt-data>/gi, "");
  s = s.replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi, "$1");
  s = s.replace(/<shellId:\s*\d+[^>]*>/gi, "");
  s = s.replace(/\[([^\[\]]*)\]\(\s*sidecar:\/\/[^)\s]+(?:\s+"[^"]*")?\s*\)/gi, (_, lbl) => {
    const cleanLbl = String(lbl || "").trim();
    return cleanLbl ? "`" + cleanLbl + "`" : "";
  });
  s = s.replace(/::code-comment\{[^\n]*\}/g, "");
  s = s.replace(/:::writing\{[^\n]*\}\n([\s\S]*?)\n:::/g, "$1");
  s = s.replace(/^\s*\[agent\.codex_apps_[^\n]*\n?/gm, "");
  for (let pass = 0; pass < 4 && s.includes("\u0000RAWCODE_"); pass += 1) {
    s = s.replace(/\u0000RAWCODE_(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] ?? "");
  }
  return s.trim();
}

export function isLocalFsPath(target) {
  const t = String(target || "").trim();
  if (!t || t.startsWith("//")) return false;
  if (/^file:\/\//i.test(t)) return true;
  if (WINDOWS_ABS_RE.test(t)) return true;
  if (t.startsWith("~/") || t.startsWith("~\\")) return true;
  if (t.startsWith("/")) {
    if (/^\/(?:api|openclaw-native)(?:\/|$)/.test(t)) return false;
    return true;
  }
  return false;
}

export function normalizeLocalTarget(rawTarget) {
  let clean = String(rawTarget || "").trim();
  if (clean.startsWith("<") && clean.endsWith(">")) {
    clean = clean.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(clean)) {
    let stripped = clean.replace(/^file:\/\//i, "");
    if (/^\/[a-zA-Z]:[\\/]/.test(stripped)) stripped = stripped.slice(1);
    try {
      clean = decodeURIComponent(stripped);
    } catch {
      clean = stripped;
    }
  }
  let lineBadge = "";
  const hashLine = clean.match(/^(.*?)(#L\d+(?:-L?\d+)?)$/i);
  if (hashLine) {
    clean = hashLine[1];
    lineBadge = hashLine[2];
  } else {
    const colonLine = clean.match(/^(.*\.[a-zA-Z0-9]{1,8})(:\d+(?::\d+)?)$/);
    if (colonLine) {
      clean = colonLine[1];
      lineBadge = colonLine[2];
    }
  }
  return { copyPath: clean, displayTarget: String(rawTarget || "").trim(), lineBadge };
}

export function isImageFileTarget(rawTarget) {
  const t = String(rawTarget || "").trim();
  if (!t) return false;
  const compact = t.replace(/[\u0000-\u0020]+/g, "");
  if (SAFE_DATA_IMAGE_RE.test(compact) || /^\/api\/media\//i.test(t)) return true;
  const { copyPath } = normalizeLocalTarget(t);
  const noQuery = copyPath.split(/[?#]/)[0];
  return IMAGE_EXT_RE.test(noQuery);
}

export function resolveImageUrl(rawTarget, ctx = {}) {
  if (ctx.cachePreview) return null;
  let t = String(rawTarget || "").trim();
  if (!t) return null;
  if (t.startsWith("<") && t.endsWith(">")) {
    t = t.slice(1, -1).trim();
  }
  if (!t) return null;

  const compact = t.replace(/[\u0000-\u0020]+/g, "");
  if (SAFE_DATA_IMAGE_RE.test(compact)) {
    return { src: t, isLocal: false, sourcePath: "", isDataUrl: true };
  }
  if (/^\/api\/media\//i.test(t)) {
    return { src: t, isLocal: false, sourcePath: "" };
  }
  if (/^https?:\/\//i.test(t)) {
    const safe = sanitizeUrl(t);
    if (!safe) return null;
    return { src: safe, isLocal: false, sourcePath: "" };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact) && !/^file:\/\//i.test(compact) && !WINDOWS_ABS_RE.test(t)) {
    return null;
  }

  const { copyPath } = normalizeLocalTarget(t);
  const cleanNoQuery = copyPath.split(/[?#]/)[0];
  if (!IMAGE_EXT_RE.test(cleanNoQuery)) return null;

  const isLocalLike =
    isLocalFsPath(t) ||
    /^\.\.?[\\/]/.test(cleanNoQuery) ||
    Boolean(ctx.cwd && !String(ctx.cwd).startsWith("__"));

  if (!isLocalLike) return null;

  const qs = new URLSearchParams();
  qs.set("path", cleanNoQuery);
  if (ctx.cwd && typeof ctx.cwd === "string" && !ctx.cwd.startsWith("__")) {
    qs.set("cwd", ctx.cwd);
  }
  if (ctx.harness) {
    qs.set("harness", String(ctx.harness));
  }
  return {
    src: "/api/media/file?" + qs.toString(),
    isLocal: true,
    sourcePath: cleanNoQuery,
  };
}

export function renderKatex(tex, displayMode = false) {
  const cleanTex = String(tex ?? "").trim();
  if (!cleanTex) return "";
  const key = (displayMode ? "D:" : "I:") + cleanTex;
  const hit = mathRenderCache.get(key);
  if (hit !== undefined) return hit;

  let html = "";
  try {
    html = katex.renderToString(cleanTex, {
      displayMode: Boolean(displayMode),
      throwOnError: false,
      strict: "ignore",
      trust: false,
      maxExpand: 1000,
      errorColor: "#f87171",
    });
  } catch {
    html = '<code class="md-math-fallback">' + escHtml(cleanTex) + "</code>";
  }

  if (mathRenderCache.size >= MATH_CACHE_MAX) {
    mathRenderCache.clear();
  }
  mathRenderCache.set(key, html);
  return html;
}

function buildDisplayMathHtml(tex) {
  const cleanTex = String(tex ?? "").trim();
  if (!cleanTex) return "";
  const rendered = renderKatex(cleanTex, true);
  const encoded = encodeURIComponent(cleanTex);
  return (
    '<div class="md-math-block">' +
    '<div class="md-math-scroll">' +
    rendered +
    "</div>" +
    '<button type="button" class="math-copy-btn" data-copy="' +
    encoded +
    '" title="复制 LaTeX 源码">LaTeX</button>' +
    "</div>"
  );
}

function isLikelyInlineMath(inner, afterChar) {
  if (!inner || !inner.trim()) return false;
  if (inner.includes("\u0001T") || inner.includes("\u0000")) return false;
  if (/[A-Za-z0-9_]/.test(afterChar || "")) return false;
  // Guard currency ranges like "$100 to $200" or "$5.2M and $8.1M"
  if (/^\d[\d.,]*(?:\s*(?:[kKmMbBtT%]|USD|HKD|CNY|RMB))?\s+[a-zA-Z\u4e00-\u9fff]/.test(inner)) {
    return false;
  }
  // Guard prose spanning two currency values e.g. "$50/mo, $100"
  if (/^\d[\d.,]*\s*\/(?:mo|yr|year|month|day|hr|hour|user|seat)\b/i.test(inner)) {
    return false;
  }
  return true;
}

function replaceInlineMathTokens(str, stash) {
  if (!str || (!str.includes("$") && !str.includes("\\("))) return str;

  // 1. Explicit \(...\) inline math
  let s = str.replace(/(?<!\\)\\\(([^\n]+?)(?<!\\)\\\)/g, (full, inner) => {
    if (!inner || !inner.trim() || inner.includes("\u0001T")) return full;
    return stash('<span class="md-math-inline">' + renderKatex(inner, false) + "</span>");
  });

  if (!s.includes("$")) return s;

  // 2. Careful single-dollar $...$ scanner (currency & shell-var safe)
  let out = "";
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < n && s[i + 1] === "$") {
      out += "\\$";
      i += 2;
      continue;
    }
    if (ch !== "$") {
      out += ch;
      i += 1;
      continue;
    }
    // Skip $$ (handled at block level or literal)
    if (s[i + 1] === "$") {
      out += "$$";
      i += 2;
      continue;
    }
    // Opening $ cannot be followed by whitespace or newline
    const nextCh = s[i + 1] || "";
    if (!nextCh || /\s/.test(nextCh)) {
      out += "$";
      i += 1;
      continue;
    }

    // Scan forward on the same line for matching closing $
    let j = i + 1;
    let foundClose = -1;
    while (j < n && s[j] !== "\n") {
      if (s[j] === "\\" && j + 1 < n) {
        j += 2;
        continue;
      }
      if (s[j] === "$") {
        const prevCh = s[j - 1];
        const afterCh = s[j + 1] || "";
        if (!/\s/.test(prevCh) && afterCh !== "$") {
          const candidate = s.slice(i + 1, j);
          if (isLikelyInlineMath(candidate, afterCh)) {
            foundClose = j;
            break;
          }
        }
        // If this $ was preceded by space (e.g. "$100 and $200"), stop this opening $ attempt
        if (/\s/.test(prevCh)) break;
      }
      j += 1;
    }

    if (foundClose > i + 1) {
      const inner = s.slice(i + 1, foundClose);
      out += stash('<span class="md-math-inline">' + renderKatex(inner, false) + "</span>");
      i = foundClose + 1;
    } else {
      out += "$";
      i += 1;
    }
  }
  return out;
}

function buildImageFigureHtml({ alt = "", title = "", resolved, inline = false }) {
  const displayAlt = String(alt || "").trim();
  const displayCaption = String(title || displayAlt || "").trim();
  const fallbackName =
    displayCaption ||
    (resolved.sourcePath ? resolved.sourcePath.split(/[\\/]/).pop() : "") ||
    (resolved.isDataUrl ? "内联图像" : resolved.src);
  const srcAttr = escHtml(resolved.src);
  const altAttr = escHtml(displayAlt || fallbackName || "图像");
  const sourceAttr = resolved.sourcePath ? ' data-lightbox-source="' + escHtml(resolved.sourcePath) + '"' : "";
  const copyBtnHtml = resolved.sourcePath
    ? '<button type="button" class="md-img-fallback-btn" data-copy-path="' + escHtml(resolved.sourcePath) + '">复制路径</button>'
    : !resolved.isDataUrl
    ? '<a class="md-img-fallback-btn" href="' + srcAttr + '" target="_blank" rel="noopener noreferrer">打开原链接 ↗</a>'
    : "";

  if (inline) {
    return (
      '<span class="md-inline-figure" data-lightbox-src="' +
      srcAttr +
      '" data-lightbox-alt="' +
      altAttr +
      '"' +
      sourceAttr +
      ">" +
      '<img class="md-inline-img" src="' +
      srcAttr +
      '" alt="' +
      altAttr +
      '" loading="lazy" decoding="async" />' +
      '<span class="md-inline-img-err hidden">🖼️ ' +
      escHtml(fallbackName) +
      "（加载失败）</span>" +
      "</span>"
    );
  }

  return (
    '<figure class="md-figure" data-lightbox-src="' +
    srcAttr +
    '" data-lightbox-alt="' +
    altAttr +
    '"' +
    sourceAttr +
    ">" +
    '<div class="md-figure-frame">' +
    '<img class="md-img" src="' +
    srcAttr +
    '" alt="' +
    altAttr +
    '" loading="lazy" decoding="async" />' +
    '<div class="md-img-fallback hidden">' +
    '<span class="md-img-fallback-icon">🖼️</span>' +
    '<span class="md-img-fallback-name">' +
    escHtml(fallbackName) +
    "</span>" +
    '<span class="md-img-fallback-note">图像无法加载或文件已移动</span>' +
    '<div class="md-img-fallback-actions">' +
    '<button type="button" class="md-img-fallback-btn" data-img-retry="1">重试</button>' +
    copyBtnHtml +
    "</div>" +
    "</div>" +
    "</div>" +
    (displayCaption
      ? '<figcaption class="md-figcaption">' + escHtml(displayCaption) + "</figcaption>"
      : "") +
    "</figure>"
  );
}

export function renderMessageImagesHtml(images, { compact = false, cwd = "", harness = "" } = {}) {
  if (!Array.isArray(images) || images.length === 0) return "";
  const cards = [];
  for (const img of images) {
    if (!img || typeof img !== "object") continue;
    const rawUrl = img.url || img.src || img.path || "";
    const resolved = resolveImageUrl(rawUrl, { cwd, harness });
    if (!resolved) continue;
    const sourcePath = img.sourcePath || resolved.sourcePath || "";
    const alt = String(img.alt || img.caption || (sourcePath ? sourcePath.split(/[\\/]/).pop() : "") || "图像").trim();
    const caption = String(img.caption || img.alt || "").trim();
    const srcAttr = escHtml(resolved.src);
    const altAttr = escHtml(alt);
    const sourceAttr = sourcePath ? ' data-lightbox-source="' + escHtml(sourcePath) + '"' : "";
    cards.push(
      '<figure class="msg-media-card' +
        (compact ? " is-compact" : "") +
        '" data-lightbox-src="' +
        srcAttr +
        '" data-lightbox-alt="' +
        altAttr +
        '"' +
        sourceAttr +
        ">" +
        '<div class="md-figure-frame">' +
        '<img class="msg-media-img" src="' +
        srcAttr +
        '" alt="' +
        altAttr +
        '" loading="lazy" decoding="async" />' +
        '<div class="md-img-fallback hidden">' +
        '<span class="md-img-fallback-icon">🖼️</span>' +
        '<span class="md-img-fallback-name">' +
        escHtml(alt) +
        "</span>" +
        '<div class="md-img-fallback-actions">' +
        '<button type="button" class="md-img-fallback-btn" data-img-retry="1">重试</button>' +
        (sourcePath
          ? '<button type="button" class="md-img-fallback-btn" data-copy-path="' + escHtml(sourcePath) + '">复制路径</button>'
          : "") +
        "</div>" +
        "</div>" +
        "</div>" +
        (caption && !compact ? '<figcaption class="msg-media-cap">' + escHtml(caption) + "</figcaption>" : "") +
        "</figure>"
    );
  }
  if (!cards.length) return "";
  const singleCls = cards.length === 1 && !compact ? " is-single" : "";
  const compactCls = compact ? " is-compact" : "";
  return '<div class="msg-media-grid' + singleCls + compactCls + '">' + cards.join("") + "</div>";
}

function isStandaloneMarkdownImageLine(trimmedLine) {
  if (!trimmedLine || !trimmedLine.startsWith("![")) return null;
  const angleMatch = trimmedLine.match(/^!\[([^\]]*)\]\(\s*<([^>\n]+)>\s*(?:"([^"]*)"\s*)?\)$/);
  if (angleMatch) {
    return { alt: angleMatch[1], target: angleMatch[2], title: angleMatch[3] || "" };
  }
  const stdMatch = trimmedLine.match(
    /^!\[([^\]]*)\]\(\s*([^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\s*(?:"([^"]*)"\s*)?\)$/
  );
  if (stdMatch) {
    return { alt: stdMatch[1], target: stdMatch[2], title: stdMatch[3] || "" };
  }
  return null;
}

function splitTableRowSafe(rowStr) {
  const trimmed = rowStr.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = [];
  let cur = "";
  let inCode = false;
  let inDollar = false;
  let inParenMath = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = trimmed[i + 1] || "";

    if (ch === "\\" && next === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (!inCode && ch === "\\" && next === "(") {
      inParenMath = true;
      cur += "\\(";
      i += 1;
      continue;
    }
    if (inParenMath && ch === "\\" && next === ")") {
      inParenMath = false;
      cur += "\\)";
      i += 1;
      continue;
    }
    if (ch === "`" && !inDollar && !inParenMath) {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "$" && !inCode && !inParenMath && trimmed[i - 1] !== "\\") {
      if (next === "$") {
        cur += "$$";
        i += 1;
        continue;
      }
      if (!inDollar && next && !/\s/.test(next)) {
        inDollar = true;
      } else if (inDollar && trimmed[i - 1] && !/\s/.test(trimmed[i - 1])) {
        inDollar = false;
      }
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode && !inDollar && !inParenMath) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function buildMermaidBlockHtml(code, closed = true) {
  const raw = String(code ?? "").replace(/\n$/, "");
  const encoded = encodeURIComponent(raw);
  const streamingAttr = closed ? "0" : "1";
  const statusText = closed ? "正在渲染 Mermaid 图表…" : "正在生成 Mermaid 图表…";
  return (
    '<div class="md-mermaid-block" data-mermaid-code="' +
    encoded +
    '" data-mermaid-streaming="' +
    streamingAttr +
    '">' +
    '<div class="mermaid-head">' +
    '<span class="mermaid-label">Mermaid 图表</span>' +
    '<div class="mermaid-actions">' +
    '<button type="button" class="mermaid-btn hidden" data-mermaid-zoom="1" title="全屏放大查看图表">放大</button>' +
    '<button type="button" class="mermaid-btn" data-mermaid-toggle="1" title="切换图表 / 源码">' +
    (closed ? "源码" : "图表") +
    "</button>" +
    '<button type="button" class="code-copy" data-copy="' +
    encoded +
    '">复制</button>' +
    "</div></div>" +
    '<div class="mermaid-stage"><div class="mermaid-status">' +
    statusText +
    "</div></div>" +
    '<pre class="mermaid-src' +
    (closed ? " hidden" : "") +
    '"><code>' +
    escHtml(raw) +
    "</code></pre>" +
    "</div>"
  );
}

function getActiveMermaidTheme() {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") === "light" ? "default" : "dark";
}

function ensureMermaidLoaded() {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.mermaid && typeof window.mermaid.render === "function") {
    return Promise.resolve(window.mermaid);
  }
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-mermaid-vendor="1"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(window.mermaid || null), { once: true });
      existing.addEventListener("error", () => {
        mermaidLoadPromise = null;
        reject(new Error("Mermaid 引擎脚本加载失败"));
      }, { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = MERMAID_SCRIPT_URL;
    s.async = true;
    s.dataset.mermaidVendor = "1";
    s.onload = () => {
      if (window.mermaid && typeof window.mermaid.render === "function") {
        resolve(window.mermaid);
      } else {
        mermaidLoadPromise = null;
        reject(new Error("Mermaid 引擎未初始化"));
      }
    };
    s.onerror = () => {
      mermaidLoadPromise = null;
      s.remove();
      reject(new Error("Mermaid 引擎脚本加载失败"));
    };
    document.head.appendChild(s);
  });
  return mermaidLoadPromise;
}

function configureMermaid(mermaid, theme) {
  if (!mermaid || mermaidInitTheme === theme) return;
  const isLight = theme === "default";
  mermaid.initialize({
    startOnLoad: false,
    theme: isLight ? "default" : "dark",
    securityLevel: "strict",
    suppressErrorRendering: true,
    fontFamily: "inherit",
    themeVariables: isLight
      ? {
          darkMode: false,
          background: "transparent",
          primaryColor: "#eef2ff",
          primaryTextColor: "#0f172a",
          primaryBorderColor: "#6366f1",
          lineColor: "#475569",
          secondaryColor: "#f1f5f9",
          tertiaryColor: "#f8fafc",
          clusterBkg: "#f8fafc",
          clusterBorder: "#cbd5e1",
          edgeLabelBackground: "#ffffff",
        }
      : {
          darkMode: true,
          background: "transparent",
          primaryColor: "#1e293b",
          primaryTextColor: "#f1f5f9",
          primaryBorderColor: "#475569",
          lineColor: "#94a3b8",
          secondaryColor: "#172033",
          tertiaryColor: "#0f172a",
          clusterBkg: "rgba(30, 41, 59, 0.45)",
          clusterBorder: "#475569",
          edgeLabelBackground: "#0f172a",
        },
    flowchart: { useMaxWidth: true, htmlLabels: true, curve: "basis" },
    sequence: { useMaxWidth: true },
    gantt: { useMaxWidth: true },
  });
  mermaidInitTheme = theme;
}

function applyRenderedSvgToBlock(blockEl, svgHtml, theme) {
  const stage = blockEl.querySelector(".mermaid-stage");
  if (!stage) return;
  stage.innerHTML = svgHtml;
  const svg = stage.querySelector("svg");
  if (svg) {
    svg.removeAttribute("height");
    svg.style.maxWidth = "100%";
    svg.style.height = "auto";
  }
  blockEl.dataset.mermaidRenderedTheme = theme;
  blockEl.dataset.mermaidState = "rendered";
  blockEl.querySelector("[data-mermaid-zoom]")?.classList.remove("hidden");
  if (blockEl.dataset.mermaidShowSrc !== "1") {
    stage.classList.remove("hidden");
    blockEl.querySelector(".mermaid-src")?.classList.add("hidden");
  }
}

export async function hydrateMermaidBlocks(rootEl, { forceTheme = false } = {}) {
  if (typeof document === "undefined") return;
  const scope = rootEl || document;
  const nodes = Array.from(scope.querySelectorAll(".md-mermaid-block"));
  if (!nodes.length) return;

  const theme = getActiveMermaidTheme();
  const pending = [];

  for (const el of nodes) {
    if (el.dataset.mermaidStreaming === "1") continue;
    if (!forceTheme && el.dataset.mermaidState === "rendered" && el.dataset.mermaidRenderedTheme === theme) {
      continue;
    }
    let code = "";
    try {
      code = decodeURIComponent(el.dataset.mermaidCode || "");
    } catch {
      continue;
    }
    if (!code.trim()) continue;
    const cacheKey = theme + "|" + code;
    const cachedSvg = mermaidSvgCache.get(cacheKey);
    if (cachedSvg) {
      applyRenderedSvgToBlock(el, cachedSvg, theme);
      continue;
    }
    pending.push({ el, code, cacheKey });
  }

  if (!pending.length) return;

  let mermaid;
  try {
    mermaid = await ensureMermaidLoaded();
  } catch (err) {
    for (const { el } of pending) {
      const stage = el.querySelector(".mermaid-stage");
      if (stage) {
        stage.innerHTML = '<div class="mermaid-error">Mermaid 渲染引擎加载失败，已显示源码</div>';
      }
      el.querySelector(".mermaid-src")?.classList.remove("hidden");
      el.dataset.mermaidState = "error";
    }
    return;
  }
  if (!mermaid) return;

  for (const item of pending) {
    mermaidRenderQueue = mermaidRenderQueue.then(async () => {
      if (!item.el.isConnected) return;
      const liveTheme = getActiveMermaidTheme();
      const liveKey = liveTheme + "|" + item.code;
      const fastHit = mermaidSvgCache.get(liveKey);
      if (fastHit) {
        applyRenderedSvgToBlock(item.el, fastHit, liveTheme);
        return;
      }
      configureMermaid(mermaid, liveTheme);
      const uid = "hh_mmd_" + (++mermaidRenderSeq) + "_" + Date.now().toString(36);
      let timeoutHandle = null;
      try {
        const rendered = await Promise.race([
          mermaid.render(uid, item.code),
          new Promise((_, reject) => {
            timeoutHandle = setTimeout(() => {
              reject(new Error("Mermaid 渲染超时 (>8s)"));
            }, 8000);
          }),
        ]);
        const svg = typeof rendered === "string" ? rendered : rendered?.svg || "";
        if (!svg) throw new Error("Empty Mermaid SVG output");
        if (mermaidSvgCache.size >= MERMAID_CACHE_MAX) mermaidSvgCache.clear();
        mermaidSvgCache.set(liveKey, svg);
        if (item.el.isConnected) {
          applyRenderedSvgToBlock(item.el, svg, liveTheme);
        }
      } catch (err) {
        // Clean up any orphan error container Mermaid may append to document.body
        document.getElementById("d" + uid)?.remove();
        document.getElementById(uid)?.remove();
        if (item.el.isConnected) {
          const stage = item.el.querySelector(".mermaid-stage");
          const msg = String(err?.message || err || "语法解析失败").split("\n")[0].slice(0, 140);
          if (stage) {
            stage.innerHTML =
              '<div class="mermaid-error">Mermaid 语法暂无法渲染（已保留源码）：' +
              escHtml(msg) +
              "</div>";
          }
          item.el.querySelector(".mermaid-src")?.classList.remove("hidden");
          item.el.querySelector("[data-mermaid-zoom]")?.classList.add("hidden");
          item.el.dataset.mermaidState = "error";
        }
      } finally {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      }
    });
  }
  await mermaidRenderQueue;
}

function formatCodeBlockInnerHtml(langLower, code) {
  if (langLower === "diff" || langLower === "patch") {
    return String(code ?? "")
      .split("\n")
      .map((line) => {
        let cls = "diff-line";
        if (line.startsWith("@@")) {
          cls = "diff-line diff-line-hunk";
        } else if (
          line.startsWith("diff --git ") ||
          line.startsWith("index ") ||
          line.startsWith("--- ") ||
          line.startsWith("+++ ")
        ) {
          cls = "diff-line diff-line-meta";
        } else if (line.startsWith("+")) {
          cls = "diff-line diff-line-add";
        } else if (line.startsWith("-")) {
          cls = "diff-line diff-line-del";
        }
        return '<span class="' + cls + '">' + escHtml(line) + "</span>";
      })
      .join("\n");
  }
  return escHtml(code);
}

function buildCodeBlockHtml(lang, code) {
  const safeLang = String(lang || "code").trim() || "code";
  const langLower = safeLang.toLowerCase();
  const encoded = encodeURIComponent(code);
  const innerHtml = formatCodeBlockInnerHtml(langLower, code);
  return (
    '<div class="code-block" data-lang="' +
    escHtml(langLower) +
    '"><div class="code-head"><span class="code-lang-badge">' +
    escHtml(safeLang) +
    '</span><button type="button" class="code-copy code-copy-btn" data-copy="' +
    encoded +
    '" aria-label="复制代码">复制</button></div><pre><code>' +
    innerHtml +
    "</code></pre></div>"
  );
}

function maybePrettifyStandaloneJson(src) {
  const trimmed = String(src || "").trim();
  if (trimmed.length < 90 || trimmed.length > 180000) return src;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return src;
  if (trimmed.includes("\n```")) return src;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      return "```json\n" + JSON.stringify(parsed, null, 2) + "\n```";
    }
  } catch {
    // Not pure JSON; render as regular Markdown
  }
  return src;
}

function expandTabsIndent(str) {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === " ") count += 1;
    else if (ch === "\t") count += 4 - (count % 4);
    else break;
  }
  return count;
}

function stripLeadingIndent(line, maxSpaces) {
  if (!maxSpaces || !line) return line;
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < maxSpaces) {
    if (line[idx] === " ") {
      removed += 1;
      idx += 1;
    } else if (line[idx] === "\t") {
      const step = 4 - (removed % 4);
      if (removed + step > maxSpaces) break;
      removed += step;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function extractFencedCodeBlocks(src, stashFn) {
  const lines = String(src || "").split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceIndent = 0;
  let fenceLang = "";
  let buf = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inFence) {
      const openMatch = line.match(/^([ \t]*)(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        const marker = openMatch[2];
        const info = openMatch[3] || "";
        // Backtick info strings in CommonMark cannot contain backticks (prevents inline ````code```` collision)
        if (marker[0] === "`" && info.includes("`")) {
          out.push(line);
          continue;
        }
        inFence = true;
        fenceIndent = expandTabsIndent(openMatch[1]);
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceLang = info.trim().split(/[\s{]+/)[0] || "";
        buf = [];
        continue;
      }
      out.push(line);
    } else {
      const closeMatch = line.match(/^([ \t]*)(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[2][0] === fenceChar && closeMatch[2].length >= fenceLen) {
        const code = buf.join("\n");
        const token = stashFn("", fenceLang, code, true, fenceIndent);
        out.push(token);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceIndent = 0;
        fenceLang = "";
        buf = [];
      } else {
        buf.push(stripLeadingIndent(line, fenceIndent));
      }
    }
  }

  if (inFence) {
    const code = buf.join("\n");
    out.push(stashFn("", fenceLang, code, false, fenceIndent));
  }

  return out.join("\n");
}

export function renderMarkdown(md, ctx = {}) {
  let src = stripRawProtocolNoise(md);
  if (!src) return "";
  src = maybePrettifyStandaloneJson(src);

  let frontmatterHtml = "";
  const fmMatch = src.match(/^---\n([a-zA-Z0-9_-]+:[ \t]*[\s\S]{1,1400}?)\n---(?:\n|$)/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split("\n");
    const validYaml = fmLines.every((l) => !l.trim() || /^\s+/.test(l) || /^[a-zA-Z0-9_-]+\s*:/.test(l));
    if (validYaml) {
      const pairs = [];
      for (const l of fmLines) {
        const kv = l.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
        if (kv && !/^[>|]-?$/.test(kv[2].trim())) {
          pairs.push(`<span>${escHtml(kv[1])}: <strong>${escHtml(kv[2].replace(/^['"]|['"]$/g, ""))}</strong></span>`);
        }
      }
      if (pairs.length) {
        frontmatterHtml = `<div class="md-frontmatter">${pairs.join(" · ")}</div>`;
      }
      src = src.slice(fmMatch[0].length);
    }
  }

  const codeBlocks = [];
  const mathBlocks = [];
  const mermaidBlocks = [];
  const htmlBlocks = [];

  const wrapBlockPlaceholder = (tokenCore, indentSpaces = 0) => {
    if (indentSpaces >= 2) {
      return " ".repeat(Math.min(indentSpaces, 16)) + tokenCore;
    }
    return "\n" + tokenCore + "\n";
  };

  const stashMathBlock = (tex, indentSpaces = 0) => {
    const idx = mathBlocks.length;
    mathBlocks.push(buildDisplayMathHtml(tex));
    return wrapBlockPlaceholder("\u0000MATHBLOCK_" + idx + "\u0000", indentSpaces);
  };

  const stashCodeBlock = (_, rawLang, rawCode, closed = true, indentSpaces = 0) => {
    const lang = String(rawLang || "").trim();
    const langLower = lang.toLowerCase();
    const code = String(rawCode || "").replace(/\n$/, "");
    if (langLower === "mermaid" || langLower === "mmd") {
      const idx = mermaidBlocks.length;
      mermaidBlocks.push(buildMermaidBlockHtml(code, closed));
      return wrapBlockPlaceholder("\u0000MERMAIDBLOCK_" + idx + "\u0000", indentSpaces);
    }
    if (
      langLower === "math" ||
      ((langLower === "latex" || langLower === "tex") &&
        !/\\(?:documentclass|usepackage|begin\{document\})/.test(code))
    ) {
      return stashMathBlock(code, indentSpaces);
    }
    let displayCode = code;
    if ((langLower === "json" || !langLower) && code.length >= 120 && !code.includes("\n")) {
      const first = code.trim()[0];
      const last = code.trim()[code.trim().length - 1];
      if ((first === "{" && last === "}") || (first === "[" && last === "]")) {
        try {
          displayCode = JSON.stringify(JSON.parse(code.trim()), null, 2);
        } catch {
          // keep original single-line code
        }
      }
    }
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "code", code: displayCode });
    return wrapBlockPlaceholder("\u0000CODEBLOCK_" + idx + "\u0000", indentSpaces);
  };

  let withPlaceholders = extractFencedCodeBlocks(src, stashCodeBlock);

  withPlaceholders = withPlaceholders
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "")
    .replace(/<shellId:\s*\d+[^>]*>/gi, "");

  // Extract block/display math BEFORE block & inline Markdown parsing so underscores/asterisks/newlines stay intact.
  // First protect inline code spans briefly so $$ or ## inside inline `code` is never altered.
  const preInlineCode = [];
  withPlaceholders = withPlaceholders.replace(/``([^\n]+?)``|`([^`\n]+?)`/g, (m) => {
    const id = "\u0002IC_" + preInlineCode.length + "\u0002";
    preInlineCode.push(m);
    return id;
  });

  // Recover headings collapsed onto the end of a sentence by DOM innerText / flattened streams
  withPlaceholders = withPlaceholders.replace(/([。！？.!?:：；;）)])[ \t]+(#{1,6}[ \t]+\S)/g, "$1\n\n$2");

  // 1) $$ ... $$ display math
  withPlaceholders = withPlaceholders.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (full, tex) => {
    const trimmed = String(tex || "").trim();
    if (!trimmed) return full;
    return stashMathBlock(trimmed);
  });

  // 2) \[ ... \] display math (guard escaped markdown checkbox/link like \[x\] or \[foo\](url))
  withPlaceholders = withPlaceholders.replace(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\](?!\()/g, (full, tex) => {
    const trimmed = String(tex || "").trim();
    if (!trimmed || /^[xX ]$/.test(trimmed)) return full;
    if (!/[\\^_{}=+-/*<>|()]/.test(trimmed) && !trimmed.includes("\n")) return full;
    return stashMathBlock(trimmed);
  });

  // 3) Standalone \begin{align/equation/cases/...}...\end{...}
  withPlaceholders = withPlaceholders.replace(MATH_ENV_RE, (full) => stashMathBlock(full));

  if (preInlineCode.length) {
    withPlaceholders = withPlaceholders.replace(/\u0002IC_(\d+)\u0002/g, (_, idx) => preInlineCode[Number(idx)] ?? "");
  }

  function fmtInline(rawTxt, opts = {}) {
    const inlineTokens = opts.tokens || [];
    const stash = (html) => {
      const id = inlineTokens.length;
      inlineTokens.push(html);
      return "\u0001T" + id + "\u0001";
    };

    let s = String(rawTxt ?? "");
    if (!s) return "";

    s = s.replace(/``([^\n]+?)``|`([^`\n]+?)`/g, (full, c2, c1) => {
      const code = c2 ?? c1;
      const ref = !opts.insideLink && String(rawTxt).trim() === full &&
        artifactReference(code, { ...ctx, bareName: false });
      if (ref) return stash(artifactPreviewButton(ref, escHtml(artifactFilename(code)), escHtml, ctx));
      return stash("<code>" + escHtml(code) + "</code>");
    });
    s = s.replace(/<code\s*>([\s\S]*?)<\/code>/gi, (_, inner) => stash("<code>" + escHtml(inner) + "</code>"));

    if (!opts.insideLink) {
      // Markdown images ![alt](target "title") BEFORE standard links!
      const renderInlineImage = (rawAlt, rawTarget, rawTitle = "") => {
        const resolved = resolveImageUrl(rawTarget, ctx);
        if (!resolved) {
          return stash("<code>" + escHtml("![" + rawAlt + "](" + rawTarget + ")") + "</code>");
        }
        return stash(buildImageFigureHtml({ alt: rawAlt, title: rawTitle, resolved, inline: true }));
      };

      s = s.replace(/!\[([^\[\]]*)\]\(\s*<([^>\n]+)>\s*(?:"([^"]*)"\s*)?\)/g, (_, alt, tgt, ttl) =>
        renderInlineImage(alt, tgt, ttl || "")
      );
      s = s.replace(
        /!\[([^\[\]]*)\]\(\s*([^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\s*(?:"([^"]*)"\s*)?\)/g,
        (_, alt, tgt, ttl) => renderInlineImage(alt, tgt, ttl || "")
      );

      const renderLink = (rawLabel, rawTarget) => {
        const target = String(rawTarget || "").trim();
        const labelHtml = fmtInline(rawLabel, { insideLink: true, tokens: inlineTokens });
        const ref = artifactReference(target, ctx);
        if (ref) return stash(artifactPreviewButton(ref, labelHtml, escHtml, ctx));
        if (isLocalFsPath(target)) {
          const { copyPath, displayTarget, lineBadge } = normalizeLocalTarget(target);
          if (isImageFileTarget(copyPath)) {
            const resolved = resolveImageUrl(copyPath, ctx);
            if (resolved) {
              return stash(
                `<span class="file-link-pill is-image-link" role="button" tabindex="0" data-lightbox-src="${escHtml(resolved.src)}" data-lightbox-alt="${escHtml(String(rawLabel || copyPath))}" data-lightbox-source="${escHtml(copyPath)}" title="点击预览图像: ${escHtml(displayTarget)}"><span class="fl-icon">🖼️</span>${labelHtml}<button type="button" class="fl-copy-mini" data-copy-path="${escHtml(copyPath)}" title="复制本地路径">复制</button></span>`
              );
            }
          }
          const showBadge =
            lineBadge && !String(rawLabel || "").endsWith(lineBadge)
              ? `<span class="fl-line">${escHtml(lineBadge)}</span>`
              : "";
          return stash(
            `<span class="file-link-pill" role="button" tabindex="0" data-copy-path="${escHtml(copyPath)}" title="点击复制本地路径: ${escHtml(displayTarget)}"><span class="fl-icon">📁</span>${labelHtml}${showBadge}</span>`
          );
        }
        if (/^(?:https?:\/\/|mailto:)/i.test(target)) {
          const safeHref = sanitizeUrl(target);
          if (safeHref) {
            return stash(`<a href="${escHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`);
          }
        }
        return stash(labelHtml + " (<code>" + escHtml(target) + "</code>)");
      };

      s = s.replace(/\[([^\[\]]+)\]\(\s*<([^>\n]+)>\s*(?:"[^"]*"\s*)?\)/g, (_, lbl, tgt) => renderLink(lbl, tgt));
      s = s.replace(
        /\[([^\[\]]+)\]\(\s*([^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\s*(?:"[^"]*"\s*)?\)/g,
        (_, lbl, tgt) => renderLink(lbl, tgt)
      );

      s = s.replace(/<(https?:\/\/[^>\s]+)>/gi, (_, url) => {
        const safeHref = sanitizeUrl(url);
        if (!safeHref) return stash("<code>" + escHtml(url) + "</code>");
        return stash(`<a href="${escHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escHtml(safeHref)}</a>`);
      });
      s = s.replace(/<((?:\/(?:Users|home|Volumes|opt|private|tmp|var|etc|Applications|Library|home|mnt)|~[\\/]|[A-Za-z]:[\\/])[^>\n]+)>/g, (_, p) => {
        const { copyPath, displayTarget } = normalizeLocalTarget(p);
        const ref = artifactReference(p, ctx);
        if (ref) return stash(artifactPreviewButton(ref, escHtml(artifactFilename(p)), escHtml, ctx));
        const segs = copyPath.split(/[\\/]/).filter(Boolean);
        const shortLabel = segs[segs.length - 1] || copyPath;
        if (isImageFileTarget(copyPath)) {
          const resolved = resolveImageUrl(copyPath, ctx);
          if (resolved) {
            return stash(
              `<span class="file-link-pill is-image-link" role="button" tabindex="0" data-lightbox-src="${escHtml(resolved.src)}" data-lightbox-alt="${escHtml(shortLabel)}" data-lightbox-source="${escHtml(copyPath)}" title="点击预览图像: ${escHtml(displayTarget)}"><span class="fl-icon">🖼️</span>${escHtml(shortLabel)}<button type="button" class="fl-copy-mini" data-copy-path="${escHtml(copyPath)}" title="复制本地路径">复制</button></span>`
            );
          }
        }
        return stash(
          `<span class="file-link-pill" role="button" tabindex="0" data-copy-path="${escHtml(copyPath)}" title="点击复制本地路径: ${escHtml(displayTarget)}"><span class="fl-icon">📁</span>${escHtml(shortLabel)}</span>`
        );
      });
    }

    // Inline math BEFORE HTML escaping & emphasis regexes so *, _, <, > inside formulas are untouched!
    s = replaceInlineMathTokens(s, stash);

    s = s.replace(/<br\s*\/?>/gi, () => stash("<br/>"));

    if (s.includes("</") && s.length <= 200_000) {
      for (let pass = 0; pass < 3; pass += 1) {
        const prev = s;
        s = s.replace(
          /<(b|strong|i|em|kbd|sub|sup|del|s|mark)\s*>((?:(?!<\1\b)[\s\S])*?)<\/\1>/gi,
          (_, rawTag, inner) => {
            const tag = rawTag.toLowerCase();
            return stash(`<${tag}>${fmtInline(inner, { insideLink: opts.insideLink, tokens: inlineTokens })}</${tag}>`);
          }
        );
        if (s === prev) break;
      }
    }

    s = escHtml(s);

    if (!opts.insideLink) {
      s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<>"')）\u0001]+)/g, (full, pre, rawUrl) => {
        const trailMatch = rawUrl.match(/^(.*?)([.,;:!?。，；：！？]+)$/);
        const cleanUrl = trailMatch ? trailMatch[1] : rawUrl;
        const trail = trailMatch ? trailMatch[2] : "";
        return pre + stash(`<a href="${cleanUrl}" target="_blank" rel="noopener noreferrer">${cleanUrl}</a>`) + trail;
      });
    }

    s = s.replace(/\*\*\*([^\n*]+?)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^\n*]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/~~([^\n~]+?)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^*\w])\*([^\s*](?:[^\n*]*?[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>");

    if (!opts.tokens) {
      for (let i = 0; i < 5 && s.includes("\u0001T"); i += 1) {
        s = s.replace(/\u0001T(\d+)\u0001/g, (_, idx) => inlineTokens[Number(idx)] ?? "");
      }
    }
    return s;
  }

  function resolvePlaceholderHtml(trimmedStr) {
    const cbMatch = trimmedStr.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
    if (cbMatch) {
      const b = codeBlocks[Number(cbMatch[1])];
      return b ? buildCodeBlockHtml(b.lang, b.code) : "";
    }
    const mbMatch = trimmedStr.match(/^\u0000MATHBLOCK_(\d+)\u0000$/);
    if (mbMatch) return mathBlocks[Number(mbMatch[1])] || "";
    const mmMatch = trimmedStr.match(/^\u0000MERMAIDBLOCK_(\d+)\u0000$/);
    if (mmMatch) return mermaidBlocks[Number(mmMatch[1])] || "";
    const hbMatch = trimmedStr.match(/^\u0000HTMLBLOCK_(\d+)\u0000$/);
    if (hbMatch) return htmlBlocks[Number(hbMatch[1])] || "";
    return null;
  }

  function matchListItem(rawLine) {
    const taskMatch = rawLine.match(/^([ \t]*)([-*+])([ \t]+)\[([ xX])\]([ \t]+)(.*)$/);
    if (taskMatch) {
      const indent = expandTabsIndent(taskMatch[1]);
      return {
        type: "task",
        indent,
        contentIndent: indent + 1 + taskMatch[3].length + 3 + taskMatch[5].length,
        checked: taskMatch[4].toLowerCase() === "x",
        content: taskMatch[6],
      };
    }
    const ulMatch = rawLine.match(/^([ \t]*)([-*+])([ \t]+)(.*)$/);
    if (ulMatch) {
      const indent = expandTabsIndent(ulMatch[1]);
      return {
        type: "ul",
        indent,
        contentIndent: indent + 1 + ulMatch[3].length,
        content: ulMatch[4],
      };
    }
    const olMatch = rawLine.match(/^([ \t]*)(\d+)[.)]([ \t]+)(.*)$/);
    if (olMatch) {
      const indent = expandTabsIndent(olMatch[1]);
      return {
        type: "ol",
        indent,
        start: olMatch[2],
        contentIndent: indent + olMatch[2].length + 1 + olMatch[3].length,
        content: olMatch[4],
      };
    }
    return null;
  }

  function renderBlocks(blockSrc) {
    const lines = String(blockSrc || "").split("\n");
    const out = [];
    const listStack = [];
    let paraBuf = [];
    let tableBuf = [];
    let quoteBuf = [];

    const flushPara = () => {
      if (!paraBuf.length) return;
      out.push("<p>" + paraBuf.map((l) => fmtInline(l)).join("<br/>") + "</p>");
      paraBuf = [];
    };

    const openListTag = (item) => {
      if (item.type === "task") {
        out.push('<ul class="md-task-list">');
      } else if (item.type === "ol") {
        const startAttr = item.start && item.start !== "1" ? ` start="${escHtml(item.start)}"` : "";
        out.push(`<ol${startAttr}>`);
      } else {
        out.push("<ul>");
      }
      listStack.push({
        type: item.type,
        indent: item.indent,
        contentIndent: Math.max(item.indent + 2, item.contentIndent),
        liOpen: false,
        hadBlank: false,
      });
    };

    const closeTopList = () => {
      const top = listStack.pop();
      if (!top) return;
      if (top.liOpen) out.push("</li>");
      out.push(top.type === "ol" ? "</ol>" : "</ul>");
    };

    const flushList = () => {
      while (listStack.length > 0) closeTopList();
    };

    const flushQuote = () => {
      if (!quoteBuf.length) return;
      const innerMd = quoteBuf.join("\n");
      quoteBuf = [];
      out.push(`<blockquote class="md-quote">${renderBlocks(innerMd)}</blockquote>`);
    };

    const isTableSep = (rowStr) => {
      if (!rowStr || !rowStr.includes("|")) return false;
      const cells = splitTableRowSafe(rowStr);
      return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
    };

    const flushTable = () => {
      if (!tableBuf.length) return;
      if (tableBuf.length >= 2 && isTableSep(tableBuf[1])) {
        const headers = splitTableRowSafe(tableBuf[0]);
        const aligns = splitTableRowSafe(tableBuf[1]).map((c) => {
          if (c.startsWith(":") && c.endsWith(":")) return "center";
          if (c.endsWith(":")) return "right";
          return "left";
        });
        const rows = tableBuf.slice(2).map(splitTableRowSafe);
        const colCount = rows.reduce((max, r) => Math.max(max, r.length), headers.length);
        const thHtml = Array.from({ length: colCount }, (_, i) =>
          `<th style="text-align:${aligns[i] || "left"}">${fmtInline(headers[i] ?? "")}</th>`
        ).join("");
        const trHtml = rows
          .map(
            (r) =>
              "<tr>" +
              Array.from({ length: colCount }, (_, i) =>
                `<td style="text-align:${aligns[i] || "left"}">${fmtInline(r[i] ?? "")}</td>`
              ).join("") +
              "</tr>"
          )
          .join("");
        out.push(`<div class="md-table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table></div>`);
      } else {
        out.push("<p>" + tableBuf.map((l) => fmtInline(l)).join("<br/>") + "</p>");
      }
      tableBuf = [];
    };

    const findNextNonEmptyLine = (fromIdx) => {
      for (let k = fromIdx; k < lines.length; k += 1) {
        const raw = lines[k].trimEnd();
        if (raw.trim()) return raw;
      }
      return null;
    };

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trimEnd();
      const trimmed = line.trim();
      const lineIndent = expandTabsIndent(line);

      const placeholderHtml = resolvePlaceholderHtml(trimmed);
      if (placeholderHtml !== null) {
        flushPara();
        flushTable();
        flushQuote();
        if (listStack.length > 0 && lineIndent >= listStack[0].contentIndent) {
          while (listStack.length > 1 && lineIndent < listStack[listStack.length - 1].contentIndent) {
            closeTopList();
          }
          out.push(placeholderHtml);
          listStack[listStack.length - 1].hadBlank = false;
        } else {
          flushList();
          out.push(placeholderHtml);
        }
        continue;
      }

      const qMatch = line.match(/^\s*>\s?(.*)$/);
      if (qMatch && (listStack.length === 0 || lineIndent < listStack[0].contentIndent)) {
        flushPara();
        flushList();
        flushTable();
        quoteBuf.push(qMatch[1]);
        continue;
      }
      flushQuote();

      const looksLikeTableLine =
        trimmed.includes("|") &&
        ((trimmed.startsWith("|") && trimmed.endsWith("|")) ||
          tableBuf.length > 0 ||
          (i + 1 < lines.length && isTableSep(lines[i + 1].trim())));
      if (looksLikeTableLine) {
        flushPara();
        flushList();
        tableBuf.push(trimmed);
        continue;
      }
      flushTable();

      if (!trimmed) {
        flushPara();
        if (listStack.length > 0) {
          const nextNonEmpty = findNextNonEmptyLine(i + 1);
          if (nextNonEmpty) {
            const nextList = matchListItem(nextNonEmpty);
            const nextIndent = expandTabsIndent(nextNonEmpty);
            if (
              (nextList && nextList.indent >= listStack[0].indent) ||
              nextIndent >= listStack[0].contentIndent
            ) {
              listStack[listStack.length - 1].hadBlank = true;
              continue;
            }
          }
          flushList();
        }
        continue;
      }

      // Standalone markdown image line -> render cleanly as a block <figure> (no <figure> inside <p>)
      const soloImg = isStandaloneMarkdownImageLine(trimmed);
      if (soloImg) {
        const resolved = resolveImageUrl(soloImg.target, ctx);
        if (resolved) {
          flushPara();
          flushList();
          out.push(buildImageFigureHtml({ alt: soloImg.alt, title: soloImg.title, resolved, inline: false }));
          continue;
        }
      }

      if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) {
        flushPara();
        flushList();
        out.push('<hr class="md-hr"/>');
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (hMatch) {
        flushPara();
        flushList();
        const lvl = hMatch[1].length;
        out.push("<h" + lvl + ">" + fmtInline(hMatch[2]) + "</h" + lvl + ">");
        continue;
      }

      const listItem = matchListItem(line);
      if (listItem) {
        flushPara();
        while (listStack.length > 0 && listItem.indent < listStack[listStack.length - 1].indent - 1) {
          closeTopList();
        }
        let top = listStack[listStack.length - 1];
        if (!top || listItem.indent >= top.indent + 2) {
          openListTag(listItem);
          top = listStack[listStack.length - 1];
        } else if (top.type !== listItem.type) {
          closeTopList();
          openListTag(listItem);
          top = listStack[listStack.length - 1];
        } else if (top.liOpen) {
          out.push("</li>");
          top.liOpen = false;
        }

        if (listItem.type === "task") {
          out.push(
            `<li class="task-li${listItem.checked ? " is-done" : ""}"><input type="checkbox" class="md-task-cb" disabled${listItem.checked ? " checked" : ""}/><span>${fmtInline(listItem.content)}</span>`
          );
        } else {
          out.push("<li>" + fmtInline(listItem.content));
        }
        top.liOpen = true;
        top.hadBlank = false;
        continue;
      }

      if (listStack.length > 0 && lineIndent >= listStack[0].contentIndent) {
        while (listStack.length > 1 && lineIndent < listStack[listStack.length - 1].contentIndent) {
          closeTopList();
        }
        const top = listStack[listStack.length - 1];
        if (top && top.liOpen) {
          out.push(
            top.hadBlank
              ? '<div class="li-para">' + fmtInline(trimmed) + "</div>"
              : "<br/>" + fmtInline(trimmed)
          );
          top.hadBlank = false;
          continue;
        }
      }

      flushList();
      paraBuf.push(trimmed);
    }

    flushPara();
    flushList();
    flushTable();
    flushQuote();
    return out.join("");
  }

  if (withPlaceholders.includes("</details") && withPlaceholders.length <= 400_000) {
    for (let pass = 0; pass < 4; pass += 1) {
      const prev = withPlaceholders;
      withPlaceholders = withPlaceholders.replace(
        /<details(\s+open(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)?\s*>\s*<summary\s*>([\s\S]*?)<\/summary>((?:(?!<details\b)[\s\S])*?)<\/details>/gi,
        (_, openAttr, sumRaw, bodyRaw) => {
          const hIdx = htmlBlocks.length;
          const isOpen = Boolean(openAttr);
          const sumHtml = fmtInline(sumRaw.trim());
          const bodyHtml = renderBlocks(bodyRaw.trim());
          htmlBlocks.push(
            `<details class="md-details"${isOpen ? " open" : ""}><summary>${sumHtml}</summary><div class="md-details-body">${bodyHtml}</div></details>`
          );
          return "\n\u0000HTMLBLOCK_" + hIdx + "\u0000\n";
        }
      );
      if (withPlaceholders === prev) break;
    }
  }

  return frontmatterHtml + renderBlocks(withPlaceholders);
}

export function formatToolBodyHtml(rawText, ctx = {}) {
  const cleaned = stripRawProtocolNoise(rawText);
  if (!cleaned) return "";
  if (
    cleaned.includes("```") ||
    /(?:^|\n)#{1,4}\s+\S/.test(cleaned) ||
    /(?:^|\n)\*\*子代理结论\*\*/.test(cleaned)
  ) {
    return '<div class="fold-body fold-body-md markdown-body">' + renderMarkdown(cleaned, ctx) + "</div>";
  }
  const first = cleaned[0];
  const last = cleaned[cleaned.length - 1];
  if ((first === "{" && last === "}") || (first === "[" && last === "]")) {
    try {
      const pretty = JSON.stringify(JSON.parse(cleaned), null, 2);
      return '<div class="fold-body">' + escHtml(pretty) + "</div>";
    } catch {
      // fall through
    }
  }
  // Prettify inline "参数: {...}" JSON lines in tool logs
  const formattedLines = cleaned.split("\n").map((line) => {
    const paramMatch = line.match(/^(参数:\s*)(\{[\s\S]+\}|\[[\s\S]+\])$/);
    if (paramMatch && paramMatch[2].length >= 80) {
      try {
        return paramMatch[1] + JSON.stringify(JSON.parse(paramMatch[2]), null, 2);
      } catch {
        return line;
      }
    }
    return line;
  });
  return '<div class="fold-body">' + escHtml(formattedLines.join("\n")) + "</div>";
}

export function buildClampedUserHtml(bodyHtml, rawText, clampId, isExpanded = false) {
  const cleaned = stripRawProtocolNoise(rawText);
  if (!cleaned || !bodyHtml) return bodyHtml;
  const lineCount = cleaned.split("\n").length;
  const charCount = cleaned.length;
  if (charCount <= 560 && lineCount <= 12) {
    return bodyHtml;
  }
  const metaText = lineCount > 12 ? `${lineCount} 行 · ${charCount} 字` : `${charCount} 字`;
  const btnLabel = isExpanded ? "收起长消息 ▴" : `展开全文（${metaText}）▾`;
  return (
    `<div class="user-clamp-wrap${isExpanded ? "" : " is-clamped"}" data-clamp-id="${escHtml(clampId)}">` +
    `<div class="user-clamp-body">${bodyHtml}</div>` +
    `<button type="button" class="user-clamp-btn" data-toggle-user-clamp="${escHtml(clampId)}" data-clamp-meta="${escHtml(metaText)}">${escHtml(btnLabel)}</button>` +
    `</div>`
  );
}

const USER_QUOTE_LINE_RE = /^\s*>\s?(.*)$/;
const USER_QUOTE_ROLE_HEADER_RE = /^引用（([^）]+)）[：:]?\s*$/;
const USER_QUOTE_PLAIN_HEADER_RE = /^引用\s*[：:]\s*$/;

export function parseLeadingUserQuotes(rawText) {
  const cleaned = stripRawProtocolNoise(rawText);
  if (!cleaned) return { quotes: [], body: "" };
  const lines = cleaned.split("\n");
  if (!USER_QUOTE_LINE_RE.test(lines[0])) {
    return { quotes: [], body: cleaned };
  }

  const quotes = [];
  let i = 0;
  while (i < lines.length) {
    let j = i;
    while (j < lines.length && lines[j].trim() === "") j += 1;
    if (j >= lines.length || !USER_QUOTE_LINE_RE.test(lines[j])) {
      i = j;
      break;
    }
    const blockLines = [];
    while (j < lines.length && USER_QUOTE_LINE_RE.test(lines[j])) {
      const match = lines[j].match(USER_QUOTE_LINE_RE);
      blockLines.push(match ? match[1] : "");
      j += 1;
    }
    let roleLabel = "";
    let contentLines = blockLines;
    if (blockLines.length > 0) {
      const firstTrimmed = blockLines[0].trim();
      const roleMatch = firstTrimmed.match(USER_QUOTE_ROLE_HEADER_RE);
      if (roleMatch) {
        roleLabel = roleMatch[1].trim();
        contentLines = blockLines.slice(1);
      } else if (USER_QUOTE_PLAIN_HEADER_RE.test(firstTrimmed)) {
        contentLines = blockLines.slice(1);
      }
    }
    const text = contentLines.join("\n").trim();
    if (text) {
      quotes.push({ roleLabel, text });
    }
    i = j;
  }

  const body = lines.slice(i).join("\n").trim();
  if (quotes.length === 0 || !body) {
    return { quotes: [], body: cleaned };
  }
  return { quotes, body };
}

export function renderUserMessageContent(rawText, images = [], ctx = {}) {
  const cleaned = stripRawProtocolNoise(rawText);
  const parts = [];
  if (cleaned) {
    const { quotes, body } = parseLeadingUserQuotes(cleaned);
    if (quotes.length > 0) {
      const cardsHtml = quotes
        .map((q) => {
          const label = q.roleLabel || "引用";
          return (
            '<blockquote class="user-quote-card">' +
            `<div class="user-quote-label">${escHtml(label)}</div>` +
            `<div class="user-quote-body">${escHtml(q.text)}</div>` +
            "</blockquote>"
          );
        })
        .join("");
      parts.push(`<div class="user-quote-list">${cardsHtml}</div>`);
    }
    if (body) {
      parts.push('<div class="markdown-body user-markdown-body">' + renderMarkdown(body, ctx) + "</div>");
    }
  }
  const mediaHtml = renderMessageImagesHtml(images, ctx);
  if (mediaHtml) {
    parts.push(mediaHtml);
  }
  return parts.join("");
}

export function toPlainSummary(raw, maxLen = 140) {
  let s = stripRawProtocolNoise(raw);
  if (!s) return "";
  s = s.replace(/```[a-zA-Z0-9_+.-]*\n([\s\S]*?)```/g, " $1 ");
  s = s.replace(/<br\s*\/?>/gi, " · ");
  s = s.replace(/!\[([^\[\]]*)\]\(\s*<[^>\n]+>\s*(?:"[^"]*"\s*)?\)/g, (_, alt) => (alt && alt.trim() ? "[图:" + alt.trim() + "]" : "[图像]"));
  s = s.replace(/!\[([^\[\]]*)\]\(\s*[^\s)]+\s*(?:"[^"]*"\s*)?\)/g, (_, alt) => (alt && alt.trim() ? "[图:" + alt.trim() + "]" : "[图像]"));
  s = s.replace(/\[([^\[\]]+)\]\(\s*<[^>\n]+>\s*(?:"[^"]*"\s*)?\)/g, "$1");
  s = s.replace(/\[([^\[\]]+)\]\(\s*[^\s)]+\s*(?:"[^"]*"\s*)?\)/g, "$1");
  s = s.replace(/<(\/(?:Users|Volumes|opt|private|tmp|Applications|Library)\/[^>\n]+)>/g, (_, p) => {
    const segs = p.split("/").filter(Boolean);
    return segs[segs.length - 1] || p;
  });
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, " $1 ");
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, " $1 ");
  s = s.replace(/\\\(([^\n]+?)\\\)/g, "$1");
  s = s.replace(/(^|[^\\$])\$(?!\s|\$)([^\n$]+?)(?<!\s|\\)\$(?!\$|\d)/g, "$1$2");
  s = s.replace(/<\/?(?:b|strong|i|em|code|kbd|sub|sup|del|s|mark|details|summary|p|ul|ol|li|blockquote|hr)\s*\/?>/gi, "");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^\s*>\s?/gm, "");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/`([^`\n]+)`/g, "$1");
  s = s.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
}

export const renderMarkdownRich = renderMarkdown;
export const hydrateRichBlocks = hydrateMermaidBlocks;
export function bindMediaLightbox() {}

