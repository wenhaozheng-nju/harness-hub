import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { inspectTaskIntent } from "../server/lib/assistant-task-intent.mjs";
import {
  createUnifiedAssistantManager,
  validateAndNormalizeRoutingDecision,
} from "../server/lib/unified-assistant.mjs";
import { createInteractionStore } from "../server/lib/interactions.mjs";
import {
  createInputImageStore,
  decodeInputImages,
  NATIVE_INPUT_IMAGE_PATHS,
} from "../server/lib/input-images.mjs";
import {
  createRelayRegistry,
  validateRelayRequest,
} from "../server/lib/cross-harness.mjs";
import { getWorkspaceDiff, stripSensitiveDiffSections } from "../server/lib/workspace-git.mjs";
import { mergeTranscriptMessages, parseBrowserEvalResult } from "../server/adapters/transcript.mjs";
import {
  canUseFullAccess,
  safeSessionFilename,
} from "../server/lib/security.mjs";
import { quoteCmdArg } from "../server/lib/platform.mjs";
import { createGeminiAdapter } from "../server/adapters/gemini.mjs";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";
import { createCodexAdapter } from "../server/adapters/codex.mjs";
import { createCodexAppServer } from "../server/lib/codex-app-server.mjs";
import { createClaudeAdapter } from "../server/adapters/claude.mjs";
import { createAntigravityAdapter } from "../server/adapters/antigravity.mjs";
import { createOpenClawAdapter } from "../server/adapters/openclaw.mjs";
import { createOllamaAdapter } from "../server/adapters/ollama.mjs";
import { createRemoteNodeAdapter } from "../server/adapters/remote-node.mjs";
import { createHubServer } from "../server/index.mjs";

const PNG_1X1 = {
  name: "pixel.png",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
};

