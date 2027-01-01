import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-copilot-acp-"));
const copilotHome = path.join(root, "copilot-home");
const stateDir = path.join(root, "hub-state");
const copilotBin = path.join(root, "copilot-fixture");
fs.mkdirSync(copilotHome, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

fs.writeFileSync(
  copilotBin,
  `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--help")) {
  console.log("Usage: copilot [options]\\n  --acp  Start Agent Client Protocol server\\n  --disable-client-telemetry  Disable telemetry");
  process.exit(0);
}
if (!process.argv.includes("--acp")) {
  fs.writeFileSync("legacy-invoked", "true");
  process.exit(1);
}
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\\n");
const request = (id, method, params) => send({ id, method, params });
const receipt = (id, result) => send({ id, result });
let promptId;
const replies = [];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize" && fs.existsSync("reject-initialize")) {
    send({ id, error: { code: -32601, message: "ACP initialization rejected" } });
  } else if (method === "initialize") {
    receipt(id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
  } else if (method === "session/new") {
    receipt(id, { sessionId: "native-fixture" });
  } else if (method === "session/set_config_option" && params.configId === "model") {
    fs.writeFileSync("model-requested", params.value);
    if (fs.existsSync("reject-model")) {
      send({ id, error: { code: -32602, message: "Model selection rejected" } });
    } else if (fs.existsSync("replace-model")) {
      receipt(id, { configOptions: [{ id: "model", currentValue: "claude-sonnet-4.5" }] });
    } else if (fs.existsSync("legacy-model-receipt")) {
      receipt(id, {});
    } else {
      receipt(id, { configOptions: [{ id: "model", currentValue: params.value }] });
    }
  } else if (method === "session/prompt" && fs.existsSync("legacy-model-receipt")) {
    fs.writeFileSync("prompt-invoked", "true");
    receipt(id, { stopReason: "end_turn" });
  } else if (method === "session/prompt") {
    fs.writeFileSync("prompt-invoked", "true");
    promptId = id;
    const text = params.prompt?.[0]?.text;
    if (text.startsWith("native-terminal:")) {
      const mode = text.slice("native-terminal:".length);
      const notify = (type, data, extra = {}) => send({
        method: "github.com/copilot/sessionEvent", params: { event: { type, data, ...extra } },
      });
      notify("user.message", { messageId: "original-input", interactionId: "original-interaction" });
      notify("assistant.turn_start", { interactionId: "original-interaction" });
      if (mode === "queued") {
        notify("user.message", { messageId: "queued-input", interactionId: "queued-interaction", delivery: "queued" });
        notify("assistant.turn_start", { interactionId: "queued-interaction" });
      }
      if (mode === "user-abort" || mode === "foreign-abort") {
        notify("abort", { reason: "user_initiated", interactionId: mode === "user-abort" ? "original-interaction" : "other" });
      } else if (["end_turn", "cancelled", "exit", "queued", "subagent"].includes(mode)) {
        notify("session.error", { originatingMessageId: "original-input", message: "Native model HTTP stream timed out" },
          mode === "subagent" ? { agentId: "side-task" } : {});
      }
      if (mode === "exit") return process.stdout.write("", () => process.exit(0));
      const stopReason = mode === "max_tokens" ? "max_tokens"
        : ["cancelled", "bare-cancel", "user-abort", "foreign-abort"].includes(mode) ? "cancelled" : "end_turn";
      if (mode === "success") {
        send({ method: "session/update", params: { update: {
          sessionUpdate: "agent_message_chunk", content: { text: "Continued in the same session." },
        } } });
      }
      receipt(id, mode === "missing" ? {} : { stopReason });
      return;
    }
    if (text === "stall-on-view") {
      fs.writeFileSync("stall-pid", String(process.pid));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
      send({ method: "session/update", params: { update: {
        sessionUpdate: "tool_call", toolCallId: "hung-view", title: "Viewing directory", status: "in_progress"
      } } });
      return;
    }
    if (text === "progress-on-disk") {
      const path = require("node:path");
      const dir = path.join(process.env.COPILOT_HOME, "session-state", params.sessionId);
      fs.mkdirSync(dir, { recursive: true });
      let updates = 0;
      const interval = setInterval(() => {
        fs.appendFileSync(path.join(dir, "events.jsonl"), "{}\\n");
        if (++updates === 6) {
          clearInterval(interval);
          send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Finished." } } } });
          receipt(id, { stopReason: "end_turn" });
        }
      }, 170);
      return;
    }
    request(41, "elicitation/create", {
      sessionId: params.sessionId,
      mode: "form",
      message: "Choose one synthetic marker",
      toolCallId: "tool-form",
      requestedSchema: {
        type: "object",
        properties: { marker: { type: "string", enum: ["A", "B"] } },
        required: ["marker"]
      }
    });
    request(42, "session/request_permission", {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "tool-approval", title: "Synthetic permission" },
      options: [{ optionId: "decline-fixture", name: "Reject", kind: "reject_once" }],
    });
    send({
      method: "github.com/copilot/sessionEvent",
      params: { type: "elicitation.completed", data: { requestId: "different-request" } }
    });
    send({
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Ready to answer." } } }
    });
  } else if (!method && (id === 41 || id === 42)) {
    replies.push({ id, result });
    if (replies.length === 2) {
      fs.writeFileSync("replies.json", JSON.stringify(replies));
      receipt(promptId, { stopReason: "end_turn" });
    }
  } else if (id !== undefined) {
    receipt(id, {});
  }
});
`,
  { mode: 0o700 }
);

test("Copilot ACP choices remain pending past the stall limit until the exact response is delivered", { timeout: 10000 }, async (t) => {
  const priorStallLimit = process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS;
  process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS = "550";
  t.after(() => {
    if (priorStallLimit === undefined) delete process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS;
    else process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS = priorStallLimit;
  });
  const events = new EventEmitter();
  const seen = [];
  const adapter = createCopilotAdapter({
    config: { copilotBin, copilotHome, stateDir },
    interactions: { emit: (event) => seen.push(event) },
  });
  assert.ok((await adapter.listModels()).some(({ id }) => id === "mai-code-2.1"));
  const ready = once(events, "message.delta");
  const runId = "run-fixture";
  const turnPromise = adapter.startTurn({
    cwd: root,
    runId,
    model: "mai-code-2.1",
    prompt: "Prompt fixture.",
    onEvent: (event) => events.emit(event.type, event),
  });
  try {
    const [deltaEvt] = await ready;
    await delay(850);
    assert.equal(fs.readFileSync(path.join(root, "model-requested"), "utf8"), "mai-code-2.1");
    const sessionId = deltaEvt.sessionId;
    assert.equal(await adapter.isSessionIdle(sessionId), false);
    const [form, approval] = adapter.listPendingInteractions();
    assert.equal(form.kind, "form_elicitation");
    assert.deepEqual(form.schema.properties.marker.enum, ["A", "B"]);
    assert.equal(approval.kind, "approval");
    assert.equal(seen.length, 2, "Unrelated Copilot completion must leave both requests pending");

    const response = (requestId, body, targetRunId = runId) =>
      adapter.respondToInteraction({
        sessionId,
        runId: targetRunId,
        requestId,
        body,
      });

    assert.equal((await response("unknown", { action: "cancel" })).notFound, true);
    assert.equal((await response(form.requestId, { action: "accept", content: { marker: "B" } }, "other")).notFound, true);
    assert.equal((await response(form.requestId, { action: "accept", content: { marker: "invalid" } })).ok, false);
    assert.equal((await response(form.requestId, { action: "accept", content: { marker: "B", extra: "x" } })).ok, false);
    assert.equal(adapter.listPendingInteractions().length, 2, "An invalid response must allow retry");

    const duplicate = await Promise.all([
      response(form.requestId, { action: "accept", content: { marker: "B" } }),
      response(form.requestId, { action: "accept", content: { marker: "A" } }),
    ]);
    assert.equal(duplicate.filter((receipt) => receipt.ok).length, 1);

    assert.equal((await response(approval.requestId, { decision: "invalid" })).ok, false);
    assert.equal((await response(approval.requestId, { decision: "decline-fixture" })).ok, true);

    const turnResult = await turnPromise;
    assert.equal(turnResult.reply, "Ready to answer.");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "replies.json"), "utf8")), [
      { id: 41, result: { action: "accept", content: { marker: "B" } } },
      { id: 42, result: { outcome: { outcome: "selected", optionId: "decline-fixture" } } },
    ]);
    assert.deepEqual(
      seen.filter((event) => event.type === "interaction.resolved").map((event) => event.requestId),
      [form.requestId, approval.requestId]
    );
    assert.deepEqual(adapter.listPendingInteractions(), []);
    assert.equal(await adapter.isSessionIdle(sessionId), true);
  } finally {
    await adapter.interruptTurn({ runId }).catch(() => {});
  }
});

