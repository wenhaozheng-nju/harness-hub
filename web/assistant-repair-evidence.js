const FILE_RE = /(?:^|[\s/\\\x60"'(:\[])(?:[\w@.-]+[/\\])*[\w@.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|py|sh|json|ya?ml|toml|md|html|css|swift|go|rs|java|kt|sql|conf|plist|xml|ini|env|service)\b/i;
const DIFF_RE = /(?:^|\s)[+-]\s*(?:export|import|const|let|var|function|class|return|if|for|def|async|await|from|package|struct|enum)\b/;
const CHANGE_RE = /(?:新增|接入|补充|移除|修改|更改|改动|改了|修复|修好|修正|应用|实施|落地|部署|重启|切换|更新|配置|变更|写入|提交|推送|补丁|(?:\b(?:added|removed|integrated|changed|updated|modified|patched|fixed|applied|implemented|deployed|restarted|switched|configured|committed|pushed)\b)|\b(?:FIX|diff)\s*:|(?:launchctl|systemctl|kubectl|docker)\s+(?:kickstart|restart|apply|rollout|compose))/i;
const OPERATION_RE = /(?:\b(?:launchctl|systemctl|kubectl|docker)\s+(?:kickstart|restart|apply|rollout|compose)|已(?:部署|重启|切换|更新|配置|应用|实施|落地|修复|修好)\s*(?:到|在|至|服务|进程|配置|版本|PID|端口|系统|实例|网关|桥接)|\b(?:applied|deployed|restarted|switched|configured|committed|pushed)\b.{1,60}\b(?:to|on|in|service|process|config|version|pid|port|instance|gateway|bridge)\b)/i;
const TEST_RE = /(?:测试|单测|单元测试|集成测试|端到端|回归|断言|针对性|专项|冒烟|视口|\b(?:tests?|pytest|unittest|regression|suite|checks?|smoke)\b)/i;
const COUNTED_TEST_PASS_RE = /^\b[1-9]\d*\s+passed(?:,\s*0\s+failed)?[.!]?$/i;
const TEST_TARGET_RE = /(?:\b(?:node|npm|pnpm|yarn|pytest|unittest|cargo|go)\s+|[\w@.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|py|sh)\b|[\x60"']?\d+[\x60"']?\s*\/\s*[\x60"']?\d+[\x60"']?|[\x60"']?\d+[\x60"']?\s*(?:项|个|条|套|组|档|前端|后端|扫描|单测|单元测试|回归|测试|视口|Rust|Node|Swift)|\b\d+\s*(?:tests?|checks?|passed|pass)\b|\b[\w.-]+\s+(?:tests?|suite|regression)\b|\b[\w.-]+\s+(?:回归|测试|断言|单测))/i;
const TEST_RESULT_RE = /(?:通过|全绿|成功|无失败|\b(?:passed|pass|ok|success|succeeded|green)\b|\b(?:exit(?:\s+(?:code|status))?|退出码|退出状态)\s*[:=：]?\s*0\b|\b0\s*(?:failed|errors|failures)|\|\s*[^|]+\|\s*[\x60"']?0[\x60"']?\s*\||[✓✔])/i;
const ENTRY_RE = /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/)|https?:\/\/|\b(?:node|npm|pnpm|yarn|python3?|curl|hub-ask)\s+|入口|界面|页面|前端|\b(?:API|CLI|UI|Mac|NAS)\b|网关|原生会话)/i;
const ENTRY_TARGET_RE = /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/)|https?:\/\/|\b(?:node|npm|pnpm|yarn|python3?|curl|hub-ask)\s+|(?:正常(?:功能)?入口|网关|Mac|NAS|统一助手|Harness Hub|工作台|浏览器|原生会话)(?:入口|界面|页面|会话)?)/i;
const ENTRY_RESULT_RE = /(?:正确(?:值|结果)|一致|匹配|通过|成功|\b(?:the right value|matched|verified|confirmed|ok|success|passed)\b|\bHTTP(?:\/\d(?:\.\d)?)?\s+[1-5]\d{2}\b|[=:＝：]\s*[\x60"']?[^\s,;，。；|]+|\|\s*[\x60"']?[^|\s]+[^|]*\|\s*[\x60"']?[^|\s]+|(?:返回|输出|显示|\b(?:returned|returns|output|shows?|displayed)\b)\s*[:=：]?\s*(?:\d+|[\x60"'][^\x60"']+[\x60"']))/i;

