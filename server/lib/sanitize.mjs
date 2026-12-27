// Shared transcript & preview sanitizer across all Harness Hub adapters.
// Strips internal protocol XML/HTML wrappers, memory citations, injected system
// blocks, and shell noise while strictly protecting fenced/inline code and
// CommonMark angle-bracket file links (e.g. [Season 01](</Volumes/tmp/...>)).

const SYSTEM_PAIRED_TAGS = [
  "oai-mem-citation",
  "citation_entries",
  "rollout_ids",
  "INSTRUCTIONS",
  "skills_instructions",
  "skill",
  "skill-context",
  "available_skills",
  "subagent_model_preferences",
  "environment_context",
  "app-context",
  "codex_apps_client_time_context",
  "permissions instructions",
  "permissions_instructions",
  "collaboration_mode",
  "multi_agent_role",
  "multi_agent_mode",
  "tools",
  "turn_aborted",
  "user_action",
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
  "EPHEMERAL_MESSAGE",
  "system-reminder",
  "system_reminder",
  "system_notification",
  "relevant-memories",
  "antml:thinking",
  "antml:function_calls",
];

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PAIRED_TAG_REGEXES = SYSTEM_PAIRED_TAGS.map((tag) => {
  const esc = escapeRegExp(tag);
  return new RegExp("<" + esc + "(?:\\s[^>]*)?>[\\s\\S]*?<\\/" + esc + "\\s*>", "gi");
});

const DANGLING_TAIL_TAGS = [
  "oai-mem-citation",
  "skills_instructions",
  "skill",
  "skill-context",
  "available_skills",
  "subagent_model_preferences",
  "INSTRUCTIONS",
  "environment_context",
  "app-context",
  "codex_apps_client_time_context",
  "permissions instructions",
  "collaboration_mode",
  "multi_agent_role",
  "multi_agent_mode",
  "turn_aborted",
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
  "EPHEMERAL_MESSAGE",
  "system-reminder",
  "system_reminder",
  "system_notification",
];

const DANGLING_TAIL_REGEXES = DANGLING_TAIL_TAGS.map((tag) => {
  const esc = escapeRegExp(tag);
  return new RegExp("<" + esc + "(?:\\s[^>]*)?>[\\s\\S]*$", "gi");
});

const STRAY_SYSTEM_TAG_RE = new RegExp(
  "<\\/?(?:" + [...SYSTEM_PAIRED_TAGS, "USER_REQUEST", "prompt-data"].map(escapeRegExp).join("|") + ")(?:\\s[^>]*)?>",
  "gi"
);

const NAMED_ENTITIES = {
  nbsp: " ",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  bull: "•",
  middot: "·",
  rarr: "→",
  larr: "←",
  times: "×",
  copy: "©",
};

function decodeHtmlEntities(str) {
  if (!str || !str.includes("&")) return str;
  let s = str;
  s = s.replace(/&([a-zA-Z]+);/g, (full, name) => {
    const key = name.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key)) {
      return NAMED_ENTITIES[key];
    }
    return full;
  });
  s = s.replace(/&#(\d{1,7});/g, (full, dec) => {
    const cp = Number(dec);
    if (cp === 32 || cp === 160) return " ";
    if (cp === 9 || cp === 10) return String.fromCodePoint(cp);
    if (cp > 32 && cp !== 127 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
      return String.fromCodePoint(cp);
    }
    return full;
  });
  s = s.replace(/&#x([0-9a-fA-F]{1,6});/g, (full, hex) => {
    const cp = parseInt(hex, 16);
    if (cp === 32 || cp === 160) return " ";
    if (cp === 9 || cp === 10) return String.fromCodePoint(cp);
    if (cp > 32 && cp !== 127 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
      return String.fromCodePoint(cp);
    }
    return full;
  });
  s = s
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
  return s;
}