async function fixtureDirectory(t, beforeRemove) {
  const dir = path.join(import.meta.dirname, ".backend-fixture-" + randomUUID());
  await fsp.mkdir(dir, { mode: 0o700 });
  t.after(async () => {
    try {
      await beforeRemove?.();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

// 1. Intent & Unified Assistant guardrails
test("inspectTaskIntent handles refusesFull, planOnly, and Chinese/English boundaries", () => {
  assert.equal(inspectTaskIntent("do not use full access on this repo").refusesFull, true);
  assert.equal(inspectTaskIntent("do not use full access on this repo").explicitlyFull, false);
  assert.equal(inspectTaskIntent("不要用全权限，正常跑就行").refusesFull, true);
  assert.equal(inspectTaskIntent("不要用全权限，正常跑就行").explicitlyFull, false);
  assert.equal(inspectTaskIntent("禁止无沙箱执行").refusesFull, true);
  assert.equal(inspectTaskIntent("禁止无沙箱执行").explicitlyFull, false);
  assert.equal(inspectTaskIntent("请使用 danger-full-access 执行").explicitlyFull, true);

  assert.equal(inspectTaskIntent("不要修改这个文件").readOnly, true);
  assert.equal(inspectTaskIntent("不改代码只排查这个报错").readOnly, true);
  assert.equal(inspectTaskIntent("只排查一下日志原因").readOnly, true);
  for (const prompt of ["请审查方案，问题屡教不改。", "页面卡住不动，修复滚动。", "这次改不改？"]) {
    assert.equal(inspectTaskIntent(prompt).readOnly, false, prompt);
  }
  for (const prompt of ["检查日志，不改。", "请暂时不动，只做分析。", "检查日志但不修改文件。"]) {
    assert.equal(inspectTaskIntent(prompt).readOnly, true, prompt);
  }
  assert.equal(inspectTaskIntent("Check the read-only field in CSS").readOnly, false);
  assert.equal(inspectTaskIntent("Fix the offline cache expiration bug").offline, false);
  for (const prompt of [
    "Please run offline; https://example.invalid/fixture is for reference.",
    "Offline: inspect the saved response from the API.",
    "Inspect the saved response without network access.",
    "Don't use the internet. Review only the cached API result.",
    "离线：检查上次的网关请求",
    "请全程离线执行，使用已保存的网关响应。",
  ]) {
    const intent = inspectTaskIntent(prompt);
    assert.equal(intent.offline, true);
    assert.equal(intent.network, false);
  }
  assert.equal(inspectTaskIntent("Check whether the API endpoint is reachable.").network, true);

  assert.equal(inspectTaskIntent("Please switch to plan mode first").planOnly, true);
  assert.equal(inspectTaskIntent("先切换到规划模式").planOnly, true);
});

test("validateAndNormalizeRoutingDecision enforces read-only engine selection and throws 415 when unavailable", () => {
  const routed = validateAndNormalizeRoutingDecision({
    rawDecision: { action: "create_session", harness: "claude", mode: "acceptEdits" },
    prompt: "不要修改这个文件，只排查问题",
    adapters: [
      { id: "claude", available: true, safeModes: ["plan", "default", "acceptEdits"] },
      { id: "codex", available: true, safeModes: ["read-only", "workspace-write"] },
    ],
    modelsByHarness: { codex: [{ id: "gpt-5.4" }], claude: [{ id: "sonnet" }] },
  });
  assert.equal(routed.harness, "codex");
  assert.equal(routed.mode, "read-only");

  assert.throws(
    () =>
      validateAndNormalizeRoutingDecision({
        rawDecision: { action: "create_session", harness: "openclaw", mode: "standard" },
        prompt: "只读排查网络配置，不要修改任何文件",
        adapters: [{ id: "openclaw", available: true, safeModes: ["standard"] }],
      }),
    { statusCode: 415 }
  );
});

test("Assistant offline routing excludes workers without tool network isolation", () => {
  const prompt = "Fix the repository bug and rerun tests without internet access.";
  const rawDecision = { action: "create_session", harness: "claude", mode: "bypassPermissions" };
  const claude = { id: "claude", available: true, safeModes: ["default", "bypassPermissions"] };
  const codex = { id: "codex", available: true, safeModes: ["read-only", "workspace-write"] };
  const routed = validateAndNormalizeRoutingDecision({ rawDecision, prompt, adapters: [claude, codex] });
  assert.equal(routed.harness, "codex");
  assert.equal(routed.mode, "workspace-write");
  assert.equal(routed.networkAccess, false);

  assert.throws(() => validateAndNormalizeRoutingDecision({
    rawDecision, prompt, adapters: [claude, { ...codex, id: "remote--fixture--codex", remote: true }],
  }), { statusCode: 415 });
});

test("Assistant confirmation and retries preserve explicit offline tool isolation", async (t) => {
  const tmp = await fixtureDirectory(t);
  const launched = [];
  const mgr = createUnifiedAssistantManager({
    stateFile: path.join(tmp, "assistant.json"),
    getRuntimeContext: async () => ({
      adapters: [
        { id: "codex", available: true, defaultMode: "workspace-write", safeModes: ["read-only", "workspace-write", "danger-full-access"] },
        { id: "claude", available: true, defaultMode: "default", safeModes: ["default"] },
      ],
    }),
    listSessions: async () => [],
    discoverProviders: async () => ({ models: [] }),
    launchSessionTurn: async (harness, params) => {
      launched.push({ harness, mode: params.mode, networkAccess: params.networkAccess });
      if (launched.length === 1) throw new Error("Fixture worker unavailable on first attempt");
      const sessionId = "offline-fixture-" + launched.length;
      return {
        started: { sessionId, harness, runId: sessionId },
        runRecord: { status: "completed", reply: "The fixture tests now pass." },
      };
    },
  });
  mgr.updatePreferences({ autoEscalate: true });
  const { thread, turn, done } = mgr.submitUserMessage("", {
    prompt: "Fix the repository bug and run the tests offline.",
    masterModel: "builtin:heuristic", dispatchMode: "plan",
  });
  await done;
  assert.equal(turn.status, "awaiting_confirm");
  assert.deepEqual(launched, []);
  await assert.rejects(mgr.confirmTurnDispatch(thread.id, turn.id, { harness: "claude" }), { statusCode: 415 });
  await mgr.confirmTurnDispatch(thread.id, turn.id, { mode: "danger-full-access" });
  assert.equal(turn.status, "needs_review");
  assert.equal(turn.dispatches.at(-1).acceptance.verdict, "unverified");
  assert.equal(launched.length, 2, "confirmation and automatic retry each dispatch once");
  await assert.rejects(mgr.escalateTurn(thread.id, turn.id, { harness: "claude" }), { statusCode: 415 });
  await mgr.escalateTurn(thread.id, turn.id, { mode: "danger-full-access" });
  assert.deepEqual(launched, Array.from({ length: 3 }, () => ({
    harness: "codex", mode: "workspace-write", networkAccess: false,
  })));
});

test("unified assistant fixes reverifyTurn null crash, confirm/escalate cross-harness cleanup, auto-escalate recovery, verify lock, and crash-safe image delete", async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-ast-reg-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, "assistant.json");
  const imgStore = createInputImageStore(path.join(tmp, "user-images"));

  let verifierCalls = 0;
  let launchCalls = [];
  let failNextLaunch = false;
  const adapters = [
    { id: "codex", name: "Codex", available: true, supportsImageInput: true, safeModes: ["read-only", "workspace-write"] },
    { id: "claude", name: "Claude", available: true, supportsImageInput: true, safeModes: ["plan", "default", "acceptEdits"] },
  ];
  const models = {
    codex: [{ id: "gpt-5.4", efforts: ["low", "medium", "high"] }],
    claude: [{ id: "claude-opus-4-6", efforts: ["low", "medium", "high"] }],
  };

  let failRemove = false;
  const deletedThreadEvents = [];
  const mgr = createUnifiedAssistantManager({
    stateFile,
    broadcastEvent: (event) => {
      if (event.type === "assistant.thread.deleted") deletedThreadEvents.push(event.threadId);
    },
    getRuntimeContext: async () => ({ adapters, models, workspaces: [tmp] }),
    listSessions: async () => [],
    getSessionDetail: async () => ({ session: { id: "s1", status: "idle" }, messages: [] }),
    launchSessionTurn: async (harness, payload) => {
      launchCalls.push({ harness, payload });
      if (failNextLaunch) {
        failNextLaunch = false;
        const err = new Error("Original images unavailable");
        err.statusCode = 410;
        throw err;
      }
      const runId = "run_" + launchCalls.length;
      const sessionId = "ses_" + launchCalls.length;
      return {
        started: { runId, harness, sessionId, turnId: "turn_" + launchCalls.length },
        turnPromise: Promise.resolve({ sessionId, reply: "Initial worker output" }),
      };
    },
    prepareTurnImages: (images, { threadId, turnId, text, createdAtMs }) => {
      const upload = imgStore.stage(decodeInputImages(images));
      if (!upload) return [];
      upload.commit({
        harness: "assistant",
        sessionId: threadId,
        turnId,
        messageId: turnId,
        text,
        createdAtMs,
        requirePersistence: true,
      });
      return upload.display;
    },
    loadTurnImages: (refs, owner) => imgStore.loadTurnImages(refs, owner),
    removeTurnImages: (_refs, owner) => {
      if (failRemove) throw new Error("Simulated EBUSY during unlink");
      imgStore.removeSession("assistant", owner.threadId, owner.turnId);
    },
    interruptRun: async () => ({ ok: true }),
    callMasterLlm: async () => {
      verifierCalls++;
      await new Promise((r) => setTimeout(r, 40));
      return {
        modelUsed: "mock-master",
        text: JSON.stringify({ verdict: "passed", summary: "ok", unmetGaps: [], shouldEscalate: false }),
      };
    },
    discoverProviders: async () => ({
      models: [{ id: "mock-master", provider: "openai-compat", model: "mock-master" }],
      publicModels: [],
      health: { customEndpoint: { ok: true } },
    }),
  });

  // 1a. reverifyTurn on missing turnId returns 404 (not TypeError 500)
  const th = mgr.createThread({ title: "Reg test" });
  await assert.rejects(mgr.reverifyTurn(th.id, "nonexistent-turn"), { statusCode: 404 });

  // 1b. confirmTurnDispatch clears mode & networkAccess when switching harness
  const submitted = await mgr.submitUserMessage(th.id, {
    prompt: "Investigate API connectivity in repo",
    dispatchMode: "plan",
    masterModel: "builtin:heuristic",
  });
  for (let i = 0; i < 40; i++) {
    const cur = mgr.getThread(th.id).turns.at(-1);
    if (cur.status === "awaiting_confirm") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const planTurn = mgr.getThread(th.id).turns.at(-1);
  planTurn.routing.harness = "codex";
  planTurn.routing.mode = "read-only";
  planTurn.routing.networkAccess = true;

  await assert.rejects(
    mgr.confirmTurnDispatch(th.id, planTurn.id, { harness: "claude", mode: ["plan"] }),
    { statusCode: 400 }
  );
  assert.equal(planTurn.status, "awaiting_confirm");
  assert.equal(launchCalls.length, 0);
  await mgr.confirmTurnDispatch(th.id, planTurn.id, { harness: "claude" });
  assert.equal(launchCalls.at(-1).harness, "claude");
  assert.notEqual(launchCalls.at(-1).payload.mode, "read-only");
  assert.equal(launchCalls.at(-1).payload.networkAccess, undefined);

  // Wait for completion of first dispatch
  for (let i = 0; i < 60; i++) {
    const cur = mgr.getThread(th.id).turns.find((x) => x.id === planTurn.id);
    if (cur.status === "completed" || cur.status === "needs_escalation") break;
    await new Promise((r) => setTimeout(r, 25));
  }

  // 1c. escalateTurn cross-harness clears old suggested model & mode/networkAccess
  const curTurn = mgr.getThread(th.id).turns.find((x) => x.id === planTurn.id);
  curTurn.dispatches.at(-1).acceptance = {
    verdict: "failed",
    shouldEscalate: true,
    escalationPlan: { harness: "codex", model: "gpt-5.4", reasoningEffort: "high", reason: "retry" },
  };
  await assert.rejects(
    mgr.escalateTurn(th.id, curTurn.id, { harness: "claude", mode: "unknown-mode" }),
    { statusCode: 400 }
  );
  assert.equal(launchCalls.length, 1);
  await mgr.escalateTurn(th.id, curTurn.id, { harness: "claude" });
  assert.equal(launchCalls.at(-1).harness, "claude");
  assert.equal(launchCalls.at(-1).payload.model, "claude-opus-4-6");
  assert.notEqual(launchCalls.at(-1).payload.mode, "read-only");
  assert.equal(launchCalls.at(-1).payload.networkAccess, undefined);

  // 1d. Concurrent reverifyTurn deduplicates verifier call via verifyingDispatches lock
  for (let i = 0; i < 60; i++) {
    const tState = mgr.getThread(th.id).turns.find((x) => x.id === planTurn.id);
    if (tState.status === "completed" || tState.status === "needs_escalation") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const beforeCalls = verifierCalls;
  await Promise.all([mgr.reverifyTurn(th.id, planTurn.id), mgr.reverifyTurn(th.id, planTurn.id)]);
  assert.equal(verifierCalls - beforeCalls, 1);

  // 1e. Auto-escalation failure recovers turn from "dispatching" to "needs_escalation"
  const thFail = mgr.createThread({ title: "Auto-esc failure" });
  const failSub = await mgr.submitUserMessage(thFail.id, {
    prompt: "Run a test",
    dispatchMode: "plan",
    masterModel: "builtin:heuristic",
  });
  for (let i = 0; i < 40; i++) {
    if (mgr.getThread(thFail.id).turns.at(-1).status === "awaiting_confirm") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const failTurn = mgr.getThread(thFail.id).turns.at(-1);
  // Confirm and simulate worker error with auto-escalate launch failure
  mgr.updatePreferences({ autoEscalate: true });
  failNextLaunch = false;
  await mgr.confirmTurnDispatch(thFail.id, failTurn.id, { harness: "codex" });
  for (let i = 0; i < 60; i++) {
    const cur = mgr.getThread(thFail.id).turns.find((x) => x.id === failTurn.id);
    if (cur.status === "completed" || cur.status === "needs_escalation") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  // Force last dispatch to error and trigger reverify while next launch throws 410
  const lastD = mgr.getThread(thFail.id).turns.find((x) => x.id === failTurn.id).dispatches.at(-1);
  lastD.status = "error";
  lastD.errorText = "synthetic worker error";
  failNextLaunch = true;
  await mgr.reverifyTurn(thFail.id, failTurn.id);
  const afterFail = mgr.getThread(thFail.id).turns.find((x) => x.id === failTurn.id);
  assert.equal(afterFail.status, "needs_escalation");

  // 1f. Crash-safe pendingImageDeletes recovery across restart
  const thImg = mgr.createThread({ title: "Image delete recovery" });
  const imgSub = await mgr.submitUserMessage(thImg.id, {
    prompt: "Inspect screenshot",
    images: [PNG_1X1],
    dispatchMode: "plan",
    masterModel: "builtin:heuristic",
  });
  const imgUrl = imgSub.turn.images[0].url;
  const [, imgId, imgFile] = imgUrl.match(/^\/api\/media\/input\/([a-f0-9]{32})\/(.+)$/);
  assert.ok(imgStore.read(imgId, imgFile));

  // A state write failure must preserve the conversation and must not remove its attachment.
  const savedState = stateFile + ".test-save";
  fs.renameSync(stateFile, savedState);
  fs.mkdirSync(stateFile);
  try {
    assert.throws(() => mgr.deleteThread(thImg.id), { statusCode: 507 });
    assert.ok(mgr.getThread(thImg.id));
    assert.ok(imgStore.read(imgId, imgFile));
    assert.deepEqual(deletedThreadEvents, []);
  } finally {
    fs.rmdirSync(stateFile);
    fs.renameSync(savedState, stateFile);
  }

  failRemove = true;
  assert.equal(mgr.deleteThread(thImg.id), true);
  assert.equal(mgr.getThread(thImg.id), null);
  assert.deepEqual(deletedThreadEvents, [thImg.id]);
  assert.ok(imgStore.read(imgId, imgFile));
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).pendingImageDeletes, [
    { threadId: thImg.id, turnIds: [imgSub.turn.id] },
  ]);
  assert.equal(mgr.deleteThread(thImg.id), false);
  assert.deepEqual(deletedThreadEvents, [thImg.id]);

  // Simulate restart with deletion unblocked — startup drains pendingImageDeletes
  failRemove = false;
  const recovered = createUnifiedAssistantManager({
    stateFile,
    getRuntimeContext: async () => ({ adapters, models, workspaces: [tmp] }),
    removeTurnImages: (_refs, owner) => imgStore.removeSession("assistant", owner.threadId, owner.turnId),
  });
  assert.equal(recovered.getThread(thImg.id), null);
  assert.equal(imgStore.read(imgId, imgFile), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).pendingImageDeletes, []);
});

// 2. Interactions, Security, Platform, Cross-Harness, Git, Input-Images
test("interactions store locks concurrent respond and retains item if handler throws", async () => {
  const store = createInteractionStore();
  let calls = 0;
  let shouldFail = true;
  store.upsert({
    requestId: "req-1",
    harness: "codex",
    sessionId: "ses-1",
    runId: "run-1",
    kind: "approval",
    title: "Allow tool",
    onRespond: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 25));
      if (shouldFail) throw new Error("RPC temporary failure");
    },
  });

  // Concurrent call while first is in-flight gets 409
  const first = store.respond("req-1", { decision: "approve" });
  await assert.rejects(store.respond("req-1", { decision: "approve" }), { statusCode: 409 });
  await assert.rejects(first, /RPC temporary failure/);

  // Item is still present for retry
  assert.ok(store.get("req-1"));
  shouldFail = false;
  const resolved = await store.respond("req-1", { decision: "approve" });
  assert.equal(resolved.runId, "run-1");
  assert.equal(store.get("req-1"), null);
  assert.equal(calls, 2);
});

