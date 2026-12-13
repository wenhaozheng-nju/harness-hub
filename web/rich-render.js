// Zero-dependency XSS-safe GFM Markdown renderer for Harness Hub.
// Pure ESM: safe to import directly in Node.js tests and browser modules.

import { t } from "./i18n.js";

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escapeHtml(input) {
  return String(input ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function shortenHomePath(rawPath) {
  const value = String(rawPath || "").trim();
  if (!value) return "";
  return value
    .replace(/^\/(?:Users|home)\/[^/]+(?=(\/|$))/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=(\\|$))/, "~");
}

// Strict URL sanitizer: allows only http(s), mailto, fragment #, and safe root/relative paths.
// Explicitly blocks javascript:, vbscript:, data:text/html, data:image/svg+xml, etc.
export function sanitizeUrl(rawUrl, { allowImageData = false } = {}) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  const compact = raw.replace(/[\u0000-\u0020]+/g, "");
  const lower = compact.toLowerCase();

  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("file:")) {
    return "";
  }
  if (lower.startsWith("data:")) {
    if (allowImageData && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(compact)) {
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

function renderDiffLines(codeText) {
  return codeText
    .split("\n")
    .map((line) => {
      const escaped = escapeHtml(line);
      if (line.startsWith("+++") || line.startsWith("---")) {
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

function renderInline(rawText) {
  let text = escapeHtml(rawText);

  // Protect inline code spans first so Markdown markers inside code are untouched.
  const codeSpans = [];
  text = text.replace(/`([^`\n]+)`/g, (_, inner) => {
    const idx = codeSpans.length;
    codeSpans.push("<code>" + inner + "</code>");
    return "\u0000CODE" + idx + "\u0000";
  });

  // Defense-in-depth: neutralize "=" inside escaped HTML-like tag sequences so
  // raw inline payloads like <img src=x onerror=alert(1)> never emit "on...=" strings
  // while still rendering visibly identical literal text in browsers.
  text = text.replace(/&lt;(\/?[a-z][\s\S]*?)&gt;/gi, (match) => match.replace(/=/g, "&#61;"));

  // Safe images: ![alt](url)
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt, url) => {
    const safe = sanitizeUrl(url.replace(/&amp;/g, "&"), { allowImageData: true });
    if (!safe) return alt ? "<span>" + alt + "</span>" : "";
    return '<img class="md-img" src="' + escapeHtml(safe) + '" alt="' + alt + '" loading="lazy" decoding="async">';
  });

  // Safe links: [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, label, url) => {
    const safe = sanitizeUrl(url.replace(/&amp;/g, "&"));
    if (!safe) return label;
    const isExternal = /^https?:\/\//i.test(safe);
    const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
    return '<a href="' + escapeHtml(safe) + '"' + attrs + ">" + label + "</a>";
  });

  // Auto-link bare https:// or http:// URLs outside existing tags.
  text = text.replace(/(^|[\s(])(https?:\/\/[^\s<)"']+)/g, (match, prefix, url) => {
    const safe = sanitizeUrl(url.replace(/&amp;/g, "&"));
    if (!safe) return match;
    return prefix + '<a href="' + escapeHtml(safe) + '" target="_blank" rel="noopener noreferrer">' + url + "</a>";
  });

  // Bold, italic, strikethrough.
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  text = text.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");

  // Restore inline code spans.
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || "");
  return text;
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function parseTableAlignments(sepLine) {
  return splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

export function renderMarkdown(markdownText, { lang } = {}) {
  const source = String(markdownText ?? "").replace(/\r\n?/g, "\n");
  if (!source.trim()) return "";

  const lines = source.split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code blocks (``` or ~~~)
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([\w.+-]*)/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const fenceChar = marker[0];
      const fenceLen = marker.length;
      const codeLang = (fenceMatch[2] || "").trim().toLowerCase();
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const closeRe = new RegExp("^\\s*" + fenceChar + "{" + fenceLen + ",}\\s*$");
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const rawCode = codeLines.join("\n");
      const isDiff = codeLang === "diff" || codeLang === "patch";
      const codeBody = isDiff ? renderDiffLines(rawCode) : escapeHtml(rawCode);
      const copyLabel = escapeHtml(t("chat.copyCode", null, lang));
      const langBadge = codeLang ? '<span class="md-code-lang">' + escapeHtml(codeLang) + "</span>" : '<span class="md-code-lang">text</span>';
      blocks.push(
        '<div class="md-code-block">' +
          '<div class="md-code-head">' +
            langBadge +
            '<button type="button" class="md-copy-btn" data-copy-code="1">' + copyLabel + "</button>" +
          "</div>" +
          '<pre class="md-pre' + (isDiff ? " is-diff" : "") + '"><code>' + codeBody + "</code></pre>" +
        "</div>"
      );
      continue;
    }

    // ATX Headings (# .. ######)
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push("<h" + level + ' class="md-h' + level + '">' + renderInline(headingMatch[2]) + "</h" + level + ">");
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push('<hr class="md-hr">');
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push('<blockquote class="md-quote">' + renderMarkdown(quoteLines.join("\n"), { lang }) + "</blockquote>");
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead =
        "<thead><tr>" +
        headers
          .map((cell, idx) => '<th style="text-align:' + (aligns[idx] || "left") + '">' + renderInline(cell) + "</th>")
          .join("") +
        "</tr></thead>";
      const tbody =
        "<tbody>" +
        rows
          .map(
            (row) =>
              "<tr>" +
              headers
                .map((_, idx) => '<td style="text-align:' + (aligns[idx] || "left") + '">' + renderInline(row[idx] ?? "") + "</td>")
                .join("") +
              "</tr>"
          )
          .join("") +
        "</tbody>";
      blocks.push('<div class="md-table-wrap"><table class="md-table">' + thead + tbody + "</table></div>");
      continue;
    }

    // Unordered or task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, "");
        const taskMatch = content.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === "x";
          items.push(
            '<li class="md-task-item">' +
              '<span class="md-task-box' + (checked ? " is-checked" : "") + '" aria-hidden="true">' + (checked ? "✓" : "") + "</span>" +
              "<span>" + renderInline(taskMatch[2]) + "</span>" +
            "</li>"
          );
        } else {
          items.push("<li>" + renderInline(content) + "</li>");
        }
        i += 1;
      }
      blocks.push('<ul class="md-list">' + items.join("") + "</ul>");
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push("<li>" + renderInline(lines[i].replace(/^\s*\d+\.\s+/, "")) + "</li>");
        i += 1;
      }
      blocks.push('<ol class="md-list">' + items.join("") + "</ol>");
      continue;
    }

    // Paragraph (collect contiguous non-block lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(`{3,}|~{3,})/.test(lines[i]) &&
      !/^\s*#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      if (lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        break;
      }
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push('<p class="md-p">' + paraLines.map((l) => renderInline(l)).join("<br>") + "</p>");
  }

  return '<div class="md-body">' + blocks.join("") + "</div>";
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
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return Boolean(ok);
    } catch {}
  }
  return false;
}

export function bindCodeCopyHandlers(container) {
  if (!container || container.dataset.copyBound === "1") return;
  container.dataset.copyBound = "1";
  container.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-copy-code]");
    if (!btn) return;
    const block = btn.closest(".md-code-block");
    const codeEl = block ? block.querySelector("pre code") : null;
    if (!codeEl) return;
    const ok = await copyTextToClipboard(codeEl.textContent || "");
    const original = t("chat.copyCode");
    btn.textContent = ok ? t("chat.copied") : t("chat.copyFailed");
    btn.classList.toggle("is-copied", ok);
    setTimeout(() => {
      btn.textContent = original;
      btn.classList.remove("is-copied");
    }, 1600);
  });
}
