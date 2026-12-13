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

function normalizeLang(raw) {
  if (typeof raw !== "string") return "";
  const clean = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!clean) return "";
  if (clean === "zh" || clean.startsWith("zh-") || clean.startsWith("zh.") || clean === "chinese") {
    return "zh";
  }
  if (clean === "en" || clean.startsWith("en-") || clean.startsWith("en.") || clean === "english") {
    return "en";
  }
  return "";
}

function resolveLang(flagLang, env = process.env) {
  const fromFlag = normalizeLang(flagLang);
  if (fromFlag) return fromFlag;
  const fromHubEnv = normalizeLang(env?.HARNESS_HUB_LANG);
  if (fromHubEnv) return fromHubEnv;
  const localeRaw = env?.LC_ALL || env?.LC_MESSAGES || env?.LANG || "";
  const fromLocale = normalizeLang(localeRaw);
  if (fromLocale) return fromLocale;
  return "en";
}

const MESSAGES = {
  en: {
    help: [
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
      "  --lang <en|zh>              CLI output language (or HARNESS_HUB_LANG / LC_ALL / LANG)",
      "  --json                      Output strictly machine-readable JSON",
      "  -h, --help                  Show this help message",
    ].join("\n"),
    initDone: "Initialized unified memory at {dir}",
    initCreated: "Created: {files}",
    initAlready: "Already initialized (no files overwritten).",
    buildSummary:
      "Rebuilt at {at} | entries={total} problems={problems} (unresolved={unresolved}) guardrails={guardrails} skills={skills} diverged={diverged}",
    statsHeader: "# Unified Memory Stats (builtAt={builtAt})",
    statsEntries:
      "entries={total} problems={problems} (resolved={resolved}, unresolved={unresolved}) guardrails={guardrails} aliases={aliases}",
    statsSkills:
      "skills={total} same={same} diverged={diverged} unlinkedDuplicates={unlinked}",
    queryNoSkills: "No matching skills.",
    queryMigrationHeader: "# CRSI Migration Review: {harness}{model} ({count} matched)",
    queryEmpty: "No matching entries.",
    entryProblemLabel: "Problem",
    entryGuardrailLabel: "Guardrail",
    entryMigration: "Migration [{action}]: {notes}",
    entryMigrationReuse: "Ready to reuse directly.",
    entryRationale: "Rationale",
    entryObserved: "Observed",
    entryTargets: "Targets: fixed=[{fixed}] | missed=[{missed}]",
    none: "none",
    attemptDone: "Appended attempt {attemptId} to {entryId}",
    verifyDone: "Verified attempt {attemptId} ({entryId})",
    aliasDone: "Aliased {fromId} -> {toId}",
    skillsSummary:
      "Skills: total={total} same={same} diverged={diverged} unlinkedDuplicates={unlinked}",
    skillsEmpty: "No skills discovered across configured roots.",
    skillsUnlinkedTag: "unlinked-copy",
    skillsRootsLabel: "roots",
    skillDetailHeader: "# Skill: {folder} ({status})",
    skillSymlinkTag: "symlink",
    skillLinked: "Linked {folder} -> {targetPath}",
    skillAlreadyLinked: "Already linked {folder} -> {targetPath}",
    skillLinkRefused: "Link refused: {error}",
    skillUnknownSub: "Unknown skills subcommand: {sub}",
    nativeEmpty: "No local native harness instruction/memory files detected.",
    nativeItem: "- [{harness}] {label} ({path}, {bytes} bytes)",
    nativeDetailedHeader: "# Native Memory Probes (scannedAt={at})",
    nativeDetailedDetected: "Detected harnesses: {harnesses}",
    nativeDetailedWorkspace: "Workspace instruction files: {count}",
    docHeader: "[Document: {file} | {lines} lines]",
    docTruncated: "... ({returned}/{total} lines shown)",
    unknownCommand: "Unknown command: {cmd}\nRun with --help for usage.",
    errorPrefix: "Error: {message}",
    actions: {
      reuse: "reuse",
      recalibrate: "recalibrate",
      extend: "extend",
      verify: "verify",
      skip: "skip",
    },
    skillStatus: {
      same: "same",
      diverged: "diverged",
    },
  },
  zh: {
    help: [
      "harness-memory — 纯 Node 跨 Harness 统一记忆引擎命令行工具 (SIM v2)",
      "",
      "用法：",
      "  harness-memory <命令> [选项]",
      "",
      "命令：",
      "  init [--dir <路径>] [--with-examples] [--json]",
      "      幂等初始化干净的统一记忆目录（零个人隐私数据，可选生成通用工程示例）。",
      "  build [--dir <路径>] [--json]",
      "      重建 JSON 物化视图与分层 Markdown 文档。",
      "  query [--q|--problem <关键词>] [--domain <领域>] [--kind all|problem|guardrail]",
      "        [--harness <端>] [--for-harness <目标端>] [--for-model <目标模型>] [--unresolved]",
      "        [--skill <技能名>] [--catalog] [--stats] [--brief] [--json]",
      "      检索条目（支持英文与中文双字切分）、解析别名，或执行 CRSI 迁移审查。",
      "  attempt --problem-id <标识> --observed <实测摘要> [--problem <问题描述>] [--attempt-id <尝试ID>]",
      "          [--action <add|retain|revise|replace|remove>] [--artifact-kind <产物类型>]",
      "          [--artifact-ref <产物引用>] [--rationale <理由>] [--predicted <预期>]",
      "          [--predicted-targets <逗号分隔>] [--observed-status <状态>]",
      "          [--fixed-targets <逗号分隔>] [--missed-targets <逗号分隔>] [--evidence <证据>]",
      "          [--harness <逗号分隔>] [--model <模型>] [--domain <领域>] [--scope <范围>]",
      "          [--transfer-mode <迁移模式>] [--recheck-on <重检触发>] [--entry-kind <类型>]",
      "          [--supersede <替代ID>] [--alias-of <归并ID>] [--json]",
      "      追加一条 SIM v2 尝试记录并自动重建视图。",
      "  verify --attempt-id <尝试ID> --observed-status <状态> --observed <实测摘要>",
      "         [--harness <逗号分隔>] [--model <模型>] [--fixed-targets <逗号分隔>]",
      "         [--missed-targets <逗号分隔>] [--clear-missed] [--evidence <证据>] [--json]",
      "      以追加事件方式回填既有尝试的实测验证结果。",
      "  alias --from <重复ID> --to <规范ID> [--supersede <逗号分隔>] [--json]",
      "      将重复问题标识合并到规范条目。",
      "  skills [list | detail <目录名> | link <目录名> --root <根ID> --confirm] [--json]",
      "      检查多根技能哈希矩阵、查看 LCS 差异，或经显式确认后建立软链。",
      "  native [--workspace <工作区路径>] [--detailed] [--json]",
      "      只读扫描本机各 Harness 原生指令与记忆文件。",
      "  scan | reflect [--hours <小时数>] [--dry-run] [--json]",
      "      运行本机中英文增量复盘扫描器。",
      "  doc <current|index|sim|robust|transfer|stale|skills> [--json]",
      "      输出指定分层 Markdown 记忆文档。",
      "",
      "通用选项：",
      "  --dir, --memory-dir <路径>  指定统一记忆存储目录",
      "  --workspace <路径>          附加工作区目录用于原生记忆与 .learnings 扫描",
      "  --lang <en|zh>              CLI 输出语言（也可通过 HARNESS_HUB_LANG / LC_ALL / LANG 自动检测）",
      "  --json                      输出严格可机读的 JSON",
      "  -h, --help                  显示此帮助信息",
    ].join("\n"),
    initDone: "已初始化统一记忆目录：{dir}",
    initCreated: "新建文件：{files}",
    initAlready: "目录已初始化（未覆盖任何现有文件）。",
    buildSummary:
      "重建完成（{at}）| 总条目={total} 问题={problems}（未闭环={unresolved}） 护栏={guardrails} 技能={skills} 分叉={diverged}",
    statsHeader: "# 统一记忆统计（构建时间：{builtAt}）",
    statsEntries:
      "总条目={total} 问题={problems}（已闭环={resolved}，未闭环={unresolved}） 护栏={guardrails} 别名={aliases}",
    statsSkills:
      "技能总数={total} 一致={same} 分叉={diverged} 未软链副本={unlinked}",
    queryNoSkills: "未找到匹配的技能。",
    queryMigrationHeader: "# CRSI 迁移审查：{harness}{model}（命中 {count} 条）",
    queryEmpty: "未找到匹配条目。",
    entryProblemLabel: "问题",
    entryGuardrailLabel: "护栏",
    entryMigration: "迁移建议 [{action}]：{notes}",
    entryMigrationReuse: "可直接复用。",
    entryRationale: "理由",
    entryObserved: "实测",
    entryTargets: "目标：已修复=[{fixed}] | 未闭环=[{missed}]",
    none: "无",
    attemptDone: "已追加尝试 {attemptId} 至条目 {entryId}",
    verifyDone: "已回填验证记录 {attemptId}（所属条目：{entryId}）",
    aliasDone: "已添加别名映射：{fromId} -> {toId}",
    skillsSummary:
      "技能矩阵：总数={total} 一致={same} 分叉={diverged} 未软链副本={unlinked}",
    skillsEmpty: "已配置的技能根目录中未发现技能。",
    skillsUnlinkedTag: "未软链副本",
    skillsRootsLabel: "所在根目录",
    skillDetailHeader: "# 技能详情：{folder}（状态：{status}）",
    skillSymlinkTag: "软链",
    skillLinked: "已建立软链：{folder} -> {targetPath}",
    skillAlreadyLinked: "软链已存在：{folder} -> {targetPath}",
    skillLinkRefused: "已拒绝建立软链：{error}",
    skillUnknownSub: "未知的 skills 子命令：{sub}",
    nativeEmpty: "未检测到本机原生 Harness 指令或记忆文件。",
    nativeItem: "- [{harness}] {label}（{path}，{bytes} 字节）",
    nativeDetailedHeader: "# 本机原生记忆探测（扫描时间：{at}）",
    nativeDetailedDetected: "已检测到的 Harness：{harnesses}",
    nativeDetailedWorkspace: "工作区指令文件数：{count}",
    docHeader: "[文档：{file} | 共 {lines} 行]",
    docTruncated: "...（已显示 {returned}/{total} 行）",
    unknownCommand: "未知命令：{cmd}\n请运行 --help 查看用法。",
    errorPrefix: "错误：{message}",
    actions: {
      reuse: "直接复用",
      recalibrate: "重校参数",
      extend: "扩展检查",
      verify: "补充验证",
      skip: "跳过导出",
    },
    skillStatus: {
      same: "一致",
      diverged: "已分叉",
    },
  },
};