test("canUseFullAccess enforces loopback && !lan && !trustProxy or explicit opt-in", () => {
  assert.equal(canUseFullAccess({ host: "127.0.0.1" }, { env: {} }), true);
  assert.equal(canUseFullAccess({ host: "127.0.0.1", lan: true }, { env: {} }), false);
  assert.equal(canUseFullAccess({ host: "127.0.0.1", trustProxy: true }, { env: {} }), false);
  assert.equal(canUseFullAccess({ host: "0.0.0.0" }, { env: {} }), false);
  assert.equal(canUseFullAccess({ host: "127.0.0.1", demo: true }, { env: {} }), false);
  assert.equal(
    canUseFullAccess({ host: "0.0.0.0", lan: true }, { env: { HARNESS_HUB_ALLOW_FULL_ACCESS: "1" } }),
    true
  );
  assert.equal(safeSessionFilename("agent:main:dashboard:abc"), "agent%3Amain%3Adashboard%3Aabc");
  assert.equal(safeSessionFilename("ses_123"), "ses_123");
});

test("quoteCmdArg doubles trailing and pre-quote backslashes safely", () => {
  assert.equal(quoteCmdArg("C:\\my dir\\"), '"C:\\my dir\\\\"');
  assert.equal(quoteCmdArg("C:\\foo\\"), '"C:\\foo\\\\"');
  assert.equal(quoteCmdArg('say "hi"'), '"say ""hi"""');
  assert.equal(quoteCmdArg("path\\"), '"path\\\\"');
});

test("input-images accepts JPEG with trailing XMP/MPF metadata and cleans corrupted message.json dirs", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-img-reg-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Minimal JPEG header + EOI + trailing XMP trailer
  const jpegWithTrailer = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0xff, 0xd9]),
    Buffer.from("MPF_XMP_TRAILER_BYTES", "ascii"),
  ]);
  const [decoded] = decodeInputImages([
    { name: "photo.jpg", mimeType: "image/jpg", data: jpegWithTrailer.toString("base64") },
  ]);
  assert.equal(decoded.mimeType, "image/jpeg");
  assert.equal(decoded.filename, "0.jpg");

  // Corrupted message.json directory is cleaned on startup
  const corruptId = "a".repeat(32);
  const corruptDir = path.join(tmp, corruptId);
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, "message.json"), "{not-valid-json");
  createInputImageStore(tmp);
  assert.equal(fs.existsSync(corruptDir), false);

  // NATIVE_INPUT_IMAGE_PATHS exact matching for multiple steer images on same turn
  const store = createInputImageStore(tmp);
  const u1 = store.stage(decodeInputImages([PNG_1X1]));
  const u2 = store.stage(decodeInputImages([PNG_1X1]));
  u1.commit({ harness: "codex", sessionId: "s1", turnId: "t1", messageId: "steer-1", requireExactMessageMatch: true, text: "", createdAtMs: 1000 });
  u2.commit({ harness: "codex", sessionId: "s1", turnId: "t1", messageId: "steer-2", requireExactMessageMatch: true, text: "", createdAtMs: 1005 });
  const m1 = { id: "native-1", role: "user", turnId: "t1", text: "", createdAtMs: 1001, [NATIVE_INPUT_IMAGE_PATHS]: [u1.inputImages[0].filePath] };
  const m2 = { id: "native-2", role: "user", turnId: "t1", text: "", createdAtMs: 1006, [NATIVE_INPUT_IMAGE_PATHS]: [u2.inputImages[0].filePath] };
  const merged = store.merge("codex", "s1", [m1, m2], 20);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].images, u1.display);
  assert.deepEqual(merged[1].images, u2.display);
});

