# Memory Journal MCP Server

<!-- mcp-name: io.github.neverinfamous/memory-journal-mcp -->

[![npm](https://img.shields.io/npm/v/memory-journal-mcp)](https://www.npmjs.com/package/memory-journal-mcp) [![Docker Pulls](https://img.shields.io/docker/pulls/writenotenow/memory-journal-mcp)](https://hub.docker.com/r/writenotenow/memory-journal-mcp) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-Published-green)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.neverinfamous/memory-journal-mcp) [![GitHub Stars](https://img.shields.io/github/stars/neverinfamous/memory-journal-mcp?style=social)](https://github.com/neverinfamous/memory-journal-mcp)
![Coverage](https://img.shields.io/badge/Coverage-89.2%25-green.svg) ![E2E](https://img.shields.io/badge/E2E-561%20passing%20%C2%B7%200%20skipped-blue.svg) [![CI](https://github.com/neverinfamous/memory-journal-mcp/actions/workflows/gatekeeper.yml/badge.svg)](https://github.com/neverinfamous/memory-journal-mcp/actions/workflows/gatekeeper.yml)

**[📚 Full Documentation (Wiki)](https://github.com/neverinfamous/memory-journal-mcp/wiki)** • **[Changelog](./CHANGELOG.md)** • **[Security](./SECURITY.md)** • **[Release Article](https://adamic.tech/articles/memory-journal-mcp-server)**

> [!TIP]
> **Your own private, encrypted SQLite project memory — portable across every AI client.** Switch seamlessly between Claude, Cursor, Copilot, Antigravity, and any MCP-compatible agent without vendor lock-in or rebuilding history by hand. Recall past decisions, load adaptive session briefings, and hand work off through GitHub.

**🚀 Quick Deploy:**

- **[npm Package](https://www.npmjs.com/package/memory-journal-mcp)** - `npm install -g memory-journal-mcp` (or `pnpm add -g memory-journal-mcp`)
- **[Docker Hub](https://hub.docker.com/r/writenotenow/memory-journal-mcp)** - Alpine-based with full semantic search

---

**Why Memory Journal MCP?**
- **Encrypted SQLite + Multi-Tenancy:** SQLCipher encryption at rest (`MJ_DB_ENCRYPTION_KEY`) and isolated `(workspace_id, project_number)` journals.
- **Sandboxed Code Mode:** Execute multi-step `mj.*` scripts inside pre-warmed `worker_threads` + VM sandboxes to cut round-trips and token usage.
- **Adaptive Briefings + Live Repo Maps:** Zero-waste `memory://briefing/{+repo}` context, `memory://repo-map/{+repo}` file trees, and Git/CI drift awareness.
- **Hybrid Search + Knowledge Graphs:** 4-stage FTS5/trigram cascade, anchor-enriched `sqlite-vec` embeddings, and peer-trust-weighted causal relationships.
- **Audit-Driven Trust + OAuth 2.1:** Git-anchored `audit_runs` scoring (`0.00–1.00`), 6-scope OAuth 2.1 with DNS-pinned JWKS, and Streamable HTTP/SSE/stdio.

---

## 🚀 Quick Start & Deployment

_Note: Configuration is resolved using strict precedence: `CLI flags > Environment Variables > Config File > Defaults` (see [`memory-journal-config-example.json`](./memory-journal-config-example.json), [`examples/configs/memory-journal.config.yaml`](./examples/configs/memory-journal.config.yaml), [`mcp-config-example.json`](./mcp-config-example.json), and [`examples/`](./examples/README.md))._

> [!NOTE]
> **Debugging configuration:** Run `memory-journal-mcp --dump-config` (or pass `--dump-config` as an arg) to print the fully resolved configuration payload with automatically redacted secrets. This is the primary method for diagnosing overriding issues.

### Configure Basics Quickly

> [!TIP]
> **One-Command Client Onboarding:** Run `npx -y memory-journal-mcp init --agent <client> --register-project` (`antigravity`, `claude-code`, `cursor`, `codex`, `vscode`, `copilot`, `gemini`, or `generic`) to merge a platform-aware MCP server entry (with automatic `.bak` backup on `--force` and `--dry-run` preview) or paste the agent-driven prompt from [`docs/setup-prompt.md`](./docs/setup-prompt.md).
>
> `npx memory-journal-mcp project create <name> --path <repo-path> [--number <project-number>]` writes `projectRegistry` to `memory-journal.config.json` (default `~/.gemini/config/memory-journal.config.json`, or `MEMORY_JOURNAL_CONFIG`). It does not edit the `PROJECT_REGISTRY` environment variable. A `PROJECT_REGISTRY` value in the MCP client overrides the file. Leave `PROJECT_REGISTRY` unset so the server loads that file.

```json
{
  "mcpServers": {
    "memory-journal-mcp": {
      "command": "memory-journal-mcp",
      "env": {
        "GITHUB_TOKEN": "ghp_your_token_here",
        "PROJECT_REGISTRY": "{\"my-repo\":{\"path\":\"/path/to/your/git/repo\",\"project_number\":1}}",
        "ALLOWED_IO_ROOTS": "/path/to/your/git/repo"
      }
    }
  }
}
```

### Power Up with Advanced Configuration

Showcasing the full power of the server, including Multi-Project Routing, Team Collaboration, Copilot awareness, and Context Injections.

```json
{
  "mcpServers": {
    "memory-journal-mcp": {
      "command": "memory-journal-mcp",
      "args": ["--tool-filter", "codemode"],
      "env": {
        "DB_PATH": "/path/to/your/memory_journal.db",
        "TEAM_DB_PATH": "/path/to/shared/team.db",
        "GITHUB_TOKEN": "ghp_your_token_here",
        "PROJECT_REGISTRY": "{\"my-repo\":{\"path\":\"/path/to/repo\",\"project_number\":1},\"other-repo\":{\"path\":\"/path/to/other\",\"project_number\":5}}",
        "ALLOWED_IO_ROOTS": "/path/to/repo,/path/to/other,/path/to/your/skills",
        "AUTO_REBUILD_INDEX": "true",
        "CODEMODE_INTERNAL_FULL_ACCESS": "true",
        "BRIEFING_ENTRY_COUNT": "3",
        "BRIEFING_SUMMARY_COUNT": "1",
        "BRIEFING_INCLUDE_TEAM": "true",
        "BRIEFING_ISSUE_COUNT": "3",
        "BRIEFING_PR_COUNT": "3",
        "BRIEFING_PR_STATUS": "true",
        "BRIEFING_WORKFLOW_COUNT": "3",
        "BRIEFING_WORKFLOW_STATUS": "true",
        "BRIEFING_COPILOT_REVIEWS": "true",
        "RULES_FILE_PATH": "/path/to/your/RULES.md",
        "SKILLS_DIR_PATH": "/path/to/your/skills",
        "MEMORY_JOURNAL_WORKFLOW_SUMMARY": "/deploy: prod deployment | /audit: security scan",
        "AUDIT_LOG_PATH": "/path/to/your/mcp-audit.jsonl",
        "TEAM_AUTHOR": "your_username"
      }
    }
  }
}
```

> [!TIP]
> Optimize your context window! **Journal entries** (`BRIEFING_ENTRY_COUNT`) should complement Git commits — capture the *why*, rejected alternatives, invariants, and open risks rather than restating commit diffs. **Session summaries** (`BRIEFING_SUMMARY_COUNT`) surface high-level retrospectives across AI sessions.

### 📋 Customizing the Session Briefing

The `memory://briefing` resource is **dynamically assembled** at each session start with **zero-waste suppression** (any setting set to `0` or `false` skips both its rendered output and its underlying GitHub API, SQLite, or `git` work). By default, it automatically surfaces:

- **Repository & Tracking:** Active branch (with ahead/behind sync indicators when non-zero), CI workflow status, local dirty tree status with anchored-decision overlap (`Dirty (XM, YU) · touches #id`, 0 queries on clean trees), open issues/PRs, active branch PR, Copilot reviews, and milestones.
- **Journal, Assurance & Graph:** Recent personal entries (prioritizing non-`commit-narrative` entries when `Git History` is enabled), optional team entries, session summaries, `Assurance` audit-driven dynamic trust (`0.25` baseline up to `1.00`, `N/4 Big4`, `audit_profile` coverage, and drifted-file counts), 14-day knowledge graph pivots (node degrees, non-`commit-narrative` active threads, unresolved `Blocked:` edges, 14-day `Decision conflicts:`, 14-day `Stale anchors:` with semantic commit filtering, superseded-entry exclusion, and review-baseline clearing, commit→entry links, linkage rate), and recent git commits with `History-Impact` trailer velocity.
- **Config & Insights:** Actionable config alerts only (read-only mode, missing team/GitHub config when enabled, I/O roots — omitted completely when empty), repo stats/traffic, analytics digest, optional health/deprecation alerts, and transient `Vector Maintenance` alerts (stale v1 vector indexes; auto-cleared after v2 upgrade).

You control exactly what additional content your agent sees across three dimensions:

| Dimension             | Variables                                                                                                                                                                        | What It Controls                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Focus**             | `MEMORY_JOURNAL_MCP_TOOL_FILTER` (CLI: `--tool-filter`, config: `"toolFilter"`)                                                                                                  | Control tool exposure: `full` (default), `starter`, `essential`, `readonly`, `codemode` |
| **Journal Content**   | `BRIEFING_ENTRY_COUNT`, `BRIEFING_SUMMARY_COUNT`, `BRIEFING_COMMIT_COUNT`, `BRIEFING_IMPORTANCE_THRESHOLD`, `BRIEFING_INCLUDE_TEAM`, `BRIEFING_GRAPH`, `BRIEFING_INSIGHTS`       | How many recent entries, session summaries, commits, whether team entries, graph pivots, and the Insights row appear |
| **GitHub Enrichment** | `BRIEFING_ISSUE_COUNT`, `BRIEFING_PR_COUNT`, `BRIEFING_PR_STATUS`, `BRIEFING_MILESTONE_COUNT`, `BRIEFING_WORKFLOW_COUNT`, `BRIEFING_WORKFLOW_STATUS`, `BRIEFING_COPILOT_REVIEWS` | Issues, PRs, milestones, CI runs, and Copilot review state surfaced in the briefing     |

**Context Injections:** Set `RULES_FILE_PATH` and `SKILLS_DIR_PATH` to surface user rules and agent skills as companion resources (`memory://rules`, `memory://skills`) alongside the briefing.

**Repo Targeting:** In multi-repo setups, agents read `memory://briefing/{+repo}` to get a briefing scoped to a specific repository registered in `PROJECT_REGISTRY`.

<details>
<summary><strong>Briefing Presets (click to expand)</strong></summary>

**Minimal (fast sessions)** — Reduce briefing to bare essentials for quick interactions:

```json
{
  "BRIEFING_ENTRY_COUNT": "1",
  "BRIEFING_SUMMARY_COUNT": "0",
  "MEMORY_JOURNAL_MCP_TOOL_FILTER": "essential"
}
```

**Full Context (onboarding agents)** — Maximize context for agents unfamiliar with the project:

```json
{
  "BRIEFING_ENTRY_COUNT": "5",
  "BRIEFING_SUMMARY_COUNT": "3",
  "BRIEFING_INCLUDE_TEAM": "true",
  "BRIEFING_ISSUE_COUNT": "5",
  "BRIEFING_PR_COUNT": "3",
  "BRIEFING_PR_STATUS": "true",
  "BRIEFING_COPILOT_REVIEWS": "true",
  "MEMORY_JOURNAL_MCP_TOOL_FILTER": "full"
}
```

**DevOps-Heavy** — Emphasize CI/CD and GitHub state for infrastructure workflows:

```json
{
  "BRIEFING_WORKFLOW_COUNT": "5",
  "BRIEFING_WORKFLOW_STATUS": "true",
  "BRIEFING_ISSUE_COUNT": "3",
  "BRIEFING_PR_COUNT": "3",
  "BRIEFING_PR_STATUS": "true",
  "BRIEFING_COPILOT_REVIEWS": "true"
}
```

</details>

**[Session Briefings guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Session-Briefings)** • **[Repo Maps guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Repo-Maps)** • **[Audit-Driven Trust guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Audit-Driven-Trust)** • **[Full customization & presets →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Configuration#session-briefing-customization)**

**Variants** (modify the config above):

| Variant                 | Change                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Minimal (no GitHub)** | Remove the `env` block entirely                                                                                                                                                                                                                                     |
| **npx (no install)**    | Replace `"command"` with `"npx"` and add `"args": ["-y", "memory-journal-mcp"]`                                                                                                                                                                                     |
| **From source**         | Replace `"command"` with `"node"` and add `"args": ["dist/cli.js"]`                                                                                                                                                                                                 |
| **Code Mode minimal**   | Add `"args": ["--tool-filter", "codemode", "--codemode-internal-full-access"]` (`mj_execute_code` + `update_configuration`, all `mj.*` capabilities)                                                                                                                |
| **Docker**              | Replace `"command"` with `"docker"` and add `"args": ["run", "-i", "--rm", "-v", "./data:/app/data", "-e", "GITHUB_TOKEN", "-e", "PROJECT_REGISTRY", "-e", "ALLOWED_IO_ROOTS", "writenotenow/memory-journal-mcp:latest"]` (forward any `"env"` keys via `-e <VAR>`) |
| **Team collaboration**  | Add `"TEAM_DB_PATH": "./team.db"` to `env`                                                                                                                                                                                                                          |

Restart your MCP client and start journaling!

### Connect Remotely with HTTP/SSE Transport

> [!IMPORTANT]
> Stdio and HTTP/SSE transports follow distinct security postures (HTTP enforces three fail-closed startup guards):
>
> - **Stdio (Default):** Runs implicitly within the secure boundaries of your local IDE or command-line environment. No explicit authentication is required because the execution context is already trusted (`ALLOWED_IO_ROOTS` defaults to fail-closed `[]` unless configured).
> - **HTTP/SSE (`--transport http`):** Exposes the server over a network socket and enforces **three fail-closed startup guards**:
>   1. **Mandatory Filesystem Boundary (`ALLOWED_IO_ROOTS` / `--allowed-io-roots`):** Always required in HTTP mode so filesystem boundaries are explicitly declared.
>   2. **Mandatory Public Authentication:** By default, HTTP binds ONLY to `localhost` and blocks wildcard CORS to prevent unauthorized access and CSRF attacks. Binding to a non-loopback address (`--server-host 0.0.0.0`) requires explicit authentication (`MCP_AUTH_TOKEN` / `--auth-token` or `--oauth-enabled`).
>   3. **Mandatory Public Origin for Non-Loopback OAuth (`PUBLIC_ORIGIN` / `--public-origin`):** When `--oauth-enabled` is bound to a non-loopback address, `--public-origin` (`PUBLIC_ORIGIN`) is strictly required so RFC 9728 Protected Resource Metadata cannot be spoofed via `Host` headers.

For remote access or web-based clients, run the server in HTTP mode:

```bash
memory-journal-mcp --transport http --port 3000 --allowed-io-roots /path/to/allowed/dir
```

To bind to all interfaces (required for containers), you MUST provide both `ALLOWED_IO_ROOTS` and an authentication token:

```bash
export MCP_AUTH_TOKEN="your_secure_random_token"
export MCP_AUTH_SCOPES="full" # Defaults to "read" if omitted
export ALLOWED_IO_ROOTS="/path/to/allowed/dir"
memory-journal-mcp --transport http --port 3000 --server-host 0.0.0.0
```

**Endpoints:**

| Endpoint                                    | Description                                                       | Mode                       |
| ------------------------------------------- | ----------------------------------------------------------------- | -------------------------- |
| `GET /`                                     | Server info and available endpoints                               | Both                       |
| `POST /mcp`                                 | JSON-RPC requests (initialize, tools/call, etc.)                  | Both                       |
| `GET /mcp`                                  | SSE stream for server-to-client notifications                     | Stateful                   |
| `DELETE /mcp`                               | Session termination (`204 No Content`)                            | Both                       |
| `GET / POST /sse`                           | Legacy SSE connection (MCP 2024-11-05) & JSON-RPC POST dispatch   | Stateful                   |
| `POST /messages`                            | Legacy SSE message endpoint                                       | Stateful                   |
| `GET /health`                               | Health check (`{ status, timestamp }`)                            | Both                       |
| `GET /metrics`                              | Prometheus metrics export (requires flag; Bearer token or OAuth `audit` scope when auth enabled) | Both                       |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 Protected Resource Metadata (requires `--oauth-enabled`) | Both                       |

**Session Management:** The server uses stateful sessions by default. Include the `mcp-session-id` header (returned from initialization) in subsequent requests.

- **OAuth 2.1** — RFC 9728/8414, JWT/JWKS, granular scopes (opt-in via `--oauth-enabled`)
- **Comprehensive Security Headers** — CSP, HSTS (opt-in), X-Frame-Options, and more
- **Rate Limiting** — 100 req/min per client IP (SHA-256 of client IP) · **CORS** — configurable multi-origin (exact-match) · **1MB body limit**
- **Server Timeouts** — Request (120s), keep-alive (65s), headers (66s) · **404 handler** · **Cross-protocol guard**
- **Build Provenance** · **SBOM** · **Supply Chain Attestations** · **Non-root execution**

**Example with curl:**

Initialize session (returns `mcp-session-id` header):

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'
```

List tools (with session):

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "mcp-session-id: YOUR_SESSION_ID" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

#### Stateless Mode (No-Session HTTP)

For container or load-balanced Node deployments without sticky sessions (requires a Node process with a local SQLite file; edge/serverless runtimes are not supported), use stateless mode:

```bash
memory-journal-mcp --transport http --port 3000 --stateless --allowed-io-roots /path/to/projects
```

| Mode                      | Progress Notifications | Legacy SSE | Horizontal Scaling |
| ------------------------- | ---------------------- | ---------- | ------------------ |
| Stateful (default)        | ✅ Yes                 | ✅ Yes     | ⚠️ Sticky sessions |
| Stateless (`--stateless`) | ✅ Yes (per-request SSE) | ❌ No      | ✅ Any instance    |

#### Maintenance, Auto-Prune & Scheduled Jobs

Startup auto-prune enforces two-stage data lifecycle hygiene automatically on boot (`0` = disabled), and one-shot `admin` CLI subcommands handle database maintenance (`backup`, `restore`, `vacuum`, `prune`, `audit`, `rebuild-index`, `repo-map`) without running a background scheduler inside the MCP server.

| CLI Command | Purpose |
| :--- | :--- |
| `init` | Configure MCP client JSON/TOML settings across 8 AI agents (`--agent <client>`, `--dry-run`, `--register-project`) |
| `serve` | Start the MCP server (`stdio` or `http` transport) |
| `project` | Manage projects in the global registry (`list`, `create`, `update`, `delete`) |
| `exec <file>` | Execute a Code Mode script locally without starting a server |
| `admin` | Database utilities (`backup`, `restore`, `vacuum`, `prune`, `audit`, `rebuild-index`, `repo-map`) |
| `entry` | Create or update journal entries (`create`, `update`) |
| `search` / `session` | Search journal entries or recent session summaries |
| `io` | Export/import entries (`export-json`, `export-markdown`, `import-markdown`, `import-external`) |
| `visualize` | Generate Mermaid relationship graph |
| `analytics` | Database statistics and cross-project insights (`stats`, `insights`) |
| `commit` | Stage files, enforce commit safety/trailers, and optionally record a journal entry |

> [!NOTE]
> For recurring automation across IDE sessions, use client-driven **[Nightly CMS Automations →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)** (`CMS-02` / `CMS-04`, plus optional host-side `CMS-11` friction triage) or OS-level scheduling (`cron`, Windows Task Scheduler) invoking `memory-journal-mcp admin <command>` or `mj_execute_code` tools directly.

```bash
memory-journal-mcp --archive-older-than-days 90 \
  --prune-older-than-days 5 --hard-delete-older-than-days 5 \
  --prune-importance-threshold 0.15

# One-shot maintenance commands (stdio or headless hosts)
memory-journal-mcp admin backup
memory-journal-mcp admin vacuum
memory-journal-mcp admin prune
memory-journal-mcp admin rebuild-index --all-workspaces   # add --team for shared team DB
```

| Flag                                   | Default | Description                                                                        |
| -------------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `--archive-older-than-days <days>`     | 0 (off) | Auto-archive low-importance entries older than N days on startup / prune           |
| `--prune-older-than-days <days>`       | 0 (off) | Auto soft-delete entries older than N days on startup / prune                      |
| `--hard-delete-older-than-days <days>` | 0 (off) | Permanently purge soft-deleted entries older than N days on startup / prune        |
| `--prune-importance-threshold <score>` | 0.15    | Threshold (`0.0`–`1.0`) below which entry importance scores (`0.0`–`2.07`) are eligible for archiving/pruning |
| `--prune-dry-run`                      | false   | Log auto-prune candidates without mutating entries                                 |
| `--prune-exclude-tags <tags>`          | —       | Comma-separated tags exempt from auto-prune (default: `[]` — only tags passed here are exempt; e.g., `architecture,important,keep,never-prune,reference,agent-friction,agent-friction-deferred` so open/deferred friction survives short retention windows; `is_archived = 1` skips re-archiving while soft-delete selects by age and importance) |

### Integrate Seamlessly with GitHub

The GitHub tools (`get_github_issues`, `get_github_prs`, etc.) auto-detect the repository from your git context when `PROJECT_REGISTRY` is configured or the MCP server is run inside a git repository (stdio only; HTTP/SSE suppresses server CWD git detection).

**Multi-Project Workflows**: `npx memory-journal-mcp project create <name> --path <repo-path> [--number <project-number>]` writes `projectRegistry` to `memory-journal.config.json` (default `~/.gemini/config/memory-journal.config.json`, or `MEMORY_JOURNAL_CONFIG`). It does not edit the `PROJECT_REGISTRY` environment variable. A `PROJECT_REGISTRY` value in the MCP client overrides the file. Leave `PROJECT_REGISTRY` unset so the server loads that file.

#### Dynamic Context Resolution & Auto-Detection

When executing GitHub tools (issues, PRs, context, etc.), the server resolves repository context in this order:

1. **Dynamic Project Routing**: If the agent passes a `repo` string that matches a key in your `PROJECT_REGISTRY`, the server dynamically mounts the physical directory mapped to that project. It executes git commands locally and automatically infers the `owner`.
2. **Explicit Override**: If the agent provides both `owner` and `repo` explicitly, those values override auto-detection for API calls.
3. **Missing Context**: Without `PROJECT_REGISTRY` or explicit parameters, the server blocks execution and returns `{requiresUserInput: true}` to prompt the agent. If an agent encounters this blocked state, it can seamlessly recover by invoking the `mj.admin.registerProject()` method via Code Mode to auto-configure the project registry on the fly.

#### Automatic Project Routing (Kanban / Issues)

When opening an issue or viewing/moving a Kanban card, the server needs a GitHub Project number. It determines this via:

1. Exploring the raw `project_number` argument passed by the agent.
2. Checking if the `repo` string precisely matches an entry in your **`PROJECT_REGISTRY`**, seamlessly mapping it to its pre-configured `project_number`.
3. Falling back to the globally defined `DEFAULT_PROJECT_NUMBER` if set.

### 🔐 OAuth 2.1 Authentication

For production deployments, enable OAuth 2.1 authentication on the HTTP transport:

| Component                   | Status | Description                                                       |
| --------------------------- | ------ | ----------------------------------------------------------------- |
| Protected Resource Metadata | ✅     | RFC 9728 `/.well-known/oauth-protected-resource`                  |
| Auth Server Discovery       | ✅     | RFC 8414 metadata discovery with caching                          |
| Token Validation            | ✅     | JWT validation with JWKS support                                  |
| Scope Enforcement           | ✅     | Granular `read`, `write`, `team`, `audit`, `admin`, `full` scopes |
| HTTP Transport              | ✅     | Streamable HTTP with OAuth middleware                             |

**Supported Scopes:**

| Scope   | Tool Groups                                                                                                                                                    |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`  | `core (read-only), search (except cross_team_search, record_search_feedback), analytics, relationships (visualize_relationships), io (export_entries), git (except check_entry_staleness, record_audit_run), admin (get_project, list_projects)` |
| `write` | `github (+ all read groups and create_entry / record_search_feedback / link_entries / unlink_entries / mark_anchors_stale / check_entry_staleness / record_audit_run / import_external / import_markdown / export_markdown)` |
| `team`  | `team (non-admin), cross_team_search (dedicated team collaboration scope; combine with read/write for personal journal access)`                                |
| `audit` | `memory://audit`, `search_audit_log`, `memory://metrics/users`, OAuth `GET /metrics`, and Prometheus per-user metrics (included in admin/full) |
| `admin` | `admin (except get_project / list_projects / search_audit_log), backup, codemode, team admin tools (+ all read/write/team/audit groups)`                     |
| `full`  | `Unrestricted access to all operations`                                                                                                                        |

**Quick Start:**

```bash
memory-journal-mcp --transport http --port 3000 \
  --allowed-io-roots /path/to/projects \
  --oauth-enabled \
  --oauth-issuer https://auth.example.com/realms/mcp \
  --oauth-audience memory-journal-mcp \
  --oauth-jwks-uri https://auth.example.com/realms/mcp/protocol/openid-connect/certs
```

Or via environment variables:

```bash
export ALLOWED_IO_ROOTS="/path/to/projects"
export OAUTH_ENABLED=true
export OAUTH_ISSUER=https://auth.example.com/realms/mcp
export OAUTH_AUDIENCE=memory-journal-mcp
export OAUTH_JWKS_URI=https://auth.example.com/realms/mcp/protocol/openid-connect/certs
export OAUTH_CLOCK_TOLERANCE=60
memory-journal-mcp --transport http --port 3000
```

> [!NOTE]
> OAuth is opt-in. When not enabled, the server falls back to simple token authentication via `MCP_AUTH_TOKEN` environment variable, or runs without authentication. For a turnkey local Keycloak OAuth 2.1 Compose setup, see [`examples/oauth-keycloak/`](./examples/oauth-keycloak/README.md).
>
> **Keycloak users:** Add an **Audience mapper** to your client (Client → Client scopes → dedicated scope → Add mapper → Audience) so tokens carry the `aud` claim matching `OAUTH_AUDIENCE`. See the [HTTP Transport wiki](https://github.com/neverinfamous/memory-journal-mcp/wiki/HTTP-Transport) for scope, loopback-issuer, and Keycloak 26.6+ notes.

### 🔄 Session Management

1. **Session start** → agent reads `memory://briefing` (or `memory://briefing/{+repo}`) and shows project context
2. **Session summary** → use `/session-summary` to capture progress and next-session context
3. Next session's briefing includes the previous summary — context flows seamlessly

### 🌙 Automate Nightly Cognitive Maintenance (CMS)

Keep project memory self-cleaning, drift-free, and self-healing across stdio and HTTP setups using the **Cognitive Management System (CMS)**:

- **Session Hooks & Issue Telemetry** — Pair client `SessionStart` / `PostToolUse` hooks (Google Antigravity `hooks.json`, Cursor `.cursor/hooks.json`) with built-in server error telemetry (`logs/agent-issues.jsonl`) to inject `workspace_id` + `project_number` context at startup and capture validation friction automatically.
- **`CMS-02`: NREM Memory Consolidation (`optimize-journal`)** — Unattended closed-loop, self-improving NREM curation: timestamped backups, unassigned entry migration, Git/GitHub ground-truth & anchor staleness checks, `getAuditTrust`-calibrated score preservation (never inflating unaudited `0.25–0.89` commits or compacted `semantic-summary` clusters), episodic-to-semantic compaction, tag/graph defrag, auto-pruning, vector index parity, physical SQLite optimization (`optimize_database`), and proactive prompt/code/doc fixes behind a conditional targeted gate.
- **`CMS-04`: REM Meta-Cognitive Supervisor (`cms-rem-supervisor`)** — Meta-Plane closed-loop supervisor: automatic restoration of erroneously soft-deleted high-value entries, `audit_runs` assurance supervision (`getAuditTrust` / `listAuditRuns` for open Critical blockers or trust drift), `logs/agent-issues.jsonl` telemetry mining, and proactive code/schema/prompt/doc healing (with post-commit `recordAuditRun` recording) behind a Targeted Code-vs-Docs Single-Pass Validation Gate.
- **`CMS-11` (Optional Host Extension): Cross-Repo Agent Friction Triage** — Experience-Plane pattern built on Memory Journal tags: capture recurring tooling/CLI/hook/skill/rule/MCP friction via `memory-journal-mcp commit --tags agent-friction` (or `entry create` / `mj.core.createEntry` on `technical_note` / `session-summary`), exempt `agent-friction,agent-friction-deferred` in `--prune-exclude-tags`, and triage daily by appending `agent-friction-resolved` or `agent-friction-deferred` (preserving existing tags via concrete `(workspace_id, project_number)` `updateEntry` / `batchUpdateEntries({ auto_index: false })`, linking same-workspace fixes via `commit --relate <id>:resolved`, or logging a brief resolution note in the entry's own workspace for cross-workspace/host-config fixes).

Trigger either workflow on demand or via scheduled background agents in **Cursor**, **Google Antigravity**, **Claude Code**, or **Windsurf**:

```text
/mcp:memory-journal-mcp:optimize-journal mode="full" autoRun="true" limit="0"
/mcp:memory-journal-mcp:cms-rem-supervisor lookbackHours="24" autoRestore="true"
```

**[Complete Automations, Hooks & Cross-Client Scheduling Guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)** · **[Copyable Starter Templates (`examples/automations/`) →](./examples/automations/README.md)**

---

## 🧠 Eliminate AI Amnesia

Large projects face a critical challenge. You lose context between sessions.

- **Stop Thread Amnesia** - AI conversations start fresh. They ignore previous work.
- **Retain Deep Context** - Decisions and code scatter across threads; Memory Journal preserves them automatically.
- **End Repeated Work** - AI repeats failed solutions; persistent history tracks every prior attempt.
- **Prevent Context Overload** - Manual history copying wastes tokens; dynamic briefings deliver targeted context automatically.

Memory Journal builds your project's long-term memory. It acts as a **Project Context Graph** for AI-assisted engineering. It bridges **human workflows** (Issues, PRs, Kanban, Milestones) with **agent execution** (Git, tests, decisions).

---

**Experience true context-aware development:**

- _"Why did we choose SQLite over Postgres for this service last month?"_ (Semantic search)
- _"Run the `/issue-commander` (`triage` workflow) on the top priority ticket in the Kanban board."_ (GitHub operations)
- _"Who has been touching the auth module recently, and what's our team collaboration density?"_ (Team analytics)
- _"Commit the changes and record a structured journal entry with the `commit` prompt or `create_entry`."_ (Automated lifecycles)
- _"Draw a visual graph showing how my last 10 architectural decisions relate to each other."_ (Knowledge graph)

**Comprehensive access to internal state via resources (`memory://briefing`, `memory://repo-map`, `memory://workflows`, `memory://rules`, `memory://skills`, `memory://health`, `memory://help`, `memory://help/audit/{lang}`, `memory://staleness`, `memory://graph`, GitHub status/milestones, team stats, and metrics/latency). Dynamic repo variants also support cross-repo targeting (like `memory://briefing/{+repo}`, `memory://repo-map/{+repo}`, `memory://agent-context/{+repo}`, `memory://graph/{+repo}`, or `memory://kanban/{+repo}/{project_number}`).** **[Resources documentation →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Resources)** • **[Repo Maps guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Repo-Maps)**

---

## 🎯 What Sets Us Apart

**MCP Tools** · **Workflow Prompts** · **Resources** · **Tool Groups** · **Code Mode** · **Cognitive Automations (CMS)** · **GitHub Commander** (Issue Triage, PR Review, Milestone Sprints, Security/Quality/Comments/Perf Audits) · **GitHub Integration** (Issues, PRs, Actions, Kanban, Milestones, Insights) · **Team Collaboration** (Shared DB, Vector Search, Cross-Project Insights)

| Feature                       | Description                                                                                                          |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Session Intelligence**      | Auto-query project history, create checkpoints, and hand off context between sessions automatically.                 |
| **Cognitive Automations**     | Consolidate episodic notes nightly (`CMS-02`), audit soft-deletions (`CMS-04`), and triage tagged `agent-friction` (`CMS-11` host pattern). |
| **GitHub Integration**        | Manage Issues, PRs, Actions, Kanban boards, and milestones. Access Copilot reviews and repository insights.          |
| **Dynamic Project Routing**   | Switch contexts seamlessly and access CI/Issue tracking across multiple repositories from a single server instance.  |
| **Knowledge Graphs**          | Link specifications, implementations, tests, and PRs visually with directional, peer-trust-weighted authority and supersession discounting. |
| **Hybrid Search**             | Find entries instantly via a 4-stage FTS5/trigram cascade, structural filters, and anchor-enriched v2 chunk-pooled semantic embeddings. |
| **Code Mode**                 | Execute multi-step operations efficiently in a sandboxed environment to reduce token usage.                          |
| **Adaptive Session Briefing** | Deliver zero-waste workspace context dynamically: live CI health, ahead/behind & dirty-file decision overlap, live `memory://repo-map/{+repo}` & `code-map.md` pointers, `Assurance` audit-coverage rollup (`0`-run fast-path + 60s LRU), actionable config alerts, conditional blockers/decision conflicts/stale anchors, and `History-Impact` commit velocity. |
| **Live Repo Maps**            | Serve read-only, token-budgeted file trees (`memory://repo-map/{+repo}` & CLI `admin repo-map`) with live file counts, cached single-pass git recency, SQLite `entry_anchors`, automatic header/label extraction, and `code-map.md` section discovery for any repository with zero external scripts. |
| **Reports & Analytics**       | Generate standups, retrospectives, PR summaries, digests, and period analyses.                                       |
| **Audit-Driven Trust Scoring**| Compute deterministic `0.00–1.00` trust from Git-anchored `audit_runs` (`0.25` baseline + Big Four + `audit_profile` SHA-ancestry decay), feeding dynamic `commit` confidence and calibrated importance multipliers. |
| **Team Collaboration**        | Share databases across teams with cross-project insights, author attribution, and role-based access control.         |
| **Data Interoperability**     | Export schemas safely, sync Markdown directories, and maintain a unified IO namespace.                               |
| **Backup & Restore**          | Secure data with CLI/CMS maintenance automation, retention policies, and one-command restores.                       |
| **Auto-Pruning**              | Soft-delete low-value entries automatically to maintain search relevance over long-running projects.                 |
| **Security & Transport**      | Ensure secure connections with OAuth 2.1, Streamable HTTP, rate limiting, and SQL injection prevention.              |
| **Structured Error Handling** | Provide agents with classification, remediation hints, and recoverability signals on every tool call.                |
| **Agent Collaboration**       | Share context between IDE agents and Copilot. Search review findings and let agents suggest reusable rules.          |
| **Native Agent Skills**       | Establish permanent AI behavior and architecture rules using bundled foundational coding paradigms.                  |
| **GitHub Commander**          | Audit code, triage issues, review PRs, and run sprint milestones via automated pipeline skills.                      |

---

### Isolate Environments with Multi-Tenancy

Memory Journal supports multi-tenancy out of the box via the `workspace_id` construct, acting as a strict isolation barrier for multiple journals sharing the same SQLite database file.

- **Auto-Resolution:** When `workspace_id` is omitted, the server automatically resolves the target workspace. It matches `project_number` against `PROJECT_REGISTRY` or inspects `process.cwd()` (stdio only; suppressed over HTTP/SSE) before falling back to `DEFAULT_WORKSPACE_ID` (default: `default`).
- **Data Partitioning & Cross-Workspace Queries:** Core CRUD, Soft-Delete/Restore, FTS5 Search, Vector Semantic Search (`semantic_search`), and Analytics tools enforce `workspace_id` isolation end-to-end. Read and search tools accept `workspace_id: "*"` to query across all workspaces. `create_entry` and `record_search_feedback` reject `workspace_id: "*"` with `VALIDATION_ERROR`. `update_entry` with `workspace_id: "*"` and `target_workspace_id` moves an entry. `delete_entry`, `restore_entry`, and batch deletes accept `*` and then match by id without a workspace predicate.
- **Immutability & Controlled Migration:** Entries receive a `workspace_id` upon creation that standard updates cannot overwrite directly. To migrate an entry across workspaces, call `update_entry` with `workspace_id: "*"` and `target_workspace_id`.
- **Server Config:** Set `--default-workspace-id` (or the `DEFAULT_WORKSPACE_ID` environment variable) to configure the default fallback workspace for the server instance. This lets you run multiple isolated journal interfaces on a single physical database.

---

```mermaid
flowchart TB
    subgraph Session["🤖 AI Session Start"]
        Briefing["📋 Read Briefing<br/>(memory://briefing)"]
    end

    subgraph Core["📝 Journal Operations"]
        Create["Create Entry"]
        Retrieve["Retrieve & Search"]
        Link["Link Entries"]
    end

    subgraph Search["🔍 Hybrid Search"]
        FTS["Keyword (FTS5)"]
        Semantic["Semantic (Vector)"]
        DateRange["Date Range"]
        RRF["Reciprocal Rank Fusion"]
    end

    subgraph GitHub["🐙 GitHub Integration"]
        Issues["Issues & Milestones"]
        PRs["Pull Requests"]
        Actions["GitHub Actions"]
        Kanban["Kanban Boards"]
        Insights["Repository Insights"]
    end

    subgraph Outputs["📊 Outputs"]
        Reports["Standups & Retrospectives"]
        Graphs["Knowledge Graphs"]
        Timeline["Project Timelines"]
    end

    Session --> Core
    Core --> Search
    Core <--> GitHub
    Search --> Outputs
    GitHub --> Outputs
```

---

_Suggested Rule (Add to AGENTS.md, GEMINI.md, system prompts, etc.)_

<details>
<summary><strong>View Session Initialization Routine</strong></summary>

🛑 Session Initialization Routine

When the user initializes the session context by executing the `load-briefing` prompt:

1. You will receive the output of the `memory://briefing/{+repo}` resource.
2. Prepend your response EXACTLY as:
   > **📋 Briefing loaded** — `{repo_name}`
   > _{paste ENTIRE briefing here}_
3. Address the user's request below the briefing.
4. NEVER autonomously execute tasks listed in the briefing.
5. Do NOT proactively ask the user to load the briefing. Wait for them to use the prompt.
</details>

<details>
<summary><strong>View Recommended Journal &amp; Code Mode Rules</strong></summary>

- **Code Mode (`mj_execute_code`)**: Pass explicit `workspace_id` + `project_number` (auto-inherited by inner `mj.*` calls), pass multi-line Markdown via `context: { content }`, and set `readonly: true` for read-only audits.
- **Journal Writes (`mj.core.createEntry`) & Audit-Driven Trust**: Provide `session_id`, canonical `entry_type`, `significance_type` (`'architecture' | 'decision' | 'milestone' | 'breakthrough' | 'lesson_learned' | 'blocker_resolved' | 'release' | 'security'`), `impact_score`, `trust_score` grounded in `mj.git.getAuditTrust` (`0.25` unaudited baseline, `0.00` on `failed`/open Critical — never heuristic `0.90+`), `validation_status`, snake_case `anchors: [{ anchor_path, anchor_type: 'file' | 'symbol' }]`, and camelCase `relationships: [{ targetId, relationType }]` (`resolved` / `caused` / `blocked_by` / `evolves_from` / `implements` / `clarifies` / `references` / `response_to`). Omit manual `--confidence` on `memory-journal-mcp commit` (auto-computed from `audit_runs`), record completed adversarial/domain audits post-commit via `mj.git.recordAuditRun`, pass `auto_index: false` on tag/metadata-only updates, and omit `share_with_team` to keep routine entries in the Personal DB.
- **Session Summaries**: Use `entry_type: "retrospective"`, tag `"session-summary"`, and include all 4 H2 headings (`## Accomplished`, `## Unfinished / Blocked`, `## Context for Next Session`, `## Commits`, plus `auto_context: { commits: ["<sha>"] }` when commits occurred).
</details>

> [!TIP]
> For the full copy-pasteable `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` ruleset (Orientation & Recovery, Hybrid Recall, 7-Dim Writes, Audit-Driven Trust, Commit CLI, Session Summaries, and Agent Friction Capture), see **[Recommended Agent Rules →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Agent-Rules)**.

---

### Control Access with Tool Filtering

> [!IMPORTANT]
> All shortcuts and tool groups always include **Code Mode** (`mj_execute_code`) and **Runtime Configuration** (`update_configuration`) as escape-hatch tools so agents can never lock themselves out of the configuration system or Code Mode.

Control which tools are exposed using any of the 3 configuration sources (precedence: CLI flag > environment variable > config file):

- **CLI flag**: `--tool-filter <filter>`
- **Environment variable**: `MEMORY_JOURNAL_MCP_TOOL_FILTER` (`TOOL_FILTER` is not read)
- **`memory-journal.config.{yaml,yml,json}` key**: `"toolFilter"`

| Filter               | Use Case                           |
| -------------------- | ---------------------------------- |
| `full`               | All tools (default)                |
| `starter`            | Core + search + codemode           |
| `essential`          | Minimal footprint                  |
| `readonly`           | core, search, analytics, relationships, io, git, codemode |
| `codemode`           | `mj_execute_code` + runtime config |
| `-write` / `+write`  | Exclude or re-enable all mutating tools (`readOnlyHint: false`) |
| `-github`            | Exclude a group                    |
| `-github,-analytics` | Exclude multiple groups            |

`readonly` exposes `core`, `search`, `analytics`, `relationships`, `io`, `git`, and `codemode`, then drops tools whose `readOnlyHint` is not `true` from registration, `tools/list`, and `tools/call`. `update_configuration` and `mj_execute_code` stay registered. Code Mode also limits `mj.*` dispatch to `readOnlyHint: true`.

**Filter Syntax:** `shortcut` or `group` or `tool_name` (whitelist mode) · `-group` (disable group) · `-write`/`+write` (disable/re-enable mutating tools) · `-tool` (disable tool) · `+tool` (re-enable after group disable)

**Custom Selection:** List individual tool names to create your own whitelist: `--tool-filter "create_entry,search_entries,semantic_search"`

**Groups:** `core`, `search`, `analytics`, `relationships`, `io` (legacy alias: `export`), `admin`, `github`, `git`, `backup`, `team`, `codemode`

**[Complete tool filtering guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Tool-Filtering)**

---

## 📋 Unlock Core Capabilities

### 🛠️ MCP Tools

| Group           | Description                                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codemode`      | Code Mode (sandboxed code execution) 🌟 **Recommended**                                                                                                                                             |
| `core`          | Entry creation/read/history, tags, anchor staleness, test                                                                                                                                           |
| `search`        | Text search, date range, semantic, vector stats, deleted entries, cross-team, recall feedback (`record_search_feedback` + stateless `query_id`)                                                      |
| `analytics`     | Statistics, cross-project insights                                                                                                                                                                  |
| `relationships` | Link/unlink entries, visualize graphs                                                                                                                                                               |
| `io`            | JSON/Markdown export, Markdown directory import/export, and external knowledge base import (Notion, Obsidian, Logseq)                                                                               |
| `admin`         | Update configuration, project registry management, entry update/delete/restore, rebuild/add to vector index, merge tags, search audit log, auto-prune, database optimization (`optimize_database`), consolidation planning (`get_consolidation_plan`), bulk operations (batch create/update/delete) |
| `github`        | Issues, PRs, context, Kanban & **Project creation**, **Milestones**, **Insights**, **issue lifecycle**, **Copilot Reviews**                                                                                                |
| `git`           | Commit history, search, release info, patterns, staleness checks, audit-driven trust (`record_audit_run`, `get_audit_trust`, `list_audit_runs`)                                                       |
| `backup`        | Backup, list, restore, cleanup                                                                                                                                                                      |
| `team`          | CRUD, search, stats, relationships, IO (Markdown & external import/export), backup, vector search, cross-project insights, matrix, RBAC member management, author aliases (requires `TEAM_DB_PATH`) |

**[Complete tools reference →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Tools)**

### 🎯 Workflow Prompts

Specialized workflow prompts cover session briefing, standup & retro prep, goal tracking, PR & issue command, session summaries, journal optimization, architecture code-map maintenance (`maintain-code-map`), and audit onboarding (`onboard-audit`). Additional prompts support CMS REM supervision, adversarial plan reviews, multi-language code/comments/security/performance audits (`typescript`, `python`, `powershell`, `go`, `rust`), secure commit workflows, and anti-hallucination healing. **[Complete prompts guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Prompts)** • **[Automations guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)**

### 📡 Resources

See the **[Complete resources guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Resources)** for the full list of dynamic context resources, including `memory://briefing`, `memory://instructions`, GitHub integration endpoints, telemetry metrics, and templated views.

- **Dynamic Resource Templates**: Resources `memory://briefing/{+repo}`, `memory://agent-context/{+repo}`, `memory://agent-id/{+repo}`, `memory://graph/{+repo}`, `memory://repo-map/{+repo}`, `memory://actions/recent/{+repo}`, `memory://github/status/{+repo}`, `memory://github/milestones/{+repo}`, `memory://milestones/{+repo}/{number}`, and `memory://kanban/{+repo}/{project_number}` accept an RFC 6570 `{+repo}` path parameter for targeted project context, and `memory://help/audit/{lang}` serves language-specific adversarial audit checklists.

---

## ⚡ Code Mode

Code Mode (`mj_execute_code`) runs many journal operations in one sandboxed call, so the client does not resend every tool schema. Instead of spending thousands of tokens on sequential tool calls, AI agents use a single sandboxed execution to reason faster.

Code executes in a **pre-warmed `worker_threads` V8 isolate pool + secondary `vm.createContext` boundary** designed as a secure multi-tenant process isolation environment. All `mj.*` API calls execute against the journal within the sandbox, providing:

- **V8 code generation restrictions** — `eval()` and `Function()` construction from strings disabled at the V8 engine level via `codeGeneration: { strings: false, wasm: false }`
- **Frozen prototypes & cross-realm constructor lockdown** — all built-in prototypes (`Object`, `Function`, `Array`, `Error`, etc.) and `mj.*` API bindings are frozen, `.constructor` is neutered on `Function`, `AsyncFunction`, `GeneratorFunction`, `AsyncGeneratorFunction`, `Generator`, and `AsyncGenerator` prototypes in both the inner `vm` realm and outer worker realm (and on `Object.prototype` in the outer worker realm, while the inner `vm` realm deletes `Object.prototype.__proto__` and freezes `Object` and `Object.prototype`) to prevent dynamic constructor chain escapes
- **Single-pass lexical validation** — pre-validation rate-limiting and 50KB byte caps run before any code normalization, followed by a single-pass lexical comment/string scanner (preserving `${...}` template expressions) and static rules blocking `require()`, `import()`, `process`, `eval()`, `Reflect.*`, `Symbol.*`, `Object.getPrototypeOf`/`setPrototypeOf`/`defineProperty`, `new Proxy()`, and filesystem/network access
- **Proxy constructor nullified** — `Proxy: undefined` in the sandbox prevents meta-object protocol abuse
- **Prototype-safe RPC allowlist & bounds** — host-side `Object.hasOwn()` validation, recursion-bounded argument normalization, 32 concurrent in-flight RPC call limit, 5MB / depth-64 serialized RPC arg cap (`serialized-byte-bounds.ts`), and `--tool-filter` enforcement prevent workers from invoking unauthorized or filtered API methods
- **Rate limiting** — 60 executions per minute per client
- **Hard timeouts** — configurable execution limit (default 30s) with bounded async timer tracking (`setTimeout`/`sleep` capped and cleared on completion)
- **Egress boundary enforcement** — result serialization capped (default 100KB via `CODE_MODE_MAX_RESULT_SIZE`) with automatic payload compaction to prevent OOM via oversized payloads
- **Full API access** — all tool groups are available via `mj.*` (e.g., `mj.core.createEntry()`, `mj.search.searchEntries()`, `mj.github.getGithubIssues()`)
- **Readonly filter** — A filter containing `readonly` (and not `-readonly`) drops tools whose `readOnlyHint` is not `true` from registration, `tools/list`, and `tools/call`. `update_configuration` and `mj_execute_code` stay registered. Code Mode also limits `mj.*` dispatch to `readOnlyHint: true`.

### ⚡ Code Mode Minimal Surface (Maximum Token Savings)

Run with the `codemode` filter and `--codemode-internal-full-access` to expose only the escape-hatch tools (`mj_execute_code` and `update_configuration`) on the MCP tool list while retaining full internal access to the `mj.*` API inside the sandbox:

```json
{
  "mcpServers": {
    "memory-journal-mcp": {
      "command": "memory-journal-mcp",
      "args": ["--tool-filter", "codemode", "--codemode-internal-full-access"]
    }
  }
}
```

This exposes only `mj_execute_code` and `update_configuration` to the client's `tools/list`, reducing tool schema overhead to the minimum while preserving full programmatic capability via `mj.*`. The agent writes JavaScript against the typed `mj.*` SDK — composing operations across all tool groups and returning exactly the data it needs — in one execution. This mirrors the [Code Mode pattern](https://blog.cloudflare.com/code-mode-mcp/) pioneered by Cloudflare for their entire API: fixed token cost regardless of how many capabilities exist. Without `--codemode-internal-full-access` (or `CODEMODE_INTERNAL_FULL_ACCESS=true`), internal `mj.*` methods are scoped to the active `--tool-filter`.

---

## 🔧 Configuration

### Environment Variables

| Variable                                                                                                                                                                                    | Description                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Core Database & Server**                                                                                                                                                                  |                                                                                                                                                                                                                                                                        |
| `DB_PATH`                                                                                                                                                                                   | Path to the personal journal SQLite database (CLI: `--db`, `--database`, default: `./memory_journal.db`)                                                                                                                                                               |
| `DB_ENCRYPTION_KEY`                                                                                                                                                                         | SQLCipher at-rest database encryption key (alias: `MJ_DB_ENCRYPTION_KEY`)                                                                                                                                                                                              |
| `TEAM_DB_PATH`                                                                                                                                                                              | Path to the shared team SQLite database (CLI: `--team-db`, `--team-database`)                                                                                                                                                                                          |
| `TEST_DB_PATH` / `TEST_TEAM_DB_PATH`                                                                                                                                                        | Optional isolated test SQLite database paths used when Code Mode runs with `use_test_db: true`                                                                                                                                                                         |
| `TEAM_AUTHOR`                                                                                                                                                                               | Display name attached to team entries (used for local author identity; OAuth identity claims take precedence when creating team entries and RBAC ownership under active OAuth)                                                                                         |
| `TEAM_DEFAULT_ROLE`                                                                                                                                                                         | Default RBAC role for unlisted team authors: `admin`, `member`, `viewer`, `denied` (CLI: `--team-default-role`, default: `denied`)                                                                                                                                     |
| `TEAM_ADMIN`                                                                                                                                                                                | Bootstrap admin author name when the `team_members` table is empty (CLI: `--team-admin`)                                                                                                                                                                               |
| `ADDITIONAL_TEAM_DBS`                                                                                                                                                                       | JSON map of label to absolute path for extra team databases searched by `cross_team_search` (CLI: `--additional-team-dbs`). Connections are read-write and team migrations are applied on open.                                                                         |
| `DEFAULT_WORKSPACE_ID`                                                                                                                                                                      | Default workspace ID for multi-tenant isolation (CLI: `--default-workspace-id`, default: `default`; `MCP_WORKSPACE_ID` provides a session-scoped schema-healing fallback on tool payloads)                                                                             |
| `MEMORY_JOURNAL_CONFIG`                                                                                                                                                                     | Path to configuration file (`.yaml`, `.yml`, `.json`; CLI: `--config`)                                                                                                                                                                                                 |
| `LOG_LEVEL`                                                                                                                                                                                 | Server log verbosity: `debug`, `info`, `warning`, `error` (CLI: `--log-level`, default: `info`)                                                                                                                                                                        |
| `INSTRUCTION_LEVEL`                                                                                                                                                                         | Server instruction verbosity: `essential`, `detailed`, or `full` (CLI: `--instruction-level`, default: `detailed`)                                                                                                                                                     |
| `TRANSPORT` / `PORT` / `MCP_HOST` / `STATELESS`                                                                                                                                             | Transport mode (`stdio` or `http`; CLI: `--transport`), HTTP port (`--port`, default: `3000`), bind address (`--server-host` > `MCP_HOST` > config `serverHost` > `HOST` on network transports only, not `stdio`; default: `localhost`), and stateless HTTP mode (`--stateless`, default: `false`) |
| `CORS_ORIGIN` / `MCP_CORS_ORIGIN` / `MCP_RATE_LIMIT_MAX`                                                                                                                                    | Allowed CORS origins (`--cors-origin`) and per-IP/minute HTTP rate limit (default: `100`)                                                                                                                                                                              |
| `GITHUB_TOKEN`                                                                                                                                                                              | Personal access token for GitHub integrations                                                                                                                                                                                                                          |
| `GITHUB_HOST`                                                                                                                                                                               | Hostname used in constructed GitHub issue URLs (default: `github.com`; set for GitHub Enterprise)                                                                                                                                                                      |
| `DEFAULT_PROJECT_NUMBER`                                                                                                                                                                    | Default GitHub Project number for issue auto-assignment (CLI: `--default-project`)                                                                                                                                                                                     |
| `DEFAULT_ORG`                                                                                                                                                                               | Default GitHub owner/organization for slug scope matching (CLI: `--default-org <org>`)                                                                                                                                                                                 |
| `PROJECT_REGISTRY`                                                                                                                                                                          | JSON map of repo names to local paths, optional project numbers, optional `audit_profile` slugs (`1..32` supplementary/domain audit slugs, default `["doc-audit"]`), and optional `audit_matchers` path-prefix overrides (also configurable via `register_project` / `update_project`) |
| `EMBEDDING_MODEL`                                                                                                                                                                           | HuggingFace transformers model for semantic search (CLI: `--embedding-model`, default: `Xenova/all-MiniLM-L6-v2`)                                                                                                                                                      |
| `EMBEDDING_CACHE_DIR`                                                                                                                                                                       | Directory for cached HuggingFace ONNX model weights (default: `<dirname(DB_PATH)>/.cache/huggingface`)                                                                                                                                                                 |
| `AUTO_REBUILD_INDEX`                                                                                                                                                                        | Rebuild vector search index on startup (backfills missing vectors only; `true`/`false`, CLI: `--auto-rebuild-index`)                                                                                                                                                   |
| `AUTO_UPGRADE_VECTORS`                                                                                                                                                                      | Auto-upgrade stale v1 vectors to v2 in the background (throttled, 15s post-boot) even on large (>1,000 entry) databases; small corpora (<=1,000 entries) auto-upgrade 15s post-boot (`true`/`false`, default: `false`, CLI: `--auto-upgrade-vectors`, config: `"autoUpgradeVectors"`) |
| **Security & Tooling**                                                                                                                                                                      |                                                                                                                                                                                                                                                                        |
| `ALLOWED_IO_ROOTS`                                                                                                                                                                          | Comma-separated paths for Code Mode and IO filesystem boundaries (fail-closed in stdio; mandatory when `--transport http` is used)                                                                                                                                     |
| `MEMORY_JOURNAL_MCP_TOOL_FILTER`                                                                                                                                                            | Control tool exposure (`full`, `starter`, `essential`, `codemode`, `readonly`, `-github`; CLI: `--tool-filter`, `memory-journal.config.{yaml,yml,json}` key: `"toolFilter"`. `TOOL_FILTER` is not read by the filter parser)                                           |
| `CODE_MODE_MAX_RESULT_SIZE`                                                                                                                                                                 | Max execution payload buffer size in Code Mode (bytes, CLI: `--codemode-max-result-size`, default: `102400`)                                                                                          |
| `CODEMODE_INTERNAL_FULL_ACCESS`                                                                                                                                                             | Allow Code Mode to bypass tool filters internally (CLI: `--codemode-internal-full-access`, default: `false`)                                                                                          |
| `MCP_AGENT_HEALING`                                                                                                                                                                         | Enable/disable autonomous tool & parameter healing (`true`/`false`, CLI: `--agent-healing`, `--no-agent-healing`)                                                                                    |
| `MAX_TOOL_INPUT_ELEMENTS`                                                                                                                                                                   | Max array/object elements in tool inputs (CLI: `--max-tool-input-elements`, default: `25000`, `0` or `Infinity` = disabled)                                                                          |
| `MCP_AUTH_TOKEN` / `MCP_AUTH_SCOPES`                                                                                                                                                        | Static Bearer authentication token (`--auth-token`, `--auth-scopes`) and comma-separated granted scopes for HTTP transport (default: `read`)                                                                                                                           |
| `MCP_ENABLE_HSTS` / `TRUST_PROXY`                                                                                                                                                           | Enable `Strict-Transport-Security` header (`--enable-hsts`) and reverse-proxy `X-Forwarded-For` trust (`--trust-proxy`)                                                                                                                                                |
| **Briefing & Context**                                                                                                                                                                      |                                                                                                                                                                                                                                                                        |
| `BRIEFING_ENTRY_COUNT`                                                                                                                                                                      | Number of granular journal entries in briefing (default: 3)                                                                                                                                                                                                            |
| `BRIEFING_SUMMARY_COUNT`                                                                                                                                                                    | Number of session summaries in briefing (default: 1)                                                                                                                                                                                                                   |
| `BRIEFING_COMMIT_COUNT`                                                                                                                                                                     | Number of git commits in briefing (default: 3)                                                                                                                                                                                                                         |
| `BRIEFING_IMPORTANCE_THRESHOLD`                                                                                                                                                             | Minimum importance score for briefing entries (default: 0.3)                                                                                                                                                                                                           |
| `BRIEFING_INCLUDE_TEAM`                                                                                                                                                                     | Include entries from the team database (default: false)                                                                                                                                                                                                                |
| `BRIEFING_GRAPH`                                                                                                                                                                            | Include relationship graph pivots & 14-day linkage hints in `memory://briefing` (default: true; disable via `false` or `--no-briefing-graph`)                                                                                                                          |
| `BRIEFING_INSIGHTS`                                                                                                                                                                         | Include the Insights row (GitHub repo stats/traffic + analytics digest) and Graph `🔗 density` metric in `memory://briefing`; `false` skips those API calls (default: true; disable via `false` or `--no-briefing-insights`) |
| `BRIEFING_ISSUE_COUNT` / `BRIEFING_PR_COUNT` / `BRIEFING_PR_STATUS`                                                                                                                         | GitHub Issues (default: `0`), PRs (default: `0`), and PR status breakdown (default: `false`) in briefing                                                                                                                                                               |
| `BRIEFING_MILESTONE_COUNT`                                                                                                                                                                  | GitHub Milestones to list with titles (default: `3`)                                                                                                                                                                                                                   |
| `BRIEFING_WORKFLOW_COUNT` / `BRIEFING_WORKFLOW_STATUS` / `BRIEFING_COPILOT_REVIEWS` (alias: `BRIEFING_COPILOT`)                                                                             | CI workflow runs (default: `0`), status breakdown (default: `false`), and Copilot review state (default: `false`; `BRIEFING_COPILOT_REVIEWS` wins if both are set)                                                                                                     |
| `STALENESS_ACTIVE_HOURS` / `STALENESS_RECENT_DAYS` / `STALENESS_STALE_DAYS`                                                                                                                 | Thresholds for `memory://staleness` project classification (defaults: `24`h / `7`d / `30`d)                                                                                                                                                                            |
| `RULES_FILE_PATH` / `SKILLS_DIR_PATH` / `MEMORY_JOURNAL_WORKFLOW_SUMMARY`                                                                                                                   | Injected behavioral rules, skills index, and workflow summary (`memory-journal.config.{yaml,yml,json}` keys: `"rulesFile"`, `"skillsDir"`, `"workflowSummary"`)                                                                                                        |
| **OAuth (HTTP Mode)**                                                                                                                                                                       |                                                                                                                                                                                                                                                                        |
| `OAUTH_ENABLED`                                                                                                                                                                             | Enable OAuth 2.1 authentication (default: false)                                                                                                                                                                                                                       |
| `OAUTH_ISSUER` / `OAUTH_AUDIENCE` / `OAUTH_JWKS_URI` / `OAUTH_CLOCK_TOLERANCE` / `PUBLIC_ORIGIN` / `OAUTH_ALLOW_PLAINTEXT_LOOPBACK`                                                         | OAuth token verification parameters (clock tolerance default: 60s), non-loopback RFC 9728 public origin (`--public-origin`), and local dev plaintext loopback issuer flag (`--oauth-allow-plaintext-loopback`)                                                         |
| **Telemetry & Administration**                                                                                                                                                              |                                                                                                                                                                                                                                                                        |
| `AUDIT_LOG_PATH` (fallback: `MEMORY_JOURNAL_AUDIT_LOG`) / `AUDIT_REDACT` / `AUDIT_READS` / `AUDIT_LOG_MAX_SIZE`                                                                             | Path to JSONL audit log file (or `stderr`), argument/result redaction, read-call logging, and rotation size limit (default: 10MB)                                                                                                                                      |
| `METRICS_EXPORT` / `PERSIST_METRICS` / `METRICS_PATH` / `MJ_METRICS_PORT` / `MJ_METRICS_HOST`                                                                                               | Prometheus export (`METRICS_EXPORT=prometheus` auto-starts the standalone metrics server on `127.0.0.1:9465` in addition to mounting `/metrics` on the HTTP transport — skipped fail-closed when OAuth 2.1 is enabled without `--auth-token`/`MCP_AUTH_TOKEN`), disk-persisted metrics (`--persist-metrics`, `--metrics-path`), and dedicated scrape port/host |
| `ARCHIVE_OLDER_THAN_DAYS` / `PRUNE_OLDER_THAN_DAYS` / `HARD_DELETE_OLDER_THAN_DAYS` / `PRUNE_IMPORTANCE_THRESHOLD` / `PRUNE_DRY_RUN` / `PRUNE_EXCLUDE_TAGS` | Startup lifecycle archiving and pruning (days default: `0` = disabled), importance threshold (default: `0.15`), dry-run (default: `false`), and exclusion tags                                                                                                     |
| `DEBUG` / `DISABLE_ISSUE_LOGGING`                                                                                                                                                           | Append `details.internal_message` to structured `formatHandlerError()` payloads when `DEBUG=true` (use `LOG_LEVEL=debug` for verbose logging), and suppress automated runtime issue logging                                                                           |
| `DISABLE_BUNDLED_SKILLS` / `VECTOR_EAGER_INIT`                                                                                                                                              | Process env flags (not loaded from `.env`): set `DISABLE_BUNDLED_SKILLS=true` to skip loading bundled SEP-2640 skills, or `VECTOR_EAGER_INIT=false` to disable background vector model warmup on startup                                                               |

### GitHub Integration (Optional)

```bash
export GITHUB_TOKEN="your_token"              # For Projects/Issues/PRs
```

**Scopes:** `repo`, `project`, `read:org` (org-level project discovery only)

### Manage GitHub Seamlessly

Memory Journal provides a **hybrid approach** to GitHub management:

| Capability Source  | Purpose                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------ |
| **MCP Server**     | `create_github_project`, `create_github_issue_with_entry`, `close_github_issue_with_entry`, milestone create/update/delete, and Kanban moves |
| **Agent (gh CLI)** | Merging pull requests and managing releases                                                |

**MCP Server Tools (Read + Kanban + Milestones + Issue Lifecycle):**

See the **[Complete tools reference](https://github.com/neverinfamous/memory-journal-mcp/wiki/Tools)** for all supported GitHub integration capabilities, including query commands, Kanban management, milestone tracking, analytics, and issue lifecycle events.

> [!NOTE]
> Issue create and close are server tools: `create_github_issue_with_entry` and `close_github_issue_with_entry`, plus `create_github_project`, milestone create/update/delete, and Kanban moves. Merging pull requests and managing releases stay with `gh`.

**[Complete GitHub integration guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Git-Integration)**

### Automate with GitHub Commander Workflows

The server natively bundles the `memory-journal-mcp`, `datadog`, and `opentelemetry` agent skills (served via SEP-2640 and `memory://skills`; `datadog` carries the Datadog dashboards/OpenMetrics integration guidance plus upstream `dd-*` sub-skills). It also provides built-in `issue-commander`, `pr-commander`, and `cms-rem-supervisor` MCP workflow prompts for autonomous DevOps stewardship: **Issue Triage**, **Milestone Sprints**, **PR Reviews**, **Copilot Audits**, **Security Audits**, **Code Quality Audits**, **Comments Audits**, **Performance Audits**, **Roadmap Kickoffs**, and **Dependency Updates**. These workflows enforce multi-gate validation (`lint`, `typecheck`, `test`, and security checks) locally during agent tasks.

## 🏗️ Architecture

### Data Flow

```mermaid
flowchart TB
    AI["🤖 AI Agent<br/>(Cursor, Windsurf, Claude)"]

    subgraph MCP["MCP Server Capabilities"]
        direction LR
        Tools["🛠️ MCP Tools"]
        Resources["📡 Resources"]
        Prompts["💬 Prompts"]
    end

    subgraph Storage["Persistence Layer"]
        SQLite[("💾 SQLite<br/>Entries, Tags, Relationships")]
        Vector[("🔍 Vector Index<br/>Semantic Embeddings")]
        Backups["📦 Backups"]
    end

    subgraph External["External Integrations"]
        GitHub["🐙 GitHub API<br/>Issues, PRs, Actions"]
        Kanban["📋 Projects v2<br/>Kanban Boards"]
    end

    AI <-->|"MCP Protocol"| MCP
    Tools --> Storage
    Tools --> External
    Resources --> Storage
    Resources --> External
```

### Stack

```
┌─────────────────────────────────────────────────────────────┐
│ MCP Server Layer (TypeScript)                               │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────┐  │
│  │ Tools           │  │ Resources       │  │ Prompts     │  │
│  └─────────────────┘  └─────────────────┘  └─────────────┘  │
├─────────────────────────────────────────────────────────────┤
│ Native SQLite Engine                                        │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────┐  │
│  │ better-sqlite3  │  │ sqlite-vec      │  │ transformers│  │
│  │ (High-Perf I/O) │  │ (Vector Index)  │  │ (Embeddings)│  │
│  └─────────────────┘  └─────────────────┘  └─────────────┘  │
├─────────────────────────────────────────────────────────────┤
│ SQLite Database with Hybrid Search                          │
│  ┌─────────────────────────────────────────────────────────┐│
│  │ entries + tags + relationships + embeddings + backups   ││
│  └─────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────┘
```

---

## 🔧 Technical Highlights

### Performance & Portability

- **TypeScript + Native SQLite** - High-performance `better-sqlite3` with synchronous I/O
- **sqlite-vec** - Vector similarity search via SQLite extension
- **@huggingface/transformers** - Local ML embedding models in JavaScript
- **Background Warmup** - Model weights (~80–90MB fp32 ONNX weights) are loaded into memory asynchronously on server startup to avoid first-request latency. If the server is invoked before warmup completes, the first semantic search or vector insertion will incur a network-bound cold start (~1.5s - 3s) while the weights are cached locally.

### Performance Benchmarks

Memory Journal is designed for extremely low overhead during AI task execution. We include a sequential `vitest bench --run --no-file-parallelism` suite (41 benchmarks across 5 suites: database, vector search, MCP server routines, observability & security, and Code Mode sandbox; multi-iteration micro-benchmarks report normalized per-operation rates) to maintain these baseline guarantees:

- **Database Operations (`sqlite-adapter.bench.ts`, post-seed `ANALYZE`)**: `calculateImportance` runs at **~2,858 ops/sec** (~0.37ms mean, ~0.37ms p75) with directional peer-trust authority, supersession discounting, and recall feedback via a 256-entry LRU prepared statement cache. `updateEntry` executes at **~2,268 ops/sec** (~0.46ms mean, ~0.55ms p75), `getRecentEntries (limit 50)` at **~2,717 ops/sec** (~0.39ms mean; **~2,911 ops/sec** / ~0.36ms scoped by workspace + project), `getEntriesByIds (batch 50)` at **~2,681 ops/sec** (~0.39ms mean), `createEntry` at **~1,201 ops/sec** (~0.87ms mean), `getNeighborSummariesForEntries (batch 20)` at **~2,451 ops/sec** (~0.43ms mean), and `searchEntries` (FTS5 BM25 + post-`LIMIT` batch importance hydration) at **~317 ops/sec** (~3.26ms mean), with filter-only `anchor_path` + `excludeInvalidatedAnchors` queries at **~996 ops/sec** (~1.04ms mean), compact `fts_trigram` substring / multi-token probes at **~122–124 ops/sec** (~8.35–8.45ms mean), and relaxed multi-term + `blended` scoring at **~67 ops/sec** (~15.43ms mean).
- **Vector Search Engine (`vector-search.bench.ts`, 1,000 indexed entries, post-seed `ANALYZE`)**: `addEntry` runs at **~4,090 ops/sec** (~0.26ms mean, ~0.30ms p75) via `sqlite-vec` (`vec0` with `chunk_size=256`), `splitIntoEmbeddingChunks + meanPoolAndNormalize` runs at **~92,436 ops/sec** (~0.0111ms mean), and k-NN similarity `search` with batch entry hydration runs at **~840 ops/sec** (~1.24ms mean; **~377 ops/sec** / ~2.76ms scoped by workspace + project; **~366 ops/sec** / ~2.81ms on 2% selectivity small-workspace proportional k-NN jumps).
- **Core MCP Routines (`mcp-server.bench.ts`)**: `getTools` uses cached O(1) dispatch (**~26.14M ops/sec**, <0.0001ms; **~16.49M ops/sec** filtered `-team,-github` via `WeakMap` cache). Full end-to-end `callTool` invocations (including interceptor, token estimation, and project registry resolution) run at **~1,766 ops/sec** (~0.60ms) for `get_recent_entries` (**~1,805 ops/sec** / ~0.60ms with `progressToken`), **~1,411 ops/sec** (~0.76ms mean, ~0.82ms p75) for `create_entry`, **~383 ops/sec** (~2.66ms mean, ~2.93ms p75) for `batch_create_entries (5 entries)`, **~259 ops/sec** (~4.13ms mean) for `callTool concurrent burst (10x read)`, and **~488 ops/sec** (~2.17ms mean) for `search_entries` (rotating 8-term cache-miss workload).
- **Observability & Security (`observability-and-security.bench.ts`)**: `MetricsAccumulator.record()` runs at **~4.28M ops/sec** (~0.0003ms, lazy epoch-ms timestamps + rotating 16-tool steady-state window), `formatPrometheusMetrics()` at **~49,741 ops/sec** (~0.0219ms), `estimateTokens(prose)` at **~8.07M ops/sec** (~0.0001ms), `estimatePayloadTokens` (uncached distinct payloads) at **~1.17M ops/sec** (~0.0016ms small) / **~66,476 ops/sec** (~0.0167ms 50-entry), `markUntrustedContent(clean)` at **~296,990 ops/sec** (~0.0057ms, live `AsyncLocalStorage` 128-bit nonce context), `stripNestedFenceTags(spoofed tag)` at **~1.31M ops/sec** (~0.0009ms), `exceedsMaxToolInputElements(flat & 100-entry)` at **~3,775 ops/sec** (~0.2710ms), and `path & network safety checks` at **~208,105 ops/sec** (~0.0052ms).
- **Code Mode Sandbox (`codemode-sandbox.bench.ts`)**: `getOrCreateCodemodeBundle` (warm cache hit) runs at **~4.39M ops/sec** (~0.0002ms), `healCodeModeScript` at **~596,766 ops/sec** (~0.0017ms no-op fast path) / **~77,598 ops/sec** (~0.0151ms import rewrite), `validateSandboxCode` at **~147,526 ops/sec** (~0.0070ms), `callTool mj_execute_code` (warm worker scalar) at **~700 ops/sec** (~1.51ms), warm worker RPC at **~425 ops/sec** (~2.46ms), and 4x concurrent burst at **~180 ops/sec** (~6.03ms).

To run the benchmarking suite locally:

```bash
pnpm run bench
```

### Testing

Extensively tested across two frameworks:

| Suite                     | Command             | Covers                                                                                                                                                  |
| ------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vitest (unit/integration) | `pnpm test`         | Extensive Vitest unit and integration suite with strict quality gates (database, tools, resources, handlers, security, GitHub, vector search, codemode) |
| Playwright (e2e)          | `pnpm run test:e2e` | HTTP/SSE transport, auth, sessions, CORS, security headers                                                                                              |

```bash
pnpm test          # Unit + integration tests
pnpm run test:e2e  # End-to-end HTTP/SSE transport tests
```

### Security

> [!NOTE]
> When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.

- **Deterministic error handling** - Every tool returns structured `{success, error, code, category, suggestion, recoverable}` responses with actionable context — no raw exceptions, no silent failures, no misleading messages
- **Local-first** - All data stored locally, no external API calls (except optional GitHub)
- **Input validation** - Zod schemas, content size limits, SQL injection prevention, and per-response 128-bit nonce `<untrusted_remote_content_<32-hex>>` prompt-injection boundary tagging
- **Path traversal protection** - `ALLOWED_IO_ROOTS` sandbox containment with URL-decode/symlink verification and backup path validation
- **Multi-tenant & filter enforcement** - End-to-end `workspace_id` isolation across SQLite and Vector search, plus execution-layer `--tool-filter` enforcement across `tools/call`, Code Mode (`mj.*`), and fallback handlers
- **MCP 2025-11-25 annotations & icons** - Behavioral hints (`readOnlyHint`, `destructiveHint`, etc.) and capability icons
- **HTTP transport hardening** - OAuth 2.1 `tokenClaims` propagation, principal-bound stateful sessions (`100` max active sessions), comprehensive security headers, configurable multi-origin CORS, 1MB body/stream limit, built-in per-IP rate limiting (100 req/min, keyed by SHA-256 of client IP), server timeouts, HSTS (opt-in), 30-min session timeout, and localhost-bound metrics (`METRICS_EXPORT=prometheus` automatically starts the standalone metrics server on `127.0.0.1:9465`, customizable via `MJ_METRICS_PORT` and `MJ_METRICS_HOST`, in addition to mounting `/metrics` on the HTTP transport)
- **Token scrubbing** - GitHub tokens and credentials automatically redacted from error and audit logs

### Data & Privacy

- **Single SQLite file** - You own your data
- **Portable** - Move your `.db` file anywhere
- **Soft delete** - Entries can be recovered
- **Auto-backup on restore** - Never lose data accidentally

---

## 📚 Documentation & Resources

- **[GitHub Wiki](https://github.com/neverinfamous/memory-journal-mcp/wiki)** - Complete documentation
- **[Session Briefings Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Session-Briefings)** - Adaptive briefing anatomy, 14-day graph pivots, stale-anchor lifecycle, and zero-waste tuning
- **[Repo Maps Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Repo-Maps)** - Live file trees, single-pass git recency, SQLite entry-anchor rollups, curated/header labels, and code-map discovery
- **[Audit-Driven Trust Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Audit-Driven-Trust)** - Dynamic `0.00–1.00` assurance scoring (`audit_runs`), `501`-commit Git SHA-ancestry decay, `audit_profile` configuration, and auto-computed commit `--confidence`
- **[Examples & Deployment Templates](./examples/README.md)** - Prometheus/Grafana/Loki/Datadog stack, Keycloak OAuth 2.1, YAML config, and portable CMS automation/hook templates (`examples/automations/`)
- **[Automations Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)** - Nightly CMS consolidation (`CMS-02`), REM self-healing supervisor (`CMS-04`), optional Experience-Plane friction triage (`CMS-11`), and cross-client scheduling
- **[Deployment Guide](https://github.com/neverinfamous/memory-journal-mcp/wiki/Deployment)** - CI/CD pipeline, environments, and version bump checklist
- **[Docker Hub](https://hub.docker.com/r/writenotenow/memory-journal-mcp)** - Container images
- **[npm Package](https://www.npmjs.com/package/memory-journal-mcp)** - Node.js distribution
- **[Issues](https://github.com/neverinfamous/memory-journal-mcp/issues)** - Bug reports & feature requests

---

## 📄 License

MIT License - See [LICENSE](./LICENSE) file for details.

## 🤝 Contributing

Built by developers, for developers. PRs welcome! Ensure all unit and E2E tests, linting, and typechecks pass. See [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) for guidelines.

_Upgrading from an earlier version?_ Your existing SQLite database is automatically migrated on startup.
