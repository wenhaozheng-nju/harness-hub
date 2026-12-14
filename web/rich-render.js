// Zero-CDN, XSS-safe GFM Markdown + KaTeX + Mermaid + Media renderer for Harness Hub.
// Pure ESM: safe to import directly in Node.js tests and browser modules.

import { formatRelativeTime, getLang, t } from "./i18n.js";
import katexVendor from "./vendor/katex/katex.js";

export { formatRelativeTime };

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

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
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
const ANGLE_LOCAL_PATH_RE =
  /<((?:\/(?:Users|home|Volumes|opt|private|tmp|var|etc|usr|srv|mnt|Applications|Library)|~[\\/]|[A-Za-z]:[\\/])[^>\n]+)>/g;
const MATH_ENV_RE =
  /\\begin\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|cases|dcases|rcases|split|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|array|eqnarray\*?|flalign\*?|alignat\*?|subequations)\}[\s\S]*?\\end\{\1\}/g;

function tr(key, fallbackEn, fallbackZh, lang) {
  const activeLang = lang || getLang();
  const translated = t(key, null, activeLang);
  if (translated && translated !== key) return translated;
  return activeLang === "zh" ? fallbackZh : fallbackEn;
}

function setElementHidden(el, shouldHide) {
  if (!el) return;
  const hidden = Boolean(shouldHide);
  el.hidden = hidden;
  el.classList?.toggle("hidden", hidden);
}

export function escapeHtml(input) {
  return String(input ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export const escHtml = escapeHtml;

export function shortenHomePath(rawPath) {
  const value = String(rawPath || "").trim();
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

  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("file:")) {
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
  let s = String(raw ?? "").replace(/\r\n?/g, "\n");
  if (!s) return "";
  s = s.replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "");
  s = s.replace(/<skills_instructions>[\s\S]*?<\/skills_instructions>/gi, "");
  s = s.replace(/<skill(?:\s[^>]*)?>[\s\S]*?<\/skill>/gi, "");
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "");
  s = s.replace(/<app-context>[\s\S]*?<\/app-context>/gi, "");
  s = s.replace(/<codex_apps_client_time_context>[\s\S]*?<\/codex_apps_client_time_context>/gi, "");
  s = s.replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, "");
  s = s.replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi, "$1");
  s = s.replace(/<shellId:\s*\d+[^>]*>/gi, "");
  s = s.replace(/::code-comment\{[^\n]*\}/g, "");
  s = s.replace(/:::writing\{[^\n]*\}\n([\s\S]*?)\n:::/g, "$1");
  s = s.replace(/^\s*\[agent\.codex_apps_[^\n]*\n?/gm, "");
  return s.trim();
}

