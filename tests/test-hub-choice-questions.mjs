import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHubServer } from "../server/index.mjs";
import {
  HUB_CHOICE_INSTRUCTION,
  buildHubChoiceFollowup,
  parseHubChoiceQuestions,
} from "../server/lib/hub-choice-questions.mjs";

const colors = {
  id: "color", question: "选哪种颜色？", multiSelect: true,
  options: [{ label: "琥珀色", value: "east, amber", description: "暖色" }, { label: "钴蓝色", value: "Cobalt" }],
};
const shapes = {
  id: "shape", question: "Choose a shape", multiSelect: false,
  options: [{ label: "Circle", value: "shape-1" }, { label: "Triangle", value: "shape-2" }],
};
const fenced = (questions) => "```harness-hub-question\n" + JSON.stringify({ questions }) + "\n```";

test("text-only workbench choices submit the selected values to the same conversation", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "hub-choice-http-"));
  const seen = [];
  const hub = await createHubServer({ host: "127.0.0.1", port: 0, noMdns: true, localOnly: true, dataDir,
    memory: {}, discovery: {}, adapters: {
      startTurn(harness, { sessionId = `${harness}-choice-conversation`, onEvent, prompt }) {
        seen.push({ harness, sessionId, prompt });
        onEvent({ type: "turn.started", sessionId });
        const reply = prompt.startsWith("My selections") ? "Choices accepted" : fenced([colors, shapes]);
        onEvent({ type: "turn.completed", sessionId, reply });
        return { sessionId, reply };
      },
    } });
  t.after(async () => { await hub.stop(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const request = (route, body) => fetch(hub.url + route, { headers: {
    "Content-Type": "application/json", Origin: hub.url,
  }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });

  for (const harness of ["gemini", "muse", "ollama"]) {
    const start = await request(`/api/sessions/${harness}/send`, { prompt: "Offer test choices" });
    assert.equal(start.status, 200);
    const { sessionId } = await start.json();
    const choicesRoute = `/api/interactions?harness=${harness}&sessionId=${sessionId}`;
    const [card] = (await (await request(choicesRoute)).json()).interactions;
    assert.equal(card.method, "harness-hub/choice");
    assert.deepEqual(card.questions[0].options.map(({ value }) => value), ["east, amber", "Cobalt"]);
    const answerRoute = `/api/sessions/${harness}/${sessionId}/interactions/${encodeURIComponent(card.requestId)}/respond`;
    const answers = { color: { answers: ["east, amber", "Cobalt"] }, shape: { answers: ["shape-1"] } };
    assert.equal((await request(answerRoute.replace(sessionId, "wrong-session"), { answers })).status, 404);
    assert.equal((await request(answerRoute, { answers: { ...answers, shape: { answers: ["Circle"] } } })).status, 400);
    assert.equal((await request(answerRoute, { answers })).status, 200);
    assert.equal((await request(answerRoute, { answers })).status, 404);
    assert.deepEqual((await (await request(choicesRoute)).json()).interactions, []);
    assert.equal(seen.at(-1).sessionId, sessionId);
    assert.deepEqual(JSON.parse(seen.at(-1).prompt.split("\n")[1]).answers, [
      { id: "color", values: ["east, amber", "Cobalt"] }, { id: "shape", values: ["shape-1"] },
    ]);
  }
});

test("an explicit terminal choice block creates native-style controls and preserves labels and original values", () => {
  const prose = "Example command:\n```sh\nls -l\n```\nPick your color and shape.";
  const parsed = parseHubChoiceQuestions(prose + "\n\n" + fenced([colors, shapes]) + "\n");
  assert.equal(parsed.text, prose);
  assert.deepEqual(parsed.questions[0], { ...colors, options: [colors.options[0], { ...colors.options[1], description: "" }],
    allowFreeform: false, isOther: false });
  assert.equal(parsed.questions[1].multiSelect, false);
  assert.equal(parseHubChoiceQuestions(fenced([colors]).replaceAll("\n", "\r\n")).questions[0].id, "color");
  assert.equal(parseHubChoiceQuestions(HUB_CHOICE_INSTRUCTION), null, "The example followed by instructions is not a request");
});

test("no cards are built from prose, quotations, code examples, incomplete responses, or malformed JSON", () => {
  const block = fenced([colors]);
  for (const text of [
    "Choose one:\n1. Amber\n2. Cobalt",
    block.replaceAll(/^/gm, "> "),
    "````md\n" + block + "\n````",
    "~~~md\n" + block + "\n~~~",
    block.slice(0, -3),
    block + "\nSome trailing prose.",
    block + "\n" + block,
    "```harness-hub-question\n{bad json}\n```",
    "```harness-hub-question\n" + " ".repeat(17_000) + "{}\n```",
    '```harness-hub-question\n{"kind":"approval","questions":' + JSON.stringify([colors]) + "}\n```",
  ]) assert.equal(parseHubChoiceQuestions(text), null, text.slice(0, 100));

  for (const questions of [
    [], [colors, colors], [colors, shapes, { ...shapes, id: "a" }, { ...shapes, id: "b" }],
    [{ ...colors, id: "__proto__" }], [{ ...colors, id: ["color"] }], [{ ...colors, id: "constructor" }],
    [{ ...colors, multiSelect: "true" }], [{ ...colors, options: [colors.options[0], colors.options[0]] }],
    [{ ...colors, options: [{ label: "Amber", value: "has\ncontrol" }, colors.options[1]] }],
    [{ ...colors, options: [{ label: "Amber", value: "untrimmed " }, colors.options[1]] }],
  ]) assert.equal(parseHubChoiceQuestions(fenced(questions)), null);
});

test("follow-up carries only verified option values with exact single- and multi-select cardinality", () => {
  const { questions } = parseHubChoiceQuestions(fenced([colors, shapes]));
  const answers = { color: { answers: ["east, amber", "Cobalt"] }, shape: { answers: ["shape-1"] } };
  const submit = (values) => buildHubChoiceFollowup(questions, { action: "submit", answers: values });
  assert.deepEqual(JSON.parse(submit(answers).split("\n").at(-1)), { answers: [
    { id: "color", values: ["east, amber", "Cobalt"] }, { id: "shape", values: ["shape-1"] },
  ] });
  assert.equal(buildHubChoiceFollowup(questions, { answers }), submit(answers), "The native app omits the action field");
  assert.equal(buildHubChoiceFollowup(questions, { decision: "approve", answers }), null);
  assert.equal(buildHubChoiceFollowup(questions, { action: "dismiss", answers }), null);
  for (const invalid of [
    { ...answers, color: { answers: ["琥珀色"] } }, { ...answers, color: { answers: ["east, amber", "east, amber"] } },
    { ...answers, color: { answers: [] } }, { ...answers, color: { answers: ["cobalt"] } },
    { ...answers, shape: { answers: ["shape-1", "shape-2"] } }, { ...answers, shape: { answers: [1] } },
    { ...answers, extra: { answers: ["wrong question"] } }, { color: answers.color },
  ]) assert.equal(submit(invalid), null);
});
