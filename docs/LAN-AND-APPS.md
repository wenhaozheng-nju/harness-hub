# LAN Auto-Discovery & Desktop/Web App Connectors

**[English](LAN-AND-APPS.md)** | **[简体中文](LAN-AND-APPS.zh-CN.md)** · [Back to README](../README.md)

---

Harness Hub automatically discovers already-authenticated AI coding harnesses, running local/LAN endpoints, desktop and web AI apps, and peer workstations on your trusted LAN with zero manual configuration ceremony.

## 1. Local Harness & Service Auto-Discovery

At startup and whenever you trigger a fresh scan (`GET /api/discovery?fresh=1` or `node bin/harness-hub.mjs discover`), `server/discovery/local.mjs` probes your machine in parallel using a sanitized `PATH`, standard user configuration directories, and loopback endpoints.

| Harness | Local Detection | Safe Default Mode | Notes |
| --- | --- | --- | --- |
| **Codex** | `codex` CLI on `PATH`, `CODEX_HOME` / `~/.codex`, local app-server loopback endpoint | `workspace-write` / `on-request` | Reads local sessions and official configured models. |
| **Claude Code** | `claude` CLI on `PATH`, `~/.claude` | `default` (explicit tool approvals) | Streams official `claude` CLI output directly without SSH wrappers. |
| **Official Copilot CLI** | Official `copilot` CLI on `PATH` | Safe interactive / scoped tool mode | Connects strictly to the official CLI with dynamic model discovery. |
| **Gemini** | Official `gemini` CLI on `PATH` and/or `GEMINI_API_KEY` | Safe official CLI / API mode | Uses official Gemini CLI or Google Gemini API directly. |
| **OpenClaw** | `openclaw` CLI on `PATH`, `OPENCLAW_HOME` / `~/.openclaw`, local gateway loopback check | Scoped local agent mode | Auto-detects locally running OpenClaw gateway when present. |
| **Ollama** | `ollama` CLI and `OLLAMA_HOST` (default `http://127.0.0.1:11434`) | Local loopback / OpenAI-compatible | Automatically lists locally pulled Ollama models and optional `OPENAI_BASE_URL`. |
| **Demo** | Enabled via `--demo` or `HARNESS_HUB_DEMO=1` | Synthetic sandbox | Built-in bilingual streaming harness for instant UI exploration. |

Local daemon checks also surface already-running compatible local services (such as Ollama `:11434`, OpenClaw gateway, Codex app-server, and local Antigravity daemon when installed) strictly over loopback checks (`assertLoopbackUrl`).

## 2. Desktop & Web AI App Auto-Discovery

Modern workflows mix terminal coding harnesses with desktop and web AI applications. `server/discovery/apps.mjs` automatically detects installed desktop apps across macOS, Windows, and Linux, pairs them with web app metadata, and surfaces them in the Discovery & Launchpad views.

| App (`id`) | Kind | Connector Type | Capabilities |
| --- | --- | --- | --- |
| **Muse** (`muse`) | `web` | `launcher` | Safe web launch (`https://muse.ai`), desktop presence check, and one-tap context handoff. |
| **Gemini** (`gemini`) | `hybrid` | `official-api` | Desktop presence detection, web launch (`https://gemini.google.com/app`), context handoff, and official CLI/API harness support. |
| **Claude Desktop** (`claude-desktop`) | `hybrid` | `launcher` | Cross-platform desktop detection, web launch (`https://claude.ai`), `claude://` deep link, context handoff, and MCP compatibility. |
| **ChatGPT** (`chatgpt`) | `hybrid` | `launcher` | Desktop install check, web launch (`https://chatgpt.com`), `chatgpt://` deep link, and structured context handoff. |
| **Cursor** (`cursor`) | `desktop` | `launcher` | Cursor IDE detection, `cursor://` deep link, MCP compatibility, and workspace context handoff. |
| **Ollama** (`ollama-app`) | `hybrid` | `official-api` | Local desktop & loopback daemon (`http://127.0.0.1:11434`) detection with `ollama://` deep link. |

### Safe One-Tap Context Handoff

From any active session or the Discovery view, you can hand off curated context (task summary, relevant snippets, workspace path) into Muse, Gemini, Claude Desktop, ChatGPT, Cursor, or any custom connector via clipboard/deep-link handoff or official API/MCP/webhook connectors. Harness Hub performs zero browser cookie scraping, zero private database parsing, and zero UI automation hijacking.

### Custom Desktop & Web App Connectors

Add internal tools, self-hosted Open WebUI instances, MCP gateways, or team AI apps right from the UI or via API.

```bash
# Add or update a custom app connector
curl -X POST http://127.0.0.1:18788/api/discovery/apps \
  -H "Content-Type: application/json" \
  -d '{
    "id": "team-webui",
    "name": "Local AI Studio",
    "kind": "web",
    "webUrl": "http://127.0.0.1:3000",
    "connectorType": "launcher",
    "description": {
      "en": "Self-hosted local model playground",
      "zh": "本地自托管模型工作台"
    },
    "capabilities": ["chat", "handoff"]
  }'

# Remove a custom app connector
curl -X DELETE http://127.0.0.1:18788/api/discovery/apps/team-webui
```

## 3. Zero-Ceremony LAN Node Auto-Discovery (`--mode node`)

