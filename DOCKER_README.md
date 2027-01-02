# Memory Journal MCP Server

[![npm](https://img.shields.io/npm/v/memory-journal-mcp)](https://www.npmjs.com/package/memory-journal-mcp) [![Docker Pulls](https://img.shields.io/docker/pulls/writenotenow/memory-journal-mcp)](https://hub.docker.com/r/writenotenow/memory-journal-mcp) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-Published-green)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.neverinfamous/memory-journal-mcp) [![GitHub Stars](https://img.shields.io/github/stars/neverinfamous/memory-journal-mcp?style=social)](https://github.com/neverinfamous/memory-journal-mcp)
![Coverage](https://img.shields.io/badge/Coverage-89.91%25-green.svg) ![E2E](https://img.shields.io/badge/E2E-562%20passing%20%C2%B7%200%20skipped-blue.svg) [![CI](https://github.com/neverinfamous/memory-journal-mcp/actions/workflows/gatekeeper.yml/badge.svg)](https://github.com/neverinfamous/memory-journal-mcp/actions/workflows/gatekeeper.yml)

**[GitHub](https://github.com/neverinfamous/memory-journal-mcp)** • **[Wiki](https://github.com/neverinfamous/memory-journal-mcp/wiki)** • **[Changelog](https://github.com/neverinfamous/memory-journal-mcp/blob/main/CHANGELOG.md)** • **[Release Article](https://adamic.tech/articles/memory-journal-mcp-server)**

> Private, encrypted SQLite project memory — portable across Claude, Cursor, Copilot, Antigravity, and any MCP client. Recall decisions, load adaptive briefings, and coordinate GitHub work without rebuilding history.

**Experience context-aware development:**

- _"Why did we choose SQLite over Postgres last month?"_ (Semantic search)
- _"Triage the top Kanban ticket with `/issue-commander`."_ (GitHub ops)
- _"Who touched the auth module recently?"_ (Team analytics)
- _"Commit and log a structured entry via `commit` or `create_entry`."_ (Lifecycles)
- _"Graph my last 10 architectural decisions."_ (Knowledge graph)

**[See complete examples & prompts →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Examples)** • **[Deployment Templates (Observability, Keycloak OAuth, YAML)](https://github.com/neverinfamous/memory-journal-mcp/tree/main/examples)**

---

## 🎯 What Sets Us Apart

**MCP Tools** · **Workflow Prompts** · **Resources** · **Tool Groups** · **Code Mode** · **Cognitive Automations (CMS)** · **GitHub Commander** (Issue Triage, PR Review, Milestone Sprints, Security/Quality/Comments/Perf Audits) · **GitHub Integration** (Issues, PRs, Actions, Kanban, Milestones, Insights) · **Team Collaboration** (Shared DB, Vector Search, Cross-Project Insights)

| Feature | Description |
| --- | --- |
| **Session Intelligence** | Adaptive briefings and live repo/code maps (`memory://repo-map/{+repo}` / `admin repo-map` CLI). |
| **Cognitive Automations** | Nightly consolidation (`CMS-02`), soft-delete audit (`CMS-04`), and `agent-friction` triage (`CMS-11`). |
| **GitHub Integration** | Issues, PRs, Actions, Kanban boards, milestones, and multi-repo switching. |
| **Knowledge & Search** | Hybrid search, Mermaid relationship graphs, and auto-pruning of low-value entries. |
| **Code Mode** | Sandboxed multi-step execution to reduce token usage. |
| **Team Collaboration** | Shared databases, cross-project insights, and RBAC. |
| **Multi-Tenant Workspaces** | Per-project isolation in one SQLite DB via `workspace_id` and `PROJECT_REGISTRY`. |
| **Data & Architecture** | Safe schema exports, Markdown sync, encryption, and automated backups. |
| **Agent Collaboration** | Shared context, suggested rules, and automated issue/PR workflows. |

---

### Isolate Environments with Multi-Tenancy

Memory Journal isolates project journals inside one SQLite database via `workspace_id`.

- **Auto-Resolution:** Matches `project_number` against `PROJECT_REGISTRY` or `process.cwd()` (stdio only), then `DEFAULT_WORKSPACE_ID` (`default`).
- **Data Partitioning:** CRUD, soft-delete/restore, FTS5, semantic search, recall feedback, and analytics enforce `workspace_id`. Read/search accept `"*"`; `create_entry` and `record_search_feedback` reject `"*"`; `update_entry` (`"*"` + `target_workspace_id`) moves entries; delete/restore/batch-delete match by ID on `"*"`.
- **Server Config:** `--default-workspace-id` (`DEFAULT_WORKSPACE_ID`) overrides `default`.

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

> **Tip:** For copy-pasteable `AGENTS.md` / `GEMINI.md` Code Mode & journal write rules (which stay pinned across context compaction), see **[Recommended Agent Rules →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Agent-Rules)**.

---

### 🎯 Control Access with Tool Filtering

> **Important:** All presets always include `mj_execute_code` and `update_configuration` as escape hatches.

Set via CLI > env > config: `--tool-filter <filter>` · `MEMORY_JOURNAL_MCP_TOOL_FILTER` (`TOOL_FILTER` ignored) · `"toolFilter"` in `memory-journal.config.{yaml,yml,json}`.

| Filter | Use Case |
| --- | --- |
| `full` | All tools (default) |
| `starter` | Core + search + codemode |
| `essential` | Minimal footprint |
| `codemode` | Code Mode sandbox only (`mj_execute_code`, `update_configuration`) |
| `readonly` | Exposes `core`, `search`, `analytics`, `relationships`, `io`, `git`, `codemode`, dropping non-`readOnlyHint` tools (`update_configuration` and `mj_execute_code` stay registered). |
| `-write` | Exclude all mutating tools (`+write` re-enables) |
| `-github` | Exclude a group |
| `-github,-analytics` | Exclude multiple groups |

**Filter Syntax:** `shortcut` or `group` or `tool_name` (whitelist mode) · `-group` / `-write` (disable) · `-tool` (disable tool) · `+tool` / `+write` (re-enable)

**Custom Selection:** List individual tool names to create your own whitelist: `--tool-filter "create_entry,search_entries,semantic_search"`

**Groups:** `core`, `search`, `analytics`, `relationships`, `io`, `admin`, `github`, `git`, `backup`, `team`, `codemode`

**[Complete tool filtering guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Tool-Filtering)**

## 📋 Unlock Core Capabilities

### 🛠️ **MCP Tools**

| Group | Description |
| --- | --- |
| `codemode` | Code Mode (sandboxed code execution) 🌟 **Recommended** |
| `core` | Entry creation/read/history, tags, anchor staleness, test |
| `search` | Text search, date range, semantic, vector stats, deleted entries, cross-team, recall feedback (`record_search_feedback`) |
| `analytics` | Statistics, cross-project insights |
| `relationships` | Link/unlink entries, visualize graphs (`include_content: false` default, `source: "team"`) |
| `io` | JSON/Markdown export, Markdown directory import/export, and external import (Notion, Obsidian, Logseq) |
| `admin` | Update configuration, project registry, update, delete, restore, rebuild/add to vector index, merge tags, audit log, auto-prune, optimize_database, get_consolidation_plan, bulk ops |
| `github` | Issues, PRs, context, Kanban & **Project creation**, **Milestones**, **Insights**, **issue lifecycle**, **Copilot Reviews** |
| `git` | Commit history, search, release info, patterns, staleness, audit-driven trust |
| `backup` | Backup, list, restore, cleanup |
| `team` | CRUD, search, stats, relationships, IO, backup, vector search, cross-project insights, matrix, RBAC members, author aliases (requires `TEAM_DB_PATH`) |

**[Complete tools reference →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Tools)**

### 🎯 **Workflow Prompts**

Workflow prompts for session briefing, standup/retro prep, goal tracking, PR & issue command, session summaries, journal optimization, CMS REM supervision (`cms-rem-supervisor`), architecture code maps (`maintain-code-map`), adversarial plan reviews, polyglot code/comments/security/performance audits (`typescript`, `python`, `powershell`, `go`, `rust`), audit onboarding (`onboard-audit`), and secure commits. **[Prompts guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Prompts)** • **[Automations guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)**

### 📡 **Resources**

Comprehensive access to internal state via resources (`memory://briefing`, `memory://repo-map`, `memory://workflows`, `memory://rules`, `memory://skills`, `memory://health`, `memory://help`, `memory://help/audit/{lang}`, `memory://staleness`, `memory://graph`, GitHub status/milestones, team stats, metrics/latency, and more) plus dynamic repo variants for cross-repo targeting (like `memory://briefing/{+repo}`, `memory://repo-map/{+repo}`, `memory://agent-context/{+repo}`, `memory://graph/{+repo}`, or `memory://kanban/{+repo}/{project_number}`). **[Resources documentation →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Resources)** • **[Repo Maps guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Repo-Maps)**

### ⚡ Cut Token Usage with Code Mode

Code Mode (`mj_execute_code`) runs multi-step journal operations in one sandboxed call, avoiding repeated tool schema overhead. Code executes in a **pre-warmed `worker_threads` V8 isolate pool + secondary `vm.createContext` boundary** with full `mj.*` API access:

- **V8 & Prototype Lockdown** — Disables `eval()`/`Function()` string codegen (`codeGeneration: { strings: false, wasm: false }`), nullifies `Proxy`, freezes built-in prototypes and `mj.*` bindings, and neuters `.constructor` chains across inner and outer realms.
- **Lexical Validation & RPC Allowlist** — Enforces 50KB code caps, blocks `require()`, `import()`, `process`, `Reflect.*`, `Symbol.*`, prototype mutators, and filesystem/network access, and validates `mj.*` calls against `Object.hasOwn()` and active `--tool-filter` rules (`readonly` restricts `mj.*` to `readOnlyHint: true`).
- **Resource & Egress Bounds** — Enforces 60 executions/min rate limits, 32-RPC concurrency / 5MB (depth-64) arg caps, bounded async timers (30s default timeout), and 100KB egress compaction (`CODE_MODE_MAX_RESULT_SIZE`).

**[Complete Code Mode guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Code-Mode)**

---


## 🚀 Quick Start (2 Minutes)

**Prerequisites:** Docker installed and running · ~250MB disk space · **[Full Installation Guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Installation)**

### 1. Pull the Image

```bash
docker pull writenotenow/memory-journal-mcp:latest
```

Or run with [Docker Compose](https://github.com/neverinfamous/memory-journal-mcp/blob/main/docker-compose.yml) (`docker compose up -d`). The image sets `DB_PATH=/app/data/memory_journal.db` and `MCP_HOST=0.0.0.0`; non-loopback binds still require `MCP_AUTH_TOKEN` or OAuth.

### 2. Create Data Directory

```bash
mkdir data
# On Linux/WSL2 bind mounts, match the non-root container UID/GID to avoid EACCES:
chown 1001:1001 data
```

### 3. Add to Your MCP Client (Cursor, Antigravity, Windsurf)

Add this to your `~/.cursor/mcp.json`, Claude Desktop config, or equivalent:

#### Basic Configuration

> 💡 **Tip:** `npx memory-journal-mcp project create <name> --path <path> [--number <project-number>]` updates `projectRegistry` in `memory-journal.config.json` (default `~/.gemini/config/memory-journal.config.json`, or `MEMORY_JOURNAL_CONFIG`); a client `PROJECT_REGISTRY` env var overrides it.

```json
{
  "mcpServers": {
    "memory-journal-mcp": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-v", "./data:/app/data",
        "-e", "GITHUB_TOKEN", "-e", "ALLOWED_IO_ROOTS",
        "-e", "PROJECT_REGISTRY={\"my-repo\":{\"path\":\"/app/repo\",\"project_number\":1}}",
        "-v", "/path/to/your/repo:/app/repo:ro",
        "writenotenow/memory-journal-mcp:latest"
      ],
      "env": {
        "GITHUB_TOKEN": "ghp_your_token_here",
        "ALLOWED_IO_ROOTS": "/app/repo"
      }
    }
  }
}
```

#### Advanced Configuration (Recommended)

```json
{
  "mcpServers": {
    "memory-journal-mcp": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-v", "./data:/app/data",
        "-e", "GITHUB_TOKEN", "-e", "TEAM_DB_PATH", "-e", "PROJECT_REGISTRY",
        "-e", "ALLOWED_IO_ROOTS", "-e", "AUTO_REBUILD_INDEX", "-e", "EMBEDDING_MODEL",
        "-e", "CODEMODE_INTERNAL_FULL_ACCESS",
        "-e", "RULES_FILE_PATH", "-e", "SKILLS_DIR_PATH",
        "-e", "MEMORY_JOURNAL_WORKFLOW_SUMMARY", "-e", "AUDIT_LOG_PATH", "-e", "TEAM_AUTHOR",
        "-v", "/path/to/shared/team.db:/app/data/team.db:rw",
        "-v", "/path/to/your/projects:/app/projects:ro",
        "-v", "/path/to/rules.md:/app/rules.md:ro",
        "-v", "/path/to/skills:/app/user-skills:ro",
        "writenotenow/memory-journal-mcp:latest",
        "--tool-filter", "codemode"
      ],
      "env": {
        "GITHUB_TOKEN": "ghp_your_token_here",
        "TEAM_DB_PATH": "/app/data/team.db",
        "PROJECT_REGISTRY": "{\"my-repo\":{\"path\":\"/app/projects/repo1\",\"project_number\":1},\"other-repo\":{\"path\":\"/app/projects/repo2\",\"project_number\":5}}",
        "ALLOWED_IO_ROOTS": "/app/projects,/app/data,/app/user-skills",
        "AUTO_REBUILD_INDEX": "true",
        "EMBEDDING_MODEL": "Xenova/all-MiniLM-L6-v2",
        "CODEMODE_INTERNAL_FULL_ACCESS": "true",
        "RULES_FILE_PATH": "/app/rules.md",
        "SKILLS_DIR_PATH": "/app/user-skills",
        "MEMORY_JOURNAL_WORKFLOW_SUMMARY": "/deploy: prod deployment | /audit: security scan",
        "AUDIT_LOG_PATH": "/app/data/mcp-audit.jsonl",
        "TEAM_AUTHOR": "your_username"
      }
    }
  }
}
```

#### 📋 Customizing the Session Briefing

The `memory://briefing` resource (~1k–1.4k tokens) suppresses `0`/`false` sections and surfaces `Config` alerts, `Assurance` trust rollups, `Vector Maintenance` notices, 14-day graph pivots (active threads, blockers, decision conflicts, stale anchors, dirty-file overlap), and `History-Impact` commit velocity. Tune three dimensions:

- **Focus** — `MEMORY_JOURNAL_MCP_TOOL_FILTER` (CLI: `--tool-filter`, config file key: `"toolFilter"`): `full` (default), `starter`, `essential`, `readonly`, or `codemode`
- **Journal Content** — `BRIEFING_ENTRY_COUNT`, `BRIEFING_SUMMARY_COUNT`, `BRIEFING_COMMIT_COUNT`, `BRIEFING_IMPORTANCE_THRESHOLD`, `BRIEFING_INCLUDE_TEAM`, `BRIEFING_GRAPH`, `BRIEFING_INSIGHTS`
- **GitHub Enrichment** — `BRIEFING_ISSUE_COUNT`, `BRIEFING_PR_COUNT`, `BRIEFING_PR_STATUS`, `BRIEFING_MILESTONE_COUNT`, `BRIEFING_WORKFLOW_COUNT`, `BRIEFING_WORKFLOW_STATUS`, `BRIEFING_COPILOT_REVIEWS`

Set `RULES_FILE_PATH` and `SKILLS_DIR_PATH` to surface agent rules and skills as companion resources. In multi-repo setups, agents read `memory://briefing/{+repo}` for repo-scoped context.

**[Session Briefings guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Session-Briefings)** • **[Repo Maps guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Repo-Maps)** • **[Audit-Driven Trust guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Audit-Driven-Trust)** • **[Customization & presets →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Configuration#session-briefing-customization)**

**Variants** (modify the config array above):

- **Minimal**: Remove `-e GITHUB_TOKEN`, repo mount, and `env` block.
- **Team**: Add `-e "TEAM_DB_PATH=/app/data/team.db"`.
- **Cross-Team**: Add `-e "ADDITIONAL_TEAM_DBS={\"other-team\":\"/app/data/other-team.db\"}"`.
- **Code Mode**: Add `"--tool-filter", "codemode", "--codemode-internal-full-access"`.
- **Briefing**: Add `-e "BRIEFING_ENTRY_COUNT=5"`.

### 4. Restart & Journal!

Restart Cursor or your MCP client and start journaling!

### 🔧 Configuration Highlights

- **`--config <path>`**: Load settings from `.yaml` or `.json` (see [`memory-journal-config-example.json`](https://github.com/neverinfamous/memory-journal-mcp/blob/main/memory-journal-config-example.json)). Use `--dump-config` to debug precedence.
- **`ALLOWED_IO_ROOTS` / `--allowed-io-roots`**: Comma-separated allowed filesystem paths (default: none — fail-closed in stdio; mandatory when `--transport http` is used).
- **`MCP_AUTH_TOKEN` / `MCP_AUTH_SCOPES`** (`--auth-token`, `--auth-scopes`): Static Bearer token and granted scopes (`read` default; use `full` for full access).
- **`MEMORY_JOURNAL_MCP_TOOL_FILTER` / `--tool-filter`**: Control tool exposure (`full`, `starter`, `essential`, `codemode`, `readonly`, `-github`; config key: `"toolFilter"`).
- **`MJ_DB_ENCRYPTION_KEY` / `DB_ENCRYPTION_KEY`**: Enables SQLCipher at-rest encryption.
- **`CODEMODE_INTERNAL_FULL_ACCESS`**: Allow Code Mode to bypass tool filters internally (`false`).
- **`DEFAULT_WORKSPACE_ID` / `--default-workspace-id`**: Default workspace for multi-tenant isolation (`default`).
- **`PROJECT_REGISTRY`**: Maps repo names to paths, optional project numbers, and optional `audit_profile`/`audit_matchers` for `workspace_id` resolution and multi-project routing.
- **`MCP_AGENT_HEALING` / `--no-agent-healing`**: Set `MCP_AGENT_HEALING=false` (or `--no-agent-healing`) to disable autonomous tool/parameter healing.
- **`MAX_TOOL_INPUT_ELEMENTS` / `--max-tool-input-elements`**: Max array/object elements in tool inputs (default: `25000`, `0` or `Infinity` = disabled).
- **`AUDIT_LOG_PATH` / `AUDIT_REDACT` / `AUDIT_READS` / `AUDIT_LOG_MAX_SIZE`** (`--audit-log`, `--no-audit-redact`, `--audit-reads`, `--audit-log-max-size`): JSONL audit log path (or `stderr`), redaction, read logging, and rotation size.
- **`ARCHIVE_OLDER_THAN_DAYS` / `PRUNE_OLDER_THAN_DAYS` / `HARD_DELETE_OLDER_THAN_DAYS` / `PRUNE_IMPORTANCE_THRESHOLD` / `PRUNE_EXCLUDE_TAGS` / `PRUNE_DRY_RUN`**: Control startup and `admin prune` auto-prune lifecycle (exempt `agent-friction,agent-friction-deferred` for triage). Test safely with `--prune-dry-run`.
- **`AUTO_UPGRADE_VECTORS` / `--auto-upgrade-vectors`**: Opt large (>1,000 entry) databases into throttled post-boot v1→v2 vector upgrades (`false`; small corpora <=1,000 entries auto-upgrade 15s post-boot).

For all environment variables and routing docs, see the **[Configuration Wiki](https://github.com/neverinfamous/memory-journal-mcp/wiki/Configuration)**.

### 🔄 Session Management & Nightly Automations (CMS)

1. **Session start** → `memory://briefing` (or `/{+repo}`) loads context; `SessionStart` hooks inject `workspace_id` + `project_number`.
2. **Summary & telemetry** → `/session-summary` logs handoffs; `logs/agent-issues.jsonl` and `PostToolUse` / `afterMCPExecution` hooks capture friction.
3. **Nightly CMS (`CMS-02` & `CMS-04`)** → run or schedule MCP prompts in **Cursor**, **Antigravity**, **Claude Code**, or **Windsurf**:
   - `/mcp:memory-journal-mcp:optimize-journal mode="full" autoRun="true" limit="0"` (`CMS-02`: backups, migration, Git/GitHub & staleness checks, compaction, defrag, prune, vector parity, `optimize_database`)
   - `/mcp:memory-journal-mcp:cms-rem-supervisor lookbackHours="24" autoRestore="true"` (`CMS-04`: soft-delete rollback, issue-log mining, self-healing)
   - **Optional `CMS-11` pattern**: tag friction via `commit --tags agent-friction` (protected by `PRUNE_EXCLUDE_TAGS`), then append `agent-friction-resolved` / `agent-friction-deferred`.

**[Complete Automations, Hooks & Scheduling Guide →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)**

### 🌐 Scale with HTTP/SSE Transport

For remote access or HTTP-compatible MCP hosts, the server supports stateful (SSE) and stateless HTTP modes.

> **Important:** In HTTP transport mode (`--transport http`), the server enforces three fail-closed startup guards: (1) explicit `ALLOWED_IO_ROOTS` / `--allowed-io-roots` is always required, (2) explicit authentication (`MCP_AUTH_TOKEN` / `--auth-token` or `--oauth-enabled`) is required when binding to a non-loopback address (`0.0.0.0`), and (3) explicit `PUBLIC_ORIGIN` / `--public-origin` is required when `--oauth-enabled` is bound to a non-loopback address.

```bash
docker run --rm -p 3000:3000 \
  -v ./data:/app/data \
  -e ALLOWED_IO_ROOTS="/app/data" \
  -e MCP_AUTH_TOKEN="your_secure_random_token" \
  -e MCP_AUTH_SCOPES="full" \
  writenotenow/memory-journal-mcp:latest \
  --transport http --port 3000 --server-host 0.0.0.0
```

- **Features**: OAuth 2.1, Security Headers, Rate Limiting, CORS, and more.
- **Stateless Mode**: Add `--stateless` to the command above.

**[See the full HTTP/SSE Transport & Endpoints documentation in the Wiki →](https://github.com/neverinfamous/memory-journal-mcp/wiki/HTTP-Transport)**

#### Maintenance & Scheduled Automation

Schedule nightly **[Agentic CMS Automations →](https://github.com/neverinfamous/memory-journal-mcp/wiki/Automations)** (`CMS-02` / `CMS-04`) in your MCP client, bootstrap local client configs via `npx -y memory-journal-mcp init --agent <client> [--register-project]`, or run zero-token one-shot maintenance CLI commands (`memory-journal-mcp admin backup`, `admin vacuum`, `admin prune`, `admin rebuild-index [--team] --all-workspaces`) from container cron / Kubernetes `CronJob` / host schedulers. See the **[CLI Reference →](https://github.com/neverinfamous/memory-journal-mcp/wiki/CLI#admin)**.

## 🔐 OAuth 2.1 Authentication

For production deployments, enable full OAuth 2.1 support on the HTTP transport (opt-in via `--oauth-enabled`). Features include RFC 9728/8414 discovery, JWKS token validation, and granular scopes.

**[See the OAuth 2.1 Setup Guide in the Wiki →](https://github.com/neverinfamous/memory-journal-mcp/wiki/HTTP-Transport#configuration-reference)**

## 🛡️ Image Security, Tags & Permissions

Multi-arch images (`linux/amd64`, `linux/arm64`) publish as `latest`, `v<version>`, and `sha-<short>` with SBOMs, build provenance, and Docker Scout CVE gating (pin `v<version>` in production rather than `:latest`). Containers run as non-root `appuser:appgroup` (UID/GID `1001`) with mode `700` on `/app/data` and `/app/logs`.

## 📄 License

MIT License - See [LICENSE](https://github.com/neverinfamous/memory-journal-mcp/blob/main/LICENSE)

_Upgrading?_ Your existing database is automatically migrated on startup.