function t(lang, key, vars = {}) {
  const dict = MESSAGES[lang] || MESSAGES.en;
  let text = String(dict[key] ?? MESSAGES.en[key] ?? key);
  for (const [k, v] of Object.entries(vars)) {
    text = text.replaceAll("{" + k + "}", String(v ?? ""));
  }
  return text;
}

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

function printHelp(lang) {
  process.stdout.write(t(lang, "help") + "\n");
}

function localizeAction(lang, action) {
  const dict = (MESSAGES[lang] || MESSAGES.en).actions || {};
  return dict[action] || action;
}

function localizeSkillStatus(lang, status) {
  const dict = (MESSAGES[lang] || MESSAGES.en).skillStatus || {};
  return dict[status] || status;
}

function renderReflectionZh(report) {
  const lines = [
    "# 复盘扫描报告（" + (report.generated_at || "-") + "）",
    "",
    "- 扫描窗口：" + (report.window_start || "-") + " -> " + (report.generated_at || "-") + "（" + (report.window_hours || 24) + " 小时）",
    "- 需要处理（action_required）：" + (report.action_required ? "是" : "否"),
    "- 升级等级（escalation_level）：" + (report.escalation_level || "none"),
    "- 摩擦/纠错会话数：" + (report.correction_threads?.length || 0),
    "- 待晋升 .learnings 模式数：" + (report.learning_promotions?.length || 0),
    "- 新增分叉技能数：" + (report.kb_drift?.newly_diverged_skills?.length || 0),
    "",
  ];

  if (report.hard_gate_escalations?.length) {
    lines.push("## 门禁升级提醒", "");
    for (const g of report.hard_gate_escalations) {
      lines.push(
        "- **[" + String(g.severity || "normal").toUpperCase() + "] " + g.gate_id + "**（" + g.domain + "）：" +
        g.reason + " -> " + (g.targets || []).join(", ")
      );
    }
    lines.push("");
  }

  if (report.correction_threads?.length) {
    lines.push("## 出现用户纠错或摩擦的会话", "");
    for (const th of report.correction_threads) {
      lines.push(
        "- **[" + th.harness + "] " + th.title + "**（" + th.thread_id + "，领域=" + th.domain + "，标签=" +
        (th.friction_tags || []).join(",") + "）"
      );
      for (const m of th.matched_user_messages || []) {
        lines.push("  - " + (m.at ? "[" + m.at + "] " : "") + m.text);
      }
    }
    lines.push("");
  }

  if (report.learning_promotions?.length) {
    lines.push("## 待晋升 .learnings 模式", "");
    for (const p of report.learning_promotions) {
      lines.push(
        "- **" + p.pattern_key + "**（次数=" + p.occurrence_count + "，优先级=" + p.priority + "，领域=" + p.area + "）：" + p.summary
      );
    }
    lines.push("");
  }

  const drift = report.kb_drift || {};
  if (drift.newly_diverged_skills?.length || drift.unlinked_copy_skills?.length) {
    lines.push("## 知识库与技能漂移提醒", "");
    if (drift.newly_diverged_skills?.length) {
      lines.push("- 新增分叉技能：" + drift.newly_diverged_skills.join(", "));
    }
    if (drift.unlinked_copy_skills?.length) {
      lines.push("- 未软链同内容副本：" + drift.unlinked_copy_skills.join(", "));
    }
    lines.push("");
  }

  return lines.join("\n");
}

