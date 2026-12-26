import crypto from "node:crypto";
import {
  ALLOWED_ACTIONS,
  ALLOWED_ARTIFACT_KINDS,
  ALLOWED_ENTRY_KINDS,
  ALLOWED_INSTALL_STATES,
  ALLOWED_OBSERVED_STATUSES,
  ALLOWED_TRANSFER_MODES,
  HARNESS_DISPLAY,
  HARNESS_SCOPES,
  INSTALL_STATES,
  SAFE_SLUG_RE,
  SIM_SCHEMA,
  normalizeDomainName,
  normalizeHarnessName,
} from "./config.mjs";
import { scrubSecrets } from "./lock-io.mjs";

export { HARNESS_SCOPES, INSTALL_STATES };

export function makeHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function validateSlug(value, fieldName = "id") {
  const clean = String(value || "").trim();
  if (!clean || !SAFE_SLUG_RE.test(clean) || clean.includes("..")) {
    throw makeHttpError(fieldName + " must be a non-empty safe slug matching [A-Za-z0-9._:@/-]", 400);
  }
  return clean;
}

export function pickField(obj, ...keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return undefined;
}

export function parseStringList(raw, extraSecretPatterns = []) {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(",");
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const clean = scrubSecrets(String(item || "").trim(), extraSecretPatterns);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function parseHarnessList(raw) {
  const items = Array.isArray(raw) ? raw : String(raw || "").split(",");
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const low = String(item || "").trim().toLowerCase();
    if (!low) continue;
    const norm = low === "paper" ? "paper" : normalizeHarnessName(low);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function normProblemText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}_]+/gu, "");
}

export function resolveAlias(id, aliases = {}) {
  const seen = new Set();
  let cur = String(id || "").trim();
  while (cur && aliases[cur] && !seen.has(cur)) {
    seen.add(cur);
    cur = aliases[cur];
  }
  return cur;
}

export function splitFileList(rawFiles, extraSecretPatterns = []) {
  const list = Array.isArray(rawFiles) ? rawFiles : (rawFiles ? [rawFiles] : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = scrubSecrets(String(item || "").trim(), extraSecretPatterns);
    if (!s) continue;
    if (s.includes(",")) {
      const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
      if (
        parts.length > 1 &&
        parts.every((p) => (p.includes("/") || p.includes("\\") || p.includes(".")) && !p.includes(" "))
      ) {
        for (const p of parts) {
          if (!seen.has(p)) {
            seen.add(p);
            out.push(p);
          }
        }
        continue;
      }
    }
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function normalizeAttempt(att, extraSecretPatterns = []) {
  const obsRaw = att?.observed && typeof att.observed === "object" ? att.observed : {};
  const status = ALLOWED_OBSERVED_STATUSES.has(String(obsRaw.status || "").toLowerCase())
    ? String(obsRaw.status).toLowerCase()
    : "unmeasured";
  const observed = {
    status,
    summary: scrubSecrets(String(obsRaw.summary || ""), extraSecretPatterns),
    evidence: scrubSecrets(String(obsRaw.evidence || ""), extraSecretPatterns),
    fixed_targets: parseStringList(obsRaw.fixed_targets || [], extraSecretPatterns),
    missed_targets: parseStringList(obsRaw.missed_targets || [], extraSecretPatterns),
  };

  const provRaw = att?.provenance && typeof att.provenance === "object" ? att.provenance : {};
  const provenance = {
    harness: parseHarnessList(provRaw.harness || []),
    model: scrubSecrets(String(provRaw.model || "unspecified").trim() || "unspecified", extraSecretPatterns),
    domain: normalizeDomainName(provRaw.domain || "general"),
    date: String(provRaw.date || ""),
    source: scrubSecrets(String(provRaw.source || "manual").trim() || "manual", extraSecretPatterns),
  };

  const artRaw = att?.artifact && typeof att.artifact === "object" ? att.artifact : {};
  const artKind = ALLOWED_ARTIFACT_KINDS.has(String(artRaw.kind || "").toLowerCase())
    ? String(artRaw.kind).toLowerCase()
    : "memory";
  const rawRef = scrubSecrets(String(artRaw.ref || "").trim(), extraSecretPatterns);
  const files = splitFileList(
    Array.isArray(att?.files) && att.files.length > 0 ? att.files : (rawRef ? [rawRef] : []),
    extraSecretPatterns
  );
  const artifact = {
    kind: artKind,
    ref: rawRef.includes(",") && files.length > 0 ? files[0] : rawRef,
  };

  const defaultInstallState =
    status === "paper-only"
      ? "reference"
      : status === "regressed"
        ? "reverted"
        : status === "unmeasured"
          ? "proposed"
          : "active";
  const rawInstallState = String(att?.install_state || "").toLowerCase();
  const installState = ALLOWED_INSTALL_STATES.has(rawInstallState)
    ? rawInstallState
    : defaultInstallState;

  const actionRaw = String(att?.action || "add").toLowerCase();
  const norm = {
    id: String(att?.id || ""),
    action: ALLOWED_ACTIONS.has(actionRaw) ? actionRaw : "add",
    artifact,
    files,
    rationale: scrubSecrets(String(att?.rationale || ""), extraSecretPatterns),
    predicted: scrubSecrets(String(att?.predicted || ""), extraSecretPatterns),
    predicted_targets: parseStringList(att?.predicted_targets || [], extraSecretPatterns),
    observed,
    provenance,
    install_state: installState,
    superseded_by: att?.superseded_by ? String(att.superseded_by) : null,
    backfilled: Boolean(att?.backfilled),
  };
  if (Array.isArray(att?.verification_history) && att.verification_history.length > 0) {
    norm.verification_history = att.verification_history.map((h) => ({ ...h }));
  }
  return norm;
}

export function deriveVerifiedOn(entry) {
  const explicit = Array.isArray(entry.verified_on) ? entry.verified_on.map((x) => ({ ...x })) : [];
  const seen = new Set(explicit.map((x) => x.harness + "|" + x.model + "|" + x.status));
  for (const att of Array.isArray(entry.attempts) ? entry.attempts : []) {
    const obsStatus = att?.observed?.status;
    if (obsStatus !== "confirmed" && obsStatus !== "regressed") continue;
    const prov = att?.provenance || {};
    if (prov.source === "user-rule" || prov.source === "paper") continue;
    const model = prov.model || "unspecified";
    for (const h of Array.isArray(prov.harness) ? prov.harness : []) {
      const nh = normalizeHarnessName(h);
      if (!nh || nh === "paper") continue;
      const key = nh + "|" + model + "|" + obsStatus;
      if (!seen.has(key)) {
        seen.add(key);
        explicit.push({
          harness: nh,
          model,
          status: obsStatus,
          date: prov.date || "",
          attempt_id: att.id,
        });
      }
    }
  }
  return explicit;
}

export function deriveTestedOn(entry) {
  const out = [];
  const seen = new Set();
  for (const v of Array.isArray(entry.verified_on) ? entry.verified_on : []) {
    const nh = normalizeHarnessName(v?.harness);
    const st = String(v?.status || "");
    if (!nh || nh === "paper") continue;
    const key = nh + "|" + st;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        harness: nh,
        model: v.model || "unspecified",
        status: st,
        ...(v.attempt_id ? { attempt_id: v.attempt_id } : {}),
      });
    }
  }
  for (const att of Array.isArray(entry.attempts) ? entry.attempts : []) {
    const obsStatus = att?.observed?.status;
    if (obsStatus !== "confirmed" && obsStatus !== "partial" && obsStatus !== "regressed") continue;
    const prov = att?.provenance || {};
    if (prov.source === "user-rule" || prov.source === "paper") continue;
    const model = prov.model || "unspecified";
    for (const h of Array.isArray(prov.harness) ? prov.harness : []) {
      const nh = normalizeHarnessName(h);
      if (!nh || nh === "paper") continue;
      const key = nh + "|" + obsStatus;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          harness: nh,
          model,
          status: obsStatus,
          attempt_id: att.id,
        });
      }
    }
  }
  return out;
}

