import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

function appCode(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}

test("session detail unlocks sending and displays the queue after preview", async () => {
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) {
      const classes = new Set();
      nodes.set(id, { classList: {
        add: (name) => classes.add(name),
        contains: (name) => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      } });
    }
    return nodes.get(id);
  };
  const session = { harness: "copilot", id: "thread", status: "running" };
  const state = { activeSession: session, chatDetail: null };
  let finishRequest;
  const context = {
    $,
    state,
    followupSubmitInFlight: false,
    followupPayloadSendLocks: new Set(),
    followupQueue: { isSending: () => false },
    followupImages: null,
    canDirectSteerFollowup: () => state.chatDetail?.session?.status === "running",
    getFollowupSteeringTurn: () => "native-turn",
    api: () => new Promise((resolve) => { finishRequest = resolve; }),
    draftHistoryStore: null,
    refreshActiveSessionInPlace() {},
    toast() {},
  };
  const { showSessionPreview, sendFollowupPayload, renderControls } = runInNewContext([
    appCode("function renderComposerPermissionNotice(", "\nfunction isCopilotDesktopTurn("),
    appCode("function showSessionPreview(", "\nfunction cacheSessionDetail("),
    `function renderControls() {
      const { harness, id } = state.activeSession;
      const liveKey = harness + ":" + id;
      const isRunning = state.chatDetail.session.status === "running";
      const isWaiting = false;
      ${appCode('  const followupBtn = $("btnFollowupSend");', '\n  const strip = $("liveProgressStrip");')}
    }`,
    "({ showSessionPreview, sendFollowupPayload, renderControls });",
  ].join("\n"), context);

  const send = $("btnFollowupSend");
  const queue = $("btnFollowupQueue");
  showSessionPreview(null);
  assert.equal(send.disabled, true);
  assert.ok(queue.hidden || queue.classList.contains("hidden"));

  state.chatDetail = { session, activeTurnId: "native-turn" };
  renderControls();
  assert.equal(send.disabled, false);
  assert.equal(send.classList.contains("is-steering"), true);
  assert.equal(queue.hidden, false);
  assert.equal(queue.classList.contains("hidden"), false);
  assert.equal(queue.disabled, false);

  context.followupSubmitInFlight = true;
  renderControls();
  assert.equal(send.disabled, true);
  assert.equal(queue.disabled, true);
  context.followupSubmitInFlight = false;

  const request = sendFollowupPayload({ ...session, prompt: "Steer", expectedTurnId: "native-turn" });
  renderControls();
  assert.equal(send.disabled, true, "live refresh must preserve the request lock");
  state.activeSession = { ...session, id: "next-thread" };
  state.chatDetail = null;
  showSessionPreview(null);
  finishRequest({ steered: true, turnId: "native-turn" });
  assert.equal(await request, true);
  assert.equal(send.disabled, true, "a previous request must not unlock a loading session");

  state.chatDetail = { session: { ...state.activeSession, status: "idle" } };
  renderControls();
  assert.equal(send.disabled, false);
  assert.equal(send.textContent, "发送 ↵");
  assert.equal(queue.hidden, true);
});