function printEntryText(entry, { brief = false, migrationItem = null, lang = "en" } = {}) {
  const bits = lang === "zh"
    ? [
        "类型=" + (entry.entry_kind || "problem"),
        "领域=" + (entry.domain || "general"),
        "范围=" + (entry.scope || "shared"),
        "迁移=" + (entry.transfer_mode || "direct"),
        "状态=" + (entry.resolutionState || entry.latestStatus || "unmeasured"),
      ]
    : [
        "kind=" + (entry.entry_kind || "problem"),
        "domain=" + (entry.domain || "general"),
        "scope=" + (entry.scope || "shared"),
        "transfer=" + (entry.transfer_mode || "direct"),
        "state=" + (entry.resolutionState || entry.latestStatus || "unmeasured"),
      ];
  const leadLabel = entry.entry_kind === "guardrail"
    ? t(lang, "entryGuardrailLabel")
    : t(lang, "entryProblemLabel");
  const sep = lang === "zh" ? "：" : ": ";

  process.stdout.write("\n## " + entry.id + " [" + bits.join(" | ") + "]\n");
  process.stdout.write(leadLabel + sep + (entry.problem || entry.id) + "\n");
  if (migrationItem) {
    const notes = migrationItem.reasons?.length
      ? migrationItem.reasons.join(" ")
      : t(lang, "entryMigrationReuse");
    process.stdout.write(
      t(lang, "entryMigration", {
        action: localizeAction(lang, migrationItem.action),
        notes,
      }) + "\n"
    );
  }
  for (const att of entry.attempts || []) {
    const st = att.install_state || "active";
    const sup = att.superseded_by ? " -> " + att.superseded_by : "";
    const obs = att.observed || {};
    if (brief) {
      process.stdout.write(
        "- " + att.id + " [" + st + sup + "] status=" + (obs.status || "unmeasured") +
        " ref=" + (att.artifact?.ref || "") + "\n"
      );
    } else {
      process.stdout.write(
        "- " + att.id + " [" + st + sup + "] " + att.action + " " +
        (att.artifact?.kind || "memory") + ":" + (att.artifact?.ref || "") + "\n"
      );
      process.stdout.write("  " + t(lang, "entryRationale") + sep + (att.rationale || "-") + "\n");
      process.stdout.write(
        "  " + t(lang, "entryObserved") + sep + (obs.status || "unmeasured") + " — " + (obs.summary || "-") + "\n"
      );
      if (obs.fixed_targets?.length || obs.missed_targets?.length) {
        process.stdout.write(
          "  " + t(lang, "entryTargets", {
            fixed: obs.fixed_targets?.join(", ") || t(lang, "none"),
            missed: obs.missed_targets?.join(", ") || t(lang, "none"),
          }) + "\n"
        );
      }
    }
  }
}

