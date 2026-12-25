# Re-Test memory-journal-mcp — Resources

**Scope:** Static MCP resources (core + alias endpoints — happy path + error paths). See `test-resources-template.md` for template resources.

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

## Phase 10: All Resources

> [!NOTE]
> - `read_resource` is read-only against primary DBs. Never mutate production or team DBs; pass `use_test_db: true` on any live tool call if invoked.
> - When host `PreToolUse` hooks rewrite bare `memory://briefing`, `memory://graph`, `memory://repo-map`, `memory://agent-id`, `memory://agent-context`, or `memory://journal/*` URIs to `/{repo}` templates, verify direct bare resolution via `tests/handlers/resource-handlers.test.ts`, `tests/e2e/resources.spec.ts`, and `tests/e2e/resources-complete.spec.ts`.
> - When `RULES_FILE_PATH`, `MEMORY_JOURNAL_WORKFLOW_SUMMARY`, or `TEAM_DB_PATH` are configured on the live host, verify their unconfigured `-32602` / `-32002` error paths via `tests/handlers/resource-handler-coverage.test.ts`, `tests/handlers/insights-resources.test.ts`, `tests/handlers/team-resource-handlers.test.ts`, and `tests/e2e/resources-complete.spec.ts`.

### 1.1 Static Resources

| Resource           | URI                                    | Test                                                                                                                                                                     |
| ------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Briefing           | `memory://briefing`                    | Returns pre-formatted Markdown string containing a dense 2-column context table (`**GitHub**`, `**Journal**` with `test_entry` secondary-bucket demotion, `**Graph**` with cross-section unfenced `Active threads` dedup and conditional `Decision conflicts:`, per-response `<untrusted_remote_content_<32-hex>>` fences) + directive footer |
| Instructions       | `memory://instructions`                | Full server instructions — verify it references enabled tools (up to 117) and key resources                                                                              |
| Recent entries     | `memory://recent`                      | Read, verify 10 entries with typed fields                                                                                                                                |
| Significant        | `memory://significant`                 | Verify entries have `importance`, sorted by importance (primary), timestamp (secondary)                                                                                  |
| Significant order  | `memory://significant`                 | Compare adjacent entries: `entries[0].importance >= entries[1].importance` etc.                                                                                          |
| Health             | `memory://health`                      | Shows DB stats, tool filter status, vector index health, team DB status, audit status, metrics summary                                                                   |
| GitHub status      | `memory://github/status`               | Compact JSON with repo, branch, CI, issues, PRs, Kanban summary (includes milestones)                                                                                    |
| GitHub milestones  | `memory://github/milestones`           | Open milestones with completion percentages                                                                                                                              |
| Actions recent     | `memory://actions/recent`              | Recent workflow runs (verify graceful DB fallback output when GitHub unavailable / no workflow entries exist)                                                            |
| Team recent        | `memory://team/recent`                 | Author-enriched entries, `source: "team"`, `count` (throws `-32002` `ResourceNotFound` when `TEAM_DB_PATH` is not configured)                                            |
| Team statistics    | `memory://team/statistics`             | `configured: true`, `authors` array with `{ author, count }`, `source: "team"` (throws `-32002` `ResourceNotFound` when `TEAM_DB_PATH` is not configured)                |
| Help index         | `memory://help`                        | Lists all tool groups with counts, descriptions, `staticTopics`, and `totalTools`                                                                                        |
| Graph neighborhood | `memory://graph`                       | Summary of recent 14-day relationships (`edges (prioritized, newest first)` Tier 0/1/2 ordering), node degrees, and unlinked entry IDs                                   |
| Repo map           | `memory://repo-map`                    | Directory tree, live file counts, cached git recency, and SQLite entry anchors                                                                                           |
| Tools catalog      | `memory://tools/available`             | Runtime Markdown summary of active tool filter state and currently enabled/disabled tools                                                                                |
| Rules              | `memory://rules`                       | Rules file content (requires `RULES_FILE_PATH`); throws `-32602` `InvalidParams` when not set                                                                            |
| Workflows          | `memory://workflows`                   | Workflow summary (requires `MEMORY_JOURNAL_WORKFLOW_SUMMARY` or `--workflow-summary`); throws `-32602` `InvalidParams` when not set                                      |
| Skills             | `memory://skills`                      | Indexed skills listing (bundled shipped skills + user-configured skills via `SKILLS_DIR_PATH`)                                                                           |
| Metrics summary    | `memory://metrics/summary`             | Session metrics YAML: `up_since`, `as_of`, `total_calls`, `total_errors`, `error_rate_pct`, `total_duration_ms`, `avg_duration_ms`, token totals, `total_resource_reads`, `tools_called`, `resources_read` |
| Metrics tokens     | `memory://metrics/tokens`              | Per-tool token breakdown YAML: `tool`, `calls`, `input_tokens`, `output_tokens`, `avg_output_tokens` (sorted by `output_tokens` desc, or graceful empty note)            |
| Metrics system     | `memory://metrics/system`              | Process system metrics YAML: `up_since`, `uptime_seconds`, `process_memory_mb`, `node_version`, `platform`, `as_of`                                                      |
| Metrics users      | `memory://metrics/users`               | Per-user metrics YAML (when OAuth user identifiers are active, or graceful empty note)                                                                                   |
| Metrics latency    | `memory://metrics/latency`             | Per-tool latency percentiles (`p50_ms`/`p95_ms`/`p99_ms`) with `min_ms`/`max_ms` bounds (or graceful empty note)                                                         |
| Metrics resources  | `memory://metrics/resources`           | Resource read telemetry YAML: `as_of` and per-URI `uri`, `read_count`, `error_count` (or graceful empty note)                                                             |
| Audit log          | `memory://audit`                       | Last 50 audit entries with `session_summary` (`total_tokens`, `total_duration_ms`, `error_count`, `dropped_count`, `redact_mode`), or graceful unconfigured note         |
| Insights digest    | `memory://insights/digest`             | Workspace digest snapshot (`source: "computed"` or `"persisted"`; throws `-32603` `InternalError` only when neither live compute nor persisted snapshot is available)      |
| Insights team      | `memory://insights/team-collaboration` | Team collaboration matrix with `authorActivity` and `impactFactor` (throws `-32002` `ResourceNotFound` when `TEAM_DB_PATH` is not configured)                          |
| Project staleness  | `memory://staleness`                   | Overview of staleness across all registered projects (`thresholds` and `active`/`recent`/`stale`/`inactive` buckets)                                                     |

