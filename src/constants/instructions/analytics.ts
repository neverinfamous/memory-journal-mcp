export const ANALYTICS_HELP = `# Analytics Operations
- **Workspace Bounds**: \`get_statistics\` scopes to the active/default workspace when \`workspace_id\` is omitted — except \`get_statistics({ project_breakdown: true })\`, which spans \`workspace_id: "*"\` unless \`workspace_id\` or \`project_number\` is passed. \`get_cross_project_insights\` also spans \`workspace_id: "*"\` when both \`workspace_id\` and \`project_number\` are omitted.
- **Statistics Granularity**: \`get_statistics({ group_by: 'day' | 'week' | 'month', start_date?, end_date?, project_breakdown?, workspace_id?, project_number? })\` always returns \`entriesByType\` automatically — do not pass \`'type'\` or \`'entry_type'\` as \`group_by\` (Code Mode and Direct MCP heal \`daily\`/\`weekly\`/\`monthly\` and \`type\`/\`entry_type\` synonyms).
- **Cross-Project & Digest Insights**: Use \`get_cross_project_insights({ start_date?, end_date?, min_entries?, workspace_id?, project_number? })\` (do not pass \`query\` or \`limit\`) to analyze per-project activity (\`entry_count\`, \`active_days\`, \`top_tags\`), \`time_distribution\`, and \`inactive_projects\` (\`inactiveThresholdDays: 7\`). On Personal unscoped wildcard calls (\`workspace_id: "*"\` without \`project_number\`), it also returns \`cross_project_bridges\` (cross-workspace relationship pairs, type breakdown, and sample edges), \`cross_session_bridges\` (multi-repository session pairs), and \`shared_tags\` (tags shared across 2+ projects). Read \`memory://insights/digest\` for cached top-importance entries (\`topImportanceEntries\`) and stale project warnings, or \`memory://insights/team-collaboration\` for live Team DB collaboration metrics.

## Available Tools

- **Metrics**: \`get_statistics\`
- **Insights**: \`get_cross_project_insights\`
`;
