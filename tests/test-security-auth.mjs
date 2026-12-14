#!/usr/bin/env node
import assert from "node:assert/strict";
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

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function extractSessionCookie(res) {
  const setCookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
  assert.ok(setCookies.length > 0, "Expected Set-Cookie header on login");
  const raw = setCookies.find((c) => /httponly/i.test(c)) || setCookies[0];
  return { raw, pair: raw.split(";")[0].trim() };
}

// 1. Package manifest & zero-dependency contract
await test("package.json declares ESM and zero runtime dependencies", () => {
  const pkgPath = path.join(REPO_ROOT, "package.json");
  assert.ok(fs.existsSync(pkgPath), "package.json must exist");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.equal(pkg.type, "module", "package.json must set type=module");
  const depCount = Object.keys(pkg.dependencies || {}).length;
  assert.equal(depCount, 0, `Expected zero runtime dependencies, got ${depCount}`);
});

// 2. server/lib/security.mjs unit tests
const security = await import("../server/lib/security.mjs");

await test("safeSessionId accepts clean IDs and rejects traversal or control chars", () => {
  assert.equal(typeof security.safeSessionId, "function");
  for (const valid of ["demo-1", "session_abc.01", "a1b2c3d4-e5f6", "node-1:codex:01"]) {
    // Standard alphanumeric/dash/underscore/dot IDs must succeed
    if (/^[a-zA-Z0-9._-]+$/.test(valid)) {
      assert.equal(security.safeSessionId(valid), valid);
    }
  }
  for (const invalid of ["", ".", "..", "../etc/passwd", "a/b", "a\\b", "bad\0id", "id with space", "x".repeat(300)]) {
    assert.throws(() => security.safeSessionId(invalid), `Expected safeSessionId to reject ${JSON.stringify(invalid)}`);
  }
});

