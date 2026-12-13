# Security Model & Non-Goals

**[English](SECURITY.md)** | **[简体中文](SECURITY.zh-CN.md)** · [Back to README](../README.md)

---

Harness Hub is built for local and trusted-LAN AI engineering workflows with safe defaults, strict path confinement, and transparent operational boundaries.

## 1. Network & Authentication Boundaries

### Default Loopback Mode (`127.0.0.1:18788`)

- Starting `harness-hub` without `--lan` binds exclusively to `127.0.0.1`, keeping the workbench unreachable from external interfaces.
- You can still enable login locally at any time by setting `HARNESS_HUB_AUTH_REQUIRED=1` or running `node bin/harness-hub.mjs init`.

### LAN Hub Mode (`--lan` or Non-Loopback `--host`)

- Binding any non-loopback address automatically enables `authRequired: true`.
- Passwords are stored as salted `scrypt` hashes in `<dataDir>/auth.json` with `0o600` permissions. Plaintext `HARNESS_HUB_PASSWORD` is used only to bootstrap the hashed credential file.
- Successful `POST /api/auth/login` issues a random session token stored in an `HttpOnly`, `SameSite=Lax` cookie. `POST /api/auth/logout` revokes the token server-side and clears the cookie.
- State-mutating `/api/*` requests verify same-origin `Origin` / `Referer` headers to prevent cross-site request forgery.
- When running behind a TLS reverse proxy, set `HARNESS_HUB_TRUST_PROXY=1` and `HARNESS_HUB_COOKIE_SECURE=1` (or leave `auto` with `X-Forwarded-Proto: https`).

### Trusted-LAN Node Mode (`--mode node`)

- `--mode node` assumes a trusted private LAN where each workstation's harnesses are already authenticated locally.
- The public discovery beacon (`GET /api/discovery/beacon`) and mDNS TXT record advertise only minimal non-sensitive metadata (`nodeId`, `name`, `mode`, `proto`, and harness/app names) with zero credentials, file paths, or session contents.
- On shared office networks or stricter subnets, configure `HARNESS_HUB_NODE_TOKEN` on the node and matching Hub config/manual-node entry. When set, every `/api/node/*` request requires a valid `Authorization: Bearer <token>` header verified with constant-time comparison.

## 2. Defense-in-Depth Primitives (`server/lib/security.mjs`)

| Guard | Protection |
| --- | --- |
| `safeSessionId(id)` | Rejects path traversal (`..`, slashes, null bytes) and malformed session identifiers across all adapters and routes. |
| `assertPathUnderRoots(targetPath, roots)` | Resolves symbolic links via `realpath` before authorizing workspace Git diffs, `@` file mentions, or skill symlinks. |
| `assertLoopbackUrl(urlStr)` | Restricts local daemon and loopback service probes strictly to loopback hosts, preventing SSRF. |
| `sanitizeChildEnv(extra)` | Constructs a clean environment before spawning local harness CLIs so unrelated secrets do not leak to child processes. |
| `scrubSecrets(text)` | Redacts bearer tokens, API keys, private key headers, and credential strings before persisting Unified Memory events or returning sanitized logs. |
| `isSensitiveFilename(name)` | Excludes `.env*`, private key files, credential stores, and token files from file-mention autocomplete and workspace browsing. |

## 3. Safe Adapter & Workspace Defaults

- **Sandboxed Execution by Default** — Every coding harness adapter starts in a restricted sandbox mode (such as `workspace-write`, `on-request`, or explicit approval defaults). Any interactive tool approval or user question is routed to the **Pending Interactions** dock (`/api/interactions`) rather than silently auto-approved in the background.
- **Scoped Skill Symlinking** — Multi-root skill governance (`POST /api/skills/:folder/link`) refuses to overwrite diverged skill copies, verifies `linkable: true` and realpath root containment, and requires an explicit `confirm: true` parameter.
- **Frontend Content Security** — The web UI renders Markdown safely without executing embedded scripts, ships zero external CDN dependencies, and serves restrictive HTTP security headers.

## 4. Explicit Non-Goals

To keep the attack surface minimal and maintainable, Harness Hub intentionally excludes the following capabilities:

- **Zero Unofficial API Reverse Proxies** — Harness Hub does not bundle or depend on unofficial API reverse proxies, credential-forwarding shims, or subscription-sharing relays. It communicates strictly with official CLIs, official APIs, and local OpenAI-compatible runtimes (such as Ollama).
- **Zero Browser or Private Database Scraping** — Harness Hub does not read browser cookie or history databases, parse undocumented private desktop app caches, inject JavaScript into logged-in third-party web tabs, or hijack system clipboards via UI automation.
- **Zero Arbitrary Remote SSH Execution** — Cross-machine orchestration uses the scoped `--mode node` HTTP + SSE protocol rather than piping dynamic scripts or arbitrary commands over SSH.
- **Zero Unattended Unrestricted Defaults** — Adapters do not default to permissive bypass flags or background auto-approval loops.
- **No Direct Public-Internet Exposure Without TLS** — Harness Hub speaks plaintext HTTP natively for local and LAN efficiency. For remote access outside a private LAN, always place it behind a TLS-terminating reverse proxy (see [deploy/nginx.conf.template](../deploy/nginx.conf.template)) or access it over a private VPN (such as WireGuard or Tailscale).

## 5. Deployment Hardening Checklist

1. Keep the default `127.0.0.1` bind unless LAN access is actively needed.
2. Run `node bin/harness-hub.mjs init` and choose a strong password before enabling `--lan`.
3. Set `HARNESS_HUB_NODE_TOKEN` on `--mode node` machines whenever operating on a shared office or multi-tenant network.
4. Restrict `HARNESS_HUB_WORKSPACES` explicitly to the project directories you want exposed for Git diffs and `@` mentions.
5. Run containers as a non-root user with `read_only: true` and `cap_drop: [ALL]` (configured out of the box in [deploy/docker-compose.yaml](../deploy/docker-compose.yaml)).
6. Terminate TLS at Nginx/Caddy (with `HARNESS_HUB_TRUST_PROXY=1` and `HARNESS_HUB_COOKIE_SECURE=1`) or use an encrypted VPN tunnel for remote access.

## 6. Reporting Security Issues

If you discover a security vulnerability, avoid opening a public issue with exploit details. Report it privately to the repository maintainers with reproduction steps, affected version, and suggested impact so a fix can be coordinated promptly.
