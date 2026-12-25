
# Re-Test memory-journal-mcp — Team Backup

**Scope:** Team administration, analytics, relationships, vector search, backup, and IO operations.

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


### 14.13 Team Backup

> [!NOTE]
> - **Test DB & Cleanup Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP call (`team_backup`, `team_list_backups`, including scoped `{ workspace_id: "test-ws", project_number: 999 }` checks) so primary `memory-journal-team.db` stays untouched, and delete temporary `.db` backup files created in the test backups directory (`backups-team-test-*`) afterward.
> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `name: 123`, `workspace_id: 123`, `project_number: true`) blocked before transport are verified via `tests/handlers/team-data.test.ts` and `tests/e2e/stdio-transport.spec.ts`.

| Test                       | Command/Action                                                                                                                               | Expected Result                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Named backup               | `team_backup(name: "team-test-backup", use_test_db: true)`                                                                                   | `success: true`, `filename`, `path`, `sizeBytes`                                                                 |
| Auto-named backup          | `team_backup(use_test_db: true)`                                                                                                             | Backup created with auto-generated timestamped name                                                              |
| List backups               | `team_list_backups(use_test_db: true)`                                                                                                       | `backups` array with metadata, `total`, `backupsDirectory`                                                       |
| Scoped database-wide hints | `team_backup(workspace_id: "test-ws", project_number: 999, name: "team-test-scoped", use_test_db: true)` & `team_list_backups(...)`          | Succeeds and returns `scopeNote` (`"Database-wide team backup"` / `"Database-wide team backups"`)                |
| Strict & boundary limits   | Pass `workspace_id: ""` / `"   "`, `project_number: 0` / `"01"` / `"abc"`, `unknown_key_xyz: 123`, `name: "foo\nbar"` / `>255` chars / `"../escape"` / `"CON"` / `"%2e%2e"`, and `team_list_backups` `limit: 5` / `q: "x"` | Returns structured `VALIDATION_ERROR` or `PATH_TRAVERSAL` (`category: "validation"`; never `BACKUP_FAILED` or raw `-32602`), and `team_list_backups` names `team_list_backups` in interception errors |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_backup` creates named and auto-named backups in `testDb` (`use_test_db: true`) and rejects traversal/reserved names (`PATH_TRAVERSAL` / `VALIDATION_ERROR`).
- `team_list_backups` returns backup metadata with `total` and `backupsDirectory`, and both tools emit `scopeNote` when workspace/project scope hints are passed.