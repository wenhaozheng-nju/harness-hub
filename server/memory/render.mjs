import { buildReverseAliases, enrichEntry } from "./schema.mjs";

const BT = "`";
const FENCE = "```";

export function renderCurrentMd(freshness = {}, catalog = [], memory = {}, config = {}) {
  const revAliases = buildReverseAliases(memory.aliases);
  const entries = (Array.isArray(memory.entries) ? memory.entries : []).map((e) =>
    enrichEntry(e, revAliases.get(e.id) || [])
  );
  const problems = entries.filter((e) => e.entry_kind === "problem");
  const guardrails = entries.filter((e) => e.entry_kind === "guardrail");
  const unresolvedCount = problems.filter((e) => e.unresolved).length;

  const diverged = catalog.filter((c) => c.status === "diverged").map((c) => c.folder);
  const unlinked = catalog.filter((c) => c.physical_duplicate || c.physicalDuplicate).map((c) => c.folder);

  const listeners = freshness.listeners && typeof freshness.listeners === "object"
    ? Object.entries(freshness.listeners)
    : [];

  const lines = [
    "# Current Snapshot",
    "",
    "Refreshed: " + (freshness.checked_at || memory.built_at || new Date().toISOString()),
    "",
    "Lightweight read for routine tasks (Task Policy layer). Read this file first; consult " + BT + "INDEX.md" + BT + ", " + BT + "SIM.md" + BT + ", or run " + BT + "harness-memory query" + BT + " only when diagnosing recurring issues, changing skills or rules, or transferring across harnesses/models.",
    "",
    "## Point-in-Time Snapshot",
    "",
  ];

  if (freshness.disk_avail_gib !== undefined && freshness.disk_avail_gib !== null) {
    lines.push("- Disk free (storage volume): " + freshness.disk_avail_gib + " GiB (re-measure live before large operations).");
  }
  if (listeners.length > 0) {
    const portSummary = listeners.map(([port, up]) => port + "=" + (up ? "up" : "down")).join(", ");
    lines.push("- Configured local health ports: " + portSummary + " (point-in-time TCP check only).");
  }
  lines.push(
    "- Skills catalog: " + catalog.length + " unique skill(s); diverged: " + diverged.length + (diverged.length ? " (" + diverged.join(", ") + ")" : "") + "; unlinked physical copies: " + unlinked.length + ".",
    "- SIM entries: " + problems.length + " problem(s) (" + unresolvedCount + " unresolved), " + guardrails.length + " guardrail(s).",
    "",
    "## Permanent Cross-Harness Guardrails",
    ""
  );

  const configGuardrails = Array.isArray(config.guardrails) ? config.guardrails : [];
  for (const rule of configGuardrails) {
    lines.push("- " + rule);
  }
  for (const g of guardrails) {
    lines.push("- [" + g.id + "] (" + (g.scope || "shared") + ") " + g.problem);
  }
  if (configGuardrails.length === 0 && guardrails.length === 0) {
    lines.push("- No custom guardrails configured yet. Edit " + BT + "memory.config.json" + BT + " or append a guardrail entry.");
  }

  lines.push(
    "",
    "## Quick CLI Commands",
    "",
    "- Search problems: " + BT + "harness-memory query --problem <keywords>" + BT,
    "- Check unresolved items: " + BT + "harness-memory query --unresolved" + BT,
    "- Cross-harness / model transfer review: " + BT + "harness-memory query --for-harness <harness> --for-model <model>" + BT,
    "- Rebuild generated views: " + BT + "harness-memory build" + BT,
    ""
  );
  return lines.join("\n");
}

