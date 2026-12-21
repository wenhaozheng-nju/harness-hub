import fs from "node:fs";
import path from "node:path";

export function extractExplicitWorkspacePath(prompt) {
  const text = String(prompt || "");
  const paths = new Set();
  const pattern = /(?:工作区|工作目录|\bworkspace\b|\bworking directory\b|\bcwd\b)\s*(?:[:：=]\s*)?(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|([^\s,，。；;：！？!?）)】`"'<>]+))/gi;
  for (const match of text.matchAll(pattern)) {
    const preceding = text.slice(0, match.index).split(/[\n，。；,;]/).at(-1);
    if (/(?:严禁|禁止|请勿|不得|不要|不能|别|\b(?:do not|don't|never)\b)[^\n]{0,20}$/i.test(preceding)) continue;
    const candidate = match[1] || match[2] || match[3] || match[4];
    if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)) paths.add(path.normalize(candidate));
  }
  return paths.size === 1 ? [...paths][0] : "";
}

export function requestsSameNativeSession(prompt) {
  const text = String(prompt || "").trim().replace(/^(?:(?:请(?:你)?|麻烦(?:你)?|直接|务必|please)\s*)+/i, "");
  return /^(?:(?:继续|续接|恢复|接着|沿用)[^。！？；，,.!?\n]{0,20}会话|(?:continue|resume) (?:(?:the|this|my|same|existing|previous|native|worker) )*session\b)/i.test(text);
}

export function matchRequestedModel(prompt, models = []) {
  const text = String(prompt || "");
  for (const model of models) {
    const id = String(model?.id || model?.model || model || "").trim();
    if (id.length < 4 || ["auto", "default"].includes(id)) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("(?:调用|使用|用|切(?:换)?到|指定|\\buse\\b|\\bwith\\b)\\s*" + escaped + "(?![a-z0-9._-])", "i");
    const match = re.exec(text);
    if (match && !/(?:不|不要|别|禁止|请勿|勿|无需|非|don't|do not|never)\s*$/i.test(text.slice(Math.max(0, match.index - 12), match.index))) return id;
  }
  return "";
}

export function isMissingCodexResume(error, sessionId) {
  if (!sessionId || error?.statusCode !== 404 || error?.requiresNativeReview || error?.nativeSessionId) return false;
  const message = String(error?.message || "").trim().toLowerCase();
  return ["no rollout found for thread " + sessionId, "thread not found: " + sessionId, "thread " + sessionId + " not found",
    "codex session not found or cannot be resumed: " + sessionId, "codex session not found"].some((entry) => message === entry.toLowerCase());
}

export function replacementForMissingSession(routing, prompt) {
  if (routing.action !== "continue_session" || routing.harness !== "codex" ||
      !path.isAbsolute(routing.projectCwd || "") || requestsSameNativeSession(prompt) ||
      /@session:/i.test(prompt) || /(?:不要|禁止|请勿|不得|无需|别)\s*(?:再|自动)?\s*(?:重试|重跑|续跑|补跑)|\b(?:do not|don['’]t|never)\s+(?:automatically\s+)?(?:retry|rerun)\b/i.test(prompt)) return null;
  if (!fs.statSync(routing.projectCwd, { throwIfNoEntry: false })?.isDirectory()) return null;
  return { ...routing, action: "create_session", targetSessionId: "", targetSessionTitle: "", promptToWorker: prompt,
    assistantReply: "原生会话已不存在，改为在原工作区新建会话。 / The native session no longer exists; a new session will use the original workspace." };
}
