// Recent replies may have drifted from the session's purpose, so use its title
// as topic evidence. Recency, project names and harness names only rank matches.
const GENERIC_WORDS = /\b(?:antigravity|agy|codex|copilot|claude|gemini|openclaw|muse|harness[-_ ]?hub|harness|please|help|check|look|into|review|status|update|fix|repair|issue|task|session|continue|resume|latest|what|where|how|the|and|for|with|this|that|from|have|you|your)\b|反重力|帮我|麻烦你?|看一下|看下|查一下|请问|有没有|怎么样|怎么回事|什么情况|到哪了|有结果|这次|刚才|上一轮|这个|那个|现在|目前|继续|接着|排查|检查|调查|核查|核对|复核|查看|查询|问题|修复|处理|进度|流程|状态|筛选|现有|最新|轮次|更新|时间|产出|产物|结果|任务|会话|项目|工作区|输出|回报|谢谢/gi;
const PROHIBITED_ACTIONS = /(?:^|[，,。！？；;\n])\s*(?:不要|不|请勿|禁止|不得|别)\s*(?:(?:自动|再次|擅自)\s*)?(?:触发|修改|改动|重跑|运行|执行|发布|上传|投稿|写入|提交|删除|重启|同步|发送|联网|访问)[^，,。！？；;\n]*|\b(?:do not|don['’]t|never|without)\s+(?:publish|upload|submit|start|trigger|rerun|edit|modify|delete|send|restart)[^,.!?;\n]*/gi;

function topicText(value) {
  return String(value || "").toLowerCase()
    .replace(/https?:\/\/[^\s]+|@session:[^\s]+/gi, " ")
    .replace(GENERIC_WORDS, " ");
}

export function matchingSessionTopics(prompt, { title } = {}) {
  const request = topicText(String(prompt || "").split(/\n【执行与验收补充】/u, 1)[0].replace(PROHIBITED_ACTIONS, " "));
  const label = topicText(title);
  const titleWords = new Set(label.match(/[a-z0-9][a-z0-9_.-]*/g) || []);
  const matches = new Set((request.match(/[a-z0-9][a-z0-9_.-]*/g) || [])
    .filter((word) => word.length >= 3 && /[a-z]/.test(word) && titleWords.has(word)));
  for (const run of request.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let index = 0; index < run.length - 1; index++) {
      const token = run.slice(index, index + 2);
      if (label.includes(token)) matches.add(token);
    }
  }
  return [...matches];
}

export function latestLinkedAssistantSession(thread) {
  const turns = thread?.turns || [];
  for (let index = turns.length - 1; index >= 0; index--) {
    const dispatch = turns[index].dispatches?.at(-1);
    if (dispatch?.sessionId && dispatch.harness && !dispatch.submissionNotStarted) {
      return dispatch.harness + ":" + dispatch.sessionId;
    }
  }
  const linked = thread?.linkedSessions || [];
  return linked.length === 1 ? linked[0].harness + ":" + linked[0].sessionId : "";
}