export function renderIndexMd(memory = {}, catalog = []) {
  const revAliases = buildReverseAliases(memory.aliases);
  const entries = (Array.isArray(memory.entries) ? memory.entries : []).map((e) =>
    enrichEntry(e, revAliases.get(e.id) || [])
  );
  const problems = entries.filter((e) => e.entry_kind === "problem");
  const guardrails = entries.filter((e) => e.entry_kind === "guardrail");
  const diverged = catalog.filter((c) => c.status === "diverged").map((c) => c.folder);

  const lines = [
    "# Unified Memory Index",
    "",
    "Built: " + (memory.built_at || new Date().toISOString()) + " (Schema: " + BT + (memory.schema || "sim.v2") + BT + ")",
    "",
    "Layered read path adapted from SIM (" + BT + "arXiv:2611.18856" + BT + "):",
    "- **Task Policy (routine tasks)**: read " + BT + "CURRENT.md" + BT + " only; keep full history out of routine prompts.",
    "- **Optimizer & Transfer (recurring bugs, rule/skill edits, model/harness migration)**: scan the tables below or run " + BT + "harness-memory query" + BT + ", then inspect matching entries in " + BT + "SIM.md" + BT + ", " + BT + "ROBUST.md" + BT + ", or " + BT + "TRANSFER.md" + BT + ".",
    "",
    "## Query Commands",
    "",
    "- Keyword or domain lookup: " + BT + "harness-memory query --problem <keywords>" + BT + " or " + BT + "--domain <domain>" + BT,
    "- Migration check: " + BT + "harness-memory query --for-harness <harness> --for-model <model>" + BT,
    "- Unresolved problems: " + BT + "harness-memory query --unresolved" + BT,
    "- Skill catalog lookup: " + BT + "harness-memory skills list" + BT,
    "",
    "## Empirical Problems (" + problems.length + ")",
    "",
    "| ID | Domain | Transfer | Status | Verified | Pending |",
    "|---|---|---|---|---|---|",
  ];

  if (problems.length === 0) {
    lines.push("| *(none yet)* | - | - | - | - | - |");
  } else {
    for (const e of problems) {
      const vhItems = [
        ...(e.verifiedHarnesses || []),
        ...(e.partialHarnesses || []).map((h) => h + "(partial)"),
      ];
      const vh = vhItems.join(",") || "-";
      const pending = [];
      if (["unmeasured", "partial", "regressed"].includes(e.latestStatus)) {
        pending.push(e.latestStatus);
      }
      if (e.unresolvedTargets.length > 0) {
        pending.push("missed:" + e.unresolvedTargets.length);
      }
      const pendStr = pending.length > 0 ? pending.join(", ") : "closed";
      lines.push(
        "| " + BT + e.id + BT + " | " + BT + (e.domain || "general") + BT + " | " + BT + (e.transfer_mode || "direct") + BT + " | " + BT + e.latestStatus + BT + " | " + BT + vh + BT + " | " + pendStr + " |"
      );
    }
  }

  lines.push(
    "",
    "## Cross-Harness Guardrails (" + guardrails.length + ")",
    "",
    "| ID | Scope | Transfer | Decision | Rule |",
    "|---|---|---|---|---|"
  );

  if (guardrails.length === 0) {
    lines.push("| *(none yet)* | - | - | - | - |");
  } else {
    for (const g of guardrails) {
      const safeProblem = String(g.problem || "").replace(/\|/g, "\\|");
      lines.push(
        "| " + BT + g.id + BT + " | " + BT + (g.scope || "shared") + BT + " | " + BT + (g.transfer_mode || "direct") + BT + " | " + BT + (g.decision || "retain") + BT + " | " + safeProblem + " |"
      );
    }
  }

  const aliasEntries = Object.entries(memory.aliases || {}).sort(([a], [b]) => a.localeCompare(b));
  if (aliasEntries.length > 0) {
    const aliasPairs = aliasEntries.map(([k, v]) => BT + k + BT + " -> " + BT + v + BT).join(", ");
    lines.push("", "Aliases: " + aliasPairs);
  }

  lines.push(
    "",
    "Skills indexed: " + catalog.length + " (diverged: " + diverged.length + (diverged.length ? " — " + diverged.join(", ") : "") + "; see " + BT + "SKILLS.md" + BT + ").",
    ""
  );
  return lines.join("\n");
}

