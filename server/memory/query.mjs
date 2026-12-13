import { HARNESS_SCOPES, normalizeDomainName, normalizeHarnessName } from "./config.mjs";
import {
  buildReverseAliases,
  computeMemoryStats,
  enrichEntry,
  resolveAlias,
} from "./schema.mjs";
import { resolveSkillForHarness } from "./skills.mjs";

const CJK_ONLY_RE = /^[\u4e00-\u9fff]+$/;

export function normSearchText(raw) {
  return String(raw || "").toLowerCase().replace(/_/g, "-");
}

export function tokenMatches(haystack, token) {
  if (!token) return true;
  if (haystack.includes(token)) return true;
  if (token.length >= 4 && CJK_ONLY_RE.test(token)) {
    const biCount = token.length - 1;
    let biHits = 0;
    for (let i = 0; i < biCount; i += 1) {
      if (haystack.includes(token.slice(i, i + 2))) {
        biHits += 1;
      }
    }
    const uniqChars = Array.from(new Set(Array.from(token)));
    const charHits = uniqChars.filter((ch) => haystack.includes(ch)).length;
    return biHits / biCount >= 0.55 && charHits / uniqChars.length >= 0.75;
  }
  return false;
}

export function matchesKeywords(text, rawQuery) {
  const q = normSearchText(rawQuery).trim();
  if (!q) return true;
  const hay = normSearchText(text);
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => tokenMatches(hay, tok));
}

export function scoreEntry(entry, revAliases = [], rawQuery = "", aliasTarget = null) {
  const q = normSearchText(rawQuery).trim();
  if (!q) return 1;
  if (aliasTarget && entry.id === aliasTarget) return 1000;
  const eid = normSearchText(entry.id);
  const aliasesNorm = (Array.isArray(revAliases) ? revAliases : []).map(normSearchText);
  if (q === eid || aliasesNorm.includes(q)) return 950;

  const prob = normSearchText(entry.problem);
  const dom = normSearchText(entry.domain);
  const body = normSearchText(JSON.stringify({ entry, aliases: revAliases }));
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.every((t) => tokenMatches(body, t))) return 0;

  let score = 10;
  for (const tok of tokens) {
    if (eid.includes(tok) || aliasesNorm.some((a) => a.includes(tok))) score += 120;
    if (dom.includes(tok)) score += 70;
    if (prob.includes(tok)) score += 80;
    else if (tokenMatches(prob, tok)) score += 35;
    if (body.includes(tok)) score += 20;
  }
  if (entry.resolutionState === "action_needed") score += 8;
  else if (entry.unresolved) score += 4;
  return score;
}

export function buildMigrationItem(entry, targetHarness = "", targetModel = "") {
  const hNorm = normalizeHarnessName(targetHarness);
  const mClean = String(targetModel || "").trim();
  const verified = Array.isArray(entry.verified_on) ? entry.verified_on : [];
  const entryScope = normalizeHarnessName(entry.scope || "shared");
  const tm = entry.transfer_mode || "direct";
  const recheck = Array.isArray(entry.recheck_on) ? entry.recheck_on : [];

  const harnessVerified = hNorm
    ? verified.some((v) => normalizeHarnessName(v?.harness) === hNorm && v?.status === "confirmed")
    : verified.some((v) => v?.status === "confirmed");
  const modelVerified = mClean
    ? verified.some(
        (v) =>
          (!hNorm || normalizeHarnessName(v?.harness) === hNorm) &&
          String(v?.model || "") === mClean &&
          v?.status === "confirmed"
      )
    : harnessVerified;

  const reasons = [];
  let action = "reuse";

  if (tm === "setting-specific" && hNorm && HARNESS_SCOPES.has(entryScope) && entryScope !== hNorm) {
    action = "skip";
    reasons.push("Scoped strictly to " + entryScope + "; do not export to " + hNorm + ".");
  } else {
    if (tm === "recalibrate") {
      action = "recalibrate";
      reasons.push("Recalibrate thresholds, timeouts, paths, or budgets for the target environment.");
    } else if (tm === "extend") {
      action = "extend";
      reasons.push("Preserve the original gate rationale and add target-specific acceptance checks.");
    }
    if (hNorm && !harnessVerified && entry.entry_kind === "problem") {
      if (action === "reuse") action = "verify";
      reasons.push("Not yet verified on target harness " + hNorm + ".");
    }
    if (mClean && !modelVerified && recheck.includes("model_change")) {
      if (action === "reuse") action = "verify";
      reasons.push("Requires verification on target model " + mClean + " (recheck_on=model_change).");
    }
    if (Array.isArray(entry.unresolvedTargets) && entry.unresolvedTargets.length > 0) {
      if (action === "reuse") action = "verify";
      reasons.push("Open missed targets: " + entry.unresolvedTargets.join(", ") + ".");
    }
  }

  return {
    entryId: entry.id,
    problem: entry.problem,
    entryKind: entry.entry_kind || "problem",
    domain: entry.domain || "general",
    scope: entry.scope || "shared",
    transferMode: tm,
    action,
    harnessVerified,
    modelVerified,
    reasons,
    unresolvedTargets: Array.isArray(entry.unresolvedTargets) ? entry.unresolvedTargets : [],
  };
}

