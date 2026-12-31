import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DESKTOP_ENTRY = /^claude-desktop(?:-3p)?$/;
const normalizeStart = (stamp) => String(stamp || "").trim().replace(/\s+/g, " ");

export function isClaudeDesktopOwner(owner) {
  return owner?.kind === "interactive" && DESKTOP_ENTRY.test(owner.entrypoint || "") &&
    typeof owner.hostSessionId === "string" && owner.hostSessionId.startsWith("local_") && UUID.test(owner.hostSessionId.slice(6));
}

export function claudeDesktopTurnId(owner) {
  const promptedAt = Number(owner?.promptedAt);
  if (!isClaudeDesktopOwner(owner) || !["busy", "running"].includes(owner.status) ||
      !Number.isSafeInteger(promptedAt) || promptedAt <= 0) return "";
  return `claude-desktop:${owner.sessionId}:${owner.pid}:${Number(owner.startedAt || 0)}:${promptedAt}`;
}

export const isClaudeDesktopWaiting = (owner) => ["waiting_input", "awaiting_input"].includes(owner?.status);

export function readClaudeDesktopPeerInput(row) {
  if (!row || row.isSidechain || !DESKTOP_ENTRY.test(row.entrypoint || "")) return null;
  const attachment = row.type === "attachment" && row.attachment;
  const queued = attachment?.type === "queued_command" && attachment.commandMode === "prompt" && UUID.test(attachment.delivery_id || "");
  const origin = queued ? attachment.origin : row.type === "user" ? row.origin : null;
  if (origin?.kind !== "peer" || !UUID.test(origin.msg_id || "")) return null;
  const raw = queued ? attachment.prompt : row.message?.content;
  if (typeof raw !== "string") return null;
  const text = raw.replace(/^Another Claude session sent a message:\r?\n/, "")
    .split(/\r?\n\r?\nThis came from another Claude session /, 1)[0].trim();
  return text ? { id: origin.msg_id, text, steering: Boolean(queued) } : null;
}

export async function readClaudeDesktopTranscriptDelta(file, cursor) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== cursor.inode || stat.size < cursor.offset) {
      throw new Error("Claude Desktop transcript changed during the turn");
    }
    const length = Math.min(stat.size - cursor.offset, 256 * 1024);
    if (!length) return [];
    const block = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(block, 0, length, cursor.offset);
    cursor.offset += bytesRead;
    const data = Buffer.concat([cursor.remainder, block.subarray(0, bytesRead)]);
    const lastNewline = data.lastIndexOf(10);
    if (data.length - lastNewline > 4 * 1024 * 1024) throw new Error("Claude Desktop transcript row is oversized");
    cursor.remainder = data.subarray(lastNewline + 1);
    return data.subarray(0, lastNewline + 1).toString("utf8").split("\n").flatMap(line => {
      if (!line) return [];
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } finally {
    await handle.close();
  }
}

const receiptListeners = new Map();

async function listenForClaudeDesktopReceipt(peer, messageId, onReceipt) {
  const folder = path.dirname(peer.socket);
  let entry = receiptListeners.get(folder);
  if (!entry) {
    entry = createReceiptListener(folder);
    receiptListeners.set(folder, entry);
  }
  entry.callbacks.set(messageId, onReceipt);
  try { await entry.ready; } catch (error) {
    entry.callbacks.delete(messageId);
    if (receiptListeners.get(folder) === entry) receiptListeners.delete(folder);
    throw error;
  }
  return {
    address: entry.address,
    close() { entry.callbacks.delete(messageId); },
  };
}

function createReceiptListener(folder) {
  const socketPath = path.join(folder, process.pid + ".sock");
  const callbacks = new Map();
  const clients = new Set();
  const listener = net.createServer(stream => {
    clients.add(stream);
    stream.setTimeout(1500, () => stream.destroy());
    stream.on("error", () => {});
    stream.on("close", () => clients.delete(stream));
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", data => {
      buffer += data;
      if (buffer.length > 16 * 1024) { stream.destroy(); return; }
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame?.type === "control" && frame.action === "peer_message_status" &&
            ["held", "delivered", "denied", "expired"].includes(frame.status)) {
          callbacks.get(frame.orig_msg_id)?.(frame.status);
        }
      }
    });
  });
  const ready = new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600);
        listener.unref();
        resolve();
      } catch (error) {
        listener.close();
        reject(error);
      }
    });
  });
  return {
    address: "uds:" + socketPath.split("/").map(encodeURIComponent).join("/"), callbacks, ready,
    close() {
      for (const client of clients) client.destroy();
      listener.close();
    },
  };
}

