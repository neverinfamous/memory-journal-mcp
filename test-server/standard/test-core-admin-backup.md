# Re-Test memory-journal-mcp — Admin Backup

**Scope:** Backup and restore operations (`backup_journal`, `list_backups`, `cleanup_backups`, `restore_backup`).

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


### 5.2 Backup & Restore

> [!NOTE]
> To verify `revertedChanges.entries` alongside `revertedChanges.tagMerges`, create a disposable entry after `test-backup` before running `restore_backup(filename: "test-backup.db", confirm: true)` (the restore reverts the disposable entry so `S1–S17` stay intact), and clean up temporary test backup files afterward.

| Test                  | Command/Action                                              | Expected Result                                                                                    |
| --------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Create backup         | `backup_journal(name: "test-backup")`                       | Backup file created with `success`, `filename`, `path`, `sizeBytes`                                |
| Auto-named backup     | `backup_journal`                                            | Backup created with auto-generated timestamped name                                                |
| List backups          | `list_backups`                                              | Shows backup files with metadata including `path` field                                            |
| Cleanup backups       | `cleanup_backups(keep_count: 5)`                            | Deletes old backups beyond the 5 most recent (or reports `deletedCount: 0` when ≤ 5 exist)         |
| Backup path traversal | `backup_journal(name: "../../etc/passwd")`                  | Structured error: `{ success: false, error: "..." }` with `code: "PATH_TRAVERSAL"`                 |
| Restore backup        | `restore_backup(filename: "test-backup.db", confirm: true)` | Restores + `revertedChanges` field (`tagMerges`, and `entries` when entry count changed)           |
| Restore nonexistent   | `restore_backup(filename: "nonexistent.db", confirm: true)` | Structured error: `{ success: false, error: "Backup not found: ...", code: "RESOURCE_NOT_FOUND" }` |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `backup_journal` creates named and auto-named backups with `success`, `filename`, `path`, and `sizeBytes`
- `list_backups` returns backup metadata including `path` and `backupsDirectory`
- `cleanup_backups(keep_count: 5)` enforces retention count cleanly
- `backup_journal` rejects names containing path traversal characters (`../`) with structured `PATH_TRAVERSAL` errors
- `restore_backup` restores from `"test-backup.db"` with `confirm: true`, returning `revertedChanges`
- `restore_backup` with nonexistent filename returns structured `RESOURCE_NOT_FOUND` error (`"Backup not found: ..."`) without creating orphan `pre_restore_*` snapshots