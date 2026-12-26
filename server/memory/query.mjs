import { HARNESS_SCOPES, normalizeDomainName, normalizeHarnessName } from "./config.mjs";
import {
  buildHotspotFiles,
  buildReverseAliases,
  computeMemoryStats,
  deriveCanonicalFiles,
  enrichEntry,
  normalizeCanonicalFile,
  resolveAlias,
} from "./schema.mjs";
import { resolveSkillForHarness } from "./skills.mjs";

const CJK_ONLY_RE = /^[\u4e00-\u9fff]+$/;
const MIXED_TOKEN_PART_RE = /[\u4e00-\u9fff]+|[a-z0-9][a-z0-9.:@/-]*/g;

export function normSearchText(raw) {
  return String(raw || "").toLowerCase().replace(/_/g, "-");
}

export function tokenizeSearchQuery(rawQuery) {
  const q = normSearchText(rawQuery).trim();
  if (!q) return [];
  const out = [];
  const seen = new Set();
  for (const chunk of q.split(/\s+/)) {
    if (!chunk) continue;
    const parts = chunk.match(MIXED_TOKEN_PART_RE) || [];
    for (const rawPart of parts) {
      const clean = rawPart.replace(/^[.:/-]+|[.:,;-]+$/g, "");
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function tokenMatches(haystack, token) {
  if (!token) return true;
  if (haystack.includes(token)) return true;
  if (CJK_ONLY_RE.test(token)) {
    if (token.length === 3) {
      let biHits = 0;
      for (let i = 0; i < 2; i += 1) {
        if (haystack.includes(token.slice(i, i + 2))) biHits += 1;
      }
      const uniqChars = Array.from(new Set(Array.from(token)));
      const charHits = uniqChars.filter((ch) => haystack.includes(ch)).length;
      return biHits >= 1 && charHits === uniqChars.length;
    }
    if (token.length >= 4) {
      const biCount = token.length - 1;
      let biHits = 0;
      for (let i = 0; i < biCount; i += 1) {
        if (haystack.includes(token.slice(i, i + 2))) {
          biHits += 1;
        }
      }
      const uniqChars = Array.from(new Set(Array.from(token)));
      const charHits = uniqChars.filter((ch) => haystack.includes(ch)).length;
      return biHits / biCount >= 0.5 && charHits / uniqChars.length >= 0.7;
    }
  }
  return false;
}

export function filePathMatches(candidatePath, queryFile) {
  const cf = normalizeCanonicalFile(candidatePath).toLowerCase();
  const qf = normalizeCanonicalFile(queryFile).toLowerCase();
  if (!cf || !qf) return false;
  if (cf === qf) return true;
  if (cf.endsWith("/" + qf) || qf.endsWith("/" + cf)) return true;
  if (cf.startsWith(qf + "/")) return true;
  return false;
}

export function matchesKeywords(text, rawQuery) {
  const tokens = tokenizeSearchQuery(rawQuery);
  if (tokens.length === 0) return true;
  const hay = normSearchText(text);
  const matched = tokens.filter((tok) => tokenMatches(hay, tok)).length;
  if (tokens.length <= 2) return matched === tokens.length;
  return matched / tokens.length >= 0.6;
}

export function scoreEntry(entry, revAliases = [], rawQuery = "", aliasTarget = null) {
  const q = normSearchText(rawQuery).trim();
  if (!q) return 1;
  if (aliasTarget && entry.id === aliasTarget) return 1000;
  const eid = normSearchText(entry.id);
  const aliasesNorm = (Array.isArray(revAliases) ? revAliases : []).map(normSearchText);
  if (q === eid || aliasesNorm.includes(q)) return 950;

  const tokens = tokenizeSearchQuery(rawQuery);
  if (tokens.length === 0) return 0;

  const prob = normSearchText(entry.problem);
  const dom = normSearchText(entry.domain);
  const filesNorm = normSearchText(
    (Array.isArray(entry.canonical_files) ? entry.canonical_files : []).join(" ")
  );
  const body = normSearchText(JSON.stringify({ entry, aliases: revAliases }));

  const matchedTokens = tokens.filter((t) => tokenMatches(body, t));
  const coverage = matchedTokens.length / tokens.length;
  if (tokens.length <= 2) {
    if (matchedTokens.length < tokens.length) return 0;
  } else if (coverage < 0.6) {
    return 0;
  }

  let rawScore = 10;
  for (const tok of matchedTokens) {
    if (eid.includes(tok) || aliasesNorm.some((a) => a.includes(tok))) rawScore += 120;
    if (filesNorm && filesNorm.includes(tok)) rawScore += 95;
    if (dom.includes(tok)) rawScore += 70;
    if (prob.includes(tok)) rawScore += 80;
    else if (tokenMatches(prob, tok)) rawScore += 35;
    if (body.includes(tok)) rawScore += 20;
    else rawScore += 12;
  }

  let score = Math.round(rawScore * coverage);
  if (matchedTokens.length === tokens.length) {
    score += tokens.length >= 2 ? 45 : 15;
  }
  if (entry.resolutionState === "action_needed") score += 8;
  else if (entry.unresolved) score += 4;
  return Math.max(1, score);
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
  const rawFileIndex = memory.file_index && typeof memory.file_index === "object" ? memory.file_index : null;
  const stats = computeMemoryStats(enrichedAll, aliases, skillCatalog, memory.built_at || "", rawFileIndex);
  const { hotspotFiles } = buildHotspotFiles(enrichedAll, rawFileIndex, aliases);
  const allGuardrails = enrichedAll.filter((e) => e.entry_kind === "guardrail");

  const cleanQuery = String(opts.q ?? opts.problem ?? opts.search ?? "").trim();
  const cleanFile = normalizeCanonicalFile(opts.file || "");
  const cleanKind = opts.kind === "problem" || opts.kind === "guardrail" ? opts.kind : "all";
  const validStates = new Set(["action_needed", "observing", "proposed", "unresolved", "resolved"]);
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

  const fileIndexMatchedIds = new Set();
  if (cleanFile && rawFileIndex) {
    for (const [indexedFile, ids] of Object.entries(rawFileIndex)) {
      if (filePathMatches(indexedFile, cleanFile) && Array.isArray(ids)) {
        for (const id of ids) fileIndexMatchedIds.add(resolveAlias(id, aliases));
      }
    }
  }

  const scored = [];
  enrichedAll.forEach((entry, idx) => {
    if (cleanKind !== "all" && entry.entry_kind !== cleanKind) return;
    if (wantUnresolved && !entry.unresolved) return;
    if (cleanState !== "all") {
      if (entry.entry_kind !== "problem") return;
      if (cleanState === "proposed") {
        if (!entry.hasProposed && entry.latestInstallState !== "proposed") return;
      } else if (cleanState === "unresolved") {
        if (!entry.unresolved) return;
      } else if (entry.resolutionState !== cleanState) {
        return;
      }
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

    let fileBonus = 0;
    if (cleanFile) {
      const cFiles = Array.isArray(entry.canonical_files)
        ? entry.canonical_files
        : deriveCanonicalFiles(entry);
      const exactHit = cFiles.some((f) => f.toLowerCase() === cleanFile.toLowerCase());
      const partialHit = exactHit || fileIndexMatchedIds.has(entry.id) || cFiles.some((f) => filePathMatches(f, cleanFile));
      if (!partialHit) return;
      fileBonus = exactHit ? 60 : 35;
    }

    let sc = 1 + fileBonus;
    if (cleanQuery) {
      const qScore = scoreEntry(entry, entry.aliasesList || [], cleanQuery, aliasTarget);
      if (qScore <= 0) return;
      sc = qScore + fileBonus;
    } else if (effHarness && effHarness !== "all") {
      if (entry.verifiedHarnesses.includes(effHarness)) sc += 30;
      else if (entry.partialHarnesses.includes(effHarness) || entry.provenanceHarnesses.includes(effHarness)) sc += 15;
      else if (entryScope === effHarness) sc += 20;
    }
    scored.push({ sc, idx, entry });
  });

  if (cleanQuery || cleanFile || (effHarness && effHarness !== "all")) {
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
    hotspotFiles,
    proposedCount: stats.proposedCount,
    allGuardrails,
    migrationReview,
    stats,
    ...(skills !== undefined ? { skills } : {}),
  };
}
