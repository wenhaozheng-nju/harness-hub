#!/usr/bin/env node
import net from "node:net";

const socketPath = process.argv[2];
if (!socketPath?.startsWith("/")) process.exit(0);

let size = 0;
const chunks = [];
for await (const chunk of process.stdin) {
  size += chunk.length;
  if (size > 64 * 1024) process.exit(0);
  chunks.push(chunk);
}
const payload = Buffer.concat(chunks).toString("utf8").trim();
let request;
try { request = JSON.parse(payload); } catch { process.exit(0); }
if (request?.hook_event_name !== "PreToolUse" || request.tool_name !== "AskUserQuestion") process.exit(0);

const socket = net.createConnection(socketPath);
socket.setTimeout(125_000, () => socket.destroy());
socket.on("error", () => socket.destroy());
socket.on("connect", () => socket.write(payload + "\n"));
try {
  size = 0;
  const response = [];
  for await (const chunk of socket) {
    size += chunk.length;
    if (size > 128 * 1024) process.exit(0);
    response.push(chunk);
  }
  const decision = JSON.parse(Buffer.concat(response).toString("utf8"));
  if (decision?.hookSpecificOutput?.hookEventName === "PreToolUse") console.log(JSON.stringify(decision));
} catch {
  // Without a Hub answer, keep Claude's own question dialog available.
}