test("cross-harness validateRelayRequest lowercases chain with targetKey and createRelayRegistry evicts past running entries", () => {
  const res = validateRelayRequest({
    fromHarness: "Codex",
    fromSessionId: "Ses_A",
    toHarness: "Claude",
    toSessionId: "Ses_B",
    depth: 0,
    chain: [],
    activeRelays: 0,
  });
  assert.equal(res.ok, true);
  assert.equal(res.nextDepth, 1);
  assert.deepEqual(res.nextChain, ["codex:ses_a", "claude:ses_b"]);

  // Relay loop back to claude:ses_b is detected case-insensitively
  const loop = validateRelayRequest({
    fromHarness: "claude",
    fromSessionId: "ses_b",
    toHarness: "codex",
    toSessionId: "SES_A",
    depth: res.nextDepth,
    chain: res.nextChain,
    activeRelays: 0,
  });
  assert.equal(loop.ok, false);
  assert.equal(loop.code, "RELAY_LOOP_DETECTED");

  // Eviction scans past running entries so completed entries are evicted
  const reg = createRelayRegistry({ maxEntries: 2 });
  const r1 = reg.register({ runId: "r1", toHarness: "codex" }); // stays running
  const r2 = reg.register({ runId: "r2", toHarness: "claude" });
  reg.update(r2.relayId, { status: "completed", reply: "done" });
  const r3 = reg.register({ runId: "r3", toHarness: "gemini" });
  assert.equal(reg.list().length, 2);
  assert.ok(reg.get(r1.relayId));
  assert.equal(reg.get(r2.relayId), null);
  assert.ok(reg.get(r3.relayId));
});

test("workspace-git excludes tracked sensitive files (.env) from full git diff HEAD", async (t) => {
  const repo = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-git-sec-"));
  t.after(() => fsp.rm(repo, { recursive: true, force: true }));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repo,
      stdio: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" },
    });
  git(["init", "-q"]);
  await fsp.writeFile(path.join(repo, "app.js"), "console.log('v1');\n");
  await fsp.writeFile(path.join(repo, ".env"), "SECRET_TOKEN=old_secret\n");
  git(["add", "app.js", ".env"]);
  git(["commit", "-q", "-m", "initial"]);

  await fsp.writeFile(path.join(repo, "app.js"), "console.log('v2');\n");
  await fsp.writeFile(path.join(repo, ".env"), "SECRET_TOKEN=super_leaked_secret_value\n");

  const diff = await getWorkspaceDiff({ cwd: repo, allowedRoots: [repo] });
  assert.equal(diff.ok, true);
  assert.ok(diff.diff.includes("console.log('v2')"));
  assert.equal(diff.diff.includes("super_leaked_secret_value"), false);
  assert.equal(diff.diff.includes(".env"), false);
});

test("Hub routes preserve interactive slash priority and enforce the send/steer image contract", async (t) => {
  let hub;
  const tmp = await fixtureDirectory(t, () => hub?.stop());

  const capturedStarts = [];
  const capturedSteers = [];
  const interactions = createInteractionStore();
  let finishTurn;
  const adapters = {
    getAdapter: (id) =>
      id === "codex"
        ? { supportsImageInput: () => true, getDescriptor: () => ({ id: "codex", label: "Codex", remote: false }) }
        : id === "openclaw"
        ? { supportsImageInput: false, getDescriptor: () => ({ id: "openclaw", label: "OpenClaw", remote: false }) }
        : id === "copilot"
        ? { supportsImageInput: true, getDescriptor: () => ({ id: "copilot", label: "Copilot", remote: false }) }
        : null,
    async startTurn(harness, params) {
      capturedStarts.push({ harness, params });
      params.onEvent({ type: "turn.started", sessionId: "s-route", turnId: "t-route" });
      params.onEvent({
        type: "interaction.request",
        requestId: "inter-route-1",
        sessionId: "s-route",
        kind: "approval",
        title: "Confirm",
      });
      await new Promise((resolve) => {
        finishTurn = resolve;
      });
      return { sessionId: "s-route", turnId: "t-route", reply: "done" };
    },
    async steerTurn(harness, params) {
      capturedSteers.push({ harness, params });
      if (harness === "copilot") return { sessionId: params.sessionId, turnId: params.expectedTurnId, steered: true };
      return { sessionId: "s-route", turnId: "t-route" };
    },
    async interruptTurn() {
      finishTurn?.();
      return { ok: true };
    },
  };

  hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: path.join(tmp, "data"),
    memoryDir: path.join(tmp, "memory"),
    workspaces: [tmp],
    noMdns: true,
    localOnly: true,
    discovery: {},
    memory: {},
    adapters,
    interactions,
  });

  // Inline slash directive overrides UI default body.*
  const sendRes = await fetch(hub.url + "/api/sessions/codex/send", {
    method: "POST",
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify({
      prompt: "/model gpt-5.4 /readonly /effort high check code",
      model: "ui-default-model",
      mode: "workspace-write",
      reasoningEffort: "low",
      images: [PNG_1X1],
    }),
  });
  assert.equal(sendRes.status, 200);
  const sent = await sendRes.json();
  assert.equal(capturedStarts[0].params.model, "gpt-5.4");
  assert.equal(capturedStarts[0].params.mode, "read-only");
  assert.equal(capturedStarts[0].params.sandbox, "read-only");
  assert.equal(capturedStarts[0].params.reasoningEffort, "high");
  assert.equal(capturedStarts[0].params.inputImages[0].mimeType, "image/png");

  // /api/media/file cannot bypass inputImageStore to read user-images
  const [, imgId, imgFile] = sent.images[0].url.match(/^\/api\/media\/input\/([a-f0-9]{32})\/(.+)$/);
  const directPath = path.join(tmp, "data", "user-images", imgId, imgFile);
  const bypassRes = await fetch(hub.url + "/api/media/file?path=" + encodeURIComponent(directPath));
  assert.equal(bypassRes.status, 403);

  for (const endpoint of ["openclaw/send", "openclaw/s-route/steer"]) {
    const rejected = await fetch(hub.url + "/api/sessions/" + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", origin: hub.url },
      body: JSON.stringify({ expectedTurnId: "t-route", images: [PNG_1X1] }),
    });
    assert.equal(rejected.status, 415);
  }
  assert.equal(capturedStarts.length, 1);
  assert.equal(capturedSteers.length, 0);

  const steer = (body) => fetch(hub.url + "/api/sessions/codex/s-route/steer", {
    method: "POST",
    headers: { "content-type": "application/json", origin: hub.url },
    body: JSON.stringify({ expectedTurnId: "t-route", ...body }),
  });
  const steered = await steer({ images: [PNG_1X1] });
  assert.equal(steered.status, 200);
  assert.equal(capturedSteers[0].params.inputImages[0].mimeType, "image/png");
  const textSteer = await steer({ prompt: "Next step", _decodedImages: [{ name: "fixture metadata" }] });
  assert.equal(textSteer.status, 200);
  assert.equal(capturedSteers[1].params.inputImages, undefined);

  const nativeId = "531ea791-9d4c-42ea-b96a-c873cc56f0b3";
  const desktopTurn = "desktop:fixture-turn";
  const steerCopilot = (body, origin = hub.url) => fetch(hub.url + "/api/sessions/copilot/" + nativeId + "/steer", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ expectedTurnId: desktopTurn, prompt: "Use the same native turn", ...body }),
  });
  assert.equal((await steerCopilot({}, "https://example.invalid")).status, 403);
  assert.equal((await steerCopilot({ images: [PNG_1X1] })).status, 415);
  assert.equal(capturedSteers.length, 2);
  const nativeSteer = await steerCopilot({});
  assert.equal(nativeSteer.status, 200);
  assert.deepEqual(await nativeSteer.json(), { ok: true, steered: true, sessionId: nativeId, turnId: desktopTurn });
  assert.equal(capturedSteers[2].params.expectedTurnId, desktopTurn);
  assert.equal(capturedStarts.length, 1, "Copilot steering cannot launch another Hub run");

  // Orphan interaction is cleared when turn completes
  assert.equal(interactions.list().length, 1);
  finishTurn();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(interactions.list().length, 0);
});

