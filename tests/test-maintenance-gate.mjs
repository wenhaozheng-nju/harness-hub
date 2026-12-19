import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeBundleDigest, createMaintenanceGate, isDirectLoopbackRequest } from "../server/lib/maintenance-gate.mjs";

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
    const conflict = gate.configure({ draining: true, token: "wrong-token" });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 409);

    // New turn admission blocked
    const blockedSend = gate.checkAdmission({ method: "POST", pathname: "/api/sessions/codex/send" });
    assert.equal(blockedSend.allowed, false);
    assert.equal(blockedSend.status, 503);
    assert.equal(blockedSend.payload.code, "MAINTENANCE_DRAINING");

    const blockedAssistant = gate.checkAdmission({
      method: "POST",
      pathname: "/api/assistant/threads/new/messages",
    });
    assert.equal(blockedAssistant.allowed, false);

    // Steering existing turn, interrupting, and read-only calls remain allowed
    assert.equal(
      gate.checkAdmission({
        method: "POST",
        pathname: "/api/sessions/copilot/send",
        isSteeringExistingTurn: true,
      }).allowed,
      true
    );
    assert.equal(
      gate.checkAdmission({
        method: "POST",
        pathname: "/api/assistant/threads/t1/turns/u1/stop",
      }).allowed,
      true
    );
    assert.equal(
      gate.checkAdmission({ method: "POST", pathname: "/api/runs/r1/interrupt" }).allowed,
      true
    );
    assert.equal(
      gate.checkAdmission({ method: "GET", pathname: "/api/sessions" }).allowed,
      true
    );

    // Auto-expiry guarantees a crashed maintenance process cannot leave Bridge locked
    clock += 20_001;
    assert.equal(gate.status().draining, false);
    assert.equal(
      gate.checkAdmission({ method: "POST", pathname: "/api/sessions/codex/send" }).allowed,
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
