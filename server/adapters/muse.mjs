import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expandUserPath, writeFileAtomicSync } from "../lib/platform.mjs";
import { sanitizeMessageText, toPlainPreview as sharedToPlainPreview } from "../lib/sanitize.mjs";
import { assertPathUnderRoots, safeSessionId } from "../lib/security.mjs";

const MUSE_ORIGIN = "https://muse.ai";
const MUSE_AUTH_ORIGIN = "https://auth.muse.ai";
const MAX_REPLY_CHARS = 48_000;
const REPLY_CHUNK_CHARS = 1400;
const MAX_RPC_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const MUSE_SNAPSHOT_REF_SRC = "((?:f\\d+)?e\\d+)";
const SNAPSHOT_REF_RE = /\[ref=((?:f\d+)?e\d+)\]/g;
const MUSE_COMPOSE_INPUT_RE = new RegExp(
  `textbox\\s+"[^"]*(?:消息|询问|Ask|Message|输入)[^"]*"\\s*(?:\\[[^\\]]*\\]\\s*)*\\[ref=${MUSE_SNAPSHOT_REF_SRC}\\]`,
  "i"
);
const MUSE_GENERIC_INPUT_RE = new RegExp(`textbox[^\\n]*\\[ref=${MUSE_SNAPSHOT_REF_SRC}\\]`, "i");
const MUSE_ONETAP_REF_RE = new RegExp(
  `button\\s+"(?:[^"]*的身份登录|(?:Continue|Log\\s*in|Sign\\s*in)\\s+as\\b[^"]*)"[^\\n]*\\[ref=${MUSE_SNAPSHOT_REF_SRC}\\]`,
  "i"
);
const MUSE_LOGIN_PROMPT_RE = /登录\s*Muse|登录或创建账户|的身份登录|\b(?:Sign\s*in|Log\s*in|Continue\s+as)\b/i;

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

function createBrowserOsRunCaller(rpc, taskName = "harness-hub-muse") {
  let taskId = "";
  const targetsByPage = new Map();

  const runCode = async (code) => {
    const res = await rpc("tools/call", { name: "run", arguments: { code } });
    const val = evaluatedValue(res);
    if (res?.structuredContent && typeof res.structuredContent === "object" && "value" in res.structuredContent) {
      return val ?? res.structuredContent.value;
    }
    return val;
  };

  const ensureTaskPrefix = async () => {
    if (!taskId) {
      const created = await runCode(`const task = await neo.createTask(${JSON.stringify(taskName)}); return { id: task.id };`);
      if (created?.id) taskId = String(created.id);
    }
    return taskId ? `const task = await neo.task(${JSON.stringify(taskId)}); ` : "";
  };

  return async (name, args = {}) => {
    const prefix = await ensureTaskPrefix();
    const pageNum = Number.isInteger(args.page) && args.page >= 0 ? args.page : null;
    const target = pageNum != null ? `const p = task ? await task.page(${pageNum}) : page; ` : "";

    if (name === "tabs" && args.action === "list") {
      const value = await runCode(
        `${prefix}const pages = task ? await task.pages() : context.pages(); return { pages: pages.map((p) => ({ page: p.tabId, url: p.url(), ownership: p.taskId === null ? "user" : (!task || p.taskId === task.id ? "mine" : "other-agent") })) };`
      );
      return { structuredContent: value || { pages: [] } };
    }
    if (name === "tabs" && args.action === "new") {
      const url = typeof args.url === "string" && args.url ? `await p.goto(${JSON.stringify(args.url)}); ` : "";
      const value = await runCode(
        `${prefix}const p = task ? await task.newPage() : await context.newPage(); ${url}return { page: p.tabId };`
      );
      return { structuredContent: value || {} };
    }
    if (name === "tabs" && args.action === "close" && target) {
      targetsByPage.delete(pageNum);
      const value = await runCode(`${prefix}${target}await p.close(); return { ok: true };`);
      return { structuredContent: value || { ok: true } };
    }
    if (name === "snapshot" && target) {
      const value = await runCode(`${prefix}${target}return await p.ariaSnapshot({ text: true });`);
      const text = typeof value?.text === "string" ? value.text : typeof value === "string" ? value : "";
      const refs = new Set();
      for (const m of text.matchAll(SNAPSHOT_REF_RE)) refs.add(m[1]);
      targetsByPage.set(pageNum, refs);
      return { content: [{ type: "text", text }], structuredContent: { text } };
    }
    if (name === "wait" && target && args.for === "time") {
      const ms = Math.min(5000, Math.max(0, Number(args.value) || 0));
      const value = await runCode(`${prefix}${target}await p.waitForTimeout(${ms}); return { ok: true };`);
      return { structuredContent: value || { ok: true } };
    }
    if (name === "act" && target && args.kind === "muse_onetap") {
      const value = await runCode(
        `${prefix}${target}` +
          `const chatUi = p.locator('[role="log"], textarea').first();\n` +
          `const oneTapBtn = p.getByRole('button', { name: /的身份登录|^Continue as\\b|^Log in as\\b|^Sign in as\\b/i }).first();\n` +
          `const passwordInput = p.locator('input[type="password"], input[autocomplete="one-time-code"]').first();\n` +
          `const detectDeadline = Date.now() + 6000;\n` +
          `let canClickOneTap = false;\n` +
          `while (Date.now() < detectDeadline) {\n` +
          `  const url = p.url();\n` +
          `  if (url.startsWith('https://muse.ai') && !url.includes('auth.muse.ai') && !url.includes('aymh')) {\n` +
          `    if (await chatUi.isVisible().catch(() => false)) return { ok: true, status: 'authenticated', clicked: false };\n` +
          `  }\n` +
          `  if (await oneTapBtn.isVisible().catch(() => false)) { canClickOneTap = true; break; }\n` +
          `  if (await passwordInput.isVisible().catch(() => false)) return { ok: false, status: 'interactive_login_required', clicked: false };\n` +
          `  await p.waitForTimeout(300);\n` +
          `}\n` +
          `if (!canClickOneTap) return { ok: false, status: 'no_onetap', clicked: false };\n` +
          `await oneTapBtn.click({ timeout: 5000 });\n` +
          `const authDeadline = Date.now() + 12000;\n` +
          `while (Date.now() < authDeadline) {\n` +
          `  const url = p.url();\n` +
          `  if (url.startsWith('https://muse.ai') && !url.includes('auth.muse.ai') && !url.includes('aymh')) {\n` +
          `    if (await chatUi.isVisible().catch(() => false)) return { ok: true, status: 'authenticated', clicked: true };\n` +
          `  }\n` +
          `  if (await passwordInput.isVisible().catch(() => false)) return { ok: false, status: 'interactive_login_required', clicked: true };\n` +
          `  await p.waitForTimeout(350);\n` +
          `}\n` +
          `return { ok: false, status: 'timeout', clicked: true };`
      );
      return { structuredContent: value && typeof value === "object" ? value : { ok: false, status: "unreadable" } };
    }
    if (name === "act" && target && args.kind === "click" && targetsByPage.get(pageNum)?.has(args.ref)) {
      const value = await runCode(
        `${prefix}${target}await p.getByRef(${JSON.stringify(args.ref)}).click({ timeout: 5000 }); return { ok: true };`
      );
      return { structuredContent: value || { ok: true } };
    }
    if (name === "act" && target && args.kind === "fill" && targetsByPage.get(pageNum)?.has(args.ref)) {
      const value = await runCode(
        `${prefix}${target}const composer = p.getByRole('textbox'); await composer.fill(${JSON.stringify(args.value)}); return { ok: true };`
      );
      return { structuredContent: value || { ok: true } };
    }
    if (name === "act" && target && args.kind === "press") {
      const value = await runCode(`${prefix}${target}await p.keyboard.press(${JSON.stringify(args.key)}); return { ok: true };`);
      return { structuredContent: value || { ok: true } };
    }
    if (name === "evaluate_in_page" && target && typeof args.code === "string") {
      const value = await runCode(`${prefix}${target}return await p.evaluate(async () => {\n${args.code}\n});`);
      return { structuredContent: { value } };
    }
    throw new Error(`Unsupported BrowserOS run operation: ${name}`);
  };
}

function extractSnapshotText(snap) {
  if (typeof snap?.structuredContent?.text === "string") return snap.structuredContent.text;
  if (!Array.isArray(snap?.content)) return "";
  return snap.content.filter((c) => c?.type === "text").map((c) => c.text || "").join("\n");
}

