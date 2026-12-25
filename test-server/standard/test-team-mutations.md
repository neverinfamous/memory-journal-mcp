
# Re-Test memory-journal-mcp — Team Admin & Recovery

**Scope:** Team entry update, soft-delete, deleted-entry listing, restore, tag merge, and permanent batch purge (`team_update_entry`, `team_delete_entry`, `team_list_deleted_entries`, `team_restore_entry`, `team_merge_tags`, `team_batch_delete_entries`), plus strict schema and scope boundary validation.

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


### 14.7 Team Admin & Recovery

> [!NOTE]
> - **Test DB, Scope & Disposable Setup**: Pass `use_test_db: true`, `workspace_id: "test-ws"`, and `project_number: 999` on EVERY live Direct MCP call (`team_create_entry`, `team_update_entry`, `team_delete_entry`, `team_list_deleted_entries`, `team_restore_entry`, `team_merge_tags`, `team_batch_delete_entries`, `team_get_entry_by_id`, `team_list_tags`). Create two disposable entries in `"test-ws"` (`project_number: 999`, `use_test_db: true`) — `<id>` for update/delete/restore/purge and `<merge_id>` tagged `["team-old"]` for `team_merge_tags` — so `S11`/`S12`/`S15–S17` seed entries stay untouched, then permanently delete both disposable entries in `14.16 Cleanup` (leaving baseline `8` team tags and seed counts intact).
> - **`project_number` Omission vs. `PreToolUse`**: `Update omit project_no` omits `project_number` while passing `workspace_id: "test-ws"` (`team_update_entry` resolves `existing.projectNumber = 999`). Omitting `workspace_id` completely (`"default"` workspace lookup fallback) is blocked by host `PreToolUse` and verified via `tests/handlers/team-admin.test.ts`.
> - **Client / `PreToolUse` Pre-Validation**: Non-matching JSON Schema types (e.g., `entry_id: "abc"`, `content: 123`, `is_archived: "true"`, `expected_version: "abc"`, `limit: "abc"`, `offset: "abc"`, `source_tag: 123`, `entry_ids: "abc"`, `permanent: "true"`, `workspace_id: ""` / `"   "` / `"*"`) blocked before transport are verified via `tests/handlers/team-admin.test.ts`, `tests/handlers/team-admin-batch.test.ts`, `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/numeric-coercion.spec.ts`, and `tests/e2e/zod-sweep.spec.ts`.

