# Testing Prompts & Required Tool Groups

This document maps each standard testing prompt to the specific MCP tool groups that must be enabled (e.g., via `--tool-filter`) to execute the test successfully.

| Test Prompt | Required Tool Groups |
| ----------- | -------------------- |
| `test-config-reload.md` | `full` |
| `test-core-admin-backup.md` | `admin`, `backup`, `core`, `search` |
| `test-core-admin-batch.md` | `admin`, `core` |
| `test-core-admin-system.md` | `admin`, `core`, `search` |
| `test-core-crud-create.md` | `admin`, `core`, `github`, `team` |
| `test-core-crud-read.md` | `full` |
| `test-core-infra.md` | `analytics`, `core` |
| `test-core-io.md` | `io` |
| `test-core-project-admin.md` | `admin` |
| `test-core-relationships.md` | `relationships` |
| `test-core-search-filters-part1.md` | `full` |
| `test-core-search-filters-part2.md` | `full` |
| `test-core-search-fts.md` | `admin`, `analytics`, `core`, `search` |
| `test-core-semantic.md` | `admin`, `analytics`, `search` |
| `test-errors-boundaries.md` | `admin`, `analytics`, `backup`, `core`, `full`, `github`, `relationships`, `search`, `team` |
| `test-errors-prompts.md` | `admin`, `analytics`, `backup`, `core`, `full`, `github`, `relationships`, `search`, `team` |
| `test-github-issue-cycle.md` | `github` |
| `test-github-kanban.md` | `github` |
| `test-github-milestones.md` | `github` |
| `test-github-read.md` | `github` |
| `test-integrity-part1.md` | `admin`, `analytics`, `core`, `io`, `relationships`, `search` |
| `test-integrity-part2.md` | `admin`, `analytics`, `core`, `io`, `relationships`, `search` |
| `test-kanban-lifecycle.md` | `github` |
| `test-payload-optimization-body.md` | `core`, `github`, `search` |
| `test-payload-optimization-codemode.md` | `core`, `github`, `search` |
| `test-payload-optimization-kanban.md` | `core`, `github`, `search` |
| `test-payload-optimization-limits.md` | `core`, `github`, `search` |
| `test-resources-static.md` | `analytics`, `core`, `github` |
| `test-resources-template.md` | `analytics`, `core`, `github` |
| `test-schemas.md` | `admin`, `analytics`, `backup`, `core`, `git`, `github`, `io`, `relationships`, `search`, `team` |
| `test-seed.md` | `full` |
| `test-team-aliases.md` | `full` |
| `test-team-analytics.md` | `team` |
| `test-team-backup.md` | `team` |
| `test-team-crud.md` | `search`, `team` |
| `test-team-io.md` | `team` |
| `test-team-mutations.md` | `admin`, `team` |
| `test-team-rbac.md` | `team`, `admin` |
| `test-team-relationships.md` | `team` |
| `test-team-vector.md` | `team` |
| `test-tool-group-admin-part1.md` .. `part4.md` | `admin`, `core` |
| `test-tool-group-analytics-part1.md` .. `part2.md` | `analytics` |
| `test-tool-group-backup-part1.md` .. `part2.md` | `backup`, `io` |
| `test-tool-group-core-part1.md` .. `part2.md` | `core` |
| `test-tool-group-git-part1.md` .. `part2.md` | `git` |
| `test-tool-group-github-part1.md` .. `part2.md` | `github` |
| `test-tool-group-io-part1.md` .. `part2.md` | `io` |
| `test-tool-group-relationships-part1.md` .. `part2.md` | `relationships` |
| `test-tool-group-search-part1.md` .. `part2.md` | `search` |
| `test-tool-group-team-part1.md` .. `part4.md` | `team` |
| `test-workspace-isolation.md` | `full` |