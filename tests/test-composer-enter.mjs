import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { bindComposerEnter } from "../web/composer-enter.js";
import { mimeTypeFor, normalizeImageMimeType } from "../web/composer-images.js";

function fixture(options = {}) {
  const input = new EventTarget();
  let sends = 0;
  bindComposerEnter(input, { requestSubmit: () => { sends++; } }, options);
  return {
    input,
    get sends() { return sends; },
    key(properties = {}) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter", ...properties });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    },
  };
}

test("desktop Enter sends, Shift+Enter inserts a newline, and a held key sends only once", () => {
  const input = fixture();
  assert.equal(input.key(), true);
  assert.equal(input.key({ repeat: true }), true);
  assert.equal(input.key({ shiftKey: true }), false);
  assert.equal(input.key({ altKey: true }), false);
  assert.equal(input.sends, 1);
});

test("touch keyboard Enter inserts a newline and Ctrl/Command+Enter sends", () => {
  const input = fixture({ touchKeyboard: () => true });
  assert.equal(input.key(), false);
  assert.equal(input.key({ metaKey: true }), true);
  assert.equal(input.key({ ctrlKey: true }), true);
  assert.equal(input.sends, 2);
});

test("IME confirmation and composer completion take precedence over submission", () => {
  let completions = 0;
  let clock = 1000;
  const input = fixture({ now: () => clock, handleKeyDown(event) {
    completions++;
    event.preventDefault();
    return true;
  } });
  input.input.dispatchEvent(new Event("compositionstart"));
  assert.equal(input.key(), false);
  input.input.dispatchEvent(new Event("compositionend"));
  assert.equal(input.key({ isComposing: true }), false);
  assert.equal(input.key({ keyCode: 229 }), false);
  // Trailing Enter within 80ms of compositionend (Safari/macOS Pinyin IME) must not submit
  assert.equal(input.key(), false);
  assert.equal(input.sends, 0);
  clock += 100;
  assert.equal(input.key(), true);
  assert.equal(completions, 1);
  assert.equal(input.sends, 0);
});

test("composer image MIME normalization maps image/jpg to image/jpeg", () => {
  assert.equal(normalizeImageMimeType("image/jpg"), "image/jpeg");
  assert.equal(normalizeImageMimeType("IMAGE/JPG; charset=utf-8"), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "image/jpg", name: "shot.jpg" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "application/octet-stream", name: "IMG_001.JPG" }), "image/jpeg");
  assert.equal(mimeTypeFor({ type: "image/webp", name: "preview.webp" }), "image/webp");
});

test("Copilot native run starts enable immediate steering before a watcher refresh", () => {
  const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function isCopilotDesktopTurn(");
  const end = source.indexOf("\nfunction canDirectSteerFollowup(", start);
  assert.ok(start > 0 && end > start);
  const detail = { session: { id: "native", status: "running" }, activeTurnId: "desktop:turn", desktopLiveBridge: true };
  const state = { activeSession: { harness: "copilot", id: "native" }, chatDetail: detail, liveStream: new Map() };
  const { apply, turn } = runInNewContext(source.slice(start, end) + "\n({ apply: applyCopilotSteeringStart, turn: getFollowupSteeringTurn });", {
    state,
    isSessionRunning: (s) => s.status === "running",
    isSessionBlockingForInput: () => false,
  });
  assert.equal(turn("copilot", "native"), "desktop:turn", "connected native session can steer despite an older idle snapshot");
  detail.desktopLiveBridge = false;
  assert.equal(turn("copilot", "native"), null);
  apply(detail, { harness: "copilot", desktopNative: true, turnId: "desktop:turn" });
  assert.equal(detail.canSteer, true);
  assert.equal(detail.desktopLiveBridge, true);
  assert.equal(turn("copilot", "native"), "desktop:turn");
  apply(detail, { harness: "copilot", turnId: "desktop:turn", canSteer: false });
  assert.equal(detail.canSteer, false, "explicit capability must still win");
  assert.equal(turn("copilot", "native"), null, "explicit capability also wins over an older live bridge");
  apply(detail, { harness: "copilot", turnId: "acp-run", canSteer: true });
  assert.equal(detail.canSteer, true);
  apply(detail, { harness: "copilot", turnId: "acp-run" });
  assert.equal(detail.canSteer, false, "non-native start must not retain stale native capability");
  apply(detail, { harness: "codex", turnId: "codex-run" });
  assert.equal(detail.canSteer, false);
  assert.ok(source.includes("applyCopilotSteeringStart(state.chatDetail, evt)"), "SSE native starts must update composer state");
  assert.ok(source.includes("applyCopilotSteeringStart(state.chatDetail, { ...res, harness, turnId: displayedTurnId })"), "start ACK must update composer state");
});

test("Copilot terminal start acknowledgements never recreate a running UI", () => {
  const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function isTerminalCopilotStart(");
  const end = source.indexOf("function applyCopilotSteeringStart(", start);
  assert.ok(start > 0 && end > start);
  const terminal = runInNewContext(source.slice(start, end) + ";isTerminalCopilotStart;");
  for (const status of ["completed", "interrupted", "error"]) {
    assert.equal(terminal({ status, runId: "r" }, null), true);
  }
  for (const status of ["idle", "completed", "interrupted", "error"]) {
    assert.equal(terminal({ runId: "r" }, { runId: "r", status }), true);
  }
  assert.equal(terminal({ runId: "r" }, { runId: "older", status: "idle" }), false);
  assert.equal(terminal({ runId: "r" }, { runId: "r", status: "running" }), false);
  assert.equal(terminal({}, { status: "idle" }), false);
  assert.ok(source.includes('harness !== "copilot" || !isTerminalCopilotStart(res, live)'));
  assert.ok(source.includes('!expectedTurnId && harness === "copilot" && isTerminalCopilotStart(res, activeStream)'));
});