export function isLocalFsPath(target) {
  const val = String(target || "").trim();
  if (!val || val.startsWith("//")) return false;
  if (/^file:\/\//i.test(val)) return true;
  if (WINDOWS_ABS_RE.test(val)) return true;
  if (val.startsWith("~/") || val.startsWith("~\\")) return true;
  if (val.startsWith("/")) {
    if (/^\/(?:api|vendor|openclaw-native)(?:\/|$)/i.test(val)) return false;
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
  return {
    copyPath: clean,
    displayTarget: shortenHomePath(String(rawTarget || "").trim()) || String(rawTarget || "").trim(),
    lineBadge,
  };
}

export function isImageFileTarget(rawTarget) {
  const val = String(rawTarget || "").trim();
  if (!val) return false;
  if (SAFE_DATA_IMAGE_RE.test(val) || /^\/api\/media\//i.test(val)) return true;
  const { copyPath } = normalizeLocalTarget(val);
  const noQuery = copyPath.split(/[?#]/)[0];
  return IMAGE_EXT_RE.test(noQuery);
}

export function resolveImageUrl(rawTarget, ctx = {}) {
  let val = String(rawTarget || "").trim();
  if (!val) return null;
  if (val.startsWith("<") && val.endsWith(">")) {
    val = val.slice(1, -1).trim();
  }
  if (!val) return null;

  const compact = val.replace(/[\u0000-\u0020]+/g, "");
  if (SAFE_DATA_IMAGE_RE.test(compact)) {
    return { src: val, isLocal: false, sourcePath: "", isDataUrl: true };
  }
  if (/^\/api\/media\//i.test(val)) {
    return { src: val, isLocal: false, sourcePath: "" };
  }
  if (/^https?:\/\//i.test(val)) {
    const safe = sanitizeUrl(val);
    if (!safe) return null;
    return { src: safe, isLocal: false, sourcePath: "" };
  }
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact) &&
    !/^file:\/\//i.test(compact) &&
    !WINDOWS_ABS_RE.test(val)
  ) {
    return null;
  }

  const { copyPath } = normalizeLocalTarget(val);
  const cleanNoQuery = copyPath.split(/[?#]/)[0];
  if (!IMAGE_EXT_RE.test(cleanNoQuery)) return null;

  const isExplicitRel = /^\.\.?[\\/]/.test(cleanNoQuery);
  const hasUsableCwd = Boolean(
    ctx?.cwd && typeof ctx.cwd === "string" && !ctx.cwd.startsWith("__")
  );
  const isLocalLike = isLocalFsPath(val) || isExplicitRel || hasUsableCwd;

  if (!isLocalLike) return null;

  const qs = new URLSearchParams();
  qs.set("path", cleanNoQuery);
  if (hasUsableCwd) {
    qs.set("cwd", ctx.cwd);
  }
  if (ctx?.harness) {
    qs.set("harness", String(ctx.harness));
  }
  return {
    src: "/api/media/file?" + qs.toString(),
    isLocal: true,
    sourcePath: cleanNoQuery,
  };
}

function neutralizeEscapedHtmlAttrs(escapedText) {
  return escapedText.replace(/&lt;(\/?[a-z][\s\S]*?)&gt;/gi, (match) =>
    match.replace(/=/g, "&#61;")
  );
}

function resolveKatexEngine(override) {
  if (override === false || override === null) return null;
  if (override && typeof override.renderToString === "function") return override;
  if (typeof globalThis !== "undefined") {
    if (Object.prototype.hasOwnProperty.call(globalThis, "katex")) {
      const g = globalThis.katex;
      return g && typeof g.renderToString === "function" ? g : null;
    }
  }
  if (katexVendor && typeof katexVendor.renderToString === "function") {
    return katexVendor;
  }
  return null;
}

export function renderKatex(tex, displayMode = false, opts = {}) {
  const cleanTex = String(tex ?? "").trim();
  if (!cleanTex) return "";

  const engine = resolveKatexEngine(opts?.katex);
  const customEngine =
    opts?.katex !== undefined ||
    (typeof globalThis !== "undefined" && Object.prototype.hasOwnProperty.call(globalThis, "katex"));
  const key = (displayMode ? "D:" : "I:") + cleanTex;

  if (!customEngine) {
    const hit = mathRenderCache.get(key);
    if (hit !== undefined) return hit;
  }

  let html = "";
  if (engine) {
    try {
      html = engine.renderToString(cleanTex, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        strict: "ignore",
        trust: false,
        maxExpand: 1000,
        errorColor: "#f87171",
      });
      // Defense-in-depth inside KaTeX MathML <annotation> literal source text
      html = html.replace(
        /(<annotation\b[^>]*>)([\s\S]*?)(<\/annotation>)/gi,
        (_, open, body, close) => open + neutralizeEscapedHtmlAttrs(body) + close
      );
    } catch {
      html = '<code class="md-math-fallback">' + neutralizeEscapedHtmlAttrs(escapeHtml(cleanTex)) + "</code>";
    }
  } else {
    html = '<code class="md-math-fallback">' + neutralizeEscapedHtmlAttrs(escapeHtml(cleanTex)) + "</code>";
  }

  if (!customEngine) {
    if (mathRenderCache.size >= MATH_CACHE_MAX) {
      mathRenderCache.clear();
    }
    mathRenderCache.set(key, html);
  }
  return html;
}

function buildDisplayMathHtml(tex, { lang, katex } = {}) {
  const cleanTex = String(tex ?? "").trim();
  if (!cleanTex) return "";
  const rendered = renderKatex(cleanTex, true, { katex });
  const encoded = encodeURIComponent(cleanTex);
  const copyTitle = escapeHtml(tr("chat.copyLatex", "Copy LaTeX source", "复制 LaTeX 源码", lang));
  return (
    '<div class="md-math-block">' +
    '<div class="md-math-scroll">' +
    rendered +
    "</div>" +
    '<button type="button" class="math-copy-btn" data-copy="' +
    encoded +
    '" data-copy-latex="1" title="' +
    copyTitle +
    '" aria-label="' +
    copyTitle +
    '">LaTeX</button>' +
    "</div>"
  );
}

function isLikelyInlineMath(inner, afterChar) {
  if (!inner || !inner.trim()) return false;
  if (inner.includes("\u0001T") || inner.includes("\u0000")) return false;
  // Guard shell/identifier suffixes like $HOME/$USER or ${A}/${B}
  if (/[A-Za-z0-9_{]/.test(afterChar || "")) return false;
  // Guard shell variable path interpolation like ${HOME}/bin or $HOME/
  if (/^\{?[A-Z_][A-Z0-9_]*\}?[/:\\]/.test(inner)) return false;
  // Guard currency ranges like "$100 to $200" or "$5.2M and $8.1M"
  if (/^\d[\d.,]*(?:\s*(?:[kKmMbBtT%]|USD|HKD|CNY|RMB|EUR|GBP|JPY))?\s+[a-zA-Z\u4e00-\u9fff]/.test(inner)) {
    return false;
  }
  // Guard prose spanning two currency values e.g. "$50/mo, $100"
  if (/^\d[\d.,]*\s*\/(?:mo|yr|year|month|day|hr|hour|user|seat)\b/i.test(inner)) {
    return false;
  }
  return true;
}

function replaceInlineMathTokens(str, stash, { katex } = {}) {
  if (!str || (!str.includes("$") && !str.includes("\\("))) return str;

  // 1. Explicit \(...\) inline math
  let s = str.replace(/(?<!\\)\\\(([^\n]+?)(?<!\\)\\\)/g, (full, inner) => {
    if (!inner || !inner.trim() || inner.includes("\u0001T")) return full;
    return stash('<span class="md-math-inline">' + renderKatex(inner, false, { katex }) + "</span>");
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
    // Guard identifier-attached $ like foo$bar$baz
    if (i > 0 && /[A-Za-z0-9_]/.test(s[i - 1])) {
      out += "$";
      i += 1;
      continue;
    }
    // Opening $ cannot be followed by whitespace or newline
    const nextCh = s[i + 1] || "";
    if (!nextCh || /\s/.test(nextCh)) {
      out += "$";
      i += 1;
      continue;
    }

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
        if (/\s/.test(prevCh)) break;
      }
      j += 1;
    }

    if (foundClose > i + 1) {
      const inner = s.slice(i + 1, foundClose);
      out += stash('<span class="md-math-inline">' + renderKatex(inner, false, { katex }) + "</span>");
      i = foundClose + 1;
    } else {
      out += "$";
      i += 1;
    }
  }
  return out;
}

function buildImageFigureHtml({ alt = "", title = "", resolved, inline = false, lang } = {}) {
  const displayAlt = String(alt || "").trim();
  const displayCaption = String(title || displayAlt || "").trim();
  const defaultImgName = tr("chat.imageDefault", "Image", "图像", lang);
  const inlineImgLabel = tr("chat.inlineImage", "Inline image", "内联图像", lang);
  const fallbackName =
    displayCaption ||
    (resolved.sourcePath ? resolved.sourcePath.split(/[\\/]/).pop() : "") ||
    (resolved.isDataUrl ? inlineImgLabel : resolved.src);

  const srcAttr = escapeHtml(resolved.src);
  const altAttr = escapeHtml(displayAlt || fallbackName || defaultImgName);
  const sourceAttr = resolved.sourcePath
    ? ' data-lightbox-source="' + escapeHtml(resolved.sourcePath) + '"'
    : "";
  const retryLabel = escapeHtml(tr("chat.imageRetry", "Retry", "重试", lang));
  const copyPathLabel = escapeHtml(tr("chat.copyPath", "Copy path", "复制路径", lang));
  const openRawLabel = escapeHtml(tr("chat.openRawLink", "Open link ↗", "打开原链接 ↗", lang));
  const loadFailedNote = escapeHtml(
    tr("chat.imageLoadFailed", "Image could not be loaded or file was moved", "图像无法加载或文件已移动", lang)
  );
  const inlineFailedNote = escapeHtml(
    tr("chat.imageLoadFailedShort", "failed to load", "加载失败", lang)
  );

  const copyBtnHtml = resolved.sourcePath
    ? '<button type="button" class="md-img-fallback-btn" data-copy-path="' +
      escapeHtml(resolved.sourcePath) +
      '">' +
      copyPathLabel +
      "</button>"
    : !resolved.isDataUrl
    ? '<a class="md-img-fallback-btn" href="' +
      srcAttr +
      '" target="_blank" rel="noopener noreferrer">' +
      openRawLabel +
      "</a>"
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
      '" loading="lazy" decoding="async">' +
      '<span class="md-inline-img-err hidden" hidden>🖼️ ' +
      escapeHtml(fallbackName) +
      " (" +
      inlineFailedNote +
      ")</span>" +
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
    '" loading="lazy" decoding="async">' +
    '<div class="md-img-fallback hidden" hidden>' +
    '<span class="md-img-fallback-icon" aria-hidden="true">🖼️</span>' +
    '<span class="md-img-fallback-name">' +
    escapeHtml(fallbackName) +
    "</span>" +
    '<span class="md-img-fallback-note">' +
    loadFailedNote +
    "</span>" +
    '<div class="md-img-fallback-actions">' +
    '<button type="button" class="md-img-fallback-btn" data-img-retry="1">' +
    retryLabel +
    "</button>" +
    copyBtnHtml +
    "</div>" +
    "</div>" +
    "</div>" +
    (displayCaption
      ? '<figcaption class="md-figcaption">' + escapeHtml(displayCaption) + "</figcaption>"
      : "") +
    "</figure>"
  );
}

export function renderMessageImages(images, { compact = false, cwd = "", harness = "", lang } = {}) {
  if (!Array.isArray(images) || images.length === 0) return "";
  const defaultImgName = tr("chat.imageDefault", "Image", "图像", lang);
  const retryLabel = escapeHtml(tr("chat.imageRetry", "Retry", "重试", lang));
  const copyPathLabel = escapeHtml(tr("chat.copyPath", "Copy path", "复制路径", lang));
  const loadFailedNote = escapeHtml(
    tr("chat.imageLoadFailed", "Image could not be loaded or file was moved", "图像无法加载或文件已移动", lang)
  );
  const cards = [];

  for (const img of images) {
    if (!img || typeof img !== "object") continue;
    const rawUrl = img.url || img.src || img.path || "";
    const resolved = resolveImageUrl(rawUrl, { cwd, harness });
    if (!resolved) continue;
    const sourcePath = img.sourcePath || resolved.sourcePath || "";
    const alt = String(
      img.alt || img.caption || (sourcePath ? sourcePath.split(/[\\/]/).pop() : "") || defaultImgName
    ).trim();
    const caption = String(img.caption || img.alt || "").trim();
    const srcAttr = escapeHtml(resolved.src);
    const altAttr = escapeHtml(alt);
    const sourceAttr = sourcePath ? ' data-lightbox-source="' + escapeHtml(sourcePath) + '"' : "";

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
        '" loading="lazy" decoding="async">' +
        '<div class="md-img-fallback hidden" hidden>' +
        '<span class="md-img-fallback-icon" aria-hidden="true">🖼️</span>' +
        '<span class="md-img-fallback-name">' +
        escapeHtml(alt) +
        "</span>" +
        '<span class="md-img-fallback-note">' +
        loadFailedNote +
        "</span>" +
        '<div class="md-img-fallback-actions">' +
        '<button type="button" class="md-img-fallback-btn" data-img-retry="1">' +
        retryLabel +
        "</button>" +
        (sourcePath
          ? '<button type="button" class="md-img-fallback-btn" data-copy-path="' +
            escapeHtml(sourcePath) +
            '">' +
            copyPathLabel +
            "</button>"
          : "") +
        "</div>" +
        "</div>" +
        "</div>" +
        (caption && !compact
          ? '<figcaption class="msg-media-cap">' + escapeHtml(caption) + "</figcaption>"
          : "") +
        "</figure>"
    );
  }

  if (!cards.length) return "";
  const singleCls = cards.length === 1 && !compact ? " is-single" : "";
  const compactCls = compact ? " is-compact" : "";
  return '<div class="msg-media-grid' + singleCls + compactCls + '">' + cards.join("") + "</div>";
}

export const renderMessageImagesHtml = renderMessageImages;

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

export function splitTableRowSafe(rowStr) {
  const trimmed = String(rowStr || "").trim().replace(/^\|/, "").replace(/\|$/, "");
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

function buildMermaidBlockHtml(code, closed = true, lang) {
  const raw = String(code ?? "").replace(/\n$/, "");
  const encoded = encodeURIComponent(raw);
  const streamingAttr = closed ? "0" : "1";
  const labelText = escapeHtml(tr("chat.mermaidTitle", "Mermaid Diagram", "Mermaid 图表", lang));
  const statusText = escapeHtml(
    closed
      ? tr("chat.mermaidRendering", "Rendering Mermaid diagram…", "正在渲染 Mermaid 图表…", lang)
      : tr("chat.mermaidStreaming", "Generating Mermaid diagram…", "正在生成 Mermaid 图表…", lang)
  );
  const zoomLabel = escapeHtml(tr("chat.mermaidZoom", "Zoom", "放大", lang));
  const zoomTitle = escapeHtml(
    tr("chat.mermaidZoomTitle", "Inspect diagram in lightbox", "全屏放大查看图表", lang)
  );
  const downloadLabel = escapeHtml(tr("chat.mermaidDownload", "SVG", "下载 SVG", lang));
  const downloadTitle = escapeHtml(
    tr("chat.mermaidDownloadTitle", "Download SVG diagram", "下载 SVG 图表", lang)
  );
  const toggleTitle = escapeHtml(
    tr("chat.mermaidToggleTitle", "Toggle diagram / source", "切换图表 / 源码", lang)
  );
  const sourceLabel = escapeHtml(tr("chat.mermaidSource", "Source", "源码", lang));
  const chartLabel = escapeHtml(tr("chat.mermaidChart", "Diagram", "图表", lang));
  const copyLabel = escapeHtml(t("chat.copyCode", null, lang));

  return (
    '<div class="md-mermaid-block" data-mermaid-code="' +
    encoded +
    '" data-mermaid-streaming="' +
    streamingAttr +
    '" data-mermaid-state="' +
    (closed ? "pending" : "streaming") +
    '" data-lightbox-type="mermaid" data-lightbox-alt="' +
    labelText +
    '" data-lightbox-download="mermaid-diagram.svg">' +
    '<div class="mermaid-head">' +
    '<span class="mermaid-label">' +
    labelText +
    "</span>" +
    '<div class="mermaid-actions">' +
    '<button type="button" class="mermaid-btn hidden" hidden data-mermaid-zoom="1" data-lightbox-type="mermaid" data-lightbox-download="mermaid-diagram.svg" title="' +
    zoomTitle +
    '">' +
    zoomLabel +
    "</button>" +
    '<button type="button" class="mermaid-btn hidden" hidden data-mermaid-download="1" data-lightbox-download="mermaid-diagram.svg" title="' +
    downloadTitle +
    '">' +
    downloadLabel +
    "</button>" +
    '<button type="button" class="mermaid-btn" data-mermaid-toggle="1" data-label-source="' +
    sourceLabel +
    '" data-label-chart="' +
    chartLabel +
    '" title="' +
    toggleTitle +
    '">' +
    (closed ? sourceLabel : chartLabel) +
    "</button>" +
    '<button type="button" class="md-copy-btn code-copy" data-copy-code="1" data-copy="' +
    encoded +
    '">' +
    copyLabel +
    "</button>" +
    "</div></div>" +
    '<div class="mermaid-stage"><div class="mermaid-status">' +
    statusText +
    "</div></div>" +
    '<pre class="mermaid-src' +
    (closed ? " hidden" : "") +
    '"' +
    (closed ? " hidden" : "") +
    "><code>" +
    escapeHtml(raw) +
    "</code></pre>" +
    "</div>"
  );
}

function getActiveMermaidTheme() {
  if (typeof document === "undefined") return "dark";
  return document.documentElement?.getAttribute("data-theme") === "light" ? "default" : "dark";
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
      existing.addEventListener(
        "error",
        () => {
          mermaidLoadPromise = null;
          reject(new Error("Failed to load Mermaid vendor script"));
        },
        { once: true }
      );
      return;
    }
    const script = document.createElement("script");
    script.src = MERMAID_SCRIPT_URL;
    script.async = true;
    script.dataset.mermaidVendor = "1";
    script.onload = () => {
      if (window.mermaid && typeof window.mermaid.render === "function") {
        resolve(window.mermaid);
      } else {
        mermaidLoadPromise = null;
        reject(new Error("Mermaid global failed to initialize"));
      }
    };
    script.onerror = () => {
      mermaidLoadPromise = null;
      script.remove();
      reject(new Error("Failed to load Mermaid vendor script"));
    };
    document.head.appendChild(script);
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
  setElementHidden(blockEl.querySelector("[data-mermaid-zoom]"), false);
  setElementHidden(blockEl.querySelector("[data-mermaid-download]"), false);
  if (blockEl.dataset.mermaidShowSrc !== "1") {
    setElementHidden(stage, false);
    setElementHidden(blockEl.querySelector(".mermaid-src"), true);
  }
}

export async function hydrateMermaidBlocks(rootEl, { forceTheme = false, lang } = {}) {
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
  } catch {
    const loadErr = escapeHtml(
      tr(
        "chat.mermaidLoadError",
        "Mermaid renderer failed to load; showing source instead.",
        "Mermaid 渲染引擎加载失败，已显示源码。",
        lang
      )
    );
    for (const { el } of pending) {
      const stage = el.querySelector(".mermaid-stage");
      if (stage) {
        stage.innerHTML = '<div class="mermaid-error">' + loadErr + "</div>";
      }
      setElementHidden(el.querySelector(".mermaid-src"), false);
      setElementHidden(el.querySelector("[data-mermaid-zoom]"), true);
      setElementHidden(el.querySelector("[data-mermaid-download]"), true);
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
      const uid = "hh_mmd_" + ++mermaidRenderSeq + "_" + Date.now().toString(36);
      try {
        const rendered = await mermaid.render(uid, item.code);
        const svg = typeof rendered === "string" ? rendered : rendered?.svg || "";
        if (!svg) throw new Error("Empty Mermaid SVG output");
        if (mermaidSvgCache.size >= MERMAID_CACHE_MAX) mermaidSvgCache.clear();
        mermaidSvgCache.set(liveKey, svg);
        if (item.el.isConnected) {
          applyRenderedSvgToBlock(item.el, svg, liveTheme);
        }
      } catch (err) {
        document.getElementById("d" + uid)?.remove();
        document.getElementById(uid)?.remove();
        if (item.el.isConnected) {
          const stage = item.el.querySelector(".mermaid-stage");
          const msg = String(err?.message || err || "Syntax error").split("\n")[0].slice(0, 140);
          const prefix = escapeHtml(
            tr(
              "chat.mermaidSyntaxError",
              "Mermaid syntax could not be rendered (source preserved): ",
              "Mermaid 语法暂无法渲染（已保留源码）：",
              lang
            )
          );
          if (stage) {
            stage.innerHTML = '<div class="mermaid-error">' + prefix + escapeHtml(msg) + "</div>";
          }
          setElementHidden(item.el.querySelector(".mermaid-src"), false);
          setElementHidden(item.el.querySelector("[data-mermaid-zoom]"), true);
          setElementHidden(item.el.querySelector("[data-mermaid-download]"), true);
          item.el.dataset.mermaidState = "error";
        }
      }
    });
  }
  await mermaidRenderQueue;
}

