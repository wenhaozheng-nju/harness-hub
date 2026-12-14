# Unified Cross-Harness Memory (SIM v2)

**[English](UNIFIED-MEMORY.md)** | **[简体中文](UNIFIED-MEMORY.zh-CN.md)** · [Back to README](../README.md)

---

Modern AI engineering rarely happens inside a single tool. You may write code in **Codex**, refactor with **Claude Code**, triage in **Official GitHub Copilot CLI**, review with **Gemini**, or run automations with **OpenClaw**. Without shared memory, every harness repeats past mistakes and accumulates conflicting skill folders.

Harness Hub embeds a **pure-Node Unified Cross-Harness Memory engine (`sim.v2`)** with zero Python requirement, zero third-party dependencies, and zero preloaded personal data.

## Architecture Overview

```mermaid
flowchart LR
  subgraph Inputs["Mutations & Local Signals"]
    UI["Web UI Memory Console<br/>(/api/kb*, /api/skills*)"]
    CLI["bin/harness-memory.mjs"]
    Native["Local Native Probes (Read-Only)<br/>AGENTS.md / CLAUDE.md / GEMINI.md / Copilot"]
    Reflect["Bilingual Reflection Scanner<br/>.learnings + Generic Friction Patterns"]
  end

  subgraph Engine["Pure-Node SIM v2 Engine (server/memory/*)"]
    Lock["Exclusive Lockfile + Secret Scrubber<br/>(lock-io.mjs & schema.mjs)"]
    Log["Append-Only Event Log<br/>data/attempts.jsonl + data/problems.seed.json"]
    Views["Materialized JSON Views<br/>memory.json / skill-catalog.json / freshness.json"]
    Docs["Layered Markdown Docs<br/>CURRENT / INDEX / SIM / ROBUST / TRANSFER / STALE / SKILLS"]
    Search["Weighted Latin + CJK Search &<br/>CRSI Migration Review"]
    Skills["Multi-Root Skill Governance<br/>Dual SHA-256 + LCS Diff + Opt-In Symlink"]
  end

  UI & CLI --> Lock
  Lock --> Log
  Log --> Views
  Views --> Docs
  Views --> Search
  Native & Reflect --> UI
  Skills --> Docs
  Docs -->|"Routine Fast Read (CURRENT.md)"| Harnesses["Any AI Coding Harness"]
```

## Zero-Privacy Clean Initialization

Unified Memory ships completely empty by default so no personal paths, rules, or historical entries ever enter your repository.

```bash
# Initialize inside Harness Hub (defaults to ~/.harness-hub/memory or workspace .harness-memory)
node bin/harness-hub.mjs init

# Or initialize with 3 generic engineering starter examples
node bin/harness-hub.mjs init --with-examples

# Or use the standalone memory CLI directly
node bin/harness-memory.mjs init --with-examples
```

Memory directory resolution order (`server/memory/config.mjs`):

1. Explicit `--memory-dir` / `memoryDir` option.
2. `HARNESS_HUB_MEMORY_DIR`, `HARNESS_MEMORY_DIR`, or `HARNESS_KB_DIR` environment variable.
3. Existing `.harness-memory/` inside the current working directory or configured workspaces.
4. Unified user data directory `<home>/.harness-hub/memory` (`~/.harness-hub/memory`) across macOS, Linux, and Windows — with automatic discovery of a pre-existing `%LOCALAPPDATA%\harness-hub\memory` on Windows (or `$XDG_DATA_HOME/harness-hub/memory` on Linux/POSIX) when `<home>/.harness-hub/memory` does not yet exist.

### Starter Files Created

- `memory.config.json` — Editable configuration for language (`en` / `zh`), tracked harnesses, permanent guardrails, optional `domainCwdPatterns`, `skillRoots`, `customSecretPatterns`, and `frictionPatterns`.
- `data/problems.seed.json` — Baseline `sim.v2` seed (empty by default, or 3 generic engineering seeds with `--with-examples`: `atomic-json-state-writes`, `ci-timeout-recalibration`, and `preserve-diverged-skill-variants`).
- `data/attempts.jsonl` — Append-only event stream (`attempt`, `verify`, `alias`).
- `data/memory.json`, `data/skill-catalog.json`, `data/freshness.json` — Atomic materialized views rebuilt automatically on every write.
- Layered Markdown documents: `CURRENT.md`, `INDEX.md`, `SIM.md`, `ROBUST.md`, `TRANSFER.md`, `STALE.md`, `SKILLS.md`.

## Layered Document Model

Inspired by Self-Improvement Memory (SIM), Harness Hub separates low-token routine reads from deep optimization history:

| Document | Audience & Cadence | Contents |
| --- | --- | --- |
| `CURRENT.md` | Routine tasks (read first) | Concise active guardrails and current environment summary. Keeps context lean. |
| `INDEX.md` | Debugging & lookup | Compact routing table of all problems, guardrails, merged aliases, and skill status counts. |
| `SIM.md` | Deep analysis & audits | Complete empirical evolution chains: rationale, predicted targets, observed status, evidence, verification matrix, and transfer rules. |
| `ROBUST.md` | Maintenance methodology | Deduplication rules, verification workflow, and regression prevention discipline. |
| `TRANSFER.md` | Cross-harness reuse | Guidelines for `direct`, `recalibrate`, `extend`, and `setting-specific` transfer modes. |
| `STALE.md` | Hygiene | Quarantined superseded or obsolete entries kept out of active routing. |
| `SKILLS.md` | Cross-harness skill sync | Multi-root skill catalog highlighting identical copies, diverged copies, and unlinked physical duplicates. |