export function normalizeCanonicalFile(raw) {
  let s = String(raw || "").trim().replace(/^['"`]+|['"`]+$/g, "").trim();
  if (!s || /^https?:\/\//i.test(s)) return "";
  s = s.replace(/\\/g, "/");
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:(\d+)(?::\d+)?$/, "");
  s = s.replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  return s;
}

export function deriveCanonicalFiles(entry) {
  const attempts = Array.isArray(entry?.attempts) ? entry.attempts : [];
  const activeAttempts = attempts.filter(
    (a) => a?.install_state !== "superseded" && a?.install_state !== "reverted"
  );
  const sourceAttempts = activeAttempts.length > 0 ? activeAttempts : attempts;
  const entryId = String(entry?.id || "").trim();
  const seen = new Set();
  for (const att of sourceAttempts) {
    const artKind = String(att?.artifact?.kind || "memory").toLowerCase();
    const candidates = [
      ...(Array.isArray(att?.files) ? att.files : []),
      ...(att?.artifact?.ref ? [att.artifact.ref] : []),
    ];
    for (const rawFile of candidates) {
      const cf = normalizeCanonicalFile(rawFile);
      if (!cf) continue;
      if (artKind === "memory" && cf === entryId && !cf.includes("/") && !cf.includes(".")) {
        continue;
      }
      seen.add(cf);
    }
  }
  return Array.from(seen).sort();
}

export function normalizeEntry(entry, extraSecretPatterns = []) {
  const rawScope = String(entry?.scope || "shared").trim();
  const normScopeCand = normalizeHarnessName(rawScope);
  const scope = HARNESS_SCOPES.has(normScopeCand) ? normScopeCand : (rawScope || "shared");
  const decision = String(entry?.decision || "review").trim() || "review";
  const defaultTm = HARNESS_SCOPES.has(scope) || decision === "do-not-export" ? "setting-specific" : "direct";
  const rawTm = String(entry?.transfer_mode || "").toLowerCase();
  const transferMode = ALLOWED_TRANSFER_MODES.has(rawTm) ? rawTm : defaultTm;

  const attempts = Array.isArray(entry?.attempts)
    ? entry.attempts.map((a) => normalizeAttempt(a, extraSecretPatterns))
    : [];
  const fallbackDomain = attempts.length > 0 ? attempts[attempts.length - 1].provenance.domain : "general";
  const rawKind = String(entry?.entry_kind || "problem").toLowerCase();
  const entryKind = ALLOWED_ENTRY_KINDS.has(rawKind) ? rawKind : "problem";

  const norm = {
    id: String(entry?.id || ""),
    entry_kind: entryKind,
    domain: normalizeDomainName(entry?.domain || fallbackDomain),
    problem: scrubSecrets(String(entry?.problem || entry?.id || ""), extraSecretPatterns),
    scope,
    transfer_mode: transferMode,
    recheck_on: parseStringList(entry?.recheck_on || [], extraSecretPatterns),
    decision,
    parent_id: entry?.parent_id ? String(entry.parent_id) : null,
    related_ids: parseStringList(entry?.related_ids || [], extraSecretPatterns),
    attempts,
  };
  if (Array.isArray(entry?.verified_on)) {
    norm.verified_on = entry.verified_on.map((x) => ({ ...x }));
  }
  norm.verified_on = deriveVerifiedOn(norm);
  norm.tested_on = deriveTestedOn(norm);
  norm.canonical_files = deriveCanonicalFiles(norm);
  return norm;
}

export function parseAttemptsJsonl(rawText) {
  const events = [];
  if (!rawText) return events;
  const lines = String(rawText).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        events.push(parsed);
      }
    } catch (err) {
      throw makeHttpError("Invalid JSON in attempts.jsonl at line " + (i + 1) + ": " + err.message, 500);
    }
  }
  return events;
}

function stableAttemptSignature(att) {
  return JSON.stringify(att);
}

