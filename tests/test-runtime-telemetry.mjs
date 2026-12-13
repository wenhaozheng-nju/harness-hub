#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import {
  collectHostResources,
  getHubHealthMetrics,
  readHarnessConfigSummaries,
  readLocalSqliteUsageRollups,
  readOpenClawCronJobs,
} from "../server/lib/runtime-telemetry.mjs";
import {
  discoverLocalHarnesses,
  probeTcpPort,
  probeTcpPortDetailed,
} from "../server/discovery/local.mjs";
import { createOpenClawAdapter } from "../server/adapters/openclaw.mjs";
import { createGeminiAdapter } from "../server/adapters/gemini.mjs";
import { createOllamaAdapter } from "../server/adapters/ollama.mjs";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  [ok] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
}

await test("collectHostResources returns valid cross-platform numeric CPU/RAM/disk/uptime fields", async () => {
  const res = await collectHostResources();
  assert.ok(res && typeof res === "object");
  assert.equal(typeof res.hostname, "string");
  assert.ok(res.hostname.length > 0);
  assert.equal(res.platform, process.platform);
  assert.equal(res.arch, process.arch);
  assert.equal(res.nodeVersion, process.version);
  assert.equal(typeof res.uptimeSeconds, "number");
  assert.ok(Number.isFinite(res.uptimeSeconds) && res.uptimeSeconds >= 0);

  // CPU
  assert.ok(res.cpu && Number.isInteger(res.cpu.cores) && res.cpu.cores >= 1);
  assert.ok(Array.isArray(res.cpu.loadAvg) && res.cpu.loadAvg.length === 3);
  for (const val of res.cpu.loadAvg) {
    assert.equal(typeof val, "number");
    assert.ok(Number.isFinite(val) && val >= 0);
  }
  assert.equal(res.cpu.load1m, res.cpu.loadAvg[0]);
  assert.equal(res.cpu.load5m, res.cpu.loadAvg[1]);
  assert.equal(res.cpu.load15m, res.cpu.loadAvg[2]);

  // Memory
  assert.ok(res.memory && res.memory.totalBytes > 0);
  assert.ok(res.memory.usedBytes >= 0 && res.memory.usedBytes <= res.memory.totalBytes);
  assert.ok(res.memory.freeBytes >= 0 && res.memory.freeBytes <= res.memory.totalBytes);
  assert.ok(res.memory.usedPct >= 0 && res.memory.usedPct <= 100);

  // Disk
  assert.ok(res.disk && typeof res.disk.available === "boolean");
  if (res.disk.available) {
    assert.ok(res.disk.totalBytes > 0);
    assert.ok(res.disk.usedBytes >= 0 && res.disk.usedBytes <= res.disk.totalBytes);
    assert.ok(res.disk.freeBytes >= 0 && res.disk.freeBytes <= res.disk.totalBytes);
    assert.ok(res.disk.usedPct >= 0 && res.disk.usedPct <= 100);
  }
});

