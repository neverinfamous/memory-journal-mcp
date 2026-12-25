# Re-Test memory-journal-mcp — Admin Batch Operations

**Scope:** Batch operations and database lifecycle maintenance (`batch_create_entries`, `batch_update_entries`, `batch_delete_entries`, `run_auto_prune`, `optimize_database`).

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


### 5.3 Batch Operations

> [!NOTE]
> - Pass `workspace_id: "test-ws"` and `project_number: 999` on batch calls (unregistered `"test-ws"` requires `project_number`; `PreToolUse` also requires concrete top-level `workspace_id` on `batch_*` calls).
> - Keep `S1–S17` seed fixtures intact: run `run_auto_prune` with `dry_run: true` and `optimize_database` with `dry_run: true`, and permanently delete disposable batch entries afterward (`batch_delete_entries(..., permanent: true)`).

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Batch Create            | `batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [{ content: "B1" }, { content: "B2" }])` | `{ success: true, count: 2, entries: [...] }` with two created entries and `indexStatuses`                               |
| Batch Create Limit      | `batch_create_entries(workspace_id: "test-ws", project_number: 999, entries: [51 items])`                          | Structured `VALIDATION_ERROR`: `{ success: false, code: "VALIDATION_ERROR", error: "entries: Too big: expected array to have <=50 items" }` |
| Batch Create No Project | `batch_create_entries(workspace_id: "test-ws", entries: [{ content: "No project" }])`                              | `{ success: false, code: "VALIDATION_ERROR" }` with `"project_number is required..."` (or item `workspace_id: ""` / `"*"` rejection) |
| Batch Update            | `batch_update_entries(workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: <id1>, content: "U1", auto_index: false }, { entry_id: <id2>, content: "U2" }])` | `{ success: true, count: 2, updated: [...], notFound: [], indexStatuses: [...] }` (non-boolean `auto_index: "yes"` returns `VALIDATION_ERROR`) |
| Batch Delete Atomic Abort | `batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, 999999])`                 | `{ success: false, code: "RESOURCE_NOT_FOUND", notFound: [999999] }` — aborts atomically before deleting `<id1>`         |
| Batch Delete            | `batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id1>, <id2>])`                    | `{ success: true, count: 2, deleted: [<id1>, <id2>], notFound: [], permanent: false }` (clean up with `permanent: true` afterward) |
| Run Auto Prune          | `run_auto_prune(workspace_id: "test-ws", project_number: 999, dry_run: true)`                                      | `{ success: true, archivedCount, prunedCount, hardDeletedCount, dryRun: true }`                                          |
| Optimize Database       | `optimize_database(target: "personal", vacuum: "auto", freelist_threshold: 0.1, dry_run: true)`                    | `{ success: true, dryRun: true }`, `integrityOk`, `foreignKeysOk`, and page/freelist metrics                             |
| Optimize Invalid Thresh | `optimize_database(freelist_threshold: 1.5)`                                                                       | Structured `VALIDATION_ERROR` (`freelist_threshold: Too big: expected number to be <=1`)                                |
| Strict Unknown Keys     | `batch_create_entries` / `batch_update_entries` / `batch_delete_entries` / `run_auto_prune` / `optimize_database` with `unknown_key_xyz: 123` | Structured `VALIDATION_ERROR` (`Unrecognized key: "unknown_key_xyz"`)                                                   |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `batch_create_entries` creates multiple entries cleanly, enforces the max 50 limit (`VALIDATION_ERROR`), and rejects missing/unregistered project scope or blank `workspace_id` (`VALIDATION_ERROR`)
- `batch_update_entries` updates multiple entries and returns `{ success: true, count, updated, notFound }`
- `batch_delete_entries` aborts atomically on missing IDs (`RESOURCE_NOT_FOUND`) and soft-deletes multiple entries when all IDs exist (followed by `permanent: true` cleanup)
- `run_auto_prune` executes cleanly (`dry_run: true` preserving `S1–S17` seed fixtures) returning `archivedCount`, `prunedCount`, and `hardDeletedCount`
- `optimize_database` executes `dry_run: true` returning integrity/FK/WAL/freelist stats and rejects invalid `freelist_threshold` values (`VALIDATION_ERROR`)
- `.strict()` unknown-key validation rejects unrecognized fields across batch and lifecycle tools (`VALIDATION_ERROR`)