import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_QUICK_COMMANDS_FILE = path.join(
  os.homedir(),
  ".harness-hub",
  "quick-commands.json"
);

const MAX_COMMANDS = 200;
const SAFE_HARNESS_FILTER_RE = /^[a-z0-9._:@-]{1,64}$/;

function buildDefaultCommands(now = Date.now()) {
  return [
    {
      id: "qc_git_review",
      label: "Review Git Diff",
      prompt:
        "Inspect the current workspace git diff and changed files. Highlight edge-case bugs, regressions, and concrete improvements.",
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 4000,
      updatedAtMs: now - 4000,
    },
    {
      id: "qc_root_cause",
      label: "Root Cause & Minimal Fix",
      prompt:
        "Gather logs and code evidence to isolate the root cause first, apply a minimal clean fix, and run relevant verification checks.",
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 3000,
      updatedAtMs: now - 3000,
    },
    {
      id: "qc_test_verify",
      label: "Run Tests & Summarize",
      prompt:
        "Run the project's test suite and static checks, then summarize pass/fail counts, key evidence, and any remaining risks.",
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 2000,
      updatedAtMs: now - 2000,
    },
    {
      id: "qc_progress_summary",
      label: "Progress & Next Steps",
      prompt:
        "Provide a concise summary of completed work, open blockers, verification evidence, and the recommended next action.",
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 1000,
      updatedAtMs: now - 1000,
    },
  ];
}

function normalizeCwd(raw) {
  const s = String(raw || "").trim();
  if (!s || s.startsWith("__")) return "";
  return s.replace(/[\\/]+$/, "") || s;
}

function normalizeHarness(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "all") return "";
  return SAFE_HARNESS_FILTER_RE.test(s) ? s : "";
}

function normalizeEntry(raw, fallbackNow = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const label = String(raw.label || "").trim().slice(0, 60);
  const prompt = String(raw.prompt || "").trim().slice(0, 4000);
  if (!id || !label || !prompt) return null;
  const cwd = normalizeCwd(raw.cwd);
  const scope = raw.scope === "project" && cwd ? "project" : "global";
  const harness = normalizeHarness(raw.harness);
  const createdAtMs = Number(raw.createdAtMs) || fallbackNow;
  const updatedAtMs = Number(raw.updatedAtMs) || createdAtMs;
  return {
    id,
    label,
    prompt,
    scope,
    cwd: scope === "project" ? cwd : "",
    harness,
    createdAtMs,
    updatedAtMs,
  };
}

function httpErr(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function createQuickCommandsStore(filePath = DEFAULT_QUICK_COMMANDS_FILE) {
  const storeFile = path.resolve(filePath);

  function save(list) {
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true, mode: 0o700 });
      const tmp = storeFile + ".tmp." + process.pid + "." + Date.now();
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, commands: list }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, storeFile);
    } catch {
      // Ignore write failures in read-only test contexts.
    }
  }

  function load() {
    try {
      if (!fs.existsSync(storeFile)) {
        const seeded = buildDefaultCommands();
        save(seeded);
        return seeded;
      }
      const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.commands)
        ? parsed.commands
        : null;
      if (!rawList) {
        const seeded = buildDefaultCommands();
        save(seeded);
        return seeded;
      }
      return rawList.map((item) => normalizeEntry(item)).filter(Boolean).slice(0, MAX_COMMANDS);
    } catch {
      return buildDefaultCommands();
    }
  }

  let commands = load();

  function list({ cwd = "", harness = "" } = {}) {
    const filterCwd = normalizeCwd(cwd);
    const filterHarness = normalizeHarness(harness);
    const matched = commands.filter((cmd) => {
      if (filterCwd && cmd.scope === "project" && cmd.cwd !== filterCwd) return false;
      if (filterHarness && cmd.harness && cmd.harness !== filterHarness) return false;
      return true;
    });
    return matched
      .slice()
      .sort((a, b) => {
        const aProj = filterCwd && a.scope === "project" && a.cwd === filterCwd ? 1 : 0;
        const bProj = filterCwd && b.scope === "project" && b.cwd === filterCwd ? 1 : 0;
        if (bProj !== aProj) return bProj - aProj;
        return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
      });
  }

  function upsert({ id, label, prompt, scope, cwd, harness } = {}) {
    const cleanLabel = String(label || "").trim().slice(0, 60);
    const cleanPrompt = String(prompt || "").trim().slice(0, 4000);
    if (!cleanLabel) throw httpErr("Quick command label is required", 400);
    if (!cleanPrompt) throw httpErr("Quick command prompt is required", 400);
    const normCwd = normalizeCwd(cwd);
    const normScope = scope === "project" && normCwd ? "project" : "global";
    const normHarness = normalizeHarness(harness);
    const now = Date.now();
    const cleanId = String(id || "").trim();
    const existingIdx = cleanId ? commands.findIndex((c) => c.id === cleanId) : -1;

    let record;
    if (existingIdx >= 0) {
      record = {
        ...commands[existingIdx],
        label: cleanLabel,
        prompt: cleanPrompt,
        scope: normScope,
        cwd: normScope === "project" ? normCwd : "",
        harness: normHarness,
        updatedAtMs: now,
      };
      commands[existingIdx] = record;
    } else {
      if (commands.length >= MAX_COMMANDS) {
        throw httpErr("Maximum number of quick commands reached (" + MAX_COMMANDS + ")", 400);
      }
      record = {
        id:
          cleanId && /^[a-zA-Z0-9_-]{3,48}$/.test(cleanId)
            ? cleanId
            : "qc_" + crypto.randomBytes(5).toString("hex"),
        label: cleanLabel,
        prompt: cleanPrompt,
        scope: normScope,
        cwd: normScope === "project" ? normCwd : "",
        harness: normHarness,
        createdAtMs: now,
        updatedAtMs: now,
      };
      commands.unshift(record);
    }

    save(commands);
    return { command: record, commands: list() };
  }

  function remove(id) {
    const cleanId = String(id || "").trim();
    const idx = commands.findIndex((c) => c.id === cleanId);
    if (idx < 0) throw httpErr("Quick command not found", 404);
    commands.splice(idx, 1);
    save(commands);
    return { ok: true, commands: list() };
  }

  return {
    storeFile,
    list,
    upsert,
    remove,
  };
}
