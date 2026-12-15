import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { loadConfig } from "../server/config.mjs";
import { defaultCallMasterLlm, discoverMasterProviders, validateAndNormalizeRoutingDecision } from "../server/lib/unified-assistant.mjs";

test("configured master uses the Responses protocol and does not expose endpoint secrets", async () => {
  const assistantConfig = {
    baseUrl: "https://provider.example.test/v1/responses?api-version=fixture",
    model: "fixture-model", apiKey: "fixture-only", wireApi: "responses",
  };
  const discover = await discoverMasterProviders({
    assistantConfig,
    fetchImpl: async (url) => {
      if (url.includes("example.test")) {
        assert.equal(url, "https://provider.example.test/v1/models?api-version=fixture");
      }
      return Response.json({ data: [] });
    },
  });
  assert.equal(discover.models[0].wireApi, "responses");
  assert.equal(discover.publicModels[0].apiKey, undefined);
  assert.equal(discover.publicModels[0].baseUrl, undefined);
  const out = await defaultCallMasterLlm({
    spec: discover.models[0],
    messages: [{ role: "system", content: "Route the request." }, { role: "user", content: "Synthetic fixture" }],
    fetchImpl: async (url, opts) => {
      assert.equal(url, assistantConfig.baseUrl);
      assert.equal(opts.headers.Authorization, "Bearer fixture-only");
      assert.deepEqual(JSON.parse(opts.body), {
        model: "fixture-model", stream: false, store: false, max_output_tokens: 2000,
        input: [{ role: "user", content: "Synthetic fixture" }], instructions: "Route the request.",
      });
      return Response.json({ model: "fixture-response", output_text: "  ", output: [
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture result" }] },
      ] });
    },
  });
  assert.equal(out.responseModel, "fixture-response");
  assert.equal(out.text, "Fixture result");
});

test("local-only mode caps bind and discovery even when LAN and node options exist", () => {
  const config = loadConfig({ localOnly: true, lan: true, mode: "node", host: "0.0.0.0", mdns: true });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.mode, "hub");
  assert.equal(config.lan, false);
  assert.equal(config.mdns, false);
  assert.deepEqual(config.getLanUrls(), []);
});

test("unrelated investigation does not resume a Hub workspace or disable necessary network access", () => {
  const hub = path.resolve(import.meta.dirname, "..");
  const opts = {
    adapters: [{ id: "codex", available: true, safeModes: ["workspace-write", "read-only", "danger-full-access"] }],
    workspaces: [hub],
    candidates: [{ harness: "codex", sessionId: "fixture-old", cwd: hub, title: "Hub work" }],
    rawDecision: { action: "continue_session", targetSessionId: "fixture-old", harness: "codex",
      projectCwd: hub, mode: "danger-full-access" },
  };
  const routing = validateAndNormalizeRoutingDecision({ ...opts, prompt: "排查支付网关的 DNS 请求，不用改代码" });
  assert.equal(routing.action, "create_session");
  assert.equal(routing.projectCwd, "");
  assert.equal(routing.mode, "read-only");
  assert.equal(routing.networkAccess, true);
  const offline = validateAndNormalizeRoutingDecision({ ...opts, prompt: "离线排查网关配置，不用改代码" });
  assert.equal(offline.mode, "read-only");
  assert.equal(offline.networkAccess, false);
  assert.equal(validateAndNormalizeRoutingDecision({ ...opts, prompt: "排查 Harness Hub 源码，不用改代码" }).action, "continue_session");
});

test("Hub relays focused native updates, clears stale title overrides and rejects stale steering", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { createHubServer } = await import("../server/index.mjs");
  const temp = await mkdtemp(path.join(tmpdir(), "hub-native-routes-"));
  let title = "Original";
  let notify;
  let released = 0;
  let steered = 0;
  const adapters = {
    getAdapter: () => ({}),
    async getSessionDetail(harness, id) { return { session: { harness, id, title }, messages: [] }; },
    async renameSession(harness, id, value) { title = value; return { ok: true, title }; },
    watchSession(harness, id, callback) {
      assert.equal(harness, "codex");
      assert.equal(id, "fixture-thread");
      notify = callback;
      return () => { released++; };
    },
    async steerTurn(harness, { sessionId, expectedTurnId, prompt }) {
      if (expectedTurnId !== "fixture-live") throw Object.assign(new Error("stale"), { statusCode: 409 });
      assert.equal(prompt, "fixture prompt");
      steered++;
      return { sessionId, turnId: expectedTurnId };
    },
  };
  const hub = await createHubServer({ host: "127.0.0.1", port: 0, dataDir: path.join(temp, "data"),
    memoryDir: path.join(temp, "memory"), noMdns: true, localOnly: true, adapters });
  t.after(async () => { await hub.stop(); await rm(temp, { recursive: true, force: true }); });
  const sessionRoute = "/api/sessions/codex/fixture-thread";
  const send = (route, body, method = "POST") => fetch(hub.url + route, {
    method, headers: { "content-type": "application/json", origin: hub.url }, body: JSON.stringify(body),
  });
  const events = await fetch(hub.url + "/api/events");
  const stream = events.body.getReader();
  try {
    const readEvent = async () => {
      let raw = "";
      do {
        const { value, done } = await stream.read();
        if (done) assert.fail("SSE stream closed");
        raw += Buffer.from(value).toString();
      } while (!raw.includes("\n\n"));
      return JSON.parse(raw.split("\n").find((line) => line.startsWith("data: ")).slice(6));
    };
    const { clientId } = await readEvent();
    assert.equal((await send("/api/events/focus", { clientId, harness: "codex", sessionId: "fixture-thread" })).status, 200);
    notify();
    assert.deepEqual(await readEvent(), { type: "session.native.updated", harness: "codex", sessionId: "fixture-thread" });
    hub.sessionMeta.setSessionOrg("codex", "fixture-thread", { title: "Old local override", pinned: true });
    const renamed = await (await send(sessionRoute, { title: "Renamed in Hub" }, "PATCH")).json();
    assert.equal(renamed.nativeSynced, true);
    assert.equal(renamed.meta.title, "Renamed in Hub");
    title = "Renamed on native desktop";
    const detail = await (await fetch(hub.url + sessionRoute)).json();
    assert.equal(detail.session.title, title);
    assert.equal(detail.session.pinned, true);
    assert.equal((await send(sessionRoute + "/steer", { expectedTurnId: "fixture-old", prompt: "fixture prompt" })).status, 409);
    assert.equal((await send(sessionRoute + "/steer", { expectedTurnId: "fixture-live", prompt: "fixture prompt" })).status, 200);
    assert.equal(steered, 1);
    await send("/api/events/focus", { clientId });
    assert.equal(released, 1);
    assert.equal((await fetch(hub.url + "/healthz", { headers: { "x-forwarded-for": "203.0.113.7" } })).status, 403);
  } finally { await stream.cancel(); }
});
