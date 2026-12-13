#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { APP_VERSION, loadConfig, saveConfigFile } from "../server/config.mjs";
import { createAuthManager } from "../server/lib/auth.mjs";
import { generateQr } from "../server/lib/qr.mjs";

const HELP_TEXT = [
  "harness-hub v" + APP_VERSION + " - Unified Cross-Harness AI Console (Zero Dependencies)",
  "",
  "Usage:",
  "  harness-hub [start] [options]",
  "  harness-hub init [--with-examples] [--data-dir <dir>] [--memory-dir <dir>] [--config <path>]",
  "  harness-hub discover [--timeout <ms>] [--json] [--no-mdns]",
  "",
  "Start Options:",
  "  --host <addr>       Bind address (default: 127.0.0.1; --lan binds 0.0.0.0)",
  "  --port <num>        HTTP port (default: 18788, use 0 for ephemeral port)",
  "  --lan               Bind 0.0.0.0, require salted scrypt login, print LAN URLs & QR code",
  "  --mode <hub|node>   Run full console (hub) or lightweight LAN peer agent (node)",
  "  --demo              Enable built-in bilingual Demo Playground harness",
  "  --name <label>      Friendly instance name announced on LAN via mDNS",
  "  --no-mdns           Disable UDP multicast mDNS discovery/announcement",
  "  --config <path>     Path to JSON configuration file",
  "  --data-dir <dir>    State directory (default: ~/.harness-hub)",
  "  --memory-dir <dir>  Unified Memory directory (default: <data-dir>/memory)",
  "  --username <name>   Login username when auth is enabled (default: admin)",
  "  --password <pass>   Bootstrap login password (stored only as salted scrypt hash)",
  "  --node-token <tok>  Optional shared Bearer token for LAN node endpoints",
  "  -v, --version       Print version",
  "  -h, --help          Show this help message",
  "",
  "Examples:",
  "  harness-hub --demo",
  "  harness-hub --lan",
  "  harness-hub --mode node --name workstation",
  "  harness-hub discover --json",
  "  harness-hub init --with-examples",
].join("\n");

const VALUE_FLAGS = new Set([
  "host",
  "port",
  "mode",
  "name",
  "config",
  "data-dir",
  "memory-dir",
  "username",
  "password",
  "node-token",
  "timeout",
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
    if (arg === "-v" || arg === "--version") {
      flags.version = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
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

function flagsToConfigOverrides(flags) {
  const overrides = {};
  if (flags.host !== undefined) overrides.host = String(flags.host);
  if (flags.port !== undefined) overrides.port = Number(flags.port);
  if (flags.lan) overrides.lan = true;
  if (flags.mode !== undefined) overrides.mode = String(flags.mode);
  if (flags.demo) overrides.demo = true;
  if (flags.name !== undefined) overrides.instanceName = String(flags.name);
  if (flags["no-mdns"]) {
    overrides.mdns = false;
    overrides.noMdns = true;
  }
  if (flags.config !== undefined) overrides.configFile = String(flags.config);
  if (flags["data-dir"] !== undefined) overrides.dataDir = String(flags["data-dir"]);
  if (flags["memory-dir"] !== undefined) overrides.memoryDir = String(flags["memory-dir"]);
  if (flags.username !== undefined) overrides.username = String(flags.username);
  if (flags.password !== undefined) overrides.password = String(flags.password);
  if (flags["node-token"] !== undefined) overrides.nodeToken = String(flags["node-token"]);
  return overrides;
}

function formatTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length))
  );
  const pad = (s, w) => String(s ?? "").padEnd(w, " ");
  const lines = [
    headers.map((h, i) => pad(h, widths[i])).join("  "),
    widths.map((w) => "-".repeat(w)).join("  "),
  ];
  for (const row of rows) {
    lines.push(row.map((cell, i) => pad(cell, widths[i])).join("  "));
  }
  return lines.join("\n");
}

async function cmdInit(flags) {
  const overrides = flagsToConfigOverrides(flags);
  const config = loadConfig(overrides);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

  const savedConfig = saveConfigFile(config.configFile, {
    host: config.host,
    port: config.port,
    mode: config.mode,
    lan: config.lan,
    demo: config.demo,
    mdns: config.mdns,
    instanceName: config.instanceName,
    dataDir: config.dataDir,
    memoryDir: config.memoryDir,
    username: config.username,
    workspaces: config.workspaces,
  });

  const auth = createAuthManager({
    authFile: config.authFile,
    username: config.username,
    password: config.password,
    authRequired: true,
  });

  const { createMemoryService } = await import("../server/memory/index.mjs");
  const memory = createMemoryService({
    memoryDir: config.memoryDir,
    workspaces: config.workspaces,
  });
  const memResult = await memory.ensureInitialized({
    withExamples: Boolean(flags["with-examples"]),
  });

  console.log("Harness Hub initialized successfully:");
  console.log("  Config file : " + savedConfig);
  console.log("  Auth file   : " + config.authFile + " (salted scrypt hash, mode 0600)");
  console.log("  Username    : " + auth.username);
  if (auth.generatedPassword) {
    console.log("  Password    : " + auth.generatedPassword + "  (save this; shown once)");
  }
  console.log("  Memory dir  : " + (memResult?.memoryDir || config.memoryDir));
  if (Array.isArray(memResult?.createdFiles) && memResult.createdFiles.length > 0) {
    console.log("  Created     : " + memResult.createdFiles.join(", "));
  }
}