export function replayEvents(seed, extraEvents = [], { extraSecretPatterns = [], nowIso = new Date().toISOString() } = {}) {
  const baseSeed = seed && typeof seed === "object" ? seed : {};
  const aliases = { ...(baseSeed.aliases && typeof baseSeed.aliases === "object" ? baseSeed.aliases : {}) };
  const entries = new Map();
  const byNormProblem = new Map();

  for (const rawEntry of Array.isArray(baseSeed.entries) ? baseSeed.entries : []) {
    const e = normalizeEntry(rawEntry, extraSecretPatterns);
    let cid = resolveAlias(e.id, aliases);
    const np = normProblemText(e.problem);
    if (!entries.has(cid) && np && byNormProblem.has(np)) {
      const targetId = byNormProblem.get(np);
      aliases[cid] = targetId;
      cid = targetId;
    }
    if (!entries.has(cid)) {
      e.id = cid;
      entries.set(cid, e);
      if (np) byNormProblem.set(np, cid);
    } else {
      const target = entries.get(cid);
      const existingById = new Map(target.attempts.map((a) => [a.id, a]));
      for (const a of e.attempts) {
        existingById.set(a.id, a);
      }
      target.attempts = Array.from(existingById.values());
    }
  }

  const attemptIndex = new Map();
  for (const [pid, ent] of entries.entries()) {
    for (const att of ent.attempts) {
      attemptIndex.set(att.id, { pid, att });
    }
  }

  for (const row of Array.isArray(extraEvents) ? extraEvents : []) {
    if (!row || typeof row !== "object") continue;
    const event = String(row.event || "attempt").toLowerCase();

    if (event === "alias") {
      const src = String(row.alias || "").trim();
      const rawDst = String(row.target || "").trim();
      if (!src || !rawDst || src === rawDst) continue;
      const dst = resolveAlias(rawDst, aliases);
      if (dst === src) continue;
      aliases[src] = dst;

      for (const oldId of Array.isArray(row.supersedes) ? row.supersedes : []) {
        const hit = attemptIndex.get(oldId);
        if (hit) {
          hit.att.install_state = "superseded";
          hit.att.superseded_by = row.superseded_by || dst;
        }
      }

      if (entries.has(src) && entries.has(dst) && src !== dst) {
        const srcEnt = entries.get(src);
        entries.delete(src);
        const dstEnt = entries.get(dst);
        const dstAttById = new Map(dstEnt.attempts.map((a) => [a.id, a]));
        for (const a of srcEnt.attempts) {
          if (!dstAttById.has(a.id)) {
            dstAttById.set(a.id, a);
          }
          attemptIndex.set(a.id, { pid: dst, att: dstAttById.get(a.id) });
        }
        dstEnt.attempts = Array.from(dstAttById.values());
        dstEnt.recheck_on = Array.from(new Set([...(dstEnt.recheck_on || []), ...(srcEnt.recheck_on || [])])).sort();
        dstEnt.related_ids = Array.from(
          new Set([...(dstEnt.related_ids || []), ...(srcEnt.related_ids || [])])
        )
          .filter((rid) => rid !== src && rid !== dst)
          .sort();
      }
      continue;
    }

    if (event === "verify") {
      const targetAttId = String(row.attempt_id || "").trim();
      const hit = attemptIndex.get(targetAttId);
      if (!hit) {
        throw makeHttpError("verify event references unknown attempt_id: " + targetAttId, 404);
      }
      const { pid, att } = hit;
      const rowHarnesses = parseHarnessList(row.harness || []);
      const hist = Array.isArray(att.verification_history) ? [...att.verification_history] : [];
      hist.push({
        previous_status: att.observed.status,
        previous_summary: att.observed.summary,
        updated_at: String(row.date || ""),
        by_harness: rowHarnesses,
        by_model: scrubSecrets(String(row.model || "unspecified"), extraSecretPatterns),
      });
      att.verification_history = hist;
      att.backfilled = true;
      att.observed.status = ALLOWED_OBSERVED_STATUSES.has(String(row.observed_status || "").toLowerCase())
        ? String(row.observed_status).toLowerCase()
        : att.observed.status;
      att.observed.summary = scrubSecrets(String(row.observed || ""), extraSecretPatterns);
      if (row.evidence) {
        att.observed.evidence = scrubSecrets(String(row.evidence), extraSecretPatterns);
      }
      if (Array.isArray(row.fixed_targets)) {
        const mergedFixed = [...(att.observed.fixed_targets || [])];
        for (const ft of parseStringList(row.fixed_targets, extraSecretPatterns)) {
          if (!mergedFixed.includes(ft)) mergedFixed.push(ft);
        }
        att.observed.fixed_targets = mergedFixed;
      }
      if (Array.isArray(row.missed_targets)) {
        att.observed.missed_targets = parseStringList(row.missed_targets, extraSecretPatterns);
      } else if (Array.isArray(row.fixed_targets) && row.fixed_targets.length > 0) {
        const fixedSet = new Set(parseStringList(row.fixed_targets, extraSecretPatterns));
        att.observed.missed_targets = (att.observed.missed_targets || []).filter((m) => !fixedSet.has(m));
      }

      if (row.install_state && ALLOWED_INSTALL_STATES.has(String(row.install_state).toLowerCase())) {
        att.install_state = String(row.install_state).toLowerCase();
      } else if (att.observed.status === "regressed") {
        att.install_state = "reverted";
      } else if (att.observed.status === "paper-only") {
        att.install_state = "reference";
      } else if (
        att.install_state === "proposed" &&
        (att.observed.status === "confirmed" || att.observed.status === "partial")
      ) {
        att.install_state = "active";
      }

      for (const oldId of Array.isArray(row.supersedes) ? row.supersedes : []) {
        const oldHit = attemptIndex.get(oldId);
        if (oldHit) {
          oldHit.att.install_state = "superseded";
          oldHit.att.superseded_by = targetAttId;
        }
      }

      if (
        rowHarnesses.length > 0 &&
        (att.observed.status === "confirmed" ||
          att.observed.status === "partial" ||
          att.observed.status === "regressed")
      ) {
        const parentEntry = entries.get(pid);
        if (parentEntry) {
          parentEntry.verified_on = Array.isArray(parentEntry.verified_on) ? parentEntry.verified_on : [];
          for (const h of rowHarnesses) {
            if (h !== "paper") {
              parentEntry.verified_on.push({
                harness: h,
                model: scrubSecrets(String(row.model || "unspecified"), extraSecretPatterns),
                status: att.observed.status,
                date: String(row.date || ""),
                attempt_id: targetAttId,
              });
            }
          }
        }
      }
      continue;
    }

    const rawPid = String(row.problem_id || "").trim();
    if (!rawPid) continue;
    if (row.alias_of) {
      const targetAlias = resolveAlias(String(row.alias_of), aliases);
      if (targetAlias && targetAlias !== rawPid) {
        aliases[rawPid] = targetAlias;
      }
    }
    let problemId = resolveAlias(rawPid, aliases);
    const np = normProblemText(row.problem || "");
    if (!entries.has(problemId) && np && byNormProblem.has(np)) {
      const canonicalPid = byNormProblem.get(np);
      aliases[problemId] = canonicalPid;
      problemId = canonicalPid;
    }

    const attempt = normalizeAttempt(row.attempt || {}, extraSecretPatterns);
    if (!entries.has(problemId)) {
      const newEnt = normalizeEntry(
        {
          id: problemId,
          entry_kind: row.entry_kind || "problem",
          domain: row.domain || attempt.provenance.domain || "general",
          problem: row.problem || problemId,
          scope: row.scope || "shared",
          transfer_mode: row.transfer_mode,
          recheck_on: row.recheck_on || [],
          decision: row.decision || "review",
          parent_id: row.parent_id || null,
          related_ids: row.related_ids || [],
          attempts: [],
        },
        extraSecretPatterns
      );
      entries.set(problemId, newEnt);
      if (np) byNormProblem.set(np, problemId);
    } else {
      const ent = entries.get(problemId);
      if (row.problem && ent.problem === ent.id) {
        ent.problem = scrubSecrets(String(row.problem), extraSecretPatterns);
      }
      if (row.decision) ent.decision = String(row.decision);
      if (row.transfer_mode && ALLOWED_TRANSFER_MODES.has(String(row.transfer_mode).toLowerCase())) {
        ent.transfer_mode = String(row.transfer_mode).toLowerCase();
      }
      if (row.entry_kind && ALLOWED_ENTRY_KINDS.has(String(row.entry_kind).toLowerCase())) {
        ent.entry_kind = String(row.entry_kind).toLowerCase();
      }
      if (row.domain) ent.domain = normalizeDomainName(row.domain);
      if (row.parent_id) ent.parent_id = String(row.parent_id);
      if (Array.isArray(row.recheck_on) && row.recheck_on.length > 0) {
        ent.recheck_on = Array.from(new Set([...(ent.recheck_on || []), ...parseStringList(row.recheck_on, extraSecretPatterns)])).sort();
      }
      if (Array.isArray(row.related_ids) && row.related_ids.length > 0) {
        ent.related_ids = Array.from(new Set([...(ent.related_ids || []), ...parseStringList(row.related_ids, extraSecretPatterns)])).sort();
      }
    }

    const supersedes = Array.isArray(row.supersedes)
      ? row.supersedes
      : (row.supersedes ? [row.supersedes] : []);
    for (const oldId of supersedes) {
      const oldHit = attemptIndex.get(oldId);
      if (oldHit) {
        oldHit.att.install_state = "superseded";
        oldHit.att.superseded_by = attempt.id;
      }
    }

    const targetEnt = entries.get(problemId);
    const existingById = new Map(targetEnt.attempts.map((a) => [a.id, a]));
    if (existingById.has(attempt.id)) {
      const prev = existingById.get(attempt.id);
      if (stableAttemptSignature(prev) !== stableAttemptSignature(attempt)) {
        const sameArtifact = prev.artifact.kind === attempt.artifact.kind && prev.artifact.ref === attempt.artifact.ref;
        if (prev.observed.status === "unmeasured" && sameArtifact) {
          attempt.backfilled = true;
        } else {
          throw makeHttpError(
            "attempt_id collision with different content: " + attempt.id + " (use verifyAttempt to backfill outcomes)",
            409
          );
        }
      }
    }
    existingById.set(attempt.id, attempt);
    targetEnt.attempts = Array.from(existingById.values());
    attemptIndex.set(attempt.id, { pid: problemId, att: attempt });
  }

  const finalEntries = [];
  const fileIndexMap = new Map();
  for (const ent of entries.values()) {
    ent.verified_on = deriveVerifiedOn(ent);
    ent.tested_on = deriveTestedOn(ent);
    ent.canonical_files = deriveCanonicalFiles(ent);
    for (const cf of ent.canonical_files) {
      if (!fileIndexMap.has(cf)) fileIndexMap.set(cf, []);
      const ids = fileIndexMap.get(cf);
      if (!ids.includes(ent.id)) ids.push(ent.id);
    }
    finalEntries.push(ent);
  }
  const file_index = {};
  for (const key of Array.from(fileIndexMap.keys()).sort()) {
    file_index[key] = fileIndexMap.get(key).sort();
  }

  return {
    ...baseSeed,
    schema: SIM_SCHEMA,
    paper: baseSeed.paper || {
      title: "Self-Improvement Memory for Coding Agents (SIM)",
      arxiv: "2611.18856",
      adaptation: "Layered Task Policy (CURRENT.md) and Optimizer/Transfer memory (INDEX.md, SIM.md).",
    },
    aliases,
    file_index,
    entries: finalEntries,
    built_at: nowIso,
  };
}

