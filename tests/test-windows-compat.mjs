#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  execCliFile,
  expandUserPath,
  listRankedLanIpv4Addresses,
  normalizeOllamaBaseUrl,
  normalizePathKey,
  resolveCliLaunch,
  samePath,
  spawnCli,
  splitPathList,
  stripWinVerbatimPrefix,
  unwrapNpmCmdShim,
} from "../server/lib/platform.mjs";
import { isSensitiveFilename, sanitizeChildEnv } from "../server/lib/security.mjs";
import { resolveDefaultUserMemoryDir, resolveSkillRoots } from "../server/memory/config.mjs";
import { resolveVscodeUserPromptsDir } from "../server/memory/native-probes.mjs";
import { inferDomainFromPath } from "../server/memory/reflection.mjs";
import { splitFileList } from "../server/memory/schema.mjs";
import {
  computeSkillMdSha256,
  computeTreeSha256,
  getSkillDetail,
  linkSkill,
  parseSkillFrontmatter,
  scanSkills,
} from "../server/memory/skills.mjs";
import { resolveImageUrl, shortenHomePath } from "../web/rich-render.js";
import { buildDiffAnnotationPrompt } from "../web/diff-drawer.js";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";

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

await test("platform path helpers: stripWinVerbatimPrefix, expandUserPath, normalizePathKey, samePath, splitPathList", () => {
  assert.equal(stripWinVerbatimPrefix("\\\\?\\C:\\work\\repo"), "C:\\work\\repo");
  assert.equal(stripWinVerbatimPrefix("\\\\?\\UNC\\fileserver\\share\\dir"), "\\\\fileserver\\share\\dir");
  assert.equal(stripWinVerbatimPrefix("//?/D:/work/repo"), "D:/work/repo");

  const fakeHome = "C:\\work\\home-alice";
  const fakeEnv = {
    LOCALAPPDATA: "C:\\work\\appdata\\local",
    CUSTOM_ROOT: "D:\\projects",
  };
  assert.equal(expandUserPath("~", { homeDir: fakeHome, env: fakeEnv, platform: "win32" }), fakeHome);
  assert.equal(
    expandUserPath("~\\skills\\demo", { homeDir: fakeHome, env: fakeEnv, platform: "win32" }),
    path.join(fakeHome, "skills", "demo")
  );
  assert.equal(
    expandUserPath("~/skills/demo", { homeDir: fakeHome, env: fakeEnv, platform: "win32" }),
    path.join(fakeHome, "skills", "demo")
  );
  assert.equal(
    expandUserPath("%LOCALAPPDATA%\\harness-hub\\memory", {
      homeDir: fakeHome,
      env: fakeEnv,
      platform: "win32",
    }),
    "C:\\work\\appdata\\local\\harness-hub\\memory"
  );
  assert.equal(
    expandUserPath("%custom_root%\\app", { homeDir: fakeHome, env: fakeEnv, platform: "win32" }),
    "D:\\projects\\app"
  );

  assert.equal(normalizePathKey("\\\\?\\C:\\Work\\Repo\\", "win32"), "c:/work/repo");
  assert.equal(samePath("C:\\Work\\Repo\\", "c:/work/repo", "win32"), true);
  assert.equal(samePath("/work/Repo", "/work/repo", "linux"), false);

  assert.deepEqual(splitPathList("C:\\work\\a; D:\\work\\b, E:\\work\\c", "win32"), [
    "C:\\work\\a",
    "D:\\work\\b",
    "E:\\work\\c",
  ]);
  assert.deepEqual(splitPathList("/work/a,/work/b", "linux"), ["/work/a", "/work/b"]);
});

await test("normalizeOllamaBaseUrl handles wildcard and port-only OLLAMA_HOST formats", () => {
  assert.equal(normalizeOllamaBaseUrl("0.0.0.0"), "http://127.0.0.1:11434");
  assert.equal(normalizeOllamaBaseUrl("0.0.0.0:11434"), "http://127.0.0.1:11434");
  assert.equal(normalizeOllamaBaseUrl(":11434"), "http://127.0.0.1:11434");
  assert.equal(normalizeOllamaBaseUrl("[::]:11434"), "http://127.0.0.1:11434");
  assert.equal(normalizeOllamaBaseUrl("198.51.100.10:11434"), "http://198.51.100.10:11434");
});

