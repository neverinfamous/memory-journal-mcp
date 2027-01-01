# Re-Test memory-journal-mcp — Payload Optimization

**Scope:** Direct MCP verification of Section 16.4 payload optimization contracts — compact `_meta.tokenEstimate` presence, `get_github_issue` body truncation, `MAX_QUERY_LIMIT` (`500`) enforcement on core/search tools, GitHub's `100` `per_page` cap on `get_github_prs`, O(1) keyset cursor pagination (`next_cursor`), and strict schema/boundary validation (using `use_test_db: true`).

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.
- **Test DB Isolation:** Pass `use_test_db: true` on every live tool call (and top-level `mj_execute_code` call) so `mj-production.db` and `memory-journal-team.db` remain untouched.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/server/mcp-server/tool-registration/call-interceptor-helpers.ts` or `src/codemode/normalizers/`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with MCP protocol and schema best practices.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm exec eslint <modified-files>` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm exec eslint <modified-files>` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary. If any disposable GitHub test project was created via `create_github_project` or `mj.github.createGithubProject`, include a prominent **GitHub UI Cleanup Reminder** listing its `title`, `#projectNumber`, and `url` so the user can delete it in the GitHub UI.
---

## 16.4 Result Size Cap & Truncation (Direct MCP)

> [!NOTE]
> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_recent_entries`, `search_entries`, `search_by_date_range`, `get_github_issue`, `get_github_prs`, `get_kanban_board`) so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` (or `project_number: 5`) for GitHub tools under multi-workspace `projectRegistry`.
> - Dedicated Direct MCP tracks cover Kanban throttling (`test-payload-optimization-kanban.md` §16.1), full body/comment truncation (`test-payload-optimization-body.md` §16.2), and full `MAX_QUERY_LIMIT` (`test-payload-optimization-limits.md` §16.3); Code Mode's 100KB `mj_execute_code` cap is tested in `test-cm-payload-optimization-part-1.md` / `part-2.md`.
> - Issue `#55` has a 1,260-char raw body, so `truncate_body: 200` sets `issue.bodyTruncated: true` and `issue.bodyFullLength: 1260` (wrapping the sliced excerpt + truncation suffix in `<untrusted_remote_content_<32-hex>>`).
> - Verify `_meta.tokenEstimate` presence on responses as a payload contract check without collecting or summing per-round token counts (Datadog and Grafana track token telemetry externally).

| #   | Test              | Command                                                                                                                               | Expected Result                                                                                     |
| --- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 20  | Small result      | `get_recent_entries(workspace_id: "test-ws", limit: 2, use_test_db: true)`                                                            | Returns 2 entries, `next_cursor`, `hasMore: true`, and numeric `_meta.tokenEstimate`                |
| 21  | Body truncation   | `get_github_issue(issue_number: 55, truncate_body: 200, workspace_id: "memory-journal-mcp", use_test_db: true)`                       | Body truncated cleanly (`bodyTruncated: true`, `bodyFullLength: 1260`) inside `<untrusted_remote_content_<32-hex>>` |
| 22  | Query limit cap   | `search_entries(workspace_id: "test-ws", limit: 501, use_test_db: true)` (also `get_recent_entries`, `search_by_date_range`, `get_github_prs` with `limit: 101` / `501`, and `get_kanban_board` with `item_limit: 101`) | Structured `VALIDATION_ERROR` enforcing `MAX_QUERY_LIMIT` (500) on core/search, GitHub `per_page` cap (100) on `get_github_prs`, and Kanban `item_limit` (100) without `-32602` |
| 23  | Cursor pagination | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2027-12-31", limit: 2, use_test_db: true)` -> pass returned `next_cursor` as `cursor` on page 2 (also `get_recent_entries` & `search_entries`) | Page 1 returns 2 entries + `next_cursor`; page 2 advances deterministically with distinct entries and no overlap (`search_entries` omits duplicate `nextCursor`) |

### 16.4.1 Strict Schema & Boundary Validation

| Test                       | Command/Action                                                                                                                                      | Expected Result                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Cursor & range boundaries  | Malformed `cursor: "not-valid-cursor-xyz"`, over-length `cursor` (`501` chars), keyset `cursor` with `sort_by: "importance"`, conflicting numeric `cursor` + `offset`, and reversed `start_date: "2026-12-31", end_date: "2026-01-01"` | Every invalid call returns structured `VALIDATION_ERROR` with zero raw `-32602` leakage |
| Strict unknown keys & tags | `unknown_key_xyz: 123` and over-length `tags` / `exclude_tags` (`101` chars) on `get_recent_entries`, `search_entries`, and `search_by_date_range` | Rejected inside the handler with structured `VALIDATION_ERROR` and zero `-32602` leakage |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `get_recent_entries(workspace_id: "test-ws", limit: 2, use_test_db: true)` returns a compact payload with `_meta.tokenEstimate` present
- `get_github_issue(issue_number: 55, truncate_body: 200, workspace_id: "memory-journal-mcp", use_test_db: true)` truncates cleanly with `bodyTruncated: true` and `bodyFullLength: 1260`
- `MAX_QUERY_LIMIT` (`500`) is enforced with structured `VALIDATION_ERROR` on `search_entries`, `get_recent_entries`, and `search_by_date_range`; GitHub's `100` `per_page` cap is enforced on `get_github_prs` (`limit: 101` / `501`), plus `item_limit: 101` on `get_kanban_board`
- O(1) keyset cursor pagination returns `next_cursor` (without duplicate `nextCursor`) and traverses page 1 -> page 2 distinctly with zero overlap
- Invalid/over-length cursors, `sort_by: "importance"` keyset cursor mismatches, conflicting cursor/offset values, reversed date ranges, and unknown `.strict()` keys return `VALIDATION_ERROR` without `-32602` leakage