async function main(parsed) {
  const { positional, flags } = parsed;
  const lang = resolveLang(flags.lang);
  const cmd = positional[0] || "";
  if (!cmd || cmd === "help" || flags.help || flags.h) {
    printHelp(lang);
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
      process.stdout.write(t(lang, "initDone", { dir: res.memoryDir }) + "\n");
      process.stdout.write(
        res.createdFiles.length
          ? t(lang, "initCreated", { files: res.createdFiles.join(", ") }) + "\n"
          : t(lang, "initAlready") + "\n"
      );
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
        t(lang, "buildSummary", {
          at: res.refreshedAt,
          total: s.totalEntries,
          problems: s.problemCount,
          unresolved: s.unresolvedCount,
          guardrails: s.guardrailCount,
          skills: s.skills.total,
          diverged: s.skills.diverged,
        }) + "\n"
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
      process.stdout.write(t(lang, "statsHeader", { builtAt: s.builtAt || "-" }) + "\n");
      process.stdout.write(
        t(lang, "statsEntries", {
          total: s.totalEntries,
          problems: s.problemCount,
          resolved: s.resolvedCount,
          unresolved: s.unresolvedCount,
          guardrails: s.guardrailCount,
          aliases: s.aliasCount,
        }) + "\n"
      );
      process.stdout.write(
        t(lang, "statsSkills", {
          total: s.skills.total,
          same: s.skills.same,
          diverged: s.skills.diverged,
          unlinked: s.skills.unlinkedDuplicates,
        }) + "\n"
      );
      return;
    }
    if (res.skills) {
      if (res.skills.length === 0) {
        process.stdout.write(t(lang, "queryNoSkills") + "\n");
        return;
      }
      for (const sk of res.skills) {
        const target = sk.resolvedForHarness || sk.canonical_path || sk.copies?.[0]?.path || "-";
        const statusLabel = localizeSkillStatus(lang, sk.status);
        process.stdout.write(statusLabel.padEnd(9) + " " + sk.folder + " -> " + target + "\n");
      }
      return;
    }
    if (res.migrationReview) {
      const mr = res.migrationReview;
      process.stdout.write(
        t(lang, "queryMigrationHeader", {
          harness: mr.targetHarness,
          model: mr.targetModel ? " @ " + mr.targetModel : "",
          count: mr.totalMatched,
        }) + "\n"
      );
    }
    const migMap = new Map((res.migrationReview?.items || []).map((it) => [it.entryId, it]));
    if (res.results.length === 0) {
      process.stdout.write(t(lang, "queryEmpty") + "\n");
      return;
    }
    for (const entry of res.results) {
      printEntryText(entry, {
        brief: Boolean(flags.brief),
        migrationItem: migMap.get(entry.id) || null,
        lang,
      });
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
    else process.stdout.write(t(lang, "attemptDone", { attemptId: res.attemptId, entryId: res.entryId }) + "\n");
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
    else process.stdout.write(t(lang, "verifyDone", { attemptId: res.attemptId, entryId: res.entryId || "-" }) + "\n");
    return;
  }

  if (cmd === "alias") {
    const res = await service.addAlias(flags.from || positional[1], flags.to || positional[2], {
      supersede: flags.supersede,
      supersededBy: flags["superseded-by"],
    });
    if (asJson) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write(t(lang, "aliasDone", { fromId: res.fromId, toId: res.toId }) + "\n");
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
      process.stdout.write(
        t(lang, "skillsSummary", {
          total: res.summary.total,
          same: res.summary.same,
          diverged: res.summary.diverged,
          unlinked: res.summary.unlinkedDuplicates,
        }) + "\n"
      );
      if (res.skills.length === 0) {
        process.stdout.write(t(lang, "skillsEmpty") + "\n");
        return;
      }
      for (const sk of res.skills) {
        const roots = sk.copies.map((c) => c.root).join(",");
        const statusLabel = localizeSkillStatus(lang, sk.status);
        const dupNote = sk.physicalDuplicate ? ", " + t(lang, "skillsUnlinkedTag") : "";
        process.stdout.write(
          "- " + sk.folder + " [" + statusLabel + dupNote + "] " +
          t(lang, "skillsRootsLabel") + "=" + roots + "\n"
        );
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
      process.stdout.write(
        t(lang, "skillDetailHeader", {
          folder: res.skill.folder,
          status: localizeSkillStatus(lang, res.skill.status),
        }) + "\n"
      );
      for (const c of res.copies) {
        const symNote = c.symlink ? ", " + t(lang, "skillSymlinkTag") : "";
        process.stdout.write(
          "- " + c.root + ": " + c.realPath + " [md=" + c.sha256_12 +
          ", tree=" + c.treeSha256_12 + symNote + "]\n"
        );
      }
      if (res.diff) process.stdout.write("\n" + res.diff + "\n");
      return;
    }
    if (sub === "link") {
      const folder = positional[2] || flags.folder;
      const targetRoot = flags.root || flags["target-root"] || "";
      const res = await service.linkSkill({ folder, targetRoot, confirm: Boolean(flags.confirm) });
      if (asJson) {
        process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else if (res.ok) {
        const key = res.alreadyLinked ? "skillAlreadyLinked" : "skillLinked";
        process.stdout.write(t(lang, key, { folder, targetPath: res.targetPath }) + "\n");
      } else {
        process.stderr.write(t(lang, "skillLinkRefused", { error: res.error }) + "\n");
      }
      if (!res.ok) process.exit(1);
      return;
    }
    process.stderr.write(t(lang, "skillUnknownSub", { sub }) + "\n");
    process.exit(2);
  }

  if (cmd === "native") {
    const detailed = Boolean(flags.detailed);
    const res = await service.getNativeMemories({ detailed });
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    if (detailed && res && !Array.isArray(res)) {
      process.stdout.write(t(lang, "nativeDetailedHeader", { at: res.scannedAt || "-" }) + "\n");
      const detected = (res.detectedHarnesses || []).join(", ") || t(lang, "none");
      process.stdout.write(t(lang, "nativeDetailedDetected", { harnesses: detected }) + "\n");
      process.stdout.write(
        t(lang, "nativeDetailedWorkspace", { count: (res.workspaceInstructions || []).length }) + "\n"
      );
      for (const ws of res.workspaceInstructions || []) {
        process.stdout.write(
          t(lang, "nativeItem", {
            harness: ws.harness,
            label: ws.workspaceName + " · " + ws.relativePath,
            path: ws.path,
            bytes: ws.sizeBytes,
          }) + "\n"
        );
      }
      return;
    }
    const items = Array.isArray(res) ? res : [];
    if (items.length === 0) {
      process.stdout.write(t(lang, "nativeEmpty") + "\n");
      return;
    }
    for (const item of items) {
      process.stdout.write(
        t(lang, "nativeItem", {
          harness: item.harness,
          label: item.label,
          path: item.path,
          bytes: item.bytes,
        }) + "\n"
      );
    }
    return;
  }

  if (cmd === "reflect" || cmd === "scan") {
    const hours = flags.hours ? Number(flags.hours) : 24;
    const res = await service.runReflection({ hours, dryRun: Boolean(flags["dry-run"]) });
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      const md = lang === "zh" ? renderReflectionZh(res.report) : res.report.summary_md;
      process.stdout.write(md + "\n");
    }
    return;
  }

  if (cmd === "doc") {
    const docName = positional[1] || "current";
    const res = await service.getDoc(docName);
    if (asJson) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(t(lang, "docHeader", { file: res.file || res.name, lines: res.totalLines ?? 0 }) + "\n\n");
      process.stdout.write(res.content + "\n");
      if (res.truncated) {
        process.stdout.write(
          t(lang, "docTruncated", { returned: res.returnedLines, total: res.totalLines }) + "\n"
        );
      }
    }
    return;
  }

  process.stderr.write(t(lang, "unknownCommand", { cmd }) + "\n");
  process.exit(2);
}

const parsedArgs = parseArgs(process.argv.slice(2));
const cliLang = resolveLang(parsedArgs.flags.lang);

main(parsedArgs).catch((err) => {
  const code = err?.statusCode === 400 ? 2 : 1;
  process.stderr.write(t(cliLang, "errorPrefix", { message: err?.message || String(err) }) + "\n");
  process.exit(code);
});
