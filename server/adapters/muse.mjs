import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expandUserPath } from "../lib/platform.mjs";
import { sanitizeMessageText } from "../lib/sanitize.mjs";

const MUSE_ORIGIN = "https://muse.ai";
const MUSE_AUTH_ORIGIN = "https://auth.muse.ai";
const MAX_REPLY_CHARS = 48_000;
const REPLY_CHUNK_CHARS = 1400;
const MAX_RPC_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

function normalizedPrompt(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function endpointFromRuntime(raw) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Expected a local BrowserOS MCP endpoint");
  }
  if (url.pathname === "/") url.pathname = "/mcp";
  return url;
}

async function readRpcReply(response, id) {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("BrowserOS MCP request failed");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const isSse = response.headers.get("content-type")?.includes("text/event-stream");
  let buffer = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RPC_BYTES) throw new Error("BrowserOS MCP response exceeded its size limit");
      buffer += decoder.decode(value, { stream: true });
      if (!isSse) continue;
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const event = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        const payload = JSON.parse(data);
        if (payload.id === id) return payload;
      }
    }
    if (!isSse) {
      const payload = JSON.parse(buffer + decoder.decode());
      if (payload.id === id) return payload;
    }
    throw new Error("BrowserOS MCP response did not contain the request ID");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function connect(endpoint, fetchImpl, signal) {
  let nextId = 0;
  let sessionId = "";
  let version = "2025-03-26";
  async function rpc(method, params, notification = false) {
    const id = notification ? undefined : ++nextId;
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    if (method !== "initialize") headers["MCP-Protocol-Version"] = version;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal,
      redirect: "error",
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (notification) {
      void response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error("BrowserOS MCP initialization failed");
      return null;
    }
    sessionId ||= response.headers.get("mcp-session-id") || "";
    const payload = await readRpcReply(response, id);
    if (payload.error || payload.result?.isError) throw new Error("BrowserOS MCP method failed");
    return payload.result;
  }
  const init = await rpc("initialize", {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: "harness-hub", version: "1.0.0" },
  });
  version = init?.protocolVersion || version;
  await rpc("notifications/initialized", {}, true);
  return (name, args) => rpc("tools/call", { name, arguments: args });
}

function isPage(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function evaluatedValue(result) {
  const raw = result?.structuredContent?.value ?? result?.content?.find((part) => part.type === "text")?.text;
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  const body = raw.replace(/^\s*\[UNTRUSTED_PAGE_CONTENT[^\]]*\][^\n]*\n/i, "")
    .replace(/\n?\[END_UNTRUSTED_PAGE_CONTENT[^\]]*\][\s\S]*$/i, "").trim();
  try {
    const value = JSON.parse(body);
    return typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return null;
  }
}

