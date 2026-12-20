const HTTP_URL = /https?:\/\/[^\s<>"'`。，；！？、】》」”’]+/gi;
const LINK_PLACEHOLDER = /\[[^\[\]\n]+\]\(\s*\[(?:suspicious\s+)?(?:link|url)\s+removed\]\s*\)|\[(?:suspicious\s+)?(?:link|url)\s+removed\](?:\([^\n)]*\))?/gi;

function trimLinkEnd(match) {
  let link = match.replace(/[….,;!]+$/, "");
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
    while (link.endsWith(close) && link.split(close).length > link.split(open).length) {
      link = link.slice(0, -1);
    }
  }
  return link.replace(/[….,;!]+$/, "");
}

function readLinks(text) {
  return Array.from(String(text ?? "").matchAll(HTTP_URL), (match) => trimLinkEnd(match[0]))
    .filter((link) => URL.canParse(link));
}

export function preservePromptUrls(target, sourcePrompt, heading = "Original URLs from this request",
  { appendMissing = true } = {}) {
  const originals = [...new Set(readLinks(sourcePrompt))];
  let text = String(target ?? "");
  if (!originals.length) return text;

  text = text.replace(HTTP_URL, (raw) => {
    const candidate = trimLinkEnd(raw);
    if (originals.includes(candidate)) return raw;
    const matches = originals.filter((link) => {
      if (!link.startsWith(candidate) || !candidate) return false;
      const next = link[candidate.length];
      return next === "?" || next === "#" || next === "&" || /(?:…|\.{3})/.test(raw.slice(candidate.length));
    });
    if (matches.length !== 1) return raw;
    return matches[0] + raw.slice(candidate.length).replace(/^(?:…|\.{3})/, "");
  });

  let present = new Set(readLinks(text));
  const missing = originals.filter((link) => !present.has(link));
  if (missing.length === 1 && [...text.matchAll(LINK_PLACEHOLDER)].length === 1) {
    text = text.replace(LINK_PLACEHOLDER, () => missing[0]);
    present = new Set(readLinks(text));
  }
  const omitted = originals.filter((link) => !present.has(link));
  if (!appendMissing || !omitted.length) return text;
  return [text.trim(), heading, ...omitted].filter(Boolean).join("\n");
}

export function redactHttpUrls(text) {
  return String(text ?? "").replace(HTTP_URL, "[link]");
}
