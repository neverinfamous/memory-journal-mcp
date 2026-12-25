# Re-Test memory-journal-mcp — GitHub Integration

**Scope:** 7 GitHub read-only tools (`get_github_context`, `get_github_issues`, `get_github_issue`, `get_github_prs`, `get_github_pr`, `get_repo_insights`, `get_copilot_reviews`) and strict validation/scope boundaries (using `use_test_db: true`).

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

## Phase 13: GitHub Read-Only Tools (7 tools)

> [!NOTE]
> - Pass `use_test_db: true` on EVERY Direct MCP call (`get_github_context`, `get_github_issues`, `get_github_issue`, `get_github_prs`, `get_github_pr`, `get_repo_insights`, `get_copilot_reviews`) so `mj-production.db` and `memory-journal-team.db` stay untouched.
> - Pass `workspace_id: "memory-journal-mcp"` (or `repo: "memory-journal-mcp"` / `project_number: 5`) for happy paths when running outside repo CWD or in multi-project environments. Omitting the target repo returns `CONFIGURATION_ERROR` (`requiresUserInput: true`) on `get_github_issues`, `get_github_prs`, `get_github_issue`, `get_github_pr`, `get_repo_insights`, and `get_copilot_reviews`.
> - `get_github_context` degrades gracefully to `{ repoName: null, issueCount: 0, ... }` when unscoped outside a git repo without `DEFAULT_WORKSPACE_ID` (`tests/e2e/payloads-github-degradation.spec.ts`), returns `VALIDATION_ERROR` when `DEFAULT_WORKSPACE_ID` conflicts (`tests/unit/audit-pass33-security-scope.test.ts`), and returns `CONFIGURATION_ERROR` when `owner`-only or unregistered `repo: "test-ws"` is provided.
> - `get_copilot_reviews` must be executed live against both a Copilot-reviewed PR with inline comments (e.g. `#541`) and an unreviewed PR (e.g. `#653`), while no-`GITHUB_TOKEN` degradation (`CONFIGURATION_ERROR`) is verified via `tests/handlers/github-tool-handlers.test.ts` and `tests/e2e/payloads-github-degradation.spec.ts`.

### 13.1 Read-Only Tools

| Test                  | Command/Action                                                                                       | Expected Result                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Context               | `get_github_context(workspace_id: "memory-journal-mcp", use_test_db: true)` (also `repo` & `project_number: 5`) | Returns `repoName`, `branch`, `commit`, `remoteUrl`, open `issues`, open `pullRequests`, `issueCount`, `prCount`         |
| List issues           | `get_github_issues(workspace_id: "memory-journal-mcp", limit: 5, use_test_db: true)`                 | Returns open issues with fenced titles/milestones                                                                        |
| Issue milestone data  | `get_github_issues(workspace_id: "memory-journal-mcp", state: "closed", limit: 30, use_test_db: true)` | Issues include `milestone` object (`{ number, title }`, e.g., `#621`) when assigned or `null`                            |
| Get issue             | `get_github_issue(issue_number: <N>, include_comments: true, truncate_body: 50, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns fenced issue details, `bodyTruncated`, and fenced `comments` array (also accepts `issue_id` alias)               |
| List PRs              | `get_github_prs(workspace_id: "memory-journal-mcp", limit: 5, use_test_db: true)`                    | Returns open PRs                                                                                                         |
| List closed issues    | `get_github_issues(workspace_id: "memory-journal-mcp", state: "closed", limit: 3, use_test_db: true)` | Returns closed issues                                                                                                    |
| List all issues       | `get_github_issues(workspace_id: "memory-journal-mcp", state: "all", limit: 3, use_test_db: true)`   | Returns open and closed issues                                                                                           |
| List closed PRs       | `get_github_prs(workspace_id: "memory-journal-mcp", state: "closed", limit: 3, use_test_db: true)`   | Returns closed/merged PRs                                                                                                |
| List all PRs          | `get_github_prs(workspace_id: "memory-journal-mcp", state: "all", limit: 20, use_test_db: true)`     | Returns open, closed, and merged PRs                                                                                     |
| Get PR                | `get_github_pr(pr_number: <N>, truncate_body: 100, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns fenced PR details including `state`, `draft`, `bodyTruncated` (also accepts `pr_id` alias)                       |
| Get nonexistent issue | `get_github_issue(issue_number: 999999, workspace_id: "memory-journal-mcp", use_test_db: true)`      | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "Issue #999999 not found" }`                     |
| Get nonexistent PR    | `get_github_pr(pr_number: 999999, workspace_id: "memory-journal-mcp", use_test_db: true)`            | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND", error: "PR #999999 not found" }`                        |