export function deriveGuardrailMeta(entry, latestStatus) {
  const normScope = normalizeHarnessName(entry.scope || "shared");
  if (latestStatus === "paper-only") {
    return {
      variant: "paper",
      scope: "paper",
      label: "论文迁移准则 · 永久参考",
      labelI18n: { en: "Paper Reference · Permanent", zh: "论文迁移准则 · 永久参考" },
    };
  }
  if (normScope && normScope !== "shared") {
    const disp = HARNESS_DISPLAY[normScope] || entry.scope;
    return {
      variant: "scoped",
      scope: normScope,
      label: disp + " 专属边界 · 生效中",
      labelI18n: { en: disp + " Boundary · Active", zh: disp + " 专属边界 · 生效中" },
    };
  }
  return {
    variant: "shared",
    scope: "shared",
    label: "跨端通用护栏 · 生效中",
    labelI18n: { en: "Cross-Harness Guardrail · Active", zh: "跨端通用护栏 · 生效中" },
  };
}

export function entrySummaryStats(entry) {
  const attempts = Array.isArray(entry?.attempts) ? entry.attempts : [];
  const nonSuperseded = attempts.filter(
    (a) => a?.install_state !== "superseded" && a?.install_state !== "reverted"
  );
  const nonProposedActive = nonSuperseded.filter((a) => a?.install_state !== "proposed");
  // Isolate unmeasured `proposed` proposals from polluting an existing active/confirmed entry.
  const activeAttempts = nonProposedActive.length > 0 ? nonProposedActive : nonSuperseded;
  const latest = activeAttempts.length > 0
    ? activeAttempts[activeAttempts.length - 1]
    : (attempts[attempts.length - 1] || null);

  const latestStatus = latest?.observed?.status || "unmeasured";
  const latestInstallState = String(latest?.install_state || "active");
  const hasProposed = attempts.some((a) => a?.install_state === "proposed");
  const parentId = String(entry?.parent_id || entry?.parentId || "").trim();
  const latestDate = latest?.provenance?.date || "";
  const latestSummary = String(latest?.observed?.summary || "").trim();
  const latestRationale = String(latest?.rationale || "").trim();
  const latestArtifactRef = latest?.artifact?.ref
    ? (latest.artifact.kind || "file") + ":" + latest.artifact.ref
    : "";

  const missedSet = new Set();
  const fixedSet = new Set();
  const provenanceHarnesses = new Set();
  for (const att of activeAttempts) {
    const attFixedLocal = new Set();
    for (const fx of Array.isArray(att?.observed?.fixed_targets) ? att.observed.fixed_targets : []) {
      const cleanFx = String(fx || "").trim();
      if (!cleanFx) continue;
      fixedSet.add(cleanFx);
      attFixedLocal.add(cleanFx);
      missedSet.delete(cleanFx);
    }
    for (const m of Array.isArray(att?.observed?.missed_targets) ? att.observed.missed_targets : []) {
      const cleanM = String(m || "").trim();
      if (!cleanM || attFixedLocal.has(cleanM)) continue;
      missedSet.add(cleanM);
    }
    for (const h of Array.isArray(att?.provenance?.harness) ? att.provenance.harness : []) {
      const nh = normalizeHarnessName(h);
      if (nh && nh !== "paper") provenanceHarnesses.add(nh);
    }
  }

  const verifiedSet = new Set(
    (Array.isArray(entry?.verified_on) ? entry.verified_on : [])
      .filter((v) => v?.status === "confirmed" && v?.harness)
      .map((v) => normalizeHarnessName(v.harness))
      .filter((h) => h && h !== "paper")
  );

  const partialSet = new Set();
  const regressedSet = new Set();
  for (const t of Array.isArray(entry?.tested_on) ? entry.tested_on : []) {
    const nh = normalizeHarnessName(t?.harness);
    if (!nh || nh === "paper") continue;
    if (t?.status === "partial" && !verifiedSet.has(nh)) partialSet.add(nh);
    if (t?.status === "regressed") regressedSet.add(nh);
  }
  for (const att of activeAttempts) {
    if (att?.observed?.status === "partial") {
      for (const h of Array.isArray(att?.provenance?.harness) ? att.provenance.harness : []) {
        const nh = normalizeHarnessName(h);
        if (nh && nh !== "paper" && !verifiedSet.has(nh)) partialSet.add(nh);
      }
    }
  }

  const unresolvedTargets = Array.from(missedSet).sort();
  const fixedTargets = Array.from(fixedSet).sort();
  const verifiedHarnesses = Array.from(verifiedSet).sort();
  const partialHarnesses = Array.from(partialSet).sort();
  const regressedHarnesses = Array.from(regressedSet).sort();
  const provenanceList = Array.from(provenanceHarnesses).sort();
  const canonicalFiles = Array.isArray(entry?.canonical_files) && entry.canonical_files.length > 0
    ? entry.canonical_files
    : deriveCanonicalFiles(entry);

  const entryKind = entry?.entry_kind || "problem";
  const isProblem = entryKind === "problem";
  const unresolved = isProblem && (
    latestStatus === "unmeasured" ||
    latestStatus === "partial" ||
    latestStatus === "regressed" ||
    unresolvedTargets.length > 0
  );

  let resolutionState = "guardrail_active";
  let guardrailMeta = null;
  if (isProblem) {
    if (!unresolved) {
      resolutionState = "resolved";
    } else if (latestStatus === "unmeasured" || latestStatus === "regressed") {
      resolutionState = "action_needed";
    } else {
      resolutionState = "observing";
    }
  } else {
    guardrailMeta = deriveGuardrailMeta(entry || {}, latestStatus);
  }

  return {
    entryKind,
    parentId,
    latestStatus,
    latest_status: latestStatus,
    latestInstallState,
    hasProposed,
    latestDate,
    latest_date: latestDate,
    latestSummary,
    latestRationale,
    latestArtifactRef,
    attemptCount: attempts.length,
    activeAttemptCount: activeAttempts.length,
    unresolvedTargets,
    unresolved_targets: unresolvedTargets,
    fixedTargets,
    fixed_targets: fixedTargets,
    verifiedHarnesses,
    verified_harnesses: verifiedHarnesses,
    partialHarnesses,
    partial_harnesses: partialHarnesses,
    regressedHarnesses,
    regressed_harnesses: regressedHarnesses,
    provenanceHarnesses: provenanceList,
    canonicalFiles,
    canonical_files: canonicalFiles,
    unresolved,
    resolutionState,
    guardrailMeta,
  };
}