function lookupAliasTarget(cleanSearch, aliases = {}) {
  if (!cleanSearch) return null;
  if (Object.hasOwn(aliases, cleanSearch)) {
    return resolveAlias(cleanSearch, aliases);
  }
  const normQ = normSearchText(cleanSearch);
  for (const key of Object.keys(aliases)) {
    if (normSearchText(key) === normQ) {
      return resolveAlias(key, aliases);
    }
  }
  return null;
}

export function queryMemory(memory = {}, opts = {}, skillCatalog = []) {
  const aliases = memory.aliases && typeof memory.aliases === "object" ? memory.aliases : {};
  const revAliases = buildReverseAliases(aliases);
  const rawEntries = Array.isArray(memory.entries) ? memory.entries : [];
  const enrichedAll = rawEntries.map((e) => enrichEntry(e, revAliases.get(e.id) || []));
  const stats = computeMemoryStats(enrichedAll, aliases, skillCatalog, memory.built_at || "");

  const cleanQuery = String(opts.q ?? opts.problem ?? opts.search ?? "").trim();
  const cleanKind = opts.kind === "problem" || opts.kind === "guardrail" ? opts.kind : "all";
  const validStates = new Set(["action_needed", "observing", "unresolved", "resolved"]);
  const cleanState = validStates.has(String(opts.stateFilter || "")) ? String(opts.stateFilter) : "all";
  const wantUnresolved = Boolean(
    (opts.unresolvedOnly && opts.unresolvedOnly !== "0" && opts.unresolvedOnly !== "false") ||
    (opts.unresolved && opts.unresolved !== "0" && opts.unresolved !== "false")
  );
  const rawDomain = String(opts.domain || "").trim();
  const cleanDomain = normSearchText(rawDomain);
  const normDomain = rawDomain ? normalizeDomainName(rawDomain) : "";
  const forHarness = normalizeHarnessName(opts.forHarness || opts.for_harness || "");
  const forModel = String(opts.forModel || opts.for_model || "").trim();
  const effHarness = forHarness || normalizeHarnessName(opts.harness || "");
  const aliasTarget = lookupAliasTarget(cleanQuery, aliases);

  const scored = [];
  enrichedAll.forEach((entry, idx) => {
    if (cleanKind !== "all" && entry.entry_kind !== cleanKind) return;
    if (wantUnresolved && !entry.unresolved) return;
    if (cleanState !== "all") {
      if (entry.entry_kind !== "problem") return;
      if (cleanState === "unresolved" && !entry.unresolved) return;
      if (cleanState !== "unresolved" && entry.resolutionState !== cleanState) return;
    }

    const entryScope = normalizeHarnessName(entry.scope || "shared");
    if (effHarness && effHarness !== "all") {
      if (HARNESS_SCOPES.has(entryScope) && entryScope !== effHarness) return;
    }

    if (cleanDomain && cleanDomain !== "all") {
      const entryDom = normSearchText(entry.domain || "");
      const entryDomNorm = normalizeDomainName(entry.domain || "");
      if (!entryDom.includes(cleanDomain) && !entryDomNorm.includes(normDomain)) return;
    }

    let sc = 1;
    if (cleanQuery) {
      sc = scoreEntry(entry, entry.aliasesList || [], cleanQuery, aliasTarget);
      if (sc <= 0) return;
    } else if (effHarness && effHarness !== "all") {
      if (entry.verifiedHarnesses.includes(effHarness)) sc += 30;
      else if (entry.partialHarnesses.includes(effHarness) || entry.provenanceHarnesses.includes(effHarness)) sc += 15;
      else if (entryScope === effHarness) sc += 20;
    }
    scored.push({ sc, idx, entry });
  });

  if (cleanQuery || (effHarness && effHarness !== "all")) {
    scored.sort((a, b) => b.sc - a.sc || a.idx - b.idx);
  }
  const results = scored.map((item) => ({ ...item.entry, _score: item.sc }));

  let migrationReview = null;
  if (forHarness || forModel) {
    const items = results.map((entry) => buildMigrationItem(entry, forHarness, forModel));
    const summary = { reuse: 0, recalibrate: 0, extend: 0, verify: 0, skip: 0 };
    for (const item of items) {
      if (Object.hasOwn(summary, item.action)) summary[item.action] += 1;
    }
    migrationReview = {
      targetHarness: forHarness || "any",
      targetModel: forModel || "",
      totalMatched: items.length,
      summary,
      items,
    };
  }

  let skills = undefined;
  const skillQuery = String(opts.skill || "").trim();
  if (skillQuery || opts.catalog) {
    skills = (Array.isArray(skillCatalog) ? skillCatalog : [])
      .filter((item) => {
        if (!skillQuery) return true;
        const blob = [item.folder, item.declared_name || item.name || "", item.description || ""].join(" ");
        return matchesKeywords(blob, skillQuery);
      })
      .map((item) => {
        if (!effHarness || effHarness === "all") return item;
        const sel = resolveSkillForHarness(item, effHarness);
        return {
          ...item,
          resolvedForHarness: sel.path,
          resolvedRoot: sel.root,
          resolvedIsFallback: sel.isFallback,
        };
      });
  }

  return {
    results,
    migrationReview,
    stats,
    ...(skills !== undefined ? { skills } : {}),
  };
}
