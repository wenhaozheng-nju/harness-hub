<div align="center">

# Harness Hub

**Zero-dependency unified workbench for local & LAN AI coding harnesses, desktop/web AI apps, and cross-harness memory (SIM v2).**

**[English](README.md)** | **[简体中文](README.zh-CN.md)**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.16.0%20%7C%2024%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0f766e)](#architecture)
[![Module Format](https://img.shields.io/badge/ESM-pure%20Node-2563eb)](#architecture)
[![Responsive PWA](https://img.shields.io/badge/UI-iPhone%20%7C%20iPad%20%7C%20Desktop-7c3aed)](#iphone-ipad-and-desktop-experience)
[![License: MIT](https://img.shields.io/badge/license-MIT-475569)](LICENSE)

</div>

---

Harness Hub brings your already-authenticated local AI coding agents, LAN workstations, desktop/web AI apps, and shared engineering memory into one fast, self-hosted web workbench. Built with pure Node.js ESM and zero third-party runtime dependencies, it discovers installed harnesses and LAN peers automatically at startup, streams live turns over Server-Sent Events (SSE), and adapts seamlessly across iPhone, iPad, and Desktop browsers.

## Product Demo & Visual Tour

<div align="center">
  <a href="docs/assets/harness-hub-demo.mp4">
    <img src="docs/assets/harness-hub-preview.gif" alt="Harness Hub 1080p Launch Demo Preview" width="900">
  </a>
  <p>
    <strong>Watch the full 1080p launch video:</strong> <a href="docs/assets/harness-hub-demo.mp4">docs/assets/harness-hub-demo.mp4</a> · <a href="docs/assets/harness-hub-poster.jpg">Poster Frame</a>
  </p>
</div>

> **Privacy Note:** The showcase is rendered in an isolated browser profile with synthetic session data and documentation-only LAN addresses (`192.0.2.x`). It does not use real sessions, accounts, hostnames, paths, or tokens. When you self-host Harness Hub, the workbench reads only your own local sessions, real recorded token telemetry, and discovered LAN peers. To refresh the assets, start an isolated `--demo` instance on port `18977`, install `playwright-core` separately if needed, set `HARNESS_HUB_PLAYWRIGHT` and `HARNESS_HUB_BROWSER` as needed, then run `node bin/capture-showcase.mjs --video` (requires `ffmpeg`).

| Unified Assistant (Outcome-First Routing, Context Reuse & Acceptance) | Workspace (Live SSE, KaTeX, Mermaid & Lineage) |
| :---: | :---: |
| ![Unified Assistant Orchestrator](docs/assets/00-unified-assistant.png) | ![Workspace Chat](docs/assets/01-workspace-chat.png) |
| **Discovery, Host Resources & Local Recorded Usage** | **Zero-Config mDNS LAN Nodes & Desktop/Web AI Apps** |
| ![Discovery and Recorded Usage](docs/assets/02-discovery-usage.png) | ![LAN Nodes and Desktop/Web Apps](docs/assets/03-lan-nodes-apps.png) |
| **Dedicated Skills & Models Governance Tab** | **Unified Cross-Harness Memory (SIM v2, Light Theme)** |
| ![Skills and Models Catalog](docs/assets/04-skills-models.png) | ![Unified Memory SIM v2](docs/assets/05-unified-memory.png) |
| **iPad Chinese UI · Unified Assistant (Live EN / 中文)** | **iPhone Mobile PWA · 5-Tab Navigation** |
| ![iPad Chinese Interface](docs/assets/06-ipad-zh.png) | <img src="docs/assets/07-iphone-mobile.png" alt="iPhone Mobile PWA View" width="300"> |

## Key Capabilities

- **Images in Unified Assistant** — The planner chooses a compatible execution harness. The worker receives the original attachments when starting or continuing a session, and the Assistant conversation shows the images after a refresh.
- **Conversation titles** — Hub shortens prompt-derived titles locally, applies routing-generated titles to Assistant threads, and preserves manual and explicit native titles. Set `HARNESS_HUB_ASSISTANT_AUTO_SESSION_TITLES=true` to let your configured Assistant provider refine worker-session titles from a short, redacted first reply.
- **Assistant delivery recovery** — Messages have durable idempotency receipts. After a temporary gateway or restart error, the browser checks the receipt and retries only when the Hub did not accept the message. An explicitly requested model is preserved when it is in the selected harness catalog. An explicitly named workspace must exist; a missing Codex native session can be recreated in the same workspace only when the user did not require that exact session or prohibit retries.
- **Assistant model health** — The state and Skills & Models view expose cooldowns after rate limits or repeated transient failures; automatic selection prefers a healthy alternative when available, without silently replacing an explicitly requested model.
- **Responses API for the master model** — Set `HARNESS_HUB_ASSISTANT_WIRE_API=responses` together with the configured endpoint and model, or use `"wireApi": "responses"` on a provider entry. The default wire protocol is Chat Completions.
- **Send images from Workspace** — Choose files, paste from the clipboard, or drop images into a new or existing chat. Preview and remove attachments before sending, and open sent images from the conversation. Each message accepts up to four PNG, JPEG, GIF, or WebP images, up to 5 MiB each and 12 MiB combined. Local Codex, supported Copilot CLI versions, and Claude Code's standard print mode can receive images with a vision-capable model. Other connections show an availability message and keep the draft. The Hub stores originals in its local data directory and removes its copies when you delete the conversation.
- **5 Dedicated Top-Level Views** — Organized cleanly across **Unified Assistant** (master orchestrator entry for outcome-first routing, existing-session context matching, live dispatch tracking, and acceptance/escalation), **Workspace** (multi-harness sessions, Launchpad, live chat & collaboration), **Discovery & Apps** (local harnesses with TCP probe latency, host CPU/RAM/disk/uptime strip, real local activity & recorded token usage, read-only OpenClaw cron dashboard, trusted LAN nodes, and desktop/web AI apps), **Skills & Models** (cross-harness SHA-256 skill governance matrix plus a zero-proxy official/local model catalog with one-click session launch), and **Unified Memory** (SIM v2 knowledge base).
- **Unified Assistant (Master Orchestrator & Outcome Acceptance)** — Talk directly in one unified entry and let a configurable master agent (any OpenAI-compatible `/v1` endpoint via `HARNESS_HUB_ASSISTANT_BASE_URL`, auto-detected local Ollama models, or the zero-config built-in smart router) analyze task difficulty, local usage telemetry, and existing session context. It enforces an outcome-first capability floor (preventing hard coding tasks from being routed to tool-less harnesses or weak models), continues matching existing sessions when relevant context already exists, supports both **Auto Dispatch** and **Plan First** override modes, verifies worker outcomes upon completion, and offers one-click or bounded automatic escalation to stronger models or alternative harnesses on failure.
- **30-Second Out-of-the-Box Start** — Run locally on `127.0.0.1:18788`, launch an interactive bilingual `--demo` sandbox with zero CLI prerequisites, expose over `--lan` with salted `scrypt` login and QR onboarding, or start `--mode node` on Windows, macOS, and Linux machines to join your Hub automatically on a trusted LAN.
- **Zero-Ceremony Local, LAN & App Auto-Discovery** — Automatically detects installed local harnesses (Codex, Claude Code, Official GitHub Copilot CLI, Gemini CLI/API, OpenClaw, Ollama) and running local/LAN endpoints with TCP latency metrics (Ollama `:11434`, OpenClaw gateway, Codex app-server, and Antigravity daemon), discovers desktop and web AI apps (Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama, plus custom connectors), and connects directly to LAN peer nodes announced over pure-Node UDP multicast mDNS (`_harness-hub._tcp.local`). An optional `HARNESS_HUB_NODE_TOKEN` supports stricter shared-token environments.
- **Bidirectional Native ↔ Hub Session Sync** — Sessions started or continued in Harness Hub write back directly through native CLI resume (`codex exec resume`, `claude --resume`, `copilot --resume=`), while newer turns added in native CLI or desktop apps automatically merge and deduplicate into Harness Hub without duplicate sidebar entries or stale transcripts.
- **Real Local Activity, Host Telemetry & OpenClaw Cron (Zero Proxy)** — Aggregates measured local session counts, 7-day activity, and recorded token usage from official local stores (Codex `state_5.sqlite`, Claude JSONL `usage`, Copilot and OpenClaw read-only SQLite rollups) with zero estimation and zero reverse proxies, alongside a cross-platform host resource strip and a strictly read-only OpenClaw Cron jobs dashboard.
- **Unified Cross-Harness Memory (SIM v2) & Skills Governance** — Pure-Node layered memory (`CURRENT.md`, `INDEX.md`, `SIM.md`, `ROBUST.md`, `TRANSFER.md`, `STALE.md`, `SKILLS.md`) backed by an append-only event log, Latin + CJK bigram search, 3-way resolution filters (`resolved`, `observing`, `action_needed`), CRSI cross-harness migration checks, grouped read-only native memory probes, dry-run reflection scans, and a dedicated **Skills & Models** console with dual SHA-256 hashing, full `SKILL.md` preview, inline LCS diffs, diverged-copy protection, and opt-in symlinking.
- **Rich Rendering & Deep Workspace UX** — Offline vendored KaTeX LaTeX math and strict-sandboxed Mermaid diagrams (zero CDN), `allowedRoots`-confined Media Lightbox gallery, Activity/Notifications Bell (routing pending approvals into the full inspection dock with zero blind one-click approval), per-session Follow-Up Queue & Mid-Turn Steer, Prompt Jump Rail, Plan & Live Progress strips, Dual-Tab Cross-Harness Handoff & Ask-and-Return Relay Sheet, 4-Kind Pending Interaction Dock (`approval`, `user_input`, `form_elicitation`, `exit_plan_mode`), enhanced Git Diff Drawer with per-file drilldown and inline line-anchored review annotations, `/`, `@`, and `$` composer autocomplete, URL hash deep-linking (`#view=...`, `#session=...`), and a `Cmd/Ctrl+K` (`Cmd/Ctrl+J`) command palette.
- **iPhone, iPad & Desktop PWA Ergonomics** — Safe-area layout (`viewport-fit=cover` and `env(safe-area-inset-*)`), `visualViewport` soft-keyboard adaptation in portrait and landscape on phones and iPads (`<=1024px`), `>=44px` touch targets, `16px` mobile inputs to prevent iOS Safari zoom, slide-over session drawer (`max-width: 85vw`), bottom sheets on phones, split-pane layout on iPad and Desktop, dark/light themes, and live EN/ZH switching.
- **Full-Stack EN / 中文 Switching** — Live `EN / 中文` toggle in both the main topbar and the LAN login screen (persisted per browser with server default via `--lang en|zh` or `HARNESS_HUB_LANG=en|zh`), bilingual CLI output across `harness-hub`, `harness-memory`, and `hub-ask` (resolving `--lang`, `HARNESS_HUB_LANG`, and system `LANG`), and bilingual backend payloads for local harness discovery notes, desktop/web app descriptions, slash command descriptions, and seeded quick commands.
- **Safe Defaults & Strict Boundaries** — Loopback-only binding by default, mandatory salted `scrypt` authentication and `Sec-Fetch-Site` / `Origin` / `Referer` CSRF protection in `--lan` mode, `/api/node/*` strictly restricted to `--mode node`, strict `HARNESS_HUB_WORKSPACES` realpath confinement, `/api/media/file` confinement with SVG sandbox CSP, child-process environment sanitization, automatic secret scrubbing, safe adapter sandboxing, and zero unofficial API reverse proxies.

## Prerequisites & Dependencies

- **Runtime (Required)** — **Node.js `>=22.16.0`** (recommended **Node.js 24 LTS** for warning-free `node:sqlite`, with `.nvmrc` pinned to `24`).
  - macOS — `brew install node@24`
  - Linux — `nvm use` via [nvm](https://github.com/nvm-sh/nvm) or [NodeSource Node 24 LTS](https://github.com/nodesource/distributions)
  - Windows — `winget install OpenJS.NodeJS.LTS`
  - Zero-Node option — Run with Docker via [deploy/Dockerfile](deploy/Dockerfile) or [deploy/docker-compose.yaml](deploy/docker-compose.yaml) without installing Node.js on the host.
- **Zero npm Dependencies** — Pure Node.js ESM with no third-party packages and no `npm install` step. Run `npm link` optionally to install `harness-hub`, `harness-memory`, and `hub-ask` globally.
- **Optional System Tools** — `git` enables the on-demand Git Diff Drawer, and `rg` (ripgrep) speeds up `@` file mention indexing with an automatic pure-JS fallback when absent.
- **Optional AI Harnesses & Apps** — Local harnesses (Codex, Claude Code, Official GitHub Copilot CLI, Gemini CLI/API, OpenClaw, Ollama) and desktop/web apps (Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama) are auto-detected if installed. None are required for `--demo`.

Quick cross-platform environment check:

```bash
node -v
node bin/harness-hub.mjs discover
```

## 30-Second Quickstart

### 1. Instant Interactive Demo (Zero CLI Setup)

Explore live streaming chat, LAN & app discovery, Git Diff Drawer, Cross-Harness Handoff, and the Unified Memory Console immediately.

```bash
git clone https://github.com/wenhaozheng-nju/harness-hub.git
cd harness-hub
node bin/harness-hub.mjs --demo
# or: npm run demo
```

Open `http://127.0.0.1:18788` in your browser.

### 2. Local Workbench (Default Safe Loopback)

Initialize configuration, optional credentials, and a clean Unified Memory directory, then launch the Hub.

```bash
node bin/harness-hub.mjs init --with-examples
node bin/harness-hub.mjs start
# or: npm start
```

Harness Hub binds to `127.0.0.1:18788` and immediately auto-discovers your already-authenticated local harnesses, running daemons, and desktop/web apps.

Archived Codex threads are excluded from session selection. To continue an archived thread, unarchive it in Codex first or start a new conversation.

### 3. Access from iPhone, iPad, or LAN Devices (`--lan` + QR Code)

```bash
node bin/harness-hub.mjs start --lan
# or: npm run lan
```

- Binds `0.0.0.0:18788` and automatically enforces salted `scrypt` authentication with `HttpOnly` `SameSite=Lax` session cookies.
- Prints reachable LAN URLs and an **ASCII QR code** in the terminal (also served as SVG and ASCII via `GET /api/discovery/qr`).
- Scan from iPhone or iPad Safari, sign in, and tap **Add to Home Screen** for a full-screen PWA experience.

### 4. Auto-Discover Windows, macOS & Linux LAN Workstations (`--mode node`)

On any other machine on your trusted LAN where your harnesses are already signed in and running, start Harness Hub in node mode.

```bash
# macOS / Linux
node bin/harness-hub.mjs start --mode node --name "dev-workstation"
# or: npm run node-agent

# Windows PowerShell
node bin/harness-hub.mjs start --mode node --name "windows-workstation"
```

- Immediately announces non-sensitive node metadata over UDP multicast mDNS (`_harness-hub._tcp.local`).
- Your primary Hub discovers the node automatically and marks its remote harnesses and apps ready to use with zero interactive setup ceremony.
- On networks where multicast mDNS is blocked, click **+ Add LAN Node URL** in the Discovery view (or call `POST /api/discovery/nodes/manual`).
- In stricter LAN environments, set `HARNESS_HUB_NODE_TOKEN=<shared-secret>` (or `$env:HARNESS_HUB_NODE_TOKEN="<shared-secret>"` in Windows PowerShell) on the node and provide the same token in the Hub config or manual node dialog.

### 5. Inspect Discovered Harnesses, Apps & LAN Nodes from CLI

```bash
node bin/harness-hub.mjs discover --timeout 3000
node bin/harness-hub.mjs discover --json
```

## Architecture

```mermaid
flowchart TB
  subgraph Clients["Clients (Responsive Web UI / PWA)"]
    Phone["iPhone / Mobile Browser<br/>85vw Drawer + Bottom Sheets"]
    Tablet["iPad / Tablet<br/>Split Pane + Touch Ergonomics"]
    Desktop["Desktop Browser & CLI<br/>Cmd/Ctrl+K + Git Diff Drawer"]
  end

  subgraph Hub["Harness Hub Server (Node.js >=22.16 ESM, Zero Dependencies)"]
    HTTP["HTTP & SSE Gateway<br/>server/index.mjs (:18788)<br/>Auth + CSRF + Security Guards"]
    Disc["Discovery Service<br/>server/discovery/*<br/>Local CLIs + Apps + UDP mDNS"]
    Telemetry["Runtime Telemetry & Media<br/>runtime-telemetry.mjs + media-store.mjs<br/>Host Resources, Cron & Confined Media"]
    Adapters["Adapter Registry<br/>server/adapters/*<br/>Bidirectional Sync + Safe Defaults"]
    Memory["Unified Memory Engine (SIM v2)<br/>server/memory/*<br/>Layered Docs + Skills + Reflection"]
    Collab["Workspace & Collaboration<br/>Git Diff + Handoff/Relay + Approvals"]
  end

  subgraph Local["Local Harnesses & Apps"]
    CLIs["Codex / Claude Code / Official Copilot CLI<br/>Gemini CLI or API / OpenClaw / Ollama"]
    Apps["Desktop & Web App Connectors<br/>Muse / Gemini / Claude Desktop / ChatGPT / Cursor"]
  end

  subgraph LAN["Auto-Discovered LAN Nodes (--mode node)"]
    PeerWin["Windows LAN Node<br/>Direct Trusted-LAN Connection"]
    PeerUnix["macOS / Linux LAN Node<br/>/api/node/* + SSE Stream<br/>(Optional HARNESS_HUB_NODE_TOKEN)"]
  end

  Phone & Tablet & Desktop -->|"HTTP + SSE (/api/events)"| HTTP
  HTTP --> Disc
  HTTP --> Telemetry
  HTTP --> Adapters
  HTTP --> Memory
  HTTP --> Collab
  Disc -->|"PATH / Config / Loopback"| CLIs
  Disc -->|"App Presence / Connectors"| Apps
  Disc <-->|"UDP Multicast mDNS<br/>_harness-hub._tcp.local"| PeerWin & PeerUnix
  Adapters -->|"Official CLI / API / Loopback"| CLIs
  Adapters -->|"Direct Node HTTP + SSE"| PeerWin & PeerUnix
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for module contracts, full HTTP/SSE API routes, and data structures.

## Auto-Discovery for Harnesses, LAN Peers & Apps

Harness Hub probes local tools, desktop/web apps, and LAN nodes in parallel so your launchpad reflects what is actually installed and running.

| Category | Built-In Targets | Discovery Mechanism | Integration Mode |
| --- | --- | --- | --- |
| **Local Coding Harnesses** | Codex, Claude Code, Official GitHub Copilot CLI, Gemini CLI / API, OpenClaw, Ollama, Demo | Sanitized `PATH` executable scan, standard user config directories, loopback probes (`:11434`, app-server, daemons) | Official CLIs, official APIs, safe sandbox defaults |
| **Desktop & Web AI Apps** | Muse, Gemini, Claude Desktop, ChatGPT, Cursor, Ollama, plus Custom Connectors | Cross-platform install and running-process check plus editable connector catalog | One-tap launchers, deep links, curated context handoff, official API / MCP / webhook connectors |
| **LAN Peer Nodes** | Any Windows, macOS, or Linux machine running `--mode node` | Pure-Node UDP multicast mDNS (`224.0.0.251:5353`, `_harness-hub._tcp.local`) plus manual LAN URL entry | Direct trusted-LAN connection with optional `HARNESS_HUB_NODE_TOKEN` |

See [docs/LAN-AND-APPS.md](docs/LAN-AND-APPS.md) for step-by-step LAN setup, Muse/Gemini/custom app connectors, mDNS fallback, and firewall notes.

### Optional desktop integrations

- **GitHub Copilot App (macOS).** On the Mac running both Copilot and the Hub bridge, run `./bin/install-copilot-desktop-steering.sh`. Open a new local chat in the App, or reopen an existing chat after its current turn ends so the extension can join it. When Hub detects the active App turn and its extension, use **Steer current turn** to send text from the composer or the queue. The regular queue still sends after the turn ends. Native final replies and agent-stop signals clear the running state; intermediate tool steps do not.
- **Codex.** Set `HARNESS_HUB_CODEX_APP_SERVER_URL` to the loopback WebSocket of the same Codex App Server your native client uses. For capability-token authentication, set `HARNESS_HUB_CODEX_APP_SERVER_TOKEN_FILE` to a private token file. Hub starts a persistent thread on that server and exposes its ID under **Native session**. A client on the same server can steer the active turn. Plan collaboration requires App Server and does not change the selected sandbox. The default CLI path binds the native ID for resume after the turn. An explicit offline request in Unified Assistant requires a local Codex worker with sandboxed tool networking disabled; this does not disable model-provider connections.
- **Claude Code.** Set `HARNESS_HUB_CLAUDE_NATIVE_ATTACH=1` with a Claude Code installation that supports Agent view and `--bg`. New conversations run in Claude Code's background manager. Open them in Agent view or copy the `claude attach` command from **Native session**. Print-mode sessions support resume after the turn.
  On macOS, Desktop-owned `AskUserQuestion` prompts can also be answered from the focused Hub session. Set `HARNESS_HUB_CLAUDE_QUESTIONS_SOCKET` for Hub to an absolute socket path in a directory owned by you with mode `0700`. In Claude Code's user settings, add a `PreToolUse` command hook with matcher `AskUserQuestion`, timeout `130`, and command `node /absolute/path/to/harness-hub/scripts/claude-desktop-question-hook.mjs /absolute/path/to/the/socket`. Open the same session in the Hub before the tool asks its question. When no Hub client is viewing that session, or the Hub connection times out, Claude presents its usual Desktop dialog.
- **Gemini, Muse chat, and Ollama.** When a reply uses the Hub's structured choice format, the workbench presents clickable options and sends the selected values as a follow-up in the same conversation.
- **Antigravity.** Set `HARNESS_HUB_ANTIGRAVITY_NATIVE=1` on the same desktop host. Register a workspace in the desktop app before choosing it in Hub. Tasks use the desktop conversation ID, desktop permissions, and native transcript. A parked Swarm coordinator remains active while native work is pending; explicitly stopping it also requests cancellation of its active workers. Handle desktop prompts and follow-ups in the app.
- **Other harnesses.** OpenClaw uses a shared Gateway session key when the installed CLI supports it. Its standard mode uses native permissions; Hub rejects requests for a separate read-only mode or sandbox. Copilot CLI and Gemini CLI expose their native IDs for resume after the current turn. Gemini API, Ollama and Demo keep Hub-managed sessions. LAN forwarding inherits the capabilities of its node.
- When launching a local OpenClaw session from Workspace, select a configured interactive agent or use the Gateway default. Leaving **Model** and **Effort** at default uses that agent’s settings. Follow-ups keep the session’s original agent.

- Set `HARNESS_HUB_ANTIGRAVITY_QUOTA=1` on the desktop host and open **Skills & Models → Models**. The Hub reads quota from the local Antigravity daemon. A reported zero appears as `0%` and missing data appears as unavailable.
- Set `HARNESS_HUB_MUSE_BROWSEROS_RUNTIME_FILE` to the local BrowserOS runtime JSON file, and open the target conversation in the signed-in BrowserOS browser. In **Discovery → Muse → Sync reply**, paste the original user message. The Hub reads the matching reply and artifact links into the dialog for review or copying. The dialog does not add the transcript to Hub history. This action requires a loopback Hub or an authenticated Hub login.

## Model capability and reasoning effort

**Skills & Models → Models** shows a capability score and its source for each rated worker model. The advisory 0–100 scale compares coding, reasoning, long context, and speed across providers. The catalog uses the hard-task weights. Automatic routing shifts the weights by task difficulty and considers engine availability and required tools. Unknown models show as unrated. Live quota is displayed separately. Automatic routing avoids models reporting 5% or less remaining when another eligible choice exists.

Set `assistant.modelScoring.profiles` in your Hub JSON config to override the built-in estimates. Use a model ID or `harness:model-id` key with four 0–100 numbers named `coding`, `reasoning`, `longContext`, and `speed`. The catalog labels these values as configured.

The composer and Assistant use the reasoning levels advertised for the selected model. Choose **Auto** to let the harness use its default. Native session status shows the model or effort reported by the harness when available.

## Conversation titles

Hub gives new workbench conversations concise titles based on the opening request. It can also repair older titles that consist of the raw prompt. Manual names and titles explicitly set in the native client take priority. Set `HARNESS_HUB_ASSISTANT_AUTO_SESSION_TITLES=1` to let a configured Assistant provider refine titles using a redacted prompt and first reply.

## Unified Cross-Harness Memory (SIM v2)

Working across Codex, Claude Code, Official Copilot CLI, Gemini, and OpenClaw typically fragments lessons learned and causes skill folders to diverge. Harness Hub ships a pure-Node **Unified Cross-Harness Memory** engine with zero Python dependency and zero preloaded personal data.

- **Layered Read Path** — Routine tasks read lightweight `CURRENT.md`; targeted lookups route through `INDEX.md`; complete empirical evolution lives in `SIM.md`, `ROBUST.md`, `TRANSFER.md`, `STALE.md`, and `SKILLS.md`.
- **Append-Only Event Log & Secret Scrubbing** — Every `attempt`, `verify`, and `alias` mutation appends to `data/attempts.jsonl` under a cross-platform exclusive lockfile, scrubs sensitive patterns automatically, and atomically rebuilds materialized JSON and Markdown files.
- **Weighted Latin + CJK Search & CRSI Migration Review** — Full-text bigram scoring (`GET /api/kb/query`) plus cross-harness/model migration review (`forHarness`, `forModel`) highlighting rules that should be re-verified when switching tools or models.
- **Multi-Root Skill Governance Matrix** — Dual SHA-256 hashing (`SKILL.md` and full directory tree) across skill roots, inline LCS unified diff inspection, and path-confined opt-in symlinking (`confirm: true`).
- **Strictly Local Read-Only Native Probes & Reflection** — Inspects local `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and Copilot instruction files read-only, and runs bilingual EN/ZH incremental reflection scans over local `.learnings` and generic friction patterns.

See [docs/UNIFIED-MEMORY.md](docs/UNIFIED-MEMORY.md) for the full data model, CLI reference (`bin/harness-memory.mjs`), and HTTP endpoints.

## iPhone, iPad, and Desktop Experience

The Web UI (`web/`) is built with pure browser ESM and CSS with zero external CDN dependencies so LAN and mobile sessions load quickly and remain responsive.

- **iPhone & Mobile** — `viewport-fit=cover` and full `env(safe-area-inset-*)` support across topbar, drawer, sheets, and composer. `visualViewport` soft-keyboard adaptation handles both portrait and landscape orientations. `16px` inputs prevent iOS Safari auto-zoom, touch controls meet `>=44px` ergonomics, the session list slides in as an `85vw` drawer, and pickers/handoffs open as bottom sheets.
- **iPad & Tablets** — Split-pane layout with coarse-pointer touch targets and `visualViewport` soft-keyboard handling up to `1024px`.
- **Desktop** — 5-tab multi-pane workbench featuring `Cmd/Ctrl+K` / `Cmd/Ctrl+J` Command Palette, Activity/Notifications Bell, Follow-Up Queue & Prompt Jump Rail, on-demand Git Diff Drawer with line-anchored review annotations, `/`, `@`, and `$` composer autocomplete, offline KaTeX math and Mermaid diagrams, Media Lightbox, URL hash deep-linking, dark/light themes, and a live `EN / 中文` switcher in both the main topbar and the LAN login screen (persisted per browser, defaulting to `--lang` / `HARNESS_HUB_LANG`).

## CLI Reference

| Command | Equivalent npm Script | Purpose |
| --- | --- | --- |
| `node bin/harness-hub.mjs [start] [options]` | `npm start` | Start Harness Hub in Hub mode (default) or LAN Node mode. |
| `node bin/harness-hub.mjs start --demo` | `npm run demo` | Launch the interactive bilingual Demo workbench without local CLIs. |
| `node bin/harness-hub.mjs start --lan` | `npm run lan` | Bind `0.0.0.0`, require salted `scrypt` login, and print LAN URLs + ASCII QR code. |
| `node bin/harness-hub.mjs start --mode node` | `npm run node-agent` | Announce local harnesses on the trusted LAN via mDNS. |
| `node bin/harness-hub.mjs init [--with-examples]` | `npm run init` | Initialize credentials, config, and clean Unified Memory templates. |
| `node bin/harness-hub.mjs discover [--timeout 3000] [--json]` | `npm run discover` | Print detected local harnesses, desktop/web apps, and LAN peers. |
| `node bin/harness-memory.mjs <subcommand>` | `npm run memory:init` / `memory:build` | Manage Unified Memory directly from the command line. |
| `node bin/hub-ask.mjs send <harness> <prompt>` | — | Cross-harness CLI (`list`, `read`, `send`, `wait`, `handoff`, `links`) with `--context`, `--agent`, `--effort`, `--thinking`, and `--no-wait`. |

### `harness-hub start` Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--host <addr>` | `127.0.0.1` | Bind address (`--lan` switches default to `0.0.0.0`). |
| `--port <num>` | `18788` | Listening TCP port. |
| `--lan` | `false` | Bind `0.0.0.0`, enforce salted `scrypt` login, and display LAN URLs + ASCII QR code. |
| `--mode <hub\|node>` | `hub` | Run as full web workbench (`hub`) or lightweight LAN peer agent (`node`). |
| `--demo` | `false` | Enable the built-in bilingual synthetic demo adapter with streaming responses. |
| `--name <instance>` | OS hostname | Friendly instance name advertised via mDNS and shown in the UI. |
| `--no-mdns` | `false` | Disable UDP multicast mDNS broadcasting and browsing. |
| `--local-only` | `false` | Bind to loopback, disable LAN node connections and discovery. Configured model endpoints remain available. |
| `--lang <en\|zh>` | `HARNESS_HUB_LANG` or system `LANG` | Set default language for CLI output (`harness-hub`, `harness-memory`, `hub-ask`), backend payloads, and initial Web UI locale. |
| `--config <path>` | `~/.harness-hub/config.json` | Path to a custom JSON configuration file. |

## Deployment

The repository includes an optional [macOS maintenance runner](docs/maintenance.md) for read-only health and version checks and managed CLI releases.

Production-ready templates live in `deploy/`:

- **Docker** — [deploy/Dockerfile](deploy/Dockerfile) runs on `node:24-alpine` as a non-root user with an embedded `/healthz` check.
- **Docker Compose & Optional Nginx SSE Proxy** — [deploy/docker-compose.yaml](deploy/docker-compose.yaml) and [deploy/nginx.conf.template](deploy/nginx.conf.template) include hardened container settings and unbuffered SSE routing for `/api/events`.
- **Linux systemd** — [deploy/harness-hub.service.example](deploy/harness-hub.service.example) for background user or system services.
- **macOS launchd** — [deploy/harness-hub.plist.example](deploy/harness-hub.plist.example) for a native LaunchAgent.
- **Windows Task Scheduler** — [deploy/harness-hub-task.ps1.example](deploy/harness-hub-task.ps1.example) for registering an automatic logon task via `Register-ScheduledTask`.

```bash
# Build and launch a quick containerized demo (sign in as admin / demo)
docker build -f deploy/Dockerfile -t harness-hub .
docker run --rm -p 127.0.0.1:18788:18788 -e HARNESS_HUB_PASSWORD=demo harness-hub start --host 0.0.0.0 --demo

# Or start with Docker Compose
HARNESS_HUB_PASSWORD="change-me" docker compose -f deploy/docker-compose.yaml up -d
```

## Security & Non-Goals

Harness Hub combines effortless trusted-LAN discovery with strict safety boundaries:

- **Safe Network & Auth Defaults** — Binds `127.0.0.1` by default. `--lan` automatically enforces salted `scrypt` login, `HttpOnly` `SameSite=Lax` session cookies, logout revocation, and `Sec-Fetch-Site` / `Origin` / `Referer` CSRF verification. `/api/node/*` endpoints are restricted strictly to `--mode node` (returning `404` in Hub mode), and `--mode node` supports optional `HARNESS_HUB_NODE_TOKEN` Bearer authentication for stricter networks.
- **Confinement & Sanitization** — Workspace file access, Git diffs, `/api/media/file`, and skill symlinks enforce realpath containment (`assertPathUnderRoots`), with strict `HARNESS_HUB_WORKSPACES` scoping when configured and SVG sandbox CSP headers. Session IDs are strictly validated (`safeSessionId`), local probes enforce loopback checks (`assertLoopbackUrl`), child processes inherit a sanitized environment (`sanitizeChildEnv`), sensitive filenames are blocked (`isSensitiveFilename`), and outputs/memory writes pass through `sanitizeMessageText` and `scrubSecrets`.
- **Safe Adapter Defaults & Explicit Approvals** — Every coding harness adapter starts in a restricted sandbox mode, and pending approvals from the Activity Bell always open the full Pending Interactions inspection dock (zero blind one-click approval).
- **Explicit Non-Goals** — Harness Hub intentionally omits unofficial API reverse proxies, credential-forwarding shims, browser cookie/history or private application database scrapers, automated UI/clipboard hijacking, and arbitrary remote SSH command execution. Expose Harness Hub outside a trusted LAN only behind TLS termination (Nginx/Caddy) or a private VPN.

Read the complete threat model and hardening checklist in [docs/SECURITY.md](docs/SECURITY.md).

## Documentation

| Topic | English | 简体中文 |
| --- | --- | --- |
| Overview & Quickstart | [README.md](README.md) | [README.zh-CN.md](README.zh-CN.md) |
| Architecture & API Reference | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | [docs/ARCHITECTURE.zh-CN.md](docs/ARCHITECTURE.zh-CN.md) |
| LAN Auto-Discovery & Desktop/Web Apps | [docs/LAN-AND-APPS.md](docs/LAN-AND-APPS.md) | [docs/LAN-AND-APPS.zh-CN.md](docs/LAN-AND-APPS.zh-CN.md) |
| Unified Cross-Harness Memory (SIM v2) | [docs/UNIFIED-MEMORY.md](docs/UNIFIED-MEMORY.md) | [docs/UNIFIED-MEMORY.zh-CN.md](docs/UNIFIED-MEMORY.zh-CN.md) |
| Security Model & Non-Goals | [docs/SECURITY.md](docs/SECURITY.md) | [docs/SECURITY.zh-CN.md](docs/SECURITY.zh-CN.md) |

## License

Released under the [MIT License](LICENSE).