test("ACP ends a stalled tool turn exactly once, reaps its process, and releases the same session", { timeout: 12000 }, async (t) => {
  const priorStallLimit = process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS;
  process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS = "550";
  t.after(() => {
    if (priorStallLimit === undefined) delete process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS;
    else process.env.HARNESS_HUB_COPILOT_ACP_STALL_MS = priorStallLimit;
  });
  const cwd = fs.mkdtempSync(path.join(root, "stall-"));
  const adapter = createCopilotAdapter({ config: { copilotBin, copilotHome, stateDir } });
  const events = [];
  await assert.rejects(
    adapter.startTurn({ cwd, prompt: "stall-on-view", onEvent: (event) => events.push(event) }),
    /COPILOT_ACP_STALLED.*Viewing directory/
  );
  const [error] = events.filter((event) => event.type === "turn.error");
  assert.equal(events.filter((event) => event.type === "turn.error").length, 1);
  assert.equal(events.filter((event) => event.type === "turn.completed").length, 0);
  const pid = Number(fs.readFileSync(path.join(cwd, "stall-pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(await adapter.isSessionIdle(error.sessionId), true);

  const result = await adapter.startTurn({ cwd, sessionId: error.sessionId, prompt: "progress-on-disk" });
  assert.equal(result.sessionId, error.sessionId);
  assert.equal(result.reply, "Finished.");
});

test("ACP blocks the prompt when an explicitly selected Copilot model is rejected or replaced", { timeout: 10000 }, async () => {
  const cwd = fs.mkdtempSync(path.join(root, "model-selection-"));
  const adapter = createCopilotAdapter({ config: { copilotBin, copilotHome, stateDir } });
  const start = () => adapter.startTurn({ cwd, model: "mai-code-2.1", prompt: "Model selection fixture." });
  const rejected = path.join(cwd, "reject-model");
  fs.writeFileSync(rejected, "");
  await assert.rejects(start, { statusCode: 502, message: /could not select model mai-code-2.1: Model selection rejected/ });
  fs.unlinkSync(rejected);
  const replaced = path.join(cwd, "replace-model");
  fs.writeFileSync(replaced, "");
  await assert.rejects(start, { statusCode: 502, message: /selected model claude-sonnet-4.5 instead of mai-code-2.1/ });
  assert.equal(fs.existsSync(path.join(cwd, "prompt-invoked")), false);
  fs.unlinkSync(replaced);
  fs.writeFileSync(path.join(cwd, "legacy-model-receipt"), "");
  await start();
  assert.equal(fs.existsSync(path.join(cwd, "prompt-invoked")), true);
});

test("ACP distinguishes native errors, other turns, and confirmed stops", { timeout: 10000 }, async () => {
  const adapter = createCopilotAdapter({ config: { copilotBin, copilotHome, stateDir } });
  const failures = new Map([
    ...["end_turn", "cancelled", "exit"].map((mode) => [mode, /Native model HTTP stream timed out/]),
    ["bare-cancel", /without a user stop receipt/],
    ["foreign-abort", /without a user stop receipt/],
    ["max_tokens", /output token limit/],
    ["missing", /no stop reason/],
  ]);
  for (const mode of [...failures.keys(), "queued", "subagent", "user-abort"]) {
    const events = [];
    const cwd = fs.mkdtempSync(path.join(root, "native-terminal-"));
    const done = adapter.startTurn({ cwd, prompt: "native-terminal:" + mode, onEvent: (event) => events.push(event) });
    if (failures.has(mode)) await assert.rejects(done, failures.get(mode), mode);
    else await done;
    const terminals = events.filter(({ type }) => ["turn.error", "turn.completed", "turn.interrupted"].includes(type));
    assert.equal(terminals.length, 1, mode);
    assert.equal(terminals[0].type, failures.has(mode) ? "turn.error" : mode === "user-abort" ? "turn.interrupted" : "turn.completed", mode);
    if (mode === "end_turn") {
      const resumed = await adapter.startTurn({ sessionId: terminals[0].sessionId, cwd, prompt: "native-terminal:success" });
      assert.equal(resumed.sessionId, terminals[0].sessionId);
      assert.equal(resumed.reply, "Continued in the same session.");
    }
  }
});

test("failed ACP setup does not silently start an unanswerable print-mode turn", { timeout: 10000 }, async () => {
  fs.writeFileSync(path.join(root, "reject-initialize"), "");
  const adapter = createCopilotAdapter({
    config: { copilotBin, copilotHome, stateDir },
  });
  try {
    await assert.rejects(
      adapter.startTurn({ cwd: root, prompt: "Fixture.", runId: "rejected-run" }),
      /ACP initialization rejected/
    );
    assert.equal(fs.existsSync(path.join(root, "legacy-invoked")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
