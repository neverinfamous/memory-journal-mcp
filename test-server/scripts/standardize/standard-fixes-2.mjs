export function applyStandardFixes2(file, fixedContent) {
  if (file === 'test-core-infra.md') {
    const coreInfraBody = [
      '## Phase 1: Core Infrastructure',
      '',
      '> [!NOTE]',
      '> - Pass `use_test_db: true` on all live Direct MCP tool calls (`test_simple`, `test_error_handling`, `trigger_progress`, `get_statistics`, `create_entry`, `delete_entry`) so test writes stay isolated in `testDb`. `read_resource` (`memory://health`, `memory://metrics/latency`, `memory://briefing`, `memory://github/status`, `memory://metrics/summary`) reads primary DBs read-only.',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on `get_statistics` for seeded workspace telemetry.',
      '> - Host `PreToolUse` requires explicit `workspace_id` and `project_number: 5` on `create_entry` for `"memory-journal-mcp"`. Verify `repo`-only (`repo: "memory-journal-mcp"` without `workspace_id`/`project_number`) auto-resolution via Vitest (`tests/handlers/strict-project-blocking.test.ts`), and immediately permanently delete any live disposable entry created in `testDb` (`delete_entry(..., permanent: true, use_test_db: true)`).',
      '',
      '### 1.1 Server Health & Connectivity',
      '',
      '| Test               | Command/Action         | Expected Result                                                                                 |',
      '| ------------------ | ---------------------- | ----------------------------------------------------------------------------------------------- |',
      '| Basic connectivity | `test_simple`          | Returns echo message; rejects unknown `.strict()` keys and `message` > 50,000 chars (`VALIDATION_ERROR`) |',
      '| Error handling     | `test_error_handling(error_type: "zod", message: "Test")` | Returns structured error for `zod`/`type`/`database`/`generic`/`memory_journal`; rejects `{}` / invalid `error_type` / unknown `.strict()` keys / `message` > 50,000 chars (`VALIDATION_ERROR`) |',
      '| Trigger progress   | `trigger_progress`     | Emits progress notifications and returns complete; rejects unknown `.strict()` keys (`VALIDATION_ERROR`) |',
      '| Health resource    | Read `memory://health` | Shows DB stats, tool filter status, vector index health                                         |',
      '| Health team block  | Read `memory://health` | Includes `teamDatabase` block with `configured`, `database`, `backups` (requires `TEAM_DB_PATH`) |',
      '| Statistics         | `get_statistics(workspace_id: "test-ws", project_number: 999)` | Returns `structuredContent` with entry counts, types, periods           |',
      '| Enhanced analytics | `get_statistics(workspace_id: "test-ws", project_number: 999)` | Returns `decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics` |',
      '| Database Indexes   | Verify via `tests/database/native-connection.test.ts` or SQLite `PRAGMA index_list(\'memory_journal\')` | Active composite/partial indexes (`idx_memory_journal_recent`, `idx_memory_journal_ws_active_recent`, `idx_memory_journal_type_timestamp`, `idx_memory_journal_ws_recent`, `idx_memory_journal_ws_proj_recent`, `idx_memory_journal_project_recent`) exist; legacy `idx_memory_journal_active_timestamp` and `idx_memory_journal_active_recent` remain pruned |',
      '| Repo Auto-Resolve  | `create_entry(content: "auto-resolve", repo: "memory-journal-mcp")` | `healAgentHallucinations` + `resolveProjectContext` resolve `"memory-journal-mcp"` to `workspaceId: "memory-journal-mcp"`, `projectNumber: 5` from `projectRegistry` (verify `repo`-only via Vitest when `PreToolUse` requires explicit scope; permanently delete any live disposable entry afterward) |',
      '| Latency resource   | Read `memory://metrics/latency` | Returns YAML per-tool percentile data (`p50_ms`, `p95_ms`, `p99_ms`, `min_ms`, `max_ms`, `count`) after prior tool calls, or graceful empty note if no tool calls have been recorded |',
      '',
      '### 1.2 Briefing Resource',
      '',
      '| Test                             | Command/Action                   | Expected Result                                                                                        |',
      '| -------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |',
      '| Read briefing                    | Read `memory://briefing`         | Returns `text/markdown` table + directive footer with context, journal stats, GitHub stats, etc.       |',
      '| Verify `lastModified` annotation | Check resource metadata          | ISO 8601 timestamp (client-dependent — host clients may not expose MCP annotations directly)             |',
      '| Confirm output structure         | Inspect briefing Markdown        | Formatted Markdown table with `**GitHub**`, `**Journal**`, `**Graph**`, `**Git History**`, and optional `**Tracking**`/`**Config**`/`**Insights**` rows |',
      '| Team DB count & previews         | Inspect `**Journal**` row        | Includes inline `Team: <N>` count and `Team:` preview line when `TEAM_DB_PATH` is set and `BRIEFING_INCLUDE_TEAM=true` (omitted when `false`, the default) |',
      '| Workflow summary & runs          | Inspect `**GitHub**` row CI segment | Shows workflow counts (`N passing · M failing`) when `BRIEFING_WORKFLOW_STATUS=true` and named run icons (`✅`/`❌`) when `BRIEFING_WORKFLOW_COUNT > 0`; CI is suppressed by default when both are unset/`0` |',
      '| Rules & Skills resources         | Read `memory://rules` and `memory://skills` | `RULES_FILE_PATH` (`memory://rules`, Markdown) and `SKILLS_DIR_PATH` + shipped skills (`memory://skills`, JSON `{ configured, skills, count }`) are served via dedicated resources rather than fields on `memory://briefing` |',
      '',
      '### 1.3 Protocol Validation — Automated Vitest & Playwright Suites',
      '',
      '> [!IMPORTANT]',
      '> These checks verify server-startup, transport, and CLI behavior via Vitest and Playwright rather than direct agent MCP calls. Run Vitest and Playwright strictly sequentially (never concurrently), rebuild (`pnpm run build`) only if `dist/` is missing/stale or `src/` changed, and clean up orphaned test processes afterward.',
      '',
      '```powershell',
      '# Rebuild dist/ only if missing/stale or src/ changed',
      'pnpm run build',
      '',
      '# Vitest — Instruction filters, annotations, schemas, metrics persistence, indexes, and diagnostic/scope boundaries',
      'pnpm exec vitest run --maxWorkers=2 tests/handlers/tool-annotations.test.ts tests/handlers/tool-output-schemas.test.ts tests/server/filter-instructions.test.ts tests/unit/observability-and-resources.test.ts tests/database/native-connection.test.ts tests/handlers/strict-project-blocking.test.ts tests/handlers/targeted-gap-closure.test.ts',
      '',
      '# Playwright — Instructions, tools/schemas, prompts, progress, team fallback, subscriptions, Prometheus, CLI/config, HTTP/stdio boundaries',
      'pnpm run pretest:e2e',
      '$env:PLAYWRIGHT_WORKERS=\'1\'; pnpm exec playwright test --workers=1 --retries=0 tests/e2e/resources-instructions-levels.spec.ts tests/e2e/tools.spec.ts tests/e2e/prompts.spec.ts tests/e2e/prompts-expanded.spec.ts tests/e2e/progress-notifications.spec.ts tests/e2e/payloads-team.spec.ts tests/e2e/subscriptions.spec.ts tests/e2e/prometheus.spec.ts tests/e2e/cli-commands.spec.ts tests/e2e/config-parsing.spec.ts tests/e2e/boundary.spec.ts tests/e2e/stdio-transport.spec.ts tests/e2e/security.spec.ts',
      '```',
      '',
      '| Check               | Expected                                                             |',
      '| ------------------- | -------------------------------------------------------------------- |',
      '| Instruction levels  | `essential` (~1.4K) < `detailed` (~3.7K) < `full` (~7.0K tokens) via `--instruction-level` |',
      '| Tool annotations    | 110 tools, all with `annotations`                                    |',
      '| Filter instructions | Output confirms correct filtering of config sections                 |',
      '| Prompts API         | Successfully fetches and parses all 32 prompts                       |',
      '| Progress            | Both native and code-mode progress APIs successfully complete        |',
      '| Team DB Fallback    | Graceful rejection when TEAM_DB_PATH is missing                      |',
      '| Subscriptions       | Subscriptions are authorized via scope checks and emit notifications upon mutation |',
      '| Prometheus Metrics  | HTTP endpoint returns prometheus exposition format with tool metrics |',
      '| Metrics Persistence | Server loads/saves JSON metrics across restarts automatically        |',
      '| Config Validation   | Error aggregation catches multiple validation failures cleanly       |',
      '',
      '### 1.4 GitHub Status Resource',
      '',
      '| Test              | Command/Action                                                                                                   | Expected Result                                                  |',
      '| ----------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |',
      '| Read status       | Read `memory://github/status` (use `memory://github/status/{repo}` or `{owner}/{repo}` for multi-project setups) | Compact JSON with repo, branch, CI, issues, PRs, Kanban summary  |',
      '| CI status mapping | Verify CI status value                                                                                           | Shows `passing`, `failing`, `pending`, `cancelled`, or `unknown` |',
      '| Milestone data    | Inspect status data                                                                                              | Includes milestones summary (open count, completion percentages) |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `test_simple` returns echo message and rejects unknown `.strict()` keys and oversized `message` (`VALIDATION_ERROR`).',
      '- `test_error_handling` returns structured errors based on `error_type` and rejects `{}` / invalid `error_type` / unknown `.strict()` keys / oversized `message` (`VALIDATION_ERROR`).',
      '- `memory://health` shows DB stats, vector index health, and `teamDatabase` block.',
      '- `memory://briefing` returns complete `text/markdown` table with expected context (respecting `BRIEFING_*` flags), while `memory://rules` and `memory://skills` serve rules/skills metadata.',
      '- Server instructions length respects `--instruction-level`: `essential` (~1.4K tokens) < `detailed` (~3.7K) < `full` (~7.0K).',
      '- 110 tools total registered and annotated correctly.',
      '- `get_statistics` returns all 4 enhanced analytics metrics (`decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics`).',
      '- `memory://github/status` returns compact JSON with CI, issues, PRs, Kanban summary, and milestones.',
      '- Verified that active composite and partial performance indexes exist (`idx_memory_journal_recent`, `idx_memory_journal_ws_active_recent`, `idx_memory_journal_type_timestamp`, etc.) and legacy shadowed indexes remain pruned.',
      '- `healAgentHallucinations` + `resolveProjectContext` correctly auto-resolve a `repo` string (e.g., `"memory-journal-mcp"`) into `workspace_id: "memory-journal-mcp"` and `project_number: 5` based on `projectRegistry` (verified via Vitest when host `PreToolUse` requires explicit scope).',
      '- Prometheus `/metrics` endpoint exports tool tracking data correctly when `--metrics-export` is enabled.',
      '- Metrics persistence loads and saves telemetry across server restarts when `--persist-metrics` is enabled.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 1: Core Infrastructure[\s\S]*$/, coreInfraBody);
  }
  if (file === 'test-core-relationships.md') {
    const relBody = [
      '## Phase 5: Relationships & Visualization',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`link_entries`, `visualize_relationships`) alongside `workspace_id: "test-ws"`, `project_number: 999` so `mj-production.db` and `memory-journal-team.db` stay untouched and `S1–S17` seed entries stay intact (e.g., `<A>`=S1, `<B>`=S2, `<C>`=S3, `<D>`=S4, `<E>`=S5, `<F>`=S6, `<G>`=S7).',
      '> - **Client / `PreToolUse` Pre-Validation & Graph Resource**: Where Antigravity `PreToolUse` or client schema validation blocks omitted/blank/`"*"` `workspace_id` or type mismatches before transport, verify via `tests/handlers/relationship-validation.test.ts`, `tests/handlers/tool-handler-coverage.test.ts`, `tests/unit/graph-briefing-pivots.test.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, and `tests/e2e/boundary.spec.ts`. Note `read_resource("memory://graph")` reads the active production workspace (`memory://graph/<repo>`), while `tests/unit/graph-briefing-pivots.test.ts` covers `memory://graph/test-ws` with causal edges.',
      '',
      '### 4.1 Basic Relationships',
      '',
      '| Test                    | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |',
      '| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Link entries            | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")`                                | Relationship created (`success: true`, `relationship`)                                                                                      |',
      '| Duplicate link          | Call `link_entries` again with same params                                                                                                                         | Returns `success: true`, `duplicate: true`, `message: "Relationship already exists"`, existing `relationship`                               |',
      '| Link nonexistent source | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: 999999, to_entry_id: <B>, relationship_type: "references")`                             | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Link nonexistent target | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: 999999, relationship_type: "references")`                             | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Visualize               | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                                             | JSON object with `mermaid` string field containing diagram, `entry_count`, `relationship_count`, `nodes`, `edges`                           |',
      '| Link with description   | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <C>, relationship_type: "implements", description: "Implements the plan")` | Relationship created with `description: "Implements the plan"`                                                                              |',
      '| Reverse duplicate       | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <B>, to_entry_id: <A>, relationship_type: "references")`                                | Succeeds — only same-direction duplicates are checked                                                                                       |',
      '| Visualize nonexistent   | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                                                          | Returns `success: false`, `error: "Entry not found: 999999"`, `code: "RESOURCE_NOT_FOUND"`                                                  |',
      '| Visualize by tags       | `visualize_relationships(workspace_id: "test-ws", project_number: 999, tags: ["release"])` (with `<C> -> <D>` linked; both carry `"release"` in `test-seed.md`)   | Diagram scoped to entries with `"release"` tag (`edges` includes `<C> -> <D>`)                                                              |',
      '| Visualize depth 3       | Link `<C> -> <D> -> <E>` (3 hops from `<A>`), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3)`                | Deeper traversal than default `depth: 2` (reaches `<E>` at hop 3)                                                                           |',
      '| Visualize custom limit  | Link `<D> -> <F>`, `<D> -> <G>` (> 5 connected nodes), then `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, depth: 3, limit: 5)` | Diagram limited to `5` entries (`entry_count: 5`)                                                                                           |',
      '| Graph resource          | Read `memory://graph`                                                                                                                                              | Compact Markdown (`text/markdown` MIME) neighborhood edge list, degrees (`↔N`), and unlinked entry IDs                                      |',
      '',
      '### 4.2 Causal Relationship Types',
      '',
      '| Test               | Command/Action                                                                                                                        | Expected Result                                                                                  |',
      '| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |',
      '| blocked_by type    | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "blocked_by")`   | Relationship created with `blocked_by` type                                                      |',
      '| resolved type      | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "resolved")`     | Relationship created with `resolved` type                                                        |',
      '| caused type        | `link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "caused")`       | Relationship created with `caused` type                                                          |',
      '| Causal viz arrows  | `visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>)`                                                | Mermaid shows `--x` (`blocked_by`), `==>` (`resolved`), `-.->` (`caused`) arrows                 |',
      '| Graph neighborhood | Read `memory://graph` (plus `memory://graph/test-ws` in `tests/unit/graph-briefing-pivots.test.ts`)                                  | Markdown (`text/markdown`): `- #from -<type>-> #to` edges including causal types                 |',
      '',
      '### 4.3 Strict Schema & Boundary Validation',
      '',
      '| Test                            | Command/Action                                                                                                                                                     | Expected Result                                                                                                                             |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Empty / type mismatch / loop    | `link_entries({})`, `from_entry_id: "abc"`, `entry_id: "abc"`, self-loop (`from_entry_id === to_entry_id`), invalid `relationship_type`/`format`/`source`          | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                                          |',
      '| Bounds, clamp & alias conflicts | `depth: 0` / `4`, `limit: 0`, `limit: 600` (auto-clamps to `500`), > 2000-char `description`, > 100-char tag, conflicting `from_entry_id`/`from` or `tags`/`q`     | `limit: 600` clamps to `500`; invalid bounds, lengths, and conflicting aliases fail closed with `VALIDATION_ERROR`                          |',
      '| Strict keys, workspace & tags   | `unknown_key_xyz: 123`, `workspace_id: ""` / `"   "`, `link_entries(..., workspace_id: "*")`, `visualize_relationships(tags: [] / ["   "] / q: "   ")`              | Fails closed with `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `.strict()`) instead of silent fallback             |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- Causal relationship types (`blocked_by`, `resolved`, `caused`) create correctly',
      '- `link_entries` and `visualize_relationships` return `success: false` (`RESOURCE_NOT_FOUND`) for nonexistent entry IDs',
      '- `visualize_relationships` shows distinct arrows for causal types and supports `tags`, `depth`, and `limit` filters',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictTagNameSchema`, numeric bounds (`limit: 600` auto-clamp to `500`), and alias conflict guards reject invalid inputs with `VALIDATION_ERROR` without `-32602` leakage',
      '- `memory://graph` returns the compact Markdown neighborhood edge list (`text/markdown`) covering recent edges and causal relationship types',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 5: Relationships & Visualization[\s\S]*$/, relBody);
  }
  if (file === 'test-seed.md') {
    fixedContent = fixedContent.replace(
      /(\| S(?:[1-9]|1[01])\s*\| `create_entry`\s*\|[^|\n]*`workspace_id: "test-ws"`, )(?![^|\n]*`project_number:)/g,
      '$1`project_number: 999`, '
    );
    fixedContent = fixedContent.replace(
      /\| S12 \| `team_create_entry\(workspace_id: "test-ws"\)` \| /g,
      '| S12 | `team_create_entry` | `workspace_id: "test-ws"`, `project_number: 999`, '
    );
    fixedContent = fixedContent.replace(
      /\| S(1[5-7]) \| `team_create_entry\(workspace_id: "test-ws"\)` \| /g,
      '| S$1 | `team_create_entry` | '
    );
    fixedContent = fixedContent.replace(
      /S7 already has `workspace_id: "test-ws"` — add S13–S14/g,
      'S7 already has `workspace_id: "test-ws"`, `project_number: 999` — add S13–S14'
    );
    fixedContent = fixedContent.replace(/`project_number: 5`/g, '`project_number: 999`');
    fixedContent = fixedContent.replace(/for project 5\b/g, 'for project 999');
    fixedContent = fixedContent.replace(
      /\| Cross-DB merged\s*\| `search_entries\([^\n`]+\)`\s*\| [^\n]+\|/,
      '| Cross-DB merged             | `search_entries(workspace_id: "test-ws", project_number: 999, query: "auth*", limit: 50)` | ≥ 2 results spanning `source: \'personal\'` (S1, S8) and `source: \'team\'` (S12, S16) (use `limit: 50` so accumulated personal runs do not crowd out team hits under `preserve` FTS rank order); `query: "architecture", limit: 50` collapses mirrored S11 onto personal with `alsoInTeam` |'
    );
    fixedContent = fixedContent.replace(
      /\| Rebuild vector index\s*\| `rebuild_vector_index`\s*\| `entriesIndexed` > 0\s*\|/,
      '| Rebuild vector index        | `rebuild_vector_index(workspace_id: "test-ws", project_number: 999)` | `success: true`, `entriesIndexed >= 0` (`0` when entries were auto-indexed at creation; `get_vector_index_stats({})` confirms `itemCount > 0`) |'
    );
    fixedContent = fixedContent.replace(
      /\| Semantic search\s*\| `semantic_search\(query: "improving performance"\)`/g,
      '| Semantic search             | `semantic_search(workspace_id: "test-ws", query: "improving performance")`'
    );
    fixedContent = fixedContent.replace(
      /\| Cross-project insights\s*\| `get_cross_project_insights\(\{\}\)`\s*\| `project_count ≥ 1`, project 5 appears with `entryCount ≥ 3`\s*\|/,
      '| Cross-project insights      | `get_cross_project_insights({})`                                             | `project_count ≥ 1`, project `999` appears with `entry_count ≥ 3` |'
    );
    fixedContent = fixedContent.replace(
      /\| Team cross-project insights\s*\| `team_get_cross_project_insights\(\{\}\)`\s*\| `project_count ≥ 1`, project 5 appears with `entryCount ≥ 3`\s*\|/,
      '| Team cross-project insights | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999)` | `project_count ≥ 1`, project `999` appears with `entry_count ≥ 3` |'
    );
    fixedContent = fixedContent.replace(
      /^- Cross-DB search[^\n]*includes `source: 'team'` entries$/m,
      '- Cross-DB search (`project_number: 999`, `query: "auth*"`, `limit: 50`) includes `source: \'team\'` entries'
    );
    fixedContent = fixedContent.replace(
      /^- Vector index rebuilt with `entriesIndexed > 0`$/m,
      '- Vector index rebuilt (`success: true`, `entriesIndexed >= 0`) and `get_vector_index_stats` shows `itemCount > 0`'
    );
    fixedContent = fixedContent.replace(
      /^- Semantic search returns results for `"improving performance"`$/m,
      '- Semantic search (`workspace_id: "test-ws"`) returns results for `"improving performance"`'
    );
    fixedContent = fixedContent.replace(
      /^- `get_cross_project_insights` returns `project_count ≥ 1` \(project 5 with ≥ 3 entries\)$/m,
      '- `get_cross_project_insights` returns `project_count ≥ 1` (project `999` with `entry_count ≥ 3`)'
    );
    fixedContent = fixedContent.replace(
      /^- `team_get_cross_project_insights` returns `project_count ≥ 1` \(project 5 with ≥ 3 entries\)$/m,
      '- `team_get_cross_project_insights` (`workspace_id: "test-ws", project_number: 999`) returns `project_count ≥ 1` (project `999` with `entry_count ≥ 3`)'
    );
  }

  if (file === 'test-config-reload.md') {
    const body = [
      '## Verification Requirements',
      '- Seeded test database (`mcp_test_db.db` via `use_test_db: true` with `workspace_id: "test-ws"`, `project_number: 999`; note `update_configuration` updates the running server\'s live `ConfigManager` globally regardless of `use_test_db`).',
      '- Disk persistence and file-watcher hot-reload apply only when the server is launched with `--config <path>` (or `MEMORY_JOURNAL_CONFIG`); otherwise `ConfigManager` applies updates in-memory only (`./mcp-config.json` does not exist by default; see `mcp-config-example.json` / `memory-journal-config-example.json` templates).',
      '- **NEVER modify host `mcp_config.json` or `memory-journal.config.json`.** Verify disk persistence and file-watcher hot-reload via an isolated temporary `--config` file or `tests/unit/config-and-project-tools.test.ts` + `tests/e2e/config-parsing.spec.ts`.',
      '',
      '## Step 1: Initial State Inspection',
      '',
      '1. Read `memory://briefing` to observe the initial briefing entries (`Latest:`) and graph pivots.',
      '2. Read `memory://health` (and inspect `tools/list` where supported) to confirm the baseline `toolFilter` (`filterString`, `enabledCount`, `totalCount`).',
      '',
      '## Step 2: Dynamic Configuration Update & Validation',
      '',
      '1. Call `update_configuration` directly with `{ use_test_db: true, briefing_graph: false, tool_filter: "full,-admin", briefing_entries: 5 }`.',
      '',
      '**Expected Result**:',
      '- `success: true`',
      '- `updated` contains `tool_filter`, `briefing_entries`, and `briefing_graph`.',
      '- The server emits `notifications/resources/updated` for `memory://briefing` and `notifications/tools/list_changed` / `notifications/resources/list_changed`.',
      '',
      '2. Validate strict Zod & boundary rejections on `update_configuration`:',
      '   - Unknown key (e.g. `unknown_key_xyz: 123`) -> `VALIDATION_ERROR`',
      '   - Out-of-range `briefing_entries` (`-1` and `101`) -> `VALIDATION_ERROR`',
      '   - Read-only wildcard `workspace_id: "*"` -> `VALIDATION_ERROR`',
      '   - Non-positive `project_number: 0` -> `VALIDATION_ERROR`',
      '   - Empty update (`{ use_test_db: true }`) -> `success: true`, `updated: []` with warning',
      '',
      '## Step 3: Verify Runtime State & Filter Enforcement',
      '',
      '1. Read `memory://briefing` again:',
      '   - `Latest:` shows up to 5 entries (`briefing_entries: 5`), and graph pivots (`↔N` entry degrees, `Unlinked (14d)`, `Active threads`, `Stale anchors`) are omitted in favor of the legacy `Graph` row (`briefing_graph: false`).',
      '2. Read `memory://health` (and re-inspect `tools/list` where supported):',
      '   - Confirms `toolFilter.filterString === "full,-admin"` (`enabledCount: 93` out of `110`, since `update_configuration` stays always enabled).',
      '3. Call an excluded `-admin` tool directly (e.g. `list_projects({ use_test_db: true })`):',
      '   - Fails with `TOOL_DISABLED` (`Tool \'list_projects\' is disabled by the active --tool-filter configuration.`).',
      '',
      '## Step 4: Verify Disk Persistence & File Watcher',
      '',
      '1. When testing against an isolated temporary `--config <path>` file (never host `mcp_config.json` or `memory-journal.config.json`), confirm `toolFilter`, `briefingEntries`, and `briefingGraph` persisted to disk, edit `briefingEntries` to `10` externally, wait for hot-reload, verify `memory://briefing` reflects the update, and clean up the temporary config file.',
      '2. In live host sessions without a disposable `--config` file, verify disk persistence and rapid external file-watcher hot-reload via `tests/unit/config-and-project-tools.test.ts` and `tests/e2e/config-parsing.spec.ts`.',
      '',
      '## Step 5: Restore Baseline Configuration',
      '',
      '1. Restore the live server back to baseline by calling `update_configuration({ use_test_db: true, briefing_graph: true, tool_filter: "full", briefing_entries: 10 })`.',
      '2. Read `memory://health` (`toolFilter.filterString === "full"`, `enabledCount: 110`) and `memory://briefing` (10 entries, graph pivots active), and call `list_projects({ use_test_db: true })` to confirm `-admin` tools are re-enabled.',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `update_configuration` applies `tool_filter`, `briefing_entries`, and `briefing_graph` dynamically and rejects invalid/out-of-range inputs with `VALIDATION_ERROR`',
      '- `memory://briefing` reflects `briefing_entries: 5` and legacy `Graph` row when `briefing_graph: false`',
      '- `memory://health` confirms `toolFilter.filterString === "full,-admin"` (`enabledCount: 93`) and excluded admin tools fail with `TOOL_DISABLED`',
      '- Disk persistence and file-watcher hot-reload verified safely (via isolated temp `--config` or `tests/unit/config-and-project-tools.test.ts` + `tests/e2e/config-parsing.spec.ts`, without touching host config files)',
      '- Baseline configuration (`tool_filter: "full"`, `briefing_graph: true`, `briefing_entries: 10`) restored and verified via `memory://health` (`enabledCount: 110`)'
    ].join('\n');
    fixedContent = fixedContent.replace(/## Verification Requirements[\s\S]*$/, body);
  }
  if (file === 'test-core-crud-create.md') {
    fixedContent = fixedContent.replace(
      /\*\*Scope:\*\* Create, read, update, and delete entry operations \(24 core tools — CRUD subset\)\./,
      '**Scope:** Entry creation, optional metadata persistence, and strict input validation (`create_entry`, with `get_github_context` pre-check for `issueUrl` auto-population).'
    );
    const crudCreateBody = [
      '## Phase 2: Entry CRUD Operations',
      '',
      '### 2.1 Create Entry',
      '',
      '> [!NOTE]',
      '> - Pass `workspace_id: "test-ws"` and `project_number: 999` on valid writes (unregistered `"test-ws"` requires `project_number`; omitting `project_number` on `"test-ws"` exercises the `Create No Project` rejection).',
      '> - `PreToolUse` / client schema pre-validation denies omitted, blank, or `"*"` top-level `workspace_id` on `create_entry`; verify omitted `workspace_id` (`create_entry({})`), explicit blank/non-string `workspace_id` with registered `project_number` / `MCP_WORKSPACE_ID`, type mismatches (`content: true`, `content: ["array"]`), and `--no-agent-healing` strict enum rejections via `tests/handlers/strict-project-blocking.test.ts`, `tests/handlers/tool-handler-coverage.test.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, and `tests/e2e/numeric-coercion.spec.ts`.',
      '> - Permanently delete all disposable personal entries afterward (`batch_delete_entries(..., permanent: true)` / `delete_entry(..., permanent: true)`, including any `"memory-journal-mcp"` entry created for `issueUrl auto-pop`) AND permanently remove any `share_with_team: true` copy from Team DB (`team_batch_delete_entries(..., permanent: true)`), confirming `S1–S17` and baseline `18` tags in `"test-ws"` remain intact.',
      '',
      '| Test                          | Command/Action                                                                                                                                                             | Expected Result                                                                                                                                                  |',
      '| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Minimal create                | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Test entry")`                                                                                        | Returns `{ success: true, id, entry }`                                                                                                                           |',
      '| Full create                   | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "planning", tags: ["test"], impact_score: 0.4, trust_score: 0.9, validation_status: "passed")` | Entry created with metadata and tags                                                                                                                             |',
      '| With GitHub linking           | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", issue_number: <N>)`                                                                            | Entry links `issueNumber: <N>` (`issueUrl` remains `null` on unregistered `"test-ws"`)                                                                           |',
      '| issueUrl auto-pop             | `get_github_context(repo: "memory-journal-mcp")` then `create_entry(workspace_id: "memory-journal-mcp", project_number: 5, content: "...", issue_number: <N>)` (omit `issue_url`) | `issueUrl` auto-populated from registered repo info (`https://github.com/neverinfamous/memory-journal-mcp/issues/<N>`); unregistered `"test-ws"` blocks CWD auto-pop |',
      '| Invalid entry_type            | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", entry_type: "invalid")`                                                                       | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types under `--no-agent-healing`) |',
      '| Invalid significance          | `create_entry(workspace_id: "test-ws", project_number: 999, content: "test", significance_type: "invalid")`                                                                | `{ success: true, entry: { significanceType: null, tags: ["significance:invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types under `--no-agent-healing`) |',
      '| With PR fields                | `create_entry(workspace_id: "test-ws", project_number: 999, content: "PR test", pr_number: 67, pr_status: "merged")`                                                       | Entry created with `prNumber: 67`, `prStatus: "merged"` persisted                                                                                                |',
      '| With workflow fields          | `create_entry(workspace_id: "test-ws", project_number: 999, content: "CI test", workflow_run_id: 123, workflow_name: "CI", workflow_status: "completed")`                  | Entry created with all workflow fields persisted                                                                                                                 |',
      '| With project_owner            | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", project_owner: "neverinfamous")`                                                               | Entry created with `projectOwner: "neverinfamous"` persisted                                                                                                     |',
      '| Explicit auto_context         | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Explicit context", auto_context: "{\\"commits\\":[\\"abc1234\\"]}")`                                  | Entry created with serialized `autoContext` JSON                                                                                                                 |',
      '| share_with_team               | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Shared entry", share_with_team: true)`                                                               | Entry in personal DB + team DB; response has `sharedWithTeam: true`, `author` (clean up both personal and team copies)                                           |',
      '| Default Type                  | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Type omitted")`                                                                                      | `entryType` defaults to `"personal_reflection"`                                                                                                                  |',
      '| Unrecognized Fields           | `create_entry(workspace_id: "test-ws", project_number: 999, content: "...", random_field: "ignore_me")`                                                                    | Structured `VALIDATION_ERROR` rejecting unrecognized key (`Unrecognized key: "random_field"`)                                                                    |',
      '| Blank / control-char & bounds | `create_entry(workspace_id: "test-ws", project_number: 999, ...)` with `content: ""`, `tags: ["   "]`, `tags: ["bad\\u0001tag"]`, `tags: ["bad\\ntag"]`, `pr_status: "invalid"`, `pr_number: "abc"`, `pr_number: 0`, `impact_score: 1.5` (plus blank `workspace_id` via Vitest/E2E) | Structured `VALIDATION_ERROR` rejecting each invalid input without `-32602` leakage                                                                              |',
      '| Create No Project             | `create_entry(workspace_id: "test-ws", content: "No project test")` (unregistered workspace without `project_number`)                                                      | Fails with `VALIDATION_ERROR` (`"Missing or unresolvable project_number..."`); omitted `workspace_id` / `{}` covered via `strict-project-blocking.test.ts` and `zod-sweep.spec.ts` (note: active `DEFAULT_WORKSPACE_ID` / `DEFAULT_PROJECT_NUMBER` or CWD `projectRegistry` resolves omitted scope) |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `create_entry` persists all optional fields (`tags`, `pr_number`/`pr_status`, `workflow_*`, `projectOwner`, `autoContext`, default `entryType: "personal_reflection"`).',
      '- `create_entry` with `share_with_team: true` creates entries in both personal and team DBs (`sharedWithTeam: true`, `author`).',
      '- `create_entry` auto-heals invalid `entry_type`/`significance_type` under default `agentHealing` (`entryType: "other"` / `significanceType: null` + tag) and rejects them with `VALIDATION_ERROR` listing valid enum values when `--no-agent-healing` is set.',
      '- `create_entry` with `issue_number` auto-populates `issueUrl` for registered workspaces (`memory-journal-mcp`, `project_number: 5`) after `get_github_context` while leaving `issueUrl: null` on unregistered `"test-ws"`.',
      '- `create_entry` rejects `.strict()` unrecognized keys, empty `content`, blank/control-character `tags`, blank/non-string `workspace_id`, invalid field bounds/coercions, and unresolvable project scope (`VALIDATION_ERROR`) without `-32602` leakage.',
      '- All disposable personal and team test entries are permanently cleaned up, leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact.',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 2: Entry CRUD Operations[\s\S]*$/, crudCreateBody);
  }
  if (file === 'test-core-crud-read.md') {
    if (!fixedContent.includes('Use disposable entries')) {
      fixedContent = fixedContent.replace(
        /### 2\.2 Read & Update\r?\n\r?\n\| Test/,
        [
          '### 2.2 Read & Update',
          '',
          '> [!NOTE]',
          '> Use disposable entries (`project_number: 999`, `workspace_id: "test-ws"`) for `<N>`, `<N_new>`, and `<test_id>` so `S1–S17` seed fixtures remain intact; link `<N>` to a seed entry (e.g., via `relationships`) to verify `include_relationships`, and clean up disposable entries afterward.',
          '',
          '| Test',
        ].join('\n')
      );
    }
    fixedContent = fixedContent.replace(
      /\| Update invalid type\s*\| `update_entry\(workspace_id: "test-ws", entry_id: <N>, entry_type: "invalid"\)`\s*\| Structured error listing valid enum values\s*\|/,
      '| Update invalid type       | `update_entry(workspace_id: "test-ws", entry_id: <N>, entry_type: "invalid")`           | `{ success: true, entry: { entryType: "other", ... } }` (auto-healed under default `agentHealing` without overwriting existing tags; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |'
    );
    fixedContent = fixedContent.replace(
      /\| History of new entry\s*\| `get_entry_history\(workspace_id: "test-ws", entry_id: <N>\)`\s*\| Returns empty list \(0 revisions\)\s*\|/,
      '| History of new entry      | `get_entry_history(workspace_id: "test-ws", entry_id: <N_new>)` (fresh unedited entry) | Returns empty list (0 revisions)                                         |'
    );
    fixedContent = fixedContent.replace(
      /\| History after update\s*\| `update_entry\(\.\.\., content: "Changed"\); get_entry_history\(\.\.\.\)`\s*\| Returns 1 revision with `revisionId: 1` and previous content snapshot\|/,
      '| History after update      | `update_entry(workspace_id: "test-ws", entry_id: <N_new>, content: "Changed"); get_entry_history(workspace_id: "test-ws", entry_id: <N_new>)` | Returns 1 revision with `revisionId: 1` and previous content snapshot |'
    );
    fixedContent = fixedContent.replace(
      /\| Restore nonexistent\s*\| `restore_entry\(workspace_id: "test-ws", entry_id: 999999\)`\s*\| Structured error: `\{ success: false, error: "Entry 999999 not found" \}`\s*\|/,
      '| Restore nonexistent       | `restore_entry(workspace_id: "test-ws", entry_id: 999999)`                                                                              | Structured error: `{ success: false, error: "Entry 999999 not found or not deleted" }`        |'
    );
  }
  if (file === 'test-core-search-filters-part1.md' || file === 'test-core-search-filters-part2.md') {
    if (!fixedContent.includes('Use a disposable archived entry')) {
      const archivedNote =
        file === 'test-core-search-filters-part2.md'
          ? [
              '## Importance, Pagination, Highlights & Hybrid Ranking',
              '',
              '> [!NOTE]',
              '> - Use a disposable archived entry (`workspace_id: "test-ws"`, `project_number: 999`, containing `"test"`, `is_archived: true`) to verify `include_archived: false` vs `true`, and a disposable `commit-narrative` entry (`workspace_id: "test-ws"`, `project_number: 999`, `tags: ["commit-narrative"]`, `auto_context: \'{"commits":["0000000"]}\'`) to verify `exclude_tags: ["commit-narrative"]` while keeping `S1–S17` intact, then permanently delete them afterward.',
              '> - When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` to enable cross-DB team merging (`source: \'team\'`, `alsoInTeam`).',
              '',
              '| Test',
            ].join('\n')
          : [
              '## Filters',
              '',
              '> [!NOTE]',
              '> - Use a disposable archived entry (`workspace_id: "test-ws"`, `project_number: 999`, containing `"test"`, `is_archived: true`) to verify `include_archived: false` vs `true` while keeping `S1–S17` intact, then permanently delete it afterward.',
              '> - When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` to enable cross-DB team merging (`source: \'team\'`, `alsoInTeam`).',
              '',
              '| Test',
            ].join('\n');
      fixedContent = fixedContent.replace(
        /## (?:Filters|Importance, Pagination, Highlights & Hybrid Ranking)\r?\n\r?\n\| Test/,
        archivedNote
      );
    }
    fixedContent = fixedContent.replace(
      /\| Date range \+ tags\s*\| `search_by_date_range\(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", tags: \["test"\]\)`\s*\| Only entries with "test" tag in date range\s*\|/,
      '| Date range + tags     | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", tags: ["testing"])`      | Only entries with "testing" tag in date range (S6, S9)                                                                                                                                        |'
    );
    fixedContent = fixedContent.replace(
      /\| Default no overhead\s*\| `search_entries\(workspace_id: "test-ws", query: "architecture"\)`\s*\| No `importanceScore` field present on entries \(default `sort_by: 'timestamp'`\)\s*\|/,
      '| Default no overhead   | `get_recent_entries(workspace_id: "test-ws", limit: 5)` / `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")` | No `importanceScore` field present on entries (default `sort_by: \'timestamp\'`; `search_entries` always attaches `importanceScore`)                                                        |'
    );
    fixedContent = fixedContent.replace(
      /^- `search_entries` with `mode: 'auto'` correctly identifies conversational prompts and bridges keyword \+ semantic via Reciprocal Rank Fusion$/m,
      "- `search_entries` with `mode: 'auto'` routes questions to `semantic (auto)` and 3+ word multi-term queries to `hybrid (auto)` via Reciprocal Rank Fusion"
    );
    fixedContent = fixedContent.replace(
      /^- Default `sort_by` \(timestamp\) produces zero overhead — no `importanceScore` field present$/m,
      '- Default `sort_by` (timestamp) produces zero overhead on `get_recent_entries` and `search_by_date_range` — no `importanceScore` field present (`search_entries` always attaches `importanceScore`)'
    );
    fixedContent = fixedContent.replace(
      /^- Hybrid mode properly supports `ftsWeight` and `semanticWeight` dynamic biasing multipliers$/m,
      '- Hybrid mode properly supports `fts_weight` / `semantic_weight` (`ftsWeight` / `semanticWeight`) dynamic biasing multipliers'
    );
  }
  if (file === 'test-core-search-fts.md') {
    const searchFtsBody = [
      '## Phase 3: Text Search',
      '',
      '> [!NOTE]',
      '> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`search_entries`, `search_by_date_range`, `get_recent_entries`, `list_tags`) so production/team DBs remain untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.',
      '> - **Cross-DB Team Merging**: When `projectRegistry` is active, pass `project_number: 999` alongside `workspace_id: "test-ws"` on `search_entries` / `search_by_date_range` (and `limit: 50` on `"test"` / `"auth*"`) so accumulated personal runs do not crowd out `source: \'team\'` hits or `alsoInTeam` on mirrored S11.',
      '> - **Client / `PreToolUse` Pre-Validation**: Verify omitted/blank/`"*"` `workspace_id` and non-matching JSON schema types blocked before transport via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/payloads-search.spec.ts`, `tests/handlers/search-tool-handlers.test.ts`, and `tests/handlers/search-fts-validation.test.ts`.',
      '',
      '| Test                            | Command/Action                                                                                                     | Expected Result                                                                                                                                                                                 |',
      '| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| FTS5 search                     | `search_entries(workspace_id: "test-ws", query: "architecture")`                                                   | ≥ 1 result — S1 and S11 both indexed; BM25 may rank S11 first; use `query: "authentication architecture"` to target S1 specifically (`degraded: false`, `searchMode: "fts (auto)"`)            |',
      '| FTS5 phrase                     | `search_entries(workspace_id: "test-ws", query: "\\"error handling\\"")`                                           | ≥ 1 result (S2) — exact phrase match only; the query param value must contain literal quotes (`"error handling"`), not JSON escape sequences                                                    |',
      '| FTS5 prefix                     | `search_entries(workspace_id: "test-ws", query: "auth*")`                                                          | ≥ 2 results (S1, S8) — matches `"authentication"`, `"authorization"`, etc.                                                                                                                      |',
      '| FTS5 boolean NOT                | `search_entries(workspace_id: "test-ws", project_number: 999, query: "deploy NOT staging", mode: "fts", limit: 50)` | Returns S3, S13 (plus team S12, S16) and excludes S5 (S5 contains `"staging"`; S11 does not contain `"deploy"`)                                                                                 |',
      '| FTS5 boolean OR                 | `search_entries(workspace_id: "test-ws", query: "deploy OR release", mode: "fts")`                                 | ≥ 2 results (S3, S4, S5 expected)                                                                                                                                                               |',
      '| FTS5 special chars (`\'`)        | `search_entries(workspace_id: "test-ws", query: "test\'s", mode: "fts")`                                            | `sanitizeFtsQuery` strips `\'` (`"tests"`) without FTS5 syntax error — Porter stemmer returns S6 plus `"test"`/`"tests"` hits (S9, S13, S14) with `degraded: false`                              |',
      '| FTS5 special chars (`%`)        | `search_entries(workspace_id: "test-ws", query: "100%", mode: "fts")`                                              | `sanitizeFtsQuery` strips `%` (`"100"`) without FTS5 syntax error — returns S6 (`degraded: false`)                                                                                              |',
      '| LIKE fallback (0-hit / punct)   | `search_entries(workspace_id: "test-ws", query: "back", mode: "fts")` (or `query: ":::"`)                          | `"back"` hits trigram index (`matchStrategy: "trigram"`, `degraded: false`, returning S8 `"feedback"` / S5 `"rollback"`); `":::"` (empty sanitized query) falls back to `LIKE` (`degraded: true`) |',
      '| 2.6 Exact Match True            | `search_entries(workspace_id: "test-ws", query: "architeqture", exact_match: true)`                                | 0 results (alias maps to `fuzzy_match: false`)                                                                                                                                                  |',
      '| 2.7 Exact Match False           | `search_entries(workspace_id: "test-ws", query: "architeqture", exact_match: false)`                               | ≥ 1 results (`correctedQuery: "architecture"`; bidirectional alias maps to `fuzzy_match: true` + `auto_correct: true`)                                                                          |',
      '| Question auto-mode              | `search_entries(workspace_id: "test-ws", query: "how did we fix performance")`                                     | Auto-mode 3+ word question routes to `hybrid (auto)` and returns S7                                                                                                                             |',
      '| Hybrid auto-mode                | `search_entries(workspace_id: "test-ws", query: "performance architecture fix")`                                   | Auto-mode 3+ word non-question query triggers `hybrid (auto)` RRF bridging FTS+Vector, returning S14/S7                                                                                         |',
      '| Forced semantic mode            | `search_entries(workspace_id: "test-ws", query: "improving performance", mode: "semantic")`                        | Bypasses FTS5, running `searchMode: "semantic"` pure vector similarity, returning S7/S10                                                                                                        |',
      '| Date range                      | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-01-31")`                  | Returns `{ success: true, entries: [...] }` array (`count: 0` when seed fixtures are outside Jan 2026)                                                                                          |',
      '| Cross-DB search                 | `search_entries(workspace_id: "test-ws", project_number: 999, query: "test", limit: 50)`                           | Results merge `source: \'personal\'` + `source: \'team\'` entries (and `alsoInTeam` on mirrored S11 via `query: "architecture", limit: 50`)                                                      |',
      '| Cross-DB date                   | `search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31")` | Results merge `source: \'personal\'` + `source: \'team\'` entries (with `alsoInTeam` on mirrored S11)                                                                                            |',
      '| Invalid date fmt                | `search_by_date_range(workspace_id: "test-ws", start_date: "Jan 1", end_date: "Jan 31")`                           | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }` with `YYYY-MM-DD` hint                                                                                          |',
      '',
      '### Strict Schema & Boundary Validation',
      '',
      '| Test                              | Command/Action                                                                                                     | Expected Result                                                                                                                                                                                 |',
      '| --------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |',
      '| Blank / strict workspace & keys   | `search_entries` & `search_by_date_range` with `workspace_id: "   "` / `""`, `unknown_key_xyz: 123` (`SearchEntriesSchema` / `SearchByDateRangeSchema` via Vitest/E2E if blocked pre-transport) | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) instead of silent CWD/default fallback                                                                |',
      '| Empty / whitespace / semantic req | `search_entries({})`, `search_entries(query: "   ")`, `search_entries(query: "", mode: "semantic")`, `search_by_date_range({})` | Structured `VALIDATION_ERROR` (query/filter required, semantic requires query, `start_date`/`end_date` required healing hint)                                                                   |',
      '| Bounds & enums                    | `search_entries` with `query` > 250 chars, `limit: 0` / `501` / `"abc"`, `project_number: 0` / `"abc"`, `fts_weight: 101`, invalid `mode`/`sort_by`/`entry_type`/`pr_status`, `cursor: "bad-cursor"`; `search_by_date_range` with `limit: 501`/`"abc"`, `sort_by: "blended"`, `start_date: "2026-02-30"`, inverted dates | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`; non-string JSON schema mismatches like `query: 123` verified in `tests/e2e/stdio-transport.spec.ts`)              |',
      '',
      '---',
      '',
      '## Success Criteria',
      '',
      '> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.',
      '',
      '- `search_entries` with `mode: \'auto\'` routes 1-2 word / quoted queries to `fts (auto)` and unquoted 3+ word queries (including questions) to `hybrid (auto)` via Reciprocal Rank Fusion.',
      '- `search_entries` `mode: \'fts\'` phrase, prefix, and boolean operators work correctly, and `sanitizeFtsQuery` handles special characters (`\'`, `%`) without FTS5 syntax errors.',
      '- `search_entries` gracefully falls back to trigram (`matchStrategy: \'trigram\'`) for 3+ char 0-hit FTS5 queries and `LIKE` (`degraded: true`) for punctuation-only / short queries.',
      '- `search_entries` gracefully falls back to fuzzy Levenshtein matching (`fuzzy_match: true` / `exact_match: false`) when FTS yields zero results.',
      '- Cross-DB merging with `project_number: 999` includes `source: \'personal\' | \'team\'` (and `alsoInTeam` on mirrored S11) across `search_entries` and `search_by_date_range`.',
      '- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, numeric bounds, enum checks, calendar date validation, and cursor validation reject invalid inputs with structured `VALIDATION_ERROR` (never raw `-32602`).',
    ].join('\n');
    fixedContent = fixedContent.replace(/## Phase 3: Text Search[\s\S]*$/, searchFtsBody);
  }
  return fixedContent;
}
