---
name: datadog
metadata:
  version: "3.4.2"
  tags: "agent-skill"
compatibility: "pup CLI (v3.4.0+ recommended), Node.js 22+ for npx @datadog/pup, Docker"
description: |
  Datadog monitoring, dashboards, APM, logs, RUM, SLOs, Audit Trail, downtimes, Agent integration configs, and `pup` CLI workflows, including the Datadog dashboards and OpenMetrics integration shipped with memory-journal-mcp. Use when working with Datadog resources, `DD_API_KEY`, `pup`, Datadog app URLs, or Datadog container integrations. Do NOT trigger for generic observability/tracing without Datadog explicitly mentioned (use opentelemetry instead).
references:
  - dd-pup
  - dd-monitors
  - dd-logs
  - dd-audit
  - dd-docs
  - dd-apm
  - agent-observability
  - dd-apps
  - dd-browser-sdk
  - dd-security
  - dd-software-delivery
---

# Datadog Skills

Guide for interacting with Datadog through the `pup` CLI, configuring Datadog Agent integrations, and using the Datadog assets that ship with `memory-journal-mcp`. Based on the upstream `datadog-labs/agent-skills` collection (MIT, see `LICENSE`); this root file is the memory-journal-mcp edition, and a few sub-skill frontmatter fields were adjusted only to satisfy SEP-2640 skill-discovery rules (`name` matches its directory, `description` <= 1,024 chars). Load specialized sub-skills as needed: [`dd-pup`](dd-pup/SKILL.md), [`dd-monitors`](dd-monitors/SKILL.md), [`dd-logs`](dd-logs/SKILL.md), [`dd-audit`](dd-audit/SKILL.md), [`dd-docs`](dd-docs/SKILL.md), [`dd-apm`](dd-apm/SKILL.md), [`dd-browser-sdk`](dd-browser-sdk/SKILL.md), [`dd-apps`](dd-apps/datadog-app/SKILL.md), [`dd-security`](dd-security/csm/ownership-agent/SKILL.md), [`agent-observability`](agent-observability/), and [`dd-software-delivery`](dd-software-delivery/).

## Security Gates (CRITICAL)

> [!CAUTION]
> **HITL GATE**: Stop and ask the user for explicit confirmation before:
>
> - Creating or modifying downtimes (`pup downtime create`)
> - Muting/deleting monitors or modifying production dashboards/alerting state
> - Trusting unlisted hostnames via `--trust-site` or `trusted_sites` (verify the exact hostname first so API credentials never leak to a lookalike host)
>
> - **Secrets**: Never log, echo, or commit `DD_API_KEY` or `DD_APP_KEY`; configure secrets via env vars or CI secret stores outside the agent session.
> - **Agent Auto-Approval Hazard**: When `pup` detects an agent environment, it defaults to JSON output and auto-approves confirmation prompts unless `--no-agent` or `--read-only` is passed. Always pass `--read-only` for read-only investigations and obtain HITL approval before running mutating commands.