// This function is serialized to BrowserOS. It sends back only the matching
// reply chunk, never the rest of the conversation or the page's account data.
async function findReplyInPage(promptHash, offset, chunkSize) {
  if (location.origin === "https://auth.muse.ai") return { status: "login_required" };
  if (location.origin !== "https://muse.ai" || location.pathname.startsWith("/library/artifacts/")) {
    return { status: "no_muse_tab" };
  }
  let log = document.querySelector('[role="log"]');
  if (!log) {
    const login = Array.from(document.querySelectorAll("a, button")).some((node) =>
      node.offsetParent !== null && /^(?:sign in|log in|登录)(?: (?:to )?Muse)?$/i.test((node.innerText || "").trim()));
    return { status: login ? "login_required" : "unreadable_log" };
  }
  while (log.children.length === 1 && log.firstElementChild.children.length) log = log.firstElementChild;
  const items = Array.from(log.children).slice(-80);
  const isUser = (node) => node.getAttribute("data-message-role") === "user" ||
    /^(?:你|You)[:：]/i.test((node.innerText || "").trim());
  async function digest(str) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  const userRows = items.map((node, index) => ({ node, index })).filter(({ node }) => isUser(node));
  const hashes = await Promise.all(userRows.map(({ node }) => digest(String(node.innerText || "").trim()
    .replace(/^(?:你|You)[:：]\s*/i, "").replace(/\s+/g, " ").trim())));
  const anchors = userRows.filter((_, i) => hashes[i] === promptHash);
  if (anchors.length !== 1) return { status: anchors.length ? "ambiguous_prompt" : "not_found" };
  const index = anchors[0].index;
  const nextUser = userRows.find((row) => row.index > index);
  const tail = items.slice(-3);
  const label = (node) => (node.getAttribute("aria-label") || node.innerText || "").trim();
  const pending = !nextUser && (
    Array.from(document.querySelectorAll('button, [role="button"]')).some((node) =>
      node.offsetParent !== null && !node.disabled && /^(?:Stop(?: generating| response)?|停止(?:生成|回复)?)$/i.test(label(node))) ||
    Array.from(document.querySelectorAll('[role="status"]')).some((node) =>
      /正在(?:思考|生成|检索)|\b(?:Thinking|Generating)\b/i.test(label(node)) ||
      (/正在加载|\bLoading\b/i.test(label(node)) && tail.some((row) => row.contains(node))))
  );
  if (pending) return { status: "still_running" };
  const links = new Set();
  const parts = [];
  for (const item of items.slice(index + 1, nextUser?.index ?? items.length)) {
    let markdown = "";
    for (const node of [item, ...Array.from(item.querySelectorAll("*")).slice(0, 200)]) {
      const fiberKey = Object.keys(node).find((key) => key.startsWith("__reactFiber"));
      let fiber = fiberKey ? node[fiberKey] : null;
      for (let depth = 0; fiber && depth < 12; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (!markdown && typeof props?.messageActions?.copyContent === "string") {
          markdown = props.messageActions.copyContent.trim();
        }
        if (typeof props?.spaceSlug === "string" && /^[a-z0-9][a-z0-9-]{2,120}$/i.test(props.spaceSlug)) {
          links.add("https://muse.ai/library/artifacts/" + props.spaceSlug);
        }
      }
    }
    const visible = (item.innerText || "").trim();
    const markedAssistant = item.getAttribute("data-message-role") === "assistant" ||
      /^(?:助手消息|Assistant)[:：]/i.test(visible);
    if (!markdown && !markedAssistant) continue;
    for (const anchor of item.querySelectorAll('a[href*="/library/artifacts/"]')) {
      const href = new URL(anchor.href);
      if (href.origin === "https://muse.ai" && /^\/library\/artifacts\/[a-z0-9-]+\/?$/i.test(href.pathname)) {
        links.add(href.origin + href.pathname.replace(/\/$/, ""));
      }
    }
    const part = markdown || visible.replace(/^(?:助手消息|Assistant)[:：]\s*/i, "").trim();
    if (part && !/Muse 任务已在 BrowserOS neo 中持续推进|已将消息提交至 Muse，但暂未检测到新回复/.test(part)) {
      parts.push(part);
    }
  }
  const reply = parts.join("\n\n");
  if (!reply) return { status: "not_found" };
  const artifactUrls = Array.from(links).slice(0, 24);
  return {
    status: "synced",
    hash: await digest(JSON.stringify([reply, artifactUrls])),
    length: reply.length,
    chunk: reply.slice(offset, offset + chunkSize),
    ...(offset === 0 ? { artifactUrls } : {}),
  };
}

function verifiedArtifactUrls(raw) {
  if (!Array.isArray(raw)) return [];
  const links = new Set();
  for (const link of raw.slice(0, 24)) {
    if (typeof link !== "string" || !isPage(link, MUSE_ORIGIN)) continue;
    const { pathname } = new URL(link);
    if (/^\/library\/artifacts\/[a-z0-9-]{3,121}\/?$/i.test(pathname)) {
      links.add(MUSE_ORIGIN + pathname.replace(/\/$/, ""));
    }
  }
  return [...links];
}

