export function inspectTaskIntent(prompt) {
  const text = String(prompt || "");
  const readOnly = /(?:read[- ]?only|do not (?:edit|change|modify)|don't (?:edit|change|modify)|only inspect|no (?:code )?changes|只读|(?:不要|不用|先不|无需|别)(?:改|动)|仅排查|只(?:查|分析|检查))/i.test(text);
  const offline = /(?:no network|do not (?:use the network|connect)|air.gap|offline|断网|离线|不要联网|禁止联网|禁网)/i.test(text);
  const network = /(?:network|internet|https?:|endpoint|api\b|connectivity|connection|dns\b|ssh\b|fetch|request|download|gateway|联网|网络|网关|连接|接口|请求|下载|线上|远程)/i.test(text);
  const explicitlyFull = /(?:danger-full-access|full access|完全访问|全权限|无沙箱)/i.test(text);
  return { readOnly, network: !offline && network, explicitlyFull: explicitlyFull && !readOnly, offline };
}

export function namesWorkspace(prompt, name) {
  const text = String(prompt || "").toLowerCase();
  const normalized = String(name || "").toLowerCase().trim();
  if (normalized.length < 2) return false;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(^|[^a-z0-9_-])" + escaped + "($|[^a-z0-9_-])").test(text);
}

export function refersToAssistantProject(prompt) {
  return namesWorkspace(prompt, "harness-hub") ||
    /harness(?:\s+|_)hub|统一助手|统一工作台|统一指挥台/i.test(String(prompt || ""));
}

export function explicitlyContinuesLinkedWork(prompt) {
  return /(?:继续(?:刚才|上一|这个|该|同一)|接着(?:刚才|上一|这个|该)|(?:continue|resume)\s+(?:the\s+)?(?:same|previous|last|existing|this)(?:\s|$))/i
    .test(String(prompt || ""));
}
