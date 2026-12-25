# Re-Test memory-journal-mcp — Admin Tool Group

**Scope:** Deterministic verification of Admin operations (`delete_entry`, `delete_project`, `list_projects`) against strict error handling constraints.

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

## 1. Zod Boundary & Type Mismatch Matrix

> [!NOTE]
> - **Disposable Entries (`delete_entry`)**: Create a disposable entry (`workspace_id: "test-ws"`, `project_number: 999`) for soft-delete and Soft Delete Integrity testing so `S1–S17` seed fixtures remain intact, and permanently delete it afterward (`delete_entry(..., permanent: true)`).
> - **Disk Registry & `ALLOWED_IO_ROOTS` (`delete_project`)**: `register_project` and `delete_project` mutate the disk project registry regardless of `use_test_db: true`. Record baseline `list_projects` first, register only a throwaway project using an `ALLOWED_IO_ROOTS`-valid path (`<allowed_root>/test-proj`), run `delete_project`, and confirm `list_projects` matches the exact baseline afterward.
> - **IDE / `PreToolUse` Pre-Validation**: Client JSON Schema validation blocks `delete_project({ name: 123 })` (`DeleteProjectSchemaMcp.name` is `string`) and `PreToolUse` blocks `delete_entry({})` lacking `workspace_id`; test `delete_entry({ workspace_id: "test-ws" })` directly and verify raw MCP `{}` and non-string type-mismatch handling via `tests/e2e/zod-sweep.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/unit/config-and-project-tools.test.ts`.

| Tool             | Happy Path                                              | Domain Error Test                                                                                                   | Zod Empty Param (`{}`)                                                   | Zod Type Mismatch                                                            |
| ---------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `delete_entry`   | Soft delete disposable entry (`workspace_id: "test-ws"`) | `entry_id: 999999` (`RESOURCE_NOT_FOUND`), mismatched `project_number` (`RESOURCE_NOT_FOUND`), blank `workspace_id` (`VALIDATION_ERROR`) | `VALIDATION_ERROR` (`zod-sweep` / `delete_entry({ workspace_id: "test-ws" })`) | `entry_id: "abc"` (`VALIDATION_ERROR`)                                       |
| `delete_project` | Delete throwaway proj (after baseline snapshot)         | `name: "nonexistent-proj-999"` (`RESOURCE_NOT_FOUND`), `"   "` / `"*"` / control chars (`VALIDATION_ERROR`)         | `VALIDATION_ERROR` (`delete_project({})`)                                | `name: 123` (client-blocked; `VALIDATION_ERROR` over raw MCP / `stdio-transport`) |
| `list_projects`  | List registered projects                                | N/A                                                                                                                 | Should succeed (defaults)                                                | `unknown_key: "abc"` (`VALIDATION_ERROR`)                                    |

### Specific Domain Checks

- **Soft Delete Permanence & Concurrency (`delete_entry`)**: Verify mismatched `expected_version` returns `CONCURRENCY_ERROR`, soft-deleted entries reject a repeat `permanent: false` call with `RESOURCE_NOT_FOUND`, and `permanent: true` removes soft-deleted entries permanently.
- **Forbidden Project Keys & Baseline Restoration (`delete_project`, `list_projects`)**: Verify `delete_project` rejects `"   "`, `"*"`, control characters, and `.strict()` unknown keys with `VALIDATION_ERROR`, and confirm `list_projects` matches the exact pre-test baseline (`projects`, `items`, `data`) after throwaway cleanup.

## 2. Integrity & Boundary Testing

| Test                  | Action                                                                                          | Verification                                                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Soft Delete Integrity | Soft-delete disposable entry via `delete_entry`, check standard/deleted views, then `permanent: true` | Hidden from `get_entry_by_id` (`RESOURCE_NOT_FOUND`), `get_recent_entries`, `search_entries`, and `semantic_search`; visible in `list_deleted_entries`; removed on `permanent: true`. |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Administrative mutations (`delete_entry`, `delete_project`) return structured `RESOURCE_NOT_FOUND` for non-existent targets and `VALIDATION_ERROR` for empty, forbidden, or type-mismatched inputs without raw `-32602` leakage.
- Soft-deleted entries are hidden from standard read/search/vector views (`get_entry_by_id`, `get_recent_entries`, `search_entries`, `semantic_search`) and disposable test entries are cleaned up via `permanent: true`.
- `list_projects` succeeds with defaults, rejects `.strict()` unknown keys (`VALIDATION_ERROR`), and matches the exact pre-test baseline after throwaway `delete_project` cleanup.