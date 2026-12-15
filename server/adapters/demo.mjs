import crypto from "node:crypto";
import { safeSessionId } from "../lib/security.mjs";

const DEMO_MODELS = Object.freeze([
  { id: "demo-balanced", label: "Demo Balanced (Bilingual EN/ZH)", provider: "harness-hub-demo", default: true },
  { id: "demo-fast", label: "Demo Fast", provider: "harness-hub-demo" },
  { id: "demo-reasoning", label: "Demo Reasoning", provider: "harness-hub-demo" }
]);

function hasCjk(text) {
  return /[\u3400-\u9fff]/.test(String(text || ""));
}

function buildSeedSessions(defaultCwd) {
  const now = Date.now();
  return [
    {
      id: "demo-welcome-en",
      harness: "demo",
      title: "Welcome to Harness Hub — Architecture & Tour",
      preview: "Zero-config LAN discovery, multi-harness streaming, and SIM v2 Unified Memory.",
      cwd: defaultCwd,
      model: "demo-balanced",
      status: "idle",
      createdAtMs: now - 3_600_000,
      updatedAtMs: now - 120_000,
      pinned: true,
      groupId: null,
      unread: false,
      messages: [
        {
          id: "demo-m1",
          role: "user",
          text: "Give me a quick interactive tour of Harness Hub: local harnesses, LAN discovery, desktop apps, and Unified Memory.",
          status: "completed",
          createdAtMs: now - 3_600_000
        },
        {
          id: "demo-m2",
          role: "reasoning",
          title: "Planning bilingual feature walkthrough",
          text: "Gathering architecture highlights: (1) local CLI & daemon probes with safe sandbox defaults, (2) zero-ceremony mDNS LAN peer discovery over _harness-hub._tcp.local, (3) cross-platform Desktop/Web app connectors (Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama), and (4) Unified Cross-Harness Memory (SIM v2).",
          status: "completed",
          createdAtMs: now - 3_598_000,
          collapsible: true
        },
        {
          id: "demo-m3",
          role: "tool",
          title: "discover.snapshot",
          text: JSON.stringify(
            {
              mode: "demo",
              localHarnesses: ["demo", "codex", "claude", "copilot", "gemini", "openclaw", "ollama"],
              desktopAndWebApps: ["Muse", "Gemini", "Claude Desktop", "ChatGPT", "Cursor", "Ollama"],
              mdnsService: "_harness-hub._tcp.local",
              lanAutoConnect: true
            },
            null,
            2
          ),
          status: "completed",
          createdAtMs: now - 3_596_000,
          collapsible: true
        },
        {
          id: "demo-m4",
          role: "assistant",
          text: [
            "## Welcome to Harness Hub",
            "",
            "Harness Hub gives you one responsive workspace across **iPhone, iPad, and Desktop** to drive every AI coding harness and desktop/web companion you already use.",
            "",
            "| Capability | Out-of-the-Box Behavior |",
            "| --- | --- |",
            "| **Local Harnesses** | Auto-detects Codex CLI, Claude Code, Official Copilot CLI, Gemini CLI/API, OpenClaw, and Ollama with safe sandbox defaults |",
            "| **Zero-Ceremony LAN Discovery** | Pure-Node mDNS (`_harness-hub._tcp.local`) auto-discovers and connects trusted LAN nodes with zero manual setup |",
            "| **Desktop & Web Apps** | Built-in detection and safe context-handoff launchers for **Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama**, plus custom connectors |",
            "| **Unified Memory (SIM v2)** | Cross-harness problems, guardrails, skill governance matrix, and incremental reflection stored cleanly in your workspace |",
            "",
            "```mermaid",
            "flowchart LR",
            "  UI[iPhone / iPad / Desktop Web UI] -->|HTTP + SSE| Hub[Harness Hub Server]",
            "  Hub --> Local[Local Harnesses: Codex / Claude / Copilot / Gemini / OpenClaw / Ollama]",
            "  Hub -->|mDNS + Direct HTTP/SSE| LAN[Trusted LAN Nodes]",
            "  Hub --> Apps[App Launchers: Muse / Gemini / Claude Desktop / ChatGPT / Cursor]",
            "  Hub --> Mem[Unified Memory SIM v2]",
            "```",
            "",
            "Try sending a message right here (in **English** or **中文**) to watch live token streaming, collapsible reasoning/tool steps, and instant interruption."
          ].join("\n"),
          status: "completed",
          createdAtMs: now - 120_000
        }
      ]
    },
    {
      id: "demo-zh-collab",
      harness: "demo",
      title: "多 Harness 协作与局域网零配置发现",
      preview: "局域网内已登录的 Harness 与桌面/网页应用开箱自动发现并直接连接。",
      cwd: defaultCwd,
      model: "demo-balanced",
      status: "idle",
      createdAtMs: now - 2_400_000,
      updatedAtMs: now - 300_000,
      pinned: false,
      groupId: null,
      unread: false,
      messages: [
        {
          id: "demo-zh-1",
          role: "user",
          text: "如何在局域网的 Mac、Windows、Linux 以及手机 iPad 上开箱即用 Harness Hub？",
          status: "completed",
          createdAtMs: now - 2_400_000
        },
        {
          id: "demo-zh-2",
          role: "reasoning",
          title: "整理跨设备与局域网直连步骤",
          text: "确认关键链路：主节点通过 --lan 启动并展示局域网访问链接和二维码；其他局域网机器以 --mode node 启动，mDNS 自动广播并免繁琐流程直连；手机和平板直接扫码即可打开自适应 Web UI。",
          status: "completed",
          createdAtMs: now - 2_398_000,
          collapsible: true
        },
        {
          id: "demo-zh-3",
          role: "assistant",
          text: [
            "### 30 秒跨设备开箱体验",
            "",
            "1. **主工作站启动 Hub**：运行 `harness-hub --lan`，终端会直接输出局域网地址与二维码，iPhone / iPad 扫码即可打开。",
            "2. **局域网节点自动发现**：在其他 Mac / Windows / Linux 机器上运行 `harness-hub --mode node`，局域网内通过纯 Node mDNS（`_harness-hub._tcp.local`）自动发现并直接就绪。",
            "3. **桌面与网页应用联动**：内置 **Muse、Gemini、Claude Desktop、ChatGPT、Cursor、Ollama** 自动检测与安全上下文交接，也支持随时添加自定义连接器。",
            "4. **跨端统一记忆（SIM v2）**：在 **Unified Memory** 面板统一查阅问题演进链、永久护栏与多目录 Skills 一致性矩阵。",
            "",
            "你可以直接在下方输入中文问题体验实时流式回复。"
          ].join("\n"),
          status: "completed",
          createdAtMs: now - 300_000
        }
      ]
    },
    {
      id: "demo-refactor-plan",
      harness: "demo",
      title: "Engineering Walkthrough: SSE Replay & Safe Defaults",
      preview: "Inspecting event replay cursor logic and verifying sandboxed CLI execution.",
      cwd: defaultCwd,
      model: "demo-reasoning",
      status: "idle",
      createdAtMs: now - 1_800_000,
      updatedAtMs: now - 600_000,
      pinned: false,
      groupId: null,
      unread: false,
      messages: [
        {
          id: "demo-rf-1",
          role: "user",
          text: "Show an example of how Harness Hub handles streaming replies and safe workspace defaults.",
          status: "completed",
          createdAtMs: now - 1_800_000
        },
        {
          id: "demo-rf-2",
          role: "tool",
          title: "workspace.inspect",
          text: [
            "diff --git a/src/stream.mjs b/src/stream.mjs",
            "--- a/src/stream.mjs",
            "+++ b/src/stream.mjs",
            "@@ -12,4 +12,6 @@ export function replayEvents(events, afterSeq) {",
            "-  return events.slice(-50);",
            "+  const cursor = Number.isFinite(afterSeq) ? afterSeq : 0;",
            "+  return events.filter((evt) => evt.seq > cursor);",
            " }"
          ].join("\n"),
          status: "completed",
          createdAtMs: now - 1_795_000,
          collapsible: true
        },
        {
          id: "demo-rf-3",
          role: "assistant",
          text: [
            "Every adapter streams incremental deltas through a unified event bus (`turn.started`, `message.created`, `message.delta`, `message.completed`, `turn.completed`) and enforces safe defaults:",
            "",
            "- **Codex CLI**: defaults to `workspace-write` sandbox mode",
            "- **Claude Code**: defaults to `default` permission mode (`plan` / `default` / `acceptEdits`)",
            "- **Official Copilot & Gemini CLIs**: sandboxed execution without any reverse proxies or browser scraping",
            "- **Ollama**: local loopback inference over `http://127.0.0.1:11434`"
          ].join("\n"),
          status: "completed",
          createdAtMs: now - 600_000
        }
      ]
    }
  ];
}