test("Hub uses validated Assistant policy and ignores unsupported Copilot controls", async (t) => {
  let hub;
  const tmp = await fixtureDirectory(t, () => hub?.stop());
  const events = new EventEmitter();
  const codexDescriptor = { id: "codex", available: true, safeModes: ["read-only", "workspace-write"] };
  const userPrompt = "Only inspect the repository without network access. The API URL is for reference.";
  const workerPrompt = "/mode workspace-write /model alternate-fixture /effort low Inspect the fixture";
  const calls = [];
  hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: path.join(tmp, "data"),
    memoryDir: path.join(tmp, "memory"),
    workspaces: [tmp],
    codexHome: path.join(tmp, "codex"),
    copilotHome: path.join(tmp, "copilot"),
    geminiHome: path.join(tmp, "gemini"),
    openclawHome: path.join(tmp, "openclaw"),
    noMdns: true,
    discovery: { discoverAll: async () => ({ localHarnesses: [], lanPeers: [] }) },
    memory: {},
    adapters: {
      getAdapter: () => null,
      listAdapters: () => [codexDescriptor],
      listModels: async () => ({ codex: [{ id: "fixture-model", efforts: ["low", "high"] }] }),
      listSessions: async () => [],
      getSessionDetail: async () => ({ messages: [] }),
      async startTurn(harness, params) {
        calls.push(params);
        const sessionId = "fixture-" + calls.length;
        params.onEvent({ type: "turn.started", sessionId, turnId: "fixture-turn" });
        if (harness === "codex") events.emit("workerDispatched", params);
        return { sessionId, turnId: "fixture-turn", reply: "Fixture inspected." };
      },
    },
    discoverMasterProviders: async () => ({
      models: [{ id: "fixture-master", provider: "openai-compat", model: "fixture-master" }],
      publicModels: [],
      health: { customEndpoint: { ok: true } },
    }),
    callMasterLlm: async () => ({
      modelUsed: "fixture-master",
      text: JSON.stringify({
        action: "create_session", harness: "codex", mode: "read-only", model: "fixture-model",
        reasoningEffort: "high", promptToWorker: workerPrompt,
      }),
    }),
  });
  const post = (endpoint, body) => fetch(hub.url + endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  for (const harness of ["copilot", "remote--fixture--copilot"]) {
    for (const options of [{ prompt: "/fleet Inspect" }, { prompt: "Inspect", copilotMode: "fleet" }]) {
      const response = await post("/api/sessions/" + harness + "/send", {
        ...options, mode: "read-only", _decodedImages: [{ name: "fixture metadata" }],
      });
      assert.equal(response.status, 200);
      assert.equal(calls.at(-1).mode, "read-only");
      assert.equal(calls.at(-1).copilotMode, undefined);
      assert.equal(calls.at(-1).inputImages, undefined);
    }
  }
  const interactive = await post("/api/sessions/copilot/send", { prompt: "/readonly Inspect", mode: "sandbox" });
  assert.equal(interactive.status, 200);
  assert.equal(calls.at(-1).mode, "read-only");

  for (const harness of ["codex", "remote--fixture--codex"]) {
    for (const [prefix, mode, collaborationMode] of [
      ["/plan", "read-only", "plan"],
      ["/default", "read-only", "default"],
      ["/mode read-only /plan", undefined, "plan"],
    ]) {
      const response = await post("/api/sessions/" + harness + "/send", {
        prompt: prefix + " Inspect", mode,
      });
      assert.equal(response.status, 200);
      assert.equal(calls.at(-1).prompt, "Inspect");
      assert.equal(calls.at(-1).mode, "read-only");
      assert.equal(calls.at(-1).collaborationMode, collaborationMode);
    }
  }

  const signal = AbortSignal.timeout(5000);
  const terminal = (async () => {
    for await (const { filename } of fsp.watch(hub.config.dataDir, { signal })) {
      if (filename !== path.basename(hub.config.assistantFile)) continue;
      const { threads } = JSON.parse(await fsp.readFile(hub.config.assistantFile, "utf8"));
      if (threads[0]?.turns[0]?.status === "completed") return;
    }
  })();
  const [[worker], response] = await Promise.all([
    once(events, "workerDispatched", { signal }),
    post("/api/assistant/threads/new/messages", {
      prompt: userPrompt,
      masterModel: "fixture-master",
      dispatchMode: "auto",
    }),
    terminal,
  ]);
  assert.equal(response.status, 200);
  assert.equal(worker.mode, "read-only");
  assert.equal(worker.model, "fixture-model");
  assert.equal(worker.reasoningEffort, "high");
  assert.equal(worker.networkAccess, false);
  assert.equal(worker.prompt, userPrompt);
});

test("Hub node forwarding retains structured mode without reinterpreting forwarded text", async (t) => {
  let node;
  const tmp = await fixtureDirectory(t, () => node?.stop());
  let received;
  node = await createHubServer({
    host: "127.0.0.1", port: 0, mode: "node", noMdns: true,
    dataDir: path.join(tmp, "data"), workspaces: [tmp],
    discovery: {}, memory: {},
    adapters: {
      async startTurn(_harness, params) {
        received = params;
        return { sessionId: "fixture-node", turnId: "fixture-turn", reply: "ok" };
      },
    },
  });
  const prompt = "/mode workspace-write Inspect the fixture";
  const response = await fetch(node.url + "/api/node/sessions/codex/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt, mode: "read-only" }),
  });
  assert.equal(response.status, 200);
  assert.equal(received.prompt, prompt);
  assert.equal(received.mode, "read-only");
});

// 3. Adapter regressions
test("gemini adapter requires advertised plan approval and sandbox for read-only mode", async (t) => {
  const tmp = await fixtureDirectory(t);
  const bin = path.join(tmp, "gemini-mock.cjs");
  const helpFile = path.join(tmp, "help.txt");
  const argsFile = path.join(tmp, "args.json");
  await fsp.writeFile(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--help")) { process.stdout.write(fs.readFileSync(${JSON.stringify(helpFile)})); process.exit(0); }
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
console.log(JSON.stringify({ type: "init", session_id: "01234567-89ab-4cde-8123-456789abcdef" }));
console.log(JSON.stringify({ type: "message", role: "assistant", content: "ok" }));
console.log(JSON.stringify({ type: "result", status: "success" }));
`,
    { mode: 0o700 }
  );
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
  });

  const posixAdapter = () => createGeminiAdapter({
    config: { dataDir: tmp, geminiBin: bin, allowedRoots: [tmp], platform: "darwin" },
  });
  for (const help of [
    "  --sandbox\n  --approval-mode <mode>\n",
    '  --approval-mode  [choices: "default", "yolo"]\n  --other  [choices: "plan"]\n',
  ]) {
    await fsp.writeFile(helpFile, help);
    await assert.rejects(posixAdapter().startTurn({ cwd: tmp, prompt: "Inspect", mode: "read-only" }), {
      statusCode: 403, message: /verifiable --approval-mode plan support/,
    });
    await assert.rejects(fsp.access(argsFile), { code: "ENOENT" });
  }
  await fsp.writeFile(helpFile, '  --sandbox\n  --approval-mode  Set approval mode\n       [choices: "default", "auto_edit",\n                  "plan", "yolo"]\n');
  await posixAdapter().startTurn({ cwd: tmp, prompt: "Inspect", mode: "read-only" });
  const args = JSON.parse(await fsp.readFile(argsFile, "utf8"));
  assert.ok(args.includes("--sandbox"));
  assert.equal(args[args.indexOf("--approval-mode") + 1], "plan");

  const winAdapter = createGeminiAdapter({
    config: { dataDir: tmp, geminiBin: bin, allowedRoots: [tmp], platform: "win32" },
  });
  await assert.rejects(winAdapter.startTurn({ cwd: tmp, prompt: "Inspect", mode: "read-only" }), {
    statusCode: 403,
  });
});

test("copilot adapter deduplicates assistant.message, drops reasoning, and gates full mode", async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-cp-reg-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, "copilot-mock");
  await fsp.writeFile(
    bin,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("  --sandbox"); process.exit(0); }
console.log(JSON.stringify({ type: "assistant.reasoning_delta", data: { deltaContent: "SECRET_THOUGHT" } }));
console.log(JSON.stringify({ type: "assistant.message_delta", data: { deltaContent: "Hello " } }));
console.log(JSON.stringify({ type: "assistant.message_delta", data: { deltaContent: "world" } }));
console.log(JSON.stringify({ type: "assistant.message", data: { content: "Hello world" } }));
`,
    { mode: 0o700 }
  );

  const local = createCopilotAdapter({ config: { stateDir: tmp, copilotBin: bin, host: "127.0.0.1" } });
  const res = await local.startTurn({ cwd: tmp, prompt: "Hi" });
  assert.equal(res.reply, "Hello world");

  const lan = createCopilotAdapter({ config: { stateDir: tmp, copilotBin: bin, host: "127.0.0.1", trustProxy: true } });
  assert.equal(lan.getDescriptor().safeModes.includes("full"), false);
  await assert.rejects(lan.startTurn({ cwd: tmp, prompt: "Hi", mode: "full" }), { statusCode: 403 });
});