export function enrichEntry(entry, revAliases = []) {
  const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
  const stats = entrySummaryStats(entry);

  const enrichedAttempts = attempts.map((att) => ({
    ...att,
    attemptId: att.id,
    harness: Array.isArray(att?.provenance?.harness) ? att.provenance.harness.join(",") : "",
    model: att?.provenance?.model || "",
    status: att?.observed?.status || "unmeasured",
    observedStatus: att?.observed?.status || "unmeasured",
    summary: att?.observed?.summary || "",
    observedSummary: att?.observed?.summary || "",
  }));
  const testedHarnesses = Array.from(
    new Set([...stats.verifiedHarnesses, ...stats.partialHarnesses, ...stats.regressedHarnesses])
  ).sort();

  return {
    ...entry,
    entryId: entry.id,
    kind: stats.entryKind,
    entry_kind: stats.entryKind,
    title: entry.problem || entry.id,
    summary: stats.latestSummary,
    parentId: stats.parentId,
    canonical_files: stats.canonicalFiles,
    canonicalFiles: stats.canonicalFiles,
    attempts: enrichedAttempts,
    verifiedOn: stats.verifiedHarnesses,
    testedOn: testedHarnesses,
    latestStatus: stats.latestStatus,
    latestInstallState: stats.latestInstallState,
    hasProposed: stats.hasProposed,
    latestDate: stats.latestDate,
    latestSummary: stats.latestSummary,
    latestRationale: stats.latestRationale,
    latestArtifactRef: stats.latestArtifactRef,
    attemptCount: stats.attemptCount,
    activeAttemptCount: stats.activeAttemptCount,
    unresolvedTargets: stats.unresolvedTargets,
    fixedTargets: stats.fixedTargets,
    verifiedHarnesses: stats.verifiedHarnesses,
    partialHarnesses: stats.partialHarnesses,
    regressedHarnesses: stats.regressedHarnesses,
    provenanceHarnesses: stats.provenanceHarnesses,
    aliasesList: Array.isArray(revAliases) ? [...revAliases].sort() : [],
    unresolved: stats.unresolved,
    resolutionState: stats.resolutionState,
    guardrailMeta: stats.guardrailMeta,
  };
}

