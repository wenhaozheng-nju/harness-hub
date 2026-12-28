import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function openReadOnlyDb(dbPath, { timeout = 400, readBigInts = false, allowLongBusyWait = false } = {}) {
  if (!dbPath || typeof dbPath !== "string") return null;
  try {
    if (!fs.existsSync(dbPath)) return null;
    // DatabaseSync is synchronous on Node's main thread; cap passive read waits unless explicitly requested.
    const rawTimeout = Number.isFinite(Number(timeout)) ? Math.max(0, Number(timeout)) : 400;
    const boundedTimeout = allowLongBusyWait ? rawTimeout : Math.min(rawTimeout, 400);
    const opts = { readOnly: true, timeout: boundedTimeout };
    if (readBigInts) opts.readBigInts = true;
    return new DatabaseSync(dbPath, opts);
  } catch {
    return null;
  }
}
