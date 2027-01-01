#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

function appCode(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `Expected slice between ${start} and ${end}`);
  return source.slice(first, last);
}

function setup(followupQueue = null) {
  const handlers = {};
  const requests = [];
  const toasts = [];
  const desktopUpdates = [];
  const classes = new Set(["hidden"]);
  const dock = {
    get hidden() {
      return classes.has("hidden");
    },
    innerHTML: "",
    classList: {
      add: (value) => classes.add(value),
      remove: (value) => classes.delete(value),
      toggle: (value, force) => (force ? classes.add(value) : classes.delete(value))
    },
    addEventListener: (name, handler) => {
      handlers[name] = handler;
    },
    querySelector: () => null
  };
  let pendingReadback = { interactions: [] };
  const session = { harness: "codex", id: "fixture/session", status: "running" };
  const state = {
    authenticated: true,
    activeView: "launchpad",
    sessions: [session],
    activeSession: session,
    liveStream: new Map([["codex:fixture/session", { status: "running" }]]),
    pendingInteractions: [],
    interactionDrafts: new Map(),
    interactionSubmitting: new Set(),
    interactionRevision: 0,
    interactionSnapshotSeq: 0,
    lastSseSeq: 10,
    es: null,
    sseRetryAttempt: 0,
    sseReconnectTimer: null,
    sseClientId: "sse_test",
    chatDetail: null,
  };
  let nextResponse = { ok: true };
  let esInstance = null;
  const context = {
    state,
    navigator: { onLine: true },
    document: { visibilityState: "visible" },
    EventSource: class {
      constructor(url) {
        this.url = url;
        esInstance = this;
      }
      close() {}
    },
    lastWakeProbeAt: 0,
    sseConnectStartedAt: 0,
    lastActiveSessionEventAt: 0,
    activeTranscriptSeq: 0,
    activeSessionStateSeq: 0,
    attentionTracker: null,
    followupImages: null,
    followupQueue,
    renderActiveFollowupQueue() {},
    applyCopilotSteeringStart() {},
    pendingQueueCompletions: new Map(),
    draftHistoryStore: null,
    queueSettlingKeys: new Set(),
    zhCollator: null,
    clearTimeout() {},
    setTimeout() {},
    $: (id) => (id === "interactionDock" ? dock : null),
    esc: (value) => String(value ?? "").replace(/[&"<>]/g, "_"),
    toPlainSummary: (value, max = 80) => String(value ?? "").slice(0, max),
    sanitizeUrl: (url) => (/^https?:\/\//i.test(String(url || "")) ? String(url) : ""),
    renderMarkdown: (md) => String(md || ""),
    getHarnessMeta: (h) => ({ label: String(h || ""), shortLabel: String(h || "") }),
    toast: (msg, tone = "info") => toasts.push({ msg, tone }),
    api: async (url, opts) => {
      requests.push({ url, ...(opts?.body ? { body: JSON.parse(opts.body) } : {}) });
      if (url === "/api/interactions") return pendingReadback;
      return nextResponse;
    },
    setMacOffline() {},
    updateCopilotDesktopOnline(online) {
      if (typeof online === "boolean") desktopUpdates.push(online);
    },
    sendSseFocus() {},
    renderSessionRail() {},
    scheduleRailRender() {},
    renderGlobalInteractionBanner() {},
    refreshActivityUi() {},
    smartMergeSessions: (list) => list,
    pruneStaleLiveStreams() {},
    syncAttentionAfterSessionsUpdate() {},
    syncAssistantLiveSessions() {},
    refreshBootstrapSilent: async () => {},
    refreshActiveSessionInPlace: async () => {},
    ensureAssistantLoaded: async () => {},
    renderActiveChat() {},
    scheduleActiveChatRender() {},
    switchToView() {},
    openSession() {},
  };
  const app = runInNewContext(
    [
      appCode("function getPendingInteractionsForSession(", "\nconst ATT_LABELS = {"),
      appCode("function canConnectSSE(", "\nasync function refreshDiscoverySilent("),
      "bindInteractionEvents(); connectSSE(); ({ getOrInitInteractionDraft, renderInteractionDock, reconcileSessionInteractions, isSessionRunning });"
    ].join("\n"),
    context
  );
  const emit = (type, fields) =>
    esInstance.onmessage({ data: JSON.stringify({ type: type === "hello" ? "connected" : type, ...fields }) });
  const click = (selector, dataset) =>
    handlers.click({
      target: {
        closest: (candidate) => (candidate === selector ? { dataset, closest: () => null } : null)
      }
    });
  return {
    app,
    state,
    requests,
    toasts,
    desktopUpdates,
    dock,
    classes,
    emit,
    click,
    handlers,
    setPendingReadback(data) {
      pendingReadback = data;
    },
    failResponse() {
      nextResponse = { ok: false, error: "Fixture transport refused the reply" };
    }
  };
}

const question = {
  requestId: "codex:fixture/session:abc",
  harness: "codex",
  sessionId: "fixture/session",
  kind: "user_input",
  questions: [{ id: "target", question: "Choose an option", options: [{ label: "Option A", value: "route/a" }] }]
};

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  [ok] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
}

await test("reconnect snapshot supersedes older interactive events and HTTP cannot overwrite a live request", async () => {
  const { app, state, emit, dock, classes } = setup();
  await emit("hello", { seq: 10, pendingInteractionsSeq: 20, pendingInteractions: [] });
  await emit("interaction.requested", { seq: 15, interaction: question });
  assert.equal(state.pendingInteractions.length, 0, "pre-snapshot replay must not reopen an answered question");

  const staleRevision = state.interactionRevision;
  await emit("interaction.requested", { seq: 21, interaction: question });
  assert.equal(state.pendingInteractions.length, 1);
  assert.equal(dock.hidden, false);
  assert.equal(classes.has("hidden"), false);
  assert.match(dock.innerHTML, /Choose an option/);
  app.reconcileSessionInteractions("codex", question.sessionId, { pendingInteractions: [] }, staleRevision);
  assert.equal(state.pendingInteractions.length, 1, "an older empty detail must not hide a new live question");

  const resolvedRevision = state.interactionRevision;
  await emit("interaction.resolved", {
    seq: 22,
    requestId: question.requestId,
    harness: question.harness,
    sessionId: question.sessionId
  });
  app.reconcileSessionInteractions("codex", question.sessionId, { pendingInteractions: [question] }, resolvedRevision);
  assert.equal(state.pendingInteractions.length, 0, "an old detail must not resurrect an answered question");
  assert.equal(dock.hidden, true);
  assert.equal(state.sessions[0].status, "running");
});

await test("updated question contents render with the same request ID and deliver the selected native value", async () => {
  const { app, state, emit, requests, dock, click, handlers } = setup();
  await emit("interaction.requested", { seq: 21, interaction: question });
  const update = {
    ...question,
    title: "Refined question",
    questions: [{ ...question.questions[0], allowFreeform: true, isOther: false }]
  };
  const draft = app.getOrInitInteractionDraft(state.pendingInteractions[0]);
  draft.answers.target.customText = "Preserve draft";
  await emit("interaction.requested", { seq: 22, interaction: update });
  assert.match(dock.innerHTML, /Refined question/);
  assert.match(dock.innerHTML, /Preserve draft/);
  await click("[data-iq-select-opt]", { reqId: question.requestId, qid: "target", optValue: "route/a" });
  await handlers.keydown({ key: "Enter", isComposing: true, target: { dataset: { reqId: question.requestId } } });
  assert.equal(requests.length, 0, "IME confirmation is not a submit");
  await click("[data-iq-action]", { reqId: question.requestId, iqAction: "submit_user_input" });
  assert.deepEqual(requests, [
    {
      url: "/api/sessions/codex/fixture%2Fsession/interactions/codex%3Afixture%2Fsession%3Aabc/respond",
      body: { action: "submit", answers: { target: { answers: ["route/a"] } } }
    }
  ]);
  assert.equal(state.pendingInteractions.length, 0);
});

await test("an idle Codex session shows the async question while its ordinary composer can send", async () => {
  const { app, state, emit, requests, dock, click } = setup();
  state.sessions[0].status = "idle";
  state.liveStream.clear();
  const asyncQuestion = { ...question, method: "codex/asyncQuestion", isBlocking: false, details: { canDismiss: false } };
  await emit("interaction.requested", { seq: 21, interaction: asyncQuestion });
  assert.equal(state.sessions[0].status, "idle");
  assert.equal(state.sessions[0].pendingInteractionCount, 1);
  assert.equal(app.isSessionRunning(state.sessions[0]), false);
  assert.match(dock.innerHTML, /Choose an option/);
  await click("[data-iq-select-opt]", { reqId: question.requestId, qid: "target", optValue: "route/a" });
  await click("[data-iq-action]", { reqId: question.requestId, iqAction: "submit_user_input" });
  assert.deepEqual(requests[0].body.answers, { target: { answers: ["route/a"] } });
  assert.equal(dock.hidden, true);
  assert.equal(state.sessions[0].status, "idle");
});

await test("a session summary advertising an unanswered request backfills a missed question", async () => {
  const { state, emit, requests, dock, setPendingReadback } = setup();
  setPendingReadback({ interactions: [question], pendingInteractionsSeq: 33 });
  await emit("sessions.sync", {
    seq: 33,
    sessions: [{ ...state.activeSession, status: "waiting_input", pendingInteractionCount: 1 }]
  });
  assert.deepEqual(requests, [{ url: "/api/interactions" }]);
  assert.match(dock.innerHTML, /Choose an option/);
  assert.equal(state.pendingInteractions.length, 1);
});

await test("multi-select and optional question values submit together and respect native cancellation support", async () => {
  const { emit, click, requests, dock } = setup();
  await emit("interaction.requested", {
    seq: 21,
    interaction: {
      ...question,
      details: { canDismiss: false },
      questions: [
        {
          ...question.questions[0],
          multiSelect: true,
          options: [
            { label: "Option A", value: "route/a" },
            { label: "Option B", value: "route/b" }
          ]
        },
        { id: "optional", question: "Optional reply", allowEmpty: true }
      ]
    }
  });
  assert.doesNotMatch(dock.innerHTML, /data-iq-action="dismiss"/);
  for (const optValue of ["route/a", "route/b"]) {
    await click("[data-iq-select-opt]", { reqId: question.requestId, qid: "target", optValue });
  }
  await click("[data-iq-action]", { reqId: question.requestId, iqAction: "submit_user_input" });
  assert.deepEqual(requests[0].body.answers, {
    target: { answers: ["route/a", "route/b"] },
    optional: { answers: [] }
  });
});

await test("elicitation sends typed choice values and retains the card on a refused reply", async () => {
  const { state, emit, requests, dock, click, toasts, failResponse } = setup();
  const form = {
    ...question,
    kind: "form_elicitation",
    schema: {
      properties: {
        limit: { oneOf: [{ const: 1, title: "One" }, { const: 2, title: "Two" }] },
        verbose: { enum: [false, true], type: "boolean" }
      }
    }
  };
  await emit("interaction.requested", { seq: 21, interaction: form });
  assert.match(dock.innerHTML, /Two/);
  await click("[data-iq-enum]", { reqId: question.requestId, field: "limit", optIndex: "1" });
  failResponse();
  await click("[data-iq-action]", { reqId: question.requestId, iqAction: "form_accept" });
  assert.deepEqual(requests[0].body, { action: "accept", content: { limit: 2, verbose: false } });
  assert.equal(state.pendingInteractions.length, 1);
  assert.equal(state.interactionSubmitting.has(question.requestId), false);
  assert.match(toasts.at(-1)?.msg || "", /Fixture transport refused the reply/);
});

await test("elicitation supports anyOf and array multi-select pills and dock recovers after clear", async () => {
  const { app, emit, requests, dock, click } = setup();
  const multiForm = {
    ...question,
    requestId: "copilot:fixture/session:multi-form",
    kind: "form_elicitation",
    schema: {
      properties: {
        mode: { anyOf: [{ const: "fast", title: "Fast" }, { const: "safe", title: "Safe" }] },
        scopes: { type: "array", items: { anyOf: [{ const: "web", title: "Web" }, { const: "ios", title: "iOS" }] } },
      },
      required: ["mode", "scopes"],
    },
  };
  await emit("interaction.requested", { seq: 21, interaction: multiForm });
  assert.match(dock.innerHTML, /Fast/);
  assert.match(dock.innerHTML, /Web/);
  dock.innerHTML = "";
  app.renderInteractionDock();
  assert.match(dock.innerHTML, /Web/, "renderInteractionDock must rebuild if DOM was cleared");
  await click("[data-iq-enum]", { reqId: multiForm.requestId, field: "mode", optIndex: "1" });
  await click("[data-iq-enum]", { reqId: multiForm.requestId, field: "scopes", optIndex: "0" });
  await click("[data-iq-enum]", { reqId: multiForm.requestId, field: "scopes", optIndex: "1" });
  await click("[data-iq-action]", { reqId: multiForm.requestId, iqAction: "form_accept" });
  assert.deepEqual(requests[0].body, { action: "accept", content: { mode: "safe", scopes: ["web", "ios"] } });
});

await test("late terminal SSE events do not stop the current turn or pause its queue", async () => {
  const paused = [];
  const { state, emit } = setup({
    getQueue: () => [{}],
    bindPendingTurn() {},
    pauseOnError: (key, error) => paused.push([key, error]),
  });
  const session = { harness: "codex", sessionId: "fixture/session" };
  const key = "codex:fixture/session";
  state.liveStream.delete(key);
  const current = { ...session, runId: "current-run", turnId: "current-turn" };
  await emit("run.started", current);
  await emit("run.delta", { ...current, delta: "current output" });
  await emit("run.error", { ...session, runId: "older-run", turnId: "older-turn", error: "old error" });
  assert.equal(state.liveStream.get(key).status, "running");
  await emit("run.error", { ...current, turnId: "older-turn", error: "old subturn error" });
  await emit("run.completed", { ...session, runId: "older-run" });
  assert.equal(state.liveStream.get(key).status, "running");
  assert.equal(state.liveStream.get(key).text, "current output");
  assert.deepEqual(paused, []);

  await emit("run.error", { ...current, error: "current error" });
  assert.equal(state.liveStream.get(key).status, "error");
  assert.deepEqual(paused, [[key, "current error"]]);
});

await test("stale progress cannot overwrite a newer turn or revive an idle turn", async () => {
  const { state, emit } = setup();
  const session = { harness: "codex", sessionId: "fixture/session" };
  const key = "codex:fixture/session";
  state.liveStream.delete(key);
  const current = { ...session, runId: "current-run", turnId: "current-turn" };
  const older = { ...session, runId: "older-run", turnId: "older-turn" };
  await emit("run.started", current);
  await emit("run.delta", { ...current, delta: "current output" });
  await emit("run.delta", { ...older, delta: "old output" });
  await emit("run.message", { ...older, text: "old final output" });
  await emit("run.commentary", { ...older, text: "old commentary" });
  await emit("run.reasoning", { ...older, delta: "old reasoning" });
  await emit("run.tool", { ...older, title: "old tool" });
  assert.equal(state.liveStream.get(key).text, "current output");
  assert.deepEqual(Array.from(state.liveStream.get(key).commentaries), []);
  assert.equal(state.liveStream.get(key).reasoning, "");
  assert.deepEqual(Array.from(state.liveStream.get(key).tools), []);
  await emit("run.delta", { ...current, runId: "steered-run", steered: true, delta: " + steering" });
  assert.equal(state.liveStream.get(key).text, "current output + steering");
  assert.equal(state.liveStream.get(key).runId, "current-run");
  await emit("run.delta", { ...current, turnId: "older-turn", delta: "old same-run output" });
  assert.equal(state.liveStream.get(key).text, "current output + steering");

  state.liveStream.get(key).status = "idle";
  await emit("run.delta", { ...older, delta: "late output" });
  await emit("run.error", { ...older, error: "old failure" });
  assert.equal(state.liveStream.get(key).status, "idle");
  assert.equal(state.liveStream.get(key).error, undefined);
});

await test("a new native turn clears prior output and accepts its own progress", async () => {
  const { state, emit } = setup();
  const session = { harness: "codex", sessionId: "fixture/session" };
  const key = "codex:fixture/session";
  state.liveStream.delete(key);
  await emit("run.started", { ...session, runId: "old-run", turnId: "old-turn" });
  await emit("run.delta", { ...session, runId: "old-run", turnId: "old-turn", delta: "old output", itemId: "old-item" });
  await emit("run.commentary", { ...session, runId: "old-run", turnId: "old-turn", text: "old commentary" });
  await emit("run.reasoning", { ...session, runId: "old-run", turnId: "old-turn", delta: "old reasoning" });
  await emit("run.tool", { ...session, runId: "old-run", turnId: "old-turn", title: "old tool" });
  await emit("run.started", { ...session, runId: "new-run", turnId: "new-turn" });
  const live = state.liveStream.get(key);
  assert.equal(live.text, "");
  assert.equal(live.reasoning, "");
  assert.deepEqual(Array.from(live.tools), []);
  assert.deepEqual(Array.from(live.commentaries), []);
  await emit("run.delta", { ...session, runId: "new-run", turnId: "new-turn", delta: "new output", itemId: "new-item" });
  assert.equal(live.text, "new output");
});

function steeringFixture(receipt) {
  const history = [];
  const refreshes = [];
  const toasts = [];
  const send = runInNewContext(
    appCode("async function sendFollowupPayload(", "function isCopilotDesktopTurn(") + ";sendFollowupPayload;",
    {
      $: () => null,
      api: async () => receipt,
      state: { activeSession: { harness: "copilot", id: "native" } },
      draftHistoryStore: { pushHistory: (prompt) => history.push(prompt) },
      refreshActiveSessionInPlace: (...args) => refreshes.push(Array.from(args)),
      toast: (message) => toasts.push(message),
    }
  );
  return { history, refreshes, toasts, send: () => send({ harness: "copilot", id: "native", prompt: "steer", expectedTurnId: "turn" }) };
}

await test("Copilot accepted queued and pending delivery is not falsely reported as failed", async () => {
  for (const [receipt, message] of [
    [{ steered: true, turnId: "turn" }, "已引导 Copilot 当前轮次"],
    [{ accepted: true, steered: false, delivery: "queued", turnId: "turn" }, "Copilot App 已将此消息排入下一轮"],
    [{ accepted: true, steered: false, delivery: "pending", turnId: "turn" }, "Copilot App 已接收消息，可在会话中查看送达状态"],
  ]) {
    const fixture = steeringFixture(receipt);
    assert.equal(await fixture.send(), true);
    assert.deepEqual(fixture.history, ["steer"]);
    assert.deepEqual(fixture.refreshes, [["copilot", "native"]]);
    assert.deepEqual(fixture.toasts, [message]);
  }
  for (const receipt of [{ steered: false, accepted: false, turnId: "turn" }, { steered: true, turnId: "wrong" }]) {
    const fixture = steeringFixture(receipt);
    assert.equal(await fixture.send(), false);
    assert.deepEqual(fixture.history, []);
    assert.deepEqual(fixture.refreshes, []);
    assert.match(fixture.toasts[0], /未确认/);
  }
});

await test("Copilot desktop connection events reach the UI without a session ID", async () => {
  const { emit, desktopUpdates } = setup();
  await emit("connected", { seq: 11, copilotDesktopOnline: true });
  await emit("desktop.connection_changed", { seq: 12, harness: "copilot", online: false });
  await emit("desktop.connection_changed", { seq: 13, harness: "other", online: true });
  await emit("desktop.connection_changed", { seq: 14, harness: "copilot", online: true });
  assert.deepEqual(desktopUpdates, [true, false, true]);
});

await test("Copilot desktop status warns independently of CLI availability", () => {
  const classes = new Set();
  const probe = { textContent: "", classList: { toggle: (name, value) => value ? classes.add(name) : classes.delete(name) } };
  const state = {
    activeView: "runtime",
    adapters: [{ id: "copilot", desktopAvailable: true, desktopOnline: false }],
    overview: { gateways: { copilotApi: { online: true } } },
  };
  let runtimeRenders = 0;
  const app = runInNewContext([
    appCode("function getCopilotDesktopStatus(", "function renderProbeBadges("),
    appCode("function renderProbeBadges(", "function updateCopilotDesktopOnline("),
    appCode("function updateCopilotDesktopOnline(", "function renderHarnessQuotas("),
    "({status:getCopilotDesktopStatus,render:renderProbeBadges,update:updateCopilotDesktopOnline});",
  ].join(";"), {
    state,
    $: (id) => id === "probe-copilot" ? probe : null,
    getExtraActiveHarnesses: () => [],
    renderHarnessQuotas() {},
    renderRuntimeView: () => runtimeRenders++,
  });
  app.render();
  assert.equal(app.status().available, true);
  assert.equal(app.status().online, false);
  assert.equal(probe.textContent, "桌面离线");
  assert.equal(classes.has("down"), true);
  app.update(true);
  assert.equal(probe.textContent, "本机在线");
  assert.equal(classes.has("down"), false);
  assert.equal(runtimeRenders, 1);
  app.update(false);
  assert.equal(probe.textContent, "桌面离线");
  assert.equal(classes.has("down"), true);
  state.overview = { gateways: { copilotApi: { online: true } } };
  state.adapters = [{ id: "copilot", desktopAvailable: false, desktopOnline: false }];
  app.render();
  assert.equal(probe.textContent, "本机在线");
  assert.equal(classes.has("down"), false);
});

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length} test(s) failed in test-interactions-frontend.mjs`);
  process.exit(1);
}
console.log(`\nAll ${results.length} test(s) passed in test-interactions-frontend.mjs`);
