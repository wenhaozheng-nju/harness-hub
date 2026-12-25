function bottomOffset(viewport) {
  return Math.max(0, viewport.scrollHeight - viewport.clientHeight);
}

export function scrollTranscriptToBottom(viewport, isCurrent, onScrolled, contentReady) {
  if (!viewport || !isCurrent()) return;
  viewport.scrollTop = bottomOffset(viewport);
  let alignedTop = viewport.scrollTop;
  onScrolled?.();

  const realign = () => {
    if (!isCurrent()) return;
    const bottom = bottomOffset(viewport);
    // The viewport can resize while controls or rich content finish rendering.
    // Leave it alone if the user moved away from the latest messages.
    if (Math.abs(viewport.scrollTop - Math.min(alignedTop, bottom)) > 2) return;
    viewport.scrollTop = bottom;
    alignedTop = viewport.scrollTop;
    onScrolled?.();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(realign);
  contentReady?.then(realign, () => {});
}
