import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import zlib from "node:zlib";
import { createCodexAdapter, parseCodexRollout } from "../server/adapters/codex.mjs";

async function createFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hub-codex-rollouts-"));
  let db = null;
  t.after(async () => {
    try {
      db?.close();
    } catch {}
    await fs.rm(root, { recursive: true, force: true });
  });
  const codexHome = path.join(root, ".codex");
  const archivedRoot = path.join(codexHome, "archived_sessions");
  await fs.mkdir(archivedRoot, { recursive: true });
  db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)");
  const addThread = (id, file, archived = 1) => db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(id, file, archived);
  const mockCodexBin = path.join(root, "mock-codex");
  await fs.writeFile(
    mockCodexBin,
    `#!${process.execPath}\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"race-thread"}));\nconsole.log(JSON.stringify({type:"turn.failed",error:{message:"Thread race-thread is archived"}}));\nprocess.exit(1);\n`,
    { mode: 0o755 }
  );
  const stateDir = path.join(root, "hub");
  const codex = createCodexAdapter({ config: { codexHome, codexBin: mockCodexBin, stateDir, workspaces: [root] } });
  return { archivedRoot, addThread, codex, stateDir };
}

function transcript(text) {
  return JSON.stringify({
    type: "response_item",
    payload: { id: "fixture-message", type: "message", role: "assistant", content: text }
  }) + "\n";
}

test("concurrent cold directory and detail requests share native rollout reads", async (t) => {
  const { archivedRoot, codex } = await createFixture(t);
  const sessions = path.join(archivedRoot, "..", "sessions");
  await fs.mkdir(sessions);
  const firstPath = path.join(sessions, "rollout-first.jsonl");
  const secondPath = path.join(sessions, "rollout-second.jsonl");
  await fs.writeFile(firstPath, transcript("first reply"));
  await fs.writeFile(secondPath, transcript("second reply"));
  const [firstReadPath, secondReadPath] = await Promise.all([fs.realpath(firstPath), fs.realpath(secondPath)]);

  const open = fs.open;
  const reads = new Map();
  t.mock.method(fs, "open", (file, ...args) => {
    reads.set(file, (reads.get(file) || 0) + 1);
    return open(file, ...args);
  });
  const [directory, first, second] = await Promise.all([
    codex.listSessions(),
    codex.getSessionDetail("first"),
    codex.getSessionDetail("second"),
  ]);
  assert.deepEqual(new Set(directory.map(({ id }) => id)), new Set(["first", "second"]));
  assert.equal(first.messages.at(-1)?.text, "first reply");
  assert.equal(second.messages.at(-1)?.text, "second reply");
  assert.equal(reads.get(firstReadPath), 1);
  assert.equal(reads.get(secondReadPath), 1);

  await fs.writeFile(firstPath, transcript("fresh reply after reopening"));
  const [refreshed, reopened] = await Promise.all([codex.listSessions(), codex.getSessionDetail("first")]);
  assert.equal(refreshed.find(({ id }) => id === "first")?.preview, "fresh reply after reopening");
  assert.equal(reopened.messages.at(-1)?.text, "fresh reply after reopening");
  assert.equal(reads.get(firstReadPath), 2);
  assert.equal(reads.get(secondReadPath), 1);
});