Each machine on your trusted LAN already has its own harnesses signed in and running natively (for example, Claude Code or Codex on a Windows GPU desktop, Ollama on a Linux server, and OpenClaw on a macOS workstation). Running Harness Hub in `--mode node` brings every LAN machine into one unified Hub immediately.

### How It Works

```mermaid
sequenceDiagram
  participant Node as LAN Machine (--mode node)
  participant mDNS as UDP Multicast mDNS<br/>224.0.0.251:5353
  participant Hub as Primary Harness Hub

  Node->>mDNS: Announce _harness-hub._tcp.local<br/>(nodeId, name, os, port, harnesses, apps)
  Hub->>mDNS: Browse _harness-hub._tcp.local
  mDNS-->>Hub: Peer service record resolved
  Hub->>Node: GET /api/discovery/beacon
  Node-->>Hub: { nodeId, name, mode: "node", proto: 1, harnesses, apps }
  Note over Hub,Node: Automatically connected & ready in Hub UI
  Hub->>Node: GET /api/node/sessions & GET /api/node/events (SSE)
  Hub->>Node: POST /api/node/sessions/:harness/send
  Node-->>Hub: Live streaming turn events
```

### Starting a LAN Node (Windows, macOS, Linux)

On any secondary machine on your LAN:

```bash
# Linux / macOS
node bin/harness-hub.mjs start --mode node --name "linux-gpu-box"

# Windows PowerShell
node bin\harness-hub.mjs start --mode node --name "windows-workstation"
```

- The node binds on the LAN interface (default port `18788`), scans its local harnesses and apps, and announces `_harness-hub._tcp.local` via pure-Node `node:dgram` UDP multicast.
- Your primary Hub detects the node automatically and lists its remote harnesses directly in the Discovery view and Launchpad as **connected and ready**.
- Zero SSH setup, zero remote shell scripts, and zero manual handshake steps are required on a trusted LAN.
- To auto-start a Windows node or Hub at user logon, see [deploy/harness-hub-task.ps1.example](../deploy/harness-hub-task.ps1.example) (`Register-ScheduledTask`).

### Networks Where Multicast Is Blocked (`--no-mdns` & Manual Node URL)

Some corporate Wi-Fi networks, isolated VLANs, or Docker bridge networks filter UDP multicast (`224.0.0.251:5353`). Harness Hub falls back gracefully:

1. Start with `--no-mdns` (or `HARNESS_HUB_MDNS=0`) if you want to skip multicast completely.
2. In the Hub UI Discovery view, click **+ Add LAN Node URL** and enter the node URL (for example `http://workstation.local:18788` or `http://198.51.100.20:18788`), or call the API directly:

```bash
curl -X POST http://127.0.0.1:18788/api/discovery/nodes/manual \
  -H "Content-Type: application/json" \
  -d '{
    "url": "http://198.51.100.20:18788",
    "name": "windows-workstation"
  }'
```

To remove a node later:

```bash
curl -X DELETE http://127.0.0.1:18788/api/discovery/nodes/<nodeId>
```

### Optional `HARNESS_HUB_NODE_TOKEN` for Stricter Environments

On shared office LANs or multi-user subnets where you want explicit shared-secret verification between Hub and Node:

1. Start the LAN node with `HARNESS_HUB_NODE_TOKEN`:

```bash
# Linux / macOS
HARNESS_HUB_NODE_TOKEN="replace-with-strong-random-secret" \
  node bin/harness-hub.mjs start --mode node --name "office-build-box"
```

```powershell
# Windows PowerShell
$env:HARNESS_HUB_NODE_TOKEN="replace-with-strong-random-secret"
node bin/harness-hub.mjs start --mode node --name "office-build-box"
```

2. Configure the same token on your Hub (via `HARNESS_HUB_NODE_TOKEN` in environment/config, or per-node inside the **+ Add LAN Node URL** dialog / `POST /api/discovery/nodes/manual` `token` field).
3. The node verifies `Authorization: Bearer <token>` on every `/api/node/*` request while keeping `GET /healthz` and `GET /api/discovery/beacon` minimal and non-sensitive.

## 4. Mobile & Tablet LAN Onboarding (`--lan` + QR Code)

To use your primary Hub from iPhone, iPad, or another laptop on your LAN:

```bash
node bin/harness-hub.mjs start --lan
```

- Automatically binds `0.0.0.0:18788` and enforces salted `scrypt` login.
- Prints all detected non-loopback LAN URLs alongside a scannable **ASCII QR code** in the terminal.
- Inside the web UI, open **Discovery** to display the crisp SVG QR code (`GET /api/discovery/qr`) for adding additional phones or tablets.

## 5. Firewall & Network Notes

- **TCP `18788`** (or your custom `--port`) — Required between Hub and LAN nodes, and between mobile devices and a `--lan` Hub.
- **UDP `5353`** (multicast `224.0.0.251`) — Optional for automatic mDNS discovery. If blocked, use manual node URLs.
- **Docker on Linux** — Bridge networking isolates multicast traffic. Use `network_mode: host` for mDNS auto-discovery inside Docker on Linux, or connect peers via manual URLs.
- **Access Outside Your LAN** — Place Harness Hub behind a TLS-terminating reverse proxy (see [deploy/nginx.conf.template](../deploy/nginx.conf.template)) or connect over a private overlay VPN such as Tailscale or WireGuard.
