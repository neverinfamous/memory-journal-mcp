# Re-Test memory-journal-mcp — Error Handling & Structured Responses

**Scope:** Prompt handler validation, structured error response verification across all tool groups, and numeric coercion boundary testing.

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

## Phase 11: Error Handling Verification

### 11.1 Prompt Handler Validation

> [!NOTE]
> Prompts are tested automatically via Playwright in [prompts.spec.ts](../../tests/e2e/prompts.spec.ts) and [prompts-expanded.spec.ts](../../tests/e2e/prompts-expanded.spec.ts). Run `pnpm run test:prompts` — do **not** use a browser or try to invoke `get_prompt` through the MCP client.

**Command:**

```bash
pnpm run test:prompts
```

| Test                         | Expected Result                                                     |
| ---------------------------- | ------------------------------------------------------------------- |
| List all prompts             | All registered prompts listed (workflow, analytics, GitHub, git, adversarial, maintain-code-map, onboard-audit, optimizer, load-briefing) |
| All named prompt calls       | 100% PASS with non-empty `messages[0].content.text`                 |
| `nonexistent-prompt`         | MCP error returned (code `-32602`)                                  |
| `load-briefing` (unknown)    | Graceful response noting project not found                          |
| **Overall**                  | All prompt suites in `prompts.spec.ts` and `prompts-expanded.spec.ts` pass |

### 11.2 Structured Error Response Verification

Every tool must return `{success: false, error, code, category, suggestion, recoverable}` for errors — **never raw MCP exceptions**. Verify the pattern across representative tools from each group.

> [!NOTE]
> Under default `agentHealing`, invalid `entry_type` values auto-heal to `entryType: "other"` + tag `["invalid"]`; test `content: ""` (or pass `--no-agent-healing`) for `VALIDATION_ERROR`, and clean up any disposable entries created by auto-healing (`delete_entry(..., permanent: true)` / `team_batch_delete_entries(..., permanent: true)`) so `S1–S17` remain intact.

| Group      | Tool                                   | Error Trigger                                      | Expected Result                                                                    |
| ---------- | -------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **core**   | `create_entry`                               | `workspace_id: "test-ws", project_number: 999, content: ""`                 | `success:false`, `code:"VALIDATION_ERROR"`, `category:"validation"` |
| **core**   | `create_entry`                               | `workspace_id: "test-ws", project_number: 999, content: "x", entry_type: "invalid"` | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |
| **core**   | `get_entry_by_id`                      | `entry_id: 999999`                                 | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `category:"resource"`                |
| **search** | `search_by_date_range`                 | `start_date: "2026-12-31", end_date: "2026-01-01"` | `success:false`, `code:"VALIDATION_ERROR"`, `suggestion` with date hint            |
| **admin**  | `update_entry`                         | `workspace_id: "test-ws", entry_id: 999999, content: "x"` | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `recoverable:true`                   |
| **admin**  | `batch_update_entries`                       | `workspace_id: "test-ws", project_number: 999, updates: [{ entry_id: 999999, content: "x" }]` | `success:false`, `code:"AGGREGATE_ERROR"`, `aggregated_errors` array returned |
| **admin**  | `merge_tags`                           | `source_tag: "x", target_tag: "x"`                 | `success:false`, same-tag error with `category:"validation"`                       |
| **backup** | `restore_backup`                             | `filename: "nonexistent.db", confirm: true`                                 | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `details.resourceType` |
| **github** | `get_github_issue`                           | `repo: "memory-journal-mcp", issue_number: 999999`                          | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `category:"resource"` |
| **team**   | `team_create_entry(workspace_id: "test-ws")` | `project_number: 999, content: ""`                                          | `success:false`, `code:"VALIDATION_ERROR"`, `category:"validation"` |
| **team**   | `team_create_entry(workspace_id: "test-ws")` | `project_number: 999, content: "x", entry_type: "invalid"`                  | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |
| **team**   | `team_update_entry(workspace_id: "test-ws")` | `entry_id: 999999, content: "x"`                   | `success:false`, `code:"RESOURCE_NOT_FOUND"`, `recoverable:true`                   |

*Note: Team tools requiring `TEAM_AUTHOR` and protocol-level boundary validations are verified automatically by running `pnpm exec playwright test tests/e2e/stdio-transport.spec.ts`.*

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- All prompt handlers and structured error boundary assertions pass without raw `-32602` leaks.