# Re-Test memory-journal-mcp — Code Mode: Error Matrix & Zod Sweeps (Part 2)

Systematic verification of structured error handling across remaining API groups.

**Scope:** 1 tool (mj_execute_code), Phase 29B.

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

## Phase 29B: Error Matrix via Code Mode (Continued)



### 29.7 Team Group — Empty Params & DB Not Configured

```javascript
// Test code:
const createEmpty = await mj.team.teamCreateEntry({ workspace_id: "test-ws" })
const getByIdEmpty = await mj.team.teamGetEntryById({ workspace_id: "test-ws" })
const recentEmpty = await mj.team.teamGetRecent({ workspace_id: "test-ws" })
const searchEmpty = await mj.team.teamSearch({ workspace_id: "test-ws" })
const tagsEmpty = await mj.team.teamListTags({})
const dateRangeEmpty = await mj.team.teamSearchByDateRange({ workspace_id: "test-ws" })
const updateEmpty = await mj.team.teamUpdateEntry({ workspace_id: "test-ws" })
const deleteEmpty = await mj.team.teamDeleteEntry({ workspace_id: "test-ws" })
const mergeEmpty = await mj.team.teamMergeTags({ workspace_id: "test-ws" })
const linkEmpty = await mj.team.teamLinkEntries({ workspace_id: "test-ws" })
const unlinkEmpty = await mj.team.teamUnlinkEntries({ workspace_id: "test-ws" })
const vizEmpty = await mj.team.teamVisualizeRelationships({ workspace_id: "test-ws" })
const exportEmpty = await mj.team.teamExportEntries({ workspace_id: "test-ws" })
// Note: `mj.team.teamBackup({})` creates an auto-named `.db` backup in the isolated test backup directory under `use_test_db: true` — no manual shell deletion needed.
const backupEmpty = await mj.team.teamBackup({})
const listBackupsEmpty = await mj.team.teamListBackups({})
const semanticEmpty = await mj.team.teamSemanticSearch({ workspace_id: "test-ws" })
const vecStatsEmpty = await mj.team.teamGetVectorIndexStats({})
const statsEmpty = await mj.team.teamGetStatistics({})
const insightsEmpty = await mj.team.teamGetCrossProjectInsights({})
const crossTeamSearchTypeMismatch = await mj.search.crossTeamSearch({ team_dbs: "invalid_type" })

// Type mismatches
const createNumContent = await mj.team.teamCreateEntry({
  workspace_id: "test-ws",
  content: 123,
})
const updateStrId = await mj.team.teamUpdateEntry({
  workspace_id: "test-ws",
  entry_id: 'abc',
  content: 'test',
})
const teamSearchTypeMismatch = await mj.team.teamSearch({ workspace_id: "test-ws", query: 123 })

return {
  createEmptyError: createEmpty.success === false,
  getByIdEmptyError: getByIdEmpty.success === false,
  recentOk: recentEmpty.success === false || Array.isArray(recentEmpty.entries),
  searchHandled: searchEmpty.success === false || Array.isArray(searchEmpty.entries),
  tagsOk: tagsEmpty.success === false || Array.isArray(tagsEmpty.tags),
  dateRangeEmptyError: dateRangeEmpty.success === false,
  updateEmptyError: updateEmpty.success === false,
  deleteEmptyError: deleteEmpty.success === false,
  mergeEmptyError: mergeEmpty.success === false,
  linkEmptyError: linkEmpty.success === false,
  unlinkEmptyError: unlinkEmpty.success === false,
  vizOk: vizEmpty.success === false || Array.isArray(vizEmpty.nodes),
  exportOk: exportEmpty.success === false || typeof exportEmpty.count === 'number',
  backupOk: backupEmpty.success === false || typeof backupEmpty.filename === 'string',
  listBackupsOk: listBackupsEmpty.success === false || Array.isArray(listBackupsEmpty.backups),
  semanticEmptyError: semanticEmpty.success === false,
  vecStatsOk: vecStatsEmpty.success === false || typeof vecStatsEmpty.available === 'boolean',
  statsOk: statsEmpty.success === false || typeof statsEmpty.totalEntries === 'number',
  insightsOk:
    insightsEmpty.success === false ||
    (Array.isArray(insightsEmpty.projects) && typeof insightsEmpty.project_count === 'number'),
  crossTeamSearchTypeMismatchError: crossTeamSearchTypeMismatch.success === false,
  createNumContentError: createNumContent.success === false,
  updateStrIdError: updateStrId.success === false,
  teamSearchTypeMismatchError: teamSearchTypeMismatch.success === false,
}
```

| Check                              | Expected                                          |
| ---------------------------------- | ------------------------------------------------- |
| `createEmptyError`                 | `true` (content required)                         |
| `getByIdEmptyError`                | `true` (entry_id required)                        |
| `recentOk`                         | `true` (uses defaults)                            |
| `searchHandled`                    | `true` (returns entries or team DB error)         |
| `tagsOk`                           | `true` (no params needed)                         |
| `dateRangeEmptyError`              | `true` (start/end date required)                  |
| `updateEmptyError`                 | `true` (entry_id required)                        |
| `deleteEmptyError`                 | `true` (entry_id required)                        |
| `mergeEmptyError`                  | `true` (source/target required)                   |
| `linkEmptyError`                   | `true` (from_entry_id/to_entry_id required)       |
| `vizOk`                            | `true` (returns nodes or team DB error)           |
| `exportOk`                         | `true` (returns export payload or team DB error)  |
| `backupOk`                         | `true` (creates backup or team DB error)          |
| `listBackupsOk`                    | `true` (lists backups or team DB error)           |
| `semanticEmptyError`               | `true` (query or entry_id required)               |
| `vecStatsOk`                       | `true` (returns availability or team DB error)    |
| `statsOk`                          | `true` (returns statistics or team DB error)      |
| `insightsOk`                       | `true` (returns project insights or team DB error)|
| `crossTeamSearchTypeMismatchError` | `true` (query required and team_dbs must be array)|
| `createNumContentError`            | `true` (content must be string)                   |
| `updateStrIdError`                 | `true` (entry_id must be numeric)                 |
| `teamSearchTypeMismatchError`      | `true` (query must be string)                     |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- Every checked matrix assertion returns `true` with structured `{ success: false }` error payloads where errors are expected.
- No raw unhandled exceptions or `-32602` protocol leaks occur inside `mj_execute_code`.