| Test                     | Command/Action                                                                                                     | Expected Result                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Update content           | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, content: "Updated team content", use_test_db: true)` | `success: true`, `entry` with updated content and incremented `version`                                      |
| Update omit project_no   | `team_update_entry(workspace_id: "test-ws", entry_id: <id>, content: "Updated without project number parameter", use_test_db: true)` | `success: true` (falls back to existing `projectNumber: 999`; `"default"` omit-both covered in Vitest)        |
| Update tags              | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, tags: ["updated-team"], use_test_db: true)` | Tags changed to `["updated-team"]` on team entry                                                             |
| Update type              | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, entry_type: "technical_note", use_test_db: true)` | `entryType: "technical_note"` updated                                                                        |
| Update isArchived        | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, is_archived: true, use_test_db: true)` | `isArchived: true` updated                                                                                   |
| Update with version      | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <v>, content: "V2", use_test_db: true)` | `success: true`, `version` increments (`<v> + 1`)                                                            |
| Update conflict          | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <stale_v>, content: "V3", use_test_db: true)` | Structured error with `code: "VERSION_CONFLICT"` and `details`                                               |
| Update nonexistent       | `team_update_entry(workspace_id: "test-ws", project_number: 999, entry_id: 999999, content: "x", use_test_db: true)` | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |
| Soft delete              | `team_delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, expected_version: <v>, use_test_db: true)` | `success: true`, `message` confirming soft-deletion (also verifies omitting `expected_version` succeeds)      |
| List deleted entries     | `team_list_deleted_entries(workspace_id: "test-ws", project_number: 999, use_test_db: true)`                       | Returns soft-deleted `<id>` (`deletedAt !== null`); omitting `project_number` fails with `VALIDATION_ERROR`  |
| Restore entry            | `team_restore_entry(workspace_id: "test-ws", project_number: 999, entry_id: <id>, use_test_db: true)`              | `{ success: true, entryId: <id>, indexStatus: "success" }`; `team_get_entry_by_id` confirms `deletedAt: null`|
| Restore nonexistent      | `team_restore_entry(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`            | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |
| Delete nonexistent       | `team_delete_entry(workspace_id: "test-ws", project_number: 999, entry_id: 999999, use_test_db: true)`             | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |
| Merge tags               | `team_merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "team-old", target_tag: "team-new", use_test_db: true)` | `success: true`, `entriesUpdated >= 1`, `sourceDeleted: true` (`team_get_entry_by_id(<merge_id>)` confirms `["team-new"]`) |
| Merge same tag           | `team_merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "team-new", target_tag: "team-new", use_test_db: true)` | Structured error: `{ success: false, code: "VALIDATION_ERROR", error: "..." }` (also case-insensitive `"TEAM-NEW"` -> `"team-new"`) |
| Merge nonexistent source | `team_merge_tags(workspace_id: "test-ws", project_number: 999, source_tag: "nonexistent-xyz", target_tag: "x", use_test_db: true)` | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "..." }`                             |

### 14.8 Strict Schema & Boundary Validation

| Test                           | Command/Action                                                                                                                               | Expected Result                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Blank, wildcard & tenant scope | Pass `workspace_id: ""` / `"   "` / `"*"` across mutation & list-deleted tools; `workspace_id: "test-ws", project_number: 5`; `project_number: 0`; and missing `project_number` on `team_list_deleted_entries` / `team_merge_tags` / `team_batch_delete_entries` | Fails closed with structured `VALIDATION_ERROR` (`StrictWorkspaceIdSchema`, `StrictProjectNumberSchema`, tenant isolation) |
| Content, tag & version guards  | `team_update_entry` with `content: ""` / `"   "`, partial session-summary overwrite (`## Context for Next Session`), `tags: [""]` / `["   "]` / `["bad\u0001tag"]` / >100-char tag, empty update `{ entry_id, workspace_id, project_number }`, `impact_score: 1.5`, `validation_status: "invalid"`, `auto_index: "yes"` (happy-path supports `auto_index: false`); `team_delete_entry` stale `expected_version` (`CONCURRENCY_ERROR`) & `expected_version: 0`; `team_restore_entry` on active `<id>` (`RESOURCE_NOT_FOUND`) | Rejects invalid inputs with `VALIDATION_ERROR` / `CONCURRENCY_ERROR` / `RESOURCE_NOT_FOUND` without silent tag/content wiping |
| Bounds, strict keys & batch    | `team_list_deleted_entries` (`limit: 0`/`501`, `offset: -1`), `team_merge_tags` (`source_tag`/`target_tag` `"   "` / control chars / >100 chars), `team_batch_delete_entries` (`entry_ids: []` / `[0]` / 51 items, `[999999]` -> `AGGREGATE_ERROR`), `{}` (`zod-sweep.spec.ts`), and `unknown_key_xyz: 123` across all 6 tools | Every invalid call returns structured `VALIDATION_ERROR` / `AGGREGATE_ERROR` with zero raw `-32602` leakage (`stdio-transport.spec.ts`) |

### 14.16 Cleanup

| Test        | Command/Action                                                                                                           | Expected Result                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Purge entry | `team_batch_delete_entries(workspace_id: "test-ws", project_number: 999, entry_ids: [<id>, <merge_id>], permanent: true, use_test_db: true)` | Disposable test entries permanently removed; `team_list_tags` returns to baseline `8` team tags   |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_update_entry` updates content, tags, `entry_type`, `is_archived`, falls back to existing `projectNumber` when `project_number` is omitted, enforces `expected_version` (`VERSION_CONFLICT`), and rejects whitespace `content`, blank/control-char `tags`, and partial session-summary overwrites.
- `team_delete_entry`, `team_list_deleted_entries`, and `team_restore_entry` soft-delete, list, and restore disposable `"test-ws"`/`999` entries, enforce `CONCURRENCY_ERROR` on stale `expected_version`, and return `RESOURCE_NOT_FOUND` for missing or non-deleted IDs.
- `team_merge_tags` re-tags `"team-old"` -> `"team-new"` across active entries, rejects case-insensitive same-tag merges (`VALIDATION_ERROR`), returns `RESOURCE_NOT_FOUND` for absent source tags, and cleans up via `team_batch_delete_entries(..., permanent: true)` leaving baseline `8` team tags and `S11`/`S12`/`S15–S17` intact.
- `StrictWorkspaceIdSchema`, `StrictTagNameSchema`, `StrictProjectNumberSchema`, `.strict()` unknown keys, numeric/batch bounds, and type-mismatch boundaries return structured `VALIDATION_ERROR` / `AGGREGATE_ERROR` without raw `-32602` leakage.