### 13.5 Repository Insights Tool

| Test              | Command/Action                                                                              | Expected Result                                                           |
| ----------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Default (stars)   | `get_repo_insights(workspace_id: "memory-journal-mcp", use_test_db: true)`                  | Returns `stars`, `forks`, `watchers`, `openIssues`                        |
| Traffic section   | `get_repo_insights(sections: "traffic", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns 14-day `clones` and `views` aggregates                            |
| Referrers section | `get_repo_insights(sections: "referrers", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns top 5 fenced referral sources                                     |
| Paths section     | `get_repo_insights(sections: "paths", workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns top 5 fenced popular content paths                                |
| Multi & all       | `get_repo_insights(sections: ["stars", "traffic"], ...)` and `sections: "all"`              | Returns requested subset / full payload (`size`, `defaultBranch`, traffic, referrers, paths) |

### 13.6 Copilot Review Tool

| Test                  | Command/Action                                                                                   | Expected Result                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Reviewed PR           | `get_copilot_reviews(pr_number: <known_reviewed_pr>, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `state` (`approved`/`changes_requested`/`commented`), `commentCount`, fenced `comments` (`path`, `line`, `body`) |
| Unreviewed PR         | `get_copilot_reviews(pr_number: <unreviewed_pr>, workspace_id: "memory-journal-mcp", use_test_db: true)` | Returns `state: "none"`, `commentCount: 0`, empty `comments`                                                             |
| Nonexistent PR        | `get_copilot_reviews(pr_number: 999999, workspace_id: "memory-journal-mcp", use_test_db: true)`  | Structured `RESOURCE_NOT_FOUND` (`"PR #999999 not found"`)                                                              |
| Omitted target repo   | `get_copilot_reviews(pr_number: 1, use_test_db: true)`                                           | Structured `CONFIGURATION_ERROR` (`requiresUserInput: true`) in multi-workspace environments                             |
| No GitHub integration | Server without `GITHUB_TOKEN` (`tests/handlers/github-tool-handlers.test.ts` / `payloads-github-degradation.spec.ts`) | Returns `{ success: false, code: "CONFIGURATION_ERROR", error: "GitHub integration not available" }`                     |

### 13.7 Strict Schema & Boundary Validation

| Test                      | Command/Action                                                                                                                               | Expected Result                                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Omitted & invalid scope   | Omit target on list/detail/insights/copilot tools; pass `workspace_id: "   "` / `""` / `"default"` / `"*"` alone, `owner: ""`, `repo: "../../etc"`, `project_number: 0` | Omitted repo returns `CONFIGURATION_ERROR`; blank, `"default"`, `"*"` alone, traversal paths, and `0` return `VALIDATION_ERROR` |
| Bounds, enums & required  | `{}` on `get_github_issue` / `get_github_pr` / `get_copilot_reviews`; `limit: 0`/`501`/`"abc"`; `issue_number`/`pr_number: 0`/`-1`/`"abc"`; `truncate_body: -1`/`"abc"`; `state: "invalid"`; `sections: "invalid"` / `["stars", "invalid"]` / `123` | Structured `VALIDATION_ERROR` with zero raw `-32602` leakage (`zod-sweep.spec.ts`, `stdio-transport.spec.ts`)             |
| Strict keys & conflicts   | `unknown_key_xyz: 123` on all 7 tools; `get_github_context(path: "src")`; `get_github_issues(q: "bug")`; conflicting `issue_number`+`issue_id` / `pr_number`+`pr_id` | Every invalid or conflicting call returns structured `VALIDATION_ERROR` without `-32602` leakage                          |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `get_github_context`, `get_github_issues` (`open`, `closed`, `all`), `get_github_issue`, `get_github_prs` (`open`, `closed`, `all`), and `get_github_pr` return fenced repository, issue (including `milestone`), and PR payloads, and return `RESOURCE_NOT_FOUND` for `#999999`.
- `get_repo_insights` returns the requested `stars`, `traffic`, `referrers`, `paths`, subset array, or `all` payload.
- `get_copilot_reviews` executes live and returns review `state` and fenced inline Copilot `comments` on reviewed PRs (matching both `copilot-pull-request-reviewer[bot]` and `Copilot`), `state: "none"` on unreviewed PRs, `RESOURCE_NOT_FOUND` on `#999999`, and `CONFIGURATION_ERROR` when target repo is omitted or `GITHUB_TOKEN` is absent.
- Strict schema, scope, alias-conflict, and boundary checks reject blank fields, invalid enums/bounds/types, unknown `.strict()` keys, and missing required IDs with structured `VALIDATION_ERROR` and zero raw `-32602` leakage.