import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { dispatchDesktopInteraction, hasDesktopSteerEndpoint } from "../bin/copilot-desktop-steer.mjs";
import { createCopilotAdapter } from "../server/adapters/copilot.mjs";

const sessionId = "28d12acc-b6cc-41af-a1dd-2d5a1185acd2";

test("Desktop extension admits immediate sends only for the matching activity", async (t) => {
  const root = await fs.mkdtemp("/tmp/hhs-");
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const packageDir = path.join(root, "node_modules", "@microsoft", "copilot-sdk");
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(path.join(packageDir, "package.json"),
    JSON.stringify({ type: "module", exports: { "./extension": "./index.js" } }));
  await fs.writeFile(path.join(packageDir, "index.js"), `
    import { appendFileSync } from "node:fs";
    export async function joinSession() {
      let listener;
      const forms = [{ requestId: "native-form", request: {
        mode: "form", message: "Synthetic form", requestedSchema: {
          type: "object", properties: { choice: { type: "string", enum: ["A", "B"] } }, required: ["choice"]
        }
      } }];
      const questions = [{ requestId: "native-question", request: { question: "Synthetic question", choices: ["A", "B"] } }];
      return {
        sessionId: ${JSON.stringify(sessionId)},
        rpc: { ui: {
          async snapshot() { return { pendingElicitationRequests: forms, pendingUserInputRequests: questions }; },
          async handlePendingElicitation({ requestId, result }) {
            if (requestId !== forms[0]?.requestId || result.content?.choice !== "B") return { success: false };
            forms.shift();
            return { success: true };
          },
          async handlePendingUserInput({ requestId, response }) {
            if (requestId !== questions[0]?.requestId || response.answer !== "A" || response.wasFreeform !== false) {
              return { success: false };
            }
            questions.shift();
            return { success: true };
          }
        } },
        on(handler) {
          listener = handler;
          const receive = (event) => {
            handler(event);
            process.send("event");
          };
          process.on("message", receive);
          return () => process.off("message", receive);
        },
        async send(args) {
          appendFileSync(process.env.TEST_NATIVE_MESSAGES, JSON.stringify(args) + "\\n");
          if (["queued steering", "confirmed steering"].includes(args.prompt)) {
            listener({ type: "user.message", data: { clientTurnId: args.clientTurnId, delivery: args.prompt === "queued steering" ? "queued" : "steering" } });
          }
          return "native-message-id";
        },
      };
    }
  `);
  const extension = path.join(root, "extension.mjs");
  await fs.copyFile(new URL("../bin/copilot-desktop-extension.mjs", import.meta.url), extension);
  const messages = path.join(root, "native-messages.json");
  const env = { ...process.env, COPILOT_HOME: root, TEST_NATIVE_MESSAGES: messages };
  await fs.writeFile(messages, "");
  const runtime = spawn(process.execPath, ["--input-type=module", "-e", `
    await import("./extension.mjs");
    process.send("ready");
  `], { cwd: root, env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => runtime.kill());
  const [ready] = await once(runtime, "message");
  assert.equal(ready, "ready");

  const db = new DatabaseSync(path.join(root, "data.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, is_running INT, was_interrupted INT, updated_at TEXT)");
  db.prepare("INSERT INTO sessions VALUES (?, 1, 0, ?)").run(sessionId, new Date().toISOString());

  const interactionEvents = [];
  const adapter = createCopilotAdapter({
    config: { copilotHome: root, stateDir: path.join(root, "hub-state") },
    interactions: { emit: (event) => interactionEvents.push(event) },
  });
  t.after(() => adapter.stopObserver());

  const helper = fileURLToPath(new URL("../bin/copilot-desktop-steer.mjs", import.meta.url));
  const send = (target, turn, prompt = "steer this message") => new Promise((resolve, reject) => {
    const processCall = execFile(process.execPath, [helper, "--send", target, turn], { env, timeout: 5000 },
      (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    processCall.stdin.end(prompt);
  });
  assert.equal((await send(sessionId, "desktop:idle")).code, "COPILOT_DESKTOP_TURN_CHANGED");
  assert.equal((await send("d384329a-be87-4a43-9a7c-99fa12941b40", "desktop:idle")).statusCode, 503);
  const emit = async (event) => {
    const confirmation = once(runtime, "message");
    runtime.send(event);
    const [status] = await confirmation;
    assert.equal(status, "event");
  };
  const interactions = (operation, rest = {}) =>
    dispatchDesktopInteraction({ sessionId, copilotHome: root, operation, ...rest });
  await emit({ type: "assistant.turn_start", data: { interactionId: "native-turn" } });
  assert.equal((await send(sessionId, "desktop:stale-turn")).code, "COPILOT_DESKTOP_TURN_CHANGED");
  assert.equal((await interactions("status")).canSteer, true);
  assert.deepEqual(await send(sessionId, "desktop:native-turn"), { ok: true, messageId: "native-message-id", delivery: "pending" });
  assert.deepEqual(await send(sessionId, "desktop:native-turn", "queued steering"), { ok: true, messageId: "native-message-id", delivery: "queued" });
  assert.deepEqual(await send(sessionId, "desktop:native-turn", "confirmed steering"), { ok: true, messageId: "native-message-id", delivery: "steering" });
  await emit({ type: "session.fusion_resolved", data: { syntheticModel: "hydrafusion" } });
  assert.equal((await interactions("status")).canSteer, false);
  assert.equal((await send(sessionId, "desktop:native-turn")).code, "COPILOT_DESKTOP_STEER_REQUIRES_QUEUE");
  await emit({ type: "session.fusion_completed" });
  assert.equal((await interactions("status")).canSteer, true);
  await emit({ type: "session.model_change", data: { newModel: "auto" } });
  assert.equal((await interactions("status")).canSteer, false);
  await emit({ type: "session.model_change", data: { newModel: "mai-code-2.1" } });
  assert.equal((await interactions("status")).canSteer, true);

  let pending = await interactions("listInteractions");
  assert.equal(pending.elicitation[0]?.requestId, "native-form");
  assert.equal(pending.userInput[0]?.requestId, "native-question");

  await adapter.refreshDesktopInteractions();
  assert.equal(await adapter.isSessionIdle(sessionId), false);
  const [form, question] = adapter.listPendingInteractions();
  assert.equal(form.kind, "form_elicitation");
  assert.equal(question.kind, "user_input");
  assert.equal(question.details.canDismiss, false);
  assert.equal(
    (await adapter.respondToInteraction({
      sessionId,
      requestId: form.requestId,
      body: { action: "accept", content: { choice: "B" } },
    })).ok,
    true
  );
  assert.equal(
    (await adapter.respondToInteraction({
      sessionId,
      requestId: question.requestId,
      body: { answers: { answer: { answers: ["A"] } } },
    })).ok,
    true
  );
  assert.equal(
    (await interactions("replyElicitation", {
      requestId: "native-form",
      result: { action: "accept", content: { choice: "B" } },
    })).statusCode,
    404
  );
  pending = await interactions("listInteractions");
  assert.deepEqual(pending.elicitation, []);
  assert.deepEqual(pending.userInput, []);
  await adapter.refreshDesktopInteractions();
  assert.deepEqual(adapter.listPendingInteractions(), []);
  assert.deepEqual(
    interactionEvents.map(({ type }) => type),
    ["interaction.requested", "interaction.requested", "interaction.resolved", "interaction.resolved"]
  );

  await emit({ type: "session.idle" });
  assert.equal((await send(sessionId, "desktop:native-turn")).code, "COPILOT_DESKTOP_TURN_CHANGED");
  await emit({ type: "assistant.turn_start", data: { interactionId: "final-turn", turnId: "0" } });
  await emit({ type: "assistant.message", data: { phase: "commentary", content: "Working", turnId: "0" } });
  await emit({ type: "assistant.turn_end", data: { turnId: "0" } });
  assert.equal((await interactions("status")).turnActive, true);
  await emit({ type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "tool" }], turnId: "1" } });
  await emit({ type: "assistant.turn_end", data: { turnId: "1" } });
  assert.equal((await interactions("status")).turnActive, true);
  await emit({ type: "assistant.message", data: { content: "Finished", toolRequests: [], turnId: "2" } });
  await emit({ type: "assistant.turn_end", data: { turnId: "2" } });
  assert.equal((await interactions("status")).turnActive, false);
  await emit({ type: "assistant.turn_start", data: { interactionId: "hook-turn", turnId: "3" } });
  await emit({ type: "hook.start", data: { hookType: "agentStop" } });
  assert.equal((await interactions("status")).turnActive, false);
  await emit({ type: "assistant.turn_start", data: { interactionId: "waiting-turn", turnId: "4" } });
  await emit({ type: "user_input.requested", data: { requestId: "pending" } });
  await emit({ type: "hook.start", data: { hookType: "agentStop" } });
  assert.equal((await interactions("status")).turnActive, true);
  await emit({ type: "user_input.completed", data: { requestId: "pending" } });
  await emit({ type: "hook.start", data: { hookType: "agentStop" } });
  assert.equal((await interactions("status")).turnActive, false);
  const calls = (await fs.readFile(messages, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].mode, "immediate");
  assert.equal(calls[0].prompt, "steer this message");
  assert.match(calls[0].clientTurnId, /^[a-f0-9-]+$/);
});

test("Desktop extension supports bidirectional startTurn, passive live stream, remote abort, permissions/exitPlanMode, rename, and delete", async (t) => {
  const root = await fs.mkdtemp("/tmp/hhs-bi-");
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const liveSessionId = "64b13c4f-41dd-41af-b6cc-28d12acc9901";
  const packageDir = path.join(root, "node_modules", "@microsoft", "copilot-sdk");
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(
    path.join(packageDir, "package.json"),
    JSON.stringify({ type: "module", exports: { "./extension": "./index.js" } })
  );
  const actionsLog = path.join(root, "actions.jsonl");
  await fs.writeFile(actionsLog, "");
  await fs.writeFile(
    path.join(packageDir, "index.js"),
    `
    import { appendFileSync } from "node:fs";
    const log = (entry) => appendFileSync(process.env.TEST_ACTIONS_LOG, JSON.stringify(entry) + "\\n");
    export async function joinSession() {
      const listeners = new Set();
      const permissions = [];
      const exitPlans = [];
      let approveAllTools = true;
      let permissionOutcome = "success";
      const emit = (evt) => { for (const fn of listeners) fn(evt); };
      process.on("message", (msg) => {
        if (msg?.cmd === "addPermission") permissions.push(msg.item);
        else if (msg?.cmd === "addExitPlan") exitPlans.push(msg.item);
        else if (msg?.cmd === "permissionOutcome") {
          permissionOutcome = msg.outcome;
          process.send?.("permission-ack");
        }
        else if (msg?.cmd === "event") {
          emit(msg.event);
          process.send?.("event-ack");
        }
      });
      return {
        sessionId: ${JSON.stringify(liveSessionId)},
        workspacePath: ${JSON.stringify(root)},
        async switchModel(modelId, opts) { log({ op: "switchModel", modelId, opts }); },
        async abort() {
          log({ op: "abort" });
          emit({ type: "abort", data: {} });
          emit({ type: "session.idle", data: {} });
        },
        rpc: {
          mode: { async set(args) { log({ op: "mode.set", args }); } },
          permissions: {
            async getAllowAll() {
              log({ op: "getAllowAll", approveAllTools });
              return { approveAllTools };
            },
            async setApproveAll(args) {
              if (typeof args.enabled !== "boolean") throw new Error("enabled is required");
              log({ op: "setApproveAll", args });
              if (args.enabled) throw new Error("Relaxing session permissions is not available to extensions");
              if (permissionOutcome === "reject") throw new Error("permission denied");
              if (permissionOutcome === "unconfirmed") return {};
              const success = permissionOutcome === "success";
              if (success) approveAllTools = false;
              return { success };
            },
            async pendingRequests() { return { items: permissions }; },
            async handlePendingPermissionRequest({ requestId, result }) {
              log({ op: "replyPermission", requestId, result });
              const idx = permissions.findIndex((p) => p.requestId === requestId);
              if (idx < 0) return { success: false };
              permissions.splice(idx, 1);
              return { success: true };
            },
          },
          workspaces: {
            async updateMetadata(args) { log({ op: "updateMetadata", args }); },
          },
          ui: {
            async snapshot() {
              return {
                pendingElicitationRequests: [],
                pendingUserInputRequests: [],
                pendingExitPlanModeRequests: exitPlans,
              };
            },
            async handlePendingExitPlanMode({ requestId, response }) {
              log({ op: "replyExitPlanMode", requestId, response });
              const idx = exitPlans.findIndex((p) => p.requestId === requestId);
              if (idx < 0) return { success: false };
              exitPlans.splice(idx, 1);
              return { success: true };
            },
          },
        },
        on(handler) {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
        async send(args) {
          log({ op: "send", args });
          if (args.prompt === "auto-reply-turn") {
            queueMicrotask(() => {
              emit({ type: "assistant.turn_start", data: { interactionId: "hub-turn-1" } });
              emit({ type: "assistant.message_delta", data: { deltaContent: "Hello " } });
              emit({ type: "assistant.message_delta", data: { deltaContent: "from Desktop!" } });
              emit({ type: "assistant.message", data: { content: "Hello from Desktop!" } });
              emit({ type: "session.idle", data: {} });
            });
          }
          return "msg-hub-1";
        },
      };
    }
    `
  );

  const wsDir = path.join(root, "session-state", liveSessionId);
  await fs.mkdir(wsDir, { recursive: true });
  await fs.writeFile(
    path.join(wsDir, "workspace.yaml"),
    `id: ${liveSessionId}\ncwd: ${root}\nsummary: Initial Summary\n`
  );
  await fs.writeFile(
    path.join(wsDir, "events.jsonl"),
    JSON.stringify({ type: "session.start", timestamp: new Date().toISOString(), data: { selectedModel: "gpt-5.4" } }) + "\n"
  );

  const db = new DatabaseSync(path.join(root, "data.db"));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, main_repo_path TEXT NOT NULL);
    CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL);
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      worktree_id TEXT,
      session_id TEXT,
      source_path TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      title_source TEXT,
      is_running INT,
      was_interrupted INT,
      archived_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
  `);
  const nowIso = new Date().toISOString();
  db.prepare("INSERT INTO projects VALUES ('proj-1', ?)").run(root);
  db.prepare("INSERT INTO worktrees VALUES ('wt-1', 'proj-1', ?)").run(root);
  db.prepare("INSERT INTO workspaces VALUES ('ws-1', 'proj-1', 'wt-1', ?, NULL)").run(liveSessionId);
  db.prepare("INSERT INTO sessions VALUES (?, ?, 'auto', 0, 0, NULL, ?, ?)").run(
    liveSessionId,
    "Desktop Title",
    nowIso,
    nowIso
  );

  const extension = path.join(root, "extension.mjs");
  await fs.copyFile(new URL("../bin/copilot-desktop-extension.mjs", import.meta.url), extension);
  const env = { ...process.env, COPILOT_HOME: root, TEST_ACTIONS_LOG: actionsLog };
  const runtime = spawn(
    process.execPath,
    ["--input-type=module", "-e", `await import("./extension.mjs"); process.send("ready");`],
    { cwd: root, env, stdio: ["ignore", "ignore", "inherit", "ipc"] }
  );
  t.after(() => runtime.kill());
  const [ready] = await once(runtime, "message");
  assert.equal(ready, "ready");

  const interactionEvents = [];
  const liveEvents = [];
  const adapter = createCopilotAdapter({
    config: {
      copilotHome: root,
      stateDir: path.join(root, "hub-state"),
      allowedRoots: [root, "/tmp"],
      copilotObserverPollMs: 500,
    },
    interactions: { emit: (evt) => interactionEvents.push(evt) },
  });
  t.after(() => adapter.stopObserver());

  const list = await adapter.listSessions();
  const listed = list.find((s) => s.id === liveSessionId);
  assert.ok(listed, "Desktop-only session should be surfaced in listSessions");
  assert.equal(listed.desktopRegistered, true);
  assert.equal(listed.desktopLiveBridge, true);
  assert.equal(listed.nativeResumeMode, "shared");

  const turnEvents = [];
  const turnRes = await adapter.startTurn({
    runId: "run_test_1",
    sessionId: liveSessionId,
    prompt: "auto-reply-turn",
    model: "claude-opus-4.6",
    copilotMode: "plan",
    reasoningEffort: "high",
    sandbox: "full",
    onEvent: (e) => turnEvents.push(e),
  });
  assert.equal(turnRes.reply, "Hello from Desktop!");
  assert.ok(turnEvents.some((e) => e.type === "turn.started"));
  assert.ok(turnEvents.some((e) => e.type === "message.delta" && e.delta === "Hello "));
  assert.ok(turnEvents.some((e) => e.type === "turn.completed" && e.reply === "Hello from Desktop!"));

  const setPermissionOutcome = async (outcome) => {
    const ack = once(runtime, "message");
    runtime.send({ cmd: "permissionOutcome", outcome });
    assert.equal((await ack)[0], "permission-ack");
  };
  const sandboxTurn = () => adapter.startTurn({ sessionId: liveSessionId, prompt: "auto-reply-turn", sandbox: "sandbox" });
  for (const outcome of ["failure", "reject", "unconfirmed"]) {
    await setPermissionOutcome(outcome);
    await assert.rejects(sandboxTurn, { code: "COPILOT_DESKTOP_PERMISSION_FAILED", statusCode: 502 });
  }
  await setPermissionOutcome("success");
  assert.equal((await sandboxTurn()).reply, "Hello from Desktop!");
  await assert.rejects(
    () => adapter.startTurn({ sessionId: liveSessionId, prompt: "auto-reply-turn", sandbox: "full" }),
    { code: "COPILOT_DESKTOP_PERMISSION_FAILED", statusCode: 502 },
  );

  adapter.startObserver({ shouldPoll: () => true, onEvent: (e) => liveEvents.push(e) });
  await new Promise((r) => setTimeout(r, 150));

  const sendRuntimeEvent = async (event) => {
    const ack = once(runtime, "message");
    runtime.send({ cmd: "event", event });
    await ack;
  };
  db.prepare("UPDATE sessions SET is_running = 1 WHERE id = ?").run(liveSessionId);
  await sendRuntimeEvent({ type: "user.message", id: "u-desk-1", data: { content: "Desktop prompt", interactionId: "desk-int-1" } });
  await sendRuntimeEvent({ type: "assistant.turn_start", data: { interactionId: "desk-int-1" } });
  await sendRuntimeEvent({ type: "assistant.message_delta", data: { deltaContent: "Streaming live...", interactionId: "desk-int-1" } });

  runtime.send({
    cmd: "addPermission",
    item: {
      requestId: "perm-1",
      request: { kind: "shell", intention: "Run tests", fullCommandText: "npm test", canApproveAlways: true },
    },
  });
  runtime.send({
    cmd: "addExitPlan",
    item: {
      requestId: "plan-1",
      request: { summary: "Implementation plan ready", planContent: "1. Update adapter\n2. Run tests", actions: ["autopilot", "interactive", "exit_only"] },
    },
  });
  await new Promise((r) => setTimeout(r, 60));
  await adapter.refreshDesktopInteractions();
  const pending = adapter.listPendingInteractions();
  const permInt = pending.find((i) => i.rawRequestId === "perm-1");
  const planInt = pending.find((i) => i.rawRequestId === "plan-1");
  assert.ok(permInt, "Permission interaction surfaced");
  assert.ok(planInt, "ExitPlanMode interaction surfaced");

  assert.equal(
    (await adapter.respondToInteraction({
      sessionId: liveSessionId,
      requestId: permInt.requestId,
      body: { decision: "acceptForSession" },
    })).ok,
    true
  );
  assert.equal(
    (await adapter.respondToInteraction({
      sessionId: liveSessionId,
      requestId: planInt.requestId,
      body: { decision: "autopilot" },
    })).ok,
    true
  );

  const abortRes = await adapter.interruptTurn({ sessionId: liveSessionId });
  assert.equal(abortRes.ok, true);
  db.prepare("UPDATE sessions SET is_running = 0 WHERE id = ?").run(liveSessionId);
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(liveEvents.some((e) => e.type === "turn.started" && e.externalTurn === true && e.canInterrupt === true));
  assert.ok(liveEvents.some((e) => e.type === "message.created" && e.message?.role === "user" && e.message?.text === "Desktop prompt"));
  assert.ok(liveEvents.some((e) => e.type === "message.delta" && e.delta === "Streaming live..."));
  assert.ok(liveEvents.some((e) => e.type === "turn.interrupted"));

  const renameRes = await adapter.renameSession(liveSessionId, "Unified Bidirectional Title");
  assert.equal(renameRes.ok, true);
  const dbRowAfterRename = db.prepare("SELECT title, title_source FROM sessions WHERE id = ?").get(liveSessionId);
  assert.equal(dbRowAfterRename.title, "Unified Bidirectional Title");
  assert.equal(dbRowAfterRename.title_source, "user");
  const wsAfterRename = await fs.readFile(path.join(wsDir, "workspace.yaml"), "utf8");
  assert.match(wsAfterRename, /Unified Bidirectional Title/);

  const delRes = await adapter.deleteSession(liveSessionId);
  assert.equal(delRes.ok, true);
  const dbRowAfterDelete = db.prepare("SELECT archived_at FROM sessions WHERE id = ?").get(liveSessionId);
  assert.ok(dbRowAfterDelete.archived_at, "data.db archived_at should be populated on delete");

  const logged = (await fs.readFile(actionsLog, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  assert.ok(logged.some((l) => l.op === "switchModel" && l.modelId === "claude-opus-4.6"));
  assert.ok(logged.some((l) => l.op === "mode.set" && l.args?.mode === "plan"));
  assert.deepEqual(logged.filter((l) => l.op === "getAllowAll").map((l) => l.approveAllTools), [true, false]);
  assert.deepEqual(logged.filter((l) => l.op === "setApproveAll").map((l) => l.args), [
    { enabled: false }, { enabled: false }, { enabled: false }, { enabled: false }, { enabled: true },
  ]);
  assert.equal(logged.filter((l) => l.op === "send").length, 2);
  assert.ok(logged.some((l) => l.op === "replyPermission" && l.result?.kind === "approve-for-session"));
  assert.ok(logged.some((l) => l.op === "replyExitPlanMode" && l.response?.approved === true && l.response?.selectedAction === "autopilot"));
  assert.ok(logged.some((l) => l.op === "abort"));
  assert.ok(logged.some((l) => l.op === "updateMetadata" && l.args?.name === "Unified Bidirectional Title"));
});

test("Desktop extension returns UNCONFIRMED (502) when reply* omits boolean success", async () => {
  const sid = "88c12acc-b6cc-41af-a1dd-2d5a1185acd8";
  const tmpRoot = await fs.mkdtemp("/tmp/hhs-amb-");
  const pkgDir = path.join(tmpRoot, "node_modules", "@microsoft", "copilot-sdk");
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ type: "module", exports: { "./extension": "./index.js" } }));
  await fs.writeFile(path.join(pkgDir, "index.js"), `
    const keepAlive = setInterval(() => {}, 1000);
    process.once("SIGTERM", () => clearInterval(keepAlive));
    export async function joinSession() {
      return {
        sessionId: ${JSON.stringify(sid)},
        on() { return () => {}; },
        rpc: {
          ui: { async handlePendingElicitation() { return {}; } },
        },
      };
    }
  `);
  const extCopy = path.join(tmpRoot, "extension.mjs");
  await fs.copyFile(new URL("../bin/copilot-desktop-extension.mjs", import.meta.url), extCopy);
  const child = spawn(process.execPath, [extCopy], {
    env: { ...process.env, COPILOT_HOME: tmpRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !hasDesktopSteerEndpoint(sid, tmpRoot)) {
      if (child.exitCode !== null) throw new Error("extension exited early: " + stderr);
      await new Promise((r) => setTimeout(r, 40));
    }
    const res = await dispatchDesktopInteraction({
      sessionId: sid,
      copilotHome: tmpRoot,
      operation: "replyElicitation",
      requestId: "req-1",
      result: { action: "accept", content: {} },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "COPILOT_DESKTOP_INTERACTION_UNCONFIRMED");
    assert.equal(res.statusCode, 502);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

