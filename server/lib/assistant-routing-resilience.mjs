import fs from "node:fs";
import path from "node:path";
import { isMaiModel, normalizeModelKey } from "./model-scoring.mjs";

const NEGATED_MODEL_PREFIX_RE =
  /(?:不|不要|别|先别|再别|禁止|请勿|勿|无需|非|\bdon['’]t\b|\bdo not\b|\bnever\b)(?:\s*(?:再|先|去|继续|默认|直接|优先))*\s*$/i;

const EXPLICIT_MODEL_ALIASES = [
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:azure[\s/-]*)?(?:gpt[-\s]*)?6\.3[-\s]*astra\b|(?:调用|使用|用)\s*6\.3\s*astra/i, canonical: "gpt-6.3-astra" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:gpt[-\s]*)?6\.2[-\s]*sol\b/i, canonical: "gpt-6.2-sol" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:azure[\s/-]*)?(?:gpt[-\s]*)?6\.2[-\s]*astra\b/i, canonical: "gpt-6.2-astra" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*mai[-\s]*code[-\s]*2\.1\b/i, canonical: "mai-code-2.1" },
  { re: /(?:调用|使用|用|通过|走|切(?:换)?到|指定|\buse\b|\bwith\b|\bvia\b)\s*(?:(?:gemini[_-]app\s*\/\s*)?gemini[-\s]*app[-\s]*neon\b|gemini[-\s]*app[-\s]*proxy\b|(?:gemini\s*app\s*)?翻译中继)/i, canonical: "gemini-app-neon" },
  { re: /(?:调用|使用|用|通过|走|切(?:换)?到|指定|\buse\b|\bwith\b|\bvia\b)\s*(?:gemini[_-]app\s*\/\s*)?gemini[-\s]*app[-\s]*(?:hydrogen|helium)\b/i, canonical: "gemini-app-hydrogen" },
  { re: /(?:调用|使用|用|通过|走|切(?:换)?到|指定|\buse\b|\bwith\b|\bvia\b)\s*(?:gemini[_-]app\s*\/\s*)?gemini[-\s]*app[-\s]*auto\b/i, canonical: "gemini-app-auto" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:gemini[-\s]*4[-\s]*)?carbon\b/i, canonical: "gemini-4-carbon" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:gemini[-\s]*4[-\s]*)?neon\b/i, canonical: "gemini-4-neon" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:gemini[-\s]*4[-\s]*)?hydrogen\b/i, canonical: "gemini-4-hydrogen" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:gemini[-\s]*)?helium\b/i, canonical: "gemini-helium" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:claude[-\s]*)?opus[-\s]*5[-.\s]*5\b/i, canonical: "claude-opus-5-5" },
  { re: /(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*(?:claude[-\s]*)?sonnet[-\s]*5[-.\s]*5\b/i, canonical: "claude-sonnet-5-5" },
];

export function matchModelInCatalog(requestedModel, availableModels = []) {
  const req = String(requestedModel || "").trim();
  if (!req || !Array.isArray(availableModels) || !availableModels.length) return null;
  const lower = req.toLowerCase();
  const exact =
    availableModels.find((m) => String(m?.id || "").toLowerCase() === lower) ||
    availableModels.find((m) => String(m?.shortId || "").toLowerCase() === lower);
  if (exact) return exact;
  const reqCanonical = normalizeModelKey(req).canonical;
  if (!reqCanonical) return null;
  return availableModels.find((m) => {
    const id = String(m?.id || "");
    return normalizeModelKey(id).canonical === reqCanonical || id.toLowerCase().endsWith("/" + lower);
  }) || null;
}