function generateDemoReply(prompt, { model, mode, cwd }) {
  const cleanPrompt = String(prompt || "").trim();
  const zh = hasCjk(cleanPrompt);
  const lower = cleanPrompt.toLowerCase();

  if (zh) {
    let topicBlock = "";
    if (/记忆|memory|kb|skill|护栏/.test(cleanPrompt)) {
      topicBlock = [
        "#### 统一记忆（SIM v2）联动要点",
        "- 分层读取：日常优先读轻量 `CURRENT.md`，排障时按关键词检索 `INDEX.md` 与 `SIM.md`。",
        "- 尝试与验证：通过 `POST /api/kb/attempts` 记录方案演进，并可为不同 Harness/模型核查迁移一致性。"
      ].join("\n");
    } else if (/局域网|lan|mdns|节点|发现|muse|gemini|app/.test(lower)) {
      topicBlock = [
        "#### 局域网与桌面/网页应用自动发现",
        "- 局域网节点通过 `_harness-hub._tcp.local` 自动出现并直接连接，组播受限时支持手动填 URL 直连。",
        "- 桌面与网页应用面板内置 Muse、Gemini、Claude Desktop、ChatGPT、Cursor 与 Ollama，并支持自定义连接器。"
      ].join("\n");
    } else {
      topicBlock = [
        "#### 示例执行步骤",
        "```js",
        "export function summarizeTask(prompt) {",
        "  return { status: \"ready\", sandbox: \"safe-default\", prompt };",
        "}",
        "```"
      ].join("\n");
    }

    return {
      reasoning: `正在以 Demo 模式（模型：${model}，模式：${mode}）分析请求“${cleanPrompt.slice(0, 60)}”，准备流式示例回复。`,
      toolTitle: "demo.context.check",
      toolOutput: JSON.stringify({ cwd, model, mode, language: "zh", streaming: true }, null, 2),
      reply: [
        `已收到你的请求：**${cleanPrompt.slice(0, 120)}**`,
        "",
        topicBlock,
        "",
        "> 当前运行在内置 **Demo Playground** 模式下，无需安装任何外部 CLI 即可验证 SSE 实时流式输出、推理/工具折叠块、中断与跨 Harness 交接。"
      ].join("\n")
    };
  }

  let topicBlock = "";
  if (/memory|kb|sim|skill|guardrail/.test(lower)) {
    topicBlock = [
      "#### Unified Memory (SIM v2) Highlights",
      "- Routine turns stay lightweight via `CURRENT.md`, while deep troubleshooting queries `SIM.md` and `attempts.jsonl`.",
      "- Skill hashes are compared across local roots so divergent skills stand out immediately."
    ].join("\n");
  } else if (/lan|mdns|node|discover|muse|gemini|cursor|app/.test(lower)) {
    topicBlock = [
      "#### Zero-Ceremony LAN & App Discovery",
      "- Peer nodes running `harness-hub --mode node` announce over `_harness-hub._tcp.local` and connect automatically on your trusted LAN.",
      "- Desktop and web apps (Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama) support one-tap context handoff and custom connectors."
    ].join("\n");
  } else {
    topicBlock = [
      "#### Interactive Demo Response",
      "```js",
      "export async function runDemoTurn({ prompt, model, mode }) {",
      "  return { ok: true, model, mode, echoed: prompt };",
      "}",
      "```"
    ].join("\n");
  }

  return {
    reasoning: `Analyzing prompt in Demo Playground (model=${model}, mode=${mode}) and streaming a structured response.`,
    toolTitle: "demo.workspace.inspect",
    toolOutput: JSON.stringify({ cwd, model, mode, language: "en", streaming: true }, null, 2),
    reply: [
      `Received your prompt: **${cleanPrompt.slice(0, 120)}**`,
      "",
      topicBlock,
      "",
      "> You are exploring the built-in **Demo Playground** adapter. Install any official local CLI (Codex, Claude Code, Copilot, Gemini, OpenClaw, Ollama) or connect a LAN node to run live sessions in the same interface."
    ].join("\n")
  };
}

