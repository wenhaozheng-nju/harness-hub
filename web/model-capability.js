import { getLang, t } from "./i18n.js";

const DIMENSIONS = ["coding", "reasoning", "longContext", "speed"];
const SOURCES = new Set(["configured", "heuristic"]);

function isScore(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function formatModelCapability(row) {
  if (!row) return null;
  if (!isScore(row.score)) {
    return { label: t("models.capability.unrated"), source: "", dimensions: [] };
  }

  const format = new Intl.NumberFormat(getLang() === "zh" ? "zh-CN" : "en", {
    maximumFractionDigits: 1,
  });
  const dimensions = DIMENSIONS.filter((key) => isScore(row.dimensions?.[key])).map((key) => ({
    label: t("models.capability." + key),
    score: format.format(row.dimensions[key]),
  }));
  return {
    label: t("models.capability.score", { score: format.format(row.score) }),
    source: SOURCES.has(row.source) ? t("models.capability." + row.source) : "",
    dimensions,
  };
}
