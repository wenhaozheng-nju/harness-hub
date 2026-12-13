# Architecture & API Reference

**[English](ARCHITECTURE.md)** | **[简体中文](ARCHITECTURE.zh-CN.md)** · [Back to README](../README.md)

---

## Runtime & Design Principles

- **Pure Node.js ESM** — Requires Node.js `>=22.16.0` (Node.js 24 LTS recommended for warning-free `node:sqlite`), `"type": "module"`, and zero external npm runtime dependencies.
- **Embeddable Server Factory** — `server/index.mjs` exports `createHubServer(opts)`, allowing both CLI launches and isolated ephemeral-port integration tests without global mutable state.
- **Real-Time Streaming Over SSE** — Turn output, tool calls, reasoning chunks, pending interaction prompts, and discovery changes flow over `GET /api/events?afterSeq=<seq>` with sequence-based replay and client focus tracking.
- **Discovery-Driven UI** — The web frontend renders available local harnesses, desktop/web apps, and LAN nodes directly from `GET /api/bootstrap` and `GET /api/discovery`.

## Directory & Module Layout

```text
harness-hub/
├── bin/
│   ├── harness-hub.mjs          # Main CLI (start, init, discover)
│   ├── harness-memory.mjs       # Unified Memory CLI (SIM v2)
│   └── hub-ask.mjs              # One-shot & cross-harness ask CLI
├── server/
│   ├── index.mjs                # HTTP + SSE server, createHubServer(opts)
│   ├── config.mjs               # CLI flags, env vars & JSON config loader
│   ├── lib/
│   │   ├── auth.mjs             # Salted scrypt auth, HttpOnly cookies, CSRF
│   │   ├── security.mjs         # safeSessionId, assertPathUnderRoots, assertLoopbackUrl, sanitizeChildEnv, scrubSecrets, isSensitiveFilename
│   │   ├── sanitize.mjs         # Payload & output sanitization helpers
│   │   ├── session-meta.mjs     # Session titles, pins & custom groups
│   │   ├── quick-commands.mjs   # Reusable prompt/command presets
│   │   ├── interactions.mjs     # Pending approval & user-input broker
│   │   ├── cross-harness.mjs    # Handoff & Ask-and-Return relay engine
│   │   ├── workspace-git.mjs    # Root-confined git status, diff & worktrees
│   │   ├── composer-assist.mjs  # "/" slash catalog & "@" mentions provider
│   │   └── qr.mjs               # Pure-Node SVG & ASCII QR generator
│   ├── discovery/
│   │   ├── index.mjs            # createDiscoveryService(config) coordinator
│   │   ├── mdns.mjs             # Pure-Node UDP multicast mDNS (224.0.0.251:5353)
│   │   ├── local.mjs            # Local harness binary & loopback probes
│   │   ├── apps.mjs             # Desktop & web app detection + custom connectors
│   │   └── lan.mjs              # Direct trusted-LAN node registry & optional token check
│   ├── adapters/
│   │   ├── registry.mjs         # createAdapterRegistry({ config, discovery, interactions })
│   │   ├── codex.mjs            # Codex CLI / local app-server adapter
│   │   ├── claude.mjs           # Local Claude Code CLI adapter
│   │   ├── copilot.mjs          # Official GitHub Copilot CLI adapter
│   │   ├── gemini.mjs           # Official Gemini CLI / API adapter
│   │   ├── openclaw.mjs         # Local OpenClaw adapter
│   │   ├── ollama.mjs           # Ollama & local OpenAI-compatible adapter
│   │   ├── remote-node.mjs      # Remote LAN node HTTP + SSE proxy adapter
│   │   └── demo.mjs             # Built-in bilingual synthetic streaming adapter
│   └── memory/
│       ├── index.mjs            # createMemoryService(opts) orchestrator
│       ├── config.mjs           # Memory root & skill-root defaults
│       ├── lock-io.mjs          # Cross-platform exclusive lockfile & atomic writes
│       ├── schema.mjs           # SIM v2 schema validation & secret scrubbing
│       ├── render.mjs           # CURRENT/INDEX/SIM/ROBUST/TRANSFER/STALE/SKILLS renderer
│       ├── query.mjs            # Latin + CJK bigram search & CRSI migration review
│       ├── skills.mjs           # Dual SHA-256 skill matrix, LCS diff & opt-in symlink
│       ├── native-probes.mjs    # Local read-only native instruction file probes
│       └── reflection.mjs       # Bilingual incremental .learnings & friction scanner
├── web/
│   ├── index.html               # PWA shell (viewport-fit=cover, zero CDN)
│   ├── manifest.json            # Web App Manifest for iPhone/iPad/Desktop PWA
│   ├── favicon.svg              # Vector app icon
│   ├── i18n.js                  # Live EN / ZH localization strings
│   ├── styles.css               # Responsive layout, safe-area & theme tokens
│   ├── app.js                   # Main workbench controller & SSE client
│   ├── rich-render.js           # XSS-safe Markdown, tables & code copy
│   ├── discovery-view.js        # Local harnesses, LAN nodes, QR & app launcher
│   ├── memory-view.js           # Unified Memory & Skill Matrix console
│   ├── diff-drawer.js           # On-demand Git Diff Drawer
│   ├── session-groups.js        # Session grouping & pinning
│   └── composer-assist.js       # "/" & "@" composer autocomplete
└── deploy/                      # Dockerfile, Compose, Nginx SSE, systemd, launchd
```

