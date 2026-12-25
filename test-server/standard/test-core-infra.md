# Re-Test memory-journal-mcp — Core Infrastructure

**Scope:** Server health, briefing resource, protocol validation scripts, and GitHub status resource.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.
- **Test DB Isolation:** Pass `use_test_db: true` on every live tool call (and top-level `mj_execute_code` call) so `mj-production.db` and `memory-journal-team.db` remain untouched.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/server/mcp-server/tool-registration/call-interceptor-helpers.ts` or `src/codemode/normalizers/`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with the `mcp-builder` skill.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm exec eslint <modified-files>` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm exec eslint <modified-files>` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary. If any disposable GitHub test project was created via `create_github_project` or `mj.github.createGithubProject`, include a prominent **GitHub UI Cleanup Reminder** listing its `title`, `#projectNumber`, and `url` so the user can delete it in the GitHub UI.
---

## Phase 1: Core Infrastructure

> [!NOTE]
> - Pass `use_test_db: true` on all live Direct MCP tool calls (`test_simple`, `test_error_handling`, `trigger_progress`, `get_statistics`, `create_entry`, `delete_entry`) so test writes stay isolated in `testDb`. `read_resource` (`memory://health`, `memory://metrics/latency`, `memory://briefing`, `memory://github/status`, `memory://metrics/summary`) reads primary DBs read-only.
> - Pass `workspace_id: "test-ws"` and `project_number: 999` on `get_statistics` for seeded workspace telemetry.
> - Host `PreToolUse` requires explicit `workspace_id` and `project_number: 5` on `create_entry` for `"memory-journal-mcp"`. Verify `repo`-only (`repo: "memory-journal-mcp"` without `workspace_id`/`project_number`) auto-resolution via Vitest (`tests/handlers/strict-project-blocking.test.ts`), and immediately permanently delete any live disposable entry created in `testDb` (`delete_entry(..., permanent: true, use_test_db: true)`).

### 1.1 Server Health & Connectivity

| Test               | Command/Action         | Expected Result                                                                                 |
| ------------------ | ---------------------- | ----------------------------------------------------------------------------------------------- |
| Basic connectivity | `test_simple`          | Returns echo message; rejects unknown `.strict()` keys and `message` > 50,000 chars (`VALIDATION_ERROR`) |
| Error handling     | `test_error_handling(error_type: "zod", message: "Test")` | Returns structured error for `zod`/`type`/`database`/`generic`/`memory_journal`; rejects `{}` / invalid `error_type` / unknown `.strict()` keys / `message` > 50,000 chars (`VALIDATION_ERROR`) |
| Trigger progress   | `trigger_progress`     | Emits progress notifications and returns complete; rejects unknown `.strict()` keys (`VALIDATION_ERROR`) |
| Health resource    | Read `memory://health` | Shows DB stats, tool filter status, vector index health                                         |
| Health team block  | Read `memory://health` | Includes `teamDatabase` block with `configured`, `database`, `backups` (requires `TEAM_DB_PATH`) |
| Statistics         | `get_statistics(workspace_id: "test-ws", project_number: 999)` | Returns `structuredContent` with entry counts, types, periods           |
| Enhanced analytics | `get_statistics(workspace_id: "test-ws", project_number: 999)` | Returns `decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics` |
| Database Indexes   | Verify via `tests/database/native-connection.test.ts`, `tests/database/migration-035-relationships.test.ts`, or SQLite `PRAGMA index_list('memory_journal')` / `PRAGMA index_list('relationships')` | Active composite/partial/covering indexes (`idx_memory_journal_recent`, `idx_memory_journal_ws_active_recent`, `idx_memory_journal_type_timestamp`, `idx_memory_journal_ws_recent`, `idx_memory_journal_ws_proj_recent`, `idx_memory_journal_project_recent`, `idx_relationships_from_to_type`, `idx_relationships_to_from_type`, 5-col `idx_relationships_created_at`) exist; legacy `idx_memory_journal_active_timestamp`, `idx_memory_journal_active_recent`, `idx_relationships_from`, and `idx_relationships_to` remain pruned |
| Repo Auto-Resolve  | `create_entry(content: "auto-resolve", repo: "memory-journal-mcp")` | `healAgentHallucinations` + `resolveProjectContext` resolve `"memory-journal-mcp"` to `workspaceId: "memory-journal-mcp"`, `projectNumber: 5` from `projectRegistry` (verify `repo`-only via Vitest when `PreToolUse` requires explicit scope; permanently delete any live disposable entry afterward) |
| Latency resource   | Read `memory://metrics/latency` | Returns YAML per-tool percentile data (`p50_ms`, `p95_ms`, `p99_ms`, `min_ms`, `max_ms`, `count`) after prior tool calls, or graceful empty note if no tool calls have been recorded |

### 1.2 Briefing Resource

| Test                             | Command/Action                   | Expected Result                                                                                        |
| -------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Read briefing                    | Read `memory://briefing`         | Returns `text/markdown` table + directive footer with context, journal stats, GitHub stats, etc.       |
| Verify `lastModified` annotation | Check resource metadata          | ISO 8601 timestamp (client-dependent — host clients may not expose MCP annotations directly)             |
| Confirm output structure         | Inspect briefing Markdown        | Formatted Markdown table with `**GitHub**`, `**Journal**`, `**Graph**`, `**Git History**`, and optional `**Tracking**`/`**Config**`/`**Insights**` rows |
| Team DB count & previews         | Inspect `**Journal**` row        | Includes inline `Team: <N>` count and `Team:` preview line when `TEAM_DB_PATH` is set and `BRIEFING_INCLUDE_TEAM=true` (omitted when `false`, the default) |
| Workflow summary & runs          | Inspect `**GitHub**` row CI segment | Shows workflow counts (`N passing · M failing`) when `BRIEFING_WORKFLOW_STATUS=true` and named run icons (`✅`/`❌`) when `BRIEFING_WORKFLOW_COUNT > 0`; CI is suppressed by default when both are unset/`0` |
| Rules & Skills resources         | Read `memory://rules` and `memory://skills` | `RULES_FILE_PATH` (`memory://rules`, Markdown) and `SKILLS_DIR_PATH` + shipped skills (`memory://skills`, JSON `{ configured, skills, count }`) are served via dedicated resources rather than fields on `memory://briefing` |

