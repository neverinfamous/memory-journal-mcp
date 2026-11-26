# Re-Test memory-journal-mcp — Payload Optimization

**Scope:** Cross-cutting verification of all 4 payload optimization features — Kanban throttling, body truncation, MAX_QUERY_LIMIT enforcement (with cursor keyset pagination), and Code Mode result cap.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/filtering/tool-filter.ts`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with the `mcp-builder` skill.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm run lint` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --confidence <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm run lint` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary.
   - **Include Total Token Estimate:** Sum the `_meta.tokenEstimate` from all tool responses (or read `memory://metrics/summary`) and report the total estimated tokens that actually entered the context window during this test pass.
---

## 16.4 Result Size Cap & Truncation (Direct MCP)

> [!NOTE]
> The Direct MCP track tests `get_github_issue`, `get_github_prs`, `search_entries`, and `get_recent_entries` payload optimization directly (`MAX_QUERY_LIMIT`, `truncate_body`, and `summary_only`). Code Mode's 100KB `mj_execute_code` result size cap is tested in the `codemode` track (`test-cm-payload-optimization-part-1.md` / `part-2.md`).

| #   | Test               | Command                                                  | Expected Result                                                 |
| --- | ------------------ | -------------------------------------------------------- | --------------------------------------------------------------- |
| 20  | Small result       | `get_recent_entries(workspace_id: "test-ws", limit: 2)` | Result returned normally with `_meta.tokenEstimate`             |
| 21  | Body truncation    | `get_github_issue(issue_number: 55, truncate_body: 200)` | Body truncated cleanly with truncation metadata flag            |
| 22  | Query limit cap    | `search_entries(workspace_id: "test-ws", limit: 501)` | Structured `VALIDATION_ERROR` enforcing `MAX_QUERY_LIMIT` (500) |
| 23  | Cursor pagination  | `search_by_date_range(workspace_id: "test-ws", start_date: "2026-01-01", end_date: "2026-12-31", limit: 2)` | Returns 2 entries and `nextCursor` string for forward paging    |

### Verification Checks

- `limit: 501` produces a structured validation error (not a crash or raw `-32602`)
- Body truncation defaults to 800 chars unless overridden
- Cursor pagination advances deterministically across pages

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Kanban `summary_only` returns zero items per column with `itemCount` metadata
- Kanban `item_limit: 101` is rejected by validation
- Body truncation defaults to 800 chars with metadata flags
- `include_comments: true` returns comment data
- `MAX_QUERY_LIMIT` (500) enforced on core, github, and search tools
- O(1) keyset cursor pagination correctly returns `nextCursor` and allows distinct forward traversal
- Code Mode 100KB cap produces agent-guidance error with KB values
- No raw `-32602` errors from any new parameter
- Agent reports the Total Token Estimate in the final summary