function formatResponseAnnotationsBlock(_, jsonPayload) {
  try {
    const arr = JSON.parse(String(jsonPayload || "").trim());
    if (Array.isArray(arr) && arr.length > 0) {
      const quotes = [];
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        const selected = String(item.text || "").replace(/\s+/g, " ").trim();
        const note = String(item.annotation || "").replace(/\s+/g, " ").trim();
        if (selected && note) {
          quotes.push("> 引用「" + selected + "」：" + note);
        } else if (note) {
          quotes.push("> 批注：" + note);
        } else if (selected) {
          quotes.push("> 引用「" + selected + "」");
        }
      }
      if (quotes.length > 0) {
        return quotes.join("\n") + "\n\n";
      }
    }
  } catch {}
  return "";
}

function cleanShellAndTruncationTags(str) {
  let s = str;
  s = s.replace(/<shellId:\s*\d+\s+completed\s+with\s+exit\s+code\s+(-?\d+)\s*>/gi, "[exit code $1]");
  s = s.replace(/<shellId:\s*([^>\n]+?)\s*>/gi, "[shell $1]");
  s = s.replace(/<truncated\s+omitted_approx_tokens=["']?(\d+)["']?\s*\/?>/gi, "…[已省略约 $1 tokens]…");
  s = s.replace(/<truncated\s+(\d+)\s+of\s+(\d+)\s+bytes[^>]*>/gi, "…[已截断 $1 / $2 bytes]…");
  s = s.replace(/<truncated\s+(\d+)\s+bytes\s*\/?>/gi, "…[已截断 $1 bytes]…");
  return s;
}

export function sanitizeToolText(rawText) {
  if (!rawText || typeof rawText !== "string") return "";
  let s = rawText.replace(/\r\n?/g, "\n");
  s = cleanShellAndTruncationTags(s);
  s = s.replace(/&nbsp;|&#160;|&#xa0;/gi, " ");
  s = s.replace(/\n{4,}/g, "\n\n\n");
  return s.trim();
}

const SANITIZE_MATH_ENV_RE =
  /\\begin\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|cases|dcases|rcases|split|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|array|eqnarray\*?|flalign\*?|alignat\*?|subequations)\}[\s\S]*?\\end\{\1\}/g;

function stashInlineDollarMath(str, stash) {
  if (!str || !str.includes("$")) return str;
  return str.replace(/(^|[^\\$])\$(?!\s|\$)([^\n$]+?)(?<!\s|\\)\$(?!\$|\d)/g, (full, pre, inner) => {
    // Guard currency ranges like "$100 to $200" or "$5.2M and $8.1M"
    if (/^\d[\d.,]*(?:\s*(?:[kKmMbBtT%]|USD|HKD|CNY|RMB))?\s+[a-zA-Z\u4e00-\u9fff]/.test(inner)) {
      return full;
    }
    return pre + stash("$" + inner + "$");
  });
}

function convertHtmlImgToMarkdown(tag) {
  const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  const src = srcMatch ? (srcMatch[1] || srcMatch[2] || srcMatch[3] || "").trim() : "";
  if (!src) return "";
  const altMatch = tag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const alt = altMatch ? (altMatch[1] ?? altMatch[2] ?? "").replace(/[\r\n]+/g, " ").trim() : "";
  const safeTarget = /\s/.test(src) ? "<" + src + ">" : src;
  return "![" + alt + "](" + safeTarget + ")";
}

export function sanitizeMessageText(rawText, { role = "assistant" } = {}) {
  if (!rawText || typeof rawText !== "string") return "";
  if (role === "tool") return sanitizeToolText(rawText);

  let s = rawText.replace(/\r\n?/g, "\n");
  // Prompt-only KB context can be present in native transcripts and cross-harness handoffs.
  s = s.replace(/(?:^|\n\n)<hub-memory-recall>\n【统一记忆 · 历史排障记录】\n(?:[\s\S]*?\n<\/hub-memory-recall>|[\s\S]*$)/g, "");

  // 1. Protect fenced code blocks, inline code spans, and CommonMark angle-bracket links.
  const tokens = [];
  const stash = (val) => {
    const id = "\u0000SANTOK_" + tokens.length + "\u0000";
    tokens.push(val);
    return id;
  };

  s = s.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, stash);
  s = s.replace(/(`+)([^`\n]+?)\1/g, stash);
  s = s.replace(/(!?\[[^\]\n]*\])\(<([^>\n]+)>\)/g, stash);
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/gi, stash);
  // Protect LaTeX display & inline math spans so inequalities like "$0 < p < 1$" are never treated as HTML tags
  s = s.replace(/(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$/g, stash);
  s = s.replace(/(?<!\\)\\\[[\s\S]+?(?<!\\)\\\]/g, stash);
  s = s.replace(SANITIZE_MATH_ENV_RE, stash);
  s = s.replace(/(?<!\\)\\\([^\n]+?(?<!\\)\\\)/g, stash);
  s = stashInlineDollarMath(s, stash);

  // 2. Format Codex # Response annotations + <response-annotations> JSON cleanly
  s = s.replace(
    /(?:#[ \t]*Response annotations:[\s\S]*?)?<response-annotations>\s*([\s\S]*?)\s*<\/response-annotations>(?:\s*##[ \t]*My request:[ \t]*\n?)?/gi,
    formatResponseAnnotationsBlock
  );

  // 3. Unwrap Antigravity <USER_REQUEST>...</USER_REQUEST> while dropping sibling metadata
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "");
  s = s.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "");
  s = s.replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, "");
  s = s.replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi, "\n$1\n");

  // 4. Strip AGENTS.md header + paired / dangling system XML blocks
  s = s.replace(/#[ \t]*AGENTS\.md instructions[^\n]*\n+\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, "");
  for (const re of PAIRED_TAG_REGEXES) {
    s = s.replace(re, "");
  }
  for (const re of DANGLING_TAIL_REGEXES) {
    if (re.source.startsWith("<skill(?:")) continue;
    s = s.replace(re, "");
  }
  s = s.replace(STRAY_SYSTEM_TAG_RE, "");

  // Antigravity custom UI cards, internal sidecar:// links & HTML comments
  s = s.replace(/<plugin-card\b[^>]*>[\s\S]*?<\/plugin-card>/gi, "");
  s = s.replace(/<plugin-card\b[^>]*\/?>/gi, "");
  s = s.replace(/\[([^\]]*)\]\(\s*sidecar:\/\/[^)\s]+(?:\s+"[^"]*")?\s*\)/gi, (_, lbl) => {
    const cleanLbl = String(lbl || "").trim();
    return cleanLbl ? stash("`" + cleanLbl + "`") : "";
  });
  s = s.replace(/<!--[\s\S]*?-->/g, "");

  // 5. Strip Codex / Copilot / OpenClaw inline protocol directives & unwrap :::writing fences
  s = s.replace(
    /\[agent\.codex_apps_[^\]\n]+\][ \t]*(?:Companion Page snapshot part \d+ of \d+:[ \t]*)?(?:\{[^\n]*\})?/gi,
    ""
  );
  s = s.replace(/This is an incremental tools update\.[^\n]*/gi, "");
  s = s.replace(/::code-comment\{[^}\n]*\}/g, "");
  s = s.replace(/:codex-annotation\{[^}\n]*\}/g, "");
  s = s.replace(/::created-thread\{[^}\n]*\}/g, "");

  if (s.includes(":::writing")) {
    s = s.replace(/^[ \t]*:::writing(?:\{[^}\n]*\})?[ \t]*$/gm, "");
    s = s.replace(/^[ \t]*---tone[ \t]+([^\n]+?)[ \t]*$/gm, "### $1");
    s = s.replace(/^[ \t]*:::[ \t]*$/gm, "");
  }

  s = cleanShellAndTruncationTags(s);

  // Stash any unclosed trailing fenced code block (live delta streaming) before HTML/entity pass
  s = s.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*$/m, stash);

  // 6. Convert HTML typography & layout tags outside code blocks into clean Markdown / newlines.
  if (/<[a-zA-Z!/]/.test(s)) {
    s = s
      .split("\n")
      .map((line) => {
        if (!/<br\b/i.test(line)) return line;
        if (/^\s*\|.*\|\s*$/.test(line)) {
          return line.replace(/\s*<br\s*\/?>\s*/gi, " · ");
        }
        return line.replace(/<br\s*\/?>/gi, "\n");
      })
      .join("\n");

    s = s.replace(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)");
    s = s.replace(/<img\b[^>]*>/gi, convertHtmlImgToMarkdown);
    s = s.replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, "**$1**");
    s = s.replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, "*$1*");
    s = s.replace(/<(?:s|del|strike)\b[^>]*>([\s\S]*?)<\/(?:s|del|strike)>/gi, "~~$1~~");
    s = s.replace(/<(?:code|samp|kbd|tt)\b[^>]*>([^\n<]*?)<\/(?:code|samp|kbd|tt)>/gi, "`$1`");
    s = s.replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, "**$1**\n");
    s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
      return "\n" + "#".repeat(Number(lvl)) + " " + String(inner).trim() + "\n";
    });
    s = s.replace(/<hr\b[^>]*\/?>/gi, "\n---\n");
    s = s.replace(/<li\b[^>]*>/gi, "\n- ");
    s = s.replace(/<\/li>/gi, "");

    s = s.replace(
      /<\/?(?:p|div|section|article|header|footer|main|aside|nav|blockquote|ul|ol|dl|dt|dd|table|thead|tbody|tfoot|tr|figure|figcaption|details)\b[^>]*>/gi,
      "\n"
    );
    s = s.replace(/<\/?(?:td|th)\b[^>]*>/gi, " ");
    s = s.replace(
      /<\/?(?:span|font|small|sub|sup|u|mark|ins|abbr|cite|q|time|wbr|b|strong|i|em|s|del|strike|code|samp|kbd|tt|a|summary|h[1-6])\b[^>]*>/gi,
      ""
    );
  }

  // 7. Decode HTML entities outside code blocks
  s = decodeHtmlEntities(s);

  s = s.replace(/[ \t]+\n/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n").trim();

  // 8. Restore protected code blocks, inline code, and CommonMark angle-bracket links
  if (tokens.length > 0) {
    for (let pass = 0; pass < 4 && s.includes("\u0000SANTOK_"); pass++) {
      s = s.replace(/\u0000SANTOK_(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] ?? "");
    }
  }

  return s.trim();
}

