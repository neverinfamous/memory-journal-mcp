# Re-Test memory-journal-mcp — Code Mode: Core CRUD

Test core CRUD operations through the Code Mode `mj.*` API bridge: create, read, update, delete with full parameters and error paths.

**Scope:** 1 tool (`mj_execute_code`), Phase 20 (Part 2) — ~15 test cases covering CRUD via Code Mode.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.
- Confirm MCP server instructions were auto-received before starting.
- **Use codemode directly for all tests, NOT the terminal or scripts!**
- Code Mode is included in all tool filtering presets by default.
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

## Phase 20: Core CRUD via Code Mode

### 20.8 Get Recent Entries — Filters

| Test               | Code                                                                                                                                                                                             | Expected Result      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| is_personal: true  | `const r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 5, is_personal: true }); return { count: r.entries.length, allPersonal: r.entries.every(e => e.isPersonal === true) };`    | `allPersonal: true`  |
| is_personal: false | `const r = await mj.core.getRecentEntries({ workspace_id: "test-ws", limit: 5, is_personal: false }); return { count: r.entries.length, nonePersonal: r.entries.every(e => e.isPersonal === false) };` | `nonePersonal: true` |

### 20.9 test_simple & error_handling via Code Mode

| Test             | Code                                                        | Expected Result                    |
| ---------------- | ----------------------------------------------------------- | ---------------------------------- |
| Positional alias | `return await mj.core.testSimple({ message: "CM3 test" });` | `{ message: "..." }` echoing input |
| testErrorHandling| `return await mj.core.testErrorHandling({ error_type: "zod" });` | `{ success: false }` |
| triggerProgress  | `return await mj.core.triggerProgress({});` | `{ success: true }` |

### 20.10 Create Entry — project_owner & auto_context

| Test               | Code                                                                                                                                                                                                     | Expected Result                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| With project_owner | `const r = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "CM3 owner test", project_owner: "neverinfamous" }); return { success: r.success, owner: r.entry?.projectOwner };` | `success: true`, `owner: "neverinfamous"` |
| Explicit auto_context | `const r = await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "CM3 explicit context", auto_context: JSON.stringify({ commits: ["abc1234"] }) }); return { success: r.success, id: r.entry?.id };` | `success: true`, entry created |
## Cleanup

After testing, remove test entries created during Phase 20 using `mj_execute_code`:

| Cleanup Step             | Code Mode Action                                                         |
| ------------------------ | ------------------------------------------------------------------------ |
| Delete full-params entry | `await mj.admin.deleteEntry({ entry_id: <full_params_id>, permanent: true });` |
| Delete shared entry      | `await mj.admin.deleteEntry({ entry_id: <shared_id>, permanent: true });` |
| Delete update test entry | `await mj.admin.deleteEntry({ entry_id: <update_test_id>, permanent: true });` |
| Delete owner test entry  | `await mj.admin.deleteEntry({ entry_id: <owner_test_id>, permanent: true });` |
| Delete toggle test entry | `await mj.admin.deleteEntry({ entry_id: <toggle_test_id>, permanent: true });` |
| Delete issue link entry  | `await mj.admin.deleteEntry({ entry_id: <issue_link_id>, permanent: true });` |
| Delete history test entry| `await mj.admin.deleteEntry({ entry_id: <history_test_id>, permanent: true });` |
| Delete recovery test entry| `await mj.admin.deleteEntry({ entry_id: <recovery_test_id>, permanent: true });` |
| Delete locking test entry| `await mj.admin.deleteEntry({ entry_id: <locking_test_id>, permanent: true });` |

---


## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `create_entry` persists all optional fields (PR, workflow, project) via Code Mode
- `create_entry` with `share_with_team: true` creates entry with `sharedWithTeam` and `author`
- `create_entry` auto-heals invalid `entry_type` and `significance_type` under default `agentHealing` (and rejects with `VALIDATION_ERROR` under `--no-agent-healing`)
- `create_entry` rejects empty content with structured error
- `create_entry` with `project_owner` persists the field
- `create_entry` with explicit `auto_context` JSON string stores commit context
- `create_entry` with `issueNumber` auto-populates `issueUrl`
- `get_entry_by_id` returns `entryType`, `content`, `tags` via Code Mode (note: `importance`/`importanceBreakdown` are available at the top level)
- `get_entry_by_id` with `include_relationships: false` omits relationship data
- `update_entry` updates content, tags, and type — verified via read-back
- `update_entry` `isPersonal` toggle correctly changes personal status
- `update_entry` correctly rejects stale versions via optimistic locking (`VERSION_CONFLICT`)
- `update_entry` returns structured error for nonexistent IDs
- `delete_entry` soft delete hides entry from search
- `delete_entry` permanent delete and nonexistent ID both return structured responses
- `get_recent_entries` with `isPersonal` filter returns correctly filtered entries
- `get_entry_history` returns multiple historical snapshots successfully via Code Mode
- `test_simple` callable via Code Mode
- `test_error_handling` returns structured errors via Code Mode
- `trigger_progress` returns success via Code Mode
- `restore_entry` and `list_deleted_entries` are functional and callable via Code Mode scripts
- Keyset cursor pagination and `isArchived` status filters execute successfully via Code Mode scripts
- `mj_execute_code` outer `project_number` / `workspace_id` parameters automatically inject into mutation tools inside the sandbox (Sandbox Wrapper Pattern)
- `get_recent_entries` pagination exposes a correct `hasMore` convenience boolean
- `mj_execute_code` outer `auto_version: true` parameter automatically prefetches and injects `expected_version` for updates
- String-based `project_number` parameters (`"5"`) auto-resolve to numeric safely without throwing VALIDATION_ERROR
