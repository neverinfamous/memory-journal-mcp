
# Re-Test memory-journal-mcp — Team CRUD & Search

**Scope:** Team entry creation, read, search, cross-team search, and batch operations (`team_create_entry`, `team_batch_create_entries`, `team_batch_update_entries`, `team_batch_delete_entries`, `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, `team_search_by_date_range`), plus strict schema and scope boundary validation.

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

## Phase 14A: Team CRUD & Search

> [!NOTE]
> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` alongside `workspace_id: "test-ws"` and `project_number: 999` on EVERY live Direct MCP call (`team_create_entry`, `team_batch_create_entries`, `team_batch_update_entries`, `team_batch_delete_entries`, `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, `team_search_by_date_range`) so `mj-production.db` and `memory-journal-team.db` stay untouched, `S11`/`S12`/`S15–S17` seed fixtures remain isolated in `"test-ws"` / `999`, and all disposable entries created during 14.1–14.3 are permanently deleted afterward via `team_batch_delete_entries(..., permanent: true)` (leaving `S11`, `S12`, `S15–S17` and baseline `8` team tags in `"test-ws"` intact).
> - **Registered Repo `issueUrl` Resolution**: Because unregistered `"test-ws"` (`project_number: 999`) deliberately blocks CWD GitHub URL auto-population (`issueUrl: null`), run the `With issue linking` check against registered repo `workspace_id: "memory-journal-mcp", project_number: 5, issue_number: 1, use_test_db: true` and permanently delete that disposable entry afterward (`team_batch_delete_entries(workspace_id: "memory-journal-mcp", project_number: 5, entry_ids: [<id>], permanent: true, use_test_db: true)`).
> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `content: 123`, `query: 123`, `workspace_id: 123`, `entries: "abc"`, `updates: "abc"`, `entry_ids: "abc"`, `start_date: 123`) blocked before transport are verified via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/boundary.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/handlers/team-core.test.ts`, `tests/handlers/team-search.test.ts`, `tests/handlers/team-admin-batch.test.ts`, and `tests/handlers/cross-team-search.test.ts`.

### 14.1 Team Entry Creation

| Test               | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Basic create       | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "Team test entry", use_test_db: true)`   | `success: true`, `entry` with `author` field auto-populated                                                              |
| Explicit author    | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", author: "TestBot", use_test_db: true)` | `author: "TestBot"` in response                                                                                          |
| With tags          | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", tags: ["team-test"], use_test_db: true)` | Entry created with tags (`["team-test"]`)                                                                                |
| With issue linking | `team_create_entry(workspace_id: "memory-journal-mcp", project_number: 5, content: "...", issue_number: 1, use_test_db: true)` | `issueUrl` auto-populated from registered repo info (unregistered `"test-ws"`/`999` keeps `issueUrl: null`; clean up afterward) |
| With entry type    | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "project_decision", use_test_db: true)` | `entryType: "project_decision"` set correctly                                                                            |
| Invalid type       | `team_create_entry(workspace_id: "test-ws", project_number: 999, content: "...", entry_type: "invalid", use_test_db: true)` | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |

### 14.2 Team Batch Operations

| Test              | Command/Action                                                                                                                            | Expected Result                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Team Batch Create | `team_batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [{ content: "T1" }, { content: "T2" }], use_test_db: true)` | `success: true`, `count: 2`, returns `entries` array with new entry `id` and `author` fields |
| Team Batch Limit  | `team_batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [51 items], use_test_db: true)`                         | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }`               |
| Team Batch Update | `team_batch_update_entries(workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: <id1>, content: "U1" }], use_test_db: true)` | `success: true`, `count: 1`, and `updated` array of updated entry objects                    |
| Team Batch Delete | `team_batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>], use_test_db: true)`                   | `success: true`, `count: 2`, `deleted: [<id1>, <id2>]`, `permanent: false` (clean up all disposable entries at wrap-up with `permanent: true`) |

### 14.3 Team Read Tools

