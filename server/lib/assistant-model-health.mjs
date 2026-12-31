import fs from 'node:fs';
import path from 'node:path';

export function classifyDispatchFailure({ errorText = '', errorCode = '', status = '', isEmptyCompleted = false, brokenToolBridge = false } = {}) {
  if (brokenToolBridge) return { category: 'broken_tool_bridge', cooldownMs: 45 * 60_000 };
  if (isEmptyCompleted) return { category: 'empty_output', cooldownMs: 25 * 60_000 };
  if (String(errorCode || '').trim().toUpperCase() === 'BRIDGE_RESTART_INTERRUPTED') return { category: 'bridge_restart', cooldownMs: 0 };
  if (status === 'interrupted') return { category: 'interrupted', cooldownMs: 0 };
  const text = String(errorText || '');
  if (/context_window_exceeded|context (?:length|window) exceeded|ran out of room in the model['’]?s context window/i.test(text)) return { category: 'context_overflow', cooldownMs: 0 };
  if (/rate[ _-]?limit|too many requests|\b429\b|quota_exhausted|resource_exhausted/i.test(text)) return { category: 'rate_limit', cooldownMs: 15 * 60_000 };
  if (/\b(?:401|403)\b|unauthorized|forbidden|invalid api key/i.test(text)) return { category: 'auth', cooldownMs: 0 };
  if (/timeout|timed out|stream disconnected|\b(?:502|503|504)\b|econnreset|econnrefused|socket hang up|bad gateway|service unavailable/i.test(text)) return { category: 'transient', cooldownMs: 12 * 60_000 };
  return { category: 'other', cooldownMs: 0 };
}

export function createModelHealthTracker({ filePath = '', now = () => Date.now() } = {}) {
  const models = new Map();
  if (filePath) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      for (const [key, value] of Object.entries(saved.models || {})) {
        if (value?.cooldownUntilMs > now()) models.set(key, value);
      }
    } catch {}
  }
  function save() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const temp = filePath + '.tmp-' + process.pid;
      fs.writeFileSync(temp, JSON.stringify({ models: Object.fromEntries(models) }), { mode: 0o600 });
      fs.renameSync(temp, filePath);
    } catch {}
  }
  function keyFor(harness, modelId) {
    return harness && modelId ? String(harness).toLowerCase() + ':' + String(modelId).toLowerCase() : '';
  }
  function snapshot() {
    let changed = false;
    for (const [key, item] of models) if (item.cooldownUntilMs <= now()) { models.delete(key); changed = true; }
    if (changed) save();
    return { capturedAtMs: now(), models: Object.fromEntries(models) };
  }
  function recordFailure({ harness, modelId, errorText = '', status = 'error', isEmptyCompleted = false, brokenToolBridge = false } = {}) {
    const info = classifyDispatchFailure({ errorText, status, isEmptyCompleted, brokenToolBridge });
    const key = keyFor(harness, modelId);
    if (!key || !info.cooldownMs) return info;
    const prior = models.get(key);
    const consecutive = (prior?.cooldownUntilMs > now() ? prior.consecutiveFailures || 0 : 0) + 1;
    const multiplier = info.category === 'rate_limit' ? 2 ** Math.min(consecutive - 1, 2) : 1;
    models.set(key, { harness, modelId, category: info.category, consecutiveFailures: consecutive, cooldownBlocked: info.category === 'rate_limit' || info.category === 'broken_tool_bridge' || consecutive >= 3, cooldownUntilMs: now() + info.cooldownMs * multiplier });
    save();
    return info;
  }
  function recordSuccess({ harness, modelId } = {}) {
    const key = keyFor(harness, modelId);
    if (!key || !models.delete(key)) return false;
    save();
    return true;
  }
  return { snapshot, recordFailure, recordSuccess, keyFor };
}