test("rollout tool calls and outputs retain the exact native turn", () => {
  const rows = [
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-a" } },
    { type: "response_item", payload: { type: "custom_tool_call", call_id: "call-a", name: "exec", input: "node widget.mjs" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call-a", output: "7\nexit code 0" } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-a" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-b" } },
    { type: "response_item", payload: { type: "function_call", call_id: "call-b", name: "exec", arguments: "node --test widget.test.mjs" } },
  ];
  const parsed = parseCodexRollout(rows.map((row) => JSON.stringify(row)).join("\n"), { path: "/fixture/rollout.jsonl" });
  assert.equal(parsed.messages[0].turnId, "turn-a");
  assert.match(parsed.messages[0].text, /7\nexit code 0/);
  assert.equal(parsed.messages[1].turnId, "turn-b");
});

test("rollout preserves native message roles, phases, and ordering through a steered turn", () => {
  const message = (id, role, content, phase) => ({
    type: "response_item", payload: { type: "message", id, role, content, phase },
  });
  const rows = [
    { type: "event_msg", payload: { type: "task_started", turn_id: "native-turn" } },
    message("prompt", "user", "First request"),
    message("progress", "assistant", "Checking the fixture", "commentary"),
    message("steer", "user", "One more condition"),
    message("final", "assistant", "Finished checking the fixture", "final_answer"),
    { type: "event_msg", payload: { type: "task_complete", turn_id: "native-turn", last_agent_message: "Finished checking the fixture" } },
  ];
  const { messages } = parseCodexRollout(rows.map((row) => JSON.stringify(row)).join("\n"), { path: "rollout.jsonl" });
  assert.deepEqual(messages.map(({ id, role, phase, turnId }) => [id, role, phase, turnId]), [
    ["prompt", "user", undefined, "native-turn"],
    ["progress", "assistant", "commentary", "native-turn"],
    ["steer", "user", undefined, "native-turn"],
    ["final", "assistant", "final_answer", "native-turn"],
  ]);
});

test("rollout hides the native side-conversation boundary and preserves genuine user messages", () => {
  const boundary = "Side conversation boundary.\n\nEverything before this boundary is inherited history from the parent thread. Fixture context.";
  const user = (id, text, kind) => ({
    type: "response_item",
    payload: { type: "message", id, role: "user", content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] } },
  });
  const rows = [
    { type: "event_msg", payload: { type: "turn_aborted", turn_id: "parent-turn" } },
    user("codex-boundary", boundary, "unknown"),
    { type: "event_msg", payload: { type: "task_started", turn_id: "side-turn" } },
    user("quoted-boundary", boundary, "user.text"),
    user("legacy-unknown", "Question from older history", "unknown"),
    { type: "response_item", payload: { type: "message", id: "side-reply", role: "assistant", content: "Reply to the side conversation" } },
  ];
  const { messages } = parseCodexRollout(rows.map((row) => JSON.stringify(row)).join("\n"), { path: "rollout.jsonl" });
  assert.deepEqual(messages.map((item) => item.id), ["quoted-boundary", "legacy-unknown", "side-reply"]);
  assert.ok(messages.every((item) => item.turnId === "side-turn"));
});

test("archived SQLite paths can be read through the native ID and Hub alias", async (t) => {
  const { archivedRoot, addThread, codex, stateDir } = await createFixture(t);
  const archivedPath = path.join(archivedRoot, "rollout-archived.jsonl");
  await fs.writeFile(archivedPath, transcript("archived reply"));
  addThread("archived-native", archivedPath);
  const nativeDetail = await codex.getSessionDetail("archived-native");
  assert.equal(nativeDetail.session.id, "archived-native");
  assert.equal(nativeDetail.canReply, false);
  assert.equal(nativeDetail.messages[0]?.text, "archived reply");
  const hubSessions = path.join(stateDir, "sessions", "codex");
  await fs.mkdir(hubSessions, { recursive: true });
  await fs.writeFile(path.join(hubSessions, "archived-alias.json"), JSON.stringify({
    session: { id: "archived-alias", harness: "codex", status: "idle", updatedAtMs: 0 },
    cliSessionId: "archived-native",
    messages: []
  }));
  for (const id of ["archived-native", "archived-alias"]) {
    const detail = await codex.getSessionDetail(id);
    assert.equal(detail.session.id, "archived-alias");
    assert.equal(detail.session.status, "archived");
    assert.equal(detail.canReply, false);
    assert.equal(detail.messages[0]?.text, "archived reply");
    await assert.rejects(codex.startTurn({ sessionId: id, prompt: "Continue" }), { statusCode: 409 });
  }
  assert.deepEqual(await codex.listSessions(), []);
});

test("SQLite rollouts fall back between plain and compressed paths with bounded zstd reads", {
  skip: typeof zlib.zstdCompressSync !== "function"
}, async (t) => {
  const { archivedRoot, addThread, codex } = await createFixture(t);
  const oldPath = path.join(archivedRoot, "rollout-compressed.jsonl");
  const compressedPath = oldPath + ".zst";
  await fs.writeFile(compressedPath, zlib.zstdCompressSync(transcript("first reply")));
  addThread("compressed-native", oldPath);
  assert.equal((await codex.getSessionDetail("compressed-native")).messages[0]?.text, "first reply");
  await fs.writeFile(compressedPath, zlib.zstdCompressSync(transcript("next reply")));
  assert.equal((await codex.getSessionDetail("compressed-native")).messages[0]?.text, "next reply");

  const forcedFallback = path.join(archivedRoot, "rollout-oversized.jsonl");
  await fs.writeFile(forcedFallback, transcript("plain fallback"));
  addThread("oversized-native", forcedFallback + ".zst");
  await fs.writeFile(forcedFallback + ".zst", zlib.zstdCompressSync(Buffer.from(
    " ".repeat(32 * 1024 * 1024) + "\n" + transcript("must not read")
  )));
  assert.equal((await codex.getSessionDetail("oversized-native")).messages[0]?.text, "plain fallback");
});

test("an archive race on CLI resume rejects before a turn is announced", async (t) => {
  const { archivedRoot, addThread, codex } = await createFixture(t);
  const rolloutPath = path.join(archivedRoot, "rollout-race.jsonl");
  await fs.writeFile(rolloutPath, transcript("prior reply"));
  addThread("race-thread", rolloutPath, 0);
  const events = [];
  await assert.rejects(codex.startTurn({
    sessionId: "race-thread", prompt: "Continue", onEvent: (event) => events.push(event)
  }), { statusCode: 409 });
  assert.deepEqual(events, []);
  assert.equal((await codex.getSessionDetail("race-thread")).messages.length, 1);
});