const KNOWN_STATUSES = new Set([
  "ambiguous_prompt", "login_required", "no_muse_tab", "not_found", "still_running", "unreadable_log",
]);

export function createMuseSync({ runtimeFile = "", fetchImpl = globalThis.fetch, readFileImpl = readFile } = {}) {
  const resolvedRuntimeFile = runtimeFile ? expandUserPath(String(runtimeFile)) : "";
  let syncInFlight = false;

  async function syncSession({ prompt, pageId } = {}) {
    if (!resolvedRuntimeFile) return { status: "disabled" };
    if (typeof prompt !== "string" || prompt.length > 24_000 || !normalizedPrompt(prompt) ||
        (pageId != null && !/^\d{1,12}$/.test(String(pageId)))) return { status: "invalid_input" };
    if (syncInFlight) return { status: "busy" };
    syncInFlight = true;
    let connected = false;
    try {
      const runtime = JSON.parse(await readFileImpl(resolvedRuntimeFile, "utf8"));
      const endpoint = endpointFromRuntime(runtime.url);
      const callTool = await connect(endpoint, fetchImpl, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      connected = true;
      const list = await callTool("tabs", { action: "list" });
      const pages = Array.isArray(list?.structuredContent?.pages) ? list.structuredContent.pages : [];
      const selectable = pages.filter((tab) => tab?.ownership !== "other-agent" && /^\d{1,12}$/.test(String(tab?.page)) &&
        (pageId == null || String(tab.page) === String(pageId)));
      const musePages = selectable.filter((tab) => isPage(tab.url, MUSE_ORIGIN) &&
        !new URL(tab.url).pathname.startsWith("/library/artifacts/"));
      if (!musePages.length) return { status: selectable.some((tab) => isPage(tab.url, MUSE_AUTH_ORIGIN))
        ? "login_required" : "no_muse_tab" };
      if (musePages.length !== 1) return { status: "ambiguous_tab", pageIds: musePages.map((tab) => tab.page) };
      const hash = createHash("sha256").update(normalizedPrompt(prompt)).digest("hex");
      async function readChunk(offset) {
        const code = `return await (${findReplyInPage.toString()})(${JSON.stringify(hash)}, ${offset}, ${REPLY_CHUNK_CHARS});`;
        return evaluatedValue(await callTool("evaluate_in_page", { page: musePages[0].page, code }));
      }
      const first = await readChunk(0);
      if (first?.status !== "synced") {
        return { status: KNOWN_STATUSES.has(first?.status) ? first.status : "unreadable_log" };
      }
      if (!Number.isInteger(first.length) || first.length < 1 || first.length > MAX_REPLY_CHARS ||
          !/^[0-9a-f]{64}$/.test(first.hash)) return { status: "reply_too_large" };
      if (typeof first.chunk !== "string" || first.chunk.length !== Math.min(REPLY_CHUNK_CHARS, first.length)) {
        return { status: "unreadable_log" };
      }
      let full = first.chunk;
      while (full.length < first.length) {
        const next = await readChunk(full.length);
        if (next?.status !== "synced" || next.hash !== first.hash || next.length !== first.length ||
            typeof next.chunk !== "string" || next.chunk.length !== Math.min(REPLY_CHUNK_CHARS, first.length - full.length)) {
          return { status: "reply_changed" };
        }
        full += next.chunk;
      }
      const artifactUrls = verifiedArtifactUrls(first.artifactUrls);
      const verifiedHash = createHash("sha256").update(JSON.stringify([full, artifactUrls])).digest("hex");
      if (verifiedHash !== first.hash) return { status: "reply_changed" };
      const replyText = sanitizeMessageText(full);
      return replyText ? { status: "synced", replyText, artifactUrls } : { status: "not_found" };
    } catch {
      return { status: connected ? "unreadable_log" : "browseros_offline" };
    } finally {
      syncInFlight = false;
    }
  }

  return { enabled: Boolean(resolvedRuntimeFile), syncSession };
}