export function stopClaudeDesktopReceiptListeners() {
  for (const listener of receiptListeners.values()) listener.close();
  receiptListeners.clear();
}

export async function submitClaudeDesktopText({ readOwner, registry, sessionId, prompt, messageId = randomUUID(),
  expectedTurnId, starting = false, ownerPid, onReceipt = () => {} }) {
  const validate = async () => {
    const owner = await readOwner();
    const peer = readClaudeDesktopPeer(owner, registry);
    if (!peer || owner.sessionId !== sessionId || (ownerPid && owner.pid !== ownerPid) || isClaudeDesktopWaiting(owner)) {
      throw Object.assign(new Error("Claude Desktop 未连接或正在等待确认，请在桌面查看会话状态。"), {
        statusCode: 409, code: "CLAUDE_TURN_NOT_ACTIVE",
      });
    }
    const activeTurnId = claudeDesktopTurnId(owner);
    if (starting ? owner.status !== "idle" : !activeTurnId || activeTurnId !== expectedTurnId) {
      throw Object.assign(new Error("Claude Desktop 原生轮次已变化，请刷新会话后再发送。"), {
        statusCode: 409, code: "CLAUDE_TURN_CHANGED", activeTurnId: activeTurnId || null,
      });
    }
    return peer;
  };
  const peer = await validate();
  const listener = await listenForClaudeDesktopReceipt(peer, messageId, onReceipt);
  try {
    await sendClaudeDesktopPeer(peer, prompt, messageId, async () => {
      const current = await validate();
      if (current.socket !== peer.socket || current.token !== peer.token) {
        throw Object.assign(new Error("Claude Desktop 会话连接已变更，请刷新后重试。"), { statusCode: 409 });
      }
    }, listener.address);
    return { close: listener.close, messageId, sessionId };
  } catch (error) {
    listener.close();
    throw error;
  }
}

export async function observeClaudeDesktopReply({ file, cursor, sessionId, messageId, ownerPid, signal,
  readOwner, readDelivery, onDelivery = () => {}, onActivity = () => {}, onRow = () => {},
  idleStallTimeoutMs = 30 * 60_000, maxWallTimeoutMs = 4 * 60 * 60_000 }) {
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let lastOwnerStatusAt = 0;
  const turnRows = new Set();
  let deliveredId = "";
  let nativePrompt = "";
  let finalText = "";
  let previousDelivery = "";
  while (!signal.aborted && Date.now() - lastProgressAt < idleStallTimeoutMs && Date.now() - startedAt < maxWallTimeoutMs) {
    const delivery = readDelivery();
    if (delivery === "denied" || delivery === "expired") return { delivery };
    if (delivery !== previousDelivery) onDelivery(delivery);
    previousDelivery = delivery;
    const owner = await readOwner();
    if (owner) {
      const statusUpdatedAt = Number(owner.statusUpdatedAt || 0);
      if (statusUpdatedAt > lastOwnerStatusAt) {
        lastOwnerStatusAt = statusUpdatedAt;
        if (owner.status !== "idle") lastProgressAt = Date.now();
      }
      onActivity(owner);
    }
    const prevOffset = cursor.offset;
    for (const row of await readClaudeDesktopTranscriptDelta(file, cursor)) {
      if (row?.sessionId !== sessionId || row.isSidechain) continue;
      const input = readClaudeDesktopPeerInput(row);
      if (input?.id === messageId && !input.steering) {
        deliveredId = row.uuid;
        nativePrompt = row.turnPromptId || row.promptId || "";
        turnRows.add(row.uuid);
      }
      if (!deliveredId || !turnRows.has(row.parentUuid)) continue;
      if (row.type === "user" && !row.isMeta && row.turnOrigin !== "peer" && row.turnPromptId && nativePrompt &&
          row.turnPromptId !== nativePrompt) continue;
      if (row.uuid) turnRows.add(row.uuid);
      if (row.type !== "assistant" || !Array.isArray(row.message?.content)) continue;
      const text = row.message.content.filter(block => block?.type === "text").map(block => block.text).join("\n").trim();
      if (text && row.message.model !== "<synthetic>" &&
          ["end_turn", "stop_sequence"].includes(row.message.stop_reason)) finalText = text;
      onRow(row);
    }
    if (cursor.offset > prevOffset || delivery === "held") lastProgressAt = Date.now();
    if (owner?.status === "idle" && owner.pid === ownerPid && deliveredId && finalText) return { text: finalText };
    if (!owner || owner.pid !== ownerPid || (!deliveredId && delivery !== "held" && Date.now() - startedAt > 15_000) ||
        (deliveredId && owner.status === "idle" && Date.now() - Number(owner.statusUpdatedAt || startedAt) > 8000)) break;
    await delay(400, undefined, { signal });
  }
  return { delivery: "unconfirmed" };
}

