# Re-Test memory-journal-mcp — Backup Tool Group

**Scope:** Deterministic verification of Backup tools (`cleanup_backups`, `restore_backup`) against strict error handling constraints.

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
> - **Test DB, Seed & Backup Cleanup**: Pass `use_test_db: true` on EVERY live Direct MCP call (`backup_journal`, `list_backups`, `restore_backup`, `cleanup_backups`, `export_entries`) so production DBs and `data/backups` stay untouched. Before running `restore_backup` with `confirm: true` on `testDb`, take fresh `testDb` backups first so `test-ws` `S1–S17` seed entries stay intact, then remove temporary test backup files in `data/test/backups-test-test` afterward (`list_backups({ use_test_db: true }).total === 0`).
> - **Client / `PreToolUse` Pre-Validation**: Verify raw MCP `{}` calls, JSON schema type mismatches, lock/rollback recovery, and restore sidecar cleanup via `tests/e2e/payloads-backup.spec.ts`, `tests/e2e/payloads-backup-restore.spec.ts`, `tests/e2e/errors-extended.spec.ts`, `tests/e2e/zod-sweep.spec.ts`, `tests/handlers/backup-branches.test.ts`, `tests/database/sqlite-adapter-backup.test.ts`, and `tests/unit/param-normalizers.test.ts`.

| Tool              | Happy Path                                                                                             | Domain Error Test                                                                                                                                             | Zod Empty Param (`{}`)                               | Zod Type Mismatch                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `cleanup_backups` | Prune older `testDb` snapshots (`keep_count: 1` / `"3"` -> `deletedCount`, `keptCount`)                | `keep_count: 0` / `-1` / `1001` (`VALIDATION_ERROR`), conflicting aliases (`keep: 2, limit: 10`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                 | Should succeed (default `keep_count: 5`)             | `keep_count: "abc"` / `""` / `1.5` / `true` (`VALIDATION_ERROR`)                                          |
| `restore_backup`  | Restore `testDb` from fresh snapshot with `confirm: true` (`revertedChanges`, `previousEntryCount`)    | `filename: "../escape.db"` / `"%2e%2e%2fescape.db"` / `"C:escape.db"` / `"bad\nname.db"` / `"   "` (immediate `VALIDATION_ERROR` even without `confirm`), `confirm: false` on valid name (`VALIDATION_ERROR` requiring `confirm: true`), `nonexistent.db` + `confirm: true` (`RESOURCE_NOT_FOUND` with no orphan `pre_restore_*`), `"backup.txt"` / `"CON.db"` (`VALIDATION_ERROR`), conflicting aliases (`path: "a.db", file: "b.db"`) | `VALIDATION_ERROR` (`filename` required; `zod-sweep`) | `filename: 123` (`VALIDATION_ERROR`), `unknown_key_xyz: 123` (`VALIDATION_ERROR`)                         |

### Specific Domain Checks

- **Cleanup Count Limitation**: `cleanup_backups(keep_count: 0)` and `keep_count: -1` / `1001` / `1.5` / `"abc"` reject with structured `VALIDATION_ERROR`, while `keep_count: "3"` coerces to `3` and `{}` defaults to `keep_count: 5`.
- **Restore Path Safety & Confirmation Order**: Unsafe filenames (`../escape.db`, encoded `%2e%2e%2f`, `:`, control characters, whitespace-only `"   "`) reject immediately with `VALIDATION_ERROR` even when `confirm` is omitted or `false`, while valid-format filenames with `confirm: false` reject with `VALIDATION_ERROR` requiring `confirm: true`, and missing `.db` backups with `confirm: true` return `RESOURCE_NOT_FOUND` without creating orphan `pre_restore_*` snapshots.

## 2. Integrity & Boundary Testing

| Test                                  | Action                                                                                                                               | Verification                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Restore Round-Trip & Retention Prune  | Call `restore_backup` (`confirm: true`) on one of 2 fresh `testDb` snapshots (`backup_journal`), verify `pre_restore_*` creation, then call `cleanup_backups` (`keep_count: 1`) | `restore_backup` returns `revertedChanges`; `cleanup_backups` deletes the 2 oldest backups (`deletedCount: 2, keptCount: 1`); `S1–S17` intact. |
| Strict Aliases & Error Bounds         | Call `restore_backup` (`path` + `file`) and `cleanup_backups` (`keep` + `limit`) with conflicting aliases and `.strict()` unknown keys | Conflicting aliases are never silently swallowed; every invalid call returns structured `{ success: false, code: "VALIDATION_ERROR" }`. |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `cleanup_backups` enforces integer bounds (`1..1000`), defaults `{}` to `keep_count: 5`, coerces valid integer strings (`"3"`), and rejects `0`, negatives, floats, `"abc"`, conflicting aliases, and unknown `.strict()` keys with structured `VALIDATION_ERROR`.
- `restore_backup` rejects malicious, traversal, control-character, whitespace-only, non-`.db`, Windows-reserved, empty `{}`, type-mismatched (`filename: 123`), conflicting-alias, and `.strict()` unknown-key inputs with structured `VALIDATION_ERROR`, enforces `confirm: true`, and returns `RESOURCE_NOT_FOUND` for missing files without creating orphan `pre_restore_*` snapshots.
- `test-ws` `S1–S17` seed entries remain intact and `data/test/backups-test-test` is cleaned up (`list_backups({ use_test_db: true }).total === 0`).