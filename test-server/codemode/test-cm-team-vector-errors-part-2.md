# Re-Test memory-journal-mcp — Code Mode: Team Vector, Insights & Cross-Tool Errors

Test team vector search, cross-project insights, and comprehensive cross-tool error path verification through Code Mode.

**Scope:** 1 tool (`mj_execute_code`), Phase 28.10–28.11 — ~10 test cases covering team vector operations, insights, and cross-tool structured error verification via Code Mode.

**Prerequisites:**

- **Validation:** Ensure the test agent validates strict mode and boundary limits on newly hardened schemas.
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- Confirm MCP server instructions were auto-received before starting.
- **Use codemode directly for all tests, NOT the terminal or scripts!**
- Code Mode is included in all tool filtering presets by default.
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

## Phase 28 (continued): Team Vector, Insights & Cross-Tool Errors



### 28.10 Cross-Tool Error Path Verification (via Code Mode)

> [!IMPORTANT]
> Verify that tool errors propagate as structured handler errors through the Code Mode API bridge — not as raw MCP errors or unhandled exceptions.

```javascript
// Test code — batch error path testing (Execute with mj_execute_code workspace_id: "test-ws", project_number: 999):
const errors = {}

// Core errors
errors.createEmpty = await mj.core.createEntry({ workspace_id: "test-ws", content: '' })
errors.getNotFound = await mj.core.getEntryById({ entry_id: 999999 })
errors.updateNotFound = await mj.admin.updateEntry({ entry_id: 999999, content: 'x' })
errors.deleteNotFound = await mj.admin.deleteEntry({ entry_id: 999999, expected_version: 1 })

// Relationship errors
errors.linkBadSource = await mj.relationships.linkEntries({
  from_entry_id: 999999,
  to_entry_id: 1,
  relationship_type: 'references',
})
errors.vizNotFound = await mj.relationships.visualizeRelationships({ entry_id: 999999 })

// GitHub errors
errors.issueNotFound = await mj.github.getGithubIssue({ repo: 'memory-journal-mcp', issue_number: 999999 })
errors.prNotFound = await mj.github.getGithubPr({ repo: 'memory-journal-mcp', pr_number: 999999 })
errors.msNotFound = await mj.github.getGithubMilestone({ repo: 'memory-journal-mcp', milestone_number: 999999 })

// Backup errors
errors.restoreNotFound = await mj.backup.restoreBackup({
  filename: 'nonexistent.db',
  confirm: true,
})
errors.backupTraversal = await mj.backup.backupJournal({ name: '../../../etc/passwd' })

// Admin errors
errors.mergeNonexistent = await mj.admin.mergeTags({
  source_tag: 'nonexistent-xyz-abc',
  target_tag: 'test',
})
errors.addVectorBad = await mj.admin.addToVectorIndex({ entry_id: 999999 })

// Team errors
errors.teamGetNotFound = await mj.team.teamGetEntryById({
  workspace_id: "test-ws",
  entry_id: 999999,
})
errors.teamUpdateNotFound = await mj.team.teamUpdateEntry({
  workspace_id: "test-ws",
  entry_id: 999999,
  content: 'x',
})
errors.teamDeleteNotFound = await mj.team.teamDeleteEntry({
  workspace_id: "test-ws",
  entry_id: 999999,
  expected_version: 1,
})
errors.teamLinkBad = await mj.team.teamLinkEntries({
  workspace_id: "test-ws",
  from_entry_id: 999999,
  to_entry_id: 1,
  relationship_type: 'references',
})

// Team vector errors (only true error paths)
errors.teamAddVectorBad = await mj.team.teamAddToVectorIndex({
  workspace_id: "test-ws",
  entry_id: 999999,
})

// Verify all errors are structured (not raw throws)
const allStructured = Object.entries(errors).every(([key, val]) => {
  return (
    val &&
    typeof val === 'object' &&
    (val.success === false || val.error !== undefined || val.message?.includes('not found'))
  )
})

return {
  testedCount: Object.keys(errors).length,
  allStructured,
  details: Object.fromEntries(
    Object.entries(errors).map(([k, v]) => [
      k,
      {
        success: v.success,
        hasError: !!v.error || !!v.message,
        errorSnippet: (v.error || v.message || '')?.substring(0, 60),
      },
    ])
  ),
}
```

| Check           | Expected                                            |
| --------------- | --------------------------------------------------- |
| `testedCount`   | 18                                                  |
| `allStructured` | `true` — no raw exceptions through Code Mode bridge |

---

## Cleanup

After testing, remove all entries and backups created during Phases 25-27:

```javascript
// Cleanup code:
const entries = await mj.search.searchEntries({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'CM4',
  include_team: false,
  limit: 50,
})
const cm4Entries = (entries.entries ?? []).filter(
  (e) => e.source !== 'team' && (e.content?.includes('CM4') || e.tags?.some((t) => t.startsWith('codemode4')))
)
const results = []
for (const e of cm4Entries) {
  const getVersion = await mj.core.getEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: e.id })
  const del = await mj.admin.deleteEntry({
    workspace_id: "test-ws",
    project_number: 999,
    entry_id: e.id,
    permanent: true,
    expected_version: getVersion.entry?.version ?? 1,
  })
  results.push({ id: e.id, deleted: del.success })
}

// Clean up team entries created during Phase 28
const teamEntries = await mj.team.teamSearch({
  workspace_id: "test-ws",
  project_number: 999,
  query: 'CM4',
  limit: 50,
})
if (teamEntries.success) {
  for (const e of teamEntries.entries ?? []) {
    if (e.content?.includes('CM4')) {
      const getVersion = await mj.team.teamGetEntryById({ workspace_id: "test-ws", project_number: 999, entry_id: e.id })
      const del = await mj.team.teamDeleteEntry({
        workspace_id: "test-ws",
        project_number: 999,
        entry_id: e.id,
        expected_version: getVersion.entry?.version ?? 1,
      })
      results.push({ id: e.id, source: 'team', deleted: del.success })
    }
  }
}

return { cleaned: results.length, details: results }
```

---

## Success Criteria

> **Important:** Copy these success criteria into your internal task artifact and track your progress there. Do not check off items in this file.

- `team_rebuild_vector_index` indexes team entries via Code Mode
- `team_get_vector_index_stats` returns vector stats via Code Mode
- `team_semantic_search(workspace_id: "test-ws")` with threshold filtering works via Code Mode
- `team_add_to_vector_index(workspace_id: "test-ws")` succeeds for existing, errors for nonexistent via Code Mode
- `team_get_cross_project_insights` returns schema-compliant response via Code Mode
> **Note**: When updating schemas or validation logic, please refer to the `/zod` skill for best practices on Standard Schema and Safe Parsing.
- All 18 cross-tool error paths return structured handler errors (not raw throws) through Code Mode
- All test entries cleaned up after Phase 28