function splitIntoChunks(text, chunkSize = 36) {
  const chunks = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks.length > 0 ? chunks : [text];
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toSummary(session) {
  return {
    id: session.id,
    harness: "demo",
    title: session.title,
    preview: session.preview,
    cwd: session.cwd,
    model: session.model,
    status: session.status,
    updatedAtMs: session.updatedAtMs,
    createdAtMs: session.createdAtMs,
    pinned: Boolean(session.pinned),
    groupId: session.groupId ?? null,
    unread: Boolean(session.unread)
  };
}

export function createDemoAdapter({ config = {}, enabled = config.demo !== false } = {}) {
  const defaultCwd = (Array.isArray(config.workspaces) && config.workspaces[0]) || process.cwd();
  const chunkDelayMs = Number.isFinite(config.demoChunkDelayMs) ? Math.max(0, config.demoChunkDelayMs) : 20;
  const sessions = new Map();
  const activeRuns = new Map();

  if (enabled) {
    for (const seed of buildSeedSessions(defaultCwd)) {
      sessions.set(seed.id, seed);
    }
  }

  const getDescriptor = () => ({
    id: "demo",
    name: "Demo Playground",
    category: "demo",
    available: Boolean(enabled),
    running: Boolean(enabled),
    remote: false,
    safeModes: ["demo", "plan", "workspace-write"],
    defaultMode: "demo",
    supportsStreaming: true,
    supportsSessions: true,
    icon: "sparkles"
  });

  const listModels = async () => DEMO_MODELS.map((m) => ({ ...m }));

  const listSessions = async ({ search = "", limit = 80 } = {}) => {
    if (!enabled) return [];
    const q = String(search || "").trim().toLowerCase();
    let list = Array.from(sessions.values()).map(toSummary);
    if (q) {
      list = list.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.preview.toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list.slice(0, Math.max(1, Number(limit) || 80));
  };

  const getSessionDetail = async (sessionId, { limit = 200 } = {}) => {
    const cleanId = safeSessionId(sessionId);
    const session = sessions.get(cleanId);
    if (!session) {
      const err = new Error(`Demo session not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    const maxMsgs = Math.max(1, Number(limit) || 200);
    return {
      session: toSummary(session),
      messages: session.messages.slice(-maxMsgs).map((m) => ({ ...m })),
      artifacts: [],
      canReply: Boolean(enabled),
      activeTurnId: session.activeTurnId || null
    };
  };

  const startTurn = async ({ runId, sessionId, cwd, prompt, model, mode, onEvent } = {}) => {
    const emit = typeof onEvent === "function" ? onEvent : () => {};
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      const err = new Error("Prompt is required");
      err.statusCode = 400;
      throw err;
    }

    const resolvedModel = String(model || "demo-balanced");
    const resolvedMode = String(mode || "demo");
    const resolvedCwd = String(cwd || defaultCwd);
    const now = Date.now();
    const sid = sessionId ? safeSessionId(sessionId) : `demo-${crypto.randomBytes(4).toString("hex")}`;

    let session = sessions.get(sid);
    if (!session) {
      session = {
        id: sid,
        harness: "demo",
        title: cleanPrompt.slice(0, 64),
        preview: cleanPrompt.slice(0, 120),
        cwd: resolvedCwd,
        model: resolvedModel,
        status: "running",
        createdAtMs: now,
        updatedAtMs: now,
        pinned: false,
        groupId: null,
        unread: false,
        messages: []
      };
      sessions.set(sid, session);
    }

    const turnId = `turn_${crypto.randomBytes(4).toString("hex")}`;
    const activeKey = runId || turnId;
    const controller = new AbortController();
    activeRuns.set(activeKey, { controller, sessionId: sid, turnId });

    session.status = "running";
    session.activeTurnId = turnId;
    session.model = resolvedModel;
    session.updatedAtMs = now;

    emit({
      type: "turn.started",
      runId: activeKey,
      harness: "demo",
      sessionId: sid,
      turnId,
      model: resolvedModel,
      mode: resolvedMode,
      timestampMs: now
    });

    const userMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "user",
      text: cleanPrompt,
      status: "completed",
      createdAtMs: now
    };
    session.messages.push(userMsg);
    emit({ type: "message.created", runId: activeKey, harness: "demo", sessionId: sid, message: { ...userMsg } });

    const generated = generateDemoReply(cleanPrompt, {
      model: resolvedModel,
      mode: resolvedMode,
      cwd: session.cwd
    });

    const reasoningMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "reasoning",
      title: hasCjk(cleanPrompt) ? "分析任务与上下文" : "Reasoning",
      text: generated.reasoning,
      status: "completed",
      createdAtMs: Date.now(),
      collapsible: true
    };
    const toolMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "tool",
      title: generated.toolTitle,
      text: generated.toolOutput,
      status: "completed",
      createdAtMs: Date.now(),
      collapsible: true
    };
    const assistantMsg = {
      id: `msg_${crypto.randomBytes(4).toString("hex")}`,
      role: "assistant",
      text: "",
      status: "running",
      createdAtMs: Date.now()
    };

    try {
      await delay(chunkDelayMs, controller.signal);
      session.messages.push(reasoningMsg);
      emit({ type: "message.created", runId: activeKey, harness: "demo", sessionId: sid, message: { ...reasoningMsg } });

      await delay(chunkDelayMs, controller.signal);
      session.messages.push(toolMsg);
      emit({ type: "message.created", runId: activeKey, harness: "demo", sessionId: sid, message: { ...toolMsg } });

      session.messages.push(assistantMsg);
      emit({ type: "message.created", runId: activeKey, harness: "demo", sessionId: sid, message: { ...assistantMsg } });

      const chunks = splitIntoChunks(generated.reply, 42);
      for (const delta of chunks) {
        await delay(chunkDelayMs, controller.signal);
        assistantMsg.text += delta;
        emit({
          type: "message.delta",
          runId: activeKey,
          harness: "demo",
          sessionId: sid,
          messageId: assistantMsg.id,
          role: "assistant",
          delta,
          text: assistantMsg.text
        });
      }

      assistantMsg.status = "completed";
      session.status = "idle";
      session.activeTurnId = null;
      session.updatedAtMs = Date.now();
      session.preview = assistantMsg.text.replace(/[#>*`\r\n]+/g, " ").trim().slice(0, 140);

      emit({ type: "message.completed", runId: activeKey, harness: "demo", sessionId: sid, message: { ...assistantMsg } });
      emit({ type: "session.updated", harness: "demo", sessionId: sid, session: toSummary(session) });
      emit({
        type: "turn.completed",
        runId: activeKey,
        harness: "demo",
        sessionId: sid,
        turnId,
        reply: assistantMsg.text,
        timestampMs: Date.now()
      });

      return { sessionId: sid, turnId, reply: assistantMsg.text };
    } catch (err) {
      if (controller.signal.aborted) {
        assistantMsg.status = "completed";
        if (!assistantMsg.text) {
          assistantMsg.text = hasCjk(cleanPrompt) ? "[已中断生成]" : "[Generation interrupted]";
        }
        session.status = "idle";
        session.activeTurnId = null;
        session.updatedAtMs = Date.now();
        emit({ type: "message.completed", runId: activeKey, harness: "demo", sessionId: sid, message: { ...assistantMsg } });
        emit({ type: "turn.interrupted", runId: activeKey, harness: "demo", sessionId: sid, turnId, timestampMs: Date.now() });
        return { sessionId: sid, turnId, reply: assistantMsg.text };
      }
      assistantMsg.status = "error";
      session.status = "error";
      session.activeTurnId = null;
      emit({ type: "turn.error", runId: activeKey, harness: "demo", sessionId: sid, turnId, error: err?.message || "Demo turn failed", timestampMs: Date.now() });
      throw err;
    } finally {
      activeRuns.delete(activeKey);
    }
  };

  const interruptTurn = async ({ runId, sessionId } = {}) => {
    if (runId && activeRuns.has(runId)) {
      activeRuns.get(runId).controller.abort();
      return { ok: true };
    }
    if (sessionId) {
      for (const entry of activeRuns.values()) {
        if (entry.sessionId === sessionId) {
          entry.controller.abort();
          return { ok: true };
        }
      }
    }
    return { ok: false };
  };

  const deleteSession = async (sessionId) => {
    const cleanId = safeSessionId(sessionId);
    return { ok: sessions.delete(cleanId) };
  };

  const respondToInteraction = async () => ({ ok: true });

  return {
    id: "demo",
    getDescriptor,
    listModels,
    listSessions,
    getSessionDetail,
    startTurn,
    interruptTurn,
    respondToInteraction,
    deleteSession
  };
}