await test("listRankedLanIpv4Addresses ranks physical Ethernet ahead of Hyper-V and VirtualBox adapters", () => {
  const mockIfaces = {
    "vEthernet (Default Switch)": [
      { family: "IPv4", internal: false, address: "203.0.113.1" },
    ],
    "VirtualBox Host-Only Network": [
      { family: "IPv4", internal: false, address: "198.51.100.99" },
    ],
    Ethernet: [
      { family: "IPv4", internal: false, address: "198.51.100.10" },
    ],
  };
  const ranked = listRankedLanIpv4Addresses(mockIfaces);
  assert.equal(ranked[0], "198.51.100.10", `Expected physical Ethernet first, got ${JSON.stringify(ranked)}`);
  assert.deepEqual(ranked, ["198.51.100.10", "203.0.113.1", "198.51.100.99"]);
});

await test("unwrapNpmCmdShim parses npm-generated .cmd shims into direct node execution", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-win-shim-"));
  try {
    const cliJs = path.join(tmpDir, "node_modules", "pkg", "cli.js");
    fs.mkdirSync(path.dirname(cliJs), { recursive: true });
    fs.writeFileSync(cliJs, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");

    const cmdPath = path.join(tmpDir, "demo-cli.cmd");
    const cmdContent = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*',
    ].join("\r\n");
    fs.writeFileSync(cmdPath, cmdContent, "utf8");

    const unwrapped = unwrapNpmCmdShim(cmdPath);
    assert.ok(unwrapped, "Expected unwrapNpmCmdShim to recognize npm .cmd shim");
    assert.equal(unwrapped.command, process.execPath);
    assert.deepEqual(unwrapped.prefixArgs, [path.resolve(cliJs)]);

    const launch = resolveCliLaunch(cmdPath, ["--version"], { platform: "win32" });
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [path.resolve(cliJs), "--version"]);
    assert.equal(launch.windowsVerbatimArguments, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("live Windows .cmd execution preserves metacharacters without command injection", async () => {
  if (process.platform !== "win32") {
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-win-live-cmd-"));
  try {
    const echoScript = path.join(tmpDir, "node_modules", "pkg", "echo-argv.js");
    fs.mkdirSync(path.dirname(echoScript), { recursive: true });
    fs.writeFileSync(
      echoScript,
      "process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\n');\n",
      "utf8"
    );

    const npmShimCmd = path.join(tmpDir, "npm-shim.cmd");
    fs.writeFileSync(
      npmShimCmd,
      [
        "@ECHO off",
        "SET dp0=%~dp0",
        'SET "_prog=' + process.execPath + '"',
        '"%_prog%"  "%dp0%\\node_modules\\pkg\\echo-argv.js" %*',
      ].join("\r\n"),
      "utf8"
    );

    const customBatchCmd = path.join(tmpDir, "custom-wrapper.cmd");
    fs.writeFileSync(
      customBatchCmd,
      [
        "@echo off",
        `"${process.execPath}" "${echoScript}" %*`,
      ].join("\r\n"),
      "utf8"
    );

    const trickyPrompt = 'Hello "world" & echo NO | %TEMP% <x> ^y !z 中文 100%';
    const expectedArgs = ["--prompt", trickyPrompt, "--flag=value"];

    const shimExec = await execCliFile(npmShimCmd, expectedArgs);
    assert.deepEqual(JSON.parse(shimExec.stdout.trim()), expectedArgs);

    const batchExec = await execCliFile(customBatchCmd, expectedArgs);
    const batchLines = batchExec.stdout.trim().split(/\r?\n/);
    assert.equal(batchLines.length, 1, `Expected single JSON line without injected commands, got: ${batchExec.stdout}`);
    assert.deepEqual(JSON.parse(batchLines[0]), expectedArgs);

    const spawnedStdout = await new Promise((resolve, reject) => {
      const child = spawnCli(customBatchCmd, expectedArgs, { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let errOut = "";
      child.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        errOut += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`spawnCli exited ${code}: ${errOut}`));
        else resolve(out);
      });
    });
    assert.deepEqual(JSON.parse(spawnedStdout.trim()), expectedArgs);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("security hardening: NTFS ADS, trailing dots/spaces, and case-insensitive sanitizeChildEnv", () => {
  for (const blocked of [
    "auth.json::$DATA",
    ".env:stream",
    "README.md:Zone.Identifier",
    "auth.json.",
    "auth.json   ",
    ".ssh./id_rsa",
    ".env. ",
  ]) {
    assert.equal(isSensitiveFilename(blocked), true, `Expected ${JSON.stringify(blocked)} to be blocked`);
  }
  for (const allowed of [".env.example", "C:/work/project/src/index.mjs", "docs/README.md"]) {
    assert.equal(isSensitiveFilename(allowed), false, `Expected ${JSON.stringify(allowed)} to be allowed`);
  }

  const savedLowerOpenAi = process.env.openai_api_key;
  const savedMixedGh = process.env.Github_Token;
  process.env.openai_api_key = "sk-testCaseInsensitiveStrip1234567890";
  process.env.Github_Token = "ghp_testCaseInsensitiveStrip1234567890";
  try {
    const clean = sanitizeChildEnv({ CUSTOM_SAFE_VAR: "ok" });
    assert.equal(clean.CUSTOM_SAFE_VAR, "ok");
    assert.equal(clean.openai_api_key, undefined);
    assert.equal(clean.OPENAI_API_KEY, undefined);
    assert.equal(clean.Github_Token, undefined);
    assert.equal(clean.GITHUB_TOKEN, undefined);
    const pathVal = clean.PATH || clean.Path || "";
    assert.ok(pathVal.length > 0, "Expected PATH to be preserved in sanitized child env");
  } finally {
    if (savedLowerOpenAi === undefined) delete process.env.openai_api_key;
    else process.env.openai_api_key = savedLowerOpenAi;
    if (savedMixedGh === undefined) delete process.env.Github_Token;
    else process.env.Github_Token = savedMixedGh;
  }
});

await test("memory config, probes, and schema handle Windows paths and isolated homeDir", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-win-memcfg-"));
  try {
    const homeDir = path.join(tmpDir, "home");
    const localAppData = path.join(tmpDir, "localappdata");
    fs.mkdirSync(homeDir, { recursive: true });

    // Default when neither exists -> <homeDir>/.harness-hub/memory
    assert.equal(
      resolveDefaultUserMemoryDir({ homeDir, env: { LOCALAPPDATA: localAppData }, platform: "win32" }),
      path.join(homeDir, ".harness-hub", "memory")
    );

    // Pre-existing %LOCALAPPDATA%\harness-hub\memory is discovered when ~/.harness-hub/memory doesn't exist
    const legacyWinMem = path.join(localAppData, "harness-hub", "memory");
    fs.mkdirSync(legacyWinMem, { recursive: true });
    assert.equal(
      resolveDefaultUserMemoryDir({ homeDir, env: { LOCALAPPDATA: localAppData }, platform: "win32" }),
      legacyWinMem
    );

    // Existing ~/.harness-hub/memory takes precedence
    const dotHomeMem = path.join(homeDir, ".harness-hub", "memory");
    fs.mkdirSync(dotHomeMem, { recursive: true });
    assert.equal(
      resolveDefaultUserMemoryDir({ homeDir, env: { LOCALAPPDATA: localAppData }, platform: "win32" }),
      dotHomeMem
    );

    // Skill roots expand ~\ and %VAR% and deduplicate case/slash variants on win32
    const roots = resolveSkillRoots({
      homeDir,
      env: { SKILL_BASE: path.join(tmpDir, "shared") },
      platform: "win32",
      overrideRoots: [
        { id: "r1", path: "~\\.claude\\skills" },
        { id: "r2", path: "~/".concat(".CLAUDE/skills/") },
        { id: "r3", path: "%SKILL_BASE%\\skills" },
      ],
    });
    assert.equal(roots.length, 2, "Duplicate Windows skill root paths must be deduplicated");
    assert.equal(roots[1].path, path.resolve(path.join(tmpDir, "shared", "skills")));

    // Isolated homeDir never leaks host APPDATA in resolveVscodeUserPromptsDir
    const promptsDir = resolveVscodeUserPromptsDir(homeDir, "win32", {
      APPDATA: "C:\\work\\host-appdata-should-not-leak",
    });
    assert.equal(promptsDir, path.join(homeDir, "AppData", "Roaming", "Code", "User", "prompts"));

    // splitFileList supports backslash paths
    assert.deepEqual(splitFileList("server\\a.mjs,server\\b.mjs"), [
      "server\\a.mjs",
      "server\\b.mjs",
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("skills.mjs normalizes CRLF + UTF-8 BOM hashes and supports linkSkill copy fallback", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-win-skills-"));
  try {
    const rootLf = path.join(tmpDir, "root-lf");
    const rootCrlf = path.join(tmpDir, "root-crlf");
    const rootDest = path.join(tmpDir, "root-dest");
    fs.mkdirSync(path.join(rootLf, "portable-skill", "scripts"), { recursive: true });
    fs.mkdirSync(path.join(rootCrlf, "portable-skill", "scripts"), { recursive: true });
    fs.mkdirSync(rootDest, { recursive: true });

    const lfMd = "---\nname: portable-skill\ndescription: Cross-platform skill\n---\n# Portable Skill\nLine two\n";
    const crlfBomMd = "\uFEFF" + lfMd.replace(/\n/g, "\r\n");
    fs.writeFileSync(path.join(rootLf, "portable-skill", "SKILL.md"), lfMd, "utf8");
    fs.writeFileSync(path.join(rootCrlf, "portable-skill", "SKILL.md"), crlfBomMd, "utf8");
    fs.writeFileSync(path.join(rootLf, "portable-skill", "scripts", "helper.py"), "print('hi')\n", "utf8");
    fs.writeFileSync(path.join(rootCrlf, "portable-skill", "scripts", "helper.py"), "print('hi')\r\n", "utf8");

    const fm = parseSkillFrontmatter(path.join(rootCrlf, "portable-skill", "SKILL.md"));
    assert.equal(fm.declaredName, "portable-skill");
    assert.equal(fm.description, "Cross-platform skill");

    assert.equal(
      computeSkillMdSha256(path.join(rootLf, "portable-skill", "SKILL.md")),
      computeSkillMdSha256(path.join(rootCrlf, "portable-skill", "SKILL.md"))
    );
    assert.equal(
      computeTreeSha256(path.join(rootLf, "portable-skill")).treeSha256_12,
      computeTreeSha256(path.join(rootCrlf, "portable-skill")).treeSha256_12
    );

    const skillRoots = [
      { id: "codex", label: "Codex", path: rootLf, linkable: true },
      { id: "claude", label: "Claude", path: rootCrlf, linkable: true },
      { id: "copilot", label: "Copilot", path: rootDest, linkable: true },
    ];
    const scanned = scanSkills(skillRoots);
    const item = scanned.skills.find((s) => s.folder === "portable-skill");
    assert.ok(item);
    assert.equal(item.status, "same", "CRLF + BOM vs LF skill copies must hash as same, not diverged");

    const detail = getSkillDetail("portable-skill", skillRoots);
    assert.equal(detail.diff, "", "CRLF vs LF skill copies must have an empty diff");

    const copiedRes = linkSkill({
      folder: "portable-skill",
      targetRoot: "copilot",
      confirm: true,
      skillRoots,
      platform: "win32",
      symlinkImpl() {
        const err = new Error("Operation not permitted");
        err.code = "EPERM";
        throw err;
      },
    });
    assert.equal(copiedRes.ok, true);
    assert.equal(copiedRes.fallback, "copied");
    assert.equal(fs.existsSync(path.join(rootDest, "portable-skill", "SKILL.md")), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test("frontend path helpers: shortenHomePath, resolveImageUrl, and buildDiffAnnotationPrompt", () => {
  const uSeg = "U" + "sers";
  const uSegLow = "u" + "sers";
  const mixedWinPath = "C:\\" + uSeg + "\\alice/project/demo";
  const lowerSlashPath = "c:/" + uSegLow + "/alice/project/demo";
  const lowerBackslashPath = "c:\\" + uSegLow + "\\alice\\project\\demo";
  const bareHomeWin = "C:\\" + uSeg + "\\alice";

  assert.equal(shortenHomePath(mixedWinPath), "~/project/demo");
  assert.equal(shortenHomePath(lowerSlashPath), "~/project/demo");
  assert.equal(shortenHomePath(lowerBackslashPath), "~\\project\\demo");
  assert.equal(shortenHomePath(bareHomeWin), "~");

  const relBackslash = resolveImageUrl(".\\assets\\diagram.png", { cwd: "C:\\work\\demo" });
  assert.ok(relBackslash && relBackslash.isLocal);
  assert.ok(relBackslash.src.includes("cwd=" + encodeURIComponent("C:\\work\\demo")));

  const parentBackslash = resolveImageUrl("..\\shared\\chart.png", { cwd: "C:\\work\\demo\\sub" });
  assert.ok(parentBackslash && parentBackslash.isLocal);
  assert.ok(parentBackslash.src.includes("cwd=" + encodeURIComponent("C:\\work\\demo\\sub")));

  const absWinImg = resolveImageUrl("C:\\work\\demo\\plot.png", { cwd: "C:\\work\\demo" });
  assert.ok(absWinImg && absWinImg.isLocal);
  assert.ok(absWinImg.src.includes("cwd=" + encodeURIComponent("C:\\work\\demo")));

  const diffPrompt = buildDiffAnnotationPrompt(
    {
      cwd: mixedWinPath,
      branch: "main",
      annotations: [{ file: "src/app.js", line: 10, side: "add", text: "Check null case" }],
    },
    "en"
  );
  assert.ok(diffPrompt.includes("`~/project/demo`"), `Expected shortened workspace in diff prompt, got: ${diffPrompt}`);
  assert.ok(!diffPrompt.includes("alice"), "Diff prompt must not expose raw home username");
});

await test("reflection inferDomainFromPath never leaks OS usernames and preserves dotted directories", () => {
  const uSeg = "U" + "sers";
  const winSlugTranscript = [
    "C:",
    uSeg,
    "alice",
    ".claude",
    "projects",
    `C--${uSeg}-alice-my-widget`,
    "session-01.jsonl",
  ].join("\\");
  assert.equal(inferDomainFromPath(winSlugTranscript), "my-widget");

  const posixSlugTranscript = [
    "",
    uSeg,
    "alice",
    ".claude",
    "projects",
    `-${uSeg}-alice-my-widget`,
    "session-02.jsonl",
  ].join("/");
  assert.equal(inferDomainFromPath(posixSlugTranscript), "my-widget");

  const bareWinHome = ["C:", uSeg, "alice"].join("\\");
  assert.equal(inferDomainFromPath(bareWinHome), "general");

  const winTempTranscript = ["C:", uSeg, "alice", "AppData", "Local", "Temp", "trace.jsonl"].join("\\");
  assert.equal(inferDomainFromPath(winTempTranscript), "general");

  assert.equal(inferDomainFromPath("C:\\work\\next.js"), "next.js");
  assert.equal(inferDomainFromPath("/opt/repos/vue.js/NOTES.md"), "vue.js");
});

await test("copilot adapter falls back cleanly when CLI 0.0.x rejects --output-format", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-copilot-legacy-"));
  try {
    const logFile = path.join(tmpDir, "invocations.jsonl");
    const mockCli = path.join(tmpDir, "legacy-copilot.mjs");
    fs.writeFileSync(
      mockCli,
      [
        "import fs from 'node:fs';",
        `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
        "if (process.argv.includes('--output-format')) {",
        "  process.stderr.write(\"error: unknown option '--output-format'\\n\");",
        "  process.exit(1);",
        "}",
        "const pIdx = process.argv.indexOf('-p');",
        "process.stdout.write('Legacy Copilot reply: ' + (process.argv[pIdx + 1] || '') + '\\n');",
      ].join("\n") + "\n",
      "utf8"
    );
    const adapter = createCopilotAdapter({
      config: {
        copilotBin: mockCli,
        stateDir: path.join(tmpDir, "state"),
        workspaces: [tmpDir],
        allowedRoots: [tmpDir],
      },
    });
    const out = await adapter.startTurn({ prompt: "Check fallback", cwd: tmpDir });
    assert.ok(out.reply.includes("Legacy Copilot reply: Check fallback"));
    const calls = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, 2, "Should retry once without --output-format");
    assert.ok(calls[0].includes("--output-format"));
    assert.ok(calls[1].includes("-s") && !calls[1].includes("--output-format"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Windows Compatibility suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
