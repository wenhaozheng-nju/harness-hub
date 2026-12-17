#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { APP_VERSION, loadConfig, saveConfigFile } from "../server/config.mjs";
import { createAuthManager } from "../server/lib/auth.mjs";
import { createCliTranslator, resolveLang } from "../server/lib/cli-i18n.mjs";
import { generateQr } from "../server/lib/qr.mjs";

const VALUE_FLAGS = new Set([
  "host",
  "port",
  "mode",
  "name",
  "lang",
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
  if (flags["local-only"]) overrides.localOnly = true;
  if (flags.mode !== undefined) overrides.mode = String(flags.mode);
  if (flags.demo) overrides.demo = true;
  if (flags.name !== undefined) overrides.instanceName = String(flags.name);
  if (flags.lang !== undefined) overrides.lang = String(flags.lang);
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

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str ?? "")) {
    const cp = ch.codePointAt(0) || 0;
    w += cp >= 0x1100 && ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xac00 && cp <= 0xd7af)) ? 2 : 1;
  }
  return w;
}

function formatTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? "")))
  );
  const pad = (s, w) => {
    const text = String(s ?? "");
    return text + " ".repeat(Math.max(0, w - displayWidth(text)));
  };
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
  const t = createCliTranslator(config.lang);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

  const savedConfig = saveConfigFile(config.configFile, {
    host: config.host,
    port: config.port,
    mode: config.mode,
    lan: config.lan,
    demo: config.demo,
    mdns: config.mdns,
    ...(config.explicitLang ? { lang: config.explicitLang } : {}),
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

  console.log(t("hub.init.success"));
  console.log(t("hub.init.configFile", { path: savedConfig }));
  console.log(t("hub.init.authFile", { path: config.authFile }));
  console.log(t("hub.init.username", { username: auth.username }));
  if (auth.generatedPassword) {
    console.log(t("hub.init.password", { password: auth.generatedPassword }));
  }
  console.log(t("hub.init.lang", { lang: config.lang }));
  console.log(t("hub.init.memoryDir", { dir: memResult?.memoryDir || config.memoryDir }));
  if (Array.isArray(memResult?.createdFiles) && memResult.createdFiles.length > 0) {
    console.log(t("hub.init.created", { files: memResult.createdFiles.join(", ") }));
  }
}

async function cmdDiscover(flags) {
  const overrides = flagsToConfigOverrides(flags);
  const config = loadConfig(overrides);
  const t = createCliTranslator(config.lang);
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

    console.log(
      t("hub.discover.header", {
        name: snapshot.host.instanceName,
        platform: snapshot.host.platform,
      })
    );
    console.log("");
    console.log(t("hub.discover.localHarnesses"));
    console.log(
      formatTable(
        [
          t("hub.discover.col.id"),
          t("hub.discover.col.name"),
          t("hub.discover.col.status"),
          t("hub.discover.col.defaultMode"),
          t("hub.discover.col.version"),
        ],
        (snapshot.localHarnesses || []).map((h) => [
          h.id,
          h.name,
          h.running
            ? t("hub.discover.status.running")
            : h.available
            ? t("hub.discover.status.available")
            : t("hub.discover.status.notFound"),
          h.safeDefaultMode || "-",
          h.version || "-",
        ])
      )
    );
    console.log("");
    console.log(t("hub.discover.apps"));
    console.log(
      formatTable(
        [
          t("hub.discover.col.id"),
          t("hub.discover.col.name"),
          t("hub.discover.col.kind"),
          t("hub.discover.col.status"),
          t("hub.discover.col.connector"),
        ],
        (snapshot.apps || []).map((a) => [
          a.id,
          a.name,
          a.kind,
          a.running
            ? t("hub.discover.status.running")
            : a.installed
            ? t("hub.discover.status.installed")
            : t("hub.discover.status.web"),
          a.connectorType,
        ])
      )
    );
    console.log("");
    console.log(t("hub.discover.lanPeers", { count: (snapshot.lanPeers || []).length }));
    if ((snapshot.lanPeers || []).length === 0) {
      console.log(t("hub.discover.lanEmpty"));
    } else {
      console.log(
        formatTable(
          [
            t("hub.discover.col.nodeId"),
            t("hub.discover.col.name"),
            t("hub.discover.col.endpoint"),
            t("hub.discover.col.status"),
            t("hub.discover.col.harnesses"),
          ],
          snapshot.lanPeers.map((p) => [
            p.nodeId,
            p.name,
            p.host.includes(":") && !p.host.startsWith("[") ? `[${p.host}]:${p.port}` : `${p.host}:${p.port}`,
            p.online ? t("hub.discover.status.online") : t("hub.discover.status.offline"),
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
  overrides.defaultAntigravity = true;
  const { createHubServer } = await import("../server/index.mjs");
  const hub = await createHubServer(overrides);
  const t = createCliTranslator(hub.config.lang);
  const snap = hub.discovery.getSnapshot();
  const availHarnesses = (snap.localHarnesses || [])
    .filter((h) => h.available)
    .map((h) => h.id);

  console.log(t("hub.start.banner", { version: hub.config.version, mode: hub.config.mode }));
  console.log(t("hub.start.localUrl", { url: hub.url }));
  if (hub.lanUrls.length > 0 && (hub.config.lan || hub.config.mode === "node")) {
    for (const u of hub.lanUrls) {
      console.log(t("hub.start.lanUrl", { url: u }));
    }
  }
  console.log(
    t("hub.start.instance", {
      name: hub.config.instanceName,
      nodeId: snap.host?.nodeId || "local",
    })
  );
  console.log(
    t("hub.start.harnesses", {
      list: availHarnesses.length > 0 ? availHarnesses.join(", ") : t("hub.start.harnessesNone"),
    })
  );
  console.log(
    t("hub.start.mdns", {
      state: hub.config.mdns ? t("hub.start.mdnsEnabled") : t("hub.start.mdnsDisabled"),
    })
  );
  console.log(t("hub.start.memoryDir", { dir: hub.config.memoryDir }));
  console.log(t("hub.start.lang", { lang: hub.config.lang }));

  if (hub.config.demo) {
    console.log(t("hub.start.demoEnabled"));
  }

  if (hub.config.mode === "node") {
    console.log(
      t("hub.start.nodeAccess", {
        state: hub.config.nodeToken
          ? t("hub.start.nodeAccessToken")
          : t("hub.start.nodeAccessDirect"),
      })
    );
  } else if (hub.config.authRequired) {
    console.log(t("hub.start.authRequired", { username: hub.auth.username }));
    if (hub.generatedPassword) {
      console.log(t("hub.start.generatedPassword", { password: hub.generatedPassword }));
    }
  }

  if (hub.config.lan && hub.config.mode === "hub") {
    const qrTarget = hub.lanUrls[0] || hub.url;
    try {
      const qr = generateQr(qrTarget, { quietZone: 1 });
      console.log("");
      console.log(t("hub.start.qrTitle", { url: qrTarget }));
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
  process.once("SIGHUP", shutdown);
  if (process.platform === "win32") process.once("SIGBREAK", shutdown);
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  const t = createCliTranslator(resolveLang({ flagLang: flags.lang }));
  if (flags.version) {
    console.log(APP_VERSION);
    return;
  }
  if (flags.help) {
    console.log(t("hub.help", { version: APP_VERSION }));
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
    console.log(t("hub.help", { version: APP_VERSION }));
  } else {
    console.error(t("hub.err.unknownCommand", { cmd: sub }));
    console.error(t("hub.err.helpHint"));
    process.exit(1);
  }
}

main().catch((err) => {
  const { flags } = parseArgs(process.argv.slice(2));
  const t = createCliTranslator(resolveLang({ flagLang: flags.lang }));
  console.error(t("hub.err.prefix"), err?.message || err);
  process.exit(1);
});
