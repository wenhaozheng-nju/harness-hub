#!/usr/bin/env node
import { createInterface } from "node:readline";
import { expandUserPath } from "../server/lib/platform.mjs";
import { createMemoryService } from "../server/memory/index.mjs";

function parseCliMemoryDir(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--dir" || arg === "--memory-dir" || arg === "--kb-dir") && argv[i + 1]) {
      return expandUserPath(String(argv[i + 1]));
    }
    const eqMatch = arg.match(/^--(?:dir|memory-dir|kb-dir)=(.+)$/);
    if (eqMatch) {
      return expandUserPath(eqMatch[1]);
    }
  }
  return undefined;
}

const memoryService = createMemoryService({
  memoryDir: parseCliMemoryDir(),
});

const string = { type: "string" };
const boolean = { type: "boolean" };
const strings = { type: "array", items: string };
const stringOrStrings = { anyOf: [string, strings] };
const choice = (...values) => ({ type: "string", enum: values });

const DOCUMENT_NAMES = [
  "current",
  "index",
  "sim",
  "robust",
  "transfer",
  "skills",
  "stale",
  "cloud",
];

const OBSERVED_STATUS_CHOICE = choice(
  "unmeasured",
  "confirmed",
  "partial",
  "regressed",
  "paper-only"
);
const INSTALL_STATE_CHOICE = choice(
  "proposed",
  "active",
  "superseded",
  "reverted",
  "reference"
);

function defineTool(description, properties, run, { required = [], readOnly = true } = {}) {
  return {
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: false,
      openWorldHint: false,
    },
    run,
  };
}

function formatQueryText(res, { brief = false, statsOnly = false } = {}) {
  if (statsOnly) {
    const s = res.stats || {};
    return [
      `# Unified Memory Stats (builtAt=${s.builtAt || "-"})`,
      `entries=${s.totalEntries || 0} problems=${s.problemCount || 0} (resolved=${s.resolvedCount || 0}, unresolved=${s.unresolvedCount || 0}) guardrails=${s.guardrailCount || 0} aliases=${s.aliasCount || 0}`,
      `skills=${s.skills?.total || 0} same=${s.skills?.same || 0} diverged=${s.skills?.diverged || 0} unlinkedDuplicates=${s.skills?.unlinkedDuplicates || 0}`,
    ].join("\n");
  }

  if (Array.isArray(res.skills)) {
    if (res.skills.length === 0) return "No matching skills.";
    return res.skills
      .map((sk) => {
        const target = sk.resolvedForHarness || sk.canonical_path || sk.copies?.[0]?.path || "-";
        return `${String(sk.status || "same").padEnd(9)} ${sk.folder} -> ${target}`;
      })
      .join("\n");
  }

  const lines = [];
  if (res.migrationReview) {
    const mr = res.migrationReview;
    const modelSuffix = mr.targetModel ? ` @ ${mr.targetModel}` : "";
    lines.push(`# CRSI Migration Review: ${mr.targetHarness}${modelSuffix} (${mr.totalMatched} matched)`);
  }

  const results = Array.isArray(res.results) ? res.results : [];
  if (results.length === 0) {
    lines.push("No matching entries.");
    return lines.join("\n");
  }

  const migMap = new Map((res.migrationReview?.items || []).map((it) => [it.entryId, it]));
  for (const entry of results) {
    const bits = [
      `kind=${entry.entry_kind || "problem"}`,
      `domain=${entry.domain || "general"}`,
      `scope=${entry.scope || "shared"}`,
      `transfer=${entry.transfer_mode || "direct"}`,
      `state=${entry.resolutionState || entry.latestStatus || "unmeasured"}`,
    ];
    lines.push(`\n## ${entry.id} [${bits.join(" | ")}]`);
    lines.push(`${entry.entry_kind === "guardrail" ? "Guardrail" : "Problem"}: ${entry.problem || entry.id}`);
    if (Array.isArray(entry.canonical_files) && entry.canonical_files.length > 0) {
      lines.push(`Files: ${entry.canonical_files.join(", ")}`);
    }
    const mig = migMap.get(entry.id);
    if (mig) {
      lines.push(`Migration [${mig.action}]: ${(mig.reasons || []).join(" ") || "Ready to reuse directly."}`);
    }
    for (const att of entry.attempts || []) {
      const st = att.install_state || "active";
      const sup = att.superseded_by ? ` -> ${att.superseded_by}` : "";
      const obs = att.observed || {};
      if (brief) {
        lines.push(`- ${att.id} [${st}${sup}] status=${obs.status || "unmeasured"} ref=${att.artifact?.ref || ""}`);
      } else {
        lines.push(
          `- ${att.id} [${st}${sup}] ${att.action || "add"} ${att.artifact?.kind || "memory"}:${att.artifact?.ref || ""}`
        );
        lines.push(`  Rationale: ${att.rationale || "-"}`);
        lines.push(`  Observed: ${obs.status || "unmeasured"} — ${obs.summary || "-"}`);
        if (obs.fixed_targets?.length || obs.missed_targets?.length) {
          lines.push(
            `  Targets: fixed=[${(obs.fixed_targets || []).join(", ") || "none"}] | missed=[${(obs.missed_targets || []).join(", ") || "none"}]`
          );
        }
      }
    }
  }
  return lines.join("\n").trim();
}

