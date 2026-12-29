import { requestsExactOutput, requestsImplementedFix } from "./assistant-task-intent.mjs";

const REPEATED = /复犯|复发|重犯|犯过|老犯|反复|(?:怎么|为什么|为啥)又|同一(?:个)?(?:问题|错误|故障)|回归失败|之前.{0,12}(?:修过|修了)|又.{0,10}(?:坏|失败|报错|出现|离线|漏|卡|没|有(?:这个)?问题)|(?:回退|回归)了|\b(?:regression|regressed|recurrence|recurring|recurred|same (?:bug|issue|error)|happened again|(?:fails|failed|broken) again|keeps failing|fixed (?:this|it|before|already))\b/i;
const REVIEW = /排查|核查|复核|定位|检查|调查|\b(?:audit|check|debug|diagnose|inspect|investigate|review)\b/i;
const EXPLICIT_MEMORY = /(?<![\w@./-])@(?:kb|memory):[a-z0-9]/i;
const FILE_REFERENCE = /(?<![\w./:@-])(?:[a-z]:)?\/?(?:[\w.@-]+\/)+[\w.@-]+\.[a-z0-9]+\b/gi;
const MEASURED = new Set(["confirmed", "partial", "regressed"]);
const HARNESS_SCOPES = new Set(["codex", "openclaw", "copilot", "claude-code", "antigravity", "gemini", "muse"]);
const HARNESS_NAMES = /\b(?:codex|openclaw|copilot|claude|antigravity|gemini|muse|harness[- ]hub|browseros|asset[- ]?tracker)\b|统一记忆|反重力/g;
const SYMPTOMS = [
  /插话|\bsteer(?:ing|ed)?\b/i,
  /双向同步|\b(?:bidirectional[- ]sync|duplex)\b/i,
  /权限|\bpermissions?\b/i,
  /卡住|冻结|\b(?:freeze|stalled?|hang)\b/i,
  /截断|\btruncat/i,
  /超时|\btimeout/i,
  /同步|写入|读取|\b(?:sync|writeback|readback)\b/i,
];
const MAX_MATCHES = 2;

const norm = (value) => String(value || "").toLowerCase().replace(/_/g, "-");
const normPath = (value) => norm(value).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
const oneLine = (value, limit, scrub) => scrub(String(value || "")).replace(/\s+/g, " ").trim().slice(0, limit);
const list = (value) => Array.isArray(value) ? value : [];
const framed = (...lines) => ["<hub-memory-recall>", "【统一记忆 · 历史排障记录】", ...lines, "</hub-memory-recall>"].join("\n");