export function detectRequestedModel(prompt, availableModels = []) {
  const text = String(prompt || "");
  if (!text.trim()) return "";
  for (const { re, canonical } of EXPLICIT_MODEL_ALIASES) {
    const m = re.exec(text);
    if (!m) continue;
    const prefix = text.slice(Math.max(0, m.index - 18), m.index);
    if (NEGATED_MODEL_PREFIX_RE.test(prefix)) continue;
    if (Array.isArray(availableModels) && availableModels.length) {
      const hit = matchModelInCatalog(canonical, availableModels);
      if (hit) return hit.id;
    }
    return canonical;
  }
  for (const match of text.matchAll(/(?:调用|使用|用|切(?:换)?到|指定|\buse\b|\bwith\b)\s*([a-z0-9][a-z0-9._:/-]*(?:\[1m\])?)/gi)) {
    if (isMaiModel(match[1]) && !NEGATED_MODEL_PREFIX_RE.test(text.slice(Math.max(0, match.index - 18), match.index))) {
      return match[1];
    }
  }
  return matchRequestedModel(text, availableModels);
}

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

export function detectRequestedHarness(prompt) {
  const text = String(prompt || "");
  const mentions = text.matchAll(
    /(?:使用|用|交给|发给|派发?给|委派给?|转接(?:给|到)|切换到|让|叫|\buse\b|\b(?:send|delegate|dispatch|hand off) (?:this |it |the task )?to\b)\s*(codex|(?:github\s+)?copilot|openclaw|antigravity|反重力|claude(?:\s+code)?|gemini|muse|ollama|demo)(?![a-z0-9-])/gi
  );
  const match = [...mentions].find((m) => {
    const index = m.index ?? 0;
    const preceding = text.slice(0, index);
    const following = text.slice(index + m[0].length, index + m[0].length + 16);
    if (/^(?:使用|用)/i.test(m[0]) && /^\s*(?:时的?|的时候|过程|期间)/.test(following)) return false;
    return !/(?:不|不要|别|禁止|请勿|勿|无需|不必|不能|不得|不允许|don't|do not|never)\s*$/i.test(preceding) &&
      !/(?:之前|上次|曾经|以前|历史上|先前|原来|过去|为什么|为啥|怎么(?:会|老是|总是|都)?|是不是|是否|previously|last time|why)\s*$/i.test(preceding.slice(-24));
  });
  const name = match?.[1].toLowerCase() || "";
  if (name.includes("copilot")) return "copilot";
  if (name.includes("claude")) return "claude";
  if (name === "反重力") return "antigravity";
  return name;
}

const SELF_REFERENTIAL_BRIDGE_MENTION_RE =
  /\b(?:isBrokenWorkerToolBridgeReply|brokenToolBridge|assistant-routing-resilience(?:\.mjs)?)\b|(?:修复|排查|定位)\s*(?:<codex_tool_call>|工具桥接|tool[\s-]*bridge)/i;

export function isBrokenWorkerToolBridgeReply(text, harness = "") {
  const s = String(text || "").trim();
  if (!s) return false;
  if (
    s.length < 220 &&
    /^(?:Sorry,\s*|I['’]m sorry,\s*)?(?:I (?:seem to be encountering|encountered) an error(?:\s+doing what you asked)?|Something went wrong|There was an error|An error occurred)[.!?\s]*(?:(?:Can I try something else for you|Could you try again|Please try again(?: later)?)[.!?\s]*)?$/i.test(s)
  ) {
    return true;
  }
  const withoutFences = s.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|$)/gm, " ");
  const withoutInlineCode = withoutFences.replace(/(`+)([^`\n]+?)\1/g, " ");
  if (SELF_REFERENTIAL_BRIDGE_MENTION_RE.test(withoutFences)) {
    return false;
  }
  if (/<(?:codex_tool_call|tool_call|invoke\b|function_calls)\b[^>]*>[\s\S]*?<\/(?:codex_tool_call|tool_call|invoke|function_calls)>/i.test(withoutInlineCode)) {
    return true;
  }
  if (!harness || ["codex", "copilot", "claude", "antigravity", "gemini", "openclaw"].includes(harness)) {
    const unquoted = withoutFences.replace(/`+/g, "");
    if (
      /(?:当前运行(?:时|环境)|当前会话|当前环境|本轮运行环境|本轮环境|该模型|当前模型)[^。！？\n]{0,40}(?:没有(?:可用的|挂载|接入)?|缺少|不具备|未提供|未挂载|未接入|不支持|无)[^。！？\n]{0,28}(?:(?:本地|本机)[^。！？\n]{0,18}(?:工具|通道|能力|权限|接口|命令)|(?:exec|shell|bash)\s*等?(?:宿主|本地|本机)?工具|宿主(?:执行)?工具|(?:本地|本机)?(?:命令执行|文件(?:系统)?(?:读取|访问)?|执行|终端|shell|bash|exec)\s*(?:工具|通道|能力|权限)|<codex_tool_call>)/i.test(unquoted) ||
      /(?:未接入|缺少)宿主的?\s*<codex_tool_call>\s*(?:执行)?回调/i.test(unquoted) ||
      /无法通过[^。！？\n]{0,36}<codex_tool_call>/i.test(unquoted) ||
      /(?:仍|依然|还是|我)?(?:无法|不能|不支持)(?:在(?:当前|本轮|本)?(?:会话|对话|环境|运行时|上下文)中?)?(?:直接)?(?:执行|输出|发送|生成|调用|使用)\s*<codex_tool_call>/i.test(unquoted) ||
      /(?:对话|消息|提示词)内的?协议声明(?:不会|无法)为网页端挂载宿主(?:执行)?工具/i.test(unquoted) ||
      /(?:没有(?:本地|本机)命令执行工具|无\s*exec\b|缺少(?:本地|本机)\s*exec\b|无法调用(?:本地|本机)命令或文件工具|(?:仍|依然|本轮|当前|我)?(?:无法|不能)[^。！？\n]{0,28}(?:执行(?:本地|本机)命令|访问(?:你的?)?(?:本地|本机)(?:文件|文件系统|目录|路径|命令|工具)?|读取(?:你的?)?(?:本地|本机)[^。！？\n]{0,40}(?:内容|文件|文件系统|目录|路径)?|在宿主上实际运行))/i.test(unquoted) ||
      /\b(?:still\s+)?(?:do not|don['’]t|does not|doesn['’]t|cannot|can['’]t|will not|won['’]t|am unable to|unable to)\s+(?:still\s+)?(?:emit|output|produce|generate|write|send|execute|run|use|perform)\s+(?:a\s+|an\s+|any\s+)?<codex_tool_call>/i.test(unquoted) ||
      /\b(?:runtime|session|environment|sandbox|model)(?:\s+here)?\s+(?:does not|doesn['’]t|do not|don['’]t)\s+have\s+(?:a\s+|an\s+|any\s+)?(?:host[- ]execution\s+bridge|mounted\s+(?:local\s+)?tools?|local\s+(?:tools?|exec|shell|terminal|commands?|filesystem|file\s*system))\b/i.test(unquoted) ||
      /\binstructions\s+(?:in|inside)\s+(?:a\s+|the\s+)?(?:user\s+message|conversation|chat|prompt)\s+(?:cannot|can['’]t|do not|don['’]t)\s+(?:grant|enable|mount|provide)\s+(?:local\s+|host\s+)?(?:tool\s+access|tools?|execution|them)\b/i.test(unquoted) ||
      /\b(?:no local command execution tool|missing local shell\/exec tool|runtime has no exec tool|(?:still\s+)?(?:do not|don['’]t|does not|doesn['’]t|cannot|can['’]t|am unable to|unable to)\s+(?:still\s+)?(?:directly\s+)?(?:have access to|access|read|open|inspect|view|execute|run)\s+(?:the\s+|your\s+|a\s+|any\s+)?local\s+(?:files?|filesystem|file\s+system|director(?:y|ies)|commands?|shell|terminal|exec|tools?)|no\s+(?:local\s+(?:filesystem|file\s*system|files?|shell|command|exec|tools?)|<codex_tool_call>)[^.\n]{0,80}\b(?:access|tool|tools|bridge|callback|available|connected|mounted))\b/i.test(unquoted)
    ) {
      return true;
    }
  }
  return false;
}