function renderAttemptLines(attempt) {
  const obs = attempt.observed || {};
  const prov = attempt.provenance || {};
  const art = attempt.artifact || {};
  let stateTag = "[" + (attempt.install_state || "active") + "]";
  if (attempt.superseded_by) {
    stateTag = "[superseded -> " + attempt.superseded_by + "]";
  }
  const backfillTag = attempt.backfilled ? " (backfilled)" : "";
  const out = [
    "- " + BT + attempt.id + BT + " " + stateTag + " " + (attempt.action || "add") + " " + BT + (art.kind || "memory") + ":" + (art.ref || "") + BT + backfillTag,
    "  - Rationale: " + (attempt.rationale || "-"),
    "  - Predicted: " + (attempt.predicted || "-"),
  ];
  if (Array.isArray(attempt.predicted_targets) && attempt.predicted_targets.length > 0) {
    out.push("  - Predicted targets: " + attempt.predicted_targets.join(", "));
  }
  out.push("  - Observed: " + (obs.status || "unmeasured") + " — " + (obs.summary || "-"));
  const fixed = Array.isArray(obs.fixed_targets) ? obs.fixed_targets : [];
  const missed = Array.isArray(obs.missed_targets) ? obs.missed_targets : [];
  if (fixed.length > 0 || missed.length > 0) {
    out.push("  - Targets: fixed=[" + (fixed.join(", ") || "none") + "] | missed=[" + (missed.join(", ") || "none") + "]");
  }
  if (obs.evidence) {
    out.push("  - Evidence: " + obs.evidence);
  }
  out.push(
    "  - Provenance: harness=" + ((prov.harness || []).join(",") || "-") + " | model=" + (prov.model || "unspecified") + " | domain=" + (prov.domain || "general") + " | date=" + (prov.date || "-") + " | source=" + (prov.source || "manual")
  );
  return out;
}

export function renderSimMd(memory = {}, catalog = []) {
  const diverged = catalog.filter((c) => c.status === "diverged").map((c) => c.folder);
  const entries = Array.isArray(memory.entries) ? memory.entries : [];
  const problems = entries.filter((e) => (e.entry_kind || "problem") === "problem");
  const guardrails = entries.filter((e) => e.entry_kind === "guardrail");
  const paper = memory.paper || {
    title: "Self-Improvement Memory for Coding Agents (SIM)",
    arxiv: "2611.18856",
    adaptation: "Separates routine Task Policy reads from full Optimizer and Transfer history.",
  };

  const lines = [
    "# SIM (Self-Improvement Memory)",
    "",
    "Shared cross-harness optimization and failure-transfer memory. Read during recurring issue triage, skill/rule updates, or harness/model migrations; routine tasks should read " + BT + "CURRENT.md" + BT + " instead.",
    "Reference: " + paper.title + " (arXiv:" + paper.arxiv + ").",
    paper.adaptation || "",
    "Built: " + (memory.built_at || new Date().toISOString()) + " (Schema: " + BT + (memory.schema || "sim.v2") + BT + ")",
    "",
    "Query: " + BT + "harness-memory query --problem <keywords>" + BT + " or " + BT + "--for-harness <harness> --for-model <model>" + BT + ".",
    "Write: " + BT + "harness-memory attempt ..." + BT + " (record attempt) or " + BT + "harness-memory verify --attempt-id <id> ..." + BT + " (backfill verification without editing history).",
    "",
    "Indexed skills: " + catalog.length + "; diverged: " + diverged.length + (diverged.length ? " (" + diverged.join(", ") + ")" : "") + ". Diverged copies are intentionally isolated per harness root.",
    "",
    "## 1. Empirical Problems",
    "",
  ];

  if (problems.length === 0) {
    lines.push("No empirical problems recorded yet. Use " + BT + "harness-memory attempt" + BT + " or " + BT + "harness-memory init --with-examples" + BT + " to get started.", "");
  } else {
    for (const entry of problems) {
      const metaBits = [
        "domain=" + BT + (entry.domain || "general") + BT,
        "scope=" + BT + (entry.scope || "shared") + BT,
        "transfer=" + BT + (entry.transfer_mode || "direct") + BT,
        "decision=" + BT + (entry.decision || "review") + BT,
      ];
      if (Array.isArray(entry.recheck_on) && entry.recheck_on.length > 0) {
        metaBits.push("recheck_on=" + BT + entry.recheck_on.join(",") + BT);
      }
      if (entry.parent_id) {
        metaBits.push("parent=" + BT + entry.parent_id + BT);
      }
      lines.push("### " + entry.id, "", "Problem: " + entry.problem, metaBits.join(" | "), "");
      if (Array.isArray(entry.verified_on) && entry.verified_on.length > 0) {
        const vStr = entry.verified_on.map((v) => v.harness + "@" + v.model + "(" + v.status + ")").join(", ");
        lines.push("Verified matrix: " + vStr, "");
      }
      for (const att of entry.attempts || []) {
        lines.push(...renderAttemptLines(att));
      }
      lines.push("");
    }
  }

  lines.push("## 2. Cross-Harness Guardrails", "");
  if (guardrails.length === 0) {
    lines.push("No structured guardrail entries recorded yet.", "");
  } else {
    for (const entry of guardrails) {
      const metaBits = [
        "domain=" + BT + (entry.domain || "general") + BT,
        "scope=" + BT + (entry.scope || "shared") + BT,
        "transfer=" + BT + (entry.transfer_mode || "direct") + BT,
        "decision=" + BT + (entry.decision || "retain") + BT,
      ];
      lines.push("### " + entry.id, "", "Guardrail: " + entry.problem, metaBits.join(" | "), "");
      for (const att of entry.attempts || []) {
        lines.push(...renderAttemptLines(att));
      }
      lines.push("");
    }
  }

  lines.push(
    "## Transfer Modes (SIM Appendix D.2 & Table 4)",
    "",
    "1. " + BT + "direct" + BT + ": invariant across harnesses and models; keep directly without dropping checks.",
    "2. " + BT + "recalibrate" + BT + ": keep the mechanism skeleton, then recalibrate thresholds, timeouts, paths, or budgets for the target model/environment.",
    "3. " + BT + "extend" + BT + ": keep the original gate rationale and add target-specific acceptance checks.",
    "4. " + BT + "setting-specific" + BT + ": valid only within its declared " + BT + "scope" + BT + "; do not export to other harnesses.",
    "5. Never mark " + BT + "unmeasured" + BT + " or " + BT + "paper-only" + BT + " entries as verified; backfill empirical outcomes via " + BT + "harness-memory verify" + BT + ".",
    ""
  );
  return lines.join("\n");
}