test("codex CLI filters non-agent items, forwards OPENAI_API_KEY, and App Server fixes timestamps, sessionId interrupt, archiveThread, collaborationMode", async (t) => {
  const tmp = await fixtureDirectory(t);
  const bin = path.join(tmp, "codex-mock.cjs");
  const envOut = path.join(tmp, "env.json");
  await fsp.writeFile(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ key: process.env.OPENAI_API_KEY || "", args: process.argv.slice(2) }));
console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-1" }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "HIDDEN_REASONING" } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", text: "ls -la" } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Clean answer" } }));
`,
    { mode: 0o700 }
  );
  const cliAdapter = createCodexAdapter({
    config: { codexBin: bin, codexHome: tmp, dataDir: tmp, allowedRoots: [tmp], openaiApiKey: "test-openai-key" },
  });
  const cliRes = await cliAdapter.startTurn({ cwd: tmp, prompt: "Check", mode: "workspace-write", networkAccess: false });
  assert.equal(cliRes.reply, "Clean answer");
  const cliOptions = JSON.parse(await fsp.readFile(envOut, "utf8"));
  assert.equal(cliOptions.key, "test-openai-key");
  assert.ok(cliOptions.args.includes("sandbox_workspace_write.network_access=false"));

  // App Server: distinct timestamps, sessionId interrupt, archiveThread, collaborationMode
  const calls = [];
  let finishTurn;
  const thread = {
    id: "thr-app-1",
    cwd: tmp,
    status: { type: "idle" },
    createdAt: 1700000000,
    updatedAt: 1700000100,
    turns: [
      {
        id: "turn-1",
        status: "completed",
        items: [
          { id: "m1", type: "userMessage", content: [{ type: "text", text: "hi" }] },
          { id: "m2", type: "agentMessage", text: "hello" },
        ],
      },
    ],
  };
  const appServer = createCodexAppServer({
    config: { allowedRoots: [tmp] },
    resolveNativeId: async (id) => id,
    readArchived: async () => false,
    connectClient: async (_cfg, listener) => ({
      async call(method, params) {
        calls.push({ method, params });
        if (method === "thread/read") return { thread: structuredClone(thread) };
        if (method === "thread/resume") return { thread: structuredClone(thread), model: "gpt-5.4", reasoningEffort: "medium" };
        if (method === "turn/start") {
          finishTurn = () => listener("turn/completed", { threadId: thread.id, turn: { id: "turn-2", status: "interrupted", items: [] } });
          return { turn: { id: "turn-2", status: "inProgress", items: [] } };
        }
        if (method === "turn/interrupt") {
          finishTurn?.();
          return {};
        }
        if (method === "thread/archive") return {};
        return {};
      },
      close() {},
      unexpectedClose: new Promise(() => {}),
    }),
  });

  const detail = await appServer.getSessionDetail("thr-app-1");
  assert.equal(detail.messages.length, 2);
  assert.ok(detail.messages[1].createdAtMs > detail.messages[0].createdAtMs);

  const events = new EventEmitter();
  const started = once(events, "started");
  const pending = appServer.startTurn({
    sessionId: "thr-app-1",
    cwd: tmp,
    prompt: "Plan it",
    collaborationMode: "plan",
    reasoningEffort: "high",
    onEvent: (e) => { if (e.type === "turn.started") events.emit("started", e); },
  });
  await started;
  const turnCall = calls.find((c) => c.method === "turn/start").params;
  assert.deepEqual(turnCall.collaborationMode, {
    mode: "plan",
    settings: { model: "gpt-5.4", reasoning_effort: "high", developer_instructions: null },
  });
  assert.equal(turnCall.model, "gpt-5.4");
  const intRes = await appServer.interruptTurn({ sessionId: "thr-app-1" });
  assert.equal(intRes.ok, true);
  await pending;

  const archRes = await appServer.archiveThread("thr-app-1");
  assert.equal(archRes.ok, true);
  assert.ok(calls.some((c) => c.method === "thread/archive"));
});

test("claude adapter maps default->manual via --help probe, gates bypassPermissions, joins blocks with \\n\\n, forwards ANTHROPIC_API_KEY", async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-cl-reg-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, "claude-mock");
  const outMeta = path.join(tmp, "meta.json");
  await fsp.writeFile(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log('  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(outMeta)}, JSON.stringify({ args, key: process.env.ANTHROPIC_API_KEY || "" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Block one." }] } }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Block two." }] } }));
console.log(JSON.stringify({ type: "result", result: "Block one.\\n\\nBlock two." }));
`,
    { mode: 0o700 }
  );

  const local = createClaudeAdapter({
    config: { stateDir: tmp, claudeHome: tmp, claudeBin: bin, anthropicApiKey: "test-anth-key" },
  });
  const res = await local.startTurn({ cwd: tmp, prompt: "Hello" });
  assert.equal(res.reply, "Block one.\n\nBlock two.");
  const meta = JSON.parse(await fsp.readFile(outMeta, "utf8"));
  assert.equal(meta.args[meta.args.indexOf("--permission-mode") + 1], "manual");
  assert.equal(meta.key, "test-anth-key");

  const proxied = createClaudeAdapter({
    config: { stateDir: tmp, claudeHome: tmp, claudeBin: bin, host: "127.0.0.1", trustProxy: true },
  });
  assert.equal(proxied.getDescriptor().safeModes.includes("bypassPermissions"), false);
  await assert.rejects(proxied.startTurn({ cwd: tmp, prompt: "Hello", mode: "bypassPermissions" }), {
    statusCode: 403,
  });
});

