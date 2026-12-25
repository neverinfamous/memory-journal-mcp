# Re-Test memory-journal-mcp — Admin System (Tags & Audit)

**Scope:** Tag management and audit log search (`list_tags`, `merge_tags`, `search_audit_log`).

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


## Phase 5: Admin System (Tags & Audit)

### 5.1 Tags

> [!NOTE]
> - Pass `workspace_id: "test-ws"` and `project_number: 999` on tag/entry calls (unregistered `"test-ws"` requires `project_number` on `create_entry`, and omitting `workspace_id` resolves to the server CWD workspace instead of `"test-ws"`).
> - Preserve `S1–S17` seed fixtures and baseline tags: permanently delete the disposable `"Test tag merge"` entry afterward (`delete_entry(..., permanent: true)`) and verify cleanup via `get_entry_by_id` and `list_tags`.

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| List tags               | `list_tags(workspace_id: "test-ws", project_number: 999)`                                                          | Returns all `"test-ws"` tags with usage counts                                                                           |
| Create source tag       | `create_entry(workspace_id: "test-ws", project_number: 999, content: "Test tag merge", tags: ["test-old"])`        | Creates `"test-old"` tag on disposable entry (pre-req)                                                                   |
| Merge tags              | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "test-old", target_tag: "test-new")`         | `{ success: true, sourceTag: "test-old", targetTag: "test-new", entriesUpdated: 1, sourceDeleted: true }`               |
| Verify merge            | `list_tags(workspace_id: "test-ws", project_number: 999)` + `search_entries(workspace_id: "test-ws", project_number: 999, query: "Test tag merge")` | `"test-old"` gone, `"test-new"` exists, disposable entry now has `"test-new"` tag                                        |
| Merge same tag          | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "test-new", target_tag: "test-new")` (and `"TEST-NEW"`) | Structured `VALIDATION_ERROR`: `{ success: false, code: "VALIDATION_ERROR", error: "Source and target tags must be different" }` |
| Merge nonexistent       | `merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "nonexistent-xyz", target_tag: "x")`         | Structured `RESOURCE_NOT_FOUND`: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "Tag not found: nonexistent-xyz" }` |
| Blank / control tags    | `merge_tags` with `source_tag: "   "`, `target_tag: "   "`, `source_tag: "bad\u0001tag"`, `target_tag: "bad\ntag"`, or `workspace_id: "   "` | Structured `VALIDATION_ERROR` (`Tag name cannot be empty or whitespace.`, `Tag names must not contain control characters`, or `workspace_id cannot be empty or whitespace.`) |
| Strict unknown keys     | `merge_tags` / `list_tags` with `unknown_key_xyz: 123`                                                             | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |
| Cleanup disposable      | `delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, permanent: true)` + `get_entry_by_id` + `list_tags` | Entry deleted (`get_entry_by_id` returns `RESOURCE_NOT_FOUND`), `"test-new"` gone, `S1–S17` baseline tags intact         |

### 5.2 Audit Log

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Filter by tool & limit  | `search_audit_log(tool_name: "merge_tags", limit: 5)`                                                              | `{ success: true, count, results }` with sanitized/fenced audit records for recent `merge_tags` calls                    |
| Filter category/status  | `search_audit_log(category: "admin", status: false, limit: 5)`                                                     | Returns failed admin audit records matching filters                                                                      |
| Filter workspace & date | `search_audit_log(workspace_id: "test-ws", project_number: 999, date_range: { start: "2026-01-01", end: "2026-12-31" }, limit: 5)` | Scoped audit results with scope `warning`                                                                                |
| Audit boundaries        | `search_audit_log` with `date_range: { start: "2026-12-02", end: "2026-12-01" }`, `workspace_id: "   "`, `limit: 1001`, or `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` for each invalid input                                                                     |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `merge_tags` consolidates duplicate tags correctly — verified via `list_tags` and entry re-check (followed by permanent cleanup of the disposable entry so `S1–S17` and baseline tags remain intact)
- `merge_tags` rejects same-tag (including case-insensitive), blank/control-character tags, blank `workspace_id`, unknown `.strict()` keys (`VALIDATION_ERROR`), and nonexistent source tags (`RESOURCE_NOT_FOUND`: `"Tag not found: ..."`)
- `search_audit_log` returns filtered audit logs (`tool_name`, `category`, `status`, `workspace_id`/`project_number`, `date_range`) and rejects inverted date ranges, blank `workspace_id`, out-of-range `limit`, and unknown `.strict()` keys (`VALIDATION_ERROR`)