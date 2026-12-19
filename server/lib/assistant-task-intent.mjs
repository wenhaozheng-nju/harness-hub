export function inspectTaskIntent(prompt) {
  const text = String(prompt || "");
  const noEditsEnglish =
    /\b(?:do not|don['’]t|never)\s+(?:edit|change|modify)(?:\s+(?:(?:any|the|this|that|these|those)\s+)?(?:files?|code|source|anything)\b|(?=\s*(?:[.,;!?]|$)))|\bno (?:code )?changes\b/i.test(
      text
    );
  const noEditsChinese =
    /(?:(?:不要|不用|先不|无需|禁止|别|不)(?:修改|更改|改动|改)(?:(?:任何|现有|这个|那个|这些|那些|该|此|相关)?(?:代码|源码|源代码|文件)|任何内容)?|(?:不要|不用|先不|无需|禁止|别)动(?:(?:任何|现有|这个|那个|这些|那些|该|此|相关)?(?:代码|源码|源代码|文件)|任何内容)?|(?<![卡点拉滚拖滑移纹丝一停冻僵])不动(?:(?:任何|现有|这个|那个|这些|那些|该|此|相关)?(?:代码|源码|源代码|文件)|任何内容))(?=\s*(?:[，。；、！？,.!?;]|只(?:读|查|排查|分析|检查)|仅|$))/.test(
      text
    );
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
