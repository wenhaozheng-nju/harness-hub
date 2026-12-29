import { requestsExactOutput, requestsImplementedFix } from "./assistant-task-intent.mjs";

const REPEATED = /复犯|复发|重犯|犯过|老犯|反复|反反复复|屡教不改|(?:怎么|为什么|为啥)又|老是|总是|一直.{0,8}(?:失败|报错|卡|坏|不行|不生效|出问题|点不动|选不了)|还是.{0,8}(?:失败|报错|卡|坏|不行|不生效|出问题|点不动|选不了|没修好|出现|重复|空)|同一(?:个)?(?:问题|错误|故障)|回归失败|之前.{0,12}(?:修过|修了)|又.{0,10}(?:坏|失败|报错|出现|离线|漏|卡|没|有(?:这个)?问题|重复|空)|(?:回退|回归)了|\b(?:regression|regressed|recurrence|recurring|recurred|same (?:bug|issue|error)|happened again|(?:fails|failed|broken) again|keeps failing|fixed (?:this|it|before|already))\b/i;
const REVIEW = /排查|核查|复核|定位|检查|调查|\b(?:audit|check|debug|diagnose|inspect|investigate|review)\b/i;
const EXPLICIT_MEMORY = /(?<![\w@./-])@(?:kb|memory):[a-z0-9]/i;
const FILE_REFERENCE = /(?<![\w./:@-])(?:[a-z]:)?\/?(?:[\w.@-]+\/)+[\w.@-]+\.[a-z0-9]+\b/gi;
const MEASURED = new Set(["confirmed", "partial", "regressed"]);
const HARNESS_SCOPES = new Set(["codex", "openclaw", "copilot", "claude-code", "antigravity", "gemini", "muse"]);
const GLOBAL_SCOPES = new Set(["shared", "cross-harness", "local", "macos", "local-mac", "mac-local", "private-harness-hub"]);
const HARNESS_NAMES = /\b(?:codex|openclaw|copilot(?:-api)?|claude(?:-code|-mac|-win|-desktop)?|antigravity|gemini|muse|harness[- ]hub|browseros|asset[- ]?tracker|quant[- ]?job|quant[- ]?order|ios|ipad|iphone|nas|smb|icloud|ipa|mihomo|tailscale|emby)\b|统一记忆|共享知识库|知识库|工具流|工作流|反重力|量化|清仓|减仓|台账|持仓/g;
const SYMPTOMS = [
  /插话|\bsteer(?:ing|ed)?\b/i,
  /双向同步|\b(?:bidirectional[- ]sync|duplex)\b/i,
  /权限|\bpermissions?\b/i,
  /卡住|卡顿|冻结|\b(?:freeze|stalled?|hang|lag)\b/i,
  /截断|\btruncat/i,
  /超时|\btimeout/i,
  /同步|写入|读取|\b(?:sync|writeback|readback)\b/i,
  /重复|重影|\bduplicat/i,
  /空流|空回复|空输出|无回复|未收到模型回复|\bempty[- ]?(?:stream|reply|result|output)\b|ede_diagnostic/i,
  /乱序|错位|错乱|顺序|\border(?:ing)?\b/i,
  /挂载|eexist|eperm|\bsmb\b|\btcc\b/i,
  /配额|额度|重置|刷新|\b(?:quota|reset|refresh)\b/i,
  /弹窗|选项|点不动|选不了|点击|热区|\b(?:modal|tappable|touch[- ]?target|selection)\b/i,
  /429|限流|\brate[- ]?limit\b/i,
  /反反复复|反复|复犯|复发|屡教不改|防复发|门禁|召回|复盘|\b(?:recurrence|anti[- ]recurrence|guardrail|recall|reflection)\b/i,
];
const MAX_MATCHES = 2;

const norm = (value) => String(value || "").toLowerCase().replace(/_/g, "-");
const normPath = (value) => norm(value).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
function normAnchor(raw) {
  const v = norm(raw).replace(/\s+/g, "-");
  if (v === "反重力") return "antigravity";
  if (v === "统一记忆" || v === "共享知识库" || v === "知识库" || v === "工具流" || v === "工作流" || v === "harness-kb") return "harness-memory";
  if (v === "量化" || v === "清仓" || v === "减仓" || v === "持仓" || v === "quant-job") return "quant-job";
  if (v === "台账" || v === "assettracker" || v === "asset-tracker") return "asset-tracker";
  if (v === "ipad" || v === "iphone") return "ios";
  if (v.startsWith("claude")) return "claude";
  if (v.startsWith("copilot")) return "copilot";
  return v;
}
const oneLine = (value, limit, scrub) => scrub(String(value || "")).replace(/\s+/g, " ").trim().slice(0, limit);
const list = (value) => Array.isArray(value) ? value : [];
const framed = (...lines) => ["<hub-memory-recall>", "【统一记忆 · 历史排障记录】", ...lines, "</hub-memory-recall>"].join("\n");

