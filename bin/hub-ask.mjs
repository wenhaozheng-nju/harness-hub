#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const DEFAULT_HUB_URL = process.env.HARNESS_HUB_URL || "http://127.0.0.1:18788";
const DEFAULT_TOKEN_FILE =
  process.env.HARNESS_HUB_RELAY_TOKEN_FILE ||
  path.join(os.homedir(), ".harness-hub", "relay-token");

const USAGE = [
  "hub-ask - Cross-harness session collaboration CLI (zero dependencies)",
  "",
  "Usage:",
  "  hub-ask list [--harness <id>] [--limit <n>] [--search <q>] [--json]",
  "  hub-ask read <harness> <sessionId> [--turns <n>] [--json]",
  "  hub-ask send <toHarness> <prompt...> [--session <id>] [--from <h:id>] [--model <m>] [--cwd <dir>] [--mode <mode>] [--wait|--no-wait] [--timeout <ms>] [--depth <n>] [--chain <a,b>] [--json]",
  "  hub-ask wait <relayId> [--timeout <ms>] [--json]",
  "  hub-ask handoff <fromH:fromId> <toHarness> [--mode summary|recent] [--turns <n>] [--diff] [--note <text>] [--title <t>] [--cwd <dir>] [--model <m>] [--preview] [--json]",
  "  hub-ask links [<harness> <sessionId>] [--limit <n>] [--json]",
  "",
  "Environment:",
  "  HARNESS_HUB_URL               Hub base URL (default http://127.0.0.1:18788)",
  "  HARNESS_HUB_RELAY_TOKEN_FILE  Loopback relay Bearer token path",
  "  HARNESS_HUB_RELAY_DEPTH       Default relay recursion depth",
  "  HARNESS_HUB_RELAY_CHAIN       Comma-separated visited session chain",
].join("\n");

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
      if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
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
    const tok = fs.readFileSync(path.resolve(tokenFile), "utf8").trim();
    return tok || "";
  } catch {
    return "";
  }
}

function requestHubJson({ baseUrl, token, method = "GET", reqPath, body = null, timeoutMs = 120_000 }) {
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
            parsed = { ok: false, error: raw || "Invalid JSON response" };
          }
          resolve({ status: res.statusCode || 0, data: parsed });
        });
      }
    );
    req.setTimeout(Math.max(5000, timeoutMs + 5000), () => {
      req.destroy(new Error("Request to Harness Hub timed out"));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSessionSpec(spec) {
  const s = String(spec || "").trim();
  if (!s) return { harness: "", sessionId: "" };
  const idx = s.lastIndexOf(":");
  if (idx <= 0 || idx === s.length - 1) {
    throw new Error("Invalid session spec (expected <harness>:<sessionId>): " + s);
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

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  const cmd = (positionals[0] || "").toLowerCase();
  if (flags.help || !cmd || cmd === "help") {
    console.log(USAGE);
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
      await requestHubJson({ baseUrl, token, reqPath: "/api/sessions?" + qs.toString() })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    for (const s of data.sessions || []) {
      console.log([s.harness + ":" + s.id, "[" + s.status + "]", s.title || "(untitled)"].join("  "));
    }
    return;
  }

  if (cmd === "read") {
    const harness = positionals[1];
    const sessionId = positionals[2];
    if (!harness || !sessionId) throw new Error("Usage: hub-ask read <harness> <sessionId>");
    const limit = Math.max(2, (Number(flags.turns) || 6) * 2);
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
      throw new Error("Usage: hub-ask send <toHarness> <prompt...>");
    }
    const from = flags.from ? parseSessionSpec(flags.from) : { harness: "", sessionId: "" };
    const wait = !flags["no-wait"];
    const timeoutMs = Number(flags.timeout) || 60_000;
    const data = assertOk(
      await requestHubJson({
        baseUrl,
        token,
        method: "POST",
        reqPath: "/api/cross-harness/relay",
        timeoutMs,
        body: {
          fromHarness: from.harness,
          fromSessionId: from.sessionId,
          toHarness,
          toSessionId: flags.session || "",
          prompt,
          model: flags.model,
          cwd: flags.cwd,
          mode: flags.mode,
          wait,
          timeoutMs,
          depth: Number(flags.depth ?? process.env.HARNESS_HUB_RELAY_DEPTH ?? 0),
          chain: String(flags.chain ?? process.env.HARNESS_HUB_RELAY_CHAIN ?? ""),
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
      console.log("Relay started: relayId=" + data.relayId + " session=" + data.harness + ":" + data.sessionId);
    }
    return;
  }

  if (cmd === "wait") {
    const relayId = positionals[1];
    if (!relayId) throw new Error("Usage: hub-ask wait <relayId>");
    const deadline = Date.now() + (Number(flags.timeout) || 60_000);
    let latest = null;
    while (Date.now() < deadline) {
      const data = assertOk(
        await requestHubJson({
          baseUrl,
          token,
          reqPath: "/api/cross-harness/relays/" + encodeURIComponent(relayId),
        })
      );
      latest = data.relay;
      if (!latest || latest.status !== "running") break;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (asJson) {
      console.log(JSON.stringify(latest, null, 2));
      return;
    }
    console.log(latest?.reply || ("Status: " + (latest?.status || "unknown")));
    return;
  }

  if (cmd === "handoff") {
    const fromSpec = positionals[1];
    const toHarness = positionals[2];
    if (!fromSpec || !toHarness) {
      throw new Error("Usage: hub-ask handoff <fromH:fromId> <toHarness>");
    }
    const from = parseSessionSpec(fromSpec);
    const endpoint = flags.preview ? "/api/cross-harness/handoff/preview" : "/api/cross-harness/handoff";
    const data = assertOk(
      await requestHubJson({
        baseUrl,
        token,
        method: "POST",
        reqPath: endpoint,
        body: {
          sourceHarness: from.harness,
          sourceSessionId: from.sessionId,
          targetHarness: toHarness,
          mode: flags.mode || "summary",
          maxTurns: Number(flags.turns) || 6,
          includeDiff: Boolean(flags.diff),
          note: flags.note || "",
          title: flags.title || "",
          cwd: flags.cwd,
          model: flags.model,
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
      console.log("Handoff started: " + data.harness + ":" + data.sessionId + " (runId=" + data.runId + ")");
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
      await requestHubJson({ baseUrl, token, reqPath: "/api/cross-harness/links?" + qs.toString() })
    );
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    for (const l of data.links || []) {
      console.log(
        [l.kind, l.from.harness + ":" + l.from.sessionId, "->", l.to.harness + ":" + l.to.sessionId].join(" ")
      );
    }
    return;
  }

  throw new Error("Unknown subcommand: " + cmd);
}

main().catch((err) => {
  console.error("hub-ask error:", err?.message || err);
  process.exit(1);
});