async function cmdDiscover(flags) {
  const overrides = flagsToConfigOverrides(flags);
  const config = loadConfig(overrides);
  const timeoutMs = Math.max(200, Math.min(15_000, Number(flags.timeout) || 3000));

  const { createDiscoveryService } = await import("../server/discovery/index.mjs");
  const discovery = createDiscoveryService(config);
  try {
    await discovery.start();
    if (config.mdns) {
      await new Promise((resolve) => setTimeout(resolve, timeoutMs));
    }
    const snapshot = await discovery.discoverAll({ fresh: true });
    if (flags.json) {
      console.log(JSON.stringify(snapshot, null, 2));
      return;
    }

    console.log("Harness Hub Discovery (" + snapshot.host.instanceName + " / " + snapshot.host.platform + ")");
    console.log("");
    console.log("Local Harnesses:");
    console.log(
      formatTable(
        ["ID", "Name", "Status", "Default Mode", "Version"],
        (snapshot.localHarnesses || []).map((h) => [
          h.id,
          h.name,
          h.running ? "running" : h.available ? "available" : "not found",
          h.safeDefaultMode || "-",
          h.version || "-",
        ])
      )
    );
    console.log("");
    console.log("Desktop & Web Apps:");
    console.log(
      formatTable(
        ["ID", "Name", "Kind", "Status", "Connector"],
        (snapshot.apps || []).map((a) => [
          a.id,
          a.name,
          a.kind,
          a.running ? "running" : a.installed ? "installed" : "web",
          a.connectorType,
        ])
      )
    );
    console.log("");
    console.log("LAN Peers (" + (snapshot.lanPeers || []).length + "):");
    if ((snapshot.lanPeers || []).length === 0) {
      console.log("  None discovered on LAN yet. Start peer machines with: harness-hub --mode node");
    } else {
      console.log(
        formatTable(
          ["Node ID", "Name", "Endpoint", "Status", "Harnesses"],
          snapshot.lanPeers.map((p) => [
            p.nodeId,
            p.name,
            p.host + ":" + p.port,
            p.online ? "online" : "offline",
            (p.harnesses || []).join(",") || "-",
          ])
        )
      );
    }
  } finally {
    await discovery.stop().catch(() => {});
  }
}

async function cmdStart(flags) {
  const overrides = flagsToConfigOverrides(flags);
  const { createHubServer } = await import("../server/index.mjs");
  const hub = await createHubServer(overrides);
  const snap = hub.discovery.getSnapshot();
  const availHarnesses = (snap.localHarnesses || [])
    .filter((h) => h.available)
    .map((h) => h.id);

  console.log("Harness Hub v" + hub.config.version + " started (" + hub.config.mode + " mode)");
  console.log("  Local URL   : " + hub.url);
  if (hub.lanUrls.length > 0 && (hub.config.lan || hub.config.mode === "node")) {
    for (const u of hub.lanUrls) {
      console.log("  LAN URL     : " + u);
    }
  }
  console.log("  Instance    : " + hub.config.instanceName + " (" + (snap.host?.nodeId || "local") + ")");
  console.log("  Harnesses   : " + (availHarnesses.length > 0 ? availHarnesses.join(", ") : "none detected"));
  console.log("  mDNS LAN    : " + (hub.config.mdns ? "enabled (_harness-hub._tcp.local)" : "disabled"));
  console.log("  Memory dir  : " + hub.config.memoryDir);

  if (hub.config.demo) {
    console.log("  Demo mode   : enabled (bilingual starter sessions ready)");
  }

  if (hub.config.mode === "node") {
    console.log(
      "  Node access : " +
        (hub.config.nodeToken
          ? "protected by optional HARNESS_HUB_NODE_TOKEN"
          : "direct trusted-LAN auto-discovery enabled")
    );
  } else if (hub.config.authRequired) {
    console.log("  Auth        : required (salted scrypt, username=" + hub.auth.username + ")");
    if (hub.generatedPassword) {
      console.log("  Password    : " + hub.generatedPassword + "  (generated once; stored hashed in auth.json)");
    }
  }

  if (hub.config.lan && hub.config.mode === "hub") {
    const qrTarget = hub.lanUrls[0] || hub.url;
    try {
      const qr = generateQr(qrTarget, { quietZone: 1 });
      console.log("");
      console.log("Scan from iPhone / iPad (" + qrTarget + "):");
      console.log(qr.ascii);
    } catch {
      // Skip QR rendering if URL exceeds capacity.
    }
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await hub.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    console.log(APP_VERSION);
    return;
  }
  if (flags.help) {
    console.log(HELP_TEXT);
    return;
  }
  const sub = (positionals[0] || "start").toLowerCase();
  if (sub === "init") {
    await cmdInit(flags);
  } else if (sub === "discover") {
    await cmdDiscover(flags);
  } else if (sub === "start") {
    await cmdStart(flags);
  } else if (sub === "help") {
    console.log(HELP_TEXT);
  } else {
    console.error("Unknown command: " + sub);
    console.error("Run 'harness-hub --help' for usage.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("harness-hub error:", err?.message || err);
  process.exit(1);
});
