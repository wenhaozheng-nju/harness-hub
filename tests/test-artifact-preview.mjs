import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as hubServer from "../server/index.mjs";
import { renderMarkdown } from "../web/rich-render.js";

const endpoint = "/api/media/artifact";
const password = "fixture";
const fixtureVideo = new URL("./fixtures/artifact-preview.webm", import.meta.url);

function makePdf() {
  const page = "BT /F1 20 Tf 40 100 Td (Harness Hub preview fixture) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + page.length + " >>\nstream\n" + page + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const start = pdf.length;
  return pdf + "xref\n0 6\n0000000000 65535 f \n" + offsets.join("") +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + start + "\n%%EOF\n";
}

async function startFixture(t, sessionFixture) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-artifact-preview-"));
  const files = path.join(dir, "files");
  const stateDir = path.join(dir, "state");
  const privateHub = Boolean(hubServer.createHarnessHubServer);
  const uploads = privateHub ? path.join(files, "uploads") : path.join(stateDir, "user-images");
  await fs.mkdir(files);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let hub;
  if (privateHub) {
    hub = hubServer.createHarnessHubServer({
      host: "127.0.0.1", port: 0, stateDir, authPassword: password, enableBackgroundTimers: false,
      artifactRoots: [files], inputImageRoot: uploads,
      ...(sessionFixture ? { adapters: { codex: sessionFixture } } : {}),
    });
    const { port } = await hub.start();
    t.after(() => hub.close());
    return { dir, files, uploads, base: "http://127.0.0.1:" + port, privateHub };
  }
  hub = await hubServer.createHubServer({
    host: "127.0.0.1", port: 0, dataDir: stateDir,
    workspaces: [files], authRequired: true, password, demo: true, mdns: false,
  });
  t.after(() => hub.close());
  return { dir, files, uploads, base: "http://127.0.0.1:" + hub.port, privateHub };
}

function fileUrl(base, file, extra = {}) {
  return base + endpoint + "?" + new URLSearchParams({ path: file, ...extra });
}

test("artifact links recognize local references without rewriting websites or line links", () => {
  const output = renderMarkdown([
    "[PDF](<file:///tmp/%E6%B5%8B%E8%AF%95%20report.pdf>)",
    "[video](video.webm)",
    "[sandbox](sandbox:/mnt/data/check.pdf)",
    "[outside](https://example.test/guide.pdf)",
    "[source](/tmp/project.js#L5)",
    "<~/Downloads/summary.txt>",
  ].join("\n\n"), { cwd: "/tmp/example" });
  assert.match(output, /data-artifact-ref="file:\/\/\/tmp\/%E6%B5%8B%E8%AF%95%20report.pdf"/);
  assert.match(output, /data-artifact-ref="video.webm" data-artifact-cwd="\/tmp\/example"/);
  assert.match(output, /data-artifact-ref="sandbox:\/mnt\/data\/check.pdf"/);
  assert.match(output, /data-artifact-ref="~\/Downloads\/summary.txt"/);
  assert.match(output, /href="https:\/\/example.test\/guide.pdf"/);
  assert.match(output, /data-copy-path="\/tmp\/project.js"/);
  assert.doesNotMatch(renderMarkdown("[old](/tmp/old.pdf)", { cachePreview: true }), /data-artifact-ref/);
});

