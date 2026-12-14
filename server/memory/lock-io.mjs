import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const BUILTIN_SECRET_RULES = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "<PRIVATE_KEY_REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{16,})/g,
    replacement: "<REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9])(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})/g,
    replacement: "<REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9])(AIza[0-9A-Za-z_-]{20,})/g,
    replacement: "<REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9])(4\/0A[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9_.-]{16,})/g,
    replacement: "<REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9])((?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9])/g,
    replacement: "<REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9])(xox[baprs]-[0-9A-Za-z-]{10,})/g,
    replacement: "<REDACTED>",
  },
  {
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
    replacement: "<JWT_REDACTED>",
  },
  {
    pattern: /\bBearer\s+(?!<REDACTED>)[A-Za-z0-9._~+\/=-]{8,}/gi,
    replacement: "Bearer <REDACTED>",
  },
  {
    pattern: /\b(https?:\/\/)([^/\s:@]{1,64}):([^/\s@]{3,128})@/gi,
    replacement: "$1<CREDENTIALS_REDACTED>@",
  },
  {
    pattern: /\b((?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|password|passwd)\s*[:=]\s*["']?)(?!<REDACTED>)[A-Za-z0-9._~+\/=-]{12,}(["']?)/gi,
    replacement: "$1<REDACTED>$2",
  },
];

function compileExtraRule(entry) {
  if (entry instanceof RegExp) {
    const flags = entry.flags.includes("g") ? entry.flags : entry.flags + "g";
    return { pattern: new RegExp(entry.source, flags), replacement: "<REDACTED>" };
  }
  if (typeof entry === "string" && entry.trim()) {
    try {
      return { pattern: new RegExp(entry, "g"), replacement: "<REDACTED>" };
    } catch {
      return null;
    }
  }
  if (entry && typeof entry === "object" && typeof entry.pattern === "string" && entry.pattern.trim()) {
    try {
      const rawFlags = typeof entry.flags === "string" ? entry.flags : "g";
      const flags = rawFlags.includes("g") ? rawFlags : rawFlags + "g";
      return {
        pattern: new RegExp(entry.pattern, flags),
        replacement: typeof entry.replacement === "string" ? entry.replacement : "<REDACTED>",
      };
    } catch {
      return null;
    }
  }
  return null;
}

export function scrubSecrets(input, extraPatterns = []) {
  if (input === null || input === undefined) return "";
  let text = String(input);
  if (!text) return "";
  for (const rule of BUILTIN_SECRET_RULES) {
    text = text.replace(rule.pattern, rule.replacement);
  }
  if (Array.isArray(extraPatterns) && extraPatterns.length > 0) {
    for (const rawRule of extraPatterns) {
      const compiled = compileExtraRule(rawRule);
      if (compiled) {
        text = text.replace(compiled.pattern, compiled.replacement);
      }
    }
  }
  return text;
}

export function scrubDeep(value, extraPatterns = []) {
  if (typeof value === "string") return scrubSecrets(value, extraPatterns);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, extraPatterns));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubDeep(v, extraPatterns);
    }
    return out;
  }
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function tryCleanStaleLock(lockPath, staleMs) {
  let raw = "";
  let st = null;
  try {
    [raw, st] = await Promise.all([
      fsp.readFile(lockPath, "utf8").catch(() => ""),
      fsp.stat(lockPath),
    ]);
  } catch {
    return false;
  }

  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }

  const now = Date.now();
  const lockAgeMs = parsed?.createdAt ? now - Number(parsed.createdAt) : now - st.mtimeMs;
  const lockHostname = parsed?.hostname || parsed?.host || "";
  const sameHost = !lockHostname || lockHostname === os.hostname();
  const deadPid = sameHost && Number.isInteger(parsed?.pid) && !isProcessAlive(parsed.pid);

  if (deadPid || lockAgeMs >= staleMs) {
    try {
      await fsp.unlink(lockPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function isRetryableFsError(err) {
  const code = err?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

export async function withMemoryLock(dataDir, fn, { timeoutMs = 15_000, staleMs = 30_000 } = {}) {
  await fsp.mkdir(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, ".memory.lock");
  const nonce = crypto.randomBytes(12).toString("hex");
  const hostname = os.hostname();
  const payload = JSON.stringify({
    pid: process.pid,
    host: hostname,
    hostname,
    nonce,
    createdAt: Date.now(),
  });

  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 15_000);
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const handle = await fsp.open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      const isWinDeletePending =
        process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES");
      if (err?.code !== "EEXIST" && !isWinDeletePending) {
        throw err;
      }
      const cleaned = await tryCleanStaleLock(lockPath, staleMs);
      if (cleaned) continue;
      if (Date.now() >= deadline) {
        const lockErr = new Error(`Timed out waiting for memory lock: ${lockPath}`);
        lockErr.code = "ELOCKTIMEOUT";
        lockErr.statusCode = 503;
        throw lockErr;
      }
      attempt += 1;
      const delay = Math.min(150, 12 * Math.min(attempt, 10)) + Math.floor(Math.random() * 15);
      await sleep(delay);
    }
  }

  try {
    return await fn();
  } finally {
    let ownsLock = false;
    try {
      const currentRaw = await fsp.readFile(lockPath, "utf8");
      const current = JSON.parse(currentRaw);
      ownsLock = current?.nonce === nonce;
    } catch {
      // Lock already removed or unreadable
    }
    if (ownsLock) {
      for (let relAttempt = 1; relAttempt <= 4; relAttempt += 1) {
        try {
          await fsp.unlink(lockPath);
          break;
        } catch (err) {
          if (err?.code === "ENOENT") break;
          if (isRetryableFsError(err) && relAttempt < 4) {
            await sleep(15 * relAttempt);
            continue;
          }
          break;
        }
      }
    }
  }
}

export const withFileLock = withMemoryLock;

export async function atomicWriteText(filePath, content, { mode = 0o644 } = {}) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const text = String(content ?? "");

  try {
    const handle = await fsp.open(tmpPath, "w", mode);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fsp.rename(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (isRetryableFsError(err) && attempt < 4) {
          await sleep(15 * (attempt + 1));
          continue;
        }
        if (process.platform !== "win32" || !isRetryableFsError(err)) {
          throw err;
        }
      }
    }
    if (lastErr) {
      await fsp.copyFile(tmpPath, filePath);
      await fsp.unlink(tmpPath).catch(() => {});
    }
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function atomicWriteJson(filePath, data, opts = {}) {
  const serialized = JSON.stringify(data, null, 2) + "\n";
  await atomicWriteText(filePath, serialized, opts);
}

export async function appendJsonlLine(filePath, record, { mode = 0o644 } = {}) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const line = JSON.stringify(record) + "\n";
  const handle = await fsp.open(filePath, "a", mode);
  try {
    await handle.writeFile(line, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function readTextIfExistsSync(filePath, maxBytes = 0) {
  try {
    if (!fs.existsSync(filePath)) return "";
    if (maxBytes > 0) {
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

export async function readTextIfExists(filePath, maxBytes = 0) {
  try {
    if (maxBytes > 0) {
      const handle = await fsp.open(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    }
    return await fsp.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

export async function readJsonIfExists(filePath, fallback = null) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function readJsonIfExistsSync(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function pathExistsSync(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

