# Re-Test memory-journal-mcp — Team RBAC (Phase 14.5)

**Scope:** 5 team member management tools (`team_add_member`, `team_list_members`, `team_update_member_role`, `team_remove_member`, `team_get_member`).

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

## Phase 14.5: Team Member Management & RBAC

> [!NOTE]
> If `team_list_members` returns `count: 0`, first-admin RBAC bootstrap is active: `team_add_member` rejects non-`admin` first members with `QUERY_FAILED`. Verify that guard or bootstrap your active `TEAM_AUTHOR` / OAuth caller identity with `role: "admin"` first before adding `test_viewer` (`role: "viewer"`). Clean up temporary non-admin test members afterward (`team_remove_member` intentionally blocks removing your own caller identity with `VALIDATION_ERROR`).

| Test | Command/Action | Expected Result |
|---|---|---|
| Add Member | `team_add_member(author: "test_viewer", role: "viewer")` | `success: true`, returns member details including `role: "viewer"` |
| Add Duplicate | `team_add_member(author: "test_viewer", role: "member")` | Structured error: Member already exists |
| Get Member | `team_get_member(author: "test_viewer")` | Returns member details with `role: "viewer"` |
| Update Role | `team_update_member_role(author: "test_viewer", role: "member")` | `success: true`, role updated to `member` |
| List Members | `team_list_members` | Array includes `test_viewer` |
| Remove Member | `team_remove_member(author: "test_viewer")` | `success: true` |
| Get Nonexistent | `team_get_member(author: "test_viewer")` | Structured error: Member not found |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_add_member` successfully adds a member with the specified role.
- `team_add_member` rejects duplicate usernames with a structured error.
- `team_get_member` retrieves the correct member details.
- `team_update_member_role` successfully changes an existing member's role.
- `team_list_members` includes the newly added member in the output array.
- `team_remove_member` permanently deletes the member from the database.
- `team_get_member` returns a structured `RESOURCE_NOT_FOUND` error for nonexistent users.