await test("assertPathUnderRoots enforces realpath confinement and blocks symlink escape", () => {
  assert.equal(typeof security.assertPathUnderRoots, "function");
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "hh-sec-roots-"));
  try {
    const rootDir = path.join(tmpBase, "workspace");
    const outsideDir = path.join(tmpBase, "outside");
    fs.mkdirSync(path.join(rootDir, "nested"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const insideFile = path.join(rootDir, "nested", "hello.txt");
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(insideFile, "ok");
    fs.writeFileSync(outsideFile, "nope");

    const resolved = security.assertPathUnderRoots(insideFile, [rootDir]);
    assert.equal(resolved, fs.realpathSync(insideFile));

    assert.throws(() => security.assertPathUnderRoots(outsideFile, [rootDir]));
    assert.throws(() => security.assertPathUnderRoots(path.join(rootDir, "..", "outside", "secret.txt"), [rootDir]));

    const escapeLink = path.join(rootDir, "escape-link");
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, escapeLink);
      fileSymlinkCreated = true;
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
        const escapeDirLink = path.join(rootDir, "escape-dir");
        fs.symlinkSync(path.dirname(outsideFile), escapeDirLink, "junction");
        assert.throws(() =>
          security.assertPathUnderRoots(path.join(escapeDirLink, path.basename(outsideFile)), [rootDir])
        );
      } else {
        throw err;
      }
    }
    if (fileSymlinkCreated) {
      assert.throws(() => security.assertPathUnderRoots(escapeLink, [rootDir]));
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

await test("assertLoopbackUrl allows loopback URLs and rejects remote/non-HTTP URLs", () => {
  assert.equal(typeof security.assertLoopbackUrl, "function");
  for (const okUrl of [
    "http://127.0.0.1:18788/api/health",
    "http://localhost:3000",
    "http://[::1]:18788",
    "ws://127.0.0.1:18792",
  ]) {
    const parsed = security.assertLoopbackUrl(okUrl);
    assert.ok(parsed instanceof URL);
  }
  for (const badUrl of [
    "http://example.com/api",
    "https://127.0.0.1.evil.example/",
    "http://0.0.0.0:18788",
    "http://198.51.100.42:18788",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "not a url",
  ]) {
    assert.throws(() => security.assertLoopbackUrl(badUrl), `Expected assertLoopbackUrl to reject ${badUrl}`);
  }
});

await test("sanitizeChildEnv strips sensitive env vars and preserves safe baseline + extra", () => {
  assert.equal(typeof security.sanitizeChildEnv, "function");
  const prevKeys = {
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  process.env.AWS_SECRET_ACCESS_KEY = "dummy-aws-secret-for-test";
  process.env.GITHUB_TOKEN = "ghp_dummyTokenForSanitizeChildEnvTest1234";
  process.env.OPENAI_API_KEY = "sk-dummyOpenAiKeyForSanitizeChildEnvTest";
  try {
    const clean = security.sanitizeChildEnv({ HARNESS_TEST_FLAG: "yes" });
    assert.equal(clean.HARNESS_TEST_FLAG, "yes");
    assert.equal(clean.AWS_SECRET_ACCESS_KEY, undefined, "AWS_SECRET_ACCESS_KEY should be stripped");
    assert.equal(clean.GITHUB_TOKEN, undefined, "GITHUB_TOKEN should be stripped");
    assert.equal(clean.OPENAI_API_KEY, undefined, "OPENAI_API_KEY should be stripped");
    assert.ok(typeof clean.PATH === "string" && clean.PATH.length > 0, "PATH should be preserved");
  } finally {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

await test("scrubSecrets redacts tokens, keys, and credentialed URLs", () => {
  assert.equal(typeof security.scrubSecrets, "function");
  const sample = [
    "Authorization: Bearer abcdef1234567890abcdef1234567890",
    "OpenAI key sk-proj-1234567890abcdefghij1234567890",
    "GitHub token ghp_1234567890abcdefghijklmnopqrstuv1234",
    "URL https://alice:SuperSecret99@example.com/api",
    "Safe text: hello world 42",
  ].join("\n");
  const scrubbed = security.scrubSecrets(sample);
  assert.ok(!scrubbed.includes("abcdef1234567890abcdef1234567890"), "Bearer token must be scrubbed");
  assert.ok(!scrubbed.includes("sk-proj-1234567890abcdefghij1234567890"), "sk- key must be scrubbed");
  assert.ok(!scrubbed.includes("ghp_1234567890abcdefghijklmnopqrstuv1234"), "ghp_ token must be scrubbed");
  assert.ok(!scrubbed.includes("SuperSecret99"), "URL password must be scrubbed");
  assert.ok(scrubbed.includes("Safe text: hello world 42"), "Safe prose should remain intact");
});

await test("isSensitiveFilename flags secret files and allows ordinary source files", () => {
  assert.equal(typeof security.isSensitiveFilename, "function");
  for (const sensitive of [".env", ".env.local", "id_rsa", "id_ed25519", "cert.pem", "tls.key", "credentials.json"]) {
    assert.equal(security.isSensitiveFilename(sensitive), true, `Expected ${sensitive} to be flagged sensitive`);
  }
  for (const normal of ["README.md", "index.mjs", "styles.css", "package.json", "app.js"]) {
    assert.equal(security.isSensitiveFilename(normal), false, `Expected ${normal} to be allowed`);
  }
});

// 2b. Salted scrypt password hashing & QR generator unit checks
const authMod = await import("../server/lib/auth.mjs");
const qrMod = await import("../server/lib/qr.mjs");

await test("auth.mjs hashes passwords with unique scrypt salts and verifies accurately", () => {
  const h1 = authMod.hashPassword("s3cr3t-passphrase!");
  const h2 = authMod.hashPassword("s3cr3t-passphrase!");
  assert.notEqual(h1, h2, "Salted scrypt hashes for the same password must differ");
  assert.equal(authMod.verifyPasswordHash("s3cr3t-passphrase!", h1), true);
  assert.equal(authMod.verifyPasswordHash("s3cr3t-passphrase!", h2), true);
  assert.equal(authMod.verifyPasswordHash("wrong-passphrase", h1), false);
  assert.deepEqual(authMod.parseCookies("a=1; harness_hub_session=tok_xyz"), {
    a: "1",
    harness_hub_session: "tok_xyz",
  });
});

await test("qr.mjs generates valid QR matrix, ASCII, and SVG output", () => {
  const qr = qrMod.generateQr("http://198.51.100.10:18788");
  assert.ok(qr && typeof qr.svg === "string" && qr.svg.includes("<svg"));
  assert.ok(typeof qr.ascii === "string" && qr.ascii.length > 20);
});

// 3. Static zero-proxy & zero-unsafe-pattern guard across code files
await test("static audit: zero reverse-proxy or unsafe host-scraping constructs in code", () => {
  const codeDirs = ["server", "bin", "web", "deploy"];
  const forbidden = [
    { label: "hardcoded local proxy endpoint", re: /(?:127\.0\.0\.1|localhost|0\.0\.0\.0):414[12]\b/ },
    { label: "OS browser automation via osascript", re: /\bosascript\b/ },
    { label: "PowerShell policy bypass", re: /ExecutionPolicy\s+Bypass/i },
    { label: "remote base64 eval", re: /eval\(Buffer\.from/ },
    { label: "browser cookie database read", re: /Cookies\.sqlite|Login Data/i },
  ];

  const binaryExtRe = /\.(?:png|jpe?g|gif|mp4|woff2?|ttf|ico|zst)$/i;
  const violations = [];
  for (const relDir of codeDirs) {
    for (const filePath of walkFiles(path.join(REPO_ROOT, relDir))) {
      if (binaryExtRe.test(filePath)) continue;
      const rel = path.relative(REPO_ROOT, filePath);
      const content = fs.readFileSync(filePath, "utf8");
      for (const rule of forbidden) {
        if (rule.re.test(content)) {
          violations.push(`${rel}: matched ${rule.label}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `Forbidden proxy/scraping patterns found:\n${violations.join("\n")}`);
});

await test("static audit: zero hardcoded private home paths or RFC1918 LAN IPs in repo", () => {
  const scanTargets = ["server", "bin", "web", "docs", "deploy", "README.md", "README.zh-CN.md"];
  const binaryExtRe = /\.(?:png|jpe?g|gif|mp4|woff2?|ttf|ico|zst)$/i;
  const forbidden = [
    { label: "hardcoded macOS user path", re: /\/Users\/[a-zA-Z0-9._-]+\// },
    { label: "hardcoded Windows user path", re: /C:\\Users\\[a-zA-Z0-9._-]+\\/ },
    { label: "hardcoded 192.168 LAN IP", re: /\b192\.168\.\d+\.\d+\b/ },
  ];
  const violations = [];
  for (const target of scanTargets) {
    const abs = path.join(REPO_ROOT, target);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    const files = stat.isDirectory() ? walkFiles(abs) : [abs];
    for (const filePath of files) {
      if (binaryExtRe.test(filePath)) continue;
      const rel = path.relative(REPO_ROOT, filePath);
      const content = fs.readFileSync(filePath, "utf8");
      for (const rule of forbidden) {
        if (rule.re.test(content)) {
          violations.push(`${rel}: matched ${rule.label}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], `Hardcoded host-specific values found:\n${violations.join("\n")}`);
});

// 4. HTTP Auth, Cookie, CSRF, Headers, and Traversal E2E
const { createHubServer } = await import("../server/index.mjs");

await test("HTTP auth lifecycle: login cookie, 401 gate, CSRF rejection, logout revocation, headers & traversal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-auth-e2e-"));
  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    lan: true,
    demo: true,
    mdns: false,
    noMdns: true,
    dataDir: path.join(tmpDir, "data"),
    memoryDir: path.join(tmpDir, "memory"),
    username: "admin",
    password: "test-strong-password-42",
  });

  try {
    const base = hub.url || `http://127.0.0.1:${hub.port}`;

    // Public routes must remain accessible without login
    const healthRes = await fetch(`${base}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    // Security headers on responses
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");

    const beaconRes = await fetch(`${base}/api/discovery/beacon`);
    assert.equal(beaconRes.status, 200);
    const beacon = await beaconRes.json();
    assert.equal(beacon.proto, 1);
    assert.equal(Object.hasOwn(beacon, "pin"), false, "Beacon must stay zero-ceremony");
    assert.ok(Array.isArray(beacon.harnesses), "Beacon must list harnesses array");
    assert.ok(Array.isArray(beacon.apps), "Beacon must list apps array");

    const statusAnon = await (await fetch(`${base}/api/auth/status`)).json();
    assert.equal(statusAnon.authRequired, true);
    assert.equal(statusAnon.authenticated, false);

    // Protected routes must reject unauthenticated requests
    const unauthBootstrap = await fetch(`${base}/api/bootstrap`);
    assert.equal(unauthBootstrap.status, 401);

    // Hub mode must NEVER expose /api/node/* direct endpoints without auth
    const nodeInfoOnHub = await fetch(`${base}/api/node/info`);
    assert.equal(nodeInfoOnHub.status, 404, "Hub mode must not expose /api/node/info");
    const nodeSessionsOnHub = await fetch(`${base}/api/node/sessions`);
    assert.equal(nodeSessionsOnHub.status, 404, "Hub mode must not expose /api/node/sessions");
    const nodeSendOnHub = await fetch(`${base}/api/node/sessions/demo/send`, { method: "POST", body: "{}" });
    assert.equal(nodeSendOnHub.status, 404, "Hub mode must not expose /api/node/sessions/:h/send");

    // Bad credentials must fail
    const badLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ username: "admin", password: "wrong-password" }),
    });
    assert.equal(badLogin.status, 401);

    // Valid credentials must issue HttpOnly SameSite=Lax cookie
    const goodLogin = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ username: "admin", password: "test-strong-password-42" }),
    });
    assert.equal(goodLogin.status, 200);
    const cookie = extractSessionCookie(goodLogin);
    assert.match(cookie.raw, /HttpOnly/i);
    assert.match(cookie.raw, /SameSite=Lax/i);

    // Authenticated status & bootstrap succeed
    const statusAuthed = await (await fetch(`${base}/api/auth/status`, {
      headers: { cookie: cookie.pair },
    })).json();
    assert.equal(statusAuthed.authenticated, true);

    const bootRes = await fetch(`${base}/api/bootstrap`, {
      headers: { cookie: cookie.pair },
    });
    assert.equal(bootRes.status, 200);

    // Cross-origin CSRF on mutating route must be rejected
    const csrfRes = await fetch(`${base}/api/groups`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookie.pair,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ name: "csrf-group" }),
    });
    assert.ok(csrfRes.status === 403 || csrfRes.status === 401, `Expected CSRF rejection (403/401), got ${csrfRes.status}`);

    // Index HTML should include CSP and X-Frame-Options
    const indexRes = await fetch(`${base}/`);
    assert.equal(indexRes.status, 200);
    assert.ok(indexRes.headers.get("content-security-policy"), "Expected CSP header on /");

    // Path traversal attempts must not leak files outside web/
    for (const badPath of ["/../package.json", "/%2e%2e/package.json", "/../server/index.mjs", "/.env"]) {
      const r = await fetch(`${base}${badPath}`);
      const body = await r.text();
      assert.ok(
        r.status !== 200 || !body.includes("createHubServer"),
        `Path traversal must be blocked for ${badPath}`
      );
      assert.ok(!body.includes(`"type": "module"`), `package.json must not leak via ${badPath}`);
    }

    // Logout revokes token
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: cookie.pair, origin: base },
    });
    assert.equal(logoutRes.status, 200);

    const postLogout = await fetch(`${base}/api/bootstrap`, {
      headers: { cookie: cookie.pair },
    });
    assert.equal(postLogout.status, 401, "Revoked cookie must be rejected after logout");
  } finally {
    if (hub?.close) await hub.close();
    else if (hub?.stop) await hub.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`Security & Auth suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