export function buildHotspotFiles(enrichedEntries = [], rawFileIndex = null, aliases = {}) {
  const entryById = new Map(enrichedEntries.map((e) => [e.id, e]));
  const fileMap = new Map();

  if (rawFileIndex && typeof rawFileIndex === "object" && Object.keys(rawFileIndex).length > 0) {
    for (const [fPath, ids] of Object.entries(rawFileIndex)) {
      const cleanPath = normalizeCanonicalFile(fPath);
      if (!cleanPath || !Array.isArray(ids) || ids.length === 0) continue;
      const resolvedIds = ids
        .map((id) => resolveAlias(id, aliases))
        .filter((id) => entryById.has(id));
      if (resolvedIds.length > 0) {
        const prev = fileMap.get(cleanPath) || [];
        fileMap.set(cleanPath, Array.from(new Set([...prev, ...resolvedIds])));
      }
    }
  }
  for (const e of enrichedEntries) {
    const cFiles = Array.isArray(e.canonicalFiles)
      ? e.canonicalFiles
      : (Array.isArray(e.canonical_files) ? e.canonical_files : []);
    for (const rawFile of cFiles) {
      const fPath = normalizeCanonicalFile(rawFile);
      if (!fPath) continue;
      if (!fileMap.has(fPath)) fileMap.set(fPath, []);
      const list = fileMap.get(fPath);
      if (!list.includes(e.id)) list.push(e.id);
    }
  }

  const fileIndexCount = fileMap.size;
  let hotspotCount = 0;
  const allHotspots = [];
  for (const [fPath, ids] of fileMap.entries()) {
    const uniqIds = Array.from(new Set(ids));
    if (uniqIds.length >= 2) hotspotCount += 1;
    let problemCount = 0;
    let guardrailCount = 0;
    let unresolvedCount = 0;
    const domSet = new Set();
    for (const id of uniqIds) {
      const ent = entryById.get(id);
      if (!ent) continue;
      if (ent.entry_kind === "guardrail") guardrailCount += 1;
      else problemCount += 1;
      if (ent.unresolved) unresolvedCount += 1;
      if (ent.domain) domSet.add(ent.domain);
    }
    allHotspots.push({
      file: fPath,
      count: uniqIds.length,
      problemCount,
      guardrailCount,
      unresolvedCount,
      domains: Array.from(domSet).slice(0, 4),
      entryIds: uniqIds.slice(0, 12),
    });
  }

  allHotspots.sort(
    (a, b) => b.count - a.count || b.unresolvedCount - a.unresolvedCount || a.file.localeCompare(b.file)
  );
  return {
    fileIndexCount,
    hotspotCount,
    hotspotFiles: allHotspots.slice(0, 40),
  };
}

export function buildReverseAliases(aliases = {}) {
  const rev = new Map();
  for (const [alias, target] of Object.entries(aliases || {})) {
    const resolved = resolveAlias(target, aliases);
    if (!rev.has(resolved)) rev.set(resolved, []);
    rev.get(resolved).push(alias);
  }
  return rev;
}

export function computeMemoryStats(enrichedEntries, aliases = {}, skillCatalog = [], builtAt = "", rawFileIndex = null) {
  const domains = {};
  const problemDomains = {};
  const harnessCoverage = {};

  let problemCount = 0;
  let guardrailCount = 0;
  let resolvedCount = 0;
  let observingCount = 0;
  let actionNeededCount = 0;
  let unresolvedCount = 0;
  let proposedCount = 0;
  let proposedAttemptCount = 0;
  let parentLinkedCount = 0;
  let leakedMissedTargets = 0;

  const ensureHarness = (h) => {
    if (!harnessCoverage[h]) {
      harnessCoverage[h] = { confirmed: 0, partial: 0, regressed: 0, total: 0 };
    }
    return harnessCoverage[h];
  };

  for (const e of enrichedEntries) {
    const dom = e.domain || "general";
    domains[dom] = (domains[dom] || 0) + 1;
    if (e.parentId) parentLinkedCount += 1;

    const fixedSet = new Set(Array.isArray(e.fixedTargets) ? e.fixedTargets : []);
    for (const ut of Array.isArray(e.unresolvedTargets) ? e.unresolvedTargets : []) {
      if (fixedSet.has(ut)) leakedMissedTargets += 1;
    }
    for (const att of Array.isArray(e.attempts) ? e.attempts : []) {
      if (att?.install_state === "proposed") proposedAttemptCount += 1;
    }

    if (e.entry_kind === "guardrail") {
      guardrailCount += 1;
    } else {
      problemCount += 1;
      problemDomains[dom] = (problemDomains[dom] || 0) + 1;
      if (e.resolutionState === "resolved") resolvedCount += 1;
      else if (e.resolutionState === "action_needed") actionNeededCount += 1;
      else if (e.resolutionState === "observing") observingCount += 1;
      if (e.unresolved) unresolvedCount += 1;
      if (e.hasProposed || e.latestInstallState === "proposed") proposedCount += 1;
    }

    const touched = new Set();
    for (const h of e.verifiedHarnesses || []) {
      ensureHarness(h).confirmed += 1;
      touched.add(h);
    }
    for (const h of e.partialHarnesses || []) {
      ensureHarness(h).partial += 1;
      touched.add(h);
    }
    for (const h of e.regressedHarnesses || []) {
      ensureHarness(h).regressed += 1;
      touched.add(h);
    }
    for (const h of touched) {
      ensureHarness(h).total += 1;
    }
  }

  const catalog = Array.isArray(skillCatalog) ? skillCatalog : [];
  const skills = {
    total: catalog.length,
    same: catalog.filter((s) => s.status === "same").length,
    diverged: catalog.filter((s) => s.status === "diverged").length,
    unlinkedDuplicates: catalog.filter((s) => Boolean(s.physical_duplicate || s.physicalDuplicate)).length,
  };
  const { fileIndexCount, hotspotCount } = buildHotspotFiles(enrichedEntries, rawFileIndex, aliases);

  return {
    builtAt,
    totalEntries: enrichedEntries.length,
    problemCount,
    guardrailCount,
    resolvedCount,
    observingCount,
    actionNeededCount,
    unresolvedCount,
    proposedCount,
    proposedAttemptCount,
    parentLinkedCount,
    fileIndexCount,
    hotspotCount,
    leakedMissedTargets,
    aliasCount: Object.keys(aliases || {}).length,
    domains,
    problemDomains,
    harnessCoverage,
    skills,
    skillStats: skills,
    skillsTotal: skills.total,
    skillsDiverged: skills.diverged,
  };
}

