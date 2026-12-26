import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  acceptsInputImages,
  COPILOT_IMAGE_ONLY_PROMPT,
  createInputImageStore,
  decodeInputImages,
  INPUT_IMAGE_ROUTE,
} from "../server/lib/input-images.mjs";

const png = {
  name: "../../fixture.png",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
};

test("only accepts bounded canonical raster image data", () => {
  assert.deepEqual(decodeInputImages(undefined), []);
  const [image] = decodeInputImages([png]);
  assert.equal(image.name, "fixture.png");
  assert.equal(image.filename, "0.png");
  assert.equal(image.data, png.data);
  assert.throws(() => decodeInputImages("not an array"), { statusCode: 400 });
  assert.throws(() => decodeInputImages(Array(5).fill(png)), { statusCode: 400 });
  assert.throws(() => decodeInputImages([{ ...png, mimeType: "image/svg+xml" }]), { statusCode: 415 });
  assert.throws(() => decodeInputImages([{ ...png, mimeType: "image/jpeg" }]), { statusCode: 415 });
  assert.throws(() => decodeInputImages([{ ...png, data: png.data.replace(/==$/, "=!") }]), { statusCode: 415 });
  assert.throws(() => decodeInputImages([{ ...png, data: "A".repeat(7 * 1024 * 1024) }]), { statusCode: 413 });
  const imageWithLargeChunk = Buffer.concat([image.buffer.subarray(0, -12), Buffer.alloc(4.5 * 1024 * 1024), image.buffer.subarray(-12)]);
  const large = { ...png, data: imageWithLargeChunk.toString("base64") };
  assert.throws(() => decodeInputImages([large, large, large]), { statusCode: 413 });
});

test("supports explicitly advertised adapter capability", () => {
  assert.equal(acceptsInputImages(), false);
  assert.equal(acceptsInputImages({ supportsImageInput: "true" }), false);
  assert.equal(acceptsInputImages({ supportsImageInput: true }), true);
  assert.equal(acceptsInputImages({ supportsImageInput: () => false }), false);
});

test("stages private bytes and reloads the accepted message without duplicating native history", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-input-images-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createInputImageStore(root);
  const pending = store.stage(decodeInputImages([png]));
  const [, discardedId, discardedFile] = pending.display[0].url.match(INPUT_IMAGE_ROUTE);
  assert.equal(store.read(discardedId, discardedFile), null);
  pending.discard();
  assert.equal(fs.existsSync(pending.inputImages[0].filePath), false);

  const upload = store.stage(decodeInputImages([png, png]));
  const [, id, filename] = upload.display[0].url.match(INPUT_IMAGE_ROUTE);
  const sent = { harness: "fixture", sessionId: "session-a", turnId: "turn-a", messageId: "user-1", text: "", createdAtMs: 2000 };
  upload.commit(sent);
  const reloaded = createInputImageStore(root);
  assert.deepEqual(reloaded.read(id, filename)?.buffer, Buffer.from(png.data, "base64"));
  assert.equal(reloaded.read(id, "../message.json"), null);
  const native = { id: "native-id", role: "user", turnId: "turn-a", text: '<image name=[Image #1] path="synthetic.png">\n</image>', createdAtMs: 2010 };
  assert.deepEqual(reloaded.merge("fixture", "session-a", [native], 20), [{ ...native, text: "", images: upload.display }]);
  const copilot = store.stage(decodeInputImages([png]));
  copilot.commit({ ...sent, harness: "copilot", nativeText: COPILOT_IMAGE_ONLY_PROMPT });
  const nativeCopilot = { ...native, turnId: undefined, text: COPILOT_IMAGE_ONLY_PROMPT };
  assert.deepEqual(
    store.merge("copilot", "session-a", [nativeCopilot], 20),
    [{ ...nativeCopilot, text: "", images: copilot.display }]
  );
  assert.equal(reloaded.merge("fixture", "session-a", [], 20)[0].id, "user-1");
  const trace = [1, 2, 3].map((i) => ({ id: "tool-" + i, role: "tool", text: "output", createdAtMs: 3000 + i }));
  assert.deepEqual(reloaded.merge("fixture", "session-a", trace, 2).map((item) => item.id), ["user-1", "tool-3"]);
  assert.deepEqual(reloaded.merge("fixture", "session-b", [], 20), []);
  assert.equal(JSON.stringify(reloaded.merge("fixture", "session-a", [], 20)).includes(png.data), false);
  reloaded.removeSession("fixture", "session-a");
  assert.equal(reloaded.read(id, filename), null);
  assert.deepEqual(createInputImageStore(root).merge("fixture", "session-a", [], 20), []);
});

