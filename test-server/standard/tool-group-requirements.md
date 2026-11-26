# Testing Prompts & Required Tool Groups

This document maps each standard testing prompt to the specific MCP tool groups that must be enabled (e.g., via `--tool-filter`) to execute the test successfully.

| Test Prompt | Required Tool Groups |
| ----------- | -------------------- |
| `test-config-reload.md` | `full` |
| `test-core-admin-backup.md` | `admin`, `backup`, `codemode`, `core`, `search` |
| `test-core-admin-batch.md` | `admin`, `codemode`, `core` |
| `test-core-admin-system.md` | `admin`, `codemode`, `core` |
| `test-core-crud-create.md` | `admin`, `codemode`, `core`, `github` |
| `test-core-crud-read.md` | `full` |
| `test-core-infra.md` | `analytics`, `codemode`, `core` |
| `test-core-io.md` | `codemode`, `io` |
| `test-core-project-admin.md` | `admin`, `codemode` |
| `test-core-relationships.md` | `codemode`, `relationships` |
| `test-core-search-filters-part1.md` | `full` |
| `test-core-search-filters-part2.md` | `full` |
| `test-core-search-fts.md` | `admin`, `analytics`, `codemode`, `core`, `search` |
| `test-core-semantic.md` | `admin`, `analytics`, `codemode`, `search` |
| `test-errors-boundaries.md` | `admin`, `analytics`, `backup`, `codemode`, `core`, `full`, `github`, `relationships`, `search`, `team` |
| `test-errors-prompts.md` | `admin`, `analytics`, `backup`, `codemode`, `core`, `full`, `github`, `relationships`, `search`, `team` |
| `test-github-issue-cycle.md` | `codemode`, `github` |
| `test-github-kanban.md` | `codemode`, `github` |
| `test-github-milestones.md` | `codemode`, `github` |
| `test-github-read.md` | `codemode`, `github` |
| `test-integrity-part1.md` | `admin`, `analytics`, `codemode`, `core`, `io`, `relationships`, `search` |
| `test-integrity-part2.md` | `admin`, `analytics`, `codemode`, `core`, `io`, `relationships`, `search` |
| `test-kanban-lifecycle.md` | `codemode`, `github` |
| `test-payload-optimization-body.md` | `codemode`, `core`, `github`, `search` |
| `test-payload-optimization-codemode.md` | `codemode`, `core`, `github`, `search` |
| `test-payload-optimization-kanban.md` | `codemode`, `core`, `github`, `search` |
| `test-payload-optimization-limits.md` | `codemode`, `core`, `github`, `search` |
| `test-resources-static.md` | `analytics`, `codemode`, `core`, `github` |
| `test-resources-template.md` | `analytics`, `codemode`, `core`, `github` |
| `test-schemas.md` | `admin`, `analytics`, `backup`, `codemode`, `core`, `github`, `io`, `relationships`, `search`, `team` |
| `test-seed.md` | `full` |
| `test-team-aliases.md` | `full` |
| `test-team-analytics.md` | `team`, `codemode` |
| `test-team-backup.md` | `team`, `codemode` |
| `test-team-crud.md` | `team`, `codemode` |
| `test-team-io.md` | `team`, `codemode` |
| `test-team-mutations.md` | `admin`, `team`, `codemode` |
| `test-team-rbac.md` | `team`, `admin` |
| `test-team-relationships.md` | `team`, `codemode` |
| `test-team-vector.md` | `team`, `codemode` |
| `test-tool-group-admin-part1.md` .. `part4.md` | `admin`, `codemode`, `core` |
| `test-tool-group-analytics-part1.md` .. `part2.md` | `analytics`, `codemode` |
| `test-tool-group-backup-part1.md` .. `part2.md` | `backup`, `codemode`, `io` |
| `test-tool-group-core-part1.md` .. `part2.md` | `codemode`, `core` |
| `test-tool-group-git-part1.md` .. `part2.md` | `git` |
| `test-tool-group-github-part1.md` .. `part2.md` | `codemode`, `github` |
| `test-tool-group-io-part1.md` .. `part2.md` | `codemode`, `io` |
| `test-tool-group-relationships-part1.md` .. `part2.md` | `codemode`, `relationships` |
| `test-tool-group-search-part1.md` .. `part2.md` | `codemode`, `search` |
| `test-tool-group-team-part1.md` .. `part4.md` | `codemode`, `team` |
| `test-workspace-isolation.md` | `full` |