## Turn Execution & SSE Lifecycle

```mermaid
sequenceDiagram
  participant UI as Web UI (Phone / Tablet / Desktop)
  participant Hub as Harness Hub (server/index.mjs)
  participant Reg as Adapter Registry
  participant Target as Local Harness or LAN Node

  UI->>Hub: GET /api/events?afterSeq=0 (SSE)
  UI->>Hub: POST /api/events/focus { clientId, harness, sessionId }
  UI->>Hub: POST /api/sessions/:harness/send { prompt, cwd, model, mode }
  Hub->>Reg: startTurn(harness, params)
  Hub-->>UI: 200 { ok: true, runId, sessionId, harness }
  Reg->>Target: Spawn official CLI / call API / POST /api/node/sessions/:h/send
  loop Live Streaming
    Target-->>Reg: reasoning / tool / text chunks
    Reg-->>Hub: onEvent(chunk)
    Hub-->>UI: SSE event: message (id: seq, data: JSON)
  end
  opt Approval or User Input Required
    Target-->>Hub: Pending interaction request
    Hub-->>UI: SSE interaction event
    UI->>Hub: POST /api/interactions/:requestId/respond { decision, answers }
    Hub->>Target: Resume turn
  end
  Target-->>Hub: Turn completed
  Hub-->>UI: SSE turn complete event
```

## Core Module Contracts

### `server/lib/security.mjs`

- `safeSessionId(id)` — Validates session identifiers and throws on traversal sequences or disallowed characters.
- `assertPathUnderRoots(targetPath, roots)` — Resolves realpaths and guarantees the target path stays within configured workspace or skill roots.
- `assertLoopbackUrl(urlStr)` — Verifies that local service probe URLs target loopback hosts only.
- `sanitizeChildEnv(extra)` — Builds a minimal, sanitized environment for child harness CLI processes.
- `scrubSecrets(text)` — Redacts tokens, API keys, and credential patterns before logging or persisting memory.
- `isSensitiveFilename(name)` — Identifies sensitive credential and key files excluded from browsing and diffs.

### `server/discovery/index.mjs`

`createDiscoveryService(config)` returns lifecycle, scanning, node management, and custom app methods:

- `start()`, `stop()`, `discoverAll({ fresh })`, `getSnapshot()`, `onChange(cb)`
- `connectLanNode({ host, port, name?, token? })`, `removeLanNode(nodeId)`, `addManualNode({ url, name?, token? })`, `verifyNodeAccess(req)`
- `getCustomApps()`, `saveCustomApp(app)`, `deleteCustomApp(id)`

#### `DiscoverySnapshot` Shape

```json
{
  "scannedAt": "2026-01-01T00:00:00.000Z",
  "host": {
    "hostname": "dev-host",
    "platform": "darwin",
    "arch": "arm64",
    "nodeVersion": "v24.0.0",
    "lanUrls": ["http://198.51.100.10:18788"],
    "mode": "hub",
    "instanceName": "dev-host",
    "nodeId": "node-example-id"
  },
  "localHarnesses": [],
  "apps": [],
  "lanPeers": []
}
```

### `server/adapters/registry.mjs`

`createAdapterRegistry({ config, discovery, interactions })` exposes uniform operations across local and remote adapters:

- `listAdapters()`, `getAdapter(harnessId)`, `listModels(harnessId?)`
- `listSessions({ harness?, search?, limit? })`, `getSessionDetail(harness, sessionId, { limit? })`
- `startTurn(harness, { runId, sessionId?, cwd?, prompt, model?, mode?, onEvent })`
- `interruptTurn(harness, { runId, sessionId?, turnId? })`, `deleteSession(harness, sessionId)`

### `server/memory/index.mjs`

`createMemoryService({ memoryDir?, workspaces?, skillRoots? })` exposes:

- `ensureInitialized({ withExamples? })`, `getOverview(opts)`, `getDoc(name)`, `query(opts)`
- `appendAttempt(payload)`, `verifyAttempt(attemptId, payload)`, `addAlias(fromId, toId)`
- `rebuild()`, `runReflection({ hours? })`
- `getSkillsMatrix()`, `getSkillDetail(folder)`, `linkSkill({ folder, targetRoot, confirm })`

## HTTP & SSE API Contract

Default listener is `127.0.0.1:18788`.

### Public Routes