test("antigravity adapter emits turn.completed, unwraps prompts, keeps idle cache, handles permission & native cancel", async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-agy-reg-"));
  const home = path.join(tmp, "desktop");
  const daemon = path.join(home, "daemon");
  const sid = "agy-conv-1";
  const logs = path.join(home, "brain", sid, ".system_generated", "logs");
  await Promise.all([daemon, logs].map((d) => fsp.mkdir(d, { recursive: true })));
  let runState = "RUN_STATE_IDLE";
  const rpcCalls = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const rpc = req.url.split("/").at(-1);
    rpcCalls.push({ rpc, body });
    let out = {};
    if (rpc === "CreateConversation") out = { conversation: { id: sid } };
    else if (rpc === "GetConversation") out = { id: sid, state: { runState } };
    else if (rpc === "GetAllCascadeTrajectories") out = { trajectorySummaries: {} };
    else if (rpc === "GetUserStatus") out = { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    else if (rpc === "UpdateConversationAnnotations") out = {};
    else if (rpc === "SendUserCascadeMessage") { runState = "RUN_STATE_RUNNING"; out = {}; }
    else if (rpc === "CancelCascadeInvocation") { runState = "RUN_STATE_IDLE"; out = {}; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  await fsp.writeFile(path.join(daemon, "hub_reg.json"), JSON.stringify({ pid: process.pid, httpPort: srv.address().port, csrfToken: "tok" }));
  t.after(async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  const adapter = createAntigravityAdapter({
    config: { antigravityHome: home, antigravityProjectsDir: tmp, host: "127.0.0.1" },
    wait: () => new Promise((r) => setTimeout(r, 15)),
    watchMs: 2000,
  });

  const events = [];
  const run = adapter.startTurn({
    prompt: "Solve task",
    agyPermission: "request_review",
    onEvent: (e) => events.push(e),
  });
  await new Promise((r) => setTimeout(r, 30));
  await fsp.writeFile(
    path.join(logs, "transcript.jsonl"),
    [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nSolve task\n</USER_REQUEST>", status: "DONE" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Solved cleanly", status: "DONE" },
    ].map((x) => JSON.stringify(x) + "\n").join("")
  );
  runState = "RUN_STATE_IDLE";
  const result = await run;
  assert.equal(result.reply, "Solved cleanly");
  assert.ok(events.some((e) => e.type === "turn.completed" && e.reply === "Solved cleanly"));
  assert.ok(
    rpcCalls.some(
      (c) =>
        c.rpc === "UpdateConversationAnnotations" &&
        c.body.annotations?.permissionPreset === "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"
    )
  );
  // Session remains in local cache as idle instead of deleted
  const listed = await adapter.listSessions();
  assert.equal(listed.find((s) => s.id === sid)?.status, "idle");

  // Non-loopback blocks turbo
  const lanAgy = createAntigravityAdapter({
    config: { antigravityHome: home, antigravityProjectsDir: tmp, host: "0.0.0.0" },
  });
  assert.equal(lanAgy.getDescriptor().safeModes.includes("turbo"), false);
  await assert.rejects(lanAgy.startTurn({ prompt: "Fast", mode: "turbo" }), { statusCode: 403 });
});

test("openclaw adapter reports stdout overflow, refuses unsupported permission modes, and preserves --model on resume", async (t) => {
  const tmp = await fixtureDirectory(t);
  const bin = path.join(tmp, "oc-mock.cjs");
  const argsLog = path.join(tmp, "args.jsonl");
  await fsp.writeFile(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("  --session-key <key>"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
const reply = args.includes("Large result") ? "é".repeat(256 * 1024) : "ok";
process.stdout.write(JSON.stringify({ reply }) + "\\n");
`,
    { mode: 0o700 }
  );

  const adapter = createOpenClawAdapter({ config: { stateDir: tmp, openclawHome: tmp, openclawBin: bin } });
  assert.deepEqual(adapter.getDescriptor().safeModes, ["standard"]);
  for (const mode of ["read-only", "sandbox"]) {
    await assert.rejects(adapter.startTurn({ cwd: tmp, prompt: "Inspect", mode }), { statusCode: 415 });
  }
  await assert.rejects(fsp.stat(argsLog), { code: "ENOENT" });

  const first = await adapter.startTurn({ cwd: tmp, prompt: "First", mode: "standard", model: "openai/gpt-5.4" });
  assert.equal(first.reply, "ok");
  await adapter.startTurn({ sessionId: first.sessionId, cwd: tmp, prompt: "Second", mode: "default" });
  const calls = (await fsp.readFile(argsLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls[1][calls[1].indexOf("--model") + 1], "openai/gpt-5.4");
  const events = [];
  await assert.rejects(adapter.startTurn({
    cwd: tmp, prompt: "Large result", onEvent: (event) => events.push(event),
  }), /output exceeded the 512 KiB limit/);
  const failed = events.find((event) => event.type === "turn.error");
  assert.match(failed.error, /no reply was saved/);
  assert.ok(!events.some((event) => ["message.delta", "turn.completed"].includes(event.type)));
  const detail = await adapter.getSessionDetail(failed.sessionId);
  assert.equal(detail.session.status, "error");
  assert.equal(detail.messages.at(-1).status, "error");
  assert.equal(detail.messages.at(-1).text, failed.error);
});

test("ollama adapter locks concurrent session turns and preserves model on resume", async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-ol-reg-"));
  let releaseFirst;
  const reqModels = [];
  const srv = http.createServer(async (req, res) => {
    if (req.url === "/api/tags") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ models: [{ name: "default-other:latest" }, { name: "pinned-model:latest" }] })
      );
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    reqModels.push(body.model);
    if (reqModels.length === 1) {
      await new Promise((r) => { releaseFirst = r; });
    }
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end(JSON.stringify({ message: { content: "ok" }, done: true }) + "\n");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    releaseFirst?.();
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  const adapter = createOllamaAdapter({
    config: { stateDir: tmp, ollamaUrl: `http://127.0.0.1:${srv.address().port}` },
  });
  const firstRun = adapter.startTurn({ sessionId: "ol-1", prompt: "Hi", model: "pinned-model:latest" });
  await new Promise((r) => setTimeout(r, 30));
  await assert.rejects(adapter.startTurn({ sessionId: "ol-1", prompt: "Overlap" }), { statusCode: 409 });
  releaseFirst();
  await firstRun;

  // Resume without passing model must keep pinned-model:latest (not drift to default-other:latest)
  await adapter.startTurn({ sessionId: "ol-1", prompt: "Follow up" });
  assert.deepEqual(reqModels, ["pinned-model:latest", "pinned-model:latest"]);
});

test("remote-node adapter rejects with 504 on timeout and supports sessionId interrupt", async (t) => {
  const interrupted = [];
  const srv = http.createServer((req, res) => {
    if (req.url === "/api/node/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": keepalive\n\n");
      return;
    }
    if (req.url.endsWith("/send")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ ok: true, runId: "remote-r1", sessionId: "remote-s1", turnId: "remote-t1" })
      );
      return;
    }
    if (req.url.includes("/interrupt")) {
      interrupted.push(req.url);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  });
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const discovery = {
    getLanNodeSecret: () => ({ baseUrl, name: "Peer", token: "" }),
    getConnectedNodes: () => [{ nodeId: "peer1", name: "Peer", online: true }],
  };
  const adapter = createRemoteNodeAdapter({
    node: { nodeId: "peer1", name: "Peer", online: true },
    remoteHarness: "codex",
    discovery,
    turnTimeoutMs: 150,
  });

  const events = [];
  const turn = adapter.startTurn({
    sessionId: "remote-s1",
    prompt: "Hang test",
    onEvent: (e) => events.push(e),
  });
  await new Promise((r) => setTimeout(r, 40));
  const intRes = await adapter.interruptTurn({ sessionId: "remote-s1" });
  assert.equal(intRes.ok, true);
  assert.ok(interrupted[0].includes("remote-r1"));
  await assert.rejects(turn, { statusCode: 504 });
  assert.ok(events.some((e) => e.type === "turn.error"));
});

// 4. Template & README fixes
test("nginx template includes /api/node/sessions/:h/send in 17m upload block and README.zh-CN reflects 5 tabs", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const nginx = await fsp.readFile(path.join(root, "deploy", "nginx.conf.template"), "utf8");
  assert.ok(nginx.includes("node/sessions/[^/]+/send"));
  const zhReadme = await fsp.readFile(path.join(root, "README.zh-CN.md"), "utf8");
  assert.ok(zhReadme.includes("五标签页"));
  assert.equal(zhReadme.includes("四标签页"), false);
});