const RELATED_LABEL_RE = /^(?:\*\*)?(?:同类路径排查|related[- ]path (?:check|audit))\s*(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s*/i;
const RELATED_TARGET_RE = /(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/)\S+|\x60(?:[a-z_][\w.:/-]*|\/[^\s\x60]+)(?:\(\))?\x60)/i;
const RELATED_RESULT_RE = /(?:返回|输出|显示|读回|命中|(?:状态|结果)为|\b(?:returned|returns|showed|shows|reported|resolved to)\b)\s*[:：=]?\s*(?:http\s+)?(?:-?\d+(?:\.\d+)?\b|(?:null|undefined|true|false)\b|\x60(?!\s*(?:<[^>]*>|TODO|TBD|(?:all )?passed|ok|全部通过|通过)\s*\x60)[^\x60\n]+\x60)/i;
const RELATED_TEST_RESULT_RE = /(?:用例|\btest(?: case)?\b)\s+\x60[^\x60\n]+\x60\s+(?:通过|passed\b)/i;
const RELATED_SEARCH_RE = /(?:\b(?:rg|grep)\s+|调用点|路由表|注册点|引用搜索|\b(?:call sites?|route table|registrations?|reference search)\b)/i;
const RELATED_SINGLETON_RE = /(?:仅(?:命中|找到)|\b(?:found|matched) only\b)\s*[:：]?\s*/i;

