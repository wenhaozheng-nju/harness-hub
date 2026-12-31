export function shouldAcceptRunEvent(run, event) {
  if (!run || !event || typeof event.type !== "string") return false;
  if (run.status === "running") return true;
  return event.type === "session.updated" ||
    event.type === "run.desktop_sync" ||
    event.type === "interaction.resolved";
}

export function evaluateStaleRunReconciliation({
  owns = null,
  exactCompletion = false,
  hasIdleProbe = true,
  idle = null,
  detail = null,
  firstObservedIdleAtMs = 0,
  quietMs = 0,
  now = Date.now(),
  stableIdleMs = 15_000,
  unconfirmedQuietMs = 90_000,
} = {}) {
  const nativeBusy = Boolean(
    ["running", "waiting_input"].includes(detail?.session?.status) || detail?.activeTurnId
  );
  const idleConfirmed = idle === true;
  const idleTimedOutOrUnknown = hasIdleProbe && idle === null;
  const detailIdle = detail?.session?.status === "idle";
  const observedIdle = !nativeBusy && idle !== false && (
    owns === true
      ? (idleConfirmed && (detailIdle || exactCompletion))
      : (idleConfirmed || (!idleTimedOutOrUnknown && detailIdle))
  );
  const nextFirstObservedIdleAtMs = observedIdle ? (firstObservedIdleAtMs || now) : 0;
  const stableIdle = Boolean(observedIdle && now - nextFirstObservedIdleAtMs >= stableIdleMs);
  const allowUnconfirmedClose = Boolean(stableIdle && owns === false && quietMs >= unconfirmedQuietMs);
  return {
    nativeBusy,
    observedIdle,
    firstObservedIdleAtMs: nextFirstObservedIdleAtMs,
    stableIdle,
    allowUnconfirmedClose,
  };
}

export function shouldExpireHubRunningSession({ status, updatedAtMs, hubOwned, nativeRunning, now = Date.now() }) {
  return status === "running" &&
    now - Number(updatedAtMs || 0) > 15 * 60_000 &&
    hubOwned === true &&
    nativeRunning !== true;
}

export function resolveSessionStatus({
  existing = {},
  native = {},
  hasActiveRun = false,
  hasPendingInteraction = false,
  nativeRunning = false,
  nativeIdle = false,
  healExistingError = false,
  live = null,
  now = Date.now(),
} = {}) {
  if (hasPendingInteraction || native.status === "waiting_input") return "waiting_input";
  if (hasActiveRun || existing.activeRunId) return "running";
  if (nativeRunning === true || native.status === "running") return "running";
  if (nativeIdle === true) {
    return existing.status === "error" && !healExistingError ? "error" : "idle";
  }
  if (live?.status === "running") return "running";
  if (existing.status === "running" && (native.status === "idle" || !native.status)) {
    if (now - Number(existing.updatedAtMs || 0) < 15 * 60_000) return "running";
    return "idle";
  }
  if (existing.status === "error" && !healExistingError) return "error";
  if (native.status === "archived" || existing.status === "archived") return native.status || existing.status;
  if (native.status === "error") return "error";
  return native.status || (existing.status === "waiting_input" ? "idle" : existing.status) || "idle";
}

export function resolveCopilotSessionStatus({ existing = {}, native = {}, nativeRunning = false, nativeIdle = false, healExistingError = false, live = {}, now = Date.now() }) {
  const hasPendingInteraction = native.status === "waiting_input" || existing.status === "waiting_input" || live?.status === "waiting_input";
  return resolveSessionStatus({
    existing,
    native,
    hasActiveRun: Boolean(existing.activeRunId),
    hasPendingInteraction,
    nativeRunning,
    nativeIdle,
    healExistingError,
    live,
    now,
  });
}
