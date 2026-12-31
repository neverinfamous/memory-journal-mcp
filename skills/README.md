# Memory Journal MCP Agent Skills

This directory contains path-neutral, SEP-2640 compliant AI agent skills bundled in the `memory-journal-mcp` npm package (`package.json` `files`). `memory-journal-mcp` serves these bundled skills read-only over MCP (`skills/list`, `skills/get`, and `skill://<name>/SKILL.md` resources) via `SkillCatalog.attach(server)`.

## Available Skills

| Skill | npm Packaged (`package.json`) | Ownership | Description |
| --- | --- | --- | --- |
| **`memory-journal-mcp`** | Yes (`skills/memory-journal-mcp/`) | Repo-owned (`memory-journal-mcp`) | Code Mode (`mj_execute_code`) contracts, multi-repo briefing/agent-context isolation, graph-first hybrid recall, 7-dimension entries, relationships, and session summary standards. |
| **`opentelemetry`** | Yes (`skills/opentelemetry/`) | Repo-owned (`memory-journal-mcp`) | OpenTelemetry OTLP traces/metrics/logs (JS SDK `3.2+` / `0.303+`, `gen_ai.*`/`mcp.*` + `params._meta`, native Cloudflare Workers OTel), Prometheus `:9465` hygiene, and cardinality controls. |
| **`datadog`** | Yes (`skills/datadog/`) | Hybrid (`SKILL.md` + `NOTICE.md` repo-owned; sub-skills + `LICENSE` synced upstream) | Datadog `pup` CLI (`v3.4.0+`), OpenMetrics v2 scraping, `memory-journal-mcp` dashboard integration, and SEP-2640 conformed `dd-*` sub-skills (see `datadog/NOTICE.md`). |

## Installation

Copy the desired skill folders into your AI assistant's skills directory (Antigravity, Cursor, Claude Code, etc.):

```bash
cp -r skills/memory-journal-mcp <your-agent-skills-directory>/
cp -r skills/opentelemetry <your-agent-skills-directory>/
cp -r skills/datadog <your-agent-skills-directory>/
```

```powershell
Copy-Item -Recurse skills/memory-journal-mcp <your-agent-skills-directory>/
Copy-Item -Recurse skills/opentelemetry <your-agent-skills-directory>/
Copy-Item -Recurse skills/datadog <your-agent-skills-directory>/
```