Required auth env vars (when not using `pup auth login` OAuth2): `DD_API_KEY`, `DD_APP_KEY`, and `DD_SITE` (`datadoghq.com`, `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `uk1.datadoghq.com`, `ddog-gov.com`).

## 1. Using the `pup` CLI

Run `pup --version` and `pup <command> --help` before assuming subcommand syntax; installed versions differ (`pup docs api`, `pup dashboards diff`, `pup logs patterns`, `pup logs saved-views`, `pup agent schema`, `pup setup` require `pup v2.x+`, while `v3.0.0+` introduces a breaking `pup notebooks` rewrite).

- **Datadog App URLs**: Prefer `pup` over browser automation for Datadog links (notebooks, dashboards, monitors, logs, metrics, traces, SLOs, incidents, audit logs) unless visual UI inspection is explicitly requested.
- **Discovery Order**: Check conversation context first -> run discovery (`list`/`search`) when IDs/tags are missing -> ask the user if ambiguous -> run the target command without speculative placeholders.

| Task | Command |
|---|---|
| Search error logs | `pup logs search --query "status:error" --from 1h` |
| List / diff monitors | `pup monitors list` / `pup monitors diff <id> monitor.json` |
| Schedule downtime | `pup downtime create --file downtime.json` |
| Live dashboard URL (`v2.x+`) | `pup dashboards url <id> --from now-1h --to now --live true` |
| Slow traces (`@duration` in ns: `500ms = 500000000`) | `pup traces search --query "service:<svc> @duration:>500000000" --from 1h` |
| Query metrics | `pup metrics query --query "avg:system.cpu.user{*}"` |
| Audit logs & auth status | `pup audit-logs search --query "@action:deleted" --from 24h` / `pup auth status` |

- **Core Flags**: `-o json`, `--jq "<expr>"`, `--org <name>`, `--read-only` (blocks create/update/delete), `--no-agent`, `--trust-site`, and `-y` / `--yes` (`v3.2.0+` adds `--enable-pii-redaction` / `PUP_ENABLE_PII_REDACTION` / `DD_ENABLE_PII_REDACTION=true` / `enable_pii_redaction: true` in `config.yaml` to redact PII/secrets via `flare-redact` before `--jq` and output formatting).
- **Auth Lifecycle**: `pup auth login [--site <site>] [--org <name>]`, `pup auth status`, `pup auth refresh`, `pup auth test` (tokens last ~1h; `401` triggers refresh, `403` means a missing scope such as `--extra-scopes`).
- **Cost Cloud Configs**: Always use `pup costs datadog <aws|azure|gcp>-config ...` (`cost` is an alias of `costs`; omitting `datadog` is invalid).
- **Distribution & `v2.7–v3.4.0` Changes**: `pup` ships via npm (`npx @datadog/pup`, requires **Node.js 22+**) alongside WASI and browser WASM artifacts. `v2.7.x`–`v3.0.0` added shared `--output markdown`, `--read-only` blocking `clone`, unauthenticated local discovery, `usage monthly-resources`, v2 AWS integration API, and a **breaking `pup notebooks` rewrite** (legacy cell JSON payloads and `--markdown` flags rejected; `update` is metadata-only, appending moved to `pup notebooks append`, content commands use Markdown `--file` + `--output markdown`). `v3.0.2`–`v3.2.3` added opt-in `--enable-pii-redaction` (`v3.2.0`), `pup notebooks open`/`editor` (`v3.2.2`), `pup inference benchmarks` (`v3.1.0`), stable RUM session timeseries (`v3.0.4`), Profiling API (`v3.2.2`), Live Debugger line probes (`v3.2.1`), IDP multi-hop includes & `kind_counts` (`v3.2.2`–`v3.2.3`), `has_more_results` parity (`v3.2.2`), action connection/app-key-registration (`v3.0.3`), dynamic zsh completions (`v3.1.0`), and updated default OAuth scopes. `v3.2.4`–`v3.4.0` added `pup widgets search` across dashboards/notebooks (`v3.2.8`), `pup notebooks` folder commands (`v3.2.4`), Error Tracking generated issue commands (`v3.2.7`–`v3.2.8`), stable AI Guard evaluate, Bits Security Analyst org context, and security findings automation rules (`v3.3.0`), live cached widget schemas, expanded `query_table`, and group-nested widget support (`v3.4.0`), `logs` Flex fallback in `metadata.warnings` (`v3.3.0`), removed the deprecated Change Management API (`v3.2.5`), and added default OAuth scopes (`events_write_pipelines`, `ai_guard_evaluate`, `security_pipelines`, `bits_security_analyst_config_write`, `mcp_write`).

## 2. Dashboard Management

### Backup & Immutable Snapshot Pattern

Strip API-only response fields before writing portable backups (`id`, `author_handle`, `author_name`, `created_at`, `modified_at`, `url`, `experience_type`), and strip org-specific widget `widgets[].id` (and nested group `definition.widgets[].id`) fields. Omitting `id` makes backups environment-agnostic, so updates must resolve the target `id` via `pup dashboards list -o json` (and preserve `layout_type`, `reflow_type`, and recursive widget `layout` coordinates):

```bash
pup dashboards get <id> --read-only -o json --jq '{title, description, widgets: (.widgets | map(del(.id) | if .definition.widgets then .definition.widgets |= map(del(.id)) else . end)), template_variables, layout_type, notify_list, reflow_type} + (if .pause_auto_refresh != null then {pause_auto_refresh} else {} end)' > dashboard.json
```

- **Metric Tag-Filter Boolean Syntax**: Inside `{...}` metric tag scopes, **never** mix comma-separated clauses with Boolean `OR` or parentheses (for example `{$scope,(tool:a OR tool:b)}` fails when `$scope` is non-`*`); use explicit `AND` (`{$scope AND (tool:a OR tool:b)}`).

### Upload Pattern & `$scope` Safety

```bash
pup dashboards diff <id> dashboard.json      # Preview diff (v2.x+)
pup dashboards update <id> --file dashboard.json -y
```

> [!CAUTION]
> **`$scope` Variable Safety**: When building dashboard JSON programmatically (for example with `node -e` in PowerShell or another shell that expands variables), `$scope` inside queries such as `avg:metric{$scope}` can be stripped. Build it as `String.fromCharCode(36) + 'scope'` or write the JSON to a file first.

## 3. Memory Journal MCP Datadog Integration

The `memory-journal-mcp` project repository ships a ready-made Datadog setup (these files live in the repository, not in the npm package):

| Asset | Purpose |
|---|---|
| `examples/observability/datadog-dashboard.json` | Portable overview dashboard: tool calls, token volume, latency percentiles, resource reads, audit/error logs |
| `examples/observability/datadog-ai-dashboard.json` | Portable AI-efficiency dashboard: token-to-call ratios, error rates, cost estimation |
| `examples/observability/datadog-labels.yml` | Compose overlay adding Datadog OpenMetrics Autodiscovery v2 labels and log metadata |
| `test-server/infrastructure/config/datadog-integration-configs/` | Static Agent check configs for the test stack: `openmetrics.d/`, `memory_journal_logs.d/` (audit and agent-issue JSONL), host checks such as `memory.d/` |
| `test-server/infrastructure/scripts/backup-dashboards.mjs` / `upload-dashboards.mjs` | Back up and upload the two dashboards via `pup` (reads `DD_DASHBOARD_ID_OVERVIEW` / `DD_DASHBOARD_ID_AI` or discovers dashboard IDs by title via `pup --read-only dashboards list -o json`) |

- **Metrics**: Standalone Prometheus endpoint `http://<host>:9465/metrics` (`--metrics-export prometheus`, `MJ_METRICS_PORT`), namespace `memory_journal_mcp`. It binds to loopback by default; a non-loopback bind requires a real `MCP_AUTH_TOKEN` (fail-closed). The Autodiscovery labels in `datadog-labels.yml` send that token as a Bearer `Authorization` header; the static test-stack `openmetrics.d/conf.yaml` has no `headers` block and scrapes unauthenticated, so it relies on a loopback or host-network bind (add a `headers` block for token-protected endpoints). The static test-stack configs also use sample `reported_hostname`, `env`, and tag values; adjust them for your environment. With OAuth 2.1 enabled and no static token, the standalone port is skipped, so scrape the OAuth-protected `/metrics` on the HTTP transport with an `audit`-scoped token instead.
- **Logs**: Ship `mcp-audit.jsonl` (`log_type:mcp_audit`) and `agent-issues.jsonl` (`log_type:agent_issues`) with `service:memory_journal_mcp` / `source:memory_journal_mcp`.
- **Cardinality**: Resource-read metrics strip `?query` and `#fragment` from URIs, so session URIs do not exhaust series limits.

## 4. Integration Configuration Anti-Patterns

- **No Duplicate Autodiscovery**: Never combine static `conf.d/<check>.d/conf.yaml` files with Docker Autodiscovery labels (`com.datadoghq.ad.check_names`) for the same integration; it doubles check execution and skews alerts. Reserve static `conf.yaml` for host-level system checks (`cpu`, `memory`, `disk`) or endpoints without an AD container check.
- **OpenMetrics v2 & Cardinality Caps**: Use OpenMetrics v2 (`openmetrics_endpoint`, never legacy v1 `prometheus_url`, which emits `_total` instead of `.count`), set `timeout: 10` so hung endpoints cannot stall the check cycle, and set `max_returned_metrics: 10000` (the default `2000` cap silently truncates MCP servers with ~1,700+ pre-registered tool series).
- **Satellite Agent Isolation (`DD_CONTAINER_INCLUDE` / `DD_CONTAINER_EXCLUDE`)**: Co-located agents running `DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL=true` over `/var/run/docker.sock` double-ship logs and container metrics unless bidirectionally isolated. Never use unanchored regexes (`name:datadog` also matches `my-datadog`). On a satellite stack, set `DD_CONTAINER_INCLUDE=name:^<prefix>-.*` + `DD_CONTAINER_EXCLUDE=name:.*`; on the primary agent, anchor exclusions with `DD_CONTAINER_EXCLUDE=name:^<prefix>-.*`.

## 5. Containerized Agent Hardening (Docker Hosts, incl. WSL2)

| Setting | Minimum / Value | Rationale |
|---|---|---|
| `stop_grace_period` | `30s` | Lets the agent flush buffers before SIGKILL |
| `mem_limit` | `1536m` | A full-stack agent (APM + Process + eBPF + Logs + 5+ checks) approaches 1 GB under spikes |
| `pid: host` | Required | Accurate host/container process collection |
| `cgroupns_mode: host` | `cgroup: host` or Daemon config | Docker Compose v5+ rejects `cgroupns_mode` in Compose YAML; use `cgroup: host` in Compose YAML or set `"default-cgroupns-mode": "host"` in `/etc/docker/daemon.json` |

- **Deprecated/Invalid Env Vars**: Do not set `DD_EXTRA_PERFORMANCE_METRICS` (Datadog Agent 7.x logs it as an unknown environment variable).
- **Distroless & Slim Healthchecks**: `grafana/loki` 3.6+ is distroless (`healthcheck: { disable: true }` plus an external check); slim `grafana/alloy` lacks `wget`/`curl` (use `grep -q ':PORT_HEX' /proc/net/tcp /proc/net/tcp6 || exit 1`; Go services often bind IPv6 dual-stack).
- **WSL2 Inotify Log Tailing**: Linux `inotify` does not fire when native Windows processes write over a 9P bind mount, which stalls the Agent log tailer. Restart the agent container to force a rescan, or run the writer natively inside WSL2.

## 6. Related Skills

- **`opentelemetry`** (bundled): OTLP export, `gen_ai.*` semantic conventions, cumulative-monotonic-sum invariants, and Prometheus `/metrics` formatting.
- **`memory-journal-mcp`** (bundled): Code Mode contracts and session workflows for the journal server whose telemetry these dashboards visualize.
