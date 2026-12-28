import path from "node:path";

// Preserve the node/SDK event contract. The console also consumes these events
// on replay, so translate the same sanitized payload for both delivery paths.
export function consoleEvent(event) {
  const { type, message, harness, sessionId } = event;
  switch (type) {
    case "turn.started":
      return { ...event, type: "run.started" };
    case "turn.completed":
    case "turn.interrupted":
      return { ...event, type: "run.completed", interrupted: type === "turn.interrupted" || event.interrupted === true };
    case "turn.error":
      return { ...event, type: "run.error" };
    case "tool.started":
      return {
        ...event,
        type: "run.tool",
        title: event.title || event.toolName || event.name || message?.title || message?.name || "tool",
      };
    case "commentary":
      return {
        ...event,
        type: "run.commentary",
        text: event.text ?? message?.text ?? "",
      };
    case "session.desktop_sync":
    case "desktop.sync":
      return { ...event, type: "run.desktop_sync" };
    case "session.updated": {
      const session = event.session || (event.meta && sessionId ? {
        harness, id: sessionId, ...event.meta,
        ...(!event.meta.title ? { title: undefined } : {}),
      } : null);
      return session ? { ...event, harness: harness || session.harness, sessionId: sessionId || session.id, type: "session.snapshot", session } : event;
    }
    case "message.created":
    case "message.completed":
    case "message.delta": {
      const role = message?.role || event.role || "assistant";
      const data = {
        ...event,
        phase: message?.phase || event.phase,
        messageId: message?.id || event.messageId,
        text: message?.text ?? event.text,
      };
      if (role === "reasoning" || role === "thinking") {
        return { ...data, type: type === "message.completed" ? "run.reasoning_done" : "run.reasoning" };
      }
      if (role === "commentary") {
        return { ...data, type: "run.commentary" };
      }
      if (role === "tool") {
        if (type === "message.created" || (type === "message.completed" && !event.hadCreated)) {
          return { ...data, type: "run.tool", title: message?.title || message?.name || event.title || "tool" };
        }
        return event;
      }
      if (role !== "assistant" || type === "message.created") return event;
      return { ...data, type: type === "message.completed" ? "run.message" : "run.delta" };
    }
    default:
      return event;
  }
}

export function consoleRun(run) {
  if (!run || run.status !== "running") return null;
  const { runId, harness, sessionId, turnId, status, startedAtMs, model, reasoningEffort } = run;
  return { runId, harness, sessionId, turnId, status, startedAtMs, model, reasoningEffort };
}

export function summarizeSkills(matrix) {
  return (matrix?.skills || []).filter((skill) => skill?.folder).map((skill) => ({
    folder: skill.folder,
    name: skill.name || skill.folder,
    description: String(skill.description || "").slice(0, 140),
    harnesses: skill.harnesses || Object.entries(skill.presence || {})
      .filter(([, entry]) => entry?.installed).map(([id]) => id),
  }));
}

export function consoleCatalog({ adapters, models, workspaces, openclawAgents }) {
  const workspaceEntries = (workspaces || []).map((dir, idx) => ({
    id: dir,
    path: dir,
    name: path.basename(dir) || dir,
    kind: "folder",
    isDefault: idx === 0,
  }));
  const capabilities = Object.fromEntries(adapters.map((adapter) => {
    const harness = adapter.id;
    const catalog = (models[harness] || []).map((model) => typeof model === "string"
      ? { id: model, displayName: model }
      : { ...model, displayName: model.displayName || model.name || model.label || model.id });
    let options = Array.isArray(adapter.workspaces) && adapter.workspaces.length > 0
      ? adapter.workspaces
      : (adapter.remote ? [] : workspaceEntries);
    if (harness === "copilot" && !options.some((w) => w?.path === "__general__")) {
      options = [
        { id: "__general__", path: "__general__", name: "General Chat (独立对话)", kind: "general_chat", isDefault: true },
        ...options,
      ];
    }
    const defaultModel = adapter.defaultModel || catalog.find((m) => m.default || m.isDefault)?.id;
    return [harness, {
      ...adapter, harness, models: catalog, defaultModel,
      online: Boolean(adapter.available),
      workspaces: options,
      ...(harness === "openclaw" ? { agents: openclawAgents } : {}),
    }];
  }));
  return {
    capabilities, workspaceEntries, openclawAgents,
    codexProjects: (capabilities.codex?.workspaces || []).filter((entry) => entry.kind === "codex_project"),
  };
}