async function ensureMusePageOneTap(callTool, pageId) {
  const direct = await callTool("act", { page: pageId, kind: "muse_onetap", diff: "none" }).catch(() => null);
  const directSc = direct?.structuredContent;
  if (directSc && typeof directSc === "object" && typeof directSc.ok === "boolean") {
    return {
      ok: directSc.ok,
      status: String(directSc.status || (directSc.ok ? "authenticated" : "login_required")),
      clicked: Boolean(directSc.clicked),
    };
  }

  let snapText = extractSnapshotText(await callTool("snapshot", { page: pageId }).catch(() => null));
  if (MUSE_COMPOSE_INPUT_RE.test(snapText) || (!MUSE_LOGIN_PROMPT_RE.test(snapText) && MUSE_GENERIC_INPUT_RE.test(snapText))) {
    return { ok: true, status: "authenticated", clicked: false, snapText };
  }
  const oneTapMatch = snapText.match(MUSE_ONETAP_REF_RE);
  if (!oneTapMatch) {
    return { ok: false, status: MUSE_LOGIN_PROMPT_RE.test(snapText) ? "login_required" : "no_onetap", clicked: false, snapText };
  }
  const clickRes = await callTool("act", { page: pageId, kind: "click", ref: oneTapMatch[1], diff: "none" }).catch(() => null);
  if (!clickRes) {
    return { ok: false, status: "click_failed", clicked: false, snapText };
  }
  for (let i = 0; i < 4; i++) {
    await callTool("wait", { page: pageId, for: "time", value: 1200 }).catch(
      () => new Promise((r) => setTimeout(r, 250))
    );
    snapText = extractSnapshotText(await callTool("snapshot", { page: pageId }).catch(() => null));
    if (MUSE_COMPOSE_INPUT_RE.test(snapText) || (!MUSE_LOGIN_PROMPT_RE.test(snapText) && MUSE_GENERIC_INPUT_RE.test(snapText))) {
      return { ok: true, status: "authenticated", clicked: true, snapText };
    }
  }
  return { ok: false, status: "login_required", clicked: true, snapText };
}