test("rollout request_user_input calls and outputs render readable Q&A summaries", async (t) => {
  const { archivedRoot, addThread, codex } = await createFixture(t);
  const rolloutPath = path.join(archivedRoot, "rollout-qna.jsonl");
  const lines = [
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-04-18T10:00:00.000Z",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call-qna-1",
        arguments: JSON.stringify({
          questions: [
            {
              id: "deploy_env",
              header: "Target Env",
              question: "Which environment should receive the release?",
              options: [
                { label: "Staging", description: "Canary verification cluster" },
                { label: "Production", description: "Primary customer cluster" },
              ],
            },
          ],
        }),
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-04-18T10:00:05.000Z",
      payload: {
        type: "function_call_output",
        call_id: "call-qna-1",
        output: JSON.stringify({
          answers: {
            deploy_env: { answers: ["Staging"] },
          },
        }),
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-04-18T10:00:08.000Z",
      payload: {
        type: "custom_tool_call",
        name: "functions.request_user_input_async",
        call_id: "call-qna-2",
        input: JSON.stringify({
          questions: [{ id: "confirm_note", question: "Provide release tag" }],
        }),
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-04-18T10:00:10.000Z",
      payload: {
        type: "custom_tool_call_output",
        call_id: "call-qna-2",
        output: JSON.stringify({
          answers: { confirm_note: ["v1.4.0-rc1"] },
        }),
      },
    }),
  ];
  await fs.writeFile(rolloutPath, lines.join("\n") + "\n");
  addThread("qna-thread", rolloutPath, 0);

  const detail = await codex.getSessionDetail("qna-thread");
  assert.equal(detail.messages.length, 2);

  assert.equal(detail.messages[0].role, "assistant");
  assert.equal(detail.messages[0].title, "Interactive Question");
  assert.equal(detail.messages[0].collapsible, false);
  assert.match(detail.messages[0].text, /\*\*Interactive Question\*\*/);
  assert.match(detail.messages[0].text, /1\. \[Target Env\] Which environment should receive the release\?/);
  assert.match(detail.messages[0].text, /- \*\*Staging\*\* — Canary verification cluster/);
  assert.match(detail.messages[0].text, /- Answer: Staging/);

  assert.equal(detail.messages[1].role, "assistant");
  assert.equal(detail.messages[1].title, "Interactive Question");
  assert.match(detail.messages[1].text, /1\. Provide release tag/);
  assert.match(detail.messages[1].text, /- Answer: v1\.4\.0-rc1/);
});

test("async questions display native titles, string options, and their matched answer", async (t) => {
  const { archivedRoot, addThread, codex } = await createFixture(t);
  const rolloutPath = path.join(archivedRoot, "rollout-async-qna.jsonl");
  const item = (payload) => JSON.stringify({ type: "response_item", payload });
  const reply = (callId, answer) => ({ type: "message", role: "user", id: `reply-${callId}`, content: [{ type: "input_text",
    text: `<send_user_message_question_reply>\n${JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", callId, 0]), answer }])}\n</send_user_message_question_reply>`,
  }] });
  const prompt = item({ type: "function_call", name: "request_user_input_async", call_id: "async-call", arguments: JSON.stringify({ questions: [{ title: "Which device can run the UI test?", options: ["Phone", "Tablet"] }] }) });
  const ack = item({ type: "function_call_output", call_id: "async-call", output: '{"accepted":true}' });
  await fs.writeFile(rolloutPath, [prompt, ack].join("\n"));
  addThread("async-qna-thread", rolloutPath, 0);

  let detail = await codex.getSessionDetail("async-qna-thread");
  assert.equal(detail.messages[0].phase, "interaction");
  assert.match(detail.messages[0].text, /Which device can run the UI test\?[\s\S]+\*\*Tablet\*\*/);
  assert.match(detail.messages[0].text, /Sent to the originating client/);
  assert.doesNotMatch(detail.messages[0].text, /\{"accepted":true\}/);

  await fs.appendFile(rolloutPath, "\n" + [item(reply("async-call", "Tablet")), item(reply("different-call", "Phone"))].join("\n"));
  detail = await codex.getSessionDetail("async-qna-thread");
  assert.match(detail.messages[0].text, /Answer: Tablet/);
  assert.doesNotMatch(detail.messages[0].text, /Answer: Phone|Sent to the originating client/);
  assert.ok(!detail.messages.some((message) => message.id === "reply-async-call"));
  assert.ok(detail.messages.some((message) => message.id === "reply-different-call"));
});