| Test                  | Command/Action                                                                                                     | Expected Result                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Get recent            | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 5, use_test_db: true)`                       | `entries` array (each with `author`, `source: "team"`), `count`                                                          |
| Default limit         | `team_get_recent(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                 | Returns up to 10 entries (default)                                                                                       |
| Get recent pag. pg 1  | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 2, use_test_db: true)`                       | Returns 2 entries and a non-empty `next_cursor`                                                                          |
| Get recent pag. pg 2  | `team_get_recent(workspace_id: "test-ws", project_number: 999, limit: 2, cursor: "<next_cursor>", use_test_db: true)` | Returns next page of entries sequentially without overlap                                                                |
| Search by text        | `team_search(workspace_id: "test-ws", project_number: 999, query: "team test", max_content_bytes: 200, use_test_db: true)` | Matching entries with `author` field (content bounded to `<= 200` UTF-8 bytes when truncated)                            |
| Search (archived off) | Archive one disposable entry via `team_batch_update_entries(..., is_archived: true)`, then `team_search(workspace_id: "test-ws", project_number: 999, query: "test", include_archived: false, limit: 50, use_test_db: true)` | Excludes archived team entries from results                                                                              |
| Search (archived on)  | `team_search(workspace_id: "test-ws", project_number: 999, query: "test", include_archived: true, limit: 50, use_test_db: true)` | Includes archived team entries in results                                                                                |
| Search by tags        | `team_search(workspace_id: "test-ws", project_number: 999, tags: ["team-test"], use_test_db: true)`                | Tag-filtered results                                                                                                     |
| Combined search       | `team_search(workspace_id: "test-ws", project_number: 999, query: "test", tags: ["team-test"], use_test_db: true)` | Text + tag filtered results                                                                                              |
| Fuzzy / auto-correct  | `team_search(workspace_id: "test-ws", project_number: 999, query: "architeqture", fuzzy_match: true, auto_correct: true, use_test_db: true)` | Returns `correctedQuery: "architecture"` with S11 hits (`team_search` is FTS5/LIKE-only; semantic vector search uses `team_semantic_search`) |
| Sort by importance    | `team_search(workspace_id: "test-ws", project_number: 999, query: "standup", sort_by: "importance", limit: 5, use_test_db: true)` | Matching entries sorted by `importanceScore` descending                                                                  |
| No query/tags         | `team_search(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                                     | Returns recent entries (fallback to `getRecent`)                                                                         |
| Missing project no.   | `team_search(query: "test", use_test_db: true)`                                                                    | `{ success: false, code: "VALIDATION_ERROR" }`                                                                           |
| Cross-team search     | `cross_team_search(workspace_id: "test-ws", project_number: 999, query: "test", max_content_bytes: 200, use_test_db: true)` | Searches all configured team DBs (`searched_dbs`), returns entries tagged with `team_db` (`<= 200` UTF-8 bytes)          |
| Cross-team labels     | `cross_team_search(workspace_id: "test-ws", project_number: 999, query: "test", team_dbs: ["primary"], use_test_db: true)` | Restricts cross-team search to `searched_dbs: ["primary"]`                                                               |

### 14.4 Team Entry Detail

| Test             | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Get by ID        | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: <team_entry_id>, use_test_db: true)` | `success: true`, `entry` with `author`, optional `relationships`                                                         |
| With importance  | Inspect response                                                                                                   | `importance` object with `score` (0.0-2.07) and `breakdown`                                                              |
| No relationships | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: <id>, include_relationships: false, use_test_db: true)` | Response omits `relationships` array                                                                                     |
| Nonexistent ID   | `team_get_entry_by_id(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`          | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                                         |

### 14.5 Team Tags

| Test       | Command/Action                                                                         | Expected Result                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| List tags  | `team_list_tags(workspace_id: "test-ws", project_number: 999, use_test_db: true)`      | `tags` array with `{ name, count }` per tag (omitting `project_number` when `projectRegistry` is active returns `VALIDATION_ERROR`) |
| Tag counts | Inspect response                                                                       | Counts match active entries created with those tags (baseline 8 tags from S11, S12, S15–S17 plus disposable tags pre-cleanup) |

### 14.6 Team Date Range Search

| Test             | Command/Action                                                                                                     | Expected Result                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Basic date range | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", use_test_db: true)` | Returns `entries` array with `author` field, `count` |
| With type        | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", entry_type: "standup", use_test_db: true)` | Only `standup` entries returned                      |
| With tags filter | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "2026-01-01", end_date: "2026-12-31", tags: ["standup"], use_test_db: true)` | Only entries with `standup` tag                      |
| Invalid date     | `team_search_by_date_range(workspace_id: "test-ws", project_number: 999, start_date: "Jan 1", end_date: "Jan 31", use_test_db: true)` | Structured error with YYYY-MM-DD hint                |

### 14.7 Strict Schema & Boundary Validation

| Test                      | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Empty, blank & strict keys | Pass `content: ""` (`team_create_entry`), `entries: []` (`team_batch_create_entries`), `updates: []` (`team_batch_update_entries`), `entry_ids: []` (`team_batch_delete_entries`), `query: "   "` / omitted `project_number` (`cross_team_search`), omitted `project_number` (`team_list_tags`), and `unknown_key_xyz: 123` across tools | Structured `VALIDATION_ERROR` (never raw `-32602`)                                                                       |
| Bounds, dates & coercion  | Pass `limit: 0`/`501`/`"abc"`, `max_content_bytes: 10`/`150001` (`team_search` & `cross_team_search`), conflicting `cursor` + `offset` (`team_get_recent`), `entry_id: 0`/`"abc"` (`team_get_entry_by_id`), `impact_score: 1.5` & mismatched `project_number: 5` on `"test-ws"` (`team_create_entry`), `team_dbs: ["nonexistent"]` (`cross_team_search`), `start_date: "2026-02-30"` & inverted `start_date > end_date` (`team_search_by_date_range`), and missing batch ID `999999` (`AGGREGATE_ERROR`) | Structured `VALIDATION_ERROR` / `AGGREGATE_ERROR`; string numeric coercion works cleanly and `agentHealing` heals invalid `entry_type` unless `--no-agent-healing` is set |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_create_entry` populates `author` (auto and explicit), tags, `entryType`, `issueUrl` (on registered `memory-journal-mcp` / project `5`), and heals `entry_type: "invalid"` to `"other"` + `["invalid"]` under default `agentHealing`.
- `team_batch_create_entries`, `team_batch_update_entries`, and `team_batch_delete_entries` enforce `MAX_BATCH_SIZE` (`<= 50`), update/soft-delete atomically, report partial missing targets with `AGGREGATE_ERROR`, and permanently clean up all disposable test entries (`permanent: true`).
- `team_get_recent`, `team_search`, `cross_team_search`, `team_get_entry_by_id`, `team_list_tags`, and `team_search_by_date_range` enforce `project_number: 999` isolation in `"test-ws"` (`use_test_db: true`), support cursor pagination, `include_archived`, `fuzzy_match`/`auto_correct`, `sort_by`, and `team_db` labels, and preserve `S11`/`S12`/`S15–S17` and baseline `8` tags.
- Strict mode (`.strict()`), numeric bounds, calendar date validation, and scope checks return structured `VALIDATION_ERROR` / `RESOURCE_NOT_FOUND` without raw `-32602` leakage.