export function rehydrateMermaidForTheme(rootEl, opts = {}) {
  return hydrateMermaidBlocks(
    rootEl || (typeof document !== "undefined" ? document : null),
    { ...opts, forceTheme: true }
  );
}

function renderDiffLines(codeText) {
  return String(codeText ?? "")
    .split("\n")
    .map((line) => {
      const escaped = escapeHtml(line);
      if (
        line.startsWith("+++") ||
        line.startsWith("---") ||
        line.startsWith("diff --git ") ||
        line.startsWith("index ")
      ) {
        return '<span class="md-diff-meta">' + escaped + "</span>";
      }
      if (line.startsWith("@@")) {
        return '<span class="md-diff-hunk">' + escaped + "</span>";
      }
      if (line.startsWith("+")) {
        return '<span class="md-diff-add">' + escaped + "</span>";
      }
      if (line.startsWith("-")) {
        return '<span class="md-diff-del">' + escaped + "</span>";
      }
      return '<span class="md-diff-ctx">' + escaped + "</span>";
    })
    .join("\n");
}

function buildCodeBlockHtml(codeLang, rawCode, { closed = true, lang } = {}) {
  const safeLang = String(codeLang || "").trim();
  const langLower = safeLang.toLowerCase();
  const isDiff = langLower === "diff" || langLower === "patch";
  const codeBody = isDiff ? renderDiffLines(rawCode) : escapeHtml(rawCode);
  const encoded = encodeURIComponent(rawCode);
  const copyLabel = escapeHtml(t("chat.copyCode", null, lang));
  const langBadge =
    '<span class="md-code-lang">' + escapeHtml(safeLang || "text") + "</span>";
  const streamingAttr = closed ? "" : ' data-code-streaming="1"';

  return (
    '<div class="md-code-block" data-lang="' +
    escapeHtml(langLower || "text") +
    '"' +
    streamingAttr +
    ">" +
    '<div class="md-code-head">' +
    langBadge +
    '<button type="button" class="md-copy-btn" data-copy-code="1" data-copy="' +
    encoded +
    '">' +
    copyLabel +
    "</button>" +
    "</div>" +
    '<pre class="md-pre' +
    (isDiff ? " is-diff" : "") +
    '"><code>' +
    codeBody +
    "</code></pre>" +
    "</div>"
  );
}