| Method & Path | Description |
| --- | --- |
| `GET /healthz` | Liveness probe returning `{ ok: true, mode, version }`. |
| `GET /api/discovery/beacon` | Minimal non-sensitive node metadata `{ nodeId, name, mode, proto: 1, harnesses, apps }`. |
| `GET /api/auth/status` | Returns `{ authenticated, authRequired, lanMode, mode, username? }`. |
| `POST /api/auth/login` | Authenticates `{ username, password }` and sets an `HttpOnly` `SameSite=Lax` session cookie. |
| `POST /api/auth/logout` | Revokes the active session token and clears the cookie. |

### Authenticated Hub Routes (`/api/*`)

| Group | Routes |
| --- | --- |
| **Bootstrap & Discovery** | `GET /api/bootstrap`, `GET /api/discovery?fresh=0\|1`, `POST /api/discovery/nodes/manual`, `DELETE /api/discovery/nodes/:nodeId`, `GET /api/discovery/qr`, `POST /api/discovery/apps`, `DELETE /api/discovery/apps/:id` |
| **Sessions & Streaming** | `GET /api/sessions?harness=all&search=&limit=80`, `GET /api/sessions/:harness/:id`, `POST /api/sessions/:harness/send`, `PATCH /api/sessions/:harness/:id`, `DELETE /api/sessions/:harness/:id`, `POST /api/runs/:runId/interrupt`, `GET /api/events?afterSeq=0`, `POST /api/events/focus` |
| **Interactions & Organization** | `GET /api/interactions`, `POST /api/interactions/:requestId/respond`, `GET/POST /api/groups`, `PATCH/DELETE /api/groups/:id`, `GET/POST /api/quick-commands`, `DELETE /api/quick-commands/:id` |
| **Workspace & Cross-Harness** | `GET /api/workspace/diff?cwd=...`, `GET /api/assist/catalog?harness=...`, `GET /api/assist/mentions?q=&cwd=`, `GET /api/cross-harness/links`, `POST /api/cross-harness/handoff/preview`, `POST /api/cross-harness/handoff`, `POST /api/cross-harness/relay` |
| **Unified Memory & Skills** | `GET /api/kb`, `GET /api/kb/doc/:name`, `GET /api/kb/query`, `POST /api/kb/attempts`, `POST /api/kb/attempts/:id/verify`, `POST /api/kb/aliases`, `POST /api/kb/refresh`, `POST /api/kb/scan`, `GET /api/skills`, `GET /api/skills/:folder`, `POST /api/skills/:folder/link` |

### Node-Mode Routes (`--mode node`)

Accessible directly on a trusted LAN, or gated by `Authorization: Bearer <token>` when `HARNESS_HUB_NODE_TOKEN` is configured:

- `GET /api/node/info` — Node host metadata, local harnesses, and apps.
- `GET /api/node/sessions` and `GET /api/node/sessions/:harness/:id` — Remote session listing and history.
- `POST /api/node/sessions/:harness/send` and `POST /api/node/runs/:runId/interrupt` — Remote turn execution and cancellation.
- `GET /api/node/events` — Remote SSE event stream bridged back into the Hub.

## Responsive & PWA Frontend Architecture

- **Safe-Area & Viewport Handling** — `web/index.html` sets `viewport-fit=cover`. Topbar, slide-over drawer, composer, and bottom sheets apply `env(safe-area-inset-top/bottom/left/right)` for notched iPhones and landscape home indicators.
- **Soft-Keyboard Adaptation** — Tracks `window.visualViewport` resize and scroll events across portrait phones, landscape phones, and coarse-pointer iPads (`<=1024px`) so the composer stays docked cleanly above the on-screen keyboard.
- **Touch Ergonomics** — Touch-device controls maintain `>=44px` hit areas. Mobile text inputs use `16px` font size to avoid iOS Safari automatic zoom.
- **Adaptive Surfaces** — Phones present the session rail as an accessible `max-width: 85vw` slide-over drawer and modals as smooth bottom sheets. iPad and Desktop switch automatically to a split-pane workbench with `Cmd/Ctrl+K` navigation.
- **Zero-CDN Theming** — Dark and light themes run purely on CSS custom properties with zero external font or script CDNs.

## Full-Stack EN / 中文 Localization

- **Web UI (Topbar & LAN Login Screen)** — `web/i18n.js` drives live `EN / 中文` switching from both the main topbar and the `--lan` login screen with zero hardcoded CSS pseudo-element copy. Choices persist per browser and fall back to the server default (`--lang en|zh` or `HARNESS_HUB_LANG=en|zh`).
- **Bilingual CLIs** — `bin/harness-hub.mjs`, `bin/harness-memory.mjs`, and `bin/hub-ask.mjs` emit English or Simplified Chinese output using the precedence `--lang en|zh` -> `HARNESS_HUB_LANG` -> system `LANG` auto-detection.
- **Bilingual Backend Payloads** — Local harness discovery notes, desktop/web app descriptions, `/` slash command catalog descriptions, and seeded quick commands ship localized EN/ZH metadata so switching languages updates server-driven copy seamlessly without reload.
