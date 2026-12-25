# Re-Test memory-journal-mcp — GitHub Integration (Milestones)

**Scope:** GitHub milestone read/CRUD lifecycle (`get_github_milestones`, `get_github_milestone`, `create_github_milestone`, `update_github_milestone`, `delete_github_milestone`), milestone MCP resources (`memory://github/milestones/{+repo}`, `memory://milestones/{+repo}/{number}`), and strict validation/scope boundaries (using `use_test_db: true` and a disposable `[TEST]` milestone cleaned up afterward).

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


### 13.4 Milestone Tools

> [!CAUTION]
> These tools **create, modify, and delete real GitHub milestones**. Clean up all disposable `[TEST]` milestones after testing.

> [!NOTE]
> - Pass `use_test_db: true` on ALL Direct MCP calls (`get_github_milestones`, `get_github_milestone`, `create_github_milestone`, `update_github_milestone`, `delete_github_milestone`) so `mj-production.db` and `memory-journal-team.db` remain untouched.
> - When running outside repo CWD with multi-project `projectRegistry`, pass explicit `workspace_id: "memory-journal-mcp"` (or `repo` / `project_number: 5`) for happy paths, and use repo-scoped resource URIs (`memory://github/milestones/memory-journal-mcp`, `memory://milestones/memory-journal-mcp/<N>`). Omitting target repo on tools returns `CONFIGURATION_ERROR` (`requiresUserInput: true`), and unscoped `memory://github/milestones` / `memory://milestones/<N>` fail closed (`Workspace 'default' does not have a registered repository path.`).
> - `due_on` accepts both `YYYY-MM-DD` and ISO-8601 timestamps (as well as `null` to omit/clear).
> - Clean up any disposable milestone with `delete_github_milestone(milestone_number: <new>, confirm: true, workspace_id: "memory-journal-mcp", use_test_db: true)` and confirm `memory://github/milestones/memory-journal-mcp` and `get_github_milestones(state: "all")` contain only baseline milestones (`#2`, `#87`, `#130` open; `#115` closed; zero `[TEST]` / `Test Milestone` artifacts).

| Test                    | Command/Action                                                                                                     | Expected Result                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| List milestones         | `get_github_milestones(state: "open", workspace_id: "memory-journal-mcp", use_test_db: true)`                      | Returns open milestones array with `completionPercentage`, `openIssues`, `closedIssues`                                 |
| List all & closed       | `get_github_milestones(state: "all" / "closed", workspace_id: "memory-journal-mcp", use_test_db: true)`            | Returns open+closed / closed milestones                                                                                 |
| Get milestone detail    | `get_github_milestone(milestone_number: <N>, workspace_id: "memory-journal-mcp", use_test_db: true)`               | Returns single milestone with full fenced metadata and `completionPercentage`                                           |
| Create milestone        | `create_github_milestone(title: "[TEST] Milestone Verification", description: "Testing", due_on: "2027-01-15", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `success: true`, created milestone with number and URL (`YYYY-MM-DD`, ISO-8601, or `null` accepted)             |
| Update milestone        | `update_github_milestone(milestone_number: <new>, title: "[TEST] Milestone Updated", description: "Updated", due_on: "2027-02-20T12:00:00Z", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `success: true`, updated milestone with fenced metadata                                                         |
| Clear due_on & close    | `update_github_milestone(milestone_number: <new>, due_on: null, ...)` then `update_github_milestone(milestone_number: <new>, state: "closed", ...)` | `dueOn` clears to `null`, then milestone `state` transitions to `"closed"`                                              |
| Delete milestone        | `delete_github_milestone(milestone_number: <new>, confirm: true, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `success: true`, milestone removed from GitHub                                                                  |
| Nonexistent milestone   | `get_github_milestone(milestone_number: 999999, ...)`, `update_github_milestone(milestone_number: 999999, ...)`, `delete_github_milestone(milestone_number: 999999, confirm: true, ...)` | `get_github_milestone` returns `RESOURCE_NOT_FOUND` (`"Milestone #999999 not found"`); `update`/`delete` return `GITHUB_API_ERROR` (`category: "github"`) |
| Milestone resources     | Read `memory://github/milestones/memory-journal-mcp` (plus `memory://github/milestones`, `memory://github/milestones/nonexistent-repo`, `memory://github/milestones/bad/repo/extra`) | Scoped resource lists open milestones with completion %; unscoped/unregistered return structured `error`; invalid slug throws `Invalid repository name format` |
| Milestone detail res    | Read `memory://milestones/memory-journal-mcp/<N>` (plus `.../999999`, `.../abc`, `.../0`, `memory://milestones/wrongowner/memory-journal-mcp/<N>`) | Returns milestone with `completionPercentage`, `openIssues`, `closedIssues`, and `hint`; `999999` rejects `not found`; `abc`/`0` reject `Invalid milestone number`; owner mismatch rejects |
| Strict validation/scope | Omitted target (`CONFIGURATION_ERROR`), unregistered workspace, conflicting aliases, `workspace_id: "*"` (allowed with `repo` on reads, rejected on writes), blank fields, unknown `.strict()` keys, bounds (`0`/`-1`/`"abc"`, `limit: 0`/`101`), invalid `due_on` (`2026-02-30`), `confirm: false` | Structured `VALIDATION_ERROR` / `CONFIGURATION_ERROR` with zero raw `-32602` leakage                                     |

### 13.7 GitHub Test Cleanup

> [!IMPORTANT]
> After GitHub testing, ensure all disposable `[TEST]` milestones are deleted and baseline milestones remain intact.

| Cleanup Step           | Command/Action                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Verify no orphans      | Re-read `memory://github/milestones/memory-journal-mcp` and `get_github_milestones(state: "all", workspace_id: "memory-journal-mcp", use_test_db: true)` to confirm baseline only |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `get_github_milestones` (`open`, `closed`, `all`) and `get_github_milestone` return fenced milestone data with `completionPercentage` and issue counts, and return `RESOURCE_NOT_FOUND` for nonexistent milestones (`999999`).
- Milestone CRUD lifecycle works end-to-end (`create_github_milestone` → `update_github_milestone` including `due_on: null` & `state: "closed"` → `delete_github_milestone` with `confirm: true`).
- `memory://github/milestones/{+repo}` and `memory://milestones/{+repo}/{number}` return open milestones and milestone detail with completion %, issue counts, and hint, while invalid/nonexistent/owner-mismatched URIs fail cleanly.
- Strict schema and scope guards reject omitted/unregistered targets, conflicting aliases, `workspace_id: "*"` on writes, blank fields, unknown `.strict()` keys, invalid `due_on`/bounds, and `confirm: false` without raw `-32602` leakage.
- All disposable `[TEST]` milestones are deleted after testing, leaving baseline milestones intact.