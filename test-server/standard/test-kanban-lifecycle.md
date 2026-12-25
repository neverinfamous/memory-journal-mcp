# Re-Test memory-journal-mcp — Kanban Lifecycle

**Scope:** Full Kanban lifecycle (`get_kanban_board`, `add_kanban_item`, `move_kanban_item`, `delete_kanban_item`, `create_github_project` live creation/cloning/aliases + validation, plus `get_github_issue` survival check) and strict validation/scope boundaries (using `use_test_db: true` and a fresh disposable `[TEST]` issue cleaned up afterward).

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

## 13.5.1 Board Discovery & Payload Optimization

> [!NOTE]
> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_kanban_board`, `add_kanban_item`, `move_kanban_item`, `delete_kanban_item`, `create_github_project`, `get_github_issue`) so `mj-production.db` and `memory-journal-team.db` stay untouched.
> - Pass `workspace_id: "memory-journal-mcp", project_number: 5` (or `repo: "memory-journal-mcp"`) for happy paths in multi-workspace environments. Omitting the target repo/project returns `CONFIGURATION_ERROR` (`requiresUserInput: true`).
> - Never touch existing Project #5 backlog items: create a fresh disposable `[TEST] Kanban Lifecycle Verification` issue WITHOUT adding it to Project #5 first (`gh issue create --title "[TEST] Kanban Lifecycle Verification" --body "Temporary"`), execute `get_kanban_board` → `add_kanban_item` → `move_kanban_item` → `delete_kanban_item` → `get_github_issue` (confirm `state: "OPEN"`), then delete the temporary issue (`gh issue delete <N> --yes`) and verify Project #5 returns to baseline (`totalItems: 10`, zero open issues). For `create_github_project`, record every created disposable project (`title`, `#projectNumber`, `url`) and **explicitly remind the user in the final summary to delete the test project(s) in the GitHub UI**.

| #   | Test                                       | Command                                                                                                 | Expected Result                                                                                                               |
| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 1   | Diagnose columns without pulling full body | `get_kanban_board(summary_only: true, project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `summaryOnly: true`, columns with `itemCount` and `items: []`, and `itemDirectory` (`id`, `title`, `status`)          |
| 2   | Item-limit parity and truncation           | `get_kanban_board(item_limit: 0, ...)` and `get_kanban_board(item_limit: 2, ...)`                       | `item_limit: 0` matches `summary_only: true`; `item_limit: 2` caps column `items` at 2 with `truncated: true` when `itemCount > 2` |

## 13.5.2 Lifecycle: Add -> Move -> Delete (+ Project Create)

| #   | Test                           | Command                                                                                                                               | Expected Result                                                                                                           |
| --- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 3   | Link existing issue to Project | `add_kanban_item(issue_number: <temp>, project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)`                     | Returns `success: true`, `itemId`; re-calling on the same issue is idempotent (same `itemId`); `999999` returns `RESOURCE_NOT_FOUND` |
| 4   | Move issue to target status    | `move_kanban_item(project_number: 5, item_id: "<ID>", target_status: "In Progress", workspace_id: "memory-journal-mcp", use_test_db: true)` | Moves item (`newStatus: "In progress"`); `"Nonexistent"` returns `VALIDATION_ERROR` with `availableStatuses`              |
| 5   | Untether item from Project     | `delete_kanban_item(project_number: 5, item_id: "<ID>", workspace_id: "memory-journal-mcp", use_test_db: true)` then `get_github_issue(issue_number: <temp>, workspace_id: "memory-journal-mcp", use_test_db: true)` | Removes item from board (`totalItems` returns to `10`) and underlying issue stays `OPEN` (NOT closed)                     |
| 6   | Create Kanban board & record UI cleanup | `create_github_project(title: "[TEST] Disposable Board", template_project_number: 5, description: "Lifecycle test", public: false, workspace_id: "memory-journal-mcp", use_test_db: true)` + alias check (`name`, `short_description`, `template_project` / `template`, `link_repo: false`) + `get_kanban_board` | Returns `success: true`, `projectNumber`, `url`, `statusOptions`, `nextStep` (and `copiedFromProjectNumber: 5`); record created project(s) (`title`, `#projectNumber`, `url`) for the final GitHub UI deletion reminder |

## 13.5.3 Strict Schema & Boundary Validation

| #   | Test                        | Command/Action                                                                                                                                             | Expected Result                                                                                   |
| --- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 7   | Scope, wildcards & blanks   | Omitted target (`CONFIGURATION_ERROR`), unregistered workspace, blank `item_id`/`target_status`/`title`/`owner`/`repo`/`workspace_id`, `workspace_id: "*"` (read w/ target OK; alone or on writes rejected) | Structured `CONFIGURATION_ERROR` / `VALIDATION_ERROR` with zero raw `-32602` leakage              |
| 8   | Bounds, strict & conflicts  | `{}` on required-param tools, `project_number`/`issue_number`/`template_project_number`: `0`/`-1`/`"abc"`, `item_limit`: `-1`/`101`/`"abc"`/`1.5`, nonexistent `item_id` (`GITHUB_API_ERROR`), conflicting `issue_number`+`issue_id`/`issue`, `unknown_key: "abc"`, type mismatches (`item_id: 123`, `title: 123`, `summary_only: "true"`) | Structured `VALIDATION_ERROR` / `GITHUB_API_ERROR` with zero raw `-32602` leakage (`zod-sweep.spec.ts`, `github-tool-handlers.test.ts`, `create-github-project.test.ts`) |

### Verification Checks

- `add_kanban_item` resolves integer `issue_number` (issues or PRs) to `nodeId`, is idempotent for already-linked items, and returns `RESOURCE_NOT_FOUND` for missing issues (`999999`).
- `move_kanban_item` moves items dynamically across columns (case-insensitive, trimmed `target_status`) and returns `availableStatuses` on unknown statuses.
- `delete_kanban_item` untethers the item from the project without closing the underlying Issue/PR, and temporary `[TEST]` issue cleanup leaves Project #5 at baseline (`totalItems: 10`, zero open issues).
- `create_github_project` validates required `title`, `template_project_number` bounds, `description`/`public`/`link_repo`, param aliases (`name`, `short_description`, `template_project`, `template`), and `workspace_id: "*"` fail-closed, and records every created test project (`title`, `#projectNumber`, `url`) for the user GitHub UI deletion reminder.

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Complete `get_kanban_board` → `add_kanban_item` → `move_kanban_item` → `delete_kanban_item` pipeline succeeds consecutively with `use_test_db: true`.
- `summary_only: true` and `item_limit: 0` return `summaryOnly: true`, empty column `items`, `itemCount`, and `itemDirectory`.
- Underlying disposable `[TEST]` issue remains `OPEN` after `delete_kanban_item` and is deleted afterward so Project #5 returns cleanly to baseline (`totalItems: 10`, zero open issues).
- `create_github_project` passes live creation, template cloning, param/alias, and boundary checks, and every created disposable test project (`title`, `#projectNumber`, `url`) is surfaced to the user with a reminder to delete it in the GitHub UI.
- Strict schema, scope, alias-conflict, wildcard, and boundary checks reject invalid inputs without raw `-32602` leakage.