export function consoleKbOverview(overview, extraGuardrails = null) {
  if (!overview || typeof overview !== "object") return overview;
  const rawDocs = overview.docs || {};
  const docs = {
    ...rawDocs,
    currentMd: rawDocs.currentMd ?? rawDocs["CURRENT.md"] ?? overview.currentMd ?? "",
    indexMd: rawDocs.indexMd ?? rawDocs["INDEX.md"] ?? "",
    simMd: rawDocs.simMd ?? rawDocs["SIM.md"] ?? "",
    robustMd: rawDocs.robustMd ?? rawDocs["ROBUST.md"] ?? "",
    transferMd: rawDocs.transferMd ?? rawDocs["TRANSFER.md"] ?? "",
    staleMd: rawDocs.staleMd ?? rawDocs["STALE.md"] ?? "",
    skillsMd: rawDocs.skillsMd ?? rawDocs["SKILLS.md"] ?? "",
    cloudMd: rawDocs.cloudMd ?? rawDocs["CLOUD.md"] ?? "",
  };
  const nd = overview.nativeDetailed || {};
  const refl = overview.reflectionState || nd.reflection || {};
  const codexNd = nd.codex || {};
  const ocNd = nd.openclaw || {};
  const cpNd = nd.copilot || {};
  const agyNd = nd.gemini || nd.antigravity || {};
  const claudeNd = nd.claude || nd.claude_code || {};
  const nativeMemoriesMap = {
    codex: {
      ...codexNd,
      notes_count: codexNd.notes_count ?? (Array.isArray(codexNd.notes) ? codexNd.notes.length : 0),
      v1_rollout_count: codexNd.v1_rollout_count ?? codexNd.v1RolloutCount ?? 0,
      v2_rollout_count: codexNd.v2_rollout_count ?? codexNd.v2RolloutCount ?? 0,
      v1_updated_at: codexNd.v1_updated_at ?? codexNd.v1UpdatedAt ?? "",
      v2_updated_at: codexNd.v2_updated_at ?? codexNd.v2UpdatedAt ?? "",
      v1_summary_excerpt: codexNd.v1_summary_excerpt ?? codexNd.v1SummaryExcerpt ?? "",
      v2_summary_excerpt: codexNd.v2_summary_excerpt ?? codexNd.v2SummaryExcerpt ?? "",
      notes_symlinked: Boolean(codexNd.notes_symlinked ?? codexNd.notesSymlinked),
      notes: Array.isArray(codexNd.notes)
        ? codexNd.notes.map((n) => ({
            ...n,
            updated_at: n.updated_at || n.updatedAt || "",
            content: n.content ?? n.excerpt ?? "",
          }))
        : [],
    },
    openclaw: {
      ...ocNd,
      agent_memory_count: ocNd.agent_memory_count ?? ocNd.agentMemoryCount ?? (Array.isArray(ocNd.agentMemories) ? ocNd.agentMemories.length : 0),
      workspace_memory_updated_at: ocNd.workspace_memory_updated_at ?? ocNd.workspaceMemoryUpdatedAt ?? "",
      workspace_memory_excerpt: ocNd.workspace_memory_excerpt ?? ocNd.workspaceMemoryExcerpt ?? "",
      agent_memories: Array.isArray(ocNd.agent_memories || ocNd.agentMemories)
        ? (ocNd.agent_memories || ocNd.agentMemories).map((a) => ({
            ...a,
            updated_at: a.updated_at || a.updatedAt || "",
          }))
        : [],
    },
    copilot: {
      ...cpNd,
      session_count: cpNd.session_count ?? cpNd.sessionCount ?? 0,
      tool_pitfalls: cpNd.tool_pitfalls ?? cpNd.toolPitfalls ?? "",
      recent_checkpoints: Array.isArray(cpNd.recent_checkpoints || cpNd.recentCheckpoints)
        ? (cpNd.recent_checkpoints || cpNd.recentCheckpoints).map((c) => ({
            ...c,
            created_at: c.created_at || c.createdAt || "",
          }))
        : [],
    },
    antigravity: {
      ...agyNd,
      conversation_count: agyNd.conversation_count ?? agyNd.conversationCount ?? 0,
      instructions_updated_at: agyNd.instructions_updated_at ?? agyNd.instructionsUpdatedAt ?? "",
      instructions: agyNd.instructions ?? "",
      recent_conversations: Array.isArray(agyNd.recent_conversations || agyNd.recentConversations)
        ? (agyNd.recent_conversations || agyNd.recentConversations).map((c) => ({
            ...c,
            updated_at: c.updated_at || c.updatedAt || "",
          }))
        : [],
    },
    claude_code: {
      ...claudeNd,
      instructions_updated_at: claudeNd.instructions_updated_at ?? claudeNd.instructionsUpdatedAt ?? "",
      instructions: claudeNd.instructions ?? "",
    },
    daily_reflection: {
      last_run_at: refl.last_run_at ?? refl.lastRunAt ?? "",
      latest_report_name: refl.latest_report_name ?? refl.latestReportName ?? "",
      latest_report_md: refl.latest_report_md ?? refl.latestReportMd ?? "",
    },
  };
  return {
    ok: true,
    ...overview,
    docs,
    ...(Array.isArray(extraGuardrails) ? { guardrails: extraGuardrails } : {}),
    nativeMemoriesMap,
  };
}

