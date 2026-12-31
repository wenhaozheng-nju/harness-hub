const MAX_QUESTIONS = 3;
const MAX_CHOICES = 6;
const MAX_BLOCK_BYTES = 16_384;
const QUESTION_FENCE = "```harness-hub-question";
const JSON_FENCE = "```json";
const QUESTION_TYPE = "harness-hub-question";
const QUESTION_ID = /^[a-z][a-z0-9_-]{0,31}$/i;
const RESERVED_IDS = new Set(["constructor", "prototype"]);

export const HUB_CHOICE_INSTRUCTION = [
  "When you need me to select options before continuing, you may render them as clickable choices in Harness Hub.",
  "Explain the decision in normal prose if needed. End your reply with one fenced block exactly like this:",
  JSON_FENCE,
  '{"type":"harness-hub-question","questions":[{"id":"color","question":"Which color?","multiSelect":false,"options":[{"label":"Amber","value":"amber"},{"label":"Cobalt","value":"cobalt"}]}]}',
  "```",
  "Use at most 3 questions and 2–6 options each. Use unique short IDs and values. Set multiSelect true only when several options may be selected.",
  "Use this format for ordinary choices only. Follow all normal approval steps for tool use and other protected actions.",
].join("\n");

function boundedText(value, maxLength) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function hasOnlyFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => fields.includes(key));
}

function readQuestion(raw) {
  if (!hasOnlyFields(raw, ["id", "question", "multiSelect", "options"]) || typeof raw.id !== "string" ||
    !QUESTION_ID.test(raw.id) || RESERVED_IDS.has(raw.id) ||
    !boundedText(raw.question, 320) || !Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > MAX_CHOICES ||
    (raw.multiSelect !== undefined && typeof raw.multiSelect !== "boolean")) return null;

  const options = [];
  const values = new Set();
  for (const option of raw.options) {
    if (!hasOnlyFields(option, ["label", "value", "description"]) || !boundedText(option.label, 120) ||
      !boundedText(option.value, 160) || values.has(option.value) ||
      (option.description !== undefined && option.description !== "" && !boundedText(option.description, 240))) return null;
    values.add(option.value);
    options.push({ label: option.label, value: option.value, description: option.description || "" });
  }
  return { id: raw.id, question: raw.question, options, multiSelect: raw.multiSelect === true,
    allowFreeform: false, isOther: false };
}

export function parseHubChoiceQuestions(text) {
  if (typeof text !== "string") return null;
  let open;
  let payload;
  let blockStart;
  let typed;
  for (const marker of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/gm)) {
    const [, delimiter, info] = marker;
    const end = marker.index + marker[0].length;
    if (open) {
      if (delimiter[0] !== open.delimiter[0] || delimiter.length < open.delimiter.length || info.trim()) continue;
      if (open.question || open.json) {
        // A regular JSON example earlier in the response does not contend with the terminal question.
        if (open.json && text.slice(end).trim()) { open = undefined; continue; }
        if (payload !== undefined || marker[0].trim() !== "```" || text.slice(end).trim()) return null;
        if (marker.index - open.end > MAX_BLOCK_BYTES) return null;
        payload = text.slice(open.end, marker.index).trim();
        blockStart = open.start;
        typed = open.json;
      }
      open = undefined;
      continue;
    }
    open = { delimiter, question: marker[0].trim() === QUESTION_FENCE,
      json: marker[0].trim().toLowerCase() === JSON_FENCE, end, start: marker.index };
  }
  if (!payload || Buffer.byteLength(payload) > MAX_BLOCK_BYTES) return null;

  try {
    const raw = JSON.parse(payload);
    if (!hasOnlyFields(raw, typed ? ["type", "questions"] : ["questions"]) ||
      (typed && raw.type !== QUESTION_TYPE) || !Array.isArray(raw.questions) || !raw.questions.length ||
      raw.questions.length > MAX_QUESTIONS) return null;
    const questions = raw.questions.map(readQuestion);
    if (questions.some((question) => !question) || new Set(questions.map(({ id }) => id)).size !== questions.length) return null;
    return { questions, text: text.slice(0, blockStart).trimEnd() };
  } catch {
    return null;
  }
}

export function buildHubChoiceFollowup(questions, body) {
  if ((body?.action !== undefined && body.action !== "submit") || body?.decision !== undefined ||
    !body?.answers || typeof body.answers !== "object" || Array.isArray(body.answers) ||
    Object.keys(body.answers).length !== questions.length) return null;

  const answers = [];
  for (const question of questions) {
    if (!Object.hasOwn(body.answers, question.id)) return null;
    const values = body.answers[question.id]?.answers;
    if (!Array.isArray(values) || !values.length || values.length > question.options.length ||
      (!question.multiSelect && values.length !== 1) || new Set(values).size !== values.length ||
      values.some((value) => !question.options.some((option) => option.value === value))) return null;
    answers.push({ id: question.id, values });
  }
  return "My selections for your previous questions are in this JSON. Please continue using these selections.\n" +
    JSON.stringify({ answers });
}