function extractFencedBlocks(src, onBlock) {
  const lines = src.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const openMatch =
      line.match(/^\s*(`{3,})[ \t]*([a-zA-Z0-9_+.-]*)[^`\n]*$/) ||
      line.match(/^\s*(~{3,})[ \t]*([a-zA-Z0-9_+.-]*)[^\n]*$/);
    if (!openMatch) {
      out.push(line);
      i += 1;
      continue;
    }

    const fenceChar = openMatch[1][0];
    const fenceLen = openMatch[1].length;
    const rawLang = openMatch[2] || "";
    const closeRe = new RegExp("^\\s*" + fenceChar + "{" + fenceLen + ",}[ \\t]*$");
    const codeLines = [];
    let closed = false;
    i += 1;

    while (i < lines.length) {
      if (closeRe.test(lines[i])) {
        closed = true;
        i += 1;
        break;
      }
      codeLines.push(lines[i]);
      i += 1;
    }
    out.push(onBlock(rawLang, codeLines.join("\n"), closed));
  }

  return out.join("\n");
}

function renderLocalFilePill({ rawLabel, labelHtml, target, ctx, lang }) {
  const { copyPath, displayTarget, lineBadge } = normalizeLocalTarget(target);
  const copyMiniLabel = escapeHtml(t("chat.copyCode", null, lang));
  const copyPathTitle = escapeHtml(
    tr("chat.copyLocalPath", "Copy local path", "复制本地路径", lang)
  );
  const previewTitle = escapeHtml(
    tr("chat.previewImage", "Preview image", "点击预览图像", lang)
  );

  if (isImageFileTarget(copyPath)) {
    const resolved = resolveImageUrl(copyPath, ctx);
    if (resolved) {
      return (
        '<span class="file-link-pill is-image-link" role="button" tabindex="0" data-lightbox-src="' +
        escapeHtml(resolved.src) +
        '" data-lightbox-alt="' +
        escapeHtml(String(rawLabel || copyPath)) +
        '" data-lightbox-source="' +
        escapeHtml(copyPath) +
        '" title="' +
        previewTitle +
        ": " +
        escapeHtml(displayTarget) +
        '">' +
        '<span class="fl-icon" aria-hidden="true">🖼️</span>' +
        labelHtml +
        '<button type="button" class="fl-copy-mini" data-copy-path="' +
        escapeHtml(copyPath) +
        '" title="' +
        copyPathTitle +
        '">' +
        copyMiniLabel +
        "</button></span>"
      );
    }
  }

  const showBadge =
    lineBadge && !String(rawLabel || "").endsWith(lineBadge)
      ? '<span class="fl-line">' + escapeHtml(lineBadge) + "</span>"
      : "";

  return (
    '<span class="file-link-pill" role="button" tabindex="0" data-copy-path="' +
    escapeHtml(copyPath) +
    '" title="' +
    copyPathTitle +
    ": " +
    escapeHtml(displayTarget) +
    '">' +
    '<span class="fl-icon" aria-hidden="true">📁</span>' +
    labelHtml +
    showBadge +
    "</span>"
  );
}