const STATUS_INPUT_ALIASES = Object.freeze({
  resolved: "confirmed",
  verified: "confirmed",
  pass: "confirmed",
  passed: "confirmed",
  ok: "confirmed",
  fail: "regressed",
  failed: "regressed",
  open: "unmeasured",
  pending: "unmeasured",
});

function normalizeObservedStatusInput(raw, fallback = "") {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return fallback;
  return STATUS_INPUT_ALIASES[clean] || clean;
}

export function buildAttemptEvent(payload = {}, extraSecretPatterns = []) {
  if (!payload || typeof payload !== "object") {
    throw makeHttpError("Request payload must be an object", 400);
  }
  const problemId = validateSlug(pickField(payload, "problemId", "problem_id", "entryId", "entry_id"), "problemId");
  const rawAttemptId = pickField(payload, "attemptId", "attempt_id");
  const attemptId = rawAttemptId
    ? validateSlug(rawAttemptId, "attemptId")
    : problemId + "-" + Date.now().toString(36) + "-" + crypto.randomBytes(2).toString("hex");

  const action = String(pickField(payload, "action") || "add").trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(action)) {
    throw makeHttpError("action must be one of: add, retain, revise, replace, remove", 400);
  }

  const artifactKind = String(pickField(payload, "artifactKind", "artifact_kind") || "memory").trim().toLowerCase();
  if (!ALLOWED_ARTIFACT_KINDS.has(artifactKind)) {
    throw makeHttpError("artifactKind must be one of: skill, rule, memory, script, paper, catalog", 400);
  }

  const artifactRef = scrubSecrets(
    String(pickField(payload, "artifactRef", "artifact_ref") || problemId).trim(),
    extraSecretPatterns
  );
  if (!artifactRef) {
    throw makeHttpError("artifactRef is required", 400);
  }

  const observedStatus = normalizeObservedStatusInput(
    pickField(payload, "observedStatus", "observed_status", "status", "outcome"),
    "unmeasured"
  );
  if (!ALLOWED_OBSERVED_STATUSES.has(observedStatus)) {
    throw makeHttpError("observedStatus must be one of: unmeasured, confirmed, partial, regressed, paper-only", 400);
  }

  const observed = scrubSecrets(
    String(pickField(payload, "observed", "observedSummary", "observed_summary", "summary") || "").trim(),
    extraSecretPatterns
  );
  if (!observed) {
    throw makeHttpError("observed summary is required", 400);
  }

  const rawProblem = scrubSecrets(
    String(pickField(payload, "problem", "title") || "").trim(),
    extraSecretPatterns
  );
  const rationale = scrubSecrets(
    String(pickField(payload, "rationale") || rawProblem || observed).trim(),
    extraSecretPatterns
  );
  if (!rationale) {
    throw makeHttpError("rationale is required", 400);
  }

  const predicted = scrubSecrets(String(pickField(payload, "predicted") || rationale).trim(), extraSecretPatterns);

  const entryKindRaw = String(pickField(payload, "entryKind", "entry_kind", "kind") || "").trim().toLowerCase();
  if (entryKindRaw && !ALLOWED_ENTRY_KINDS.has(entryKindRaw)) {
    throw makeHttpError("entryKind must be problem or guardrail", 400);
  }

  const transferModeRaw = String(pickField(payload, "transferMode", "transfer_mode") || "").trim().toLowerCase();
  if (transferModeRaw && !ALLOWED_TRANSFER_MODES.has(transferModeRaw)) {
    throw makeHttpError("transferMode must be one of: direct, recalibrate, extend, setting-specific", 400);
  }

  const installStateRaw = String(pickField(payload, "installState", "install_state") || "").trim().toLowerCase();
  if (installStateRaw && !ALLOWED_INSTALL_STATES.has(installStateRaw)) {
    throw makeHttpError("installState must be one of: proposed, active, superseded, reverted, reference", 400);
  }

  const harnesses = parseHarnessList(pickField(payload, "harness", "harnesses") || ["codex"]);
  if (harnesses.length === 0) {
    throw makeHttpError("At least one harness must be specified", 400);
  }

  const domain = normalizeDomainName(pickField(payload, "domain") || "general");
  const today = new Date().toISOString().slice(0, 10);
  const files = parseStringList(pickField(payload, "files"), extraSecretPatterns);
  const clearMissed = Boolean(pickField(payload, "clearMissed", "clear_missed"));

  const attemptObj = {
    id: attemptId,
    action,
    artifact: { kind: artifactKind, ref: artifactRef },
    files: files.length > 0 ? files : [artifactRef],
    rationale,
    predicted,
    predicted_targets: parseStringList(pickField(payload, "predictedTargets", "predicted_targets"), extraSecretPatterns),
    observed: {
      status: observedStatus,
      summary: observed,
      evidence: scrubSecrets(String(pickField(payload, "evidence") || "").trim(), extraSecretPatterns),
      fixed_targets: parseStringList(pickField(payload, "fixedTargets", "fixed_targets"), extraSecretPatterns),
      missed_targets: clearMissed
        ? []
        : parseStringList(pickField(payload, "missedTargets", "missed_targets"), extraSecretPatterns),
    },
    provenance: {
      harness: harnesses,
      model: scrubSecrets(String(pickField(payload, "model") || "unspecified").trim() || "unspecified", extraSecretPatterns),
      domain,
      date: String(pickField(payload, "date") || today),
      source: scrubSecrets(String(pickField(payload, "source") || "manual").trim() || "manual", extraSecretPatterns),
    },
  };
  if (installStateRaw) {
    attemptObj.install_state = installStateRaw;
  }

  const row = {
    event: "attempt",
    problem_id: problemId,
    problem: rawProblem,
    scope: scrubSecrets(String(pickField(payload, "scope") || "shared").trim() || "shared", extraSecretPatterns),
    decision: scrubSecrets(String(pickField(payload, "decision") || "review").trim() || "review", extraSecretPatterns),
    domain,
    attempt: attemptObj,
  };
  if (entryKindRaw) row.entry_kind = entryKindRaw;
  if (transferModeRaw) row.transfer_mode = transferModeRaw;
  const recheckOn = parseStringList(pickField(payload, "recheckOn", "recheck_on"), extraSecretPatterns);
  if (recheckOn.length > 0) row.recheck_on = recheckOn;
  const parentId = String(pickField(payload, "parentId", "parent_id") || "").trim();
  if (parentId) row.parent_id = validateSlug(parentId, "parentId");
  const aliasOf = String(pickField(payload, "aliasOf", "alias_of") || "").trim();
  if (aliasOf) row.alias_of = validateSlug(aliasOf, "aliasOf");
  const supersedes = parseStringList(pickField(payload, "supersede", "supersedes"), extraSecretPatterns);
  if (supersedes.length > 0) row.supersedes = supersedes;
  const relatedIds = parseStringList(pickField(payload, "relatedIds", "related_ids"), extraSecretPatterns);
  if (relatedIds.length > 0) row.related_ids = relatedIds;

  return { row, entryId: problemId, attemptId };
}

