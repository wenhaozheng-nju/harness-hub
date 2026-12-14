import assert from "node:assert/strict";
import test from "node:test";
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
  const input = fixture({ handleKeyDown(event) {
    completions++;
    event.preventDefault();
    return true;
  } });
  input.input.dispatchEvent(new Event("compositionstart"));
  assert.equal(input.key(), false);
  input.input.dispatchEvent(new Event("compositionend"));
  assert.equal(input.key({ isComposing: true }), false);
  assert.equal(input.key({ keyCode: 229 }), false);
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
