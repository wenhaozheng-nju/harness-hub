function isNonComposingInputEvent(event) {
  if (!event || event.isComposing !== false) return false;
  const inputType = String(event.inputType || "");
  return inputType !== "insertCompositionText" && inputType !== "deleteCompositionText";
}

export function bindComposerEnter(input, form, {
  handleKeyDown,
  getSubmitter,
  now = () => Date.now(),
  touchKeyboard = () => {
    const match = globalThis.matchMedia;
    if (typeof match !== "function") return false;
    return Boolean(match("(pointer: coarse)").matches) && !Boolean(match("(any-pointer: fine)").matches);
  },
} = {}) {
  if (!input || !form) return;
  let composing = false;
  let lastCompositionEndAt = 0;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => {
    composing = false;
    lastCompositionEndAt = now();
  });
  input.addEventListener("compositioncancel", () => {
    composing = false;
    lastCompositionEndAt = 0;
  });
  input.addEventListener("blur", () => {
    composing = false;
    lastCompositionEndAt = 0;
  });
  input.addEventListener("input", (event) => {
    if (composing && isNonComposingInputEvent(event)) composing = false;
  });
  form.addEventListener?.("submit", () => {
    composing = false;
    lastCompositionEndAt = 0;
  });
  form.addEventListener?.("reset", () => {
    composing = false;
    lastCompositionEndAt = 0;
  });
  input.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      composing ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.which === 229 ||
      event.key === "Process"
    ) return;
    if (
      event.key === "Enter" &&
      !event.repeat &&
      !event.metaKey &&
      !event.ctrlKey &&
      lastCompositionEndAt > 0 &&
      now() - lastCompositionEndAt < 80
    ) {
      lastCompositionEndAt = 0;
      return;
    }
    lastCompositionEndAt = 0;
    if (handleKeyDown?.(event)) return;
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    if (!event.ctrlKey && !event.metaKey && touchKeyboard()) return;
    event.preventDefault();
    if (!event.repeat) {
      const submitter = typeof getSubmitter === "function" ? getSubmitter() : null;
      if (submitter && !submitter.disabled && !submitter.hidden) {
        form.requestSubmit(submitter);
      } else {
        form.requestSubmit();
      }
    }
  });
}
