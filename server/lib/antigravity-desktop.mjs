import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { findAntigravityModelQuota, readAntigravityModelQuotas } from "./antigravity-quota.mjs";
import { expandUserPath, samePath } from "./platform.mjs";
import { sanitizeChildEnv } from "./security.mjs";

const execFileAsync = promisify(execFile);

const DAEMON_FILE = /^hub_.*\.json$/i;
const GET_USER_STATUS = "/exa.language_server_pb.LanguageServerService/GetUserStatus";
const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MODEL_ID = /^[a-z0-9][a-z0-9_.:/-]{0,95}$/i;
const DEFAULT_DAEMON_DIR = path.join(os.homedir(), ".gemini", "antigravity", "daemon");

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function readDaemonDescriptor(file) {
  let handle;
  try {
    const lst = await fs.lstat(file);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_DESCRIPTOR_BYTES) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    const buffer = Buffer.alloc(MAX_DESCRIPTOR_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_DESCRIPTOR_BYTES) return null;
    const data = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    const pid = Number(data?.pid);
    const port = Number(data?.httpPort || data?.port);
    const token = data?.csrfToken;
    if (!Number.isInteger(pid) || pid < 1 || !isPidAlive(pid)) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,512}$/.test(token)) return null;
    return { port, token, mtime: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function discoverDaemon(daemonDir) {
  const entries = await fs.readdir(daemonDir, { withFileTypes: true }).catch(() => []);
  const descriptors = await Promise.all(entries
    .filter((entry) => entry.isFile() && DAEMON_FILE.test(entry.name))
    .map((entry) => readDaemonDescriptor(path.join(daemonDir, entry.name))));
  return descriptors.filter(Boolean).sort((a, b) => b.mtime - a.mtime)[0];
}

async function readRpcResponse(response) {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    const error = new Error("Antigravity desktop RPC returned HTTP " + response.statusCode);
    error.statusCode = response.statusCode;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error("Antigravity desktop response is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function callDesktopRpc(daemon, rpcPath, body, timeoutMs) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port: daemon.port,
      path: rpcPath,
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "connect-protocol-version": "1",
        "x-codeium-csrf-token": daemon.token,
        "x-antigravity-csrf-token": daemon.token,
      },
      signal: AbortSignal.timeout(timeoutMs),
    }, (response) => readRpcResponse(response).then(resolve, reject));
    request.on("error", reject);
    request.end(payload);
  });
}

function parseAntigravityModelCatalog(status) {
  const catalog = (status?.userStatus ?? status)?.cascadeModelConfigData;
  return {
    configs: (Array.isArray(catalog?.clientModelConfigs) ? catalog.clientModelConfigs : []).filter((config) =>
      typeof config?.modelId === "string" && MODEL_ID.test(config.modelId)
    ),
    defaultModel: catalog?.defaultOverrideModelConfig?.modelOrAlias?.model,
  };
}

function extractCsrfTokenFromCommandLine(cmdLine) {
  const match = String(cmdLine || "").match(
    /--csrf_token(?:\s+|=)(?:"([^"\s]+)"|'([^'\s]+)'|([^\s"']+))/i
  );
  const token = match ? (match[1] || match[2] || match[3] || "") : "";
  return /^[\x21-\x7e]{1,512}$/.test(token) ? token : "";
}

async function runPowerShellJson(script, timeoutMs = 3500) {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: sanitizeChildEnv(),
        windowsHide: true,
      }
    );
    const trimmed = String(stdout || "").trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  } catch {
    return [];
  }
}

async function discoverWindowsProcessDaemon() {
  const procs = await runPowerShellJson(
    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server_windows%.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
  );
  for (const proc of procs) {
    const pid = Number(proc?.ProcessId);
    const token = extractCsrfTokenFromCommandLine(proc?.CommandLine);
    if (!Number.isInteger(pid) || pid < 1 || !token) continue;

    const conns = await runPowerShellJson(
      `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress`
    );
    const ports = [];
    const seenPorts = new Set();
    for (const conn of conns) {
      const addr = String(conn?.LocalAddress || "").trim();
      if (addr !== "127.0.0.1" && addr !== "0.0.0.0") continue;
      const port = Number(conn?.LocalPort);
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && !seenPorts.has(port)) {
        seenPorts.add(port);
        if (addr === "127.0.0.1") ports.unshift(port);
        else ports.push(port);
      }
    }

    for (const port of ports) {
      const candidate = { port, token };
      const status = await callDesktopRpc(candidate, GET_USER_STATUS, {}, 1200).catch(() => null);
      if (status && typeof status === "object" && (status.userStatus || status.cascadeModelConfigData)) {
        return { port, token, prefetchedStatus: status };
      }
    }
  }
  return null;
}

async function resolveDaemon(daemonDir = DEFAULT_DAEMON_DIR) {
  const targetDir = expandUserPath(String(daemonDir || DEFAULT_DAEMON_DIR)) || DEFAULT_DAEMON_DIR;
  let daemon = await discoverDaemon(targetDir);
  if (!daemon && process.platform === "win32" && samePath(targetDir, DEFAULT_DAEMON_DIR)) {
    daemon = await discoverWindowsProcessDaemon();
  }
  return daemon;
}

export async function connectAntigravityDesktop(daemonDir = DEFAULT_DAEMON_DIR) {
  const daemon = await resolveDaemon(daemonDir);
  if (!daemon) return null;
  return (rpcPath, body, timeoutMs = 3000) => callDesktopRpc(daemon, rpcPath, body, timeoutMs);
}

export async function readAntigravityModelCatalog(callRpc) {
  const status = await callRpc(GET_USER_STATUS, {});
  return parseAntigravityModelCatalog(status);
}

function modelsFromStatus(configs, quotas) {
  const models = new Map();
  for (const config of configs) {
    const id = config?.modelId;
    const rawLabel = typeof config.label === "string" ? config.label.trim() : "";
    const label = rawLabel && rawLabel.length <= 100 && /^[\p{L}\p{N} ._()+-]+$/u.test(rawLabel) ? rawLabel : id;
    const quota = findAntigravityModelQuota(quotas, label, id);
    models.set(id, {
      id,
      label,
      provider: "antigravity",
      quotaPct: quota ? Math.round(quota.remainingFraction * 100) : null,
    });
  }
  return Array.from(models.values());
}

export function createAntigravityDesktopCatalog({
  daemonDir = DEFAULT_DAEMON_DIR,
  includeQuota = true,
} = {}) {
  let inFlight;
  async function collect() {
    const daemon = await resolveDaemon(daemonDir);
    if (!daemon) return [];
    const callRpc = (rpcPath, body, timeoutMs = 3000) => callDesktopRpc(daemon, rpcPath, body, timeoutMs);
    const [status, quota] = await Promise.all([
      daemon.prefetchedStatus
        ? Promise.resolve(parseAntigravityModelCatalog(daemon.prefetchedStatus))
        : readAntigravityModelCatalog(callRpc).catch(() => ({ configs: [] })),
      includeQuota ? readAntigravityModelQuotas(callRpc).catch(() => new Map()) : Promise.resolve(new Map()),
    ]);
    return modelsFromStatus(status.configs, quota);
  }
  return function listAntigravityModels() {
    if (!inFlight) inFlight = collect().finally(() => { inFlight = null; });
    return inFlight;
  };
}