export function renderMarkdown(markdownText, ctx = {}) {
  const { lang, katex } = ctx || {};
  let src = stripRawProtocolNoise(markdownText);
  if (!src) return "";

  let frontmatterHtml = "";
  const fmMatch = src.match(/^---\n([a-zA-Z0-9_-]+:[ \t]*[\s\S]{1,1400}?)\n---(?:\n|$)/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split("\n");
    const validYaml = fmLines.every(
      (l) => !l.trim() || /^\s+/.test(l) || /^[a-zA-Z0-9_-]+\s*:/.test(l)
    );
    if (validYaml) {
      const pairs = [];
      for (const l of fmLines) {
        const kv = l.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
        if (
          kv &&
          !/^[>|]-?$/.test(kv[2].trim()) &&
          (kv[1] === "name" || kv[1] === "version" || kv[1] === "title")
        ) {
          pairs.push(
            "<span>" +
              escapeHtml(kv[1]) +
              ": <strong>" +
              escapeHtml(kv[2].trim().replace(/^['"]|['"]$/g, "")) +
              "</strong></span>"
          );
        }
      }
      if (pairs.length) {
        frontmatterHtml = '<div class="md-frontmatter">' + pairs.join(" · ") + "</div>";
      }
      src = src.slice(fmMatch[0].length);
    }
  }

  const codeBlocks = [];
  const mathBlocks = [];
  const mermaidBlocks = [];
  const htmlBlocks = [];

  const stashMathBlock = (tex) => {
    const idx = mathBlocks.length;
    mathBlocks.push(buildDisplayMathHtml(tex, { lang, katex }));
    return "\n\u0000MATHBLOCK_" + idx + "\u0000\n";
  };

  let withPlaceholders = extractFencedBlocks(src, (rawLang, rawCode, closed) => {
    const fenceLang = String(rawLang || "").trim();
    const langLower = fenceLang.toLowerCase();
    const code = String(rawCode || "").replace(/\n$/, "");
    if (langLower === "mermaid" || langLower === "mmd") {
      const idx = mermaidBlocks.length;
      mermaidBlocks.push(buildMermaidBlockHtml(code, closed, lang));
      return "\n\u0000MERMAIDBLOCK_" + idx + "\u0000\n";
    }
    if (
      langLower === "math" ||
      ((langLower === "latex" || langLower === "tex") &&
        !/\\(?:documentclass|usepackage|begin\{document\})/.test(code))
    ) {
      return stashMathBlock(code);
    }
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: fenceLang, code, closed });
    return "\n\u0000CODEBLOCK_" + idx + "\u0000\n";
  });

  // Protect inline code spans briefly so $$ inside inline `code` is never grabbed as display math.
  const preInlineCode = [];
  withPlaceholders = withPlaceholders.replace(/``([^\n]+?)``|`([^`\n]+?)`/g, (m) => {
    const id = "\u0002IC_" + preInlineCode.length + "\u0002";
    preInlineCode.push(m);
    return id;
  });

  // 1) $$ ... $$ display math
  withPlaceholders = withPlaceholders.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (full, tex) => {
    const trimmed = String(tex || "").trim();
    if (!trimmed) return full;
    return stashMathBlock(trimmed);
  });

  // 2) \[ ... \] display math (guard escaped markdown checkbox/link like \[x\] or \[foo\](url))
  withPlaceholders = withPlaceholders.replace(
    /(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\](?!\()/g,
    (full, tex) => {
      const trimmed = String(tex || "").trim();
      if (!trimmed || /^[xX ]$/.test(trimmed)) return full;
      if (!/[\\^_{}=+\-/*<>|()]/.test(trimmed) && !trimmed.includes("\n")) return full;
      return stashMathBlock(trimmed);
    }
  );

  // 3) Standalone \begin{equation|align|cases|matrix|...}...\end{...}
  withPlaceholders = withPlaceholders.replace(MATH_ENV_RE, (full) => stashMathBlock(full));

  if (preInlineCode.length) {
    withPlaceholders = withPlaceholders.replace(
      /\u0002IC_(\d+)\u0002/g,
      (_, idx) => preInlineCode[Number(idx)] ?? ""
    );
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

    s = s.replace(/``([^\n]+?)``|`([^`\n]+?)`/g, (_, c2, c1) =>
      stash("<code>" + neutralizeEscapedHtmlAttrs(escapeHtml(c2 ?? c1)) + "</code>")
    );
    s = s.replace(/<code\s*>([\s\S]*?)<\/code>/gi, (_, inner) =>
      stash("<code>" + neutralizeEscapedHtmlAttrs(escapeHtml(inner)) + "</code>")
    );

    if (!opts.insideLink) {
      // Markdown images ![alt](target "title") BEFORE standard links
      const renderInlineImage = (rawAlt, rawTarget, rawTitle = "") => {
        const resolved = resolveImageUrl(rawTarget, ctx);
        if (!resolved) {
          return rawAlt ? stash("<span>" + escapeHtml(rawAlt) + "</span>") : "";
        }
        return stash(
          buildImageFigureHtml({ alt: rawAlt, title: rawTitle, resolved, inline: true, lang })
        );
      };

      s = s.replace(
        /!\[([^\]]*)\]\(\s*<([^>\n]+)>\s*(?:"([^"]*)"\s*)?\)/g,
        (_, alt, tgt, ttl) => renderInlineImage(alt, tgt, ttl || "")
      );
      s = s.replace(
        /!\[([^\]]*)\]\(\s*([^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\s*(?:"([^"]*)"\s*)?\)/g,
        (_, alt, tgt, ttl) => renderInlineImage(alt, tgt, ttl || "")
      );

      const renderLink = (rawLabel, rawTarget) => {
        const target = String(rawTarget || "").trim();
        const labelHtml = fmtInline(rawLabel, { insideLink: true, tokens: inlineTokens });
        if (isLocalFsPath(target)) {
          return stash(renderLocalFilePill({ rawLabel, labelHtml, target, ctx, lang }));
        }
        const safe = sanitizeUrl(target);
        if (!safe) {
          return stash(labelHtml);
        }
        const isExternal = /^https?:\/\//i.test(safe);
        const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
        return stash('<a href="' + escapeHtml(safe) + '"' + attrs + ">" + labelHtml + "</a>");
      };

      s = s.replace(/\[([^\]]+)\]\(\s*<([^>\n]+)>\s*(?:"[^"]*"\s*)?\)/g, (_, lbl, tgt) =>
        renderLink(lbl, tgt)
      );
      s = s.replace(
        /\[([^\]]+)\]\(\s*([^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\s*(?:"[^"]*"\s*)?\)/g,
        (_, lbl, tgt) => renderLink(lbl, tgt)
      );

      s = s.replace(/<(https?:\/\/[^>\s]+)>/gi, (_, url) => {
        const safe = sanitizeUrl(url);
        if (!safe) return escapeHtml(url);
        return stash(
          '<a href="' +
            escapeHtml(safe) +
            '" target="_blank" rel="noopener noreferrer">' +
            escapeHtml(safe) +
            "</a>"
        );
      });

      s = s.replace(ANGLE_LOCAL_PATH_RE, (_, localPath) => {
        const { copyPath } = normalizeLocalTarget(localPath);
        const segs = copyPath.split(/[\\/]/).filter(Boolean);
        const shortLabel = segs[segs.length - 1] || copyPath;
        return stash(
          renderLocalFilePill({
            rawLabel: shortLabel,
            labelHtml: escapeHtml(shortLabel),
            target: localPath,
            ctx,
            lang,
          })
        );
      });
    }

    // Inline math BEFORE HTML escaping & emphasis regexes so *, _, <, > inside formulas stay intact
    s = replaceInlineMathTokens(s, stash, { katex });

    s = s.replace(/<br\s*\/?>/gi, () => stash("<br>"));

    // Allow strictly bare safe inline tags with NO attributes
    for (let pass = 0; pass < 3; pass += 1) {
      const prev = s;
      s = s.replace(
        /<(b|strong|i|em|kbd|sub|sup|del|s|mark)\s*>((?:(?!<\1\b)[\s\S])*?)<\/\1>/gi,
        (_, rawTag, inner) => {
          const tag = rawTag.toLowerCase();
          return stash(
            "<" +
              tag +
              ">" +
              fmtInline(inner, { insideLink: opts.insideLink, tokens: inlineTokens }) +
              "</" +
              tag +
              ">"
          );
        }
      );
      if (s === prev) break;
    }

    s = escapeHtml(s);
    // Defense-in-depth: neutralize "=" inside escaped HTML-like tags so payloads like
    // <img src=x onerror=alert(1)> never emit "on...=" patterns while still rendering literally.
    s = neutralizeEscapedHtmlAttrs(s);

    s = s.replace(/\*\*\*([^\n*]+?)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^\n*]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^\w])__([^\n_]+?)__(?!\w)/g, "$1<strong>$2</strong>");
    s = s.replace(/~~([^\n~]+?)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^*\w])\*([^\s*](?:[^\n*]*?[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>");

    if (!opts.insideLink) {
      s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<>"')）\u0001]+)/g, (full, pre, rawUrl) => {
        const trailMatch = rawUrl.match(/^(.*?)([.,;:!?。，；：！？]+)$/);
        const cleanUrl = trailMatch ? trailMatch[1] : rawUrl;
        const trail = trailMatch ? trailMatch[2] : "";
        const safe = sanitizeUrl(cleanUrl.replace(/&amp;/g, "&"));
        if (!safe) return full;
        return (
          pre +
          stash(
            '<a href="' +
              escapeHtml(safe) +
              '" target="_blank" rel="noopener noreferrer">' +
              cleanUrl +
              "</a>"
          ) +
          trail
        );
      });
    }

    if (!opts.tokens) {
      for (let pass = 0; pass < 5 && s.includes("\u0001T"); pass += 1) {
        s = s.replace(/\u0001T(\d+)\u0001/g, (_, idx) => inlineTokens[Number(idx)] ?? "");
      }
    }
    return s;
  }

  function renderBlocks(blockSrc) {
    const lines = String(blockSrc || "").split("\n");
    const out = [];
    let listState = null;
    let tableBuf = [];
    let quoteBuf = [];
    let paraBuf = [];

    const flushPara = () => {
      if (!paraBuf.length) return;
      out.push('<p class="md-p">' + paraBuf.map((l) => fmtInline(l)).join("<br>") + "</p>");
      paraBuf = [];
    };

    const flushList = () => {
      if (!listState) return;
      out.push(listState === "ol" ? "</ol>" : "</ul>");
      listState = null;
    };

    const flushQuote = () => {
      if (!quoteBuf.length) return;
      const innerMd = quoteBuf.join("\n");
      quoteBuf = [];
      out.push('<blockquote class="md-quote">' + renderBlocks(innerMd) + "</blockquote>");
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
        const thHtml = headers
          .map(
            (h, idx) =>
              '<th style="text-align:' + (aligns[idx] || "left") + '">' + fmtInline(h) + "</th>"
          )
          .join("");
        const trHtml = rows
          .map(
            (r) =>
              "<tr>" +
              headers
                .map(
                  (_, idx) =>
                    '<td style="text-align:' +
                    (aligns[idx] || "left") +
                    '">' +
                    fmtInline(r[idx] ?? "") +
                    "</td>"
                )
                .join("") +
              "</tr>"
          )
          .join("");
        out.push(
          '<div class="md-table-wrap"><table class="md-table"><thead><tr>' +
            thHtml +
            "</tr></thead><tbody>" +
            trHtml +
            "</tbody></table></div>"
        );
      } else {
        for (const l of tableBuf) {
          out.push('<p class="md-p">' + fmtInline(l) + "</p>");
        }
      }
      tableBuf = [];
    };

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trimEnd();
      const trimmed = line.trim();

      const cbMatch = trimmed.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
      if (cbMatch) {
        flushPara();
        flushList();
        flushTable();
        flushQuote();
        const b = codeBlocks[Number(cbMatch[1])];
        if (b) out.push(buildCodeBlockHtml(b.lang, b.code, { closed: b.closed, lang }));
        continue;
      }

      const mbMatch = trimmed.match(/^\u0000MATHBLOCK_(\d+)\u0000$/);
      if (mbMatch) {
        flushPara();
        flushList();
        flushTable();
        flushQuote();
        out.push(mathBlocks[Number(mbMatch[1])] || "");
        continue;
      }

      const mmMatch = trimmed.match(/^\u0000MERMAIDBLOCK_(\d+)\u0000$/);
      if (mmMatch) {
        flushPara();
        flushList();
        flushTable();
        flushQuote();
        out.push(mermaidBlocks[Number(mmMatch[1])] || "");
        continue;
      }

      const hbMatch = trimmed.match(/^\u0000HTMLBLOCK_(\d+)\u0000$/);
      if (hbMatch) {
        flushPara();
        flushList();
        flushTable();
        flushQuote();
        out.push(htmlBlocks[Number(hbMatch[1])] || "");
        continue;
      }

      const qMatch = line.match(/^\s*>\s?(.*)$/);
      if (qMatch) {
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
        flushList();
        continue;
      }

      // Standalone markdown image line renders as a block <figure>
      const soloImg = isStandaloneMarkdownImageLine(trimmed);
      if (soloImg) {
        const resolved = resolveImageUrl(soloImg.target, ctx);
        if (resolved) {
          flushPara();
          flushList();
          out.push(
            buildImageFigureHtml({
              alt: soloImg.alt,
              title: soloImg.title,
              resolved,
              inline: false,
              lang,
            })
          );
          continue;
        }
      }

      if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) {
        flushPara();
        flushList();
        out.push('<hr class="md-hr">');
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (hMatch) {
        flushPara();
        flushList();
        const lvl = hMatch[1].length;
        out.push("<h" + lvl + ' class="md-h' + lvl + '">' + fmtInline(hMatch[2]) + "</h" + lvl + ">");
        continue;
      }

      const taskMatch = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
      if (taskMatch) {
        flushPara();
        if (listState !== "task") {
          flushList();
          out.push('<ul class="md-list md-task-list">');
          listState = "task";
        }
        const checked = taskMatch[1].toLowerCase() === "x";
        out.push(
          '<li class="md-task-item task-li' +
            (checked ? " is-done" : "") +
            '"><span class="md-task-box' +
            (checked ? " is-checked" : "") +
            '" aria-hidden="true">' +
            (checked ? "✓" : "") +
            "</span><span>" +
            fmtInline(taskMatch[2]) +
            "</span></li>"
        );
        continue;
      }

      const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
      if (ulMatch) {
        flushPara();
        if (listState !== "ul") {
          flushList();
          out.push('<ul class="md-list">');
          listState = "ul";
        }
        out.push("<li>" + fmtInline(ulMatch[1]) + "</li>");
        continue;
      }

      const olMatch = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
      if (olMatch) {
        flushPara();
        if (listState !== "ol") {
          flushList();
          const startAttr = olMatch[1] !== "1" ? ' start="' + escapeHtml(olMatch[1]) + '"' : "";
          out.push('<ol class="md-list"' + startAttr + ">");
          listState = "ol";
        }
        out.push("<li>" + fmtInline(olMatch[2]) + "</li>");
        continue;
      }

      flushList();
      paraBuf.push(line);
    }

    flushPara();
    flushList();
    flushTable();
    flushQuote();
    return out.join("");
  }

  // Safe <details><summary> blocks (only boolean open attribute allowed, up to 4 nested passes)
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
          '<details class="md-details"' +
            (isOpen ? " open" : "") +
            "><summary>" +
            sumHtml +
            '</summary><div class="md-details-body">' +
            bodyHtml +
            "</div></details>"
        );
        return "\n\u0000HTMLBLOCK_" + hIdx + "\u0000\n";
      }
    );
    if (withPlaceholders === prev) break;
  }

  const bodyHtml = frontmatterHtml + renderBlocks(withPlaceholders);
  if (!bodyHtml) return "";
  return '<div class="md-body">' + bodyHtml + "</div>";
}

