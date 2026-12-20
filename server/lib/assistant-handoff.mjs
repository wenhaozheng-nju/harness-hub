function paragraphs(text) {
  return String(text || "").trim().split(/\r?\n[\t ]*\r?\n+/).filter(Boolean);
}

function key(text) {
  return text.replace(/\r\n/g, "\n").trim().replace(/^[-*]\s+/, "");
}

export function handoffSessionRef(dispatch) {
  return dispatch?.sessionId && !dispatch.sessionId.startsWith("pending")
    ? "@session:" + dispatch.harness + ":" + dispatch.sessionId
    : "";
}

function historicalText(text) {
  return String(text || "").split(/\n(?:\[跨端引用上下文\]|\[Cross-harness context\])\n/)[0]
    .replace(/@session:([\w-]+:[\w.-]+)/g, "$1");
}

export function buildAssistantHandoff({
  userPrompt, repairSourcePrompt, guidance, context = [], nativeContinuation = false,
  originalDelivered = false, completionGaps, instructions, fallbackReference = "", lang = "zh",
}) {
  const en = lang === "en";
  const seen = new Set();
  const add = (value) => {
    const text = String(value || "").trim();
    if (!text || seen.has(key(text))) return "";
    seen.add(key(text));
    for (const paragraph of paragraphs(text)) seen.add(key(paragraph));
    return text;
  };
  const original = add(userPrompt);
  const source = paragraphs(repairSourcePrompt).map(add).filter(Boolean).join("\n\n");
  const supplement = (text) => paragraphs(text).map(add).filter(Boolean).join("\n\n");
  const refs = new Set(context.map(handoffSessionRef).filter(Boolean));
  const withoutSessionReplay = (text) => String(text || "").replace(/@session:[\w-]+:[\w.-]+/g,
    (ref) => refs.has(ref) || refs.has(ref.replace(/\.+$/, "")) ? ref.slice("@session:".length) : ref);
  const priorSupplements = context.map((dispatch) => supplement(withoutSessionReplay(dispatch.handoffUserPrompt))).filter(Boolean);
  const delta = supplement(withoutSessionReplay(guidance));
  const last = context.at(-1);
  const latestCompleted = context.findLast((dispatch) => dispatch.status === "completed" &&
    dispatch.acceptance && !dispatch.nativeOutcomeUnconfirmed);
  const lastGaps = last?.acceptance?.unmetGaps || [];
  const unresolved = last?.status === "error" ? [...lastGaps, ...(latestCompleted?.acceptance?.unmetGaps || [])] : lastGaps;
  const gaps = (completionGaps ?? unresolved)
    .map((gap) => add(String(gap).replace(/^\s*[-*]\s+/, ""))).filter(Boolean);
  const evidence = [];
  if (!nativeContinuation) {
    for (const dispatch of [...context].reverse()) {
      if (dispatch.status !== "completed" || dispatch.nativeOutcomeUnconfirmed || dispatch.emptyOutput) continue;
      const { repairEvidence, summary } = dispatch.acceptance || {};
      const reply = dispatch._previewIsCommentary || dispatch.replyWasCommentaryOnly ? "" : historicalText(dispatch.replyPreview);
      const excerpt = reply.length <= 2800 ? reply : reply.slice(0, 900) + "\n[…]\n" + reply.slice(-1800);
      const recorded = Object.values(repairEvidence || {}).map((value) => supplement(historicalText(value))).filter(Boolean);
      const earlierGuidance = dispatch === latestCompleted && last?.status === "error"
        ? supplement(historicalText(dispatch.acceptance?.escalationPlan?.handoffPrompt)) : "";
      const items = [...recorded, supplement(historicalText(summary)), supplement(excerpt), earlierGuidance].filter(Boolean);
      if (items.length) evidence.push(items.join("\n\n"));
    }
  }
  const goal = nativeContinuation && originalDelivered ? "" : original;
  const inherited = nativeContinuation && originalDelivered ? "" : source;
  const section = (content, zh, english) => content ? (en ? english : zh) + "\n" + content : "";
  return [
    goal,
    section(inherited, "【同一任务的原始目标与授权】", "[Original goal and authorization]"),
    !nativeContinuation && section(priorSupplements.join("\n\n"), "【此前用户补充】", "[Earlier user additions]"),
    section(delta, "【本轮接力要求】", "[Instructions for this attempt]"),
    section(gaps.map((gap) => "- " + gap).join("\n"), "【本轮待补齐的验收项】", "[Remaining acceptance criteria]"),
    section(evidence.join("\n\n"), "【此前执行记录，仅供核对，勿重复已完成操作】", "[Prior execution evidence. Verify it and avoid repeating completed work.]"),
    !nativeContinuation && section(historicalText(fallbackReference), "历史材料，仅作证据参考：", "Previous session for reference:"),
    !nativeContinuation && instructions,
  ].filter(Boolean).join("\n\n") || (en
    ? "Continue the original task in this session, check completed work, and finish the remaining verification."
    : "请在当前会话按原目标继续，核对已完成工作并补齐尚缺的验证。");
}
