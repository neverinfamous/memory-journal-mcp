export const ADMIN_HELP = `# Admin Operations
- **Workspace Bounds**: Batch updates, deletions, and rebuilding vector indexes require \`workspace_id\` awareness. Ensure you are targeting the correct workspace to avoid unintended cross-tenant mutations.

### Auto-Prune

- **Auto-Prune**: \`run_auto_prune({ dry_run, target })\` evaluates composite importance scores (default threshold \`0.15\`; \`pruneExcludeTags\` defaults to \`[]\` — explicitly exempt recommended tags like \`architecture,important,keep,never-prune,reference,agent-friction,agent-friction-deferred\` via \`--prune-exclude-tags\`) across archive, soft-delete, and hard-delete stages on \`personal\` (default), \`team\`, or \`both\` databases. Automatically creates a \`pre-prune-*\` backup before mutating. Concurrent live calls on the same adapter return fail-fast \`CONFLICT\` (\`alreadyInProgress: true\`; \`dry_run: true\` skips the guard).
- **Physical Database Maintenance**: \`optimize_database({ target, vacuum, freelist_threshold, dry_run })\` verifies \`PRAGMA integrity_check\` and \`PRAGMA foreign_key_check\` fail-closed before deleting zero-usage \`tags\`, reconciling \`tags.usage_count\`, cleaning stale vectors, running FTS5 \`'optimize'\`, refreshing planner stats (\`PRAGMA optimize\`), checkpointing WAL (\`wal_checkpoint(TRUNCATE)\`), and conditionally running \`VACUUM\` (with a post-\`VACUUM\` \`wal_checkpoint(TRUNCATE)\` when freelist ratio meets threshold and \`>= 2x\` disk space is free). On the Personal DB, also surfaces advisory \`auditLedgerHealth\` (rogue \`audit_kind\` slugs, scope mismatches, open-critical run counts).
- **Consolidation Planner**: \`get_consolidation_plan({ workspace_id, older_than_days, orphan_window_days, sample_limit })\` runs a deterministic read-only SQLite scan returning scope mismatches, non-primary \`entry_type\` counts, failed non-zero trust rows, \`>14d\` compaction backlogs by workspace, recent \`14d\` orphans, synonym tag clusters, pending/stale \`anchorBacklog\` counts by workspace, and \`auditLedgerHealth\`.
- **Vector Upgrades (\`v1 → v2\`)**: Check \`get_vector_index_stats\` / \`team_get_vector_index_stats\` / \`memory://health\` for \`formatVersionStale\`, \`rebuildInProgress\`, and \`rebuildProgress\`. When stale and \`!rebuildInProgress\`, pass \`background: true\` to \`rebuild_vector_index({ workspace_id: '*', background: true })\` (or \`team_rebuild_vector_index\`) to start large-corpus upgrades without hitting the 30s Code Mode timeout (fails closed under \`MAINTENANCE_MODE\`), or run CLI \`memory-journal-mcp admin rebuild-index [--team] --all-workspaces\` (bare \`admin rebuild-index\` without \`--all-workspaces\` scopes only to \`'default'\`). Small corpora (\`<= 1,000\` entries) auto-upgrade post-boot; opt into throttled large-corpus auto-upgrades via \`--auto-upgrade-vectors\` (\`AUTO_UPGRADE_VECTORS=true\` or \`"autoUpgradeVectors": true\`).
- **Exclusion Rules**: Exempt tags via \`--prune-exclude-tags <tags>\` (or \`pruneExcludeTags\` in config).
- **Dry Run**: Preview candidates without mutating via \`--prune-dry-run\` (CLI), \`run_auto_prune({ dry_run: true })\`, or \`optimize_database({ dry_run: true })\` (MCP/Code Mode).

### Real-Time Subscriptions

The server supports the standard MCP \`resources/subscribe\` capability on stateful MCP sessions (sessionless/stateless HTTP rejects \`resources/subscribe\` with \`ProtocolError(InvalidRequest)\`). You can subscribe to resources (e.g., \`memory://recent\`, \`memory://team/recent\`, and \`memory://briefing\`) to receive real-time \`notifications/resources/updated\` notifications when other agents or team members mutate shared data or reload configuration (mutations and reloads also notify derived resources including \`memory://significant\`, \`memory://graph\`, \`memory://staleness\`, \`memory://insights/digest\`, \`memory://team/statistics\`, \`memory://insights/team-collaboration\`, \`memory://tools/available\`, \`memory://instructions\`, and \`memory://help\`). Subscriptions are scope-authorized and map errors through \`mapResourceReadError\` without an unmatched-URI authz oracle; your session must possess the required scope (e.g., \`team\` or \`admin\`) for the target resource.

### Runtime Config, Mutations, Batching & Audit

- **Runtime Config**: \`update_configuration({ tool_filter, briefing_entries, briefing_summaries, briefing_commits, briefing_graph, briefing_insights, briefing_importance_threshold, workspace_id, project_number, ... })\` hot-reloads active tool filters, briefing sections/depths, and workspace/project defaults without restarting and emits \`notifications/tools/list_changed\`.
- **Project Registry**: \`register_project\`, \`update_project\` (supports optional \`audit_profile\` and \`audit_matchers\`; pass \`audit_matchers: null\` to clear custom matchers), \`delete_project\`, \`get_project\`, \`list_projects\`.
- **Entry Mutations**: \`update_entry\` (pass \`expected_version\` on direct MCP calls; Code Mode auto-injects via \`auto_version: true\`; supports replacing \`anchors\`, optional \`auto_index\` default \`true\` — pass \`false\` to skip vector re-indexing on tag-only edits; for cross-workspace moves pass \`workspace_id: '*'\` and \`target_workspace_id\`, omitting \`project_number\` when \`target_workspace_id\` is registered so destination \`project_number\` resolves automatically without triggering source-project ownership rejection), \`delete_entry\`, \`restore_entry\`, \`batch_create_entries\` (inherits envelope \`session_id\` into items with missing/blank \`session_id\`), \`batch_update_entries\` (strips envelope \`session_id\` so historical provenance isn't overwritten; supports per-item \`anchors\` replacement with vector re-indexing and optional per-item \`auto_index\` default \`true\` — pass \`false\` to skip vector re-indexing on tag-only edits; for global cross-project batches via Code Mode, pass \`workspace_id: '*'\` and omit top-level \`project_number\` on \`mj_execute_code\`), \`batch_delete_entries\` (max 50 items per batch transaction).
- **Audit Logs**: \`search_audit_log\` queries mutating tool/resource audit records (requires \`--audit-log\` to be enabled on the server).

## Available Tools

- **Configuration**: \`update_configuration\`
- **Project Lifecycle**: \`register_project\`, \`update_project\`, \`delete_project\`, \`get_project\`, \`list_projects\`
- **Entry Mutations**: \`update_entry\`, \`delete_entry\`, \`restore_entry\`
- **Batch Operations**: \`batch_create_entries\`, \`batch_update_entries\`, \`batch_delete_entries\`
- **Vector Index**: \`rebuild_vector_index\`, \`add_to_vector_index\`
- **Maintenance**: \`merge_tags\`, \`run_auto_prune\`, \`optimize_database\`, \`get_consolidation_plan\`
- **Auditing**: \`search_audit_log\`

`;
