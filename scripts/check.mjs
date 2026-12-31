#!/usr/bin/env node
/**
 * Zero-dependency quality gate for the Harness Hub open-source repository.
 *
 * Usage:
 *   node scripts/check.mjs --syntax            Syntax, local ESM import existence, and secret hygiene checks
 *   node scripts/check.mjs --secrets           Secret-file and secret-pattern guard over tracked/unignored files
 *   node scripts/check.mjs --pre-commit        Guard against staged index (forbidden paths, secrets, syntax)
 *   node scripts/check.mjs --quick             --syntax + fast core unit tests
 *   node scripts/check.mjs --all               --syntax + full JS and Python test suites
 *   node scripts/check.mjs --filter <text>     --syntax + tests whose path includes <text>
 *   node scripts/check.mjs --list              List discovered test files without running them
 *
 * Default mode (no flags): --quick.
 * Never prints matched secret values; reports only file:line [rule].
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const ARTIFACT_SCRATCH_BASE = path.join(
  os.homedir(),
  ".local",
  "share",
  "codex",
  "task-artifacts",
  "2026-04-20"
);

const QUICK_JS_TESTS = [
  "tests/test-model-scoring.mjs",
  "tests/test-codex-tool-guardrails.mjs",
  "tests/test-assistant-quota-handoff.mjs",
  "tests/test-assistant-routing-model-policy.mjs",
  "tests/test-assistant-wire-and-routing.mjs",
  "tests/test-assistant-status.mjs",
  "tests/test-maintenance-gate.mjs",
  "tests/test-copilot-session-status.mjs",
  "tests/test-input-images.mjs",
  "tests/test-freeze-hardening.mjs",
  "tests/test-memory-recall.mjs",
  "tests/test-unified-memory.mjs",
  "ios/tests/test-ios-bridge-and-scripts.mjs",
];

const FORBIDDEN_FILE_RULES = [
  { name: "maintenance_local_json", test: (p) => /^maintenance\/local(?:\..+)?\.json$/i.test(p) || /^maintenance\/.*\.local\.json$/i.test(p) },
  { name: "env_file", test: (p) => /(?:^|\/)\.env(?:\..+)?$/i.test(p) && !/(?:^|\/)\.env\.example$/i.test(p) },
  { name: "key_or_cert_material", test: (p) => /\.(?:pem|key|p12|pfx|keystore|mobileprovision|cer|crt)$/i.test(p) },
  { name: "secret_named_file", test: (p) => /(?:^|\/)(?:.*secret.*\.json|.*token.*\.json|.*credential.*\.json|auth\.json|\.?relay-token.*|.*\.(?:secret|token))$/i.test(p) },
  { name: "python_bytecode_or_cache", test: (p) => /(?:^|\/)__pycache__(?:\/|$)/.test(p) || /\.(?:pyc|pyo|pyd)$/i.test(p) },
  { name: "test_tmp_dir", test: (p) => /(?:^|\/)\.test-tmp(?:\/|$)/.test(p) },
  { name: "log_or_backup_file", test: (p) => /\.log(?:\.|$)/i.test(p) || /\.bak(?:$|[._-])/i.test(p) },
];

const SYNTHETIC_REDACTION_FIXTURE_RE =
  /(?:1234567890|9876543210|dummy|testCaseInsensitive|secretShouldNeverAppear|example\.com|internal\.example)/i;

const SECRET_PATTERNS = [
  { name: "private_key_block", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  {
    name: "openai_sk",
    re: /\b(sk-[A-Za-z0-9_-]{20,})\b/,
    allowValue: (val, relPath) => relPath.startsWith("tests/") && SYNTHETIC_REDACTION_FIXTURE_RE.test(val),
  },
  {
    name: "github_pat",
    re: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,})\b/,
    allowValue: (val, relPath) => relPath.startsWith("tests/") && SYNTHETIC_REDACTION_FIXTURE_RE.test(val),
  },
  { name: "github_fine_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: "google_api_key",
    re: /\b(AIza[0-9A-Za-z_-]{35})\b/,
    allowValue: (val, relPath) => relPath.startsWith("tests/") && SYNTHETIC_REDACTION_FIXTURE_RE.test(val),
  },
  { name: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "telegram_bot_token", re: /\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { name: "jwt_like", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  {
    name: "bearer_literal",
    re: /Bearer\s+([A-Za-z0-9._\-]{20,})/,
    allowValue: (_val, relPath) => relPath.startsWith("tests/"),
  },
  {
    name: "basic_auth_url",
    re: /(https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s"']*)/,
    allowValue: (val, relPath) =>
      val.startsWith("https://user:pass@host") ||
      (relPath.startsWith("tests/") && SYNTHETIC_REDACTION_FIXTURE_RE.test(val)),
  },
  {
    name: "hardcoded_secret_assign",
    re: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|relay[_-]?token|auth[_-]?token|bot[_-]?token|client[_-]?secret|password|passwd|webhook[_-]?secret|cookie)\b\s*[:=]\s*['"]([^'"$\{\s]{12,})['"]/i,
    allowValue: (_val, relPath) => relPath.startsWith("tests/"),
  },
  { name: "env_secret_value_xml", re: /(?:token|secret|password|api_?key|cookie)<\/key>\s*<string>[^<]{8,}<\/string>/i, multiline: true },
  {
    name: "hardcoded_personal_home_path",
    re: /(\/Users\/(?!your-?name\b|example\b|runner\b|user\b|alice\b|bob\b|test\b|demo\b|username\b|shared\b)[a-z0-9._-]+\/)/i,
    allowValue: (_val, relPath) => relPath === "scripts/check.mjs" || relPath.startsWith("tests/"),
  },
];

const BINARY_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".tar", ".pdf", ".ipa"]);
const PY_COMPILE_HELPER = `
import json, sys
files = json.loads(sys.argv[1])
errors = []
for f in files:
    try:
        with open(f, "rb") as fh:
            compile(fh.read(), f, "exec")
    except SyntaxError as exc:
        errors.append({"file": f, "msg": str(exc)})
print(json.dumps(errors))
sys.exit(1 if errors else 0)
`;

function parseArgs(argv) {
  const opts = {
    mode: "quick",
    filter: null,
    timeoutMs: 120_000,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--syntax") opts.mode = "syntax";
    else if (arg === "--secrets") opts.mode = "secrets";
    else if (arg === "--pre-commit") opts.mode = "pre-commit";
    else if (arg === "--quick") opts.mode = "quick";
    else if (arg === "--all") opts.mode = "all";
    else if (arg === "--list") opts.list = true;
    else if (arg === "--filter") {
      const val = argv[i + 1];
      if (!val) failArg("--filter requires a substring argument");
      opts.filter = val;
      opts.mode = "filter";
      i += 1;
    } else if (arg === "--timeout-ms") {
      const val = Number(argv[i + 1]);
      if (!Number.isFinite(val) || val < 1000) failArg("--timeout-ms requires a number >= 1000");
      opts.timeoutMs = val;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/check.mjs [--syntax|--secrets|--pre-commit|--quick|--all|--filter <text>|--list] [--timeout-ms <ms>]"
      );
      process.exit(0);
    } else {
      failArg(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function failArg(msg) {
  console.error(`Error: ${msg}`);
  process.exit(2);
}

function gitZ(args) {
  const out = execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  return out.split("\0").filter(Boolean);
}

function listWorkspaceFiles() {
  return [...new Set(gitZ(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]))].sort();
}

function listStagedFiles() {
  return [...new Set(gitZ(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]))].sort();
}

function isVendor(relPath) {
  return relPath.startsWith("web/vendor/");
}

function checkForbiddenPaths(relPaths) {
  const hits = [];
  for (const relPath of relPaths) {
    for (const rule of FORBIDDEN_FILE_RULES) {
      if (rule.test(relPath)) {
        hits.push(`${relPath} [${rule.name}]`);
      }
    }
  }
  return hits;
}

function scanMultilineSecrets(text, relPath, startLine = 1) {
  const hits = [];
  for (const rule of SECRET_PATTERNS) {
    if (!rule.multiline) continue;
    const globalRe = new RegExp(rule.re.source, `${rule.re.flags.replace(/g/g, "")}g`);
    for (const m of text.matchAll(globalRe)) {
      if (rule.allowValue && rule.allowValue(m[1], relPath)) continue;
      const lineOffset = text.slice(0, m.index).split(/\r?\n/).length - 1;
      hits.push(`${relPath}:${startLine + lineOffset} [${rule.name}]`);
    }
  }
  return hits;
}

function scanTextForSecrets(text, relPath, startLine = 1) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of SECRET_PATTERNS) {
      if (rule.multiline) continue;
      const m = rule.re.exec(line);
      if (!m) continue;
      if (rule.allowValue && rule.allowValue(m[1], relPath)) continue;
      hits.push(`${relPath}:${startLine + i} [${rule.name}]`);
    }
  }
  hits.push(...scanMultilineSecrets(text, relPath, startLine));
  return hits;
}

function scanWorkingTreeSecrets(relPaths) {
  const hits = [];
  for (const relPath of relPaths) {
    if (isVendor(relPath)) continue;
    const ext = path.extname(relPath).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;
    const abs = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    hits.push(...scanTextForSecrets(buf.toString("utf8"), relPath));
  }
  return hits;
}

function scanStagedDiffSecrets(stagedFiles = listStagedFiles()) {
  const diff = execFileSync("git", ["diff", "--cached", "--unified=0", "--no-color"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 40 * 1024 * 1024,
  });
  const hits = [];
  const seen = new Set();
  const addHits = (list) => {
    for (const hit of list) {
      if (!seen.has(hit)) {
        seen.add(hit);
        hits.push(hit);
      }
    }
  };
  let curFile = null;
  let curLine = 0;
  let hunkLines = [];
  let hunkStart = 0;
  const flushHunk = () => {
    if (curFile && !isVendor(curFile) && hunkLines.length > 0) {
      addHits(scanTextForSecrets(hunkLines.join("\n"), curFile, hunkStart));
    }
    hunkLines = [];
  };
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith("+++ b/")) {
      flushHunk();
      curFile = raw.slice(6);
    } else if (raw.startsWith("+++ /dev/null")) {
      flushHunk();
      curFile = null;
    } else if (raw.startsWith("@@ ")) {
      flushHunk();
      const m = /\+(\d+)/.exec(raw);
      curLine = m ? Number(m[1]) : 0;
      hunkStart = curLine;
    } else if (raw.startsWith("+") && !raw.startsWith("+++")) {
      if (hunkLines.length === 0) hunkStart = curLine;
      hunkLines.push(raw.slice(1));
      curLine += 1;
    } else {
      flushHunk();
    }
  }
  flushHunk();
  for (const relPath of stagedFiles) {
    if (isVendor(relPath)) continue;
    const ext = path.extname(relPath).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;
    let buf;
    try {
      buf = execFileSync("git", ["show", `:${relPath}`], {
        cwd: REPO_ROOT,
        maxBuffer: 40 * 1024 * 1024,
      });
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    addHits(scanMultilineSecrets(buf.toString("utf8"), relPath));
  }
  return hits;
}

function detectShellInterpreter(targetPath, ext) {
  let firstLine = "";
  try {
    const fd = fs.openSync(targetPath, "r");
    try {
      const buf = Buffer.alloc(128);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      firstLine = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0] || "";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return ext === ".sh" ? "bash" : null;
  }
  if (/^#!\s*(?:\/usr)?\/bin\/(?:env\s+)?sh(?:\s|$)/.test(firstLine)) return "sh";
  if (/^#!\s*(?:\/usr)?\/bin\/(?:env\s+)?bash(?:\s|$)/.test(firstLine)) return "bash";
  if (ext === ".sh") return "bash";
  return null;
}

function checkSyntaxForPaths(relPaths, { fromIndex = false } = {}) {
  const errors = [];
  let tempDir = null;
  if (fromIndex) {
    fs.mkdirSync(ARTIFACT_SCRATCH_BASE, { recursive: true });
    tempDir = fs.mkdtempSync(path.join(ARTIFACT_SCRATCH_BASE, "harness-hub-check-"));
  }
  const pyTargets = [];
  const pyDisplayByTmp = new Map();
  let jsCount = 0;
  let shCount = 0;
  let jsonCount = 0;
  let plistCount = 0;

  const materialize = (relPath) => {
    if (!fromIndex) {
      const abs = path.join(REPO_ROOT, relPath);
      return fs.existsSync(abs) && fs.statSync(abs).isFile() ? abs : null;
    }
    const content = execFileSync("git", ["show", `:${relPath}`], {
      cwd: REPO_ROOT,
      maxBuffer: 40 * 1024 * 1024,
    });
    const dest = path.join(tempDir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    return dest;
  };

  try {
    for (const relPath of relPaths) {
      if (isVendor(relPath)) continue;
      const ext = path.extname(relPath).toLowerCase();
      if (![".mjs", ".js", ".py", ".sh", ".json", ".plist"].includes(ext)) continue;
      const target = materialize(relPath);
      if (!target) continue;

      if (ext === ".mjs" || ext === ".js") {
        jsCount += 1;
        const res = spawnSync(process.execPath, ["--check", target], { encoding: "utf8" });
        if (res.status !== 0) {
          errors.push(`node --check failed: ${relPath}\n${(res.stderr || res.stdout || "").trim()}`);
        }
      } else if (ext === ".py") {
        pyTargets.push(target);
        pyDisplayByTmp.set(target, relPath);
      } else if (ext === ".sh") {
        const interp = detectShellInterpreter(target, ext);
        if (interp) {
          shCount += 1;
          const res = spawnSync(interp, ["-n", target], { encoding: "utf8" });
          if (res.status !== 0) {
            errors.push(`${interp} -n failed: ${relPath}\n${(res.stderr || res.stdout || "").trim()}`);
          }
        }
      } else if (ext === ".json") {
        jsonCount += 1;
        try {
          JSON.parse(fs.readFileSync(target, "utf8"));
        } catch (err) {
          errors.push(`JSON parse failed: ${relPath} (${err.message})`);
        }
      } else if (ext === ".plist" && process.platform === "darwin") {
        plistCount += 1;
        const res = spawnSync("plutil", ["-lint", "-s", target], { encoding: "utf8" });
        if (res.status !== 0) {
          errors.push(`plutil -lint failed: ${relPath}\n${(res.stderr || res.stdout || "").trim()}`);
        }
      }
    }

    if (pyTargets.length > 0) {
      const res = spawnSync("python3", ["-B", "-c", PY_COMPILE_HELPER, JSON.stringify(pyTargets)], {
        encoding: "utf8",
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      if (res.status !== 0) {
        try {
          const parsed = JSON.parse(res.stdout || "[]");
          for (const item of parsed) {
            const label = pyDisplayByTmp.get(item.file) || item.file;
            errors.push(`py_compile failed: ${label}\n${item.msg}`);
          }
        } catch {
          errors.push(`py_compile failed: ${(res.stderr || res.stdout || "").trim()}`);
        }
      }
    }
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }

  return {
    errors,
    counts: { js: jsCount, py: pyTargets.length, sh: shCount, json: jsonCount, plist: plistCount },
  };
}

function stripJsCommentsPreservingLines(source) {
  let out = "";
  let i = 0;
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
      } else {
        if (ch === "\n") out += "\n";
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (quote === "`") {
        if (ch === "\n") out += "\n";
      } else {
        out += ch;
      }
      if (ch === "\\" && next !== undefined) {
        if (next === "\r" && source[i + 2] === "\n") {
          if (quote !== "`") out += "\r\n";
          else out += "\n";
          i += 3;
          continue;
        }
        if (quote !== "`") out += next;
        else if (next === "\n") out += "\n";
        i += 2;
        continue;
      }
      if (ch === quote) {
        if (quote === "`") out += "`";
        quote = null;
      } else if (quote !== "`" && ch === "\n") {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function checkRelativeEsmImports(relPaths, { fromIndex = false } = {}) {
  const errors = [];
  const staticImportRe = /(?:^|[;\n])\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm;
  const dynamicImportRe = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  const indexFiles = fromIndex ? new Set(gitZ(["ls-files", "--cached", "-z"])) : null;
  let checked = 0;
  for (const relPath of relPaths) {
    if (isVendor(relPath)) continue;
    const isEsmTarget = relPath.endsWith(".mjs") || (relPath.startsWith("web/") && relPath.endsWith(".js"));
    if (!isEsmTarget) continue;
    let raw;
    if (fromIndex) {
      try {
        raw = execFileSync("git", ["show", `:${relPath}`], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          maxBuffer: 20 * 1024 * 1024,
        });
      } catch {
        continue;
      }
    } else {
      const abs = path.join(REPO_ROOT, relPath);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      raw = fs.readFileSync(abs, "utf8");
    }
    const text = stripJsCommentsPreservingLines(raw);
    const matches = [...text.matchAll(staticImportRe), ...text.matchAll(dynamicImportRe)];
    for (const m of matches) {
      const rawSpec = m[1];
      if (rawSpec.includes("${")) continue;
      const spec = rawSpec.split(/[?#]/, 1)[0];
      checked += 1;
      const absDir = path.dirname(path.join(REPO_ROOT, relPath));
      const base = path.resolve(absDir, spec);
      const relBase = path.relative(REPO_ROOT, base).replace(/\\/g, "/");
      const candidates = [relBase, `${relBase}.mjs`, `${relBase}.js`, `${relBase}/index.mjs`];
      const exists = fromIndex
        ? candidates.some((c) => indexFiles.has(c))
        : candidates.some((c) => fs.existsSync(path.join(REPO_ROOT, c)));
      if (!exists) {
        const line = text.slice(0, m.index).split(/\r?\n/).length;
        errors.push(`Missing relative ESM import: ${relPath}:${line} -> ${rawSpec}`);
      }
    }
  }
  return { errors, checked };
}

function discoverTests(relPaths) {
  const js = relPaths
    .filter((p) => /^(?:tests\/test-.*\.mjs|ios\/tests\/test-.*\.mjs)$/.test(p))
    .sort();
  const py = relPaths
    .filter((p) => /^tests\/test_.*\.py$/.test(p))
    .sort();
  return { js, py };
}

function selectTests(discovered, opts) {
  if (opts.mode === "all") {
    return { js: discovered.js, py: discovered.py };
  }
  if (opts.mode === "filter") {
    const q = opts.filter.toLowerCase();
    return {
      js: discovered.js.filter((p) => p.toLowerCase().includes(q)),
      py: discovered.py.filter((p) => p.toLowerCase().includes(q)),
    };
  }
  if (opts.mode === "quick") {
    const quickSet = new Set(QUICK_JS_TESTS);
    return {
      js: discovered.js.filter((p) => quickSet.has(p)),
      py: discovered.py,
    };
  }
  return { js: [], py: [] };
}

function usesNodeTest(relPath) {
  const content = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  return /from\s+['"]node:test['"]/.test(content);
}

function runSingleTest(relPath, timeoutMs) {
  const start = Date.now();
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", HARNESS_HUB_NO_MDNS: "1", HARNESS_HUB_MDNS: "0" };
  let cmd;
  let args;
  if (relPath.endsWith(".py")) {
    cmd = "python3";
    args = ["-B", relPath];
  } else if (usesNodeTest(relPath)) {
    cmd = process.execPath;
    args = ["--test", relPath];
  } else {
    cmd = process.execPath;
    args = [relPath];
  }
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  const ms = Date.now() - start;
  const timedOut = res.error?.code === "ETIMEDOUT";
  const ok = !timedOut && res.status === 0;
  return { file: relPath, ok, status: res.status, timedOut, ms, stdout: res.stdout || "", stderr: res.stderr || "" };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = opts.mode === "pre-commit" ? listStagedFiles() : listWorkspaceFiles();

  if (opts.list) {
    const discovered = discoverTests(files);
    console.log(`JS tests (${discovered.js.length}):`);
    for (const f of discovered.js) console.log(`  ${f}`);
    console.log(`Python tests (${discovered.py.length}):`);
    for (const f of discovered.py) console.log(`  ${f}`);
    return;
  }

  let failed = false;

  // 1. Secret / forbidden path guard
  const badPaths = checkForbiddenPaths(files);
  const secretHits = opts.mode === "pre-commit" ? scanStagedDiffSecrets(files) : scanWorkingTreeSecrets(files);
  if (badPaths.length > 0 || secretHits.length > 0) {
    failed = true;
    console.error("SECRET/HYGIENE GUARD FAILED:");
    for (const h of badPaths) console.error(`  FORBIDDEN PATH: ${h}`);
    for (const h of secretHits) console.error(`  SECRET PATTERN: ${h}`);
  } else {
    console.log(`✓ Secret & hygiene guard passed (${files.length} ${opts.mode === "pre-commit" ? "staged" : "workspace"} files)`);
  }

  if (opts.mode === "secrets") {
    process.exit(failed ? 1 : 0);
  }

  // 2. Syntax checks
  const syntax = checkSyntaxForPaths(files, { fromIndex: opts.mode === "pre-commit" });
  if (syntax.errors.length > 0) {
    failed = true;
    console.error("SYNTAX CHECK FAILED:");
    for (const err of syntax.errors) console.error(`  ${err}`);
  } else {
    const c = syntax.counts;
    console.log(`✓ Syntax passed (js/mjs=${c.js}, py=${c.py}, sh=${c.sh}, json=${c.json}, plist=${c.plist})`);
  }

  // 3. Relative ESM import resolution check
  const esm = checkRelativeEsmImports(files, { fromIndex: opts.mode === "pre-commit" });
  if (esm.errors.length > 0) {
    failed = true;
    console.error("ESM IMPORT CHECK FAILED:");
    for (const err of esm.errors) console.error(`  ${err}`);
  } else {
    console.log(`✓ Relative ESM import resolution passed (${esm.checked} imports checked)`);
  }

  if (
    opts.mode === "pre-commit" &&
    !failed &&
    files.some((f) => f.startsWith("server/") || f === "tests/test-codex-tool-guardrails.mjs") &&
    fs.existsSync(path.join(REPO_ROOT, "tests/test-codex-tool-guardrails.mjs"))
  ) {
    const guardRes = runSingleTest("tests/test-codex-tool-guardrails.mjs", 20_000);
    if (!guardRes.ok) {
      failed = true;
      console.error("CODEX TOOL ANTI-RECURRENCE GUARDRAIL FAILED:");
      if (guardRes.stdout.trim()) console.error(guardRes.stdout.trim());
      if (guardRes.stderr.trim()) console.error(guardRes.stderr.trim());
    } else {
      console.log(`✓ Codex tool anti-recurrence guardrails passed (${(guardRes.ms / 1000).toFixed(2)}s)`);
    }
  }

  if (opts.mode === "syntax" || opts.mode === "pre-commit") {
    process.exit(failed ? 1 : 0);
  }

  // 4. Test suites
  const discovered = discoverTests(files);
  const selected = selectTests(discovered, opts);
  const queue = [...selected.js, ...selected.py];
  if (queue.length === 0) {
    console.error(`No tests matched mode=${opts.mode}${opts.filter ? ` filter=${opts.filter}` : ""}`);
    process.exit(1);
  }

  console.log(`\nRunning ${queue.length} tests (${selected.js.length} JS, ${selected.py.length} Python) [mode=${opts.mode}]...`);
  const results = [];
  for (const file of queue) {
    const r = runSingleTest(file, opts.timeoutMs);
    results.push(r);
    const label = r.ok ? "✓" : "✗";
    const suffix = r.timedOut ? "TIMEOUT" : `exit=${r.status}`;
    console.log(`${label} ${file} (${(r.ms / 1000).toFixed(2)}s${r.ok ? "" : `, ${suffix}`})`);
    if (!r.ok) {
      const tail = `${r.stderr}\n${r.stdout}`.trim().split(/\r?\n/).slice(-12).join("\n");
      if (tail) console.error(tail.replace(/^/gm, "    "));
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failedTests = results.filter((r) => !r.ok);
  const totalSec = (results.reduce((acc, r) => acc + r.ms, 0) / 1000).toFixed(2);
  console.log(`\nTest summary: ${passed}/${results.length} passed, ${failedTests.length} failed (${totalSec}s)`);
  if (failedTests.length > 0) {
    failed = true;
    console.error("Failed tests:");
    for (const r of failedTests) console.error(`  - ${r.file}`);
  }
  process.exit(failed ? 1 : 0);
}

main();
