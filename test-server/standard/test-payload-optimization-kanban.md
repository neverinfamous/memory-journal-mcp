# Re-Test memory-journal-mcp — Payload Optimization

**Scope:** Kanban board payload optimization (`summary_only`, `item_limit`, `summaryOnly`, `itemCount`, `truncated`, `itemDirectory`) and strict schema/scope boundaries for `get_kanban_board` (using `use_test_db: true`).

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

## 16.1 Kanban Throttling (`get_kanban_board`)

> [!NOTE]
> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_kanban_board`) so `mj-production.db` and `memory-journal-team.db` stay untouched, and pass `workspace_id: "memory-journal-mcp"` alongside `project_number: 5` when running outside repo CWD under multi-workspace `projectRegistry` (omitting both `project_number` and `workspace_id` resolves to `defaultWorkspaceId` in `memory-journal.config.json`, e.g., `db-mcp` `#15`).
> - `get_kanban_board` accepts `summary_only` (boolean, default `false`) and `item_limit` (integer `0–100`, canonical numeric strings `"0"`–`"100"` trimmed/coerced, default `25`).
> - When `summary_only: true` or `item_limit: 0`, `summaryOnly: true` is returned, every column has `items: []` and `itemCount >= 0` (per-column `truncated` omitted), and top-level `itemDirectory` (`[{ id, title, status }]` with fenced titles) is emitted. `summary_only: true` takes precedence over positive `item_limit`.
> - When `summary_only: false` and `item_limit > 0`, `summaryOnly` is absent, columns with `itemCount > item_limit` slice `items` to `item_limit` and set `truncated: true`, and columns with `itemCount <= item_limit` omit `truncated`.
> - Client / `PreToolUse` pre-validation may reject non-boolean `summary_only: "true"` or raw `{}` before transport; verify raw MCP `{}` and type-mismatch, `REDACTED` ProjectV2Item, alias conflict (`summary_only`+`summaryOnly`, `item_limit`+`itemLimit`), `mode` healing/rejection, and HTTP/stdio E2E contracts via `tests/handlers/kanban-payload-optimization.test.ts`, `tests/handlers/github-tool-handlers.test.ts`, `tests/handlers/tool-output-schemas.test.ts`, `tests/unit/param-normalizers.test.ts`, `tests/e2e/payloads-kanban-optimization.spec.ts`, `tests/e2e/stdio-transport.spec.ts`, and `tests/e2e/zod-sweep.spec.ts`.

| #   | Test                 | Command                                                                                                                     | Expected Result                                                                                                                |
| --- | -------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Summary mode         | `get_kanban_board(project_number: 5, summary_only: true, workspace_id: "memory-journal-mcp", use_test_db: true)`            | `summaryOnly: true`, all columns have `items: []`, `itemCount >= 0` (per-column `truncated` omitted), and `itemDirectory` is emitted |
| 2   | Item limit           | `get_kanban_board(project_number: 5, item_limit: 2, workspace_id: "memory-journal-mcp", use_test_db: true)` (also `item_limit: 1`) | Columns with `> item_limit` items show `truncated: true`, `items.length === item_limit`, and full `itemCount`; columns `<= item_limit` omit `truncated` |
| 3   | Zero limit = summary | `get_kanban_board(project_number: 5, item_limit: 0, workspace_id: "memory-journal-mcp", use_test_db: true)`               | Same behavior as `summary_only: true` — `summaryOnly: true`, `items: []`, `itemCount >= 0`, `itemDirectory` present            |
| 4   | Default throttling   | `get_kanban_board(project_number: 5, workspace_id: "memory-journal-mcp", use_test_db: true)`                                | Default `item_limit: 25` applied; `itemCount` present on all columns (`summaryOnly` absent; columns `<= 25` omit `truncated`)  |
| 5   | Over-limit rejected  | `get_kanban_board(project_number: 5, item_limit: 101, workspace_id: "memory-journal-mcp", use_test_db: true)`             | Structured `VALIDATION_ERROR` (`<=100`), zero raw `-32602` leakage                                                             |
| 6   | Combined params      | `get_kanban_board(project_number: 5, summary_only: false, item_limit: 5, workspace_id: "memory-journal-mcp", use_test_db: true)` | `summaryOnly` is absent; columns `<= 5` (`In progress`: 4) are untruncated while columns `> 5` (`Done`: 6) cap at 5 with `truncated: true` |

### 16.1.1 Strict Schema & Boundary Validation

| Test                      | Command/Action                                                                                                                                                              | Expected Result                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Bounds & integer coercion | `item_limit: 100`, `"0"`, `"2"`, `"100"` accepted; `item_limit: -1`, `101`, `"101"`, `1.5`, `"1.5"`, `"05"`, `"abc"`, `""` rejected                                           | Max `100` and canonical numeric strings `"0"`–`"100"` succeed; invalid, out-of-range, non-integer, leading-zero, and blank values return structured `VALIDATION_ERROR` without `-32602` leakage |
| Precedence, types & strict | `summary_only: true, item_limit: 5`; `summary_only: false, item_limit: 0`; `mode: "summary"` / `"full"` (healed) vs `mode: "invalid"` / `summary_only: true, mode: "full"` (rejected); `summary_only: "true"`; `summary_only: false, summaryOnly: true`; `item_limit: 2, itemLimit: 5`; `unknown_key_xyz: 123`; `use_test_db: true, useTestDb: false` | `summary_only: true` / `item_limit: 0` / `mode: "summary"` activate summary mode (`summaryOnly: true`); `mode: "full"` disables summary mode; non-boolean `summary_only`, `mode: "invalid"`, `summary_only`/`summaryOnly`, `item_limit`/`itemLimit`, and `use_test_db` conflicts, plus unknown `.strict()` keys return structured `VALIDATION_ERROR` without `-32602` leakage |
| Scope & project boundaries | `project_number: 0`/`-1`/`"abc"`, `99999` (without vs with `owner: "neverinfamous"`), blank `owner`/`repo`/`workspace_id`, `"default"`, mismatched `workspace_id: "db-mcp"`, `workspace_id: "*"` (w/ `project_number: 5` vs alone) | `99999` + `owner` returns `RESOURCE_NOT_FOUND`; `workspace_id: "*"` with `project_number: 5` succeeds; invalid, blank, mismatched, and wildcard-only scopes fail closed with `VALIDATION_ERROR` |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `summaryOnly` flag is `true` and `itemDirectory` is emitted with `items: []` on every column for tests #1 (`summary_only: true`), #3 (`item_limit: 0`), and `summary_only: true, item_limit: 5`
- `itemCount` is a number on every column in all responses, and `summaryOnly` is absent when `summary_only: false` and `item_limit > 0`
- `truncated: true` appears only on columns where total items exceed `item_limit` (omitted on columns within `item_limit` and in `summaryOnly` mode)
- `item_limit: 101` (plus `-1`, `1.5`, `"05"`, `"abc"`, `""`), `summary_only: "true"`, `mode: "invalid"`, invalid scopes/blanks, alias conflicts (`summary_only`+`summaryOnly`, `item_limit`+`itemLimit`, `use_test_db`+`useTestDb`), and `.strict()` unknown keys produce structured `VALIDATION_ERROR` with zero raw `-32602` leakage