import { t } from "./i18n.js";

export function getModelEffortOptions(models, modelId, adapter) {
  const list = Array.isArray(models) ? models : [];
  const id = (model) => typeof model === "string" ? model : model?.id;
  const model = modelId ? list.find((entry) => id(entry) === modelId) : list.find((entry) => entry?.default === true);
  const declared = [model?.efforts, model?.reasoningEfforts, model?.supportedReasoningEfforts]
    .find(Array.isArray);
  const advertised = declared ?? (model?.reasoning === false || (modelId && !model && list.length)
    ? []
    : adapter?.reasoningEfforts);
  const efforts = Array.isArray(advertised)
    ? [...new Set(advertised.map((entry) => String(typeof entry === "string" ? entry : entry?.id || entry?.value || entry?.reasoningEffort || "").trim().toLowerCase())
      .filter((effort) => effort && effort !== "auto" && effort !== "default"))]
    : [];
  const preferred = String(model?.defaultEffort || model?.defaultReasoningEffort || "").trim().toLowerCase();
  return { efforts, defaultEffort: efforts.includes(preferred) ? preferred : "" };
}

export function formatModelEffort(effort, lang) {
  const id = String(effort || "").trim();
  if (!id) return "";
  const key = "launchpad.effort" + id[0].toUpperCase() + id.slice(1);
  const label = t(key, null, lang);
  return key === label ? id : label;
}
