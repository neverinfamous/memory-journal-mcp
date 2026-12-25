# Re-Test memory-journal-mcp — Workspace Isolation

**Scope:** Verify strict data isolation between multiple workspaces using the `workspace_id` parameter across CRUD, Search, and Analytics.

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

## Phase 17: Workspace Isolation

> [!NOTE]
> - Because `"alpha"` and `"beta"` are unregistered workspaces, pass `project_number: 999` on `create_entry`, `team_create_entry`, and `team_search` (and verify `create_entry` / `team_create_entry` / `team_search` reject unregistered workspaces without `project_number` with `VALIDATION_ERROR`). Sharing `project_number: 999` across `"alpha"`, `"beta"`, and `"test-ws"` verifies strict `workspace_id` tenant isolation even within the same `project_number`.
> - Permanently delete disposable `"alpha"` and `"beta"` entries afterward (`delete_entry(..., permanent: true)` and `team_batch_delete_entries(..., permanent: true)`) so `S1–S17` seed fixtures remain intact.

### 17.1 Workspace Initialization

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Create in Alpha | `create_entry(workspace_id: "alpha", project_number: 999, content: "Initial research on neural networks for NLP.")` | `success: true`, entry created with `workspaceId: "alpha"`, `projectNumber: 999` |
| Create in Beta | `create_entry(workspace_id: "beta", project_number: 999, content: "Quarterly financial projections for Q3.")` | `success: true`, entry created with `workspaceId: "beta"`, `projectNumber: 999` |

### 17.2 Recent Entries Isolation

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Alpha recent | `get_recent_entries(workspace_id: "alpha", limit: 5)` | Returns only the NLP research entry |
| Beta recent | `get_recent_entries(workspace_id: "beta", limit: 5)` | Returns only the financial projections entry |

### 17.3 Search Isolation

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Alpha search | `search_entries(workspace_id: "alpha", query: "research")` | Returns the alpha NLP entry |
| Beta search | `search_entries(workspace_id: "beta", query: "research")` | Returns 0 entries |

### 17.4 Date Range Isolation

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Alpha date range | `search_by_date_range(workspace_id: "alpha", start_date: "2020-01-01", end_date: "2030-01-01")` | Returns only the alpha entry |
| Beta date range | `search_by_date_range(workspace_id: "beta", start_date: "2020-01-01", end_date: "2030-01-01")` | Returns only the beta entry |

### 17.5 Statistics Isolation

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Alpha stats | `get_statistics(workspace_id: "alpha")` | Total entries count correctly scoped to alpha |
| Beta stats | `get_statistics(workspace_id: "beta")` | Total entries count correctly scoped to beta |

### 17.6 Cross-Workspace Isolation

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Default search | `search_entries(query: "research")` | Returns 0 entries (unless default workspace contains "research") |

### 17.7 Team Database Isolation

| Test | Command/Action | Expected Result |
| --- | --- | --- |
| Team create | `team_create_entry(workspace_id: "alpha", project_number: 999, content: "Team alpha plan")` | Entry created in alpha team DB (`workspaceId: "alpha"`, `projectNumber: 999`) |
| Team search | `team_search(workspace_id: "beta", project_number: 999, query: "alpha")` | Returns 0 entries |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Entries created in "alpha" are strictly isolated from "beta".
- `get_recent_entries`, `search_entries`, `search_by_date_range`, and `get_statistics` respect `workspace_id`.
- Team DB tools also enforce `workspace_id` isolation.