// 5. Azure monthly credit calculation reserves cloud server (VM) expenditure
test("summarizeAzureUsageDetails reserves VM expenditure from monthly Azure credit before computing model budget", async () => {
  const { summarizeAzureUsageDetails, readUnbilledLocalAstraUsage } = await import("../server/lib/subscriptions.mjs");
  const nowMs = Date.parse("2026-12-19T00:00:00Z");

  // Auto-detects 2 distinct Compute resource groups => $70/cycle VM reserve out of $150
  const twoVm = summarizeAzureUsageDetails(
    [
      { properties: { cost: 9.5, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "vm-east-rg", consumedService: "Microsoft.Compute" } },
      { properties: { cost: 9.71, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "vm-south-rg", consumedService: "Microsoft.Compute" } },
      { properties: { cost: 7.21, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "ai-foundry-rg", consumedService: "Microsoft.CognitiveServices" } },
    ],
    { periodStart: "2026-12-08", periodEnd: "2027-01-07", subscriptionName: "Visual Studio Enterprise Subscription", nowMs }
  );
  assert.equal(twoVm.monthlyCreditUsd, 150);
  assert.equal(twoVm.usedUsd, 26.42);
  assert.equal(twoVm.infraUsedUsd, 19.21);
  assert.equal(twoVm.aiUsedUsd, 7.21);
  assert.equal(twoVm.grossRemainingUsd, 123.58);
  assert.equal(twoVm.reservedVmCount, 2);
  assert.equal(twoVm.vmCycleReserveUsd, 70);
  assert.equal(twoVm.vmRemainingReserveUsd, 50.79);
  assert.equal(twoVm.modelCycleBudgetUsd, 80);
  assert.equal(twoVm.remainingUsd, 72.79);

  // Exhausting the $80 model pool drops remainingUsd to 0 while keeping $50.79 protected for VMs
  const exhaustedModel = summarizeAzureUsageDetails(
    [
      { properties: { cost: 19.21, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "vm-east-rg", consumedService: "Microsoft.Compute" } },
      { properties: { cost: 85.0, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "ai-foundry-rg", consumedService: "Microsoft.CognitiveServices" } },
    ],
    { periodStart: "2026-12-08", periodEnd: "2027-01-07", reservedVmCount: 2, nowMs }
  );
  assert.equal(exhaustedModel.grossRemainingUsd, 45.79);
  assert.equal(exhaustedModel.vmRemainingReserveUsd, 50.79);
  assert.equal(exhaustedModel.remainingUsd, 0);
  assert.equal(exhaustedModel.remainingPct, 0);

  // AI-only subscription without VMs retains full $150 pool
  const aiOnly = summarizeAzureUsageDetails(
    [{ properties: { cost: 10, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "ai-foundry-rg", consumedService: "Microsoft.CognitiveServices" } }],
    { periodStart: "2026-12-08", periodEnd: "2027-01-07", nowMs }
  );
  assert.equal(aiOnly.reservedVmCount, 0);
  assert.equal(aiOnly.vmCycleReserveUsd, 0);
  assert.equal(aiOnly.remainingUsd, 140);
  assert.deepEqual(twoVm.billedAiByDay, { "2026-12-18": 7.21 });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-azure-audit-"));
  try {
    const auditFile = path.join(tmpDir, "requests.jsonl");
    fs.writeFileSync(
      auditFile,
      [
        JSON.stringify({
          ts: "2026-12-07T22:00:00.000Z",
          status: 200,
          routedPool: "primary",
          actualInputTokens: 500_000,
          cachedTokens: 0,
          actualOutputTokens: 0,
        }),
        JSON.stringify({
          ts: "2026-12-17T10:00:00.000Z",
          status: 200,
          routedPool: "primary",
          actualInputTokens: 200_000,
          cachedTokens: 190_000,
          actualOutputTokens: 5_000,
        }),
        JSON.stringify({
          ts: "2026-12-18T15:00:00.000Z",
          status: 200,
          routedPool: "primary",
          actualInputTokens: 1_000_000,
          cachedTokens: 0,
          actualOutputTokens: 0,
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const unbilled = readUnbilledLocalAstraUsage({
      latestUsageDate: "2026-12-28",
      periodStart: "2026-12-08",
      billedAiByDay: { "2026-12-17": 0.1 },
      auditPathOverride: auditFile,
      nowMs: Date.parse("2026-12-29T12:00:00.000Z"),
    });
    assert.equal(unbilled.cutoffIso, "2026-12-08T00:00:00.000Z");
    assert.equal(unbilled.reqCount, 2);
    assert.equal(unbilled.estUsd, 10.28);

    // Partial-day elapsedDays + non-Foundry (Bing / Web IQ) exclusion + Azure Monitor max merge
    const partialSum = summarizeAzureUsageDetails(
      [
        { properties: { cost: 18.0, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-17", resourceGroup: "vm-east-rg", consumedService: "Microsoft.Compute", product: "Virtual Machines Basv2 Series - B2ats v2", quantity: 24 } },
        { properties: { cost: 1.21, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-18", resourceGroup: "vm-east-rg", consumedService: "Microsoft.Network", product: "IP Addresses - Standard IPv4 Static Public IP", quantity: 12 } },
        { properties: { cost: 0.028, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-17", resourceGroup: "ai-foundry-rg", consumedService: "microsoft.cognitiveservices", product: "Microsoft Web IQ - Transactions" } },
        { properties: { cost: 6.3554, billingCurrency: "USD", offerId: "MS-AZR-0063P", date: "2026-12-13", resourceGroup: "ai-foundry-rg", consumedService: "Microsoft.CognitiveServices", product: "Azure OpenAI GPT6 - 6.2-astra" } },
      ],
      { periodStart: "2026-12-08", periodEnd: "2027-01-07", subscriptionName: "Visual Studio Enterprise Subscription", nowMs }
    );
    assert.equal(partialSum.elapsedDays, 10.5);
    assert.deepEqual(partialSum.billedAiByDay, { "2026-12-13": 6.3554, "2026-12-17": 0.028 });
    assert.deepEqual(partialSum.billedFoundryAiByDay, { "2026-12-13": 6.3554 });
    assert.ok(partialSum.projectedInfraCycleUsd > 56.5 && partialSum.projectedInfraCycleUsd < 57.0);

    const mergedUnbilled = readUnbilledLocalAstraUsage({
      latestUsageDate: "2026-12-18",
      periodStart: "2026-12-08",
      periodEnd: "2027-01-07",
      billedAiByDay: partialSum.billedAiByDay,
      billedFoundryAiByDay: partialSum.billedFoundryAiByDay,
      monitorAiByDay: { "2026-12-16": 19.74, "2026-12-17": 65.81 },
      auditPathOverride: auditFile,
      nowMs: Date.parse("2026-12-29T12:00:00.000Z"),
    });
    assert.equal(mergedUnbilled.unbilledSource, "audit+azure_monitor");
    assert.equal(mergedUnbilled.estUsd, 95.55);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stripSensitiveDiffSections handles spaces, quotes, renames, binary headers, and fails closed", () => {
  const diff = [
    'diff --git "a/dir with space/.env" "b/dir with space/.env"',
    "--- \"a/dir with space/.env\"",
    "+++ \"b/dir with space/.env\"",
    "@@ -1 +1 @@",
    "+SECRET=1",
    "diff --git a/old.txt b/new.txt",
    "rename from old.txt",
    "rename to config/id_rsa",
    "diff --git a/weird header line",
    "@@ -1 +1 @@",
    "+UNPARSEABLE=1",
    "diff --git a/safe file.txt b/safe file.txt",
    "--- a/safe file.txt",
    "+++ b/safe file.txt",
    "@@ -1 +1 @@",
    "+ok=1",
    "",
  ].join("\n");
  const filtered = stripSensitiveDiffSections(diff);
  assert.doesNotMatch(filtered, /SECRET=1/);
  assert.doesNotMatch(filtered, /id_rsa/);
  assert.doesNotMatch(filtered, /UNPARSEABLE=1/);
  assert.match(filtered, /safe file\.txt/);
  assert.match(filtered, /\+ok=1/);
});

test("mergeTranscriptMessages keeps distinct IDs within 5s and parseBrowserEvalResult blocks symlink escape", () => {
  const merged = mergeTranscriptMessages(
    [{ id: "u-1", role: "user", text: "yes", createdAtMs: 1000 }],
    [{ id: "u-2", role: "user", text: "yes", createdAtMs: 2500 }]
  );
  assert.equal(merged.length, 2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hh-tr-"));
  try {
    const allowed = path.join(tmp, "allowed");
    const outside = path.join(tmp, "outside.json");
    fs.mkdirSync(allowed);
    fs.writeFileSync(outside, JSON.stringify({ secret: true }));
    fs.symlinkSync(outside, path.join(allowed, "link.json"));
    const parsed = parseBrowserEvalResult(
      { structuredContent: { path: path.join(allowed, "link.json") } },
      { allowedDir: allowed }
    );
    assert.equal(parsed, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hub-ask rejects missing flag values", () => {
  const bin = path.resolve("bin/hub-ask.mjs");
  assert.throws(() => {
    execFileSync(process.execPath, [bin, "list", "--limit"], { encoding: "utf8", stdio: "pipe" });
  }, /Missing value for flag --limit/);
});

test("markInteractionResolved resumes waiting_input relay records", () => {
  const reg = createRelayRegistry();
  const rec = reg.register({ runId: "r-1", toHarness: "codex", toSessionId: "s-1" });
  reg.markWaitingInput(rec.runId, { interaction: { requestId: "iq-1" } });
  assert.equal(reg.get(rec.runId).status, "waiting_input");
  const resumed = reg.markInteractionResolved(rec.runId);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.pendingInteraction, null);
});
