# Re-Test memory-journal-mcp — Search Tool Group

**Scope:** Deterministic verification of the Search tool group (`cross_team_search`, `get_vector_index_stats`, `list_deleted_entries`, `record_search_feedback`) against strict error handling constraints.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/server/mcp-server/tool-registration/call-interceptor-helpers.ts` or `src/codemode/normalizers/`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with the `mcp-builder` skill.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm run lint` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm run lint` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary. If any disposable GitHub test project was created via `create_github_project` or `mj.github.createGithubProject`, include a prominent **GitHub UI Cleanup Reminder** listing its `title`, `#projectNumber`, and `url` so the user can delete it in the GitHub UI.
---

## 1. Zod Boundary & Type Mismatch Matrix

> [!NOTE]
> - **Test DB, Scope & Disposable Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`cross_team_search`, `get_vector_index_stats`, `list_deleted_entries`, `create_entry`, `search_entries`, `semantic_search`, `delete_entry`, `list_tags`). Pass `workspace_id: "test-ws"` and `project_number: 999` on `cross_team_search` (required when `projectRegistry` is active) and disposable `create_entry`/`delete_entry` calls, then permanently delete any disposable entry (`delete_entry(..., permanent: true)`) so `S1–S17` seed fixtures, baseline `18` tags, and pre-existing soft-deleted entries stay intact.
> - **Unavailable Vector & Client/`PreToolUse` Pre-Validation**: When live `memory://health` / `get_vector_index_stats` reports `available: true`, verify the unavailable-vector fallback (`available: false`, `CONFIGURATION_ERROR`) via `tests/handlers/vector-tool-handlers.test.ts`, `tests/handlers/handler-error-branches.test.ts`, and `tests/handlers/search-part2-validation.test.ts`. Verify any client/`PreToolUse`-blocked payloads and raw MCP wire behavior (`-32602`-free) via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/payloads-search.spec.ts`, `tests/e2e/payloads-team-happy.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/handlers/cross-team-search.test.ts`, `tests/handlers/search-tool-handlers.test.ts`, and `tests/unit/audit-pass89-hardening.test.ts`.

| Tool                     | Happy Path                                                                               | Domain Error Test                                                                                                                                      | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `cross_team_search`      | Query configured team DBs (`query: "auth"`, `max_content_bytes: 180`, `workspace_id: "test-ws", project_number: 999` -> `searched_dbs` + `team_db` labels; `sort_by: "importance"` returns descending `importanceScore` via live + unit tests) | `limit: 0` / `501`, `max_content_bytes: 10` / `150001`, `query: "   "`, `workspace_id: ""` / `"   "`, `team_dbs: ["nonexistent"]`, `sort_by: "invalid_sort"`, `start_date: "Jan 1"`, `end_date: "2026-02-30"`, inverted dates, missing/mismatched `project_number` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`query` required; `zod-sweep` / `stdio-transport`) | `limit: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                   |
| `get_vector_index_stats` | Inspect live vector index (`available: true`, `itemCount > 0`, `modelName`, `dimensions`) | Unavailable vector backend -> `{ success: false, available: false, code: "CONFIGURATION_ERROR" }` (verified via Vitest when live vector index is active) | Should succeed (`available: true`, `itemCount > 0`)                      | `workspace_id: 123` / `"alpha"` / `"*"` & `unknown_key_xyz: 123` (`VALIDATION_ERROR` + healing hint)   |
| `list_deleted_entries`   | List soft-deleted (`workspace_id: "test-ws", project_number: 999` after soft-deleting disposable probe; `"*"` / `" * "` searches all workspaces) | `limit: 0` / `501`, `offset: -1`, `project_number: 0`, blank `workspace_id` / `workspaceId: "   "`, conflicting `workspace_id`/`workspaceId` or `project_number`/`projectNumber` (`VALIDATION_ERROR`) | Should succeed (defaults: `limit: 50`, `offset: 0`)                      | `limit: "abc"`, `offset: "abc"`, `project_number: "abc"`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`)  |
| `record_search_feedback` | Happy path | Domain check | ⚠️ Should return validation error | `param: "abc"` |

## 2. Integrity & Boundary Testing

| Test                       | Action                                                                                                                               | Verification                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Soft Delete Isolation      | Verify `list_deleted_entries` lists a soft-deleted disposable entry (`workspace_id: "test-ws"`, `project_number: 999`, `delete_entry(permanent: false)`), check `search_entries` & `semantic_search`, then run `delete_entry(..., permanent: true)` | Soft-deleted entry appears in `list_deleted_entries`, is hidden from `search_entries` and `semantic_search`, and permanent cleanup leaves `S1–S17`, baseline `18` tags, and baseline `list_deleted_entries` intact. |
| Blank Scope & Strict Check | Call `cross_team_search` and `list_deleted_entries` with `workspace_id: ""` / `"   "` and `unknown_key_xyz: 123`, `query: "   "` on `cross_team_search`, plus `workspace_id: 123` / `unknown_key_xyz: 123` on `get_vector_index_stats` | Every invalid call fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema` / `.strict()`) without silent CWD fallback or raw `-32602` leakage. |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Zod boundary limits prevent crashes across `cross_team_search`, `get_vector_index_stats`, and `list_deleted_entries` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, non-whitespace `query`, `.strict()` unknown keys, and numeric bounds).
- Invalid and inverted dates (`"Jan 1"`, `"2026-02-30"`, `start_date > end_date`) return structured `VALIDATION_ERROR` responses.
- No raw `-32602` responses across live MCP or Vitest/Playwright transport checks.
- Invalid `sort_by` value returns structured Zod `VALIDATION_ERROR`.
- Valid `sort_by: 'importance'` returns entries with `importanceScore` field sorted descending.
- Disposable soft-delete probe entry is permanently deleted (`permanent: true`), leaving `S1–S17` and baseline `18` tags in `"test-ws"` intact.