export function toPlainPreview(rawText, maxLen = 110) {
  if (!rawText || typeof rawText !== "string") return "";
  let s = sanitizeMessageText(rawText, { role: "assistant" });
  if (!s) return "";

  s = s.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:^ {0,3}\1[ \t]*$|$)/gm, " $2 ");

  s = s.replace(/!\[([^\]\n]*)\]\(<[^>\n]*>\)/g, (_, alt) => (alt && alt.trim() ? "[图:" + alt.trim() + "]" : "[图像]"));
  s = s.replace(/!\[([^\]\n]*)\]\([^)\n]*\)?/g, (_, alt) => (alt && alt.trim() ? "[图:" + alt.trim() + "]" : "[图像]"));
  s = s.replace(/!?\[([^\]\n]+)\]\(<[^>\n]*>\)/g, "$1");
  s = s.replace(/!?\[([^\]\n]+)\]\([^)\n]*\)?/g, "$1");
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, " $1 ");
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, " $1 ");
  s = s.replace(/\\\(([^\n]+?)\\\)/g, "$1");
  s = s.replace(/(^|[^\\$])\$(?!\s|\$)([^\n$]+?)(?<!\s|\\)\$(?!\$|\d)/g, "$1$2");

  s = s.replace(/`+([^`\n]+)`+/g, "$1");
  s = s.replace(/`/g, "");

  s = s.replace(/^\s*#{1,6}\s+/gm, "");
  s = s.replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, "");
  s = s.replace(/^\s*[-*+]\s+/gm, "");
  s = s.replace(/^\s*>\s?/gm, "");
  s = s.replace(/^\s*(?:---+|===+|\*\*\*+)\s*$/gm, " ");
  s = s.replace(/\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?/g, " ");
  s = s.replace(/\s*\|\s*/g, " ");

  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;，。！？：；)]|$)/g, "$1$2");
  s = s.replace(/\*\*|~~/g, "");

  s = s.replace(/<\/?[a-zA-Z!/][^>\n]{0,140}>/g, " ");

  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";

  const cap = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 110;
  if (s.length <= cap) return s;
  return s.slice(0, Math.max(1, cap - 1)).trimEnd() + "…";
}