test("matches image-only history by turn before applying timestamp fallback", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-input-image-turns-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createInputImageStore(root);
  const first = store.stage(decodeInputImages([png]));
  const second = store.stage(decodeInputImages([{ ...png, name: "other.png" }]));
  first.commit({ harness: "fixture", sessionId: "s", turnId: "t1", messageId: "u1", text: "", createdAtMs: 1000 });
  second.commit({ harness: "fixture", sessionId: "s", turnId: "t2", messageId: "u2", text: "", createdAtMs: 1500 });

  const native = [
    { id: "unknown", role: "user", turnId: "different", text: "", createdAtMs: 1100 },
    { id: "native-2", role: "user", turnId: "t2", text: "", createdAtMs: 1600 },
    { id: "native-1", role: "user", turnId: "t1", text: "", createdAtMs: 2000 },
  ];
  assert.deepEqual(store.merge("fixture", "s", native, 20), [
    native[0],
    { ...native[1], images: second.display },
    { ...native[2], images: first.display },
  ]);
});

test("Hub API sends a fixture image, protects the original and reloads the history", async (t) => {
  const { createHubServer } = await import("../server/index.mjs");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-image-api-"));
  const sessionId = "fixture-session";
  const turnId = "fixture-turn";
  const messages = [];
  let started = 0;
  let hub;
  t.after(async () => {
    await hub?.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const adapters = {
    getAdapter: (id) => id === "fixture" ? {
      supportsImageInput: true,
      getDescriptor: () => ({ label: "Fixture" }),
    } : null,
    async startTurn(harness, { inputImages, prompt, onEvent }) {
      started++;
      assert.equal(harness, "fixture");
      assert.equal(prompt, "");
      assert.equal(inputImages.length, 2);
      for (const image of inputImages) {
        assert.equal(fs.readFileSync(image.filePath).toString("base64"), png.data);
        assert.equal(image.data, png.data);
      }
      messages.push({ role: "user", turnId, text: "", id: "fixture-user", createdAtMs: Date.now() });
      onEvent({ type: "turn.started", sessionId, turnId });
      return { sessionId, turnId, reply: "Fixture reply" };
    },
    async getSessionDetail() {
      return { session: { id: sessionId, harness: "fixture", title: "Fixture" }, messages };
    },
    async deleteSession() {
      return { ok: true };
    },
  };
  const secret = "synthetic-test-sign-in";
  const options = {
    mode: "hub", host: "127.0.0.1", port: 0, authRequired: true, password: secret,
    dataDir: path.join(temp, "data"), memoryDir: path.join(temp, "memory"), workspaces: [temp],
    noMdns: true, adapters,
  };
  async function connect() {
    hub = await createHubServer(options);
    const res = await fetch(hub.url + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ username: "admin", password: secret }),
    });
    assert.equal(res.status, 200);
    return res.headers.get("set-cookie").split(";")[0];
  }
  let cookie = await connect();
  const post = (harness, images, origin = hub.url) => fetch(hub.url + "/api/sessions/" + harness + "/send", {
    method: "POST",
    headers: { "content-type": "application/json", origin, cookie },
    body: JSON.stringify({ prompt: "", images }),
  });
  assert.equal((await post("openclaw", [png])).status, 415);
  assert.equal((await post("fixture", [png], "https://example.test")).status, 403);
  assert.equal((await post("fixture", [{ ...png, mimeType: "image/gif" }])).status, 415);
  assert.equal(started, 0);
  const sentResponse = await post("fixture", [png, png]);
  assert.equal(sentResponse.status, 200);
  const sent = await sentResponse.json();
  const url = sent.images[0].url;
  assert.equal(sent.images.length, 2);
  assert.equal(started, 1);
  assert.equal((await fetch(hub.url + url)).status, 401);
  const binary = await fetch(hub.url + url, { headers: { cookie } });
  assert.equal(binary.headers.get("content-type"), "image/png");
  assert.equal(binary.headers.get("cache-control"), "private, no-store");
  assert.equal(Buffer.from(await binary.arrayBuffer()).toString("base64"), png.data);

  await hub.stop();
  cookie = await connect();
  const sessionRoute = "/api/sessions/fixture/" + sessionId;
  const detail = await (await fetch(hub.url + sessionRoute, { headers: { cookie } })).json();
  assert.equal(detail.messages.length, 1);
  assert.deepEqual(detail.messages[0].images, sent.images);
  assert.equal((await fetch(hub.url + sessionRoute, { method: "DELETE", headers: { cookie } })).status, 200);
  assert.equal((await fetch(hub.url + url, { headers: { cookie } })).status, 404);
});

