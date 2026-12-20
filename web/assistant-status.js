import { sanitizeRepairEvidence } from "./assistant-repair-evidence.js";

export function isActiveDispatch(dispatch) {
  return !dispatch?.acceptance && ["running", "waiting_input"].includes(dispatch?.status);
}

export function getAssistantRepairEvidence(evidence, lang = "zh") {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return [];
  evidence = sanitizeRepairEvidence(evidence);
  const labels = lang === "en"
    ? { change: "Applied change", related: "Related-path check", test: "Targeted test", readback: "Entry-point readback" }
    : { change: "实际改动", related: "同类路径排查", test: "针对性测试", readback: "正常入口读回" };
  return Object.entries(labels).flatMap(([field, label]) => {
    const value = typeof evidence[field] === "string" ? evidence[field].trim() : "";
    return value ? [{ field, label, value }] : [];
  });
}

export function formatAssistantAcceptance(acceptance, lang = "zh") {
  if (!acceptance) return "";
  return [
    acceptance.summary,
    ...(Array.isArray(acceptance.unmetGaps) ? acceptance.unmetGaps : []),
    ...getAssistantRepairEvidence(acceptance.repairEvidence, lang).map((item) => item.label + (lang === "en" ? ": " : "：") + item.value),
  ].filter(Boolean).join("\n");
}

export function getAssistantDispatchOutcome(dispatch) {
  if (!dispatch) return "";
  if (dispatch.status === "interrupted") return "interrupted";
  const acceptance = dispatch.acceptance;
  if (!acceptance) return dispatch.status === "error" ? "failed" : "";
  if (acceptance.verdict === "unverified" || acceptance.verifierModel === "fallback") {
    return "needs_review";
  }
  if (acceptance.verdict === "passed") return "completed";
  if (acceptance.verdict === "partial") return "partial";
  if (acceptance.verdict === "failed") {
    return acceptance.shouldEscalate !== false && acceptance.escalationPlan
      ? "needs_escalation"
      : "failed";
  }
  return "needs_review";
}

export function getAssistantThreadStatus(turns = []) {
  if (
    turns.some((turn) => {
      const dispatch = turn.dispatches?.at(-1);
      return (
        isActiveDispatch(dispatch) &&
        (dispatch.status === "waiting_input" || dispatch.liveSessionStatus === "waiting_input")
      );
    })
  ) {
    return "waiting_input";
  }
  if (
    turns.some(
      (turn) =>
        ["routing", "dispatching", "verifying"].includes(turn.status) ||
        isActiveDispatch(turn.dispatches?.at(-1))
    )
  ) {
    return "running";
  }
  const latest = turns.at(-1);
  if (!latest) return "idle";
  if (latest.status === "awaiting_confirm") return "awaiting_confirm";
  const lastDispatch = latest.dispatches?.at(-1);
  const nativeStatus = lastDispatch?.liveSessionStatus;
  if (nativeStatus === "running") return "native_running";
  if (nativeStatus === "waiting_input") return "waiting_input";
  if (latest.status === "error") return "failed";
  const outcome = getAssistantDispatchOutcome(lastDispatch);
  if (outcome) return outcome;
  if (latest.status === "needs_review") return "needs_review";
  if (
    !lastDispatch &&
    ["needs_escalation", "partial", "interrupted", "failed", "completed"].includes(latest.status)
  ) {
    return latest.status;
  }
  return "idle";
}