### 1.3 Protocol Validation — Automated Vitest & Playwright Suites

> [!IMPORTANT]
> These checks verify server-startup, transport, and CLI behavior via Vitest and Playwright rather than direct agent MCP calls. Run Vitest and Playwright strictly sequentially (never concurrently), rebuild (`pnpm run build`) only if `dist/` is missing/stale or `src/` changed, and clean up orphaned test processes afterward.

```powershell
# Rebuild dist/ only if missing/stale or src/ changed
pnpm run build

# Vitest — Instruction filters, annotations, schemas, metrics persistence, indexes, and diagnostic/scope boundaries
pnpm exec vitest run --maxWorkers=2 tests/handlers/tool-annotations.test.ts tests/handlers/tool-output-schemas.test.ts tests/server/filter-instructions.test.ts tests/unit/observability-and-resources.test.ts tests/database/native-connection.test.ts tests/handlers/strict-project-blocking.test.ts tests/handlers/targeted-gap-closure.test.ts

# Playwright — Instructions, tools/schemas, prompts, progress, team fallback, subscriptions, Prometheus, CLI/config, HTTP/stdio boundaries
pnpm run pretest:e2e
$env:PLAYWRIGHT_WORKERS='1'; pnpm exec playwright test --workers=1 --retries=0 tests/e2e/resources-instructions-levels.spec.ts tests/e2e/tools.spec.ts tests/e2e/prompts.spec.ts tests/e2e/prompts-expanded.spec.ts tests/e2e/progress-notifications.spec.ts tests/e2e/payloads-team.spec.ts tests/e2e/subscriptions.spec.ts tests/e2e/prometheus.spec.ts tests/e2e/cli-commands.spec.ts tests/e2e/config-parsing.spec.ts tests/e2e/boundary.spec.ts tests/e2e/stdio-transport.spec.ts tests/e2e/security.spec.ts
```

| Check               | Expected                                                             |
| ------------------- | -------------------------------------------------------------------- |
| Instruction levels  | `essential` (~1.4K) < `detailed` (~3.7K) < `full` (~7.0K tokens) via `--instruction-level` |
| Tool annotations    | 117 tools, all with `annotations`                                    |
| Filter instructions | Output confirms correct filtering of config sections                 |
| Prompts API         | Successfully fetches and parses all registered prompts               |
| Progress            | Both native and code-mode progress APIs successfully complete        |
| Team DB Fallback    | Graceful rejection when TEAM_DB_PATH is missing                      |
| Subscriptions       | Subscriptions are authorized via scope checks and emit notifications upon mutation |
| Prometheus Metrics  | HTTP endpoint returns prometheus exposition format with tool metrics |
| Metrics Persistence | Server loads/saves JSON metrics across restarts automatically        |
| Config Validation   | Error aggregation catches multiple validation failures cleanly       |

### 1.4 GitHub Status Resource

| Test              | Command/Action                                                                                                   | Expected Result                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Read status       | Read `memory://github/status` (use `memory://github/status/{repo}` or `{owner}/{repo}` for multi-project setups) | Compact JSON with repo, branch, CI, issues, PRs, Kanban summary  |
| CI status mapping | Verify CI status value                                                                                           | Shows `passing`, `failing`, `pending`, `cancelled`, or `unknown` |
| Milestone data    | Inspect status data                                                                                              | Includes milestones summary (open count, completion percentages) |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `test_simple` returns echo message and rejects unknown `.strict()` keys and oversized `message` (`VALIDATION_ERROR`).
- `test_error_handling` returns structured errors based on `error_type` and rejects `{}` / invalid `error_type` / unknown `.strict()` keys / oversized `message` (`VALIDATION_ERROR`).
- `memory://health` shows DB stats, vector index health, and `teamDatabase` block.
- `memory://briefing` returns complete `text/markdown` table with expected context (respecting `BRIEFING_*` flags), while `memory://rules` and `memory://skills` serve rules/skills metadata.
- Server instructions length respects `--instruction-level`: `essential` (~1.4K tokens) < `detailed` (~3.7K) < `full` (~7.0K).
- 117 tools total registered and annotated correctly.
- `get_statistics` returns all 4 enhanced analytics metrics (`decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics`).
- `memory://github/status` returns compact JSON with CI, issues, PRs, Kanban summary, and milestones.
- Verified that active composite and partial performance indexes exist (`idx_memory_journal_recent`, `idx_memory_journal_ws_active_recent`, `idx_memory_journal_type_timestamp`, etc.) and legacy shadowed indexes remain pruned.
- `healAgentHallucinations` + `resolveProjectContext` correctly auto-resolve a `repo` string (e.g., `"memory-journal-mcp"`) into `workspace_id: "memory-journal-mcp"` and `project_number: 5` based on `projectRegistry` (verified via Vitest when host `PreToolUse` requires explicit scope).
- Prometheus `/metrics` endpoint exports tool tracking data correctly when `--metrics-export` is enabled.
- Metrics persistence loads and saves telemetry across server restarts when `--persist-metrics` is enabled.