const tools = new Map(
  Object.entries({
    kb_current: defineTool(
      "Read the authoritative shared CURRENT.md snapshot and guardrails for routine tasks. Read this before querying full SIM history.",
      {},
      async () => (await memoryService.getDoc("current")).content
    ),
    kb_query: defineTool(
      "Search Unified Cross-Harness Memory (SIM v2) by keywords, file path, domain, skill, unresolved status, or CRSI migration target.",
      {
        q: string,
        problem: string,
        file: string,
        domain: string,
        kind: choice("all", "problem", "guardrail"),
        harness: string,
        for_harness: string,
        forHarness: string,
        for_model: string,
        forModel: string,
        skill: string,
        catalog: boolean,
        unresolved: boolean,
        brief: boolean,
        stats: boolean,
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500 },
        json: boolean,
      },
      async (args = {}) => {
        const merged = { harness: "claude-code", ...args };
        const result = await memoryService.queryEntries({
          q: merged.q ?? merged.problem ?? "",
          file: merged.file || "",
          domain: merged.domain || "",
          kind: merged.kind || "all",
          harness: merged.harness || "claude-code",
          forHarness: merged.for_harness || merged.forHarness || "",
          forModel: merged.for_model || merged.forModel || "",
          skill: merged.skill || "",
          catalog: Boolean(merged.catalog),
          unresolvedOnly: Boolean(merged.unresolved),
          ...(merged.offset !== undefined ? { offset: Number(merged.offset) } : {}),
          ...(merged.limit !== undefined ? { limit: Number(merged.limit) } : {}),
        });
        if (merged.json) {
          return JSON.stringify(merged.stats ? result.stats : result);
        }
        return formatQueryText(result, {
          brief: Boolean(merged.brief),
          statsOnly: Boolean(merged.stats),
        });
      }
    ),
    kb_read_doc: defineTool(
      "Read a shared Unified Memory Markdown document by name (including cloud/CLOUD.md) with line-offset pagination.",
      {
        name: choice(...DOCUMENT_NAMES),
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
      },
      async ({ name, offset = 0, limit = 150 } = {}) => {
        const key = String(name || "").trim().toLowerCase().replace(/\.md$/i, "");
        if (!DOCUMENT_NAMES.includes(key)) {
          throw new Error("Unknown knowledge-base document");
        }
        const { file, content, startLine, returnedLines, totalLines } = await memoryService.getDoc(key, {
          offset,
          limit,
        });
        const endLine = returnedLines > 0 ? startLine + returnedLines - 1 : startLine;
        return `[${file}, lines ${startLine}–${endLine} of ${totalLines}]\n\n${content}`;
      },
      { required: ["name"] }
    ),
    kb_append_attempt: defineTool(
      "With user authorization, append a SIM v2 attempt event to the shared Unified Memory store.",
      {
        problem_id: string,
        problem: string,
        attempt_id: string,
        action: choice("add", "retain", "revise", "replace", "remove"),
        artifact_kind: choice("skill", "rule", "memory", "script", "paper", "catalog"),
        artifact_ref: string,
        files: stringOrStrings,
        rationale: string,
        predicted: string,
        predicted_targets: stringOrStrings,
        observed_status: OBSERVED_STATUS_CHOICE,
        observed: string,
        fixed_targets: stringOrStrings,
        missed_targets: stringOrStrings,
        clear_missed: boolean,
        evidence: string,
        install_state: INSTALL_STATE_CHOICE,
        harness: stringOrStrings,
        model: string,
        domain: string,
        scope: string,
        decision: string,
        entry_kind: choice("problem", "guardrail"),
        transfer_mode: choice("direct", "recalibrate", "extend", "setting-specific"),
        recheck_on: stringOrStrings,
        parent_id: string,
        related_ids: stringOrStrings,
        alias_of: string,
        supersede: stringOrStrings,
        source: string,
      },
      async (args = {}) =>
        JSON.stringify(
          await memoryService.appendAttempt({
            harness: "claude-code",
            source: "mcp",
            ...args,
          })
        ),
      {
        required: ["problem_id", "observed"],
        readOnly: false,
      }
    ),
    kb_verify_attempt: defineTool(
      "With user authorization, backfill empirical verification on an existing SIM v2 attempt.",
      {
        attempt_id: string,
        attemptId: string,
        observed_status: OBSERVED_STATUS_CHOICE,
        observedStatus: OBSERVED_STATUS_CHOICE,
        observed: string,
        fixed_targets: stringOrStrings,
        fixedTargets: stringOrStrings,
        missed_targets: stringOrStrings,
        missedTargets: stringOrStrings,
        clear_missed: boolean,
        clearMissed: boolean,
        evidence: string,
        install_state: INSTALL_STATE_CHOICE,
        installState: INSTALL_STATE_CHOICE,
        harness: stringOrStrings,
        model: string,
        supersede: stringOrStrings,
      },
      async (args = {}) => {
        const { attempt_id, attemptId, ...rest } = args;
        return JSON.stringify(
          await memoryService.verifyAttempt(attempt_id ?? attemptId, {
            harness: "claude-code",
            ...rest,
          })
        );
      },
      {
        required: ["observed"],
        readOnly: false,
      }
    ),
    kb_add_alias: defineTool(
      "With user authorization, merge a duplicate problem slug into a canonical Unified Memory entry.",
      {
        from_id: string,
        fromId: string,
        to_id: string,
        toId: string,
        alias: string,
        alias_target: string,
        target: string,
        supersede: stringOrStrings,
        supersedes: stringOrStrings,
        superseded_by: string,
        supersededBy: string,
      },
      async (args = {}) => {
        const fromId = args.from_id ?? args.fromId ?? args.alias;
        const toId = args.to_id ?? args.toId ?? args.alias_target ?? args.target;
        const supersede = args.supersede ?? args.supersedes;
        const supersededBy = args.superseded_by ?? args.supersededBy;
        return JSON.stringify(
          await memoryService.addAlias(fromId, toId, {
            ...(supersede !== undefined ? { supersede } : {}),
            ...(supersededBy !== undefined ? { supersededBy } : {}),
          })
        );
      },
      { readOnly: false }
    ),
  })
);

