# Re-Test memory-journal-mcp — Code Mode: Team Vector, Insights & Cross-Tool Errors

Test team vector search and cross-project insights through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.9 (Part 1 of 2) — team vector operations and cross-project insights via Code Mode (see `test-cm-team-vector-errors-part-2.md` for Phases 28.10–28.11 cross-tool structured error verification).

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

## Phase 28 (continued): Team Vector, Insights & Cross-Tool Errors

### 28.9 Team Vector & Cross-Project Insights

```javascript
// Test code (execute with mj_execute_code use_test_db: true, workspace_id: "test-ws", project_number: 999):
const rebuild = await mj.team.teamRebuildVectorIndex({})
const stats = await mj.team.teamGetVectorIndexStats({})

const recent = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 1 })
let addResult = { success: false }
if (recent.success && recent.entries && recent.entries.length > 0) {
  addResult = await mj.team.teamAddToVectorIndex({
    workspace_id: "test-ws",
    project_number: 999,
    entry_id: recent.entries[0].id,
  })
}

const addBad = await mj.team.teamAddToVectorIndex({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: 999999,
})

const search = await mj.team.teamSemanticSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'standup',
})
let relatedById = { entries: [] }
if (recent.success && recent.entries && recent.entries.length > 0) {
  relatedById = await mj.team.teamSemanticSearch({
    workspace_id: "test-ws",
    project_number: 999,
    entry_id: recent.entries[0].id,
  })
}
const strict = await mj.team.teamSemanticSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'standup',
  similarity_threshold: 0.5,
})

const insights = await mj.team.teamGetCrossProjectInsights({})
const insightsFiltered = await mj.team.teamGetCrossProjectInsights({
  start_date: '2026-01-01',
  end_date: '2026-03-01',
  min_entries: 1,
})

return {
  rebuildSuccess: rebuild.success,
  entriesIndexed: rebuild.success ? rebuild.entriesIndexed : 0,
  vectorAvailable: stats.success ? stats.available : false,
  vectorItemCount: stats.success ? stats.itemCount : 0,
  searchCount: search.success ? (search.entries?.length ?? 0) : 0,
  relatedCount: relatedById.success ? (relatedById.entries?.length ?? 0) : 0,
  strictFewer: strict.success && search.success ? (strict.entries?.length ?? 0) <= (search.entries?.length ?? 0) : true,
  addSuccess: addResult.success,
  addBadError: addBad.success === false,
  insightsProjectCount: insights.success ? insights.project_count : 0,
  insightsHasProjects: insights.success ? Array.isArray(insights.projects) : false,
  filteredInsights: insightsFiltered.success ? insightsFiltered.project_count >= 0 : false,
}
```

| Check                  | Expected                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `rebuildSuccess`       | `true`                                                                                 |
| `entriesIndexed`       | `Number ≥ 0` (`0` if all entries are already auto-indexed; `> 0` if unindexed entries exist) |
| `vectorAvailable`      | `true`                                                                                 |
| `vectorItemCount`      | `≥ 1` (when team seed entries are indexed)                                             |
| `searchCount`          | ≥ 1                                                                                    |
| `relatedCount`         | ≥ 1                                                                                    |
| `strictFewer`          | `true`                                                                                 |
| `addSuccess`           | `true`                                                                                 |
| `addBadError`          | `true`                                                                                 |
| `insightsHasProjects`  | `true`                                                                                 |
| `insightsProjectCount` | ≥ 1 (project `999` visible with `test-ws` team seed entries; `0` if team seed missing) |
| `filteredInsights`     | `true` (`project_count ≥ 0`; ≥ 1 if team seed entries fall within date range)          |



## Success Criteria

- Team vector index rebuild, stats, add, and semantic search work (`team_rebuild_vector_index`, `team_get_vector_index_stats`, `team_add_to_vector_index`, `team_semantic_search`)
- Cross-project insights work (`team_get_cross_project_insights`)
