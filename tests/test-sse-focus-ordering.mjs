import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHubServer } from "../server/index.mjs";

async function fixture(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-focus-"));
  const callbacks = [];
  const hub = await createHubServer({
    host: "127.0.0.1", port: 0, dataDir: path.join(stateDir, "data"),
    memoryDir: path.join(stateDir, "memory"), noMdns: true, localOnly: true,
    adapters: {
      getAdapter: () => ({}),
      getSessionDetail: async (harness, id) => ({
        session: { harness, id, title: "Native session" },
        messages: [{ id: "reply", role: "assistant", text: "live reply" }],
      }),
      watchSession(harness, sessionId, notify) {
        assert.equal(harness, "codex");
        callbacks.push(notify);
        // Keep old callbacks to model a native notification already in flight.
        return () => {};
      },
    },
  });
  t.after(async () => {
    await hub.stop();
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  return {
    hub, url: hub.url, connectedType: "connected", deliveryType: "session.transcript",
    headers: { Origin: hub.url },
    async publish() {
      await Promise.all(callbacks.map((notify) => notify()));
      hub.broadcastEvent({ type: "run.completed", harness: "codex", sessionId: "current", text: "barrier" });
    },
  };
}

function openStream(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    close: () => reader.cancel(),
    async next() {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        assert.equal(done, false, "SSE closed before delivering the expected frame");
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n\n");
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      return JSON.parse(lines.find((line) => line.startsWith("data: ")).slice(6));
    },
  };
}

function holdFocus(hub, url, headers, body) {
  const serialized = JSON.stringify(body);
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const onRequest = (req) => {
    if (req.headers["x-fixture-revision"] !== String(body.revision)) return;
    hub.server.off("request", onRequest);
    entered.resolve();
  };
  hub.server.on("request", onRequest);
  const request = http.request(url + "/api/events/focus", {
    method: "POST",
    headers: {
      ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(serialized),
      "X-Fixture-Revision": String(body.revision),
    },
  }, async (res) => {
    let payload = "";
    res.setEncoding("utf8");
    try {
      for await (const chunk of res) payload += chunk;
      assert.equal(res.statusCode, 200, payload);
      response.resolve(JSON.parse(payload));
    } catch (error) {
      response.reject(error);
    }
  });
  request.on("error", entered.reject);
  request.on("error", response.reject);
  request.setTimeout(3000, () => request.destroy(new Error("Timed out sending the earlier focus request")));
  void response.promise.catch(() => {});
  request.flushHeaders();
  return {
    entered: entered.promise,
    release: () => {
      request.end(serialized);
      return response.promise;
    },
  };
}

test("late focus and Back requests preserve the active live stream, including after reconnect", { timeout: 8000 }, async (t) => {
  const { hub, url, headers, publish, deliveryType, connectedType } = await fixture(t);
  const focus = async (clientId, sessionId, revision, status = 200) => {
    const response = await fetch(url + "/api/events/focus", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, harness: sessionId ? "codex" : "", sessionId, revision }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, status);
    return response.json();
  };
  const connect = async () => {
    const stream = openStream(await fetch(url + "/api/events?format=console", { headers, signal: AbortSignal.timeout(3000) }));
    const hello = await stream.next();
    assert.equal(hello.type, connectedType);
    return { stream, clientId: hello.clientId };
  };
  const verifyDelivery = async (stream, expected) => {
    await publish();
    const delivered = await stream.next();
    assert.deepEqual([delivered.type, delivered.sessionId], [deliveryType, expected],
      "the first SSE frame tracks the latest selection after earlier requests finish");
    assert.equal(delivered.messages.at(-1).text, "live reply");
    assert.equal((await stream.next()).type, "run.completed");
  };

  const { stream, clientId } = await connect();
  try {
    await focus(clientId, "older");
    await verifyDelivery(stream, "older");

    const delayedClose = holdFocus(hub, url, headers, { clientId, harness: "", sessionId: "", revision: 1 });
    const delayedOpen = holdFocus(hub, url, headers, { clientId, harness: "codex", sessionId: "older", revision: 2 });
    await Promise.all([delayedClose.entered, delayedOpen.entered]);
    const current = await focus(clientId, "current", 3);
    const staleClose = await delayedClose.release();
    await verifyDelivery(stream, "current");
    const staleOpen = await delayedOpen.release();
    await verifyDelivery(stream, "current");
    assert.deepEqual(current, { ok: true, updated: true, focusKey: "codex:current" });
    for (const stale of [staleClose, staleOpen, await focus(clientId, "older", 3), await focus(clientId, "")]) {
      assert.deepEqual(stale, { ok: true, updated: false, focusKey: "codex:current" });
    }
    await focus(clientId, "older", "5", 400);
    await verifyDelivery(stream, "current");

    assert.deepEqual(await focus(clientId, "", 4), { ok: true, updated: true, focusKey: "" });
    await publish();
    assert.equal((await stream.next()).type, "run.completed", "a newer Back still clears the focus");
  } finally {
    await stream.close();
  }

  const reconnected = await connect();
  try {
    assert.notEqual(reconnected.clientId, clientId);
    await focus(reconnected.clientId, "current", 1);
    await focus(clientId, "older", 5);
    await verifyDelivery(reconnected.stream, "current");
    t.diagnostic("held request bodies finished out of order over HTTP; the active stream survived both stale intents and reconnect");
  } finally {
    await reconnected.stream.close();
  }
});