function reply(id, result, error) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) })}\n`);
}

const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

async function handleRequest({ id, method, params }) {
  if (id === undefined) return;
  if (method === "initialize") {
    const requested = params?.protocolVersion;
    return reply(id, {
      protocolVersion: PROTOCOL_VERSIONS.has(requested) ? requested : "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "harness-kb", version: "1.0.0" },
      instructions:
        "Read kb_current for routine work. Use kb_query and targeted kb_read_doc for recurring issues or file-scoped checks. Append or verify evidence only with user authorization.",
    });
  }
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") {
    return reply(id, {
      tools: [...tools].map(([name, { description, inputSchema, annotations }]) => ({
        name,
        description,
        inputSchema,
        annotations,
      })),
    });
  }
  if (method === "tools/call") {
    const tool = tools.get(params?.name);
    if (!tool) return reply(id, null, { code: -32602, message: "Unknown tool" });
    try {
      const text = await tool.run(params?.arguments ?? {});
      return reply(id, { content: [{ type: "text", text }] });
    } catch (error) {
      return reply(id, { isError: true, content: [{ type: "text", text: error?.message || String(error) }] });
    }
  }
  return reply(id, null, { code: -32601, message: "Method not found" });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    reply(null, null, { code: -32700, message: "Parse error" });
    continue;
  }
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    reply(message?.id ?? null, null, { code: -32600, message: "Invalid request" });
    continue;
  }
  await handleRequest(message);
}
