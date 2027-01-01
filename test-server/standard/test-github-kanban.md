# Re-Test memory-journal-mcp — GitHub Integration (Kanban)

**Scope:** GitHub Project v2 Kanban board reads, resource inspection (`memory://kanban/{project_number}`), item status moves (`move_kanban_item`), and strict validation/scope boundaries (using `use_test_db: true` and a disposable `[TEST]` issue cleaned up afterward).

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


### 13.3 Kanban Tools

> [!NOTE]
> - Pass `use_test_db: true` on ALL Direct MCP calls (`create_github_issue_with_entry`, `get_kanban_board`, `move_kanban_item`, `delete_kanban_item`) so `mj-production.db` and `memory-journal-team.db` remain untouched.
> - Never mutate existing Project #5 items permanently: create a disposable `[TEST]` issue (`create_github_issue_with_entry(title: "[TEST] Kanban Verification", project_number: 5, initial_status: "Backlog", workspace_id: "memory-journal-mcp", use_test_db: true)`), use the optional returned `project.itemId` directly with `move_kanban_item` and `delete_kanban_item` (omitted if GitHub returns an empty/missing ID; avoids GraphQL eventual-consistency lag on an immediate `get_kanban_board`), then delete the issue (`gh issue delete <N> --yes`) and verify Project #5 returns to its pre-test baseline `totalItems` (zero open test issues).
> - When `projectRegistry` is active, `get_kanban_board(project_number: 99999)` without `owner` fails closed with `VALIDATION_ERROR` (`project_number 99999 is not registered in projectRegistry...`), while passing an explicit `owner` (`get_kanban_board(project_number: 99999, owner: "neverinfamous")`) returns `RESOURCE_NOT_FOUND` (`Project #99999 not found or Status field not configured`). Similarly, `memory://kanban/99999` returns `{ status: "unresolved" }` when unregistered, and `memory://kanban/abc` rejects with `Invalid project number`.

| Test                | Command/Action                                                                                       | Expected Result                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Get board           | `get_kanban_board(project_number: 5, use_test_db: true)`                                             | Returns board structure with columns, `statusOptions`, `itemCount`, and fenced items                      |
| Kanban resource     | Read `memory://kanban/5` (plus `memory://kanban/99999` and `memory://kanban/abc`)                    | JSON board data (matches pre-test baseline `totalItems`); `99999` returns `status: "unresolved"`; `abc` throws `Invalid project number` |
| Move item           | `move_kanban_item(project_number: 5, item_id: <temp_id>, target_status: "In Progress", use_test_db: true)` | Disposable item status updated (`newStatus: "In progress"`)                                               |
| Move invalid status | `move_kanban_item(project_number: 5, item_id: <temp_id>, target_status: "Nonexistent", use_test_db: true)` | Structured `VALIDATION_ERROR` with `availableStatuses` array listing valid options                        |
| Board nonexistent   | `get_kanban_board(project_number: 99999, owner: "neverinfamous", use_test_db: true)`                 | Structured `RESOURCE_NOT_FOUND` (`Project #99999 not found...`); without `owner`, `VALIDATION_ERROR` when `projectRegistry` is active |
| Strict validation   | Blank/whitespace `item_id`/`target_status`/`owner`/`repo`/`workspace_id`, bounds (`0`/`-1`/`"abc"`, `item_limit: -1`/`101`), unknown keys, conflicting aliases, `workspace_id: "*"` on writes | Structured `VALIDATION_ERROR` with zero raw `-32602` leakage                                              |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `get_kanban_board(project_number: 5)` and `memory://kanban/5` return the board structure with columns, `statusOptions`, `itemCount`, and fenced item metadata.
- `move_kanban_item` updates the disposable `[TEST]` item status cleanly and returns `VALIDATION_ERROR` with `availableStatuses` for `"Nonexistent"`.
- `get_kanban_board(project_number: 99999)` fails closed with `VALIDATION_ERROR` when unregistered without `owner` and returns `RESOURCE_NOT_FOUND` (`Project #99999 not found...`) with explicit `owner`; `memory://kanban/99999` returns `status: "unresolved"` and `memory://kanban/abc` rejects with `Invalid project number`.
- Strict schema and scope guards reject blank fields, out-of-range bounds, unknown `.strict()` keys, conflicting aliases, and `workspace_id: "*"` on Kanban mutations without `-32602` leakage.
- Disposable Kanban item and GitHub issue are cleaned up so Project #5 returns cleanly to its pre-test baseline `totalItems` (zero open test issues).