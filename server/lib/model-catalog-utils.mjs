import { isMaiModel, normalizeModelKey } from "./model-scoring.mjs";

const NON_CHAT_SEGMENT_RE =
  /(?:^|\/|-|_)(?:tts|whisper|dall-e|sora|embedding|embeddings|similarity|babbage|davinci|curie|ada|moderation|realtime|transcribe|audio|computer-use|gpt-image|text-search|code-search)(?:$|-|_|\.|\[)/i;

const DATED_OR_SNAPSHOT_SUFFIX_RE =
  /(?:-\d{4}-\d{2}-\d{2}(?:-[a-z0-9._-]+)?|-\d{8}|-ev\d+)$/i;

const MMDD_SNAPSHOT_SUFFIX_RE =
  /-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

const INTERNAL_REV2_SUFFIX_RE =
  /(-\d+-\d+(?:-fast)?)-2$/i;

export function stripContextTag(modelId) {
  const raw = String(modelId || "").trim();
  const has1m = /\[1m\]$/i.test(raw);
  return {
    core: has1m ? raw.slice(0, -4).trim() : raw,
    has1m,
  };
}

export function isNonChatGatewayModel(model, rawId = "") {
  const id = String(rawId || model?.id || "").trim();
  if (!id) return true;
  const { core } = stripContextTag(id);
  if (!core) return true;
  const cap = model?.capabilities;
  if (cap?.chat_completion === false) return true;
  if (cap?.embeddings === true) return true;
  const capType = String(cap?.type || "").trim().toLowerCase();
  if (capType && capType !== "chat") return true;
  if (/-decisions$/i.test(core) || /(?:^|\/)microsoft-decision(?:-|$)/i.test(core)) return true;
  if (NON_CHAT_SEGMENT_RE.test(core)) return true;
  if (
    Array.isArray(model?.reasoning_efforts) &&
    model.reasoning_efforts.length === 0 &&
    cap?.supports &&
    !cap.supports.streaming &&
    cap?.chat_completion !== true
  ) {
    return true;
  }
  return false;
}

export function isDatedGatewayModelId(modelId) {
  const { core } = stripContextTag(modelId);
  return DATED_OR_SNAPSHOT_SUFFIX_RE.test(core);
}

export function shouldCollapseSnapshotDuplicate(modelId, canonicalCoreSet) {
  const { core } = stripContextTag(modelId);
  const lowerCore = core.toLowerCase();
  if (!canonicalCoreSet || canonicalCoreSet.size === 0) return false;

  const withoutDated = lowerCore.replace(DATED_OR_SNAPSHOT_SUFFIX_RE, "");
  if (withoutDated !== lowerCore && canonicalCoreSet.has(withoutDated)) return true;

  const withoutMmdd = lowerCore.replace(MMDD_SNAPSHOT_SUFFIX_RE, "");
  if (withoutMmdd !== lowerCore && canonicalCoreSet.has(withoutMmdd)) return true;

  const withoutRev2 = lowerCore.replace(INTERNAL_REV2_SUFFIX_RE, "$1");
  if (withoutRev2 !== lowerCore && canonicalCoreSet.has(withoutRev2)) return true;

  if (lowerCore.endsWith("-v2")) {
    const base = lowerCore.slice(0, -3);
    if (base && canonicalCoreSet.has(base)) return true;
  }

  return false;
}

export function isCanonicalModernAzureChatId(modelId, canonicalCoreSet = null) {
  const { core } = stripContextTag(modelId);
  if (!/^azure\/(?:gpt-6|gpt-5|claude-|grok-|o3|o4|deepseek|kimi|qwen)/i.test(core)) {
    return false;
  }
  if (isMaiModel(core)) return false;
  if (DATED_OR_SNAPSHOT_SUFFIX_RE.test(core)) return false;
  if (canonicalCoreSet && shouldCollapseSnapshotDuplicate(core, canonicalCoreSet)) return false;
  return true;
}

export function isCuratedClaudeGatewayAzureChatId(modelId, canonicalCoreSet = null) {
  const { core } = stripContextTag(modelId);
  if (
    !/^azure\/(?:claude-(?:opus|sonnet|haiku|fable)-5|claude-(?:opus|sonnet)-4-[58]|gpt-6|gpt-5\.(?:[3-9])|grok-4|o3(?!-deep)|o4|deepseek-v4|kimi-k3)/i.test(
      core
    )
  ) {
    return false;
  }
  if (isMaiModel(core)) return false;
  if (DATED_OR_SNAPSHOT_SUFFIX_RE.test(core)) return false;
  if (canonicalCoreSet && shouldCollapseSnapshotDuplicate(core, canonicalCoreSet)) return false;
  return true;
}

function titleToken(tok) {
  if (!tok) return "";
  const lower = tok.toLowerCase();
  if (lower === "gpt") return "GPT";
  if (lower === "ai") return "AI";
  if (lower === "ui") return "UI";
  if (lower === "api") return "API";
  if (lower === "vl") return "VL";
  if (lower === "r1") return "R1";
  if (/^v\d+(?:\.\d+)*$/i.test(tok)) return "V" + tok.slice(1);
  if (/^\d+b$/i.test(tok)) return tok.toUpperCase();
  if (/^\d+k$/i.test(tok)) return tok.toUpperCase();
  if (/^a\d+b$/i.test(tok)) return tok.toUpperCase();
  if (/^o\d+$/i.test(tok)) return lower;
  if (/^m\d+(?:\.\d+)*$/i.test(tok)) return "M" + tok.slice(1);
  if (/^k\d+(?:\.\d+)*$/i.test(tok)) return "K" + tok.slice(1);
  if (lower === "deepseek") return "DeepSeek";
  if (lower === "qwen") return "Qwen";
  if (lower === "qwen3") return "Qwen 3";
  if (/^qwen(\d+(?:\.\d+)*)$/i.test(tok)) return "Qwen " + RegExp.$1;
  if (lower === "minimax") return "MiniMax";
  if (lower === "codex") return "Codex";
  if (lower === "claude") return "Claude";
  if (lower === "gemini") return "Gemini";
  if (lower === "grok") return "Grok";
  if (lower === "kimi") return "Kimi";
  return tok.charAt(0).toUpperCase() + tok.slice(1);
}

export function formatCoreModelSlug(slug) {
  const clean = String(slug || "")
    .trim()
    .replace(/^my-claude-/i, "")
    .trim();
  if (!clean) return "";

  const lower = clean.toLowerCase();
  if (lower === "auto") return "Auto（智能路由）";
  if (lower === "opus") return "Claude Opus";
  if (lower === "sonnet") return "Claude Sonnet";
  if (lower === "haiku") return "Claude Haiku";

  const geminiAppMatch = /^gemini-app-(.+)$/i.exec(clean);
  if (geminiAppMatch) {
    const sub = geminiAppMatch[1].toLowerCase();
    if (sub === "neon") return "4 Neon";
    if (sub === "hydrogen") return "4 Hydrogen";
    if (sub === "auto") return "Auto";
    return sub.split(/[-_]+/).map(titleToken).join(" ");
  }

  const claudeVerMatch = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?(?:-(.+))?$/i.exec(clean);
  if (claudeVerMatch) {
    const tier = titleToken(claudeVerMatch[1]);
    const major = claudeVerMatch[2];
    const minor = claudeVerMatch[3];
    const rest = claudeVerMatch[4]
      ? " " + claudeVerMatch[4].split(/[-_]+/).map(titleToken).join(" ")
      : "";
    return `Claude ${tier} ${minor !== undefined ? `${major}.${minor}` : major}${rest}`;
  }

  const gptMatch = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(clean);
  if (gptMatch) {
    const ver = gptMatch[1] === "35" ? "3.5" : gptMatch[1];
    const rest = gptMatch[2]
      ? " " + gptMatch[2].split(/[-_]+/).map(titleToken).join(" ")
      : "";
    return `GPT-${ver}${rest}`;
  }

  return clean
    .split(/[-_]+/)
    .filter(Boolean)
    .map(titleToken)
    .join(" ");
}

function cleanExplicitLabel(rawLabel) {
  return String(rawLabel || "")
    .replace(/\s*\((?:github-copilot|gemini_app|azure|azure_us|openai|anthropic|copilot-lan-proxy)\)\s*/gi, " ")
    .replace(/\s*(?:\(1m\)|\[1m\])\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PROVIDER_DISPLAY = {
  azure: "Azure",
  azure_us: "Azure US",
  gemini_app: "Gemini App",
  "gemini-app": "Gemini App",
  "github-copilot": "Copilot",
  ollama: "Ollama",
  "minimax-cn": "MiniMax",
  minimax: "MiniMax",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  gmi: "GMI",
};

export function formatHumanModelName(
  rawId,
  rawLabel = "",
  { harness = "", includeProvider = true, force1mSuffix = null } = {}
) {
  const full = String(rawId || "").trim();
  if (!full) return String(rawLabel || "").trim();
  const { core, has1m } = stripContextTag(full);
  const append1m = force1mSuffix === null ? has1m : Boolean(force1mSuffix);

  let provider = "";
  let slug = core;
  if (core.includes("/")) {
    const slashIdx = core.indexOf("/");
    provider = core.slice(0, slashIdx).toLowerCase();
    slug = core.slice(slashIdx + 1);
  }

  if (provider === "ollama") {
    slug = slug.replace(/^orcarouter\//i, "").replace(/:[a-z0-9._-]+$/i, "");
    const baseName = slug || cleanExplicitLabel(rawLabel) || core;
    return includeProvider ? `Ollama · ${baseName}` : baseName;
  }

  if (provider === "minimax-cn" || provider === "minimax") {
    const stripped = slug.replace(/^minimax[-_]?/i, "");
    const formatted = stripped ? titleToken(stripped) : formatCoreModelSlug(slug);
    return includeProvider ? `MiniMax · ${formatted}` : formatted;
  }

  const explicit = cleanExplicitLabel(rawLabel);
  const explicitLooksRawId =
    !explicit ||
    explicit === full ||
    explicit === core ||
    explicit.includes("/") ||
    /^my-claude-/i.test(explicit) ||
    /^[a-z0-9._-]+$/i.test(explicit);

  let baseLabel = explicitLooksRawId ? formatCoreModelSlug(slug) : explicit;

  if (provider === "gemini_app" || /^my-claude-gemini-app-/i.test(slug) || /^gemini-app-/i.test(slug)) {
    const subLabel = formatCoreModelSlug(slug.replace(/^my-claude-/i, ""));
    const cleanSub = subLabel.replace(/^Gemini App\s*(?:·\s*)?/i, "").trim() || subLabel;
    baseLabel = includeProvider ? `Gemini App · ${cleanSub}` : `Gemini App ${cleanSub}`;
  } else if (provider && includeProvider) {
    const provLabel = PROVIDER_DISPLAY[provider] || titleToken(provider);
    if (provider === "github-copilot" && harness !== "openclaw") {
      // Non-OpenClaw harnesses treat root Copilot pool as default without prefix noise
    } else if (!baseLabel.toLowerCase().startsWith(provLabel.toLowerCase())) {
      baseLabel = `${provLabel} · ${baseLabel}`;
    }
  }

  if (append1m && !/\(1M\)$/i.test(baseLabel)) {
    baseLabel += " (1M)";
  }
  return baseLabel;
}

export function modelSortPriority(modelId) {
  const { core } = stripContextTag(modelId);
  const lower = core.toLowerCase();
  if (lower === "auto") return 0;
  if (!lower.includes("/") || lower.startsWith("my-claude-")) {
    if (/gemini-4-carbon|gpt-6\.2-sol|gemini-4-neon|gpt-6\.1|grok-4\.7/.test(lower)) return 10;
    if (/gemini-4-hydrogen|gpt-6|gpt-5\.6|gpt-5\.3-codex/.test(lower)) return 15;
    return 20;
  }
  if (lower.startsWith("gemini_app/")) return 25;
  if (/^azure\/(?:gpt-6\.3|gpt-6\.2|claude-opus-5-6|claude-sonnet-5-6|claude-opus-5-5|claude-sonnet-5-5|claude-haiku-5-5|claude-fable-5-2|grok-4\.7)/.test(lower)) {
    return 30;
  }
  if (/^azure\/(?:gpt-6|claude-.*-5|grok-4|gpt-5|o3|o4|deepseek-v4|kimi-k3)/.test(lower)) {
    return 40;
  }
  if (lower.startsWith("azure/")) return 70;
  return 50;
}

export function semanticPoolModelKey(modelId) {
  const norm = normalizeModelKey(modelId);
  const pool = norm.isAzurePool ? "azure" : norm.isGeminiAppPool ? "gemini_app" : "copilot";
  return `${pool}:${norm.canonical}`;
}

export function isNonChatModelId(modelId) {
  return isNonChatGatewayModel(null, modelId);
}

export function deduplicateDatedModelSnapshots(models, { preserveIds = [] } = {}) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const preserveSet = new Set(
    (preserveIds || []).map((id) => String(id || "").trim().toLowerCase()).filter(Boolean)
  );
  const canonicalSet = new Set(
    models
      .map((entry) => String(typeof entry === "string" ? entry : entry?.id || "").trim())
      .filter(Boolean)
      .map((id) => stripContextTag(id).core.toLowerCase())
  );
  const seen = new Set();
  const out = [];
  for (const entry of models) {
    const id = String(typeof entry === "string" ? entry : entry?.id || "").trim();
    if (!id) continue;
    const lowerId = id.toLowerCase();
    if (seen.has(lowerId)) continue;
    if (!preserveSet.has(lowerId) && shouldCollapseSnapshotDuplicate(id, canonicalSet)) {
      continue;
    }
    seen.add(lowerId);
    out.push(typeof entry === "string" ? { id } : entry);
  }
  return out;
}

export function sanitizeChatModelCatalog(
  rawEntries,
  { excludeMai = true, defaultProvider = "", harness = "" } = {}
) {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];
  const normalized = [];
  const seen = new Set();
  for (const item of rawEntries) {
    const rawObj = typeof item === "string" ? { id: item } : item;
    const id = String(rawObj?.id || rawObj?.value || rawObj?.slug || rawObj?.model || "").trim();
    if (!id) continue;
    const lowerId = id.toLowerCase();
    if (seen.has(lowerId)) continue;
    if (excludeMai && isMaiModel(rawObj?.id ? rawObj : id)) continue;
    if (isNonChatGatewayModel(rawObj, id)) continue;
    seen.add(lowerId);
    const rawLabel = String(rawObj?.displayName || rawObj?.label || rawObj?.name || "").trim();
    const friendly = formatHumanModelName(id, rawLabel, { harness });
    normalized.push({
      ...rawObj,
      id,
      displayName: friendly,
      name: friendly,
      label: friendly,
      ...(rawObj?.provider || defaultProvider ? { provider: rawObj?.provider || defaultProvider } : {}),
    });
  }
  return deduplicateDatedModelSnapshots(normalized);
}

