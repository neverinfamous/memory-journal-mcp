# Re-Test memory-journal-mcp — Semantic Search & Analytics

**Scope:** Semantic/vector search, vector index management, statistics analytics, and cross-project insights.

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

## Phase 4: Semantic Search

> [!NOTE]
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`semantic_search`, `get_vector_index_stats`, `rebuild_vector_index`, `add_to_vector_index`, `get_statistics`, `get_cross_project_insights`, `get_recent_entries`, `list_tags`) so production/team DBs remain untouched and `S1–S17` + baseline `18` tags in `"test-ws"` stay intact.
> - **Workspace & Seed Scope**: Pass `workspace_id: "test-ws"` (and `project_number: 999` where cross-DB or project-scoped seed hits are checked, and `limit: 50` on `entry_id` / cross-DB checks when prior seed runs exist) so `projectRegistry` does not redirect queries away from `"test-ws"`.
> - **Client / `PreToolUse` Pre-Validation**: Verify `undefined`/blank/`"*"` `workspace_id`, `.describe()` coverage, and non-matching JSON schema types blocked before transport via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/e2e/payloads-search.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/handlers/vector-tool-handlers.test.ts`, `tests/handlers/analytics-branches.test.ts`, and `tests/handlers/semantic-analytics-validation.test.ts`.

| Test                     | Command/Action                                                                                                     | Expected Result                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Vector index stats       | `get_vector_index_stats({})`                                                                                       | Shows `available: true`, `itemCount > 0`, `modelName`, `dimensions`                                                       |
| Rebuild index            | `rebuild_vector_index(workspace_id: "test-ws", project_number: 999)`                                               | `success: true`, `entriesIndexed >= 0` (`0` when already auto-indexed; `get_vector_index_stats` shows `itemCount > 0`)   |
| Semantic query           | `semantic_search(workspace_id: "test-ws", query: "improving performance")`                                         | ≥ 1 result — S7 (and S14/S10 at lower thresholds) semantically similar                                                    |
| Related by ID            | `semantic_search(workspace_id: "test-ws", entry_id: <S7_id>, limit: 50)`                                           | Bypasses query inference natively (`entryId: <S7_id>`, excluding S7 itself; `limit: 50` includes S10 alongside S6/S9/S14) |
| Custom threshold         | `semantic_search(workspace_id: "test-ws", query: "performance", similarity_threshold: 0.5)`                        | Fewer results than default threshold (`0.25`)                                                                             |
| Personal filter          | `semantic_search(workspace_id: "test-ws", query: "test", is_personal: true)`                                       | Only `isPersonal: true` entries in results (`is_personal: false` isolates non-personal S3/team hits)                      |
| Tags & type filters      | `semantic_search(workspace_id: "test-ws", query: "test", tags: ["testing"])` / `entry_type: "code_review"`        | Only entries matching the specified `tags` / `exclude_tags` / `entry_type` metadata filter                                |
| Dates filter             | `semantic_search(workspace_id: "test-ws", query: "test", start_date: "2026-01-01")`                                | Only entries within `[start_date, end_date]` (check an older `end_date` window to verify exclusion)                       |
| Hint on empty (disabled) | `semantic_search(workspace_id: "test-ws", query: "xyznonexistent", hint_on_empty: false)`                          | Returns `count: 0` with empty-result `hint` suppressed (`undefined`)                                                      |
| Hint on empty / quality  | `semantic_search(workspace_id: "test-ws", query: "xyznonexistent")` & `similarity_threshold: 0.05, hint_on_empty: false` | Empty search shows threshold hint when enabled; low-similarity hits (`< 0.5`) always emit the noise quality-gate `hint`  |

## Phase 4.2: Analytics & Index Management

| Test                     | Command/Action                                                                                                     | Expected Result                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Stats group by month     | `get_statistics(workspace_id: "test-ws", group_by: "month")`                                                       | Periods grouped by month (`YYYY-MM`), plus `entriesByType`, `decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics` |
| Stats group by day       | `get_statistics(workspace_id: "test-ws", group_by: "day")`                                                         | Periods grouped by day (`YYYY-MM-DD`)                                                                                     |
| Stats with dates         | `get_statistics(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31")`                        | Returns `dateRange` in response; verify narrow empty window (e.g., `2026-01-01`..`2026-03-01`) yields `totalEntries: 0`    |
| Stats project breakdown  | `get_statistics(project_breakdown: true)`                                                                          | Returns `projectBreakdown` array with per-project stats across `workspace_id: "*"`                                        |
| Cross-project insights   | `get_cross_project_insights({})`                                                                                   | `project_count ≥ 1`, `projects` array with project `999` (`test-ws`, `entry_count ≥ 3`, `top_tags` present)               |
| Insights with dates      | `get_cross_project_insights(start_date: "2026-01-01", end_date: "2026-12-31")`                                     | Date-filtered project insights (project `999` visible within active window; empty window yields `projects: []`)            |
| Insights min_entries     | `get_cross_project_insights(min_entries: 1)` / `get_cross_project_insights(min_entries: 9999)`                     | `min_entries: 1` returns `>=` default (`3`); `min_entries: 9999` returns all required schema fields with `projects: []`   |
| Add to vector index      | `add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: <existing_id>)`                       | `success: true`, `entryId` in response                                                                                    |
| Add nonexistent to index | `add_to_vector_index(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                              | Returns `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                                    |

### Strict Schema & Boundary Validation

| Test                            | Command/Action                                                                                                     | Expected Result                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Blank / strict workspace & keys | `semantic_search`, `rebuild_vector_index`, `add_to_vector_index`, `get_statistics`, `get_cross_project_insights` with `workspace_id: ""` / `"   "`, `unknown_key_xyz: 123`; `get_vector_index_stats(unknown_key_xyz: 123)` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) instead of silent CWD fallback |
| Semantic bounds & dates         | `semantic_search` with `query` > 250 chars, `query: "   "`, `tags: ["a".repeat(101)]` / `> 100` items, `limit: 0`/`501`, `similarity_threshold: -0.1`/`1.5`, `entry_id: 0`, `project_number: 0`, `start_date: "2026-02-30"`, inverted dates | Every invalid call returns structured `VALIDATION_ERROR` (never raw `-32602`)                                            |
| Vector & analytics bounds       | `add_to_vector_index` with `{}` / `entry_id: 0` / `project_number: 0` / registry mismatch; `rebuild_vector_index(project_number: 0)`; `get_statistics` with `project_number: 0` / inverted dates / `"2026-02-30"`; `get_cross_project_insights` with `min_entries: 0` / `project_number: 0` / inverted dates | Every invalid call returns structured `VALIDATION_ERROR` (`undefined` params default cleanly on optional-arg tools)         |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `semantic_search` accepts `entry_id` (Related by ID) in lieu of `query` string
- `semantic_search` incorporates metadata filtering (`tags`, `exclude_tags`, `is_personal`, `entry_type`, dates) into similarity results
- `semantic_search` with custom `similarity_threshold` affects result count and low-similarity matches emit the quality-gate `hint` while `hint_on_empty: false` suppresses empty-result hints
- `get_statistics` returns all 4 enhanced analytics metrics (`decisionDensity`, `relationshipComplexity`, `activityTrend`, `causalMetrics`) with correct groupings
- `get_cross_project_insights` returns `project_count ≥ 1` with seed entries S7, S13, S14 present in project `999` (`test-ws` meets `min_entries: 3`)
- `get_cross_project_insights` response includes `top_tags`, `first_entry`, `last_entry`, `active_days` per project and top-level `time_distribution`
- `get_cross_project_insights` returns all required schema fields (including `projects: []`) when empty (tested with `min_entries: 9999`)
- Strict mode (`.strict()`), `StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, `.describe()` coverage, tag length/count caps, calendar date checks, and numeric bounds reject invalid inputs with structured `VALIDATION_ERROR` (never raw `-32602`)