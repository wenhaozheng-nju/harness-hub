import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const MAX_FRAME_BYTES = 64 * 1024;
const WAIT_MS = 120_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// The hook and Hub exchange a single question over a user-private socket.
// An empty response lets Claude continue to its own question dialog.
export function startClaudeDesktopQuestions({ socketPath, createChannel, findOwner, onEvent, hasViewer }) {
  if (!socketPath || !path.isAbsolute(socketPath) || typeof process.getuid !== "function") return null;
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) {
    throw new Error("Claude question socket needs a directory private to the current user");
  }

  const pending = new Map();
  const clients = new Set();
  let closed = false;
  let listeningSocket;
  const server = net.createServer((socket) => {
    if (clients.size >= 24) { socket.end("{}\n"); return; }
    clients.add(socket);
    let data = Buffer.alloc(0);
    let requestId;
    let channel;
    socket.setTimeout(3000, () => socket.end("{}\n"));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clients.delete(socket);
      if (requestId) pending.delete(requestId);
      channel?.clear("native_connection_closed");
    });
    const read = async (chunk) => {
      if (data.length + chunk.length > MAX_FRAME_BYTES) {
        socket.off("data", read);
        socket.end("{}\n");
        return;
      }
      data = Buffer.concat([data, chunk]);
      const newline = data.indexOf(10);
      if (newline < 0) return;
      socket.off("data", read);
      try {
        const request = JSON.parse(data.subarray(0, newline));
        const { session_id: nativeId, tool_use_id: toolId, tool_input: input } = request;
        if (request.hook_event_name !== "PreToolUse" || request.tool_name !== "AskUserQuestion" ||
          !UUID.test(nativeId || "") || typeof toolId !== "string" || !toolId || toolId.length > 200 ||
          !Array.isArray(input?.questions) || !input.questions.length) { socket.end("{}\n"); return; }
        const owner = await findOwner(nativeId);
        const sessionId = owner?.hubSessionId || nativeId;
        if (!owner || !hasViewer(sessionId) || socket.destroyed || socket.writableEnded ||
          [...pending.values()].some((item) => item.nativeId === nativeId && item.toolId === toolId)) {
          socket.end("{}\n");
          return;
        }
        socket.setTimeout(WAIT_MS);
        channel = createChannel({
          runId: randomUUID(), getSessionId: () => sessionId,
          emit(event) {
            if (event.type === "interaction.requested") {
              requestId = event.interaction.requestId;
              pending.set(requestId, { channel, sessionId, nativeId, toolId });
              event.interaction = { ...event.interaction, source: "observer", runId: "", turnId: "" };
              event = { ...event, runId: "" };
            }
            onEvent(event);
          },
          async send(frame) {
            const current = await findOwner(nativeId);
            if (socket.destroyed || socket.writableEnded || !current || current.pid !== owner.pid ||
              current.procStart !== owner.procStart) throw new Error("Claude Desktop question is no longer active");
            const reply = frame.response?.response;
            const decision = reply?.behavior === "allow"
              ? { permissionDecision: "allow", updatedInput: reply.updatedInput }
              : { permissionDecision: "deny", permissionDecisionReason: "The user canceled the question in Harness Hub." };
            const response = { hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } };
            await new Promise((resolve, reject) => {
              socket.write(JSON.stringify(response) + "\n", (error) => error ? reject(error) : resolve());
            });
            socket.end();
          },
        });
        channel.acceptFrame({ type: "control_request", request_id: toolId,
          request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input } });
      } catch {
        if (!socket.destroyed && !socket.writableEnded) socket.end("{}\n");
      }
    };
    socket.on("data", read);
  });
  function listen() {
    if (closed) return;
    server.listen(socketPath, () => {
      if (!closed) {
        try { fs.chmodSync(socketPath, 0o600); } catch { server.close(); }
      }
    });
  }
  server.unref();
  server.on("error", () => server.close());
  const existing = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (!existing) listen();
  else if (existing.isSocket() && existing.uid === process.getuid()) {
    // Keep an active bridge's socket. Only replace a stale socket from a stopped bridge.
    listeningSocket = net.createConnection(socketPath);
    listeningSocket.once("connect", () => listeningSocket.destroy());
    listeningSocket.once("error", (error) => {
      if (error.code !== "ECONNREFUSED" || closed) return;
      try {
        const current = fs.lstatSync(socketPath);
        if (existing.dev !== current.dev || existing.ino !== current.ino) return;
        fs.unlinkSync(socketPath);
        listen();
      } catch {}
    });
  } else {
    throw new Error("Claude question socket path is already in use");
  }

  return {
    async respond(options) {
      const item = pending.get(options.requestId);
      if (!item || item.sessionId !== options.sessionId) return null;
      return item.channel.respond(options);
    },
    close() {
      closed = true;
      listeningSocket?.destroy();
      for (const client of clients) client.destroy();
      server.close();
    },
  };
}