function isPrivateItem(stat) {
  return stat?.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

export function readClaudeDesktopPeer(owner, registry) {
  if (!isClaudeDesktopOwner(owner) || owner.peerProtocol !== 1 || owner.pidDomain !== process.platform ||
      !owner.procStart || !UUID.test(owner.sessionId) || !Number.isSafeInteger(owner.pid) || owner.pid < 2) return null;
  const socket = String(owner.messagingSocketPath || "");
  const folder = path.dirname(socket);
  if (!path.isAbsolute(socket) || path.normalize(socket) !== socket || path.basename(socket) !== owner.pid + ".sock" ||
      !/^cc-socks(?:-\d+)?$/.test(path.basename(folder))) return null;
  try {
    const socketStat = fs.lstatSync(socket);
    const folderStat = fs.lstatSync(folder);
    if (!socketStat.isSocket() || !isPrivateItem(socketStat) || !folderStat.isDirectory() || !isPrivateItem(folderStat)) return null;
    const digest = createHash("sha256").update(socket).digest("hex");
    const keyPath = path.join(registry, owner.pid + "." + digest + ".key");
    const fd = fs.openSync(keyPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || !isPrivateItem(stat) || stat.size > 4096) return null;
      const key = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (key.pidDomain !== owner.pidDomain || normalizeStart(key.procStart) !== normalizeStart(owner.procStart) ||
          !/^[0-9a-f]{32}$/i.test(key.peerToken || "")) return null;
      return { socket, token: key.peerToken, sessionId: owner.sessionId };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// The inbox may enqueue input. Only the native transcript proves it was consumed.
export function sendClaudeDesktopPeer({ socket, token, sessionId }, prompt, messageId, validate, from) {
  const frame = JSON.stringify({ msgV: 1, msg_id: messageId, uuid: messageId, type: "user",
    session_id: sessionId, priority: "next", ...(from ? { from } : {}), message: { role: "user", content: prompt } });
  if (Buffer.byteLength(frame) >= 1024 * 1024) {
    throw Object.assign(new Error("Claude Desktop 文本超过原生会话的长度限制。"), { statusCode: 413 });
  }
  const payload = JSON.stringify({ type: "auth", token }) + "\n" + frame + "\n";
  return new Promise((resolve, reject) => {
    const stream = net.createConnection({ path: socket });
    let offered = false;
    let settleTimer;
    stream.setTimeout(2500, () => stream.destroy(new Error("Claude Desktop 本机会话连接超时。")));
    stream.on("data", () => {});
    stream.once("connect", async () => {
      try { await validate(); } catch (error) { stream.destroy(error); return; }
      if (stream.destroyed) return;
      offered = true;
      stream.write(payload, () => {
        // macOS needs the complete frame in the receive buffer before the write side closes.
        settleTimer = setTimeout(() => stream.end(), process.platform === "darwin" ? 150 : 0);
      });
    });
    stream.once("error", (cause) => {
      if (offered) resolve();
      else reject(cause.statusCode ? cause : Object.assign(
        new Error("Claude Desktop 会话连接已变更，请刷新后重试。", { cause }),
        { statusCode: 409, code: "CLAUDE_STEER_REJECTED" },
      ));
    });
    stream.once("close", () => {
      clearTimeout(settleTimer);
      if (offered) resolve();
      else reject(Object.assign(new Error("Claude Desktop 会话连接已关闭。"), { statusCode: 409 }));
    });
  });
}

export function claudeDesktopResumeUrl(sessionId) {
  return process.platform === "darwin" && UUID.test(sessionId || "") ? "claude://resume?session=" + sessionId : "";
}