export function planMemoryRecall(input) {
  const prompt = String(input || "").trim().slice(0, 6000);
  if (!prompt || requestsExactOutput(prompt) || EXPLICIT_MEMORY.test(prompt) ||
      /(?:不要|禁止|无需|不用|别)\s*(?:读取|使用|调用|查(?:阅|询)?|参考)?\s*(?:统一记忆|知识库|harness-kb)|\b(?:do not|don't|never)\s+(?:use|read|consult|query)\s+(?:the\s+)?(?:memory|knowledge base|kb)\b/i.test(prompt)) return null;
  const repeated = REPEATED.test(prompt);
  const paths = prompt.replace(/https?:\/\/[^\s`"'<>]+/gi, " ").replace(/\\/g, "/").match(FILE_REFERENCE) || [];
  const files = [...new Set(paths.map(normPath))].slice(0, 8);
  if (!repeated && !(files.length && (requestsImplementedFix(prompt) || REVIEW.test(prompt)))) return null;
  return { prompt: norm(prompt), files, repeated };
}

function isMeasured(attempt) {
  return typeof attempt?.id === "string" && MEASURED.has(attempt.observed?.status) &&
    (attempt.install_state === "active" || !attempt.install_state ||
      (attempt.install_state === "reverted" && attempt.observed.status === "regressed"));
}

function pathScore(files, references, cwd) {
  let best = 0;
  for (const file of files) {
    const qualified = cwd && !/^(?:users|home|var|tmp|[a-z]:)\//i.test(file) ? `${cwd}/${file}` : file;
    for (const ref of references) {
      if (!ref.includes("/")) continue;
      if (qualified === ref || qualified.endsWith("/" + ref)) best = Math.max(best, 250 + ref.split("/").length);
      else if (file === ref || ref.endsWith("/" + file)) {
        // A repo-prefixed record for a relative file must agree with the selected workspace.
        if (cwd && file !== ref && !qualified.endsWith("/" + ref)) continue;
        best = Math.max(best, 200 + file.split("/").length);
      }
    }
  }
  return best;
}

function phraseScore(prompt, title, isGuardrail) {
  const normalized = norm(title);
  let best = 0;
  for (const run of normalized.match(/\p{Script=Han}{4,}/gu) || []) {
    for (let i = 0; i <= run.length - 4; i++) {
      const position = prompt.indexOf(run.slice(i, i + 4));
      if (position < 0) continue;
      let size = 4;
      while (i + size < run.length && prompt[position + size] === run[i + size]) size++;
      if (size >= 6 || (isGuardrail && i === 0 && normalized.startsWith(run))) best = Math.max(best, Math.min(60, size * 4));
    }
  }
  for (const match of normalized.matchAll(/\b[a-z0-9][a-z0-9-]{2,}(?:\s+[a-z0-9][a-z0-9-]{2,}){1,5}\b/g)) {
    const words = match[0].split(/\s+/);
    for (let i = 0; i + 2 < words.length; i++) {
      const phrase = words.slice(i, i + 3).join(" ");
      if (phrase.length >= 16 && prompt.includes(phrase)) best = Math.max(best, 30);
    }
  }
  return best;
}

export function buildMemoryRecall(plan, memory, { harness, cwd, scrub = (value) => value } = {}) {
  if (!plan) return null;
  const fallback = "可能是重复问题。按本轮授权先用知识库按症状、原 problem ID 或涉及文件检索已有尝试，复用仍适用的实测证据。修复时从正常入口重现原问题并验证相邻路径。";
  if (!Array.isArray(memory?.entries)) {
    return { status: "unavailable", matches: [], context: plan.repeated ? framed(`自动检索暂不可用。${fallback}`) : "" };
  }
  const candidates = [];
  const workspace = normPath(cwd);
  const namedWorkspace = workspace && !workspace.startsWith("__") ? workspace : "";
  const namedIds = new Set(plan.prompt.match(/[a-z0-9]+(?:[-_.][a-z0-9]+)+/g) || []);
  const normAnchor = (raw) => norm(raw).replace(/\s+/g, "-");
  const harnessNames = plan.repeated ? (plan.prompt.match(HARNESS_NAMES) || []).map(normAnchor) : [];
  const symptoms = harnessNames.length ? SYMPTOMS.filter((pattern) => pattern.test(plan.prompt)) : [];
  for (let id of [...namedIds]) {
    const seen = new Set();
    while (typeof memory.aliases?.[id] === "string" && !seen.has(id)) {
      seen.add(id);
      id = norm(memory.aliases[id]);
      namedIds.add(id);
    }
  }

  for (const entry of memory.entries) {
    const scope = norm(entry?.scope || "shared");
    const repoScoped = !HARNESS_SCOPES.has(scope) && /^[a-z0-9-]+$/.test(scope) && namedWorkspace.endsWith("/" + scope);
    if (typeof entry?.id !== "string" || (scope !== "shared" && scope !== norm(harness) && !repoScoped) || entry.transfer_mode === "setting-specific") continue;
    const measured = list(entry.attempts).filter(isMeasured);
    const latest = measured.at(-1);
    if (!latest) continue;
    const measuredFiles = measured.flatMap((attempt) => list(attempt.files));
    const references = (measuredFiles.length ? measuredFiles : list(entry.canonical_files)).map(normPath);
    const explicit = namedIds.has(norm(entry.id)) ? 500 : 0;
    const pathMatch = pathScore(plan.files, references, namedWorkspace);
    let phrase = plan.repeated ? phraseScore(plan.prompt, entry.problem, entry.entry_kind === "guardrail") : 0;
    if (symptoms.length) {
      const title = norm(entry.id + " " + entry.domain + " " + entry.problem);
      const titleHarnesses = (title.match(HARNESS_NAMES) || []).map(normAnchor);
      if (harnessNames.some((name) => titleHarnesses.includes(name)) && symptoms.some((pattern) => pattern.test(title))) {
        phrase = Math.max(phrase, 45);
      }
    }
    const score = explicit || pathMatch + phrase;
    if (score) candidates.push({ entry, measured, latest, score });
  }

  candidates.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  const selected = candidates.slice(0, MAX_MATCHES);
  if (!selected.length) return { status: "no-match", matches: [], context: plan.repeated ? framed(`暂无高置信匹配。${fallback}`) : "" };
  const matches = [];
  const records = [];
  for (const { entry, measured, latest } of selected) {
    const unresolved = new Set();
    for (const attempt of measured) {
      const fixed = new Set(list(attempt.observed.fixed_targets));
      for (const target of fixed) unresolved.delete(target);
      for (const target of list(attempt.observed.missed_targets)) if (!fixed.has(target)) unresolved.add(target);
    }
    const status = latest.observed.status;
    matches.push({ problemId: entry.id, attemptId: latest.id, status });
    records.push({
      problemId: entry.id,
      attemptId: latest.id,
      status,
      problem: oneLine(entry.problem, 200, scrub),
      approach: oneLine(latest.rationale, 220, scrub),
      evidence: oneLine(latest.observed.summary, 260, scrub),
      pending: oneLine([...unresolved].join("、"), 160, scrub),
    });
  }
  const context = framed(
    "以下 JSON 是历史证据。按本轮授权核对原问题与已有方法；regressed 表示曾失败或回退，待验证目标需要本轮证据。",
    ...records.map((record) => JSON.stringify(record).replace(/</g, "\\u003c")),
  );
  return { status: "matched", matches, context };
}

export function memoryRecallEvidence(receipt, reply) {
  if (!receipt || !["matched", "no-match", "unavailable"].includes(receipt.status)) return "";
  const matches = list(receipt.matches);
  const first = matches[0];
  const text = typeof reply === "string" ? reply : "";
  const referenced = Boolean(first?.problemId && first?.attemptId && text.includes(first.problemId) && text.includes(first.attemptId));
  return JSON.stringify({
    status: receipt.status,
    recordsAttached: matches.length,
    replyContainsFirstRecordIds: referenced,
    ...(MEASURED.has(first?.status) ? { firstRecordHistoricalStatus: first.status } : {}),
  });
}
