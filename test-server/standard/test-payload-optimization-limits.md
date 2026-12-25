# Re-Test memory-journal-mcp — Payload Optimization

**Scope:** `MAX_QUERY_LIMIT` (`500`) enforcement, O(1) keyset cursor pagination (`cursor` / canonical `next_cursor`), and strict schema/boundary validation across `get_recent_entries`, `get_github_issues`, `get_github_prs`, `search_entries`, and `search_by_date_range` (using `use_test_db: true`).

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

## 16.3 MAX_QUERY_LIMIT & Cursor Pagination

> [!NOTE]
> - Pass `use_test_db: true` on EVERY Direct MCP call so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` (or `project_number: 5`) for GitHub tools under multi-workspace `projectRegistry`.
> - `MAX_QUERY_LIMIT` is `500` — enforced on `get_recent_entries`, `get_github_issues`, `get_github_prs`, `search_entries`, and `search_by_date_range`.
> - Core and Search tools support O(1) keyset pagination via `cursor` and canonical snake_case `next_cursor` (camelCase `nextCursor` is never emitted).

| #   | Test                | Command                                                                                                 | Expected Result                                                                |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 14  | Under limit         | `get_recent_entries(workspace_id: "test-ws", limit: 100, use_test_db: true)`                            | Accepted, returns `<= 100` entries                                             |
| 15  | At limit            | `get_recent_entries(workspace_id: "test-ws", limit: 500, use_test_db: true)` (also GitHub & search tools) | Accepted, returns `<= 500` entries across all 5 paginated tools                |
| 16  | Over limit (core)   | `get_recent_entries(workspace_id: "test-ws", limit: 501, use_test_db: true)`                            | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |
| 17  | Over limit (issues) | `get_github_issues(workspace_id: "memory-journal-mcp", limit: 501, use_test_db: true)`                  | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |
| 18  | Over limit (PRs)    | `get_github_prs(workspace_id: "memory-journal-mcp", limit: 501, use_test_db: true)`                     | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |
| 19  | Over limit (search) | `search_entries(workspace_id: "test-ws", query: "test", limit: 501, use_test_db: true)` (also `search_by_date_range`) | Structured `VALIDATION_ERROR` (`<=500`), zero raw `-32602` leakage             |
| 20  | Cursor keyset (1)   | `get_recent_entries(workspace_id: "test-ws", limit: 1, use_test_db: true)`                              | Returns 1 entry, canonical `next_cursor` (no `nextCursor`), and `hasMore: true` |
| 21  | Cursor keyset (2)   | `get_recent_entries(workspace_id: "test-ws", limit: 1, cursor: "<next_cursor_from_test_20>", use_test_db: true)` | Returns distinct next entry and a new canonical `next_cursor`                  |

### 16.3.1 Strict Schema & Boundary Validation

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Invalid limits          | `limit: 0`, `-1`, `1.5`, `"abc"`, `501` across `get_recent_entries`, `search_entries`, `search_by_date_range`, `get_github_issues`, `get_github_prs` | Structured `VALIDATION_ERROR` referencing min (`>=1`), int, or max (`<=500`) with zero raw `-32602` leakage      |
| Cursors & strict keys   | Malformed `cursor` (`"not-valid-base64!"`), conflicting `cursor` + `offset`, and `unknown_key_xyz: 123`             | Structured `VALIDATION_ERROR` (`Invalid cursor format`, conflicting cursor/offset, unrecognized key), no `-32602` |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `limit: 500` is accepted across `get_recent_entries`, `get_github_issues`, `get_github_prs`, `search_entries`, and `search_by_date_range`
- `limit: 501` (plus `0`, `-1`, `1.5`, `"abc"`), malformed cursors, conflicting `cursor`+`offset`, and `.strict()` unknown keys return structured `VALIDATION_ERROR` with zero raw `-32602` leakage
- Keyset cursor pagination traverses distinct entries cleanly with canonical `next_cursor` (no `nextCursor`)