export function buildVerifyEvent(rawAttemptId, payload = {}, extraSecretPatterns = []) {
  const attemptId = validateSlug(rawAttemptId || pickField(payload, "attemptId", "attempt_id"), "attemptId");
  const observedStatus = normalizeObservedStatusInput(
    pickField(payload, "observedStatus", "observed_status", "outcome", "status"),
    ""
  );
  if (!ALLOWED_OBSERVED_STATUSES.has(observedStatus)) {
    throw makeHttpError("observedStatus must be one of: unmeasured, confirmed, partial, regressed, paper-only", 400);
  }
  const observed = scrubSecrets(
    String(pickField(payload, "observed", "observedSummary", "observed_summary", "summary", "evidence") || "").trim(),
    extraSecretPatterns
  );
  if (!observed) {
    throw makeHttpError("observed summary is required", 400);
  }

  const harnesses = parseHarnessList(pickField(payload, "harness", "harnesses") || ["codex"]);
  if (harnesses.length === 0) {
    throw makeHttpError("At least one harness must be specified", 400);
  }

  const installStateRaw = String(pickField(payload, "installState", "install_state") || "").trim().toLowerCase();
  if (installStateRaw && !ALLOWED_INSTALL_STATES.has(installStateRaw)) {
    throw makeHttpError("installState must be one of: proposed, active, superseded, reverted, reference", 400);
  }

  const today = new Date().toISOString().slice(0, 10);
  const row = {
    event: "verify",
    attempt_id: attemptId,
    observed_status: observedStatus,
    observed,
    evidence: scrubSecrets(String(pickField(payload, "evidence") || "").trim(), extraSecretPatterns),
    harness: harnesses,
    model: scrubSecrets(String(pickField(payload, "model") || "unspecified").trim() || "unspecified", extraSecretPatterns),
    date: String(pickField(payload, "date") || today),
  };

  const fixedTargets = parseStringList(pickField(payload, "fixedTargets", "fixed_targets"), extraSecretPatterns);
  if (fixedTargets.length > 0) {
    row.fixed_targets = fixedTargets;
  }
  const clearMissed = Boolean(pickField(payload, "clearMissed", "clear_missed"));
  const missedRaw = pickField(payload, "missedTargets", "missed_targets");
  if (clearMissed) {
    row.missed_targets = [];
  } else if (missedRaw !== undefined) {
    row.missed_targets = parseStringList(missedRaw, extraSecretPatterns);
  }
  if (installStateRaw) {
    row.install_state = installStateRaw;
  }
  const supersedes = parseStringList(pickField(payload, "supersede", "supersedes"), extraSecretPatterns);
  if (supersedes.length > 0) {
    row.supersedes = supersedes;
  }
  return { row, attemptId };
}

export function buildAliasEvent(rawFrom, rawTo, opts = {}, extraSecretPatterns = []) {
  let fromVal = rawFrom;
  let toVal = rawTo;
  let extraOpts = opts;
  if (rawFrom && typeof rawFrom === "object") {
    fromVal = pickField(rawFrom, "fromId", "from_id", "alias", "addAlias", "add_alias");
    toVal = pickField(rawFrom, "toId", "to_id", "target", "aliasTarget", "alias_target");
    extraOpts = rawFrom;
  }
  const fromId = validateSlug(fromVal, "fromId");
  const toId = validateSlug(toVal, "toId");
  if (fromId === toId) {
    throw makeHttpError("fromId and toId must be different", 400);
  }

  const today = new Date().toISOString().slice(0, 10);
  const row = {
    event: "alias",
    alias: fromId,
    target: toId,
    date: today,
  };
  const supersedes = parseStringList(pickField(extraOpts, "supersede", "supersedes"), extraSecretPatterns);
  if (supersedes.length > 0) {
    row.supersedes = supersedes;
  }
  const supersededBy = String(pickField(extraOpts, "supersededBy", "superseded_by") || "").trim();
  if (supersededBy) {
    row.superseded_by = validateSlug(supersededBy, "supersededBy");
  }
  return { row, fromId, toId };
}
