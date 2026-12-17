export function bindComposerEnter(input, form, {
  handleKeyDown,
  getSubmitter,
  touchKeyboard = () => Boolean(globalThis.matchMedia?.("(pointer: coarse)").matches),
} = {}) {
  if (!input || !form) return;
  let composing = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  input.addEventListener("blur", () => { composing = false; });
  input.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return;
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
