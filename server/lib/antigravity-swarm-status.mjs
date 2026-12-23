const IDLE_STATES = new Set(["CASCADE_RUN_STATUS_IDLE", "RUN_STATE_IDLE", "IDLE"]);
const ACTIVE_PHASES = new Set(["RUNNING", "STARTING", "PENDING", "QUEUED", "WAITING"]);

export function isAntigravityNativeIdle(status) {
  return IDLE_STATES.has(status);
}

export function activeAntigravityWorkerIds(db, parentId, members, validateId, hasPendingInteraction) {
  const active = new Set();
  const nativeWorkers = new Map();
  try {
    for (const row of db?.prepare(
      "SELECT conversation_id, status, not_fully_idle, killed FROM conversation_summaries WHERE parent_conversation_id = ?"
    ).all(parentId) ?? []) {
      nativeWorkers.set(row.conversation_id, row);
      if (!Number(row.killed) && (Number(row.not_fully_idle) ||
          (row.status && !isAntigravityNativeIdle(row.status)) || hasPendingInteraction(row.conversation_id))) {
        active.add(row.conversation_id);
      }
    }
  } catch { /* Older desktop versions may lack the native worker rows. */ }

  for (const member of Object.values(members || {})) {
    if (member?.role !== "worker") continue;
    let id;
    try { id = validateId(member.conversation_id); } catch { continue; }
    if (id === parentId) continue;
    const native = nativeWorkers.get(id);
    if (member.killed || member.desired_state === "KILLED" || Number(native?.killed)) {
      active.delete(id);
      continue;
    }
    const phase = String(member.phase || member.desired_state || "").toUpperCase();
    if (!ACTIVE_PHASES.has(phase)) continue;
    // RUNNING in the manifest can persist after the worker finishes. Other
    // phases may describe work that the native cascade has yet to start.
    if (phase === "RUNNING" && isAntigravityNativeIdle(native?.status) &&
        !Number(native.not_fully_idle) && !hasPendingInteraction(id)) continue;
    active.add(id);
  }
  return new Set([...active].filter((id) => {
    try { return id !== parentId && validateId(id) === id; } catch { return false; }
  }));
}
