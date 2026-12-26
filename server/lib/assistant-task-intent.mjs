const EDIT_VERB = "(?:修改|更改|改动|改|动)";
const EDIT_OBJECT = "(?:(?:任何|现有|这个|那个|这些|那些|该|此|相关)?(?:代码|源码|源代码|文件)|任何内容)";
// Bare negation needs a file object or an instruction boundary. Phrases like 屡教不改 describe behavior.
const NO_EDITS_CHINESE = new RegExp(
  "(?:" +
    `(?:不要|不用|先不|无需|禁止|别)${EDIT_VERB}${EDIT_OBJECT}?|` +
    `不${EDIT_VERB}${EDIT_OBJECT}|` +
    String.raw`(?:^|[\n。！？，；、,.!?;：:])\s*(?:请\s*)?(?:(?:这次|本次|本轮|这轮)\s*)?(?:暂时?\s*)?不${EDIT_VERB}` +
  String.raw`)(?=\s*(?:[\n，。；、！？,.!?;：:]|只(?:读|排查|查|分析|检查)|仅|$))`
);

export function inspectTaskIntent(prompt) {
  const text = String(prompt || "");
  const noEditsEnglish =
    /\b(?:do not|don['’]t|never)\s+(?:edit|change|modify)(?:\s+(?:(?:any|the|this|that|these|those)\s+)?(?:files?|code|source|anything)\b|(?=\s*(?:[.,;!?]|$)))|\bno (?:code )?changes\b/i.test(
      text
    );
  const noEditsChinese = NO_EDITS_CHINESE.test(text);
  const readOnlyEnglish =
    /\b(?:only inspect|(?:run in|use|stay in|keep (?:it|this)|switch to)\s+(?:a\s+)?read[- ]?only)\b|(?:^|[\n.!?])\s*read[- ]?only\s+(?:audit|check|review|inspection)\b/i.test(
      text
    );
  const readOnlyChinese =
    /(?:^|[\n。！？，；,;])\s*(?:请\s*)?(?:只读(?:地?(?:排查|检查|分析)|模式|$)|仅排查|只(?:查|排查|分析|检查))|(?:使用|切换到|保持|进行|以)\s*只读(?:模式|排查|检查|分析)/.test(
      text
    );
  const readOnly = noEditsEnglish || noEditsChinese || readOnlyEnglish || readOnlyChinese;
  const planOnly =
    /\b(?:use|switch to|stay in)\s+(?:the\s+)?plan mode\b|(?:使用|切换到|保持)\s*(?:plan|规划)\s*模式/i.test(
      text
    );
  const offlineEnglish =
    /(?:\b(?:(?:no|without)\s+(?:network|internet)(?:\s+access)?|(?:do not|don['’]t|never)\s+(?:use\s+(?:the\s+)?(?:network|internet)|connect)|air[- ]gapped|(?:run|work|operate|stay)\s+(?:(?:entirely|strictly)\s+)?offline|(?:run|execute)\s+(?:(?:the|all)\s+)?(?:tests?|checks?|commands?|tools?)\s+offline|offline (?:audit|mode|review|only))\b|(?:^|[\n.!?;])\s*offline[ \t]*(?=[:.,;!?\r\n]|$))/i.test(
      text
    );
  const offlineChinese =
    /(?:^|[\n。！？；;])\s*(?:请\s*)?(?:全程\s*)?(?:离线|断网)(?:排查|检查|运行|执行|(?=\s*[：:，。；]|$))|(?:不要|禁止|不得|勿)\s*联网|禁网/.test(text);
  const offline = offlineEnglish || offlineChinese;
  const network =
    /(?:network|internet|https?:|endpoint|api\b|connectivity|connection|dns\b|ssh\b|fetch|request|download|gateway|联网|网络|网关|连接|接口|请求|下载|线上|远程)/i.test(
      text
    );
  const fullMode = "(?:danger-full-access|full access|bypassPermissions|allow-all|完全访问|全权限|无沙箱)";
  const refusesFull = new RegExp(
    "(?:\\b(?:(?:do not|don['’]t|never)\\s+(?:use|enable|allow|grant|set)\\s+|(?:no|without|avoid|disable|deny|forbid)\\s+)(?:the\\s+)?|(?:不要|不能|不得|禁止|无需|不允许|别)\\s*(?:(?:使用|用|启用|授予|开启|切换到)\\s*)?)" +
      fullMode,
    "i"
  ).test(text);
  const explicitlyFull = !readOnly && !refusesFull && new RegExp(fullMode, "i").test(text);
  return { readOnly, planOnly, network: !offline && network, refusesFull, explicitlyFull, offline };
}

export function namesWorkspace(prompt, name) {
  const text = String(prompt || "").toLowerCase();
  const normalized = String(name || "").toLowerCase().trim();
  if (normalized.length < 2) return false;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(^|[^a-z0-9_-])" + escaped + "($|[^a-z0-9_-])").test(text);
}

export function refersToAssistantProject(prompt) {
  return (
    namesWorkspace(prompt, "harness-hub") ||
    /harness(?:\s+|_)hub|统一助手|统一工作台|统一指挥台/i.test(String(prompt || ""))
  );
}

export function explicitlyContinuesLinkedWork(prompt) {
  return /(?:继续(?:刚才|上一|这个|该|同一)|接着(?:刚才|上一|这个|该)|(?:continue|resume)\s+(?:the\s+)?(?:same|previous|last|existing|this)(?:\s|$))/i.test(
    String(prompt || "")
  );
}

export function requestsExactOutput(prompt) {
  return /(?:只|仅)\s*(?:需|能|允许|可以)?\s*(?:回复|输出|返回)|\b(?:reply|respond|return|output)\s+(?:with\s+)?(?:only|exactly)\b|\b(?:only|exactly)\s+(?:reply|respond|return|output)\b/i.test(prompt);
}

export function requestsImplementedFix(prompt) {
  const intent = inspectTaskIntent(prompt);
  if (intent.readOnly || intent.planOnly || requestsExactOutput(prompt)) return false;
  const request = String(prompt || "").split(/\n【执行与验收补充】/u, 1)[0].trim()
    .replace(/(?:(?:请你?|麻烦|直接|帮我|那你|你)\s*)?(?:派发?给?|交给|委派给?|叫|让)\s*(?:个|一下)?\s*(?:Codex|GitHub Copilot|Copilot|Claude(?: Code)?|Antigravity|反重力|Gemini|OpenClaw)(?:\s*(?:或|或者|还是|\/)\s*(?:Codex|GitHub Copilot|Copilot|Claude(?: Code)?|Antigravity|反重力|Gemini|OpenClaw))?\s*(?:来|去)?[，,：:]?\s*/gi, "，")
    .replace(/^(?:please\s+)?(?:delegate|assign|dispatch)(?:\s+(?:this|the task))?\s+to\s+(?:Codex|GitHub Copilot|Copilot|Claude(?: Code)?|Antigravity|Gemini|OpenClaw)\s+(?:to\s+)?/i, "");
  const explicitImperative = /(?:^|[\n。！？；，,.!?;])\s*(?:(?:那你|你要|你得|你|请你?|帮我|给我|直接|立即|继续|实际|彻底|最终|好好|需要|应该|必须|务必|把|将|排查并|你能|可否|可以|please\b|(?:can|could) you\b)\s*)*(?:修复|修一下|修好|修掉|修正|整体修复|解决(?:这个|该|原始|上一轮|问题)?|优化(?:整体|一下|这个|派活|流程)?|落地(?:修复|修改|改动|(?:一下|这个|该|上述|这些|这次)?\s*(?:改动|修改|修复|方案))?|(?:fix|repair|patch)\b)|(?:需要|应该|请|务必|必须)(?:实际|真正|最终|直接|好好)?(?:落地)?(?:修复|解决|优化|验证|验收)|(?:是不是|有没有).{0,10}(?:bug|问题).{0,8}(?:需要|要)?(?:修|fix)|(?:我需要|你要|必须|直接)落地(?:[啊吧呀！!。，,]|$)|(?:能不能|你能|可否|可以).{0,12}\bfix\b/i.test(request);
  if (explicitImperative) return true;
  const isPureQuestion = /(?:修复了吗|修好了吗|上线了吗|解决了吗|正常了吗|保持最新了吗|是不是.{0,12}(?:卡死|有问题|坏了|正常)|明显卡死了吧|能做成.{0,16}吗|能和.{0,16}同步吗|什么原因|为什么(?:不派|没有使用|没用)|为啥(?:不派|没有使用|没用)|怎么回事|解释一下|说明怎么修复)(?:\s*[？?吗么呢啊]*$)/i.test(request);
  if (isPureQuestion) return false;
  const problemRegression = /(?:明显没修好|为什么修复不了|之前不是修了吗|怎么还有|还是(?:没修好|没好|有(?:这个)?(?:bug|问题|报错)|在(?:反反复复)?(?:出问题|报错|失败|卡住)|卡)|反反复复|一堆(?:bug|问题)|一个很大的问题|怎么(?:bug|问题)这么多|怎么又(?:离线|挂|崩|报错|失败|卡|出问题)|(?:会|好|太)卡[，,。！？!\s]|(?:没|不|未)(?:更新|升级|同步|生效|返回)|也没升级|模型不全|没搞清楚|(?:搞|弄|写|算|显示)错|一直(?:报错|失败|卡住|崩溃|不工作|转圈)|老是(?:报错|失败|卡住|崩溃)|体验不佳|太难懂|崩了|挂了|打不开|连不上|起不来|跑不通|会\s*fail|\b(?:broken|buggy|keeps failing|still failing|still broken|not working|doesn't work|won't start|crashing|regression|needs fixing|out of sync)\b)/i.test(request);
  if (problemRegression && !/^(?:为啥|为什么|怎么会)[^，,。；;]{0,30}[？?]?$/.test(request)) {
    return true;
  }
  return false;
}

export function requestsRepairFollowup(prompt, previousPrompt) {
  const request = String(prompt || "").split(/\n【执行与验收补充】/u, 1)[0].trim();
  const correction = /不要(?:老是|一直|总是)?只读|别只读|只读就结束|还没(?:实际)?修|修复没落地|\b(?:(?:don't|do not)\s+just\s+(?:inspect|review|diagnose|check)|still not fixed)\b/i.test(request);
  if (!requestsImplementedFix(request)) {
    const intent = inspectTaskIntent(request);
    if (intent.readOnly || intent.planOnly || requestsExactOutput(request)) return false;
    return requestsImplementedFix(previousPrompt) && correction;
  }
  return (correction && requestsImplementedFix(previousPrompt)) ||
    /上(?:一|个)?轮|之前|先前|刚才|原(?:始)?(?:任务|需求|问题|会话)|同一(?:个)?(?:任务|会话)|这个问题|把它|\b(?:previous|earlier|same task|that issue|fix it)\b/i.test(request) ||
    /^(?:那你|你要|你得|继续|直接|请)\s*(?:修复|修好|落地)(?:[啊吧呀\s。！!？?，,]|$)/.test(request);
}

export function currentRepairCriteria(criteria, prompt) {
  if (!Array.isArray(criteria) || !requestsImplementedFix(prompt)) return criteria || [];
  return criteria.filter((criterion) => {
    const text = String(criterion || "");
    const diagnosisOnly = /只读|未修改|待执行|修复方案|仅(?:调查|诊断)|diagnos(?:is|e)|do not modify|proposed fix/i.test(text);
    const currentVerification = /实际修复|落地|已修复|测试|入口|读回|implement|apply|verify|readback/i.test(text);
    return !diagnosisOnly || currentVerification;
  });
}

export function requestsRepairVerificationOnly(prompt) {
  const text = String(prompt || "");
  return /(?:已(?:完成|落地|应用).{0,30}(?:改动|修复)|already (?:fixed|applied|implemented))/i.test(text) &&
    /(?:保留现状|不再修改|无需再改|不修改任何文件|仅(?:复核|验证|核对)|只(?:复核|验证)|keep (?:the )?current state|verify only|do not modify)/i.test(text);
}


export function requestsLocalClaude(prompt) {
  const text = String(prompt || "");
  const mentions = text.matchAll(/(?:派发?给|发给|交给|委派给?|调度|让|叫|使用|用|\buse\b|\b(?:dispatch|delegate|send) (?:this |it )?to\b)\s*(?:(?:mac(?:os)?\s*(?:上的?|本机的?|版的?|local\s*)?|(?:本机|本地)(?:的|上)?)\s*claude(?:\s+code)?|claude-mac|claude(?:\s+code)?\s*[(（]?\s*(?:mac(?:os)?|本地|本机)[)）]?)(?![a-z0-9-])/gi);
  return [...mentions].some(({ index }) =>
    !/(?:不|不要|别|禁止|请勿|不能|为什么|为啥|怎么|是否|don't|do not|never|why|how)\s*$/i.test(text.slice(0, index))
  );
}