await test("readOpenClawCronJobs reads temp jobs.json and scrubs secrets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-cron-json-"));
  try {
    const emptyRes = await readOpenClawCronJobs({ openclawHome: tmpDir });
    assert.equal(emptyRes.available, false);
    assert.equal(emptyRes.source, "none");
    assert.deepEqual(emptyRes.jobs, []);

    const cronDir = path.join(tmpDir, "cron");
    fs.mkdirSync(cronDir, { recursive: true });

    const secretTok = "sk-proj-1234567890abcdefghijklmnop";
    const ghTok = "ghp_1234567890abcdefghijklmnopqrstuv";
    fs.writeFileSync(
      path.join(cronDir, "jobs.json"),
      JSON.stringify({
        jobs: [
          {
            id: "job-daily-sync",
            name: "Daily Market Sync",
            description: `Sync data with Authorization: Bearer ${secretTok}`,
            agentId: "main",
            enabled: true,
            schedule: { kind: "cron", expr: "30 8 * * 1-5", tz: "Asia/Shanghai" },
            state: {
              lastStatus: "error",
              lastRunAtMs: 1765000000000,
              lastDurationMs: 4200,
              lastError: `Upstream failed using token=${ghTok} and api_key=${secretTok}`,
            },
          },
          {
            id: "job-interval",
            name: "Health Check",
            agentId: "ops",
            enabled: false,
            schedule: { kind: "every", everyMs: 3600000 },
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(cronDir, "receipts.json"),
      JSON.stringify([
        {
          jobId: "job-interval",
          status: "ok",
          startedAtMs: 1765001000000,
          finishedAtMs: 1765001002500,
          errorText: "",
        },
      ])
    );

    const res = await readOpenClawCronJobs({ openclawHome: tmpDir });
    assert.equal(res.available, true);
    assert.equal(res.source, "jobs.json");
    assert.equal(res.jobs.length, 2);

    const syncJob = res.jobs.find((j) => j.id === "job-daily-sync");
    assert.ok(syncJob);
    assert.equal(syncJob.enabled, true);
    assert.equal(syncJob.agentId, "main");
    assert.equal(syncJob.schedule, "30 8 * * 1-5 (Asia/Shanghai)");
    assert.equal(syncJob.lastStatus, "error");
    assert.equal(syncJob.lastStartedAtMs, 1765000000000);
    assert.equal(syncJob.lastDurationMs, 4200);
    assert.ok(!syncJob.errorText.includes(secretTok), "errorText must scrub OpenAI secret");
    assert.ok(!syncJob.errorText.includes(ghTok), "errorText must scrub GitHub secret");
    assert.ok(!syncJob.description.includes(secretTok), "description must scrub Bearer secret");
    assert.ok(syncJob.errorText.includes("[REDACTED]"));

    const intJob = res.jobs.find((j) => j.id === "job-interval");
    assert.ok(intJob);
    assert.equal(intJob.enabled, false);
    assert.equal(intJob.schedule, "every 1h");
    assert.equal(intJob.lastStatus, "ok");
    assert.equal(intJob.lastStartedAtMs, 1765001000000);
    assert.equal(intJob.lastDurationMs, 2500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("readOpenClawCronJobs reads temp read-only SQLite openclaw.sqlite and scrubs secrets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-cron-sql-"));
  try {
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const dbPath = path.join(stateDir, "openclaw.sqlite");

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE cron_jobs (
        store_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        enabled INTEGER NOT NULL,
        agent_id TEXT,
        job_json TEXT NOT NULL,
        state_json TEXT NOT NULL DEFAULT '{}',
        schedule_identity TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (store_key, job_id)
      );
      CREATE TABLE cron_run_receipts (
        receipt_id TEXT PRIMARY KEY,
        store_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER,
        error_text TEXT
      );
    `);

    const leakedKey = "sk-ant-abcdef1234567890abcdef1234";
    db.prepare(
      "INSERT INTO cron_jobs (store_key, job_id, name, description, enabled, agent_id, job_json, state_json, schedule_identity, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "default",
      "sql-job-1",
      "Nightly Digest",
      `Runs with key ${leakedKey}`,
      1,
      "analyst",
      JSON.stringify({ schedule: { kind: "cron", expr: "0 22 * * *", tz: "UTC" } }),
      "{}",
      "0 22 * * *",
      0,
      1765005000000
    );
    db.prepare(
      "INSERT INTO cron_run_receipts (receipt_id, store_key, job_id, status, started_at_ms, finished_at_ms, error_text) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "rcpt-1",
      "default",
      "sql-job-1",
      "error",
      1765005000000,
      1765005007500,
      `Auth failed: Bearer ${leakedKey}`
    );
    db.close();

    const res = await readOpenClawCronJobs({ openclawHome: tmpDir });
    assert.equal(res.available, true);
    assert.equal(res.source, "sqlite");
    assert.equal(res.jobs.length, 1);
    const job = res.jobs[0];
    assert.equal(job.id, "sql-job-1");
    assert.equal(job.name, "Nightly Digest");
    assert.equal(job.agentId, "analyst");
    assert.equal(job.enabled, true);
    assert.equal(job.schedule, "0 22 * * * (UTC)");
    assert.equal(job.lastStatus, "error");
    assert.equal(job.lastStartedAtMs, 1765005000000);
    assert.equal(job.lastDurationMs, 7500);
    assert.ok(!job.errorText.includes(leakedKey), "SQLite errorText must scrub secrets");
    assert.ok(!job.description.includes(leakedKey), "SQLite description must scrub secrets");
    assert.ok(job.errorText.includes("[REDACTED]"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("readLocalSqliteUsageRollups aggregates 24h/7d accurately and returns null when absent", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-usage-"));
  try {
    const emptyCodex = path.join(tmpDir, "empty-codex");
    const emptyCopilot = path.join(tmpDir, "empty-copilot");
    const emptyOpenClaw = path.join(tmpDir, "empty-openclaw");

    const absent = await readLocalSqliteUsageRollups({
      codexHome: emptyCodex,
      copilotHome: emptyCopilot,
      openclawHome: emptyOpenClaw,
    });
    assert.equal(absent.codex, null);
    assert.equal(absent.copilot, null);
    assert.equal(absent.openclaw, null);

    const nowMs = Date.UTC(2026, 11, 13, 12, 0, 0);
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    // 1. Codex state_5.sqlite (tests both Unix seconds and ms columns)
    const codexHome = path.join(tmpDir, "codex");
    fs.mkdirSync(codexHome, { recursive: true });
    const codexDb = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
    codexDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_at_ms INTEGER,
        tokens_used INTEGER NOT NULL DEFAULT 0
      );
    `);
    const insCodex = codexDb.prepare(
      "INSERT INTO threads (id, created_at, updated_at, updated_at_ms, tokens_used) VALUES (?, ?, ?, ?, ?)"
    );
    // Within 24h (using ms)
    insCodex.run("t1", Math.floor((nowMs - 2 * hourMs) / 1000), Math.floor((nowMs - 2 * hourMs) / 1000), nowMs - 2 * hourMs, 1500);
    // Within 24h (using seconds only, updated_at_ms NULL)
    insCodex.run("t2", Math.floor((nowMs - 10 * hourMs) / 1000), Math.floor((nowMs - 10 * hourMs) / 1000), null, 2500);
    // Within 7d but >24h (3 days ago)
    insCodex.run("t3", Math.floor((nowMs - 3 * dayMs) / 1000), Math.floor((nowMs - 3 * dayMs) / 1000), nowMs - 3 * dayMs, 4000);
    // Older than 7d (10 days ago)
    insCodex.run("t4", Math.floor((nowMs - 10 * dayMs) / 1000), Math.floor((nowMs - 10 * dayMs) / 1000), nowMs - 10 * dayMs, 9999);
    codexDb.close();

    // 2. Copilot session-store.db
    const copilotHome = path.join(tmpDir, "copilot");
    fs.mkdirSync(copilotHome, { recursive: true });
    const copDb = new DatabaseSync(path.join(copilotHome, "session-store.db"));
    copDb.exec(`
      CREATE TABLE assistant_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        created_at TEXT
      );
    `);
    const insCop = copDb.prepare(
      "INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?)"
    );
    insCop.run("s1", "gpt-5", 1000, 200, new Date(nowMs - 3 * hourMs).toISOString());
    insCop.run("s2", "gpt-5", 500, 100, new Date(nowMs - 4 * dayMs).toISOString());
    insCop.run("s3", "gpt-5", 9000, 1000, new Date(nowMs - 14 * dayMs).toISOString());
    copDb.close();

    // 3. OpenClaw agents/main/agent/openclaw-agent.sqlite
    const openclawHome = path.join(tmpDir, "openclaw");
    const agentDbDir = path.join(openclawHome, "agents", "main", "agent");
    fs.mkdirSync(agentDbDir, { recursive: true });
    const ocDb = new DatabaseSync(path.join(agentDbDir, "openclaw-agent.sqlite"));
    ocDb.exec(`
      CREATE TABLE session_nodes (
        session_key TEXT PRIMARY KEY,
        current_session_id TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const insOc = ocDb.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)"
    );
    insOc.run("agent:main:dashboard:a", "a", JSON.stringify({ totalTokens: 3200 }), nowMs - 1 * hourMs);
    insOc.run("agent:main:dashboard:b", "b", JSON.stringify({ inputTokens: 1000, outputTokens: 800 }), nowMs - 2 * dayMs);
    insOc.run("agent:main:dashboard:c", "c", JSON.stringify({ totalTokens: 7000 }), nowMs - 9 * dayMs);
    ocDb.close();

    const rollups = await readLocalSqliteUsageRollups({
      codexHome,
      copilotHome,
      openclawHome,
      nowMs,
    });

    assert.ok(rollups.codex && rollups.codex.available);
    assert.equal(rollups.codex.last24h.threads, 2);
    assert.equal(rollups.codex.last24h.tokens, 4000);
    assert.equal(rollups.codex.last7d.threads, 3);
    assert.equal(rollups.codex.last7d.tokens, 8000);
    assert.equal(rollups.codex.total.threads, 4);
    assert.equal(rollups.codex.total.tokens, 17999);

    assert.ok(rollups.copilot && rollups.copilot.available);
    assert.equal(rollups.copilot.last24h.requests, 1);
    assert.equal(rollups.copilot.last24h.tokens, 1200);
    assert.equal(rollups.copilot.last7d.requests, 2);
    assert.equal(rollups.copilot.last7d.tokens, 1800);

    assert.ok(rollups.openclaw && rollups.openclaw.available);
    assert.equal(rollups.openclaw.last24h.sessions, 1);
    assert.equal(rollups.openclaw.last24h.tokens, 3200);
    assert.equal(rollups.openclaw.last7d.sessions, 2);
    assert.equal(rollups.openclaw.last7d.tokens, 5000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("readHarnessConfigSummaries reads temp configs and never leaks secrets, tokens, or proxy URLs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-cfg-"));
  try {
    const codexHome = path.join(tmpDir, "codex");
    const openclawHome = path.join(tmpDir, "openclaw");
    const copilotHome = path.join(tmpDir, "copilot");
    const geminiHome = path.join(tmpDir, "gemini");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(openclawHome, "agents", "main"), { recursive: true });
    fs.mkdirSync(path.join(openclawHome, "agents", "reviewer"), { recursive: true });
    fs.mkdirSync(copilotHome, { recursive: true });
    fs.mkdirSync(geminiHome, { recursive: true });

    const secrets = [
      "sk-live-supersecret1234567890abcdef",
      "ghp_secretToken9876543210abcdefghijk",
      "AIzaSySecretKey1234567890abcdefghijk1234",
      "http://127.0.0.1:4141",
      "https://user:pass@proxy.internal.example:8443",
      "gateway-secret-token-xyz",
      "private@example.com",
    ];

    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'model = "gpt-5-codex"',
        'model_reasoning_effort = "high"',
        'sandbox_mode = "workspace-write"',
        "",
        "[model_providers.custom]",
        `base_url = "${secrets[4]}"`,
        `api_key = "${secrets[0]}"`,
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(openclawHome, "openclaw.json"),
      JSON.stringify({
        gateway: { auth: { token: secrets[5] } },
        proxy: { http: secrets[4] },
        auth: { email: secrets[6], token: secrets[1] },
        models: {
          providers: {
            proxy: { baseUrl: secrets[3], apiKey: secrets[0] },
          },
        },
        agents: {
          defaults: {
            model: {
              primary: "openai/gpt-5@personal-profile",
              fallbacks: ["anthropic/claude-sonnet-4.5@work", secrets[3]],
            },
            thinkingDefault: "medium",
          },
          entries: {
            main: { name: "Main Assistant" },
            reviewer: { name: "Code Reviewer" },
          },
        },
      })
    );

    fs.writeFileSync(
      path.join(copilotHome, "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-4.5",
        oauth_token: secrets[1],
        proxyUrl: secrets[3],
        enabledPlugins: { "code-review": true, "disabled-one": false },
      })
    );

    fs.writeFileSync(
      path.join(geminiHome, "settings.json"),
      JSON.stringify({
        model: "gemini-2.5-pro",
        sandbox: true,
        apiKey: secrets[2],
        proxy: secrets[4],
      })
    );

    const summaries = await readHarnessConfigSummaries({
      codexHome,
      openclawHome,
      copilotHome,
      geminiHome,
    });

    assert.equal(summaries.codex.available, true);
    assert.equal(summaries.codex.model, "gpt-5-codex");
    assert.equal(summaries.codex.modelReasoningEffort, "high");

    assert.equal(summaries.openclaw.available, true);
    assert.equal(summaries.openclaw.primaryModel, "openai/gpt-5");
    assert.deepEqual(summaries.openclaw.fallbacks, ["anthropic/claude-sonnet-4.5"]);
    assert.equal(summaries.openclaw.agentCount, 2);

    assert.equal(summaries.copilot.available, true);
    assert.equal(summaries.copilot.model, "claude-sonnet-4.5");
    assert.equal(summaries.copilot.enabledPluginCount, 1);

    assert.equal(summaries.gemini.available, true);
    assert.equal(summaries.gemini.model, "gemini-2.5-pro");
    assert.equal(summaries.gemini.sandbox, true);

    const serialized = JSON.stringify(summaries);
    for (const secret of secrets) {
      assert.ok(!serialized.includes(secret), `Config summary must NEVER leak: ${secret}`);
    }
    assert.ok(!serialized.includes("personal-profile"), "Profile suffix after @ must be stripped");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("getHubHealthMetrics returns valid memory, uptime, and runtime counters", () => {
  const startedAtMs = Date.now() - 12_500;
  const metrics = getHubHealthMetrics({
    startedAtMs,
    sseClients: new Set(["c1", "c2"]),
    activeRuns: new Map([["r1", {}]]),
  });

  assert.equal(metrics.status, "ok");
  assert.equal(metrics.nodeVersion, process.version);
  assert.ok(metrics.rss > 0 && metrics.memory.rss === metrics.rss);
  assert.ok(metrics.heapUsed > 0 && metrics.memory.heapUsed === metrics.heapUsed);
  assert.ok(metrics.heapTotal >= metrics.heapUsed && metrics.memory.heapTotal === metrics.heapTotal);
  assert.ok(metrics.uptimeSeconds >= 12);
  assert.equal(metrics.sseClients, 2);
  assert.equal(metrics.activeRuns, 1);

  const numericMetrics = getHubHealthMetrics({ sseClients: 5, activeRuns: 3 });
  assert.equal(numericMetrics.sseClients, 5);
  assert.equal(numericMetrics.activeRuns, 3);
  assert.ok(numericMetrics.uptimeSeconds >= 0);
});

await test("local discovery TCP probe reports integer latencyMs for running endpoints", async () => {
  const srv = net.createServer((sock) => sock.end());
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  try {
    const detailed = await probeTcpPortDetailed("127.0.0.1", port, 300);
    assert.equal(detailed.online, true);
    assert.ok(Number.isInteger(detailed.latencyMs) && detailed.latencyMs >= 0);

    const boolOk = await probeTcpPort("127.0.0.1", port, 300);
    assert.equal(boolOk, true);

    const harnesses = await discoverLocalHarnesses({
      openclawGatewayPort: port,
    });
    const oc = harnesses.find((h) => h.id === "openclaw");
    assert.ok(oc && oc.running === true);
    assert.ok(Number.isInteger(oc.latencyMs) && oc.latencyMs >= 0);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

await test("openclaw adapter discovers native models/agents/sqlite sessions, forwards thinking safely, and sanitizes text", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oc-adapter-"));
  try {
    const openclawHome = path.join(tmpDir, "openclaw");
    const stateDir = path.join(tmpDir, "hub-state");
    const agentDbDir = path.join(openclawHome, "agents", "main", "agent");
    fs.mkdirSync(agentDbDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const leakedSecret = "sk-live-secretShouldNeverAppear12345";
    fs.writeFileSync(
      path.join(openclawHome, "openclaw.json"),
      JSON.stringify({
        gateway: { auth: { token: leakedSecret } },
        models: {
          providers: {
            openai: {
              apiKey: leakedSecret,
              baseUrl: "http://127.0.0.1:4141",
              models: [
                { id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 128000 },
              ],
            },
          },
        },
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5" },
            thinkingDefault: "medium",
          },
          entries: {
            main: { identity: { name: "Main Agent", emoji: "🤖" } },
            internal: { name: "Scorer", tools: { deny: ["*"] } },
          },
        },
      })
    );

    // Native SQLite session with zstd compressed assistant event containing <system-reminder>
    const db = new DatabaseSync(path.join(agentDbDir, "openclaw-agent.sqlite"));
    db.exec(`
      CREATE TABLE session_nodes (
        session_key TEXT PRIMARY KEY,
        current_session_id TEXT NOT NULL,
        display_name TEXT,
        created_via TEXT,
        status TEXT,
        entry_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        created_at INTEGER
      );
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT,
        event_zstd BLOB,
        message_role TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `);
    const now = Date.now();
    db.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, display_name, created_via, status, entry_json, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "agent:main:dashboard:native1",
      "native1",
      "**Native** Session Title",
      "operator",
      "done",
      JSON.stringify({ model: "gpt-5", modelProvider: "openai", thinkingLevel: "high" }),
      now,
      now - 1000
    );
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      "native1",
      1,
      JSON.stringify({
        id: "u1",
        type: "message",
        message: { role: "user", content: "<system-reminder>hidden</system-reminder>Hello OpenClaw" },
      }),
      null,
      "user",
      now - 500
    );
    const assistantEventJson = JSON.stringify({
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Step by step" },
          { type: "text", text: "<system-reminder>secret</system-reminder>Clean reply with **bold**." },
        ],
      },
    });
    const compressed = typeof zlib.zstdCompressSync === "function"
      ? zlib.zstdCompressSync(Buffer.from(assistantEventJson, "utf8"))
      : null;
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      "native1",
      2,
      compressed ? null : assistantEventJson,
      compressed,
      "assistant",
      now
    );
    db.close();

    // Fake openclaw CLI executable to verify safe --thinking forwarding & sanitization
    const fakeCli = path.join(tmpDir, "fake-openclaw.mjs");
    fs.writeFileSync(
      fakeCli,
      `#!${process.execPath}
const args = process.argv.slice(2);
console.log(JSON.stringify({
  reply: "<system-reminder>strip me</system-reminder>Args: " + args.join(" ")
}));
`,
      { mode: 0o755 }
    );

    const adapter = createOpenClawAdapter({
      config: { openclawHome, stateDir, openclawBin: fakeCli },
    });

    const models = await adapter.listModels();
    assert.ok(models.some((m) => m.id === "openai/gpt-5" && m.default === true));
    assert.ok(!JSON.stringify(models).includes(leakedSecret));
    assert.ok(!JSON.stringify(models).includes("4141"));

    const agents = await adapter.listAgents();
    assert.equal(agents.length, 2);
    assert.equal(agents[0].id, "main");
    assert.equal(agents[0].interactive, true);
    assert.equal(agents[1].id, "internal");
    assert.equal(agents[1].interactive, false);

    const sessions = await adapter.listSessions();
    const native = sessions.find((s) => s.id === "main__native1");
    assert.ok(native, "Native SQLite session must be discovered");
    assert.equal(native.title, "Native Session Title");
    assert.equal(native.thinking, "high");
    assert.ok(!native.preview.includes("<system-reminder>"));

    const detail = await adapter.getSessionDetail("main__native1");
    assert.equal(detail.messages.length, 3);
    assert.equal(detail.messages[0].text, "Hello OpenClaw");
    assert.equal(detail.messages[1].role, "reasoning");
    assert.equal(detail.messages[2].text, "Clean reply with **bold**.");

    // Verify startTurn forwards safe thinking level and rejects unsafe thinking flag injection
    const turn = await adapter.startTurn({
      prompt: "Check thinking",
      model: "openai/gpt-5",
      thinking: "high",
      agentId: "main",
    });
    assert.ok(turn.reply.includes("--thinking high"), `Expected --thinking high in reply: ${turn.reply}`);
    assert.ok(turn.reply.includes("--model openai/gpt-5"));
    assert.ok(!turn.reply.includes("<system-reminder>"));

    const turnUnsafe = await adapter.startTurn({
      prompt: "Check unsafe thinking",
      thinking: "--evil-flag",
    });
    assert.ok(!turnUnsafe.reply.includes("--thinking"), "Invalid thinking value must not be forwarded");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("gemini and ollama adapters sanitize stored sessions and previews cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-san-adapters-"));
  try {
    for (const [harness, factory] of [
      ["gemini", createGeminiAdapter],
      ["ollama", createOllamaAdapter],
    ]) {
      const storeDir = path.join(tmpDir, "sessions", harness);
      fs.mkdirSync(storeDir, { recursive: true });
      fs.writeFileSync(
        path.join(storeDir, "sess_1.json"),
        JSON.stringify({
          session: {
            id: "sess_1",
            harness,
            title: "<system-reminder>x</system-reminder>**Title** Heading",
            preview: "## **Preview** `code` <system-reminder>hidden</system-reminder>",
            cwd: tmpDir,
            model: "test-model",
            status: "idle",
            createdAtMs: 1000,
            updatedAtMs: 2000,
          },
          messages: [
            {
              id: "m1",
              role: "assistant",
              text: "<system-reminder>internal</system-reminder>Visible answer",
              status: "completed",
              createdAtMs: 2000,
            },
          ],
        })
      );

      const adapter = factory({ config: { stateDir: tmpDir } });
      const list = await adapter.listSessions();
      assert.equal(list.length, 1);
      assert.equal(list[0].title, "Title Heading");
      assert.ok(!list[0].preview.includes("<system-reminder>"));
      assert.ok(!list[0].preview.includes("**"));

      const detail = await adapter.getSessionDetail("sess_1");
      assert.equal(detail.messages[0].text, "Visible answer");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Runtime telemetry suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);

