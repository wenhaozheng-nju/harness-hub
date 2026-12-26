#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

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

const { createMemoryService } = await import("../server/memory/index.mjs");

await test("ensureInitialized creates clean starter files idempotently with zero personal entries", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-init-"));
  const memoryDir = path.join(tmpDir, "memory");
  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [tmpDir],
      skillRoots: [],
    });
    const first = await svc.ensureInitialized({ withExamples: false });
    assert.equal(first.memoryDir, memoryDir);
    assert.equal(first.initialized, true);
    assert.ok(Array.isArray(first.createdFiles) && first.createdFiles.length > 0);

    for (const file of [
      "CURRENT.md",
      "INDEX.md",
      "SIM.md",
      "ROBUST.md",
      "TRANSFER.md",
      "STALE.md",
      "SKILLS.md",
      "CLOUD.md",
    ]) {
      assert.ok(fs.existsSync(path.join(memoryDir, file)), `Expected starter file ${file}`);
    }

    const overview = await svc.getOverview();
    assert.equal(overview.entries.length, 0, "Starter without examples must have zero entries");

    // Second call is idempotent
    const second = await svc.ensureInitialized({ withExamples: false });
    assert.equal(second.createdFiles.length, 0, "Second ensureInitialized should not overwrite starter files");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("SIM v2 lifecycle: appendAttempt, secret scrubbing, verifyAttempt, addAlias, Latin+CJK query & CRSI migration", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-sim-"));
  const memoryDir = path.join(tmpDir, "memory");
  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [tmpDir],
      skillRoots: [],
    });
    await svc.ensureInitialized({ withExamples: true });

    const initialOverview = await svc.getOverview();
    assert.ok(initialOverview.entries.length > 0, "withExamples=true should seed generic engineering examples");

    // Append new attempt with bilingual Latin + CJK text and a synthetic secret to verify scrubbing
    const appended = await svc.appendAttempt({
      entryId: "lockfile-stale-recovery",
      title: "锁文件过期恢复与原子写入 Lockfile stale recovery",
      domain: "storage",
      kind: "problem",
      harness: "codex",
      model: "gpt-5",
      rationale: "Stale lock files block concurrent cache rebuilds",
      predictedEffect: "Check PID liveness and stale mtime before acquiring exclusive lock",
      observedSummary: "Verified atomic replace with Bearer secretTokenValue1234567890abcdef redacted",
      observedStatus: "confirmed",
      evidence: [`tests/lockfile.test.mjs passed with ${"sk-" + "fake1234567890abcdef1234567890"}`],
      transferMode: "direct",
    });
    assert.equal(appended.ok, true);
    assert.ok(appended.entryId);
    assert.ok(appended.attemptId);

    // Verify secrets were scrubbed in persisted docs/overview
    const simDoc = await svc.getDoc("SIM.md");
    assert.ok(!simDoc.content.includes("secretTokenValue1234567890abcdef"), "Bearer secret must be scrubbed in SIM.md");
    assert.ok(!simDoc.content.includes("sk-" + "fake1234567890abcdef1234567890"), "API key must be scrubbed in SIM.md");

    // Verify doc path traversal protection
    await assert.rejects(() => svc.getDoc("../etc/passwd"));
    await assert.rejects(() => svc.getDoc("nonexistent-doc.md"));

    // Verify attempt on a second harness
    const verified = await svc.verifyAttempt(appended.attemptId, {
      harness: "claude",
      model: "claude-sonnet",
      outcome: "pass",
      summary: "Confirmed lock recovery under concurrent Claude session",
    });
    assert.equal(verified.ok, true);

    // Alias resolution
    const aliased = await svc.addAlias("old-lock-bug", appended.entryId);
    assert.equal(aliased.ok, true);

    // Latin query
    const qLatin = await svc.query({ q: "lockfile recovery" });
    assert.ok(qLatin.results.some((r) => r.id === appended.entryId), "Latin query must match entry");

    // CJK bigram query
    const qCjk = await svc.query({ q: "锁文件" });
    assert.ok(qCjk.results.some((r) => r.id === appended.entryId), "CJK query must match entry");

    // Alias query
    const qAlias = await svc.query({ q: "old-lock-bug" });
    assert.ok(qAlias.results.some((r) => r.id === appended.entryId), "Alias query must resolve to canonical entry");

    // CRSI migration review for a new target harness/model
    const qMigrate = await svc.query({ forHarness: "gemini", forModel: "gemini-2.5-pro" });
    assert.ok(qMigrate.migrationReview, "forHarness/forModel query must return migrationReview");

    // Rebuild atomically
    const rebuilt = await svc.rebuild();
    assert.equal(rebuilt.ok, true);
    assert.ok(rebuilt.refreshedAt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Skills Governance Matrix: SHA-256 hashing, divergence diff, and opt-in symlink containment", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-skills-"));
  const memoryDir = path.join(tmpDir, "memory");
  const rootA = path.join(tmpDir, "skills-codex");
  const rootB = path.join(tmpDir, "skills-claude");
  fs.mkdirSync(path.join(rootA, "shared-skill"), { recursive: true });
  fs.mkdirSync(path.join(rootB, "shared-skill"), { recursive: true });
  fs.mkdirSync(path.join(rootA, "only-a-skill"), { recursive: true });

  fs.writeFileSync(path.join(rootA, "shared-skill", "SKILL.md"), "# Shared Skill\nVersion A\n");
  fs.writeFileSync(path.join(rootB, "shared-skill", "SKILL.md"), "# Shared Skill\nVersion B diverged\n");
  fs.writeFileSync(path.join(rootA, "only-a-skill", "SKILL.md"), "# Only A\nReusable workflow\n");

  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [tmpDir],
      skillRoots: [
        { id: "codex", label: "Codex Skills", path: rootA, linkable: true },
        { id: "claude", label: "Claude Skills", path: rootB, linkable: true },
      ],
    });
    await svc.ensureInitialized();

    const matrix = await svc.getSkillsMatrix();
    assert.ok(Array.isArray(matrix.skills));
    const shared = matrix.skills.find((s) => s.folder === "shared-skill" || s.name === "shared-skill");
    assert.ok(shared, "Expected shared-skill in matrix");
    assert.match(String(shared.status || ""), /diverged/i, "Diverged skill must be flagged");

    const detail = await svc.getSkillDetail("shared-skill");
    assert.ok(detail.skill);
    assert.ok(Array.isArray(detail.copies) && detail.copies.length === 2);
    assert.ok(detail.diff, "Diverged skill detail should include diff");

    // Opt-in confirm=false must refuse linking
    const denied = await svc.linkSkill({ folder: "only-a-skill", targetRoot: "claude", confirm: false });
    assert.equal(denied.ok, false, "linkSkill without confirm=true must refuse");

    // Path traversal must refuse
    const traversal = await svc.linkSkill({ folder: "../escape", targetRoot: "claude", confirm: true });
    assert.equal(traversal.ok, false, "linkSkill with traversal folder must refuse");

    // Valid opt-in confirm=true creates symlink inside target root
    const linked = await svc.linkSkill({ folder: "only-a-skill", targetRoot: "claude", confirm: true });
    assert.equal(linked.ok, true, `Expected valid linkSkill to succeed: ${linked.error}`);
    const dest = path.join(rootB, "only-a-skill");
    assert.ok(fs.lstatSync(dest).isSymbolicLink(), "Target skill should be a symlink");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Native memory probes and bilingual reflection scanner work locally", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-native-"));
  const memoryDir = path.join(tmpDir, "memory");
  const wsDir = path.join(tmpDir, "sample-project");
  fs.mkdirSync(path.join(wsDir, ".learnings"), { recursive: true });
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "# Agent Rules\nAlways run unit tests.\n");
  fs.writeFileSync(path.join(wsDir, "CLAUDE.md"), "# Claude Rules\nPrefer atomic writes.\n");
  fs.writeFileSync(
    path.join(wsDir, ".learnings", "friction.md"),
    [
      "# Session Learning",
      "- Gotcha: Forgot to close SSE socket on shutdown causing hanging process.",
      "- 踩坑：忘记在退出前清理锁文件导致下次构建超时。",
    ].join("\n")
  );

  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [wsDir],
      skillRoots: [],
    });
    await svc.ensureInitialized();

    const overview = await svc.getOverview();
    assert.ok(Array.isArray(overview.nativeMemories));
    assert.ok(
      overview.nativeMemories.some((m) => String(m.path || m.file || m.name || "").includes("AGENTS.md")),
      "Expected native memory probe to discover workspace AGENTS.md"
    );

    const refl = await svc.runReflection({ hours: 24 });
    assert.equal(refl.ok, true);
    assert.ok(refl.report, "Reflection scan must return report");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("CLI bin/harness-memory.mjs supports init, build, and query in an isolated directory", () => {
  const cliPath = path.join(REPO_ROOT, "bin", "harness-memory.mjs");
  assert.ok(fs.existsSync(cliPath), "bin/harness-memory.mjs must exist");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-cli-"));
  const memDir = path.join(tmpDir, "mem");
  try {
    const initRes = spawnSync(process.execPath, [cliPath, "init", "--dir", memDir, "--with-examples"], {
      encoding: "utf8",
      env: { ...process.env, HARNESS_HUB_MEMORY_DIR: memDir },
    });
    assert.equal(initRes.status, 0, `init failed: ${initRes.stderr}`);

    const buildRes = spawnSync(process.execPath, [cliPath, "build", "--dir", memDir], {
      encoding: "utf8",
      env: { ...process.env, HARNESS_HUB_MEMORY_DIR: memDir },
    });
    assert.equal(buildRes.status, 0, `build failed: ${buildRes.stderr}`);

    const queryRes = spawnSync(process.execPath, [cliPath, "query", "--dir", memDir, "--json"], {
      encoding: "utf8",
      env: { ...process.env, HARNESS_HUB_MEMORY_DIR: memDir },
    });
    assert.equal(queryRes.status, 0, `query failed: ${queryRes.stderr}`);
    const parsed = JSON.parse(queryRes.stdout.trim());
    assert.ok(parsed && (Array.isArray(parsed.results) || Array.isArray(parsed)), "query --json must output valid JSON");

    const skillsRes = spawnSync(process.execPath, [cliPath, "skills", "--dir", memDir, "--json"], {
      encoding: "utf8",
      env: { ...process.env, HARNESS_HUB_MEMORY_DIR: memDir },
    });
    assert.equal(skillsRes.status, 0, `skills failed: ${skillsRes.stderr}`);
    assert.ok(JSON.parse(skillsRes.stdout.trim()), "skills --json must output valid JSON");

    const scanRes = spawnSync(process.execPath, [cliPath, "scan", "--dir", memDir, "--json"], {
      encoding: "utf8",
      env: { ...process.env, HARNESS_HUB_MEMORY_DIR: memDir },
    });
    assert.equal(scanRes.status, 0, `scan failed: ${scanRes.stderr}`);
    assert.ok(JSON.parse(scanRes.stdout.trim()), "scan --json must output valid JSON");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("getOverview returns nativeDetailed, reflectionState, and bounded currentMd", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-overview-"));
  const homeDir = path.join(tmpDir, "home");
  const wsDir = path.join(tmpDir, "workspace");
  const memoryDir = path.join(tmpDir, "memory");

  fs.mkdirSync(path.join(wsDir), { recursive: true });
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "# Workspace Rules\nUse atomic writes.\n");

  fs.mkdirSync(path.join(homeDir, ".codex", "memories_v2", "rollout_summaries"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex", "memories_v2", "extensions", "ad_hoc", "notes"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, ".codex", "AGENTS.md"), "# Codex Instructions\n");
  fs.writeFileSync(path.join(homeDir, ".codex", "memories_v2", "memory_summary.md"), "# Summary v2\n");
  fs.writeFileSync(path.join(homeDir, ".codex", "memories_v2", "rollout_summaries", "2026-12-13-sample.md"), "# Rollout\n");
  fs.writeFileSync(
    path.join(homeDir, ".codex", "memories_v2", "extensions", "ad_hoc", "notes", "note-01.md"),
    "Remember Bearer secretTokenValue99999999999 must be scrubbed.\n"
  );
  fs.mkdirSync(path.join(homeDir, ".openclaw", "agents", "helper", "agent"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, ".openclaw", "agents", "helper", "agent", "MEMORY.md"), "# Helper Agent Memory\n");

  try {
    const svc = createMemoryService({ memoryDir, homeDir, workspaces: [wsDir], skillRoots: [] });
    await svc.ensureInitialized({ withExamples: false });

    const overview = await svc.getOverview();
    assert.ok(overview.nativeDetailed && typeof overview.nativeDetailed === "object", "Expected nativeDetailed object");
    assert.ok(overview.nativeDetailed.detectedHarnesses.includes("codex"), "Expected codex detected in nativeDetailed");
    assert.ok(overview.nativeDetailed.detectedHarnesses.includes("openclaw"), "Expected openclaw detected in nativeDetailed");
    assert.equal(overview.nativeDetailed.codex.v2RolloutCount, 1);
    assert.equal(overview.nativeDetailed.codex.notes.length, 1);
    assert.ok(
      !overview.nativeDetailed.codex.notes[0].excerpt.includes("secretTokenValue99999999999"),
      "Codex ad-hoc notes must be secret-scrubbed"
    );
    assert.equal(overview.nativeDetailed.openclaw.agentMemories.length, 1);
    assert.ok(
      overview.nativeDetailed.workspaceInstructions.some((w) => w.relativePath === "AGENTS.md"),
      "Expected workspace AGENTS.md in nativeDetailed.workspaceInstructions"
    );

    assert.ok(overview.reflectionState && typeof overview.reflectionState === "object", "Expected reflectionState object");
    assert.equal(overview.reflectionState.lastRunAt, "");
    assert.equal(overview.reflectionState.latestReportName, "");
    assert.equal(typeof overview.currentMd, "string");
    assert.ok(overview.currentMd.length > 0, "Expected non-empty currentMd");

    // Verify currentMd is bounded to <= 40 KB
    const bigContent = "# Oversized Current\n" + "x".repeat(55 * 1024);
    fs.writeFileSync(path.join(memoryDir, "CURRENT.md"), bigContent, "utf8");
    const boundedOverview = await svc.getOverview();
    assert.ok(
      Buffer.byteLength(boundedOverview.currentMd, "utf8") <= 40 * 1024,
      "Expected overview.currentMd to be bounded to <= 40 KB"
    );
    assert.ok(boundedOverview.currentMd.includes("(truncated)"), "Expected truncation marker for oversized CURRENT.md");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("queryEntries supports stateFilter, pagination, includeNative, and skill/catalog", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-query-"));
  const homeDir = path.join(tmpDir, "home");
  const wsDir = path.join(tmpDir, "workspace");
  const memoryDir = path.join(tmpDir, "memory");
  const skillRoot = path.join(tmpDir, "skills-codex");

  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "AGENTS.md"), "# Workspace AGENTS Guide\n");
  fs.mkdirSync(path.join(skillRoot, "demo-skill"), { recursive: true });
  fs.writeFileSync(path.join(skillRoot, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n");

  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir,
      workspaces: [wsDir],
      skillRoots: [{ id: "codex", label: "Codex Skills", path: skillRoot, linkable: true }],
    });
    await svc.ensureInitialized({ withExamples: false });

    await svc.appendAttempt({
      entryId: "prob-resolved",
      title: "Resolved problem",
      domain: "testing",
      kind: "problem",
      harness: "codex",
      observedStatus: "confirmed",
      observedSummary: "Fixed and verified",
    });
    await svc.appendAttempt({
      entryId: "prob-observing",
      title: "Observing problem",
      domain: "testing",
      kind: "problem",
      harness: "codex",
      observedStatus: "partial",
      observedSummary: "Fixed primary target, secondary pending",
      missedTargets: ["secondary-target"],
    });
    await svc.appendAttempt({
      entryId: "prob-action",
      title: "Action needed problem",
      domain: "testing",
      kind: "problem",
      harness: "codex",
      observedStatus: "unmeasured",
      observedSummary: "Awaiting live verification",
    });
    await svc.appendAttempt({
      entryId: "guard-rule",
      title: "Shared guardrail rule",
      domain: "testing",
      kind: "guardrail",
      harness: "codex",
      observedStatus: "confirmed",
      observedSummary: "Always verify state before write",
    });

    const resResolved = await svc.queryEntries({ stateFilter: "resolved" });
    assert.deepEqual(resResolved.results.map((r) => r.id), ["prob-resolved"]);

    const resObserving = await svc.queryEntries({ stateFilter: "observing" });
    assert.deepEqual(resObserving.results.map((r) => r.id), ["prob-observing"]);

    const resAction = await svc.queryEntries({ stateFilter: "action_needed" });
    assert.deepEqual(resAction.results.map((r) => r.id), ["prob-action"]);

    const paged = await svc.queryEntries({ offset: 1, limit: 2 });
    assert.equal(paged.total, 4);
    assert.equal(paged.results.length, 2);
    assert.equal(paged.offset, 1);
    assert.equal(paged.limit, 2);
    assert.equal(paged.truncated, true);

    const withNative = await svc.queryEntries({ q: "AGENTS", includeNative: true });
    assert.ok(Array.isArray(withNative.nativeMemories) && withNative.nativeMemories.length >= 1, "Expected nativeMemories in queryEntries");
    assert.ok(withNative.nativeDetailed && typeof withNative.nativeDetailed === "object", "Expected nativeDetailed in queryEntries");

    const withSkill = await svc.queryEntries({ skill: "demo" });
    assert.ok(Array.isArray(withSkill.skills) && withSkill.skills.some((s) => s.folder === "demo-skill"));

    const withCatalog = await svc.queryEntries({ catalog: true });
    assert.ok(Array.isArray(withCatalog.skills) && withCatalog.skills.some((s) => s.folder === "demo-skill"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("runReflection honors dryRun without advancing watermark and updates reflectionState on real run", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-dryrun-"));
  const homeDir = path.join(tmpDir, "home");
  const wsDir = path.join(tmpDir, "workspace");
  const memoryDir = path.join(tmpDir, "memory");

  fs.mkdirSync(path.join(wsDir, ".learnings"), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, ".learnings", "friction.md"),
    [
      "## [LRN-20261213-001] cache-invalidation-miss",
      "- **Priority**: high",
      "- **Status**: pending",
      "- **Area**: build",
      "- **Logged**: 2026-12-13T08:00:00Z",
      "### Summary",
      "Stale cache persisted after branch switch.",
      "### Suggested Fix",
      "Invalidate cache key on HEAD change.",
    ].join("\n")
  );

  try {
    const svc = createMemoryService({ memoryDir, homeDir, workspaces: [wsDir], skillRoots: [] });
    await svc.ensureInitialized({ withExamples: false });
    const statePath = path.join(memoryDir, "state", "reflection-state.json");

    // Dry-run before any real scan must not create reflection-state.json
    const dryFirst = await svc.runReflection({ hours: 24, dryRun: true });
    assert.equal(dryFirst.ok, true);
    assert.equal(dryFirst.dryRun, true);
    assert.ok(dryFirst.report && dryFirst.report.learning_promotions.length >= 1);
    assert.equal(fs.existsSync(statePath), false, "dryRun must not create reflection-state.json");

    // Real run advances watermark and writes archived report
    const realRun = await svc.runReflection({ hours: 24, dryRun: false });
    assert.equal(realRun.ok, true);
    assert.equal(realRun.dryRun, false);
    assert.equal(fs.existsSync(statePath), true, "Real reflection run must persist reflection-state.json");
    const watermarkBefore = fs.readFileSync(statePath, "utf8");
    const parsedBefore = JSON.parse(watermarkBefore);

    // Overview immediately exposes updated reflectionState
    const overview = await svc.getOverview();
    assert.equal(overview.reflectionState.lastRunAt, parsedBefore.last_run_at);
    assert.ok(overview.reflectionState.latestReportName.endsWith(".md"), "Expected archived report name");
    assert.ok(overview.reflectionState.latestReportMd.includes("Reflection Scan"), "Expected archived report markdown");

    // Subsequent dry-run must not advance or modify the watermark file
    await new Promise((resolve) => setTimeout(resolve, 25));
    const drySecond = await svc.runReflection({ hours: 24, dryRun: true });
    assert.equal(drySecond.ok, true);
    assert.equal(drySecond.dryRun, true);
    const watermarkAfter = fs.readFileSync(statePath, "utf8");
    assert.equal(watermarkAfter, watermarkBefore, "dryRun must not advance reflection-state.json watermark");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Core SIM v2 fixes: proposed->active transition, chronological missed_targets subtraction, canonical_files/file_index, mixed CJK+ASCII & 3-of-4 coverage ranking", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-core-fixes-"));
  const memoryDir = path.join(tmpDir, "memory");
  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [tmpDir],
      skillRoots: [],
    });
    await svc.ensureInitialized({ withExamples: false });

    // 1. unmeasured attempt defaults to install_state="proposed" and normalizes harness aliases
    const first = await svc.appendAttempt({
      entryId: "bridge-restart-guard",
      title: "重启Bridge后保持SSE会话恢复 Bridge restart recovery",
      domain: "runtime",
      kind: "problem",
      scope: "claude-mac",
      harness: "agy",
      observedStatus: "unmeasured",
      rationale: "Restarting bridge without replay cursor drops SSE events",
      predictedEffect: "Preserve last-event-id cursor across bridge restarts",
      observedSummary: "Draft patch prepared, awaiting live verification",
      files: ["./server/adapters/bridge.mjs", "web/kb-console.js:42"],
      missedTargets: ["target-sse", "target-ws"],
    });
    assert.equal(first.ok, true);
    assert.equal(first.attempt.install_state, "proposed", "unmeasured attempt without explicit install_state should default to proposed");

    const qBeforeVerify = await svc.query({ q: "bridge-restart-guard" });
    assert.equal(qBeforeVerify.results[0].scope, "claude-code", "claude-mac alias should normalize to claude-code");
    assert.deepEqual(qBeforeVerify.results[0].unresolvedTargets.sort(), ["target-sse", "target-ws"]);
    assert.ok(qBeforeVerify.results[0].canonical_files.includes("server/adapters/bridge.mjs"));
    assert.ok(qBeforeVerify.results[0].canonical_files.includes("web/kb-console.js"));

    // Verify file_index on data/memory.json
    const rawMem = JSON.parse(fs.readFileSync(path.join(memoryDir, "data", "memory.json"), "utf8"));
    assert.ok(rawMem.file_index && Array.isArray(rawMem.file_index["server/adapters/bridge.mjs"]));
    assert.ok(rawMem.file_index["server/adapters/bridge.mjs"].includes("bridge-restart-guard"));

    // 2. Verifying as partial upgrades proposed -> active
    const ver1 = await svc.verifyAttempt(first.attemptId, {
      harness: "github-copilot",
      observedStatus: "partial",
      observed: "SSE cursor verified, WebSocket reconnect still pending",
      fixedTargets: ["target-sse"],
    });
    assert.equal(ver1.ok, true);
    assert.equal(ver1.entry.attempts[0].install_state, "active", "verifying proposed attempt as partial must upgrade install_state to active");
    assert.ok(ver1.entry.partialHarnesses.includes("copilot"), "github-copilot alias should normalize to copilot");

    // 3. Second active attempt fixes target-ws -> chronological subtraction clears earlier missed target-ws
    const second = await svc.appendAttempt({
      entryId: "bridge-restart-guard",
      harness: "gemini-app",
      observedStatus: "confirmed",
      rationale: "Added WebSocket reconnect backoff cursor",
      predictedEffect: "Both SSE and WS recover seamlessly",
      observedSummary: "Confirmed WS recovery",
      fixedTargets: ["target-ws"],
      files: ["server/adapters/ws-client.mjs"],
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.entry.unresolvedTargets, [], "Chronological fixed_targets must subtract from earlier missed_targets");
    assert.deepEqual(second.entry.fixedTargets.sort(), ["target-sse", "target-ws"]);
    assert.ok(second.entry.verifiedHarnesses.includes("gemini"), "gemini-app alias should normalize to gemini");

    // 4. File filter query (--file / opts.file)
    const byFile = await svc.query({ file: "adapters/bridge.mjs" });
    assert.deepEqual(byFile.results.map((r) => r.id), ["bridge-restart-guard"]);
    const byMissingFile = await svc.query({ file: "nonexistent/file.mjs" });
    assert.equal(byMissingFile.results.length, 0);

    // 5. Mixed CJK + ASCII query ("重启Bridge")
    const mixedCjkAscii = await svc.query({ q: "重启Bridge" });
    assert.ok(
      mixedCjkAscii.results.some((r) => r.id === "bridge-restart-guard"),
      "Mixed CJK+ASCII token '重启Bridge' must split and match entry"
    );

    // 6. 3-of-4 token recall + full-coverage ranking bonus
    await svc.appendAttempt({
      entryId: "partial-match-entry",
      title: "Alpha beta gamma queue handler",
      domain: "runtime",
      kind: "problem",
      harness: "codex",
      observedStatus: "confirmed",
      observedSummary: "Handles alpha beta gamma retries cleanly",
    });
    await svc.appendAttempt({
      entryId: "full-match-entry",
      title: "Alpha beta gamma delta queue handler",
      domain: "runtime",
      kind: "problem",
      harness: "codex",
      observedStatus: "confirmed",
      observedSummary: "Handles alpha beta gamma delta retries cleanly",
    });

    const fourTokenQuery = await svc.query({ q: "alpha beta gamma delta" });
    const ids = fourTokenQuery.results.map((r) => r.id);
    assert.ok(ids.includes("full-match-entry"), "4/4 token entry must match");
    assert.ok(ids.includes("partial-match-entry"), "3/4 (75% >= 60%) token entry must also be recalled");
    assert.ok(
      ids.indexOf("full-match-entry") < ids.indexOf("partial-match-entry"),
      "Full 4/4 token coverage must rank above 3/4 partial coverage"
    );

    // CLI --file check
    const cliPath = path.join(REPO_ROOT, "bin", "harness-memory.mjs");
    const cliFileRes = spawnSync(
      process.execPath,
      [cliPath, "query", "--dir", memoryDir, "--file", "web/kb-console.js", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(cliFileRes.status, 0, `CLI --file failed: ${cliFileRes.stderr}`);
    const cliParsed = JSON.parse(cliFileRes.stdout.trim());
    assert.deepEqual(cliParsed.results.map((r) => r.id), ["bridge-restart-guard"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("expandMentions enforces cloud harness isolation, symlink/size bounds on CLOUD.md, and alias resolution", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-mentions-"));
  const memoryDir = path.join(tmpDir, "memory");
  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [tmpDir],
      skillRoots: [],
    });
    await svc.ensureInitialized({ withExamples: false });

    await svc.appendAttempt({
      entryId: "sse-backpressure-cap",
      title: "Cap unfocused SSE transcript frames",
      domain: "network",
      kind: "problem",
      harness: "codex",
      observedStatus: "confirmed",
      rationale: "Large transcripts stall slow clients",
      observedSummary: "Send lightweight notice above 256KiB with Bearer secretTokenAbc1234567890xyz",
    });
    await svc.addAlias("sse-cap-old", "sse-backpressure-cap");

    // Local harness expands @kb:<alias>, @memory:CURRENT.md, and @kb:cloud-policy, while rejecting @memory:SIM.md
    const localExpanded = await svc.expandMentions(
      "Please check @kb:sse-cap-old and @memory:CURRENT.md and @memory:SIM.md plus @kb:cloud-policy",
      { harness: "codex" }
    );
    const localTokens = localExpanded.expanded.map((x) => x.token);
    assert.ok(localTokens.includes("@kb:sse-cap-old"));
    assert.ok(localTokens.includes("@memory:CURRENT.md"));
    assert.ok(localTokens.includes("@kb:cloud-policy"));
    assert.ok(!localTokens.includes("@memory:SIM.md"), "SIM.md must never be bulk-expanded via @memory:");
    assert.ok(localExpanded.prompt.includes("sse-backpressure-cap"), "Alias should resolve to canonical entry id");
    assert.ok(!localExpanded.prompt.includes("secretTokenAbc1234567890xyz"), "Expanded KB block must be secret-scrubbed");

    // Cloud harnesses (gemini, muse) expand ONLY @kb:cloud-policy
    for (const cloudHarness of ["gemini", "muse"]) {
      const cloudExpanded = await svc.expandMentions(
        "Check @kb:sse-backpressure-cap @memory:CURRENT.md @kb:cloud-policy",
        { harness: cloudHarness }
      );
      assert.deepEqual(
        cloudExpanded.expanded.map((x) => x.token),
        ["@kb:cloud-policy"],
        `${cloudHarness} must only expand @kb:cloud-policy`
      );
      assert.ok(!cloudExpanded.prompt.includes("Large transcripts stall slow clients"), `${cloudHarness} must not leak @kb:<id>`);
      assert.ok(cloudExpanded.prompt.includes("Cloud-Shareable Policy"), `${cloudHarness} should include CLOUD.md content`);
    }

    // Oversized CLOUD.md (> 4096 bytes) must be refused for @kb:cloud-policy
    const cloudPath = path.join(memoryDir, "CLOUD.md");
    const originalCloud = fs.readFileSync(cloudPath, "utf8");
    fs.writeFileSync(cloudPath, "# Oversized Cloud Policy\n" + "a".repeat(5000), "utf8");
    const oversizedExpanded = await svc.expandMentions("Use @kb:cloud-policy", { harness: "gemini" });
    assert.deepEqual(oversizedExpanded.expanded, [], "CLOUD.md > 4096 bytes must not expand");

    // Symlinked CLOUD.md escaping memoryDir must be refused
    const outsideSecret = path.join(tmpDir, "outside-secret.md");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_CONTENT", "utf8");
    fs.unlinkSync(cloudPath);
    fs.symlinkSync(outsideSecret, cloudPath);
    const symlinkExpanded = await svc.expandMentions("Use @kb:cloud-policy", { harness: "gemini" });
    assert.deepEqual(symlinkExpanded.expanded, [], "Symlinked CLOUD.md must be rejected");
    assert.ok(!symlinkExpanded.prompt.includes("TOP_SECRET_OUTSIDE_CONTENT"));
    await assert.rejects(() => svc.getDoc("cloud"), /not found or unsafe/i);

    // Restore valid CLOUD.md
    fs.unlinkSync(cloudPath);
    fs.writeFileSync(cloudPath, originalCloud, "utf8");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Live Hub HTTP /api/kb/* routes, kbMentionCache invalidation, and handoff note-only mention isolation", async () => {
  const { createHubServer } = await import("../server/index.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mem-http-"));
  const memoryDir = path.join(tmpDir, "memory");
  const dataDir = path.join(tmpDir, "data");
  const capturedTurns = [];
  let hub = null;

  try {
    const svc = createMemoryService({
      memoryDir,
      homeDir: path.join(tmpDir, "home"),
      workspaces: [tmpDir],
      skillRoots: [],
    });
    await svc.ensureInitialized({ withExamples: false });

    const firstProblem = await svc.appendAttempt({
      entryId: "http-prob-one",
      title: "HTTP pagination and alias test entry",
      domain: "api",
      kind: "problem",
      harness: "codex",
      observedStatus: "unmeasured",
      rationale: "Initial hypothesis",
      predictedEffect: "Verify route behavior",
      observedSummary: "Pending verification",
      files: ["server/index.mjs"],
    });
    await svc.appendAttempt({
      entryId: "http-secret-history",
      title: "Historical entry that must not expand from transcript",
      domain: "security",
      kind: "problem",
      harness: "codex",
      observedStatus: "confirmed",
      rationale: "Confidential historical context marker HIST_MARKER_991",
      observedSummary: "Confirmed",
    });
    await svc.appendAttempt({
      entryId: "http-guardrail-shared",
      title: "Shared HTTP guardrail rule",
      domain: "api",
      kind: "guardrail",
      scope: "shared",
      harness: "codex",
      observedStatus: "confirmed",
      rationale: "Validate inputs at boundary",
      observedSummary: "Enforced across endpoints",
    });

    hub = await createHubServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      memoryDir,
      workspaces: [tmpDir],
      noMdns: true,
      localOnly: true,
      discovery: { discoverAll: async () => ({ localHarnesses: [], lanPeers: [] }) },
      memory: svc,
      adapters: {
        getAdapter: () => null,
        listAdapters: () => [
          { id: "codex", available: true },
          { id: "gemini", available: true },
        ],
        listModels: async () => ({ codex: [{ id: "gpt-5" }], gemini: [{ id: "gemini-2.5-pro" }] }),
        listSessions: async () => [
          { id: "src-sess-1", harness: "codex", title: "Source Session", cwd: tmpDir },
        ],
        getSessionDetail: async (harness, sessionId) => ({
          session: { id: sessionId, harness, title: "Source Session", cwd: tmpDir },
          messages: [
            {
              id: "m-hist-1",
              role: "user",
              text: "Earlier we discussed @kb:http-secret-history and @memory:CURRENT.md in transcript.",
            },
            {
              id: "m-hist-2",
              role: "assistant",
              text: "Acknowledged.",
            },
          ],
        }),
        async startTurn(harness, params) {
          capturedTurns.push({ harness, params });
          const sessionId = params.sessionId || `sess-${capturedTurns.length}`;
          params.onEvent?.({ type: "turn.started", sessionId, turnId: `turn-${capturedTurns.length}` });
          return { sessionId, turnId: `turn-${capturedTurns.length}`, reply: "ok" };
        },
      },
    });

    const jsonHeaders = { "content-type": "application/json", origin: hub.url };

    // 1. GET /api/kb?kind=problem must still populate guardrails (P0 extraGuardrailsRes.results fix)
    const kbRes = await fetch(`${hub.url}/api/kb?kind=problem`);
    assert.equal(kbRes.status, 200);
    const kbBody = await kbRes.json();
    assert.ok(kbBody.entries.some((e) => e.id === "http-prob-one"));
    assert.ok(
      Array.isArray(kbBody.guardrails) && kbBody.guardrails.some((g) => g.id === "http-guardrail-shared"),
      "GET /api/kb?kind=problem must return non-empty guardrails via extraGuardrailsRes.results"
    );
    assert.equal(typeof kbBody.docs.cloudMd, "string", "GET /api/kb docs should include cloudMd");

    // 2. GET /api/kb/doc/sim & /api/kb/doc/cloud pagination
    const simPageRes = await fetch(`${hub.url}/api/kb/doc/sim?offset=0&limit=5`);
    assert.equal(simPageRes.status, 200);
    const simPage = await simPageRes.json();
    assert.equal(simPage.file, "SIM.md");
    assert.equal(simPage.returnedLines, 5);
    assert.equal(simPage.truncated, true);

    const cloudPageRes = await fetch(`${hub.url}/api/kb/doc/cloud?offset=0&limit=4`);
    assert.equal(cloudPageRes.status, 200);
    const cloudPage = await cloudPageRes.json();
    assert.equal(cloudPage.file, "CLOUD.md");
    assert.ok(cloudPage.returnedLines <= 4 && cloudPage.returnedLines >= 1);

    // 3. GET /api/kb/query?problem=... and GET /api/kb/query?file=...
    const qProbRes = await fetch(`${hub.url}/api/kb/query?problem=${encodeURIComponent("pagination alias")}`);
    assert.equal(qProbRes.status, 200);
    const qProb = await qProbRes.json();
    assert.ok(qProb.results.some((r) => r.id === "http-prob-one"));

    const qFileRes = await fetch(`${hub.url}/api/kb/query?file=${encodeURIComponent("server/index.mjs")}`);
    assert.equal(qFileRes.status, 200);
    const qFile = await qFileRes.json();
    assert.deepEqual(qFile.results.map((r) => r.id), ["http-prob-one"]);

    // 4. POST /api/kb/aliases with snake_case { alias, alias_target, supersede, superseded_by }
    const aliasRes = await fetch(`${hub.url}/api/kb/aliases`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        alias: "legacy-http-prob",
        alias_target: "http-prob-one",
        supersede: [firstProblem.attemptId],
        superseded_by: "att-replacement-02",
      }),
    });
    assert.equal(aliasRes.status, 200);
    const aliasBody = await aliasRes.json();
    assert.equal(aliasBody.ok, true);

    // Prime kbMentionCache before replacement attempt to verify invalidation on KB mutation
    const primeMentionsRes = await fetch(`${hub.url}/api/assist/mentions?harness=codex&q=kb:`);
    assert.equal(primeMentionsRes.status, 200);
    const primedMentions = await primeMentionsRes.json();
    const primedProb = primedMentions.items.find((i) => i.insertText.trim() === "@kb:http-prob-one");
    assert.ok(primedProb, "Expected @kb:http-prob-one in primed kbMentionCache");
    assert.equal(primedProb.latestStatus, "unmeasured");

    // Append replacement attempt so http-prob-one has an active confirmed attempt
    const repAttemptRes = await fetch(`${hub.url}/api/kb/attempts`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        problemId: "http-prob-one",
        attemptId: "att-replacement-02",
        harness: "codex",
        action: "replace",
        artifactKind: "script",
        artifactRef: "server/index.mjs",
        rationale: "Replaced initial draft with verified pagination handler ROUTE_MARKER_777",
        predicted: "Clean pagination and alias forwarding",
        observedStatus: "confirmed",
        observed: "Verified on live HTTP server",
      }),
    });
    assert.equal(repAttemptRes.status, 200);

    // 5. Composer mentions (/api/assist/mentions): zero duplicate guardrails, includes latestStatus, and isolates cloud harnesses
    const mentionsLocalRes = await fetch(`${hub.url}/api/assist/mentions?harness=codex&q=kb:`);
    assert.equal(mentionsLocalRes.status, 200);
    const mentionsLocal = await mentionsLocalRes.json();
    const kbItems = mentionsLocal.items.filter((i) => i.category === "memory");
    const kbItemIds = kbItems.map((i) => i.id);
    assert.equal(new Set(kbItemIds).size, kbItemIds.length, "kbMentionCache / composer mentions must have zero duplicate guardrails");
    const probItem = kbItems.find((i) => i.insertText.trim() === "@kb:http-prob-one");
    assert.ok(probItem, "Expected @kb:http-prob-one in composer mentions");
    assert.equal(probItem.latestStatus, "confirmed", "kbMentionCache must invalidate on KB mutation and expose updated latestStatus");

    const mentionsCloudRes = await fetch(`${hub.url}/api/assist/mentions?harness=gemini&q=kb:`);
    assert.equal(mentionsCloudRes.status, 200);
    const mentionsCloud = await mentionsCloudRes.json();
    const cloudKbItems = mentionsCloud.items.filter((i) => i.category === "memory");
    assert.deepEqual(
      cloudKbItems.map((i) => i.insertText.trim()),
      ["@kb:cloud-policy"],
      "Cloud harness composer mentions must only offer @kb:cloud-policy"
    );

    // 6. Session send mention expansion: local vs cloud
    const sendCodexRes = await fetch(`${hub.url}/api/sessions/codex/send`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: "Follow @kb:legacy-http-prob please" }),
    });
    assert.equal(sendCodexRes.status, 200);
    assert.ok(
      capturedTurns[0].params.prompt.includes("ROUTE_MARKER_777"),
      "Local harness turn must expand @kb:<alias> to canonical entry summary/rationale"
    );

    const sendGeminiRes = await fetch(`${hub.url}/api/sessions/gemini/send`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: "Follow @kb:http-prob-one and @kb:cloud-policy" }),
    });
    assert.equal(sendGeminiRes.status, 200);
    assert.ok(
      !capturedTurns[1].params.prompt.includes("ROUTE_MARKER_777"),
      "Cloud harness turn must NOT expand private @kb:<id>"
    );
    assert.ok(
      capturedTurns[1].params.prompt.includes("Cloud-Shareable Policy"),
      "Cloud harness turn must expand @kb:cloud-policy"
    );

    // 7. Handoff expands mentions in note ONLY, never in historical transcript messages
    const handoffRes = await fetch(`${hub.url}/api/cross-harness/handoff`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        fromHarness: "codex",
        fromSessionId: "src-sess-1",
        toHarness: "codex",
        note: "Apply @kb:http-prob-one during handoff",
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffPrompt = capturedTurns[2].params.prompt;
    assert.ok(handoffPrompt.includes("ROUTE_MARKER_777"), "Handoff must expand @kb mention in user note");
    // 8. Anti-recurrence gates, hotspotFiles, parentId, proposed isolation, and GET /api/kb?file=... filtering
    const childPropRes = await fetch(`${hub.url}/api/kb/attempts`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        problemId: "http-prob-child-proposed",
        problem: "Follow-up hotspot hardening on server/index.mjs",
        parentId: "http-prob-one",
        domain: "http",
        harness: "claude-code",
        action: "add",
        installState: "proposed",
        artifactKind: "script",
        artifactRef: "server/index.mjs",
        files: ["server/index.mjs", "web/kb-console.js"],
        rationale: "Keep unmeasured proposal isolated until live verification",
        predicted: "Hotspot count >= 2 on server/index.mjs and stateFilter=proposed isolates entry",
        observedStatus: "unmeasured",
        observed: "Drafted proposal awaiting verification",
        missedTargets: ["verify-live-route"],
      }),
    });
    assert.equal(childPropRes.status, 200);

    const kbFullRes = await fetch(`${hub.url}/api/kb?includeNative=0`);
    assert.equal(kbFullRes.status, 200);
    const kbFull = await kbFullRes.json();
    assert.equal(kbFull.proposedCount, 1, "GET /api/kb must expose proposedCount");
    assert.ok(kbFull.antiRecurrenceGates, "GET /api/kb must expose antiRecurrenceGates");
    assert.equal(kbFull.antiRecurrenceGates.proposedEntryCount, 1);
    assert.equal(kbFull.antiRecurrenceGates.proposedAttemptCount, 1);
    assert.equal(kbFull.antiRecurrenceGates.parentLinkedCount, 1);
    assert.equal(kbFull.antiRecurrenceGates.leakedMissedTargets, 0);
    assert.ok(kbFull.antiRecurrenceGates.fileIndexCount >= 2);
    assert.ok(kbFull.antiRecurrenceGates.hotspotCount >= 1);

    const topHotspot = (kbFull.hotspotFiles || []).find((h) => h.file === "server/index.mjs");
    assert.ok(topHotspot, "hotspotFiles must include server/index.mjs");
    assert.ok(topHotspot.count >= 2, "server/index.mjs linked by 2+ entries must have count >= 2");
    assert.ok(topHotspot.entryIds.includes("http-prob-one") && topHotspot.entryIds.includes("http-prob-child-proposed"));

    const childEntry = kbFull.entries.find((e) => e.id === "http-prob-child-proposed");
    assert.ok(childEntry, "Expected child proposed entry in /api/kb entries");
    assert.equal(childEntry.parentId, "http-prob-one");
    assert.equal(childEntry.latestInstallState, "proposed");
    assert.equal(childEntry.hasProposed, true);
    assert.deepEqual(childEntry.canonicalFiles, ["server/index.mjs", "web/kb-console.js"]);

    const kbPropOnlyRes = await fetch(`${hub.url}/api/kb?stateFilter=proposed&includeNative=0`);
    assert.equal(kbPropOnlyRes.status, 200);
    const kbPropOnly = await kbPropOnlyRes.json();
    assert.deepEqual(
      kbPropOnly.entries.map((e) => e.id),
      ["http-prob-child-proposed"],
      "GET /api/kb?stateFilter=proposed must isolate proposed entries"
    );
    assert.ok(
      kbPropOnly.guardrails.some((g) => g.id === "http-guardrail-shared"),
      "GET /api/kb?stateFilter=proposed must preserve guardrails list"
    );

    const kbByFileRes = await fetch(`${hub.url}/api/kb?kind=problem&file=${encodeURIComponent("web/kb-console.js")}&includeNative=0`);
    assert.equal(kbByFileRes.status, 200);
    const kbByFile = await kbByFileRes.json();
    assert.deepEqual(
      kbByFile.entries.map((e) => e.id),
      ["http-prob-child-proposed"],
      "GET /api/kb?file=web/kb-console.js must filter entries by canonical file path"
    );
  } finally {
    await hub?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("scripts/claude-desktop-kb.mjs stdio MCP JSON-RPC round-trip covers all 6 SIM v2 tools", async () => {
  const mcpScript = path.join(REPO_ROOT, "scripts", "claude-desktop-kb.mjs");
  assert.ok(fs.existsSync(mcpScript), "scripts/claude-desktop-kb.mjs must exist");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-mcp-kb-"));
  const memDir = path.join(tmpDir, "memory");

  const child = spawn(process.execPath, [mcpScript, "--dir", memDir], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HARNESS_HUB_MEMORY_DIR: memDir },
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
  });

  let seq = 1;
  function rpc(method, params) {
    const id = seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout on ${method}`));
      }, 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  try {
    const initResp = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "unit-test", version: "1.0.0" },
    });
    assert.equal(initResp.result.serverInfo.name, "harness-kb");

    // Notification without id must not produce an error
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const pingResp = await rpc("ping", {});
    assert.deepEqual(pingResp.result, {});

    const listResp = await rpc("tools/list", {});
    const toolNames = listResp.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "kb_add_alias",
      "kb_append_attempt",
      "kb_current",
      "kb_query",
      "kb_read_doc",
      "kb_verify_attempt",
    ]);

    const currentResp = await rpc("tools/call", { name: "kb_current", arguments: {} });
    assert.ok(!currentResp.result.isError);
    assert.ok(currentResp.result.content[0].text.includes("CURRENT.md"));

    const cloudDocResp = await rpc("tools/call", {
      name: "kb_read_doc",
      arguments: { name: "cloud", offset: 0, limit: 20 },
    });
    assert.ok(!cloudDocResp.result.isError);
    assert.ok(cloudDocResp.result.content[0].text.includes("Cloud-Shareable Policy"));

    const appendResp = await rpc("tools/call", {
      name: "kb_append_attempt",
      arguments: {
        problemId: "mcp-roundtrip-entry",
        problem: "重启Bridge后恢复MCP连接",
        domain: "mcp",
        observedStatus: "unmeasured",
        rationale: "Validate stdio JSON-RPC lifecycle",
        predicted: "Default harness claude-code and proposed install_state",
        observed: "Appended via MCP tool",
        files: ["scripts/claude-desktop-kb.mjs"],
        missedTargets: ["mcp-reconnect"],
      },
    });
    assert.ok(!appendResp.result.isError);
    const appendedJson = JSON.parse(appendResp.result.content[0].text);
    assert.equal(appendedJson.ok, true);
    assert.equal(appendedJson.attempt.install_state, "proposed");
    assert.ok(appendedJson.attempt.provenance.harness.includes("claude-code"));

    const verifyResp = await rpc("tools/call", {
      name: "kb_verify_attempt",
      arguments: {
        attemptId: appendedJson.attemptId,
        observedStatus: "confirmed",
        observed: "Verified MCP stdio round-trip",
        fixedTargets: ["mcp-reconnect"],
      },
    });
    assert.ok(!verifyResp.result.isError);
    const verifiedJson = JSON.parse(verifyResp.result.content[0].text);
    assert.equal(verifiedJson.ok, true);
    assert.equal(verifiedJson.entry.attempts[0].install_state, "active");
    assert.deepEqual(verifiedJson.entry.unresolvedTargets, []);

    const aliasResp = await rpc("tools/call", {
      name: "kb_add_alias",
      arguments: {
        fromId: "mcp-old-slug",
        toId: "mcp-roundtrip-entry",
      },
    });
    assert.ok(!aliasResp.result.isError);
    assert.equal(JSON.parse(aliasResp.result.content[0].text).ok, true);

    const queryTextResp = await rpc("tools/call", {
      name: "kb_query",
      arguments: {
        q: "重启Bridge",
        file: "scripts/claude-desktop-kb.mjs",
      },
    });
    assert.ok(!queryTextResp.result.isError);
    assert.ok(queryTextResp.result.content[0].text.includes("mcp-roundtrip-entry"));

    const queryResp = await rpc("tools/call", {
      name: "kb_query",
      arguments: {
        q: "重启Bridge",
        file: "scripts/claude-desktop-kb.mjs",
        json: true,
      },
    });
    assert.ok(!queryResp.result.isError);
    const queriedJson = JSON.parse(queryResp.result.content[0].text);
    assert.equal(queriedJson.total, 1);
    assert.equal(queriedJson.results[0].id, "mcp-roundtrip-entry");
  } finally {
    rl.close();
    child.stdin.end();
    child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("Proposed isolation & full >120 KB entry + alias autocomplete in composer-assist", async () => {
  const { entrySummaryStats } = await import("../server/memory/schema.mjs");
  const { searchMentions } = await import("../server/lib/composer-assist.mjs");

  const stats = entrySummaryStats({
    id: "active-plus-prop",
    entry_kind: "problem",
    verified_on: [{ harness: "codex", status: "confirmed" }],
    attempts: [
      { id: "a1", install_state: "active", observed: { status: "confirmed", fixed_targets: ["t1"] } },
      { id: "a2", install_state: "proposed", observed: { status: "unmeasured", missed_targets: ["future-t2"] } },
    ],
  });
  assert.equal(stats.latestStatus, "confirmed");
  assert.equal(stats.resolutionState, "resolved");
  assert.equal(stats.hasProposed, true);
  assert.deepEqual(stats.unresolvedTargets, []);

  const kbEntries = Array.from({ length: 160 }, (_, idx) => ({
    id: `fill-${idx}`,
    title: `Filler ${idx}`,
    domain: "general",
    latestStatus: "confirmed",
    entry_kind: "problem",
  }));
  kbEntries.push({
    id: "tail-kb-161",
    title: "Tail KB entry beyond 120 slice",
    domain: "harness",
    latestStatus: "confirmed",
    entry_kind: "problem",
    aliases: ["legacy-tail-161"],
  });
  const byId = searchMentions({ q: "kb:tail-kb-161", category: "kb", kbEntries });
  assert.ok(byId.items.some((i) => i.id === "kb:tail-kb-161"));
  const byAlias = searchMentions({ q: "kb:legacy-tail-161", category: "kb", kbEntries });
  assert.ok(byAlias.items.some((i) => i.id === "kb:tail-kb-161"));
});

const failed = results.filter((r) => !r.ok);
console.log(`Unified Memory suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