export function planMemoryRecall(input) {
  const prompt = String(input || "").trim().slice(0, 6000);
  if (!prompt || requestsExactOutput(prompt) || EXPLICIT_MEMORY.test(prompt) ||
      /(?:不要|禁止|无需|不用|别)\s*(?:读取|使用|调用|查(?:阅|询)?|参考)?\s*(?:统一记忆|知识库|harness-kb)|\b(?:do not|don't|never)\s+(?:use|read|consult|query)\s+(?:the\s+)?(?:memory|knowledge base|kb)\b/i.test(prompt)) return null;
  const repeated = REPEATED.test(prompt);
  const stripped = prompt.replace(/https?:\/\/[^\s`"'<>]+/gi, " ");
  const paths = stripped.replace(/\\/g, "/").match(FILE_REFERENCE) || [];
  const files = [...new Set(paths.map(normPath))].slice(0, 8);
  const fixOrReview = requestsImplementedFix(prompt) || REVIEW.test(prompt);
  const normPrompt = norm(stripped);
  const hasAnchorAndSymptom = fixOrReview &&
    Boolean(normPrompt.match(HARNESS_NAMES)?.length) &&
    SYMPTOMS.some((pattern) => pattern.test(stripped));
  if (!repeated && !(files.length && fixOrReview) && !hasAnchorAndSymptom) return null;
  return { prompt: norm(prompt), files, repeated, fixOrReview };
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
  const semanticEnabled = Boolean(plan.repeated || plan.fixOrReview);
  const harnessNames = semanticEnabled ? [...new Set((plan.prompt.match(HARNESS_NAMES) || []).map(normAnchor))] : [];
  const symptoms = harnessNames.length ? SYMPTOMS.filter((pattern) => pattern.test(plan.prompt)) : [];
  for (let id of [...namedIds]) {
    const seen = new Set();
    while (typeof memory.aliases?.[id] === "string" && !seen.has(id)) {
      seen.add(id);
      id = norm(memory.aliases[id]);
      namedIds.add(id);
    }
  }

  const WORKSPACE_SCOPE_ALIASES = {
    "asset-tracker": "asset-tracker-app",
    "harness-hub": "control-nas",
    "quant-job": "quant-job",
    "quant-order": "quant-order-code",
  };

  for (const entry of memory.entries) {
    const scope = norm(entry?.scope || "shared");
    const scopeAlias = WORKSPACE_SCOPE_ALIASES[scope] || "";
    const repoScoped = !HARNESS_SCOPES.has(scope) && (
      (/^[a-z0-9-]+$/.test(scope) && (namedWorkspace.endsWith("/" + scope) || (scopeAlias && namedWorkspace.endsWith("/" + scopeAlias)))) ||
      scope.includes("harness hub") ||
      scope.includes("harness-hub")
    );
    const scopeAllowed = GLOBAL_SCOPES.has(scope) || scope === norm(harness) || repoScoped;
    if (typeof entry?.id !== "string" || !scopeAllowed || entry.transfer_mode === "setting-specific") continue;
    const measured = list(entry.attempts).filter(isMeasured);
    const latest = measured.at(-1);
    if (!latest) continue;
    const measuredFiles = measured.flatMap((attempt) => list(attempt.files));
    const references = (measuredFiles.length ? measuredFiles : list(entry.canonical_files)).map(normPath);
    const explicit = namedIds.has(norm(entry.id)) ? 500 : 0;
    const pathMatch = pathScore(plan.files, references, namedWorkspace);
    let phrase = semanticEnabled ? phraseScore(plan.prompt, entry.problem, entry.entry_kind === "guardrail") : 0;
    if (symptoms.length) {
      const title = norm(entry.id + " " + entry.domain + " " + entry.problem);
      const titleHarnesses = new Set((title.match(HARNESS_NAMES) || []).map(normAnchor));
      const entryDomain = norm(entry.domain);
      if (entryDomain === "harness-memory") titleHarnesses.add("harness-memory");
      else if (entryDomain === "harness-hub") titleHarnesses.add("harness-hub");
      else if (entryDomain === "quant-job") titleHarnesses.add("quant-job");
      else if (entryDomain === "asset-tracker") titleHarnesses.add("asset-tracker");
      const matchedAnchors = harnessNames.filter((name) => titleHarnesses.has(name));
      const matchedSymptoms = symptoms.filter((pattern) => pattern.test(title));
      if (matchedAnchors.length && matchedSymptoms.length) {
        const latestDate = String(latest?.provenance?.date || "");
        const recencyBonus = latestDate >= "2026-12-26" ? 6 : latestDate >= "2026-12-20" ? 3 : 0;
        const semanticScore = 40 + matchedAnchors.length * 10 + matchedSymptoms.length * 18 + recencyBonus;
        phrase = Math.max(phrase, semanticScore);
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
    const priorRegressed = measured.slice(0, -1).reverse().find((att) => att?.observed?.status === "regressed");
    records.push({
      problemId: entry.id,
      attemptId: latest.id,
      status,
      problem: oneLine(entry.problem, 200, scrub),
      approach: oneLine(latest.rationale, 220, scrub),
      evidence: oneLine(latest.observed.summary, 260, scrub),
      pending: oneLine([...unresolved].join("、"), 160, scrub),
      ...(priorRegressed ? { avoid: oneLine(`${priorRegressed.id}: ${priorRegressed.observed?.summary || priorRegressed.rationale || ""}`, 160, scrub) } : {}),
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