const NEGATIVE = {
  related: /(?:未(?:核查|复核|排查|确认|验证|检查|执行|运行|测试)|缺少|尚待|仍待|(?:计划|打算|准备|需要|待|将要)\s*(?:再|补)?\s*(?:查|核对|核查|复核|排查|检查|用|验证|执行|测|提供)|(?:预期|预计|应当|应该)[^,;，；。]{0,100}(?:返回|输出|显示|命中)|\b(?:not (?:yet )?(?:checked|verified|run|tested)|pending|unverified|incomplete|skipped|(?:plan(?:ned)? to|will|should|expect(?:ed)? to)\s+(?:check|review|verify|audit|search|test|return|show|run))\b)/i,
  change: /(?:未再|尚未|仍未|没有|未曾|未能|不曾|不再|无需|不能|禁止|没|未)\s*(?:再|做|进行|完成|任何|实际|真正|直接)?\s*(?:新增|接入|补充|移除|删除|修改|修正|更改|改(?:动|变|源码|代码|文件|了)?|修复|修好|落地|应用|实施|编辑|写入|提交|推送|部署|重启|切换)|(?:只(?:做了|进行|是)?(?:只读|调查|诊断)|仅(?:做了|进行)?(?:调查|诊断))|\b(?:no (?:source |code )?changes?|unchanged|not (?:yet )?(?:added|removed|integrated|changed|modified|patched|fixed|applied|deployed)|did not (?:add|remove|integrate|change|modify|patch|fix|apply|deploy)|only (?:inspected|diagnosed|reviewed)|read-only)\b/i,
  test: /(?:未|尚未|仍未|没有|未能|没|待|仍需|需要)\s*(?:再|实际|运行|执行|做|进行|完成)?\s*(?:跑|运行|执行|通过|测|验证)|(?:测试|回归|断言|检查)\s*(?:失败|未通过|未跑|未执行|跳过|仍待)|(?:未通过|待跑|未测|未运行|未执行)|\b(?:not (?:yet )?(?:run|executed|passed)|did not (?:run|execute|pass)|haven't (?:run|executed|passed)|(?:tests?|regression|suite|checks?)\s+(?:failed|skipped|pending|not run)|pending|skipped)\b/i,
  readback: /(?:缺少|未|尚未|仍未|没有|未能|待|仍需|需要|没).{0,14}(?:读回|入口|验证|核对|回读|界面|页面)|(?:入口|读回|验证|核对|回读|界面|页面).{0,8}(?:未|失败|待|不完整|仍需)|\b(?:not (?:yet )?(?:verified|checked|read back)|(?:missing|pending|unverified|not run|not checked|failed)\s+(?:(?:the|normal|actual|entry|point|live)\s+)*(?:readback|entry point|endpoint|ui|verification))\b/i,
};

function normalize(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function isRelatedEvidenceLine(line) {
  return RELATED_LABEL_RE.test(normalize(line).replace(/^[-*]\s+/, ""));
}

function relatedEvidenceLine(line) {
  const quote = normalize(line).replace(/^[-*]\s+/, "");
  const label = quote.match(RELATED_LABEL_RE);
  if (!label || quote.length > 400) return "";
  const details = quote.slice(label[0].length);
  if (NEGATIVE.related.test(details)) return "";

  const singleton = details.match(RELATED_SINGLETON_RE);
  if (singleton) {
    const search = details.slice(0, singleton.index);
    const match = details.slice(singleton.index + singleton[0].length);
    return RELATED_SEARCH_RE.test(search) && (FILE_RE.test(match) || RELATED_TARGET_RE.test(match)) ? quote : "";
  }

  if (RELATED_TEST_RESULT_RE.test(details)) return quote;

  const observation = details.match(RELATED_RESULT_RE);
  if (!observation) return "";
  const target = details.slice(0, observation.index);
  return FILE_RE.test(target) || RELATED_TARGET_RE.test(target) ? quote : "";
}

function hasReadbackResult(text) {
  const observations = text.replace(/\[([^\]\n]+)\]\([^\n)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s<>\x60"'，。；|]+/gi, "");
  return ENTRY_RESULT_RE.test(observations) || /(?:均|都)(?:为|是)\s*(?:\x60[^\x60]+\x60|\d+)/i.test(observations);
}

const CHANGE_LOCATION_RE = /(?:\b|\x60)(?::\d+\b|#L\d+\b)/i;
const PENDING_CHANGE_RE = /(?:计划|拟|建议|准备|待|需要|将要)\s*(?:新增|接入|补充|移除|修改|改动|修复|应用|实施|落地|部署)|\b(?:plan(?:ned)?|propos(?:e|ed)|recommend(?:ed)?|pending|intend(?:ed)?|will)\s+(?:to\s+)?(?:add|remove|integrate|change|update|modify|patch|fix|apply|implement|deploy)\b/i;

const TABLE_ACTION_RE = /(?:^(?:本轮\s*)?(?:新增|接入|补充|移除|删除|修复了|修改了|更新了|调整了|替换了)|(?:^|[；;。])\s*(?:本轮\s*)?已(?:新增|接入|补充|移除|删除|修改|修复|应用|实施|落地|部署|更新|调整|切换|提交|推送)|^将[^。；;]{1,100}(?:接入|改为|替换为|迁移到)|^(?:added|removed|integrated|changed|updated|modified|patched|fixed|applied|implemented|deployed)\b)/i;

function changeTableRow(line) {
  const row = normalize(line);
  if (!row.startsWith("|") || row.length > 400 || NEGATIVE.change.test(row) || PENDING_CHANGE_RE.test(row)) return "";
  const cells = row.split("|").map((cell) => cell.trim()).filter(Boolean);
  const locationIndex = cells.findIndex((cell) => FILE_RE.test(cell) && CHANGE_LOCATION_RE.test(cell));
  if (locationIndex === -1) return "";
  return cells.some((cell, index) => index !== locationIndex && TABLE_ACTION_RE.test(cell)) ? row : "";
}

function evidenceContext(source, quote) {
  const text = String(source || "");
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!normalize(line).includes(quote)) continue;
    const segment = line.split(/[；;。]/).find((part) => normalize(part).includes(quote));
    return normalize(segment ?? line);
  }
  return normalize(text);
}

export function matchRepairEvidence(field, value, sources) {
  if (!Object.hasOwn(NEGATIVE, field)) return "";
  const quote = normalize(value);
  if (quote.length < 6 || quote.length > 400 || NEGATIVE[field].test(quote)) return "";
  if (field === "related") {
    const excerpt = quote.replace(/^[-*]\s+/, "");
    for (const source of sources) {
      if (typeof source !== "string") continue;
      for (const line of source.split(/\r?\n/)) {
        const evidence = relatedEvidenceLine(line);
        if (evidence && evidence.includes(excerpt)) return evidence;
      }
    }
    return "";
  }
  if (isRelatedEvidenceLine(quote)) return "";
  if (field === "readback" && /^(?:从)?正常(?:功能)?入口(?:读回|返回|输出|验证|核对)?(?:成功|通过|一致)?[。.!！]?$/i.test(quote)) return "";
  if (field === "readback" && /(?:--test\b|\b(?:pytest|unittest|(?:npm|pnpm|yarn)\s+test)\b)/i.test(quote)) return "";
  for (const rawSource of sources) {
    if (typeof rawSource !== "string") continue;
    // A sibling-path result cannot replace the original entry-point readback or regression.
    const source = rawSource.split(/\r?\n/).map((line) => isRelatedEvidenceLine(line) ? "" : line).join("\n");
    if (!normalize(source).includes(quote)) continue;
    if (field === "change") {
      const containingLines = source.split(/\r?\n/).map(normalize).filter((line) => line.includes(quote));
      const row = containingLines.map(changeTableRow).find(Boolean);
      if (row) return row;
      if (containingLines.length && containingLines.every((line) => line.startsWith("|"))) continue;
    }
    const context = evidenceContext(source, quote);
    if (NEGATIVE[field].test(context) || (field === "change" && PENDING_CHANGE_RE.test(context))) continue;
    const evidence = context.includes(quote) ? context : quote;
    const positive = field === "change"
      ? (FILE_RE.test(quote) && CHANGE_RE.test(evidence)) || DIFF_RE.test(quote) ||
        OPERATION_RE.test(quote)
      : field === "test"
      ? TEST_RE.test(quote) && TEST_TARGET_RE.test(quote) && TEST_RESULT_RE.test(quote)
      : ENTRY_RE.test(quote) && ENTRY_TARGET_RE.test(quote) && hasReadbackResult(quote);
    if (positive) return quote;
  }
  return "";
}

export function sanitizeRepairEvidence(evidence) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return evidence;
  const cleaned = { ...evidence };
  for (const field of Object.keys(NEGATIVE)) {
    const value = typeof evidence[field] === "string" ? evidence[field].trim() : "";
    if (!value) {
      if (field === "related") delete cleaned[field];
      continue;
    }
    if (field !== "related" && isRelatedEvidenceLine(value)) {
      delete cleaned[field];
      continue;
    }
    const historical = field === "change" && !value.startsWith("|") && FILE_RE.test(value) && /:\d+\b/.test(value) &&
      !NEGATIVE.change.test(value) && !PENDING_CHANGE_RE.test(value) ||
      field === "test" && (COUNTED_TEST_PASS_RE.test(value) ||
        (TEST_RE.test(value) && TEST_TARGET_RE.test(value) && TEST_RESULT_RE.test(value) && !NEGATIVE.test.test(value)));
    if (!historical && !matchRepairEvidence(field, value, [value])) delete cleaned[field];
  }
  return cleaned;
}

export function summarizePatchEvidence(text) {
  const raw = String(text || "");
  if (!/\*\*\* (?:Begin Patch|Update File)|diff --git/.test(raw)) return "";
  const lines = raw.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"').split(/\r?\n/).map((line) => line.trim());
  const files = lines.filter((line) => /^(?:\*\*\* Update File:|diff --git)/.test(line)).slice(-2);
  const changes = lines.filter((line) => /^[+-](?![+-])/.test(line)).slice(-4);
  return [...files, ...changes].join(" | ").slice(0, 400);
}

export function summarizeToolEvidence(text) {
  const raw = String(text || "");
  const commands = [...raw.matchAll(/\bcmd\s*:\s*["']([^"']+)["']/g)]
    .map((match) => match[1]).filter((command) => /\b(?:node|npm|pnpm|yarn|python3?|nl|cat|git|curl)\b/.test(command)).slice(-4);
  const outputs = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const value = parsed?.value && typeof parsed.value === "object" ? parsed.value : parsed;
      if (!value || typeof value !== "object" || !("output" in value) && !("exit_code" in value)) continue;
      const output = String(value.output || "").trim();
      const lines = output.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
      const meaningful = lines.filter((item) => /^\d+\s+|^# (?:pass|fail|tests)|^ok \d|^not ok|^\d+(?:\.\d+)?$|^true$|^false$|^null$/i.test(item));
      const compact = (meaningful.length ? meaningful.slice(0, 4) : lines.slice(0, 2)).join("; ").slice(0, 180);
      outputs.push("exit_code=" + String(value.exit_code ?? "") + (compact ? " output=" + compact : ""));
    } catch {}
  }
  return [...commands.map((command) => "cmd=" + command), ...outputs.slice(-4)].join(" | ").slice(0, 900);
}