test("Unified Assistant passes original images to new and continued child sessions after reload", async (t) => {
  const { createHubServer } = await import("../server/index.mjs");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-assistant-images-"));
  const nativeId = "fixture-native-codex";
  const captured = [];
  let hub;
  let cookie;
  t.after(async () => {
    await hub?.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const descriptor = { id: "codex", name: "Codex", available: true, supportsImageInput: true };
  const adapters = {
    getAdapter: (id) => id === "codex" ? { supportsImageInput: true, getDescriptor: () => descriptor } : null,
    listAdapters: () => [descriptor],
    listModels: async () => ({ codex: [{ id: "fixture-vision" }] }),
    listSessions: async () => captured.length ? [{ id: nativeId, harness: "codex", title: "Synthetic fixture",
      cwd: temp, status: "idle", updatedAtMs: Date.now() }] : [],
    async startTurn(harness, { inputImages, sessionId, onEvent }) {
      assert.equal(harness, "codex");
      captured.push({ sessionId, images: inputImages.map((image) => fs.readFileSync(image.filePath).toString("base64")) });
      const turnId = "fixture-turn-" + captured.length;
      onEvent({ type: "turn.started", sessionId: nativeId, turnId });
      return { sessionId: nativeId, turnId, reply: "The fixture image was received successfully." };
    },
    async getSessionDetail() {
      return { session: { id: nativeId, harness: "codex", title: "Synthetic fixture", cwd: temp }, messages: [] };
    },
  };
  const password = "synthetic-assistant-sign-in";
  async function connect() {
    hub = await createHubServer({
      host: "127.0.0.1", port: 0, authRequired: true, password, noMdns: true,
      dataDir: path.join(temp, "data"), memoryDir: path.join(temp, "memory"), workspaces: [temp],
      assistant: { baseUrl: "" }, adapters,
    });
    const login = await fetch(hub.url + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ username: "admin", password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.get("set-cookie").split(";")[0];
  }
  async function request(route, data, authenticated = true) {
    return fetch(hub.url + route, {
      method: data ? "POST" : "GET",
      headers: {
        ...(authenticated ? { cookie } : {}),
        ...(data ? { "content-type": "application/json", origin: hub.url } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  }
  async function plan(route, prompt, images) {
    const response = await request(route, { prompt, images, masterModel: "builtin:heuristic", dispatchMode: "plan" });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    assert.equal(result.turn.images.length, images.length);
    assert.ok(!JSON.stringify(result).includes(png.data));
    const threadRoute = "/api/assistant/threads/" + result.threadId;
    for (let attempt = 0; attempt < 60; attempt++) {
      const current = (await (await request(threadRoute)).json()).thread.turns.at(-1);
      if (current.status === "awaiting_confirm") return { ...result, threadRoute };
      if (current.status === "error") assert.fail(current.errorText);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("Assistant image routing did not become ready");
  }
  await connect();
  const firstUrl = "/api/assistant/threads/new/messages";
  assert.equal((await request(firstUrl, { images: [png] }, false)).status, 401);
  const first = await plan(firstUrl, "", [png]);
  const imageUrl = first.turn.images[0].url;
  assert.equal((await request(imageUrl, null, false)).status, 401);
  await hub.stop();
  await connect();
  const reloaded = (await (await request(first.threadRoute)).json()).thread;
  assert.deepEqual(reloaded.turns[0].images, first.turn.images);
  assert.equal(Buffer.from(await (await request(imageUrl)).arrayBuffer()).toString("base64"), png.data);
  const confirmPath = first.threadRoute + "/turns/" + first.turn.id + "/confirm";
  const responses = await Promise.all([request(confirmPath, {}), request(confirmPath, {})]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  assert.deepEqual(captured[0], { sessionId: undefined, images: [png.data] });

  const second = await plan(first.threadRoute + "/messages", "Continue this synthetic fixture", [png, png]);
  const continued = await request(second.threadRoute + "/turns/" + second.turn.id + "/confirm",
    { action: "continue_session", harness: "codex", targetSessionId: nativeId });
  assert.equal(continued.status, 200, await continued.clone().text());
  assert.equal((await continued.json()).dispatch.action, "continue_session");
  assert.deepEqual(captured[1], { sessionId: nativeId, images: [png.data, png.data] });
  assert.equal((await fetch(hub.url + first.threadRoute, { method: "DELETE", headers: { cookie } })).status, 200);
  assert.equal((await request(imageUrl)).status, 404);
});
