
# Re-Test memory-journal-mcp — Team Analytics & Cross-Project

**Scope:** Team analytics, cross-project insights, collaboration metrics, and team/insights resources (`team_get_statistics`, `team_get_cross_project_insights`, `team_get_collaboration_matrix`, `memory://team/*`, `memory://insights/*`), plus strict schema and scope boundary validation.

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


### 14.8 Team Analytics

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` alongside `workspace_id: "test-ws"` and `project_number: 999` on EVERY live Direct MCP call (`team_get_statistics`, `team_get_cross_project_insights`, `team_get_collaboration_matrix`) so `mj-production.db` and `memory-journal-team.db` stay untouched and queries target `S15–S17` (`alice`, `bob`) rather than redirecting to `"memory-journal-mcp"` / project `5` when `projectRegistry` is active.
> - **Resource Read Isolation**: `read_resource` (`memory://team/recent`, `memory://team/statistics`, `memory://insights/digest`, `memory://insights/team-collaboration`) ignores `use_test_db` and reads primary DBs; treat live resource reads as read-only URI/shape/telemetry checks and verify seeded `"alice"`/`"bob"` resource enrichment and cross-author link collaboration metrics via `tests/handlers/team-analytics.test.ts`, `tests/handlers/insights-resources.test.ts`, and `tests/handlers/resource-prompt-branches.test.ts`.
> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `start_date: 123`, `min_entries: true`, `limit: true`, `period: 123`, `group_by: 123`) blocked before transport are verified via `tests/handlers/team-analytics.test.ts` and `tests/e2e/stdio-transport.spec.ts`.

| Test             | Command/Action                                                                                     | Expected Result                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Default stats    | `team_get_statistics(workspace_id: "test-ws", project_number: 999, use_test_db: true)`             | `totalEntries`, `entriesByType`, `entriesByPeriod`, `authors` array                |
| Group by month   | `team_get_statistics(workspace_id: "test-ws", project_number: 999, group_by: "month", use_test_db: true)` | `entriesByPeriod` periods grouped by month (`YYYY-MM`)                             |
| Group by day     | `team_get_statistics(workspace_id: "test-ws", project_number: 999, group_by: "day", use_test_db: true)` | `entriesByPeriod` periods grouped by day (`YYYY-MM-DD`)                            |
| Author breakdown | Inspect `authors` field                                                                            | Array of `{ author, count }` including `"alice"` and `"bob"` from S15–S17          |

### 14.10 Team Cross-Project Insights

| Test                 | Command/Action                                                                                                                               | Expected Result                                                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Default insights     | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                           | `project_count ≥ 1`, project `999` with `entry_count ≥ 3`, `top_tags` and `time_distribution`    |
| Insights with dates  | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", use_test_db: true)` (plus empty window `2026-01-01`..`2026-03-01` or `2099-01-01`..`2099-12-31`) | Date-filtered — project `999` visible within active window; empty window yields `project_count: 0`, `projects: []` |
| Insights min_entries | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 1, use_test_db: true)` (and `"1"` string coercion) | Same or more projects than default (`min_entries: 3`)                                            |
| Empty result         | `team_get_cross_project_insights(workspace_id: "test-ws", project_number: 999, min_entries: 9999, use_test_db: true)`                        | `project_count: 0`, `total_entries: 0`, `projects: []`, `inactive_projects: []`, `time_distribution: []`, `message` present |

### 14.14 Team Resources

| Test             | URI                        | Expected Result                                                                                                          |
| ---------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Recent entries   | `memory://team/recent`     | JSON with `entries` (author-enriched), `count`, `source: "team"` (live primary DB shape check + isolated DB test)        |
| Statistics       | `memory://team/statistics` | `configured: true`, `totalEntries`, `authors` array, `source: "team"` (live primary DB shape check + isolated DB test)   |
| Author breakdown | `memory://team/statistics` | `authors` contains `{ author: "<name>", count: N }` for each contributor (verified on seeded DB in `team-analytics.test.ts`) |

### 14.15 Insights & Team Collaboration Metrics

| Test                 | Command/Action                                                                                                     | Expected Result                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Matrix structure     | `team_get_collaboration_matrix(workspace_id: "test-ws", project_number: 999, use_test_db: true)` (plus `period: "week"` / `"quarter"`) | `totalAuthors`, `totalEntries`, `authorActivity`, `crossAuthorLinks`, and `impactFactor` arrays present                  |
| Matrix author        | Inspect `team_get_collaboration_matrix` result                                                                     | Authors `"alice"` and `"bob"` (from S15–S17) exist in `authorActivity` (`crossAuthorLinks`/`impactFactor` verified in `team-analytics.test.ts`) |
| Digest resource      | Read `memory://insights/digest`                                                                                    | Either `{ success: true, snapshot, source }` JSON or graceful `"No digest available for the current workspace."` error   |
| Team collab resource | Read `memory://insights/team-collaboration`                                                                        | `{ success: true, matrix: { totalAuthors, totalEntries, authorActivity, crossAuthorLinks, impactFactor } }`              |

### 14.16 Strict Schema & Boundary Validation

| Test                                  | Command/Action                                                                                                                               | Expected Result                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Blank, wildcard & registry scope      | Pass `workspace_id: ""` / `"   "`, `workspace_id: "*"` / `"default"` / `"test-ws"` without `project_number`, `workspace_id: "memory-journal-mcp", project_number: 999`, `workspace_id: "test-ws", project_number: 5`, and `project_number: 0` / `-1` / `1.5` / `"01"` / `"abc"` / `""` across all 3 tools | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |
| Strict keys, bounds, dates & aliases  | Pass `unknown_key_xyz: 123` and `query: "x"` on all 3 tools; `group_by: "invalid"`, `group_by: "day", period: "month"`, `timeframe: ""` on `team_get_statistics`; `min_entries: 0`/`-1`/`1.5`/`"abc"`, `limit: 0`/`501`, `start_date: ""`/`"2026-02-30"`, inverted dates on `team_get_cross_project_insights`; `period: "invalid"`, `limit: 0`/`101`/`1.5`/`"abc"` on `team_get_collaboration_matrix` | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`); valid `session_id`, string coercions (`"999"`, `"1"`, `"10"`), and `team_get_statistics` `daily`/`timeframe` heal cleanly |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_get_statistics` returns `totalEntries`, `entriesByType`, `entriesByPeriod` (`day`/`week`/`month`), and `authors` breakdown including `"alice"` and `"bob"` in `"test-ws"` / project `999` (`use_test_db: true`).
- `team_get_cross_project_insights` returns `project_count ≥ 1` with `entry_count ≥ 3`, `top_tags`, and `time_distribution`, enforces `start_date`/`end_date` & `min_entries >= 1`, and returns complete empty schema fields (`projects: []`, `message`) when empty.
- `team_get_collaboration_matrix` returns `authorActivity`, `crossAuthorLinks`, and `impactFactor` for `"alice"` and `"bob"`, supports `week`/`month`/`quarter` & `session_id`, and `memory://team/*` + `memory://insights/*` resources return compliant payloads.
- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, numeric bounds, calendar date validation, and per-project tenant isolation reject invalid inputs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.