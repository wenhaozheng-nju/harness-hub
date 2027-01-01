import { randomUUID } from "node:crypto";
import { normalizeUserInputAnswers } from "./interactions.mjs";

export const CODEX_ASYNC_QUESTION_METHOD = "codex/asyncQuestion";
const REPLY_TAG = "send_user_message_question_reply";

export function readCodexAsyncQuestionReplies(text) {
  const wrapper = text.trim().match(/^<send_user_message_question_reply>\s*([\s\S]+?)\s*<\/send_user_message_question_reply>$/);
  if (!wrapper) return [];
  try {
    const parsed = JSON.parse(wrapper[1]);
    return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((row) => {
      let key;
      try { key = JSON.parse(row?.questionItemId); } catch { return []; }
      if (!Array.isArray(key) || key.length !== 3 || key[0] !== "request_user_input_async" ||
          typeof key[1] !== "string" || !Number.isSafeInteger(key[2]) || key[2] < 0 ||
          typeof row.answer !== "string" || !row.answer.trim()) return [];
      return [{ itemId: key[1], index: key[2], answer: row.answer }];
    });
  } catch {
    return [];
  }
}

export function codexAsyncQuestion({ sessionId, turnId, itemId, questions, answered, createdAtMs }) {
  const pending = questions.flatMap((question, index) => {
    const title = question?.title || question?.question;
    if (typeof title !== "string" || !title.trim() || answered.has(index)) return [];
    return [{ id: String(index), question: [title, question.description].filter(Boolean).join("\n"),
      options: Array.isArray(question.options) ? question.options : [], allowFreeform: true }];
  });
  if (!pending.length) return null;
  return {
    requestId: `codex-async:${sessionId}:${turnId}:${itemId}`,
    harness: "codex",
    sessionId,
    turnId,
    method: CODEX_ASYNC_QUESTION_METHOD,
    kind: "user_input",
    title: "Codex · 交互提问",
    questions: pending,
    actions: [{ id: "submit", label: "提交回答", style: "primary" }],
    details: { itemId, canDismiss: false },
    isBlocking: false,
    source: "observer",
    createdAtMs,
  };
}

export function codexAsyncQuestionInput(interaction, body) {
  const answers = normalizeUserInputAnswers(body.answers ?? body.answer, interaction.questions);
  const rows = interaction.questions.map((question) => ({
    questionItemId: JSON.stringify(["request_user_input_async", interaction.details.itemId, Number(question.id)]),
    question: question.question,
    answer: answers[question.id]?.answers?.[0],
  }));
  if (String(body.action || "submit") !== "submit" || rows.some((row) => !row.answer)) return null;
  return [{ type: "text", text: `<${REPLY_TAG}>\n${JSON.stringify(rows)}\n</${REPLY_TAG}>`, text_elements: [] }];
}

export async function sendCodexAsyncQuestionReply(call, interaction, input, resume) {
  const threadId = interaction.sessionId;
  const latest = (await call("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }))?.data?.[0];
  const params = { threadId, clientUserMessageId: randomUUID(), input };
  if (latest?.status === "inProgress") {
    if (latest.id !== interaction.turnId) return null;
    const result = await call("turn/steer", { ...params, expectedTurnId: latest.id });
    return result?.turnId === latest.id ? result.turnId : null;
  }
  if (!latest) return null;
  if (latest.id !== interaction.turnId) {
    const saved = await call("thread/items/read", { threadId, turnId: interaction.turnId, itemIds: [interaction.details.itemId] });
    if (!saved?.data?.some(({ turnId, item }) => turnId === interaction.turnId && item?.id === interaction.details.itemId &&
        item.type === "agentMessage" && item.questions?.length)) return null;
  } else if (latest.status !== "completed") {
    return null;
  }
  const resumed = await resume(threadId);
  if (resumed?.thread?.id !== threadId || resumed.thread.status?.type === "active") return null;
  const started = await call("turn/start", { ...params, turnTrigger: "send_user_message_async_question" });
  return started?.turn?.id || null;
}

export function createCodexAsyncQuestions(emit) {
  const pending = new Map();
  const accepted = new Map();

  function sync(sessionId, interaction, reason = "native_updated") {
    const previous = pending.get(sessionId);
    if (interaction?.requestId === accepted.get(sessionId)) interaction = null;
    if (previous && previous.requestId !== interaction?.requestId) {
      pending.delete(sessionId);
      emit({ type: "interaction.resolved", requestId: previous.requestId, harness: "codex", sessionId, reason });
    }
    if (interaction && JSON.stringify(previous) !== JSON.stringify(interaction)) {
      pending.set(sessionId, interaction);
      emit({ type: "interaction.requested", interaction, harness: "codex", sessionId });
    }
    return pending.get(sessionId);
  }

  function markAccepted(interaction) {
    const { sessionId, requestId } = interaction;
    accepted.delete(sessionId);
    if (accepted.size >= 256) accepted.delete(accepted.keys().next().value);
    accepted.set(sessionId, requestId);
    if (pending.get(sessionId)?.requestId === requestId) sync(sessionId, null, "responded");
  }

  return { sync, markAccepted, get: (sessionId) => pending.get(sessionId) };
}