const GATEWAYS = {
  codex: "codexAppServer", copilot: "copilotApi", openclaw: "openclawGateway",
  claude: "claudeWin", antigravity: "antigravityHub", gemini: "geminiDesktop", muse: "museEngine",
};

function toGiB(bytes) {
  return Number.isFinite(bytes) ? Number((bytes / 2 ** 30).toFixed(1)) : null;
}

export function consoleOverview({ adapters, models, resources, cron, subscriptions, activeRuns }) {
  const gateways = Object.fromEntries(adapters.filter((adapter) => Object.hasOwn(GATEWAYS, adapter.id))
    .map((adapter) => [GATEWAYS[adapter.id], {
      online: Boolean(adapter.available), mode: adapter.category, detail: adapter.name,
      ...(typeof adapter.desktopOnline === "boolean" ? { desktopOnline: adapter.desktopOnline } : {}),
      ...(typeof adapter.desktopAvailable === "boolean" ? { desktopAvailable: adapter.desktopAvailable } : {}),
    }]));
  const { cpu, memory, disk, swap } = resources || {};
  const memoryStats = (stats) => ({
    totalGiB: toGiB(stats?.totalBytes), usedGiB: toGiB(stats?.usedBytes), freeGiB: toGiB(stats?.freeBytes),
  });
  return {
    gateways, subscriptions, activeRuns,
    models: Object.entries(models).flatMap(([harness, entries]) => (entries || []).map((entry) => ({
      id: typeof entry === "string" ? entry : entry.id,
      displayName: entry.displayName || entry.name || harness,
      context_window: entry.context_window ?? entry.contextWindow,
      harness,
      ...(entry.quotaPct !== undefined ? { quotaPct: entry.quotaPct } : {}),
      ...(entry.quotaResetTime ? { quotaResetTime: entry.quotaResetTime } : {}),
      ...(entry.supportsImages ? { supportsImages: true } : {}),
      ...(Array.isArray(entry.efforts) && entry.efforts.length ? { efforts: entry.efforts } : {}),
    }))),
    macResources: {
      cpuCores: cpu?.cores, cpuModel: cpu?.model, loadAvg: cpu?.loadAvg,
      memory: memoryStats(memory), swap: memoryStats(swap),
      diskRoot: { ...memoryStats(disk), usedPct: disk?.usedPct },
    },
    cronJobs: (cron?.jobs || []).map((job) => ({
      ...job, status: job.lastStatus || "unknown", durationMs: job.lastDurationMs,
    })),
  };
}
