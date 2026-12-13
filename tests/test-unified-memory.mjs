#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
    const svc = createMemoryService({ memoryDir, workspaces: [tmpDir], skillRoots: [] });
    const first = await svc.ensureInitialized({ withExamples: false });
    assert.equal(first.memoryDir, memoryDir);
    assert.equal(first.initialized, true);
    assert.ok(Array.isArray(first.createdFiles) && first.createdFiles.length > 0);

    for (const file of ["CURRENT.md", "INDEX.md", "SIM.md", "ROBUST.md", "TRANSFER.md", "STALE.md", "SKILLS.md"]) {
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
    const svc = createMemoryService({ memoryDir, workspaces: [tmpDir], skillRoots: [] });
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
      evidence: ["tests/lockfile.test.mjs passed with sk-fake1234567890abcdef1234567890"],
      transferMode: "direct",
    });
    assert.equal(appended.ok, true);
    assert.ok(appended.entryId);
    assert.ok(appended.attemptId);

    // Verify secrets were scrubbed in persisted docs/overview
    const simDoc = await svc.getDoc("SIM.md");
    assert.ok(!simDoc.content.includes("secretTokenValue1234567890abcdef"), "Bearer secret must be scrubbed in SIM.md");
    assert.ok(!simDoc.content.includes("sk-fake1234567890abcdef1234567890"), "API key must be scrubbed in SIM.md");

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
    const svc = createMemoryService({ memoryDir, workspaces: [wsDir], skillRoots: [] });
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

const failed = results.filter((r) => !r.ok);
console.log(`Unified Memory suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
