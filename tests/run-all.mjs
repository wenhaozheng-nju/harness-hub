#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SUITES = [
  { name: "artifact-preview", file: "test-artifact-preview.mjs" },
  { name: "input-images", file: "test-input-images.mjs" },
  { name: "assistant-wire-and-routing", file: "test-assistant-wire-and-routing.mjs" },
  { name: "security-auth", file: "test-security-auth.mjs" },
  { name: "discovery", file: "test-discovery.mjs" },
  { name: "unified-memory", file: "test-unified-memory.mjs" },
  { name: "memory-recall", file: "test-memory-recall.mjs" },
  { name: "runtime-telemetry", file: "test-runtime-telemetry.mjs" },
  { name: "adapters-and-api", file: "test-adapters-and-api.mjs" },
  { name: "codex-rollouts", file: "test-codex-rollouts.mjs" },
  { name: "codex-native", file: "test-native-codex.mjs" },
  { name: "claude-native", file: "test-claude-native.mjs" },
  { name: "gemini-native", file: "test-gemini-native.mjs" },
  { name: "antigravity-native", file: "test-native-antigravity.mjs" },
  { name: "copilot-openclaw-native", file: "test-native-copilot-openclaw.mjs" },
  { name: "copilot-desktop-extension", file: "test-copilot-desktop-extension.mjs" },
  { name: "copilot-desktop-sync", file: "test-copilot-desktop-sync.mjs" },
  { name: "copilot-session-status", file: "test-copilot-session-status.mjs" },
  { name: "copilot-transcript-responsiveness", file: "test-copilot-transcript-responsiveness.mjs" },
  { name: "antigravity-quota", file: "test-antigravity-quota.mjs" },
  { name: "antigravity-desktop", file: "test-antigravity-desktop.mjs" },
  { name: "muse", file: "test-muse.mjs" },
  { name: "runtime-recovery", file: "test-runtime-recovery.mjs" },
  { name: "session-directory-concurrency", file: "test-session-directory-concurrency.mjs" },
  { name: "sse-focus-ordering", file: "test-sse-focus-ordering.mjs" },
  { name: "unified-assistant", file: "test-unified-assistant.mjs" },
  { name: "assistant-interruption", file: "test-assistant-interruption.mjs" },
  { name: "assistant-status", file: "test-assistant-status.mjs" },
  { name: "interactions", file: "test-interactions.mjs" },
  { name: "hub-choice-questions", file: "test-hub-choice-questions.mjs" },
  { name: "interactions-frontend", file: "test-interactions-frontend.mjs" },
  { name: "copilot-interactions", file: "test-copilot-interactions.mjs" },
  { name: "claude-openclaw-interactions", file: "test-claude-openclaw-interactions.mjs" },
  { name: "antigravity-interactions", file: "test-antigravity-interactions.mjs" },
  { name: "model-scoring", file: "test-model-scoring.mjs" },
  { name: "codex-tool-guardrails", file: "test-codex-tool-guardrails.mjs" },
  { name: "assistant-quota-handoff", file: "test-assistant-quota-handoff.mjs" },
  { name: "assistant-routing-model-policy", file: "test-assistant-routing-model-policy.mjs" },
  { name: "ui-overflow-and-model-catalogs", file: "test-ui-overflow-and-model-catalogs.mjs" },
  { name: "backend-regressions", file: "test-backend-regressions.mjs" },
  { name: "composer-enter", file: "test-composer-enter.mjs" },
  { name: "composer-and-transcript-view", file: "test-composer-and-transcript-view.mjs" },
  { name: "frontend-responsive", file: "test-frontend-responsive.mjs" },
  { name: "refresh-content", file: "test-refresh-content.mjs" },
  { name: "reopen-session-transcript-browser", file: "test-reopen-session-transcript-browser.mjs" },
  { name: "running-session-browser", file: "test-running-session-browser.mjs" },
  { name: "ipad-keyboard-browser", file: "test-ipad-keyboard-browser.mjs" },
  { name: "execution-fold-pointer-browser", file: "test-execution-fold-pointer-browser.mjs" },
  { name: "live-reasoning-render-browser", file: "test-live-reasoning-render-browser.mjs" },
  { name: "cross-harness-return", file: "test-cross-harness-return.mjs" },
  { name: "windows-compat", file: "test-windows-compat.mjs" },
  { name: "freeze-hardening", file: "test-freeze-hardening.mjs" },
  { name: "maintenance-gate", file: "test-maintenance-gate.mjs" },
  { name: "session-lifecycle-hardening", file: "test-session-lifecycle-hardening.mjs" },
];

const SUITE_TIMEOUT_MS = Number(process.env.HARNESS_HUB_TEST_TIMEOUT_MS || 90_000);

function runSuite(suite) {
  return new Promise((resolve) => {
    const filePath = path.join(__dirname, suite.file);
    if (!fs.existsSync(filePath)) {
      resolve({
        ...suite,
        ok: false,
        code: 1,
        ms: 0,
        reason: `missing file: ${suite.file}`,
      });
      return;
    }

    const startedAt = Date.now();
    console.log(`\n=== Running suite: ${suite.name} (${suite.file}) ===`);

    const child = spawn(process.execPath, [filePath], {
      cwd: path.resolve(__dirname, ".."),
      stdio: "inherit",
      env: {
        ...process.env,
        HARNESS_HUB_NO_MDNS: "1",
        HARNESS_HUB_MDNS: "0",
      },
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, SUITE_TIMEOUT_MS);
    timer.unref();

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ...suite,
        ok: false,
        code: 1,
        ms: Date.now() - startedAt,
        reason: err.message,
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const ms = Date.now() - startedAt;
      if (timedOut) {
        resolve({
          ...suite,
          ok: false,
          code: 124,
          ms,
          reason: `timed out after ${SUITE_TIMEOUT_MS}ms`,
        });
        return;
      }
      resolve({
        ...suite,
        ok: code === 0,
        code: code ?? (signal ? 1 : 0),
        ms,
        reason: signal ? `signal ${signal}` : "",
      });
    });
  });
}

async function main() {
  const filters = process.argv.slice(2).map((arg) => arg.toLowerCase());
  const selected = filters.length === 0
    ? SUITES
    : SUITES.filter((s) => filters.some((f) => s.name.includes(f) || s.file.toLowerCase().includes(f)));

  if (selected.length === 0) {
    console.error(`No test suites matched filters: ${filters.join(", ")}`);
    process.exit(1);
  }

  const totalStart = Date.now();
  const results = [];

  for (const suite of selected) {
    const res = await runSuite(suite);
    results.push(res);
  }

  const totalMs = Date.now() - totalStart;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;

  console.log("\n=== Harness Hub Test Summary ===");
  for (const r of results) {
    const status = r.ok ? "PASS" : "FAIL";
    const suffix = r.reason ? ` (${r.reason})` : "";
    console.log(`  [${status}] ${r.name.padEnd(22)} ${String(r.ms).padStart(6)}ms${suffix}`);
  }
  console.log(`Total: ${passed}/${results.length} passed in ${totalMs}ms`);

  if (failed > 0) {
    process.exit(1);
  }
}

await main();