export function renderSkillsMd(catalog = []) {
  const lines = [
    "# Skills Governance Matrix",
    "",
    "- " + BT + "same" + BT + ": both " + BT + "SKILL.md" + BT + " and full directory tree SHA-256 hashes match across roots.",
    "- " + BT + "diverged" + BT + ": same folder name with differing " + BT + "SKILL.md" + BT + " (" + BT + "md+files" + BT + ") or supporting scripts (" + BT + "files-only" + BT + "). Read the copy matching the active harness and never overwrite automatically.",
    "- " + BT + "unlinked-copy" + BT + ": identical content stored in multiple physical directories instead of symlinks; editing one copy will cause drift.",
    "",
    "| Folder | Status | Copies |",
    "|---|---|---|",
  ];

  if (catalog.length === 0) {
    lines.push("| *(no skills discovered in configured roots)* | - | - |");
  } else {
    for (const item of catalog) {
      if (item.status === "same") {
        const note = item.physical_duplicate ? " *(unlinked-copy)*" : "";
        const canonical = item.canonical_path || item.copies?.[0]?.path || "";
        lines.push("| " + BT + item.folder + BT + " | same | " + BT + canonical + BT + note + " |");
      } else {
        const parts = (item.copies || []).map(
          (c) => "**" + c.root + "**: " + BT + c.path + BT + " (" + BT + c.tree_sha256_12 + BT + ")"
        );
        const reason = item.diverge_reason === "supporting_files_only" ? "files-only" : "md+files";
        lines.push("| " + BT + item.folder + BT + " | diverged | (" + reason + ") " + parts.join("<br>") + " |");
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function renderStarterRobustMd() {
  return [
    "# Verification and Deduplication Loop (ROBUST)",
    "",
    "Keep recurring fixes durable across all coding harnesses by recording predictions before changes and backfilling measured outcomes afterward.",
    "",
    "## Before Making Changes",
    "",
    "1. Read " + BT + "CURRENT.md" + BT + " and avoid relying on archived guidance listed in " + BT + "STALE.md" + BT + ".",
    "2. Query existing attempts before trying a fix:",
    "   " + FENCE + "bash",
    "   harness-memory query --problem <keywords>",
    "   harness-memory query --unresolved",
    "   " + FENCE,
    "3. Inspect each prior attempt install_state, fixed_targets, and missed_targets:",
    "   - Do not repeat an approach already marked " + BT + "regressed" + BT + " or " + BT + "reverted" + BT + " under identical conditions.",
    "   - For entries with " + BT + "transfer_mode=extend" + BT + ", preserve the original gate rationale while adding new acceptance checks.",
    "",
    "## After Applying and Testing a Fix",
    "",
    "1. Append a new attempt with explicit predicted targets:",
    "   " + FENCE + "bash",
    "   harness-memory attempt \\",
    "     --problem-id <slug> --problem \"<root cause>\" \\",
    "     --attempt-id <unique-id> --action revise \\",
    "     --artifact-kind script --artifact-ref <path> \\",
    "     --transfer-mode recalibrate --recheck-on env_change \\",
    "     --rationale \"<why this change fixes the root cause>\" \\",
    "     --predicted \"<expected outcome>\" --predicted-targets \"check1,check2\" \\",
    "     --observed-status unmeasured --observed \"Pending verification\" \\",
    "     --harness codex --model \"<model>\" --domain \"<domain>\"",
    "   " + FENCE,
    "2. Backfill measured verification as an append-only event (never edit historical JSONL lines):",
    "   " + FENCE + "bash",
    "   harness-memory verify \\",
    "     --attempt-id <unique-id> \\",
    "     --observed-status confirmed \\",
    "     --observed \"<measured outcome>\" \\",
    "     --fixed-targets \"check1,check2\" --clear-missed \\",
    "     --evidence \"<test command or commit ref>\" \\",
    "     --harness codex --model \"<model>\"",
    "   " + FENCE,
    "3. Merge duplicate problem slugs via append-only aliases:",
    "   " + FENCE + "bash",
    "   harness-memory alias --from <duplicate-slug> --to <canonical-slug>",
    "   " + FENCE,
    "",
    "Never write API keys, tokens, passwords, or private personal data into memory files.",
    "",
  ].join("\n");
}

export function renderStarterTransferMd() {
  return [
    "# Cross-Harness and Model Transfer Protocol (TRANSFER)",
    "",
    "Maintain one canonical Unified Memory store instead of copying " + BT + "SIM.md" + BT + " into individual harness memory files.",
    "",
    "## Pre-Migration Review (CRSI)",
    "",
    "Before migrating workflows to a new harness or model, run a transfer review:",
    "",
    FENCE + "bash",
    "harness-memory query --for-harness <codex|claude-code|copilot|gemini|openclaw> --for-model <model>",
    FENCE,
    "",
    "Act according to each entry transfer_mode:",
    "",
    "- **" + BT + "direct" + BT + "**: interface invariant; reuse directly without dropping safety checks.",
    "- **" + BT + "recalibrate" + BT + "**: reuse the mechanism skeleton, then recalibrate timeouts, step budgets, paths, or limits for the target environment.",
    "- **" + BT + "extend" + BT + "**: retain the guardrail rationale and add acceptance predicates required by the new task.",
    "- **" + BT + "setting-specific" + BT + "**: scoped strictly to its declared harness; do not export elsewhere.",
    "",
    "## Skill Selection",
    "",
    "Inspect skill hashes and resolve harness-specific copies before linking or editing:",
    "",
    FENCE + "bash",
    "harness-memory skills list",
    "harness-memory skills detail <folder>",
    FENCE,
    "",
  ].join("\n");
}

export function renderStarterStaleMd() {
  return [
    "# Quarantined Stale Guidance (STALE)",
    "",
    "Use this file to quarantine outdated assumptions, retired paths, or obsolete operational metrics so agents do not copy stale facts back into active configs.",
    "",
    "- Point-in-time metrics (free disk space, listener states, active sessions) must always be measured live instead of copied from historical snapshots.",
    "- Diverged skill folders across harnesses must never be merged blindly; inspect diffs via " + BT + "harness-memory skills detail <folder>" + BT + " first.",
    "- Full " + BT + "SIM.md" + BT + " files should not be injected verbatim into routine conversations; read " + BT + "CURRENT.md" + BT + " and query targeted entries on demand.",
    "",
  ].join("\n");
}

export function renderStarterCloudMd() {
  return [
    "# Cloud-Shareable Policy (CLOUD)",
    "",
    "Sanitized policy safe to attach via " + BT + "@kb:cloud-policy" + BT + " on cloud-hosted harnesses (" + BT + "gemini" + BT + ", " + BT + "muse" + BT + ") without exposing local paths, private network addresses, hostnames, or credentials.",
    "",
    "## Evidence & Source Discipline",
    "",
    "- State source dates and applicable scope explicitly; separate direct observations from inferences.",
    "- Before combining records across periods or entities, align identifiers, timestamps, and definitions.",
    "",
    "## Delivery & Verification",
    "",
    "- Verify deliverables from the end-user entry point rather than relying solely on intermediate status codes.",
    "- When runtime execution or live data is unavailable in a cloud session, mark items as pending verification and specify the exact check required.",
    "- Never include secrets, tokens, private URLs, or personal identifiers in prompts or outputs.",
    "",
  ].join("\n");
}