export function extractRepairEvidenceFromReply(field, workerReply) {
  if (!Object.hasOwn(NEGATIVE, field)) return "";
  if (field === "related") {
    return String(workerReply || "").split(/\r?\n/).map(relatedEvidenceLine).find(Boolean) || "";
  }
  const reply = String(workerReply || "").split(/\r?\n/).filter((line) => !isRelatedEvidenceLine(line)).join("\n");
  if (field === "change") {
    const row = reply.split(/\r?\n/).map(changeTableRow).find(Boolean);
    if (row) return row;
  }
  const segments = reply.split(/\r?\n|[。；;]/).map((part) => part.trim().replace(/^[-*]\s+/, "")).filter(Boolean);
  for (const segment of segments) {
    if (field === "change" && !/:\d+\b/.test(segment) && !DIFF_RE.test(segment) && !OPERATION_RE.test(segment)) continue;
    if (field === "readback" && /(?:--test\b|\b(?:pytest|unittest|(?:npm|pnpm|yarn)\s+test)\b)/i.test(segment)) continue;
    const quote = segment.length <= 400 ? segment : segment.slice(0, 400);
    if (matchRepairEvidence(field, quote, [quote])) return quote;
  }
  return "";
}

export function fallbackRepairEvidence(field, workerReply, toolSummary) {
  const fromReply = extractRepairEvidenceFromReply(field, workerReply);
  if (fromReply) return fromReply;
  if (!["test", "readback"].includes(field)) return "";
  const summary = String(toolSummary || "");
  if (!/exit[_ ]code\s*=\s*0|exit code 0/i.test(summary)) return "";
  const lines = String(workerReply || "").split(/\r?\n/).filter((line) => !isRelatedEvidenceLine(line)).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (!matchRepairEvidence(field, line, [line])) continue;
    const file = line.match(/[\w@.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|py|sh)\b/i)?.[0];
    if (field === "test") {
      if (file && summary.includes(file) && /(?:#\s*pass\s+\d+|#\s*fail\s+0|\bok\s+\d+|passed|success|通过)/i.test(summary)) return line;
    } else if (file && summary.includes(file)) {
      const value = line.match(/(?:=|returned|输出|返回)\s*([^\s,;，。；]+)/i)?.[1];
      if (value && summary.includes("output=" + value)) return line;
    }
  }
  return "";
}
