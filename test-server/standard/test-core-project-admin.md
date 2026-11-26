# Re-Test memory-journal-mcp — Project Admin

**Scope:** Project management operations (register, update, delete, get, and list projects).

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use direct MCP tools exclusively.** Do NOT use Code Mode (`mj_execute_code`) for these tests. Code Mode tests are handled separately in the `codemode` track. If you must use a script to supplement a test, use a standard Node/shell script.
- Seed data from `test-seed.md` must be present.

**Workflow after testing:**

1. Create a plan to fix any issues found or potential improvement opportunities, including changes to `src/constants/instructions/markdown/*.md` (then run `pnpm run generate:instructions`). **Do NOT edit this test prompt file directly.** **If you encounter parameter or tool hallucinations during testing, intercept them gracefully in the server code (e.g., `src/filtering/tool-filter.ts`) so future agents succeed automatically.**
2. Use `test-server/tool-reference.md` and `test-server/scripts/tool-map.json` as sources of truth and ensure fixes comply with the `mcp-builder` skill.
3. **Local Verification**: If you or a subagent modifies the codebase, you MUST run the linter and typechecker (`pnpm run lint` and `pnpm run typecheck`) locally and fix any issues BEFORE committing. Pay strict attention to ESLint and TypeScript compiler outputs. You MUST fix all validation issues prior to committing. Do NOT ignore warnings or errors. Follow strict TypeScript guidelines: NEVER use `any` (use `unknown` with type guards), avoid unsafe typecasts, and ensure explicit return types.
   - DO NOT perform live server verification. DO NOT wait for a server restart. DO NOT pause or send a message asking the user to refresh the server.
4. **Commit**: Immediately commit passing changes using the `pnpm exec tsx scripts/commit.ts --msg "type(scope): message" --impact <0.1-1.0> --confidence <0.1-1.0> --validation passed --journal --journal-project 5 --session-id <id> --add <path> [--add <path> ...]` utility, staging only the files you changed (never `--add .`). Do NOT use raw `git commit`. WARNING: Do NOT commit your code and then attempt to use `git commit --amend` to fix a lingering lint or test issue later. Amending a commit rewrites the commit SHA, which will permanently break the changelog tracking workflow. DO NOT stop to ask the USER to verify—you must run `pnpm run lint` and `pnpm run typecheck` yourself, you are autonomous.
5. Provide a very brief final summary.
   - **Include Total Token Estimate:** Sum the `_meta.tokenEstimate` from all tool responses (or read `memory://metrics/summary`) and report the total estimated tokens that actually entered the context window during this test pass.
---

## Phase 8: Project Admin Tools

### 8.1 Project Management

| Test                   | Command/Action                                                                                              | Expected Result                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Register new project   | `register_project(name: "test-proj", absolute_path: "/tmp/test-proj")`          | Project registered, returns project details including `workspace_id`             |
| List projects          | `list_projects`                                                                                             | Returns all projects, including the newly registered "test-proj"                   |
| Get project            | `get_project(name: "test-proj")`                                                         | Returns the specific details for the "test-proj" project                           |
| Update project         | `update_project(name: "test-proj", new_name: "updated-proj")`      | Project is renamed to `"updated-proj"`                                             |
| Delete project         | `delete_project(name: "updated-proj")`                                                   | Project is deleted                                                                 |
| Get deleted project    | `get_project(name: "updated-proj")`                                                      | Structured error: `{ success: false, error: "Project not found..." }`              |
| Register duplicate     | `register_project(name: "test-proj", absolute_path: "/tmp/test-proj")` (run twice)                             | Second call may fail or succeed depending on unique constraint logic (verify schema)|
| Invalid project update | `update_project(name: "ghost")`                                             | Structured error: `{ success: false, error: "Project not found..." }`              |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Agent reports the Total Token Estimate in the final summary (using `_meta.tokenEstimate` from responses). The tokens tracked should only count the estimated tokens that actually entered the context window.
- `register_project` successfully registers a new project and returns the details.
- `list_projects` correctly includes the new project in its returned list.
- `get_project` retrieves the correct project.
- `update_project` correctly modifies the project details.
- `delete_project` successfully removes the project, and subsequent `get_project` calls return an error.
