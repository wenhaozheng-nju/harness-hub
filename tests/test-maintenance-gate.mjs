import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeBundleDigest, createMaintenanceGate, isDirectLoopbackRequest } from "../server/lib/maintenance-gate.mjs";
import { createHubServer } from "../server/index.mjs";

test("maintenance gate tracks disk digest, blocks new turns while draining, and auto-expires lease", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hh-maint-gate-"));
  try {
    fs.mkdirSync(path.join(tempRoot, "server"), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, "web"), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, "server", "index.mjs"), "export const v = 1;\n");
    fs.writeFileSync(path.join(tempRoot, "web", "app.js"), "console.log(1);\n");

    let clock = 1_000_000;
    const gate = createMaintenanceGate({
      rootDir: tempRoot,
      now: () => clock,
      defaultTtlSec: 30,
      maxTtlSec: 120,
    });

    const initial = gate.status({ includeDiskDigest: true });
    assert.equal(initial.draining, false);
    assert.equal(initial.needsReload, false);
    assert.equal(initial.bootDigest.length, 16);

    fs.writeFileSync(path.join(tempRoot, "server", "index.mjs"), "export const v = 2;\n");
    const afterEdit = gate.status({ includeDiskDigest: true });
    assert.equal(afterEdit.needsReload, true);
    assert.notEqual(afterEdit.diskDigest, computeBundleDigest(""));

    const acquired = gate.configure({ draining: true, ttlSec: 20, reason: "bridge-reload" });
    assert.equal(acquired.ok, true);
    assert.equal(acquired.draining, true);
    assert.ok(acquired.token);

    // Conflict from another caller without matching token
    for (const token of [undefined, "wrong-token"]) {
      const conflict = gate.configure({ draining: true, token, force: true });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.token, undefined);
    }
    assert.equal(gate.configure({ draining: false }).status, 409);
    assert.equal(gate.configure({ draining: true, token: acquired.token, ttlSec: 20 }).token, acquired.token);

    // New turn admission blocked
    const blockedSend = gate.admit({ method: "POST", pathname: "/api/sessions/codex/send" });
    assert.equal(blockedSend.allowed, false);
    assert.equal(blockedSend.status, 503);
    assert.equal(blockedSend.payload.code, "MAINTENANCE_DRAINING");

    const blockedAssistant = gate.admit({
      method: "POST",
      pathname: "/api/assistant/threads/new/messages",
    });
    assert.equal(blockedAssistant.allowed, false);

    // Steering existing turn, interrupting, and read-only calls remain allowed
    assert.equal(
      gate.admit({
        method: "POST",
        pathname: "/api/sessions/copilot/send",
        isSteeringExistingTurn: true,
      }).allowed,
      true
    );
    assert.equal(
      gate.admit({
        method: "POST",
        pathname: "/api/assistant/threads/t1/turns/u1/stop",
      }).allowed,
      true
    );
    assert.equal(
      gate.admit({ method: "POST", pathname: "/api/runs/r1/interrupt" }).allowed,
      true
    );
    assert.equal(
      gate.admit({ method: "GET", pathname: "/api/sessions" }).allowed,
      true
    );

    // Auto-expiry guarantees a crashed maintenance process cannot leave Bridge locked
    clock += 20_001;
    assert.equal(gate.status().draining, false);
    assert.equal(
      gate.admit({ method: "POST", pathname: "/api/sessions/codex/send" }).allowed,
      true
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("isDirectLoopbackRequest rejects proxied or LAN requests", () => {
  assert.equal(
    isDirectLoopbackRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: {} }),
    true
  );
  assert.equal(
    isDirectLoopbackRequest({ socket: { remoteAddress: "::ffff:127.0.0.1" }, headers: {} }),
    true
  );
  assert.equal(
    isDirectLoopbackRequest({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "192.168.1.50" },
    }),
    false
  );
  assert.equal(
    isDirectLoopbackRequest({ socket: { remoteAddress: "192.168.1.15" }, headers: {} }),
    false
  );
});

test("pending admissions are held through lease changes until the dispatch handler settles", () => {
  const gate = createMaintenanceGate();
  const paths = [
    "/api/sessions/codex/send",
    "/api/node/sessions/codex/send",
    "/api/assistant/threads/new/messages",
    "/api/assistant/threads/thread-1/turns/turn-1/confirm",
    "/api/cross-harness/handoff",
    "/api/cross-harness/relay",
  ];
  const admitted = paths.map((pathname) => gate.admit({ method: "POST", pathname }));
  assert.ok(admitted.every((entry) => entry.allowed));
  const lease = gate.configure({ draining: true });
  assert.equal(lease.pendingAdmissions, paths.length);
  for (const pathname of paths) {
    assert.equal(gate.admit({ method: "POST", pathname }).status, 503);
  }
  assert.equal(gate.status().pendingAdmissions, paths.length);
  for (const entry of admitted) entry.release();
  admitted[0].release();
  assert.equal(gate.status().pendingAdmissions, 0);
  assert.equal(gate.configure({ draining: false, token: lease.token }).draining, false);
});

test("HTTP handoff remains visible to a newly acquired drain lease across adapter awaits", { timeout: 5000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-drain-handoff-"));
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let hub;
  let handoff;
  try {
    hub = await createHubServer({
      dataDir, host: "127.0.0.1", port: 0, demo: true, discovery: {}, memory: {},
      adapters: {
        async getSessionDetail() {
          entered.resolve();
          await resume.promise;
          throw Object.assign(new Error("Fixture validation failure"), { statusCode: 422 });
        },
      },
    });
    const maintenance = hub.url + "/api/maintenance";
    const url = hub.url + "/api/cross-harness/handoff";
    function post(endpoint, data) {
      return fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(2400),
      });
    }

    handoff = post(url, { sourceHarness: "demo", sourceSessionId: "session-1", targetHarness: "demo" });
    await Promise.race([
      entered.promise,
      handoff.then(async (res) => { throw new Error("Handoff ended early " + res.status); }),
    ]);
    const lease = await (await post(maintenance, { draining: true })).json();
    assert.equal(lease.pendingAdmissions, 1);
    const blocked = await post(url, {});
    assert.equal(blocked.status, 503);
    assert.ok(blocked.headers.get("retry-after"));
    assert.equal((await blocked.json()).code, "MAINTENANCE_DRAINING");
    const metrics = await (await fetch(hub.url + "/api/health-metrics")).json();
    assert.equal(metrics.activeRuns, 0);
    assert.equal(metrics.pendingAdmissions, 1);

    resume.resolve();
    assert.equal((await handoff).status, 422);
    const status = await (await fetch(maintenance)).json();
    assert.equal(status.draining, true);
    assert.equal(status.pendingAdmissions, 0);
  } finally {
    resume.resolve();
    await handoff?.catch(() => {});
    await hub?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