async function connect(endpoint, fetchImpl, signal) {
  let nextId = 0;
  let sessionId = "";
  let version = "2025-03-26";
  let runCaller = null;
  let checkedTools = false;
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
  return async (name, args) => {
    if (runCaller) return runCaller(name, args);
    try {
      return await rpc("tools/call", { name, arguments: args });
    } catch (err) {
      if (!checkedTools) {
        checkedTools = true;
        const listed = await rpc("tools/list", {}).catch(() => null);
        const toolNames = new Set((listed?.tools || []).map((t) => t?.name).filter(Boolean));
        if (toolNames.has("run") && !toolNames.has("tabs")) {
          runCaller = createBrowserOsRunCaller(rpc);
          return runCaller(name, args);
        }
      }
      throw err;
    }
  };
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
    const login = Array.from(document.querySelectorAll("a, button, h1, h2")).some((node) =>
      node.offsetParent !== null &&
      /(?:^(?:sign in|log in|登录)\s*(?:(?:to )?Muse)?$|的身份登录|^(?:continue|log\s*in|sign\s*in) as\b)/i.test(
        (node.innerText || "").trim()
      ));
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
      let first = await readChunk(0);
      if (first?.status === "login_required") {
        const oneTap = await ensureMusePageOneTap(callTool, musePages[0].page).catch(() => null);
        if (oneTap?.ok) {
          first = await readChunk(0);
        }
      }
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

export const MUSE_MODELS = Object.freeze([
  {
    id: "muse-auto",
    label: "Muse Agent (自动研究与构建)",
    name: "Muse Agent (自动研究与构建)",
    displayName: "Muse Agent (自动研究与构建)",
    provider: "muse",
    default: true,
    efforts: [],
    defaultEffort: "",
  },
]);

export const MUSE_MODES = Object.freeze([
  {
    id: "chat",
    name: "Chat 深度联网研究",
    description: "围绕问题搜罗权威实时资料，返回带来源与日期的结构化结论",
  },
  {
    id: "artifact",
    name: "Artifact 交互式看板/应用",
    description: "在 muse.ai 构建可交互网页空间（Space/App）并返回在线访问链接",
  },
  {
    id: "scheduled_dashboard",
    name: "Scheduled 自动更新看板空间",
    description: "创建可交互看板空间并同步配置 muse.ai 定时自动刷新任务",
  },
]);

export const MUSE_CONTEXT_PRESETS = Object.freeze([
  {
    id: "none",
    name: "纯联网研究（不附带本地上下文）",
    description: "仅发送当前提示词，由 Muse 纯联网检索与推理",
  },
  {
    id: "workspace_readme",
    name: "附带所选本地工程概览",
    description: "读取所选本地项目目录结构与 README.md 核心摘要（截断至 4KB）作为背景上下文",
  },
]);

const MAX_README_BYTES = 4096;
const SESSION_CACHE_MAX_ENTRIES = 500;
const PROBE_TIMEOUT_MS = 1500;
const MUSE_PROBE_FRESH_TTL_MS = 20_000;
const MUSE_PROBE_SWR_MAX_MS = 180_000;

let sharedMuseProbeCache = { key: "", at: 0, data: null };
const sharedMuseProbeInFlight = new Map();

export function resetMuseProbeCacheForTests() {
  sharedMuseProbeCache = { key: "", at: 0, data: null };
  sharedMuseProbeInFlight.clear();
}

export const resetMuseCachesForTests = resetMuseProbeCacheForTests;
const EXCLUDED_WORKSPACE_ENTRIES = new Set([
  "node_modules",
  ".git",
  ".pytest_cache",
  "__pycache__",
  "dist",
  "build",
  "coverage",
]);
const SENSITIVE_ENTRY_RE = /(?:^\.env|secret|password|token|credential|private[_-]?key|\.pem$|\.key$|\.db$|\.sqlite)/i;

export function cleanMuseText(raw) {
  if (!raw) return "";
  const stripped = String(raw)
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "")
    .replace(/<MUSE_RESULT_JSON>[\s\S]*?<\/MUSE_RESULT_JSON>/gi, "")
    .replace(/\[UNTRUSTED_PAGE_CONTENT[^\]]*\][^\n]*\n?/gi, "")
    .replace(/\[END_UNTRUSTED_PAGE_CONTENT[^\]]*\][^\n]*/gi, "")
    .replace(/\[\/UNTRUSTED_PAGE_CONTENT[^\]]*\]/gi, "")
    .replace(/\n*Content truncated at \d+\s*chars?\.[\s\S]*$/i, "")
    .replace(/\r\n/g, "\n")
    .replace(/([^\n#`])([ \t]+)(#{2,4}[ \t]+\S)/g, "$1\n\n$3")
    .trim();
  return sanitizeMessageText(stripped, { role: "assistant" });
}

export function isMusePlaceholderReply(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  return (
    s.includes("Muse 任务已在 BrowserOS") ||
    s.includes("已将消息提交至 Muse，但暂未检测到新回复") ||
    s.includes("未检测到在线的 BrowserOS MCP 服务") ||
    s.includes("检测到 BrowserOS 已运行，但 muse.ai 处于未登录状态")
  );
}

function toPlainPreview(raw, maxLen = 140) {
  return sharedToPlainPreview(cleanMuseText(raw), maxLen);
}

function extractMuseArtifactUrls(text) {
  const found = new Set();
  const str = String(text || "");
  for (const m of str.matchAll(/https?:\/\/muse\.ai\/library\/artifacts\/([a-z0-9-]{3,121})\/?/gi)) {
    found.add(`${MUSE_ORIGIN}/library/artifacts/${m[1]}`);
  }
  for (const m of str.matchAll(/\bmuse\.ai\/library\/artifacts\/([a-z0-9-]{3,121})\/?/gi)) {
    found.add(`${MUSE_ORIGIN}/library/artifacts/${m[1]}`);
  }
  return [...found];
}

function buildArtifactMarkdown({ title, url, summary, extraMarkdown = "" }) {
  const out = [];
  if (url) {
    out.push(`### [${title || "打开 Muse 在线空间"}](${url})`);
    out.push("");
    out.push(`- **在线地址**：[${url}](${url})`);
  }
  if (summary) {
    out.push(`- **核心摘要**：${summary}`);
  }
  if (extraMarkdown) {
    out.push("");
    out.push(extraMarkdown.trim());
  }
  return out.join("\n").trim();
}

function normalizeArtifact(item, fallbackUpdatedAt = Date.now()) {
  if (!item || typeof item !== "object") return null;
  const rawUrl = String(item.url || (String(item.path || "").startsWith("https://") ? item.path : "") || "").trim();
  const safeUrls = verifiedArtifactUrls([rawUrl]);
  const url = safeUrls[0] || (isPage(rawUrl, MUSE_ORIGIN) ? MUSE_ORIGIN : "");
  const title = String(item.title || item.name || "Muse 空间产物").trim().slice(0, 120);
  const summary = cleanMuseText(item.summary || "");
  const content =
    cleanMuseText(item.content || "") ||
    buildArtifactMarkdown({
      title,
      url,
      summary,
    });
  return {
    name: String(item.name || title),
    title,
    url,
    path: String(item.path || url || title),
    kind: String(item.kind || (url.includes("/library/artifacts/") ? "muse_space" : "muse_link")),
    summary: summary || toPlainPreview(content, 180),
    content,
    updatedAtMs: Number(item.updatedAtMs || fallbackUpdatedAt),
  };
}

function truncateUtf8(text, maxBytes = MAX_README_BYTES) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.byteLength <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8").trimEnd() + "\n…[truncated to 4KB]";
}

function buildConfinedWorkspaceReadmeSnapshot(cwd, allowedRoots = []) {
  if (!cwd || cwd === "__none__" || cwd === "__general__" || cwd === "__projectless__") return "";
  let confinedDir;
  try {
    confinedDir =
      Array.isArray(allowedRoots) && allowedRoots.length > 0
        ? assertPathUnderRoots(cwd, allowedRoots)
        : path.resolve(String(cwd));
  } catch {
    return "";
  }
  try {
    const dirStat = fs.statSync(confinedDir);
    if (!dirStat.isDirectory()) return "";
  } catch {
    return "";
  }

  let entries = [];
  try {
    entries = fs
      .readdirSync(confinedDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && !EXCLUDED_WORKSPACE_ENTRIES.has(e.name) && !SENSITIVE_ENTRY_RE.test(e.name))
      .slice(0, 36)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {}

  let readmeExcerpt = "";
  for (const candidate of ["README.md", "readme.md", "Readme.md"]) {
    const candidatePath = path.join(confinedDir, candidate);
    try {
      const lst = fs.lstatSync(candidatePath);
      if (!lst.isFile() || lst.isSymbolicLink()) continue;
      if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
        assertPathUnderRoots(candidatePath, [confinedDir]);
      }
      const fd = fs.openSync(candidatePath, "r");
      let raw = "";
      try {
        const buf = Buffer.alloc(MAX_README_BYTES + 256);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        raw = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      const redacted = raw.replace(/(password|secret|token|api[_-]?key)\s*[:=]\s*[^\s,"'`]+/gi, "$1=[REDACTED]");
      readmeExcerpt = truncateUtf8(redacted, MAX_README_BYTES).trim();
      if (readmeExcerpt) break;
    } catch {}
  }

  const lines = [
    `## 本地工程概览（${path.basename(confinedDir)}）`,
    `- 顶层目录结构：${entries.join(", ") || "（空）"}`,
  ];
  if (readmeExcerpt) {
    lines.push(`- README.md 摘要（<=4KB）：\n\`\`\`markdown\n${readmeExcerpt}\n\`\`\``);
  }
  return lines.join("\n");
}

function assembleMusePrompt({ prompt, museMode = "chat", contextPreset = "none", cwd = "__none__", allowedRoots = [] }) {
  const sections = [String(prompt || "").trim()];

  if (museMode === "artifact") {
    sections.push(
      "【执行形态要求：交互式看板/应用空间（Artifact/Space）】\n请围绕上述需求构建可交互网页空间（Space / Artifact，结构清晰、基于可核查真实信源，未核实项明确标注），并在回复中给出该空间的标题与在线入口链接。"
    );
  } else if (museMode === "scheduled_dashboard") {
    sections.push(
      "【执行形态要求：自动更新看板空间（Scheduled Dashboard）】\n请创建可交互网页看板空间（Space / Artifact），完成首轮真实联网检索与数据填充，并配置定时自动刷新任务，在回复中给出空间入口与刷新计划。"
    );
  }

  if (contextPreset === "workspace_readme") {
    const readmeCtx = buildConfinedWorkspaceReadmeSnapshot(cwd, allowedRoots);
    if (readmeCtx) {
      sections.push(`【附：本地工程概览快照】\n${readmeCtx}`);
    }
  }

  return sections.filter(Boolean).join("\n\n---\n\n");
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function splitReplyChunks(text, size = 96) {
  const str = String(text || "");
  if (!str) return [];
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

function setBoundedEntry(map, key, value, maxEntries = SESSION_CACHE_MAX_ENTRIES) {
  if (map.has(key)) map.delete(key);
  if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createMuseAdapter({
  config = {},
  discovery: _discovery,
  interactions: _interactions,
  fetchImpl = globalThis.fetch,
  readFileImpl = readFile,
  pollIntervalMs = 2500,
  maxPollAttempts = 24,
} = {}) {
  const homeDir = config.homeDir ? expandUserPath(String(config.homeDir)) : os.homedir();
  const dataDir = config.dataDir
    ? expandUserPath(String(config.dataDir))
    : path.join(homeDir, ".harness-hub");
  const sessionsDir = config.museSessionsDir
    ? expandUserPath(String(config.museSessionsDir))
    : path.join(dataDir, "muse-sessions");
  const deletedIdsFile = path.join(sessionsDir, ".deleted-ids.json");
  const runtimeFile =
    config.museBrowserosRuntimeFile === false || config.museBrowserosRuntimeFile === null
      ? ""
      : expandUserPath(
          String(config.museBrowserosRuntimeFile || path.join(homeDir, ".browserclaw", "runtime.json"))
        );

  const allowedRoots =
    Array.isArray(config.allowedRoots) && config.allowedRoots.length > 0
      ? config.allowedRoots
      : Array.isArray(config.workspaces)
      ? config.workspaces
      : [];

  const museSync = createMuseSync({ runtimeFile, fetchImpl, readFileImpl });
  const activeRunsByRunId = new Map();
  const activeRunBySessionId = new Map();
  const sessionFileCache = new Map();
  const watchersBySession = new Map();

  let probeState = {
    at: 0,
    checked: false,
    available: false,
    online: false,
    loggedIn: false,
    mode: "unprobed",
    detail: "",
  };
  let runtimeStatCache = { at: 0, valid: false };

  const notifyWatchers = (sessionId, event = { type: "session.updated" }) => {
    const listeners = watchersBySession.get(sessionId);
    if (!listeners || listeners.size === 0) return;
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {}
    }
  };

  const hasValidRuntimeEndpointSync = () => {
    if (!runtimeFile) return false;
    const now = Date.now();
    if (now - runtimeStatCache.at < 3000) return runtimeStatCache.valid;
    let valid = false;
    try {
      if (fs.existsSync(runtimeFile)) {
        const parsed = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
        endpointFromRuntime(parsed?.url);
        valid = true;
      }
    } catch {
      valid = false;
    }
    runtimeStatCache = { at: now, valid };
    return valid;
  };

  const ensureSessionsDir = () => {
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  };

  const sessionFilePath = (sessionId) => path.join(sessionsDir, `${safeSessionId(sessionId)}.json`);

  const loadDeletedIds = () => {
    try {
      if (!fs.existsSync(deletedIdsFile)) return new Set();
      const parsed = JSON.parse(fs.readFileSync(deletedIdsFile, "utf8"));
      return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
    } catch {
      return new Set();
    }
  };

  const saveDeletedIds = (idsSet) => {
    ensureSessionsDir();
    writeFileAtomicSync(deletedIdsFile, `${JSON.stringify([...idsSet], null, 2)}\n`, { mode: 0o600 });
  };

  const normalizeStoredRecord = (rec) => {
    const now = Date.now();
    const cleanId = safeSessionId(rec.id);
    const createdAtMs = Number(rec.createdAtMs || now);
    const updatedAtMs = Number(rec.updatedAtMs || createdAtMs);
    const museMode = MUSE_MODES.some((m) => m.id === rec.museMode) ? rec.museMode : "chat";
    const contextPreset = MUSE_CONTEXT_PRESETS.some((p) => p.id === rec.contextPreset) ? rec.contextPreset : "none";
    const messages = Array.isArray(rec.messages)
      ? rec.messages.map((m, idx) => ({
          id: String(m.id || `msg-${idx}`),
          role: m.role || "assistant",
          text: m.role === "user" ? sanitizeMessageText(String(m.text || ""), { role: "user" }) : cleanMuseText(m.text || ""),
          ...(m.title ? { title: String(m.title) } : {}),
          status: m.status || "completed",
          createdAtMs: Number(m.createdAtMs || updatedAtMs),
          collapsible: Boolean(m.collapsible ?? (m.role === "tool" || m.role === "reasoning")),
        }))
      : [];
    const artifacts = Array.isArray(rec.artifacts)
      ? rec.artifacts.map((a) => normalizeArtifact(a, updatedAtMs)).filter(Boolean)
      : [];
    const primaryArtifactUrl = String(
      rec.artifactUrl ||
        rec.museUrl ||
        artifacts.find((a) => a.url && a.url.includes("/library/artifacts/"))?.url ||
        artifacts.find((a) => a.url)?.url ||
        MUSE_ORIGIN
    ).trim();
    const lastPrimary = [...messages].reverse().find((m) => (m.role === "assistant" || m.role === "user") && m.text);
    const cwd = String(rec.cwd || "__none__");
    const projectName = rec.projectName || (cwd === "__none__" || !cwd ? "muse.ai 云端空间" : path.basename(cwd));
    const modeParts = [museMode];
    if (contextPreset !== "none") modeParts.push(contextPreset);
    const activeRunId = activeRunBySessionId.get(cleanId);

    return {
      id: cleanId,
      harness: "muse",
      title: String(rec.explicitName || rec.title || "Muse 研究会话").trim().slice(0, 96),
      ...(rec.explicitName ? { explicitName: String(rec.explicitName).trim().slice(0, 96) } : {}),
      preview: toPlainPreview(rec.preview || lastPrimary?.text || rec.title || "", 140),
      cwd,
      projectName,
      model: String(rec.model || "muse-auto"),
      museMode,
      contextPreset,
      modeSummary: String(rec.modeSummary || modeParts.join(" · ")),
      artifactUrl: primaryArtifactUrl,
      museUrl: primaryArtifactUrl,
      spaceUrl: primaryArtifactUrl,
      externalUrl: primaryArtifactUrl,
      status: activeRunId ? "running" : rec.status === "error" ? "error" : "idle",
      createdAtMs,
      updatedAtMs,
      archived: Boolean(rec.archived),
      pinned: Boolean(rec.pinned),
      groupId: rec.groupId ?? null,
      unread: Boolean(rec.unread),
      stepCount: Number(rec.stepCount ?? messages.length),
      progressText: rec.progressText ? toPlainPreview(rec.progressText, 100) : "",
      errorText: rec.errorText ? String(rec.errorText) : "",
      messages,
      artifacts,
    };
  };

  const toSessionSummary = (rec) => {
    const norm = normalizeStoredRecord(rec);
    const { messages: _m, artifacts: _a, ...summary } = norm;
    return {
      ...summary,
      artifactCount: norm.artifacts.length,
    };
  };

  const readSessionRecord = (sessionId) => {
    try {
      const cleanId = safeSessionId(sessionId);
      const fp = sessionFilePath(cleanId);
      const st = fs.statSync(fp, { bigint: true });
      const sig = `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      const cached = sessionFileCache.get(cleanId);
      if (cached && cached.sig === sig) {
        return structuredClone(cached.record);
      }
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      const normalized = normalizeStoredRecord({ ...parsed, id: cleanId });
      setBoundedEntry(sessionFileCache, cleanId, { sig, record: normalized });
      return structuredClone(normalized);
    } catch {
      return null;
    }
  };

  const writeSessionRecord = (record) => {
    ensureSessionsDir();
    const cleanId = safeSessionId(record.id);
    const deleted = loadDeletedIds();
    if (deleted.has(cleanId)) {
      deleted.delete(cleanId);
      saveDeletedIds(deleted);
    }
    const normalized = normalizeStoredRecord({ ...record, id: cleanId });
    const fp = sessionFilePath(cleanId);
    writeFileAtomicSync(fp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    try {
      const st = fs.statSync(fp, { bigint: true });
      setBoundedEntry(sessionFileCache, cleanId, {
        sig: `${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
        record: normalized,
      });
    } catch {
      sessionFileCache.delete(cleanId);
    }
    return structuredClone(normalized);
  };

  const countStoredSessions = () => {
    try {
      if (!fs.existsSync(sessionsDir)) return 0;
      const deleted = loadDeletedIds();
      return fs
        .readdirSync(sessionsDir)
        .filter((f) => f.endsWith(".json") && !f.startsWith(".") && !deleted.has(f.slice(0, -5))).length;
    } catch {
      return 0;
    }
  };

  const listAllowedWorkspaces = () => {
    const out = [
      {
        id: "__none__",
        name: "云端空间（https://muse.ai · 不绑定本地目录）",
        path: "__none__",
        kind: "cloud",
      },
    ];
    const seen = new Set();
    for (const root of Array.isArray(config.workspaces) ? config.workspaces : []) {
      try {
        const resolved = path.resolve(expandUserPath(String(root)));
        if (seen.has(resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue;
        seen.add(resolved);
        out.push({
          id: resolved,
          name: path.basename(resolved),
          path: resolved,
          kind: "folder",
        });
      } catch {}
    }
    return out;
  };

  const getProbeCacheKey = () =>
    [
      runtimeFile,
      sessionsDir,
      process.env.HARNESS_HUB_MUSE_BASE_URL || "",
      process.env.BROWSEROS_MCP_URL || "",
      process.env.HARNESS_HUB_BROWSEROS_RUNTIME_FILE || "",
      process.env.HOME || "",
    ].join("|");

  const computeProbe = async (cacheKey) => {
    const t0 = Date.now();
    const knownArtifactsCount = countStoredSessions();

    if (!runtimeFile) {
      const res = {
        id: "muse",
        name: "Muse (muse.ai)",
        checked: true,
        at: Date.now(),
        available: false,
        online: false,
        ok: false,
        loggedIn: false,
        browserOsOnline: false,
        mode: "disabled",
        detail: "未配置 BrowserOS MCP runtime.json",
        latencyMs: Date.now() - t0,
        url: MUSE_ORIGIN,
        endpoint: MUSE_ORIGIN,
        knownArtifactsCount,
      };
      probeState = res;
      sharedMuseProbeCache = { key: cacheKey, at: res.at, data: res };
      return res;
    }

    try {
      const envRuntimeUrl = String(process.env.BROWSEROS_MCP_URL || "").trim();
      const runtime = envRuntimeUrl
        ? { url: envRuntimeUrl }
        : JSON.parse(await readFileImpl(runtimeFile, "utf8"));
      const endpoint = endpointFromRuntime(runtime?.url);
      const callTool = await connect(endpoint, fetchImpl, AbortSignal.timeout(PROBE_TIMEOUT_MS));
      const list = await callTool("tabs", { action: "list" });
      const pages = Array.isArray(list?.structuredContent?.pages) ? list.structuredContent.pages : [];
      const selectable = pages.filter((tab) => tab?.ownership !== "other-agent" && /^\d{1,12}$/.test(String(tab?.page)));
      const museTabs = selectable.filter(
        (tab) => isPage(tab.url, MUSE_ORIGIN) && !new URL(tab.url).pathname.startsWith("/library/artifacts/")
      );
      const authTabs = selectable.filter((tab) => isPage(tab.url, MUSE_AUTH_ORIGIN));

      let online = true;
      let loggedIn = true;
      let mode = "browseros-ready";
      let detail = `BrowserOS MCP 在线（可直连 muse.ai · 已保存 ${knownArtifactsCount} 个会话）`;

      if (museTabs.length > 0) {
        mode = "browseros-neo";
        detail = `BrowserOS 已连接 muse.ai（标签 #${museTabs[0].page} · 已保存 ${knownArtifactsCount} 个会话）`;
      } else if (authTabs.length > 0) {
        const oneTap = await ensureMusePageOneTap(callTool, authTabs[0].page).catch(() => null);
        if (oneTap?.ok) {
          mode = "browseros-neo";
          detail = `BrowserOS 已通过快捷登录恢复 muse.ai 会话（标签 #${authTabs[0].page} · 已保存 ${knownArtifactsCount} 个会话）`;
        } else {
          online = false;
          loggedIn = false;
          mode = "login_required";
          detail = "BrowserOS 在线，但 muse.ai 需先完成登录（https://auth.muse.ai）";
        }
      }

      const res = {
        id: "muse",
        name: "Muse (muse.ai)",
        checked: true,
        at: Date.now(),
        available: true,
        online,
        ok: online,
        loggedIn,
        browserOsOnline: true,
        mode,
        detail,
        latencyMs: Date.now() - t0,
        url: MUSE_ORIGIN,
        endpoint: MUSE_ORIGIN,
        openTabsCount: museTabs.length,
        knownArtifactsCount,
      };
      probeState = res;
      sharedMuseProbeCache = { key: cacheKey, at: res.at, data: res };
      return res;
    } catch {
      const configuredOnDisk = hasValidRuntimeEndpointSync();
      const res = {
        id: "muse",
        name: "Muse (muse.ai)",
        checked: true,
        at: Date.now(),
        available: configuredOnDisk,
        online: false,
        ok: false,
        loggedIn: false,
        browserOsOnline: false,
        mode: "browseros_offline",
        detail: configuredOnDisk
          ? "BrowserOS MCP 当前离线（已配置 runtime.json，离线时将记录研究指令与概览）"
          : "未检测到运行中的 BrowserOS MCP 服务",
        latencyMs: Date.now() - t0,
        url: MUSE_ORIGIN,
        endpoint: MUSE_ORIGIN,
        knownArtifactsCount,
      };
      probeState = res;
      sharedMuseProbeCache = { key: cacheKey, at: res.at, data: res };
      return res;
    }
  };

  const runDeduplicatedProbe = (cacheKey) => {
    const inflight = sharedMuseProbeInFlight.get(cacheKey);
    if (inflight) {
      return inflight.then((res) => {
        probeState = res;
        return res;
      });
    }
    const task = computeProbe(cacheKey).finally(() => {
      if (sharedMuseProbeInFlight.get(cacheKey) === task) {
        sharedMuseProbeInFlight.delete(cacheKey);
      }
    });
    sharedMuseProbeInFlight.set(cacheKey, task);
    return task;
  };

  const probe = async ({ force = false } = {}) => {
    const cacheKey = getProbeCacheKey();
    const now = Date.now();
    if (!force && sharedMuseProbeCache.data && sharedMuseProbeCache.key === cacheKey) {
      const age = now - sharedMuseProbeCache.at;
      if (age < MUSE_PROBE_FRESH_TTL_MS) {
        probeState = sharedMuseProbeCache.data;
        return sharedMuseProbeCache.data;
      }
      if (age < MUSE_PROBE_SWR_MAX_MS) {
        probeState = sharedMuseProbeCache.data;
        void runDeduplicatedProbe(cacheKey).catch(() => {});
        return sharedMuseProbeCache.data;
      }
    }
    if (!force && probeState.checked && now - probeState.at < MUSE_PROBE_FRESH_TTL_MS) {
      return { ...probeState };
    }
    if (force) {
      return computeProbe(cacheKey);
    }
    return runDeduplicatedProbe(cacheKey);
  };

  const getDescriptor = () => {
    const runtimeConfigured = hasValidRuntimeEndpointSync();
    const available = probeState.checked
      ? Boolean(probeState.online || probeState.available || runtimeConfigured)
      : runtimeConfigured;
    return {
      id: "muse",
      name: "Muse (muse.ai)",
      category: "web",
      available,
      running: Boolean(activeRunsByRunId.size > 0 || probeState.online),
      remote: false,
      safeModes: MUSE_MODES.map((m) => m.id),
      defaultMode: "chat",
      supportsStreaming: true,
      supportsSessions: true,
      icon: "globe",
    };
  };

  const listModels = async () => MUSE_MODELS.map((m) => ({ ...m }));

  const getCapabilities = async () => {
    const p = await probe().catch(() => null);
    return {
      harness: "muse",
      defaultModel: "muse-auto",
      defaultMode: "chat",
      defaultContextPreset: "none",
      available: Boolean(p?.available),
      online: Boolean(p?.online),
      probeDetail: p?.detail || "",
      models: MUSE_MODELS.map((m) => ({ ...m })),
      modes: MUSE_MODES.map((m) => ({ ...m })),
      contextPresets: MUSE_CONTEXT_PRESETS.map((pItem) => ({ ...pItem })),
      workspaces: listAllowedWorkspaces(),
    };
  };

  const listSessions = async ({ search = "", limit = 80, cwd = "", archived = false } = {}) => {
    if (!fs.existsSync(sessionsDir)) return [];
    const deleted = loadDeletedIds();
    const q = String(search || "").trim().toLowerCase();
    const maxItems = Math.max(1, Math.min(Number(limit) || 80, 200));

    let files = [];
    try {
      files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
    } catch {
      return [];
    }

    const items = [];
    for (const file of files) {
      const id = file.slice(0, -5);
      if (deleted.has(id)) continue;
      const rec = readSessionRecord(id);
      if (!rec) continue;
      const sum = toSessionSummary(rec);
      if (!archived && sum.archived) continue;
      if (cwd && cwd !== "__none__" && sum.cwd && sum.cwd !== "__none__" && !sum.cwd.includes(cwd)) {
        continue;
      }
      if (
        q &&
        !sum.title.toLowerCase().includes(q) &&
        !sum.preview.toLowerCase().includes(q) &&
        !String(sum.artifactUrl || "").toLowerCase().includes(q)
      ) {
        continue;
      }
      items.push(sum);
    }

    items.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    return items.slice(0, maxItems);
  };

  const applySyncedReply = (rec, { replyText, artifactUrls = [] } = {}) => {
    const cleanReply = cleanMuseText(replyText || "");
    if (!cleanReply) return null;
    const discoveredUrls = Array.from(
      new Set([...verifiedArtifactUrls(artifactUrls), ...extractMuseArtifactUrls(cleanReply)])
    );
    const primaryUrl =
      discoveredUrls[0] ||
      (rec.artifactUrl && rec.artifactUrl.includes("/library/artifacts/") ? rec.artifactUrl : MUSE_ORIGIN);

    let finalReply = cleanReply;
    if (primaryUrl.includes("/library/artifacts/") && !finalReply.includes(primaryUrl)) {
      finalReply += `\n\n---\n**Muse 在线空间入口**：[${rec.title || "打开 Muse 空间"}](${primaryUrl})`;
    }

    const mergedArtifacts = Array.isArray(rec.artifacts) ? [...rec.artifacts] : [];
    for (const url of discoveredUrls) {
      if (mergedArtifacts.some((a) => a.url === url)) continue;
      const slug = url.split("/").pop() || "artifact";
      const artTitle = `${rec.title || "Muse 空间"} (${slug})`;
      const artSummary = toPlainPreview(finalReply, 180);
      mergedArtifacts.unshift(
        normalizeArtifact({
          name: artTitle,
          title: artTitle,
          url,
          path: url,
          kind: "muse_space",
          summary: artSummary,
          content: buildArtifactMarkdown({ title: artTitle, url, summary: artSummary }),
          updatedAtMs: Date.now(),
        })
      );
    }

    const messages = Array.isArray(rec.messages) ? rec.messages.map((m) => ({ ...m })) : [];
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    let asstIdx = -1;
    for (let i = messages.length - 1; i > lastUserIdx; i--) {
      if (messages[i]?.role === "assistant") {
        asstIdx = i;
        break;
      }
    }
    if (asstIdx >= 0) {
      messages[asstIdx] = {
        ...messages[asstIdx],
        text: finalReply,
        status: "completed",
        createdAtMs: Date.now(),
      };
    } else {
      messages.push({
        id: `asst-sync-${Date.now().toString(36)}`,
        role: "assistant",
        text: finalReply,
        status: "completed",
        createdAtMs: Date.now(),
      });
    }

    return writeSessionRecord({
      ...rec,
      status: "idle",
      errorText: "",
      preview: toPlainPreview(finalReply, 140),
      progressText: toPlainPreview(finalReply, 100),
      artifactUrl: primaryUrl,
      museUrl: primaryUrl,
      spaceUrl: primaryUrl,
      externalUrl: primaryUrl,
      updatedAtMs: Date.now(),
      messages,
      artifacts: mergedArtifacts,
    });
  };

  const syncSession = async (sessionId, { pageId } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const rec = readSessionRecord(cleanId);
    if (!rec) {
      const err = new Error(`Muse session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const lastUser = [...(rec.messages || [])].reverse().find((m) => m.role === "user" && m.text);
    if (!lastUser) return { status: "no_prompt", session: toSessionSummary(rec) };
    const candidatePrompts = Array.from(
      new Set([rec.lastSubmittedPrompt, lastUser.text].map((x) => String(x || "").trim()).filter(Boolean))
    );
    let lastSyncRes = { status: "disabled" };
    for (const candidate of candidatePrompts) {
      const res = await museSync.syncSession({ prompt: candidate, pageId });
      lastSyncRes = res;
      if (res.status === "synced" && res.replyText) {
        const updated = applySyncedReply(rec, res);
        if (updated) notifyWatchers(cleanId, { type: "session.updated", sessionId: cleanId });
        return {
          status: "synced",
          replyText: res.replyText,
          artifactUrls: res.artifactUrls || [],
          session: toSessionSummary(updated || rec),
        };
      }
      if (res.status === "browseros_offline" || res.status === "disabled" || res.status === "login_required") {
        break;
      }
    }
    return { ...lastSyncRes, session: toSessionSummary(rec) };
  };

  const getSessionDetail = async (sessionId, { limit = 160, sync = false, pageId } = {}) => {
    const cleanId = safeSessionId(sessionId);
    let rec = readSessionRecord(cleanId);
    if (!rec) {
      const err = new Error(`Muse session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const lastMsg = rec.messages[rec.messages.length - 1];
    const needsSync =
      sync ||
      (!activeRunBySessionId.has(cleanId) &&
        museSync.enabled &&
        lastMsg &&
        (lastMsg.role === "user" || (lastMsg.role === "assistant" && isMusePlaceholderReply(lastMsg.text))));

    if (needsSync && !activeRunBySessionId.has(cleanId)) {
      const syncRes = await syncSession(cleanId, { pageId }).catch(() => null);
      if (syncRes?.status === "synced") {
        rec = readSessionRecord(cleanId) || rec;
      }
    }

    const maxMsgs = Math.max(1, Math.min(Number(limit) || 160, 500));
    const activeRunId = activeRunBySessionId.get(cleanId);
    const activeTurnId = activeRunId ? activeRunsByRunId.get(activeRunId)?.turnId || activeRunId : null;
    return {
      session: toSessionSummary(rec),
      messages: rec.messages.slice(-maxMsgs).map((m) => ({ ...m })),
      artifacts: rec.artifacts.map((a) => ({ ...a })),
      canReply: true,
      activeTurnId,
    };
  };

  const driveBrowserOsSubmission = async ({ promptToSubmit, pageId, signal }) => {
    if (!runtimeFile) return { submitted: false, status: "disabled" };
    let openedTempPage = null;
    let callTool = null;
    try {
      const runtime = JSON.parse(await readFileImpl(runtimeFile, "utf8"));
      const endpoint = endpointFromRuntime(runtime?.url);
      callTool = await connect(endpoint, fetchImpl, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      const list = await callTool("tabs", { action: "list" });
      const pages = Array.isArray(list?.structuredContent?.pages) ? list.structuredContent.pages : [];
      const selectable = pages.filter(
        (tab) =>
          tab?.ownership !== "other-agent" &&
          /^\d{1,12}$/.test(String(tab?.page)) &&
          (pageId == null || String(tab.page) === String(pageId))
      );
      const authTab = selectable.find((tab) => isPage(tab.url, MUSE_AUTH_ORIGIN));
      let musePages = selectable.filter(
        (tab) => isPage(tab.url, MUSE_ORIGIN) && !new URL(tab.url).pathname.startsWith("/library/artifacts/")
      );
      if (authTab && musePages.length === 0) {
        const oneTap = await ensureMusePageOneTap(callTool, authTab.page).catch(() => null);
        if (!oneTap?.ok) {
          return { submitted: false, status: "login_required" };
        }
        const refreshed = await callTool("tabs", { action: "list" }).catch(() => null);
        const refreshedPages = Array.isArray(refreshed?.structuredContent?.pages) ? refreshed.structuredContent.pages : [];
        musePages = refreshedPages.filter(
          (tab) =>
            tab?.ownership !== "other-agent" &&
            /^\d{1,12}$/.test(String(tab?.page)) &&
            (pageId == null || String(tab.page) === String(pageId)) &&
            isPage(tab.url, MUSE_ORIGIN) &&
            !new URL(tab.url).pathname.startsWith("/library/artifacts/")
        );
      }
      let targetPage = musePages[0]?.page ?? null;
      if (targetPage == null && pageId == null) {
        const opened = await callTool("tabs", { action: "new", url: `${MUSE_ORIGIN}/` }).catch(() => null);
        if (opened?.structuredContent?.page != null && /^\d{1,12}$/.test(String(opened.structuredContent.page))) {
          targetPage = opened.structuredContent.page;
          openedTempPage = targetPage;
        }
      }
      if (targetPage == null) {
        return { submitted: false, status: "no_muse_tab" };
      }

      let snapText = extractSnapshotText(await callTool("snapshot", { page: targetPage }).catch(() => null));
      let refMatch = snapText.match(MUSE_COMPOSE_INPUT_RE) || (!MUSE_LOGIN_PROMPT_RE.test(snapText) ? snapText.match(MUSE_GENERIC_INPUT_RE) : null);
      if (!refMatch) {
        const oneTap = await ensureMusePageOneTap(callTool, targetPage).catch(() => null);
        if (oneTap?.ok) {
          snapText =
            typeof oneTap.snapText === "string" && oneTap.snapText
              ? oneTap.snapText
              : extractSnapshotText(await callTool("snapshot", { page: targetPage }).catch(() => null));
          refMatch = snapText.match(MUSE_COMPOSE_INPUT_RE) || snapText.match(MUSE_GENERIC_INPUT_RE);
        } else if (typeof oneTap?.snapText === "string" && oneTap.snapText) {
          snapText = oneTap.snapText;
        }
      }
      if (MUSE_LOGIN_PROMPT_RE.test(snapText) && !refMatch) {
        return { submitted: false, status: "login_required", openedTempPage, callTool };
      }
      if (!refMatch) {
        return { submitted: false, status: "unreadable_input", pageId: targetPage, openedTempPage, callTool };
      }
      const inputRef = refMatch[1];
      await callTool("act", { page: targetPage, kind: "fill", ref: inputRef, value: promptToSubmit, diff: "none" });
      await callTool("act", { page: targetPage, kind: "press", ref: inputRef, key: "Enter", diff: "none" });

      for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        await abortableDelay(pollIntervalMs, signal);
        const synced = await museSync.syncSession({ prompt: promptToSubmit, pageId: targetPage });
        if (synced.status === "synced" && synced.replyText) {
          return { submitted: true, status: "synced", ...synced, openedTempPage, callTool };
        }
        if (synced.status === "login_required") {
          return { submitted: false, status: "login_required", openedTempPage, callTool };
        }
      }
      return { submitted: true, status: "still_running", pageId: targetPage, openedTempPage, callTool };
    } catch (err) {
      if (signal?.aborted) throw err;
      return { submitted: false, status: "browseros_offline", openedTempPage, callTool };
    } finally {
      if (callTool && openedTempPage != null) {
        await callTool("tabs", { action: "close", page: openedTempPage }).catch(() => null);
      }
    }
  };

  const buildFallbackReply = ({ status, effectiveMode, effectivePreset, projectName, workspaceSummary }) => {
    const modeObj = MUSE_MODES.find((m) => m.id === effectiveMode) || MUSE_MODES[0];
    const presetObj = MUSE_CONTEXT_PRESETS.find((p) => p.id === effectivePreset) || MUSE_CONTEXT_PRESETS[0];
    const lines = [];
    if (status === "login_required") {
      lines.push("检测到 **BrowserOS MCP** 在线，但 **Muse (https://muse.ai)** 当前需要登录（`https://auth.muse.ai`）。");
      lines.push("");
      lines.push(`- **研究模式**：${modeObj.name}`);
      lines.push(`- **上下文预设**：${presetObj.name}`);
      lines.push(`- **关联工作区**：${projectName}`);
      lines.push("- **下一步**：请在 BrowserOS 中完成 [https://muse.ai](https://muse.ai) 登录后重新发起或打开会话自动同步回复。");
    } else if (status === "still_running") {
      lines.push("Muse 任务已在 **BrowserOS** 中提交并持续推进（复杂检索或看板构建耗时较长，可打开 [https://muse.ai](https://muse.ai) 查看实时进度，稍后重新打开本会话将自动同步最终回复与产物链接）。");
    } else {
      lines.push("未检测到在线的 **BrowserOS MCP** 服务，已在本地安全记录本次 Muse 研究任务与工程概览：");
      lines.push("");
      lines.push(`- **研究模式**：${modeObj.name}`);
      lines.push(`- **上下文预设**：${presetObj.name}`);
      lines.push(`- **关联工作区**：${projectName}`);
      lines.push(`- **在线工作台**：[${MUSE_ORIGIN}](${MUSE_ORIGIN})`);
      lines.push("- **下一步**：启动 BrowserOS 并登录 [https://muse.ai](https://muse.ai) 后，可直接投递并在 Harness Hub 中自动同步回复与 Space 链接。");
    }
    if (workspaceSummary) {
      lines.push("");
      lines.push(workspaceSummary);
    }
    return lines.join("\n");
  };

  const startTurn = async ({
    runId,
    sessionId,
    title = "",
    cwd = "__none__",
    prompt = "",
    model = "muse-auto",
    mode = "",
    museMode = "",
    contextPreset = "none",
    pageId,
    onEvent,
  } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const effectiveModeRaw = String(museMode || mode || "chat").trim();
    const effectiveMode = MUSE_MODES.some((m) => m.id === effectiveModeRaw) ? effectiveModeRaw : "chat";
    const effectivePresetRaw = String(contextPreset || "none").trim();
    const effectivePreset = MUSE_CONTEXT_PRESETS.some((p) => p.id === effectivePresetRaw)
      ? effectivePresetRaw
      : "none";

    let effectiveCwd =
      !cwd || cwd === "__none__" || cwd === "__general__" || cwd === "__projectless__"
        ? "__none__"
        : String(cwd).trim();
    if (effectiveCwd !== "__none__" && allowedRoots.length > 0) {
      effectiveCwd = assertPathUnderRoots(effectiveCwd, allowedRoots);
    }
    const projectName = effectiveCwd === "__none__" ? "muse.ai 云端空间" : path.basename(effectiveCwd);
    const resolvedModel = String(model || "muse-auto");
    const sid = sessionId
      ? safeSessionId(sessionId)
      : `muse-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

    if (activeRunBySessionId.has(sid)) {
      const err = new Error("Muse session already has an active turn");
      err.statusCode = 409;
      throw err;
    }

    const turnId = `muse_turn_${randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const controller = new AbortController();
    activeRunsByRunId.set(activeKey, { runId: activeKey, sessionId: sid, turnId, controller });
    activeRunBySessionId.set(sid, activeKey);

    const now = Date.now();
    const existing = readSessionRecord(sid);
    const initialTitle =
      String(title || "").trim().slice(0, 96) ||
      existing?.explicitName ||
      existing?.title ||
      toPlainPreview(cleanPrompt, 48) ||
      "Muse 研究会话";
    const initialArtifactUrl = existing?.artifactUrl || MUSE_ORIGIN;

    const userMsg = {
      id: `msg_${randomBytes(4).toString("hex")}`,
      role: "user",
      text: cleanPrompt,
      status: "completed",
      createdAtMs: now,
    };

    const workspaceSummary =
      effectivePreset === "workspace_readme"
        ? buildConfinedWorkspaceReadmeSnapshot(effectiveCwd, allowedRoots)
        : "";
    const assembledPrompt = assembleMusePrompt({
      prompt: cleanPrompt,
      museMode: effectiveMode,
      contextPreset: effectivePreset,
      cwd: effectiveCwd,
      allowedRoots,
    });

    const baseMessages = Array.isArray(existing?.messages) ? [...existing.messages, userMsg] : [userMsg];
    const baseArtifacts = Array.isArray(existing?.artifacts) ? [...existing.artifacts] : [];

    writeSessionRecord({
      ...existing,
      id: sid,
      harness: "muse",
      title: initialTitle,
      ...(String(title || "").trim() ? { explicitName: String(title || "").trim().slice(0, 96) } : {}),
      cwd: effectiveCwd,
      projectName,
      model: resolvedModel,
      museMode: effectiveMode,
      contextPreset: effectivePreset,
      artifactUrl: initialArtifactUrl,
      museUrl: initialArtifactUrl,
      status: "running",
      createdAtMs: existing?.createdAtMs || now,
      updatedAtMs: now,
      lastSubmittedPrompt: assembledPrompt,
      messages: baseMessages,
      artifacts: baseArtifacts,
    });

    emit({
      type: "turn.started",
      runId: activeKey,
      harness: "muse",
      sessionId: sid,
      turnId,
      model: resolvedModel,
      mode: effectiveMode,
      museMode: effectiveMode,
      contextPreset: effectivePreset,
      projectName,
      artifactUrl: initialArtifactUrl,
      museUrl: initialArtifactUrl,
      externalUrl: initialArtifactUrl,
      timestampMs: now,
    });
    emit({
      type: "message.created",
      runId: activeKey,
      harness: "muse",
      sessionId: sid,
      message: { ...userMsg },
    });

    const assistantMsg = {
      id: `msg_${randomBytes(4).toString("hex")}`,
      role: "assistant",
      text: "",
      status: "running",
      createdAtMs: Date.now(),
    };

    try {
      if (workspaceSummary) {
        const toolMsg = {
          id: `msg_${randomBytes(4).toString("hex")}`,
          role: "tool",
          title: `muse.context.workspace_readme (${projectName})`,
          text: workspaceSummary,
          status: "completed",
          createdAtMs: Date.now(),
          collapsible: true,
        };
        baseMessages.push(toolMsg);
        emit({
          type: "message.created",
          runId: activeKey,
          harness: "muse",
          sessionId: sid,
          message: { ...toolMsg },
        });
      }

      let syncRes = { status: "disabled", replyText: "", artifactUrls: [] };
      if (museSync.enabled) {
        syncRes = await museSync.syncSession({ prompt: assembledPrompt, pageId });
        if (syncRes.status === "not_found" && assembledPrompt !== cleanPrompt) {
          const directSync = await museSync.syncSession({ prompt: cleanPrompt, pageId });
          if (directSync.status === "synced") syncRes = directSync;
        }
        if (syncRes.status === "not_found" || syncRes.status === "no_muse_tab" || syncRes.status === "login_required") {
          const driven = await driveBrowserOsSubmission({
            promptToSubmit: assembledPrompt,
            pageId,
            signal: controller.signal,
          });
          if (driven.status === "synced") {
            syncRes = driven;
          } else if (driven.status) {
            syncRes = { status: driven.status, replyText: "", artifactUrls: [] };
          }
        }
      }

      probeState = {
        ...probeState,
        checked: true,
        at: Date.now(),
        available: syncRes.status !== "disabled" && syncRes.status !== "browseros_offline" ? true : hasValidRuntimeEndpointSync(),
        online: syncRes.status === "synced" || syncRes.status === "still_running",
        loggedIn: syncRes.status !== "login_required" && syncRes.status !== "browseros_offline" && syncRes.status !== "disabled",
      };

      const discoveredUrls = Array.from(
        new Set([
          ...verifiedArtifactUrls(syncRes.artifactUrls || []),
          ...extractMuseArtifactUrls(syncRes.replyText || ""),
        ])
      );
      const primaryUrl = discoveredUrls[0] || initialArtifactUrl || MUSE_ORIGIN;

      let finalReply =
        syncRes.status === "synced" && syncRes.replyText
          ? cleanMuseText(syncRes.replyText)
          : buildFallbackReply({
              status: syncRes.status,
              effectiveMode,
              effectivePreset,
              projectName,
              workspaceSummary,
            });

      if (primaryUrl.includes("/library/artifacts/") && !finalReply.includes(primaryUrl)) {
        finalReply += `\n\n---\n**Muse 在线空间入口**：[${initialTitle}](${primaryUrl})`;
      }

      emit({
        type: "message.created",
        runId: activeKey,
        harness: "muse",
        sessionId: sid,
        message: { ...assistantMsg },
      });

      for (const delta of splitReplyChunks(finalReply, 120)) {
        if (controller.signal.aborted) throw new Error("aborted");
        assistantMsg.text += delta;
        emit({
          type: "message.delta",
          runId: activeKey,
          harness: "muse",
          sessionId: sid,
          messageId: assistantMsg.id,
          role: "assistant",
          delta,
          text: assistantMsg.text,
        });
      }

      assistantMsg.status = "completed";
      const mergedArtifacts = [...baseArtifacts];
      for (const url of discoveredUrls) {
        if (mergedArtifacts.some((a) => a.url === url)) continue;
        const slug = url.split("/").pop() || "artifact";
        const artTitle = `${initialTitle} (${slug})`;
        const artSummary = toPlainPreview(finalReply, 180);
        mergedArtifacts.unshift(
          normalizeArtifact({
            name: artTitle,
            title: artTitle,
            url,
            path: url,
            kind: "muse_space",
            summary: artSummary,
            content: buildArtifactMarkdown({ title: artTitle, url, summary: artSummary }),
            updatedAtMs: Date.now(),
          })
        );
      }

      activeRunsByRunId.delete(activeKey);
      if (activeRunBySessionId.get(sid) === activeKey) activeRunBySessionId.delete(sid);

      const finalRecord = writeSessionRecord({
        ...existing,
        id: sid,
        harness: "muse",
        title: initialTitle,
        ...(String(title || "").trim() ? { explicitName: String(title || "").trim().slice(0, 96) } : {}),
        cwd: effectiveCwd,
        projectName,
        model: resolvedModel,
        museMode: effectiveMode,
        contextPreset: effectivePreset,
        artifactUrl: primaryUrl,
        museUrl: primaryUrl,
        spaceUrl: primaryUrl,
        externalUrl: primaryUrl,
        status: "idle",
        errorText: "",
        preview: toPlainPreview(finalReply, 140),
        progressText: toPlainPreview(finalReply, 100),
        createdAtMs: existing?.createdAtMs || now,
        updatedAtMs: Date.now(),
        lastSubmittedPrompt: assembledPrompt,
        messages: [...baseMessages, { ...assistantMsg }],
        artifacts: mergedArtifacts,
      });

      const summary = toSessionSummary(finalRecord);
      emit({ type: "message.completed", runId: activeKey, harness: "muse", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", harness: "muse", sessionId: sid, session: summary });
      emit({
        type: "turn.completed",
        runId: activeKey,
        harness: "muse",
        sessionId: sid,
        turnId,
        reply: finalReply,
        artifactUrl: primaryUrl,
        artifacts: mergedArtifacts,
        timestampMs: Date.now(),
      });
      notifyWatchers(sid, { type: "session.updated", sessionId: sid });

      return {
        sessionId: sid,
        turnId,
        reply: finalReply,
        projectName,
        cwd: effectiveCwd,
        model: resolvedModel,
        museMode: effectiveMode,
        contextPreset: effectivePreset,
        artifactUrl: primaryUrl,
        museUrl: primaryUrl,
      };
    } catch (err) {
      activeRunsByRunId.delete(activeKey);
      if (activeRunBySessionId.get(sid) === activeKey) activeRunBySessionId.delete(sid);

      if (controller.signal.aborted) {
        assistantMsg.status = "completed";
        if (!assistantMsg.text) assistantMsg.text = "[已中断 Muse 任务]";
        const interruptedRec = writeSessionRecord({
          ...existing,
          id: sid,
          harness: "muse",
          title: initialTitle,
          cwd: effectiveCwd,
          projectName,
          model: resolvedModel,
          museMode: effectiveMode,
          contextPreset: effectivePreset,
          artifactUrl: initialArtifactUrl,
          museUrl: initialArtifactUrl,
          status: "idle",
          createdAtMs: existing?.createdAtMs || now,
          updatedAtMs: Date.now(),
          lastSubmittedPrompt: assembledPrompt,
          messages: [...baseMessages, { ...assistantMsg }],
          artifacts: baseArtifacts,
        });
        emit({ type: "message.completed", runId: activeKey, harness: "muse", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "session.updated", harness: "muse", sessionId: sid, session: toSessionSummary(interruptedRec) });
        emit({
          type: "turn.completed",
          runId: activeKey,
          harness: "muse",
          sessionId: sid,
          turnId,
          interrupted: true,
          reply: assistantMsg.text,
          timestampMs: Date.now(),
        });
        notifyWatchers(sid, { type: "session.updated", sessionId: sid });
        return { sessionId: sid, turnId, interrupted: true, reply: assistantMsg.text };
      }

      const errText = err?.message || String(err);
      writeSessionRecord({
        ...existing,
        id: sid,
        harness: "muse",
        title: initialTitle,
        cwd: effectiveCwd,
        projectName,
        model: resolvedModel,
        museMode: effectiveMode,
        contextPreset: effectivePreset,
        artifactUrl: initialArtifactUrl,
        museUrl: initialArtifactUrl,
        status: "error",
        errorText: errText,
        createdAtMs: existing?.createdAtMs || now,
        updatedAtMs: Date.now(),
        lastSubmittedPrompt: assembledPrompt,
        messages: baseMessages,
        artifacts: baseArtifacts,
      });
      throw err;
    }
  };

  const interruptTurn = async ({ runId = "", sessionId = "" } = {}) => {
    const key = runId || (sessionId ? activeRunBySessionId.get(sessionId) : "") || "";
    const entry = key ? activeRunsByRunId.get(key) : null;
    if (!entry) return { ok: false };
    entry.controller.abort();
    activeRunsByRunId.delete(entry.runId);
    if (activeRunBySessionId.get(entry.sessionId) === entry.runId) {
      activeRunBySessionId.delete(entry.sessionId);
    }
    return { ok: true };
  };

  const renameSession = async (sessionId, title) => {
    const cleanId = safeSessionId(sessionId);
    const cleanTitle = String(title || "").trim().slice(0, 96);
    if (!cleanTitle) return { ok: false };
    const rec = readSessionRecord(cleanId);
    if (!rec) return { ok: false };
    const updated = writeSessionRecord({
      ...rec,
      title: cleanTitle,
      explicitName: cleanTitle,
      updatedAtMs: Date.now(),
    });
    notifyWatchers(cleanId, { type: "session.updated", sessionId: cleanId });
    return { ok: true, title: updated.title, session: toSessionSummary(updated) };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    const activeKey = activeRunBySessionId.get(cleanId);
    if (activeKey) {
      await interruptTurn({ runId: activeKey, sessionId: cleanId }).catch(() => null);
    }
    const deleted = loadDeletedIds();
    deleted.add(cleanId);
    saveDeletedIds(deleted);
    sessionFileCache.delete(cleanId);
    try {
      const fp = sessionFilePath(cleanId);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
    notifyWatchers(cleanId, { type: "session.deleted", sessionId: cleanId });
    return { ok: true };
  };

  const watchSession = (sessionId, notify) => {
    if (typeof notify !== "function") return () => {};
    const cleanId = safeSessionId(sessionId);
    let set = watchersBySession.get(cleanId);
    if (!set) {
      set = new Set();
      watchersBySession.set(cleanId, set);
    }
    set.add(notify);
    return () => {
      const cur = watchersBySession.get(cleanId);
      if (!cur) return;
      cur.delete(notify);
      if (cur.size === 0) watchersBySession.delete(cleanId);
    };
  };

  const isSessionIdle = async (sessionId) => !activeRunBySessionId.has(safeSessionId(sessionId));
  const hasActiveRun = (runId) => Boolean(runId && activeRunsByRunId.has(runId));

  return {
    id: "muse",
    getDescriptor,
    getCapabilities,
    probe,
    hasActiveRun,
    listModels,
    listSessions,
    getSessionDetail,
    syncSession,
    startTurn,
    interruptTurn,
    renameSession,
    deleteSession,
    watchSession,
    isSessionIdle,
  };
}

export async function probeMuse({ force = false, config = {}, fetchImpl = globalThis.fetch, readFileImpl = readFile } = {}) {
  return createMuseAdapter({ config, fetchImpl, readFileImpl }).probe({ force });
}

