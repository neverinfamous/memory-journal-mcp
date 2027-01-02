# Re-Test memory-journal-mcp — Relationships Tool Group

**Scope:** Deterministic verification of the Relationships tool group (`link_entries`, `unlink_entries`) against strict error handling constraints.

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

## 1. Zod Boundary & Type Mismatch Matrix

| Tool                      | Happy Path                                                         | Domain Error Test                                                                                           | Zod Empty Param (`{}`)            | Zod Type Mismatch             |
| ------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------- |
| `link_entries`            | Link valid entries (`workspace_id: "test-ws", project_number: 999`) and cross-workspace `target_workspace_id` / `target_project_number` | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-loop, `workspace_id: "*"`, `target_workspace_id: "*"` / `""`, `target_project_number` without `target_workspace_id` (`VALIDATION_ERROR`) | ⚠️ Should return validation error | `from_entry_id: "abc"`        |
| `unlink_entries`          | Unlink specific type, cross-workspace `target_workspace_id` / `target_project_number`, & all directed edges (`deleted`, `deleted_count`) | `from_entry_id: 999999` (`RESOURCE_NOT_FOUND`), self-loop, `workspace_id: "*"`, `target_workspace_id: "*"` / `""`, `target_project_number` without `target_workspace_id` (`VALIDATION_ERROR`) | ⚠️ Should return validation error | `from_entry_id: "abc"`        |

### Specific Domain Checks

- **Duplicate Links**: Ensure calling `link_entries` with the same `(from_entry_id, to_entry_id, relationship_type)` twice returns atomic `{ success: true, duplicate: true }` and all 9 legacy synonyms normalize cleanly.
- **Cross-Workspace Targets**: Verify `target_workspace_id` and `target_project_number` work for valid personal cross-workspace edges and reject `"*"`, blank strings, and `target_project_number` without `target_workspace_id` (`VALIDATION_ERROR`).
- **Idempotent Unlinks**: Ensure calling `unlink_entries` on a missing edge returns `{ success: true, deleted: false, deleted_count: 0 }` and omitting `relationship_type` deletes all directed edges `(from -> to)` while preserving reverse `(to -> from)`.

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Unknown entries gracefully rejected without raw `-32602` crashes.
- Duplicate detection and idempotent `unlink_entries` (`deleted`, `deleted_count`) trigger reliably.
