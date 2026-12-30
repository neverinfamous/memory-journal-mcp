# Re-Test memory-journal-mcp — Code Mode: Team CRUD & Search

Test team CRUD operations, error paths, and date range search through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28 (Part 2).1–28.3 — ~15 test cases covering team create, read, search, and error paths via Code Mode.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, follow Zod 4 Standard Schema and safe parsing best practices.
- Confirm MCP server instructions were auto-received before starting.
- **Use codemode directly for all tests, NOT the terminal or scripts!**
- Code Mode is included in all tool filtering presets by default.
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

## Phase 28: Team Tools via Code Mode

> [!NOTE]
> Requires `TEAM_DB_PATH` to be configured. If not configured, all team tools should return structured `{ success: false, error: "Team database not configured..." }`.
>
> **`team_delete_entry(workspace_id: "test-ws")` is soft-delete only** — no `permanent` flag.

### 28.2 Team Error Paths

| Test               | Code                                                                                                                                                      | Expected Result                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Invalid type       | `return await mj.team.teamCreateEntry({ workspace_id: "test-ws", project_number: 999, content: "test", entry_type: "invalid" });`           | `{ success: true, entry: { entryType: "other", tags: ["invalid"] } }` (auto-healed under default `agentHealing`; `VALIDATION_ERROR` listing valid types when `--no-agent-healing` is set) |
| Nonexistent get    | `return await mj.team.teamGetEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: 999999 });`                                                | `{ success: false, error: "..." }` |
| Nonexistent update | `return await mj.team.teamUpdateEntry({ workspace_id: "test-ws", project_number: 999, entry_id: 999999, content: "x" });`                                   | `{ success: false, error: "..." }` |
| Nonexistent delete | `return await mj.team.teamDeleteEntry({ workspace_id: "test-ws", project_number: 999, entry_id: 999999 });`                                                 | `{ success: false, error: "..." }` |
| Invalid date range | `return await mj.team.teamSearchByDateRange({ workspace_id: "test-ws", project_number: 999, start_date: "Jan 1", end_date: "Jan 31" });`                          | `{ success: false, error: "..." }` |
| Merge same tag     | `return await mj.team.teamMergeTags({ source_tag: "x", target_tag: "x", workspace_id: "test-ws", project_number: 999 });`                                                            | `{ success: false, error: "..." }` |
| Link nonexistent   | `return await mj.team.teamLinkEntries({ workspace_id: "test-ws", project_number: 999, from_entry_id: 999999, to_entry_id: 1, relationship_type: "references" });` | `{ success: false, error: "..." }` |
| `max_content_bytes` valid & bounds | `const ok = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 120 }); const low = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 10 }); const high = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999, max_content_bytes: 150001 }); return { ok: ok.success, lowErr: low.code, highErr: high.code };` | `ok: true`, `lowErr: "VALIDATION_ERROR"`, `highErr: "VALIDATION_ERROR"` |

### 28.3 Team Date Range Search

```javascript
// Test code:
const results = await mj.team.teamSearchByDateRange({
  workspace_id: "test-ws",
  project_number: 999,
  start_date: '2026-01-01',
  end_date: '2026-12-31',
})
if (!results.success) return { hasEntries: false, error: results.error }

const typed = await mj.team.teamSearchByDateRange({
  workspace_id: "test-ws",
  project_number: 999,
  start_date: '2026-01-01',
  end_date: '2026-12-31',
  entry_type: 'standup',
})
if (!typed.success) return { typedFiltered: false, error: typed.error }

const tagged = await mj.team.teamSearchByDateRange({
  workspace_id: "test-ws",
  project_number: 999,
  start_date: '2026-01-01',
  end_date: '2026-12-31',
  tags: ['codemode4-team-test'],
})
if (!tagged.success) return { taggedCount: 0, error: tagged.error }


return {
  hasEntries: Array.isArray(results.entries),
  count: results.count ?? 0,
  typedFiltered: typed.entries?.every((e) => e.entryType === 'standup') ?? true,
  taggedCount: tagged.entries?.length ?? 0,

}
```

| Check                  | Expected                     |
| ---------------------- | ---------------------------- |
| `hasEntries`           | `true`                       |
| `typedFiltered`        | `true`                       |



---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_create_entry(workspace_id: "test-ws")` with auto-detected and explicit `author` works
- `team_get_recent(workspace_id: "test-ws")` returns entries with `author` field
- `team_search(workspace_id: "test-ws")` filters by text, tags, and combined (including `max_content_bytes`)
- `cross_team_search` successfully aggregates entries across databases (supporting `max_content_bytes`)
- `team_get_entry_by_id(workspace_id: "test-ws")` returns entry detail with `importance` and optional `relationships`
- `team_list_tags` returns tag list from team database
- `team_search_by_date_range(workspace_id: "test-ws")` filters by date range, type, and tags
- Invalid `entry_type` on team create auto-heals to `entryType: "other"` with tag `["invalid"]` under default `agentHealing` (returns `VALIDATION_ERROR` when `--no-agent-healing` is set)
- Nonexistent IDs return structured errors for get, update, delete, link
- Invalid date range returns structured error with format hint
- Merge same tag returns structured error