export function renderUserMessageContent(rawText, images = [], ctx = {}) {
  const cleaned = stripRawProtocolNoise(rawText);
  const parts = [];
  if (cleaned) {
    const hasRichSyntax =
      cleaned.includes("$") ||
      cleaned.includes("\\(") ||
      cleaned.includes("\\[") ||
      cleaned.includes("\\begin{") ||
      cleaned.includes("![") ||
      cleaned.includes("```");
    if (hasRichSyntax) {
      parts.push('<div class="user-markdown-body">' + renderMarkdown(cleaned, ctx) + "</div>");
    } else {
      parts.push(
        '<div class="user-plain-text">' + neutralizeEscapedHtmlAttrs(escapeHtml(cleaned)) + "</div>"
      );
    }
  }
  const mediaHtml = renderMessageImages(images, ctx);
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
  s = s.replace(/!\[([^\]]*)\]\(\s*<[^>\n]+>\s*(?:"[^"]*"\s*)?\)/g, (_, alt) =>
    alt && alt.trim() ? "[Image: " + alt.trim() + "]" : "[Image]"
  );
  s = s.replace(/!\[([^\]]*)\]\(\s*[^\s)]+\s*(?:"[^"]*"\s*)?\)/g, (_, alt) =>
    alt && alt.trim() ? "[Image: " + alt.trim() + "]" : "[Image]"
  );
  s = s.replace(/\[([^\]]+)\]\(\s*<[^>\n]+>\s*(?:"[^"]*"\s*)?\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\(\s*[^\s)]+\s*(?:"[^"]*"\s*)?\)/g, "$1");
  s = s.replace(ANGLE_LOCAL_PATH_RE, (_, p) => {
    const segs = p.split(/[\\/]/).filter(Boolean);
    return segs[segs.length - 1] || p;
  });
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, " $1 ");
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, " $1 ");
  s = s.replace(/\\\(([^\n]+?)\\\)/g, "$1");
  s = s.replace(/(^|[^\\$])\$(?!\s|\$)([^\n$]+?)(?<!\s|\\)\$(?!\$|\d)/g, "$1$2");
  s = s.replace(
    /<\/?(?:b|strong|i|em|code|kbd|sub|sup|del|s|mark|details|summary|p|ul|ol|li|blockquote|hr)\s*\/?>/gi,
    ""
  );
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^\s*>\s?/gm, "");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/`([^`\n]+)`/g, "$1");
  s = s.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
}

export async function copyTextToClipboard(text) {
  const value = String(text ?? "");
  if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {}
  }
  if (typeof document !== "undefined") {
    const previousFocus = document.activeElement;
    const area = document.createElement("textarea");
    try {
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "0";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      document.body.appendChild(area);
      area.focus({ preventScroll: true });
      area.select();
      area.setSelectionRange(0, value.length);
      return Boolean(document.execCommand("copy"));
    } catch {
      return false;
    } finally {
      area.remove();
      previousFocus?.focus?.({ preventScroll: true });
    }
  }
  return false;
}

function downloadMermaidSvgFromBlock(block) {
  if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return;
  }
  const svg = block?.querySelector(".mermaid-stage svg");
  if (!svg) return;
  const serialized =
    typeof XMLSerializer !== "undefined"
      ? new XMLSerializer().serializeToString(svg)
      : svg.outerHTML;
  if (!serialized) return;
  const blob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = block.dataset.lightboxDownload || "mermaid-diagram.svg";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function flashCopyFeedback(btn, ok, originalLabel) {
  if (!btn) return;
  btn.textContent = ok ? t("chat.copied") : t("chat.copyFailed");
  btn.classList.toggle("is-copied", ok);
  setTimeout(() => {
    btn.textContent = originalLabel;
    btn.classList.remove("is-copied");
  }, 1600);
}

export function bindCodeCopyHandlers(container) {
  if (!container) return;

  if (typeof document !== "undefined" && container.querySelector?.(".md-mermaid-block")) {
    hydrateMermaidBlocks(container).catch(() => {});
  }

  if (container.dataset.copyBound === "1") return;
  container.dataset.copyBound = "1";

  // Image load-error fallback (capture phase because img error events do not bubble)
  container.addEventListener(
    "error",
    (event) => {
      const img = event.target;
      if (!img || img.tagName !== "IMG") return;
      const fig = img.closest(".md-figure, .msg-media-card, .md-inline-figure");
      if (!fig) return;
      fig.classList.add("is-error");
      setElementHidden(img, true);
      setElementHidden(fig.querySelector(".md-img-fallback, .md-inline-img-err"), false);
    },
    true
  );

  container.addEventListener("click", async (event) => {
    if (event.defaultPrevented) return;

    const mmdToggle = event.target.closest("[data-mermaid-toggle]");
    if (mmdToggle) {
      event.preventDefault();
      event.stopPropagation();
      const block = mmdToggle.closest(".md-mermaid-block");
      if (!block) return;
      const stage = block.querySelector(".mermaid-stage");
      const srcEl = block.querySelector(".mermaid-src");
      const showSrc = block.dataset.mermaidShowSrc !== "1";
      block.dataset.mermaidShowSrc = showSrc ? "1" : "0";
      setElementHidden(stage, showSrc);
      setElementHidden(srcEl, !showSrc);
      mmdToggle.textContent = showSrc
        ? mmdToggle.dataset.labelChart || tr("chat.mermaidChart", "Diagram", "图表")
        : mmdToggle.dataset.labelSource || tr("chat.mermaidSource", "Source", "源码");
      return;
    }

    const mmdDownload = event.target.closest("[data-mermaid-download]");
    if (mmdDownload) {
      event.preventDefault();
      event.stopPropagation();
      const block = mmdDownload.closest(".md-mermaid-block");
      downloadMermaidSvgFromBlock(block);
      return;
    }

    const retryBtn = event.target.closest("[data-img-retry]");
    if (retryBtn) {
      event.preventDefault();
      event.stopPropagation();
      const fig = retryBtn.closest(".md-figure, .msg-media-card, .md-inline-figure");
      const img = fig?.querySelector("img");
      if (fig && img) {
        fig.classList.remove("is-error");
        setElementHidden(fig.querySelector(".md-img-fallback, .md-inline-img-err"), true);
        setElementHidden(img, false);
        const baseSrc = fig.dataset.lightboxSrc || img.getAttribute("src") || "";
        if (baseSrc && !baseSrc.startsWith("data:")) {
          const sep = baseSrc.includes("?") ? "&" : "?";
          img.src = baseSrc + sep + "_r=" + Date.now();
        }
      }
      return;
    }

    const copyPathEl = event.target.closest("[data-copy-path]");
    if (copyPathEl) {
      event.preventDefault();
      event.stopPropagation();
      const targetPath = copyPathEl.dataset.copyPath || "";
      if (!targetPath) return;
      const ok = await copyTextToClipboard(targetPath);
      if (copyPathEl.tagName === "BUTTON") {
        const orig = copyPathEl.textContent || t("chat.copyCode");
        flashCopyFeedback(copyPathEl, ok, orig);
      } else {
        copyPathEl.classList.toggle("is-copied", ok);
        setTimeout(() => copyPathEl.classList.remove("is-copied"), 1400);
      }
      return;
    }

    const copyBtn = event.target.closest("[data-copy-code], .math-copy-btn[data-copy]");
    if (!copyBtn) return;
    event.preventDefault();
    event.stopPropagation();

    let textToCopy = "";
    if (copyBtn.dataset.copy) {
      try {
        textToCopy = decodeURIComponent(copyBtn.dataset.copy);
      } catch {
        textToCopy = copyBtn.dataset.copy;
      }
    } else {
      const block = copyBtn.closest(".md-code-block, .md-mermaid-block");
      const codeEl = block ? block.querySelector("pre code") : null;
      textToCopy = codeEl ? codeEl.textContent || "" : "";
    }
    if (!textToCopy) return;

    const ok = await copyTextToClipboard(textToCopy);
    const original = copyBtn.classList.contains("math-copy-btn") ? "LaTeX" : t("chat.copyCode");
    flashCopyFeedback(copyBtn, ok, original);
  });

  container.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const pill = event.target.closest('.file-link-pill[role="button"][data-copy-path]');
    if (!pill || event.target.closest("button")) return;
    event.preventDefault();
    pill.click();
  });
}

export const bindRichMediaHandlers = bindCodeCopyHandlers;
