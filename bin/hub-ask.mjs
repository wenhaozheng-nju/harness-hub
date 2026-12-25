#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { parseRemoteHarnessId } from "../server/adapters/remote-node.mjs";
import { createCliTranslator, resolveLang } from "../server/lib/cli-i18n.mjs";
import { expandUserPath } from "../server/lib/platform.mjs";

const DEFAULT_HUB_URL = process.env.HARNESS_HUB_URL || "http://127.0.0.1:18788";
const DEFAULT_TOKEN_FILE =
  expandUserPath(process.env.HARNESS_HUB_RELAY_TOKEN_FILE || "") ||
  path.join(os.homedir(), ".harness-hub", "relay-token");

const VALUE_FLAGS = new Set([
  "harness",
  "limit",
  "search",
  "turns",
  "session",
  "from",
  "model",
  "cwd",
  "title",
  "mode",
  "timeout",
  "depth",
  "chain",
  "note",
  "url",
  "token-file",
  "lang",
  "agent",
  "effort",
  "thinking",
]);

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
        continue;
      }
      const key = arg.slice(2);
      if (VALUE_FLAGS.has(key)) {
        if (i + 1 >= argv.length || argv[i + 1] === "--") {
          throw new Error(`Missing value for flag --${key}`);
        }
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function readOptionalRelayToken(tokenFile) {
  try {
    const expanded = expandUserPath(String(tokenFile || ""));
    if (!expanded) return "";
    const tok = fs.readFileSync(path.resolve(expanded), "utf8").trim();
    return tok || "";
  } catch {
    return "";
  }
}

function isRemoteTargetHarness(harnessId) {
  const clean = String(harnessId || "").trim().toLowerCase();
  if (!clean) return false;
  return clean.startsWith("remote:") || clean.startsWith("remote--") || Boolean(parseRemoteHarnessId(clean));
}

function resolveCliCwd(rawCwd, targetHarness) {
  if (rawCwd === undefined || rawCwd === null || typeof rawCwd === "boolean") return undefined;
  const trimmed = String(rawCwd).trim();
  if (!trimmed) return undefined;
  if (isRemoteTargetHarness(targetHarness)) {
    return trimmed;
  }
  const expanded = expandUserPath(trimmed);
  return expanded ? path.resolve(expanded) : undefined;
}

function requestHubJson({ baseUrl, token, method = "GET", reqPath, body = null, timeoutMs = 120_000, t }) {
  const target = new URL(reqPath, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const isHttps = target.protocol === "https:";
  const transport = isHttps ? https : http;
  const payload = body !== null ? Buffer.from(JSON.stringify(body), "utf8") : null;

  return new Promise((resolve, reject) => {
    const headers = {
      Accept: "application/json",
      Origin: target.origin,
    };
    if (token) {
      headers.Authorization = "Bearer " + token;
    }
    if (payload) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = String(payload.length);
    }
    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { ok: false, error: raw || t("ask.err.invalidJson") };
          }
          resolve({ status: res.statusCode || 0, data: parsed });
        });
      }
    );
    req.setTimeout(Math.max(5000, timeoutMs + 5000), () => {
      req.destroy(new Error(t("ask.err.timeout")));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSessionSpec(spec, t) {
  const s = String(spec || "").trim();
  if (!s) return { harness: "", sessionId: "" };
  const idx = s.lastIndexOf(":");
  if (idx <= 0 || idx === s.length - 1) {
    throw new Error(t("ask.err.invalidSpec", { spec: s }));
  }
  return { harness: s.slice(0, idx).trim().toLowerCase(), sessionId: s.slice(idx + 1).trim() };
}

function assertOk(res) {
  if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
    const msg = res.data?.error || "HTTP " + res.status;
    throw new Error(msg);
  }
  return res.data;
}

function formatHelp(t) {
  const base = t("ask.help");
  const extra =
    t.lang === "zh"
      ? [
          "",
          "扩展选项:",
          "  send / handoff 支持: [--context] [--agent <id>] [--effort <level>] [--thinking <level>]",
          "  wait 支持: [--no-wait] [--timeout <ms>]",
          "  read 优先调用 /api/cross-harness/snippet，不支持时自动回退至会话详情接口。",
        ].join("\n")
      : [
          "",
          "Extended Options:",
          "  send / handoff: [--context] [--agent <id>] [--effort <level>] [--thinking <level>]",
          "  wait:           [--no-wait] [--timeout <ms>]",
          "  read:           prefers /api/cross-harness/snippet and falls back to session detail.",
        ].join("\n");
  return base + extra;
}

async function fetchRelayStatus({ baseUrl, token, relayId, shouldWait, timeoutMs, t }) {
  const qs = new URLSearchParams({
    wait: shouldWait ? "1" : "0",
    timeoutMs: String(timeoutMs),
  });
  let res = await requestHubJson({
    baseUrl,
    token,
    reqPath: "/api/cross-harness/relays/" + encodeURIComponent(relayId) + "?" + qs.toString(),
    timeoutMs: shouldWait ? timeoutMs : 15_000,
    t,
  });
  if (res.status === 404) {
    res = await requestHubJson({
      baseUrl,
      token,
      reqPath: "/api/cross-harness/relay/" + encodeURIComponent(relayId) + "?" + qs.toString(),
      timeoutMs: shouldWait ? timeoutMs : 15_000,
      t,
    });
  }
  const data = assertOk(res);
  return data.relay || data;
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  const t = createCliTranslator(resolveLang({ flagLang: flags.lang }));
  const cmd = (positionals[0] || "").toLowerCase();
  if (flags.help || !cmd || cmd === "help") {
    console.log(formatHelp(t));
    return;
  }

  const baseUrl = String(flags.url || DEFAULT_HUB_URL);
  const token = readOptionalRelayToken(flags["token-file"] || DEFAULT_TOKEN_FILE);
  const asJson = Boolean(flags.json);

  if (cmd === "list") {
    const qs = new URLSearchParams();
    if (flags.harness) qs.set("harness", String(flags.harness));
    if (flags.limit) qs.set("limit", String(flags.limit));
    if (flags.search) qs.set("search", String(flags.search));
    const data = assertOk(
      await requestHubJson({ baseUrl, token, reqPath: "/api/sessions?" + qs.toString(), t })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    for (const s of data.sessions || []) {
      console.log([s.harness + ":" + s.id, "[" + s.status + "]", s.title || t("ask.untitled")].join("  "));
    }
    return;
  }

  if (cmd === "read") {
    const harness = positionals[1];
    const sessionId = positionals[2];
    if (!harness || !sessionId) throw new Error(t("ask.err.usageRead"));
    const turns = Math.max(1, Number(flags.turns) || 6);

    // Prefer /api/cross-harness/snippet, falling back gracefully to /api/sessions/:harness/:id
    const snippetQs = new URLSearchParams({
      harness: String(harness),
      sessionId: String(sessionId),
      turns: String(turns),
    });
    if (flags.mode) snippetQs.set("mode", String(flags.mode));

    const snippetRes = await requestHubJson({
      baseUrl,
      token,
      reqPath: "/api/cross-harness/snippet?" + snippetQs.toString(),
      t,
    });

    if (
      snippetRes.status >= 200 &&
      snippetRes.status < 300 &&
      snippetRes.data?.ok !== false &&
      typeof snippetRes.data?.snippet === "string"
    ) {
      const data = snippetRes.data;
      if (asJson) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log("# " + (data.title || sessionId) + " (" + (data.harness || harness) + ":" + (data.sessionId || sessionId) + ")");
      if (data.cwd) console.log("cwd: " + data.cwd);
      console.log("\n" + (data.snippet || ""));
      return;
    }

    const limit = Math.max(2, turns * 2);
    const data = assertOk(
      await requestHubJson({
        baseUrl,
        token,
        reqPath:
          "/api/sessions/" +
          encodeURIComponent(harness) +
          "/" +
          encodeURIComponent(sessionId) +
          "?limit=" +
          limit,
        t,
      })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log("# " + (data.session?.title || sessionId) + " (" + harness + ":" + sessionId + ")");
    for (const m of data.messages || []) {
      console.log("\n[" + m.role + "]\n" + (m.text || ""));
    }
    return;
  }

  if (cmd === "send") {
    const toHarness = positionals[1];
    const prompt = positionals.slice(2).join(" ").trim();
    if (!toHarness || !prompt) {
      throw new Error(t("ask.err.usageSend"));
    }
    const from = flags.from ? parseSessionSpec(flags.from, t) : { harness: "", sessionId: "" };
    const wait = !flags["no-wait"];
    const timeoutMs = Number(flags.timeout) || 60_000;
    const depth = Number(flags.depth ?? process.env.HARNESS_HUB_RELAY_DEPTH ?? 0);
    const chain = String(flags.chain ?? process.env.HARNESS_HUB_RELAY_CHAIN ?? "");
    const data = assertOk(
      await requestHubJson({
        baseUrl,
        token,
        method: "POST",
        reqPath: "/api/cross-harness/relay",
        timeoutMs: wait ? timeoutMs : 30_000,
        t,
        body: {
          fromHarness: from.harness,
          fromSessionId: from.sessionId,
          toHarness,
          toSessionId: flags.session || "",
          prompt,
          model: flags.model,
          cwd: resolveCliCwd(flags.cwd, toHarness || flags.harness),
          mode: flags.mode,
          ...(flags.title ? { title: String(flags.title) } : {}),
          ...(flags.context ? { includeSourceContext: true } : {}),
          ...(flags.turns ? { recentTurns: Number(flags.turns) } : {}),
          ...(flags.agent ? { agentId: String(flags.agent) } : {}),
          ...(flags.effort ? { reasoningEffort: String(flags.effort) } : {}),
          ...(flags.thinking ? { thinking: String(flags.thinking) } : {}),
          wait,
          timeoutMs,
          depth,
          chain,
        },
      })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (data.reply) {
      console.log(data.reply);
    } else {
      console.log(
        t("ask.relayStarted", {
          relayId: data.relayId,
          harness: data.harness,
          sessionId: data.sessionId,
        })
      );
    }
    return;
  }

  if (cmd === "wait") {
    const relayId = positionals[1];
    if (!relayId) throw new Error(t("ask.err.usageWait"));
    const shouldWait = !flags["no-wait"];
    const timeoutMs = Number(flags.timeout) || 60_000;

    let latest = null;
    if (!shouldWait) {
      latest = await fetchRelayStatus({ baseUrl, token, relayId, shouldWait: false, timeoutMs: 15_000, t });
    } else {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const remaining = Math.max(500, deadline - Date.now());
        latest = await fetchRelayStatus({ baseUrl, token, relayId, shouldWait: true, timeoutMs: remaining, t });
        if (!latest || latest.status !== "running") break;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    if (asJson) {
      console.log(JSON.stringify(latest, null, 2));
      return;
    }
    console.log(latest?.reply || t("ask.statusLine", { status: latest?.status || t("ask.statusUnknown") }));
    return;
  }

  if (cmd === "handoff") {
    const fromSpec = positionals[1];
    const toHarness = positionals[2];
    if (!fromSpec || !toHarness) {
      throw new Error(t("ask.err.usageHandoff"));
    }
    const from = parseSessionSpec(fromSpec, t);
    const endpoint = flags.preview ? "/api/cross-harness/handoff/preview" : "/api/cross-harness/handoff";
    const data = assertOk(
      await requestHubJson({
        baseUrl,
        token,
        method: "POST",
        reqPath: endpoint,
        t,
        body: {
          sourceHarness: from.harness,
          sourceSessionId: from.sessionId,
          targetHarness: toHarness,
          mode: flags.mode || "summary",
          maxTurns: Number(flags.turns) || 6,
          includeDiff: Boolean(flags.diff),
          note: flags.note || "",
          title: flags.title || "",
          cwd: resolveCliCwd(flags.cwd, toHarness || flags.harness),
          model: flags.model,
          ...(flags.context ? { includeSourceContext: true } : {}),
          ...(flags.agent ? { agentId: String(flags.agent) } : {}),
          ...(flags.effort ? { reasoningEffort: String(flags.effort) } : {}),
          ...(flags.thinking ? { thinking: String(flags.thinking) } : {}),
        },
      })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (flags.preview) {
      console.log(data.prompt || "");
    } else {
      console.log(
        t("ask.handoffStarted", {
          harness: data.harness,
          sessionId: data.sessionId,
          runId: data.runId,
        })
      );
    }
    return;
  }

  if (cmd === "links") {
    const qs = new URLSearchParams();
    if (positionals[1] && positionals[2]) {
      qs.set("harness", positionals[1]);
      qs.set("sessionId", positionals[2]);
    }
    if (flags.limit) qs.set("limit", String(flags.limit));
    const data = assertOk(
      await requestHubJson({ baseUrl, token, reqPath: "/api/cross-harness/links?" + qs.toString(), t })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const items = Array.isArray(data.links)
      ? data.links
      : Array.isArray(data.recent)
      ? data.recent
      : [...(data.links?.incoming || []), ...(data.links?.outgoing || [])];
    for (const l of items) {
      console.log(
        [l.kind, l.from.harness + ":" + l.from.sessionId, "->", l.to.harness + ":" + l.to.sessionId].join(" ")
      );
    }
    return;
  }

  throw new Error(t("ask.err.unknownCmd", { cmd }));
}

main().catch((err) => {
  const { flags } = parseArgs(process.argv.slice(2));
  const t = createCliTranslator(resolveLang({ flagLang: flags.lang }));
  console.error(t("ask.err.prefix"), err?.message || err);
  process.exit(1);
});