## Empirical Lifecycle (Attempt, Verify, Alias)

Every recorded lesson follows an auditable, append-only evolution model:

- **Entry kinds** — `problem` or `guardrail`.
- **Actions** — `add`, `retain`, `revise`, `replace`, `remove`.
- **Artifact kinds** — `skill`, `rule`, `memory`, `script`, `paper`, `catalog`.
- **Observed statuses** — `unmeasured`, `confirmed`, `partial`, `regressed`, `paper-only`.
- **Install states** — `active`, `superseded`, `reverted`, `reference`.
- **Transfer modes** — `direct`, `recalibrate`, `extend`, `setting-specific`.

Instead of overwriting historical records, follow-up verification appends a `verify` event to `data/attempts.jsonl` that updates `verified_on` / `tested_on` harness matrices and archives verification history. Duplicate problem slugs are merged cleanly through `alias` events. All writes hold an exclusive lockfile, scrub secrets via `scrubSecrets`, and commit via temporary file + `fsync` + atomic rename.

## Weighted Search & CRSI Migration Review

- **Latin + CJK Bigram Scoring** — `GET /api/kb/query?q=...` ranks results across titles, domains, rationales, evidence, and aliases with full support for both English tokens and Chinese CJK bigrams.
- **CRSI Migration Review** — Passing `forHarness=<harness>` and/or `forModel=<model>` evaluates every matching entry's `transfer_mode`, `recheck_on` triggers, and `verified_on` matrix to flag guidance that needs recalibration, extension, or fresh verification on the target harness/model.

## Multi-Root Skill Governance Matrix

AI coding harnesses often store skills in separate roots:

- `~/.agents/skills` (shared)
- `~/.codex/skills`
- `~/.claude/skills`
- `~/.copilot/skills`
- `~/.gemini/skills` & `~/.gemini/config/skills`
- `~/.openclaw/workspace/skills` (marked `linkable: false` by default)
- Workspace-local `.agents/skills` and `.claude/skills` when present

For each skill folder, `server/memory/skills.mjs` computes **dual SHA-256 hashes** (one for `SKILL.md` and one for the full directory tree, normalizing CRLF line endings and UTF-8 BOM on text files so cross-platform Git checkouts do not report false divergence), flags identical copies, physical duplicates, and diverged variants, renders an **inline LCS unified diff** (`GET /api/skills/:folder`), and supports **opt-in symlink unification** (`POST /api/skills/:folder/link`):

- Refuses to overwrite diverged copies blindly.
- Enforces realpath root containment (`assertPathUnderRoots`) and `linkable: true`.
- Requires an explicit `confirm: true` flag from the caller (creating NTFS directory junctions on Windows without requiring Administrator privileges, with automatic recursive copy fallback if junctions are unsupported by the volume).

## Strictly Local Native Probes & Reflection Scanner

- **Read-Only Native Memory Probes (`server/memory/native-probes.mjs`)** — Inspects local harness instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, Copilot instructions, and local memory roots) strictly read-only on the local machine. Never modifies native files and never reaches out over SSH.
- **Bilingual Reflection Scanner (`server/memory/reflection.mjs`)** — Incrementally scans local `.learnings/*.md` notes and generic EN/ZH workflow friction patterns (`POST /api/kb/scan`) to surface candidate lessons ready to promote into `attempts.jsonl`.

## API & CLI Quick Reference

### HTTP Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/kb?search=&domain=&kind=&harness=&unresolvedOnly=0` | Overview, KPI stats, entries, aliases, freshness, native probes, and docs. |
| `GET /api/kb/doc/:name` | Read a rendered Markdown document (`CURRENT.md`, `INDEX.md`, `SIM.md`, etc.). |
| `GET /api/kb/query?q=&domain=&forHarness=&forModel=` | Weighted Latin + CJK search and optional CRSI migration review. |
| `POST /api/kb/attempts` | Append a scrubbed `attempt` event and atomically rebuild views. |
| `POST /api/kb/attempts/:id/verify` | Append observed verification evidence and update `verified_on` matrix. |
| `POST /api/kb/aliases` | Merge a duplicate problem ID into a canonical ID. |
| `POST /api/kb/refresh` | Trigger an atomic rebuild of JSON views and Markdown docs. |
| `POST /api/kb/scan` | Run the local bilingual incremental reflection scanner. |
| `GET /api/skills` & `GET /api/skills/:folder` | Inspect the multi-root Skill Governance Matrix and LCS unified diffs. |
| `POST /api/skills/:folder/link` | Opt-in symlink unification (requires `{ targetRoot, confirm: true }`). |

### CLI Usage (`bin/harness-memory.mjs`)

```bash
# Initialize clean memory directory (optional generic engineering examples)
node bin/harness-memory.mjs init --with-examples

# Rebuild materialized JSON views and Markdown docs
node bin/harness-memory.mjs build

# Query across problems & guardrails (with optional harness/model migration review)
node bin/harness-memory.mjs query --q "timeout" --for-harness claude-code

# Inspect multi-root skills status or run a local reflection scan
node bin/harness-memory.mjs skills
node bin/harness-memory.mjs scan
```
