# Tool Reference

Complete reference of all tools organized by logical tool groups. Each group automatically includes Code Mode (`mj_execute_code`) for token-efficient operations.

> **Tool shortcuts** (`starter`, `essential`, `readonly`, `full`, `codemode`) provide curated subsets for common use cases.
>
> Use [Tool Filtering](#-tool-filtering) to select the groups you need. See [Code Mode](#-recommended-code-mode-maximum-token-savings) for the `mj.*` API that exposes every tool below through sandboxed JavaScript.

> **Note**: When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.

---

## 🌟 Recommended: Code Mode (Maximum Token Savings)

Code Mode (`mj_execute_code`) dramatically reduces token usage (70–90%) and is included by default in all presets.

Code executes in a **hardened `worker_threads` + `vm.createContext` V8 isolate pool** with:

- **Static code validation** — blocked patterns include `require()`, `process`, `eval()`, and filesystem access
- **Rate limiting** — 60 executions per minute per client
- **Hard timeouts** — configurable execution limit (default 30s)
- **Full API access** — all tool groups available via `mj.*`

**API Groups:** `mj.core.*` (also aliased as `journal.*`), `mj.search.*`, `mj.analytics.*`, `mj.relationships.*`, `mj.io.*`, `mj.admin.*`, `mj.github.*`, `mj.git.*`, `mj.backup.*`, `mj.team.*`

---

## codemode

Sandboxed JavaScript execution that exposes all tool groups through the `mj.*` API.

| Tool              | Description                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mj_execute_code` | Execute JavaScript in a sandboxed environment with access to all journal tools via the `mj.*` API. Enables multi-step workflows in a single call, reducing token usage by 70-90%. API groups: `mj.core.*` (or `journal.*`), `mj.search.*`, `mj.analytics.*`, `mj.relationships.*`, `mj.io.*`, `mj.admin.*`, `mj.github.*`, `mj.git.*`, `mj.backup.*`, `mj.team.*`. Use `mj.help()` for method listing. Aliases: `query` (search, q), `output_dir` (path, filepath), `keep_count` (keep), `target_user` (user, assignee), `flag_type` (severity), `workspace_id` (`workspace`, `repo`; numeric `project` maps to `project_number`, and registered project-name strings resolve both `project_number` and `workspace_id`). Returns the last expression value. |

---

## core

Entry lifecycle — create, retrieve, tags, and test.

| Tool                   | Description                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `create_entry`         | Create a new journal entry with context and tags. Supports `workspace_id` for multi-tenancy, `auto_link: true` for deterministic same-session/shared-anchor linking, optional `auto_index` (default `true`; pass `false` to skip vector indexing), and returns `suggested_links` when `relationships` is omitted. |
| `get_entry_by_id`      | Get a specific journal entry by ID with full details, relationships, persisted `anchors`, `importanceBreakdown.{feedbackModifier,supersessionModifier}`, and optional recall `feedback` (`source: "team"` queries Team DB; supports `compact`/`max_content_chars`). |
| `get_recent_entries`   | Get recent journal entries. Supports `sort_by` (timestamp or importance), `exclude_tags`, `compact`/`max_content_chars`/`max_content_bytes`, cursor pagination, and `workspace_id`. |
| `get_entry_history`    | Get the revision history of a specific journal entry (capped at 10 revisions).     |
| `test_simple`          | Simple test tool that just returns a message.                                      |
| `test_error_handling`  | Test tool for validating error handler responses.                                  |
| `trigger_progress`     | Test tool to trigger an MCP progress notification sequence.                        |
| `list_tags`            | List all available tags (optional `limit` 1–5000, `workspace_id`, `project_number`). |
| `mark_anchors_stale`   | Update anchor staleness status on entry file/symbol anchors (setting status to `valid` stamps `reviewed_at` as the baseline for future staleness checks; setting `invalidated` returns 1-hop `impacted_entries`). |

---

## search

Full-text, date-range, and semantic/vector search.

| Tool                     | Description                                                                                                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_entries`         | Search journal entries. Use `mode` (`auto`, `fts`, `semantic`, `hybrid`). Returns stateless 16-hex `query_id` on text queries. Supports `workspace_id`, trigram/relaxed cascade (`matchStrategy`), structural filters (`anchor_path`, `exclude_invalidated_anchors`, `min_trust_score`, `validation_status`, `session_id`), `compact`/`max_content_chars`/`max_content_bytes`, `include_neighbors`, `sort_by`, cursor pagination, facets, and universal highlights. |
| `search_by_date_range`   | Search journal entries within a date range with optional filters, `workspace_id`, `sort_by`, `compact`/`max_content_chars`/`max_content_bytes`, and cursor pagination.                                                                                                |
| `semantic_search`        | Perform semantic/vector search on journal entries using AI embeddings (chunk-pooled with anchor paths; returns stateless 16-hex `query_id` on text queries).                                                                                                              |
| `get_vector_index_stats` | Get statistics about the semantic search vector index (item count, model, dimensions, `formatVersionStale`, `rebuildInProgress`, `rebuildProgress`).                                                                                   |
| `list_deleted_entries`   | List recently soft-deleted entries that can be restored.                                                                                                                                                 |
| `cross_team_search`      | Search across multiple configured team databases simultaneously (supports structural filters, `compact`, `max_content_chars`, `max_content_bytes`, `include_neighbors`, `matchStrategy`). Returns results with `team_db` labels. Read-only and degrades gracefully. |
| `record_search_feedback` | Record recall usefulness feedback (`useful: true \| false`) or clear feedback (`reset: true`) for 1–50 Personal DB entries returned by `search_entries` or `semantic_search`, calibrating bounded `(0.85, 1.15)` importance modifiers. |

---

## analytics

Statistics, cross-project insights, and analytics.

| Tool                         | Description                                                                 |
| ---------------------------- | --------------------------------------------------------------------------- |
| `get_statistics`             | Get journal statistics and analytics (supports `workspace_id` filtering and returns recall `feedbackSummary`). |
| `get_cross_project_insights` | Analyze patterns across all GitHub Projects tracked in journal entries (plus `cross_project_bridges`, `cross_session_bridges`, and `shared_tags` on Personal unscoped wildcard calls). |

---

## relationships

Link entries and visualize knowledge graphs.

| Tool                      | Description                                                      |
| ------------------------- | ---------------------------------------------------------------- |
| `link_entries`            | Create an idempotent relationship between two journal entries (supports opt-in `target_workspace_id` and `target_project_number` for Personal cross-workspace links). |
| `unlink_entries`          | Remove one or all directed relationships between two journal entries (`deleted`, `deleted_count`; supports opt-in `target_workspace_id` and `target_project_number` for Personal cross-workspace unlinks). |
| `visualize_relationships` | Generate a Mermaid/edges visualization of entry relationships (`include_content: false` default, `format`, `source: "team"`, `cross_workspace_only: true` on Personal wildcard `"*"`, multi-workspace Mermaid `subgraph` blocks, and `nodes[].metadata.{workspace_id, project_number}`). |

---

## io

Export and import journal data in multiple formats, including Markdown roundtripping.

| Tool              | Description                                                                |
| ----------------- | -------------------------------------------------------------------------- |
| `export_entries`  | Export journal entries to JSON or Markdown format.                         |
| `export_markdown` | Export the entire journal to a structured directory of Markdown files.     |
| `import_markdown` | Import a structured directory of Markdown files into the journal database. |
| `import_external` | Import knowledge management exports (Notion, Obsidian, Logseq) into the journal. Normalizes wikilinks, YAML frontmatter, and block hierarchies. |

---

## admin

Entry mutations, vector index management, tag maintenance, and audit log search.

| Tool                   | Description                                                                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `update_configuration` | Dynamically update the running server configuration (`tool_filter`, briefing depth/toggles, and default workspace/project) without restarting. |
| `register_project`     | Register a new project in the global registry (supports optional `audit_profile?: string[]` of `1..32` lowercase slugs matching `/^[a-z][a-z0-9-]{1,63}$/`, default `["doc-audit"]`, and optional `audit_matchers?: Record<string, string[]>` path-prefix overrides for non-Big-Four slugs). This is required before the agent can switch context to this repository. |
| `update_project`       | Update the details (path, number, name, optional `audit_profile?: string[] \| null` of `1..32` lowercase slugs (where `null` clears back to default), or optional `audit_matchers?: Record<string, string[]> \| null` where `null` clears overrides, preserved when omitted) of an existing project in the registry. |
| `delete_project`       | Remove a project from the global registry.                                                                                                                             |
| `get_project`          | Get details of a specific registered project (including optional `audit_profile?: string[]` and `audit_matchers?: Record<string, string[]>`).                           |
| `list_projects`        | List all registered projects (including each project's optional `audit_profile?: string[]` and `audit_matchers?: Record<string, string[]>`).                            |
| `update_entry`         | Update an existing journal entry (content, type, tags, `anchors` replacement with vector re-indexing, optional `auto_index` default `true` — pass `false` to skip vector re-indexing on tag/metadata-only edits, and metadata fields including `trust_score`, `impact_score`, `significance_type`, `issue_number`, `pr_number`, and `workflow_run_id`; `workspace_id` scopes lookup while `target_workspace_id` with `workspace_id: '*'` migrates workspace). Pass `expected_version` for optimistic locking. Pass `null` to clear a field. |
| `delete_entry`         | Delete a journal entry (soft delete by default, or hard delete via `permanent: true`). Supports `workspace_id` for scoping and `expected_version` for optimistic locking. |
| `restore_entry`        | Restore a soft-deleted journal entry.                                                                                                                                  |
| `merge_tags`           | Merge one tag into another to consolidate similar tags (e.g., merge "phase-2" into "phase2"). The source tag is deleted after merge.                                   |
| `rebuild_vector_index` | Rebuild the semantic search vector index from all existing entries (accepts `workspace_id: '*'` and `background: true` for single-flight async host rebuilds).        |
| `add_to_vector_index`  | Add a specific entry to the semantic search vector index.                                                                                                              |
| `batch_create_entries` | Create multiple journal entries at once (Max 50 per batch; supports optional top-level and per-item `auto_index` default `true` — pass `false` to skip vector indexing, including shared team mirrors). Ideal for data imports or bulk processing. |
| `batch_update_entries` | Update multiple existing journal entries in a single transaction (Max 50 per batch; supports per-item `anchors` replacement with vector re-indexing and optional per-item `auto_index` override default `true`). Pass `expected_version` per entry for optimistic locking. |
| `batch_delete_entries` | Delete multiple existing journal entries in a single transaction (Max 50 per batch).                                                                                    |
| `run_auto_prune`       | Manually trigger the auto-prune background job to soft-delete or hard-delete stale entries based on importance thresholds and configured intervals (`target`: `'personal'` \| `'team'` \| `'both'`). Supports `dry_run` preview mode; concurrent live calls on the same adapter return fail-fast `CONFLICT` (`alreadyInProgress: true`; `dry_run: true` skips the guard). |
| `optimize_database`    | Run physical SQLite integrity/foreign-key checks, prune dead zero-usage tags, clean stale vectors, compact FTS5 indexes, refresh query planner stats, checkpoint WAL, and conditionally `VACUUM` (plus advisory `auditLedgerHealth` on Personal DB). |
| `get_consolidation_plan` | Run a deterministic, read-only SQLite scan returning scope mismatches, non-primary entry types, failed non-zero trust rows, `>14d` compaction backlogs, recent `14d` orphans, synonym tag clusters, pending/stale anchor backlogs by workspace (`anchorBacklog`), and `audit_runs` ledger anomalies. |
| `search_audit_log`     | Search operational telemetry audit logs by tool name, user, date range, status, or category. Returns the most recent matches up to the limit.                          |

---

## github

GitHub integration — Issues, PRs, context, Kanban boards, Milestones, Insights, issue lifecycle, and Copilot Reviews.

| Tool                             | Description                                                                                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `get_github_issues`              | List issues from a GitHub repository. Leave `owner`/`repo` empty to auto-detect from the current git repository.                          |
| `get_github_prs`                 | List pull requests from a GitHub repository. Leave `owner`/`repo` empty to auto-detect from the current git repository.                   |
| `get_github_issue`               | Get detailed information about a specific GitHub issue. Leave `owner`/`repo` empty to auto-detect from the current git repository.        |
| `get_github_pr`                  | Get detailed information about a specific GitHub pull request. Leave `owner`/`repo` empty to auto-detect from the current git repository. |
| `get_github_context`             | Get current repository context including branch, open issues, and open PRs. Only counts OPEN items (closed items excluded).               |
| `get_kanban_board`               | View a GitHub Project v2 as a Kanban board with items grouped by Status column. Returns all columns with their items.                     |
| `move_kanban_item`               | Move a Kanban item to a different status column. Requires the project board to have a Status field.                                       |
| `add_kanban_item`                | Attach an existing GitHub issue to a GitHub Project v2 Kanban board as an item.                                                           |
| `delete_kanban_item`             | Remove an item from a GitHub Project v2 Kanban board without deleting the underlying issue.                                               |
| `create_github_project`          | Create a new GitHub Project v2 (Kanban board) under a user or organization, optionally copying a template project (`template_project_number`) and linking to a repository. |
| `create_github_issue_with_entry` | Create a GitHub issue AND automatically create a linked journal entry documenting the issue creation.                                     |
| `close_github_issue_with_entry`  | Close a GitHub issue AND create a journal entry documenting the resolution.                                                               |
| `get_github_milestones`          | List GitHub milestones for the repository with completion percentages and due dates.                                                      |
| `get_github_milestone`           | Get detailed information about a specific GitHub milestone including progress and linked issue counts.                                    |
| `create_github_milestone`        | Create a new GitHub milestone for tracking progress toward a project goal.                                                                |
| `update_github_milestone`        | Update a GitHub milestone (title, description, due date, or state). Use state "closed" to close a completed milestone.                    |
| `delete_github_milestone`        | Permanently delete a GitHub milestone. Issues assigned to the milestone will be un-assigned but not deleted.                              |
| `get_repo_insights`              | Get repository insights: stars, forks, traffic (clones/views), referrers, and popular paths. Use "sections" to control token usage.       |
| `get_copilot_reviews`            | Get Copilot's code review findings for a pull request. Returns review state and file-level comments with paths and line numbers.          |

---

## git

Commit history mining, release tracking, commit analytics, anchor staleness, and audit-driven trust scoring using vendored `lib-git-history`.

| Tool                      | Description                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `get_commit_history`      | Fetch repository commit history (or pass `uncommitted: true` for working-tree status/diffstat).                                            |
| `search_commits`          | Search commit messages within the repository (`git log --grep`).                                                                          |
| `get_release_info`        | Get the latest 10 commits at a git reference (branch, tag, or commit; defaults to HEAD).                                                   |
| `get_unreleased_commits`  | Track commits since the latest reachable SemVer tag (default 100, max 5000; falls back to recent commits when untagged).                  |
| `analyze_commit_patterns` | Analyze commit history for type, author, breaking-change, line-delta, impact, and category breakdowns (default `maxCount`: 50, max 10000). |
| `check_entry_staleness`   | Evaluate journal entry anchor staleness against git history since `max(entry timestamp, reviewed_at)` (`500`-commit fail-closed scan, `entry_ids` `1–25`, `status_filter` `"pending" \| "stale" \| "all"`, `limit` `1–50` [default `20` single-workspace / `8` multi-workspace, capped at `20` on `"*"` scans], ignoring `docs`/`style`/`chore(docs\|badges)` commits, reverting `stale` → `valid` when 0 semantic commits remain, optionally omitting unchanged rows via `transitions_only: true` while returning `summary` `{ checked, changed, invalidated, errors, unchangedOmitted }`, and optionally surfacing 1-hop `impacted_entries` via `include_downstream_impact: true`). |
| `record_audit_run`        | Record a verified audit execution (`audit_runs`) for a registered `(workspace_id, project_number)` pair with SHA verification, monotonic outcome/finding rules (`{ critical, high, moderate, low }`; `medium` accepted as alias for `moderate`), optional `model` provenance (`"<model>"` or `"<model> (<effort>)"`), and optional same-workspace `entry_id` linkage. |
| `get_audit_trust`         | Compute workspace or file-scoped audit-driven trust score (`0.25` baseline, `0.00` Critical cap, Big Four + supplementary profile + per-project `audit_matchers` isolation + `501`-commit SHA-ancestry decay + `by_audit_kind.*.latest_model` + new-file `ls-tree` guard). |
| `list_audit_runs`         | List recorded audit runs for a workspace (or `workspace_id: '*'` across all workspaces) with optional `audit_kind`, `tier`, `outcome`, `model`, `head_sha` (7–40 hex exact/prefix), `since` (ISO-8601 `audited_at >= since`), `limit` (`1..500`, default `50`), and `offset` filtering. |

---

## backup

Database backup, restore, and retention management.

| Tool              | Description                                                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `backup_journal`  | Create a timestamped backup of the journal database. Backups are stored in the `backups/` directory.                                     |
| `list_backups`    | List all available backup files with their sizes and creation dates.                                                                     |
| `restore_backup`  | Restore the journal database from a backup file. WARNING: This replaces all current data. An automatic backup is created before restore. |
| `cleanup_backups` | Delete old backup files, keeping only the most recent N backups. Use `list_backups` to preview before cleanup.                           |

---

## team

Team collaboration with a separate shared database. Requires `TEAM_DB_PATH`.

### Core

| Tool                   | Description                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `team_create_entry`    | Create an entry in the team database for sharing with collaborators (supports `workspace_id`, `author`, `anchors`, `auto_link`, optional `auto_index` default `true`, `significance_type`, `auto_context`, `relationships`, `trust_score`, `impact_score`, `session_id`, and `validation_status`). |
| `team_get_entry_by_id` | Get a specific team entry by ID with full details including relationships, importance score, and persisted `anchors` (optional `session_id` for silent team fallback parity). |
| `team_get_recent`      | Get recent entries from the team database. Supports `sort_by` (`timestamp`, `importance`, or `blended`), `exclude_tags`, `include_archived`, and cursor pagination.        |
| `team_list_tags`       | List all tags used in the team database with usage counts (optional `limit` 1–5000, `workspace_id`, `project_number`). |

### Search

| Tool                        | Description                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `team_search`               | Search team entries using FTS5 + trigram/relaxed cascade (`matchStrategy`) or structural filters (`anchor_path`, `exclude_invalidated_anchors`, `min_trust_score`, `validation_status`, `session_id`, `compact`, `max_content_chars`, `max_content_bytes`, `include_neighbors`). Supports `sort_by` (`timestamp`, `importance`, or `blended`), cursor pagination, `include_archived`, `fuzzy_match`, and `auto_correct`. |
| `team_search_by_date_range` | Search team entries within a date range with optional filters, `sort_by` (`timestamp`, `importance`, or `blended`), and cursor pagination. |
| `team_list_deleted_entries` | List recently soft-deleted team entries that can be restored. Requires TEAM_DB_PATH. |

### Admin

| Tool                | Description                                                                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_update_entry` | Update a team entry (content, type, tags, `anchors` replacement with vector re-indexing, optional `auto_index` default `true` — pass `false` to skip vector re-indexing on tag/metadata-only edits, and metadata fields including `trust_score`, `impact_score`, `significance_type`, `issue_number`, `pr_number`, and `workflow_run_id`; `workspace_id` scopes lookup and is immutable). Pass `expected_version` for optimistic locking. Pass `null` to clear a field. |
| `team_delete_entry` | Soft-delete a team entry (marks as deleted, preservable).                                                                                                 |
| `team_restore_entry` | Restore a soft-deleted team entry. Requires TEAM_DB_PATH.                                                                                                 |
| `team_merge_tags`   | Merge a source tag into a target tag in the team database. Admins only.                                                                                   |
| `team_batch_create_entries` | Create multiple team journal entries at once (Max 50 per batch; supports optional top-level and per-item `auto_index` default `true` — pass `false` to skip vector indexing). Ideal for data imports or bulk processing. |
| `team_batch_update_entries` | Update multiple existing team journal entries in a single transaction (Max 50 per batch; supports per-item `anchors` replacement with vector re-indexing and optional per-item `auto_index` override default `true`). Pass `expected_version` per entry for optimistic locking. |
| `team_batch_delete_entries` | Delete multiple existing team journal entries in a single transaction (Max 50 per batch).                                                                                    |

### Analytics

| Tool                              | Description                                                                                                 |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `team_get_statistics`             | Get statistics for the team database including entry counts, types, period/activity breakdowns, and contributor breakdown.    |
| `team_get_cross_project_insights` | Analyze patterns across all GitHub Projects tracked in team entries. Requires TEAM_DB_PATH.                 |
| `team_get_collaboration_matrix`   | Generate a structural matrix mapping author activity and cross-collaboration impact. Requires TEAM_DB_PATH. |

### Relationships

| Tool                           | Description                                                            |
| ------------------------------ | ---------------------------------------------------------------------- |
| `team_link_entries`            | Create a relationship between two team entries.                        |
| `team_unlink_entries`          | Remove one or all directed relationships between two team entries (`member` own-entry `from_entry_id` or `admin`). |
| `team_visualize_relationships` | Generate a Mermaid/edges visualization of team entry relationships (`relationship_type`, `include_content`, `format`). |

### IO

| Tool                   | Description                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `team_export_entries`  | Export team entries in JSON or Markdown format with optional date range, type, and tag filters. |
| `team_export_markdown` | Export team journal to a structured directory of Markdown files. Admins only.                   |
| `team_import_markdown` | Import team entries from a structured directory of Markdown files.                              |
| `team_import_external` | Import knowledge management exports (Notion, Obsidian, Logseq) into the team journal.           |

### Backup

| Tool                | Description                                            |
| ------------------- | ------------------------------------------------------ |
| `team_backup`       | Create a timestamped backup of the team database. Admins only. |
| `team_list_backups` | List all available backup files for the team database. Admins only. |

### Vector

| Tool                          | Description                                                                                               |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| `team_semantic_search`        | Perform semantic/vector search on team entries using AI embeddings. Requires TEAM_DB_PATH.                |
| `team_get_vector_index_stats` | Get statistics about the team vector search index (item count, model, dimensions, `formatVersionStale`, `rebuildInProgress`, `rebuildProgress`). Requires TEAM_DB_PATH. |
| `team_rebuild_vector_index`   | Rebuild the team semantic search vector index from all existing team entries (accepts `workspace_id: '*'` and `background: true` for single-flight async host rebuilds). Requires TEAM_DB_PATH. Admins only. |
| `team_add_to_vector_index`    | Add a specific team entry to the semantic search vector index. Requires TEAM_DB_PATH.                     |


### Members

| Tool                        | Description                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_add_member`           | Add a new member to the team with a specified role (viewer, member, admin). Admins only.                                                                  |
| `team_remove_member`        | Remove a member from the team. Admins only.                                                                                                               |
| `team_update_member_role`   | Update the role of an existing team member. Admins only.                                                                                                  |
| `team_list_members`         | List all team members and their roles.                                                                                                                    |
| `team_get_member`           | Get details about a specific team member by their author name.                                                                                            |

### Aliases

| Tool                       | Description                                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_add_author_alias`    | Map an alternate author name (alias) to a canonical author identity in the team database. Admins only.                                                    |
| `team_remove_author_alias` | Remove an existing author alias mapping. Admins only.                                                                                                     |
| `team_list_author_aliases` | List all author aliases and their canonical mappings. Admins only.                                                                                    |
| `team_resolve_author`      | Resolve a given author name to its canonical identity based on existing aliases. Returns the original name if no alias exists. Admins only.               |
| `team_consolidate_authors` | Retroactively rewrite existing team entries matching an author's aliases to the canonical author name. Admins only.         |

---

## ⚙️ Tool Filtering

Control which tools are exposed via `MEMORY_JOURNAL_MCP_TOOL_FILTER` (or CLI: `--tool-filter`). At runtime, agents can use the `update_configuration` tool to switch tools on-the-fly.

| Filter               | Use Case                         |
| -------------------- | -------------------------------- |
| `full`               | All tools (default)              |
| `codemode`           | `mj_execute_code` + `update_configuration` |
| `starter`            | Core + search + codemode         |
| `essential`          | Minimal footprint                |
| `readonly`           | `core`, `search`, `analytics`, `relationships`, `io`, `git`, `codemode` filtered to `readOnlyHint: true` (plus `update_configuration` & `mj_execute_code`) |
| `-write` / `+write`  | Exclude or re-enable all mutating tools (`readOnlyHint: false`) |
| `-github`            | Exclude a group                  |
| `-github,-analytics` | Exclude multiple groups          |

**Filter Syntax:** `shortcut` or `group` or `tool_name` (whitelist mode) · `-group` (disable group) · `-write`/`+write` (disable/re-enable mutating tools) · `-tool` (disable tool) · `+tool` (re-enable after group disable)

**Custom Selection:** List individual tool names to create your own whitelist: `--tool-filter "create_entry,search_entries,semantic_search"`

**Groups:** `core`, `search`, `analytics`, `relationships`, `io` (legacy alias: `export`), `admin`, `github`, `git`, `backup`, `team`, `codemode`

> **Note**: Both `update_configuration` and `mj_execute_code` are **always enabled** regardless of your filter to ensure you can never lock yourself out of the configuration system or Code Mode.

### Runtime Tool Discovery
Agents should use this workflow to dynamically load tools they need:
1. Read the `memory://tools/available` resource to view the catalog of all tools and their current enabled/disabled state.
2. Call `update_configuration({ tool_filter: "..." })` to enable the specific tools needed for the task.
3. Perform the task.


