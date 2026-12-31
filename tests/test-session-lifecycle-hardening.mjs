import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateStaleRunReconciliation } from "../server/lib/run-lifecycle.mjs";
import { classifyDispatchFailure } from "../server/lib/assistant-model-health.mjs";
import { observeClaudeDesktopReply } from "../server/adapters/claude-desktop-peer.mjs";

test("evaluateStaleRunReconciliation does not close live adapter-owned runs on timed-out idle probes", () => {
  const now = 200_000;
  const idleDetail = { session: { status: "idle" } };
  const timedOutOwned = evaluateStaleRunReconciliation({
    owns: true,
    exactCompletion: false,
    hasIdleProbe: true,
    idle: null,
    detail: idleDetail,
    firstObservedIdleAtMs: now - 30_000,
    quietMs: 120_000,
    now,
  });
  assert.equal(timedOutOwned.observedIdle, false);
  assert.equal(timedOutOwned.firstObservedIdleAtMs, 0);
  assert.equal(timedOutOwned.stableIdle, false);

  const confirmedUnowned = evaluateStaleRunReconciliation({
    owns: false,
    exactCompletion: false,
    hasIdleProbe: true,
    idle: true,
    detail: idleDetail,
    firstObservedIdleAtMs: now - 20_000,
    quietMs: 95_000,
    now,
  });
  assert.equal(confirmedUnowned.stableIdle, true);
  assert.equal(confirmedUnowned.allowUnconfirmedClose, true);
});

test("BRIDGE_RESTART_INTERRUPTED is classified without model cooldown penalty", () => {
  const info = classifyDispatchFailure({
    errorCode: "BRIDGE_RESTART_INTERRUPTED",
    errorText: "Bridge restarted during subprocess execution",
    status: "error",
  });
  assert.equal(info.category, "bridge_restart");
  assert.equal(info.cooldownMs, 0);
});

test("observeClaudeDesktopReply stays alive past idleStallTimeoutMs while owner/transcript progresses", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hh-oss-claude-peer-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "session.jsonl");
  fs.writeFileSync(file, "");
  const stat = fs.statSync(file);
  const cursor = { inode: stat.ino, offset: stat.size, remainder: Buffer.alloc(0) };
  const sid = "11111111-1111-4111-8111-111111111111";
  const msgId = "22222222-2222-4222-8222-222222222222";
  const abort = new AbortController();

  fs.appendFileSync(file, JSON.stringify({
    sessionId: sid,
    uuid: "u-row-1",
    type: "user",
    entrypoint: "claude-desktop",
    origin: { kind: "peer", msg_id: msgId },
    message: { role: "user", content: "Long running task" },
  }) + "\n");

  let tick = 0;
  let ownerStatus = "busy";
  let ownerStatusAt = Date.now();
  const progressTimer = setInterval(() => {
    tick += 1;
    ownerStatusAt = Date.now();
    if (tick === 5) {
      fs.appendFileSync(file, JSON.stringify({
        sessionId: sid,
        uuid: "a-row-1",
        parentUuid: "u-row-1",
        type: "assistant",
        message: {
          model: "claude-sonnet",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Completed after steady progress." }],
        },
      }) + "\n");
      ownerStatus = "idle";
      clearInterval(progressTimer);
    }
  }, 240);
  t.after(() => clearInterval(progressTimer));

  const outcome = await observeClaudeDesktopReply({
    file,
    cursor,
    sessionId: sid,
    messageId: msgId,
    ownerPid: 4242,
    signal: abort.signal,
    readOwner: async () => ({ pid: 4242, status: ownerStatus, statusUpdatedAt: ownerStatusAt }),
    readDelivery: () => "delivered",
    idleStallTimeoutMs: 700,
    maxWallTimeoutMs: 5000,
  });

  assert.equal(outcome.text, "Completed after steady progress.");
});
