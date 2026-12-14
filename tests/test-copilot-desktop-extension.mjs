import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const sessionId = "28d12acc-b6cc-41af-a1dd-2d5a1185acd2";

test("Desktop extension admits immediate sends only for the matching activity", async (t) => {
  const root = await fs.mkdtemp("/tmp/hhs-");
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const packageDir = path.join(root, "node_modules", "@microsoft", "copilot-sdk");
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(path.join(packageDir, "package.json"),
    JSON.stringify({ type: "module", exports: { "./extension": "./index.js" } }));
  await fs.writeFile(path.join(packageDir, "index.js"), `
    import { appendFileSync } from "node:fs";
    export async function joinSession() {
      return {
        sessionId: ${JSON.stringify(sessionId)},
        on(handler) {
          const receive = (event) => {
            handler(event);
            process.send("event");
          };
          process.on("message", receive);
          return () => process.off("message", receive);
        },
        async send(args) {
          appendFileSync(process.env.TEST_NATIVE_MESSAGES, JSON.stringify(args) + "\\n");
          return "native-message-id";
        },
      };
    }
  `);
  const extension = path.join(root, "extension.mjs");
  await fs.copyFile(new URL("../bin/copilot-desktop-extension.mjs", import.meta.url), extension);
  const messages = path.join(root, "native-messages.json");
  const env = { ...process.env, COPILOT_HOME: root, TEST_NATIVE_MESSAGES: messages };
  await fs.writeFile(messages, "");
  const runtime = spawn(process.execPath, ["--input-type=module", "-e", `
    await import("./extension.mjs");
    process.send("ready");
  `], { cwd: root, env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => runtime.kill());
  const [ready] = await once(runtime, "message");
  assert.equal(ready, "ready");

  const helper = fileURLToPath(new URL("../bin/copilot-desktop-steer.mjs", import.meta.url));
  const send = (target, turn) => new Promise((resolve, reject) => {
    const processCall = execFile(process.execPath, [helper, "--send", target, turn], { env, timeout: 5000 },
      (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    processCall.stdin.end("steer this message");
  });
  assert.equal((await send(sessionId, "desktop:idle")).code, "COPILOT_DESKTOP_TURN_CHANGED");
  assert.equal((await send("d384329a-be87-4a43-9a7c-99fa12941b40", "desktop:idle")).statusCode, 503);
  const emit = async (event) => {
    const confirmation = once(runtime, "message");
    runtime.send(event);
    const [status] = await confirmation;
    assert.equal(status, "event");
  };
  await emit({ type: "assistant.turn_start", data: { interactionId: "native-turn" } });
  assert.equal((await send(sessionId, "desktop:stale-turn")).code, "COPILOT_DESKTOP_TURN_CHANGED");
  assert.deepEqual(await send(sessionId, "desktop:native-turn"), { ok: true, messageId: "native-message-id" });
  await emit({ type: "session.idle" });
  assert.equal((await send(sessionId, "desktop:native-turn")).code, "COPILOT_DESKTOP_TURN_CHANGED");
  const calls = (await fs.readFile(messages, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, "immediate");
  assert.equal(calls[0].prompt, "steer this message");
  assert.match(calls[0].clientTurnId, /^[a-f0-9-]+$/);
});
