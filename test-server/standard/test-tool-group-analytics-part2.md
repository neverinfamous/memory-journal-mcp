# Re-Test memory-journal-mcp — Analytics Tool Group

**Scope:** Deterministic verification of the Analytics tool group (`get_cross_project_insights`) against strict error handling constraints.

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
> - **Test DB & Seed Isolation**: Pass `use_test_db: true` on EVERY live Direct MCP `get_cross_project_insights` call (omitting both `workspace_id` and `project_number` auto-expands to `workspace_id: "*"`; pass `workspace_id: "test-ws"`, `project_number: 999` for seeded `S7`/`S13`/`S14` telemetry) so production/team DBs stay untouched.
> - **Client / `PreToolUse` Pre-Validation**: Client JSON Schema validation and host `PreToolUse` guards block non-string JSON schema mismatches (`start_date: 123`, `end_date: 123`, `workspace_id: 123`) and restricted `workspace_id` values (`""`, `"   "`, `"*"`) before transport. Verify raw MCP wire handling (`-32602`-free) via `tests/e2e/stdio-transport.spec.ts`, `tests/e2e/payloads-analytics.spec.ts`, `tests/handlers/semantic-analytics-validation.test.ts`, `tests/handlers/analytics-branches.test.ts`, `tests/unit/audit-pass27.test.ts`, `tests/unit/audit-pass83-codemode-and-cli.test.ts`, and `tests/unit/audit-pass86-hardening.test.ts`.

For every tool, you must explicitly confirm that Domain Errors return a structured `{success: false}` json object, and **NEVER** surface as raw MCP `-32602` error frames.

| Tool                         | Happy Path                                                                               | Domain Error Test                                                                                                                                      | Zod Empty Param (`{}`)                                          | Zod Type Mismatch                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `get_cross_project_insights` | Fetch cross-project insights (`{}`, `workspace_id: "test-ws", project_number: 999`, `start_date`/`end_date`, `min_entries: 1` / `"1"` / `9999`) | Inverted dates (`start_date > end_date`), `"2026-02-30"`, `"invalid-date"`, `""`, `min_entries: 0` / `-1` / `1.5` / `"abc"`, `project_number: 0` / `-1` / `"01"` / `"abc"` / `""` / registry mismatch (`workspace_id: "memory-journal-mcp", project_number: 999`), blank `workspace_id: ""` / `"   "`, `query` / `limit` (`VALIDATION_ERROR`) | Should succeed (defaults: `min_entries: 3`, `workspace_id: "*"`) | `start_date: 123` (`stdio-transport` / `semantic-analytics-validation`), `min_entries: "abc"` / `true`, `unknown_key_xyz: 123` (`VALIDATION_ERROR`) |

### Specific Domain Checks

- **Date Ignorance Bug**: Ensure `get_cross_project_insights` with invalid dates (`""`, `"invalid-date"`, `"2026-02-30"`, `start_date > end_date`) returns `VALIDATION_ERROR`, and narrow/future date limits (`start_date: "2099-01-01", end_date: "2099-12-31"`) return `project_count: 0`, `projects: []` rather than silently ignoring date limits.

## 2. Integrity & Boundary Testing

| Test                                | Action                                                                                                                               | Verification                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Date Filter Enforcement             | Call `get_cross_project_insights` with `workspace_id: "test-ws"` and `start_date: "2099-01-01", end_date: "2099-12-31"` vs historical/single-day windows | Future window returns `project_count: 0`, `projects: []`; historical/single-day windows subset `entry_count` and `top_tags` accurately.     |
| Threshold, Empty Schema & Scope Pair| Call `get_cross_project_insights` with `min_entries: 1` / `"1"` / `9999`, `workspace_id: "nonexistent-ws"`, `project_number: "999"` / `"memory-journal-mcp"` | Empty results include all schema fields (`project_count: 0`, `total_entries: 0`, `projects: []`, `inactive_projects: []`, `time_distribution: []`, `message`); string positive ints coerce cleanly. |
| Strict Scope, Anti-Hallucination & Bounds | Call `get_cross_project_insights` with `min_entries: 0`/`-1`/`1.5`/`"abc"`, `project_number: 0`/`-1`/`"01"`/`"abc"`/`""`, `workspace_id: "memory-journal-mcp", project_number: 999`, `query`/`limit`, `unknown_key_xyz: 123`, plus `workspace_id: "   "` & `start_date: 123` via Vitest/E2E | Every invalid, conflicting, or unknown-key call returns structured `{ success: false, code: "VALIDATION_ERROR" }` (never raw `-32602`).     |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `get_cross_project_insights` returns `project_count >= 1` (`test-ws` / project `999` with `entry_count >= 3`, `top_tags`, `first_entry`, `last_entry`, `active_days`, `inactive_projects`, `inactiveThresholdDays: 7`, `time_distribution`) and returns full schema fields with `projects: []` when empty.
- All invalid, conflicting, anti-hallucination (`query`/`limit`), and out-of-bounds inputs return structured handler errors (`VALIDATION_ERROR`) without raw MCP `-32602` exceptions.
- Date boundary enforcement (`start_date`/`end_date` filtering and invalid/inverted date rejection) and `min_entries` / `project_number` coercions behave as specified.