#!/usr/bin/env node
import { createMemoryService } from "../server/memory/index.mjs";

const BOOLEAN_FLAGS = new Set([
  "with-examples",
  "unresolved",
  "unresolved-only",
  "catalog",
  "stats",
  "brief",
  "json",
  "confirm",
  "clear-missed",
  "dry-run",
  "detailed",
  "help",
  "h",
]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const k = arg.slice(2, eq);
        const v = arg.slice(eq + 1);
        flags[k] = v;
      } else {
        const k = arg.slice(2);
        if (BOOLEAN_FLAGS.has(k)) {
          flags[k] = true;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
          flags[k] = argv[++i];
        } else {
          flags[k] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  const lines = [
    "harness-memory — Pure-Node Unified Cross-Harness Memory CLI (SIM v2)",
    "",
    "Usage:",
    "  harness-memory <command> [options]",
    "",
    "Commands:",
    "  init [--dir <path>] [--with-examples] [--json]",
    "      Idempotently initialize a clean memory directory (zero personal data).",
    "  build [--dir <path>] [--json]",
    "      Rebuild materialized JSON views and layered Markdown docs.",
    "  query [--q|--problem <text>] [--domain <d>] [--kind all|problem|guardrail]",
    "        [--harness <h>] [--for-harness <h>] [--for-model <m>] [--unresolved]",
    "        [--skill <name>] [--catalog] [--stats] [--brief] [--json]",
    "      Search entries (Latin + CJK bigrams), resolve aliases, or run CRSI migration checks.",
    "  attempt --problem-id <id> --observed <text> [--problem <text>] [--attempt-id <id>]",
    "          [--action <add|retain|revise|replace|remove>] [--artifact-kind <kind>]",
    "          [--artifact-ref <ref>] [--rationale <text>] [--predicted <text>]",
    "          [--predicted-targets <csv>] [--observed-status <status>]",
    "          [--fixed-targets <csv>] [--missed-targets <csv>] [--evidence <text>]",
    "          [--harness <csv>] [--model <m>] [--domain <d>] [--scope <s>]",
    "          [--transfer-mode <tm>] [--recheck-on <csv>] [--entry-kind <kind>]",
    "          [--supersede <csv>] [--alias-of <id>] [--json]",
    "      Append a new SIM v2 attempt event and rebuild.",
    "  verify --attempt-id <id> --observed-status <status> --observed <text>",
    "         [--harness <csv>] [--model <m>] [--fixed-targets <csv>]",
    "         [--missed-targets <csv>] [--clear-missed] [--evidence <text>] [--json]",
    "      Backfill empirical verification for an existing attempt.",
    "  alias --from <dup-id> --to <canonical-id> [--supersede <csv>] [--json]",
    "      Merge a duplicate problem slug into a canonical entry.",
    "  skills [list | detail <folder> | link <folder> --root <root> --confirm] [--json]",
    "      Inspect multi-root skill hashes, view LCS diffs, or create opt-in symlinks.",
    "  native [--workspace <path>] [--detailed] [--json]",
    "      Inspect local read-only native harness memory and instruction files.",
    "  scan | reflect [--hours <n>] [--dry-run] [--json]",
    "      Run the local bilingual incremental reflection scanner.",
    "  doc <current|index|sim|robust|transfer|stale|skills> [--json]",
    "      Print a generated or starter Markdown memory document.",
    "",
    "Common Options:",
    "  --dir, --memory-dir <path>  Override memory storage directory",
    "  --workspace <path>          Include workspace directory for native/learnings probes",
    "  --json                      Output machine-readable JSON",
    "  -h, --help                  Show this help message",
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

function printEntryText(entry, { brief = false, migrationItem = null } = {}) {
  const bits = [
    "kind=" + (entry.entry_kind || "problem"),
    "domain=" + (entry.domain || "general"),
    "scope=" + (entry.scope || "shared"),
    "transfer=" + (entry.transfer_mode || "direct"),
    "state=" + (entry.resolutionState || entry.latestStatus || "unmeasured"),
  ];
  process.stdout.write("\n## " + entry.id + " [" + bits.join(" | ") + "]\n");
  process.stdout.write("Problem: " + (entry.problem || entry.id) + "\n");
  if (migrationItem) {
    const notes = migrationItem.reasons?.length ? migrationItem.reasons.join(" ") : "Ready to reuse directly.";
    process.stdout.write("Migration [" + migrationItem.action + "]: " + notes + "\n");
  }
  for (const att of entry.attempts || []) {
    const st = att.install_state || "active";
    const sup = att.superseded_by ? " -> " + att.superseded_by : "";
    const obs = att.observed || {};
    if (brief) {
      process.stdout.write("- " + att.id + " [" + st + sup + "] status=" + (obs.status || "unmeasured") + " ref=" + (att.artifact?.ref || "") + "\n");
    } else {
      process.stdout.write("- " + att.id + " [" + st + sup + "] " + att.action + " " + (att.artifact?.kind || "memory") + ":" + (att.artifact?.ref || "") + "\n");
      process.stdout.write("  Rationale: " + (att.rationale || "-") + "\n");
      process.stdout.write("  Observed: " + (obs.status || "unmeasured") + " — " + (obs.summary || "-") + "\n");
      if (obs.fixed_targets?.length || obs.missed_targets?.length) {
        process.stdout.write("  Targets: fixed=[" + (obs.fixed_targets?.join(", ") || "none") + "] | missed=[" + (obs.missed_targets?.join(", ") || "none") + "]\n");
      }
    }
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || "";
  if (!cmd || cmd === "help" || flags.help || flags.h) {
    printHelp();
    process.exit(0);
  }

  const memoryDir = flags.dir || flags["memory-dir"] || flags["kb-dir"] || undefined;
  const workspaces = flags.workspace ? String(flags.workspace).split(",").map((s) => s.trim()).filter(Boolean) : [];
  const service = createMemoryService({ memoryDir, workspaces });
  const asJson = Boolean(flags.json);

  if (cmd === "init") {
    const res = await service.ensureInitialized({ withExamples: Boolean(flags["with-examples"]) });
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write("Initialized unified memory at " + res.memoryDir + "\n");
      process.stdout.write(res.createdFiles.length ? "Created: " + res.createdFiles.join(", ") + "\n" : "Already initialized (no files overwritten).\n");
    }
    return;
  }

  if (cmd === "build" || cmd === "refresh") {
    const res = await service.rebuild();
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      const s = res.stats;
      process.stdout.write(
        "Rebuilt at " + res.refreshedAt + " | entries=" + s.totalEntries +
        " problems=" + s.problemCount + " (unresolved=" + s.unresolvedCount + ")" +
        " guardrails=" + s.guardrailCount + " skills=" + s.skills.total +
        " diverged=" + s.skills.diverged + "\n"
      );
    }
    return;
  }

  if (cmd === "query") {
    const res = await service.query({
      q: flags.q || flags.problem || flags.search || "",
      domain: flags.domain || "",
      kind: flags.kind || "all",
      harness: flags.harness || "",
      unresolvedOnly: Boolean(flags.unresolved || flags["unresolved-only"]),
      forHarness: flags["for-harness"] || "",
      forModel: flags["for-model"] || "",
      skill: flags.skill || "",
      catalog: Boolean(flags.catalog),
    });
    if (asJson) {
      process.stdout.write(JSON.stringify(flags.stats ? res.stats : res, null, 2) + "\n");
      return;
    }
    if (flags.stats) {
      const s = res.stats;
      process.stdout.write("# Unified Memory Stats (builtAt=" + (s.builtAt || "-") + ")\n");
      process.stdout.write("entries=" + s.totalEntries + " problems=" + s.problemCount + " (resolved=" + s.resolvedCount + ", unresolved=" + s.unresolvedCount + ") guardrails=" + s.guardrailCount + " aliases=" + s.aliasCount + "\n");
      process.stdout.write("skills=" + s.skills.total + " same=" + s.skills.same + " diverged=" + s.skills.diverged + " unlinkedDuplicates=" + s.skills.unlinkedDuplicates + "\n");
      return;
    }
    if (res.skills) {
      for (const sk of res.skills) {
        const target = sk.resolvedForHarness || sk.canonical_path || sk.copies?.[0]?.path || "-";
        process.stdout.write(sk.status.padEnd(9) + " " + sk.folder + " -> " + target + "\n");
      }
      return;
    }
    if (res.migrationReview) {
      const mr = res.migrationReview;
      process.stdout.write("# CRSI Migration Review: " + mr.targetHarness + (mr.targetModel ? " @ " + mr.targetModel : "") + " (" + mr.totalMatched + " matched)\n");
    }
    const migMap = new Map((res.migrationReview?.items || []).map((it) => [it.entryId, it]));
    if (res.results.length === 0) {
      process.stdout.write("No matching entries.\n");
      return;
    }
    for (const entry of res.results) {
      printEntryText(entry, { brief: Boolean(flags.brief), migrationItem: migMap.get(entry.id) || null });
    }
    return;
  }

  if (cmd === "attempt") {
    const res = await service.appendAttempt({
      problemId: flags["problem-id"] || flags["entry-id"],
      problem: flags.problem || flags.title || "",
      attemptId: flags["attempt-id"],
      action: flags.action || "add",
      artifactKind: flags["artifact-kind"] || "memory",
      artifactRef: flags["artifact-ref"] || flags["problem-id"] || "",
      files: flags.files,
      rationale: flags.rationale,
      predicted: flags.predicted,
      predictedTargets: flags["predicted-targets"],
      observedStatus: flags["observed-status"] || flags.status || "unmeasured",
      observed: flags.observed || flags.summary,
      fixedTargets: flags["fixed-targets"],
      missedTargets: flags["missed-targets"],
      clearMissed: Boolean(flags["clear-missed"]),
      evidence: flags.evidence || "",
      installState: flags["install-state"],
      harness: flags.harness || "codex",
      model: flags.model || "unspecified",
      domain: flags.domain || "general",
      scope: flags.scope || "shared",
      decision: flags.decision || "review",
      entryKind: flags["entry-kind"] || flags.kind,
      transferMode: flags["transfer-mode"],
      recheckOn: flags["recheck-on"],
      parentId: flags["parent-id"],
      aliasOf: flags["alias-of"],
      supersede: flags.supersede,
      source: flags.source || "cli",
    });
    if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write("Appended attempt " + res.attemptId + " to " + res.entryId + "\n");
    return;
  }

  if (cmd === "verify") {
    const res = await service.verifyAttempt(flags["attempt-id"] || positional[1], {
      observedStatus: flags["observed-status"] || flags.status || flags.outcome,
      observed: flags.observed || flags.summary || flags.evidence,
      harness: flags.harness || "codex",
      model: flags.model || "unspecified",
      fixedTargets: flags["fixed-targets"],
      missedTargets: flags["missed-targets"],
      clearMissed: Boolean(flags["clear-missed"]),
      evidence: flags.evidence || "",
      installState: flags["install-state"],
      supersede: flags.supersede,
    });
    if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write("Verified attempt " + res.attemptId + " (" + (res.entryId || "-") + ")\n");
    return;
  }

  if (cmd === "alias") {
    const res = await service.addAlias(flags.from || positional[1], flags.to || positional[2], {
      supersede: flags.supersede,
      supersededBy: flags["superseded-by"],
    });
    if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write("Aliased " + res.fromId + " -> " + res.toId + "\n");
    return;
  }

  if (cmd === "skills") {
    const sub = positional[1] || "list";
    if (sub === "list") {
      const res = await service.getSkillsMatrix();
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        return;
      }
      process.stdout.write("Skills: total=" + res.summary.total + " same=" + res.summary.same + " diverged=" + res.summary.diverged + " unlinkedDuplicates=" + res.summary.unlinkedDuplicates + "\n");
      for (const sk of res.skills) {
        const roots = sk.copies.map((c) => c.root).join(",");
        process.stdout.write("- " + sk.folder + " [" + sk.status + (sk.physicalDuplicate ? ", unlinked-copy" : "") + "] roots=" + roots + "\n");
      }
      return;
    }
    if (sub === "detail") {
      const folder = positional[2] || flags.folder;
      const res = await service.getSkillDetail(folder);
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
        return;
      }
      process.stdout.write("# Skill: " + res.skill.folder + " (" + res.skill.status + ")\n");
      for (const c of res.copies) {
        process.stdout.write("- " + c.root + ": " + c.realPath + " [md=" + c.sha256_12 + ", tree=" + c.treeSha256_12 + (c.symlink ? ", symlink" : "") + "]\n");
      }
      if (res.diff) process.stdout.write("\n" + res.diff + "\n");
      return;
    }
    if (sub === "link") {
      const folder = positional[2] || flags.folder;
      const targetRoot = flags.root || flags["target-root"] || "";
      const res = await service.linkSkill({ folder, targetRoot, confirm: Boolean(flags.confirm) });
      if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      else if (res.ok) process.stdout.write("Linked " + folder + " -> " + res.targetPath + "\n");
      else process.stderr.write("Link refused: " + res.error + "\n");
      if (!res.ok) process.exit(1);
      return;
    }
    process.stderr.write("Unknown skills subcommand: " + sub + "\n");
    process.exit(2);
  }

  if (cmd === "native") {
    const res = await service.getNativeMemories({ detailed: Boolean(flags.detailed) });
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    const items = Array.isArray(res) ? res : [];
    if (items.length === 0) {
      process.stdout.write("No local native harness instruction/memory files detected.\n");
      return;
    }
    for (const item of items) {
      process.stdout.write("- [" + item.harness + "] " + item.label + " (" + item.path + ", " + item.bytes + " bytes)\n");
    }
    return;
  }

  if (cmd === "reflect" || cmd === "scan") {
    const hours = flags.hours ? Number(flags.hours) : 24;
    const res = await service.runReflection({ hours, dryRun: Boolean(flags["dry-run"]) });
    if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write(res.report.summary_md + "\n");
    return;
  }

  if (cmd === "doc") {
    const docName = positional[1] || "current";
    const res = await service.getDoc(docName);
    if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write(res.content + "\n");
    return;
  }

  process.stderr.write("Unknown command: " + cmd + "\nRun with --help for usage.\n");
  process.exit(2);
}

main().catch((err) => {
  const code = err?.statusCode === 400 ? 2 : 1;
  process.stderr.write("Error: " + (err?.message || String(err)) + "\n");
  process.exit(code);
});
