
# Re-Test memory-journal-mcp — Team Relationships

**Scope:** Team relationships (`team_link_entries`, `team_unlink_entries`, `team_visualize_relationships`) in Phase 14.11, including wildcard project-scoped visualization and strict schema validation.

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


### 14.11 Team Relationships

| Test                  | Command/Action                                                                                                                    | Expected Result                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Link entries          | `team_link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")` | `success: true`, `relationship` object (all 9 aliases normalize) |
| Link with description | `team_link_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "implements", description: "...")` | Relationship created with `description`              |
| Duplicate link        | Call `team_link_entries` again with same params                                                                                   | Atomic `duplicate: true`, `message`                  |
| Unlink specific/all   | `team_unlink_entries(workspace_id: "test-ws", project_number: 999, from_entry_id: <A>, to_entry_id: <B>, relationship_type: "references")` (plus omitted `relationship_type` & repeat `0`-match) | `deleted: true, deleted_count: 1`, repeat `deleted: false, deleted_count: 0`, RBAC `member` own-entry vs `admin` |
| Link/unlink missing   | `team_link_entries` / `team_unlink_entries` with `from_entry_id: 999999`                                                          | Structured error: `{ success: false, code: "RESOURCE_NOT_FOUND" }` |
| Visualize by entry    | `team_visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: <A>, relationship_type: "implements", include_content: false, format: "both")` | `mermaid` string (`graph LR` with typed arrows), `nodeCount`, `edgeCount`, `nodes`, `edges` |
| Visualize by tag      | `team_visualize_relationships(workspace_id: "test-ws", project_number: 999, tag: "team-test")`                                    | Mermaid diagram scoped to tag                        |
| Visualize nonexistent | `team_visualize_relationships(workspace_id: "test-ws", project_number: 999, entry_id: 999999)`                                    | Structured `RESOURCE_NOT_FOUND` error                |
| Visualize wildcard    | `team_visualize_relationships(workspace_id: "*", project_number: 999, entry_id: <A>)` & omitted `entry_id`                        | Succeeds scoped to `project_number: 999` (root-entry BFS stays pinned to root entry's workspace) |
| Wildcard missing proj | `team_visualize_relationships(workspace_id: "*")` (without `project_number`)                                                      | Structured `VALIDATION_ERROR`                        |

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_link_entries` creates relationships with descriptions, detects duplicates atomically (`duplicate: true`), and returns `RESOURCE_NOT_FOUND` on missing entry IDs.
- `team_unlink_entries` removes targeted/all relationships with RBAC enforcement and returns `deleted: false, deleted_count: 0` on repeats.
- `team_visualize_relationships` renders Mermaid diagrams scoped by entry or tag and fails closed with `RESOURCE_NOT_FOUND` on nonexistent entries.

