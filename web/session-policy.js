import { getLang, t } from "./i18n.js";

const POLICY_OPTION_KEYS = new Set([
  "mode",
  "policy",
  "sandbox",
  "claudemode",
  "agypermission",
  "permission",
]);

const SECONDARY_MODE_FIELDS = Object.freeze({
  collaborationmode: "collaborationMode",
  copilotmode: "copilotMode",
  agymode: "agyMode",
});

const CANONICAL_POLICY_FIELDS = Object.freeze({
  sandbox: "sandbox",
  claudemode: "claudeMode",
  agypermission: "agyPermission",
});

const EFFORT_OPTION_KEYS = new Set(["effort", "reasoningeffort", "thinking"]);

const MODE_ALIASES = Object.freeze({
  readonly: ["read-only"],
  "read_only": ["read-only"],
  "read-only": ["read-only", "plan"],
  default: ["default", "manual", "standard"],
  manual: ["manual", "default"],
  review: ["request_review"],
  request_review: ["request_review"],
  edits: ["acceptEdits"],
  acceptedits: ["acceptEdits"],
  workspace: ["workspace-write"],
  "workspace-write": ["workspace-write"],
  sandbox: ["sandbox"],
  auto: ["auto"],
  dontask: ["dontAsk"],
  plan: ["plan"],
});

const PRIVILEGED_MODES = new Set([
  "danger-full-access",
  "bypasspermissions",
  "full",
  "turbo",
  "allow-all",
]);

export function formatPolicyModeLabel(mode, lang = getLang()) {
  const clean = String(mode || "").trim();
  if (!clean) return "";
  const key = "mode." + clean;
  const localized = t(key, null, lang);
  return localized && localized !== key ? localized : clean;
}

export function matchOptionValue(options, rawValue, { allowAliases = false } = {}) {
  const list = Array.isArray(options) ? options.map((v) => String(v || "")) : [];
  const val = String(rawValue || "").trim();
  if (!val || !list.length) return "";

  const exact = list.find((opt) => opt === val);
  if (exact) return exact;

  const lower = val.toLowerCase();
  const ci = list.find((opt) => opt.toLowerCase() === lower);
  if (ci) return ci;

  if (allowAliases) {
    const aliases = MODE_ALIASES[lower] || [];
    for (const alias of aliases) {
      const hit = list.find((opt) => opt.toLowerCase() === alias.toLowerCase());
      if (hit) return hit;
    }
  }
  return "";
}

export function resolveAssistOptionApplication(
  action,
  { modeOptions = [], modelOptions = [], effortOptions = [], effortDisabled = false } = {}
) {
  if (!action || typeof action !== "object") return null;
  const key = String(action.option || action.key || "").trim().toLowerCase();
  const val = String(action.value || "").trim();
  if (!key || !val) return null;

  if (POLICY_OPTION_KEYS.has(key)) {
    const matched = matchOptionValue(modeOptions, val, { allowAliases: true });
    if (matched) {
      return {
        target: "mode",
        selectValue: matched,
        overridePatch: {
          ...(CANONICAL_POLICY_FIELDS[key] ? { [CANONICAL_POLICY_FIELDS[key]]: matched } : {}),
        },
        toastText: action.chipLabel || formatPolicyModeLabel(matched),
      };
    }
    // Preserve open-source security guardrails: never apply privileged modes not offered by adapter.safeModes.
    if (PRIVILEGED_MODES.has(val.toLowerCase())) {
      return null;
    }
    const field = CANONICAL_POLICY_FIELDS[key] || "mode";
    return {
      target: "mode",
      selectValue: "",
      overridePatch: { [field]: val },
      toastText: action.chipLabel || formatPolicyModeLabel(val),
    };
  }

  if (Object.prototype.hasOwnProperty.call(SECONDARY_MODE_FIELDS, key)) {
    const field = SECONDARY_MODE_FIELDS[key];
    const matched = matchOptionValue(modeOptions, val, { allowAliases: false });
    if (field === "copilotMode") {
      // Copilot interprets this field as a permission mode, not a separate feature.
      if (!matched) return null;
      return {
        target: "mode",
        selectValue: matched,
        overridePatch: null,
        toastText: formatPolicyModeLabel(matched),
      };
    }
    return {
      target: "mode",
      selectValue: matched,
      overridePatch: { [field]: val },
      toastText: action.chipLabel || formatPolicyModeLabel(val),
    };
  }

  if (key === "model") {
    const matched = matchOptionValue(modelOptions, val, { allowAliases: false });
    if (!matched) return null;
    return {
      target: "model",
      selectValue: matched,
      overridePatch: null,
      toastText: action.chipLabel || matched,
    };
  }

  if (EFFORT_OPTION_KEYS.has(key)) {
    const matched = !effortDisabled ? matchOptionValue(effortOptions, val, { allowAliases: false }) : "";
    if (matched) {
      return {
        target: "effort",
        selectValue: matched,
        overridePatch: key === "thinking" ? { thinking: val } : null,
        toastText: action.chipLabel || matched,
      };
    }
    if (key === "thinking") {
      return {
        target: "effort",
        selectValue: "",
        overridePatch: { thinking: val },
        toastText: action.chipLabel || val,
      };
    }
  }

  return null;
}

export function resolveAssistPickerTarget(target) {
  const name = String(target || "").trim().toLowerCase();
  if (name === "model") return "model";
  if (
    POLICY_OPTION_KEYS.has(name) ||
    Object.prototype.hasOwnProperty.call(SECONDARY_MODE_FIELDS, name)
  ) {
    return "mode";
  }
  if (EFFORT_OPTION_KEYS.has(name)) return "effort";
  if (name === "group") return "group";
  return "";
}
