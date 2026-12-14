import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { samePath, stripWinVerbatimPrefix, writeFileAtomicSync } from "./platform.mjs";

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
      labelI18n: {
        en: "Review Git Diff",
        zh: "审查当前 Git 改动",
      },
      prompt:
        "Inspect the current workspace git diff and changed files. Highlight edge-case bugs, regressions, and concrete improvements.",
      promptI18n: {
        en: "Inspect the current workspace git diff and changed files. Highlight edge-case bugs, regressions, and concrete improvements.",
        zh: "请查看当前工作区的 git diff 与变更文件，重点指出边界缺陷、回归风险和具体改进建议。",
      },
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 4000,
      updatedAtMs: now - 4000,
    },
    {
      id: "qc_root_cause",
      label: "Root Cause & Minimal Fix",
      labelI18n: {
        en: "Root Cause & Minimal Fix",
        zh: "定位根因并最小化修复",
      },
      prompt:
        "Gather logs and code evidence to isolate the root cause first, apply a minimal clean fix, and run relevant verification checks.",
      promptI18n: {
        en: "Gather logs and code evidence to isolate the root cause first, apply a minimal clean fix, and run relevant verification checks.",
        zh: "请先收集日志与代码证据定位根因，再实施最小且彻底的修复，并运行相关测试完成验证。",
      },
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 3000,
      updatedAtMs: now - 3000,
    },
    {
      id: "qc_test_verify",
      label: "Run Tests & Summarize",
      labelI18n: {
        en: "Run Tests & Summarize",
        zh: "运行测试并汇总结果",
      },
      prompt:
        "Run the project's test suite and static checks, then summarize pass/fail counts, key evidence, and any remaining risks.",
      promptI18n: {
        en: "Run the project's test suite and static checks, then summarize pass/fail counts, key evidence, and any remaining risks.",
        zh: "请运行项目相关回归测试与静态检查，汇总通过/失败数量、关键证据以及剩余风险。",
      },
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 2000,
      updatedAtMs: now - 2000,
    },
    {
      id: "qc_progress_summary",
      label: "Progress & Next Steps",
      labelI18n: {
        en: "Progress & Next Steps",
        zh: "阶段进展与下一步",
      },
      prompt:
        "Provide a concise summary of completed work, open blockers, verification evidence, and the recommended next action.",
      promptI18n: {
        en: "Provide a concise summary of completed work, open blockers, verification evidence, and the recommended next action.",
        zh: "请简明汇总当前已完成项、未解决阻塞点、验证证据以及建议的下一步动作。",
      },
      scope: "global",
      cwd: "",
      harness: "",
      createdAtMs: now - 1000,
      updatedAtMs: now - 1000,
    },
  ];
}

const DEFAULT_I18N_BY_ID = new Map(
  buildDefaultCommands(0).map((item) => [
    item.id,
    { labelI18n: item.labelI18n, promptI18n: item.promptI18n },
  ])
);

function normalizeI18nMap(raw, maxLen) {
  if (!raw || typeof raw !== "object") return undefined;
  const out = {};
  if (typeof raw.en === "string" && raw.en.trim()) {
    out.en = raw.en.trim().slice(0, maxLen);
  }
  if (typeof raw.zh === "string" && raw.zh.trim()) {
    out.zh = raw.zh.trim().slice(0, maxLen);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeCwd(raw) {
  const cleaned = stripWinVerbatimPrefix(String(raw || "").trim());
  if (!cleaned || cleaned.startsWith("__")) return "";
  if (process.platform === "win32") {
    if (/^[a-zA-Z]:[\\/]*$/.test(cleaned)) {
      return `${cleaned[0].toUpperCase()}:\\`;
    }
    if (/^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith("\\\\")) {
      return path.resolve(cleaned);
    }
  } else if (cleaned.startsWith("/")) {
    return path.resolve(cleaned);
  }
  return cleaned.replace(/[\\/]+$/, "") || cleaned;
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
  const defaults = DEFAULT_I18N_BY_ID.get(id);
  const labelI18n =
    normalizeI18nMap(raw.labelI18n, 60) ||
    (defaults && label === defaults.labelI18n.en ? { ...defaults.labelI18n } : undefined);
  const promptI18n =
    normalizeI18nMap(raw.promptI18n, 4000) ||
    (defaults && prompt === defaults.promptI18n.en ? { ...defaults.promptI18n } : undefined);
  return {
    id,
    label,
    ...(labelI18n ? { labelI18n } : {}),
    prompt,
    ...(promptI18n ? { promptI18n } : {}),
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
      writeFileAtomicSync(
        storeFile,
        JSON.stringify({ version: 1, commands: list }, null, 2) + "\n",
        { mode: 0o600, dirMode: 0o700 }
      );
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
      if (filterCwd && cmd.scope === "project" && !samePath(cmd.cwd, filterCwd)) return false;
      if (filterHarness && cmd.harness && cmd.harness !== filterHarness) return false;
      return true;
    });
    return matched
      .slice()
      .sort((a, b) => {
        const aProj = filterCwd && a.scope === "project" && samePath(a.cwd, filterCwd) ? 1 : 0;
        const bProj = filterCwd && b.scope === "project" && samePath(b.cwd, filterCwd) ? 1 : 0;
        if (bProj !== aProj) return bProj - aProj;
        return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
      });
  }

  function upsert({ id, label, prompt, labelI18n, promptI18n, scope, cwd, harness } = {}) {
    const cleanLabel = String(label || "").trim().slice(0, 60);
    const cleanPrompt = String(prompt || "").trim().slice(0, 4000);
    if (!cleanLabel) throw httpErr("Quick command label is required", 400);
    if (!cleanPrompt) throw httpErr("Quick command prompt is required", 400);
    const normCwd = normalizeCwd(cwd);
    const normScope = scope === "project" && normCwd ? "project" : "global";
    const normHarness = normalizeHarness(harness);
    const normLabelI18n = normalizeI18nMap(labelI18n, 60);
    const normPromptI18n = normalizeI18nMap(promptI18n, 4000);
    const now = Date.now();
    const cleanId = String(id || "").trim();
    const existingIdx = cleanId ? commands.findIndex((c) => c.id === cleanId) : -1;

    let record;
    if (existingIdx >= 0) {
      const prev = commands[existingIdx];
      record = {
        ...prev,
        label: cleanLabel,
        prompt: cleanPrompt,
        scope: normScope,
        cwd: normScope === "project" ? normCwd : "",
        harness: normHarness,
        updatedAtMs: now,
      };
      if (normLabelI18n) record.labelI18n = normLabelI18n;
      else if (labelI18n === null || cleanLabel !== prev.label) delete record.labelI18n;
      if (normPromptI18n) record.promptI18n = normPromptI18n;
      else if (promptI18n === null || cleanPrompt !== prev.prompt) delete record.promptI18n;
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
        ...(normLabelI18n ? { labelI18n: normLabelI18n } : {}),
        prompt: cleanPrompt,
        ...(normPromptI18n ? { promptI18n: normPromptI18n } : {}),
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
