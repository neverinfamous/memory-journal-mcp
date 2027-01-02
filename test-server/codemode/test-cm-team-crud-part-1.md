# Re-Test memory-journal-mcp — Code Mode: Team CRUD & Search

Test team CRUD operations, error paths, and date range search through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.1–28.3 — ~15 test cases covering team create, read, search, and error paths via Code Mode.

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

### 28.1 Team CRUD

```javascript
// Test code:
const created = await mj.team.teamCreateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM4 team entry test',
  tags: ['codemode4-team-test'],
  entry_type: 'standup',
})
if (!created.success) return { createSuccess: false, error: created.error }

const withAuthor = await mj.team.teamCreateEntry({
  workspace_id: "test-ws",
  project_number: 999,
  content: 'CM4 team explicit author',
  author: 'CM4Bot',
})
if (!withAuthor.success) return { explicitAuthorSuccess: false, error: withAuthor.error }

const recent = await mj.team.teamGetRecent({ workspace_id: "test-ws", project_number: 999, limit: 5 })
const search = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'CM4 team entry test',
})
const tagSearch = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  tags: ['codemode4-team-test'],
})
const combined = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'team',
  tags: ['codemode4-team-test'],
})
const hybridAuto = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'how did we fix performance',
})
const forcedFts = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'CM4',
})
const noArgs = await mj.team.teamSearch({ workspace_id: "test-ws", project_number: 999 })

const crossTeam = await mj.search.crossTeamSearch({ workspace_id: "test-ws", project_number: 999, query: 'CM4 team', max_content_bytes: 200 })
const crossTeamLow = await mj.search.crossTeamSearch({ workspace_id: "test-ws", project_number: 999, query: 'CM4 team', max_content_bytes: 10 })
const crossTeamHigh = await mj.search.crossTeamSearch({ workspace_id: "test-ws", project_number: 999, query: 'CM4 team', max_content_bytes: 150001 })
const crossTeamSpecific = await mj.search.crossTeamSearch({ workspace_id: "test-ws", project_number: 999, query: 'CM4 team', team_dbs: ['primary'] })


// New: get by ID, list tags
const detail = await mj.team.teamGetEntryById({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: created.entry.id,
})
const detailNoRels = await mj.team.teamGetEntryById({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: created.entry.id,
  include_relationships: false,
})
const detailWithSession = await mj.team.teamGetEntryById({
  workspace_id: "test-ws",
  project_number: 999,
  entry_id: created.entry.id,
  session_id: 'cm4-session-check',
})
const tags = await mj.team.teamListTags({ workspace_id: "test-ws", project_number: 999 })

return {
  createSuccess: created.success,
  createAuthor: created.entry?.author,
  explicitAuthor: withAuthor.entry?.author,
  recentCount: recent.entries?.length ?? 0,
  recentHasAuthor: !!recent.entries?.[0]?.author,
  searchCount: search.entries?.length ?? 0,
  tagSearchCount: tagSearch.entries?.length ?? 0,
  combinedCount: combined.entries?.length ?? 0,
  hybridAutoCount: hybridAuto.entries?.length ?? 0,
  forcedFtsCount: forcedFts.entries?.length ?? 0,
  noArgsCount: noArgs.entries?.length ?? 0,
  crossTeamCount: crossTeam.entries?.length ?? 0,
  crossTeamLowRejected: crossTeamLow.code === 'VALIDATION_ERROR',
  crossTeamHighRejected: crossTeamHigh.code === 'VALIDATION_ERROR',
  crossTeamSpecificCount: crossTeamSpecific.entries?.length ?? 0,

  detailHasEntry: !!detail.entry,
  detailHasImportance: !!detail.importance,
  detailNoRelsEmpty: !detailNoRels.relationships?.length,
  detailWithSessionOk: detailWithSession.success === true,
  tagCount: tags.tags?.length ?? 0,
}
```

| Check                    | Expected                          |
| ------------------------ | --------------------------------- |
| `createSuccess`          | `true`                            |
| `createAuthor`           | Non-empty string (auto-populated) |
| `explicitAuthor`         | `"CM4Bot"`                        |
| `recentHasAuthor`        | `true`                            |
| `searchCount`            | ≥ 1                               |
| `tagSearchCount`         | ≥ 1                               |
| `hybridAutoCount`        | ≥ 0                               |
| `forcedFtsCount`         | ≥ 1                               |
| `crossTeamCount`         | ≥ 1                               |
| `crossTeamLowRejected`   | `true`                            |
| `crossTeamHighRejected`  | `true`                            |
| `crossTeamSpecificCount` | ≥ 1                               |
| `detailHasEntry`         | `true`                            |
| `detailWithSessionOk`    | `true`                            |
| `tagCount`               | ≥ 1                               |

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- See part 2 for remaining success criteria.