test("authenticated artifact HTTP delivery streams ranges and confines real files", async (t) => {
  const { dir, files, uploads, base } = await startFixture(t);
  const pdfPath = path.join(files, "报告 1.pdf");
  const pdf = makePdf();
  await fs.writeFile(pdfPath, pdf);
  const size = 32 * 1024 * 1024 + 8;
  const videoPath = path.join(files, "large.webm");
  const data = await fs.open(videoPath, "w");
  try {
    await data.write("START", 0);
    await data.write("THE END!", size - 8);
  } finally {
    await data.close();
  }
  const outside = path.join(dir, "outside.pdf");
  await fs.writeFile(outside, pdf);
  await fs.symlink(outside, path.join(files, "escape.pdf"), "file");
  await fs.symlink(pdfPath, path.join(files, "alias.pdf"), "file");
  await fs.writeFile(path.join(files, "credentials.json"), "{}");
  await fs.writeFile(path.join(files, ".hidden.txt"), "hidden");
  await fs.writeFile(path.join(files, "unsupported.exe"), "binary");
  await fs.mkdir(path.join(files, "directory.pdf"));
  await fs.writeFile(path.join(files, "empty.txt"), "");
  await fs.mkdir(uploads, { recursive: true });
  const uploaded = path.join(uploads, "user-file.pdf");
  await fs.writeFile(uploaded, pdf);

  assert.equal((await fetch(fileUrl(base, pdfPath))).status, 401);
  const login = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const get = (file, { method = "GET", headers = {}, query = {} } = {}) =>
    fetch(fileUrl(base, file, query), { method, headers: { Cookie: cookie, ...headers } });

  const head = await get(videoPath, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal(head.headers.get("content-type"), "video/webm");
  assert.equal(head.headers.get("content-length"), String(size));
  assert.equal(await head.text(), "");

  for (const [range, span, expected] of [
    ["bytes=0-4", "0-4", "START"],
    ["bytes=-8", (size - 8) + "-" + (size - 1), "THE END!"],
    ["bytes=" + (size - 4) + "-", (size - 4) + "-" + (size - 1), "END!"],
    ["bytes=" + (size - 4) + "-" + (size + 50), (size - 4) + "-" + (size - 1), "END!"],
  ]) {
    const partial = await get(videoPath, { headers: { Range: range } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes " + span + "/" + size);
    assert.equal(partial.headers.get("content-length"), String(expected.length));
    assert.equal(await partial.text(), expected);
  }

  for (const range of ["bytes=" + size + "-", "bytes=6-2", "bytes=-0"]) {
    const unsatisfiable = await get(videoPath, { headers: { Range: range } });
    assert.equal(unsatisfiable.status, 416);
    assert.equal(unsatisfiable.headers.get("content-range"), "bytes */" + size);
  }
  const conditional = await get(pdfPath, { headers: { Range: "bytes=0-4", "If-Range": '"different"' } });
  assert.equal(await conditional.text(), pdf);
  assert.equal(conditional.status, 200);
  const multipart = await get(pdfPath, { headers: { Range: "bytes=0-1,4-5" } });
  assert.equal(multipart.status, 200);
  assert.equal(await multipart.text(), pdf);
  const document = await get(pathToFileURL(pdfPath).href);
  assert.equal(document.headers.get("content-type"), "application/pdf");
  assert.equal(document.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(document.headers.get("content-disposition"), /^inline; filename\*=UTF-8''%E6/);
  assert.equal(await document.text(), pdf);
  assert.equal(await (await get("%E6%8A%A5%E5%91%8A%201.pdf", { query: { cwd: files } })).text(), pdf);
  assert.equal(await (await get("alias.pdf", { query: { cwd: files } })).text(), pdf);
  const downloaded = await get(pdfPath, { query: { download: "1" } });
  assert.match(downloaded.headers.get("content-disposition"), /^attachment/);
  assert.equal(await downloaded.text(), pdf);
  const htmlPath = path.join(files, "report.html");
  await fs.writeFile(htmlPath, "<h1>Safe report</h1>");
  const html = await get(htmlPath);
  assert.match(html.headers.get("content-security-policy"), /sandbox; default-src 'none'/);
  assert.equal(await html.text(), "<h1>Safe report</h1>");
  assert.equal((await get(path.join(files, "empty.txt"), { headers: { Range: "bytes=0-4" } })).status, 416);

  for (const [file, query, expected] of [
    [outside, {}, 403],
    ["escape.pdf", { cwd: files }, 403],
    ["../outside.pdf", { cwd: files }, 400],
    ["%2e%2e%2foutside.pdf", { cwd: files }, 400],
    ["x.pdf", { cwd: dir }, 403],
    ["credentials.json", { cwd: files }, 403],
    [".hidden.txt", { cwd: files }, 403],
    ["https://example.test/corresponding.pdf", {}, 400],
    ["file://other.local/report.pdf", {}, 400],
    ["unsupported.exe", { cwd: files }, 415],
    ["directory.pdf", { cwd: files }, 404],
    ["missing.pdf", { cwd: files }, 404],
    [uploaded, {}, 403],
  ]) {
    const denied = await get(file, { query });
    assert.equal(denied.status, expected, file);
    await denied.text();
  }
});

const playwrightPath = process.env.HARNESS_HUB_TEST_PLAYWRIGHT;
const playwright = playwrightPath
  ? await import(pathToFileURL(path.resolve(playwrightPath)))
  : await import("playwright").catch(() => null);
if (!playwright && process.env.HARNESS_HUB_REQUIRE_BROWSER === "1") {
  throw new Error("Playwright is required, set HARNESS_HUB_TEST_PLAYWRIGHT");
}

test("workbench opens PDF, plays and seeks video, and reads text and HTML in the current page", {
  skip: !playwright && "Playwright is unavailable",
  timeout: 60_000,
}, async (t) => {
  const id = "artifact-preview-fixture";
  const now = Date.now();
  const session = { id, harness: "codex", title: "Generated files", status: "completed", createdAtMs: now, updatedAtMs: now };
  const messages = [{
    id: "reply", role: "assistant", createdAtMs: now,
    text: "[验收 PDF](<报告 1.pdf>)\n\n[验收视频](clip.webm)\n\n[验收文本](report.txt)\n\n[验收 HTML](report.html)\n\n[已移动](missing.pdf)",
  }];
  const artifacts = [{ name: "产物栏视频", path: "clip.webm", kind: "file" }];
  const detail = () => ({ session, messages, artifacts, canReply: true });
  const { files, base, privateHub } = await startFixture(t, {
    listSessions: async () => [session],
    getCapabilities: async () => ({ online: true, models: [] }),
    getSessionDetail: async () => detail(),
    isSessionActuallyIdle: () => true,
  });
  session.cwd = files;
  await fs.writeFile(path.join(files, "报告 1.pdf"), makePdf());
  await fs.copyFile(fixtureVideo, path.join(files, "clip.webm"));
  await fs.writeFile(path.join(files, "report.txt"), "Plain output <strong>is shown literally</strong>");
  await fs.writeFile(path.join(files, "report.html"),
    '<h1 id="artifact-heading">Rendered HTML</h1><script>document.getElementById("artifact-heading").textContent="Script ran";</script>');
  const browser = await playwright.chromium.launch({ executablePath: process.env.HARNESS_HUB_TEST_CHROME || undefined });
  t.after(() => browser.close());
  // The worker bypasses API requests. Playwright's block mode injects a script
  // that reads navigator.serviceWorker in the opaque-origin preview frame.
  const context = await browser.newContext({ viewport: { width: 1280, height: 880 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.route("**/*", (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== base) return route.abort();
    if (!privateHub && requestUrl.pathname === "/api/sessions/codex/" + id) {
      return route.fulfill({ json: { ok: true, ...detail() } });
    }
    return route.continue();
  });
  assert.equal((await context.request.post(base + "/api/auth/login", { data: { password } })).status(), 200);
  const sessionUrl = base + "/#/session/codex/" + id;
  await page.goto(sessionUrl);
  const transcript = page.locator("#messagesViewport");
  const preview = page.getByRole("dialog");
  const close = () => preview.getByRole("button", { name: "关闭预览" }).click();

  const pdf = page.waitForResponse((response) =>
    new URL(response.url()).searchParams.get("path") === "报告 1.pdf" && response.request().method() === "GET");
  await transcript.getByRole("button", { name: "验收 PDF" }).click();
  assert.equal((await pdf).headers()["content-type"], "application/pdf");
  await preview.locator("iframe[title='报告 1.pdf']").waitFor();
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });

  const seekable = page.waitForResponse((response) =>
    new URL(response.url()).searchParams.get("path") === "clip.webm" && response.status() === 206);
  await transcript.getByRole("button", { name: "验收视频" }).click();
  const player = preview.locator("video");
  await player.waitFor();
  assert.ok((await seekable).headers()["content-range"].startsWith("bytes "));
  await page.waitForFunction(() => document.querySelector(".artifact-preview video")?.duration > 4);
  await player.evaluate(async (video) => {
    video.muted = true;
    await video.play();
  });
  await page.waitForFunction(() => document.querySelector(".artifact-preview video")?.currentTime > 0);
  await player.evaluate((video) => { video.pause(); video.currentTime = 3.5; });
  await page.waitForFunction(() => {
    const video = document.querySelector(".artifact-preview video");
    return video && !video.seeking && video.currentTime >= 3.4;
  });
  await close();

  await transcript.getByRole("button", { name: "验收文本" }).click();
  await preview.getByText("Plain output <strong>is shown literally</strong>", { exact: true }).waitFor();
  assert.equal(await preview.locator("pre strong").count(), 0);
  await close();

  const title = await page.title();
  await transcript.getByRole("button", { name: "验收 HTML" }).click();
  assert.equal(await preview.locator("iframe[sandbox]").getAttribute("sandbox"), "");
  const frame = preview.frameLocator("iframe[sandbox]");
  await frame.getByRole("heading", { name: "Rendered HTML" }).waitFor();
  assert.equal(await page.title(), title);
  await close();

  await transcript.getByRole("button", { name: "已移动" }).click();
  await preview.getByText("找不到这个文件。", { exact: false }).waitFor();
  await close();
  await page.locator("#btnArtifactsToggle").click();
  await page.locator("#artifactsDrawer").getByRole("button", { name: "站内预览" }).click();
  await preview.locator("video").waitFor();
  await close();
  assert.equal(page.url(), sessionUrl);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(errors, []);
});

test("serveArtifactFile returns cleanly without ERR_STREAM_UNABLE_TO_PIPE when response closes early", async (t) => {
  const { PassThrough } = await import("node:stream");
  const { serveArtifactFile } = await import("../server/lib/artifact-files.mjs");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-artifact-closed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "sample.txt");
  await fs.writeFile(filePath, "hello world");

  // Case 1: response already destroyed before headers are sent.
  const destroyedRes = new PassThrough();
  destroyedRes.writeHead = () => {
    throw new Error("writeHead must not be called on a destroyed response");
  };
  destroyedRes.destroy();
  const res1 = await serveArtifactFile(
    { method: "GET", headers: {} },
    destroyedRes,
    new URL("http://127.0.0.1/api/media/artifact?path=" + encodeURIComponent(filePath)),
    { roots: [dir] }
  );
  assert.equal(res1, undefined);

  // Case 2: response destroyed inside writeHead right before pipeline().
  const lateClosedRes = new PassThrough();
  let wroteHead = false;
  lateClosedRes.writeHead = () => {
    wroteHead = true;
    lateClosedRes.destroy();
  };
  const res2 = await serveArtifactFile(
    { method: "GET", headers: {} },
    lateClosedRes,
    new URL("http://127.0.0.1/api/media/artifact?path=" + encodeURIComponent(filePath)),
    { roots: [dir] }
  );
  assert.equal(wroteHead, true);
  assert.equal(res2, undefined);
});