### 1.1b Static Alias Resources (12 aliases — 39 static total)

| Alias URI                        | Canonical Target               | Verification                                                    |
| -------------------------------- | ------------------------------ | --------------------------------------------------------------- |
| `memory://journal/recent`        | `memory://recent`              | Resolves recent entries payload identically                     |
| `memory://journal/briefing`      | `memory://briefing`            | Resolves briefing Markdown table identically                    |
| `memory://journal/graph`         | `memory://graph`               | Resolves 14-day relationship neighborhood identically           |
| `memory://journal/repo-map`      | `memory://repo-map`            | Resolves repo map payload identically                           |
| `memory://journal/agent-id`      | `memory://agent-context/default` | Resolves sticky/active session context cleanly                |
| `memory://journal/agent-context` | `memory://agent-context/default` | Resolves sticky/active session context cleanly                |
| `memory://entries/recent`        | `memory://recent`              | Resolves recent entries payload identically                     |
| `memory://status`                | `memory://health`              | Resolves server health stats identically                        |
| `memory://server`                | `memory://health`              | Resolves server health stats identically                        |
| `memory://tools`                 | `memory://help`                | Resolves tool group help index identically                      |
| `memory://agent-id`              | `memory://agent-context/default` | Resolves sticky/active session context cleanly                |
| `memory://agent-context`         | `memory://agent-context/default` | Resolves sticky/active session context cleanly                |

### 1.1c Error Paths & Telemetry

| Check                     | URI / Trigger                              | Expected Result                                                                                                                       |
| ------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Unknown static URI        | `memory://nonexistent`                     | Throws `-32002` (`Resource not found: memory://nonexistent`) and increments `error_count` in `memory://metrics/resources` + `total_resource_reads` in `memory://metrics/summary` |
| Oversized URI (> 8192 B)  | `memory://briefing?q=<8193+ UTF-8 bytes>`  | Throws `-32602 InvalidParams` (`Resource URI exceeds maximum allowed length (8192 bytes)`) — verified via `tests/unit/audit-pass50-security-regression.test.ts` |
| Unconfigured optional     | `memory://rules`, `memory://workflows`, `memory://team/*`, `memory://insights/team-collaboration` | Fail closed with `-32602 InvalidParams` (`rules`, `workflows`) or `-32002 ResourceNotFound` (`team/*`, `insights/team-collaboration`) |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All 27 core static MCP resources and 12 static aliases (39 total) return expected `mimeType`, structured data/markdown, and documented unconfigured error codes (`-32602` for `rules`/`workflows`, `-32002` for `team/*` & `insights/team-collaboration`, `-32603` when no digest exists).
- `memory://significant` entries include `importance` sorted descending (primary) and by timestamp descending (secondary).
- Unknown static URIs (e.g. `memory://nonexistent`) fail closed with `-32002` `Resource not found` and increment `memory://metrics/resources` error telemetry (`error_count`) and `memory://metrics/summary` `total_resource_reads`.