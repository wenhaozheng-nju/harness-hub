import fs from "node:fs/promises";
import { constants } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { findAntigravityModelQuota, readAntigravityModelQuotas } from "./antigravity-quota.mjs";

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
  } catch {
    return false;
  }
}

async function readDaemonDescriptor(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_DESCRIPTOR_BYTES) return null;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
    const buffer = Buffer.alloc(MAX_DESCRIPTOR_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_DESCRIPTOR_BYTES) return null;
    const data = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    const pid = Number(data?.pid);
    const port = Number(data?.httpPort);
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

export async function connectAntigravityDesktop(daemonDir = DEFAULT_DAEMON_DIR) {
  const daemon = await discoverDaemon(daemonDir);
  if (!daemon) return null;
  return (rpcPath, body, timeoutMs = 3000) => callDesktopRpc(daemon, rpcPath, body, timeoutMs);
}

export async function readAntigravityModelCatalog(callRpc) {
  const status = await callRpc(GET_USER_STATUS, {});
  const catalog = (status?.userStatus ?? status)?.cascadeModelConfigData;
  return {
    configs: (Array.isArray(catalog?.clientModelConfigs) ? catalog.clientModelConfigs : []).filter((config) =>
      typeof config?.modelId === "string" && MODEL_ID.test(config.modelId)
    ),
    defaultModel: catalog?.defaultOverrideModelConfig?.modelOrAlias?.model,
  };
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
    const callRpc = await connectAntigravityDesktop(daemonDir);
    if (!callRpc) return [];
    const [status, quota] = await Promise.all([
      readAntigravityModelCatalog(callRpc).catch(() => ({ configs: [] })),
      includeQuota ? readAntigravityModelQuotas(callRpc).catch(() => new Map()) : new Map(),
    ]);
    return modelsFromStatus(status.configs, quota);
  }
  return function listAntigravityModels() {
    if (!inFlight) inFlight = collect().finally(() => { inFlight = null; });
    return inFlight;
  };
}
