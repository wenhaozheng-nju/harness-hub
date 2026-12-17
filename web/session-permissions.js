const SESSION_PERMISSIONS = {
  codex: {
    harness: "codex",
    field: "sandbox",
    sessionFields: ["sandbox", "permission"],
    capabilityKey: "sandboxes",
    chatId: "chatCodexSandbox",
    options: [
      { id: "danger-full-access", name: "全权限读写执行" },
      { id: "workspace-write", name: "工作区读写" },
      { id: "read-only", name: "只读安全排查" },
    ],
  },
  copilot: {
    harness: "copilot",
    field: "sandbox",
    sessionFields: ["sandbox", "copilotPermission", "permission"],
    chatId: "chatCopilotSandbox",
    options: [
      { id: "allow-all", name: "全自动执行 (--allow-all)" },
      { id: "sandbox", name: "系统隔离 (--sandbox)" },
    ],
  },
  antigravity: {
    harness: "antigravity",
    field: "agyPermission",
    sessionFields: ["agyPermission", "permissionPreset", "permission"],
    capabilityKey: "permissions",
    chatId: "chatAgyPermission",
    options: [
      { id: "turbo", name: "全权限免审批 (Turbo)" },
      { id: "auto", name: "智能自动 (Auto)" },
      { id: "default", name: "沙箱默认 (Default)" },
      { id: "request_review", name: "逐次人工审批 (Review)" },
    ],
  },
  claude: {
    harness: "claude",
    field: "claudeMode",
    sessionFields: ["claudeMode", "permissionMode", "permission"],
    capabilityKey: "modes",
    chatId: "chatClaudeMode",
    options: [
      { id: "bypassPermissions", name: "全自动执行 (bypassPermissions)" },
      { id: "auto", name: "智能自动 (auto)" },
      { id: "acceptEdits", name: "自动接受编辑 (acceptEdits)" },
      { id: "plan", name: "只读规划 (plan)" },
      { id: "manual", name: "逐次人工审批 (manual)" },
      { id: "dontAsk", name: "仅允许已授权的操作 (dontAsk)" },
    ],
  },
};

const AGY_ALIASES = new Map([
  ["full", "turbo"],
  ["bypass", "turbo"],
  ["eager", "turbo"],
  ["sandbox", "default"],
  ["vetted", "default"],
  ["agent_permission_preset_vetted", "default"],
  ["review", "request_review"],
  ["ask", "request_review"],
]);

const INLINE_SLASH_PERMISSION_MAP = {
  codex: {
    readonly: "read-only",
    full: "danger-full-access",
  },
  copilot: {
    sandbox: "sandbox",
    "allow-all": "allow-all",
  },
  antigravity: {
    turbo: "turbo",
    review: "request_review",
  },
  claude: {
    bypass: "bypassPermissions",
    auto: "auto",
    edits: "acceptEdits",
    plan: "plan",
  },
};

const INLINE_SLASH_EFFORT_ARGS = {
  codex: new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]),
  claude: new Set(["low", "medium", "high", "xhigh", "max"]),
};

const INLINE_SLASH_PASSTHROUGH_CMDS = {
  codex: new Set(["plan", "default"]),
  copilot: new Set(["fleet", "plan", "autopilot", "standard"]),
  antigravity: new Set(["swarm", "cascade"]),
  claude: new Set(),
};

export function getSessionPermissionControl(harness) {
  return Object.hasOwn(SESSION_PERMISSIONS, harness) ? SESSION_PERMISSIONS[harness] : undefined;
}

export function parseSessionPermissionValue(harnessOrControl, value) {
  if (typeof value !== "string") return "";
  const control = typeof harnessOrControl === "string" ? getSessionPermissionControl(harnessOrControl) : harnessOrControl;
  if (!control) return "";
  const raw = value.trim().toLowerCase();
  if (!raw) return "";
  if (control.harness === "claude" && raw === "default") return "manual";
  const normalized = control.harness === "antigravity"
    ? AGY_ALIASES.get(raw) || raw.replace(/^agent_permission_preset_/, "")
    : raw;
  const matched = control.options.find((option) => option.id.toLowerCase() === normalized);
  return matched ? matched.id : "";
}

export function resolveSessionPermission(harness, session) {
  const control = getSessionPermissionControl(harness);
  if (!control || !session || typeof session !== "object") return "";
  for (const field of control.sessionFields || [control.field]) {
    const parsed = parseSessionPermissionValue(control, session[field]);
    if (parsed) return parsed;
  }
  return "";
}

export function parseInlinePermissionOverride(harness, rawPrompt) {
  const permMap = Object.hasOwn(INLINE_SLASH_PERMISSION_MAP, harness) ? INLINE_SLASH_PERMISSION_MAP[harness] : null;
  if (!permMap) return "";
  let rest = String(rawPrompt || "").trimStart();
  let matchedPermission = "";
  const effortArgs = INLINE_SLASH_EFFORT_ARGS[harness];
  const passthrough = INLINE_SLASH_PASSTHROUGH_CMDS[harness] || new Set();

  for (let step = 0; step < 5; step += 1) {
    if (!rest.startsWith("/")) break;
    const m = rest.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([a-zA-Z0-9_-]+))?(?:\s+([\s\S]*))?$/);
    if (!m) break;
    const cmd = m[1].toLowerCase();
    if (Object.hasOwn(permMap, cmd)) {
      matchedPermission = permMap[cmd];
      const m1 = rest.match(/^\/[a-zA-Z0-9_-]+(?:\s+([\s\S]*))?$/);
      rest = (m1?.[1] || "").trimStart();
    } else if (cmd === "effort" && effortArgs?.has(m[2]?.toLowerCase())) {
      const m2 = rest.match(/^\/[a-zA-Z0-9_-]+\s+[a-zA-Z0-9_-]+(?:\s+([\s\S]*))?$/);
      rest = (m2?.[1] || "").trimStart();
    } else if (passthrough.has(cmd)) {
      const m1 = rest.match(/^\/[a-zA-Z0-9_-]+(?:\s+([\s\S]*))?$/);
      rest = (m1?.[1] || "").trimStart();
    } else {
      break;
    }
  }
  return matchedPermission;
}

export function renderSessionPermissionOptions(control, capability, explicitValue, escape) {
  const advertised = capability?.[control.capabilityKey];
  const resolvedValue = parseSessionPermissionValue(control, explicitValue);
  const selected = control.options.find((option) => option.id === resolvedValue) || control.options[0];
  return control.options.map((option) => {
    const remoteName = Array.isArray(advertised) ? advertised.find((item) => item?.id === option.id)?.name : "";
    return '<option value="' + escape(option.id) + '"' + (option === selected ? " selected" : "") +
      ">" + escape(remoteName || option.name) + "</option>";
  }).join("");
}
